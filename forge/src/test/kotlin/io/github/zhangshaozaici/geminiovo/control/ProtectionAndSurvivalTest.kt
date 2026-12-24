package io.github.zhangshaozaici.geminiovo.control

import io.github.zhangshaozaici.geminiovo.action.ActionRegistry
import io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer
import io.github.zhangshaozaici.geminiovo.control.SelfRescueController.DefensiveEatTickAction
import io.github.zhangshaozaici.geminiovo.control.SelfRescueController.HazardSnapshot
import io.github.zhangshaozaici.geminiovo.control.SelfRescueController.RescueKind
import io.github.zhangshaozaici.geminiovo.control.SelfRescueController.RescuePolicy
import io.github.zhangshaozaici.geminiovo.interaction.CraftingAndSmelting
import io.github.zhangshaozaici.geminiovo.interaction.CraftingAndSmelting.FuelCandidate
import io.github.zhangshaozaici.geminiovo.interaction.EntityAndSurvivalInteractions
import io.github.zhangshaozaici.geminiovo.interaction.EntityAndSurvivalInteractions.AttackOutcomeKind
import io.github.zhangshaozaici.geminiovo.interaction.EntityAndSurvivalInteractions.EffectSnapshot
import io.github.zhangshaozaici.geminiovo.interaction.EntityAndSurvivalInteractions.FoodCandidate
import io.github.zhangshaozaici.geminiovo.interaction.EntityAndSurvivalInteractions.SustainedUseAction
import io.github.zhangshaozaici.geminiovo.interaction.EntityAndSurvivalInteractions.UseEndMode
import io.github.zhangshaozaici.geminiovo.interaction.HarvestLoopPlanner
import io.github.zhangshaozaici.geminiovo.interaction.HarvestLoopPlanner.HarvestSession
import io.github.zhangshaozaici.geminiovo.interaction.HarvestLoopPlanner.ScannedTarget
import io.github.zhangshaozaici.geminiovo.interaction.HarvestLoopPlanner.SelectionKind
import io.github.zhangshaozaici.geminiovo.interaction.HarvestLoopPlanner.SlotKind
import io.github.zhangshaozaici.geminiovo.interaction.HarvestLoopPlanner.ToolAction
import io.github.zhangshaozaici.geminiovo.interaction.HarvestLoopPlanner.ToolCandidate
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanStepDto
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy
import io.github.zhangshaozaici.geminiovo.runtime.ServerRuntime
import io.github.zhangshaozaici.geminiovo.storage.CompanionStore
import net.minecraft.SharedConstants
import net.minecraft.core.Direction
import net.minecraft.nbt.CompoundTag
import net.minecraft.nbt.ListTag
import net.minecraft.nbt.NbtIo
import net.minecraft.world.InteractionHand
import net.minecraft.world.phys.AABB
import net.minecraft.world.phys.Vec3
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.BeforeAll
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.nio.file.Path
import java.util.UUID

class ProtectionAndSurvivalTest {

    companion object {
        @JvmStatic
        @BeforeAll
        fun initMcVersion() {
            SharedConstants.tryDetectVersion()
        }
    }

    @Test
    fun `AccessPolicy home zone blocks modify allows non-private containers denies private and isolates dimensions`() {
        val policy = AccessPolicy()
        val inside = BlockPosDto(5, 64, 5)
        val privateChest = BlockPosDto(6, 64, 5)
        policy.setZone("home", "minecraft:overworld", BlockPosDto(0, 60, 0), BlockPosDto(10, 70, 10))
        policy.setPrivateChest("minecraft:overworld", privateChest)

        assertTrue(policy.isBlockProtectedForModify("minecraft:overworld", inside))
        assertFalse(policy.isBlockProtectedForModify("minecraft:the_nether", inside))
        assertTrue(policy.isBlockProtectedForModify("minecraft:overworld", privateChest))

        assertEquals(AccessPolicy.ContainerAccess.ALLOWED, policy.checkContainerAccess(null, inside))
        assertEquals(AccessPolicy.ContainerAccess.PRIVATE_DENIED, policy.checkContainerAccess(null, privateChest))
    }

