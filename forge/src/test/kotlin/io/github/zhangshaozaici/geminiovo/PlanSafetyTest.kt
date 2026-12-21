package io.github.zhangshaozaici.geminiovo

import io.github.zhangshaozaici.geminiovo.action.ActionExecutor
import io.github.zhangshaozaici.geminiovo.control.ActionControl
import io.github.zhangshaozaici.geminiovo.evidence.OperationJournal
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.EffectsState
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.EvidenceSource
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.JobReceiptView
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.JobStatus
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.OperationReceiptView
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PauseReason
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanBudgetDto
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanStepDto
import io.github.zhangshaozaici.geminiovo.planning.PlanDecision
import io.github.zhangshaozaici.geminiovo.planning.PlanEngine
import io.github.zhangshaozaici.geminiovo.planning.PlanState
import io.github.zhangshaozaici.geminiovo.planning.PlanTickInput
import io.github.zhangshaozaici.geminiovo.planning.ReservationLedger
import io.github.zhangshaozaici.geminiovo.planning.StepExecutionStatus
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy
import io.github.zhangshaozaici.geminiovo.protection.OwnerRegistry
import io.github.zhangshaozaici.geminiovo.storage.CompanionStore
import io.github.zhangshaozaici.geminiovo.storage.HomePaths
import net.minecraft.SharedConstants
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.BeforeAll
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.nio.file.Path
import java.util.UUID

class PlanSafetyTest {

    companion object {
        @JvmStatic
        @BeforeAll
        fun initMinecraftVersion() {
            SharedConstants.tryDetectVersion()
        }
    }

    private fun simpleStep(id: String, type: String, ticks: Int? = null): PlanStepDto =
        PlanStepDto(
            id, type, null, null, null, null, null, null,
            null, null, ticks, null, null, null,
            emptyList(), emptyList(), emptyList(), null, emptyMap()
        )

    private fun itemStep(
        id: String,
        type: String,
        itemId: String?,
        count: Int?,
        direction: String? = null,
        allowPartial: Boolean? = null
    ): PlanStepDto =
        PlanStepDto(
            id, type, BlockPosDto(2, 64, 0), null, null, direction, itemId, count,
            allowPartial, null, null, null, null, null,
            emptyList(), emptyList(), emptyList(), null, emptyMap()
        )

    private fun tickInput(
        worldId: String = "w1",
        currentTick: Long = 10L,
        stopped: Boolean = false,
        companionAlive: Boolean = true,
        companionPresent: Boolean = true,
        stepExecStatus: StepExecutionStatus = StepExecutionStatus.IDLE,
        stepExecDetail: String = "",
        latestReceipt: JobReceiptView = JobReceiptView.empty(),
        lastStepOpId: String? = null
    ): PlanTickInput = PlanTickInput(
        worldId = worldId,
        currentTick = currentTick,
        stopped = stopped,
        companionAlive = companionAlive,
        companionPresent = companionPresent,
        companionPos = BlockPosDto(0, 64, 0),
        ownerPresent = true,
        ownerPos = BlockPosDto(2, 64, 0),
        openContainerPos = BlockPosDto(1, 64, 0),
        stepExecStatus = stepExecStatus,
        stepExecDetail = stepExecDetail,
        latestReceipt = latestReceipt,
        companionInventoryCounts = emptyMap(),
        containerAccessAllowed = true,
        lastStepOpId = lastStepOpId
    )

    private fun unknownReceiptFor(opId: String, stepId: String, kind: String, requested: Int): JobReceiptView {
        val op = OperationReceiptView(
            opId, stepId, kind, "minecraft:iron_ingot",
            requested, 0, 0, 0, 0, requested, 0,
            EffectsState.UNKNOWN, EvidenceSource.MISSING, false, 10L, -1L, "timeout"
        )
        return JobReceiptView(
            EffectsState.UNKNOWN, EvidenceSource.MISSING,
            0, 0, 0, 0, requested, 0,
            listOf(op)
        )
    }

