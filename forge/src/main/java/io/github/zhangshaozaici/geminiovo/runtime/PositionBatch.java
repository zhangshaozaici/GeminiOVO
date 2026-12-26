package io.github.zhangshaozaici.geminiovo.runtime;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import io.github.zhangshaozaici.geminiovo.action.ActionRegistry;
import io.github.zhangshaozaici.geminiovo.control.PositionSets.Batch;
import io.github.zhangshaozaici.geminiovo.control.PositionSets.Published;
import io.github.zhangshaozaici.geminiovo.control.PositionSets.Selection;
import io.github.zhangshaozaici.geminiovo.control.PositionSets.Unavailable;
import io.github.zhangshaozaici.geminiovo.control.RequestDedupIndex;
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanBudgetDto;
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto;
import net.minecraft.core.BlockPos;
import net.minecraft.world.level.Level;

import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.function.Function;

/** Expand to ordinary steps, retaining just the layout and any source needed for admission and settlement. */
final class PositionBatch {
    static final int MAX_EXPANDED_STEPS = 256;
    private static final Set<String> CONFLICTS = Set.of(
        "pos", "target", "origin", "from_step_ref", "fromStepRef", "for_each_pos",
        "then_steps", "else_steps", "body_steps", "id"
    );

    private PositionBatch() {}

    static boolean present(JsonArray steps) {
        if (steps == null) return false;
        for (JsonElement step : steps) {
            if (step.isJsonObject() && step.getAsJsonObject().has("for_each_pos")) return true;
        }
        return false;
    }

    /** Preserve the submitted version, selector and offset in the key even when two selections currently coincide. */
    static String referenceSignature(JsonArray input, String world, String owner, String priority, String goal, PlanBudgetDto budget) {
        if (input == null) return null;
        for (JsonElement step : input) {
            if (!step.isJsonObject()) continue;
            var spec = step.getAsJsonObject().get("for_each_pos");
            if (spec == null || !spec.isJsonObject() || !spec.getAsJsonObject().has("ref")) continue;
            var intent = new JsonArray();
            intent.add(owner);
            intent.add(goal == null ? "" : goal);
            intent.add(ordered(input, 0));
            return "ref:" + RequestDedupIndex.computePayloadSignature(world, priority, intent.toString(), budget, List.of());
        }
        return null;
    }

    private static JsonElement ordered(JsonElement element, int depth) {
        if (depth > 64) throw new IllegalArgumentException("Plan nesting too deep");
        if (element.isJsonArray()) {
            var array = new JsonArray();
            element.getAsJsonArray().forEach(child -> array.add(ordered(child, depth + 1)));
            return array;
        }
        if (!element.isJsonObject()) return element;
        var object = element.getAsJsonObject();
        var sorted = new JsonObject();
        object.keySet().stream().sorted().forEach(key -> sorted.add(key, ordered(object.get(key), depth + 1)));
        return sorted;
    }

    static JsonArray expand(JsonArray input) {
        return expand(input, new ArrayList<>(), ref -> null);
    }

