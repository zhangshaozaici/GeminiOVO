package io.github.zhangshaozaici.geminiovo.action

import io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer
import io.github.zhangshaozaici.geminiovo.control.SelfRescueController
import io.github.zhangshaozaici.geminiovo.evidence.OperationJournal
import io.github.zhangshaozaici.geminiovo.evidence.PacketEvidenceBus
import io.github.zhangshaozaici.geminiovo.interaction.CraftingAndSmelting
import io.github.zhangshaozaici.geminiovo.interaction.EntityAndSurvivalInteractions
import io.github.zhangshaozaici.geminiovo.interaction.MenuTransfers
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.EffectsState
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.EvidenceSource
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanStepDto
import io.github.zhangshaozaici.geminiovo.planning.ReservationLedger
import io.github.zhangshaozaici.geminiovo.planning.StepExecutionStatus
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy
import io.github.zhangshaozaici.geminiovo.runtime.ServerRuntime
import io.github.zhangshaozaici.geminiovo.storage.CompanionStore
import net.minecraft.SharedConstants
import net.minecraft.core.NonNullList
import net.minecraft.core.registries.BuiltInRegistries
import net.minecraft.server.Bootstrap
import net.minecraft.world.SimpleContainer
import net.minecraft.world.entity.Entity
import net.minecraft.world.entity.LivingEntity
import net.minecraft.world.entity.Pose
import net.minecraft.world.entity.ai.attributes.AttributeMap
import net.minecraft.world.entity.ai.attributes.AttributeSupplier
import net.minecraft.world.entity.ai.attributes.Attributes
import net.minecraft.world.entity.player.Inventory
import net.minecraft.world.entity.player.Player
import net.minecraft.network.syncher.EntityDataAccessor
import net.minecraft.network.syncher.SynchedEntityData
import net.minecraft.world.phys.Vec3
import net.minecraft.world.inventory.AbstractContainerMenu
import net.minecraft.world.inventory.ChestMenu
import net.minecraft.world.inventory.ClickType
import net.minecraft.world.inventory.CraftingMenu
import net.minecraft.world.inventory.FurnaceMenu
import net.minecraft.world.inventory.InventoryMenu
import net.minecraft.world.inventory.Slot
import net.minecraft.world.item.ItemStack
import net.minecraft.world.item.Items
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.BeforeAll
import org.junit.jupiter.api.Test
import sun.misc.Unsafe

class SurvivalActionsAndRescueTest {

    companion object {
        @JvmStatic
        @BeforeAll
        fun initVersion() {
            SharedConstants.tryDetectVersion()
            val f = Bootstrap::class.java.getDeclaredField("isBootstrapped").apply { isAccessible = true }
            f.setBoolean(null, true)
            BuiltInRegistries.REGISTRY.keySet()
        }

        private fun allocateUnsafe(cls: Class<*>): Any {
            val f = Unsafe::class.java.getDeclaredField("theUnsafe").apply { isAccessible = true }
            val unsafe = f.get(null) as Unsafe
            return unsafe.allocateInstance(cls)
        }

        private fun allocateMenu(cls: Class<out AbstractContainerMenu>): AbstractContainerMenu =
            allocateUnsafe(cls) as AbstractContainerMenu

        private fun setField(target: Any, owner: Class<*>, name: String, value: Any?) {
            owner.getDeclaredField(name).apply { isAccessible = true }.set(target, value)
        }

        private fun newCompanionWithInventory(
            containerMenu: AbstractContainerMenu,
            inventoryItems: List<Pair<Int, ItemStack>> = emptyList()
        ): Pair<CompanionPlayer, Inventory> {
            val companion = allocateUnsafe(CompanionPlayer::class.java) as CompanionPlayer
            val inv = allocateUnsafe(Inventory::class.java) as Inventory
            val items = NonNullList.withSize(36, ItemStack.EMPTY)
            inventoryItems.forEach { (idx, st) -> items[idx] = st }
            setField(inv, Inventory::class.java, "items", items)
            setField(inv, Inventory::class.java, "armor", NonNullList.withSize(4, ItemStack.EMPTY))
            setField(inv, Inventory::class.java, "offhand", NonNullList.withSize(1, ItemStack.EMPTY))
            setField(inv, Inventory::class.java, "compartments", listOf(inv.items, inv.armor, inv.offhand))
            setField(inv, Inventory::class.java, "player", companion)
            setField(companion, Player::class.java, "inventory", inv)

            val invMenu = allocateMenu(InventoryMenu::class.java)
            initMenuLists(invMenu)
            for (i in 0 until 45) {
                invMenu.slots.add(Slot(SimpleContainer(1), 0, 0, 0))
            }
            setField(companion, Player::class.java, "inventoryMenu", invMenu)
            val entityData = SynchedEntityData(companion)
            @Suppress("UNCHECKED_CAST")
            val flagsAccessor = Entity::class.java.getDeclaredField("DATA_SHARED_FLAGS_ID")
                .apply { isAccessible = true }.get(null) as EntityDataAccessor<Byte>
            @Suppress("UNCHECKED_CAST")
            val livingFlagsAccessor = LivingEntity::class.java.getDeclaredField("DATA_LIVING_ENTITY_FLAGS")
                .apply { isAccessible = true }.get(null) as EntityDataAccessor<Byte>
            entityData.define(flagsAccessor, 0.toByte())
            entityData.define(livingFlagsAccessor, 0.toByte())
            setField(companion, Entity::class.java, "entityData", entityData)
            setField(companion, Entity::class.java, "deltaMovement", Vec3.ZERO)
            val minimalAttrs = AttributeSupplier.builder().add(Attributes.MOVEMENT_SPEED).build()
            setField(companion, LivingEntity::class.java, "attributes", AttributeMap(minimalAttrs))
            companion.containerMenu = containerMenu
            return companion to inv
        }

        private fun initMenuLists(menu: AbstractContainerMenu) {
            setField(menu, AbstractContainerMenu::class.java, "slots", NonNullList.create<Slot>())
            setField(menu, AbstractContainerMenu::class.java, "lastSlots", NonNullList.create<ItemStack>())
            setField(menu, AbstractContainerMenu::class.java, "remoteSlots", NonNullList.create<ItemStack>())
            setField(menu, AbstractContainerMenu::class.java, "carried", ItemStack.EMPTY)
            setField(menu, AbstractContainerMenu::class.java, "remoteCarried", ItemStack.EMPTY)
            setField(menu, AbstractContainerMenu::class.java, "containerId", 7)
        }

        private fun newTrackingModMenu(
            inv: Inventory,
            machineItems: List<ItemStack>
        ): TrackingModMenu {
            val menu = allocateUnsafe(TrackingModMenu::class.java) as TrackingModMenu
            initMenuLists(menu)
            val machine = SimpleContainer(machineItems.size)
            machineItems.forEachIndexed { idx, st -> machine.setItem(idx, st) }
            for (i in 0 until machineItems.size) {
                menu.slots.add(Slot(machine, i, 0, 0))
            }
            for (i in 0 until 36) {
                menu.slots.add(Slot(inv, i, 0, 0))
            }
            return menu
        }

        private fun newFurnaceMenu(
            inv: Inventory,
            input: ItemStack = ItemStack.EMPTY,
            fuel: ItemStack = ItemStack.EMPTY,
            result: ItemStack = ItemStack.EMPTY
        ): FurnaceMenu {
            val menu = allocateMenu(FurnaceMenu::class.java) as FurnaceMenu
            initMenuLists(menu)
            val furnace = SimpleContainer(3)
            furnace.setItem(0, input)
            furnace.setItem(1, fuel)
            furnace.setItem(2, result)
            menu.slots.add(Slot(furnace, 0, 0, 0))
            menu.slots.add(Slot(furnace, 1, 0, 0))
            menu.slots.add(object : Slot(furnace, 2, 0, 0) {
                override fun mayPlace(stack: ItemStack): Boolean = false
            })
            for (i in 0 until 36) {
                menu.slots.add(Slot(inv, i, 0, 0))
            }
            return menu
        }
    }

    private class DummyModMenu(containerId: Int) : AbstractContainerMenu(null, containerId) {
        override fun quickMoveStack(player: Player, index: Int): ItemStack = ItemStack.EMPTY
        override fun stillValid(player: Player): Boolean = true
    }

    private class TrackingModMenu(containerId: Int) : AbstractContainerMenu(null, containerId) {
        var clickCount: Int = 0
        override fun clicked(slotId: Int, button: Int, clickType: ClickType, player: Player) {
            clickCount++
        }
        override fun broadcastChanges() {}
        override fun quickMoveStack(player: Player, index: Int): ItemStack = ItemStack.EMPTY
        override fun stillValid(player: Player): Boolean = true
    }

    private fun step46(
        id: String,
        type: String,
        proposalId: String? = null,
        memoryKey: String? = null,
        memorySummary: String? = null,
        reusableName: String? = null
    ): PlanStepDto = PlanStepDto(
        id, type, null, null, null, null, null, null, null, null, null, null, null, null,
        emptyList(), emptyList(), emptyList(), null, emptyMap(),
        null, null, null, null, null, null, null, null, null, null, null, null,
        null, null, null, null, null, null, null, null, memoryKey, null, memorySummary,
        reusableName, proposalId, null, null
    )

