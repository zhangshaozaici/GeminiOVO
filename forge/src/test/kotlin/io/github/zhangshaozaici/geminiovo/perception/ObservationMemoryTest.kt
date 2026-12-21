package io.github.zhangshaozaici.geminiovo.perception

import io.github.zhangshaozaici.geminiovo.evidence.PacketEvidenceBus
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto
import io.github.zhangshaozaici.geminiovo.model.ItemView
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy
import io.github.zhangshaozaici.geminiovo.protection.OwnerRegistry
import io.github.zhangshaozaici.geminiovo.storage.CompanionStore
import io.github.zhangshaozaici.geminiovo.storage.HomePaths
import net.minecraft.core.Direction
import net.minecraft.nbt.NbtIo
import net.minecraft.resources.ResourceLocation
import net.minecraft.world.Container
import net.minecraft.world.entity.player.Player
import net.minecraft.world.item.ItemStack
import net.minecraftforge.items.IItemHandler
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.nio.file.Path

class ObservationMemoryTest {

    private class ReadOnlyItemHandler(
        private val slotLimits: List<Int>
    ) : IItemHandler {
        var getStackCalls = 0
        var getSlotLimitCalls = 0
        override fun getSlots(): Int = slotLimits.size
        override fun getStackInSlot(slot: Int): ItemStack {
            getStackCalls++
            return ItemStack.EMPTY
        }
        override fun getSlotLimit(slot: Int): Int {
            getSlotLimitCalls++
            return slotLimits[slot]
        }
        override fun isItemValid(slot: Int, stack: ItemStack): Boolean = false
        override fun insertItem(slot: Int, stack: ItemStack, simulate: Boolean): ItemStack {
            throw AssertionError("Read-only observation MUST NEVER call insertItem")
        }
        override fun extractItem(slot: Int, amount: Int, simulate: Boolean): ItemStack {
            throw AssertionError("Read-only observation MUST NEVER call extractItem")
        }
    }

    private class ReadOnlyContainer(
        private val size: Int,
        private val maxStack: Int = 64
    ) : Container {
        var getItemCalls = 0
        override fun getContainerSize(): Int = size
        override fun getMaxStackSize(): Int = maxStack
        override fun isEmpty(): Boolean = true
        override fun getItem(slot: Int): ItemStack {
            getItemCalls++
            return ItemStack.EMPTY
        }
        override fun removeItem(slot: Int, amount: Int): ItemStack =
            throw AssertionError("Read-only observation MUST NEVER call removeItem")
        override fun removeItemNoUpdate(slot: Int): ItemStack =
            throw AssertionError("Read-only observation MUST NEVER call removeItemNoUpdate")
        override fun setItem(slot: Int, stack: ItemStack) =
            throw AssertionError("Read-only observation MUST NEVER call setItem")
        override fun setChanged() {}
        override fun stillValid(player: Player): Boolean = true
        override fun clearContent() =
            throw AssertionError("Read-only observation MUST NEVER call clearContent")
    }

    @Test
    fun `observation store isolates dimensions, preserves legacy overworld overloads, and invalidates on policy change`(@TempDir dir: Path) {
        val policy = AccessPolicy()
        val store = ObservationStore()
        val ownerRegistry = OwnerRegistry(HomePaths(dir))
        WorldObservation(policy, ownerRegistry, store)

        val pos = BlockPosDto(4, 64, -2)
        val overworldItem = listOf(ItemView(0, "minecraft:iron_ingot", 12, 64))
        val netherItem = listOf(ItemView(0, "minecraft:quartz", 32, 64))

        store.putAllowedContainer(pos, "minecraft:chest", 10L, overworldItem)
        store.putAllowedContainer("minecraft:the_nether", pos, "minecraft:barrel", 20L, netherItem)

        val owHit = store.getIfFresh(pos)
        val owExplicit = store.getIfFresh("  ", pos)
        val netherHit = store.getIfFresh("minecraft:the_nether", pos)
        assertNotNull(owHit)
        assertEquals(owHit, owExplicit)
        assertEquals("minecraft:overworld", owHit!!.dimensionId())
        assertEquals("minecraft:iron_ingot", owHit.items().single().itemId())
        assertNotNull(netherHit)
        assertEquals("minecraft:the_nether", netherHit!!.dimensionId())
        assertEquals("minecraft:quartz", netherHit.items().single().itemId())

        store.removeContainer("minecraft:the_nether", pos)
        assertNull(store.getIfFresh("minecraft:the_nether", pos))
        assertNotNull(store.getIfFresh("minecraft:overworld", pos))

        val left = BlockPosDto(10, 64, 10)
        val right = BlockPosDto(11, 64, 10)
        store.putAllowedContainer("minecraft:overworld", left, "minecraft:chest", 30L, overworldItem)
        store.putAllowedContainer("minecraft:overworld", right, "minecraft:chest", 30L, overworldItem)
        store.putAllowedContainer("minecraft:the_end", left, "minecraft:shulker_box", 30L, netherItem)
        store.removeContainers("minecraft:overworld", listOf(left, right))
        assertNull(store.getIfFresh("minecraft:overworld", left))
        assertNull(store.getIfFresh("minecraft:overworld", right))
        assertNotNull(store.getIfFresh("minecraft:the_end", left))

        val versionBefore = store.currentVersion()
        policy.setPrivateChest("minecraft:the_nether", BlockPosDto(99, 64, 99))
        assertTrue(store.currentVersion() > versionBefore)
        assertNull(store.getIfFresh("minecraft:overworld", pos))
        assertNull(store.getIfFresh("minecraft:the_end", left))
    }

