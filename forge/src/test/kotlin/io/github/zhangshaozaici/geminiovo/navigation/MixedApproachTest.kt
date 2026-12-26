package io.github.zhangshaozaici.geminiovo.navigation

import io.github.zhangshaozaici.geminiovo.model.BlockPosDto
import io.github.zhangshaozaici.geminiovo.navigation.PathSearch.InteractionGoal
import io.github.zhangshaozaici.geminiovo.navigation.PathSearch.SearchOptions
import io.github.zhangshaozaici.geminiovo.navigation.PathSearch.WaypointAction
import io.github.zhangshaozaici.geminiovo.navigation.TerrainSnapshot.CellKind
import net.minecraft.core.Direction
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test

class MixedApproachTest {
    private val start = BlockPosDto(0, 64, 0)

    @Test
    fun `walk and approach take short detours and only spend authorized edits on long detours`() {
        for (length in listOf(1, 8)) {
            val world = TerrainSnapshot.forTesting(0, 14, 58, 68, 0, length)
            fun tunnel(from: Int, to: Int, z1: Int, z2: Int) {
                world.fill(from, to, 63, 63, z1, z2, CellKind.SOLID)
                    .fill(from, to, 64, 65, z1, z2, CellKind.PASSABLE)
            }
            tunnel(0, 10, 0, 0)
            for (x in listOf(2, 7)) {
                tunnel(x - 1, x - 1, 1, length)
                tunnel(x + 1, x + 1, 1, length)
                tunnel(x - 1, x + 1, length, length)
            }
            world.setCell(2, 65, 0, CellKind.SOLID)
                .fill(7, 7, 58, 63, 0, 0, CellKind.PASSABLE)
                .fill(11, 13, 64, 65, 0, 0, CellKind.PASSABLE)
                .setCell(14, 65, 0, CellKind.SOLID)
            fun compare(breaks: Int, places: Int, expectClear: Int, expectPlace: Int) {
                val options = SearchOptions.withBudgets(breaks, places)
                val move = PathSearch.findPath(world, start, BlockPosDto(10, 64, 0), 0.5, 1024, options)
                val approach = PathSearch.findInteractionPath(world, start, BlockPosDto(14, 65, 0), 1024,
                    options, InteractionGoal.forBreak(Direction.WEST))
                for (path in listOf(move, approach.path())) {
                    val context = "detour=$length budgets=$breaks,$places ${path.reason()}"
                    assertTrue(path.found(), context)
                    assertEquals(expectClear, path.clearCount(), context)
                    assertEquals(expectPlace, path.placesPlanned(), context)
                }
            }
            val cheaper = if (length == 1) 0 else 1
            compare(0, 0, 0, 0)
            compare(1, 0, cheaper, 0)
            compare(0, 1, 0, cheaper)
            compare(1, 1, cheaper, cheaper)
            world.setProtected(2, 65, 0, true).setProtected(7, 63, 0, true)
            compare(1, 1, 0, 0)
        }
    }

    @Test
    fun `the only way to the far face must not undermine the target or remove its support`() {
        val world = TerrainSnapshot.forTesting(0, 2, 60, 69, 0, 0)
            .fill(0, 2, 60, 69, 0, 0, CellKind.PASSABLE)
            .fill(0, 2, 63, 63, 0, 0, CellKind.SOLID)
            .fill(1, 1, 65, 66, 0, 0, CellKind.SOLID)
        val target = BlockPosDto(1, 66, 0)
        fun reach(goal: InteractionGoal) =
            PathSearch.findInteractionPath(world, start, target, 512, SearchOptions.clearing(2), goal)
        assertFalse(reach(InteractionGoal.forUseBlock(Direction.EAST)).found())
        assertFalse(reach(InteractionGoal.forBreak(Direction.EAST)).found())
        world.setCell(1, 66, 0, CellKind.PASSABLE)
        assertFalse(reach(InteractionGoal.forPlace(Direction.UP)).found())
        world.setCell(1, 65, 0, CellKind.PASSABLE).setCell(1, 66, 0, CellKind.SOLID)
        assertTrue(reach(InteractionGoal.forUseBlock(Direction.EAST)).found())
    }

    @Test
    fun `clearing and bridging expose a standing cell and a line of sight on the same route only`() {
        val world = TerrainSnapshot.forTesting(0, 7, 57, 68, 0, 0)
            .fill(0, 7, 57, 68, 0, 0, CellKind.PASSABLE)
            .fill(0, 3, 63, 63, 0, 0, CellKind.SOLID)
            .setCell(2, 63, 0, CellKind.PASSABLE)
            .setCell(1, 65, 0, CellKind.SOLID)
            .setCell(3, 65, 0, CellKind.SOLID)
            .setCell(7, 65, 0, CellKind.SOLID)
        fun reach(breaks: Int, places: Int) = PathSearch.findInteractionPath(
            world, start, BlockPosDto(7, 65, 0), 512, SearchOptions.withBudgets(breaks, places),
            InteractionGoal.forUseBlock(Direction.WEST)
        )
        val result = reach(2, 1)
        assertTrue(result.found(), result.path().reason())
        assertEquals(BlockPosDto(3, 64, 0), result.standPos())
        assertEquals(listOf(WaypointAction.CLEAR_BLOCK, WaypointAction.PLACE_BLOCK, WaypointAction.CLEAR_BLOCK),
            result.path().actions().drop(1))
        assertFalse(world.isStandable(3, 64, 0))
        assertFalse(world.isStandable(2, 64, 0))
        assertFalse(reach(1, 1).found())
        assertFalse(reach(2, 0).found())
        world.setProtected(3, 65, 0, true)
        assertFalse(reach(2, 1).found())
    }
}
