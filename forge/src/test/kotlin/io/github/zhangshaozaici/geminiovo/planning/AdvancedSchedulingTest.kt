package io.github.zhangshaozaici.geminiovo.planning

import io.github.zhangshaozaici.geminiovo.model.BlockPosDto
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.JobReceiptView
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.JobStatus
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PauseReason
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanBudgetDto
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanStepDto
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test

class AdvancedSchedulingTest {

    private fun step(
        id: String,
        type: String,
        targetPos: BlockPosDto? = null,
        range: Double? = null,
        direction: String? = null,
        itemId: String? = null,
        count: Int? = null,
        maxWaitTicks: Int? = null,
        ticks: Int? = null,
        condition: String? = null,
        bodySteps: List<PlanStepDto> = emptyList(),
        maxIterations: Int? = null,
        dimensionId: String? = null,
        recipeId: String? = null,
        fuelItemId: String? = null,
        entityUuid: String? = null,
        entityType: String? = null,
        useTicks: Int? = null,
        allowInterleave: Boolean? = null,
        wakeOn: String? = null,
        fromStepRef: String? = null,
        memoryKey: String? = null,
        memorySource: String? = null,
        memorySummary: String? = null,
        reusableName: String? = null,
        proposalId: String? = null,
        detourBudgetTicks: Int? = null,
        allowClear: Boolean? = null,
        itemTag: String? = null
    ): PlanStepDto = PlanStepDto(
        id, type, targetPos, range, null, direction, itemId, count,
        null, maxWaitTicks, ticks, null, null, condition,
        emptyList(), emptyList(), bodySteps, maxIterations, emptyMap(),
        null, null, null, null, null, null,
        null, itemTag, null, null, null, dimensionId,
        recipeId, fuelItemId, entityUuid, entityType, useTicks, allowInterleave,
        wakeOn, fromStepRef, memoryKey, memorySource, memorySummary,
        reusableName, proposalId, detourBudgetTicks, allowClear
    )

    private fun tickInput(
        worldId: String = "w1",
        currentTick: Long = 10L,
        stopped: Boolean = false,
        companionPos: BlockPosDto? = BlockPosDto(0, 64, 0),
        ownerPresent: Boolean = true,
        ownerPos: BlockPosDto? = BlockPosDto(10, 64, 0),
        openContainerPos: BlockPosDto? = null,
        stepExecStatus: StepExecutionStatus = StepExecutionStatus.IDLE,
        stepExecDetail: String = "",
        latestReceipt: JobReceiptView = JobReceiptView.empty(),
        companionInventoryCounts: Map<String, Int> = emptyMap(),
        unreservedInventoryCounts: Map<String, Int> = companionInventoryCounts,
        companionItemTags: Map<String, Set<String>> = emptyMap(),
        containerAccessAllowed: Boolean = true,
        companionHealth: Float = 20f,
        companionFood: Int = 20,
        companionInHazard: Boolean = false,
        companionSleeping: Boolean = false,
        companionMounted: Boolean = false,
        lastEventTags: Set<String> = emptySet(),
        recentStepOutputs: Map<String, Map<String, String>> = emptyMap(),
        activeProposalId: String? = null,
        hasEligibleInterleaveJob: Boolean = false
    ): PlanTickInput = PlanTickInput(
        worldId = worldId,
        currentTick = currentTick,
        stopped = stopped,
        companionAlive = true,
        companionPresent = true,
        companionPos = companionPos,
        ownerPresent = ownerPresent,
        ownerPos = ownerPos,
        openContainerPos = openContainerPos,
        stepExecStatus = stepExecStatus,
        stepExecDetail = stepExecDetail,
        latestReceipt = latestReceipt,
        companionInventoryCounts = companionInventoryCounts,
        containerAccessAllowed = containerAccessAllowed,
        lastStepOpId = null,
        unreservedInventoryCounts = unreservedInventoryCounts,
        companionItemTags = companionItemTags,
        remainingBreakBudget = 0,
        remainingPlaceBudget = 0,
        confirmedDeliveredForJob = 0,
        activeJobId = null,
        companionHealth = companionHealth,
        companionFood = companionFood,
        companionInHazard = companionInHazard,
        companionSleeping = companionSleeping,
        companionMounted = companionMounted,
        lastEventTags = lastEventTags,
        recentStepOutputs = recentStepOutputs,
        activeProposalId = activeProposalId,
        hasEligibleInterleaveJob = hasEligibleInterleaveJob
    )

    @Test
    fun `wait wakes up on all supported wakeOn events and closes interleaveWindowOpen`() {
        val cases = listOf(
            Triple("inventory_changed:minecraft:iron_ingot", tickInput(currentTick = 12L, lastEventTags = setOf("inventory_changed:minecraft:iron_ingot")), null),
            Triple("inventory_changed:#minecraft:planks", tickInput(currentTick = 12L, lastEventTags = setOf("inventory_changed:minecraft:oak_planks"), companionItemTags = mapOf("minecraft:oak_planks" to setOf("minecraft:planks"))), null),
            Triple("menu_data_changed", tickInput(currentTick = 12L, lastEventTags = setOf("menu_data_changed")), null),
            Triple("furnace_output_ready", tickInput(currentTick = 12L, lastEventTags = setOf("furnace_output_ready")), null),
            Triple("owner_nearby", tickInput(currentTick = 12L, companionPos = BlockPosDto(0, 64, 0), ownerPos = BlockPosDto(3, 64, 0)), 5.0),
            Triple("condition:has_item:minecraft:iron_ingot:2", tickInput(currentTick = 12L, unreservedInventoryCounts = mapOf("minecraft:iron_ingot" to 2)), null)
        )

        for ((wakeOn, wakeInput, range) in cases) {
            val waitStep = step("w", "wait", range = range, ticks = 100, maxWaitTicks = 80, allowInterleave = true, wakeOn = wakeOn)
            val init = PlanState.createInitial("j-w", "r-w", "w1", "wait wake", PlanBudgetDto.defaults(), listOf(waitStep, step("next", "say")))
            val started = PlanEngine.tick(init, tickInput(currentTick = 10L))
            assertEquals(JobStatus.WAITING, started.state.status, "wakeOn=$wakeOn")
            assertTrue(started.state.interleaveWindowOpen, "interleaveWindowOpen must open for wakeOn=$wakeOn")

            val holding = PlanEngine.tick(started.state, tickInput(currentTick = 11L, ownerPos = BlockPosDto(50, 64, 0)))
            assertEquals(JobStatus.WAITING, holding.state.status, "Should keep waiting without event for wakeOn=$wakeOn")
            assertTrue(holding.state.interleaveWindowOpen)

            val woken = PlanEngine.tick(holding.state, wakeInput)
            assertEquals(JobStatus.RUNNING, woken.state.status, "Expected wake for wakeOn=$wakeOn")
            assertEquals(1, woken.state.stepIndex, "Expected advance after wakeOn=$wakeOn")
            assertFalse(woken.state.interleaveWindowOpen, "interleaveWindowOpen must clear on wake for wakeOn=$wakeOn")
            assertEquals("wait_wake_w", woken.decision.ruleName)
        }
    }