    @Test
    fun `CompanionStore stays v5 refuses future schema and skips clean writes`(@TempDir dir: Path) {
        val legacyTag = CompoundTag().apply {
            putInt("schemaVersion", CompanionStore.CURRENT_SCHEMA_VERSION)
            putString("worldId", "world-v5")
            putBoolean("stopped", true)
            putLong("stopGeneration", 4L)
            put("unresolvedOps", ListTag())
            put("sharedMemories", ListTag())
            put("reusableSteps", ListTag())
        }
        val loaded = CompanionStore.load(legacyTag)
        assertEquals(5, CompanionStore.CURRENT_SCHEMA_VERSION)
        assertEquals("world-v5", loaded.worldId)
        assertEquals(4L, loaded.stopGeneration)
        legacyTag.putString("stopReason", "old lock")
        val migrated = CompanionStore.load(legacyTag).save(legacyTag)
        assertFalse(migrated.contains("stopped"))
        assertFalse(migrated.contains("stopReason"))
        assertEquals(4L, migrated.getLong("stopGeneration"))
        assertFalse(loaded.isWriteBlockedByUnknownSchema)

        // Future schema v6 refuses dirtying and writing
        val v6 = CompanionStore.load(CompoundTag().apply { putInt("schemaVersion", 6) })
        assertTrue(v6.isWriteBlockedByUnknownSchema)
        assertFalse(v6.setStopHistory(1L, emptyList()))
        val targetFile = dir.resolve("v6.dat").toFile()
        v6.save(targetFile)
        assertFalse(targetFile.exists())

        // Identical writes skip dirty flag
        val fresh = CompanionStore()
        val policy = AccessPolicy().apply { setPrivateChest("minecraft:overworld", BlockPosDto(1, 64, 1)) }
        assertTrue(fresh.syncProtectionsFrom(policy))
        assertTrue(fresh.isDirty)
        val storeFile = dir.resolve("world.dat").toFile()
        fresh.save(storeFile)
        assertFalse(fresh.isDirty)
        assertTrue(storeFile.exists())
        assertFalse(fresh.syncProtectionsFrom(policy))
        assertFalse(fresh.isDirty)
        val reread = CompanionStore.load(NbtIo.readCompressed(storeFile).getCompound("data"))
        assertEquals(5, reread.loadedSchemaVersion)
    }

    @Test
    fun `ServerRuntime stop phrase parsing ignores negations and gates sync flush`() {
        assertTrue(ServerRuntime.isOwnerStopPhrase("停下"))
        assertTrue(ServerRuntime.isOwnerStopPhrase("stop mining now"))
        assertTrue(ServerRuntime.isOwnerStopPhrase("halt"))
        assertFalse(ServerRuntime.isOwnerStopPhrase("别停"))
        assertFalse(ServerRuntime.isOwnerStopPhrase("don't stop digging"))
        assertFalse(ServerRuntime.isOwnerStopPhrase("do not stop"))
        assertFalse(ServerRuntime.isOwnerStopPhrase("继续"))
        assertFalse(ServerRuntime.isOwnerStopPhrase("resume"))
        assertFalse(ServerRuntime.shouldFlushSynchronously(2L, 2L))
        assertTrue(ServerRuntime.shouldFlushSynchronously(2L, 3L))
        assertFalse(ServerRuntime.buildToolDefinitions().any { it["name"] == "resume" })
    }

    @Test
    fun `SelfRescueController never freezes without retreat suppresses combat eat and never auto-attacks`() {
        val noRetreat = SelfRescueController.noRetreatResult(RescueKind.RETREAT_HAZARD, "lava")
        assertFalse(noRetreat.active())
        assertNull(noRetreat.retreatTarget())

        val policy = RescuePolicy.defaults()
        val normalHurt = HazardSnapshot(
            false, true, 12f, 20f, 10,
            true, true, false, 300, 300,
            false, false, false,
            true, true, false
        )
        val nonCombat = SelfRescueController.evaluate(normalHurt, policy, false, false)
        assertEquals(RescueKind.RETREAT_HOSTILE, nonCombat.kind())
        assertTrue(nonCombat.shouldSuppressAutoAttack())

        // In active combat with HP > critical threshold, suppress defensive eat and retreat
        val inCombat = SelfRescueController.evaluate(normalHurt, policy, true, true)
        assertEquals(RescueKind.NONE, inCombat.kind())
        assertTrue(inCombat.shouldSuppressAutoAttack())

        // At critical HP, retreat immediately even in combat
        val critical = HazardSnapshot(
            false, true, 5f, 20f, 10,
            true, true, false, 300, 300,
            false, false, false,
            true, true, false
        )
        val critDecision = SelfRescueController.evaluate(critical, policy, true, true)
        assertEquals(RescueKind.RETREAT_HOSTILE, critDecision.kind())
        assertTrue(critDecision.shouldSuppressAutoAttack())

        val stopDecision = SelfRescueController.evaluate(critical.copy(stopped = true), policy, false, false)
        assertEquals(RescueKind.YIELDED_STOPPED, stopDecision.kind())
    }

