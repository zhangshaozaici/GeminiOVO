package io.github.zhangshaozaici.geminiovo.interaction;

import io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer;
import io.github.zhangshaozaici.geminiovo.evidence.PacketEvidenceBus;
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto;
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanStepDto;
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy;
import net.minecraft.resources.ResourceLocation;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.tags.BlockTags;
import net.minecraft.tags.ItemTags;
import net.minecraft.world.inventory.AbstractContainerMenu;
import net.minecraft.world.inventory.AbstractFurnaceMenu;
import net.minecraft.world.inventory.ClickType;
import net.minecraft.world.inventory.CraftingMenu;
import net.minecraft.world.inventory.InventoryMenu;
import net.minecraft.world.inventory.Slot;
import net.minecraft.world.item.ArmorItem;
import net.minecraft.world.item.BlockItem;
import net.minecraft.world.item.Item;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.item.Items;
import net.minecraft.world.item.TieredItem;
import net.minecraft.world.item.crafting.Ingredient;
import net.minecraft.world.item.crafting.Recipe;
import net.minecraft.world.item.crafting.RecipeType;
import net.minecraft.world.level.block.BarrelBlock;
import net.minecraft.world.level.block.BedBlock;
import net.minecraft.world.level.block.Block;
import net.minecraft.world.level.block.ChestBlock;
import net.minecraft.world.level.block.CraftingTableBlock;
import net.minecraft.world.level.block.ShulkerBoxBlock;
import net.minecraft.world.level.block.entity.AbstractFurnaceBlockEntity;
import net.minecraftforge.common.ForgeHooks;
import net.minecraftforge.common.Tags;
import net.minecraftforge.common.crafting.IShapedRecipe;

import javax.annotation.Nullable;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.function.BooleanSupplier;

/**
 * Genuine CraftingMenu / InventoryMenu / AbstractFurnaceMenu execution helper.
 *
 * Guarantees:
 * - Resolves recipes via RecipeLookup without mutating inventory or loading unloaded chunks.
 * - Executes genuine slot clicks (never directly editing ItemStacks) and flushes broadcastChanges().
 * - Checks AccessPolicy before opening and before every click, validates menuGeneration,
 *   and refuses unknown/mod menus with AMBIGUOUS_SLOT when confirm_ambiguous is not set.
 */
public final class CraftingAndSmelting {

    public enum ResultStatus {
        ISSUED,
        PENDING_RESULT,
        NO_OP,
        RECIPE_UNAVAILABLE,
        INSUFFICIENT_STOCK,
        PROTECTION_DENIED,
        AMBIGUOUS_SLOT,
        ABORTED,
        FAILED
    }

    public record PendingCraftState(
        CraftPrepareResult prepared,
        int gridStart,
        int gridSlotCount,
        int resultSlot,
        int playerStart,
        int playerEnd,
        int batchesCrafted,
        int batchesRemaining,
        int pollsRemaining,
        @Nullable Map<String, Integer> remainingBudget
    ) {}

    public record CraftStepResult(
        MenuDeltaExecutionResult delta,
        @Nullable PendingCraftState pendingState
    ) {
        public boolean awaitingResultSlot() {
            return delta.status() == ResultStatus.PENDING_RESULT && pendingState != null;
        }
    }

    public record FuelCandidate(
        int menuSlotIndex,
        String itemId,
        int burnTime,
        int tier,
        boolean avoidSlot
    ) {}

    public static int computeFuelItemsNeeded(int smeltItemCount, int burnTimeTicks) {
        if (smeltItemCount <= 0 || burnTimeTicks <= 0) {
            return 0;
        }
        return Math.max(1, (int) Math.ceil((200.0 * smeltItemCount) / burnTimeTicks));
    }

    public static int selectBestFuelSlot(List<FuelCandidate> candidates) {
        if (candidates == null || candidates.isEmpty()) {
            return -1;
        }
        FuelCandidate best = candidates.get(0);
        for (int i = 1; i < candidates.size(); i++) {
            FuelCandidate cur = candidates.get(i);
            int cmp = compareFuelCandidates(cur, best);
            if (cmp < 0) {
                best = cur;
            }
        }
        return best.menuSlotIndex();
    }

    private static int compareFuelCandidates(FuelCandidate a, FuelCandidate b) {
        int tierCmp = Integer.compare(b.tier(), a.tier());
        if (tierCmp != 0) {
            return tierCmp;
        }
        if (a.avoidSlot() != b.avoidSlot()) {
            return a.avoidSlot() ? 1 : -1;
        }
        int burnCmp = Integer.compare(b.burnTime(), a.burnTime());
        if (burnCmp != 0) {
            return burnCmp;
        }
        return Integer.compare(a.menuSlotIndex(), b.menuSlotIndex());
    }

    public record CraftPrepareResult(
        ResultStatus status,
        String detail,
        @Nullable RecipeLookup.LookupResult lookup,
        @Nullable Recipe<?> recipe,
        @Nullable BlockPosDto workstationPos,
        boolean usesInventory2x2,
        int menuContainerId,
        int containerSlotCount,
        long menuGeneration,
        @Nullable MenuTransfers.MenuSnapshot beforeSnapshot
    ) {
        public boolean ready() {
            return status == ResultStatus.ISSUED;
        }
    }

    public record MenuDeltaExecutionResult(
        ResultStatus status,
        String detail,
        @Nullable BlockPosDto workstationPos,
        int menuContainerId,
        int containerSlotCount,
        long menuGeneration,
        @Nullable MenuTransfers.MenuSnapshot beforeSnapshot,
        @Nullable MenuTransfers.MenuSnapshot afterSnapshot,
        Map<Integer, PacketEvidenceBus.SlotItemSnapshot> changedSlots,
        boolean carriedChanged,
        String outputItemId,
        int expectedOutputCount
    ) {
        public MenuDeltaExecutionResult {
            changedSlots = changedSlots == null ? Map.of() : Map.copyOf(changedSlots);
            outputItemId = outputItemId == null ? "minecraft:air" : outputItemId;
        }
    }

    public record FurnaceStatusSnapshot(
        int litTime,
        int cookProgress,
        int cookTotalTime,
        int inputCount,
        String inputItemId,
        int fuelCount,
        String fuelItemId,
        int resultCount,
        String resultItemId,
        boolean isLit
    ) {}

    private CraftingAndSmelting() {}

    public static boolean isKnownCraftingMenu(@Nullable AbstractContainerMenu menu) {
        return menu instanceof CraftingMenu || menu instanceof InventoryMenu;
    }

    public static boolean isKnownFurnaceMenu(@Nullable AbstractContainerMenu menu) {
        return menu instanceof AbstractFurnaceMenu;
    }

    public static boolean isKnownCraftingOrFurnaceMenu(@Nullable AbstractContainerMenu menu) {
        return isKnownCraftingMenu(menu) || isKnownFurnaceMenu(menu);
    }

    public static boolean isMatchingOpenWorkstation(
        boolean expectedMenuType,
        @Nullable BlockPosDto openContainerPos,
        @Nullable BlockPosDto targetWorkstationPos
    ) {
        return expectedMenuType
            && openContainerPos != null
            && targetWorkstationPos != null
            && openContainerPos.equals(targetWorkstationPos);
    }

    public static ResultStatus classifyPostClickResult(
        ResultStatus fallbackStatus,
        boolean anySlotChanged,
        boolean carriedChanged
    ) {
        return (anySlotChanged || carriedChanged) ? ResultStatus.ISSUED : fallbackStatus;
    }

    public static Map<String, Integer> countInventoryByItem(CompanionPlayer companion) {
        Map<String, Integer> counts = new HashMap<>();
        if (companion == null) {
            return counts;
        }
        for (ItemStack st : companion.getInventory().items) {
            if (st != null && !st.isEmpty()) {
                counts.merge(PacketEvidenceBus.itemIdOf(st), st.getCount(), Integer::sum);
            }
        }
        return counts;
    }

    public static List<ItemStack> inventoryStacks(CompanionPlayer companion) {
        if (companion == null) {
            return List.of();
        }
        List<ItemStack> out = new ArrayList<>(companion.getInventory().items.size());
        for (ItemStack st : companion.getInventory().items) {
            if (st != null && !st.isEmpty()) {
                out.add(st);
            }
        }
        return out;
    }

    public static CraftPrepareResult prepareCraft(
        ServerLevel level,
        CompanionPlayer companion,
        AccessPolicy accessPolicy,
        @Nullable PacketEvidenceBus evidenceBus,
        PlanStepDto step
    ) {
        return prepareCraft(level, companion, accessPolicy, evidenceBus, step, null);
    }

