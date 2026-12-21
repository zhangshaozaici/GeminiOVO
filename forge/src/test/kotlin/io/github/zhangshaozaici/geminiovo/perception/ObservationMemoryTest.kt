package io.github.zhangshaozaici.geminiovo.perception

import com.google.common.collect.ImmutableMap
import io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer
import io.github.zhangshaozaici.geminiovo.evidence.PacketEvidenceBus
import io.github.zhangshaozaici.geminiovo.interaction.MenuSession
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto
import io.github.zhangshaozaici.geminiovo.model.ItemView
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy
import io.github.zhangshaozaici.geminiovo.protection.OwnerRegistry
import io.github.zhangshaozaici.geminiovo.storage.CompanionStore
import io.github.zhangshaozaici.geminiovo.storage.HomePaths
import net.minecraft.SharedConstants
import net.minecraft.core.BlockPos
import net.minecraft.core.Direction
import net.minecraft.core.NonNullList
import net.minecraft.nbt.NbtIo
import net.minecraft.network.protocol.game.ClientboundContainerClosePacket
import net.minecraft.network.protocol.game.ClientboundContainerSetDataPacket
import net.minecraft.network.protocol.game.ClientboundOpenScreenPacket
import net.minecraft.resources.ResourceKey
import net.minecraft.resources.ResourceLocation
import net.minecraft.server.level.ServerChunkCache
import net.minecraft.server.level.ServerLevel
import net.minecraft.world.Container
import net.minecraft.world.SimpleContainer
import net.minecraft.world.entity.Entity
import net.minecraft.world.entity.player.Inventory
import net.minecraft.world.entity.player.Player
import net.minecraft.world.inventory.AbstractContainerMenu
import net.minecraft.world.inventory.FurnaceMenu
import net.minecraft.world.inventory.InventoryMenu
import net.minecraft.world.inventory.Slot
import net.minecraft.world.item.ItemStack
import net.minecraft.world.item.Items
import net.minecraft.world.level.Level
import net.minecraft.world.level.block.ChestBlock
import net.minecraft.world.level.block.state.BlockState
import net.minecraft.world.level.block.state.properties.ChestType
import net.minecraft.world.level.block.state.properties.Property
import net.minecraft.world.level.chunk.ChunkAccess
import net.minecraft.world.level.chunk.ChunkStatus
import net.minecraft.world.level.chunk.LevelChunk
import net.minecraftforge.items.IItemHandler
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.BeforeAll
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import sun.misc.Unsafe
import java.nio.file.Path

class ObservationMemoryTest {

    companion object {
        @JvmStatic
        @BeforeAll
        fun initMinecraftVersion() {
            SharedConstants.tryDetectVersion()
            // Forge NetworkHooks.init() fails outside ModLauncher; mark vanilla registries bootstrapped directly.
            val f = net.minecraft.server.Bootstrap::class.java.getDeclaredField("isBootstrapped").apply { isAccessible = true }
            f.setBoolean(null, true)
            net.minecraft.core.registries.BuiltInRegistries.REGISTRY.keySet()
        }

        private fun <T> unused(): T = throw AssertionError("Stub constructor must not run")
    }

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

    private open class StubChunkCache : ServerChunkCache(
        unused(), unused(), unused(), unused(), unused(), unused(), 0, 0, false, unused(), unused(), unused()
    ) {
        var loadedChunks: MutableSet<Long> = mutableSetOf()
        var chunkLoadCalls = 0
        var dummyChunk: LevelChunk? = null

        private fun key(cx: Int, cz: Int): Long = (cx.toLong() shl 32) or (cz.toLong() and 0xffffffffL)

        override fun hasChunk(cx: Int, cz: Int): Boolean = loadedChunks.contains(key(cx, cz))

        override fun getChunkNow(cx: Int, cz: Int): LevelChunk? =
            if (loadedChunks.contains(key(cx, cz))) dummyChunk else null

        override fun getChunk(cx: Int, cz: Int, status: ChunkStatus, load: Boolean): ChunkAccess? {
            if (load) {
                chunkLoadCalls++
                throw AssertionError("Observation MUST NEVER load unloaded chunk ($cx, $cz)")
            }
            return getChunkNow(cx, cz)
        }
    }