    @Test
    fun `CraftingAndSmelting fuel helpers and food ranking prefer efficient safe choices`() {
        assertEquals(0, CraftingAndSmelting.computeFuelItemsNeeded(0, 1600))
        assertEquals(1, CraftingAndSmelting.computeFuelItemsNeeded(8, 1600))
        assertEquals(2, CraftingAndSmelting.computeFuelItemsNeeded(9, 1600))

        val fuels = listOf(
            FuelCandidate(0, "minecraft:oak_planks", 300, 1, false),
            FuelCandidate(1, "minecraft:lava_bucket", 20000, 0, true),
            FuelCandidate(2, "minecraft:coal", 1600, 2, false)
        )
        assertEquals(2, CraftingAndSmelting.selectBestFuelSlot(fuels))

        val foods = listOf(
            FoodCandidate(0, true, 8, 1.0f, 0),
            FoodCandidate(1, false, 4, 0.3f, 1),
            FoodCandidate(2, false, 8, 0.8f, 2)
        )
        assertEquals(2, EntityAndSurvivalInteractions.selectBestFoodCandidateIndex(foods))
    }

    @Test
    fun `HarvestLoopPlanner expands tags orders targets selects best tool and halts on stop`() {
        val origin = BlockPosDto(0, 64, 0)
        val scanned = listOf(
            ScannedTarget(BlockPosDto(1, 64, 0), "minecraft:stone"),
            ScannedTarget(BlockPosDto(3, 64, 0), "minecraft:oak_log"),
            ScannedTarget(BlockPosDto(1, 66, 0), "minecraft:birch_log"),
            ScannedTarget(BlockPosDto(1, 65, 0), "minecraft:oak_log")
        )
        val session = HarvestSession.create(
            origin, 6, setOf("#minecraft:logs"), HarvestLoopPlanner.ORDER_TOP_DOWN, 2, scanned, false
        ) { tag -> if (tag == "minecraft:logs") setOf("minecraft:oak_log", "minecraft:birch_log") else emptySet() }

        assertEquals(2, session.frozenTargets().size)
        assertTrue(session.truncated())
        assertEquals(BlockPosDto(1, 66, 0), session.frozenTargets()[0].pos())
        assertEquals(BlockPosDto(1, 65, 0), session.frozenTargets()[1].pos())

        val sel = session.selectNextTarget({ it == BlockPosDto(1, 65, 0) }, origin)
        assertEquals(SelectionKind.REACHABLE_HERE, sel.kind())
        assertEquals(BlockPosDto(1, 65, 0), sel.target()!!.pos())

        val tools = listOf(
            ToolCandidate(SlotKind.HOTBAR, 36, 0, "minecraft:stone_axe", 4.0, 100, 131, true, false, true),
            ToolCandidate(SlotKind.MAIN_INVENTORY, 12, -1, "minecraft:iron_axe", 6.0, 200, 250, true, false, true),
            ToolCandidate(SlotKind.MAIN_HAND, 37, 1, "minecraft:diamond_axe", 8.0, 50, 1561, true, true, true)
        )
        val pick = HarvestLoopPlanner.selectBestTool(tools, null, true)
        assertEquals(ToolAction.SELF_SWAP, pick.action())
        assertEquals("minecraft:iron_axe", pick.candidate()!!.itemId())

        session.markStopped()
        assertTrue(session.isStopped)
        assertEquals(SelectionKind.STOPPED, session.selectNextTarget({ true }, origin).kind())
    }

    @Test
    fun `SelfRescueController prioritizes drowning swim-up and picks safest farthest retreat cell`() {
        val drowning = HazardSnapshot(
            false, true, 20f, 20f, 20,
            false, false, true, 100, 300,
            false, false, false,
            false, false, false
        )
        assertEquals(RescueKind.SWIM_UP, SelfRescueController.evaluate(drowning, RescuePolicy.defaults()).kind())
        assertEquals(RescueKind.YIELDED_STOPPED, SelfRescueController.evaluate(drowning.copy(stopped = true), RescuePolicy.defaults()).kind())

        val safeFar = SelfRescueController.RetreatCandidate(BlockPosDto(5, 64, 0), true, true, false, 25.0)
        val candidates = listOf(
            SelfRescueController.RetreatCandidate(BlockPosDto(9, 64, 0), false, true, false, 81.0),
            SelfRescueController.RetreatCandidate(BlockPosDto(8, 64, 0), true, false, false, 64.0),
            SelfRescueController.RetreatCandidate(BlockPosDto(7, 64, 0), true, true, true, 49.0),
            SelfRescueController.RetreatCandidate(BlockPosDto(3, 64, 0), true, true, false, 9.0),
            safeFar
        )
        assertEquals(safeFar.pos(), SelfRescueController.chooseBestRetreatCandidate(candidates))
        assertNull(SelfRescueController.chooseBestRetreatCandidate(candidates.take(3)))
    }

