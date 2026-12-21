package io.github.zhangshaozaici.geminiovo.interaction;

import io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer;
import io.github.zhangshaozaici.geminiovo.evidence.PacketEvidenceBus;
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto;
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy;
import net.minecraft.core.BlockPos;
import net.minecraft.core.Direction;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.world.InteractionHand;
import net.minecraft.world.InteractionResult;
import net.minecraft.world.inventory.AbstractContainerMenu;
import net.minecraft.world.inventory.ClickType;
import net.minecraft.world.inventory.Slot;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.level.ClipContext;
import net.minecraft.world.phys.BlockHitResult;
import net.minecraft.world.phys.HitResult;
import net.minecraft.world.phys.Vec3;

import java.util.HashMap;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.function.BooleanSupplier;
import javax.annotation.Nullable;

/**
 * Performs genuine Minecraft container menu open, close, and slot-click transfers
 * using CompanionPlayer's own independent AbstractContainerMenu and cursor, verifying
 * effects synchronously via BEFORE vs AFTER MenuSnapshot diffs.
 * Never mutates container/inventory ItemStacks directly behind the menu's back.
 */
public final class MenuTransfers {

    public record OpenResult(boolean ok, int containerId, int containerSlotCount, String detail) {}

    public record BaselineSnapshot(
        int containerId,
        int containerSlotCount,
        int totalContainerItemCount,
        int totalCompanionItemCount,
        int carriedCount,
        Map<Integer, Integer> menuSlotCounts,
        Map<Integer, Integer> playerSlotCounts
    ) {}

    public record MenuSnapshot(
        int containerId,
        int containerSlotCount,
        Map<Integer, PacketEvidenceBus.SlotItemSnapshot> slots,
        Map<Integer, Boolean> playerSlots,
        String carriedItemId,
        int carriedCount
    ) {
        public Map<Integer, PacketEvidenceBus.SlotItemSnapshot> diffSlotsAgainst(MenuSnapshot other) {
            Map<Integer, PacketEvidenceBus.SlotItemSnapshot> changed = new HashMap<>();
            for (Integer idx : slots.keySet()) {
                PacketEvidenceBus.SlotItemSnapshot before = slots.get(idx);
                PacketEvidenceBus.SlotItemSnapshot after = other.slots.get(idx);
                if (!Objects.equals(before, after) && after != null) {
                    changed.put(idx, after);
                }
            }
            for (Integer idx : other.slots.keySet()) {
                if (!slots.containsKey(idx)) {
                    changed.put(idx, other.slots.get(idx));
                }
            }
            return changed;
        }

        public boolean carriedDiffersFrom(MenuSnapshot other) {
            return !carriedItemId.equals(other.carriedItemId) || carriedCount != other.carriedCount;
        }
    }

    public record MenuClickGateResult(boolean allowed, boolean ambiguousSlot, String detail) {
        public static MenuClickGateResult allow() {
            return new MenuClickGateResult(true, false, "");
        }
        public static MenuClickGateResult ambiguous(String detail) {
            return new MenuClickGateResult(false, true, detail);
        }
        public static MenuClickGateResult reject(String detail) {
            return new MenuClickGateResult(false, false, detail);
        }
    }

    public record ClickExecutionResult(
        boolean clicked,
        boolean anyMoved,
        int containerSlotCount,
        String detail,
        boolean abortedBeforeClick,
        boolean abortedMidTransfer,
        boolean ambiguousSlot
    ) {
        public ClickExecutionResult(boolean clicked, boolean anyMoved, int containerSlotCount, String detail) {
            this(clicked, anyMoved, containerSlotCount, detail, false, false, false);
        }

        public ClickExecutionResult(
            boolean clicked,
            boolean anyMoved,
            int containerSlotCount,
            String detail,
            boolean abortedBeforeClick,
            boolean abortedMidTransfer
        ) {
            this(clicked, anyMoved, containerSlotCount, detail, abortedBeforeClick, abortedMidTransfer, false);
        }
    }

    private MenuTransfers() {}

