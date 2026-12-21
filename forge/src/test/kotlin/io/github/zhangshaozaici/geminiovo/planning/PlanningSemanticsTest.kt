package io.github.zhangshaozaici.geminiovo.planning

import io.github.zhangshaozaici.geminiovo.action.ActionRegistry
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.EffectsState
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.EvidenceSource
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.JobReceiptView
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.JobStatus
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.OperationReceiptView
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PauseReason
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanBudgetDto
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanStepDto
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicInteger

class PlanningSemanticsTest {

    private fun step(
        id: String,
        type: String,
        targetPos: BlockPosDto? = null,
        direction: String? = null,
        itemId: String? = null,
        count: Int? = null,
        allowPartial: Boolean? = null,
        ticks: Int? = null,
        condition: String? = null,
        thenSteps: List<PlanStepDto> = emptyList(),
        elseSteps: List<PlanStepDto> = emptyList(),
        bodySteps: List<PlanStepDto> = emptyList(),
        maxIterations: Int? = null,
        slotIndex: Int? = null,
        button: Int? = null,
        clickType: String? = null,
        face: String? = null,
        hotbarSlot: Int? = null,
        hand: String? = null,
        itemTag: String? = null,
        shortagePolicy: String? = null,
        sourceRestricted: Boolean? = null,
        fromStepRef: String? = null,
        onFail: String? = null
    ): PlanStepDto = PlanStepDto(
        id, type, targetPos, null, null, direction, itemId, count,
        allowPartial, null, ticks, null, null, condition,
        thenSteps, elseSteps, bodySteps, maxIterations, emptyMap(),
        slotIndex, button, clickType, null, face, hotbarSlot,
        hand, itemTag, shortagePolicy, sourceRestricted, null, null,
        null, null, null, null, null, null, null, fromStepRef,
        null, null, null, null, null, null, null,
        null, null,
        null, null, null, null, null, null, null, onFail
    )

    private fun tickInput(
        currentTick: Long = 10L,
        stepExecStatus: StepExecutionStatus = StepExecutionStatus.IDLE,
        stepExecDetail: String = "",
        latestReceipt: JobReceiptView = JobReceiptView.empty(),
        companionInventoryCounts: Map<String, Int> = emptyMap(),
        unreservedInventoryCounts: Map<String, Int> = companionInventoryCounts,
        companionItemTags: Map<String, Set<String>> = emptyMap(),
        lastStepOpId: String? = null,
        remainingBreakBudget: Int = 0,
        remainingPlaceBudget: Int = 0,
        confirmedDeliveredForJob: Int = 0,
        activeJobId: String? = null,
        stopped: Boolean = false,
        companionAlive: Boolean = true,
        worldId: String = "w1",
        activeProposalId: String? = null,
        suspendedReceiptOpId: String? = null,
        preemptionPending: Boolean = false,
        allowBoundedHandoff: Boolean = false,
        companionInHazard: Boolean = false,
        recentStepOutputs: Map<String, Map<String, String>> = emptyMap()
    ): PlanTickInput = PlanTickInput(
        worldId = worldId,
        currentTick = currentTick,
        stopped = stopped,
        companionAlive = companionAlive,
        companionPresent = true,
        companionPos = BlockPosDto(0, 64, 0),
        ownerPresent = true,
        ownerPos = BlockPosDto(2, 64, 0),
        openContainerPos = BlockPosDto(1, 64, 0),
        stepExecStatus = stepExecStatus,
        stepExecDetail = stepExecDetail,
        latestReceipt = latestReceipt,
        companionInventoryCounts = companionInventoryCounts,
        containerAccessAllowed = true,
        lastStepOpId = lastStepOpId,
        unreservedInventoryCounts = unreservedInventoryCounts,
        companionItemTags = companionItemTags,
        remainingBreakBudget = remainingBreakBudget,
        remainingPlaceBudget = remainingPlaceBudget,
        confirmedDeliveredForJob = confirmedDeliveredForJob,
        activeJobId = activeJobId,
        companionInHazard = companionInHazard,
        recentStepOutputs = recentStepOutputs,
        activeProposalId = activeProposalId,
        suspendedReceiptOpId = suspendedReceiptOpId,
        preemptionPending = preemptionPending,
        allowBoundedHandoff = allowBoundedHandoff
    )

    private fun unknownReceiptFor(opId: String, stepId: String, kind: String, requested: Int): JobReceiptView {
        val op = OperationReceiptView(
            opId, stepId, kind, "minecraft:iron_ingot",
            requested, 0, 0, 0, 0, requested, 0,
            EffectsState.UNKNOWN, EvidenceSource.MISSING, false, 10L, -1L, "timeout"
        )
        return JobReceiptView(
            EffectsState.UNKNOWN, EvidenceSource.MISSING,
            0, 0, 0, 0, requested, 0, listOf(op)
        )
    }

    private fun confirmedTakeReceipt(opId: String, stepId: String, requested: Int, taken: Int): JobReceiptView {
        val deficit = (requested - taken).coerceAtLeast(0)
        val op = OperationReceiptView(
            opId, stepId, "take", "minecraft:iron_ingot",
            requested, taken, 0, 0, 0, 0, deficit,
            EffectsState.CONFIRMED, EvidenceSource.SERVER_INBOUND_PACKET, true, 10L, 14L, "late sync"
        )
        return JobReceiptView(
            EffectsState.CONFIRMED, EvidenceSource.SERVER_INBOUND_PACKET,
            taken, 0, 0, 0, 0, deficit, listOf(op)
        )
    }

    private fun confirmedDeliveryReceipt(opId: String, stepId: String, requested: Int, delivered: Int): JobReceiptView {
        val deficit = (requested - delivered).coerceAtLeast(0)
        val op = OperationReceiptView(
            opId, stepId, "deliver", "minecraft:iron_ingot",
            requested, 0, 0, requested, delivered, 0, deficit,
            EffectsState.CONFIRMED, EvidenceSource.SERVER_INBOUND_PACKET, true, 10L, 14L, "late sync"
        )
        return JobReceiptView(
            EffectsState.CONFIRMED, EvidenceSource.SERVER_INBOUND_PACKET,
            0, 0, requested, delivered, 0, deficit, listOf(op)
        )
    }

    private fun pauseOnUnknown(steps: List<PlanStepDto>, opId: String, kind: String, requested: Int): PlanState {
        val init = PlanState.createInitial("j-u", "r-u", "w1", "test", PlanBudgetDto.defaults(), steps)
        val dispatched = PlanEngine.tick(init, tickInput(currentTick = 10L))
        assertTrue(dispatched.decision is PlanDecision.IssueAction)
        val paused = PlanEngine.tick(
            dispatched.state,
            tickInput(
                currentTick = 12L,
                stepExecStatus = StepExecutionStatus.UNKNOWN_EFFECTS,
                stepExecDetail = "awaiting sync",
                latestReceipt = unknownReceiptFor(opId, steps[0].id, kind, requested),
                lastStepOpId = opId
            )
        )
        assertEquals(JobStatus.PAUSED, paused.state.status)
        assertEquals(PauseReason.UNKNOWN_EFFECTS, paused.state.pauseReason)
        return paused.state
    }

    @Test
    fun `reservation ledger prevents over-allocation and idempotently releases`() {
        val ledger = ReservationLedger()
        assertEquals(10, ledger.reserve("j1", "minecraft:iron_ingot", 10, 12))
        assertEquals(2, ledger.reserve("j2", "minecraft:iron_ingot", 5, 12))
        assertEquals(10, ledger.reservedByOthers("j2", "minecraft:iron_ingot"))
        assertEquals(2, ledger.reservedByOthers("j1", "minecraft:iron_ingot"))
        assertEquals(
            mapOf("minecraft:iron_ingot" to 10, "minecraft:oak_planks" to 4),
            ledger.availableForJob("j1", mapOf("minecraft:iron_ingot" to 12, "minecraft:oak_planks" to 4))
        )
        assertEquals(
            mapOf("minecraft:iron_ingot" to 2),
            ledger.availableForJob("j2", mapOf("minecraft:iron_ingot" to 12))
        )

        // Updating j1 replaces j1's own reservation without double counting
        assertEquals(6, ledger.reserve("j1", "minecraft:iron_ingot", 6, 12))
        assertEquals(6, ledger.reservedByOthers("j2", "minecraft:iron_ingot"))

        // Never returns negative when confirmed stock drops below others' reservations
        assertEquals(0, ledger.reserve("j3", "minecraft:iron_ingot", 3, 4))
        assertEquals(0, ledger.availableForJob("j3", mapOf("minecraft:iron_ingot" to 4))["minecraft:iron_ingot"])

        // Release is idempotent
        ledger.release("j1")
        ledger.release("j1")
        assertEquals(0, ledger.reservedByOthers("j2", "minecraft:iron_ingot"))
        assertEquals(12, ledger.availableForJob("j2", mapOf("minecraft:iron_ingot" to 12))["minecraft:iron_ingot"])
    }

    @Test
    fun `reservation ledger stays consistent under concurrent reserves`() {
        val ledger = ReservationLedger()
        val threads = 16
        val stock = 10
        val pool = Executors.newFixedThreadPool(threads)
        val ready = CountDownLatch(threads)
        val go = CountDownLatch(1)
        val done = CountDownLatch(threads)
        val totalGranted = AtomicInteger(0)
        try {
            repeat(threads) { idx ->
                pool.submit {
                    ready.countDown()
                    go.await()
                    totalGranted.addAndGet(ledger.reserve("job-$idx", "minecraft:diamond", 2, stock))
                    done.countDown()
                }
            }
            ready.await()
            go.countDown()
            done.await()
            assertEquals(stock, totalGranted.get())
        } finally {
            pool.shutdownNow()
        }
    }

