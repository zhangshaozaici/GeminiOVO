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

    @Test
    fun `zero-yield partial completion unreachable tail and in-flight unknown preserve exact accounting`() {
        // 1. Zero-yield: 0 matching blocks
        val empty = HarvestSession.create(origin, 5, setOf("minecraft:stone"), "nearest", 4, emptyList())
        val emptySum = empty.summary()
        assertEquals(0, emptySum.matched())
        assertEquals(0, emptySum.attempted())
        assertEquals(0, emptySum.confirmed())
        assertEquals(0, emptySum.remaining())
        assertEquals(0, emptySum.breakBudgetOccupied())
        assertNull(emptySum.stopReason())

        // 2. Partial completion with unreachable tail (confirmed=1, failed=1, stopReason=max_relocates_per_target)
        val t1 = BlockPosDto(1, 64, 0)
        val t2 = BlockPosDto(2, 64, 0)
        val partial = HarvestSession.create(
            origin, 5, setOf("minecraft:stone"), "nearest", 4,
            listOf(ScannedTarget(t1, "minecraft:stone"), ScannedTarget(t2, "minecraft:stone"))
        )
        assertTrue(partial.beginBreakAttempt(t1, "op-1", 3))
        assertTrue(partial.recordOpConfirmed("op-1"))
        partial.recordRelocationFailure(t2, "path_blocked")
        partial.recordRelocationFailure(t2, "path_blocked")
        val partialSum = partial.summary()
        assertEquals(2, partialSum.matched())
        assertEquals(1, partialSum.attempted())
        assertEquals(1, partialSum.confirmed())
        assertEquals(1, partialSum.failed())
        assertEquals(0, partialSum.unresolved())
        assertEquals(0, partialSum.remaining())
        assertEquals(1, partialSum.breakBudgetOccupied())
        assertEquals(HarvestLoopPlanner.STOP_MAX_RELOCATES, partialSum.stopReason())
        assertEquals(2, 3 - partialSum.breakBudgetOccupied(), "Remaining break budget must be exact without double-charging")

        // 3. In-flight unknown keeps budget occupied, records unresolved, and stops remaining targets cleanly
        val t3 = BlockPosDto(3, 64, 0)
        val unk = HarvestSession.create(
            origin, 5, setOf("minecraft:stone"), "nearest", 4,
            listOf(ScannedTarget(t1, "minecraft:stone"), ScannedTarget(t2, "minecraft:stone"), ScannedTarget(t3, "minecraft:stone"))
        )
        assertTrue(unk.beginBreakAttempt(t1, "u-1", 3))
        assertTrue(unk.recordOpConfirmed("u-1"))
        assertTrue(unk.beginBreakAttempt(t2, "u-2", 2))
        assertTrue(unk.markOpUnresolved("u-2"))
        // Duplicate unresolved/failed transition must not double-charge or drop unresolved
        assertFalse(unk.markOpUnresolved("u-2"))
        unk.markStopped(HarvestLoopPlanner.STOP_UNKNOWN_EFFECT)
        val unkSum = unk.summary()
        assertEquals(3, unkSum.matched())
        assertEquals(2, unkSum.attempted())
        assertEquals(1, unkSum.confirmed())
        assertEquals(1, unkSum.unresolved())
        assertEquals(1, unkSum.remaining())
        assertEquals(0, unkSum.failed())
        assertEquals(2, unkSum.breakBudgetOccupied())
        assertEquals(HarvestLoopPlanner.STOP_UNKNOWN_EFFECT, unkSum.stopReason())
        assertEquals(unkSum.matched(), unkSum.confirmed() + unkSum.skipped() + unkSum.unresolved() + unkSum.remaining() + unkSum.failed())
        assertEquals(1, 3 - unkSum.breakBudgetOccupied(), "Remaining break budget must keep both confirmed and unresolved occupied")
    }
}