    @Test
    fun `wait wakeOn enforces maxWaitTicks and maxTicks caps and stop lock always wins`() {
        val waitStep = step("w", "wait", ticks = 200, maxWaitTicks = 5, allowInterleave = true, wakeOn = "furnace_output_ready")
        val init = PlanState.createInitial("j-cap", "r-cap", "w1", "cap", PlanBudgetDto.defaults(), listOf(waitStep))
        val started = PlanEngine.tick(init, tickInput(currentTick = 10L))
        assertTrue(started.state.interleaveWindowOpen)

        val timedOut = PlanEngine.tick(started.state, tickInput(currentTick = 15L))
        assertEquals(JobStatus.PAUSED, timedOut.state.status)
        assertEquals(PauseReason.BUDGET_EXHAUSTED, timedOut.state.pauseReason)
        assertFalse(timedOut.state.interleaveWindowOpen)

        // Plan maxTicks caps even when wait maxWaitTicks is larger
        val shortBudget = PlanState.createInitial(
            "j-max", "r-max", "w1", "maxTicks", PlanBudgetDto(64, 2, 10, 0, 0),
            listOf(step("w", "wait", ticks = 50, maxWaitTicks = 50, allowInterleave = true, wakeOn = "furnace_output_ready"))
        )
        val s1 = PlanEngine.tick(shortBudget, tickInput(currentTick = 10L))
        val s2 = PlanEngine.tick(s1.state, tickInput(currentTick = 11L))
        val s3 = PlanEngine.tick(s2.state, tickInput(currentTick = 12L))
        assertEquals(JobStatus.PAUSED, s3.state.status)
        assertEquals(PauseReason.BUDGET_EXHAUSTED, s3.state.pauseReason)
        assertFalse(s3.state.interleaveWindowOpen)

        // Stop-lock beats simultaneous wakeOn event and closes interleaveWindowOpen
        val stoppedOut = PlanEngine.tick(
            started.state,
            tickInput(currentTick = 12L, stopped = true, lastEventTags = setOf("furnace_output_ready"))
        )
        assertEquals(JobStatus.STOPPED, stoppedOut.state.status)
        assertEquals(PauseReason.OWNER_STOPPED, stoppedOut.state.pauseReason)
        assertFalse(stoppedOut.state.interleaveWindowOpen)

        // Unknown wakeOn pauses UNKNOWN_EFFECTS instead of silently waiting
        val unknownWake = PlanState.createInitial(
            "j-unk", "r-unk", "w1", "unk", PlanBudgetDto.defaults(),
            listOf(step("wu", "wait", ticks = 10, wakeOn = "condition:nonexistent_flag"))
        )
        val uStart = PlanEngine.tick(unknownWake, tickInput(currentTick = 1L))
        val uEval = PlanEngine.tick(uStart.state, tickInput(currentTick = 2L))
        assertEquals(JobStatus.PAUSED, uEval.state.status)
        assertEquals(PauseReason.UNKNOWN_EFFECTS, uEval.state.pauseReason)
        assertFalse(uEval.state.interleaveWindowOpen)

        // owner_nearby is false when ownerPresent is false even if stale tag exists
        val ownerAbsent = PlanState.createInitial(
            "j-oa", "r-oa", "w1", "absent", PlanBudgetDto.defaults(),
            listOf(step("wo", "wait", ticks = 20, wakeOn = "owner_nearby"))
        )
        val oaStart = PlanEngine.tick(ownerAbsent, tickInput(currentTick = 1L))
        val oaWait = PlanEngine.tick(oaStart.state, tickInput(currentTick = 2L, ownerPresent = false, lastEventTags = setOf("owner_nearby")))
        assertEquals(JobStatus.WAITING, oaWait.state.status)
    }