    @Test
    fun `computeGap separates collection need from owner confirmed delivery and respects sourceRestricted`() {
        val alreadyHeld = ReservationLedger.computeGap(
            requested = 20,
            availableUnreserved = 20,
            sourceRestricted = false,
            ownerConfirmedDelivered = 0
        )
        assertEquals(DeliveryGap(stillNeededToCollect = 0, ownerConfirmedDelivered = 0, deliveryRemaining = 20), alreadyHeld)

        val partialAvailable = ReservationLedger.computeGap(
            requested = 20,
            availableUnreserved = 8,
            sourceRestricted = false,
            ownerConfirmedDelivered = 0
        )
        assertEquals(DeliveryGap(stillNeededToCollect = 12, ownerConfirmedDelivered = 0, deliveryRemaining = 20), partialAvailable)

        val restricted = ReservationLedger.computeGap(
            requested = 20,
            availableUnreserved = 20,
            sourceRestricted = true,
            ownerConfirmedDelivered = 0
        )
        assertEquals(DeliveryGap(stillNeededToCollect = 20, ownerConfirmedDelivered = 0, deliveryRemaining = 20), restricted)

        val partialDelivered = ReservationLedger.computeGap(
            requested = 20,
            availableUnreserved = 0,
            sourceRestricted = false,
            ownerConfirmedDelivered = 7
        )
        assertEquals(DeliveryGap(stillNeededToCollect = 20, ownerConfirmedDelivered = 7, deliveryRemaining = 13), partialDelivered)
    }

    @Test
    fun `item matcher enforces exact IDs, supports tags, and never excludes special items`() {
        val tags = mapOf(
            "minecraft:oak_planks" to setOf("minecraft:planks"),
            "minecraft:spruce_planks" to setOf("#Minecraft:Planks"),
            "minecraft:diamond_pickaxe" to setOf("minecraft:pickaxes")
        )
        assertTrue(ItemMatcher.isTagSpec("#minecraft:planks"))
        assertTrue(ItemMatcher.isTagSpec("tag:minecraft:planks"))
        assertTrue(ItemMatcher.isTagSpec("TAG:minecraft:planks"))
        assertFalse(ItemMatcher.isTagSpec("minecraft:oak_planks"))
        assertFalse(ItemMatcher.isTagSpec("  "))

        assertEquals("minecraft:planks", ItemMatcher.normalizeTag("#minecraft:planks"))
        assertEquals("minecraft:planks", ItemMatcher.normalizeTag("tag:minecraft:planks"))
        assertEquals("minecraft:planks", ItemMatcher.normalizeTag("TAG:#Minecraft:Planks"))

        // Exact ID never substitutes variants sharing a tag
        assertTrue(ItemMatcher.matches("minecraft:oak_planks", "minecraft:oak_planks", tags))
        assertFalse(ItemMatcher.matches("minecraft:oak_planks", "minecraft:spruce_planks", tags))

        // Generic tags match across variants
        assertTrue(ItemMatcher.matches("#minecraft:planks", "minecraft:oak_planks", tags))
        assertTrue(ItemMatcher.matches("tag:minecraft:planks", "minecraft:spruce_planks", tags))
        assertFalse(ItemMatcher.matches("#minecraft:planks", "minecraft:stone", tags))

        // No special-item exclusion (named/enchanted/rare tools match strictly by ID or tag)
        assertTrue(ItemMatcher.matches("minecraft:diamond_pickaxe", "minecraft:diamond_pickaxe", tags))
        assertTrue(ItemMatcher.matches("#minecraft:pickaxes", "minecraft:diamond_pickaxe", tags))

        val counts = mapOf(
            "minecraft:oak_planks" to 3,
            "minecraft:spruce_planks" to 5,
            "minecraft:stone" to 9,
            "minecraft:birch_planks" to -2
        )
        assertEquals(3, ItemMatcher.countMatching("minecraft:oak_planks", counts, tags))
        assertEquals(8, ItemMatcher.countMatching("#minecraft:planks", counts, tags))
        assertEquals(8, ItemMatcher.countMatching("tag:minecraft:planks", counts, tags))
    }

    @Test
    fun `plan engine delegates allowlist and validation to ActionRegistry and keeps nesting limits`() {
        for (type in ActionRegistry.allTypes()) {
            assertTrue(PlanEngine.isAllowedStepType(type), "Expected '$type' to be allowed")
        }
        assertFalse(PlanEngine.isAllowedStepType("unknown_action"))
        assertFalse(PlanEngine.isAllowedStepType(null))

        val validStage4Steps = listOf(
            step("mc", "menu_click", slotIndex = 0, button = 0, clickType = "PICKUP"),
            step("bb", "break_block", targetPos = BlockPosDto(1, 64, 0)),
            step("pb", "place_block", targetPos = BlockPosDto(1, 65, 0), face = "up", hand = "main_hand"),
            step("ub", "use_block", targetPos = BlockPosDto(2, 64, 0), face = "north", hand = "off_hand"),
            step("sh", "select_hotbar", hotbarSlot = 8),
            step("ui", "use_item", hand = "main_hand"),
            step("tt", "transfer_item", direction = "take", itemTag = "#minecraft:planks", count = 4)
        )
        assertNull(PlanEngine.validateSteps(validStage4Steps))

        assertNotNull(PlanEngine.validateSteps(listOf(step("mc-bad", "menu_click", slotIndex = -1))))
        assertNotNull(PlanEngine.validateSteps(listOf(step("bb-bad", "break_block"))))
        assertNotNull(PlanEngine.validateSteps(listOf(step("pb-bad", "place_block", targetPos = BlockPosDto(0, 0, 0), face = "diag"))))
        assertNotNull(PlanEngine.validateSteps(listOf(step("sh-bad", "select_hotbar", hotbarSlot = 9))))
        assertNotNull(PlanEngine.validateSteps(listOf(step("ui-bad", "use_item", hand = "left"))))
        assertNotNull(PlanEngine.validateSteps(listOf(step("loop-empty", "loop", bodySteps = emptyList(), maxIterations = 2))))
        assertNotNull(PlanEngine.validateSteps(listOf(step("loop-big", "loop", bodySteps = listOf(step("w", "wait", ticks = 1)), maxIterations = 51))))

        // Depth 6 allowed; depth 7 rejected
        var depth6 = step("leaf", "wait", ticks = 1)
        repeat(6) { i -> depth6 = step("l$i", "loop", bodySteps = listOf(depth6), maxIterations = 1) }
        assertNull(PlanEngine.validateSteps(listOf(depth6)))
        val depth7 = step("l6", "loop", bodySteps = listOf(depth6), maxIterations = 1)
        assertNotNull(PlanEngine.validateSteps(listOf(depth7)))
    }

    @Test
    fun `ambiguous slot pauses non-resumably and clears awaiting op`() {
        val steps = listOf(step("mc", "menu_click", slotIndex = 0, clickType = "PICKUP"))
        val init = PlanState.createInitial("j-amb", "r-amb", "w1", "ambiguous", PlanBudgetDto.defaults(), steps)
        val dispatched = PlanEngine.tick(init, tickInput(currentTick = 10L))
        assertTrue(dispatched.decision is PlanDecision.IssueAction)

        val paused = PlanEngine.tick(
            dispatched.state.copy(awaitingOpId = "op-amb", awaitingStepIndex = 0),
            tickInput(
                currentTick = 11L,
                stepExecStatus = StepExecutionStatus.AMBIGUOUS_SLOT,
                stepExecDetail = "multiple matching slots",
                lastStepOpId = "op-amb"
            )
        )
        assertEquals(JobStatus.PAUSED, paused.state.status)
        assertEquals(PauseReason.AMBIGUOUS_SLOT, paused.state.pauseReason)
        assertFalse(paused.state.resumableOnReceiptConfirmation)
        assertNull(paused.state.awaitingOpId)
        assertEquals(-1, paused.state.awaitingStepIndex)
        assertTrue(paused.decision is PlanDecision.Pause)
    }

