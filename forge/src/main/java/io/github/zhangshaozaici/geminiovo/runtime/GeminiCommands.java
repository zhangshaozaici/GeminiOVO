package io.github.zhangshaozaici.geminiovo.runtime;

import com.mojang.brigadier.CommandDispatcher;
import com.mojang.brigadier.arguments.FloatArgumentType;
import com.mojang.brigadier.arguments.StringArgumentType;
import io.github.zhangshaozaici.geminiovo.companion.CompanionSkinCodec;
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto;
import io.github.zhangshaozaici.geminiovo.network.GeminiNetwork;
import io.github.zhangshaozaici.geminiovo.tts.TtsConfig;
import net.minecraft.commands.CommandSourceStack;
import net.minecraft.commands.Commands;
import net.minecraft.commands.arguments.coordinates.BlockPosArgument;
import net.minecraft.core.BlockPos;
import net.minecraft.network.chat.Component;
import net.minecraft.server.level.ServerPlayer;

import javax.annotation.Nullable;
import java.io.IOException;
import java.nio.file.Path;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.UnaryOperator;

/**
 * In-game commands for real singleplayer / LAN human players:
 * - /geminiovo pair             : display clickable pairing links & config JSON
 * - /geminiovo pair reset       : rotate persistent MCP token (bound owner only)
 * - /geminiovo bind             : bind current player as local owner in <home>/binding.json
 * - /geminiovo status           : display MCP endpoint, binding, and companion status
 * - /geminiovo stop             : bound owner immediate stop
 * - /geminiovo resume           : bound owner explicit resume
 * - /geminiovo private <x y z>  : mark chest (and double-chest partner) private
 * - /geminiovo unprivate <x y z>: remove private mark from chest
 * - /geminiovo skin ...         : inspect, reload, reset, or set companion skin PNG
 * - /geminiovo tts ...          : inspect, configure, test, stop, or restart client TTS
 */
public final class GeminiCommands {
    public interface SkinHandler {
        CompanionSkinCodec.SkinPayload current();
        CompanionSkinCodec.SkinPayload reload();
        CompanionSkinCodec.SkinPayload set(Path sourcePng, @Nullable String modelOverride) throws IOException;
        CompanionSkinCodec.SkinPayload reset() throws IOException;
    }

    private static final AtomicInteger FALLBACK_SKIN_REVISION = new AtomicInteger(1);
    @Nullable
    private static volatile SkinHandler skinHandler;

    private GeminiCommands() {}

    public static void setSkinHandler(@Nullable SkinHandler handler) {
        skinHandler = handler;
    }

