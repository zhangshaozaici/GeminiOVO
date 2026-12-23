package io.github.zhangshaozaici.geminiovo.runtime

import io.github.zhangshaozaici.geminiovo.action.ActionExecutor
import io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer.AutonomousInputState
import io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer.FacingArbitrator
import io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer.FacingOwner
import io.github.zhangshaozaici.geminiovo.control.ActionControl
import io.github.zhangshaozaici.geminiovo.control.SelfRescueController
import io.github.zhangshaozaici.geminiovo.evidence.OperationJournal
import io.github.zhangshaozaici.geminiovo.interaction.HarvestLoopPlanner
import io.github.zhangshaozaici.geminiovo.interaction.WorldInteractions
import io.github.zhangshaozaici.geminiovo.mcp.EventCursor
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.JobReceiptView
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.JobStatus
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanBudgetDto
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanStepDto
import io.github.zhangshaozaici.geminiovo.perception.ObservationStore
import io.github.zhangshaozaici.geminiovo.planning.PlanDecision
import io.github.zhangshaozaici.geminiovo.planning.PlanEngine
import io.github.zhangshaozaici.geminiovo.planning.PlanState
import io.github.zhangshaozaici.geminiovo.planning.PlanTickInput
import io.github.zhangshaozaici.geminiovo.planning.StepExecutionStatus
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy
import io.github.zhangshaozaici.geminiovo.protection.OwnerRegistry
import io.github.zhangshaozaici.geminiovo.storage.HomePaths
import net.minecraft.core.BlockPos
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotEquals
import org.junit.jupiter.api.Assertions.assertNotNull
import org.junit.jupiter.api.Assertions.assertNull
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir
import java.nio.file.Path
import java.util.UUID
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException

/**
 * Integrated regression tests exercising the three conflict chains from Doc 20 §7.2
 * across real production modules (PlanEngine, ActionControl, ActionExecutor, SelfRescueController,
 * OperationJournal, EventCursor, ObservationStore, WorldInteractions, FacingArbitrator, AutonomousInputState).
 */
class UniversalInteractionConflictChainsTest {

    private fun simpleStep(
        id: String,
        type: String,
        pos: BlockPosDto? = null,
        itemId: String? = null,
        count: Int? = null,
        onFail: String? = null,
        fromStepRef: String? = null,
        wakeOn: String? = null,
        ticks: Int? = null,
        maxWaitTicks: Int? = null,
        bodySteps: List<PlanStepDto> = emptyList(),
        maxIterations: Int? = null,
        text: String? = null
    ): PlanStepDto = PlanStepDto(
        id, type, pos, null, null, null, itemId, count,
        null, maxWaitTicks, ticks, text, null, null,
        emptyList(), emptyList(), bodySteps, maxIterations, emptyMap(),
        null, null, null, null, null, null,
        null, null, null, null, null, null,
        null, null, null, null, null, wakeOn,
        fromStepRef, null, null, null,
        null, emptyList(), null, null, null, null, null, onFail, null
    )

    private fun baseInput(
        worldId: String = "world-1",
        tick: Long = 10L,
        status: StepExecutionStatus = StepExecutionStatus.IDLE,
        detail: String = "",
        jobId: String = "job-1",
        remBreak: Int = 5,
        remPlace: Int = 5,
        recentOutputs: Map<String, Map<String, String>> = emptyMap(),
        ownerSameDimension: Boolean = true,
        inventoryChangeSeq: Long = 0L,
        menuChangeSeq: Long = 0L,
        eventTags: Set<String> = emptySet(),
        companionSleeping: Boolean = false
    ) = PlanTickInput(
        worldId = worldId,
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
        companionInventoryCounts = emptyMap(),
        containerAccessAllowed = true,
        remainingBreakBudget = remBreak,
        remainingPlaceBudget = remPlace,
        activeJobId = jobId,
        companionSleeping = companionSleeping,
        lastEventTags = eventTags,
        recentStepOutputs = recentOutputs,
        ownerSameDimension = ownerSameDimension,
        inventoryChangeSeq = inventoryChangeSeq,
        menuChangeSeq = menuChangeSeq
    )

