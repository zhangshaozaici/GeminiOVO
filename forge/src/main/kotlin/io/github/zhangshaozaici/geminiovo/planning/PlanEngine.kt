package io.github.zhangshaozaici.geminiovo.planning

import io.github.zhangshaozaici.geminiovo.action.ActionRegistry
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.EffectsState
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.JobStatus
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PauseReason
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanStepDto

/**
 * Pure Kotlin deterministic planning engine for GeminiOVO.
 *
 * Advances finite plan state using immutable Java-supplied facts & synchronous server results.
 * Enforces stop precedence, world interruption invalidation, step/tick/loop/break/place budgets,
 * and generic composable control flow (`branch`, bounded `loop`, `wait`).
 */
object PlanEngine {

    const val MAX_CONSECUTIVE_NO_PROGRESS_LOOPS: Int = 2
    const val DEFAULT_STEP_REF_MAX_AGE_TICKS: Long = 1200L
    const val DEFAULT_OWNER_NEARBY_RANGE: Double = 6.0
    const val MAX_SAME_TICK_CHAIN_STEPS: Int = 4
    private val CHAINABLE_WAIT_REASONS: Set<String> = setOf(
        "advance_next_step",
        "branch_expanded",
        "loop_iter_expanded",
        "loop_exited",
        "wait_woken"
    )
    private const val INTERNAL_META_PREFIX: String = "__"
    private const val LOOP_BASELINE_PREFIX: String = "__loop_baseline:"
    private const val SLEEP_WAIT_PREFIX: String = "__sleep_wait:"
    private const val WAIT_BASELINE_PREFIX: String = "__wait_baseline:"
    const val LOCAL_WATCH_PREFIX: String = "__local_watch:"

    private fun isLocalWatchWakeSpec(wakeSpec: String): Boolean = ActionRegistry.isLocalWatchWakeSpec(wakeSpec)

    @JvmStatic
    fun isChainableWait(decision: PlanDecision): Boolean =
        decision is PlanDecision.WaitTick && decision.reason in CHAINABLE_WAIT_REASONS

    /**
     * Advances chainable zero-gap transitions (`branch`, `loop`, `advance_next_step`, etc.)
     * within the same tick up to [maxChainSteps] expansions without sleeping dead ticks.
     */
    @JvmStatic
    @JvmOverloads
    fun tickChained(
        initialState: PlanState,
        initialInput: PlanTickInput,
        maxChainSteps: Int = MAX_SAME_TICK_CHAIN_STEPS
    ): PlanTickOutput {
        val cap = maxChainSteps.coerceAtLeast(1)
        var curState = initialState
        var curInput = initialInput
        var out = tick(curState, curInput)
        var i = 1
        while (i < cap && isChainableWait(out.decision)) {
            curState = out.state
            curInput = curInput.copy(
                stepExecStatus = StepExecutionStatus.IDLE,
                stepExecDetail = "",
                lastStepOpId = null
            )
            out = tick(curState, curInput)
            i++
        }
        return out
    }

    @JvmStatic
    fun isAllowedStepType(type: String?): Boolean = ActionRegistry.isKnown(type)

    /**
     * Resolves the hard tick cap for a `wait` step from `ticks` and `maxWaitTicks`.
     * When both are positive, the tighter bound wins.
     */
    @JvmStatic
    fun resolveWaitHardCapTicks(step: PlanStepDto): Int {
        val ticksPos = step.ticks?.takeIf { it > 0 }
        val maxWaitPos = step.maxWaitTicks?.takeIf { it > 0 }
        return when {
            ticksPos != null && maxWaitPos != null -> minOf(ticksPos, maxWaitPos)
            maxWaitPos != null -> maxWaitPos
            else -> (step.ticks ?: 1).coerceAtLeast(1)
        }
    }

    /**
     * Resolves shortage policy for transfer steps: explicit `allowPartial` takes precedence;
     * otherwise `"require_full"` disallows partial delivery and null/`"deliver_available"` allows it.
     */
    @JvmStatic
    fun shouldAllowPartial(step: PlanStepDto): Boolean {
        step.allowPartial?.let { return it }
        return step.shortagePolicy?.trim()?.lowercase() != "require_full"
    }

    @JvmStatic
    fun validateSteps(steps: List<PlanStepDto>): String? {
        if (steps.isEmpty()) {
            return "Plan must contain at least one step"
        }
        return validateStepList(steps, 0)
    }

    private fun validateStepList(steps: List<PlanStepDto>, depth: Int): String? {
        if (depth > ActionRegistry.MAX_NESTING_DEPTH) {
            return "Plan nesting depth exceeds maximum of ${ActionRegistry.MAX_NESTING_DEPTH}"
        }
        for (step in steps) {
            ActionRegistry.validate(step)?.let { return it }
            if (step.type == "branch") {
                validateStepList(step.thenSteps, depth + 1)?.let { return it }
                validateStepList(step.elseSteps, depth + 1)?.let { return it }
            }
            if (step.type == "loop") {
                validateStepList(step.bodySteps, depth + 1)?.let { return it }
            }
        }
        return null
    }

    /**
     * Modifies unstarted tail steps with optimistic concurrency check on expectedRev.
     * Never alters already-completed steps or reactivates a stopped job.
     */
    @JvmStatic
    fun modifyTail(
        state: PlanState,
        expectedRev: Int,
        newTailSteps: List<PlanStepDto>
    ): PlanModifyResult {
        if (state.planRev != expectedRev) {
            return PlanModifyResult(
                ok = false,
                errorCode = "REV_CONFLICT",
                state = state,
                preservedCompletedSteps = state.completedSteps
            )
        }
        if (state.status.isTerminal() || state.status == JobStatus.BLOCKED) {
            return PlanModifyResult(
                ok = false,
                errorCode = "INVALID_PARAMS",
                state = state,
                preservedCompletedSteps = state.completedSteps
            )
        }
        val validationError = validateSteps(newTailSteps)
        if (validationError != null) {
            return PlanModifyResult(
                ok = false,
                errorCode = "INVALID_PARAMS",
                state = state,
                preservedCompletedSteps = state.completedSteps
            )
        }
        val splitPoint = if (state.stepStarted) {
            (state.stepIndex + 1).coerceAtMost(state.steps.size)
        } else {
            state.stepIndex.coerceAtMost(state.steps.size)
        }
        val preservedPrefix = state.steps.take(splitPoint)
        val prefixIds = HashSet<String>()
        collectStepIds(preservedPrefix, prefixIds)
        val (dupId, _) = validateUniqueIds(newTailSteps, prefixIds)
        if (dupId != null) {
            return PlanModifyResult(
                ok = false,
                errorCode = "INVALID_PARAMS",
                state = state,
                preservedCompletedSteps = state.completedSteps
            )
        }
        val mergedSteps = preservedPrefix + newTailSteps
        val updated = state.copy(
            planRev = state.planRev + 1,
            steps = mergedSteps
        ).recordDecision(rule = "plan_modify_tail_rev_${state.planRev + 1}")
        return PlanModifyResult(
            ok = true,
            errorCode = null,
            state = updated,
            preservedCompletedSteps = state.completedSteps
        )
    }

    /**
     * Core tick transition function executed on the game thread via Java -> Kotlin value handoff.
     */
    @JvmStatic
    fun tick(previous: PlanState, input: PlanTickInput): PlanTickOutput {
        val remaining = (previous.deliveryTarget - input.confirmedDeliveredForJob).coerceAtLeast(0)
        val state = if (remaining == previous.deliveryRemaining) previous else previous.copy(deliveryRemaining = remaining)
        // 0. Terminal, blocked, or paused states do not advance
        if (state.status.isTerminal() || state.status == JobStatus.BLOCKED || state.status == JobStatus.PAUSED) {
            return PlanTickOutput(
                state,
                PlanDecision.WaitTick("already_terminal", "terminal_noop")
            )
        }

        // 1. World session mismatch or companion death invalidates plan immediately
        if (input.worldId != state.worldId) {
            val next = state.recordDecision(
                newStatus = JobStatus.INVALIDATED,
                newPauseReason = PauseReason.WORLD_INTERRUPTED,
                newDetail = "World session changed",
                rule = "invalidate_world_change"
            )
            return PlanTickOutput(
                next,
                PlanDecision.Invalidate(PauseReason.WORLD_INTERRUPTED, next.detail, "invalidate_world_change")
            )
        }
        if (!input.companionPresent || !input.companionAlive) {
            val next = state.recordDecision(
                newStatus = JobStatus.INVALIDATED,
                newPauseReason = PauseReason.WORLD_INTERRUPTED,
                newDetail = if (!input.companionAlive) "Companion died" else "Companion left world",
                rule = "invalidate_companion_unavailable"
            )
            return PlanTickOutput(
                next,
                PlanDecision.Invalidate(PauseReason.WORLD_INTERRUPTED, next.detail, "invalidate_companion_unavailable")
            )
        }

        // 2. Owner cancellation takes priority over dispatch
        if (input.stopped) {
            val next = state.recordDecision(
                newStatus = JobStatus.STOPPED,
                newPauseReason = PauseReason.OWNER_STOPPED,
                newDetail = "Stopped by owner authority",
                rule = "stop_precedence"
            )
            return PlanTickOutput(
                next,
                PlanDecision.Stop(PauseReason.OWNER_STOPPED, next.detail, "stop_precedence")
            )
        }

        val isNewTick = state.lastCountedTick != input.currentTick
        val nextTicks = if (isNewTick) state.ticksElapsed + 1 else state.ticksElapsed
        val countedState = if (isNewTick) state.copy(lastCountedTick = input.currentTick) else state

        // 3. Enforce tick budget
        if (countedState.budget.maxTicks > 0 && nextTicks > countedState.budget.maxTicks) {
            val next = countedState.recordDecision(
                newStatus = JobStatus.PAUSED,
                newPauseReason = PauseReason.BUDGET_EXHAUSTED,
                newDetail = "Tick budget exhausted (${countedState.budget.maxTicks})",
                newTicksElapsed = nextTicks,
                rule = "budget_ticks_exhausted"
            )
            return PlanTickOutput(
                next,
                PlanDecision.Pause(PauseReason.BUDGET_EXHAUSTED, next.detail, "budget_ticks_exhausted")
            )
        }

        // 4. All steps finished
        if (countedState.stepIndex >= countedState.steps.size) {
            if (countedState.objective != null) return advanceObjective(countedState, input, nextTicks)
            return finalizeCompletion(countedState, nextTicks)
        }

        val currentStep = countedState.steps[countedState.stepIndex]

        // 5. If step has already been dispatched, evaluate execution feedback from Java
        if (countedState.stepStarted) {
            return evaluateInFlightStep(countedState, currentStep, nextTicks, input)
        }

        // 6. Check pre-start budgets/guards and dispatch control flow or action step
        return prepareAndDispatchAction(countedState, currentStep, nextTicks, input)
    }

