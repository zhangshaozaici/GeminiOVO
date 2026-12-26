package io.github.zhangshaozaici.geminiovo.action;

import io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer;
import io.github.zhangshaozaici.geminiovo.evidence.PacketEvidenceBus;
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto;
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.world.InteractionHand;
import net.minecraft.world.item.ItemStack;

import javax.annotation.Nullable;
import java.lang.ref.WeakReference;

/** Frozen after each settled press. Never retain a live target, ray or menu across ticks. */
public record BlockRepeat(long nextTick, int remainingTicks, String dimension, String state,
                          PacketEvidenceBus.SlotItemSnapshot held, int slot, WeakReference<ItemStack> pressedStack) {
    static final int INTERVAL = 4;

    public BlockRepeat(long nextTick, int remainingTicks, String dimension, String state, PacketEvidenceBus.SlotItemSnapshot held) {
        this(nextTick, remainingTicks, dimension, state, held, held.slot(), new WeakReference<>(null));
    }

    static int handSlot(CompanionPlayer player, InteractionHand hand) {
        return hand == InteractionHand.MAIN_HAND ? player.getInventory().selected : 40;
    }

    static BlockRepeat afterClick(ServerLevel level, CompanionPlayer player, InteractionHand hand,
                                  BlockPosDto pos, long tick, int remaining) {
        ItemStack stack = player.getItemInHand(hand);
        return new BlockRepeat(tick + INTERVAL, remaining - INTERVAL, AccessPolicy.dimensionIdOf(level),
            level.getBlockState(pos.toBlockPos()).toString(),
            PacketEvidenceBus.captureItemStack(-1, stack), handSlot(player, hand), new WeakReference<>(stack));
    }

    boolean sameStack(CompanionPlayer player, InteractionHand hand) {
        return slot == handSlot(player, hand) && pressedStack.refersTo(player.getItemInHand(hand));
    }

    boolean matchesTarget(ServerLevel level, BlockPosDto pos) {
        return dimension.equals(AccessPolicy.dimensionIdOf(level))
            && state.equals(level.getBlockState(pos.toBlockPos()).toString());
    }

    enum HandAction { READY, CLEAR_MAIN_HAND, STOP }

    /** A pickup can be put away only when the plan explicitly asked to keep the hand empty. */
    static HandAction checkHand(@Nullable BlockRepeat previous, PacketEvidenceBus.SlotItemSnapshot current,
                                boolean emptyHand, @Nullable String itemId) {
        if (emptyHand) {
            if (itemId != null) return HandAction.STOP;
            return current.count() == 0 ? HandAction.READY : HandAction.CLEAR_MAIN_HAND;
        }
        if (itemId != null && (current.count() == 0 || !PacketEvidenceBus.normalizeItemId(itemId).equals(current.itemId()))) {
            return HandAction.STOP;
        }
        return previous == null || previous.held.equals(current) ? HandAction.READY : HandAction.STOP;
    }
}