    @Test
    fun `sustained item use separates natural complete release cancel hold and never turns cancel into release`() {
        // End-mode parsing and ActionRegistry validation
        assertEquals(UseEndMode.RELEASE, EntityAndSurvivalInteractions.parseUseEndMode(emptyMap()))
        assertEquals(UseEndMode.CANCEL, EntityAndSurvivalInteractions.parseUseEndMode(mapOf("end_mode" to "cancel")))
        assertEquals(UseEndMode.HOLD, EntityAndSurvivalInteractions.parseUseEndMode(mapOf("end_mode" to "hold")))
        assertEquals(UseEndMode.CANCEL, EntityAndSurvivalInteractions.parseUseEndMode(mapOf("cancel_on_end" to true)))
        assertEquals(UseEndMode.CANCEL, EntityAndSurvivalInteractions.parseUseEndMode(mapOf("release" to false)))
        assertNull(EntityAndSurvivalInteractions.parseUseEndMode(mapOf("end_mode" to "invalid")))

        fun useStep(extras: Map<String, Any>) = PlanStepDto(
            "u1", "use_item", null, null, null, null, null, null,
            null, null, null, null, null, null,
            emptyList(), emptyList(), emptyList(), null, extras
        )
        assertNull(ActionRegistry.validate(useStep(mapOf("end_mode" to "cancel"))))
        assertNull(ActionRegistry.validate(useStep(mapOf("end_mode" to "hold"))))
        assertNotNull(ActionRegistry.validate(useStep(mapOf("end_mode" to "explode"))))

        // Hold continues while ticks remain; natural completion overrides hand shrink; early stop is interrupted
        assertEquals(
            SustainedUseAction.CONTINUE,
            EntityAndSurvivalInteractions.evaluateSustainedUseTick(
                false, false, false, true, CompanionPlayer.ItemUseOutcome.IN_PROGRESS, 5L, 20, UseEndMode.RELEASE
            ).action()
        )
        assertEquals(
            SustainedUseAction.NATURAL_COMPLETE,
            EntityAndSurvivalInteractions.evaluateSustainedUseTick(
                false, true, false, false, CompanionPlayer.ItemUseOutcome.COMPLETED, 32L, 32, UseEndMode.RELEASE
            ).action()
        )
        assertEquals(
            SustainedUseAction.INTERRUPTED,
            EntityAndSurvivalInteractions.evaluateSustainedUseTick(
                false, false, false, false, CompanionPlayer.ItemUseOutcome.IN_PROGRESS, 12L, 32, UseEndMode.RELEASE
            ).action()
        )

        // End of hold routes cleanly to RELEASE vs CANCEL vs HOLD
        assertEquals(
            SustainedUseAction.RELEASE,
            EntityAndSurvivalInteractions.evaluateSustainedUseTick(
                false, false, false, true, CompanionPlayer.ItemUseOutcome.IN_PROGRESS, 20L, 20, UseEndMode.RELEASE
            ).action()
        )
        assertEquals(
            SustainedUseAction.CANCEL,
            EntityAndSurvivalInteractions.evaluateSustainedUseTick(
                false, false, false, true, CompanionPlayer.ItemUseOutcome.IN_PROGRESS, 20L, 20, UseEndMode.CANCEL
            ).action()
        )
        assertEquals(
            SustainedUseAction.FINISH_HOLD,
            EntityAndSurvivalInteractions.evaluateSustainedUseTick(
                false, false, false, true, CompanionPlayer.ItemUseOutcome.IN_PROGRESS, 20L, 20, UseEndMode.HOLD
            ).action()
        )

        // Stop, hand switch, and target invalidation MUST always CANCEL (never accidentally RELEASE)
        assertEquals(
            SustainedUseAction.CANCEL,
            EntityAndSurvivalInteractions.evaluateSustainedUseTick(
                true, false, false, true, CompanionPlayer.ItemUseOutcome.IN_PROGRESS, 20L, 20, UseEndMode.RELEASE
            ).action()
        )
        assertEquals(
            SustainedUseAction.CANCEL,
            EntityAndSurvivalInteractions.evaluateSustainedUseTick(
                false, true, false, true, CompanionPlayer.ItemUseOutcome.IN_PROGRESS, 20L, 20, UseEndMode.RELEASE
            ).action()
        )
        assertEquals(
            SustainedUseAction.CANCEL,
            EntityAndSurvivalInteractions.evaluateSustainedUseTick(
                false, false, true, true, CompanionPlayer.ItemUseOutcome.IN_PROGRESS, 20L, 20, UseEndMode.RELEASE
            ).action()
        )

        // Outcome verification rejects unconfirmed early release/eat and distinguishes blocking posture from damage
        val bowFired = EntityAndSurvivalInteractions.verifySustainedUseOutcome(
            SustainedUseAction.RELEASE, false, false, false, false, false, true, false, false, 20L, 20, "release_on_end"
        )
        assertTrue(bowFired.stepSucceeded() && bowFired.effectConfirmed())

        val underchargedRelease = EntityAndSurvivalInteractions.verifySustainedUseOutcome(
            SustainedUseAction.RELEASE, false, false, false, false, false, false, false, false, 2L, 2, "release_on_end"
        )
        assertFalse(underchargedRelease.stepSucceeded() || underchargedRelease.effectConfirmed())

        val shieldPostureOnly = EntityAndSurvivalInteractions.verifySustainedUseOutcome(
            SustainedUseAction.RELEASE, false, false, false, false, false, false, true, false, 20L, 20, "release_on_end"
        )
        assertTrue(shieldPostureOnly.stepSucceeded())
        assertFalse(shieldPostureOnly.effectConfirmed())

        val explicitCancel = EntityAndSurvivalInteractions.verifySustainedUseOutcome(
            SustainedUseAction.CANCEL, false, false, false, false, false, false, false, false, 20L, 20, "cancel_on_end"
        )
        assertTrue(explicitCancel.stepSucceeded())
        assertFalse(explicitCancel.effectConfirmed())

        assertFalse(
            EntityAndSurvivalInteractions.verifyEatOutcome(
                CompanionPlayer.ItemUseOutcome.IN_PROGRESS, false, false, false, false, false
            ).stepSucceeded()
        )
        assertTrue(
            EntityAndSurvivalInteractions.verifyEatOutcome(
                CompanionPlayer.ItemUseOutcome.COMPLETED, false, true, true, false, false
            ).effectConfirmed()
        )
        assertFalse(
            EntityAndSurvivalInteractions.hasMeaningfulEffectChange(
                mapOf("effect.minecraft.speed" to EffectSnapshot(0, 500)),
                mapOf("effect.minecraft.speed" to EffectSnapshot(0, 480)),
                20L
            )
        )
        assertTrue(
            EntityAndSurvivalInteractions.hasMeaningfulEffectChange(
                mapOf("effect.minecraft.poison" to EffectSnapshot(0, 200)),
                emptyMap(),
                32L
            )
        )
    }

