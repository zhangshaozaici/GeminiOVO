package io.github.zhangshaozaici.geminiovo.action

import com.google.gson.JsonArray
import com.google.gson.JsonParser
import io.github.zhangshaozaici.geminiovo.control.ActionControl
import io.github.zhangshaozaici.geminiovo.evidence.OperationJournal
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
}
