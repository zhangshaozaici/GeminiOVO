package io.github.zhangshaozaici.geminiovo.interaction

import io.github.zhangshaozaici.geminiovo.interaction.HarvestLoopPlanner.*
import io.github.zhangshaozaici.geminiovo.runtime.ServerRuntime
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test

class PlayerIntentTest {
    @Test fun `auto equipment prefers a matching mining action but respects a specific tool and reservations`() {
        val special = ToolCandidate(SlotKind.MAIN_HAND, 36, 0, "mod:processor", 20.0, 40, 50, true, false, true, false)
        fun standard(reserved: Boolean) =
            ToolCandidate(SlotKind.HOTBAR, 37, 1, "mod:tool", 3.0, 40, 50, true, reserved, true, true)
        val options = listOf(special, standard(false))
        assertEquals(standard(false), HarvestLoopPlanner.selectBestTool(options, null, false).candidate())
        assertEquals(special, HarvestLoopPlanner.selectBestTool(options, special.itemId(), false).candidate())
        assertEquals(special, HarvestLoopPlanner.selectBestTool(options, null, false, special.itemId()).candidate())
        assertEquals(special, HarvestLoopPlanner.selectBestTool(listOf(special, standard(true)), null, false).candidate())
    }

    @Test fun `explicit correction stops ongoing input without matching quoted or negated text`() {
        for (phrase in listOf("别乱整", "先别做了！", "住手。", "别停，等等，停下")) {
            assertTrue(ServerRuntime.isOwnerStopPhrase(phrase), phrase)
        }
        for (phrase in listOf("别停", "不用停，接着做", "他说“别乱整”", "我没懂这个词的意思")) {
            assertFalse(ServerRuntime.isOwnerStopPhrase(phrase), phrase)
        }
    }
}