    @Test
    fun `break and place budgets pause when exhausted and cap by external remaining only with activeJobId`() {
        // Default zero budget blocks break_block and place_block immediately
        val zeroBreak = PlanState.createInitial(
            "j-zb", "r-zb", "w1", "zero break", PlanBudgetDto.defaults(),
            listOf(step("b1", "break_block", targetPos = BlockPosDto(1, 64, 0)))
        )
        val zeroBreakOut = PlanEngine.tick(zeroBreak, tickInput())
        assertEquals(JobStatus.PAUSED, zeroBreakOut.state.status)
        assertEquals(PauseReason.BUDGET_EXHAUSTED, zeroBreakOut.state.pauseReason)
        assertTrue(zeroBreakOut.decision is PlanDecision.Pause)

        val zeroPlace = PlanState.createInitial(
            "j-zp", "r-zp", "w1", "zero place", PlanBudgetDto.defaults(),
            listOf(step("p1", "place_block", targetPos = BlockPosDto(1, 65, 0), face = "up"))
        )
        val zeroPlaceOut = PlanEngine.tick(zeroPlace, tickInput())
        assertEquals(JobStatus.PAUSED, zeroPlaceOut.state.status)
        assertEquals(PauseReason.BUDGET_EXHAUSTED, zeroPlaceOut.state.pauseReason)

        // Finite breakBudget=2 works with activeJobId=null even when input.remainingBreakBudget defaults to 0
        val breakPlan = PlanState.createInitial(
            "j-b", "r-b", "w1", "break two", PlanBudgetDto(64, 2400, 10, 2, 0),
            listOf(
                step("b1", "break_block", targetPos = BlockPosDto(1, 64, 0)),
                step("b2", "break_block", targetPos = BlockPosDto(2, 64, 0)),
                step("b3", "break_block", targetPos = BlockPosDto(3, 64, 0))
            )
        )
        val b1Start = PlanEngine.tick(breakPlan, tickInput(currentTick = 1L))
        assertTrue(b1Start.decision is PlanDecision.IssueAction)
        assertEquals(1, b1Start.state.breakBudgetUsed)
        val b1Done = PlanEngine.tick(b1Start.state, tickInput(currentTick = 2L, stepExecStatus = StepExecutionStatus.SUCCEEDED))
        val b2Start = PlanEngine.tick(b1Done.state, tickInput(currentTick = 3L))
        assertTrue(b2Start.decision is PlanDecision.IssueAction)
        assertEquals(2, b2Start.state.breakBudgetUsed)
        val b2Done = PlanEngine.tick(b2Start.state, tickInput(currentTick = 4L, stepExecStatus = StepExecutionStatus.SUCCEEDED))
        val b3Blocked = PlanEngine.tick(b2Done.state, tickInput(currentTick = 5L))
        assertEquals(JobStatus.PAUSED, b3Blocked.state.status)
        assertEquals(PauseReason.BUDGET_EXHAUSTED, b3Blocked.state.pauseReason)
        assertEquals(2, b3Blocked.state.breakBudgetUsed)

        // activeJobId != null caps by input.remainingBreakBudget and does not exceed plan's own placeBudget
        val extCap = PlanEngine.tick(
            PlanState.createInitial(
                "j-cap", "r-cap", "w1", "ext cap", PlanBudgetDto(64, 2400, 10, 3, 1),
                listOf(step("b1", "break_block", targetPos = BlockPosDto(1, 64, 0)))
            ),
            tickInput(activeJobId = "j-cap", remainingBreakBudget = 0)
        )
        assertEquals(JobStatus.PAUSED, extCap.state.status)
        assertEquals(PauseReason.BUDGET_EXHAUSTED, extCap.state.pauseReason)

        val placePlan = PlanState.createInitial(
            "j-p", "r-p", "w1", "place cap", PlanBudgetDto(64, 2400, 10, 0, 1),
            listOf(
                step("p1", "place_block", targetPos = BlockPosDto(1, 65, 0), face = "up"),
                step("p2", "place_block", targetPos = BlockPosDto(2, 65, 0), face = "up")
            )
        )
        val p1Start = PlanEngine.tick(placePlan, tickInput(currentTick = 1L, activeJobId = "j-p", remainingPlaceBudget = 5))
        assertTrue(p1Start.decision is PlanDecision.IssueAction)
        assertEquals(1, p1Start.state.placeBudgetUsed)
        val p1Done = PlanEngine.tick(p1Start.state, tickInput(currentTick = 2L, stepExecStatus = StepExecutionStatus.SUCCEEDED, activeJobId = "j-p", remainingPlaceBudget = 5))
        val p2Blocked = PlanEngine.tick(p1Done.state, tickInput(currentTick = 3L, activeJobId = "j-p", remainingPlaceBudget = 5))
        assertEquals(JobStatus.PAUSED, p2Blocked.state.status)
        assertEquals(PauseReason.BUDGET_EXHAUSTED, p2Blocked.state.pauseReason)
    }

    @Test
    fun `shortagePolicy defaults to deliver_available and respects explicit allowPartial precedence`() {
        assertTrue(PlanEngine.shouldAllowPartial(step("s1", "transfer_item", itemId = "minecraft:iron_ingot", count = 10)))
        assertTrue(PlanEngine.shouldAllowPartial(step("s2", "transfer_item", itemId = "minecraft:iron_ingot", count = 10, shortagePolicy = "deliver_available")))
        assertFalse(PlanEngine.shouldAllowPartial(step("s3", "transfer_item", itemId = "minecraft:iron_ingot", count = 10, shortagePolicy = "require_full")))
        assertFalse(PlanEngine.shouldAllowPartial(step("s4", "transfer_item", itemId = "minecraft:iron_ingot", count = 10, shortagePolicy = " REQUIRE_FULL ")))
        assertTrue(PlanEngine.shouldAllowPartial(step("s5", "transfer_item", itemId = "minecraft:iron_ingot", count = 10, allowPartial = true, shortagePolicy = "require_full")))
        assertFalse(PlanEngine.shouldAllowPartial(step("s6", "transfer_item", itemId = "minecraft:iron_ingot", count = 10, allowPartial = false, shortagePolicy = "deliver_available")))

        // Default null allowPartial + null shortagePolicy resumes partial transfer with deficit reported
        val defaultPaused = pauseOnUnknown(
            listOf(
                step("t1", "transfer_item", direction = "take", itemId = "minecraft:iron_ingot", count = 20),
                step("w", "wait", ticks = 1)
            ),
            "op-def", "take", 20
        )
        val defaultResumed = PlanEngine.tick(defaultPaused, tickInput(currentTick = 14L, latestReceipt = confirmedTakeReceipt("op-def", "t1", 20, 7)))
        assertEquals(JobStatus.RUNNING, defaultResumed.state.status)
        assertEquals(1, defaultResumed.state.stepIndex)
        assertTrue(defaultResumed.state.detail.contains("deficit=13"))

        // require_full pauses with INSUFFICIENT_STOCK and deficit reported
        val strictPaused = pauseOnUnknown(
            listOf(
                step("t2", "transfer_item", direction = "take", itemId = "minecraft:iron_ingot", count = 20, shortagePolicy = "require_full"),
                step("w", "wait", ticks = 1)
            ),
            "op-strict", "take", 20
        )
        val strictOut = PlanEngine.tick(strictPaused, tickInput(currentTick = 14L, latestReceipt = confirmedTakeReceipt("op-strict", "t2", 20, 7)))
        assertEquals(JobStatus.PAUSED, strictOut.state.status)
        assertEquals(PauseReason.INSUFFICIENT_STOCK, strictOut.state.pauseReason)
        assertTrue(strictOut.state.detail.contains("deficit=13"))
    }

    @Test
    fun `branch has_item condition uses ItemMatcher and unreservedInventoryCounts`() {
        val tags = mapOf(
            "minecraft:oak_planks" to setOf("minecraft:planks"),
            "minecraft:spruce_planks" to setOf("minecraft:planks")
        )
        val thenStep = step("then_s", "wait", ticks = 1)
        val elseStep = step("else_s", "wait", ticks = 1)

        // Exact ID ignores spruce_planks and checks unreserved counts, not raw companionInventoryCounts
        val exactBranch = PlanState.createInitial(
            "j-ex", "r-ex", "w1", "exact", PlanBudgetDto.defaults(),
            listOf(step("b", "branch", condition = "has_item:minecraft:oak_planks:2", thenSteps = listOf(thenStep), elseSteps = listOf(elseStep)))
        )
        val exactElse = PlanEngine.tick(
            exactBranch,
            tickInput(
                companionInventoryCounts = mapOf("minecraft:oak_planks" to 4, "minecraft:spruce_planks" to 4),
                unreservedInventoryCounts = mapOf("minecraft:oak_planks" to 1, "minecraft:spruce_planks" to 4),
                companionItemTags = tags
            )
        )
        assertEquals("branch_else_b", exactElse.decision.ruleName)

        // Hash tag with minCount sums across matching unreserved variants
        val hashBranch = PlanState.createInitial(
            "j-ht", "r-ht", "w1", "hash tag", PlanBudgetDto.defaults(),
            listOf(step("b", "branch", condition = "has_item:#minecraft:planks:5", thenSteps = listOf(thenStep), elseSteps = listOf(elseStep)))
        )
        val hashThen = PlanEngine.tick(
            hashBranch,
            tickInput(
                companionInventoryCounts = mapOf("minecraft:oak_planks" to 10),
                unreservedInventoryCounts = mapOf("minecraft:oak_planks" to 2, "minecraft:spruce_planks" to 3),
                companionItemTags = tags
            )
        )
        assertEquals("branch_then_b", hashThen.decision.ruleName)

        // tag: prefix with minCount
        val tagPrefixBranch = PlanState.createInitial(
            "j-tp", "r-tp", "w1", "tag prefix", PlanBudgetDto.defaults(),
            listOf(step("b", "branch", condition = "has_item:tag:minecraft:planks:5", thenSteps = listOf(thenStep), elseSteps = listOf(elseStep)))
        )
        val tagPrefixThen = PlanEngine.tick(
            tagPrefixBranch,
            tickInput(
                unreservedInventoryCounts = mapOf("minecraft:oak_planks" to 2, "minecraft:spruce_planks" to 3),
                companionItemTags = tags
            )
        )
        assertEquals("branch_then_b", tagPrefixThen.decision.ruleName)

        // Malformed condition pauses UNKNOWN_EFFECTS instead of evaluating false
        val badBranch = PlanState.createInitial(
            "j-bad", "r-bad", "w1", "bad cond", PlanBudgetDto.defaults(),
            listOf(step("b", "branch", condition = "has_item:#minecraft:planks:nope", thenSteps = listOf(thenStep), elseSteps = listOf(elseStep)))
        )
        val badOut = PlanEngine.tick(badBranch, tickInput(companionItemTags = tags))
        assertEquals(JobStatus.PAUSED, badOut.state.status)
        assertEquals(PauseReason.UNKNOWN_EFFECTS, badOut.state.pauseReason)
    }