    public static void register(CommandDispatcher<CommandSourceStack> dispatcher) {
        dispatcher.register(Commands.literal("geminiovo")
            .then(Commands.literal("pair")
                .executes(ctx -> {
                    ServerPlayer player = ctx.getSource().getPlayerOrException();
                    ServerRuntime rt = GeminiOVO.getRuntime();
                    if (rt == null) {
                        ctx.getSource().sendFailure(Component.literal("[GeminiOVO] Runtime not active"));
                        return 0;
                    }
                    if (!rt.getOwnerRegistry().canViewPairing(player.getServer(), player)) {
                        ctx.getSource().sendFailure(Component.literal("[GeminiOVO] Only the bound owner or singleplayer host can view pairing info"));
                        return 0;
                    }
                    rt.sendPairingMessage(player, false);
                    return 1;
                })
                .then(Commands.literal("reset")
                    .executes(ctx -> {
                        ServerPlayer player = ctx.getSource().getPlayerOrException();
                        ServerRuntime rt = GeminiOVO.getRuntime();
                        if (rt == null || !rt.getOwnerRegistry().isBoundOwner(player.getUUID())) {
                            ctx.getSource().sendFailure(Component.literal("[GeminiOVO] Only the bound owner can reset the MCP token"));
                            return 0;
                        }
                        try {
                            rt.rotateMcpToken();
                            rt.sendPairingMessage(player, false);
                            return 1;
                        } catch (Exception e) {
                            ctx.getSource().sendFailure(Component.literal("[GeminiOVO] Token reset failed: " + e.getMessage()));
                            return 0;
                        }
                    })))
            .then(Commands.literal("bind")
                .executes(ctx -> {
                    ServerPlayer player = ctx.getSource().getPlayerOrException();
                    ServerRuntime rt = GeminiOVO.getRuntime();
                    if (rt == null) {
                        ctx.getSource().sendFailure(Component.literal("[GeminiOVO] Runtime not active"));
                        return 0;
                    }
                    var res = rt.getOwnerRegistry().bindByHost(
                        player.getServer(),
                        player,
                        player.getUUID(),
                        player.getGameProfile().getName()
                    );
                    if (!res.ok()) {
                        ctx.getSource().sendFailure(Component.literal("[GeminiOVO] " + res.message()));
                        return 0;
                    }
                    rt.onCommandStateChanged(true);
                    ctx.getSource().sendSuccess(
                        () -> Component.literal("[GeminiOVO] Bound local owner: " + res.owner().ownerName()
                            + " | MCP: " + rt.getEndpointUrl()),
                        false
                    );
                    return 1;
                }))
            .then(Commands.literal("status")
                .executes(ctx -> {
                    ServerRuntime rt = GeminiOVO.getRuntime();
                    if (rt == null) {
                        ctx.getSource().sendFailure(Component.literal("[GeminiOVO] Runtime not active"));
                        return 0;
                    }
                    String owner = rt.getOwnerRegistry().isBound()
                        ? rt.getOwnerRegistry().getOwnerName() : "(unbound)";
                    String msg = "[GeminiOVO] Owner=" + owner
                        + " | CompanionPresent=" + rt.getCompanionLifecycle().isPresent()
                        + " | Stopped=" + rt.getActionControl().isStopped()
                        + " | MCP=" + rt.getEndpointUrl();
                    ctx.getSource().sendSuccess(() -> Component.literal(msg), false);
                    return 1;
                }))
            .then(Commands.literal("stop")
                .executes(ctx -> {
                    ServerPlayer player = ctx.getSource().getPlayerOrException();
                    ServerRuntime rt = GeminiOVO.getRuntime();
                    if (rt == null) {
                        ctx.getSource().sendFailure(Component.literal("[GeminiOVO] Runtime not active"));
                        return 0;
                    }
                    var stopRes = rt.getActionControl().triggerStopByOwner(
                        player.getUUID(),
                        "owner_command_stop",
                        rt.getServerTickCount(),
                        rt.getCompanionLifecycle().getCompanion()
                    );
                    if (stopRes == null) {
                        ctx.getSource().sendFailure(Component.literal("[GeminiOVO] Only the bound owner can stop the companion"));
                        return 0;
                    }
                    rt.onCommandStateChanged(true);
                    GeminiNetwork.broadcastTtsControl(player.getServer(), "stop", null, null);
                    ctx.getSource().sendSuccess(() -> Component.literal("[GeminiOVO] Companion stopped and locked"), false);
                    return 1;
                }))
            .then(Commands.literal("resume")
                .executes(ctx -> {
                    ServerPlayer player = ctx.getSource().getPlayerOrException();
                    ServerRuntime rt = GeminiOVO.getRuntime();
                    if (rt == null) {
                        ctx.getSource().sendFailure(Component.literal("[GeminiOVO] Runtime not active"));
                        return 0;
                    }
                    var resumeRes = rt.getActionControl().unlockByBoundOwnerInGame(
                        player.getUUID(),
                        "owner_command",
                        rt.getServerTickCount()
                    );
                    if (!resumeRes.ok()) {
                        ctx.getSource().sendFailure(Component.literal("[GeminiOVO] " + resumeRes.message()));
                        return 0;
                    }
                    rt.onCommandStateChanged(true);
                    ctx.getSource().sendSuccess(() -> Component.literal("[GeminiOVO] Stop lock cleared"), false);
                    return 1;
                }))
            .then(Commands.literal("private")
                .then(Commands.argument("pos", BlockPosArgument.blockPos())
                    .executes(ctx -> {
                        ServerPlayer player = ctx.getSource().getPlayerOrException();
                        ServerRuntime rt = GeminiOVO.getRuntime();
                        if (rt == null || !rt.getOwnerRegistry().isBoundOwner(player.getUUID())) {
                            ctx.getSource().sendFailure(Component.literal("[GeminiOVO] Only the bound owner can manage private chests"));
                            return 0;
                        }
                        BlockPos bp = BlockPosArgument.getLoadedBlockPos(ctx, "pos");
                        rt.getAccessPolicy().setPrivateChest(
                            ctx.getSource().getLevel().dimension().location().toString(),
                            BlockPosDto.from(bp)
                        );
                        rt.getCompanionStore().syncProtectionsFrom(rt.getAccessPolicy());
                        ctx.getSource().sendSuccess(
                            () -> Component.literal("[GeminiOVO] Marked private chest at " + bp.toShortString()), false);
                        return 1;
                    })))
            .then(Commands.literal("unprivate")
                .then(Commands.argument("pos", BlockPosArgument.blockPos())
                    .executes(ctx -> {
                        ServerPlayer player = ctx.getSource().getPlayerOrException();
                        ServerRuntime rt = GeminiOVO.getRuntime();
                        if (rt == null || !rt.getOwnerRegistry().isBoundOwner(player.getUUID())) {
                            ctx.getSource().sendFailure(Component.literal("[GeminiOVO] Only the bound owner can manage private chests"));
                            return 0;
                        }
                        BlockPos bp = BlockPosArgument.getLoadedBlockPos(ctx, "pos");
                        rt.getAccessPolicy().removePrivateChest(ctx.getSource().getLevel(), BlockPosDto.from(bp));
                        rt.getCompanionStore().syncProtectionsFrom(rt.getAccessPolicy());
                        ctx.getSource().sendSuccess(
                            () -> Component.literal("[GeminiOVO] Unmarked private chest at " + bp.toShortString()), false);
                        return 1;
                    })))
            .then(Commands.literal("skin")
                .then(Commands.literal("status")
                    .executes(ctx -> {
                        ServerRuntime rt = GeminiOVO.getRuntime();
                        if (rt == null) {
                            ctx.getSource().sendFailure(Component.literal("[GeminiOVO] Runtime not active"));
                            return 0;
                        }
                        String msg = "[GeminiOVO] Skin: " + formatSkin(currentSkin(rt));
                        ctx.getSource().sendSuccess(() -> Component.literal(msg), false);
                        return 1;
                    }))
                .then(Commands.literal("reload")
                    .executes(ctx -> {
                        ServerPlayer player = ctx.getSource().getPlayerOrException();
                        ServerRuntime rt = requireManager(ctx.getSource(), player, "manage companion skin");
                        if (rt == null) return 0;
                        String msg = "[GeminiOVO] Skin reloaded: " + formatSkin(reloadSkin(rt, player));
                        ctx.getSource().sendSuccess(() -> Component.literal(msg), false);
                        return 1;
                    }))
                .then(Commands.literal("reset")
                    .executes(ctx -> {
                        ServerPlayer player = ctx.getSource().getPlayerOrException();
                        ServerRuntime rt = requireManager(ctx.getSource(), player, "manage companion skin");
                        if (rt == null) return 0;
                        try {
                            String msg = "[GeminiOVO] Skin reset: " + formatSkin(resetSkin(rt, player));
                            ctx.getSource().sendSuccess(() -> Component.literal(msg), false);
                            return 1;
                        } catch (IOException e) {
                            ctx.getSource().sendFailure(Component.literal("[GeminiOVO] Skin reset failed: " + e.getMessage()));
                            return 0;
                        }
                    }))
                .then(Commands.literal("set")
                    .then(Commands.argument("path", StringArgumentType.string())
                        .executes(ctx -> {
                            ServerPlayer player = ctx.getSource().getPlayerOrException();
                            return executeSetSkin(ctx.getSource(), player, StringArgumentType.getString(ctx, "path"), null);
                        })
                        .then(Commands.argument("model", StringArgumentType.word())
                            .executes(ctx -> {
                                ServerPlayer player = ctx.getSource().getPlayerOrException();
                                return executeSetSkin(
                                    ctx.getSource(),
                                    player,
                                    StringArgumentType.getString(ctx, "path"),
                                    StringArgumentType.getString(ctx, "model")
                                );
                            })))))
            .then(Commands.literal("tts")
                .then(Commands.literal("status")
                    .executes(ctx -> {
                        ServerPlayer player = ctx.getSource().getPlayerOrException();
                        ServerRuntime rt = GeminiOVO.getRuntime();
                        if (rt == null) {
                            ctx.getSource().sendFailure(Component.literal("[GeminiOVO] Runtime not active"));
                            return 0;
                        }
                        GeminiNetwork.sendTtsControlTo(player, "status", null, null);
                        TtsConfig cfg = TtsConfig.loadOrCreate(rt.getHomePaths().ttsConfigFile());
                        String msg = "[GeminiOVO] TTS config: " + formatTts(cfg);
                        ctx.getSource().sendSuccess(() -> Component.literal(msg), false);
                        return 1;
                    }))
                .then(Commands.literal("on")
                    .executes(ctx -> {
                        ServerPlayer player = ctx.getSource().getPlayerOrException();
                        return updateTtsConfig(ctx.getSource(), player, cfg -> cfg.withEnabled(true), "TTS enabled");
                    }))
                .then(Commands.literal("off")
                    .executes(ctx -> {
                        ServerPlayer player = ctx.getSource().getPlayerOrException();
                        return updateTtsConfig(ctx.getSource(), player, cfg -> cfg.withEnabled(false), "TTS disabled");
                    }))
                .then(Commands.literal("voice")
                    .then(Commands.argument("id", StringArgumentType.word())
                        .executes(ctx -> {
                            ServerPlayer player = ctx.getSource().getPlayerOrException();
                            String id = StringArgumentType.getString(ctx, "id");
                            return updateTtsConfig(ctx.getSource(), player, cfg -> cfg.withVoiceProfile(id), "TTS voice=" + id);
                        })))
                .then(Commands.literal("volume")
                    .then(Commands.argument("val", FloatArgumentType.floatArg(0.0f, 1.5f))
                        .executes(ctx -> {
                            ServerPlayer player = ctx.getSource().getPlayerOrException();
                            float val = FloatArgumentType.getFloat(ctx, "val");
                            return updateTtsConfig(ctx.getSource(), player, cfg -> cfg.withVolume(val), "TTS volume=" + val);
                        })))
                .then(Commands.literal("test")
                    .then(Commands.argument("text", StringArgumentType.greedyString())
                        .executes(ctx -> {
                            ServerPlayer player = ctx.getSource().getPlayerOrException();
                            ServerRuntime rt = GeminiOVO.getRuntime();
                            if (rt == null) {
                                ctx.getSource().sendFailure(Component.literal("[GeminiOVO] Runtime not active"));
                                return 0;
                            }
                            String text = StringArgumentType.getString(ctx, "text");
                            GeminiNetwork.sendSpeakTo(player, text, null, null, rt.getServerTickCount());
                            ctx.getSource().sendSuccess(() -> Component.literal("[GeminiOVO] Sent TTS test"), false);
                            return 1;
                        })))
                .then(Commands.literal("stop")
                    .executes(ctx -> {
                        ServerPlayer player = ctx.getSource().getPlayerOrException();
                        ServerRuntime rt = requireManager(ctx.getSource(), player, "control TTS");
                        if (rt == null) return 0;
                        GeminiNetwork.broadcastTtsControl(player.getServer(), "stop", null, null);
                        ctx.getSource().sendSuccess(() -> Component.literal("[GeminiOVO] TTS stop sent"), false);
                        return 1;
                    }))
                .then(Commands.literal("restart")
                    .executes(ctx -> {
                        ServerPlayer player = ctx.getSource().getPlayerOrException();
                        ServerRuntime rt = requireManager(ctx.getSource(), player, "control TTS");
                        if (rt == null) return 0;
                        GeminiNetwork.sendTtsControlTo(player, "restart", null, null);
                        ctx.getSource().sendSuccess(() -> Component.literal("[GeminiOVO] TTS restart requested"), false);
                        return 1;
                    })))
        );
    }

