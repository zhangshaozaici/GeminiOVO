package io.github.zhangshaozaici.geminiovo.interaction;

import io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer;
import io.github.zhangshaozaici.geminiovo.evidence.PacketEvidenceBus;
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto;
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.EffectsState;
import io.github.zhangshaozaici.geminiovo.navigation.TerrainSnapshot;
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy;
import net.minecraft.core.BlockPos;
import net.minecraft.core.Direction;
import net.minecraft.nbt.CompoundTag;
import net.minecraft.network.protocol.game.ServerboundPlayerActionPacket;
import net.minecraft.network.protocol.game.ServerboundSetCarriedItemPacket;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.tags.FluidTags;
import net.minecraft.util.Mth;
import net.minecraft.world.InteractionHand;
import net.minecraft.world.InteractionResult;
import net.minecraft.world.inventory.AbstractContainerMenu;
import net.minecraft.world.item.BlockItem;
import net.minecraft.world.item.BoatItem;
import net.minecraft.world.item.BottleItem;
import net.minecraft.world.item.BucketItem;
import net.minecraft.world.item.FireChargeItem;
import net.minecraft.world.item.FlintAndSteelItem;
import net.minecraft.world.item.Item;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.item.PlaceOnWaterBlockItem;
import net.minecraft.world.level.ClipContext;
import net.minecraft.world.level.block.AbstractCauldronBlock;
import net.minecraft.world.level.block.LiquidBlockContainer;
import net.minecraft.world.level.block.entity.BlockEntity;
import net.minecraft.world.level.block.state.BlockState;
import net.minecraft.world.level.material.FluidState;
import net.minecraft.world.level.material.Fluids;
import net.minecraft.world.phys.BlockHitResult;
import net.minecraft.world.phys.Vec3;
import net.minecraftforge.common.capabilities.ForgeCapabilities;
import net.minecraftforge.fluids.FluidStack;
import net.minecraftforge.fluids.capability.IFluidHandler;
import net.minecraftforge.registries.ForgeRegistries;

import javax.annotation.Nullable;
import java.util.ArrayList;
import java.util.List;
import java.util.Objects;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.BooleanSupplier;
import java.util.function.Predicate;

/**
 * Performs genuine Minecraft world and hand interactions strictly through
 * vanilla ServerPlayerGameMode and ServerGamePacketListenerImpl, verifying
 * effects synchronously via BEFORE vs AFTER ServerLevel state snapshots.
 * Never mutates blocks directly or fabricates inbound sync packets.
 */
public final class WorldInteractions {

    public static final double MAX_INTERACT_REACH = TargetReachPolicy.DEFAULT_BLOCK_REACH;
    public static final int BREAK_SWING_INTERVAL_TICKS = 4;
    private static final AtomicInteger ACTION_SEQ = new AtomicInteger(1);

    private record PlacePlan(PrecheckResult precheck, @Nullable TargetReachPolicy.HitCandidate candidate) {}
    private record UseBlockPlan(PrecheckResult precheck, @Nullable TargetReachPolicy.HitCandidate candidate) {}

    public enum Status {
        OK,
        IN_PROGRESS,
        COMPLETED_ACTION,
        UNKNOWN_EFFECT,
        PROTECTION_DENIED,
        BUDGET_EXHAUSTED,
        ABORTED,
        FAILED
    }

    public enum EffectOutcome {
        CONFIRMED_CHANGE,
        ACCEPTED_ONLY,
        DELAYED_IN_PROGRESS,
        NO_CHANGE,
        UNKNOWN_EFFECT,
        NOT_ISSUED
    }

    public record EffectClassification(
        EffectOutcome outcome,
        EffectsState effectsState,
        int confirmedCount,
        boolean worldWriteIssued,
        boolean retrySafe,
        boolean shouldKeepBudgetOccupied
    ) {}

    public static EffectClassification classifyActionEffect(@Nullable Status status) {
        if (status == null) {
            return new EffectClassification(EffectOutcome.NOT_ISSUED, EffectsState.NONE, 0, false, false, false);
        }
        return switch (status) {
            case COMPLETED_ACTION ->
                new EffectClassification(EffectOutcome.CONFIRMED_CHANGE, EffectsState.CONFIRMED, 1, true, false, true);
            case OK ->
                new EffectClassification(EffectOutcome.ACCEPTED_ONLY, EffectsState.NONE, 0, true, false, false);
            case IN_PROGRESS ->
                new EffectClassification(EffectOutcome.DELAYED_IN_PROGRESS, EffectsState.NONE, 0, true, false, true);
            case UNKNOWN_EFFECT ->
                new EffectClassification(EffectOutcome.UNKNOWN_EFFECT, EffectsState.UNKNOWN, 0, true, false, true);
            case FAILED ->
                new EffectClassification(EffectOutcome.NO_CHANGE, EffectsState.NONE, 0, false, false, false);
            case PROTECTION_DENIED, BUDGET_EXHAUSTED, ABORTED ->
                new EffectClassification(EffectOutcome.NOT_ISSUED, EffectsState.NONE, 0, false, false, false);
        };
    }

    public static EffectClassification classifyActionEffect(@Nullable ActionResult result) {
        return classifyActionEffect(result != null ? result.status() : null);
    }

    public static EffectClassification classifyActionEffect(@Nullable BreakTickResult result) {
        if (result == null) {
            return classifyActionEffect((Status) null);
        }
        if (result.status() == Status.IN_PROGRESS && result.session() == null) {
            return new EffectClassification(EffectOutcome.NOT_ISSUED, EffectsState.NONE, 0, false, true, false);
        }
        return classifyActionEffect(result.status());
    }

    public static EffectClassification classifyDelayedEffect(
        boolean observedChange,
        boolean timedOut,
        boolean chunkLoaded
    ) {
        if (!chunkLoaded) {
            return new EffectClassification(EffectOutcome.UNKNOWN_EFFECT, EffectsState.UNKNOWN, 0, true, false, true);
        }
        if (observedChange) {
            return new EffectClassification(EffectOutcome.CONFIRMED_CHANGE, EffectsState.CONFIRMED, 1, true, false, true);
        }
        if (timedOut) {
            return new EffectClassification(EffectOutcome.NO_CHANGE, EffectsState.NONE, 0, true, false, false);
        }
        return new EffectClassification(EffectOutcome.DELAYED_IN_PROGRESS, EffectsState.NONE, 0, true, false, true);
    }

    public static final class BreakSession {
        public final BlockPosDto targetPos;
        public final Direction face;
        public final String initialBlockId;
        public final int sequence;
        public final String initialToolId;
        public final int initialHotbarSlot;
        public float progress;
        public boolean started;
        public int ticksElapsed;

        public BreakSession(BlockPosDto targetPos, Direction face, String initialBlockId, int sequence) {
            this(targetPos, face, initialBlockId, sequence, "", -1);
        }

        public BreakSession(
            BlockPosDto targetPos,
            Direction face,
            String initialBlockId,
            int sequence,
            String initialToolId,
            int initialHotbarSlot
        ) {
            this.targetPos = targetPos;
            this.face = face;
            this.initialBlockId = initialBlockId;
            this.sequence = sequence;
            this.initialToolId = initialToolId != null ? initialToolId : "";
            this.initialHotbarSlot = initialHotbarSlot;
            this.progress = 0.0F;
            this.started = false;
            this.ticksElapsed = 0;
        }
    }

    public static boolean shouldSwingDuringBreak(int ticksElapsed) {
        return ticksElapsed > 0 && (ticksElapsed % BREAK_SWING_INTERVAL_TICKS) == 0;
    }

    public static boolean advanceBreakProgress(BreakSession session, float destroyProgressPerTick) {
        session.ticksElapsed++;
        session.progress += Math.max(0.0F, destroyProgressPerTick);
        return session.progress >= 1.0F;
    }

