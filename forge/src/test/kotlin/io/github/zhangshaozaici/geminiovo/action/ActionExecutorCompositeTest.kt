package io.github.zhangshaozaici.geminiovo.action

import com.mojang.authlib.GameProfile
import io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer
import io.github.zhangshaozaici.geminiovo.evidence.OperationJournal
import io.github.zhangshaozaici.geminiovo.evidence.PacketEvidenceBus
import io.github.zhangshaozaici.geminiovo.interaction.HarvestLoopPlanner
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanStepDto
import io.github.zhangshaozaici.geminiovo.planning.ReservationLedger
import io.github.zhangshaozaici.geminiovo.planning.StepExecutionStatus
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy
import net.minecraft.SharedConstants
import net.minecraft.core.BlockPos
import net.minecraft.core.Direction
import net.minecraft.core.NonNullList
import net.minecraft.core.registries.BuiltInRegistries
import net.minecraft.network.protocol.game.ServerboundSetCarriedItemPacket
import net.minecraft.network.syncher.EntityDataAccessor
import net.minecraft.network.syncher.SynchedEntityData
import net.minecraft.resources.ResourceKey
import net.minecraft.server.Bootstrap
import net.minecraft.server.level.ServerChunkCache
import net.minecraft.server.level.ServerLevel
import net.minecraft.server.level.ServerPlayer
import net.minecraft.server.network.ServerGamePacketListenerImpl
import net.minecraft.world.SimpleContainer
import net.minecraft.world.entity.Entity
import net.minecraft.world.entity.LivingEntity
import net.minecraft.world.entity.ai.attributes.AttributeMap
import net.minecraft.world.entity.ai.attributes.AttributeSupplier
import net.minecraft.world.entity.ai.attributes.Attributes
import net.minecraft.world.entity.player.Inventory
import net.minecraft.world.entity.player.Player
import net.minecraft.world.inventory.AbstractContainerMenu
import net.minecraft.world.inventory.ChestMenu
import net.minecraft.world.inventory.ClickType
import net.minecraft.world.inventory.InventoryMenu
import net.minecraft.world.inventory.Slot
import net.minecraft.world.item.ItemStack
import net.minecraft.world.item.Items
import net.minecraft.world.level.ClipContext
import net.minecraft.world.level.Level
import net.minecraft.world.level.block.Blocks
import net.minecraft.world.level.block.state.BlockState
import net.minecraft.world.level.chunk.ChunkAccess
import net.minecraft.world.level.chunk.ChunkStatus
import net.minecraft.world.level.chunk.LevelChunk
import net.minecraft.world.phys.BlockHitResult
import net.minecraft.world.phys.Vec3
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.BeforeAll
import org.junit.jupiter.api.Test
import sun.misc.Unsafe
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

class ActionExecutorCompositeTest {

    companion object {
        @JvmStatic
        @BeforeAll
        fun initBootstrap() {
            SharedConstants.tryDetectVersion()
            val f = Bootstrap::class.java.getDeclaredField("isBootstrapped").apply { isAccessible = true }
            f.setBoolean(null, true)
            BuiltInRegistries.REGISTRY.keySet()
        }

        private val unsafe: Unsafe by lazy {
            val f = Unsafe::class.java.getDeclaredField("theUnsafe").apply { isAccessible = true }
            f.get(null) as Unsafe
        }

        @Suppress("UNCHECKED_CAST")
        private fun <T> unused(): T = null as T

        private fun setField(target: Any, owner: Class<*>, name: String, value: Any?) {
            owner.getDeclaredField(name).apply { isAccessible = true }.set(target, value)
        }

        private fun initMenuLists(menu: AbstractContainerMenu) {
            setField(menu, AbstractContainerMenu::class.java, "slots", NonNullList.create<Slot>())
            setField(menu, AbstractContainerMenu::class.java, "lastSlots", NonNullList.create<ItemStack>())
            setField(menu, AbstractContainerMenu::class.java, "remoteSlots", NonNullList.create<ItemStack>())
            setField(menu, AbstractContainerMenu::class.java, "carried", ItemStack.EMPTY)
            setField(menu, AbstractContainerMenu::class.java, "remoteCarried", ItemStack.EMPTY)
            setField(menu, AbstractContainerMenu::class.java, "synchronizer", null)
            setField(menu, AbstractContainerMenu::class.java, "containerListeners", ArrayList<Any>())
        }
    }

    private class RecordingInventoryMenu : InventoryMenu(unused(), true, unused()) {
        var clickCount = 0
        var onBroadcast: () -> Unit = {}

        override fun broadcastChanges() {
            onBroadcast()
        }

        override fun clicked(slotId: Int, button: Int, clickType: ClickType, player: Player) {
            clickCount++
            if (clickType == ClickType.SWAP && slotId in 9..35 && button in 0..8) {
                val hotbarMenuSlot = 36 + button
                val main = slots[slotId].item.copy()
                val hotbar = slots[hotbarMenuSlot].item.copy()
                slots[slotId].setByPlayer(hotbar)
                slots[hotbarMenuSlot].setByPlayer(main)
            }
        }
    }

    private class RecordingPacketListener : ServerGamePacketListenerImpl(unused(), unused(), unused()) {
        lateinit var inv: Inventory
        var selectedPackets = 0