    private static CompanionSkinCodec.SkinPayload currentSkin(ServerRuntime rt) {
        SkinHandler handler = skinHandler;
        return handler != null ? handler.current() : CompanionSkinCodec.loadConfiguredSkin(rt.getHomePaths());
    }

    private static CompanionSkinCodec.SkinPayload reloadSkin(ServerRuntime rt, ServerPlayer player) {
        SkinHandler handler = skinHandler;
        if (handler != null) {
            return handler.reload();
        }
        CompanionSkinCodec.SkinPayload skin = CompanionSkinCodec.loadConfiguredSkin(rt.getHomePaths());
        broadcastFallbackSkin(rt, player, skin);
        return skin;
    }

    private static CompanionSkinCodec.SkinPayload resetSkin(ServerRuntime rt, ServerPlayer player) throws IOException {
        SkinHandler handler = skinHandler;
        if (handler != null) {
            return handler.reset();
        }
        CompanionSkinCodec.SkinPayload skin = CompanionSkinCodec.resetSkinFile(rt.getHomePaths());
        broadcastFallbackSkin(rt, player, skin);
        return skin;
    }

    private static void broadcastFallbackSkin(ServerRuntime rt, ServerPlayer player, CompanionSkinCodec.SkinPayload skin) {
        GeminiNetwork.broadcastSkinSync(
            player.getServer(),
            rt.getCompanionLifecycle().getCompanionUuid(),
            skin.modelName(),
            FALLBACK_SKIN_REVISION.incrementAndGet(),
            skin.custom() ? skin.pngBytes() : new byte[0]
        );
    }

