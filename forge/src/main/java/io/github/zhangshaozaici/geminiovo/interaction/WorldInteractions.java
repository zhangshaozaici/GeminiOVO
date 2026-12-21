package io.github.zhangshaozaici.geminiovo.interaction;

import io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer;
import io.github.zhangshaozaici.geminiovo.evidence.PacketEvidenceBus;
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto;
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy;
import net.minecraft.core.BlockPos;
import net.minecraft.core.Direction;
import net.minecraft.nbt.CompoundTag;
import net.minecraft.network.protocol.game.ServerboundPlayerActionPacket;
import net.minecraft.network.protocol.game.ServerboundSetCarriedItemPacket;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.world.InteractionHand;
import net.minecraft.world.InteractionResult;
import net.minecraft.world.inventory.AbstractContainerMenu;
import net.minecraft.world.item.BlockItem;
import net.minecraft.world.item.BucketItem;
import net.minecraft.world.item.FireChargeItem;
import net.minecraft.world.item.FlintAndSteelItem;
import net.minecraft.world.item.Item;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.level.ClipContext;
import net.minecraft.world.level.block.entity.BlockEntity;
import net.minecraft.world.level.block.state.BlockState;
import net.minecraft.world.level.material.Fluids;
import net.minecraft.world.phys.BlockHitResult;
import net.minecraft.world.phys.Vec3;
import net.minecraftforge.registries.ForgeRegistries;

import javax.annotation.Nullable;
import java.util.ArrayList;
import java.util.List;
import java.util.Objects;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.function.BooleanSupplier;

/**
 * Performs genuine Minecraft world and hand interactions strictly through
 * vanilla ServerPlayerGameMode and ServerGamePacketListenerImpl, verifying
 * effects synchronously via BEFORE vs AFTER ServerLevel state snapshots.
 * Never mutates blocks directly or fabricates inbound sync packets.
 */
public final class WorldInteractions {

    public static final double MAX_INTERACT_REACH = TargetReachPolicy.DEFAULT_BLOCK_REACH;
    private static final AtomicInteger ACTION_SEQ = new AtomicInteger(1);

    private record PlacePlan(PrecheckResult precheck, @Nullable TargetReachPolicy.HitCandidate candidate) {}
    private record UseBlockPlan(PrecheckResult precheck, @Nullable TargetReachPolicy.HitCandidate candidate) {}

    public enum Status {
        OK,
        IN_PROGRESS,
        COMPLETED_ACTION,
        PROTECTION_DENIED,
        BUDGET_EXHAUSTED,
        ABORTED,
        FAILED
    }

    public static final class BreakSession {
        public final BlockPosDto targetPos;
        public final Direction face;
        public final String initialBlockId;
        public final int sequence;
        public float progress;
        public boolean started;

        public BreakSession(BlockPosDto targetPos, Direction face, String initialBlockId, int sequence) {
            this.targetPos = targetPos;
            this.face = face;
            this.initialBlockId = initialBlockId;
            this.sequence = sequence;
            this.progress = 0.0F;
            this.started = false;
        }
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
     * Synchronously breaks a single block via vanilla ServerPlayerGameMode.destroyBlock
     * and verifies the result via BEFORE vs AFTER BlockState comparison.
     */
    public static ActionResult breakBlock(
        ServerLevel level,
        CompanionPlayer companion,
        AccessPolicy accessPolicy,
        BlockPosDto pos,
        @Nullable Direction face,
        int remainingBreakBudget
    ) {
        PrecheckResult pre = checkBreakPreconditions(level, companion, accessPolicy, pos, face, remainingBreakBudget);
        if (!pre.allowed()) {
            return new ActionResult(pre.status(), pre.detail(), pre.beforeBlockId(), pre.expectedAfterBlockId());
        }
        BlockPos mcPos = pos.toBlockPos();
        TargetReachPolicy.HitCandidate candidate = TargetReachPolicy.resolveLive(
            level, companion, TargetReachPolicy.ActionKind.BREAK, pos, null, face,
            MAX_INTERACT_REACH, ClipContext.Fluid.NONE, null
        );
        Vec3 aimPoint = (candidate.toBlockHitResult() != null)
            ? candidate.toBlockHitResult().getLocation()
            : Vec3.atCenterOf(mcPos);
        companion.stepFacingToward(aimPoint, CompanionPlayer.FacingOwner.AIM);
        companion.swing(InteractionHand.MAIN_HAND, true);

        BlockState before = level.getBlockState(mcPos);
        String beforeId = blockIdOf(before);
        boolean destroyed = companion.gameMode.destroyBlock(mcPos);
        companion.inventoryMenu.broadcastChanges();
        BlockState after = level.hasChunkAt(mcPos) ? level.getBlockState(mcPos) : before;
        String afterId = blockIdOf(after);
        if (!after.equals(before)) {
            return new ActionResult(
                Status.COMPLETED_ACTION,
                "block_changed: " + beforeId + " -> " + afterId + " at " + pos.key(),
                beforeId,
                afterId
            );
        }
        return new ActionResult(
            Status.FAILED,
            "destroyBlock caused no change on " + beforeId + " at " + pos.key() + " (returned=" + destroyed + ")",
            beforeId,
            "minecraft:air"
        );
    }