    private fun advanceObjective(state: PlanState, input: PlanTickInput, ticks: Int): PlanTickOutput {
        val advice = input.objectiveAdvice
        if (advice?.satisfied == true && !input.latestReceipt.hasUnresolvedEffects())
            return finalizeCompletion(state, ticks)
        val reason = when {
            advice == null || input.latestReceipt.hasUnresolvedEffects() -> PauseReason.UNKNOWN_EFFECTS
            state.executedActionCount >= state.budget.maxSteps -> PauseReason.BUDGET_EXHAUSTED
            else -> advice.blocker
        }
        if (reason != null) {
            val detail = when (reason) {
                PauseReason.UNKNOWN_EFFECTS -> "Objective facts or previous effects unconfirmed"
                PauseReason.BUDGET_EXHAUSTED -> advice?.takeIf { it.blocker == reason }?.detail
                    ?: "Objective action budget exhausted"
                else -> advice?.detail.orEmpty()
            }
            val paused = state.recordDecision(newStatus = JobStatus.PAUSED, newPauseReason = reason,
                newDetail = detail, newTicksElapsed = ticks, rule = "objective_blocked")
            return PlanTickOutput(paused, PlanDecision.Pause(reason, detail, "objective_blocked"))
        }
        val step = advice?.step ?: return PlanTickOutput(
            state.copy(status = JobStatus.WAITING, ticksElapsed = ticks, detail = advice?.detail.orEmpty()),
            PlanDecision.WaitTick("objective_pending", "objective_pending"))
        val next = state.recordDecision(newSteps = state.steps + step, newDetail = advice.detail,
            rule = "objective_choose_${step.type}")
        return prepareAndDispatchAction(next, step, ticks, input)
    }

    private fun prepareAndDispatchAction(
        state: PlanState,
        step: PlanStepDto,
        nextTicks: Int,
        input: PlanTickInput
    ): PlanTickOutput {
        // Exiting an exhausted loop neither probes the condition nor spends another action.
        if (step.type == "loop" && (state.loopIterations[step.id] ?: 0) >= loopLimit(state, step)) {
            return expandLoop(state, step, nextTicks, input)
        }
        // Enforce step execution budget before starting next step
        if (state.budget.maxSteps > 0 && state.executedActionCount >= state.budget.maxSteps) {
            val next = state.recordDecision(
                newStatus = JobStatus.PAUSED,
                newPauseReason = PauseReason.BUDGET_EXHAUSTED,
                newDetail = "Step budget exhausted (${state.budget.maxSteps})",
                newTicksElapsed = nextTicks,
                rule = "budget_steps_exhausted"
            )
            return PlanTickOutput(
                next,
                PlanDecision.Pause(PauseReason.BUDGET_EXHAUSTED, next.detail, "budget_steps_exhausted")
            )
        }

        if (state.objective == null) {
            PlanDemand.check(state, input)?.let { pause ->
                val next = state.recordDecision(newStatus = JobStatus.PAUSED, newPauseReason = pause.reason,
                    newDetail = pause.detail, newTicksElapsed = nextTicks, rule = pause.ruleName)
                return PlanTickOutput(next, pause)
            }
        }
        // Pure control-flow expansion in Kotlin (`branch`, `loop`, `wait`) or action dispatch
        return when (step.type) {
            "branch" -> expandBranch(state, step, nextTicks, input)
            "loop" -> expandLoop(state, step, nextTicks, input)
            "wait" -> startWaitStep(state, step, nextTicks, input)
            else -> dispatchActionStep(state, step, nextTicks, input)
        }
    }

