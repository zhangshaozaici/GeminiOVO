package io.github.zhangshaozaici.geminiovo.planning

import io.github.zhangshaozaici.geminiovo.action.ActionExecutor
import io.github.zhangshaozaici.geminiovo.control.ActionControl
import io.github.zhangshaozaici.geminiovo.control.RequestDedupIndex
import io.github.zhangshaozaici.geminiovo.evidence.OperationJournal
import io.github.zhangshaozaici.geminiovo.interaction.TargetReachPolicy
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.EffectsState
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.EvidenceSource
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.JobReceiptView
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.JobStatus
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PauseReason
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanBudgetDto
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanStepDto
import io.github.zhangshaozaici.geminiovo.navigation.PathSearch.WaypointAction
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy
import io.github.zhangshaozaici.geminiovo.protection.OwnerRegistry
import io.github.zhangshaozaici.geminiovo.storage.HomePaths
import net.minecraft.core.Direction
import net.minecraft.world.InteractionHand
import net.minecraft.world.level.ClipContext
import net.minecraft.world.phys.Vec3
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotEquals
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertNotSame
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertSame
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
    fun `bound owner cancels active and queued work but the next instruction starts immediately`(@TempDir dir: Path) {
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

        val queued = control.submitPlan("w1", "queued", "queued", PlanBudgetDto.defaults(),
            listOf(step("queued", "say", text = "stale")), true)
        val stopped = control.triggerStopByOwner(ownerUuid, "stop now", 11L, null)
        assertNotNull(stopped)
        assertEquals(active.jobId(), stopped!!.invalidatedJobId())
        assertEquals(JobStatus.STOPPED, control.queryJob(active.jobId(), null)!!.status())
        assertEquals(JobStatus.STOPPED, control.queryJob(queued.jobId(), null)!!.status())
        assertTrue(control.listQueuedJobIds().isEmpty())
        val fresh = control.submitPlan("w1", "r2", "after", PlanBudgetDto.defaults(),
            listOf(step("s", "say", text = "x")), true)
        assertTrue(fresh.ok(), fresh.errorCode())
        assertEquals(fresh.jobId(), control.activeJobId)
        val old = control.submitPlan("w1", "r1", "work", PlanBudgetDto.defaults(),
            listOf(step("s", "look_at", pos = BlockPosDto(0, 64, 0))), true)
        assertTrue(old.deduplicated())
        assertEquals(JobStatus.STOPPED, old.status())
        assertEquals(fresh.jobId(), control.activeJobId)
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
    fun `only the recipient at throw time can settle a delivery after rebinding`() {
        val journal = OperationJournal()
        val drop = UUID.randomUUID()
        val recipient = UUID.randomUUID()
        journal.beginDeliveryOp("j1", "deliver", "minecraft:coal", 3, 3, drop, 100L, recipient)
        journal.onOwnerPickedUpDelivery(drop, "minecraft:coal", 1, 105L, UUID.randomUUID())
        journal.onOwnerPickedUpDelivery(drop, "minecraft:coal", 1, 106L)
        assertEquals(0, journal.buildJobReceipt("j1").deliveredCount())
        journal.onOwnerPickedUpDelivery(drop, "minecraft:coal", 2, 110L, recipient)
        assertEquals(2, journal.buildJobReceipt("j1").deliveredCount())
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

    @Test
    fun `ActionControl invalidates prepared lookahead on plan modify and owner stop`(@TempDir dir: Path) {
        val owners = OwnerRegistry(HomePaths(dir))
        val ownerUuid = UUID.randomUUID()
        owners.bind(ownerUuid, "Alice")

        val policy = AccessPolicy()
        val journal = OperationJournal()
        val executor = ActionExecutor(policy, journal)
        val control = ActionControl(owners, policy, journal, executor) { _, _ -> }

        val stepA = step("a", "break_block", pos = BlockPosDto(1, 64, 0))
        val stepB = step("b", "break_block", pos = BlockPosDto(2, 64, 0))
        val sub = control.submitPlan("w1", "r-lookahead", "mine two", PlanBudgetDto(16, 200, 2, 2, 0), listOf(stepA, stepB), true)
        assertTrue(sub.ok())

        val hint = ActionExecutor.PreparedStepHint(
            sub.jobId(), 1, "b", "break_block", "minecraft:overworld",
            BlockPosDto(2, 64, 0), null, ClipContext.Fluid.NONE,
            BlockPosDto(0, 64, 0), 65.62, null, BlockPosDto(1, 64, 0),
            listOf(BlockPosDto(0, 64, 0), BlockPosDto(1, 64, 0)),
            listOf(WaypointAction.WALK, WaypointAction.WALK)
        )
        executor.setPreparedNextStepForTest(hint)
        assertNotNull(executor.preparedNextStep)

        // Modifying unstarted tail must discard stale lookahead immediately
        val mod = control.modifyPlan(sub.jobId(), 1, listOf(step("c", "say", text = "changed")))
        assertTrue(mod.ok())
        assertNull(executor.preparedNextStep)

        // Owner stop must also discard any prepared lookahead
        executor.setPreparedNextStepForTest(hint)
        assertNotNull(executor.preparedNextStep)
        assertNotNull(control.triggerStopByOwner(ownerUuid, "stop", 50L, null))
        assertNull(executor.preparedNextStep)
    }

    @Test
    fun `ActionControl canonicalizes defaults before dedup and atomic write guard excludes multi-tick steps`(@TempDir dir: Path) {
        val owners = OwnerRegistry(HomePaths(dir))
        val policy = AccessPolicy()
        val journal = OperationJournal()
        val executor = ActionExecutor(policy, journal)
        val control = ActionControl(owners, policy, journal, executor) { _, _ -> }

        val omittedDefaults = PlanStepDto(
            "p1", "place_block", BlockPosDto(2, 64, 0), null, null, null, "minecraft:cobblestone", null,
            null, null, null, null, null, null,
            emptyList(), emptyList(), emptyList(), null, emptyMap(),
            null, null, null, null, null, null, null,
            null, null, null, null, null, null, null,
            null, null, null, null, null, null, null, null,
            null, emptyList(), null, null, null, null, null, null, null
        )
        val explicitDefaults = PlanStepDto(
            "p1", "place_block", BlockPosDto(2, 64, 0), null, null, null, "minecraft:cobblestone", null,
            null, null, null, null, null, null,
            emptyList(), emptyList(), emptyList(), null, emptyMap(),
            null, null, null, null, null, null, "main_hand",
            null, null, null, null, null, null, null,
            null, null, null, null, null, null, null, null,
            null, emptyList(), null, null, true, false, null, "fail", null
        )
        val budget = PlanBudgetDto(16, 200, 2, 0, 1)
        val first = control.submitPlan("w1", "req-canon", "place", budget, listOf(omittedDefaults), true)
        assertTrue(first.ok(), first.message())
        val dup = control.submitPlan("w1", "req-canon", "place", budget, listOf(explicitDefaults), true)
        assertTrue(dup.ok() && dup.deduplicated(), dup.message())
        assertEquals(first.jobId(), dup.jobId())

        // Atomic write guard: only cursor/menu/craft clicks block self-rescue, never multi-tick actions
        assertFalse(executor.hasAtomicMenuOrCursorWrite(null))
        assertTrue(ActionExecutor.isAtomicMenuOrCraftStepType("menu_click"))
        assertTrue(ActionExecutor.isAtomicMenuOrCraftStepType("transfer_item"))
        assertTrue(ActionExecutor.isAtomicMenuOrCraftStepType("craft"))
        assertFalse(ActionExecutor.isAtomicMenuOrCraftStepType("eat"))
        assertFalse(ActionExecutor.isAtomicMenuOrCraftStepType("use_item"))
        assertFalse(ActionExecutor.isAtomicMenuOrCraftStepType("break_block"))
        assertFalse(ActionExecutor.isAtomicMenuOrCraftStepType("smelt"))
        assertFalse(ActionExecutor.isAtomicMenuOrCraftStepType("harvest_blocks"))
    }

    @Test
    fun `ActionControl interleaves Job A and Job B delivery_updated counts and rejects unknown UUID`(@TempDir dir: Path) {
        val owners = OwnerRegistry(HomePaths(dir))
        val policy = AccessPolicy()
        val journal = OperationJournal()
        val events = mutableListOf<Pair<String, Map<String, Any?>>>()
        val control = ActionControl(owners, policy, journal, ActionExecutor(policy, journal)) { type, fields ->
            events += type to fields
        }

        val jobsField = ActionControl::class.java.getDeclaredField("jobsById").apply { isAccessible = true }
        val stateField = ActionControl.JobEntry::class.java.getDeclaredField("state").apply { isAccessible = true }
        fun setDeliveryTarget(jobId: String, target: Int) {
            @Suppress("UNCHECKED_CAST")
            val entry = (jobsField.get(control) as Map<String, ActionControl.JobEntry>)[jobId]!!
            val cur = stateField.get(entry) as PlanState
            stateField.set(entry, cur.copy(deliveryTarget = target, deliveryRemaining = target))
        }

        val subA = control.submitPlan("w1", "req-a", "deliver A", PlanBudgetDto.defaults(), listOf(step("a", "look_at", pos = BlockPosDto(1, 64, 0))), true)
        assertTrue(subA.ok())
        setDeliveryTarget(subA.jobId(), 4)
        val dropA = UUID.randomUUID()
        journal.beginDeliveryOp(subA.jobId(), "delA", "minecraft:iron_ingot", 4, 4, dropA, 10L)

        journal.onOwnerPickedUpDelivery(dropA, "minecraft:iron_ingot", 2, 11L)
        val ev1 = events.last { it.first == "delivery_updated" }.second
        assertEquals(subA.jobId(), ev1["job_id"])
        assertEquals(4, ev1["target"])
        assertEquals(2, ev1["received"])
        assertEquals(2, ev1["delivered_count"])
        assertEquals(2, ev1["remaining"])
        assertEquals(2, ev1["pending"])
        assertEquals(2, ev1["pending_unknown_count"])

        val subB = control.submitPlan("w1", "req-b", "deliver B", PlanBudgetDto.defaults(), listOf(step("b", "look_at", pos = BlockPosDto(2, 64, 0))), true, "preempt")
        assertTrue(subB.ok())
        assertEquals(subB.jobId(), control.activeJobId)
        setDeliveryTarget(subB.jobId(), 3)
        val dropB = UUID.randomUUID()
        journal.beginDeliveryOp(subB.jobId(), "delB", "minecraft:gold_ingot", 3, 3, dropB, 12L)

        val countBeforeUnknown = events.count { it.first == "delivery_updated" }
        journal.onOwnerPickedUpDelivery(UUID.randomUUID(), "minecraft:iron_ingot", 2, 13L)
        assertEquals(countBeforeUnknown, events.count { it.first == "delivery_updated" })

        journal.onOwnerPickedUpDelivery(dropA, "minecraft:iron_ingot", 2, 14L)
        val ev2 = events.last { it.first == "delivery_updated" }.second
        assertEquals(subA.jobId(), ev2["job_id"])
        assertEquals(4, ev2["target"])
        assertEquals(4, ev2["received"])
        assertEquals(4, ev2["delivered_count"])
        assertEquals(0, ev2["remaining"])
        assertEquals(0, ev2["pending"])
        assertEquals(0, ev2["pending_unknown_count"])

        val snapB = control.queryJob(subB.jobId(), null)!!
        assertEquals(0, snapB.receipt().deliveredCount())
        assertEquals(3, snapB.receipt().pendingUnknownCount())
    }

    @Test
    fun `ActionControl publishes settled snapshot before terminal event`(@TempDir dir: Path) {
        val owners = OwnerRegistry(HomePaths(dir))
        val policy = AccessPolicy()
        val journal = OperationJournal()
        lateinit var control: ActionControl
        var observedStatusAtEvent: JobStatus? = null
        var observedActiveAtEvent: String? = "unset"
        control = ActionControl(owners, policy, journal, ActionExecutor(policy, journal)) { type, fields ->
            if (type == "plan_paused" || type == "plan_completed" || type == "plan_blocked" || type == "plan_stopped") {
                val jobId = fields["job_id"] as String
                observedStatusAtEvent = control.queryJobOffThread(jobId, null)?.status()
                observedActiveAtEvent = control.activeJobId
            }
        }
        val sub = control.submitPlan("w1", "req-settle", "wait", PlanBudgetDto.defaults(), listOf(step("w", "wait", ticks = 1)), true)
        assertTrue(sub.ok())
        control.onServerTick(null, null, "w1", 10L, null, null)
        assertEquals(JobStatus.INVALIDATED, observedStatusAtEvent)
        assertNull(observedActiveAtEvent)
    }

    @Test
    fun `PlanEngine caps from_step_ref count to confirmed output and records skipped steps on completion`() {
        val baseOutputs = mapOf(
            "take1" to mapOf(
                "job_id" to "j1",
                "world_id" to "w1",
                "tick" to "10",
                "item_id" to "minecraft:oak_log",
                "count" to "2"
            )
        )
        val inv = mapOf("minecraft:oak_log" to 10)
        val wholeRef = step("del1", "deliver_to_owner", count = 4, fromStepRef = "take1")
        val stateWhole = PlanState.createInitial("j1", "r1", "w1", "partial", PlanBudgetDto.defaults(), listOf(wholeRef))
            .withStepOutputs(baseOutputs)
        val outWhole = PlanEngine.tick(stateWhole, input(tick = 11L, inv = inv, activeJobId = "j1"))
        assertEquals(2, (outWhole.decision as PlanDecision.IssueAction).step.count())

        val countRef = step("del2", "deliver_to_owner", itemId = "minecraft:oak_log", count = 4, fromStepRef = "take1.count")
        val stateCount = PlanState.createInitial("j1", "r2", "w1", "partial", PlanBudgetDto.defaults(), listOf(countRef))
            .withStepOutputs(baseOutputs)
        val outCount = PlanEngine.tick(stateCount, input(tick = 11L, inv = inv, activeJobId = "j1"))
        assertEquals(2, (outCount.decision as PlanDecision.IssueAction).step.count())

        val optBreak = step("opt1", "break_block", pos = BlockPosDto(1, 64, 0), onFail = "skip")
        val initSkip = PlanState.createInitial("j2", "r3", "w1", "skip_end", PlanBudgetDto(16, 100, 2, 1, 0), listOf(optBreak))
        val dispatched = PlanEngine.tick(initSkip, input(tick = 1L, remBreak = 1, activeJobId = "j2"))
        val done = PlanEngine.tick(
            dispatched.state,
            input(tick = 2L, status = StepExecutionStatus.SKIPPABLE_TARGET_MISS, detail = "air", remBreak = 1, activeJobId = "j2")
        )
        assertEquals(JobStatus.COMPLETED, done.state.status)
        assertFalse(done.state.detail.contains("All plan steps completed"))
        assertTrue(done.state.detail.contains("1"))
        assertTrue(done.state.detail.contains("opt1"))
    }

    @Test
    fun `PreparedStepHint direct-reach preferred face gating and startStep invalidation metrics`() {
        val policy = AccessPolicy()
        val journal = OperationJournal()
        val executor = ActionExecutor(policy, journal)
        val target = BlockPosDto(2, 64, 0)
        val hit = TargetReachPolicy.HitCandidate(target, target, Vec3(2.0, 64.5, 0.5), Direction.WEST, null, "", true)
        val directHint = ActionExecutor.PreparedStepHint(
            "j1", 1, "b", "break_block", "minecraft:overworld",
            target, null, ClipContext.Fluid.NONE,
            BlockPosDto(0, 64, 0), 65.62, hit, BlockPosDto(0, 64, 0),
            emptyList(), emptyList()
        )
        assertEquals(InteractionHand.MAIN_HAND, directHint.hand())
        assertTrue(directHint.waypoints().isEmpty())

        // startStep invalidates direct-reach hint without counting wasted_path_expansions
        executor.setPreparedNextStepForTest(directHint)
        executor.startStep("j1", 2, step("b", "break_block", pos = target), null, null, 10L)
        assertNull(executor.preparedNextStep)
        var metrics = executor.lookaheadMetricsSnapshot
        assertEquals(1L, metrics["invalidations"])
        assertEquals(0L, metrics["wasted_path_expansions"])

        // Non-empty waypoint hint invalidation increments wasted_path_expansions
        val routedHint = ActionExecutor.PreparedStepHint(
            "j1", 1, "b", "break_block", "minecraft:overworld",
            target, null, ClipContext.Fluid.NONE,
            BlockPosDto(0, 64, 0), 65.62, hit, BlockPosDto(1, 64, 0),
            listOf(BlockPosDto(0, 64, 0), BlockPosDto(1, 64, 0)),
            listOf(WaypointAction.WALK, WaypointAction.WALK),
            InteractionHand.OFF_HAND
        )
        executor.setPreparedNextStepForTest(routedHint)
        executor.startStep("j1", 1, step("b", "break_block", pos = target), null, null, 11L)
        metrics = executor.lookaheadMetricsSnapshot
        assertEquals(2L, metrics["invalidations"])
        assertEquals(1L, metrics["wasted_path_expansions"])

        // Direct-reach preferred face matches only exact target, null requestedFace, and matching hand
        val activeField = ActionExecutor::class.java.getDeclaredField("activeDirectHint").apply { isAccessible = true }
        val prefMethod = ActionExecutor::class.java.getDeclaredMethod(
            "activeDirectHintPreferredFace",
            BlockPosDto::class.java, Direction::class.java, InteractionHand::class.java
        ).apply { isAccessible = true }
        activeField.set(executor, directHint)
        assertEquals(Direction.WEST, prefMethod.invoke(executor, target, null, InteractionHand.MAIN_HAND))
        assertNull(prefMethod.invoke(executor, BlockPosDto(3, 64, 0), null, InteractionHand.MAIN_HAND))
        assertNull(prefMethod.invoke(executor, target, Direction.UP, InteractionHand.MAIN_HAND))
        assertNull(prefMethod.invoke(executor, target, null, InteractionHand.OFF_HAND))
    }

    @Test
    fun `OperationJournal caches immutable JobReceiptView until receipt-changing mutations`() {
        val journal = OperationJournal()
        val empty1 = journal.buildJobReceipt("j-cache")
        val empty2 = journal.buildJobReceipt("j-cache")
        assertSame(empty1, empty2)

        journal.recordCompletedOp("j-cache", "s1", "take", EffectsState.CONFIRMED, 4, 4, "ok", 10L, "minecraft:oak_log")
        val r1 = journal.buildJobReceipt("j-cache")
        assertNotSame(empty1, r1)
        assertSame(r1, journal.buildJobReceipt("j-cache"))
        assertEquals(4, r1.takenCount())

        // Budget counters do not change JobReceiptView
        journal.recordBreakUsed("j-cache", 1)
        journal.recordPlaceUsed("j-cache", 2)
        assertSame(r1, journal.buildJobReceipt("j-cache"))

        val dropUuid = UUID.randomUUID()
        journal.beginDeliveryOp("j-cache", "s2", "minecraft:oak_log", 4, 4, dropUuid, 11L)
        val r2 = journal.buildJobReceipt("j-cache")
        assertNotSame(r1, r2)
        assertSame(r2, journal.buildJobReceipt("j-cache"))
        assertEquals(4, r2.droppedCount())
        assertEquals(4, r2.pendingUnknownCount())

        journal.onOwnerPickedUpDelivery(dropUuid, "minecraft:oak_log", 2, 12L)
        val r3 = journal.buildJobReceipt("j-cache")
        assertNotSame(r2, r3)
        assertSame(r3, journal.buildJobReceipt("j-cache"))
        assertEquals(2, r3.deliveredCount())
        assertEquals(2, r3.pendingUnknownCount())
    }

    @Test
    fun `tickChained deduplicates ticksElapsed across 0 1 2 3 nested branches while capping maxSteps and maxLoops`() {
        fun nestedBranch(depth: Int): PlanStepDto {
            var cur = step("leaf", "say", text = "hi")
            for (i in depth downTo 1) {
                cur = step("b$i", "branch", condition = "owner_present", thenSteps = listOf(cur))
            }
            return cur
        }
        val budget = PlanBudgetDto(16, 2, 2, 0, 0)
        for (depth in 0..3) {
            val init = PlanState.createInitial("j$depth", "r$depth", "w1", "dedup", budget, listOf(nestedBranch(depth)))
            val out = PlanEngine.tickChained(init, input(tick = 10L))
            assertTrue(out.decision is PlanDecision.IssueAction, "depth=$depth should issue leaf within maxTicks=2")
            assertEquals("leaf", (out.decision as PlanDecision.IssueAction).step.id())
            assertEquals(1, out.state.ticksElapsed, "depth=$depth must consume only 1 ticksElapsed on tick 10")
            assertEquals(10L, out.state.lastCountedTick)
        }

        // maxSteps still caps independent of tick deduplication
        val stepCapped = PlanState.createInitial("js", "rs", "w1", "steps", PlanBudgetDto(2, 10, 2, 0, 0), listOf(nestedBranch(3)))
        val stepOut = PlanEngine.tickChained(stepCapped, input(tick = 10L))
        assertTrue(stepOut.decision is PlanDecision.Pause)
        assertEquals("budget_steps_exhausted", stepOut.decision.ruleName)
        assertEquals(1, stepOut.state.ticksElapsed)

        // maxLoops still caps independent of tick deduplication
        val loopStep = step("lp", "loop", maxIterations = 5, bodySteps = listOf(step("inner", "branch", condition = "owner_present", thenSteps = emptyList())))
        val loopState = PlanState.createInitial("jl", "rl", "w1", "loops", PlanBudgetDto(16, 10, 1, 0, 0), listOf(loopStep))
        val loopOut = PlanEngine.tickChained(loopState, input(tick = 10L))
        assertEquals(1, loopOut.state.loopIterations["lp"])
        assertEquals(1, loopOut.state.ticksElapsed)
    }

    @Test
    fun `companionSleeping holds move_to in waiting_awake with maxWaitTicks while allowing say and wait`() {
        val mvWithTimeout = PlanStepDto(
            "mv1", "move_to", BlockPosDto(2, 64, 0), null, null, null, null, null,
            null, 2, null, null, null, null,
            emptyList(), emptyList(), emptyList(), null, emptyMap(),
            null, null, null, null, null, null, null,
            null, null, null, null, null, null, null,
            null, null, null, null, null, null, null, null,
            null, emptyList(), null, null, null, null, null, null, null
        )
        val sleepingInit = PlanState.createInitial("j1", "r1", "w1", "sleep", PlanBudgetDto.defaults(), listOf(mvWithTimeout))
        val wait1 = PlanEngine.tick(sleepingInit, input(tick = 10L).copy(companionSleeping = true))
        assertEquals(JobStatus.WAITING, wait1.state.status)
        assertFalse(wait1.state.stepStarted)
        assertTrue(wait1.decision is PlanDecision.WaitTick)
        assertEquals("waiting_awake", (wait1.decision as PlanDecision.WaitTick).reason)
        assertEquals("10", wait1.state.stepOutputs["__sleep_wait:mv1"]?.get("start_tick"))

        // Waking before maxWaitTicks dispatches cleanly and removes tracking key
        val woken = PlanEngine.tick(wait1.state, input(tick = 11L).copy(companionSleeping = false))
        assertTrue(woken.decision is PlanDecision.IssueAction)
        assertEquals("mv1", (woken.decision as PlanDecision.IssueAction).step.id())
        assertNull(woken.state.stepOutputs["__sleep_wait:mv1"])

        // Staying asleep through maxWaitTicks pauses with BUDGET_EXHAUSTED
        val timedOut = PlanEngine.tick(wait1.state, input(tick = 12L).copy(companionSleeping = true))
        assertTrue(timedOut.decision is PlanDecision.Pause)
        assertEquals(PauseReason.BUDGET_EXHAUSTED, (timedOut.decision as PlanDecision.Pause).reason)
        assertNull(timedOut.state.stepOutputs["__sleep_wait:mv1"])

        // say and wait are still permitted while sleeping
        val sayAndWait = PlanState.createInitial(
            "j2", "r2", "w1", "sleep_ok", PlanBudgetDto.defaults(),
            listOf(step("s1", "say", text = "zzz"), step("w1", "wait", ticks = 2))
        )
        val sayOut = PlanEngine.tick(sayAndWait, input(tick = 10L).copy(companionSleeping = true))
        assertTrue(sayOut.decision is PlanDecision.IssueAction)
        assertEquals("s1", (sayOut.decision as PlanDecision.IssueAction).step.id())
        val waitOut = PlanEngine.tickChained(
            sayOut.state,
            input(tick = 11L, status = StepExecutionStatus.SUCCEEDED).copy(companionSleeping = true)
        )
        assertEquals(JobStatus.WAITING, waitOut.state.status)
        assertEquals("wait_started", (waitOut.decision as PlanDecision.WaitTick).reason)
    }

    @Test
    fun `modifyTail rejects prefix collision and sequential duplicates while allowing mutually exclusive branch arms`() {
        val baseSteps = listOf(
            step("prefix_br", "branch", condition = "owner_present", thenSteps = listOf(step("p_inner", "say", text = "p"))),
            step("old_tail", "say", text = "old")
        )
        val base = PlanState.createInitial("j1", "r1", "w1", "mod", PlanBudgetDto.defaults(), baseSteps)
            .copy(stepIndex = 1, stepStarted = false, status = JobStatus.RUNNING)

        val prefixCollide = PlanEngine.modifyTail(base, 1, listOf(step("p_inner", "say", text = "dup")))
        assertFalse(prefixCollide.ok)
        assertEquals("INVALID_PARAMS", prefixCollide.errorCode)

        val seqDup = PlanEngine.modifyTail(base, 1, listOf(step("t1", "say", text = "a"), step("t1", "say", text = "b")))
        assertFalse(seqDup.ok)
        assertEquals("INVALID_PARAMS", seqDup.errorCode)

        val branchAfterArmDup = PlanEngine.modifyTail(
            base, 1,
            listOf(
                step(
                    "br", "branch", condition = "owner_present",
                    thenSteps = listOf(step("arm", "say", text = "yes")),
                    elseSteps = listOf(step("other", "say", text = "no"))
                ),
                step("arm", "say", text = "after")
            )
        )
        assertFalse(branchAfterArmDup.ok)
        assertEquals("INVALID_PARAMS", branchAfterArmDup.errorCode)

        val exclusiveArms = PlanEngine.modifyTail(
            base, 1,
            listOf(
                step(
                    "br", "branch", condition = "owner_present",
                    thenSteps = listOf(step("arm", "say", text = "yes")),
                    elseSteps = listOf(step("arm", "say", text = "no"))
                ),
                step("after", "say", text = "done")
            )
        )
        assertTrue(exclusiveArms.ok)
        assertEquals(2, exclusiveArms.state.planRev)
    }

    @Test
    fun `wait wake_on handles ownerSameDimension immediate condition wake and seq or start-tick baselines`() {
        fun waitStep(id: String, wakeOn: String, ticks: Int = 10): PlanStepDto = PlanStepDto(
            id, "wait", null, null, null, null, null, null,
            null, ticks, ticks, null, null, null,
            emptyList(), emptyList(), emptyList(), null, emptyMap(),
            null, null, null, null, null, null, null,
            null, null, null, null, null, null, null,
            null, null, null, wakeOn, null, null, null, null,
            null, emptyList(), null, null, null, null, null, null, null
        )

        // owner_nearby must not wake across dimensions even with same coordinates and tag
        val nearInit = PlanState.createInitial("j1", "r1", "w1", "near", PlanBudgetDto.defaults(), listOf(waitStep("wn", "owner_nearby")))
        val crossDim = PlanEngine.tick(
            nearInit,
            input(tick = 10L).copy(
                ownerPresent = true,
                ownerSameDimension = false,
                companionPos = BlockPosDto(0, 64, 0),
                ownerPos = BlockPosDto(1, 64, 0),
                lastEventTags = setOf("owner_nearby")
            )
        )
        assertEquals(JobStatus.WAITING, crossDim.state.status)
        val crossDimHold = PlanEngine.tick(
            crossDim.state,
            input(tick = 11L).copy(
                ownerPresent = true,
                ownerSameDimension = false,
                companionPos = BlockPosDto(0, 64, 0),
                ownerPos = BlockPosDto(1, 64, 0),
                lastEventTags = setOf("owner_nearby")
            )
        )
        assertEquals(JobStatus.WAITING, crossDimHold.state.status)
        val sameDimWake = PlanEngine.tick(
            crossDimHold.state,
            input(tick = 12L).copy(
                ownerPresent = true,
                ownerSameDimension = true,
                companionPos = BlockPosDto(0, 64, 0),
                ownerPos = BlockPosDto(1, 64, 0)
            )
        )
        assertEquals(JobStatus.COMPLETED, sameDimWake.state.status)

        // state-now condition wakes immediately on start tick
        val condInit = PlanState.createInitial("j2", "r2", "w1", "cond", PlanBudgetDto.defaults(), listOf(waitStep("wc", "condition:owner_present")))
        val condDone = PlanEngine.tick(condInit, input(tick = 10L))
        assertEquals(JobStatus.COMPLETED, condDone.state.status)
        assertEquals(1, condDone.state.completedSteps)

        // inventory_changed with seq tracking ignores unrelated item change and wakes when matching item count changes
        val invSeqInit = PlanState.createInitial("j3", "r3", "w1", "inv", PlanBudgetDto.defaults(), listOf(waitStep("wi", "inventory_changed:minecraft:oak_log")))
        val invStarted = PlanEngine.tick(
            invSeqInit,
            input(tick = 10L, inv = mapOf("minecraft:oak_log" to 2)).copy(inventoryChangeSeq = 5L, menuChangeSeq = 0L)
        )
        assertEquals(JobStatus.WAITING, invStarted.state.status)
        assertNotNull(invStarted.state.stepOutputs["__wait_baseline:wi"])
        val invUnrelated = PlanEngine.tick(
            invStarted.state,
            input(tick = 11L, inv = mapOf("minecraft:oak_log" to 2, "minecraft:dirt" to 1)).copy(inventoryChangeSeq = 6L, menuChangeSeq = 0L)
        )
        assertEquals(JobStatus.WAITING, invUnrelated.state.status)
        val invChanged = PlanEngine.tick(
            invUnrelated.state,
            input(tick = 12L, inv = mapOf("minecraft:oak_log" to 3, "minecraft:dirt" to 1)).copy(inventoryChangeSeq = 7L, menuChangeSeq = 0L)
        )
        assertEquals(JobStatus.COMPLETED, invChanged.state.status)
        assertNull(invChanged.state.stepOutputs["__wait_baseline:wi"])

        // menu_data_changed wakes on seq bump without needing event tag
        val menuInit = PlanState.createInitial("j4", "r4", "w1", "menu", PlanBudgetDto.defaults(), listOf(waitStep("wm", "menu_data_changed")))
        val menuStarted = PlanEngine.tick(menuInit, input(tick = 10L).copy(inventoryChangeSeq = 0L, menuChangeSeq = 4L))
        assertEquals(JobStatus.WAITING, menuStarted.state.status)
        val menuDone = PlanEngine.tick(menuStarted.state, input(tick = 11L).copy(inventoryChangeSeq = 0L, menuChangeSeq = 5L))
        assertEquals(JobStatus.COMPLETED, menuDone.state.status)
        assertNull(menuDone.state.stepOutputs["__wait_baseline:wm"])

        // offline test without seqs honors matching start-tick event tag immediately
        val offlineInit = PlanState.createInitial("j5", "r5", "w1", "off", PlanBudgetDto.defaults(), listOf(waitStep("wo", "inventory_changed:minecraft:oak_log")))
        val offlineDone = PlanEngine.tick(
            offlineInit,
            input(tick = 10L).copy(lastEventTags = setOf("inventory_changed:minecraft:oak_log"))
        )
        assertEquals(JobStatus.COMPLETED, offlineDone.state.status)
    }
}