    private open class StubServerLevel : ServerLevel(
        unused(), unused(), unused(), unused(), unused(), unused(), unused(), false, 0L, emptyList(), false, null
    ) {
        var dimKey: ResourceKey<Level> = Level.OVERWORLD
        var chunkCache: StubChunkCache? = null
        var states: MutableMap<BlockPos, BlockState> = mutableMapOf()

        override fun dimension(): ResourceKey<Level> = dimKey
        override fun getChunkSource(): ServerChunkCache = chunkCache!!
        override fun hasChunkAt(pos: BlockPos): Boolean = chunkCache!!.hasChunk(pos.x shr 4, pos.z shr 4)
        override fun getBlockState(pos: BlockPos): BlockState = states[pos]!!
    }

    private class DummyOpenMenu(containerId: Int, container: Container, playerInv: Container) : AbstractContainerMenu(null, containerId) {
        init {
            slots.add(Slot(container, 0, 0, 0))
            slots.add(Slot(playerInv, 0, 0, 18))
        }
        override fun quickMoveStack(player: Player, index: Int): ItemStack = ItemStack.EMPTY
        override fun stillValid(player: Player): Boolean = true
    }

    private fun allocateUnsafe(): Unsafe {
        val f = Unsafe::class.java.getDeclaredField("theUnsafe").apply { isAccessible = true }
        return f.get(null) as Unsafe
    }

    private fun setField(target: Any, ownerClass: Class<*>, name: String, value: Any?) {
        val f = ownerClass.getDeclaredField(name).apply { isAccessible = true }
        f.set(target, value)
    }

    private fun createStubLevel(dim: ResourceKey<Level>, loadedChunks: Set<Pair<Int, Int>>, blockStates: Map<BlockPos, BlockState>): Pair<StubServerLevel, StubChunkCache> {
        val unsafe = allocateUnsafe()
        val cache = unsafe.allocateInstance(StubChunkCache::class.java) as StubChunkCache
        cache.loadedChunks = loadedChunks.map { (it.first.toLong() shl 32) or (it.second.toLong() and 0xffffffffL) }.toMutableSet()
        cache.chunkLoadCalls = 0
        cache.dummyChunk = unsafe.allocateInstance(LevelChunk::class.java) as LevelChunk

        val level = unsafe.allocateInstance(StubServerLevel::class.java) as StubServerLevel
        level.dimKey = dim
        level.chunkCache = cache
        level.states = blockStates.toMutableMap()
        return level to cache
    }

    private fun createDoubleChestState(chestType: ChestType): BlockState {
        val unsafe = allocateUnsafe()
        val chestBlock = unsafe.allocateInstance(ChestBlock::class.java) as ChestBlock
        val map = ImmutableMap.of<Property<*>, Comparable<*>>(
            ChestBlock.FACING, Direction.NORTH,
            ChestBlock.TYPE, chestType
        )
        val state = unsafe.allocateInstance(BlockState::class.java) as BlockState
        val stateHolderCls = net.minecraft.world.level.block.state.StateHolder::class.java
        setField(state, stateHolderCls, "owner", chestBlock)
        setField(state, stateHolderCls, "values", map)
        return state
    }

    private fun createStubCompanion(level: ServerLevel, openContainerId: Int): Pair<CompanionPlayer, Inventory> {
        val unsafe = allocateUnsafe()
        val companion = unsafe.allocateInstance(CompanionPlayer::class.java) as CompanionPlayer
        val inv = Inventory(companion)
        val invMenu = unsafe.allocateInstance(InventoryMenu::class.java) as InventoryMenu
        val openMenu = DummyOpenMenu(openContainerId, ReadOnlyContainer(27, 64), inv)
        setField(companion, Entity::class.java, "level", level)
        setField(companion, Entity::class.java, "blockPosition", BlockPos(10, 64, 10))
        setField(companion, Entity::class.java, "removalReason", null)
        setField(companion, Player::class.java, "inventory", inv)
        setField(companion, Player::class.java, "inventoryMenu", invMenu)
        companion.containerMenu = openMenu
        return companion to inv
    }

