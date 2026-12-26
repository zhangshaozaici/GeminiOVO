package io.github.zhangshaozaici.geminiovo.perception;

import io.github.zhangshaozaici.geminiovo.evidence.OperationJournal.BlockWrite;
import io.github.zhangshaozaici.geminiovo.model.BlockChange;
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto;
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy;

import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.function.Function;

/** Game-thread only. Confirmed operations are historical values, not authority to act. */
public final class BlockHistory {
    public record Scope(String world, UUID companion, UUID owner, String dimension) {}
    private record Key(Scope scope, String job, String operation) {}
    public record Entry(Scope scope, BlockWrite write) {
        Key key() { return new Key(scope, write.jobId(), write.opId()); }
    }
    private final HashSet<Key> recorded = new HashSet<>();
    private final HashSet<Scope> incomplete = new HashSet<>();
    private final ArrayDeque<Entry> writes = new ArrayDeque<>();

    public static final int MAX_WRITES = 2048;

    public List<Entry> exportRecords() {
        return List.copyOf(writes);
    }

    public List<Scope> incompleteScopes() { return List.copyOf(incomplete); }

    public void markIncomplete(Scope scope) {
        if (scope.owner() != null) incomplete.add(scope);
    }

    public void record(Scope scope, BlockWrite write) {
        if (scope.owner() == null || !scope.dimension().equals(write.change().dimension())) return;
        var entry = new Entry(scope, write);
        if (!recorded.add(entry.key())) return;
        if (writes.size() >= MAX_WRITES) {
            var expired = writes.removeLast();
            recorded.remove(expired.key());
            markIncomplete(expired.scope());
        }
        writes.addFirst(entry);
    }

    public static final int MAX_RESULTS = 64;

    /** A null center searches the bounded history without inspecting other world cells. */
    public record Query(BlockPosDto center, int radius, int verticalRadius, String source,
                        String jobId, String blockId, int limit) {
        public Query {
            if (radius < 0 || verticalRadius < 0 || limit < 1) {
                throw new IllegalArgumentException("Spatial radii must be non-negative and limit must be positive");
            }
            limit = Math.min(limit, MAX_RESULTS);
        }

        // The flag describes the requested range, independent of any hidden matching history.
        boolean intersectsProtection(AccessPolicy access, String dimension) {
            if (center != null && radius == 0 && verticalRadius == 0)
                return access.isBlockProtectedForModify(dimension, center);
            for (var chest : access.listPrivateChestsWithDimension()) {
                if (dimension.equals(chest.dimensionId()) && intersects(chest.pos(), chest.pos())) return true;
            }
            for (var zone : access.listZones()) {
                if (dimension.equals(zone.dimensionId()) && intersects(zone.min(), zone.max())) return true;
            }
            return false;
        }

        boolean intersects(BlockPosDto a, BlockPosDto b) {
            return center == null || (overlaps(center.x(), radius, a.x(), b.x())
                && overlaps(center.z(), radius, a.z(), b.z())
                && overlaps(center.y(), verticalRadius, a.y(), b.y()));
        }

        private static boolean overlaps(long x, int radius, int a, int b) {
            return x + radius >= Math.min(a, b) && x - radius <= Math.max(a, b);
        }

        boolean matches(BlockWrite write) {
            if (source != null && !source.equals(write.source())) return false;
            if (jobId != null && !jobId.equals(write.jobId())) return false;
            var change = write.change();
            if (blockId != null && !blockId.equals(change.before().blockId())
                && !blockId.equals(change.after().blockId())) return false;
            return intersects(change.pos(), change.pos());
        }
    }

    public record Reading(boolean readable, BlockChange.State state) {}

    public Map<String, Object> query(Scope scope, AccessPolicy access, BlockPosDto target,
                                     Function<BlockPosDto, Reading> readCurrent) {
        return query(scope, access, new Query(target, 0, 0, null, null, null, 16), readCurrent);
    }

    public Map<String, Object> query(Scope scope, AccessPolicy access, Query query,
                                     Function<BlockPosDto, Reading> readCurrent) {
        var current = new HashMap<BlockPosDto, Reading>();
        boolean truncated = false;
        boolean unreadable = query.intersectsProtection(access, scope.dimension());
        List<Map<String, Object>> entries = new ArrayList<>();
        for (Entry entry : writes) {
            if (!scope.equals(entry.scope())) continue;
            var write = entry.write();
            var change = write.change();
            var pos = change.pos();
            if (!query.matches(write) || access.isBlockProtectedForModify(scope.dimension(), pos)) continue;
            if (entries.size() >= query.limit() || current.size() >= MAX_RESULTS) {
                truncated = true;
                break;
            }
            var reading = current.computeIfAbsent(pos, readCurrent);
            if (!reading.readable()) {
                unreadable = true;
                continue;
            }
            var row = new LinkedHashMap<String, Object>(Map.of("pos", Map.of("x", pos.x(), "y", pos.y(), "z", pos.z()),
                "before", change.before().view(), "after", change.after().view(),
                "source", write.source(), "purpose", write.purpose(), "tick", write.tick(),
                "job_id", write.jobId(), "step_id", write.stepId(), "op_id", write.opId()));
            row.put("current", reading.state() == null ? null : reading.state().view());
            row.put("stale", !change.after().equals(reading.state()));
            row.put("current_status", reading.state() == null ? "unloaded"
                : change.after().equals(reading.state()) ? "unchanged" : "changed");
            entries.add(row);
        }
        // A page limit and eviction are different. Even a targeted empty result can be incomplete.
        if (incomplete.contains(scope)) return Map.of("entries", entries, "truncated", truncated,
            "unreadable", unreadable, "history_incomplete", true);
        return Map.of("entries", entries, "truncated", truncated, "unreadable", unreadable);
    }
}