    public static CraftPrepareResult prepareCraft(
        ServerLevel level,
        CompanionPlayer companion,
        AccessPolicy accessPolicy,
        @Nullable PacketEvidenceBus evidenceBus,
        PlanStepDto step,
        @Nullable BlockPosDto openContainerPos
    ) {
        return prepareCraft(level, companion, accessPolicy, evidenceBus, step, openContainerPos, null);
    }

    public static CraftPrepareResult prepareCraft(
        ServerLevel level,
        CompanionPlayer companion,
        AccessPolicy accessPolicy,
        @Nullable PacketEvidenceBus evidenceBus,
        PlanStepDto step,
        @Nullable BlockPosDto openContainerPos,
        @Nullable Map<String, Integer> unreservedCounts
    ) {
        int requestedCount = step.count() != null ? step.count() : 1;
        Map<String, Integer> counts = unreservedCounts != null ? unreservedCounts : countInventoryByItem(companion);
        List<ItemStack> stacks = inventoryStacks(companion);
        BlockPosDto origin = BlockPosDto.from(companion.blockPosition());

        RecipeLookup.LookupResult lookup = RecipeLookup.lookup(
            level, step.recipeId(), step.itemId(), step.itemTag(), "minecraft:crafting",
            requestedCount, counts, stacks, origin, accessPolicy, RecipeLookup.DEFAULT_WORKSTATION_RADIUS
        );
        if (!lookup.recipeExists() || lookup.recipeId() == null) {
            return new CraftPrepareResult(
                ResultStatus.RECIPE_UNAVAILABLE,
                "recipe_unavailable: no matching crafting recipe found",
                lookup, null, null, false, -1, 0, 0L, null
            );
        }
        if (!lookup.ingredientsAvailable()) {
            return new CraftPrepareResult(
                ResultStatus.INSUFFICIENT_STOCK,
                "Missing ingredients for " + lookup.recipeId() + ": " + formatMissing(lookup.missingIngredients()),
                lookup, null, lookup.nearbyWorkstationPos(), false, -1, 0, 0L, null
            );
        }
        Optional<? extends Recipe<?>> found = level.getRecipeManager().byKey(ResourceLocation.tryParse(lookup.recipeId()));
        if (found.isEmpty()) {
            return new CraftPrepareResult(
                ResultStatus.RECIPE_UNAVAILABLE,
                "recipe_unavailable: recipe disappeared from RecipeManager: " + lookup.recipeId(),
                lookup, null, null, false, -1, 0, 0L, null
            );
        }
        Recipe<?> recipe = found.get();
        boolean is2x2 = RecipeLookup.WS_INVENTORY_2X2.equals(lookup.workstationRequired());
        long expectedMenuGen = step.expectedMenuGen() != null ? step.expectedMenuGen() : 0L;
        boolean confirmAmbiguous = Boolean.TRUE.equals(step.confirmAmbiguous());

        if (is2x2) {
            if (expectedMenuGen > 0L) {
                return new CraftPrepareResult(
                    ResultStatus.FAILED,
                    "2x2 inventory crafting uses containerId=0 (menuGeneration=0), got expectedMenuGen=" + expectedMenuGen,
                    lookup, recipe, null, true, 0, 0, 0L, null
                );
            }
            if (companion.containerMenu != companion.inventoryMenu) {
                if (!companion.containerMenu.getCarried().isEmpty()) {
                    return new CraftPrepareResult(
                        ResultStatus.FAILED,
                        "Cursor is non-empty; cannot close open container for 2x2 craft",
                        lookup, recipe, null, true, 0, 0, 0L, null
                    );
                }
                companion.closeContainer();
            }
            if (!companion.inventoryMenu.getCarried().isEmpty()) {
                return new CraftPrepareResult(
                    ResultStatus.FAILED,
                    "Companion cursor is non-empty; cannot craft",
                    lookup, recipe, null, true, 0, 0, 0L, null
                );
            }
            companion.inventoryMenu.broadcastChanges();
            MenuTransfers.MenuSnapshot before = MenuTransfers.captureAllMenuSlotCounts(companion);
            return new CraftPrepareResult(
                ResultStatus.ISSUED, "", lookup, recipe, null, true, 0, 0, 0L, before
            );
        }

        BlockPosDto wsPos = step.targetPos() != null ? step.targetPos() : lookup.nearbyWorkstationPos();
        if (wsPos == null) {
            return new CraftPrepareResult(
                ResultStatus.RECIPE_UNAVAILABLE,
                "recipe_unavailable: crafting_table required for " + lookup.recipeId() + " but none accessible nearby",
                lookup, recipe, null, false, -1, 0, 0L, null
            );
        }
        AccessPolicy.ContainerAccess access = accessPolicy.checkContainerAccess(level, wsPos);
        if (access != AccessPolicy.ContainerAccess.ALLOWED) {
            return new CraftPrepareResult(
                ResultStatus.PROTECTION_DENIED,
                "Crafting table at " + wsPos.key() + " denied by protection (" + access.wire() + ")",
                lookup, recipe, wsPos, false, -1, 0, 0L, null
            );
        }
        if (!isMatchingOpenWorkstation(companion.containerMenu instanceof CraftingMenu, openContainerPos, wsPos)) {
            if (companion.containerMenu != companion.inventoryMenu) {
                if (!companion.containerMenu.getCarried().isEmpty()) {
                    return new CraftPrepareResult(
                        ResultStatus.FAILED,
                        "Cursor is non-empty; cannot switch open workstation menu to " + wsPos.key(),
                        lookup, recipe, openContainerPos, false, companion.containerMenu.containerId,
                        MenuTransfers.computeContainerSlotCount(companion.containerMenu),
                        evidenceBus != null ? evidenceBus.getCurrentMenuGeneration() : 0L, null
                    );
                }
                companion.closeContainer();
            }
            MenuTransfers.OpenResult openRes = MenuTransfers.openContainer(level, companion, wsPos, evidenceBus, "craft_open:" + step.id());
            if (!openRes.ok()) {
                return new CraftPrepareResult(
                    ResultStatus.FAILED, openRes.detail(), lookup, recipe, wsPos, false, -1, 0, 0L, null
                );
            }
        }
        if (!(companion.containerMenu instanceof CraftingMenu)) {
            if (!confirmAmbiguous) {
                return new CraftPrepareResult(
                    ResultStatus.AMBIGUOUS_SLOT,
                    "Opened menu " + companion.containerMenu.getClass().getName() + " is not CraftingMenu (confirm_ambiguous=true required)",
                    lookup, recipe, wsPos, false, companion.containerMenu.containerId,
                    MenuTransfers.computeContainerSlotCount(companion.containerMenu),
                    evidenceBus != null ? evidenceBus.getCurrentMenuGeneration() : 0L, null
                );
            }
            return new CraftPrepareResult(
                ResultStatus.FAILED,
                "Cannot execute recipe grid placement on non-CraftingMenu " + companion.containerMenu.getClass().getName(),
                lookup, recipe, wsPos, false, -1, 0, 0L, null
            );
        }
        long currentMenuGen = evidenceBus != null ? evidenceBus.getCurrentMenuGeneration() : 0L;
        if (expectedMenuGen > 0L && expectedMenuGen != currentMenuGen) {
            return new CraftPrepareResult(
                ResultStatus.FAILED,
                "Menu generation mismatch (expected=" + expectedMenuGen + ", current=" + currentMenuGen + ")",
                lookup, recipe, wsPos, false, companion.containerMenu.containerId,
                MenuTransfers.computeContainerSlotCount(companion.containerMenu), currentMenuGen, null
            );
        }
        if (!companion.containerMenu.getCarried().isEmpty()) {
            return new CraftPrepareResult(
                ResultStatus.FAILED,
                "Companion cursor is non-empty; cannot craft",
                lookup, recipe, wsPos, false, companion.containerMenu.containerId,
                MenuTransfers.computeContainerSlotCount(companion.containerMenu), currentMenuGen, null
            );
        }
        companion.containerMenu.broadcastChanges();
        MenuTransfers.MenuSnapshot before = MenuTransfers.captureAllMenuSlotCounts(companion);
        return new CraftPrepareResult(
            ResultStatus.ISSUED, "", lookup, recipe, wsPos, false,
            before.containerId(), before.containerSlotCount(), currentMenuGen, before
        );
    }

    /**
     * Executes genuine crafting grid clicks for the prepared recipe (must be called after
     * OperationJournal.beginMenuDeltaOp so synchronous broadcastChanges packets match the op).
     */
    public static MenuDeltaExecutionResult executePreparedCraftClicks(
        ServerLevel level,
        CompanionPlayer companion,
        AccessPolicy accessPolicy,
        CraftPrepareResult prepared,
        BooleanSupplier isStoppedSupplier
    ) {
        return executePreparedCraftClicks(level, companion, accessPolicy, prepared, isStoppedSupplier, null);
    }

