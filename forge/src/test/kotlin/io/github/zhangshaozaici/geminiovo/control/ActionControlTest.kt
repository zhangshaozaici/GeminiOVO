package io.github.zhangshaozaici.geminiovo.control

import io.github.zhangshaozaici.geminiovo.action.ActionExecutor
import io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer
import io.github.zhangshaozaici.geminiovo.evidence.OperationJournal
import io.github.zhangshaozaici.geminiovo.evidence.PacketEvidenceBus
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.JobStatus
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PauseReason
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanBudgetDto
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanStepDto
import io.github.zhangshaozaici.geminiovo.planning.ProposalOutcomeCode
import io.github.zhangshaozaici.geminiovo.planning.StepExecutionStatus
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy
import io.github.zhangshaozaici.geminiovo.protection.OwnerRegistry
import io.github.zhangshaozaici.geminiovo.storage.CompanionStore
import io.github.zhangshaozaici.geminiovo.storage.HomePaths
import it.unimi.dsi.fastutil.objects.Object2DoubleArrayMap
import net.minecraft.SharedConstants
import net.minecraft.core.BlockPos
import net.minecraft.network.protocol.game.ClientboundContainerClosePacket
import net.minecraft.network.protocol.game.ClientboundOpenScreenPacket
import net.minecraft.network.syncher.SynchedEntityData
import net.minecraft.resources.ResourceKey
import net.minecraft.server.level.ServerChunkCache
import net.minecraft.server.level.ServerLevel
import net.minecraft.world.Container
import net.minecraft.world.entity.Entity
import net.minecraft.world.entity.LivingEntity
import net.minecraft.world.entity.player.Inventory
import net.minecraft.world.entity.player.Player
import net.minecraft.world.food.FoodData
import net.minecraft.world.inventory.AbstractContainerMenu
import net.minecraft.world.inventory.InventoryMenu
import net.minecraft.world.inventory.Slot
import net.minecraft.world.item.ItemStack
import net.minecraft.world.level.Level
import net.minecraft.world.level.chunk.ChunkAccess
import net.minecraft.world.level.chunk.ChunkStatus
import net.minecraft.world.level.chunk.LevelChunk
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotEquals
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.BeforeAll
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import sun.misc.Unsafe
import java.nio.file.Path
import java.util.Deque
import java.util.Optional
import java.util.UUID

class ActionControlTest {

    companion object {
        @JvmStatic
        @BeforeAll
        fun initMinecraftVersion() {
            SharedConstants.tryDetectVersion()
            val f = net.minecraft.server.Bootstrap::class.java.getDeclaredField("isBootstrapped").apply { isAccessible = true }
            f.setBoolean(null, true)
            net.minecraft.core.registries.BuiltInRegistries.REGISTRY.keySet()
        }

        private fun <T> unused(): T = throw AssertionError("Stub constructor must not run")
    }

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

    private open class StubChunkCache : ServerChunkCache(
        unused(), unused(), unused(), unused(), unused(), unused(), 0, 0, false, unused(), unused(), unused()
    ) {
        var loadedChunks: MutableSet<Long> = mutableSetOf()
        var dummyChunk: LevelChunk? = null
        private fun key(cx: Int, cz: Int): Long = (cx.toLong() shl 32) or (cz.toLong() and 0xffffffffL)
        override fun hasChunk(cx: Int, cz: Int): Boolean = loadedChunks.contains(key(cx, cz))
        override fun getChunkNow(cx: Int, cz: Int): LevelChunk? =
            if (loadedChunks.contains(key(cx, cz))) dummyChunk else null
        override fun getChunk(cx: Int, cz: Int, status: ChunkStatus, load: Boolean): ChunkAccess? =
            getChunkNow(cx, cz)
    }

    private open class StubServerLevel : ServerLevel(
        unused(), unused(), unused(), unused(), unused(), unused(), unused(), false, 0L, emptyList(), false, null
    ) {
        var dimKey: ResourceKey<Level> = Level.OVERWORLD
        var chunkCache: StubChunkCache? = null
        var states: MutableMap<BlockPos, net.minecraft.world.level.block.state.BlockState> = mutableMapOf()
        override fun dimension(): ResourceKey<Level> = dimKey
        override fun getChunkSource(): ServerChunkCache = chunkCache!!
        override fun hasChunkAt(pos: BlockPos): Boolean = chunkCache!!.hasChunk(pos.x shr 4, pos.z shr 4)
        override fun getBlockState(pos: BlockPos): net.minecraft.world.level.block.state.BlockState =
            states[pos] ?: net.minecraft.world.level.block.Blocks.AIR.defaultBlockState()
        override fun getFluidState(pos: BlockPos): net.minecraft.world.level.material.FluidState =
            net.minecraft.world.level.material.Fluids.EMPTY.defaultFluidState()
        override fun getMinBuildHeight(): Int = -64
        override fun getHeight(): Int = 384
    }

    private class DummyOpenMenu(containerId: Int) : AbstractContainerMenu(null, containerId) {
        override fun quickMoveStack(player: Player, index: Int): ItemStack = ItemStack.EMPTY
        override fun stillValid(player: Player): Boolean = true
    }

    private fun allocateUnsafe(): Unsafe {
        val f = Unsafe::class.java.getDeclaredField("theUnsafe").apply { isAccessible = true }
        return f.get(null) as Unsafe
    }

    private fun setField(target: Any, ownerClass: Class<*>, name: String, value: Any?) {
        val f = ownerClass.getDeclaredField(name).apply { isAccessible = true }
        f.set(target, value)
    }

    private fun createStubLevel(dim: ResourceKey<Level> = Level.OVERWORLD): StubServerLevel {
        val unsafe = allocateUnsafe()
        val cache = unsafe.allocateInstance(StubChunkCache::class.java) as StubChunkCache
        cache.loadedChunks = mutableSetOf(((2 shr 4).toLong() shl 32) or ((0 shr 4).toLong() and 0xffffffffL))
        cache.dummyChunk = unsafe.allocateInstance(LevelChunk::class.java) as LevelChunk
        val level = unsafe.allocateInstance(StubServerLevel::class.java) as StubServerLevel
        level.dimKey = dim
        level.chunkCache = cache
        level.states = mutableMapOf()
        return level
    }

    @Suppress("UNCHECKED_CAST")
    private fun createStubCompanion(level: ServerLevel, pos: BlockPos = BlockPos(0, 64, 0)): Pair<CompanionPlayer, Inventory> {
        val unsafe = allocateUnsafe()
        val companion = unsafe.allocateInstance(CompanionPlayer::class.java) as CompanionPlayer
        val inv = Inventory(companion)
        val invMenu = unsafe.allocateInstance(InventoryMenu::class.java) as InventoryMenu
        setField(invMenu, AbstractContainerMenu::class.java, "carried", ItemStack.EMPTY)
        val entityData = SynchedEntityData(companion)
        val sharedFlagsId = Entity::class.java.getDeclaredField("DATA_SHARED_FLAGS_ID").apply { isAccessible = true }
            .get(null) as net.minecraft.network.syncher.EntityDataAccessor<Byte>
        val livingFlagsId = LivingEntity::class.java.getDeclaredField("DATA_LIVING_ENTITY_FLAGS").apply { isAccessible = true }
            .get(null) as net.minecraft.network.syncher.EntityDataAccessor<Byte>
        val healthId = LivingEntity::class.java.getDeclaredField("DATA_HEALTH_ID").apply { isAccessible = true }
            .get(null) as net.minecraft.network.syncher.EntityDataAccessor<Float>
        val sleepingId = LivingEntity::class.java.getDeclaredField("SLEEPING_POS_ID").apply { isAccessible = true }
            .get(null) as net.minecraft.network.syncher.EntityDataAccessor<Optional<BlockPos>>
        entityData.define(sharedFlagsId, 0.toByte())
        entityData.define(livingFlagsId, 0.toByte())
        entityData.define(healthId, 20.0f)
        entityData.define(sleepingId, Optional.empty())
        setField(companion, Entity::class.java, "level", level)
        setField(companion, Entity::class.java, "type", net.minecraft.world.entity.EntityType.PLAYER)
        setField(companion, Entity::class.java, "position", net.minecraft.world.phys.Vec3(pos.x + 0.5, pos.y.toDouble(), pos.z + 0.5))
        setField(companion, Entity::class.java, "blockPosition", pos)
        setField(companion, Entity::class.java, "deltaMovement", net.minecraft.world.phys.Vec3.ZERO)
        setField(companion, Entity::class.java, "removalReason", null)
        setField(companion, Entity::class.java, "entityData", entityData)
        setField(companion, Entity::class.java, "firstTick", true)
        setField(companion, Entity::class.java, "fluidHeight", Object2DoubleArrayMap<net.minecraft.tags.TagKey<net.minecraft.world.level.material.Fluid>>())
        setField(companion, Entity::class.java, "remainingFireTicks", 0)
        setField(companion, Entity::class.java, "passengers", com.google.common.collect.ImmutableList.of<Entity>())
        setField(companion, Entity::class.java, "vehicle", null)
        val attrs = net.minecraft.world.entity.ai.attributes.AttributeSupplier.builder()
            .add(net.minecraft.world.entity.ai.attributes.Attributes.MOVEMENT_SPEED)
            .build()
        setField(companion, LivingEntity::class.java, "attributes", net.minecraft.world.entity.ai.attributes.AttributeMap(attrs))
        setField(companion, LivingEntity::class.java, "useItem", ItemStack.EMPTY)
        setField(companion, Player::class.java, "inventory", inv)
        setField(companion, Player::class.java, "inventoryMenu", invMenu)
        setField(companion, Player::class.java, "foodData", FoodData())
        companion.containerMenu = invMenu
        return companion to inv
    }

    private fun openStep(id: String, pos: BlockPosDto): PlanStepDto =
        PlanStepDto(
            id, "open_container", pos, null, null, null, null, null,
            null, null, null, null, null, null,
            emptyList(), emptyList(), emptyList(), null, emptyMap()
        )

    private fun takeFromRefStep(id: String, ref: String, itemId: String, count: Int = 1): PlanStepDto =
        PlanStepDto(
            id, "transfer_item", null, null, null, "take", itemId, count,
            true, null, null, null, null, null,
            emptyList(), emptyList(), emptyList(), null, emptyMap(),
            null, null, null, null, null, null,
            null, null, null, null, null, null,
            null, null, null, null, null, null,
            null, ref, null, null, null, null, null, null, null
        )

    private fun proposeStep(
        id: String,
        proposalId: String,
        bodySteps: List<PlanStepDto>,
        targetPos: BlockPosDto? = null,
        detourBudgetTicks: Int? = null
    ): PlanStepDto = PlanStepDto(
        id, "propose_opportunistic", targetPos, null, null, null, null, null,
        null, null, null, "Side detour $proposalId", null, null,
        emptyList(), emptyList(), bodySteps, null, emptyMap(),
        null, null, null, null, null, null,
        null, null, null, null, null, null,
        null, null, null, null, null, null,
        null, null, null, null, null, null, proposalId, detourBudgetTicks, null
    )

    private fun sayStep(id: String, text: String): PlanStepDto =
        PlanStepDto(
            id, "say", null, null, null, null, null, null,
            null, null, null, text, null, null,
            emptyList(), emptyList(), emptyList(), null, emptyMap()
        )