    public static OpenResult openContainer(
        @Nullable ServerLevel level,
        @Nullable CompanionPlayer companion,
        @Nullable BlockPosDto pos,
        @Nullable PacketEvidenceBus menuTracker
    ) {
        if (level == null || companion == null || pos == null) {
            return new OpenResult(false, -1, 0, "Invalid container open arguments");
        }
        BlockPos mcPos = pos.toBlockPos();
        if (!level.hasChunkAt(mcPos)) {
            return new OpenResult(false, -1, 0, "Container chunk is unloaded");
        }
        double dist = pos.distanceTo(companion.getX(), companion.getEyeY(), companion.getZ());
        if (dist > 5.0) {
            return new OpenResult(false, -1, 0, "Container out of player reach (" + String.format("%.2f", dist) + " blocks)");
        }
        BlockHitResult losHit = level.clip(new ClipContext(
            companion.getEyePosition(),
            Vec3.atCenterOf(mcPos),
            ClipContext.Block.COLLIDER,
            ClipContext.Fluid.NONE,
            companion
        ));
        if (losHit.getType() == HitResult.Type.BLOCK && !losHit.getBlockPos().equals(mcPos)) {
            return new OpenResult(false, -1, 0, "Container obstructed by solid block at " + losHit.getBlockPos().toShortString());
        }
        // Close any stale menu cleanly first
        if (companion.containerMenu != companion.inventoryMenu) {
            companion.closeContainer();
            if (menuTracker != null) {
                menuTracker.onMenuClosed();
            }
        }

        Vec3 center = Vec3.atCenterOf(mcPos);
        BlockHitResult hit = losHit.getType() == HitResult.Type.BLOCK && losHit.getBlockPos().equals(mcPos)
            ? losHit
            : new BlockHitResult(
                center,
                Direction.getNearest(
                    companion.getX() - center.x,
                    companion.getEyeY() - center.y,
                    companion.getZ() - center.z
                ),
                mcPos,
                false
            );
        companion.stepFacingToward(hit.getLocation(), CompanionPlayer.FacingOwner.AIM);
        companion.swing(InteractionHand.MAIN_HAND, true);
        InteractionResult interactRes = companion.gameMode.useItemOn(
            companion, level, companion.getMainHandItem(), InteractionHand.MAIN_HAND, hit
        );
        if (companion.containerMenu == companion.inventoryMenu) {
            return new OpenResult(false, -1, 0,
                "Block at " + pos.key() + " did not open a container menu (" + interactRes + ")");
        }
        if (menuTracker != null) {
            menuTracker.onMenuOpened(companion.containerMenu.containerId, pos, AccessPolicy.dimensionIdOf(level));
        }
        companion.containerMenu.broadcastFullState();
        int containerSlots = computeContainerSlotCount(companion.containerMenu, companion);
        return new OpenResult(true, companion.containerMenu.containerId, containerSlots, "opened");
    }

    public static BaselineSnapshot captureBaseline(CompanionPlayer companion, @Nullable String itemId) {
        AbstractContainerMenu menu = companion.containerMenu;
        int containerSlots = computeContainerSlotCount(menu, companion);
        Map<Integer, Integer> menuCounts = new HashMap<>();
        Map<Integer, Integer> playerCounts = new HashMap<>();
        int totalContainer = 0;
        int totalPlayer = 0;

        for (int i = 0; i < menu.slots.size(); i++) {
            Slot slot = menu.slots.get(i);
            ItemStack st = slot.getItem();
            int match = matchesItemId(st, itemId) ? st.getCount() : 0;
            if (!isPlayerInventorySlot(slot, companion)) {
                menuCounts.put(i, match);
                totalContainer += match;
            } else {
                playerCounts.put(i, match);
                totalPlayer += match;
            }
        }
        ItemStack carried = menu.getCarried();
        int carriedCount = matchesItemId(carried, itemId) ? carried.getCount() : 0;
        return new BaselineSnapshot(
            menu.containerId,
            containerSlots,
            totalContainer,
            totalPlayer,
            carriedCount,
            menuCounts,
            playerCounts
        );
    }

    public static Map<Integer, Integer> captureInventoryMenuSlotCounts(CompanionPlayer companion, @Nullable String itemId) {
        Map<Integer, Integer> counts = new HashMap<>();
        AbstractContainerMenu invMenu = companion.inventoryMenu;
        for (int i = 9; i < Math.min(45, invMenu.slots.size()); i++) {
            ItemStack st = invMenu.slots.get(i).getItem();
            int match = matchesItemId(st, itemId) ? st.getCount() : 0;
            counts.put(i, match);
        }
        return counts;
    }

    private static boolean matchesItemId(@Nullable ItemStack stack, @Nullable String itemId) {
        if (itemId == null || itemId.isBlank() || stack == null || stack.isEmpty()) {
            return false;
        }
        return itemId.equals(PacketEvidenceBus.itemIdOf(stack));
    }

    public static boolean isPlayerInventorySlot(@Nullable Slot slot, @Nullable CompanionPlayer companion) {
        return slot != null && companion != null && slot.container == companion.getInventory();
    }

    public static boolean isStructurallySafeStorageMenu(
        @Nullable AbstractContainerMenu menu,
        @Nullable CompanionPlayer companion
    ) {
        if (menu == null || companion == null || menu == companion.inventoryMenu) {
            return false;
        }
        for (Slot slot : menu.slots) {
            if (isPlayerInventorySlot(slot, companion)) continue;
            ItemStack st = slot.getItem();
            if (slot.mayPickup(companion) || (!st.isEmpty() && slot.mayPlace(st)) || slot.getMaxStackSize() > 0) {
                return true;
            }
        }
        return false;
    }

