package io.github.zhangshaozaici.geminiovo.interaction;

import io.github.zhangshaozaici.geminiovo.model.BlockChange;
import io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer;
import io.github.zhangshaozaici.geminiovo.evidence.PacketEvidenceBus;
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto;
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.EffectsState;
import io.github.zhangshaozaici.geminiovo.navigation.TerrainSnapshot;
import io.github.zhangshaozaici.geminiovo.perception.SpaceCheck;
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy;
import net.minecraft.core.BlockPos;
import net.minecraft.core.Direction;
import net.minecraft.nbt.CompoundTag;
import net.minecraft.network.protocol.game.ServerboundPlayerActionPacket;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.tags.FluidTags;
import net.minecraft.util.Mth;
import net.minecraft.world.InteractionHand;
import net.minecraft.world.InteractionResult;
import net.minecraft.world.entity.item.ItemEntity;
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
import net.minecraft.world.item.context.BlockPlaceContext;
import net.minecraft.world.level.ClipContext;
import net.minecraft.world.level.block.AbstractCauldronBlock;
import net.minecraft.world.level.block.LiquidBlockContainer;
import net.minecraft.world.level.block.entity.BlockEntity;
import net.minecraft.world.level.block.state.BlockState;
import net.minecraft.world.level.material.FluidState;
import net.minecraft.world.level.material.Fluids;
import net.minecraft.world.phys.BlockHitResult;
import net.minecraft.world.phys.AABB;
import net.minecraft.world.phys.Vec3;
import net.minecraftforge.common.ForgeHooks;
import net.minecraftforge.common.capabilities.ForgeCapabilities;
import net.minecraftforge.eventbus.api.Event;
import net.minecraftforge.fluids.FluidStack;
import net.minecraftforge.fluids.capability.IFluidHandler;
import net.minecraftforge.registries.ForgeRegistries;

