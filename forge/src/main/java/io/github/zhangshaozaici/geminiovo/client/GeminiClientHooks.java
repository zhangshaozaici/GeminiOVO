package io.github.zhangshaozaici.geminiovo.client;

import io.github.zhangshaozaici.geminiovo.network.GeminiNetwork;
import io.github.zhangshaozaici.geminiovo.storage.HomePaths;
import io.github.zhangshaozaici.geminiovo.tts.AnifLiveTtsEngine;
import net.minecraft.client.Minecraft;
import net.minecraft.network.chat.Component;
import net.minecraft.sounds.SoundSource;
import net.minecraftforge.client.event.ClientPlayerNetworkEvent;
import net.minecraftforge.common.MinecraftForge;
import net.minecraftforge.event.TickEvent;
import net.minecraftforge.eventbus.api.SubscribeEvent;

import javax.annotation.Nullable;
import java.util.Locale;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Client-only wiring for companion skin sync and local AnifLive-TTS playback.
 */
public final class GeminiClientHooks {
    private static final AtomicBoolean INITIALIZED = new AtomicBoolean(false);

    private GeminiClientHooks() {
    }

    public static void init() {
        if (!INITIALIZED.compareAndSet(false, true)) {
            return;
        }
        AnifLiveTtsEngine engine = new AnifLiveTtsEngine(
            HomePaths.resolve(),
            GeminiClientHooks::clientVolumeMultiplier,
            AnifLiveTtsEngine.systemAudioSink()
        );

        Runtime.getRuntime().addShutdownHook(new Thread(engine::stopSession, "GeminiOVO-TTS-Shutdown"));

        GeminiNetwork.registerClientHandlers(new GeminiNetwork.ClientHandlers() {
            @Override
            public void onSkinSync(UUID companionUuid, String skinModel, int revision, byte[] pngBytes) {
                CompanionSkinClient.applySync(companionUuid, skinModel, revision, pngBytes);
            }

            @Override
            public void onSpeak(String text, @Nullable String emotion, @Nullable Double intensity, long tick) {
                engine.enqueueSpeak(text, emotion, intensity);
            }

            @Override
            public void onTtsControl(String action, @Nullable String arg1, @Nullable String arg2) {
                handleTtsControl(engine, action);
            }
        });

        MinecraftForge.EVENT_BUS.register(new EventHandler(engine));
    }

    private static double clientVolumeMultiplier() {
        Minecraft mc = Minecraft.getInstance();
        if (mc == null || mc.options == null) {
            return 1.0;
        }
        return mc.options.getSoundSourceVolume(SoundSource.MASTER)
            * mc.options.getSoundSourceVolume(SoundSource.VOICE);
    }

    private static void handleTtsControl(AnifLiveTtsEngine engine, @Nullable String action) {
        if (action == null) {
            return;
        }
        switch (action.trim().toLowerCase(Locale.ROOT)) {
            case "stop" -> engine.cancelSpeaking();
            case "reload" -> engine.reloadConfig();
            case "restart" -> {
                Thread t = new Thread(engine::restartManagedServer, "GeminiOVO-TTS-Restart");
                t.setDaemon(true);
                t.start();
            }
            case "status" -> {
                AnifLiveTtsEngine.StatusSnapshot snap = engine.status();
                String msg = String.format(
                    Locale.ROOT,
                    "[GeminiOVO TTS] enabled=%s autoStart=%s healthy=%s managed=%s voiceReady=%s voice=%s vol=%.2f queue=%d url=%s%s",
                    snap.enabled(),
                    snap.autoStart(),
                    snap.serviceHealthy(),
                    snap.managedByMod(),
                    snap.voiceReady(),
                    snap.voiceProfile(),
                    snap.volume(),
                    snap.queuedCount(),
                    snap.baseUrl(),
                    (snap.lastError() == null || snap.lastError().isBlank()) ? "" : " error=" + snap.lastError()
                );
                Minecraft mc = Minecraft.getInstance();
                mc.execute(() -> {
                    if (mc.player != null) {
                        mc.player.displayClientMessage(Component.literal(msg), false);
                    }
                });
            }
            default -> {
            }
        }
    }

    public static final class EventHandler {
        private final AnifLiveTtsEngine engine;

        private EventHandler(AnifLiveTtsEngine engine) {
            this.engine = engine;
        }

        @SubscribeEvent
        public void onLoggingIn(ClientPlayerNetworkEvent.LoggingIn event) {
            engine.startSession();
        }

        @SubscribeEvent
        public void onLoggingOut(ClientPlayerNetworkEvent.LoggingOut event) {
            CompanionSkinClient.clearSession();
            engine.stopSession();
        }

        @SubscribeEvent
        public void onClientTick(TickEvent.ClientTickEvent event) {
            if (event.phase == TickEvent.Phase.END) {
                CompanionSkinClient.onClientTick();
            }
        }
    }
}
