package io.github.zhangshaozaici.geminiovo.navigation;

import io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer;
import io.github.zhangshaozaici.geminiovo.evidence.OperationJournal;
import io.github.zhangshaozaici.geminiovo.interaction.BlockWriteRunner;
import io.github.zhangshaozaici.geminiovo.interaction.TargetReachPolicy;
import io.github.zhangshaozaici.geminiovo.interaction.WorldInteractions;
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto;
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.EffectsState;
import io.github.zhangshaozaici.geminiovo.navigation.PathSearch.SearchOptions;
import io.github.zhangshaozaici.geminiovo.navigation.PathSearch.WaypointAction;
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy;
import net.minecraft.core.BlockPos;
import net.minecraft.core.Direction;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.tags.BlockTags;
import net.minecraft.tags.FluidTags;
import net.minecraft.util.Mth;
import net.minecraft.world.InteractionHand;
import net.minecraft.world.entity.Entity;
import net.minecraft.world.entity.vehicle.Boat;
import net.minecraft.world.level.ClipContext;
import net.minecraft.world.level.block.DoorBlock;
import net.minecraft.world.level.block.FenceGateBlock;
import net.minecraft.world.level.block.LadderBlock;
import net.minecraft.world.level.block.SlabBlock;
import net.minecraft.world.level.block.StairBlock;
import net.minecraft.world.level.block.VineBlock;
import net.minecraft.world.level.block.state.BlockState;
import net.minecraft.world.level.block.state.properties.Half;
import net.minecraft.world.level.block.state.properties.SlabType;
import net.minecraft.world.level.material.Fluids;
import net.minecraft.world.phys.BlockHitResult;
import net.minecraft.world.phys.HitResult;
import net.minecraft.world.phys.Vec3;
import net.minecraft.world.phys.shapes.VoxelShape;

import javax.annotation.Nullable;
import java.util.HashSet;
import java.util.List;
import java.util.Objects;
import java.util.Set;
import java.util.function.BooleanSupplier;
import java.util.function.IntSupplier;

/**
 * Tick-driven path follower that converts A* waypoints and actions into genuine survival
 * movement and interaction intents (walk, sprint, slab step-up, jump, sneak, climb, swim,
 * door open, guarded block clearing, mounted steering, and safe dismount lookup).
 */
public final class PathFollower {

    public enum FollowStatus {
        MOVING,
        ARRIVED,
        BLOCKED
    }

    public enum GoalMode {
        MOVE_TO,
        INTERACTION
    }

    public record AimAngles(float yaw, float pitch) {}

    private static final double DOOR_INTERACT_REACH = TargetReachPolicy.DEFAULT_BLOCK_REACH;
    private static final double CLEAR_INTERACT_REACH = TargetReachPolicy.DEFAULT_BLOCK_REACH;
    private static final int MAX_DOOR_OPEN_ATTEMPTS = 6;
    private static final int MAX_REPLANS = 4;
    private static final int MAX_FRONTIER_SEGMENTS = 16;
    private static final int VALIDATE_LOOKAHEAD_WAYPOINTS = 6;
    private static final int STALL_UNSTUCK_TICKS = 9;
    private static final int BLOCK_RECEIPT_TIMEOUT_TICKS = 30;

    enum PendingOpPoll {
        WAITING,
        CONFIRMED,
        TIMED_OUT,
        MISSING
    }

    private AccessPolicy accessPolicy;
    @Nullable private OperationJournal journal;
    @Nullable private String jobId;
    @Nullable private String stepId;
    @Nullable private BooleanSupplier isStoppedSupplier;
    @Nullable private IntSupplier remainingBreakBudgetSupplier;
    private BlockPosDto goalTarget;
    private GoalMode goalMode = GoalMode.MOVE_TO;
    @Nullable private TargetReachPolicy.ActionKind interactionKind = null;
    @Nullable private Direction interactionFace = null;
    @Nullable private Double interactionMaxReach = null;
    @Nullable private List<BlockPosDto> interactionBonusTargets = null;
    @Nullable private TargetReachPolicy.HitCandidate activeHitCandidate = null;
    @Nullable private TargetReachPolicy.HitCandidate lastArrivedHitCandidate = null;
    @Nullable private Vec3 activeInteractionAimVec = null;
    @Nullable private BlockPosDto lastStandPos = null;
    private final TargetReachPolicy.TickBudget tickBudget = TargetReachPolicy.TickBudget.defaultTick();
    private double acceptRange = 2.0;
    private boolean sprint = false;
    private boolean allowClear = false;
    private int remainingBreakBudget = 0;
    private int totalBlocksCleared = 0;
    private int unjournaledBlocksCleared = 0;
    @Nullable
    private WorldInteractions.BreakSession activeClearSession = null;
    @Nullable private String activeClearOpId = null;
    @Nullable private BlockPosDto activeClearPos = null;
    private int activeClearWaitTicks = 0;
    private boolean activeClearClickIssued = false;
    private boolean activeClearBudgetReservedLocally = false;
    @Nullable private String activeDoorOpId = null;
    @Nullable private BlockPosDto activeDoorPos = null;
    private int activeDoorWaitTicks = 0;
    private final Set<BlockPosDto> blockedClearPositions = new HashSet<>();
    private final Set<BlockPosDto> blockedDoorPositions = new HashSet<>();
    private List<BlockPosDto> waypoints = List.of();
    private List<WaypointAction> actions = List.of();
    private int waypointIndex = 0;
    private int stallTicks = 0;
    private int unstuckAttempts = 0;
    private int replanCount = 0;
    private int frontierSegmentCount = 0;
    private boolean isFrontierSegment = false;
    @Nullable private BlockPosDto segmentTarget = null;
    private double segmentStartDistToGoal = Double.POSITIVE_INFINITY;
    private int doorOpenAttempts = 0;
    private double lastX = Double.NaN;
    private double lastY = Double.NaN;
    private double lastZ = Double.NaN;
    private String lastReason = "";

    public void setAccessPolicy(AccessPolicy policy) {
        this.accessPolicy = policy;
    }

    public void configureWriteContext(
        @Nullable OperationJournal journal,
        @Nullable String jobId,
        @Nullable String stepId,
        @Nullable BooleanSupplier isStoppedSupplier,
        @Nullable IntSupplier remainingBreakBudgetSupplier
    ) {
        boolean contextChanged = !Objects.equals(this.jobId, jobId)
            || !Objects.equals(this.stepId, stepId)
            || this.journal != journal;
        this.journal = journal;
        this.jobId = jobId;
        this.stepId = stepId;
        this.isStoppedSupplier = isStoppedSupplier;
        this.remainingBreakBudgetSupplier = remainingBreakBudgetSupplier;
        if (contextChanged) {
            clearActiveClearOpState();
            clearActiveDoorOpState();
            blockedClearPositions.clear();
            blockedDoorPositions.clear();
        }
    }

    boolean isStopped() {
        return isStoppedSupplier != null && isStoppedSupplier.getAsBoolean();
    }

    private BooleanSupplier effectiveIsStoppedSupplier() {
        return isStoppedSupplier != null ? isStoppedSupplier : () -> false;
    }

    int effectiveRemainingBreakBudget() {
        int local = Math.max(0, remainingBreakBudget);
        if (remainingBreakBudgetSupplier != null) {
            return Math.max(0, Math.min(local, remainingBreakBudgetSupplier.getAsInt()));
        }
        return local;
    }

    static PendingOpPoll pollPendingBlockOp(
        OperationJournal journal,
        String opId,
        int waitedTicks,
        int timeoutTicks,
        long currentTick,
        String timeoutReason
    ) {
        BlockWriteRunner.PollResult res = BlockWriteRunner.pollBlockReceipt(
            journal, opId, waitedTicks, timeoutTicks, currentTick, timeoutReason
        );
        return switch (res.status()) {
            case MISSING -> PendingOpPoll.MISSING;
            case CONFIRMED -> PendingOpPoll.CONFIRMED;
            case TIMED_OUT_UNKNOWN -> PendingOpPoll.TIMED_OUT;
            case WAITING -> PendingOpPoll.WAITING;
        };
    }

    static int refundLocalBudgetIfCancelled(
        OperationJournal journal,
        String opId,
        int currentLocalBudget,
        boolean reservedLocally,
        long currentTick,
        String reason
    ) {
        BlockWriteRunner.cancelUnissued(journal, opId, currentTick, reason);
        if (!reservedLocally) {
            return currentLocalBudget;
        }
        OperationJournal.OperationRecord rec = journal.getOperation(opId);
        boolean stillCounted = rec != null && rec.breakBudgetCounted;
        return stillCounted ? currentLocalBudget : currentLocalBudget + 1;
    }

    static boolean shouldDeferRouteMutationForPendingOp(
        @Nullable OperationJournal journal,
        @Nullable String activeClearOpId,
        boolean activeClearClickIssued,
        @Nullable String activeDoorOpId
    ) {
        return journal != null && ((activeClearOpId != null && activeClearClickIssued) || activeDoorOpId != null);
    }

    private static long resolveTick(ServerLevel level) {
        return level.getServer() != null ? level.getServer().getTickCount() : level.getGameTime();
    }

    private String effectiveJobId() {
        return (jobId == null || jobId.isBlank()) ? "path-follower" : jobId;
    }

    private String effectiveStepId(String fallback) {
        return (stepId == null || stepId.isBlank()) ? fallback : stepId;
    }

