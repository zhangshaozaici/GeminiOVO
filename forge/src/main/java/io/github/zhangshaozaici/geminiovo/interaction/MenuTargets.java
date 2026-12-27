package io.github.zhangshaozaici.geminiovo.interaction;

import io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer;
import io.github.zhangshaozaici.geminiovo.interaction.MenuTransfers.MenuSnapshot;
import net.minecraft.world.inventory.AbstractContainerMenu;
import net.minecraft.world.inventory.Slot;

import javax.annotation.Nullable;
import java.util.BitSet;
import java.util.List;

/** Game-thread evidence for one external menu. Never grants access by itself. */
public final class MenuTargets {
    private AbstractContainerMenu menu;
    private List<Slot> slots;
    private BitSet active;
    private MenuSnapshot expected;
    private boolean legacy;

    public void clear() {
        menu = null;
        slots = null;
        active = null;
        expected = null;
        legacy = true;
    }

    public void invalidate() {
        clear();
        legacy = false;
    }

    /** Another observation cannot turn a previously issued index-only click into a new target. */
    public void observe(CompanionPlayer player, long generation) {
        var sample = MenuTransfers.captureAllMenuSlotCounts(player, generation);
        if (expected != null && !matches(player, sample)) legacy = false;
        menu = player.containerMenu;
        slots = List.copyOf(menu.slots);
        active = new BitSet(slots.size());
        for (int i = 0; i < slots.size(); i++) active.set(i, slots.get(i).isActive());
        expected = sample;
    }

    private boolean matches(CompanionPlayer player, MenuSnapshot sample) {
        if (expected == null || menu != player.containerMenu || !expected.matchesMenuWindow(sample)
            || !expected.cells().equals(sample.cells()) || !expected.playerSlots().equals(sample.playerSlots())
            || !expected.slots().equals(sample.slots()) || expected.carriedDiffersFrom(sample)) return false;
        for (int i = 0; i < slots.size(); i++) {
            if (slots.get(i) != menu.slots.get(i) || active.get(i) != slots.get(i).isActive()) return false;
        }
        return true;
    }

    boolean acceptsClick(CompanionPlayer player, MenuSnapshot before) {
        return legacy && matches(player, before);
    }

    /** Preserve deliberate pickup/return sequences only across our own verified inputs. */
    public void advance(CompanionPlayer player, MenuSnapshot before, MenuSnapshot after) {
        if (expected == null) return;
        if (!matches(player, before) || !before.matchesMenuWindow(after)
            || !before.cells().equals(after.cells()) || !before.playerSlots().equals(after.playerSlots())) {
            invalidate();
            return;
        }
        expected = after;
    }
}