    @Test
    fun `combat helpers enforce UUID target lock cooldown gating live probes footwork and hit vs shield vs miss`() {
        val targetA = UUID.randomUUID()
        val locked = EntityAndSurvivalInteractions.resolveTargetLock(targetA, null)
        assertEquals(targetA, locked.lockedUuid())
        assertFalse(locked.allowTypeFallback(), "Once locked to an entity UUID, must never fall back to entity_type")

        val initialByType = EntityAndSurvivalInteractions.resolveTargetLock(null, null)
        assertNull(initialByType.lockedUuid())
        assertTrue(initialByType.allowTypeFallback())

        val badUuid = EntityAndSurvivalInteractions.resolveTargetLock(null, "not-a-uuid")
        assertTrue(badUuid.invalidRequestedUuid())
        assertFalse(badUuid.allowTypeFallback())

        assertFalse(EntityAndSurvivalInteractions.isAttackCooldownReady(0.89f, EntityAndSurvivalInteractions.DEFAULT_MIN_ATTACK_SCALE))
        assertTrue(EntityAndSurvivalInteractions.isAttackCooldownReady(0.90f, EntityAndSurvivalInteractions.DEFAULT_MIN_ATTACK_SCALE))

        // Live aim probes track live bounding box coordinates
        val eye = Vec3(0.0, 65.62, 0.0)
        val probes1 = EntityAndSurvivalInteractions.buildEntityAimProbes(eye, AABB(2.0, 64.0, 0.0, 2.6, 65.8, 0.6), 65.5)
        val probes2 = EntityAndSurvivalInteractions.buildEntityAimProbes(eye, AABB(3.5, 64.0, 1.0, 4.1, 65.8, 1.6), 65.5)
        assertTrue(probes1.isNotEmpty() && probes2.isNotEmpty())
        assertTrue(probes1.all { it.x in 2.0..2.6 })
        assertTrue(probes2.all { it.x in 3.5..4.1 })

        // Cooldown footwork follows drifting targets, retreats when crowded, strafes in sweet spot, never sprints while using
        val follow = EntityAndSurvivalInteractions.computeCombatFootwork(0.0, 0.0, 2.9, 0.0, 0.08, 0.0, 2.7, 3.0, false, 1)
        assertEquals("follow", follow.mode())
        assertTrue(follow.shouldMove() && follow.vx() > 0.0)

        val followShielded = EntityAndSurvivalInteractions.computeCombatFootwork(0.0, 0.0, 2.9, 0.0, 0.08, 0.0, 2.8, 3.0, true, 1)
        assertFalse(followShielded.sprint())

        val retreat = EntityAndSurvivalInteractions.computeCombatFootwork(0.0, 0.0, 0.9, 0.0, 0.0, 0.0, 0.8, 3.0, false, 1)
        assertEquals("retreat", retreat.mode())
        assertTrue(retreat.vx() < 0.0)

        val strafe = EntityAndSurvivalInteractions.computeCombatFootwork(0.0, 0.0, 2.0, 0.0, 0.0, 0.0, 1.8, 3.0, false, 1)
        assertEquals("strafe", strafe.mode())
        assertTrue(strafe.vz() > 0.0)

        // Attack outcome distinguishes confirmed health/absorption damage from shielded block and miss
        val absorptionHit = EntityAndSurvivalInteractions.classifyAttackOutcome(
            true, true, true, false,
            20f, 20f, 4f, 1f, 0, 10,
            false, false, false, true, false, true, "minecraft:zombie (id=1)"
        )
        assertTrue(absorptionHit.ok() && absorptionHit.damageConfirmed())
        assertEquals(AttackOutcomeKind.DAMAGE_CONFIRMED, absorptionHit.kind())

        val shieldedBlock = EntityAndSurvivalInteractions.classifyAttackOutcome(
            true, true, true, false,
            20f, 20f, 0f, 0f, 0, 0,
            true, true, true, false, true, false, "minecraft:zombie (id=2)"
        )
        assertFalse(shieldedBlock.ok() || shieldedBlock.damageConfirmed())
        assertEquals(AttackOutcomeKind.BLOCKED_BY_SHIELD, shieldedBlock.kind())

        val missed = EntityAndSurvivalInteractions.classifyAttackOutcome(
            true, true, true, false,
            20f, 20f, 0f, 0f, 0, 0,
            false, false, false, false, false, false, "minecraft:zombie (id=3)"
        )
        assertFalse(missed.ok() || missed.damageConfirmed())
        assertEquals(AttackOutcomeKind.MISSED_OR_NO_EFFECT, missed.kind())

        val killed = EntityAndSurvivalInteractions.classifyAttackOutcome(
            true, true, false, true,
            4f, 0f, 0f, 0f, 0, 10,
            false, false, false, true, false, true, "minecraft:zombie (id=4)"
        )
        assertTrue(killed.ok() && killed.damageConfirmed())
        assertEquals(AttackOutcomeKind.KILLED_OR_REMOVED, killed.kind())
    }