    private fun deliverStep(id: String, itemId: String, count: Int): PlanStepDto =
        PlanStepDto(
            id, "deliver_to_owner", null, null, null, null, itemId, count,
            true, null, null, null, null, null,
            emptyList(), emptyList(), emptyList(), null, emptyMap()
        )

    @Test
    fun `R2 late evidence on stopped job updates receipt only and never wakes stopped job`(@TempDir tempDir: Path) {
        val (control, journal, _) = newControl(tempDir)
        val chest = BlockPosDto(2, 64, 0)
        val level = createStubLevel()
        val (companion, _) = createStubCompanion(level)

        val sub = control.submitPlan(
            "w1", "req-late-stop", "take then wait", PlanBudgetDto.defaults(),
            listOf(takeStep("t0", chest, "minecraft:iron_ingot", 2), waitStep("w1", 2)), true
        )
        val op = journal.beginTransferOp(
            sub.jobId, "t0", OperationJournal.OpKind.TAKE, chest,
            7, 27, "minecraft:iron_ingot", 2, true, 1L,
            2, 0, 0, mapOf(0 to 2), mapOf(27 to 0)
        )
        journal.markTransferClickIssued(op.opId, true)
        control.triggerStop("owner_stop", 2L, companion)
        assertTrue(control.isStopped)
        assertEquals(JobStatus.STOPPED, control.queryJob(sub.jobId, null)!!.status)

        // Even after unlock, late packets update the receipt only and MUST NOT revive the stopped job
        control.unlockByBoundOwnerInGame(UUID.fromString("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"), "chat", 3L)
        journal.onEvidence(PacketEvidenceBus.ContainerSlotPacketEvidence("late:7:0", 4L, 7, 1, 0, "minecraft:air", 0))
        journal.onEvidence(PacketEvidenceBus.ContainerSlotPacketEvidence("late:7:27", 4L, 7, 1, 27, "minecraft:iron_ingot", 2))
        control.onServerTick(null, level, "w1", 5L, companion, null)

        val q = control.queryJob(sub.jobId, null)!!
        assertEquals(JobStatus.STOPPED, q.status)
        assertEquals(2, q.receipt.takenCount)
        assertTrue(q.receipt.operations.single().lateEvidenceApplied)
        assertNull(control.activeJobId)
    }

    @Test
    @Suppress("UNCHECKED_CAST")
    fun `R2 onServerTick guard blocks own restored unresolved op and returnFromInterleave preserves unresolved container`(@TempDir tempDir: Path) {
        val (control, journal, executor) = newControl(tempDir)
        val chest = BlockPosDto(2, 64, 0)
        val level = createStubLevel()
        val (companion, _) = createStubCompanion(level)
        companion.containerMenu = DummyOpenMenu(9)

        // Case 1: Own restored unresolved footprint on chest is NOT in opsByJob, so step 0.5 / handoff must still block it
        val sub = control.submitPlan(
            "w1", "req-restored-own", "take iron", PlanBudgetDto.defaults(),
            listOf(takeStep("t0", chest, "minecraft:iron_ingot", 1)), true
        )
        journal.restoreUnresolvedRecords(
            listOf(
                CompanionStore.UnresolvedOpRecord(
                    "op-restored-1", sub.jobId, "take", "minecraft:iron_ingot",
                    1, 0, 1, "unknown", 1L, chest, AccessPolicy.DEFAULT_DIMENSION, listOf(chest)
                )
            )
        )
        control.onServerTick(null, level, "w1", 2L, companion, null)
        assertFalse(executor.hasActiveStep(), "Own restored unresolved footprint must block execution handoff")
        assertNotEquals(JobStatus.COMPLETED, control.queryJob(sub.jobId, null)!!.status)

        // Case 2: returnFromInterleave must NOT close an open container that has an unresolved write footprint
        val openField = ActionExecutor::class.java.getDeclaredField("openContainerPos").apply { isAccessible = true }
        openField.set(executor, chest)
        val activeInterleaveField = ActionControl::class.java.getDeclaredField("activeInterleave").apply { isAccessible = true }
        val jobsField = ActionControl::class.java.getDeclaredField("jobsById").apply { isAccessible = true }
        val jobs = jobsField.get(control) as MutableMap<String, ActionControl.JobEntry>
        val primaryEntry = jobs[sub.jobId]!!
        activeInterleaveField.set(
            control,
            io.github.zhangshaozaici.geminiovo.planning.ActiveInterleave(
                primaryEntry.jobId, primaryEntry.jobId, 1L, 5L,
                0, 0, 0, 0, emptyMap(), 0, 0, emptyMap()
            )
        )
        val returnMethod = ActionControl::class.java.getDeclaredMethod(
            "returnFromInterleave",
            ActionControl.JobEntry::class.java,
            ActionControl.JobEntry::class.java,
            CompanionPlayer::class.java,
            String::class.java,
            Long::class.javaPrimitiveType,
            ServerLevel::class.java
        ).apply { isAccessible = true }
        returnMethod.invoke(control, primaryEntry, primaryEntry, companion, "deadline", 5L, level)
        assertEquals(chest, executor.openContainerPos, "Must NOT close unresolved container during returnFromInterleave")
    }

    @Test
    fun `R8 ActionControl deducts pending outgoing ops, recomputes on modifyPlan, and releases on non-resumable pause`(@TempDir tempDir: Path) {
        val (control, journal, _) = newControl(tempDir)
        val level = createStubLevel()
        val (companion, inv) = createStubCompanion(level)
        inv.setItem(0, ItemStack(net.minecraft.world.item.Items.IRON_INGOT, 1))

        // Job A has an unresolved outgoing deliver for the sole iron ingot
        val opA = journal.beginDeliveryOp("job-a", "d0", "minecraft:iron_ingot", 1, 1L, 1, 0, mapOf(36 to 1))
        val dropUuid = UUID.randomUUID()
        journal.registerThrownEntity(opA.opId, dropUuid, 1)
        journal.onEvidence(PacketEvidenceBus.ContainerSlotPacketEvidence("d:0:36", 2L, 0, 1, 36, "minecraft:air", 0))
        journal.markJobInFlightStopped("job-a", 2L)

        // While opA is unresolved, modifyPlan rejects conflicting deliver_to_owner AND computePendingOutgoingByItem reserves 1 iron
        val jobB = control.submitPlan(
            "w1", "req-b-spend", "deliver iron", PlanBudgetDto.defaults(),
            listOf(waitStep("w0", 1)), true
        )
        val mod = control.modifyPlan(jobB.jobId, jobB.planRev, listOf(deliverStep("d1", "minecraft:iron_ingot", 1)))
        assertFalse(mod.ok)
        assertEquals("UNRESOLVED_CONFLICT", mod.errorCode)
        val pendingMethod = ActionControl::class.java.getDeclaredMethod("computePendingOutgoingByItem").apply { isAccessible = true }
        @Suppress("UNCHECKED_CAST")
        val pendingMap = pendingMethod.invoke(control) as Map<String, Int>
        assertEquals(1, pendingMap["minecraft:iron_ingot"])

        // Confirm opA with owner pickup attribution, then verify modifyPlan recomputes reservations cleanly and non-resumable pause releases them
        journal.onEvidence(
            PacketEvidenceBus.DeliveryAttributionEvidence(
                "del:opA", 3L, opA.opId, UUID.fromString("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"),
                dropUuid, "minecraft:iron_ingot", 1, 1
            )
        )
        journal.reconcileAtTick(4L)
        inv.setItem(0, ItemStack(net.minecraft.world.item.Items.IRON_INGOT, 3))
        inv.setItem(1, ItemStack(net.minecraft.world.item.Items.GOLD_INGOT, 2))
        val jobC = control.submitPlan(
            "w1", "req-c-res", "deliver gold then iron", PlanBudgetDto.defaults(),
            listOf(deliverStep("dg", "minecraft:gold_ingot", 2)), true, "normal", companion, level
        )
        assertTrue(jobC.ok)
        assertEquals(2, control.reservationLedger.reservedByOthers("other", "minecraft:gold_ingot"))
        val modC = control.modifyPlan(jobC.jobId, jobC.planRev, listOf(deliverStep("di", "minecraft:iron_ingot", 2)), level, companion)
        assertTrue(modC.ok, "Expected modifyPlan ok after opA confirmed, got ${modC.errorCode}: ${modC.message}")
        assertEquals(0, control.reservationLedger.reservedByOthers("other", "minecraft:gold_ingot"), "Old reservation released on modifyPlan")
        assertEquals(2, control.reservationLedger.reservedByOthers("other", "minecraft:iron_ingot"), "New tail reserved on modifyPlan")

        // Submit jobD asking for 20 iron when only 3 exist with require_full -> non-resumable pause releases reservations
        val strict = PlanStepDto(
            "ds", "deliver_to_owner", null, null, null, null, "minecraft:iron_ingot", 20,
            false, null, null, null, null, null,
            emptyList(), emptyList(), emptyList(), null, emptyMap(),
            null, null, null, null, null, null, null, null, "require_full", null, null, null
        )
        control.triggerStop("clear", 5L, companion)
        control.unlockByBoundOwnerInGame(UUID.fromString("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"), "chat", 6L)
        val jobD = control.submitPlan(
            "w1", "req-d-pause", "strict deliver", PlanBudgetDto.defaults(), listOf(strict), true, "normal", companion, level
        )
        assertEquals(3, control.reservationLedger.reservedByOthers("other", "minecraft:iron_ingot"))
        control.onServerTick(null, level, "w1", 7L, companion, null)
        val qD = control.queryJob(jobD.jobId, null)!!
        assertEquals(JobStatus.PAUSED, qD.status)
        assertEquals(PauseReason.INSUFFICIENT_STOCK, qD.pauseReason)
        assertEquals(0, control.reservationLedger.reservedByOthers("other", "minecraft:iron_ingot"), "Non-resumable pause must release reservations")
    }

