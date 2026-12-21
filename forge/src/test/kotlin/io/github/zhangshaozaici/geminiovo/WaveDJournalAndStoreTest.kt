package io.github.zhangshaozaici.geminiovo

import io.github.zhangshaozaici.geminiovo.evidence.OperationJournal
import io.github.zhangshaozaici.geminiovo.evidence.PacketEvidenceBus
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.EffectsState
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.EvidenceSource
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.JobReceiptView
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanBudgetDto
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanStepDto
import io.github.zhangshaozaici.geminiovo.planning.PlanEngine
import io.github.zhangshaozaici.geminiovo.planning.PlanState
import io.github.zhangshaozaici.geminiovo.planning.PlanTickInput
import io.github.zhangshaozaici.geminiovo.planning.StepExecutionStatus
import io.github.zhangshaozaici.geminiovo.storage.CompanionStore
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class WaveDJournalAndStoreTest {

    private fun assertIncrementalMatchesFullScan(journal: OperationJournal, jobId: String, label: String) {
        val method = OperationJournal::class.java.getDeclaredMethod("buildJobReceiptFullScanForTest", String::class.java)
            .apply { isAccessible = true }
        val full = method.invoke(journal, jobId) as JobReceiptView
        val inc = journal.buildJobReceipt(jobId)
        assertEquals(full, inc, "Incremental receipt drifted from full scan at $label")
    }

    @Test
    fun `incremental OperationJournal matches full scan across 1, 10, 55, and 270+ evicted ops with late confirm and duplicates`() {
        val journal = OperationJournal()
        val dim = "minecraft:overworld"

        // Mixed job: take, put, deliver, break, place, cancel, late confirm, duplicate packet, ambiguous cursor
        val jobId = "j-mixed"
        val t1 = journal.beginTransferOp(
            jobId, "s-t1", OperationJournal.OpKind.TAKE, BlockPosDto(1, 64, 1), 1, 27,
            "minecraft:oak_log", 8, true, 1L, 16, 0, 0, mapOf(0 to 16), mapOf(), dim, listOf(BlockPosDto(1, 64, 1)), 1L
        )
        journal.markTransferClickIssued(t1.opId, true)
        assertIncrementalMatchesFullScan(journal, jobId, "after take issued")

        val b1 = journal.beginBlockOp(
            OperationJournal.OpKind.BREAK_BLOCK, jobId, "s-b1", dim, BlockPosDto(2, 64, 2),
            "minecraft:oak_log", "minecraft:air", "oak_log", 1L, "session-1", 2L
        )
        journal.markBreakBudgetCounted(b1.opId)
        journal.markTransferClickIssued(b1.opId, true)
        assertTrue(journal.hasPendingUnknown(jobId))
        journal.markOpMissingTimeout(b1.opId, 35L, "timeout")
        val verBeforeLate = journal.getJobReceiptVersion(jobId)
        assertIncrementalMatchesFullScan(journal, jobId, "after break timeout")

        val b1Ev = PacketEvidenceBus.BlockUpdateEvidence(
            "pkt-b1-late", 40L, BlockPosDto(2, 64, 2), "minecraft:air", dim, "air"
        )
        journal.onEvidence(b1Ev)
        val verAfterLate = journal.getJobReceiptVersion(jobId)
        assertTrue(verAfterLate > verBeforeLate, "Late confirm must advance receiptVersion")
        assertIncrementalMatchesFullScan(journal, jobId, "after break late confirm")

        // Duplicate identical packet must be idempotent on receiptVersion and totals
        journal.onEvidence(b1Ev)
        assertEquals(verAfterLate, journal.getJobReceiptVersion(jobId))
        assertIncrementalMatchesFullScan(journal, jobId, "after duplicate packet")

        // Cancel before click refunds break budget
        val bCancel = journal.beginBlockOp(
            OperationJournal.OpKind.BREAK_BLOCK, jobId, "s-bc", dim, BlockPosDto(3, 64, 2),
            "minecraft:oak_log", "minecraft:air", "oak_log", 1L, "session-1", 41L
        )
        journal.markBreakBudgetCounted(bCancel.opId)
        assertEquals(2, journal.countBreakBudgetUsed(jobId))
        journal.cancelOpBeforeClick(bCancel.opId, 42L, "aborted")
        assertEquals(1, journal.countBreakBudgetUsed(jobId))
        assertIncrementalMatchesFullScan(journal, jobId, "after cancel")

        // Partial delivery
        val d1 = journal.beginDeliveryOp(jobId, "s-d1", "minecraft:stick", 4, 43L, 4, 0, mapOf(36 to 4))
        val dropUuid = java.util.UUID.randomUUID()
        val ownerUuid = java.util.UUID.randomUUID()
        journal.registerThrownEntity(d1.opId, dropUuid, 4)
        journal.onEvidence(PacketEvidenceBus.DeliveryAttributionEvidence("pkt-d1", 44L, d1.opId, ownerUuid, dropUuid, "minecraft:stick", 2, 2))
        assertIncrementalMatchesFullScan(journal, jobId, "after partial delivery")

        // Ambiguous cursor click
        val mc = journal.beginMenuClickOp(
            jobId, "s-mc", BlockPosDto(1, 64, 1), 1, 27, 0, "minecraft:dirt", 45L,
            mapOf(0 to PacketEvidenceBus.SlotItemSnapshot(0, "minecraft:dirt", 1)), "minecraft:air", 0, dim, listOf(BlockPosDto(1, 64, 1)), 1L
        )
        journal.markTransferClickIssued(mc.opId, true)
        journal.markOpMissingTimeout(mc.opId, 80L, "missing sync")
        assertIncrementalMatchesFullScan(journal, jobId, "after ambiguous menu click")

        // Planning projection matches PlanEngine.tick decision with full receipt
        val step = PlanStepDto("s-d1", "deliver_to_owner", null, null, null, null, "minecraft:stick", 4, true, null, null, null, null, null, emptyList(), emptyList(), emptyList(), null, emptyMap())
        val state = PlanState.createInitial(jobId, "req-1", "w1", "goal", PlanBudgetDto.defaults(), listOf(step))
            .copy(awaitingOpId = d1.opId, awaitingStepIndex = 0, stepStarted = true, stepStartTick = 43L)
        val fullReceipt = journal.buildJobReceipt(jobId)
        val planReceipt = journal.buildJobReceiptForPlanning(jobId, d1.opId, "s-d1")
        assertTrue(planReceipt.operations().size <= 1)
        assertEquals(fullReceipt.effects(), planReceipt.effects())
        assertEquals(fullReceipt.evidenceSource(), planReceipt.evidenceSource())
        assertEquals(fullReceipt.pendingUnknownCount(), planReceipt.pendingUnknownCount())
        assertEquals(fullReceipt.deficitCount(), planReceipt.deficitCount())
        val outFull = PlanEngine.tick(
            state,
            PlanTickInput(
                worldId = "w1", currentTick = 90L, stopped = false,
                companionAlive = true, companionPresent = true, companionPos = BlockPosDto(0, 64, 0),
                ownerPresent = true, ownerPos = BlockPosDto(1, 64, 0), openContainerPos = null,
                stepExecStatus = StepExecutionStatus.WAITING_SYNC, stepExecDetail = "",
                latestReceipt = fullReceipt, companionInventoryCounts = mapOf("minecraft:stick" to 2),
                containerAccessAllowed = true
            )
        )
        val outPlan = PlanEngine.tick(
            state,
            PlanTickInput(
                worldId = "w1", currentTick = 90L, stopped = false,
                companionAlive = true, companionPresent = true, companionPos = BlockPosDto(0, 64, 0),
                ownerPresent = true, ownerPos = BlockPosDto(1, 64, 0), openContainerPos = null,
                stepExecStatus = StepExecutionStatus.WAITING_SYNC, stepExecDetail = "",
                latestReceipt = planReceipt, companionInventoryCounts = mapOf("minecraft:stick" to 2),
                containerAccessAllowed = true
            )
        )
        assertEquals(outFull.decision, outPlan.decision)

        // Eviction stress: 1, 10, 55, and 270 settled break ops preserve evicted break budget floor and exact receipt parity
        val evictJob = "j-evict"
        var seq = 100L
        for (i in 1..270) {
            val pos = BlockPosDto(10 + (i % 16), 64, 10 + (i / 16))
            val op = journal.beginBlockOp(
                OperationJournal.OpKind.BREAK_BLOCK, evictJob, "s-$i", dim, pos,
                "minecraft:stone", "minecraft:air", "stone", 1L, "session-1", seq
            )
            journal.markBreakBudgetCounted(op.opId)
            journal.markTransferClickIssued(op.opId, true)
            journal.onEvidence(
                PacketEvidenceBus.BlockUpdateEvidence("pkt-ev-$i", seq + 1, pos, "minecraft:air", dim, "air")
            )
            seq += 2
            if (i == 1 || i == 10 || i == 55 || i == 270) {
                assertIncrementalMatchesFullScan(journal, evictJob, "evictJob i=$i")
                assertEquals(i, journal.countBreakBudgetUsed(evictJob), "Break budget must stay monotonic through eviction at i=$i")
            }
        }
        assertFalse(journal.hasPendingUnknown(evictJob))
        assertEquals(EffectsState.CONFIRMED, journal.buildJobReceipt(evictJob).effects())
        assertEquals(EvidenceSource.SERVER_INBOUND_PACKET, journal.buildJobReceipt(evictJob).evidenceSource())
    }

    @Test
    fun `CompanionStore setters skip dirty flag on identical writes and mark dirty on real changes`() {
        val store = CompanionStore()
        store.setDirty(false)
        assertFalse(store.isDirty)

        // Identical empty writes leave store clean
        assertFalse(store.setStopState(false, 0L, "", emptyList()))
        assertFalse(store.setUnresolvedOps(emptyList()))
        assertFalse(store.setEnvironmentMemories(emptyList()))
        assertFalse(store.setSharedMemories(emptyList()))
        assertFalse(store.setReusableSteps(emptyList()))
        assertFalse(store.isDirty)

        // Real safety-critical stop state change marks dirty
        assertTrue(store.setStopState(true, 1L, "owner_stop", emptyList()))
        assertTrue(store.isDirty)
        store.setDirty(false)

        // Repeating same stop state does not mark dirty
        assertFalse(store.setStopState(true, 1L, "owner_stop", emptyList()))
        assertFalse(store.isDirty)

        // Adding an unresolved op marks dirty immediately; repeating identical list does not
        val rec = CompanionStore.UnresolvedOpRecord(
            "op-1", "j-1", "take", "minecraft:iron_ingot", 4, 0, 4, "unknown", 10L,
            BlockPosDto(1, 64, 1), "minecraft:overworld", listOf(BlockPosDto(1, 64, 1))
        )
        assertTrue(store.setUnresolvedOps(listOf(rec)))
        assertTrue(store.isDirty)
        store.setDirty(false)
        assertFalse(store.setUnresolvedOps(listOf(rec)))
        assertFalse(store.isDirty)

        // Shared memory mutation marks dirty immediately
        val mem = CompanionStore.SharedMemoryRecord(
            "base", "w1", "owner-1", "owner_told", true, 12L, 0L,
            "minecraft:overworld", BlockPosDto(0, 64, 0), "home", emptyList()
        )
        assertTrue(store.setSharedMemories(listOf(mem)))
        assertTrue(store.isDirty)
        store.setDirty(false)
        assertFalse(store.setSharedMemories(listOf(mem)))
        assertFalse(store.isDirty)
    }
}