    public static MenuDeltaExecutionResult executePreparedCraftClicks(
        ServerLevel level,
        CompanionPlayer companion,
        AccessPolicy accessPolicy,
        CraftPrepareResult prepared,
        BooleanSupplier isStoppedSupplier,
        @Nullable Map<String, Integer> unreservedCounts
    ) {
        return startPreparedCraft(level, companion, accessPolicy, prepared, isStoppedSupplier, unreservedCounts).delta();
    }

    /**
     * Two-phase craft start supporting both vanilla crafting and mods (e.g. FastWorkbench)
     * that defer slot 0 output updates to {@code ServerTickEvent.END}.
     * When {@link CraftStepResult#awaitingResultSlot()} is true, ingredients remain in the grid;
     * call {@link #completePendingCraft} on ticks +1..+3 to shift-click the output and clear the grid.
     */
    public static CraftStepResult startPreparedCraft(
        ServerLevel level,
        CompanionPlayer companion,
        AccessPolicy accessPolicy,
        CraftPrepareResult prepared,
        BooleanSupplier isStoppedSupplier,
        @Nullable Map<String, Integer> unreservedCounts
    ) {
        Recipe<?> recipe = prepared.recipe();
        RecipeLookup.LookupResult lookup = prepared.lookup();
        MenuTransfers.MenuSnapshot before = prepared.beforeSnapshot();
        if (recipe == null || lookup == null || before == null) {
            return new CraftStepResult(
                failDelta(prepared.workstationPos(), prepared.menuContainerId(), prepared.containerSlotCount(),
                    prepared.menuGeneration(), "Craft preparation missing"),
                null
            );
        }
        AbstractContainerMenu menu = prepared.usesInventory2x2() ? companion.inventoryMenu : companion.containerMenu;
        if (prepared.usesInventory2x2()) {
            if (menu != companion.inventoryMenu) {
                return new CraftStepResult(failDelta(null, 0, 0, 0L, "InventoryMenu unavailable for 2x2 craft"), null);
            }
        } else if (!(menu instanceof CraftingMenu)) {
            return new CraftStepResult(
                failDelta(prepared.workstationPos(), prepared.menuContainerId(), prepared.containerSlotCount(),
                    prepared.menuGeneration(), "CraftingMenu closed before clicking"),
                null
            );
        }

        int gridWidth = prepared.usesInventory2x2() ? 2 : 3;
        int gridHeight = prepared.usesInventory2x2() ? 2 : 3;
        int gridSlotCount = gridWidth * gridHeight;
        int resultSlot = prepared.usesInventory2x2() ? InventoryMenu.RESULT_SLOT : CraftingMenu.RESULT_SLOT;
        int playerStart = prepared.usesInventory2x2() ? InventoryMenu.INV_SLOT_START : 10;
        int playerEnd = prepared.usesInventory2x2() ? InventoryMenu.USE_ROW_SLOT_END : menu.slots.size();

        BooleanSupplier canContinue = craftCanContinue(level, companion, accessPolicy, prepared, menu, isStoppedSupplier);
        if (!canContinue.getAsBoolean()) {
            return new CraftStepResult(new MenuDeltaExecutionResult(
                ResultStatus.ABORTED, "Craft revoked before clicking",
                prepared.workstationPos(), prepared.menuContainerId(), prepared.containerSlotCount(),
                prepared.menuGeneration(), before, before, Map.of(), false,
                lookup.outputItemId(), lookup.outputCount()
            ), null);
        }

        if (!clearSlotsToInventory(menu, companion, 1, 1 + gridSlotCount, playerStart, playerEnd, canContinue)) {
            menu.broadcastChanges();
            MenuTransfers.MenuSnapshot afterClearFail = MenuTransfers.captureAllMenuSlotCounts(companion);
            Map<Integer, PacketEvidenceBus.SlotItemSnapshot> changedClearFail = before.diffSlotsAgainst(afterClearFail);
            boolean carriedClearFail = before.carriedDiffersFrom(afterClearFail);
            ResultStatus status = classifyPostClickResult(ResultStatus.FAILED, !changedClearFail.isEmpty(), carriedClearFail);
            return new CraftStepResult(new MenuDeltaExecutionResult(
                status, "Crafting grid is occupied and cannot be cleared to inventory",
                prepared.workstationPos(), prepared.menuContainerId(), prepared.containerSlotCount(),
                prepared.menuGeneration(), before, afterClearFail,
                changedClearFail, carriedClearFail, lookup.outputItemId(), lookup.outputCount()
            ), null);
        }

        List<GridPlacement> placements = buildGridPlacements(recipe, gridWidth, gridHeight);
        if (placements == null) {
            menu.broadcastChanges();
            MenuTransfers.MenuSnapshot afterFitFail = MenuTransfers.captureAllMenuSlotCounts(companion);
            Map<Integer, PacketEvidenceBus.SlotItemSnapshot> changedFitFail = before.diffSlotsAgainst(afterFitFail);
            boolean carriedFitFail = before.carriedDiffersFrom(afterFitFail);
            ResultStatus status = classifyPostClickResult(ResultStatus.FAILED, !changedFitFail.isEmpty(), carriedFitFail);
            return new CraftStepResult(new MenuDeltaExecutionResult(
                status, "Recipe ingredients do not fit in " + gridWidth + "x" + gridHeight + " grid",
                prepared.workstationPos(), prepared.menuContainerId(), prepared.containerSlotCount(),
                prepared.menuGeneration(), before, afterFitFail,
                changedFitFail, carriedFitFail, lookup.outputItemId(), lookup.outputCount()
            ), null);
        }

        Map<String, Integer> remainingBudget = unreservedCounts != null ? new HashMap<>(unreservedCounts) : null;
        int batchesTarget = Math.max(1, lookup.batches());
        return runCraftBatchLoop(
            level, companion, menu, prepared, placements,
            1, gridSlotCount, resultSlot, playerStart, playerEnd,
            0, batchesTarget, remainingBudget, canContinue
        );
    }