    @Test
    @Suppress("UNCHECKED_CAST")
    fun `R10 live from_step_ref resolves open_container pos without hand-filled outputs and invalidates on revoke or close`(@TempDir tempDir: Path) {
        val (control, _, executor) = newControl(tempDir)
        val bus = PacketEvidenceBus(false)
        control.setEvidenceBus(bus)
        val level = createStubLevel()
        val (companion, _) = createStubCompanion(level)
        val chest = BlockPosDto(2, 64, 0)

        val job = control.submitPlan(
            "w1", "req-r10-live", "open then take", PlanBudgetDto.defaults(),
            listOf(openStep("s0", chest), takeFromRefStep("s1", "s0.pos", "minecraft:iron_ingot", 1)), true
        )
        assertTrue(job.ok)

        // Bind the same open packet, menu instance and generation used by the executor.
        val recordOpen = ActionExecutor::class.java.getDeclaredMethod("recordOpenContainer",
            BlockPosDto::class.java, ServerLevel::class.java, CompanionPlayer::class.java).apply { isAccessible = true }
        control.onServerTick(null, level, "w1", 1L, companion, null)
        val openPkt = allocateUnsafe().allocateInstance(ClientboundOpenScreenPacket::class.java) as ClientboundOpenScreenPacket
        setField(openPkt, ClientboundOpenScreenPacket::class.java, "containerId", 5)
        bus.onServerPacketToCompanion(openPkt)
        companion.containerMenu = DummyOpenMenu(5)
        assertEquals(true, recordOpen.invoke(executor, chest, level, companion))
        executor.clearStep(companion)
        setField(control, ActionControl::class.java, "lastExecStatus", StepExecutionStatus.SUCCEEDED)
        setField(control, ActionControl::class.java, "lastExecDetail", "Opened container")

        // Tick 2 consumes s0 SUCCEEDED and records confirmed step output from live openContainerPos (NO hand-filled map!)
        control.onServerTick(null, level, "w1", 2L, companion, null)
        // Tick 3 dispatches s1; PlanEngine resolves s0.pos -> BlockPosDto(2,64,0) and ActionExecutor receives concrete targetPos!
        control.onServerTick(null, level, "w1", 3L, companion, null)
        val q3 = control.queryJob(job.jobId, null)!!
        // Either s1 dispatched and failed inside stub MenuTransfers (no BlockEntity at chest), or activeStep had concrete pos:
        // In both cases, s1 must NOT pause with from_step_ref_missing_s1!
        assertNotEquals("from_step_ref_missing_s1", q3.decisionTrace.lastRule)
        assertTrue(
            q3.decisionTrace.recentDecisions.contains("dispatch_transfer_item_s1"),
            "Expected s1 to resolve s0.pos and dispatch; got ${q3.decisionTrace.recentDecisions}"
        )
        assertFalse(executor.hasActiveStep())

        for (close in listOf(false, true)) {
            val (control2, _, executor2) = newControl(tempDir.resolve("revoke-$close"))
            val bus2 = PacketEvidenceBus(false)
            control2.setEvidenceBus(bus2)
            val level2 = createStubLevel()
            val (companion2, _) = createStubCompanion(level2)
            val policyField = ActionControl::class.java.getDeclaredField("accessPolicy").apply { isAccessible = true }
            val policy2 = policyField.get(control2) as AccessPolicy

            val job2 = control2.submitPlan(
                "w1", "req-r10-revoke", "open then take", PlanBudgetDto.defaults(),
                listOf(openStep("s0", chest), takeFromRefStep("s1", "s0.pos", "minecraft:iron_ingot", 1)), true
            )
            control2.onServerTick(null, level2, "w1", 1L, companion2, null)
            val openPkt2 = allocateUnsafe().allocateInstance(ClientboundOpenScreenPacket::class.java) as ClientboundOpenScreenPacket
            setField(openPkt2, ClientboundOpenScreenPacket::class.java, "containerId", 6)
            bus2.onServerPacketToCompanion(openPkt2)
            companion2.containerMenu = DummyOpenMenu(6)
            assertEquals(true, recordOpen.invoke(executor2, chest, level2, companion2))
            executor2.clearStep(companion2)
            setField(control2, ActionControl::class.java, "lastExecStatus", StepExecutionStatus.SUCCEEDED)
            control2.onServerTick(null, level2, "w1", 2L, companion2, null)

            // Revoke access before tick 3
            if (close) bus2.onServerPacketToCompanion(ClientboundContainerClosePacket(6))
            else policy2.setPrivateChest("minecraft:overworld", chest)
            control2.onServerTick(null, level2, "w1", 3L, companion2, null)
            val qRev = control2.queryJob(job2.jobId, null)!!
            assertEquals(JobStatus.PAUSED, qRev.status)
            assertFalse(qRev.decisionTrace.recentDecisions.contains("dispatch_transfer_item_s1"))
        }
    }

    @Test
    fun `R11 opportunistic proposal keeps main route moving, executes approved detour once, enforces budget, and rejects post-stop late reply`(@TempDir tempDir: Path) {
        val ownerUuid = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
        val (control, _, executor) = newControl(tempDir)
        val level = createStubLevel()
        val (companion, _) = createStubCompanion(level)
        val executedDetourLog = mutableListOf<String>()
        executor.setStage6StepHandler { jobId, step, _, currentTick ->
            if (step.type() == "propose_opportunistic") {
                val propId = step.proposalId() ?: step.id()
                val res = control.opportunisticCoordinator.propose(
                    propId, ownerUuid, "w1", control.getJourneyIdForJob(jobId) ?: jobId,
                    "side", step.bodySteps(), step.targetPos(), currentTick,
                    step.detourBudgetTicks(), null, control.isStopped
                )
                assertTrue(res.ok, "propose must succeed: ${res.detail}")
                ActionExecutor.TickOutcome(StepExecutionStatus.OPPORTUNISTIC_PENDING, "awaiting owner")
            } else {
                executedDetourLog.add(step.id())
                ActionExecutor.TickOutcome(StepExecutionStatus.SUCCEEDED, "ok")
            }
        }

        // Case 1: Approve -> main route does not pause waiting, detour runs EXACTLY ONCE, main route completes
        val mainPlan = listOf(
            proposeStep("p0", "prop-1", listOf(waitStep("detour-1", 1)), BlockPosDto(5, 64, 0), detourBudgetTicks = 20),
            waitStep("main-1", 3),
            waitStep("main-2", 1)
        )
        val job1 = control.submitPlan("w1", "req-r11-ok", "main route", PlanBudgetDto.defaults(), mainPlan, true)
        control.onServerTick(null, level, "w1", 1L, companion, null) // dispatch p0
        control.onServerTick(null, level, "w1", 2L, companion, null) // consume p0 -> RUNNING (not PAUSED!)
        val qMid = control.queryJob(job1.jobId, null)!!
        assertNotEquals(JobStatus.PAUSED, qMid.status, "Main route must keep moving while awaiting owner reply")

        val reply1 = control.handleOpportunisticReply("prop-1", ownerUuid, "w1", true, 3L)
        assertTrue(reply1.ok)
        assertEquals(ProposalOutcomeCode.OK, reply1.code)
        // Duplicate approval rejected
        val replyDup = control.handleOpportunisticReply("prop-1", ownerUuid, "w1", true, 3L)
        assertFalse(replyDup.ok)

        for (t in 3L..25L) {
            control.onServerTick(null, level, "w1", t, companion, null)
        }
        val qDone = control.queryJob(job1.jobId, null)!!
        assertEquals(JobStatus.COMPLETED, qDone.status)
        val detourDispatches = qDone.decisionTrace.recentDecisions.count { it == "start_wait_detour-1" }
        assertEquals(1, detourDispatches, "Approved detour must execute EXACTLY ONCE; trace=${qDone.decisionTrace.recentDecisions}")
        assertTrue(qDone.decisionTrace.recentDecisions.contains("start_wait_main-2"))

        // Case 2: Budget exhaustion strips remaining detour steps and resumes main journey; replan does NOT refresh budget
        val budgetPlan = listOf(
            proposeStep("p1", "prop-budget", listOf(waitStep("detour-long", 50), waitStep("detour-cut", 10)), BlockPosDto(5, 64, 0), detourBudgetTicks = 3),
            waitStep("main-after", 1)
        )
        val job2 = control.submitPlan("w1", "req-r11-budget", "budget route", PlanBudgetDto.defaults(), budgetPlan, true)
        control.onServerTick(null, level, "w1", 30L, companion, null)
        control.onServerTick(null, level, "w1", 31L, companion, null)
        val reply2 = control.handleOpportunisticReply("prop-budget", ownerUuid, "w1", true, 32L)
        assertTrue(reply2.ok)
        control.onServerTick(null, level, "w1", 32L, companion, null) // splice & start detour-long
        control.onServerTick(null, level, "w1", 33L, companion, null) // budget tick
        control.onServerTick(null, level, "w1", 34L, companion, null) // budget tick
        control.onServerTick(null, level, "w1", 35L, companion, null) // budget exhausted -> strip detour & continue main
        for (t in 36L..45L) {
            control.onServerTick(null, level, "w1", t, companion, null)
        }
        val q2 = control.queryJob(job2.jobId, null)!!
        assertEquals(JobStatus.COMPLETED, q2.status)
        assertFalse(q2.decisionTrace.recentDecisions.contains("start_wait_detour-cut"), "Detour steps past budget must be stripped")
        assertTrue(q2.decisionTrace.recentDecisions.contains("start_wait_main-after"))
        val j2State = control.opportunisticCoordinator.onReplan(job2.jobId)!!
        assertEquals(1, j2State.detoursUsed)
        assertEquals(0, j2State.budgetRemainingTicks)

        // Case 3: Late reply after stop+unlock MUST return STOP_LOCKED and never revive detour
        val stopPlan = listOf(
            proposeStep("p2", "prop-stop", listOf(waitStep("detour-stop", 1)), BlockPosDto(5, 64, 0), detourBudgetTicks = 20),
            waitStep("main-stop", 5)
        )
        control.submitPlan("w1", "req-r11-stop", "stop route", PlanBudgetDto.defaults(), stopPlan, true)
        control.onServerTick(null, level, "w1", 50L, companion, null)
        control.triggerStop("owner_stop", 51L, companion)
        control.unlockByBoundOwnerInGame(UUID.fromString(ownerUuid), "chat", 52L)
        val lateStopReply = control.handleOpportunisticReply("prop-stop", ownerUuid, "w1", true, 53L)
        assertFalse(lateStopReply.ok)
        assertEquals(ProposalOutcomeCode.STOP_LOCKED, lateStopReply.code)
        assertNull(control.activeJobId)
    }

    @Test
    @Suppress("UNCHECKED_CAST")
    fun `verifier fixes - craft excluded from pendingOutgoing and menu delta ops omit unverified requestedCount in step outputs`(@TempDir tempDir: Path) {
        val (control, journal, _) = newControl(tempDir)
        val level = createStubLevel()

        // 1. Unresolved CRAFT records output itemId, not consumed input; must NOT inflate pendingOutgoingByItem
        val craftOp = journal.beginMenuDeltaOp(
            OperationJournal.OpKind.CRAFT, "job-craft", "c0", null,
            0, 0, "minecraft:iron_ingot", 4, 1L,
            emptyMap(), "minecraft:air", 0, AccessPolicy.DEFAULT_DIMENSION, emptyList(), 0L
        )
        journal.markTransferClickIssued(craftOp.opId, true)
        journal.markJobInFlightStopped("job-craft", 2L)
        val pendingMethod = ActionControl::class.java.getDeclaredMethod("computePendingOutgoingByItem").apply { isAccessible = true }
        val pending = pendingMethod.invoke(control) as Map<String, Int>
        assertFalse(pending.containsKey("minecraft:iron_ingot"), "CRAFT output must not be subtracted as outgoing stock")

        // 2. Confirmed SMELT_COLLECT with requestedCount=4 must NOT write unverified count=4 into confirmedStepOutputs
        val sub = control.submitPlan(
            "w1", "req-smelt-out", "smelt output", PlanBudgetDto.defaults(),
            listOf(waitStep("s0", 1)), true
        )
        val smeltOp = journal.beginMenuDeltaOp(
            OperationJournal.OpKind.SMELT_COLLECT, sub.jobId, "s0", BlockPosDto(2, 64, 0),
            8, 3, "minecraft:iron_ingot", 4, 5L,
            emptyMap(), "minecraft:air", 0, AccessPolicy.DEFAULT_DIMENSION, listOf(BlockPosDto(2, 64, 0)), 1L
        )
        smeltOp.effects = io.github.zhangshaozaici.geminiovo.model.ReceiptModels.EffectsState.CONFIRMED
        smeltOp.menuClickConfirmed = true
        val jobsField = ActionControl::class.java.getDeclaredField("jobsById").apply { isAccessible = true }
        val entry = (jobsField.get(control) as Map<String, ActionControl.JobEntry>)[sub.jobId]!!
        control.recordConfirmedStepOutput(entry, entry.state.steps[0], smeltOp.opId, level, "w1", 6L)
        val recorded = entry.confirmedStepOutputs["s0"]!!
        assertEquals("minecraft:iron_ingot", recorded["item_id"])
        assertNull(recorded["count"], "SMELT_COLLECT must omit unverified requestedCount from step output")
    }

