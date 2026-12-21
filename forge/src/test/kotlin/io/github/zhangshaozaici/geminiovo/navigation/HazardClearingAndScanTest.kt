package io.github.zhangshaozaici.geminiovo.navigation

import io.github.zhangshaozaici.geminiovo.evidence.OperationJournal
import io.github.zhangshaozaici.geminiovo.evidence.PacketEvidenceBus
import io.github.zhangshaozaici.geminiovo.interaction.RecipeLookup
import io.github.zhangshaozaici.geminiovo.interaction.TargetReachPolicy
import io.github.zhangshaozaici.geminiovo.interaction.TargetReachPolicy.ActionKind
import io.github.zhangshaozaici.geminiovo.interaction.TargetReachPolicy.HitCandidate
import io.github.zhangshaozaici.geminiovo.interaction.TargetReachPolicy.RayHit
import io.github.zhangshaozaici.geminiovo.interaction.TargetReachPolicy.RaycastPort
import io.github.zhangshaozaici.geminiovo.interaction.TargetReachPolicy.TickBudget
import io.github.zhangshaozaici.geminiovo.interaction.BlockWriteRunner
import io.github.zhangshaozaici.geminiovo.interaction.WorldInteractions
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.EffectsState
import io.github.zhangshaozaici.geminiovo.navigation.PathSearch.InteractionGoal
import io.github.zhangshaozaici.geminiovo.navigation.PathSearch.SearchOptions
import io.github.zhangshaozaici.geminiovo.navigation.PathSearch.WaypointAction
import io.github.zhangshaozaici.geminiovo.navigation.TerrainSnapshot.CellKind
import io.github.zhangshaozaici.geminiovo.navigation.TerrainSnapshot.HazardKind
import io.github.zhangshaozaici.geminiovo.perception.WorldObservation
import io.github.zhangshaozaici.geminiovo.perception.WorldObservation.RecipeQueryResult
import io.github.zhangshaozaici.geminiovo.perception.WorldObservation.SchematicMenuCell
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy
import java.util.function.BooleanSupplier
import java.util.function.IntSupplier
import net.minecraft.core.BlockPos
import net.minecraft.core.Direction
import net.minecraft.world.phys.AABB
import net.minecraft.world.phys.Vec3
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

/**
 * Pure value/snapshot/search unit tests for Stage 6 Phase 2 scan, hazard, CLEAR_BLOCK,
 * mounted clearance/dismount, and incremental sub-route revalidation.
 * Runs cleanly without Bootstrap.bootStrap().
 */
class HazardClearingAndScanTest {

    private fun baseFloor(
        minX: Int = 0,
        maxX: Int = 14,
        minY: Int = 58,
        maxY: Int = 72,
        minZ: Int = 0,
        maxZ: Int = 8,
        floorY: Int = 63,
    ): TerrainSnapshot {
        val snap = TerrainSnapshot.forTesting(minX, maxX, minY, maxY, minZ, maxZ)
        snap.fill(minX, maxX, minY, maxY, minZ, maxZ, CellKind.PASSABLE)
        snap.fill(minX, maxX, floorY, floorY, minZ, maxZ, CellKind.SOLID)
        return snap
    }

    @Test
    fun `classifies and avoids all lethal hazard kinds including deep void`() {
        val hazards = listOf(
            HazardKind.LAVA,
            HazardKind.FIRE,
            HazardKind.MAGMA,
            HazardKind.CACTUS,
            HazardKind.SWEET_BERRY_BUSH,
        )
        for (hk in hazards) {
            val snap = baseFloor()
            // Direct hazard across center lane z=4 at x=6, open detour along z=2
            snap.setHazard(6, 64, 4, hk)
            assertEquals(hk, snap.hazardKind(6, 64, 4))
            assertTrue(snap.isLethalHazardCell(6, 64, 4), "Expected lethal for $hk")
            assertFalse(snap.isStandable(6, 64, 4))

            val detour = PathSearch.findPath(snap, BlockPosDto(3, 64, 4), BlockPosDto(9, 64, 4), 1.2, 2000)
            assertTrue(detour.found(), "Expected detour around $hk: ${detour.reason()}")
            assertFalse(detour.waypoints().contains(BlockPosDto(6, 64, 4)), "Path entered $hk")

            // Sealed hazard floor under x=6 blocks straight path
            val floorHazard = baseFloor()
            floorHazard.setHazard(6, 63, 4, hk)
            floorHazard.fill(6, 6, 64, 66, 0, 3, CellKind.SOLID)
            floorHazard.fill(6, 6, 64, 66, 5, 8, CellKind.SOLID)
            val blocked = PathSearch.findPath(floorHazard, BlockPosDto(3, 64, 4), BlockPosDto(9, 64, 4), 1.2, 2000)
            assertFalse(blocked.found(), "Must never step onto $hk floor")
        }

        // Deep void chasm (4+ passable blocks down to bottom of snapshot)
        val voidSnap = baseFloor(minX = 0, maxX = 12, minY = 58, maxY = 70, minZ = 0, maxZ = 6, floorY = 63)
        voidSnap.fill(5, 7, 58, 63, 0, 6, CellKind.PASSABLE)
        assertTrue(voidSnap.isDeepVoidBelow(6, 64, 3))
        assertEquals(HazardKind.DEEP_VOID, voidSnap.hazardKind(6, 64, 3))
        assertTrue(voidSnap.isLethalHazardCell(6, 64, 3))
        val voidBlocked = PathSearch.findPath(voidSnap, BlockPosDto(2, 64, 3), BlockPosDto(10, 64, 3), 1.2, 2000)
        assertFalse(voidBlocked.found(), "Must not cross deep void chasm")

        // Solid 1-wide bridge over deep void remains standable with SNEAK
        voidSnap.fill(5, 7, 63, 63, 3, 3, CellKind.SOLID)
        assertFalse(voidSnap.isDeepVoidBelow(6, 64, 3))
        assertTrue(voidSnap.isEdgeDropRisk(6, 64, 3))
        val bridge = PathSearch.findPath(voidSnap, BlockPosDto(2, 64, 3), BlockPosDto(10, 64, 3), 1.2, 2000)
        assertTrue(bridge.found(), bridge.reason())
        assertTrue(bridge.actions().contains(WaypointAction.SNEAK))
    }

