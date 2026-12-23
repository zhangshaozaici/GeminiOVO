package io.github.zhangshaozaici.geminiovo.runtime

import com.google.gson.JsonParser
import io.github.zhangshaozaici.geminiovo.evidence.OperationJournal
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.*
import io.github.zhangshaozaici.geminiovo.planning.*
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test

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
}
