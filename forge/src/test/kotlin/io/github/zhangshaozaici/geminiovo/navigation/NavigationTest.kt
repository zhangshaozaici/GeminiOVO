package io.github.zhangshaozaici.geminiovo.navigation

import io.github.zhangshaozaici.geminiovo.interaction.TargetReachPolicy
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto
import io.github.zhangshaozaici.geminiovo.navigation.PathSearch.InteractionGoal
import io.github.zhangshaozaici.geminiovo.navigation.PathSearch.SearchOptions
import io.github.zhangshaozaici.geminiovo.navigation.PathSearch.WaypointAction
import io.github.zhangshaozaici.geminiovo.navigation.TerrainSnapshot.CellKind
import io.github.zhangshaozaici.geminiovo.navigation.TerrainSnapshot.HazardKind
import net.minecraft.core.Direction
import net.minecraft.world.phys.Vec3
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class NavigationTest {

    private fun flatWorld(
        minX: Int = -2,
        maxX: Int = 8,
        minY: Int = 60,
        maxY: Int = 70,
        minZ: Int = -3,
        maxZ: Int = 3,
        floorY: Int = 63
    ): TerrainSnapshot {
        val snap = TerrainSnapshot.forTesting(minX, maxX, minY, maxY, minZ, maxZ)
        snap.fill(minX, maxX, minY, maxY, minZ, maxZ, CellKind.PASSABLE)
        snap.fill(minX, maxX, floorY, floorY, minZ, maxZ, CellKind.SOLID)
        return snap
    }

    @Test
    fun `snapshot bounds reject oversized span and treat outside cells as unloaded`() {
        assertThrows(IllegalArgumentException::class.java) {
            TerrainSnapshot.forTesting(0, 65, 60, 70, 0, 10)
        }
        val snap = TerrainSnapshot.forTesting(0, 4, 60, 66, 0, 4)
        assertEquals(CellKind.UNLOADED, snap.get(1, 64, 1))
        assertEquals(CellKind.UNLOADED, snap.get(9, 64, 1))
        assertFalse(snap.isModifiable(1, 64, 1))

        snap.fill(0, 4, 63, 63, 0, 4, CellKind.SOLID)
        snap.fill(0, 4, 64, 66, 0, 4, CellKind.PASSABLE)
        val res = PathSearch.findPath(snap, BlockPosDto(0, 64, 0), BlockPosDto(5, 64, 0), 0.8, 256)
        assertFalse(res.found())
    }

    @Test
    fun `slab and stair transitions step smoothly without unnecessary clearing`() {
        val snap = flatWorld(maxX = 6)
        snap.setCell(1, 64, 0, CellKind.SLAB_BOTTOM, 8)
        snap.setCell(2, 64, 0, CellKind.STAIRS, 12)
        snap.setCell(3, 64, 0, CellKind.SOLID)
        snap.setCell(4, 64, 0, CellKind.SOLID)
        snap.setCell(5, 64, 0, CellKind.SOLID)

        val res = PathSearch.findPath(snap, BlockPosDto(0, 64, 0), BlockPosDto(4, 65, 0), 0.8, 512)
        assertTrue(res.found(), res.reason())
        assertEquals(0, res.clearCount())
        assertEquals(0, res.placesPlanned())
        assertTrue(res.waypoints().any { it.x() == 1 && it.y() == 64 })
        assertTrue(res.waypoints().any { it.x() == 2 && it.y() == 64 })
    }

    @Test
    fun `wooden door emits OPEN_DOOR while iron-door solid blocks without clearing`() {
        val wooden = flatWorld(maxX = 4)
        wooden.fill(2, 2, 64, 67, -3, 3, CellKind.SOLID)
        wooden.setCell(2, 64, 0, CellKind.DOOR_CLOSED_OPENABLE)
        wooden.setCell(2, 65, 0, CellKind.DOOR_CLOSED_OPENABLE)

        assertTrue(wooden.requiresDoorOpen(2, 64, 0))
        val openRes = PathSearch.findPath(wooden, BlockPosDto(0, 64, 0), BlockPosDto(4, 64, 0), 0.8, 512)
        assertTrue(openRes.found(), openRes.reason())
        assertTrue(openRes.actions().contains(WaypointAction.OPEN_DOOR))

        val iron = flatWorld(maxX = 4)
        iron.fill(2, 2, 64, 67, -3, 3, CellKind.SOLID)
        // Iron door maps to CellKind.SOLID in TerrainSnapshot.classifyPacked
        iron.setClearable(2, 64, 0, false)
        iron.setClearable(2, 65, 0, false)
        assertFalse(iron.requiresDoorOpen(2, 64, 0))
        val ironRes = PathSearch.findPath(iron, BlockPosDto(0, 64, 0), BlockPosDto(4, 64, 0), 0.8, 512)
        assertFalse(ironRes.found())
    }

    @Test
    fun `ladder climb water swim and hazard avoidance route safely`() {
        val climb = flatWorld(maxX = 4, maxY = 70)
        climb.fill(2, 4, 64, 65, -2, 2, CellKind.SOLID)
        climb.setCell(1, 64, 0, CellKind.LADDER)
        climb.setCell(1, 65, 0, CellKind.LADDER)
        climb.setCell(1, 66, 0, CellKind.LADDER)
        val climbRes = PathSearch.findPath(climb, BlockPosDto(0, 64, 0), BlockPosDto(3, 66, 0), 0.8, 512)
        assertTrue(climbRes.found(), climbRes.reason())
        assertTrue(climbRes.actions().contains(WaypointAction.CLIMB))

        val pool = flatWorld(maxX = 5, minZ = -1, maxZ = 1)
        pool.fill(2, 3, 64, 64, -1, 1, CellKind.WATER)
        pool.fill(2, 3, 63, 63, -1, 1, CellKind.SOLID)
        val swimRes = PathSearch.findPath(pool, BlockPosDto(0, 64, 0), BlockPosDto(5, 64, 0), 0.8, 512)
        assertTrue(swimRes.found(), swimRes.reason())
        assertTrue(swimRes.actions().contains(WaypointAction.SWIM))

        val lava = flatWorld(maxX = 4, minZ = 0, maxZ = 0)
        lava.setHazard(2, 63, 0, HazardKind.LAVA)
        lava.setHazard(2, 64, 0, HazardKind.LAVA)
        assertFalse(PathSearch.findPath(lava, BlockPosDto(0, 64, 0), BlockPosDto(4, 64, 0), 0.8, 512).found())

        val voidGap = flatWorld(maxX = 4, minZ = 0, maxZ = 0, minY = 58)
        voidGap.fill(1, 3, 58, 63, 0, 0, CellKind.PASSABLE)
        assertTrue(voidGap.isDeepVoidBelow(2, 64, 0))
        assertFalse(PathSearch.findPath(voidGap, BlockPosDto(0, 64, 0), BlockPosDto(4, 64, 0), 0.8, 512).found())
    }

    @Test
    fun `gap jump clears 1-wide pit and staircase clearing obeys budget and protection`() {
        val gap = flatWorld(maxX = 4, minZ = 0, maxZ = 0, minY = 58)
        gap.fill(1, 1, 58, 63, 0, 0, CellKind.PASSABLE)
        val jumpRes = PathSearch.findPath(gap, BlockPosDto(0, 64, 0), BlockPosDto(2, 64, 0), 0.8, 512)
        assertTrue(jumpRes.found(), jumpRes.reason())
        assertTrue(jumpRes.actions().contains(WaypointAction.JUMP))
        assertEquals(0, jumpRes.placesPlanned())

        val wall = flatWorld(maxX = 4, minZ = 0, maxZ = 0)
        // 3-high wall forces walking through (2,64..65,0) rather than climbing over (2,65,0)
        wall.setCell(2, 64, 0, CellKind.SOLID)
        wall.setCell(2, 65, 0, CellKind.SOLID)
        wall.setCell(2, 66, 0, CellKind.SOLID)
        assertFalse(PathSearch.findPath(wall, BlockPosDto(0, 64, 0), BlockPosDto(4, 64, 0), 0.8, 512, SearchOptions.DEFAULT).found())
        assertFalse(PathSearch.findPath(wall, BlockPosDto(0, 64, 0), BlockPosDto(4, 64, 0), 0.8, 512, SearchOptions.clearing(1)).found())

        val clearRes = PathSearch.findPath(wall, BlockPosDto(0, 64, 0), BlockPosDto(4, 64, 0), 0.8, 512, SearchOptions.clearing(2))
        assertTrue(clearRes.found(), clearRes.reason())
        assertTrue(clearRes.actions().contains(WaypointAction.CLEAR_BLOCK))
        // 1 CLEAR_BLOCK waypoint clears both blocks in the 2-high doorway
        assertEquals(1, clearRes.clearCount())

        wall.setProtected(2, 64, 0, true)
        wall.setProtected(2, 65, 0, true)
        wall.setProtected(2, 66, 0, true)
        assertFalse(PathSearch.findPath(wall, BlockPosDto(0, 64, 0), BlockPosDto(4, 64, 0), 0.8, 512, SearchOptions.clearing(4)).found())
    }

    @Test
    fun `PLACE_BLOCK bridges single and multi-block gaps and enforces budget and protection`() {
        // Force 1-block bridge over deep void (low ceiling at landing blocks 1-block gap jump)
        val singleGap = flatWorld(maxX = 3, minZ = 0, maxZ = 0, minY = 58)
        singleGap.fill(1, 1, 58, 63, 0, 0, CellKind.PASSABLE)
        singleGap.setCell(2, 66, 0, CellKind.SOLID)
        assertFalse(PathSearch.findPath(singleGap, BlockPosDto(0, 64, 0), BlockPosDto(2, 64, 0), 0.8, 512, SearchOptions.DEFAULT).found())
        val singleRes = PathSearch.findPath(singleGap, BlockPosDto(0, 64, 0), BlockPosDto(2, 64, 0), 0.8, 512, SearchOptions.placing(1))
        assertTrue(singleRes.found(), singleRes.reason())
        assertEquals(1, singleRes.placesPlanned())
        assertTrue(singleRes.actions().contains(WaypointAction.PLACE_BLOCK))

        // Multi-block gap requires chained PLACE_BLOCK waypoints within placeBudget (low ceiling blocks gap-jump)
        val wideGap = flatWorld(maxX = 5, minZ = 0, maxZ = 0, minY = 58)
        wideGap.fill(1, 3, 58, 63, 0, 0, CellKind.PASSABLE)
        wideGap.setCell(4, 66, 0, CellKind.SOLID)
        assertFalse(PathSearch.findPath(wideGap, BlockPosDto(0, 64, 0), BlockPosDto(4, 64, 0), 0.8, 512, SearchOptions.placing(2)).found())
        val wideRes = PathSearch.findPath(wideGap, BlockPosDto(0, 64, 0), BlockPosDto(4, 64, 0), 0.8, 512, SearchOptions.placing(3))
        assertTrue(wideRes.found(), wideRes.reason())
        assertEquals(3, wideRes.placesPlanned())

        // Protected cell prevents bridging across x=2 (ceiling blocks pillaring above x=2)
        wideGap.fill(0, 5, 66, 66, 0, 0, CellKind.SOLID)
        wideGap.setProtected(2, 63, 0, true)
        assertFalse(wideGap.isModifiable(2, 63, 0))
        assertFalse(wideGap.isReplaceableForPlace(2, 63, 0))
        assertFalse(PathSearch.findPath(wideGap, BlockPosDto(0, 64, 0), BlockPosDto(4, 64, 0), 0.8, 512, SearchOptions.placing(6)).found())
    }

    @Test
    fun `PLACE_BLOCK pillars vertically and respects placeBudget and protection`() {
        // 3-high cliff requires pillaring twice (y=64->65->66) then jumping to y=67
        val cliff = flatWorld(maxX = 4, maxY = 72, minZ = 0, maxZ = 0)
        cliff.fill(2, 4, 64, 66, 0, 0, CellKind.SOLID)

        assertFalse(PathSearch.findPath(cliff, BlockPosDto(0, 64, 0), BlockPosDto(3, 67, 0), 0.8, 512, SearchOptions.DEFAULT).found())
        assertFalse(PathSearch.findPath(cliff, BlockPosDto(0, 64, 0), BlockPosDto(3, 67, 0), 0.8, 512, SearchOptions.placing(1)).found())

        val pillarRes = PathSearch.findPath(cliff, BlockPosDto(0, 64, 0), BlockPosDto(3, 67, 0), 0.8, 512, SearchOptions.placing(2))
        assertTrue(pillarRes.found(), pillarRes.reason())
        assertEquals(2, pillarRes.placesPlanned())
        assertTrue(pillarRes.actions().contains(WaypointAction.PLACE_BLOCK))

        for (px in -2..1) {
            cliff.setProtected(px, 64, 0, true)
        }
        assertFalse(cliff.isModifiable(1, 64, 0))
        assertFalse(PathSearch.findPath(cliff, BlockPosDto(0, 64, 0), BlockPosDto(3, 67, 0), 0.8, 512, SearchOptions.placing(4)).found())
    }

    @Test
    fun `long-range capture anchors around start projects frontier and respects fence headroom`() {
        val bounds = TerrainSnapshot.computeCaptureBounds(0, 64, 0, 120, 64, 0, 8, -64, 319)
        assertTrue(0 in bounds[0]..bounds[1], "Start X must stay inside anchored snapshot bounds")
        assertTrue(bounds[1] - bounds[0] <= 64, "Anchored X span must respect MAX_SPAN=64")

        val snap = TerrainSnapshot.forTesting(-32, 32, 60, 68, -4, 4)
        snap.fill(-32, 32, 63, 63, -4, 4, CellKind.SOLID)
        snap.fill(-32, 32, 64, 68, -4, 4, CellKind.PASSABLE)
        val frontier = TerrainSnapshot.computeFrontierTarget(BlockPosDto(0, 64, 0), BlockPosDto(120, 64, 0), snap)
        assertEquals(30, frontier.x())
        assertEquals(64, frontier.y())
        assertEquals(0, frontier.z())

        // Tall fence/wall (>1.0 block = 24/16) needs headroom at y+2 to be standable
        snap.setCell(5, 63, 0, CellKind.SOLID, 24)
        assertTrue(snap.isStandable(5, 64, 0))
        snap.setCell(5, 66, 0, CellKind.SOLID)
        assertFalse(snap.isStandable(5, 64, 0))
    }

    @Test
    fun `TargetReachPolicy raycast respects sightline and findInteractionPath honors preferredStandPos`() {
        val snap = flatWorld(minX = -2, maxX = 6, minZ = -2, maxZ = 2)
        val target = BlockPosDto(3, 65, 0)
        snap.setCell(target.x(), target.y(), target.z(), CellKind.SOLID)
        val port = snap.asRaycastPort()

        val hit = TargetReachPolicy.resolve(
            port, Vec3(1.5, 65.62, 0.5), TargetReachPolicy.ActionKind.BREAK,
            target, null, Direction.WEST, null, TargetReachPolicy.TickBudget.defaultTick()
        )
        assertTrue(hit.reachable())
        assertEquals(Direction.WEST, hit.face())

        // Occluding block at (2,65,0) blocks WEST face raycast
        snap.setCell(2, 65, 0, CellKind.SOLID)
        val blocked = TargetReachPolicy.resolve(
            port, Vec3(1.5, 65.62, 0.5), TargetReachPolicy.ActionKind.BREAK,
            target, null, Direction.WEST, null, TargetReachPolicy.TickBudget.defaultTick()
        )
        assertFalse(blocked.reachable())

        // Clear occluder and force move via low foot block at (1,64,0); target at x=6 is outside reach from start
        snap.setCell(2, 65, 0, CellKind.PASSABLE)
        val hyst = flatWorld(minX = -2, maxX = 7, minZ = -2, maxZ = 2)
        val hystTarget = BlockPosDto(6, 65, 0)
        hyst.setCell(hystTarget.x(), hystTarget.y(), hystTarget.z(), CellKind.SOLID)
        hyst.setCell(1, 64, 0, CellKind.SOLID)
        val goalNoPref = InteractionGoal(
            TargetReachPolicy.ActionKind.BREAK, null, null, false, false, null, null, null, null
        )
        val baseRes = PathSearch.findInteractionPath(hyst, BlockPosDto(0, 64, 0), hystTarget, 512, SearchOptions.DEFAULT, goalNoPref)
        assertTrue(baseRes.found())

        val preferred = BlockPosDto(2, 64, 1)
        val goalPref = InteractionGoal(
            TargetReachPolicy.ActionKind.BREAK, null, null, false, false, null, preferred, null, null
        )
        val prefRes = PathSearch.findInteractionPath(hyst, BlockPosDto(0, 64, 0), hystTarget, 512, SearchOptions.DEFAULT, goalPref)
        assertTrue(prefRes.found())
        assertEquals(preferred, prefRes.standPos())
    }
}
