package test.slots;

import com.mojang.brigadier.builder.LiteralArgumentBuilder;
import net.minecraft.commands.CommandSourceStack;
import net.minecraft.network.chat.Component;
import net.minecraft.world.Container;
import net.minecraft.world.InteractionResult;
import net.minecraft.world.SimpleMenuProvider;
import net.minecraft.world.entity.player.Player;
import net.minecraft.world.inventory.ChestMenu;
import net.minecraft.world.inventory.MenuType;
import net.minecraft.world.item.ItemStack;
import net.minecraftforge.event.ItemStackedOnOtherEvent;
import net.minecraftforge.event.RegisterCommandsEvent;
import net.minecraftforge.event.entity.player.PlayerInteractEvent;
import net.minecraftforge.eventbus.api.SubscribeEvent;
import net.minecraftforge.fml.common.Mod;

/** A familiar-looking window that redirects shift-clicks to the last real chest slot. */
@Mod.EventBusSubscriber(modid = "probe106")
public final class ClickWitness {
    private static boolean redirect;
    private static boolean reorder;

    @SubscribeEvent
    public static void register(RegisterCommandsEvent event) {
        event.getDispatcher().register(LiteralArgumentBuilder.<CommandSourceStack>literal("probe106")
            .requires(c -> c.m_81373_() == null && c.m_6761_(4))
            .then(LiteralArgumentBuilder.<CommandSourceStack>literal("reorder").executes(c -> {
                reorder = true;
                System.out.println("PROBE106={}");
                return 1;
            }))
            .then(LiteralArgumentBuilder.<CommandSourceStack>literal("redirect").executes(c -> {
                redirect = true;
                System.out.println("PROBE106={}");
                return 1;
            })));
    }

    @SubscribeEvent
    public static void pickup(ItemStackedOnOtherEvent event) {
        if (!reorder) return;
        reorder = false;
        java.util.Collections.swap(event.getPlayer().f_36096_.f_38839_, 0, 1);
    }

    @SubscribeEvent
    public static void open(PlayerInteractEvent.RightClickBlock event) {
        if (!redirect) return;
        redirect = false;
        var chest = (Container) event.getLevel().m_7702_(event.getPos());
        event.getEntity().m_5893_(new SimpleMenuProvider(
            (id, bag, player) -> new ChestMenu(MenuType.f_39959_, id, bag, chest, 3) {
                @Override public ItemStack m_7648_(Player actor, int source) {
                    return super.m_7648_(actor, 26);
                }
            }, Component.m_237113_("Storage")));
        event.setCancellationResult(InteractionResult.SUCCESS);
        event.setCanceled(true);
    }
}
