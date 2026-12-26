package io.github.zhangshaozaici.geminiovo.runtime

import com.google.gson.JsonParser
import io.github.zhangshaozaici.geminiovo.action.ActionExecutor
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

class BlockGoalsTest {
    private fun parse(type: String, fields: String) = ServerRuntime.parseSteps(JsonParser.parseString(
        """[{"id":"row","for_each_pos":[{"x":2,"y":1,"z":-3}],"body_steps":[{"type":"$type",$fields}]}]"""
    ).asJsonArray).single()

    @Test fun `a batch keeps explicit block goals separate from strict inputs`() {
        val item = """"item_id":"minecraft:oak_log","expect_state":{"axis":"x"}"""
        val goal = parse("place_block", """$item,"ensure":true""")
        assertNotEquals(parse("place_block", item), goal)
        assertEquals(true, goal.rawExtras()["ensure"])
        assertEquals(true, parse("break_block", """"ensure":true""").rawExtras()["ensure"])
        assertThrows(IllegalArgumentException::class.java) { parse("place_block", """"ensure":true""") }
        assertThrows(IllegalArgumentException::class.java) { parse("break_block", """"ensure":"true"""") }
        assertThrows(IllegalArgumentException::class.java) { parse("use_block", """"ensure":true""") }
    }

    @Test fun `two iterations of already clear cells yield without fabricating progress`(@TempDir dir: Path) {
        val steps = ServerRuntime.parseSteps(JsonParser.parseString("""
            [{"id":"repeat","type":"loop","max_iterations":5,"body_steps":[
              {"id":"clear","type":"break_block","ensure":true,"pos":{"x":1,"y":64,"z":0}}
            ]}]
        """).asJsonArray)
        val policy = AccessPolicy()
        val journal = OperationJournal()
        val executor = ActionExecutor(policy, journal)
        val control = ActionControl(OwnerRegistry(HomePaths(dir)), policy, journal, executor) { _, _ -> }
        var attempts = 0
        control.setStepDriverForTest { _, _, _, _ ->
            attempts++
            executor.clearStep(null)
            ActionExecutor.TickOutcome(StepExecutionStatus.SUCCEEDED, "already air")
        }
        val job = control.submitPlan("w", "noop", "", PlanBudgetDto.defaults(), steps, true)
        assertTrue(job.ok(), job.message())
        for (tick in 1L..10L) {
            executor.beginServerTick(tick)
            control.onServerTick(null, null, "w", tick, null, null)
        }
        val snapshot = control.queryJobOffThread(job.jobId(), null)!!
        assertEquals(JobStatus.PAUSED, snapshot.status())
        assertTrue(snapshot.detail().contains("no progress"), snapshot.detail())
        assertEquals(2, attempts)
        assertTrue(snapshot.receipt().operations().isEmpty())
        assertEquals(0, snapshot.receipt().deliveredCount())
    }

    @Test fun `stop retains a settled write without guessing the missing world or attempting the tail`(@TempDir dir: Path) {
        val steps = ServerRuntime.parseSteps(JsonParser.parseString("""
            [{"id":"row","for_each_pos":[{"x":1,"y":64,"z":0},{"x":2,"y":64,"z":0}],
              "body_steps":[{"type":"break_block","ensure":true}]}]
        """).asJsonArray)
        val policy = AccessPolicy()
        val journal = OperationJournal()
        val executor = ActionExecutor(policy, journal)
        val control = ActionControl(OwnerRegistry(HomePaths(dir)), policy, journal, executor) { _, _ -> }
        control.setStepDriverForTest { job, _, step, tick ->
            journal.recordBreakUsed(job, 1)
            val op = journal.recordCompletedOp(job, step!!.id(), step.type(), EffectsState.CONFIRMED, 1, 1, "air", tick)
            executor.clearStep(null)
            ActionExecutor.TickOutcome(StepExecutionStatus.SUCCEEDED, "air", op)
        }
        val job = control.submitPlan("w", "stop", "", PlanBudgetDto(2, 40, 1, 2, 0), steps, true)
        assertTrue(job.ok(), job.message())
        executor.beginServerTick(1)
        control.onServerTick(null, null, "w", 1, null, null)
        control.triggerStop("stop", 1, null)
        val snapshot = control.queryJobOffThread(job.jobId(), null)!!
        assertEquals(JobStatus.STOPPED, snapshot.status())
        val report = snapshot.blockGoals() ?: fail("Stop lost the block goal settlement")
        assertEquals(1, report.written())
        assertEquals(0, report.satisfied())
        assertEquals(1, report.unknown())
        assertEquals(1, report.unattempted())
        assertEquals(1, report.remainingBreak())
        assertEquals(snapshot.receipt().operations().single().opId(), report.targets().first().opId())
    }

    @Test fun `a run of matching cells advances in the same bounded tick`(@TempDir dir: Path) {
        val steps = ServerRuntime.parseSteps(JsonParser.parseString("""
            [{"id":"row","for_each_pos":{"start":{"x":1,"y":64,"z":0},"stride":{"x":1,"y":0,"z":0},"count":12},
              "body_steps":[{"type":"break_block","ensure":true}]}]
        """).asJsonArray)
        val policy = AccessPolicy()
        val journal = OperationJournal()
        val executor = ActionExecutor(policy, journal)
        val control = ActionControl(OwnerRegistry(HomePaths(dir)), policy, journal, executor) { _, _ -> }
        var visited = 0
        control.setStepDriverForTest { _, _, _, _ ->
            visited++
            executor.clearStep(null)
            ActionExecutor.TickOutcome(StepExecutionStatus.SUCCEEDED, "already air")
        }
        val job = control.submitPlan("w", "fast", "", PlanBudgetDto.defaults(), steps, true)
        assertTrue(job.ok(), job.message())
        executor.beginServerTick(1)
        control.onServerTick(null, null, "w", 1, null, null)
        assertTrue(visited in 2..4, "Visited $visited goals in the first tick")
    }
}