    public static MenuSnapshot captureAllMenuSlotCounts(CompanionPlayer companion) {
        AbstractContainerMenu menu = companion.containerMenu;
        Map<Integer, PacketEvidenceBus.SlotItemSnapshot> slotMap = new HashMap<>();
        Map<Integer, Boolean> playerMap = new HashMap<>();
        int nonPlayerCount = 0;
        for (int i = 0; i < menu.slots.size(); i++) {
            Slot slot = menu.slots.get(i);
            ItemStack st = slot.getItem();
            slotMap.put(i, PacketEvidenceBus.captureItemStack(i, st));
            boolean isPlayer = isPlayerInventorySlot(slot, companion);
            playerMap.put(i, isPlayer);
            if (!isPlayer) {
                nonPlayerCount++;
            }
        }
        ItemStack carried = menu.getCarried();
        return new MenuSnapshot(
            menu.containerId,
            nonPlayerCount,
            slotMap,
            playerMap,
            PacketEvidenceBus.itemIdOf(carried),
            carried.isEmpty() ? 0 : carried.getCount()
        );
    }

    /**
     * Single source of truth for whether an external menu slot click should be blocked.
     * Classifies slots structurally using container ownership, mayPickup, mayPlace, and
     * getMaxStackSize so Iron Chests, Sophisticated Storage, drawers, crates, barrels,
     * and machine output slots work without false AMBIGUOUS_SLOT freezes.
     */
    @Nullable
    public static String classifyExternalSlotGateReason(
        CompanionPlayer companion,
        AbstractContainerMenu menu,
        int slotIndex,
        @Nullable ClickType clickType
    ) {
        if (slotIndex < 0 || slotIndex >= menu.slots.size()) {
            return "Menu slot index out of bounds: " + slotIndex;
        }
        ClickType effType = clickType == null ? ClickType.PICKUP : clickType;
        Slot slot = menu.slots.get(slotIndex);
        if (isPlayerInventorySlot(slot, companion)) {
            return null;
        }
        boolean canPickup = slot.mayPickup(companion);
        ItemStack carried = menu.getCarried();
        boolean canPlaceCarried = !carried.isEmpty() && slot.mayPlace(carried);
        if (effType == ClickType.QUICK_MOVE && !canPickup) {
            return "Slot " + slotIndex + " disallows pickup in " + menu.getClass().getSimpleName();
        }
        if (effType == ClickType.PICKUP && !canPickup && !canPlaceCarried) {
            return "Slot " + slotIndex + " disallows pickup and placing held cursor item in " + menu.getClass().getSimpleName();
        }
        if (effType == ClickType.SWAP
            || effType == ClickType.THROW
            || effType == ClickType.PICKUP_ALL
            || effType == ClickType.QUICK_CRAFT) {
            if (!isStructurallySafeStorageMenu(menu, companion)) {
                return effType.name() + " click on non-interactive menu " + menu.getClass().getSimpleName();
            }
        }
        return null;
    }

    public static MenuClickGateResult checkSelfSwapGate(
        @Nullable CompanionPlayer companion,
        @Nullable MenuSession.Snapshot session,
        @Nullable String menuOrigin,
        @Nullable String expectedSelfViewId,
        int slotIndex,
        int button,
        @Nullable ClickType clickType
    ) {
        String normOrigin = menuOrigin == null ? "" : menuOrigin.trim().toLowerCase(Locale.ROOT);
        if (!"self".equals(normOrigin)) {
            return MenuClickGateResult.reject("Self inventory click requires explicit menu_origin='self'");
        }
        if (expectedSelfViewId == null || expectedSelfViewId.isBlank()) {
            return MenuClickGateResult.reject("Self inventory SWAP requires non-empty self_view_id");
        }
        if (companion == null || companion.isRemoved() || companion.containerMenu == null || companion.inventoryMenu == null) {
            return MenuClickGateResult.reject("Companion inventory menu unavailable");
        }
        if (companion.containerMenu != companion.inventoryMenu || companion.containerMenu.containerId != 0) {
            return MenuClickGateResult.reject("External container menu is open; refusing self inventory SWAP");
        }
        if (session == null || !session.isSelfInventory()) {
            String detail = (session == null || session.reason().isBlank())
                ? "MenuSession is not in SELF_INVENTORY state"
                : "MenuSession is not in SELF_INVENTORY state: " + session.reason();
            return MenuClickGateResult.reject(detail);
        }
        if (!session.matchesSelfView(expectedSelfViewId)) {
            return MenuClickGateResult.reject(
                "Stale or mismatched self_view_id (expected=" + expectedSelfViewId + ", current=" + session.selfViewId() + ")"
            );
        }
        if (clickType != ClickType.SWAP) {
            return MenuClickGateResult.reject("Self inventory only permits click_type='SWAP'");
        }
        if (slotIndex < 9 || slotIndex > 35) {
            return MenuClickGateResult.reject("Self inventory SWAP requires slot_index in 9..35");
        }
        if (button < 0 || button > 8) {
            return MenuClickGateResult.reject("Self inventory SWAP requires button in 0..8 (hotbar 36..44)");
        }
        AbstractContainerMenu menu = companion.inventoryMenu;
        int hotbarMenuSlot = 36 + button;
        if (slotIndex >= menu.slots.size() || hotbarMenuSlot >= menu.slots.size()) {
            return MenuClickGateResult.reject(
                "Self inventory menu slot out of bounds (slot=" + slotIndex + ", hotbar=" + hotbarMenuSlot
                    + ", size=" + menu.slots.size() + ")"
            );
        }
        if (!menu.getCarried().isEmpty()) {
            return MenuClickGateResult.reject("Companion cursor is non-empty; refusing self inventory SWAP");
        }
        Slot mainSlot = menu.slots.get(slotIndex);
        Slot hotbarSlot = menu.slots.get(hotbarMenuSlot);
        if (!isPlayerInventorySlot(mainSlot, companion) || !isPlayerInventorySlot(hotbarSlot, companion)) {
            return MenuClickGateResult.reject("Self inventory SWAP target slots do not belong to companion inventory");
        }
        if (!mainSlot.mayPickup(companion) || !hotbarSlot.mayPickup(companion)) {
            return MenuClickGateResult.reject("Self inventory SWAP blocked: slot disallows pickup");
        }
        ItemStack mainStack = mainSlot.getItem();
        ItemStack hotbarStack = hotbarSlot.getItem();
        if (!mainStack.isEmpty() && !hotbarSlot.mayPlace(mainStack)) {
            return MenuClickGateResult.reject("Self inventory SWAP blocked: hotbar slot rejects main slot item");
        }
        if (!hotbarStack.isEmpty() && !mainSlot.mayPlace(hotbarStack)) {
            return MenuClickGateResult.reject("Self inventory SWAP blocked: main slot rejects hotbar slot item");
        }
        return MenuClickGateResult.allow();
    }