    private fun evaluateInFlightStep(
        state: PlanState,
        step: PlanStepDto,
        nextTicks: Int,
        input: PlanTickInput
    ): PlanTickOutput {
        // Pure wait step supports wake_on event/condition wake-up and remains hard-capped by ticks/maxWaitTicks.
        if (step.type == "wait") {
            val hardCap = resolveWaitHardCapTicks(step)
            val waited = input.currentTick - state.stepStartTick
            val wakeSpec = step.wakeOn?.trim()?.takeIf { it.isNotEmpty() }
            if (wakeSpec != null) {
                val baselineKey = WAIT_BASELINE_PREFIX + step.id
                val cleanedOutputs = if (baselineKey in state.stepOutputs) state.stepOutputs - baselineKey else state.stepOutputs
                if (isLocalWatchWakeSpec(wakeSpec)) {
                    val watchData = input.recentStepOutputs[LOCAL_WATCH_PREFIX + step.id]
                    val watchStatus = watchData?.get("status")?.lowercase()
                    if (watchData == null || watchStatus == "fatal_unknown") {
                        val rule = "wait_unknown_wake_${step.id}"
                        val detail = watchData?.get("detail")?.takeIf { it.isNotBlank() }
                            ?: "Local watch '$wakeSpec' for wait step '${step.id}' lost confirmed scope visibility"
                        val paused = state.recordDecision(
                            newStatus = JobStatus.PAUSED,
                            newPauseReason = PauseReason.UNKNOWN_EFFECTS,
                            newDetail = detail,
                            newTicksElapsed = nextTicks,
                            newStepStarted = false,
                            newStepStartTick = -1L,
                            rule = rule
                        ).copy(stepOutputs = cleanedOutputs)
                        return PlanTickOutput(paused, PlanDecision.Pause(PauseReason.UNKNOWN_EFFECTS, paused.detail, rule))
                    }
                    if (watchStatus == "matched") {
                        val nextIndex = state.stepIndex + 1
                        val rule = "wait_wake_${step.id}"
                        val advanced = state.recordDecision(
                            newStatus = JobStatus.RUNNING,
                            newStepIndex = nextIndex,
                            newCompletedSteps = state.completedSteps + 1,
                            newTicksElapsed = nextTicks,
                            newStepStarted = false,
                            newStepStartTick = -1L,
                            newDetail = "Wait step '${step.id}' woke on '$wakeSpec' after $waited ticks",
                            rule = rule
                        ).copy(stepOutputs = cleanedOutputs)
                        return if (nextIndex >= advanced.steps.size) {
                            finalizeCompletion(advanced, nextTicks)
                        } else {
                            PlanTickOutput(advanced, PlanDecision.WaitTick("wait_woken", rule))
                        }
                    }
                    val updatedBaseline = LinkedHashMap<String, String>(state.stepOutputs[baselineKey].orEmpty())
                    updatedBaseline["last_status"] = watchStatus ?: "unknown"
                    watchData["scope"]?.let { updatedBaseline["scope"] = it }
                    watchData["detail"]?.let { updatedBaseline["detail"] = it }
                    watchData["unloaded_chunks"]?.let { updatedBaseline["unloaded_chunks"] = it }
                    watchData["protected_count"]?.let { updatedBaseline["protected_count"] = it }
                    watchData["truncated"]?.let { updatedBaseline["truncated"] = it }
                    val updatedOutputs = state.stepOutputs + (baselineKey to updatedBaseline.toMap())
                    if (waited >= hardCap) {
                        val isUnknown = updatedBaseline["last_status"] == "unknown"
                        val pauseReason = if (isUnknown) PauseReason.UNKNOWN_EFFECTS else PauseReason.BUDGET_EXHAUSTED
                        val rule = if (isUnknown) "wait_unknown_timeout_${step.id}" else "wait_timeout_${step.id}"
                        val detail = if (isUnknown) {
                            "Wait step '${step.id}' for '$wakeSpec' ended unknown after $waited ticks (cap=$hardCap): ${updatedBaseline["detail"].orEmpty()}"
                        } else {
                            "Wait step '${step.id}' timed out waiting for '$wakeSpec' after $waited ticks (cap=$hardCap)"
                        }
                        val paused = state.recordDecision(
                            newStatus = JobStatus.PAUSED,
                            newPauseReason = pauseReason,
                            newDetail = detail,
                            newTicksElapsed = nextTicks,
                            newStepStarted = false,
                            newStepStartTick = -1L,
                            rule = rule
                        ).copy(stepOutputs = cleanedOutputs)
                        return PlanTickOutput(paused, PlanDecision.Pause(pauseReason, paused.detail, rule))
                    }
                    val waiting = state.copy(
                        ticksElapsed = nextTicks,
                        status = JobStatus.WAITING,
                        stepOutputs = updatedOutputs
                    )
                    return PlanTickOutput(waiting, PlanDecision.WaitTick("waiting_event", "wait_hold"))
                }
                val seqHit = evaluateWakeBaseline(wakeSpec, state.stepOutputs[baselineKey], input)
                val tagHit = evaluateWakeOn(wakeSpec, step, input)
                val wakeHit = if (tagHit == null) null else (tagHit || seqHit)
                if (wakeHit == null) {
                    val rule = "wait_unknown_wake_${step.id}"
                    val paused = state.recordDecision(
                        newStatus = JobStatus.PAUSED,
                        newPauseReason = PauseReason.UNKNOWN_EFFECTS,
                        newDetail = "Wake condition '$wakeSpec' for wait step '${step.id}' cannot be determined from confirmed facts",
                        newTicksElapsed = nextTicks,
                        newStepStarted = false,
                        newStepStartTick = -1L,
                        rule = rule
                    ).copy(stepOutputs = cleanedOutputs)
                    return PlanTickOutput(paused, PlanDecision.Pause(PauseReason.UNKNOWN_EFFECTS, paused.detail, rule))
                }
                if (wakeHit) {
                    val nextIndex = state.stepIndex + 1
                    val rule = "wait_wake_${step.id}"
                    val advanced = state.recordDecision(
                        newStatus = JobStatus.RUNNING,
                        newStepIndex = nextIndex,
                        newCompletedSteps = state.completedSteps + 1,
                        newTicksElapsed = nextTicks,
                        newStepStarted = false,
                        newStepStartTick = -1L,
                        newDetail = "Wait step '${step.id}' woke on '$wakeSpec' after $waited ticks",
                        rule = rule
                    ).copy(stepOutputs = cleanedOutputs)
                    return if (nextIndex >= advanced.steps.size) {
                        finalizeCompletion(advanced, nextTicks)
                    } else {
                        PlanTickOutput(advanced, PlanDecision.WaitTick("wait_woken", rule))
                    }
                }
                if (waited >= hardCap) {
                    val rule = "wait_timeout_${step.id}"
                    val paused = state.recordDecision(
                        newStatus = JobStatus.PAUSED,
                        newPauseReason = PauseReason.BUDGET_EXHAUSTED,
                        newDetail = "Wait step '${step.id}' timed out waiting for '$wakeSpec' after $waited ticks (cap=$hardCap)",
                        newTicksElapsed = nextTicks,
                        newStepStarted = false,
                        newStepStartTick = -1L,
                        rule = rule
                    ).copy(stepOutputs = cleanedOutputs)
                    return PlanTickOutput(paused, PlanDecision.Pause(PauseReason.BUDGET_EXHAUSTED, paused.detail, rule))
                }
                val waiting = state.copy(
                    ticksElapsed = nextTicks,
                    status = JobStatus.WAITING
                )
                return PlanTickOutput(waiting, PlanDecision.WaitTick("waiting_event", "wait_hold"))
            }

            if (waited >= hardCap) {
                val nextIndex = state.stepIndex + 1
                val advanced = state.recordDecision(
                    newStatus = JobStatus.RUNNING,
                    newStepIndex = nextIndex,
                    newCompletedSteps = state.completedSteps + 1,
                    newTicksElapsed = nextTicks,
                    newStepStarted = false,
                    newStepStartTick = -1L,
                    newDetail = "Wait step '${step.id}' completed",
                    rule = "wait_complete_${step.id}"
                )
                return if (nextIndex >= advanced.steps.size) {
                    finalizeCompletion(advanced, nextTicks)
                } else {
                    PlanTickOutput(advanced, PlanDecision.WaitTick("advance_next_step", "wait_complete_${step.id}"))
                }
            }
            val waiting = state.copy(
                ticksElapsed = nextTicks,
                status = JobStatus.WAITING
            )
            return PlanTickOutput(waiting, PlanDecision.WaitTick("waiting_ticks", "wait_hold"))
        }

        // Action step feedback from synchronous Java server execution
        return when (input.stepExecStatus) {
            StepExecutionStatus.IN_PROGRESS -> {
                val running = state.copy(
                    ticksElapsed = nextTicks,
                    status = JobStatus.RUNNING
                )
                PlanTickOutput(running, PlanDecision.WaitTick("step_in_progress", "continue_${step.type}"))
            }

            StepExecutionStatus.PROTECTION_DENIED -> {
                val rule = "block_protection_${step.id}"
                val next = state.recordDecision(
                    newStatus = JobStatus.BLOCKED,
                    newPauseReason = PauseReason.PROTECTION_DENIED,
                    newDetail = input.stepExecDetail.ifBlank { "Access denied by protection policy" },
                    newTicksElapsed = nextTicks,
                    newStepStarted = false,
                    rule = rule
                )
                PlanTickOutput(next, PlanDecision.Block(PauseReason.PROTECTION_DENIED, next.detail, rule))
            }

            StepExecutionStatus.PATH_BLOCKED -> {
                val rule = "block_path_${step.id}"
                val next = state.recordDecision(
                    newStatus = JobStatus.BLOCKED,
                    newPauseReason = PauseReason.PATH_BLOCKED,
                    newDetail = input.stepExecDetail.ifBlank { "No safe path to target within budget" },
                    newTicksElapsed = nextTicks,
                    newStepStarted = false,
                    rule = rule
                )
                PlanTickOutput(next, PlanDecision.Block(PauseReason.PATH_BLOCKED, next.detail, rule))
            }

            StepExecutionStatus.DELIVERY_UNCONFIRMED -> {
                val rule = "pause_delivery_unconfirmed_${step.id}"
                val next = state.recordDecision(
                    newStatus = JobStatus.PAUSED,
                    newPauseReason = PauseReason.DELIVERY_UNCONFIRMED,
                    newDetail = input.stepExecDetail.ifBlank { "Owner receipt of delivered items not fully confirmed" },
                    newTicksElapsed = nextTicks,
                    newStepStarted = false,
                    rule = rule
                )
                PlanTickOutput(next, PlanDecision.Pause(PauseReason.DELIVERY_UNCONFIRMED, next.detail, rule))
            }

            StepExecutionStatus.INSUFFICIENT_STOCK -> {
                val rule = "pause_insufficient_stock_${step.id}"
                val next = state.recordDecision(
                    newStatus = JobStatus.PAUSED,
                    newPauseReason = PauseReason.INSUFFICIENT_STOCK,
                    newDetail = input.stepExecDetail.ifBlank { "Container stock insufficient for requested transfer" },
                    newTicksElapsed = nextTicks,
                    newStepStarted = false,
                    rule = rule
                )
                PlanTickOutput(next, PlanDecision.Pause(PauseReason.INSUFFICIENT_STOCK, next.detail, rule))
            }

            StepExecutionStatus.AMBIGUOUS_SLOT -> {
                val rule = "pause_ambiguous_slot_${step.id}"
                val next = state.recordDecision(
                    newStatus = JobStatus.PAUSED,
                    newPauseReason = PauseReason.AMBIGUOUS_SLOT,
                    newDetail = input.stepExecDetail.ifBlank { "Ambiguous container slot requires explicit confirmation" },
                    newTicksElapsed = nextTicks,
                    newStepStarted = false,
                    rule = rule
                )
                PlanTickOutput(next, PlanDecision.Pause(PauseReason.AMBIGUOUS_SLOT, next.detail, rule))
            }

            StepExecutionStatus.BUDGET_EXHAUSTED -> {
                val rule = "pause_budget_exhausted_${step.id}"
                val next = state.recordDecision(
                    newStatus = JobStatus.PAUSED,
                    newPauseReason = PauseReason.BUDGET_EXHAUSTED,
                    newDetail = input.stepExecDetail.ifBlank { "Budget exhausted for step '${step.id}'" },
                    newTicksElapsed = nextTicks,
                    newStepStarted = false,
                    rule = rule
                )
                PlanTickOutput(next, PlanDecision.Pause(PauseReason.BUDGET_EXHAUSTED, next.detail, rule))
            }

            StepExecutionStatus.SLEEPING, StepExecutionStatus.MOUNTED, StepExecutionStatus.WAITING_FURNACE -> {
                val maxWait = step.maxWaitTicks
                if ((input.stepExecStatus == StepExecutionStatus.SLEEPING || input.stepExecStatus == StepExecutionStatus.WAITING_FURNACE)
                    && maxWait != null && maxWait > 0
                    && (input.currentTick - state.stepStartTick) >= maxWait
                ) {
                    val rule = "${step.type}_timeout_${step.id}"
                    val paused = state.recordDecision(
                        newStatus = JobStatus.PAUSED,
                        newPauseReason = PauseReason.BUDGET_EXHAUSTED,
                        newDetail = "Step '${step.id}' timed out in ${input.stepExecStatus.name.lowercase()} after $maxWait ticks",
                        newTicksElapsed = nextTicks,
                        newStepStarted = false,
                        newStepStartTick = -1L,
                        rule = rule
                    )
                    return PlanTickOutput(paused, PlanDecision.Pause(PauseReason.BUDGET_EXHAUSTED, paused.detail, rule))
                }
                val waiting = state.copy(
                    ticksElapsed = nextTicks,
                    status = JobStatus.WAITING
                )
                PlanTickOutput(waiting, PlanDecision.WaitTick("step_waiting_${input.stepExecStatus.name.lowercase()}", "continue_${step.type}"))
            }

            StepExecutionStatus.FAILED -> failInFlightStep(state, step, nextTicks, input)

            StepExecutionStatus.SKIPPABLE_TARGET_MISS -> {
                val canSkip = step.onFail == "skip"
                    && !input.stopped
                    && !input.companionInHazard
                    && ActionRegistry.isSkippableOnFail(step.type)
                if (!canSkip) {
                    return failInFlightStep(state, step, nextTicks, input)
                }
                val spec = ActionRegistry.get(step.type)
                val syncedBreakUsed = if (input.activeJobId != null && input.remainingBreakBudget <= state.budget.breakBudget) {
                    (state.budget.breakBudget - input.remainingBreakBudget).coerceAtLeast(0)
                } else if (spec?.requiresBreakBudget() == true) {
                    (state.breakBudgetUsed - 1).coerceAtLeast(0)
                } else {
                    state.breakBudgetUsed
                }
                val syncedPlaceUsed = if (input.activeJobId != null && input.remainingPlaceBudget <= state.budget.placeBudget) {
                    (state.budget.placeBudget - input.remainingPlaceBudget).coerceAtLeast(0)
                } else if (spec?.requiresPlaceBudget() == true) {
                    (state.placeBudgetUsed - 1).coerceAtLeast(0)
                } else {
                    state.placeBudgetUsed
                }
                val nextIndex = state.stepIndex + 1
                val rule = "step_skipped_${step.id}"
                val detail = if (input.stepExecDetail.isBlank()) {
                    "Skipped step '${step.id}' (on_fail=skip)"
                } else {
                    "Skipped step '${step.id}' (on_fail=skip): ${input.stepExecDetail}"
                }
                val advanced = state.recordDecision(
                    newStatus = JobStatus.RUNNING,
                    newStepIndex = nextIndex,
                    newTicksElapsed = nextTicks,
                    newStepStarted = false,
                    newStepStartTick = -1L,
                    newDetail = detail,
                    rule = rule
                ).copy(
                    skippedSteps = state.skippedSteps + step.id,
                    activeSkippedSteps = state.activeSkippedSteps + step.id,
                    stepOutputs = state.stepOutputs - step.id,
                    breakBudgetUsed = syncedBreakUsed,
                    placeBudgetUsed = syncedPlaceUsed
                )
                if (nextIndex >= advanced.steps.size) {
                    finalizeCompletion(advanced, nextTicks)
                } else {
                    PlanTickOutput(advanced, PlanDecision.WaitTick("advance_next_step", rule))
                }
            }

            StepExecutionStatus.SUCCEEDED -> {
                val nextIndex = state.stepIndex + 1
                val rule = "step_succeeded_${step.id}"
                val updatedOutputs = mergeConfirmedStepOutput(state.stepOutputs, step.id, input)
                val syncedBreakUsed = if (input.activeJobId != null && input.remainingBreakBudget <= state.budget.breakBudget) {
                    (state.budget.breakBudget - input.remainingBreakBudget).coerceAtLeast(0)
                } else {
                    state.breakBudgetUsed
                }
                val syncedPlaceUsed = if (input.activeJobId != null && input.remainingPlaceBudget <= state.budget.placeBudget) {
                    (state.budget.placeBudget - input.remainingPlaceBudget).coerceAtLeast(0)
                } else {
                    state.placeBudgetUsed
                }
                val advanced = state.recordDecision(
                    newStatus = JobStatus.RUNNING,
                    newStepIndex = nextIndex,
                    newCompletedSteps = state.completedSteps + 1,
                    newTicksElapsed = nextTicks,
                    newStepStarted = false,
                    newStepStartTick = -1L,
                    newDetail = "Completed step '${step.id}'",
                    rule = rule
                ).copy(
                    activeSkippedSteps = state.activeSkippedSteps - step.id,
                    stepOutputs = updatedOutputs,
                    breakBudgetUsed = syncedBreakUsed,
                    placeBudgetUsed = syncedPlaceUsed
                )
                if (nextIndex >= advanced.steps.size && advanced.objective == null) {
                    finalizeCompletion(advanced, nextTicks)
                } else {
                    PlanTickOutput(advanced, PlanDecision.WaitTick("advance_next_step", rule))
                }
            }

            StepExecutionStatus.IDLE -> {
                val running = state.copy(ticksElapsed = nextTicks)
                PlanTickOutput(running, PlanDecision.WaitTick("awaiting_exec", "idle_hold"))
            }
        }
    }

