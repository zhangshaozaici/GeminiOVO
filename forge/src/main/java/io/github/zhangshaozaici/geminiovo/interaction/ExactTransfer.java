package io.github.zhangshaozaici.geminiovo.interaction;

import io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer;
import io.github.zhangshaozaici.geminiovo.interaction.MenuTransfers.Cell;
import io.github.zhangshaozaici.geminiovo.interaction.MenuTransfers.ClickDiff;
import io.github.zhangshaozaici.geminiovo.interaction.MenuTransfers.ItemVariantKey;
import io.github.zhangshaozaici.geminiovo.interaction.MenuTransfers.MenuSnapshot;
import net.minecraft.world.inventory.AbstractContainerMenu;
import net.minecraft.world.inventory.ChestMenu;
import net.minecraft.world.inventory.ClickType;
import net.minecraft.world.inventory.Slot;
import net.minecraft.world.item.ItemStack;
import net.minecraftforge.items.SlotItemHandler;
import net.minecraftforge.items.wrapper.InvWrapper;
import net.minecraftforge.items.wrapper.PlayerMainInvWrapper;

import javax.annotation.Nullable;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.function.BooleanSupplier;
import java.util.function.Predicate;

/** One live window only. The executor discards this route on suspension and retains settled counts. */
public final class ExactTransfer {
    public record Click(boolean issued, String item, int delta, int cursor, boolean finished, String failure,
                        @Nullable ClickDiff diff, int clicks) {}

    private record Press(int source, int dest, int slot, int button, ClickType type, int sourceDelta,
                         int destDelta, ItemVariantKey variant) {}

    private final AbstractContainerMenu menu;
    private final List<Slot> slots;
    private final boolean take;
    private final List<Press> route = new ArrayList<>();
    private MenuSnapshot expected;
    private int clicks;
    private int movable;
    private String reason = "";

    private ExactTransfer(CompanionPlayer player, boolean take, long generation) {
        this.take = take;
        this.menu = player.containerMenu;
        this.slots = List.copyOf(menu.slots);
        this.expected = MenuTransfers.captureAllMenuSlotCounts(player, generation);
    }

    public int movable() { return movable; }
    public String reason() { return reason; }
    public long generation() { return expected.menuGeneration(); }
    public MenuSnapshot snapshot() { return expected; }

    /** Negative indices leave the corresponding side unconstrained. Call after authorizing the open menu. */
    public static ExactTransfer plan(CompanionPlayer player, boolean take, int requested, boolean allowPartial,
                                     Predicate<ItemStack> matches, int sourceSlot, int destinationSlot, long generation) {
        ExactTransfer plan = new ExactTransfer(player, take, generation);
        if (plan.expected.carriedCount() != 0 || generation <= 0 || plan.menu == player.inventoryMenu) {
            plan.reason = "invalid_menu_or_cursor";
            return plan;
        }
        plan.reserve(player, requested, allowPartial, matches, sourceSlot, destinationSlot);
        return plan;
    }

