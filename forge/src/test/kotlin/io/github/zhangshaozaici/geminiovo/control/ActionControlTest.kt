package io.github.zhangshaozaici.geminiovo.control

import io.github.zhangshaozaici.geminiovo.action.ActionExecutor
import io.github.zhangshaozaici.geminiovo.evidence.OperationJournal
import io.github.zhangshaozaici.geminiovo.evidence.PacketEvidenceBus
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.JobStatus
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PauseReason
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanBudgetDto
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanStepDto
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy
import io.github.zhangshaozaici.geminiovo.protection.OwnerRegistry
import io.github.zhangshaozaici.geminiovo.storage.CompanionStore
import io.github.zhangshaozaici.geminiovo.storage.HomePaths
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotEquals
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.nio.file.Path
import java.util.Deque
import java.util.UUID

class ActionControlTest {

    private fun waitStep(id: String = "w", ticks: Int = 5): PlanStepDto =
        PlanStepDto(
            id, "wait", null, null, null, null, null, null,
            null, null, ticks, null, null, null,
            emptyList(), emptyList(), emptyList(), null, emptyMap()
        )

    private fun takeStep(id: String, pos: BlockPosDto?, itemId: String, count: Int = 1): PlanStepDto =
        PlanStepDto(
            id, "transfer_item", pos, null, null, "take", itemId, count,
            true, null, null, null, null, null,
            emptyList(), emptyList(), emptyList(), null, emptyMap()
        )

    private fun putStep(id: String, pos: BlockPosDto?, itemId: String, count: Int = 1): PlanStepDto =
        PlanStepDto(
            id, "transfer_item", pos, null, null, "put", itemId, count,
            true, null, null, null, null, null,
            emptyList(), emptyList(), emptyList(), null, emptyMap()
        )

    private fun closeStep(id: String = "close"): PlanStepDto =
        PlanStepDto(
            id, "close_container", null, null, null, null, null, null,
            null, null, null, null, null, null,
            emptyList(), emptyList(), emptyList(), null, emptyMap()
        )

    private fun branchHasItemStep(id: String, itemId: String, thenSteps: List<PlanStepDto>): PlanStepDto =
        PlanStepDto(
            id, "branch", null, null, null, null, null, null,
            null, null, null, null, null, "has_item:$itemId:1",
            thenSteps, emptyList(), emptyList(), null, emptyMap()
        )

    private fun newControl(
        tempDir: Path,
        maxDedupEntries: Int = RequestDedupIndex.DEFAULT_MAX_ENTRIES
    ): Triple<ActionControl, OperationJournal, ActionExecutor> {
        val registry = OwnerRegistry(HomePaths(tempDir))
        registry.bind(UUID.fromString("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"), "Owner")
        val policy = AccessPolicy()
        val journal = OperationJournal()
        val executor = ActionExecutor(policy, journal)
        val control = ActionControl(registry, policy, journal, executor, { _, _ -> }, maxDedupEntries)
        return Triple(control, journal, executor)
    }

    @Test
    fun `unknown effects barrier persists across calls and promotes unrelated job behind conflicting head`(@TempDir tempDir: Path) {
        val (control, journal, _) = newControl(tempDir)
        val ironChest = BlockPosDto(2, 64, 0)
        val goldChest = BlockPosDto(8, 64, 0)

        // Create an unresolved TAKE on ironChest / iron_ingot
        val unknownOp = journal.beginTransferOp(
            "job-unknown", "t1", OperationJournal.OpKind.TAKE, ironChest,
            7, 27, "minecraft:iron_ingot", 4, true, 10L,
            4, 0, 0, mapOf(0 to 4), mapOf(27 to 0)
        )
        journal.markTransferClickIssued(unknownOp.opId, true)
        journal.markJobInFlightStopped("job-unknown", 11L)

        val conflicting = control.submitPlan(
            "w1", "req-conflict", "take iron", PlanBudgetDto.defaults(),
            listOf(takeStep("t2", ironChest, "minecraft:iron_ingot")), true
        )
        assertNull(control.activeJobId, "Conflicting job must stay blocked while unresolved op exists")
        assertEquals(listOf(conflicting.jobId), control.listQueuedJobIds())

        // Repeated promotion ticks MUST keep conflicting job blocked
        control.promoteNextEligibleJob()
        control.promoteNextEligibleJob()
        assertNull(control.activeJobId)

        // Unrelated job queued behind conflicting head MUST be promoted ahead of it
        val unrelated = control.submitPlan(
            "w1", "req-gold", "take gold", PlanBudgetDto.defaults(),
            listOf(takeStep("t3", goldChest, "minecraft:gold_ingot")), true
        )
        assertEquals(unrelated.jobId, control.activeJobId)
        assertEquals(listOf(conflicting.jobId), control.listQueuedJobIds())

        // Simulate clearing active job via reset of only active slot -> conflicting still blocked across ticks
        control.triggerStop("check_barrier", 20L, null)
        control.unlockByBoundOwnerInGame(UUID.fromString("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"), "chat", 21L)
        val conflicting2 = control.submitPlan(
            "w1", "req-conflict-2", "take iron again", PlanBudgetDto.defaults(),
            listOf(takeStep("t4", ironChest, "minecraft:iron_ingot")), true
        )
        assertNull(control.activeJobId)
        control.promoteNextEligibleJob()
        assertNull(control.activeJobId)

        // Only a matching loss AND gain can reopen this resource.
        journal.onEvidence(PacketEvidenceBus.ContainerSlotPacketEvidence("late:7:0", 25L, 7, 1, 0, "minecraft:air", 0))
        journal.onEvidence(PacketEvidenceBus.ContainerSlotPacketEvidence("late:7:27", 25L, 7, 1, 27, "minecraft:iron_ingot", 4))
        control.promoteNextEligibleJob()
        assertEquals(conflicting2.jobId, control.activeJobId)
    }