    /**
     * Vanilla ServerPlayerGameMode.handleBlockBreakAction(STOP_DESTROY_BLOCK) checks instantaneous
     * speed * (elapsed + 1) >= 0.7F; gating STOP on >= 0.75F prevents arming hasDelayedDestroy.
     */
    public static boolean canFinalizeBreakStop(BreakSession session, float currentDestroyProgressPerTick) {
        return session.progress >= 1.0F
            && Math.max(0.0F, currentDestroyProgressPerTick) * (session.ticksElapsed + 1) >= 0.75F;
    }

    public static void clearBreakSessionState(@Nullable BreakSession session) {
        if (session == null) {
            return;
        }
        session.started = false;
        session.progress = 0.0F;
        session.ticksElapsed = 0;
    }

    public record PrecheckResult(
        Status status,
        String detail,
        @Nullable String beforeBlockId,
        @Nullable String expectedAfterBlockId,
        @Nullable String beforeBlockState
    ) {
        public PrecheckResult(
            Status status,
            String detail,
            @Nullable String beforeBlockId,
            @Nullable String expectedAfterBlockId
        ) {
            this(status, detail, beforeBlockId, expectedAfterBlockId, null);
        }

        public boolean allowed() {
            return status == Status.OK;
        }
    }

    public record BreakTickResult(Status status, String detail, @Nullable BreakSession session) {}

    public record ActionResult(
        Status status,
        String detail,
        @Nullable String beforeBlockId,
        @Nullable String expectedAfterBlockId,
        boolean placedSideEffect
    ) {
        public ActionResult(
            Status status,
            String detail,
            @Nullable String beforeBlockId,
            @Nullable String expectedAfterBlockId
        ) {
            this(status, detail, beforeBlockId, expectedAfterBlockId, false);
        }

        public boolean ok() {
            return status == Status.OK || status == Status.COMPLETED_ACTION;
        }
    }

    private WorldInteractions() {}

    public static boolean isBoxSupportedWithoutTarget(
        double minX,
        double maxX,
        double minZ,
        double maxZ,
        double feetY,
        BlockPos targetPos,
        Predicate<BlockPos> isSolidSafeSupport
    ) {
        int bxMin = Mth.floor(minX + 1e-4);
        int bxMax = Mth.floor(maxX - 1e-4);
        int bzMin = Mth.floor(minZ + 1e-4);
        int bzMax = Mth.floor(maxZ - 1e-4);
        int byMin = Mth.floor(feetY - 0.65);
        int byMax = Mth.floor(feetY + 0.05);
        for (int x = bxMin; x <= bxMax; x++) {
            for (int y = byMin; y <= byMax; y++) {
                for (int z = bzMin; z <= bzMax; z++) {
                    BlockPos p = new BlockPos(x, y, z);
                    if (p.equals(targetPos)) {
                        continue;
                    }
                    if (isSolidSafeSupport.test(p)) {
                        return true;
                    }
                }
            }
        }
        return false;
    }

    public static boolean wouldBreakRemoveOwnSupport(
        ServerLevel level,
        CompanionPlayer companion,
        BlockPos targetPos
    ) {
        if (level == null || companion == null || targetPos == null) {
            return false;
        }
        var box = companion.getBoundingBox();
        double feetY = companion.getY();
        boolean supported = isBoxSupportedWithoutTarget(
            box.minX, box.maxX, box.minZ, box.maxZ, feetY, targetPos,
            p -> {
                if (!level.hasChunkAt(p)) {
                    return false;
                }
                BlockState st = level.getBlockState(p);
                if (TerrainSnapshot.isHazardBlock(st)) {
                    return false;
                }
                var shape = st.getCollisionShape(level, p);
                if (shape.isEmpty()) {
                    return false;
                }
                for (var bb : shape.toAabbs()) {
                    double top = p.getY() + bb.maxY;
                    if (top >= feetY - 0.65 && top <= feetY + 0.05
                        && box.maxX > p.getX() + bb.minX + 1e-4
                        && box.minX < p.getX() + bb.maxX - 1e-4
                        && box.maxZ > p.getZ() + bb.minZ + 1e-4
                        && box.minZ < p.getZ() + bb.maxZ - 1e-4) {
                        return true;
                    }
                }
                return false;
            }
        );
        if (supported) {
            return false;
        }
        boolean targetUnderFootprint = targetPos.getX() + 1 > box.minX + 1e-4
            && targetPos.getX() < box.maxX - 1e-4
            && targetPos.getZ() + 1 > box.minZ + 1e-4
            && targetPos.getZ() < box.maxZ - 1e-4
            && targetPos.getY() + 1 >= feetY - 0.65
            && targetPos.getY() <= feetY + 0.05;
        if (!targetUnderFootprint) {
            return false;
        }
        double[][] samples = {
            {companion.getX(), companion.getZ()},
            {box.minX + 0.01, box.minZ + 0.01},
            {box.minX + 0.01, box.maxZ - 0.01},
            {box.maxX - 0.01, box.minZ + 0.01},
            {box.maxX - 0.01, box.maxZ - 0.01}
        };
        for (double[] pt : samples) {
            BlockPos start = BlockPos.containing(pt[0], feetY - 0.05, pt[1]);
            boolean landed = false;
            for (int down = 0; down <= 4; down++) {
                BlockPos cur = start.below(down);
                if (!level.hasChunkAt(cur)) {
                    return true;
                }
                if (cur.equals(targetPos)) {
                    continue;
                }
                BlockState st = level.getBlockState(cur);
                if (TerrainSnapshot.isHazardBlock(st)) {
                    return true;
                }
                if (st.getFluidState().is(FluidTags.WATER)) {
                    landed = true;
                    break;
                }
                var shape = st.getCollisionShape(level, cur);
                if (!shape.isEmpty()) {
                    double top = cur.getY() + shape.max(Direction.Axis.Y);
                    if (feetY - top < 4.0) {
                        landed = true;
                    }
                    break;
                }
            }
            if (!landed) {
                return true;
            }
        }
        return false;
    }

    public static PrecheckResult checkBreakPreconditions(
        ServerLevel level,
        CompanionPlayer companion,
        AccessPolicy accessPolicy,
        BlockPosDto pos,
        int remainingBreakBudget
    ) {
        return checkBreakPreconditions(level, companion, accessPolicy, pos, null, remainingBreakBudget);
    }

    public static PrecheckResult checkBreakPreconditions(
        ServerLevel level,
        CompanionPlayer companion,
        AccessPolicy accessPolicy,
        BlockPosDto pos,
        @Nullable Direction face,
        int remainingBreakBudget
    ) {
        if (remainingBreakBudget <= 0) {
            return new PrecheckResult(Status.BUDGET_EXHAUSTED, "break_budget exhausted (remaining=" + remainingBreakBudget + ")", null, null);
        }
        BlockPos mcPos = pos.toBlockPos();
        if (!level.hasChunkAt(mcPos)) {
            return new PrecheckResult(Status.FAILED, "Target block chunk is unloaded", null, null);
        }
        if (accessPolicy.isBlockProtectedForModify(level, pos)) {
            return new PrecheckResult(Status.PROTECTION_DENIED, "Block at " + pos.key() + " is protected", null, null);
        }
        BlockState state = level.getBlockState(mcPos);
        if (state.isAir()) {
            return new PrecheckResult(Status.FAILED, "Target block at " + pos.key() + " is air", null, null);
        }
        float speed = state.getDestroyProgress(companion, level, mcPos);
        if (speed <= 0.0F) {
            return new PrecheckResult(Status.FAILED, "Block at " + pos.key() + " is unbreakable", null, null);
        }
        TargetReachPolicy.HitCandidate candidate = TargetReachPolicy.resolveLive(
            level, companion, TargetReachPolicy.ActionKind.BREAK, pos, null, face,
            MAX_INTERACT_REACH, ClipContext.Fluid.NONE, null
        );
        if (!candidate.reachable()) {
            return new PrecheckResult(Status.FAILED, candidate.failureReason(), null, null);
        }
        return new PrecheckResult(Status.OK, "", blockIdOf(state), "minecraft:air", state.toString());
    }