    private void clearActiveClearOpState() {
        activeClearOpId = null;
        activeClearPos = null;
        activeClearWaitTicks = 0;
        activeClearClickIssued = false;
        activeClearBudgetReservedLocally = false;
    }

    private void clearActiveDoorOpState() {
        activeDoorOpId = null;
        activeDoorPos = null;
        activeDoorWaitTicks = 0;
    }

    /**
     * Configures guarded CLEAR_BLOCK budget for a new navigation task.
     * Replans never reset remainingBreakBudget.
     */
    public void configureClearing(boolean allowClear, int breakBudget) {
        this.allowClear = allowClear;
        this.remainingBreakBudget = Math.max(0, breakBudget);
        this.totalBlocksCleared = 0;
        this.unjournaledBlocksCleared = 0;
    }

    public boolean isAllowClear() {
        return allowClear;
    }

    public int getRemainingBreakBudget() {
        return remainingBreakBudget;
    }

    public int getTotalBlocksCleared() {
        return totalBlocksCleared;
    }

    public int getUnjournaledBlocksCleared() {
        return unjournaledBlocksCleared;
    }

    public static boolean canClearBlock(
        boolean allowClear,
        int remainingBreakBudget,
        boolean isProtected,
        boolean isUnbreakable,
        boolean hasBlockEntity
    ) {
        return allowClear && remainingBreakBudget > 0 && !isProtected && !isUnbreakable && !hasBlockEntity;
    }

    public void reset() {
        resetRouteState();
        lastArrivedHitCandidate = null;
        lastStandPos = null;
        activeInteractionAimVec = null;
        lastReason = "";
    }

    private void resetRouteState() {
        goalTarget = null;
        goalMode = GoalMode.MOVE_TO;
        interactionKind = null;
        interactionFace = null;
        interactionMaxReach = null;
        interactionBonusTargets = null;
        activeHitCandidate = null;
        waypoints = List.of();
        actions = List.of();
        waypointIndex = 0;
        stallTicks = 0;
        unstuckAttempts = 0;
        replanCount = 0;
        frontierSegmentCount = 0;
        isFrontierSegment = false;
        segmentTarget = null;
        segmentStartDistToGoal = Double.POSITIVE_INFINITY;
        doorOpenAttempts = 0;
        allowClear = false;
        remainingBreakBudget = 0;
        activeClearSession = null;
        clearActiveClearOpState();
        clearActiveDoorOpState();
        blockedClearPositions.clear();
        blockedDoorPositions.clear();
        lastX = Double.NaN;
        lastY = Double.NaN;
        lastZ = Double.NaN;
    }

    public void resetWithAbort(ServerLevel level, CompanionPlayer companion) {
        abortActiveClear(level, companion);
        reset();
    }

    public String getLastReason() {
        return lastReason;
    }

    public GoalMode getGoalMode() {
        return goalMode;
    }

    @Nullable
    public TargetReachPolicy.HitCandidate getActiveHitCandidate() {
        return activeHitCandidate;
    }

    @Nullable
    public TargetReachPolicy.HitCandidate getLastHitCandidate() {
        return lastArrivedHitCandidate != null ? lastArrivedHitCandidate : activeHitCandidate;
    }

    @Nullable
    public BlockPosDto getLastStandPos() {
        return lastStandPos;
    }

    /**
     * Preserves an active interaction aim point while moving toward a target so
     * PathFollower does not overwrite pitch with 0.0F during approach ticks.
     */
    public void setInteractionAim(@Nullable Vec3 aimPoint) {
        this.activeInteractionAimVec = aimPoint;
    }

    static AimAngles computeAimAngles(Vec3 eyePos, Vec3 aimTarget) {
        double dx = aimTarget.x - eyePos.x;
        double dy = aimTarget.y - eyePos.y;
        double dz = aimTarget.z - eyePos.z;
        double horiz = Math.sqrt(dx * dx + dz * dz);
        float yaw = (float) (Math.atan2(dz, dx) * (180.0 / Math.PI)) - 90.0F;
        float pitch = (float) (-(Math.atan2(dy, Math.max(0.01, horiz)) * (180.0 / Math.PI)));
        return new AimAngles(yaw, pitch);
    }

    static AimAngles resolveMoveAimAngles(
        GoalMode mode,
        float walkYaw,
        Vec3 eyePos,
        @Nullable Vec3 explicitAimVec,
        @Nullable TargetReachPolicy.HitCandidate hitCandidate,
        @Nullable BlockPosDto goalTarget
    ) {
        if (mode == GoalMode.INTERACTION || explicitAimVec != null) {
            Vec3 aimPoint = explicitAimVec != null
                ? explicitAimVec
                : (hitCandidate != null && hitCandidate.hitVec() != null
                    ? hitCandidate.hitVec()
                    : (goalTarget != null ? Vec3.atCenterOf(goalTarget.toBlockPos()) : null));
            if (aimPoint != null) {
                return computeAimAngles(eyePos, aimPoint);
            }
        }
        return new AimAngles(walkYaw, 0.0F);
    }

    @Nullable
    public BlockPosDto findSafeDismountPos(ServerLevel level, Entity vehicle) {
        return findSafeDismountPos(level, vehicle, this.accessPolicy);
    }

    @Nullable
    public BlockPosDto findSafeDismountPos(ServerLevel level, Entity vehicle, @Nullable AccessPolicy policy) {
        if (level == null || vehicle == null) {
            return null;
        }
        BlockPosDto origin = BlockPosDto.from(vehicle.blockPosition());
        TerrainSnapshot snap = TerrainSnapshot.capture(level, origin, origin, 4, policy);
        return snap.findSafeDismountPos(origin.x(), origin.y(), origin.z(), 3);
    }

    public FollowStatus startOrContinue(
        ServerLevel level,
        CompanionPlayer companion,
        BlockPosDto target,
        double range,
        boolean sprinting
    ) {
        return startOrContinue(level, companion, target, range, sprinting, this.accessPolicy);
    }

    public FollowStatus startOrContinue(
        ServerLevel level,
        CompanionPlayer companion,
        BlockPosDto target,
        double range,
        boolean sprinting,
        AccessPolicy policy
    ) {
        return startOrContinueInternal(level, companion, target, range, sprinting, policy, false, this.allowClear, this.remainingBreakBudget);
    }

    public FollowStatus startOrContinue(
        ServerLevel level,
        CompanionPlayer companion,
        BlockPosDto target,
        double range,
        boolean sprinting,
        AccessPolicy policy,
        boolean allowClear,
        int breakBudget
    ) {
        return startOrContinueInternal(
            level, companion, target, range, sprinting, policy, true, allowClear, breakBudget,
            GoalMode.MOVE_TO, null, null, null, null
        );
    }

    /**
     * Approaches a safe stand position that legitimately reaches target via TargetReachPolicy
     * from live eye height (getEyePosition()). Reuses the current stand position without moving
     * if already reachable and never applies move_to's 2.0 range cap or 2-block vertical limit.
     */
    public FollowStatus startOrContinueInteraction(
        ServerLevel level,
        CompanionPlayer companion,
        BlockPosDto target,
        TargetReachPolicy.ActionKind actionKind,
        @Nullable Direction requestedFace,
        @Nullable Double maxReachOverride,
        boolean sprinting,
        @Nullable AccessPolicy policy
    ) {
        return startOrContinueInternal(
            level, companion, target,
            TargetReachPolicy.effectiveReach(actionKind, maxReachOverride),
            sprinting, policy, false, this.allowClear, this.remainingBreakBudget,
            GoalMode.INTERACTION, actionKind, requestedFace, maxReachOverride, null
        );
    }

    public FollowStatus startOrContinueInteraction(
        ServerLevel level,
        CompanionPlayer companion,
        BlockPosDto target,
        TargetReachPolicy.ActionKind actionKind,
        @Nullable Direction requestedFace,
        @Nullable Double maxReachOverride,
        boolean sprinting,
        @Nullable AccessPolicy policy,
        boolean allowClear,
        int breakBudget,
        @Nullable List<BlockPosDto> bonusTargets
    ) {
        return startOrContinueInternal(
            level, companion, target,
            TargetReachPolicy.effectiveReach(actionKind, maxReachOverride),
            sprinting, policy, true, allowClear, breakBudget,
            GoalMode.INTERACTION, actionKind, requestedFace, maxReachOverride, bonusTargets
        );
    }

    private FollowStatus startOrContinueInternal(
        ServerLevel level,
        CompanionPlayer companion,
        BlockPosDto target,
        double range,
        boolean sprinting,
        @Nullable AccessPolicy policy,
        boolean explicitClearConfig,
        boolean requestedAllowClear,
        int requestedBreakBudget
    ) {
        return startOrContinueInternal(
            level, companion, target, range, sprinting, policy, explicitClearConfig, requestedAllowClear, requestedBreakBudget,
            GoalMode.MOVE_TO, null, null, null, null
        );
    }

