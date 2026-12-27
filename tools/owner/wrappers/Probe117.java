package test.wrappers;

import com.google.gson.JsonObject;
import com.mojang.brigadier.builder.LiteralArgumentBuilder;
import net.minecraft.commands.CommandSourceStack;
import net.minecraft.server.MinecraftServer;
import net.minecraft.core.BlockPos;
import net.minecraft.core.Direction;
import net.minecraftforge.common.capabilities.ForgeCapabilities;
import net.minecraftforge.common.capabilities.ICapabilityProvider;
import net.minecraft.world.SimpleContainer;
import net.minecraft.world.inventory.Slot;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.entity.player.Player;
import net.minecraftforge.items.IItemHandler;
import net.minecraftforge.items.wrapper.RangedWrapper;
import net.minecraftforge.common.MinecraftForge;
import net.minecraftforge.event.RegisterCommandsEvent;
import net.minecraftforge.fml.common.Mod;
import net.minecraftforge.items.SlotItemHandler;
import net.minecraftforge.items.wrapper.InvWrapper;

import java.util.List;

@Mod("probe117")
public final class Probe117 {
    public Probe117() {
        MinecraftForge.EVENT_BUS.addListener(this::register);
    }

    private void register(RegisterCommandsEvent event) {
        var command = LiteralArgumentBuilder.<CommandSourceStack>literal("probe117")
            .requires(c -> c.m_81373_() == null && c.m_6761_(4));
        for (var op : List.of("inspect", "mix", "redirects", "replace", "interfaces")) {
            command.then(LiteralArgumentBuilder.<CommandSourceStack>literal(op).executes(c -> {
                try {
                    System.out.println("PROBE117=" + inspect(c.getSource().m_81377_(), op));
                    return 1;
                } catch (Exception ex) {
                    System.out.println("PROBE117={\"error\":\"" + ex.getClass().getSimpleName() + "\"}");
                    return 0;
                }
            }));
        }
        event.getDispatcher().register(command);
    }

    private static SimpleContainer other;
    private static int writes;

    private static JsonObject inspect(MinecraftServer server, String op) {
        var player = server.m_6846_().m_11314_().get(0);
        var bag = player.m_150109_();
        var menu = player.f_36096_;
        var slots = menu.f_38839_;
        if (op.equals("replace")) {
            player.f_36096_ = net.minecraft.world.inventory.ChestMenu.m_39255_(menu.f_38840_, bag);
        }
        if (op.equals("mix")) {
            other = new SimpleContainer(bag.m_8020_(9).m_41777_());
            slots.set(0, new Slot(bag, 9, 0, 0));
            slots.set(1, new SlotItemHandler(new InvWrapper(other), 0, 0, 0) {});
            slots.set(2, new SlotItemHandler(new InvWrapper(bag), 9, 0, 0) {});
        }
        if (op.equals("redirects")) {
            var own = new InvWrapper(bag);
            var decoy = new InvWrapper(other);
            slots.set(0, new SlotItemHandler(own, 9, 0, 0) {
                @Override public void m_5852_(ItemStack stack) { writes++; other.m_6836_(0, stack); }
            });
            slots.set(1, new SlotItemHandler(own, 9, 0, 0) {
                @Override public ItemStack m_7993_() { return other.m_8020_(0); }
            });
            slots.set(2, new SlotItemHandler(own, 0, 0, 0) {
                boolean current;
                @Override public IItemHandler getItemHandler() { return (current = !current) ? own : decoy; }
            });
            slots.set(3, new SlotItemHandler(new InvWrapper(bag) {
                @Override public void setStackInSlot(int index, ItemStack stack) { writes++; other.m_6836_(0, stack); }
            }, 9, 0, 0));
            slots.set(4, new Slot(other, 0, 0, 0) {
                @Override public ItemStack m_7993_() { return bag.m_8020_(9); }
            });
            slots.set(5, new Slot(bag, 9, 0, 0) {
                @Override public void m_5852_(ItemStack stack) { writes++; other.m_6836_(0, stack); }
            });
            slots.set(6, new SlotItemHandler(own, 9, 0, 0) {
                @Override public boolean m_8010_(Player player) { return false; }
            });
            slots.set(7, new SlotItemHandler(new RangedWrapper(own, 9, 10), 0, 0, 0));
            slots.set(8, new SlotItemHandler(own, 9, 0, 0) {
                @Override public int m_150661_() { return 4; }
            });
        }
        var result = new JsonObject();
        result.addProperty("other", other.m_8020_(0).m_41613_());
        result.addProperty("writes", writes);
        if (op.equals("interfaces")) {
            var block = server.m_129783_().m_7702_(new BlockPos(0, -60, 2));
            var provider = (ICapabilityProvider) (Object) block;
            var handler = provider.getCapability(ForgeCapabilities.ITEM_HANDLER, null).orElseThrow(IllegalStateException::new);
            int shared = 0, own = 0;
            for (Slot slot : slots) {
                if (slot instanceof SlotItemHandler wrapped) {
                    var storage = wrapped.getItemHandler();
                    if (storage == handler) shared++;
                    if (storage instanceof InvWrapper view && view.getInv() == bag) own++;
                } else if (slot.f_40218_ == bag) own++;
            }
            result.addProperty("shared", shared);
            result.addProperty("own", own);
            result.addProperty("differentSide", provider.getCapability(ForgeCapabilities.ITEM_HANDLER, Direction.UP)
                .orElse(null) != handler);
            int total = 0;
            for (int i = 0; i < handler.getSlots(); i++) total += handler.getStackInSlot(i).m_41613_();
            result.addProperty("machine", total);
        }
        result.addProperty("bag", bag.m_8020_(9).m_41613_());
        result.addProperty("cursor", menu.m_142621_().m_41613_());
        return result;
    }
}