    @Test
    fun `chain 1 edge work coordinates tool scaffold bridge clamp overlap hazard facing lock and single budget charge`() {
        // 1. Tool selection + scaffold borrow restore safety
        val tools = listOf(
            HarvestLoopPlanner.ToolCandidate(
                HarvestLoopPlanner.SlotKind.MAIN_INVENTORY, 12, -1, "minecraft:iron_pickaxe", 6.0, 200, 250, true, false, true
            ),
            HarvestLoopPlanner.ToolCandidate(
                HarvestLoopPlanner.SlotKind.MAIN_HAND, 36, 0, "minecraft:wooden_pickaxe", 2.0, 50, 59, true, false, true
            )
        )
        val chosen = HarvestLoopPlanner.selectBestTool(tools, null, true, null)
        assertEquals(HarvestLoopPlanner.ToolAction.SELF_SWAP, chosen.action())
        assertEquals("minecraft:iron_pickaxe", chosen.candidate()?.itemId())
        assertTrue(ActionExecutor.canRestoreBorrowedScaffold(true, true, true, "minecraft:cobblestone", "minecraft:cobblestone", "minecraft:iron_pickaxe", "minecraft:iron_pickaxe", 12))
        assertFalse(ActionExecutor.canRestoreBorrowedScaffold(true, true, false, "minecraft:cobblestone", "minecraft:cobblestone", "minecraft:iron_pickaxe", "minecraft:iron_pickaxe", 12))
        assertFalse(ActionExecutor.canRestoreBorrowedScaffold(true, false, true, "minecraft:cobblestone", "minecraft:cobblestone", "minecraft:iron_pickaxe", "minecraft:iron_pickaxe", 12))

        // 2. Bridge edge tangential clamp & unverified jump rejection
        val clamped = AutonomousInputState.clampHazardousHorizontalMotion(0.2, 0.2, false, true, false)
        assertEquals(0.2, clamped[0], 1e-6)
        assertEquals(0.0, clamped[1], 1e-6)
        assertFalse(AutonomousInputState.shouldAllowVerifiedJump(true, true, true, false))
        assertTrue(AutonomousInputState.shouldAllowVerifiedJump(true, true, true, true))
        assertTrue(AutonomousInputState.shouldApplyEdgeBrake(true, false, false, false, true, false, true, false, true))

        // 3. Support removal check
        val soleBlock = BlockPos(0, 63, 0)
        fun sameBlock(a: BlockPos, b: BlockPos) = a.x == b.x && a.y == b.y && a.z == b.z
        assertFalse(
            WorldInteractions.isBoxSupportedWithoutTarget(-0.3, 0.3, -0.3, 0.3, 64.0, soleBlock) { p -> sameBlock(p, soleBlock) }
        )
        val neighborBlock = BlockPos(1, 63, 0)
        assertTrue(
            WorldInteractions.isBoxSupportedWithoutTarget(-0.3, 1.2, -0.3, 0.3, 64.0, soleBlock) { p ->
                sameBlock(p, soleBlock) || sameBlock(p, neighborBlock)
            }
        )

        // 4. Hostile knockback + fire overlap preserves threat and prioritizes fire hazard first
        val rescue = SelfRescueController()
        val hostilePos = BlockPosDto(5, 64, 0)
        rescue.recordCompanionHurt(10L, hostilePos, true)
        rescue.recordCompanionHurt(11L, null, false, "inFire")
        assertEquals(hostilePos, rescue.lastThreatPos)
        val fireAndHostile = SelfRescueController.HazardSnapshot(
            false, true, 12f, 20f, 16, true, false,
            false, 300, 300, false, true, true,
            true, true, false, false
        )
        assertEquals(SelfRescueController.RescueKind.RETREAT_HAZARD, SelfRescueController.evaluate(fireAndHostile, rescue.policy).kind())
        val afterFire = SelfRescueController.HazardSnapshot(
            false, true, 12f, 20f, 16, true, false,
            false, 300, 300, false, false, false,
            true, true, false, false
        )
        assertEquals(SelfRescueController.RescueKind.RETREAT_HOSTILE, SelfRescueController.evaluate(afterFire, rescue.policy).kind())
        val noRetreat = SelfRescueController.noRetreatResult(SelfRescueController.RescueKind.RETREAT_HAZARD, "boxed in")
        assertFalse(noRetreat.active())
        assertTrue(noRetreat.detail().contains("no safe non-breaking retreat"))

        // 5. Facing lock keeps strike frame against chained step B, refreshes base angles when called first
        val arb = FacingArbitrator()
        arb.lockForTick(5, 90f, -15f, FacingOwner.AIM)
        val blockedMove = arb.step(5, 90f, -15f, 0f, 0f, FacingOwner.MOVEMENT, 0.35f, 22f, 22f)
        val blockedAim = arb.step(5, 90f, -15f, 0f, 0f, FacingOwner.AIM, 0.35f, 22f, 22f)
        assertFalse(blockedMove.applied())
        assertFalse(blockedAim.applied())
        val rescueOverride = arb.step(5, 90f, -15f, 180f, 0f, FacingOwner.SELF_RESCUE, 0.35f, 22f, 22f)
        assertTrue(rescueOverride.applied())
        assertTrue(rescueOverride.yaw() > 90f) // started from refreshed baseYaw=90, not stale 0

        // 6. Target gone clean skip syncs remaining break budget without double charge or refunding real traversal write
        val skipBreak = simpleStep("b1", "break_block", pos = BlockPosDto(1, 64, 0), onFail = "skip")
        val nextSay = simpleStep("s2", "say", text = "done")
        val init = PlanState.createInitial(
            "job-1", "req-1", "world-1", "edge",
            PlanBudgetDto(10, 50, 4, 2, 2),
            listOf(skipBreak, nextSay)
        )
        val started = PlanEngine.tick(init, baseInput(tick = 10L, remBreak = 2))
        assertTrue(started.decision is PlanDecision.IssueAction)
        // Simulate 1 real traversal write consumed on Java side before SKIPPABLE_TARGET_MISS
        val skipped = PlanEngine.tickChained(
            started.state,
            baseInput(tick = 10L, status = StepExecutionStatus.SKIPPABLE_TARGET_MISS, detail = "target gone", remBreak = 1)
        )
        assertEquals(1, skipped.state.ticksElapsed)
        assertEquals(1, skipped.state.breakBudgetUsed)
        assertTrue("b1" in skipped.state.activeSkippedSteps)
        assertTrue(skipped.decision is PlanDecision.IssueAction)
        assertEquals("s2", (skipped.decision as PlanDecision.IssueAction).step.id())

        // 7. Same-tick chain stops after any SUCCEEDED mutating write even without markWorldWrite
        val nonWorldWrites = listOf(
            "attack_entity", "use_entity", "dismount", "equip_item",
            "select_hotbar", "transfer_item", "craft", "drop_item", "deliver_to_owner"
        )
        for (writeType in nonWorldWrites) {
            assertTrue(
                ActionControl.shouldStopSameTickChain(writeType, StepExecutionStatus.SUCCEEDED, false),
                "Expected $writeType SUCCEEDED to stop same-tick chaining into another write"
            )
            assertFalse(
                ActionControl.shouldStopSameTickChain(writeType, StepExecutionStatus.IN_PROGRESS, false),
                "Expected $writeType IN_PROGRESS not to flag world write deferral"
            )
        }
        assertFalse(ActionControl.shouldStopSameTickChain("break_block", StepExecutionStatus.SKIPPABLE_TARGET_MISS, false))
        assertFalse(ActionControl.shouldStopSameTickChain("say", StepExecutionStatus.SUCCEEDED, false))
        assertTrue(ActionControl.shouldStopSameTickChain("move_to", StepExecutionStatus.SUCCEEDED, true))
    }

