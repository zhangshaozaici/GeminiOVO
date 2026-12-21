package io.github.zhangshaozaici.geminiovo.planning

import io.github.zhangshaozaici.geminiovo.model.BlockPosDto
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanStepDto

/**
 * Strict composite identity for an opportunistic proposal.
 */
data class ProposalKey(
    val proposalId: String,
    val ownerUuid: String,
    val worldId: String
)

enum class ProposalStatus {
    PENDING,
    APPROVED,
    REJECTED,
    EXPIRED_PASSED,
    CANCELLED_BY_STOP
}

data class OpportunisticProposal @JvmOverloads constructor(
    val key: ProposalKey,
    val journeyId: String,
    val summary: String,
    val steps: List<PlanStepDto>,
    val targetPos: BlockPosDto?,
    val createdAtTick: Long,
    val expiresAtTick: Long,
    val detourBudgetTicks: Int,
    val status: ProposalStatus = ProposalStatus.PENDING,
    val stopGeneration: Long = 0L
)

data class OnlineOnlyTodo(
    val proposalKey: ProposalKey,
    val journeyId: String,
    val summary: String,
    val targetPos: BlockPosDto?,
    val steps: List<PlanStepDto>,
    val savedAtTick: Long
)

data class JourneyDetourState(
    val journeyId: String,
    val detoursUsed: Int,
    val budgetTotalTicks: Int,
    val budgetRemainingTicks: Int,
    val activeDetourProposalId: String?
)

enum class ProposalOutcomeCode {
    OK,
    INVALID_INPUT,
    STOP_LOCKED,
    DETOUR_LIMIT_REACHED,
    BUDGET_EXHAUSTED,
    OWNER_ALREADY_HAS_PENDING,
    UNAUTHORIZED_SENDER,
    WRONG_WORLD,
    WRONG_PROPOSAL,
    NO_PENDING_PROPOSAL,
    LATE_REPLY_SAVED_ONLINE_TODO,
    ALREADY_DECIDED
}

data class ProposeResult(
    val ok: Boolean,
    val code: ProposalOutcomeCode,
    val detail: String,
    val proposal: OpportunisticProposal?
)

data class ConfirmResult(
    val ok: Boolean,
    val code: ProposalOutcomeCode,
    val detail: String,
    val proposal: OpportunisticProposal?,
    val onlineOnlyTodo: OnlineOnlyTodo?
)

data class DetourTickResult(
    val allowedToContinue: Boolean,
    val code: ProposalOutcomeCode,
    val remainingBudgetTicks: Int,
    val detail: String
)

/**
 * Coordinates opportunistic detour proposals with strict authority, budget, and lifecycle bounds.
 *
 * Guarantees:
 * - At most 1 opportunistic detour per journey (`MAX_DETOURS_PER_JOURNEY = 1`).
 * - Default 600-tick (~30s) detour budget, never refreshed on replan.
 * - At most 1 pending proposal per bound owner, strictly keyed by `(proposalId, ownerUuid, worldId)`.
 * - Strangers' chat or stale confirmations for another proposal/world are rejected.
 * - Late owner replies after passing an opportunity save an online-only todo without backtracking.
 * - Online-only todos are cleared on disconnect via [clearOnlineOnlyTodos].
 * - Owner stop-lock immediately cancels pending proposals and halts active detours.
 */
class OpportunisticCoordinator {

    private val journeys: MutableMap<String, JourneyDetourState> = LinkedHashMap()
    private val pendingByOwner: MutableMap<String, ProposalKey> = HashMap()
    private val proposalsByKey: MutableMap<ProposalKey, OpportunisticProposal> = LinkedHashMap()
    private val onlineOnlyTodos: MutableMap<ProposalKey, OnlineOnlyTodo> = LinkedHashMap()
    private val closestDistanceByKey: MutableMap<ProposalKey, Double> = HashMap()

    @Synchronized
    @JvmOverloads
    fun beginJourney(
        journeyId: String,
        detourBudgetTicks: Int = DEFAULT_DETOUR_BUDGET_TICKS
    ): JourneyDetourState {
        val existing = journeys[journeyId]
        if (existing != null) {
            return existing
        }
        val budget = if (detourBudgetTicks > 0) detourBudgetTicks else DEFAULT_DETOUR_BUDGET_TICKS
        val created = JourneyDetourState(
            journeyId = journeyId,
            detoursUsed = 0,
            budgetTotalTicks = budget,
            budgetRemainingTicks = budget,
            activeDetourProposalId = null
        )
        journeys[journeyId] = created
        return created
    }

