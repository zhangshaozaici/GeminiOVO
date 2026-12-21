package io.github.zhangshaozaici.geminiovo

import io.github.zhangshaozaici.geminiovo.action.ActionRegistry
import io.github.zhangshaozaici.geminiovo.control.UnresolvedDependencyGuard
import io.github.zhangshaozaici.geminiovo.evidence.OperationJournal
import io.github.zhangshaozaici.geminiovo.evidence.PacketEvidenceBus
import io.github.zhangshaozaici.geminiovo.interaction.BlockWriteRunner
import io.github.zhangshaozaici.geminiovo.interaction.WorldInteractions
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.EffectsState
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.JobStatus
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanBudgetDto
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanStepDto
import io.github.zhangshaozaici.geminiovo.planning.InterleaveContext
import io.github.zhangshaozaici.geminiovo.planning.InterleaveScheduler
import io.github.zhangshaozaici.geminiovo.planning.PlanState
import io.github.zhangshaozaici.geminiovo.planning.QueuedJobCandidate
import io.github.zhangshaozaici.geminiovo.planning.ReservationLedger
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class WaveDBlockAndBudgetTest {

    @Test
    fun `late cancellation cannot erase a dispatched block write or refund its pending budget`() {
        val journal = OperationJournal()
        val pos = BlockPosDto(3, 64, 1)
        val dim = "minecraft:overworld"
        val op = BlockWriteRunner.beginWrite(journal, OperationJournal.OpKind.PLACE_BLOCK, "place", "p",
            dim, pos, "minecraft:air", "minecraft:stone", null, 0, "session-1", 1, false, true)
        val rejected = WorldInteractions.ActionResult(WorldInteractions.Status.FAILED, "native FAIL",
            "minecraft:air", "minecraft:stone")
        assertTrue(BlockWriteRunner.recordInteractionResult(journal, op.opId, rejected, 1L))
        BlockWriteRunner.cancelUnissued(journal, op.opId, 2, "stale cancellation")
        assertEquals(1, journal.countPlaceBudgetUsed("place"))
        assertEquals(EffectsState.UNKNOWN, journal.buildJobReceipt("place").effects)
        assertTrue(journal.hasPendingUnknown("place"))
        journal.onEvidence(PacketEvidenceBus.BlockUpdateEvidence("placed", 3, pos, "minecraft:stone", dim))
        assertEquals(EffectsState.CONFIRMED, journal.buildJobReceipt("place").effects)
        assertEquals(1, journal.countPlaceBudgetUsed("place"))
    }

    @Test
    fun `BlockWriteRunner owns break budget, pre-click cancel refund, dispatched failure preservation, and timeout polling`() {
        val journal = OperationJournal()
        val dim = "minecraft:overworld"
        val pos = BlockPosDto(4, 64, 4)

        // Break write counts budget once in journal; pre-click cancel refunds it to 0
        val op1 = BlockWriteRunner.beginWrite(
            journal, OperationJournal.OpKind.BREAK_BLOCK, "j1", "s1", dim, pos,
            "minecraft:oak_log", "minecraft:air", "oak_log", 0L, "session-1", 10L,
            true, false
        )
        assertEquals(1, journal.countBreakBudgetUsed("j1"))
        BlockWriteRunner.cancelUnissued(journal, op1.opId, 11L, "aborted_pre_click")
        assertEquals(0, journal.countBreakBudgetUsed("j1"))

        // Dispatched break -> WAITING -> TIMED_OUT_UNKNOWN -> late confirm -> CONFIRMED
        val op2 = BlockWriteRunner.beginWrite(
            journal, OperationJournal.OpKind.BREAK_BLOCK, "j1", "s2", dim, pos,
            "minecraft:oak_log", "minecraft:air", "oak_log", 0L, "session-1", 12L,
            true, false
        )
        BlockWriteRunner.markDispatched(journal, op2.opId)
        assertEquals(1, journal.countBreakBudgetUsed("j1"))
        assertEquals(BlockWriteRunner.PollStatus.WAITING, BlockWriteRunner.pollBlockReceipt(journal, op2.opId, 5L, 30L, 17L, "to").status())
        assertEquals(BlockWriteRunner.PollStatus.TIMED_OUT_UNKNOWN, BlockWriteRunner.pollBlockReceipt(journal, op2.opId, 30L, 30L, 42L, "to").status())
        assertEquals(EffectsState.UNKNOWN, journal.getOperation(op2.opId).effects)
        journal.onEvidence(PacketEvidenceBus.BlockUpdateEvidence("pkt-late", 45L, pos, "minecraft:air", dim, "air"))
        assertEquals(BlockWriteRunner.PollStatus.CONFIRMED, BlockWriteRunner.pollBlockReceipt(journal, op2.opId, 33L, 30L, 45L, "to").status())

        // Failed use_block with beforeBlockId == null and !placedSideEffect cancels cleanly
        val op3 = BlockWriteRunner.beginWrite(
            journal, OperationJournal.OpKind.USE_BLOCK, "j2", "u1", dim, pos,
            "minecraft:lever", null, "lever", 0L, "session-1", 50L,
            false, false
        )
        val preClickFail = WorldInteractions.ActionResult(WorldInteractions.Status.FAILED, "blocked", null, null, false)
        assertFalse(BlockWriteRunner.recordInteractionResult(journal, op3.opId, preClickFail, 50L))
        assertEquals(EffectsState.NONE, journal.getOperation(op3.opId).effects)

        // Failed use_block with beforeBlockId != null stays dispatched (must NOT cancel!)
        val op4 = BlockWriteRunner.beginWrite(
            journal, OperationJournal.OpKind.USE_BLOCK, "j2", "u2", dim, pos,
            "minecraft:lever", null, "lever", 0L, "session-1", 51L,
            false, false
        )
        val dispatchedFail = WorldInteractions.ActionResult(WorldInteractions.Status.FAILED, "server_rejected_after_call", "minecraft:lever", null, false)
        assertTrue(BlockWriteRunner.recordInteractionResult(journal, op4.opId, dispatchedFail, 51L))
        assertEquals(EffectsState.UNKNOWN, journal.getOperation(op4.opId).effects)

        // Failed use_block with placedSideEffect == true stays dispatched
        val op5 = BlockWriteRunner.beginWrite(
            journal, OperationJournal.OpKind.USE_BLOCK, "j2", "u3", dim, pos,
            "minecraft:chest", null, "chest", 0L, "session-1", 52L,
            false, false
        )
        val sideEffectFail = WorldInteractions.ActionResult(WorldInteractions.Status.FAILED, "placed", null, null, true)
        assertTrue(BlockWriteRunner.recordInteractionResult(journal, op5.opId, sideEffectFail, 52L))
        assertEquals(EffectsState.UNKNOWN, journal.getOperation(op5.opId).effects)
        assertEquals(1, journal.countPlaceBudgetUsed("j2"))
    }

    @Test
    fun `InterleaveScheduler honors blockedByUnresolved from UnresolvedDependencyGuard and guard covers all registered action types`() {
        val waitStep = PlanStepDto("w", "wait", null, null, null, null, null, null, null, 20, 20, null, null, null, emptyList(), emptyList(), emptyList(), null, emptyMap())
        val primary = PlanState.createInitial("j-p", "r-p", "w1", "wait", PlanBudgetDto.defaults(), listOf(waitStep))
            .copy(status = JobStatus.WAITING, interleaveWindowOpen = true, stepStarted = true, stepStartTick = 1L)
        val sayStep = PlanStepDto("s", "say", null, null, null, null, null, null, null, null, null, "hi", null, null, emptyList(), emptyList(), emptyList(), null, emptyMap())
        val blockedCand = QueuedJobCandidate(
            state = PlanState.createInitial("j-blocked", "r-b", "w1", "blocked", PlanBudgetDto.defaults(), listOf(sayStep)),
            explicitOrderIndex = 0,
            blockedByUnresolved = true
        )
        val freeCand = QueuedJobCandidate(
            state = PlanState.createInitial("j-free", "r-f", "w1", "free", PlanBudgetDto.defaults(), listOf(sayStep)),
            explicitOrderIndex = 1,
            blockedByUnresolved = false
        )
        val ranked = InterleaveScheduler.rankEligibleCandidates(
            InterleaveContext(
                primaryState = primary, currentTick = 5L, stopped = false, cursorDirty = false,
                unresolvedWrites = emptyList(), queuedCandidates = listOf(blockedCand, freeCand),
                returnDeadlineTick = 20L
            ),
            ReservationLedger()
        )
        assertEquals(listOf("j-free"), ranked.map { it.state.jobId })

        // 32-action cross-matrix against an unresolved cursor/item footprint via single authority UnresolvedDependencyGuard
        val unresolved = listOf(
            OperationJournal.UnresolvedFootprint(
                "op-amb", "old", "menu_click", "minecraft:oak_log", BlockPosDto(1, 64, 1), setOf(BlockPosDto(1, 64, 1)),
                "minecraft:overworld", true, false
            )
        )
        val policy = AccessPolicy()
        for (type in ActionRegistry.allTypes()) {
            val step = PlanStepDto(
                "x-$type", type, BlockPosDto(1, 64, 1), null, null,
                if (type == "transfer_item") "take" else null,
                if (type in setOf("transfer_item", "drop_item", "deliver_to_owner", "equip_item", "place_block")) "minecraft:oak_log" else null,
                if (type in setOf("transfer_item", "drop_item", "deliver_to_owner", "craft", "smelt")) 1 else null,
                null, null, null, if (type == "say") "ok" else null, null, null,
                emptyList(), emptyList(), emptyList(), null, emptyMap()
            )
            val res = UnresolvedDependencyGuard.checkSingleStep(
                step, "new-job", null, policy, null, BlockPosDto(1, 64, 1), unresolved,
                UnresolvedDependencyGuard.CheckMode.STATIC_PLAN, false
            )
            assertTrue(res != null, "UnresolvedDependencyGuard returned null for $type")
            if (type in setOf("menu_click", "transfer_item", "use_item", "equip_item", "harvest_blocks")) {
                assertFalse(res.allowed(), "Expected $type to be blocked by ambiguous cursor/unresolved footprint")
            }
        }
    }
}
