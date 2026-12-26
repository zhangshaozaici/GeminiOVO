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
import net.minecraft.world.Container;
import net.minecraft.world.inventory.AbstractContainerMenu;
import net.minecraft.world.inventory.AbstractFurnaceMenu;
import net.minecraft.world.inventory.ClickType;
import net.minecraft.world.inventory.CraftingContainer;
import net.minecraft.world.inventory.CraftingMenu;
import net.minecraft.world.inventory.FurnaceResultSlot;
import net.minecraft.world.inventory.InventoryMenu;
import net.minecraft.world.inventory.ResultContainer;
import net.minecraft.world.inventory.ResultSlot;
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
import net.minecraftforge.common.ForgeHooks;
import net.minecraftforge.common.Tags;
import net.minecraftforge.common.crafting.IShapedRecipe;

import javax.annotation.Nullable;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.function.BooleanSupplier;

/**
 * Genuine crafting and smelting menu execution helper supporting vanilla menus
 * and modded Crafting/Furnace containers discovered structurally.
 *
 * Guarantees:
 * - Resolves recipes via RecipeLookup without mutating inventory or loading unloaded chunks.
 * - Executes genuine slot clicks (never directly editing ItemStacks) and flushes broadcastChanges().
 * - Checks AccessPolicy before opening and before every click and validates menuGeneration.
 */
public final class CraftingAndSmelting {

    public enum ResultStatus {
        ISSUED,
        PENDING_RESULT,
        NEEDS_ALIGNMENT,
        NO_OP,
        RECIPE_UNAVAILABLE,
        INSUFFICIENT_STOCK,
        PROTECTION_DENIED,
        AMBIGUOUS_SLOT,
        ABORTED,
        FAILED
    }

    public record CraftingLayout(int resultSlot, int[] gridSlots, int gridWidth, int gridHeight) {}

    public record SmeltingLayout(int inputSlot, int fuelSlot, int outputSlot) {}

