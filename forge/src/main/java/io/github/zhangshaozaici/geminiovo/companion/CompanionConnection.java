package io.github.zhangshaozaici.geminiovo.companion;

import io.github.zhangshaozaici.geminiovo.evidence.PacketEvidenceBus;
import io.netty.channel.Channel;
import io.netty.channel.embedded.EmbeddedChannel;
import net.minecraft.network.Connection;
import net.minecraft.network.ConnectionProtocol;
import net.minecraft.network.PacketSendListener;
import net.minecraft.network.protocol.Packet;
import net.minecraft.network.protocol.PacketFlow;
import net.minecraft.network.protocol.handshake.ClientIntentionPacket;
import net.minecraftforge.network.NetworkHooks;

import javax.annotation.Nullable;
import java.net.InetSocketAddress;
import java.net.SocketAddress;

/**
 * In-process network connection for the persistent survival companion.
 * Registers itself in an EmbeddedChannel pipeline and initializes Forge's FML_NETVERSION
 * channel attribute via NetworkHooks so PlayerList.placeNewPlayer works natively without TCP sockets,
 * while intercepting genuine server->client outbound sync packets as inbound evidence.
 */
public final class CompanionConnection extends Connection {
    private static final SocketAddress LOOPBACK_ADDR = InetSocketAddress.createUnresolved("127.0.0.1", 0);

    private final PacketEvidenceBus evidenceBus;
    private final EmbeddedChannel embeddedChannel;

    public CompanionConnection(PacketEvidenceBus evidenceBus) {
        super(PacketFlow.SERVERBOUND);
        this.evidenceBus = evidenceBus;
        this.embeddedChannel = new EmbeddedChannel();
        this.embeddedChannel.pipeline().addLast("packet_handler", this);
        NetworkHooks.registerServerLoginChannel(this, new ClientIntentionPacket("127.0.0.1", 0, ConnectionProtocol.LOGIN));
        this.embeddedChannel.attr(Connection.ATTRIBUTE_PROTOCOL).set(ConnectionProtocol.PLAY);
    }

    @Override
    public Channel channel() {
        return embeddedChannel;
    }

    @Override
    public SocketAddress getRemoteAddress() {
        return LOOPBACK_ADDR;
    }

    @Override
    public void send(Packet<?> packet) {
        send(packet, null);
    }

    @Override
    public void send(Packet<?> packet, @Nullable PacketSendListener sendListener) {
        if (evidenceBus != null && packet != null) {
            evidenceBus.onServerPacketToCompanion(packet);
        }
        if (sendListener != null) {
            sendListener.onSuccess();
        }
    }

    @Override
    public boolean isConnected() {
        return embeddedChannel.isOpen();
    }

    @Override
    public boolean isMemoryConnection() {
        return true;
    }

    @Override
    public void tick() {
        // No real network socket flush needed
    }

    @Override
    public void handleDisconnection() {
        // Managed by CompanionLifecycle
    }

    public void closeEmbedded() {
        if (embeddedChannel.isOpen()) {
            embeddedChannel.close();
        }
    }
}
