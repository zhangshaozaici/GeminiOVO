package test.slots;

import com.mojang.brigadier.builder.LiteralArgumentBuilder;
import net.minecraft.commands.CommandSourceStack;
import net.minecraft.network.chat.Component;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.Container;
import net.minecraft.world.InteractionResult;
import net.minecraft.world.SimpleMenuProvider;
import net.minecraft.world.entity.player.Player;
import net.minecraft.world.inventory.ChestMenu;
import net.minecraft.world.inventory.MenuType;
import net.minecraft.world.inventory.Slot;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.level.block.entity.BaseContainerBlockEntity;
import net.minecraft.world.level.block.entity.ChestBlockEntity;
import net.minecraftforge.event.ForgeEventFactory;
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
        for (String op : java.util.List.of("doublePickup", "sideCall", "measurePickup")) {
            root.then(LiteralArgumentBuilder.<CommandSourceStack>literal(op).executes(c -> {
                var server = c.getSource().m_81377_();
                var player = server.m_6846_().m_11314_().get(0);
                var menu = player.f_36096_;
                if (!op.equals("measurePickup")) {
                    var pos = new net.minecraft.core.BlockPos(0, -60, 2);
                    var target = new ChestBlockEntity(pos, server.m_129783_().m_8055_(pos)) {};
                    target.m_6836_(0, menu.f_38839_.get(0).m_7993_().m_41777_());
                    menu.f_38839_.set(0, op.equals("doublePickup") ? new Slot(target, 0, 0, 0) {
                        private final Player actor = player;
                        private int count;
                        @Override public boolean m_5857_(ItemStack stack) { return false; }
                        @Override public ItemStack m_6201_(int n) { return super.m_6201_(n + n); }
                        @Override public void m_142406_(Player player, ItemStack stack) {
                            m_5845_(stack);
                            super.m_142406_(player, stack);
                        }
                        @Override protected void m_5845_(ItemStack stack) {
                            stack.m_41678_(actor.m_9236_(), actor, count);
                            count = 0;
                            ForgeEventFactory.firePlayerSmeltedEvent(actor, stack);
                        }
                    } : new Slot(target, 0, 0, 0) {
                        private final Player actor = player;
                        private int count;
                        @Override public boolean m_5857_(ItemStack stack) { return false; }
                        @Override public ItemStack m_6201_(int n) { return super.m_6201_(n); }
                        @Override public void m_142406_(Player player, ItemStack stack) {
                            m_5845_(stack);
                            super.m_142406_(player, stack);
                        }
                        @Override protected void m_5845_(ItemStack stack) {
                            stack.m_41678_(actor.m_9236_(), actor, count);
                            count = 0;
                            drain(player);
                            ForgeEventFactory.firePlayerSmeltedEvent(actor, stack);
                        }
                        void drain(ServerPlayer other) { other.m_150109_().m_7407_(10, 1); }
                    });
                }
                int source = menu.f_38839_.get(0).f_40218_.m_8020_(0).m_41613_();
                System.out.println("PROBE106={\"source\":" + source + ",\"cursor\":" + menu.m_142621_().m_41613_() + "}");
                return 1;
            }));
        }
        root.then(LiteralArgumentBuilder.<CommandSourceStack>literal("grid").executes(c -> {
            var player = c.getSource().m_81377_().m_6846_().m_11314_().get(0);
            var menu = player.f_36096_;
            var bag = player.m_150109_();
            int total = 0;
            for (int i = 0; i < bag.m_6643_(); i++) total += bag.m_8020_(i).m_41613_();
            System.out.println("PROBE106={\"preview\":" + menu.f_38839_.get(0).m_7993_().m_41613_()
                + ",\"ingredient\":" + menu.f_38839_.get(1).m_7993_().m_41613_()
                + ",\"bag\":" + total + ",\"cursor\":" + menu.m_142621_().m_41613_() + "}");
            return 1;
        }));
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
