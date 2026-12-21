package io.github.zhangshaozaici.geminiovo.planning

import io.github.zhangshaozaici.geminiovo.action.ActionExecutor
import io.github.zhangshaozaici.geminiovo.control.ActionControl
import io.github.zhangshaozaici.geminiovo.control.RequestDedupIndex
import io.github.zhangshaozaici.geminiovo.evidence.OperationJournal
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.EffectsState
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.EvidenceSource
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.JobReceiptView
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.JobStatus
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PauseReason
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanBudgetDto
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanStepDto
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy
import io.github.zhangshaozaici.geminiovo.protection.OwnerRegistry
import io.github.zhangshaozaici.geminiovo.storage.HomePaths
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotEquals
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.nio.file.Path
import java.util.UUID

class PlanAndControlTest {

    private fun step(
        id: String,
        type: String,
        pos: BlockPosDto? = null,
        itemId: String? = null,
        count: Int? = null,
        condition: String? = null,
        thenSteps: List<PlanStepDto> = emptyList(),
        elseSteps: List<PlanStepDto> = emptyList(),
        bodySteps: List<PlanStepDto> = emptyList(),
        maxIterations: Int? = null,
        ticks: Int? = null,
        text: String? = null,
        direction: String? = null,
        fromStepRef: String? = null,
        onFail: String? = null,
        allowPlace: Boolean? = null
    ): PlanStepDto = PlanStepDto(
        id, type, pos, null, null, direction, itemId, count,
        null, null, ticks, text, null, condition,
        thenSteps, elseSteps, bodySteps, maxIterations, emptyMap(),
        null, null, null, null, null, null,
        null, null, null, null, null, null,
        null, null, null, null, null, null,
        fromStepRef, null, null, null,
        null, emptyList(), null, null, null, null, null, onFail, allowPlace
    )

    private fun input(
        tick: Long = 10L,
        status: StepExecutionStatus = StepExecutionStatus.IDLE,
        detail: String = "",
        inv: Map<String, Int> = emptyMap(),
        tags: Map<String, Set<String>> = emptyMap(),
        freeSlots: Int = 20,
        durability: Float = 1f,
        health: Float = 20f,
        food: Int = 20,
        delivered: Int = 0,
        remBreak: Int = 0,
        remPlace: Int = 0,
        activeJobId: String? = null
    ): PlanTickInput = PlanTickInput(
        worldId = "w1",
        currentTick = tick,
        stopped = false,
        companionAlive = true,
        companionPresent = true,
        companionPos = BlockPosDto(0, 64, 0),
        ownerPresent = true,
        ownerPos = BlockPosDto(2, 64, 0),
        openContainerPos = null,
        stepExecStatus = status,
        stepExecDetail = detail,
        latestReceipt = JobReceiptView.empty(),
        companionInventoryCounts = inv,
        containerAccessAllowed = true,
        unreservedInventoryCounts = inv,
        companionItemTags = tags,
        remainingBreakBudget = remBreak,
        remainingPlaceBudget = remPlace,
        confirmedDeliveredForJob = delivered,
        activeJobId = activeJobId,
        companionHealth = health,
        companionFood = food,
        freeInventorySlots = freeSlots,
        mainHandDurabilityRatio = durability,
        health = health,
        foodLevel = food
    )

    private fun evalBranch(condition: String, inp: PlanTickInput): String {
        val br = step(
            id = "b", type = "branch", condition = condition,
            thenSteps = listOf(step("yes", "say", text = "y")),
            elseSteps = listOf(step("no", "say", text = "n"))
        )
        val state = PlanState.createInitial("j1", "r1", "w1", "cond", PlanBudgetDto.defaults(), listOf(br))
        val out = PlanEngine.tickChained(state, inp)
        return (out.decision as PlanDecision.IssueAction).step.id()
    }

