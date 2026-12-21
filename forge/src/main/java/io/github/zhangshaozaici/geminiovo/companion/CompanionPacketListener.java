package io.github.zhangshaozaici.geminiovo.companion;

import io.github.zhangshaozaici.geminiovo.evidence.PacketEvidenceBus;
import net.minecraft.network.Connection;
import net.minecraft.network.PacketSendListener;
import net.minecraft.network.chat.Component;
import net.minecraft.network.protocol.Packet;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.server.network.ServerGamePacketListenerImpl;

import javax.annotation.Nullable;

/**
 * In-process packet listener attached to CompanionPlayer.
 * Prevents keep-alive timeout kicks while forwarding every server sync packet
 * into PacketEvidenceBus for verified write/inventory accounting.
 */
public final class CompanionPacketListener extends ServerGamePacketListenerImpl {
    private final PacketEvidenceBus evidenceBus;

    public CompanionPacketListener(
        MinecraftServer server,
        Connection connection,
        ServerPlayer player,
        PacketEvidenceBus evidenceBus
    ) {
        super(server, connection, player);
        this.evidenceBus = evidenceBus;
    }

    @Override
    public void tick() {
        // Keep companion position synced without triggering network keep-alive timeout kick
        this.resetPosition();
    }

    @Override
    public void send(Packet<?> packet) {
        send(packet, null);
    }

    @Override
    public void send(Packet<?> packet, @Nullable PacketSendListener listener) {
        if (evidenceBus != null && packet != null) {
            evidenceBus.onServerPacketToCompanion(packet);
        }
        if (listener != null) {
            listener.onSuccess();
        }
    }

    @Override
    public void disconnect(Component reason) {
        // Controlled cleanly via CompanionLifecycle
    }
}