    @Test
    fun `preempt defers when active job has unsettled write op and yields cleanly on wait step`(@TempDir tempDir: Path) {
        val (control, journal, _) = newControl(tempDir)
        val chest = BlockPosDto(2, 64, 0)

        val j1 = control.submitPlan(
            "w1", "req-write", "write", PlanBudgetDto.defaults(),
            listOf(takeStep("t1", chest, "minecraft:iron_ingot", 2)), true
        )
        val activeOp = journal.beginTransferOp(
            j1.jobId, "t1", OperationJournal.OpKind.TAKE, chest,
            5, 27, "minecraft:iron_ingot", 2, true, 1L,
            2, 0, 0, mapOf(0 to 2), mapOf(27 to 0)
        )
        journal.markTransferClickIssued(activeOp.opId, true)

        val j2 = control.submitPlan(
            "w1", "req-preempt-write", "preempt during write", PlanBudgetDto.defaults(),
            listOf(waitStep("w2", 3)), true, "preempt"
        )
        assertTrue(j2.ok)
        assertEquals(j1.jobId, control.activeJobId, "Must NOT preempt mid-write")
        assertEquals("deferred_preempt_write_in_flight", j2.message)

        // Normal job submitted afterward stays behind deferred preempt job
        val j3 = control.submitPlan(
            "w1", "req-normal", "normal queued", PlanBudgetDto.defaults(),
            listOf(waitStep("w3", 3)), true
        )
        assertEquals(j1.jobId, control.activeJobId)
        assertEquals(listOf(j3.jobId), control.listQueuedJobIds())

        // On a safe wait job, preempt yields immediately and restores cleanly
        journal.onEvidence(PacketEvidenceBus.ContainerSlotPacketEvidence("c:5:0", 2L, 5, 1, 0, "minecraft:air", 0))
        journal.onEvidence(PacketEvidenceBus.ContainerSlotPacketEvidence("c:5:27", 2L, 5, 1, 27, "minecraft:iron_ingot", 2))
        control.triggerStop("clear", 3L, null)
        control.unlockByBoundOwnerInGame(UUID.fromString("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"), "chat", 4L)

        val safe1 = control.submitPlan("w1", "req-safe1", "wait", PlanBudgetDto.defaults(), listOf(waitStep("ws1", 10)), true)
        val safe2 = control.submitPlan("w1", "req-safe2", "preempt wait", PlanBudgetDto.defaults(), listOf(waitStep("ws2", 2)), true, "preempt")
        assertEquals(safe2.jobId, control.activeJobId)
        assertEquals("preempted", safe2.message)
        assertNotNull(control.queryJob(safe1.jobId, null))
    }

    @Test
    fun `priority changes are conflicting requests, not safe retries`(@TempDir tempDir: Path) {
        val (control, _, _) = newControl(tempDir)
        fun submit(priority: String) = control.submitPlan(
            "w1", "same", "wait", PlanBudgetDto.defaults(), listOf(waitStep()), true, priority
        )
        val original = submit("normal")
        assertTrue(original.ok)
        val retry = submit("normal")
        assertTrue(retry.deduplicated)
        assertEquals(original.jobId, retry.jobId)
        assertEquals("REQUEST_CONFLICT", submit("urgent").errorCode,
            "A change in priority changes who may act next. Reject reuse of this request ID.")
    }