    @Test
    fun `CLEAR_BLOCK requires allowClear, sufficient breakBudget, and never breaks protected or unbreakable walls`() {
        val snap = baseFloor()
        // Seal full 2-high solid wall at x=6 across z=0..8
        snap.fill(6, 6, 64, 66, 0, 8, CellKind.SOLID)

        // Default allowClear=false -> blocked
        val defaultBlocked = PathSearch.findPath(snap, BlockPosDto(3, 64, 4), BlockPosDto(9, 64, 4), 1.2, 2000)
        assertFalse(defaultBlocked.found())

        // allowClear=true with budget=0 -> blocked
        val zeroBudget = PathSearch.findPath(
            snap, BlockPosDto(3, 64, 4), BlockPosDto(9, 64, 4), 1.2, 2000,
            SearchOptions(true, 0, false, 0.6, 1.8),
        )
        assertFalse(zeroBudget.found())

        // allowClear=true with budget=1 on a 2-block-tall wall -> blocked (both foot and head must clear)
        val oneBudget = PathSearch.findPath(
            snap, BlockPosDto(3, 64, 4), BlockPosDto(9, 64, 4), 1.2, 2000,
            SearchOptions.clearing(1),
        )
        assertFalse(oneBudget.found(), "2-high wall must require budget >= 2")

        // allowClear=true with budget=2 -> finds CLEAR_BLOCK route through the wall
        val twoBudget = PathSearch.findPath(
            snap, BlockPosDto(3, 64, 4), BlockPosDto(9, 64, 4), 1.2, 2000,
            SearchOptions.clearing(2),
        )
        assertTrue(twoBudget.found(), twoBudget.reason())
        assertEquals(1, twoBudget.clearCount())
        assertTrue(twoBudget.actions().contains(WaypointAction.CLEAR_BLOCK))

        // Two consecutive 2-block walls require budget >= 4; budget=3 must fail
        val doubleWall = baseFloor()
        doubleWall.fill(5, 5, 64, 66, 0, 8, CellKind.SOLID)
        doubleWall.fill(8, 8, 64, 66, 0, 8, CellKind.SOLID)
        assertFalse(
            PathSearch.findPath(
                doubleWall, BlockPosDto(3, 64, 4), BlockPosDto(11, 64, 4), 1.2, 2000,
                SearchOptions.clearing(3),
            ).found(),
            "Two 2-high walls must not pass with budget=3",
        )
        assertTrue(
            PathSearch.findPath(
                doubleWall, BlockPosDto(3, 64, 4), BlockPosDto(11, 64, 4), 1.2, 2000,
                SearchOptions.clearing(4),
            ).found(),
        )

        // Protected wall MUST NEVER be cleared even when trapped with large budget
        val protectedSnap = baseFloor()
        protectedSnap.fill(6, 6, 64, 66, 0, 8, CellKind.SOLID)
        for (z in 0..8) {
            for (y in 64..66) {
                protectedSnap.setProtected(6, y, z, true)
                // Attempt to override clearable must be ignored on protected blocks
                protectedSnap.setClearable(6, y, z, true)
                assertFalse(protectedSnap.isClearable(6, y, z))
            }
        }
        val protectedBlocked = PathSearch.findPath(
            protectedSnap, BlockPosDto(3, 64, 4), BlockPosDto(9, 64, 4), 1.2, 2000,
            SearchOptions.clearing(16),
        )
        assertFalse(protectedBlocked.found(), "Protected wall must never be cleared")

        // Unbreakable wall MUST NEVER be cleared even with large budget
        val bedrockSnap = baseFloor()
        bedrockSnap.fill(6, 6, 64, 66, 0, 8, CellKind.SOLID)
        for (z in 0..8) {
            for (y in 64..66) {
                bedrockSnap.setUnbreakable(6, y, z, true)
                bedrockSnap.setClearable(6, y, z, true)
                assertFalse(bedrockSnap.isClearable(6, y, z))
            }
        }
        assertFalse(
            PathSearch.findPath(
                bedrockSnap, BlockPosDto(3, 64, 4), BlockPosDto(9, 64, 4), 1.2, 2000,
                SearchOptions.clearing(16),
            ).found(),
            "Unbreakable wall must never be cleared",
        )

        // Prefers walking around a short wall instead of breaking blocks
        val detourSnap = baseFloor()
        detourSnap.fill(6, 6, 64, 66, 3, 5, CellKind.SOLID)
        val detourRes = PathSearch.findPath(
            detourSnap, BlockPosDto(3, 64, 4), BlockPosDto(9, 64, 4), 1.2, 2000,
            SearchOptions.clearing(8),
        )
        assertTrue(detourRes.found())
        assertEquals(0, detourRes.clearCount(), "Should detour rather than spend break budget")

        // PathFollower static clearing guard matrix & reset clearing
        assertTrue(PathFollower.canClearBlock(true, 1, false, false, false))
        assertFalse(PathFollower.canClearBlock(false, 5, false, false, false))
        assertFalse(PathFollower.canClearBlock(true, 0, false, false, false))
        assertFalse(PathFollower.canClearBlock(true, 5, true, false, false))
        assertFalse(PathFollower.canClearBlock(true, 5, false, true, false))
        assertFalse(PathFollower.canClearBlock(true, 5, false, false, true))

        val follower = PathFollower()
        follower.configureClearing(true, 3)
        assertTrue(follower.isAllowClear)
        assertEquals(3, follower.remainingBreakBudget)
        follower.reset()
        assertFalse(follower.isAllowClear)
        assertEquals(0, follower.remainingBreakBudget)
    }

