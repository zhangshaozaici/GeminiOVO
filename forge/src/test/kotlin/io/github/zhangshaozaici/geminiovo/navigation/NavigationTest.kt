package io.github.zhangshaozaici.geminiovo.navigation

import io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer
import io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer.AutonomousInputState
import io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer.FacingArbitrator
import io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer.FacingOwner
import io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer.ItemUseOutcome
import io.github.zhangshaozaici.geminiovo.interaction.TargetReachPolicy
import io.github.zhangshaozaici.geminiovo.interaction.TargetReachPolicy.ActionKind
import io.github.zhangshaozaici.geminiovo.interaction.TargetReachPolicy.HeldFluidUseKind
import io.github.zhangshaozaici.geminiovo.interaction.WorldInteractions
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto
import io.github.zhangshaozaici.geminiovo.navigation.PathFollower.ClearOutcomeKind
import io.github.zhangshaozaici.geminiovo.navigation.PathFollower.GoalMode
import io.github.zhangshaozaici.geminiovo.navigation.PathSearch.InteractionGoal
import io.github.zhangshaozaici.geminiovo.navigation.PathSearch.SearchOptions
import io.github.zhangshaozaici.geminiovo.navigation.PathSearch.WaypointAction
import io.github.zhangshaozaici.geminiovo.navigation.TerrainSnapshot.CellKind
import io.github.zhangshaozaici.geminiovo.navigation.TerrainSnapshot.HazardKind
import net.minecraft.core.BlockPos
import net.minecraft.core.Direction
import net.minecraft.world.level.ClipContext
import net.minecraft.world.phys.AABB
import net.minecraft.world.phys.Vec3
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertSame
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import kotlin.math.abs

class NavigationTest {

    private fun flatWorld(
        minX: Int = -2,
        maxX: Int = 8,
        minY: Int = 60,
        maxY: Int = 70,
        minZ: Int = -3,
        maxZ: Int = 3,
        floorY: Int = 63
    ): TerrainSnapshot {
        val snap = TerrainSnapshot.forTesting(minX, maxX, minY, maxY, minZ, maxZ)
        snap.fill(minX, maxX, minY, maxY, minZ, maxZ, CellKind.PASSABLE)
        snap.fill(minX, maxX, floorY, floorY, minZ, maxZ, CellKind.SOLID)
        return snap
    }

    @Test
    fun `snapshot bounds reject oversized span and treat outside cells as unloaded`() {
        assertThrows(IllegalArgumentException::class.java) {
            TerrainSnapshot.forTesting(0, 65, 60, 70, 0, 10)
        }
        val snap = TerrainSnapshot.forTesting(0, 4, 60, 66, 0, 4)
        assertEquals(CellKind.UNLOADED, snap.get(1, 64, 1))
        assertEquals(CellKind.UNLOADED, snap.get(9, 64, 1))
        assertFalse(snap.isModifiable(1, 64, 1))

        snap.fill(0, 4, 63, 63, 0, 4, CellKind.SOLID)
        snap.fill(0, 4, 64, 66, 0, 4, CellKind.PASSABLE)
        val res = PathSearch.findPath(snap, BlockPosDto(0, 64, 0), BlockPosDto(5, 64, 0), 0.8, 256)
        assertFalse(res.found())
    }

    @Test
    fun `slab and stair transitions step smoothly without unnecessary clearing`() {
        val snap = flatWorld(maxX = 6)
        snap.setCell(1, 64, 0, CellKind.SLAB_BOTTOM, 8)
        snap.setCell(2, 64, 0, CellKind.STAIRS, 12)
        snap.setCell(3, 64, 0, CellKind.SOLID)
        snap.setCell(4, 64, 0, CellKind.SOLID)
        snap.setCell(5, 64, 0, CellKind.SOLID)

        val res = PathSearch.findPath(snap, BlockPosDto(0, 64, 0), BlockPosDto(4, 65, 0), 0.8, 512)
        assertTrue(res.found(), res.reason())
        assertEquals(0, res.clearCount())
        assertEquals(0, res.placesPlanned())
        assertTrue(res.waypoints().any { it.x() == 1 && it.y() == 64 })
        assertTrue(res.waypoints().any { it.x() == 2 && it.y() == 64 })
    }

    @Test
    fun `wooden door emits OPEN_DOOR while iron-door solid blocks without clearing`() {
        val wooden = flatWorld(maxX = 4)
        wooden.fill(2, 2, 64, 67, -3, 3, CellKind.SOLID)
        wooden.setCell(2, 64, 0, CellKind.DOOR_CLOSED_OPENABLE)
        wooden.setCell(2, 65, 0, CellKind.DOOR_CLOSED_OPENABLE)

        assertTrue(wooden.requiresDoorOpen(2, 64, 0))
        val openRes = PathSearch.findPath(wooden, BlockPosDto(0, 64, 0), BlockPosDto(4, 64, 0), 0.8, 512)
        assertTrue(openRes.found(), openRes.reason())
        assertTrue(openRes.actions().contains(WaypointAction.OPEN_DOOR))

        val iron = flatWorld(maxX = 4)
        iron.fill(2, 2, 64, 67, -3, 3, CellKind.SOLID)
        // Iron door maps to CellKind.SOLID in TerrainSnapshot.classifyPacked
        iron.setClearable(2, 64, 0, false)
        iron.setClearable(2, 65, 0, false)
        assertFalse(iron.requiresDoorOpen(2, 64, 0))
        val ironRes = PathSearch.findPath(iron, BlockPosDto(0, 64, 0), BlockPosDto(4, 64, 0), 0.8, 512)
        assertFalse(ironRes.found())
    }

    @Test
    fun `ladder climb water swim and hazard avoidance route safely`() {
        val climb = flatWorld(maxX = 4, maxY = 70)
        climb.fill(2, 4, 64, 65, -2, 2, CellKind.SOLID)
        climb.setCell(1, 64, 0, CellKind.LADDER)
        climb.setCell(1, 65, 0, CellKind.LADDER)
        climb.setCell(1, 66, 0, CellKind.LADDER)
        val climbRes = PathSearch.findPath(climb, BlockPosDto(0, 64, 0), BlockPosDto(3, 66, 0), 0.8, 512)
        assertTrue(climbRes.found(), climbRes.reason())
        assertTrue(climbRes.actions().contains(WaypointAction.CLIMB))

        val pool = flatWorld(maxX = 5, minZ = -1, maxZ = 1)
        pool.fill(2, 3, 64, 64, -1, 1, CellKind.WATER)
        pool.fill(2, 3, 63, 63, -1, 1, CellKind.SOLID)
        val swimRes = PathSearch.findPath(pool, BlockPosDto(0, 64, 0), BlockPosDto(5, 64, 0), 0.8, 512)
        assertTrue(swimRes.found(), swimRes.reason())
        assertTrue(swimRes.actions().contains(WaypointAction.SWIM))

        val lava = flatWorld(maxX = 4, minZ = 0, maxZ = 0)
        lava.setHazard(2, 63, 0, HazardKind.LAVA)
        lava.setHazard(2, 64, 0, HazardKind.LAVA)
        assertFalse(PathSearch.findPath(lava, BlockPosDto(0, 64, 0), BlockPosDto(4, 64, 0), 0.8, 512).found())

        val voidGap = flatWorld(maxX = 4, minZ = 0, maxZ = 0, minY = 58)
        voidGap.fill(1, 3, 58, 63, 0, 0, CellKind.PASSABLE)
        assertTrue(voidGap.isDeepVoidBelow(2, 64, 0))
        assertFalse(PathSearch.findPath(voidGap, BlockPosDto(0, 64, 0), BlockPosDto(4, 64, 0), 0.8, 512).found())
    }

