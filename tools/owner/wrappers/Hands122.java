package test.wrappers;

import com.google.gson.JsonObject;
import com.mojang.brigadier.builder.LiteralArgumentBuilder;
import net.minecraft.commands.CommandSourceStack;
import net.minecraft.core.BlockPos;
import net.minecraft.server.MinecraftServer;
import net.minecraft.world.InteractionResult;
import net.minecraft.world.inventory.AbstractContainerMenu;
import net.minecraft.world.item.ItemStack;
import net.minecraftforge.event.RegisterCommandsEvent;
import net.minecraftforge.event.entity.player.PlayerInteractEvent;
import net.minecraftforge.eventbus.api.EventPriority;
import net.minecraftforge.eventbus.api.SubscribeEvent;
import net.minecraftforge.fml.common.Mod;
import net.minecraftforge.registries.ForgeRegistries;

/** Server-only witness. Reads native interactions and the sole test player's own menu. */
@Mod.EventBusSubscriber(modid = "probe117")
public final class Hands122 {
    private static final BlockPos POS = new BlockPos(0, -60, 2);
    private static int clicks;
    private static String hit;
    private static AbstractContainerMenu stale;

    private static String id(ItemStack stack) {
        return ForgeRegistries.ITEMS.getKey(stack.m_41720_()).toString();
    }

    @SubscribeEvent(priority = EventPriority.HIGHEST, receiveCanceled = true)
    public static void click(PlayerInteractEvent.RightClickBlock event) {
        clicks++;
        hit = event.getHand() + "/" + event.getFace().name() + "/" + id(event.getItemStack())
            + (POS.equals(event.getPos()) ? "" : "/wrong-target");
        // One lost open: a callback consumes the click but restores exactly the old menu.
        if (stale != null) {
            event.getEntity().f_36096_ = stale;
            stale = null;
            event.setCancellationResult(InteractionResult.SUCCESS);
            event.setCanceled(true);
        }
    }

    @SubscribeEvent
    public static void register(RegisterCommandsEvent event) {
        event.getDispatcher().register(LiteralArgumentBuilder.<CommandSourceStack>literal("probe117")
            .requires(c -> c.m_81373_() == null && c.m_6761_(4))
            .then(LiteralArgumentBuilder.<CommandSourceStack>literal("reuse").executes(c -> {
                stale = c.getSource().m_81377_().m_6846_().m_11314_().get(0).f_36096_;
                System.out.println("PROBE117={}");
                return 1;
            }))
            .then(LiteralArgumentBuilder.<CommandSourceStack>literal("hands").executes(c -> {
                System.out.println("PROBE117=" + inspect(c.getSource().m_81377_()));
                return 1;
            })));
    }

    private static JsonObject inspect(MinecraftServer server) {
        var player = server.m_6846_().m_11314_().get(0);
        var menu = player.f_36096_;
        var bag = player.m_150109_();
        var result = new JsonObject();
        result.addProperty("clicks", clicks);
        result.addProperty("hit", hit);
        result.addProperty("main", id(player.m_21205_()));
        result.addProperty("damage", player.m_21205_().m_41773_());
        result.addProperty("off", id(player.m_21206_()));
        result.addProperty("self", menu == player.f_36095_);
        result.addProperty("window", menu.f_38840_);
        result.addProperty("cursor", menu.m_142621_().m_41613_());
        result.addProperty("state", server.m_129783_().m_8055_(POS).toString());
        var contents = new JsonObject();
        for (int i = 0; i < bag.m_6643_(); i++) {
            var item = bag.m_8020_(i);
            if (item.m_41619_()) continue;
            String key = id(item);
            contents.addProperty(key, item.m_41613_() + (contents.has(key) ? contents.get(key).getAsInt() : 0));
        }
        result.add("bag", contents);
        return result;
    }
}
