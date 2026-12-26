package io.github.zhangshaozaici.geminiovo.planning

import io.github.zhangshaozaici.geminiovo.model.BlockPosDto
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.DecisionTraceView
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.JobReceiptView
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.JobStatus
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PauseReason
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanBudgetDto
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanStepDto

/**
 * Result of the Java execution layer attempting or continuing the currently active step.
 */
enum class StepExecutionStatus {
    IDLE,
    IN_PROGRESS,
    SUCCEEDED,
    PROTECTION_DENIED,
    PATH_BLOCKED,
    INSUFFICIENT_STOCK,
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
 * Immutable cross-language snapshot supplied by Java to the Kotlin PlanEngine each tick.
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
    val preemptionPending: Boolean = false,
    val freeInventorySlots: Int = 36,
    val mainHandDurabilityRatio: Float = 1f,
    val health: Float = companionHealth,
    val foodLevel: Int = companionFood,
    val ownerSameDimension: Boolean = true,
    val inventoryChangeSeq: Long = -1L,
    val menuChangeSeq: Long = -1L,
    val objectiveAdvice: Objective.Advice? = null,
    val mainInventoryCounts: Map<String, Int>? = null
)

/**
 * Sealed decision hierarchy returned by the Kotlin PlanEngine back to Java ActionControl.
 */
sealed interface PlanDecision {
    val ruleName: String

    data class IssueAction(
        val stepIndex: Int,
        val step: PlanStepDto,
        override val ruleName: String
    ) : PlanDecision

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
    val breakBudgetUsed: Int = 0,
    val placeBudgetUsed: Int = 0,
    val stepOutputs: Map<String, Map<String, String>> = emptyMap(),
    val consecutiveNoProgressLoops: Int = 0,
    val skippedSteps: Set<String> = emptySet(),
    val deliveryTarget: Int = 0,
    val deliveryRemaining: Int = 0,
    val lastCountedTick: Long = Long.MIN_VALUE,
    val activeSkippedSteps: Set<String> = skippedSteps,
    val objective: Objective? = null
) {
    fun withObjective(value: Objective?): PlanState = copy(objective = value)

    /** Keep the original target at task scope. Individual operations retain their own deficits. */
    fun taskReceipt(receipt: JobReceiptView): JobReceiptView {
        val remaining = deliveryGapOr(receipt)
        if (remaining == receipt.deficitCount()) return receipt
        return JobReceiptView(receipt.effects(), receipt.evidenceSource(), receipt.takenCount(),
            receipt.putCount(), receipt.droppedCount(), receipt.deliveredCount(),
            receipt.pendingUnknownCount(), remaining, receipt.operations(), receipt.supply())
    }

    fun deliveryGapOr(receipt: JobReceiptView): Int =
        if (deliveryTarget > 0) (deliveryTarget - receipt.deliveredCount()).coerceAtLeast(0) else receipt.deficitCount()

    fun toDecisionTrace(): DecisionTraceView =
        DecisionTraceView("kotlin", kotlinDecisionCount, lastRule, recentDecisions)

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
            recentDecisions = nextRecent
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
) {
    /** A completed sequence is provisional until the requested final cells have been checked. */
    fun reviewBlockGoals(problem: String?): PlanTickOutput {
        if (problem == null || decision !is PlanDecision.Complete) return this
        val rule = "block_goal_mismatch"
        return PlanTickOutput(state.recordDecision(newStatus = JobStatus.FAILED, newDetail = problem, rule = rule),
            PlanDecision.Fail(problem, rule))
    }
}

data class PlanModifyResult(
    val ok: Boolean,
    val errorCode: String?,
    val state: PlanState,
    val preservedCompletedSteps: Int
)
