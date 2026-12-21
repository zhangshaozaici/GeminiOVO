package io.github.zhangshaozaici.geminiovo.planning

import io.github.zhangshaozaici.geminiovo.model.BlockPosDto
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.JobStatus
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanStepDto

/**
 * Pure value representation of an unresolved write footprint, decoupled from Java OperationJournal.
 */
data class UnresolvedWriteFootprint @JvmOverloads constructor(
    val opId: String,
    val jobId: String,
    val dimensionId: String? = null,
    val containerPos: BlockPosDto? = null,
    val containerCluster: Set<BlockPosDto> = emptySet(),
    val itemId: String? = null,
    val kind: String = "",
    val hasCursorAmbiguity: Boolean = false
)

/**
 * Immutable queued job candidate evaluated by [InterleaveScheduler].
 */
data class QueuedJobCandidate @JvmOverloads constructor(
    val state: PlanState,
    val dependsOnJobIds: Set<String> = emptySet(),
    val explicitOrderIndex: Int = 0,
    val estimatedDurationTicks: Int = 0,
    val dimensionId: String? = null,
    val requiredItems: Map<String, Int> = emptyMap(),
    val itemTags: Map<String, Set<String>> = emptyMap(),
    val allowInterleave: Boolean = true,
    val blockedByUnresolved: Boolean = false
)

/**
 * Binding between a suspended primary job and the single interleaved job currently using its wait window.
 * Captures monotonic budget and loop progress so return never resets budgets or repeats finished steps.
 */
data class ActiveInterleave(
    val primaryJobId: String,
    val interleavedJobId: String,
    val startedAtTick: Long,
    val returnDeadlineTick: Long,
    val primaryCompletedStepsAtSuspend: Int,
    val primaryExecutedActionsAtSuspend: Int,
    val primaryBreakUsedAtSuspend: Int,
    val primaryPlaceUsedAtSuspend: Int,
    val primaryLoopIterationsAtSuspend: Map<String, Int>,
    val primaryNoProgressLoopsAtSuspend: Int,
    val primaryStepIndexAtSuspend: Int,
    val reservedItems: Map<String, Int> = emptyMap()
)

/**
 * Immutable scheduling snapshot passed to [InterleaveScheduler.evaluate].
 */
data class InterleaveContext @JvmOverloads constructor(
    val primaryState: PlanState,
    val currentTick: Long,
    val stopped: Boolean,
    val cursorDirty: Boolean,
    val unresolvedWrites: List<UnresolvedWriteFootprint>,
    val queuedCandidates: List<QueuedJobCandidate>,
    val completedJobIds: Set<String> = emptySet(),
    val confirmedUnprotectedStock: Map<String, Int> = emptyMap(),
    val returnDeadlineTick: Long = Long.MAX_VALUE,
    val activeInterleave: ActiveInterleave? = null,
    val interleavedState: PlanState? = null,
    val primaryWakeReady: Boolean = false,
    val primaryDimensionId: String? = null,
    val primaryOpenContainerPos: BlockPosDto? = null,
    val pendingOutgoingByItem: Map<String, Int> = emptyMap()
)

sealed interface InterleaveDecision {
    data class PickJob(
        val candidateJobId: String,
        val activeInterleave: ActiveInterleave,
        val reason: String
    ) : InterleaveDecision

    data class ReturnToPrimary(
        val primaryJobId: String,
        val interleavedJobId: String,
        val reason: String
    ) : InterleaveDecision

    data class StayWithInterleaved(
        val reason: String
    ) : InterleaveDecision

    data class KeepPrimary(
        val reason: String
    ) : InterleaveDecision
}

/**
 * Pure Kotlin scheduler selecting at most one independent queued job during a safe `WAITING` window.
 *
 * Guarantees:
 * - Owner stop-lock immediately wins over interleave start or continuation.
 * - Requires `primaryState.status == WAITING`, `primaryState.interleaveWindowOpen == true`, and clean cursor.
 * - Rejects overlapping unresolved writes, primary-footprint collisions, unmet ordering dependencies,
 *   and candidates lacking unreserved stock in [ReservationLedger].
 * - Restores primary state monotonically without resetting budgets, loop counters, or finished steps.
 */
object InterleaveScheduler {

