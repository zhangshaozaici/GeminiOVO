package io.github.zhangshaozaici.geminiovo.navigation

import io.github.zhangshaozaici.geminiovo.interaction.TargetReachPolicy.ActionKind
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto
import net.minecraft.core.Direction
import io.github.zhangshaozaici.geminiovo.navigation.TerrainSnapshot.CellKind.*
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test
import kotlin.math.abs

class ArrivalRangeTest {
    private val start = BlockPosDto(0, 64, 0)

    private fun floor() = TerrainSnapshot.forTesting(-5, 5, 57, 70, -5, 5).apply {
        fill(-5, 5, 57, 70, -5, 5, PASSABLE)
        fill(-5, 5, 63, 63, -5, 5, SOLID)
    }

    @Test fun `one straight step already reaches a radius of 2 point 25`() {
        val path = PathSearch.findPath(floor(), start, BlockPosDto(2, 64, 2), 2.25, 512)
        assertTrue(path.found(), path.reason())
        val end = path.waypoints().last()
        assertEquals(1, abs(end.x()) + abs(end.z()), path.waypoints().toString())
        assertEquals(2, path.waypoints().size)
    }

    @Test fun `an unsupported start cannot claim arrival while passing through the requested cell`() {
        val map = floor()
        map.fill(0, 0, 57, 63, 0, 0, PASSABLE)
        assertFalse(PathSearch.findPath(map, start, start, 0.5, 512).found())
    }

    @Test fun `both slab coordinates measure radius from the same physical surface`() {
        val map = floor()
        map.setCell(2, 63, 0, SLAB_BOTTOM, 8)
        for (y in 63..64) {
            val target = BlockPosDto(2, y, 0)
            // The adjacent tile is sqrt(1 + 0.5^2) away.
            val close = PathSearch.findPath(map, start, target, 1.1, 512)
            val farther = PathSearch.findPath(map, start, target, 1.15, 512)
            assertEquals(BlockPosDto(2, 63, 0), close.waypoints().last())
            assertEquals(BlockPosDto(1, 64, 0), farther.waypoints().last())
        }
    }

    @Test fun `the expansion limit differs from exhausting all reachable stands`() {
        val map = floor()
        val target = BlockPosDto(4, 65, 0)
        map.setCell(4, 65, 0, SOLID)
        val walk = PathSearch.findPath(map, start, BlockPosDto(4, 64, 2), 0.5, 1)
        val goal = PathSearch.InteractionGoal.forBreak(Direction.EAST)
        val approach = PathSearch.findInteractionPath(map, start, target, 1, PathSearch.SearchOptions.DEFAULT, goal)
        for (path in listOf(walk, approach.path())) {
            assertFalse(path.found(), path.toString())
            assertEquals(1, path.expandedNodes())
            assertTrue(path.reason().contains("node_budget_exhausted"), path.reason())
        }
        map.fill(-1, 1, 64, 66, -1, 1, SOLID)
        map.fill(0, 0, 64, 66, 0, 0, PASSABLE)
        val enclosed = PathSearch.findPath(map, start, BlockPosDto(4, 64, 2), 0.5, 1)
        assertFalse(enclosed.found())
        assertFalse(enclosed.reason().contains("budget"), enclosed.reason())
    }

    // Independent 5x5 graph. The five switches close the first column after the start.
    // All possible radius endpoints are beyond that wall and have unobstructed sight.
    private fun edge(a: BlockPosDto, b: BlockPosDto, cells: Set<BlockPosDto>): Int? {
        val dx = abs(b.x() - a.x())
        val dz = abs(b.z() - a.z())
        if (a !in cells || b !in cells || maxOf(dx, dz) != 1) return null
        if (dx + dz == 1) return 1000
        if (BlockPosDto(a.x(), 64, b.z()) !in cells || BlockPosDto(b.x(), 64, a.z()) !in cells) return null
        return 1414
    }

    private fun dijkstra(cells: Set<BlockPosDto>, goals: Set<BlockPosDto>): Pair<Int?, Int> {
        val pending = cells.toMutableSet()
        val best = mutableMapOf(start to 0)
        var expanded = 0
        while (pending.isNotEmpty()) {
            val next = pending.minBy { best[it] ?: Int.MAX_VALUE }
            val cost = best[next] ?: break
            expanded++
            if (next in goals) return cost to expanded
            pending.remove(next)
            for (other in pending) {
                val weight = edge(next, other, cells) ?: continue
                best[other] = minOf(cost + weight, best[other] ?: Int.MAX_VALUE)
            }
        }
        return null to expanded
    }