    /**
     * Replan hook: preserves detour count and remaining detour budget without refreshing either.
     */
    @Synchronized
    fun onReplan(journeyId: String): JourneyDetourState? = journeys[journeyId]

    @Synchronized
    fun getJourneyState(journeyId: String): JourneyDetourState? = journeys[journeyId]

    @Synchronized
    fun getPendingProposal(ownerUuid: String): OpportunisticProposal? {
        val key = pendingByOwner[ownerUuid.trim()] ?: return null
        return proposalsByKey[key]
    }

    @Synchronized
    fun listPendingForJourney(journeyId: String): List<OpportunisticProposal> =
        proposalsByKey.values.filter { it.journeyId == journeyId && it.status == ProposalStatus.PENDING }

    @Synchronized
    fun bindStopGeneration(key: ProposalKey, stopGeneration: Long): Boolean {
        val existing = proposalsByKey[key] ?: return false
        if (existing.status != ProposalStatus.PENDING) return false
        proposalsByKey[key] = existing.copy(stopGeneration = stopGeneration)
        return true
    }

    @Synchronized
    @JvmOverloads
    fun propose(
        proposalId: String,
        ownerUuid: String,
        worldId: String,
        journeyId: String,
        summary: String,
        steps: List<PlanStepDto>,
        targetPos: BlockPosDto?,
        currentTick: Long,
        detourBudgetTicks: Int? = null,
        expiresAfterTicks: Long? = null,
        stopped: Boolean = false,
        stopGeneration: Long = 0L
    ): ProposeResult {
        if (stopped) {
            return ProposeResult(false, ProposalOutcomeCode.STOP_LOCKED, "Owner stop-lock active", null)
        }
        if (proposalId.isBlank() || ownerUuid.isBlank() || worldId.isBlank() || journeyId.isBlank() || steps.isEmpty()) {
            return ProposeResult(false, ProposalOutcomeCode.INVALID_INPUT, "Proposal identifiers and steps are required", null)
        }

        val journey = journeys[journeyId] ?: beginJourney(journeyId, DEFAULT_DETOUR_BUDGET_TICKS)
        if (journey.detoursUsed >= MAX_DETOURS_PER_JOURNEY) {
            return ProposeResult(
                false,
                ProposalOutcomeCode.DETOUR_LIMIT_REACHED,
                "Journey '$journeyId' already used $MAX_DETOURS_PER_JOURNEY opportunistic detour",
                null
            )
        }
        if (journey.budgetRemainingTicks <= 0) {
            return ProposeResult(
                false,
                ProposalOutcomeCode.BUDGET_EXHAUSTED,
                "Journey '$journeyId' opportunistic detour budget exhausted",
                null
            )
        }
        val trimmedOwner = ownerUuid.trim()
        val key = ProposalKey(proposalId.trim(), trimmedOwner, worldId.trim())
        if (pendingByOwner.containsKey(trimmedOwner)) {
            return ProposeResult(
                false,
                ProposalOutcomeCode.OWNER_ALREADY_HAS_PENDING,
                "Owner already has a pending opportunistic proposal",
                null
            )
        }
        if (proposalsByKey.containsKey(key)) {
            return ProposeResult(
                false,
                ProposalOutcomeCode.ALREADY_DECIDED,
                "Proposal key '$proposalId' was already used in this world",
                null
            )
        }

        val requestedBudget = if (detourBudgetTicks != null && detourBudgetTicks > 0) {
            detourBudgetTicks
        } else {
            DEFAULT_DETOUR_BUDGET_TICKS
        }
        val effectiveBudget = minOf(requestedBudget, journey.budgetRemainingTicks)
        val expirySpan = if (expiresAfterTicks != null && expiresAfterTicks > 0L) {
            minOf(expiresAfterTicks, effectiveBudget.toLong())
        } else {
            effectiveBudget.toLong()
        }

        val proposal = OpportunisticProposal(
            key = key,
            journeyId = journeyId,
            summary = summary,
            steps = steps.toList(),
            targetPos = targetPos,
            createdAtTick = currentTick,
            expiresAtTick = currentTick + expirySpan,
            detourBudgetTicks = effectiveBudget,
            status = ProposalStatus.PENDING,
            stopGeneration = stopGeneration
        )
        proposalsByKey[key] = proposal
        pendingByOwner[key.ownerUuid] = key
        closestDistanceByKey.remove(key)
        trimProposalHistoryLocked()
        return ProposeResult(true, ProposalOutcomeCode.OK, "Proposal recorded", proposal)
    }

