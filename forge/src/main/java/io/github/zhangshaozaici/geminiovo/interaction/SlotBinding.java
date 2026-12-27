package io.github.zhangshaozaici.geminiovo.interaction;

import net.minecraft.world.Container;
import net.minecraft.world.inventory.AbstractContainerMenu;
import net.minecraft.world.inventory.FurnaceResultSlot;
import net.minecraft.world.inventory.ResultSlot;
import net.minecraft.world.inventory.Slot;
import net.minecraftforge.items.IItemHandler;
import net.minecraftforge.items.SlotItemHandler;
import net.minecraftforge.items.wrapper.InvWrapper;
import net.minecraftforge.items.wrapper.PlayerMainInvWrapper;

import javax.annotation.Nullable;

/** A read path to a physical inventory cell. A custom writer cannot inherit that proof. */
record SlotBinding(Container container, int index, boolean writable) {
    private enum Route { INHERITED, NATIVE_TAKE, RESULT, READ_ONLY, UNKNOWN }

    /** With opaque neighbours, neither a custom menu click nor an output callback is local by construction. */
    static boolean localPickup(AbstractContainerMenu menu, Slot slot) {
        return ROUTES.get(slot.getClass()) == Route.INHERITED && nativeClick(menu);
    }

    static boolean nativeClick(AbstractContainerMenu menu) {
        return nativeClick(menu, false);
    }

    static boolean nativeClick(AbstractContainerMenu menu, boolean collectAll) {
        try {
            for (Class<?> type = menu.getClass(); type != AbstractContainerMenu.class; type = type.getSuperclass()) {
                for (var method : type.getDeclaredMethods()) {
                    switch (method.getName()) {
                        case "clicked", "m_150399_", "getSlot", "m_38853_", "getCarried", "m_142621_",
                             "setCarried", "m_142503_" -> { return false; }
                        case "canTakeItemForPickAll", "m_5882_" -> { if (collectAll) return false; }
                    }
                }
            }
            return true;
        } catch (LinkageError | SecurityException unavailable) {
            return false;
        }
    }

    // Only the method dispatch is stable per class. Never cache a handler, owner, or permission.
    // Vanilla names are Mojang names in development and SRG names in the release server.
    private static final ClassValue<Route> ROUTES = new ClassValue<>() {
        @Override protected Route computeValue(Class<?> type) {
            if (type == Slot.class || type == SlotItemHandler.class
                || type == InvWrapper.class || type == PlayerMainInvWrapper.class) return Route.INHERITED;
            if (type == FurnaceResultSlot.class) return Route.NATIVE_TAKE;
            if (type == ResultSlot.class) return Route.READ_ONLY;
            Route route = get(type.getSuperclass());
            if (route == Route.UNKNOWN) return route;
            try {
                for (var method : type.getDeclaredMethods()) {
                    switch (method.getName()) {
                        case "getItem", "m_7993_", "getContainerSlot", "m_150661_", "getSlotIndex",
                             "getItemHandler", "getInv", "getInventoryPlayer", "getStackInSlot", "getSlots" -> {
                            return Route.UNKNOWN;
                        }
                        case "set", "m_5852_", "setByPlayer", "m_269060_", "tryRemove", "m_150641_",
                             "safeTake", "m_150647_", "safeInsert", "m_150656_", "m_150659_",
                             "setStackInSlot", "extractItem", "insertItem" -> route = Route.READ_ONLY;
                        case "remove", "m_6201_", "onTake", "m_142406_", "setChanged", "m_6654_",
                             "checkTakeAchievements", "m_5845_" -> {
                            if (route == Route.INHERITED) route = Route.NATIVE_TAKE;
                        }
                    }
                }
                if (route != Route.NATIVE_TAKE && route != Route.RESULT) return route;
                if (!SlotCallbacks.forwardsToSlot(type)) return Route.READ_ONLY;
                for (var method : type.getDeclaredMethods()) {
                    if (method.getName().equals("onTake") || method.getName().equals("m_142406_")) return Route.RESULT;
                }
                return route;
            } catch (LinkageError | SecurityException unavailable) {
                return Route.UNKNOWN;
            }
        }
    };

    /** Match the actual handler object used by the slot reader, without a write grant. */
    @Nullable
    static Integer handlerIndex(Slot slot, IItemHandler handler) {
        if (!(slot instanceof SlotItemHandler wrapped) || ROUTES.get(slot.getClass()) == Route.UNKNOWN
            || wrapped.getItemHandler() != handler) return null;
        int index = slot.getContainerSlot();
        return index >= 0 && index < handler.getSlots() ? index : null;
    }

    @Nullable
    static SlotBinding resolve(Slot slot, Container inventory) {
        var route = ROUTES.get(slot.getClass());
        if (route == Route.UNKNOWN) return null;
        Container backing = slot.container;
        int index = slot.getContainerSlot();
        if (index < 0) return null;
        // Preserve direct external result slots' native take/XP callbacks. Neither
        // a player view nor a Forge wrapper can inherit this external-slot behavior.
        boolean writable = route == Route.INHERITED || (route == Route.NATIVE_TAKE
            && !(slot instanceof SlotItemHandler) && backing != inventory);
        if (route == Route.RESULT && backing instanceof net.minecraft.world.level.block.entity.BlockEntity
            && slot.getClass().getModule() == backing.getClass().getModule()) {
            var result = slot.getItem();
            writable = result.isEmpty() || !slot.mayPlace(result);
        }
        if (slot instanceof SlotItemHandler wrapped) {
            // The Forge slot's container is a shared dummy. Only known zero-offset wrappers
            // preserve this index. A ranged/sided or supplied handler needs its own proof.
            var handler = wrapped.getItemHandler();
            if (!(handler instanceof InvWrapper || handler instanceof PlayerMainInvWrapper)) return null;
            var handlerRoute = ROUTES.get(handler.getClass());
            if (handlerRoute == Route.UNKNOWN || index >= handler.getSlots()) return null;
            writable &= handlerRoute == Route.INHERITED;
            backing = handler instanceof InvWrapper inv ? inv.getInv() : ((PlayerMainInvWrapper) handler).getInventoryPlayer();
        }
        if (backing == null || index >= backing.getContainerSize()) return null;
        return new SlotBinding(backing, index, writable);
    }
}