    /**
     * Completes a pending deferred craft (e.g. FastWorkbench slot 0 populated on {@code ServerTickEvent.END}).
     * Call on ticks +1..+3 after {@link #startPreparedCraft} returned {@code awaitingResultSlot() == true}.
     */
    public static CraftStepResult completePendingCraft(
        ServerLevel level,
        CompanionPlayer companion,
        AccessPolicy accessPolicy,
        PendingCraftState pending,
        BooleanSupplier isStoppedSupplier
    ) {
        CraftPrepareResult prepared = pending.prepared();
        Recipe<?> recipe = prepared.recipe();
        RecipeLookup.LookupResult lookup = prepared.lookup();
        MenuTransfers.MenuSnapshot before = prepared.beforeSnapshot();
        if (recipe == null || lookup == null || before == null) {
            return new CraftStepResult(
                failDelta(prepared.workstationPos(), prepared.menuContainerId(), prepared.containerSlotCount(),
                    prepared.menuGeneration(), "Pending craft state missing"),
                null
            );
        }
        AbstractContainerMenu menu = prepared.usesInventory2x2() ? companion.inventoryMenu : companion.containerMenu;
        if ((prepared.usesInventory2x2() && menu != companion.inventoryMenu)
            || (!prepared.usesInventory2x2() && !(menu instanceof CraftingMenu))) {
            return new CraftStepResult(
                failDelta(prepared.workstationPos(), prepared.menuContainerId(), prepared.containerSlotCount(),
                    prepared.menuGeneration(), "Crafting menu closed while awaiting result slot"),
                null
            );
        }
        BooleanSupplier canContinue = craftCanContinue(level, companion, accessPolicy, prepared, menu, isStoppedSupplier);
        if (!canContinue.getAsBoolean()) {
            clearSlotsToInventory(menu, companion, pending.gridStart(), pending.gridStart() + pending.gridSlotCount(),
                pending.playerStart(), pending.playerEnd(), () -> companion.containerMenu == menu);
            returnCarriedToInventory(menu, companion, pending.playerStart(), pending.playerEnd());
            menu.broadcastChanges();
            MenuTransfers.MenuSnapshot afterAbort = MenuTransfers.captureAllMenuSlotCounts(companion);
            return new CraftStepResult(new MenuDeltaExecutionResult(
                ResultStatus.ABORTED, "Craft revoked while awaiting result slot",
                prepared.workstationPos(), prepared.menuContainerId(), prepared.containerSlotCount(),
                prepared.menuGeneration(), before, afterAbort,
                before.diffSlotsAgainst(afterAbort), before.carriedDiffersFrom(afterAbort),
                lookup.outputItemId(), lookup.outputCount()
            ), null);
        }

        ItemStack preview = menu.slots.get(pending.resultSlot()).getItem();
        if (preview.isEmpty()) {
            if (pending.pollsRemaining() > 1) {
                PendingCraftState next = new PendingCraftState(
                    prepared, pending.gridStart(), pending.gridSlotCount(), pending.resultSlot(),
                    pending.playerStart(), pending.playerEnd(),
                    pending.batchesCrafted(), pending.batchesRemaining(),
                    pending.pollsRemaining() - 1, pending.remainingBudget()
                );
                MenuTransfers.MenuSnapshot cur = MenuTransfers.captureAllMenuSlotCounts(companion);
                return new CraftStepResult(new MenuDeltaExecutionResult(
                    ResultStatus.PENDING_RESULT,
                    "Awaiting deferred crafting result slot (" + (pending.pollsRemaining() - 1) + " poll(s) left)",
                    prepared.workstationPos(), prepared.menuContainerId(), prepared.containerSlotCount(),
                    prepared.menuGeneration(), before, cur, Map.of(), false,
                    lookup.outputItemId(), lookup.outputCount()
                ), next);
            }
            clearSlotsToInventory(menu, companion, pending.gridStart(), pending.gridStart() + pending.gridSlotCount(),
                pending.playerStart(), pending.playerEnd(), canContinue);
            returnCarriedToInventory(menu, companion, pending.playerStart(), pending.playerEnd());
            menu.broadcastChanges();
            return finishCraftDelta(level, companion, prepared, before, pending.batchesCrafted(),
                "Could not assemble recipe in crafting grid after waiting for result slot");
        }

        menu.clicked(pending.resultSlot(), 0, ClickType.QUICK_MOVE, companion);
        clearSlotsToInventory(menu, companion, pending.gridStart(), pending.gridStart() + pending.gridSlotCount(),
            pending.playerStart(), pending.playerEnd(), canContinue);
        int crafted = pending.batchesCrafted() + 1;
        int remaining = Math.max(0, pending.batchesRemaining() - 1);
        if (remaining > 0 && canContinue.getAsBoolean()) {
            int gridW = prepared.usesInventory2x2() ? 2 : 3;
            int gridH = prepared.usesInventory2x2() ? 2 : 3;
            List<GridPlacement> placements = buildGridPlacements(recipe, gridW, gridH);
            if (placements != null) {
                return runCraftBatchLoop(
                    level, companion, menu, prepared, placements,
                    pending.gridStart(), pending.gridSlotCount(), pending.resultSlot(),
                    pending.playerStart(), pending.playerEnd(),
                    crafted, remaining, pending.remainingBudget(), canContinue
                );
            }
        }
        returnCarriedToInventory(menu, companion, pending.playerStart(), pending.playerEnd());
        menu.broadcastChanges();
        return finishCraftDelta(level, companion, prepared, before, crafted, null);
    }

    private static BooleanSupplier craftCanContinue(
        ServerLevel level,
        CompanionPlayer companion,
        AccessPolicy accessPolicy,
        CraftPrepareResult prepared,
        AbstractContainerMenu menu,
        BooleanSupplier isStoppedSupplier
    ) {
        return () -> (isStoppedSupplier == null || !isStoppedSupplier.getAsBoolean())
            && companion.isAlive()
            && !companion.isRemoved()
            && companion.containerMenu == menu
            && (prepared.workstationPos() == null
                || accessPolicy.checkContainerAccess(level, prepared.workstationPos()) == AccessPolicy.ContainerAccess.ALLOWED);
    }

    private static CraftStepResult runCraftBatchLoop(
        ServerLevel level,
        CompanionPlayer companion,
        AbstractContainerMenu menu,
        CraftPrepareResult prepared,
        List<GridPlacement> placements,
        int gridStart,
        int gridSlotCount,
        int resultSlot,
        int playerStart,
        int playerEnd,
        int alreadyCrafted,
        int batchesRemaining,
        @Nullable Map<String, Integer> remainingBudget,
        BooleanSupplier canContinue
    ) {
        MenuTransfers.MenuSnapshot before = prepared.beforeSnapshot();
        RecipeLookup.LookupResult lookup = prepared.lookup();
        int batchesCrafted = alreadyCrafted;
        int remaining = batchesRemaining;
        while (remaining > 0) {
            if (!canContinue.getAsBoolean()) {
                break;
            }
            boolean placedAll = true;
            for (GridPlacement gp : placements) {
                if (!canContinue.getAsBoolean()) {
                    placedAll = false;
                    break;
                }
                int srcSlot = findMatchingPlayerSlot(menu, companion, playerStart, playerEnd, gp.ingredient(), remainingBudget);
                if (srcSlot < 0) {
                    placedAll = false;
                    break;
                }
                String pickedId = PacketEvidenceBus.itemIdOf(menu.slots.get(srcSlot).getItem());
                if (!moveOneItemViaClicks(menu, companion, srcSlot, gp.gridSlot(), playerStart, playerEnd, canContinue)) {
                    placedAll = false;
                    break;
                }
                decrementBudget(remainingBudget, pickedId);
            }
            if (!placedAll) {
                clearSlotsToInventory(menu, companion, gridStart, gridStart + gridSlotCount, playerStart, playerEnd, canContinue);
                break;
            }
            ItemStack preview = menu.slots.get(resultSlot).getItem();
            if (preview.isEmpty()) {
                returnCarriedToInventory(menu, companion, playerStart, playerEnd);
                menu.broadcastChanges();
                PendingCraftState pending = new PendingCraftState(
                    prepared, gridStart, gridSlotCount, resultSlot, playerStart, playerEnd,
                    batchesCrafted, remaining, 3, remainingBudget
                );
                MenuTransfers.MenuSnapshot cur = MenuTransfers.captureAllMenuSlotCounts(companion);
                return new CraftStepResult(new MenuDeltaExecutionResult(
                    ResultStatus.PENDING_RESULT,
                    "Awaiting deferred crafting result slot for " + lookup.recipeId(),
                    prepared.workstationPos(), prepared.menuContainerId(), prepared.containerSlotCount(),
                    prepared.menuGeneration(), before, cur, Map.of(), false,
                    lookup.outputItemId(), lookup.outputCount()
                ), pending);
            }
            menu.clicked(resultSlot, 0, ClickType.QUICK_MOVE, companion);
            clearSlotsToInventory(menu, companion, gridStart, gridStart + gridSlotCount, playerStart, playerEnd, canContinue);
            batchesCrafted++;
            remaining--;
        }
        returnCarriedToInventory(menu, companion, playerStart, playerEnd);
        menu.broadcastChanges();
        return finishCraftDelta(level, companion, prepared, before, batchesCrafted, null);
    }

    private static CraftStepResult finishCraftDelta(
        ServerLevel level,
        CompanionPlayer companion,
        CraftPrepareResult prepared,
        MenuTransfers.MenuSnapshot before,
        int batchesCrafted,
        @Nullable String zeroBatchReason
    ) {
        RecipeLookup.LookupResult lookup = prepared.lookup();
        Recipe<?> recipe = prepared.recipe();
        MenuTransfers.MenuSnapshot after = MenuTransfers.captureAllMenuSlotCounts(companion);
        Map<Integer, PacketEvidenceBus.SlotItemSnapshot> changed = before.diffSlotsAgainst(after);
        boolean carriedChanged = before.carriedDiffersFrom(after);
        if (changed.isEmpty() && !carriedChanged) {
            return new CraftStepResult(new MenuDeltaExecutionResult(
                batchesCrafted == 0 ? ResultStatus.INSUFFICIENT_STOCK : ResultStatus.NO_OP,
                batchesCrafted == 0
                    ? (zeroBatchReason != null ? zeroBatchReason : "Could not assemble recipe in crafting grid")
                    : "Craft changed no slots",
                prepared.workstationPos(), prepared.menuContainerId(), prepared.containerSlotCount(),
                prepared.menuGeneration(), before, after, Map.of(), false,
                lookup.outputItemId(), lookup.outputCount()
            ), null);
        }
        int perBatch = Math.max(1, recipe.getResultItem(level.registryAccess()).getCount());
        return new CraftStepResult(new MenuDeltaExecutionResult(
            ResultStatus.ISSUED,
            "Issued craft clicks for " + batchesCrafted + " batch(es) of " + lookup.recipeId(),
            prepared.workstationPos(), prepared.menuContainerId(), prepared.containerSlotCount(),
            prepared.menuGeneration(), before, after, changed, carriedChanged,
            lookup.outputItemId(), Math.max(1, batchesCrafted * perBatch)
        ), null);
    }