    @Test
    fun `staircase clearing obeys budget and protection`() {
        val wall = flatWorld(maxX = 4, minZ = 0, maxZ = 0)
        // 3-high wall forces walking through (2,64..65,0) rather than climbing over (2,65,0)
        wall.setCell(2, 64, 0, CellKind.SOLID)
        wall.setCell(2, 65, 0, CellKind.SOLID)
        wall.setCell(2, 66, 0, CellKind.SOLID)
        assertFalse(PathSearch.findPath(wall, BlockPosDto(0, 64, 0), BlockPosDto(4, 64, 0), 0.8, 512, SearchOptions.DEFAULT).found())
        assertFalse(PathSearch.findPath(wall, BlockPosDto(0, 64, 0), BlockPosDto(4, 64, 0), 0.8, 512, SearchOptions.clearing(1)).found())

        val clearRes = PathSearch.findPath(wall, BlockPosDto(0, 64, 0), BlockPosDto(4, 64, 0), 0.8, 512, SearchOptions.clearing(2))
        assertTrue(clearRes.found(), clearRes.reason())
        assertTrue(clearRes.actions().contains(WaypointAction.CLEAR_BLOCK))
        // 1 CLEAR_BLOCK waypoint clears both blocks in the 2-high doorway
        assertEquals(1, clearRes.clearCount())

        wall.setProtected(2, 64, 0, true)
        wall.setProtected(2, 65, 0, true)
        wall.setProtected(2, 66, 0, true)
        assertFalse(PathSearch.findPath(wall, BlockPosDto(0, 64, 0), BlockPosDto(4, 64, 0), 0.8, 512, SearchOptions.clearing(4)).found())
    }

    @Test
    fun `PLACE_BLOCK bridges single and multi-block gaps and enforces budget and protection`() {
        // Force 1-block bridge over deep void (low ceiling at landing blocks 1-block gap jump)
        val singleGap = flatWorld(maxX = 3, minZ = 0, maxZ = 0, minY = 58)
        singleGap.fill(1, 1, 58, 63, 0, 0, CellKind.PASSABLE)
        singleGap.setCell(2, 66, 0, CellKind.SOLID)
        assertFalse(PathSearch.findPath(singleGap, BlockPosDto(0, 64, 0), BlockPosDto(2, 64, 0), 0.8, 512, SearchOptions.DEFAULT).found())
        val singleRes = PathSearch.findPath(singleGap, BlockPosDto(0, 64, 0), BlockPosDto(2, 64, 0), 0.8, 512, SearchOptions.placing(1))
        assertTrue(singleRes.found(), singleRes.reason())
        assertEquals(1, singleRes.placesPlanned())
        assertTrue(singleRes.actions().contains(WaypointAction.PLACE_BLOCK))

        // Multi-block gap requires chained PLACE_BLOCK waypoints within placeBudget (low ceiling blocks gap-jump)
        val wideGap = flatWorld(maxX = 5, minZ = 0, maxZ = 0, minY = 58)
        wideGap.fill(1, 3, 58, 63, 0, 0, CellKind.PASSABLE)
        wideGap.setCell(4, 66, 0, CellKind.SOLID)
        assertFalse(PathSearch.findPath(wideGap, BlockPosDto(0, 64, 0), BlockPosDto(4, 64, 0), 0.8, 512, SearchOptions.placing(2)).found())
        val wideRes = PathSearch.findPath(wideGap, BlockPosDto(0, 64, 0), BlockPosDto(4, 64, 0), 0.8, 512, SearchOptions.placing(3))
        assertTrue(wideRes.found(), wideRes.reason())
        assertEquals(3, wideRes.placesPlanned())

        // Protected cell prevents bridging across x=2 (ceiling blocks pillaring above x=2)
        wideGap.fill(0, 5, 66, 66, 0, 0, CellKind.SOLID)
        wideGap.setProtected(2, 63, 0, true)
        assertFalse(wideGap.isModifiable(2, 63, 0))
        assertFalse(wideGap.isReplaceableForPlace(2, 63, 0))
        assertFalse(PathSearch.findPath(wideGap, BlockPosDto(0, 64, 0), BlockPosDto(4, 64, 0), 0.8, 512, SearchOptions.placing(6)).found())
    }

    @Test
    fun `PLACE_BLOCK pillars vertically and respects placeBudget and protection`() {
        // 3-high cliff requires pillaring twice (y=64->65->66) then jumping to y=67
        val cliff = flatWorld(maxX = 4, maxY = 72, minZ = 0, maxZ = 0)
        cliff.fill(2, 4, 64, 66, 0, 0, CellKind.SOLID)

        assertFalse(PathSearch.findPath(cliff, BlockPosDto(0, 64, 0), BlockPosDto(3, 67, 0), 0.8, 512, SearchOptions.DEFAULT).found())
        assertFalse(PathSearch.findPath(cliff, BlockPosDto(0, 64, 0), BlockPosDto(3, 67, 0), 0.8, 512, SearchOptions.placing(1)).found())

        val pillarRes = PathSearch.findPath(cliff, BlockPosDto(0, 64, 0), BlockPosDto(3, 67, 0), 0.8, 512, SearchOptions.placing(2))
        assertTrue(pillarRes.found(), pillarRes.reason())
        assertEquals(2, pillarRes.placesPlanned())
        assertTrue(pillarRes.actions().contains(WaypointAction.PLACE_BLOCK))

        for (px in -2..1) {
            cliff.setProtected(px, 64, 0, true)
        }
        assertFalse(cliff.isModifiable(1, 64, 0))
        assertFalse(PathSearch.findPath(cliff, BlockPosDto(0, 64, 0), BlockPosDto(3, 67, 0), 0.8, 512, SearchOptions.placing(4)).found())
    }

    @Test
    fun `long-range capture anchors around start projects frontier and respects fence headroom`() {
        val bounds = TerrainSnapshot.computeCaptureBounds(0, 64, 0, 120, 64, 0, 8, -64, 319)
        assertTrue(0 in bounds[0]..bounds[1], "Start X must stay inside anchored snapshot bounds")
        assertTrue(bounds[1] - bounds[0] <= 64, "Anchored X span must respect MAX_SPAN=64")

        val snap = TerrainSnapshot.forTesting(-32, 32, 60, 68, -4, 4)
        snap.fill(-32, 32, 63, 63, -4, 4, CellKind.SOLID)
        snap.fill(-32, 32, 64, 68, -4, 4, CellKind.PASSABLE)
        val frontier = TerrainSnapshot.computeFrontierTarget(BlockPosDto(0, 64, 0), BlockPosDto(120, 64, 0), snap)
        assertEquals(30, frontier.x())
        assertEquals(64, frontier.y())
        assertEquals(0, frontier.z())

        // Tall fence/wall (>1.0 block = 24/16) needs headroom at y+2 to be standable
        snap.setCell(5, 63, 0, CellKind.SOLID, 24)
        assertTrue(snap.isStandable(5, 64, 0))
        snap.setCell(5, 66, 0, CellKind.SOLID)
        assertFalse(snap.isStandable(5, 64, 0))
    }

