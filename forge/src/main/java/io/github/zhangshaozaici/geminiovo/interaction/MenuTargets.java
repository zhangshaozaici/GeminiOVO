package io.github.zhangshaozaici.geminiovo.interaction;

import io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer;
import io.github.zhangshaozaici.geminiovo.interaction.MenuTransfers.ItemVariantKey;
import io.github.zhangshaozaici.geminiovo.interaction.MenuTransfers.MenuSnapshot;
import net.minecraft.world.inventory.AbstractContainerMenu;
import net.minecraft.world.inventory.Slot;

import javax.annotation.Nullable;
import java.util.BitSet;
import java.util.List;
import java.util.Objects;
import java.util.UUID;

/** Game-thread evidence for one external menu. Never grants access by itself. */
public final class MenuTargets {
    private AbstractContainerMenu menu;
    private List<Slot> slots;
    private BitSet active;
    private MenuSnapshot expected;
    @Nullable private BitSet legacySlots;
    @Nullable private ItemVariantKey[] legacyItems;
    @Nullable private String viewId;

    void clear() {
        menu = null;
        slots = null;
        active = null;
        expected = null;
        legacySlots = null;
        legacyItems = null;
        viewId = null;
    }

    public void invalidate() {
        clear();
        legacySlots = new BitSet();
    }

    /** Another observation cannot turn a previously issued index-only click into a new target. */
    public String observe(CompanionPlayer player, long generation) {
        var sample = MenuTransfers.captureAllMenuSlotCounts(player, generation);
        if (legacySlots == null) {
            legacySlots = new BitSet();
            legacySlots.set(0, sample.slots().size());
            legacyItems = new ItemVariantKey[sample.slots().size()];
            retainVariants(sample);
        }
        if (expected != null && !matches(player, sample)) {
            viewId = null;
            if (player.containerMenu != menu || !expected.matchesLiveMenu(menu, generation)
                || expected.carriedDiffersFrom(sample)) {
                legacySlots.clear();
            } else {
                // A local pickup may still use an unchanged cell beside a newly opaque one.
                for (int i = 0; i < slots.size(); i++) {
                    if (slots.get(i) != menu.slots.get(i) || active.get(i) != slots.get(i).isActive()
                        || !Objects.equals(expected.cells().get(i), sample.cells().get(i))
                        || !Objects.equals(expected.slots().get(i), sample.slots().get(i))) legacySlots.clear(i);
                }
            }
        }
        if (viewId == null) viewId = UUID.randomUUID().toString();
        menu = player.containerMenu;
        slots = List.copyOf(menu.slots);
        active = new BitSet(slots.size());
        for (int i = 0; i < slots.size(); i++) active.set(i, slots.get(i).isActive());
        expected = sample;
        return viewId;
    }

    private boolean matches(CompanionPlayer player, MenuSnapshot sample) {
        if (expected == null || menu != player.containerMenu || menu.slots.size() != slots.size()
            || !expected.matchesMenuWindow(sample)
            || !expected.cells().equals(sample.cells()) || !expected.playerSlots().equals(sample.playerSlots())
            || !expected.slots().equals(sample.slots()) || expected.carriedDiffersFrom(sample)) return false;
        for (int i = 0; i < slots.size(); i++) {
            if (slots.get(i) != menu.slots.get(i) || active.get(i) != slots.get(i).isActive()) return false;
        }
        return true;
    }

    public boolean accepts(CompanionPlayer player, MenuSnapshot before, String requested) {
        return requested.equals(viewId) && matches(player, before);
    }

    boolean acceptsClick(CompanionPlayer player, MenuSnapshot before, @Nullable String requested, int index, boolean pickup) {
        if (requested != null) return accepts(player, before, requested);
        return legacySlots != null && legacySlots.get(index)
            && (pickup || legacySlots.cardinality() == before.slots().size()) && matches(player, before);
    }

    /** Preserve deliberate pickup/return sequences only across our own verified inputs. */
    public boolean advance(CompanionPlayer player, MenuSnapshot before, MenuSnapshot after) {
        if (expected == null) return false;
        if (!matches(player, before) || !before.matchesMenuWindow(after)
            || !before.cells().equals(after.cells()) || !before.playerSlots().equals(after.playerSlots())) {
            invalidate();
            return false;
        }
        retainVariants(after);
        expected = after;
        viewId = null;
        return true;
    }

    // Keep the first occupied variant across an empty cursor round-trip. Even a
    // verified swap does not authorize an earlier index-only input on the replacement.
    private void retainVariants(MenuSnapshot sample) {
        for (int i = legacySlots.nextSetBit(0); i >= 0; i = legacySlots.nextSetBit(i + 1)) {
            var item = ItemVariantKey.of(sample.slots().get(i));
            if (item.isAir()) continue;
            if (legacyItems[i] == null) legacyItems[i] = item;
            else if (!legacyItems[i].equals(item)) legacySlots.clear(i);
        }
    }
}