    @Nullable
    private static ServerRuntime requireManager(CommandSourceStack source, ServerPlayer player, String action) {
        ServerRuntime rt = GeminiOVO.getRuntime();
        if (rt == null) {
            source.sendFailure(Component.literal("[GeminiOVO] Runtime not active"));
            return null;
        }
        if (!rt.getOwnerRegistry().canViewPairing(player.getServer(), player)) {
            source.sendFailure(Component.literal("[GeminiOVO] Only the bound owner or singleplayer host can " + action));
            return null;
        }
        return rt;
    }

    private static int executeSetSkin(CommandSourceStack source, ServerPlayer player, String rawPath, @Nullable String model) {
        ServerRuntime rt = requireManager(source, player, "manage companion skin");
        if (rt == null) return 0;
        try {
            SkinHandler handler = skinHandler;
            CompanionSkinCodec.SkinPayload skin;
            if (handler != null) {
                skin = handler.set(Path.of(rawPath), model);
            } else {
                skin = CompanionSkinCodec.installSkinFile(rt.getHomePaths(), Path.of(rawPath), model);
                broadcastFallbackSkin(rt, player, skin);
            }
            String msg = "[GeminiOVO] Skin updated: " + formatSkin(skin);
            source.sendSuccess(() -> Component.literal(msg), false);
            return 1;
        } catch (IllegalArgumentException | IOException e) {
            source.sendFailure(Component.literal("[GeminiOVO] Skin update failed: " + e.getMessage()));
            return 0;
        }
    }