    @Test
    fun `survival round 2 guards enforce i-frames explicit offhand eat boat water dismount damage block and eat watchdog`() {
        // Target invulnerability frame gate (> 10 waits instead of wasting swing/cooldown)
        assertTrue(EntityAndSurvivalInteractions.isTargetInvulnerableToMelee(20))
        assertTrue(EntityAndSurvivalInteractions.isTargetInvulnerableToMelee(11))
        assertFalse(EntityAndSurvivalInteractions.isTargetInvulnerableToMelee(10))
        assertFalse(EntityAndSurvivalInteractions.isTargetInvulnerableToMelee(0))

        // Explicit OFF_HAND eat prefers held offhand edible (slotPreference=0) over higher-nutrition hotbar food
        val offhandVsHotbar = listOf(
            FoodCandidate(-2, false, 4, 0.3f, 0),
            FoodCandidate(1, false, 8, 0.8f, 1)
        )
        assertEquals(1, EntityAndSurvivalInteractions.selectBestFoodCandidateIndex(offhandVsHotbar))
        assertEquals(0, EntityAndSurvivalInteractions.selectBestFoodCandidateIndex(offhandVsHotbar, true))

        // Boat open-water dismount helper accepts safe water and rejects void/lava/blocked headroom
        assertTrue(
            EntityAndSurvivalInteractions.isSafeBoatWaterLanding(
                false, true, true, true, false, true, false
            )
        )
        assertTrue(
            EntityAndSurvivalInteractions.isSafeBoatWaterLanding(
                false, false, true, true, false, true, false
            )
        )
        assertFalse(
            EntityAndSurvivalInteractions.isSafeBoatWaterLanding(
                false, false, false, true, false, true, false
            )
        )
        assertFalse(
            EntityAndSurvivalInteractions.isSafeBoatWaterLanding(
                true, true, false, true, false, true, false
            )
        )
        assertFalse(
            EntityAndSurvivalInteractions.isSafeBoatWaterLanding(
                false, true, true, true, false, false, false
            )
        )

        // Friendly-fire and protected-zone sweep damage guard
        assertTrue(EntityAndSurvivalInteractions.shouldBlockCompanionDamage(true, false, false, false))
        assertTrue(EntityAndSurvivalInteractions.shouldBlockCompanionDamage(false, true, false, false))
        assertTrue(EntityAndSurvivalInteractions.shouldBlockCompanionDamage(false, false, true, false))
        assertTrue(EntityAndSurvivalInteractions.shouldBlockCompanionDamage(false, false, false, true))
        assertFalse(EntityAndSurvivalInteractions.shouldBlockCompanionDamage(false, false, false, false))
        assertFalse(EntityAndSurvivalInteractions.shouldBlockCompanionDamage(null, null, AccessPolicy(), null))

        // Defensive-eat continuation guard catches offhand shield mismatch and timeout instead of soft-locking
        assertEquals(
            DefensiveEatTickAction.CONTINUE,
            SelfRescueController.evaluateDefensiveEatTick(true, InteractionHand.MAIN_HAND, InteractionHand.MAIN_HAND, 10L, 72)
        )
        assertEquals(
            DefensiveEatTickAction.FINISHED,
            SelfRescueController.evaluateDefensiveEatTick(false, null, InteractionHand.MAIN_HAND, 32L, 72)
        )
        assertEquals(
            DefensiveEatTickAction.ABORT_HAND_MISMATCH,
            SelfRescueController.evaluateDefensiveEatTick(true, InteractionHand.OFF_HAND, InteractionHand.MAIN_HAND, 1L, 72)
        )
        assertEquals(
            DefensiveEatTickAction.ABORT_TIMEOUT,
            SelfRescueController.evaluateDefensiveEatTick(true, InteractionHand.MAIN_HAND, InteractionHand.MAIN_HAND, 73L, 72)
        )
    }