    @Test
    fun `computeDeliveryGap and late delivery pause report confirmedDeliveredForJob without masking step deficit`() {
        val tags = mapOf("minecraft:oak_planks" to setOf("minecraft:planks"))
        val deliverStep = step("d1", "deliver_to_owner", itemTag = "#minecraft:planks", count = 20, sourceRestricted = false)
        val gap = PlanEngine.computeDeliveryGap(
            deliverStep,
            tickInput(
                unreservedInventoryCounts = mapOf("minecraft:oak_planks" to 20),
                companionItemTags = tags,
                confirmedDeliveredForJob = 0
            )
        )
        assertEquals(DeliveryGap(stillNeededToCollect = 0, ownerConfirmedDelivered = 0, deliveryRemaining = 20), gap)

        val paused = pauseOnUnknown(
            listOf(step("d2", "deliver_to_owner", itemId = "minecraft:iron_ingot", count = 10)),
            "op-d", "deliver", 10
        )
        val unconfirmed = PlanEngine.tick(
            paused,
            tickInput(
                currentTick = 14L,
                latestReceipt = confirmedDeliveryReceipt("op-d", "d2", 10, 4),
                confirmedDeliveredForJob = 6
            )
        )
        assertEquals(JobStatus.PAUSED, unconfirmed.state.status)
        assertEquals(PauseReason.DELIVERY_UNCONFIRMED, unconfirmed.state.pauseReason)
        assertTrue(unconfirmed.state.detail.contains("jobConfirmedDelivered=6"))
        assertTrue(unconfirmed.state.detail.contains("deliveryRemaining=4"))
    }

    @Test
    fun `R7 resolveConcreteAllocations enforces exact IDs, sorted tag allocation, and never excludes special items`() {
        val tags = mapOf(
            "minecraft:oak_log" to setOf("minecraft:logs"),
            "minecraft:birch_log" to setOf("#minecraft:logs"),
            "minecraft:spruce_log" to setOf("minecraft:logs"),
            "minecraft:stone" to setOf("minecraft:stone")
        )
        val counts = linkedMapOf(
            "minecraft:spruce_log" to 3,
            "minecraft:oak_log" to 2,
            "minecraft:birch_log" to 4,
            "minecraft:stone" to 10
        )

        // Exact ID never substitutes variants sharing a tag
        assertEquals(
            listOf(ItemAllocation("minecraft:oak_log", 2)),
            ItemMatcher.resolveConcreteAllocations("minecraft:oak_log", "minecraft:logs", counts, tags, 5)
        )
        assertEquals(
            emptyList<ItemAllocation>(),
            ItemMatcher.resolveConcreteAllocations("minecraft:jungle_log", "minecraft:logs", counts, tags, 2)
        )

        // Tag selection is deterministic (sorted by item ID) and supports bare, #, and tag: specs
        val expectedSorted = listOf(
            ItemAllocation("minecraft:birch_log", 4),
            ItemAllocation("minecraft:oak_log", 1)
        )
        assertEquals(expectedSorted, ItemMatcher.resolveConcreteAllocations(null, "minecraft:logs", counts, tags, 5))
        assertEquals(expectedSorted, ItemMatcher.resolveConcreteAllocations("", "#minecraft:logs", counts, tags, 5))
        assertEquals(expectedSorted, ItemMatcher.resolveConcreteAllocations(" ", "tag:minecraft:logs", counts, tags, 5))

        // Non-positive requested count or empty stock returns empty
        assertEquals(emptyList<ItemAllocation>(), ItemMatcher.resolveConcreteAllocations(null, "minecraft:logs", counts, tags, 0))
        assertEquals(emptyList<ItemAllocation>(), ItemMatcher.resolveConcreteAllocations(null, "minecraft:logs", emptyMap(), tags, 5))
    }

    @Test
    fun `R8 availableForJob deducts pending outgoing counts and computeGap matches 20-12-4 contract`() {
        val ledger = ReservationLedger()
        ledger.reserve("job-a", "minecraft:iron_ingot", 4, 12)
        val stock = mapOf("minecraft:iron_ingot" to 12, "minecraft:bread" to 5)

        // 2-arg overload delegates cleanly with empty pending outgoing map
        assertEquals(
            mapOf("minecraft:iron_ingot" to 8, "minecraft:bread" to 5),
            ledger.availableForJob("job-b", stock)
        )
        // 3-arg overload additionally deducts pending outgoing counts
        assertEquals(
            mapOf("minecraft:iron_ingot" to 5, "minecraft:bread" to 0),
            ledger.availableForJob("job-b", stock, mapOf("minecraft:iron_ingot" to 3, "minecraft:bread" to 7))
        )

        // Target 20 / own 12 / other reserved 4 -> available 8 -> need 12; sourceRestricted=true -> need 20
        val availableForB = ledger.availableForJob("job-b", stock)["minecraft:iron_ingot"]!!
        assertEquals(
            DeliveryGap(stillNeededToCollect = 12, ownerConfirmedDelivered = 0, deliveryRemaining = 20),
            ReservationLedger.computeGap(20, availableForB, false, 0)
        )
        assertEquals(
            DeliveryGap(stillNeededToCollect = 20, ownerConfirmedDelivered = 0, deliveryRemaining = 20),
            ReservationLedger.computeGap(20, availableForB, true, 0)
        )
    }

    @Test
    fun `R8 and R7 dispatchActionStep blocks reserved zero stock, enforces require_full, caps partial, and resolves tags`() {
        val deliverOne = step("d1", "deliver_to_owner", itemId = "minecraft:iron_ingot", count = 1)
        val dropOne = step("dr1", "drop_item", itemId = "minecraft:iron_ingot", count = 1)
        val putOne = step("p1", "transfer_item", targetPos = BlockPosDto(2, 64, 0), direction = "put", itemId = "minecraft:iron_ingot", count = 1)

        // Job A reserved sole iron ingot -> job B has unreserved=emptyMap while companion holds 1 -> PAUSED INSUFFICIENT_STOCK
        for (st in listOf(deliverOne, dropOne, putOne)) {
            val init = PlanState.createInitial("job-b", "r-b-${st.id}", "w1", "spend", PlanBudgetDto.defaults(), listOf(st))
            val out = PlanEngine.tick(
                init,
                tickInput(
                    companionInventoryCounts = mapOf("minecraft:iron_ingot" to 1),
                    unreservedInventoryCounts = emptyMap(),
                    activeJobId = "job-b"
                )
            )
            assertEquals(JobStatus.PAUSED, out.state.status, "Expected pause for ${st.type}")
            assertEquals(PauseReason.INSUFFICIENT_STOCK, out.state.pauseReason, "Expected INSUFFICIENT_STOCK for ${st.type}")
            assertFalse(out.decision is PlanDecision.IssueAction, "Must not issue ${st.type} with 0 unreserved stock")
        }

        // Only 7 available for request of 20:
        // require_full / allowPartial=false -> PAUSED INSUFFICIENT_STOCK (no early delivery)
        val strict = step("d-strict", "deliver_to_owner", itemId = "minecraft:iron_ingot", count = 20, shortagePolicy = "require_full")
        val strictOut = PlanEngine.tick(
            PlanState.createInitial("j-s", "r-s", "w1", "strict", PlanBudgetDto.defaults(), listOf(strict)),
            tickInput(unreservedInventoryCounts = mapOf("minecraft:iron_ingot" to 7), activeJobId = "j-s")
        )
        assertEquals(JobStatus.PAUSED, strictOut.state.status)
        assertEquals(PauseReason.INSUFFICIENT_STOCK, strictOut.state.pauseReason)
        assertTrue(strictOut.state.detail.contains("deficit=13"))

        val explicitNoPartial = step("d-np", "deliver_to_owner", itemId = "minecraft:iron_ingot", count = 20, allowPartial = false)
        val npOut = PlanEngine.tick(
            PlanState.createInitial("j-np", "r-np", "w1", "np", PlanBudgetDto.defaults(), listOf(explicitNoPartial)),
            tickInput(unreservedInventoryCounts = mapOf("minecraft:iron_ingot" to 7), activeJobId = "j-np")
        )
        assertEquals(JobStatus.PAUSED, npOut.state.status)
        assertEquals(PauseReason.INSUFFICIENT_STOCK, npOut.state.pauseReason)

        // Default partial -> cap dispatched count to 7 and report deficit=13
        val partial = step("d-part", "deliver_to_owner", itemId = "minecraft:iron_ingot", count = 20)
        val partialOut = PlanEngine.tick(
            PlanState.createInitial("j-p", "r-p", "w1", "part", PlanBudgetDto.defaults(), listOf(partial)),
            tickInput(unreservedInventoryCounts = mapOf("minecraft:iron_ingot" to 7), activeJobId = "j-p")
        )
        val partialIssue = partialOut.decision as PlanDecision.IssueAction
        assertEquals(7, partialIssue.step.count())
        assertTrue(partialOut.state.detail.contains("deficit=13"))

        // Tag-only deliver_to_owner with bare "minecraft:logs" resolves deterministically into concrete itemIds
        val tags = mapOf(
            "minecraft:oak_log" to setOf("minecraft:logs"),
            "minecraft:birch_log" to setOf("minecraft:logs")
        )
        val tagDeliver = step("dt", "deliver_to_owner", itemTag = "minecraft:logs", count = 5)
        val tagState0 = PlanState.createInitial("j-tag", "r-tag", "w1", "tag", PlanBudgetDto.defaults(), listOf(tagDeliver))
        val tagOut1 = PlanEngine.tick(
            tagState0,
            tickInput(
                unreservedInventoryCounts = mapOf("minecraft:oak_log" to 3, "minecraft:birch_log" to 2),
                companionItemTags = tags,
                activeJobId = "j-tag"
            )
        )
        val issue1 = tagOut1.decision as PlanDecision.IssueAction
        assertEquals("minecraft:birch_log", issue1.step.itemId())
        assertEquals(2, issue1.step.count())
        assertEquals(2, tagOut1.state.steps.size)
        assertEquals("minecraft:oak_log", tagOut1.state.steps[1].itemId())
        assertEquals(3, tagOut1.state.steps[1].count())
    }