    private fun failInFlightStep(
        state: PlanState,
        step: PlanStepDto,
        nextTicks: Int,
        input: PlanTickInput
    ): PlanTickOutput {
        if ((step.type == "craft" || step.type == "smelt")
            && input.stepExecDetail.contains("recipe_unavailable", ignoreCase = true)
        ) {
            val rule = "pause_recipe_unavailable_${step.id}"
            val next = state.recordDecision(
                newStatus = JobStatus.PAUSED,
                newPauseReason = PauseReason.RECIPE_UNAVAILABLE,
                newDetail = input.stepExecDetail.ifBlank { "Recipe unavailable for '${step.id}'" },
                newTicksElapsed = nextTicks,
                newStepStarted = false,
                rule = rule
            )
            return PlanTickOutput(next, PlanDecision.Pause(PauseReason.RECIPE_UNAVAILABLE, next.detail, rule))
        }
        val rule = "fail_step_${step.id}"
        val next = state.recordDecision(
            newStatus = JobStatus.FAILED,
            newPauseReason = null,
            newDetail = input.stepExecDetail.ifBlank { "Step '${step.id}' failed" },
            newTicksElapsed = nextTicks,
            newStepStarted = false,
            rule = rule
        )
        return PlanTickOutput(next, PlanDecision.Fail(next.detail, rule))
    }

    private fun startWaitStep(
        state: PlanState,
        step: PlanStepDto,
        nextTicks: Int,
        input: PlanTickInput
    ): PlanTickOutput {
        val hardCap = resolveWaitHardCapTicks(step)
        val rule = "start_wait_${step.id}"
        val wakeSpec = step.wakeOn?.trim()?.takeIf { it.isNotEmpty() }
        var startOutputs = state.stepOutputs
        if (wakeSpec != null) {
            if (isLocalWatchWakeSpec(wakeSpec)) {
                val watchData = input.recentStepOutputs[LOCAL_WATCH_PREFIX + step.id]
                val watchStatus = watchData?.get("status")?.lowercase()
                if (watchData == null || watchStatus == "fatal_unknown") {
                    val unknownRule = "wait_unknown_wake_${step.id}"
                    val detail = watchData?.get("detail")?.takeIf { it.isNotBlank() }
                        ?: "Wake condition '$wakeSpec' for wait step '${step.id}' cannot be determined without local watch facts"
                    val paused = state.recordDecision(
                        newStatus = JobStatus.PAUSED,
                        newPauseReason = PauseReason.UNKNOWN_EFFECTS,
                        newDetail = detail,
                        newTicksElapsed = nextTicks,
                        newStepStarted = false,
                        newStepStartTick = -1L,
                        rule = unknownRule
                    )
                    return PlanTickOutput(paused, PlanDecision.Pause(PauseReason.UNKNOWN_EFFECTS, paused.detail, unknownRule))
                }
                val isPresentWatch = !wakeSpec.equals("block_changed", ignoreCase = true)
                if (isPresentWatch && watchStatus == "matched") {
                    return completeWaitImmediately(state, step, wakeSpec, nextTicks)
                }
                val baseline = LinkedHashMap<String, String>()
                baseline["last_status"] = if (!isPresentWatch && watchStatus == "matched") "not_matched" else (watchStatus ?: "unknown")
                baseline["baseline_tick"] = input.currentTick.toString()
                watchData["scope"]?.let { baseline["scope"] = it }
                watchData["detail"]?.let { baseline["detail"] = it }
                watchData["unloaded_chunks"]?.let { baseline["unloaded_chunks"] = it }
                watchData["protected_count"]?.let { baseline["protected_count"] = it }
                watchData["truncated"]?.let { baseline["truncated"] = it }
                startOutputs = state.stepOutputs + (WAIT_BASELINE_PREFIX + step.id to baseline.toMap())
            } else if (isChangeAfterStartWakeSpec(wakeSpec)) {
                if (wakeSpec.startsWith("inventory_changed:", ignoreCase = true) &&
                    wakeSpec.substringAfter(":").trim().isEmpty()
                ) {
                    val unknownRule = "wait_unknown_wake_${step.id}"
                    val paused = state.recordDecision(
                        newStatus = JobStatus.PAUSED,
                        newPauseReason = PauseReason.UNKNOWN_EFFECTS,
                        newDetail = "Wake condition '$wakeSpec' for wait step '${step.id}' cannot be determined from confirmed facts",
                        newTicksElapsed = nextTicks,
                        newStepStarted = false,
                        newStepStartTick = -1L,
                        rule = unknownRule
                    )
                    return PlanTickOutput(paused, PlanDecision.Pause(PauseReason.UNKNOWN_EFFECTS, paused.detail, unknownRule))
                }
                // Without seq counters, honor a matching event tag already present on the start tick.
                if (input.inventoryChangeSeq < 0L && input.menuChangeSeq < 0L && evaluateWakeOn(wakeSpec, step, input) == true) {
                    return completeWaitImmediately(state, step, wakeSpec, nextTicks)
                }
                startOutputs = state.stepOutputs + (WAIT_BASELINE_PREFIX + step.id to buildWaitBaseline(wakeSpec, input))
            } else {
                val wakeHit = evaluateWakeOn(wakeSpec, step, input)
                if (wakeHit == null) {
                    val unknownRule = "wait_unknown_wake_${step.id}"
                    val paused = state.recordDecision(
                        newStatus = JobStatus.PAUSED,
                        newPauseReason = PauseReason.UNKNOWN_EFFECTS,
                        newDetail = "Wake condition '$wakeSpec' for wait step '${step.id}' cannot be determined from confirmed facts",
                        newTicksElapsed = nextTicks,
                        newStepStarted = false,
                        newStepStartTick = -1L,
                        rule = unknownRule
                    )
                    return PlanTickOutput(paused, PlanDecision.Pause(PauseReason.UNKNOWN_EFFECTS, paused.detail, unknownRule))
                }
                if (wakeHit) {
                    return completeWaitImmediately(state, step, wakeSpec, nextTicks)
                }
            }
        }
        val detail = if (wakeSpec != null) {
            "Waiting for '$wakeSpec' (cap=$hardCap ticks)"
        } else {
            "Waiting $hardCap ticks"
        }
        val next = state.recordDecision(
            newStatus = JobStatus.WAITING,
            newExecutedActionCount = state.executedActionCount + 1,
            newTicksElapsed = nextTicks,
            newStepStarted = true,
            newStepStartTick = input.currentTick,
            newDetail = detail,
            rule = rule
        ).copy(stepOutputs = startOutputs)
        return PlanTickOutput(next, PlanDecision.WaitTick("wait_started", rule))
    }

    private fun completeWaitImmediately(
        state: PlanState,
        step: PlanStepDto,
        wakeSpec: String,
        nextTicks: Int
    ): PlanTickOutput {
        val nextIndex = state.stepIndex + 1
        val wakeRule = "wait_wake_${step.id}"
        val baselineKey = WAIT_BASELINE_PREFIX + step.id
        val advanced = state.recordDecision(
            newStatus = JobStatus.RUNNING,
            newStepIndex = nextIndex,
            newCompletedSteps = state.completedSteps + 1,
            newExecutedActionCount = state.executedActionCount + 1,
            newTicksElapsed = nextTicks,
            newStepStarted = false,
            newStepStartTick = -1L,
            newDetail = "Wait step '${step.id}' woke immediately on '$wakeSpec'",
            rule = wakeRule
        ).copy(stepOutputs = if (baselineKey in state.stepOutputs) state.stepOutputs - baselineKey else state.stepOutputs)
        return if (nextIndex >= advanced.steps.size) {
            finalizeCompletion(advanced, nextTicks)
        } else {
            PlanTickOutput(advanced, PlanDecision.WaitTick("wait_woken", wakeRule))
        }
    }

