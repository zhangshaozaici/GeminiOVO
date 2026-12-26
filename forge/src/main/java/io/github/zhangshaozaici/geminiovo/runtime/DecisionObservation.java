package io.github.zhangshaozaici.geminiovo.runtime;

import io.github.zhangshaozaici.geminiovo.control.ActionControl.JobQuerySnapshot;
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.JobStatus;
import io.github.zhangshaozaici.geminiovo.planning.ItemMatcher;
import javax.annotation.Nullable;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.TreeSet;

/** Project one published job. The current scene must never supply another job's receipt or versions. */
public final class DecisionObservation {
    private DecisionObservation() {}

    @Nullable
    static String supplyItem(@Nullable JobQuerySnapshot snapshot) {
        var supply = snapshot == null ? null : snapshot.receipt().supply();
        if (supply == null || ItemMatcher.isTagSpec(supply.item())) return null;
        return supply.item();
    }

    static Map<String, Object> jobIdentity(JobQuerySnapshot snapshot) {
        var identity = new LinkedHashMap<String, Object>();
        identity.put("job_id", snapshot.jobId());
        identity.put("plan_rev", snapshot.planRev());
        identity.put("receipt_version", snapshot.receiptVersion());
        identity.put("captured_at_tick", snapshot.capturedAtTick());
        identity.put("status", snapshot.status().wire());
        if (snapshot.pauseReason() != null) identity.put("pause_reason", snapshot.pauseReason().wire());
        return identity;
    }

    public static Map<String, Object> read(@Nullable String requested, @Nullable JobQuerySnapshot snapshot,
                                           boolean readable) {
        return read(requested, snapshot, readable, Set.of(), null);
    }