    @Test
    fun `craft 2x2 and 3x3 reconcile non-conservative deltas and reject wrong menuGen stale stateId and duplicates`() {
        val journal = OperationJournal()

        // 2x2 inventory craft: 2 oak planks -> 4 sticks (containerId=0, menuGen=0)
        val craft2 = journal.beginMenuDeltaOp(
            OperationJournal.OpKind.CRAFT, "job-c2", "c1", null, 0, 0,
            "minecraft:stick", 4, 10L,
            mapOf(
                9 to PacketEvidenceBus.SlotItemSnapshot(9, "minecraft:oak_planks", 2),
                10 to PacketEvidenceBus.SlotItemSnapshot(10, "minecraft:air", 0)
            ),
            "minecraft:air", 0, "minecraft:overworld", null, 0L
        )
        journal.markTransferClickIssued(craft2.opId, true)
        journal.setMenuClickExpectedDelta(
            craft2.opId,
            mapOf(
                9 to PacketEvidenceBus.SlotItemSnapshot(9, "minecraft:air", 0),
                10 to PacketEvidenceBus.SlotItemSnapshot(10, "minecraft:stick", 4)
            ),
            false, "minecraft:air", 0, 10L
        )

        // Wrong menuGeneration on containerId=0 ignored
        journal.onEvidence(
            PacketEvidenceBus.ContainerSlotPacketEvidence("c2:badgen", 11L, 0, 1, 9, "minecraft:air", 0, 2L)
        )
        assertEquals(EffectsState.UNKNOWN, journal.getOperation(craft2.opId).effects)

        val p1 = PacketEvidenceBus.ContainerSlotPacketEvidence("c2:s9", 11L, 0, 2, 9, "minecraft:air", 0, 0L)
        journal.onEvidence(p1)
        journal.onEvidence(p1) // duplicate ignored
        // Stale stateId revert ignored
        journal.onEvidence(
            PacketEvidenceBus.ContainerSlotPacketEvidence("c2:s9:stale", 11L, 0, 1, 9, "minecraft:oak_planks", 2, 0L)
        )
        assertFalse(journal.getOperation(craft2.opId).settled)

        journal.onEvidence(
            PacketEvidenceBus.ContainerSlotPacketEvidence("c2:s10", 12L, 0, 3, 10, "minecraft:stick", 4, 0L)
        )
        val rec2 = journal.getOperation(craft2.opId)
        assertEquals(EffectsState.CONFIRMED, rec2.effects)
        assertEquals(EvidenceSource.SERVER_INBOUND_PACKET, rec2.evidenceSource)
        assertTrue(rec2.settled)

        // 3x3 CraftingMenu with leftover container item (milk_bucket -> bucket) and unexpected slot ambiguity
        val bench = BlockPosDto(3, 64, 3)
        val craft3 = journal.beginMenuDeltaOp(
            OperationJournal.OpKind.CRAFT, "job-c3", "c2", bench, 4, 10,
            "minecraft:cake", 1, 20L,
            mapOf(
                10 to PacketEvidenceBus.SlotItemSnapshot(10, "minecraft:milk_bucket", 1),
                11 to PacketEvidenceBus.SlotItemSnapshot(11, "minecraft:air", 0),
                12 to PacketEvidenceBus.SlotItemSnapshot(12, "minecraft:dirt", 8)
            ),
            "minecraft:air", 0, "minecraft:overworld", listOf(bench), 7L
        )
        journal.markTransferClickIssued(craft3.opId, true)
        journal.setMenuClickExpectedDelta(
            craft3.opId,
            mapOf(
                10 to PacketEvidenceBus.SlotItemSnapshot(10, "minecraft:bucket", 1),
                11 to PacketEvidenceBus.SlotItemSnapshot(11, "minecraft:cake", 1)
            ),
            false, "minecraft:air", 0, 20L
        )
        // Unexpected slot 12 mutation marks AMBIGUOUS
        journal.onEvidence(
            PacketEvidenceBus.ContainerContentPacketEvidence(
                "c3:amb", 21L, 4, 1,
                listOf(
                    PacketEvidenceBus.SlotItemSnapshot(10, "minecraft:bucket", 1),
                    PacketEvidenceBus.SlotItemSnapshot(11, "minecraft:cake", 1),
                    PacketEvidenceBus.SlotItemSnapshot(12, "minecraft:dirt", 7)
                ),
                "minecraft:air", 0, 7L
            )
        )
        journal.reconcileAtTick(22L)
        val rec3 = journal.getOperation(craft3.opId)
        assertEquals(EffectsState.UNKNOWN, rec3.effects)
        assertEquals(EvidenceSource.AMBIGUOUS, rec3.evidenceSource)
        assertTrue(rec3.thirdPartyInterference)
    }

    @Test
    fun `smelt load and collect verify menuGeneration and export unresolved ops on timeout`() {
        val journal = OperationJournal()
        val furnace = BlockPosDto(6, 64, 2)

        val load = journal.beginMenuDeltaOp(
            OperationJournal.OpKind.SMELT_LOAD, "job-smelt", "s1", furnace, 5, 3,
            "minecraft:iron_ingot", 2, 10L,
            mapOf(
                0 to PacketEvidenceBus.SlotItemSnapshot(0, "minecraft:air", 0),
                1 to PacketEvidenceBus.SlotItemSnapshot(1, "minecraft:air", 0),
                3 to PacketEvidenceBus.SlotItemSnapshot(3, "minecraft:raw_iron", 2),
                4 to PacketEvidenceBus.SlotItemSnapshot(4, "minecraft:coal", 1)
            ),
            "minecraft:air", 0, "minecraft:overworld", listOf(furnace), 2L
        )
        journal.markTransferClickIssued(load.opId, true)
        journal.setMenuClickExpectedDelta(
            load.opId,
            mapOf(
                0 to PacketEvidenceBus.SlotItemSnapshot(0, "minecraft:raw_iron", 2),
                1 to PacketEvidenceBus.SlotItemSnapshot(1, "minecraft:coal", 1),
                3 to PacketEvidenceBus.SlotItemSnapshot(3, "minecraft:air", 0),
                4 to PacketEvidenceBus.SlotItemSnapshot(4, "minecraft:air", 0)
            ),
            false, "minecraft:air", 0, 10L
        )
        // Wrong menuGen ignored
        journal.onEvidence(
            PacketEvidenceBus.ContainerContentPacketEvidence(
                "smelt:badgen", 11L, 5, 1,
                listOf(
                    PacketEvidenceBus.SlotItemSnapshot(0, "minecraft:raw_iron", 2),
                    PacketEvidenceBus.SlotItemSnapshot(1, "minecraft:coal", 1),
                    PacketEvidenceBus.SlotItemSnapshot(3, "minecraft:air", 0),
                    PacketEvidenceBus.SlotItemSnapshot(4, "minecraft:air", 0)
                ),
                "minecraft:air", 0, 99L
            )
        )
        assertFalse(journal.getOperation(load.opId).settled)

        journal.onEvidence(
            PacketEvidenceBus.ContainerContentPacketEvidence(
                "smelt:ok", 12L, 5, 2,
                listOf(
                    PacketEvidenceBus.SlotItemSnapshot(0, "minecraft:raw_iron", 2),
                    PacketEvidenceBus.SlotItemSnapshot(1, "minecraft:coal", 1),
                    PacketEvidenceBus.SlotItemSnapshot(3, "minecraft:air", 0),
                    PacketEvidenceBus.SlotItemSnapshot(4, "minecraft:air", 0)
                ),
                "minecraft:air", 0, 2L
            )
        )
        assertEquals(EffectsState.CONFIRMED, journal.getOperation(load.opId).effects)

        // Missing collect packet stays UNKNOWN and is exported
        val collect = journal.beginMenuDeltaOp(
            OperationJournal.OpKind.SMELT_COLLECT, "job-smelt", "s2", furnace, 5, 3,
            "minecraft:iron_ingot", 2, 200L,
            mapOf(
                2 to PacketEvidenceBus.SlotItemSnapshot(2, "minecraft:iron_ingot", 2),
                3 to PacketEvidenceBus.SlotItemSnapshot(3, "minecraft:air", 0)
            ),
            "minecraft:air", 0, "minecraft:overworld", listOf(furnace), 2L
        )
        journal.markTransferClickIssued(collect.opId, true)
        journal.setMenuClickExpectedDelta(
            collect.opId,
            mapOf(
                2 to PacketEvidenceBus.SlotItemSnapshot(2, "minecraft:air", 0),
                3 to PacketEvidenceBus.SlotItemSnapshot(3, "minecraft:iron_ingot", 2)
            ),
            false, "minecraft:air", 0, 200L
        )
        journal.markOpMissingTimeout(collect.opId, 235L, "timeout")
        assertEquals(EffectsState.UNKNOWN, journal.getOperation(collect.opId).effects)
        assertTrue(journal.exportUnresolvedRecords().any { it.opId() == collect.opId })
    }

    @Test
    fun `eat requires both slot consumption and PlayerHealthFoodEvidence gain`() {
        val journal = OperationJournal()
        val op = journal.beginEatOp(
            "job-eat", "e1", "minecraft:overworld", "minecraft:bread", 36, 3,
            10, 14.0f, 1.0f, 10L
        )
        journal.markTransferClickIssued(op.opId, true)

        // Unchanged slot resend + unchanged health/food MUST NOT confirm
        journal.onEvidence(
            PacketEvidenceBus.ContainerSlotPacketEvidence("eat:same", 11L, 0, 1, 36, "minecraft:bread", 3, 0L)
        )
        journal.onEvidence(
            PacketEvidenceBus.PlayerHealthFoodEvidence("hf:same", 11L, 14.0f, 10, 1.0f)
        )
        assertEquals(EffectsState.UNKNOWN, journal.getOperation(op.opId).effects)

        // Slot decrease alone MUST NOT confirm
        journal.onEvidence(
            PacketEvidenceBus.ContainerSlotPacketEvidence("eat:dec", 12L, 0, 2, 36, "minecraft:bread", 2, 0L)
        )
        assertEquals(EffectsState.UNKNOWN, journal.getOperation(op.opId).effects)
        assertFalse(journal.getOperation(op.opId).settled)

        // Matching PlayerHealthFoodEvidence gain settles EAT
        journal.onEvidence(
            PacketEvidenceBus.PlayerHealthFoodEvidence("hf:gain", 13L, 14.0f, 15, 7.0f)
        )
        val rec = journal.getOperation(op.opId)
        assertEquals(EffectsState.CONFIRMED, rec.effects)
        assertEquals(EvidenceSource.SERVER_INBOUND_PACKET, rec.evidenceSource)
        assertTrue(rec.slotConsumedConfirmed)
        assertTrue(rec.healthFoodConfirmed)
        assertTrue(rec.settled)

        // Bowl food replacement + always-edible golden apple path (healthFoodIncrease not required)
        val gapple = journal.beginEatOp(
            "job-eat-ga", "e2", "minecraft:overworld", "minecraft:golden_apple", 37, 1,
            20, 20.0f, 20.0f, false, 20L
        )
        journal.markTransferClickIssued(gapple.opId, true)
        journal.onEvidence(
            PacketEvidenceBus.PlayerHealthFoodEvidence("hf:ga", 21L, 20.0f, 20, 20.0f)
        )
        assertFalse(journal.getOperation(gapple.opId).settled)
        journal.onEvidence(
            PacketEvidenceBus.ContainerSlotPacketEvidence("eat:ga", 22L, 0, 1, 37, "minecraft:air", 0, 0L)
        )
        assertEquals(EffectsState.CONFIRMED, journal.getOperation(gapple.opId).effects)
    }