    @Test
    fun `pruning task history must not let an old request execute twice`(@TempDir tempDir: Path) {
        val (control, _, _) = newControl(tempDir)
        val owner = UUID.fromString("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
        var firstJobId = ""
        for (i in 1..270) {
            val sub = control.submitPlan("w1", "req-hist-$i", "hist", PlanBudgetDto.defaults(), listOf(waitStep()), true)
            if (i == 1) firstJobId = sub.jobId
            control.triggerStop("stop-$i", i.toLong(), null)
            control.unlockByBoundOwnerInGame(owner, "chat", i.toLong())
        }
        val active = control.submitPlan("w1", "req-live", "live", PlanBudgetDto.defaults(), listOf(waitStep()), true)
        assertNotNull(control.queryJob(active.jobId, null))
        val replay = control.submitPlan("w1", "req-hist-1", "hist", PlanBudgetDto.defaults(), listOf(waitStep()), true)
        assertEquals(firstJobId, replay.jobId, "Keep request identity after evicting the detailed history")
        assertTrue(replay.deduplicated)
        assertTrue(control.listQueuedJobIds().isEmpty())
    }

    @Test
    fun `modifyPlan rejects conflicting explicit, omitted-pos, and nested branch steps`(@TempDir tempDir: Path) {
        val (control, journal, _) = newControl(tempDir)
        val ironChest = BlockPosDto(2, 64, 0)

        val unknownOp = journal.beginTransferOp(
            "job-unknown", "t1", OperationJournal.OpKind.TAKE, ironChest,
            7, 27, "minecraft:iron_ingot", 4, true, 10L,
            4, 0, 0, mapOf(0 to 4), mapOf(27 to 0)
        )
        journal.markTransferClickIssued(unknownOp.opId, true)
        journal.markJobInFlightStopped("job-unknown", 11L)

        val j = control.submitPlan(
            "w1", "req-mod-safe", "wait safely", PlanBudgetDto.defaults(),
            listOf(waitStep("w1", 20)), true
        )
        assertTrue(j.ok)

        val explicitConflict = control.modifyPlan(
            j.jobId, j.planRev, listOf(putStep("p1", ironChest, "minecraft:iron_ingot", 1))
        )
        assertFalse(explicitConflict.ok)
        assertEquals("UNRESOLVED_CONFLICT", explicitConflict.errorCode)

        val omittedPosConflict = control.modifyPlan(
            j.jobId, j.planRev, listOf(takeStep("t-omit", null, "minecraft:gold_ingot", 1))
        )
        assertFalse(omittedPosConflict.ok)
        assertEquals("UNRESOLVED_CONFLICT", omittedPosConflict.errorCode)

        val nestedBranchConflict = control.modifyPlan(
            j.jobId, j.planRev,
            listOf(branchHasItemStep("b1", "minecraft:iron_ingot", listOf(waitStep("bw", 2))))
        )
        assertFalse(nestedBranchConflict.ok)
        assertEquals("UNRESOLVED_CONFLICT", nestedBranchConflict.errorCode)
        assertEquals(j.planRev, control.queryJob(j.jobId, null)!!.planRev)

        val nonConflicting = control.modifyPlan(
            j.jobId, j.planRev, listOf(waitStep("w2", 5))
        )
        assertTrue(nonConflicting.ok)
        assertEquals(j.planRev + 1, nonConflicting.planRev)
    }

    @Test
    fun `modifyPlan rejects edits while stop-locked`(@TempDir tempDir: Path) {
        val (control, _, _) = newControl(tempDir)
        val j = control.submitPlan(
            "w1", "req-stop-mod", "wait", PlanBudgetDto.defaults(),
            listOf(waitStep("w1", 10)), true
        )
        assertTrue(j.ok)
        control.triggerStop("owner_stop", 5L, null)

        val mod = control.modifyPlan(j.jobId, j.planRev, listOf(waitStep("w2", 5)))
        assertFalse(mod.ok)
        assertEquals("STOP_LOCKED", mod.errorCode)
    }

    @Test
    @Suppress("UNCHECKED_CAST")
    fun `preempted job whose completed step 0 touched conflicted chest is not blocked on unrelated remaining step`(@TempDir tempDir: Path) {
        val (control, journal, _) = newControl(tempDir)
        val ironChest = BlockPosDto(2, 64, 0)

        val j = control.submitPlan(
            "w1", "req-preempt-done0", "take then wait", PlanBudgetDto.defaults(),
            listOf(takeStep("t0", ironChest, "minecraft:iron_ingot", 1), waitStep("w1", 3)), true
        )
        assertTrue(j.ok)

        val jobsField = ActionControl::class.java.getDeclaredField("jobsById").apply { isAccessible = true }
        val activeField = ActionControl::class.java.getDeclaredField("activeJobId").apply { isAccessible = true }
        val preemptedField = ActionControl::class.java.getDeclaredField("preemptedJobIds").apply { isAccessible = true }
        val jobs = jobsField.get(control) as MutableMap<String, ActionControl.JobEntry>
        val preempted = preemptedField.get(control) as Deque<String>

        val entry = jobs[j.jobId]!!
        entry.state = entry.state.recordDecision(
            newStatus = JobStatus.QUEUED,
            newPauseReason = null,
            newDetail = "Yielded after completing step 0",
            newStepIndex = 1,
            newCompletedSteps = 1,
            newExecutedActionCount = 1,
            newTicksElapsed = 5,
            newStepStarted = false,
            newStepStartTick = -1L,
            rule = "test_yield_after_step_0"
        )
        activeField.set(control, null)
        preempted.addFirst(j.jobId)

        // Introduce an unresolved op on ironChest from a DIFFERENT job
        val otherOp = journal.beginTransferOp(
            "job-other", "t-other", OperationJournal.OpKind.TAKE, ironChest,
            9, 27, "minecraft:iron_ingot", 2, true, 12L,
            2, 0, 0, mapOf(0 to 2), mapOf(27 to 0)
        )
        journal.markTransferClickIssued(otherOp.opId, true)

        control.promoteNextEligibleJob()
        assertEquals(j.jobId, control.activeJobId, "Remaining wait step must not be blocked by completed step 0")
    }

    @Test
    fun `restorePersistedState and exportStoppedTodos preserve stop lock and generate distinct session jobIds`(@TempDir tempDir: Path) {
        val (control1, _, _) = newControl(tempDir)
        val listenerLocks = mutableListOf<Boolean>()
        control1.addStateChangeListener { listenerLocks.add(Thread.holdsLock(control1)) }

        val j1 = control1.submitPlan(
            "w1", "req-persist-1", "move iron", PlanBudgetDto.defaults(),
            listOf(waitStep("w1", 5), waitStep("w2", 5)), true
        )
        control1.triggerStop("manual_pause", 42L, null)
        assertTrue(control1.isStopped)
        assertEquals("manual_pause", control1.stopReason)
        assertEquals(listOf(false), listenerLocks, "Listener must execute outside ActionControl monitor lock")

        val exported = control1.exportStoppedTodos()
        assertEquals(1, exported.size)
        assertEquals(j1.jobId, exported[0].jobId)
        assertEquals("move iron", exported[0].goal)
        assertEquals(2, exported[0].totalSteps)
        assertEquals(42L, exported[0].stoppedAtTick)

        val (control2, _, _) = newControl(tempDir)
        control2.restorePersistedState(
            true,
            control1.stopGeneration,
            control1.stopReason,
            listOf(
                CompanionStore.StoppedTodoRecord(
                    exported[0].jobId, exported[0].requestId, exported[0].goal,
                    1, 2, 3, 1, 0, 0, 2, 1, 42L
                )
            )
        )
        assertTrue(control2.isStopped)
        assertEquals(control1.stopGeneration, control2.stopGeneration)
        assertEquals("manual_pause", control2.stopReason)
        assertNull(control2.activeJobId, "Restoring todos must never auto-start jobs")
        assertTrue(control2.listQueuedJobIds().isEmpty())
        assertEquals(listOf(j1.jobId), control2.listStoppedTodoJobIds())
        val reExported = control2.exportStoppedTodos()
        assertEquals(1, reExported.size)
        assertEquals("move iron", reExported[0].goal)
        assertEquals(3, reExported[0].confirmedTaken)
        assertEquals(2, reExported[0].pendingUnknownCount)

        val owner = UUID.fromString("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
        control2.unlockByBoundOwnerInGame(owner, "chat", 50L)
        assertFalse(control2.isStopped)
        assertEquals("", control2.stopReason)
        val j2 = control2.submitPlan(
            "w1", "req-persist-2", "fresh task", PlanBudgetDto.defaults(),
            listOf(waitStep("w3", 3)), true
        )
        assertNotEquals(j1.jobId, j2.jobId, "Cross-session jobIds must not collide")

        listenerLocks.clear()
        control2.addStateChangeListener { listenerLocks.add(Thread.holdsLock(control2)) }
        control2.clearForArenaReset(null)
        assertEquals(listOf(false), listenerLocks)
        assertTrue(control2.listStoppedTodoJobIds().isEmpty())
    }

    @Test
    fun `evicted request_id detects parameter conflicts and returns non-null status on replay`(@TempDir tempDir: Path) {
        val (control, _, _) = newControl(tempDir)
        val owner = UUID.fromString("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
        var firstJobId = ""
        for (i in 1..270) {
            val sub = control.submitPlan(
                "w1", "req-evict-$i", "hist-$i", PlanBudgetDto.defaults(), listOf(waitStep()), true
            )
            if (i == 1) firstJobId = sub.jobId
            control.triggerStop("stop-$i", i.toLong(), null)
            control.unlockByBoundOwnerInGame(owner, "chat", i.toLong())
        }
        assertNull(control.queryJob(firstJobId, null), "Detailed entry should be evicted")

        val replay = control.submitPlan(
            "w1", "req-evict-1", "hist-1", PlanBudgetDto.defaults(), listOf(waitStep()), true
        )
        assertTrue(replay.ok)
        assertTrue(replay.deduplicated)
        assertEquals(firstJobId, replay.jobId)
        assertEquals(JobStatus.STOPPED, replay.status)

        val conflict = control.submitPlan(
            "w1", "req-evict-1", "hist-1-changed", PlanBudgetDto.defaults(), listOf(waitStep()), true
        )
        assertFalse(conflict.ok)
        assertEquals("REQUEST_CONFLICT", conflict.errorCode)
        assertEquals(firstJobId, conflict.jobId)
        assertEquals(JobStatus.STOPPED, conflict.status)
    }

    @Test
    fun `small dedup index rejects 4th distinct request while preserving dedup and conflict checks for first 3`(@TempDir tempDir: Path) {
        val (control, _, _) = newControl(tempDir, maxDedupEntries = 3)
        val s1 = control.submitPlan("w1", "k1", "g1", PlanBudgetDto.defaults(), listOf(waitStep()), true)
        val s2 = control.submitPlan("w1", "k2", "g2", PlanBudgetDto.defaults(), listOf(waitStep()), true)
        val s3 = control.submitPlan("w1", "k3", "g3", PlanBudgetDto.defaults(), listOf(waitStep()), true)
        assertTrue(s1.ok && s2.ok && s3.ok)

        val s4 = control.submitPlan("w1", "k4", "g4", PlanBudgetDto.defaults(), listOf(waitStep()), true)
        assertFalse(s4.ok)
        assertEquals("DEDUP_CAPACITY_EXCEEDED", s4.errorCode)

        val dup1 = control.submitPlan("w1", "k1", "g1", PlanBudgetDto.defaults(), listOf(waitStep()), true)
        assertTrue(dup1.ok && dup1.deduplicated)
        assertEquals(s1.jobId, dup1.jobId)

        val conflict2 = control.submitPlan("w1", "k2", "g2-alt", PlanBudgetDto.defaults(), listOf(waitStep()), true)
        assertFalse(conflict2.ok)
        assertEquals("REQUEST_CONFLICT", conflict2.errorCode)
        assertEquals(s2.jobId, conflict2.jobId)
    }

    @Test
    @Suppress("UNCHECKED_CAST")
    fun `resumable paused job allows self close_container modify, stops to todo, and invalidates on companion death`(@TempDir tempDir: Path) {
        val (control, journal, _) = newControl(tempDir)
        val owner = UUID.fromString("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
        val chest = BlockPosDto(2, 64, 0)

        fun seedPausedWaiting(reqId: String): Pair<String, String> {
            val sub = control.submitPlan(
                "w1", reqId, "take then wait", PlanBudgetDto.defaults(),
                listOf(takeStep("t0", chest, "minecraft:iron_ingot", 2), waitStep("w1", 5)), true
            )
            val op = journal.beginTransferOp(
                sub.jobId, "t0", OperationJournal.OpKind.TAKE, chest,
                4, 27, "minecraft:iron_ingot", 2, true, 10L,
                2, 0, 0, mapOf(0 to 2), mapOf(27 to 0)
            )
            journal.markTransferClickIssued(op.opId, true)

            val jobsField = ActionControl::class.java.getDeclaredField("jobsById").apply { isAccessible = true }
            val activeField = ActionControl::class.java.getDeclaredField("activeJobId").apply { isAccessible = true }
            val queuedField = ActionControl::class.java.getDeclaredField("queuedJobIds").apply { isAccessible = true }
            val preemptedField = ActionControl::class.java.getDeclaredField("preemptedJobIds").apply { isAccessible = true }
            val pausedField = ActionControl::class.java.getDeclaredField("pausedWaitingJobIds").apply { isAccessible = true }
            val jobs = jobsField.get(control) as MutableMap<String, ActionControl.JobEntry>
            val queued = queuedField.get(control) as Deque<String>
            val preempted = preemptedField.get(control) as Deque<String>
            val pausedQueue = pausedField.get(control) as Deque<String>

            val entry = jobs[sub.jobId]!!
            entry.state = entry.state.recordDecision(
                newStatus = JobStatus.PAUSED,
                newPauseReason = PauseReason.UNKNOWN_EFFECTS,
                newDetail = "Awaiting late sync",
                newStepIndex = 0,
                newCompletedSteps = 0,
                newExecutedActionCount = 1,
                newTicksElapsed = 30,
                newStepStarted = false,
                newStepStartTick = -1L,
                newResumableOnReceiptConfirmation = true,
                newAwaitingOpId = op.opId,
                newAwaitingStepIndex = 0,
                rule = "pause_unknown_effects_t0"
            )
            if (activeField.get(control) == sub.jobId) {
                activeField.set(control, null)
            }
            queued.remove(sub.jobId)
            preempted.remove(sub.jobId)
            pausedQueue.addLast(sub.jobId)
            return sub.jobId to op.opId
        }

        // Case 1: self close_container modify allowed, then triggerStop transitions paused job to STOPPED todo
        val (job1, _) = seedPausedWaiting("req-paused-stop")
        assertEquals(listOf(job1), control.listPausedWaitingJobIds())

        val closeMod = control.modifyPlan(job1, 1, listOf(closeStep("c1")))
        assertTrue(closeMod.ok, "Replacing tail with close_container must ignore job's own unresolved op")
        assertEquals(2, closeMod.planRev)

        val badPutMod = control.modifyPlan(job1, 2, listOf(putStep("p1", chest, "minecraft:iron_ingot", 1)))
        assertFalse(badPutMod.ok)
        assertEquals("UNRESOLVED_CONFLICT", badPutMod.errorCode)

        control.triggerStop("stop_paused", 40L, null)
        assertTrue(control.listPausedWaitingJobIds().isEmpty())
        assertEquals(JobStatus.STOPPED, control.queryJob(job1, null)!!.status)
        assertTrue(control.listStoppedTodoJobIds().contains(job1))
        assertTrue(control.exportStoppedTodos().any { it.jobId == job1 })

        // Case 2: onCompanionDied invalidates a resumable paused job and clears pausedWaitingJobIds
        control.unlockByBoundOwnerInGame(owner, "chat", 41L)
        val (job2, _) = seedPausedWaiting("req-paused-die")
        assertEquals(listOf(job2), control.listPausedWaitingJobIds())
        control.onCompanionDied(45L, null)
        assertTrue(control.listPausedWaitingJobIds().isEmpty())
        assertEquals(JobStatus.INVALIDATED, control.queryJob(job2, null)!!.status)
    }

    @Test
    fun `invalid priority is rejected with INVALID_PARAMS`(@TempDir tempDir: Path) {
        val (control, _, _) = newControl(tempDir)
        val res = control.submitPlan(
            "w1", "req-bad-prio", "wait", PlanBudgetDto.defaults(), listOf(waitStep()), true, "turbo"
        )
        assertFalse(res.ok)
        assertEquals("INVALID_PARAMS", res.errorCode)
    }

    @Test
    fun `stopped todos retain per-job stoppedAtTick across later unlock and stop`(@TempDir tempDir: Path) {
        val (control, _, _) = newControl(tempDir)
        val owner = UUID.fromString("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")

        val jobA = control.submitPlan("w1", "req-stop-a", "job A", PlanBudgetDto.defaults(), listOf(waitStep("wa", 10)), true)
        assertTrue(jobA.ok)
        control.triggerStop("stop_a", 100L, null)

        control.unlockByBoundOwnerInGame(owner, "owner_chat", 150L)

        val jobB = control.submitPlan("w1", "req-stop-b", "job B", PlanBudgetDto.defaults(), listOf(waitStep("wb", 10)), true)
        assertTrue(jobB.ok)
        control.triggerStop("stop_b", 500L, null)

        val todos = control.exportStoppedTodos().associateBy { it.jobId() }
        assertEquals(100L, todos[jobA.jobId]?.stoppedAtTick(), "Job A must preserve its own stop tick 100")
        assertEquals(500L, todos[jobB.jobId]?.stoppedAtTick(), "Job B must preserve its own stop tick 500")
    }

    @Test
    fun `unresolved dependency guard enforces STATIC_PLAN vs BEFORE_EXECUTE close_container and virtualOpenPos`() {
        val chestA = BlockPosDto(2, 64, 0)
        val chestB = BlockPosDto(6, 64, 0)
        val policy = AccessPolicy()
        val sameJobFootprint = OperationJournal.UnresolvedFootprint(
            "op-1", "job-1", "take", "minecraft:iron_ingot",
            chestA, setOf(chestA), AccessPolicy.DEFAULT_DIMENSION, false, false
        )
        val openB = PlanStepDto(
            "oB", "open_container", chestB, null, null, null, null, null,
            null, null, null, null, null, null,
            emptyList(), emptyList(), emptyList(), null, emptyMap()
        )

        // Same-job unresolved op on chestA:
        // STATIC_PLAN + sameJobAwaitingUnresolved=true -> allowed
        assertTrue(
            UnresolvedDependencyGuard.checkSteps(
                listOf(closeStep("c1")), "job-1", null, policy, null, chestA, listOf(sameJobFootprint),
                UnresolvedDependencyGuard.CheckMode.STATIC_PLAN, true
            ).allowed()
        )
        // STATIC_PLAN + sameJobAwaitingUnresolved=false -> blocked
        assertFalse(
            UnresolvedDependencyGuard.checkSteps(
                listOf(closeStep("c1")), "job-1", null, policy, null, chestA, listOf(sameJobFootprint),
                UnresolvedDependencyGuard.CheckMode.STATIC_PLAN, false
            ).allowed()
        )
        // BEFORE_EXECUTE NEVER skips same-job unresolved op on close_container
        assertFalse(
            UnresolvedDependencyGuard.checkSteps(
                listOf(closeStep("c1")), "job-1", null, policy, null, chestA, listOf(sameJobFootprint),
                UnresolvedDependencyGuard.CheckMode.BEFORE_EXECUTE, true
            ).allowed()
        )
        assertFalse(
            UnresolvedDependencyGuard.checkSteps(
                listOf(closeStep("c1")), "job-1", null, policy, null, chestA, listOf(sameJobFootprint),
                UnresolvedDependencyGuard.CheckMode.BEFORE_EXECUTE, false
            ).allowed()
        )
        // Virtual open container tracking: open(chestB) then close checks against chestB, not conflicted chestA
        assertTrue(
            UnresolvedDependencyGuard.checkSteps(
                listOf(openB, closeStep("c2")), "job-2", null, policy, null, chestA, listOf(sameJobFootprint),
                UnresolvedDependencyGuard.CheckMode.STATIC_PLAN, false
            ).allowed()
        )
        // Closing after clearing virtualOpenPos uses currentOpenContainerPos=chestA -> blocked if another close follows
        assertFalse(
            UnresolvedDependencyGuard.checkSteps(
                listOf(openB, closeStep("c2"), closeStep("c3")), "job-2", null, policy, null, chestA, listOf(sameJobFootprint),
                UnresolvedDependencyGuard.CheckMode.STATIC_PLAN, false
            ).allowed()
        )
    }

    @Test
    fun `modifyPlan rejects close_container when same job is RUNNING with unresolved op`(@TempDir tempDir: Path) {
        val (control, journal, executor) = newControl(tempDir)
        val chest = BlockPosDto(2, 64, 0)
        val j = control.submitPlan(
            "w1", "req-run-close", "take then wait", PlanBudgetDto.defaults(),
            listOf(takeStep("t0", chest, "minecraft:iron_ingot", 2), waitStep("w1", 5)), true
        )
        val op = journal.beginTransferOp(
            j.jobId, "t0", OperationJournal.OpKind.TAKE, chest,
            4, 27, "minecraft:iron_ingot", 2, true, 10L,
            2, 0, 0, mapOf(0 to 2), mapOf(27 to 0)
        )
        journal.markTransferClickIssued(op.opId, true)

        val openField = ActionExecutor::class.java.getDeclaredField("openContainerPos").apply { isAccessible = true }
        openField.set(executor, chest)

        val mod = control.modifyPlan(j.jobId, j.planRev, listOf(closeStep("c1")))
        assertFalse(mod.ok, "Non-paused job with unresolved op on open container must not modify tail to close_container")
        assertEquals("UNRESOLVED_CONFLICT", mod.errorCode)
    }

    @Test
    fun `action registry declares all step types with validation and defaults`() {
        val types = io.github.zhangshaozaici.geminiovo.action.ActionRegistry.allTypes()
        assertTrue(types.isNotEmpty())
        assertEquals(types.size, io.github.zhangshaozaici.geminiovo.action.ActionRegistry.all().size)
        assertTrue(
            types.containsAll(
                listOf("look_at", "move_to", "break_block", "place_block", "use_block", "menu_click", "harvest_blocks", "equip_item")
            )
        )
        for (type in types) {
            assertNotNull(io.github.zhangshaozaici.geminiovo.action.ActionRegistry.get(type), "Missing spec for $type")
            val desc = io.github.zhangshaozaici.geminiovo.action.ActionRegistry.describeActions(type)
            @Suppress("UNCHECKED_CAST")
            val entries = desc["actions"] as? List<Map<String, Any?>> ?: emptyList()
            assertTrue(entries.any { it["type"] == type && it["example"] is Map<*, *> }, "Missing metadata for $type")
        }

        val badHotbar = PlanStepDto(
            "h1", "select_hotbar", null, null, null, null, null, null,
            null, null, null, null, null, null,
            emptyList(), emptyList(), emptyList(), null, emptyMap(),
            null, null, null, null, null, 9, null, null, null, null, null, null
        )
        assertNotNull(io.github.zhangshaozaici.geminiovo.action.ActionRegistry.validate(badHotbar))

        val goodMenu = PlanStepDto(
            "mc1", "menu_click", null, null, null, null, null, null,
            null, null, null, null, null, null,
            emptyList(), emptyList(), emptyList(), null, emptyMap(),
            0, 0, null, 1L, null, null, null, null, null, null, null, null
        )
        assertNull(io.github.zhangshaozaici.geminiovo.action.ActionRegistry.validate(goodMenu))
        assertEquals("PICKUP", io.github.zhangshaozaici.geminiovo.action.ActionRegistry.canonicalizeDefaults(goodMenu).clickType())

        val badCraft = PlanStepDto(
            "c1", "craft", null, null, null, null, null, 1,
            null, null, null, null, null, null,
            emptyList(), emptyList(), emptyList(), null, emptyMap()
        )
        assertNotNull(io.github.zhangshaozaici.geminiovo.action.ActionRegistry.validate(badCraft))
        val goodCraft = PlanStepDto(
            "c2", "craft", null, null, null, null, "minecraft:oak_planks", null,
            null, null, null, null, null, null,
            emptyList(), emptyList(), emptyList(), null, emptyMap(),
            null, null, null, null, null, null, null, null, null, null, null, null,
            "minecraft:oak_planks", null, null, null, null, null, null, null, null, null, null, null, null, null, null
        )
        assertNull(io.github.zhangshaozaici.geminiovo.action.ActionRegistry.validate(goodCraft))
        assertEquals(1, io.github.zhangshaozaici.geminiovo.action.ActionRegistry.canonicalizeDefaults(goodCraft).count())

        val badWakeWait = PlanStepDto(
            "w1", "wait", null, null, null, null, null, null,
            null, null, 5, null, null, null,
            emptyList(), emptyList(), emptyList(), null, emptyMap(),
            null, null, null, null, null, null, null, null, null, null, null, null,
            null, null, null, null, null, null, "  ", null, null, null, null, null, null, null, null
        )
        assertNotNull(io.github.zhangshaozaici.geminiovo.action.ActionRegistry.validate(badWakeWait))
        val badFromRef = PlanStepDto(
            "m1", "move_to", null, null, null, null, null, null,
            null, null, null, null, null, null,
            emptyList(), emptyList(), emptyList(), null, emptyMap(),
            null, null, null, null, null, null, null, null, null, null, null, null,
            null, null, null, null, null, null, null, " ", null, null, null, null, null, null, true
        )
        assertNotNull(io.github.zhangshaozaici.geminiovo.action.ActionRegistry.validate(badFromRef))
    }

}