    private fun confirmedTransferReceipt(
        opId: String,
        stepId: String,
        requested: Int,
        taken: Int
    ): JobReceiptView {
        val deficit = (requested - taken).coerceAtLeast(0)
        val op = OperationReceiptView(
            opId, stepId, "take", "minecraft:iron_ingot",
            requested, taken, 0, 0, 0, 0, deficit,
            EffectsState.CONFIRMED, EvidenceSource.SERVER_INBOUND_PACKET, true, 10L, 14L, "late sync"
        )
        return JobReceiptView(
            EffectsState.CONFIRMED, EvidenceSource.SERVER_INBOUND_PACKET,
            taken, 0, 0, 0, 0, deficit,
            listOf(op)
        )
    }

    private fun confirmedDeliveryReceipt(
        opId: String,
        stepId: String,
        requested: Int,
        delivered: Int
    ): JobReceiptView {
        val deficit = (requested - delivered).coerceAtLeast(0)
        val op = OperationReceiptView(
            opId, stepId, "deliver", "minecraft:iron_ingot",
            requested, 0, 0, requested, delivered, 0, deficit,
            EffectsState.CONFIRMED, EvidenceSource.SERVER_INBOUND_PACKET, true, 10L, 14L, "late sync"
        )
        return JobReceiptView(
            EffectsState.CONFIRMED, EvidenceSource.SERVER_INBOUND_PACKET,
            0, 0, requested, delivered, 0, deficit,
            listOf(op)
        )
    }

    private fun pauseOnUnknownStep(
        steps: List<PlanStepDto>,
        opId: String,
        kind: String,
        requested: Int
    ): PlanState {
        val init = PlanState.createInitial("j-res", "r-res", "w1", "resume test", PlanBudgetDto.defaults(), steps)
        val dispatched = PlanEngine.tick(init, tickInput(currentTick = 10L))
        assertTrue(dispatched.decision is PlanDecision.IssueAction)
        assertEquals(0, (dispatched.decision as PlanDecision.IssueAction).stepIndex)

        val paused = PlanEngine.tick(
            dispatched.state,
            tickInput(
                currentTick = 12L,
                stepExecStatus = StepExecutionStatus.UNKNOWN_EFFECTS,
                stepExecDetail = "awaiting inbound sync",
                latestReceipt = unknownReceiptFor(opId, steps[0].id, kind, requested),
                lastStepOpId = opId
            )
        )
        assertEquals(JobStatus.PAUSED, paused.state.status)
        assertEquals(PauseReason.UNKNOWN_EFFECTS, paused.state.pauseReason)
        assertTrue(paused.state.resumableOnReceiptConfirmation)
        assertEquals(opId, paused.state.awaitingOpId)
        assertEquals(0, paused.state.awaitingStepIndex)
        return paused.state
    }

    @Test
    fun `only the exact confirmed operation can advance a paused write`() {
        val steps = listOf(
            itemStep("take", "transfer_item", "minecraft:iron_ingot", 2, "take"),
            simpleStep("next", "say")
        )
        val paused = pauseOnUnknownStep(steps, "required", "take", 2)
        val otherReceipts = listOf(
            JobReceiptView.empty(),
            confirmedTransferReceipt("earlier", "take", 2, 2),
            confirmedTransferReceipt("required", "another-step", 2, 2),
            confirmedDeliveryReceipt("required", "take", 2, 2)
        )
        for (receipt in otherReceipts) {
            val result = PlanEngine.tick(paused, tickInput(currentTick = 15, latestReceipt = receipt))
            assertEquals(JobStatus.PAUSED, result.state.status, receipt.toString())
            assertEquals(0, result.state.completedSteps)
            assertFalse(result.state.resumableOnReceiptConfirmation)
            assertFalse(result.state.stepOutputs.containsKey("take"))
        }
    }

    @Test
    fun `a blocked click with no issued operation cannot complete on an empty receipt`() {
        val state = PlanState.createInitial("j", "r", "w1", "guard", PlanBudgetDto.defaults(),
            listOf(simpleStep("swap", "menu_click"), simpleStep("next", "say")))
        val started = PlanEngine.tick(state, tickInput()).state
        val blocked = PlanEngine.tick(started, tickInput(currentTick = 11,
            stepExecStatus = StepExecutionStatus.UNKNOWN_EFFECTS, stepExecDetail = "unresolved cursor")).state
        val next = PlanEngine.tick(blocked, tickInput(currentTick = 12))
        assertEquals(JobStatus.PAUSED, next.state.status)
        assertEquals(0, next.state.completedSteps)
        assertFalse(next.state.resumableOnReceiptConfirmation)
    }