    @Test
    fun `attack_entity and use_entity ignore entityId -1 events and verify exact target and attacker ids`() {
        val journal = OperationJournal()
        val atk = journal.beginAttackEntityOp(
            "job-atk", "a1", "minecraft:overworld", 42, null, "minecraft:zombie", 7, 10L
        )
        journal.markTransferClickIssued(atk.opId, true)

        // ClientboundEntityEventPacket stores entityId=-1; MUST NOT falsely confirm
        journal.onEvidence(
            PacketEvidenceBus.EntityEventEvidence("ev:neg1", 11L, "entity_event", -1, 2, -1, -1, -1, emptyList())
        )
        // Damage by a different attacker (cause=99 != companion=7) MUST NOT confirm
        journal.onEvidence(
            PacketEvidenceBus.EntityEventEvidence("ev:other_atk", 11L, "damage", 42, 0, 1, 99, 99, emptyList())
        )
        // remove_entities alone MUST NOT falsely confirm attack
        journal.onEvidence(
            PacketEvidenceBus.EntityEventEvidence("ev:rem", 11L, "remove_entities", -1, 0, -1, -1, -1, listOf(42))
        )
        assertEquals(EffectsState.UNKNOWN, journal.getOperation(atk.opId).effects)
        assertFalse(journal.getOperation(atk.opId).settled)

        // Matching damage packet from companion entityId=7 confirms
        journal.onEvidence(
            PacketEvidenceBus.EntityEventEvidence("ev:ok", 12L, "damage", 42, 0, 1, 7, 7, emptyList())
        )
        assertEquals(EffectsState.CONFIRMED, journal.getOperation(atk.opId).effects)
        assertTrue(journal.getOperation(atk.opId).entityDamageConfirmed)

        // USE_ENTITY ignores entityId=-1, confirms on ContainerOpenEvidence
        val use = journal.beginUseEntityOp(
            "job-use-ent", "u1", "minecraft:overworld", 55, null, "minecraft:villager", 7, 36, "minecraft:air", 0, 20L
        )
        journal.markTransferClickIssued(use.opId, true)
        journal.onEvidence(
            PacketEvidenceBus.EntityEventEvidence("ue:neg1", 21L, "entity_event", -1, 12, -1, -1, -1, emptyList())
        )
        assertFalse(journal.getOperation(use.opId).settled)
        journal.onEvidence(PacketEvidenceBus.ContainerOpenEvidence("ue:open", 22L, 8, 3L))
        assertEquals(EffectsState.CONFIRMED, journal.getOperation(use.opId).effects)
    }

    @Test
    fun `sleep filters SleepStateEvidence by companion entityId and mount dismount verify passenger membership`() {
        val journal = OperationJournal()
        val bed = BlockPosDto(2, 64, 5)
        val sleep = journal.beginSleepOp("job-sleep", "sl1", "minecraft:overworld", bed, 101, 10L)
        journal.markTransferClickIssued(sleep.opId, true)

        // Another entity sleeping MUST be ignored
        journal.onEvidence(PacketEvidenceBus.SleepStateEvidence("sl:other", 11L, 202, Pose.SLEEPING, true))
        // Companion standing MUST NOT confirm sleep
        journal.onEvidence(PacketEvidenceBus.SleepStateEvidence("sl:stand", 11L, 101, Pose.STANDING, false))
        assertEquals(EffectsState.UNKNOWN, journal.getOperation(sleep.opId).effects)
        assertFalse(journal.getOperation(sleep.opId).settled)

        // Companion sleeping confirms
        journal.onEvidence(PacketEvidenceBus.SleepStateEvidence("sl:ok", 12L, 101, Pose.SLEEPING, true))
        assertEquals(EffectsState.CONFIRMED, journal.getOperation(sleep.opId).effects)
        assertTrue(journal.getOperation(sleep.opId).sleepStateConfirmed)

        // MOUNT checks vehicleEntityId AND companionEntityId in passenger list
        val mount = journal.beginMountOp("job-m", "m1", "minecraft:overworld", 77, null, "minecraft:boat", 101, 20L)
        journal.markTransferClickIssued(mount.opId, true)
        journal.onEvidence(PacketEvidenceBus.EntityMountEvidence("m:other_veh", 21L, 88, listOf(101)))
        journal.onEvidence(PacketEvidenceBus.EntityMountEvidence("m:other_pass", 21L, 77, listOf(303)))
        assertFalse(journal.getOperation(mount.opId).settled)
        journal.onEvidence(PacketEvidenceBus.EntityMountEvidence("m:ok", 22L, 77, listOf(101)))
        assertEquals(EffectsState.CONFIRMED, journal.getOperation(mount.opId).effects)

        // DISMOUNT checks companionEntityId removed from passenger list
        val dismount = journal.beginDismountOp("job-dm", "dm1", "minecraft:overworld", 77, null, "minecraft:boat", 101, 30L)
        journal.markTransferClickIssued(dismount.opId, true)
        journal.onEvidence(PacketEvidenceBus.EntityMountEvidence("dm:still", 31L, 77, listOf(101, 303)))
        assertFalse(journal.getOperation(dismount.opId).settled)
        journal.onEvidence(PacketEvidenceBus.EntityMountEvidence("dm:ok", 32L, 77, listOf(303)))
        assertEquals(EffectsState.CONFIRMED, journal.getOperation(dismount.opId).effects)
    }

    private fun hazard(
        stopped: Boolean = false,
        alive: Boolean = true,
        health: Float = 20f,
        maxHealth: Float = 20f,
        foodLevel: Int = 20,
        canEat: Boolean = false,
        hasEdibleInInventory: Boolean = true,
        inWater: Boolean = false,
        airSupply: Int = 300,
        maxAirSupply: Int = 300,
        inLava: Boolean = false,
        onFire: Boolean = false,
        inFireBlock: Boolean = false,
        hasRecentHostileDamage: Boolean = false,
        hasNearbyHostile: Boolean = false,
        isCurrentlyEating: Boolean = false
    ) = SelfRescueController.HazardSnapshot(
        stopped, alive, health, maxHealth, foodLevel, canEat, hasEdibleInInventory,
        inWater, airSupply, maxAirSupply, inLava, onFire, inFireBlock,
        hasRecentHostileDamage, hasNearbyHostile, isCurrentlyEating
    )

    @Test
    fun `SelfRescueController enforces stop lock priority defensive-only no-attack and non-breaking retreat`() {
        val policy = SelfRescueController.RescuePolicy.defaults()

        // Owner stopped beats lava, drowning, hostile damage, and low HP
        val stoppedInLava = hazard(
            stopped = true, health = 2f, foodLevel = 2, canEat = true, inWater = true,
            airSupply = 0, inLava = true, onFire = true, inFireBlock = true,
            hasRecentHostileDamage = true, hasNearbyHostile = true, isCurrentlyEating = true
        )
        val stopDec = SelfRescueController.evaluate(stoppedInLava, policy)
        assertEquals(SelfRescueController.RescueKind.YIELDED_STOPPED, stopDec.kind())
        assertTrue(stopDec.shouldSuppressAutoAttack())

        // Lava/fire outranks drowning
        val lavaAndDrown = hazard(
            health = 2f, foodLevel = 2, canEat = true, inWater = true,
            airSupply = 0, inLava = true, onFire = true, inFireBlock = true,
            hasRecentHostileDamage = true, hasNearbyHostile = true, isCurrentlyEating = true
        )
        assertEquals(SelfRescueController.RescueKind.RETREAT_HAZARD, SelfRescueController.evaluate(lavaAndDrown, policy).kind())

        // Drowning outranks hostile damage and eating
        val drowning = hazard(
            health = 2f, foodLevel = 2, canEat = true, inWater = true,
            airSupply = 0, hasRecentHostileDamage = true, hasNearbyHostile = true, isCurrentlyEating = true
        )
        assertEquals(SelfRescueController.RescueKind.SWIM_UP, SelfRescueController.evaluate(drowning, policy).kind())

        // Recent hostile damage triggers retreat (never auto-attack)
        val hurtByMob = hazard(
            health = 2f, foodLevel = 2, canEat = true,
            hasRecentHostileDamage = true, hasNearbyHostile = true, isCurrentlyEating = true
        )
        val hurtDec = SelfRescueController.evaluate(hurtByMob, policy)
        assertEquals(SelfRescueController.RescueKind.RETREAT_HOSTILE, hurtDec.kind())
        assertTrue(hurtDec.shouldSuppressAutoAttack())

        // Hungry/low HP eats inventory food
        val hungry = hazard(health = 2f, foodLevel = 2, canEat = true)
        val eatDec = SelfRescueController.evaluate(hungry, policy)
        assertEquals(SelfRescueController.RescueKind.EAT_FOOD, eatDec.kind())
        assertTrue(eatDec.shouldSuppressAutoAttack())

        // Healthy & safe -> NONE, still suppresses auto-attack
        val safe = hazard()
        val safeDec = SelfRescueController.evaluate(safe, policy)
        assertEquals(SelfRescueController.RescueKind.NONE, safeDec.kind())
        assertTrue(safeDec.shouldSuppressAutoAttack())

        // Retreat candidate selection skips unloaded, unsafe, and protected-modifying cells
        val picked = SelfRescueController.chooseBestRetreatCandidate(
            listOf(
                SelfRescueController.RetreatCandidate(BlockPosDto(10, 64, 0), false, true, false, 100.0),
                SelfRescueController.RetreatCandidate(BlockPosDto(8, 64, 0), true, false, false, 64.0),
                SelfRescueController.RetreatCandidate(BlockPosDto(7, 64, 0), true, true, true, 49.0),
                SelfRescueController.RetreatCandidate(BlockPosDto(3, 64, 0), true, true, false, 9.0),
                SelfRescueController.RetreatCandidate(BlockPosDto(5, 64, 0), true, true, false, 25.0)
            )
        )
        assertEquals(BlockPosDto(5, 64, 0), picked)
        assertNull(
            SelfRescueController.chooseBestRetreatCandidate(
                listOf(SelfRescueController.RetreatCandidate(BlockPosDto(1, 64, 0), true, false, false, 4.0))
            )
        )
    }