    /**
     * Unified tick-driven block breaking shared by direct break_block, harvest_blocks, and
     * navigation CLEAR_BLOCK. Owns live aim gating, swing cadence, crack progress, instant break,
     * abort on stop/replan/target-change/lost-sight, and BEFORE/AFTER verification in one place.
     */
    public static BreakTickResult breakBlockTick(
        ServerLevel level,
        CompanionPlayer companion,
        AccessPolicy accessPolicy,
        BlockPosDto pos,
        @Nullable Direction face,
        int remainingBreakBudget,
        BooleanSupplier isStoppedSupplier,
        @Nullable BreakSession existingSession
    ) {
        return breakBlockTick(level, companion, accessPolicy, pos, face, remainingBreakBudget, isStoppedSupplier,
            existingSession, null, null);
    }

    public static BreakTickResult breakBlockTick(
        ServerLevel level, CompanionPlayer companion, AccessPolicy accessPolicy, BlockPosDto pos,
        @Nullable Direction face, int remainingBreakBudget, BooleanSupplier isStoppedSupplier,
        @Nullable BreakSession existingSession, @Nullable TargetReachPolicy.HitCandidate aimHint,
        @Nullable String expectedBlockId
    ) {
        if (isStoppedSupplier != null && isStoppedSupplier.getAsBoolean()) {
            if (existingSession != null && existingSession.started) {
                abortBlockBreak(companion, level, existingSession);
            }
            return new BreakTickResult(Status.ABORTED, "Stopped before block break tick", null);
        }
        String currentToolId = PacketEvidenceBus.itemIdOf(companion.getMainHandItem());
        int currentHotbarSlot = companion.getInventory().selected;
        if (existingSession != null && existingSession.started
            && (!existingSession.targetPos.equals(pos)
                || !Objects.equals(existingSession.initialToolId, currentToolId)
                || existingSession.initialHotbarSlot != currentHotbarSlot)) {
            abortBlockBreak(companion, level, existingSession);
            existingSession = null;
        }
        BlockPos mcPos = pos.toBlockPos();
        if (!level.hasChunkAt(mcPos)) {
            if (existingSession != null && existingSession.started) {
                abortBlockBreak(companion, level, existingSession);
            }
            return new BreakTickResult(Status.FAILED, "Target block chunk is unloaded", null);
        }
        if (accessPolicy.isBlockProtectedForModify(level, pos)) {
            if (existingSession != null && existingSession.started) {
                abortBlockBreak(companion, level, existingSession);
            }
            return new BreakTickResult(Status.PROTECTION_DENIED, "Block at " + pos.key() + " is protected", null);
        }
        Direction lockedFace = (existingSession != null && existingSession.started) ? existingSession.face : face;
        // The scan supplies only an aim point. The current crosshair below still authorizes the hit.
        TargetReachPolicy.HitCandidate candidate = aimHint != null && pos.equals(aimHint.targetPos())
            && existingSession == null ? aimHint : TargetReachPolicy.resolveLive(
            level, companion, TargetReachPolicy.ActionKind.BREAK, pos, null, lockedFace,
            MAX_INTERACT_REACH, ClipContext.Fluid.NONE, null
        );
        if (!candidate.reachable() || candidate.face() == null) {
            if (existingSession != null && existingSession.started) {
                abortBlockBreak(companion, level, existingSession);
            }
            return new BreakTickResult(Status.FAILED, candidate.failureReason(), null);
        }

        Vec3 aimPoint = candidate.hitVec() != null ? candidate.hitVec() : Vec3.atCenterOf(mcPos);
        companion.stepFacingToward(aimPoint, CompanionPlayer.FacingOwner.AIM);

        TargetReachPolicy.HitCandidate liveLook = TargetReachPolicy.resolveLookHitLive(
            level, companion, TargetReachPolicy.ActionKind.BREAK, pos, null, lockedFace,
            MAX_INTERACT_REACH, ClipContext.Fluid.NONE, null
        );
        if (!liveLook.reachable() || liveLook.face() == null) {
            if (existingSession != null && existingSession.started) {
                abortBlockBreak(companion, level, existingSession);
            }
            return new BreakTickResult(Status.IN_PROGRESS, "Aiming at " + pos.key(), null);
        }
        Direction effectiveFace = liveLook.face();

        BlockState state = level.getBlockState(mcPos);
        String currentBlockId = blockIdOf(state);

        if (existingSession == null || !existingSession.started) {
            if (expectedBlockId != null && !expectedBlockId.equals(currentBlockId)) {
                return new BreakTickResult(Status.FAILED, "Target block changed before break at " + pos.key(), null);
            }
            if (remainingBreakBudget <= 0) {
                return new BreakTickResult(Status.BUDGET_EXHAUSTED, "break_budget exhausted (remaining=" + remainingBreakBudget + ")", null);
            }
            if (state.isAir()) {
                return new BreakTickResult(Status.FAILED, "Target block at " + pos.key() + " is air", null);
            }
            float speed = state.getDestroyProgress(companion, level, mcPos);
            if (speed <= 0.0F) {
                return new BreakTickResult(Status.FAILED, "Block at " + pos.key() + " is unbreakable", null);
            }
            if (wouldBreakRemoveOwnSupport(level, companion, mcPos)) {
                return new BreakTickResult(Status.FAILED, "Breaking " + pos.key() + " would remove companion footing", null);
            }
            companion.swing(InteractionHand.MAIN_HAND, true);
            int seq = ACTION_SEQ.getAndIncrement();
            BreakSession session = new BreakSession(pos, effectiveFace, currentBlockId, seq, currentToolId, currentHotbarSlot);
            companion.gameMode.handleBlockBreakAction(
                mcPos,
                ServerboundPlayerActionPacket.Action.START_DESTROY_BLOCK,
                effectiveFace,
                level.getMaxBuildHeight(),
                seq
            );
            session.started = true;
            session.progress = speed;
            session.ticksElapsed = 0;

            if (speed >= 1.0F) {
                if (!level.hasChunkAt(mcPos)) {
                    clearBreakSessionState(session);
                    return new BreakTickResult(Status.UNKNOWN_EFFECT,
                        "Chunk unloaded after instant START_DESTROY_BLOCK at " + pos.key() + "; effect unknown", null);
                }
                BlockState afterStart = level.getBlockState(mcPos);
                if (!afterStart.equals(state)) {
                    companion.inventoryMenu.broadcastChanges();
                    return new BreakTickResult(Status.COMPLETED_ACTION,
                        "block_changed: " + currentBlockId + " -> " + blockIdOf(afterStart) + " at " + pos.key(), null);
                }
                abortBlockBreak(companion, level, session);
                return new BreakTickResult(Status.FAILED, "Server rejected instant block break at " + pos.key(), null);
            }
            return new BreakTickResult(Status.IN_PROGRESS, "Breaking " + currentBlockId + " (" + String.format("%.2f", session.progress) + ")", session);
        }

        // Continuation tick
        if (state.isAir() || !currentBlockId.equals(existingSession.initialBlockId)) {
            abortBlockBreak(companion, level, existingSession);
            return new BreakTickResult(Status.FAILED, "Target block changed mid-break at " + pos.key(), null);
        }
        float speed = state.getDestroyProgress(companion, level, mcPos);
        if (speed <= 0.0F) {
            abortBlockBreak(companion, level, existingSession);
            return new BreakTickResult(Status.FAILED, "Target block became unbreakable at " + pos.key(), null);
        }
        // ServerPlayer.tick() already calls gameMode.tick() every tick; never double-tick here.
        boolean progressed = advanceBreakProgress(existingSession, speed);
        if (!progressed || !canFinalizeBreakStop(existingSession, speed)) {
            if (shouldSwingDuringBreak(existingSession.ticksElapsed)) {
                companion.swing(InteractionHand.MAIN_HAND, true);
            }
            return new BreakTickResult(
                Status.IN_PROGRESS,
                "Breaking " + currentBlockId + " (" + String.format("%.2f", Math.min(0.99F, existingSession.progress)) + ")",
                existingSession
            );
        }
        if (wouldBreakRemoveOwnSupport(level, companion, mcPos)) {
            abortBlockBreak(companion, level, existingSession);
            return new BreakTickResult(Status.FAILED, "Breaking " + pos.key() + " would remove companion footing", null);
        }
        companion.swing(InteractionHand.MAIN_HAND, true);
        companion.gameMode.handleBlockBreakAction(
            mcPos,
            ServerboundPlayerActionPacket.Action.STOP_DESTROY_BLOCK,
            existingSession.face,
            level.getMaxBuildHeight(),
            existingSession.sequence
        );
        companion.inventoryMenu.broadcastChanges();
        if (!level.hasChunkAt(mcPos)) {
            clearBreakSessionState(existingSession);
            return new BreakTickResult(Status.UNKNOWN_EFFECT,
                "Chunk unloaded after STOP_DESTROY_BLOCK at " + pos.key() + "; effect unknown", null);
        }
        BlockState afterStop = level.getBlockState(mcPos);
        if (!afterStop.equals(state)) {
            clearBreakSessionState(existingSession);
            return new BreakTickResult(Status.COMPLETED_ACTION,
                "block_changed: " + currentBlockId + " -> " + blockIdOf(afterStop) + " at " + pos.key(), null);
        }
        abortBlockBreak(companion, level, existingSession);
        return new BreakTickResult(Status.FAILED,
            "STOP_DESTROY_BLOCK caused no change on " + currentBlockId + " at " + pos.key(), null);
    }