    private fun newControlWithEvents(
        tempDir: Path,
        events: MutableList<Pair<String, Map<String, Any?>>>
    ): Triple<ActionControl, OperationJournal, ActionExecutor> {
        val registry = OwnerRegistry(HomePaths(tempDir))
        registry.bind(UUID.fromString("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"), "Owner")
        val policy = AccessPolicy()
        val journal = OperationJournal()
        val executor = ActionExecutor(policy, journal)
        val control = ActionControl(
            registry, policy, journal, executor,
            { type, fields -> events.add(type to LinkedHashMap(fields)) }
        )
        return Triple(control, journal, executor)
    }

    @Test
    fun `A1a and A1b - explainable blocked queuing, zero item lock, independent J3 succeeds, idempotent dedup, single promote`(@TempDir tempDir: Path) {
        val events = mutableListOf<Pair<String, Map<String, Any?>>>()
        val (control, journal, executor) = newControlWithEvents(tempDir, events)
        val level = createStubLevel()
        val (companion, inv) = createStubCompanion(level)
        inv.setItem(0, ItemStack(net.minecraft.world.item.Items.GOLD_INGOT, 1))
        val chestA = BlockPosDto(2, 64, 0)

        // J1 has a delayed/unresolved TAKE on chestA for iron_ingot
        val op1 = journal.beginTransferOp(
            "job-j1", "t1", OperationJournal.OpKind.TAKE, chestA,
            7, 27, "minecraft:iron_ingot", 1, true, 1L,
            1, 0, 0, mapOf(0 to 1), mapOf(27 to 0)
        )
        journal.markTransferClickIssued(op1.opId, true)
        journal.markJobInFlightStopped("job-j1", 2L)

        // J2 targets chestA and puts gold_ingot -> blocked by chestA, zero writes, zero item lock
        val j2 = control.submitPlan(
            "w1", "req-a1-j2", "put gold in chestA", PlanBudgetDto.defaults(),
            listOf(putStep("p2", chestA, "minecraft:gold_ingot", 1)), true, "normal", companion, level
        )
        assertTrue(j2.ok)
        assertEquals(JobStatus.QUEUED, j2.status)
        assertEquals("blocked_by_unresolved", j2.queuedReason)
        assertEquals(listOf(op1.opId), j2.blockingOps)
        assertEquals("wait_for_evidence", j2.nextAction)
        assertNull(control.activeJobId)
        assertFalse(executor.hasActiveStep())
        assertEquals(0, control.reservationLedger.reservedByOthers("other", "minecraft:gold_ingot"))

        val qJ2 = control.queryJob(j2.jobId, null)!!
        assertEquals("blocked_by_unresolved", qJ2.queuedReason)
        assertEquals(listOf(op1.opId), qJ2.blockingOps)
        assertEquals("wait_for_evidence", qJ2.nextAction)

        // Only ONE attention-worthy plan_blocked event emitted on entry
        val j2BlockedEvents = { events.filter { it.first == "plan_blocked" && it.second["job_id"] == j2.jobId } }
        assertEquals(1, j2BlockedEvents().size)
        assertEquals("queued", j2BlockedEvents()[0].second["status"])
        assertEquals("blocked_by_unresolved", j2BlockedEvents()[0].second["queued_reason"])
        assertEquals(listOf(op1.opId), j2BlockedEvents()[0].second["blocking_ops"])
        assertEquals("wait_for_evidence", j2BlockedEvents()[0].second["next_action"])

        // Same reqId + same params dedup returns original explanation with zero extra reservation or event
        val j2Dup = control.submitPlan(
            "w1", "req-a1-j2", "put gold in chestA", PlanBudgetDto.defaults(),
            listOf(putStep("p2", chestA, "minecraft:gold_ingot", 1)), true, "normal", companion, level
        )
        assertTrue(j2Dup.ok && j2Dup.deduplicated)
        assertEquals(j2.jobId, j2Dup.jobId)
        assertEquals("blocked_by_unresolved", j2Dup.queuedReason)
        assertEquals(listOf(op1.opId), j2Dup.blockingOps)
        assertEquals("wait_for_evidence", j2Dup.nextAction)
        assertEquals(0, control.reservationLedger.reservedByOthers("other", "minecraft:gold_ingot"))
        assertEquals(1, j2BlockedEvents().size)

        // Same reqId + different params conflicts without reserving or mutating events
        val j2Conflict = control.submitPlan(
            "w1", "req-a1-j2", "put gold changed", PlanBudgetDto.defaults(),
            listOf(putStep("p2", chestA, "minecraft:gold_ingot", 1)), true, "normal", companion, level
        )
        assertFalse(j2Conflict.ok)
        assertEquals("REQUEST_CONFLICT", j2Conflict.errorCode)
        assertEquals(0, control.reservationLedger.reservedByOthers("other", "minecraft:gold_ingot"))
        assertEquals(1, j2BlockedEvents().size)

        // J3 independent job using that sole gold_ingot succeeds immediately
        val j3 = control.submitPlan(
            "w1", "req-a1-j3", "deliver gold", PlanBudgetDto.defaults(),
            listOf(deliverStep("d3", "minecraft:gold_ingot", 1)), true, "normal", companion, level
        )
        assertEquals(j3.jobId, control.activeJobId)
        assertNull(j3.queuedReason)
        assertTrue(j3.blockingOps.isEmpty())
        assertNull(j3.nextAction)
        assertEquals(1, control.reservationLedger.reservedByOthers("other", "minecraft:gold_ingot"))
        assertEquals(listOf(j2.jobId), control.listQueuedJobIds())

        // Complete J3 via mocked stage6-independent step completion -> J2 stays blocked, zero duplicate events
        executor.setStage6StepHandler { _, _, _, _ -> ActionExecutor.TickOutcome(StepExecutionStatus.SUCCEEDED, "ok") }
        control.triggerStop("clear-j3-test", 5L, companion)
        control.unlockByBoundOwnerInGame(UUID.fromString("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"), "chat", 6L)

        // Re-run clean single promotion sequence: J2 blocked -> repeated promote -> J1 confirmed -> J2 promotes ONCE
        events.clear()
        val j2b = control.submitPlan(
            "w1", "req-a1-j2b", "put gold in chestA", PlanBudgetDto.defaults(),
            listOf(putStep("p2b", chestA, "minecraft:gold_ingot", 1)), true, "normal", companion, level
        )
        assertEquals("blocked_by_unresolved", j2b.queuedReason)
        assertEquals(0, control.reservationLedger.reservedByOthers("other", "minecraft:gold_ingot"))
        control.promoteNextEligibleJob(level, companion)
        control.promoteNextEligibleJob(level, companion)
        assertNull(control.activeJobId)
        assertEquals(1, events.count { it.first == "plan_blocked" && it.second["job_id"] == j2b.jobId })

        journal.onEvidence(PacketEvidenceBus.ContainerSlotPacketEvidence("a1:7:0", 10L, 7, 1, 0, "minecraft:air", 0))
        journal.onEvidence(PacketEvidenceBus.ContainerSlotPacketEvidence("a1:7:27", 10L, 7, 1, 27, "minecraft:iron_ingot", 1))
        control.promoteNextEligibleJob(level, companion)
        assertEquals(j2b.jobId, control.activeJobId)
        val qPromoted = control.queryJob(j2b.jobId, null)!!
        assertNull(qPromoted.queuedReason)
        assertTrue(qPromoted.blockingOps.isEmpty())
        assertNull(qPromoted.nextAction)
        assertEquals(1, control.reservationLedger.reservedByOthers("other", "minecraft:gold_ingot"))
        assertEquals(1, events.count { it.first == "plan_queued" && it.second["job_id"] == j2b.jobId && it.second["queued_reason"] == null })

        // Calling promote again does not double-promote or re-emit
        control.promoteNextEligibleJob(level, companion)
        assertEquals(1, events.count { it.first == "plan_queued" && it.second["job_id"] == j2b.jobId && it.second["queued_reason"] == null })
    }