    public static ClickExecutionResult executeSelfSwap(
        CompanionPlayer companion,
        MenuSession.Snapshot session,
        @Nullable String menuOrigin,
        @Nullable String expectedSelfViewId,
        int slotIndex,
        int button,
        @Nullable ClickType clickType,
        @Nullable BooleanSupplier canContinue
    ) {
        MenuClickGateResult gate = checkSelfSwapGate(
            companion, session, menuOrigin, expectedSelfViewId, slotIndex, button, clickType
        );
        if (!gate.allowed()) {
            return new ClickExecutionResult(false, false, 0, gate.detail(), true, false, false);
        }
        if (canContinue != null && !canContinue.getAsBoolean()) {
            return new ClickExecutionResult(false, false, 0, "Self inventory SWAP revoked before click", true, false, false);
        }
        AbstractContainerMenu menu = companion.inventoryMenu;
        MenuSnapshot before = captureAllMenuSlotCounts(companion);
        menu.clicked(slotIndex, button, ClickType.SWAP, companion);
        menu.broadcastChanges();
        MenuSnapshot after = captureAllMenuSlotCounts(companion);
        Map<Integer, PacketEvidenceBus.SlotItemSnapshot> changed = before.diffSlotsAgainst(after);
        boolean carriedChanged = before.carriedDiffersFrom(after);
        boolean anyMoved = !changed.isEmpty() || carriedChanged;
        String detail = anyMoved
            ? "Self inventory SWAP verified: changedSlots=" + changed.size()
                + ", cursor=" + before.carriedItemId() + "x" + before.carriedCount()
                + "->" + after.carriedItemId() + "x" + after.carriedCount()
            : "Self inventory SWAP caused no slot or cursor change";
        return new ClickExecutionResult(true, anyMoved, 0, detail);
    }

    public static MenuClickGateResult checkMenuClickGate(
        CompanionPlayer companion,
        int slotIndex,
        int button,
        long expectedMenuGen,
        long currentMenuGen,
        boolean confirmAmbiguous
    ) {
        return checkMenuClickGate(
            companion, slotIndex, button, ClickType.PICKUP, expectedMenuGen, currentMenuGen, confirmAmbiguous
        );
    }

    public static MenuClickGateResult checkMenuClickGate(
        CompanionPlayer companion,
        int slotIndex,
        int button,
        @Nullable ClickType clickType,
        long expectedMenuGen,
        long currentMenuGen,
        boolean confirmAmbiguous
    ) {
        AbstractContainerMenu menu = companion.containerMenu;
        if (menu == null || menu == companion.inventoryMenu) {
            return MenuClickGateResult.reject("No container menu open");
        }
        if (button < 0) {
            return MenuClickGateResult.reject("Invalid menu click button: " + button);
        }
        if (slotIndex < 0 || slotIndex >= menu.slots.size()) {
            return MenuClickGateResult.reject("Menu slot index out of bounds: " + slotIndex + " (size=" + menu.slots.size() + ")");
        }
        if (expectedMenuGen > 0L && expectedMenuGen != currentMenuGen) {
            return MenuClickGateResult.reject(
                "Menu generation mismatch (expected=" + expectedMenuGen + ", current=" + currentMenuGen + ")"
            );
        }
        boolean scopedConfirm = confirmAmbiguous && expectedMenuGen > 0L && expectedMenuGen == currentMenuGen;
        if (!scopedConfirm) {
            String reason = classifyExternalSlotGateReason(companion, menu, slotIndex, clickType);
            if (reason != null) {
                if (confirmAmbiguous) {
                    return MenuClickGateResult.ambiguous(
                        "Ambiguous slot confirmation requires matching expected_menu_gen (expected="
                            + expectedMenuGen + ", current=" + currentMenuGen + "): " + reason
                    );
                }
                return MenuClickGateResult.ambiguous(
                    "Ambiguous slot gate blocked click: " + reason + " (confirm_ambiguous=true with matching expected_menu_gen required)"
                );
            }
        }
        return MenuClickGateResult.allow();
    }