    @Test
    fun `PlanEngine evaluates negation inventory threshold vital and tag conditions`() {
        val inv = mapOf("minecraft:oak_log" to 3)
        val tags = mapOf("minecraft:oak_log" to setOf("minecraft:logs"))

        assertEquals("yes", evalBranch("has_item:minecraft:oak_log:2", input(inv = inv, tags = tags)))
        assertEquals("no", evalBranch("!has_item:minecraft:oak_log:2", input(inv = inv, tags = tags)))
        assertEquals("yes", evalBranch("has_item:#minecraft:logs:3", input(inv = inv, tags = tags)))
        assertEquals("no", evalBranch("has_item:#minecraft:logs:4", input(inv = inv, tags = tags)))
        assertEquals("yes", evalBranch("free_slots_lt:4", input(freeSlots = 2)))
        assertEquals("no", evalBranch("free_slots_lt:4", input(freeSlots = 10)))
        assertEquals("yes", evalBranch("durability_lt:25", input(durability = 0.2f)))
        assertEquals("yes", evalBranch("health_lt:10", input(health = 8f)))
        assertEquals("yes", evalBranch("food_lt:12", input(food = 10)))
        assertEquals("yes", evalBranch("delivered_lt:3", input(delivered = 1)))
        assertEquals("no", evalBranch("delivered_lt:3", input(delivered = 3)))
    }

    @Test
    fun `tickChained advances zero-gap branches same tick and caps at 4 steps`() {
        val deepBranch = step("b1", "branch", condition = "owner_present", thenSteps = listOf(
            step("b2", "branch", condition = "owner_present", thenSteps = listOf(
                step("b3", "branch", condition = "owner_present", thenSteps = listOf(
                    step("final_say", "say", text = "done")
                ))
            ))
        ))
        val state3 = PlanState.createInitial("j1", "r1", "w1", "chain", PlanBudgetDto.defaults(), listOf(deepBranch))
        val out3 = PlanEngine.tickChained(state3, input())
        assertTrue(out3.decision is PlanDecision.IssueAction)
        assertEquals("final_say", (out3.decision as PlanDecision.IssueAction).step.id())

        // 5 nested branches exceed MAX_SAME_TICK_CHAIN_STEPS (4), leaving a WaitTick after 4 expansions
        val tooDeep = step("b1", "branch", condition = "owner_present", thenSteps = listOf(
            step("b2", "branch", condition = "owner_present", thenSteps = listOf(
                step("b3", "branch", condition = "owner_present", thenSteps = listOf(
                    step("b4", "branch", condition = "owner_present", thenSteps = listOf(
                        step("b5", "branch", condition = "owner_present", thenSteps = listOf(
                            step("s", "say", text = "hi")
                        ))
                    ))
                ))
            ))
        ))
        val state5 = PlanState.createInitial("j2", "r2", "w1", "cap", PlanBudgetDto.defaults(), listOf(tooDeep))
        val out5 = PlanEngine.tickChained(state5, input())
        assertEquals(4, PlanEngine.MAX_SAME_TICK_CHAIN_STEPS)
        assertTrue(out5.decision is PlanDecision.WaitTick)
    }

    @Test
    fun `PlanEngine enforces breakBudget and placeBudget caps before dispatch`() {
        val breakStep = step("br", "break_block", pos = BlockPosDto(1, 64, 0))
        val noBreak = PlanState.createInitial("j1", "r1", "w1", "b", PlanBudgetDto(16, 100, 2, 0, 0), listOf(breakStep))
        val outBreak = PlanEngine.tick(noBreak, input(remBreak = 0, activeJobId = "j1"))
        assertTrue(outBreak.decision is PlanDecision.Pause)
        assertEquals(PauseReason.BUDGET_EXHAUSTED, (outBreak.decision as PlanDecision.Pause).reason)

        val placeStep = step("pl", "place_block", pos = BlockPosDto(1, 64, 0), itemId = "minecraft:cobblestone")
        val noPlace = PlanState.createInitial("j2", "r2", "w1", "p", PlanBudgetDto(16, 100, 2, 0, 0), listOf(placeStep))
        val outPlace = PlanEngine.tick(noPlace, input(remPlace = 0, activeJobId = "j2"))
        assertTrue(outPlace.decision is PlanDecision.Pause)
        assertEquals(PauseReason.BUDGET_EXHAUSTED, (outPlace.decision as PlanDecision.Pause).reason)

        val withPlace = PlanState.createInitial("j3", "r3", "w1", "p", PlanBudgetDto(16, 100, 2, 0, 1), listOf(placeStep))
        val outOk = PlanEngine.tick(withPlace, input(remPlace = 1, activeJobId = "j3"))
        assertTrue(outOk.decision is PlanDecision.IssueAction)
        assertEquals(1, outOk.state.placeBudgetUsed)
    }