    @Test
    fun `mounted traversal checks clearance and findSafeDismountPos rejects hazards and void`() {
        // 1-wide corridor with walls on both sides blocks wide mount (1.4 wide, 2.6 tall)
        val narrow = baseFloor()
        narrow.fill(5, 7, 64, 67, 0, 3, CellKind.SOLID)
        narrow.fill(5, 7, 64, 67, 5, 8, CellKind.SOLID)
        assertFalse(narrow.hasMountedClearance(6, 64, 4, 1.4, 2.6))
        assertFalse(
            PathSearch.findPath(
                narrow, BlockPosDto(2, 64, 4), BlockPosDto(10, 64, 4), 1.2, 2000,
                SearchOptions.mounted(1.4, 2.6),
            ).found(),
            "Wide mount must not enter 1-wide corridor",
        )

        // 2-wide corridor with 3-high headroom allows mounted traversal
        val wide = baseFloor()
        wide.fill(5, 7, 64, 67, 0, 2, CellKind.SOLID)
        wide.fill(5, 7, 64, 67, 5, 8, CellKind.SOLID)
        assertTrue(wide.hasMountedClearance(6, 64, 4, 1.4, 2.6))
        assertTrue(
            PathSearch.findPath(
                wide, BlockPosDto(2, 64, 4), BlockPosDto(10, 64, 4), 1.2, 2000,
                SearchOptions.mounted(1.4, 2.6),
            ).found(),
        )

        // Low 2-high ceiling blocks horse+rider (2.6 tall) while allowing foot companion
        wide.fill(6, 6, 66, 66, 3, 4, CellKind.SOLID)
        assertFalse(wide.hasMountedClearance(6, 64, 4, 1.4, 2.6))
        assertFalse(
            PathSearch.findPath(
                wide, BlockPosDto(2, 64, 4), BlockPosDto(10, 64, 4), 1.2, 2000,
                SearchOptions.mounted(1.4, 2.6),
            ).found(),
            "2-high ceiling must block mounted rider",
        )
        assertTrue(
            PathSearch.findPath(wide, BlockPosDto(2, 64, 4), BlockPosDto(10, 64, 4), 1.2, 2000).found(),
            "Foot companion must still fit under 2-high ceiling",
        )

        // Safe dismount avoids lava ring and picks nearest dry non-edge spot
        val dismountSnap = baseFloor(minX = 0, maxX = 10, minY = 58, maxY = 70, minZ = 0, maxZ = 10, floorY = 63)
        dismountSnap.fill(4, 6, 64, 64, 4, 6, CellKind.PASSABLE)
        dismountSnap.setHazard(5, 64, 4, HazardKind.LAVA)
        dismountSnap.setHazard(5, 64, 6, HazardKind.FIRE)
        dismountSnap.setHazard(4, 64, 5, HazardKind.CACTUS)
        dismountSnap.setHazard(6, 64, 5, HazardKind.SWEET_BERRY_BUSH)
        dismountSnap.setHazard(5, 63, 5, HazardKind.MAGMA)
        val spot = dismountSnap.findSafeDismountPos(5, 64, 5, 2)
        assertNotNull(spot)
        assertFalse(dismountSnap.isLethalHazardCell(spot!!.x(), spot.y(), spot.z()))
        assertTrue(dismountSnap.isStandable(spot.x(), spot.y(), spot.z()))

        // Dismount over pure void returns null (caller must refuse to dismount)
        val voidOnly = TerrainSnapshot.forTesting(0, 8, 56, 68, 0, 8)
            .fill(0, 8, 56, 68, 0, 8, CellKind.PASSABLE)
        assertNull(voidOnly.findSafeDismountPos(4, 64, 4, 3))
    }

    @Test
    fun `incremental subroute revalidation ignores passed prefix and detects suffix changes`() {
        val snap = baseFloor()
        val res = PathSearch.findPath(snap, BlockPosDto(2, 64, 4), BlockPosDto(8, 64, 4), 1.0, 2000)
        assertTrue(res.found())
        assertTrue(res.waypoints().size >= 5)

        val valid = PathSearch.validateRemainingSubroute(snap, res.waypoints(), res.actions(), 0, SearchOptions.DEFAULT)
        assertTrue(valid.valid())

        // Mutating an already-passed prefix waypoint does NOT invalidate suffix starting at index 3
        val passedWp = res.waypoints()[1]
        snap.setHazard(passedWp.x(), passedWp.y(), passedWp.z(), HazardKind.LAVA)
        assertFalse(PathSearch.validateRemainingSubroute(snap, res.waypoints(), res.actions(), 0, SearchOptions.DEFAULT).valid())
        assertTrue(PathSearch.validateRemainingSubroute(snap, res.waypoints(), res.actions(), 3, SearchOptions.DEFAULT).valid())

        // Injecting hazard in remaining suffix invalidates with exact waypoint index
        val futureWp = res.waypoints()[4]
        snap.setHazard(futureWp.x(), futureWp.y(), futureWp.z(), HazardKind.FIRE)
        val inv = PathSearch.validateRemainingSubroute(snap, res.waypoints(), res.actions(), 3, SearchOptions.DEFAULT)
        assertFalse(inv.valid())
        assertEquals(4, inv.firstInvalidIndex())
        assertEquals("hazard", inv.reason())

        // Turning a planned CLEAR_BLOCK waypoint protected invalidates it even with ample budget
        val clearSnap = baseFloor()
        clearSnap.fill(6, 6, 64, 66, 0, 8, CellKind.SOLID)
        val clearPlan = PathSearch.findPath(
            clearSnap, BlockPosDto(3, 64, 4), BlockPosDto(9, 64, 4), 1.2, 2000,
            SearchOptions.clearing(4),
        )
        assertTrue(clearPlan.found())
        assertTrue(
            PathSearch.validateRemainingSubroute(
                clearSnap, clearPlan.waypoints(), clearPlan.actions(), 0, SearchOptions.clearing(4),
            ).valid(),
        )
        clearSnap.setProtected(6, 64, 4, true)
        val protCheck = PathSearch.validateRemainingSubroute(
            clearSnap, clearPlan.waypoints(), clearPlan.actions(), 0, SearchOptions.clearing(4),
        )
        assertFalse(protCheck.valid())
        assertEquals("clear_protected_or_unbreakable", protCheck.reason())
    }

