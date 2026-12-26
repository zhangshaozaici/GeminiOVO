package test.questfixture;

import com.mojang.authlib.GameProfile;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.entity.item.ItemEntity;
import net.minecraft.world.phys.AABB;
import java.util.UUID;

import com.google.gson.JsonObject;
import com.mojang.brigadier.builder.LiteralArgumentBuilder;
import net.minecraft.commands.CommandSourceStack;
import net.minecraft.core.BlockPos;
import net.minecraft.server.MinecraftServer;
import net.minecraft.world.Container;
import net.minecraft.world.inventory.Slot;
import net.minecraft.world.item.Item;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.item.Items;
import net.minecraftforge.common.MinecraftForge;
import net.minecraftforge.event.RegisterCommandsEvent;
import net.minecraftforge.fml.common.Mod;

import java.util.List;

/** Console fixture in a temporary SRG server, independent of the release mod and its menu model. */
@Mod("probe107")
public final class Probe107 {
    private static ServerPlayer host, other;

    public Probe107() {
        MinecraftForge.EVENT_BUS.addListener(this::register);
    }

    private void register(RegisterCommandsEvent event) {
        var command = LiteralArgumentBuilder.<CommandSourceStack>literal("probe107")
            .requires(c -> c.m_81373_() == null && c.m_6761_(4));
        for (var op : List.of("inspect", "replace", "join", "steal", "receive", "check")) {
            command.then(LiteralArgumentBuilder.<CommandSourceStack>literal(op).executes(c -> {
                try {
                    System.out.println("PROBE107=" + inspect(c.getSource().m_81377_(), op));
                    return 1;
                } catch (Exception ex) {
                    System.out.println("PROBE107={\"error\":\"" + ex.getClass().getSimpleName() + "\"}");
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

    private static JsonObject inspect(MinecraftServer server, String op) {
        var player = server.m_6846_().m_11314_().get(0);
        var bag = player.m_150109_();
        var block = server.m_129783_().m_7702_(new BlockPos(0, -60, 2));
        var level = server.m_129783_();
        if (op.equals("replace")) {
            // Close this window during a genuine quick move, after stock changes.
            player.f_36096_.f_38839_.set(0, new Slot((Container) block, 0, 0, 0) {
                @Override public void m_6654_() {
                    super.m_6654_();
                    if (m_7993_().m_41613_() == 0) player.m_6915_();
                }
            });
        }
        if (op.equals("join")) {
            var players = server.m_6846_();
            host = new ServerPlayer(server, level, new GameProfile(UUID.fromString(System.getProperty("probe107.owner")), "TestHost"));
            other = new ServerPlayer(server, level, new GameProfile(UUID.randomUUID(), "Visitor"));
            players.m_11261_(new Local(), host);
            players.m_11261_(new Local(), other);
            other.m_6021_(-8, -60, -8);
            host.m_6021_(2.5, -60, 0.5);
            for (int i = 0; i < 36; i++) host.m_150109_().m_6836_(i, new ItemStack(Items.f_42413_, 64));
        }
        var result = new JsonObject();
        if (op.equals("steal") || op.equals("receive") || op.equals("check")) {
            if (op.equals("receive")) host.m_150109_().m_6836_(0, ItemStack.f_41583_);
            int ground = 0;
            for (var entity : level.m_45976_(ItemEntity.class, new AABB(-12, -62, -12, 12, -56, 12))) {
                if (entity.m_32055_().m_41720_() != Items.f_42413_) continue;
                if (!op.equals("check")) {
                    entity.m_32010_(0);
                    entity.m_6123_(op.equals("steal") ? other : host);
                } else ground += entity.m_32055_().m_41613_();
            }
            result.addProperty("ground", ground);
            result.addProperty("other", count(other.m_150109_(), Items.f_42413_));
            result.addProperty("owner", count(host.m_150109_(), Items.f_42413_));
        }
        result.addProperty("bag", count(bag, Items.f_42413_));
        result.addProperty("chest", block instanceof Container c ? count(c, Items.f_42413_) : 0);
        result.addProperty("cursor", player.f_36096_.m_142621_().m_41613_());
        return result;
    }
}
