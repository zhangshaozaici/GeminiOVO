package io.github.zhangshaozaici.geminiovo.planning

import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanStepDto
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PauseReason

/** Unissued, explicit inputs only. Does not read future conditions or claim path / recipe costs. */
class PlanDemand private constructor(val fixed: Cost, val upper: Cost) {
    class Cost internal constructor(private val loops: MutableSet<String> = mutableSetOf()) {
        var steps = 0
            private set
        var breaks = 0
            private set
        var places = 0
            private set
        private val amounts = sortedMapOf<String, Int>()
        val items: Map<String, Int> get() = amounts

        // Nested loops are priced arithmetically, never expanded to count their actions.
        private fun add(old: Int, amount: Int, times: Int) =
            (old + amount.toLong() * times).coerceAtMost(Int.MAX_VALUE.toLong()).toInt()

        internal fun count(plan: PlanState, stepsLeft: List<PlanStepDto>, upper: Boolean, times: Int = 1) {
            for (step in stepsLeft) {
                val optional = step.ensureBlock() || step.onFail == "skip" || step.skipIfAir == true
                if (step.type == "loop") {
                    // Iteration counts are keyed by id for the whole job. A partly expanded
                    // parent may contain another reference to the same inner loop.
                    if (!loops.add(step.id)) continue
                    val remaining = PlanEngine.loopLimit(plan, step) - (plan.loopIterations[step.id] ?: 0)
                    if (remaining > 0 && (upper || step.condition.isNullOrBlank())) {
                        val n = remaining
                        steps = add(steps, 1, n)
                        count(plan, step.bodySteps, upper, n)
                    }
                    continue
                }
                steps = add(steps, 1, times)
                when (step.type) {
                    "branch" -> {
                        val a = Cost(loops).also { it.count(plan, step.thenSteps, upper, times) }
                        val b = Cost(loops).also { it.count(plan, step.elseSteps, upper, times) }
                        fun bound(x: Int, y: Int) = if (upper) maxOf(x, y) else minOf(x, y)
                        this.steps = add(this.steps, bound(a.steps, b.steps), 1)
                        breaks = add(breaks, bound(a.breaks, b.breaks), 1)
                        places = add(places, bound(a.places, b.places), 1)
                        for (id in a.items.keys + b.items.keys) {
                            val needed = bound(a.items[id] ?: 0, b.items[id] ?: 0)
                            if (needed > 0) amounts[id] = add(amounts[id] ?: 0, needed, 1)
                        }
                    }
                    "break_block" -> if (upper || !optional) breaks = add(breaks, 1, times)
                    "use_block" -> if (upper && step.leftClickBlock()) breaks = add(breaks, 1, times)
                    "harvest_blocks" -> if (upper) breaks = add(breaks, step.maxBlocks ?: 1, times)
                    "drop_item", "deliver_to_owner", "transfer_item" -> {
                        val id = step.itemId
                        if (outgoing(step) && !id.isNullOrBlank() && !ItemMatcher.isTagSpec(id)
                            && step.fromStepRef == null && (upper || !PlanEngine.shouldAllowPartial(step))) {
                            amounts[id] = add(amounts[id] ?: 0, step.count ?: 1, times)
                        }
                    }
                    "place_block" -> if (upper || !optional) {
                        places = add(places, 1, times)
                        val id = step.itemId
                        if (!id.isNullOrBlank() && step.fromStepRef == null && step.hand != "off_hand")
                            amounts[id] = add(amounts[id] ?: 0, 1, times)
                    }
                }
            }
        }

        fun fields(): Map<String, Any> = buildMap {
            put("steps", steps)
            if (breaks > 0) put("breaks", breaks)
            if (places > 0) put("places", places)
            if (items.isNotEmpty()) put("items", items)
        }
    }

    fun fields(): Map<String, Any> = buildMap {
        val base = fixed.fields()
        put("fixed", base)
        val ceiling = upper.fields()
        if (ceiling != base) put("upper", ceiling)
    }

    companion object {
        private fun outgoing(step: PlanStepDto) = step.type == "drop_item" || step.type == "deliver_to_owner" ||
            step.type == "transfer_item" && step.direction?.trim().equals("put", ignoreCase = true)

        @JvmStatic fun remaining(state: PlanState): PlanDemand? {
            val next = state.stepIndex + if (state.stepStarted) 1 else 0
            if (state.objective != null || next >= state.steps.size) return null
            val tail = state.steps.subList(next, state.steps.size)
            return PlanDemand(Cost().also { it.count(state, tail, false) }, Cost().also { it.count(state, tail, true) })
        }

        fun check(state: PlanState, input: PlanTickInput): PlanDecision.Pause? {
            val tail = state.steps.subList(state.stepIndex, state.steps.size)
            val fixed = Cost().also { it.count(state, tail, false) }
            fun short(name: String, required: Int, available: Int) =
                "$name required=$required available=$available deficit=${required.toLong() - available}"
            fun editBudget(name: String, required: Int, authorized: Int, balance: Int, rule: String): PlanDecision.Pause? {
                val left = (if (input.activeJobId == null) authorized else minOf(authorized, balance)).coerceAtLeast(0)
                // A positive edit cap permits an ordered prefix. A smaller live balance
                // cannot fund that prefix, and zero authorization permits no mandatory edit.
                if (required <= left || left > 0 && left == authorized) return null
                return PlanDecision.Pause(PauseReason.BUDGET_EXHAUSTED, short(name, required, left), rule)
            }
            val limits = state.budget
            val stepsLeft = limits.maxSteps - state.executedActionCount
            if (limits.maxSteps > 0 && fixed.steps > stepsLeft) return PlanDecision.Pause(PauseReason.BUDGET_EXHAUSTED,
                short("max_steps", fixed.steps, stepsLeft), "budget_steps_exhausted")
            // A passive wait issues no input. Recheck the tail after it wakes,
            // before any action can consume inventory or edit the world.
            if (tail.first().type == "wait") return null
            editBudget("break_budget", fixed.breaks, limits.breakBudget - state.breakBudgetUsed,
                input.remainingBreakBudget, "budget_break_exhausted")?.let { return it }
            editBudget("place_budget", fixed.places, limits.placeBudget - state.placeBudgetUsed,
                input.remainingPlaceBudget, "budget_place_exhausted")?.let { return it }

            // Only commit stock for a deterministic prefix. A pickup, wait, menu, branch or
            // other action may change the supply. Recheck at the next settled boundary.
            val stock = input.mainInventoryCounts ?: input.companionInventoryCounts.takeIf { it.isNotEmpty() } ?: return null
            val prefix = tail.takeWhile {
                it.fromStepRef == null && (it.type == "place_block" && !it.ensureBlock() ||
                    outgoing(it) && !PlanEngine.shouldAllowPartial(it) || it.type == "select_hotbar" || it.type == "look_at")
            }
            if (prefix.isEmpty()) return null
            val needs = if (prefix.size == tail.size) fixed else Cost().also { it.count(state, prefix, false) }
            for ((id, required) in needs.items) {
                val available = stock[id] ?: 0
                // The executor must first distinguish occupied / protected targets from an empty hand.
                if (input.mainInventoryCounts == null && available == 0 && tail.first().itemId == id) continue
                if (required > available) return PlanDecision.Pause(PauseReason.INSUFFICIENT_STOCK,
                    short(id, required, available), "insufficient_stock_${tail.first().id}")
            }
            return null
        }
    }
}