        override fun handleSetCarriedItem(packet: ServerboundSetCarriedItemPacket) {
            selectedPackets++
            inv.selected = packet.slot
        }
    }

    private open class StubLevelChunk : LevelChunk(unused(), unused()) {
        var blocks: Map<BlockPos, BlockState> = emptyMap()
        override fun getBlockState(pos: BlockPos): BlockState = blocks[pos] ?: Blocks.AIR.defaultBlockState()
    }

    private open class StubChunkCache : ServerChunkCache(
        unused(), unused(), unused(), unused(), unused(), unused(), 0, 0, false, unused(), unused(), unused()
    ) {
        var loadedChunks: Set<Pair<Int, Int>> = emptySet()
        var blocks: Map<BlockPos, BlockState> = emptyMap()
        var chunkLoadCalls: AtomicInteger = AtomicInteger(0)

        override fun hasChunk(x: Int, z: Int): Boolean = loadedChunks.contains(x to z)

        override fun getChunkNow(chunkX: Int, chunkZ: Int): LevelChunk? {
            if (!loadedChunks.contains(chunkX to chunkZ)) return null
            val chunk = unsafe.allocateInstance(StubLevelChunk::class.java) as StubLevelChunk
            chunk.blocks = blocks
            return chunk
        }

        override fun getChunk(chunkX: Int, chunkZ: Int, status: ChunkStatus, load: Boolean): ChunkAccess? {
            if (load) chunkLoadCalls.incrementAndGet()
            return getChunkNow(chunkX, chunkZ)
        }
    }

    private open class StubServerLevel : ServerLevel(
        unused(), unused(), unused(), unused(), unused(), unused(), unused(), false, 0L, emptyList(), false, null
    ) {
        var dimKey: ResourceKey<Level> = Level.OVERWORLD
        lateinit var chunkCache: StubChunkCache
        var blocks: MutableMap<BlockPos, BlockState> = HashMap()
        var clipOverride: ((ClipContext) -> BlockHitResult)? = null

        override fun dimension(): ResourceKey<Level> = dimKey
        override fun getChunkSource(): ServerChunkCache = chunkCache
        override fun hasChunkAt(pos: BlockPos): Boolean = chunkCache.hasChunk(pos.x shr 4, pos.z shr 4)
        override fun isOutsideBuildHeight(y: Int): Boolean = y < -64 || y >= 320
        override fun getBlockState(pos: BlockPos): BlockState = blocks[pos] ?: Blocks.AIR.defaultBlockState()
        override fun clip(context: ClipContext): BlockHitResult {
            val fn = clipOverride
            if (fn != null) return fn(context)
            return BlockHitResult.miss(context.to, Direction.UP, BlockPos.containing(context.to))
        }
    }

    private fun newStubLevel(
        loadedChunks: Set<Pair<Int, Int>>,
        blocks: Map<BlockPos, BlockState>,
        chunkLoadCalls: AtomicInteger = AtomicInteger(0),
        clipOverride: ((ClipContext) -> BlockHitResult)? = null
    ): StubServerLevel {
        val mutableBlocks = HashMap(blocks)
        val cache = unsafe.allocateInstance(StubChunkCache::class.java) as StubChunkCache
        cache.loadedChunks = loadedChunks
        cache.blocks = mutableBlocks
        cache.chunkLoadCalls = chunkLoadCalls
        val level = unsafe.allocateInstance(StubServerLevel::class.java) as StubServerLevel
        level.dimKey = Level.OVERWORLD
        level.chunkCache = cache
        level.blocks = mutableBlocks
        level.clipOverride = clipOverride
        return level
    }

