package io.github.zhangshaozaici.geminiovo.control;

import io.github.zhangshaozaici.geminiovo.action.ActionExecutor;
import io.github.zhangshaozaici.geminiovo.action.ActionRegistry;
import io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer;
import io.github.zhangshaozaici.geminiovo.evidence.PacketEvidenceBus;
import io.github.zhangshaozaici.geminiovo.interaction.RecipeLookup;
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto;
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PauseReason;
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanStepDto;
import io.github.zhangshaozaici.geminiovo.planning.Objective;
import io.github.zhangshaozaici.geminiovo.planning.Objective.Advice;
import io.github.zhangshaozaici.geminiovo.planning.PlanState;
import io.github.zhangshaozaici.geminiovo.planning.SupplySearch;
import io.github.zhangshaozaici.geminiovo.planning.SupplySearch.Rule;
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.world.entity.item.ItemEntity;
import net.minecraft.world.level.entity.EntityTypeTest;
import net.minecraft.world.item.crafting.*;
import java.util.*;

/** Server-thread adapter. Only revisits the objective at a settled action boundary. */
final class ObjectiveController {
    private RecipeManager epoch;
    private Iterator<CraftingRecipe> pending;
    private final Map<String, List<Rule>> rules = new HashMap<>();
    private long lastSlice = Long.MIN_VALUE;

    void invalidate() {
        epoch = null;
        pending = null;
        rules.clear();
    }

    private boolean index(ServerLevel level, long tick) {
        var manager = level.getRecipeManager();
        if (manager != epoch) {
            invalidate();
            pending = manager.getAllRecipesFor(RecipeType.CRAFTING).iterator();
            epoch = manager;
        }
        if (pending == null) return true;
        if (lastSlice == tick) return false;
        lastSlice = tick;
        long start = System.nanoTime();
        for (int n = 0; n < 192 && pending.hasNext(); n++) {
            var recipe = pending.next();
            if (!recipe.isSpecial()) {
                var out = recipe.getResultItem(level.registryAccess());
                if (!out.isEmpty() && !out.hasTag()) {
                    String id = PacketEvidenceBus.itemIdOf(out);
                    var slots = ingredients(recipe);
                    if (!slots.isEmpty()) {
                        rules.computeIfAbsent(id, ignored -> new ArrayList<>()).add(new Rule(
                            recipe.getId().toString(), id, out.getCount(), slots, !recipe.canCraftInDimensions(2, 2)));
                    }
                }
            }
            if (System.nanoTime() - start >= 1_000_000L) break;
        }
        if (pending.hasNext()) return false;
        pending = null;
        return true;
    }

    private static List<List<String>> ingredients(CraftingRecipe recipe) {
        List<List<String>> slots = new ArrayList<>();
        for (var ingredient : recipe.getIngredients()) {
            if (ingredient.isEmpty()) continue;
            if (!ingredient.isSimple() || slots.size() == 9) return List.of();
            var candidates = ingredient.getItems();
            if (candidates.length == 0 || candidates.length > 128) return List.of();
            var ids = new TreeSet<String>();
            for (var candidate : candidates) {
                if (candidate.isEmpty() || candidate.hasTag() || candidate.hasCraftingRemainingItem()) return List.of();
                ids.add(PacketEvidenceBus.itemIdOf(candidate));
            }
            slots.add(List.copyOf(ids));
        }
        return List.copyOf(slots);
    }

    private record Attempt(Map<String, Integer> stock, String hand, BlockPosDto pos, String operation) {}
    static final class Memory {
        private final Set<Attempt> tried = new HashSet<>();
        private final Set<String> missed = new HashSet<>();
        private String pickup;
        private int priorCount;
    }