    public record PendingCraftState(
        CraftPrepareResult prepared,
        int[] gridSlots,
        int gridWidth,
        int gridHeight,
        int resultSlot,
        int batchesCrafted,
        int batchesRemaining,
        int pollsRemaining,
        @Nullable Map<String, Integer> remainingBudget,
        int confirmedOutput
    ) {
        public PendingCraftState(CraftPrepareResult prepared, int[] gridSlots, int gridWidth, int gridHeight,
                                 int resultSlot, int batchesCrafted, int batchesRemaining, int pollsRemaining,
                                 @Nullable Map<String, Integer> remainingBudget) {
            this(prepared, gridSlots, gridWidth, gridHeight, resultSlot, batchesCrafted, batchesRemaining,
                pollsRemaining, remainingBudget, 0);
        }
    }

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
        boolean isLit,
        boolean progressKnown
    ) {
        public FurnaceStatusSnapshot(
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
        ) {
            this(
                litTime, cookProgress, cookTotalTime,
                inputCount, inputItemId, fuelCount, fuelItemId,
                resultCount, resultItemId, isLit, true
            );
        }
    }

    private CraftingAndSmelting() {}

    @Nullable
    public static CraftingLayout findCraftingLayout(
        @Nullable AbstractContainerMenu menu,
        @Nullable CompanionPlayer companion
    ) {
        if (menu == null) {
            return null;
        }
        if (menu instanceof InventoryMenu) {
            return new CraftingLayout(InventoryMenu.RESULT_SLOT, new int[]{1, 2, 3, 4}, 2, 2);
        }
        if (menu instanceof CraftingMenu) {
            return new CraftingLayout(CraftingMenu.RESULT_SLOT, new int[]{1, 2, 3, 4, 5, 6, 7, 8, 9}, 3, 3);
        }
        int resultSlot = -1;
        List<Integer> gridList = new ArrayList<>();
        CraftingContainer sharedGrid = null;
        boolean sameGridContainer = true;
        for (int i = 0; i < menu.slots.size(); i++) {
            Slot slot = menu.slots.get(i);
            if (companion != null && MenuTransfers.isPlayerInventorySlot(slot, companion)) {
                continue;
            }
            if (resultSlot < 0 && slot instanceof ResultSlot && !(slot instanceof FurnaceResultSlot)) {
                resultSlot = i;
                continue;
            }
            if (slot.container instanceof CraftingContainer cc) {
                gridList.add(i);
                if (sharedGrid == null) {
                    sharedGrid = cc;
                } else if (sharedGrid != cc) {
                    sameGridContainer = false;
                }
            }
        }
        if (companion != null) {
            ItemStack probe = new ItemStack(Items.COBBLESTONE);
            if (resultSlot < 0 && !gridList.isEmpty()) {
                for (int i = 0; i < menu.slots.size(); i++) {
                    if (gridList.contains(i)) continue;
                    Slot slot = menu.slots.get(i);
                    if (MenuTransfers.isPlayerInventorySlot(slot, companion)) continue;
                    if (!slot.mayPlace(probe) && slot.mayPickup(companion)) {
                        resultSlot = i;
                        break;
                    }
                }
            }
            if (gridList.isEmpty() && resultSlot >= 0) {
                Map<Container, List<Integer>> byContainer = new LinkedHashMap<>();
                for (int i = 0; i < menu.slots.size(); i++) {
                    if (i == resultSlot) continue;
                    Slot slot = menu.slots.get(i);
                    if (MenuTransfers.isPlayerInventorySlot(slot, companion)) continue;
                    if (slot.container instanceof ResultContainer) continue;
                    if (!slot.mayPlace(probe)) continue;
                    byContainer.computeIfAbsent(slot.container, k -> new ArrayList<>()).add(i);
                }
                for (List<Integer> indices : byContainer.values()) {
                    if (indices.size() == 9 || indices.size() == 4) {
                        gridList = indices;
                        break;
                    }
                }
            }
        }
        if (resultSlot < 0 || gridList.isEmpty() || gridList.contains(resultSlot)) {
            return null;
        }
        int size = gridList.size();
        int width;
        int height;
        if (sameGridContainer && sharedGrid != null
            && sharedGrid.getWidth() * sharedGrid.getHeight() == size
            && sharedGrid.getWidth() >= 2 && sharedGrid.getHeight() >= 2) {
            width = sharedGrid.getWidth();
            height = sharedGrid.getHeight();
        } else if (size == 9) {
            width = 3;
            height = 3;
        } else if (size == 4) {
            width = 2;
            height = 2;
        } else {
            return null;
        }
        int[] gridArr = new int[size];
        for (int i = 0; i < size; i++) {
            gridArr[i] = gridList.get(i);
        }
        return new CraftingLayout(resultSlot, gridArr, width, height);
    }

    @Nullable
    public static SmeltingLayout findSmeltingLayout(
        @Nullable AbstractContainerMenu menu,
        @Nullable CompanionPlayer companion
    ) {
        return findSmeltingLayout(menu, companion, null);
    }

    @Nullable
    public static SmeltingLayout findSmeltingLayout(
        @Nullable AbstractContainerMenu menu,
        @Nullable CompanionPlayer companion,
        @Nullable Recipe<?> recipe
    ) {
        if (menu == null) {
            return null;
        }
        if (menu instanceof AbstractFurnaceMenu) {
            return new SmeltingLayout(
                AbstractFurnaceMenu.INGREDIENT_SLOT,
                AbstractFurnaceMenu.FUEL_SLOT,
                AbstractFurnaceMenu.RESULT_SLOT
            );
        }
        if (companion == null) {
            return null;
        }
        ItemStack inputSample = sampleInputStack(recipe);
        ItemStack nonFuelProbe = new ItemStack(Items.IRON_ORE);
        ItemStack fuelSample = new ItemStack(Items.COAL);

        int outputSlot = -1;
        int fuelSlot = -1;
        int inputSlot = -1;

        for (int i = 0; i < menu.slots.size(); i++) {
            Slot slot = menu.slots.get(i);
            if (MenuTransfers.isPlayerInventorySlot(slot, companion)) continue;
            if (slot instanceof FurnaceResultSlot || slot instanceof ResultSlot) {
                outputSlot = i;
                break;
            }
        }
        if (outputSlot < 0) {
            for (int i = 0; i < menu.slots.size(); i++) {
                Slot slot = menu.slots.get(i);
                if (MenuTransfers.isPlayerInventorySlot(slot, companion)) continue;
                if (!slot.mayPlace(inputSample) && !slot.mayPlace(fuelSample)
                    && !slot.mayPlace(nonFuelProbe) && slot.mayPickup(companion)) {
                    if (!slot.getItem().isEmpty()) {
                        outputSlot = i;
                        break;
                    }
                    if (outputSlot < 0) {
                        outputSlot = i;
                    }
                }
            }
        }
        for (int i = 0; i < menu.slots.size(); i++) {
            if (i == outputSlot) continue;
            Slot slot = menu.slots.get(i);
            if (MenuTransfers.isPlayerInventorySlot(slot, companion)) continue;
            if (slot.mayPlace(fuelSample) && !slot.mayPlace(nonFuelProbe)) {
                fuelSlot = i;
                break;
            }
        }
        for (int i = 0; i < menu.slots.size(); i++) {
            if (i == outputSlot || i == fuelSlot) continue;
            Slot slot = menu.slots.get(i);
            if (MenuTransfers.isPlayerInventorySlot(slot, companion)) continue;
            if (!inputSample.isEmpty() && slot.mayPlace(inputSample)) {
                inputSlot = i;
                break;
            }
        }
        if (inputSlot < 0 || outputSlot < 0) {
            return null;
        }
        return new SmeltingLayout(inputSlot, fuelSlot, outputSlot);
    }

    private static ItemStack sampleInputStack(@Nullable Recipe<?> recipe) {
        if (recipe != null && !recipe.getIngredients().isEmpty()) {
            for (Ingredient ing : recipe.getIngredients()) {
                if (ing.isEmpty()) continue;
                ItemStack[] items = ing.getItems();
                if (items.length > 0 && items[0] != null && !items[0].isEmpty()) {
                    return items[0].copy();
                }
            }
        }
        return new ItemStack(Items.RAW_IRON);
    }

    public static boolean isKnownCraftingMenu(@Nullable AbstractContainerMenu menu) {
        return findCraftingLayout(menu, null) != null;
    }

    public static boolean isKnownFurnaceMenu(@Nullable AbstractContainerMenu menu) {
        return menu instanceof AbstractFurnaceMenu;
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
        // Moving ingredients or returning the cursor is not evidence of a crafted output.
        return fallbackStatus;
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
            String detail = lookup.missingIngredients().isEmpty()
                ? "Ingredient assignment search budget exhausted for " + lookup.recipeId()
                : "Missing ingredients for " + lookup.recipeId() + ": " + formatMissing(lookup.missingIngredients());
            return new CraftPrepareResult(
                ResultStatus.INSUFFICIENT_STOCK,
                detail,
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
        boolean openHasCraftingLayout = companion.containerMenu != companion.inventoryMenu
            && findCraftingLayout(companion.containerMenu, companion) != null;
        if (!isMatchingOpenWorkstation(openHasCraftingLayout, openContainerPos, wsPos)) {
            if (companion.containerMenu != companion.inventoryMenu) {
                if (!companion.containerMenu.getCarried().isEmpty()) {
                    return new CraftPrepareResult(
                        ResultStatus.FAILED,
                        "Cursor is non-empty; cannot switch open workstation menu to " + wsPos.key(),
                        lookup, recipe, openContainerPos, false, companion.containerMenu.containerId,
                        MenuTransfers.computeContainerSlotCount(companion.containerMenu, companion),
                        evidenceBus != null ? evidenceBus.getCurrentMenuGeneration() : 0L, null
                    );
                }
                companion.closeContainer();
                if (evidenceBus != null) {
                    evidenceBus.onMenuClosed();
                }
            }
            MenuTransfers.OpenResult openRes = MenuTransfers.openContainer(level, companion, wsPos, evidenceBus);
            if (!openRes.ok()) {
                return new CraftPrepareResult(
                    openRes.status() == MenuTransfers.OpenStatus.NEEDS_ALIGNMENT
                        ? ResultStatus.NEEDS_ALIGNMENT : ResultStatus.FAILED,
                    openRes.detail(), lookup, recipe, wsPos, false, -1, 0, 0L, null
                );
            }
        }
        CraftingLayout openedLayout = (companion.containerMenu != companion.inventoryMenu)
            ? findCraftingLayout(companion.containerMenu, companion)
            : null;
        if (openedLayout == null) {
            if (!confirmAmbiguous) {
                return new CraftPrepareResult(
                    ResultStatus.AMBIGUOUS_SLOT,
                    "Opened menu " + companion.containerMenu.getClass().getName() + " has no discoverable crafting grid/result layout (confirm_ambiguous=true required)",
                    lookup, recipe, wsPos, false, companion.containerMenu.containerId,
                    MenuTransfers.computeContainerSlotCount(companion.containerMenu, companion),
                    evidenceBus != null ? evidenceBus.getCurrentMenuGeneration() : 0L, null
                );
            }
            return new CraftPrepareResult(
                ResultStatus.FAILED,
                "Cannot execute recipe grid placement on menu without crafting layout: " + companion.containerMenu.getClass().getName(),
                lookup, recipe, wsPos, false, -1, 0, 0L, null
            );
        }
        long currentMenuGen = evidenceBus != null ? evidenceBus.getCurrentMenuGeneration() : 0L;
        if (expectedMenuGen > 0L && expectedMenuGen != currentMenuGen) {
            return new CraftPrepareResult(
                ResultStatus.FAILED,
                "Menu generation mismatch (expected=" + expectedMenuGen + ", current=" + currentMenuGen + ")",
                lookup, recipe, wsPos, false, companion.containerMenu.containerId,
                MenuTransfers.computeContainerSlotCount(companion.containerMenu, companion), currentMenuGen, null
            );
        }
        if (!companion.containerMenu.getCarried().isEmpty()) {
            return new CraftPrepareResult(
                ResultStatus.FAILED,
                "Companion cursor is non-empty; cannot craft",
                lookup, recipe, wsPos, false, companion.containerMenu.containerId,
                MenuTransfers.computeContainerSlotCount(companion.containerMenu, companion), currentMenuGen, null
            );
        }
        companion.containerMenu.broadcastChanges();
        MenuTransfers.MenuSnapshot before = MenuTransfers.captureAllMenuSlotCounts(companion, currentMenuGen);
        return new CraftPrepareResult(
            ResultStatus.ISSUED, "", lookup, recipe, wsPos, false,
            before.containerId(), before.containerSlotCount(), currentMenuGen, before
        );
    }

    /**
     * Two-phase craft start supporting vanilla crafting, modded crafting stations, and mods
     * (e.g. FastWorkbench) that defer result slot updates to {@code ServerTickEvent.END}.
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
        if (prepared.usesInventory2x2() && menu != companion.inventoryMenu) {
            return new CraftStepResult(failDelta(null, 0, 0, 0L, "InventoryMenu unavailable for 2x2 craft"), null);
        }
        CraftingLayout layout = (!prepared.usesInventory2x2() && menu == companion.inventoryMenu)
            ? null
            : findCraftingLayout(menu, companion);
        if (layout == null || !before.matchesLiveMenu(menu, prepared.menuGeneration())) {
            return new CraftStepResult(
                failDelta(prepared.workstationPos(), prepared.menuContainerId(), prepared.containerSlotCount(),
                    prepared.menuGeneration(), "Crafting menu closed, replaced, or layout unavailable before clicking"),
                null
            );
        }

        BooleanSupplier canContinue = craftCanContinue(level, companion, accessPolicy, prepared, menu, isStoppedSupplier);
        if (!canContinue.getAsBoolean()) {
            return new CraftStepResult(new MenuDeltaExecutionResult(
                ResultStatus.ABORTED, "Craft revoked before clicking",
                prepared.workstationPos(), prepared.menuContainerId(), prepared.containerSlotCount(),
                prepared.menuGeneration(), before, before, Map.of(), false,
                lookup.outputItemId(), lookup.outputCount()
            ), null);
        }

        if (!clearSlotsToInventory(menu, companion, layout.gridSlots(), canContinue)) {
            boolean sameWindow = before.matchesLiveMenu(menu, prepared.menuGeneration());
            if (sameWindow) {
                menu.broadcastChanges();
            }
            MenuTransfers.MenuSnapshot afterClearFail = MenuTransfers.captureAllMenuSlotCounts(
                companion, sameWindow ? prepared.menuGeneration() : -1L
            );
            MenuTransfers.ClickDiff clearDiff = MenuTransfers.diffClick(before, afterClearFail, false);
            ResultStatus status = clearDiff.menuReplaced()
                ? ResultStatus.FAILED
                : classifyPostClickResult(ResultStatus.FAILED, !clearDiff.changedSlots().isEmpty(), clearDiff.carriedChanged());
            return new CraftStepResult(new MenuDeltaExecutionResult(
                status,
                clearDiff.menuReplaced() ? "Crafting menu closed or replaced while clearing grid" : "Crafting grid is occupied and cannot be cleared to inventory",
                prepared.workstationPos(), prepared.menuContainerId(), prepared.containerSlotCount(),
                prepared.menuGeneration(), before, afterClearFail,
                clearDiff.changedSlots(), clearDiff.carriedChanged(), lookup.outputItemId(), lookup.outputCount()
            ), null);
        }

        List<GridPlacement> placements = buildGridPlacements(recipe, layout.gridSlots(), layout.gridWidth(), layout.gridHeight());
        if (placements == null) {
            boolean sameWindow = before.matchesLiveMenu(menu, prepared.menuGeneration());
            if (sameWindow) {
                menu.broadcastChanges();
            }
            MenuTransfers.MenuSnapshot afterFitFail = MenuTransfers.captureAllMenuSlotCounts(
                companion, sameWindow ? prepared.menuGeneration() : -1L
            );
            MenuTransfers.ClickDiff fitDiff = MenuTransfers.diffClick(before, afterFitFail, false);
            ResultStatus status = classifyPostClickResult(ResultStatus.FAILED, !fitDiff.changedSlots().isEmpty(), fitDiff.carriedChanged());
            return new CraftStepResult(new MenuDeltaExecutionResult(
                status, "Recipe ingredients do not fit in " + layout.gridWidth() + "x" + layout.gridHeight() + " grid",
                prepared.workstationPos(), prepared.menuContainerId(), prepared.containerSlotCount(),
                prepared.menuGeneration(), before, afterFitFail,
                fitDiff.changedSlots(), fitDiff.carriedChanged(), lookup.outputItemId(), lookup.outputCount()
            ), null);
        }

        Map<String, Integer> remainingBudget = unreservedCounts != null ? new HashMap<>(unreservedCounts) : null;
        int batchesTarget = Math.max(1, lookup.batches());
        return runCraftBatchLoop(
            level, companion, menu, prepared, placements,
            layout.gridSlots(), layout.gridWidth(), layout.gridHeight(), layout.resultSlot(),
            0, 0, batchesTarget, remainingBudget, canContinue
        );
    }

    /**
     * Completes a pending deferred craft (e.g. FastWorkbench result slot populated on {@code ServerTickEvent.END}).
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
            || (!prepared.usesInventory2x2() && (menu == companion.inventoryMenu || findCraftingLayout(menu, companion) == null))
            || !before.matchesLiveMenu(menu, prepared.menuGeneration())) {
            return new CraftStepResult(
                failDelta(prepared.workstationPos(), prepared.menuContainerId(), prepared.containerSlotCount(),
                    prepared.menuGeneration(), "Crafting menu closed or replaced while awaiting result slot"),
                null
            );
        }
        BooleanSupplier canContinue = craftCanContinue(level, companion, accessPolicy, prepared, menu, isStoppedSupplier);
        if (!canContinue.getAsBoolean()) {
            // Do NOT issue cleanup clicks after stop, menu change, or revocation; leave real menu & cursor intact.
            boolean sameWindow = before.matchesLiveMenu(menu, prepared.menuGeneration());
            MenuTransfers.MenuSnapshot afterAbort = MenuTransfers.captureAllMenuSlotCounts(
                companion, sameWindow ? prepared.menuGeneration() : -1L
            );
            MenuTransfers.ClickDiff abortDiff = MenuTransfers.diffClick(before, afterAbort, false);
            return new CraftStepResult(new MenuDeltaExecutionResult(
                ResultStatus.ABORTED,
                abortDiff.menuReplaced() ? "Crafting menu replaced while awaiting result slot" : "Craft revoked while awaiting result slot",
                prepared.workstationPos(), prepared.menuContainerId(), prepared.containerSlotCount(),
                prepared.menuGeneration(), before, afterAbort,
                abortDiff.changedSlots(), abortDiff.carriedChanged(),
                lookup.outputItemId(), lookup.outputCount()
            ), null);
        }

        ItemStack preview = menu.slots.get(pending.resultSlot()).getItem();
        if (preview.isEmpty()) {
            if (pending.pollsRemaining() > 1) {
                PendingCraftState next = new PendingCraftState(
                    prepared, pending.gridSlots(), pending.gridWidth(), pending.gridHeight(), pending.resultSlot(),
                    pending.batchesCrafted(), pending.batchesRemaining(),
                    pending.pollsRemaining() - 1, pending.remainingBudget(), pending.confirmedOutput()
                );
                MenuTransfers.MenuSnapshot cur = MenuTransfers.captureAllMenuSlotCounts(companion, prepared.menuGeneration());
                MenuTransfers.ClickDiff waitDiff = MenuTransfers.waitingDelayedDiff(
                    before, cur, "Awaiting deferred crafting result slot (" + (pending.pollsRemaining() - 1) + " poll(s) left)"
                );
                if (waitDiff.menuReplaced()) {
                    return new CraftStepResult(failDelta(
                        prepared.workstationPos(), prepared.menuContainerId(), prepared.containerSlotCount(),
                        prepared.menuGeneration(), "Crafting menu replaced while awaiting result slot"
                    ), null);
                }
                return new CraftStepResult(new MenuDeltaExecutionResult(
                    ResultStatus.PENDING_RESULT,
                    waitDiff.detail(),
                    prepared.workstationPos(), prepared.menuContainerId(), prepared.containerSlotCount(),
                    prepared.menuGeneration(), before, cur, waitDiff.changedSlots(), waitDiff.carriedChanged(),
                    lookup.outputItemId(), lookup.outputCount()
                ), next);
            }
            clearSlotsToInventory(menu, companion, pending.gridSlots(), canContinue);
            returnCarriedToInventory(menu, companion, canContinue);
            if (before.matchesLiveMenu(menu, prepared.menuGeneration())) {
                menu.broadcastChanges();
            }
            return finishCraftDelta(level, companion, prepared, before, pending.batchesCrafted(),
                "Could not assemble recipe in crafting grid after waiting for result slot", !canContinue.getAsBoolean());
        }

        int gained = takeCraftResult(menu, companion, pending.resultSlot(), lookup.outputItemId(), canContinue);
        clearSlotsToInventory(menu, companion, pending.gridSlots(), canContinue);
        if (gained == 0) {
            return finishCraftDelta(level, companion, prepared, before, pending.batchesCrafted(),
                "Result click did not add expected output to inventory", !canContinue.getAsBoolean());
        }
        int crafted = pending.batchesCrafted() + 1;
        int remaining = Math.max(0, pending.batchesRemaining() - 1);
        if (remaining > 0 && canContinue.getAsBoolean()) {
            List<GridPlacement> placements = buildGridPlacements(
                recipe, pending.gridSlots(), pending.gridWidth(), pending.gridHeight()
            );
            if (placements != null) {
                return runCraftBatchLoop(
                    level, companion, menu, prepared, placements,
                    pending.gridSlots(), pending.gridWidth(), pending.gridHeight(), pending.resultSlot(),
                    crafted, pending.confirmedOutput() + gained, remaining, pending.remainingBudget(), canContinue
                );
            }
        }
        returnCarriedToInventory(menu, companion, canContinue);
        if (before.matchesLiveMenu(menu, prepared.menuGeneration())) {
            menu.broadcastChanges();
        }
        return finishCraftDelta(level, companion, prepared, before, crafted, null, !canContinue.getAsBoolean());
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
            && menu.containerId == prepared.menuContainerId()
            && (prepared.workstationPos() == null
                || accessPolicy.checkContainerAccess(level, prepared.workstationPos()) == AccessPolicy.ContainerAccess.ALLOWED);
    }

    private static CraftStepResult runCraftBatchLoop(
        ServerLevel level,
        CompanionPlayer companion,
        AbstractContainerMenu menu,
        CraftPrepareResult prepared,
        List<GridPlacement> placements,
        int[] gridSlots,
        int gridWidth,
        int gridHeight,
        int resultSlot,
        int alreadyCrafted,
        int confirmedOutput,
        int batchesRemaining,
        @Nullable Map<String, Integer> remainingBudget,
        BooleanSupplier canContinue
    ) {
        MenuTransfers.MenuSnapshot before = prepared.beforeSnapshot();
        RecipeLookup.LookupResult lookup = prepared.lookup();
        int batchesCrafted = alreadyCrafted;
        int remaining = batchesRemaining;
        boolean aborted = false;
        while (remaining > 0) {
            if (!canContinue.getAsBoolean()) {
                aborted = true;
                break;
            }
            List<Integer> playerSlotIndices = new ArrayList<>();
            List<ItemStack> playerSlotStacks = new ArrayList<>();
            List<Ingredient> neededIngredients = new ArrayList<>(placements.size());
            for (int i = 0; i < menu.slots.size(); i++) {
                Slot slot = menu.slots.get(i);
                if (!MenuTransfers.isPlayerInventorySlot(slot, companion)) continue;
                ItemStack st = slot.getItem();
                if (!st.isEmpty() && slot.mayPickup(companion)) {
                    playerSlotIndices.add(i);
                    playerSlotStacks.add(st);
                }
            }
            for (GridPlacement gp : placements) {
                neededIngredients.add(gp.ingredient());
            }
            RecipeLookup.AssignmentResult plan = RecipeLookup.planBatchSlotAssignments(
                neededIngredients, playerSlotStacks, remainingBudget
            );
            if (plan.status() != RecipeLookup.AssignmentStatus.SATISFIED) {
                break;
            }
            boolean placedAll = true;
            for (int pIdx = 0; pIdx < placements.size(); pIdx++) {
                GridPlacement gp = placements.get(pIdx);
                if (!canContinue.getAsBoolean()) {
                    aborted = true;
                    placedAll = false;
                    break;
                }
                int srcSlot = -1;
                int candIdx = pIdx < plan.assignedCandidates().length ? plan.assignedCandidates()[pIdx] : -1;
                int plannedSlot = (candIdx >= 0 && candIdx < playerSlotIndices.size()) ? playerSlotIndices.get(candIdx) : -1;
                if (plannedSlot >= 0 && plannedSlot < menu.slots.size()) {
                    Slot slot = menu.slots.get(plannedSlot);
                    ItemStack st = slot.getItem();
                    if (MenuTransfers.isPlayerInventorySlot(slot, companion)
                        && !st.isEmpty() && slot.mayPickup(companion) && gp.ingredient().test(st)
                        && (remainingBudget == null || remainingBudget.getOrDefault(PacketEvidenceBus.itemIdOf(st), 0) > 0)) {
                        srcSlot = plannedSlot;
                    }
                }
                if (srcSlot < 0) {
                    srcSlot = findMatchingPlayerSlot(menu, companion, gp.ingredient(), remainingBudget);
                }
                if (srcSlot < 0) {
                    placedAll = false;
                    break;
                }
                String pickedId = PacketEvidenceBus.itemIdOf(menu.slots.get(srcSlot).getItem());
                if (!moveOneItemViaClicks(menu, companion, srcSlot, gp.gridSlot(), canContinue)) {
                    if (!canContinue.getAsBoolean()) {
                        aborted = true;
                    }
                    placedAll = false;
                    break;
                }
                decrementBudget(remainingBudget, pickedId);
            }
            if (!placedAll) {
                if (!aborted && canContinue.getAsBoolean()) {
                    clearSlotsToInventory(menu, companion, gridSlots, canContinue);
                }
                break;
            }
            if (!canContinue.getAsBoolean()) {
                aborted = true;
                break;
            }
            ItemStack preview = menu.slots.get(resultSlot).getItem();
            if (preview.isEmpty()) {
                returnCarriedToInventory(menu, companion, canContinue);
                if (before.matchesLiveMenu(menu, prepared.menuGeneration())) {
                    menu.broadcastChanges();
                }
                PendingCraftState pending = new PendingCraftState(
                    prepared, gridSlots, gridWidth, gridHeight, resultSlot,
                    batchesCrafted, remaining, 3, remainingBudget, confirmedOutput
                );
                MenuTransfers.MenuSnapshot cur = MenuTransfers.captureAllMenuSlotCounts(companion, prepared.menuGeneration());
                MenuTransfers.ClickDiff waitDiff = MenuTransfers.waitingDelayedDiff(
                    before, cur, "Awaiting deferred crafting result slot for " + lookup.recipeId()
                );
                if (waitDiff.menuReplaced()) {
                    return new CraftStepResult(failDelta(
                        prepared.workstationPos(), prepared.menuContainerId(), prepared.containerSlotCount(),
                        prepared.menuGeneration(), "Crafting menu closed or replaced before result slot populated"
                    ), null);
                }
                return new CraftStepResult(new MenuDeltaExecutionResult(
                    ResultStatus.PENDING_RESULT,
                    waitDiff.detail(),
                    prepared.workstationPos(), prepared.menuContainerId(), prepared.containerSlotCount(),
                    prepared.menuGeneration(), before, cur, waitDiff.changedSlots(), waitDiff.carriedChanged(),
                    lookup.outputItemId(), lookup.outputCount()
                ), pending);
            }
            int gained = takeCraftResult(menu, companion, resultSlot, lookup.outputItemId(), canContinue);
            if (!canContinue.getAsBoolean()) {
                aborted = true;
                if (gained > 0) {
                    batchesCrafted++;
                }
                break;
            }
            clearSlotsToInventory(menu, companion, gridSlots, canContinue);
            if (gained == 0) break;
            confirmedOutput += gained;
            batchesCrafted++;
            remaining--;
        }
        if (!aborted && canContinue.getAsBoolean()) {
            returnCarriedToInventory(menu, companion, canContinue);
        }
        if (before.matchesLiveMenu(menu, prepared.menuGeneration())) {
            menu.broadcastChanges();
        }
        return finishCraftDelta(level, companion, prepared, before, batchesCrafted, null, aborted);
    }

    private static int takeCraftResult(AbstractContainerMenu menu, CompanionPlayer companion,
        int resultSlot, String expectedId, BooleanSupplier canContinue) {
        if (!canContinue.getAsBoolean() || companion.containerMenu != menu) return 0;
        ItemStack result = menu.slots.get(resultSlot).getItem().copy();
        if (result.isEmpty() || !expectedId.equals(PacketEvidenceBus.itemIdOf(result))) return 0;
        int before = countMatchingStack(companion, result);
        menu.clicked(resultSlot, 0, ClickType.QUICK_MOVE, companion);
        if (companion.containerMenu == menu) {
            menu.broadcastChanges();
        }
        return countMatchingStack(companion, result) - before >= result.getCount() ? result.getCount() : 0;
    }

    private static int countMatchingStack(CompanionPlayer companion, ItemStack sample) {
        int count = 0;
        for (var stack : companion.getInventory().items) {
            if (ItemStack.isSameItemSameTags(stack, sample)) count += stack.getCount();
        }
        return count;
    }

    private static CraftStepResult finishCraftDelta(
        ServerLevel level,
        CompanionPlayer companion,
        CraftPrepareResult prepared,
        MenuTransfers.MenuSnapshot before,
        int batchesCrafted,
        @Nullable String zeroBatchReason,
        boolean aborted
    ) {
        RecipeLookup.LookupResult lookup = prepared.lookup();
        Recipe<?> recipe = prepared.recipe();
        AbstractContainerMenu liveMenu = prepared.usesInventory2x2() ? companion.inventoryMenu : companion.containerMenu;
        boolean sameWindow = before.matchesLiveMenu(liveMenu, prepared.menuGeneration());
        MenuTransfers.MenuSnapshot after = MenuTransfers.captureAllMenuSlotCounts(
            companion, sameWindow ? prepared.menuGeneration() : -1L
        );
        MenuTransfers.ClickDiff diff = MenuTransfers.diffClick(before, after, false);
        if (diff.menuReplaced()) {
            return new CraftStepResult(new MenuDeltaExecutionResult(
                ResultStatus.FAILED,
                "Crafting menu closed or replaced during craft",
                prepared.workstationPos(), prepared.menuContainerId(), prepared.containerSlotCount(),
                prepared.menuGeneration(), before, after, Map.of(), false,
                lookup.outputItemId(), 0
            ), null);
        }
        Map<Integer, PacketEvidenceBus.SlotItemSnapshot> changed = diff.changedSlots();
        boolean carriedChanged = diff.carriedChanged();
        if (aborted) {
            return new CraftStepResult(new MenuDeltaExecutionResult(
                ResultStatus.ABORTED,
                "Craft aborted mid-operation (batches=" + batchesCrafted + ")",
                prepared.workstationPos(), prepared.menuContainerId(), prepared.containerSlotCount(),
                prepared.menuGeneration(), before, after, changed, carriedChanged,
                lookup.outputItemId(), 0
            ), null);
        }
        if (batchesCrafted == 0 || (changed.isEmpty() && !carriedChanged)) {
            return new CraftStepResult(new MenuDeltaExecutionResult(
                batchesCrafted == 0 ? ResultStatus.INSUFFICIENT_STOCK : ResultStatus.NO_OP,
                batchesCrafted == 0
                    ? (zeroBatchReason != null ? zeroBatchReason : "Could not assemble recipe in crafting grid")
                    : "Craft changed no slots",
                prepared.workstationPos(), prepared.menuContainerId(), prepared.containerSlotCount(),
                prepared.menuGeneration(), before, after, changed, carriedChanged,
                lookup.outputItemId(), 0
            ), null);
        }
        int perBatch = Math.max(1, recipe.getResultItem(level.registryAccess()).getCount());
        return new CraftStepResult(new MenuDeltaExecutionResult(
            batchesCrafted >= Math.max(1, lookup.batches()) ? ResultStatus.ISSUED : ResultStatus.INSUFFICIENT_STOCK,
            "Confirmed output for " + batchesCrafted + " batch(es) of " + lookup.recipeId(),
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
        boolean openHasSmeltLayout = companion.containerMenu != companion.inventoryMenu
            && findSmeltingLayout(companion.containerMenu, companion, recipe) != null;
        if (!isMatchingOpenWorkstation(openHasSmeltLayout, openContainerPos, wsPos)) {
            if (companion.containerMenu != companion.inventoryMenu) {
                if (!companion.containerMenu.getCarried().isEmpty()) {
                    return new CraftPrepareResult(
                        ResultStatus.FAILED,
                        "Cursor is non-empty; cannot switch open workstation menu to " + wsPos.key(),
                        lookup, recipe, openContainerPos, false, companion.containerMenu.containerId,
                        MenuTransfers.computeContainerSlotCount(companion.containerMenu, companion),
                        evidenceBus != null ? evidenceBus.getCurrentMenuGeneration() : 0L, null
                    );
                }
                companion.closeContainer();
                if (evidenceBus != null) {
                    evidenceBus.onMenuClosed();
                }
            }
            MenuTransfers.OpenResult openRes = MenuTransfers.openContainer(level, companion, wsPos, evidenceBus);
            if (!openRes.ok()) {
                return new CraftPrepareResult(
                    openRes.status() == MenuTransfers.OpenStatus.NEEDS_ALIGNMENT
                        ? ResultStatus.NEEDS_ALIGNMENT : ResultStatus.FAILED,
                    openRes.detail(), lookup, recipe, wsPos, false, -1, 0, 0L, null
                );
            }
        }
        long expectedMenuGen = step.expectedMenuGen() != null ? step.expectedMenuGen() : 0L;
        long currentMenuGen = evidenceBus != null ? evidenceBus.getCurrentMenuGeneration() : 0L;
        boolean confirmAmbiguous = Boolean.TRUE.equals(step.confirmAmbiguous());
        SmeltingLayout smeltLayout = (companion.containerMenu != companion.inventoryMenu)
            ? findSmeltingLayout(companion.containerMenu, companion, recipe)
            : null;
        if (smeltLayout == null) {
            if (!confirmAmbiguous) {
                return new CraftPrepareResult(
                    ResultStatus.AMBIGUOUS_SLOT,
                    "Opened menu " + companion.containerMenu.getClass().getName() + " has no discoverable smelting layout (confirm_ambiguous=true required)",
                    lookup, recipe, wsPos, false, companion.containerMenu.containerId,
                    MenuTransfers.computeContainerSlotCount(companion.containerMenu, companion), currentMenuGen, null
                );
            }
            return new CraftPrepareResult(
                ResultStatus.FAILED,
                "Cannot smelt using menu without smelting layout: " + companion.containerMenu.getClass().getName(),
                lookup, recipe, wsPos, false, -1, 0, 0L, null
            );
        }
        if (expectedMenuGen > 0L && expectedMenuGen != currentMenuGen) {
            return new CraftPrepareResult(
                ResultStatus.FAILED,
                "Menu generation mismatch (expected=" + expectedMenuGen + ", current=" + currentMenuGen + ")",
                lookup, recipe, wsPos, false, companion.containerMenu.containerId,
                MenuTransfers.computeContainerSlotCount(companion.containerMenu, companion), currentMenuGen, null
            );
        }
        if (!companion.containerMenu.getCarried().isEmpty()) {
            return new CraftPrepareResult(
                ResultStatus.FAILED,
                "Companion cursor is non-empty; cannot access furnace",
                lookup, recipe, wsPos, false, companion.containerMenu.containerId,
                MenuTransfers.computeContainerSlotCount(companion.containerMenu, companion), currentMenuGen, null
            );
        }
        companion.containerMenu.broadcastChanges();
        MenuTransfers.MenuSnapshot before = MenuTransfers.captureAllMenuSlotCounts(companion, currentMenuGen);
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
        AbstractContainerMenu furnaceMenu = companion.containerMenu;
        SmeltingLayout layout = (furnaceMenu != null && furnaceMenu != companion.inventoryMenu)
            ? findSmeltingLayout(furnaceMenu, companion, recipe)
            : null;
        if (recipe == null || lookup == null || before == null || layout == null) {
            return failDelta(prepared.workstationPos(), prepared.menuContainerId(), prepared.containerSlotCount(),
                prepared.menuGeneration(), "Furnace/smelter menu unavailable for smelt_load");
        }
        BooleanSupplier canContinue = () -> (isStoppedSupplier == null || !isStoppedSupplier.getAsBoolean())
            && companion.isAlive()
            && !companion.isRemoved()
            && companion.containerMenu == furnaceMenu
            && furnaceMenu.containerId == prepared.menuContainerId()
            && (prepared.workstationPos() == null
                || accessPolicy.checkContainerAccess(level, prepared.workstationPos()) == AccessPolicy.ContainerAccess.ALLOWED);
        if (!canContinue.getAsBoolean() || !before.matchesLiveMenu(furnaceMenu, prepared.menuGeneration())) {
            return new MenuDeltaExecutionResult(
                ResultStatus.ABORTED, "smelt_load revoked or furnace menu replaced before click",
                prepared.workstationPos(), prepared.menuContainerId(), prepared.containerSlotCount(),
                prepared.menuGeneration(), before, before, Map.of(), false,
                lookup.outputItemId(), requestedCount
            );
        }

        Ingredient inputIng = recipe.getIngredients().isEmpty() ? Ingredient.EMPTY : recipe.getIngredients().get(0);
        ItemStack existingInput = furnaceMenu.slots.get(layout.inputSlot()).getItem();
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
                int srcSlot = findMatchingPlayerSlot(furnaceMenu, companion, inputIng, remainingBudget);
                if (srcSlot < 0) {
                    break;
                }
                String pickedId = PacketEvidenceBus.itemIdOf(furnaceMenu.slots.get(srcSlot).getItem());
                inputSlotToLoad = srcSlot;
                if (!moveOneItemViaClicks(furnaceMenu, companion, srcSlot, layout.inputSlot(), canContinue)) {
                    break;
                }
                decrementBudget(remainingBudget, pickedId);
            }
        }

        if (!canContinue.getAsBoolean()) {
            boolean sameWindow = before.matchesLiveMenu(companion.containerMenu, prepared.menuGeneration());
            MenuTransfers.MenuSnapshot afterAbort = MenuTransfers.captureAllMenuSlotCounts(
                companion, sameWindow ? prepared.menuGeneration() : -1L
            );
            MenuTransfers.ClickDiff abortDiff = MenuTransfers.diffClick(before, afterAbort, false);
            return new MenuDeltaExecutionResult(
                abortDiff.menuReplaced() ? ResultStatus.FAILED : ResultStatus.ABORTED,
                abortDiff.menuReplaced() ? "Furnace menu closed or replaced during smelt_load" : "smelt_load aborted mid-operation",
                prepared.workstationPos(), prepared.menuContainerId(), prepared.containerSlotCount(),
                prepared.menuGeneration(), before, afterAbort,
                abortDiff.changedSlots(), abortDiff.carriedChanged(), lookup.outputItemId(), requestedCount
            );
        }

        ItemStack afterInput = furnaceMenu.slots.get(layout.inputSlot()).getItem();
        if (afterInput.isEmpty() || !inputIng.test(afterInput)) {
            returnCarriedToInventory(furnaceMenu, companion, canContinue);
            if (before.matchesLiveMenu(companion.containerMenu, prepared.menuGeneration())) {
                furnaceMenu.broadcastChanges();
            }
            MenuTransfers.MenuSnapshot afterNoInput = MenuTransfers.captureAllMenuSlotCounts(
                companion, before.matchesLiveMenu(companion.containerMenu, prepared.menuGeneration()) ? prepared.menuGeneration() : -1L
            );
            MenuTransfers.ClickDiff diffNoInput = MenuTransfers.diffClick(before, afterNoInput, false);
            return new MenuDeltaExecutionResult(
                diffNoInput.menuReplaced()
                    ? ResultStatus.FAILED
                    : classifyPostClickResult(ResultStatus.INSUFFICIENT_STOCK, !diffNoInput.changedSlots().isEmpty(), diffNoInput.carriedChanged()),
                diffNoInput.menuReplaced() ? "Furnace menu closed or replaced during smelt_load" : "Missing smelt input ingredient for " + lookup.recipeId(),
                prepared.workstationPos(), prepared.menuContainerId(), prepared.containerSlotCount(),
                prepared.menuGeneration(), before, afterNoInput,
                diffNoInput.changedSlots(), diffNoInput.carriedChanged(), lookup.outputItemId(), requestedCount
            );
        }

        // Skip fuel insertion for electric/FE/solar furnaces with no fuel slot (fuelSlot == -1).
        if (layout.fuelSlot() >= 0) {
            ItemStack existingFuel = furnaceMenu.slots.get(layout.fuelSlot()).getItem();
            boolean isLit = furnaceMenu instanceof AbstractFurnaceMenu afm && afm.isLit();
            if (existingFuel.isEmpty() && !isLit) {
                int fuelSrc = findFuelPlayerSlot(furnaceMenu, companion, recipe.getType(), fuelItemId, inputSlotToLoad, remainingBudget);
                if (fuelSrc < 0) {
                    returnCarriedToInventory(furnaceMenu, companion, canContinue);
                    if (before.matchesLiveMenu(companion.containerMenu, prepared.menuGeneration())) {
                        furnaceMenu.broadcastChanges();
                    }
                    MenuTransfers.MenuSnapshot afterNoFuel = MenuTransfers.captureAllMenuSlotCounts(
                        companion, before.matchesLiveMenu(companion.containerMenu, prepared.menuGeneration()) ? prepared.menuGeneration() : -1L
                    );
                    MenuTransfers.ClickDiff diffNoFuel = MenuTransfers.diffClick(before, afterNoFuel, false);
                    return new MenuDeltaExecutionResult(
                        diffNoFuel.menuReplaced()
                            ? ResultStatus.FAILED
                            : (diffNoFuel.changedSlots().isEmpty() ? ResultStatus.INSUFFICIENT_STOCK : ResultStatus.ISSUED),
                        diffNoFuel.menuReplaced() ? "Furnace menu closed or replaced during smelt_load" : "No valid fuel available for " + lookup.recipeId(),
                        prepared.workstationPos(), prepared.menuContainerId(), prepared.containerSlotCount(),
                        prepared.menuGeneration(), before, afterNoFuel, diffNoFuel.changedSlots(),
                        diffNoFuel.carriedChanged(), lookup.outputItemId(), requestedCount
                    );
                }
                ItemStack chosenStack = furnaceMenu.slots.get(fuelSrc).getItem();
                String chosenFuelId = PacketEvidenceBus.itemIdOf(chosenStack);
                int burnTime = ForgeHooks.getBurnTime(chosenStack, recipe.getType());
                int fuelNeeded = computeFuelItemsNeeded(Math.max(1, requestedCount), burnTime);
                for (int f = 0; f < fuelNeeded && canContinue.getAsBoolean(); f++) {
                    int slotNow = findFuelPlayerSlot(furnaceMenu, companion, recipe.getType(), chosenFuelId, inputSlotToLoad, remainingBudget);
                    if (slotNow < 0) {
                        break;
                    }
                    if (!moveOneItemViaClicks(furnaceMenu, companion, slotNow, layout.fuelSlot(), canContinue)) {
                        break;
                    }
                    decrementBudget(remainingBudget, chosenFuelId);
                }
            }
        }

        boolean aborted = !canContinue.getAsBoolean();
        if (!aborted) {
            returnCarriedToInventory(furnaceMenu, companion, canContinue);
        }
        boolean sameWindow = before.matchesLiveMenu(companion.containerMenu, prepared.menuGeneration());
        if (sameWindow) {
            furnaceMenu.broadcastChanges();
        }

        MenuTransfers.MenuSnapshot after = MenuTransfers.captureAllMenuSlotCounts(
            companion, sameWindow ? prepared.menuGeneration() : -1L
        );
        MenuTransfers.ClickDiff diff = MenuTransfers.diffClick(before, after, false);
        if (diff.menuReplaced()) {
            return new MenuDeltaExecutionResult(
                ResultStatus.FAILED, "Furnace menu closed or replaced during smelt_load",
                prepared.workstationPos(), prepared.menuContainerId(), prepared.containerSlotCount(),
                prepared.menuGeneration(), before, after, Map.of(), false,
                lookup.outputItemId(), requestedCount
            );
        }
        if (aborted) {
            return new MenuDeltaExecutionResult(
                ResultStatus.ABORTED, "smelt_load aborted mid-operation",
                prepared.workstationPos(), prepared.menuContainerId(), prepared.containerSlotCount(),
                prepared.menuGeneration(), before, after, diff.changedSlots(), diff.carriedChanged(),
                lookup.outputItemId(), requestedCount
            );
        }
        if (!diff.hasAnyMutation()) {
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
            prepared.menuGeneration(), before, after, diff.changedSlots(), diff.carriedChanged(),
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
        AbstractContainerMenu furnaceMenu = companion.containerMenu;
        SmeltingLayout layout = (furnaceMenu != null && furnaceMenu != companion.inventoryMenu)
            ? findSmeltingLayout(furnaceMenu, companion, null)
            : null;
        if (layout == null) {
            return failDelta(furnacePos, -1, 0, currentMenuGen, "Furnace/smelter menu not open for smelt_collect");
        }
        if (expectedMenuGen > 0L && expectedMenuGen != currentMenuGen) {
            return failDelta(furnacePos, furnaceMenu.containerId,
                MenuTransfers.computeContainerSlotCount(furnaceMenu, companion), currentMenuGen,
                "Menu generation mismatch (expected=" + expectedMenuGen + ", current=" + currentMenuGen + ")");
        }
        if (furnacePos != null && accessPolicy.checkContainerAccess(level, furnacePos) != AccessPolicy.ContainerAccess.ALLOWED) {
            return new MenuDeltaExecutionResult(
                ResultStatus.PROTECTION_DENIED, "Furnace at " + furnacePos.key() + " denied by protection",
                furnacePos, furnaceMenu.containerId, MenuTransfers.computeContainerSlotCount(furnaceMenu, companion),
                currentMenuGen, null, null, Map.of(), false, "minecraft:air", 0
            );
        }
        MenuTransfers.MenuSnapshot before = MenuTransfers.captureAllMenuSlotCounts(companion, currentMenuGen);
        ItemStack resultStack = furnaceMenu.slots.get(layout.outputSlot()).getItem();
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
        int freeCap = MenuTransfers.computeFreeCapacityByRole(furnaceMenu, companion, true, resultStack);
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
        int initialContainerId = furnaceMenu.containerId;
        BooleanSupplier canContinue = () -> (isStoppedSupplier == null || !isStoppedSupplier.getAsBoolean())
            && companion.isAlive()
            && !companion.isRemoved()
            && companion.containerMenu == furnaceMenu
            && furnaceMenu.containerId == initialContainerId
            && (furnacePos == null || accessPolicy.checkContainerAccess(level, furnacePos) == AccessPolicy.ContainerAccess.ALLOWED);
        MenuTransfers.ClickExecutionResult clickRes = MenuTransfers.executeGuardedWorkstationClick(
            companion, layout.outputSlot(), 0, ClickType.QUICK_MOVE,
            expectedMenuGen, currentMenuGen, canContinue
        );
        if (clickRes.abortedBeforeClick()) {
            return new MenuDeltaExecutionResult(
                furnacePos != null && accessPolicy.checkContainerAccess(level, furnacePos) != AccessPolicy.ContainerAccess.ALLOWED
                    ? ResultStatus.PROTECTION_DENIED : ResultStatus.ABORTED,
                clickRes.detail(), furnacePos, before.containerId(), before.containerSlotCount(),
                currentMenuGen, before, before, Map.of(), false, outId, 0
            );
        }
        boolean sameWindow = !clickRes.menuReplaced() && before.matchesLiveMenu(companion.containerMenu, currentMenuGen);
        MenuTransfers.MenuSnapshot after = MenuTransfers.captureAllMenuSlotCounts(
            companion, sameWindow ? currentMenuGen : -1L
        );
        MenuTransfers.ClickDiff transferDiff = MenuTransfers.diffTransfer(before, after, false, outId);
        if (transferDiff.menuReplaced()) {
            return new MenuDeltaExecutionResult(
                ResultStatus.FAILED, "Furnace menu closed or replaced during smelt_collect",
                furnacePos, before.containerId(), before.containerSlotCount(),
                currentMenuGen, before, after, Map.of(), false, outId, 0
            );
        }
        if (transferDiff.netMoved() <= 0) {
            if (transferDiff.hasAnyMutation()) {
                return new MenuDeltaExecutionResult(
                    ResultStatus.FAILED,
                    "Furnace output collect mutated slots/cursor without net inventory gain (" + transferDiff.detail() + ")",
                    furnacePos, before.containerId(), before.containerSlotCount(),
                    currentMenuGen, before, after, transferDiff.changedSlots(), transferDiff.carriedChanged(), outId, 0
                );
            }
            return new MenuDeltaExecutionResult(
                ResultStatus.NO_OP, "Furnace output collect caused no slot change",
                furnacePos, before.containerId(), before.containerSlotCount(),
                currentMenuGen, before, after, Map.of(), false, outId, 0
            );
        }
        int collectedCount = Math.min(Math.max(0, maxCollectCount), transferDiff.netMoved());
        return new MenuDeltaExecutionResult(
            ResultStatus.ISSUED, "Collected furnace output " + outId + "x" + collectedCount,
            furnacePos, before.containerId(), before.containerSlotCount(),
            currentMenuGen, before, after, transferDiff.changedSlots(), transferDiff.carriedChanged(), outId, collectedCount
        );
    }

    @Nullable
    public static FurnaceStatusSnapshot inspectFurnace(
        CompanionPlayer companion,
        @Nullable PacketEvidenceBus evidenceBus,
        long menuGeneration
    ) {
        AbstractContainerMenu menu = companion != null ? companion.containerMenu : null;
        SmeltingLayout layout = (menu != null && menu != companion.inventoryMenu)
            ? findSmeltingLayout(menu, companion, null)
            : null;
        return inspectFurnace(companion, layout);
    }

    @Nullable
    public static FurnaceStatusSnapshot inspectFurnace(
        CompanionPlayer companion,
        @Nullable SmeltingLayout layout
    ) {
        if (companion == null || layout == null) {
            return null;
        }
        AbstractContainerMenu menu = companion.containerMenu;
        if (menu == null || menu == companion.inventoryMenu) {
            return null;
        }
        int size = menu.slots.size();
        if (layout.inputSlot() < 0 || layout.inputSlot() >= size
            || layout.outputSlot() < 0 || layout.outputSlot() >= size
            || layout.fuelSlot() < -1 || layout.fuelSlot() >= size) {
            return null;
        }
        boolean isVanilla = menu instanceof AbstractFurnaceMenu;
        int litTime = isVanilla ? (((AbstractFurnaceMenu) menu).isLit() ? 1 : 0) : 0;
        int cookProgress = isVanilla ? ((AbstractFurnaceMenu) menu).getBurnProgress() : -1;
        int cookTotal = isVanilla ? 24 : -1;
        ItemStack in = menu.slots.get(layout.inputSlot()).getItem();
        ItemStack fuel = layout.fuelSlot() >= 0 ? menu.slots.get(layout.fuelSlot()).getItem() : ItemStack.EMPTY;
        ItemStack res = menu.slots.get(layout.outputSlot()).getItem();
        return new FurnaceStatusSnapshot(
            litTime, cookProgress, cookTotal,
            in.isEmpty() ? 0 : in.getCount(), PacketEvidenceBus.itemIdOf(in),
            fuel.isEmpty() ? 0 : fuel.getCount(), PacketEvidenceBus.itemIdOf(fuel),
            res.isEmpty() ? 0 : res.getCount(), PacketEvidenceBus.itemIdOf(res),
            litTime > 0,
            isVanilla
        );
    }

    public static boolean isSmeltingLayoutStable(
        @Nullable AbstractContainerMenu menu,
        @Nullable CompanionPlayer companion,
        @Nullable SmeltingLayout layout
    ) {
        if (menu == null || layout == null || companion == null || menu == companion.inventoryMenu) {
            return false;
        }
        int size = menu.slots.size();
        if (menu instanceof AbstractFurnaceMenu) {
            return layout.inputSlot() == AbstractFurnaceMenu.INGREDIENT_SLOT
                && layout.fuelSlot() == AbstractFurnaceMenu.FUEL_SLOT
                && layout.outputSlot() == AbstractFurnaceMenu.RESULT_SLOT
                && layout.inputSlot() >= 0 && layout.inputSlot() < size
                && layout.fuelSlot() >= 0 && layout.fuelSlot() < size
                && layout.outputSlot() >= 0 && layout.outputSlot() < size;
        }
        if (layout.inputSlot() < 0 || layout.inputSlot() >= size
            || layout.outputSlot() < 0 || layout.outputSlot() >= size
            || layout.fuelSlot() < -1 || layout.fuelSlot() >= size) {
            return false;
        }
        if (layout.inputSlot() == layout.outputSlot()
            || (layout.fuelSlot() >= 0 && (layout.fuelSlot() == layout.inputSlot() || layout.fuelSlot() == layout.outputSlot()))) {
            return false;
        }
        Slot inSlot = menu.slots.get(layout.inputSlot());
        Slot outSlot = menu.slots.get(layout.outputSlot());
        if (MenuTransfers.isPlayerInventorySlot(inSlot, companion)
            || MenuTransfers.isPlayerInventorySlot(outSlot, companion)) {
            return false;
        }
        if (layout.fuelSlot() >= 0 && MenuTransfers.isPlayerInventorySlot(menu.slots.get(layout.fuelSlot()), companion)) {
            return false;
        }
        ItemStack nonFuelProbe = new ItemStack(Items.IRON_ORE);
        return outSlot.mayPickup(companion) && !outSlot.mayPlace(nonFuelProbe);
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
    private static List<GridPlacement> buildGridPlacements(
        Recipe<?> recipe,
        int[] gridSlots,
        int gridWidth,
        int gridHeight
    ) {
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
                    int gridIdx = row * gridWidth + col;
                    if (idx < ings.size() && !ings.get(idx).isEmpty()) {
                        if (gridIdx >= gridSlots.length) return null;
                        placements.add(new GridPlacement(gridSlots[gridIdx], ings.get(idx)));
                    }
                }
            }
            return placements;
        }
        int nextIdx = 0;
        for (Ingredient ing : ings) {
            if (ing.isEmpty()) continue;
            if (nextIdx >= gridSlots.length) return null;
            placements.add(new GridPlacement(gridSlots[nextIdx++], ing));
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
        Ingredient ing,
        @Nullable Map<String, Integer> remainingBudget
    ) {
        for (int i = 0; i < menu.slots.size(); i++) {
            Slot slot = menu.slots.get(i);
            if (!MenuTransfers.isPlayerInventorySlot(slot, companion)) continue;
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
        RecipeType<?> recipeType,
        @Nullable String fuelItemId,
        int avoidSlot,
        @Nullable Map<String, Integer> remainingBudget
    ) {
        boolean explicit = fuelItemId != null && !fuelItemId.isBlank();
        String explicitId = explicit ? fuelItemId.trim() : null;
        List<FuelCandidate> candidates = new ArrayList<>();
        for (int i = 0; i < menu.slots.size(); i++) {
            Slot slot = menu.slots.get(i);
            if (!MenuTransfers.isPlayerInventorySlot(slot, companion)) continue;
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
        BooleanSupplier canContinue
    ) {
        if (!canContinue.getAsBoolean() || companion.containerMenu != menu || !menu.getCarried().isEmpty()) return false;
        Slot source = menu.slots.get(srcSlot);
        Slot destination = menu.slots.get(dstSlot);
        ItemStack srcStack = source.getItem().copy();
        if (!MenuTransfers.isPlayerInventorySlot(source, companion) || !source.isActive() || !source.mayPickup(companion)
            || srcStack.isEmpty() || !destination.isActive() || !destination.mayPlace(srcStack)
            || !canContinue.getAsBoolean()) return false;
        menu.clicked(srcSlot, 0, ClickType.PICKUP, companion);
        if (!canContinue.getAsBoolean() || companion.containerMenu != menu) return false;
        if (menu.getCarried().isEmpty() || !ItemStack.isSameItemSameTags(menu.getCarried(), srcStack)) return false;
        int carriedBefore = menu.getCarried().getCount();
        menu.clicked(dstSlot, 1, ClickType.PICKUP, companion);
        if (!canContinue.getAsBoolean() || companion.containerMenu != menu) return false;
        int carriedAfter = menu.getCarried().isEmpty() ? 0 : menu.getCarried().getCount();
        if (!menu.getCarried().isEmpty()) {
            // Return remaining stack back to source slot first, then any eligible player slot.
            Slot orig = menu.slots.get(srcSlot);
            ItemStack origStack = orig.getItem();
            ItemStack carried = menu.getCarried();
            if (orig.mayPlace(carried) && (origStack.isEmpty() || ItemStack.isSameItemSameTags(origStack, carried))
                && canContinue.getAsBoolean()) {
                menu.clicked(srcSlot, 0, ClickType.PICKUP, companion);
            }
            returnCarriedToInventory(menu, companion, canContinue);
        }
        return carriedAfter < carriedBefore;
    }

    private static boolean clearSlotsToInventory(
        AbstractContainerMenu menu,
        CompanionPlayer companion,
        int[] slotIndices,
        BooleanSupplier canContinue
    ) {
        for (int idx : slotIndices) {
            if (idx < 0 || idx >= menu.slots.size()) continue;
            if (menu.slots.get(idx).getItem().isEmpty()) continue;
            if (!canContinue.getAsBoolean() || companion.containerMenu != menu) return false;
            menu.clicked(idx, 0, ClickType.QUICK_MOVE, companion);
            if (!canContinue.getAsBoolean() || companion.containerMenu != menu) return false;
            if (!menu.slots.get(idx).getItem().isEmpty()) {
                returnCarriedToInventory(menu, companion, canContinue);
                return false;
            }
        }
        return true;
    }

    private static void returnCarriedToInventory(
        AbstractContainerMenu menu,
        CompanionPlayer companion,
        BooleanSupplier canContinue
    ) {
        for (int attempt = 0; attempt < 36 && !menu.getCarried().isEmpty(); attempt++) {
            if (!canContinue.getAsBoolean() || companion.containerMenu != menu) break;
            ItemStack carried = menu.getCarried();
            int target = -1;
            for (int i = 0; i < menu.slots.size(); i++) {
                Slot slot = menu.slots.get(i);
                if (!MenuTransfers.isPlayerInventorySlot(slot, companion)) continue;
                ItemStack st = slot.getItem();
                int cap = Math.min(carried.getMaxStackSize(), MenuTransfers.slotLimit(slot, carried));
                if (!st.isEmpty() && slot.mayPlace(carried)
                    && ItemStack.isSameItemSameTags(st, carried) && st.getCount() < cap) {
                    target = i;
                    break;
                }
            }
            if (target < 0) {
                for (int i = 0; i < menu.slots.size(); i++) {
                    Slot slot = menu.slots.get(i);
                    if (!MenuTransfers.isPlayerInventorySlot(slot, companion)) continue;
                    if (slot.getItem().isEmpty() && slot.mayPlace(carried)) {
                        target = i;
                        break;
                    }
                }
            }
            if (target < 0 || !canContinue.getAsBoolean()) break;
            int before = carried.getCount();
            menu.clicked(target, 0, ClickType.PICKUP, companion);
            if (companion.containerMenu != menu) break;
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
