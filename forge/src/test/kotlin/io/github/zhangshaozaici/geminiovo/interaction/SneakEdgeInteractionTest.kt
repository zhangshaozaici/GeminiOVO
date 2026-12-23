package io.github.zhangshaozaici.geminiovo.interaction

import com.google.gson.JsonArray
import com.google.gson.JsonParser
import io.github.zhangshaozaici.geminiovo.action.ActionExecutor
import io.github.zhangshaozaici.geminiovo.action.ActionRegistry
import io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer.AutonomousInputState
import io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer.AutonomousInputState.FootprintSampler
import io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer.FacingArbitrator
import io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer.FacingOwner
import io.github.zhangshaozaici.geminiovo.interaction.TargetReachPolicy.ActionKind
import io.github.zhangshaozaici.geminiovo.interaction.TargetReachPolicy.RayHit
import io.github.zhangshaozaici.geminiovo.interaction.TargetReachPolicy.RaycastPort
import io.github.zhangshaozaici.geminiovo.interaction.TargetReachPolicy.TickBudget
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanStepDto
import io.github.zhangshaozaici.geminiovo.navigation.PathFollower
import io.github.zhangshaozaici.geminiovo.planning.PlanEngine
import io.github.zhangshaozaici.geminiovo.runtime.ServerRuntime
import net.minecraft.core.BlockPos
import net.minecraft.core.Direction
import net.minecraft.world.phys.AABB
import net.minecraft.world.phys.Vec3
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import kotlin.math.abs

class SneakEdgeInteractionTest {

    private class MapWorld(
        private val boxes: MutableMap<BlockPos, List<AABB>> = mutableMapOf(),
        private val hazards: MutableSet<BlockPos> = mutableSetOf(),
        private val unloaded: MutableSet<BlockPos> = mutableSetOf(),
        private val waters: MutableSet<BlockPos> = mutableSetOf()
    ) {
        fun setBlock(x: Int, y: Int, z: Int, localBoxes: List<AABB> = listOf(FULL_BOX)) {
            boxes[BlockPos(x, y, z)] = localBoxes
        }

        fun removeBlock(x: Int, y: Int, z: Int) {
            boxes.remove(BlockPos(x, y, z))
        }

        fun setHazard(x: Int, y: Int, z: Int) {
            hazards.add(BlockPos(x, y, z))
        }

        fun setUnloaded(x: Int, y: Int, z: Int) {
            unloaded.add(BlockPos(x, y, z))
        }

        fun asSampler(): FootprintSampler = object : FootprintSampler {
            override fun isLoaded(pos: BlockPos): Boolean = pos !in unloaded
            override fun isHazard(pos: BlockPos): Boolean = pos in hazards
            override fun isWater(pos: BlockPos): Boolean = pos in waters
            override fun getCollisionBoxes(pos: BlockPos): List<AABB> = boxes[pos] ?: emptyList()
        }

        fun asRaycastPort(): RaycastPort = object : RaycastPort {
            override fun isChunkLoaded(pos: BlockPos): Boolean = pos !in unloaded
            override fun getOutlineBoxes(pos: BlockPos): List<AABB> = boxes[pos] ?: emptyList()
            override fun clipFirstHit(from: Vec3, to: Vec3): RayHit {
                val minX = kotlin.math.floor(minOf(from.x, to.x)).toInt() - 1
                val maxX = kotlin.math.floor(maxOf(from.x, to.x)).toInt() + 1
                val minY = kotlin.math.floor(minOf(from.y, to.y)).toInt() - 1
                val maxY = kotlin.math.floor(maxOf(from.y, to.y)).toInt() + 1
                val minZ = kotlin.math.floor(minOf(from.z, to.z)).toInt() - 1
                val maxZ = kotlin.math.floor(maxOf(from.z, to.z)).toInt() + 1
                var bestDistSq = Double.POSITIVE_INFINITY
                var bestHit: RayHit = RayHit.miss()
                for (x in minX..maxX) for (y in minY..maxY) for (z in minZ..maxZ) {
                    val p = BlockPos(x, y, z)
                    if (p in unloaded) {
                        val hit = TargetReachPolicy.clipLocalAabb(p, FULL_BOX, from, to) ?: continue
                        val hitVec = hit.hitVec() ?: continue
                        val d = from.distanceToSqr(hitVec)
                        if (d < bestDistSq) {
                            bestDistSq = d
                            bestHit = RayHit.unloaded(p)
                        }
                        continue
                    }
                    for (localBox in boxes[p] ?: emptyList()) {
                        val hit = TargetReachPolicy.clipLocalAabb(p, localBox, from, to) ?: continue
                        val hitVec = hit.hitVec() ?: continue
                        val d = from.distanceToSqr(hitVec)
                        if (d < bestDistSq) {
                            bestDistSq = d
                            bestHit = hit
                        }
                    }
                }
                return bestHit
            }
        }
    }

