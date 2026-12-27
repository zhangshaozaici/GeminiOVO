package io.github.zhangshaozaici.geminiovo.interaction;

import io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer;
import io.github.zhangshaozaici.geminiovo.evidence.PacketEvidenceBus;
import io.github.zhangshaozaici.geminiovo.model.BlockChange;
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto;
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy;
import net.minecraft.core.BlockPos;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.world.Container;
import net.minecraft.world.InteractionHand;
import net.minecraft.world.InteractionResult;
import net.minecraft.world.inventory.AbstractContainerMenu;
import net.minecraft.world.inventory.AbstractFurnaceMenu;
import net.minecraft.world.inventory.BeaconMenu;
import net.minecraft.world.inventory.ChestMenu;
import net.minecraft.world.inventory.ClickType;
import net.minecraft.world.inventory.DispenserMenu;
import net.minecraft.world.inventory.HopperMenu;
import net.minecraft.world.inventory.LecternMenu;
import net.minecraft.world.inventory.LoomMenu;
import net.minecraft.world.inventory.ResultSlot;
import net.minecraft.world.inventory.Slot;
import net.minecraft.world.inventory.StonecutterMenu;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.level.ClipContext;
import net.minecraft.world.level.block.state.BlockState;
import net.minecraft.world.phys.BlockHitResult;
import net.minecraft.world.phys.Vec3;
import net.minecraftforge.items.IItemHandler;
import net.minecraftforge.items.SlotItemHandler;

import java.util.BitSet;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.function.BooleanSupplier;
import javax.annotation.Nullable;

/**
 * Performs genuine Minecraft container menu open, close, and slot-click transfers
 * using CompanionPlayer's own independent AbstractContainerMenu and cursor, verifying
 * effects synchronously via BEFORE vs AFTER MenuSnapshot diffs.
 * Never mutates container/inventory ItemStacks directly behind the menu's back.
 */
public final class MenuTransfers {

    public enum OpenStatus { OPENED, NEEDS_ALIGNMENT, FAILED }

    public record OpenResult(OpenStatus status, int containerId, long generation, String detail,
                             @Nullable WorldInteractions.ActionResult input) {
        private OpenResult(OpenStatus status, int containerId, long generation, String detail) {
            this(status, containerId, generation, detail, null);
        }
        public boolean ok() { return status == OpenStatus.OPENED; }
    }

    public enum ClickOutcome {
        ALREADY_SATISFIED,
        VERIFIED_CHANGE,
        UNCONFIRMED,
        NO_EXPECTED_CHANGE,
        WAITING_DELAYED_RESULT,
        MENU_REPLACED
    }

    public record ItemVariantKey(String itemId, int damage, String variantFingerprint) {
        public static final ItemVariantKey AIR = new ItemVariantKey("minecraft:air", 0, "");

        public ItemVariantKey {
            itemId = (itemId == null || itemId.isBlank()) ? "minecraft:air" : itemId;
            variantFingerprint = variantFingerprint == null ? "" : variantFingerprint;
        }

        public static ItemVariantKey of(@Nullable PacketEvidenceBus.SlotItemSnapshot snap) {
            if (isEmptySlot(snap)) {
                return AIR;
            }
            return new ItemVariantKey(
                snap.itemId(),
                snap.damage() == null ? 0 : snap.damage(),
                snap.variantFingerprint() == null ? "" : snap.variantFingerprint()
            );
        }

        public boolean isAir() {
            return "minecraft:air".equals(itemId);
        }
    }

    public record ClickDiff(
        ClickOutcome outcome,
        boolean menuReplaced,
        Map<Integer, PacketEvidenceBus.SlotItemSnapshot> changedSlots,
        boolean carriedChanged,
        Map<Integer, Integer> changedDataSlots,
        int srcDelta,
        int dstDelta,
        int carriedDelta,
        int netMoved,
        boolean reconciled,
        String detail
    ) {
        public ClickDiff {
            outcome = outcome == null ? ClickOutcome.NO_EXPECTED_CHANGE : outcome;
            changedSlots = changedSlots == null ? Map.of() : Map.copyOf(changedSlots);
            changedDataSlots = changedDataSlots == null ? Map.of() : Map.copyOf(changedDataSlots);
            detail = detail == null ? "" : detail;
        }

        public boolean hasAnyMutation() {
            return !changedSlots.isEmpty() || carriedChanged || !changedDataSlots.isEmpty();
        }

        public boolean hasCarriedGain() {
            return carriedDelta > 0;
        }

        public boolean isVerifiedChange() {
            return outcome == ClickOutcome.VERIFIED_CHANGE;
        }

        public boolean isAlreadySatisfied() {
            return outcome == ClickOutcome.ALREADY_SATISFIED;
        }
    }

    /** Local evidence only. Two inventories with equal contents still own distinct cells. */
    public record Cell(Object backing, int index) {
        @Override public boolean equals(Object other) {
            return other instanceof Cell c && backing == c.backing && index == c.index;
        }

        @Override public int hashCode() {
            return 31 * System.identityHashCode(backing) + index;
        }
    }

