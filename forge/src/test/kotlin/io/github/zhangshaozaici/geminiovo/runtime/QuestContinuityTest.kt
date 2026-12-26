package io.github.zhangshaozaici.geminiovo.runtime

import com.google.gson.JsonParser
import io.github.zhangshaozaici.geminiovo.action.ActionExecutor
import io.github.zhangshaozaici.geminiovo.action.ActionExecutor.TickOutcome
import io.github.zhangshaozaici.geminiovo.control.ActionControl
import io.github.zhangshaozaici.geminiovo.evidence.OperationJournal
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.*
import io.github.zhangshaozaici.geminiovo.planning.StepExecutionStatus
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy
import io.github.zhangshaozaici.geminiovo.protection.OwnerRegistry
import io.github.zhangshaozaici.geminiovo.storage.HomePaths
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.nio.file.Path
import java.util.function.BooleanSupplier

class QuestContinuityTest {
    @TempDir lateinit var dir: Path
    private val policy = AccessPolicy()
    private val journal = OperationJournal()
    private val executor = ActionExecutor(policy, journal)
    private val control by lazy {
        ActionControl(OwnerRegistry(HomePaths(dir)), policy, journal, executor) { _, _ -> }
    }

    private fun submit(id: String, json: String, priority: String = "normal", current: BooleanSupplier? = null): String {
        val steps = ServerRuntime.parseSteps(JsonParser.parseString("[$json]").asJsonArray)
        val request = control.prepareRequest(id, null) {
            ActionControl.preparePlan("w", id, "", PlanBudgetDto(5, 200, 1, 2, 0), steps, priority, null)
        }
        val result = control.submitPrepared(request, true, null, true, false, null, current)
        assertTrue(result.ok(), result.message())
        return result.jobId()
    }

    private fun tick(n: Long) {
        executor.beginServerTick(n)
        control.onServerTick(null, null, "w", n, null, null)
    }

    private fun query(id: String) = control.queryJobOffThread(id, null)!!

    private val move = """{"id":"walk","type":"move_to","pos":{"x":12,"y":64,"z":3}}"""

    @Test fun `a stale direction stops before preparing an input and leaves the owner's queued command intact`() {
        val actions = mutableListOf<String>()
        control.setStepDriverForTest { job, _, _, _ ->
            actions.add(job)
            executor.clearStep(null)
            TickOutcome(StepExecutionStatus.SUCCEEDED, "arrived")
        }
        val chosen = submit("chosen", move) { false }
        val instructed = submit("owner", move)
        for (n in 1L..4L) tick(n)
        assertEquals(listOf(instructed), actions)
        assertEquals(JobStatus.INVALIDATED, query(chosen).status())
        assertEquals(JobStatus.COMPLETED, query(instructed).status())
        assertEquals(0, control.stopGeneration)
    }

    @Test fun `an obsolete route can neither move again nor lend its clearing budget to self rescue`() {
        var needed = true
        var moves = 0
        control.setStepDriverForTest { _, _, _, _ ->
            moves++
            TickOutcome(StepExecutionStatus.IN_PROGRESS, "walking")
        }
        val chosen = submit("approach",
            """{"id":"walk","type":"move_to","allow_clear":true,"pos":{"x":12,"y":64,"z":3}}""") { needed }
        tick(1)
        assertTrue(control.isActiveJobClearAllowed)
        needed = false
        assertFalse(control.isActiveJobClearAllowed)
        tick(2)
        assertEquals(1, moves)
        assertEquals(PauseReason.DIRECTION_CHANGED, query(chosen).pauseReason())
        assertFalse(executor.hasActiveStep())
    }

    @Test fun `a lost authorization observed during rescue cannot return with the suspended route`() {
        var permitted = true
        val actions = mutableListOf<String>()
        control.setStepDriverForTest { job, _, _, _ ->
            actions.add(job)
            if (actions.size == 1) TickOutcome(StepExecutionStatus.IN_PROGRESS, "approaching")
            else {
                executor.clearStep(null)
                TickOutcome(StepExecutionStatus.SUCCEEDED, "arrived")
            }
        }
        val chosen = submit("approach",
            """{"id":"walk","type":"move_to","allow_clear":true,"pos":{"x":12,"y":64,"z":3}}""") { permitted }
        tick(1)
        permitted = false
        assertFalse(control.isActiveJobClearAllowed)
        val owner = submit("urgent", move, "urgent")
        assertEquals(JobStatus.QUEUED, query(chosen).status())
        permitted = true
        for (n in 2L..6L) tick(n)
        assertEquals(listOf(chosen, owner), actions)
        assertEquals(JobStatus.INVALIDATED, query(chosen).status())
        assertEquals(JobStatus.COMPLETED, query(owner).status())
    }

    @Test fun `the last movement settles before an obsolete same tick follow-up can issue`() {
        var needed = true
        val started = mutableListOf<String>()
        control.setStepDriverForTest { _, _, step, _ ->
            started += step!!.id()
            executor.clearStep(null)
            needed = false
            TickOutcome(StepExecutionStatus.SUCCEEDED, "arrived")
        }
        val chosen = submit("approach",
            """$move,{"id":"dig","type":"break_block","pos":{"x":13,"y":64,"z":3}}""") { needed }
        tick(1)
        assertEquals(listOf("walk"), started)
        assertEquals(1, query(chosen).completedSteps())
        assertEquals(JobStatus.INVALIDATED, query(chosen).status())
        assertEquals(2, query(chosen).balance()!!.remainingBreak())
    }

    @Test fun `a stale repeat keeps the actual charge and unresolved input without retrying`() {
        var needed = true
        var issued = 0
        control.setStepDriverForTest { job, _, step, tick ->
            issued++
            journal.recordBreakUsed(job, 1)
            val op = journal.recordCompletedOp(job, step!!.id(), "break_block", EffectsState.UNKNOWN, 1, 0, "unknown", tick)
            TickOutcome(StepExecutionStatus.IN_PROGRESS, "issued", op)
        }
        val harvest = """{"id":"dig","type":"harvest_blocks","pos":{"x":2,"y":64,"z":3},"radius":2,
            "block_ids":["minecraft:stone"],"max_blocks":2}"""
        val chosen = submit("harvest", harvest) { needed }
        tick(1)
        needed = false
        tick(2)
        assertEquals(chosen, submit("harvest", harvest) { true })
        tick(3)
        assertEquals(1, issued)
        val end = query(chosen)
        assertEquals(JobStatus.INVALIDATED, end.status())
        assertEquals(1, end.balance()!!.remainingBreak())
        assertEquals(EffectsState.UNKNOWN, end.receipt().operations().single().effects())
    }
}