    @Test
    fun `chain 2 preemption guards atomic writes and modifyPlan rejects prefix id collisions`(@TempDir tempDir: Path) {
        assertTrue(ActionExecutor.isAtomicMenuOrCraftStepType("craft"))
        assertTrue(ActionExecutor.isAtomicMenuOrCraftStepType("transfer_item"))
        assertTrue(ActionExecutor.isAtomicMenuOrCraftStepType("menu_click"))
        assertFalse(ActionExecutor.isAtomicMenuOrCraftStepType("smelt"))

        // Atomic write blocks rescue from mutating hands/menu while stopped still wins
        var stopCalled = false
        var rescueCalled = false
        var controlCalled = false
        val inFlightOwner = ServerRuntime.arbitrateTickIntent(
            false,
            true,
            true,
            { false },
            { true },
            { stopCalled = true },
            { rescueCalled = true; true },
            { controlCalled = true }
        )
        assertEquals(ServerRuntime.TickIntentOwner.PLAN, inFlightOwner)
        assertFalse(rescueCalled)
        assertTrue(controlCalled)
        assertFalse(stopCalled)

        // Control modifyPlan keeps revision monotonic, rejects duplicate prefix IDs, and tracks capturedAtTick/receiptVersion
        val ownerRegistry = OwnerRegistry(HomePaths(tempDir))
        val accessPolicy = AccessPolicy()
        val journal = OperationJournal()
        val executor = ActionExecutor(accessPolicy, journal)
        val cursor = EventCursor(2)
        val control = ActionControl(ownerRegistry, accessPolicy, journal, executor) { type, fields ->
            cursor.publish(type, 10L, fields)
        }
        val tracker = ServerRuntime.ReceiptVersionTracker()
        control.setReceiptVersionSupplier(tracker::versionFor)

        val steps = listOf(
            simpleStep("s1", "say", text = "first"),
            simpleStep("s2", "wait", ticks = 20)
        )
        val submitted = control.submitPlan("world-1", "req-m1", "modify", PlanBudgetDto.defaults(), steps, true)
        assertTrue(submitted.ok())
        val jobId = submitted.jobId()

        val dupModify = control.modifyPlan(jobId, submitted.planRev(), listOf(simpleStep("s1", "say", text = "dup")))
        // s1 is unstarted at index 0 so splitPoint=0 (prefix empty) -> valid; advance s1 via PlanEngine.modifyTail to verify prefix collision
        assertTrue(dupModify.ok())

        val stAfterS1 = PlanState.createInitial(
            "j-prefix", "r-prefix", "world-1", "prefix",
            PlanBudgetDto.defaults(),
            listOf(simpleStep("p1", "say", text = "done"), simpleStep("p2", "wait", ticks = 20))
        ).copy(stepIndex = 1, completedSteps = 1, stepStarted = false)
        val rejected = PlanEngine.modifyTail(stAfterS1, stAfterS1.planRev, listOf(simpleStep("p1", "say", text = "collide")))
        assertFalse(rejected.ok)
        assertEquals("INVALID_PARAMS", rejected.errorCode)

        val snap = control.queryJob(jobId, null)
        assertNotNull(snap)
        assertEquals(dupModify.planRev(), snap!!.planRev())
        assertEquals(0L, snap.capturedAtTick())
        assertTrue(snap.receiptVersion() >= 0L)
    }

