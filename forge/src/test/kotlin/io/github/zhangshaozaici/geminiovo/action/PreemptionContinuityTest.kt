package io.github.zhangshaozaici.geminiovo.action

import com.google.gson.JsonArray
import com.google.gson.JsonParser
import io.github.zhangshaozaici.geminiovo.control.ActionControl
import io.github.zhangshaozaici.geminiovo.evidence.OperationJournal
import io.github.zhangshaozaici.geminiovo.interaction.CraftingAndSmelting
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.*
import io.github.zhangshaozaici.geminiovo.planning.*
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy
import io.github.zhangshaozaici.geminiovo.protection.OwnerRegistry
import io.github.zhangshaozaici.geminiovo.runtime.ServerRuntime
import io.github.zhangshaozaici.geminiovo.storage.HomePaths
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.nio.file.Path
import java.util.UUID

class PreemptionContinuityTest {
    @TempDir lateinit var dir: Path
    private val policy = AccessPolicy()
    private val journal = OperationJournal()
    private val executor = ActionExecutor(policy, journal)
    private val events = mutableListOf<String>()
    private val control by lazy { ActionControl(OwnerRegistry(HomePaths(dir)), policy, journal, executor) { type, _ -> events += type } }

    @Suppress("UNCHECKED_CAST")
    private fun submit(id: String, json: String, priority: String = "normal"): ActionControl.SubmitOutcome {
        val parser = ServerRuntime::class.java.getDeclaredMethod("parseSteps", JsonArray::class.java).apply { isAccessible = true }
        val steps = parser.invoke(null, JsonParser.parseString("[$json]").asJsonArray) as List<PlanStepDto>
        return control.submitPlan("world", id, id, PlanBudgetDto(1, 100, 2, 2, 0), steps, true, priority)
            .also { assertTrue(it.ok(), it.message()) }
    }

    private fun begin(): ActionControl.JobEntry {
        val job = submit("mine", """{"id":"a","type":"harvest_blocks","pos":{"x":1,"y":64,"z":0},"radius":2,"block_ids":["minecraft:stone"],"max_blocks":2}""")
        // Drive the real plan/dispatch boundary without constructing a Minecraft player.
        val jobs = ActionControl::class.java.getDeclaredField("jobsById").apply { isAccessible = true }.get(control) as Map<*, *>
        val entry = jobs[job.jobId()] as ActionControl.JobEntry
        val input = PlanTickInput("world", 1, false, true, true, BlockPosDto(0,64,0), true, null, null,
            StepExecutionStatus.IDLE, "", JobReceiptView.empty(), emptyMap(), true, remainingBreakBudget = 2,
            activeJobId = entry.jobId)
        val output = PlanEngine.tick(entry.state, input)
        entry.state = output.state
        executor.startStep(entry.jobId, (output.decision as PlanDecision.IssueAction).step, 1)
        return entry
    }

    private fun interrupt() = submit("urgent", """{"id":"b","type":"look_at","pos":{"x":0,"y":70,"z":1}}""", "preempt")

    @Test
    fun `a dispatched harvest may yield while turning without spending another action or emitting a second queued event`() {
        val first = begin()
        val urgent = interrupt()
        assertEquals(urgent.jobId(), control.activeJobId)
        assertTrue(first.state.stepStarted)
        assertEquals(1, first.state.executedActionCount)
        assertEquals("busy", control.queryJobOffThread(first.jobId, null)!!.queuedReason())
        assertEquals(listOf("plan_queued"), events)
        // Exercise the same promotion used after settlement. No live objects are required.
        val promote = ActionControl::class.java.getDeclaredMethod("promoteFirstFrom", java.util.Deque::class.java)
            .apply { isAccessible = true }
        val queue = ActionControl::class.java.getDeclaredField("preemptedJobIds").apply { isAccessible = true }.get(control)
        assertEquals(true, promote.invoke(control, queue))
        assertEquals(first.jobId, control.activeJobId)
        assertTrue(executor.hasActiveStep())
        assertEquals("a", executor.stepState.activeStep!!.id())
        assertNull(control.queryJobOffThread(first.jobId, null)!!.queuedReason())
        assertEquals(listOf("plan_queued"), events)
    }