    @Test
    fun `environment memory enforces clue-only semantics, isolates dimension and owner, and purges protected clusters`(@TempDir dir: Path) {
        val policy = AccessPolicy()
        val memory = EnvironmentMemory(policy)

        val ownerA = "11111111-1111-4111-8111-111111111111"
        val ownerB = "22222222-2222-4222-8222-222222222222"
        val left = BlockPosDto(10, 64, 10)
        val right = BlockPosDto(11, 64, 10)
        val netherPos = BlockPosDto(10, 64, 10)
        val zonePos = BlockPosDto(50, 65, 50)

        assertTrue(memory.recordObservedContainer(
            null, ownerA, left, listOf(left, right), "minecraft:chest",
            listOf(ItemView(0, "minecraft:iron_ingot", 16, 64), ItemView(1, "minecraft:air", 0, 64)),
            100L
        ))
        assertTrue(memory.recordObservedContainer(
            "minecraft:the_nether", ownerA, netherPos, "minecraft:barrel",
            listOf(ItemView(0, "minecraft:quartz", 8, 64)),
            200L
        ))
        assertTrue(memory.recordObservedContainer(
            "minecraft:overworld", ownerB, zonePos, "minecraft:chest",
            listOf(ItemView(0, "minecraft:iron_ingot", 4, 64)),
            150L
        ))

        val res = memory.query(null, ownerA, "minecraft:iron_ingot", 0)
        assertFalse(res.isLiveStock())
        assertEquals(EnvironmentMemory.SOURCE_OBSERVED_CLUE, res.source())
        assertEquals(1, res.entries().size)
        val entry = res.entries().single()
        assertFalse(entry.isLiveStock())
        assertEquals("minecraft:overworld", entry.dimensionId())
        assertEquals(EnvironmentMemory.SOURCE_OBSERVED_CLUE, entry.source())
        assertEquals(1, entry.itemClues().size)
        assertEquals("minecraft:iron_ingot", entry.itemClues().single().itemId())

        // Marking right partner private immediately purges left double-chest clue in overworld only.
        policy.setPrivateChest("minecraft:overworld", right)
        assertNull(memory.queryByPos("minecraft:overworld", ownerA, left))
        assertNotNull(memory.queryByPos("minecraft:the_nether", ownerA, netherPos))
        assertNotNull(memory.queryByPos("minecraft:overworld", ownerB, zonePos))

        // Recording a clue on a protected pos is refused without recreating stale data.
        assertFalse(memory.recordObservedContainer(
            "minecraft:overworld", ownerA, left, listOf(left, right), "minecraft:chest",
            listOf(ItemView(0, "minecraft:diamond", 1, 64)),
            300L
        ))
        assertNull(memory.queryByPos("minecraft:overworld", ownerA, left))

        // Adding a zone in overworld immediately purges zonePos without touching nether.
        policy.setZone("vault", "minecraft:overworld", BlockPosDto(48, 60, 48), BlockPosDto(52, 70, 52))
        assertNull(memory.queryByPos("minecraft:overworld", ownerB, zonePos))
        assertNotNull(memory.queryByPos("minecraft:the_nether", ownerA, netherPos))

        // Export -> CompanionStore v4 NBT -> reload -> restoreRecords purges newly-protected entries.
        val storeFile = dir.resolve("geminiovo_world.dat").toFile()
        val store = CompanionStore()
        store.setEnvironmentMemories(memory.exportRecords())
        store.save(storeFile)
        val loaded = CompanionStore.load(NbtIo.readCompressed(storeFile).getCompound("data"))

        val reloadedPolicy = AccessPolicy()
        reloadedPolicy.setPrivateChest("minecraft:overworld", BlockPosDto(0, 64, 0))
        val reloadedMemory = EnvironmentMemory(reloadedPolicy)
        val extraProtected = CompanionStore.EnvironmentMemoryRecord(
            "minecraft:overworld", ownerA, BlockPosDto(0, 64, 0), "minecraft:chest",
            listOf(CompanionStore.ItemClueRecord("minecraft:emerald", 3, 0)), 50L, "observed_clue"
        )
        reloadedMemory.restoreRecords(loaded.listEnvironmentMemories() + extraProtected)
        assertEquals(1, reloadedMemory.size())
        assertNull(reloadedMemory.queryByPos("minecraft:overworld", ownerA, BlockPosDto(0, 64, 0)))
        val restored = reloadedMemory.queryByPos("minecraft:the_nether", ownerA, netherPos)
        assertNotNull(restored)
        assertFalse(restored!!.isLiveStock())
        assertEquals(listOf(CompanionStore.ItemClueRecord("minecraft:quartz", 8, 0)), restored.itemClues())

        // Ordering & explicit cluster removal.
        assertTrue(reloadedMemory.recordObservedContainer(
            "minecraft:overworld", ownerA, BlockPosDto(1, 64, 1), "minecraft:chest",
            listOf(ItemView(0, "minecraft:gold_ingot", 5, 64)), 400L
        ))
        assertTrue(reloadedMemory.recordObservedContainer(
            "minecraft:overworld", ownerA, BlockPosDto(2, 64, 2), "minecraft:chest",
            listOf(ItemView(0, "minecraft:gold_ingot", 9, 64)), 500L
        ))
        val paged = reloadedMemory.query("minecraft:overworld", ownerA, "minecraft:gold_ingot", 1)
        assertFalse(paged.isLiveStock())
        assertEquals(1, paged.entries().size)
        assertEquals(BlockPosDto(2, 64, 2), paged.entries().single().pos())
        assertEquals(1, reloadedMemory.removeCluster("minecraft:overworld", listOf(BlockPosDto(1, 64, 1))))
        assertNull(reloadedMemory.queryByPos("minecraft:overworld", ownerA, BlockPosDto(1, 64, 1)))
    }