    public static BreakTickResult breakBlockTick(
        ServerLevel level,
        CompanionPlayer companion,
        AccessPolicy accessPolicy,
        BlockPosDto pos,
        Direction face,
        int remainingBreakBudget,
        BooleanSupplier isStoppedSupplier,
        @Nullable BreakSession existingSession
    ) {
        if (isStoppedSupplier != null && isStoppedSupplier.getAsBoolean()) {
            if (existingSession != null && existingSession.started) {
                abortBlockBreak(companion, level, existingSession);
            }
            return new BreakTickResult(Status.ABORTED, "Stopped before block break tick", null);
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
        Direction lockedFace = existingSession != null ? existingSession.face : face;
        TargetReachPolicy.HitCandidate candidate = TargetReachPolicy.resolveLive(
            level, companion, TargetReachPolicy.ActionKind.BREAK, pos, null, lockedFace,
            MAX_INTERACT_REACH, ClipContext.Fluid.NONE, null
        );
        if (!candidate.reachable() || candidate.face() == null) {
            if (existingSession != null && existingSession.started) {
                abortBlockBreak(companion, level, existingSession);
            }
            return new BreakTickResult(Status.FAILED, candidate.failureReason(), null);
        }
        Direction effectiveFace = candidate.face();

        BlockState state = level.getBlockState(mcPos);
        String currentBlockId = blockIdOf(state);

        if (existingSession == null || !existingSession.started) {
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
            companion.stepFacingToward(candidate.toBlockHitResult() != null ? candidate.toBlockHitResult().getLocation() : Vec3.atCenterOf(mcPos), CompanionPlayer.FacingOwner.AIM);
            companion.swing(InteractionHand.MAIN_HAND, true);
            int seq = ACTION_SEQ.getAndIncrement();
            BreakSession session = new BreakSession(pos, effectiveFace, currentBlockId, seq);
            companion.gameMode.handleBlockBreakAction(
                mcPos,
                ServerboundPlayerActionPacket.Action.START_DESTROY_BLOCK,
                effectiveFace,
                level.getMaxBuildHeight(),
                seq
            );
            session.started = true;
            session.progress = speed;

            if (speed >= 1.0F) {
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
        companion.stepFacingToward(candidate.toBlockHitResult() != null ? candidate.toBlockHitResult().getLocation() : Vec3.atCenterOf(mcPos), CompanionPlayer.FacingOwner.AIM);
        // ServerPlayer.tick() already calls gameMode.tick() every tick; never double-tick here.
        existingSession.progress += speed;
        if (existingSession.progress < 1.0F) {
            return new BreakTickResult(
                Status.IN_PROGRESS,
                "Breaking " + currentBlockId + " (" + String.format("%.2f", existingSession.progress) + ")",
                existingSession
            );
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
        BlockState afterStop = level.hasChunkAt(mcPos) ? level.getBlockState(mcPos) : state;
        if (!afterStop.equals(state)) {
            return new BreakTickResult(Status.COMPLETED_ACTION,
                "block_changed: " + currentBlockId + " -> " + blockIdOf(afterStop) + " at " + pos.key(), null);
        }
        return new BreakTickResult(Status.FAILED,
            "STOP_DESTROY_BLOCK caused no change on " + currentBlockId + " at " + pos.key(), null);
    }

    public static void abortBlockBreak(CompanionPlayer companion, ServerLevel level, @Nullable BreakSession session) {
        if (companion == null || level == null || session == null || !session.started) {
            return;
        }
        session.started = false;
        companion.gameMode.handleBlockBreakAction(
            session.targetPos.toBlockPos(),
            ServerboundPlayerActionPacket.Action.ABORT_DESTROY_BLOCK,
            session.face,
            level.getMaxBuildHeight(),
            session.sequence
        );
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
        PlacePlan plan = planPlace(
            level, companion, accessPolicy, placePos, face, hand, remainingPlaceBudget, expectedItemId
        );
        PrecheckResult check = plan.precheck();
        if (!check.allowed() || plan.candidate() == null) {
            return new ActionResult(check.status(), check.detail(), null, null);
        }
        BlockHitResult hit = plan.candidate().toBlockHitResult();
        if (hit == null) {
            return new ActionResult(Status.FAILED, plan.candidate().failureReason(), null, null);
        }
        BlockPos mcPos = placePos.toBlockPos();
        BlockState beforeState = level.getBlockState(mcPos);
        ItemStack held = companion.getItemInHand(hand);
        PacketEvidenceBus.SlotItemSnapshot handBefore = PacketEvidenceBus.captureItemStack(-1, held);

        companion.stepFacingToward(hit.getLocation(), CompanionPlayer.FacingOwner.AIM);
        companion.swing(hand, true);
        InteractionResult result = companion.gameMode.useItemOn(companion, level, held, hand, hit);
        companion.inventoryMenu.broadcastChanges();

        BlockState afterState = level.hasChunkAt(mcPos) ? level.getBlockState(mcPos) : beforeState;
        PacketEvidenceBus.SlotItemSnapshot handAfter = PacketEvidenceBus.captureItemStack(-1, companion.getItemInHand(hand));
        boolean blockChanged = !afterState.equals(beforeState);
        boolean handChanged = !handAfter.equals(handBefore);
        boolean consumed = result.consumesAction();

        List<String> changes = new ArrayList<>(3);
        if (blockChanged) changes.add("block_changed");
        if (handChanged) changes.add("hand_changed");
        if (consumed) changes.add("consumed");

        if (!changes.isEmpty()) {
            return new ActionResult(
                Status.COMPLETED_ACTION,
                "place_block verified (" + String.join(",", changes) + "): "
                    + blockIdOf(beforeState) + " -> " + blockIdOf(afterState) + " at " + placePos.key(),
                check.beforeBlockId(),
                check.expectedAfterBlockId(),
                blockChanged || handChanged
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

    public static boolean canUseBlockPlaceAdjacent(
        boolean mayPlaceItem,
        boolean isPureInteractTarget,
        boolean secondaryUseActive
    ) {
        return mayPlaceItem && (secondaryUseActive || !isPureInteractTarget);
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
        return planUseBlock(level, companion, accessPolicy, pos, face, hand, remainingPlaceBudget).precheck();
    }

    private static UseBlockPlan planUseBlock(
        ServerLevel level,
        CompanionPlayer companion,
        AccessPolicy accessPolicy,
        BlockPosDto pos,
        @Nullable Direction face,
        @Nullable InteractionHand hand,
        int remainingPlaceBudget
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
        TargetReachPolicy.HitCandidate candidate = TargetReachPolicy.resolveLive(
            level, companion, TargetReachPolicy.ActionKind.USE_BLOCK, pos, null, face,
            MAX_INTERACT_REACH, ClipContext.Fluid.NONE, null
        );
        if (!candidate.reachable() || candidate.face() == null || candidate.toBlockHitResult() == null) {
            return new UseBlockPlan(new PrecheckResult(Status.FAILED, candidate.failureReason(), null, null), null);
        }
        Direction hitFace = candidate.face();
        InteractionHand effectiveHand = hand == null ? InteractionHand.MAIN_HAND : hand;
        BlockState targetState = level.getBlockState(mcPos);
        ItemStack held = companion.getItemInHand(effectiveHand);
        // Only pre-guard adjacent placement when sneaking forces placement; otherwise inspect
        // real pre/post adjacent block diff after useItemOn so modded blocks are never pre-tainted.
        if (mayPlaceOrModifyAdjacent(held) && companion.isSecondaryUseActive()) {
            BlockPos adjPos = candidate.placePos() != null ? candidate.placePos().toBlockPos() : mcPos.relative(hitFace);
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
        InteractionHand effectiveHand = hand == null ? InteractionHand.MAIN_HAND : hand;
        UseBlockPlan plan = planUseBlock(
            level, companion, accessPolicy, pos, face, effectiveHand, remainingPlaceBudget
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
        BlockState[] neighborsBefore = new BlockState[dirs.length];
        for (int i = 0; i < dirs.length; i++) {
            BlockPos np = mcPos.relative(dirs[i]);
            neighborsBefore[i] = level.hasChunkAt(np) ? level.getBlockState(np) : null;
        }
        CompoundTag beBefore = snapshotBlockEntityTag(level, mcPos);
        BlockPos adjPos = plan.candidate().placePos() != null ? plan.candidate().placePos().toBlockPos() : mcPos.relative(hitFace);
        BlockState adjBefore = level.hasChunkAt(adjPos) ? level.getBlockState(adjPos) : null;
        ItemStack held = companion.getItemInHand(effectiveHand);
        PacketEvidenceBus.SlotItemSnapshot handBefore = PacketEvidenceBus.captureItemStack(-1, held);
        AbstractContainerMenu menuBefore = companion.containerMenu;
        int containerIdBefore = menuBefore != null ? menuBefore.containerId : -1;
        boolean mayPlace = mayPlaceOrModifyAdjacent(held);

        companion.stepFacingToward(hit.getLocation(), CompanionPlayer.FacingOwner.AIM);
        companion.swing(effectiveHand, true);
        InteractionResult result = companion.gameMode.useItemOn(companion, level, held, effectiveHand, hit);
        companion.inventoryMenu.broadcastChanges();
        if (companion.containerMenu != null) {
            companion.containerMenu.broadcastChanges();
        }

        boolean openedMenu = companion.containerMenu != menuBefore
            || (companion.containerMenu != null && companion.containerMenu.containerId != containerIdBefore);
        boolean blockChanged = level.hasChunkAt(mcPos) && !level.getBlockState(mcPos).equals(targetBefore);
        boolean neighborChanged = false;
        for (int i = 0; i < dirs.length; i++) {
            if (neighborsBefore[i] == null) continue;
            BlockPos np = mcPos.relative(dirs[i]);
            if (level.hasChunkAt(np) && !level.getBlockState(np).equals(neighborsBefore[i])) {
                neighborChanged = true;
                break;
            }
        }
        CompoundTag beAfter = snapshotBlockEntityTag(level, mcPos);
        boolean beChanged = !Objects.equals(beBefore, beAfter);
        PacketEvidenceBus.SlotItemSnapshot handAfter = PacketEvidenceBus.captureItemStack(-1, companion.getItemInHand(effectiveHand));
        boolean handChanged = !handAfter.equals(handBefore);
        boolean consumed = result.consumesAction();

        boolean placedAtAdjacent = adjBefore != null && level.hasChunkAt(adjPos)
            && !level.getBlockState(adjPos).equals(adjBefore);
        boolean replacedTarget = level.hasChunkAt(mcPos)
            && !blockIdOf(level.getBlockState(mcPos)).equals(blockIdOf(targetBefore));
        boolean placedSideEffect = placedAtAdjacent || (mayPlace && replacedTarget);

        List<String> changes = new ArrayList<>(6);
        if (openedMenu) changes.add("opened_menu");
        if (blockChanged) changes.add("block_changed");
        if (neighborChanged) changes.add("neighbor_changed");
        if (beChanged) changes.add("block_entity_changed");
        if (handChanged) changes.add("hand_changed");
        if (consumed) changes.add("consumed");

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
        boolean startedUsing = companion.isUsingItem();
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