    public record MenuSnapshot(
        int containerId,
        int containerSlotCount,
        Map<Integer, PacketEvidenceBus.SlotItemSnapshot> slots,
        Map<Integer, Boolean> playerSlots,
        String carriedItemId,
        int carriedCount,
        @Nullable PacketEvidenceBus.SlotItemSnapshot carried,
        int menuIdentityHash,
        long menuGeneration,
        Map<Integer, Integer> dataSlots,
        Map<Integer, Cell> cells
    ) {
        public MenuSnapshot {
            slots = slots == null ? Map.of() : Map.copyOf(slots);
            playerSlots = playerSlots == null ? Map.of() : Map.copyOf(playerSlots);
            carriedItemId = (carriedItemId == null || carriedItemId.isBlank()) ? "minecraft:air" : carriedItemId;
            carriedCount = Math.max(0, carriedCount);
            carried = carried != null
                ? carried
                : new PacketEvidenceBus.SlotItemSnapshot(-1, carriedItemId, carriedCount, 0, "");
            dataSlots = dataSlots == null ? Map.of() : Map.copyOf(dataSlots);
            cells = Map.copyOf(cells);
        }

        public MenuSnapshot(int containerId, int containerSlotCount,
                            Map<Integer, PacketEvidenceBus.SlotItemSnapshot> slots, Map<Integer, Boolean> playerSlots,
                            String carriedItemId, int carriedCount, @Nullable PacketEvidenceBus.SlotItemSnapshot carried,
                            int menuIdentityHash, long menuGeneration, Map<Integer, Integer> dataSlots) {
            this(containerId, containerSlotCount, slots, playerSlots, carriedItemId, carriedCount, carried,
                menuIdentityHash, menuGeneration, dataSlots, Map.of());
        }

        public MenuSnapshot(
            int containerId,
            int containerSlotCount,
            Map<Integer, PacketEvidenceBus.SlotItemSnapshot> slots,
            Map<Integer, Boolean> playerSlots,
            String carriedItemId,
            int carriedCount
        ) {
            this(containerId, containerSlotCount, slots, playerSlots, carriedItemId, carriedCount, null, 0, 0L, Map.of());
        }

        public boolean matchesMenuWindow(@Nullable MenuSnapshot other) {
            if (other == null) return false;
            if (this.containerId != other.containerId) return false;
            if (this.menuIdentityHash != 0 && other.menuIdentityHash != 0
                && this.menuIdentityHash != other.menuIdentityHash) {
                return false;
            }
            if (this.menuGeneration != other.menuGeneration) return false;
            return this.containerSlotCount == other.containerSlotCount
                && this.slots.size() == other.slots.size();
        }

        public boolean matchesLiveMenu(@Nullable AbstractContainerMenu menu, long liveMenuGeneration) {
            if (menu == null) return false;
            if (this.containerId != menu.containerId) return false;
            if (this.menuIdentityHash != 0 && this.menuIdentityHash != System.identityHashCode(menu)) {
                return false;
            }
            if (this.menuGeneration > 0L && liveMenuGeneration != this.menuGeneration) {
                return false;
            }
            return menu.slots != null && this.slots.size() == menu.slots.size();
        }

        public Map<Integer, PacketEvidenceBus.SlotItemSnapshot> diffSlotsAgainst(MenuSnapshot other) {
            Map<Integer, PacketEvidenceBus.SlotItemSnapshot> changed = new HashMap<>();
            for (Integer idx : slots.keySet()) {
                PacketEvidenceBus.SlotItemSnapshot before = slots.get(idx);
                PacketEvidenceBus.SlotItemSnapshot after = other.slots.get(idx);
                if (!sameSlotContent(before, after)) {
                    changed.put(idx, after != null
                        ? after
                        : new PacketEvidenceBus.SlotItemSnapshot(idx.intValue(), "minecraft:air", 0, 0, ""));
                }
            }
            for (Integer idx : other.slots.keySet()) {
                if (!slots.containsKey(idx)) {
                    PacketEvidenceBus.SlotItemSnapshot after = other.slots.get(idx);
                    if (!isEmptySlot(after)) {
                        changed.put(idx, after);
                    }
                }
            }
            return changed;
        }

        public boolean carriedDiffersFrom(MenuSnapshot other) {
            return !sameSlotContent(this.carried, other.carried);
        }

        public Map<Integer, Integer> diffDataSlotsAgainst(MenuSnapshot other) {
            Map<Integer, Integer> changed = new LinkedHashMap<>();
            for (Map.Entry<Integer, Integer> e : other.dataSlots.entrySet()) {
                if (!Objects.equals(this.dataSlots.get(e.getKey()), e.getValue())) {
                    changed.put(e.getKey(), e.getValue());
                }
            }
            for (Integer k : this.dataSlots.keySet()) {
                if (!other.dataSlots.containsKey(k)) {
                    changed.put(k, 0);
                }
            }
            return changed;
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
        boolean ambiguousSlot,
        @Nullable ClickDiff diff
    ) {
        public ClickExecutionResult(boolean clicked, boolean anyMoved, int containerSlotCount, String detail) {
            this(clicked, anyMoved, containerSlotCount, detail, false, false, false, null);
        }

        public ClickExecutionResult(
            boolean clicked,
            boolean anyMoved,
            int containerSlotCount,
            String detail,
            boolean abortedBeforeClick,
            boolean abortedMidTransfer
        ) {
            this(clicked, anyMoved, containerSlotCount, detail, abortedBeforeClick, abortedMidTransfer, false, null);
        }

        public ClickExecutionResult(
            boolean clicked,
            boolean anyMoved,
            int containerSlotCount,
            String detail,
            boolean abortedBeforeClick,
            boolean abortedMidTransfer,
            boolean ambiguousSlot
        ) {
            this(clicked, anyMoved, containerSlotCount, detail, abortedBeforeClick, abortedMidTransfer, ambiguousSlot, null);
        }

        public ClickOutcome outcome() {
            if (diff != null) {
                return diff.outcome();
            }
            return anyMoved ? ClickOutcome.VERIFIED_CHANGE : ClickOutcome.NO_EXPECTED_CHANGE;
        }

        public boolean menuReplaced() {
            return diff != null && diff.menuReplaced();
        }

        public int netMoved() {
            return diff != null ? diff.netMoved() : 0;
        }

        public boolean carriedChanged() {
            return diff != null && diff.carriedChanged();
        }
    }

    static boolean isEmptySlot(@Nullable PacketEvidenceBus.SlotItemSnapshot snap) {
        return snap == null || snap.count() <= 0
            || snap.itemId() == null || snap.itemId().isBlank() || "minecraft:air".equals(snap.itemId());
    }

    static boolean sameSlotContent(
        @Nullable PacketEvidenceBus.SlotItemSnapshot a,
        @Nullable PacketEvidenceBus.SlotItemSnapshot b
    ) {
        boolean aEmpty = isEmptySlot(a);
        boolean bEmpty = isEmptySlot(b);
        if (aEmpty && bEmpty) return true;
        if (aEmpty || bEmpty) return false;
        if (a.count() != b.count() || !Objects.equals(a.itemId(), b.itemId())) return false;
        int dmgA = a.damage() == null ? 0 : a.damage();
        int dmgB = b.damage() == null ? 0 : b.damage();
        if (dmgA != dmgB) return false;
        String varA = a.variantFingerprint() == null ? "" : a.variantFingerprint();
        String varB = b.variantFingerprint() == null ? "" : b.variantFingerprint();
        return varA.equals(varB);
    }

    public static ClickDiff alreadySatisfiedDiff(String detail) {
        return new ClickDiff(
            ClickOutcome.ALREADY_SATISFIED, false, Map.of(), false, Map.of(),
            0, 0, 0, 0, true, detail
        );
    }

    public static ClickDiff waitingDelayedDiff(MenuSnapshot before, MenuSnapshot after, String detail) {
        if (!before.matchesMenuWindow(after)) {
            return menuReplacedDiff(before, after);
        }
        return new ClickDiff(
            ClickOutcome.WAITING_DELAYED_RESULT,
            false,
            before.diffSlotsAgainst(after),
            before.carriedDiffersFrom(after),
            before.diffDataSlotsAgainst(after),
            0, 0,
            after.carriedCount() - before.carriedCount(),
            0,
            true,
            detail
        );
    }

    private static ClickDiff menuReplacedDiff(MenuSnapshot before, MenuSnapshot after) {
        return new ClickDiff(
            ClickOutcome.MENU_REPLACED,
            true,
            Map.of(),
            false,
            Map.of(),
            0, 0, 0, 0,
            false,
            "Menu closed or replaced (beforeId=" + before.containerId()
                + "/gen=" + before.menuGeneration()
                + ", afterId=" + after.containerId()
                + "/gen=" + after.menuGeneration() + ")"
        );
    }

    private static ClickDiff unconfirmedClick() {
        return new ClickDiff(ClickOutcome.UNCONFIRMED, false, Map.of(), false, Map.of(),
            0, 0, 0, 0, false, "Cannot verify the original menu, permissions or target after the click");
    }

    public static ClickDiff diffClick(
        MenuSnapshot before,
        MenuSnapshot after,
        boolean alreadySatisfiedIfUnchanged
    ) {
        if (!before.matchesMenuWindow(after)) {
            return menuReplacedDiff(before, after);
        }
        if (!before.cells().equals(after.cells()) || !before.playerSlots().equals(after.playerSlots()))
            return unconfirmedClick();
        Map<Integer, PacketEvidenceBus.SlotItemSnapshot> changed = before.diffSlotsAgainst(after);
        boolean carriedChanged = before.carriedDiffersFrom(after);
        Map<Integer, Integer> changedData = before.diffDataSlotsAgainst(after);
        int carriedDelta = after.carriedCount() - before.carriedCount();
        if (!changed.isEmpty() || carriedChanged || !changedData.isEmpty()) {
            StringBuilder sb = new StringBuilder("changedSlots=").append(changed.size());
            if (!changedData.isEmpty()) {
                sb.append(", changedData=").append(changedData.size());
            }
            sb.append(", cursor=").append(before.carriedItemId()).append("x").append(before.carriedCount())
                .append("->").append(after.carriedItemId()).append("x").append(after.carriedCount());
            return new ClickDiff(
                ClickOutcome.VERIFIED_CHANGE,
                false,
                changed,
                carriedChanged,
                changedData,
                0, 0, carriedDelta,
                0,
                true,
                sb.toString()
            );
        }
        if (alreadySatisfiedIfUnchanged) {
            return alreadySatisfiedDiff("Already satisfied: target slots already hold identical item stack (0 moved)");
        }
        return new ClickDiff(
            ClickOutcome.NO_EXPECTED_CHANGE,
            false,
            Map.of(),
            false,
            Map.of(),
            0, 0, 0, 0,
            true,
            "Click caused no slot, cursor, or menu state change"
        );
    }

    public static ClickDiff diffTransfer(
        MenuSnapshot before,
        MenuSnapshot after,
        boolean srcIsPlayer,
        String itemId
    ) {
        if (!before.matchesMenuWindow(after)) {
            return menuReplacedDiff(before, after);
        }
        Map<Integer, PacketEvidenceBus.SlotItemSnapshot> changed = before.diffSlotsAgainst(after);
        boolean carriedChanged = before.carriedDiffersFrom(after);
        Map<Integer, Integer> changedData = before.diffDataSlotsAgainst(after);

        if (!before.playerSlots().equals(after.playerSlots()) || !before.cells().equals(after.cells())) {
            return new ClickDiff(ClickOutcome.NO_EXPECTED_CHANGE, false, changed, carriedChanged, changedData,
                0, 0, 0, 0, false, "Menu slot ownership or mapping changed during transfer");
        }
        boolean dstIsPlayer = !srcIsPlayer;
        Map<ItemVariantKey, Integer> beforeSrc = countVariantsByRole(before, srcIsPlayer, itemId);
        Map<ItemVariantKey, Integer> afterSrc = countVariantsByRole(after, srcIsPlayer, itemId);
        Map<ItemVariantKey, Integer> beforeDst = countVariantsByRole(before, dstIsPlayer, itemId);
        Map<ItemVariantKey, Integer> afterDst = countVariantsByRole(after, dstIsPlayer, itemId);
        Map<ItemVariantKey, Integer> beforeCur = countCarriedVariant(before, itemId);
        Map<ItemVariantKey, Integer> afterCur = countCarriedVariant(after, itemId);

        Set<ItemVariantKey> variants = new HashSet<>();
        variants.addAll(beforeSrc.keySet());
        variants.addAll(afterSrc.keySet());
        variants.addAll(beforeDst.keySet());
        variants.addAll(afterDst.keySet());
        variants.addAll(beforeCur.keySet());
        variants.addAll(afterCur.keySet());

        int totalSrcDelta = 0;
        int totalDstDelta = 0;
        int totalCarriedDelta = 0;
        int perVariantNetMoved = 0;
        boolean reconciled = true;

        for (ItemVariantKey v : variants) {
            int sDelta = afterSrc.getOrDefault(v, 0) - beforeSrc.getOrDefault(v, 0);
            int dDelta = afterDst.getOrDefault(v, 0) - beforeDst.getOrDefault(v, 0);
            int cDelta = afterCur.getOrDefault(v, 0) - beforeCur.getOrDefault(v, 0);
            totalSrcDelta += sDelta;
            totalDstDelta += dDelta;
            totalCarriedDelta += cDelta;
            if (sDelta + dDelta + cDelta != 0) {
                reconciled = false;
            }
            int srcOut = Math.max(0, -sDelta);
            int dstIn = Math.max(0, dDelta);
            int carriedGain = Math.max(0, cDelta);
            int srcNetToDst = Math.max(0, srcOut - carriedGain);
            perVariantNetMoved += Math.min(dstIn, srcNetToDst);
        }

        // Unrelated item appearing on cursor means transfer mutated unexpected state.
        if (carriedChanged && !isEmptySlot(after.carried()) && !Objects.equals(itemId, after.carried().itemId())) {
            reconciled = false;
        }
        int netMoved = Math.min(perVariantNetMoved, Math.max(0, totalDstDelta));
        ClickOutcome outcome = netMoved > 0 ? ClickOutcome.VERIFIED_CHANGE : ClickOutcome.NO_EXPECTED_CHANGE;
        String detail = "moved=" + netMoved
            + ", srcDelta=" + totalSrcDelta
            + ", dstDelta=" + totalDstDelta
            + ", carriedDelta=" + totalCarriedDelta
            + ", reconciled=" + reconciled
            + ", changedSlots=" + changed.size()
            + ", cursor=" + after.carriedItemId() + "x" + after.carriedCount();
        return new ClickDiff(
            outcome,
            false,
            changed,
            carriedChanged,
            changedData,
            totalSrcDelta,
            totalDstDelta,
            totalCarriedDelta,
            netMoved,
            reconciled,
            detail
        );
    }

    private static Map<ItemVariantKey, Integer> countVariantsByRole(
        MenuSnapshot snap,
        boolean wantPlayerSlots,
        String itemId
    ) {
        Map<ItemVariantKey, Integer> counts = new HashMap<>();
        var seen = new HashSet<Cell>();
        for (Map.Entry<Integer, PacketEvidenceBus.SlotItemSnapshot> e : snap.slots().entrySet()) {
            if (!Boolean.valueOf(wantPlayerSlots).equals(snap.playerSlots().get(e.getKey()))) {
                continue;
            }
            Cell cell = snap.cells().get(e.getKey());
            if (cell != null && !seen.add(cell)) continue;
            PacketEvidenceBus.SlotItemSnapshot s = e.getValue();
            if (!isEmptySlot(s) && itemId.equals(s.itemId())) {
                counts.merge(ItemVariantKey.of(s), s.count(), Integer::sum);
            }
        }
        return counts;
    }

    private static Map<ItemVariantKey, Integer> countCarriedVariant(MenuSnapshot snap, String itemId) {
        PacketEvidenceBus.SlotItemSnapshot c = snap.carried();
        if (isEmptySlot(c) || !itemId.equals(c.itemId())) {
            return Map.of();
        }
        return Map.of(ItemVariantKey.of(c), c.count());
    }

    @Nullable
    public static String validateClickTypeForSingleClick(@Nullable ClickType clickType) {
        ClickType eff = clickType == null ? ClickType.PICKUP : clickType;
        if (eff == ClickType.QUICK_CRAFT) {
            return "Standalone single-slot QUICK_CRAFT is unsupported because drag requires complete start/slot/end stages";
        }
        return null;
    }

    private MenuTransfers() {}

    @Nullable
    static BlockHitResult containerHit(TargetReachPolicy.RaycastPort port, Vec3 eye, float yaw, float pitch,
                                       BlockPosDto pos, double reach) {
        return TargetReachPolicy.resolveLookHit(port, eye, yaw, pitch, TargetReachPolicy.ActionKind.CONTAINER,
            pos, null, null, reach, null).toBlockHitResult();
    }

    public static OpenResult openContainer(
        @Nullable ServerLevel level,
        @Nullable CompanionPlayer companion,
        @Nullable BlockPosDto pos,
        @Nullable PacketEvidenceBus menuTracker
    ) {
        if (level == null || companion == null || pos == null || menuTracker == null) {
            return new OpenResult(OpenStatus.FAILED, -1, 0, "Invalid container open arguments");
        }
        BlockPos mcPos = pos.toBlockPos();
        if (!level.hasChunkAt(mcPos)) {
            return new OpenResult(OpenStatus.FAILED, -1, 0, "Container chunk is unloaded");
        }
        BlockHitResult hit = containerHit(TargetReachPolicy.livePort(level, companion, ClipContext.Fluid.NONE),
            companion.getEyePosition(), companion.getYRot(), companion.getXRot(), pos,
            TargetReachPolicy.effectiveReach(TargetReachPolicy.ActionKind.CONTAINER, companion, null));
        if (hit == null) {
            return new OpenResult(OpenStatus.NEEDS_ALIGNMENT, -1, 0, "Aim at a reachable face of " + pos.key());
        }
        if (!companion.containerMenu.getCarried().isEmpty()) {
            return new OpenResult(OpenStatus.FAILED, -1, 0, "Cannot switch menus with a non-empty cursor");
        }
        BlockState targetState = level.getBlockState(mcPos);
        boolean hasMenuProvider = targetState.getMenuProvider(level, mcPos) != null;
        InteractionHand openHand = WorldInteractions.mayPlaceOrModifyAdjacent(companion.getMainHandItem())
            ? InteractionHand.OFF_HAND : InteractionHand.MAIN_HAND;
        if (shouldRejectBothHandsOpen(hasMenuProvider, WorldInteractions.mayPlaceOrModifyAdjacent(companion.getItemInHand(openHand)))) {
            return new OpenResult(OpenStatus.FAILED, -1, 0, "Both hands could modify the container or an adjacent block");
        }
        var previous = companion.containerMenu;
        var held = PacketEvidenceBus.captureItemStack(-1, companion.getItemInHand(openHand));
        if (previous != companion.inventoryMenu) {
            companion.closeContainer();
            menuTracker.onMenuClosed();
            if (companion.containerMenu != companion.inventoryMenu || !companion.inventoryMenu.getCarried().isEmpty()
                || !held.equals(PacketEvidenceBus.captureItemStack(-1, companion.getItemInHand(openHand)))
                || !level.hasChunkAt(mcPos) || !targetState.equals(level.getBlockState(mcPos))) {
                return new OpenResult(OpenStatus.FAILED, -1, 0, "Menu, hand or target changed before opening");
            }
        }

        String hand = openHand.name() + "/" + hit.getDirection().name() + "/" + held.itemId();
        var beforeEntity = WorldInteractions.snapshotBlockEntityTag(level, mcPos);
        long beforeInventory = WorldInteractions.snapshotInventoryFingerprint(companion);
        boolean prevShift = companion.isShiftKeyDown();
        InteractionResult interactRes;
        try {
            if (prevShift) {
                companion.setShiftKeyDown(false);
            }
            interactRes = companion.gameMode.useItemOn(
                companion, level, companion.getItemInHand(openHand), openHand, hit
            );
        } finally {
            if (prevShift) {
                companion.setShiftKeyDown(true);
            }
        }
        WorldInteractions.swingAfterUse(companion, openHand, interactRes);
        var opened = companion.containerMenu;
        boolean self = opened == companion.inventoryMenu;
        boolean loaded = level.hasChunkAt(mcPos);
        BlockChange change = loaded && !targetState.equals(level.getBlockState(mcPos))
            ? BlockChange.capture(AccessPolicy.dimensionIdOf(level), pos, targetState, level.getBlockState(mcPos)) : null;
        var after = PacketEvidenceBus.captureItemStack(-1, companion.getItemInHand(openHand));
        // Keep serialized block data and inventory contents local. A valid window and a
        // side effect of the same input are independent facts, recorded on one operation.
        boolean entityChanged = loaded && !Objects.equals(beforeEntity, WorldInteractions.snapshotBlockEntityTag(level, mcPos));
        boolean inventoryChanged = beforeInventory != WorldInteractions.snapshotInventoryFingerprint(companion);
        boolean handChanged = !held.equals(after);
        boolean changed = change != null || entityChanged || inventoryChanged || handChanged;
        String changes = (change == null ? "" : " block_changed")
            + (entityChanged ? " block_entity_changed" : "") + (inventoryChanged ? " inventory_changed" : "")
            + (handChanged ? " hand_changed " + held.count() + "->" + after.itemId() + " x" + after.count()
                + " damage=" + held.damage() + "->" + after.damage() : "");
        if (!self && opened != previous && opened.containerId > 0 && companion.serverLevel() == level
            && loaded && opened.stillValid(companion) && companion.containerMenu == opened) {
            long generation = menuTracker.onMenuOpened(opened.containerId, pos, AccessPolicy.dimensionIdOf(level));
            if (menuTracker.matchesOpenMenu(opened, opened.containerId, generation)) {
                // Callers recheck authorization before inspecting slots or writing to the new window.
                return new OpenResult(OpenStatus.OPENED, opened.containerId, generation,
                    "menu_opened id=" + opened.containerId + " generation=" + generation + " " + hand + changes);
            }
        }
        menuTracker.onMenuClosed();
        String detail = (self ? "menu_not_opened " : "menu_unreadable ")
            + (interactRes.consumesAction() ? "accepted " : "") + interactRes + " " + hand + changes
            + (!self || held.count() == 0 ? "" : ". Inspect before retrying with empty_hand=true");
        var status = !loaded ? WorldInteractions.Status.UNKNOWN_EFFECT : changed
            ? WorldInteractions.Status.COMPLETED_ACTION : interactRes.consumesAction()
                ? WorldInteractions.Status.OK : WorldInteractions.Status.FAILED;
        return new OpenResult(OpenStatus.FAILED, -1, 0, detail,
            new WorldInteractions.ActionResult(status, detail, null, null, false, change));
    }

    static boolean shouldRejectBothHandsOpen(boolean hasMenuProvider, boolean openHandMayModify) {
        return !hasMenuProvider && openHandMayModify;
    }

    public static boolean isPlayerInventorySlot(@Nullable Slot slot, @Nullable CompanionPlayer companion) {
        return slot != null && companion != null && ownerOf(slot, companion.getInventory()) == SlotOwner.PLAYER;
    }

    public enum SlotOwner { PLAYER, CONTAINER, UNKNOWN }

    /** The backing container proves ownership. Matching stack contents, indices or class names never do. */
    public static SlotOwner ownerOf(Slot slot, Container inventory) {
        SlotBinding binding = SlotBinding.resolve(slot, inventory);
        if (binding == null) return SlotOwner.UNKNOWN;
        return binding.container() == inventory ? SlotOwner.PLAYER : SlotOwner.CONTAINER;
    }

    /** Neither a layout confirmation nor a known read owner proves a writable route. */
    @Nullable
    public static String slotWriteIssue(Slot slot, Container inventory, int menuIndex) {
        SlotBinding binding = SlotBinding.resolve(slot, inventory);
        if (binding == null) return unknownOwner(menuIndex);
        if (slot instanceof ResultSlot) return "Crafting preview in slot " + menuIndex + " requires a craft action.";
        if (!binding.writable()) return "Cannot verify the write path of slot " + menuIndex + ".";
        return null;
    }

    @Nullable
    public static Integer readSourceIndex(Slot slot, @Nullable IItemHandler handler) {
        return handler == null ? null : SlotBinding.handlerIndex(slot, handler);
    }

    @Nullable
    public static Cell cellOf(Slot slot, Container inventory) {
        SlotBinding binding = SlotBinding.resolve(slot, inventory);
        return binding == null ? null : new Cell(binding.container(), binding.index());
    }

    public static int slotLimit(Slot slot, ItemStack stack) {
        // Forge's item-specific implementation temporarily clears and restores the real handler.
        if (stack.isEmpty()) return slot.getMaxStackSize();
        if (slot instanceof SlotItemHandler) return Math.min(slot.getMaxStackSize(), stack.getMaxStackSize());
        return slot.getMaxStackSize(stack);
    }

    private static String unknownOwner(int index) {
        return "Cannot verify ownership of slot " + index + ".";
    }

    /** A directed route only emits PICKUP on the two named cells. */
    @Nullable
    public static String directedIssue(CompanionPlayer player, int from, int to, boolean take) {
        var menu = player.containerMenu;
        if (!SlotBinding.nativeClick(menu)) return "Cannot bound custom menu input to the selected slots";
        boolean restricted = ownershipIssue(menu, player) != null;
        for (int index : List.of(from, to)) {
            if (index < 0 || index >= menu.slots.size()) return "Stale menu index " + index;
            var slot = menu.slots.get(index);
            String issue = slotWriteIssue(slot, player.getInventory(), index);
            if (issue != null) return issue;
            if (!slot.isActive()) return "Inactive transfer slot " + index;
            if (restricted && !SlotBinding.localPickup(menu, slot))
                return "Cannot bound pickup effects to transfer slot " + index;
            if (isPlayerInventorySlot(slot, player) != ((index == to) == take))
                return "Wrong owner for transfer slot " + index;
        }
        return null;
    }

    /** A transfer or workstation can touch several slots, including via native QUICK_MOVE. */
    @Nullable
    public static String ownershipIssue(AbstractContainerMenu menu, CompanionPlayer companion) {
        if (menu == companion.inventoryMenu) return null;
        var inventory = companion.getInventory();
        var visible = new BitSet(inventory.items.size());
        for (int i = 0; i < menu.slots.size(); i++) {
            Slot slot = menu.slots.get(i);
            // Inactive, identified views are never candidates for exact transfers. Their
            // callbacks cannot grant write access, nor block the visible workstation.
            if (!slot.isActive() && cellOf(slot, inventory) != null) continue;
            // The vanilla preview identifies a crafting grid, never stored stock. Its
            // presence is valid, while slotWriteIssue still blocks direct inputs to it.
            if (slot.getClass() == ResultSlot.class && ownerOf(slot, inventory) == SlotOwner.CONTAINER) continue;
            String issue = slotWriteIssue(slot, inventory, i);
            if (issue != null) return issue;
            if (ownerOf(slot, inventory) == SlotOwner.PLAYER && slot.isActive()) visible.set(slot.getContainerSlot());
        }
        // A machine can expose a different container in place of a bag slot. Its stock cannot
        // establish that the companion has run out of ingredients or fuel.
        for (int i = 0; i < inventory.items.size(); i++) {
            if (!visible.get(i) && !inventory.items.get(i).isEmpty()) {
                return "Cannot verify ownership of a menu slot for inventory index " + i + ".";
            }
        }
        return visible.isEmpty() ? "Cannot verify inventory slot ownership." : null;
    }

    public static boolean isStructurallySafeStorageMenu(
        @Nullable AbstractContainerMenu menu,
        @Nullable CompanionPlayer companion
    ) {
        if (menu == null || companion == null || menu == companion.inventoryMenu) {
            return false;
        }
        // Require uniform, reversible storage slots. A result, filter or fuel slot makes the layout ambiguous.
        Slot first = null;
        for (Slot slot : menu.slots) {
            SlotBinding binding = SlotBinding.resolve(slot, companion.getInventory());
            if (binding == null || !binding.writable()) return false;
            if (binding.container() == companion.getInventory()) continue;
            if (!slot.isActive() || !slot.mayPickup(companion) || slot.getMaxStackSize() <= 0) return false;
            if (first != null && (first.getClass() != slot.getClass() || first.container != slot.container)) return false;
            if (first instanceof SlotItemHandler previous && slot instanceof SlotItemHandler current
                && previous.getItemHandler() != current.getItemHandler()) return false;
            ItemStack sample = slot.getItem();
            if (sample.isEmpty()) {
                if (slot.getClass() != Slot.class) return false;
            } else if (!slot.mayPlace(sample)) return false;
            first = slot;
        }
        return first != null;
    }

    public static MenuSnapshot captureAllMenuSlotCounts(CompanionPlayer companion) {
        return captureAllMenuSlotCounts(companion, 0L);
    }

    public static MenuSnapshot captureAllMenuSlotCounts(CompanionPlayer companion, long menuGeneration) {
        AbstractContainerMenu menu = companion.containerMenu;
        Map<Integer, PacketEvidenceBus.SlotItemSnapshot> slotMap = new HashMap<>();
        Map<Integer, Boolean> playerMap = new HashMap<>();
        var cells = new HashMap<Integer, Cell>();
        var external = new HashSet<Cell>();
        for (int i = 0; i < menu.slots.size(); i++) {
            Slot slot = menu.slots.get(i);
            ItemStack st = slot.getItem();
            slotMap.put(i, PacketEvidenceBus.captureItemStack(i, st));
            Cell cell = cellOf(slot, companion.getInventory());
            if (cell == null) continue;
            cells.put(i, cell);
            boolean player = cell.backing() == companion.getInventory();
            playerMap.put(i, player);
            if (!player) external.add(cell);
        }
        PacketEvidenceBus.SlotItemSnapshot carriedSnap = PacketEvidenceBus.captureItemStack(-1, menu.getCarried());
        return new MenuSnapshot(
            menu.containerId,
            external.size(),
            slotMap,
            playerMap,
            carriedSnap.itemId(),
            carriedSnap.count(),
            carriedSnap,
            System.identityHashCode(menu),
            menuGeneration,
            captureKnownMenuData(menu),
            cells
        );
    }

    public static Map<Integer, Integer> captureKnownMenuData(@Nullable AbstractContainerMenu menu) {
        if (menu instanceof AbstractFurnaceMenu fm) {
            Map<Integer, Integer> data = new LinkedHashMap<>(3);
            data.put(0, fm.isLit() ? 1 : 0);
            data.put(1, fm.getLitProgress());
            data.put(2, fm.getBurnProgress());
            return Map.copyOf(data);
        }
        if (menu instanceof StonecutterMenu sm) {
            return Map.of(0, sm.getSelectedRecipeIndex(), 1, sm.getNumRecipes());
        }
        if (menu instanceof LoomMenu lm) {
            return Map.of(0, lm.getSelectedBannerPatternIndex());
        }
        if (menu instanceof LecternMenu lcm) {
            return Map.of(0, lcm.getPage());
        }
        if (menu instanceof BeaconMenu bm) {
            return Map.of(0, bm.getLevels(), 1, bm.hasPayment() ? 1 : 0);
        }
        return Map.of();
    }

    /** Hard blockers take precedence over any layout confirmation. */
    @Nullable
    public static String clickBlocker(CompanionPlayer companion, AbstractContainerMenu menu,
                                      int slotIndex, ClickType type) {
        Slot slot = menu.slots.get(slotIndex);
        String issue = slotWriteIssue(slot, companion.getInventory(), slotIndex);
        if (issue != null) return issue;
        if (!slot.isActive()) return "Slot " + slotIndex + " is inactive";
        if (type == ClickType.PICKUP) {
            ItemStack carried = menu.getCarried();
            if (!carried.isEmpty() && !slot.mayPlace(carried)) return "Slot " + slotIndex + " disallows placement";
            if (slot.getItem().isEmpty() && !carried.isEmpty()) return null;
        }
        if (!slot.mayPickup(companion)) return "Slot " + slotIndex + " disallows pickup";
        return null;
    }

    @Nullable
    public static String classifyExternalSlotGateReason(
        CompanionPlayer companion, AbstractContainerMenu menu, int slotIndex,
        @Nullable ClickType clickType, boolean safeStorage
    ) {
        if (slotIndex < 0 || slotIndex >= menu.slots.size()) {
            return "Menu slot index out of bounds: " + slotIndex;
        }
        ClickType type = clickType == null ? ClickType.PICKUP : clickType;
        String blocker = clickBlocker(companion, menu, slotIndex, type);
        return blocker != null ? blocker : layoutIssue(companion, menu, slotIndex, type, safeStorage);
    }

    @Nullable
    public static String layoutIssue(CompanionPlayer companion, AbstractContainerMenu menu,
                                      int slotIndex, ClickType type, boolean safeStorage) {
        if (safeStorage || type == ClickType.PICKUP) return null;
        if (type == ClickType.QUICK_MOVE || !isPlayerInventorySlot(menu.slots.get(slotIndex), companion)) {
            return "Unconfirmed layout for " + type.name() + " in " + menu.getClass().getSimpleName();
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
        if (!isPlayerInventorySlot(mainSlot, companion) || !isPlayerInventorySlot(hotbarSlot, companion)
            || slotWriteIssue(mainSlot, companion.getInventory(), slotIndex) != null
            || slotWriteIssue(hotbarSlot, companion.getInventory(), hotbarMenuSlot) != null) {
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
        MenuSnapshot before = captureAllMenuSlotCounts(companion, 0L);
        int hotbarMenuSlot = 36 + button;
        PacketEvidenceBus.SlotItemSnapshot mainSnap = before.slots().get(slotIndex);
        PacketEvidenceBus.SlotItemSnapshot hotbarSnap = before.slots().get(hotbarMenuSlot);
        boolean alreadySatisfied = !isEmptySlot(mainSnap) && !isEmptySlot(hotbarSnap) && sameSlotContent(mainSnap, hotbarSnap);
        menu.clicked(slotIndex, button, ClickType.SWAP, companion);
        boolean sameWindow = companion.containerMenu == menu && menu.containerId == 0;
        if (sameWindow) {
            menu.broadcastChanges();
        }
        MenuSnapshot after = captureAllMenuSlotCounts(companion, sameWindow ? 0L : -1L);
        ClickDiff diff = diffClick(before, after, alreadySatisfied);
        String detail = switch (diff.outcome()) {
            case VERIFIED_CHANGE -> "Self inventory SWAP verified: " + diff.detail();
            case ALREADY_SATISFIED -> "Self inventory SWAP already satisfied: " + diff.detail();
            case MENU_REPLACED -> "Self inventory SWAP interrupted: " + diff.detail();
            default -> "Self inventory SWAP caused no slot or cursor change";
        };
        return new ClickExecutionResult(true, diff.isVerifiedChange(), 0, detail, false, false, false, diff);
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
        String singleClickErr = validateClickTypeForSingleClick(clickType);
        if (singleClickErr != null) {
            return MenuClickGateResult.reject(singleClickErr);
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
        if (!menu.slots.get(slotIndex).isActive()) {
            return MenuClickGateResult.reject("Menu slot " + slotIndex + " is inactive");
        }
        boolean scopedConfirm = confirmAmbiguous && expectedMenuGen > 0L && expectedMenuGen == currentMenuGen;
        ClickType type = clickType == null ? ClickType.PICKUP : clickType;
        String blocker = clickBlocker(companion, menu, slotIndex, type);
        if (blocker != null) return MenuClickGateResult.ambiguous(blocker);
        if (!SlotBinding.nativeClick(menu, type == ClickType.PICKUP_ALL))
            return MenuClickGateResult.ambiguous("Cannot verify custom menu input routing");
        if (type == ClickType.PICKUP && ownershipIssue(menu, companion) != null
            && !SlotBinding.localPickup(menu, menu.slots.get(slotIndex))) {
            return MenuClickGateResult.ambiguous("Cannot bound pickup effects to slot " + slotIndex);
        }
        if (clickType == ClickType.QUICK_MOVE || clickType == ClickType.PICKUP_ALL || clickType == ClickType.SWAP) {
            if (hasInactiveSlot(menu)) {
                return MenuClickGateResult.ambiguous(clickType + " could affect an inactive menu slot");
            }
            String issue = ownershipIssue(menu, companion);
            if (issue != null) return MenuClickGateResult.ambiguous(issue);
            Slot clicked = menu.slots.get(slotIndex);
            if (type == ClickType.QUICK_MOVE && !knownShiftRoute(companion, !isPlayerInventorySlot(clicked, companion)))
                return MenuClickGateResult.ambiguous("Cannot verify quick move destination");
            if (type == ClickType.SWAP && !visibleSwap(companion, clicked, button))
                return MenuClickGateResult.ambiguous("SWAP requires two visible, writable slots with room for both stacks");
            if (type == ClickType.PICKUP_ALL && menu.slots.stream().anyMatch(slot -> !SlotBinding.localPickup(menu, slot)))
                return MenuClickGateResult.ambiguous("Cannot verify all matching pickup routes");
        }
        if (!scopedConfirm) {
            String reason = layoutIssue(companion, menu, slotIndex, type,
                isStructurallySafeStorageMenu(menu, companion));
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

    // Native SWAP writes to the player's inventory directly. Excess can spill to a third slot or drop.
    private static boolean visibleSwap(CompanionPlayer player, Slot clicked, int button) {
        if (button > 8 && button != 40) return false;
        var menu = player.containerMenu;
        Slot other = null;
        for (Slot slot : menu.slots) {
            if (slot.getContainerSlot() != button || !isPlayerInventorySlot(slot, player)) continue;
            if (other != null || !SlotBinding.localPickup(menu, slot)) return false;
            other = slot;
        }
        return other != null && SlotBinding.localPickup(menu, clicked)
            && acceptsSwap(clicked, other.getItem()) && acceptsSwap(other, clicked.getItem())
            && (other.getItem().isEmpty() || other.mayPickup(player));
    }

    private static boolean acceptsSwap(Slot slot, ItemStack incoming) {
        return incoming.isEmpty() || slot.mayPlace(incoming) && slotLimit(slot, incoming) >= incoming.getCount();
    }

    // A native storage menu's shift-click only visits the opposite partition. Require its
    // actual slots to preserve that split and its destinations to use ordinary stack limits.
    static boolean knownShiftRoute(CompanionPlayer player, boolean take) {
        var menu = player.containerMenu;
        int external;
        if (menu.getClass() == ChestMenu.class) external = ((ChestMenu) menu).getRowCount() * 9;
        else if (menu.getClass() == HopperMenu.class || menu.getClass() == DispenserMenu.class)
            external = menu.slots.size() - player.getInventory().items.size();
        else return false;
        if (external <= 0 || menu.slots.size() != external + player.getInventory().items.size()) return false;
        var seen = new HashSet<Cell>();
        for (int i = 0; i < menu.slots.size(); i++) {
            Slot slot = menu.slots.get(i);
            Cell cell = cellOf(slot, player.getInventory());
            if (cell == null || !slot.isActive() || !seen.add(cell)
                || slotWriteIssue(slot, player.getInventory(), i) != null
                || (cell.backing() == player.getInventory()) != (i >= external)
                || (i >= external) == take && slot.getClass() != Slot.class) return false;
        }
        return true;
    }

    // Native multi-slot operations may visit inactive views even when the clicked view is active.
    private static boolean hasInactiveSlot(AbstractContainerMenu menu) {
        for (Slot slot : menu.slots) if (!slot.isActive()) return true;
        return false;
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
        BooleanSupplier authorized, BooleanSupplier stopped,
        MenuTargets targets, @Nullable String viewId
    ) {
        ClickType effectiveType = clickType == null ? ClickType.PICKUP : clickType;
        AbstractContainerMenu menu = companion.containerMenu;
        int containerSlots = menu == null ? 0 : computeContainerSlotCount(menu, companion);
        String singleClickErr = validateClickTypeForSingleClick(effectiveType);
        if (singleClickErr != null) {
            return new ClickExecutionResult(false, false, containerSlots, singleClickErr, true, false, false);
        }
        MenuClickGateResult gate = checkMenuClickGate(
            companion, slotIndex, button, effectiveType, expectedMenuGen, currentMenuGen, confirmAmbiguous
        );
        if (gate.ambiguousSlot()) {
            return new ClickExecutionResult(false, false, containerSlots, gate.detail(), true, false, true);
        }
        if (!gate.allowed()) {
            return new ClickExecutionResult(false, false, containerSlots, gate.detail(), true, false, false);
        }
        if (!authorized.getAsBoolean() || stopped.getAsBoolean()) {
            return new ClickExecutionResult(false, false, containerSlots, "Menu click revoked before click", true, false, false);
        }
        int initialContainerId = menu.containerId;
        MenuSnapshot before = captureAllMenuSlotCounts(companion, currentMenuGen);
        boolean alreadySatisfied = isSwapAlreadySatisfied(menu, companion, before, slotIndex, button, effectiveType);
        if (expectedMenuGen <= 0 || targets == null
            || !targets.acceptsClick(companion, before, viewId, slotIndex, effectiveType == ClickType.PICKUP)
            || !authorized.getAsBoolean() || stopped.getAsBoolean()) {
            return new ClickExecutionResult(false, false, containerSlots,
                "Stale menu target or cursor. Observe the menu before clicking.", true, false, false);
        }
        var cursor = menu.getCarried();
        menu.clicked(slotIndex, button, effectiveType, companion);
        // Stop forbids another input, but it must not discard evidence from this one.
        if (isSameLiveExternalMenu(companion, menu, initialContainerId)) menu.broadcastChanges();
        if (!authorized.getAsBoolean()) {
            companion.forgetCursorReturn();
            targets.invalidate();
            var unknown = unconfirmedClick();
            return new ClickExecutionResult(true, false, containerSlots, unknown.detail(), false, false, false, unknown);
        }
        MenuSnapshot after = captureAllMenuSlotCounts(companion, currentMenuGen);
        // A full stack can reject placement without touching the original cursor. A
        // replacement, even if it looks identical, must not inherit that return claim.
        if (cursor != menu.getCarried() || before.carriedDiffersFrom(after)) companion.forgetCursorReturn();
        ClickDiff diff = diffClick(before, after, alreadySatisfied);
        if (!authorized.getAsBoolean()
            || !targets.acceptsClick(companion, before, viewId, slotIndex, effectiveType == ClickType.PICKUP)
            || diff.isVerifiedChange() && !targets.advance(companion, before, after)) diff = unconfirmedClick();
        if (!diff.reconciled()) targets.invalidate();
        String detail = switch (diff.outcome()) {
            case VERIFIED_CHANGE -> "Menu click verified: " + diff.detail();
            case UNCONFIRMED -> diff.detail();
            case ALREADY_SATISFIED -> "Menu click already satisfied: " + diff.detail();
            case MENU_REPLACED -> "Menu click replaced/closed menu: " + diff.detail();
            default -> "Menu click caused no slot, cursor, or menu state change";
        };
        return new ClickExecutionResult(true, diff.isVerifiedChange(), after.containerSlotCount(), detail, false, false, false, diff);
    }

    private static boolean isSwapAlreadySatisfied(
        AbstractContainerMenu menu,
        CompanionPlayer companion,
        MenuSnapshot before,
        int slotIndex,
        int button,
        ClickType clickType
    ) {
        if (clickType != ClickType.SWAP || button < 0 || button > 8 || !menu.getCarried().isEmpty()) {
            return false;
        }
        PacketEvidenceBus.SlotItemSnapshot clickedSnap = before.slots().get(slotIndex);
        if (isEmptySlot(clickedSnap)) {
            return false;
        }
        for (int i = 0; i < menu.slots.size(); i++) {
            Slot s = menu.slots.get(i);
            if (isPlayerInventorySlot(s, companion) && s.getContainerSlot() == button) {
                PacketEvidenceBus.SlotItemSnapshot hotbarSnap = before.slots().get(i);
                return !isEmptySlot(hotbarSnap) && sameSlotContent(clickedSnap, hotbarSnap);
            }
        }
        return false;
    }

    private static boolean isSameLiveExternalMenu(
        CompanionPlayer companion,
        AbstractContainerMenu expectedMenu,
        int expectedContainerId
    ) {
        return companion.containerMenu == expectedMenu
            && expectedMenu != companion.inventoryMenu
            && expectedMenu.containerId == expectedContainerId;
    }

    public static int computeContainerSlotCount(@Nullable AbstractContainerMenu menu, @Nullable CompanionPlayer companion) {
        if (menu == null || companion == null) return 0;
        var external = new HashSet<Cell>();
        for (Slot slot : menu.slots) {
            Cell cell = cellOf(slot, companion.getInventory());
            if (cell != null && cell.backing() != companion.getInventory()) external.add(cell);
        }
        return external.size();
    }

    public static int computeFreeCapacityByRole(
        AbstractContainerMenu menu,
        CompanionPlayer companion,
        boolean wantPlayerSlots,
        ItemStack sample
    ) {
        if (sample == null || sample.isEmpty()) return 0;
        var free = new HashMap<Cell, Integer>();
        int sampleMax = sample.getMaxStackSize();
        for (Slot slot : menu.slots) {
            Cell cell = cellOf(slot, companion.getInventory());
            if (cell == null || (cell.backing() == companion.getInventory()) != wantPlayerSlots) continue;
            if (!slot.isActive() || !slot.mayPlace(sample)) continue;
            ItemStack st = slot.getItem();
            int slotCap = Math.min(sampleMax, slotLimit(slot, sample));
            if (st.isEmpty() || ItemStack.isSameItemSameTags(st, sample)) {
                free.merge(cell, Math.max(0, slotCap - st.getCount()), Math::max);
            }
        }
        return free.values().stream().mapToInt(Integer::intValue).sum();
    }

}
