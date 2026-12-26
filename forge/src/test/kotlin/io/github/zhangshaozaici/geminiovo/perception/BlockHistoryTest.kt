package io.github.zhangshaozaici.geminiovo.perception

import io.github.zhangshaozaici.geminiovo.evidence.OperationJournal
import io.github.zhangshaozaici.geminiovo.model.BlockChange
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.EffectsState
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test
import java.util.UUID

class BlockHistoryTest {
    private val history = BlockHistory()
    private val access = AccessPolicy()
    private val scope = BlockHistory.Scope("a", UUID.randomUUID(), UUID.randomUUID(), "minecraft:overworld")
    private val at = BlockPosDto(-1, 65, 4)
    private val air = BlockChange.State("minecraft:air", emptyMap())
    private val wood = BlockChange.State("minecraft:oak_log", mapOf("axis" to "x"))
    private val change = BlockChange(scope.dimension(), at, air, wood)

    @Test
    fun `only distinct confirmed operations with a real change can be remembered`() {
        val journal = OperationJournal()
        journal.setBlockListener { history.record(scope, it); history.record(scope, it) }
        fun settle(effect: EffectsState, count: Int, observed: BlockChange?) =
            journal.recordBlockOp("build", "target", "place_block", "target",
                effect, count, "unrelated words", 10, observed)
        settle(EffectsState.UNKNOWN, 0, change)
        settle(EffectsState.NONE, 0, null)
        settle(EffectsState.CONFIRMED, 1, null)
        settle(EffectsState.CONFIRMED, 1, BlockChange(scope.dimension(), at, wood, wood))
        val id = settle(EffectsState.CONFIRMED, 1, change)
        val result = history.query(scope, access, at) { BlockHistory.Reading(true, wood) }
        assertEquals(listOf(id), (result["entries"] as List<*>).map { (it as Map<*, *>)["op_id"] })
    }

    @Test
    fun `protected and foreign cells reveal no history or live contents and unloaded air remains unknown`() {
        history.record(scope, OperationJournal.BlockWrite("a", "place", "op-1", "place_block", "target", 4, change))
        val denied = listOf(
            BlockHistory.Scope("b", scope.companion(), scope.owner(), scope.dimension()),
            BlockHistory.Scope("a", UUID.randomUUID(), scope.owner(), scope.dimension()),
            BlockHistory.Scope("a", scope.companion(), UUID.randomUUID(), scope.dimension()),
            BlockHistory.Scope("a", scope.companion(), null, scope.dimension()),
            BlockHistory.Scope("a", scope.companion(), scope.owner(), "minecraft:the_nether")
        )
        for (other in denied) {
            val result = history.query(other, access, at) { error("foreign read") }
            assertTrue((result["entries"] as List<*>).isEmpty())
        }
        val unknown = history.query(scope, access, at) { BlockHistory.Reading(true, null) }
        val row = (unknown["entries"] as List<*>).single() as Map<*, *>
        assertNull(row["current"])
        assertEquals(true, row["stale"])
        assertEquals("unloaded", row["current_status"])
        access.setZone("private", at, at)
        val hidden = history.query(scope, access, at) { error("protected read") }
        assertTrue((hidden["entries"] as List<*>).isEmpty())
        assertEquals(true, hidden["unreadable"])
        val range = BlockHistory.Query(null, 0, 0, null, null, null, 64)
        assertEquals(true, history.query(scope, access, range) { error("protected range read") }["unreadable"])
    }
}