    public static void abortBlockBreak(CompanionPlayer companion, ServerLevel level, @Nullable BreakSession session) {
        if (session == null) {
            return;
        }
        boolean wasStarted = session.started;
        clearBreakSessionState(session);
        if (!wasStarted || companion == null || level == null) {
            return;
        }
        BlockPos targetMcPos = session.targetPos.toBlockPos();
        companion.gameMode.handleBlockBreakAction(
            targetMcPos,
            ServerboundPlayerActionPacket.Action.ABORT_DESTROY_BLOCK,
            session.face,
            level.getMaxBuildHeight(),
            session.sequence
        );
        if (!companion.canReach(targetMcPos, 1.5D)) {
            level.destroyBlockProgress(companion.getId(), targetMcPos, -1);
        }
    }

    @Nullable
    public static PrecheckResult checkPlaceProtection(
        AccessPolicy accessPolicy,
        @Nullable String dimensionId,
        BlockPosDto placePos,
        boolean placeChunkLoaded,
        AccessPolicy.ContainerAccess placeAccess,
        BlockPosDto supportPos,
        boolean supportChunkLoaded,
        AccessPolicy.ContainerAccess supportAccess
    ) {
        if (!placeChunkLoaded) {
            return new PrecheckResult(Status.FAILED, "Placement chunk is unloaded", null, null);
        }
        if (placeAccess != AccessPolicy.ContainerAccess.ALLOWED
            || accessPolicy.isBlockProtectedForModify(dimensionId, placePos)) {
            return new PrecheckResult(Status.PROTECTION_DENIED, "Placement position " + placePos.key() + " is protected", null, null);
        }
        if (!supportChunkLoaded) {
            return new PrecheckResult(Status.FAILED, "Support block chunk is unloaded", null, null);
        }
        if (supportAccess != AccessPolicy.ContainerAccess.ALLOWED) {
            return new PrecheckResult(
                Status.PROTECTION_DENIED,
                "Support block at " + supportPos.key() + " denied by protection (" + supportAccess.wire() + ")",
                null,
                null
            );
        }
        if (accessPolicy.isBlockProtectedForModify(dimensionId, supportPos)) {
            return new PrecheckResult(Status.PROTECTION_DENIED, "Support block at " + supportPos.key() + " is protected", null, null);
        }
        return null;
    }

    public static PrecheckResult checkPlacePreconditions(
        ServerLevel level,
        CompanionPlayer companion,
        AccessPolicy accessPolicy,
        BlockPosDto placePos,
        @Nullable Direction face,
        InteractionHand hand,
        int remainingPlaceBudget,
        @Nullable String expectedItemId
    ) {
        return planPlace(level, companion, accessPolicy, placePos, face, hand, remainingPlaceBudget, expectedItemId).precheck();
    }

    private static PlacePlan planPlace(
        ServerLevel level,
        CompanionPlayer companion,
        AccessPolicy accessPolicy,
        BlockPosDto placePos,
        @Nullable Direction face,
        InteractionHand hand,
        int remainingPlaceBudget,
        @Nullable String expectedItemId
    ) {
        if (remainingPlaceBudget <= 0) {
            return new PlacePlan(
                new PrecheckResult(Status.BUDGET_EXHAUSTED, "place_budget exhausted (remaining=" + remainingPlaceBudget + ")", null, null),
                null
            );
        }
        BlockPos mcPos = placePos.toBlockPos();
        String dimId = AccessPolicy.dimensionIdOf(level);
        boolean placeChunkLoaded = level.hasChunkAt(mcPos);
        AccessPolicy.ContainerAccess placeAccess = placeChunkLoaded
            ? accessPolicy.checkContainerAccess(level, placePos)
            : AccessPolicy.ContainerAccess.UNLOADED;
        if (!placeChunkLoaded) {
            return new PlacePlan(new PrecheckResult(Status.FAILED, "Placement chunk is unloaded", null, null), null);
        }
        if (placeAccess != AccessPolicy.ContainerAccess.ALLOWED || accessPolicy.isBlockProtectedForModify(dimId, placePos)) {
            return new PlacePlan(
                new PrecheckResult(Status.PROTECTION_DENIED, "Placement position " + placePos.key() + " is protected", null, null),
                null
            );
        }
        BlockPosDto explicitSupport = face != null ? BlockPosDto.from(mcPos.relative(face.getOpposite())) : null;
        if (face != null && explicitSupport != null) {
            boolean supportChunkLoaded = level.hasChunkAt(explicitSupport.toBlockPos());
            AccessPolicy.ContainerAccess supportAccess = supportChunkLoaded
                ? accessPolicy.checkContainerAccess(level, explicitSupport)
                : AccessPolicy.ContainerAccess.UNLOADED;
            PrecheckResult protectionDenial = checkPlaceProtection(
                accessPolicy, dimId, placePos, true, placeAccess, explicitSupport, supportChunkLoaded, supportAccess
            );
            if (protectionDenial != null) {
                return new PlacePlan(protectionDenial, null);
            }
        }
        final PrecheckResult[] lastSupportDenial = new PrecheckResult[1];
        TargetReachPolicy.HitCandidate candidate = TargetReachPolicy.resolveLive(
            level,
            companion,
            TargetReachPolicy.ActionKind.PLACE,
            placePos,
            explicitSupport,
            face,
            MAX_INTERACT_REACH,
            ClipContext.Fluid.NONE,
            null,
            supportDto -> {
                boolean loaded = level.hasChunkAt(supportDto.toBlockPos());
                AccessPolicy.ContainerAccess access = loaded
                    ? accessPolicy.checkContainerAccess(level, supportDto)
                    : AccessPolicy.ContainerAccess.UNLOADED;
                PrecheckResult denial = checkPlaceProtection(
                    accessPolicy, dimId, placePos, true, placeAccess, supportDto, loaded, access
                );
                if (denial != null) {
                    lastSupportDenial[0] = denial;
                    return false;
                }
                return true;
            }
        );
        if (!candidate.reachable() || candidate.supportPos() == null || candidate.toBlockHitResult() == null) {
            if (lastSupportDenial[0] != null) {
                return new PlacePlan(lastSupportDenial[0], null);
            }
            return new PlacePlan(new PrecheckResult(Status.FAILED, candidate.failureReason(), null, null), null);
        }
        // Final support + place protection recheck for the chosen candidate
        BlockPosDto chosenSupport = candidate.supportPos();
        boolean supportLoaded = level.hasChunkAt(chosenSupport.toBlockPos());
        AccessPolicy.ContainerAccess supportAccess = supportLoaded
            ? accessPolicy.checkContainerAccess(level, chosenSupport)
            : AccessPolicy.ContainerAccess.UNLOADED;
        PrecheckResult finalDenial = checkPlaceProtection(
            accessPolicy, dimId, placePos, true, placeAccess, chosenSupport, supportLoaded, supportAccess
        );
        if (finalDenial != null) {
            return new PlacePlan(finalDenial, null);
        }
        ItemStack held = companion.getItemInHand(hand);
        if (held.isEmpty() || !(held.getItem() instanceof BlockItem blockItem)) {
            return new PlacePlan(new PrecheckResult(Status.FAILED, "No BlockItem held in " + hand.name(), null, null), null);
        }
        String heldId = PacketEvidenceBus.itemIdOf(held);
        if (expectedItemId != null && !expectedItemId.isBlank() && !expectedItemId.equals(heldId)) {
            return new PlacePlan(
                new PrecheckResult(Status.FAILED, "Held item " + heldId + " does not match requested " + expectedItemId, null, null),
                null
            );
        }
        BlockState placeState = level.getBlockState(mcPos);
        String beforeBlockId = blockIdOf(placeState);
        String expectedAfterBlockId = blockIdOf(blockItem.getBlock().defaultBlockState());
        return new PlacePlan(new PrecheckResult(Status.OK, "", beforeBlockId, expectedAfterBlockId, placeState.toString()), candidate);
    }

