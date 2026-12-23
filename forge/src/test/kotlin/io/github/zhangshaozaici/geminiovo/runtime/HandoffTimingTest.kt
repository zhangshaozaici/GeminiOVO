package io.github.zhangshaozaici.geminiovo.runtime

import com.google.gson.JsonArray
import com.google.gson.JsonParser
import io.github.zhangshaozaici.geminiovo.action.ActionExecutor
import io.github.zhangshaozaici.geminiovo.action.ActionExecutor.PreparedStepHint
import io.github.zhangshaozaici.geminiovo.action.ActionExecutor.TickOutcome
import io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer.FacingArbitrator
import io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer.FacingOwner
import io.github.zhangshaozaici.geminiovo.control.ActionControl
import io.github.zhangshaozaici.geminiovo.evidence.OperationJournal
import io.github.zhangshaozaici.geminiovo.interaction.TargetReachPolicy
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.EffectsState
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.JobStatus
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanBudgetDto
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanStepDto
import io.github.zhangshaozaici.geminiovo.navigation.PathSearch.WaypointAction
import io.github.zhangshaozaici.geminiovo.planning.StepExecutionStatus
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy
import io.github.zhangshaozaici.geminiovo.protection.OwnerRegistry
import io.github.zhangshaozaici.geminiovo.storage.HomePaths
import net.minecraft.core.Direction
import net.minecraft.world.InteractionHand
import net.minecraft.world.level.ClipContext
import net.minecraft.world.phys.Vec3
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.nio.file.Path
import java.util.UUID
import kotlin.math.abs

/**
 * Offline scheduling/timing tests for Ticket #66 (earliest legal handoff across sequential actions).
 *
 * Drives the real ActionControl.onServerTick -> PlanEngine.tick -> ActionExecutor -> FacingArbitrator
 * state machine via ActionControl.StepDriver without constructing a live MinecraftServer/CompanionPlayer.
 * Offline timing results are separate from live Minecraft server/spectator acceptance.
 */
class HandoffTimingTest {

    @TempDir
    lateinit var dir: Path

    private data class HandoffRecord(
        val label: String,
        val writeTick: Long?,
        val consumedTick: Long?,
        val earliestLegalNextTick: Long,
        val actualNextStartTick: Long
    ) {
        val extraGap: Long get() = actualNextStartTick - earliestLegalNextTick
    }

    private fun parseSteps(json: String): List<PlanStepDto> =
        ServerRuntime.parseSteps(JsonParser.parseString("[$json]").asJsonArray)

    private fun markWorldWrite(executor: ActionExecutor, tick: Long) {
        val m = ActionExecutor::class.java.getDeclaredMethod("markWorldWrite", Long::class.javaPrimitiveType)
            .apply { isAccessible = true }
        m.invoke(executor, tick)
    }

    private class TestHarness(
        dir: Path,
        val ownerUuid: UUID = UUID.randomUUID()
    ) {
        val owners = OwnerRegistry(HomePaths(dir)).also { it.bind(ownerUuid, "Alice") }
        val policy = AccessPolicy()
        val journal = OperationJournal()
        val executor = ActionExecutor(policy, journal)
        val events = mutableListOf<Pair<String, Map<String, Any?>>>()
        val control = ActionControl(owners, policy, journal, executor) { type, fields ->
            events += type to fields
        }

        init {
            executor.setRuntimeContext(null) { control.isStopped }
        }

        private val jobsField = ActionControl::class.java.getDeclaredField("jobsById").apply { isAccessible = true }
        private val seenDecisionCount = mutableMapOf<String, Int>()
        private val ruleTicks = mutableMapOf<Pair<String, String>, Long>()

        fun jobStateCompletedSteps(jobId: String): Int =
            control.queryJobOffThread(jobId, null)?.completedSteps() ?: -1

        fun findStepConsumedTick(jobId: String, stepId: String): Long? =
            ruleTicks[jobId to "step_succeeded_$stepId"]

        fun rawStepDriver(driver: ActionControl.StepDriver) {
            control.setStepDriverForTest(driver)
        }

        fun tick(currentTick: Long) {
            executor.beginServerTick(currentTick)
            control.onServerTick(null, null, "w1", currentTick, null, null)
            @Suppress("UNCHECKED_CAST")
            val jobs = jobsField.get(control) as Map<String, ActionControl.JobEntry>
            for ((jobId, entry) in jobs) {
                val prevCount = seenDecisionCount.getOrDefault(jobId, 0)
                val curCount = entry.state.kotlinDecisionCount
                val delta = curCount - prevCount
                if (delta > 0) {
                    val recent = entry.state.recentDecisions
                    val startIdx = (recent.size - delta).coerceAtLeast(0)
                    for (i in startIdx until recent.size) {
                        ruleTicks.putIfAbsent(jobId to recent[i], currentTick)
                    }
                    seenDecisionCount[jobId] = curCount
                }
            }
        }

        fun activeLookaheadCount(jobId: String): Long =
            executor.lookaheadMetricsSnapshot["attempts"] ?: 0L
    }