    @Test
    fun `A1a - busy, deferred_preempt, blockingOps cap at 4, and unblock-to-busy refresh without duplicate events`(@TempDir tempDir: Path) {
        val events = mutableListOf<Pair<String, Map<String, Any?>>>()
        val (control, journal, _) = newControlWithEvents(tempDir, events)
        val level = createStubLevel()
        val (companion, _) = createStubCompanion(level)

        // 1. Active write + deferred_preempt + normal busy
        val chest = BlockPosDto(2, 64, 0)
        val j1 = control.submitPlan("w1", "req-p1", "write", PlanBudgetDto.defaults(), listOf(takeStep("t1", chest, "minecraft:iron_ingot", 1)), true, "normal", companion, level)
        val activeOp = journal.beginTransferOp(
            j1.jobId, "t1", OperationJournal.OpKind.TAKE, chest,
            5, 27, "minecraft:iron_ingot", 1, true, 1L,
            1, 0, 0, mapOf(0 to 1), mapOf(27 to 0)
        )
        journal.markTransferClickIssued(activeOp.opId, true)

        val dp = control.submitPlan("w1", "req-dp", "preempt", PlanBudgetDto.defaults(), listOf(waitStep("wdp", 2)), true, "preempt", companion, level)
        assertEquals("deferred_preempt", dp.queuedReason)
        assertEquals("wait_for_turn", dp.nextAction)
        assertTrue(dp.blockingOps.isEmpty())
        assertEquals("deferred_preempt_write_in_flight", dp.message)

        val busy = control.submitPlan("w1", "req-busy", "normal", PlanBudgetDto.defaults(), listOf(waitStep("wb", 2)), true, "normal", companion, level)
        assertEquals("busy", busy.queuedReason)
        assertEquals("wait_for_turn", busy.nextAction)
        assertTrue(busy.blockingOps.isEmpty())

        // 2. blockingOps capped at 4 IDs only (no coords/item strings)
        val steps6 = (1..6).map { i ->
            val p = BlockPosDto(10 + i, 64, 0)
            val op = journal.beginTransferOp(
                "job-u-$i", "tu-$i", OperationJournal.OpKind.TAKE, p,
                20 + i, 27, "minecraft:cobblestone", 1, true, 2L,
                1, 0, 0, mapOf(0 to 1), mapOf(27 to 0)
            )
            journal.markTransferClickIssued(op.opId, true)
            journal.markJobInFlightStopped("job-u-$i", 3L)
            putStep("ps-$i", p, "minecraft:stone", 1)
        }
        val manyBlocked = control.submitPlan("w1", "req-many", "six blocked chests", PlanBudgetDto.defaults(), steps6, true, "normal", companion, level)
        assertEquals("blocked_by_unresolved", manyBlocked.queuedReason)
        assertEquals(4, manyBlocked.blockingOps.size)
        manyBlocked.blockingOps.forEach { opId ->
            assertFalse(opId.contains(","), "blocking_ops must contain IDs only, not coords: $opId")
            assertFalse(opId.contains("minecraft:"), "blocking_ops must not leak item names: $opId")
        }

        // 3. When unresolved op clears while another job is still active, tick refreshes blocked_by_unresolved -> busy
        val soloChest = BlockPosDto(30, 64, 0)
        val soloOp = journal.beginTransferOp(
            "job-solo", "ts", OperationJournal.OpKind.TAKE, soloChest,
            40, 27, "minecraft:iron_ingot", 1, true, 4L,
            1, 0, 0, mapOf(0 to 1), mapOf(27 to 0)
        )
        journal.markTransferClickIssued(soloOp.opId, true)
        journal.markJobInFlightStopped("job-solo", 5L)
        val blockedToBusy = control.submitPlan("w1", "req-b2b", "put solo", PlanBudgetDto.defaults(), listOf(putStep("psolo", soloChest, "minecraft:stick", 1)), true, "normal", companion, level)
        assertEquals("blocked_by_unresolved", blockedToBusy.queuedReason)
        assertEquals(listOf(soloOp.opId), blockedToBusy.blockingOps)

        journal.onEvidence(PacketEvidenceBus.ContainerSlotPacketEvidence("solo:40:0", 6L, 40, 1, 0, "minecraft:air", 0))
        journal.onEvidence(PacketEvidenceBus.ContainerSlotPacketEvidence("solo:40:27", 6L, 40, 1, 27, "minecraft:iron_ingot", 1))
        control.onServerTick(null, level, "w1", 7L, companion, null)
        val qB2B = control.queryJob(blockedToBusy.jobId, null)!!
        assertEquals("busy", qB2B.queuedReason)
        assertTrue(qB2B.blockingOps.isEmpty())
        assertEquals("wait_for_turn", qB2B.nextAction)
        val transitionCount = events.count { it.first == "plan_queued" && it.second["job_id"] == blockedToBusy.jobId && it.second["queued_reason"] == "busy" }
        assertEquals(1, transitionCount)

        // Extra tick emits no duplicate transition
        control.onServerTick(null, level, "w1", 8L, companion, null)
        assertEquals(1, events.count { it.first == "plan_queued" && it.second["job_id"] == blockedToBusy.jobId && it.second["queued_reason"] == "busy" })

        // 4. Preempt yielding active wait marks yielded job as busy
        journal.onEvidence(PacketEvidenceBus.ContainerSlotPacketEvidence("p1:5:0", 9L, 5, 1, 0, "minecraft:air", 0))
        journal.onEvidence(PacketEvidenceBus.ContainerSlotPacketEvidence("p1:5:27", 9L, 5, 1, 27, "minecraft:iron_ingot", 1))
        control.triggerStop("reset", 10L, companion)
        control.unlockByBoundOwnerInGame(UUID.fromString("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"), "chat", 11L)
        val w1 = control.submitPlan("w1", "req-y1", "wait", PlanBudgetDto.defaults(), listOf(waitStep("yw1", 10)), true, "normal", companion, level)
        val w2 = control.submitPlan("w1", "req-y2", "preempt", PlanBudgetDto.defaults(), listOf(waitStep("yw2", 2)), true, "preempt", companion, level)
        assertEquals(w2.jobId, control.activeJobId)
        val qW1 = control.queryJob(w1.jobId, null)!!
        assertEquals("busy", qW1.queuedReason)
        assertEquals("wait_for_turn", qW1.nextAction)
    }

