package test.questfixture;

import io.netty.channel.Channel;
import io.netty.channel.embedded.EmbeddedChannel;
import io.netty.util.AttributeKey;
import net.minecraft.network.Connection;
import net.minecraft.network.ConnectionProtocol;
import net.minecraft.network.PacketSendListener;
import net.minecraft.network.chat.Component;
import net.minecraft.network.protocol.Packet;
import net.minecraft.network.protocol.PacketFlow;

import java.net.InetSocketAddress;
import java.net.SocketAddress;

// The second synthetic player participates in normal server-side team and inventory events.
final class Local extends Connection {
    final EmbeddedChannel channel = new EmbeddedChannel();

    Local() {
        super(PacketFlow.SERVERBOUND);
        channel.pipeline().addLast("packet_handler", this);
        channel.attr(AttributeKey.valueOf("fml:netversion")).set("FML3");
        channel.attr(Connection.f_129461_).set(ConnectionProtocol.PLAY);
    }

    public Channel channel() { return channel; }
    public SocketAddress m_129523_() { return InetSocketAddress.createUnresolved("127.0.0.1", 0); }
    public void m_129512_(Packet<?> packet) {}
    public void m_243124_(Packet<?> packet, PacketSendListener listener) {
        if (listener != null) listener.m_243096_();
    }
    public boolean m_129536_() { return channel.isOpen(); }
    public boolean m_129531_() { return true; }
    public void m_129483_() {}
    public void m_129541_() {}
    public void m_129540_() {}
    public void m_129507_(Component reason) { channel.close(); }
}