    @Test
    fun `WorldObservation scan, recipe, and schematic pure helpers uphold filters and privacy masks`() {
        assertEquals(WorldObservation.DEFAULT_SCAN_RADIUS, WorldObservation.clampScanRadius(0))
        assertEquals(WorldObservation.MAX_SCAN_RADIUS, WorldObservation.clampScanRadius(99))
        assertEquals(WorldObservation.DEFAULT_SCAN_LIMIT, WorldObservation.clampScanLimit(-1))
        assertEquals(WorldObservation.MAX_SCAN_LIMIT, WorldObservation.clampScanLimit(999))

        // Empty filter never dumps arbitrary terrain blocks
        assertFalse(WorldObservation.matchesBlockScanFilter("minecraft:stone", emptySet(), null, null))
        assertFalse(WorldObservation.matchesBlockScanFilter("minecraft:stone", emptySet(), "  ", ""))
        assertTrue(WorldObservation.matchesBlockScanFilter("minecraft:iron_ore", emptySet(), "minecraft:iron_ore", null))
        assertFalse(WorldObservation.matchesBlockScanFilter("minecraft:gold_ore", emptySet(), "minecraft:iron_ore", null))
        assertTrue(WorldObservation.matchesBlockScanFilter("minecraft:deepslate_iron_ore", setOf("forge:ores", "forge:ores/iron"), null, "#forge:ores"))
        assertTrue(WorldObservation.matchesBlockScanFilter("minecraft:deepslate_iron_ore", setOf("forge:ores"), null, "ores"))
        assertFalse(WorldObservation.matchesBlockScanFilter("minecraft:stone", setOf("forge:stone"), null, "forge:ores"))

        // Doc 12's 3 separate recipe questions stay cleanly decoupled
        val lookup = RecipeLookup.LookupResult(
            true,
            "minecraft:oak_planks",
            "minecraft:crafting",
            "minecraft:oak_planks",
            4,
            1,
            false,
            listOf(RecipeLookup.MissingIngredient("minecraft:oak_log", 1, 0, 1, listOf("minecraft:oak_log"))),
            RecipeLookup.WS_CRAFTING_TABLE,
            false,
            null,
            0,
            0.0f,
        )
        val rq = RecipeQueryResult.fromLookup(lookup)
        assertTrue(rq.recipeExists())
        assertFalse(rq.ingredientsReady())
        assertEquals(1, rq.missingIngredients().size)
        assertEquals(RecipeLookup.WS_CRAFTING_TABLE, rq.workstationRequired())
        assertFalse(rq.craftableHere())
        assertNull(rq.nearbyWorkstationPos())

        // Privacy masking & compact ASCII formatters
        assertEquals("PRIVATE", WorldObservation.maskProtectedCell(true, "CONTAINER"))
        assertEquals("CONTAINER", WorldObservation.maskProtectedCell(false, "CONTAINER"))

        val terrainAscii = WorldObservation.formatTerrainAscii(
            listOf(
                listOf("UNLOADED", "SOLID", "PRIVATE"),
                listOf("HAZARD", "COMPANION", "CONTAINER"),
                listOf("WATER", "DOOR", "OPEN"),
            ),
        )
        assertEquals("?#P\n!@C\n~D.", terrainAscii)

        assertEquals("PRIVATE", WorldObservation.formatMenuAscii(
            listOf(SchematicMenuCell(0, "container", "minecraft:diamond", 64, true, false)),
            true,
        ))
        val menuAscii = WorldObservation.formatMenuAscii(
            listOf(
                SchematicMenuCell(0, "container", "minecraft:iron_ingot", 12, true, false),
                SchematicMenuCell(1, "container", null, 0, false, true),
                SchematicMenuCell(2, "player", "minecraft:cobblestone", 8, true, true),
            ),
            false,
        )
        assertTrue(menuAscii.contains("container:\n[0:iron_ingotx12] [1:.]"))
        assertTrue(menuAscii.contains("player:\n[2:cobblestonex8]"))
    }