    @Test
    fun `A1b - stop, world interrupt, stock consumed, preempt blocked, step 0_5 defer, and modifyPlan failure leave zero lingering reservations`(@TempDir tempDir: Path) {
        val (control, journal, _) = newControl(tempDir)
        val owner = UUID.fromString("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
        val level = createStubLevel()
        val (companion, inv) = createStubCompanion(level)
        inv.setItem(0, ItemStack(net.minecraft.world.item.Items.GOLD_INGOT, 2))
        val chest = BlockPosDto(2, 64, 0)

        fun seedUnresolvedChest(tag: String): String {
            val op = journal.beginTransferOp(
                "job-$tag", "t-$tag", OperationJournal.OpKind.TAKE, chest,
                10, 27, "minecraft:iron_ingot", 1, true, 1L,
                1, 0, 0, mapOf(0 to 1), mapOf(27 to 0)
            )
            journal.markTransferClickIssued(op.opId, true)
            journal.markJobInFlightStopped("job-$tag", 2L)
            return op.opId
        }

        // Case 1: Stop during blocked J2 wait clears queuedReason and holds 0 reservations
        seedUnresolvedChest("c1")
        val jStop = control.submitPlan("w1", "req-jstop", "put", PlanBudgetDto.defaults(), listOf(putStep("p", chest, "minecraft:gold_ingot", 2)), true, "normal", companion, level)
        assertEquals("blocked_by_unresolved", jStop.queuedReason)
        assertEquals(0, control.reservationLedger.reservedByOthers("other", "minecraft:gold_ingot"))
        control.triggerStop("stop", 3L, companion)
        assertEquals(0, control.reservationLedger.reservedByOthers("other", "minecraft:gold_ingot"))
        assertNull(control.queryJob(jStop.jobId, null)!!.queuedReason)
        control.unlockByBoundOwnerInGame(owner, "chat", 4L)

        // Case 2: World/dimension interrupt during blocked J2 wait invalidates with 0 reservations
        val jWorld = control.submitPlan("w1", "req-jworld", "put", PlanBudgetDto.defaults(), listOf(putStep("p", chest, "minecraft:gold_ingot", 2)), true, "preempt", companion, level)
        assertEquals("blocked_by_unresolved", jWorld.queuedReason)
        assertEquals(0, control.reservationLedger.reservedByOthers("other", "minecraft:gold_ingot"))
        control.onWorldInterrupted(5L, companion)
        assertEquals(JobStatus.INVALIDATED, control.queryJob(jWorld.jobId, null)!!.status)
        assertNull(control.queryJob(jWorld.jobId, null)!!.queuedReason)
        assertEquals(0, control.reservationLedger.reservedByOthers("other", "minecraft:gold_ingot"))

        // Case 3: Stock consumed while J2 waits -> J1 confirms -> J2 promotes ONCE with 0 phantom reservation
        val jStock = control.submitPlan("w1", "req-jstock", "put", PlanBudgetDto.defaults(), listOf(putStep("p", chest, "minecraft:gold_ingot", 2)), true, "normal", companion, level)
        assertEquals(0, control.reservationLedger.reservedByOthers("other", "minecraft:gold_ingot"))
        inv.setItem(0, ItemStack.EMPTY)
        journal.onEvidence(PacketEvidenceBus.ContainerSlotPacketEvidence("c1:10:0", 6L, 10, 1, 0, "minecraft:air", 0))
        journal.onEvidence(PacketEvidenceBus.ContainerSlotPacketEvidence("c1:10:27", 6L, 10, 1, 27, "minecraft:iron_ingot", 1))
        control.promoteNextEligibleJob(level, companion)
        assertEquals(jStock.jobId, control.activeJobId)
        assertEquals(0, control.reservationLedger.reservedByOthers("other", "minecraft:gold_ingot"))

        // Case 4: modifyPlan tail edit failure preserves original tail and reservations
        control.triggerStop("reset4", 7L, companion)
        control.unlockByBoundOwnerInGame(owner, "chat", 8L)
        inv.setItem(0, ItemStack(net.minecraft.world.item.Items.GOLD_INGOT, 2))
        val jMod = control.submitPlan("w1", "req-jmod", "deliver", PlanBudgetDto.defaults(), listOf(deliverStep("dg", "minecraft:gold_ingot", 2)), true, "normal", companion, level)
        assertEquals(2, control.reservationLedger.reservedByOthers("other", "minecraft:gold_ingot"))
        val badMod = control.modifyPlan(jMod.jobId, jMod.planRev, listOf(takeStep("bad", null, "minecraft:iron_ingot", -5)), level, companion)
        assertFalse(badMod.ok)
        assertEquals(2, control.reservationLedger.reservedByOthers("other", "minecraft:gold_ingot"))
        assertEquals(jMod.planRev, control.queryJob(jMod.jobId, null)!!.planRev)

        // Case 5: Step 0.5 active job deferred by another job's unresolved op releases reservation and reports blocked_by_unresolved
        val opOther = journal.beginTransferOp(
            "job-other-defer", "to", OperationJournal.OpKind.TAKE, chest,
            11, 27, "minecraft:iron_ingot", 1, true, 9L,
            1, 0, 0, mapOf(0 to 1), mapOf(27 to 0)
        )
        journal.markTransferClickIssued(opOther.opId, true)
        control.triggerStop("reset5", 10L, companion)
        control.unlockByBoundOwnerInGame(owner, "chat", 11L)
        val jAct = control.submitPlan("w1", "req-jact", "put gold", PlanBudgetDto.defaults(), listOf(putStep("pg", chest, "minecraft:gold_ingot", 2)), true, "normal", companion, level)
        // jAct was blocked on submit so stays queued; test direct defer via activeJobId set before unresolved op appears
        assertEquals("blocked_by_unresolved", jAct.queuedReason)
        assertEquals(0, control.reservationLedger.reservedByOthers("other", "minecraft:gold_ingot"))
        journal.onEvidence(PacketEvidenceBus.ContainerSlotPacketEvidence("o:11:0", 12L, 11, 1, 0, "minecraft:air", 0))
        journal.onEvidence(PacketEvidenceBus.ContainerSlotPacketEvidence("o:11:27", 12L, 11, 1, 27, "minecraft:iron_ingot", 1))
        control.promoteNextEligibleJob(level, companion)
        assertEquals(jAct.jobId, control.activeJobId)
        assertEquals(2, control.reservationLedger.reservedByOthers("other", "minecraft:gold_ingot"))
        val opLater = journal.beginTransferOp(
            "job-later", "tl", OperationJournal.OpKind.TAKE, chest,
            12, 27, "minecraft:iron_ingot", 1, true, 13L,
            1, 0, 0, mapOf(0 to 1), mapOf(27 to 0)
        )
        journal.markTransferClickIssued(opLater.opId, true)
        control.onServerTick(null, level, "w1", 14L, companion, null)
        assertNull(control.activeJobId)
        assertEquals(0, control.reservationLedger.reservedByOthers("other", "minecraft:gold_ingot"))
        val qDef = control.queryJob(jAct.jobId, null)!!
        assertEquals("blocked_by_unresolved", qDef.queuedReason)
        assertEquals(listOf(opLater.opId), qDef.blockingOps)
    }

    @Test
    fun `settled event payload distinguishes FAILED, INVALIDATED, non-resumable PAUSED, and resumable PAUSED`(@TempDir tempDir: Path) {
        val events = mutableListOf<Pair<String, Map<String, Any?>>>()
        val (control, journal, executor) = newControlWithEvents(tempDir, events)
        val level = createStubLevel()
        val (companion, _) = createStubCompanion(level)
        val owner = UUID.fromString("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")

        // 1. Non-resumable PAUSED (INSUFFICIENT_STOCK)
        val strict = PlanStepDto(
            "ds", "deliver_to_owner", null, null, null, null, "minecraft:iron_ingot", 5,
            false, null, null, null, null, null,
            emptyList(), emptyList(), emptyList(), null, emptyMap(),
            null, null, null, null, null, null, null, null, "require_full", null, null, null
        )
        val jPause = control.submitPlan("w1", "req-ev-pause", "pause", PlanBudgetDto.defaults(), listOf(strict), true, "normal", companion, level)
        control.onServerTick(null, level, "w1", 1L, companion, null)
        val pauseEv = events.last { it.first == "plan_paused" && it.second["job_id"] == jPause.jobId }.second
        assertEquals("paused", pauseEv["status"])
        assertEquals(false, pauseEv["resumable"])
        assertEquals(false, pauseEv["terminal"])

        // 2. FAILED (use save_memory so ActionExecutor routes to stage6StepHandler without requiring MinecraftServer)
        executor.setStage6StepHandler { _, _, _, _ -> ActionExecutor.TickOutcome(StepExecutionStatus.FAILED, "boom") }
        val failStep = PlanStepDto(
            "s1", "save_memory", null, null, null, null, null, null,
            null, null, null, null, null, null,
            emptyList(), emptyList(), emptyList(), null, emptyMap(),
            null, null, null, null, null, null, null, null, null, null, null, null,
            null, null, null, null, null, null, null, null, "k", "owner", "sum", null, null, null, null
        )
        val jFail = control.submitPlan("w1", "req-ev-fail", "fail", PlanBudgetDto.defaults(), listOf(failStep), true, "normal", companion, level)
        control.onServerTick(null, level, "w1", 2L, companion, null)
        control.onServerTick(null, level, "w1", 3L, companion, null)
        val failEv = events.last { it.first == "plan_paused" && it.second["job_id"] == jFail.jobId }.second
        assertEquals("failed", failEv["status"])
        assertEquals(false, failEv["resumable"])
        assertEquals(true, failEv["terminal"])

        // 3. INVALIDATED (worldId mismatch)
        val jInv = control.submitPlan("other-world", "req-ev-inv", "inv", PlanBudgetDto.defaults(), listOf(waitStep("wi", 3)), true, "normal", companion, level)
        control.onServerTick(null, level, "w1", 4L, companion, null)
        val invEv = events.last { it.first == "plan_paused" && it.second["job_id"] == jInv.jobId }.second
        assertEquals("invalidated", invEv["status"])
        assertEquals(false, invEv["resumable"])
        assertEquals(true, invEv["terminal"])

        // 4. Resumable PAUSED (UNKNOWN_EFFECTS waiting receipt confirmation)
        control.triggerStop("reset-ev", 5L, companion)
        control.unlockByBoundOwnerInGame(owner, "chat", 6L)
        val chest = BlockPosDto(2, 64, 0)
        val jRes = control.submitPlan("w1", "req-ev-res", "resumable", PlanBudgetDto.defaults(), listOf(takeStep("tr", chest, "minecraft:iron_ingot", 1)), true, "normal", companion, level)
        val unkOp = journal.beginTransferOp(
            jRes.jobId, "tr", OperationJournal.OpKind.TAKE, chest,
            31, 27, "minecraft:iron_ingot", 1, true, 7L,
            1, 0, 0, mapOf(0 to 1), mapOf(27 to 0)
        )
        journal.markTransferClickIssued(unkOp.opId, true)
        setField(control, ActionControl::class.java, "lastExecStatus", StepExecutionStatus.UNKNOWN_EFFECTS)
        setField(control, ActionControl::class.java, "lastExecDetail", "awaiting packet")
        setField(control, ActionControl::class.java, "lastExecOpId", unkOp.opId)
        val jobsField = ActionControl::class.java.getDeclaredField("jobsById").apply { isAccessible = true }
        @Suppress("UNCHECKED_CAST")
        val jResEntry = (jobsField.get(control) as Map<String, ActionControl.JobEntry>)[jRes.jobId]!!
        jResEntry.state = jResEntry.state.recordDecision(
            JobStatus.RUNNING, null, "started", 0, 0, 1, 1, true, 7L,
            jResEntry.state.steps, emptyMap(), "test_started"
        )
        control.onServerTick(null, level, "w1", 8L, companion, null)
        val resEv = events.last { it.first == "plan_paused" && it.second["job_id"] == jRes.jobId }.second
        assertEquals("paused", resEv["status"])
        assertEquals(true, resEv["resumable"])
        assertEquals(false, resEv["terminal"])
    }

    @Test
    fun `A1b - interleave handoff deducts pendingOutgoing, excludes craft, and re-checks guard`(@TempDir tempDir: Path) {
        val events = mutableListOf<Pair<String, Map<String, Any?>>>()
        val (control, journal, _) = newControlWithEvents(tempDir, events)
        val level = createStubLevel()
        val (companion, inv) = createStubCompanion(level)
        inv.setItem(0, ItemStack(net.minecraft.world.item.Items.GOLD_INGOT, 1))
        inv.setItem(1, ItemStack(net.minecraft.world.item.Items.IRON_INGOT, 1))

        // Unresolved CRAFT outputs iron_ingot (must NOT count as outgoing!), unresolved PUT uses gold_ingot (MUST count as outgoing!)
        val craftOp = journal.beginMenuDeltaOp(
            OperationJournal.OpKind.CRAFT, "job-craft-bg", "c0", null,
            0, 0, "minecraft:iron_ingot", 1, 1L,
            emptyMap(), "minecraft:air", 0, AccessPolicy.DEFAULT_DIMENSION, emptyList(), 0L
        )
        journal.markTransferClickIssued(craftOp.opId, true)
        journal.markJobInFlightStopped("job-craft-bg", 1L)

        val waitStepInterleave = PlanStepDto(
            "pw", "wait", null, null, null, null, null, null,
            null, 50, 50, null, null, null,
            emptyList(), emptyList(), emptyList(), null, emptyMap(),
            null, null, null, null, null, null, null, null, null, null, null, null,
            null, null, null, null, null, true, "furnace_output_ready", null, null, null, null, null, null, null, null
        )
        control.submitPlan("w1", "req-prim", "primary wait", PlanBudgetDto.defaults(), listOf(waitStepInterleave), true, "normal", companion, level)
        // Candidate blocked by unresolved craft (iron_ingot) -> stays queued, never interleaved
        val ironCand = control.submitPlan("w1", "req-cand-iron", "deliver iron", PlanBudgetDto.defaults(), listOf(deliverStep("di", "minecraft:iron_ingot", 1)), true, "normal", companion, level)
        // Independent gold candidate -> interleaved and reserves gold_ingot (craft of iron did NOT touch gold, and no outgoing gold op)
        val goldCand = control.submitPlan("w1", "req-cand-gold", "deliver gold", PlanBudgetDto.defaults(), listOf(deliverStep("dg", "minecraft:gold_ingot", 1)), true, "normal", companion, level)
        assertEquals("blocked_by_unresolved", ironCand.queuedReason)
        assertEquals("busy", goldCand.queuedReason)

        // Tick 1: primary starts waiting (opens interleave window)
        control.onServerTick(null, level, "w1", 2L, companion, null)
        // Tick 2: ranks eligible candidates (only goldCand), re-checks guard, reserves gold, hands over
        control.onServerTick(null, level, "w1", 3L, companion, null)
        assertEquals(goldCand.jobId, control.activeJobId)
        assertEquals(1, control.reservationLedger.reservedByOthers("other", "minecraft:gold_ingot"))
        assertNull(control.queryJob(goldCand.jobId, null)!!.queuedReason)
        assertTrue(events.any { it.first == "interleave_started" && it.second["interleaved_job_id"] == goldCand.jobId })
    }

    private fun lookAtStep(id: String, target: BlockPosDto): PlanStepDto =
        PlanStepDto(
            id, "look_at", target, null, null, null, null, null,
            null, null, null, null, null, null,
            emptyList(), emptyList(), emptyList(), null, emptyMap()
        )

    private fun moveToStep(id: String, target: BlockPosDto): PlanStepDto =
        PlanStepDto(
            id, "move_to", target, null, null, null, null, null,
            null, null, null, null, null, null,
            emptyList(), emptyList(), emptyList(), null, emptyMap()
        )

    @Test
    @Suppress("UNCHECKED_CAST")
    fun `B0 bounded look_at handoff saves handoff ticks and refuses stop, preemption, unknown, suspendedReceipt, proposal, cursor, unbound, activeSlot, and move_to`(@TempDir tempDir: Path) {
        val ownerUuid = UUID.fromString("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")

        // 1. Happy path: 3 consecutive look_at steps dispatch on ticks 1, 2, 3 and complete on tick 4 (saves 2 handoff ticks vs 6 ticks)
        val (control, _, executor) = newControl(tempDir.resolve("happy"))
        val level = createStubLevel()
        val (companion, _) = createStubCompanion(level)
        val steps3 = listOf(
            lookAtStep("l0", BlockPosDto(0, 64, 4)),
            lookAtStep("l1", BlockPosDto(1, 64, 4)),
            lookAtStep("l2", BlockPosDto(-1, 64, 4))
        )
        val happy = control.submitPlan("w1", "req-b0-happy", "look chain", PlanBudgetDto.defaults(), steps3, true, "normal", companion, level)
        control.onServerTick(null, level, "w1", 1L, companion, null) // dispatch l0
        control.onServerTick(null, level, "w1", 2L, companion, null) // bounded handoff -> dispatch l1
        assertEquals(1, control.queryJob(happy.jobId, null)!!.decisionTrace.recentDecisions.count { it == "dispatch_look_at_l1" })
        control.onServerTick(null, level, "w1", 3L, companion, null) // bounded handoff -> dispatch l2
        assertEquals(1, control.queryJob(happy.jobId, null)!!.decisionTrace.recentDecisions.count { it == "dispatch_look_at_l2" })
        control.onServerTick(null, level, "w1", 4L, companion, null) // complete
        val qHappy = control.queryJob(happy.jobId, null)!!
        assertEquals(JobStatus.COMPLETED, qHappy.status)
        assertEquals(
            listOf(
                "dispatch_look_at_l0",
                "step_succeeded_l0",
                "dispatch_look_at_l1",
                "step_succeeded_l1",
                "dispatch_look_at_l2",
                "step_succeeded_l2",
                "plan_completed"
            ),
            qHappy.decisionTrace.recentDecisions
        )
        assertFalse(executor.hasActiveStep())

        // Helper for refusal scenarios after tick 1 executes l0
        fun setupAfterTick1(name: String, steps: List<PlanStepDto> = listOf(
            lookAtStep("l0", BlockPosDto(0, 64, 4)),
            lookAtStep("l1", BlockPosDto(1, 64, 4))
        )): Triple<ActionControl, OperationJournal, Pair<CompanionPlayer, ActionControl.JobEntry>> {
            val (c, j, _) = newControl(tempDir.resolve(name))
            val lvl = createStubLevel()
            val (comp, _) = createStubCompanion(lvl)
            val sub = c.submitPlan("w1", "req-$name", name, PlanBudgetDto.defaults(), steps, true, "normal", comp, lvl)
            c.onServerTick(null, lvl, "w1", 1L, comp, null)
            val jobsField = ActionControl::class.java.getDeclaredField("jobsById").apply { isAccessible = true }
            val entry = (jobsField.get(c) as Map<String, ActionControl.JobEntry>)[sub.jobId]!!
            return Triple(c, j, comp to entry)
        }

        // 2a. Stop refuses handoff
        run {
            val (c, _, pair) = setupAfterTick1("stop")
            val (comp, entry) = pair
            val lvl = comp.serverLevel()
            c.triggerStop("owner_stop", 2L, comp)
            c.onServerTick(null, lvl, "w1", 2L, comp, null)
            assertEquals(JobStatus.STOPPED, entry.state.status)
            assertFalse(entry.state.recentDecisions.contains("dispatch_look_at_l1"))
        }

        // 2b. preemptionPending refuses handoff
        run {
            val (c, _, pair) = setupAfterTick1("preempt")
            val (comp, entry) = pair
            val lvl = comp.serverLevel()
            val preemptedField = ActionControl::class.java.getDeclaredField("preemptedJobIds").apply { isAccessible = true }
            (preemptedField.get(c) as Deque<String>).addLast("job-deferred-preempt")
            c.onServerTick(null, lvl, "w1", 2L, comp, null)
            assertFalse(entry.state.recentDecisions.contains("dispatch_look_at_l1"), "Must refuse handoff when preemptionPending")
        }

        // 2c. unknown_effects refuses handoff
        run {
            val (c, j, pair) = setupAfterTick1("unknown")
            val (comp, entry) = pair
            val lvl = comp.serverLevel()
            val op = j.beginTransferOp(
                entry.jobId, "l0", OperationJournal.OpKind.TAKE, BlockPosDto(2, 64, 0),
                7, 27, "minecraft:iron_ingot", 1, true, 1L,
                1, 0, 0, mapOf(0 to 1), mapOf(27 to 0)
            )
            j.markTransferClickIssued(op.opId, true)
            c.onServerTick(null, lvl, "w1", 2L, comp, null)
            assertEquals(JobStatus.PAUSED, entry.state.status)
            assertEquals(PauseReason.UNKNOWN_EFFECTS, entry.state.pauseReason)
            assertFalse(entry.state.recentDecisions.contains("dispatch_look_at_l1"))
        }

        // 2d. suspendedReceiptOpId refuses handoff
        run {
            val (c, _, pair) = setupAfterTick1("suspended")
            val (comp, entry) = pair
            val lvl = comp.serverLevel()
            val suspendedField = ActionControl.JobEntry::class.java.getDeclaredField("suspendedReceipt").apply { isAccessible = true }
            val smeltCls = Class.forName(ActionExecutor::class.java.name + "\$SmeltContinuation")
            val ctor = smeltCls.getDeclaredConstructor(
                PlanStepDto::class.java,
                String::class.java,
                Int::class.javaPrimitiveType,
                Long::class.javaPrimitiveType,
                Int::class.javaPrimitiveType,
                Boolean::class.javaPrimitiveType
            ).apply { isAccessible = true }
            val dummyCont = ctor.newInstance(entry.state.steps[0], "op-menu-suspended", 1, 100L, 0, false)
            suspendedField.set(entry, dummyCont)
            c.onServerTick(null, lvl, "w1", 2L, comp, null)
            assertFalse(entry.state.recentDecisions.contains("dispatch_look_at_l1"), "Must refuse handoff when suspendedReceiptOpId present")
        }

        // 2e. Pending proposal refuses handoff
        run {
            val (c, _, pair) = setupAfterTick1("proposal")
            val (comp, entry) = pair
            val lvl = comp.serverLevel()
            c.opportunisticCoordinator.propose(
                "prop-b0", ownerUuid.toString(), "w1", entry.journeyId,
                "side check", listOf(waitStep("pw", 1)), BlockPosDto(4, 64, 0), 1L,
                10, null, false
            )
            c.onServerTick(null, lvl, "w1", 2L, comp, null)
            assertFalse(entry.state.recentDecisions.contains("dispatch_look_at_l1"), "Must refuse handoff while proposal pending")
        }

        // 2f. move_to next step refuses bounded handoff (advances via WaitTick on tick 2, dispatches on tick 3)
        run {
            val (c, _, pair) = setupAfterTick1(
                "move_to",
                listOf(lookAtStep("l0", BlockPosDto(0, 64, 4)), moveToStep("m1", BlockPosDto(4, 64, 0)))
            )
            val (comp, entry) = pair
            val lvl = comp.serverLevel()
            c.onServerTick(null, lvl, "w1", 2L, comp, null)
            assertFalse(entry.state.stepStarted, "look_at -> move_to must NOT bounded-handoff on tick 2")
            assertFalse(entry.state.recentDecisions.contains("dispatch_move_to_m1"))
            assertEquals("step_succeeded_l0", entry.state.lastRule)
        }

        // 2g. Non-empty cursor refuses handoff
        run {
            val (c, _, pair) = setupAfterTick1("cursor")
            val (comp, entry) = pair
            val lvl = comp.serverLevel()
            setField(comp.inventoryMenu, AbstractContainerMenu::class.java, "carried", ItemStack(net.minecraft.world.item.Items.DIRT, 1))
            c.onServerTick(null, lvl, "w1", 2L, comp, null)
            assertFalse(entry.state.recentDecisions.contains("dispatch_look_at_l1"), "Must refuse handoff when cursor non-empty")
        }

        // 2h. Unbound owner caught on bounded-handoff pre-dispatch check without executing l1 or double-counting action/ticks
        run {
            val (c, _, pair) = setupAfterTick1("unbound")
            val (comp, entry) = pair
            val lvl = comp.serverLevel()
            val ownerField = ActionControl::class.java.getDeclaredField("ownerRegistry").apply { isAccessible = true }
            val reg = ownerField.get(c) as OwnerRegistry
            setField(reg, OwnerRegistry::class.java, "current", null)
            c.onServerTick(null, lvl, "w1", 2L, comp, null)
            assertEquals(JobStatus.PAUSED, entry.state.status)
            assertEquals("guard_bounded_handoff_context", entry.state.lastRule)
            assertEquals(1, entry.state.completedSteps)
            assertEquals(1, entry.state.executedActionCount)
            assertEquals(2, entry.state.ticksElapsed)
        }

        // 2i. exclusiveSlotConsumedThisTick (active executor step ran in Step 1) refuses handoff
        run {
            val (c, _, pair) = setupAfterTick1("slot")
            val (comp, entry) = pair
            val lvl = comp.serverLevel()
            val execField = ActionControl::class.java.getDeclaredField("executor").apply { isAccessible = true }
            val exec = execField.get(c) as ActionExecutor
            exec.startStep(entry.jobId, lookAtStep("l0", BlockPosDto(0, 64, 4)), 1L)
            c.onServerTick(null, lvl, "w1", 2L, comp, null)
            assertFalse(entry.state.recentDecisions.contains("dispatch_look_at_l1"), "Must refuse handoff when Step 1 consumed tick slot")
        }

        // 2j. Large turn (~84 deg) stays IN_PROGRESS until aligned within 5 deg, then hands off l1 immediately on the next tick
        run {
            val (c, _, _) = newControl(tempDir.resolve("large_turn"))
            val lvl = createStubLevel()
            val (comp, _) = createStubCompanion(lvl)
            val sub = c.submitPlan(
                "w1", "req-large-turn", "large turn", PlanBudgetDto.defaults(),
                listOf(lookAtStep("l0", BlockPosDto(4, 64, 0)), lookAtStep("l1", BlockPosDto(4, 64, 2))),
                true, "normal", comp, lvl
            )
            c.onServerTick(null, lvl, "w1", 1L, comp, null) // tick 1: dispatch l0, turn ~40 deg
            assertFalse(c.queryJob(sub.jobId, null)!!.decisionTrace.recentDecisions.contains("dispatch_look_at_l1"))
            c.onServerTick(null, lvl, "w1", 2L, comp, null) // tick 2: still turning (~80 deg)
            assertFalse(c.queryJob(sub.jobId, null)!!.decisionTrace.recentDecisions.contains("dispatch_look_at_l1"))
            c.onServerTick(null, lvl, "w1", 3L, comp, null) // tick 3: snap aligned -> SUCCEEDED (step consumes tick slot)
            c.onServerTick(null, lvl, "w1", 4L, comp, null) // tick 4: bounded handoff -> dispatch l1
            assertTrue(
                c.queryJob(sub.jobId, null)!!.decisionTrace.recentDecisions.contains("dispatch_look_at_l1"),
                "Expected l1 to dispatch immediately after l0 reached alignment"
            )
        }
    }

    private fun harvestStep(
        id: String,
        origin: BlockPosDto?,
        radius: Int = 3,
        blockIds: List<String> = listOf("minecraft:oak_log"),
        maxBlocks: Int = 6,
        autoEquip: Boolean? = true
    ): PlanStepDto = PlanStepDto(
        id, "harvest_blocks", origin, null, null, null, null, null,
        null, null, null, null, null, null,
        emptyList(), emptyList(), emptyList(), null, emptyMap(),
        null, null, null, null, null, null, null, null, null, null, null, null,
        null, null, null, null, null, null, null, null, null, null, null, null, null, null, null,
        null, null,
        radius, blockIds, "nearest", maxBlocks, true, autoEquip, true, "fail"
    )

    private fun equipStep(id: String, itemId: String, hotbarSlot: Int? = 0): PlanStepDto = PlanStepDto(
        id, "equip_item", null, null, null, null, itemId, null,
        null, null, null, null, null, null,
        emptyList(), emptyList(), emptyList(), null, emptyMap(),
        null, null, null, null, null, hotbarSlot, null, null, null, null, null, null,
        null, null, null, null, null, null, null, null, null, null, null, null, null, null, null,
        null, null,
        null, emptyList(), null, null, null, null, null, "fail"
    )

    private fun loopStep(id: String, body: List<PlanStepDto>, maxIterations: Int = 1): PlanStepDto = PlanStepDto(
        id, "loop", null, null, null, null, null, null,
        null, null, null, null, null, null,
        emptyList(), emptyList(), body, maxIterations, emptyMap()
    )

    @Test
    fun `C1 C2 submitPlan and modifyPlan enforce composite budget rules recursively`(@TempDir tempDir: Path) {
        val (control, _, _) = newControl(tempDir)
        val level = createStubLevel()
        val (companion, _) = createStubCompanion(level)
        val origin = BlockPosDto(12, 66, -4)
        val harvest = harvestStep("logs", origin)
        val equip = equipStep("eq", "minecraft:iron_axe")

        // harvest_blocks with default budget (break_budget = 0) rejected
        val defaultHarvest = control.submitPlan("w1", "req-hb-def", "hb", PlanBudgetDto.defaults(), listOf(harvest), true, "normal", companion, level)
        assertFalse(defaultHarvest.ok)
        assertEquals("INVALID_PARAMS", defaultHarvest.errorCode)

        // harvest_blocks with non-positive max_steps/max_ticks or negative budgets rejected
        val badBudgets = listOf(
            PlanBudgetDto(0, 600, 10, 6, 0),
            PlanBudgetDto(-1, 600, 10, 6, 0),
            PlanBudgetDto(32, 0, 10, 6, 0),
            PlanBudgetDto(32, -5, 10, 6, 0),
            PlanBudgetDto(32, 600, 10, -1, 0),
            PlanBudgetDto(32, 600, 10, 6, -1)
        )
        badBudgets.forEachIndexed { idx, b ->
            val r = control.submitPlan("w1", "req-hb-bad-$idx", "hb", b, listOf(harvest), true, "normal", companion, level)
            assertFalse(r.ok, "Expected INVALID_PARAMS for budget $b")
            assertEquals("INVALID_PARAMS", r.errorCode)
        }

        // Recursive check inside branch and loop
        val branchRes = control.submitPlan(
            "w1", "req-hb-branch", "branch", PlanBudgetDto.defaults(),
            listOf(branchHasItemStep("br", "minecraft:iron_axe", listOf(harvest))),
            true, "normal", companion, level
        )
        assertFalse(branchRes.ok)
        assertEquals("INVALID_PARAMS", branchRes.errorCode)

        val loopRes = control.submitPlan(
            "w1", "req-hb-loop", "loop", PlanBudgetDto.defaults(),
            listOf(loopStep("lp", listOf(harvest))),
            true, "normal", companion, level
        )
        assertFalse(loopRes.ok)
        assertEquals("INVALID_PARAMS", loopRes.errorCode)

        // equip_item with non-positive max_steps/max_ticks rejected, default positive budget allowed
        val badEquip = control.submitPlan("w1", "req-eq-0", "eq", PlanBudgetDto(0, 600, 10, 0, 0), listOf(equip), true, "normal", companion, level)
        assertFalse(badEquip.ok)
        assertEquals("INVALID_PARAMS", badEquip.errorCode)

        val badEquipTicks = control.submitPlan("w1", "req-eq-t0", "eq", PlanBudgetDto(16, 0, 10, 0, 0), listOf(equip), true, "normal", companion, level)
        assertFalse(badEquipTicks.ok)
        assertEquals("INVALID_PARAMS", badEquipTicks.errorCode)

        // modifyPlan adding harvest_blocks onto zero-break-budget plan rejected
        val baseWait = control.submitPlan("w1", "req-mod-hb", "wait", PlanBudgetDto.defaults(), listOf(waitStep("w1", 20)), true, "normal", companion, level)
        assertTrue(baseWait.ok)
        val modHarvest = control.modifyPlan(baseWait.jobId, baseWait.planRev, listOf(harvest), level, companion)
        assertFalse(modHarvest.ok)
        assertEquals("INVALID_PARAMS", modHarvest.errorCode)

        // modifyPlan adding equip_item onto legacy max_steps=0 plan rejected
        val legacyWait = control.submitPlan("w1", "req-mod-eq", "wait", PlanBudgetDto(0, 600, 10, 0, 0), listOf(waitStep("w2", 20)), true, "normal", companion, level)
        assertTrue(legacyWait.ok)
        val modEquip = control.modifyPlan(legacyWait.jobId, legacyWait.planRev, listOf(equip), level, companion)
        assertFalse(modEquip.ok)
        assertEquals("INVALID_PARAMS", modEquip.errorCode)

        // Valid composite submissions pass
        val validHarvest = control.submitPlan("w1", "req-hb-ok", "hb", PlanBudgetDto(32, 600, 10, 6, 0), listOf(harvest), true, "normal", companion, level)
        assertTrue(validHarvest.ok, validHarvest.message)
        val validEquip = control.submitPlan("w1", "req-eq-ok", "eq", PlanBudgetDto.defaults(), listOf(equip), true, "normal", companion, level)
        assertTrue(validEquip.ok, validEquip.message)
    }

    @Test
    fun `C2 UnresolvedDependencyGuard guards equip_item and harvest_blocks while allowing provably disjoint ops`() {
        val policy = AccessPolicy()
        val level = createStubLevel()
        val (companion, _) = createStubCompanion(level)
        val origin = BlockPosDto(12, 66, -4)
        val dim = AccessPolicy.DEFAULT_DIMENSION

        val equipAxe = equipStep("eq", "minecraft:iron_axe", 0)
        val harvestAuto = harvestStep("hb_auto", origin, radius = 3, autoEquip = true)
        val harvestNoEquip = harvestStep("hb_noeq", origin, radius = 3, autoEquip = false)
        val harvestNoOrigin = harvestStep("hb_null", null, radius = 3, autoEquip = false)

        val farBreak = OperationJournal.UnresolvedFootprint(
            "op-far-break", "j0", "break_block", "minecraft:stone",
            BlockPosDto(30, 66, -4), setOf(BlockPosDto(30, 66, -4)), dim, false, false,
            0, 0L, null, -1, null
        )
        val nearBreak = OperationJournal.UnresolvedFootprint(
            "op-near-break", "j0", "break_block", "minecraft:oak_log",
            BlockPosDto(16, 66, -4), setOf(BlockPosDto(16, 66, -4)), dim, false, false,
            0, 0L, null, -1, null
        )
        val clusterOverlapPlace = OperationJournal.UnresolvedFootprint(
            "op-cluster-place", "j0", "place_block", "minecraft:dirt",
            BlockPosDto(17, 66, -4), setOf(BlockPosDto(17, 66, -4), BlockPosDto(16, 66, -4)), dim, false, false,
            0, 0L, null, -1, null
        )
        val otherDimBreak = OperationJournal.UnresolvedFootprint(
            "op-nether-break", "j0", "break_block", "minecraft:netherrack",
            origin, setOf(origin), "minecraft:the_nether", false, false,
            0, 0L, null, -1, null
        )
        val selfMenuOp = OperationJournal.UnresolvedFootprint(
            "op-self-swap", "j0", "menu_click", "minecraft:cobblestone",
            null, emptySet(), dim, false, false,
            0, 0L, 9, -1, null
        )
        val cursorAmbiguousOp = OperationJournal.UnresolvedFootprint(
            "op-cursor", "j0", "take", "minecraft:iron_ingot",
            BlockPosDto(40, 64, 40), setOf(BlockPosDto(40, 64, 40)), dim, true, false,
            7, 1L, 0, -1, null
        )
        val unrelatedDrop = OperationJournal.UnresolvedFootprint(
            "op-drop-dirt", "j0", "drop", "minecraft:dirt",
            null, emptySet(), dim, false, false,
            0, 0L, null, -1, null
        )
        val axeDrop = OperationJournal.UnresolvedFootprint(
            "op-drop-axe", "j0", "drop", "minecraft:iron_axe",
            null, emptySet(), dim, false, false,
            0, 0L, null, -1, null
        )
        val slot0Use = OperationJournal.UnresolvedFootprint(
            "op-use-s0", "j0", "use_item", "minecraft:snowball",
            null, emptySet(), dim, false, false,
            0, 0L, 36, -1, null
        )
        val slot1Use = OperationJournal.UnresolvedFootprint(
            "op-use-s1", "j0", "use_item", "minecraft:snowball",
            null, emptySet(), dim, false, false,
            0, 0L, 37, -1, null
        )
        val unspecifiedUse = OperationJournal.UnresolvedFootprint(
            "op-use-unk", "j0", "use_item", "minecraft:snowball",
            null, emptySet(), dim, false, false,
            0, 0L, null, -1, null
        )

        // equip_item: blocked on cursor ambiguity, self-menu op, matching inventory item, colliding/unspecified use_item; allowed on unrelated break/drop/other slot
        assertFalse(UnresolvedDependencyGuard.checkSingleStep(equipAxe, "j1", level, policy, companion, null, listOf(cursorAmbiguousOp)).allowed())
        assertFalse(UnresolvedDependencyGuard.checkSingleStep(equipAxe, "j1", level, policy, companion, null, listOf(selfMenuOp)).allowed())
        assertFalse(UnresolvedDependencyGuard.checkSingleStep(equipAxe, "j1", level, policy, companion, null, listOf(axeDrop)).allowed())
        assertFalse(UnresolvedDependencyGuard.checkSingleStep(equipAxe, "j1", level, policy, companion, null, listOf(slot0Use)).allowed())
        assertFalse(UnresolvedDependencyGuard.checkSingleStep(equipAxe, "j1", level, policy, companion, null, listOf(unspecifiedUse)).allowed())
        assertTrue(UnresolvedDependencyGuard.checkSingleStep(equipAxe, "j1", level, policy, companion, null, listOf(slot1Use)).allowed())
        assertTrue(UnresolvedDependencyGuard.checkSingleStep(equipAxe, "j1", level, policy, companion, null, listOf(farBreak)).allowed())
        assertTrue(UnresolvedDependencyGuard.checkSingleStep(equipAxe, "j1", level, policy, companion, null, listOf(unrelatedDrop)).allowed())

        // harvest_blocks: blocked on near/radius+1/cluster overlap, null origin, cursor/self-menu when autoEquip!=false
        assertFalse(UnresolvedDependencyGuard.checkSingleStep(harvestAuto, "j1", level, policy, companion, null, listOf(nearBreak)).allowed())
        assertFalse(UnresolvedDependencyGuard.checkSingleStep(harvestAuto, "j1", level, policy, companion, null, listOf(clusterOverlapPlace)).allowed())
        assertFalse(UnresolvedDependencyGuard.checkSingleStep(harvestNoOrigin, "j1", level, policy, companion, null, listOf(farBreak)).allowed())
        assertFalse(UnresolvedDependencyGuard.checkSingleStep(harvestAuto, "j1", level, policy, companion, null, listOf(cursorAmbiguousOp)).allowed())
        assertFalse(UnresolvedDependencyGuard.checkSingleStep(harvestAuto, "j1", level, policy, companion, null, listOf(selfMenuOp)).allowed())

        // harvest_blocks: allowed on far-away break, different dimension, and self-menu op when autoEquip=false
        assertTrue(UnresolvedDependencyGuard.checkSingleStep(harvestAuto, "j1", level, policy, companion, null, listOf(farBreak)).allowed())
        assertTrue(UnresolvedDependencyGuard.checkSingleStep(harvestAuto, "j1", level, policy, companion, null, listOf(otherDimBreak)).allowed())
        assertTrue(UnresolvedDependencyGuard.checkSingleStep(harvestNoEquip, "j1", level, policy, companion, null, listOf(selfMenuOp)).allowed())

        // Live non-empty cursor blocks harvest_blocks when autoEquip!=false (even with empty footprints)
        setField(companion.inventoryMenu, AbstractContainerMenu::class.java, "carried", ItemStack(net.minecraft.world.item.Items.DIRT, 1))
        assertFalse(UnresolvedDependencyGuard.checkSingleStep(harvestAuto, "j1", level, policy, companion, null, emptyList()).allowed())
        assertTrue(UnresolvedDependencyGuard.checkSingleStep(harvestNoEquip, "j1", level, policy, companion, null, emptyList()).allowed())
    }
}
