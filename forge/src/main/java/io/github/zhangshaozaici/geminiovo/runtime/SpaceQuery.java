package io.github.zhangshaozaici.geminiovo.runtime;

import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer;
import io.github.zhangshaozaici.geminiovo.control.PositionSets;
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto;
import io.github.zhangshaozaici.geminiovo.perception.SpaceCheck;
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy;
import net.minecraft.server.level.ServerLevel;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Set;
import java.util.function.Function;

/** Exact, ordered floor checks. Offset is an index in the supplied layout, never a cached world cursor. */
record SpaceQuery(PositionBatch.Layout positions, String purpose, int offset, int limit) {
    static final int PAGE = 32;
    static final int RANGE = 128;
    private static final Set<String> FIELDS = Set.of("scope", "for_each_pos", "space_for", "offset", "limit",
        "after", "compact", "base_id", "want_delta", "dimension");

    static SpaceQuery parse(JsonObject args, BlockPosDto center, Function<String, PositionSets.Published> lookup) {
        if (args == null || !FIELDS.containsAll(args.keySet()) || !args.has("for_each_pos")
            || !args.has("space_for") || !args.get("space_for").isJsonPrimitive()
            || !Set.of("stand", "place").contains(args.get("space_for").getAsString())) {
            throw new IllegalArgumentException("Use for_each_pos and space_for=stand|place with optional limit, offset");
        }
        int offset = args.has("offset") ? PositionBatch.integer(args, "offset") : 0;
        int limit = args.has("limit") ? PositionBatch.integer(args, "limit") : PAGE;
        if (offset < 0 || limit < 1 || limit > PAGE) {
            throw new IllegalArgumentException("Use a valid offset and limit=1.." + PAGE);
        }
        JsonElement layout = args.get("for_each_pos");
        // A very sparse mask can exceed the work limit even though it selects a single point.
        if (layout.isJsonObject() && layout.getAsJsonObject().has("layers")) {
            int remaining = 4096;
            JsonElement layers = layout.getAsJsonObject().get("layers");
            if (!layers.isJsonArray()) throw new IllegalArgumentException("Expected layers");
            for (var layer : layers.getAsJsonArray()) {
                if (!layer.isJsonArray() || layer.getAsJsonArray().isEmpty()) throw new IllegalArgumentException("Expected rows");
                for (var row : layer.getAsJsonArray()) {
                    if (!row.isJsonPrimitive() || (remaining -= Math.max(1, row.getAsString().length())) < 0)
                        throw new IllegalArgumentException("Use at most 4096 cells in a space mask");
                }
            }
        }
        var resolved = PositionBatch.resolve(layout, PositionBatch.MAX_EXPANDED_STEPS, lookup);
        var points = resolved.points();
        if (offset >= points.size()) throw new IllegalArgumentException("Offset outside layout");
        for (var point : points) {
            if (Math.abs((long) point.x() - center.x()) > RANGE || Math.abs((long) point.y() - center.y()) > RANGE
                || Math.abs((long) point.z() - center.z()) > RANGE)
                throw new IllegalArgumentException("Space checks must be within " + RANGE + " blocks on each axis");
        }
        return new SpaceQuery(resolved, args.get("space_for").getAsString(), offset, limit);
    }

    Map<String, Object> read(ServerLevel level, AccessPolicy policy, CompanionPlayer companion) {
        var points = positions.points();
        var results = new ArrayList<Map<String, Object>>();
        int matches = 0;
        for (int i = offset; i < points.size() && results.size() < PAGE && matches < limit; i++) {
            // Never reveal a translated coordinate if its source can no longer be read.
            if (positions.source() != null) {
                var source = positions.source().points().get(i);
                if (policy.isBlockProtectedForModify(level, source)
                    || policy.checkContainerAccess(level, source) != AccessPolicy.ContainerAccess.ALLOWED) throw new Forbidden();
            }
            var pos = points.get(i);
            var check = SpaceCheck.inspect(level, policy, companion, pos, "place".equals(purpose));
            var point = new LinkedHashMap<String, Object>();
            point.put("pos", pos);
            point.put("state", check.state());
            point.put("usable", check.usable());
            if (check.floorY() != null) point.put("floor_y", check.floorY());
            results.add(point);
            if (check.usable()) matches++;
        }
        int next = offset + results.size();
        var out = new LinkedHashMap<String, Object>();
        out.put("points", results);
        out.put("offset", offset);
        out.put("total", points.size());
        out.put("truncated", next < points.size());
        if (next < points.size()) out.put("next_offset", next);
        return out;
    }

    static final class Forbidden extends IllegalArgumentException {
        Forbidden() { super("Position set no longer accessible"); }
    }

    String key() {
        var key = new StringBuilder(purpose).append('/').append(offset).append('/').append(limit).append('/');
        for (var point : positions.points()) key.append(point.key()).append(';');
        if (positions.source() != null) key.append(positions.source().ref());
        return key.toString();
    }
}