    @Test
    fun `chain 3 loop skip-then-succeed delivery isolation dual-client delta late pickup and stop lock`(@TempDir tempDir: Path) {
        // 1. Loop iter 1 skip -> iter 2 succeed resolves from_step_ref to round 2 output
        val loopStep = simpleStep(
            id = "lp",
            type = "loop",
            maxIterations = 2,
            bodySteps = listOf(
                simpleStep("m", "break_block", pos = BlockPosDto(1, 64, 0), onFail = "skip"),
                simpleStep("u", "use_block", fromStepRef = "m.pos")
            )
        )
        val loopState = PlanState.createInitial(
            "j-loop", "r-loop", "world-1", "loop",
            PlanBudgetDto(20, 50, 4, 4, 4),
            listOf(loopStep)
        )
        val iter1Dispatch = PlanEngine.tickChained(loopState, baseInput(tick = 1L))
        assertTrue(iter1Dispatch.decision is PlanDecision.IssueAction)
        assertEquals("m", (iter1Dispatch.decision as PlanDecision.IssueAction).step.id())

        // Iter 1 skips m -> u fails/skips cleanly or we check activeSkippedSteps cleared on iter 2 succeed
        val iter1Skipped = PlanEngine.tick(
            iter1Dispatch.state,
            baseInput(tick = 2L, status = StepExecutionStatus.SKIPPABLE_TARGET_MISS, detail = "missing")
        )
        assertTrue("m" in iter1Skipped.state.activeSkippedSteps)
        val iter1RefBlocked = PlanEngine.tickChained(iter1Skipped.state, baseInput(tick = 2L))
        assertTrue(iter1RefBlocked.decision is PlanDecision.Pause)

        // Now verify round 1 skip -> round 2 succeed via PlanState carrying activeSkippedSteps={"m"} and round 2 output
        val round2Ready = iter1Skipped.state.copy(
            status = JobStatus.RUNNING,
            pauseReason = null,
            stepIndex = 1,
            stepStarted = true,
            activeSkippedSteps = setOf("m"),
            skippedSteps = setOf("m")
        )
        val afterRound2Success = PlanEngine.tick(
            round2Ready.copy(
                steps = listOf(simpleStep("m", "break_block", pos = BlockPosDto(2, 64, 0), onFail = "skip"), simpleStep("u", "use_block", fromStepRef = "m.pos")),
                stepIndex = 0
            ),
            baseInput(
                tick = 3L,
                status = StepExecutionStatus.SUCCEEDED,
                recentOutputs = mapOf("m" to mapOf("pos" to "2,64,0", "tick" to "3"))
            )
        )
        assertFalse("m" in afterRound2Success.state.activeSkippedSteps)
        val resolveRound2 = PlanEngine.tickChained(
            afterRound2Success.state,
            baseInput(tick = 3L, recentOutputs = mapOf("m" to mapOf("pos" to "2,64,0", "tick" to "3")))
        )
        assertTrue(resolveRound2.decision is PlanDecision.IssueAction)
        assertEquals(BlockPosDto(2, 64, 0), (resolveRound2.decision as PlanDecision.IssueAction).step.targetPos())

        // 2. Dual-client incremental observe reconstruction with dropped middle response
        val store = ObservationStore()
        val scopeId = ObservationStore.DeltaScopeIdentity(
            "inst-1", "world-1", "minecraft:overworld", "menu", "", "owner-1", "comp-1", store.currentVersion(), "gen=1|cid=1|mid=10"
        )
        fun menu(tick: Long, c0: Int, c1: Int): Map<String, Any?> = linkedMapOf(
            "ok" to true, "observed_at_tick" to tick, "snapshot_version" to store.currentVersion(),
            "menu" to linkedMapOf("slots" to listOf(
                linkedMapOf("index" to 0, "count" to c0),
                linkedMapOf("index" to 1, "count" to c1)
            ))
        )
        val s1 = store.encodeIncrementalResponse(scopeId, 1L, null, true, menu(1L, 0, 0))
        val s2 = store.encodeIncrementalResponse(scopeId, 2L, s1["snapshot_id"] as String, true, menu(2L, 1, 0))
        val heldB = ObservationStore.applyIncrementalResponse(s1, s2)
        val f3 = menu(3L, 1, 1)
        val respA = store.encodeIncrementalResponse(scopeId, 3L, s1["snapshot_id"] as String, true, f3)
        val respB = store.encodeIncrementalResponse(scopeId, 3L, s2["snapshot_id"] as String, true, f3)
        assertEquals(f3, ObservationStore.applyIncrementalResponse(s1, respA))
        assertEquals(f3, ObservationStore.applyIncrementalResponse(heldB, respB))
        assertThrows(IllegalArgumentException::class.java) {
            ObservationStore.applyIncrementalResponse(s1, respB)
        }

        // 3. Batched delivery isolation + late pickup updates original job without waking unrelated job
        val ownerUuid = UUID.randomUUID()
        val homePaths = HomePaths(tempDir)
        val ownerRegistry = OwnerRegistry(homePaths)
        val accessPolicy = AccessPolicy()
        val journal = OperationJournal()
        val executor = ActionExecutor(accessPolicy, journal)
        val cursor = EventCursor(2)
        val control = ActionControl(ownerRegistry, accessPolicy, journal, executor) { type, fields ->
            cursor.publish(type, 20L, fields)
        }
        val tracker = ServerRuntime.ReceiptVersionTracker()
        control.setReceiptVersionSupplier(tracker::versionFor)

        val jobASubmit = control.submitPlan("world-1", "req-A", "deliver A", PlanBudgetDto.defaults(), listOf(simpleStep("dA", "say", text = "hi")), true)
        val jobBSubmit = control.submitPlan("world-1", "req-B", "deliver B", PlanBudgetDto.defaults(), listOf(simpleStep("dB", "say", text = "yo")), true)
        val jobA = jobASubmit.jobId()
        val jobB = jobBSubmit.jobId()

        val e1 = UUID.randomUUID()
        val e2 = UUID.randomUUID()
        val opBatch1 = journal.beginDeliveryOp(jobA, "dA", "minecraft:iron_ingot", 2, 2, e1, 10L)
        val opBatch2 = journal.beginDeliveryOp(jobA, "dA", "minecraft:iron_ingot", 3, 3, e2, 11L)
        assertTrue(journal.isDeliveryEntityTracked(e1))
        assertTrue(journal.isDeliveryEntityTracked(e2))

        journal.onOwnerPickedUpDelivery(e1, "minecraft:iron_ingot", 5, 12L) // capped at 2
        assertEquals(2, journal.getConfirmedDeliveredForOps(jobA, listOf(opBatch1)))
        assertEquals(0, journal.getConfirmedDeliveredForOps(jobA, listOf(opBatch2)))
        assertFalse(journal.isDeliveryEntityTracked(e1))
        assertTrue(journal.isDeliveryEntityTracked(e2))

        val afterBatch1 = cursor.currentCursor()
        val waitB = CompletableFuture.supplyAsync { cursor.pollForJob(afterBatch1, 2.0, jobB) }
        Thread.sleep(25)
        journal.onOwnerPickedUpDelivery(e2, "minecraft:iron_ingot", 3, 20L)
        assertThrows(TimeoutException::class.java) { waitB.get(80, TimeUnit.MILLISECONDS) }

        val snapA = control.queryJobOffThread(jobA, null)!!
        assertEquals(5, snapA.receipt().deliveredCount())
        val summaryA = ServerRuntime.buildPlanQuerySummary(snapA, tracker.versionFor(jobA, snapA.receipt()))
        assertEquals(snapA.capturedAtTick(), summaryA["captured_at_tick"])
        assertEquals(snapA.planRev(), summaryA["plan_rev"])
        assertEquals(snapA.receiptVersion(), summaryA["receipt_version"])

        // 4. Decision-required self_rescue is never coalesced with routine self_rescue
        val afterDelivery = cursor.currentCursor()
        cursor.publish("self_rescue", 21L, mapOf("job_id" to jobB, "kind" to "retreat_hazard"))
        cursor.publish("self_rescue", 22L, mapOf("job_id" to jobB, "kind" to "in_flight_write_danger", "requires_decision" to true))
        val evRes = cursor.poll(afterDelivery, 0.0, "attention", true)
        assertEquals(2, evRes.events().size)
        assertEquals(true, evRes.events().last()["requires_decision"])

        // 4b. wait(owner_nearby) stays waiting when owner is in another dimension
        val waitOwner = PlanState.createInitial(
            "j-wait", "r-wait", "world-1", "wait",
            PlanBudgetDto.defaults(),
            listOf(
                simpleStep("w1", "wait", wakeOn = "owner_nearby", maxWaitTicks = 20),
                simpleStep("after_w1", "say", text = "woken")
            )
        )
        val waitStart = PlanEngine.tick(waitOwner, baseInput(tick = 1L, ownerSameDimension = false))
        assertTrue(waitStart.decision is PlanDecision.WaitTick)
        assertEquals(JobStatus.WAITING, waitStart.state.status)
        val waitSameDim = PlanEngine.tick(waitStart.state, baseInput(tick = 2L, ownerSameDimension = true))
        assertTrue(waitSameDim.decision is PlanDecision.WaitTick)
        assertEquals("wait_woken", (waitSameDim.decision as PlanDecision.WaitTick).reason)

        // 5. Owner stop + restart stays stop-locked until bound owner unlocks in game
        val stopOut = control.triggerStop("owner_stop", 25L, null)
        assertTrue(stopOut.stopped())
        val todos = control.exportStoppedTodos()
        assertTrue(ServerRuntime.shouldKeepStoppedOnStartup(true))

        val restarted = ActionControl(ownerRegistry, accessPolicy, OperationJournal(), ActionExecutor(accessPolicy, OperationJournal())) { _, _ -> }
        restarted.restorePersistedState(true, stopOut.stopGeneration(), "owner_stop", todos)
        assertTrue(restarted.isStopped())
        val deniedSubmit = restarted.submitPlan("world-1", "req-after", "after", PlanBudgetDto.defaults(), listOf(simpleStep("x", "say", text = "no")), true)
        assertFalse(deniedSubmit.ok())
        assertEquals("STOP_LOCKED", deniedSubmit.errorCode())
        val deniedMcpResume = restarted.triggerResume(true, "mcp")
        assertFalse(deniedMcpResume.ok())
        assertEquals("UNAUTHORIZED", deniedMcpResume.errorCode())
        assertNull(restarted.unlockByBoundOwnerInGame(ownerUuid, "not_bound", 26L).let { if (it.ok()) it else null })
        assertTrue(restarted.isStopped())
    }
}