    @Test
    fun `TargetReachPolicy raycast respects sightline and findInteractionPath honors preferredStandPos`() {
        val snap = flatWorld(minX = -2, maxX = 6, minZ = -2, maxZ = 2)
        val target = BlockPosDto(3, 65, 0)
        snap.setCell(target.x(), target.y(), target.z(), CellKind.SOLID)
        val port = snap.asRaycastPort()

        val hit = TargetReachPolicy.resolve(
            port, Vec3(1.5, 65.62, 0.5), TargetReachPolicy.ActionKind.BREAK,
            target, null, Direction.WEST, null, TargetReachPolicy.TickBudget.defaultTick()
        )
        assertTrue(hit.reachable())
        assertEquals(Direction.WEST, hit.face())

        // Occluding block at (2,65,0) blocks WEST face raycast
        snap.setCell(2, 65, 0, CellKind.SOLID)
        val blocked = TargetReachPolicy.resolve(
            port, Vec3(1.5, 65.62, 0.5), TargetReachPolicy.ActionKind.BREAK,
            target, null, Direction.WEST, null, TargetReachPolicy.TickBudget.defaultTick()
        )
        assertFalse(blocked.reachable())

        // Clear occluder and force move via low foot block at (1,64,0); target at x=6 is outside reach from start
        snap.setCell(2, 65, 0, CellKind.PASSABLE)
        val hyst = flatWorld(minX = -2, maxX = 7, minZ = -2, maxZ = 2)
        val hystTarget = BlockPosDto(6, 65, 0)
        hyst.setCell(hystTarget.x(), hystTarget.y(), hystTarget.z(), CellKind.SOLID)
        hyst.setCell(1, 64, 0, CellKind.SOLID)
        val goalNoPref = InteractionGoal(
            TargetReachPolicy.ActionKind.BREAK, null, null, false, false, null, null, null, null
        )
        val baseRes = PathSearch.findInteractionPath(hyst, BlockPosDto(0, 64, 0), hystTarget, 512, SearchOptions.DEFAULT, goalNoPref)
        assertTrue(baseRes.found())

        val preferred = BlockPosDto(2, 64, 1)
        val goalPref = InteractionGoal(
            TargetReachPolicy.ActionKind.BREAK, null, null, false, false, null, preferred, null, null
        )
        val prefRes = PathSearch.findInteractionPath(hyst, BlockPosDto(0, 64, 0), hystTarget, 512, SearchOptions.DEFAULT, goalPref)
        assertTrue(prefRes.found())
        assertEquals(preferred, prefRes.standPos())
    }

    @Test
    fun `single-tick facing merge enforces priority without stacking and live eye-ray gates interaction`() {
        val arb = FacingArbitrator()
        val first = arb.step(1, 0f, 0f, 90f, 0f, FacingOwner.AIM, FacingArbitrator.FACING_DAMPING, FacingArbitrator.MAX_YAW_STEP_DEG, FacingArbitrator.MAX_PITCH_STEP_DEG)
        assertTrue(first.applied())
        assertEquals(22f, first.yaw(), 0.01f)
        assertEquals(FacingOwner.AIM, first.owner())

        // Second AIM call on same tick must NOT stack another 22 deg step
        val duplicate = arb.step(1, first.yaw(), first.pitch(), 90f, 0f, FacingOwner.AIM, FacingArbitrator.FACING_DAMPING, FacingArbitrator.MAX_YAW_STEP_DEG, FacingArbitrator.MAX_PITCH_STEP_DEG)
        assertTrue(duplicate.applied())
        assertEquals(first.yaw(), duplicate.yaw(), 0.01f)

        // Lower-priority MOVEMENT and IDLE cannot preempt AIM on the same tick
        val moveDenied = arb.step(1, first.yaw(), first.pitch(), -90f, 0f, FacingOwner.MOVEMENT, FacingArbitrator.FACING_DAMPING, FacingArbitrator.MAX_YAW_STEP_DEG, FacingArbitrator.MAX_PITCH_STEP_DEG)
        assertFalse(moveDenied.applied())
        assertEquals(FacingOwner.AIM, moveDenied.owner())
        val idleDenied = arb.step(1, first.yaw(), first.pitch(), -90f, 0f, FacingOwner.IDLE, FacingArbitrator.FACING_DAMPING, FacingArbitrator.MAX_YAW_STEP_DEG, FacingArbitrator.MAX_PITCH_STEP_DEG)
        assertFalse(idleDenied.applied())

        // Higher-priority SELF_RESCUE overrides AIM from the tick's original base yaw (0f -> -22f)
        val rescue = arb.step(1, first.yaw(), first.pitch(), -90f, 0f, FacingOwner.SELF_RESCUE, FacingArbitrator.FACING_DAMPING, FacingArbitrator.MAX_YAW_STEP_DEG, FacingArbitrator.MAX_PITCH_STEP_DEG)
        assertTrue(rescue.applied())
        assertEquals(-22f, rescue.yaw(), 0.01f)
        assertEquals(FacingOwner.SELF_RESCUE, rescue.owner())

        // Priority ordering on a new tick: MOVEMENT > DROP > IDLE
        val drop = arb.step(2, 0f, 0f, 45f, 0f, FacingOwner.DROP, FacingArbitrator.FACING_DAMPING, FacingArbitrator.MAX_YAW_STEP_DEG, FacingArbitrator.MAX_PITCH_STEP_DEG)
        assertTrue(drop.applied())
        assertFalse(arb.step(2, drop.yaw(), drop.pitch(), -45f, 0f, FacingOwner.IDLE, FacingArbitrator.FACING_DAMPING, FacingArbitrator.MAX_YAW_STEP_DEG, FacingArbitrator.MAX_PITCH_STEP_DEG).applied())
        val moveOverDrop = arb.step(2, drop.yaw(), drop.pitch(), -45f, 0f, FacingOwner.MOVEMENT, FacingArbitrator.FACING_DAMPING, FacingArbitrator.MAX_YAW_STEP_DEG, FacingArbitrator.MAX_PITCH_STEP_DEG)
        assertTrue(moveOverDrop.applied())
        assertEquals(FacingOwner.MOVEMENT, moveOverDrop.owner())

        // Live eye-ray gating: reachable candidate must NOT pass until actual crosshair ray hits target
        val snap = flatWorld(minX = -2, maxX = 6, minZ = -2, maxZ = 2)
        val target = BlockPosDto(3, 65, 0)
        snap.setCell(target.x(), target.y(), target.z(), CellKind.SOLID)
        val port = snap.asRaycastPort()
        val eye = Vec3(0.5, 65.62, 0.5)
        val candidate = TargetReachPolicy.resolve(port, eye, ActionKind.BREAK, target, null, null, null, TargetReachPolicy.TickBudget.defaultTick())
        assertTrue(candidate.reachable())

        val aimAngles = FacingArbitrator.anglesToward(eye, candidate.hitVec()!!)
        var yaw = 0f // facing South (+Z), 90 deg away from East (+X) target
        var pitch = 0f
        assertFalse(TargetReachPolicy.resolveLookHit(port, eye, yaw, pitch, ActionKind.BREAK, target, null, null, TargetReachPolicy.DEFAULT_BLOCK_REACH, null).reachable())

        val turnArb = FacingArbitrator()
        var hitTick = -1
        for (tick in 1..20) {
            val s = turnArb.step(tick, yaw, pitch, aimAngles[0], aimAngles[1], FacingOwner.AIM, FacingArbitrator.FACING_DAMPING, FacingArbitrator.MAX_YAW_STEP_DEG, FacingArbitrator.MAX_PITCH_STEP_DEG)
            yaw = s.yaw()
            pitch = s.pitch()
            val lookHit = TargetReachPolicy.resolveLookHit(port, eye, yaw, pitch, ActionKind.BREAK, target, null, null, TargetReachPolicy.DEFAULT_BLOCK_REACH, null)
            if (lookHit.reachable()) {
                assertEquals(Direction.WEST, lookHit.face())
                hitTick = tick
                break
            }
        }
        assertTrue(hitTick in 3..16, "Expected smooth turn to hit target within 3..16 ticks, got $hitTick")

        // Occluding block placed in front immediately invalidates live look hit
        snap.setCell(2, 65, 0, CellKind.SOLID)
        assertFalse(TargetReachPolicy.resolveLookHit(port, eye, yaw, pitch, ActionKind.BREAK, target, null, null, TargetReachPolicy.DEFAULT_BLOCK_REACH, null).reachable())

        // PLACE distinguishes clicked support face (2,63,0 UP) from placed position (2,64,0)
        snap.setCell(2, 65, 0, CellKind.PASSABLE)
        val placePos = BlockPosDto(2, 64, 0)
        val supportPos = BlockPosDto(2, 63, 0)
        val placeAngles = FacingArbitrator.anglesToward(eye, Vec3(2.5, 64.0, 0.5))
        val placeLook = TargetReachPolicy.resolveLookHit(port, eye, placeAngles[0], placeAngles[1], ActionKind.PLACE, placePos, null, Direction.UP, TargetReachPolicy.DEFAULT_BLOCK_REACH, null)
        assertTrue(placeLook.reachable())
        assertEquals(supportPos, placeLook.supportPos())
        assertEquals(placePos, placeLook.placePos())
        assertEquals(Direction.UP, placeLook.face())
    }