    @Test
    fun `SKIPPABLE_TARGET_MISS skips step refunds budget and blocks downstream from_step_ref`() {
        val skippable = step("mine_opt", "break_block", pos = BlockPosDto(1, 64, 0), onFail = "skip")
        val downstream = step("use_pos", "look_at", fromStepRef = "mine_opt.pos")
        val initial = PlanState.createInitial(
            "j1", "r1", "w1", "skip", PlanBudgetDto(16, 100, 2, 1, 0), listOf(skippable, downstream)
        )
        val dispatched = PlanEngine.tick(initial, input(tick = 1L, remBreak = 1, activeJobId = "j1"))
        assertEquals(1, dispatched.state.breakBudgetUsed)

        val skipped = PlanEngine.tickChained(
            dispatched.state,
            input(tick = 2L, status = StepExecutionStatus.SKIPPABLE_TARGET_MISS, detail = "already air", remBreak = 1, activeJobId = "j1")
        )
        assertTrue("mine_opt" in skipped.state.skippedSteps)
        assertEquals(0, skipped.state.breakBudgetUsed, "Skipped break step must refund its reserved budget")
        assertFalse(skipped.decision is PlanDecision.IssueAction, "Downstream from_step_ref must not run on skipped output")
        assertEquals(JobStatus.PAUSED, skipped.state.status)
    }

    @Test
    fun `ActionControl queues FIFO and preempts safe active jobs`(@TempDir dir: Path) {
        val owners = OwnerRegistry(HomePaths(dir))
        val policy = AccessPolicy()
        val journal = OperationJournal()
        val executor = ActionExecutor(policy, journal)
        val control = ActionControl(owners, policy, journal, executor) { _, _ -> }

        val s1 = control.submitPlan("w1", "req-1", "g1", PlanBudgetDto.defaults(), listOf(step("a", "look_at", pos = BlockPosDto(1, 64, 0))), true, "normal")
        val s2 = control.submitPlan("w1", "req-2", "g2", PlanBudgetDto.defaults(), listOf(step("b", "look_at", pos = BlockPosDto(2, 64, 0))), true, "normal")
        assertTrue(s1.ok() && s2.ok())
        assertEquals(s1.jobId(), control.activeJobId)
        assertEquals(listOf(s2.jobId()), control.listQueuedJobIds())

        val s3 = control.submitPlan("w1", "req-3", "g3", PlanBudgetDto.defaults(), listOf(step("c", "say", text = "urgent")), true, "preempt")
        assertTrue(s3.ok())
        assertEquals(s3.jobId(), control.activeJobId)
        assertEquals("preempted", s3.message())
        assertEquals(listOf(s2.jobId()), control.listQueuedJobIds())
    }

