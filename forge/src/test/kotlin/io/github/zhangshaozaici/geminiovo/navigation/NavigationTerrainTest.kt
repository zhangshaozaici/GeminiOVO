package io.github.zhangshaozaici.geminiovo.navigation

import io.github.zhangshaozaici.geminiovo.evidence.OperationJournal
import io.github.zhangshaozaici.geminiovo.interaction.TargetReachPolicy
import io.github.zhangshaozaici.geminiovo.interaction.TargetReachPolicy.ActionKind
import io.github.zhangshaozaici.geminiovo.interaction.TargetReachPolicy.RayHit
import io.github.zhangshaozaici.geminiovo.interaction.TargetReachPolicy.RaycastPort
import io.github.zhangshaozaici.geminiovo.interaction.TargetReachPolicy.TickBudget
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto
import io.github.zhangshaozaici.geminiovo.navigation.PathSearch.InteractionGoal
import io.github.zhangshaozaici.geminiovo.navigation.PathSearch.SearchOptions
import io.github.zhangshaozaici.geminiovo.navigation.PathSearch.WaypointAction
import io.github.zhangshaozaici.geminiovo.navigation.TerrainSnapshot.CellKind
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy
import java.util.function.BooleanSupplier
import java.util.function.IntSupplier
import java.util.function.Predicate
import net.minecraft.core.BlockPos
import net.minecraft.core.Direction
import net.minecraft.world.phys.AABB
import net.minecraft.world.phys.Vec3
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class NavigationTerrainTest {

    private fun baseFloor(
        minX: Int = 0,
        maxX: Int = 12,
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
    fun `flat snapshot bounds unloaded and volume cap`() {
        val snap = TerrainSnapshot.forTesting(0, 4, 60, 66, 0, 4)
        assertEquals(CellKind.UNLOADED, snap.get(0, 60, 0))
        snap.setCell(2, 62, 2, CellKind.SLAB_BOTTOM)
        assertEquals(CellKind.SLAB_BOTTOM, snap.get(2, 62, 2))
        assertEquals(8, snap.surfaceHeightSixteenths(2, 62, 2))
        assertEquals(62.5, snap.surfaceTopY(2, 62, 2), 1e-6)
        assertEquals(CellKind.UNLOADED, snap.get(-1, 62, 2))
        assertEquals(CellKind.UNLOADED, snap.get(5, 62, 2))
        assertThrows(IllegalArgumentException::class.java) {
            TerrainSnapshot.forTesting(0, 65, 60, 64, 0, 4)
        }
    }

    @Test
    fun `bottom slab steps up and down without jumping and respects headroom`() {
        val snap = baseFloor()
        // Raised solid platform at x >= 5, y = 64, bridged by bottom slab at x = 4, y = 64
        snap.fill(5, 12, 64, 64, 0, 8, CellKind.SOLID)
        snap.setCell(4, 64, 4, CellKind.SLAB_BOTTOM)
        // Block alternative side routes so path must cross the slab
        snap.fill(4, 4, 64, 66, 0, 3, CellKind.SOLID)
        snap.fill(4, 4, 64, 66, 5, 8, CellKind.SOLID)

        val result = PathSearch.findPath(
            snap,
            BlockPosDto(2, 64, 4),
            BlockPosDto(7, 65, 4),
            1.2,
            2000,
        )
        assertTrue(result.found(), result.reason())
        assertEquals(result.waypoints().size, result.actions().size)
        assertTrue(result.waypoints().contains(BlockPosDto(4, 64, 4)), "Expected slab waypoint in ${result.waypoints()}")
        assertFalse(result.actions().contains(WaypointAction.JUMP), "Slab ramp must not require JUMP: ${result.actions()}")

        // Low ceiling at y=66 above bottom slab y=64 prevents standing (64.5 + 1.8 = 66.3 > 66.0)
        snap.setCell(4, 66, 4, CellKind.SOLID)
        assertFalse(snap.isStandable(4, 64, 4))
    }

    @Test
    fun `bottom stairs allow walking up onto raised ledge without jump`() {
        val snap = baseFloor()
        snap.fill(5, 12, 64, 64, 0, 8, CellKind.SOLID)
        snap.fill(4, 4, 64, 66, 0, 3, CellKind.SOLID)
        snap.fill(4, 4, 64, 66, 5, 8, CellKind.SOLID)
        snap.setCell(4, 64, 4, CellKind.STAIRS)

        val result = PathSearch.findPath(
            snap,
            BlockPosDto(2, 64, 4),
            BlockPosDto(7, 65, 4),
            1.2,
            2000,
        )
        assertTrue(result.found(), result.reason())
        assertEquals(12, snap.surfaceHeightSixteenths(4, 64, 4))
        assertTrue(result.waypoints().contains(BlockPosDto(4, 64, 4)), "Expected stairs waypoint in ${result.waypoints()}")
        assertFalse(result.actions().contains(WaypointAction.JUMP), "Stairs must not require JUMP: ${result.actions()}")
    }

    @Test
    fun `wooden door routes with OPEN_DOOR while iron door is rejected`() {
        val snap = baseFloor()
        // Seal wall across z = 0..8 at x = 5
        snap.fill(5, 5, 64, 67, 0, 8, CellKind.SOLID)
        // Openable wooden door at (5, 64..65, 4)
        snap.setCell(5, 64, 4, CellKind.DOOR_CLOSED_OPENABLE)
        snap.setCell(5, 65, 4, CellKind.DOOR_CLOSED_OPENABLE)

        val openableResult = PathSearch.findPath(
            snap,
            BlockPosDto(2, 64, 4),
            BlockPosDto(8, 64, 4),
            1.2,
            2000,
        )
        assertTrue(openableResult.found(), openableResult.reason())
        val doorIdx = openableResult.waypoints().indexOf(BlockPosDto(5, 64, 4))
        assertTrue(doorIdx >= 0, "Expected doorway waypoint in ${openableResult.waypoints()}")
        assertEquals(WaypointAction.OPEN_DOOR, openableResult.actions()[doorIdx])

        // Replace wooden door with iron door (classified as SOLID in TerrainSnapshot.classify)
        snap.setCell(5, 64, 4, CellKind.SOLID)
        snap.setCell(5, 65, 4, CellKind.SOLID)
        val ironResult = PathSearch.findPath(
            snap,
            BlockPosDto(2, 64, 4),
            BlockPosDto(8, 64, 4),
            1.2,
            2000,
        )
        assertFalse(ironResult.found(), "Iron door must never be routed through")
    }

    @Test
    fun `fence gate routes with OPEN_DOOR and open door routes with WALK`() {
        val snap = baseFloor()
        snap.fill(5, 5, 64, 67, 0, 8, CellKind.SOLID)
        // Fence gate is 1 block tall at y=64 with PASSABLE at y=65
        snap.setCell(5, 64, 4, CellKind.DOOR_CLOSED_OPENABLE)
        snap.setCell(5, 65, 4, CellKind.PASSABLE)
        // Add an already-open door slightly further away at z=6
        snap.setCell(5, 64, 6, CellKind.DOOR_OPEN)
        snap.setCell(5, 65, 6, CellKind.DOOR_OPEN)

        val gateOnly = TerrainSnapshot.forTesting(0, 12, 58, 72, 0, 8)
            .fill(0, 12, 58, 72, 0, 8, CellKind.PASSABLE)
            .fill(0, 12, 63, 63, 0, 8, CellKind.SOLID)
            .fill(5, 5, 64, 67, 0, 8, CellKind.SOLID)
            .setCell(5, 64, 4, CellKind.DOOR_CLOSED_OPENABLE)
            .setCell(5, 65, 4, CellKind.PASSABLE)
        val gateResult = PathSearch.findPath(gateOnly, BlockPosDto(3, 64, 4), BlockPosDto(7, 64, 4), 1.2, 2000)
        assertTrue(gateResult.found(), gateResult.reason())
        val gateIdx = gateResult.waypoints().indexOf(BlockPosDto(5, 64, 4))
        assertTrue(gateIdx >= 0)
        assertEquals(WaypointAction.OPEN_DOOR, gateResult.actions()[gateIdx])

        // With an already-open doorway nearby, lower cost prefers DOOR_OPEN over closed door
        val preferOpen = PathSearch.findPath(snap, BlockPosDto(3, 64, 5), BlockPosDto(7, 64, 5), 1.2, 2000)
        assertTrue(preferOpen.found(), preferOpen.reason())
        assertTrue(preferOpen.waypoints().contains(BlockPosDto(5, 64, 6)))
        assertFalse(preferOpen.actions().contains(WaypointAction.OPEN_DOOR))
    }

    @Test
    fun `ladder climbs up and down between vertical floors`() {
        val snap = baseFloor(minX = 0, maxX = 10, minY = 60, maxY = 74, minZ = 0, maxZ = 6, floorY = 63)
        // Upper platform at y = 67 covering x >= 5
        snap.fill(5, 10, 67, 67, 0, 6, CellKind.SOLID)
        // Solid wall blocking non-ladder vertical jump/access
        snap.fill(5, 5, 64, 66, 0, 6, CellKind.SOLID)
        // Ladder column at (4, 64..67, 3) leading onto upper platform at (5, 68, 3)
        snap.fill(4, 4, 64, 67, 3, 3, CellKind.LADDER)

        val climbUp = PathSearch.findPath(
            snap,
            BlockPosDto(2, 64, 3),
            BlockPosDto(7, 68, 3),
            1.2,
            2000,
        )
        assertTrue(climbUp.found(), climbUp.reason())
        assertTrue(climbUp.actions().contains(WaypointAction.CLIMB), "Expected CLIMB up: ${climbUp.actions()}")
        assertTrue(climbUp.waypoints().contains(BlockPosDto(4, 67, 3)))

        val climbDown = PathSearch.findPath(
            snap,
            BlockPosDto(7, 68, 3),
            BlockPosDto(2, 64, 3),
            1.2,
            2000,
        )
        assertTrue(climbDown.found(), climbDown.reason())
        assertTrue(climbDown.actions().contains(WaypointAction.CLIMB), "Expected CLIMB down: ${climbDown.actions()}")
    }

    @Test
    fun `water swimming crosses pool and exits onto dry land while avoiding lava`() {
        val snap = baseFloor(minX = 0, maxX = 12, minY = 58, maxY = 72, minZ = 0, maxZ = 8, floorY = 63)
        // Carve water trench at x = 4..6 across all z
        snap.fill(4, 6, 62, 62, 0, 8, CellKind.SOLID)
        snap.fill(4, 6, 63, 63, 0, 8, CellKind.WATER)
        // Block part of water with lava hazard so path must route around hazard inside water
        snap.setCell(5, 63, 4, CellKind.HAZARD)

        val swim = PathSearch.findPath(
            snap,
            BlockPosDto(2, 64, 4),
            BlockPosDto(8, 64, 4),
            1.2,
            2000,
        )
        assertTrue(swim.found(), swim.reason())
        assertTrue(swim.actions().contains(WaypointAction.SWIM), "Expected SWIM action: ${swim.actions()}")
        assertFalse(swim.waypoints().contains(BlockPosDto(5, 63, 4)), "Must avoid lava hazard in water")
        assertFalse(swim.waypoints().contains(BlockPosDto(5, 64, 4)), "Must avoid standing above lava hazard")
    }

    @Test
    fun `safe drops allow 1 to 3 blocks onto solid or water and reject 4 blocks and hazards`() {
        // 1-2 block safe drop
        val drop2 = baseFloor(minX = 0, maxX = 10, minY = 56, maxY = 72, minZ = 0, maxZ = 6, floorY = 61)
        drop2.fill(0, 4, 63, 63, 0, 6, CellKind.SOLID)
        val res2 = PathSearch.findPath(drop2, BlockPosDto(2, 64, 3), BlockPosDto(7, 62, 3), 1.2, 2000)
        assertTrue(res2.found(), res2.reason())
        assertTrue(res2.actions().contains(WaypointAction.DROP), "Expected DROP action: ${res2.actions()}")

        // 3-block safe drop onto solid floor
        val drop3 = baseFloor(minX = 0, maxX = 10, minY = 56, maxY = 72, minZ = 0, maxZ = 6, floorY = 60)
        drop3.fill(0, 4, 63, 63, 0, 6, CellKind.SOLID)
        val res3 = PathSearch.findPath(drop3, BlockPosDto(2, 64, 3), BlockPosDto(7, 61, 3), 1.2, 2000)
        assertTrue(res3.found(), res3.reason())
        assertTrue(res3.actions().contains(WaypointAction.DROP))

        // 3-block drop into water
        val drop3Water = baseFloor(minX = 0, maxX = 10, minY = 56, maxY = 72, minZ = 0, maxZ = 6, floorY = 59)
        drop3Water.fill(0, 4, 63, 63, 0, 6, CellKind.SOLID)
        drop3Water.fill(5, 10, 61, 61, 0, 6, CellKind.WATER)
        val res3Water = PathSearch.findPath(drop3Water, BlockPosDto(2, 64, 3), BlockPosDto(7, 61, 3), 1.2, 2000)
        assertTrue(res3Water.found(), res3Water.reason())
        assertTrue(res3Water.actions().contains(WaypointAction.SWIM))

        // 4-block drop rejected
        val drop4 = baseFloor(minX = 0, maxX = 10, minY = 56, maxY = 72, minZ = 0, maxZ = 6, floorY = 59)
        drop4.fill(0, 4, 63, 63, 0, 6, CellKind.SOLID)
        val res4 = PathSearch.findPath(drop4, BlockPosDto(2, 64, 3), BlockPosDto(7, 60, 3), 1.2, 2000)
        assertFalse(res4.found(), "4-block drop must be rejected")

        // 2-block drop onto lava HAZARD rejected
        val dropLava = baseFloor(minX = 0, maxX = 10, minY = 56, maxY = 72, minZ = 0, maxZ = 6, floorY = 61)
        dropLava.fill(0, 4, 63, 63, 0, 6, CellKind.SOLID)
        dropLava.fill(5, 5, 61, 61, 0, 6, CellKind.HAZARD)
        val resLava = PathSearch.findPath(dropLava, BlockPosDto(2, 64, 3), BlockPosDto(8, 62, 3), 1.2, 2000)
        assertFalse(resLava.found(), "Drop onto hazard must be rejected")
    }

    @Test
    fun `temp wall sealing target returns blocked cleanly within node cap`() {
        val snap = baseFloor()
        // Seal target inside a solid box
        snap.fill(6, 10, 64, 67, 2, 6, CellKind.SOLID)
        snap.setCell(8, 64, 4, CellKind.PASSABLE)
        snap.setCell(8, 65, 4, CellKind.PASSABLE)

        val result = PathSearch.findPath(snap, BlockPosDto(2, 64, 4), BlockPosDto(8, 64, 4), 2.0, 512)
        assertFalse(result.found())
        assertTrue(result.expandedNodes() <= 512)
        assertTrue(result.waypoints().isEmpty())
    }

    @Test
    fun `narrow bridge above drop or hazard sets SNEAK edge flag`() {
        val snap = baseFloor(minX = 0, maxX = 12, minY = 58, maxY = 72, minZ = 0, maxZ = 8, floorY = 59)
        // Build 1-wide solid bridge at y=63 along z=4 (drop >= 3 on both sides)
        snap.fill(0, 12, 63, 63, 4, 4, CellKind.SOLID)
        assertTrue(snap.isEdgeDropRisk(5, 64, 4))

        val res = PathSearch.findPath(snap, BlockPosDto(1, 64, 4), BlockPosDto(10, 64, 4), 1.2, 2000)
        assertTrue(res.found(), res.reason())
        assertTrue(res.actions().contains(WaypointAction.SNEAK), "Expected SNEAK along narrow bridge: ${res.actions()}")

        // Wide solid floor has no edge risk in the interior
        val wide = baseFloor()
        assertFalse(wide.isEdgeDropRisk(5, 64, 4))
    }

    @Test
    fun `zero LOS behind solid wall or closed door is rejected as goal`() {
        val wallSnap = baseFloor()
        wallSnap.fill(5, 5, 64, 66, 0, 8, CellKind.SOLID)
        // Target (6, 64, 4) is within acceptRange 2.5 from (4, 64, 4) but sealed behind wall at x=5
        val blocked = PathSearch.findPath(wallSnap, BlockPosDto(4, 64, 4), BlockPosDto(6, 64, 4), 2.5, 2000)
        assertFalse(blocked.found(), "Zero-LOS target behind solid wall must be rejected")

        // Closed wooden door also blocks LOS until opened
        val doorSnap = baseFloor()
        doorSnap.fill(5, 5, 64, 66, 0, 8, CellKind.SOLID)
        doorSnap.setCell(5, 64, 4, CellKind.DOOR_CLOSED_OPENABLE)
        doorSnap.setCell(5, 65, 4, CellKind.DOOR_CLOSED_OPENABLE)
        val viaDoor = PathSearch.findPath(doorSnap, BlockPosDto(4, 64, 4), BlockPosDto(6, 64, 4), 2.5, 2000)
        assertTrue(viaDoor.found(), viaDoor.reason())
        assertTrue(viaDoor.actions().contains(WaypointAction.OPEN_DOOR), "Must open closed door for LOS: ${viaDoor.actions()}")

        // Open door is transparent to LOS so standing adjacent already satisfies goal
        doorSnap.setCell(5, 64, 4, CellKind.DOOR_OPEN)
        doorSnap.setCell(5, 65, 4, CellKind.DOOR_OPEN)
        val openGoal = PathSearch.findPath(doorSnap, BlockPosDto(4, 64, 4), BlockPosDto(6, 64, 4), 2.5, 2000)
        assertTrue(openGoal.found())
        assertEquals(listOf(BlockPosDto(4, 64, 4)), openGoal.waypoints())
    }

    @Test
    fun `diagonal move cannot squeeze across solid corner pillars`() {
        val snap = baseFloor()
        // Diagonal wall separating (x+z <= 10) from (x+z >= 12) except corner gaps
        snap.fill(5, 5, 64, 66, 4, 8, CellKind.SOLID)
        snap.fill(6, 6, 64, 66, 0, 3, CellKind.SOLID)
        // Corner pair at (5,*,4) and (6,*,3) blocks diagonal step (5,64,3) -> (6,64,4)
        val result = PathSearch.findPath(snap, BlockPosDto(2, 64, 2), BlockPosDto(9, 64, 6), 1.2, 2000)
        assertFalse(result.found(), "Diagonal path must not cut across solid corner blocks")
    }

    @Test
    fun `R5 PathFollower write context resets pending state on job change and preserves policy across reset`() {
        val journal = OperationJournal()
        var stopFlag = false
        val follower = PathFollower()
        follower.configureClearing(true, 2)
        follower.configureWriteContext(
            journal, "job-a", "step-1", BooleanSupplier { stopFlag }, IntSupplier { 1 },
        )
        assertEquals(1, follower.effectiveRemainingBreakBudget())
        assertFalse(follower.isStopped)

        stopFlag = true
        assertTrue(follower.isStopped)

        // reset() clears clearing budget while preserving write context for next goal
        follower.reset()
        assertFalse(follower.isAllowClear)
        assertEquals(0, follower.remainingBreakBudget)
        assertEquals(0, follower.effectiveRemainingBreakBudget())
        assertTrue(follower.isStopped)

        // Reconfiguring write context with null clears stop flag cleanly
        follower.configureWriteContext(null, null, null, null, null)
        assertFalse(follower.isStopped)

        // Missing journal op record returns MISSING cleanly instead of advancing
        assertEquals(
            PathFollower.PendingOpPoll.MISSING,
            PathFollower.pollPendingBlockOp(journal, "op-does-not-exist", 0, 30, 10L, "timeout"),
        )
    }

    @Test
    fun `DimensionModifySnapshot matches live isBlockProtectedForModify on every cell`() {
        val emptyPolicy = AccessPolicy()
        val emptyDims = listOf(null, "", "   ", "minecraft:overworld", "minecraft:the_nether", "minecraft:the_end")
        for (dim in emptyDims) {
            val snap = emptyPolicy.snapshotModifyForDimension(dim)
            assertTrue(snap.isEmpty, "Empty policy snapshot must report isEmpty for dim=$dim")
            for (x in -3..3) {
                for (y in -2..2) {
                    for (z in -3..3) {
                        assertFalse(snap.isProtected(x, y, z))
                        assertEquals(emptyPolicy.isBlockProtectedForModify(dim, BlockPosDto(x, y, z)), snap.isProtected(x, y, z))
                    }
                }
            }
        }

        val policy = AccessPolicy()
        // Overworld zones (including inverted min/max corners and overlapping zones)
        policy.setZone("ow-neg", "minecraft:overworld", BlockPosDto(-4, 2, -3), BlockPosDto(-8, -2, -7))
        policy.setZone("ow-pos", "minecraft:overworld", BlockPosDto(2, -1, 1), BlockPosDto(5, 3, 4))
        policy.setZone("ow-overlap", null, BlockPosDto(4, 1, 3), BlockPosDto(7, 4, 6))
        // Nether zone with distinct coordinates
        policy.setZone("nether-base", "minecraft:the_nether", BlockPosDto(-2, -3, -2), BlockPosDto(2, 1, 2))
        // End-only chest (dimension with chests and zero zones)
        policy.setPrivateChest("minecraft:the_end", BlockPosDto(0, 0, 0))
        policy.setPrivateChest("minecraft:the_end", BlockPosDto(-9, 4, 9))
        // Overworld chests (positive, negative, origin, boundary, inside zone, unsorted insertion)
        val owChests = listOf(
            BlockPosDto(9, -4, -9),
            BlockPosDto(-9, 4, 9),
            BlockPosDto(0, 0, 0),
            BlockPosDto(-8, -2, -7),
            BlockPosDto(3, 0, 2),
            BlockPosDto(-1, -1, -1),
            BlockPosDto(6, 5, -2),
        )
        for (c in owChests) {
            policy.setPrivateChest("minecraft:overworld", c)
        }
        // Nether chests
        policy.setPrivateChest("minecraft:the_nether", BlockPosDto(8, 3, -5))
        policy.setPrivateChest("minecraft:the_nether", BlockPosDto(-5, -4, 8))

        // Verify exhaustive grid across positive/negative coordinates and all zone/chest boundaries
        val dimsToCheck = listOf(null, "", "  minecraft:overworld  ", "minecraft:overworld", "minecraft:the_nether", "minecraft:the_end", "modded:empty_dim")
        for (dim in dimsToCheck) {
            val snap = policy.snapshotModifyForDimension(dim)
            assertEquals(dim == "modded:empty_dim", snap.isEmpty, "Unexpected isEmpty for dim=$dim")
            var protectedCount = 0
            for (x in -10..10) {
                for (y in -5..5) {
                    for (z in -10..10) {
                        val expected = policy.isBlockProtectedForModify(dim, BlockPosDto(x, y, z))
                        val actual = snap.isProtected(x, y, z)
                        if (expected != actual) {
                            assertEquals(expected, actual, "Mismatch at dim=$dim pos=($x,$y,$z)")
                        }
                        if (actual) protectedCount++
                    }
                }
            }
            if (dim == "modded:empty_dim") {
                assertEquals(0, protectedCount)
            } else {
                assertTrue(protectedCount > 0, "Expected protected cells for dim=$dim")
            }
        }

        // Verify extreme valid Minecraft coordinates (negative build height and large X/Z)
        val extremePos = listOf(
            BlockPosDto(-20000000, -64, 20000000),
            BlockPosDto(20000000, 319, -20000000),
            BlockPosDto(-20000001, -64, 20000000),
            BlockPosDto(20000000, 320, -20000000),
        )
        policy.setPrivateChest("minecraft:overworld", extremePos[0])
        policy.setPrivateChest("minecraft:overworld", extremePos[1])
        val extremeSnap = policy.snapshotModifyForDimension("minecraft:overworld")
        for (p in extremePos) {
            assertEquals(policy.isBlockProtectedForModify("minecraft:overworld", p), extremeSnap.isProtected(p.x(), p.y(), p.z()), "Extreme mismatch at $p")
        }

        // Verify snapshot remains immutable after subsequent policy mutations
        val frozenSnap = policy.snapshotModifyForDimension("minecraft:overworld")
        val addedChest = BlockPosDto(12, 12, 12)
        assertFalse(frozenSnap.isProtected(12, 12, 12))
        policy.setPrivateChest("minecraft:overworld", addedChest)
        assertFalse(frozenSnap.isProtected(12, 12, 12))
        assertTrue(policy.isBlockProtectedForModify("minecraft:overworld", addedChest))
        assertTrue(policy.snapshotModifyForDimension("minecraft:overworld").isProtected(12, 12, 12))
    }

    @Test
    fun `B1 overhead log 3 to 4 blocks up reuses stand pos while legacy move_to keeps vertical rule`() {
        val snap = baseFloor(minX = 0, maxX = 10, minY = 58, maxY = 74, minZ = 0, maxZ = 8, floorY = 63)
        // Overhead log at y=68 (4 blocks above stand feet y=64; eye y=65.62, bottom face y=68.0 -> dist 2.38)
        val overhead = BlockPosDto(3, 68, 4)
        snap.setCell(overhead.x(), overhead.y(), overhead.z(), CellKind.SOLID)

        // Legacy move_to/follow rule stays unchanged (Math.abs(y - ty) <= 2 truncates y=68 from y=64)
        val legacyMove = PathSearch.findPath(snap, BlockPosDto(3, 64, 4), overhead, 4.5, 2000)
        assertFalse(legacyMove.found(), "move_to must preserve its original 2-block vertical arrival rule")

        // Interaction approach mode evaluates eye-to-hit reach and reuses current stand pos without moving
        val direct = PathSearch.findInteractionPath(
            snap, BlockPosDto(3, 64, 4), overhead, 2000, SearchOptions.DEFAULT,
            InteractionGoal.forBreak(null),
        )
        assertTrue(direct.found(), direct.path().reason())
        assertTrue(direct.reusedCurrentStandPos(), "Already-reachable overhead log must reuse stand pos")
        assertEquals(0, direct.path().expandedNodes())
        assertEquals(listOf(BlockPosDto(3, 64, 4)), direct.path().waypoints())
        assertEquals(Direction.DOWN, direct.hitCandidate()!!.face())
        assertEquals(68.0, direct.hitCandidate()!!.hitVec()!!.y, 1e-4)

        // Starting slightly further away (6 blocks horizontally) walks directly into reach without bogus detour
        val approach = PathSearch.findInteractionPath(
            snap, BlockPosDto(9, 64, 4), overhead, 2000, SearchOptions.DEFAULT,
            InteractionGoal.forBreak(null),
        )
        assertTrue(approach.found(), approach.path().reason())
        assertFalse(approach.reusedCurrentStandPos())
        val stand = approach.standPos()!!
        assertTrue(stand.x() >= 4, "Should stop as soon as eye reaches overhead log (no forced stand directly beneath): $stand")
        assertTrue(approach.hitCandidate()!!.reachable())
        assertTrue(Vec3(stand.x() + 0.5, 65.62, stand.z() + 0.5).distanceTo(approach.hitCandidate()!!.hitVec()!!) <= 4.5 + 1e-4)
    }

    @Test
    fun `B1 TargetReachPolicy probes angled leaves, sapling-adjacent exposed face, slab, and stair`() {
        val snap = baseFloor(minX = 0, maxX = 12, minY = 58, maxY = 74, minZ = 0, maxZ = 8, floorY = 63)

        // 1. Exposed face next to a sapling: center ray hits sapling OUTLINE box, inset probe misses sapling and hits log
        val logPos = BlockPosDto(5, 64, 4)
        val saplingPos = BlockPosDto(4, 64, 4)
        snap.setCell(logPos.x(), logPos.y(), logPos.z(), CellKind.SOLID)
        // Vanilla sapling OUTLINE shape [2/16..14/16, 0..12/16, 2/16..14/16]
        snap.setCell(saplingPos.x(), saplingPos.y(), saplingPos.z(), CellKind.PASSABLE)
        snap.setOutlineBoxes(saplingPos.x(), saplingPos.y(), saplingPos.z(), listOf(AABB(0.125, 0.0, 0.125, 0.875, 0.75, 0.875)))

        // From real standing eye height (3.2, 65.62, 4.5), center ray (5.0, 64.5, 4.5) hits sapling top first
        // (never blindly ignored), while sight-biased upper point (5.0, 64.92, 4.5) clears the sapling and hits WEST.
        val eyeInFrontOfSapling = Vec3(3.2, 65.62, 4.5)
        val recordedRays = mutableListOf<Vec3>()
        val rawPort = snap.asRaycastPort()
        val spyPort = object : RaycastPort {
            override fun isChunkLoaded(pos: BlockPos) = rawPort.isChunkLoaded(pos)
            override fun getOutlineBoxes(pos: BlockPos) = rawPort.getOutlineBoxes(pos)
            override fun clipFirstHit(from: Vec3, to: Vec3): RayHit {
                recordedRays.add(to)
                return rawPort.clipFirstHit(from, to)
            }
        }
        val saplingHit = TargetReachPolicy.resolve(
            spyPort, eyeInFrontOfSapling, ActionKind.BREAK, logPos, null, Direction.WEST, null, TickBudget.defaultTick(),
        )
        assertTrue(saplingHit.reachable(), "Upper/side inset on WEST face should miss sapling: ${saplingHit.failureReason()}")
        assertEquals(Direction.WEST, saplingHit.face())
        assertTrue(recordedRays.size >= 2, "Center ray must hit sapling first (never blindly ignore sapling!)")
        assertTrue(saplingHit.hitVec()!!.y > 64.75 || saplingHit.hitVec()!!.z < 4.125 || saplingHit.hitVec()!!.z > 4.875)

        // Probe order strictly starts with face center, then sight-biased point, then <= 4 inset points
        val probes = TargetReachPolicy.buildFaceProbePoints(
            Vec3(3.2, 64.8, 4.2), logPos.toBlockPos(), AABB(0.0, 0.0, 0.0, 1.0, 1.0, 1.0), Direction.WEST,
        )
        assertEquals(Vec3(5.0, 64.5, 4.5), probes[0], "First probe must be face center")
        assertTrue(probes.size in 2..TargetReachPolicy.MAX_PROBES_PER_FACE)

        // 2. Angled leaves partially blocking center line while corner remains visible
        val leafSnap = baseFloor(minX = 0, maxX = 12, minY = 58, maxY = 74, minZ = 0, maxZ = 8, floorY = 63)
        val leafTarget = BlockPosDto(5, 66, 4)
        leafSnap.setCell(leafTarget.x(), leafTarget.y(), leafTarget.z(), CellKind.SOLID)
        // Partial foliage box blocks center ray from (3.5, 66.62, 2.5) while upper corner misses foliage and hits NORTH face
        leafSnap.setCell(4, 66, 3, CellKind.PASSABLE)
        leafSnap.setOutlineBoxes(4, 66, 3, listOf(AABB(0.0, 0.0, 0.0, 0.65, 0.65, 1.0)))
        val leafHit = TargetReachPolicy.resolve(
            leafSnap.asRaycastPort(), Vec3(3.5, 66.62, 2.5), ActionKind.BREAK, leafTarget, null, Direction.NORTH, null, TickBudget.defaultTick(),
        )
        assertTrue(leafHit.reachable(), "Angled leaf must hit exposed corner region: ${leafHit.failureReason()}")
        assertEquals(Direction.NORTH, leafHit.face())
        assertNotNull(leafHit.hitVec())

        // 3. Bottom slab hits real top surface y=64.5 (never empty air at y=65.0)
        val slabSnap = baseFloor(minX = 0, maxX = 10, minY = 58, maxY = 72, minZ = 0, maxZ = 8, floorY = 63)
        val slabPos = BlockPosDto(4, 64, 4)
        slabSnap.setCell(slabPos.x(), slabPos.y(), slabPos.z(), CellKind.SLAB_BOTTOM)
        val slabHit = TargetReachPolicy.resolve(
            slabSnap.asRaycastPort(), Vec3(2.5, 65.62, 4.5), ActionKind.BREAK, slabPos, null, Direction.UP, null, TickBudget.defaultTick(),
        )
        assertTrue(slabHit.reachable(), slabHit.failureReason())
        assertEquals(Direction.UP, slabHit.face())
        assertEquals(64.5, slabHit.hitVec()!!.y, 1e-4)

        // 4. Two-box bottom stair hits actual upper tread top face (z=4.75, y=65.0)
        val stairSnap = baseFloor(minX = 0, maxX = 10, minY = 58, maxY = 72, minZ = 0, maxZ = 8, floorY = 63)
        val stairPos = BlockPosDto(4, 64, 4)
        stairSnap.setCell(stairPos.x(), stairPos.y(), stairPos.z(), CellKind.STAIRS)
        stairSnap.setOutlineBoxes(
            stairPos.x(), stairPos.y(), stairPos.z(),
            listOf(AABB(0.0, 0.0, 0.0, 1.0, 0.5, 1.0), AABB(0.0, 0.5, 0.5, 1.0, 1.0, 1.0)),
        )
        val stairHit = TargetReachPolicy.resolve(
            stairSnap.asRaycastPort(), Vec3(4.5, 66.2, 6.2), ActionKind.USE_BLOCK, stairPos, null, Direction.UP, null, TickBudget.defaultTick(),
        )
        assertTrue(stairHit.reachable(), stairHit.failureReason())
        assertEquals(Direction.UP, stairHit.face())
        assertEquals(65.0, stairHit.hitVec()!!.y, 1e-4)
        assertTrue(stairHit.hitVec()!!.z in 4.5..5.0, "Expected hit on upper stair tread: ${stairHit.hitVec()}")
        assertEquals(BlockPosDto(4, 65, 4), stairHit.placePos(), "USE_BLOCK placePos tracks hit face neighbor")
    }

    @Test
    fun `B1 negative reach cases reject wall, occluded requested face, replaced target, denied support, crouch, and cliff`() {
        val snap = baseFloor(minX = 0, maxX = 12, minY = 58, maxY = 74, minZ = 0, maxZ = 8, floorY = 63)
        val target = BlockPosDto(6, 65, 4)
        snap.setCell(target.x(), target.y(), target.z(), CellKind.SOLID)

        // 1. Solid wall completely blocks target
        snap.fill(5, 5, 64, 67, 2, 6, CellKind.SOLID)
        val behindWall = TargetReachPolicy.resolve(
            snap.asRaycastPort(), Vec3(3.5, 65.62, 4.5), ActionKind.BREAK, target, null, null, null, TickBudget.defaultTick(),
        )
        assertFalse(behindWall.reachable(), "Solid wall must block target")
        assertTrue(behindWall.failureReason().contains("obstructed") || behindWall.failureReason().contains("occluded"))

        // 2. Explicitly requested face completely occluded MUST NEVER silently switch to an exposed face
        val occludeSnap = baseFloor(minX = 0, maxX = 12, minY = 58, maxY = 74, minZ = 0, maxZ = 8, floorY = 63)
        occludeSnap.setCell(5, 64, 4, CellKind.SOLID) // target
        occludeSnap.setCell(5, 64, 3, CellKind.SOLID) // occludes NORTH face completely
        val lockedNorth = TargetReachPolicy.resolve(
            occludeSnap.asRaycastPort(), Vec3(3.5, 65.62, 2.5), ActionKind.BREAK,
            BlockPosDto(5, 64, 4), null, Direction.NORTH, null, TickBudget.defaultTick(),
        )
        assertFalse(lockedNorth.reachable(), "Occluded requested NORTH face must never silently switch to WEST/UP")
        assertTrue(lockedNorth.failureReason().contains("north"), "Reason should name blocked face: ${lockedNorth.failureReason()}")

        val unspecified = TargetReachPolicy.resolve(
            occludeSnap.asRaycastPort(), Vec3(3.5, 65.62, 2.5), ActionKind.BREAK,
            BlockPosDto(5, 64, 4), null, null, null, TickBudget.defaultTick(),
        )
        assertTrue(unspecified.reachable(), "Unspecified face may probe other exposed faces")
        assertTrue(unspecified.face() == Direction.WEST || unspecified.face() == Direction.UP)

        // 3. Target replaced by air (empty OUTLINE shape) fails cleanly
        occludeSnap.setCell(5, 64, 4, CellKind.PASSABLE)
        val replaced = TargetReachPolicy.resolve(
            occludeSnap.asRaycastPort(), Vec3(3.5, 65.62, 4.5), ActionKind.BREAK,
            BlockPosDto(5, 64, 4), null, null, null, TickBudget.defaultTick(),
        )
        assertFalse(replaced.reachable())
        assertTrue(replaced.failureReason().contains("empty selection shape"))

        // 4. Support-face protection denied for PLACE (explicit face fails; unspecified skips denied support)
        val placeSnap = baseFloor(minX = 0, maxX = 10, minY = 58, maxY = 72, minZ = 0, maxZ = 8, floorY = 63)
        placeSnap.setProtected(5, 63, 4, true)
        val deniedExplicit = TargetReachPolicy.resolve(
            placeSnap.asRaycastPort(), Vec3(3.5, 65.62, 4.5), ActionKind.PLACE,
            BlockPosDto(5, 64, 4), BlockPosDto(5, 63, 4), Direction.UP, null, TickBudget.defaultTick(),
            Predicate { pos -> !placeSnap.isProtected(pos.x(), pos.y(), pos.z()) },
        )
        assertFalse(deniedExplicit.reachable(), "Protected explicit support face must be rejected")
        // With unspecified face and unprotected side support at (4, 64, 4), skips protected (5, 63, 4)
        placeSnap.setCell(4, 64, 4, CellKind.SOLID)
        val fallbackPlace = TargetReachPolicy.resolve(
            placeSnap.asRaycastPort(), Vec3(2.5, 64.5, 4.5), ActionKind.PLACE,
            BlockPosDto(5, 64, 4), null, null, null, TickBudget.defaultTick(),
            Predicate { pos -> !placeSnap.isProtected(pos.x(), pos.y(), pos.z()) },
        )
        assertFalse(fallbackPlace.supportPos() == BlockPosDto(5, 63, 4), "Must never select protected support face")
        // With unprotected support adjacent and exposed from eye, skips protected (5, 63, 4) and succeeds on (5, 64, 5)
        placeSnap.setCell(4, 64, 4, CellKind.PASSABLE)
        placeSnap.setCell(5, 64, 5, CellKind.SOLID)
        val exposedPlace = TargetReachPolicy.resolve(
            placeSnap.asRaycastPort(), Vec3(5.5, 64.5, 3.5), ActionKind.PLACE,
            BlockPosDto(5, 64, 4), null, null, null, TickBudget.defaultTick(),
            Predicate { pos -> !placeSnap.isProtected(pos.x(), pos.y(), pos.z()) },
        )
        assertTrue(exposedPlace.reachable(), "Exposed unprotected support face should succeed: ${exposedPlace.failureReason()}")
        assertEquals(BlockPosDto(5, 64, 5), exposedPlace.supportPos())
        assertEquals(Direction.NORTH, exposedPlace.face())

        // 5. Crouched eye height (64 + 1.27 = 65.27) makes high log at y=70 unreachable (4.73 > 4.5),
        //    while standing eye height (64 + 1.62 = 65.62) reaches bottom face y=70.0 (4.38 <= 4.5)
        val highSnap = baseFloor(minX = 0, maxX = 8, minY = 58, maxY = 74, minZ = 0, maxZ = 8, floorY = 63)
        val highLog = BlockPosDto(4, 70, 4)
        highSnap.setCell(highLog.x(), highLog.y(), highLog.z(), CellKind.SOLID)
        val standingRes = PathSearch.findInteractionPath(
            highSnap, BlockPosDto(4, 64, 4), highLog, 1000, SearchOptions.DEFAULT,
            InteractionGoal(ActionKind.BREAK, Direction.DOWN, null, false, false, null, null, null, null),
        )
        assertTrue(standingRes.found(), "Standing eye height 1.62 must reach y=70 bottom face")
        val crouchedRes = PathSearch.findInteractionPath(
            highSnap, BlockPosDto(4, 64, 4), highLog, 1000, SearchOptions.DEFAULT,
            InteractionGoal(ActionKind.BREAK, Direction.DOWN, null, true, false, null, null, null, null),
        )
        assertFalse(crouchedRes.found(), "Crouched eye height 1.27 must reject unreachable y=70 target")

        // 6. Cliff / unsafe stand positions (void, hazard, edge drop when avoidEdgeDrop=true) are rejected
        val cliffSnap = TerrainSnapshot.forTesting(0, 8, 56, 72, 0, 8)
            .fill(0, 8, 56, 72, 0, 8, CellKind.PASSABLE)
            .fill(0, 3, 63, 63, 0, 8, CellKind.SOLID) // cliff ends at x=3, void for x>=4
        cliffSnap.setCell(7, 64, 4, CellKind.SOLID) // target across void chasm
        assertFalse(PathSearch.isSafeInteractionStand(cliffSnap, 4, 64, 4, false), "Air over void must be rejected")
        assertFalse(PathSearch.isSafeInteractionStand(cliffSnap, 3, 64, 4, true), "Cliff edge must be rejected when avoidEdgeDrop=true")
        val cliffPath = PathSearch.findInteractionPath(
            cliffSnap, BlockPosDto(1, 64, 4), BlockPosDto(7, 64, 4), 1000, SearchOptions.DEFAULT,
            InteractionGoal(ActionKind.BREAK, null, null, false, true, null, null, null, null),
        )
        assertFalse(cliffPath.found(), "Must never stand over void or on rejected cliff edge")
    }

    @Test
    fun `isDeepVoidBelow returns true at snapshot minY, raycastExact hits open door or ladder outline, and orderFacesBySight checks each box`() {
        // 1. Only 1 passable cell below y=61 before hitting minY=60 -> still deep void
        val nearBottom = TerrainSnapshot.forTesting(0, 2, 60, 64, 0, 2)
            .fill(0, 2, 60, 64, 0, 2, CellKind.PASSABLE)
        assertTrue(nearBottom.isDeepVoidBelow(1, 61, 1))
        nearBottom.setCell(1, 60, 1, CellKind.SOLID)
        assertFalse(nearBottom.isDeepVoidBelow(1, 61, 1))

        // 2. raycastExact hits DOOR_OPEN and LADDER when outline boxes are present (only WATER is skipped)
        val raySnap = TerrainSnapshot.forTesting(0, 4, 63, 66, 0, 2)
            .fill(0, 4, 63, 66, 0, 2, CellKind.PASSABLE)
            .setCell(2, 64, 1, CellKind.DOOR_OPEN)
            .setOutlineBoxes(2, 64, 1, listOf(AABB(0.0, 0.0, 0.0, 0.1875, 1.0, 1.0)))
        val doorHit = raySnap.asRaycastPort().clipFirstHit(Vec3(0.5, 64.5, 1.5), Vec3(3.5, 64.5, 1.5))
        assertEquals(TargetReachPolicy.RayHitKind.BLOCK, doorHit.kind())
        assertEquals(BlockPos(2, 64, 1), doorHit.blockPos())

        raySnap.setCell(2, 64, 1, CellKind.LADDER)
            .setOutlineBoxes(2, 64, 1, listOf(AABB(0.0, 0.0, 0.0, 0.1875, 1.0, 1.0)))
        val ladderHit = raySnap.asRaycastPort().clipFirstHit(Vec3(0.5, 64.5, 1.5), Vec3(3.5, 64.5, 1.5))
        assertEquals(TargetReachPolicy.RayHitKind.BLOCK, ladderHit.kind())
        assertEquals(BlockPos(2, 64, 1), ladderHit.blockPos())

        // 3. orderFacesBySight checks constituent boxes individually rather than their union AABB
        // Eye sits inside the gap between two thin plates (inside union, outside each plate) facing +X plate's WEST face.
        val westPlate = AABB(0.0, 0.0, 0.0, 0.2, 1.0, 1.0)
        val eastPlate = AABB(0.8, 0.0, 0.0, 1.0, 1.0, 1.0)
        val ordered = TargetReachPolicy.orderFacesBySight(
            Vec3(0.5, 0.5, 0.5),
            BlockPos(0, 0, 0),
            listOf(westPlate, eastPlate),
            null
        )
        assertTrue(ordered.contains(Direction.WEST))
        assertTrue(ordered.contains(Direction.EAST))
        assertFalse(ordered.contains(Direction.UP), "Eye at y=0.5 between plates should not see UP faces on plates spanning y=0..1")
    }

    @Test
    fun `long-range snapshot anchors around start for frontier segmentation and preserves fence height above 1_0`() {
        // 1. >64-block move_to anchors bounds on start (never midpoint) with widened vertical margin -8..+10
        val bounds = TerrainSnapshot.computeCaptureBounds(0, 64, 0, 100, 64, 0, 10, -64, 319)
        val minX = bounds[0]
        val maxX = bounds[1]
        val minY = bounds[2]
        val maxY = bounds[3]
        val minZ = bounds[4]
        val maxZ = bounds[5]
        assertTrue(0 in minX..maxX, "Start X must stay inside anchored snapshot: [$minX..$maxX]")
        assertFalse(100 in minX..maxX, "Target X beyond cap must trigger frontier segmentation: [$minX..$maxX]")
        assertEquals(56, minY)
        assertEquals(74, maxY)
        assertEquals(-32, minZ)
        assertEquals(32, maxZ)

        val segSnap = baseFloor(minX = minX, maxX = maxX, minY = 58, maxY = 72, minZ = minZ, maxZ = maxZ, floorY = 63)
        val frontier = TerrainSnapshot.computeFrontierTarget(BlockPosDto(0, 64, 0), BlockPosDto(100, 64, 0), segSnap)
        assertTrue(segSnap.isInBounds(frontier.x(), frontier.y(), frontier.z()))
        assertTrue(frontier.x() >= 25, "Frontier should advance toward +X target: $frontier")
        assertTrue(PathSearch.findPath(segSnap, BlockPosDto(0, 64, 0), frontier, 2.0, 2000).found())

        // 2. Fence/wall height >1.0 (1.5 -> 24 sixteenths) is preserved and blocks 1-block jump onto fence top
        assertEquals(24, TerrainSnapshot.heightSixteenthsFromMaxY(1.5))
        val fenceSnap = baseFloor(minX = 0, maxX = 8, minY = 58, maxY = 72, minZ = 0, maxZ = 6, floorY = 63)
        fenceSnap.fill(4, 4, 64, 64, 0, 6, CellKind.SOLID)
        for (z in 0..6) {
            fenceSnap.setCell(4, 64, z, CellKind.SOLID, TerrainSnapshot.heightSixteenthsFromMaxY(1.5))
        }
        assertEquals(24, fenceSnap.surfaceHeightSixteenths(4, 64, 3))
        assertEquals(65.5, fenceSnap.surfaceTopY(4, 64, 3), 1e-6)
        assertEquals(65.5, fenceSnap.standFootY(4, 65, 3), 1e-6)
        assertFalse(
            PathSearch.findPath(fenceSnap, BlockPosDto(2, 64, 3), BlockPosDto(6, 64, 3), 1.0, 2000).found(),
            "1.5-tall fence wall must not flatten to 1.0 or be jumpable",
        )
    }

    @Test
    fun `gap-jump crosses 1-block non-hazard pit and staircase clearing digs upward`() {
        val gapSnap = baseFloor(minX = 0, maxX = 10, minY = 58, maxY = 72, minZ = 0, maxZ = 6, floorY = 63)
        gapSnap.fill(5, 5, 58, 63, 0, 6, CellKind.PASSABLE)
        val gapRes = PathSearch.findPath(gapSnap, BlockPosDto(2, 64, 3), BlockPosDto(8, 64, 3), 0.5, 2000)
        assertTrue(gapRes.found(), gapRes.reason())
        assertTrue(gapRes.actions().contains(WaypointAction.JUMP), "Expected gap JUMP: ${gapRes.actions()}")
        assertTrue(
            PathSearch.validateRemainingSubroute(gapSnap, gapRes.waypoints(), gapRes.actions(), 0, SearchOptions.DEFAULT).valid(),
        )

        val stairSnap = baseFloor(minX = 0, maxX = 10, minY = 58, maxY = 74, minZ = 0, maxZ = 6, floorY = 63)
        // Solid cliff face rising from x=5 (y=64..66) with open tunnel top at (6, 65..66, 3)
        stairSnap.fill(5, 10, 64, 64, 0, 6, CellKind.SOLID)
        stairSnap.fill(5, 5, 65, 66, 0, 6, CellKind.SOLID)
        val stairRes = PathSearch.findPath(
            stairSnap, BlockPosDto(3, 64, 3), BlockPosDto(7, 65, 3), 1.0, 2000, SearchOptions.clearing(2),
        )
        assertTrue(stairRes.found(), stairRes.reason())
        assertTrue(stairRes.actions().contains(WaypointAction.CLEAR_BLOCK), "Expected staircase CLEAR_BLOCK: ${stairRes.actions()}")
    }
}
