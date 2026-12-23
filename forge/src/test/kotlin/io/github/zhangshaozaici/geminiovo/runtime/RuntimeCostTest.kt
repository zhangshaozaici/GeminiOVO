package io.github.zhangshaozaici.geminiovo.runtime

import io.github.zhangshaozaici.geminiovo.model.BlockPosDto
import io.github.zhangshaozaici.geminiovo.navigation.PathSearch
import io.github.zhangshaozaici.geminiovo.navigation.TerrainSnapshot
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test

class RuntimeCostTest {
    @Test fun `a window never repeats an expired stall`() {
        val cache = ServerRuntime.LazyMetricsCache()
        cache.record(343.594)
        repeat(200) { cache.record(3.0) }
        val view = cache.getOrBuild { _, peak -> mapOf("max" to peak) }
        assertEquals(3.0, view["max"])
    }

    @Test fun `reject impossible walking endpoints before flooding the reachable floor`() {
        val terrain = TerrainSnapshot.forTesting(-12, 12, -1, 10, -12, 12)
            .fill(-12, 12, -1, 10, -12, 12, TerrainSnapshot.CellKind.PASSABLE)
            .fill(-12, 12, -1, -1, -12, 12, TerrainSnapshot.CellKind.SOLID)
        val start = BlockPosDto(0, 0, 0)
        val goal = BlockPosDto(6, 6, 6)
        val result = PathSearch.findPath(terrain, start, goal, 0.5, 4000)
        assertFalse(result.found())
        assertEquals(0, result.expandedNodes())
        assertTrue(PathSearch.findPath(terrain, start, BlockPosDto(6, 1, 6), 1.1, 4000).found())
    }
}