    public static CraftPrepareResult prepareSmelt(
        ServerLevel level,
        CompanionPlayer companion,
        AccessPolicy accessPolicy,
        @Nullable PacketEvidenceBus evidenceBus,
        PlanStepDto step
    ) {
        return prepareSmelt(level, companion, accessPolicy, evidenceBus, step, null);
    }

    public static CraftPrepareResult prepareSmelt(
        ServerLevel level,
        CompanionPlayer companion,
        AccessPolicy accessPolicy,
        @Nullable PacketEvidenceBus evidenceBus,
        PlanStepDto step,
        @Nullable BlockPosDto openContainerPos
    ) {
        return prepareSmelt(level, companion, accessPolicy, evidenceBus, step, openContainerPos, null);
    }

    public static CraftPrepareResult prepareSmelt(
        ServerLevel level,
        CompanionPlayer companion,
        AccessPolicy accessPolicy,
        @Nullable PacketEvidenceBus evidenceBus,
        PlanStepDto step,
        @Nullable BlockPosDto openContainerPos,
        @Nullable Map<String, Integer> unreservedCounts
    ) {
        int requestedCount = step.count() != null ? step.count() : 1;
        Map<String, Integer> counts = unreservedCounts != null ? unreservedCounts : countInventoryByItem(companion);
        List<ItemStack> stacks = inventoryStacks(companion);
        BlockPosDto origin = BlockPosDto.from(companion.blockPosition());

        RecipeLookup.LookupResult lookup = lookupSmeltRecipe(level, step, requestedCount, counts, stacks, origin, accessPolicy);
        if (!lookup.recipeExists() || lookup.recipeId() == null) {
            return new CraftPrepareResult(
                ResultStatus.RECIPE_UNAVAILABLE,
                "recipe_unavailable: no matching smelting/blasting/smoking recipe found",
                lookup, null, null, false, -1, 0, 0L, null
            );
        }
        String ws = lookup.workstationRequired();
        if (!RecipeLookup.WS_FURNACE.equals(ws) && !RecipeLookup.WS_BLAST_FURNACE.equals(ws) && !RecipeLookup.WS_SMOKER.equals(ws)) {
            return new CraftPrepareResult(
                ResultStatus.RECIPE_UNAVAILABLE,
                "recipe_unavailable: recipe " + lookup.recipeId() + " requires unsupported furnace type " + ws,
                lookup, null, null, false, -1, 0, 0L, null
            );
        }
        Optional<? extends Recipe<?>> found = level.getRecipeManager().byKey(ResourceLocation.tryParse(lookup.recipeId()));
        if (found.isEmpty()) {
            return new CraftPrepareResult(
                ResultStatus.RECIPE_UNAVAILABLE,
                "recipe_unavailable: recipe disappeared from RecipeManager: " + lookup.recipeId(),
                lookup, null, null, false, -1, 0, 0L, null
            );
        }
        Recipe<?> recipe = found.get();

        BlockPosDto wsPos = step.targetPos() != null ? step.targetPos() : lookup.nearbyWorkstationPos();
        if (wsPos == null) {
            return new CraftPrepareResult(
                ResultStatus.RECIPE_UNAVAILABLE,
                "recipe_unavailable: " + ws + " required for " + lookup.recipeId() + " but none accessible nearby",
                lookup, recipe, null, false, -1, 0, 0L, null
            );
        }
        AccessPolicy.ContainerAccess access = accessPolicy.checkContainerAccess(level, wsPos);
        if (access != AccessPolicy.ContainerAccess.ALLOWED) {
            return new CraftPrepareResult(
                ResultStatus.PROTECTION_DENIED,
                "Furnace at " + wsPos.key() + " denied by protection (" + access.wire() + ")",
                lookup, recipe, wsPos, false, -1, 0, 0L, null
            );
        }
        if (!isMatchingOpenWorkstation(companion.containerMenu instanceof AbstractFurnaceMenu, openContainerPos, wsPos)) {
            if (companion.containerMenu != companion.inventoryMenu) {
                if (!companion.containerMenu.getCarried().isEmpty()) {
                    return new CraftPrepareResult(
                        ResultStatus.FAILED,
                        "Cursor is non-empty; cannot switch open workstation menu to " + wsPos.key(),
                        lookup, recipe, openContainerPos, false, companion.containerMenu.containerId,
                        MenuTransfers.computeContainerSlotCount(companion.containerMenu),
                        evidenceBus != null ? evidenceBus.getCurrentMenuGeneration() : 0L, null
                    );
                }
                companion.closeContainer();
            }
            MenuTransfers.OpenResult openRes = MenuTransfers.openContainer(level, companion, wsPos, evidenceBus, "smelt_open:" + step.id());
            if (!openRes.ok()) {
                return new CraftPrepareResult(
                    ResultStatus.FAILED, openRes.detail(), lookup, recipe, wsPos, false, -1, 0, 0L, null
                );
            }
        }
        long expectedMenuGen = step.expectedMenuGen() != null ? step.expectedMenuGen() : 0L;
        long currentMenuGen = evidenceBus != null ? evidenceBus.getCurrentMenuGeneration() : 0L;
        boolean confirmAmbiguous = Boolean.TRUE.equals(step.confirmAmbiguous());
        if (!(companion.containerMenu instanceof AbstractFurnaceMenu)) {
            if (!confirmAmbiguous) {
                return new CraftPrepareResult(
                    ResultStatus.AMBIGUOUS_SLOT,
                    "Opened menu " + companion.containerMenu.getClass().getName() + " is not AbstractFurnaceMenu (confirm_ambiguous=true required)",
                    lookup, recipe, wsPos, false, companion.containerMenu.containerId,
                    MenuTransfers.computeContainerSlotCount(companion.containerMenu), currentMenuGen, null
                );
            }
            return new CraftPrepareResult(
                ResultStatus.FAILED,
                "Cannot smelt using non-furnace menu " + companion.containerMenu.getClass().getName(),
                lookup, recipe, wsPos, false, -1, 0, 0L, null
            );
        }
        if (expectedMenuGen > 0L && expectedMenuGen != currentMenuGen) {
            return new CraftPrepareResult(
                ResultStatus.FAILED,
                "Menu generation mismatch (expected=" + expectedMenuGen + ", current=" + currentMenuGen + ")",
                lookup, recipe, wsPos, false, companion.containerMenu.containerId,
                MenuTransfers.computeContainerSlotCount(companion.containerMenu), currentMenuGen, null
            );
        }
        if (!companion.containerMenu.getCarried().isEmpty()) {
            return new CraftPrepareResult(
                ResultStatus.FAILED,
                "Companion cursor is non-empty; cannot access furnace",
                lookup, recipe, wsPos, false, companion.containerMenu.containerId,
                MenuTransfers.computeContainerSlotCount(companion.containerMenu), currentMenuGen, null
            );
        }
        companion.containerMenu.broadcastChanges();
        MenuTransfers.MenuSnapshot before = MenuTransfers.captureAllMenuSlotCounts(companion);
        return new CraftPrepareResult(
            ResultStatus.ISSUED, "", lookup, recipe, wsPos, false,
            before.containerId(), before.containerSlotCount(), currentMenuGen, before
        );
    }

    public static MenuDeltaExecutionResult executeSmeltLoadClicks(
        ServerLevel level,
        CompanionPlayer companion,
        AccessPolicy accessPolicy,
        CraftPrepareResult prepared,
        @Nullable String fuelItemId,
        int requestedCount,
        BooleanSupplier isStoppedSupplier
    ) {
        return executeSmeltLoadClicks(level, companion, accessPolicy, prepared, fuelItemId, requestedCount, isStoppedSupplier, null);
    }