    @Test
    fun `item handler selection tries null side, then directions, falls back to container on 0 slots, and stays read only`() {
        val nullHandler = ReadOnlyItemHandler(listOf(2048))
        val sideHandler = ReadOnlyItemHandler(listOf(64, 128))
        val queriedSides = mutableListOf<Direction?>()
        val untouchedFallback = ReadOnlyContainer(3, 64)

        val nullSelection = WorldObservation.selectStorage(
            { side ->
                queriedSides.add(side)
                if (side == null) nullHandler else sideHandler
            },
            untouchedFallback
        )
        assertEquals("item_handler", nullSelection.capabilitySource())
        assertEquals(nullHandler, nullSelection.handler())
        assertNull(nullSelection.container())
        assertEquals(2048, WorldObservation.maxSlotLimit(nullSelection.handler()!!))
        assertEquals(0, nullHandler.getStackCalls)
        assertEquals(0, untouchedFallback.getItemCalls)
        assertEquals(listOf<Direction?>(null), queriedSides)

        // Null returns 0 slots -> falls back to first positive-slot directional handler.
        val zeroSlotHandler = ReadOnlyItemHandler(emptyList())
        val dirQueried = mutableListOf<Direction?>()
        val dirSelection = WorldObservation.selectStorage(
            { side ->
                dirQueried.add(side)
                when (side) {
                    null -> zeroSlotHandler
                    Direction.NORTH -> sideHandler
                    else -> zeroSlotHandler
                }
            },
            untouchedFallback
        )
        assertEquals("item_handler", dirSelection.capabilitySource())
        assertEquals(sideHandler, dirSelection.handler())
        assertNull(dirSelection.container())
        assertEquals(128, WorldObservation.maxSlotLimit(dirSelection.handler()!!))
        assertEquals(0, untouchedFallback.getItemCalls)
        assertEquals(null, dirQueried.first())
        assertTrue(dirQueried.contains(Direction.NORTH))

        // All sides return 0-slot SidedInvWrapper (ATM9 ironfurnaces:iron_furnace case) -> falls back to Container.
        val fallbackContainer = ReadOnlyContainer(19, 64)
        val fallbackSelection = WorldObservation.selectStorage(
            { zeroSlotHandler },
            fallbackContainer
        )
        assertEquals("container", fallbackSelection.capabilitySource())
        assertNull(fallbackSelection.handler())
        assertEquals(fallbackContainer, fallbackSelection.container())
        assertEquals(64, fallbackSelection.container()!!.maxStackSize)

        // Neither handler nor container -> none.
        val emptySelection = WorldObservation.selectStorage({ null }, null)
        assertEquals("none", emptySelection.capabilitySource())
        assertNull(emptySelection.handler())
        assertNull(emptySelection.container())
    }

