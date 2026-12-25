package io.github.zhangshaozaici.geminiovo.navigation

import io.github.zhangshaozaici.geminiovo.model.BlockPosDto
import io.github.zhangshaozaici.geminiovo.navigation.PathSearch.InteractionGoal
import io.github.zhangshaozaici.geminiovo.navigation.PathSearch.SearchOptions
import io.github.zhangshaozaici.geminiovo.navigation.TerrainSnapshot.CellKind
import net.minecraft.core.Direction
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class ScaffoldReachTest {
    private val start = BlockPosDto(0, 64, 0)

    @Test
    fun `a pillar brings the underside into reach at the first sufficient height without changing the snapshot`() {
        for (rise in 1..3) {
            val world = TerrainSnapshot.forTesting(0, 0, 60, 76, 0, 0)
                .fill(0, 0, 60, 76, 0, 0, CellKind.PASSABLE)
                .setCell(0, 63, 0, CellKind.SOLID)
                .setCell(0, 70 + rise, 0, CellKind.SOLID)
            val target = BlockPosDto(0, 70 + rise, 0)
            fun reach(budget: Int) = PathSearch.findInteractionPath(
                world, start, target, 512, SearchOptions.placing(budget), InteractionGoal.forUseBlock(Direction.DOWN)
            )
            assertFalse(reach(rise - 1).found())
            val result = reach(rise + 1)
            assertTrue(result.found(), result.path().reason())
            assertEquals(BlockPosDto(0, 64 + rise, 0), result.standPos())
            assertEquals(rise, result.path().placesPlanned())
            assertEquals(Direction.DOWN, result.hitCandidate()?.face())
            assertFalse(world.isStandable(0, 64 + rise, 0))
            assertFalse(reach(0).found())
            world.fill(0, 0, 64, 63 + rise, 0, 0, CellKind.SOLID)
            val existing = PathSearch.findInteractionPath(
                world, result.standPos(), target, 512, SearchOptions.DEFAULT, InteractionGoal.forUseBlock(Direction.DOWN)
            )
            assertTrue(existing.reusedCurrentStandPos())
            assertEquals(0, existing.path().placesPlanned())
        }
    }

    @Test
    fun `returning to the ledge after bridging exposes a new support for the requested face`() {
        val world = TerrainSnapshot.forTesting(-1, 1, 58, 69, 0, 0)
            .fill(-1, 1, 58, 69, 0, 0, CellKind.PASSABLE)
            .setCell(0, 63, 0, CellKind.SOLID)
        val target = BlockPosDto(1, 64, 0)
        val result = PathSearch.findInteractionPath(
            world, start, target, 512, SearchOptions.placing(1), InteractionGoal.forPlace(Direction.UP)
        )
        assertTrue(result.found(), result.path().reason())
        assertEquals(start, result.standPos())
        assertFalse(result.reusedCurrentStandPos())
        assertEquals(1, result.path().placesPlanned())
        assertEquals(BlockPosDto(1, 63, 0), result.hitCandidate()?.supportPos())
        assertEquals(CellKind.PASSABLE, world.get(1, 63, 0))
    }

    @Test
    fun `only authorized supports with clearance can be used and the interaction cell stays free`() {
        val world = TerrainSnapshot.forTesting(0, 0, 60, 75, 0, 0)
            .fill(0, 0, 60, 75, 0, 0, CellKind.PASSABLE)
            .setCell(0, 63, 0, CellKind.SOLID)
            .setCell(0, 71, 0, CellKind.SOLID)
        val high = BlockPosDto(0, 71, 0)
        fun reach(target: BlockPosDto = high) = PathSearch.findInteractionPath(
            world, start, target, 512, SearchOptions.placing(2), InteractionGoal.forUseBlock(Direction.DOWN)
        )
        world.setProtected(0, 63, 0, true)
        assertFalse(reach().found(), "protected clicked support")
        world.setProtected(0, 63, 0, false).setProtected(0, 64, 0, true)
        assertFalse(reach().found(), "protected placement")
        world.setProtected(0, 64, 0, false).setCell(0, 66, 0, CellKind.SOLID)
        assertFalse(reach().found(), "blocked headroom")
        world.setCell(0, 66, 0, CellKind.PASSABLE)
        val occupied = PathSearch.findInteractionPath(
            world, start, high, 512, SearchOptions.placing(2), InteractionGoal.forPlace(Direction.UP)
        )
        assertFalse(occupied.found())
        assertTrue(occupied.path().reason().contains("occupied"))
        assertFalse(PathSearch.findInteractionPath(
            world, start, start, 512, SearchOptions.placing(2), InteractionGoal.forUseBlock(Direction.UP)
        ).found(), "a missing target must never be manufactured by navigation")
    }

    @Test
    fun `one step of overhang reaches a distant south face above a deep gap`() {
        val world = TerrainSnapshot.forTesting(-9, 11, -58, -36, -17, 10)
            .fill(-9, 11, -58, -36, -17, 10, CellKind.PASSABLE)
            .fill(1, 1, -49, -49, -1, 0, CellKind.SOLID)
            .setCell(1, -44, -6, CellKind.SOLID)
        val result = PathSearch.findInteractionPath(
            world, BlockPosDto(1, -48, 0), BlockPosDto(1, -44, -6), 4000,
            SearchOptions.placing(1), InteractionGoal.forBreak(Direction.SOUTH)
        )
        assertTrue(result.found(), result.path().reason())
        assertEquals(BlockPosDto(1, -48, -2), result.standPos())
        assertEquals(1, result.path().placesPlanned())
    }

    @Test
    fun `a real ceiling two jumps away survives the finite aim allowance without probing impossibly distant faces`() {
        val world = TerrainSnapshot.forTesting(-10, 10, 54, 82, -10, 10)
            .fill(-10, 10, 54, 82, -10, 10, CellKind.PASSABLE)
            .setCell(0, 63, 0, CellKind.SOLID)
            .setCell(0, 72, 0, CellKind.SOLID)
        val result = PathSearch.findInteractionPath(
            world, start, BlockPosDto(0, 71, 0), 4000, SearchOptions.placing(2), InteractionGoal.forPlace(Direction.DOWN)
        )
        assertTrue(result.found(), result.path().reason())
        assertEquals(BlockPosDto(0, 66, 0), result.standPos())
        assertEquals(2, result.path().placesPlanned())
    }

    @Test
    fun `an unspecified face finds the same high support over a wider platform`() {
        val world = TerrainSnapshot.forTesting(-10, 10, 54, 82, -10, 10)
            .fill(-10, 10, 54, 82, -10, 10, CellKind.PASSABLE)
            .fill(-10, 10, 63, 63, -10, 10, CellKind.SOLID)
            .setCell(0, 72, 0, CellKind.SOLID)
        val result = PathSearch.findInteractionPath(
            world, start, BlockPosDto(0, 71, 0), 4000, SearchOptions.placing(2), InteractionGoal.forPlace(null)
        )
        assertTrue(result.found(), result.path().reason())
        assertEquals(2, result.path().placesPlanned())
        assertEquals(Direction.DOWN, result.hitCandidate()?.face())
    }
}