    companion object {
        private const val HALF_WIDTH = 0.29
        private val FULL_BOX = AABB(0.0, 0.0, 0.0, 1.0, 1.0, 1.0)
        private val BOTTOM_SLAB_BOX = AABB(0.0, 0.0, 0.0, 1.0, 0.5, 1.0)
        private val TOP_SLAB_BOX = AABB(0.0, 0.5, 0.0, 1.0, 1.0, 1.0)
        private val STAIR_BOXES = listOf(
            AABB(0.0, 0.0, 0.0, 1.0, 0.5, 1.0),
            AABB(0.5, 0.5, 0.0, 1.0, 1.0, 1.0)
        )
        private val NARROW_LEDGE_BOX = AABB(0.375, 0.0, 0.0, 0.625, 1.0, 1.0)
    }

    @Suppress("UNCHECKED_CAST")
    private fun parseSteps(json: String): List<PlanStepDto> {
        val method = ServerRuntime::class.java.getDeclaredMethod("parseSteps", JsonArray::class.java)
            .apply { isAccessible = true }
        return method.invoke(null, JsonParser.parseString(json).asJsonArray) as List<PlanStepDto>
    }

    @Test
    fun `heldSneak survives releaseAutonomousMovement and clears on stopAllAutonomousInput`() {
        val state = AutonomousInputState()
        assertFalse(state.isHeldSneak)

        state.setHeldSneak(true)
        assertTrue(state.isHeldSneak)
        assertTrue(AutonomousInputState.shouldKeepShiftKeyDown(state.isHeldSneak, false, false, false))

        // Walking without wantsSneak must not sprint while heldSneak is active
        state.setMovementMotion(0.1, 0.0, false, true, false, false, false, false)
        assertTrue(state.isHeldSneak)
        assertTrue(AutonomousInputState.shouldKeepShiftKeyDown(state.isHeldSneak, false, state.hasMovementInput(), false))

        // releaseAutonomousMovement zeros horizontal motion/sprint/jump WITHOUT clearing heldSneak
        state.releaseAutonomousMovement()
        assertFalse(state.hasMovementInput())
        assertTrue(state.isHeldSneak)
        assertTrue(AutonomousInputState.shouldKeepShiftKeyDown(state.isHeldSneak, false, false, false))

        // Normal non-held sneak releases cleanly
        assertFalse(AutonomousInputState.shouldKeepShiftKeyDown(false, false, false, true))
        assertTrue(AutonomousInputState.shouldKeepShiftKeyDown(false, false, true, true))
        assertTrue(AutonomousInputState.shouldKeepShiftKeyDown(false, true, false, false))

        // stopAllAutonomousInput clears heldSneak so zero autonomous sneak remains
        state.stopAllAutonomousInput(false)
        assertFalse(state.isHeldSneak)
        assertFalse(state.hasMovementInput())
        assertFalse(AutonomousInputState.shouldKeepShiftKeyDown(state.isHeldSneak, false, false, false))
    }

