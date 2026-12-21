package io.github.zhangshaozaici.geminiovo.planning

import io.github.zhangshaozaici.geminiovo.model.BlockPosDto
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.DecisionTraceView
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.EffectsState
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.EvidenceSource
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.OperationReceiptView
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.JobReceiptView
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.JobStatus
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PauseReason
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanBudgetDto
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanStepDto

/**
 * Result of the Java execution layer attempting or continuing the currently active step.
 * Pure value enum crossed from Java -> Kotlin on each server tick.
 */
enum class StepExecutionStatus {
    IDLE,
    IN_PROGRESS,
    SUCCEEDED,
    WAITING_SYNC,
    PROTECTION_DENIED,
    PATH_BLOCKED,
    INSUFFICIENT_STOCK,
    UNKNOWN_EFFECTS,
    DELIVERY_UNCONFIRMED,
    AMBIGUOUS_SLOT,
    BUDGET_EXHAUSTED,
    SLEEPING,
    MOUNTED,
    WAITING_FURNACE,
    SKIPPABLE_TARGET_MISS,
    FAILED
}

/**
 * Separated accounting of remaining items to collect versus items confirmed delivered to the owner.
 */
data class DeliveryGap(
    val stillNeededToCollect: Int,
    val ownerConfirmedDelivered: Int,
    val deliveryRemaining: Int
)

/**
 * Immutable cross-language snapshot supplied by Java to the Kotlin PlanEngine each tick.
 * Contains ZERO live Minecraft references (no ServerPlayer, Level, ItemStack, or callbacks).
 */
data class PlanTickInput @JvmOverloads constructor(
    val worldId: String,
    val currentTick: Long,
    val stopped: Boolean,
    val companionAlive: Boolean,
    val companionPresent: Boolean,
    val companionPos: BlockPosDto?,
    val ownerPresent: Boolean,
    val ownerPos: BlockPosDto?,
    val openContainerPos: BlockPosDto?,
    val stepExecStatus: StepExecutionStatus,
    val stepExecDetail: String,
    val latestReceipt: JobReceiptView,
    val companionInventoryCounts: Map<String, Int>,
    val containerAccessAllowed: Boolean,
    val lastStepOpId: String? = null,
    val unreservedInventoryCounts: Map<String, Int> = companionInventoryCounts,
    val companionItemTags: Map<String, Set<String>> = emptyMap(),
    val remainingBreakBudget: Int = 0,
    val remainingPlaceBudget: Int = 0,
    val confirmedDeliveredForJob: Int = 0,
    val activeJobId: String? = null,
    val companionHealth: Float = 20f,
    val companionFood: Int = 20,
    val companionInHazard: Boolean = false,
    val companionSleeping: Boolean = false,
    val companionMounted: Boolean = false,
    val lastEventTags: Set<String> = emptySet(),
    val recentStepOutputs: Map<String, Map<String, String>> = emptyMap(),
    val suspendedReceiptOpId: String? = null,
    val preemptionPending: Boolean = false,
    val freeInventorySlots: Int = 36,
    val mainHandDurabilityRatio: Float = 1f,
    val health: Float = companionHealth,
    val foodLevel: Int = companionFood
)

/**
 * Sealed decision hierarchy returned by the Kotlin PlanEngine back to Java ActionControl.
 * Kotlin never performs side effects directly; Java validates policy & executes on the server thread.
 */
sealed interface PlanDecision {
    val ruleName: String

    data class IssueAction(
        val stepIndex: Int,
        val step: PlanStepDto,
        override val ruleName: String
    ) : PlanDecision

    /** Consume a verified receipt without dispatching the original clicks again. */
    data class ResumeReceipt(val opId: String, override val ruleName: String) : PlanDecision

    data class WaitTick(
        val reason: String,
        override val ruleName: String
    ) : PlanDecision

    data class Pause(
        val reason: PauseReason,
        val detail: String,
        override val ruleName: String
    ) : PlanDecision

    data class Block(
        val reason: PauseReason,
        val detail: String,
        override val ruleName: String
    ) : PlanDecision

    data class Stop(
        val reason: PauseReason,
        val detail: String,
        override val ruleName: String
    ) : PlanDecision

    data class Invalidate(
        val reason: PauseReason,
        val detail: String,
        override val ruleName: String
    ) : PlanDecision

    data class Complete(
        val detail: String,
        override val ruleName: String
    ) : PlanDecision

    data class Fail(
        val detail: String,
        override val ruleName: String
    ) : PlanDecision
}

/**
 * Immutable Kotlin state representing a bounded companion action plan.
 */