    @Test
    fun `BUDGET_EXHAUSTED step execution status pauses with BUDGET_EXHAUSTED reason`() {
        val useStep = step("u0", "use_block", targetPos = BlockPosDto(2, 64, 0), face = "north", hand = "main_hand")
        val started = PlanState.createInitial("j-b", "r-b", "w1", "budget", PlanBudgetDto.defaults(), listOf(useStep))
            .copy(status = JobStatus.RUNNING, stepStarted = true, stepStartTick = 10L)
        val out = PlanEngine.tick(
            started,
            tickInput(
                currentTick = 11L,
                stepExecStatus = StepExecutionStatus.BUDGET_EXHAUSTED,
                stepExecDetail = "place_budget exhausted (remaining=0) for use_block with placement side-effect",
                activeJobId = "j-b"
            )
        )
        assertEquals(JobStatus.PAUSED, out.state.status)
        assertEquals(PauseReason.BUDGET_EXHAUSTED, out.state.pauseReason)
        assertTrue(out.decision is PlanDecision.Pause)
        assertEquals("pause_budget_exhausted_u0", out.decision.ruleName)
    }

    private fun runInstantLookAtScenario(
        steps: List<PlanStepDto>,
        budget: PlanBudgetDto = PlanBudgetDto.defaults(),
        allowBoundedHandoff: Boolean
    ): Pair<PlanState, List<Long>> {
        var state = PlanState.createInitial("j-look", "r-look", "w1", "look sequence", budget, steps)
        var tick = 1L
        var execStatus = StepExecutionStatus.IDLE
        val issuedTicks = mutableListOf<Long>()
        while (!state.status.isTerminal() && state.status != JobStatus.PAUSED && state.status != JobStatus.BLOCKED && tick <= 50L) {
            val out = PlanEngine.tick(
                state,
                tickInput(
                    currentTick = tick,
                    stepExecStatus = execStatus,
                    allowBoundedHandoff = allowBoundedHandoff
                )
            )
            state = out.state
            execStatus = if (out.decision is PlanDecision.IssueAction) {
                issuedTicks.add(tick)
                StepExecutionStatus.SUCCEEDED
            } else {
                StepExecutionStatus.IDLE
            }
            tick++
        }
        return state to issuedTicks
    }

    @Test
    fun `bounded handoff executes 12 consecutive independent look_at steps in 13 ticks instead of 24`() {
        val steps = (0 until 12).map { i -> step("look_$i", "look_at", targetPos = BlockPosDto(i, 64, 0)) }

        val (baselineState, baselineIssued) = runInstantLookAtScenario(steps, allowBoundedHandoff = false)
        assertEquals(JobStatus.COMPLETED, baselineState.status)
        assertEquals((1L..23L step 2).toList(), baselineIssued)
        assertEquals(24, baselineState.ticksElapsed)
        assertEquals(12, baselineState.completedSteps)
        assertEquals(12, baselineState.executedActionCount)

        val (handoffState, handoffIssued) = runInstantLookAtScenario(steps, allowBoundedHandoff = true)
        assertEquals(JobStatus.COMPLETED, handoffState.status)
        assertEquals((1L..12L).toList(), handoffIssued)
        assertEquals(13, handoffState.ticksElapsed)
        assertEquals(12, handoffState.completedSteps)
        assertEquals(12, handoffState.executedActionCount)

        // Verify single-tick feedback consumption and single ticksElapsed increment on handoff
        val init = PlanState.createInitial("j-trace", "r-trace", "w1", "trace", PlanBudgetDto.defaults(), steps.take(3))
        val t1 = PlanEngine.tick(init, tickInput(currentTick = 1L, allowBoundedHandoff = true))
        assertEquals(0, (t1.decision as PlanDecision.IssueAction).stepIndex)
        assertEquals(1, t1.state.ticksElapsed)
        val t2 = PlanEngine.tick(t1.state, tickInput(currentTick = 2L, stepExecStatus = StepExecutionStatus.SUCCEEDED, allowBoundedHandoff = true))
        val t2Issue = t2.decision as PlanDecision.IssueAction
        assertEquals(1, t2Issue.stepIndex)
        assertEquals("look_1", t2Issue.step.id())
        assertEquals(2, t2.state.ticksElapsed)
        assertEquals(1, t2.state.completedSteps)
        assertEquals(2, t2.state.executedActionCount)
        assertEquals(listOf("dispatch_look_at_look_0", "step_succeeded_look_0", "dispatch_look_at_look_1"), t2.state.recentDecisions)
        // Next tick with SUCCEEDED advances exactly one more boundary (step 1 -> step 2), never loops
        val t3 = PlanEngine.tick(t2.state, tickInput(currentTick = 3L, stepExecStatus = StepExecutionStatus.SUCCEEDED, allowBoundedHandoff = true))
        assertEquals(2, (t3.decision as PlanDecision.IssueAction).stepIndex)
        assertEquals(3, t3.state.ticksElapsed)
        assertEquals(2, t3.state.completedSteps)
        assertEquals(3, t3.state.executedActionCount)
    }

    @Test
    fun `bounded handoff refuses ineligible next step, from_step_ref, missing target, and writing prior step`() {
        val look0 = step("look_0", "look_at", targetPos = BlockPosDto(1, 64, 0))
        val look1 = step("look_1", "look_at", targetPos = BlockPosDto(2, 64, 0))

        // Step 2 = move_to keeps old timing (WaitTick at tick 2, IssueAction at tick 3)
        val moveSteps = listOf(look0, step("m1", "move_to", targetPos = BlockPosDto(3, 64, 0)))
        val m1 = PlanEngine.tick(PlanState.createInitial("j-m", "r-m", "w1", "m", PlanBudgetDto.defaults(), moveSteps), tickInput(currentTick = 1L, allowBoundedHandoff = true))
        val m2 = PlanEngine.tick(m1.state, tickInput(currentTick = 2L, stepExecStatus = StepExecutionStatus.SUCCEEDED, allowBoundedHandoff = true))
        assertEquals(PlanDecision.WaitTick("advance_next_step", "step_succeeded_look_0"), m2.decision)
        assertEquals(2, m2.state.ticksElapsed)
        assertEquals(1, m2.state.stepIndex)
        val m3 = PlanEngine.tick(m2.state, tickInput(currentTick = 3L, allowBoundedHandoff = true))
        assertEquals(1, (m3.decision as PlanDecision.IssueAction).stepIndex)
        assertEquals("move_to", (m3.decision as PlanDecision.IssueAction).step.type())
        assertEquals(3, m3.state.ticksElapsed)

        // Step 2 = look_at with fromStepRef, missing targetPos, or wait -> refused
        val blockedNextSteps = listOf(
            step("ref_look", "look_at", fromStepRef = "look_0.pos"),
            step("no_target", "look_at", targetPos = null),
            step("w1", "wait", ticks = 2),
            step("b1", "break_block", targetPos = BlockPosDto(2, 64, 0))
        )
        for (next in blockedNextSteps) {
            val init = PlanState.createInitial("j-${next.id}", "r-${next.id}", "w1", "g", PlanBudgetDto(64, 2400, 10, 2, 2), listOf(look0, next))
            val t1 = PlanEngine.tick(init, tickInput(currentTick = 1L, allowBoundedHandoff = true))
            val t2 = PlanEngine.tick(t1.state, tickInput(currentTick = 2L, stepExecStatus = StepExecutionStatus.SUCCEEDED, allowBoundedHandoff = true))
            assertTrue(t2.decision is PlanDecision.WaitTick, "Expected WaitTick for next=${next.id}")
            assertEquals("advance_next_step", (t2.decision as PlanDecision.WaitTick).reason)
            assertFalse(t2.state.stepStarted)
            assertEquals(1, t2.state.executedActionCount)
        }

        // Prior writing step (break_block) -> look_at refuses fast handoff even when flag is true
        val breakThenLook = listOf(step("b0", "break_block", targetPos = BlockPosDto(1, 64, 0)), look1)
        val bInit = PlanState.createInitial("j-bl", "r-bl", "w1", "bl", PlanBudgetDto(64, 2400, 10, 2, 0), breakThenLook)
        val b1 = PlanEngine.tick(bInit, tickInput(currentTick = 1L, allowBoundedHandoff = true))
        val b2 = PlanEngine.tick(b1.state, tickInput(currentTick = 2L, stepExecStatus = StepExecutionStatus.SUCCEEDED, allowBoundedHandoff = true))
        assertEquals(PlanDecision.WaitTick("advance_next_step", "step_succeeded_b0"), b2.decision)
        assertFalse(b2.state.stepStarted)
    }