    /**
     * Computes the latest tick by which an interleaved job must yield back to a primary `wait` step.
     */
    @JvmStatic
    @JvmOverloads
    fun computeReturnDeadlineTick(primaryState: PlanState, safetyMarginTicks: Long = 0L): Long {
        if (primaryState.stepIndex >= primaryState.steps.size || primaryState.stepStartTick < 0L) {
            return Long.MAX_VALUE
        }
        val step = primaryState.steps[primaryState.stepIndex]
        if (step.type != "wait") {
            return Long.MAX_VALUE
        }
        val hardCap = PlanEngine.resolveWaitHardCapTicks(step).toLong()
        val wakeTick = primaryState.stepStartTick + hardCap
        return (wakeTick - safetyMarginTicks.coerceAtLeast(0L)).coerceAtLeast(primaryState.stepStartTick)
    }

    /**
     * Pure ranking of currently eligible independent queued candidates without mutating [ledger].
     * Callers must re-verify the chosen candidate through UnresolvedDependencyGuard and reserve atomically.
     */
    @JvmStatic
    fun rankEligibleCandidates(context: InterleaveContext, ledger: ReservationLedger): List<QueuedJobCandidate> {
        if (context.stopped || context.cursorDirty || context.primaryWakeReady) return emptyList()
        if (context.primaryState.status != JobStatus.WAITING || !context.primaryState.interleaveWindowOpen) return emptyList()
        if (context.currentTick >= context.returnDeadlineTick) return emptyList()

        val primaryRemaining = context.primaryState.steps.drop(
            (context.primaryState.stepIndex + 1).coerceAtMost(context.primaryState.steps.size)
        )
        val primaryFootprint = collectFootprint(primaryRemaining, context.primaryOpenContainerPos)
        return context.queuedCandidates
            .sortedBy { it.explicitOrderIndex }
            .filter { candidate -> checkCandidateEligibility(candidate, context, primaryFootprint, ledger) == null }
    }

    @JvmStatic
    @JvmOverloads
    fun buildBinding(
        primaryState: PlanState,
        candidateJobId: String,
        currentTick: Long,
        returnDeadlineTick: Long,
        reservedItems: Map<String, Int> = emptyMap()
    ): ActiveInterleave = ActiveInterleave(
        primaryJobId = primaryState.jobId,
        interleavedJobId = candidateJobId,
        startedAtTick = currentTick,
        returnDeadlineTick = returnDeadlineTick,
        primaryCompletedStepsAtSuspend = primaryState.completedSteps,
        primaryExecutedActionsAtSuspend = primaryState.executedActionCount,
        primaryBreakUsedAtSuspend = primaryState.breakBudgetUsed,
        primaryPlaceUsedAtSuspend = primaryState.placeBudgetUsed,
        primaryLoopIterationsAtSuspend = primaryState.loopIterations.toMap(),
        primaryNoProgressLoopsAtSuspend = primaryState.consecutiveNoProgressLoops,
        primaryStepIndexAtSuspend = primaryState.stepIndex,
        reservedItems = reservedItems.toMap()
    )