    /**
     * Marks pending proposals belonging to [journeyId] as passed once the companion has approached
     * their target and moved farther away by at least [passDistanceThreshold] blocks.
     */
    @Synchronized
    @JvmOverloads
    fun markPassedForJourneyIfMoved(
        journeyId: String,
        companionPos: BlockPosDto?,
        passDistanceThreshold: Double = DEFAULT_PASS_DISTANCE_BLOCKS
    ): List<ProposalKey> {
        if (companionPos == null || passDistanceThreshold <= 0.0) return emptyList()
        val passed = ArrayList<ProposalKey>()
        val snapshot = proposalsByKey.values.toList()
        for (proposal in snapshot) {
            if (proposal.journeyId != journeyId || proposal.status != ProposalStatus.PENDING) continue
            val target = proposal.targetPos ?: continue
            val dist = companionPos.distanceTo(target.x + 0.5, target.y + 0.5, target.z + 0.5)
            val prevMin = closestDistanceByKey[proposal.key]
            if (prevMin == null || dist < prevMin) {
                closestDistanceByKey[proposal.key] = dist
            } else if (dist > passDistanceThreshold && (dist - prevMin) >= passDistanceThreshold) {
                markOpportunityPassed(proposal.key)
                passed.add(proposal.key)
            }
        }
        return passed
    }

    /**
     * Marks a pending proposal as passed so late owner approvals save an online-only todo
     * without backtracking the journey.
     */
    @Synchronized
    fun markOpportunityPassed(key: ProposalKey): OpportunisticProposal? {
        val existing = proposalsByKey[key] ?: return null
        if (existing.status != ProposalStatus.PENDING) return existing
        val expired = existing.copy(status = ProposalStatus.EXPIRED_PASSED)
        proposalsByKey[key] = expired
        closestDistanceByKey.remove(key)
        if (pendingByOwner[key.ownerUuid] == key) {
            pendingByOwner.remove(key.ownerUuid)
        }
        return expired
    }