    @Test
    fun `explicit tool preservation respects hand choice and reports incapable harvest conflict`() {
        val candidates = listOf(
            ToolCandidate(SlotKind.MAIN_HAND, 36, 0, "minecraft:iron_pickaxe", 6.0, 200, 250, true, false, true),
            ToolCandidate(SlotKind.HOTBAR, 37, 1, "minecraft:diamond_pickaxe", 8.0, 1500, 1561, true, false, true)
        )
        val keptNoReq = HarvestLoopPlanner.selectBestTool(candidates, null, false, "minecraft:iron_pickaxe")
        assertEquals(ToolAction.KEEP_MAIN_HAND, keptNoReq.action())
        assertEquals("explicit_tool_preserved", keptNoReq.reason())
        assertEquals("minecraft:iron_pickaxe", keptNoReq.candidate()!!.itemId())

        val keptCapable = HarvestLoopPlanner.selectBestTool(candidates, null, true, "minecraft:iron_pickaxe")
        assertEquals(ToolAction.KEEP_MAIN_HAND, keptCapable.action())
        assertEquals("explicit_tool_preserved", keptCapable.reason())
        assertEquals("minecraft:iron_pickaxe", keptCapable.candidate()!!.itemId())

        val incapableCandidates = listOf(
            ToolCandidate(SlotKind.MAIN_HAND, 36, 0, "minecraft:wooden_shovel", 2.0, 50, 59, false, false, true),
            ToolCandidate(SlotKind.HOTBAR, 37, 1, "minecraft:iron_pickaxe", 6.0, 200, 250, true, false, true)
        )
        val conflict = HarvestLoopPlanner.selectBestTool(incapableCandidates, null, true, "minecraft:wooden_shovel")
        assertEquals(ToolAction.NONE, conflict.action())
        assertNull(conflict.candidate())
        assertEquals("explicit_tool_cannot_harvest", conflict.reason())
    }

    @Test
    fun `HarvestSession isolates single-target relocation failures stops after two no-progress passes and peeks next`() {
        val origin = BlockPosDto(0, 64, 0)
        val a = BlockPosDto(1, 64, 0)
        val b = BlockPosDto(2, 64, 0)
        val c = BlockPosDto(3, 64, 0)
        val session = HarvestSession.create(
            origin,
            6,
            setOf("minecraft:oak_log"),
            HarvestLoopPlanner.ORDER_NEAREST,
            10,
            listOf(
                ScannedTarget(a, "minecraft:oak_log"),
                ScannedTarget(b, "minecraft:oak_log"),
                ScannedTarget(c, "minecraft:oak_log")
            )
        )

        session.recordRelocationFailure(a, "path_blocked")
        assertFalse(session.isStopped)
        assertEquals(HarvestLoopPlanner.TargetState.PENDING, session.targetState(a))
        assertEquals("path_blocked", session.failureReasons()[a])

        session.recordRelocationFailure(a, "path_blocked_retry")
        assertFalse(session.isStopped, "One unreachable target must not abort reachable peers")
        assertEquals(HarvestLoopPlanner.TargetState.FAILED, session.targetState(a))
        assertEquals("path_blocked_retry", session.failureReasons()[a])

        val sel = session.selectNextTarget({ it == b || it == c }, origin)
        assertEquals(SelectionKind.REACHABLE_HERE, sel.kind())
        assertEquals(b, sel.target()!!.pos())
        assertEquals(b, session.peekNextPendingTarget(a)!!.pos())
        assertEquals(c, session.peekNextPendingTarget(b)!!.pos())

        assertFalse(session.recordCompletedPassNoProgress())
        assertFalse(session.isStopped)
        assertTrue(session.recordCompletedPassNoProgress())
        assertTrue(session.isStopped)
        assertEquals(HarvestLoopPlanner.STOP_MAX_NO_PROGRESS, session.stopReason())
        assertNull(session.peekNextPendingTarget(null))
    }

