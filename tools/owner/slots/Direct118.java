package test.slots;

import com.google.gson.JsonObject;
import com.mojang.brigadier.builder.LiteralArgumentBuilder;
import net.minecraft.commands.CommandSourceStack;
import net.minecraft.core.BlockPos;
import net.minecraft.server.MinecraftServer;
import net.minecraft.world.Container;
import net.minecraft.world.entity.player.Player;
import net.minecraft.world.inventory.ChestMenu;
import net.minecraft.world.inventory.Slot;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.item.Items;
import net.minecraftforge.event.RegisterCommandsEvent;
import net.minecraftforge.event.ItemStackedOnOtherEvent;
import net.minecraftforge.event.TickEvent;
import net.minecraftforge.eventbus.api.SubscribeEvent;
import net.minecraftforge.fml.common.Mod;
import net.minecraftforge.items.SlotItemHandler;
import net.minecraftforge.items.wrapper.InvWrapper;
import net.minecraftforge.items.wrapper.RangedWrapper;

import java.util.List;

/** Inspect actual backing cells, including a separately populated opaque slot. */
@Mod.EventBusSubscriber(modid = "probe106")
public final class Direct118 {
    private static String interruption;

    @SubscribeEvent
    public static void input(ItemStackedOnOtherEvent event) {
        if (!"holdInput".equals(interruption)) return;
        interruption = null;
        System.out.println("PROBE106={\"issued\":true}");
        // Give the real HTTP call a deterministic chance to queue while this native input finishes.
        try { Thread.sleep(500); } catch (InterruptedException e) { Thread.currentThread().interrupt(); }
    }

    @SubscribeEvent
    public static void nextTick(TickEvent.ServerTickEvent event) {
        if (interruption == null || event.phase != TickEvent.Phase.START || interruption.equals("holdInput")) return;
        var player = event.getServer().m_6846_().m_11314_().get(0);
        var menu = player.f_36096_;
        if (menu.m_142621_().m_41613_() == 0) return;
        player.m_6915_();
        if (interruption.equals("reopenInput"))
            player.f_36096_ = ChestMenu.m_39255_(menu.f_38840_, player.m_150109_());
        interruption = null;
    }

    @SubscribeEvent
    public static void register(RegisterCommandsEvent event) {
        var root = LiteralArgumentBuilder.<CommandSourceStack>literal("probe106")
            .requires(c -> c.m_81373_() == null && c.m_6761_(4));
        root.then(LiteralArgumentBuilder.<CommandSourceStack>literal("signal").executes(c -> 1));
        for (String op : List.of("decoy", "pair", "spill", "swapCells", "closeInput", "reopenInput", "holdInput")) {
            root.then(LiteralArgumentBuilder.<CommandSourceStack>literal(op).executes(c -> {
                System.out.println("PROBE106=" + inspect(c.getSource().m_81377_(), op));
                return 1;
            }));
        }
        event.getDispatcher().register(root);
    }

    private static JsonObject inspect(MinecraftServer server, String op) {
        var player = server.m_6846_().m_11314_().get(0);
        var bag = player.m_150109_();
        var chest = (Container) server.m_129783_().m_7702_(new BlockPos(0, -60, 2));
        var slots = player.f_36096_.f_38839_;
        if (op.endsWith("Input")) interruption = op;
        if (op.equals("swapCells")) {
            slots.set(0, new Slot(chest, 1, 0, 0));
            slots.set(1, new Slot(chest, 0, 0, 0));
        }
        if (op.equals("decoy"))
            slots.set(26, new SlotItemHandler(new RangedWrapper(new InvWrapper(chest), 26, 27), 0, 0, 0));
        if (op.equals("spill")) slots.set(0, new Slot(chest, 0, 0, 0) {
            @Override public void m_142406_(Player player, ItemStack stack) {
                chest.m_7407_(26, 1);
                super.m_142406_(player, stack);
            }
        });
        var result = new JsonObject();
        result.addProperty("source", chest.m_8020_(0).m_41613_());
        result.addProperty("destination", bag.m_8020_(10).m_41613_());
        result.addProperty("destinationIron", bag.m_8020_(10).m_41720_() == Items.f_42416_);
        result.addProperty("decoy", chest.m_8020_(26).m_41613_());
        result.addProperty("decoyCoal", chest.m_8020_(26).m_41720_() == Items.f_42413_);
        result.addProperty("cursor", player.f_36096_.m_142621_().m_41613_());
        return result;
    }
}