    private FollowStatus startOrContinueInternal(
        ServerLevel level,
        CompanionPlayer companion,
        BlockPosDto target,
        double range,
        boolean sprinting,
        @Nullable AccessPolicy policy,
        boolean explicitClearConfig,
        boolean requestedAllowClear,
        int requestedBreakBudget,
        GoalMode requestedMode,
        @Nullable TargetReachPolicy.ActionKind requestedKind,
        @Nullable Direction requestedFace,
        @Nullable Double requestedMaxReach,
        @Nullable List<BlockPosDto> requestedBonusTargets
    ) {
        double effectiveRange = requestedMode == GoalMode.INTERACTION
            ? TargetReachPolicy.effectiveReach(requestedKind != null ? requestedKind : TargetReachPolicy.ActionKind.BREAK, requestedMaxReach)
            : Math.max(0.5, range);
        AccessPolicy effectivePolicy = policy != null ? policy : this.accessPolicy;
        long currentTick = resolveTick(level);
        tickBudget.resetIfNewTick(currentTick);

        if (isStopped()) {
            abortActiveClear(level, companion);
            lastReason = "Stopped";
            companion.clearMovementIntent();
            return FollowStatus.BLOCKED;
        }

        // Never replan, change goals, or drop tracking while awaiting an already-issued block/door receipt.
        if (shouldDeferRouteMutationForPendingOp(journal, activeClearOpId, activeClearClickIssued, activeDoorOpId)) {
            if (activeClearOpId != null && activeClearClickIssued) {
                return pollClearWaiting(companion, currentTick, true);
            }
            FollowStatus doorPoll = pollDoorWaiting(companion, currentTick, true);
            if (doorPoll != null) {
                return doorPoll;
            }
        }

        boolean isNewGoal = (goalTarget == null || !goalTarget.equals(target)
            || goalMode != requestedMode
            || interactionKind != requestedKind
            || interactionFace != requestedFace
            || !Objects.equals(interactionMaxReach, requestedMaxReach));

        // Check if already arrived (MOVE_TO keeps original range/LOS rule; INTERACTION uses TargetReachPolicy live eye ray).
        if (requestedMode == GoalMode.INTERACTION) {
            TargetReachPolicy.ActionKind kind = requestedKind != null ? requestedKind : TargetReachPolicy.ActionKind.BREAK;
            TargetReachPolicy.HitCandidate liveHit = evaluateLiveInteractionHit(
                level, companion, effectivePolicy, target, kind, requestedFace, requestedMaxReach
            );
            if (liveHit.reachable()) {
                this.activeHitCandidate = liveHit;
                this.lastArrivedHitCandidate = liveHit;
                this.activeInteractionAimVec = liveHit.hitVec();
                this.lastStandPos = BlockPosDto.from(companion.blockPosition());
                abortActiveClear(level, companion);
                companion.clearMovementIntent();
                resetRouteState();
                this.lastReason = "ok";
                return FollowStatus.ARRIVED;
            }
            if (isNewGoal) {
                this.lastArrivedHitCandidate = null;
                this.activeHitCandidate = null;
                this.activeInteractionAimVec = Vec3.atCenterOf(target.toBlockPos());
            }
        } else if (isCloseEnough(companion, target, effectiveRange) && hasClearProximity(level, companion, target)) {
            abortActiveClear(level, companion);
            companion.clearMovementIntent();
            reset();
            return FollowStatus.ARRIVED;
        }

        if (isNewGoal) {
            abortActiveClear(level, companion);
            clearActiveClearOpState();
            clearActiveDoorOpState();
            if (requestedMode == GoalMode.MOVE_TO) {
                this.activeInteractionAimVec = null;
                this.activeHitCandidate = null;
            }
            this.goalMode = requestedMode;
            this.interactionKind = requestedKind;
            this.interactionFace = requestedFace;
            this.interactionMaxReach = requestedMaxReach;
            this.interactionBonusTargets = requestedBonusTargets != null ? List.copyOf(requestedBonusTargets) : null;
            this.replanCount = 0;
            this.stallTicks = 0;
            this.unstuckAttempts = 0;
            this.frontierSegmentCount = 0;
            this.isFrontierSegment = false;
            this.segmentTarget = null;
            this.segmentStartDistToGoal = Double.POSITIVE_INFINITY;
            if (explicitClearConfig) {
                configureClearing(requestedAllowClear, requestedBreakBudget);
            }
        }

        boolean needsPlan = (isNewGoal || waypoints.isEmpty() || waypointIndex >= waypoints.size());
        if (needsPlan) {
            if (goalMode == GoalMode.INTERACTION && !tickBudget.tryConsumeRecompute()) {
                companion.releaseAutonomousMovement();
                lastReason = "reach_recompute_budget_exhausted";
                return FollowStatus.MOVING;
            }
            if (!computePath(level, companion, target, effectiveRange, sprinting, effectivePolicy)) {
                companion.clearMovementIntent();
                return FollowStatus.BLOCKED;
            }
        }

        // Advance past waypoints already reached (do not skip past still-closed door or still-blocked CLEAR_BLOCK)
        while (waypointIndex < waypoints.size()) {
            BlockPosDto wp = waypoints.get(waypointIndex);
            WaypointAction wpAction = actionAt(waypointIndex);
            if (wpAction == WaypointAction.OPEN_DOOR && (activeDoorOpId != null || isClosedDoorOrGate(level, wp))) {
                break;
            }
            if (wpAction == WaypointAction.CLEAR_BLOCK && (activeClearOpId != null || findSolidClearBlock(level, wp) != null)) {
                break;
            }
            double dx = (wp.x() + 0.5) - companion.getX();
            double dz = (wp.z() + 0.5) - companion.getZ();
            double expectedY = wp.y();
            double dyTol = 0.45;
            if (level.hasChunkAt(wp.toBlockPos())) {
                BlockState wpState = level.getBlockState(wp.toBlockPos());
                if (wpState.getBlock() instanceof SlabBlock) {
                    expectedY = wp.y() + 0.5;
                } else if (wpState.getBlock() instanceof StairBlock) {
                    expectedY = wp.y() + 0.75;
                    dyTol = 0.55;
                }
            }
            double dy = Math.abs(expectedY - companion.getY());
            boolean nextIsJump = (waypointIndex + 1 < waypoints.size())
                && (actionAt(waypointIndex + 1) == WaypointAction.JUMP
                    || waypoints.get(waypointIndex + 1).y() > wp.y());
            boolean isFinalWp = (waypointIndex == waypoints.size() - 1);
            double horizThresh = isFinalWp ? 0.25 : (nextIsJump ? 0.42 : 0.45);
            if (Math.hypot(dx, dz) < horizThresh && dy < dyTol) {
                waypointIndex++;
                stallTicks = 0;
                unstuckAttempts = 0;
                doorOpenAttempts = 0;
            } else {
                break;
            }
        }

        if (isFrontierSegment && segmentTarget != null && isCloseEnough(companion, segmentTarget, 2.5)) {
            waypointIndex = waypoints.size();
        }

        if (waypointIndex >= waypoints.size()) {
            if (goalMode == GoalMode.INTERACTION) {
                TargetReachPolicy.ActionKind kind = interactionKind != null ? interactionKind : TargetReachPolicy.ActionKind.BREAK;
                TargetReachPolicy.HitCandidate liveHit = evaluateLiveInteractionHit(
                    level, companion, effectivePolicy, target, kind, interactionFace, interactionMaxReach
                );
                if (liveHit.reachable()) {
                    this.activeHitCandidate = liveHit;
                    this.lastArrivedHitCandidate = liveHit;
                    this.activeInteractionAimVec = liveHit.hitVec();
                    this.lastStandPos = BlockPosDto.from(companion.blockPosition());
                    abortActiveClear(level, companion);
                    companion.clearMovementIntent();
                    resetRouteState();
                    this.lastReason = "ok";
                    return FollowStatus.ARRIVED;
                }
                lastReason = liveHit.failureReason();
            } else if (isCloseEnough(companion, target, effectiveRange) && hasClearProximity(level, companion, target)) {
                abortActiveClear(level, companion);
                companion.clearMovementIntent();
                reset();
                return FollowStatus.ARRIVED;
            }
            if (goalMode == GoalMode.INTERACTION && !tickBudget.tryConsumeRecompute()) {
                lastReason = "reach_recompute_budget_exhausted";
                return FollowStatus.MOVING;
            }
            boolean advancedFrontier = false;
            if (isFrontierSegment) {
                double curDist = target.distanceTo(companion.getX(), companion.getY() + 0.5, companion.getZ());
                if (curDist <= segmentStartDistToGoal - 4.0 && frontierSegmentCount < MAX_FRONTIER_SEGMENTS) {
                    frontierSegmentCount++;
                    replanCount = 0;
                    advancedFrontier = true;
                }
            }
            if (!advancedFrontier) {
                replanCount++;
            }
            if (replanCount > MAX_REPLANS || !computePath(level, companion, target, effectiveRange, sprinting, effectivePolicy)) {
                lastReason = replanCount > MAX_REPLANS
                    ? "Arrival LOS/range check failed after replans for " + target.key() + " (" + lastReason + ")"
                    : lastReason;
                abortActiveClear(level, companion);
                companion.clearMovementIntent();
                return FollowStatus.BLOCKED;
            }
        }

        // Incremental sub-route revalidation over next ~6 waypoints only (never refreshes breakBudget)
        String invalidReason = validateRemainingWaypointsInLevel(level, companion, effectivePolicy);
        if (invalidReason != null) {
            abortActiveClear(level, companion);
            if (goalMode == GoalMode.INTERACTION && !tickBudget.tryConsumeRecompute()) {
                lastReason = "reach_recompute_budget_exhausted";
                return FollowStatus.MOVING;
            }
            replanCount++;
            stallTicks = 0;
            unstuckAttempts = 0;
            if (replanCount > MAX_REPLANS || !computePath(level, companion, target, effectiveRange, sprinting, effectivePolicy)) {
                lastReason = replanCount > MAX_REPLANS
                    ? "Route invalidated repeatedly (" + invalidReason + ") toward " + target.key()
                    : lastReason;
                companion.clearMovementIntent();
                return FollowStatus.BLOCKED;
            }
        }

        // Stall detection with quick jump/strafe micro-unstuck before bounded replan
        boolean awaitingAction = (activeClearSession != null && activeClearSession.started)
            || activeClearOpId != null
            || activeDoorOpId != null;
        if (awaitingAction) {
            stallTicks = 0;
        } else if (!Double.isNaN(lastX)) {
            double moved = Math.hypot(companion.getX() - lastX, companion.getZ() - lastZ)
                + Math.abs(companion.getY() - lastY);
            if (moved < 0.03) {
                stallTicks++;
            } else {
                stallTicks = 0;
            }
        }
        lastX = companion.getX();
        lastY = companion.getY();
        lastZ = companion.getZ();

        if (stallTicks >= STALL_UNSTUCK_TICKS) {
            if (!awaitingAction && unstuckAttempts < 1 && !companion.isPassenger() && waypointIndex < waypoints.size()) {
                BlockPosDto wpNow = waypoints.get(waypointIndex);
                double udx = (wpNow.x() + 0.5) - companion.getX();
                double udz = (wpNow.z() + 0.5) - companion.getZ();
                double udist = Math.max(0.01, Math.hypot(udx, udz));
                double side = (replanCount & 1) == 0 ? 1.0 : -1.0;
                double ux = (udx / udist) * 0.14 + (-udz / udist) * 0.20 * side;
                double uz = (udz / udist) * 0.14 + (udx / udist) * 0.20 * side;
                unstuckAttempts++;
                stallTicks = 0;
                companion.setMovementMotion(ux, uz, companion.isGrounded(), false, false, false, false, companion.isInWater());
                return FollowStatus.MOVING;
            }
            abortActiveClear(level, companion);
            replanCount++;
            stallTicks = 0;
            unstuckAttempts = 0;
            if (replanCount > MAX_REPLANS) {
                lastReason = "Path stalled repeatedly toward " + target.key();
                companion.clearMovementIntent();
                return FollowStatus.BLOCKED;
            }
            if (!computePath(level, companion, target, effectiveRange, sprinting, effectivePolicy)) {
                companion.clearMovementIntent();
                return FollowStatus.BLOCKED;
            }
        }

        if (waypointIndex >= waypoints.size()) {
            if (goalMode == GoalMode.INTERACTION) {
                TargetReachPolicy.ActionKind kind = interactionKind != null ? interactionKind : TargetReachPolicy.ActionKind.BREAK;
                TargetReachPolicy.HitCandidate liveHit = evaluateLiveInteractionHit(
                    level, companion, effectivePolicy, target, kind, interactionFace, interactionMaxReach
                );
                abortActiveClear(level, companion);
                companion.clearMovementIntent();
                if (liveHit.reachable()) {
                    this.activeHitCandidate = liveHit;
                    this.lastArrivedHitCandidate = liveHit;
                    this.activeInteractionAimVec = liveHit.hitVec();
                    this.lastStandPos = BlockPosDto.from(companion.blockPosition());
                    resetRouteState();
                    this.lastReason = "ok";
                    return FollowStatus.ARRIVED;
                }
                lastReason = liveHit.failureReason();
                return FollowStatus.BLOCKED;
            }
            boolean arrived = isCloseEnough(companion, target, effectiveRange)
                && hasClearProximity(level, companion, target);
            abortActiveClear(level, companion);
            companion.clearMovementIntent();
            if (arrived) {
                reset();
                return FollowStatus.ARRIVED;
            }
            return FollowStatus.BLOCKED;
        }

        BlockPosDto nextWp = waypoints.get(waypointIndex);
        WaypointAction action = actionAt(waypointIndex);

        // Handle openable door / fence gate interaction before walking through
        if (action == WaypointAction.OPEN_DOOR) {
            FollowStatus doorStatus = tryHandleDoorWaypoint(level, companion, nextWp, effectivePolicy);
            if (doorStatus != null) {
                return doorStatus;
            }
        }

        // Handle guarded CLEAR_BLOCK action using genuine survival mining via WorldInteractions
        if (action == WaypointAction.CLEAR_BLOCK) {
            FollowStatus clearStatus = tryHandleClearWaypoint(level, companion, nextWp, effectivePolicy);
            if (clearStatus != null) {
                return clearStatus;
            }
        }

        // 1-2 waypoint line-of-sight corner cutting on flat clear WALK segments
        int steerIndex = selectLookaheadIndex(level, companion);
        if (steerIndex > waypointIndex) {
            waypointIndex = steerIndex;
            nextWp = waypoints.get(waypointIndex);
            action = actionAt(waypointIndex);
        }

        double tx = nextWp.x() + 0.5;
        double tz = nextWp.z() + 0.5;
        double dx = tx - companion.getX();
        double dz = tz - companion.getZ();
        double dist = Math.hypot(dx, dz);

        float yaw = dist > 0.001
            ? (float) (Math.atan2(dz, dx) * (180.0 / Math.PI)) - 90.0F
            : companion.getYRot();

        // Mounted traversal: emit vehicle steering/braking intent instead of moving passenger directly
        if (companion.isPassenger()) {
            Entity vehicle = companion.getVehicle();
            if (vehicle instanceof Boat) {
                float deltaYaw = Mth.wrapDegrees(yaw - vehicle.getYRot());
                boolean steerLeft = deltaYaw < -12.0F;
                boolean steerRight = deltaYaw > 12.0F;
                float forward = Math.abs(deltaYaw) > 75.0F ? 0.0F : 1.0F;
                companion.setMountedIntent(forward, 0.0F, steerLeft, steerRight, false, false, yaw);
            } else {
                companion.setMountedIntent(1.0F, 0.0F, false, false, action == WaypointAction.JUMP, false, yaw);
            }
            return FollowStatus.MOVING;
        }

        boolean sneak = (action == WaypointAction.SNEAK);
        boolean climbUp = false;
        boolean climbDown = false;
        boolean swimUp = false;
        boolean needJump = false;

        if (action == WaypointAction.CLIMB) {
            if (nextWp.y() > companion.getY() + 0.1) {
                climbUp = true;
            } else if (nextWp.y() + 0.4 < companion.getY()) {
                climbDown = true;
            }
        } else if (action == WaypointAction.SWIM) {
            swimUp = nextWp.y() >= companion.getY() - 0.25;
        }

        boolean allowSprint = sprinting && !sneak
            && action != WaypointAction.CLIMB
            && action != WaypointAction.SWIM
            && action != WaypointAction.OPEN_DOOR
            && action != WaypointAction.CLEAR_BLOCK;
        double speed = sneak ? 0.08
            : (action == WaypointAction.CLIMB ? 0.14
            : (action == WaypointAction.SWIM ? 0.14
            : (allowSprint ? 0.285 : 0.215)));

        double vx = dist > 0.001 ? (dx / dist) * Math.min(speed, dist) : 0.0;
        double vz = dist > 0.001 ? (dz / dist) * Math.min(speed, dist) : 0.0;
        if (action == WaypointAction.JUMP) {
            needJump = companion.isGrounded();
        }

        AimAngles moveAim = resolveMoveAimAngles(
            goalMode,
            yaw,
            companion.getEyePosition(),
            activeInteractionAimVec,
            activeHitCandidate,
            goalTarget
        );
        companion.setMovementIntent(vx, vz, needJump, allowSprint, sneak, climbUp, climbDown, swimUp, moveAim.yaw(), moveAim.pitch());
        return FollowStatus.MOVING;
    }

