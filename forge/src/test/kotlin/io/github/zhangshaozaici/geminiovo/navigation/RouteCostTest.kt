package io.github.zhangshaozaici.geminiovo.navigation

import io.github.zhangshaozaici.geminiovo.model.BlockPosDto
import io.github.zhangshaozaici.geminiovo.navigation.PathSearch.SearchOptions
import io.github.zhangshaozaici.geminiovo.navigation.PathSearch.WaypointAction.*
import io.github.zhangshaozaici.geminiovo.navigation.TerrainSnapshot.CellKind.*
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test
import java.util.PriorityQueue
import kotlin.math.abs

class RouteCostTest {
    private val start = BlockPosDto(0, 64, 0)

    @Test fun `turning toward either equally cheap entrance changes which block to clear`() {
        val world = TerrainSnapshot.forTesting(0, 1, 63, 66, 0, 1)
            .fill(0, 1, 63, 63, 0, 1, SOLID)
            .fill(0, 1, 64, 65, 0, 1, PASSABLE)
            .setCell(1, 65, 0, SOLID)
            .setCell(0, 65, 1, SOLID)
        val target = BlockPosDto(1, 64, 1)
        for ((yaw, expected) in listOf(-90f to BlockPosDto(1, 64, 0), 0f to BlockPosDto(0, 64, 1))) {
            val options = SearchOptions(true, 1, false, 0.6, 1.8, false, 0, RouteCost(0, yaw))
            val route = PathSearch.findPath(world, start, target, 1.0, 128, options)
            assertEquals(listOf(start, expected), route.waypoints())
            assertEquals(1, route.clearCount())
        }
    }

    // Three single-width passages joined at x=0,3,6. Solid surrounding walls and
    // a two-high ceiling rule out diagonals, jumping and pillaring. Each lane
    // has two potential edits. The middle entrance alone has two blocking cells.
    private data class Gate(val x: Int, val z: Int, val ticks: List<Int>) {
        val gap get() = ticks.isEmpty()
    }
    private val gates = listOf(
        Gate(1, 0, listOf(3, 6)), Gate(5, 0, listOf()),
        Gate(1, -2, listOf()), Gate(5, -2, listOf(15)),
        Gate(1, 2, listOf(150)), Gate(5, 2, listOf())
    )
    private data class Cell(val x: Int, val z: Int) {
        fun open() = x in 0..6 && z in -2..2 && (x % 3 == 0 || z % 2 == 0)
    }
    private data class Node(val cell: Cell, val edits: Set<Gate>, val yaw: Int)
    private data class Edge(val to: Node, val cost: Double, val action: PathSearch.WaypointAction)

    private fun map(protected: Set<Gate>): TerrainSnapshot {
        val world = TerrainSnapshot.forTesting(-1, 7, 57, 66, -3, 3)
            .fill(-1, 7, 57, 66, -3, 3, SOLID)
        for (x in -1..7) for (z in -3..3) {
            world.setUnbreakable(x, 66, z, true)
            if (Cell(x, z).open()) world.fill(x, x, 64, 65, z, z, PASSABLE)
            else for (y in 64..65) world.setUnbreakable(x, y, z, true)
        }
        for (gate in gates) {
            val (x, z, ticks) = gate
            if (gate.gap) world.fill(x, x, 57, 63, z, z, PASSABLE)
            for ((i, t) in ticks.withIndex()) {
                world.setCell(x, 65 - i, z, SOLID)
                    .setDestroyProgress(x, 65 - i, z, 1f / t)
            }
            if (gate in protected) world.setProtected(x, if (gate.gap) 63 else 65, z, true)
        }
        return world
    }
    private val finish = Cell(6, 0)
    private val origin = Node(Cell(0, 0), emptySet(), -90)
    private val dirs = mapOf(-90 to Cell(1, 0), 90 to Cell(-1, 0), 0 to Cell(0, 1), 180 to Cell(0, -1))