    private fun dispatchActionStep(
        state: PlanState,
        step: PlanStepDto,
        nextTicks: Int,
        input: PlanTickInput
    ): PlanTickOutput {
        // Resolve fromStepRef against confirmed outputs with scope and freshness verification
        val resolvedStep = if (!step.fromStepRef.isNullOrBlank()) {
            val res = resolveFromStepRef(state, step, input)
            if (res.step == null) {
                val rule = res.errorRule ?: "from_step_ref_missing_${step.id}"
                val detail = res.errorDetail ?: "Unresolved from_step_ref '${step.fromStepRef}'"
                val next = state.recordDecision(
                    newStatus = JobStatus.PAUSED,
                    newPauseReason = PauseReason.UNKNOWN_EFFECTS,
                    newDetail = detail,
                    newTicksElapsed = nextTicks,
                    rule = rule
                )
                return PlanTickOutput(next, PlanDecision.Pause(PauseReason.UNKNOWN_EFFECTS, next.detail, rule))
            }
            val validationError = ActionRegistry.validate(res.step)
            if (validationError != null) {
                val rule = "from_step_ref_invalid_${step.id}"
                val next = state.recordDecision(
                    newStatus = JobStatus.PAUSED,
                    newPauseReason = PauseReason.UNKNOWN_EFFECTS,
                    newDetail = validationError,
                    newTicksElapsed = nextTicks,
                    rule = rule
                )
                return PlanTickOutput(next, PlanDecision.Pause(PauseReason.UNKNOWN_EFFECTS, next.detail, rule))
            }
            res.step
        } else {
            step
        }

        // Hold non-speech/sleep actions while companion is sleeping without marking stepStarted.
        val sleepWaitKey = SLEEP_WAIT_PREFIX + resolvedStep.id
        if (input.companionSleeping && resolvedStep.type !in setOf("say", "sleep")) {
            val maxWait = resolvedStep.maxWaitTicks?.takeIf { it > 0 }
            var sleepOutputs = state.stepOutputs
            if (maxWait != null) {
                val startTick = state.stepOutputs[sleepWaitKey]?.get("start_tick")?.toLongOrNull() ?: input.currentTick
                if (input.currentTick - startTick >= maxWait) {
                    val rule = "sleep_wait_timeout_${resolvedStep.id}"
                    val paused = state.recordDecision(
                        newStatus = JobStatus.PAUSED,
                        newPauseReason = PauseReason.BUDGET_EXHAUSTED,
                        newDetail = "Step '${resolvedStep.id}' timed out waiting to wake after $maxWait ticks",
                        newTicksElapsed = nextTicks,
                        newStepStarted = false,
                        rule = rule
                    ).copy(stepOutputs = state.stepOutputs - sleepWaitKey)
                    return PlanTickOutput(paused, PlanDecision.Pause(PauseReason.BUDGET_EXHAUSTED, paused.detail, rule))
                }
                if (sleepWaitKey !in state.stepOutputs) {
                    sleepOutputs = state.stepOutputs + (sleepWaitKey to mapOf("start_tick" to input.currentTick.toString()))
                }
            }
            return PlanTickOutput(
                state.copy(
                    ticksElapsed = nextTicks,
                    lastCountedTick = input.currentTick,
                    status = JobStatus.WAITING,
                    detail = "Waiting for companion to wake before '${resolvedStep.type}'",
                    stepOutputs = sleepOutputs
                ),
                PlanDecision.WaitTick("waiting_awake", "sleep_wait_${resolvedStep.id}")
            )
        }
        val activeState = if (sleepWaitKey in state.stepOutputs) {
            state.copy(stepOutputs = state.stepOutputs - sleepWaitKey)
        } else {
            state
        }

        // Pre-dispatch policy check for container steps
        if ((resolvedStep.type == "open_container" || resolvedStep.type == "transfer_item" || resolvedStep.type == "smelt")
            && !input.containerAccessAllowed
        ) {
            val rule = "deny_pre_dispatch_${resolvedStep.id}"
            val next = activeState.recordDecision(
                newStatus = JobStatus.BLOCKED,
                newPauseReason = PauseReason.PROTECTION_DENIED,
                newDetail = "Container access denied before issuing '${resolvedStep.id}'",
                newTicksElapsed = nextTicks,
                rule = rule
            )
            return PlanTickOutput(next, PlanDecision.Block(PauseReason.PROTECTION_DENIED, next.detail, rule))
        }

        val spec = ActionRegistry.get(resolvedStep.type)
        var nextBreakUsed = state.breakBudgetUsed
        var nextPlaceUsed = state.placeBudgetUsed
        // A goal may already hold even with zero budget. Only the executor sees the live cell,
        // and it checks the remaining budget before moving or issuing a write.
        if (spec?.requiresBreakBudget() == true && !resolvedStep.ensureBlock()) {
            val planRemaining = state.budget.breakBudget - state.breakBudgetUsed
            // Only cap by input.remainingBreakBudget when ActionControl binds an activeJobId.
            val remaining = if (input.activeJobId != null) minOf(planRemaining, input.remainingBreakBudget) else planRemaining
            if (remaining <= 0) {
                val rule = "budget_break_exhausted"
                val next = activeState.recordDecision(
                    newStatus = JobStatus.PAUSED,
                    newPauseReason = PauseReason.BUDGET_EXHAUSTED,
                    newDetail = "Break budget exhausted (remaining=$remaining, used=${activeState.breakBudgetUsed}/${activeState.budget.breakBudget})",
                    newTicksElapsed = nextTicks,
                    rule = rule
                )
                return PlanTickOutput(next, PlanDecision.Pause(PauseReason.BUDGET_EXHAUSTED, next.detail, rule))
            }
            nextBreakUsed += 1
        }
        if (spec?.requiresPlaceBudget() == true && !resolvedStep.ensureBlock()) {
            val planRemaining = activeState.budget.placeBudget - activeState.placeBudgetUsed
            // Only cap by input.remainingPlaceBudget when ActionControl binds an activeJobId.
            val remaining = if (input.activeJobId != null) minOf(planRemaining, input.remainingPlaceBudget) else planRemaining
            if (remaining <= 0) {
                val rule = "budget_place_exhausted"
                val next = activeState.recordDecision(
                    newStatus = JobStatus.PAUSED,
                    newPauseReason = PauseReason.BUDGET_EXHAUSTED,
                    newDetail = "Place budget exhausted (remaining=$remaining, used=${activeState.placeBudgetUsed}/${activeState.budget.placeBudget})",
                    newTicksElapsed = nextTicks,
                    rule = rule
                )
                return PlanTickOutput(next, PlanDecision.Pause(PauseReason.BUDGET_EXHAUSTED, next.detail, rule))
            }
            nextPlaceUsed += 1
        }

        // Resolve outgoing items against the available inventory before dispatch.
        var dispatchedStep = resolvedStep
        var nextSteps = state.steps
        var dispatchDetail = "Dispatching ${resolvedStep.type} (${resolvedStep.id})"
        val isOutgoingInventoryStep = resolvedStep.type == "deliver_to_owner"
            || resolvedStep.type == "drop_item"
            || (resolvedStep.type == "transfer_item" && resolvedStep.direction?.trim()?.equals("put", ignoreCase = true) == true)
        val shouldEnforceStock = input.activeJobId != null
            || input.companionInventoryCounts.isNotEmpty()
            || input.unreservedInventoryCounts.isNotEmpty()
        if (isOutgoingInventoryStep && shouldEnforceStock) {
            val requested = (resolvedStep.count ?: 1).coerceAtLeast(1)
            val allocations = ItemMatcher.resolveConcreteAllocations(
                resolvedStep.itemId,
                resolvedStep.itemTag,
                input.unreservedInventoryCounts,
                input.companionItemTags,
                requested
            )
            val available = allocations.sumOf { it.count }
            val deficit = (requested - available).coerceAtLeast(0)
            val allowPartial = shouldAllowPartial(resolvedStep)
            val itemLabel = resolvedStep.itemId?.takeIf { it.isNotBlank() } ?: resolvedStep.itemTag ?: "unknown"
            if (available <= 0) {
                val rule = "insufficient_stock_${resolvedStep.id}"
                val next = activeState.recordDecision(
                    newStatus = JobStatus.PAUSED,
                    newPauseReason = PauseReason.INSUFFICIENT_STOCK,
                    newDetail = "Insufficient unreserved stock for '$itemLabel' (available=0/$requested, deficit=$requested)",
                    newTicksElapsed = nextTicks,
                    rule = rule
                )
                return PlanTickOutput(next, PlanDecision.Pause(PauseReason.INSUFFICIENT_STOCK, next.detail, rule))
            }
            if (available < requested && !allowPartial) {
                val rule = "insufficient_stock_${resolvedStep.id}"
                val next = activeState.recordDecision(
                    newStatus = JobStatus.PAUSED,
                    newPauseReason = PauseReason.INSUFFICIENT_STOCK,
                    newDetail = "Insufficient unreserved stock for '$itemLabel' (available=$available/$requested, deficit=$deficit)",
                    newTicksElapsed = nextTicks,
                    rule = rule
                )
                return PlanTickOutput(next, PlanDecision.Pause(PauseReason.INSUFFICIENT_STOCK, next.detail, rule))
            }
            if (resolvedStep.type == "deliver_to_owner") {
                // One logical delivery owns all matching stacks. Never count a tag continuation as a new order.
                dispatchedStep = copyStepWithResolvedRefs(resolvedStep, resolvedStep.targetPos, resolvedStep.itemId, available)
                if (deficit > 0) dispatchDetail = "Delivering $available/$requested (remaining=$deficit)"
            } else if (resolvedStep.type == "transfer_item") {
                // The menu rechecks stock and destination capacity together for the whole authorized quantity.
                if (deficit > 0) dispatchDetail = "Transferring up to $available/$requested (remaining=$deficit)"
            } else if (available < requested || (resolvedStep.itemId.isNullOrBlank() && !resolvedStep.itemTag.isNullOrBlank())) {
                val first = allocations[0]
                dispatchedStep = copyStepWithResolvedRefs(
                    resolvedStep, resolvedStep.targetPos, first.itemId, first.count,
                    itemTag = null, fromStepRef = null
                )
                if (allocations.size > 1) {
                    val continuations = allocations.drop(1).mapIndexed { idx, alloc ->
                        copyStepWithResolvedRefs(
                            resolvedStep, resolvedStep.targetPos, alloc.itemId, alloc.count,
                            id = "${resolvedStep.id}#alloc${idx + 1}",
                            itemTag = null, fromStepRef = null
                        )
                    }
                    nextSteps = state.steps.take(state.stepIndex + 1) +
                        continuations +
                        state.steps.drop(state.stepIndex + 1)
                }
                if (deficit > 0) {
                    dispatchDetail = "Dispatching ${resolvedStep.type} (${resolvedStep.id}) partial $available/$requested (deficit=$deficit)"
                }
            }
        }

        val deliveryTarget = if (resolvedStep.type == "deliver_to_owner") {
            (activeState.deliveryTarget.toLong() + (resolvedStep.count ?: 1).coerceAtLeast(1)).coerceAtMost(Int.MAX_VALUE.toLong()).toInt()
        } else activeState.deliveryTarget
        val rule = "dispatch_${dispatchedStep.type}_${dispatchedStep.id}"
        val next = activeState.recordDecision(
            newStatus = JobStatus.RUNNING,
            newExecutedActionCount = activeState.executedActionCount + 1,
            newTicksElapsed = nextTicks,
            newStepStarted = true,
            newStepStartTick = input.currentTick,
            newSteps = nextSteps,
            newDetail = dispatchDetail,
            rule = rule
        ).copy(
            breakBudgetUsed = nextBreakUsed,
            placeBudgetUsed = nextPlaceUsed,
            deliveryTarget = deliveryTarget,
            deliveryRemaining = (deliveryTarget - input.confirmedDeliveredForJob).coerceAtLeast(0)
        )
        return PlanTickOutput(next, PlanDecision.IssueAction(activeState.stepIndex, dispatchedStep, rule))
    }