    private fun makeHint(
        jobId: String,
        planRev: Int,
        stepId: String,
        stepType: String = "break_block",
        targetPos: BlockPosDto = BlockPosDto(3, 64, 0),
        withWaypoints: Boolean = true
    ): PreparedStepHint {
        val hit = TargetReachPolicy.HitCandidate(
            targetPos, targetPos, Vec3(targetPos.x() + 0.0, targetPos.y() + 0.5, targetPos.z() + 0.5),
            Direction.WEST, null, "", true
        )
        return PreparedStepHint(
            jobId, planRev, stepId, stepType, "minecraft:overworld",
            targetPos, null, ClipContext.Fluid.NONE,
            BlockPosDto(0, 64, 0), 65.62, hit,
            if (withWaypoints) BlockPosDto(2, 64, 0) else BlockPosDto(0, 64, 0),
            if (withWaypoints) listOf(BlockPosDto(0, 64, 0), BlockPosDto(1, 64, 0), BlockPosDto(2, 64, 0)) else emptyList(),
            if (withWaypoints) listOf(WaypointAction.WALK, WaypointAction.WALK, WaypointAction.WALK) else emptyList(),
            InteractionHand.MAIN_HAND
        )
    }

    @Test
    fun `case a instant select_hotbar hands off on tick T+1 without dead tick`() {
        val h = TestHarness(dir)
        val steps = parseSteps(
            """
            {"id":"s1","type":"select_hotbar","hotbar_slot":2},
            {"id":"b1","type":"break_block","pos":{"x":2,"y":64,"z":0}}
            """.trimIndent()
        )
        val sub = h.control.submitPlan("w1", "req-a", "hotbar then break", PlanBudgetDto(16, 100, 4, 2, 0), steps, true)
        assertTrue(sub.ok(), sub.message())

        val startTicks = mutableMapOf<String, Long>()
        var s1WriteTick: Long? = null
        var b1WriteTick: Long? = null
        val worldWritesPerTick = mutableMapOf<Long, Int>()
        val allWritesPerTick = mutableMapOf<Long, Int>()

        h.rawStepDriver(object : ActionControl.StepDriver {
            override fun tick(jobId: String, planRev: Int, step: PlanStepDto?, currentTick: Long): TickOutcome {
                val s = step ?: return TickOutcome(StepExecutionStatus.IDLE, "")
                startTicks.putIfAbsent(s.id(), currentTick)
                return when (s.id()) {
                    "s1" -> {
                        s1WriteTick = currentTick
                        allWritesPerTick.merge(currentTick, 1, Int::plus)
                        val opId = h.journal.recordCompletedOp(jobId, "s1", "select_hotbar", EffectsState.CONFIRMED, 1, 1, "slot 2", currentTick)
                        h.executor.clearStep(null, false)
                        TickOutcome(StepExecutionStatus.SUCCEEDED, "slot 2", opId)
                    }
                    "b1" -> {
                        assertFalse(h.executor.shouldDeferWorldWrite(currentTick), "b1 must not be deferred on tick $currentTick")
                        markWorldWrite(h.executor, currentTick)
                        b1WriteTick = currentTick
                        worldWritesPerTick.merge(currentTick, 1, Int::plus)
                        allWritesPerTick.merge(currentTick, 1, Int::plus)
                        h.journal.recordBreakUsed(jobId, 1)
                        val opId = h.journal.recordCompletedOp(jobId, "b1", "break_block", EffectsState.CONFIRMED, 1, 1, "broke", currentTick)
                        h.executor.clearStep(null, false)
                        TickOutcome(StepExecutionStatus.SUCCEEDED, "broke", opId)
                    }
                    else -> TickOutcome(StepExecutionStatus.FAILED, "unexpected ${s.id()}")
                }
            }
        })

        for (t in 10L..14L) {
            h.tick(t)
        }

        val rec = HandoffRecord(
            label = "a:select_hotbar->break_block",
            writeTick = s1WriteTick,
            consumedTick = h.findStepConsumedTick(sub.jobId(), "s1"),
            earliestLegalNextTick = 11L,
            actualNextStartTick = startTicks["b1"] ?: -1L
        )
        println("[HandoffTiming] $rec extraGap=${rec.extraGap} b1WriteTick=$b1WriteTick")
        assertEquals(10L, rec.writeTick)
        assertEquals(11L, rec.consumedTick)
        assertEquals(11L, rec.actualNextStartTick, "Stale tick-10 SUCCEEDED must not block advance_next_step on tick 11")
        assertEquals(0L, rec.extraGap)
        assertEquals(11L, b1WriteTick)
        assertEquals(JobStatus.COMPLETED, h.control.queryJobOffThread(sub.jobId(), null)?.status())
        assertTrue(worldWritesPerTick.values.all { it <= 1 })
        assertTrue(allWritesPerTick.values.all { it <= 1 })
    }