import javax.annotation.Nullable;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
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
        private ItemStack pressedStack;
        private ItemStack initialStack;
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

    public record BreakTickResult(Status status, String detail, @Nullable BreakSession session,
                                  @Nullable BlockChange change) {
        public BreakTickResult(Status status, String detail, @Nullable BreakSession session) {
            this(status, detail, session, null);
        }
    }

    public record ActionResult(
        Status status,
        String detail,
        @Nullable String beforeBlockId,
        @Nullable String expectedAfterBlockId,
        boolean placedSideEffect,
        @Nullable BlockChange change,
        boolean rejectedUnchanged
    ) {
        public ActionResult(Status status, String detail, @Nullable String beforeBlockId,
                            @Nullable String expectedAfterBlockId, boolean placedSideEffect, @Nullable BlockChange change) {
            this(status, detail, beforeBlockId, expectedAfterBlockId, placedSideEffect, change, false);
        }

        public ActionResult withDetail(String text) {
            return new ActionResult(status, text, beforeBlockId, expectedAfterBlockId, placedSideEffect, change, rejectedUnchanged);
        }

        public ActionResult(Status status, String detail, @Nullable String beforeBlockId,
                            @Nullable String expectedAfterBlockId, boolean placedSideEffect) {
            this(status, detail, beforeBlockId, expectedAfterBlockId, placedSideEffect, null);
        }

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
        return new PrecheckResult(Status.OK, "", blockIdOf(state), "minecraft:air", state.toString());
    }

    /**
     * Unified tick-driven block breaking shared by direct break_block, harvest_blocks, and
     * navigation CLEAR_BLOCK. Owns live aim gating, swing cadence, crack progress, instant break,
     * abort on stop/replan/target-change/lost-sight, and BEFORE/AFTER verification in one place.
     */
    public static BreakTickResult breakBlockTick(
        ServerLevel level, CompanionPlayer companion, AccessPolicy accessPolicy, BlockPosDto pos,
        @Nullable Direction face, int remainingBreakBudget, BooleanSupplier isStoppedSupplier,
        @Nullable BreakSession existingSession, @Nullable TargetReachPolicy.HitCandidate aimHint,
        @Nullable String expectedBlockId,
        @Nullable BlockAim aim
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
            && (existingSession.initialHotbarSlot != currentHotbarSlot
                || existingSession.pressedStack != companion.getMainHandItem()
                || !ItemStack.matches(existingSession.initialStack, companion.getMainHandItem()))) {
            abortBlockBreak(companion, level, existingSession);
            return new BreakTickResult(Status.ABORTED,
                "Tool changed mid-break; inspect inventory and aim before starting a new break", null);
        }
        if (existingSession != null && existingSession.started && !existingSession.targetPos.equals(pos)) {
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
        // An aligned crosshair needs no new probe, especially during a held break.
        var liveLook = TargetReachPolicy.resolveLookHitLive(level, companion, TargetReachPolicy.ActionKind.BREAK,
            pos, null, lockedFace, MAX_INTERACT_REACH, ClipContext.Fluid.NONE, null, aim);
        if (!liveLook.reachable()) {
            var candidate = aimHint != null && pos.equals(aimHint.targetPos()) && existingSession == null
                ? aimHint : TargetReachPolicy.resolveLive(level, companion, TargetReachPolicy.ActionKind.BREAK,
                    pos, null, lockedFace, MAX_INTERACT_REACH, ClipContext.Fluid.NONE, null, null, aim);
            if (!candidate.reachable() || candidate.hitVec() == null) {
                if (existingSession != null && existingSession.started) abortBlockBreak(companion, level, existingSession);
                return new BreakTickResult(Status.FAILED, candidate.failureReason(), null);
            }
            companion.stepFacingToward(candidate.hitVec(), CompanionPlayer.FacingOwner.AIM);
            liveLook = TargetReachPolicy.resolveLookHitLive(level, companion, TargetReachPolicy.ActionKind.BREAK,
                pos, null, lockedFace, MAX_INTERACT_REACH, ClipContext.Fluid.NONE, null, aim);
        }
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
            session.pressedStack = companion.getMainHandItem();
            session.initialStack = session.pressedStack.copy();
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
                        "block_changed: " + currentBlockId + " -> " + blockIdOf(afterStart) + " at " + pos.key(), null,
                        BlockChange.capture(AccessPolicy.dimensionIdOf(level), pos, state, afterStart));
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
                "block_changed: " + currentBlockId + " -> " + blockIdOf(afterStop) + " at " + pos.key(), null,
                BlockChange.capture(AccessPolicy.dimensionIdOf(level), pos, state, afterStop));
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

    /** Cheap, non-geometric guards used before moving and again at the actual click. */
    @Nullable
    public static PrecheckResult placementDenial(
        ServerLevel level, AccessPolicy policy, BlockPosDto pos, int budget
    ) {
        if (budget <= 0) {
            return new PrecheckResult(Status.BUDGET_EXHAUSTED, "place_budget exhausted (remaining=" + budget + ")", null, null);
        }
        BlockPos mcPos = pos.toBlockPos();
        if (!level.hasChunkAt(mcPos)) {
            return new PrecheckResult(Status.FAILED, "Placement chunk is unloaded", null, null);
        }
        if (policy.checkContainerAccess(level, pos) != AccessPolicy.ContainerAccess.ALLOWED
            || policy.isBlockProtectedForModify(level, pos)) {
            return new PrecheckResult(Status.PROTECTION_DENIED, "Placement position " + pos.key() + " is protected", null, null);
        }
        var target = level.getBlockState(mcPos);
        if (!target.canBeReplaced()) {
            return new PrecheckResult(Status.FAILED, "Placement target occupied at " + pos.key()
                + ". Use a replaceable cell, or use_block to interact with the existing block",
                PacketEvidenceBus.blockIdOf(target), null);
        }
        return null;
    }

    @Nullable
    public static PrecheckResult spaceDenial(
        ServerLevel level, AccessPolicy policy, CompanionPlayer companion, BlockPosDto pos
    ) {
        var current = SpaceCheck.inspect(level, policy, companion, pos, true);
        if (current.usable()) return null;
        var status = "protected".equals(current.state()) || "unreadable".equals(current.state())
            ? Status.PROTECTION_DENIED : Status.FAILED;
        return new PrecheckResult(status, "Placement space: " + current.state(), null, null);
    }

    @Nullable
    public static PrecheckResult placementHandDenial(ItemStack held, InteractionHand hand, @Nullable String expectedItemId) {
        if (held.isEmpty() || !(held.getItem() instanceof BlockItem)) {
            return new PrecheckResult(Status.FAILED, "No BlockItem held in " + hand.name(), null, null);
        }
        if (expectedItemId != null && !expectedItemId.isBlank() && !expectedItemId.equals(PacketEvidenceBus.itemIdOf(held))) {
            return new PrecheckResult(Status.FAILED, "Held item does not match requested " + expectedItemId, null, null);
        }
        return null;
    }

    private static PlacePlan planPlace(
        ServerLevel level, CompanionPlayer companion, AccessPolicy accessPolicy, BlockPosDto placePos,
        @Nullable Direction face, InteractionHand hand, int remainingPlaceBudget, @Nullable String expectedItemId,
        @Nullable TargetReachPolicy.HitCandidate verifiedLookHit
    ) {
        PrecheckResult denial = placementDenial(level, accessPolicy, placePos, remainingPlaceBudget);
        if (denial != null) return new PlacePlan(denial, null);
        ItemStack held = companion.getItemInHand(hand);
        denial = placementHandDenial(held, hand, expectedItemId);
        if (denial != null) return new PlacePlan(denial, null);
        BlockItem blockItem = (BlockItem) held.getItem();
        BlockPos mcPos = placePos.toBlockPos();
        String dimId = AccessPolicy.dimensionIdOf(level);
        AccessPolicy.ContainerAccess placeAccess = AccessPolicy.ContainerAccess.ALLOWED;
        BlockPosDto explicitSupport = face != null ? BlockPosDto.from(mcPos.relative(face.getOpposite())) : null;
        // Navigation can change the selected hand after its initial check. Recast from the actual eye,
        // never promote an outline probe to a click just because no verified hit was supplied.
        var candidate = verifiedLookHit != null ? verifiedLookHit : TargetReachPolicy.resolveLookHitLive(
            level, companion, TargetReachPolicy.ActionKind.PLACE, placePos, explicitSupport, face,
            MAX_INTERACT_REACH, ClipContext.Fluid.NONE, null);
        if (!candidate.reachable() || candidate.supportPos() == null || candidate.toBlockHitResult() == null) {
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
        if (!placePos.equals(BlockPosDto.from(chosenSupport.toBlockPos().relative(candidate.face())))
            || (face != null && candidate.face() != face)) {
            return new PlacePlan(new PrecheckResult(Status.FAILED, "Support hit does not match placement target", null, null), null);
        }
        BlockState placeState = level.getBlockState(mcPos);
        String beforeBlockId = blockIdOf(placeState);
        String expectedAfterBlockId = blockIdOf(blockItem.getBlock().defaultBlockState());
        return new PlacePlan(new PrecheckResult(Status.OK, "", beforeBlockId, expectedAfterBlockId, placeState.toString()), candidate);
    }

    @Nullable
    static String stateMismatch(@Nullable BlockState state, Map<String,String> expected) {
        if (state == null) return "no native placement state";
        for (var entry : expected.entrySet()) {
            var property = state.getBlock().getStateDefinition().getProperty(entry.getKey());
            if (property == null || property.getValue(entry.getValue()).filter(v -> v.equals(state.getValue(property))).isEmpty())
                return "expected " + entry.getKey() + "=" + entry.getValue() + ", got " + state;
        }
        return null;
    }

    // A sided success often returns CONSUME on a server. Sustained use owns its own arm pose.
    static void swingAfterUse(CompanionPlayer player, InteractionHand hand, InteractionResult result) {
        if (result.shouldSwing() || (result == InteractionResult.CONSUME && !player.isUsingItem())) player.swing(hand, true);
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
            level, companion, accessPolicy, placePos, face, hand, remainingPlaceBudget, expectedItemId, null, Map.of(), true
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
        @Nullable TargetReachPolicy.HitCandidate verifiedLookHit,
        Map<String,String> expected, boolean autoSecondaryUse
    ) {
        return placeBlockWithHit(level, companion, accessPolicy, placePos, face, hand, remainingPlaceBudget,
            expectedItemId, verifiedLookHit, expected, autoSecondaryUse, false);
    }

    public static ActionResult placeBlockWithHit(
        ServerLevel level, CompanionPlayer companion, AccessPolicy accessPolicy, BlockPosDto placePos,
        @Nullable Direction face, InteractionHand hand, int remainingPlaceBudget, @Nullable String expectedItemId,
        @Nullable TargetReachPolicy.HitCandidate verifiedLookHit, Map<String,String> expected,
        boolean autoSecondaryUse, boolean requireSpace
    ) {
        PlacePlan plan = planPlace(level, companion, accessPolicy, placePos, face, hand,
            remainingPlaceBudget, expectedItemId, verifiedLookHit);
        PrecheckResult check = plan.precheck();
        TargetReachPolicy.HitCandidate candidate = plan.candidate();
        if (!check.allowed() || candidate == null) {
            return new ActionResult(check.status(), check.detail(), null, null);
        }
        BlockHitResult hit = candidate.toBlockHitResult();
        if (hit == null) {
            return new ActionResult(Status.FAILED, candidate.failureReason(), null, null);
        }
        BlockPos mcPos = placePos.toBlockPos();
        BlockState beforeState = level.getBlockState(mcPos);
        ItemStack held = companion.getItemInHand(hand);
        PacketEvidenceBus.SlotItemSnapshot handBefore = PacketEvidenceBus.captureItemStack(-1, held);

        InteractionResult result;
        boolean wasSneaking = companion.isShiftKeyDown();
        AbstractContainerMenu previousMenu = companion.containerMenu;
        try {
            if (autoSecondaryUse) companion.setShiftKeyDown(true);
            if (requireSpace || !expected.isEmpty()) {
                BlockItem item = (BlockItem) held.getItem();
                BlockPlaceContext context = item.updatePlacementContext(new BlockPlaceContext(companion, hand, held, hit));
                if (context == null || !context.getClickedPos().equals(mcPos))
                    return new ActionResult(Status.FAILED, "Native placement would redirect the requested position", null, null);
                BlockState preview = item.getBlock().getStateForPlacement(context);
                String mismatch = stateMismatch(preview, expected);
                if (mismatch != null) return new ActionResult(Status.FAILED, "Placement preview: " + mismatch, null, null);
            }
            if (requireSpace) {
                var denied = spaceDenial(level, accessPolicy, companion, placePos);
                if (denied != null) return new ActionResult(denied.status(), denied.detail(), null, null);
            }
            result = companion.gameMode.useItemOn(companion, level, held, hand, hit);
        } finally {
            companion.setShiftKeyDown(wasSneaking);
        }
        swingAfterUse(companion, hand, result);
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
        if (!expected.isEmpty() && (blockChanged || handChanged)) {
            String mismatch = stateMismatch(afterState, expected);
            if (mismatch != null || !blockIdOf(afterState).equals(check.expectedAfterBlockId())) {
                return new ActionResult(Status.UNKNOWN_EFFECT, "Placement changed world or hand but failed verification: "
                    + (mismatch != null ? mismatch : blockIdOf(afterState)), check.beforeBlockId(), blockIdOf(afterState), true);
            }
        }
        if (placedExpected) {
            return new ActionResult(
                Status.COMPLETED_ACTION,
                "place_block verified: "
                    + blockIdOf(beforeState) + " -> " + blockIdOf(afterState) + " at " + placePos.key(),
                check.beforeBlockId(),
                blockIdOf(afterState),
                blockChanged || handChanged,
                BlockChange.capture(AccessPolicy.dimensionIdOf(level), placePos, beforeState, afterState)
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
            && (held.getUseDuration() > 0 || held.getCapability(ForgeCapabilities.FLUID_HANDLER_ITEM).isPresent());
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
        TargetReachPolicy.HitCandidate candidate = verifiedLookHit;
        if (candidate == null || !candidate.reachable() || candidate.face() == null || candidate.toBlockHitResult() == null
            || !candidate.hitBlockPos().equals(mcPos) || (face != null && face != candidate.face())) {
            return new UseBlockPlan(new PrecheckResult(Status.FAILED, "No matching live use_block hit", null, null), null);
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
        @Nullable InteractionHand hand,
        int remainingPlaceBudget
    ) {
        InteractionHand active = hand == null ? InteractionHand.MAIN_HAND : hand;
        var kind = TargetReachPolicy.ActionKind.USE_BLOCK;
        var fluid = TargetReachPolicy.fluidModeForHeldItem(companion.getItemInHand(active), kind);
        var actual = TargetReachPolicy.resolveLookHitLive(level, companion, kind, pos, null, face, MAX_INTERACT_REACH, fluid, null);
        if (!actual.reachable()) return new ActionResult(Status.FAILED, actual.failureReason(), null, null);
        return useBlockWithHit(level, companion, accessPolicy, pos, face, active, remainingPlaceBudget, actual);
    }

    /**
     * A tap uses the Forge START hook and the native attack callback, without arming
     * ServerPlayerGameMode's multi-tick destroy progress. STOP would finish mining or
     * schedule a delayed break, so release the Forge input with ABORT instead.
     */
    public static ActionResult leftClickBlock(
        ServerLevel level, CompanionPlayer player, AccessPolicy policy, BlockPosDto pos, Direction face,
        @Nullable BlockAim aim, int breakBudget, BooleanSupplier current
    ) {
        BlockPos target = pos.toBlockPos();
        if (!level.hasChunkAt(target) || policy.isBlockProtectedForModify(level, pos)
            || policy.checkContainerAccess(level, pos) != AccessPolicy.ContainerAccess.ALLOWED
            || !level.mayInteract(player, target)
            || player.blockActionRestricted(level, target, player.gameMode.getGameModeForPlayer())) {
            return new ActionResult(Status.PROTECTION_DENIED, "Left click denied at " + pos.key(), null, null);
        }
        BlockState before = level.getBlockState(target);
        String id = blockIdOf(before);
        boolean instant = player.gameMode.isCreative() || before.getDestroyProgress(player, level, target) >= 1.0F;
        if (instant && breakBudget <= 0) {
            return new ActionResult(Status.BUDGET_EXHAUSTED, "Instant break requires break_budget", id, null);
        }
        if (instant && wouldBreakRemoveOwnSupport(level, player, target)) {
            return new ActionResult(Status.FAILED, "Instant break would remove companion footing", id, null);
        }
        BooleanSupplier onTarget = () -> level.hasChunkAt(target) && player.serverLevel() == level
            && !player.isRemoved() && !player.isUsingItem() && player.containerMenu == player.inventoryMenu
            && player.inventoryMenu.getCarried().isEmpty() && current.getAsBoolean()
            && !policy.isBlockProtectedForModify(level, pos)
            && policy.checkContainerAccess(level, pos) == AccessPolicy.ContainerAccess.ALLOWED
            && level.mayInteract(player, target)
            && !player.blockActionRestricted(level, target, player.gameMode.getGameModeForPlayer())
            && player.canReach(target, 0.0D)
            && TargetReachPolicy.resolveLookHitLive(level, player, TargetReachPolicy.ActionKind.BREAK,
                pos, null, face, MAX_INTERACT_REACH, ClipContext.Fluid.NONE, null, aim).reachable();
        if (before.isAir() || !onTarget.getAsBoolean()) {
            return new ActionResult(Status.ABORTED, "Left click lost its target or hand", id, null);
        }
        CompoundTag data = snapshotBlockEntityTag(level, target);
        long inventory = snapshotInventoryFingerprint(player);
        AbstractContainerMenu menu = player.containerMenu;
        AABB dropArea = new AABB(target).inflate(0.6);
        List<ItemEntity> drops = level.getEntitiesOfClass(ItemEntity.class, dropArea);
        boolean accepted = false;
        boolean destroyed = false;
        player.swing(InteractionHand.MAIN_HAND, true);
        try {
            var start = ForgeHooks.onLeftClickBlock(player, target, face, ServerboundPlayerActionPacket.Action.START_DESTROY_BLOCK);
            if (!start.isCanceled() && start.getResult() != Event.Result.DENY && start.getUseBlock() != Event.Result.DENY
                && onTarget.getAsBoolean()) {
                if (!player.gameMode.isCreative()) before.attack(level, target, player);
                accepted = !instant;
                // A Forge listener or attack can replace the block, hand or native permission.
                // Never apply the original mining decision to the new situation.
                if (instant && level.hasChunkAt(target)
                    && (player.gameMode.isCreative() || before.getDestroyProgress(player, level, target) >= 1.0F)
                    && onTarget.getAsBoolean() && !wouldBreakRemoveOwnSupport(level, player, target)) {
                    destroyed = player.gameMode.destroyBlock(target);
                }
            }
        } finally {
            if (!destroyed) {
                ForgeHooks.onLeftClickBlock(player, target, face, ServerboundPlayerActionPacket.Action.ABORT_DESTROY_BLOCK);
            }
        }
        player.inventoryMenu.broadcastChanges();
        if (!level.hasChunkAt(target)) {
            return new ActionResult(Status.UNKNOWN_EFFECT, "Chunk unloaded after left click", id, null);
        }
        BlockState after = level.getBlockState(target);
        // A listener may consume the tap and cancel mining after changing a block entity or the player's inventory.
        List<String> changes = new ArrayList<>();
        if (!after.equals(before)) changes.add("block_changed");
        if (!Objects.equals(data, snapshotBlockEntityTag(level, target))) changes.add("block_entity_changed");
        if (inventory != snapshotInventoryFingerprint(player)) changes.add("inventory_changed");
        if (menu != player.containerMenu) changes.add("opened_menu");
        if (hasNewDrop(level, dropArea, drops)) changes.add("item_spawned");
        if (!changes.isEmpty()) {
            return new ActionResult(Status.COMPLETED_ACTION,
                "Left click verified (" + String.join(",", changes) + ") at " + pos.key(), id, null, false,
                after.equals(before) ? null : BlockChange.capture(AccessPolicy.dimensionIdOf(level), pos, before, after));
        }
        return new ActionResult(accepted ? Status.OK : Status.FAILED,
            accepted ? "Left click released without a visible change" : "Left click interrupted or denied", id, null);
    }

    public static ActionResult useBlockWithHit(
        ServerLevel level, CompanionPlayer companion, AccessPolicy accessPolicy, BlockPosDto pos,
        @Nullable Direction face, @Nullable InteractionHand hand, int remainingPlaceBudget,
        @Nullable TargetReachPolicy.HitCandidate verifiedLookHit
    ) {
        return useBlockWithHit(level, companion, accessPolicy, pos, face, hand, remainingPlaceBudget, verifiedLookHit, null);
    }

    public static ActionResult useBlockWithHit(
        ServerLevel level,
        CompanionPlayer companion,
        AccessPolicy accessPolicy,
        BlockPosDto pos,
        @Nullable Direction face,
        @Nullable InteractionHand hand,
        int remainingPlaceBudget,
        @Nullable TargetReachPolicy.HitCandidate verifiedLookHit,
        @Nullable PacketEvidenceBus.SlotItemSnapshot expectedHand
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
        long invFpBefore = snapshotInventoryFingerprint(companion);
        AbstractContainerMenu menuBefore = companion.containerMenu;
        int containerIdBefore = menuBefore != null ? menuBefore.containerId : -1;
        boolean mayPlace = mayPlaceOrModifyAdjacent(held);
        boolean canFallbackToItemUse = needsItemUseFallback(held);

        // A synchronous block callback can eject an item without consuming the click or
        // changing the block. Compare only entities on/next to this block, before any fallback.
        AABB dropArea = new AABB(mcPos).inflate(0.6);
        List<ItemEntity> dropsBefore = level.getEntitiesOfClass(ItemEntity.class, dropArea);

        PacketEvidenceBus.SlotItemSnapshot handBefore = PacketEvidenceBus.captureItemStack(-1, held);
        if (expectedHand != null && (!expectedHand.equals(handBefore) || held != companion.getItemInHand(effectiveHand))) {
            return new ActionResult(Status.FAILED, "Hand changed before use_block", check.beforeBlockId(), null);
        }
        InteractionResult result = companion.gameMode.useItemOn(companion, level, held, effectiveHand, hit);
        boolean rejected = result == InteractionResult.FAIL;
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

        if (changes.isEmpty() && hasNewDrop(level, dropArea, dropsBefore)) changes.add("item_spawned");

        // PASS can itself start native use. Never press a second time after that transition.
        if (changes.isEmpty() && !companion.isUsingItem() && result == InteractionResult.PASS && canFallbackToItemUse) {
            ItemStack currentHeld = companion.getItemInHand(effectiveHand);
            if (!companion.isRemoved() && currentHeld == held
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
                if (changes.isEmpty() && hasNewDrop(level, dropArea, dropsBefore)) changes.add("item_spawned");
            }
        }

        swingAfterUse(companion, effectiveHand, result);
        if (!level.hasChunkAt(mcPos)) {
            return new ActionResult(
                Status.UNKNOWN_EFFECT,
                "Chunk unloaded after use_block at " + pos.key() + "; effect unknown",
                check.beforeBlockId(),
                null
            );
        }
        if (changes.isEmpty() && (result.consumesAction() || companion.isUsingItem())) {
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
            // A click can place next to the hit cell. Inventory/menu changes alone have no block evidence.
            BlockChange change = null;
            if (placedSideEffect && placedAtAdjacent && level.hasChunkAt(adjPos)) {
                change = BlockChange.capture(AccessPolicy.dimensionIdOf(level), BlockPosDto.from(adjPos),
                    adjBefore, level.getBlockState(adjPos));
            } else if (!level.getBlockState(mcPos).equals(targetBefore)) {
                change = BlockChange.capture(AccessPolicy.dimensionIdOf(level), pos,
                    targetBefore, level.getBlockState(mcPos));
            }
            return new ActionResult(
                Status.COMPLETED_ACTION,
                "use_block verified (" + String.join(",", changes) + ") at " + pos.key(),
                check.beforeBlockId(),
                null,
                placedSideEffect,
                change
            );
        }
        // PASS (even with a later failed air-use), acceptance and incomplete reads never authorize another click.
        boolean complete = !targetBefore.hasBlockEntity() || beBefore != null;
        for (int i = 0; i < dirs.length && complete; i++) {
            complete = neighborsBefore[i] != null && level.hasChunkAt(mcPos.relative(dirs[i]));
        }
        return new ActionResult(Status.FAILED, "useItemOn caused no change at " + pos.key() + " (" + result + ")",
            check.beforeBlockId(), null, placedSideEffect, null, rejected && complete && !placedSideEffect
                && !companion.isUsingItem() && held == companion.getItemInHand(effectiveHand)
                && companion.containerMenu == companion.inventoryMenu && companion.inventoryMenu.getCarried().isEmpty());
    }

    private static boolean hasNewDrop(ServerLevel level, AABB area, List<ItemEntity> before) {
        // Both reads surround a single call on the server thread. Never count a later
        // pickup, an old drop, or the size of this stack as delivery or inventory gain.
        return !level.getEntitiesOfClass(ItemEntity.class, area,
            e -> e.isAlive() && !e.getItem().isEmpty() && e.tickCount == 0 && !before.contains(e)).isEmpty();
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
        var inventory = companion.getInventory();
        ItemStack expected = inventory.getItem(slot).copy();
        if (inventory.selected != slot && companion.getUsedItemHand() == InteractionHand.MAIN_HAND) {
            companion.stopUsingItem();
        }
        inventory.selected = slot;
        companion.resetLastActionTime();
        if (inventory.selected != slot || !ItemStack.matches(expected, companion.getMainHandItem())) {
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
        InteractionResult result = companion.gameMode.useItem(companion, level, held, hand);
        swingAfterUse(companion, hand, result);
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
