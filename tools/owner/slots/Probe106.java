package test.slots;

import com.google.gson.JsonObject;
import com.mojang.brigadier.builder.LiteralArgumentBuilder;
import net.minecraft.commands.CommandSourceStack;
import net.minecraft.core.BlockPos;
import net.minecraft.server.MinecraftServer;
import net.minecraft.world.Container;
import net.minecraft.world.SimpleContainer;
import net.minecraft.world.entity.player.Inventory;
import net.minecraft.world.inventory.ChestMenu;
import net.minecraft.world.inventory.Slot;
import net.minecraft.world.item.Item;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.item.Items;
import net.minecraftforge.common.MinecraftForge;
import net.minecraftforge.event.RegisterCommandsEvent;
import net.minecraftforge.fml.common.Mod;
import net.minecraftforge.items.SlotItemHandler;
import net.minecraftforge.items.wrapper.InvWrapper;
import net.minecraftforge.items.wrapper.PlayerMainInvWrapper;
import net.minecraftforge.items.wrapper.RangedWrapper;

import java.util.List;

/** Console fixture in a temporary SRG server, independent of the release mod and its menu model. */
@Mod("probe106")
public final class Probe106 {
    public Probe106() {
        MinecraftForge.EVENT_BUS.addListener(this::register);
    }

    private void register(RegisterCommandsEvent event) {
        var command = LiteralArgumentBuilder.<CommandSourceStack>literal("probe106")
            .requires(c -> c.m_81373_() == null && c.m_6761_(4));
        for (var op : List.of("inspect", "mix", "opaque", "external", "replace", "close", "reroute")) {
            command.then(LiteralArgumentBuilder.<CommandSourceStack>literal(op).executes(c -> {
                try {
                    System.out.println("PROBE106=" + inspect(c.getSource().m_81377_(), op));
                    return 1;
                } catch (Exception ex) {
                    System.out.println("PROBE106={\"error\":\"" + ex.getClass().getSimpleName() + "\"}");
                    return 0;
                }
            }));
        }
        event.getDispatcher().register(command);
    }

    private static int count(Container container, Item item) {
        int n = 0;
        for (int i = 0; i < container.m_6643_(); i++) {
            var stack = container.m_8020_(i);
            if (stack.m_41720_() == item) n += stack.m_41613_();
        }
        return n;
    }

    private static void mix(List<Slot> slots, Inventory bag) {
        // All contain the same-looking ore. Neither position nor matching item proves ownership.
        var other = new SimpleContainer(bag.m_8020_(9).m_41777_());
        var own = new InvWrapper(bag);
        slots.set(0, new SlotItemHandler(new InvWrapper(other), 0, 0, 0));
        slots.set(1, new SlotItemHandler(own, 9, 0, 0));
        slots.set(2, new SlotItemHandler(new RangedWrapper(own, 9, 10), 0, 0, 0));
        slots.set(3, new SlotItemHandler(new PlayerMainInvWrapper(bag), 9, 0, 0));
        slots.set(4, new Slot(bag, 9, 0, 0) {
            @Override public ItemStack m_7993_() { return other.m_8020_(0); }
        });
        slots.set(5, new SlotItemHandler(new InvWrapper(bag) {
            @Override public ItemStack getStackInSlot(int slot) { return other.m_8020_(0); }
        }, 9, 0, 0));
        slots.set(6, new SlotItemHandler(own, 9, 0, 0) {
            @Override public ItemStack m_7993_() { return other.m_8020_(0); }
        });
    }

    private static JsonObject inspect(MinecraftServer server, String op) {
        var player = server.m_6846_().m_11314_().get(0);
        var bag = player.m_150109_();
        if (op.equals("replace")) player.f_36096_ = ChestMenu.m_39255_(player.f_36096_.f_38840_, bag);
        if (op.equals("close")) player.m_6915_();
        if (op.equals("mix")) mix(player.f_36096_.f_38839_, bag);
        if (op.equals("opaque") || op.equals("external")) {
            var slots = player.f_36096_.f_38839_;
            for (int i = 0; i < slots.size(); i++) {
                if (slots.get(i).m_7993_() == bag.m_8020_(9)) {
                    var other = new SimpleContainer(bag.m_8020_(9).m_41777_());
                    slots.set(i, new SlotItemHandler(op.equals("opaque")
                        ? new RangedWrapper(new InvWrapper(bag), 9, 10) : new InvWrapper(other), 0, 0, 0));
                }
            }
        }
        var block = (Container) server.m_129783_().m_7702_(new BlockPos(0, -60, 2));
        if (op.equals("reroute")) {
            // The menu swaps the ingredient slot while the player is asking whether it accepts the ore.
            var slots = player.f_36096_.f_38839_;
            slots.set(0, new Slot(block, 0, 0, 0) {
                @Override public boolean m_5857_(ItemStack stack) {
                    if (stack.m_41720_() == Items.f_151050_) slots.set(0, new Slot(new SimpleContainer(1), 0, 0, 0));
                    return true;
                }
            });
        }
        var result = new JsonObject();
        result.addProperty("raw", count(bag, Items.f_151050_));
        result.addProperty("coal", count(bag, Items.f_42413_));
        result.addProperty("ingots", count(bag, Items.f_42416_));
        result.addProperty("input", count(block, Items.f_151050_));
        result.addProperty("fuel", count(block, Items.f_42413_));
        result.addProperty("output", count(block, Items.f_42416_));
        result.addProperty("cursor", player.f_36096_.m_142621_().m_41613_());
        return result;
    }
}
