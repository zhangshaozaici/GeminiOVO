package io.github.zhangshaozaici.geminiovo.runtime

import com.google.gson.JsonParser
import io.github.zhangshaozaici.geminiovo.action.ActionExecutor
import io.github.zhangshaozaici.geminiovo.action.WorldActionHandler
import io.github.zhangshaozaici.geminiovo.evidence.OperationJournal
import io.github.zhangshaozaici.geminiovo.interaction.WorldInteractions
import io.github.zhangshaozaici.geminiovo.model.BlockChange
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Test

class UseBlockHistoryTest {
    @Test
    fun `a confirmed use block placement follows the affected neighbor not the clicked support`() {
        val journal = OperationJournal()
        val executor = ActionExecutor(AccessPolicy(), journal)
        val observed = mutableListOf<OperationJournal.BlockWrite>()
        journal.setBlockListener { observed.add(it) }
        val step = ServerRuntime.parseSteps(JsonParser.parseString(
            """[{"id":"click","type":"use_block","pos":{"x":-1,"y":64,"z":4},"face":"up"}]"""
        ).asJsonArray).single()
        executor.startStep("use", step, 10)
        val actual = BlockPosDto(-1, 65, 4)
        val change = BlockChange("minecraft:overworld", actual,
            BlockChange.State("minecraft:air", emptyMap()),
            BlockChange.State("minecraft:oak_log", mapOf("axis" to "y")))
        WorldActionHandler.settleUseBlockResult(executor, null, WorldInteractions.ActionResult(
            WorldInteractions.Status.COMPLETED_ACTION, "", "minecraft:stone", null, true, change), 13)
        assertEquals(listOf(actual), observed.map { it.change().pos() })
        assertEquals(journal.buildJobReceipt("use").operations().single().opId(), observed.single().opId())
    }
}