    /**
     * Evaluates whether to continue an active interleave, return to the primary job, or pick one
     * eligible independent queued job.
     */
    @JvmStatic
    fun evaluate(context: InterleaveContext, ledger: ReservationLedger): InterleaveDecision {
        val active = context.activeInterleave
        if (active != null) {
            if (context.stopped) {
                return InterleaveDecision.ReturnToPrimary(active.primaryJobId, active.interleavedJobId, "owner_stopped")
            }
            if (context.cursorDirty) {
                return InterleaveDecision.ReturnToPrimary(active.primaryJobId, active.interleavedJobId, "cursor_dirty")
            }
            if (context.primaryWakeReady) {
                return InterleaveDecision.ReturnToPrimary(active.primaryJobId, active.interleavedJobId, "primary_wake_ready")
            }
            if (context.currentTick >= active.returnDeadlineTick) {
                return InterleaveDecision.ReturnToPrimary(active.primaryJobId, active.interleavedJobId, "return_deadline_reached")
            }
            if (context.primaryState.status != JobStatus.WAITING || !context.primaryState.interleaveWindowOpen) {
                return InterleaveDecision.ReturnToPrimary(active.primaryJobId, active.interleavedJobId, "primary_window_closed")
            }
            val iState = context.interleavedState
            if (iState != null && iState.status.isSettled()) {
                return InterleaveDecision.ReturnToPrimary(active.primaryJobId, active.interleavedJobId, "interleaved_settled")
            }
            return InterleaveDecision.StayWithInterleaved("window_open_within_deadline")
        }

        if (context.stopped) {
            return InterleaveDecision.KeepPrimary("owner_stopped")
        }
        if (context.primaryState.status != JobStatus.WAITING || !context.primaryState.interleaveWindowOpen) {
            return InterleaveDecision.KeepPrimary("interleave_window_closed")
        }
        if (context.cursorDirty) {
            return InterleaveDecision.KeepPrimary("cursor_dirty")
        }
        if (context.primaryWakeReady) {
            return InterleaveDecision.KeepPrimary("primary_wake_ready")
        }
        if (context.currentTick >= context.returnDeadlineTick) {
            return InterleaveDecision.KeepPrimary("return_deadline_reached")
        }

        for (candidate in rankEligibleCandidates(context, ledger)) {
            val granted = tryReserveCandidateItems(
                candidate, context.confirmedUnprotectedStock, context.pendingOutgoingByItem, ledger
            ) ?: continue

            val binding = buildBinding(
                context.primaryState,
                candidate.state.jobId,
                context.currentTick,
                context.returnDeadlineTick,
                granted
            )
            return InterleaveDecision.PickJob(
                candidateJobId = candidate.state.jobId,
                activeInterleave = binding,
                reason = "independent_queued_job_selected"
            )
        }

        return InterleaveDecision.KeepPrimary("no_eligible_interleave_job")
    }

    /**
     * Restores the primary job state after an interleave yields, monotonically preserving all budgets,
     * loop counters, and completed progress. Never clears a stopped or terminal status.
     */
    @JvmStatic
    fun restorePrimaryState(primaryState: PlanState, active: ActiveInterleave): PlanState {
        val mergedLoops = LinkedHashMap<String, Int>(active.primaryLoopIterationsAtSuspend)
        for ((loopId, count) in primaryState.loopIterations) {
            mergedLoops[loopId] = maxOf(mergedLoops[loopId] ?: 0, count)
        }
        return primaryState.copy(
            stepIndex = maxOf(primaryState.stepIndex, active.primaryStepIndexAtSuspend),
            completedSteps = maxOf(primaryState.completedSteps, active.primaryCompletedStepsAtSuspend),
            executedActionCount = maxOf(primaryState.executedActionCount, active.primaryExecutedActionsAtSuspend),
            breakBudgetUsed = maxOf(primaryState.breakBudgetUsed, active.primaryBreakUsedAtSuspend),
            placeBudgetUsed = maxOf(primaryState.placeBudgetUsed, active.primaryPlaceUsedAtSuspend),
            loopIterations = mergedLoops.toMap(),
            consecutiveNoProgressLoops = maxOf(primaryState.consecutiveNoProgressLoops, active.primaryNoProgressLoopsAtSuspend),
            interleaveWindowOpen = false
        )
    }

    /**
     * Releases any stock reservation held by the interleaved job when returning to primary.
     */
    @JvmStatic
    fun releaseInterleavedReservations(active: ActiveInterleave, ledger: ReservationLedger) {
        ledger.release(active.interleavedJobId)
    }