    private fun openMenuEvidence(bus: PacketEvidenceBus, containerId: Int) {
        val unsafe = allocateUnsafe()
        val openPkt = unsafe.allocateInstance(ClientboundOpenScreenPacket::class.java) as ClientboundOpenScreenPacket
        setField(openPkt, ClientboundOpenScreenPacket::class.java, "containerId", containerId)
        bus.onServerPacketToCompanion(openPkt)
        bus.onServerPacketToCompanion(ClientboundContainerSetDataPacket(containerId, 0, 120))
        bus.onServerPacketToCompanion(ClientboundContainerSetDataPacket(containerId, 1, 200))
    }

    @Test
    fun `a close packet revokes both the live menu and its earlier authorization snapshot`(@TempDir dir: Path) {
        val pos = BlockPosDto(10, 64, 10)
        val (level, _) = createStubLevel(Level.OVERWORLD, setOf(0 to 0),
            mapOf(pos.toBlockPos() to createDoubleChestState(ChestType.SINGLE)))
        val (companion, _) = createStubCompanion(level, 7)
        val policy = AccessPolicy()
        val obs = WorldObservation(policy, OwnerRegistry(HomePaths(dir)), ObservationStore())
        val session = MenuSession()
        val bus = PacketEvidenceBus(false)
        openMenuEvidence(bus, 7)
        val gen = bus.currentMenuGeneration
        fun sync() = session.sync(companion, level, pos, "minecraft:overworld", listOf(pos), gen, bus)
        val snapshot = sync()
        assertTrue(snapshot.isExternalContainer())
        bus.onServerPacketToCompanion(ClientboundContainerClosePacket(6))
        assertTrue(MenuSession.isExternalAccessAuthorized(snapshot, policy, level, pos, gen, bus))
        bus.onServerPacketToCompanion(ClientboundContainerClosePacket(7))
        assertFalse(MenuSession.isExternalAccessAuthorized(snapshot, policy, level, pos, gen, bus))
        assertTrue(sync().isTransitionalUnknown())
        assertTrue(obs.observeMenu(companion, level, pos, "minecraft:overworld", gen, bus).slots().isEmpty())
        assertTrue(obs.observeSchematic(level, companion, pos, "minecraft:overworld", gen, bus, 2, false, true).menuMaskedPrivate())
        openMenuEvidence(bus, 8)
        assertTrue(obs.observeMenu(companion, pos, bus).slots().isEmpty(), "Wrong container id")
        openMenuEvidence(bus, 7)
        assertTrue(sync().isTransitionalUnknown(), "An old generation must stay invalid after id reuse")
        assertEquals(2, obs.observeMenu(companion, level, pos, "minecraft:overworld", bus.currentMenuGeneration, bus).slots().size)
    }

    @Test
    fun `unavailable inventory view never exposes a private external cursor`(@TempDir dir: Path) {
        val pos = BlockPosDto(10, 64, 10)
        val (level, _) = createStubLevel(Level.OVERWORLD, setOf(0 to 0),
            mapOf(pos.toBlockPos() to createDoubleChestState(ChestType.SINGLE)))
        val (companion, _) = createStubCompanion(level, 7)
        val policy = AccessPolicy()
        val obs = WorldObservation(policy, OwnerRegistry(HomePaths(dir)), ObservationStore())
        val session = MenuSession()
        val bus = PacketEvidenceBus(false)
        openMenuEvidence(bus, 7)
        setField(companion.containerMenu, AbstractContainerMenu::class.java, "carried", ItemStack(Items.DIAMOND, 3))
        policy.setPrivateChest("minecraft:overworld", pos)
        assertNull(obs.observeMenu(companion, pos, bus).carried())
        val hidden = obs.observeSelfInventoryMenu(companion, bus, session)
        assertFalse(hidden.available())
        assertNull(hidden.carried())
        assertNull(obs.observeSelfInventoryMenu(companion, level, pos, "minecraft:overworld",
            listOf(pos), bus.currentMenuGeneration, bus, session).carried())
    }

