package io.github.zhangshaozaici.geminiovo.interaction

import io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer.FacingArbitrator
import io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer.FacingOwner
import io.github.zhangshaozaici.geminiovo.interaction.TargetReachPolicy.*
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto
import net.minecraft.core.BlockPos
import net.minecraft.core.Direction
import net.minecraft.world.phys.AABB
import net.minecraft.world.phys.Vec3
import org.junit.jupiter.api.Assertions.*
import org.junit.jupiter.api.Test

class PreciseReachTest {
    private val block = BlockPos(-4, 60, -7)
    private val target = BlockPosDto.from(block)
    private val full = AABB(0.0, 0.0, 0.0, 1.0, 1.0, 1.0)
    private val region = BlockAim(0.26, 0.72, 0.04, null, 5.0, null, 5.0)
    private var boxes = listOf(full)
    private var barrier: AABB? = null
    private val port = object : RaycastPort {
        override fun isChunkLoaded(pos: BlockPos) = true
        override fun getOutlineBoxes(pos: BlockPos) = if (pos.asLong() == block.asLong()) boxes else emptyList()
        override fun clipFirstHit(from: Vec3, to: Vec3): RayHit {
            val obstacles = boxes.mapNotNull { TargetReachPolicy.clipLocalAabb(block, it, from, to) } +
                listOfNotNull(barrier?.let { TargetReachPolicy.clipLocalAabb(block.north(), it, from, to) })
            return obstacles.minByOrNull { from.distanceToSqr(it.hitVec()!!) } ?: RayHit.miss()
        }
    }
    private val center = Vec3.atCenterOf(block)
    private val eye = center.add(0.0, 0.0, -3.0)

    @Test fun `all six faces use stable world axes for break use and adjacent placement`() {
        for (face in Direction.values()) for (kind in listOf(ActionKind.PLACE, ActionKind.USE_BLOCK, ActionKind.BREAK)) {
            val from = center.add(Vec3.atLowerCornerOf(face.normal).scale(3.0))
            val support = if (kind == ActionKind.PLACE) target else null
            val cell = if (support != null) BlockPosDto.from(block.relative(face)) else target
            val budget = TickBudget.defaultTick()
            val hit = TargetReachPolicy.resolve(port, from, kind, cell, support, face, 5.0, budget, null, region)
            assertTrue(hit.reachable(), "$face $kind " + hit.failureReason())
            val loc = hit.hitVec()!!.subtract(Vec3.atLowerCornerOf(block))
            assertEquals(0.26, if (face.axis == Direction.Axis.X) loc.z else loc.x, 1e-5)
            assertEquals(0.72, if (face.axis == Direction.Axis.Y) loc.z else loc.y, 1e-5)
            assertEquals(1, budget.raycastsUsed())
            fun live(point: Vec3): Boolean {
                val a = FacingArbitrator.anglesToward(from, point)
                return TargetReachPolicy.resolveLookHit(port, from, a[0], a[1], kind, cell, support, face, 5.0, null, region).reachable()
            }
            assertTrue(live(hit.hitVec()!!))
            assertFalse(live(center), "right block and face alone cannot authorize a click")
        }
    }

    @Test fun `unfamiliar inset multipart outline keeps real depth and rejects stale sight`() {
        boxes = listOf(AABB(0.0, 0.04, 0.11, 1.0, 0.12, 0.82), AABB(0.25, 0.7, 0.67, 0.28, 0.73, 0.83))
        fun resolve(aim: BlockAim, budget: TickBudget = TickBudget.defaultTick()) =
            TargetReachPolicy.resolve(port, eye, ActionKind.USE_BLOCK, target, null, Direction.NORTH, 5.0, budget, null, aim)
        val hit = resolve(region)
        assertTrue(hit.reachable(), hit.failureReason())
        assertEquals(0.67, hit.hitVec()!!.z - block.z, 1e-5)
        val a = FacingArbitrator.anglesToward(eye, hit.hitVec()!!)
        val wrong = BlockAim(null, null, 0.1, 180.0, 5.0, null, 5.0)
        assertFalse(resolve(wrong).reachable())
        assertTrue(wrong.acceptsAngles(-178.0, 0.0))
        assertFalse(resolve(region, TickBudget.forSingleCall(0)).reachable())
        barrier = full
        assertFalse(resolve(region).reachable())
        assertFalse(TargetReachPolicy.resolveLookHit(port, eye, a[0], a[1], ActionKind.USE_BLOCK,
            target, null, Direction.NORTH, 5.0, null, region).reachable())
    }

    @Test fun `a partial screen masks the preferred point but not the whole requested patch`() {
        barrier = AABB(0.0, 0.0, 0.95, 0.51, 1.0, 1.0)
        val aim = BlockAim(0.5, 0.5, 0.22, null, 5.0, null, 5.0)
        val budget = TickBudget.defaultTick()
        val hit = TargetReachPolicy.resolve(port, eye, ActionKind.USE_BLOCK, target, null, Direction.NORTH, 5.0, budget, null, aim)
        assertTrue(hit.reachable(), hit.failureReason())
        assertTrue(hit.hitVec()!!.x - block.x in 0.51..0.72)
        assertTrue(budget.raycastsUsed() in 2..TargetReachPolicy.MAX_PROBES_PER_FACE)
        val blocked = BlockAim(0.2, 0.5, 0.1, null, 5.0, null, 5.0)
        assertFalse(TargetReachPolicy.resolve(port, eye, ActionKind.USE_BLOCK, target, null, Direction.NORTH,
            5.0, budget, null, blocked).reachable())
    }

    @Test fun `a narrow angle between standard probe points is still reachable`() {
        val aim = BlockAim(null, null, 0.1, -4.3, 0.05, 2.4, 0.05)
        val hit = TargetReachPolicy.resolve(port, eye, ActionKind.USE_BLOCK, target, null, Direction.NORTH,
            5.0, TickBudget.defaultTick(), null, aim)
        assertTrue(hit.reachable(), hit.failureReason())
        val actual = FacingArbitrator.anglesToward(eye, hit.hitVec()!!)
        assertTrue(aim.acceptsAngles(actual[0].toDouble(), actual[1].toDouble()))
    }

    @Test fun `rapid reversal brakes once and equal priority calls cannot stack`() {
        val arb = FacingArbitrator()
        fun turn(tick: Int, current: Float, goal: Float) =
            arb.step(tick, current, 0f, goal, 0f, FacingOwner.AIM, 0.35f, 22f, 22f).yaw()
        val first = turn(1, 0f, 90f)
        val reversed = turn(2, first, -90f)
        assertTrue(first - reversed in 1f..15f)
        assertEquals(reversed, turn(2, reversed, -90f))
        assertEquals(22f, reversed - turn(3, reversed, -90f), 0.001f)
    }
}