    @Test
    fun `edge overhang safety allows full slab stair and narrow ledges while sneaking and rejects hazards unloaded and knockback`() {
        // 1. Full block edge overhang (player at x=1.20 over void to east of (0,63,0))
        val fullWorld = MapWorld().apply { setBlock(0, 63, 0, listOf(FULL_BOX)) }
        val fullSampler = fullWorld.asSampler()
        assertFalse(AutonomousInputState.hasSafeFootprint(fullSampler, 1.20, 64.0, 0.5, HALF_WIDTH, false))
        assertTrue(AutonomousInputState.hasSafeFootprint(fullSampler, 1.20, 64.0, 0.5, HALF_WIDTH, true))
        assertTrue(AutonomousInputState.isProjectedMotionSafe(fullSampler, 1.12, 64.0, 0.5, HALF_WIDTH, 0.0, 0.0, 0.05, 0.0, true, true))
        // Non-sneaking deep drop (>=4 blocks) is rejected at the edge
        assertFalse(AutonomousInputState.isProjectedMotionSafe(fullSampler, 0.70, 64.0, 0.5, HALF_WIDTH, 0.0, 0.0, 0.15, 0.0, true, false))
        // Knockback pushing completely past support edge is rejected even while sneaking
        assertFalse(AutonomousInputState.isProjectedMotionSafe(fullSampler, 1.20, 64.0, 0.5, HALF_WIDTH, 0.25, 0.0, 0.0, 0.0, false, true))
        // Removing support block immediately invalidates footprint even while sneaking
        fullWorld.removeBlock(0, 63, 0)
        assertFalse(AutonomousInputState.hasSafeFootprint(fullSampler, 1.20, 64.0, 0.5, HALF_WIDTH, true))

        // 2. Bottom slab and top slab edges
        val bottomSlab = MapWorld().apply { setBlock(0, 64, 0, listOf(BOTTOM_SLAB_BOX)) }
        assertTrue(AutonomousInputState.hasSafeFootprint(bottomSlab.asSampler(), 1.20, 64.5, 0.5, HALF_WIDTH, true))
        assertFalse(AutonomousInputState.hasSafeFootprint(bottomSlab.asSampler(), 1.30, 64.5, 0.5, HALF_WIDTH, true))

        val topSlab = MapWorld().apply { setBlock(0, 63, 0, listOf(TOP_SLAB_BOX)) }
        assertTrue(AutonomousInputState.hasSafeFootprint(topSlab.asSampler(), 1.20, 64.0, 0.5, HALF_WIDTH, true))
        assertFalse(AutonomousInputState.hasSafeFootprint(topSlab.asSampler(), 1.30, 64.0, 0.5, HALF_WIDTH, true))

        // 3. Stair lower tread and upper step
        val stair = MapWorld().apply { setBlock(0, 64, 0, STAIR_BOXES) }
        assertTrue(AutonomousInputState.hasSafeFootprint(stair.asSampler(), -0.20, 64.5, 0.5, HALF_WIDTH, true))
        assertTrue(AutonomousInputState.hasSafeFootprint(stair.asSampler(), 1.20, 65.0, 0.5, HALF_WIDTH, true))
        assertFalse(AutonomousInputState.hasSafeFootprint(stair.asSampler(), 1.30, 65.0, 0.5, HALF_WIDTH, true))

        // 4. Narrow ledge (0.25 wide at x in [0.375, 0.625]): 4-corner check fails centered, sneaking overlap succeeds
        val narrow = MapWorld().apply { setBlock(0, 63, 0, listOf(NARROW_LEDGE_BOX)) }
        assertFalse(AutonomousInputState.hasSafeFootprint(narrow.asSampler(), 0.50, 64.0, 0.5, HALF_WIDTH, false))
        assertTrue(AutonomousInputState.hasSafeFootprint(narrow.asSampler(), 0.50, 64.0, 0.5, HALF_WIDTH, true))
        assertTrue(AutonomousInputState.hasSafeFootprint(narrow.asSampler(), 0.825, 64.0, 0.5, HALF_WIDTH, true))
        assertFalse(AutonomousInputState.hasSafeFootprint(narrow.asSampler(), 0.95, 64.0, 0.5, HALF_WIDTH, true))

        // 5. Unloaded chunk or hazard (lava/fire/magma/cactus/powder_snow/campfire) under overlapped footprint rejects
        val unloadedWorld = MapWorld().apply {
            setBlock(0, 63, 0, listOf(FULL_BOX))
            setUnloaded(1, 63, 0)
        }
        assertFalse(AutonomousInputState.hasSafeFootprint(unloadedWorld.asSampler(), 1.20, 64.0, 0.5, HALF_WIDTH, true))

        val hazardWorld = MapWorld().apply {
            setBlock(0, 63, 0, listOf(FULL_BOX))
            setHazard(1, 63, 0)
        }
        assertFalse(AutonomousInputState.hasSafeFootprint(hazardWorld.asSampler(), 1.20, 64.0, 0.5, HALF_WIDTH, true))

        // 6. 1-block-thick solid bridge over lava/campfire at y=62 stops descending at solid floor (safe),
        //    while lava at y=62 under an unsupported air overhang still rejects.
        val bridgeOverLava = MapWorld().apply {
            setBlock(0, 63, 0, listOf(FULL_BOX))
            setHazard(0, 62, 0)
            setHazard(1, 62, 0)
        }
        assertTrue(AutonomousInputState.hasSafeFootprint(bridgeOverLava.asSampler(), 0.50, 64.0, 0.5, HALF_WIDTH, true))
        assertFalse(AutonomousInputState.hasSafeFootprint(bridgeOverLava.asSampler(), 1.20, 64.0, 0.5, HALF_WIDTH, true))
    }