    public static MenuDeltaExecutionResult executeSmeltLoadClicks(
        ServerLevel level,
        CompanionPlayer companion,
        AccessPolicy accessPolicy,
        CraftPrepareResult prepared,
        @Nullable String fuelItemId,
        int requestedCount,
        BooleanSupplier isStoppedSupplier,
        @Nullable Map<String, Integer> unreservedCounts
    ) {
        Recipe<?> recipe = prepared.recipe();
        RecipeLookup.LookupResult lookup = prepared.lookup();
        MenuTransfers.MenuSnapshot before = prepared.beforeSnapshot();
        if (recipe == null || lookup == null || before == null || !(companion.containerMenu instanceof AbstractFurnaceMenu furnaceMenu)) {
            return failDelta(prepared.workstationPos(), prepared.menuContainerId(), prepared.containerSlotCount(),
                prepared.menuGeneration(), "Furnace menu unavailable for smelt_load");
        }
        BooleanSupplier canContinue = () -> (isStoppedSupplier == null || !isStoppedSupplier.getAsBoolean())
            && companion.isAlive()
            && !companion.isRemoved()
            && companion.containerMenu == furnaceMenu
            && (prepared.workstationPos() == null
                || accessPolicy.checkContainerAccess(level, prepared.workstationPos()) == AccessPolicy.ContainerAccess.ALLOWED);
        if (!canContinue.getAsBoolean()) {
            return new MenuDeltaExecutionResult(
                ResultStatus.ABORTED, "smelt_load revoked before click",
                prepared.workstationPos(), prepared.menuContainerId(), prepared.containerSlotCount(),
                prepared.menuGeneration(), before, before, Map.of(), false,
                lookup.outputItemId(), requestedCount
            );
        }

        int playerStart = AbstractFurnaceMenu.SLOT_COUNT;
        int playerEnd = furnaceMenu.slots.size();
        Ingredient inputIng = recipe.getIngredients().isEmpty() ? Ingredient.EMPTY : recipe.getIngredients().get(0);
        ItemStack existingInput = furnaceMenu.slots.get(AbstractFurnaceMenu.INGREDIENT_SLOT).getItem();
        int loadedInputCount = (!existingInput.isEmpty() && inputIng.test(existingInput)) ? existingInput.getCount() : 0;
        int inputNeeded = Math.max(0, requestedCount - loadedInputCount);
        int inputSlotToLoad = -1;

        Map<String, Integer> remainingBudget = unreservedCounts != null ? new HashMap<>(unreservedCounts) : null;
        if (inputNeeded > 0) {
            if (!existingInput.isEmpty() && !inputIng.test(existingInput)) {
                return new MenuDeltaExecutionResult(
                    ResultStatus.FAILED, "Furnace input slot already holds a different item: " + PacketEvidenceBus.itemIdOf(existingInput),
                    prepared.workstationPos(), prepared.menuContainerId(), prepared.containerSlotCount(),
                    prepared.menuGeneration(), before, before, Map.of(), false,
                    lookup.outputItemId(), requestedCount
                );
            }
            for (int moved = 0; moved < inputNeeded && canContinue.getAsBoolean(); moved++) {
                int srcSlot = findMatchingPlayerSlot(furnaceMenu, companion, playerStart, playerEnd, inputIng, remainingBudget);
                if (srcSlot < 0) {
                    break;
                }
                String pickedId = PacketEvidenceBus.itemIdOf(furnaceMenu.slots.get(srcSlot).getItem());
                inputSlotToLoad = srcSlot;
                if (!moveOneItemViaClicks(furnaceMenu, companion, srcSlot, AbstractFurnaceMenu.INGREDIENT_SLOT, playerStart, playerEnd, canContinue)) {
                    break;
                }
                decrementBudget(remainingBudget, pickedId);
            }
        }

        ItemStack afterInput = furnaceMenu.slots.get(AbstractFurnaceMenu.INGREDIENT_SLOT).getItem();
        if (afterInput.isEmpty() || !inputIng.test(afterInput)) {
            returnCarriedToInventory(furnaceMenu, companion, playerStart, playerEnd);
            furnaceMenu.broadcastChanges();
            MenuTransfers.MenuSnapshot afterNoInput = MenuTransfers.captureAllMenuSlotCounts(companion);
            Map<Integer, PacketEvidenceBus.SlotItemSnapshot> diffNoInput = before.diffSlotsAgainst(afterNoInput);
            boolean carriedNoInput = before.carriedDiffersFrom(afterNoInput);
            return new MenuDeltaExecutionResult(
                classifyPostClickResult(ResultStatus.INSUFFICIENT_STOCK, !diffNoInput.isEmpty(), carriedNoInput),
                "Missing smelt input ingredient for " + lookup.recipeId(),
                prepared.workstationPos(), prepared.menuContainerId(), prepared.containerSlotCount(),
                prepared.menuGeneration(), before, afterNoInput,
                diffNoInput, carriedNoInput, lookup.outputItemId(), requestedCount
            );
        }

        ItemStack existingFuel = furnaceMenu.slots.get(AbstractFurnaceMenu.FUEL_SLOT).getItem();
        if (existingFuel.isEmpty() && !furnaceMenu.isLit()) {
            int fuelSrc = findFuelPlayerSlot(furnaceMenu, companion, playerStart, playerEnd, recipe.getType(), fuelItemId, inputSlotToLoad, remainingBudget);
            if (fuelSrc < 0) {
                returnCarriedToInventory(furnaceMenu, companion, playerStart, playerEnd);
                furnaceMenu.broadcastChanges();
                MenuTransfers.MenuSnapshot afterNoFuel = MenuTransfers.captureAllMenuSlotCounts(companion);
                Map<Integer, PacketEvidenceBus.SlotItemSnapshot> diffNoFuel = before.diffSlotsAgainst(afterNoFuel);
                return new MenuDeltaExecutionResult(
                    diffNoFuel.isEmpty() ? ResultStatus.INSUFFICIENT_STOCK : ResultStatus.ISSUED,
                    "No valid fuel available for " + lookup.recipeId(),
                    prepared.workstationPos(), prepared.menuContainerId(), prepared.containerSlotCount(),
                    prepared.menuGeneration(), before, afterNoFuel, diffNoFuel,
                    before.carriedDiffersFrom(afterNoFuel), lookup.outputItemId(), requestedCount
                );
            }
            ItemStack chosenStack = furnaceMenu.slots.get(fuelSrc).getItem();
            String chosenFuelId = PacketEvidenceBus.itemIdOf(chosenStack);
            int burnTime = ForgeHooks.getBurnTime(chosenStack, recipe.getType());
            int fuelNeeded = computeFuelItemsNeeded(Math.max(1, requestedCount), burnTime);
            for (int f = 0; f < fuelNeeded && canContinue.getAsBoolean(); f++) {
                int slotNow = findFuelPlayerSlot(furnaceMenu, companion, playerStart, playerEnd, recipe.getType(), chosenFuelId, inputSlotToLoad, remainingBudget);
                if (slotNow < 0) {
                    break;
                }
                if (!moveOneItemViaClicks(furnaceMenu, companion, slotNow, AbstractFurnaceMenu.FUEL_SLOT, playerStart, playerEnd, canContinue)) {
                    break;
                }
                decrementBudget(remainingBudget, chosenFuelId);
            }
        }

        returnCarriedToInventory(furnaceMenu, companion, playerStart, playerEnd);
        furnaceMenu.broadcastChanges();

        MenuTransfers.MenuSnapshot after = MenuTransfers.captureAllMenuSlotCounts(companion);
        Map<Integer, PacketEvidenceBus.SlotItemSnapshot> changed = before.diffSlotsAgainst(after);
        boolean carriedChanged = before.carriedDiffersFrom(after);
        if (changed.isEmpty() && !carriedChanged) {
            return new MenuDeltaExecutionResult(
                ResultStatus.NO_OP, "Furnace already loaded",
                prepared.workstationPos(), prepared.menuContainerId(), prepared.containerSlotCount(),
                prepared.menuGeneration(), before, after, Map.of(), false,
                lookup.outputItemId(), requestedCount
            );
        }
        return new MenuDeltaExecutionResult(
            ResultStatus.ISSUED, "Loaded furnace for " + lookup.recipeId(),
            prepared.workstationPos(), prepared.menuContainerId(), prepared.containerSlotCount(),
            prepared.menuGeneration(), before, after, changed, carriedChanged,
            lookup.outputItemId(), requestedCount
        );
    }

    public static MenuDeltaExecutionResult executeSmeltCollectClick(
        ServerLevel level,
        CompanionPlayer companion,
        AccessPolicy accessPolicy,
        @Nullable BlockPosDto furnacePos,
        long expectedMenuGen,
        long currentMenuGen,
        BooleanSupplier isStoppedSupplier
    ) {
        return executeSmeltCollectClick(
            level, companion, accessPolicy, furnacePos, expectedMenuGen, currentMenuGen,
            null, Integer.MAX_VALUE, isStoppedSupplier
        );
    }