    @Test
    fun `EntityAndSurvivalInteractions pure safety guards and CraftingAndSmelting menu classification`() {
        // Default refuses self, bound owner, and players; permits mobs
        assertTrue(EntityAndSurvivalInteractions.isAttackTargetRefused(false, false, true, true))
        assertTrue(EntityAndSurvivalInteractions.isAttackTargetRefused(true, true, false, true))
        assertTrue(EntityAndSurvivalInteractions.isAttackTargetRefused(true, false, false, false))
        assertFalse(EntityAndSurvivalInteractions.isAttackTargetRefused(false, false, false, false))

        assertFalse(EntityAndSurvivalInteractions.isAttackCooldownReady(0.89f, 0.9f))
        assertTrue(EntityAndSurvivalInteractions.isAttackCooldownReady(0.90f, 0.9f))

        assertTrue(EntityAndSurvivalInteractions.isFoodUseful(false, 19))
        assertFalse(EntityAndSurvivalInteractions.isFoodUseful(false, 20))
        assertTrue(EntityAndSurvivalInteractions.isFoodUseful(true, 20))

        assertTrue(EntityAndSurvivalInteractions.isSafeLandingClearance(true, false, true, false, true, false))
        assertFalse(EntityAndSurvivalInteractions.isSafeLandingClearance(false, false, true, false, true, false))
        assertFalse(EntityAndSurvivalInteractions.isSafeLandingClearance(true, true, true, false, true, false))
        assertFalse(EntityAndSurvivalInteractions.isSafeLandingClearance(true, false, true, true, true, false))
        assertFalse(EntityAndSurvivalInteractions.isSafeLandingClearance(true, false, false, false, true, false))
        assertFalse(EntityAndSurvivalInteractions.isSafeLandingClearance(true, false, true, false, true, true))

        assertTrue(CraftingAndSmelting.isKnownCraftingOrFurnaceMenu(allocateMenu(CraftingMenu::class.java)))
        assertTrue(CraftingAndSmelting.isKnownCraftingOrFurnaceMenu(allocateMenu(InventoryMenu::class.java)))
        assertTrue(CraftingAndSmelting.isKnownCraftingOrFurnaceMenu(allocateMenu(FurnaceMenu::class.java)))
        assertFalse(CraftingAndSmelting.isKnownCraftingOrFurnaceMenu(allocateMenu(ChestMenu::class.java)))
        assertFalse(CraftingAndSmelting.isKnownCraftingOrFurnaceMenu(allocateMenu(DummyModMenu::class.java)))
    }

    @Test
    fun `workstation pos match and partial post-click delta classification prevent cross-coord reuse and false cancel`() {
        val posA = BlockPosDto(1, 64, 1)
        val posB = BlockPosDto(9, 64, 1)
        assertTrue(CraftingAndSmelting.isMatchingOpenWorkstation(true, posA, posA))
        assertFalse(CraftingAndSmelting.isMatchingOpenWorkstation(true, posA, posB))
        assertFalse(CraftingAndSmelting.isMatchingOpenWorkstation(true, null, posB))
        assertFalse(CraftingAndSmelting.isMatchingOpenWorkstation(false, posA, posA))

        // Partial slot or cursor mutation after menu.clicked() MUST be classified ISSUED (not FAILED/INSUFFICIENT_STOCK)
        assertEquals(
            CraftingAndSmelting.ResultStatus.ISSUED,
            CraftingAndSmelting.classifyPostClickResult(CraftingAndSmelting.ResultStatus.FAILED, true, false)
        )
        assertEquals(
            CraftingAndSmelting.ResultStatus.ISSUED,
            CraftingAndSmelting.classifyPostClickResult(CraftingAndSmelting.ResultStatus.INSUFFICIENT_STOCK, false, true)
        )
        assertEquals(
            CraftingAndSmelting.ResultStatus.FAILED,
            CraftingAndSmelting.classifyPostClickResult(CraftingAndSmelting.ResultStatus.FAILED, false, false)
        )
        assertEquals(
            CraftingAndSmelting.ResultStatus.INSUFFICIENT_STOCK,
            CraftingAndSmelting.classifyPostClickResult(CraftingAndSmelting.ResultStatus.INSUFFICIENT_STOCK, false, false)
        )

        // When partial clear/load emits ISSUED, OperationJournal keeps it UNKNOWN until inbound sync confirms
        val journal = OperationJournal()
        val op = journal.beginMenuDeltaOp(
            OperationJournal.OpKind.CRAFT, "job-part", "c1", posA, 6, 10,
            "minecraft:stick", 4, 10L,
            mapOf(1 to PacketEvidenceBus.SlotItemSnapshot(1, "minecraft:oak_planks", 1)),
            "minecraft:air", 0, "minecraft:overworld", listOf(posA), 3L
        )
        journal.markTransferClickIssued(op.opId, true)
        journal.setMenuClickExpectedDelta(
            op.opId,
            mapOf(1 to PacketEvidenceBus.SlotItemSnapshot(1, "minecraft:air", 0)),
            true, "minecraft:oak_planks", 1, 10L
        )
        journal.markOpMissingTimeout(op.opId, 45L, "missing partial-clear sync")
        assertEquals(EffectsState.UNKNOWN, journal.getOperation(op.opId).effects)
        assertTrue(journal.exportUnresolvedRecords().any { it.opId() == op.opId })
    }

    @Test
    fun `ActionExecutor honors Stage 6 preemption metadata and Stage6StepHandler delegation`() {
        val executor = ActionExecutor(AccessPolicy(), OperationJournal())

        val unsafeTypes = listOf("craft", "smelt", "eat", "attack_entity", "use_entity", "use_item")
        for (t in unsafeTypes) {
            executor.startStep("job-p", step46("s-$t", t), 1L)
            assertFalse(executor.hasInFlightWriteStep(), "$t before issue")
            executor.stepStateForTest.actionIssued = true
            assertTrue(executor.hasInFlightWriteStep(), "$t after issue")
            executor.clearStep(null)
        }
        for (t in listOf("sleep", "mount_entity", "dismount")) {
            executor.startStep("job-p", step46("s-$t", t), 1L)
            executor.stepStateForTest.actionIssued = true
            assertFalse(executor.hasInFlightWriteStep(), "$t safe to preempt per ActionRegistry")
            executor.clearStep(null)
        }

        // Default unwired propose_opportunistic returns OPPORTUNISTIC_PENDING
        val propStep = step46("p1", "propose_opportunistic", proposalId = "prop-1")
        executor.startStep("job-prop", propStep, 1L)
        val propOut = executor.tickActiveStep(null, null, null, null, 2L)
        assertEquals(StepExecutionStatus.OPPORTUNISTIC_PENDING, propOut.status())

        // Default unwired save_memory fails honestly
        val memStep = step46("m1", "save_memory", memoryKey = "base", memorySummary = "chest here")
        executor.startStep("job-mem", memStep, 3L)
        val memOut = executor.tickActiveStep(null, null, null, null, 4L)
        assertEquals(StepExecutionStatus.FAILED, memOut.status())

        // Wired Stage6StepHandler delegates cleanly
        var capturedType: String? = null
        executor.setStage6StepHandler { _, s, _, _ ->
            capturedType = s.type()
            ActionExecutor.TickOutcome(StepExecutionStatus.SUCCEEDED, "delegated", null)
        }
        executor.startStep("job-mem", memStep, 5L)
        val delegated = executor.tickActiveStep(null, null, null, null, 6L)
        assertEquals(StepExecutionStatus.SUCCEEDED, delegated.status())
        assertEquals("save_memory", capturedType)
        assertNotNull(delegated.detail())
    }