    private fun newCompanion(
        level: ServerLevel,
        items: List<Pair<Int, ItemStack>> = emptyList(),
        selected: Int = 0,
        externalOpen: Boolean = false
    ): Triple<CompanionPlayer, Inventory, RecordingInventoryMenu> {
        val companion = unsafe.allocateInstance(CompanionPlayer::class.java) as CompanionPlayer
        val inv = Inventory(companion)
        items.forEach { (idx, stack) -> inv.items[idx] = stack }
        inv.selected = selected
        setField(companion, Player::class.java, "inventory", inv)

        val entityData = SynchedEntityData(companion)
        @Suppress("UNCHECKED_CAST")
        val flagsAccessor = Entity::class.java.getDeclaredField("DATA_SHARED_FLAGS_ID")
            .apply { isAccessible = true }.get(null) as EntityDataAccessor<Byte>
        @Suppress("UNCHECKED_CAST")
        val livingFlagsAccessor = LivingEntity::class.java.getDeclaredField("DATA_LIVING_ENTITY_FLAGS")
            .apply { isAccessible = true }.get(null) as EntityDataAccessor<Byte>
        @Suppress("UNCHECKED_CAST")
        val healthAccessor = LivingEntity::class.java.getDeclaredField("DATA_HEALTH_ID")
            .apply { isAccessible = true }.get(null) as EntityDataAccessor<Float>
        entityData.define(flagsAccessor, 0.toByte())
        entityData.define(livingFlagsAccessor, 0.toByte())
        entityData.define(healthAccessor, 20.0f)
        setField(companion, Entity::class.java, "entityData", entityData)
        setField(companion, Entity::class.java, "deltaMovement", Vec3.ZERO)
        setField(companion, Entity::class.java, "uuid", UUID.fromString("00000000-0000-0000-0000-000000000c02"))
        setField(companion, Entity::class.java, "removalReason", null)
        setField(companion, Entity::class.java, "level", level)
        setField(companion, Entity::class.java, "position", Vec3(0.5, 64.0, 0.5))
        setField(companion, Entity::class.java, "eyeHeight", 1.62f)
        setField(companion, Entity::class.java, "blockPosition", BlockPos(0, 64, 0))
        setField(companion, Player::class.java, "gameProfile", GameProfile(UUID.randomUUID(), "OvoTest"))
        val minimalAttrs = AttributeSupplier.builder().add(Attributes.MOVEMENT_SPEED).build()
        setField(companion, LivingEntity::class.java, "attributes", AttributeMap(minimalAttrs))

        val listener = unsafe.allocateInstance(RecordingPacketListener::class.java) as RecordingPacketListener
        listener.inv = inv
        setField(companion, ServerPlayer::class.java, "connection", listener)

        val invMenu = unsafe.allocateInstance(RecordingInventoryMenu::class.java) as RecordingInventoryMenu
        initMenuLists(invMenu)
        setField(invMenu, AbstractContainerMenu::class.java, "containerId", 0)
        invMenu.onBroadcast = {}
        val dummy = SimpleContainer(9)
        for (i in 0 until 9) {
            invMenu.slots.add(Slot(dummy, i, 0, 0))
        }
        for (i in 9 until 36) {
            invMenu.slots.add(Slot(inv, i, 0, 0))
        }
        for (i in 0 until 9) {
            invMenu.slots.add(Slot(inv, i, 0, 0))
        }
        setField(companion, Player::class.java, "inventoryMenu", invMenu)
        if (externalOpen) {
            val ext = unsafe.allocateInstance(ChestMenu::class.java) as ChestMenu
            initMenuLists(ext)
            setField(ext, AbstractContainerMenu::class.java, "containerId", 7)
            companion.containerMenu = ext
        } else {
            companion.containerMenu = invMenu
        }
        return Triple(companion, inv, invMenu)
    }

    private fun makeStep(
        id: String,
        type: String,
        pos: BlockPosDto? = null,
        itemId: String? = null,
        hotbarSlot: Int? = null,
        radius: Int? = null,
        blockIds: List<String> = emptyList(),
        order: String? = null,
        maxBlocks: Int? = null,
        autoApproach: Boolean? = null,
        autoEquip: Boolean? = null,
        skipIfAir: Boolean? = null,
        face: String? = null
    ) = PlanStepDto(
        id, type, pos, null, null, null, itemId, null,
        null, null, null, null, null, null,
        emptyList(), emptyList(), emptyList(), null, emptyMap(),
        null, null, null, null, face, hotbarSlot,
        null, null, null, null, null, null,
        null, null, null, null, null, null,
        null, null, null, null, null, null, null, null, null,
        null, null,
        radius, blockIds, order, maxBlocks, autoApproach, autoEquip, skipIfAir, null
    )

    @Test
    fun `harvest_blocks bounded scan skips protected blocks, flags truncation for unloaded chunks and 64+ hits, and never force-loads`() {
        val loaded = setOf(0 to 0) // chunk x=0..15, z=0..15 loaded; negative x/z unloaded!
        val blocks = HashMap<BlockPos, BlockState>()
        val origin = BlockPosDto(1, 65, 1)
        blocks[BlockPos(0, 65, 1)] = Blocks.OAK_LOG.defaultBlockState()       // allowed
        blocks[BlockPos(1, 65, 1)] = Blocks.OAK_LOG.defaultBlockState()       // protected private chest
        blocks[BlockPos(2, 65, 1)] = Blocks.OAK_LOG.defaultBlockState()       // protected zone
        blocks[BlockPos(3, 65, 1)] = Blocks.SPRUCE_LOG.defaultBlockState()    // wrong block id
        blocks[BlockPos(4, 65, 1)] = Blocks.OAK_LOG.defaultBlockState()       // dist=3 (in radius 3)
        blocks[BlockPos(5, 65, 1)] = Blocks.OAK_LOG.defaultBlockState()       // dist=4 (outside radius 3)
        blocks[BlockPos(-1, 65, 1)] = Blocks.OAK_LOG.defaultBlockState()      // unloaded chunk (-1, 0)

        val policy = AccessPolicy()
        policy.setPrivateChest("minecraft:overworld", BlockPosDto(1, 65, 1))
        policy.setZone("house", "minecraft:overworld", BlockPosDto(2, 64, 0), BlockPosDto(2, 67, 2))
        val loadCalls = AtomicInteger(0)
        val level = newStubLevel(loaded, blocks, loadCalls)

        val scan = ActionExecutor.scanHarvestTargets(
            level, policy, origin, 3, setOf("minecraft:oak_log"), "nearest", 64
        )
        assertEquals(0, loadCalls.get(), "scan must never force-load chunks")
        assertTrue(scan.truncated(), "unloaded chunk within radius must flag scan truncated")
        assertEquals(
            setOf(BlockPosDto(0, 65, 1), BlockPosDto(4, 65, 1)),
            scan.frozenTargets().map { it.pos() }.toSet()
        )

        // > 64 hits in loaded chunk flags truncated=true and caps list at 64
        val bigBlocks = HashMap<BlockPos, BlockState>()
        for (x in 1..5) {
            for (y in 64..66) {
                for (z in 1..5) {
                    bigBlocks[BlockPos(x, y, z)] = Blocks.OAK_LOG.defaultBlockState() // 75 logs
                }
            }
        }
        val bigLevel = newStubLevel(setOf(0 to 0), bigBlocks, loadCalls)
        val bigScan = ActionExecutor.scanHarvestTargets(
            bigLevel, AccessPolicy(), BlockPosDto(3, 65, 3), 4, setOf("minecraft:oak_log"), "nearest", 64
        )
        assertEquals(0, loadCalls.get())
        assertTrue(bigScan.truncated(), ">64 matching blocks must flag scan truncated")
        assertEquals(HarvestLoopPlanner.MAX_BLOCKS_LIMIT, bigScan.frozenTargets().size)
    }