    public static ActionResult placeBlock(
        ServerLevel level,
        CompanionPlayer companion,
        AccessPolicy accessPolicy,
        BlockPosDto placePos,
        @Nullable Direction face,
        InteractionHand hand,
        int remainingPlaceBudget,
        @Nullable String expectedItemId
    ) {
        return placeBlockWithHit(
            level, companion, accessPolicy, placePos, face, hand, remainingPlaceBudget, expectedItemId, null
        );
    }

    public static ActionResult placeBlockWithHit(
        ServerLevel level,
        CompanionPlayer companion,
        AccessPolicy accessPolicy,
        BlockPosDto placePos,
        @Nullable Direction face,
        InteractionHand hand,
        int remainingPlaceBudget,
        @Nullable String expectedItemId,
        @Nullable TargetReachPolicy.HitCandidate verifiedLookHit
    ) {
        PrecheckResult check;
        TargetReachPolicy.HitCandidate candidate;
        if (verifiedLookHit != null && verifiedLookHit.reachable()
            && verifiedLookHit.supportPos() != null && verifiedLookHit.toBlockHitResult() != null) {
            if (remainingPlaceBudget <= 0) {
                return new ActionResult(Status.BUDGET_EXHAUSTED, "place_budget exhausted (remaining=" + remainingPlaceBudget + ")", null, null);
            }
            BlockPos mcCheck = placePos.toBlockPos();
            String dimId = AccessPolicy.dimensionIdOf(level);
            boolean placeLoaded = level.hasChunkAt(mcCheck);
            AccessPolicy.ContainerAccess placeAccess = placeLoaded
                ? accessPolicy.checkContainerAccess(level, placePos)
                : AccessPolicy.ContainerAccess.UNLOADED;
            BlockPosDto supportDto = verifiedLookHit.supportPos();
            boolean supportLoaded = level.hasChunkAt(supportDto.toBlockPos());
            AccessPolicy.ContainerAccess supportAccess = supportLoaded
                ? accessPolicy.checkContainerAccess(level, supportDto)
                : AccessPolicy.ContainerAccess.UNLOADED;
            PrecheckResult denial = checkPlaceProtection(
                accessPolicy, dimId, placePos, placeLoaded, placeAccess, supportDto, supportLoaded, supportAccess
            );
            if (denial != null) {
                return new ActionResult(denial.status(), denial.detail(), null, null);
            }
            ItemStack heldCheck = companion.getItemInHand(hand);
            if (heldCheck.isEmpty() || !(heldCheck.getItem() instanceof BlockItem blockItem)) {
                return new ActionResult(Status.FAILED, "No BlockItem held in " + hand.name(), null, null);
            }
            String heldId = PacketEvidenceBus.itemIdOf(heldCheck);
            if (expectedItemId != null && !expectedItemId.isBlank() && !expectedItemId.equals(heldId)) {
                return new ActionResult(Status.FAILED, "Held item " + heldId + " does not match requested " + expectedItemId, null, null);
            }
            BlockState placeState = level.getBlockState(mcCheck);
            check = new PrecheckResult(Status.OK, "", blockIdOf(placeState),
                blockIdOf(blockItem.getBlock().defaultBlockState()), placeState.toString());
            candidate = verifiedLookHit;
        } else {
            PlacePlan plan = planPlace(
                level, companion, accessPolicy, placePos, face, hand, remainingPlaceBudget, expectedItemId
            );
            check = plan.precheck();
            candidate = plan.candidate();
            if (!check.allowed() || candidate == null) {
                return new ActionResult(check.status(), check.detail(), null, null);
            }
        }
        BlockHitResult hit = candidate.toBlockHitResult();
        if (hit == null) {
            return new ActionResult(Status.FAILED, candidate.failureReason(), null, null);
        }
        BlockPos mcPos = placePos.toBlockPos();
        BlockState beforeState = level.getBlockState(mcPos);
        ItemStack held = companion.getItemInHand(hand);
        PacketEvidenceBus.SlotItemSnapshot handBefore = PacketEvidenceBus.captureItemStack(-1, held);

        if (verifiedLookHit == null) {
            companion.stepFacingToward(hit.getLocation(), CompanionPlayer.FacingOwner.AIM);
        }
        companion.swing(hand, true);
        InteractionResult result;
        boolean wasSneaking = companion.isShiftKeyDown();
        AbstractContainerMenu previousMenu = companion.containerMenu;
        try {
            companion.setShiftKeyDown(true);
            result = companion.gameMode.useItemOn(companion, level, held, hand, hit);
        } finally {
            companion.setShiftKeyDown(wasSneaking);
        }
        if (companion.containerMenu != previousMenu) {
            if (companion.containerMenu.getCarried().isEmpty()) companion.closeContainer();
            return new ActionResult(Status.FAILED, "Unexpected menu during block placement", null, null);
        }
        companion.inventoryMenu.broadcastChanges();

        if (!level.hasChunkAt(mcPos)) {
            return new ActionResult(
                Status.UNKNOWN_EFFECT,
                "Chunk unloaded after useItemOn during place_block at " + placePos.key() + "; effect unknown",
                check.beforeBlockId(),
                check.expectedAfterBlockId()
            );
        }
        BlockState afterState = level.getBlockState(mcPos);
        PacketEvidenceBus.SlotItemSnapshot handAfter = PacketEvidenceBus.captureItemStack(-1, companion.getItemInHand(hand));
        boolean blockChanged = !afterState.equals(beforeState);
        boolean handChanged = !handAfter.equals(handBefore);
        boolean placedExpected = blockChanged && (
            blockIdOf(afterState).equals(check.expectedAfterBlockId())
                || (handChanged && result.consumesAction() && !afterState.isAir())
        );
        if (placedExpected) {
            return new ActionResult(
                Status.COMPLETED_ACTION,
                "place_block verified: "
                    + blockIdOf(beforeState) + " -> " + blockIdOf(afterState) + " at " + placePos.key(),
                check.beforeBlockId(),
                blockIdOf(afterState),
                blockChanged || handChanged
            );
        }
        if (handChanged || blockChanged) {
            return new ActionResult(
                Status.UNKNOWN_EFFECT,
                "useItemOn mutated hand or target unexpectedly at " + placePos.key() + " (" + result + ")",
                check.beforeBlockId(),
                check.expectedAfterBlockId(),
                blockChanged || handChanged
            );
        }
        if (result.consumesAction()) {
            return new ActionResult(
                Status.OK,
                "place_block accepted without visible change at " + placePos.key() + " (" + result + ")",
                check.beforeBlockId(),
                check.expectedAfterBlockId()
            );
        }
        return new ActionResult(
            Status.FAILED,
            "useItemOn did not place block at " + placePos.key() + " (" + result + ")",
            check.beforeBlockId(),
            check.expectedAfterBlockId()
        );
    }