    public static MenuDeltaExecutionResult executeSmeltCollectClick(
        ServerLevel level,
        CompanionPlayer companion,
        AccessPolicy accessPolicy,
        @Nullable BlockPosDto furnacePos,
        long expectedMenuGen,
        long currentMenuGen,
        @Nullable String expectedOutputItemId,
        int maxCollectCount,
        BooleanSupplier isStoppedSupplier
    ) {
        if (!(companion.containerMenu instanceof AbstractFurnaceMenu furnaceMenu)) {
            return failDelta(furnacePos, -1, 0, currentMenuGen, "Furnace menu not open for smelt_collect");
        }
        if (expectedMenuGen > 0L && expectedMenuGen != currentMenuGen) {
            return failDelta(furnacePos, furnaceMenu.containerId,
                MenuTransfers.computeContainerSlotCount(furnaceMenu), currentMenuGen,
                "Menu generation mismatch (expected=" + expectedMenuGen + ", current=" + currentMenuGen + ")");
        }
        if (furnacePos != null && accessPolicy.checkContainerAccess(level, furnacePos) != AccessPolicy.ContainerAccess.ALLOWED) {
            return new MenuDeltaExecutionResult(
                ResultStatus.PROTECTION_DENIED, "Furnace at " + furnacePos.key() + " denied by protection",
                furnacePos, furnaceMenu.containerId, MenuTransfers.computeContainerSlotCount(furnaceMenu),
                currentMenuGen, null, null, Map.of(), false, "minecraft:air", 0
            );
        }
        MenuTransfers.MenuSnapshot before = MenuTransfers.captureAllMenuSlotCounts(companion);
        ItemStack resultStack = furnaceMenu.slots.get(AbstractFurnaceMenu.RESULT_SLOT).getItem();
        if (resultStack.isEmpty()) {
            return new MenuDeltaExecutionResult(
                ResultStatus.NO_OP, "Furnace output slot is empty",
                furnacePos, before.containerId(), before.containerSlotCount(),
                currentMenuGen, before, before, Map.of(), false, "minecraft:air", 0
            );
        }
        String outId = PacketEvidenceBus.itemIdOf(resultStack);
        if (expectedOutputItemId != null && !expectedOutputItemId.isBlank() && !expectedOutputItemId.trim().equals(outId)) {
            return new MenuDeltaExecutionResult(
                ResultStatus.FAILED,
                "Furnace output slot holds unrelated item " + outId + " (expected " + expectedOutputItemId.trim() + ")",
                furnacePos, before.containerId(), before.containerSlotCount(),
                currentMenuGen, before, before, Map.of(), false, outId, 0
            );
        }
        int freeCap = MenuTransfers.computeFreeCapacity(
            furnaceMenu, AbstractFurnaceMenu.SLOT_COUNT, furnaceMenu.slots.size(), resultStack
        );
        if (freeCap <= 0) {
            return new MenuDeltaExecutionResult(
                ResultStatus.INSUFFICIENT_STOCK,
                "Companion inventory has 0 free capacity for " + outId,
                furnacePos, before.containerId(), before.containerSlotCount(),
                currentMenuGen, before, before, Map.of(), false, outId, 0
            );
        }
        int outCount = Math.min(resultStack.getCount(), Math.min(freeCap, Math.max(0, maxCollectCount)));
        if (outCount <= 0) {
            return new MenuDeltaExecutionResult(
                ResultStatus.NO_OP, "Remaining smelt collect count is 0",
                furnacePos, before.containerId(), before.containerSlotCount(),
                currentMenuGen, before, before, Map.of(), false, outId, 0
            );
        }
        BooleanSupplier canContinue = () -> (isStoppedSupplier == null || !isStoppedSupplier.getAsBoolean())
            && companion.isAlive()
            && !companion.isRemoved()
            && companion.containerMenu == furnaceMenu
            && (furnacePos == null || accessPolicy.checkContainerAccess(level, furnacePos) == AccessPolicy.ContainerAccess.ALLOWED);
        MenuTransfers.ClickExecutionResult clickRes = MenuTransfers.executeGuardedWorkstationClick(
            companion, AbstractFurnaceMenu.RESULT_SLOT, 0, ClickType.QUICK_MOVE,
            expectedMenuGen, currentMenuGen, canContinue
        );
        if (clickRes.abortedBeforeClick()) {
            return new MenuDeltaExecutionResult(
                furnacePos != null && accessPolicy.checkContainerAccess(level, furnacePos) != AccessPolicy.ContainerAccess.ALLOWED
                    ? ResultStatus.PROTECTION_DENIED : ResultStatus.ABORTED,
                clickRes.detail(), furnacePos, before.containerId(), before.containerSlotCount(),
                currentMenuGen, before, before, Map.of(), false, outId, outCount
            );
        }
        MenuTransfers.MenuSnapshot after = MenuTransfers.captureAllMenuSlotCounts(companion);
        Map<Integer, PacketEvidenceBus.SlotItemSnapshot> changed = before.diffSlotsAgainst(after);
        boolean carriedChanged = before.carriedDiffersFrom(after);
        if (changed.isEmpty() && !carriedChanged) {
            return new MenuDeltaExecutionResult(
                ResultStatus.NO_OP, "Furnace output collect caused no slot change",
                furnacePos, before.containerId(), before.containerSlotCount(),
                currentMenuGen, before, after, Map.of(), false, outId, outCount
            );
        }
        return new MenuDeltaExecutionResult(
            ResultStatus.ISSUED, "Collected furnace output " + outId + "x" + outCount,
            furnacePos, before.containerId(), before.containerSlotCount(),
            currentMenuGen, before, after, changed, carriedChanged, outId, outCount
        );
    }

    @Nullable
    public static FurnaceStatusSnapshot inspectFurnace(
        CompanionPlayer companion,
        @Nullable PacketEvidenceBus evidenceBus,
        long menuGeneration
    ) {
        if (!(companion.containerMenu instanceof AbstractFurnaceMenu furnaceMenu)) {
            return null;
        }
        Map<Integer, Integer> data = evidenceBus != null
            ? evidenceBus.getLatestMenuData(furnaceMenu.containerId, menuGeneration)
            : Map.of();
        int litTime = data.getOrDefault(AbstractFurnaceBlockEntity.DATA_LIT_TIME, furnaceMenu.isLit() ? 1 : 0);
        int cookProgress = data.getOrDefault(AbstractFurnaceBlockEntity.DATA_COOKING_PROGRESS, furnaceMenu.getBurnProgress());
        int cookTotal = data.getOrDefault(AbstractFurnaceBlockEntity.DATA_COOKING_TOTAL_TIME, 200);
        ItemStack in = furnaceMenu.slots.get(AbstractFurnaceMenu.INGREDIENT_SLOT).getItem();
        ItemStack fuel = furnaceMenu.slots.get(AbstractFurnaceMenu.FUEL_SLOT).getItem();
        ItemStack res = furnaceMenu.slots.get(AbstractFurnaceMenu.RESULT_SLOT).getItem();
        return new FurnaceStatusSnapshot(
            litTime, cookProgress, cookTotal,
            in.isEmpty() ? 0 : in.getCount(), PacketEvidenceBus.itemIdOf(in),
            fuel.isEmpty() ? 0 : fuel.getCount(), PacketEvidenceBus.itemIdOf(fuel),
            res.isEmpty() ? 0 : res.getCount(), PacketEvidenceBus.itemIdOf(res),
            litTime > 0 || furnaceMenu.isLit()
        );
    }

    private static RecipeLookup.LookupResult lookupSmeltRecipe(
        ServerLevel level,
        PlanStepDto step,
        int requestedCount,
        Map<String, Integer> counts,
        List<ItemStack> stacks,
        BlockPosDto origin,
        AccessPolicy accessPolicy
    ) {
        if (step.recipeId() != null && !step.recipeId().isBlank()) {
            return RecipeLookup.lookupById(
                level, step.recipeId(), requestedCount, counts, stacks, origin, accessPolicy, RecipeLookup.DEFAULT_WORKSTATION_RADIUS
            );
        }
        String[] types = {"minecraft:smelting", "minecraft:blasting", "minecraft:smoking"};
        RecipeLookup.LookupResult firstExisting = null;
        RecipeLookup.LookupResult firstWithWorkstation = null;
        for (String t : types) {
            RecipeLookup.LookupResult res = RecipeLookup.lookupByOutput(
                level, step.itemId(), step.itemTag(), t, requestedCount, counts, stacks, origin, accessPolicy, RecipeLookup.DEFAULT_WORKSTATION_RADIUS
            );
            if (!res.recipeExists()) {
                continue;
            }
            if (firstExisting == null) {
                firstExisting = res;
            }
            if (res.nearbyWorkstationPos() != null) {
                if (res.ingredientsAvailable()) {
                    return res;
                }
                if (firstWithWorkstation == null) {
                    firstWithWorkstation = res;
                }
            }
        }
        if (firstWithWorkstation != null) {
            return firstWithWorkstation;
        }
        if (firstExisting != null) {
            return firstExisting;
        }
        return RecipeLookup.LookupResult.notFound(step.itemId() != null ? step.itemId() : step.itemTag());
    }

    private record GridPlacement(int gridSlot, Ingredient ingredient) {}