    @Test
    fun `R4 unified click gate blocks unknown mod menus and non-storage transfers with zero clicks and scoped confirm`() {
        val (companion, inv) = newCompanionWithInventory(allocateMenu(DummyModMenu::class.java))
        val modMenu = newTrackingModMenu(inv, listOf(ItemStack(Items.IRON_INGOT, 4)))
        inv.items[0] = ItemStack(Items.DIRT, 4)
        companion.containerMenu = modMenu

        // Direct player-slot check on unknown mod menu MUST be ambiguous (zero clicks)
        val playerGate = MenuTransfers.checkMenuClickGate(companion, 1, 0, 0L, 1L, false)
        assertFalse(playerGate.allowed(), "Player-slot click in unknown mod menu must be blocked")
        assertTrue(playerGate.ambiguousSlot(), "Player-slot click in unknown mod menu must flag ambiguousSlot")

        // confirm_ambiguous=true with missing expectedMenuGen=0 MUST NOT authorize click
        val missingGenClick = MenuTransfers.executeMenuClick(companion, 0, 0, ClickType.PICKUP, 0L, 1L, true, null)
        assertFalse(missingGenClick.clicked(), "Missing expectedMenuGen must not click unknown mod menu")
        assertTrue(missingGenClick.ambiguousSlot())
        assertEquals(0, modMenu.clickCount)

        // executeTake / executePut on unknown mod menu MUST abort before first click with ambiguousSlot=true
        val takeRes = MenuTransfers.executeTake(companion, "minecraft:iron_ingot", 1)
        assertFalse(takeRes.clicked(), "executeTake on unknown mod menu must not click")
        assertTrue(takeRes.abortedBeforeClick())
        assertTrue(takeRes.ambiguousSlot())
        assertEquals(0, modMenu.clickCount)

        val putRes = MenuTransfers.executePut(companion, "minecraft:dirt", 1)
        assertFalse(putRes.clicked(), "executePut on unknown mod menu must not click")
        assertTrue(putRes.abortedBeforeClick())
        assertTrue(putRes.ambiguousSlot())
        assertEquals(0, modMenu.clickCount)

        // FurnaceMenu executeTake/executePut without scoped confirm MUST block before first click
        val furnace = newFurnaceMenu(
            inv,
            input = ItemStack(Items.RAW_IRON, 2),
            result = ItemStack(Items.IRON_INGOT, 2)
        )
        companion.containerMenu = furnace
        val furnTake = MenuTransfers.executeTake(companion, "minecraft:iron_ingot", 1)
        assertFalse(furnTake.clicked())
        assertTrue(furnTake.abortedBeforeClick())
        assertTrue(furnTake.ambiguousSlot())

        // R4 ClickType-aware gate checks on DummyModMenu & FurnaceMenu
        companion.containerMenu = modMenu
        for (ct in listOf(
            ClickType.PICKUP, ClickType.QUICK_MOVE, ClickType.SWAP,
            ClickType.THROW, ClickType.PICKUP_ALL, ClickType.QUICK_CRAFT
        )) {
            val g = MenuTransfers.checkMenuClickGate(companion, 1, 0, ct, 0L, 1L, false)
            assertFalse(g.allowed(), "modMenu $ct must be blocked")
            assertTrue(g.ambiguousSlot(), "modMenu $ct must be ambiguous")
        }
        // Stale generation MUST be rejected even with confirmAmbiguous=true
        val staleGen = MenuTransfers.checkMenuClickGate(companion, 0, 0, ClickType.PICKUP, 1L, 2L, true)
        assertFalse(staleGen.allowed())
        // Missing generation MUST stay ambiguous even with confirmAmbiguous=true
        val missingGen = MenuTransfers.checkMenuClickGate(companion, 0, 0, ClickType.PICKUP, 0L, 2L, true)
        assertFalse(missingGen.allowed())
        assertTrue(missingGen.ambiguousSlot())
        // Exact matching positive menuGen + confirmAmbiguous=true allows once
        val matchedGen = MenuTransfers.checkMenuClickGate(companion, 0, 0, ClickType.PICKUP, 2L, 2L, true)
        assertTrue(matchedGen.allowed())
        assertFalse(matchedGen.ambiguousSlot())
        // executeTake with stale/missing gen on modMenu issues zero clicks
        val staleTake = MenuTransfers.executeTake(companion, "minecraft:iron_ingot", 1, 1L, 2L, true, null)
        assertFalse(staleTake.clicked())
        assertTrue(staleTake.abortedBeforeClick())
        assertEquals(0, modMenu.clickCount)

        // FurnaceMenu: player-slot QUICK_MOVE, SWAP, THROW, PICKUP_ALL, QUICK_CRAFT, carried stack, and result slot 2
        companion.containerMenu = furnace
        for (ct in listOf(ClickType.QUICK_MOVE, ClickType.SWAP, ClickType.THROW, ClickType.PICKUP_ALL, ClickType.QUICK_CRAFT)) {
            val g = MenuTransfers.checkMenuClickGate(companion, 3, 0, ct, 0L, 1L, false)
            assertFalse(g.allowed(), "FurnaceMenu player-slot $ct must be blocked")
            assertTrue(g.ambiguousSlot(), "FurnaceMenu player-slot $ct must be ambiguous")
        }
        val resSlotGate = MenuTransfers.checkMenuClickGate(companion, 2, 0, ClickType.PICKUP, 0L, 1L, false)
        assertFalse(resSlotGate.allowed())
        assertTrue(resSlotGate.ambiguousSlot())
        // Non-player furnace input/fuel slots 0 and 1 (even where mayPickup && mayPlace) MUST require scoped confirm
        for (slot in listOf(0, 1)) {
            for (ct in listOf(ClickType.PICKUP, ClickType.QUICK_MOVE)) {
                val g = MenuTransfers.checkMenuClickGate(companion, slot, 0, ct, 0L, 1L, false)
                assertFalse(g.allowed(), "FurnaceMenu slot $slot $ct must be blocked without scoped confirm")
                assertTrue(g.ambiguousSlot(), "FurnaceMenu slot $slot $ct must flag ambiguousSlot")
            }
            val missingGenFurn = MenuTransfers.checkMenuClickGate(companion, slot, 0, ClickType.PICKUP, 0L, 1L, true)
            assertFalse(missingGenFurn.allowed())
            assertTrue(missingGenFurn.ambiguousSlot())
            val scopedFurn = MenuTransfers.checkMenuClickGate(companion, slot, 0, ClickType.PICKUP, 1L, 1L, true)
            assertTrue(scopedFurn.allowed())
        }
        setField(furnace, AbstractContainerMenu::class.java, "carried", ItemStack(Items.COBBLESTONE, 1))
        val carriedGate = MenuTransfers.checkMenuClickGate(companion, 3, 0, ClickType.PICKUP, 0L, 1L, false)
        assertFalse(carriedGate.allowed())
        assertTrue(carriedGate.ambiguousSlot())
        setField(furnace, AbstractContainerMenu::class.java, "carried", ItemStack.EMPTY)

        // Standard safe storage ChestMenu stays allowed
        val chest = allocateMenu(ChestMenu::class.java)
        initMenuLists(chest)
        val chestContainer = SimpleContainer(27)
        for (i in 0 until 27) chest.slots.add(Slot(chestContainer, i, 0, 0))
        for (i in 0 until 36) chest.slots.add(Slot(inv, i, 0, 0))
        companion.containerMenu = chest
        assertTrue(MenuTransfers.checkMenuClickGate(companion, 0, 0, ClickType.PICKUP, 0L, 1L, false).allowed())
        assertTrue(MenuTransfers.checkMenuClickGate(companion, 0, 0, ClickType.QUICK_MOVE, 0L, 1L, false).allowed())
        assertTrue(MenuTransfers.checkMenuClickGate(companion, 0, 0, ClickType.SWAP, 0L, 1L, false).allowed())

        // ActionExecutor refuses menu_click when open container origin is unknown (openContainerPos == null)
        companion.containerMenu = modMenu
        val executor = ActionExecutor(AccessPolicy(), OperationJournal())
        val mcStep = PlanStepDto(
            "mc1", "menu_click", null, null, null, null, null, null,
            null, null, null, null, null, null,
            emptyList(), emptyList(), emptyList(), null, emptyMap(),
            0, 0, "PICKUP", 1L, null, null, null, null, null, null, true,
            null, null, null, null, null, null, null, null, null, null, null, null,
            null, null, null, null
        )
        executor.startStep("job-mc", mcStep, 1L)
        val unknownOriginOut = executor.tickActiveStep(null, null, companion, null, 2L)
        assertEquals(StepExecutionStatus.PROTECTION_DENIED, unknownOriginOut.status())
        assertEquals(0, modMenu.clickCount)
    }

    @Test
    fun `R7 MenuTransfers baseline and transfer handle null itemId without NPE`() {
        val (companion, inv) = newCompanionWithInventory(allocateMenu(DummyModMenu::class.java))
        val chest = allocateMenu(ChestMenu::class.java)
        initMenuLists(chest)
        val chestContainer = SimpleContainer(27)
        chestContainer.setItem(0, ItemStack(Items.OAK_LOG, 2))
        for (i in 0 until 27) {
            chest.slots.add(Slot(chestContainer, i, 0, 0))
        }
        for (i in 0 until 36) {
            chest.slots.add(Slot(inv, i, 0, 0))
        }
        companion.containerMenu = chest

        val base = MenuTransfers.captureBaseline(companion, null)
        assertEquals(0, base.totalContainerItemCount())
        assertEquals(0, base.totalCompanionItemCount())

        val invCounts = MenuTransfers.captureInventoryMenuSlotCounts(companion, null)
        assertTrue(invCounts.values.all { it == 0 })

        val takeNull = MenuTransfers.executeTake(companion, null, 1)
        assertFalse(takeNull.clicked())
        assertTrue(takeNull.abortedBeforeClick())

        // Deterministic tag-to-concrete resolution; exact itemId never substitutes
        val counts = mapOf(
            "minecraft:oak_log" to 3,
            "minecraft:birch_log" to 2,
            "minecraft:stone" to 5
        )
        val tags = mapOf(
            "minecraft:oak_log" to setOf("minecraft:logs"),
            "minecraft:birch_log" to setOf("minecraft:logs"),
            "minecraft:stone" to setOf("minecraft:stone_bricks")
        )
        val tagAllocs = ActionExecutor.resolveConcreteAllocations(null, "#minecraft:logs", counts, tags, 4)
        assertEquals(
            listOf(
                ActionExecutor.ConcreteAllocation("minecraft:birch_log", 2),
                ActionExecutor.ConcreteAllocation("minecraft:oak_log", 2)
            ),
            tagAllocs
        )
        assertEquals(tagAllocs, ActionExecutor.resolveConcreteAllocations(null, "minecraft:logs", counts, tags, 4))
        assertEquals(emptyList<ActionExecutor.ConcreteAllocation>(), ActionExecutor.resolveConcreteAllocations(null, "#minecraft:planks", counts, tags, 4))
        assertEquals(
            emptyList<ActionExecutor.ConcreteAllocation>(),
            ActionExecutor.resolveConcreteAllocations("minecraft:spruce_log", "#minecraft:logs", counts, tags, 1)
        )
        assertEquals(
            listOf(ActionExecutor.ConcreteAllocation("minecraft:oak_log", 2)),
            ActionExecutor.resolveConcreteAllocations("minecraft:oak_log", "#minecraft:logs", counts, tags, 2)
        )
    }

    @Test
    fun `R8 ActionExecutor and SelfRescueController expose reservation ledger wiring`() {
        val ledger = ReservationLedger()
        val journal = OperationJournal()
        val executor = ActionExecutor(AccessPolicy(), journal)
        val rescue = SelfRescueController()
        executor.setReservationLedger(ledger)
        rescue.setReservationLedger(ledger)

        // Tracking getters clear cleanly on closeOpenContainer
        setField(executor, ActionExecutor::class.java, "openContainerPos", BlockPosDto(1, 64, 1))
        setField(executor, ActionExecutor::class.java, "openContainerDimension", "minecraft:overworld")
        setField(executor, ActionExecutor::class.java, "openContainerMenuGen", 5L)
        assertEquals("minecraft:overworld", executor.openContainerDimension)
        assertEquals(5L, executor.openContainerMenuGen)
        executor.closeOpenContainer(null)
        assertNull(executor.openContainerPos)
        assertNull(executor.openContainerDimension)
        assertEquals(0L, executor.openContainerMenuGen)

        // Job A reserves sole bread; SelfRescueController sees 0 available bread, apple still usable
        ledger.reserve("job-a", "minecraft:bread", 1, 1)
        val foodAvail = SelfRescueController.availableEdibleCounts(
            ledger,
            mapOf("minecraft:bread" to 1, "minecraft:apple" to 2)
        )
        assertEquals(0, foodAvail["minecraft:bread"])
        assertEquals(2, foodAvail["minecraft:apple"])

        // Pending outgoing unresolved ops reduce available counts; non-outgoing ops do not
        val unresolved = listOf(
            CompanionStore.UnresolvedOpRecord("op1", "job-a", "drop", "minecraft:iron_ingot", 3, 0, 2, "unknown", 1L, null, "minecraft:overworld", emptyList()),
            CompanionStore.UnresolvedOpRecord("op2", "job-a", "put", "minecraft:iron_ingot", 2, 0, 1, "unknown", 2L, BlockPosDto(0, 64, 0), "minecraft:overworld", emptyList()),
            CompanionStore.UnresolvedOpRecord("op3", "job-a", "take", "minecraft:iron_ingot", 5, 0, 5, "unknown", 3L, BlockPosDto(0, 64, 0), "minecraft:overworld", emptyList())
        )
        val afterPending = ActionExecutor.subtractPendingOutgoing(mapOf("minecraft:iron_ingot" to 5), unresolved)
        assertEquals(2, afterPending["minecraft:iron_ingot"])
    }

