package io.github.zhangshaozaici.geminiovo.navigation

import io.github.zhangshaozaici.geminiovo.interaction.TargetReachPolicy.ActionKind
import io.github.zhangshaozaici.geminiovo.interaction.TargetReachPolicy.TickBudget
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto
import io.github.zhangshaozaici.geminiovo.navigation.PathSearch.InteractionGoal
import io.github.zhangshaozaici.geminiovo.navigation.PathSearch.SearchOptions
import io.github.zhangshaozaici.geminiovo.navigation.TerrainSnapshot.CellKind.*
import net.minecraft.core.Direction
import net.minecraft.world.level.ClipContext
import net.minecraft.world.phys.AABB
import net.minecraft.world.phys.Vec3
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test

class StandSearchTest {
    private val start = BlockPosDto(0, 64, 0)
    private val target = BlockPosDto(1, 65, 0)

    private fun floor() = TerrainSnapshot.forTesting(-5, 5, 58, 74, -5, 5)
        .fill(-5, 5, 58, 74, -5, 5, PASSABLE)
        .fill(-5, 5, 63, 63, -5, 5, SOLID)
        .setCell(1, 65, 0, SOLID)

    @Test fun `one candidate is enough for the far face when there is room to walk around`() {
        val budget = TickBudget(64, 1, 1)
        val goal = InteractionGoal(ActionKind.USE_BLOCK, Direction.EAST, null, false, false, null, null, budget, null)
        val result = PathSearch.findInteractionPath(floor(), start, target, 512, SearchOptions.DEFAULT, goal)
        assertTrue(result.found(), result.path().reason())
        assertTrue(result.standPos()!!.x() >= 2)
        assertEquals(Direction.EAST, result.hitCandidate()!!.face())
        assertEquals(1, budget.candidatesUsed())
    }

    @Test fun `a one ray tick reaches the visible corner without retesting the covered centre`() {
        val screen = floor().setCell(1, 65, 0, PASSABLE).setCell(3, 65, 0, SOLID)
            .setOutlineBoxes(2, 65, 0, listOf(AABB(0.95, 0.0, 0.0, 1.0, 1.0, 0.55)))
        val search = PathSearch.InteractionSearch(screen, start, BlockPosDto(3, 65, 0), 128,
            SearchOptions.DEFAULT, InteractionGoal.forUseBlock(Direction.WEST), null)
        val budget = TickBudget(1, 1, 1, 1)
        for (tick in 1L..6L) {
            budget.resetIfNewTick(tick)
            val result = search.advance(budget, null)
            assertTrue(budget.nodesUsed() <= 1 && budget.candidatesUsed() <= 1 && budget.raycastsUsed() <= 1)
            if (!search.pending()) {
                assertTrue(tick > 1)
                assertEquals(start, result.standPos())
                assertTrue(result.hitCandidate()!!.hitVec()!!.z > 0.55)
                return
            }
            assertFalse(result.found())
        }
        fail<Unit>("Still retrying the centre after six probes of one face")
    }

    @Test fun `candidate and node slices finish a sealed search while a total node limit stays explicit`() {
        val world = floor().fill(1, 1, 64, 67, -1, 1, SOLID)
        fun exhausted(limit: Int): String {
            val search = PathSearch.InteractionSearch(world, start, target, limit,
                SearchOptions.DEFAULT, InteractionGoal.forBreak(Direction.NORTH), null)
            val budget = TickBudget(64, 1, 1, 3)
            var expanded = 0
            val waits = mutableSetOf<String>()
            for (tick in 1L..200L) {
                budget.resetIfNewTick(tick)
                val result = search.advance(budget, null)
                assertFalse(result.found())
                val path = result.path()
                assertTrue(path.expandedNodes() in expanded..expanded + 3)
                assertTrue(budget.candidatesUsed() <= 1 && budget.nodesUsed() <= 3 && budget.raycastsUsed() <= 64)
                expanded = path.expandedNodes()
                if (!search.pending()) {
                    if (limit == 512) assertEquals(setOf("tick_node_budget_exhausted", "candidate_budget_exhausted"), waits)
                    return path.reason()
                }
                waits += path.reason()
            }
            error("Search failed to terminate")
        }
        assertTrue(exhausted(4).startsWith("node_budget_exhausted"))
        assertFalse(exhausted(512).contains("budget"))
    }