    /**
     * Returns null once blocking cells at wp are cleared (or out of reach so caller walks closer).
     * Returns MOVING while genuinely breaking, or BLOCKED on protection/budget/unloaded/unbreakable failure.
     */
    @Nullable
    private FollowStatus tryHandleClearWaypoint(
        ServerLevel level,
        CompanionPlayer companion,
        BlockPosDto wp,
        @Nullable AccessPolicy policy
    ) {
        if (isStopped()) {
            abortActiveClear(level, companion);
            lastReason = "Stopped before clearing block at " + wp.key();
            companion.clearMovementIntent();
            return FollowStatus.BLOCKED;
        }
        long currentTick = resolveTick(level);
        if (journal != null && activeClearOpId != null && activeClearClickIssued) {
            return pollClearWaiting(companion, currentTick, true);
        }

        BlockPos clearPos = findSolidClearBlock(level, wp);
        if (clearPos == null) {
            if (!level.hasChunkAt(wp.toBlockPos())) {
                abortActiveClear(level, companion);
                lastReason = "Clear chunk unloaded at " + wp.key();
                companion.clearMovementIntent();
                return FollowStatus.BLOCKED;
            }
            if (activeClearOpId != null && !activeClearClickIssued) {
                abortActiveClear(level, companion);
                lastReason = "Target block changed mid-break at " + wp.key();
                companion.clearMovementIntent();
                return FollowStatus.BLOCKED;
            }
            activeClearSession = null;
            return null;
        }
        BlockPosDto clearDto = BlockPosDto.from(clearPos);
        if (blockedClearPositions.contains(clearDto)) {
            abortActiveClear(level, companion);
            lastReason = "Clear timed out without inbound confirmation at " + clearDto.key();
            companion.clearMovementIntent();
            return FollowStatus.BLOCKED;
        }
        if (!allowClear) {
            abortActiveClear(level, companion);
            lastReason = "Clearing disabled at " + wp.key();
            companion.clearMovementIntent();
            return FollowStatus.BLOCKED;
        }
        if (policy == null) {
            abortActiveClear(level, companion);
            lastReason = "Refused to clear without AccessPolicy at " + wp.key();
            companion.clearMovementIntent();
            return FollowStatus.BLOCKED;
        }

        boolean continuingReserved = activeClearOpId != null
            && !activeClearClickIssued
            && clearDto.equals(activeClearPos);
        if (activeClearOpId != null && !activeClearClickIssued && !continuingReserved) {
            abortActiveClear(level, companion);
        }
        int budgetNow = continuingReserved ? Math.max(1, effectiveRemainingBreakBudget()) : effectiveRemainingBreakBudget();
        if (!continuingReserved && budgetNow <= 0) {
            abortActiveClear(level, companion);
            lastReason = "Break budget exhausted at " + wp.key();
            companion.clearMovementIntent();
            return FollowStatus.BLOCKED;
        }

        BlockState state = level.getBlockState(clearPos);
        boolean isProtected = policy.isBlockProtectedForModify(level, clearDto);
        boolean isUnbreakable = state.getDestroySpeed(level, clearPos) < 0.0F;
        boolean hasBe = level.getBlockEntity(clearPos) != null;
        if (!canClearBlock(allowClear, budgetNow, isProtected, isUnbreakable, hasBe)) {
            abortActiveClear(level, companion);
            lastReason = isProtected
                ? "Refused to clear protected block at " + clearDto.key()
                : "Cannot clear block at " + clearDto.key();
            companion.clearMovementIntent();
            return FollowStatus.BLOCKED;
        }

        Direction lockedClearFace = (activeClearSession != null && activeClearSession.targetPos.equals(clearDto))
            ? activeClearSession.face
            : null;
        TargetReachPolicy.HitCandidate clearHit = TargetReachPolicy.resolveLive(
            level, companion, TargetReachPolicy.ActionKind.BREAK, clearDto, null, lockedClearFace,
            CLEAR_INTERACT_REACH, ClipContext.Fluid.NONE, tickBudget
        );
        if (!clearHit.reachable() || clearHit.face() == null || clearHit.hitVec() == null) {
            if ("raycast_budget_exhausted".equals(clearHit.failureReason())) {
                lastReason = clearHit.failureReason();
                return FollowStatus.MOVING;
            }
            double distToBlock = clearDto.distanceTo(companion.getX(), companion.getEyeY(), companion.getZ());
            if (distToBlock > CLEAR_INTERACT_REACH) {
                abortActiveClear(level, companion);
                return null;
            }
            abortActiveClear(level, companion);
            lastReason = clearHit.failureReason();
            companion.clearMovementIntent();
            return FollowStatus.BLOCKED;
        }
        AimAngles clearAim = computeAimAngles(companion.getEyePosition(), clearHit.hitVec());
        companion.setMovementIntent(0.0, 0.0, false, false, false, false, false, false, clearAim.yaw(), clearAim.pitch());

        if (activeClearSession != null && !activeClearSession.targetPos.equals(clearDto)) {
            abortActiveClear(level, companion);
            continuingReserved = false;
        }

        int breakBudgetArg = budgetNow;
        if (journal != null && !continuingReserved) {
            WorldInteractions.PrecheckResult pre = WorldInteractions.checkBreakPreconditions(
                level, companion, policy, clearDto, clearHit.face(), budgetNow
            );
            if (!pre.allowed()) {
                lastReason = pre.detail();
                companion.clearMovementIntent();
                return FollowStatus.BLOCKED;
            }
            String dimId = AccessPolicy.dimensionIdOf(level);
            OperationJournal.OperationRecord op = BlockWriteRunner.beginWrite(
                journal,
                OperationJournal.OpKind.BREAK_BLOCK,
                effectiveJobId(),
                effectiveStepId("clear_block"),
                dimId,
                clearDto,
                pre.beforeBlockId(),
                pre.expectedAfterBlockId(),
                null,
                0L,
                null,
                currentTick,
                false,
                false
            );
            activeClearOpId = op.opId;
            activeClearPos = clearDto;
            activeClearWaitTicks = 0;
            activeClearClickIssued = false;
            activeClearBudgetReservedLocally = false;
            breakBudgetArg = 1;
        } else if (continuingReserved) {
            breakBudgetArg = 1;
        }

        Direction face = clearHit.face();
        WorldInteractions.BreakTickResult res = WorldInteractions.breakBlockTick(
            level, companion, policy, clearDto, face, breakBudgetArg, effectiveIsStoppedSupplier(), activeClearSession
        );
        if (res.status() == WorldInteractions.Status.IN_PROGRESS) {
            reserveClearBudgetIfNeeded();
            activeClearSession = res.session();
            companion.swing(InteractionHand.MAIN_HAND, true);
            stallTicks = 0;
            return FollowStatus.MOVING;
        }
        if (res.status() == WorldInteractions.Status.COMPLETED_ACTION) {
            activeClearSession = null;
            companion.swing(InteractionHand.MAIN_HAND, true);
            if (journal != null && activeClearOpId != null) {
                reserveClearBudgetIfNeeded();
                activeClearClickIssued = true;
                activeClearWaitTicks = 0;
                BlockWriteRunner.markDispatched(journal, activeClearOpId);
                return pollClearWaiting(companion, currentTick, false);
            }
            BlockState after = level.getBlockState(clearPos);
            if (after.isAir() || after.getCollisionShape(level, clearPos).isEmpty()) {
                remainingBreakBudget = Math.max(0, remainingBreakBudget - 1);
                totalBlocksCleared++;
                unjournaledBlocksCleared++;
                stallTicks = 0;
                return FollowStatus.MOVING;
            }
            lastReason = "Server rejected clear at " + clearDto.key();
            companion.clearMovementIntent();
            return FollowStatus.BLOCKED;
        }
        activeClearSession = null;
        if (journal != null && activeClearOpId != null) {
            remainingBreakBudget = refundLocalBudgetIfCancelled(
                journal, activeClearOpId, remainingBreakBudget, activeClearBudgetReservedLocally, currentTick, res.detail()
            );
            clearActiveClearOpState();
        }
        lastReason = res.detail();
        companion.clearMovementIntent();
        return FollowStatus.BLOCKED;
    }

