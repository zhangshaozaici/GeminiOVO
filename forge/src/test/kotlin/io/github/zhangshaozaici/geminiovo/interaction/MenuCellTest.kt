package io.github.zhangshaozaici.geminiovo.interaction

import io.github.zhangshaozaici.geminiovo.evidence.PacketEvidenceBus.SlotItemSnapshot
import io.github.zhangshaozaici.geminiovo.interaction.MenuTransfers.Cell
import io.github.zhangshaozaici.geminiovo.interaction.MenuTransfers.MenuSnapshot
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class MenuCellTest {
    private val item = "minecraft:iron_ingot"
    private fun stack(slot: Int, n: Int) = SlotItemSnapshot(slot, if (n == 0) "minecraft:air" else item, n, 0, "")

    @Test
    fun `same window ownership change without an item move cannot settle a transfer`() {
        val stacks = mapOf(0 to stack(0, 33), 1 to stack(1, 0))
        val before = MenuSnapshot(4, 1, stacks, mapOf(0 to false, 1 to true), "minecraft:air", 0)
        val after = MenuSnapshot(4, 1, stacks, mapOf(0 to true, 1 to false), "minecraft:air", 0)
        val diff = MenuTransfers.diffTransfer(before, after, false, item)
        assertEquals(0, diff.netMoved())
        assertFalse(diff.reconciled())
        assertFalse(diff.isVerifiedChange)
    }

    @Test
    fun `two views of each endpoint settle one unit and replacing an equal backing settles none`() {
        val chest = mutableListOf(1)
        val bag = Any()
        fun view(backing: Any, source: Int, target: Int) = MenuSnapshot(
            4, 1, mapOf(0 to stack(0, source), 1 to stack(1, source), 2 to stack(2, target), 3 to stack(3, target)),
            mapOf(0 to false, 1 to false, 2 to true, 3 to true), "minecraft:air", 0, null, 42, 25L, emptyMap(),
            mapOf(0 to Cell(backing, 0), 1 to Cell(backing, 0), 2 to Cell(bag, 8), 3 to Cell(bag, 8))
        )
        val before = view(chest, 2, 63)
        val moved = MenuTransfers.diffTransfer(before, view(chest, 1, 64), false, item)
        assertTrue(moved.reconciled())
        assertEquals(-1, moved.srcDelta())
        assertEquals(1, moved.dstDelta())
        assertEquals(1, moved.netMoved())
        val replaced = MenuTransfers.diffTransfer(before, view(mutableListOf(1), 1, 64), false, item)
        assertEquals(0, replaced.netMoved())
        assertFalse(replaced.reconciled())
    }
}
