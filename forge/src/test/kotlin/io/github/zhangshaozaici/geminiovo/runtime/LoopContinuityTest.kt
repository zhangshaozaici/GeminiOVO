package io.github.zhangshaozaici.geminiovo.runtime

import com.google.gson.JsonParser
import io.github.zhangshaozaici.geminiovo.action.ActionExecutor
import io.github.zhangshaozaici.geminiovo.control.ActionControl
import io.github.zhangshaozaici.geminiovo.evidence.OperationJournal
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.*
import io.github.zhangshaozaici.geminiovo.planning.*
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy
import io.github.zhangshaozaici.geminiovo.protection.OwnerRegistry
import io.github.zhangshaozaici.geminiovo.storage.HomePaths
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.nio.file.Path

class LoopContinuityTest {
    private fun runLoop(effect: EffectsState, kind: String = "use_block", repeatReceipt: Boolean = false): PlanState {
        val steps = ServerRuntime.parseSteps(JsonParser.parseString("""
            [{"id":"repeat","type":"loop","max_iterations":5,"body_steps":[
              {"id":"press","type":"use_block","pos":{"x":1,"y":64,"z":0}}
            ]}]
        """).asJsonArray)
        val journal = OperationJournal()
        val initial = PlanState.createInitial("job", "request", "world", "", PlanBudgetDto.defaults(), steps)
        val input = PlanTickInput("world", 1, false, true, true, BlockPosDto(0,64,0), true, null, null,
            StepExecutionStatus.IDLE, "", JobReceiptView.empty(), emptyMap(), true, activeJobId = "job")
        var output = PlanEngine.tickChained(initial, input)
        for (tick in 2L..6L) {
            if (output.decision !is PlanDecision.IssueAction) break
            if (!repeatReceipt || tick == 2L) {
                journal.recordCompletedOp("job", "press", kind, effect, 1,
                    if (effect == EffectsState.CONFIRMED) 1 else 0, "local interaction", tick)
            }
            val receipt = journal.buildJobReceipt("job")
            output = PlanEngine.tickChained(output.state, input.copy(currentTick = tick,
                stepExecStatus = StepExecutionStatus.SUCCEEDED, latestReceipt = receipt,
                lastStepOpId = receipt.operations().last().opId()))
        }
        return output.state
    }

    @Test
    fun `verified block changes count while inventory stays unchanged`() {
        val done = runLoop(EffectsState.CONFIRMED)
        assertEquals(JobStatus.COMPLETED, done.status, done.detail)
        assertEquals(5, done.loopIterations["repeat"])
    }

    @Test
    fun `empty and repeated receipts cannot keep a stuck loop alive`() {
        assertEquals(JobStatus.PAUSED, runLoop(EffectsState.NONE).status)
        assertEquals(JobStatus.PAUSED, runLoop(EffectsState.UNKNOWN).status)
        assertEquals(JobStatus.PAUSED, runLoop(EffectsState.CONFIRMED, repeatReceipt = true).status)
        assertEquals(JobStatus.PAUSED, runLoop(EffectsState.CONFIRMED, "select_hotbar").status)
    }

    private fun loopWithRefSteps(): List<PlanStepDto> = ServerRuntime.parseSteps(JsonParser.parseString("""
        [
          {"id":"lp","type":"loop","max_iterations":2,"body_steps":[
            {"id":"m","type":"break_block","pos":{"x":1,"y":64,"z":0},"on_fail":"skip"}
          ]},
          {"id":"look","type":"look_at","from_step_ref":"m.pos"}
        ]
    """).asJsonArray)

    @Test
    fun `loop round 1 skip then round 2 succeed resolves round 2 output`() {
        val steps = loopWithRefSteps()
        val initial = PlanState.createInitial("job", "r1", "world", "loop-ref", PlanBudgetDto(16, 100, 2, 2, 0), steps)
        val baseInput = PlanTickInput(
            "world", 1L, false, true, true, BlockPosDto(0, 64, 0), true, null, null,
            StepExecutionStatus.IDLE, "", JobReceiptView.empty(), emptyMap(), true,
            remainingBreakBudget = 2, activeJobId = "job"
        )
        val d1 = PlanEngine.tickChained(initial, baseInput)
        assertEquals("m", (d1.decision as PlanDecision.IssueAction).step.id())

        // Round 1 skips (no traversal write consumed)
        val d2 = PlanEngine.tickChained(
            d1.state,
            baseInput.copy(currentTick = 2L, stepExecStatus = StepExecutionStatus.SKIPPABLE_TARGET_MISS, remainingBreakBudget = 2)
        )
        assertTrue("m" in d2.state.skippedSteps)
        assertTrue("m" in d2.state.activeSkippedSteps)
        assertEquals(1, d2.state.breakBudgetUsed, "Round 2 pre-reserved 1 break after round 1 refunded")
        assertEquals("m", (d2.decision as PlanDecision.IssueAction).step.id())

        // Round 2 succeeds with confirmed pos
        val out2 = mapOf("m" to mapOf("pos" to "3,64,0", "job_id" to "job", "world_id" to "world", "tick" to "3"))
        val d3 = PlanEngine.tickChained(
            d2.state,
            baseInput.copy(
                currentTick = 3L,
                stepExecStatus = StepExecutionStatus.SUCCEEDED,
                remainingBreakBudget = 1,
                recentStepOutputs = out2
            )
        )
        assertTrue("m" in d3.state.skippedSteps)
        assertFalse("m" in d3.state.activeSkippedSteps)
        val lookIssue = d3.decision as PlanDecision.IssueAction
        assertEquals("look", lookIssue.step.id())
        assertEquals(BlockPosDto(3, 64, 0), lookIssue.step.targetPos())
    }

