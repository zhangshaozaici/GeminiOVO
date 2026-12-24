package io.github.zhangshaozaici.geminiovo.client;

import net.minecraft.client.Minecraft;
import net.minecraft.client.Screenshot;
import net.minecraft.client.gui.screens.ConnectScreen;
import net.minecraft.client.gui.screens.TitleScreen;
import net.minecraft.client.gui.screens.DisconnectedScreen;
import net.minecraft.client.multiplayer.ServerData;
import net.minecraft.client.multiplayer.resolver.ServerAddress;
import net.minecraft.util.Mth;
import net.minecraftforge.api.distmarker.Dist;
import net.minecraftforge.client.event.RenderPlayerEvent;
import net.minecraftforge.event.TickEvent;
import net.minecraftforge.eventbus.api.SubscribeEvent;
import net.minecraftforge.fml.common.Mod;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;

/** Compiled only in a disposable development client. No names, chat, credentials or world positions. */
@Mod.EventBusSubscriber(modid = "geminiovo", value = Dist.CLIENT)
public final class Witness {
    private static final Path ROOT = Path.of(System.getenv("GEMINI_OVO_WITNESS"));
    private static int sample = -1;
    private static boolean ready, captured, connecting;

    @SubscribeEvent
    public static void tick(TickEvent.ClientTickEvent e) throws IOException {
        if (e.phase != TickEvent.Phase.END) return;
        Minecraft mc = Minecraft.getInstance();
        if (Files.exists(ROOT.resolve("exit"))) mc.stop();
        if (!connecting && mc.screen instanceof TitleScreen && mc.getOverlay() == null) {
            connecting = true;
            String address = "127.0.0.1:" + Integer.parseInt(System.getenv("GEMINI_OVO_WITNESS_PORT"));
            ConnectScreen.startConnecting(mc.screen, mc, ServerAddress.parseString(address), new ServerData("Fixture", address, false), false);
        }
        if (connecting && mc.screen instanceof DisconnectedScreen && !Files.exists(ROOT.resolve("failed")))
            Files.writeString(ROOT.resolve("failed"), "DisconnectedScreen");
        if (!ready && mc.player != null && mc.level != null) {
            ready = true;
            mc.options.hideGui = true;
            Files.createFile(ROOT.resolve("joined"));
        }
    }

    @SubscribeEvent
    public static void rendered(RenderPlayerEvent.Post e) throws IOException {
        var player = e.getEntity();
        Minecraft mc = Minecraft.getInstance();
        if (player == mc.player || sample == player.tickCount || !ready) return;
        sample = player.tickCount;
        float t = e.getPartialTick();
        float head = Mth.rotLerp(t, player.yHeadRotO, player.yHeadRot);
        float body = Mth.rotLerp(t, player.yBodyRotO, player.yBodyRot);
        float pitch = Mth.lerp(t, player.xRotO, player.getXRot());
        Files.writeString(ROOT.resolve("render.csv"), sample + "," + head + "," + body + "," + pitch + ","
            + player.getAttackAnim(t) + "," + player.isCrouching() + "," + player.isUsingItem() + "," + Math.hypot(player.getX() - player.xo, player.getZ() - player.zo) + "\n",
            StandardOpenOption.CREATE, StandardOpenOption.APPEND);
        if (player.swinging && !captured && "true".equals(System.getenv("GEMINI_OVO_CAPTURE"))) {
            captured = true;
            mc.tell(() -> Screenshot.grab(ROOT.toFile(), "swing.png", mc.getMainRenderTarget(), ignored -> {}));
        }
    }
}