    @Test
    fun `shared break and clear IN_PROGRESS keeps waypoint and abort clears session cleanly`() {
        val session = WorldInteractions.BreakSession(BlockPosDto(2, 64, 0), Direction.WEST, "minecraft:stone", 7)
        session.started = true
        session.progress = 0.25f

        assertFalse(WorldInteractions.advanceBreakProgress(session, 0.25f))
        assertEquals(0.50f, session.progress, 0.001f)
        assertFalse(WorldInteractions.shouldSwingDuringBreak(session.ticksElapsed))

        assertFalse(WorldInteractions.advanceBreakProgress(session, 0.25f))
        assertTrue(WorldInteractions.advanceBreakProgress(session, 0.25f))
        assertTrue(WorldInteractions.shouldSwingDuringBreak(WorldInteractions.BREAK_SWING_INTERVAL_TICKS))

        // Abort resets progress and started flag cleanly
        WorldInteractions.clearBreakSessionState(session)
        assertFalse(session.started)
        assertEquals(0f, session.progress, 0.001f)
        assertEquals(0, session.ticksElapsed)

        // PathFollower clear result interpretation: IN_PROGRESS keeps waypoint & spends 0 budget
        val inProg = WorldInteractions.ActionResult(WorldInteractions.Status.IN_PROGRESS, "Breaking (0.50)", null, null)
        assertEquals(ClearOutcomeKind.CONTINUE_IN_PROGRESS, PathFollower.interpretClearActionResult(inProg, true))

        val done = WorldInteractions.ActionResult(WorldInteractions.Status.COMPLETED_ACTION, "block_changed", "minecraft:stone", "minecraft:air")
        assertEquals(ClearOutcomeKind.COMPLETED_MORE_BLOCKS, PathFollower.interpretClearActionResult(done, true))
        assertEquals(ClearOutcomeKind.COMPLETED_WAYPOINT_CLEAR, PathFollower.interpretClearActionResult(done, false))

        val aborted = WorldInteractions.ActionResult(WorldInteractions.Status.ABORTED, "Stopped", null, null)
        assertEquals(ClearOutcomeKind.BLOCKED, PathFollower.interpretClearActionResult(aborted, true))

        // Transition cleanup preserves standPos hysteresis while full resetWithAbort clears it
        val follower = PathFollower(object : PathFollower.Output {
            override fun move(player: CompanionPlayer, motion: PathFollower.Motion) {}
            override fun steer(player: CompanionPlayer, forward: Float, left: Boolean, right: Boolean, jump: Boolean, yaw: Float) {}
            override fun perform(player: CompanionPlayer, request: PathFollower.BlockRequest): WorldInteractions.ActionResult = aborted
        })
        val stand = BlockPosDto(1, 64, 0)
        val goal = BlockPosDto(3, 64, 0)
        assertTrue(follower.seedPreparedRoute(goal, GoalMode.INTERACTION, ActionKind.BREAK, null, null, ClipContext.Fluid.NONE, stand, null, listOf(BlockPosDto(0, 64, 0), stand), listOf(WaypointAction.WALK, WaypointAction.WALK), BlockPosDto(0, 64, 0)))
        assertTrue(follower.hasActiveRouteFor(goal, GoalMode.INTERACTION))

        follower.clearRouteForTransition(null, null)
        assertFalse(follower.hasActiveRouteFor(goal, GoalMode.INTERACTION))
        assertEquals(stand, follower.lastStandPos)

        follower.resetWithAbort(null, null)
        assertEquals(null, follower.lastStandPos)
    }

    @Test
    fun `releaseAutonomousMovement stops feet without wiping sustained item use or AIM facing`() {
        val state = AutonomousInputState()
        state.setMovementMotion(0.2, 0.0, false, true, false, false, false, false)
        state.facing().step(10, 0f, 0f, 45f, -10f, FacingOwner.AIM, FacingArbitrator.FACING_DAMPING, FacingArbitrator.MAX_YAW_STEP_DEG, FacingArbitrator.MAX_PITCH_STEP_DEG)
        state.beginSustainedUse(20, true)

        // Arrival releases feet only; sustained use and AIM ownership remain intact
        state.releaseAutonomousMovement()
        assertFalse(state.hasMovementInput())
        assertTrue(state.isSustainedUseActive())
        assertEquals(ItemUseOutcome.IN_PROGRESS, state.lastItemUseOutcome)
        assertEquals(FacingOwner.AIM, state.lastFacingOwner)

        // When facing is owned by MOVEMENT, releaseAutonomousMovement clears MOVEMENT ownership
        state.facing().step(11, 0f, 0f, 90f, 0f, FacingOwner.MOVEMENT, FacingArbitrator.FACING_DAMPING, FacingArbitrator.MAX_YAW_STEP_DEG, FacingArbitrator.MAX_PITCH_STEP_DEG)
        assertEquals(FacingOwner.MOVEMENT, state.lastFacingOwner)
        state.releaseAutonomousMovement()
        assertEquals(FacingOwner.NONE, state.lastFacingOwner)

        // Explicit stop wipes movement, sustained item use, and facing ownership
        state.setMovementMotion(0.2, 0.0, false, false, false, false, false, false)
        state.facing().step(12, 0f, 0f, 30f, 0f, FacingOwner.AIM, FacingArbitrator.FACING_DAMPING, FacingArbitrator.MAX_YAW_STEP_DEG, FacingArbitrator.MAX_PITCH_STEP_DEG)
        state.beginSustainedUse(15, true)
        state.stopAllAutonomousInput(true)
        assertFalse(state.hasMovementInput())
        assertFalse(state.isSustainedUseActive())
        assertEquals(ItemUseOutcome.CANCELLED, state.lastItemUseOutcome)
        assertEquals(FacingOwner.NONE, state.lastFacingOwner)
    }