    @Test
    fun `SelfRescueController DISALLOWED context never proposes clear and preserves RescueResult constructors`() {
        val disallowed = SelfRescueController.RescueClearContext.DISALLOWED
        assertFalse(disallowed.allowClear())
        assertEquals(0, disallowed.remainingBreakBudget())
        assertNull(disallowed.preferredEscapeTarget())

        val noRetreat = SelfRescueController.noRetreatResult(RescueKind.RETREAT_HAZARD, "boxed")
        assertFalse(noRetreat.active())
        assertNull(noRetreat.retreatTarget())
        assertNull(noRetreat.clearIntent())

        val r4 = SelfRescueController.RescueResult(RescueKind.RETREAT_HOSTILE, false, "none", null)
        assertNull(r4.motion())
        assertNull(r4.clearIntent())

        val r5 = SelfRescueController.RescueResult(RescueKind.RETREAT_HOSTILE, false, "none", null, null)
        assertNull(r5.clearIntent())

        val intent = SelfRescueController.RescueClearIntent(BlockPosDto(1, 65, 0), Direction.WEST)
        val r6 = SelfRescueController.RescueResult(RescueKind.RETREAT_HAZARD, true, "clear", null, null, intent)
        assertEquals(intent, r6.clearIntent())
    }

    @Test
    fun `SelfRescueController recordCompanionHurt preserves hostile threat on non-hostile env tick`() {
        val controller = SelfRescueController()
        val hostilePos = BlockPosDto(10, 64, -5)
        controller.recordCompanionHurt(100L, hostilePos, true)
        assertEquals(hostilePos, controller.lastThreatPos)

        controller.recordCompanionHurt(105L, null, false)
        assertEquals(hostilePos, controller.lastThreatPos)
        assertEquals(105L, controller.lastEnvHurtTick)

        controller.recordCompanionHurt(110L, BlockPosDto(10, 64, -5), false, "inWall")
        assertEquals(hostilePos, controller.lastThreatPos)
        assertEquals(110L, controller.lastEnvHurtTick)
    }

    @Test
    fun `SelfRescueController routes wall suffocation holds recovery hysteresis and yields to cancellation immediately`() {
        val policy = RescuePolicy.defaults()
        assertEquals(2, policy.safeRecoveryTicksRequired())

        val suffocating = HazardSnapshot(
            false, true, 18f, 20f, 20,
            false, false, false, 300, 300,
            false, false, false,
            false, false, false, true
        )
        val wallDecision = SelfRescueController.evaluate(suffocating, policy)
        assertEquals(RescueKind.RETREAT_HAZARD, wallDecision.kind())
        assertEquals("Escaping wall suffocation", wallDecision.reason())

        // Stop yields immediately even while suffocating
        val stopDecision = SelfRescueController.evaluate(suffocating.copy(stopped = true), policy)
        assertEquals(RescueKind.YIELDED_STOPPED, stopDecision.kind())

        // Recovery hysteresis requires consecutive safe ticks before releasing active retreat/swim-up
        assertTrue(SelfRescueController.shouldHoldRecovery(RescueKind.RETREAT_HAZARD, true, 1, policy.safeRecoveryTicksRequired()))
        assertFalse(SelfRescueController.shouldHoldRecovery(RescueKind.RETREAT_HAZARD, true, 2, policy.safeRecoveryTicksRequired()))
        assertTrue(SelfRescueController.shouldHoldRecovery(RescueKind.SWIM_UP, true, 1, 2))
        assertFalse(SelfRescueController.shouldHoldRecovery(RescueKind.RETREAT_HAZARD, false, 1, 2))
        assertFalse(SelfRescueController.shouldHoldRecovery(RescueKind.EAT_FOOD, true, 1, 2))
        assertFalse(SelfRescueController().needsDecisionForTrappedHazard())
    }

    private fun HazardSnapshot.copy(stopped: Boolean): HazardSnapshot = HazardSnapshot(
        stopped, alive, health, maxHealth, foodLevel,
        canEat, hasEdibleInInventory, inWater,
        airSupply, maxAirSupply, inLava, onFire,
        inFireBlock, hasRecentHostileDamage,
        hasNearbyHostile, isCurrentlyEating, inWall
    )
}
