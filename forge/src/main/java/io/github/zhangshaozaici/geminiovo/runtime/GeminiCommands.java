package io.github.zhangshaozaici.geminiovo.runtime;

import com.mojang.brigadier.CommandDispatcher;
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto;
import net.minecraft.commands.CommandSourceStack;
import net.minecraft.commands.Commands;
import net.minecraft.commands.arguments.coordinates.BlockPosArgument;
import net.minecraft.core.BlockPos;
import net.minecraft.network.chat.Component;
import net.minecraft.server.level.ServerPlayer;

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
 */
public final class GeminiCommands {
    private GeminiCommands() {}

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
        );
    }
}