    @Test
    fun `R5 place protection checks both placePos and supportPos plus double-chest access`() {
        val policy = AccessPolicy()
        val dim = "minecraft:overworld"
        val placePos = BlockPosDto(5, 64, 5)
        val supportPos = BlockPosDto(5, 63, 5)

        // Both unprotected and loaded -> allowed (null denial)
        assertNull(
            WorldInteractions.checkPlaceProtection(
                policy, dim, placePos, true, AccessPolicy.ContainerAccess.ALLOWED,
                supportPos, true, AccessPolicy.ContainerAccess.ALLOWED,
            ),
        )

        // Protected placePos -> PROTECTION_DENIED
        policy.setZone("z-place", dim, placePos, placePos)
        val placeDenied = WorldInteractions.checkPlaceProtection(
            policy, dim, placePos, true, AccessPolicy.ContainerAccess.PRIVATE_DENIED,
            supportPos, true, AccessPolicy.ContainerAccess.ALLOWED,
        )
        assertNotNull(placeDenied)
        assertEquals(WorldInteractions.Status.PROTECTION_DENIED, placeDenied!!.status())

        // Unprotected placePos, protected supportPos (zone/private chest) -> PROTECTION_DENIED
        policy.removeZone("z-place")
        policy.setZone("z-support", dim, supportPos, supportPos)
        val supportZoneDenied = WorldInteractions.checkPlaceProtection(
            policy, dim, placePos, true, AccessPolicy.ContainerAccess.ALLOWED,
            supportPos, true, AccessPolicy.ContainerAccess.ALLOWED,
        )
        assertNotNull(supportZoneDenied)
        assertEquals(WorldInteractions.Status.PROTECTION_DENIED, supportZoneDenied!!.status())

        // Double-chest half: supportPos not directly in privateChests, but containerAccess == PRIVATE_DENIED
        policy.removeZone("z-support")
        val doubleChestDenied = WorldInteractions.checkPlaceProtection(
            policy, dim, placePos, true, AccessPolicy.ContainerAccess.ALLOWED,
            supportPos, true, AccessPolicy.ContainerAccess.PRIVATE_DENIED,
        )
        assertNotNull(doubleChestDenied)
        assertEquals(WorldInteractions.Status.PROTECTION_DENIED, doubleChestDenied!!.status())

        // Unloaded support chunk -> FAILED (never loads chunks)
        val unloadedSupport = WorldInteractions.checkPlaceProtection(
            policy, dim, placePos, true, AccessPolicy.ContainerAccess.ALLOWED,
            supportPos, false, AccessPolicy.ContainerAccess.UNLOADED,
        )
        assertNotNull(unloadedSupport)
        assertEquals(WorldInteractions.Status.FAILED, unloadedSupport!!.status())

        // PrecheckResult and ActionResult backward-compatible constructors & new fields
        val preLegacy = WorldInteractions.PrecheckResult(WorldInteractions.Status.OK, "", "minecraft:stone", "minecraft:air")
        assertNull(preLegacy.beforeBlockState())
        val preFull = WorldInteractions.PrecheckResult(
            WorldInteractions.Status.OK, "", "minecraft:oak_door", null, "Block{minecraft:oak_door}[open=false]",
        )
        assertEquals("Block{minecraft:oak_door}[open=false]", preFull.beforeBlockState())
        val actLegacy = WorldInteractions.ActionResult(WorldInteractions.Status.COMPLETED_ACTION, "ok", "minecraft:stone", null)
        assertFalse(actLegacy.placedSideEffect())
        val actPlaced = WorldInteractions.ActionResult(WorldInteractions.Status.COMPLETED_ACTION, "ok", "minecraft:stone", null, true)
        assertTrue(actPlaced.placedSideEffect())
    }

    @Test
    fun `R5 use_block guards adjacent placement side-effects and enforces place_budget`() {
        // Pure-interact non-sneaking never places; sneaking or non-interactive block or unknown block does
        assertFalse(WorldInteractions.canUseBlockPlaceAdjacent(true, true, false))
        assertTrue(WorldInteractions.canUseBlockPlaceAdjacent(true, true, true))
        assertTrue(WorldInteractions.canUseBlockPlaceAdjacent(true, false, false))
        assertTrue(WorldInteractions.canUseBlockPlaceAdjacent(true, false, true))
        assertFalse(WorldInteractions.canUseBlockPlaceAdjacent(false, false, true))

        val policy = AccessPolicy()
        val dim = "minecraft:overworld"
        val adjPos = BlockPosDto(6, 65, 5)

        // Unprotected adjacent pos with placeBudget = 0 -> BUDGET_EXHAUSTED
        val zeroBudget = WorldInteractions.checkUseBlockPlacementGuard(
            policy, dim, adjPos, true, AccessPolicy.ContainerAccess.ALLOWED, 0,
        )
        assertNotNull(zeroBudget)
        assertEquals(WorldInteractions.Status.BUDGET_EXHAUSTED, zeroBudget!!.status())

        // Unprotected adjacent pos with placeBudget = 1 -> allowed
        assertNull(
            WorldInteractions.checkUseBlockPlacementGuard(
                policy, dim, adjPos, true, AccessPolicy.ContainerAccess.ALLOWED, 1,
            ),
        )

        // Protected adjacent pos even with placeBudget = 5 -> PROTECTION_DENIED
        policy.setZone("z-adj", dim, adjPos, adjPos)
        val adjDenied = WorldInteractions.checkUseBlockPlacementGuard(
            policy, dim, adjPos, true, AccessPolicy.ContainerAccess.ALLOWED, 5,
        )
        assertNotNull(adjDenied)
        assertEquals(WorldInteractions.Status.PROTECTION_DENIED, adjDenied!!.status())

        // Protected via double-chest partner half -> PROTECTION_DENIED
        policy.removeZone("z-adj")
        val adjPartnerDenied = WorldInteractions.checkUseBlockPlacementGuard(
            policy, dim, adjPos, true, AccessPolicy.ContainerAccess.PRIVATE_DENIED, 5,
        )
        assertNotNull(adjPartnerDenied)
        assertEquals(WorldInteractions.Status.PROTECTION_DENIED, adjPartnerDenied!!.status())

        // Unloaded adjacent chunk -> FAILED
        val adjUnloaded = WorldInteractions.checkUseBlockPlacementGuard(
            policy, dim, adjPos, false, AccessPolicy.ContainerAccess.UNLOADED, 5,
        )
        assertNotNull(adjUnloaded)
        assertEquals(WorldInteractions.Status.FAILED, adjUnloaded!!.status())
    }