    @Test
    fun `dense harvest includes the nearest target even when the scan reaches 64 hits below it`() {
        val origin = BlockPosDto(8, 65, 8)
        val blocks = buildMap {
            for (x in 4..12) for (y in 60..65) for (z in 4..12) {
                put(BlockPos(x, y, z), Blocks.OAK_LOG.defaultBlockState())
            }
        }
        val level = newStubLevel(setOf(0 to 0), blocks)
        val ids = setOf("minecraft:oak_log")
        val scan = ActionExecutor.scanHarvestTargets(level, AccessPolicy(), origin, 5, ids, "nearest", 64)
        assertTrue(scan.truncated())
        assertEquals(64, scan.frozenTargets().size)
        assertEquals(origin, scan.frozenTargets().first().pos())
        for ((order, y) in listOf("top_down" to 65, "bottom_up" to 60)) {
            val one = ActionExecutor.scanHarvestTargets(level, AccessPolicy(), origin, 5, ids, order, 1)
            assertEquals(y, one.frozenTargets().single().pos().y(), order)
            assertTrue(one.truncated())
        }
    }

    @Test
    fun `one unreachable harvest target counts as one miss and a disappeared target needs no ray hit`() {
        val first = BlockPosDto(2, 65, 2)
        val second = BlockPosDto(3, 65, 2)
        val level = newStubLevel(setOf(0 to 0), listOf(first, second).associate {
            it.toBlockPos() to Blocks.OAK_LOG.defaultBlockState()
        })
        val (companion, _, _) = newCompanion(level)
        val journal = OperationJournal()
        val executor = ActionExecutor(AccessPolicy(), journal).apply {
            setRuntimeContext(PacketEvidenceBus(false)) { false }
            setBudgetSupplier({ 2 }, { 0 })
        }
        executor.startStep("job", makeStep("logs", "harvest_blocks", pos = first, radius = 2,
            blockIds = listOf("minecraft:oak_log"), maxBlocks = 2, autoApproach = false, skipIfAir = true), 1)
        val miss = executor.tickActiveStep(null, level, companion, null, 1)
        assertEquals(StepExecutionStatus.IN_PROGRESS, miss.status(), miss.detail())
        level.blocks.remove(second.toBlockPos())
        val skip = executor.tickActiveStep(null, level, companion, null, 2)
        assertEquals(StepExecutionStatus.IN_PROGRESS, skip.status(), skip.detail())
        val summary = executor.lastHarvestSummary!!
        assertEquals(1, summary.skipped())
        assertEquals(1, summary.failed())
        assertEquals(0, summary.remaining())
        assertEquals(0, journal.countBreakBudgetUsed("job"))
    }

    @Test
    fun `denied harvest self swap retains a truthful summary without a click or a break`() {
        val target = BlockPosDto(2, 65, 2)
        // Shears have intrinsic speed on cobwebs even before Minecraft loads the axe tags.
        val level = newStubLevel(setOf(0 to 0), mapOf(target.toBlockPos() to Blocks.COBWEB.defaultBlockState()),
            clipOverride = { ctx -> BlockHitResult(ctx.to, Direction.WEST, target.toBlockPos(), false) })
        val (companion, _, menu) = newCompanion(level,
            items = listOf(9 to ItemStack(Items.SHEARS, 1)), externalOpen = true)
        val journal = OperationJournal()
        val executor = ActionExecutor(AccessPolicy(), journal).apply {
            setRuntimeContext(PacketEvidenceBus(false)) { false }
            setBudgetSupplier({ 2 }, { 0 })
        }
        executor.startStep("job", makeStep("logs", "harvest_blocks", pos = target, radius = 1,
            blockIds = listOf("minecraft:cobweb"), maxBlocks = 1, autoEquip = true), 1)
        val result = executor.tickActiveStep(null, level, companion, null, 1)
        assertEquals(StepExecutionStatus.FAILED, result.status(), result.detail())
        assertEquals("tool_equip_failed", executor.lastHarvestSummary?.stopReason())
        assertEquals(1, executor.lastHarvestSummary?.remaining())
        assertEquals(0, menu.clickCount)
        assertEquals(0, journal.countBreakBudgetUsed("job"))
        assertFalse(executor.hasActiveStep())
    }

