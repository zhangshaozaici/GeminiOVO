package io.github.zhangshaozaici.geminiovo.runtime

import com.google.gson.JsonParser
import io.github.zhangshaozaici.geminiovo.action.ActionExecutor
import io.github.zhangshaozaici.geminiovo.control.ActionControl
import io.github.zhangshaozaici.geminiovo.evidence.OperationJournal
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.*
import io.github.zhangshaozaici.geminiovo.planning.*
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy
import io.github.zhangshaozaici.geminiovo.protection.OwnerRegistry
import io.github.zhangshaozaici.geminiovo.storage.HomePaths
import java.nio.file.Path
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.io.TempDir
import org.junit.jupiter.api.Test

class LocalDecisionTest {
    private fun row(ensure: Boolean = false) = ServerRuntime.parseSteps(JsonParser.parseString("""
        [{"id":"row","for_each_pos":{"start":{"x":0,"y":65,"z":0},"stride":{"x":1,"y":0,"z":0},"count":3},
          "body_steps":[{"type":"place_block","item_id":"example:wall","auto_equip":true,"ensure":$ensure}]}]
    """).asJsonArray)
    private val budget = PlanBudgetDto(8, 200, 3, 0, 3)
    private val input = PlanTickInput("world", 1, false, true, true, null, false, null, null,
        StepExecutionStatus.IDLE, "", JobReceiptView.empty(), mapOf("example:wall" to 3), true,
        remainingPlaceBudget = 2, activeJobId = "job")

    @Test fun `fixed batch cannot spend the first placement if its total is already over budget`() {
        fun start(ensure: Boolean) = PlanEngine.tick(
            PlanState.createInitial("job", "req", "world", "", budget, row(ensure)), input)
        val blocked = start(false)
        assertEquals(PauseReason.BUDGET_EXHAUSTED, blocked.state.pauseReason)
        assertEquals(0, blocked.state.executedActionCount)
        assertTrue(blocked.state.detail.contains("place_budget") && blocked.state.detail.contains("deficit=1"))
        assertTrue(start(true).decision is PlanDecision.IssueAction)
    }

    @Test fun `decision prices fixed rows independently from a bounded conditional branch without reading its condition`(@TempDir dir: Path) {
        val policy = AccessPolicy()
        val journal = OperationJournal()
        val control = ActionControl(OwnerRegistry(HomePaths(dir)), policy, journal, ActionExecutor(policy, journal)) { _, _ -> }
        val conditional = ServerRuntime.parseSteps(JsonParser.parseString("""
            [{"id":"maybe","type":"loop","max_iterations":5,"condition":"owner_present","body_steps":[
               {"id":"p","type":"place_block","pos":{"x":4,"y":65,"z":0},"item_id":"example:wall","ensure":true}
            ]}]
        """).asJsonArray)
        val job = control.submitPlan("world", "test", "", budget, row() + conditional, true)
        assertTrue(job.ok(), job.message())
        val published = control.decisionJob(job.jobId())
        fun read(counts: Map<String, Int>?, visible: Boolean = true) =
            DecisionObservation.read(job.jobId(), published, visible, emptySet(), counts)["job"] as Map<*, *>
        val state = read(mapOf("example:wall" to 2))
        val costs = state["requirements"] as? Map<*, *>
        assertEquals(mapOf("steps" to 3, "places" to 3, "items" to mapOf("example:wall" to 3)), costs?.get("fixed"))
        assertEquals(mapOf("steps" to 9, "places" to 6, "items" to mapOf("example:wall" to 6)), costs?.get("upper"))
        assertEquals(mapOf("example:wall" to 1), state["inventory_gap"])
        assertFalse("inventory_gap" in read(null))
        assertFalse("requirements" in read(emptyMap(), false))
    }

    @Test fun `known short stock and mandatory costs pause before the first input but a preceding source is allowed`() {
        val short = input.copy(companionInventoryCounts = mapOf("example:wall" to 2), remainingPlaceBudget = 3)
        fun start(steps: List<PlanStepDto>, limit: PlanBudgetDto = budget) = PlanEngine.tick(
            PlanState.createInitial("job", "req", "world", "", limit, steps), short)
        val shortage = start(row())
        assertEquals(PauseReason.INSUFFICIENT_STOCK, shortage.state.pauseReason)
        assertEquals(0, shortage.state.executedActionCount)
        assertTrue(shortage.state.detail.contains("example:wall") && shortage.state.detail.contains("deficit=1"))
        val supply = ServerRuntime.parseSteps(JsonParser.parseString("""
            [{"id":"find","type":"collect_drops","item_id":"example:wall","count":3}]
        """).asJsonArray)
        assertTrue(start(supply + row()).decision is PlanDecision.IssueAction)
        assertTrue(start(row(true)).decision is PlanDecision.IssueAction)
        assertEquals(PauseReason.BUDGET_EXHAUSTED, start(supply + row(), PlanBudgetDto(3, 100, 1, 0, 3)).state.pauseReason)
        val digs = ServerRuntime.parseSteps(JsonParser.parseString("""
            [{"id":"dig","type":"break_block","pos":{"x":0,"y":64,"z":0}}]
        """).asJsonArray)
        assertEquals(PauseReason.BUDGET_EXHAUSTED, start(supply + digs).state.pauseReason)
    }