    @Test
    fun `already issued writes are not replayed by urgent work`() {
        val first = begin()
        executor.stepState.actionIssued = true
        val urgent = interrupt()
        assertEquals("deferred_preempt", urgent.queuedReason())
        assertEquals(first.jobId, control.activeJobId)
        assertTrue(executor.hasActiveStep())
        executor.stepState.actionIssued = false
        val handoff = ActionControl::class.java.declaredMethods.single { it.name == "yieldIfRequested" }
        handoff.isAccessible = true
        assertEquals(true, handoff.invoke(control, first, null))
        assertEquals(urgent.jobId(), control.activeJobId)
        assertNull(control.queryJobOffThread(urgent.jobId(), null)!!.queuedReason())
        assertEquals(2, events.count { it == "plan_queued" })
        control.triggerStop("stop", 3L, null)
        assertEquals(JobStatus.STOPPED, control.queryJobOffThread(first.jobId, null)!!.status())
        assertNull(control.activeJobId)
    }

    @Test
    fun `per-batch delivery attribution isolates batch 2 when only batch 1 UUID is picked up`() {
        val jobId = "job-deliver-batches"
        val batch1Uuid = UUID.randomUUID()
        val batch2Uuid = UUID.randomUUID()
        val batch1Op = journal.beginDeliveryOp(jobId, "d1", "minecraft:iron_ingot", 2, 2, batch1Uuid, 10L)
        val batch2Op = journal.beginDeliveryOp(jobId, "d2", "minecraft:iron_ingot", 2, 2, batch2Uuid, 20L)
        assertTrue(journal.isDeliveryEntityTracked(batch1Uuid))
        assertTrue(journal.isDeliveryEntityTracked(batch2Uuid))

        journal.onOwnerPickedUpDelivery(batch1Uuid, "minecraft:iron_ingot", 2, 25L)

        assertFalse(journal.isDeliveryEntityTracked(batch1Uuid))
        assertTrue(journal.isDeliveryEntityTracked(batch2Uuid))
        assertEquals(2, journal.getConfirmedDeliveredForJob(jobId, "minecraft:iron_ingot"))
        assertEquals(2, journal.getConfirmedDeliveredForOps(jobId, listOf(batch1Op)))
        assertEquals(0, journal.getConfirmedDeliveredForOps(jobId, listOf(batch2Op)))
        assertEquals(2, journal.getConfirmedDeliveredForOps(jobId, listOf(batch1Op, batch2Op)))
        assertEquals(0, journal.getConfirmedDeliveredForOps("other-job", listOf(batch1Op)))

        // Push > MAX_RECENT_OPS unrelated ops to verify live DeliveryRef fallback remains accurate.
        val batch3Uuid = UUID.randomUUID()
        val batch3Op = journal.beginDeliveryOp(jobId, "d3", "minecraft:iron_ingot", 3, 3, batch3Uuid, 30L)
        journal.onOwnerPickedUpDelivery(batch3Uuid, "minecraft:iron_ingot", 1, 31L)
        repeat(OperationJournal.MAX_RECENT_OPS + 5) { idx ->
            journal.recordCompletedOp(jobId, "s-$idx", "move", EffectsState.CONFIRMED, 1, 1, "ok", 100L + idx)
        }
        assertTrue(journal.isDeliveryEntityTracked(batch3Uuid))
        assertEquals(1, journal.getConfirmedDeliveredForOps(jobId, listOf(batch3Op)))
    }