    @Test
    fun `break_block skip_if_air checks protection before skipping air with zero ops and zero budget spent`() {
        val policy = AccessPolicy()
        policy.setZone("protected", "minecraft:overworld", BlockPosDto(2, 64, 2), BlockPosDto(2, 66, 2))
        val journal = OperationJournal()
        val executor = ActionExecutor(policy, journal)
        executor.setBudgetSupplier({ 0 }, { 0 })
        executor.setRuntimeContext(PacketEvidenceBus(false)) { false }

        val level = newStubLevel(setOf(0 to 0), emptyMap())
        val (companion, _, _) = newCompanion(level)

        // 1. Protected air block MUST return PROTECTION_DENIED (0 ops)
        executor.startStep(
            "job-prot",
            makeStep("b-prot", "break_block", pos = BlockPosDto(2, 65, 2), skipIfAir = true),
            1L
        )
        val protOut = executor.tickActiveStep(null, level, companion, null, 1L)
        assertEquals(StepExecutionStatus.PROTECTION_DENIED, protOut.status())
        assertEquals(0, journal.countBreakBudgetUsed("job-prot"))
        assertNull(protOut.opId())

        // 2. Unprotected air block with skip_if_air=true -> SUCCEEDED with 0 ops / 0 break budget
        executor.startStep(
            "job-air",
            makeStep("b-air", "break_block", pos = BlockPosDto(4, 65, 4), skipIfAir = true),
            2L
        )
        val airOut = executor.tickActiveStep(null, level, companion, null, 2L)
        assertEquals(StepExecutionStatus.SUCCEEDED, airOut.status())
        assertTrue(airOut.detail().contains("0 break budget"))
        assertEquals(0, journal.countBreakBudgetUsed("job-air"))
        assertNull(airOut.opId())

        // 3. Unprotected air block with skip_if_air=false (default) -> NOT skipped (existing behavior preserved)
        executor.startStep(
            "job-def",
            makeStep("b-def", "break_block", pos = BlockPosDto(4, 65, 4), skipIfAir = false),
            3L
        )
        val defOut = executor.tickActiveStep(null, level, companion, null, 3L)
        assertEquals(StepExecutionStatus.BUDGET_EXHAUSTED, defOut.status())
    }

    @Test
    fun `equip_item selects hotbar item, rejects missing or reserved items with INSUFFICIENT_STOCK, and waits for confirmed self SWAP`() {
        val policy = AccessPolicy()
        val journal = OperationJournal()
        val bus = PacketEvidenceBus(false)
        val ledger = ReservationLedger()
        ledger.reserve("other-job", "minecraft:diamond_axe", 1, 1)

        val executor = ActionExecutor(policy, journal).apply {
            setRuntimeContext(bus) { false }
            setReservationLedger(ledger)
        }
        val level = newStubLevel(setOf(0 to 0), emptyMap())

        // 1. Already in target hotbar (selected) -> SUCCEEDED with 0 packets and 0 ops
        val (compSame, invSame, _) = newCompanion(
            level,
            items = listOf(1 to ItemStack(Items.IRON_AXE, 1)),
            selected = 1
        )
        val sameListener = compSame.connection as RecordingPacketListener
        executor.startStep("j0", makeStep("e0", "equip_item", itemId = "minecraft:iron_axe", hotbarSlot = 1), 0L)
        assertEquals(StepExecutionStatus.SUCCEEDED, executor.tickActiveStep(null, level, compSame, null, 0L).status())
        assertEquals(0, sameListener.selectedPackets)
        assertEquals(1, invSame.selected)

        // 2. In another hotbar slot with hotbar_slot == null -> selectHotbar -> SUCCEEDED
        val (compHot, invHot, _) = newCompanion(
            level,
            items = listOf(2 to ItemStack(Items.IRON_AXE, 1)),
            selected = 0
        )
        executor.startStep("j1", makeStep("e1", "equip_item", itemId = "minecraft:iron_axe"), 1L)
        val hotOut = executor.tickActiveStep(null, level, compHot, null, 1L)
        assertEquals(StepExecutionStatus.SUCCEEDED, hotOut.status())
        assertEquals(2, invHot.selected)

        // 3. Missing item -> INSUFFICIENT_STOCK
        executor.startStep("j2", makeStep("e2", "equip_item", itemId = "minecraft:golden_axe"), 2L)
        assertEquals(
            StepExecutionStatus.INSUFFICIENT_STOCK,
            executor.tickActiveStep(null, level, compHot, null, 2L).status()
        )

        // 4. Reserved item -> INSUFFICIENT_STOCK (never borrows other job's reserved tool!)
        val (compRes, _, _) = newCompanion(
            level,
            items = listOf(1 to ItemStack(Items.DIAMOND_AXE, 1)),
            selected = 0
        )
        executor.startStep("j3", makeStep("e3", "equip_item", itemId = "minecraft:diamond_axe"), 3L)
        assertEquals(
            StepExecutionStatus.INSUFFICIENT_STOCK,
            executor.tickActiveStep(null, level, compRes, null, 3L).status()
        )

        // 5. Item in main inventory (9..35) with external menu open -> FAILED (no self swap!)
        val (compExt, _, extInvMenu) = newCompanion(
            level,
            items = listOf(9 to ItemStack(Items.IRON_AXE, 1)),
            selected = 0,
            externalOpen = true
        )
        executor.startStep("j4", makeStep("e4", "equip_item", itemId = "minecraft:iron_axe"), 4L)
        assertEquals(
            StepExecutionStatus.FAILED,
            executor.tickActiveStep(null, level, compExt, null, 4L).status()
        )
        assertEquals(0, extInvMenu.clickCount)

        // 6. Item in main inventory (9..35) displacing a reserved hotbar item -> INSUFFICIENT_STOCK
        val dirtLedger = ReservationLedger()
        dirtLedger.reserve("other-job", "minecraft:dirt", 2, 2)
        executor.setReservationLedger(dirtLedger)
        val (compDispRes, _, dispMenu) = newCompanion(
            level,
            items = listOf(9 to ItemStack(Items.IRON_AXE, 1), 3 to ItemStack(Items.DIRT, 2)),
            selected = 0
        )
        executor.startStep("j4b", makeStep("e4b", "equip_item", itemId = "minecraft:iron_axe", hotbarSlot = 3), 5L)
        assertEquals(
            StepExecutionStatus.INSUFFICIENT_STOCK,
            executor.tickActiveStep(null, level, compDispRes, null, 5L).status()
        )
        assertEquals(0, dispMenu.clickCount)
        executor.setReservationLedger(ledger)

        // 7. Item in main inventory (9..35) -> A4 self SWAP waits for real inbound sync packet CONFIRMED
        val (compSwap, invSwap, invMenuSwap) = newCompanion(
            level,
            items = listOf(9 to ItemStack(Items.IRON_AXE, 1), 3 to ItemStack(Items.DIRT, 2)),
            selected = 0
        )
        executor.startStep("j5", makeStep("e5", "equip_item", itemId = "minecraft:iron_axe", hotbarSlot = 3), 10L)
        val waitOut = executor.tickActiveStep(null, level, compSwap, null, 10L)
        assertEquals(StepExecutionStatus.WAITING_SYNC, waitOut.status())
        assertTrue(executor.hasInFlightWriteStep())
        assertEquals(1, invMenuSwap.clickCount)
        assertNotNull(waitOut.opId())
        val swapOp = journal.getOperation(waitOut.opId())
        assertEquals(0, swapOp.menuContainerId)
        assertEquals(0L, swapOp.menuGeneration)
        assertNull(swapOp.containerPos)
        // Before inbound sync confirms, selected hotbar must NOT switch to slot 3 yet!
        assertEquals(0, invSwap.selected)

        // Feed genuine inbound sync packets for both swapped slots (containerId=0, menuGen=0L)
        journal.onEvidence(
            PacketEvidenceBus.ContainerSlotPacketEvidence("eq:9", 11L, 0, 1, 9, "minecraft:dirt", 2, 0L)
        )
        journal.onEvidence(
            PacketEvidenceBus.ContainerSlotPacketEvidence("eq:39", 11L, 0, 2, 39, "minecraft:iron_axe", 1, 0L)
        )
        val doneOut = executor.tickActiveStep(null, level, compSwap, null, 11L)
        assertEquals(StepExecutionStatus.SUCCEEDED, doneOut.status())
        assertEquals(3, invSwap.selected)
    }