    /**
     * Processes a chat/in-game confirmation reply strictly bound to `(proposalId, ownerUuid, worldId)`
     * and stop generation. Strangers and stale replies are rejected without mutating state.
     */
    @Synchronized
    @JvmOverloads
    fun handleOwnerReply(
        proposalId: String,
        senderUuid: String,
        worldId: String,
        boundOwnerUuid: String?,
        approve: Boolean,
        currentTick: Long,
        stopped: Boolean = false,
        currentStopGeneration: Long = 0L
    ): ConfirmResult {
        if (stopped) {
            onOwnerStop(currentTick)
            return ConfirmResult(false, ProposalOutcomeCode.STOP_LOCKED, "Owner stop-lock active", null, null)
        }
        if (boundOwnerUuid.isNullOrBlank() || senderUuid.isBlank() || senderUuid.trim() != boundOwnerUuid.trim()) {
            return ConfirmResult(
                false,
                ProposalOutcomeCode.UNAUTHORIZED_SENDER,
                "Rejected proposal reply from unbound sender",
                null,
                null
            )
        }
        if (proposalId.isBlank() || worldId.isBlank()) {
            return ConfirmResult(false, ProposalOutcomeCode.INVALID_INPUT, "proposalId and worldId are required", null, null)
        }

        val key = ProposalKey(proposalId.trim(), senderUuid.trim(), worldId.trim())
        val existing = proposalsByKey[key]
        if (existing == null) {
            val pendingKey = pendingByOwner[senderUuid.trim()]
            if (pendingKey != null) {
                if (pendingKey.worldId != key.worldId) {
                    return ConfirmResult(
                        false,
                        ProposalOutcomeCode.WRONG_WORLD,
                        "Reply world '${key.worldId}' does not match pending proposal world '${pendingKey.worldId}'",
                        null,
                        null
                    )
                }
                return ConfirmResult(
                    false,
                    ProposalOutcomeCode.WRONG_PROPOSAL,
                    "Reply proposal '${key.proposalId}' does not match active pending proposal '${pendingKey.proposalId}'",
                    null,
                    null
                )
            }
            return ConfirmResult(false, ProposalOutcomeCode.NO_PENDING_PROPOSAL, "No matching proposal found", null, null)
        }

        if (currentStopGeneration != existing.stopGeneration) {
            return ConfirmResult(
                false,
                ProposalOutcomeCode.STOP_LOCKED,
                "Proposal '${existing.key.proposalId}' stopGeneration (${existing.stopGeneration}) does not match current ($currentStopGeneration)",
                existing,
                null
            )
        }

        if (existing.status == ProposalStatus.EXPIRED_PASSED) {
            if (!approve) {
                return ConfirmResult(
                    false,
                    ProposalOutcomeCode.ALREADY_DECIDED,
                    "Opportunity already passed; reply declined",
                    existing,
                    null
                )
            }
            val todo = saveOnlineOnlyTodoLocked(existing, currentTick)
            return ConfirmResult(
                false,
                ProposalOutcomeCode.LATE_REPLY_SAVED_ONLINE_TODO,
                "Opportunity already passed; saved as online-only todo without backtracking",
                existing,
                todo
            )
        }

        if (existing.status != ProposalStatus.PENDING) {
            return ConfirmResult(
                false,
                ProposalOutcomeCode.ALREADY_DECIDED,
                "Proposal '${existing.key.proposalId}' already in status ${existing.status}",
                existing,
                null
            )
        }

        val activePendingKey = pendingByOwner[key.ownerUuid]
        if (activePendingKey != key) {
            return ConfirmResult(
                false,
                ProposalOutcomeCode.WRONG_PROPOSAL,
                "Reply does not match owner's active pending proposal",
                null,
                null
            )
        }

        if (currentTick > existing.expiresAtTick) {
            val expired = existing.copy(status = ProposalStatus.EXPIRED_PASSED)
            proposalsByKey[key] = expired
            closestDistanceByKey.remove(key)
            pendingByOwner.remove(key.ownerUuid)
            if (!approve) {
                return ConfirmResult(
                    false,
                    ProposalOutcomeCode.ALREADY_DECIDED,
                    "Opportunity expired before reply; declined",
                    expired,
                    null
                )
            }
            val todo = saveOnlineOnlyTodoLocked(expired, currentTick)
            return ConfirmResult(
                false,
                ProposalOutcomeCode.LATE_REPLY_SAVED_ONLINE_TODO,
                "Opportunity expired before reply; saved as online-only todo without backtracking",
                expired,
                todo
            )
        }

        if (!approve) {
            val rejected = existing.copy(status = ProposalStatus.REJECTED)
            proposalsByKey[key] = rejected
            closestDistanceByKey.remove(key)
            pendingByOwner.remove(key.ownerUuid)
            return ConfirmResult(true, ProposalOutcomeCode.OK, "Proposal rejected by bound owner", rejected, null)
        }

        val journey = journeys[existing.journeyId] ?: beginJourney(existing.journeyId, DEFAULT_DETOUR_BUDGET_TICKS)
        if (journey.detoursUsed >= MAX_DETOURS_PER_JOURNEY) {
            val rejected = existing.copy(status = ProposalStatus.REJECTED)
            proposalsByKey[key] = rejected
            closestDistanceByKey.remove(key)
            pendingByOwner.remove(key.ownerUuid)
            return ConfirmResult(
                false,
                ProposalOutcomeCode.DETOUR_LIMIT_REACHED,
                "Journey '${existing.journeyId}' already used its opportunistic detour",
                rejected,
                null
            )
        }
        if (journey.budgetRemainingTicks <= 0) {
            val rejected = existing.copy(status = ProposalStatus.REJECTED)
            proposalsByKey[key] = rejected
            closestDistanceByKey.remove(key)
            pendingByOwner.remove(key.ownerUuid)
            return ConfirmResult(
                false,
                ProposalOutcomeCode.BUDGET_EXHAUSTED,
                "Journey '${existing.journeyId}' detour budget exhausted",
                rejected,
                null
            )
        }

        val approved = existing.copy(status = ProposalStatus.APPROVED)
        proposalsByKey[key] = approved
        closestDistanceByKey.remove(key)
        pendingByOwner.remove(key.ownerUuid)
        val cappedRemaining = minOf(journey.budgetRemainingTicks, approved.detourBudgetTicks)
        journeys[existing.journeyId] = journey.copy(
            detoursUsed = journey.detoursUsed + 1,
            budgetRemainingTicks = cappedRemaining,
            activeDetourProposalId = key.proposalId
        )
        return ConfirmResult(true, ProposalOutcomeCode.OK, "Proposal approved by bound owner", approved, null)
    }

