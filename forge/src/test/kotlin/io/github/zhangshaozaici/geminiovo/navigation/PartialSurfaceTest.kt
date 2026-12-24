package io.github.zhangshaozaici.geminiovo.navigation

import io.github.zhangshaozaici.geminiovo.model.BlockPosDto
import io.github.zhangshaozaici.geminiovo.navigation.PathSearch.WaypointAction
import io.github.zhangshaozaici.geminiovo.navigation.TerrainSnapshot.CellKind.*
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test

class PartialSurfaceTest {
    private val origin = BlockPosDto(0, 67, 0)
    private val map = TerrainSnapshot.forTesting(-4, 4, 59, 78, -4, 4).apply {
        fill(-4, 4, 59, 78, -4, 4, PASSABLE)
        for (x in -4..4) for (z in -4..4) {
            setCell(x, 67, z, SOLID, 15)
            setOutlineOpaque(x, 68, z, true)
        }
    }

    @Test fun `a reported foot cell and the cell above give the same walk across high partial floors`() {
        for (height in listOf(15, 12, 10)) {
            map.setCell(-2, 67, 0, SOLID, height)
            val above = PathSearch.findPath(map, origin, BlockPosDto(-2, 68, 0), 0.5, 500)
            assertTrue(above.found(), above.reason())
            assertTrue(above.actions().all { it == WaypointAction.WALK })
            val reported = PathSearch.findPath(map, origin, BlockPosDto(-2, 67, 0), 0.5, 500)
            assertTrue(reported.found(), reported.reason())
            assertEquals(above.waypoints(), reported.waypoints())
            assertEquals(67 + height / 16.0, map.standFootY(-2, 68, 0))
        }
        for (blocked in listOf(SOLID, HAZARD, UNLOADED)) {
            map.setCell(-2, 69, 0, blocked)
            assertFalse(PathSearch.findPath(map, origin, BlockPosDto(-2, 67, 0), 0.5, 500).found())
        }
        map.setCell(-2, 69, 0, PASSABLE)
        map.setCell(-2, 67, 0, SOLID, 16)
        assertFalse(PathSearch.findPath(map, origin, BlockPosDto(-2, 67, 0), 0.5, 500).found())
    }

    @Test fun `a reused interaction stand returns a passable waypoint rather than the support block`() {
        val goal = PathSearch.InteractionGoal.forUseBlock(null)
        val result = PathSearch.findInteractionPath(
            map, origin, BlockPosDto(1, 68, 0), 500, PathSearch.SearchOptions.DEFAULT, goal)
        assertTrue(result.found(), result.path().reason())
        assertTrue(result.reusedCurrentStandPos())
        assertEquals(result.standPos(), result.path().waypoints().single())
        assertEquals(67.9375, map.standFootY(0, 68, 0))
    }
}