    internal fun loopLimit(state: PlanState, step: PlanStepDto): Int =
        minOf(step.maxIterations ?: 1, state.budget.maxLoops.takeIf { it > 0 } ?: Int.MAX_VALUE)

    /** Read only the current step's facts, never a skipped arm or an exhausted loop. */
    @JvmStatic
    fun localWatchFor(state: PlanState, step: PlanStepDto): String? {
        if (!state.stepStarted && state.budget.maxSteps > 0 && state.executedActionCount >= state.budget.maxSteps) return null
        if (step.type == "loop" && (state.loopIterations[step.id] ?: 0) >= loopLimit(state, step)) return null
        return ActionRegistry.localWatchType(step)
    }

    private fun controlCondition(step: PlanStepDto, input: PlanTickInput): Boolean? {
        if (ActionRegistry.localWatchType(step) == null) return evaluateCondition(step.condition, input)
        val present = when (input.recentStepOutputs[LOCAL_WATCH_PREFIX + step.id]?.get("status")) {
            "matched" -> true
            "not_matched" -> false
            else -> return null
        }
        return if (step.condition.trim().startsWith("!")) !present else present
    }

    private fun conditionProblem(step: PlanStepDto, input: PlanTickInput): String {
        val detail = input.recentStepOutputs[LOCAL_WATCH_PREFIX + step.id]?.get("detail")
        return "${step.type} condition '${step.condition}' cannot be determined from confirmed facts" +
            (detail?.takeIf { it.isNotBlank() }?.let { " ($it)" } ?: "")
    }

    private fun expandBranch(
        state: PlanState,
        step: PlanStepDto,
        nextTicks: Int,
        input: PlanTickInput
    ): PlanTickOutput {
        val condResult = controlCondition(step, input)
        if (condResult == null) {
            val rule = "branch_unknown_condition_${step.id}"
            val next = state.recordDecision(
                newStatus = JobStatus.PAUSED,
                newPauseReason = PauseReason.UNKNOWN_EFFECTS,
                newDetail = conditionProblem(step, input),
                newTicksElapsed = nextTicks,
                rule = rule
            )
            return PlanTickOutput(next, PlanDecision.Pause(PauseReason.UNKNOWN_EFFECTS, next.detail, rule))
        }
        val chosen = if (condResult) step.thenSteps else step.elseSteps
        val updatedSteps = state.steps.take(state.stepIndex) + chosen + state.steps.drop(state.stepIndex + 1)
        val rule = if (condResult) "branch_then_${step.id}" else "branch_else_${step.id}"
        val next = state.recordDecision(
            newStatus = JobStatus.RUNNING,
            newSteps = updatedSteps,
            newCompletedSteps = state.completedSteps + 1,
            newExecutedActionCount = state.executedActionCount + 1,
            newTicksElapsed = nextTicks,
            newStepStarted = false,
            newDetail = "Branch '${step.id}' selected ${if (condResult) "then" else "else"}",
            rule = rule
        )
        return if (next.stepIndex >= next.steps.size) {
            finalizeCompletion(next, nextTicks)
        } else {
            PlanTickOutput(next, PlanDecision.WaitTick("branch_expanded", rule))
        }
    }

    private fun expandLoop(
        state: PlanState,
        step: PlanStepDto,
        nextTicks: Int,
        input: PlanTickInput
    ): PlanTickOutput {
        if (input.latestReceipt.hasUnresolvedEffects()) {
            val rule = "loop_unconfirmed_${step.id}"
            val paused = state.recordDecision(newStatus = JobStatus.PAUSED, newPauseReason = PauseReason.UNKNOWN_EFFECTS,
                newDetail = "Check unresolved operations before continuing loop '${step.id}'", newTicksElapsed = nextTicks, rule = rule)
            return PlanTickOutput(paused, PlanDecision.Pause(PauseReason.UNKNOWN_EFFECTS, paused.detail, rule))
        }
        val prevCount = state.loopIterations[step.id] ?: 0
        val limit = loopLimit(state, step)

        val shouldContinue = if (prevCount >= limit || step.condition.isNullOrBlank()) {
            prevCount < limit
        } else {
            val evaluated = controlCondition(step, input)
            if (evaluated == null) {
                val rule = "loop_unknown_cond_${step.id}"
                val paused = state.recordDecision(
                    newStatus = JobStatus.PAUSED,
                    newPauseReason = PauseReason.UNKNOWN_EFFECTS,
                    newDetail = conditionProblem(step, input),
                    newTicksElapsed = nextTicks,
                    rule = rule
                )
                return PlanTickOutput(paused, PlanDecision.Pause(PauseReason.UNKNOWN_EFFECTS, paused.detail, rule))
            }
            evaluated
        }

        if (!shouldContinue) {
            val nextIndex = state.stepIndex + 1
            val rule = "loop_exit_${step.id}"
            val cleanedOutputs = state.stepOutputs - (LOOP_BASELINE_PREFIX + step.id)
            val done = state.recordDecision(
                newStatus = JobStatus.RUNNING,
                newStepIndex = nextIndex,
                newCompletedSteps = state.completedSteps + 1,
                newTicksElapsed = nextTicks,
                newStepStarted = false,
                newDetail = "Loop '${step.id}' completed after $prevCount iterations",
                rule = rule
            ).copy(
                stepOutputs = cleanedOutputs
            )
            return if (nextIndex >= done.steps.size) {
                finalizeCompletion(done, nextTicks)
            } else {
                PlanTickOutput(done, PlanDecision.WaitTick("loop_exited", rule))
            }
        }

        val baselineKey = LOOP_BASELINE_PREFIX + step.id
        val currentFp = progressFingerprint(state, input)
        val prevFp = state.stepOutputs[baselineKey]?.get("fp")
        val nextNoProgress = if (prevCount > 0 && prevFp != null) {
            if (currentFp == prevFp) state.consecutiveNoProgressLoops + 1 else 0
        } else {
            state.consecutiveNoProgressLoops
        }
        if (nextNoProgress >= MAX_CONSECUTIVE_NO_PROGRESS_LOOPS) {
            val rule = "loop_no_progress_${step.id}"
            val paused = state.recordDecision(
                newStatus = JobStatus.PAUSED,
                newPauseReason = PauseReason.BUDGET_EXHAUSTED,
                newDetail = "Loop '${step.id}' made no progress for $nextNoProgress consecutive iterations; handing back to agent",
                newTicksElapsed = nextTicks,
                newStepStarted = false,
                rule = rule
            ).copy(
                consecutiveNoProgressLoops = nextNoProgress
            )
            return PlanTickOutput(paused, PlanDecision.Pause(PauseReason.BUDGET_EXHAUSTED, paused.detail, rule))
        }

        val updatedOutputs = state.stepOutputs + (baselineKey to mapOf("fp" to currentFp))
        val updatedLoops = state.loopIterations + (step.id to (prevCount + 1))
        val updatedSteps = state.steps.take(state.stepIndex) +
            step.bodySteps +
            listOf(step) +
            state.steps.drop(state.stepIndex + 1)
        val rule = "loop_iter_${step.id}_${prevCount + 1}"
        val next = state.recordDecision(
            newStatus = JobStatus.RUNNING,
            newSteps = updatedSteps,
            newLoopIterations = updatedLoops,
            newExecutedActionCount = state.executedActionCount + 1,
            newTicksElapsed = nextTicks,
            newStepStarted = false,
            newDetail = "Loop '${step.id}' iteration ${prevCount + 1}/$limit",
            rule = rule
        ).copy(
            stepOutputs = updatedOutputs,
            consecutiveNoProgressLoops = nextNoProgress
        )
        return PlanTickOutput(next, PlanDecision.WaitTick("loop_iter_expanded", rule))
    }

    private fun collectStepIds(steps: List<PlanStepDto>, out: MutableSet<String>) {
        for (step in steps) {
            out.add(step.id)
            if (step.type == "branch") {
                collectStepIds(step.thenSteps, out)
                collectStepIds(step.elseSteps, out)
            } else if (step.type == "loop") {
                collectStepIds(step.bodySteps, out)
            }
        }
    }

    private fun validateUniqueIds(steps: List<PlanStepDto>, initialSeen: Set<String>): Pair<String?, Set<String>> {
        val seen = HashSet(initialSeen)
        for (step in steps) {
            if (!seen.add(step.id)) {
                return step.id to seen
            }
            when (step.type) {
                "branch" -> {
                    val (thenDup, thenSeen) = validateUniqueIds(step.thenSteps, seen)
                    if (thenDup != null) return thenDup to seen
                    val (elseDup, elseSeen) = validateUniqueIds(step.elseSteps, seen)
                    if (elseDup != null) return elseDup to seen
                    seen.addAll(thenSeen)
                    seen.addAll(elseSeen)
                }
                "loop" -> {
                    val (bodyDup, bodySeen) = validateUniqueIds(step.bodySteps, seen)
                    if (bodyDup != null) return bodyDup to seen
                    seen.addAll(bodySeen)
                }
            }
        }
        return null to seen
    }