    private FollowStatus pollClearWaiting(CompanionPlayer companion, long currentTick, boolean advanceTick) {
        int waited = advanceTick ? ++activeClearWaitTicks : activeClearWaitTicks;
        PendingOpPoll poll = pollPendingBlockOp(
            journal,
            activeClearOpId,
            waited,
            BLOCK_RECEIPT_TIMEOUT_TICKS,
            currentTick,
            "Timed out waiting for inbound block update packet during path clear"
        );
        if (poll == PendingOpPoll.CONFIRMED) {
            clearActiveClearOpState();
            totalBlocksCleared++;
            stallTicks = 0;
            return FollowStatus.MOVING;
        }
        if (poll == PendingOpPoll.TIMED_OUT) {
            if (activeClearPos != null) {
                blockedClearPositions.add(activeClearPos);
            }
            clearActiveClearOpState();
            lastReason = "Missing inbound block update packet for path clear; effects remain unknown";
            companion.clearMovementIntent();
            return FollowStatus.BLOCKED;
        }
        if (poll == PendingOpPoll.MISSING) {
            clearActiveClearOpState();
            lastReason = "Path clear operation record missing";
            companion.clearMovementIntent();
            return FollowStatus.BLOCKED;
        }
        stallTicks = 0;
        double doorVx = 0.0;
        double doorVz = 0.0;
        if (activeDoorPos != null) {
            double ddx = (activeDoorPos.x() + 0.5) - companion.getX();
            double ddz = (activeDoorPos.z() + 0.5) - companion.getZ();
            double dDist = Math.hypot(ddx, ddz);
            if (dDist > 1.35) {
                doorVx = (ddx / dDist) * 0.14;
                doorVz = (ddz / dDist) * 0.14;
            }
        }
        companion.setMovementIntent(doorVx, doorVz, false, false, false, false, false, false, companion.getYRot(), companion.getXRot());
        return FollowStatus.MOVING;
    }

    private void reserveClearBudgetIfNeeded() {
        if (journal != null && activeClearOpId != null && !activeClearBudgetReservedLocally) {
            journal.markBreakBudgetCounted(activeClearOpId);
            remainingBreakBudget = Math.max(0, remainingBreakBudget - 1);
            activeClearBudgetReservedLocally = true;
        }
    }

    private void abortActiveClear(ServerLevel level, CompanionPlayer companion) {
        WorldInteractions.BreakSession session = activeClearSession;
        activeClearSession = null;
        if (journal != null && activeClearOpId != null && !activeClearClickIssued) {
            BlockWriteRunner.abortBreak(
                level, companion, session, null, null, true, resolveTick(level), "Aborted block break before completion"
            );
            remainingBreakBudget = refundLocalBudgetIfCancelled(
                journal,
                activeClearOpId,
                remainingBreakBudget,
                activeClearBudgetReservedLocally,
                resolveTick(level),
                "Aborted block break before completion"
            );
            clearActiveClearOpState();
        } else if (session != null) {
            BlockWriteRunner.abortBreak(level, companion, session, null, null, true, 0L, "");
        }
    }