    @Test
    fun `post-open menu revocation masks menu and schematic across double-chest partner, cross-dim, unknown origin, and unloaded chunk`(@TempDir dir: Path) {
        val policy = AccessPolicy()
        val store = ObservationStore()
        val memory = EnvironmentMemory(policy)
        val obs = WorldObservation(policy, OwnerRegistry(HomePaths(dir)), store, memory)

        val leftPos = BlockPosDto(10, 64, 10)
        val rightPos = BlockPosDto(11, 64, 10)
        val leftState = createDoubleChestState(ChestType.LEFT)
        val rightState = createDoubleChestState(ChestType.RIGHT)
        val (overworld, owCache) = createStubLevel(
            Level.OVERWORLD,
            setOf((10 shr 4) to (10 shr 4)),
            mapOf(leftPos.toBlockPos() to leftState, rightPos.toBlockPos() to rightState)
        )
        val (nether, _) = createStubLevel(
            Level.NETHER,
            setOf((10 shr 4) to (10 shr 4)),
            emptyMap()
        )
        val (companion, _) = createStubCompanion(overworld, 7)
        val bus = PacketEvidenceBus(false)
        openMenuEvidence(bus, 7)

        // Baseline: public double chest menu is readable while authorized.
        val allowedMenu = obs.observeMenu(companion, leftPos, bus)
        assertTrue(allowedMenu.menuOpen())
        assertEquals(2, allowedMenu.slots().size)
        assertEquals(mapOf(0 to 120, 1 to 200), allowedMenu.dataSlots())
        assertEquals("known", allowedMenu.progressKnown())

        // Revoke by marking the RIGHT partner half private in overworld.
        val menuSession = MenuSession()
        val authSnap = menuSession.sync(companion, overworld, leftPos, "minecraft:overworld", listOf(leftPos, rightPos), bus.currentMenuGeneration, bus)
        assertTrue(MenuSession.isExternalAccessAuthorized(authSnap, policy, overworld, leftPos, bus.currentMenuGeneration, bus))
        policy.setPrivateChest("minecraft:overworld", rightPos)
        assertFalse(MenuSession.isExternalAccessAuthorized(authSnap, policy, overworld, leftPos, bus.currentMenuGeneration, bus))

        val revokedMenu = obs.observeMenu(companion, leftPos, bus)
        assertTrue(revokedMenu.menuOpen())
        assertNull(revokedMenu.openPos())
        assertNull(revokedMenu.carried())
        assertTrue(revokedMenu.slots().isEmpty(), "Revoked double-chest menu must mask slots")
        assertTrue(revokedMenu.dataSlots().isEmpty(), "Revoked double-chest menu must mask dataSlots")
        assertEquals("unknown", revokedMenu.progressKnown(), "Revoked double-chest menu must report progressKnown=unknown")

        // Cross-dimension schematic query MUST authorize against companion.serverLevel() (overworld), NOT query nether.
        val crossDimSchem = obs.observeSchematic(nether, companion, leftPos, bus, 2, false, true)
        assertTrue(crossDimSchem.menuOpen())
        assertTrue(crossDimSchem.menuMaskedPrivate(), "Cross-dim schematic query must not bypass overworld privacy")
        assertTrue(crossDimSchem.menuSlots().isEmpty())
        assertEquals("PRIVATE", crossDimSchem.menuAscii())

        // Remove protection -> access restored.
        policy.removePrivateChest(overworld, rightPos)
        val restoredMenu = obs.observeMenu(companion, leftPos, bus)
        assertEquals(2, restoredMenu.slots().size)
        assertEquals("known", restoredMenu.progressKnown())

        // Zone protection covering partner half -> masked.
        policy.setZone("vault", "minecraft:overworld", BlockPosDto(11, 63, 9), BlockPosDto(12, 66, 12))
        val zoneRevoked = obs.observeMenu(companion, leftPos, bus)
        assertTrue(zoneRevoked.slots().isEmpty())
        assertEquals("unknown", zoneRevoked.progressKnown())
        policy.removeZone("vault")

        // Unknown origin (openPos == null while non-inventory menu open) -> masked.
        val unknownOriginMenu = obs.observeMenu(companion, null, bus)
        assertTrue(unknownOriginMenu.menuOpen())
        assertTrue(unknownOriginMenu.slots().isEmpty())
        assertEquals("unknown", unknownOriginMenu.progressKnown())
        val unknownOriginSchem = obs.observeSchematic(overworld, companion, null, bus, 2, false, true)
        assertTrue(unknownOriginSchem.menuMaskedPrivate())
        assertEquals("PRIVATE", unknownOriginSchem.menuAscii())

        // Unloaded chunk -> masked and MUST NOT load chunk.
        owCache.loadedChunks.clear()
        val unloadedMenu = obs.observeMenu(companion, leftPos, bus)
        assertTrue(unloadedMenu.slots().isEmpty())
        assertEquals("unknown", unloadedMenu.progressKnown())
        val unloadedSchem = obs.observeSchematic(overworld, companion, leftPos, bus, 2, false, true)
        assertTrue(unloadedSchem.menuMaskedPrivate())
        assertEquals(0, owCache.chunkLoadCalls)

        // Direct shared helper + explicit openDim & expectedMenuGen checks after chunk reloads.
        owCache.loadedChunks.add(((10 shr 4).toLong() shl 32) or ((10 shr 4).toLong() and 0xffffffffL))
        val currentGen = bus.currentMenuGeneration
        assertTrue(MenuSession.canInspectExternalMenu(companion.containerMenu, policy, overworld, leftPos, "minecraft:overworld", currentGen, bus))
        assertFalse(MenuSession.canInspectExternalMenu(companion.containerMenu, policy, overworld, leftPos, "minecraft:the_nether", currentGen, bus))
        assertFalse(MenuSession.canInspectExternalMenu(companion.containerMenu, policy, overworld, leftPos, "minecraft:overworld", currentGen + 1L, bus))

        val wrongDimMenu = obs.observeMenu(companion, overworld, leftPos, "minecraft:the_nether", currentGen, bus)
        assertTrue(wrongDimMenu.slots().isEmpty())
        assertEquals("unknown", wrongDimMenu.progressKnown())

        val staleGenMenu = obs.observeMenu(companion, overworld, leftPos, "minecraft:overworld", currentGen + 1L, bus)
        assertTrue(staleGenMenu.slots().isEmpty())
        assertEquals("unknown", staleGenMenu.progressKnown())

        val staleGenSchem = obs.observeSchematic(overworld, companion, leftPos, "minecraft:overworld", currentGen + 1L, bus, 2, false, true)
        assertTrue(staleGenSchem.menuMaskedPrivate())
        assertEquals("PRIVATE", staleGenSchem.menuAscii())

        val wrongDimSchem = obs.observeSchematic(overworld, companion, leftPos, "minecraft:the_nether", currentGen, bus, 2, false, true)
        assertTrue(wrongDimSchem.menuMaskedPrivate())
        assertEquals("PRIVATE", wrongDimSchem.menuAscii())

        val matchingGenMenu = obs.observeMenu(companion, overworld, leftPos, "minecraft:overworld", currentGen, bus)
        assertEquals(2, matchingGenMenu.slots().size)
        assertEquals("known", matchingGenMenu.progressKnown())
    }

