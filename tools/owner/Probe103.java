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
import net.minecraftforge.fml.common.Mod;

import java.util.List;
import java.util.UUID;

/** Console-only fixture for the disposable SRG server. No dependencies on the mod under test. */
@Mod("probe103")
public final class Probe103 {
    private static final UUID OWNER = UUID.fromString(System.getProperty("probe103.owner"));

    public Probe103() {
        MinecraftForge.EVENT_BUS.addListener(this::register);
    }

    private void register(RegisterCommandsEvent event) {
        var command = LiteralArgumentBuilder.<CommandSourceStack>literal("probe103")
            .requires(c -> c.m_81373_() == null && c.m_6761_(4));
        for (var op : List.of("message", "during", "spoof", "stop", "inspect", "sources", "overflow")) {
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
