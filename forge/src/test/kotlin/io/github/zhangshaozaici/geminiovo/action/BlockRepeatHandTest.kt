package io.github.zhangshaozaici.geminiovo.action

import io.github.zhangshaozaici.geminiovo.action.BlockRepeat.HandAction.*
import io.github.zhangshaozaici.geminiovo.evidence.PacketEvidenceBus.SlotItemSnapshot
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Test

class BlockRepeatHandTest {
    private val empty = SlotItemSnapshot(-1, "minecraft:air", 0)
    private val pickup = SlotItemSnapshot(-1, "minecraft:stone", 2)
    private val pressed = BlockRepeat(8, 16, "minecraft:overworld", "block", empty)

    @Test fun `only explicit empty hand can recover after a pickup and it must clear before clicking`() {
        assertEquals(STOP, BlockRepeat.checkHand(pressed, pickup, false, null))
        assertEquals(CLEAR_MAIN_HAND, BlockRepeat.checkHand(pressed, pickup, true, null))
        assertEquals(READY, BlockRepeat.checkHand(pressed, empty, true, null))
        assertEquals(CLEAR_MAIN_HAND, BlockRepeat.checkHand(null, pickup, true, null))
        assertEquals(STOP, BlockRepeat.checkHand(null, pickup, true, "minecraft:stone"))
    }

    @Test fun `held item requirement applies to the first click and repeat still guards stack changes`() {
        val after = BlockRepeat(8, 16, "minecraft:overworld", "block", pickup)
        assertEquals(STOP, BlockRepeat.checkHand(null, empty, false, "minecraft:stone"))
        assertEquals(STOP, BlockRepeat.checkHand(null, pickup, false, "minecraft:stick"))
        assertEquals(READY, BlockRepeat.checkHand(null, pickup, false, "minecraft:stone"))
        assertEquals(READY, BlockRepeat.checkHand(after, pickup, false, "minecraft:stone"))
        val more = SlotItemSnapshot(-1, "minecraft:stone", 3)
        assertEquals(STOP, BlockRepeat.checkHand(after, more, false, "minecraft:stone"))
        assertEquals(STOP, BlockRepeat.checkHand(after, empty, false, null))
    }
}
