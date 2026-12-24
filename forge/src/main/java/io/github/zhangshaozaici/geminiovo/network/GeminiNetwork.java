package io.github.zhangshaozaici.geminiovo.network;

import io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer;
import io.github.zhangshaozaici.geminiovo.companion.CompanionSkinCodec;
import io.github.zhangshaozaici.geminiovo.runtime.GeminiOVO;
import net.minecraft.network.FriendlyByteBuf;
import net.minecraft.resources.ResourceLocation;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerPlayer;
import net.minecraftforge.network.NetworkDirection;
import net.minecraftforge.network.NetworkEvent;
import net.minecraftforge.network.NetworkRegistry;
import net.minecraftforge.network.PacketDistributor;
import net.minecraftforge.network.simple.SimpleChannel;

import javax.annotation.Nullable;
import java.util.Optional;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.Consumer;
import java.util.function.Supplier;

/**
 * Common Forge network channel for S2C companion skin sync.
 * Must stay free of net.minecraft.client.* imports; client hooks attach via registerClientHandlers.
 */
public final class GeminiNetwork {
    private static final String PROTOCOL_VERSION = "1";
    private static final int MAX_MODEL_LENGTH = 16;

    private static final AtomicBoolean REGISTERED = new AtomicBoolean(false);
    private static volatile SimpleChannel channel;
    @Nullable
    private static volatile ClientHandlers clientHandlers;

    @FunctionalInterface
    public interface ClientHandlers {
        void onSkinSync(UUID companionUuid, String skinModel, int revision, byte[] pngBytes);
    }

    private GeminiNetwork() {}

    public static void register() {
        if (!REGISTERED.compareAndSet(false, true)) {
            return;
        }
        SimpleChannel ch = NetworkRegistry.newSimpleChannel(
            new ResourceLocation(GeminiOVO.MOD_ID, "main"),
            () -> PROTOCOL_VERSION,
            s -> true,
            s -> true
        );
        ch.registerMessage(
            0,
            SkinSyncPacket.class,
            SkinSyncPacket::encode,
            SkinSyncPacket::decode,
            SkinSyncPacket::handle,
            Optional.of(NetworkDirection.PLAY_TO_CLIENT)
        );
        channel = ch;
    }

    public static void registerClientHandlers(@Nullable ClientHandlers handlers) {
        clientHandlers = handlers;
    }

    public static void sendSkinSyncTo(
        ServerPlayer target,
        UUID companionUuid,
        String skinModel,
        int revision,
        byte[] pngBytes
    ) {
        sendTo(target, new SkinSyncPacket(companionUuid, skinModel, revision, pngBytes));
    }

    public static void broadcastSkinSync(
        MinecraftServer server,
        UUID companionUuid,
        String skinModel,
        int revision,
        byte[] pngBytes
    ) {
        broadcast(server, new SkinSyncPacket(companionUuid, skinModel, revision, pngBytes));
    }

    private static boolean isModdedClient(SimpleChannel ch, @Nullable ServerPlayer player) {
        return player != null
            && !(player instanceof CompanionPlayer)
            && player.connection != null
            && player.connection.connection != null
            && ch.isRemotePresent(player.connection.connection);
    }

    private static void sendTo(@Nullable ServerPlayer target, Object packet) {
        SimpleChannel ch = channel;
        if (ch == null || !isModdedClient(ch, target)) {
            return;
        }
        ch.send(PacketDistributor.PLAYER.with(() -> target), packet);
    }

    private static void broadcast(@Nullable MinecraftServer server, Object packet) {
        SimpleChannel ch = channel;
        if (ch == null || server == null || server.getPlayerList() == null) {
            return;
        }
        for (ServerPlayer player : server.getPlayerList().getPlayers()) {
            if (isModdedClient(ch, player)) {
                ch.send(PacketDistributor.PLAYER.with(() -> player), packet);
            }
        }
    }

    private static void dispatch(Supplier<NetworkEvent.Context> ctxSupplier, Consumer<ClientHandlers> action) {
        NetworkEvent.Context ctx = ctxSupplier.get();
        ctx.enqueueWork(() -> {
            ClientHandlers handlers = clientHandlers;
            if (handlers != null) {
                action.accept(handlers);
            }
        });
        ctx.setPacketHandled(true);
    }

    private static String cap(String value, int maxLength) {
        if (value.length() <= maxLength) {
            return value;
        }
        int end = maxLength;
        if (end > 0 && Character.isHighSurrogate(value.charAt(end - 1))) {
            end--;
        }
        return value.substring(0, end);
    }

    public record SkinSyncPacket(UUID companionUuid, String skinModel, int revision, byte[] pngBytes) {
        static void encode(SkinSyncPacket packet, FriendlyByteBuf buf) {
            byte[] bytes = packet.pngBytes == null ? new byte[0] : packet.pngBytes;
            if (bytes.length > CompanionSkinCodec.MAX_SKIN_BYTES) {
                throw new IllegalArgumentException(
                    "Skin sync payload exceeds " + CompanionSkinCodec.MAX_SKIN_BYTES + " bytes: " + bytes.length
                );
            }
            buf.writeUUID(packet.companionUuid);
            buf.writeUtf(cap(packet.skinModel == null ? "" : packet.skinModel, MAX_MODEL_LENGTH), MAX_MODEL_LENGTH);
            buf.writeVarInt(packet.revision);
            buf.writeByteArray(bytes);
        }

        static SkinSyncPacket decode(FriendlyByteBuf buf) {
            UUID uuid = buf.readUUID();
            String model = buf.readUtf(MAX_MODEL_LENGTH);
            int revision = buf.readVarInt();
            byte[] bytes = buf.readByteArray(CompanionSkinCodec.MAX_SKIN_BYTES);
            return new SkinSyncPacket(uuid, model, revision, bytes);
        }

        static void handle(SkinSyncPacket packet, Supplier<NetworkEvent.Context> ctxSupplier) {
            dispatch(ctxSupplier, h -> h.onSkinSync(packet.companionUuid, packet.skinModel, packet.revision, packet.pngBytes));
        }
    }
}