    @Test
    fun `fromStepRef resolves confirmed prior output and pauses cleanly on missing, wrong scope, or stale output`() {
        val steps = listOf(
            step("s0", "say"),
            step("s1", "transfer_item", direction = "take", fromStepRef = "s0", dimensionId = "minecraft:overworld")
        )
        val init = PlanState.createInitial("j-ref", "r-ref", "w1", "ref", PlanBudgetDto.defaults(), steps)
        val d0 = PlanEngine.tick(init, tickInput(currentTick = 10L))
        val done0 = PlanEngine.tick(
            d0.state,
            tickInput(
                currentTick = 11L,
                stepExecStatus = StepExecutionStatus.SUCCEEDED,
                recentStepOutputs = mapOf(
                    "s0" to mapOf(
                        "pos" to "4,64,-2",
                        "item_id" to "minecraft:iron_ingot",
                        "count" to "6",
                        "dimension_id" to "minecraft:overworld",
                        "ttl_ticks" to "100"
                    )
                )
            )
        )
        assertEquals(1, done0.state.stepIndex)
        assertEquals("w1", done0.state.stepOutputs["s0"]?.get("world_id"))
        assertEquals("11", done0.state.stepOutputs["s0"]?.get("tick"))

        // Resolved cleanly from state.stepOutputs
        val d1 = PlanEngine.tick(done0.state, tickInput(currentTick = 20L))
        val issue = d1.decision as PlanDecision.IssueAction
        assertEquals(BlockPosDto(4, 64, -2), issue.step.targetPos)
        assertEquals("minecraft:iron_ingot", issue.step.itemId)
        assertEquals(6, issue.step.count)

        // Missing ref pauses cleanly
        val missing = PlanEngine.tick(
            PlanState.createInitial(
                "j-miss", "r-miss", "w1", "miss", PlanBudgetDto.defaults(),
                listOf(step("t", "transfer_item", direction = "take", fromStepRef = "nope"))
            ),
            tickInput(currentTick = 10L)
        )
        assertEquals(JobStatus.PAUSED, missing.state.status)
        assertEquals(PauseReason.UNKNOWN_EFFECTS, missing.state.pauseReason)
        assertEquals("from_step_ref_missing_t", missing.decision.ruleName)

        // Stale by TTL pauses cleanly
        val staleTtl = PlanEngine.tick(done0.state, tickInput(currentTick = 112L))
        assertEquals(JobStatus.PAUSED, staleTtl.state.status)
        assertEquals(PauseReason.UNKNOWN_EFFECTS, staleTtl.state.pauseReason)
        assertEquals("from_step_ref_stale_s1", staleTtl.decision.ruleName)

        // Explicit stale override via recentStepOutputs pauses cleanly
        val staleFlag = PlanEngine.tick(
            done0.state,
            tickInput(currentTick = 12L, recentStepOutputs = mapOf("s0" to mapOf("pos" to "4,64,-2", "stale" to "true")))
        )
        assertEquals(JobStatus.PAUSED, staleFlag.state.status)
        assertEquals("from_step_ref_stale_s1", staleFlag.decision.ruleName)

        // Wrong dimension scope pauses cleanly
        val wrongDim = PlanEngine.tick(
            done0.state,
            tickInput(
                currentTick = 12L,
                recentStepOutputs = mapOf(
                    "s0" to mapOf("pos" to "4,64,-2", "dimension_id" to "minecraft:the_nether", "world_id" to "w1", "tick" to "12")
                )
            )
        )
        assertEquals(JobStatus.PAUSED, wrongDim.state.status)
        assertEquals("from_step_ref_scope_s1", wrongDim.decision.ruleName)

        // Wrong world scope pauses cleanly
        val wrongWorld = PlanEngine.tick(
            done0.state.copy(stepOutputs = mapOf("s0" to mapOf("pos" to "4,64,-2", "world_id" to "other_world", "tick" to "10"))),
            tickInput(currentTick = 12L)
        )
        assertEquals(JobStatus.PAUSED, wrongWorld.state.status)
        assertEquals("from_step_ref_scope_s1", wrongWorld.decision.ruleName)
    }

    @Test
    fun `loop pauses after two consecutive zero-progress iterations and resets counter on progress`() {
        val loopStep = step("mine", "loop", bodySteps = listOf(step("b", "say")), maxIterations = 6)
        var state = PlanState.createInitial("j-lp", "r-lp", "w1", "loop", PlanBudgetDto.defaults(), listOf(loopStep))
        var tick = 1L

        // Iteration 1: baseline captured, body runs, no progress
        state = PlanEngine.tick(state, tickInput(currentTick = tick++)).state // expand iter 1
        assertEquals(0, state.consecutiveNoProgressLoops)
        state = PlanEngine.tick(state, tickInput(currentTick = tick++)).state // dispatch b
        state = PlanEngine.tick(state, tickInput(currentTick = tick++, stepExecStatus = StepExecutionStatus.SUCCEEDED)).state

        // Iteration 2: unchanged -> consecutiveNoProgressLoops = 1 (still permitted)
        state = PlanEngine.tick(state, tickInput(currentTick = tick++)).state // expand iter 2
        assertEquals(1, state.consecutiveNoProgressLoops)
        state = PlanEngine.tick(state, tickInput(currentTick = tick++)).state // dispatch b
        state = PlanEngine.tick(state, tickInput(currentTick = tick++, stepExecStatus = StepExecutionStatus.SUCCEEDED)).state

        // Iteration 3 start with still-unchanged state -> pauses after 2 consecutive no-progress iterations
        val paused = PlanEngine.tick(state, tickInput(currentTick = tick++))
        assertEquals(JobStatus.PAUSED, paused.state.status)
        assertEquals(PauseReason.BUDGET_EXHAUSTED, paused.state.pauseReason)
        assertEquals(2, paused.state.consecutiveNoProgressLoops)
        assertEquals("loop_no_progress_mine", paused.decision.ruleName)

        // With progress between iterations, counter resets to 0
        var pState = PlanState.createInitial("j-lp2", "r-lp2", "w1", "loop prog", PlanBudgetDto.defaults(), listOf(loopStep))
        pState = PlanEngine.tick(pState, tickInput(currentTick = 1L)).state // iter 1
        pState = PlanEngine.tick(pState, tickInput(currentTick = 2L)).state // dispatch b
        pState = PlanEngine.tick(pState, tickInput(currentTick = 3L, stepExecStatus = StepExecutionStatus.SUCCEEDED)).state
        pState = PlanEngine.tick(pState, tickInput(currentTick = 4L)).state // iter 2 (no progress -> 1)
        assertEquals(1, pState.consecutiveNoProgressLoops)
        pState = PlanEngine.tick(pState, tickInput(currentTick = 5L)).state // dispatch b
        pState = PlanEngine.tick(pState, tickInput(currentTick = 6L, stepExecStatus = StepExecutionStatus.SUCCEEDED)).state
        pState = PlanEngine.tick(pState, tickInput(currentTick = 7L, companionInventoryCounts = mapOf("minecraft:raw_iron" to 4))).state
        assertEquals(JobStatus.RUNNING, pState.status)
        assertEquals(0, pState.consecutiveNoProgressLoops)
        assertEquals(3, pState.loopIterations["mine"])
    }

