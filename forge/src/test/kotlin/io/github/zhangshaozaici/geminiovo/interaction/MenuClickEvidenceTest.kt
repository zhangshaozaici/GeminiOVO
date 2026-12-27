package io.github.zhangshaozaici.geminiovo.interaction

import io.github.zhangshaozaici.geminiovo.evidence.PacketEvidenceBus.SlotItemSnapshot
import io.github.zhangshaozaici.geminiovo.interaction.MenuTransfers.Cell
import io.github.zhangshaozaici.geminiovo.interaction.MenuTransfers.MenuSnapshot
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class MenuClickEvidenceTest {
    @Test
    fun `cursor gains can confirm a pickup only at the same physical slot and owner`() {
        val iron = "minecraft:iron_ingot"
        val chest = Any()
        fun view(count: Int, index: Int, player: Boolean) = MenuSnapshot(
            4, 1, mapOf(0 to SlotItemSnapshot(0, iron, count)), mapOf(0 to player),
            iron, 3 - count, null, 42, 25L, emptyMap(), mapOf(0 to Cell(chest, index))
        )
        val before = view(3, 0, false)
        assertTrue(MenuTransfers.diffClick(before, view(1, 0, false), false).isVerifiedChange)
        for (after in listOf(view(1, 1, false), view(1, 0, true))) {
            val result = MenuTransfers.diffClick(before, after, false)
            assertFalse(result.isVerifiedChange)
            assertFalse(result.reconciled())
        }
    }
}