    /**
     * Executes a single guarded menu click on companion.containerMenu and flushes genuine
     * server-side delta packets via menu.broadcastChanges().
     */
    public static ClickExecutionResult executeMenuClick(
        CompanionPlayer companion,
        int slotIndex,
        int button,
        ClickType clickType,
        long expectedMenuGen,
        long currentMenuGen,
        boolean confirmAmbiguous,
        @Nullable BooleanSupplier canContinue
    ) {
        return executeMenuClickInternal(
            companion, slotIndex, button, clickType, expectedMenuGen, currentMenuGen, confirmAmbiguous, false, canContinue
        );
    }

    static ClickExecutionResult executeGuardedWorkstationClick(
        CompanionPlayer companion,
        int slotIndex,
        int button,
        ClickType clickType,
        long expectedMenuGen,
        long currentMenuGen,
        @Nullable BooleanSupplier canContinue
    ) {
        return executeMenuClickInternal(
            companion, slotIndex, button, clickType, expectedMenuGen, currentMenuGen, true, true, canContinue
        );
    }

    private static ClickExecutionResult executeMenuClickInternal(
        CompanionPlayer companion,
        int slotIndex,
        int button,
        @Nullable ClickType clickType,
        long expectedMenuGen,
        long currentMenuGen,
        boolean confirmAmbiguous,
        boolean verifiedVanillaWorkstation,
        @Nullable BooleanSupplier canContinue
    ) {
        ClickType effectiveType = clickType == null ? ClickType.PICKUP : clickType;
        AbstractContainerMenu menu = companion.containerMenu;
        int containerSlots = menu == null ? 0 : computeContainerSlotCount(menu, companion);
        if (verifiedVanillaWorkstation) {
            if (menu == null || menu == companion.inventoryMenu) {
                return new ClickExecutionResult(false, false, containerSlots, "No container menu open", true, false, false);
            }
            if (button < 0 || slotIndex < 0 || slotIndex >= menu.slots.size()) {
                return new ClickExecutionResult(false, false, containerSlots, "Invalid menu click slot or button", true, false, false);
            }
            if (expectedMenuGen > 0L && expectedMenuGen != currentMenuGen) {
                return new ClickExecutionResult(false, false, containerSlots,
                    "Menu generation mismatch (expected=" + expectedMenuGen + ", current=" + currentMenuGen + ")", true, false, false);
            }
        } else {
            MenuClickGateResult gate = checkMenuClickGate(
                companion, slotIndex, button, effectiveType, expectedMenuGen, currentMenuGen, confirmAmbiguous
            );
            if (gate.ambiguousSlot()) {
                return new ClickExecutionResult(false, false, containerSlots, gate.detail(), true, false, true);
            }
            if (!gate.allowed()) {
                return new ClickExecutionResult(false, false, containerSlots, gate.detail(), true, false, false);
            }
        }
        if (canContinue != null && !canContinue.getAsBoolean()) {
            return new ClickExecutionResult(false, false, containerSlots, "Menu click revoked before click", true, false, false);
        }
        MenuSnapshot before = captureAllMenuSlotCounts(companion);
        menu.clicked(slotIndex, button, effectiveType, companion);
        menu.broadcastChanges();
        MenuSnapshot after = captureAllMenuSlotCounts(companion);
        Map<Integer, PacketEvidenceBus.SlotItemSnapshot> changed = before.diffSlotsAgainst(after);
        boolean carriedChanged = before.carriedDiffersFrom(after);
        boolean anyMoved = !changed.isEmpty() || carriedChanged;
        String detail = anyMoved
            ? "Menu click verified: changedSlots=" + changed.size()
                + ", cursor=" + before.carriedItemId() + "x" + before.carriedCount()
                + "->" + after.carriedItemId() + "x" + after.carriedCount()
            : "Menu click caused no slot or cursor change";
        return new ClickExecutionResult(true, anyMoved, after.containerSlotCount(), detail);
    }

    /**
     * Executes genuine player slot clicks inside companion.containerMenu to take up to `requestedCount`
     * items of `itemId` into companion's inventory, then invokes broadcastChanges() so the server
     * emits genuine ClientboundContainerSetSlotPacket sync packets through CompanionConnection.
     */
    public static ClickExecutionResult executeTake(
        CompanionPlayer companion,
        @Nullable String itemId,
        int requestedCount
    ) {
        return executeTransfer(companion, itemId, requestedCount, true, 0L, 0L, false, null);
    }

    public static ClickExecutionResult executeTake(
        CompanionPlayer companion,
        @Nullable String itemId,
        int requestedCount,
        @Nullable BooleanSupplier canContinueClick
    ) {
        return executeTransfer(companion, itemId, requestedCount, true, 0L, 0L, false, canContinueClick);
    }