    private void reserve(CompanionPlayer player, int requested, boolean allowPartial, Predicate<ItemStack> matches,
                         int sourceSlot, int destinationSlot) {
        var contents = new HashMap<Cell, ItemStack>();
        var destinations = new ArrayList<Integer>();
        var sources = new ArrayList<Integer>();
        var seen = new HashSet<Cell>();
        long available = 0;
        for (int i = 0; i < slots.size(); i++) {
            Slot slot = slots.get(i);
            Cell cell = expected.cells().get(i);
            if (cell == null || !slot.isActive() || MenuTransfers.slotWriteIssue(slot, player.getInventory(), i) != null) continue;
            if (expected.playerSlots().get(i) == take) {
                if (destinationSlot >= 0 && i != destinationSlot) continue;
                destinations.add(i);
                contents.putIfAbsent(cell, slot.getItem().copy());
            } else if ((sourceSlot < 0 || i == sourceSlot) && !slot.getItem().isEmpty()
                && matches.test(slot.getItem()) && slot.mayPickup(player) && seen.add(cell)) {
                sources.add(i);
                available += slot.getItem().getCount();
            }
        }
        // A scarce empty cell should not go to a one-item variant ahead of a matching full stack.
        var stockByVariant = new HashMap<ItemVariantKey, Long>();
        for (int source : sources) {
            var stack = expected.slots().get(source);
            stockByVariant.merge(ItemVariantKey.of(stack), (long) stack.count(), Long::sum);
        }
        if (stockByVariant.size() > 1) {
            sources.sort(java.util.Comparator.<Integer>comparingLong(
                i -> stockByVariant.get(ItemVariantKey.of(expected.slots().get(i)))).reversed());
        }
        boolean quick = sourceSlot < 0 && destinationSlot < 0 && knownShiftRoute(player);
        if (take && quick) Collections.reverse(destinations);
        boolean splitBlocked = false;
        for (int source : sources) {
            Slot from = slots.get(source);
            ItemStack sample = from.getItem().copy();
            int stock = sample.getCount();
            if (stock <= 0 || stock > sample.getMaxStackSize()) {
                splitBlocked = true;
                continue;
            }
            int left = Math.min(stock, requested - movable);
            var targets = new ArrayList<Target>();
            // Fill compatible stacks first. Two menu views must not promise the same physical space.
            var reserved = new HashSet<Cell>();
            for (int pass = 0; pass < 2 && left > 0; pass++) {
                for (int dest : destinations) {
                    Cell cell = expected.cells().get(dest);
                    ItemStack stored = contents.get(cell);
                    if (stored.isEmpty() != (pass == 1) || reserved.contains(cell)) continue;
                    Slot to = slots.get(dest);
                    if (!canMerge(player, to, stored, sample)) continue;
                    if (!to.mayPlace(sample)) continue;
                    int free = capacity(to, sample) - stored.getCount();
                    if (free <= 0) continue;
                    reserved.add(cell);
                    targets.add(new Target(dest, free));
                    left -= Math.min(left, free);
                    if (left == 0) break;
                }
            }
            int limit = Math.min(stock, requested - movable) - left;
            if (limit <= 0) continue;
            int amount = limit;
            if (limit < stock && (!from.mayPlace(sample) || capacity(from, sample) < stock)) {
                // With no return path every pickup must fit. A right click takes ceil(stock / 2).
                int rest = stock;
                while (stock - rest / 2 <= limit) rest /= 2;
                amount = stock - rest;
                if (amount < limit && left == 0) splitBlocked = true;
            }
            if (amount == 0) continue;
            var variant = ItemVariantKey.of(expected.slots().get(source));
            int start = route.size();
            if (quick && amount == stock && targets.size() == 1) {
                route.add(new Press(source, targets.get(0).index, source, 0, ClickType.QUICK_MOVE, -stock, stock, variant));
            } else {
                split(source, variant, stock, amount, targets);
            }
            if (!verifyPlacements(player, start, contents)) {
                route.subList(start, route.size()).clear();
                splitBlocked = true;
                continue;
            }
            movable += amount;
            if (movable == requested) return;
        }
        reason = available < requested ? "source_short" : splitBlocked ? "cannot_split" : "capacity_short";
        if (!allowPartial) {
            route.clear();
            movable = 0;
        }
    }

    // Only a vanilla storage menu with its original partition has a known shift-click direction.
    private boolean knownShiftRoute(CompanionPlayer player) {
        if (menu.getClass() != ChestMenu.class) return false;
        int external = ((ChestMenu) menu).getRowCount() * 9;
        if (slots.size() != external + player.getInventory().items.size()) return false;
        var seen = new HashSet<Cell>();
        for (int i = 0; i < slots.size(); i++) {
            Cell cell = expected.cells().get(i);
            if (cell == null || !slots.get(i).isActive() || !seen.add(cell)
                || MenuTransfers.slotWriteIssue(slots.get(i), player.getInventory(), i) != null
                || expected.playerSlots().get(i) != (i >= external)
                || (i >= external) == take && slots.get(i).getClass() != Slot.class) return false;
        }
        return true;
    }

    private record Target(int index, int free) {}

    private static int capacity(Slot slot, ItemStack stack) {
        return Math.min(stack.getMaxStackSize(), MenuTransfers.slotLimit(slot, stack));
    }