    @Test
    fun `case a chained instant writes run strictly one per tick with zero dead ticks`() {
        val h = TestHarness(dir)
        val steps = parseSteps(
            """
            {"id":"s1","type":"select_hotbar","hotbar_slot":1},
            {"id":"b1","type":"break_block","pos":{"x":2,"y":64,"z":0}},
            {"id":"p1","type":"place_block","pos":{"x":2,"y":64,"z":0},"item_id":"minecraft:cobblestone"},
            {"id":"u1","type":"use_block","pos":{"x":3,"y":64,"z":0}}
            """.trimIndent()
        )
        val sub = h.control.submitPlan("w1", "req-chain", "4 instant ops", PlanBudgetDto(16, 100, 8, 2, 2), steps, true)
        assertTrue(sub.ok(), sub.message())

        val startTicks = mutableMapOf<String, Long>()
        val writesByTick = mutableMapOf<Long, MutableList<String>>()
        val facing = FacingArbitrator()

        h.rawStepDriver(object : ActionControl.StepDriver {
            override fun tick(jobId: String, planRev: Int, step: PlanStepDto?, currentTick: Long): TickOutcome {
                val s = step ?: return TickOutcome(StepExecutionStatus.IDLE, "")
                startTicks.putIfAbsent(s.id(), currentTick)
                if (s.type() != "select_hotbar") {
                    assertFalse(h.executor.shouldDeferWorldWrite(currentTick))
                    markWorldWrite(h.executor, currentTick)
                    facing.lockForTick(currentTick.toInt(), -90f, 0f, FacingOwner.AIM)
                }
                writesByTick.getOrPut(currentTick) { mutableListOf() }.add(s.id())
                val opId = h.journal.recordCompletedOp(jobId, s.id(), s.type(), EffectsState.CONFIRMED, 1, 1, "ok", currentTick)
                h.executor.clearStep(null, false)
                return TickOutcome(StepExecutionStatus.SUCCEEDED, "ok", opId)
            }
        })

        for (t in 10L..16L) {
            h.tick(t)
        }

        assertEquals(mapOf("s1" to 10L, "b1" to 11L, "p1" to 12L, "u1" to 13L), startTicks)
        assertTrue(writesByTick.values.all { it.size == 1 }, "Duplicate write in same tick: $writesByTick")
        assertEquals(JobStatus.COMPLETED, h.control.queryJobOffThread(sub.jobId(), null)?.status())
    }