    public static ClickExecutionResult executeTake(
        CompanionPlayer companion,
        @Nullable String itemId,
        int requestedCount,
        long expectedMenuGen,
        long currentMenuGen,
        boolean confirmAmbiguous,
        @Nullable BooleanSupplier canContinueClick
    ) {
        return executeTransfer(companion, itemId, requestedCount, true, expectedMenuGen, currentMenuGen, confirmAmbiguous, canContinueClick);
    }

    public static ClickExecutionResult executePut(
        CompanionPlayer companion,
        @Nullable String itemId,
        int requestedCount
    ) {
        return executeTransfer(companion, itemId, requestedCount, false, 0L, 0L, false, null);
    }

    public static ClickExecutionResult executePut(
        CompanionPlayer companion,
        @Nullable String itemId,
        int requestedCount,
        @Nullable BooleanSupplier canContinueClick
    ) {
        return executeTransfer(companion, itemId, requestedCount, false, 0L, 0L, false, canContinueClick);
    }

    public static ClickExecutionResult executePut(
        CompanionPlayer companion,
        @Nullable String itemId,
        int requestedCount,
        long expectedMenuGen,
        long currentMenuGen,
        boolean confirmAmbiguous,
        @Nullable BooleanSupplier canContinueClick
    ) {
        return executeTransfer(companion, itemId, requestedCount, false, expectedMenuGen, currentMenuGen, confirmAmbiguous, canContinueClick);
    }