    public static Map<String, Object> read(@Nullable String requested, @Nullable JobQuerySnapshot snapshot,
                                           boolean readable, Set<String> watch, @Nullable Map<String, Integer> mainCounts) {
        var out = new LinkedHashMap<String, Object>();
        var input = readable && snapshot != null && (requested == null || requested.equals(snapshot.jobId()))
            ? snapshot.decision() : null;
        var objective = input == null ? null : input.objective();
        var items = new TreeSet<>(watch);
        String supply = input != null ? supplyItem(snapshot) : null;
        if (supply != null) items.add(supply);
        if (objective != null) items.addAll(objective.inventory().keySet());
        var requirements = input == null ? null : input.requirements();
        if (requirements != null) items.addAll(requirements.getFixed().getItems().keySet());
        var step = input == null ? null : input.step();
        if (step != null && step.itemId() != null && !step.itemId().isBlank()) items.add(step.itemId());
        if (!items.isEmpty()) {
            if (mainCounts == null) out.put("inventory_state", "unknown");
            else {
                var selected = new LinkedHashMap<String, Integer>();
                for (String item : items) selected.put(item, mainCounts.getOrDefault(item, 0));
                out.put("inventory_counts", selected);
                out.put("inventory_state", selected.values().stream().allMatch(n -> n == 0) ? "empty" : "known");
            }
        }
        out.put("selection", requested != null ? "explicit" : snapshot == null ? "idle"
            : snapshot.status().isSettled() ? "settled" : "active");
        if (snapshot == null || requested != null && !requested.equals(snapshot.jobId())) {
            out.put("job_state", requested == null ? "empty" : "stale");
            return out;
        }
        out.put("job_state", readable ? "known" : "unreadable");
        if (!readable) {
            out.put("job", jobIdentity(snapshot));
            return out;
        }
        var job = ServerRuntime.buildPlanQuerySummary(snapshot, snapshot.receiptVersion());
        var receipt = snapshot.receipt();
        job.put("effects", receipt.effects().wire());
        if (receipt.takenCount() > 0) job.put("taken_count", receipt.takenCount());
        if (receipt.putCount() > 0) job.put("put_count", receipt.putCount());
        if (receipt.droppedCount() > 0) job.put("dropped_count", receipt.droppedCount());
        if (receipt.deficitCount() > 0) job.put("deficit_count", receipt.deficitCount());
        if (receipt.pendingUnknownCount() > 0 || receipt.deliveredCount() > 0) {
            // The ledger can settle before a planner transition. Never infer an order quantity from a drop.
            job.putIfAbsent("delivery", Map.of("received", receipt.deliveredCount(),
                "pending", receipt.pendingUnknownCount()));
        }
        if (job.get("blocking_ops") instanceof List<?> operations) {
            for (Object operation : operations) {
                if (operation instanceof Map<?, ?> fields) fields.remove("reason");
            }
        }
        if (snapshot.balance() != null) {
            job.put("remaining_break_budget", snapshot.balance().remainingBreak());
            job.put("remaining_place_budget", snapshot.balance().remainingPlace());
        }
        if (input != null) {
            job.put("remaining_steps", input.remainingSteps());
            job.put("remaining_ticks", input.remainingTicks());
            if (input.historyTruncated()) job.put("history_truncated", true);
            if (snapshot.status().isSettled() && snapshot.status() != JobStatus.COMPLETED) {
                job.put("attempts", input.attempts());
                job.put("options", options(snapshot));
            }
        }
        if (step != null && !job.containsKey("step_input")) {
            var current = new LinkedHashMap<String, Object>();
            current.put("type", step.type());
            current.put("started", input.started());
            if (step.itemId() != null) current.put("item_id", step.itemId());
            if (step.itemTag() != null) current.put("item_tag", step.itemTag());
            if (step.count() != null) current.put("count", step.count());
            if (step.targetPos() != null) current.put("pos", ServerRuntime.posToMap(step.targetPos()));
            if (step.hand() != null) current.put("hand", step.hand());
            if (step.ticks() != null) current.put("ticks", step.ticks());
            job.put("step", current);
        }
        if (requirements != null) job.put("requirements", requirements.fields());
        var needed = objective != null ? objective.inventory()
            : requirements != null ? requirements.getFixed().getItems() : Map.<String, Integer>of();
        if (mainCounts != null && !needed.isEmpty()) {
            var missing = new LinkedHashMap<String, Integer>();
            needed.forEach((id, count) -> {
                int difference = count - mainCounts.getOrDefault(id, 0);
                if (difference > 0) missing.put(id, difference);
            });
            job.put("inventory_gap", missing);
        }
        if (objective != null) {
            var facts = new LinkedHashMap<String, Object>();
            if (!objective.inventory().isEmpty()) facts.put("inventory", objective.inventory());
            if (objective.mainHand() != null) facts.put("main_hand", objective.mainHand());
            if (objective.position() != null) facts.put("position", ServerRuntime.posToMap(objective.position()));
            facts.put("allow_craft", objective.allowCraft());
            facts.put("pickup_radius", objective.pickupRadius());
            job.put("objective", facts);
        }
        for (String key : List.of("ok", "detail_mode", "detail", "position_sets")) job.remove(key);
        job.values().removeIf(v -> v == null || v instanceof List<?> list && list.isEmpty());
        out.put("job", job);
        return out;
    }

    private static List<String> options(JobQuerySnapshot snapshot) {
        if (snapshot.receipt().hasUnresolvedEffects()) return List.of("inspect_receipt", "verify_current_facts");
        if (snapshot.pauseReason() == null) return List.of("inspect_receipt", "revise_goal");
        return switch (snapshot.pauseReason()) {
            case INSUFFICIENT_STOCK -> List.of("replenish", "revise_goal");
            case BUDGET_EXHAUSTED -> List.of("review_budget", "revise_goal");
            case PROTECTION_DENIED, DANGER_RETREAT -> List.of("ask_owner", "avoid_target");
            case OWNER_STOPPED, DIRECTION_CHANGED, WORLD_INTERRUPTED -> List.of("await_new_instruction");
            case UNKNOWN_EFFECTS, DELIVERY_UNCONFIRMED -> List.of("inspect_receipt", "verify_current_facts");
            default -> List.of("inspect_obstacle", "revise_goal");
        };
    }
}