    private void split(int source, ItemVariantKey variant, int stock, int amount, List<Target> targets) {
        int dest = 0;
        int space = targets.get(0).free;
        while (amount > 0) {
            int button = amount == stock ? 0 : 1;
            int picked = button == 0 ? stock : (stock + 1) / 2;
            route.add(new Press(source, -1, source, button, ClickType.PICKUP, -picked, 0, variant));
            stock -= picked;
            // Only a reversible source can get here with excess. Prefer returning the smaller split.
            while (picked > amount && picked - amount <= amount) {
                route.add(new Press(source, -1, source, 1, ClickType.PICKUP, 1, 0, variant));
                picked--;
            }
            while (amount > 0 && picked > 0) {
                int index = targets.get(dest).index;
                int fill = Math.min(picked, space);
                int place = fill <= amount ? fill : 1;
                route.add(new Press(source, index, index, fill <= amount ? 0 : 1, ClickType.PICKUP, 0, place, variant));
                amount -= place;
                picked -= place;
                space -= place;
                if (space == 0 && amount > 0) space = targets.get(++dest).free;
            }
            if (picked > 0) route.add(new Press(source, -1, source, 0, ClickType.PICKUP, picked, 0, variant));
        }
    }

    /** Execute exactly one native input. A stop must not suppress verification of an already issued input. */
    public Click next(CompanionPlayer player, BooleanSupplier authorized, BooleanSupplier stopped) {
        if (clicks >= route.size()) throw new IllegalStateException("No pending transfer input");
        Press press = route.get(clicks);
        if (!live(player, authorized)) {
            return abort(press, false, "Menu or access changed", -1);
        }
        if (!eligible(player, press)) {
            return abort(press, false, "Slot rules changed", live(player, authorized) ? menu.getCarried().getCount() : -1);
        }
        var before = MenuTransfers.captureAllMenuSlotCounts(player, generation());
        if (!sameLayout(before) || !live(player, authorized)) {
            return abort(press, false, "Menu, access or slot mapping changed before click", -1);
        }
        if (!expected.slots().equals(before.slots()) || expected.carriedDiffersFrom(before) || stopped.getAsBoolean()) {
            return abort(press, false, "Stopped or menu contents changed before click", before.carriedCount());
        }

        player.forgetCursorReturn();
        menu.clicked(press.slot, press.button, press.type, player);
        clicks++;
        if (player.containerMenu == menu) menu.broadcastChanges();
        if (!live(player, authorized)) {
            return abort(press, true, "Menu, access or slot mapping changed during click", -1);
        }
        var after = MenuTransfers.captureAllMenuSlotCounts(player, generation());
        ClickDiff diff = MenuTransfers.diffTransfer(before, after, !take, press.variant.itemId());
        if (!sameLayout(after)) {
            return abort(press, true, "Menu slot mapping changed during click", -1);
        }
        boolean verified = diff.reconciled() && matchesEndpoints(press, before, after, diff);
        if (!verified || diff.srcDelta() != press.sourceDelta || diff.dstDelta() != press.destDelta) {
            // A mod can handle the native pickup and deposit items itself. Do not follow the
            // remaining route, but credit a conserved transfer to the reserved destination.
            int received = verified && diff.srcDelta() <= 0 ? Math.max(0, diff.dstDelta()) : 0;
            if (received > 0) expected = after;
            route.clear();
            return new Click(true, press.variant.itemId(), received, after.carriedCount(), false,
                "Unexpected slot or cursor change", diff, clicks);
        }
        expected = after;
        return new Click(true, press.variant.itemId(), press.destDelta, after.carriedCount(), clicks == route.size(),
            "", diff, clicks);
    }

    private boolean matchesEndpoints(Press press, MenuSnapshot before, MenuSnapshot after, ClickDiff diff) {
        if (diff.srcDelta() + diff.dstDelta() + diff.carriedDelta() != 0
            || before.carriedCount() > 0 && !press.variant.equals(ItemVariantKey.of(before.carried()))
            || after.carriedCount() > 0 && !press.variant.equals(ItemVariantKey.of(after.carried()))) return false;
        // A pickup press has no destination of its own. Only its preflighted deposit is authorized.
        int destination = press.dest;
        for (int i = clicks; diff.dstDelta() > 0 && destination < 0 && i < route.size() && route.get(i).source == press.source; i++) {
            destination = route.get(i).dest;
        }
        if (destination < 0 && diff.dstDelta() != 0) return false;
        Cell source = before.cells().get(press.source);
        Cell target = before.cells().get(destination);
        for (var change : diff.changedSlots().entrySet()) {
            int index = change.getKey();
            Cell cell = before.cells().get(index);
            int delta = source.equals(cell) ? diff.srcDelta() : target != null && target.equals(cell) ? diff.dstDelta() : 0;
            var old = before.slots().get(index);
            var now = change.getValue();
            if (delta == 0 || now.count() - old.count() != delta
                || !MenuTransfers.isEmptySlot(old) && !press.variant.equals(ItemVariantKey.of(old))
                || !MenuTransfers.isEmptySlot(now) && !press.variant.equals(ItemVariantKey.of(now))) return false;
        }
        return true;
    }

