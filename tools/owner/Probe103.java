package test.owner;

import com.google.gson.JsonObject;
import com.mojang.authlib.GameProfile;
import com.mojang.brigadier.builder.LiteralArgumentBuilder;
import net.minecraft.commands.CommandSourceStack;
import net.minecraft.core.BlockPos;
import net.minecraft.network.chat.Component;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerPlayer;
import net.minecraftforge.common.MinecraftForge;
import net.minecraftforge.event.RegisterCommandsEvent;
import net.minecraftforge.event.ServerChatEvent;
import net.minecraftforge.event.entity.EntityJoinLevelEvent;
import net.minecraftforge.event.entity.living.LivingEntityUseItemEvent;
import net.minecraftforge.event.entity.player.PlayerInteractEvent;
import net.minecraftforge.event.TickEvent;
import net.minecraft.world.InteractionResult;
import net.minecraft.world.level.block.Blocks;
import net.minecraftforge.fml.common.Mod;
import net.minecraft.world.entity.projectile.AbstractArrow;

import java.util.List;
import java.util.UUID;

/** Console-only fixture for the disposable SRG server. No dependencies on the mod under test. */
@Mod("probe103")
public final class Probe103 {
    private static final UUID OWNER = UUID.fromString(System.getProperty("probe103.owner"));

    private static int starts, launches, miningTicks, lastMiningTick = -1;
    private static final BlockPos TAP_TARGET = new BlockPos(0, -60, 2);
    private static final List<String> digs = new java.util.ArrayList<>();
    private static final List<String> presses = new java.util.ArrayList<>();
    private static boolean watching, moved, replaceOnTick;
    private static double x, y, z;

    public Probe103() {
        MinecraftForge.EVENT_BUS.addListener((net.minecraftforge.event.entity.player.PlayerEvent.BreakSpeed event) -> {
            int tick = event.getEntity().f_19797_;
            if (lastMiningTick != tick && event.getPosition().filter(TAP_TARGET::equals).isPresent()) {
                lastMiningTick = tick;
                miningTicks++;
            }
        });
        MinecraftForge.EVENT_BUS.addListener(net.minecraftforge.eventbus.api.EventPriority.LOWEST, true,
            (PlayerInteractEvent.LeftClickBlock event) -> digs.add(event.getAction().name()));
        MinecraftForge.EVENT_BUS.addListener((PlayerInteractEvent.LeftClickBlock event) -> {
            if (event.getAction() != PlayerInteractEvent.LeftClickBlock.Action.START) return;
            var tool = event.getItemStack();
            var tag = tool.m_41783_();
            if (tag != null && tag.m_128461_("Sample").equals("tap_cancel")) event.setCanceled(true);
            if (tag != null && tag.m_128461_("Sample").equals("tap_wall")) {
                for (int y = -60; y <= -58; y++) {
                    event.getLevel().m_46597_(new BlockPos(0, y, 1), Blocks.f_50069_.m_49966_());
                }
            }
            if (tag == null || !tag.m_128461_("Sample").equals("switch")) return;
            var replacement = tool.m_41777_();
            replacement.m_41783_().m_128359_("Sample", "changed");
            event.getEntity().m_21008_(event.getHand(), replacement);
        });
        MinecraftForge.EVENT_BUS.addListener((PlayerInteractEvent.EntityInteractSpecific event) -> {
            var tag = event.getItemStack().m_41783_();
            if (tag == null || !"entity_hold".equals(tag.m_128461_("Sample"))) return;
            event.getEntity().m_6672_(event.getHand());
            event.setCancellationResult(InteractionResult.SUCCESS);
            event.setCanceled(true);
        });
        MinecraftForge.EVENT_BUS.addListener((PlayerInteractEvent.RightClickBlock event) -> {
            var tag = event.getItemStack().m_41783_();
            if (tag == null || tag.m_128461_("Sample").isEmpty()) return;
            String item = tag.m_128461_("Sample");
            presses.add(item);
            if (item.equals("same_stack")) replaceOnTick = true;
            if (item.equals("replace")) {
                var replacement = event.getItemStack().m_41777_();
                replacement.m_41783_().m_128359_("Sample", "other");
                event.getEntity().m_21008_(event.getHand(), replacement);
                event.setCancellationResult(InteractionResult.SUCCESS);
                event.setCanceled(true);
                return;
            }
            if (item.startsWith("deny") || item.equals("pass") || item.equals("accepted")) {
                event.setCancellationResult(item.equals("pass") ? InteractionResult.PASS :
                    item.equals("accepted") ? InteractionResult.SUCCESS : InteractionResult.FAIL);
                event.setCanceled(true);
            }
        });
        MinecraftForge.EVENT_BUS.addListener((TickEvent.PlayerTickEvent event) -> {
            if (replaceOnTick && event.player instanceof ServerPlayer p) {
                replaceOnTick = false;
                p.m_21008_(net.minecraft.world.InteractionHand.MAIN_HAND, p.m_21205_().m_41777_());
            }
            if (!(event.player instanceof ServerPlayer player) || !presses.contains("deny_wall")) return;
            var tag = player.m_21205_().m_41783_();
            if (tag != null && tag.m_128461_("Sample").equals("backup")) {
                for (int y = -60; y <= -58; y++) {
                    player.m_284548_().m_46597_(new BlockPos(0, y, 1), Blocks.f_50069_.m_49966_());
                }
            }
        });
        MinecraftForge.EVENT_BUS.addListener((LivingEntityUseItemEvent.Start event) -> {
            if (event.getEntity() instanceof ServerPlayer) starts++;
        });
        MinecraftForge.EVENT_BUS.addListener((EntityJoinLevelEvent event) -> {
            if (event.getEntity() instanceof AbstractArrow arrow && arrow.m_19749_() instanceof ServerPlayer) launches++;
        });
        MinecraftForge.EVENT_BUS.addListener((net.minecraftforge.event.TickEvent.PlayerTickEvent event) -> {
            if (watching && event.player instanceof ServerPlayer player) {
                moved |= Math.abs(x - player.m_20185_()) > 1e-4 || Math.abs(y - player.m_20186_()) > 1e-4
                    || Math.abs(z - player.m_20189_()) > 1e-4;
            }
        });
        MinecraftForge.EVENT_BUS.addListener(this::register);
    }