    @Test
    fun `ActionControl enforces bound owner stop lock and forbids unconfirmed resume`(@TempDir dir: Path) {
        val owners = OwnerRegistry(HomePaths(dir))
        val ownerUuid = UUID.randomUUID()
        val strangerUuid = UUID.randomUUID()
        owners.bind(ownerUuid, "Alice")

        val policy = AccessPolicy()
        val journal = OperationJournal()
        val control = ActionControl(owners, policy, journal, ActionExecutor(policy, journal)) { _, _ -> }

        val active = control.submitPlan("w1", "r1", "work", PlanBudgetDto.defaults(), listOf(step("s", "look_at", pos = BlockPosDto(0, 64, 0))), true)
        assertTrue(active.ok())

        assertNull(control.triggerStopByOwner(strangerUuid, "fake", 10L, null))
        assertFalse(control.isStopped)

        val stopped = control.triggerStopByOwner(ownerUuid, "stop now", 11L, null)
        assertNotNull(stopped)
        assertTrue(control.isStopped)
        assertEquals(active.jobId(), stopped!!.invalidatedJobId())

        val blocked = control.submitPlan("w1", "r2", "after", PlanBudgetDto.defaults(), listOf(step("s", "say", text = "x")), true)
        assertFalse(blocked.ok())
        assertEquals("STOP_LOCKED", blocked.errorCode())

        assertFalse(control.triggerResume(false, "mcp").ok())
        assertFalse(control.triggerResume(true, "mcp").ok())
        assertTrue(control.isStopped)

        assertFalse(control.unlockByBoundOwnerInGame(strangerUuid, "chat", 12L).ok())
        assertTrue(control.unlockByBoundOwnerInGame(ownerUuid, "chat", 13L).ok())
        assertFalse(control.isStopped)
    }

    @Test
    fun `RequestDedupIndex deduplicates detects conflict and enforces capacity`() {
        val idx = RequestDedupIndex(2)
        val s1 = listOf(step("a", "say", text = "hi"))
        val s2 = listOf(step("a", "say", text = "bye"))
        val h1 = RequestDedupIndex.computePayloadSignature("w1", "normal", "g", PlanBudgetDto.defaults(), s1)
        val h2 = RequestDedupIndex.computePayloadSignature("w1", "normal", "g", PlanBudgetDto.defaults(), s2)
        assertNotEquals(h1, h2)

        idx.record("r1", "j1", h1, 1, JobStatus.QUEUED)
        val exact = idx.lookup("r1", h1)
        assertTrue(exact.found() && !exact.conflict())
        assertEquals("j1", exact.jobId())

        val conflict = idx.lookup("r1", h2)
        assertTrue(conflict.found() && conflict.conflict())

        idx.record("r2", "j2", h2, 1, JobStatus.QUEUED)
        assertTrue(idx.canAcceptNew("r1"))
        assertFalse(idx.canAcceptNew("r3"))
    }

    @Test
    fun `OperationJournal attributes owner pickups capped to droppedCount and tracks budgets`() {
        val journal = OperationJournal()
        val dropUuid = UUID.randomUUID()
        journal.beginDeliveryOp("j1", "deliver", "minecraft:iron_ingot", 5, 3, dropUuid, 100L)

        // Mismatched itemId must not credit delivery
        journal.onOwnerPickedUpDelivery(dropUuid, "minecraft:dirt", 3, 101L)
        assertEquals(0, journal.getConfirmedDeliveredForJob("j1", "minecraft:iron_ingot"))

        // Partial pickup then over-pickup caps cleanly at droppedCount (3)
        journal.onOwnerPickedUpDelivery(dropUuid, "minecraft:iron_ingot", 2, 102L)
        journal.onOwnerPickedUpDelivery(dropUuid, "minecraft:iron_ingot", 4, 103L)
        assertEquals(3, journal.getConfirmedDeliveredForJob("j1", "minecraft:iron_ingot"))

        journal.recordBreakUsed("j1", 2)
        journal.recordPlaceUsed("j1", 5)
        assertEquals(2, journal.getBreakBudgetUsed("j1"))
        assertEquals(5, journal.getPlaceBudgetUsed("j1"))

        val receipt = journal.buildJobReceipt("j1")
        assertEquals(EffectsState.CONFIRMED, receipt.effects())
        assertEquals(EvidenceSource.SERVER_DIRECT, receipt.evidenceSource())
        assertEquals(3, receipt.droppedCount())
        assertEquals(3, receipt.deliveredCount())
        assertEquals(0, receipt.pendingUnknownCount())
        assertEquals(2, receipt.deficitCount())
    }
}