    @Test
    fun `case b multi-tick write completion preserves write-tick lock and uses read-only lookahead without early side effects`() {
        val h = TestHarness(dir)
        val steps = parseSteps(
            """
            {"id":"b1","type":"break_block","pos":{"x":2,"y":64,"z":0}},
            {"id":"b2","type":"break_block","pos":{"x":5,"y":64,"z":0}}
            """.trimIndent()
        )
        val sub = h.control.submitPlan("w1", "req-b", "two breaks", PlanBudgetDto(16, 100, 4, 2, 0), steps, true)
        assertTrue(sub.ok(), sub.message())

        val facing = FacingArbitrator()
        val startTicks = mutableMapOf<String, Long>()
        val lookaheadCalls = mutableListOf<Pair<Long, String>>()
        var b1WriteTick: Long? = null
        var equipsDuringLookahead = 0
        var budgetChargesDuringLookahead = 0
        var clicksDuringLookahead = 0
        var hotbarSlot = 0
        var totalBreakCharges = 0
        var b1LockedYaw = Float.NaN

        h.rawStepDriver(object : ActionControl.StepDriver {
            override fun tick(jobId: String, planRev: Int, step: PlanStepDto?, currentTick: Long): TickOutcome {
                val s = step ?: return TickOutcome(StepExecutionStatus.IDLE, "")
                startTicks.putIfAbsent(s.id(), currentTick)
                return when (s.id()) {
                    "b1" -> when {
                        currentTick < 12L -> {
                            facing.step(currentTick.toInt(), -90f, 0f, -90f, 0f, FacingOwner.AIM,
                                FacingArbitrator.FACING_DAMPING, FacingArbitrator.MAX_YAW_STEP_DEG, FacingArbitrator.MAX_PITCH_STEP_DEG)
                            TickOutcome(StepExecutionStatus.IN_PROGRESS, "breaking")
                        }
                        else -> {
                            val stepPose = facing.step(currentTick.toInt(), -90f, 0f, -90f, 0f, FacingOwner.AIM,
                                FacingArbitrator.FACING_DAMPING, FacingArbitrator.MAX_YAW_STEP_DEG, FacingArbitrator.MAX_PITCH_STEP_DEG)
                            facing.lockForTick(currentTick.toInt(), stepPose.yaw(), stepPose.pitch(), FacingOwner.AIM)
                            b1LockedYaw = stepPose.yaw()
                            markWorldWrite(h.executor, currentTick)
                            b1WriteTick = currentTick
                            totalBreakCharges++
                            h.journal.recordBreakUsed(jobId, 1)
                            val opId = h.journal.recordCompletedOp(jobId, "b1", "break_block", EffectsState.CONFIRMED, 1, 1, "broke b1", currentTick)
                            h.executor.clearStep(null, false)
                            TickOutcome(StepExecutionStatus.SUCCEEDED, "broke b1", opId)
                        }
                    }
                    "b2" -> {
                        assertFalse(h.executor.shouldDeferWorldWrite(currentTick), "b2 must not violate same-tick write cap")
                        // If b2 attempted to overwrite tick 12's locked facing, FacingArbitrator must refuse.
                        val probe = facing.step(12, -90f, 0f, 90f, 0f, FacingOwner.AIM,
                            FacingArbitrator.FACING_DAMPING, FacingArbitrator.MAX_YAW_STEP_DEG, FacingArbitrator.MAX_PITCH_STEP_DEG)
                        assertFalse(probe.applied(), "Locked write-tick facing must reject same-tick overwrite")
                        assertEquals(b1LockedYaw, probe.yaw())
                        markWorldWrite(h.executor, currentTick)
                        totalBreakCharges++
                        h.journal.recordBreakUsed(jobId, 1)
                        val opId = h.journal.recordCompletedOp(jobId, "b2", "break_block", EffectsState.CONFIRMED, 1, 1, "broke b2", currentTick)
                        h.executor.clearStep(null, false)
                        TickOutcome(StepExecutionStatus.SUCCEEDED, "broke b2", opId)
                    }
                    else -> TickOutcome(StepExecutionStatus.FAILED, "unexpected")
                }
            }

            override fun onLookahead(jobId: String, planRev: Int, nextStep: PlanStepDto?, currentTick: Long) {
                if (nextStep == null) return
                lookaheadCalls += currentTick to nextStep.id()
                // Read-only lookahead only caches hint; must not equip, charge budget, click, or change facing.
                val preSlot = hotbarSlot
                val preBudget = h.journal.getBreakBudgetUsed(jobId)
                val preWorldDefer = h.executor.shouldDeferWorldWrite(currentTick)
                h.executor.setPreparedNextStepForTest(makeHint(jobId, planRev, nextStep.id(), nextStep.type(), nextStep.targetPos()!!))
                if (hotbarSlot != preSlot) equipsDuringLookahead++
                if (h.journal.getBreakBudgetUsed(jobId) != preBudget) budgetChargesDuringLookahead++
                if (h.executor.shouldDeferWorldWrite(currentTick) != preWorldDefer) clicksDuringLookahead++
            }
        })

        for (t in 10L..15L) {
            h.tick(t)
        }

        val rec = HandoffRecord(
            label = "b:multi_tick_break->break_block",
            writeTick = b1WriteTick,
            consumedTick = h.findStepConsumedTick(sub.jobId(), "b1"),
            earliestLegalNextTick = 13L,
            actualNextStartTick = startTicks["b2"] ?: -1L
        )
        println("[HandoffTiming] $rec extraGap=${rec.extraGap} lookaheadCalls=$lookaheadCalls")
        assertEquals(12L, rec.writeTick)
        assertEquals(12L, rec.consumedTick)
        assertEquals(13L, rec.actualNextStartTick)
        assertEquals(0L, rec.extraGap)
        assertEquals(listOf(11L to "b2"), lookaheadCalls)
        assertEquals(0, equipsDuringLookahead)
        assertEquals(0, budgetChargesDuringLookahead)
        assertEquals(0, clicksDuringLookahead)
        assertEquals(2, totalBreakCharges)
        assertEquals(2, h.journal.getBreakBudgetUsed(sub.jobId()))
        // Guard path: real prepareNextStepLookahead with null companion/level cleanly clears stale hints without side effects.
        h.executor.setPreparedNextStepForTest(makeHint(sub.jobId(), 1, "b2"))
        h.executor.prepareNextStepLookahead(null, null, sub.jobId(), 1, steps[1])
        assertNull(h.executor.preparedNextStep)
    }