    private void register(RegisterCommandsEvent event) {
        var command = LiteralArgumentBuilder.<CommandSourceStack>literal("probe103")
            .requires(c -> c.m_81373_() == null && c.m_6761_(4));
        for (var op : List.of("message", "during", "spoof", "stop", "inspect", "sources", "hand", "replace", "end",
            "overflow", "track", "motion", "remote", "tools", "tap", "stock", "storage", "mining")) {
            command.then(LiteralArgumentBuilder.<CommandSourceStack>literal(op).executes(c -> {
                try {
                    act(c.getSource().m_81377_(), op);
                    return 1;
                } catch (Exception ex) {
                    System.out.println("PROBE103={\"error\":\"" + ex.getClass().getSimpleName() + "\"}");
                    return 0;
                }
            }));
        }
        event.getDispatcher().register(command);
    }

    private static void act(MinecraftServer server, String op) throws InterruptedException {
        if (op.equals("stock") || op.equals("storage")) {
            var block = server.m_129783_().m_7702_(TAP_TARGET);
            var result = new JsonObject();
            var provider = (net.minecraftforge.common.capabilities.ICapabilityProvider) block;
            var handler = provider.getCapability(net.minecraftforge.common.capabilities.ForgeCapabilities.ITEM_HANDLER)
                .resolve().orElseThrow();
            var bag = server.m_6846_().m_11314_().get(0).m_150109_();
            for (int slot = 0; slot < 2; slot++) {
                if (op.equals("stock") && !handler.insertItem(slot, bag.m_8020_(slot).m_41777_(), false).m_41619_()) {
                    throw new IllegalStateException("stock");
                }
                var stack = handler.getStackInSlot(slot);
                result.addProperty("slot" + slot, stack.m_41720_() + "/" + stack.m_41613_());
            }
            for (int slot = 0; slot < 36; slot++) {
                var stack = bag.m_8020_(slot);
                if (!stack.m_41619_()) result.addProperty("bag" + slot, stack.m_41720_() + "/" + stack.m_41613_());
            }
            System.out.println("PROBE103=" + result);
            return;
        }
        if (op.equals("mining")) {
            System.out.println("PROBE103={\"ticks\":" + miningTicks + "}");
            miningTicks = 0;
            return;
        }
        if (op.equals("tap")) {
            var result = new JsonObject();
            result.addProperty("state", server.m_129783_().m_8055_(TAP_TARGET).toString());
            result.addProperty("actions", String.join(",", digs));
            digs.clear();
            System.out.println("PROBE103=" + result);
            return;
        }
        if (op.equals("tools")) {
            var player = server.m_6846_().m_11314_().get(0);
            var bag = player.m_150109_();
            var result = new JsonObject();
            result.addProperty("selected", bag.f_35977_);
            if (!presses.isEmpty()) result.addProperty("presses", String.join(",", presses));
            presses.clear();
            for (int slot = 0; slot < 36; slot++) {
                var stack = bag.m_8020_(slot);
                var tag = stack.m_41783_();
                if (tag == null || tag.m_128461_("Sample").isEmpty()) continue;
                result.addProperty("slot" + slot, tag.m_128461_("Sample") + "/" + stack.m_41773_());
            }
            result.addProperty("target", server.m_129783_().m_8055_(new BlockPos(0, -60, 2)).m_60734_().toString());
            System.out.println("PROBE103=" + result);
            return;
        }
        if (op.equals("hand") || op.equals("replace") || op.equals("end")) {
            var player = server.m_6846_().m_11314_().get(0);
            if (!op.equals("hand")) {
                player.m_5810_();
                if (op.equals("replace")) player.m_6672_(net.minecraft.world.InteractionHand.MAIN_HAND);
            }
            var result = new JsonObject();
            result.addProperty("active", player.m_6117_());
            result.addProperty("starts", starts);
            result.addProperty("launches", launches);
            result.addProperty("hand", player.m_7655_().name());
            result.addProperty("ticks", player.m_21252_());
            result.addProperty("arrows", player.m_21206_().m_41613_());
            result.addProperty("count", player.m_21205_().m_41613_());
            result.addProperty("item", player.m_21211_().m_41720_().toString());
            System.out.println("PROBE103=" + result);
            return;
        }
        if (op.equals("track") || op.equals("motion")) {
            watching = op.equals("track");
            if (watching) {
                var player = server.m_6846_().m_11314_().get(0);
                x = player.m_20185_();
                y = player.m_20186_();
                z = player.m_20189_();
                moved = false;
            }
            var result = new JsonObject();
            result.addProperty("moved", moved);
            System.out.println("PROBE103=" + result);
            return;
        }
        if (op.equals("remote")) {
            var result = new JsonObject();
            result.addProperty("tile", server.m_129783_().m_8055_(new BlockPos(1008, -60, 0)).m_60734_().toString());
            System.out.println("PROBE103=" + result);
            return;
        }
        if (op.equals("sources")) {
            var result = new JsonObject();
            result.addProperty("marker", server.m_129783_().m_8055_(new BlockPos(-3, -60, 0)).m_60734_().toString());
            System.out.println("PROBE103=" + result);
            return;
        }
        if (op.equals("inspect")) {
            var result = new JsonObject();
            var inv = server.m_6846_().m_11314_().get(0).m_150109_();
            int bricks = 0;
            for (int i = 0; i < inv.m_6643_(); i++) {
                var stack = inv.m_8020_(i);
                if (stack.m_41720_().toString().equals("bricks")) bricks += stack.m_41613_();
            }
            result.addProperty("bricks", bricks);
            for (int x = 1; x <= 2; x++) result.addProperty("tile" + x,
                server.m_129783_().m_8055_(new BlockPos(x, -60, 2)).m_60734_().toString());
            System.out.println("PROBE103=" + result);
            return;
        }
        boolean spoof = op.equals("spoof") || op.equals("overflow");
        var host = new ServerPlayer(server, server.m_129783_(),
            new GameProfile(spoof ? UUID.randomUUID() : OWNER, "TestHost"));
        if (op.equals("during")) {
            // Signal the HTTP caller, then delay this tick so the request queues behind this command.
            System.out.println("PROBE103={\"armed\":true}");
            Thread.sleep(1000);
        }
        String message = spoof || op.equals("stop") ? "stop" : "Change of plan";
        int count = op.equals("overflow") ? 520 : 1;
        for (int i = 0; i < count; i++) {
            MinecraftForge.EVENT_BUS.post(new ServerChatEvent(host, message, Component.m_237113_(message)));
        }
        if (!op.equals("during")) System.out.println("PROBE103=" + new JsonObject());
    }
}