    private fun initFullInventoryMenu(inv: Inventory): InventoryMenu {
        val unsafe = allocateUnsafe()
        val invMenu = unsafe.allocateInstance(InventoryMenu::class.java) as InventoryMenu
        setField(invMenu, AbstractContainerMenu::class.java, "slots", NonNullList.create<Slot>())
        setField(invMenu, AbstractContainerMenu::class.java, "lastSlots", NonNullList.create<ItemStack>())
        setField(invMenu, AbstractContainerMenu::class.java, "remoteSlots", NonNullList.create<ItemStack>())
        setField(invMenu, AbstractContainerMenu::class.java, "carried", ItemStack.EMPTY)
        setField(invMenu, AbstractContainerMenu::class.java, "remoteCarried", ItemStack.EMPTY)
        setField(invMenu, AbstractContainerMenu::class.java, "containerId", 0)
        val craftDummy = SimpleContainer(5)
        for (i in 0 until 5) invMenu.slots.add(Slot(craftDummy, i, 0, 0))
        val armorDummy = SimpleContainer(4)
        for (i in 0 until 4) invMenu.slots.add(Slot(armorDummy, i, 0, 0))
        for (i in 9 until 36) invMenu.slots.add(Slot(inv, i, 0, 0)) // menu 9..35 -> inv 9..35
        for (i in 0 until 9) invMenu.slots.add(Slot(inv, i, 0, 0))   // menu 36..44 -> inv 0..8
        invMenu.slots.add(Slot(inv, 40, 0, 0))                        // menu 45 -> offhand
        return invMenu
    }