    @Test
    fun `a successful action followed by an unknown receipt cannot be dispatched twice`() {
        val steps = listOf(itemStep("take", "transfer_item", "minecraft:iron_ingot", 2, "take"), simpleStep("next", "say"))
        val initial = PlanState.createInitial("j", "r", "w1", "no replay", PlanBudgetDto.defaults(), steps)
        val started = PlanEngine.tick(initial, tickInput()).state
        val paused = PlanEngine.tick(started, tickInput(currentTick = 11, stepExecStatus = StepExecutionStatus.SUCCEEDED,
            latestReceipt = unknownReceiptFor("op", "take", "take", 2), lastStepOpId = "op")).state
        assertEquals(JobStatus.PAUSED, paused.status)
        val resumed = PlanEngine.tick(paused, tickInput(currentTick = 14,
            latestReceipt = confirmedTransferReceipt("op", "take", 2, 2))).state
        assertEquals(1, resumed.stepIndex)
        assertEquals(1, resumed.completedSteps)
        assertEquals("next", (PlanEngine.tick(resumed, tickInput(currentTick = 15)).decision as PlanDecision.IssueAction).step.id)
    }

    @Test
    fun `planning receipt never substitutes a previous operation on the same step`() {
        val journal = OperationJournal()
        val op = journal.beginBlockOp(OperationJournal.OpKind.BREAK_BLOCK, "job", "logs", "minecraft:overworld",
            BlockPosDto(2, 65, 1), "minecraft:oak_log", "minecraft:air", 1L)
        journal.markTransferClickIssued(op.opId, true)
        journal.onEvidence(io.github.zhangshaozaici.geminiovo.evidence.PacketEvidenceBus.BlockUpdateEvidence(
            "proof", 2L, op.containerPos, "minecraft:air", "minecraft:overworld", "air"))
        assertEquals(EffectsState.CONFIRMED, journal.buildJobReceipt("job").effects)
        val projection = journal.buildJobReceiptForPlanning("job", "missing", "logs")
        assertTrue(projection.operations.isEmpty(), "An earlier log must not stand in for the awaited operation")
    }

    @Test
    fun `kotlin plan engine halts dependent steps on unknown effects`() {
        val steps = listOf(simpleStep("take1", "transfer_item"), simpleStep("take2", "transfer_item"))
        val init = PlanState.createInitial("j1", "r1", "w1", "test", PlanBudgetDto.defaults(), steps)
        val unknownReceipt = JobReceiptView(
            EffectsState.UNKNOWN,
            EvidenceSource.MISSING,
            0, 0, 0, 1, 1,
            emptyList()
        )
        val input = PlanTickInput(
            worldId = "w1",
            currentTick = 10L,
            stopped = false,
            companionAlive = true,
            companionPresent = true,
            companionPos = BlockPosDto(0, 64, 0),
            ownerPresent = true,
            ownerPos = BlockPosDto(2, 64, 0),
            openContainerPos = BlockPosDto(1, 64, 0),
            stepExecStatus = StepExecutionStatus.IDLE,
            stepExecDetail = "",
            latestReceipt = unknownReceipt,
            companionInventoryCounts = emptyMap(),
            containerAccessAllowed = true
        )
        val out = PlanEngine.tick(init, input)
        assertEquals(JobStatus.PAUSED, out.state.status)
        assertEquals(PauseReason.UNKNOWN_EFFECTS, out.state.pauseReason)
        assertTrue(out.decision is PlanDecision.Pause)
        assertEquals(1, out.state.kotlinDecisionCount)
    }

    @Test
    fun `plan engine rejects invalid transfer direction before world mutation`() {
        val bad = PlanStepDto(
            "bad", "transfer_item", BlockPosDto(2, 64, 0), null, null, "sideways",
            "minecraft:iron_ingot", 1, null, null, null, null, null, null,
            emptyList(), emptyList(), emptyList(), null, emptyMap()
        )
        val err = PlanEngine.validateSteps(listOf(bad))
        assertNotNull(err)
        assertTrue(err!!.contains("direction"))
    }