    @Test
    fun `fluid clip mode selects per held item without globally replacing NONE and separates fluid from blocks behind`() {
        assertEquals(ClipContext.Fluid.SOURCE_ONLY, TargetReachPolicy.fluidModeFor(ActionKind.USE_BLOCK, HeldFluidUseKind.EMPTY_FLUID_CONTAINER))
        assertEquals(ClipContext.Fluid.ANY, TargetReachPolicy.fluidModeFor(ActionKind.USE_BLOCK, HeldFluidUseKind.ANY_FLUID_SURFACE))
        assertEquals(ClipContext.Fluid.NONE, TargetReachPolicy.fluidModeFor(ActionKind.USE_BLOCK, HeldFluidUseKind.FILLED_FLUID_CONTAINER))
        assertEquals(ClipContext.Fluid.NONE, TargetReachPolicy.fluidModeFor(ActionKind.USE_BLOCK, HeldFluidUseKind.NONE))
        assertEquals(ClipContext.Fluid.NONE, TargetReachPolicy.fluidModeFor(ActionKind.BREAK, HeldFluidUseKind.EMPTY_FLUID_CONTAINER))
        assertEquals(ClipContext.Fluid.NONE, TargetReachPolicy.fluidModeFor(ActionKind.PLACE, HeldFluidUseKind.EMPTY_FLUID_CONTAINER))
        assertEquals(ClipContext.Fluid.NONE, TargetReachPolicy.fluidModeFor(ActionKind.CONTAINER, HeldFluidUseKind.ANY_FLUID_SURFACE))

        // Scene: WATER at (2,65,0) directly in front of SOLID at (3,65,0)
        val snap = flatWorld(minX = -1, maxX = 5, minZ = -1, maxZ = 1)
        val waterPos = BlockPosDto(2, 65, 0)
        val behindPos = BlockPosDto(3, 65, 0)
        snap.setCell(waterPos.x(), waterPos.y(), waterPos.z(), CellKind.WATER)
        snap.setCell(behindPos.x(), behindPos.y(), behindPos.z(), CellKind.SOLID)
        val eye = Vec3(0.5, 65.5, 0.5)
        val eastAngles = FacingArbitrator.anglesToward(eye, Vec3(2.5, 65.5, 0.5))

        // Fluid.NONE passes through water and hits the solid block behind
        val portNone = snap.asRaycastPort(ClipContext.Fluid.NONE)
        val hitBehind = TargetReachPolicy.resolveLookHit(portNone, eye, eastAngles[0], eastAngles[1], ActionKind.USE_BLOCK, behindPos, null, null, TargetReachPolicy.DEFAULT_BLOCK_REACH, null)
        assertTrue(hitBehind.reachable())
        assertEquals(Direction.WEST, hitBehind.face())
        assertFalse(TargetReachPolicy.resolveLookHit(portNone, eye, eastAngles[0], eastAngles[1], ActionKind.USE_BLOCK, waterPos, null, null, TargetReachPolicy.DEFAULT_BLOCK_REACH, null).reachable())

        // Fluid.SOURCE_ONLY hits the water surface first and blocks shooting through to the block behind
        val portSource = snap.asRaycastPort(ClipContext.Fluid.SOURCE_ONLY)
        val hitWater = TargetReachPolicy.resolveLookHit(portSource, eye, eastAngles[0], eastAngles[1], ActionKind.USE_BLOCK, waterPos, null, null, TargetReachPolicy.DEFAULT_BLOCK_REACH, null)
        assertTrue(hitWater.reachable())
        assertEquals(Direction.WEST, hitWater.face())
        assertTrue(abs(hitWater.hitVec()!!.x - 2.0) < 0.05)
        assertFalse(TargetReachPolicy.resolveLookHit(portSource, eye, eastAngles[0], eastAngles[1], ActionKind.USE_BLOCK, behindPos, null, null, TargetReachPolicy.DEFAULT_BLOCK_REACH, null).reachable())

        // Solid block in front of water still blocks scooping through walls
        snap.setCell(1, 65, 0, CellKind.SOLID)
        assertFalse(TargetReachPolicy.resolveLookHit(portSource, eye, eastAngles[0], eastAngles[1], ActionKind.USE_BLOCK, waterPos, null, null, TargetReachPolicy.DEFAULT_BLOCK_REACH, null).reachable())
    }

    @Test
    fun `edgeBrake item-use sprint swim-up and pillar guards match vanilla physics`() {
        // Coasting off a ledge still brakes; active 1-block drops / water entries / jumps do not freeze
        assertTrue(AutonomousInputState.shouldApplyEdgeBrake(true, false, false, false, false, false, true, false, false))
        assertFalse(AutonomousInputState.shouldApplyEdgeBrake(true, false, false, false, true, false, true, false, false))
        assertTrue(AutonomousInputState.shouldApplyEdgeBrake(true, false, false, false, true, false, true, false, true))
        assertFalse(AutonomousInputState.shouldApplyEdgeBrake(true, false, false, false, true, true, true, false, true))

        // Item use slows movement to 0.2x and blocks sprinting; hunger <= 6 also blocks sprinting
        assertFalse(AutonomousInputState.canSprintNow(true, true, 20))
        assertFalse(AutonomousInputState.canSprintNow(true, false, 6))
        assertTrue(AutonomousInputState.canSprintNow(true, false, 7))
        assertEquals(0.2f, AutonomousInputState.itemUseMoveScale(true, false), 0.001f)
        assertEquals(1.0f, AutonomousInputState.itemUseMoveScale(true, true), 0.001f)
        assertEquals(1.0f, AutonomousInputState.itemUseMoveScale(false, false), 0.001f)

        // Horizontal water swim does not force jump-up, while ascent and bank exit do
        assertFalse(PathFollower.shouldSwimUp(64.0, 64, true, true))
        assertTrue(PathFollower.shouldSwimUp(64.0, 65, true, true))
        assertTrue(PathFollower.shouldSwimUp(64.0, 64, false, true))
        assertFalse(PathFollower.shouldSwimUp(64.0, 63, true, true))

        // Pillar jump waits for downward pitch >= 78 deg and clears wp.y + 0.01 before placing
        assertFalse(PathFollower.canStartPillarJump(45.0f))
        assertTrue(PathFollower.canStartPillarJump(78.0f))
        assertFalse(PathFollower.isPillarHeightCleared(64.995, 65))
        assertFalse(PathFollower.isPillarHeightCleared(65.005, 65))
        assertTrue(PathFollower.isPillarHeightCleared(65.01, 65))
    }

