package io.github.zhangshaozaici.geminiovo.client;

import io.github.zhangshaozaici.geminiovo.network.GeminiNetwork;
import net.minecraftforge.client.event.ClientPlayerNetworkEvent;
import net.minecraftforge.common.MinecraftForge;
import net.minecraftforge.event.TickEvent;
import net.minecraftforge.eventbus.api.SubscribeEvent;

import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Client-only wiring for companion skin sync.
 */
public final class GeminiClientHooks {
    private static final AtomicBoolean INITIALIZED = new AtomicBoolean(false);

    private GeminiClientHooks() {
    }

    public static void init() {
        if (!INITIALIZED.compareAndSet(false, true)) {
            return;
        }
        GeminiNetwork.registerClientHandlers(CompanionSkinClient::applySync);
        MinecraftForge.EVENT_BUS.register(new EventHandler());
    }

    public static final class EventHandler {
        @SubscribeEvent
        public void onLoggingOut(ClientPlayerNetworkEvent.LoggingOut event) {
            CompanionSkinClient.clearSession();
        }

        @SubscribeEvent
        public void onClientTick(TickEvent.ClientTickEvent event) {
            if (event.phase == TickEvent.Phase.END) {
                CompanionSkinClient.onClientTick();
            }
        }
    }
}