    public static boolean mayPlaceOrModifyAdjacent(@Nullable ItemStack held) {
        if (held == null || held.isEmpty()) {
            return false;
        }
        Item item = held.getItem();
        if (item instanceof BlockItem || item instanceof FlintAndSteelItem || item instanceof FireChargeItem) {
            return true;
        }
        return item instanceof BucketItem bucket && bucket.getFluid() != Fluids.EMPTY;
    }

    public static boolean isActualPlacementSideEffect(
        boolean mayPlace,
        boolean placedAtAdjacent,
        boolean replacedTarget,
        boolean handOrInvChanged
    ) {
        return mayPlace && (placedAtAdjacent || replacedTarget) && handOrInvChanged;
    }

    private static boolean needsItemUseFallback(@Nullable ItemStack held) {
        if (held == null || held.isEmpty()) {
            return false;
        }
        Item item = held.getItem();
        if (item instanceof BucketItem || item instanceof BottleItem
            || item instanceof PlaceOnWaterBlockItem || item instanceof BoatItem) {
            return true;
        }
        return !(item instanceof BlockItem)
            && held.getCapability(ForgeCapabilities.FLUID_HANDLER_ITEM).isPresent();
    }

    @Nullable
    public static PrecheckResult checkUseBlockPlacementGuard(
        AccessPolicy accessPolicy,
        @Nullable String dimensionId,
        BlockPosDto adjacentPos,
        boolean adjacentChunkLoaded,
        AccessPolicy.ContainerAccess adjacentAccess,
        int remainingPlaceBudget
    ) {
        if (!adjacentChunkLoaded) {
            return new PrecheckResult(Status.FAILED, "Adjacent placement chunk is unloaded at " + adjacentPos.key(), null, null);
        }
        if (adjacentAccess != AccessPolicy.ContainerAccess.ALLOWED) {
            return new PrecheckResult(
                Status.PROTECTION_DENIED,
                "Adjacent block at " + adjacentPos.key() + " denied by protection (" + adjacentAccess.wire() + ")",
                null,
                null
            );
        }
        if (accessPolicy.isBlockProtectedForModify(dimensionId, adjacentPos)) {
            return new PrecheckResult(
                Status.PROTECTION_DENIED,
                "Adjacent block at " + adjacentPos.key() + " is protected",
                null,
                null
            );
        }
        if (remainingPlaceBudget <= 0) {
            return new PrecheckResult(
                Status.BUDGET_EXHAUSTED,
                "place_budget exhausted (remaining=" + remainingPlaceBudget + ") for use_block with placement side-effect",
                null,
                null
            );
        }
        return null;
    }

    public static PrecheckResult checkUseBlockPreconditions(
        ServerLevel level,
        CompanionPlayer companion,
        AccessPolicy accessPolicy,
        BlockPosDto pos
    ) {
        return checkUseBlockPreconditions(level, companion, accessPolicy, pos, Direction.UP, InteractionHand.MAIN_HAND, 0);
    }

    public static PrecheckResult checkUseBlockPreconditions(
        ServerLevel level,
        CompanionPlayer companion,
        AccessPolicy accessPolicy,
        BlockPosDto pos,
        @Nullable Direction face,
        @Nullable InteractionHand hand,
        int remainingPlaceBudget
    ) {
        return planUseBlock(level, companion, accessPolicy, pos, face, hand, remainingPlaceBudget, null).precheck();
    }

    private static UseBlockPlan planUseBlock(
        ServerLevel level,
        CompanionPlayer companion,
        AccessPolicy accessPolicy,
        BlockPosDto pos,
        @Nullable Direction face,
        @Nullable InteractionHand hand,
        int remainingPlaceBudget,
        @Nullable TargetReachPolicy.HitCandidate verifiedLookHit
    ) {
        BlockPos mcPos = pos.toBlockPos();
        if (!level.hasChunkAt(mcPos)) {
            return new UseBlockPlan(new PrecheckResult(Status.FAILED, "Target block chunk is unloaded", null, null), null);
        }
        AccessPolicy.ContainerAccess access = accessPolicy.checkContainerAccess(level, pos);
        if (access != AccessPolicy.ContainerAccess.ALLOWED) {
            return new UseBlockPlan(
                new PrecheckResult(
                    Status.PROTECTION_DENIED,
                    "Block at " + pos.key() + " denied by protection (" + access.wire() + ")",
                    null,
                    null
                ),
                null
            );
        }
        InteractionHand effectiveHand = hand == null ? InteractionHand.MAIN_HAND : hand;
        ItemStack held = companion.getItemInHand(effectiveHand);
        ClipContext.Fluid fluidMode = TargetReachPolicy.fluidModeForHeldItem(held, TargetReachPolicy.ActionKind.USE_BLOCK);
        TargetReachPolicy.HitCandidate candidate;
        if (verifiedLookHit != null && verifiedLookHit.reachable()
            && verifiedLookHit.face() != null && verifiedLookHit.toBlockHitResult() != null) {
            candidate = verifiedLookHit;
        } else {
            candidate = TargetReachPolicy.resolveLive(
                level, companion, TargetReachPolicy.ActionKind.USE_BLOCK, pos, null, face,
                MAX_INTERACT_REACH, fluidMode, null
            );
        }
        if (!candidate.reachable() || candidate.face() == null || candidate.toBlockHitResult() == null) {
            return new UseBlockPlan(new PrecheckResult(Status.FAILED, candidate.failureReason(), null, null), null);
        }
        Direction hitFace = candidate.face();
        BlockState targetState = level.getBlockState(mcPos);
        if (fluidMode != ClipContext.Fluid.NONE
            && (!targetState.getFluidState().isEmpty() || targetState.canBeReplaced())
            && accessPolicy.isBlockProtectedForModify(level, pos)) {
            return new UseBlockPlan(new PrecheckResult(Status.PROTECTION_DENIED,
                "Fluid target at " + pos.key() + " is protected", null, null), null);
        }
        // A PASS from the block can still invoke the held item even without secondary use.
        if (mayPlaceOrModifyAdjacent(held)) {
            boolean isFilledBucket = held.getItem() instanceof BucketItem bucket && bucket.getFluid() != Fluids.EMPTY;
            boolean isFluidContainerTarget = isFilledBucket
                && (targetState.getBlock() instanceof AbstractCauldronBlock
                    || snapshotFluidHandler(level, mcPos, hitFace) != null);
            boolean mayModifyTargetInPlace = targetState.canBeReplaced()
                || !targetState.getFluidState().isEmpty()
                || (isFilledBucket && targetState.getBlock() instanceof LiquidBlockContainer)
                || isFluidContainerTarget;
            if (mayModifyTargetInPlace && accessPolicy.isBlockProtectedForModify(level, pos)) {
                return new UseBlockPlan(new PrecheckResult(Status.PROTECTION_DENIED,
                    "Target at " + pos.key() + " is protected", null, null), null);
            }
            if (!isFluidContainerTarget) {
                BlockPos adjPos = resolveUseBlockAdjacentPos(held, mcPos, hitFace, candidate.placePos());
                BlockPosDto adjDto = BlockPosDto.from(adjPos);
                boolean adjLoaded = level.hasChunkAt(adjPos);
                AccessPolicy.ContainerAccess adjAccess = adjLoaded
                    ? accessPolicy.checkContainerAccess(level, adjDto)
                    : AccessPolicy.ContainerAccess.UNLOADED;
                PrecheckResult sideEffectDenial = checkUseBlockPlacementGuard(
                    accessPolicy,
                    AccessPolicy.dimensionIdOf(level),
                    adjDto,
                    adjLoaded,
                    adjAccess,
                    remainingPlaceBudget
                );
                if (sideEffectDenial != null) {
                    return new UseBlockPlan(sideEffectDenial, null);
                }
            }
        }
        return new UseBlockPlan(
            new PrecheckResult(Status.OK, "", blockIdOf(targetState), null, targetState.toString()),
            candidate
        );
    }

