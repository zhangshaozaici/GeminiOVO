package io.github.zhangshaozaici.geminiovo.control

import io.github.zhangshaozaici.geminiovo.control.SelfRescueController.HazardSnapshot
import io.github.zhangshaozaici.geminiovo.control.SelfRescueController.RescueKind
import io.github.zhangshaozaici.geminiovo.control.SelfRescueController.RescuePolicy
import io.github.zhangshaozaici.geminiovo.interaction.CraftingAndSmelting
import io.github.zhangshaozaici.geminiovo.interaction.CraftingAndSmelting.FuelCandidate
import io.github.zhangshaozaici.geminiovo.interaction.EntityAndSurvivalInteractions
import io.github.zhangshaozaici.geminiovo.interaction.EntityAndSurvivalInteractions.FoodCandidate
import io.github.zhangshaozaici.geminiovo.interaction.HarvestLoopPlanner
import io.github.zhangshaozaici.geminiovo.interaction.HarvestLoopPlanner.HarvestSession
import io.github.zhangshaozaici.geminiovo.interaction.HarvestLoopPlanner.ScannedTarget
import io.github.zhangshaozaici.geminiovo.interaction.HarvestLoopPlanner.SelectionKind
import io.github.zhangshaozaici.geminiovo.interaction.HarvestLoopPlanner.SlotKind
import io.github.zhangshaozaici.geminiovo.interaction.HarvestLoopPlanner.ToolAction
import io.github.zhangshaozaici.geminiovo.interaction.HarvestLoopPlanner.ToolCandidate
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy
import io.github.zhangshaozaici.geminiovo.runtime.ServerRuntime
import io.github.zhangshaozaici.geminiovo.storage.CompanionStore
import net.minecraft.nbt.CompoundTag
import net.minecraft.nbt.ListTag
import net.minecraft.nbt.NbtIo
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.nio.file.Path

class ProtectionAndSurvivalTest {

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
    fun `CompanionStore stays v5 ignores legacy keys refuses future schema and skips clean writes`(@TempDir dir: Path) {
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
        assertTrue(loaded.isStopped)
        assertFalse(loaded.isWriteBlockedByUnknownSchema)
        val saved = loaded.save(CompoundTag())
        assertFalse(saved.contains("unresolvedOps"))
        assertFalse(saved.contains("sharedMemories"))
        assertFalse(saved.contains("reusableSteps"))

        // Future schema v6 refuses dirtying and writing
        val v6 = CompanionStore.load(CompoundTag().apply { putInt("schemaVersion", 6) })
        assertTrue(v6.isWriteBlockedByUnknownSchema)
        assertFalse(v6.setStopState(true, 1L, "blocked", emptyList()))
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
    fun `ServerRuntime stop phrase parsing ignores negations clears stale stop lock and gates sync flush`() {
        assertTrue(ServerRuntime.isOwnerStopPhrase("停下"))
        assertTrue(ServerRuntime.isOwnerStopPhrase("stop mining now"))
        assertTrue(ServerRuntime.isOwnerStopPhrase("halt"))
        assertFalse(ServerRuntime.isOwnerStopPhrase("别停"))
        assertFalse(ServerRuntime.isOwnerStopPhrase("don't stop digging"))
        assertFalse(ServerRuntime.isOwnerStopPhrase("do not stop"))
        assertTrue(ServerRuntime.isOwnerResumePhrase("继续"))
        assertTrue(ServerRuntime.isOwnerResumePhrase("resume"))

        assertFalse(ServerRuntime.shouldKeepStoppedOnStartup(true))
        assertFalse(ServerRuntime.shouldKeepStoppedOnStartup(false))
        assertFalse(ServerRuntime.shouldFlushSynchronously(false, 2L, false, 2L))
        assertTrue(ServerRuntime.shouldFlushSynchronously(false, 2L, true, 3L))
        assertTrue(ServerRuntime.shouldFlushSynchronously(true, 3L, false, 3L))
    }

    @Test
    fun `SelfRescueController never freezes without retreat suppresses combat eat and never auto-attacks`() {
        val noRetreat = SelfRescueController.noRetreatResult(RescueKind.RETREAT_HAZARD, "lava")
        assertFalse(noRetreat.active())
        assertNull(noRetreat.retreatTarget())

        val policy = RescuePolicy.defaults()
        val normalHurt = HazardSnapshot(
            stopped = false, alive = true, health = 12f, maxHealth = 20f, foodLevel = 10,
            canEat = true, hasEdibleInInventory = true, inWater = false, airSupply = 300, maxAirSupply = 300,
            inLava = false, onFire = false, inFireBlock = false,
            hasRecentHostileDamage = true, hasNearbyHostile = true, isCurrentlyEating = false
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
            stopped = false, alive = true, health = 5f, maxHealth = 20f, foodLevel = 10,
            canEat = true, hasEdibleInInventory = true, inWater = false, airSupply = 300, maxAirSupply = 300,
            inLava = false, onFire = false, inFireBlock = false,
            hasRecentHostileDamage = true, hasNearbyHostile = true, isCurrentlyEating = false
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
            stopped = false, alive = true, health = 20f, maxHealth = 20f, foodLevel = 20,
            canEat = false, hasEdibleInInventory = false, inWater = true, airSupply = 100, maxAirSupply = 300,
            inLava = false, onFire = false, inFireBlock = false,
            hasRecentHostileDamage = false, hasNearbyHostile = false, isCurrentlyEating = false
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

    private fun HazardSnapshot.copy(stopped: Boolean): HazardSnapshot = HazardSnapshot(
        stopped = stopped, alive = alive, health = health, maxHealth = maxHealth, foodLevel = foodLevel,
        canEat = canEat, hasEdibleInInventory = hasEdibleInInventory, inWater = inWater,
        airSupply = airSupply, maxAirSupply = maxAirSupply, inLava = inLava, onFire = onFire,
        inFireBlock = inFireBlock, hasRecentHostileDamage = hasRecentHostileDamage,
        hasNearbyHostile = hasNearbyHostile, isCurrentlyEating = isCurrentlyEating
    )
}