    @Test fun `a settled operation with unknown effect blocks the next automatic step even without a pending delivery`() {
        val goal = Objective(mapOf("example:wall" to 2), null, null, false, 8, "world")
        val plan = PlanState.createInitial("job", "req", "world", "", budget, emptyList()).withObjective(goal)
        val journal = OperationJournal()
        journal.recordCompletedOp("job", "auto_1", "craft", EffectsState.UNKNOWN, 1, 0, "", 1)
        val receipt = journal.buildJobReceipt("job")
        assertEquals(0, receipt.pendingUnknownCount())
        val ready = input.copy(objectiveAdvice = Objective.Advice.ready(), latestReceipt = receipt)
        val next = ready.copy(objectiveAdvice = Objective.Advice(row().first(), null, "next", false))
        assertEquals(PauseReason.UNKNOWN_EFFECTS, PlanEngine.tick(plan, ready).state.pauseReason)
        assertEquals(PauseReason.UNKNOWN_EFFECTS, PlanEngine.tick(plan, next).state.pauseReason)
        assertEquals(JobStatus.STOPPED, PlanEngine.tick(plan, ready.copy(stopped = true)).state.status)
    }

    @Test fun `the same unsatisfied transfer cannot extend a loop with new deficits or unknown effects`() {
        val steps = ServerRuntime.parseSteps(JsonParser.parseString("""
            [{"id":"repeat","type":"loop","max_iterations":5,"body_steps":[
              {"id":"get","type":"transfer_item","direction":"take","item_id":"example:wall","count":2}
            ]}]
        """).asJsonArray)
        fun replay(effect: EffectsState): PlanState {
            val journal = OperationJournal()
            val plan = PlanState.createInitial("job", "req", "world", "", PlanBudgetDto.defaults(), steps)
            var output = PlanEngine.tickChained(plan, input)
            for (tick in 2L..6L) {
                if (output.decision !is PlanDecision.IssueAction) break
                val op = journal.recordCompletedOp("job", "get", "take", effect, 2, 0, "", tick)
                output = PlanEngine.tickChained(output.state, input.copy(currentTick = tick, lastStepOpId = op,
                    stepExecStatus = StepExecutionStatus.SUCCEEDED, latestReceipt = journal.buildJobReceipt("job")))
            }
            return output.state
        }
        val accepted = replay(EffectsState.NONE)
        assertEquals(JobStatus.PAUSED, accepted.status)
        assertEquals(2, accepted.loopIterations["repeat"])
        val unknown = replay(EffectsState.UNKNOWN)
        assertEquals(PauseReason.UNKNOWN_EFFECTS, unknown.pauseReason)
        assertEquals(1, unknown.loopIterations["repeat"])
    }

    @Test fun `outgoing materials share the known stock and a partial amount remains variable`() {
        fun issue(partial: Boolean): PlanTickOutput {
            val steps = ServerRuntime.parseSteps(JsonParser.parseString("""
                [{"id":"send","type":"drop_item","item_id":"example:wall","count":2,"allow_partial":false},
                 {"id":"store","type":"transfer_item","item_id":"example:wall","count":2,"direction":"put","allow_partial":$partial}]
            """).asJsonArray)
            val plan = PlanState.createInitial("job", "req", "world", "", budget, steps)
            return PlanEngine.tick(plan, input.copy(mainInventoryCounts = mapOf("example:wall" to 3)))
        }
        assertEquals(PauseReason.INSUFFICIENT_STOCK, issue(false).state.pauseReason)
        assertTrue(issue(true).decision is PlanDecision.IssueAction)
    }

    @Test fun `finite loop exit consumes no extra action after its exact authorized count`() {
        val steps = ServerRuntime.parseSteps(JsonParser.parseString("""
            [{"id":"repeat","type":"loop","max_iterations":1,"body_steps":[
              {"id":"look","type":"look_at","pos":{"x":0,"y":65,"z":0}}
            ]}]
        """).asJsonArray)
        val plan = PlanState.createInitial("job", "req", "world", "", PlanBudgetDto(2, 60, 1, 0, 0), steps)
        val issued = PlanEngine.tickChained(plan, input)
        assertTrue(issued.decision is PlanDecision.IssueAction)
        val settled = PlanEngine.tickChained(issued.state, input.copy(currentTick = 2, stepExecStatus = StepExecutionStatus.SUCCEEDED))
        assertEquals(JobStatus.COMPLETED, settled.state.status)
        assertEquals(2, settled.state.executedActionCount)
    }

    @Test fun `a nested loop cannot charge the same finite inner allowance twice`() {
        val steps = ServerRuntime.parseSteps(JsonParser.parseString("""
            [{"id":"outer","type":"loop","max_iterations":2,"body_steps":[
              {"id":"inner","type":"loop","max_iterations":1,"body_steps":[
                {"id":"look","type":"look_at","pos":{"x":0,"y":65,"z":0}}
              ]}
            ]}]
        """).asJsonArray)
        val plan = PlanState.createInitial("job", "req", "world", "", PlanBudgetDto(4, 60, 2, 0, 0), steps)
        val issued = PlanEngine.tickChained(plan, input)
        assertTrue(issued.decision is PlanDecision.IssueAction, issued.state.detail)
        val settled = PlanEngine.tickChained(issued.state, input.copy(currentTick = 2,
            stepExecStatus = StepExecutionStatus.SUCCEEDED), 8)
        assertEquals(JobStatus.COMPLETED, settled.state.status)
        assertEquals(4, settled.state.executedActionCount)
    }
}