    @Test
    fun `loop round 1 succeed then round 2 skip fails from_step_ref_skipped without fallback`() {
        val steps = loopWithRefSteps()
        val initial = PlanState.createInitial("job", "r2", "world", "loop-ref", PlanBudgetDto(16, 100, 2, 2, 0), steps)
        val baseInput = PlanTickInput(
            "world", 1L, false, true, true, BlockPosDto(0, 64, 0), true, null, null,
            StepExecutionStatus.IDLE, "", JobReceiptView.empty(), emptyMap(), true,
            remainingBreakBudget = 2, activeJobId = "job"
        )
        val d1 = PlanEngine.tickChained(initial, baseInput)
        val out1 = mapOf("m" to mapOf("pos" to "1,64,0", "job_id" to "job", "world_id" to "world", "tick" to "2"))
        val d2 = PlanEngine.tickChained(
            d1.state,
            baseInput.copy(
                currentTick = 2L,
                stepExecStatus = StepExecutionStatus.SUCCEEDED,
                remainingBreakBudget = 1,
                recentStepOutputs = out1
            )
        )
        assertEquals("m", (d2.decision as PlanDecision.IssueAction).step.id())

        // Round 2 skips even though caller still supplies stale round-1 output map; Java spent 1 break on round 1.
        val d3 = PlanEngine.tickChained(
            d2.state,
            baseInput.copy(
                currentTick = 3L,
                stepExecStatus = StepExecutionStatus.SKIPPABLE_TARGET_MISS,
                remainingBreakBudget = 1,
                recentStepOutputs = out1
            )
        )
        assertTrue("m" in d3.state.activeSkippedSteps)
        assertNull(d3.state.stepOutputs["m"])
        assertEquals(1, d3.state.breakBudgetUsed, "Spent break budget from round 1 must not be refunded")
        assertTrue(d3.decision is PlanDecision.Pause)
        assertEquals("from_step_ref_skipped_look", d3.decision.ruleName)
    }

    @Test
    fun `SKIPPABLE_TARGET_MISS preserves traversal break budget when remainingBreakBudget reflects spent write`() {
        val steps = ServerRuntime.parseSteps(JsonParser.parseString("""
            [{"id":"m","type":"break_block","pos":{"x":1,"y":64,"z":0},"on_fail":"skip"}]
        """).asJsonArray)
        val initial = PlanState.createInitial("job", "r3", "world", "budget", PlanBudgetDto(16, 100, 2, 2, 0), steps)
        val baseInput = PlanTickInput(
            "world", 1L, false, true, true, BlockPosDto(0, 64, 0), true, null, null,
            StepExecutionStatus.IDLE, "", JobReceiptView.empty(), emptyMap(), true,
            remainingBreakBudget = 2, activeJobId = "job"
        )
        val dispatched = PlanEngine.tick(initial, baseInput)
        assertEquals(1, dispatched.state.breakBudgetUsed)

        // Java consumed 1 break budget via traversal before target disappeared (remaining = 1 out of 2).
        val skipped = PlanEngine.tick(
            dispatched.state,
            baseInput.copy(currentTick = 2L, stepExecStatus = StepExecutionStatus.SKIPPABLE_TARGET_MISS, remainingBreakBudget = 1)
        )
        assertEquals(JobStatus.COMPLETED, skipped.state.status)
        assertEquals(1, skipped.state.breakBudgetUsed)
    }

    @Test
    fun `loop of confirmed instant writes advances every iteration on earliest legal tick without dead ticks`(@TempDir dir: Path) {
        val steps = ServerRuntime.parseSteps(JsonParser.parseString("""
            [{"id":"repeat","type":"loop","max_iterations":3,"body_steps":[
              {"id":"press","type":"use_block","pos":{"x":1,"y":64,"z":0}}
            ]}]
        """).asJsonArray)
        val policy = AccessPolicy()
        val journal = OperationJournal()
        val executor = ActionExecutor(policy, journal)
        val control = ActionControl(OwnerRegistry(HomePaths(dir)), policy, journal, executor) { _, _ -> }
        executor.setRuntimeContext(null) { control.isStopped }
        val writeTicks = mutableListOf<Long>()
        val markWrite = ActionExecutor::class.java.getDeclaredMethod("markWorldWrite", Long::class.javaPrimitiveType)
            .apply { isAccessible = true }
        control.setStepDriverForTest(object : ActionControl.StepDriver {
            override fun tick(jobId: String, planRev: Int, step: PlanStepDto?, currentTick: Long): ActionExecutor.TickOutcome {
                writeTicks += currentTick
                markWrite.invoke(executor, currentTick)
                val opId = journal.recordCompletedOp(jobId, "press", "use_block", EffectsState.CONFIRMED, 1, 1, "ok", currentTick)
                executor.clearStep(null, false)
                return ActionExecutor.TickOutcome(StepExecutionStatus.SUCCEEDED, "ok", opId)
            }
        })
        val sub = control.submitPlan("w1", "req-loop-timing", "loop timing", PlanBudgetDto(16, 100, 8, 0, 0), steps, true)
        assertTrue(sub.ok(), sub.message())
        for (t in 10L..15L) {
            executor.beginServerTick(t)
            control.onServerTick(null, null, "w1", t, null, null)
        }
        assertEquals(listOf(10L, 11L, 12L), writeTicks)
        assertEquals(JobStatus.COMPLETED, control.queryJobOffThread(sub.jobId(), null)?.status())
    }
}