    public static ActionResult useBlock(
        ServerLevel level,
        CompanionPlayer companion,
        AccessPolicy accessPolicy,
        BlockPosDto pos,
        @Nullable Direction face,
        InteractionHand hand
    ) {
        return useBlock(level, companion, accessPolicy, pos, face, hand, 0);
    }

    public static ActionResult useBlock(
        ServerLevel level,
        CompanionPlayer companion,
        AccessPolicy accessPolicy,
        BlockPosDto pos,
        @Nullable Direction face,
        @Nullable InteractionHand hand,
        int remainingPlaceBudget
    ) {
        return useBlockWithHit(level, companion, accessPolicy, pos, face, hand, remainingPlaceBudget, null);
    }

    public static ActionResult useBlockWithHit(
        ServerLevel level,
        CompanionPlayer companion,
        AccessPolicy accessPolicy,
        BlockPosDto pos,
        @Nullable Direction face,
        @Nullable InteractionHand hand,
        int remainingPlaceBudget,
        @Nullable TargetReachPolicy.HitCandidate verifiedLookHit
    ) {
        InteractionHand effectiveHand = hand == null ? InteractionHand.MAIN_HAND : hand;
        UseBlockPlan plan = planUseBlock(
            level, companion, accessPolicy, pos, face, effectiveHand, remainingPlaceBudget, verifiedLookHit
        );
        PrecheckResult check = plan.precheck();
        if (!check.allowed() || plan.candidate() == null || plan.candidate().face() == null) {
            return new ActionResult(check.status(), check.detail(), null, null);
        }
        BlockHitResult hit = plan.candidate().toBlockHitResult();
        if (hit == null) {
            return new ActionResult(Status.FAILED, plan.candidate().failureReason(), null, null);
        }
        BlockPos mcPos = pos.toBlockPos();
        Direction hitFace = plan.candidate().face();
        Direction[] dirs = Direction.values();
        BlockState targetBefore = level.getBlockState(mcPos);
        FluidState targetFluidBefore = targetBefore.getFluidState();
        BlockState[] neighborsBefore = new BlockState[dirs.length];
        FluidState[] neighborFluidsBefore = new FluidState[dirs.length];
        for (int i = 0; i < dirs.length; i++) {
            BlockPos np = mcPos.relative(dirs[i]);
            if (level.hasChunkAt(np)) {
                BlockState ns = level.getBlockState(np);
                neighborsBefore[i] = ns;
                neighborFluidsBefore[i] = ns.getFluidState();
            }
        }
        CompoundTag beBefore = snapshotBlockEntityTag(level, mcPos);
        String fluidCapBefore = snapshotFluidHandler(level, mcPos, hitFace);
        ItemStack held = companion.getItemInHand(effectiveHand);
        BlockPos adjPos = resolveUseBlockAdjacentPos(held, mcPos, hitFace, plan.candidate().placePos());
        BlockState adjBefore = level.hasChunkAt(adjPos) ? level.getBlockState(adjPos) : null;
        FluidState adjFluidBefore = adjBefore != null ? adjBefore.getFluidState() : null;
        PacketEvidenceBus.SlotItemSnapshot handBefore = PacketEvidenceBus.captureItemStack(-1, held);
        long invFpBefore = snapshotInventoryFingerprint(companion);
        AbstractContainerMenu menuBefore = companion.containerMenu;
        int containerIdBefore = menuBefore != null ? menuBefore.containerId : -1;
        boolean mayPlace = mayPlaceOrModifyAdjacent(held);
        boolean canFallbackToItemUse = needsItemUseFallback(held);

        if (verifiedLookHit == null) {
            companion.stepFacingToward(hit.getLocation(), CompanionPlayer.FacingOwner.AIM);
        }
        companion.swing(effectiveHand, true);
        InteractionResult result = companion.gameMode.useItemOn(companion, level, held, effectiveHand, hit);
        companion.inventoryMenu.broadcastChanges();
        if (companion.containerMenu != null) {
            companion.containerMenu.broadcastChanges();
        }

        List<String> changes = collectUseBlockChanges(
            level, companion, mcPos, hitFace, dirs,
            targetBefore, targetFluidBefore, neighborsBefore, neighborFluidsBefore,
            beBefore, fluidCapBefore, effectiveHand, handBefore, invFpBefore,
            menuBefore, containerIdBefore
        );

        // Vanilla parity: when useItemOn returns PASS with zero effect for fluid/surface items
        // (empty/filled buckets, glass bottles, lily pads, boats, fluid containers), fall through
        // once to Item.use() along the already-verified live crosshair (never double-clicking).
        if (changes.isEmpty() && result == InteractionResult.PASS && canFallbackToItemUse) {
            ItemStack currentHeld = companion.getItemInHand(effectiveHand);
            if (!companion.isRemoved()
                && !currentHeld.isEmpty()
                && PacketEvidenceBus.captureItemStack(-1, currentHeld).equals(handBefore)) {
                result = companion.gameMode.useItem(companion, level, currentHeld, effectiveHand);
                companion.inventoryMenu.broadcastChanges();
                if (companion.containerMenu != null) {
                    companion.containerMenu.broadcastChanges();
                }
                changes = collectUseBlockChanges(
                    level, companion, mcPos, hitFace, dirs,
                    targetBefore, targetFluidBefore, neighborsBefore, neighborFluidsBefore,
                    beBefore, fluidCapBefore, effectiveHand, handBefore, invFpBefore,
                    menuBefore, containerIdBefore
                );
            }
        }

        if (!level.hasChunkAt(mcPos)) {
            return new ActionResult(
                Status.UNKNOWN_EFFECT,
                "Chunk unloaded after use_block at " + pos.key() + "; effect unknown",
                check.beforeBlockId(),
                null
            );
        }
        if (changes.isEmpty() && result.consumesAction()) {
            // Vanilla accepted the input. No observed change can be credited to a repeat loop.
            return new ActionResult(Status.OK, "use_block accepted without a visible change at " + pos.key(),
                check.beforeBlockId(), null);
        }

        boolean placedAtAdjacent = adjBefore != null && level.hasChunkAt(adjPos)
            && (!level.getBlockState(adjPos).equals(adjBefore)
                || !Objects.equals(level.getFluidState(adjPos), adjFluidBefore));
        boolean replacedTarget = level.hasChunkAt(mcPos)
            && (!blockIdOf(level.getBlockState(mcPos)).equals(blockIdOf(targetBefore))
                || !Objects.equals(level.getFluidState(mcPos), targetFluidBefore));
        PacketEvidenceBus.SlotItemSnapshot handAfterSideEffect =
            PacketEvidenceBus.captureItemStack(-1, companion.getItemInHand(effectiveHand));
        boolean handOrInvChanged = !handAfterSideEffect.equals(handBefore)
            || snapshotInventoryFingerprint(companion) != invFpBefore;
        boolean placedSideEffect = isActualPlacementSideEffect(mayPlace, placedAtAdjacent, replacedTarget, handOrInvChanged);

        if (!changes.isEmpty()) {
            return new ActionResult(
                Status.COMPLETED_ACTION,
                "use_block verified (" + String.join(",", changes) + ") at " + pos.key(),
                check.beforeBlockId(),
                null,
                placedSideEffect
            );
        }
        return new ActionResult(
            Status.FAILED,
            "useItemOn caused no change at " + pos.key() + " (" + result + ")",
            check.beforeBlockId(),
            null,
            placedSideEffect
        );
    }

    private static BlockPos resolveUseBlockAdjacentPos(
        ItemStack held,
        BlockPos mcPos,
        Direction hitFace,
        @Nullable BlockPosDto candidatePlacePos
    ) {
        if (held.getItem() instanceof PlaceOnWaterBlockItem) {
            return mcPos.above();
        }
        return candidatePlacePos != null ? candidatePlacePos.toBlockPos() : mcPos.relative(hitFace);
    }