    private static ClickExecutionResult executeTransfer(
        CompanionPlayer companion,
        @Nullable String itemId,
        int requestedCount,
        boolean isTake,
        long expectedMenuGen,
        long currentMenuGen,
        boolean confirmAmbiguous,
        @Nullable BooleanSupplier canContinueClick
    ) {
        AbstractContainerMenu menu = companion.containerMenu;
        if (menu == null || menu == companion.inventoryMenu) {
            return new ClickExecutionResult(false, false, 0, "No container menu open", true, false, false);
        }
        int containerSlots = computeContainerSlotCount(menu, companion);
        if (expectedMenuGen > 0L && expectedMenuGen != currentMenuGen) {
            return new ClickExecutionResult(false, false, containerSlots,
                "Menu generation mismatch (expected=" + expectedMenuGen + ", current=" + currentMenuGen + ")",
                true, false, false);
        }
        boolean scopedConfirm = confirmAmbiguous && expectedMenuGen > 0L && expectedMenuGen == currentMenuGen;
        if (containerSlots <= 0 && !scopedConfirm) {
            String msg = "No container slots present in " + menu.getClass().getSimpleName();
            return new ClickExecutionResult(false, false, containerSlots, msg, true, false, true);
        }
        if (itemId == null || itemId.isBlank()) {
            return new ClickExecutionResult(false, false, containerSlots, "No concrete itemId specified for transfer", true, false, false);
        }
        int remaining = Math.max(0, requestedCount);
        if (remaining == 0) {
            return new ClickExecutionResult(false, false, containerSlots, "Requested 0 items");
        }

        boolean srcIsPlayer = !isTake;
        boolean dstIsPlayer = isTake;

        int available = 0;
        boolean anyCapacity = false;
        for (int i = 0; i < menu.slots.size(); i++) {
            Slot slot = menu.slots.get(i);
            if (isPlayerInventorySlot(slot, companion) != srcIsPlayer) continue;
            if (!slot.mayPickup(companion)) continue;
            ItemStack st = slot.getItem();
            if (matchesItemId(st, itemId)) {
                available += st.getCount();
                if (!anyCapacity && computeFreeCapacityByRole(menu, companion, dstIsPlayer, st) > 0) {
                    anyCapacity = true;
                }
            }
        }
        if (available <= 0) {
            return new ClickExecutionResult(false, false, containerSlots,
                isTake ? "Container has 0 matching pickupable items" : "Companion has 0 matching items to put");
        }
        if (!anyCapacity) {
            return new ClickExecutionResult(false, false, containerSlots,
                (isTake ? "Companion inventory has 0 free capacity for " : "Container has 0 free capacity for ") + itemId);
        }

        MenuSnapshot before = captureAllMenuSlotCounts(companion);
        int beforeSrcMatching = countMatchingByRole(before, srcIsPlayer, itemId);
        int beforeDstMatching = countMatchingByRole(before, dstIsPlayer, itemId);
        boolean anyClicked = false;
        boolean abortedMid = false;

        outer:
        for (int srcSlot = 0; srcSlot < menu.slots.size() && remaining > 0; srcSlot++) {
            Slot slot = menu.slots.get(srcSlot);
            if (isPlayerInventorySlot(slot, companion) != srcIsPlayer) continue;
            if (!slot.mayPickup(companion)) continue;
            ItemStack stack = slot.getItem();
            if (!matchesItemId(stack, itemId)) {
                continue;
            }
            int freeNow = computeFreeCapacityByRole(menu, companion, dstIsPlayer, stack);
            if (freeNow <= 0) {
                continue;
            }

            int stackCount = stack.getCount();
            if (stackCount <= remaining || freeNow <= remaining) {
                MenuClickGateResult gate = checkMenuClickGate(
                    companion, srcSlot, 0, ClickType.QUICK_MOVE, expectedMenuGen, currentMenuGen, confirmAmbiguous
                );
                if (!gate.allowed()) {
                    if (!anyClicked) {
                        return new ClickExecutionResult(false, false, containerSlots, gate.detail(), true, false, gate.ambiguousSlot());
                    }
                    abortedMid = true;
                    break outer;
                }
                if (canContinueClick != null && !canContinueClick.getAsBoolean()) {
                    if (!anyClicked) {
                        return new ClickExecutionResult(false, false, containerSlots,
                            "Transfer revoked before issuing click", true, false);
                    }
                    abortedMid = true;
                    break outer;
                }
                menu.clicked(srcSlot, 0, ClickType.QUICK_MOVE, companion);
                anyClicked = true;
                ItemStack afterStack = menu.slots.get(srcSlot).getItem();
                int afterCount = matchesItemId(afterStack, itemId) ? afterStack.getCount() : 0;
                int delta = Math.max(0, stackCount - afterCount);
                remaining -= delta;
            } else {
                MenuClickGateResult srcGate = checkMenuClickGate(
                    companion, srcSlot, 0, ClickType.PICKUP, expectedMenuGen, currentMenuGen, confirmAmbiguous
                );
                if (!srcGate.allowed()) {
                    if (!anyClicked) {
                        return new ClickExecutionResult(false, false, containerSlots, srcGate.detail(), true, false, srcGate.ambiguousSlot());
                    }
                    abortedMid = true;
                    break outer;
                }
                if (canContinueClick != null && !canContinueClick.getAsBoolean()) {
                    if (!anyClicked) {
                        return new ClickExecutionResult(false, false, containerSlots,
                            "Transfer revoked before issuing click", true, false);
                    }
                    abortedMid = true;
                    break outer;
                }
                menu.clicked(srcSlot, 0, ClickType.PICKUP, companion);
                anyClicked = true;
                while (remaining > 0 && !menu.getCarried().isEmpty()) {
                    if (canContinueClick != null && !canContinueClick.getAsBoolean()) {
                        abortedMid = true;
                        break;
                    }
                    int targetSlot = findEligibleSlotByRole(menu, companion, dstIsPlayer, menu.getCarried());
                    if (targetSlot < 0) break;
                    MenuClickGateResult dstGate = checkMenuClickGate(
                        companion, targetSlot, 1, ClickType.PICKUP, expectedMenuGen, currentMenuGen, confirmAmbiguous
                    );
                    if (!dstGate.allowed()) {
                        abortedMid = true;
                        break;
                    }
                    int carriedBefore = menu.getCarried().getCount();
                    menu.clicked(targetSlot, 1, ClickType.PICKUP, companion);
                    int carriedAfter = menu.getCarried().isEmpty() ? 0 : menu.getCarried().getCount();
                    int placed = Math.max(0, carriedBefore - carriedAfter);
                    if (placed <= 0) break;
                    remaining -= placed;
                }
                if (!menu.getCarried().isEmpty()) {
                    returnCarriedToSourceByRole(menu, companion, srcSlot, srcIsPlayer);
                }
                if (abortedMid) {
                    break outer;
                }
            }
        }

        // Flush server-side container state and verify synchronously via BEFORE vs AFTER diff
        menu.broadcastChanges();
        MenuSnapshot after = captureAllMenuSlotCounts(companion);
        Map<Integer, PacketEvidenceBus.SlotItemSnapshot> changed = before.diffSlotsAgainst(after);
        boolean carriedChanged = before.carriedDiffersFrom(after);
        int afterSrcMatching = countMatchingByRole(after, srcIsPlayer, itemId);
        int afterDstMatching = countMatchingByRole(after, dstIsPlayer, itemId);
        int srcDelta = afterSrcMatching - beforeSrcMatching;
        int dstDelta = afterDstMatching - beforeDstMatching;
        int netMoved = Math.max(0, Math.max(dstDelta, -srcDelta));
        boolean anyMoved = netMoved > 0 || !changed.isEmpty() || carriedChanged;
        String summary = "moved=" + Math.max(0, dstDelta)
            + ", srcDelta=" + srcDelta
            + ", dstDelta=" + dstDelta
            + ", changedSlots=" + changed.size()
            + ", cursor=" + after.carriedItemId() + "x" + after.carriedCount();

        if (abortedMid) {
            return new ClickExecutionResult(true, anyMoved, after.containerSlotCount(),
                "Transfer revoked mid-operation (" + summary + ")", false, true);
        }
        return new ClickExecutionResult(
            anyClicked,
            anyMoved,
            after.containerSlotCount(),
            anyMoved
                ? (isTake ? "Take verified (" + summary + ")" : "Put verified (" + summary + ")")
                : (isTake ? "Take moved 0 items" : "Put moved 0 items")
        );
    }