    @Test
    fun `R5 PathFollower unifies break budget cap, handles missing packets without retry, and respects stop`() {
        val journal = OperationJournal()
        var stopped = false
        val totalBudget = 2
        val supplier = IntSupplier { (totalBudget - journal.countBreakBudgetUsed("job-r5")).coerceAtLeast(0) }
        val follower = PathFollower()
        follower.configureClearing(true, 2)
        follower.configureWriteContext(journal, "job-r5", "nav-1", BooleanSupplier { stopped }, supplier)
        assertEquals(2, follower.effectiveRemainingBreakBudget())

        // allowClear=false keeps budget strictly unusable
        val noClearFollower = PathFollower()
        noClearFollower.configureClearing(false, 0)
        assertFalse(PathFollower.canClearBlock(noClearFollower.isAllowClear, noClearFollower.remainingBreakBudget, false, false, false))
        assertEquals(0, noClearFollower.effectiveRemainingBreakBudget())

        // Register 1st BREAK_BLOCK op; supplier drops from 2 -> 1 and stays capped (no refresh on replan)
        val pos1 = BlockPosDto(4, 64, 4)
        val op1 = journal.beginBlockOp(
            OperationJournal.OpKind.BREAK_BLOCK, "job-r5", "nav-1", "minecraft:overworld",
            pos1, "minecraft:stone", "minecraft:air", 10L,
        )
        journal.markBreakBudgetCounted(op1.opId)
        journal.markTransferClickIssued(op1.opId, true)
        assertEquals(1, follower.effectiveRemainingBreakBudget())

        // Waiting tick 1 without inbound packet stays WAITING and does not settle or advance
        assertEquals(
            PathFollower.PendingOpPoll.WAITING,
            PathFollower.pollPendingBlockOp(journal, op1.opId, 1, 30, 11L, "timeout"),
        )
        assertEquals(EffectsState.UNKNOWN, journal.getOperation(op1.opId).effects)

        // Genuine inbound BlockUpdateEvidence confirms op1
        journal.onEvidence(
            PacketEvidenceBus.BlockUpdateEvidence("r5:op1", 12L, pos1, "minecraft:air", "minecraft:overworld"),
        )
        assertEquals(
            PathFollower.PendingOpPoll.CONFIRMED,
            PathFollower.pollPendingBlockOp(journal, op1.opId, 2, 30, 12L, "timeout"),
        )
        assertEquals(1, follower.effectiveRemainingBreakBudget())

        // Register 2nd BREAK_BLOCK op; budget cap hits 0 and never refreshes even if local budget is higher
        val pos2 = BlockPosDto(5, 64, 4)
        val op2 = journal.beginBlockOp(
            OperationJournal.OpKind.BREAK_BLOCK, "job-r5", "nav-1", "minecraft:overworld",
            pos2, "minecraft:stone", "minecraft:air", 15L,
        )
        journal.markBreakBudgetCounted(op2.opId)
        journal.markTransferClickIssued(op2.opId, true)
        follower.configureClearing(true, 99) // simulate caller passing stale higher budget
        assertEquals(0, follower.effectiveRemainingBreakBudget())

        // Missing packet timeout on op2 marks UNKNOWN_EFFECTS via markOpMissingTimeout and returns TIMED_OUT
        assertEquals(
            PathFollower.PendingOpPoll.TIMED_OUT,
            PathFollower.pollPendingBlockOp(journal, op2.opId, 30, 30, 45L, "Timed out waiting for inbound block update"),
        )
        val op2Rec = journal.getOperation(op2.opId)
        assertEquals(EffectsState.UNKNOWN, op2Rec.effects)
        assertTrue(op2Rec.stoppedOrExpired)
        assertFalse(op2Rec.settled)
        assertEquals(2, journal.countBreakBudgetUsed("job-r5"))
        assertEquals(0, follower.effectiveRemainingBreakBudget())

        // Missing packet on door USE_BLOCK marks op UNKNOWN/stoppedOrExpired without advancing
        val doorPos = BlockPosDto(6, 64, 4)
        val doorOp = journal.beginBlockOp(
            OperationJournal.OpKind.USE_BLOCK, "job-r5", "nav-1", "minecraft:overworld",
            doorPos, "minecraft:oak_door", null, 50L,
        )
        journal.markTransferClickIssued(doorOp.opId, true)
        assertEquals(
            PathFollower.PendingOpPoll.WAITING,
            PathFollower.pollPendingBlockOp(journal, doorOp.opId, 29, 30, 79L, "door timeout"),
        )
        assertEquals(
            PathFollower.PendingOpPoll.TIMED_OUT,
            PathFollower.pollPendingBlockOp(journal, doorOp.opId, 30, 30, 80L, "door timeout"),
        )
        assertEquals(EffectsState.UNKNOWN, journal.getOperation(doorOp.opId).effects)
        assertTrue(journal.getOperation(doorOp.opId).stoppedOrExpired)

        // Mid-stop signal reports stopped immediately via configured context
        stopped = true
        assertTrue(follower.isStopped)

        // Failed door use: precheck denial (beforeBlockId == null) cancels op; dispatched PASS/FAIL stays UNKNOWN/issued
        val preDeniedDoorOp = journal.beginBlockOp(
            OperationJournal.OpKind.USE_BLOCK, "job-r5-door", "nav-1", "minecraft:overworld",
            doorPos, "minecraft:oak_door", null, 85L,
        )
        journal.markTransferClickIssued(preDeniedDoorOp.opId, false)
        assertFalse(
            BlockWriteRunner.recordInteractionResult(
                journal, preDeniedDoorOp.opId,
                WorldInteractions.ActionResult(WorldInteractions.Status.PROTECTION_DENIED, "denied", null, null),
                85L,
            ),
        )
        assertTrue(journal.getOperation(preDeniedDoorOp.opId).settled)
        assertEquals(EffectsState.NONE, journal.getOperation(preDeniedDoorOp.opId).effects)

        val dispatchedDoorOp = journal.beginBlockOp(
            OperationJournal.OpKind.USE_BLOCK, "job-r5-door", "nav-2", "minecraft:overworld",
            doorPos, "minecraft:oak_door", null, 86L,
        )
        journal.markTransferClickIssued(dispatchedDoorOp.opId, false)
        assertTrue(
            BlockWriteRunner.recordInteractionResult(
                journal, dispatchedDoorOp.opId,
                WorldInteractions.ActionResult(WorldInteractions.Status.FAILED, "PASS", "minecraft:oak_door", null, true),
                86L,
            ),
        )
        assertFalse(journal.getOperation(dispatchedDoorOp.opId).settled)
        assertEquals(EffectsState.UNKNOWN, journal.getOperation(dispatchedDoorOp.opId).effects)

        // Budget consistency on cancelOpBeforeClick: never refunds unreserved op, refunds once when journal clears flag
        val unreservedOp = journal.beginBlockOp(
            OperationJournal.OpKind.BREAK_BLOCK, "job-r5-budget", "nav-1", "minecraft:overworld",
            pos1, "minecraft:stone", "minecraft:air", 90L,
        )
        assertEquals(2, PathFollower.refundLocalBudgetIfCancelled(journal, unreservedOp.opId, 2, false, 90L, "failed"))
        assertEquals(0, journal.countBreakBudgetUsed("job-r5-budget"))

        val reservedOp = journal.beginBlockOp(
            OperationJournal.OpKind.BREAK_BLOCK, "job-r5-budget", "nav-2", "minecraft:overworld",
            pos2, "minecraft:stone", "minecraft:air", 91L,
        )
        journal.markBreakBudgetCounted(reservedOp.opId)
        assertEquals(1, journal.countBreakBudgetUsed("job-r5-budget"))
        assertEquals(2, PathFollower.refundLocalBudgetIfCancelled(journal, reservedOp.opId, 1, true, 92L, "aborted"))
        assertEquals(0, journal.countBreakBudgetUsed("job-r5-budget"))

        // Pending already-settled op whose breakBudgetCounted stayed true MUST NOT refund local budget
        val stuckOp = journal.beginBlockOp(
            OperationJournal.OpKind.BREAK_BLOCK, "job-r5-budget", "nav-3", "minecraft:overworld",
            pos2, "minecraft:stone", "minecraft:air", 93L,
        )
        journal.markBreakBudgetCounted(stuckOp.opId)
        journal.markTransferClickIssued(stuckOp.opId, true)
        journal.onEvidence(PacketEvidenceBus.BlockUpdateEvidence("r5:stuck", 94L, pos2, "minecraft:air", "minecraft:overworld"))
        assertEquals(1, PathFollower.refundLocalBudgetIfCancelled(journal, stuckOp.opId, 1, true, 95L, "late-cancel"))
        assertEquals(1, journal.countBreakBudgetUsed("job-r5-budget"))

        // Route mutation / replanning deferred while awaiting already-issued clear or door receipt
        assertFalse(PathFollower.shouldDeferRouteMutationForPendingOp(null, "op-1", true, null))
        assertFalse(PathFollower.shouldDeferRouteMutationForPendingOp(journal, "op-1", false, null))
        assertTrue(PathFollower.shouldDeferRouteMutationForPendingOp(journal, "op-1", true, null))
        assertTrue(PathFollower.shouldDeferRouteMutationForPendingOp(journal, null, false, "op-door"))
    }