    @Test
    fun `stage 6 step types dispatch and handle specialized execution statuses`() {
        val stage6Steps = listOf(
            step("cr", "craft", recipeId = "minecraft:shears", count = 1),
            step("sm", "smelt", recipeId = "minecraft:iron_ingot", fuelItemId = "minecraft:coal", targetPos = BlockPosDto(2, 64, 0), maxWaitTicks = 10),
            step("et", "eat", itemId = "minecraft:bread", useTicks = 32),
            step("at", "attack_entity", entityType = "minecraft:zombie"),
            step("ue", "use_entity", entityType = "minecraft:villager"),
            step("sl", "sleep", maxWaitTicks = 5),
            step("mt", "mount_entity", entityType = "minecraft:horse"),
            step("dm", "dismount"),
            step("mm", "save_memory", memoryKey = "base", memorySource = "shared", memorySummary = "built hut"),
            step("fm", "forget_memory", memoryKey = "base"),
            step("rs", "save_reusable_step", reusableName = "smelt_iron", bodySteps = listOf(step("x", "wait", ticks = 1))),
            step("po", "propose_opportunistic", proposalId = "prop-1", bodySteps = listOf(step("y", "say")))
        )
        var state = PlanState.createInitial("j-s6", "r-s6", "w1", "stage6", PlanBudgetDto.defaults(), stage6Steps)
        var t = 1L

        // craft -> recipe_unavailable pauses cleanly
        val craftDispatch = PlanEngine.tick(state, tickInput(currentTick = t++))
        assertTrue(craftDispatch.decision is PlanDecision.IssueAction)
        val craftPaused = PlanEngine.tick(
            craftDispatch.state,
            tickInput(currentTick = t++, stepExecStatus = StepExecutionStatus.FAILED, stepExecDetail = "recipe_unavailable: minecraft:shears")
        )
        assertEquals(JobStatus.PAUSED, craftPaused.state.status)
        assertEquals(PauseReason.RECIPE_UNAVAILABLE, craftPaused.state.pauseReason)

        // smelt -> WAITING_FURNACE holds, then times out past maxWaitTicks
        val smeltInit = PlanState.createInitial("j-sm", "r-sm", "w1", "smelt", PlanBudgetDto.defaults(), listOf(stage6Steps[1]))
        val smD = PlanEngine.tick(smeltInit, tickInput(currentTick = 10L))
        val smWait = PlanEngine.tick(smD.state, tickInput(currentTick = 15L, stepExecStatus = StepExecutionStatus.WAITING_FURNACE))
        assertEquals(JobStatus.WAITING, smWait.state.status)
        assertFalse(smWait.state.interleaveWindowOpen)
        val smTimeout = PlanEngine.tick(smWait.state, tickInput(currentTick = 20L, stepExecStatus = StepExecutionStatus.WAITING_FURNACE))
        assertEquals(JobStatus.PAUSED, smTimeout.state.status)
        assertEquals(PauseReason.BUDGET_EXHAUSTED, smTimeout.state.pauseReason)

        // smelt denied pre-dispatch when containerAccessAllowed=false
        val smDenied = PlanEngine.tick(smeltInit, tickInput(currentTick = 10L, containerAccessAllowed = false))
        assertEquals(JobStatus.BLOCKED, smDenied.state.status)
        assertEquals(PauseReason.PROTECTION_DENIED, smDenied.state.pauseReason)

        // sleep -> SLEEPING holds, then succeeds
        val sleepInit = PlanState.createInitial("j-sl", "r-sl", "w1", "sleep", PlanBudgetDto.defaults(), listOf(stage6Steps[5]))
        val slD = PlanEngine.tick(sleepInit, tickInput(currentTick = 1L))
        val slW = PlanEngine.tick(slD.state, tickInput(currentTick = 3L, stepExecStatus = StepExecutionStatus.SLEEPING, companionSleeping = true))
        assertEquals(JobStatus.WAITING, slW.state.status)
        val slDone = PlanEngine.tick(slW.state, tickInput(currentTick = 4L, stepExecStatus = StepExecutionStatus.SUCCEEDED))
        assertEquals(JobStatus.COMPLETED, slDone.state.status)

        // mount_entity -> MOUNTED holds, then succeeds
        val mountInit = PlanState.createInitial("j-mt", "r-mt", "w1", "mount", PlanBudgetDto.defaults(), listOf(stage6Steps[6]))
        val mtD = PlanEngine.tick(mountInit, tickInput(currentTick = 1L))
        val mtW = PlanEngine.tick(mtD.state, tickInput(currentTick = 2L, stepExecStatus = StepExecutionStatus.MOUNTED, companionMounted = true))
        assertEquals(JobStatus.WAITING, mtW.state.status)
        val mtDone = PlanEngine.tick(mtW.state, tickInput(currentTick = 3L, stepExecStatus = StepExecutionStatus.SUCCEEDED))
        assertEquals(JobStatus.COMPLETED, mtDone.state.status)

        // propose_opportunistic tracks pendingProposalId and pauses PROPOSAL_REQUIRED
        val poInit = PlanState.createInitial("j-po", "r-po", "w1", "prop", PlanBudgetDto.defaults(), listOf(stage6Steps[11]))
        val poD = PlanEngine.tick(poInit, tickInput(currentTick = 1L))
        assertEquals("prop-1", poD.state.pendingProposalId)
        val poP = PlanEngine.tick(poD.state, tickInput(currentTick = 2L, stepExecStatus = StepExecutionStatus.OPPORTUNISTIC_PENDING))
        assertEquals(JobStatus.PAUSED, poP.state.status)
        assertEquals(PauseReason.PROPOSAL_REQUIRED, poP.state.pauseReason)
        assertEquals("prop-1", poP.state.pendingProposalId)

        // All remaining stage 6 steps dispatch and complete cleanly
        state = PlanState.createInitial("j-rem", "r-rem", "w1", "rem", PlanBudgetDto.defaults(), listOf(stage6Steps[2], stage6Steps[3], stage6Steps[4], stage6Steps[7], stage6Steps[8], stage6Steps[9], stage6Steps[10]))
        var tickNow = 1L
        repeat(7) {
            val issued = PlanEngine.tick(state, tickInput(currentTick = tickNow++))
            assertTrue(issued.decision is PlanDecision.IssueAction)
            state = PlanEngine.tick(issued.state, tickInput(currentTick = tickNow++, stepExecStatus = StepExecutionStatus.SUCCEEDED)).state
        }
        assertEquals(JobStatus.COMPLETED, state.status)
    }