    private static int countMatchingByRole(MenuSnapshot snap, boolean wantPlayerSlots, String itemId) {
        int total = 0;
        for (Map.Entry<Integer, PacketEvidenceBus.SlotItemSnapshot> e : snap.slots().entrySet()) {
            if (!Boolean.valueOf(wantPlayerSlots).equals(snap.playerSlots().get(e.getKey()))) {
                continue;
            }
            PacketEvidenceBus.SlotItemSnapshot s = e.getValue();
            if (s != null && itemId.equals(s.itemId())) {
                total += s.count();
            }
        }
        return total;
    }

    private static void returnCarriedToSourceByRole(
        AbstractContainerMenu menu,
        CompanionPlayer companion,
        int srcSlot,
        boolean wantPlayerSlots
    ) {
        if (menu.getCarried().isEmpty()) {
            return;
        }
        if (srcSlot >= 0 && srcSlot < menu.slots.size()) {
            Slot slot = menu.slots.get(srcSlot);
            ItemStack slotStack = slot.getItem();
            ItemStack carried = menu.getCarried();
            int slotCap = Math.min(carried.getMaxStackSize(), slot.getMaxStackSize(carried));
            if (slot.mayPlace(carried)
                && (slotStack.isEmpty() || (ItemStack.isSameItemSameTags(slotStack, carried) && slotStack.getCount() < slotCap))) {
                menu.clicked(srcSlot, 0, ClickType.PICKUP, companion);
            }
        }
        for (int attempt = 0; attempt < menu.slots.size() && !menu.getCarried().isEmpty(); attempt++) {
            int returnSlot = findEligibleSlotByRole(menu, companion, wantPlayerSlots, menu.getCarried());
            if (returnSlot < 0) {
                break;
            }
            int before = menu.getCarried().getCount();
            menu.clicked(returnSlot, 0, ClickType.PICKUP, companion);
            int after = menu.getCarried().isEmpty() ? 0 : menu.getCarried().getCount();
            if (after >= before) {
                break;
            }
        }
    }

    public static int computeContainerSlotCount(AbstractContainerMenu menu) {
        int total = menu.slots.size();
        // Fallback when CompanionPlayer is unavailable (ActionExecutor compat).
        return total > 36 ? total - 36 : 0;
    }

    public static int computeContainerSlotCount(@Nullable AbstractContainerMenu menu, @Nullable CompanionPlayer companion) {
        if (menu == null) return 0;
        if (companion == null) return computeContainerSlotCount(menu);
        int count = 0;
        for (Slot slot : menu.slots) {
            if (!isPlayerInventorySlot(slot, companion)) {
                count++;
            }
        }
        return count;
    }

    public static int computeFreeCapacityByRole(
        AbstractContainerMenu menu,
        CompanionPlayer companion,
        boolean wantPlayerSlots,
        ItemStack sample
    ) {
        if (sample == null || sample.isEmpty()) return 0;
        int free = 0;
        int sampleMax = sample.getMaxStackSize();
        for (Slot slot : menu.slots) {
            if (isPlayerInventorySlot(slot, companion) != wantPlayerSlots) continue;
            if (!slot.mayPlace(sample)) continue;
            ItemStack st = slot.getItem();
            int slotCap = Math.min(sampleMax, slot.getMaxStackSize(sample));
            if (st.isEmpty()) {
                free += Math.max(0, slotCap);
            } else if (ItemStack.isSameItemSameTags(st, sample) && st.getCount() < slotCap) {
                free += (slotCap - st.getCount());
            }
        }
        return free;
    }

    private static int findEligibleSlotByRole(
        AbstractContainerMenu menu,
        CompanionPlayer companion,
        boolean wantPlayerSlots,
        ItemStack carried
    ) {
        for (int i = 0; i < menu.slots.size(); i++) {
            Slot slot = menu.slots.get(i);
            if (isPlayerInventorySlot(slot, companion) != wantPlayerSlots) continue;
            ItemStack st = slot.getItem();
            int slotCap = Math.min(carried.getMaxStackSize(), slot.getMaxStackSize(carried));
            if (!st.isEmpty() && slot.mayPlace(carried)
                && ItemStack.isSameItemSameTags(st, carried) && st.getCount() < slotCap) {
                return i;
            }
        }
        for (int i = 0; i < menu.slots.size(); i++) {
            Slot slot = menu.slots.get(i);
            if (isPlayerInventorySlot(slot, companion) != wantPlayerSlots) continue;
            if (slot.getItem().isEmpty() && slot.mayPlace(carried)) {
                return i;
            }
        }
        return -1;
    }

    public static int computeFreeCapacity(AbstractContainerMenu menu, int dstStart, int dstEnd, ItemStack sample) {
        if (sample == null || sample.isEmpty()) return 0;
        int free = 0;
        int sampleMax = sample.getMaxStackSize();
        for (int i = dstStart; i < dstEnd; i++) {
            Slot slot = menu.slots.get(i);
            if (!slot.mayPlace(sample)) continue;
            ItemStack st = slot.getItem();
            int slotCap = Math.min(sampleMax, slot.getMaxStackSize(sample));
            if (st.isEmpty()) {
                free += Math.max(0, slotCap);
            } else if (ItemStack.isSameItemSameTags(st, sample) && st.getCount() < slotCap) {
                free += (slotCap - st.getCount());
            }
        }
        return free;
    }
}