    /**
     * Picks the upper (eye-level) blocking solid block first for cleaner LOS, then the lower block.
     */
    @Nullable
    private static BlockPos findSolidClearBlock(ServerLevel level, BlockPosDto wp) {
        BlockPos lower = wp.toBlockPos();
        if (!level.hasChunkAt(lower)) {
            return null;
        }
        BlockPos upper = lower.above();
        if (level.hasChunkAt(upper) && isBlockingSolidOrDoor(level, upper)) {
            return upper;
        }
        if (isBlockingSolidOrDoor(level, lower)) {
            return lower;
        }
        return null;
    }

    private static boolean isBlockingSolidOrDoor(ServerLevel level, BlockPos pos) {
        BlockState st = level.getBlockState(pos);
        if (st.isAir()) {
            return false;
        }
        if (st.getBlock() instanceof LadderBlock) {
            return false;
        }
        if (st.getFluidState().is(Fluids.WATER) || st.getFluidState().is(Fluids.FLOWING_WATER)) {
            return false;
        }
        return !st.getCollisionShape(level, pos).isEmpty();
    }

    @Nullable
    private String validateRemainingWaypointsInLevel(
        ServerLevel level,
        CompanionPlayer companion,
        @Nullable AccessPolicy policy
    ) {
        int remainingBudgetCheck = effectiveRemainingBreakBudget();
        boolean mounted = companion.isPassenger();
        Entity vehicle = mounted ? companion.getVehicle() : null;
        int neededMountY = mounted && vehicle != null
            ? Math.max(2, (int) Math.ceil(vehicle.getBbHeight() + 1.2))
            : 0;
        boolean wideMount = mounted && vehicle != null && vehicle.getBbWidth() > 1.0;

        int end = Math.min(waypoints.size(), waypointIndex + VALIDATE_LOOKAHEAD_WAYPOINTS);
        for (int i = waypointIndex; i < end; i++) {
            BlockPosDto wp = waypoints.get(i);
            WaypointAction act = actionAt(i);
            BlockPos bp = wp.toBlockPos();
            if (!level.hasChunkAt(bp)) {
                return "unloaded_at_" + wp.key();
            }
            BlockState feet = level.getBlockState(bp);
            BlockState head = level.getBlockState(bp.above());
            BlockState below = level.getBlockState(bp.below());
            if (TerrainSnapshot.isHazardBlock(feet)
                || TerrainSnapshot.isHazardBlock(head)
                || TerrainSnapshot.isHazardBlock(below)) {
                return "hazard_at_" + wp.key();
            }
            if (mounted) {
                if (act == WaypointAction.CLIMB || act == WaypointAction.OPEN_DOOR || act == WaypointAction.CLEAR_BLOCK) {
                    return "mounted_disallowed_" + act.name();
                }
                if (!hasMountedClearanceInLevel(level, bp, neededMountY, wideMount)) {
                    return "mounted_clearance_blocked_at_" + wp.key();
                }
            }
            if (act == WaypointAction.CLEAR_BLOCK) {
                for (BlockPos candidate : new BlockPos[]{bp, bp.above()}) {
                    if (!isBlockingSolidOrDoor(level, candidate)) {
                        continue;
                    }
                    BlockPosDto cDto = BlockPosDto.from(candidate);
                    BlockState cs = level.getBlockState(candidate);
                    boolean isProtected = policy != null && policy.isBlockProtectedForModify(level, cDto);
                    boolean isUnbreakable = cs.getDestroySpeed(level, candidate) < 0.0F;
                    boolean hasBe = level.getBlockEntity(candidate) != null;
                    boolean reservedThisBlock = activeClearOpId != null && cDto.equals(activeClearPos);
                    int budgetForCheck = reservedThisBlock ? Math.max(1, remainingBudgetCheck) : remainingBudgetCheck;
                    if (!canClearBlock(allowClear, budgetForCheck, isProtected, isUnbreakable, hasBe) || policy == null) {
                        return isProtected ? "protected_clear_at_" + cDto.key() : "clear_denied_at_" + cDto.key();
                    }
                    if (!reservedThisBlock) {
                        remainingBudgetCheck--;
                    }
                }
            } else if (act == WaypointAction.OPEN_DOOR) {
                boolean waitingThisDoor = activeDoorOpId != null
                    && (wp.equals(activeDoorPos) || BlockPosDto.from(bp.above()).equals(activeDoorPos));
                if (!waitingThisDoor && !isBlockClosedDoorOrGate(feet) && !isPassableCellInLevel(level, bp, feet)) {
                    return "door_obstructed_at_" + wp.key();
                }
            } else {
                boolean onLowSupport = isLowSupportInLevel(level, bp, feet);
                if (!onLowSupport && !isPassableCellInLevel(level, bp, feet)) {
                    return "blocked_at_" + wp.key();
                }
                if (!isPassableCellInLevel(level, bp.above(), head)) {
                    return "head_blocked_at_" + wp.key();
                }
                if (onLowSupport) {
                    BlockPos aboveHeadPos = bp.above(2);
                    if (!level.hasChunkAt(aboveHeadPos)) {
                        return "unloaded_at_" + BlockPosDto.from(aboveHeadPos).key();
                    }
                    if (!isPassableCellInLevel(level, aboveHeadPos, level.getBlockState(aboveHeadPos))) {
                        return "head_blocked_at_" + wp.key();
                    }
                }
                boolean needsSolidFloor = !onLowSupport
                    && !isClimbableInLevel(level, bp, feet)
                    && !feet.getFluidState().is(FluidTags.WATER)
                    && !feet.getFluidState().is(Fluids.WATER)
                    && !feet.getFluidState().is(Fluids.FLOWING_WATER);
                if (needsSolidFloor && below.getCollisionShape(level, bp.below()).isEmpty()) {
                    return "floor_missing_at_" + wp.key();
                }
            }
        }
        return null;
    }

    private static boolean isClimbableInLevel(ServerLevel level, BlockPos pos, BlockState state) {
        return state.getBlock() instanceof LadderBlock
            || state.getBlock() instanceof VineBlock
            || state.is(BlockTags.CLIMBABLE)
            || state.isLadder(level, pos, null);
    }

    private static boolean isLowSupportInLevel(ServerLevel level, BlockPos pos, BlockState state) {
        if (state.getBlock() instanceof SlabBlock && state.getValue(SlabBlock.TYPE) == SlabType.BOTTOM) {
            return true;
        }
        if (state.getBlock() instanceof StairBlock && state.getValue(StairBlock.HALF) == Half.BOTTOM) {
            return true;
        }
        if (isClimbableInLevel(level, pos, state)
            || state.getFluidState().is(Fluids.WATER)
            || state.getFluidState().is(Fluids.FLOWING_WATER)
            || state.getBlock() instanceof DoorBlock
            || state.getBlock() instanceof FenceGateBlock
            || TerrainSnapshot.isHazardBlock(state)) {
            return false;
        }
        VoxelShape shape = state.getCollisionShape(level, pos);
        return !shape.isEmpty() && shape.max(Direction.Axis.Y) <= 0.5625;
    }

    private static boolean isPassableCellInLevel(ServerLevel level, BlockPos pos, BlockState state) {
        if (TerrainSnapshot.isHazardBlock(state)) {
            return false;
        }
        if (isClimbableInLevel(level, pos, state)) {
            return true;
        }
        if (state.getFluidState().is(Fluids.WATER) || state.getFluidState().is(Fluids.FLOWING_WATER)) {
            return true;
        }
        if (state.getBlock() instanceof DoorBlock) {
            return state.getValue(DoorBlock.OPEN);
        }
        if (state.getBlock() instanceof FenceGateBlock) {
            return state.getValue(FenceGateBlock.OPEN);
        }
        return state.getCollisionShape(level, pos).isEmpty();
    }

    private static boolean hasMountedClearanceInLevel(ServerLevel level, BlockPos pos, int neededY, boolean wideMount) {
        if (!isMountColumnClearInLevel(level, pos, neededY)) {
            return false;
        }
        if (!wideMount) {
            return true;
        }
        boolean clearX = isMountColumnClearInLevel(level, pos.west(), neededY)
            || isMountColumnClearInLevel(level, pos.east(), neededY);
        boolean clearZ = isMountColumnClearInLevel(level, pos.north(), neededY)
            || isMountColumnClearInLevel(level, pos.south(), neededY);
        return clearX && clearZ;
    }

    private static boolean isMountColumnClearInLevel(ServerLevel level, BlockPos pos, int neededY) {
        for (int dy = 0; dy < neededY; dy++) {
            BlockPos p = pos.above(dy);
            if (!level.hasChunkAt(p) || !isPassableCellInLevel(level, p, level.getBlockState(p))) {
                return false;
            }
        }
        BlockPos below = pos.below();
        return level.hasChunkAt(below) && !TerrainSnapshot.isHazardBlock(level.getBlockState(below));
    }