    @Test
    fun `tool candidate builder respects ReservationLedger and durability`() {
        val ledger = ReservationLedger()
        ledger.reserve("other-job", "minecraft:diamond_axe", 1, 1)

        val level = newStubLevel(setOf(0 to 0), emptyMap())
        val brokenIron = ItemStack(Items.IRON_AXE, 1).apply { damageValue = maxDamage }
        val (companion, _, _) = newCompanion(
            level,
            items = listOf(
                0 to ItemStack(Items.DIAMOND_AXE, 1), // reserved!
                1 to brokenIron,                       // unusable!
                9 to ItemStack(Items.STONE_AXE, 1)     // eligible!
            ),
            selected = 0
        )
        val raw = mapOf(
            "minecraft:diamond_axe" to 1,
            "minecraft:iron_axe" to 1,
            "minecraft:stone_axe" to 1
        )
        val unreserved = ledger.availableForJob("my-job", raw)
        val candidates = ActionExecutor.buildToolCandidates(
            companion, Blocks.OAK_LOG.defaultBlockState(), unreserved
        )

        val diamond = candidates.first { it.itemId() == "minecraft:diamond_axe" }
        assertTrue(diamond.reservedByOtherJob())
        assertEquals(HarvestLoopPlanner.SlotKind.MAIN_HAND, diamond.slotKind())
        assertEquals(36, diamond.menuSlotIndex())

        val iron = candidates.first { it.itemId() == "minecraft:iron_axe" }
        assertFalse(iron.usable())
        assertEquals(HarvestLoopPlanner.SlotKind.HOTBAR, iron.slotKind())
        assertEquals(37, iron.menuSlotIndex())

        val stone = candidates.first { it.itemId() == "minecraft:stone_axe" }
        assertFalse(stone.reservedByOtherJob())
        assertTrue(stone.usable())
        assertEquals(HarvestLoopPlanner.SlotKind.MAIN_INVENTORY, stone.slotKind())
        assertEquals(9, stone.menuSlotIndex())

        val choice = HarvestLoopPlanner.selectBestTool(candidates, null, false)
        assertEquals(HarvestLoopPlanner.ToolAction.SELF_SWAP, choice.action())
        assertEquals("minecraft:stone_axe", choice.candidate()?.itemId())
    }