    private fun choices(from: Node, breaks: Int, places: Int, stock: Int, protected: Set<Gate>): List<Edge> {
        val spent = from.edits.count { it.gap }
        return dirs.mapNotNull { (yaw, d) ->
            val to = Cell(from.cell.x + d.x, from.cell.z + d.z)
            if (!to.open()) return@mapNotNull null
            val gate = gates.find { it.x == to.x && it.z == to.z && it !in from.edits }
            val diff = abs(from.yaw - yaw)
            val turn = (minOf(diff, 360 - diff) + 21) / 22
            var cost = 4.6
            val action = when {
                gate == null -> {
                    val risk = gates.any { it.gap && it !in from.edits && abs(it.x-to.x) <= 1 && abs(it.z-to.z) <= 1 }
                    if (risk) cost *= 1.35
                    if (risk) SNEAK else WALK
                }
                gate in protected -> return@mapNotNull null
                gate.gap -> {
                    if (spent >= minOf(places, stock)) return@mapNotNull null
                    cost += maxOf(3, turn) + 4.6 * (1 + 4.0 / (stock - spent))
                    PLACE_BLOCK
                }
                else -> {
                    if (from.edits.sumOf { it.ticks.size } + gate.ticks.size > breaks) return@mapNotNull null
                    cost += gate.ticks.sum() + turn + gate.ticks.size * 4.6
                    CLEAR_BLOCK
                }
            }
            Edge(Node(to, if (gate == null) from.edits else from.edits + gate, yaw), cost, action)
        }
    }

    private fun dijkstra(edges: (Node) -> List<Edge>): Pair<Double?, Int> {
        val closed = mutableSetOf<Node>()
        val open = PriorityQueue(compareBy<Pair<Node, Double>> { it.second })
        open.add(origin to 0.0)
        while (open.isNotEmpty()) {
            val (at, cost) = open.remove()
            if (!closed.add(at)) continue
            if (at.cell == finish) return cost to closed.size
            for (edge in edges(at)) if (edge.to !in closed) open.add(edge.to to cost + edge.cost)
        }
        return null to closed.size
    }

    @Test fun `all authorization and stock combinations match an independent shortest path with per-route edits`() {
        var searches = 0
        var unreachable = 0
        var expanded = 0
        var referenceExpanded = 0
        var maximumDifference = 0.0
        for (protected in listOf(emptySet(), setOf(gates[0]), setOf(gates[1], gates[2]), setOf(gates[1], gates[3], gates[5]))) {
            val world = map(protected)
            for (breaks in 0..3) for (places in 0..2) for (stock in listOf(0, 1, 2, 16)) {
                val options = SearchOptions(true, breaks, false, 0.6, 1.8, true, places, RouteCost(stock, -90f))
                val route = PathSearch.findPath(world, start, BlockPosDto(6, 64, 0), 0.5, 4000, options)
                val edges = { at: Node -> choices(at, breaks, places, stock, protected) }
                val (expected, count) = dijkstra(edges)
                val context = "breaks=$breaks places=$places stock=$stock protected=$protected $route"
                assertFalse(route.reason().contains("budget"), context)
                assertEquals(expected != null, route.found(), context)
                searches++
                expanded += route.expandedNodes()
                referenceExpanded += count
                if (expected == null) {
                    unreachable++
                    continue
                }
                var node = origin
                var cost = 0.0
                for ((i, point) in route.waypoints().withIndex().drop(1)) {
                    assertEquals(64, point.y())
                    val edge = edges(node).single { it.to.cell == Cell(point.x(), point.z()) }
                    assertEquals(edge.action, route.actions()[i], context)
                    node = edge.to
                    cost += edge.cost
                }
                assertEquals(finish, node.cell)
                assertEquals(expected, cost, 1e-7, context)
                val estimate = requireNotNull(route.estimate()) { context }
                assertEquals(expected, estimate.score(), 1e-7, context)
                assertEquals(node.edits.sumOf { it.ticks.size }, estimate.breaks())
                assertEquals(node.edits.count { it.gap }, estimate.places())
                val materials = (0 until estimate.places()).sumOf { 4.0 / (stock - it) }
                val preference = 4.6 * (estimate.breaks() + estimate.places() + materials)
                assertEquals(cost - preference, estimate.ticks(), 1e-7, context)
                maximumDifference = maxOf(maximumDifference, abs(cost - expected))
            }
        }
        println("route-cost cases=$searches unreachable=$unreachable maxGap=$maximumDifference expanded=$expanded reference=$referenceExpanded")
    }
}