    /**
     * Returns null once the door is open (or unreachable so the caller should walk closer).
     * Returns MOVING while opening, or BLOCKED on unloaded chunk / protected / non-openable / exceeded retries.
     */
    @Nullable
    private FollowStatus tryHandleDoorWaypoint(
        ServerLevel level,
        CompanionPlayer companion,
        BlockPosDto wp,
        @Nullable AccessPolicy policy
    ) {
        if (isStopped()) {
            abortActiveClear(level, companion);
            lastReason = "Stopped before opening door at " + wp.key();
            companion.clearMovementIntent();
            return FollowStatus.BLOCKED;
        }
        long currentTick = resolveTick(level);
        if (journal != null && activeDoorOpId != null) {
            return pollDoorWaiting(companion, currentTick, true);
        }

        BlockPos doorPos = findClosedDoorBlock(level, wp);
        if (doorPos == null) {
            BlockPos basePos = wp.toBlockPos();
            if (!level.hasChunkAt(basePos)) {
                lastReason = "Door chunk unloaded at " + wp.key();
                companion.clearMovementIntent();
                return FollowStatus.BLOCKED;
            }
            doorOpenAttempts = 0;
            return null;
        }

        BlockState state = level.getBlockState(doorPos);
        if (state.getBlock() instanceof DoorBlock door && !door.type().canOpenByHand()) {
            lastReason = "Door is not openable by hand at " + wp.key();
            companion.clearMovementIntent();
            return FollowStatus.BLOCKED;
        }

        BlockPosDto doorDto = BlockPosDto.from(doorPos);
        if (blockedDoorPositions.contains(doorDto)) {
            lastReason = "Door action timed out without inbound confirmation at " + doorDto.key();
            companion.clearMovementIntent();
            return FollowStatus.BLOCKED;
        }
        if (policy == null) {
            lastReason = "Refused to open door without AccessPolicy at " + doorDto.key();
            companion.clearMovementIntent();
            return FollowStatus.BLOCKED;
        }
        if (policy.isBlockProtectedForModify(level, doorDto)) {
            lastReason = "Door is protected at " + doorDto.key();
            companion.clearMovementIntent();
            return FollowStatus.BLOCKED;
        }

        TargetReachPolicy.HitCandidate doorHit = TargetReachPolicy.resolveLive(
            level, companion, TargetReachPolicy.ActionKind.USE_BLOCK, doorDto, null, null,
            DOOR_INTERACT_REACH, ClipContext.Fluid.NONE, tickBudget
        );
        if (!doorHit.reachable() || doorHit.face() == null || doorHit.hitVec() == null) {
            if ("raycast_budget_exhausted".equals(doorHit.failureReason())) {
                lastReason = doorHit.failureReason();
                return FollowStatus.MOVING;
            }
            double distToDoor = doorDto.distanceTo(companion.getX(), companion.getEyeY(), companion.getZ());
            if (distToDoor > DOOR_INTERACT_REACH) {
                // Walk closer first
                return null;
            }
            lastReason = doorHit.failureReason();
            companion.clearMovementIntent();
            return FollowStatus.BLOCKED;
        }

        doorOpenAttempts++;
        if (doorOpenAttempts > MAX_DOOR_OPEN_ATTEMPTS) {
            lastReason = "Failed to open door at " + doorDto.key();
            companion.clearMovementIntent();
            return FollowStatus.BLOCKED;
        }

        AimAngles doorAim = computeAimAngles(companion.getEyePosition(), doorHit.hitVec());
        // Keep gentle forward pace when still approaching doorway; avoid dead-stop freeze
        double ddx = (doorDto.x() + 0.5) - companion.getX();
        double ddz = (doorDto.z() + 0.5) - companion.getZ();
        double dDist = Math.hypot(ddx, ddz);
        double doorVx = dDist > 1.35 ? (ddx / dDist) * 0.14 : 0.0;
        double doorVz = dDist > 1.35 ? (ddz / dDist) * 0.14 : 0.0;
        companion.setMovementIntent(doorVx, doorVz, false, false, false, false, false, false, doorAim.yaw(), doorAim.pitch());

        Direction face = doorHit.face();
        if (journal != null) {
            WorldInteractions.PrecheckResult pre = WorldInteractions.checkUseBlockPreconditions(
                level, companion, policy, doorDto, face, InteractionHand.MAIN_HAND, 0
            );
            if (!pre.allowed()) {
                lastReason = pre.detail();
                companion.clearMovementIntent();
                return FollowStatus.BLOCKED;
            }
            String dimId = AccessPolicy.dimensionIdOf(level);
            OperationJournal.OperationRecord op = BlockWriteRunner.beginWrite(
                journal,
                OperationJournal.OpKind.USE_BLOCK,
                effectiveJobId(),
                effectiveStepId("open_door"),
                dimId,
                doorDto,
                pre.beforeBlockId(),
                null,
                pre.beforeBlockState(),
                0L,
                null,
                currentTick,
                false,
                false
            );
            WorldInteractions.ActionResult res = WorldInteractions.useBlock(
                level, companion, policy, doorDto, face, InteractionHand.MAIN_HAND, 0
            );
            if (!BlockWriteRunner.recordInteractionResult(journal, op.opId, res, currentTick)) {
                lastReason = res.detail();
                companion.clearMovementIntent();
                return FollowStatus.BLOCKED;
            }
            companion.swing(InteractionHand.MAIN_HAND, true);
            activeDoorOpId = op.opId;
            activeDoorPos = doorDto;
            activeDoorWaitTicks = 0;
            stallTicks = 0;
            return pollDoorWaiting(companion, currentTick, false);
        }

        WorldInteractions.ActionResult res = WorldInteractions.useBlock(
            level, companion, policy, doorDto, face, InteractionHand.MAIN_HAND, 0
        );
        if (!res.ok()) {
            lastReason = res.detail();
            companion.clearMovementIntent();
            return FollowStatus.BLOCKED;
        }
        companion.swing(InteractionHand.MAIN_HAND, true);
        if (!isClosedDoorOrGate(level, wp)) {
            doorOpenAttempts = 0;
            stallTicks = 0;
        }
        return FollowStatus.MOVING;
    }

    @Nullable
    private FollowStatus pollDoorWaiting(CompanionPlayer companion, long currentTick, boolean advanceTick) {
        int waited = advanceTick ? ++activeDoorWaitTicks : activeDoorWaitTicks;
        PendingOpPoll poll = pollPendingBlockOp(
            journal,
            activeDoorOpId,
            waited,
            BLOCK_RECEIPT_TIMEOUT_TICKS,
            currentTick,
            "Timed out waiting for inbound door update packet"
        );
        if (poll == PendingOpPoll.CONFIRMED) {
            clearActiveDoorOpState();
            doorOpenAttempts = 0;
            stallTicks = 0;
            return null;
        }
        if (poll == PendingOpPoll.TIMED_OUT) {
            if (activeDoorPos != null) {
                blockedDoorPositions.add(activeDoorPos);
            }
            clearActiveDoorOpState();
            lastReason = "Missing inbound block update packet for door; effects remain unknown";
            companion.clearMovementIntent();
            return FollowStatus.BLOCKED;
        }
        if (poll == PendingOpPoll.MISSING) {
            clearActiveDoorOpState();
            lastReason = "Door operation record missing";
            companion.clearMovementIntent();
            return FollowStatus.BLOCKED;
        }
        stallTicks = 0;
        double doorVx = 0.0;
        double doorVz = 0.0;
        if (activeDoorPos != null) {
            double ddx = (activeDoorPos.x() + 0.5) - companion.getX();
            double ddz = (activeDoorPos.z() + 0.5) - companion.getZ();
            double dDist = Math.hypot(ddx, ddz);
            if (dDist > 1.35) {
                doorVx = (ddx / dDist) * 0.14;
                doorVz = (ddz / dDist) * 0.14;
            }
        }
        companion.setMovementIntent(doorVx, doorVz, false, false, false, false, false, false, companion.getYRot(), companion.getXRot());
        return FollowStatus.MOVING;
    }

    private static BlockPos findClosedDoorBlock(ServerLevel level, BlockPosDto wp) {
        BlockPos lower = wp.toBlockPos();
        if (!level.hasChunkAt(lower)) {
            return null;
        }
        if (isBlockClosedDoorOrGate(level.getBlockState(lower))) {
            return lower;
        }
        BlockPos upper = lower.above();
        if (level.hasChunkAt(upper) && isBlockClosedDoorOrGate(level.getBlockState(upper))) {
            return upper;
        }
        return null;
    }

    private static boolean isClosedDoorOrGate(ServerLevel level, BlockPosDto wp) {
        return findClosedDoorBlock(level, wp) != null;
    }

    private static boolean isBlockClosedDoorOrGate(BlockState state) {
        if (state.getBlock() instanceof DoorBlock) {
            return !state.getValue(DoorBlock.OPEN);
        }
        if (state.getBlock() instanceof FenceGateBlock) {
            return !state.getValue(FenceGateBlock.OPEN);
        }
        return false;
    }

    private WaypointAction actionAt(int index) {
        if (index < 0 || index >= actions.size()) {
            return WaypointAction.WALK;
        }
        return actions.get(index);
    }

