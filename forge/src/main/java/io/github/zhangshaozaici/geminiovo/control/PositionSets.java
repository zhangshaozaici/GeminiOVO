package io.github.zhangshaozaici.geminiovo.control;

import io.github.zhangshaozaici.geminiovo.evidence.OperationJournal.BlockWrite;
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto;
import io.github.zhangshaozaici.geminiovo.perception.BlockHistory.Scope;
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy;
import net.minecraft.server.level.ServerLevel;

import javax.annotation.Nullable;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.function.Function;

/** One ordered layout per submitted batch. Each cell may have several actions. */
public final class PositionSets {
    public record Batch(String id, List<BlockPosDto> points, int parts, @Nullable Selection source) {
        public Batch { points = List.copyOf(points); }

        public String stepId(int cell, int part) {
            return id + "_" + (cell + 1) + "_" + (part + 1);
        }
    }

    public record Selection(String ref, List<BlockPosDto> points) {}

    public static final class Unavailable extends IllegalArgumentException {
        public Unavailable() {
            super("Missing or expired position set. Use a published ref from this session or explicit positions");
        }
    }

    public record Published(String ref, Scope scope, List<BlockPosDto> targets,
                            List<BlockPosDto> satisfied, List<BlockPosDto> written) {
        public Selection select(String name) {
            List<BlockPosDto> points = switch (name) {
                case "targets" -> targets;
                case "satisfied" -> satisfied;
                case "written" -> written;
                default -> throw new IllegalArgumentException("Select targets, satisfied or written");
            };
            if (points.isEmpty()) throw new IllegalArgumentException("Empty " + name + " selection. Choose a nonempty position set");
            return new Selection(ref, points);
        }

        public Map<String, Object> summary() {
            return Map.of("ref", ref, "targets", targets.size(), "satisfied", satisfied.size(), "written", written.size());
        }
    }

    private final Scope scope;
    private final List<Batch> batches;
    private final Map<String, BlockPosDto> writes = new HashMap<>();

    public PositionSets(Scope scope, List<Batch> batches) {
        this.scope = scope;
        this.batches = List.copyOf(batches);
    }

    Scope scope() { return scope; }

    List<BlockPosDto> sourcePoints() {
        return batches.stream().filter(batch -> batch.source() != null)
            .flatMap(batch -> batch.source().points().stream()).distinct().toList();
    }

    /** Recheck the original cells as well as the translated actions, only after the duplicate lookup. */
    @Nullable String sourceError(Function<String, Published> lookup, AccessPolicy access, @Nullable ServerLevel level) {
        for (var batch : batches) {
            var selection = batch.source();
            if (selection == null) continue;
            var source = lookup.apply(selection.ref());
            if (source == null) return "POSITION_REF_EXPIRED";
            if (!scope.equals(source.scope())) return "POSITION_REF_FORBIDDEN";
            for (var pos : selection.points()) {
                if (access.isBlockProtectedForModify(scope.dimension(), pos)
                    || level != null && access.checkContainerAccess(level, pos) == AccessPolicy.ContainerAccess.PRIVATE_DENIED) {
                    return "POSITION_REF_FORBIDDEN";
                }
            }
        }
        return null;
    }

    /** Same confirmed changes as BlockHistory, retained for this job even if the history rolls over. */
    void record(Scope writer, BlockWrite write) {
        if (scope.equals(writer) && "target".equals(write.purpose())) {
            writes.put(write.stepId(), write.change().pos());
        }
    }

    Map<String, Published> publish(String jobId, int revision, @Nullable BlockGoals.Report report) {
        var goals = new HashMap<String, BlockGoals.Target>();
        if (report != null) report.targets().forEach(goal -> goals.put(goal.stepId(), goal));
        var result = new LinkedHashMap<String, Published>();
        for (Batch batch : batches) {
            var satisfied = new ArrayList<BlockPosDto>();
            var written = new ArrayList<BlockPosDto>();
            for (int cell = 0; cell < batch.points().size(); cell++) {
                BlockPosDto pos = batch.points().get(cell);
                boolean hasGoal = false, matched = true, changed = false;
                for (int part = 0; part < batch.parts(); part++) {
                    String id = batch.stepId(cell, part);
                    var goal = goals.get(id);
                    if (goal != null) {
                        hasGoal = true;
                        matched &= "satisfied".equals(goal.status()) && pos.equals(goal.pos());
                    }
                    changed |= pos.equals(writes.get(id));
                }
                if (hasGoal && matched) satisfied.add(pos);
                if (changed) written.add(pos);
            }
            String ref = jobId + "/" + revision + "/" + batch.id();
            result.put(batch.id(), new Published(ref, scope, batch.points(), List.copyOf(satisfied), List.copyOf(written)));
        }
        return Map.copyOf(result);
    }
}