    private Click abort(Press press, boolean issued, String failure, int cursor) {
        route.clear();
        return new Click(issued, press.variant.itemId(), 0, cursor, false, failure, null, clicks);
    }

    private boolean live(CompanionPlayer player, BooleanSupplier authorized) {
        if (player.containerMenu != menu || !authorized.getAsBoolean() || !menu.stillValid(player)
            || slots.size() != menu.slots.size()) return false;
        for (int i = 0; i < slots.size(); i++) if (slots.get(i) != menu.slots.get(i)) return false;
        return true;
    }

    private boolean sameLayout(MenuSnapshot sample) {
        return expected.matchesMenuWindow(sample) && expected.cells().equals(sample.cells())
            && expected.playerSlots().equals(sample.playerSlots());
    }

    private boolean eligible(CompanionPlayer player, Press press) {
        Slot source = slots.get(press.source);
        if (!source.isActive() || MenuTransfers.slotWriteIssue(source, player.getInventory(), press.source) != null
            || MenuTransfers.clickBlocker(player, menu, press.slot, press.type) != null) return false;
        if (press.type == ClickType.QUICK_MOVE && !knownShiftRoute(player)) return false;
        if (press.sourceDelta < 0) return verifyPlacements(player, clicks, null);
        return fits(player, press.slot, menu.getCarried(), slots.get(press.slot).getItem(),
            press.sourceDelta + press.destDelta, press.button);
    }

    // Dry-run all deposits from one source, with each actual cursor size. At execution time check
    // the path to the next empty cursor again, including the receiving slots, before taking anything.
    private boolean verifyPlacements(CompanionPlayer player, int start, @Nullable Map<Cell, ItemStack> contents) {
        ItemStack sample = slots.get(route.get(start).source).getItem();
        int stock = sample.getCount();
        int held = 0;
        var deposits = new HashMap<Cell, ItemStack>();
        for (int i = start; i < route.size(); i++) {
            Press press = route.get(i);
            if (press.sourceDelta > 0 && !fits(player, press.source, sample.copyWithCount(held),
                sample.copyWithCount(stock), press.sourceDelta, press.button)) return false;
            stock += press.sourceDelta;
            held -= press.sourceDelta;
            if (press.destDelta > 0) {
                Cell cell = expected.cells().get(press.dest);
                ItemStack stored = deposits.get(cell);
                if (stored == null) stored = contents == null ? slots.get(press.dest).getItem() : contents.get(cell);
                if (!fits(player, press.dest, sample.copyWithCount(held), stored, press.destDelta, press.button)) return false;
                deposits.put(cell, sample.copyWithCount(stored.getCount() + press.destDelta));
                held -= press.destDelta;
            }
            if (contents == null && held == 0) return true;
        }
        if (held != 0) return false;
        if (contents != null) contents.putAll(deposits);
        return true;
    }

    private boolean fits(CompanionPlayer player, int index, ItemStack sample, ItemStack stored, int count, int button) {
        Slot target = slots.get(index);
        return target.isActive() && !sample.isEmpty() && MenuTransfers.slotWriteIssue(target, player.getInventory(), index) == null
            && target.mayPlace(sample)
            && canMerge(player, target, stored, sample)
            && Math.min(capacity(target, sample) - stored.getCount(), button == 1 ? 1 : sample.getCount()) == count;
    }

    private static boolean canMerge(CompanionPlayer player, Slot target, ItemStack stored, ItemStack sample) {
        if (stored.isEmpty()) return true;
        if (!ItemStack.isSameItemSameTags(stored, sample)) return false;
        if (target.mayPickup(player)) return true;
        // During preflight an earlier deposit may exist only in the simulation. These Forge
        // wrappers implement mayPickup by simulating extraction, which fails on the live empty cell.
        // At execution the first deposit must already be visible and pass the native check above.
        if (target.getClass() != SlotItemHandler.class || !target.getItem().isEmpty()) return false;
        var handler = ((SlotItemHandler) target).getItemHandler();
        return handler.getClass() == InvWrapper.class || handler.getClass() == PlayerMainInvWrapper.class;
    }

}