    @Test
    fun `PLACE avoids self-obstruction flowing water splits SOURCE_ONLY and STOP gates delayed destroy`() {
        // Starting inside placePos (2,64,0) must step aside instead of returning self-obstructing standPos
        val flat = flatWorld(minX = -1, maxX = 5, minZ = -2, maxZ = 2)
        val placePos = BlockPosDto(2, 64, 0)
        val placeGoal = InteractionGoal(
            ActionKind.PLACE, Direction.UP, null, false, false, null, null, null, null
        )
        val placeRes = PathSearch.findInteractionPath(flat, placePos, placePos, 512, SearchOptions.DEFAULT, placeGoal)
        assertTrue(placeRes.found(), placeRes.path().reason())
        val stand = placeRes.standPos()!!
        assertFalse(PathSearch.standOverlapsPlaceTarget(stand.x(), stand.y(), stand.z(), placePos.x(), placePos.y(), placePos.z()))

        // Flowing water at (2,65,0) in front of water source at (3,65,0)
        val fluidSnap = flatWorld(minX = -1, maxX = 5, minZ = -1, maxZ = 1)
        val flowingPos = BlockPosDto(2, 65, 0)
        val sourcePos = BlockPosDto(3, 65, 0)
        fluidSnap.setCell(flowingPos.x(), flowingPos.y(), flowingPos.z(), CellKind.WATER_FLOWING)
        fluidSnap.setCell(sourcePos.x(), sourcePos.y(), sourcePos.z(), CellKind.WATER)
        assertTrue(fluidSnap.isWater(2, 65, 0))
        assertTrue(fluidSnap.isStandable(2, 65, 0))

        val eye = Vec3(0.5, 65.5, 0.5)
        val east = FacingArbitrator.anglesToward(eye, Vec3(3.5, 65.5, 0.5))
        val sourcePort = fluidSnap.asRaycastPort(ClipContext.Fluid.SOURCE_ONLY)
        assertFalse(TargetReachPolicy.resolveLookHit(sourcePort, eye, east[0], east[1], ActionKind.USE_BLOCK, flowingPos, null, null, TargetReachPolicy.DEFAULT_BLOCK_REACH, null).reachable())
        assertTrue(TargetReachPolicy.resolveLookHit(sourcePort, eye, east[0], east[1], ActionKind.USE_BLOCK, sourcePos, null, null, TargetReachPolicy.DEFAULT_BLOCK_REACH, null).reachable())

        val anyPort = fluidSnap.asRaycastPort(ClipContext.Fluid.ANY)
        assertTrue(TargetReachPolicy.resolveLookHit(anyPort, eye, east[0], east[1], ActionKind.USE_BLOCK, flowingPos, null, null, TargetReachPolicy.DEFAULT_BLOCK_REACH, null).reachable())

        // Delayed-destroy guard: accumulated progress >= 1.0 still waits if instantaneous speed dropped (e.g. airborne /5)
        val session = WorldInteractions.BreakSession(BlockPosDto(2, 64, 0), Direction.WEST, "minecraft:oak_log", 9)
        session.started = true
        session.progress = 0.25f
        assertFalse(WorldInteractions.advanceBreakProgress(session, 0.25f))
        assertFalse(WorldInteractions.advanceBreakProgress(session, 0.25f))
        assertTrue(WorldInteractions.advanceBreakProgress(session, 0.25f))
        assertTrue(WorldInteractions.canFinalizeBreakStop(session, 0.25f))
        assertFalse(WorldInteractions.canFinalizeBreakStop(session, 0.05f))
    }

    @Test
    fun `clipLocalAabb and probeFace handle eye-inside same-cell-outside and front-occluder cases`() {
        val unitBox = AABB(0.0, 0.0, 0.0, 1.0, 1.0, 1.0)
        val targetPos = BlockPos(2, 65, 0)
        val eyeInside = Vec3(2.5, 65.5, 0.5)

        // 1. Eye inside target box matches vanilla clip (returns opposing face at origin) and zero ray defaults UP
        val insideEast = TargetReachPolicy.clipLocalAabb(targetPos, unitBox, eyeInside, Vec3(3.5, 65.5, 0.5))
        assertNotNull(insideEast)
        assertEquals(targetPos, insideEast!!.blockPos())
        assertEquals(Direction.WEST, insideEast.face())
        assertEquals(eyeInside, insideEast.hitVec())

        val insideZero = TargetReachPolicy.clipLocalAabb(targetPos, unitBox, eyeInside, eyeInside)
        assertNotNull(insideZero)
        assertEquals(Direction.UP, insideZero!!.face())
        assertEquals(eyeInside, insideZero.hitVec())

        val insideSnap = flatWorld(minX = -1, maxX = 5, minZ = -1, maxZ = 1)
        insideSnap.setCell(2, 65, 0, CellKind.SOLID)
        val insideHit = TargetReachPolicy.resolve(
            insideSnap.asRaycastPort(), eyeInside, ActionKind.BREAK,
            BlockPosDto(2, 65, 0), null, null, null, TargetReachPolicy.TickBudget.defaultTick()
        )
        assertTrue(insideHit.reachable(), insideHit.failureReason())
        assertEquals(BlockPos(2, 65, 0), insideHit.hitBlockPos())
        assertEquals(eyeInside, insideHit.hitVec())

        // 2. Eye in same cell outside non-full bottom slab box hits UP when looking down and misses looking up
        val slabBox = AABB(0.0, 0.0, 0.0, 1.0, 0.5, 1.0)
        val eyeAboveSlab = Vec3(2.5, 65.75, 0.5)
        val slabHit = TargetReachPolicy.clipLocalAabb(targetPos, slabBox, eyeAboveSlab, Vec3(2.5, 65.25, 0.5))
        assertNotNull(slabHit)
        assertEquals(Direction.UP, slabHit!!.face())
        assertEquals(65.5, slabHit.hitVec()!!.y, 1e-6)
        assertNull(TargetReachPolicy.clipLocalAabb(targetPos, slabBox, eyeAboveSlab, Vec3(2.5, 66.5, 0.5)))

        // 3. Occluder in front (and eye trapped inside occluder) blocks penetration to target behind
        val occSnap = flatWorld(minX = -1, maxX = 5, minZ = -1, maxZ = 1)
        occSnap.setCell(2, 65, 0, CellKind.SOLID)
        occSnap.setCell(3, 65, 0, CellKind.SOLID)
        val blockedFromOutside = TargetReachPolicy.resolve(
            occSnap.asRaycastPort(), Vec3(0.5, 65.5, 0.5), ActionKind.BREAK,
            BlockPosDto(3, 65, 0), null, null, null, TargetReachPolicy.TickBudget.defaultTick()
        )
        assertFalse(blockedFromOutside.reachable())

        val blockedFromInside = TargetReachPolicy.resolve(
            occSnap.asRaycastPort(), Vec3(2.5, 65.5, 0.5), ActionKind.BREAK,
            BlockPosDto(3, 65, 0), null, null, null, TargetReachPolicy.TickBudget.defaultTick()
        )
        assertFalse(blockedFromInside.reachable())
    }

