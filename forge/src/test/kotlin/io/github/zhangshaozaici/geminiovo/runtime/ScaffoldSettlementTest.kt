package io.github.zhangshaozaici.geminiovo.runtime

import com.google.gson.JsonParser
import io.github.zhangshaozaici.geminiovo.action.ActionExecutor
import io.github.zhangshaozaici.geminiovo.action.TraversalActions
import io.github.zhangshaozaici.geminiovo.evidence.OperationJournal
import io.github.zhangshaozaici.geminiovo.interaction.WorldInteractions.ActionResult
import io.github.zhangshaozaici.geminiovo.interaction.WorldInteractions.Status
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.EffectsState
import io.github.zhangshaozaici.geminiovo.navigation.PathFollower.Change
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Test

class ScaffoldSettlementTest {
    @Test
    fun `an unconfirmed support cannot count as solid ground or be reissued by the same step`() {
        val step = ServerRuntime.parseSteps(JsonParser.parseString(
            """[{"id":"up","type":"move_to","pos":{"x":0,"y":65,"z":0},"allow_place":true}]"""
        ).asJsonArray).single()
        val pos = BlockPosDto(0, 64, 0)
        for (status in listOf(Status.UNKNOWN_EFFECT, Status.OK)) {
            val journal = OperationJournal()
            val executor = ActionExecutor(AccessPolicy(), journal)
            val traversal = TraversalActions(executor, false)
            executor.startStep("climb", step, 10L)
            val result = ActionResult(status, "no observed support", "minecraft:air", "minecraft:dirt")
            traversal.recordTraversalOutcome(Change.SCAFFOLD, pos, result, 11L)
            traversal.recordTraversalOutcome(Change.SCAFFOLD, pos, result, 12L)
            val operation = journal.buildJobReceipt("climb").operations().single()
            assertEquals("path_scaffold", operation.kind())
            assertEquals(if (status == Status.OK) EffectsState.NONE else EffectsState.UNKNOWN, operation.effects())
            assertEquals(if (status == Status.OK) 0 else 1, journal.getPlaceBudgetUsed("climb"))
        }
    }
}
