package io.github.zhangshaozaici.geminiovo.perception;

import io.github.zhangshaozaici.geminiovo.evidence.PacketEvidenceBus;
import io.github.zhangshaozaici.geminiovo.model.FluidView;
import io.github.zhangshaozaici.geminiovo.model.ItemView;
import net.minecraft.core.Direction;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.level.block.entity.BlockEntity;
import net.minecraftforge.common.capabilities.ForgeCapabilities;
import net.minecraftforge.fluids.capability.IFluidHandler;
import net.minecraftforge.registries.ForgeRegistries;

import javax.annotation.Nullable;
import java.util.ArrayList;
import java.util.List;

/** One projection for the companion inventory, carried items, slots and authorized containers. */
public final class StorageViews {
    private static final int MAX_TANKS = 16;

    private StorageViews() {}

    public static ItemView item(int slot, ItemStack stack) {
        FluidView fluid;
        try {
            fluid = tanks(stack.getCapability(ForgeCapabilities.FLUID_HANDLER_ITEM).resolve().orElse(null), "item");
        } catch (RuntimeException unavailable) {
            fluid = new FluidView("unreadable", List.of(), false);
        }
        return new ItemView(slot, PacketEvidenceBus.itemIdOf(stack), stack.getCount(), stack.getMaxStackSize(),
            stack.getDamageValue(), stack.getMaxDamage(), stack.hasTag() ? Integer.toHexString(stack.getTag().hashCode()) : "", fluid);
    }

    @Nullable
    static FluidView block(@Nullable BlockEntity block) {
        if (block == null) return null;
        try {
            FluidView view = tanks(block.getCapability(ForgeCapabilities.FLUID_HANDLER).resolve().orElse(null), "unsided");
            if (view != null) return view;
            for (Direction face : Direction.values()) {
                view = tanks(block.getCapability(ForgeCapabilities.FLUID_HANDLER, face).resolve().orElse(null), face.getName());
                if (view != null) return view;
            }
            return null;
        } catch (RuntimeException unavailable) {
            return new FluidView("unreadable", List.of(), false);
        }
    }

    @Nullable
    static FluidView tanks(@Nullable IFluidHandler handler, String source) {
        if (handler == null) return null;
        int count = handler.getTanks();
        if (count <= 0) return null;
        var result = new ArrayList<FluidView.Tank>(Math.min(count, MAX_TANKS));
        for (int i = 0; i < Math.min(count, MAX_TANKS); i++) {
            var fluid = handler.getFluidInTank(i);
            var id = fluid.isEmpty() ? null : ForgeRegistries.FLUIDS.getKey(fluid.getFluid());
            result.add(new FluidView.Tank(i, id == null ? null : id.toString(), fluid.getAmount(), handler.getTankCapacity(i)));
        }
        return new FluidView(source, result, count > MAX_TANKS);
    }
}
