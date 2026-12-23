package io.github.zhangshaozaici.geminiovo.companion;

import io.netty.channel.Channel;
import io.netty.util.AttributeKey;
import io.netty.channel.embedded.EmbeddedChannel;
import net.minecraft.network.Connection;
import net.minecraft.network.ConnectionProtocol;
import net.minecraft.network.PacketSendListener;
import net.minecraft.network.protocol.Packet;
import net.minecraft.network.protocol.PacketFlow;
import net.minecraftforge.network.NetworkConstants;

import javax.annotation.Nullable;
import java.net.InetSocketAddress;
import java.net.SocketAddress;

/**
 * Minimal in-process EmbeddedChannel connection for CompanionPlayer.
 */
public final class CompanionConnection extends Connection {
    private static final SocketAddress LOOPBACK_ADDR = InetSocketAddress.createUnresolved("127.0.0.1", 0);

    /** Exclusive handoff of a local, unbound transport. No world, player or listener on the worker. */
    public static final class Pending implements AutoCloseable {
        private CompanionConnection connection = new CompanionConnection();

        synchronized CompanionConnection take() {
            if (connection == null) throw new IllegalStateException("Expired join request");
            var owned = connection;
            connection = null;
            return owned;
        }

        @Override public synchronized void close() {
            if (connection != null) {
                connection.closeEmbedded();
                connection = null;
            }
        }
    }

    private final EmbeddedChannel embeddedChannel;

    public CompanionConnection() {
        super(PacketFlow.SERVERBOUND);
        this.embeddedChannel = new EmbeddedChannel();
        this.embeddedChannel.pipeline().addLast("packet_handler", this);
        // Forge 47 checks this attribute when registering a player. This play-only local sink has
        // no remote login peer to receive the per-mod payloads gathered by HandshakeHandler.
        this.embeddedChannel.attr(AttributeKey.<String>valueOf("fml:netversion")).set(NetworkConstants.NETVERSION);
        this.embeddedChannel.attr(Connection.ATTRIBUTE_PROTOCOL).set(ConnectionProtocol.PLAY);
    }

    @Override public Channel channel() { return embeddedChannel; }
    @Override public SocketAddress getRemoteAddress() { return LOOPBACK_ADDR; }
    @Override public void send(Packet<?> packet) { send(packet, null); }

    @Override
    public void send(Packet<?> packet, @Nullable PacketSendListener sendListener) {
        if (sendListener != null) {
            sendListener.onSuccess();
        }
    }

    @Override public boolean isConnected() { return embeddedChannel.isOpen(); }
    @Override public boolean isMemoryConnection() { return true; }
    @Override public void tick() { }
    @Override public void handleDisconnection() { }

    public void closeEmbedded() {
        if (embeddedChannel.isOpen()) {
            embeddedChannel.close();
        }
    }
}