    static JsonArray expand(JsonArray input, List<Batch> batches, Function<String, Published> lookup) {
        JsonArray out = new JsonArray();
        Set<String> generated = new HashSet<>();
        boolean batched = false;
        for (JsonElement el : input) {
            if (!el.isJsonObject()) throw new IllegalArgumentException("Each plan step must be an object");
            JsonObject group = el.getAsJsonObject();
            if (!group.has("for_each_pos")) {
                out.add(group);
                continue;
            }
            batched = true;
            if (!group.keySet().equals(Set.of("id", "for_each_pos", "body_steps"))
                || !group.get("id").isJsonPrimitive() || !group.getAsJsonPrimitive("id").isString()
                || group.get("id").getAsString().isBlank() || !group.get("body_steps").isJsonArray()) {
                throw new IllegalArgumentException("Use {id, for_each_pos, body_steps} for a position batch");
            }
            JsonArray body = group.getAsJsonArray("body_steps");
            checkCount(body.size(), MAX_EXPANDED_STEPS - out.size());
            int limit = (MAX_EXPANDED_STEPS - out.size()) / body.size();
            JsonElement spec = group.get("for_each_pos");
            var resolved = resolve(spec, limit, lookup);
            var positions = resolved.points();
            var source = resolved.source();
            for (JsonElement raw : body) {
                if (!raw.isJsonObject()) throw new IllegalArgumentException("Batch action must be an object");
                JsonObject action = raw.getAsJsonObject();
                if (action.keySet().stream().anyMatch(CONFLICTS::contains) || !action.has("type")
                    || !action.get("type").isJsonPrimitive() || !ActionRegistry.requiresPosition(action.get("type").getAsString())) {
                    throw new IllegalArgumentException("Use positional actions without id, target, references or nested steps in body_steps");
                }
            }
            Batch batch = new Batch(group.get("id").getAsString(), positions, body.size(), source);
            batches.add(batch);
            for (int i = 0; i < positions.size(); i++) {
                BlockPosDto pos = positions.get(i);
                // Packed coordinates must not alias another target. The live level narrows these bounds at admission.
                if (pos.x() < -Level.MAX_LEVEL_SIZE || pos.x() >= Level.MAX_LEVEL_SIZE
                    || pos.z() < -Level.MAX_LEVEL_SIZE || pos.z() >= Level.MAX_LEVEL_SIZE
                    || BlockPos.getY(BlockPos.asLong(0, pos.y(), 0)) != pos.y()) {
                    if (source != null) throw new IllegalArgumentException("Referenced position outside world bounds");
                    throw new IllegalArgumentException("Position outside world bounds: " + pos.key());
                }
                JsonObject point = new JsonObject();
                point.addProperty("x", pos.x());
                point.addProperty("y", pos.y());
                point.addProperty("z", pos.z());
                int part = 0;
                for (JsonElement raw : body) {
                    JsonObject step = new JsonObject();
                    raw.getAsJsonObject().entrySet().forEach(e -> step.add(e.getKey(), e.getValue()));
                    String id = batch.stepId(i, part++);
                    generated.add(id);
                    step.addProperty("id", id);
                    step.add("pos", point);
                    out.add(step);
                }
            }
        }
        if (batched) {
            if (out.size() > MAX_EXPANDED_STEPS) throw new IllegalArgumentException("Too many expanded steps");
            Set<String> ids = new HashSet<>();
            for (JsonElement el : out) {
                JsonElement id = el.getAsJsonObject().get("id");
                if (id == null || !id.isJsonPrimitive() || !ids.add(id.getAsString())) {
                    throw new IllegalArgumentException("Every step in a batch plan needs a unique id");
                }
                rejectNestedAliases(el.getAsJsonObject(), generated, 0);
            }
        }
        return out;
    }

    private static void rejectNestedAliases(JsonObject step, Set<String> generated, int depth) {
        if (depth > ActionRegistry.MAX_NESTING_DEPTH) throw new IllegalArgumentException("Plan nesting too deep");
        for (String key : List.of("then_steps", "else_steps", "body_steps")) {
            if (!step.has(key) || !step.get(key).isJsonArray()) continue;
            for (var el : step.getAsJsonArray(key)) {
                if (!el.isJsonObject()) continue;
                var child = el.getAsJsonObject();
                var id = child.get("id");
                if (id != null && id.isJsonPrimitive() && generated.contains(id.getAsString())) {
                    throw new IllegalArgumentException("Nested step id conflicts with a position batch");
                }
                rejectNestedAliases(child, generated, depth + 1);
            }
        }
    }

    record Layout(List<BlockPosDto> points, Selection source) {}

    static Layout resolve(JsonElement spec, int limit, Function<String, Published> lookup) {
        if (!spec.isJsonObject() || !spec.getAsJsonObject().has("ref")) return new Layout(positions(spec, limit), null);
        var layout = spec.getAsJsonObject();
        var source = selection(layout, lookup);
        checkCount(source.points().size(), limit);
        var points = layout.has("offset") ? translated(source.points(), triple(layout.get("offset"))) : source.points();
        return new Layout(points, source);
    }

    private static Selection selection(JsonObject layout, Function<String, Published> lookup) {
        Set<String> keys = layout.has("offset") ? Set.of("ref", "select", "offset") : Set.of("ref", "select");
        if (!layout.keySet().equals(keys) || !layout.get("ref").isJsonPrimitive() || !layout.getAsJsonPrimitive("ref").isString()
            || !layout.get("select").isJsonPrimitive() || !layout.getAsJsonPrimitive("select").isString()) {
            throw new IllegalArgumentException("Use {ref,select,offset?} for a published position set");
        }
        var set = lookup.apply(layout.get("ref").getAsString());
        if (set == null) throw new Unavailable();
        return set.select(layout.get("select").getAsString());
    }

    private static void checkCount(int count, int limit) {
        if (count < 1 || count > limit) {
            throw new IllegalArgumentException("Position batch needs 1.." + MAX_EXPANDED_STEPS + " expanded steps");
        }
    }