    @Test
    fun `action control enforces per-stop owner unlock and FIFO queueing`(@TempDir tempDir: Path) {
        val ownerUuid = UUID.fromString("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
        val strangerUuid = UUID.fromString("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb")
        val registry = OwnerRegistry(HomePaths(tempDir))
        registry.bind(ownerUuid, "Owner")
        val policy = AccessPolicy()
        val journal = OperationJournal()
        val executor = ActionExecutor(policy, journal)
        val control = ActionControl(registry, policy, journal, executor) { _, _ -> }

        val w1 = listOf(simpleStep("w", "wait", 5))
        val j1 = control.submitPlan("w1", "req-1", "g1", PlanBudgetDto.defaults(), w1, true)
        val j2 = control.submitPlan("w1", "req-2", "g2", PlanBudgetDto.defaults(), w1, true)
        assertTrue(j1.ok)
        assertTrue(j2.ok)
        assertEquals(j1.jobId, control.activeJobId)
        assertEquals(listOf(j2.jobId), control.listQueuedJobIds())

        // Preempt places j3 active and preserves j1
        val j3 = control.submitPlan("w1", "req-3", "g3", PlanBudgetDto.defaults(), w1, true, "preempt")
        assertTrue(j3.ok)
        assertEquals(j3.jobId, control.activeJobId)

        // Stop locks, drains queued/preempted to dormant todos, rejects MCP resume & stranger unlock
        control.triggerStop("owner_chat_stop", 10L, null)
        assertTrue(control.isStopped)
        assertEquals(null, control.activeJobId)
        assertTrue(control.listQueuedJobIds().isEmpty())
        assertTrue(control.listStoppedTodoJobIds().size >= 3)
        assertFalse(control.triggerResume(true, "bound_owner").ok)
        assertFalse(control.unlockByBoundOwnerInGame(strangerUuid, "chat", 11L).ok)
        assertTrue(control.isStopped)

        // Bound owner in-game confirmation unlocks once; second stop cannot be unlocked by MCP
        assertTrue(control.unlockByBoundOwnerInGame(ownerUuid, "owner_chat", 12L).ok)
        assertFalse(control.isStopped)
        assertEquals(null, control.activeJobId)
        control.triggerStop("second_stop", 20L, null)
        assertFalse(control.triggerResume(true, "bound_owner").ok)
        assertTrue(control.isStopped)
    }

    @Test
    fun `timed out transfer_item resumes on late confirmation and advances without replay`() {
        val steps = listOf(
            itemStep("take1", "transfer_item", "minecraft:iron_ingot", 10, direction = "take", allowPartial = false),
            simpleStep("done", "wait", 1)
        )
        val paused = pauseOnUnknownStep(steps, "op-1", "take", 10)

        // While receipt stays unknown, plan holds on Pause(UNKNOWN_EFFECTS)
        val stillPaused = PlanEngine.tick(
            paused,
            tickInput(currentTick = 13L, latestReceipt = unknownReceiptFor("op-1", "take1", "take", 10))
        )
        assertEquals(JobStatus.PAUSED, stillPaused.state.status)
        assertEquals("still_awaiting_receipt", stillPaused.decision.ruleName)
        assertTrue(stillPaused.state.resumableOnReceiptConfirmation)

        // Late confirmed receipt advances straight to step 1 without re-issuing step 0
        val resumed = PlanEngine.tick(
            stillPaused.state,
            tickInput(currentTick = 14L, latestReceipt = confirmedTransferReceipt("op-1", "take1", 10, 10))
        )
        assertEquals(JobStatus.RUNNING, resumed.state.status)
        assertEquals(1, resumed.state.stepIndex)
        assertEquals(1, resumed.state.completedSteps)
        assertFalse(resumed.state.resumableOnReceiptConfirmation)
        assertNull(resumed.state.awaitingOpId)
        assertEquals(-1, resumed.state.awaitingStepIndex)
        assertEquals("resume_confirmed_take1", resumed.decision.ruleName)

        // Next tick starts step 1 (wait), never step 0
        val startedWait = PlanEngine.tick(
            resumed.state,
            tickInput(currentTick = 15L, latestReceipt = confirmedTransferReceipt("op-1", "take1", 10, 10))
        )
        assertEquals(JobStatus.WAITING, startedWait.state.status)
        assertEquals("start_wait_done", startedWait.decision.ruleName)

        val finished = PlanEngine.tick(
            startedWait.state,
            tickInput(currentTick = 16L, latestReceipt = confirmedTransferReceipt("op-1", "take1", 10, 10))
        )
        assertEquals(JobStatus.COMPLETED, finished.state.status)
        assertTrue(finished.decision is PlanDecision.Complete)
    }

    @Test
    fun `late partial transfer_item respects allowPartial flag`() {
        val partialAllowed = pauseOnUnknownStep(
            listOf(
                itemStep("take1", "transfer_item", "minecraft:iron_ingot", 10, direction = "take", allowPartial = true),
                simpleStep("done", "wait", 1)
            ),
            "op-p1", "take", 10
        )
        val resumed = PlanEngine.tick(
            partialAllowed,
            tickInput(currentTick = 14L, latestReceipt = confirmedTransferReceipt("op-p1", "take1", 10, 6))
        )
        assertEquals(JobStatus.RUNNING, resumed.state.status)
        assertEquals(1, resumed.state.stepIndex)
        assertEquals(1, resumed.state.completedSteps)
        assertFalse(resumed.state.resumableOnReceiptConfirmation)

        val partialDenied = pauseOnUnknownStep(
            listOf(
                itemStep("take2", "transfer_item", "minecraft:iron_ingot", 10, direction = "take", allowPartial = false),
                simpleStep("done", "wait", 1)
            ),
            "op-p2", "take", 10
        )
        val pausedInsufficient = PlanEngine.tick(
            partialDenied,
            tickInput(currentTick = 14L, latestReceipt = confirmedTransferReceipt("op-p2", "take2", 10, 6))
        )
        assertEquals(JobStatus.PAUSED, pausedInsufficient.state.status)
        assertEquals(PauseReason.INSUFFICIENT_STOCK, pausedInsufficient.state.pauseReason)
        assertFalse(pausedInsufficient.state.resumableOnReceiptConfirmation)
        assertNull(pausedInsufficient.state.awaitingOpId)
        assertEquals(-1, pausedInsufficient.state.awaitingStepIndex)

        val noop = PlanEngine.tick(
            pausedInsufficient.state,
            tickInput(currentTick = 15L, latestReceipt = confirmedTransferReceipt("op-p2", "take2", 10, 10))
        )
        assertEquals("terminal_noop", noop.decision.ruleName)
        assertEquals(JobStatus.PAUSED, noop.state.status)
    }

    @Test
    fun `late partial deliver_to_owner pauses non-resumably as delivery unconfirmed`() {
        val paused = pauseOnUnknownStep(
            listOf(
                itemStep("deliver1", "deliver_to_owner", "minecraft:iron_ingot", 10),
                simpleStep("done", "wait", 1)
            ),
            "op-d1", "deliver", 10
        )
        val unconfirmed = PlanEngine.tick(
            paused,
            tickInput(currentTick = 14L, latestReceipt = confirmedDeliveryReceipt("op-d1", "deliver1", 10, 6))
        )
        assertEquals(JobStatus.PAUSED, unconfirmed.state.status)
        assertEquals(PauseReason.DELIVERY_UNCONFIRMED, unconfirmed.state.pauseReason)
        assertFalse(unconfirmed.state.resumableOnReceiptConfirmation)
        assertNull(unconfirmed.state.awaitingOpId)
        assertEquals(-1, unconfirmed.state.awaitingStepIndex)

        val noop = PlanEngine.tick(
            unconfirmed.state,
            tickInput(currentTick = 15L, latestReceipt = confirmedDeliveryReceipt("op-d1", "deliver1", 10, 10))
        )
        assertEquals("terminal_noop", noop.decision.ruleName)
        assertEquals(JobStatus.PAUSED, noop.state.status)
    }

    @Test
    fun `stop world change and companion death override resumable unknown pause`() {
        val steps = listOf(
            itemStep("take1", "transfer_item", "minecraft:iron_ingot", 10, direction = "take"),
            simpleStep("done", "wait", 1)
        )
        val paused = pauseOnUnknownStep(steps, "op-o1", "take", 10)
        val confirmed = confirmedTransferReceipt("op-o1", "take1", 10, 10)

        val stopped = PlanEngine.tick(paused, tickInput(currentTick = 14L, stopped = true, latestReceipt = confirmed))
        assertEquals(JobStatus.STOPPED, stopped.state.status)
        assertEquals(PauseReason.OWNER_STOPPED, stopped.state.pauseReason)
        assertFalse(stopped.state.resumableOnReceiptConfirmation)
        assertNull(stopped.state.awaitingOpId)
        assertEquals(-1, stopped.state.awaitingStepIndex)

        val worldChanged = PlanEngine.tick(paused, tickInput(currentTick = 14L, worldId = "w2", latestReceipt = confirmed))
        assertEquals(JobStatus.INVALIDATED, worldChanged.state.status)
        assertEquals(PauseReason.WORLD_INTERRUPTED, worldChanged.state.pauseReason)
        assertFalse(worldChanged.state.resumableOnReceiptConfirmation)
        assertNull(worldChanged.state.awaitingOpId)
        assertEquals(-1, worldChanged.state.awaitingStepIndex)

        val died = PlanEngine.tick(paused, tickInput(currentTick = 14L, companionAlive = false, latestReceipt = confirmed))
        assertEquals(JobStatus.INVALIDATED, died.state.status)
        assertEquals(PauseReason.WORLD_INTERRUPTED, died.state.pauseReason)
        assertFalse(died.state.resumableOnReceiptConfirmation)
        assertNull(died.state.awaitingOpId)
        assertEquals(-1, died.state.awaitingStepIndex)
    }

    @Test
    fun `modifyTail on resumable paused job preserves awaiting step`() {
        val steps = listOf(
            itemStep("take1", "transfer_item", "minecraft:iron_ingot", 10, direction = "take"),
            simpleStep("old_tail", "wait", 2)
        )
        val paused = pauseOnUnknownStep(steps, "op-m1", "take", 10)
        assertFalse(paused.stepStarted)
        assertEquals(0, paused.awaitingStepIndex)

        val result = PlanEngine.modifyTail(paused, 1, listOf(simpleStep("new_tail", "wait", 1)))
        assertTrue(result.ok)
        assertEquals(2, result.state.planRev)
        assertEquals(listOf("take1", "new_tail"), result.state.steps.map { it.id })
        assertTrue(result.state.resumableOnReceiptConfirmation)
        assertEquals("op-m1", result.state.awaitingOpId)
        assertEquals(0, result.state.awaitingStepIndex)
    }

    @Test
    fun `validateSteps rejects drop_item and deliver_to_owner missing itemId or non-positive count`() {
        assertNotNull(PlanEngine.validateSteps(listOf(itemStep("d1", "drop_item", null, 1))))
        assertNotNull(PlanEngine.validateSteps(listOf(itemStep("d2", "drop_item", "  ", 1))))
        assertNotNull(PlanEngine.validateSteps(listOf(itemStep("d3", "drop_item", "minecraft:iron_ingot", 0))))
        assertNotNull(PlanEngine.validateSteps(listOf(itemStep("d4", "drop_item", "minecraft:iron_ingot", -1))))
        assertNotNull(PlanEngine.validateSteps(listOf(itemStep("g1", "deliver_to_owner", null, 1))))
        assertNotNull(PlanEngine.validateSteps(listOf(itemStep("g2", "deliver_to_owner", "", 1))))
        assertNotNull(PlanEngine.validateSteps(listOf(itemStep("g3", "deliver_to_owner", "minecraft:iron_ingot", 0))))
        assertNotNull(PlanEngine.validateSteps(listOf(itemStep("g4", "deliver_to_owner", "minecraft:iron_ingot", -2))))

        assertNull(PlanEngine.validateSteps(listOf(itemStep("ok1", "drop_item", "minecraft:iron_ingot", 1))))
        assertNull(PlanEngine.validateSteps(listOf(itemStep("ok2", "deliver_to_owner", "minecraft:iron_ingot", 4))))
    }

    @Test
    fun `action executor allocation and outgoing reservation accounting align with shortage policy`() {
        val ledger = ReservationLedger()
        ledger.reserve("job-a", "minecraft:iron_ingot", 1, 1)
        val availableForB = ActionExecutor.subtractPendingOutgoing(
            ledger.availableForJob("job-b", mapOf("minecraft:iron_ingot" to 1, "minecraft:oak_log" to 2)),
            listOf(
                CompanionStore.UnresolvedOpRecord(
                    "op-out", "job-b", "deliver", "minecraft:oak_log", 2, 0, 1, "unknown",
                    5L, null, "minecraft:overworld", emptyList()
                )
            )
        )
        assertEquals(0, availableForB["minecraft:iron_ingot"])
        assertEquals(1, availableForB["minecraft:oak_log"])
        assertTrue(
            ActionExecutor.resolveConcreteAllocations("minecraft:iron_ingot", null, availableForB, emptyMap(), 1).isEmpty()
        )
        assertEquals(
            listOf(ActionExecutor.ConcreteAllocation("minecraft:oak_log", 1)),
            ActionExecutor.resolveConcreteAllocations(
                null, "#minecraft:logs", availableForB, mapOf("minecraft:oak_log" to setOf("minecraft:logs")), 2
            )
        )
        assertTrue(PlanEngine.shouldAllowPartial(itemStep("s1", "transfer_item", "minecraft:oak_log", 2)))
        assertFalse(PlanEngine.shouldAllowPartial(itemStep("s2", "transfer_item", "minecraft:oak_log", 2, allowPartial = false)))
    }

    @Test
    fun `bounded handoff stays opt-in for legacy callers and refuses awaiting op state`() {
        val look0 = PlanStepDto(
            "l0", "look_at", BlockPosDto(1, 64, 0), null, null, null, null, null,
            null, null, null, null, null, null,
            emptyList(), emptyList(), emptyList(), null, emptyMap()
        )
        val look1 = PlanStepDto(
            "l1", "look_at", BlockPosDto(2, 64, 0), null, null, null, null, null,
            null, null, null, null, null, null,
            emptyList(), emptyList(), emptyList(), null, emptyMap()
        )
        val init = PlanState.createInitial("j-opt", "r-opt", "w1", "look", PlanBudgetDto.defaults(), listOf(look0, look1))
        val legacyT1 = PlanEngine.tick(init, tickInput(currentTick = 1L))
        assertTrue(legacyT1.decision is PlanDecision.IssueAction)
        val legacyT2 = PlanEngine.tick(legacyT1.state, tickInput(currentTick = 2L, stepExecStatus = StepExecutionStatus.SUCCEEDED))
        assertEquals(PlanDecision.WaitTick("advance_next_step", "step_succeeded_l0"), legacyT2.decision)
        assertFalse(legacyT2.state.stepStarted)

        val awaitingInput = PlanTickInput(
            worldId = "w1",
            currentTick = 2L,
            stopped = false,
            companionAlive = true,
            companionPresent = true,
            companionPos = BlockPosDto(0, 64, 0),
            ownerPresent = true,
            ownerPos = BlockPosDto(2, 64, 0),
            openContainerPos = BlockPosDto(1, 64, 0),
            stepExecStatus = StepExecutionStatus.SUCCEEDED,
            stepExecDetail = "",
            latestReceipt = JobReceiptView.empty(),
            companionInventoryCounts = emptyMap(),
            containerAccessAllowed = true,
            allowBoundedHandoff = true
        )
        val awaitingBlocked = PlanEngine.tick(
            legacyT1.state.copy(awaitingOpId = "op-pending", awaitingStepIndex = 0),
            awaitingInput
        )
        assertEquals(PlanDecision.WaitTick("advance_next_step", "step_succeeded_l0"), awaitingBlocked.decision)
        assertFalse(awaitingBlocked.state.stepStarted)
    }

    @Test
    fun `C3 typed on_fail skip whitelist enforces safety preconditions and skipped step_ref guard`() {
        val skipBreak = PlanStepDto(
            "b1", "break_block", BlockPosDto(1, 64, 0), null, null, null, null, null,
            null, null, null, null, null, null,
            emptyList(), emptyList(), emptyList(), null, emptyMap(),
            null, null, null, null, null, null,
            null, null, null, null, null, null,
            null, null, null, null, null, null, null, null,
            null, null, null, null, null, null, null,
            null, null,
            null, null, null, null, null, null, null, "skip"
        )
        val downstream = PlanStepDto(
            "l2", "look_at", null, null, null, null, null, null,
            null, null, null, null, null, null,
            emptyList(), emptyList(), emptyList(), null, emptyMap(),
            null, null, null, null, null, null,
            null, null, null, null, null, null,
            null, null, null, null, null, null, null, "b1.pos",
            null, null, null, null, null, null, null,
            null, null,
            null, null, null, null, null, null, null, null
        )
        val budget = PlanBudgetDto(16, 200, 10, 2, 0)
        val init = PlanState.createInitial("j-c3", "r-c3", "w1", "c3", budget, listOf(skipBreak, downstream))
        val started = PlanEngine.tick(init, tickInput(currentTick = 1L)).state

        val skipped = PlanEngine.tick(
            started,
            tickInput(currentTick = 2L, stepExecStatus = StepExecutionStatus.SKIPPABLE_TARGET_MISS, stepExecDetail = "miss")
        )
        assertEquals(JobStatus.RUNNING, skipped.state.status)
        assertEquals(1, skipped.state.stepIndex)
        assertEquals(0, skipped.state.completedSteps)
        assertEquals(setOf("b1"), skipped.state.skippedSteps)
        assertEquals("step_skipped_b1", skipped.state.lastRule)

        val halted = PlanEngine.tick(skipped.state, tickInput(currentTick = 3L))
        assertEquals(JobStatus.PAUSED, halted.state.status)
        assertEquals(PauseReason.UNKNOWN_EFFECTS, halted.state.pauseReason)
        assertEquals("Referenced step 'b1' was skipped and has no confirmed output", halted.state.detail)

        // Default on_fail="fail" fails on SKIPPABLE_TARGET_MISS
        val defaultBreak = PlanStepDto(
            "b0", "break_block", BlockPosDto(1, 64, 0), null, null, null, null, null,
            null, null, null, null, null, null,
            emptyList(), emptyList(), emptyList(), null, emptyMap()
        )
        val defaultStarted = PlanEngine.tick(
            PlanState.createInitial("j-c3d", "r-c3d", "w1", "c3d", budget, listOf(defaultBreak)),
            tickInput(currentTick = 1L)
        ).state
        val defaultFailed = PlanEngine.tick(
            defaultStarted,
            tickInput(currentTick = 2L, stepExecStatus = StepExecutionStatus.SKIPPABLE_TARGET_MISS)
        )
        assertEquals(JobStatus.FAILED, defaultFailed.state.status)
        assertTrue(defaultFailed.state.skippedSteps.isEmpty())

        // Non-skippable statuses, stop, and hazard never skip even with on_fail="skip"
        for (status in listOf(
            StepExecutionStatus.PROTECTION_DENIED,
            StepExecutionStatus.AMBIGUOUS_SLOT,
            StepExecutionStatus.UNKNOWN_EFFECTS,
            StepExecutionStatus.BUDGET_EXHAUSTED,
            StepExecutionStatus.FAILED
        )) {
            val out = PlanEngine.tick(started, tickInput(currentTick = 2L, stepExecStatus = status))
            assertTrue(out.state.skippedSteps.isEmpty(), "status=$status must not skip")
        }
        val hazardOut = PlanEngine.tick(
            started,
            PlanTickInput(
                worldId = "w1",
                currentTick = 2L,
                stopped = false,
                companionAlive = true,
                companionPresent = true,
                companionPos = BlockPosDto(0, 64, 0),
                ownerPresent = true,
                ownerPos = BlockPosDto(2, 64, 0),
                openContainerPos = BlockPosDto(1, 64, 0),
                stepExecStatus = StepExecutionStatus.SKIPPABLE_TARGET_MISS,
                stepExecDetail = "miss",
                latestReceipt = JobReceiptView.empty(),
                companionInventoryCounts = emptyMap(),
                containerAccessAllowed = true,
                companionInHazard = true
            )
        )
        assertEquals(JobStatus.FAILED, hazardOut.state.status)
        assertTrue(hazardOut.state.skippedSteps.isEmpty())

        val stopOut = PlanEngine.tick(
            started,
            tickInput(currentTick = 2L, stopped = true, stepExecStatus = StepExecutionStatus.SKIPPABLE_TARGET_MISS)
        )
        assertEquals(JobStatus.STOPPED, stopOut.state.status)
        assertTrue(stopOut.state.skippedSteps.isEmpty())
    }
}