    @Test
    fun `bounded handoff refuses preemption, suspended menu, proposal, unknown effects, stop, death, and world change`() {
        val steps = listOf(
            step("look_0", "look_at", targetPos = BlockPosDto(1, 64, 0)),
            step("look_1", "look_at", targetPos = BlockPosDto(2, 64, 0))
        )
        val started = PlanEngine.tick(
            PlanState.createInitial("j-g", "r-g", "w1", "guards", PlanBudgetDto.defaults(), steps),
            tickInput(currentTick = 1L, allowBoundedHandoff = true)
        ).state

        val waitCases = listOf(
            "preemptionPending" to tickInput(currentTick = 2L, stepExecStatus = StepExecutionStatus.SUCCEEDED, preemptionPending = true, allowBoundedHandoff = true),
            "suspendedReceiptOpId" to tickInput(currentTick = 2L, stepExecStatus = StepExecutionStatus.SUCCEEDED, suspendedReceiptOpId = "op-menu-1", allowBoundedHandoff = true),
            "activeProposalId" to tickInput(currentTick = 2L, stepExecStatus = StepExecutionStatus.SUCCEEDED, activeProposalId = "prop-1", allowBoundedHandoff = true),
            "unknownReceiptNoCount" to tickInput(
                currentTick = 2L,
                stepExecStatus = StepExecutionStatus.SUCCEEDED,
                latestReceipt = JobReceiptView(EffectsState.UNKNOWN, EvidenceSource.MISSING, 0, 0, 0, 0, 0, 0, emptyList()),
                allowBoundedHandoff = true
            )
        )
        for ((label, input) in waitCases) {
            val out = PlanEngine.tick(started, input)
            assertEquals(PlanDecision.WaitTick("advance_next_step", "step_succeeded_look_0"), out.decision, label)
            assertEquals(1, out.state.executedActionCount, label)
            assertFalse(out.state.stepStarted, label)
        }

        // State-side pendingProposalId blocks handoff
        val withStateProp = PlanEngine.tick(
            started.copy(pendingProposalId = "prop-state"),
            tickInput(currentTick = 2L, stepExecStatus = StepExecutionStatus.SUCCEEDED, allowBoundedHandoff = true)
        )
        assertEquals(PlanDecision.WaitTick("advance_next_step", "step_succeeded_look_0"), withStateProp.decision)

        // UNKNOWN with pendingUnknownCount > 0 pauses UNKNOWN_EFFECTS instead of handoff
        val unknownPause = PlanEngine.tick(
            started,
            tickInput(
                currentTick = 2L,
                stepExecStatus = StepExecutionStatus.SUCCEEDED,
                latestReceipt = unknownReceiptFor("op-u", "look_0", "write", 1),
                allowBoundedHandoff = true
            )
        )
        assertEquals(JobStatus.PAUSED, unknownPause.state.status)
        assertEquals(PauseReason.UNKNOWN_EFFECTS, unknownPause.state.pauseReason)
        assertEquals(1, unknownPause.state.executedActionCount)

        // Stop, death, and world change immediately win before handoff
        val stopped = PlanEngine.tick(started, tickInput(currentTick = 2L, stopped = true, stepExecStatus = StepExecutionStatus.SUCCEEDED, allowBoundedHandoff = true))
        assertTrue(stopped.decision is PlanDecision.Stop)
        assertEquals(JobStatus.STOPPED, stopped.state.status)

        val dead = PlanEngine.tick(started, tickInput(currentTick = 2L, companionAlive = false, stepExecStatus = StepExecutionStatus.SUCCEEDED, allowBoundedHandoff = true))
        assertTrue(dead.decision is PlanDecision.Invalidate)
        assertEquals(JobStatus.INVALIDATED, dead.state.status)

        val worldChanged = PlanEngine.tick(started, tickInput(currentTick = 2L, worldId = "w2", stepExecStatus = StepExecutionStatus.SUCCEEDED, allowBoundedHandoff = true))
        assertTrue(worldChanged.decision is PlanDecision.Invalidate)
        assertEquals(JobStatus.INVALIDATED, worldChanged.state.status)
    }

    @Test
    fun `bounded handoff detects step cap at tick 2 without double-burning ticksElapsed and respects tick cap`() {
        val steps = listOf(
            step("look_0", "look_at", targetPos = BlockPosDto(1, 64, 0)),
            step("look_1", "look_at", targetPos = BlockPosDto(2, 64, 0))
        )

        // Step budget cap = 1: baseline pauses at tick 3 (ticksElapsed=3); handoff pauses at tick 2 (ticksElapsed=2)
        val stepCapBudget = PlanBudgetDto(1, 10, 10, 0, 0)
        val (baseStepCap, baseIssued) = runInstantLookAtScenario(steps, budget = stepCapBudget, allowBoundedHandoff = false)
        assertEquals(listOf(1L), baseIssued)
        assertEquals(JobStatus.PAUSED, baseStepCap.status)
        assertEquals(PauseReason.BUDGET_EXHAUSTED, baseStepCap.pauseReason)
        assertEquals("budget_steps_exhausted", baseStepCap.lastRule)
        assertEquals(3, baseStepCap.ticksElapsed)
        assertEquals(1, baseStepCap.executedActionCount)

        val (fastStepCap, fastIssued) = runInstantLookAtScenario(steps, budget = stepCapBudget, allowBoundedHandoff = true)
        assertEquals(listOf(1L), fastIssued)
        assertEquals(JobStatus.PAUSED, fastStepCap.status)
        assertEquals(PauseReason.BUDGET_EXHAUSTED, fastStepCap.pauseReason)
        assertEquals("budget_steps_exhausted", fastStepCap.lastRule)
        assertEquals(2, fastStepCap.ticksElapsed)
        assertEquals(1, fastStepCap.completedSteps)
        assertEquals(1, fastStepCap.executedActionCount)
        assertFalse(fastStepCap.stepStarted)

        // Tick budget cap = 2: refuse issuing look_1 at tick 2 (no remaining tick to observe it), then pause on tick 3
        val tickCapBudget = PlanBudgetDto(10, 2, 10, 0, 0)
        val init = PlanState.createInitial("j-tc", "r-tc", "w1", "tc", tickCapBudget, steps)
        val t1 = PlanEngine.tick(init, tickInput(currentTick = 1L, allowBoundedHandoff = true))
        assertTrue(t1.decision is PlanDecision.IssueAction)
        val t2 = PlanEngine.tick(t1.state, tickInput(currentTick = 2L, stepExecStatus = StepExecutionStatus.SUCCEEDED, allowBoundedHandoff = true))
        assertEquals(PlanDecision.WaitTick("advance_next_step", "step_succeeded_look_0"), t2.decision)
        assertEquals(2, t2.state.ticksElapsed)
        assertEquals(1, t2.state.executedActionCount)
        assertFalse(t2.state.stepStarted)
        val t3 = PlanEngine.tick(t2.state, tickInput(currentTick = 3L, allowBoundedHandoff = true))
        assertEquals(JobStatus.PAUSED, t3.state.status)
        assertEquals(PauseReason.BUDGET_EXHAUSTED, t3.state.pauseReason)
        assertEquals("budget_ticks_exhausted", t3.state.lastRule)
        assertEquals(3, t3.state.ticksElapsed)
        assertEquals(1, t3.state.executedActionCount)
    }