    @Test
    fun `geometry parity between PathFollower lean target and TargetReachPolicy across full slab stair and narrow ledge`() {
        data class Case(
            val label: String,
            val supportPos: BlockPos,
            val boxes: List<AABB>,
            val playerX: Double,
            val playerY: Double,
            val placePos: BlockPosDto,
            val expectedFace: Direction,
            val expectedLeanX: Double,
            val expectedFaceCenterY: Double
        )

        val cases = listOf(
            Case("full_block", BlockPos(0, 63, 0), listOf(FULL_BOX), 0.5, 64.0, BlockPosDto(1, 63, 0), Direction.EAST, 1.20, 63.5),
            Case("bottom_slab", BlockPos(0, 64, 0), listOf(BOTTOM_SLAB_BOX), 0.5, 64.5, BlockPosDto(1, 64, 0), Direction.EAST, 1.20, 64.25),
            Case("top_slab", BlockPos(0, 63, 0), listOf(TOP_SLAB_BOX), 0.5, 64.0, BlockPosDto(1, 63, 0), Direction.EAST, 1.20, 63.75),
            Case("stair_upper", BlockPos(0, 64, 0), STAIR_BOXES, 0.75, 65.0, BlockPosDto(1, 64, 0), Direction.EAST, 1.20, 64.75),
            Case("narrow_ledge", BlockPos(0, 63, 0), listOf(NARROW_LEDGE_BOX), 0.5, 64.0, BlockPosDto(1, 63, 0), Direction.EAST, 0.825, 63.5)
        )

        for (c in cases) {
            val world = MapWorld().apply { setBlock(c.supportPos.x, c.supportPos.y, c.supportPos.z, c.boxes) }
            val sampler = world.asSampler()
            val lean = PathFollower.computeOutwardLeanTarget(
                sampler, c.playerX, c.playerY, 0.5, HALF_WIDTH, c.placePos, c.expectedFace
            )
            assertNotNull(lean, "${c.label}: lean target must exist")
            assertEquals(c.expectedLeanX, lean!!.x, 1e-4, "${c.label}: lean X mismatch")
            assertTrue(AutonomousInputState.hasSafeFootprint(sampler, lean.x, c.playerY, lean.z, HALF_WIDTH, true),
                "${c.label}: lean target must remain safely supported while sneaking")

            val eye = Vec3(lean.x, c.playerY + TargetReachPolicy.CROUCHING_EYE_HEIGHT, lean.z)
            val supportBox = TargetReachPolicy.selectSupportBoxForStanding(c.boxes, c.supportPos, c.playerY)
            assertNotNull(supportBox, "${c.label}: support box must resolve")
            val faceCenter = TargetReachPolicy.supportFaceCenter(supportBox!!, c.supportPos, c.expectedFace)
            assertEquals(c.expectedFaceCenterY, faceCenter.y, 1e-4, "${c.label}: face center Y mismatch")

            val port = world.asRaycastPort()
            val cand = TargetReachPolicy.resolve(
                port, eye, ActionKind.PLACE, c.placePos, BlockPosDto.from(c.supportPos), c.expectedFace, null, TickBudget.defaultTick()
            )
            assertTrue(cand.reachable(), "${c.label}: unreachable from crouched lean eye: ${cand.failureReason()}")
            assertEquals(c.expectedFace, cand.face(), "${c.label}: face mismatch")
            assertEquals(c.placePos, cand.placePos(), "${c.label}: placePos mismatch")

            val angles = FacingArbitrator.anglesToward(eye, cand.hitVec()!!)
            val look = TargetReachPolicy.resolveLookHit(
                port, eye, angles[0], angles[1], ActionKind.PLACE, c.placePos,
                BlockPosDto.from(c.supportPos), c.expectedFace, TargetReachPolicy.DEFAULT_BLOCK_REACH, null
            )
            assertTrue(look.reachable(), "${c.label}: live look hit failed: ${look.failureReason()}")
            assertEquals(BlockPosDto.from(c.supportPos), look.supportPos(), "${c.label}: supportPos mismatch")

            // Occluding block placed between eye and the visible side face blocks placement immediately
            val occluder = if (c.expectedLeanX > c.placePos.x()) {
                c.placePos.toBlockPos()
            } else {
                BlockPos(c.supportPos.x, c.supportPos.y + 1, c.supportPos.z)
            }
            world.setBlock(occluder.x, occluder.y, occluder.z, listOf(FULL_BOX))
            assertFalse(
                TargetReachPolicy.resolveLookHit(
                    port, eye, angles[0], angles[1], ActionKind.PLACE, c.placePos,
                    BlockPosDto.from(c.supportPos), c.expectedFace, TargetReachPolicy.DEFAULT_BLOCK_REACH, null
                ).reachable(),
                "${c.label}: obstructed face must not remain reachable"
            )
        }
    }