    @Test
    fun `FacingArbitrator converges 180 deg in at most 10 ticks within 22 deg step and without overshoot`() {
        val arb = FacingArbitrator()
        var yaw = 0f
        val targetYaw = 180f
        var snapTick = -1
        for (tick in 1..15) {
            val prev = yaw
            val s = arb.step(
                tick, yaw, 0f, targetYaw, 0f, FacingOwner.AIM,
                FacingArbitrator.FACING_DAMPING, FacingArbitrator.MAX_YAW_STEP_DEG, FacingArbitrator.MAX_PITCH_STEP_DEG
            )
            val delta = abs(FacingArbitrator.wrapDegrees(s.yaw() - prev))
            assertTrue(delta <= FacingArbitrator.MAX_YAW_STEP_DEG + 1e-3f, "Tick $tick step $delta exceeded 22 deg")
            yaw = s.yaw()
            if (snapTick < 0 && s.withinSnap()) {
                snapTick = tick
            }
            if (tick > 1) {
                val remBefore = FacingArbitrator.wrapDegrees(targetYaw - prev)
                val remAfter = FacingArbitrator.wrapDegrees(targetYaw - yaw)
                if (abs(remAfter) > 1e-3f) {
                    assertTrue(remBefore * remAfter > 0f, "Overshot target on tick $tick: $prev -> $yaw")
                }
            }
        }
        assertTrue(snapTick in 1..10, "Expected 180 deg snap within 10 ticks, got $snapTick")
        assertEquals(0f, abs(FacingArbitrator.wrapDegrees(targetYaw - yaw)), 1e-3f)

        // Idle pitch leveling (damping=0.2 < FACING_DAMPING) remains smooth without MIN_END_STEP_DEG floor
        val idlePitch = FacingArbitrator.stepPitchEased(10f, 0f, 0.2f, 6.0f)
        assertEquals(8.0f, idlePitch, 1e-3f)
    }

    @Test
    fun `PathFollower shares external TickBudget and findInteractionPath preserves budget exhaustion reasons`() {
        val shared = TargetReachPolicy.TickBudget(10, 10, 2)
        val follower = PathFollower(object : PathFollower.Output {
            override fun move(player: CompanionPlayer, motion: PathFollower.Motion) {}
            override fun steer(player: CompanionPlayer, forward: Float, left: Boolean, right: Boolean, jump: Boolean, yaw: Float) {}
            override fun perform(player: CompanionPlayer, request: PathFollower.BlockRequest): WorldInteractions.ActionResult =
                WorldInteractions.ActionResult(WorldInteractions.Status.ABORTED, "noop", null, null)
        })
        val budgetField = PathFollower::class.java.getDeclaredField("tickBudget")
        budgetField.isAccessible = true
        follower.setSharedTickBudget(shared)
        assertSame(shared, budgetField.get(follower))
        follower.setSharedTickBudget(null)
        assertTrue(budgetField.get(follower) is TargetReachPolicy.TickBudget)

        val snap = flatWorld(minX = -2, maxX = 8, minZ = -2, maxZ = 2)
        val nearTarget = BlockPosDto(3, 65, 0)
        snap.setCell(nearTarget.x(), nearTarget.y(), nearTarget.z(), CellKind.SOLID)

        // Zero raycast budget at start stand position
        val zeroRayStart = InteractionGoal(
            ActionKind.BREAK, null, null, false, false, null, null, TargetReachPolicy.TickBudget(0, 10, 1), null
        )
        val resStart = PathSearch.findInteractionPath(snap, BlockPosDto(1, 64, 0), nearTarget, 256, SearchOptions.DEFAULT, zeroRayStart)
        assertFalse(resStart.found())
        assertEquals("raycast_budget_exhausted", resStart.path().reason())

        // Zero raycast budget when start is out of reach and A* finds an in-reach candidate
        val farTarget = BlockPosDto(7, 65, 0)
        snap.setCell(farTarget.x(), farTarget.y(), farTarget.z(), CellKind.SOLID)
        val zeroRaySearch = InteractionGoal(
            ActionKind.BREAK, null, null, false, false, null, null, TargetReachPolicy.TickBudget(0, 10, 1), null
        )
        val resSearch = PathSearch.findInteractionPath(snap, BlockPosDto(0, 64, 0), farTarget, 512, SearchOptions.DEFAULT, zeroRaySearch)
        assertFalse(resSearch.found())
        assertEquals("raycast_budget_exhausted", resSearch.path().reason())

        // Zero candidate budget preserves candidate_budget_exhausted
        val zeroCand = InteractionGoal(
            ActionKind.BREAK, null, null, false, false, null, null, TargetReachPolicy.TickBudget(10, 0, 1), null
        )
        val resCand = PathSearch.findInteractionPath(snap, BlockPosDto(1, 64, 0), nearTarget, 256, SearchOptions.DEFAULT, zeroCand)
        assertFalse(resCand.found())
        assertEquals("candidate_budget_exhausted", resCand.path().reason())
    }

    @Test
    fun `tryRepairRouteTail repairs small shifts and rejects reversal write prefix and blocked tails`() {
        val snap = flatWorld(minX = -2, maxX = 10, minZ = -3, maxZ = 3)
        val wps = (0..6).map { BlockPosDto(it, 64, 0) }
        val acts = List(wps.size) { WaypointAction.WALK }
        val oldTarget = BlockPosDto(6, 64, 0)

        // 1-2 block forward shift preserves prefix and reaches new target without duplicating anchor
        val shifted = BlockPosDto(8, 64, 0)
        val repaired = PathFollower.tryRepairRouteTail(
            snap, wps, acts, 2, BlockPosDto(1, 64, 0), oldTarget, shifted, 1.0
        )
        assertNotNull(repaired)
        assertEquals(6, repaired!!.anchorIndex())
        assertEquals(BlockPosDto(2, 64, 0), repaired.waypoints().first())
        assertEquals(BlockPosDto(6, 64, 0), repaired.waypoints()[4])
        assertEquals(1, repaired.waypoints().count { it == BlockPosDto(6, 64, 0) })
        assertTrue(repaired.waypoints().last().distanceTo(shifted.x().toDouble(), shifted.y().toDouble(), shifted.z().toDouble()) <= 1.0)
        assertEquals(repaired.waypoints().size, repaired.actions().size)

        // Boundary oscillation back from (8,64,0) -> (6,64,0) stitches cleanly
        val oscBack = PathFollower.tryRepairRouteTail(
            snap, repaired.waypoints(), repaired.actions(), 0, BlockPosDto(2, 64, 0), shifted, oldTarget, 1.0
        )
        assertNotNull(oscBack)
        assertEquals(oscBack!!.waypoints().size, oscBack.actions().size)
        assertTrue(oscBack.waypoints().last().distanceTo(oldTarget.x().toDouble(), oldTarget.y().toDouble(), oldTarget.z().toDouble()) <= 1.0)

        // Target reversal (cost worsened) is rejected
        val reversed = PathFollower.tryRepairRouteTail(
            snap, wps, acts, 4, BlockPosDto(2, 64, 0), oldTarget, BlockPosDto(0, 64, 0), 1.0
        )
        assertNull(reversed)

        // Prefix starting with CLEAR_BLOCK or PLACE_BLOCK is rejected
        val clearActs = acts.toMutableList().apply { this[2] = WaypointAction.CLEAR_BLOCK }
        assertNull(PathFollower.tryRepairRouteTail(snap, wps, clearActs, 2, BlockPosDto(1, 64, 0), oldTarget, shifted, 1.0))
        val placeActs = acts.toMutableList().apply { this[2] = WaypointAction.PLACE_BLOCK }
        assertNull(PathFollower.tryRepairRouteTail(snap, wps, placeActs, 2, BlockPosDto(1, 64, 0), oldTarget, shifted, 1.0))

        // Blocked tail requiring block breaking is rejected (tail search uses SearchOptions.DEFAULT)
        val wallSnap = flatWorld(minX = -2, maxX = 10, minZ = -3, maxZ = 3)
        wallSnap.fill(7, 7, 64, 66, -3, 3, CellKind.SOLID)
        assertNull(PathFollower.tryRepairRouteTail(wallSnap, wps, acts, 2, BlockPosDto(1, 64, 0), oldTarget, shifted, 1.0))
    }