    @Test
    fun `case b non-write multi-tick move_to chains into next action on the exact completion tick`() {
        val h = TestHarness(dir)
        val steps = parseSteps(
            """
            {"id":"m1","type":"move_to","pos":{"x":2,"y":64,"z":0}},
            {"id":"b1","type":"break_block","pos":{"x":3,"y":64,"z":0}}
            """.trimIndent()
        )
        val sub = h.control.submitPlan("w1", "req-b-move", "move then break", PlanBudgetDto(16, 100, 4, 2, 0), steps, true)
        assertTrue(sub.ok(), sub.message())
        val startTicks = mutableMapOf<String, Long>()

        h.rawStepDriver(object : ActionControl.StepDriver {
            override fun tick(jobId: String, planRev: Int, step: PlanStepDto?, currentTick: Long): TickOutcome {
                val s = step ?: return TickOutcome(StepExecutionStatus.IDLE, "")
                startTicks.putIfAbsent(s.id(), currentTick)
                return when (s.id()) {
                    "m1" -> if (currentTick < 12L) {
                        TickOutcome(StepExecutionStatus.IN_PROGRESS, "moving")
                    } else {
                        h.executor.clearStep(null, false)
                        TickOutcome(StepExecutionStatus.SUCCEEDED, "arrived")
                    }
                    "b1" -> {
                        markWorldWrite(h.executor, currentTick)
                        val opId = h.journal.recordCompletedOp(jobId, "b1", "break_block", EffectsState.CONFIRMED, 1, 1, "broke", currentTick)
                        h.executor.clearStep(null, false)
                        TickOutcome(StepExecutionStatus.SUCCEEDED, "broke", opId)
                    }
                    else -> TickOutcome(StepExecutionStatus.FAILED, "unexpected")
                }
            }
        })

        for (t in 10L..14L) h.tick(t)

        assertEquals(12L, h.findStepConsumedTick(sub.jobId(), "m1"))
        assertEquals(12L, startTicks["b1"], "Non-write completion on tick 12 must hand off on tick 12")
        assertEquals(JobStatus.COMPLETED, h.control.queryJobOffThread(sub.jobId(), null)?.status())
    }

