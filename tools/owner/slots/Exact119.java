package test.slots;

import com.google.gson.JsonObject;
import com.mojang.brigadier.builder.LiteralArgumentBuilder;
import net.minecraft.commands.CommandSourceStack;
import net.minecraft.core.BlockPos;
import net.minecraft.server.MinecraftServer;
import net.minecraft.world.Container;
import net.minecraft.world.inventory.Slot;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.item.Items;
import net.minecraftforge.event.ItemStackedOnOtherEvent;
import net.minecraftforge.event.RegisterCommandsEvent;
import net.minecraftforge.event.TickEvent;
import net.minecraftforge.eventbus.api.SubscribeEvent;
import net.minecraftforge.fml.common.Mod;

import java.util.List;

/** Count native PICKUP events and inspect actual inventories, independently of the transfer receipts. */
@Mod.EventBusSubscriber(modid = "probe106")
public final class Exact119 {
    private static int pickups;
    private static boolean disturb;
    private static boolean disabled;

    @SubscribeEvent
    public static void pickup(ItemStackedOnOtherEvent event) {
        pickups++;
    }

    @SubscribeEvent
    public static void tick(TickEvent.ServerTickEvent event) {
        if (pickups == 2 && event.phase == TickEvent.Phase.START) disabled = true;
        if (disturb && pickups == 1 && event.phase == TickEvent.Phase.START) {
            disturb = false;
            var player = event.getServer().m_6846_().m_11314_().get(0);
            player.m_150109_().m_6836_(9, new ItemStack(Items.f_42413_, 1));
        }
    }

    @SubscribeEvent
    public static void register(RegisterCommandsEvent event) {
        var root = LiteralArgumentBuilder.<CommandSourceStack>literal("probe106")
            .requires(c -> c.m_81373_() == null && c.m_6761_(4));
        for (String op : List.of("count", "disturb", "exact", "disable", "filter")) {
            root.then(LiteralArgumentBuilder.<CommandSourceStack>literal(op).executes(c -> {
                if (!op.equals("exact")) {
                    pickups = 0;
                    disabled = false;
                    if (op.equals("disable") || op.equals("filter")) {
                        var player = c.getSource().m_81377_().m_6846_().m_11314_().get(0);
                        var slots = player.f_36096_.f_38839_;
                        var bag = player.m_150109_();
                        for (int i = 0; i < slots.size(); i++) {
                            var slot = slots.get(i);
                            if (slot.f_40218_ != bag) continue;
                            slots.set(i, new Slot(bag, slot.m_150661_(), 0, 0) {
                                @Override public boolean m_6659_() { return !op.equals("disable") || !disabled; }
                                @Override public boolean m_5857_(ItemStack stack) {
                                    return !op.equals("filter") || stack.m_41613_() != 8;
                                }
                            });
                        }
                    }
                    disturb = op.equals("disturb");
                }
                System.out.println("PROBE106=" + inspect(c.getSource().m_81377_()));
                return 1;
            }));
        }
        event.getDispatcher().register(root);
    }

    private static JsonObject inspect(MinecraftServer server) {
        var player = server.m_6846_().m_11314_().get(0);
        var bag = player.m_150109_();
        var block = (Container) server.m_129783_().m_7702_(new BlockPos(0, -60, 2));
        int ingots = 0, other = 0;
        for (int i = 0; i < bag.m_6643_(); i++) {
            var stack = bag.m_8020_(i);
            if (stack.m_41720_() == Items.f_42416_) ingots += stack.m_41613_();
            else other += stack.m_41613_();
        }
        var result = new JsonObject();
        result.addProperty("input", block.m_8020_(0).m_41613_());
        result.addProperty("fuel", block.m_8020_(1).m_41613_());
        result.addProperty("output", block.m_8020_(2).m_41613_());
        result.addProperty("bag", ingots);
        result.addProperty("other", other);
        result.addProperty("cursor", player.f_36096_.m_142621_().m_41613_());
        result.addProperty("pickups", pickups);
        return result;
    }
}