    private fun isChangeAfterStartWakeSpec(wakeSpec: String): Boolean {
        val trimmed = wakeSpec.trim()
        return trimmed.equals("menu_data_changed", ignoreCase = true) ||
            trimmed.startsWith("inventory_changed:", ignoreCase = true)
    }

    private fun buildWaitBaseline(wakeSpec: String, input: PlanTickInput): Map<String, String> {
        val baseline = LinkedHashMap<String, String>()
        baseline["inv_seq"] = input.inventoryChangeSeq.toString()
        baseline["menu_seq"] = input.menuChangeSeq.toString()
        val trimmed = wakeSpec.trim()
        if (trimmed.startsWith("inventory_changed:", ignoreCase = true)) {
            val spec = trimmed.substringAfter(":").trim()
            if (spec.isNotEmpty() && spec != "*") {
                baseline["inv_spec"] = spec
                baseline["inv_count"] = ItemMatcher.countMatching(
                    spec, input.companionInventoryCounts, input.companionItemTags
                ).toString()
            }
        }
        return baseline
    }

    private fun evaluateWakeBaseline(
        wakeSpec: String,
        baseline: Map<String, String>?,
        input: PlanTickInput
    ): Boolean {
        if (baseline == null) return false
        val trimmed = wakeSpec.trim()
        return when {
            trimmed.equals("menu_data_changed", ignoreCase = true) -> {
                val baseSeq = baseline["menu_seq"]?.toLongOrNull() ?: -1L
                baseSeq >= 0L && input.menuChangeSeq >= 0L && input.menuChangeSeq > baseSeq
            }
            trimmed.startsWith("inventory_changed:", ignoreCase = true) -> {
                val baseSeq = baseline["inv_seq"]?.toLongOrNull() ?: -1L
                if (baseSeq < 0L || input.inventoryChangeSeq < 0L || input.inventoryChangeSeq <= baseSeq) {
                    return false
                }
                val spec = trimmed.substringAfter(":").trim()
                if (spec == "*") return true
                val baseCount = baseline["inv_count"]?.toIntOrNull() ?: return false
                val currentCount = ItemMatcher.countMatching(
                    spec, input.companionInventoryCounts, input.companionItemTags
                )
                currentCount != baseCount
            }
            else -> false
        }
    }

    private fun evaluateWakeOn(wakeSpec: String, step: PlanStepDto, input: PlanTickInput): Boolean? {
        val trimmed = wakeSpec.trim()
        return when {
            trimmed.equals("menu_data_changed", ignoreCase = true) ->
                input.lastEventTags.any {
                    it.equals("menu_data_changed", ignoreCase = true) ||
                        it.startsWith("menu_data_changed:", ignoreCase = true)
                }

            trimmed.equals("furnace_output_ready", ignoreCase = true) ->
                input.lastEventTags.any {
                    it.equals("furnace_output_ready", ignoreCase = true) ||
                        it.startsWith("furnace_output_ready:", ignoreCase = true)
                }

            trimmed.equals("owner_nearby", ignoreCase = true) -> {
                if (!input.ownerPresent || !input.ownerSameDimension) return false
                if (input.lastEventTags.any {
                        it.equals("owner_nearby", ignoreCase = true) ||
                            it.startsWith("owner_nearby:", ignoreCase = true)
                    }
                ) {
                    return true
                }
                val cPos = input.companionPos
                val oPos = input.ownerPos
                if (cPos != null && oPos != null) {
                    val range = step.range ?: DEFAULT_OWNER_NEARBY_RANGE
                    cPos.distanceTo(oPos.x + 0.5, oPos.y + 0.5, oPos.z + 0.5) <= range
                } else {
                    false
                }
            }

            trimmed.startsWith("inventory_changed:", ignoreCase = true) -> {
                val spec = trimmed.substringAfter(":").trim()
                if (spec.isEmpty()) return null
                if (spec == "*") {
                    return input.lastEventTags.any {
                        it.equals("inventory_changed", ignoreCase = true) ||
                            it.startsWith("inventory_changed:", ignoreCase = true)
                    }
                }
                input.lastEventTags.any { tag ->
                    if (!tag.startsWith("inventory_changed:", ignoreCase = true)) {
                        false
                    } else {
                        val changedItem = tag.substringAfter(":").trim()
                        if (ItemMatcher.isTagSpec(spec)) {
                            ItemMatcher.matches(spec, changedItem, input.companionItemTags)
                        } else {
                            changedItem.equals(spec, ignoreCase = true)
                        }
                    }
                }
            }

            trimmed.startsWith("condition:", ignoreCase = true) -> {
                val expr = trimmed.substringAfter(":").trim()
                evaluateCondition(expr, input)
            }

            else -> null
        }
    }

    private data class StepRefResolution(
        val step: PlanStepDto?,
        val errorRule: String?,
        val errorDetail: String?
    )

    private fun resolveFromStepRef(
        state: PlanState,
        step: PlanStepDto,
        input: PlanTickInput
    ): StepRefResolution {
        val rawRef = step.fromStepRef!!.trim()
        val refStepId = rawRef.substringBefore('.')
        val refField = if (rawRef.contains('.')) rawRef.substringAfter('.').trim().lowercase() else null
        if (refStepId.isEmpty() || refStepId.startsWith(INTERNAL_META_PREFIX)) {
            return StepRefResolution(
                null,
                "from_step_ref_missing_${step.id}",
                "Invalid from_step_ref '$rawRef' for step '${step.id}'"
            )
        }
        if (refStepId in state.activeSkippedSteps) {
            return StepRefResolution(
                null,
                "from_step_ref_skipped_${step.id}",
                "Referenced step '$refStepId' was skipped and has no confirmed output"
            )
        }
        val out = input.recentStepOutputs[refStepId] ?: state.stepOutputs[refStepId]
        if (out.isNullOrEmpty()) {
            return StepRefResolution(
                null,
                "from_step_ref_missing_${step.id}",
                "Missing confirmed step output for from_step_ref '$rawRef'"
            )
        }

        // Explicit staleness flags
        if (out["stale"]?.equals("true", ignoreCase = true) == true ||
            out["expired"]?.equals("true", ignoreCase = true) == true ||
            out["fresh"]?.equals("false", ignoreCase = true) == true
        ) {
            return StepRefResolution(
                null,
                "from_step_ref_stale_${step.id}",
                "Referenced step output '$rawRef' is marked stale"
            )
        }

        // Scope checks: job, world, dimension, and container authorization
        val outJob = out["job_id"]?.trim()
        if (!outJob.isNullOrEmpty() && input.activeJobId != null && outJob != input.activeJobId) {
            return StepRefResolution(
                null,
                "from_step_ref_scope_${step.id}",
                "Referenced step output '$rawRef' belongs to job '$outJob', expected '${input.activeJobId}'"
            )
        }
        val outWorld = out["world_id"]?.trim()
        if (!outWorld.isNullOrEmpty() && outWorld != input.worldId) {
            return StepRefResolution(
                null,
                "from_step_ref_scope_${step.id}",
                "Referenced step output '$rawRef' belongs to world '$outWorld', expected '${input.worldId}'"
            )
        }
        val stepDim = step.dimensionId?.trim()
        val outDim = out["dimension_id"]?.trim()
        if (!stepDim.isNullOrEmpty() && !outDim.isNullOrEmpty() && outDim != stepDim) {
            return StepRefResolution(
                null,
                "from_step_ref_scope_${step.id}",
                "Referenced step output '$rawRef' belongs to dimension '$outDim', expected '$stepDim'"
            )
        }
        val outMenuGen = out["menu_gen"]?.trim()
        if (!outMenuGen.isNullOrEmpty()) {
            if (!input.containerAccessAllowed) {
                return StepRefResolution(
                    null,
                    "from_step_ref_scope_${step.id}",
                    "Referenced container step output '$rawRef' denied because container access is revoked"
                )
            }
            if (step.expectedMenuGen != null && step.expectedMenuGen > 0L && outMenuGen.toLongOrNull() != step.expectedMenuGen) {
                return StepRefResolution(
                    null,
                    "from_step_ref_scope_${step.id}",
                    "Referenced container step output '$rawRef' menu_gen '$outMenuGen' does not match expected '${step.expectedMenuGen}'"
                )
            }
        }

        // Freshness tick check
        val recordedTick = out["tick"]?.toLongOrNull() ?: out["captured_at_tick"]?.toLongOrNull()
        if (recordedTick != null) {
            if (recordedTick > input.currentTick) {
                return StepRefResolution(
                    null,
                    "from_step_ref_stale_${step.id}",
                    "Referenced step output '$rawRef' has future tick $recordedTick > ${input.currentTick}"
                )
            }
            val ttl = out["ttl_ticks"]?.toLongOrNull()?.takeIf { it >= 0L } ?: DEFAULT_STEP_REF_MAX_AGE_TICKS
            val age = input.currentTick - recordedTick
            if (age > ttl) {
                return StepRefResolution(
                    null,
                    "from_step_ref_stale_${step.id}",
                    "Referenced step output '$rawRef' is stale (age=$age ticks > ttl=$ttl)"
                )
            }
        }

        if (refField != null && refField !in setOf("pos", "item_id", "count")) {
            return StepRefResolution(
                null,
                "from_step_ref_missing_${step.id}",
                "Unsupported from_step_ref field '$refField' in '$rawRef'"
            )
        }

        var resolvedPos = step.targetPos
        var resolvedItemId = step.itemId
        var resolvedCount = step.count
        var resolvedAny = false

        if (refField == null || refField == "pos") {
            val rawPos = out["pos"]?.trim()
            if (!rawPos.isNullOrEmpty()) {
                val parsed = try {
                    BlockPosDto.parseKey(rawPos)
                } catch (_: IllegalArgumentException) {
                    return StepRefResolution(
                        null,
                        "from_step_ref_invalid_${step.id}",
                        "Invalid pos '$rawPos' in step output '$refStepId'"
                    )
                }
                if (resolvedPos == null || refField == "pos") {
                    resolvedPos = parsed
                }
                resolvedAny = true
            } else if (refField == "pos") {
                return StepRefResolution(
                    null,
                    "from_step_ref_missing_${step.id}",
                    "Missing 'pos' in step output '$refStepId'"
                )
            }
        }

        if (refField == null || refField == "item_id") {
            val rawItem = out["item_id"]?.trim()
            if (!rawItem.isNullOrEmpty()) {
                if (resolvedItemId.isNullOrBlank() || refField == "item_id") {
                    resolvedItemId = rawItem
                }
                resolvedAny = true
            } else if (refField == "item_id") {
                return StepRefResolution(
                    null,
                    "from_step_ref_missing_${step.id}",
                    "Missing 'item_id' in step output '$refStepId'"
                )
            }
        }

        if (refField == null || refField == "count") {
            val rawCount = out["count"]?.trim()
            if (!rawCount.isNullOrEmpty()) {
                val parsed = rawCount.toIntOrNull()
                if (parsed == null || parsed <= 0) {
                    return StepRefResolution(
                        null,
                        "from_step_ref_invalid_${step.id}",
                        "Invalid count '$rawCount' in step output '$refStepId'"
                    )
                }
                resolvedCount = if (refField == "count" || resolvedCount == null) {
                    parsed
                } else {
                    minOf(resolvedCount, parsed)
                }
                resolvedAny = true
            } else if (refField == "count") {
                return StepRefResolution(
                    null,
                    "from_step_ref_missing_${step.id}",
                    "Missing 'count' in step output '$refStepId'"
                )
            }
        }

        if (!resolvedAny) {
            return StepRefResolution(
                null,
                "from_step_ref_missing_${step.id}",
                "Step output '$refStepId' contains none of pos, item_id, or count"
            )
        }

        return StepRefResolution(
            copyStepWithResolvedRefs(step, resolvedPos, resolvedItemId, resolvedCount),
            null,
            null
        )
    }