    /**
     * Advances and deducts from a journey's non-refreshable opportunistic detour budget.
     */
    @Synchronized
    @JvmOverloads
    fun tickActiveDetour(
        journeyId: String,
        ticksElapsed: Int = 1,
        stopped: Boolean = false
    ): DetourTickResult {
        val journey = journeys[journeyId]
            ?: return DetourTickResult(false, ProposalOutcomeCode.NO_PENDING_PROPOSAL, 0, "Unknown journey '$journeyId'")
        if (stopped) {
            journeys[journeyId] = journey.copy(activeDetourProposalId = null)
            return DetourTickResult(
                false,
                ProposalOutcomeCode.STOP_LOCKED,
                journey.budgetRemainingTicks,
                "Detour yielded immediately to owner stop-lock"
            )
        }
        val deduct = ticksElapsed.coerceAtLeast(0)
        val remaining = (journey.budgetRemainingTicks - deduct).coerceAtLeast(0)
        val updated = journey.copy(
            budgetRemainingTicks = remaining,
            activeDetourProposalId = if (remaining <= 0) null else journey.activeDetourProposalId
        )
        journeys[journeyId] = updated
        return if (remaining <= 0) {
            DetourTickResult(false, ProposalOutcomeCode.BUDGET_EXHAUSTED, 0, "Opportunistic detour budget exhausted")
        } else {
            DetourTickResult(true, ProposalOutcomeCode.OK, remaining, "Detour active (remaining=$remaining)")
        }
    }

    /**
     * Ends an active detour after completion/abort without refunding spent budget or detour count.
     */
    @Synchronized
    fun finishActiveDetour(journeyId: String) {
        val journey = journeys[journeyId] ?: return
        journeys[journeyId] = journey.copy(activeDetourProposalId = null)
    }

    /**
     * Marks any still-pending proposals belonging to a finished journey as passed.
     */
    @Synchronized
    fun endJourney(journeyId: String) {
        val iterator = proposalsByKey.entries.iterator()
        while (iterator.hasNext()) {
            val entry = iterator.next()
            val p = entry.value
            if (p.journeyId == journeyId && p.status == ProposalStatus.PENDING) {
                entry.setValue(p.copy(status = ProposalStatus.EXPIRED_PASSED))
                closestDistanceByKey.remove(p.key)
                if (pendingByOwner[p.key.ownerUuid] == p.key) {
                    pendingByOwner.remove(p.key.ownerUuid)
                }
            }
        }
        val journey = journeys[journeyId] ?: return
        journeys[journeyId] = journey.copy(activeDetourProposalId = null)
    }

    /**
     * Immediately yields to owner stop-lock: cancels all pending proposals and clears active detours
     * without resetting spent detour counts or remaining budgets.
     */
    @Synchronized
    fun onOwnerStop(stoppedAtTick: Long): List<ProposalKey> {
        val cancelled = ArrayList<ProposalKey>()
        for ((key, proposal) in proposalsByKey) {
            if (proposal.status == ProposalStatus.PENDING) {
                proposalsByKey[key] = proposal.copy(status = ProposalStatus.CANCELLED_BY_STOP)
                closestDistanceByKey.remove(key)
                cancelled.add(key)
            }
        }
        pendingByOwner.clear()
        for ((journeyId, journey) in journeys) {
            if (journey.activeDetourProposalId != null) {
                journeys[journeyId] = journey.copy(activeDetourProposalId = null)
            }
        }
        return cancelled
    }

    @Synchronized
    fun listOnlineOnlyTodos(): List<OnlineOnlyTodo> = onlineOnlyTodos.values.toList()

    /**
     * Clears session-bound online-only todos (invoked on disconnect).
     */
    @Synchronized
    fun clearOnlineOnlyTodos() {
        onlineOnlyTodos.clear()
    }

    private fun saveOnlineOnlyTodoLocked(proposal: OpportunisticProposal, currentTick: Long): OnlineOnlyTodo {
        val existing = onlineOnlyTodos[proposal.key]
        if (existing != null) return existing
        val todo = OnlineOnlyTodo(
            proposalKey = proposal.key,
            journeyId = proposal.journeyId,
            summary = proposal.summary,
            targetPos = proposal.targetPos,
            steps = proposal.steps,
            savedAtTick = currentTick
        )
        onlineOnlyTodos[proposal.key] = todo
        return todo
    }

    private fun trimProposalHistoryLocked() {
        if (proposalsByKey.size <= MAX_RETAINED_PROPOSALS) return
        val iterator = proposalsByKey.entries.iterator()
        while (proposalsByKey.size > MAX_RETAINED_PROPOSALS && iterator.hasNext()) {
            val entry = iterator.next()
            if (entry.value.status != ProposalStatus.PENDING) {
                iterator.remove()
            }
        }
    }

    companion object {
        const val DEFAULT_DETOUR_BUDGET_TICKS: Int = 600
        const val MAX_DETOURS_PER_JOURNEY: Int = 1
        const val DEFAULT_PASS_DISTANCE_BLOCKS: Double = 6.0
        private const val MAX_RETAINED_PROPOSALS: Int = 128
    }
}