    @Test
    fun `B1 reach limits, missed rays, unloaded chunks, and TickBudget caps are strictly enforced`() {
        val snap = baseFloor(minX = 0, maxX = 12, minY = 58, maxY = 72, minZ = 0, maxZ = 8, floorY = 63)
        val chestPos = BlockPosDto(5, 64, 4)
        snap.setCell(chestPos.x(), chestPos.y(), chestPos.z(), CellKind.SOLID)

        // Eye at x=0.2 -> distance to WEST face x=5.0 is 4.8 (> 4.5 block reach, <= 5.0 container reach)
        val eyeAt48 = Vec3(0.2, 64.5, 4.5)
        assertFalse(
            TargetReachPolicy.resolve(
                snap.asRaycastPort(), eyeAt48, ActionKind.BREAK, chestPos, null, Direction.WEST, null, TickBudget.defaultTick(),
            ).reachable(),
            "Block interaction reach cap 4.5 must reject 4.8",
        )
        assertTrue(
            TargetReachPolicy.resolve(
                snap.asRaycastPort(), eyeAt48, ActionKind.CONTAINER, chestPos, null, Direction.WEST, null, TickBudget.defaultTick(),
            ).reachable(),
            "Container reach cap 5.0 must allow 4.8",
        )
        assertFalse(
            TargetReachPolicy.resolve(
                snap.asRaycastPort(), eyeAt48, ActionKind.CONTAINER, chestPos, null, Direction.WEST, 4.0, TickBudget.defaultTick(),
            ).reachable(),
            "Stricter maxReachOverride must clamp container reach",
        )

        // Missed ray must NEVER be accepted by nearest surface distance
        val alwaysMissPort = object : RaycastPort {
            override fun isChunkLoaded(pos: BlockPos) = true
            override fun getOutlineBoxes(pos: BlockPos) = listOf(AABB(0.0, 0.0, 0.0, 1.0, 1.0, 1.0))
            override fun clipFirstHit(from: Vec3, to: Vec3) = RayHit.miss()
        }
        val missed = TargetReachPolicy.resolve(
            alwaysMissPort, Vec3(3.5, 64.5, 4.5), ActionKind.BREAK, chestPos, null, Direction.WEST, null, TickBudget.defaultTick(),
        )
        assertFalse(missed.reachable(), "Missed ray must never be accepted")
        assertTrue(missed.failureReason().contains("missed"))

        // Unloaded chunk stops cleanly without force-loading
        val unloadedTarget = BlockPosDto(99, 64, 99)
        val unloadedRes = TargetReachPolicy.resolve(
            snap.asRaycastPort(), Vec3(3.5, 65.62, 4.5), ActionKind.BREAK, unloadedTarget, null, null, null, TickBudget.defaultTick(),
        )
        assertFalse(unloadedRes.reachable())
        assertTrue(unloadedRes.failureReason().contains("unloaded"))

        // Hard TickBudget cap stops raycasts immediately
        val tightBudget = TickBudget(2, 1, 1)
        var calls = 0
        val countingMissPort = object : RaycastPort {
            override fun isChunkLoaded(pos: BlockPos) = true
            override fun getOutlineBoxes(pos: BlockPos) = listOf(AABB(0.0, 0.0, 0.0, 1.0, 1.0, 1.0))
            override fun clipFirstHit(from: Vec3, to: Vec3): RayHit {
                calls++
                return RayHit.miss()
            }
        }
        val capped = TargetReachPolicy.resolve(
            countingMissPort, Vec3(3.5, 64.5, 4.5), ActionKind.BREAK, chestPos, null, Direction.WEST, null, tightBudget,
        )
        assertFalse(capped.reachable())
        assertEquals(2, calls)
        assertEquals("raycast_budget_exhausted", capped.failureReason())
        assertEquals(0, tightBudget.raycastsRemaining())
    }

