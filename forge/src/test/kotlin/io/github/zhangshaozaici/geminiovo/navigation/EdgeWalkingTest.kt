package io.github.zhangshaozaici.geminiovo.navigation

import io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer.AutonomousInputState
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto
import io.github.zhangshaozaici.geminiovo.navigation.PathSearch.WaypointAction
import io.github.zhangshaozaici.geminiovo.navigation.TerrainSnapshot.CellKind.*
import net.minecraft.core.BlockPos
import net.minecraft.world.phys.AABB
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test

class EdgeWalkingTest {
    private val floor = TerrainSnapshot.forTesting(-3, 6, 56, 70, -3, 3).apply {
        fill(-3, 6, 56, 70, -3, 3, PASSABLE)
        fill(-3, 6, 63, 63, -3, 3, SOLID)
    }
    private val sampler = object : AutonomousInputState.FootprintSampler {
        private val full = listOf(AABB(0.0, 0.0, 0.0, 1.0, 1.0, 1.0))
        private fun cell(p: BlockPos) = floor.get(p.x, p.y, p.z)
        override fun isLoaded(p: BlockPos) = cell(p) != UNLOADED
        override fun isHazard(p: BlockPos) = cell(p) == HAZARD
        override fun isWater(p: BlockPos) = false
        override fun getCollisionBoxes(p: BlockPos) = if (cell(p) == SOLID) full else emptyList()
    }

    private fun needsSneak(x: Double, z: Double, dx: Double, dz: Double) =
        AutonomousInputState.needsEdgeSneak(sampler, x, 64.0, z, 0.29, dx, dz)

    @Test fun `passing several fully supported waypoints never pulses shift along a cliff or bridge`() {
        floor.fill(-3, 6, 63, 63, 1, 3, PASSABLE)
        for (minZ in listOf(-3, 0)) {
            if (minZ == 0) floor.fill(-3, 6, 63, 63, -3, -1, PASSABLE)
            val path = PathSearch.findPath(floor, BlockPosDto(0, 64, 0), BlockPosDto(2, 64, 0), 0.4, 500)
            assertTrue(path.found(), path.reason())
            val edges = path.waypoints().zip(path.actions()).filter { it.second == WaypointAction.SNEAK }
            assertTrue(edges.size >= 2, path.toString())
            for ((point, _) in edges) {
                for (distance in listOf(1.0, 0.8, 0.6, 0.46, 0.26, 0.0)) {
                    assertFalse(needsSneak(point.x() + 0.5 - distance, 0.5, distance, 0.0),
                        "edge z=$minZ, waypoint $point, distance $distance")
                }
            }
        }
    }

    @Test fun `partial support and projected hazards still require shift including after a route changes`() {
        for (unsafe in listOf(PASSABLE, UNLOADED, HAZARD)) {
            floor.setCell(0, 63, 1, unsafe)
            assertTrue(needsSneak(0.5, 0.5, 0.0, 0.5), unsafe.name)
            assertTrue(needsSneak(0.5, 0.8, 0.0, -1.0), unsafe.name)
        }
        floor.setCell(0, 63, 1, PASSABLE)
        assertFalse(AutonomousInputState.isProjectedMotionSafe(
            sampler, 0.5, 64.0, 0.5, 0.29, 0.0, 0.25, 0.2, 0.0, true, false))
    }
}
