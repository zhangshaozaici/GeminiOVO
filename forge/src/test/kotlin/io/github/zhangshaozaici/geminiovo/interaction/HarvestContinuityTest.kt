package io.github.zhangshaozaici.geminiovo.interaction

import io.github.zhangshaozaici.geminiovo.interaction.HarvestLoopPlanner.*
import io.github.zhangshaozaici.geminiovo.interaction.TargetReachPolicy.*
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto
import net.minecraft.core.BlockPos
import net.minecraft.core.Direction
import net.minecraft.world.phys.AABB
import net.minecraft.world.phys.Vec3
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test

class HarvestContinuityTest {
    private val origin = BlockPosDto(0, 64, 0)
    private val positions = listOf(1, 2).flatMap { x -> (-2..2).map { z -> BlockPosDto(x, 64, z) } }
    private fun session() = HarvestSession.create(origin, 5, setOf("minecraft:stone"), "nearest", 10,
        positions.map { ScannedTarget(it, "minecraft:stone") })

    @Test
    fun `occluded pass reaches relocation even when it spans ticks`() {
        val session = session()
        val budget = TickBudget.defaultTick()
        val port = object : RaycastPort {
            override fun isChunkLoaded(pos: BlockPos) = true
            override fun getOutlineBoxes(pos: BlockPos) = listOf(AABB(0.0, 0.0, 0.0, 1.0, 1.0, 1.0))
            override fun clipFirstHit(from: Vec3, to: Vec3) = RayHit.block(BlockPos(0, 65, 0), Direction.UP, from)
        }
        var rays = 0
        for (tick in 1L..2400L) {
            budget.resetIfNewTick(tick)
            val selection = session.selectNextTarget { pos ->
                TargetReachPolicy.resolve(port, Vec3(0.5, 65.62, 0.5), ActionKind.BREAK, pos, null, null, null, budget)
            }
            rays += budget.raycastsUsed()
            if (selection.kind() == SelectionKind.DEFERRED) continue
            assertEquals(SelectionKind.RELOCATE_REQUIRED, selection.kind())
            assertEquals(session.frozenTargets().first(), selection.target())
            assertTrue(tick <= positions.size, "ticks=$tick rays=$rays")
            assertEquals(0, session.summary().attempted())
            println("occluded pass ticks=$tick rays=$rays")
            return
        }
        fail<Unit>("No relocation after 2400 ticks and $rays raycasts")
    }

    @Test
    fun `slow turns keep one target but acquire a new hit each tick`() {
        val session = session()
        val first = session.frozenTargets().first()
        repeat(12) { tick ->
            val hit = HitCandidate(first.pos(), null, Vec3(1.0, 64.5, 0.5 + tick * 0.01), Direction.WEST, null, "", true)
            val selection = session.selectNextTarget { hit }
            assertEquals(first, selection.target(), "target changed before crosshair aligned on tick $tick")
            assertSame(hit, selection.hit())
        }
        assertTrue(session.beginBreakAttempt(first.pos(), "op", 1))
        assertTrue(session.recordOpConfirmed("op"))
        assertNotEquals(first, session.selectNextTarget({ true }, origin).target())
    }

    @Test
    fun `a costly shape cannot starve a later visible block or restart the relocation pass`() {
        val session = session()
        val first = session.frozenTargets().first()
        val second = session.frozenTargets()[1]
        val exhausted = HitCandidate.unreachable(first.pos(), null, null, null, "raycast_budget_exhausted")
        assertEquals(SelectionKind.DEFERRED, session.selectNextTarget { exhausted }.kind())
        val choice = session.selectNextTarget { pos ->
            if (pos == first.pos()) exhausted
            else HitCandidate(pos, null, Vec3.atCenterOf(pos.toBlockPos()), Direction.WEST, null, "", true)
        }
        assertEquals(second, choice.target())
        assertEquals(SelectionKind.REACHABLE_HERE, choice.kind())
        assertEquals(0, session.summary().attempted())
        val relocation = session.selectNextTarget({ false }, origin)
        assertEquals(SelectionKind.RELOCATE_REQUIRED, relocation.kind())
        assertEquals(relocation, session.selectNextTarget { error("Rescanned while moving") })
        session.recordRelocationAttempt(first.pos())
        assertEquals(first, session.selectNextTarget({ true }, origin).target())
    }

    @Test
    fun `a replacement is never broken or counted as a confirmed write`() {
        val session = session()
        val first = session.frozenTargets().first()
        val changed = HarvestLoopPlanner.classifyLiveBlock(first.blockId(), "minecraft:glass", true)
        assertEquals(LiveBlockDecision.SKIP_REPLACED, changed)
        assertTrue(session.recordSkip(first.pos(), changed))
        assertFalse(session.beginBreakAttempt(first.pos(), "forbidden", 1))
        val summary = session.summary()
        assertEquals(1, summary.skipped())
        assertEquals(0, summary.confirmed() + summary.breakBudgetOccupied())
        assertEquals(9, summary.remaining())
        assertEquals(SelectionKind.REACHABLE_HERE, session.selectNextTarget({ true }, origin).kind())
        assertEquals(LiveBlockDecision.STOP_BLOCK_DISAPPEARED,
            HarvestLoopPlanner.classifyLiveBlock(first.blockId(), "minecraft:air", false))
    }
}