    @Test
    fun `case c reverse-direction turn begins on earliest legal tick with bounded yaw step and preserves write-tick facing`() {
        val h = TestHarness(dir)
        val steps = parseSteps(
            """
            {"id":"b1","type":"break_block","pos":{"x":2,"y":64,"z":0}},
            {"id":"l1","type":"look_at","pos":{"x":-2,"y":64,"z":0}}
            """.trimIndent()
        )
        val sub = h.control.submitPlan("w1", "req-c", "instant break then 180 turn", PlanBudgetDto(16, 100, 4, 1, 0), steps, true)
        assertTrue(sub.ok(), sub.message())

        val facing = FacingArbitrator()
        var yaw = -90f // facing +X (east)
        var b1WriteTick: Long? = null
        var turnStartTick: Long? = null
        val yawTrace = mutableListOf<Pair<Long, Float>>()

        h.rawStepDriver(object : ActionControl.StepDriver {
            override fun tick(jobId: String, planRev: Int, step: PlanStepDto?, currentTick: Long): TickOutcome {
                val s = step ?: return TickOutcome(StepExecutionStatus.IDLE, "")
                return when (s.id()) {
                    "b1" -> {
                        facing.lockForTick(currentTick.toInt(), yaw, 0f, FacingOwner.AIM)
                        markWorldWrite(h.executor, currentTick)
                        b1WriteTick = currentTick
                        val opId = h.journal.recordCompletedOp(jobId, "b1", "break_block", EffectsState.CONFIRMED, 1, 1, "broke east", currentTick)
                        h.executor.clearStep(null, false)
                        TickOutcome(StepExecutionStatus.SUCCEEDED, "broke east", opId)
                    }
                    "l1" -> {
                        if (turnStartTick == null) {
                            turnStartTick = currentTick
                            // Attempting to turn on the write tick itself must be blocked by FacingArbitrator.
                            val sameTickTry = facing.step(
                                b1WriteTick!!.toInt(), yaw, 0f, 90f, 0f, FacingOwner.AIM,
                                FacingArbitrator.FACING_DAMPING, FacingArbitrator.MAX_YAW_STEP_DEG, FacingArbitrator.MAX_PITCH_STEP_DEG
                            )
                            assertFalse(sameTickTry.applied())
                        }
                        val prevYaw = yaw
                        val res = facing.step(
                            currentTick.toInt(), yaw, 0f, 90f, 0f, FacingOwner.AIM,
                            FacingArbitrator.FACING_DAMPING, FacingArbitrator.MAX_YAW_STEP_DEG, FacingArbitrator.MAX_PITCH_STEP_DEG
                        )
                        assertTrue(res.applied())
                        val delta = abs(FacingArbitrator.wrapDegrees(res.yaw() - prevYaw))
                        assertTrue(delta <= FacingArbitrator.MAX_YAW_STEP_DEG + 1e-4f, "Exceeded max yaw step: $delta")
                        yaw = res.yaw()
                        yawTrace += currentTick to yaw
                        if (res.withinSnap()) {
                            h.executor.clearStep(null, false)
                            TickOutcome(StepExecutionStatus.SUCCEEDED, "turned west")
                        } else {
                            TickOutcome(StepExecutionStatus.IN_PROGRESS, "turning")
                        }
                    }
                    else -> TickOutcome(StepExecutionStatus.FAILED, "unexpected")
                }
            }
        })

        for (t in 10L..22L) h.tick(t)

        val rec = HandoffRecord(
            label = "c:instant_break->reverse_turn_180",
            writeTick = b1WriteTick,
            consumedTick = h.findStepConsumedTick(sub.jobId(), "b1"),
            earliestLegalNextTick = 11L,
            actualNextStartTick = turnStartTick ?: -1L
        )
        println("[HandoffTiming] $rec extraGap=${rec.extraGap} yawTrace=$yawTrace")
        assertEquals(10L, rec.writeTick)
        assertEquals(11L, rec.consumedTick)
        assertEquals(11L, rec.actualNextStartTick, "Reverse turn must start on tick 11, not wait until tick 12")
        assertEquals(0L, rec.extraGap)
        assertTrue(yawTrace.size > 1, "180-degree reverse turn must span multiple damped ticks")
        assertEquals(JobStatus.COMPLETED, h.control.queryJobOffThread(sub.jobId(), null)?.status())
    }

