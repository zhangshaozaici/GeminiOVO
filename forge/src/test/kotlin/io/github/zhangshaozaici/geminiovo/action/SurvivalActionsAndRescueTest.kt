package io.github.zhangshaozaici.geminiovo.action

import io.github.zhangshaozaici.geminiovo.control.SelfRescueController
import io.github.zhangshaozaici.geminiovo.evidence.OperationJournal
import io.github.zhangshaozaici.geminiovo.evidence.PacketEvidenceBus
import io.github.zhangshaozaici.geminiovo.interaction.CraftingAndSmelting
import io.github.zhangshaozaici.geminiovo.interaction.EntityAndSurvivalInteractions
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.EffectsState
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.EvidenceSource
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanStepDto
import io.github.zhangshaozaici.geminiovo.planning.ReservationLedger
import io.github.zhangshaozaici.geminiovo.planning.StepExecutionStatus
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy
import io.github.zhangshaozaici.geminiovo.storage.CompanionStore
import net.minecraft.SharedConstants
import net.minecraft.core.registries.BuiltInRegistries
import net.minecraft.server.Bootstrap
import net.minecraft.world.entity.Pose
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.BeforeAll
import org.junit.jupiter.api.Test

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

        private fun setField(target: Any, owner: Class<*>, name: String, value: Any?) {
            owner.getDeclaredField(name).apply { isAccessible = true }.set(target, value)
        }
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
}