    @Test
    fun `interleave scheduler enforces window, cursor, unresolved overlap, ordering, ledger, and monotonic return`() {
        val ledger = ReservationLedger()
        val primaryChest = BlockPosDto(1, 64, 1)
        val otherChest = BlockPosDto(9, 64, 9)

        val primaryInit = PlanState.createInitial(
            "primary", "rp", "w1", "smelt wait",
            PlanBudgetDto(64, 500, 10, 4, 4),
            listOf(
                step("w", "wait", ticks = 100, allowInterleave = true, wakeOn = "furnace_output_ready"),
                step("collect", "transfer_item", targetPos = primaryChest, direction = "take", itemId = "minecraft:iron_ingot", count = 4)
            )
        ).copy(
            completedSteps = 3,
            executedActionCount = 4,
            breakBudgetUsed = 2,
            placeBudgetUsed = 1,
            loopIterations = mapOf("outer" to 2),
            consecutiveNoProgressLoops = 1
        )
        val primaryWaiting = PlanEngine.tick(primaryInit, tickInput(currentTick = 10L)).state
        assertTrue(primaryWaiting.interleaveWindowOpen)
        val deadline = InterleaveScheduler.computeReturnDeadlineTick(primaryWaiting, safetyMarginTicks = 5L)
        assertEquals(105L, deadline)

        // Reserve primary's iron so candidate cannot steal it
        ledger.reserve("primary", "minecraft:iron_ingot", 4, 6)

        val depCandidate = QueuedJobCandidate(
            state = PlanState.createInitial("j-dep", "rd", "w1", "dep", PlanBudgetDto.defaults(), listOf(step("s", "say"))),
            dependsOnJobIds = setOf("primary"),
            explicitOrderIndex = 0
        )
        val conflictPrimaryCandidate = QueuedJobCandidate(
            state = PlanState.createInitial(
                "j-pc", "rpc", "w1", "touch primary chest", PlanBudgetDto.defaults(),
                listOf(step("t", "transfer_item", targetPos = primaryChest, direction = "put", itemId = "minecraft:cobblestone", count = 1))
            ),
            explicitOrderIndex = 1
        )
        val conflictUnresolvedCandidate = QueuedJobCandidate(
            state = PlanState.createInitial(
                "j-uc", "ruc", "w1", "touch unresolved chest", PlanBudgetDto.defaults(),
                listOf(step("t", "transfer_item", targetPos = otherChest, direction = "take", itemId = "minecraft:gold_ingot", count = 1))
            ),
            explicitOrderIndex = 2
        )
        val ledgerBlockedCandidate = QueuedJobCandidate(
            state = PlanState.createInitial(
                "j-lb", "rlb", "w1", "steal reserved iron", PlanBudgetDto.defaults(),
                listOf(step("c", "craft", itemId = "minecraft:iron_ingot", count = 1))
            ),
            explicitOrderIndex = 3,
            requiredItems = mapOf("minecraft:iron_ingot" to 4)
        )
        val orderedBlockedCandidate = QueuedJobCandidate(
            state = PlanState.createInitial("j-ord", "ro", "w1", "waits on j-dep", PlanBudgetDto.defaults(), listOf(step("s", "say"))),
            dependsOnJobIds = setOf("j-dep"),
            explicitOrderIndex = 4
        )
        val eligibleCandidate = QueuedJobCandidate(
            state = PlanState.createInitial("j-ok", "rok", "w1", "independent", PlanBudgetDto.defaults(), listOf(step("s", "say"))),
            explicitOrderIndex = 5,
            estimatedDurationTicks = 20,
            requiredItems = mapOf("minecraft:oak_planks" to 2)
        )
        val secondEligibleCandidate = QueuedJobCandidate(
            state = PlanState.createInitial("j-ok2", "rok2", "w1", "second", PlanBudgetDto.defaults(), listOf(step("s", "say"))),
            explicitOrderIndex = 6,
            estimatedDurationTicks = 10
        )

        val unresolved = listOf(
            UnresolvedWriteFootprint(
                opId = "op-1", jobId = "old", dimensionId = "minecraft:overworld",
                containerPos = otherChest, itemId = "minecraft:gold_ingot", kind = "take"
            )
        )
        val stock = mapOf("minecraft:iron_ingot" to 6, "minecraft:oak_planks" to 4)

        // Rejected when stopped, dirty cursor, or window closed
        assertTrue(
            InterleaveScheduler.evaluate(
                InterleaveContext(primaryWaiting, 15L, stopped = true, cursorDirty = false, unresolvedWrites = unresolved, queuedCandidates = listOf(eligibleCandidate), confirmedUnprotectedStock = stock, returnDeadlineTick = deadline, primaryDimensionId = "minecraft:overworld"),
                ledger
            ) is InterleaveDecision.KeepPrimary
        )
        assertTrue(
            InterleaveScheduler.evaluate(
                InterleaveContext(primaryWaiting, 15L, stopped = false, cursorDirty = true, unresolvedWrites = unresolved, queuedCandidates = listOf(eligibleCandidate), confirmedUnprotectedStock = stock, returnDeadlineTick = deadline, primaryDimensionId = "minecraft:overworld"),
                ledger
            ) is InterleaveDecision.KeepPrimary
        )
        assertTrue(
            InterleaveScheduler.evaluate(
                InterleaveContext(primaryWaiting.copy(interleaveWindowOpen = false), 15L, stopped = false, cursorDirty = false, unresolvedWrites = unresolved, queuedCandidates = listOf(eligibleCandidate), confirmedUnprotectedStock = stock, returnDeadlineTick = deadline, primaryDimensionId = "minecraft:overworld"),
                ledger
            ) is InterleaveDecision.KeepPrimary
        )

        // Selects at most 1 eligible independent job and reserves its items
        val picked = InterleaveScheduler.evaluate(
            InterleaveContext(
                primaryState = primaryWaiting,
                currentTick = 15L,
                stopped = false,
                cursorDirty = false,
                unresolvedWrites = unresolved,
                queuedCandidates = listOf(
                    depCandidate, conflictPrimaryCandidate, conflictUnresolvedCandidate,
                    ledgerBlockedCandidate, orderedBlockedCandidate, eligibleCandidate, secondEligibleCandidate
                ),
                confirmedUnprotectedStock = stock,
                returnDeadlineTick = deadline,
                primaryDimensionId = "minecraft:overworld"
            ),
            ledger
        ) as InterleaveDecision.PickJob
        assertEquals("j-ok", picked.candidateJobId)
        assertEquals(2, ledger.reservedByOthers("primary", "minecraft:oak_planks"))

        // While active, never picks second job
        val stay = InterleaveScheduler.evaluate(
            InterleaveContext(
                primaryState = primaryWaiting,
                currentTick = 20L,
                stopped = false,
                cursorDirty = false,
                unresolvedWrites = unresolved,
                queuedCandidates = listOf(secondEligibleCandidate),
                confirmedUnprotectedStock = stock,
                returnDeadlineTick = deadline,
                activeInterleave = picked.activeInterleave,
                interleavedState = eligibleCandidate.state.copy(status = JobStatus.RUNNING),
                primaryDimensionId = "minecraft:overworld"
            ),
            ledger
        )
        assertTrue(stay is InterleaveDecision.StayWithInterleaved)

        // Returns on wake-up, deadline, or stop-lock
        val wakeReturn = InterleaveScheduler.evaluate(
            InterleaveContext(primaryWaiting, 25L, stopped = false, cursorDirty = false, unresolvedWrites = emptyList(), queuedCandidates = emptyList(), returnDeadlineTick = deadline, activeInterleave = picked.activeInterleave, primaryWakeReady = true),
            ledger
        ) as InterleaveDecision.ReturnToPrimary
        assertEquals("primary_wake_ready", wakeReturn.reason)

        val deadlineReturn = InterleaveScheduler.evaluate(
            InterleaveContext(primaryWaiting, deadline, stopped = false, cursorDirty = false, unresolvedWrites = emptyList(), queuedCandidates = emptyList(), returnDeadlineTick = deadline, activeInterleave = picked.activeInterleave),
            ledger
        ) as InterleaveDecision.ReturnToPrimary
        assertEquals("return_deadline_reached", deadlineReturn.reason)

        val stopReturn = InterleaveScheduler.evaluate(
            InterleaveContext(primaryWaiting, 25L, stopped = true, cursorDirty = false, unresolvedWrites = emptyList(), queuedCandidates = emptyList(), returnDeadlineTick = deadline, activeInterleave = picked.activeInterleave),
            ledger
        ) as InterleaveDecision.ReturnToPrimary
        assertEquals("owner_stopped", stopReturn.reason)

        // Monotonic restoration never resets budgets, loop counters, or completed steps
        val tampered = primaryWaiting.copy(
            completedSteps = 0,
            executedActionCount = 0,
            breakBudgetUsed = 0,
            placeBudgetUsed = 0,
            loopIterations = emptyMap(),
            consecutiveNoProgressLoops = 0,
            stepIndex = 0
        )
        val restored = InterleaveScheduler.restorePrimaryState(tampered, picked.activeInterleave)
        assertEquals(3, restored.completedSteps)
        assertEquals(5, restored.executedActionCount) // 4 + 1 from start_wait
        assertEquals(2, restored.breakBudgetUsed)
        assertEquals(1, restored.placeBudgetUsed)
        assertEquals(2, restored.loopIterations["outer"])
        assertEquals(1, restored.consecutiveNoProgressLoops)
        assertFalse(restored.interleaveWindowOpen)
        InterleaveScheduler.releaseInterleavedReservations(picked.activeInterleave, ledger)
        assertEquals(0, ledger.reservedByOthers("primary", "minecraft:oak_planks"))
    }