data class PlanState @JvmOverloads constructor(
    val jobId: String,
    val requestId: String,
    val worldId: String,
    val goal: String,
    val planRev: Int,
    val budget: PlanBudgetDto,
    val steps: List<PlanStepDto>,
    val stepIndex: Int,
    val completedSteps: Int,
    val executedActionCount: Int,
    val ticksElapsed: Int,
    val stepStarted: Boolean,
    val stepStartTick: Long,
    val loopIterations: Map<String, Int>,
    val status: JobStatus,
    val pauseReason: PauseReason?,
    val detail: String,
    val kotlinDecisionCount: Int,
    val lastRule: String,
    val recentDecisions: List<String>,
    val resumableOnReceiptConfirmation: Boolean = false,
    val awaitingOpId: String? = null,
    val awaitingStepIndex: Int = -1,
    val breakBudgetUsed: Int = 0,
    val placeBudgetUsed: Int = 0,
    val stepOutputs: Map<String, Map<String, String>> = emptyMap(),
    val consecutiveNoProgressLoops: Int = 0,
    val skippedSteps: Set<String> = emptySet()
) {
    fun toDecisionTrace(): DecisionTraceView =
        DecisionTraceView(
            "kotlin",
            kotlinDecisionCount,
            lastRule,
            recentDecisions
        )

    fun withClearedResumablePause(): PlanState =
        copy(
            resumableOnReceiptConfirmation = false,
            awaitingOpId = null,
            awaitingStepIndex = -1
        )

    /** A phase receipt can rejoin its saved executor, but cannot publish a completed step. */
    fun confirmsAwaitedWrite(op: OperationReceiptView, continuationId: String?): Boolean {
        val step = steps.getOrNull(stepIndex) ?: return false
        if (!resumableOnReceiptConfirmation || awaitingStepIndex != stepIndex || awaitingOpId.isNullOrBlank()
            || op.opId != awaitingOpId || op.stepId != step.id || op.effects != EffectsState.CONFIRMED
            || op.evidenceSource != EvidenceSource.SERVER_INBOUND_PACKET || op.pendingUnknownCount != 0
            || op.settledAtTick < op.issuedAtTick) return false
        if (continuationId != null) return op.opId == continuationId
        val expectedKind = when (step.type) {
            "transfer_item" -> step.direction?.trim()?.lowercase() ?: "take"
            "deliver_to_owner" -> "deliver"
            "drop_item" -> "drop"
            "mount_entity" -> "mount"
            "smelt", "harvest_blocks", "equip_item" -> return false
            else -> step.type
        }
        return op.kind == expectedKind
    }

    fun recordDecision(
        newStatus: JobStatus,
        newPauseReason: PauseReason?,
        newDetail: String,
        newStepIndex: Int,
        newCompletedSteps: Int,
        newExecutedActionCount: Int,
        newTicksElapsed: Int,
        newStepStarted: Boolean,
        newStepStartTick: Long,
        newSteps: List<PlanStepDto>,
        newLoopIterations: Map<String, Int>,
        rule: String
    ): PlanState = recordDecision(
        newStatus = newStatus,
        newPauseReason = newPauseReason,
        newDetail = newDetail,
        newStepIndex = newStepIndex,
        newCompletedSteps = newCompletedSteps,
        newExecutedActionCount = newExecutedActionCount,
        newTicksElapsed = newTicksElapsed,
        newStepStarted = newStepStarted,
        newStepStartTick = newStepStartTick,
        newSteps = newSteps,
        newLoopIterations = newLoopIterations,
        newResumableOnReceiptConfirmation = resumableOnReceiptConfirmation,
        newAwaitingOpId = awaitingOpId,
        newAwaitingStepIndex = awaitingStepIndex,
        rule = rule
    )

    fun recordDecision(
        newStatus: JobStatus = status,
        newPauseReason: PauseReason? = pauseReason,
        newDetail: String = detail,
        newStepIndex: Int = stepIndex,
        newCompletedSteps: Int = completedSteps,
        newExecutedActionCount: Int = executedActionCount,
        newTicksElapsed: Int = ticksElapsed,
        newStepStarted: Boolean = stepStarted,
        newStepStartTick: Long = stepStartTick,
        newSteps: List<PlanStepDto> = steps,
        newLoopIterations: Map<String, Int> = loopIterations,
        newResumableOnReceiptConfirmation: Boolean = resumableOnReceiptConfirmation,
        newAwaitingOpId: String? = awaitingOpId,
        newAwaitingStepIndex: Int = awaitingStepIndex,
        rule: String
    ): PlanState {
        val nextRecent = (recentDecisions + rule).takeLast(12)
        return copy(
            steps = newSteps,
            stepIndex = newStepIndex,
            completedSteps = newCompletedSteps,
            executedActionCount = newExecutedActionCount,
            ticksElapsed = newTicksElapsed,
            stepStarted = newStepStarted,
            stepStartTick = newStepStartTick,
            loopIterations = newLoopIterations,
            status = newStatus,
            pauseReason = newPauseReason,
            detail = newDetail,
            kotlinDecisionCount = kotlinDecisionCount + 1,
            lastRule = rule,
            recentDecisions = nextRecent,
            resumableOnReceiptConfirmation = newResumableOnReceiptConfirmation,
            awaitingOpId = newAwaitingOpId,
            awaitingStepIndex = newAwaitingStepIndex
        )
    }

    fun withStepOutputs(newStepOutputs: Map<String, Map<String, String>>): PlanState =
        copy(stepOutputs = newStepOutputs)

    companion object {
        @JvmStatic
        fun createInitial(
            jobId: String,
            requestId: String,
            worldId: String,
            goal: String,
            budget: PlanBudgetDto,
            steps: List<PlanStepDto>
        ): PlanState = PlanState(
            jobId = jobId,
            requestId = requestId,
            worldId = worldId,
            goal = goal,
            planRev = 1,
            budget = budget,
            steps = steps.toList(),
            stepIndex = 0,
            completedSteps = 0,
            executedActionCount = 0,
            ticksElapsed = 0,
            stepStarted = false,
            stepStartTick = -1L,
            loopIterations = emptyMap(),
            status = JobStatus.QUEUED,
            pauseReason = null,
            detail = "queued",
            kotlinDecisionCount = 0,
            lastRule = "init",
            recentDecisions = emptyList()
        )
    }
}

data class PlanTickOutput(
    val state: PlanState,
    val decision: PlanDecision
)

data class PlanModifyResult(
    val ok: Boolean,
    val errorCode: String?,
    val state: PlanState,
    val preservedCompletedSteps: Int
)