    private fun checkCandidateEligibility(
        candidate: QueuedJobCandidate,
        context: InterleaveContext,
        primaryFootprint: PlanFootprint,
        ledger: ReservationLedger
    ): String? {
        val cState = candidate.state
        if (candidate.blockedByUnresolved) return "blocked_by_unresolved"
        if (!candidate.allowInterleave) return "interleave_disallowed"
        if (cState.jobId == context.primaryState.jobId) return "is_primary"
        if (cState.status != JobStatus.QUEUED) return "not_queued"
        if (cState.worldId != context.primaryState.worldId) return "world_mismatch"
        if (cState.stepIndex >= cState.steps.size) return "no_remaining_steps"
        if (context.primaryState.jobId in candidate.dependsOnJobIds) return "depends_on_primary"
        if (candidate.dependsOnJobIds.any { it !in context.completedJobIds }) return "unmet_dependency"
        if (candidate.estimatedDurationTicks > 0 && context.returnDeadlineTick < Long.MAX_VALUE) {
            if (context.currentTick + candidate.estimatedDurationTicks > context.returnDeadlineTick) {
                return "exceeds_return_deadline"
            }
        }

        val remainingSteps = cState.steps.drop(cState.stepIndex)
        val cFootprint = collectFootprint(remainingSteps, null)
        if (cFootprint.containsOpportunisticProposal) return "contains_opportunistic_proposal"

        // Check unresolved writes and cursor ambiguity
        if (cFootprint.mutatesContainerOrInventory && context.unresolvedWrites.any { it.hasCursorAmbiguity }) {
            return "unresolved_cursor_ambiguity"
        }
        val cDim = candidate.dimensionId ?: context.primaryDimensionId
        for (u in context.unresolvedWrites) {
            if (collidesWithUnresolved(cFootprint, cDim, candidate.requiredItems, candidate.itemTags, u)) {
                return "collides_with_unresolved_${u.opId}"
            }
        }

        // Check overlap with primary job's remaining steps and open container
        val pDim = context.primaryDimensionId
        if (dimsCollide(cDim, pDim)) {
            if (cFootprint.touchesOpenContainer && context.primaryOpenContainerPos != null) {
                return "collides_primary_open_container"
            }
            if (cFootprint.omitsContainerPos && (primaryFootprint.containerPositions.isNotEmpty() || context.primaryOpenContainerPos != null)) {
                return "omits_container_while_primary_uses_container"
            }
            if (context.primaryOpenContainerPos != null && context.primaryOpenContainerPos in cFootprint.containerPositions) {
                return "targets_primary_open_container"
            }
            if (context.primaryOpenContainerPos != null && cFootprint.worldWriteAreas.any { it.containsPlusOne(context.primaryOpenContainerPos) }) {
                return "collides_primary_open_container"
            }
            if (cFootprint.containerPositions.any { it in primaryFootprint.containerPositions }) {
                return "collides_primary_container"
            }
            if (cFootprint.omitsWorldWriteArea && (
                    primaryFootprint.worldWritePositions.isNotEmpty() ||
                        primaryFootprint.worldWriteAreas.isNotEmpty() ||
                        primaryFootprint.containerPositions.isNotEmpty() ||
                        context.primaryOpenContainerPos != null
                    )
            ) {
                return "collides_primary_world_area"
            }
            if (primaryFootprint.omitsWorldWriteArea && (
                    cFootprint.worldWritePositions.isNotEmpty() ||
                        cFootprint.worldWriteAreas.isNotEmpty() ||
                        cFootprint.containerPositions.isNotEmpty()
                    )
            ) {
                return "collides_primary_world_area"
            }
            if (cFootprint.worldWritePositions.any { it in primaryFootprint.worldWritePositions } ||
                cFootprint.worldWritePositions.any { p -> primaryFootprint.worldWriteAreas.any { it.containsPlusOne(p) } } ||
                primaryFootprint.worldWritePositions.any { p -> cFootprint.worldWriteAreas.any { it.containsPlusOne(p) } } ||
                primaryFootprint.containerPositions.any { p -> cFootprint.worldWriteAreas.any { it.containsPlusOne(p) } } ||
                cFootprint.containerPositions.any { p -> primaryFootprint.worldWriteAreas.any { it.containsPlusOne(p) } } ||
                cFootprint.worldWriteAreas.any { a -> primaryFootprint.worldWriteAreas.any { a.overlapsPlusOne(it) } }
            ) {
                return "collides_primary_world_write"
            }
        }
        if (cFootprint.entityUuids.any { it in primaryFootprint.entityUuids }) {
            return "collides_primary_entity"
        }
        if (cFootprint.omitsItemId && primaryFootprint.items.isNotEmpty()) {
            return "omits_item_while_primary_uses_items"
        }
        if (itemsOverlap(cFootprint.items, primaryFootprint.items, candidate.itemTags)) {
            return "collides_primary_items"
        }

        // Check stock availability against ReservationLedger without touching existing reservations
        if (candidate.requiredItems.isNotEmpty()) {
            if (context.confirmedUnprotectedStock.isEmpty()) {
                return "no_confirmed_stock_snapshot"
            }
            val available = ledger.availableForJob(cState.jobId, context.confirmedUnprotectedStock, context.pendingOutgoingByItem)
            for ((itemSpec, needed) in candidate.requiredItems) {
                if (needed <= 0) continue
                if (ItemMatcher.countMatching(itemSpec, available, candidate.itemTags) < needed) {
                    return "insufficient_unreserved_stock_$itemSpec"
                }
            }
        }
        return null
    }

