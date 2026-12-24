package io.github.zhangshaozaici.geminiovo.interaction

import io.github.zhangshaozaici.geminiovo.action.ActionExecutor
import io.github.zhangshaozaici.geminiovo.action.ActionRegistry
import io.github.zhangshaozaici.geminiovo.action.TraversalActions
import io.github.zhangshaozaici.geminiovo.action.WorldActionHandler
import io.github.zhangshaozaici.geminiovo.evidence.OperationJournal
import io.github.zhangshaozaici.geminiovo.interaction.WorldInteractions.ActionResult
import io.github.zhangshaozaici.geminiovo.interaction.WorldInteractions.BreakSession
import io.github.zhangshaozaici.geminiovo.interaction.WorldInteractions.BreakTickResult
import io.github.zhangshaozaici.geminiovo.interaction.WorldInteractions.EffectOutcome
import io.github.zhangshaozaici.geminiovo.interaction.WorldInteractions.Status
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.EffectsState
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.JobReceiptView
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.JobStatus
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PauseReason
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanBudgetDto
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanStepDto
import io.github.zhangshaozaici.geminiovo.navigation.PathFollower
import io.github.zhangshaozaici.geminiovo.planning.PlanDecision
import io.github.zhangshaozaici.geminiovo.planning.PlanEngine
import io.github.zhangshaozaici.geminiovo.planning.PlanState
import io.github.zhangshaozaici.geminiovo.planning.PlanTickInput
import io.github.zhangshaozaici.geminiovo.planning.StepExecutionStatus
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy
import net.minecraft.core.Direction
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class UnifiedEffectsAndPartialTest {

    private fun step(
        id: String,
        type: String,
        pos: BlockPosDto? = BlockPosDto(2, 64, 0),
        itemId: String? = null,
        onFail: String? = null,
        fromStepRef: String? = null,
        radius: Int? = null,
        blockIds: List<String> = emptyList(),
        maxBlocks: Int? = null,
        text: String? = null
    ): PlanStepDto = PlanStepDto(
        id, type, pos, null, null, null, itemId, null,
        null, null, null, text, null, null,
        emptyList(), emptyList(), emptyList(), null, emptyMap(),
        null, null, null, null, null, null,
        null, null, null, null, null, null,
        null, null, null, null, null,
        null, fromStepRef, null,
        null, null,
        radius, blockIds, null, maxBlocks, null, null, null, onFail, null
    )

    private fun tickInput(
        tick: Long,
        status: StepExecutionStatus = StepExecutionStatus.IDLE,
        detail: String = "",
        stopped: Boolean = false,
        inHazard: Boolean = false,
        remBreak: Int = 2,
        remPlace: Int = 2,
        recentOutputs: Map<String, Map<String, String>> = emptyMap()
    ) = PlanTickInput(
        worldId = "world-1",
        currentTick = tick,
        stopped = stopped,
        companionAlive = true,
        companionPresent = true,
        companionPos = BlockPosDto(0, 64, 0),
        ownerPresent = true,
        ownerPos = BlockPosDto(0, 64, 2),
        openContainerPos = null,
        stepExecStatus = status,
        stepExecDetail = detail,
        latestReceipt = JobReceiptView.empty(),
        companionInventoryCounts = emptyMap(),
        containerAccessAllowed = true,
        remainingBreakBudget = remBreak,
        remainingPlaceBudget = remPlace,
        activeJobId = "job-1",
        companionInHazard = inHazard,
        recentStepOutputs = recentOutputs
    )

    @Test
    fun `classifyActionEffect and classifyDelayedEffect cover all interaction outcomes consistently`() {
        val confirmed = WorldInteractions.classifyActionEffect(Status.COMPLETED_ACTION)
        assertEquals(EffectOutcome.CONFIRMED_CHANGE, confirmed.outcome())
        assertEquals(EffectsState.CONFIRMED, confirmed.effectsState())
        assertEquals(1, confirmed.confirmedCount())
        assertTrue(confirmed.worldWriteIssued())
        assertFalse(confirmed.retrySafe())
        assertTrue(confirmed.shouldKeepBudgetOccupied())

        val accepted = WorldInteractions.classifyActionEffect(Status.OK)
        assertEquals(EffectOutcome.ACCEPTED_ONLY, accepted.outcome())
        assertEquals(EffectsState.NONE, accepted.effectsState())
        assertEquals(0, accepted.confirmedCount())
        assertTrue(accepted.worldWriteIssued())
        assertFalse(accepted.retrySafe())
        assertFalse(accepted.shouldKeepBudgetOccupied())

        val failed = WorldInteractions.classifyActionEffect(Status.FAILED)
        assertEquals(EffectOutcome.NO_CHANGE, failed.outcome())
        assertEquals(EffectsState.NONE, failed.effectsState())
        assertEquals(0, failed.confirmedCount())
        assertFalse(failed.worldWriteIssued())
        assertFalse(failed.shouldKeepBudgetOccupied())

        val unknown = WorldInteractions.classifyActionEffect(Status.UNKNOWN_EFFECT)
        assertEquals(EffectOutcome.UNKNOWN_EFFECT, unknown.outcome())
        assertEquals(EffectsState.UNKNOWN, unknown.effectsState())
        assertEquals(0, unknown.confirmedCount())
        assertTrue(unknown.worldWriteIssued())
        assertFalse(unknown.retrySafe())
        assertTrue(unknown.shouldKeepBudgetOccupied())

        val activeBreak = BreakSession(BlockPosDto(1, 64, 0), Direction.WEST, "minecraft:stone", 1)
        val inProgStarted = WorldInteractions.classifyActionEffect(BreakTickResult(Status.IN_PROGRESS, "breaking", activeBreak))
        assertEquals(EffectOutcome.DELAYED_IN_PROGRESS, inProgStarted.outcome())
        assertEquals(EffectsState.NONE, inProgStarted.effectsState())
        assertTrue(inProgStarted.worldWriteIssued())
        assertTrue(inProgStarted.shouldKeepBudgetOccupied())
        assertFalse(inProgStarted.retrySafe())

        val inProgAiming = WorldInteractions.classifyActionEffect(BreakTickResult(Status.IN_PROGRESS, "aiming", null))
        assertEquals(EffectOutcome.NOT_ISSUED, inProgAiming.outcome())
        assertFalse(inProgAiming.worldWriteIssued())
        assertFalse(inProgAiming.shouldKeepBudgetOccupied())

        for (notIssuedStatus in listOf(Status.PROTECTION_DENIED, Status.BUDGET_EXHAUSTED, Status.ABORTED)) {
            val res = WorldInteractions.classifyActionEffect(notIssuedStatus)
            assertEquals(EffectOutcome.NOT_ISSUED, res.outcome())
            assertEquals(EffectsState.NONE, res.effectsState())
            assertEquals(0, res.confirmedCount())
            assertFalse(res.worldWriteIssued())
            assertFalse(res.shouldKeepBudgetOccupied())
        }

        // Delayed resolution states
        assertEquals(EffectOutcome.CONFIRMED_CHANGE, WorldInteractions.classifyDelayedEffect(true, false, true).outcome())
        assertEquals(EffectOutcome.DELAYED_IN_PROGRESS, WorldInteractions.classifyDelayedEffect(false, false, true).outcome())
        assertEquals(EffectOutcome.NO_CHANGE, WorldInteractions.classifyDelayedEffect(false, true, true).outcome())
        assertEquals(EffectOutcome.UNKNOWN_EFFECT, WorldInteractions.classifyDelayedEffect(false, false, false).outcome())
        assertEquals(EffectOutcome.UNKNOWN_EFFECT, WorldInteractions.classifyDelayedEffect(true, true, false).outcome())
    }

    @Test
    fun `traversal DOOR CLEAR SCAFFOLD classify accepted-only as NONE and block unknown-effect resends`() {
        val journal = OperationJournal()
        val exec = ActionExecutor(AccessPolicy(), journal)
        val traversal = TraversalActions(exec, false)
        val doorStep = step("d1", "move_to", pos = BlockPosDto(3, 64, 0))
        exec.startStep("job-t", doorStep, 10L)

        // DOOR accepted-only must NOT record CONFIRMED
        val doorAccepted = ActionResult(Status.OK, "accepted without visible change", "minecraft:oak_door", null)
        val doorPos = BlockPosDto(1, 64, 0)
        traversal.recordTraversalOutcome(PathFollower.Change.DOOR, doorPos, doorAccepted, 10L)
        var receipt = journal.buildJobReceipt("job-t")
        assertEquals(1, receipt.operations().size)
        assertEquals(EffectsState.NONE, receipt.operations()[0].effects())
        assertEquals(0, receipt.operations()[0].takenCount())
        assertEquals(EffectsState.NONE, receipt.effects())

        // SCAFFOLD accepted-only must NOT record CONFIRMED or charge place budget
        val scaffoldPos = BlockPosDto(2, 63, 0)
        traversal.recordTraversalOutcome(
            PathFollower.Change.SCAFFOLD, scaffoldPos,
            ActionResult(Status.OK, "accepted without visible change", "minecraft:air", "minecraft:cobblestone"), 11L
        )
        receipt = journal.buildJobReceipt("job-t")
        assertEquals(EffectsState.NONE, receipt.operations().last().effects())
        assertEquals(0, journal.getPlaceBudgetUsed("job-t"))

        // SCAFFOLD confirmed change records CONFIRMED
        traversal.recordTraversalOutcome(
            PathFollower.Change.SCAFFOLD, BlockPosDto(3, 63, 0),
            ActionResult(Status.COMPLETED_ACTION, "placed", "minecraft:air", "minecraft:cobblestone", true), 12L
        )
        receipt = journal.buildJobReceipt("job-t")
        assertEquals(EffectsState.CONFIRMED, receipt.operations().last().effects())

        // CLEAR unknown effect records UNKNOWN, occupies 1 break budget, and caches no-resend guard
        val clearPos = BlockPosDto(4, 64, 0)
        val unknownRes = ActionResult(Status.UNKNOWN_EFFECT, "chunk unloaded after STOP_DESTROY_BLOCK", "minecraft:stone", null)
        traversal.recordTraversalOutcome(PathFollower.Change.CLEAR, clearPos, unknownRes, 13L)
        assertNotNull(traversal.getCachedUnknownResult(PathFollower.Change.CLEAR, clearPos))
        // Repeated lookup returns same UNKNOWN_EFFECT without double-recording or double-charging
        val opsBefore = journal.buildJobReceipt("job-t").operations().size
        val cached = traversal.getCachedUnknownResult(PathFollower.Change.CLEAR, clearPos)
        assertEquals(Status.UNKNOWN_EFFECT, cached!!.status())
        receipt = journal.buildJobReceipt("job-t")
        assertEquals(opsBefore, receipt.operations().size)
        assertEquals(1, journal.getBreakBudgetUsed("job-t"))
        assertTrue(receipt.operations().any { it.kind() == "path_clear" && it.effects() == EffectsState.UNKNOWN })

        // New step clears unknown cache
        exec.startStep("job-t", step("d2", "move_to", pos = BlockPosDto(5, 64, 0)), 20L)
        assertNull(traversal.getCachedUnknownResult(PathFollower.Change.CLEAR, clearPos))
    }

    @Test
    fun `WorldActionHandler settles accepted-only and unknown-effect consistently without phantom confirmation`() {
        val journal = OperationJournal()
        val exec = ActionExecutor(AccessPolicy(), journal)

        // use_block accepted-only -> SUCCEEDED step with EffectsState.NONE (never CONFIRMED)
        exec.startStep("job-w", step("u_acc", "use_block"), 1L)
        val useAcc = WorldActionHandler.settleUseBlockResult(
            exec, null, ActionResult(Status.OK, "accepted", "minecraft:bell", null), 1L
        )
        assertEquals(StepExecutionStatus.SUCCEEDED, useAcc.status())
        assertEquals(EffectsState.NONE, journal.buildJobReceipt("job-w").operations().last().effects())

        // use_block confirmed -> SUCCEEDED with EffectsState.CONFIRMED
        exec.startStep("job-w", step("u_conf", "use_block"), 2L)
        val useConf = WorldActionHandler.settleUseBlockResult(
            exec, null, ActionResult(Status.COMPLETED_ACTION, "opened", "minecraft:oak_door", null), 2L
        )
        assertEquals(StepExecutionStatus.SUCCEEDED, useConf.status())
        assertEquals(EffectsState.CONFIRMED, journal.buildJobReceipt("job-w").operations().last().effects())

        // use_block unknown_effect -> FAILED with EffectsState.UNKNOWN (never SUCCEEDED/CONFIRMED)
        exec.startStep("job-w", step("u_unk", "use_block"), 3L)
        val useUnk = WorldActionHandler.settleUseBlockResult(
            exec, null, ActionResult(Status.UNKNOWN_EFFECT, "chunk unloaded after use", "minecraft:lever", null), 3L
        )
        assertEquals(StepExecutionStatus.FAILED, useUnk.status())
        assertEquals(EffectsState.UNKNOWN, journal.buildJobReceipt("job-w").operations().last().effects())

        // place_block accepted-only -> FAILED with EffectsState.NONE and 0 placeBudgetUsed
        exec.startStep("job-w", step("p_acc", "place_block"), 4L)
        val placeAcc = WorldActionHandler.settlePlaceResult(
            exec, null, ActionResult(Status.OK, "accepted without block change", "minecraft:air", "minecraft:stone"), 4L
        )
        assertEquals(StepExecutionStatus.FAILED, placeAcc.status())
        assertEquals(EffectsState.NONE, journal.buildJobReceipt("job-w").operations().last().effects())
        assertEquals(0, journal.getPlaceBudgetUsed("job-w"))

        // place_block unknown_effect -> FAILED with EffectsState.UNKNOWN and 1 placeBudgetUsed (occupied)
        exec.startStep("job-w", step("p_unk", "place_block"), 5L)
        val placeUnk = WorldActionHandler.settlePlaceResult(
            exec, null, ActionResult(Status.UNKNOWN_EFFECT, "hand consumed without target change", "minecraft:air", "minecraft:stone"), 5L
        )
        assertEquals(StepExecutionStatus.FAILED, placeUnk.status())
        assertEquals(EffectsState.UNKNOWN, journal.buildJobReceipt("job-w").operations().last().effects())
        assertEquals(1, journal.getPlaceBudgetUsed("job-w"))

        // break_block accepted-only -> FAILED with EffectsState.NONE and 0 breakBudgetUsed
        exec.startStep("job-w", step("b_acc", "break_block"), 6L)
        val breakAcc = WorldActionHandler.settleBreakResult(
            exec, null, BreakTickResult(Status.OK, "accepted without block change", null), 6L
        )
        assertEquals(StepExecutionStatus.FAILED, breakAcc.status())
        assertEquals(EffectsState.NONE, journal.buildJobReceipt("job-w").operations().last().effects())
        assertEquals(0, journal.getBreakBudgetUsed("job-w"))

        // break_block unknown_effect -> FAILED with EffectsState.UNKNOWN and 1 breakBudgetUsed (occupied)
        exec.startStep("job-w", step("b_unk", "break_block"), 7L)
        val breakUnk = WorldActionHandler.settleBreakResult(
            exec, null, BreakTickResult(Status.UNKNOWN_EFFECT, "chunk unloaded after STOP_DESTROY_BLOCK", null), 7L
        )
        assertEquals(StepExecutionStatus.FAILED, breakUnk.status())
        assertEquals(EffectsState.UNKNOWN, journal.buildJobReceipt("job-w").operations().last().effects())
        assertEquals(1, journal.getBreakBudgetUsed("job-w"))

        // harvest_blocks settlement preserves confirmed=1, unresolved=1, remaining=1, breakBudgetUsed=2, stopReason=unknown_effect
        val hvJournal = OperationJournal()
        val hvExec = ActionExecutor(AccessPolicy(), hvJournal)
        hvExec.startStep(
            "job-hv",
            step("hv1", "harvest_blocks", radius = 4, blockIds = listOf("minecraft:stone"), maxBlocks = 3),
            10L
        )
        val t1 = BlockPosDto(1, 64, 0)
        val t2 = BlockPosDto(2, 64, 0)
        val t3 = BlockPosDto(3, 64, 0)
        val hvSession = HarvestLoopPlanner.HarvestSession.create(
            BlockPosDto(0, 64, 0), 4, setOf("minecraft:stone"), "nearest", 3,
            listOf(
                HarvestLoopPlanner.ScannedTarget(t1, "minecraft:stone"),
                HarvestLoopPlanner.ScannedTarget(t2, "minecraft:stone"),
                HarvestLoopPlanner.ScannedTarget(t3, "minecraft:stone")
            )
        )
        assertTrue(hvSession.beginBreakAttempt(t1, "hv-op-1", 3))
        val hvDone1 = WorldActionHandler.settleHarvestBreakResult(
            hvExec, null, hvSession, BreakTickResult(Status.COMPLETED_ACTION, "broke t1", null), "hv-op-1", 10L
        )
        assertEquals(StepExecutionStatus.IN_PROGRESS, hvDone1.status())
        assertEquals(1, hvSession.summary().confirmed())
        assertEquals(1, hvJournal.getBreakBudgetUsed("job-hv"))

        assertTrue(hvSession.beginBreakAttempt(t2, "hv-op-2", 2))
        val hvUnk2 = WorldActionHandler.settleHarvestBreakResult(
            hvExec, null, hvSession, BreakTickResult(Status.UNKNOWN_EFFECT, "chunk unloaded", null), "hv-op-2", 11L
        )
        assertEquals(StepExecutionStatus.FAILED, hvUnk2.status())
        val hvSum = hvSession.summary()
        assertEquals(3, hvSum.matched())
        assertEquals(1, hvSum.confirmed())
        assertEquals(1, hvSum.unresolved())
        assertEquals(1, hvSum.remaining())
        assertEquals(2, hvSum.breakBudgetOccupied())
        assertEquals(HarvestLoopPlanner.STOP_UNKNOWN_EFFECT, hvSum.stopReason())
        assertEquals(2, hvJournal.getBreakBudgetUsed("job-hv"))
        assertEquals(EffectsState.UNKNOWN, hvJournal.buildJobReceipt("job-hv").operations().last().effects())
    }

    @Test
    fun `SKIPPABLE_ON_FAIL_ACTIONS matches metadata describeActions validation and runtime eligibility`() {
        val skippable = ActionRegistry.SKIPPABLE_ON_FAIL_ACTIONS
        assertEquals(setOf("break_block", "harvest_blocks"), skippable)

        for (type in ActionRegistry.allTypes()) {
            @Suppress("UNCHECKED_CAST")
            val entry = (ActionRegistry.describeActions(type)["actions"] as List<Map<String, Any?>>).single()
            @Suppress("UNCHECKED_CAST")
            val optParams = entry["optional_params"] as List<String>
            @Suppress("UNCHECKED_CAST")
            val defaults = entry["defaults"] as Map<String, Any?>
            val expected = type in skippable

            assertEquals(expected, entry["skippable_on_fail"], "describeActions skippable_on_fail mismatch for $type")
            assertEquals(expected, "on_fail" in optParams, "optional_params on_fail mismatch for $type")
            assertEquals(expected, "on_fail" in defaults, "defaults on_fail mismatch for $type")

            val testStep = when (type) {
                "harvest_blocks" -> step("t_$type", type, radius = 3, blockIds = listOf("minecraft:oak_log"), maxBlocks = 4, onFail = "skip")
                "break_block" -> step("t_$type", type, pos = BlockPosDto(1, 64, 0), onFail = "skip")
                "say" -> step("t_$type", type, text = "hi", onFail = "skip")
                else -> step("t_$type", type, onFail = "skip")
            }
            val err = ActionRegistry.validate(testStep)
            if (expected) {
                assertNull(err, "Expected on_fail=skip to be valid for $type, got: $err")
            } else {
                assertNotNull(err, "Expected on_fail=skip to be rejected for $type")
                assertTrue(err!!.contains("on_fail='skip'"), "Unexpected error for $type: $err")
            }
        }

        // Runtime PlanEngine must reject SKIPPABLE_TARGET_MISS on any action not in SKIPPABLE_ON_FAIL_ACTIONS
        val nonSkippable = step("p1", "place_block", pos = BlockPosDto(1, 64, 0), onFail = "skip")
        val init = PlanState.createInitial("job-1", "r1", "world-1", "g", PlanBudgetDto(8, 50, 2, 2, 2), listOf(nonSkippable))
        val dispatched = PlanEngine.tick(init, tickInput(1L))
        assertTrue(dispatched.decision is PlanDecision.IssueAction)
        val afterMiss = PlanEngine.tick(
            dispatched.state,
            tickInput(2L, status = StepExecutionStatus.SKIPPABLE_TARGET_MISS, detail = "missing")
        )
        assertEquals(JobStatus.FAILED, afterMiss.state.status)
        assertFalse("p1" in afterMiss.state.skippedSteps)
    }

    @Test
    fun `protection budget stop and hazard cannot be bypassed by on_fail skip and dependents pause cleanly`() {
        val skippable = step("b1", "break_block", pos = BlockPosDto(1, 64, 0), onFail = "skip")
        val dependent = step("l1", "look_at", fromStepRef = "b1.pos")
        val budget = PlanBudgetDto(16, 100, 2, 2, 0)
        val init = PlanState.createInitial("job-1", "r1", "world-1", "g", budget, listOf(skippable, dependent))
        val dispatched = PlanEngine.tick(init, tickInput(1L, remBreak = 2))

        // PROTECTION_DENIED -> BLOCKED
        val prot = PlanEngine.tick(dispatched.state, tickInput(2L, status = StepExecutionStatus.PROTECTION_DENIED, detail = "protected"))
        assertEquals(JobStatus.BLOCKED, prot.state.status)
        assertEquals(PauseReason.PROTECTION_DENIED, prot.state.pauseReason)
        assertTrue(prot.state.skippedSteps.isEmpty())

        // BUDGET_EXHAUSTED -> PAUSED
        val bud = PlanEngine.tick(dispatched.state, tickInput(2L, status = StepExecutionStatus.BUDGET_EXHAUSTED, detail = "no budget"))
        assertEquals(JobStatus.PAUSED, bud.state.status)
        assertEquals(PauseReason.BUDGET_EXHAUSTED, bud.state.pauseReason)
        assertTrue(bud.state.skippedSteps.isEmpty())

        // stopped -> STOPPED
        val stop = PlanEngine.tick(dispatched.state, tickInput(2L, status = StepExecutionStatus.SKIPPABLE_TARGET_MISS, stopped = true))
        assertEquals(JobStatus.STOPPED, stop.state.status)
        assertEquals(PauseReason.OWNER_STOPPED, stop.state.pauseReason)
        assertTrue(stop.state.skippedSteps.isEmpty())

        // hazard -> FAILED (not skipped)
        val haz = PlanEngine.tick(dispatched.state, tickInput(2L, status = StepExecutionStatus.SKIPPABLE_TARGET_MISS, inHazard = true))
        assertEquals(JobStatus.FAILED, haz.state.status)
        assertTrue(haz.state.skippedSteps.isEmpty())

        // Clean skip emits zero fake outputs and dependent from_step_ref pauses cleanly (even if caller supplies stale map)
        val staleOut = mapOf("b1" to mapOf("pos" to "1,64,0", "job_id" to "job-1", "world_id" to "world-1", "tick" to "1"))
        val skipped = PlanEngine.tickChained(
            dispatched.state,
            tickInput(2L, status = StepExecutionStatus.SKIPPABLE_TARGET_MISS, detail = "air", remBreak = 2, recentOutputs = staleOut)
        )
        assertTrue("b1" in skipped.state.skippedSteps)
        assertTrue("b1" in skipped.state.activeSkippedSteps)
        assertNull(skipped.state.stepOutputs["b1"])
        assertEquals(0, skipped.state.breakBudgetUsed)
        assertEquals(JobStatus.PAUSED, skipped.state.status)
        assertEquals("from_step_ref_skipped_l1", skipped.decision.ruleName)

        // Helper rejects clean skip when budget exhausted or after side effects/stop
        assertTrue(WorldActionHandler.canEmitCleanSkippableMiss(false, false, false))
        assertFalse(WorldActionHandler.canEmitCleanSkippableMiss(true, false, false))
        assertFalse(WorldActionHandler.canEmitCleanSkippableMiss(false, true, false))
        assertFalse(WorldActionHandler.canEmitCleanSkippableMiss(false, false, true))
        assertTrue(WorldActionHandler.canEmitCleanSkippableMiss(false, false, false, 1))
        assertFalse(WorldActionHandler.canEmitCleanSkippableMiss(false, false, false, 0))
    }
}