    @Test
    fun `prototype comparison contrasts temporary click-time sneak toggle against held sneak posture`() {
        // Scene: bridging +X from full block (0,63,0) into (1,63,0) over a deep drop,
        // with a top-slab overhang at (1,65,0) [y in 65.5..66.0] between crouching eye (65.27) and standing eye (65.62).
        val world = MapWorld().apply {
            setBlock(0, 63, 0, listOf(FULL_BOX))
            setBlock(1, 65, 0, listOf(TOP_SLAB_BOX))
        }
        val sampler = world.asSampler()
        val port = world.asRaycastPort()
        val support = BlockPosDto(0, 63, 0)
        val placePos = BlockPosDto(1, 63, 0)
        val lean = PathFollower.computeOutwardLeanTarget(sampler, 0.5, 64.0, 0.5, HALF_WIDTH, placePos, Direction.EAST)!!

        // Prototype A: temporary click-time sneak toggle (stand upright while moving/aiming, flip shift only inside useItemOn).
        // 1) Movement without held sneak cannot lean onto the edge (blocked at non-sneak edge check).
        val protoAMoveAllowed = AutonomousInputState.isProjectedMotionSafe(
            sampler, 0.70, 64.0, 0.5, HALF_WIDTH, 0.0, 0.0, 0.15, 0.0, true, false
        )
        // 2) Aim computed from standing eye height (1.62) at x=0.71 cannot see EAST face at x=1.0.
        val protoAStandingEdgeEye = Vec3(0.71, 64.0 + TargetReachPolicy.STANDING_EYE_HEIGHT, 0.5)
        val protoAHitFromSafeStand = TargetReachPolicy.resolve(
            port, protoAStandingEdgeEye, ActionKind.PLACE, placePos, support, Direction.EAST, null, TickBudget.defaultTick()
        )
        // 3) Even if forced to lean X=1.20, angles computed at 1.62 diverge from live crouched eye at 1.27 on the actual click.
        val protoAForcedStandingEye = Vec3(lean.x, 64.0 + TargetReachPolicy.STANDING_EYE_HEIGHT, lean.z)
        val protoACrouchedEye = Vec3(lean.x, 64.0 + TargetReachPolicy.CROUCHING_EYE_HEIGHT, lean.z)
        val faceTarget = Vec3(1.0, 63.5, 0.5)
        val standingAngles = FacingArbitrator.anglesToward(protoAForcedStandingEye, faceTarget)
        val protoALookAfterToggle = TargetReachPolicy.resolveLookHit(
            port, protoACrouchedEye, standingAngles[0], standingAngles[1], ActionKind.PLACE,
            placePos, support, Direction.EAST, TargetReachPolicy.DEFAULT_BLOCK_REACH, null
        )
        val pitchDriftDeg = abs(
            FacingArbitrator.anglesToward(protoACrouchedEye, faceTarget)[1] - standingAngles[1]
        )

        // Prototype B (selected): held sneak posture across lean, release, aim, and click.
        val protoBState = AutonomousInputState().apply { setHeldSneak(true) }
        val protoBMoveAllowed = AutonomousInputState.isProjectedMotionSafe(
            sampler, 1.12, 64.0, 0.5, HALF_WIDTH, 0.0, 0.0, 0.05, 0.0, true, protoBState.isHeldSneak
        )
        protoBState.releaseAutonomousMovement()
        val protoBHoldsAfterRelease = protoBState.isHeldSneak
        val protoBHits = TargetReachPolicy.resolve(
            port, protoACrouchedEye, ActionKind.PLACE, placePos, support, Direction.EAST, null, TickBudget.defaultTick()
        )
        val crouchedAngles = FacingArbitrator.anglesToward(protoACrouchedEye, faceTarget)
        val protoBLook = TargetReachPolicy.resolveLookHit(
            port, protoACrouchedEye, crouchedAngles[0], crouchedAngles[1], ActionKind.PLACE,
            placePos, support, Direction.EAST, TargetReachPolicy.DEFAULT_BLOCK_REACH, null
        )
        // Re-check with another item/target after stop: zero residual sneak
        protoBState.stopAllAutonomousInput(false)

        // Prototype A fails movement lean and diverges in pitch when toggling eye height from 1.62 -> 1.27
        assertFalse(protoAMoveAllowed, "Prototype A without held sneak cannot lean over the edge")
        assertFalse(protoAHitFromSafeStand.reachable(), "Prototype A at safe standing X=0.71 cannot see EAST face")
        assertTrue(pitchDriftDeg > 0.5f, "Expected standing 1.62 vs crouching 1.27 aim pitch drift, got $pitchDriftDeg")
        assertTrue(
            !protoALookAfterToggle.reachable() || abs(protoALookAfterToggle.hitVec()!!.y - faceTarget.y) > 0.25,
            "Prototype A angles computed at 1.62 miss or shift >0.25 blocks vertically after toggling to 1.27"
        )

        // Prototype B (selected) succeeds consistently on lean, release preservation, live raycast, and placement target
        assertTrue(protoBMoveAllowed, "Held sneak allows leaning to edge while keeping loaded support")
        assertTrue(protoBHoldsAfterRelease, "Held sneak stays active across releaseAutonomousMovement")
        assertTrue(protoBHits.reachable(), protoBHits.failureReason())
        assertTrue(protoBLook.reachable(), protoBLook.failureReason())
        assertEquals(placePos, protoBLook.placePos())
        assertEquals(support, protoBLook.supportPos())
        assertEquals(Direction.EAST, protoBLook.face())
        assertEquals(0.0, abs(protoBLook.hitVec()!!.y - faceTarget.y), 0.02)
        assertFalse(protoBState.isHeldSneak, "stopAllAutonomousInput leaves zero autonomous sneak")
    }