    @Test
    fun `C3 SKIPPABLE_TARGET_MISS with on_fail skip advances without confirmed output and blocks downstream from_step_ref`() {
        val steps = listOf(
            step("b1", "break_block", targetPos = BlockPosDto(1, 64, 0), onFail = "skip"),
            step("l2", "look_at", fromStepRef = "b1.pos")
        )
        val budget = PlanBudgetDto(16, 200, 10, 2, 0)
        val init = PlanState.createInitial("j-skip", "r-skip", "w1", "skip ref", budget, steps)
        val t1 = PlanEngine.tick(init, tickInput(currentTick = 1L))
        assertTrue(t1.decision is PlanDecision.IssueAction)

        val decoyOutput = mapOf("b1" to mapOf("pos" to "1,64,0", "item_id" to "minecraft:oak_log", "world_id" to "w1", "tick" to "2"))
        val t2 = PlanEngine.tick(
            t1.state,
            tickInput(
                currentTick = 2L,
                stepExecStatus = StepExecutionStatus.SKIPPABLE_TARGET_MISS,
                stepExecDetail = "target vanished before write",
                recentStepOutputs = decoyOutput
            )
        )
        assertEquals(PlanDecision.WaitTick("advance_next_step", "step_skipped_b1"), t2.decision)
        assertEquals(JobStatus.RUNNING, t2.state.status)
        assertEquals(1, t2.state.stepIndex)
        assertEquals(0, t2.state.completedSteps)
        assertFalse(t2.state.stepStarted)
        assertEquals(-1L, t2.state.stepStartTick)
        assertEquals(setOf("b1"), t2.state.skippedSteps)
        assertFalse(t2.state.stepOutputs.containsKey("b1"))
        assertEquals("step_skipped_b1", t2.state.lastRule)

        // Even with decoyOutput still present, downstream from_step_ref referencing skipped step halts cleanly
        val t3 = PlanEngine.tick(t2.state, tickInput(currentTick = 3L, recentStepOutputs = decoyOutput))
        assertEquals(JobStatus.PAUSED, t3.state.status)
        assertEquals(PauseReason.UNKNOWN_EFFECTS, t3.state.pauseReason)
        assertFalse(t3.state.resumableOnReceiptConfirmation)
        assertTrue(t3.decision is PlanDecision.Pause)
        assertEquals("from_step_ref_skipped_l2", t3.decision.ruleName)
        assertEquals("Referenced step 'b1' was skipped and has no confirmed output", t3.state.detail)

        // Bare ref and other field refs are equally refused
        for (ref in listOf("b1", "b1.item_id", "b1.count")) {
            val refStep = step("l_ref", "look_at", fromStepRef = ref)
            val pausedRef = PlanEngine.tick(
                t2.state.copy(steps = listOf(steps[0], refStep)),
                tickInput(currentTick = 3L, recentStepOutputs = decoyOutput)
            )
            assertEquals(JobStatus.PAUSED, pausedRef.state.status, ref)
            assertEquals("Referenced step 'b1' was skipped and has no confirmed output", pausedRef.state.detail, ref)
        }

        // Single-step plan skipped completes without incrementing completedSteps or merging outputs
        val solo = PlanState.createInitial("j-solo", "r-solo", "w1", "solo skip", budget, listOf(steps[0]))
        val soloT1 = PlanEngine.tick(solo, tickInput(currentTick = 1L))
        val soloT2 = PlanEngine.tick(
            soloT1.state,
            tickInput(
                currentTick = 2L,
                stepExecStatus = StepExecutionStatus.SKIPPABLE_TARGET_MISS,
                recentStepOutputs = decoyOutput
            )
        )
        assertEquals(JobStatus.COMPLETED, soloT2.state.status)
        assertTrue(soloT2.decision is PlanDecision.Complete)
        assertEquals(0, soloT2.state.completedSteps)
        assertEquals(setOf("b1"), soloT2.state.skippedSteps)
        assertTrue(soloT2.state.stepOutputs.isEmpty())
        assertTrue(soloT2.state.recentDecisions.contains("step_skipped_b1"))

        // copyStepWithResolvedRefs preserves onFail on valid non-skipped from_step_ref resolution
        val chain = listOf(
            step("s0", "look_at", targetPos = BlockPosDto(1, 64, 0)),
            step("s1", "break_block", fromStepRef = "s0.pos", onFail = "skip")
        )
        val c0 = PlanEngine.tick(PlanState.createInitial("j-ch", "r-ch", "w1", "chain", budget, chain), tickInput(currentTick = 1L))
        val c1 = PlanEngine.tick(
            c0.state,
            tickInput(
                currentTick = 2L,
                stepExecStatus = StepExecutionStatus.SUCCEEDED,
                recentStepOutputs = mapOf("s0" to mapOf("pos" to "2,64,0", "world_id" to "w1", "tick" to "2"))
            )
        )
        val c2 = PlanEngine.tick(c1.state, tickInput(currentTick = 3L))
        val c2Issue = c2.decision as PlanDecision.IssueAction
        assertEquals("skip", c2Issue.step.onFail())
        val c3 = PlanEngine.tick(c2.state, tickInput(currentTick = 4L, stepExecStatus = StepExecutionStatus.SKIPPABLE_TARGET_MISS))
        assertEquals(JobStatus.COMPLETED, c3.state.status)
        assertEquals(1, c3.state.completedSteps)
        assertEquals(setOf("s1"), c3.state.skippedSteps)
    }

    @Test
    fun `C3 SKIPPABLE_TARGET_MISS fails unless on_fail is skip and all safety preconditions hold`() {
        val budget = PlanBudgetDto(16, 200, 10, 2, 0)

        // Default null, fail, non-normalized SKIP, and invalid value all fail
        for (onFail in listOf(null, "fail", "SKIP", "ignore")) {
            val s = step("b1", "break_block", targetPos = BlockPosDto(1, 64, 0), onFail = onFail)
            val init = PlanState.createInitial("j-f", "r-f", "w1", "no skip", budget, listOf(s))
            val started = PlanEngine.tick(init, tickInput(currentTick = 1L)).state
            val out = PlanEngine.tick(
                started,
                tickInput(currentTick = 2L, stepExecStatus = StepExecutionStatus.SKIPPABLE_TARGET_MISS, stepExecDetail = "target miss")
            )
            assertEquals(JobStatus.FAILED, out.state.status, "onFail=$onFail")
            assertTrue(out.decision is PlanDecision.Fail, "onFail=$onFail")
            assertEquals("fail_step_b1", out.decision.ruleName, "onFail=$onFail")
            assertTrue(out.state.skippedSteps.isEmpty(), "onFail=$onFail")
        }

        val skippable = step("b1", "break_block", targetPos = BlockPosDto(1, 64, 0), onFail = "skip")
        val started = PlanEngine.tick(
            PlanState.createInitial("j-g", "r-g", "w1", "guard", budget, listOf(skippable)),
            tickInput(currentTick = 1L)
        ).state

        // Safety precondition failures refuse skip and fail identically to FAILED
        val failCases = listOf(
            "companionInHazard" to tickInput(currentTick = 2L, stepExecStatus = StepExecutionStatus.SKIPPABLE_TARGET_MISS, companionInHazard = true),
            "unknownEffectsZeroCount" to tickInput(
                currentTick = 2L,
                stepExecStatus = StepExecutionStatus.SKIPPABLE_TARGET_MISS,
                latestReceipt = JobReceiptView(EffectsState.UNKNOWN, EvidenceSource.MISSING, 0, 0, 0, 0, 0, 0, emptyList())
            ),
            "pendingUnknownPositive" to tickInput(
                currentTick = 2L,
                stepExecStatus = StepExecutionStatus.SKIPPABLE_TARGET_MISS,
                latestReceipt = JobReceiptView(EffectsState.CONFIRMED, EvidenceSource.SERVER_INBOUND_PACKET, 0, 0, 0, 0, 1, 0, emptyList())
            )
        )
        for ((label, input) in failCases) {
            val out = PlanEngine.tick(started, input)
            assertEquals(JobStatus.FAILED, out.state.status, label)
            assertTrue(out.decision is PlanDecision.Fail, label)
            assertEquals("fail_step_b1", out.decision.ruleName, label)
            assertTrue(out.state.skippedSteps.isEmpty(), label)
        }

        // Control-flow steps (branch, loop) never skip even if synthetically marked stepStarted=true with onFail="skip"
        for (cfType in listOf("branch", "loop")) {
            val cfStep = step("cf", cfType, bodySteps = listOf(step("w", "wait", ticks = 1)), maxIterations = 1, onFail = "skip")
            val cfState = PlanState.createInitial("j-cf", "r-cf", "w1", "cf", budget, listOf(cfStep))
                .copy(status = JobStatus.RUNNING, stepStarted = true, stepStartTick = 1L)
            val out = PlanEngine.tick(cfState, tickInput(currentTick = 2L, stepExecStatus = StepExecutionStatus.SKIPPABLE_TARGET_MISS))
            assertEquals(JobStatus.FAILED, out.state.status, cfType)
            assertTrue(out.state.skippedSteps.isEmpty(), cfType)
        }
        val waitStep = step("wt", "wait", ticks = 5, onFail = "skip")
        val waitState = PlanState.createInitial("j-wt", "r-wt", "w1", "wt", budget, listOf(waitStep))
            .copy(status = JobStatus.WAITING, stepStarted = true, stepStartTick = 1L)
        val waitOut = PlanEngine.tick(waitState, tickInput(currentTick = 2L, stepExecStatus = StepExecutionStatus.SKIPPABLE_TARGET_MISS))
        assertEquals(JobStatus.WAITING, waitOut.state.status)
        assertTrue(waitOut.state.skippedSteps.isEmpty())

        // Stop, death, and world change always win over SKIPPABLE_TARGET_MISS
        val stopped = PlanEngine.tick(started, tickInput(currentTick = 2L, stopped = true, stepExecStatus = StepExecutionStatus.SKIPPABLE_TARGET_MISS))
        assertEquals(JobStatus.STOPPED, stopped.state.status)
        assertTrue(stopped.state.skippedSteps.isEmpty())

        val dead = PlanEngine.tick(started, tickInput(currentTick = 2L, companionAlive = false, stepExecStatus = StepExecutionStatus.SKIPPABLE_TARGET_MISS))
        assertEquals(JobStatus.INVALIDATED, dead.state.status)
        assertTrue(dead.state.skippedSteps.isEmpty())

        val worldChanged = PlanEngine.tick(started, tickInput(currentTick = 2L, worldId = "w2", stepExecStatus = StepExecutionStatus.SKIPPABLE_TARGET_MISS))
        assertEquals(JobStatus.INVALIDATED, worldChanged.state.status)
        assertTrue(worldChanged.state.skippedSteps.isEmpty())
    }