    @Test fun `the selected water face tracks a lower flowing surface and never counts as a source`() {
        val world = floor().setCell(1, 65, 0, PASSABLE)
        val water = BlockPosDto(2, 64, 0)
        fun reach(fluid: ClipContext.Fluid) = PathSearch.findInteractionPath(world, start, water, 512,
            SearchOptions.DEFAULT, InteractionGoal.forUseBlock(Direction.UP, fluid))
        world.setCell(2, 64, 0, WATER)
        assertEquals(64.0 + 8.0 / 9, reach(ClipContext.Fluid.SOURCE_ONLY).hitCandidate()!!.hitVec()!!.y, 1e-6)
        world.setCell(2, 64, 0, WATER_FLOWING)
            .setOutlineBoxes(2, 64, 0, listOf(AABB(0.0, 0.0, 0.0, 1.0, 2.0 / 9, 1.0)))
        assertFalse(reach(ClipContext.Fluid.SOURCE_ONLY).found())
        assertFalse(reach(ClipContext.Fluid.NONE).found())
        assertEquals(64.0 + 2.0 / 9, reach(ClipContext.Fluid.ANY).hitCandidate()!!.hitVec()!!.y, 1e-6)
    }

    @Test fun `face search reaches the exposed outline and never accepts a sealed target`() {
        fun trial(name: String, world: TerrainSnapshot, cell: BlockPosDto, face: Direction,
                  options: SearchOptions = SearchOptions.DEFAULT, possible: Boolean = true,
                  valid: (BlockPosDto, Vec3) -> Boolean) {
            val samples = mutableListOf<Long>()
            var report = ""
            var found = false
            repeat(15) { iteration ->
                val budget = TickBudget.defaultTick()
                val kind = if (options.canPlace()) ActionKind.PLACE else ActionKind.USE_BLOCK
                val goal = InteractionGoal(kind, face, null, false, false, null, null, budget, null)
                val before = System.nanoTime()
                val result = PathSearch.findInteractionPath(world, start, cell, 4000, options, goal)
                if (iteration >= 4) samples += System.nanoTime() - before
                val wrong = result.found() && (!possible || result.hitCandidate()?.face() != face ||
                    !valid(result.standPos()!!, result.hitCandidate()!!.hitVec()!!))
                report = "$name stand=${result.standPos()?.key()} rays=${budget.raycastsUsed()} " +
                    "candidates=${budget.candidatesUsed()} nodes=${result.path().expandedNodes()} falseAcceptance=$wrong"
                assertFalse(wrong, report)
                found = result.found()
            }
            println("$report median_ns=${samples.sorted()[5]}")
            assertEquals(possible, found, report)
        }

        trial("high", floor().setCell(1, 65, 0, PASSABLE).setCell(0, 72, 0, SOLID),
            BlockPosDto(0, 71, 0), Direction.DOWN, SearchOptions.placing(2)) { stand, point ->
            stand == BlockPosDto(0, 66, 0) && point.y == 72.0
        }
        val screen = floor().setCell(1, 65, 0, PASSABLE).setCell(3, 65, 0, SOLID)
            .setOutlineBoxes(2, 65, 0, listOf(AABB(0.95, 0.0, 0.0, 1.0, 1.0, 0.55)))
        trial("partial", screen, BlockPosDto(3, 65, 0), Direction.WEST) { stand, point ->
            stand == start && point.x == 3.0 && point.z > 0.55
        }
        val multipart = floor().setOutlineBoxes(1, 65, 0, listOf(
            AABB(0.1, 0.05, 0.02, 0.9, 0.2, 0.3), AABB(0.6, 0.5, 0.45, 0.7, 0.8, 0.7)))
        trial("multipart", multipart, target, Direction.WEST) { stand, point ->
            stand == start && (point.x == 1.1 && point.y in 65.05..65.2 || point.x == 1.6 && point.y in 65.5..65.8)
        }
        trial("near", floor(), target, Direction.WEST) { stand, point -> stand == start && point.x == 1.0 }
        trial("side", floor(), target, Direction.NORTH) { stand, point -> stand.z() < 0 && point.z == 0.0 }
        trial("sealed", floor().fill(1, 1, 64, 67, -1, 1, SOLID), target, Direction.NORTH,
            possible = false) { _, _ -> false }
        trial("far", floor(), target, Direction.EAST) { stand, point -> stand.x() >= 2 && point.x == 2.0 }
    }
}