    @Test
    fun `passive smelt cooking suspends with SuspendedSmelt and resumes in reopen_cooking`() {
        val job = submit(
            "smelt-job",
            """{"id":"sm1","type":"smelt","pos":{"x":3,"y":64,"z":4},"item_id":"minecraft:iron_ingot","count":4}"""
        )
        val jobs = ActionControl::class.java.getDeclaredField("jobsById").apply { isAccessible = true }.get(control) as Map<*, *>
        val entry = jobs[job.jobId()] as ActionControl.JobEntry
        val input = PlanTickInput(
            "world", 1, false, true, true, BlockPosDto(0, 64, 0), true, null, null,
            StepExecutionStatus.IDLE, "", JobReceiptView.empty(), emptyMap(), true,
            remainingBreakBudget = 2, activeJobId = entry.jobId
        )
        val output = PlanEngine.tick(entry.state, input)
        entry.state = output.state
        val step = (output.decision as PlanDecision.IssueAction).step
        executor.startStep(entry.jobId, step, 10L)

        // During load phase (actionIssued=true), preemption must remain blocked.
        val st = executor.stepState
        st.smeltPhase = "load"
        st.actionIssued = true
        assertTrue(executor.hasInFlightWriteStep(null))
        assertFalse(executor.isPassivelyWaitingSmelt(null))

        // During passive cooking wait, suspend captures SuspendedSmelt and resume restores reopen_cooking.
        val furnacePos = BlockPosDto(3, 64, 4)
        st.smeltPhase = "cooking"
        st.activeSmeltPos = furnacePos
        st.expectedSmeltOutputItemId = "minecraft:iron_ingot"
        st.activeSmeltRequestedCount = 4
        st.smeltCollectedTotal = 1
        st.smeltBaselineOutputCount = 2
        st.smeltWaitStartTick = 12L
        st.smeltMaxWaitTicks = 400L
        st.smeltFuelRefillAttempts = 1
        st.smeltNoFuelWarned = true

        assertTrue(executor.isPassivelyWaitingSmelt(null))
        assertFalse(executor.hasInFlightWriteStep(null))
        assertTrue(executor.hasInFlightWriteStep()) // 0-arg compatibility remains unchanged

        val saved = executor.suspendForPreemption(null)
        assertNotNull(saved)
        assertNotNull(saved!!.smelt())
        assertEquals(furnacePos, saved.smelt()!!.furnacePos())
        assertEquals("minecraft:iron_ingot", saved.smelt()!!.expectedOutputItemId())
        assertEquals(4, saved.smelt()!!.requestedCount())
        assertEquals(1, saved.smelt()!!.collectedTotal())
        assertEquals(2, saved.smelt()!!.baselineOutputCount())
        assertEquals(12L, saved.smelt()!!.waitStartTick())
        assertEquals(400L, saved.smelt()!!.maxWaitTicks())
        assertEquals(1, saved.smelt()!!.fuelRefillAttempts())
        assertTrue(saved.smelt()!!.noFuelWarned())
        assertFalse(executor.hasActiveStep())

        executor.resumeAfterPreemption(entry.jobId, saved)
        assertTrue(executor.hasActiveStep())
        assertEquals("reopen_cooking", executor.stepState.smeltPhase)
        assertNotEquals("load", executor.stepState.smeltPhase)
        assertTrue(executor.stepState.actionIssued)
        assertTrue(executor.stepState.smeltReopenedAfterPreemption)
        assertEquals(furnacePos, executor.stepState.activeSmeltPos)
        assertEquals(2, executor.stepState.smeltBaselineOutputCount)

        // 4-arg SuspendedStep convenience constructor delegates with smelt = null.
        val legacy = ActionExecutor.SuspendedStep(step, 5L, null, "minecraft:overworld")
        assertNull(legacy.smelt())
    }

