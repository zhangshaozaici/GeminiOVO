package io.github.zhangshaozaici.geminiovo.interaction;

import io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer;
import io.github.zhangshaozaici.geminiovo.evidence.OperationJournal;
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto;
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.EffectsState;
import net.minecraft.server.level.ServerLevel;

import javax.annotation.Nullable;

/**
 * Single shared block-write lifecycle runner used by ActionExecutor and PathFollower:
 * operation registration, budget accounting, pre-click cancellation, dispatched-failure
 * preservation, break abort, and inbound receipt timeout polling.
 */
public final class BlockWriteRunner {

    public enum PollStatus {
        WAITING,
        CONFIRMED,
        TIMED_OUT_UNKNOWN,
        MISSING
    }

    public record PollResult(
        PollStatus status,
        @Nullable OperationJournal.OperationRecord op,
        String detail
    ) {}

    private BlockWriteRunner() {}

    public static OperationJournal.OperationRecord beginWrite(
        OperationJournal journal,
        OperationJournal.OpKind kind,
        String jobId,
        String stepId,
        String dimId,
        BlockPosDto pos,
        @Nullable String beforeBlockId,
        @Nullable String expectedAfterBlockId,
        @Nullable String beforeBlockState,
        long baselineMenuGen,
        @Nullable String sessionId,
        long currentTick,
        boolean countBreakBudget,
        boolean countPlaceBudget
    ) {
        OperationJournal.OperationRecord op = journal.beginBlockOp(
            kind, jobId, stepId, dimId, pos,
            beforeBlockId, expectedAfterBlockId, beforeBlockState,
            baselineMenuGen, sessionId, currentTick
        );
        if (countBreakBudget) {
            journal.markBreakBudgetCounted(op.opId);
        }
        if (countPlaceBudget) {
            journal.markPlaceBudgetCounted(op.opId);
        }
        journal.markTransferClickIssued(op.opId, false);
        return op;
    }

    public static void markDispatched(OperationJournal journal, String opId) {
        journal.markTransferClickIssued(opId, true);
    }

    public static void cancelUnissued(OperationJournal journal, String opId, long currentTick, String reason) {
        journal.cancelOpBeforeClick(opId, currentTick, reason);
    }

    /**
     * The placement and block-use paths capture beforeBlockId when they call useItemOn,
     * including native PASS/FAIL results. Only preflight refusals can release a reservation.
     * @return whether the caller must await packet evidence
     */
    public static boolean recordInteractionResult(
        OperationJournal journal, String opId, WorldInteractions.ActionResult result, long currentTick
    ) {
        if (!result.ok() && result.beforeBlockId() == null && !result.placedSideEffect()) {
            cancelUnissued(journal, opId, currentTick, result.detail());
            return false;
        }
        if (result.placedSideEffect()) journal.markPlaceBudgetCounted(opId);
        markDispatched(journal, opId);
        return true;
    }

    public static void abortBreak(
        ServerLevel level,
        CompanionPlayer companion,
        @Nullable WorldInteractions.BreakSession session,
        @Nullable OperationJournal journal,
        @Nullable String opId,
        boolean clickIssued,
        long currentTick,
        String reason
    ) {
        if (session != null) {
            WorldInteractions.abortBlockBreak(companion, level, session);
        }
        if (journal != null && opId != null && !clickIssued) {
            journal.cancelOpBeforeClick(opId, currentTick, reason);
        }
    }

    public static PollResult pollBlockReceipt(
        OperationJournal journal,
        @Nullable String opId,
        long waitedTicks,
        long timeoutTicks,
        long currentTick,
        String timeoutReason
    ) {
        if (opId == null) {
            return new PollResult(PollStatus.MISSING, null, "Operation record missing");
        }
        OperationJournal.OperationRecord op = journal.getOperation(opId);
        if (op == null) {
            return new PollResult(PollStatus.MISSING, null, "Operation record missing");
        }
        if (op.settled && op.effects == EffectsState.CONFIRMED) {
            return new PollResult(PollStatus.CONFIRMED, op, op.detail);
        }
        if (waitedTicks >= timeoutTicks) {
            journal.markOpMissingTimeout(op.opId, currentTick, timeoutReason);
            return new PollResult(PollStatus.TIMED_OUT_UNKNOWN, op, timeoutReason);
        }
        return new PollResult(PollStatus.WAITING, op, "Awaiting inbound block update packet");
    }
}