    Advice decide(PlanState state, Memory memory, CompanionPlayer player, ServerLevel level,
                  Map<String, Integer> stock, AccessPolicy policy, long tick) {
        Objective goal = state.getObjective();
        if (!Objects.equals(goal.dimension(), AccessPolicy.dimensionIdOf(level)))
            return Advice.blocked(PauseReason.WORLD_INTERRUPTED, "Objective dimension changed");
        if (player.isSleeping()) return Advice.waiting("Waiting to wake");
        BlockPosDto pos = BlockPosDto.from(player.blockPosition());
        String held = player.getMainHandItem().isEmpty() ? "" : PacketEvidenceBus.itemIdOf(player.getMainHandItem());
        if (memory.pickup != null) {
            if (stock.getOrDefault(memory.pickup, 0) <= memory.priorCount) memory.missed.add(memory.pickup);
            memory.pickup = null;
        }
        int left = state.getBudget().maxSteps() - state.getExecutedActionCount();
        boolean equip = goal.mainHand() != null && !goal.mainHand().equals(held);
        boolean travel = goal.position() != null && !goal.position().equals(pos);
        int supplyBudget = left - (equip ? 1 : 0) - (travel ? 1 : 0);
        if (supplyBudget < 0 || (!goal.supplied(stock) && supplyBudget == 0))
            return Advice.blocked(PauseReason.BUDGET_EXHAUSTED, "Not enough actions for remaining conditions");
        String type, item = null, recipe = null;
        BlockPosDto target = null;
        Integer radius = null, count = null;
        Map<String, Object> extras = Map.of();
        if (!goal.supplied(stock)) {
            if (goal.allowCraft() && !index(level, tick)) return Advice.waiting("Indexing available recipes");
            var drops = new HashMap<String, Integer>();
            int r = goal.pickupRadius();
            if (r > 0) {
                var nearby = new ArrayList<ItemEntity>();
                level.getEntities(EntityTypeTest.forClass(ItemEntity.class),
                    player.getBoundingBox().inflate(r, Math.min(r, 4), r),
                    drop -> drop.isAlive() && !drop.getItem().isEmpty() && !player.isIgnoringPickup(drop.getUUID())
                        && player.distanceToSqr(drop) <= r * r, nearby, 129);
                if (nearby.size() > 128) return Advice.blocked(PauseReason.BUDGET_EXHAUSTED, "Pickup scan truncated at 128 stacks");
                for (var drop : nearby) {
                    if (ActionExecutor.isSafeDropPosition(level, drop.blockPosition())) {
                        String id = PacketEvidenceBus.itemIdOf(drop.getItem());
                        if (!memory.missed.contains(id)) drops.merge(id, drop.getItem().getCount(), Integer::sum);
                    }
                }
            }
            Map<String, List<Rule>> available = goal.allowCraft() ? rules : Map.of();
            SupplySearch search = new SupplySearch(available, stock, drops, true);
            var choice = search.solve(goal.inventory(), supplyBudget);
            if (choice != null && choice.needsTable() && RecipeLookup.findNearbyWorkstation(level, pos, policy,
                RecipeLookup.WS_CRAFTING_TABLE, RecipeLookup.DEFAULT_WORKSTATION_RADIUS) == null) {
                search = new SupplySearch(available, stock, drops, false);
                choice = search.solve(goal.inventory(), supplyBudget);
                if (choice == null) return Advice.blocked(PauseReason.RECIPE_UNAVAILABLE, "No accessible workstation or inventory-only route");
            }
            if (choice == null) return Advice.blocked(search.exhausted() ? PauseReason.BUDGET_EXHAUSTED : PauseReason.INSUFFICIENT_STOCK,
                "Unmet " + goal.inventory() + " with authorized supplies: " + search.blocker());
            item = choice.output();
            recipe = choice.recipe();
            if (recipe == null) {
                type = "collect_drops";
                radius = r;
                count = choice.pickupTarget();
                memory.pickup = item;
                memory.priorCount = stock.getOrDefault(item, 0);
            } else {
                type = "craft";
                count = 1;
                extras = Map.of("objective_inputs", choice.inputs());
            }
        } else if (equip) {
            type = "equip_item";
            extras = Map.of("slot", "mainhand");
            item = goal.mainHand();
        } else if (travel) {
            type = "move_to";
            target = goal.position();
        } else return Advice.ready();

        String key = type + "/" + item + "/" + recipe;
        if (!memory.tried.add(new Attempt(stock, held, pos, key)))
            return Advice.blocked(PauseReason.UNKNOWN_EFFECTS, "Repeated unchanged facts for " + key);
        var step = ActionRegistry.canonicalizeDefaults(new PlanStepDto(
            "auto_" + (state.getExecutedActionCount() + 1), type, target, target == null ? null : 0.5, false, null,
            item, count, null, null, null, null, null, null, List.of(), List.of(), List.of(), null,
            extras,
            null, null, null, null, null, null, null, null, null, null, null, goal.dimension(), recipe,
            null, null, null, null, null, null, false, null, null, radius, List.of(), null, null, null, null, null, null,
            target != null || recipe != null ? Boolean.FALSE : null));
        String invalid = ActionRegistry.validate(step);
        if (invalid != null) return Advice.blocked(PauseReason.UNKNOWN_EFFECTS, invalid);
        return new Advice(step, null, key, false);
    }
}