    @Test fun `exhaustive wall openings match independent Dijkstra for movement and visible west face`() {
        var expanded = 0
        var referenceExpanded = 0
        var searchNs = 0L
        var referenceNs = 0L
        var total = 0
        var impossible = 0
        fun compare(cells: Set<BlockPosDto>, goals: Set<BlockPosDto>, search: () -> PathSearch.PathResult) {
            val before = System.nanoTime()
            val (expected, count) = dijkstra(cells, goals)
            val middle = System.nanoTime()
            val path = search()
            searchNs += System.nanoTime() - middle
            referenceNs += middle - before
            expanded += path.expandedNodes()
            referenceExpanded += count
            total++
            assertFalse(path.reason().contains("budget"), path.reason())
            assertEquals(expected != null, path.found(), "case $total $path")
            if (expected == null) {
                impossible++
                return
            }
            assertEquals(start, path.waypoints().first())
            assertTrue(path.waypoints().last() in goals, "case $total $path")
            assertTrue(path.actions().all { it == PathSearch.WaypointAction.WALK })
            val actual = path.waypoints().zipWithNext().sumOf { (a, b) ->
                edge(a, b, cells) ?: error("illegal step $a -> $b")
            }
            assertEquals(expected, actual, "case $total $path")
        }

        for (mask in 0 until 32) {
            val cells = mutableSetOf<BlockPosDto>()
            val map = floor()
            map.fill(-1, 5, 64, 66, -1, 5, SOLID)
            for (x in 0..4) for (z in 0..4) {
                if (x == 1 && mask and (1 shl z) != 0) continue
                cells.add(BlockPosDto(x, 64, z))
                map.fill(x, x, 64, 66, z, z, PASSABLE)
            }
            val target = BlockPosDto(4, 64, 2)
            for (r in listOf(0.5, 1.0, 1.5, 2.25)) {
                val goals = cells.filterTo(mutableSetOf()) {
                    Math.hypot(it.x() - 4.0, it.z() - 2.0) <= r
                }
                compare(cells, goals) { PathSearch.findPath(map, start, target, r, 128) }
            }
            // With 1.25 reach the west face is visible from the three adjacent eye positions only.
            map.fill(4, 4, 64, 66, 2, 2, SOLID)
            val goal = PathSearch.InteractionGoal(ActionKind.BREAK, Direction.WEST, 1.25, false, false, null, null, null, null)
            val goals = (1..3).mapTo(mutableSetOf()) { BlockPosDto(3, 64, it) }
            compare(cells - target, goals) {
                val result = PathSearch.findInteractionPath(map, start, BlockPosDto(4, 65, 2), 128,
                    PathSearch.SearchOptions.DEFAULT, goal)
                if (result.path().found()) assertEquals(Direction.WEST, result.hitCandidate()?.face())
                result.path()
            }
        }
        println("cases=$total unreachable=$impossible exhausted=0 expanded=$expanded ns=$searchNs " +
            "referenceExpanded=$referenceExpanded referenceNs=$referenceNs")
    }

    @Test fun `a slab raises the head into an overhead placement until the player crouches`() {
        val map = floor()
        map.setCell(0, 64, 0, SLAB_BOTTOM, 8)
        map.setCell(0, 67, 0, SOLID)
        val target = BlockPosDto(0, 66, 0)
        for (crouch in listOf(false, true)) {
            val goal = PathSearch.InteractionGoal(ActionKind.PLACE, Direction.DOWN, null, crouch, false, null, null, null, null)
            val result = PathSearch.findInteractionPath(map, start, target, 128, PathSearch.SearchOptions.DEFAULT, goal)
            assertTrue(result.found(), result.path().reason())
            assertEquals(crouch, result.reusedCurrentStandPos())
        }
    }

    @Test fun `a three block drop needs the lower landing even inside a large radius`() {
        val map = floor()
        map.fill(1, 1, 61, 63, 0, 0, PASSABLE)
        map.setCell(1, 60, 0, SOLID)
        val target = BlockPosDto(1, 61, 0)
        val result = PathSearch.findPath(map, start, target, 3.25, 128)
        assertTrue(result.found(), result.reason())
        assertEquals(target, result.waypoints().last())
        assertEquals(PathSearch.WaypointAction.DROP, result.actions().last())
        map.setCell(1, 60, 0, HAZARD)
        assertFalse(PathSearch.findPath(map, start, target, 3.25, 128).found())
    }
}