    private static List<String> collectUseBlockChanges(
        ServerLevel level,
        CompanionPlayer companion,
        BlockPos mcPos,
        Direction hitFace,
        Direction[] dirs,
        BlockState targetBefore,
        FluidState targetFluidBefore,
        BlockState[] neighborsBefore,
        FluidState[] neighborFluidsBefore,
        @Nullable CompoundTag beBefore,
        @Nullable String fluidCapBefore,
        InteractionHand effectiveHand,
        PacketEvidenceBus.SlotItemSnapshot handBefore,
        long invFpBefore,
        @Nullable AbstractContainerMenu menuBefore,
        int containerIdBefore
    ) {
        boolean openedMenu = companion.containerMenu != menuBefore
            || (companion.containerMenu != null && companion.containerMenu.containerId != containerIdBefore);
        boolean blockChanged = level.hasChunkAt(mcPos) && !level.getBlockState(mcPos).equals(targetBefore);
        boolean fluidChanged = level.hasChunkAt(mcPos) && !Objects.equals(level.getFluidState(mcPos), targetFluidBefore);
        boolean neighborChanged = false;
        for (int i = 0; i < dirs.length; i++) {
            if (neighborsBefore[i] == null) continue;
            BlockPos np = mcPos.relative(dirs[i]);
            if (level.hasChunkAt(np)
                && (!level.getBlockState(np).equals(neighborsBefore[i])
                    || !Objects.equals(level.getFluidState(np), neighborFluidsBefore[i]))) {
                neighborChanged = true;
                break;
            }
        }
        CompoundTag beAfter = snapshotBlockEntityTag(level, mcPos);
        boolean beChanged = !Objects.equals(beBefore, beAfter);
        String fluidCapAfter = snapshotFluidHandler(level, mcPos, hitFace);
        boolean fluidTankChanged = !Objects.equals(fluidCapBefore, fluidCapAfter);
        PacketEvidenceBus.SlotItemSnapshot handAfter = PacketEvidenceBus.captureItemStack(-1, companion.getItemInHand(effectiveHand));
        boolean handChanged = !handAfter.equals(handBefore);
        boolean invChanged = snapshotInventoryFingerprint(companion) != invFpBefore;

        List<String> changes = new ArrayList<>(8);
        if (openedMenu) changes.add("opened_menu");
        if (blockChanged) changes.add("block_changed");
        if (fluidChanged) changes.add("fluid_changed");
        if (neighborChanged) changes.add("neighbor_changed");
        if (beChanged) changes.add("block_entity_changed");
        if (fluidTankChanged) changes.add("fluid_tank_changed");
        if (handChanged) changes.add("hand_changed");
        if (invChanged && !handChanged) changes.add("inventory_changed");
        return changes;
    }

    @Nullable
    private static String snapshotFluidHandler(ServerLevel level, BlockPos mcPos, @Nullable Direction side) {
        if (!level.hasChunkAt(mcPos)) {
            return null;
        }
        BlockEntity be = level.getBlockEntity(mcPos);
        if (be == null) {
            return null;
        }
        var opt = be.getCapability(ForgeCapabilities.FLUID_HANDLER, side).resolve();
        if (opt.isEmpty() && side != null) {
            opt = be.getCapability(ForgeCapabilities.FLUID_HANDLER, null).resolve();
        }
        if (opt.isEmpty()) {
            return null;
        }
        IFluidHandler handler = opt.get();
        StringBuilder sb = new StringBuilder();
        int tanks = handler.getTanks();
        sb.append(tanks);
        for (int i = 0; i < tanks; i++) {
            FluidStack fs = handler.getFluidInTank(i);
            var key = fs.isEmpty() ? null : ForgeRegistries.FLUIDS.getKey(fs.getFluid());
            sb.append('|').append(key == null ? "empty" : key).append(':').append(fs.getAmount());
        }
        return sb.toString();
    }

    private static long snapshotInventoryFingerprint(CompanionPlayer companion) {
        long h = 1125899906842597L;
        var inv = companion.getInventory();
        for (ItemStack st : inv.items) h = mixStack(h, st);
        h = 31L * h + 17L;
        for (ItemStack st : inv.offhand) h = mixStack(h, st);
        return h;
    }

    private static long mixStack(long h, @Nullable ItemStack st) {
        if (st == null || st.isEmpty()) return 31L * h;
        h = 31L * h + System.identityHashCode(st.getItem());
        h = 31L * h + st.getCount();
        h = 31L * h + st.getDamageValue();
        h = 31L * h + (st.hasTag() ? Objects.hashCode(st.getTag()) : 0);
        return h;
    }

    public static ActionResult selectHotbar(CompanionPlayer companion, int slot) {
        if (slot < 0 || slot > 8) {
            return new ActionResult(Status.FAILED, "Hotbar slot must be in 0..8 (got " + slot + ")", null, null);
        }
        if (companion.connection == null) {
            return new ActionResult(Status.FAILED, "Companion connection unavailable for select_hotbar", null, null);
        }
        companion.connection.handleSetCarriedItem(new ServerboundSetCarriedItemPacket(slot));
        if (companion.getInventory().selected != slot) {
            return new ActionResult(Status.FAILED, "Server rejected hotbar slot " + slot, null, null);
        }
        return new ActionResult(Status.OK, "Selected hotbar slot " + slot, null, null);
    }

    public static ActionResult useItem(
        ServerLevel level,
        CompanionPlayer companion,
        InteractionHand hand,
        BooleanSupplier isStoppedSupplier
    ) {
        if (isStoppedSupplier != null && isStoppedSupplier.getAsBoolean()) {
            return new ActionResult(Status.ABORTED, "Stopped before use_item", null, null);
        }
        ItemStack held = companion.getItemInHand(hand);
        if (held.isEmpty()) {
            return new ActionResult(Status.FAILED, "No item held in " + hand.name(), null, null);
        }
        PacketEvidenceBus.SlotItemSnapshot handBefore = PacketEvidenceBus.captureItemStack(-1, held);
        companion.swing(hand, true);
        InteractionResult result = companion.gameMode.useItem(companion, level, held, hand);
        companion.inventoryMenu.broadcastChanges();
        PacketEvidenceBus.SlotItemSnapshot handAfter = PacketEvidenceBus.captureItemStack(-1, companion.getItemInHand(hand));
        boolean handChanged = !handAfter.equals(handBefore);
        boolean startedUsing = companion.isUsingItem() && companion.getUsedItemHand() == hand;
        boolean consumed = result.consumesAction();
        List<String> changes = new ArrayList<>(3);
        if (startedUsing) changes.add("using_item");
        if (handChanged) changes.add("hand_changed");
        if (consumed) changes.add("consumed");
        if (changes.isEmpty()) {
            return new ActionResult(Status.FAILED, "useItem caused no effect (" + result + ")", null, null);
        }
        return new ActionResult(
            Status.COMPLETED_ACTION,
            "use_item verified (" + String.join(",", changes) + ") with " + hand.name(),
            null,
            null
        );
    }

    @Nullable
    private static CompoundTag snapshotBlockEntityTag(ServerLevel level, BlockPos mcPos) {
        if (!level.hasChunkAt(mcPos)) {
            return null;
        }
        BlockEntity be = level.getBlockEntity(mcPos);
        if (be == null) {
            return null;
        }
        return be.saveWithoutMetadata();
    }

    private static String blockIdOf(@Nullable BlockState state) {
        if (state == null) {
            return "minecraft:air";
        }
        var key = ForgeRegistries.BLOCKS.getKey(state.getBlock());
        return key == null ? "minecraft:air" : key.toString();
    }

    @Nullable
    static String checkLineOfSight(
        ServerLevel level,
        CompanionPlayer companion,
        Vec3 target,
        BlockPos allowedHitA,
        @Nullable BlockPos allowedHitB
    ) {
        return TargetReachPolicy.checkLineOfSight(level, companion, target, allowedHitA, allowedHitB);
    }
}