    private fun tryReserveCandidateItems(
        candidate: QueuedJobCandidate,
        confirmedStock: Map<String, Int>,
        pendingOutgoing: Map<String, Int>,
        ledger: ReservationLedger
    ): Map<String, Int>? {
        if (candidate.requiredItems.isEmpty()) return emptyMap()
        val jobId = candidate.state.jobId
        val available = ledger.availableForJob(jobId, confirmedStock, pendingOutgoing)
        val plan = LinkedHashMap<String, Int>()
        for ((spec, needed) in candidate.requiredItems) {
            if (needed <= 0) continue
            if (ItemMatcher.isTagSpec(spec)) {
                var remaining = needed
                for ((itemId, availCount) in available) {
                    if (remaining <= 0) break
                    if (availCount <= 0 || !ItemMatcher.matches(spec, itemId, candidate.itemTags)) continue
                    val alreadyPlanned = plan[itemId] ?: 0
                    val take = minOf(remaining, (availCount - alreadyPlanned).coerceAtLeast(0))
                    if (take > 0) {
                        plan[itemId] = alreadyPlanned + take
                        remaining -= take
                    }
                }
                if (remaining > 0) return null
            } else {
                val alreadyPlanned = plan[spec] ?: 0
                val availCount = available[spec] ?: 0
                if (availCount - alreadyPlanned < needed) return null
                plan[spec] = alreadyPlanned + needed
            }
        }

        val prev = ledger.snapshot(jobId)
        val granted = LinkedHashMap<String, Int>()
        for ((itemId, count) in plan) {
            val rawStock = ((confirmedStock[itemId] ?: 0) - (pendingOutgoing[itemId] ?: 0)).coerceAtLeast(0)
            val got = ledger.reserve(jobId, itemId, count, rawStock)
            if (got < count) {
                ledger.replace(jobId, prev)
                return null
            }
            granted[itemId] = got
        }
        return granted.toMap()
    }

    private data class WorldWriteArea(val origin: BlockPosDto, val radius: Int) {
        fun containsPlusOne(pos: BlockPosDto): Boolean {
            val limit = radius.coerceAtLeast(0).toLong() + 1L
            return kotlin.math.abs(pos.x().toLong() - origin.x().toLong()) <= limit &&
                kotlin.math.abs(pos.y().toLong() - origin.y().toLong()) <= limit &&
                kotlin.math.abs(pos.z().toLong() - origin.z().toLong()) <= limit
        }

        fun overlapsPlusOne(other: WorldWriteArea): Boolean {
            val limit = radius.coerceAtLeast(0).toLong() + other.radius.coerceAtLeast(0).toLong() + 2L
            return kotlin.math.abs(other.origin.x().toLong() - origin.x().toLong()) <= limit &&
                kotlin.math.abs(other.origin.y().toLong() - origin.y().toLong()) <= limit &&
                kotlin.math.abs(other.origin.z().toLong() - origin.z().toLong()) <= limit
        }
    }

    private data class PlanFootprint(
        val mutatesContainerOrInventory: Boolean,
        val touchesOpenContainer: Boolean,
        val omitsContainerPos: Boolean,
        val omitsItemId: Boolean,
        val omitsWorldWriteArea: Boolean,
        val containsOpportunisticProposal: Boolean,
        val containerPositions: Set<BlockPosDto>,
        val worldWritePositions: Set<BlockPosDto>,
        val worldWriteAreas: List<WorldWriteArea>,
        val entityUuids: Set<String>,
        val items: Set<String>
    )

