package io.github.zhangshaozaici.geminiovo.navigation

import io.github.zhangshaozaici.geminiovo.model.BlockPosDto
import io.github.zhangshaozaici.geminiovo.navigation.TerrainSnapshot.CellKind.*
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test

class FootingTest {
    private fun floor() = TerrainSnapshot.forTesting(-3, 6, 56, 70, -3, 3).apply {
        fill(-3, 6, 56, 70, -3, 3, PASSABLE)
        fill(-3, 6, 63, 63, -3, 3, SOLID)
    }

    @Test fun `a shallow pit does not slow the whole rim but a hazard void or unloaded floor does`() {
        val map = floor()
        map.setCell(1, 63, 1, PASSABLE)
        map.setCell(1, 61, 1, SOLID)
        assertFalse(map.isEdgeDropRisk(0, 64, 0))
        for (unsafe in listOf(HAZARD, PASSABLE, UNLOADED)) {
            map.setCell(1, 61, 1, unsafe)
            assertTrue(map.isEdgeDropRisk(0, 64, 0), unsafe.name)
        }
    }

    @Test fun `tight move goal above lower slab resolves to its actual surface without phantom upper footing`() {
        val map = floor()
        map.setCell(3, 63, 0, SLAB_BOTTOM)
        val target = BlockPosDto(3,64,0)
        val result = PathSearch.findPath(map, BlockPosDto(0,64,0), target, 0.4, 500)
        assertTrue(result.found(), result.reason())
        assertEquals(BlockPosDto(3,63,0), result.waypoints().last())
        assertFalse(map.isStandable(3,64,0))
        map.setCell(3,65,0, SOLID)
        assertFalse(PathSearch.findPath(map, BlockPosDto(0,64,0), target, 0.4, 500).found())
    }
}
