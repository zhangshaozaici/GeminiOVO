package io.github.zhangshaozaici.geminiovo.companion;

import net.minecraft.network.Connection;
import net.minecraft.network.PacketSendListener;
import net.minecraft.network.chat.Component;
import net.minecraft.network.protocol.Packet;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.server.network.ServerGamePacketListenerImpl;
import net.minecraft.world.entity.RelativeMovement;

import javax.annotation.Nullable;
import java.util.Set;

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
    public void teleport(double x, double y, double z, float yaw, float pitch, Set<RelativeMovement> relative) {
        // Vanilla receives absolute server coordinates. The relative flags only encode
        // the outbound packet. This player has no peer to clear a pending teleport.
        player.absMoveTo(x, y, z, yaw, pitch);
        resetPosition();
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