    static List<BlockPosDto> positions(JsonElement spec, int limit) {
        List<BlockPosDto> result = new ArrayList<>();
        if (spec.isJsonArray()) {
            checkCount(spec.getAsJsonArray().size(), limit);
            for (JsonElement point : spec.getAsJsonArray()) result.add(position(point));
            return List.copyOf(result);
        }
        if (!spec.isJsonObject()) throw new IllegalArgumentException("Expected a position list or layout");
        JsonObject layout = spec.getAsJsonObject();
        if (layout.keySet().equals(Set.of("start", "stride", "count"))) {
            int count = integer(layout, "count");
            checkCount(count, limit);
            BlockPosDto start = position(layout.get("start"));
            BlockPosDto stride = position(layout.get("stride"));
            if (stride.x() == 0 && stride.y() == 0 && stride.z() == 0) {
                throw new IllegalArgumentException("Position stride must be nonzero");
            }
            for (int i = 0; i < count; i++) result.add(offset(start, stride, i));
            return List.copyOf(result);
        }
        if (layout.keySet().equals(Set.of("origin", "offsets")) && layout.get("offsets").isJsonArray()) {
            JsonArray offsets = layout.getAsJsonArray("offsets");
            checkCount(offsets.size(), limit);
            for (JsonElement point : offsets) result.add(triple(point));
            return translated(result, position(layout.get("origin")));
        }
        if (layout.keySet().equals(Set.of("origin", "size"))) {
            BlockPosDto size = triple(layout.get("size"));
            checkCount(size.x(), limit);
            checkCount(size.z(), limit / size.x());
            checkCount(size.y(), limit / size.x() / size.z());
            for (int y = 0; y < size.y(); y++) {
                for (int z = 0; z < size.z(); z++) {
                    for (int x = 0; x < size.x(); x++) result.add(new BlockPosDto(x, y, z));
                }
            }
            return translated(result, position(layout.get("origin")));
        }
        if (layout.keySet().equals(Set.of("origin", "layers")) && layout.get("layers").isJsonArray()) {
            return translated(layers(layout.getAsJsonArray("layers"), limit), position(layout.get("origin")));
        }
        throw new IllegalArgumentException("Expected a single for_each_pos layout");
    }

    private static List<BlockPosDto> layers(JsonArray layers, int limit) {
        List<BlockPosDto> points = new ArrayList<>();
        int depth = 0, width = 0;
        for (int y = 0; y < layers.size(); y++) {
            if (!layers.get(y).isJsonArray()) throw new IllegalArgumentException("Expected a layer of rows");
            JsonArray rows = layers.get(y).getAsJsonArray();
            if (y == 0) depth = rows.size();
            if (depth == 0 || rows.size() != depth) throw new IllegalArgumentException("Use equally deep, nonempty layers");
            for (int z = 0; z < depth; z++) {
                JsonElement row = rows.get(z);
                if (!row.isJsonPrimitive() || !row.getAsJsonPrimitive().isString()) {
                    throw new IllegalArgumentException("Expected a row string");
                }
                String mask = row.getAsString();
                if (y == 0 && z == 0) width = mask.length();
                if (width == 0 || mask.length() != width) throw new IllegalArgumentException("Use equally wide, nonempty rows");
                for (int x = 0; x < width; x++) {
                    if (mask.charAt(x) == '.') continue;
                    if (mask.charAt(x) != '#') throw new IllegalArgumentException("Use # for targets and . for gaps");
                    checkCount(points.size() + 1, limit);
                    points.add(new BlockPosDto(x, y, z));
                }
            }
        }
        checkCount(points.size(), limit);
        return points;
    }

    static List<BlockPosDto> translated(List<BlockPosDto> points, BlockPosDto delta) {
        return points.stream().map(p -> offset(p, delta, 1)).toList();
    }

    private static BlockPosDto triple(JsonElement el) {
        if (!el.isJsonArray() || el.getAsJsonArray().size() != 3) {
            throw new IllegalArgumentException("Expected integer triple [x,y,z]");
        }
        JsonArray t = el.getAsJsonArray();
        return new BlockPosDto(integer(t.get(0), "x"), integer(t.get(1), "y"), integer(t.get(2), "z"));
    }

    static BlockPosDto position(JsonElement el) {
        if (el == null || !el.isJsonObject()) throw new IllegalArgumentException("Use pos={x,y,z} with integer coordinates");
        JsonObject obj = el.getAsJsonObject();
        return new BlockPosDto(integer(obj, "x"), integer(obj, "y"), integer(obj, "z"));
    }

    static int integer(JsonObject obj, String name) {
        return integer(obj.get(name), name);
    }

    private static int integer(JsonElement value, String name) {
        if (value != null && value.isJsonPrimitive() && value.getAsJsonPrimitive().isNumber()) {
            try {
                return value.getAsBigDecimal().intValueExact();
            } catch (ArithmeticException | NumberFormatException ignored) {
                // Reject fractional or overflowing inputs instead of silently changing the target.
            }
        }
        throw new IllegalArgumentException("Expected integer " + name + " in position batch or pos={x,y,z}");
    }

    private static BlockPosDto offset(BlockPosDto p, BlockPosDto d, int i) {
        try {
            return new BlockPosDto(Math.toIntExact(p.x() + (long) i * d.x()),
                Math.toIntExact(p.y() + (long) i * d.y()), Math.toIntExact(p.z() + (long) i * d.z()));
        } catch (ArithmeticException overflow) {
            throw new IllegalArgumentException("Position batch exceeds integer coordinate range");
        }
    }
}