    @Test
    fun `WorldActionHandler computeVerifiedPickupDelta handles bystander unrelated merge and partial pickups`() {
        val method = Class.forName("io.github.zhangshaozaici.geminiovo.action.WorldActionHandler")
            .getDeclaredMethod(
                "computeVerifiedPickupDelta",
                Int::class.javaPrimitiveType,
                Int::class.javaPrimitiveType,
                Int::class.javaPrimitiveType,
                Int::class.javaPrimitiveType
            )
            .apply { isAccessible = true }
        fun delta(tb: Int, ta: Int, vb: Int, va: Int): Int = method.invoke(null, tb, ta, vb, va) as Int

        assertEquals(3, delta(3, 0, 0, 3)) // normal pickup
        assertEquals(0, delta(3, 0, 0, 0)) // bystander pickup
        assertEquals(0, delta(3, 3, 0, 0)) // unrelated item pickup
        assertEquals(0, delta(3, 6, 0, 0)) // ground stack merge
        assertEquals(3, delta(5, 2, 1, 4)) // partial pickup
        assertEquals(3, delta(5, 0, 1, 4)) // split between companion (3) and bystander (2)
    }

    @Test
    fun `shouldAllowVerifiedJump and clampHazardousHorizontalMotion guard edge jumps and narrow bridges`() {
        assertTrue(AutonomousInputState.shouldAllowVerifiedJump(true, true, true, true))
        assertFalse(AutonomousInputState.shouldAllowVerifiedJump(false, true, true, true))
        assertFalse(AutonomousInputState.shouldAllowVerifiedJump(true, false, true, true))
        assertFalse(AutonomousInputState.shouldAllowVerifiedJump(true, true, false, true))
        assertFalse(AutonomousInputState.shouldAllowVerifiedJump(true, true, true, false))

        val both = AutonomousInputState.clampHazardousHorizontalMotion(0.2, 0.15, true, true, true)
        assertEquals(0.2, both[0], 1e-6)
        assertEquals(0.15, both[1], 1e-6)

        val xSafe = AutonomousInputState.clampHazardousHorizontalMotion(0.2, 0.15, false, true, false)
        assertEquals(0.2, xSafe[0], 1e-6)
        assertEquals(0.0, xSafe[1], 1e-6)

        val zSafe = AutonomousInputState.clampHazardousHorizontalMotion(0.2, 0.15, false, false, true)
        assertEquals(0.0, zSafe[0], 1e-6)
        assertEquals(0.15, zSafe[1], 1e-6)

        val corner = AutonomousInputState.clampHazardousHorizontalMotion(0.2, 0.15, false, false, false)
        assertEquals(0.0, corner[0], 1e-6)
        assertEquals(0.0, corner[1], 1e-6)
    }

    @Test
    fun `isBoxSupportedWithoutTarget detects breaking own footing vs adjacent support`() {
        fun same(a: BlockPos, b: BlockPos) = a.x == b.x && a.y == b.y && a.z == b.z
        val ownFloor = BlockPos(0, 63, 0)
        assertFalse(
            WorldInteractions.isBoxSupportedWithoutTarget(
                0.2, 0.8, 0.2, 0.8, 64.0, ownFloor
            ) { same(it, ownFloor) }
        )

        val neighborFloor = BlockPos(1, 63, 0)
        assertTrue(
            WorldInteractions.isBoxSupportedWithoutTarget(
                0.7, 1.3, 0.2, 0.8, 64.0, ownFloor
            ) { same(it, ownFloor) || same(it, neighborFloor) }
        )

        val slabSupport = BlockPos(0, 64, 0)
        assertTrue(
            WorldInteractions.isBoxSupportedWithoutTarget(
                0.2, 0.8, 0.2, 0.8, 64.5, ownFloor
            ) { same(it, slabSupport) }
        )
    }

    @Test
    fun `FacingArbitrator lockForTick blocks same-tick same-priority AIM while allowing SELF_RESCUE`() {
        val arb = FacingArbitrator()
        val first = arb.step(
            5, 0f, 0f, 60f, 0f, FacingOwner.AIM,
            FacingArbitrator.FACING_DAMPING, FacingArbitrator.MAX_YAW_STEP_DEG, FacingArbitrator.MAX_PITCH_STEP_DEG
        )
        assertTrue(first.applied())
        arb.lockForTick(5, FacingOwner.AIM)

        val samePrioBlocked = arb.step(
            5, first.yaw(), first.pitch(), -60f, 0f, FacingOwner.AIM,
            FacingArbitrator.FACING_DAMPING, FacingArbitrator.MAX_YAW_STEP_DEG, FacingArbitrator.MAX_PITCH_STEP_DEG
        )
        assertFalse(samePrioBlocked.applied())
        assertEquals(FacingOwner.AIM, samePrioBlocked.owner())
        assertEquals(first.yaw(), samePrioBlocked.yaw(), 0.01f)

        val rescueOverride = arb.step(
            5, first.yaw(), first.pitch(), -90f, 0f, FacingOwner.SELF_RESCUE,
            FacingArbitrator.FACING_DAMPING, FacingArbitrator.MAX_YAW_STEP_DEG, FacingArbitrator.MAX_PITCH_STEP_DEG
        )
        assertTrue(rescueOverride.applied())
        assertEquals(FacingOwner.SELF_RESCUE, rescueOverride.owner())

        // Lock clears cleanly on the next tick
        val nextTick = arb.step(
            6, rescueOverride.yaw(), rescueOverride.pitch(), 90f, 0f, FacingOwner.AIM,
            FacingArbitrator.FACING_DAMPING, FacingArbitrator.MAX_YAW_STEP_DEG, FacingArbitrator.MAX_PITCH_STEP_DEG
        )
        assertTrue(nextTick.applied())
        assertEquals(FacingOwner.AIM, nextTick.owner())

        arb.lockForTick(6, FacingOwner.AIM)
        arb.clearAll()
        assertEquals(FacingOwner.NONE, arb.lastOwner)
        val afterClear = arb.step(
            6, 0f, 0f, 45f, 0f, FacingOwner.AIM,
            FacingArbitrator.FACING_DAMPING, FacingArbitrator.MAX_YAW_STEP_DEG, FacingArbitrator.MAX_PITCH_STEP_DEG
        )
        assertTrue(afterClear.applied())
    }

    @Test
    fun `isActualPlacementSideEffect separates door open from consumed block or bucket placement`() {
        assertFalse(WorldInteractions.isActualPlacementSideEffect(false, true, false, false))
        assertFalse(WorldInteractions.isActualPlacementSideEffect(true, true, false, false))
        assertFalse(WorldInteractions.isActualPlacementSideEffect(true, false, true, false))
        assertFalse(WorldInteractions.isActualPlacementSideEffect(true, false, false, true))
        assertTrue(WorldInteractions.isActualPlacementSideEffect(true, true, false, true))
        assertTrue(WorldInteractions.isActualPlacementSideEffect(true, false, true, true))
    }
}