    @Test
    fun `invalidation on stop, plan_modify, preemption, and target change discards stale hints while preserving confirmed progress`() {
        // 1. Stop invalidation after confirmed step 1
        run {
            val h = TestHarness(dir.resolve("stop"))
            val steps = parseSteps(
                """
                {"id":"s1","type":"select_hotbar","hotbar_slot":3},
                {"id":"b1","type":"break_block","pos":{"x":2,"y":64,"z":0}}
                """.trimIndent()
            )
            val sub = h.control.submitPlan("w1", "req-stop", "stop test", PlanBudgetDto(16, 100, 4, 1, 0), steps, true)
            h.rawStepDriver(object : ActionControl.StepDriver {
                override fun tick(jobId: String, planRev: Int, step: PlanStepDto?, currentTick: Long): TickOutcome {
                    h.executor.setPreparedNextStepForTest(makeHint(jobId, planRev, "b1"))
                    h.journal.recordCompletedOp(jobId, "s1", "select_hotbar", EffectsState.CONFIRMED, 1, 1, "ok", currentTick)
                    h.executor.clearStep(null, false)
                    return TickOutcome(StepExecutionStatus.SUCCEEDED, "ok")
                }
            })
            h.tick(10L)
            assertNotNull(h.executor.preparedNextStep)
            val stopOut = h.control.triggerStopByOwner(h.ownerUuid, "halt", 10L, null)
            assertNotNull(stopOut)
            assertNull(h.executor.preparedNextStep)
            assertEquals(1, h.journal.buildJobReceipt(sub.jobId()).operations().size)
            assertEquals(JobStatus.STOPPED, h.control.queryJobOffThread(sub.jobId(), null)?.status())
            h.tick(11L)
            assertNull(h.executor.preparedNextStep)
        }

        // 2. plan_modify after instant step 1 succeeded on tick 10 discards old hint and runs new tail on tick 11
        run {
            val h = TestHarness(dir.resolve("modify"))
            val steps = parseSteps(
                """
                {"id":"s1","type":"select_hotbar","hotbar_slot":1},
                {"id":"old","type":"break_block","pos":{"x":2,"y":64,"z":0}}
                """.trimIndent()
            )
            val sub = h.control.submitPlan("w1", "req-mod", "modify test", PlanBudgetDto(16, 100, 4, 2, 0), steps, true)
            val ran = mutableListOf<Pair<Long, String>>()
            h.rawStepDriver(object : ActionControl.StepDriver {
                override fun tick(jobId: String, planRev: Int, step: PlanStepDto?, currentTick: Long): TickOutcome {
                    val s = step!!
                    ran += currentTick to s.id()
                    if (s.id() == "s1") {
                        h.executor.setPreparedNextStepForTest(makeHint(jobId, planRev, "old"))
                    }
                    h.journal.recordCompletedOp(jobId, s.id(), s.type(), EffectsState.CONFIRMED, 1, 1, "ok", currentTick)
                    h.executor.clearStep(null, false)
                    return TickOutcome(StepExecutionStatus.SUCCEEDED, "ok")
                }
            })
            h.tick(10L)
            assertNotNull(h.executor.preparedNextStep)
            val mod = h.control.modifyPlan(
                sub.jobId(), 1, parseSteps("""{"id":"new","type":"look_at","pos":{"x":-2,"y":64,"z":0}}""")
            )
            assertTrue(mod.ok(), mod.message())
            assertNull(h.executor.preparedNextStep)
            h.tick(11L)
            assertEquals(listOf(10L to "s1", 11L to "new"), ran)
            assertEquals(JobStatus.COMPLETED, h.control.queryJobOffThread(sub.jobId(), null)?.status())
        }

        // 3. Preemption deferred on unconsumed SUCCEEDED from tick 10 preserves step 1 completion and yields on tick 11
        run {
            val h = TestHarness(dir.resolve("preempt"))
            val steps1 = parseSteps(
                """
                {"id":"s1","type":"select_hotbar","hotbar_slot":2},
                {"id":"b1","type":"break_block","pos":{"x":2,"y":64,"z":0}}
                """.trimIndent()
            )
            val sub1 = h.control.submitPlan("w1", "req-j1", "job1", PlanBudgetDto(16, 100, 4, 2, 0), steps1, true)
            val ran = mutableListOf<Triple<Long, String, String>>()
            h.rawStepDriver(object : ActionControl.StepDriver {
                override fun tick(jobId: String, planRev: Int, step: PlanStepDto?, currentTick: Long): TickOutcome {
                    val s = step!!
                    ran += Triple(currentTick, jobId, s.id())
                    if (s.id() == "s1") {
                        h.executor.setPreparedNextStepForTest(makeHint(jobId, planRev, "b1"))
                    }
                    h.journal.recordCompletedOp(jobId, s.id(), s.type(), EffectsState.CONFIRMED, 1, 1, "ok", currentTick)
                    h.executor.clearStep(null, false)
                    return TickOutcome(StepExecutionStatus.SUCCEEDED, "ok")
                }
            })
            h.tick(10L)
            assertNotNull(h.executor.preparedNextStep)

            val steps2 = parseSteps("""{"id":"u1","type":"look_at","pos":{"x":0,"y":65,"z":3}}""")
            val sub2 = h.control.submitPlan("w1", "req-j2", "urgent", PlanBudgetDto(16, 100, 4, 0, 0), steps2, true, "preempt")
            assertTrue(sub2.ok())
            assertEquals("deferred_preempt", sub2.queuedReason())
            assertEquals(sub1.jobId(), h.control.activeJobId)

            h.tick(11L)
            assertEquals(1, h.jobStateCompletedSteps(sub1.jobId()), "Confirmed step s1 must be preserved on yield")
            assertEquals(sub2.jobId(), h.control.activeJobId)
            assertNull(h.executor.preparedNextStep)

            h.tick(12L)
            assertEquals(JobStatus.COMPLETED, h.control.queryJobOffThread(sub2.jobId(), null)?.status())
            // job1 resumes cleanly without losing s1 progress (b1 runs on tick 13, settles on tick 14)
            h.tick(13L)
            h.tick(14L)
            assertEquals(JobStatus.COMPLETED, h.control.queryJobOffThread(sub1.jobId(), null)?.status())
            assertFalse(ran.any { it.second == sub1.jobId() && it.third == "s1" && it.first > 10L }, "s1 must not replay")
        }

        // 4. Target change invalidates hint and increments wasted_path_expansions
        run {
            val h = TestHarness(dir.resolve("target"))
            val origHint = makeHint("j-t", 1, "b1", targetPos = BlockPosDto(2, 64, 0), withWaypoints = true)
            h.executor.setPreparedNextStepForTest(origHint)
            val changedTarget = parseSteps("""{"id":"b1","type":"break_block","pos":{"x":4,"y":64,"z":0}}""").single()
            h.executor.startStep("j-t", 1, changedTarget, null, null, 10L)
            assertNull(h.executor.preparedNextStep)
            val metrics = h.executor.lookaheadMetricsSnapshot
            assertEquals(1L, metrics["invalidations"])
            assertEquals(1L, metrics["wasted_path_expansions"])
        }
    }

