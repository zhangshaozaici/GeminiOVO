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
import net.minecraftforge.event.RegisterCommandsEvent;
import net.minecraftforge.eventbus.api.SubscribeEvent;
import net.minecraftforge.fml.common.Mod;

import java.util.List;

/** Add views to the real chest window. Read each real inventory independently of those views. */
@Mod.EventBusSubscriber(modid = "probe106")
public final class Cells116 {
    @SubscribeEvent
    public static void register(RegisterCommandsEvent event) {
        var root = LiteralArgumentBuilder.<CommandSourceStack>literal("probe106")
            .requires(c -> c.m_81373_() == null && c.m_6761_(4));
        for (String op : List.of("cells", "source", "destination", "both", "inactive", "remap")) {
            root.then(LiteralArgumentBuilder.<CommandSourceStack>literal(op).executes(c -> {
                System.out.println("PROBE106=" + inspect(c.getSource().m_81377_(), op));
                return 1;
            }));
        }
        event.getDispatcher().register(root);
    }

    private static int ingots(Container container) {
        int n = 0;
        for (int i = 0; i < container.m_6643_(); i++) {
            var stack = container.m_8020_(i);
            if (stack.m_41720_() == Items.f_42416_) n += stack.m_41613_();
        }
        return n;
    }

    private static JsonObject inspect(MinecraftServer server, String op) {
        var player = server.m_6846_().m_11314_().get(0);
        var bag = player.m_150109_();
        var chest = (Container) server.m_129783_().m_7702_(new BlockPos(0, -60, 2));
        var slots = player.f_36096_.f_38839_;
        if (op.equals("source") || op.equals("both")) slots.set(1, new Slot(chest, 0, 0, 0));
        if (op.equals("destination") || op.equals("both")) slots.set(2, new Slot(bag, 8, 0, 0));
        if (op.equals("inactive")) slots.set(0, new Slot(chest, 0, 0, 0) {
            @Override public boolean m_6659_() { return false; }
        });
        if (op.equals("remap")) slots.set(0, new Slot(chest, 0, 0, 0) {
            @Override public boolean m_5857_(ItemStack sample) {
                // The window changes its mapping while the player checks placement. No item moves.
                if (sample.m_41720_() == Items.f_42416_) {
                    slots.set(0, new Slot(chest, 1, 0, 0));
                    slots.set(1, new Slot(chest, 0, 0, 0));
                }
                return true;
            }
        });
        var result = new JsonObject();
        result.addProperty("chest", ingots(chest));
        result.addProperty("bag", ingots(bag));
        result.addProperty("first", chest.m_8020_(0).m_41613_());
        result.addProperty("second", chest.m_8020_(1).m_41613_());
        result.addProperty("cursor", player.f_36096_.m_142621_().m_41613_());
        return result;
    }
}