    @Test
    fun `opportunistic coordinator enforces detour cap, non-refreshing 600-tick budget, key binding, late todo, and stop lock`() {
        val coord = OpportunisticCoordinator()
        val detourSteps = listOf(step("d", "say"))
        val owner = "owner-uuid-1"
        val stranger = "stranger-uuid"

        val jState = coord.beginJourney("journey-1")
        assertEquals(OpportunisticCoordinator.DEFAULT_DETOUR_BUDGET_TICKS, jState.budgetTotalTicks)
        assertEquals(600, jState.budgetRemainingTicks)

        // Propose p1
        val p1 = coord.propose(
            proposalId = "p1", ownerUuid = owner, worldId = "w1", journeyId = "journey-1",
            summary = "Mine nearby emerald ore", steps = detourSteps,
            targetPos = BlockPosDto(5, 64, 5), currentTick = 100L
        )
        assertTrue(p1.ok)
        assertNotNull(coord.getPendingProposal(owner))

        // Max 1 pending proposal per owner
        val pDupPending = coord.propose(
            proposalId = "p2", ownerUuid = owner, worldId = "w1", journeyId = "journey-1",
            summary = "Second pending", steps = detourSteps, targetPos = null, currentTick = 105L
        )
        assertFalse(pDupPending.ok)
        assertEquals(ProposalOutcomeCode.OWNER_ALREADY_HAS_PENDING, pDupPending.code)

        // Reject stranger chat, wrong world, and wrong proposal ID without clearing p1
        assertEquals(
            ProposalOutcomeCode.UNAUTHORIZED_SENDER,
            coord.handleOwnerReply("p1", stranger, "w1", owner, approve = true, currentTick = 110L).code
        )
        assertEquals(
            ProposalOutcomeCode.WRONG_WORLD,
            coord.handleOwnerReply("p1", owner, "w2", owner, approve = true, currentTick = 110L).code
        )
        assertEquals(
            ProposalOutcomeCode.WRONG_PROPOSAL,
            coord.handleOwnerReply("p-other", owner, "w1", owner, approve = true, currentTick = 110L).code
        )
        assertEquals("p1", coord.getPendingProposal(owner)?.key?.proposalId)

        // Approve p1 -> consumes journey's 1 detour slot
        val approved = coord.handleOwnerReply("p1", owner, "w1", owner, approve = true, currentTick = 120L)
        assertTrue(approved.ok)
        assertNull(coord.getPendingProposal(owner))

        // Spend 250 ticks, replan MUST NOT refresh budget or detour count
        val tickRes = coord.tickActiveDetour("journey-1", ticksElapsed = 250)
        assertTrue(tickRes.allowedToContinue)
        assertEquals(350, tickRes.remainingBudgetTicks)
        val afterReplan = coord.onReplan("journey-1")!!
        assertEquals(1, afterReplan.detoursUsed)
        assertEquals(350, afterReplan.budgetRemainingTicks)
        coord.finishActiveDetour("journey-1")

        // Second detour on same journey rejected
        val p2 = coord.propose(
            proposalId = "p2", ownerUuid = owner, worldId = "w1", journeyId = "journey-1",
            summary = "Second detour", steps = detourSteps, targetPos = null, currentTick = 400L
        )
        assertFalse(p2.ok)
        assertEquals(ProposalOutcomeCode.DETOUR_LIMIT_REACHED, p2.code)

        // Late reply after passing opportunity saves online-only todo without backtracking
        coord.beginJourney("journey-2")
        val pLate = coord.propose(
            proposalId = "p-late", ownerUuid = owner, worldId = "w1", journeyId = "journey-2",
            summary = "Visit village", steps = detourSteps, targetPos = BlockPosDto(30, 64, 30), currentTick = 500L
        )
        assertTrue(pLate.ok)
        coord.markOpportunityPassed(pLate.proposal!!.key)
        val lateReply = coord.handleOwnerReply("p-late", owner, "w1", owner, approve = true, currentTick = 650L)
        assertFalse(lateReply.ok)
        assertEquals(ProposalOutcomeCode.LATE_REPLY_SAVED_ONLINE_TODO, lateReply.code)
        assertNotNull(lateReply.onlineOnlyTodo)
        assertEquals(0, coord.getJourneyState("journey-2")!!.detoursUsed)
        assertEquals(1, coord.listOnlineOnlyTodos().size)

        // Clear online-only todos on disconnect
        coord.clearOnlineOnlyTodos()
        assertTrue(coord.listOnlineOnlyTodos().isEmpty())

        // Stop-lock cancels pending proposals and yields active detours immediately without resetting budget
        coord.beginJourney("journey-3")
        val pStop = coord.propose(
            proposalId = "p-stop", ownerUuid = owner, worldId = "w1", journeyId = "journey-3",
            summary = "Check cave", steps = detourSteps, targetPos = null, currentTick = 700L
        )
        assertTrue(pStop.ok)
        val cancelled = coord.onOwnerStop(710L)
        assertEquals(listOf(pStop.proposal!!.key), cancelled)
        assertNull(coord.getPendingProposal(owner))
        assertEquals(
            ProposalOutcomeCode.STOP_LOCKED,
            coord.propose("p-blocked", owner, "w1", "journey-3", "blocked", detourSteps, null, 711L, stopped = true).code
        )
        assertEquals(
            ProposalOutcomeCode.STOP_LOCKED,
            coord.tickActiveDetour("journey-3", ticksElapsed = 10, stopped = true).code
        )
        assertEquals(600, coord.getJourneyState("journey-3")!!.budgetRemainingTicks)
    }

