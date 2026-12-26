package io.github.zhangshaozaici.geminiovo.planning;

import java.util.*;

/**
 * Regress the desired multiset through available transformations. Every ingredient slot consumes
 * one unit. The first executable operation is returned only after the whole demand is feasible.
 * A pickup can be used once per item in a hypothetical plan. Actual gains are always re-observed.
 */
public final class SupplySearch {
    public record Rule(String id, String output, int yieldCount, List<List<String>> slots, boolean table) {}
    public record Choice(String recipe, String output, boolean needsTable, int operations, Map<String, Integer> inputs, int pickupTarget) {}
    private record Need(Map<String, Integer> items, Set<String> pickups) {}
    private final Map<String, List<Rule>> rules;
    private final Map<String, Integer> stock, drops;
    private final Map<Need, Integer> visited = new HashMap<>();
    private final boolean tables;
    private final Map<String, Boolean> direct = new HashMap<>();
    private int remaining = 2048;
    private String blocker = "no feasible supply";
    private boolean exhausted;

    public SupplySearch(Map<String, List<Rule>> rules, Map<String, Integer> stock,
                        Map<String, Integer> drops, boolean tables) {
        this.rules = rules;
        this.stock = stock;
        this.drops = drops;
        this.tables = tables;
    }

    public boolean exhausted() { return exhausted; }
    public String blocker() { return exhausted ? "dependency search limit reached" : blocker; }

    public Choice solve(Map<String, Integer> desired, int budget) {
        return search(new Need(new TreeMap<>(desired), Set.of()), Math.min(32, budget), 0, false);
    }

    private Choice search(Need need, int limit, int depth, boolean table) {
        if (--remaining < 0 || depth >= limit) { exhausted = true; return null; }
        Integer prior = visited.get(need);
        if (prior != null && prior <= depth) return null;
        visited.put(need, depth);
        for (var entry : need.items.entrySet()) {
            String item = entry.getKey();
            int deficit = entry.getValue() - stock.getOrDefault(item, 0);
            if (deficit <= 0) continue;
            blocker = "missing " + deficit + " x " + item;
            int found = drops.getOrDefault(item, 0);
            if (found > 0 && !need.pickups.contains(item)) {
                var taken = new HashSet<>(need.pickups);
                taken.add(item);
                var next = new Need(reduce(need.items, item, found), taken);
                if (covered(next)) {
                    // Counted collection takes an absolute main-inventory target. Other planned
                    // sources may cover part of the deficit, and spare piles are not required.
                    int target = stock.getOrDefault(item, 0) + Math.min(found, deficit);
                    return new Choice(null, item, table, depth + 1, Map.of(), target);
                }
                Choice choice = search(next, limit, depth + 1, table);
                if (choice != null) return choice;
            }
            List<Rule> candidates = rules.getOrDefault(item, List.of());
            // Prefer a batch that can finish this deficit now, irrespective of registry order.
            // The hint only orders alternatives. Slot assignment still has to succeed.
            for (int pass = 0; pass < (candidates.size() > 1 ? 2 : 1); pass++) {
                for (Rule rule : candidates) {
                    if (--remaining < 0) { exhausted = true; return null; }
                    if (!tables && rule.table) continue;
                    if (candidates.size() > 1) {
                        boolean directBatch = rule.yieldCount >= deficit && rule.slots.stream()
                            .allMatch(slot -> slot.stream().anyMatch(id ->
                                stock.getOrDefault(id, 0) > need.items.getOrDefault(id, 0)));
                        if (directBatch != (pass == 0)) continue;
                    }
                    var before = new Need(reduce(need.items, item, rule.yieldCount), need.pickups);
                    Choice choice = ingredients(rule, 0, before, limit, depth, table || rule.table, before.items);
                    if (choice != null) return choice;
                }
            }
            return null;
        }
        return null;
    }

    private Choice ingredients(Rule rule, int index, Need need, int limit, int depth, boolean table, Map<String, Integer> reserved) {
        if (--remaining < 0) { exhausted = true; return null; }
        if (index == rule.slots.size()) {
            if (covered(need)) {
                var inputs = new HashMap<String, Integer>();
                need.items.forEach((id, count) -> {
                    int used = count - reserved.getOrDefault(id, 0);
                    if (used > 0) inputs.put(id, used);
                });
                return new Choice(rule.id, rule.output, table, depth + 1, Map.copyOf(inputs), 0);
            }
            return search(need, limit, depth + 1, table);
        }
        // Prefer real stock, then alternatives that have a known producer or visible supply.
        for (int pass = 0; pass < 3; pass++) {
            for (String item : rule.slots.get(index)) {
                if (--remaining < 0) { exhausted = true; return null; }
                boolean available = stock.getOrDefault(item, 0) > need.items.getOrDefault(item, 0);
                if (pass != (available ? 0 : directlyAvailable(item) ? 1 : 2)) continue;
                if (!available && !rules.containsKey(item) && !drops.containsKey(item)) {
                    blocker = "missing ingredient " + item + " for " + rule.id;
                    continue;
                }
                var items = new TreeMap<>(need.items);
                items.merge(item, 1, Integer::sum);
                Choice choice = ingredients(rule, index + 1, new Need(items, need.pickups), limit, depth, table, reserved);
                if (choice != null) return choice;
            }
        }
        return null;
    }

    // Ordering hint only. The multiset check below still accounts for repeated slots and reservations.
    private boolean directlyAvailable(String item) {
        if (drops.containsKey(item)) return true;
        return direct.computeIfAbsent(item, key -> {
            for (Rule rule : rules.getOrDefault(key, List.of())) {
                if (--remaining < 0) return false;
                if ((!rule.table || tables) && rule.slots.stream().allMatch(slot ->
                    slot.stream().anyMatch(id -> stock.containsKey(id) || drops.containsKey(id)))) return true;
            }
            return false;
        });
    }

    private boolean covered(Need need) {
        for (var entry : need.items.entrySet())
            if (entry.getValue() > stock.getOrDefault(entry.getKey(), 0)) return false;
        return true;
    }

    private static Map<String, Integer> reduce(Map<String, Integer> demand, String item, int count) {
        var result = new TreeMap<>(demand);
        if (result.get(item) <= count) result.remove(item);
        else result.merge(item, -count, Integer::sum);
        return result;
    }
}
