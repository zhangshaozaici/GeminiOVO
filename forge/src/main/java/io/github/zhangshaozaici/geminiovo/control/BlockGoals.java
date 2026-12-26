package io.github.zhangshaozaici.geminiovo.control;

import io.github.zhangshaozaici.geminiovo.interaction.BlockAim;
import io.github.zhangshaozaici.geminiovo.interaction.BlockGoal;
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto;
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.EffectsState;
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.OperationReceiptView;
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanStepDto;
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy;
import net.minecraft.server.level.ServerLevel;

import javax.annotation.Nullable;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

/** Keeps the resolved targets and their own write receipts across preemption and journal eviction.
 * Plan expansion and tail edits preserve the indices of already dispatched steps. */
public final class BlockGoals {
    public record Target(String stepId, @Nullable BlockPosDto pos, String expectedItem, Map<String, String> expectedState,
                         String status, @Nullable String actualBlock, Map<String, String> actualState,
                         boolean written, @Nullable String opId) {}

    public record Report(List<Target> targets, int satisfied, int written, int conflicts, int unknown,
                         int unattempted, int remainingBreak, int remainingPlace) {
        @Nullable String problem() {
            for (Target target : targets) {
                if (!"satisfied".equals(target.status())) {
                    return "Block goal " + target.status() + " for " + target.stepId() +
                        (target.pos() == null ? "" : " at " + target.pos().key());
                }
            }
            return null;
        }
    }

    private final Map<Integer, PlanStepDto> attempted = new HashMap<>();
    private final Map<Integer, OperationReceiptView> writes = new HashMap<>();

    void begin(int index, PlanStepDto step) {
        attempted.put(index, step);
    }

    void retainPrefix(int end) {
        attempted.keySet().removeIf(index -> index >= end);
        writes.keySet().removeIf(index -> index >= end);
    }

    void record(int index, @Nullable OperationReceiptView op) {
        var step = attempted.get(index);
        if (step != null && op != null && step.id().equals(op.stepId()) && step.type().equals(op.kind())) {
            writes.put(index, op);
        }
    }

    @Nullable Report review(List<PlanStepDto> steps, @Nullable ServerLevel level, AccessPolicy policy,
                            int remainingBreak, int remainingPlace) {
        var targets = new ArrayList<Target>();
        int satisfied = 0, written = 0, conflicts = 0, unknown = 0, unattempted = 0;
        for (int i = 0; i < steps.size(); i++) {
            var step = attempted.getOrDefault(i, steps.get(i));
            if (!step.ensureBlock()) continue;
            var op = writes.get(i);
            boolean confirmed = op != null && op.effects() == EffectsState.CONFIRMED && op.pendingUnknownCount() == 0;
            if (confirmed) written++;
            var check = attempted.containsKey(i) ? BlockGoal.inspect(level, policy, step)
                : new BlockGoal.Inspection(BlockGoal.Result.UNKNOWN);
            String status;
            if (!attempted.containsKey(i)) {
                unattempted++;
                status = "unattempted";
            } else if (check.result() == BlockGoal.Result.UNKNOWN || check.result() == BlockGoal.Result.PROTECTED
                || op != null && (op.effects() == EffectsState.UNKNOWN || op.pendingUnknownCount() > 0)) {
                unknown++;
                status = "unknown";
            } else if (check.result() == BlockGoal.Result.MATCH) {
                satisfied++;
                status = "satisfied";
            } else {
                conflicts++;
                status = "conflict";
            }
            targets.add(new Target(step.id(), step.targetPos(), "break_block".equals(step.type()) ? "minecraft:air" : step.itemId(),
                BlockAim.expected(step), status, check.block(), check.properties(), confirmed, op == null ? null : op.opId()));
        }
        return targets.isEmpty() ? null : new Report(List.copyOf(targets), satisfied, written, conflicts, unknown,
            unattempted, remainingBreak, remainingPlace);
    }
}