    @Test
    fun `R9 smelt await_collect_sync reports confirmed 1 of 1 in both default and strict modes before clearStep`() {
        for (allowPartial in listOf(true, false)) {
            val journal = OperationJournal()
            val executor = ActionExecutor(AccessPolicy(), journal)
            val furnacePos = BlockPosDto(6, 64, 2)
            val baseline = mapOf(
                2 to PacketEvidenceBus.SlotItemSnapshot(2, "minecraft:iron_ingot", 1),
                3 to PacketEvidenceBus.SlotItemSnapshot(3, "minecraft:air", 0)
            )
            val op = journal.beginMenuDeltaOp(
                OperationJournal.OpKind.SMELT_COLLECT, "job-r9", "s1", furnacePos, 5, 3,
                "minecraft:iron_ingot", 1, 10L, baseline,
                "minecraft:air", 0, "minecraft:overworld", listOf(furnacePos), 2L
            )
            journal.markTransferClickIssued(op.opId, true)
            journal.setMenuClickExpectedDelta(
                op.opId,
                mapOf(
                    2 to PacketEvidenceBus.SlotItemSnapshot(2, "minecraft:air", 0),
                    3 to PacketEvidenceBus.SlotItemSnapshot(3, "minecraft:iron_ingot", 1)
                ),
                false, "minecraft:air", 0, 10L
            )
            val p2 = PacketEvidenceBus.ContainerSlotPacketEvidence("r9:s2:$allowPartial", 11L, 5, 1, 2, "minecraft:air", 0, 2L)
            val p3 = PacketEvidenceBus.ContainerSlotPacketEvidence("r9:s3:$allowPartial", 11L, 5, 2, 3, "minecraft:iron_ingot", 1, 2L)
            journal.onEvidence(p2)
            journal.onEvidence(p2) // duplicate ignored
            journal.onEvidence(p3)
            journal.onEvidence(p3) // duplicate ignored
            assertEquals(EffectsState.CONFIRMED, journal.getOperation(op.opId).effects)

            val step = PlanStepDto(
                "s1", "smelt", furnacePos, null, null, null, "minecraft:iron_ingot", 1,
                allowPartial, null, null, null, null, null,
                emptyList(), emptyList(), emptyList(), null, emptyMap()
            )
            executor.startStep("job-r9", step, 10L)
            val st = executor.stepStateForTest
            st.smeltPhase = "await_collect_sync"
            st.activeOpId = op.opId
            st.actionIssued = true
            st.waitStartTick = 10L
            st.smeltLastCollectCount = 1
            st.expectedSmeltOutputItemId = "minecraft:iron_ingot"

            val out = executor.tickActiveStep(null, null, null, null, 12L)
            assertEquals(StepExecutionStatus.SUCCEEDED, out.status(), "allowPartial=$allowPartial detail=${out.detail()}")
            assertEquals("Confirmed smelt collect of 1 item(s)", out.detail(), "allowPartial=$allowPartial")
        }

        // Partial capacity, unrelated output, unsettled/missing packet, furnace swap mismatch, and remaining cap
        val j = OperationJournal()
        val furnacePos = BlockPosDto(6, 64, 2)
        val partialOp = j.beginMenuDeltaOp(
            OperationJournal.OpKind.SMELT_COLLECT, "job-cap", "s1", furnacePos, 5, 3,
            "minecraft:iron_ingot", 4, 10L,
            mapOf(
                2 to PacketEvidenceBus.SlotItemSnapshot(2, "minecraft:iron_ingot", 4),
                3 to PacketEvidenceBus.SlotItemSnapshot(3, "minecraft:air", 0)
            ),
            "minecraft:air", 0, "minecraft:overworld", listOf(furnacePos), 2L
        )
        j.markTransferClickIssued(partialOp.opId, true)
        j.setMenuClickExpectedDelta(
            partialOp.opId,
            mapOf(
                2 to PacketEvidenceBus.SlotItemSnapshot(2, "minecraft:iron_ingot", 2),
                3 to PacketEvidenceBus.SlotItemSnapshot(3, "minecraft:iron_ingot", 2)
            ),
            false, "minecraft:air", 0, 10L
        )
        // Missing packet (UNKNOWN) -> 0
        assertEquals(0, ActionExecutor.computeConfirmedSmeltCollectDelta(j.getOperation(partialOp.opId), "minecraft:iron_ingot"))
        j.onEvidence(PacketEvidenceBus.ContainerSlotPacketEvidence("cap:s2", 11L, 5, 1, 2, "minecraft:iron_ingot", 2, 2L))
        j.onEvidence(PacketEvidenceBus.ContainerSlotPacketEvidence("cap:s3", 11L, 5, 2, 3, "minecraft:iron_ingot", 2, 2L))
        assertEquals(2, ActionExecutor.computeConfirmedSmeltCollectDelta(j.getOperation(partialOp.opId), "minecraft:iron_ingot"))
        assertEquals(1, ActionExecutor.computeConfirmedSmeltCollectDelta(j.getOperation(partialOp.opId), "minecraft:iron_ingot", 1))
        assertEquals(0, ActionExecutor.computeConfirmedSmeltCollectDelta(j.getOperation(partialOp.opId), "minecraft:gold_ingot"))

        val glassOp = j.beginMenuDeltaOp(
            OperationJournal.OpKind.SMELT_COLLECT, "job-glass", "s2", furnacePos, 6, 3,
            "minecraft:glass", 1, 20L,
            mapOf(
                2 to PacketEvidenceBus.SlotItemSnapshot(2, "minecraft:glass", 1),
                3 to PacketEvidenceBus.SlotItemSnapshot(3, "minecraft:air", 0)
            ),
            "minecraft:air", 0, "minecraft:overworld", listOf(furnacePos), 3L
        )
        j.markTransferClickIssued(glassOp.opId, true)
        j.setMenuClickExpectedDelta(
            glassOp.opId,
            mapOf(
                2 to PacketEvidenceBus.SlotItemSnapshot(2, "minecraft:air", 0),
                3 to PacketEvidenceBus.SlotItemSnapshot(3, "minecraft:glass", 1)
            ),
            false, "minecraft:air", 0, 20L
        )
        j.onEvidence(PacketEvidenceBus.ContainerSlotPacketEvidence("gl:s2", 21L, 6, 1, 2, "minecraft:air", 0, 3L))
        j.onEvidence(PacketEvidenceBus.ContainerSlotPacketEvidence("gl:s3", 21L, 6, 2, 3, "minecraft:glass", 1, 3L))
        assertEquals(0, ActionExecutor.computeConfirmedSmeltCollectDelta(j.getOperation(glassOp.opId), "minecraft:iron_ingot"))

        // Partial await_collect_sync with allowPartial=false reports INSUFFICIENT_STOCK 2/4
        val execStrict = ActionExecutor(AccessPolicy(), j)
        val stepStrict = PlanStepDto(
            "s1", "smelt", furnacePos, null, null, null, "minecraft:iron_ingot", 4,
            false, null, null, null, null, null,
            emptyList(), emptyList(), emptyList(), null, emptyMap()
        )
        execStrict.startStep("job-cap", stepStrict, 10L)
        val stStrict = execStrict.stepStateForTest
        stStrict.smeltPhase = "await_collect_sync"
        stStrict.activeOpId = partialOp.opId
        stStrict.actionIssued = true
        stStrict.waitStartTick = 10L
        stStrict.expectedSmeltOutputItemId = "minecraft:iron_ingot"
        val strictOut = execStrict.tickActiveStep(null, null, null, null, 12L)
        assertEquals(StepExecutionStatus.INSUFFICIENT_STOCK, strictOut.status())
        assertEquals("Smelted only 2/4", strictOut.detail())

        // Cooking phase detects furnace reopen/swap via menuGen mismatch without clicking
        val bus = PacketEvidenceBus(false)
        val execSwap = ActionExecutor(AccessPolicy(), j)
        execSwap.setRuntimeContext(bus) { false }
        execSwap.startStep("job-swap", stepStrict, 30L)
        val stSwap = execSwap.stepStateForTest
        stSwap.smeltPhase = "cooking"
        stSwap.activeSmeltPos = furnacePos
        setField(execSwap, ActionExecutor::class.java, "openContainerPos", furnacePos)
        setField(execSwap, ActionExecutor::class.java, "openContainerMenuGen", 2L)
        val swapOut = execSwap.tickActiveStep(null, null, null, null, 31L)
        assertEquals(StepExecutionStatus.FAILED, swapOut.status())
        assertTrue(swapOut.detail().contains("changed/reopened"))
    }

