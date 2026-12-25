package io.github.zhangshaozaici.geminiovo.runtime

import com.google.gson.JsonParser
import io.github.zhangshaozaici.geminiovo.action.ActionExecutor
import io.github.zhangshaozaici.geminiovo.action.TraversalActions
import io.github.zhangshaozaici.geminiovo.evidence.OperationJournal
import io.github.zhangshaozaici.geminiovo.interaction.WorldInteractions.ActionResult
import io.github.zhangshaozaici.geminiovo.interaction.WorldInteractions.Status
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.EffectsState
import io.github.zhangshaozaici.geminiovo.navigation.PathFollower
import io.github.zhangshaozaici.geminiovo.navigation.PathFollower.Change
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Test

class RouteSettlementTest {
    @Test
    fun `a second approach cannot promote or resend a route input without evidence`() {
        val step = ServerRuntime.parseSteps(JsonParser.parseString(
            """[{"id":"pass","type":"move_to","pos":{"x":6,"y":64,"z":0},"allow_clear":true}]"""
        ).asJsonArray).single()
        val cell = BlockPosDto(2, 64, 0)
        for (kind in listOf(Change.CLEAR, Change.DOOR)) {
            for (status in listOf(Status.OK, Status.UNKNOWN_EFFECT)) {
                val journal = OperationJournal()
                val executor = ActionExecutor(AccessPolicy(), journal)
                val traversal = TraversalActions(executor, false)
                executor.startStep("passage", step, 1L)
                val result = ActionResult(status, "no verified change", null, null)
                traversal.recordTraversalOutcome(kind, cell, result, 2L)
                traversal.recordTraversalOutcome(kind, cell, result, 3L)
                val op = journal.buildJobReceipt("passage").operations().single()
                assertEquals(if (status == Status.OK) EffectsState.NONE else EffectsState.UNKNOWN, op.effects())
                assertEquals(if (kind == Change.CLEAR && status == Status.UNKNOWN_EFFECT) 1 else 0,
                    journal.getBreakBudgetUsed("passage"))
                if (kind == Change.CLEAR) {
                    assertEquals(PathFollower.ClearOutcomeKind.BLOCKED,
                        PathFollower.interpretClearActionResult(result, false))
                }
            }
        }
    }
}
