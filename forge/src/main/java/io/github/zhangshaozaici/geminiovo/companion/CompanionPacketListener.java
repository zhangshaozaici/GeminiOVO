package io.github.zhangshaozaici.geminiovo.companion;

import net.minecraft.network.Connection;
import net.minecraft.network.PacketSendListener;
import net.minecraft.network.chat.Component;
import net.minecraft.network.protocol.Packet;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.server.network.ServerGamePacketListenerImpl;

import javax.annotation.Nullable;

/**
 * Minimal in-process packet listener attached to CompanionPlayer.
 */
public final class CompanionPacketListener extends ServerGamePacketListenerImpl {
    public CompanionPacketListener(MinecraftServer server, Connection connection, ServerPlayer player) {
        super(server, connection, player);
    }

    @Override
    public void tick() {
        this.resetPosition();
    }

    @Override
    public void send(Packet<?> packet) {
        send(packet, null);
    }

    @Override
    public void send(Packet<?> packet, @Nullable PacketSendListener listener) {
        if (listener != null) {
            listener.onSuccess();
        }
    }

    @Override
    public void disconnect(Component reason) {
    }
}
