package io.github.zhangshaozaici.geminiovo.action;

import io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer;
import io.github.zhangshaozaici.geminiovo.evidence.PacketEvidenceBus;
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto;
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.world.InteractionHand;

/** Frozen after each settled press. Never retain a live target, ray or menu across ticks. */
public record BlockRepeat(long nextTick, int remainingTicks, String dimension, String state,
                          PacketEvidenceBus.SlotItemSnapshot held) {
    static final int INTERVAL = 4;

    static BlockRepeat afterClick(ServerLevel level, CompanionPlayer player, InteractionHand hand,
                                  BlockPosDto pos, long tick, int remaining) {
        return new BlockRepeat(tick + INTERVAL, remaining - INTERVAL, AccessPolicy.dimensionIdOf(level),
            level.getBlockState(pos.toBlockPos()).toString(),
            PacketEvidenceBus.captureItemStack(-1, player.getItemInHand(hand)));
    }

    boolean matches(ServerLevel level, CompanionPlayer player, InteractionHand hand, BlockPosDto pos) {
        return dimension.equals(AccessPolicy.dimensionIdOf(level))
            && held.equals(PacketEvidenceBus.captureItemStack(-1, player.getItemInHand(hand)))
            && state.equals(level.getBlockState(pos.toBlockPos()).toString());
    }
}