    @Test
    fun `optional boolean sneak parses validates and drives ActionExecutor held-sneak policy`() {
        val validJson = """[
            {"id":"m1","type":"move_to","pos":{"x":2,"y":64,"z":0},"sneak":true},
            {"id":"p1","type":"place_block","pos":{"x":1,"y":63,"z":0},"face":"east","sneak":true},
            {"id":"u1","type":"use_block","pos":{"x":1,"y":64,"z":0},"face":"west","sneak":false}
        ]"""
        val validSteps = parseSteps(validJson).map { ActionRegistry.canonicalizeDefaults(it) }
        assertNull(PlanEngine.validateSteps(validSteps), "Valid sneak steps must pass validation")
        assertEquals(true, validSteps[0].rawExtras()["sneak"])
        assertEquals(true, validSteps[1].rawExtras()["sneak"])
        assertEquals(false, validSteps[2].rawExtras()["sneak"])
        assertTrue(ActionExecutor.shouldHoldSneakForStep(validSteps[0]))
        assertTrue(ActionExecutor.shouldHoldSneakForStep(validSteps[1]))
        assertFalse(ActionExecutor.shouldHoldSneakForStep(validSteps[2]))

        // Invalid type (string/number) and unsupported action must be rejected cleanly
        val badType = parseSteps("""[{"id":"m2","type":"move_to","pos":{"x":2,"y":64,"z":0},"sneak":"yes"}]""")
        assertNotNull(PlanEngine.validateSteps(badType))

        val badNum = parseSteps("""[{"id":"p2","type":"place_block","pos":{"x":2,"y":64,"z":0},"sneak":1}]""")
        assertNotNull(PlanEngine.validateSteps(badNum))

        val unsupported = parseSteps("""[{"id":"s1","type":"say","text":"hi","sneak":true}]""")
        assertNotNull(PlanEngine.validateSteps(unsupported))

        // ActionRegistry metadata declares sneak on move_to, place_block, use_block only
        for (action in listOf("move_to", "place_block", "use_block")) {
            @Suppress("UNCHECKED_CAST")
            val entry = (ActionRegistry.describeActions(action)["actions"] as List<Map<String, Any?>>).single()
            @Suppress("UNCHECKED_CAST")
            val opt = entry["optional_params"] as List<String>
            assertTrue("sneak" in opt, "$action must declare optional sneak param")
        }
    }
}