    @Test
    fun `menu observation defaults to closed unknown progress and maps data slot presence honestly`(@TempDir dir: Path) {
        val obs = WorldObservation(AccessPolicy(), OwnerRegistry(HomePaths(dir)), ObservationStore())
        val closed = obs.observeMenu(null, BlockPosDto(1, 64, 1), PacketEvidenceBus(false))
        assertFalse(closed.menuOpen())
        assertEquals(0, closed.containerId())
        assertEquals(0L, closed.menuGeneration())
        assertNull(closed.openPos())
        assertNull(closed.carried())
        assertEquals("unknown", closed.progressKnown())
        assertTrue(closed.slots().isEmpty())
        assertTrue(closed.dataSlots().isEmpty())

        assertEquals("unknown", WorldObservation.progressKnownOf(emptyMap()))
        assertEquals("known", WorldObservation.progressKnownOf(mapOf(0 to 120, 1 to 200)))
    }

    @Test
    fun `catalog helpers clamp limits, normalize kinds, filter tags, and paginate deterministically`() {
        assertEquals("items", WorldObservation.normalizeCatalogKind(null))
        assertEquals("items", WorldObservation.normalizeCatalogKind("  "))
        assertEquals("blocks", WorldObservation.normalizeCatalogKind("BLOCKS"))
        assertEquals("recipes", WorldObservation.normalizeCatalogKind("recipes"))
        assertEquals("tags", WorldObservation.normalizeCatalogKind("Tags"))
        assertThrows(IllegalArgumentException::class.java) {
            WorldObservation.normalizeCatalogKind("entities")
        }

        assertEquals(32, WorldObservation.clampCatalogLimit(0))
        assertEquals(32, WorldObservation.clampCatalogLimit(-5))
        assertEquals(1, WorldObservation.clampCatalogLimit(1))
        assertEquals(64, WorldObservation.clampCatalogLimit(200))

        assertTrue(WorldObservation.matchesCatalogFilter("minecraft:iron_ingot", "minecraft", "iron", "minecraft"))
        assertFalse(WorldObservation.matchesCatalogFilter("minecraft:iron_ingot", "minecraft", "iron", "ae2"))
        assertFalse(WorldObservation.matchesCatalogFilter("minecraft:gold_ingot", "minecraft", "iron", ""))

        assertTrue(WorldObservation.matchesTagKey(ResourceLocation.tryParse("forge:ingots/iron")!!, "forge:ingots/iron"))
        assertFalse(WorldObservation.matchesTagKey(ResourceLocation.tryParse("forge:ingots/gold")!!, "forge:ingots/iron"))
        assertTrue(WorldObservation.matchesTagKey(ResourceLocation.tryParse("minecraft:planks")!!, "planks"))

        val all = (0 until 10).toList()
        assertEquals(listOf(2, 3, 4), WorldObservation.slicePage(all, 2, 3))
        assertEquals(listOf(8, 9), WorldObservation.slicePage(all, 8, 5))
        assertEquals(emptyList<Int>(), WorldObservation.slicePage(all, 10, 5))
    }

}