    @Test
    fun `main-thread tick P95 and stop latency remain bounded under repeated handoffs`() {
        val h = TestHarness(dir)
        h.rawStepDriver(object : ActionControl.StepDriver {
            override fun tick(jobId: String, planRev: Int, step: PlanStepDto?, currentTick: Long): TickOutcome {
                val s = step ?: return TickOutcome(StepExecutionStatus.IDLE, "")
                if (s.type() != "select_hotbar") markWorldWrite(h.executor, currentTick)
                h.executor.clearStep(null, false)
                return TickOutcome(StepExecutionStatus.SUCCEEDED, "ok")
            }
        })

        val samplesUs = LongArray(300)
        var t = 10L
        // Warm up JVM
        repeat(10) { idx ->
            val steps = parseSteps("""{"id":"s$idx","type":"select_hotbar","hotbar_slot":0},{"id":"b$idx","type":"break_block","pos":{"x":2,"y":64,"z":0}}""")
            h.control.submitPlan("w1", "warm-$idx", "warm", PlanBudgetDto(16, 100, 4, 2, 0), steps, true)
            repeat(3) { h.tick(t++) }
        }
        var sampleIdx = 0
        repeat(100) { idx ->
            val steps = parseSteps("""{"id":"s$idx","type":"select_hotbar","hotbar_slot":0},{"id":"b$idx","type":"break_block","pos":{"x":2,"y":64,"z":0}}""")
            val sub = h.control.submitPlan("w1", "bench-$idx", "bench", PlanBudgetDto(16, 100, 4, 2, 0), steps, true)
            assertTrue(sub.ok())
            repeat(3) {
                val startNs = System.nanoTime()
                h.tick(t++)
                samplesUs[sampleIdx++] = (System.nanoTime() - startNs) / 1_000L
            }
            assertEquals(JobStatus.COMPLETED, h.control.queryJobOffThread(sub.jobId(), null)?.status())
        }
        samplesUs.sort()
        val medianUs = samplesUs[samplesUs.size / 2]
        val p95Us = samplesUs[(samplesUs.size * 95) / 100]

        val stopSteps = parseSteps("""{"id":"s1","type":"select_hotbar","hotbar_slot":0},{"id":"b1","type":"break_block","pos":{"x":2,"y":64,"z":0}}""")
        h.control.submitPlan("w1", "bench-stop", "stop", PlanBudgetDto(16, 100, 4, 2, 0), stopSteps, true)
        h.tick(t++)
        val stopOutcome = h.control.triggerStopByOwner(h.ownerUuid, "bench stop", t, null)!!
        println("[HandoffTiming] tickMedianUs=$medianUs tickP95Us=$p95Us stopLatencyMs=${stopOutcome.stopLatencyMs()}")
        assertTrue(p95Us < 10_000L, "Unexpectedly high main-thread P95 tick time: ${p95Us}us")
        assertTrue(stopOutcome.stopLatencyMs() < 10.0, "Unexpectedly high stop latency: ${stopOutcome.stopLatencyMs()}ms")
    }
}