    private fun collectFootprint(steps: List<PlanStepDto>, openContainerPos: BlockPosDto?): PlanFootprint {
        var mutates = false
        var touchesOpen = false
        var omitsContainer = false
        var omitsItem = false
        var omitsWorldArea = false
        var hasProposal = false
        val containers = LinkedHashSet<BlockPosDto>()
        val worldWrites = LinkedHashSet<BlockPosDto>()
        val worldWriteAreas = ArrayList<WorldWriteArea>()
        val entities = LinkedHashSet<String>()
        val items = LinkedHashSet<String>()
        if (openContainerPos != null) {
            containers.add(openContainerPos)
        }

        fun visit(list: List<PlanStepDto>) {
            for (s in list) {
                when (s.type()) {
                    "open_container" -> {
                        mutates = true
                        val pos = s.targetPos()
                        if (pos != null) containers.add(pos) else omitsContainer = true
                    }
                    "close_container" -> {
                        mutates = true
                        touchesOpen = true
                    }
                    "menu_click" -> {
                        mutates = true
                        touchesOpen = true
                        omitsContainer = true
                        omitsItem = true
                    }
                    "transfer_item" -> {
                        mutates = true
                        val pos = s.targetPos()
                        if (pos != null) containers.add(pos) else omitsContainer = true
                        recordItem(s, items) { omitsItem = true }
                    }
                    "smelt" -> {
                        mutates = true
                        val pos = s.targetPos()
                        if (pos != null) containers.add(pos) else omitsContainer = true
                        recordItem(s, items) { omitsItem = true }
                        s.fuelItemId()?.trim()?.takeIf { it.isNotEmpty() }?.let { items.add(it) }
                    }
                    "craft" -> {
                        mutates = true
                        recordItem(s, items) { omitsItem = true }
                    }
                    "drop_item", "deliver_to_owner" -> {
                        mutates = true
                        recordItem(s, items) { omitsItem = true }
                    }
                    "eat" -> {
                        mutates = true
                        val spec = s.itemId()?.trim()?.takeIf { it.isNotEmpty() }
                            ?: s.itemTag()?.trim()?.takeIf { it.isNotEmpty() }
                        if (spec != null) items.add(spec) else omitsItem = true
                    }
                    "equip_item" -> {
                        mutates = true
                        touchesOpen = true
                        recordItem(s, items) { omitsItem = true }
                    }
                    "select_hotbar" -> {
                        mutates = true
                        omitsItem = true
                    }
                    "use_item" -> {
                        mutates = true
                        s.targetPos()?.let { worldWrites.add(it) }
                        recordItem(s, items) { omitsItem = true }
                    }
                    "harvest_blocks" -> {
                        val origin = s.targetPos()
                        if (origin != null) {
                            worldWriteAreas.add(WorldWriteArea(origin, s.radius() ?: 8))
                        } else {
                            omitsWorldArea = true
                        }
                        if (s.autoEquip() != false) {
                            mutates = true
                            touchesOpen = true
                            omitsItem = true
                        }
                    }
                    "break_block", "place_block", "use_block" -> {
                        val pos = s.targetPos()
                        if (pos != null) worldWrites.add(pos) else omitsWorldArea = true
                        if (s.type() != "use_block" && s.autoEquip() == true) {
                            mutates = true
                            touchesOpen = true
                            recordItem(s, items) { omitsItem = true }
                        }
                    }
                    "sleep" -> {
                        val pos = s.targetPos()
                        if (pos != null) worldWrites.add(pos) else omitsWorldArea = true
                    }
                    "move_to", "follow" -> {
                        if (s.allowClear() == true) {
                            omitsWorldArea = true
                        }
                    }
                    "attack_entity", "use_entity", "mount_entity" -> {
                        s.entityUuid()?.trim()?.takeIf { it.isNotEmpty() }?.let { entities.add(it) }
                    }
                    "dismount" -> {
                        // Vehicle mutation only; no block, container, or item footprint.
                    }
                    "propose_opportunistic" -> {
                        hasProposal = true
                    }
                    "branch" -> {
                        visit(s.thenSteps())
                        visit(s.elseSteps())
                    }
                    "loop" -> {
                        visit(s.bodySteps())
                    }
                }
            }
        }

        visit(steps)
        return PlanFootprint(
            mutatesContainerOrInventory = mutates,
            touchesOpenContainer = touchesOpen,
            omitsContainerPos = omitsContainer,
            omitsItemId = omitsItem,
            omitsWorldWriteArea = omitsWorldArea,
            containsOpportunisticProposal = hasProposal,
            containerPositions = containers,
            worldWritePositions = worldWrites,
            worldWriteAreas = worldWriteAreas,
            entityUuids = entities,
            items = items
        )
    }

