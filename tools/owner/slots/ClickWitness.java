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
import net.minecraft.world.level.block.entity.BaseContainerBlockEntity;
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
    private static String change;

    @SubscribeEvent
    public static void register(RegisterCommandsEvent event) {
        var root = LiteralArgumentBuilder.<CommandSourceStack>literal("probe106")
            .requires(c -> c.m_81373_() == null && c.m_6761_(4));
        for (String op : java.util.List.of("rename", "consume", "renameAndOpen", "configuration")) {
            root.then(LiteralArgumentBuilder.<CommandSourceStack>literal(op).executes(c -> {
                if (!op.equals("configuration")) change = op;
                var pos = new net.minecraft.core.BlockPos(0, -60, 2);
                var chest = (BaseContainerBlockEntity) c.getSource().m_81377_().m_129783_().m_7702_(pos);
                System.out.println("PROBE106={\"renamed\":" + (chest.m_7770_() != null) + "}");
                return 1;
            }));
        }
        event.getDispatcher().register(root);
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
        if (change != null) {
            String mode = change;
            change = null;
            if (mode.startsWith("rename"))
                ((BaseContainerBlockEntity) event.getLevel().m_7702_(event.getPos())).m_58638_(Component.m_237113_("private-probe"));
            else event.getEntity().m_150109_().m_7407_(10, 1);
            if (mode.equals("renameAndOpen")) return;
            event.setCancellationResult(InteractionResult.SUCCESS);
            event.setCanceled(true);
            return;
        }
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