    @Test
    fun `observeSelfInventoryMenu separates self menu slot indices and invalidates view on change, reopen, and reconnect`(@TempDir dir: Path) {
        val policy = AccessPolicy()
        val obs = WorldObservation(policy, OwnerRegistry(HomePaths(dir)), ObservationStore())
        val (overworld, _) = createStubLevel(Level.OVERWORLD, setOf(0 to 0), emptyMap())
        val (companion, inv) = createStubCompanion(overworld, 7)
        val invMenu = initFullInventoryMenu(inv)
        setField(companion, Player::class.java, "inventoryMenu", invMenu)
        setField(companion, Entity::class.java, "uuid", java.util.UUID.fromString("11111111-1111-4111-8111-111111111111"))
        val bus = PacketEvidenceBus(false)
        val session = MenuSession()

        inv.setItem(0, ItemStack(Items.OAK_LOG, 3))    // menu slot 36, hotbar button 0
        inv.setItem(9, ItemStack(Items.IRON_INGOT, 5)) // menu slot 9, main
        companion.containerMenu = invMenu

        // observe(menu) MUST keep menuOpen=false when no external container is open.
        val menuObs = obs.observeMenu(companion, overworld, null, null, 0L, bus)
        assertFalse(menuObs.menuOpen())
        assertEquals(0, menuObs.containerId())
        assertEquals(0L, menuObs.menuGeneration())
        assertTrue(menuObs.slots().isEmpty())

        val view1 = obs.observeSelfInventoryMenu(companion, bus, session)
        assertTrue(view1.available())
        assertEquals("self", view1.menuOrigin())
        assertEquals(0, view1.containerId())
        assertEquals(0L, view1.menuGeneration())
        assertTrue(view1.carriedEmpty())
        assertNotNull(view1.selfViewId())
        assertEquals(27, view1.mainSlots().size)
        assertEquals(9, view1.hotbarSlots().size)
        assertEquals(9, view1.mainSlots().first().menuSlotIndex())
        assertEquals(35, view1.mainSlots().last().menuSlotIndex())
        assertEquals(36, view1.hotbarSlots().first().menuSlotIndex())
        assertEquals(0, view1.hotbarSlots().first().hotbarButton())
        assertEquals(44, view1.hotbarSlots().last().menuSlotIndex())
        assertEquals(8, view1.hotbarSlots().last().hotbarButton())
        assertEquals(9, view1.mainSlots().first().item()!!.slot())
        assertEquals("minecraft:iron_ingot", view1.mainSlots().first().item()!!.itemId())
        assertEquals(36, view1.hotbarSlots().first().item()!!.slot())
        assertEquals("minecraft:oak_log", view1.hotbarSlots().first().item()!!.itemId())

        // Stable read with zero changes keeps same selfViewId.
        val view1Repeat = obs.observeSelfInventoryMenu(companion, bus, session)
        assertEquals(view1.selfViewId(), view1Repeat.selfViewId())

        // Inventory mutation invalidates old selfViewId.
        inv.setItem(9, ItemStack(Items.IRON_INGOT, 4))
        val view2 = obs.observeSelfInventoryMenu(companion, bus, session)
        assertTrue(view2.available())
        assertTrue(view2.selfViewId() != view1.selfViewId())
        assertTrue(view2.inventoryRevision() > view1.inventoryRevision())

        // Cursor non-empty invalidates view and marks swapAllowed=false.
        setField(invMenu, AbstractContainerMenu::class.java, "carried", ItemStack(Items.DIRT, 1))
        val viewCarried = obs.observeSelfInventoryMenu(companion, bus, session)
        assertFalse(viewCarried.carriedEmpty())
        assertTrue(viewCarried.selfViewId() != view2.selfViewId())
        assertTrue(viewCarried.mainSlots().all { !it.swapAllowed() })
        assertTrue(viewCarried.hotbarSlots().all { !it.swapAllowed() })
        setField(invMenu, AbstractContainerMenu::class.java, "carried", ItemStack.EMPTY)
        val viewAfterClear = obs.observeSelfInventoryMenu(companion, bus, session)

        // Opening an external container hides self view without clobbering external MenuSession state.
        val chestPos = BlockPosDto(4, 64, 4)
        openMenuEvidence(bus, 7)
        val extGen = bus.currentMenuGeneration
        val extMenu = DummyOpenMenu(7, ReadOnlyContainer(27, 64), inv)
        companion.containerMenu = extMenu
        session.onExternalMenuOpened(chestPos, "minecraft:overworld", listOf(chestPos), extGen)
        val extSnap = session.sync(companion, overworld, chestPos, "minecraft:overworld", listOf(chestPos), extGen, bus)
        assertTrue(extSnap.isExternalContainer())
        val whileOpen = obs.observeSelfInventoryMenu(companion, bus, session)
        assertFalse(whileOpen.available())
        assertEquals("external", whileOpen.menuOrigin())
        assertNull(whileOpen.selfViewId())
        assertTrue(session.currentSnapshot().isExternalContainer())

        // Closing external container and returning to self mints a NEW selfViewId (openCloseSeq bumped).
        companion.containerMenu = invMenu
        val afterClose = obs.observeSelfInventoryMenu(companion, bus, session)
        assertTrue(afterClose.available())
        assertTrue(afterClose.openCloseSeq() > viewAfterClear.openCloseSeq())
        assertTrue(afterClose.selfViewId() != viewAfterClear.selfViewId())

        // Replaced external menu object under same gen & containerId enters TRANSITIONAL_UNKNOWN.
        val extMenu2 = DummyOpenMenu(7, ReadOnlyContainer(27, 64), inv)
        companion.containerMenu = extMenu
        session.onExternalMenuOpened(chestPos, "minecraft:overworld", listOf(chestPos), extGen)
        assertTrue(session.sync(companion, overworld, chestPos, "minecraft:overworld", listOf(chestPos), extGen, bus).isExternalContainer())
        companion.containerMenu = extMenu2
        val replaced = session.sync(companion, overworld, chestPos, "minecraft:overworld", listOf(chestPos), extGen, bus)
        assertTrue(replaced.isTransitionalUnknown())
        assertTrue(session.sync(companion, overworld, chestPos, "minecraft:overworld", listOf(chestPos), extGen, bus)
            .isTransitionalUnknown(), "Repeated inspection must not bind a replacement menu to the old opening")

        // Reconnect (connectionSessionId changed) invalidates previous selfViewId.
        companion.containerMenu = invMenu
        val beforeReconnect = obs.observeSelfInventoryMenu(companion, bus, session)
        setField(bus, PacketEvidenceBus::class.java, "connectionSessionId", "conn-reconnected")
        val afterReconnect = obs.observeSelfInventoryMenu(companion, bus, session)
        assertTrue(afterReconnect.available())
        assertTrue(afterReconnect.selfViewId() != beforeReconnect.selfViewId())

        // inventoryMenu with non-zero containerId enters TRANSITIONAL_UNKNOWN.
        setField(invMenu, AbstractContainerMenu::class.java, "containerId", 5)
        val badCid = obs.observeSelfInventoryMenu(companion, bus, session)
        assertFalse(badCid.available())
        assertEquals("transitional_unknown", badCid.menuOrigin())
        setField(invMenu, AbstractContainerMenu::class.java, "containerId", 0)
    }