    private fun recordItem(step: PlanStepDto, items: MutableSet<String>, onMissing: () -> Unit) {
        val id = step.itemId()?.trim()?.takeIf { it.isNotEmpty() }
        val tag = step.itemTag()?.trim()?.takeIf { it.isNotEmpty() }
        when {
            id != null -> items.add(id)
            tag != null -> items.add(tag)
            else -> onMissing()
        }
    }

    private fun collidesWithUnresolved(
        footprint: PlanFootprint,
        candidateDim: String?,
        requiredItems: Map<String, Int>,
        itemTags: Map<String, Set<String>>,
        u: UnresolvedWriteFootprint
    ): Boolean {
        val isContainerOp = u.kind.equals("take", ignoreCase = true) ||
            u.kind.equals("put", ignoreCase = true) ||
            u.kind.equals("smelt_load", ignoreCase = true) ||
            u.kind.equals("smelt_collect", ignoreCase = true) ||
            u.containerPos != null ||
            u.containerCluster.isNotEmpty()

        if (isContainerOp && dimsCollide(candidateDim, u.dimensionId)) {
            val uPositions = if (u.containerCluster.isNotEmpty()) {
                if (u.containerPos != null) u.containerCluster + u.containerPos else u.containerCluster
            } else if (u.containerPos != null) {
                setOf(u.containerPos)
            } else {
                emptySet()
            }
            if (footprint.omitsContainerPos || footprint.touchesOpenContainer) {
                return true
            }
            if (uPositions.isEmpty() && footprint.containerPositions.isNotEmpty()) {
                return true
            }
            if (footprint.containerPositions.any { it in uPositions }) {
                return true
            }
        }

        val isPositional = isContainerOp ||
            u.kind.equals("break_block", ignoreCase = true) ||
            u.kind.equals("place_block", ignoreCase = true) ||
            u.kind.equals("use_block", ignoreCase = true) ||
            u.kind.equals("sleep", ignoreCase = true)
        if (isPositional && dimsCollide(candidateDim, u.dimensionId)) {
            if (footprint.omitsWorldWriteArea) {
                return true
            }
            if (footprint.worldWriteAreas.isNotEmpty()) {
                if (u.containerPos == null && u.containerCluster.isEmpty()) {
                    return true
                }
                if (u.containerPos != null && footprint.worldWriteAreas.any { it.containsPlusOne(u.containerPos) }) {
                    return true
                }
                if (u.containerCluster.any { p -> footprint.worldWriteAreas.any { it.containsPlusOne(p) } }) {
                    return true
                }
            }
        }

        val uItem = u.itemId?.trim()?.takeIf { it.isNotEmpty() }
        if (footprint.omitsItemId && (uItem != null || footprint.mutatesContainerOrInventory)) {
            return true
        }
        val allCandidateItems = footprint.items + requiredItems.keys
        if (uItem == null) {
            if (allCandidateItems.isNotEmpty()) return true
        } else {
            if (allCandidateItems.any { spec ->
                    if (ItemMatcher.isTagSpec(spec)) {
                        ItemMatcher.matches(spec, uItem, itemTags)
                    } else {
                        spec == uItem
                    }
                }
            ) {
                return true
            }
        }
        return false
    }

    private fun itemsOverlap(
        a: Set<String>,
        b: Set<String>,
        itemTags: Map<String, Set<String>>
    ): Boolean {
        if (a.isEmpty() || b.isEmpty()) return false
        for (sa in a) {
            for (sb in b) {
                if (sa == sb) return true
                if (ItemMatcher.isTagSpec(sa) && !ItemMatcher.isTagSpec(sb) && ItemMatcher.matches(sa, sb, itemTags)) {
                    return true
                }
                if (ItemMatcher.isTagSpec(sb) && !ItemMatcher.isTagSpec(sa) && ItemMatcher.matches(sb, sa, itemTags)) {
                    return true
                }
                if (ItemMatcher.isTagSpec(sa) && ItemMatcher.isTagSpec(sb) &&
                    ItemMatcher.normalizeTag(sa) == ItemMatcher.normalizeTag(sb)
                ) {
                    return true
                }
            }
        }
        return false
    }

    private fun dimsCollide(a: String?, b: String?): Boolean =
        a == null || b == null || a == b
}