    private TargetReachPolicy.HitCandidate evaluateLiveInteractionHit(
        ServerLevel level,
        CompanionPlayer companion,
        @Nullable AccessPolicy policy,
        BlockPosDto target,
        TargetReachPolicy.ActionKind kind,
        @Nullable Direction requestedFace,
        @Nullable Double maxReachOverride
    ) {
        if (kind == TargetReachPolicy.ActionKind.PLACE && policy != null) {
            String dimId = AccessPolicy.dimensionIdOf(level);
            if (!level.hasChunkAt(target.toBlockPos())) {
                return TargetReachPolicy.HitCandidate.unreachable(target, null, requestedFace, target, "Placement chunk is unloaded");
            }
            AccessPolicy.ContainerAccess placeAccess = policy.checkContainerAccess(level, target);
            if (placeAccess != AccessPolicy.ContainerAccess.ALLOWED || policy.isBlockProtectedForModify(dimId, target)) {
                return TargetReachPolicy.HitCandidate.unreachable(target, null, requestedFace, target, "Placement position " + target.key() + " is protected");
            }
            BlockPosDto explicitSupport = requestedFace != null
                ? BlockPosDto.from(target.toBlockPos().relative(requestedFace.getOpposite()))
                : null;
            return TargetReachPolicy.resolveLive(
                level, companion, kind, target, explicitSupport, requestedFace,
                maxReachOverride, ClipContext.Fluid.NONE, tickBudget,
                supportDto -> {
                    boolean loaded = level.hasChunkAt(supportDto.toBlockPos());
                    AccessPolicy.ContainerAccess access = loaded
                        ? policy.checkContainerAccess(level, supportDto)
                        : AccessPolicy.ContainerAccess.UNLOADED;
                    return WorldInteractions.checkPlaceProtection(
                        policy, dimId, target, true, placeAccess, supportDto, loaded, access
                    ) == null;
                }
            );
        }
        BlockPosDto explicitSupport = (kind == TargetReachPolicy.ActionKind.PLACE && requestedFace != null)
            ? BlockPosDto.from(target.toBlockPos().relative(requestedFace.getOpposite()))
            : null;
        return TargetReachPolicy.resolveLive(
            level, companion, kind, target, explicitSupport, requestedFace,
            maxReachOverride, ClipContext.Fluid.NONE, tickBudget
        );
    }

    private boolean computePath(
        ServerLevel level,
        CompanionPlayer companion,
        BlockPosDto target,
        double range,
        boolean sprinting,
        @Nullable AccessPolicy policy
    ) {
        this.goalTarget = target;
        this.acceptRange = range;
        this.sprint = sprinting;

        BlockPosDto start = BlockPosDto.from(companion.blockPosition());
        TerrainSnapshot snap = TerrainSnapshot.capture(level, start, target, 10, policy);
        SearchOptions options;
        if (companion.isPassenger() && companion.getVehicle() != null) {
            Entity vehicle = companion.getVehicle();
            options = SearchOptions.mounted(vehicle.getBbWidth(), vehicle.getBbHeight() + 1.2);
        } else {
            int clearBudget = effectiveRemainingBreakBudget();
            options = allowClear && clearBudget > 0 && policy != null
                ? SearchOptions.clearing(clearBudget)
                : SearchOptions.DEFAULT;
        }
        PathSearch.PathResult res;
        if (goalMode == GoalMode.INTERACTION) {
            TargetReachPolicy.ActionKind kind = interactionKind != null ? interactionKind : TargetReachPolicy.ActionKind.BREAK;
            String dimId = policy != null ? AccessPolicy.dimensionIdOf(level) : null;
            PathSearch.InteractionGoal goal = new PathSearch.InteractionGoal(
                kind,
                interactionFace,
                interactionMaxReach,
                companion.isShiftKeyDown(),
                false,
                interactionBonusTargets,
                lastStandPos,
                tickBudget,
                (kind == TargetReachPolicy.ActionKind.PLACE && policy != null)
                    ? supportDto -> {
                        boolean loaded = level.hasChunkAt(supportDto.toBlockPos());
                        AccessPolicy.ContainerAccess access = loaded
                            ? policy.checkContainerAccess(level, supportDto)
                            : AccessPolicy.ContainerAccess.UNLOADED;
                        AccessPolicy.ContainerAccess placeAccess = level.hasChunkAt(target.toBlockPos())
                            ? policy.checkContainerAccess(level, target)
                            : AccessPolicy.ContainerAccess.UNLOADED;
                        return WorldInteractions.checkPlaceProtection(
                            policy, dimId, target, level.hasChunkAt(target.toBlockPos()), placeAccess,
                            supportDto, loaded, access
                        ) == null;
                    }
                    : null
            );
            PathSearch.InteractionPathResult iRes = PathSearch.findInteractionPath(snap, start, target, 4000, options, goal);
            if (!iRes.found()) {
                this.waypoints = List.of();
                this.actions = List.of();
                this.waypointIndex = 0;
                this.doorOpenAttempts = 0;
                this.activeHitCandidate = null;
                this.lastReason = iRes.path().reason();
                return false;
            }
            this.activeHitCandidate = iRes.hitCandidate();
            this.lastStandPos = iRes.standPos();
            if (iRes.hitCandidate() != null && iRes.hitCandidate().hitVec() != null) {
                this.activeInteractionAimVec = iRes.hitCandidate().hitVec();
            }
            res = iRes.path();
        } else {
            this.isFrontierSegment = false;
            this.segmentTarget = null;
            this.segmentStartDistToGoal = Double.POSITIVE_INFINITY;
            BlockPosDto searchTarget = target;
            double pathGoalRange = range <= 0.75 ? Math.max(0.5, range) : Math.max(0.5, range - 0.25);
            if (!snap.isInBounds(target.x(), target.y(), target.z())) {
                searchTarget = TerrainSnapshot.computeFrontierTarget(start, target, snap);
                this.isFrontierSegment = true;
                this.segmentTarget = searchTarget;
                this.segmentStartDistToGoal = target.distanceTo(companion.getX(), companion.getY() + 0.5, companion.getZ());
                pathGoalRange = 2.0;
            }
            res = PathSearch.findPath(snap, start, searchTarget, pathGoalRange, 4000, options);
        }
        if (!res.found() || res.waypoints().isEmpty()) {
            this.waypoints = List.of();
            this.actions = List.of();
            this.waypointIndex = 0;
            this.doorOpenAttempts = 0;
            this.lastReason = res.reason();
            return false;
        }
        this.waypoints = res.waypoints();
        this.actions = res.actions();
        this.doorOpenAttempts = 0;
        // Skip index 0 if it's the companion's current tile
        this.waypointIndex = (waypoints.size() > 1 && waypoints.get(0).equals(start)) ? 1 : 0;
        this.lastReason = "ok";
        return true;
    }

    private int selectLookaheadIndex(ServerLevel level, CompanionPlayer companion) {
        if (companion.isPassenger() || actionAt(waypointIndex) != WaypointAction.WALK) {
            return waypointIndex;
        }
        int baseY = waypoints.get(waypointIndex).y();
        int best = waypointIndex;
        int limit = Math.min(waypoints.size() - 1, waypointIndex + 2);
        for (int look = waypointIndex + 1; look <= limit; look++) {
            if (actionAt(look) != WaypointAction.WALK) {
                break;
            }
            BlockPosDto cand = waypoints.get(look);
            if (cand.y() != baseY) {
                break;
            }
            if (!isFlatCorridorClear(level, companion.getX(), baseY, companion.getZ(), cand.x() + 0.5, cand.z() + 0.5)) {
                break;
            }
            best = look;
        }
        return best;
    }

    private static boolean isFlatCorridorClear(ServerLevel level, double sx, int y, double sz, double ex, double ez) {
        double dist = Math.hypot(ex - sx, ez - sz);
        int steps = Math.max(2, (int) Math.ceil(dist / 0.4));
        for (int i = 1; i <= steps; i++) {
            double t = i / (double) steps;
            int bx = Mth.floor(sx + (ex - sx) * t);
            int bz = Mth.floor(sz + (ez - sz) * t);
            BlockPos feet = new BlockPos(bx, y, bz);
            if (!level.hasChunkAt(feet)) {
                return false;
            }
            BlockState fState = level.getBlockState(feet);
            BlockState hState = level.getBlockState(feet.above());
            BlockState bState = level.getBlockState(feet.below());
            if (TerrainSnapshot.isHazardBlock(fState) || TerrainSnapshot.isHazardBlock(hState) || TerrainSnapshot.isHazardBlock(bState)) {
                return false;
            }
            if (!isPassableCellInLevel(level, feet, fState) || !isPassableCellInLevel(level, feet.above(), hState)) {
                return false;
            }
            if (bState.getCollisionShape(level, feet.below()).isEmpty()) {
                return false;
            }
        }
        return true;
    }

    private static boolean isCloseEnough(CompanionPlayer companion, BlockPosDto target, double range) {
        double dist = target.distanceTo(companion.getX(), companion.getY() + 0.5, companion.getZ());
        return dist <= range && Math.abs(companion.getY() - target.y()) <= 2.2;
    }

    private static boolean hasClearProximity(ServerLevel level, CompanionPlayer companion, BlockPosDto target) {
        var mcTarget = target.toBlockPos();
        if (!level.hasChunkAt(mcTarget)) return false;
        BlockHitResult hit = level.clip(new ClipContext(
            companion.getEyePosition(),
            Vec3.atCenterOf(mcTarget),
            ClipContext.Block.COLLIDER,
            ClipContext.Fluid.NONE,
            companion
        ));
        return hit.getType() == HitResult.Type.MISS || hit.getBlockPos().equals(mcTarget);
    }
}