    @Test
    fun `B2 CompanionPlayer unified facing handles wrap, bounded step, immediate small turn, owner protection, and gait`() {
        val (companion, _) = newCompanionWithInventory(allocateMenu(InventoryMenu::class.java))
        setField(companion, Entity::class.java, "position", Vec3(0.0, 64.0, 0.0))
        setField(companion, Entity::class.java, "eyeHeight", 1.62f)
        setField(companion, LivingEntity::class.java, "walkAnimation", net.minecraft.world.entity.WalkAnimationState())
        companion.yRot = 0.0f
        companion.yHeadRot = 0.0f
        companion.yBodyRot = 0.0f
        companion.xRot = 0.0f
        companion.tickCount = 10

        // 1. Small turns (< 5 deg and < 40 deg) snap cleanly in 1 tick with no extra delay
        assertTrue(companion.stepFacingToward(3.0f, -4.0f))
        assertEquals(3.0f, companion.yRot, 0.001f)
        assertEquals(-4.0f, companion.xRot, 0.001f)
        assertEquals(3.0f, companion.yHeadRot, 0.001f)
        assertEquals(CompanionPlayer.FacingOwner.AIM, companion.lastFacingOwner)

        companion.yRot = 0.0f
        companion.xRot = 0.0f
        assertTrue(companion.stepFacingToward(25.0f, 15.0f))
        assertEquals(25.0f, companion.yRot, 0.001f)
        assertEquals(15.0f, companion.xRot, 0.001f)

        // 2. Bounded yaw 40 deg/tick & pitch 30 deg/tick convergence
        companion.yRot = 0.0f
        companion.yBodyRot = 0.0f
        companion.xRot = 0.0f
        assertFalse(companion.stepFacingToward(100.0f, 75.0f))
        assertEquals(40.0f, companion.yRot, 0.001f)
        assertEquals(30.0f, companion.xRot, 0.001f)
        assertFalse(companion.stepFacingToward(100.0f, 75.0f))
        assertEquals(80.0f, companion.yRot, 0.001f)
        assertEquals(60.0f, companion.xRot, 0.001f)
        assertTrue(companion.stepFacingToward(100.0f, 75.0f))
        assertEquals(100.0f, companion.yRot, 0.001f)
        assertEquals(75.0f, companion.xRot, 0.001f)
        assertTrue(companion.isFacingWithin(100.0f, 75.0f, 5.0f))

        // 44 deg delta strictly obeys 40 deg/tick cap while reporting convergence within 5 deg snap tolerance
        companion.yRot = 0.0f
        companion.xRot = 0.0f
        assertTrue(companion.stepFacingToward(44.0f, 0.0f))
        assertEquals(40.0f, companion.yRot, 0.001f)
        assertTrue(companion.isFacingWithin(44.0f, 0.0f, CompanionPlayer.FACING_SNAP_DEG))

        // 3. +-180 deg shortest-angle wrap
        companion.yRot = 170.0f
        companion.yBodyRot = 170.0f
        companion.xRot = 0.0f
        assertTrue(companion.stepFacingToward(-170.0f, 0.0f))
        assertEquals(-170.0f, companion.yRot, 0.001f)

        companion.yRot = 170.0f
        companion.yBodyRot = 170.0f
        assertFalse(companion.stepFacingToward(-130.0f, 0.0f))
        assertEquals(-150.0f, companion.yRot, 0.001f)
        assertTrue(companion.stepFacingToward(-130.0f, 0.0f))
        assertEquals(-130.0f, companion.yRot, 0.001f)

        // 4. Pitch clamping to [-90, 90]
        assertEquals(90.0f, CompanionPlayer.stepPitchToward(75.0f, 120.0f, CompanionPlayer.MAX_PITCH_STEP_DEG), 0.001f)
        assertEquals(-90.0f, CompanionPlayer.stepPitchToward(-75.0f, -120.0f, CompanionPlayer.MAX_PITCH_STEP_DEG), 0.001f)

        // 5. Facing owner prevents MOVEMENT from stomping active AIM on the same tick; SELF_RESCUE overrides; next tick allows MOVEMENT
        companion.tickCount = 20
        companion.yRot = 0.0f
        companion.xRot = 0.0f
        assertTrue(companion.stepFacingToward(20.0f, -25.0f, CompanionPlayer.FacingOwner.AIM))
        companion.setMovementIntent(0.2, 0.0, false, false, 90.0f, 0.0f)
        assertEquals(20.0f, companion.yRot, 0.001f, "MOVEMENT must not stomp active AIM on same tick")
        assertEquals(-25.0f, companion.xRot, 0.001f, "MOVEMENT pitch=0 must not stomp active AIM pitch on same tick")
        assertEquals(CompanionPlayer.FacingOwner.AIM, companion.lastFacingOwner)

        assertTrue(companion.stepFacingToward(15.0f, 0.0f, CompanionPlayer.FacingOwner.SELF_RESCUE))
        assertEquals(15.0f, companion.yRot, 0.001f)
        assertEquals(CompanionPlayer.FacingOwner.SELF_RESCUE, companion.lastFacingOwner)

        companion.tickCount = 21
        assertTrue(companion.stepFacingToward(20.0f, -25.0f, CompanionPlayer.FacingOwner.AIM))
        companion.tickCount = 22
        companion.setMovementIntent(0.2, 0.0, false, false, 40.0f, 0.0f)
        assertEquals(40.0f, companion.yRot, 0.001f)
        assertEquals(CompanionPlayer.FacingOwner.MOVEMENT, companion.lastFacingOwner)

        // 6. Vec3 target facing & tolerance check
        companion.yRot = 0.0f
        companion.yBodyRot = 0.0f
        companion.xRot = 0.0f
        val eastTarget = Vec3(5.0, 65.62, 0.0)
        assertFalse(companion.stepFacingToward(eastTarget)) // yaw target is -90 -> steps to -40
        assertEquals(-40.0f, companion.yRot, 0.001f)
        assertFalse(companion.isFacingWithin(eastTarget, 5.0f))
        assertFalse(companion.stepFacingToward(eastTarget)) // -80
        assertTrue(companion.stepFacingToward(eastTarget)) // -90
        assertTrue(companion.isFacingWithin(eastTarget, 5.0f))

        // 7. Walk gait smoothly tracks actual horizontal displacement and ignores sub-threshold noise
        assertEquals(0.0f, CompanionPlayer.computeGaitDisplacement(0.0, 0.0), 0.0001f)
        assertEquals(0.0f, CompanionPlayer.computeGaitDisplacement(1e-5, -1e-5), 0.0001f)
        assertEquals(0.25f, CompanionPlayer.computeGaitDisplacement(0.15, 0.20), 0.0001f)
        assertEquals(0.0f, companion.walkAnimation.speed(), 0.0001f)
        val applyGait = CompanionPlayer::class.java.getDeclaredMethod(
            "applyWalkGaitFromDisplacement", Double::class.javaPrimitiveType, Double::class.javaPrimitiveType
        ).apply { isAccessible = true }
        applyGait.invoke(companion, 0.25, 0.0)
        val movingSpeed = companion.walkAnimation.speed()
        assertTrue(movingSpeed > 0.3f, "Expected positive walkAnimation speed after horizontal displacement, got $movingSpeed")
        applyGait.invoke(companion, 0.0, 0.0)
        assertTrue(companion.walkAnimation.speed() < movingSpeed, "Expected walkAnimation speed to decay when stationary")
    }

    @Test
    fun `B2 releaseAutonomousMovement and stopAllAutonomousInput preserve trackedVy and knockback while halting inputs`() {
        val (companion, _) = newCompanionWithInventory(allocateMenu(InventoryMenu::class.java))
        setField(companion, LivingEntity::class.java, "useItem", ItemStack.EMPTY)
        setField(companion, Entity::class.java, "vehicle", null)

        val trackedVyField = CompanionPlayer::class.java.getDeclaredField("trackedVy").apply { isAccessible = true }
        val hasMoveField = CompanionPlayer::class.java.getDeclaredField("hasMovementInput").apply { isAccessible = true }
        val desiredXField = CompanionPlayer::class.java.getDeclaredField("desiredVelX").apply { isAccessible = true }
        val desiredZField = CompanionPlayer::class.java.getDeclaredField("desiredVelZ").apply { isAccessible = true }
        val sustainedField = CompanionPlayer::class.java.getDeclaredField("sustainedUseActive").apply { isAccessible = true }

        // Simulate jump-handoff with upward trackedVy, knockback deltaMovement, sustained use, mounted intent, and AIM facing
        companion.setMovementIntent(0.25, -0.15, true, true, true, false, false, true, 12.0f, -10.0f)
        companion.stepFacingToward(12.0f, -10.0f, CompanionPlayer.FacingOwner.AIM)
        companion.setMountedIntent(1.0f, 0.0f, true, false, true, false, 12.0f)
        sustainedField.setBoolean(companion, true)
        trackedVyField.setDouble(companion, 0.42)
        val knockback = Vec3(0.35, 0.22, -0.18)
        companion.deltaMovement = knockback

        companion.releaseAutonomousMovement()
        assertFalse(hasMoveField.getBoolean(companion))
        assertEquals(0.0, desiredXField.getDouble(companion))
        assertEquals(0.0, desiredZField.getDouble(companion))
        assertFalse(companion.isSprinting)
        assertFalse(companion.isShiftKeyDown)
        assertEquals(0.42, trackedVyField.getDouble(companion), 1e-6, "releaseAutonomousMovement must preserve trackedVy")
        assertEquals(knockback, companion.deltaMovement, "releaseAutonomousMovement must not swallow knockback")
        assertTrue(companion.isSustainedItemUseActive, "releaseAutonomousMovement must preserve sustained item use")
        assertTrue(companion.hasMountedIntent(), "releaseAutonomousMovement must preserve mounted intent")
        assertEquals(CompanionPlayer.FacingOwner.AIM, companion.lastFacingOwner, "releaseAutonomousMovement must preserve AIM facing")

        // Simulate fall-stop: stopAllAutonomousInput halts horizontal, sustained use, and mounted input while keeping trackedVy & knockback
        companion.setMovementIntent(0.20, 0.20, false, true, 0.0f, 0.0f)
        trackedVyField.setDouble(companion, -0.65)
        companion.deltaMovement = knockback
        companion.stopAllAutonomousInput()
        assertFalse(hasMoveField.getBoolean(companion))
        assertEquals(0.0, desiredXField.getDouble(companion))
        assertEquals(0.0, desiredZField.getDouble(companion))
        assertFalse(companion.isSustainedItemUseActive, "stop must halt sustained item use")
        assertFalse(companion.hasMountedIntent(), "stop must halt mounted input")
        assertEquals(CompanionPlayer.FacingOwner.NONE, companion.lastFacingOwner)
        assertEquals(-0.65, trackedVyField.getDouble(companion), 1e-6, "stop must preserve falling trackedVy")
        assertEquals(knockback, companion.deltaMovement, "stop must not swallow knockback")

        // clearMovementIntent delegates to stopAllAutonomousInput with same gravity/knockback preservation
        companion.setMovementIntent(0.15, 0.0, false, false, 0.0f, 0.0f)
        trackedVyField.setDouble(companion, -0.40)
        companion.deltaMovement = knockback
        companion.clearMovementIntent()
        assertFalse(hasMoveField.getBoolean(companion))
        assertEquals(-0.40, trackedVyField.getDouble(companion), 1e-6)
        assertEquals(knockback, companion.deltaMovement)
    }