    @Test
    fun `B1 stand-pos hysteresis prevents jitter and PathFollower preserves active interaction aim pitch`() {
        val snap = baseFloor(minX = 0, maxX = 12, minY = 58, maxY = 74, minZ = 0, maxZ = 8, floorY = 63)
        val target = BlockPosDto(6, 65, 4)
        snap.setCell(target.x(), target.y(), target.z(), CellKind.SOLID)

        val hysteresisTarget = BlockPosDto(5, 65, 4)
        snap.setCell(hysteresisTarget.x(), hysteresisTarget.y(), hysteresisTarget.z(), CellKind.SOLID)
        // With maxReach=4.0 from (0, 64, 4) (dist 4.5 > 4.0), (1, 64, 4) (g=1.0, dist=3.5) beats (1, 64, 5) by default,
        // while preferred stand pos (1, 64, 5) (g=1.414, dist=3.55) wins via anti-jitter hysteresis (1.2).
        val preferred = BlockPosDto(1, 64, 5)
        val noPref = PathSearch.findInteractionPath(
            snap, BlockPosDto(0, 64, 4), hysteresisTarget, 2000, SearchOptions.DEFAULT,
            InteractionGoal(ActionKind.BREAK, null, 4.0, false, false, null, null, null, null),
        )
        assertTrue(noPref.found(), noPref.path().reason())
        assertEquals(BlockPosDto(1, 64, 4), noPref.standPos())

        val res = PathSearch.findInteractionPath(
            snap, BlockPosDto(0, 64, 4), hysteresisTarget, 2000, SearchOptions.DEFAULT,
            InteractionGoal(ActionKind.BREAK, null, 4.0, false, false, null, preferred, null, null),
        )
        assertTrue(res.found(), res.path().reason())
        assertEquals(preferred, res.standPos(), "Near-equal preferred stand pos should win to avoid jitter")

        // PathFollower aim helper: MOVE_TO keeps pitch=0, INTERACTION / explicit aim points at hitVec instead of 0
        val moveOnly = PathFollower.resolveMoveAimAngles(
            PathFollower.GoalMode.MOVE_TO, 90.0f, Vec3(0.5, 65.62, 0.5), null, null, target,
        )
        assertEquals(90.0f, moveOnly.yaw(), 1e-4f)
        assertEquals(0.0f, moveOnly.pitch(), 1e-4f)

        val overheadHit = HitCandidate(target, null, Vec3(6.0, 68.5, 4.5), Direction.WEST, null, "", true)
        val interactAim = PathFollower.resolveMoveAimAngles(
            PathFollower.GoalMode.INTERACTION, 90.0f, Vec3(3.5, 65.62, 4.5), null, overheadHit, target,
        )
        assertTrue(interactAim.pitch() < -20.0f, "INTERACTION mode must aim upward instead of pitch=0: ${interactAim.pitch()}")

        val explicitAim = PathFollower.resolveMoveAimAngles(
            PathFollower.GoalMode.MOVE_TO, 45.0f, Vec3(3.5, 65.62, 4.5), Vec3(3.5, 68.0, 6.5), null, null,
        )
        assertTrue(explicitAim.pitch() < -30.0f, "Explicit active interaction aim must not be stomped to pitch=0: ${explicitAim.pitch()}")
    }
}