    @Test
    fun `harvest_blocks enforces stop lock, budget exhaustion, skip_if_air, block_replaced halt, and preserves lastHarvestSummary`() {
        val policy = AccessPolicy()
        val journal = OperationJournal()
        val stopped = AtomicBoolean(false)
        val remainingBudget = AtomicInteger(0)
        val executor = ActionExecutor(policy, journal).apply {
            setRuntimeContext(PacketEvidenceBus(false)) { stopped.get() }
            setBudgetSupplier({ remainingBudget.get() }, { 0 })
        }

        val origin = BlockPosDto(2, 65, 2)
        val targetMcPos = origin.toBlockPos()
        val level = newStubLevel(
            setOf(0 to 0),
            mapOf(targetMcPos to Blocks.OAK_LOG.defaultBlockState()),
            clipOverride = { ctx -> BlockHitResult(ctx.to, Direction.WEST, targetMcPos, false) }
        )
        val (companion, _, _) = newCompanion(level)

        // 1. remainingBreakBudget == 0 with pending target -> BUDGET_EXHAUSTED with summary
        executor.startStep(
            "j-bud",
            makeStep(
                "h1", "harvest_blocks", pos = origin, radius = 2,
                blockIds = listOf("minecraft:oak_log"), order = "nearest", maxBlocks = 4
            ),
            1L
        )
        val budOut = executor.tickActiveStep(null, level, companion, null, 1L)
        assertEquals(StepExecutionStatus.BUDGET_EXHAUSTED, budOut.status())
        assertTrue(budOut.detail().contains("matched=1"))
        assertTrue(budOut.detail().contains("remaining=1"))
        val budSummary = executor.lastHarvestSummary
        assertNotNull(budSummary)
        assertEquals(1, budSummary!!.matched())
        assertEquals(0, budSummary.attempted())
        assertEquals(1, budSummary.remaining())

        // 2. Owner stop lock halts immediately with owner_stopped summary and 0 writes
        remainingBudget.set(4)
        stopped.set(true)
        executor.startStep(
            "j-stop",
            makeStep(
                "h2", "harvest_blocks", pos = origin, radius = 2,
                blockIds = listOf("minecraft:oak_log"), order = "nearest", maxBlocks = 4
            ),
            2L
        )
        val stopOut = executor.tickActiveStep(null, level, companion, null, 2L)
        assertEquals(StepExecutionStatus.FAILED, stopOut.status())
        assertEquals(0, journal.countBreakBudgetUsed("j-stop"))
        assertFalse(executor.hasActiveStep())

        // 3. Target turns air before break with skip_if_air=true -> skipped with 0 budget, then SUCCEEDED
        stopped.set(false)
        executor.startStep(
            "j-skip",
            makeStep(
                "h3", "harvest_blocks", pos = origin, radius = 2,
                blockIds = listOf("minecraft:oak_log"), order = "nearest", maxBlocks = 4, skipIfAir = true
            ),
            3L
        )
        // Scan first (inject via reflection or start with 2 targets: first unreachable? Simpler: pre-seed session via private field? No, use real two-tick sequence with dynamic block state!)
        val hitOnce = AtomicBoolean(false)
        val dynamicLevel = newStubLevel(
            setOf(0 to 0),
            mapOf(targetMcPos to Blocks.OAK_LOG.defaultBlockState()),
            clipOverride = { ctx ->
                if (!hitOnce.getAndSet(true)) {
                    BlockHitResult(ctx.to, Direction.WEST, targetMcPos, false)
                } else {
                    BlockHitResult(ctx.to, Direction.WEST, targetMcPos, false)
                }
            }
        )
        // Wait: use auto_approach=false? No, first tick does scan AND reach check AND classifyLiveBlock!
        // Override getBlockState in StubServerLevel? Replace block right inside clipOverride after scan finishes!
        dynamicLevel.clipOverride = { ctx ->
            dynamicLevel.blocks[targetMcPos] = Blocks.AIR.defaultBlockState()
            BlockHitResult(ctx.to, Direction.WEST, targetMcPos, false)
        }
        val skipTick = executor.tickActiveStep(null, dynamicLevel, companion, null, 3L)
        assertEquals(StepExecutionStatus.IN_PROGRESS, skipTick.status())
        val doneTick = executor.tickActiveStep(null, dynamicLevel, companion, null, 4L)
        assertEquals(StepExecutionStatus.SUCCEEDED, doneTick.status())
        assertEquals(0, journal.countBreakBudgetUsed("j-skip"))
        val skipSummary = executor.lastHarvestSummary!!
        assertEquals(1, skipSummary.matched())
        assertEquals(1, skipSummary.skipped())
        assertEquals(0, skipSummary.confirmed())
        assertEquals(0, skipSummary.remaining())

        // 4. Target replaced by another block before break -> immediately stops with block_replaced
        val replacedLevel = newStubLevel(
            setOf(0 to 0),
            mapOf(targetMcPos to Blocks.OAK_LOG.defaultBlockState())
        )
        replacedLevel.clipOverride = { ctx ->
            replacedLevel.blocks[targetMcPos] = Blocks.COBBLESTONE.defaultBlockState()
            BlockHitResult(ctx.to, Direction.WEST, targetMcPos, false)
        }
        executor.startStep(
            "j-rep",
            makeStep(
                "h4", "harvest_blocks", pos = origin, radius = 2,
                blockIds = listOf("minecraft:oak_log"), order = "nearest", maxBlocks = 4, skipIfAir = true
            ),
            5L
        )
        val repOut = executor.tickActiveStep(null, replacedLevel, companion, null, 5L)
        assertEquals(StepExecutionStatus.FAILED, repOut.status())
        assertTrue(repOut.detail().contains("stop_reason=block_replaced"))
        assertEquals(HarvestLoopPlanner.STOP_BLOCK_REPLACED, executor.lastHarvestSummary?.stopReason())
        assertEquals(0, journal.countBreakBudgetUsed("j-rep"))
    }