    @Test
    fun `external menu observation includes per-click-type confirmReason and scopes mayPlaceCarried to carried stack`(@TempDir dir: Path) {
        val obs = WorldObservation(AccessPolicy(), OwnerRegistry(HomePaths(dir)), ObservationStore())
        val furnacePos = BlockPosDto(2, 64, 2)
        val (overworld, _) = createStubLevel(
            Level.OVERWORLD,
            setOf(0 to 0),
            mapOf(furnacePos.toBlockPos() to createDoubleChestState(ChestType.SINGLE))
        )
        val (companion, inv) = createStubCompanion(overworld, 7)
        val unsafe = allocateUnsafe()
        val furnace = unsafe.allocateInstance(FurnaceMenu::class.java) as FurnaceMenu
        setField(furnace, AbstractContainerMenu::class.java, "slots", NonNullList.create<Slot>())
        setField(furnace, AbstractContainerMenu::class.java, "lastSlots", NonNullList.create<ItemStack>())
        setField(furnace, AbstractContainerMenu::class.java, "remoteSlots", NonNullList.create<ItemStack>())
        setField(furnace, AbstractContainerMenu::class.java, "carried", ItemStack.EMPTY)
        setField(furnace, AbstractContainerMenu::class.java, "remoteCarried", ItemStack.EMPTY)
        setField(furnace, AbstractContainerMenu::class.java, "containerId", 7)
        val fc = SimpleContainer(3)
        furnace.slots.add(Slot(fc, 0, 0, 0))
        furnace.slots.add(Slot(fc, 1, 0, 0))
        furnace.slots.add(object : Slot(fc, 2, 0, 0) {
            override fun mayPlace(stack: ItemStack): Boolean = false
        })
        furnace.slots.add(Slot(inv, 0, 0, 0))
        companion.containerMenu = furnace
        val bus = PacketEvidenceBus(false)
        openMenuEvidence(bus, 7)

        val emptyCursorObs = obs.observeMenu(companion, overworld, furnacePos, "minecraft:overworld", bus.currentMenuGeneration, bus)
        assertTrue(emptyCursorObs.menuOpen())
        val inputSlot = emptyCursorObs.slots()[0]
        val resultSlot = emptyCursorObs.slots()[2]
        val playerSlot = emptyCursorObs.slots()[3]

        assertFalse(inputSlot.mayPlaceCarried(), "Empty cursor must never claim mayPlaceCarried=true")
        assertNotNull(inputSlot.confirmReason())
        assertTrue(inputSlot.confirmReasonByClickType().containsKey("PICKUP"))
        assertTrue(resultSlot.confirmReasonByClickType().containsKey("PICKUP"))
        assertFalse(playerSlot.confirmReasonByClickType().containsKey("PICKUP"))
        assertTrue(playerSlot.confirmReasonByClickType().containsKey("QUICK_MOVE"))
        assertTrue(playerSlot.confirmReasonByClickType().containsKey("SWAP"))

        setField(furnace, AbstractContainerMenu::class.java, "carried", ItemStack(Items.COBBLESTONE, 1))
        val carriedObs = obs.observeMenu(companion, overworld, furnacePos, "minecraft:overworld", bus.currentMenuGeneration, bus)
        assertTrue(carriedObs.slots()[0].mayPlaceCarried())
        assertFalse(carriedObs.slots()[2].mayPlaceCarried())
        assertNotNull(carriedObs.slots()[3].confirmReason())
    }
}