    @Test
    fun `R10 fromStepRef rejects cross-job, revoked container access, and invalid resolved step`() {
        // Cross-job output rejected with from_step_ref_scope_*
        val crossJobState = PlanState.createInitial(
            "job-b", "r-cj", "w1", "cross job", PlanBudgetDto.defaults(),
            listOf(step("s1", "transfer_item", direction = "take", itemId = "minecraft:iron_ingot", count = 1, fromStepRef = "s0.pos"))
        )
        val crossJobOut = PlanEngine.tick(
            crossJobState,
            PlanTickInput(
                worldId = "w1",
                currentTick = 20L,
                stopped = false,
                companionAlive = true,
                companionPresent = true,
                companionPos = BlockPosDto(0, 64, 0),
                ownerPresent = true,
                ownerPos = BlockPosDto(2, 64, 0),
                openContainerPos = BlockPosDto(2, 64, 0),
                stepExecStatus = StepExecutionStatus.IDLE,
                stepExecDetail = "",
                latestReceipt = JobReceiptView.empty(),
                companionInventoryCounts = emptyMap(),
                containerAccessAllowed = true,
                activeJobId = "job-b",
                recentStepOutputs = mapOf(
                    "s0" to mapOf("pos" to "2,64,0", "job_id" to "job-a", "world_id" to "w1", "tick" to "15")
                )
            )
        )
        assertEquals(JobStatus.PAUSED, crossJobOut.state.status)
        assertEquals("from_step_ref_scope_s1", crossJobOut.decision.ruleName)

        // Revoked container access on output carrying menu_gen rejected with from_step_ref_scope_*
        val revokedOut = PlanEngine.tick(
            PlanState.createInitial(
                "job-a", "r-rev", "w1", "revoked", PlanBudgetDto.defaults(),
                listOf(step("s1", "use_block", fromStepRef = "s0.pos"))
            ),
            PlanTickInput(
                worldId = "w1",
                currentTick = 20L,
                stopped = false,
                companionAlive = true,
                companionPresent = true,
                companionPos = BlockPosDto(0, 64, 0),
                ownerPresent = true,
                ownerPos = BlockPosDto(2, 64, 0),
                openContainerPos = BlockPosDto(2, 64, 0),
                stepExecStatus = StepExecutionStatus.IDLE,
                stepExecDetail = "",
                latestReceipt = JobReceiptView.empty(),
                companionInventoryCounts = emptyMap(),
                containerAccessAllowed = false,
                activeJobId = "job-a",
                recentStepOutputs = mapOf(
                    "s0" to mapOf("pos" to "2,64,0", "job_id" to "job-a", "world_id" to "w1", "tick" to "15", "menu_gen" to "3")
                )
            )
        )
        assertEquals(JobStatus.PAUSED, revokedOut.state.status)
        assertEquals("from_step_ref_scope_s1", revokedOut.decision.ruleName)

        // Post-resolution ActionRegistry.validate catches incomplete resolved step (s0 has pos only, s1 transfer_item lacks item_id/item_tag)
        val incompleteOut = PlanEngine.tick(
            PlanState.createInitial(
                "job-a", "r-inc", "w1", "incomplete", PlanBudgetDto.defaults(),
                listOf(step("s1", "transfer_item", direction = "take", fromStepRef = "s0"))
            ),
            PlanTickInput(
                worldId = "w1",
                currentTick = 20L,
                stopped = false,
                companionAlive = true,
                companionPresent = true,
                companionPos = BlockPosDto(0, 64, 0),
                ownerPresent = true,
                ownerPos = BlockPosDto(2, 64, 0),
                openContainerPos = BlockPosDto(2, 64, 0),
                stepExecStatus = StepExecutionStatus.IDLE,
                stepExecDetail = "",
                latestReceipt = JobReceiptView.empty(),
                companionInventoryCounts = emptyMap(),
                containerAccessAllowed = true,
                activeJobId = "job-a",
                recentStepOutputs = mapOf(
                    "s0" to mapOf("pos" to "2,64,0", "job_id" to "job-a", "world_id" to "w1", "tick" to "15")
                )
            )
        )
        assertEquals(JobStatus.PAUSED, incompleteOut.state.status)
        assertFalse(incompleteOut.decision is PlanDecision.IssueAction)
        assertEquals("from_step_ref_invalid_s1", incompleteOut.decision.ruleName)
    }

