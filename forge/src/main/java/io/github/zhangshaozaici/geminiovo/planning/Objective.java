package io.github.zhangshaozaici.geminiovo.planning;

import io.github.zhangshaozaici.geminiovo.model.BlockPosDto;
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PauseReason;
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanStepDto;
import java.util.*;

/** Immutable desired facts. No live inventory, level or recipe can enter PlanEngine. */
public record Objective(Map<String, Integer> inventory, String mainHand, BlockPosDto position,
                        boolean allowCraft, int pickupRadius, String dimension) {
    public Objective {
        var goals = new TreeMap<>(inventory);
        if (mainHand != null) goals.putIfAbsent(mainHand, 1);
        inventory = Collections.unmodifiableMap(goals);
    }

    public record Advice(PlanStepDto step, PauseReason blocker, String detail, boolean satisfied) {
        public static Advice ready() { return new Advice(null, null, "Objective verified", true); }
        public static Advice waiting(String reason) { return new Advice(null, null, reason, false); }
        public static Advice blocked(PauseReason reason, String detail) { return new Advice(null, reason, detail, false); }
    }

    public boolean supplied(Map<String, Integer> stock) {
        return inventory.entrySet().stream().allMatch(e -> stock.getOrDefault(e.getKey(), 0) >= e.getValue());
    }
}