    @Test
    fun `equip_item staging swap rejects reserved target hotbar slot before any click`() {
        val policy = AccessPolicy()
        val journal = OperationJournal()
        val ledger = ReservationLedger()
        ledger.reserve("other-job", "minecraft:cobblestone", 1, 1)

        val executor = ActionExecutor(policy, journal).apply {
            setRuntimeContext(PacketEvidenceBus(false)) { false }
            setReservationLedger(ledger)
        }
        val level = newStubLevel(setOf(0 to 0), emptyMap())
        // hotbar 1 has unreserved iron_axe, hotbar 3 has reserved cobblestone, main slot 9 is empty
        val (companion, _, invMenu) = newCompanion(
            level,
            items = listOf(
                1 to ItemStack(Items.IRON_AXE, 1),
                3 to ItemStack(Items.COBBLESTONE, 1)
            ),
            selected = 0
        )

        executor.startStep("j-stage-res", makeStep("e-sr", "equip_item", itemId = "minecraft:iron_axe", hotbarSlot = 3), 1L)
        val out = executor.tickActiveStep(null, level, companion, null, 1L)
        assertEquals(StepExecutionStatus.INSUFFICIENT_STOCK, out.status())
        assertEquals(0, invMenu.clickCount, "staging swap must not move hotbar 1 before checking targetHotbar 3 reservation")
        assertEquals("minecraft:iron_axe", PacketEvidenceBus.itemIdOf(companion.inventory.getItem(1)))
        assertEquals("minecraft:cobblestone", PacketEvidenceBus.itemIdOf(companion.inventory.getItem(3)))
        assertTrue(companion.inventory.getItem(9).isEmpty)
    }

    @Test
    fun `harvest_blocks continuation BUDGET_EXHAUSTED aborts unissued op and returns BUDGET_EXHAUSTED`() {
        val policy = AccessPolicy()
        val journal = OperationJournal()
        val executor = ActionExecutor(policy, journal).apply {
            setRuntimeContext(PacketEvidenceBus(false)) { false }
            setBudgetSupplier({ 0 }, { 0 })
        }
        val targetPos = BlockPosDto(2, 65, 2)
        val targetMcPos = targetPos.toBlockPos()
        val level = newStubLevel(
            setOf(0 to 0),
            mapOf(targetMcPos to Blocks.OAK_LOG.defaultBlockState()),
            clipOverride = { ctx -> BlockHitResult(ctx.to, Direction.WEST, targetMcPos, false) }
        )
        val (companion, _, _) = newCompanion(level)

        val step = makeStep(
            "h-cont", "harvest_blocks", pos = targetPos, radius = 2,
            blockIds = listOf("minecraft:oak_log"), order = "nearest", maxBlocks = 4
        )
        executor.startStep("j-cont-bud", step, 1L)

        val session = HarvestLoopPlanner.HarvestSession.create(
            targetPos, 2, setOf("minecraft:oak_log"), "nearest", 4,
            listOf(HarvestLoopPlanner.ScannedTarget(targetPos, "minecraft:oak_log"))
        )
        val op = journal.beginBlockOp(
            OperationJournal.OpKind.BREAK_BLOCK, "j-cont-bud", "h-cont",
            "minecraft:overworld", targetPos, "minecraft:oak_log", "minecraft:air", 1L
        )
        journal.markBreakBudgetCounted(op.opId)
        assertTrue(session.beginBreakAttempt(targetPos, op.opId, 1))
        val unstartedBreak = io.github.zhangshaozaici.geminiovo.interaction.WorldInteractions.BreakSession(
            targetPos, Direction.WEST, "minecraft:oak_log", 1
        )
        unstartedBreak.started = false

        val st = executor.stepStateForTest
        st.harvestScanDone = true
        st.harvestDimId = "minecraft:overworld"
        st.harvestSession = session
        st.activeOpId = op.opId
        st.activeHarvestTargetPos = targetPos
        st.activeBreakSession = unstartedBreak
        st.actionIssued = true
        st.waitStartTick = 1L

        val out = executor.tickActiveStep(null, level, companion, null, 2L)
        assertEquals(StepExecutionStatus.BUDGET_EXHAUSTED, out.status())
        assertEquals(op.opId, out.opId())
        assertFalse(executor.hasActiveStep())
        assertEquals(0, journal.countBreakBudgetUsed("j-cont-bud"))
        val summary = executor.lastHarvestSummary!!
        assertEquals(1, summary.matched())
        assertEquals(0, summary.attempted())
        assertEquals(0, summary.failed())
        assertEquals(1, summary.remaining())
    }
}