    @Test
    fun `C3 non-skippable execution statuses never skip even with on_fail skip`() {
        val budget = PlanBudgetDto(16, 200, 10, 2, 0)
        val skippable = step("b1", "break_block", targetPos = BlockPosDto(1, 64, 0), onFail = "skip")
        val started = PlanEngine.tick(
            PlanState.createInitial("j-ns", "r-ns", "w1", "non-skippable", budget, listOf(skippable)),
            tickInput(currentTick = 1L)
        ).state

        val expected = listOf(
            Triple(StepExecutionStatus.PROTECTION_DENIED, JobStatus.BLOCKED, PauseReason.PROTECTION_DENIED),
            Triple(StepExecutionStatus.PATH_BLOCKED, JobStatus.BLOCKED, PauseReason.PATH_BLOCKED),
            Triple(StepExecutionStatus.AMBIGUOUS_SLOT, JobStatus.PAUSED, PauseReason.AMBIGUOUS_SLOT),
            Triple(StepExecutionStatus.UNKNOWN_EFFECTS, JobStatus.PAUSED, PauseReason.UNKNOWN_EFFECTS),
            Triple(StepExecutionStatus.DELIVERY_UNCONFIRMED, JobStatus.PAUSED, PauseReason.DELIVERY_UNCONFIRMED),
            Triple(StepExecutionStatus.BUDGET_EXHAUSTED, JobStatus.PAUSED, PauseReason.BUDGET_EXHAUSTED),
            Triple(StepExecutionStatus.INSUFFICIENT_STOCK, JobStatus.PAUSED, PauseReason.INSUFFICIENT_STOCK),
            Triple(StepExecutionStatus.FAILED, JobStatus.FAILED, null)
        )
        for ((execStatus, expectedJobStatus, expectedReason) in expected) {
            val out = PlanEngine.tick(
                started,
                tickInput(currentTick = 2L, stepExecStatus = execStatus, stepExecDetail = "target vanished skip me")
            )
            assertEquals(expectedJobStatus, out.state.status, "execStatus=$execStatus")
            assertEquals(expectedReason, out.state.pauseReason, "execStatus=$execStatus")
            assertTrue(out.state.skippedSteps.isEmpty(), "Must never skip $execStatus")
        }

        // craft recipe_unavailable remains PAUSED(RECIPE_UNAVAILABLE) even with onFail="skip"
        val craftStep = step("cr1", "craft", itemId = "minecraft:stick", count = 4, onFail = "skip")
        val craftStarted = PlanEngine.tick(
            PlanState.createInitial("j-cr", "r-cr", "w1", "craft", budget, listOf(craftStep)),
            tickInput(currentTick = 1L)
        ).state
        val craftOut = PlanEngine.tick(
            craftStarted,
            tickInput(currentTick = 2L, stepExecStatus = StepExecutionStatus.FAILED, stepExecDetail = "recipe_unavailable: missing")
        )
        assertEquals(JobStatus.PAUSED, craftOut.state.status)
        assertEquals(PauseReason.RECIPE_UNAVAILABLE, craftOut.state.pauseReason)
        assertTrue(craftOut.state.skippedSteps.isEmpty())
    }

    @Test
    fun `C3 modifyTail preserves REV_CONFLICT and skippedSteps and never resurrects terminal or BLOCKED plans`() {
        val paused = PlanState.createInitial(
            "j-mt", "r-mt", "w1", "mt", PlanBudgetDto(16, 200, 10, 2, 0),
            listOf(step("b1", "break_block", targetPos = BlockPosDto(1, 64, 0), onFail = "skip"), step("w1", "wait", ticks = 2))
        ).copy(
            status = JobStatus.PAUSED,
            pauseReason = PauseReason.UNKNOWN_EFFECTS,
            stepIndex = 1,
            skippedSteps = setOf("b1")
        )
        val conflict = PlanEngine.modifyTail(paused, 99, listOf(step("w2", "wait", ticks = 1)))
        assertFalse(conflict.ok)
        assertEquals("REV_CONFLICT", conflict.errorCode)
        assertEquals(setOf("b1"), conflict.state.skippedSteps)

        val ok = PlanEngine.modifyTail(paused, 1, listOf(step("w2", "wait", ticks = 1)))
        assertTrue(ok.ok)
        assertEquals(2, ok.state.planRev)
        assertEquals(setOf("b1"), ok.state.skippedSteps)

        for (nonModifiable in listOf(JobStatus.STOPPED, JobStatus.FAILED, JobStatus.COMPLETED, JobStatus.INVALIDATED, JobStatus.BLOCKED)) {
            val res = PlanEngine.modifyTail(paused.copy(status = nonModifiable), 1, listOf(step("w2", "wait", ticks = 1)))
            assertFalse(res.ok, "status=$nonModifiable")
            assertEquals("INVALID_PARAMS", res.errorCode, "status=$nonModifiable")
            assertEquals(nonModifiable, res.state.status, "status=$nonModifiable")
        }
    }

    @Test
    fun `SKIPPABLE_TARGET_MISS refunds pre-charged break and place budgets and zero-write harvest SUCCEEDED syncs budget`() {
        // 1. break_block with on_fail="skip" refunds pre-charged breakBudgetUsed on SKIPPABLE_TARGET_MISS
        val breakStep = step("b-skip", "break_block", targetPos = BlockPosDto(1, 64, 0), onFail = "skip")
        val breakInit = PlanState.createInitial("j-bs", "r-bs", "w1", "bs", PlanBudgetDto(16, 200, 10, 2, 0), listOf(breakStep))
        val breakDispatched = PlanEngine.tick(breakInit, tickInput(currentTick = 10L, activeJobId = "j-bs", remainingBreakBudget = 2))
        assertEquals(1, breakDispatched.state.breakBudgetUsed)
        val breakSkipped = PlanEngine.tick(
            breakDispatched.state,
            tickInput(
                currentTick = 11L,
                activeJobId = "j-bs",
                stepExecStatus = StepExecutionStatus.SKIPPABLE_TARGET_MISS,
                stepExecDetail = "air",
                remainingBreakBudget = 2
            )
        )
        assertEquals(0, breakSkipped.state.breakBudgetUsed)
        assertEquals(setOf("b-skip"), breakSkipped.state.skippedSteps)

        // 2. place_block with on_fail="skip" refunds pre-charged placeBudgetUsed on SKIPPABLE_TARGET_MISS
        val placeStep = step("p-skip", "place_block", targetPos = BlockPosDto(2, 64, 0), itemId = "minecraft:cobblestone", onFail = "skip")
        val placeInit = PlanState.createInitial("j-ps", "r-ps", "w1", "ps", PlanBudgetDto(16, 200, 10, 0, 2), listOf(placeStep))
        val placeDispatched = PlanEngine.tick(
            placeInit,
            tickInput(
                currentTick = 10L,
                activeJobId = "j-ps",
                remainingPlaceBudget = 2,
                companionInventoryCounts = mapOf("minecraft:cobblestone" to 1)
            )
        )
        assertEquals(1, placeDispatched.state.placeBudgetUsed)
        val placeSkipped = PlanEngine.tick(
            placeDispatched.state,
            tickInput(
                currentTick = 11L,
                activeJobId = "j-ps",
                stepExecStatus = StepExecutionStatus.SKIPPABLE_TARGET_MISS,
                stepExecDetail = "blocked",
                remainingPlaceBudget = 2
            )
        )
        assertEquals(0, placeSkipped.state.placeBudgetUsed)
        assertEquals(setOf("p-skip"), placeSkipped.state.skippedSteps)

        // 3. harvest_blocks completing with 0 actual breaks syncs breakBudgetUsed back to 0 when activeJobId != null
        val harvestStep = PlanStepDto(
            "h0", "harvest_blocks", BlockPosDto(0, 64, 0), null, null, null, null, null,
            null, null, null, null, null, null,
            emptyList(), emptyList(), emptyList(), null, emptyMap(),
            null, null, null, null, null, null, null, null, null, null, null, null,
            null, null, null, null, null, null, null, null, null, null, null, null, null, null, null,
            null, null,
            2, listOf("minecraft:oak_log"), "nearest", 4, true, false, true, "fail"
        )
        val hInit = PlanState.createInitial("j-h0", "r-h0", "w1", "h0", PlanBudgetDto(16, 200, 10, 4, 0), listOf(harvestStep))
        val hDispatched = PlanEngine.tick(hInit, tickInput(currentTick = 10L, activeJobId = "j-h0", remainingBreakBudget = 4))
        assertEquals(1, hDispatched.state.breakBudgetUsed)
        val hDone = PlanEngine.tick(
            hDispatched.state,
            tickInput(
                currentTick = 11L,
                activeJobId = "j-h0",
                stepExecStatus = StepExecutionStatus.SUCCEEDED,
                stepExecDetail = "0 broken",
                remainingBreakBudget = 4
            )
        )
        assertEquals(JobStatus.COMPLETED, hDone.state.status)
        assertEquals(0, hDone.state.breakBudgetUsed)
    }

    @Test
    fun `ActionRegistry unsafeToPreempt metadata matches write-critical actions`() {
        for (spec in ActionRegistry.all()) {
            if (spec.category() == "control" || spec.category() == "perception" || spec.category() == "navigation" || spec.category() == "communication" || spec.category() == "memory") {
                assertFalse(spec.unsafeToPreempt(), "Non-write action '${spec.type()}' should stay preemptible")
            }
        }
        assertTrue(ActionRegistry.get("menu_click")!!.unsafeToPreempt())
        assertTrue(ActionRegistry.get("harvest_blocks")!!.unsafeToPreempt())
        assertTrue(ActionRegistry.get("equip_item")!!.unsafeToPreempt())
        assertFalse(ActionRegistry.get("select_hotbar")!!.unsafeToPreempt())
    }
}