    @Test
    fun `B2 tick arbitration enforces STOP over SelfRescue over Plan over Idle and protects in-flight menu click`() {
        val log = mutableListOf<String>()

        // 1. STOP beats rescue and plan on the same tick
        val stopWinner = ServerRuntime.arbitrateTickIntent(
            true, true, false,
            { true }, { true },
            { log.add("stop") },
            { log.add("rescue"); true },
            { log.add("plan") }
        )
        assertEquals(ServerRuntime.TickIntentOwner.STOP, stopWinner)
        assertEquals(listOf("stop"), log)

        // 2. Active rescue beats plan when alive and no in-flight menu click
        log.clear()
        val rescueWinner = ServerRuntime.arbitrateTickIntent(
            false, true, false,
            { false }, { true },
            { log.add("stop") },
            { log.add("rescue"); true },
            { log.add("plan") }
        )
        assertEquals(ServerRuntime.TickIntentOwner.SELF_RESCUE, rescueWinner)
        assertEquals(listOf("rescue"), log)

        // 3. Rescue never steals an in-flight menu click
        log.clear()
        val menuWinner = ServerRuntime.arbitrateTickIntent(
            false, true, true,
            { false }, { true },
            { log.add("stop") },
            { log.add("rescue"); true },
            { log.add("plan") }
        )
        assertEquals(ServerRuntime.TickIntentOwner.PLAN, menuWinner)
        assertEquals(listOf("plan"), log)

        // 4. Stop raised during ActionControl tick beats plan and yields rescue
        log.clear()
        var stoppedNow = false
        val midTickStopWinner = ServerRuntime.arbitrateTickIntent(
            false, true, false,
            { stoppedNow }, { true },
            { log.add("stop") },
            { log.add("rescue"); false },
            { log.add("plan"); stoppedNow = true }
        )
        assertEquals(ServerRuntime.TickIntentOwner.STOP, midTickStopWinner)
        assertEquals(listOf("rescue", "plan", "stop"), log)

        // 5. No rescue & no active plan -> IDLE
        log.clear()
        val idleWinner = ServerRuntime.arbitrateTickIntent(
            false, true, false,
            { false }, { false },
            { log.add("stop") },
            { log.add("rescue"); false },
            { log.add("plan") }
        )
        assertEquals(ServerRuntime.TickIntentOwner.IDLE, idleWinner)
        assertEquals(listOf("rescue", "plan"), log)

        // 6. SelfRescueController.tick honors inFlightMenuClick=true without altering state or moving companion
        val (companion, _) = newCompanionWithInventory(allocateMenu(ChestMenu::class.java))
        setField(companion, Entity::class.java, "removalReason", null)
        @Suppress("UNCHECKED_CAST")
        val healthId = LivingEntity::class.java.getDeclaredField("DATA_HEALTH_ID").apply { isAccessible = true }
            .get(null) as EntityDataAccessor<Float>
        companion.entityData.define(healthId, 20.0f)
        val rescue = SelfRescueController()
        val deferred = rescue.tick(null, companion, AccessPolicy(), false, true, 10L)
        assertEquals(SelfRescueController.RescueKind.NONE, deferred.kind())
        assertFalse(deferred.active())
        assertTrue(deferred.detail().contains("in-flight menu click"))
        assertEquals(SelfRescueController.RescueKind.NONE, rescue.activeKind)
    }

    @Test
    fun `SelfRescueController suppresses and cancels EAT_FOOD when explicit eat plan is active while keeping hazards prioritized`() {
        val policy = SelfRescueController.RescuePolicy.defaults()

        // Starting or continuing EAT_FOOD yields when explicit eat plan is active
        val hungry = hazard(health = 10f, foodLevel = 6, canEat = true, hasEdibleInInventory = true, isCurrentlyEating = false)
        assertEquals(SelfRescueController.RescueKind.EAT_FOOD, SelfRescueController.evaluate(hungry, policy, false).kind())
        assertEquals(SelfRescueController.RescueKind.NONE, SelfRescueController.evaluate(hungry, policy, true).kind())

        val eatingNow = hazard(health = 10f, foodLevel = 6, canEat = true, hasEdibleInInventory = true, isCurrentlyEating = true)
        assertEquals(SelfRescueController.RescueKind.NONE, SelfRescueController.evaluate(eatingNow, policy, true).kind())

        // Low HP + nearby hostile still retreats even while EAT_FOOD is suppressed
        val lowHpHostile = hazard(health = 4f, foodLevel = 6, canEat = true, hasEdibleInInventory = true, hasNearbyHostile = true)
        assertEquals(SelfRescueController.RescueKind.RETREAT_HOSTILE, SelfRescueController.evaluate(lowHpHostile, policy, true).kind())

        // Drowning still triggers SWIM_UP and owner stop still beats SWIM_UP
        val drowning = hazard(health = 10f, foodLevel = 6, canEat = true, inWater = true, airSupply = 0)
        assertEquals(SelfRescueController.RescueKind.SWIM_UP, SelfRescueController.evaluate(drowning, policy, true).kind())
        val stoppedDrowning = hazard(stopped = true, health = 10f, foodLevel = 6, canEat = true, inWater = true, airSupply = 0)
        assertEquals(SelfRescueController.RescueKind.YIELDED_STOPPED, SelfRescueController.evaluate(stoppedDrowning, policy, true).kind())

        // cancelActiveRescue clears an in-progress EAT_FOOD state cleanly
        val (companion, _) = newCompanionWithInventory(allocateMenu(ChestMenu::class.java))
        val rescue = SelfRescueController()
        setField(rescue, SelfRescueController::class.java, "activeKind", SelfRescueController.RescueKind.EAT_FOOD)
        setField(rescue, SelfRescueController::class.java, "rescueStartedEating", true)
        rescue.cancelActiveRescue(companion)
        assertEquals(SelfRescueController.RescueKind.NONE, rescue.activeKind)
    }

    @Test
    fun `TerrainSnapshot and EntityAndSurvivalInteractions agree on all hazard blocks including lit vs unlit campfire`() {
        val litCampfire = net.minecraft.world.level.block.Blocks.CAMPFIRE.defaultBlockState()
            .setValue(net.minecraft.world.level.block.CampfireBlock.LIT, true)
        val unlitCampfire = net.minecraft.world.level.block.Blocks.CAMPFIRE.defaultBlockState()
            .setValue(net.minecraft.world.level.block.CampfireBlock.LIT, false)
        val litSoulCampfire = net.minecraft.world.level.block.Blocks.SOUL_CAMPFIRE.defaultBlockState()
            .setValue(net.minecraft.world.level.block.CampfireBlock.LIT, true)
        val unlitSoulCampfire = net.minecraft.world.level.block.Blocks.SOUL_CAMPFIRE.defaultBlockState()
            .setValue(net.minecraft.world.level.block.CampfireBlock.LIT, false)

        val hazards = listOf(
            net.minecraft.world.level.block.Blocks.LAVA.defaultBlockState(),
            net.minecraft.world.level.block.Blocks.FIRE.defaultBlockState(),
            net.minecraft.world.level.block.Blocks.SOUL_FIRE.defaultBlockState(),
            litCampfire,
            litSoulCampfire,
            net.minecraft.world.level.block.Blocks.MAGMA_BLOCK.defaultBlockState(),
            net.minecraft.world.level.block.Blocks.CACTUS.defaultBlockState(),
            net.minecraft.world.level.block.Blocks.SWEET_BERRY_BUSH.defaultBlockState(),
            net.minecraft.world.level.block.Blocks.WITHER_ROSE.defaultBlockState(),
            net.minecraft.world.level.block.Blocks.POWDER_SNOW.defaultBlockState()
        )
        for (st in hazards) {
            assertTrue(io.github.zhangshaozaici.geminiovo.navigation.TerrainSnapshot.isHazardBlock(st), "Expected hazard: $st")
            assertEquals(
                io.github.zhangshaozaici.geminiovo.navigation.TerrainSnapshot.isHazardBlock(st),
                EntityAndSurvivalInteractions.isHazardBlock(st),
                "Hazard mismatch for $st"
            )
            assertFalse(EntityAndSurvivalInteractions.isSafeLandingClearance(true, false, true, EntityAndSurvivalInteractions.isHazardBlock(st), true, false))
        }
        assertFalse(io.github.zhangshaozaici.geminiovo.navigation.TerrainSnapshot.isHazardBlock(unlitCampfire))
        assertFalse(EntityAndSurvivalInteractions.isHazardBlock(unlitCampfire))
        assertFalse(io.github.zhangshaozaici.geminiovo.navigation.TerrainSnapshot.isHazardBlock(unlitSoulCampfire))
        assertFalse(EntityAndSurvivalInteractions.isHazardBlock(unlitSoulCampfire))
        assertTrue(EntityAndSurvivalInteractions.isHazardBlock(null))
        assertTrue(io.github.zhangshaozaici.geminiovo.navigation.TerrainSnapshot.isHazardBlock(null))
    }

    @Test
    fun `ActionControl InventorySnapshotCache hits when unchanged and invalidates immediately on direct slot mutation`() {
        val (companion, _) = newCompanionWithInventory(allocateMenu(ChestMenu::class.java))
        val cache = io.github.zhangshaozaici.geminiovo.control.ActionControl.InventorySnapshotCache()
        val stack = ItemStack(net.minecraft.world.item.Items.OAK_LOG, 3)
        companion.inventory.items[0] = stack

        val s1 = cache.getOrBuild(companion)
        assertEquals(mapOf("minecraft:oak_log" to 3), s1.counts())
        assertEquals(1L, cache.buildCount)
        assertEquals(0L, cache.hitCount)

        val s2 = cache.getOrBuild(companion)
        assertEquals(1L, cache.buildCount)
        assertEquals(1L, cache.hitCount)
        assertEquals(s1.counts(), s2.counts())

        // Direct count mutation skipping setChanged() must STILL invalidate immediately
        stack.count = 5
        val s3 = cache.getOrBuild(companion)
        assertEquals(mapOf("minecraft:oak_log" to 5), s3.counts())
        assertEquals(2L, cache.buildCount)
    }
}
