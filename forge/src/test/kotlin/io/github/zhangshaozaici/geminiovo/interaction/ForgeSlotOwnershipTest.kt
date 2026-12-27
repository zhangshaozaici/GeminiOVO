package io.github.zhangshaozaici.geminiovo.interaction

import io.github.zhangshaozaici.geminiovo.interaction.MenuTransfers.SlotOwner
import net.minecraft.world.Container
import net.minecraft.world.inventory.Slot
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Test
import net.minecraft.world.entity.player.Player
import net.minecraft.world.item.ItemStack

class ForgeSlotOwnershipTest {
    // An offline container supplies only its size. Reading a stack would bootstrap the game.
    private fun inventory() = object : Container {
        override fun getContainerSize() = 2
        override fun getItem(index: Int): ItemStack = error("unreadable")
        override fun isEmpty() = true
        override fun removeItem(index: Int, count: Int): ItemStack = error("read-only")
        override fun removeItemNoUpdate(index: Int): ItemStack = error("read-only")
        override fun setItem(index: Int, stack: ItemStack) = error("read-only")
        override fun setChanged() = error("read-only")
        override fun stillValid(player: Player) = true
        override fun clearContent() = error("read-only")
    }

    @Test
    fun `transparent views identify the backing inventory independently of menu order`() {
        val bag = inventory()
        val outside = inventory()
        val views = listOf(
            Slot(bag, 1, 0, 0),
            object : Slot(outside, 1, 0, 0) {},
            object : Slot(bag, 1, 0, 0) {}
        )
        assertEquals(listOf(SlotOwner.PLAYER, SlotOwner.CONTAINER, SlotOwner.PLAYER),
            views.map { MenuTransfers.ownerOf(it, bag) })
    }

    @Test
    fun `a player view with custom extraction cannot acquire write permission from its reader`() {
        val bag = inventory()
        val redirect = object : Slot(bag, 1, 0, 0) {
            override fun remove(count: Int): ItemStack = error("redirected outside this inventory")
        }
        assertEquals(SlotOwner.PLAYER, MenuTransfers.ownerOf(redirect, bag))
        assertNotNull(MenuTransfers.slotWriteIssue(redirect, bag, 0))
    }
}