    @Nullable
    private static List<GridPlacement> buildGridPlacements(Recipe<?> recipe, int gridWidth, int gridHeight) {
        List<GridPlacement> placements = new ArrayList<>();
        List<Ingredient> ings = recipe.getIngredients();
        if (recipe instanceof IShapedRecipe<?> shaped) {
            int w = shaped.getRecipeWidth();
            int h = shaped.getRecipeHeight();
            if (w > gridWidth || h > gridHeight) {
                return null;
            }
            for (int row = 0; row < h; row++) {
                for (int col = 0; col < w; col++) {
                    int idx = row * w + col;
                    if (idx < ings.size() && !ings.get(idx).isEmpty()) {
                        placements.add(new GridPlacement(1 + row * gridWidth + col, ings.get(idx)));
                    }
                }
            }
            return placements;
        }
        int nextSlot = 1;
        int maxSlot = gridWidth * gridHeight;
        for (Ingredient ing : ings) {
            if (ing.isEmpty()) continue;
            if (nextSlot > maxSlot) return null;
            placements.add(new GridPlacement(nextSlot++, ing));
        }
        return placements;
    }

    private static void decrementBudget(@Nullable Map<String, Integer> remainingBudget, String itemId) {
        if (remainingBudget == null || itemId == null || itemId.isBlank()) {
            return;
        }
        remainingBudget.computeIfPresent(itemId, (k, v) -> Math.max(0, v - 1));
    }

    private static int findMatchingPlayerSlot(
        AbstractContainerMenu menu,
        CompanionPlayer companion,
        int playerStart,
        int playerEnd,
        Ingredient ing,
        @Nullable Map<String, Integer> remainingBudget
    ) {
        for (int i = playerStart; i < Math.min(playerEnd, menu.slots.size()); i++) {
            Slot slot = menu.slots.get(i);
            ItemStack st = slot.getItem();
            if (!st.isEmpty() && slot.mayPickup(companion) && ing.test(st)) {
                if (remainingBudget != null && remainingBudget.getOrDefault(PacketEvidenceBus.itemIdOf(st), 0) <= 0) {
                    continue;
                }
                return i;
            }
        }
        return -1;
    }

    private static int findFuelPlayerSlot(
        AbstractContainerMenu menu,
        CompanionPlayer companion,
        int playerStart,
        int playerEnd,
        RecipeType<?> recipeType,
        @Nullable String fuelItemId,
        int avoidSlot,
        @Nullable Map<String, Integer> remainingBudget
    ) {
        boolean explicit = fuelItemId != null && !fuelItemId.isBlank();
        String explicitId = explicit ? fuelItemId.trim() : null;
        List<FuelCandidate> candidates = new ArrayList<>();
        for (int i = playerStart; i < Math.min(playerEnd, menu.slots.size()); i++) {
            Slot slot = menu.slots.get(i);
            ItemStack st = slot.getItem();
            if (st.isEmpty() || !slot.mayPickup(companion)) continue;
            String id = PacketEvidenceBus.itemIdOf(st);
            if (remainingBudget != null && remainingBudget.getOrDefault(id, 0) <= 0) {
                continue;
            }
            int burnTime = ForgeHooks.getBurnTime(st, recipeType);
            if (burnTime <= 0) {
                continue;
            }
            if (explicit) {
                if (explicitId.equals(id)) {
                    candidates.add(new FuelCandidate(i, id, burnTime, 4, i == avoidSlot));
                }
                continue;
            }
            if (isExcludedAutoFuel(st)) {
                continue;
            }
            candidates.add(new FuelCandidate(i, id, burnTime, classifyFuelTier(st), i == avoidSlot));
        }
        return selectBestFuelSlot(candidates);
    }

    private static boolean isExcludedAutoFuel(ItemStack stack) {
        Item item = stack.getItem();
        if (item instanceof TieredItem || item instanceof ArmorItem) {
            return true;
        }
        if (item instanceof BlockItem bi) {
            Block block = bi.getBlock();
            if (block instanceof CraftingTableBlock
                || block instanceof BedBlock
                || block instanceof ChestBlock
                || block instanceof BarrelBlock
                || block instanceof ShulkerBoxBlock) {
                return true;
            }
            var state = block.defaultBlockState();
            return state.is(BlockTags.BEDS) || state.is(Tags.Blocks.CHESTS);
        }
        return false;
    }

    private static int classifyFuelTier(ItemStack stack) {
        if (stack.is(ItemTags.COALS)
            || stack.is(Items.COAL_BLOCK)
            || stack.is(Items.BLAZE_ROD)) {
            return 3;
        }
        if (stack.is(ItemTags.LOGS_THAT_BURN) || stack.is(ItemTags.LOGS)) {
            return 2;
        }
        return 1;
    }

    private static boolean moveOneItemViaClicks(
        AbstractContainerMenu menu,
        CompanionPlayer companion,
        int srcSlot,
        int dstSlot,
        int playerStart,
        int playerEnd,
        BooleanSupplier canContinue
    ) {
        if (!canContinue.getAsBoolean()) return false;
        ItemStack srcStack = menu.slots.get(srcSlot).getItem();
        if (srcStack.isEmpty() || !menu.slots.get(dstSlot).mayPlace(srcStack)) return false;
        menu.clicked(srcSlot, 0, ClickType.PICKUP, companion);
        if (menu.getCarried().isEmpty()) return false;
        int carriedBefore = menu.getCarried().getCount();
        menu.clicked(dstSlot, 1, ClickType.PICKUP, companion);
        int carriedAfter = menu.getCarried().isEmpty() ? 0 : menu.getCarried().getCount();
        if (!menu.getCarried().isEmpty()) {
            // Return remaining stack back to source slot first, then any eligible player slot.
            Slot orig = menu.slots.get(srcSlot);
            ItemStack origStack = orig.getItem();
            ItemStack carried = menu.getCarried();
            if (orig.mayPlace(carried) && (origStack.isEmpty() || ItemStack.isSameItemSameTags(origStack, carried))) {
                menu.clicked(srcSlot, 0, ClickType.PICKUP, companion);
            }
            returnCarriedToInventory(menu, companion, playerStart, playerEnd);
        }
        return carriedAfter < carriedBefore;
    }

    private static boolean clearSlotsToInventory(
        AbstractContainerMenu menu,
        CompanionPlayer companion,
        int start,
        int endExclusive,
        int playerStart,
        int playerEnd,
        BooleanSupplier canContinue
    ) {
        for (int i = start; i < Math.min(endExclusive, menu.slots.size()); i++) {
            if (menu.slots.get(i).getItem().isEmpty()) continue;
            if (!canContinue.getAsBoolean()) return false;
            menu.clicked(i, 0, ClickType.QUICK_MOVE, companion);
            if (!menu.slots.get(i).getItem().isEmpty()) {
                returnCarriedToInventory(menu, companion, playerStart, playerEnd);
                return false;
            }
        }
        return true;
    }

    private static void returnCarriedToInventory(
        AbstractContainerMenu menu,
        CompanionPlayer companion,
        int playerStart,
        int playerEnd
    ) {
        for (int attempt = 0; attempt < 36 && !menu.getCarried().isEmpty(); attempt++) {
            ItemStack carried = menu.getCarried();
            int target = -1;
            for (int i = playerStart; i < Math.min(playerEnd, menu.slots.size()); i++) {
                Slot slot = menu.slots.get(i);
                ItemStack st = slot.getItem();
                int cap = Math.min(carried.getMaxStackSize(), slot.getMaxStackSize(carried));
                if (!st.isEmpty() && slot.mayPlace(carried)
                    && ItemStack.isSameItemSameTags(st, carried) && st.getCount() < cap) {
                    target = i;
                    break;
                }
            }
            if (target < 0) {
                for (int i = playerStart; i < Math.min(playerEnd, menu.slots.size()); i++) {
                    Slot slot = menu.slots.get(i);
                    if (slot.getItem().isEmpty() && slot.mayPlace(carried)) {
                        target = i;
                        break;
                    }
                }
            }
            if (target < 0) break;
            int before = carried.getCount();
            menu.clicked(target, 0, ClickType.PICKUP, companion);
            int after = menu.getCarried().isEmpty() ? 0 : menu.getCarried().getCount();
            if (after >= before) break;
        }
    }

    private static MenuDeltaExecutionResult failDelta(
        @Nullable BlockPosDto pos,
        int containerId,
        int containerSlotCount,
        long menuGeneration,
        String detail
    ) {
        return new MenuDeltaExecutionResult(
            ResultStatus.FAILED, detail, pos, containerId, containerSlotCount, menuGeneration,
            null, null, Map.of(), false, "minecraft:air", 0
        );
    }

    private static String formatMissing(List<RecipeLookup.MissingIngredient> missing) {
        List<String> parts = new ArrayList<>(missing.size());
        for (RecipeLookup.MissingIngredient m : missing) {
            parts.add(m.description() + " (need " + m.required() + ", have " + m.available() + ")");
        }
        return String.join("; ", parts);
    }
}