    @Test
    fun `pendingCraft still blocks preemption even when smelt fields indicate cooking`() {
        val step = PlanStepDto(
            "sm1", "smelt", BlockPosDto(3, 64, 4), null, null, null,
            "minecraft:iron_ingot", 1, null, null, null, null, null, null,
            null, null, null, null, null
        )
        executor.startStep("job-craft-block", step, 1L)
        val st = executor.stepState
        st.smeltPhase = "cooking"
        st.activeSmeltPos = BlockPosDto(3, 64, 4)
        st.pendingCraft = CraftingAndSmelting.PendingCraftState(null, intArrayOf(), 2, 2, 0, 0, 1, 4, null)

        assertFalse(executor.isPassivelyWaitingSmelt(null))
        assertTrue(executor.hasAtomicMenuOrCursorWrite(null))
        assertTrue(executor.hasInFlightWriteStep(null))
        assertThrows(IllegalStateException::class.java) { executor.suspendForPreemption(null) }
    }

    @Test
    fun `canRestoreBorrowedScaffold allows untouched slot and refuses changed slot cursor or menu`() {
        assertTrue(
            ActionExecutor.canRestoreBorrowedScaffold(
                true, true, true, "minecraft:cobblestone", "minecraft:cobblestone",
                "minecraft:iron_pickaxe", "minecraft:iron_pickaxe", 12
            )
        )
        assertTrue(
            ActionExecutor.canRestoreBorrowedScaffold(
                true, true, true, "minecraft:cobblestone", "minecraft:cobblestone",
                "minecraft:air", "minecraft:iron_pickaxe", 12
            )
        )
        assertTrue(
            ActionExecutor.canRestoreBorrowedScaffold(
                true, true, true, "minecraft:cobblestone", "minecraft:cobblestone",
                "minecraft:air", "minecraft:air", 12
            )
        )
        assertTrue(
            ActionExecutor.canRestoreBorrowedScaffold(
                true, true, true, "minecraft:cobblestone", "minecraft:cobblestone",
                null, null, -1
            )
        )
        assertFalse(
            ActionExecutor.canRestoreBorrowedScaffold(
                true, true, true, "minecraft:diamond_pickaxe", "minecraft:cobblestone",
                "minecraft:iron_pickaxe", "minecraft:iron_pickaxe", 12
            )
        )
        assertFalse(
            ActionExecutor.canRestoreBorrowedScaffold(
                true, true, true, "minecraft:cobblestone", "minecraft:cobblestone",
                "minecraft:dirt", "minecraft:iron_pickaxe", 12
            )
        )
        assertFalse(
            ActionExecutor.canRestoreBorrowedScaffold(
                true, true, true, "minecraft:cobblestone", "minecraft:cobblestone",
                "minecraft:dirt", "minecraft:air", 12
            )
        )
        assertFalse(
            ActionExecutor.canRestoreBorrowedScaffold(
                true, true, false, "minecraft:cobblestone", "minecraft:cobblestone",
                "minecraft:iron_pickaxe", "minecraft:iron_pickaxe", 12
            )
        )
        assertFalse(
            ActionExecutor.canRestoreBorrowedScaffold(
                true, false, true, "minecraft:cobblestone", "minecraft:cobblestone",
                "minecraft:iron_pickaxe", "minecraft:iron_pickaxe", 12
            )
        )
        assertFalse(
            ActionExecutor.canRestoreBorrowedScaffold(
                false, true, true, "minecraft:cobblestone", "minecraft:cobblestone",
                "minecraft:iron_pickaxe", "minecraft:iron_pickaxe", 12
            )
        )
    }

    @Test
    fun `clean skippable target miss guard refuses skip after traversal mutation`() {
        assertTrue(WorldActionHandler.canEmitCleanSkippableMiss(false, false, false))
        assertFalse(WorldActionHandler.canEmitCleanSkippableMiss(false, true, false))
        assertFalse(WorldActionHandler.canEmitCleanSkippableMiss(true, false, false))
        assertFalse(WorldActionHandler.canEmitCleanSkippableMiss(false, false, true))
    }
}