    private fun copyStepWithResolvedRefs(
        s: PlanStepDto,
        targetPos: BlockPosDto?,
        itemId: String?,
        count: Int?,
        id: String = s.id(),
        itemTag: String? = s.itemTag(),
        fromStepRef: String? = null
    ): PlanStepDto = PlanStepDto(
        id, s.type(), targetPos, s.range(), s.sprint(), s.direction(), itemId, count,
        s.allowPartial(), s.maxWaitTicks(), s.ticks(), s.text(), s.replyTo(), s.condition(),
        s.thenSteps(), s.elseSteps(), s.bodySteps(), s.maxIterations(), s.rawExtras(),
        s.slotIndex(), s.button(), s.clickType(), s.expectedMenuGen(), s.face(), s.hotbarSlot(),
        s.hand(), itemTag, s.shortagePolicy(), s.sourceRestricted(), s.confirmAmbiguous(), s.dimensionId(),
        s.recipeId(), s.fuelItemId(), s.entityUuid(), s.entityType(), s.useTicks(),
        s.wakeOn(), fromStepRef, s.allowClear(),
        s.menuOrigin(), s.selfViewId(),
        s.radius(), s.blockIds(), s.order(), s.maxBlocks(), s.autoApproach(), s.autoEquip(), s.skipIfAir(), s.onFail(),
        s.allowPlace()
    )

    private fun mergeConfirmedStepOutput(
        existing: Map<String, Map<String, String>>,
        stepId: String,
        input: PlanTickInput
    ): Map<String, Map<String, String>> {
        val raw = input.recentStepOutputs[stepId] ?: return existing
        if (raw.isEmpty() || stepId.startsWith(INTERNAL_META_PREFIX)) return existing
        val merged = LinkedHashMap<String, String>(raw)
        if (input.activeJobId != null) {
            merged.putIfAbsent("job_id", input.activeJobId)
        }
        merged.putIfAbsent("world_id", input.worldId)
        merged.putIfAbsent("tick", input.currentTick.toString())
        return existing + (stepId to merged.toMap())
    }

    private fun progressFingerprint(state: PlanState, input: PlanTickInput): String {
        val inv = input.companionInventoryCounts.entries
            .filter { it.value > 0 }
            .sortedBy { it.key }
            .joinToString(",") { "${it.key}=${it.value}" }
        val unres = input.unreservedInventoryCounts.entries
            .filter { it.value > 0 }
            .sortedBy { it.key }
            .joinToString(",") { "${it.key}=${it.value}" }
        val outs = state.stepOutputs.entries
            .filterNot { it.key.startsWith(INTERNAL_META_PREFIX) }
            .sortedBy { it.key }
            .mapNotNull { (stepKey, fields) ->
                val filtered = fields.entries
                    .filter { it.key == "pos" || it.key == "item_id" || it.key == "count" }
                    .sortedBy { it.key }
                    .joinToString(",") { "${it.key}=${it.value}" }
                if (filtered.isEmpty()) null else "$stepKey:{$filtered}"
            }
            .joinToString(";")
        val r = input.latestReceipt
        // A verified block or block-entity change can precede inventory output by many clicks.
        // Use identity rather than the size of the bounded journal or the issue tick.
        val lastChange = r.operations.lastOrNull {
            it.effects == EffectsState.CONFIRMED && it.pendingUnknownCount == 0 &&
                (it.kind == "use_block" || it.kind == "left_click_block" || it.kind == "break_block" || it.kind == "place_block")
        }?.opId.orEmpty()
        return "world=$lastChange|t=${r.takenCount}|p=${r.putCount}|dr=${r.droppedCount}|dl=${r.deliveredCount}" +
            "|cd=${input.confirmedDeliveredForJob}|inv=$inv|unres=$unres|out=$outs"
    }

    /**
     * Evaluates deterministic boolean predicates over confirmed facts.
     * Unknown conditions return null (never treated as false or zero).
     */
    private fun evaluateCondition(expr: String?, input: PlanTickInput): Boolean? {
        if (expr.isNullOrBlank()) return null
        val trimmed = expr.trim()
        if (trimmed.startsWith("!")) {
            val inner = trimmed.removePrefix("!").trim()
            if (inner.isEmpty()) return null
            return evaluateCondition(inner, input)?.not()
        }
        return when {
            trimmed == "owner_present" -> input.ownerPresent
            trimmed == "container_open" -> input.openContainerPos != null
            trimmed == "has_deficit" -> input.latestReceipt.deficitCount > 0
            trimmed == "inventory_full" -> input.freeInventorySlots <= 0
            trimmed.startsWith("free_slots_lt:") -> {
                val target = trimmed.removePrefix("free_slots_lt:").trim().toIntOrNull() ?: return null
                input.freeInventorySlots < target
            }
            trimmed.startsWith("durability_lt:") -> {
                val pct = trimmed.removePrefix("durability_lt:").trim().toDoubleOrNull() ?: return null
                (input.mainHandDurabilityRatio * 100.0) < pct
            }
            trimmed.startsWith("health_lt:") -> {
                val target = trimmed.removePrefix("health_lt:").trim().toDoubleOrNull() ?: return null
                input.health < target
            }
            trimmed.startsWith("food_lt:") -> {
                val target = trimmed.removePrefix("food_lt:").trim().toIntOrNull() ?: return null
                input.foodLevel < target
            }
            trimmed.startsWith("delivered_lt:") -> {
                val target = trimmed.removePrefix("delivered_lt:").trim().toIntOrNull() ?: return null
                input.confirmedDeliveredForJob < target
            }
            trimmed.startsWith("has_item:") -> {
                val raw = trimmed.removePrefix("has_item:").trim()
                if (raw.isEmpty()) return null
                val parts = raw.split(":")
                val itemSpec: String
                val minCount: Int
                if (raw.startsWith("tag:", ignoreCase = true)) {
                    when (parts.size) {
                        3 -> {
                            itemSpec = raw
                            minCount = 1
                        }
                        4 -> {
                            itemSpec = "${parts[0]}:${parts[1]}:${parts[2]}"
                            minCount = parts[3].toIntOrNull() ?: return null
                        }
                        else -> return null
                    }
                } else {
                    when (parts.size) {
                        1, 2 -> {
                            itemSpec = raw
                            minCount = 1
                        }
                        3 -> {
                            itemSpec = "${parts[0]}:${parts[1]}"
                            minCount = parts[2].toIntOrNull() ?: return null
                        }
                        else -> return null
                    }
                }
                ItemMatcher.countMatching(itemSpec, input.unreservedInventoryCounts, input.companionItemTags) >= minCount
            }
            trimmed.startsWith("taken_lt:") -> {
                val target = trimmed.removePrefix("taken_lt:").trim().toIntOrNull() ?: return null
                input.latestReceipt.takenCount < target
            }
            else -> null
        }
    }

    private fun finalizeCompletion(
        state: PlanState,
        nextTicks: Int
    ): PlanTickOutput {
        val rule = "plan_completed"
        val detail = buildString {
            if (state.deliveryRemaining > 0) {
                append("Steps completed with partial delivery: ")
                append(state.deliveryTarget - state.deliveryRemaining)
                append('/')
                append(state.deliveryTarget)
                append(", remaining=")
                append(state.deliveryRemaining)
                if (state.skippedSteps.isNotEmpty()) {
                    append(" (skipped ")
                    append(state.skippedSteps.size)
                    append(": ")
                    append(state.skippedSteps.joinToString(","))
                    append(')')
                }
            } else if (state.skippedSteps.isNotEmpty()) {
                append("Plan reached end with ")
                append(state.skippedSteps.size)
                append(" skipped step(s): ")
                append(state.skippedSteps.joinToString(","))
            } else {
                append(if (state.objective != null) "Objective verified against current facts" else "All plan steps completed")
            }
        }
        val done = state.recordDecision(
            newStatus = JobStatus.COMPLETED,
            newPauseReason = null,
            newTicksElapsed = nextTicks,
            newStepStarted = false,
            newDetail = detail,
            rule = rule
        )
        return PlanTickOutput(done, PlanDecision.Complete(done.detail, rule))
    }
}