    private static int updateTtsConfig(
        CommandSourceStack source,
        ServerPlayer player,
        UnaryOperator<TtsConfig> updater,
        String summary
    ) {
        ServerRuntime rt = requireManager(source, player, "configure TTS");
        if (rt == null) return 0;
        try {
            Path cfgFile = rt.getHomePaths().ttsConfigFile();
            TtsConfig updated = updater.apply(TtsConfig.loadOrCreate(cfgFile));
            TtsConfig.save(cfgFile, updated);
            GeminiNetwork.broadcastTtsControl(player.getServer(), "reload", null, null);
            source.sendSuccess(() -> Component.literal("[GeminiOVO] " + summary + " | " + formatTts(updated)), false);
            return 1;
        } catch (IOException e) {
            source.sendFailure(Component.literal("[GeminiOVO] TTS config save failed: " + e.getMessage()));
            return 0;
        }
    }

    private static String formatSkin(CompanionSkinCodec.SkinPayload skin) {
        return "source=" + (skin.custom() ? "custom" : "built-in")
            + " | model=" + skin.modelName()
            + " | label=" + skin.sourceLabel();
    }

    private static String formatTts(TtsConfig cfg) {
        return "enabled=" + cfg.enabled()
            + " | voice=" + cfg.voiceProfile()
            + " | volume=" + cfg.volume()
            + " | autoStart=" + cfg.autoStart()
            + " | baseUrl=" + cfg.baseUrl();
    }
}