    @Test
    fun `R11 opportunistic coordinator enforces stopGeneration binding and distance-based passing`() {
        val coord = OpportunisticCoordinator()
        val owner = "owner-uuid-stop"
        val steps = listOf(step("d1", "say"))

        coord.beginJourney("j-gen")
        val proposed = coord.propose(
            proposalId = "p-gen", ownerUuid = owner, worldId = "w1", journeyId = "j-gen",
            summary = "Side stop", steps = steps, targetPos = BlockPosDto(5, 64, 0),
            currentTick = 10L, stopGeneration = 1L
        )
        assertTrue(proposed.ok)
        assertEquals(1L, proposed.proposal!!.stopGeneration)
        assertEquals(1, coord.listPendingForJourney("j-gen").size)

        // Late reply after stop+unlock (stopGeneration moved 1 -> 2, even with stopped=false) MUST reject STOP_LOCKED
        val staleGenReply = coord.handleOwnerReply(
            "p-gen", owner, "w1", owner, approve = true, currentTick = 15L, stopped = false, currentStopGeneration = 2L
        )
        assertFalse(staleGenReply.ok)
        assertEquals(ProposalOutcomeCode.STOP_LOCKED, staleGenReply.code)
        assertEquals(0, coord.getJourneyState("j-gen")!!.detoursUsed)

        // Re-binding stopGeneration on pending proposal works only while PENDING
        coord.beginJourney("j-bind")
        val pBind = coord.propose(
            proposalId = "p-bind", ownerUuid = owner, worldId = "w1", journeyId = "j-bind",
            summary = "Bind test", steps = steps, targetPos = BlockPosDto(5, 64, 0), currentTick = 20L
        )
        // Old pending proposal is still on owner until ended/cancelled
        assertFalse(pBind.ok)
        coord.onOwnerStop(21L)
        val pBind2 = coord.propose(
            proposalId = "p-bind-2", ownerUuid = owner, worldId = "w1", journeyId = "j-bind",
            summary = "Bind test 2", steps = steps, targetPos = BlockPosDto(5, 64, 0), currentTick = 22L
        )
        assertTrue(pBind2.ok)
        assertTrue(coord.bindStopGeneration(pBind2.proposal!!.key, 3L))
        assertEquals(3L, coord.getPendingProposal(owner)!!.stopGeneration)

        // Moving close then far past targetPos marks proposal EXPIRED_PASSED; late approval saves online-only todo
        assertTrue(coord.markPassedForJourneyIfMoved("j-bind", BlockPosDto(4, 64, 0)).isEmpty())
        val passed = coord.markPassedForJourneyIfMoved("j-bind", BlockPosDto(15, 64, 0))
        assertEquals(listOf(pBind2.proposal!!.key), passed)
        val late = coord.handleOwnerReply(
            "p-bind-2", owner, "w1", owner, approve = true, currentTick = 30L, stopped = false, currentStopGeneration = 3L
        )
        assertEquals(ProposalOutcomeCode.LATE_REPLY_SAVED_ONLINE_TODO, late.code)
        assertEquals(1, coord.listOnlineOnlyTodos().size)
    }

    @Test
    fun `A1b - rankEligibleCandidates is pure, deducts pendingOutgoingByItem, and evaluate rolls back to snapshot`() {
        val ledger = ReservationLedger()
        ledger.reserve("other", "minecraft:gold_ingot", 1, 2)
        val primaryWaiting = PlanEngine.tick(
            PlanState.createInitial(
                "primary", "rp", "w1", "wait", PlanBudgetDto.defaults(),
                listOf(step("w", "wait", ticks = 50, allowInterleave = true, wakeOn = "furnace_output_ready"))
            ),
            tickInput(currentTick = 10L)
        ).state

        val goldCand = QueuedJobCandidate(
            state = PlanState.createInitial("j-gold", "rg", "w1", "gold", PlanBudgetDto.defaults(), listOf(step("s", "say"))),
            explicitOrderIndex = 0,
            requiredItems = mapOf("minecraft:gold_ingot" to 1)
        )
        val plainCand = QueuedJobCandidate(
            state = PlanState.createInitial("j-plain", "rp2", "w1", "plain", PlanBudgetDto.defaults(), listOf(step("s", "say"))),
            explicitOrderIndex = 1
        )
        val stock = mapOf("minecraft:gold_ingot" to 2)

        // Pure ranking must NOT reserve items in ledger
        val rankedNoOutgoing = InterleaveScheduler.rankEligibleCandidates(
            InterleaveContext(
                primaryState = primaryWaiting, currentTick = 12L, stopped = false, cursorDirty = false,
                unresolvedWrites = emptyList(), queuedCandidates = listOf(goldCand, plainCand),
                confirmedUnprotectedStock = stock, returnDeadlineTick = 58L
            ),
            ledger
        )
        assertEquals(listOf("j-gold", "j-plain"), rankedNoOutgoing.map { it.state.jobId })
        assertTrue(ledger.snapshot("j-gold").isEmpty(), "rankEligibleCandidates must not mutate ledger")

        // When pendingOutgoingByItem accounts for the remaining 1 gold_ingot, j-gold is excluded and j-plain ranks first
        val rankedWithOutgoing = InterleaveScheduler.rankEligibleCandidates(
            InterleaveContext(
                primaryState = primaryWaiting, currentTick = 12L, stopped = false, cursorDirty = false,
                unresolvedWrites = emptyList(), queuedCandidates = listOf(goldCand, plainCand),
                confirmedUnprotectedStock = stock, returnDeadlineTick = 58L,
                pendingOutgoingByItem = mapOf("minecraft:gold_ingot" to 1)
            ),
            ledger
        )
        assertEquals(listOf("j-plain"), rankedWithOutgoing.map { it.state.jobId })

        // ReservationLedger snapshot/replace restores prior map atomically
        ledger.replace("j-gold", mapOf("minecraft:oak_planks" to 3))
        val snap = ledger.snapshot("j-gold")
        ledger.replace("j-gold", mapOf("minecraft:cobblestone" to 1))
        assertEquals(mapOf("minecraft:cobblestone" to 1), ledger.snapshot("j-gold"))
        ledger.replace("j-gold", snap)
        assertEquals(mapOf("minecraft:oak_planks" to 3), ledger.snapshot("j-gold"))
    }
}
