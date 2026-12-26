package io.github.zhangshaozaici.geminiovo.navigation;

import io.github.zhangshaozaici.geminiovo.interaction.BlockAim;
import io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer;
import io.github.zhangshaozaici.geminiovo.interaction.TargetReachPolicy;
import io.github.zhangshaozaici.geminiovo.interaction.WorldInteractions;
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto;
import io.github.zhangshaozaici.geminiovo.navigation.PathSearch.SearchOptions;
import io.github.zhangshaozaici.geminiovo.navigation.PathSearch.WaypointAction;
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy;
import net.minecraft.core.BlockPos;
import net.minecraft.core.Direction;
import net.minecraft.resources.ResourceLocation;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.tags.BlockTags;
import net.minecraft.tags.FluidTags;
import net.minecraft.util.Mth;
import net.minecraft.world.entity.Entity;
import net.minecraft.world.entity.player.Inventory;
import net.minecraft.world.entity.vehicle.Boat;
import net.minecraft.world.item.BlockItem;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.level.ClipContext;
import net.minecraft.world.level.EmptyBlockGetter;
import net.minecraft.world.level.block.AbstractGlassBlock;
import net.minecraft.world.level.block.BaseFireBlock;
import net.minecraft.world.level.block.Block;
import net.minecraft.world.level.block.Blocks;
import net.minecraft.world.level.block.CactusBlock;
import net.minecraft.world.level.block.CampfireBlock;
import net.minecraft.world.level.block.DoorBlock;
import net.minecraft.world.level.block.EntityBlock;
import net.minecraft.world.level.block.FallingBlock;
import net.minecraft.world.level.block.FenceGateBlock;
import net.minecraft.world.level.block.HalfTransparentBlock;
import net.minecraft.world.level.block.HoneyBlock;
import net.minecraft.world.level.block.IceBlock;
import net.minecraft.world.level.block.LadderBlock;
import net.minecraft.world.level.block.LeavesBlock;
import net.minecraft.world.level.block.MagmaBlock;
import net.minecraft.world.level.block.PowderSnowBlock;
import net.minecraft.world.level.block.SlabBlock;
import net.minecraft.world.level.block.SlimeBlock;
import net.minecraft.world.level.block.StairBlock;
import net.minecraft.world.level.block.SweetBerryBushBlock;
import net.minecraft.world.level.block.TntBlock;
import net.minecraft.world.level.block.VineBlock;
import net.minecraft.world.level.block.WitherRoseBlock;
import net.minecraft.world.level.block.state.BlockState;
import net.minecraft.world.level.block.state.properties.Half;
import net.minecraft.world.level.block.state.properties.SlabType;
import net.minecraft.world.level.material.Fluids;
import net.minecraft.world.phys.AABB;
import net.minecraft.world.phys.BlockHitResult;
import net.minecraft.world.phys.HitResult;
import net.minecraft.world.phys.Vec3;
import net.minecraft.world.phys.shapes.VoxelShape;
import net.minecraftforge.registries.ForgeRegistries;

import javax.annotation.Nullable;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.function.BooleanSupplier;
import java.util.function.IntSupplier;

/**
 * Tick-driven path follower that turns A* waypoints into requests for the owning executor:
 * movement and guarded interactions (walk, sprint, slab step-up, jump, sneak, climb,
 * swim, door open, guarded block clearing, scaffold bridging/pillaring, mounted steering, and
 * safe dismount lookup).
 */
public final class PathFollower {

    public record Motion(double vx, double vz, boolean jump, boolean sprint, boolean sneak,
                         boolean climbUp, boolean climbDown, boolean swimUp, float yaw, float pitch) {}
    public enum Change { CLEAR, SCAFFOLD, DOOR }
    public record BlockRequest(Change kind, BlockPosDto pos, Direction face, int budget, boolean pillar) {
        public BlockRequest(Change kind, BlockPosDto pos, Direction face, int budget) {
            this(kind, pos, face, budget, false);
        }
    }

    /** The owning executor can deny a proposed action even after search has succeeded. */
    public interface Output {
        void move(CompanionPlayer player, Motion motion);
        void steer(CompanionPlayer player, float forward, boolean left, boolean right, boolean jump, float yaw);
        WorldInteractions.ActionResult perform(CompanionPlayer player, BlockRequest request);
        default void abortPending(CompanionPlayer player) {}
        default ScaffoldSupply scaffolds(CompanionPlayer player) {
            return scaffoldSupply(player, -1);
        }
    }

    public enum ClearOutcomeKind {
        CONTINUE_IN_PROGRESS,
        COMPLETED_MORE_BLOCKS,
        COMPLETED_WAYPOINT_CLEAR,
        BLOCKED
    }

    public static ClearOutcomeKind interpretClearActionResult(
        @Nullable WorldInteractions.ActionResult result,
        boolean moreBlocksRemainAtWaypoint
    ) {
        if (result == null) {
            return ClearOutcomeKind.BLOCKED;
        }
        if (result.status() == WorldInteractions.Status.IN_PROGRESS) {
            return ClearOutcomeKind.CONTINUE_IN_PROGRESS;
        }
        if (result.status() == WorldInteractions.Status.COMPLETED_ACTION) {
            return moreBlocksRemainAtWaypoint
                ? ClearOutcomeKind.COMPLETED_MORE_BLOCKS
                : ClearOutcomeKind.COMPLETED_WAYPOINT_CLEAR;
        }
        return ClearOutcomeKind.BLOCKED;
    }

    private final Output output;

    public PathFollower(Output output) {
        this.output = Objects.requireNonNull(output);
    }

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
    public record RepairedRoute(List<BlockPosDto> waypoints, List<WaypointAction> actions, int anchorIndex) {}

    private static final double DOOR_INTERACT_REACH = TargetReachPolicy.DEFAULT_BLOCK_REACH;
    private static final double CLEAR_INTERACT_REACH = TargetReachPolicy.DEFAULT_BLOCK_REACH;
    private static final double INTERACTION_PRE_AIM_DIST = 8.0;
    private static final int MAX_DOOR_OPEN_ATTEMPTS = 6;
    private static final int MAX_AIM_WAIT_TICKS = 24;
    private static final int MAX_PLACE_WAIT_TICKS = 30;
    private static final int MAX_REPLANS = 4;
    private static final int MAX_FRONTIER_SEGMENTS = 16;
    private static final int VALIDATE_LOOKAHEAD_WAYPOINTS = 6;
    private static final int TAIL_REPAIR_MAX_SHIFT = 6;
    private static final int TAIL_REPAIR_MAX_PREFIX = 8;
    private static final int TAIL_REPAIR_MAX_NODES = 1200;
    private static final int STALL_UNSTUCK_TICKS = 9;

    @Nullable private AccessPolicy accessPolicy;
    @Nullable private BooleanSupplier isStoppedSupplier;
    @Nullable private IntSupplier remainingBreakBudgetSupplier;
    @Nullable private Runnable onBlockBroken;
    @Nullable private IntSupplier remainingPlaceBudgetSupplier;
    @Nullable private Runnable onBlockPlaced;
    private BlockPosDto goalTarget;
    private GoalMode goalMode = GoalMode.MOVE_TO;
    @Nullable private TargetReachPolicy.ActionKind interactionKind = null;
    @Nullable private Direction interactionFace = null;
    @Nullable private BlockAim interactionAim;
    @Nullable private Double interactionMaxReach = null;
    private ClipContext.Fluid interactionFluidMode = ClipContext.Fluid.NONE;
    @Nullable private List<BlockPosDto> interactionBonusTargets = null;
    @Nullable private TargetReachPolicy.HitCandidate activeHitCandidate = null;
    @Nullable private Vec3 plannedEye;
    @Nullable private ServerLevel interactionLevel;
    @Nullable private BlockState interactionState;
    @Nullable private StandSurface standSurface;
    @Nullable private PathSearch.InteractionSearch standSearch;
    @Nullable private TargetReachPolicy.RayHit lastSight;
    @Nullable private TargetReachPolicy.HitCandidate lastArrivedHitCandidate = null;
    @Nullable private Vec3 activeInteractionAimVec = null;
    @Nullable private BlockPosDto lastStandPos = null;
    private TargetReachPolicy.TickBudget tickBudget = TargetReachPolicy.TickBudget.defaultTick();
    private double acceptRange = 2.0;
    private boolean sprint = false;
    private boolean allowClear = false;
    private boolean hasLocalBreakCap = false;
    private int remainingBreakBudget = 0;
    private int totalBlocksCleared = 0;
    private int blocksClearedThisStep = 0;
    private boolean allowPlace = false;
    private boolean hasLocalPlaceCap = false;
    private int remainingPlaceBudget = 0;
    private int totalBlocksPlaced = 0;
    private int blocksPlacedThisStep = 0;
    @Nullable private BlockPosDto activeClearPos = null;
    private int activeClearAimTicks = 0;
    private int activeDoorAimTicks = 0;
    @Nullable private BlockPosDto activePlacePos = null;
    private boolean unconfirmedTraversal;
    private int activePlaceWaitTicks = 0;
    private List<BlockPosDto> waypoints = List.of();
    private List<WaypointAction> actions = List.of();
    private int waypointIndex = 0;
    private int stallTicks = 0;
    private int replanCount = 0;
    private boolean routeSearchExhausted;
    private int frontierSegmentCount = 0;
    private boolean isFrontierSegment = false;
    @Nullable private BlockPosDto segmentTarget = null;
    private double segmentStartDistToGoal = Double.POSITIVE_INFINITY;
    private int doorOpenAttempts = 0;
    private double lastX = Double.NaN;
    private double lastY = Double.NaN;
    private double lastZ = Double.NaN;
    private int tailRepairAttempts = 0;
    private int tailRepairHits = 0;
    private volatile int fullReplanCount = 0;
    private volatile int replacementSearches = 0;
    private static final int SEARCH_NODE_LIMIT = 4000;
    private volatile Map<String, Object> lastEstimate = Map.of();

    public Map<String, Object> lastEstimate() {
        return lastEstimate;
    }

    private long externalTick = Long.MIN_VALUE;
    private String lastReason = "";

    public void setExternalTick(long tick) {
        this.externalTick = tick;
    }

    public int getTailRepairAttempts() {
        return tailRepairAttempts;
    }

    public int getTailRepairHits() {
        return tailRepairHits;
    }

    public int getFullReplanCount() {
        return fullReplanCount;
    }

    /** Instance totals for active navigation. The first search and fresh frontier segments aren't repairs. */
    public Map<String, Object> navigationMetrics() {
        Map<String, Object> metrics = new LinkedHashMap<>();
        metrics.put("searches", fullReplanCount);
        metrics.put("replans", replacementSearches);
        var estimate = lastEstimate();
        if (!estimate.isEmpty()) metrics.put("estimate", estimate);
        return metrics;
    }

    public void setAccessPolicy(@Nullable AccessPolicy policy) {
        this.accessPolicy = policy;
    }

    public void setSharedTickBudget(@Nullable TargetReachPolicy.TickBudget sharedBudget) {
        this.tickBudget = sharedBudget != null ? sharedBudget : TargetReachPolicy.TickBudget.defaultTick();
    }

    public void setWriteContext(
        @Nullable AccessPolicy accessPolicy,
        boolean allowClear,
        @Nullable IntSupplier remainingBreakBudgetSupplier,
        @Nullable Runnable onBlockBroken,
        @Nullable BooleanSupplier isStoppedSupplier
    ) {
        setWriteContext(accessPolicy, allowClear, remainingBreakBudgetSupplier, onBlockBroken, false, null, null, isStoppedSupplier);
    }

    public void setWriteContext(
        @Nullable AccessPolicy accessPolicy,
        boolean allowClear,
        @Nullable IntSupplier remainingBreakBudgetSupplier,
        @Nullable Runnable onBlockBroken,
        boolean allowPlace,
        @Nullable IntSupplier remainingPlaceBudgetSupplier,
        @Nullable Runnable onBlockPlaced,
        @Nullable BooleanSupplier isStoppedSupplier
    ) {
        this.accessPolicy = accessPolicy;
        this.allowClear = allowClear;
        this.remainingBreakBudgetSupplier = remainingBreakBudgetSupplier;
        this.onBlockBroken = onBlockBroken;
        this.hasLocalBreakCap = false;
        this.remainingBreakBudget = 0;
        this.allowPlace = allowPlace;
        this.remainingPlaceBudgetSupplier = remainingPlaceBudgetSupplier;
        this.onBlockPlaced = onBlockPlaced;
        this.hasLocalPlaceCap = false;
        this.remainingPlaceBudget = 0;
        this.isStoppedSupplier = isStoppedSupplier;
    }

    boolean isStopped() {
        return isStoppedSupplier != null && isStoppedSupplier.getAsBoolean();
    }

    int effectiveRemainingBreakBudget() {
        if (!allowClear) {
            return 0;
        }
        int local = Math.max(0, remainingBreakBudget);
        if (remainingBreakBudgetSupplier != null && hasLocalBreakCap) {
            return Math.max(0, Math.min(local, remainingBreakBudgetSupplier.getAsInt()));
        }
        if (remainingBreakBudgetSupplier != null) {
            return Math.max(0, remainingBreakBudgetSupplier.getAsInt());
        }
        return local;
    }

    int effectiveRemainingPlaceBudget() {
        if (!allowPlace) {
            return 0;
        }
        int local = Math.max(0, remainingPlaceBudget);
        if (remainingPlaceBudgetSupplier != null && hasLocalPlaceCap) {
            return Math.max(0, Math.min(local, remainingPlaceBudgetSupplier.getAsInt()));
        }
        if (remainingPlaceBudgetSupplier != null) {
            return Math.max(0, remainingPlaceBudgetSupplier.getAsInt());
        }
        return local;
    }

    private long resolveTick(ServerLevel level) {
        if (externalTick >= 0L) {
            return externalTick;
        }
        return level.getServer() != null ? level.getServer().getTickCount() : level.getGameTime();
    }

    private void recordBlockCleared() {
        if (hasLocalBreakCap) {
            remainingBreakBudget = Math.max(0, remainingBreakBudget - 1);
        }
        totalBlocksCleared++;
        blocksClearedThisStep++;
        if (onBlockBroken != null) {
            onBlockBroken.run();
        }
    }

    private void recordBlockPlaced() {
        if (hasLocalPlaceCap) {
            remainingPlaceBudget = Math.max(0, remainingPlaceBudget - 1);
        }
        totalBlocksPlaced++;
        blocksPlacedThisStep++;
        if (onBlockPlaced != null) {
            onBlockPlaced.run();
        }
    }

    /**
     * Configures guarded CLEAR_BLOCK budget for a new navigation task.
     * Replans never reset remainingBreakBudget.
     */
    public void configureClearing(boolean allowClear, int breakBudget) {
        this.allowClear = allowClear;
        this.hasLocalBreakCap = true;
        this.remainingBreakBudget = Math.max(0, breakBudget);
        this.totalBlocksCleared = 0;
        this.blocksClearedThisStep = 0;
    }

    /**
     * Configures guarded PLACE_BLOCK scaffold budget for a new navigation task.
     * Replans never reset remainingPlaceBudget.
     */
    public void configurePlacing(boolean allowPlace, int placeBudget) {
        this.allowPlace = allowPlace;
        this.hasLocalPlaceCap = true;
        this.remainingPlaceBudget = Math.max(0, placeBudget);
        this.totalBlocksPlaced = 0;
        this.blocksPlacedThisStep = 0;
    }

    public boolean isAllowClear() {
        return allowClear;
    }

    public boolean isAllowPlace() {
        return allowPlace;
    }

    public int getRemainingBreakBudget() {
        return effectiveRemainingBreakBudget();
    }

    public int getRemainingPlaceBudget() {
        return effectiveRemainingPlaceBudget();
    }

    public int getTotalBlocksCleared() {
        return totalBlocksCleared;
    }

    public int getTotalBlocksPlaced() {
        return totalBlocksPlaced;
    }

    public int consumePathBlocksCleared() {
        int count = blocksClearedThisStep;
        blocksClearedThisStep = 0;
        return count;
    }

    public int consumePathBlocksPlaced() {
        int count = blocksPlacedThisStep;
        blocksPlacedThisStep = 0;
        return count;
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

    public static boolean isSafeScaffoldBlock(@Nullable Block block) {
        if (block == null || block == Blocks.AIR) {
            return false;
        }
        if (block instanceof FallingBlock
            || block instanceof EntityBlock
            || block instanceof TntBlock
            || block instanceof LeavesBlock
            || block instanceof IceBlock
            || block instanceof SlimeBlock
            || block instanceof HoneyBlock
            || block instanceof AbstractGlassBlock
            || block instanceof HalfTransparentBlock
            || block instanceof BaseFireBlock
            || block instanceof CampfireBlock
            || block instanceof MagmaBlock
            || block instanceof CactusBlock
            || block instanceof SweetBerryBushBlock
            || block instanceof WitherRoseBlock
            || block instanceof PowderSnowBlock) {
            return false;
        }
        BlockState state = block.defaultBlockState();
        if (state.isAir()
            || state.canBeReplaced()
            || TerrainSnapshot.isHazardBlock(state)
            || state.is(BlockTags.LEAVES)
            || state.is(BlockTags.ICE)) {
            return false;
        }
        if (!state.blocksMotion() || !state.canOcclude()) {
            return false;
        }
        if (!state.isCollisionShapeFullBlock(EmptyBlockGetter.INSTANCE, BlockPos.ZERO)) {
            return false;
        }
        if (state.getDestroySpeed(EmptyBlockGetter.INSTANCE, BlockPos.ZERO) < 0.0F) {
            return false;
        }
        ResourceLocation key = ForgeRegistries.BLOCKS.getKey(block);
        if (key != null) {
            String path = key.getPath().toLowerCase(Locale.ROOT);
            if (path.contains("glass") || path.contains("tnt")) {
                return false;
            }
        }
        return true;
    }

    private static int scaffoldPriority(Block block) {
        ResourceLocation key = ForgeRegistries.BLOCKS.getKey(block);
        if (key != null) {
            switch (key.getPath()) {
                case "cobblestone": return 0;
                case "cobbled_deepslate": return 1;
                case "dirt": return 2;
                case "netherrack": return 3;
                case "stone": return 4;
                case "andesite": return 5;
                case "diorite": return 6;
                case "granite": return 7;
                default: break;
            }
        }
        if (block.defaultBlockState().is(BlockTags.PLANKS)) {
            return 8;
        }
        return 20;
    }

    /**
     * Finds the best safe solid scaffold BlockItem in player inventory slots 0..35 (hotbar 0..8 first on tie).
     * Returns -1 when no safe scaffold block is available.
     */
    public static int findScaffoldHotbarOrInventorySlot(CompanionPlayer companion) {
        return scaffoldSupply(companion, -1).slot();
    }

    public record ScaffoldSupply(int slot, int count) {}

    public static ScaffoldSupply scaffoldSupply(CompanionPlayer companion, int reservedSlot) {
        int[] reserved = new int[36];
        if (reservedSlot >= 0 && reservedSlot < reserved.length) reserved[reservedSlot]++;
        return scaffoldSupply(companion, reserved);
    }

    public static ScaffoldSupply scaffoldSupply(CompanionPlayer companion, int[] reserved) {
        if (companion == null) return new ScaffoldSupply(-1, 0);
        Inventory inv = companion.getInventory();
        int available = 0;
        int bestSlot = -1;
        int bestPriority = Integer.MAX_VALUE;
        boolean bestInHotbar = false;
        int bestCount = -1;
        for (int slot = 0; slot < 36; slot++) {
            ItemStack stack = inv.getItem(slot);
            if (stack.isEmpty() || !(stack.getItem() instanceof BlockItem blockItem)) {
                continue;
            }
            Block block = blockItem.getBlock();
            if (!isSafeScaffoldBlock(block)) {
                continue;
            }
            int priority = scaffoldPriority(block);
            boolean inHotbar = slot < 9;
            int count = stack.getCount() - reserved[slot];
            if (count <= 0) continue;
            available += count;
            boolean better = (bestSlot < 0)
                || (priority < bestPriority)
                || (priority == bestPriority && inHotbar && !bestInHotbar)
                || (priority == bestPriority && inHotbar == bestInHotbar && count > bestCount);
            if (better) {
                bestSlot = slot;
                bestPriority = priority;
                bestInHotbar = inHotbar;
                bestCount = count;
            }
        }
        return new ScaffoldSupply(bestSlot, available);
    }

    public void reset() {
        resetRouteState();
        lastArrivedHitCandidate = null;
        lastStandPos = null;
        activeInteractionAimVec = null;
        lastReason = "";
    }

    private void resetRouteState() {
        unconfirmedTraversal = false;
        goalTarget = null;
        goalMode = GoalMode.MOVE_TO;
        interactionLevel = null;
        interactionState = null;
        standSurface = null;
        standSearch = null;
        interactionKind = null;
        interactionFace = null;
        interactionAim = null;
        interactionMaxReach = null;
        interactionFluidMode = ClipContext.Fluid.NONE;
        interactionBonusTargets = null;
        activeHitCandidate = null;
        plannedEye = null;
        lastSight = null;
        waypoints = List.of();
        actions = List.of();
        waypointIndex = 0;
        stallTicks = 0;
        replanCount = 0;
        routeSearchExhausted = false;
        frontierSegmentCount = 0;
        isFrontierSegment = false;
        segmentTarget = null;
        segmentStartDistToGoal = Double.POSITIVE_INFINITY;
        doorOpenAttempts = 0;
        allowClear = false;
        hasLocalBreakCap = false;
        remainingBreakBudget = 0;
        allowPlace = false;
        hasLocalPlaceCap = false;
        remainingPlaceBudget = 0;
        activeClearPos = null;
        activeClearAimTicks = 0;
        activeDoorAimTicks = 0;
        activePlacePos = null;
        activePlaceWaitTicks = 0;
        lastX = Double.NaN;
        lastY = Double.NaN;
        lastZ = Double.NaN;
    }

    private void abortClearIfActive(@Nullable CompanionPlayer companion) {
        activeClearPos = null;
        activeClearAimTicks = 0;
        if (companion != null) {
            output.abortPending(companion);
        }
    }

    public void resetWithAbort(@Nullable ServerLevel level, @Nullable CompanionPlayer companion) {
        abortClearIfActive(companion);
        reset();
    }

    /**
     * Clears the active route across step transitions while preserving {@code lastStandPos}
     * for stand-position hysteresis across consecutive steps in the same job.
     */
    public void clearRouteForTransition(@Nullable ServerLevel level, @Nullable CompanionPlayer companion) {
        abortClearIfActive(companion);
        resetRouteState();
        lastArrivedHitCandidate = null;
        activeInteractionAimVec = null;
        lastReason = "";
    }

    /**
     * Seeds a precomputed read-only lookahead route so the next step can start moving immediately
     * without re-running A* on the handoff tick. Live waypoint validation still checks every tick.
     */
    public boolean seedPreparedRoute(
        BlockPosDto target,
        GoalMode mode,
        @Nullable TargetReachPolicy.ActionKind kind,
        @Nullable Direction face,
        @Nullable Double maxReach,
        @Nullable ClipContext.Fluid fluidMode,
        @Nullable BlockPosDto standPos,
        @Nullable TargetReachPolicy.HitCandidate hitCandidate,
        List<BlockPosDto> preparedWaypoints,
        List<WaypointAction> preparedActions,
        @Nullable BlockPosDto currentStartPos
    ) {
        if (target == null || preparedWaypoints == null || preparedWaypoints.isEmpty()) {
            return false;
        }
        resetRouteState();
        this.goalTarget = target;
        this.goalMode = mode != null ? mode : GoalMode.MOVE_TO;
        this.interactionKind = kind;
        this.interactionFace = face;
        this.interactionMaxReach = maxReach;
        this.interactionFluidMode = fluidMode != null ? fluidMode : ClipContext.Fluid.NONE;
        this.lastStandPos = standPos != null ? standPos : this.lastStandPos;
        this.activeHitCandidate = hitCandidate;
        if (hitCandidate != null && hitCandidate.hitVec() != null) {
            this.activeInteractionAimVec = hitCandidate.hitVec();
        }
        this.waypoints = List.copyOf(preparedWaypoints);
        this.actions = preparedActions != null ? List.copyOf(preparedActions) : List.of();
        this.waypointIndex = (currentStartPos != null && this.waypoints.size() > 1 && this.waypoints.get(0).equals(currentStartPos)) ? 1 : 0;
        this.lastReason = "ok";
        return true;
    }

    public boolean reservedForInteraction(BlockPosDto pos) {
        return goalMode == GoalMode.INTERACTION
            && PathSearch.reservedForInteraction(goalTarget, pos.x(), pos.y(), pos.z());
    }

    public boolean hasActiveRouteFor(BlockPosDto target, GoalMode mode) {
        return target != null && target.equals(goalTarget) && goalMode == mode
            && !waypoints.isEmpty() && waypointIndex < waypoints.size();
    }

    public String getLastReason() {
        return lastReason;
    }

    public boolean routeSearchExhausted() {
        return routeSearchExhausted;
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
        if (explicitAimVec != null) {
            if (mode != GoalMode.INTERACTION || eyePos.distanceTo(explicitAimVec) <= INTERACTION_PRE_AIM_DIST) {
                return computeAimAngles(eyePos, explicitAimVec);
            }
        }
        if (mode == GoalMode.INTERACTION) {
            Vec3 aimPoint = (hitCandidate != null && hitCandidate.hitVec() != null)
                ? hitCandidate.hitVec()
                : (goalTarget != null ? Vec3.atCenterOf(goalTarget.toBlockPos()) : null);
            if (aimPoint != null && eyePos.distanceTo(aimPoint) <= INTERACTION_PRE_AIM_DIST) {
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
            GoalMode.MOVE_TO, null, null, null, ClipContext.Fluid.NONE, null, null
        );
    }

    /**
     * Approaches a safe stand position that legitimately reaches target via TargetReachPolicy
     * from live eye height (getEyePosition()). Reuses the current stand position without moving
     * if already reachable without applying walking range or vertical tolerance.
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
        return startOrContinueInteraction(
            level, companion, target, actionKind, requestedFace, maxReachOverride,
            ClipContext.Fluid.NONE, sprinting, policy
        );
    }

    public FollowStatus startOrContinueInteraction(
        ServerLevel level,
        CompanionPlayer companion,
        BlockPosDto target,
        TargetReachPolicy.ActionKind actionKind,
        @Nullable Direction requestedFace,
        @Nullable Double maxReachOverride,
        @Nullable ClipContext.Fluid fluidMode,
        boolean sprinting,
        @Nullable AccessPolicy policy
    ) {
        return startOrContinueInteraction(level, companion, target, actionKind, requestedFace, maxReachOverride, fluidMode, sprinting, policy, null);
    }

    public FollowStatus startOrContinueInteraction(
        ServerLevel level,
        CompanionPlayer companion,
        BlockPosDto target,
        TargetReachPolicy.ActionKind actionKind,
        @Nullable Direction requestedFace,
        @Nullable Double maxReachOverride,
        @Nullable ClipContext.Fluid fluidMode,
        boolean sprinting,
        @Nullable AccessPolicy policy,
        @Nullable BlockAim aim
    ) {
        return startOrContinueInternal(
            level, companion, target,
            TargetReachPolicy.effectiveReach(actionKind, maxReachOverride),
            sprinting, policy, false, this.allowClear, this.remainingBreakBudget,
            GoalMode.INTERACTION, actionKind, requestedFace, maxReachOverride, fluidMode, null, aim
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
            GoalMode.INTERACTION, actionKind, requestedFace, maxReachOverride, ClipContext.Fluid.NONE, bonusTargets, null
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
            GoalMode.MOVE_TO, null, null, null, ClipContext.Fluid.NONE, null, null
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
        @Nullable ClipContext.Fluid requestedFluidMode,
        @Nullable List<BlockPosDto> requestedBonusTargets, @Nullable BlockAim requestedAim
    ) {
        double effectiveRange = requestedMode == GoalMode.INTERACTION
            ? TargetReachPolicy.effectiveReach(requestedKind != null ? requestedKind : TargetReachPolicy.ActionKind.BREAK, requestedMaxReach)
            : Math.max(0.0, range);
        ClipContext.Fluid effectiveFluid = requestedFluidMode != null ? requestedFluidMode : ClipContext.Fluid.NONE;
        AccessPolicy effectivePolicy = policy != null ? policy : this.accessPolicy;
        long currentTick = resolveTick(level);
        tickBudget.resetIfNewTick(currentTick);

        if (isStopped()) {
            resetWithAbort(level, companion);
            lastReason = "Stopped";
            companion.stopAllAutonomousInput();
            return FollowStatus.BLOCKED;
        }

        BlockState targetState = requestedMode == GoalMode.INTERACTION && level.hasChunkAt(target.toBlockPos())
            ? level.getBlockState(target.toBlockPos()) : null;
        boolean isNewGoal = (goalTarget == null || !goalTarget.equals(target)
            || goalMode != requestedMode
            || (requestedMode == GoalMode.INTERACTION && interactionLevel != null
                && (interactionLevel != level || interactionState != targetState))
            || interactionKind != requestedKind
            || !Objects.equals(interactionAim, requestedAim)
            || interactionFace != requestedFace
            || interactionFluidMode != effectiveFluid
            || !Objects.equals(interactionMaxReach, requestedMaxReach));

        interactionAim = requestedAim;
        // Check if already arrived (MOVE_TO keeps original range/LOS rule; INTERACTION uses TargetReachPolicy live eye ray).
        if (requestedMode == GoalMode.INTERACTION && (isNewGoal || standSearch == null)) {
            TargetReachPolicy.ActionKind kind = requestedKind != null ? requestedKind : TargetReachPolicy.ActionKind.BREAK;
            TargetReachPolicy.HitCandidate liveHit = evaluateLiveInteractionHit(
                level, companion, effectivePolicy, target, kind, requestedFace, requestedMaxReach, effectiveFluid, interactionAim
            );
            if (liveHit.reachable()) {
                abortClearIfActive(companion);
                this.activeHitCandidate = liveHit;
                this.lastArrivedHitCandidate = liveHit;
                this.activeInteractionAimVec = liveHit.hitVec();
                this.lastStandPos = BlockPosDto.from(companion.blockPosition());
                companion.releaseAutonomousMovement();
                resetRouteState();
                this.lastReason = "ok";
                return FollowStatus.ARRIVED;
            }
            if (isNewGoal) {
                this.lastArrivedHitCandidate = null;
                this.activeHitCandidate = null;
                this.activeInteractionAimVec = Vec3.atCenterOf(target.toBlockPos());
            }
        } else if (requestedMode == GoalMode.MOVE_TO && isCloseEnough(companion, target, effectiveRange)
            && hasClearProximity(level, companion, target)) {
            abortClearIfActive(companion);
            companion.releaseAutonomousMovement();
            clearRouteForTransition(level, companion);
            return FollowStatus.ARRIVED;
        }

        if (isNewGoal
            && requestedMode == GoalMode.MOVE_TO
            && goalMode == GoalMode.MOVE_TO
            && !isFrontierSegment
            && !companion.isPassenger()
            && goalTarget != null
            && !goalTarget.equals(target)
            && !waypoints.isEmpty()
            && waypointIndex < waypoints.size()
            && Math.abs(acceptRange - effectiveRange) <= 1e-6
            && blockDist(goalTarget, target) <= TAIL_REPAIR_MAX_SHIFT) {
            tailRepairAttempts++;
            BlockPosDto companionPos = BlockPosDto.from(companion.blockPosition());
            int anchorIdx = findTailRepairAnchor(waypoints, actions, waypointIndex, companionPos, goalTarget, target);
            if (anchorIdx >= waypointIndex
                && validateWaypointRangeInLevel(level, companion, effectivePolicy, waypointIndex, anchorIdx + 1) == null) {
                BlockPosDto anchor = waypoints.get(anchorIdx);
                TerrainSnapshot tailSnap = TerrainSnapshot.capture(level, anchor, target, 5, effectivePolicy);
                RepairedRoute repaired = tryRepairRouteTail(
                    tailSnap, waypoints, actions, waypointIndex, companionPos, goalTarget, target, effectiveRange
                );
                if (repaired != null) {
                    this.goalTarget = target;
                    this.waypoints = repaired.waypoints();
                    this.actions = repaired.actions();
                    this.waypointIndex = 0;
                    this.doorOpenAttempts = 0;
                    this.lastReason = "ok";
                    this.tailRepairHits++;
                    isNewGoal = false;
                }
            }
        }

        if (isNewGoal) {
            standSearch = null;
            standSurface = null;
            if (interactionLevel != null && interactionLevel != level) lastStandPos = null;
            waypoints = List.of();
            actions = List.of();
            waypointIndex = 0;
            abortClearIfActive(companion);
            activePlacePos = null;
            activePlaceWaitTicks = 0;
            activeDoorAimTicks = 0;
            if (requestedMode == GoalMode.MOVE_TO) {
                this.activeInteractionAimVec = null;
                this.activeHitCandidate = null;
            }
            this.goalMode = requestedMode;
            this.interactionKind = requestedKind;
            this.interactionFace = requestedFace;
            this.interactionAim = requestedAim;
            this.interactionMaxReach = requestedMaxReach;
            this.interactionFluidMode = effectiveFluid;
            this.interactionBonusTargets = requestedBonusTargets != null ? List.copyOf(requestedBonusTargets) : null;
            this.replanCount = 0;
            this.stallTicks = 0;
            this.frontierSegmentCount = 0;
            this.isFrontierSegment = false;
            this.segmentTarget = null;
            this.segmentStartDistToGoal = Double.POSITIVE_INFINITY;
            if (explicitClearConfig) {
                configureClearing(requestedAllowClear, requestedBreakBudget);
            }
        }

        interactionLevel = requestedMode == GoalMode.INTERACTION ? level : null;
        interactionState = targetState;
        this.acceptRange = effectiveRange;
        this.sprint = sprinting;
        if (explicitClearConfig && !isNewGoal && !hasLocalBreakCap) {
            configureClearing(requestedAllowClear, requestedBreakBudget);
        }

        boolean needsPlan = (isNewGoal || waypoints.isEmpty() || waypointIndex >= waypoints.size());
        if (needsPlan) {
            if (goalMode == GoalMode.INTERACTION && !tickBudget.tryConsumeRecompute()) {
                companion.releaseAutonomousMovement();
                lastReason = "reach_recompute_budget_exhausted";
                return FollowStatus.MOVING;
            }
            if (!computePath(level, companion, target, effectiveRange, sprinting, effectivePolicy)) {
                companion.releaseAutonomousMovement();
                return standSearch != null ? FollowStatus.MOVING : FollowStatus.BLOCKED;
            }
        }

        // Advance past waypoints already reached (do not skip past still-closed door, still-blocked CLEAR_BLOCK, or unplaced PLACE_BLOCK)
        while (waypointIndex < waypoints.size()) {
            BlockPosDto wp = waypoints.get(waypointIndex);
            WaypointAction wpAction = actionAt(waypointIndex);
            if (wpAction == WaypointAction.OPEN_DOOR && isClosedDoorOrGate(level, wp)) {
                break;
            }
            if (wpAction == WaypointAction.CLEAR_BLOCK && findSolidClearBlock(level, wp) != null) {
                break;
            }
            if (wpAction == WaypointAction.PLACE_BLOCK) {
                if (!hasSolidSupportBelow(level, wp)) break;
                // A jump can pass through the destination before its first supported tick.
                if (!hasArrivalSupport(level, companion)) {
                    companion.releaseAutonomousMovement();
                    return FollowStatus.MOVING;
                }
            }
            double dx = (wp.x() + 0.5) - companion.getX();
            double dz = (wp.z() + 0.5) - companion.getZ();
            double expectedY = wp.y();
            double dyTol = (wpAction == WaypointAction.SWIM || companion.isInWater()) ? 0.65 : 0.45;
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
            // A final cell centre can be just inside the allowed radius while the player
            // is still outside. Keep steering instead of consuming a replan every tick.
            if (isFinalWp && !isFrontierSegment) {
                horizThresh = Math.min(0.02, effectiveRange * 0.5);
            }
            if (Math.hypot(dx, dz) < horizThresh && dy < dyTol) {
                // The live eye ray above still missed. A final centre exactly at reach can
                // be a fraction of a tick ahead. Let inertia carry us there, then raycast
                // again instead of throwing away a valid route just before arrival.
                if (isFinalWp && !isFrontierSegment && goalMode == GoalMode.INTERACTION) {
                    Vec3 velocity = companion.getDeltaMovement();
                    double distanceSq = dx * dx + dz * dz;
                    if (distanceSq > 0 && dx * velocity.x + dz * velocity.z >= distanceSq) {
                        companion.releaseAutonomousMovement();
                        return FollowStatus.MOVING;
                    }
                }
                waypointIndex++;
                stallTicks = 0;
                doorOpenAttempts = 0;
                activeDoorAimTicks = 0;
                activePlacePos = null;
                activePlaceWaitTicks = 0;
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
                    level, companion, effectivePolicy, target, kind, interactionFace, interactionMaxReach, interactionFluidMode, interactionAim
                );
                if (liveHit.reachable()) {
                    abortClearIfActive(companion);
                    this.activeHitCandidate = liveHit;
                    this.lastArrivedHitCandidate = liveHit;
                    this.activeInteractionAimVec = liveHit.hitVec();
                    this.lastStandPos = BlockPosDto.from(companion.blockPosition());
                    companion.releaseAutonomousMovement();
                    resetRouteState();
                    this.lastReason = "ok";
                    return FollowStatus.ARRIVED;
                }
                lastReason = liveHit.failureReason();
            } else if (isCloseEnough(companion, target, effectiveRange) && hasClearProximity(level, companion, target)) {
                abortClearIfActive(companion);
                companion.releaseAutonomousMovement();
                clearRouteForTransition(level, companion);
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
            abortClearIfActive(companion);
            if (replanCount > MAX_REPLANS || !computePath(level, companion, target, effectiveRange, sprinting, effectivePolicy)) {
                if (standSearch != null) {
                    companion.releaseAutonomousMovement();
                    return FollowStatus.MOVING;
                }
                lastReason = replanCount > MAX_REPLANS
                    ? "Arrival LOS/range check failed after replans for " + target.key() + " (" + lastReason + ")"
                    : lastReason;
                companion.releaseAutonomousMovement();
                return FollowStatus.BLOCKED;
            }
        }

        // Incremental sub-route revalidation over next ~6 waypoints only (never refreshes breakBudget or placeBudget)
        String invalidReason = validateRemainingWaypointsInLevel(level, companion, effectivePolicy);
        if (invalidReason != null) {
            companion.releaseAutonomousMovement();
            if ("raycast_budget_exhausted".equals(invalidReason)) {
                lastReason = invalidReason;
                return FollowStatus.MOVING;
            }
            abortClearIfActive(companion);
            activePlacePos = null;
            activePlaceWaitTicks = 0;
            activeDoorAimTicks = 0;
            if (goalMode == GoalMode.INTERACTION && !tickBudget.tryConsumeRecompute()) {
                lastReason = "reach_recompute_budget_exhausted";
                return FollowStatus.MOVING;
            }
            replanCount++;
            stallTicks = 0;
            if (replanCount > MAX_REPLANS || !computePath(level, companion, target, effectiveRange, sprinting, effectivePolicy)) {
                if (standSearch != null) return FollowStatus.MOVING;
                routeSearchExhausted = true;
                lastReason = replanCount > MAX_REPLANS
                    ? "Route invalidated repeatedly (" + invalidReason + ") toward " + target.key()
                    : invalidReason + " toward " + target.key() + " (" + lastReason + ")";
                return FollowStatus.BLOCKED;
            }
        }

        // Replan on a stall. An unplanned sideways jump can cross an unsupported corner.
        boolean awaitingAction = (activePlacePos != null || activeClearPos != null || activeDoorAimTicks > 0);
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
            abortClearIfActive(companion);
            companion.releaseAutonomousMovement();
            replanCount++;
            stallTicks = 0;
            if (replanCount > MAX_REPLANS) {
                lastReason = "Path stalled repeatedly toward " + target.key();
                return FollowStatus.BLOCKED;
            }
            if (!computePath(level, companion, target, effectiveRange, sprinting, effectivePolicy)) {
                companion.releaseAutonomousMovement();
                return standSearch != null ? FollowStatus.MOVING : FollowStatus.BLOCKED;
            }
        }

        if (waypointIndex >= waypoints.size()) {
            if (goalMode == GoalMode.INTERACTION) {
                TargetReachPolicy.ActionKind kind = interactionKind != null ? interactionKind : TargetReachPolicy.ActionKind.BREAK;
                TargetReachPolicy.HitCandidate liveHit = evaluateLiveInteractionHit(
                    level, companion, effectivePolicy, target, kind, interactionFace, interactionMaxReach, interactionFluidMode, interactionAim
                );
                abortClearIfActive(companion);
                companion.releaseAutonomousMovement();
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
            abortClearIfActive(companion);
            companion.releaseAutonomousMovement();
            if (arrived) {
                clearRouteForTransition(level, companion);
                return FollowStatus.ARRIVED;
            }
            return FollowStatus.BLOCKED;
        }

        BlockPosDto nextWp = waypoints.get(waypointIndex);
        WaypointAction action = actionAt(waypointIndex);

        if (action != WaypointAction.CLEAR_BLOCK && activeClearPos != null) {
            abortClearIfActive(companion);
        }

        // Handle openable door / fence gate interaction synchronously before walking through
        if (action == WaypointAction.OPEN_DOOR) {
            FollowStatus doorStatus = tryHandleDoorWaypoint(level, companion, nextWp, effectivePolicy);
            if (doorStatus != null) {
                return doorStatus;
            }
        }

        // Handle guarded CLEAR_BLOCK action via shared tick-driven BreakSession
        if (action == WaypointAction.CLEAR_BLOCK) {
            FollowStatus clearStatus = tryHandleClearWaypoint(level, companion, nextWp, effectivePolicy);
            if (clearStatus != null) {
                return clearStatus;
            }
        }

        // Handle guarded PLACE_BLOCK bridging & vertical pillaring via live-aimed placement
        if (action == WaypointAction.PLACE_BLOCK) {
            FollowStatus placeStatus = tryHandlePlaceWaypoint(level, companion, nextWp, effectivePolicy);
            if (placeStatus != null) {
                return placeStatus;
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
                output.steer(companion, forward, steerLeft, steerRight, false, yaw);
            } else {
                output.steer(companion, 1.0F, false, false, action == WaypointAction.JUMP, yaw);
            }
            return FollowStatus.MOVING;
        }

        boolean sneak = companion.isHeldSneak()
            || (action == WaypointAction.SNEAK && (companion.isInWater() || companion.needsEdgeSneak(dx, dz)));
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
            BlockPos nextBp = nextWp.toBlockPos();
            boolean nextWpIsWater = level.hasChunkAt(nextBp) && !level.getBlockState(nextBp).getFluidState().isEmpty();
            swimUp = shouldSwimUp(companion.getY(), nextWp.y(), nextWpIsWater, companion.isInWater());
            if (!swimUp && nextWp.y() < companion.getY() - 0.55 && companion.isInWater()) {
                sneak = true;
            }
        }

        boolean isFinalWp = (waypointIndex == waypoints.size() - 1);
        boolean allowSprint = sprinting && !sneak
            && !(isFinalWp && dist < 1.8)
            && action != WaypointAction.SNEAK
            && action != WaypointAction.CLIMB
            && action != WaypointAction.SWIM
            && action != WaypointAction.OPEN_DOOR
            && action != WaypointAction.CLEAR_BLOCK
            && action != WaypointAction.PLACE_BLOCK;
        double speed = (action == WaypointAction.SWIM) ? 0.18
            : (sneak ? 0.08
            : (action == WaypointAction.CLIMB ? 0.14
            : (allowSprint ? 0.285 : 0.215)));

        double vx = dist > 0.001 ? (dx / dist) * Math.min(speed, dist) : 0.0;
        double vz = dist > 0.001 ? (dz / dist) * Math.min(speed, dist) : 0.0;
        if (action == WaypointAction.JUMP) {
            boolean takeoffSafe = isJumpTakeoffSafe(level, companion);
            boolean headroomClear = isJumpHeadroomClear(level, companion, nextWp);
            boolean landingSafe = isJumpLandingSafe(level, nextWp);
            if (CompanionPlayer.AutonomousInputState.shouldAllowVerifiedJump(true, takeoffSafe, headroomClear, landingSafe)) {
                needJump = companion.isGrounded();
                companion.setJumpLandingVerified(needJump);
            } else {
                needJump = false;
                companion.setJumpLandingVerified(false);
                if (companion.isGrounded()) {
                    lastReason = "Jump landing unsafe or unloaded at " + nextWp.key();
                    abortClearIfActive(companion);
                    companion.releaseAutonomousMovement();
                    resetRouteState();
                    return FollowStatus.MOVING;
                }
            }
        } else {
            companion.setJumpLandingVerified(false);
        }

        AimAngles moveAim = resolveMoveAimAngles(
            goalMode,
            yaw,
            companion.getEyePosition(),
            activeInteractionAimVec,
            activeHitCandidate,
            goalTarget
        );
        output.move(companion, new Motion(vx, vz, needJump, allowSprint, sneak, climbUp, climbDown, swimUp, moveAim.yaw(), moveAim.pitch()));
        return FollowStatus.MOVING;
    }

    /**
     * Returns null once blocking cells at wp are cleared (or out of reach so caller walks closer).
     * Keeps the waypoint while breaking is IN_PROGRESS, spends budget only on confirmed completion,
     * and aborts the active BreakSession on stop, lost sight, or target failure.
     */
    @Nullable
    private FollowStatus tryHandleClearWaypoint(
        ServerLevel level,
        CompanionPlayer companion,
        BlockPosDto wp,
        @Nullable AccessPolicy policy
    ) {
        if (isStopped()) {
            abortClearIfActive(companion);
            lastReason = "Stopped before clearing block at " + wp.key();
            companion.stopAllAutonomousInput();
            return FollowStatus.BLOCKED;
        }

        BlockPos clearPos = findSolidClearBlock(level, wp);
        if (clearPos == null) {
            abortClearIfActive(companion);
            if (!level.hasChunkAt(wp.toBlockPos())) {
                lastReason = "Clear chunk unloaded at " + wp.key();
                companion.releaseAutonomousMovement();
                return FollowStatus.BLOCKED;
            }
            return null;
        }
        BlockPosDto clearDto = BlockPosDto.from(clearPos);
        if (activeClearPos != null && !activeClearPos.equals(clearDto)) {
            abortClearIfActive(companion);
        }
        if (!allowClear) {
            abortClearIfActive(companion);
            lastReason = "Clearing disabled at " + wp.key();
            companion.releaseAutonomousMovement();
            return FollowStatus.BLOCKED;
        }
        if (policy == null) {
            abortClearIfActive(companion);
            lastReason = "Refused to clear without AccessPolicy at " + wp.key();
            companion.releaseAutonomousMovement();
            return FollowStatus.BLOCKED;
        }

        int budgetNow = effectiveRemainingBreakBudget();
        if (budgetNow <= 0) {
            abortClearIfActive(companion);
            lastReason = "Break budget exhausted at " + wp.key();
            companion.releaseAutonomousMovement();
            return FollowStatus.BLOCKED;
        }

        BlockState state = level.getBlockState(clearPos);
        boolean isProtected = policy.isBlockProtectedForModify(level, clearDto);
        boolean isUnbreakable = state.getDestroySpeed(level, clearPos) < 0.0F;
        boolean hasBe = level.getBlockEntity(clearPos) != null;
        if (!canClearBlock(allowClear, budgetNow, isProtected, isUnbreakable, hasBe)) {
            abortClearIfActive(companion);
            lastReason = isProtected
                ? "Refused to clear protected block at " + clearDto.key()
                : "Cannot clear block at " + clearDto.key();
            companion.releaseAutonomousMovement();
            return FollowStatus.BLOCKED;
        }

        TargetReachPolicy.HitCandidate clearHit = TargetReachPolicy.resolveLive(
            level, companion, TargetReachPolicy.ActionKind.BREAK, clearDto, null, null,
            CLEAR_INTERACT_REACH, ClipContext.Fluid.NONE, tickBudget
        );
        if (!clearHit.reachable() || clearHit.face() == null || clearHit.hitVec() == null) {
            if ("raycast_budget_exhausted".equals(clearHit.failureReason())) {
                lastReason = clearHit.failureReason();
                return FollowStatus.MOVING;
            }
            abortClearIfActive(companion);
            double distToBlock = clearDto.distanceTo(companion.getX(), companion.getEyeY(), companion.getZ());
            if (distToBlock > CLEAR_INTERACT_REACH) {
                return null;
            }
            lastReason = clearHit.failureReason();
            companion.releaseAutonomousMovement();
            return FollowStatus.BLOCKED;
        }
        AimAngles clearAim = computeAimAngles(companion.getEyePosition(), clearHit.hitVec());
        output.move(companion, new Motion(0.0, 0.0, false, false, false, false, false, false, clearAim.yaw(), clearAim.pitch()));

        WorldInteractions.ActionResult res = output.perform(companion, new BlockRequest(Change.CLEAR, clearDto, clearHit.face(), budgetNow));
        ClearOutcomeKind outcome = interpretClearActionResult(res, findSolidClearBlock(level, wp) != null);
        return switch (outcome) {
            case CONTINUE_IN_PROGRESS -> {
                activeClearPos = clearDto;
                stallTicks = 0;
                if (res.detail() != null && res.detail().startsWith("Aiming")) {
                    activeClearAimTicks++;
                    if (activeClearAimTicks > MAX_AIM_WAIT_TICKS) {
                        abortClearIfActive(companion);
                        lastReason = "Timed out aiming to clear block at " + clearDto.key();
                        companion.releaseAutonomousMovement();
                        yield FollowStatus.BLOCKED;
                    }
                } else {
                    activeClearAimTicks = 0;
                }
                yield FollowStatus.MOVING;
            }
            case COMPLETED_MORE_BLOCKS -> {
                activeClearPos = null;
                activeClearAimTicks = 0;
                recordBlockCleared();
                stallTicks = 0;
                yield FollowStatus.MOVING;
            }
            case COMPLETED_WAYPOINT_CLEAR -> {
                activeClearPos = null;
                activeClearAimTicks = 0;
                recordBlockCleared();
                stallTicks = 0;
                yield null;
            }
            case BLOCKED -> {
                abortClearIfActive(companion);
                unconfirmedTraversal = WorldInteractions.classifyActionEffect(res).worldWriteIssued();
                lastReason = res != null ? res.detail() : "Clear action failed";
                companion.releaseAutonomousMovement();
                yield FollowStatus.BLOCKED;
            }
        };
    }

    public boolean hasUnconfirmedTraversal() {
        return unconfirmedTraversal;
    }

    private FollowStatus placeSupport(ServerLevel level, CompanionPlayer companion, BlockPosDto wp, BlockRequest request) {
        WorldInteractions.ActionResult result = output.perform(companion, request);
        var effect = WorldInteractions.classifyActionEffect(result);
        stallTicks = 0;
        if (effect.outcome() == WorldInteractions.EffectOutcome.CONFIRMED_CHANGE) {
            recordBlockPlaced();
            if (wp.equals(lastStandPos)) standSurface = null;
            if (hasSolidSupportBelow(level, wp)) {
                activePlacePos = null;
                activePlaceWaitTicks = 0;
                return FollowStatus.MOVING;
            }
            lastReason = "No solid landing after scaffold at " + request.pos().key();
        } else {
            lastReason = result.detail();
            if (!effect.worldWriteIssued() && result.status() == WorldInteractions.Status.FAILED) return FollowStatus.MOVING;
            unconfirmedTraversal = effect.worldWriteIssued();
        }
        activePlacePos = null;
        activePlaceWaitTicks = 0;
        companion.releaseAutonomousMovement();
        return FollowStatus.BLOCKED;
    }

    /**
     * Returns null once wp has solid support below it.
     * Handles synchronous scaffold bridging (sneak to edge, aim at adjacent side face) and vertical pillaring
     * (center, jump clear of target cell, aim straight down, place against Direction.UP).
     */
    @Nullable
    private FollowStatus tryHandlePlaceWaypoint(
        ServerLevel level,
        CompanionPlayer companion,
        BlockPosDto wp,
        @Nullable AccessPolicy policy
    ) {
        if (isStopped()) {
            activePlacePos = null;
            activePlaceWaitTicks = 0;
            lastReason = "Stopped before placing block at " + wp.key();
            companion.stopAllAutonomousInput();
            return FollowStatus.BLOCKED;
        }
        BlockPos targetBelow = wp.toBlockPos().below();
        if (!level.hasChunkAt(targetBelow)) {
            activePlacePos = null;
            activePlaceWaitTicks = 0;
            lastReason = "Place chunk unloaded at " + wp.key();
            companion.releaseAutonomousMovement();
            return FollowStatus.BLOCKED;
        }
        BlockState belowState = level.getBlockState(targetBelow);
        if (!belowState.getCollisionShape(level, targetBelow).isEmpty()) {
            activePlacePos = null;
            activePlaceWaitTicks = 0;
            return null;
        }
        if (!allowPlace) {
            activePlacePos = null;
            activePlaceWaitTicks = 0;
            lastReason = "Placing disabled at " + wp.key();
            companion.releaseAutonomousMovement();
            return FollowStatus.BLOCKED;
        }
        if (policy == null) {
            activePlacePos = null;
            activePlaceWaitTicks = 0;
            lastReason = "Refused to place without AccessPolicy at " + wp.key();
            companion.releaseAutonomousMovement();
            return FollowStatus.BLOCKED;
        }
        int budgetNow = effectiveRemainingPlaceBudget();
        if (budgetNow <= 0) {
            activePlacePos = null;
            activePlaceWaitTicks = 0;
            lastReason = "Place budget exhausted at " + wp.key();
            companion.releaseAutonomousMovement();
            return FollowStatus.BLOCKED;
        }
        BlockPosDto placeDto = BlockPosDto.from(targetBelow);
        if (policy.isBlockProtectedForModify(level, placeDto)) {
            activePlacePos = null;
            activePlaceWaitTicks = 0;
            lastReason = "Refused to place protected block at " + placeDto.key();
            companion.releaseAutonomousMovement();
            return FollowStatus.BLOCKED;
        }
        if (TerrainSnapshot.isHazardBlock(belowState) || !belowState.canBeReplaced()) {
            activePlacePos = null;
            activePlaceWaitTicks = 0;
            lastReason = "Placement cell not replaceable at " + placeDto.key();
            companion.releaseAutonomousMovement();
            return FollowStatus.BLOCKED;
        }
        if (output.scaffolds(companion).slot() < 0) {
            activePlacePos = null;
            activePlaceWaitTicks = 0;
            lastReason = "No safe scaffold block available for PLACE_BLOCK at " + placeDto.key();
            companion.releaseAutonomousMovement();
            return FollowStatus.BLOCKED;
        }

        if (!placeDto.equals(activePlacePos)) {
            activePlacePos = placeDto;
            activePlaceWaitTicks = 0;
        }
        activePlaceWaitTicks++;
        if (activePlaceWaitTicks > MAX_PLACE_WAIT_TICKS) {
            activePlacePos = null;
            activePlaceWaitTicks = 0;
            lastReason = "Timed out attempting PLACE_BLOCK at " + placeDto.key();
            companion.releaseAutonomousMovement();
            return FollowStatus.BLOCKED;
        }

        BlockPosDto prevWp = waypointIndex > 0 ? waypoints.get(waypointIndex - 1) : null;
        boolean isPillar = prevWp != null
            ? (prevWp.x() == wp.x() && prevWp.z() == wp.z() && wp.y() == prevWp.y() + 1)
            : (Math.hypot((wp.x() + 0.5) - companion.getX(), (wp.z() + 0.5) - companion.getZ()) < 0.55
                && wp.y() > companion.blockPosition().getY());

        if (isPillar) {
            BlockPos supportMc = targetBelow.below();
            BlockPosDto supportDto = BlockPosDto.from(supportMc);
            if (!level.hasChunkAt(supportMc)) {
                activePlacePos = null;
                activePlaceWaitTicks = 0;
                lastReason = "Pillar support chunk unloaded at " + supportDto.key();
                companion.releaseAutonomousMovement();
                return FollowStatus.BLOCKED;
            }
            if (policy.isBlockProtectedForModify(level, supportDto)) {
                activePlacePos = null;
                activePlaceWaitTicks = 0;
                lastReason = "Pillar support block is protected at " + supportDto.key();
                companion.releaseAutonomousMovement();
                return FollowStatus.BLOCKED;
            }
            double cdx = (targetBelow.getX() + 0.5) - companion.getX();
            double cdz = (targetBelow.getZ() + 0.5) - companion.getZ();
            double cDist = Math.hypot(cdx, cdz);
            double vx = cDist > 0.08 ? (cdx / cDist) * Math.min(0.12, cDist) : 0.0;
            double vz = cDist > 0.08 ? (cdz / cDist) * Math.min(0.12, cDist) : 0.0;
            Vec3 aimVec = new Vec3(targetBelow.getX() + 0.5, targetBelow.getY(), targetBelow.getZ() + 0.5);
            AimAngles pillarAim = computeAimAngles(companion.getEyePosition(), aimVec);

            if (!isPillarHeightCleared(companion.getY(), wp.y())) {
                boolean readyJump = cDist <= 0.20 && hasArrivalSupport(level, companion)
                    && canStartPillarJump(companion.getXRot());
                boolean pillarHeadClear = level.hasChunkAt(wp.toBlockPos())
                    && level.hasChunkAt(wp.toBlockPos().above())
                    && !TerrainSnapshot.isHazardBlock(level.getBlockState(wp.toBlockPos()))
                    && !TerrainSnapshot.isHazardBlock(level.getBlockState(wp.toBlockPos().above()))
                    && isPassableCellInLevel(level, wp.toBlockPos(), level.getBlockState(wp.toBlockPos()))
                    && isPassableCellInLevel(level, wp.toBlockPos().above(), level.getBlockState(wp.toBlockPos().above()));
                companion.setJumpLandingVerified(readyJump && pillarHeadClear);
                output.move(companion, new Motion(vx, vz, readyJump && pillarHeadClear, false, false, false, false, false, pillarAim.yaw(), pillarAim.pitch()));
                stallTicks = 0;
                return FollowStatus.MOVING;
            }
            companion.setJumpLandingVerified(false);
            output.move(companion, new Motion(vx, vz, false, false, false, false, false, false, pillarAim.yaw(), pillarAim.pitch()));
            TargetReachPolicy.HitCandidate livePillarLook = TargetReachPolicy.resolveLookHitLive(
                level, companion, TargetReachPolicy.ActionKind.PLACE, placeDto, supportDto, Direction.UP,
                TargetReachPolicy.DEFAULT_BLOCK_REACH, ClipContext.Fluid.NONE, null
            );
            if (!livePillarLook.reachable()) {
                stallTicks = 0;
                lastReason = livePillarLook.failureReason();
                return FollowStatus.MOVING;
            }
            return placeSupport(level, companion, wp, new BlockRequest(Change.SCAFFOLD, placeDto, Direction.UP, budgetNow, true));
        }

        // Loss of live footing cancels the lean. An unsupported eye position cannot authorize a click.
        if (!hasArrivalSupport(level, companion)) {
            companion.releaseAutonomousMovement();
            lastReason = "No bridge footing at " + placeDto.key();
            return FollowStatus.BLOCKED;
        }
        // Bridge branch: place against any reachable solid adjacent support face; otherwise sneak to edge.
        TargetReachPolicy.HitCandidate hit = evaluateLiveInteractionHit(
            level, companion, policy, placeDto, TargetReachPolicy.ActionKind.PLACE, null, null, ClipContext.Fluid.NONE, null
        );
        if (hit.reachable() && hit.face() != null && hit.hitVec() != null) {
            AimAngles bridgeAim = computeAimAngles(companion.getEyePosition(), hit.hitVec());
            output.move(companion, new Motion(0.0, 0.0, false, false, true, false, false, false, bridgeAim.yaw(), bridgeAim.pitch()));
            String dimId = AccessPolicy.dimensionIdOf(level);
            AccessPolicy.ContainerAccess placeAccess = policy.checkContainerAccess(level, placeDto);
            TargetReachPolicy.HitCandidate liveBridgeLook = TargetReachPolicy.resolveLookHitLive(
                level, companion, TargetReachPolicy.ActionKind.PLACE, placeDto, null, null,
                TargetReachPolicy.DEFAULT_BLOCK_REACH, ClipContext.Fluid.NONE,
                supportDto -> {
                    boolean loaded = level.hasChunkAt(supportDto.toBlockPos());
                    AccessPolicy.ContainerAccess access = loaded
                        ? policy.checkContainerAccess(level, supportDto)
                        : AccessPolicy.ContainerAccess.UNLOADED;
                    return WorldInteractions.checkPlaceProtection(
                        policy, dimId, placeDto, true, placeAccess, supportDto, loaded, access
                    ) == null;
                }
            );
            if (!liveBridgeLook.reachable() || liveBridgeLook.face() == null) {
                stallTicks = 0;
                lastReason = liveBridgeLook.failureReason();
                return FollowStatus.MOVING;
            }
            return placeSupport(level, companion, wp, new BlockRequest(Change.SCAFFOLD, placeDto, liveBridgeLook.face(), budgetNow));
        }

        if ("raycast_budget_exhausted".equals(hit.failureReason())) {
            stallTicks = 0;
            lastReason = hit.failureReason();
            return FollowStatus.MOVING;
        }

        Vec3 leanTarget = computeOutwardLeanTarget(level, companion, placeDto, null);
        double edgeX;
        double edgeZ;
        Vec3 faceAim;
        if (leanTarget != null) {
            edgeX = leanTarget.x;
            edgeZ = leanTarget.z;
            double fdx = (placeDto.x() + 0.5) - edgeX;
            double fdz = (placeDto.z() + 0.5) - edgeZ;
            Direction aimFace = Math.abs(fdx) >= Math.abs(fdz)
                ? (fdx >= 0.0 ? Direction.EAST : Direction.WEST)
                : (fdz >= 0.0 ? Direction.SOUTH : Direction.NORTH);
            BlockPos supportMc = placeDto.toBlockPos().relative(aimFace.getOpposite());
            Vec3 computedFaceAim = null;
            if (level.hasChunkAt(supportMc)) {
                VoxelShape shape = level.getBlockState(supportMc).getCollisionShape(level, supportMc);
                if (!shape.isEmpty()) {
                    var box = TargetReachPolicy.selectSupportBoxForStanding(shape.toAabbs(), supportMc, companion.getY());
                    if (box != null) {
                        computedFaceAim = TargetReachPolicy.supportFaceCenter(box, supportMc, aimFace);
                    }
                }
            }
            faceAim = computedFaceAim != null
                ? computedFaceAim
                : new Vec3(
                    placeDto.x() + 0.5 - aimFace.getStepX() * 0.5,
                    wp.y() - 0.35,
                    placeDto.z() + 0.5 - aimFace.getStepZ() * 0.5
                );
        } else {
            int supportX = prevWp != null ? prevWp.x() : Mth.floor(companion.getX());
            int supportZ = prevWp != null ? prevWp.z() : Mth.floor(companion.getZ());
            int dirX = Integer.compare(wp.x(), supportX);
            int dirZ = Integer.compare(wp.z(), supportZ);
            if (dirX == 0 && dirZ == 0) {
                double rawDx = (wp.x() + 0.5) - companion.getX();
                double rawDz = (wp.z() + 0.5) - companion.getZ();
                if (Math.abs(rawDx) >= Math.abs(rawDz)) {
                    dirX = rawDx >= 0.0 ? 1 : -1;
                } else {
                    dirZ = rawDz >= 0.0 ? 1 : -1;
                }
            }
            edgeX = supportX + 0.5 + dirX * 0.70;
            edgeZ = supportZ + 0.5 + dirZ * 0.70;
            faceAim = new Vec3(supportX + 0.5 + dirX * 0.5, wp.y() - 0.35, supportZ + 0.5 + dirZ * 0.5);
        }
        double edx = edgeX - companion.getX();
        double edz = edgeZ - companion.getZ();
        double eDist = Math.hypot(edx, edz);
        double vx = eDist > 0.03 ? (edx / eDist) * Math.min(0.08, eDist) : 0.0;
        double vz = eDist > 0.03 ? (edz / eDist) * Math.min(0.08, eDist) : 0.0;
        AimAngles bridgeAim = computeAimAngles(companion.getEyePosition(), faceAim);
        output.move(companion, new Motion(vx, vz, false, false, true, false, false, false, bridgeAim.yaw(), bridgeAim.pitch()));
        stallTicks = 0;
        lastReason = hit.failureReason();
        return FollowStatus.MOVING;
    }

    /**
     * Returns a safe sneak-edge target point on an adjacent solid support block (full block, slab,
     * stair, or narrow ledge) derived from TargetReachPolicy geometry so PathFollower and
     * WorldActionHandler evaluate the exact same overhanging support and visible face.
     */
    @Nullable
    public static Vec3 computeOutwardLeanTarget(
        ServerLevel level,
        CompanionPlayer companion,
        BlockPosDto placePos,
        @Nullable Direction requestedFace
    ) {
        if (level == null || companion == null || placePos == null) {
            return null;
        }
        CompanionPlayer.AutonomousInputState.FootprintSampler sampler =
            new CompanionPlayer.AutonomousInputState.FootprintSampler() {
                @Override
                public boolean isLoaded(BlockPos pos) {
                    return level.hasChunkAt(pos);
                }

                @Override
                public boolean isHazard(BlockPos pos) {
                    return level.hasChunkAt(pos) && CompanionPlayer.isEdgeHazardState(level.getBlockState(pos));
                }

                @Override
                public boolean isWater(BlockPos pos) {
                    return level.hasChunkAt(pos) && level.getBlockState(pos).getFluidState().is(FluidTags.WATER);
                }

                @Override
                public List<net.minecraft.world.phys.AABB> getCollisionBoxes(BlockPos pos) {
                    if (!level.hasChunkAt(pos)) {
                        return List.of();
                    }
                    VoxelShape shape = level.getBlockState(pos).getCollisionShape(level, pos);
                    return shape.isEmpty() ? List.of() : shape.toAabbs();
                }
            };
        return computeOutwardLeanTarget(
            sampler,
            companion.getX(),
            companion.getY(),
            companion.getZ(),
            companion.getBbWidth() * 0.5 - 0.01,
            placePos,
            requestedFace
        );
    }

    @Nullable
    public static Vec3 computeOutwardLeanTarget(
        CompanionPlayer.AutonomousInputState.FootprintSampler sampler,
        double playerX,
        double playerY,
        double playerZ,
        double halfWidth,
        BlockPosDto placePos,
        @Nullable Direction requestedFace
    ) {
        if (sampler == null || placePos == null) {
            return null;
        }
        if (requestedFace != null && requestedFace.getAxis().isVertical()) {
            return null;
        }
        BlockPos placeMc = placePos.toBlockPos();
        if (!sampler.isLoaded(placeMc) || sampler.isHazard(placeMc)) {
            return null;
        }

        Vec3 best = null;
        boolean bestFullFootprint = false;
        double bestDist = Double.POSITIVE_INFINITY;
        List<Direction> faces = requestedFace != null
            ? List.of(requestedFace)
            : List.of(Direction.NORTH, Direction.SOUTH, Direction.WEST, Direction.EAST);
        for (Direction face : faces) {
            BlockPos supportMc = placeMc.relative(face.getOpposite());
            if (!sampler.isLoaded(supportMc) || sampler.isHazard(supportMc)) {
                continue;
            }
            List<net.minecraft.world.phys.AABB> boxes = sampler.getCollisionBoxes(supportMc);
            if (boxes.isEmpty()) {
                continue;
            }
            net.minecraft.world.phys.AABB supportBox = TargetReachPolicy.selectSupportBoxForStanding(boxes, supportMc, playerY);
            if (supportBox == null) {
                continue;
            }
            double supportTop = supportMc.getY() + supportBox.maxY;
            int headBaseY = Math.max(supportMc.getY() + 1, Mth.floor(supportTop - 1e-4));
            BlockPos headA = new BlockPos(supportMc.getX(), headBaseY, supportMc.getZ());
            BlockPos headB = headA.above();
            if (!sampler.isLoaded(headA) || !sampler.isLoaded(headB)
                || sampler.isHazard(headA) || sampler.isHazard(headB)
                || !sampler.getCollisionBoxes(headA).isEmpty()
                || !sampler.getCollisionBoxes(headB).isEmpty()) {
                continue;
            }
            double supportCx = supportMc.getX() + (supportBox.minX + supportBox.maxX) * 0.5;
            double supportCz = supportMc.getZ() + (supportBox.minZ + supportBox.maxZ) * 0.5;
            double supportDist = Math.hypot(supportCx - playerX, supportCz - playerZ);
            if (supportDist > 1.6) {
                continue;
            }
            boolean supportSafe = CompanionPlayer.AutonomousInputState.hasSafeFootprint(
                sampler, supportCx, supportTop, supportCz, halfWidth, true
            );
            Vec3 lean = TargetReachPolicy.outerEdgeLeanPoint(supportBox, supportMc, playerY, halfWidth, face);
            boolean edgeSneakSafe = CompanionPlayer.AutonomousInputState.hasSafeFootprint(
                sampler, lean.x, supportTop, lean.z, halfWidth, true
            );
            if (!supportSafe || !edgeSneakSafe) {
                continue;
            }
            boolean edgeFullSafe = CompanionPlayer.AutonomousInputState.hasSafeFootprint(
                sampler, lean.x, supportTop, lean.z, halfWidth, false
            );
            boolean better = best == null
                || (supportDist < bestDist - 1e-6)
                || (Math.abs(supportDist - bestDist) <= 1e-6 && edgeFullSafe && !bestFullFootprint);
            if (better) {
                best = lean;
                bestFullFootprint = edgeFullSafe;
                bestDist = supportDist;
            }
        }
        return best;
    }

    private static boolean hasSolidSupportBelow(ServerLevel level, BlockPosDto wp) {
        BlockPos below = wp.toBlockPos().below();
        if (!level.hasChunkAt(below)) {
            return false;
        }
        BlockState state = level.getBlockState(below);
        return !TerrainSnapshot.isHazardBlock(state) && !state.getCollisionShape(level, below).isEmpty();
    }

    private static boolean isJumpTakeoffSafe(ServerLevel level, CompanionPlayer companion) {
        BlockPos cur = companion.blockPosition();
        BlockPos below = cur.below();
        if (!level.hasChunkAt(cur) || !level.hasChunkAt(below)) {
            return false;
        }
        BlockState curState = level.getBlockState(cur);
        BlockState belowState = level.getBlockState(below);
        if (TerrainSnapshot.isHazardBlock(curState) || TerrainSnapshot.isHazardBlock(belowState)) {
            return false;
        }
        return !curState.getCollisionShape(level, cur).isEmpty()
            || !belowState.getCollisionShape(level, below).isEmpty();
    }

    private static boolean isJumpHeadroomClear(ServerLevel level, CompanionPlayer companion, BlockPosDto nextWp) {
        BlockPos compAbove1 = companion.blockPosition().above();
        BlockPos compAbove2 = compAbove1.above();
        if (!level.hasChunkAt(compAbove1) || !level.hasChunkAt(compAbove2)) {
            return false;
        }
        if (!isPassableCellInLevel(level, compAbove1, level.getBlockState(compAbove1))
            || !isPassableCellInLevel(level, compAbove2, level.getBlockState(compAbove2))) {
            return false;
        }
        BlockPos nextFeet = nextWp.toBlockPos();
        BlockPos nextHead = nextFeet.above();
        if (!level.hasChunkAt(nextFeet) || !level.hasChunkAt(nextHead)) {
            return false;
        }
        BlockState feetState = level.getBlockState(nextFeet);
        boolean lowSupport = isLowSupportInLevel(level, nextFeet, feetState);
        if ((!lowSupport && !isPassableCellInLevel(level, nextFeet, feetState))
            || !isPassableCellInLevel(level, nextHead, level.getBlockState(nextHead))) {
            return false;
        }
        if (lowSupport) {
            BlockPos nextAbove2 = nextFeet.above(2);
            if (!level.hasChunkAt(nextAbove2)
                || !isPassableCellInLevel(level, nextAbove2, level.getBlockState(nextAbove2))) {
                return false;
            }
        }
        return true;
    }

    private static boolean isJumpLandingSafe(ServerLevel level, BlockPosDto nextWp) {
        BlockPos feet = nextWp.toBlockPos();
        BlockPos head = feet.above();
        BlockPos below = feet.below();
        if (!level.hasChunkAt(feet) || !level.hasChunkAt(head) || !level.hasChunkAt(below)) {
            return false;
        }
        BlockState feetState = level.getBlockState(feet);
        BlockState headState = level.getBlockState(head);
        BlockState belowState = level.getBlockState(below);
        if (TerrainSnapshot.isHazardBlock(feetState)
            || TerrainSnapshot.isHazardBlock(headState)
            || TerrainSnapshot.isHazardBlock(belowState)) {
            return false;
        }
        if (isLowSupportInLevel(level, feet, feetState)) {
            return isPassableCellInLevel(level, head, headState);
        }
        return isPassableCellInLevel(level, feet, feetState)
            && isPassableCellInLevel(level, head, headState)
            && !belowState.getCollisionShape(level, below).isEmpty();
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
        return !st.getCollisionShape(level, pos).isEmpty();
    }

    // A floor can still pass the solid-floor check after its height or footprint changes.
    private record StandSurface(List<AABB> below, List<AABB> feet, float waterHeight) {
        static StandSurface read(ServerLevel level, BlockPos pos) {
            BlockPos support = pos.below();
            var fluid = level.getFluidState(pos);
            return new StandSurface(level.getBlockState(support).getCollisionShape(level, support).toAabbs(),
                level.getBlockState(pos).getCollisionShape(level, pos).toAabbs(),
                fluid.isEmpty() ? 0 : fluid.getHeight(level, pos));
        }
    }

    @Nullable
    private String validateRemainingWaypointsInLevel(
        ServerLevel level,
        CompanionPlayer companion,
        @Nullable AccessPolicy policy
    ) {
        int end = Math.min(waypoints.size(), waypointIndex + VALIDATE_LOOKAHEAD_WAYPOINTS);
        String reason = validateWaypointRangeInLevel(level, companion, policy, waypointIndex, end);
        if (reason != null || goalMode != GoalMode.INTERACTION || activeHitCandidate == null
            || activeHitCandidate.hitVec() == null || lastStandPos == null) return reason;

        BlockPos feet = lastStandPos.toBlockPos();
        if (!level.hasChunkAt(feet)) return "unloaded_at_" + lastStandPos.key();
        var surface = StandSurface.read(level, feet);
        if (standSurface != null && !surface.equals(standSurface)) {
            return "stand_surface_changed_at_" + lastStandPos.key();
        }
        standSurface = surface;

        // A route can aim through a future opening or at a support still to be placed.
        // Compare live first hits from the same planned eye. Only the current eye can authorize a click.
        BlockPos expected = activeHitCandidate.hitBlockPos();
        if (policy != null && activeHitCandidate.supportPos() != null
            && policy.isBlockProtectedForModify(level, activeHitCandidate.supportPos())) {
            return "protected_support_at_" + activeHitCandidate.supportPos().key();
        }
        if (!tickBudget.tryConsumeRaycast()) return "raycast_budget_exhausted";
        if (plannedEye == null) {
            plannedEye = Vec3.atBottomCenterOf(lastStandPos.toBlockPos()).add(0, companion.getEyeHeight(), 0);
        }
        Vec3 aim = activeHitCandidate.hitVec();
        var hit = TargetReachPolicy.clipFirstHit(level, companion, plannedEye,
            aim.add(aim.subtract(plannedEye).normalize().scale(0.001)), interactionFluidMode);
        if (hit.kind() == TargetReachPolicy.RayHitKind.UNLOADED) {
            return "unloaded_at_" + BlockPosDto.from(hit.blockPos()).key();
        }
        boolean matches = expected.equals(hit.blockPos()) && activeHitCandidate.face() == hit.face()
            && hit.hitVec() != null && plannedEye.distanceTo(hit.hitVec()) <= acceptRange + 1e-6
            && (interactionAim == null || interactionAim.acceptsPoint(expected, hit.face(), hit.hitVec())
                && interactionAim.reachableFrom(plannedEye, hit.hitVec()));
        if (!matches && (lastSight != null ? !lastSight.equals(hit)
            : !actions.contains(WaypointAction.CLEAR_BLOCK) && !actions.contains(WaypointAction.PLACE_BLOCK)
                && !actions.contains(WaypointAction.OPEN_DOOR))) {
            return "sight_lost_at_" + BlockPosDto.from(hit.blockPos() != null ? hit.blockPos() : expected).key();
        }
        lastSight = hit;
        return null;
    }

    @Nullable
    private String validateWaypointRangeInLevel(
        ServerLevel level,
        CompanionPlayer companion,
        @Nullable AccessPolicy policy,
        int startIdx,
        int endExclusive
    ) {
        int remainingBudgetCheck = -1;
        int remainingPlaceBudgetCheck = -1;
        boolean mounted = companion.isPassenger();
        Entity vehicle = mounted ? companion.getVehicle() : null;
        int neededMountY = mounted && vehicle != null
            ? Math.max(2, (int) Math.ceil(vehicle.getBbHeight() + 1.2))
            : 0;
        boolean wideMount = mounted && vehicle != null && vehicle.getBbWidth() > 1.0;

        int end = Math.min(waypoints.size(), endExclusive);
        for (int i = Math.max(0, startIdx); i < end; i++) {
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
                if (act == WaypointAction.CLIMB
                    || act == WaypointAction.OPEN_DOOR
                    || act == WaypointAction.CLEAR_BLOCK
                    || act == WaypointAction.PLACE_BLOCK) {
                    return "mounted_disallowed_" + act.name();
                }
                if (!hasMountedClearanceInLevel(level, bp, neededMountY, wideMount)) {
                    return "mounted_clearance_blocked_at_" + wp.key();
                }
            }
            if (act == WaypointAction.CLEAR_BLOCK) {
                if (below.getCollisionShape(level, bp.below()).isEmpty()) {
                    return "floor_missing_at_" + BlockPosDto.from(bp.below()).key();
                }
                for (BlockPos candidate : new BlockPos[]{bp, bp.above()}) {
                    if (!isBlockingSolidOrDoor(level, candidate)) {
                        continue;
                    }
                    BlockPosDto cDto = BlockPosDto.from(candidate);
                    BlockState cs = level.getBlockState(candidate);
                    boolean isProtected = policy != null && policy.isBlockProtectedForModify(level, cDto);
                    boolean isUnbreakable = cs.getDestroySpeed(level, candidate) < 0.0F;
                    boolean hasBe = level.getBlockEntity(candidate) != null;
                    if (remainingBudgetCheck < 0) remainingBudgetCheck = effectiveRemainingBreakBudget();
                    if (!canClearBlock(allowClear, remainingBudgetCheck, isProtected, isUnbreakable, hasBe) || policy == null) {
                        return isProtected ? "protected_clear_at_" + cDto.key() : "clear_denied_at_" + cDto.key();
                    }
                    remainingBudgetCheck--;
                }
            } else if (act == WaypointAction.PLACE_BLOCK) {
                if (!isPassableCellInLevel(level, bp, feet) || !isPassableCellInLevel(level, bp.above(), head)) {
                    return "place_body_blocked_at_" + wp.key();
                }
                if (below.getCollisionShape(level, bp.below()).isEmpty()) {
                    BlockPosDto bDto = BlockPosDto.from(bp.below());
                    boolean isProtected = policy != null && policy.isBlockProtectedForModify(level, bDto);
                    if (remainingPlaceBudgetCheck < 0) remainingPlaceBudgetCheck = effectiveRemainingPlaceBudget();
                    if (!allowPlace || policy == null || remainingPlaceBudgetCheck <= 0 || isProtected || !below.canBeReplaced()) {
                        return isProtected ? "protected_place_at_" + bDto.key() : "place_denied_at_" + bDto.key();
                    }
                    remainingPlaceBudgetCheck--;
                }
            } else if (act == WaypointAction.OPEN_DOOR) {
                if (!isBlockClosedDoorOrGate(feet) && !isPassableCellInLevel(level, bp, feet)) {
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
                boolean isOpenWater = (feet.getFluidState().is(FluidTags.WATER)
                    || feet.getFluidState().is(Fluids.WATER)
                    || feet.getFluidState().is(Fluids.FLOWING_WATER))
                    && feet.getCollisionShape(level, bp).isEmpty();
                boolean needsSolidFloor = !onLowSupport
                    && !isClimbableInLevel(level, bp, feet)
                    && !isOpenWater;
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
     * Returns MOVING while retrying, or BLOCKED on unloaded chunk / protected / non-openable / exceeded retries.
     */
    @Nullable
    private FollowStatus tryHandleDoorWaypoint(
        ServerLevel level,
        CompanionPlayer companion,
        BlockPosDto wp,
        @Nullable AccessPolicy policy
    ) {
        if (isStopped()) {
            activeDoorAimTicks = 0;
            lastReason = "Stopped before opening door at " + wp.key();
            companion.stopAllAutonomousInput();
            return FollowStatus.BLOCKED;
        }

        BlockPos doorPos = findClosedDoorBlock(level, wp);
        if (doorPos == null) {
            BlockPos basePos = wp.toBlockPos();
            if (!level.hasChunkAt(basePos)) {
                activeDoorAimTicks = 0;
                lastReason = "Door chunk unloaded at " + wp.key();
                companion.releaseAutonomousMovement();
                return FollowStatus.BLOCKED;
            }
            doorOpenAttempts = 0;
            activeDoorAimTicks = 0;
            return null;
        }

        BlockState state = level.getBlockState(doorPos);
        if (state.getBlock() instanceof DoorBlock door && !door.type().canOpenByHand()) {
            activeDoorAimTicks = 0;
            lastReason = "Door is not openable by hand at " + wp.key();
            companion.releaseAutonomousMovement();
            return FollowStatus.BLOCKED;
        }

        BlockPosDto doorDto = BlockPosDto.from(doorPos);
        if (policy == null) {
            activeDoorAimTicks = 0;
            lastReason = "Refused to open door without AccessPolicy at " + doorDto.key();
            companion.releaseAutonomousMovement();
            return FollowStatus.BLOCKED;
        }
        if (policy.isBlockProtectedForModify(level, doorDto)) {
            activeDoorAimTicks = 0;
            lastReason = "Door is protected at " + doorDto.key();
            companion.releaseAutonomousMovement();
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
                activeDoorAimTicks = 0;
                // Walk closer first
                return null;
            }
            activeDoorAimTicks = 0;
            lastReason = doorHit.failureReason();
            companion.releaseAutonomousMovement();
            return FollowStatus.BLOCKED;
        }

        AimAngles doorAim = computeAimAngles(companion.getEyePosition(), doorHit.hitVec());
        // Keep gentle forward pace when still approaching doorway; avoid dead-stop freeze
        double ddx = (doorDto.x() + 0.5) - companion.getX();
        double ddz = (doorDto.z() + 0.5) - companion.getZ();
        double dDist = Math.hypot(ddx, ddz);
        double doorVx = dDist > 1.35 ? (ddx / dDist) * 0.14 : 0.0;
        double doorVz = dDist > 1.35 ? (ddz / dDist) * 0.14 : 0.0;
        output.move(companion, new Motion(doorVx, doorVz, false, false, false, false, false, false, doorAim.yaw(), doorAim.pitch()));

        TargetReachPolicy.HitCandidate liveDoorLook = TargetReachPolicy.resolveLookHitLive(
            level, companion, TargetReachPolicy.ActionKind.USE_BLOCK, doorDto, null, null,
            DOOR_INTERACT_REACH, ClipContext.Fluid.NONE, null
        );
        if (!liveDoorLook.reachable() || liveDoorLook.face() == null) {
            activeDoorAimTicks++;
            stallTicks = 0;
            if (activeDoorAimTicks > MAX_AIM_WAIT_TICKS) {
                activeDoorAimTicks = 0;
                lastReason = "Timed out aiming at door " + doorDto.key();
                companion.releaseAutonomousMovement();
                return FollowStatus.BLOCKED;
            }
            return FollowStatus.MOVING;
        }
        activeDoorAimTicks = 0;

        doorOpenAttempts++;
        if (doorOpenAttempts > MAX_DOOR_OPEN_ATTEMPTS) {
            lastReason = "Failed to open door at " + doorDto.key();
            companion.releaseAutonomousMovement();
            return FollowStatus.BLOCKED;
        }

        Direction face = liveDoorLook.face();
        WorldInteractions.ActionResult res = output.perform(companion, new BlockRequest(Change.DOOR, doorDto, face, 0));
        if (res.status() != WorldInteractions.Status.COMPLETED_ACTION) {
            unconfirmedTraversal = WorldInteractions.classifyActionEffect(res).worldWriteIssued();
            lastReason = res.detail();
            companion.releaseAutonomousMovement();
            return FollowStatus.BLOCKED;
        }
        if (!isClosedDoorOrGate(level, wp)) {
            doorOpenAttempts = 0;
            stallTicks = 0;
            return null;
        }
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

    public static boolean shouldSwimUp(double currentY, int nextWpY, boolean nextWpIsWater, boolean inWater) {
        if (!inWater) {
            return false;
        }
        if (nextWpY > currentY + 0.15) {
            return true;
        }
        return !nextWpIsWater && nextWpY >= currentY - 0.15;
    }

    public static boolean canStartPillarJump(float currentPitchDeg) {
        return currentPitchDeg >= 78.0F;
    }

    public static boolean isPillarHeightCleared(double currentY, int wpY) {
        return currentY >= wpY + 0.01;
    }

    private TargetReachPolicy.HitCandidate evaluateLiveInteractionHit(
        ServerLevel level,
        CompanionPlayer companion,
        @Nullable AccessPolicy policy,
        BlockPosDto target,
        TargetReachPolicy.ActionKind kind,
        @Nullable Direction requestedFace,
        @Nullable Double maxReachOverride,
        @Nullable ClipContext.Fluid fluidMode, @Nullable BlockAim aim
    ) {
        if (!hasArrivalSupport(level, companion)) {
            return TargetReachPolicy.HitCandidate.unreachable(target, null, requestedFace, target, "No safe footing yet");
        }
        ClipContext.Fluid effectiveFluid = fluidMode != null ? fluidMode : ClipContext.Fluid.NONE;
        if (kind == TargetReachPolicy.ActionKind.PLACE) {
            BlockPos targetMc = target.toBlockPos();
            if (companion.getBoundingBox().intersects(new net.minecraft.world.phys.AABB(targetMc))) {
                return TargetReachPolicy.HitCandidate.unreachable(
                    target, null, requestedFace, target, "Companion stands inside placement target " + target.key()
                );
            }
        }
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
                }, aim
            );
        }
        BlockPosDto explicitSupport = (kind == TargetReachPolicy.ActionKind.PLACE && requestedFace != null)
            ? BlockPosDto.from(target.toBlockPos().relative(requestedFace.getOpposite()))
            : null;
        return TargetReachPolicy.resolveLive(
            level, companion, kind, target, explicitSupport, requestedFace,
            maxReachOverride, effectiveFluid, tickBudget, null, aim
        );
    }

    private static double blockDist(BlockPosDto a, BlockPosDto b) {
        double dx = a.x() - b.x();
        double dy = a.y() - b.y();
        double dz = a.z() - b.z();
        return Math.sqrt(dx * dx + dy * dy + dz * dz);
    }

    private static int findTailRepairAnchor(
        List<BlockPosDto> currentWaypoints,
        List<WaypointAction> currentActions,
        int currentIndex,
        BlockPosDto companionPos,
        BlockPosDto oldTarget,
        BlockPosDto newTarget
    ) {
        if (oldTarget == null || newTarget == null || oldTarget.equals(newTarget)) {
            return -1;
        }
        if (currentWaypoints == null || currentWaypoints.isEmpty()
            || currentIndex < 0 || currentIndex >= currentWaypoints.size()) {
            return -1;
        }
        if (blockDist(oldTarget, newTarget) > TAIL_REPAIR_MAX_SHIFT) {
            return -1;
        }
        double compToNew = blockDist(companionPos, newTarget);
        int maxIdx = Math.min(currentWaypoints.size() - 1, currentIndex + TAIL_REPAIR_MAX_PREFIX);
        int bestIdx = -1;
        double bestAnchorToNew = Double.POSITIVE_INFINITY;
        for (int i = currentIndex; i <= maxIdx; i++) {
            WaypointAction act = (currentActions != null && i < currentActions.size())
                ? currentActions.get(i)
                : WaypointAction.WALK;
            if (act == WaypointAction.CLEAR_BLOCK || act == WaypointAction.PLACE_BLOCK) {
                break;
            }
            double anchorToNew = blockDist(currentWaypoints.get(i), newTarget);
            boolean eligible = (i == currentIndex)
                ? anchorToNew <= compToNew + 1.0
                : anchorToNew < compToNew + 1.5;
            if (eligible && (anchorToNew < bestAnchorToNew - 1e-6 || (Math.abs(anchorToNew - bestAnchorToNew) <= 1e-6 && i > bestIdx))) {
                bestAnchorToNew = anchorToNew;
                bestIdx = i;
            }
        }
        return bestIdx;
    }

    @Nullable
    static RepairedRoute tryRepairRouteTail(
        TerrainSnapshot tailSnap,
        List<BlockPosDto> currentWaypoints,
        List<WaypointAction> currentActions,
        int currentIndex,
        BlockPosDto companionPos,
        BlockPosDto oldTarget,
        BlockPosDto newTarget,
        double acceptRange
    ) {
        if (tailSnap == null || companionPos == null) {
            return null;
        }
        int anchorIdx = findTailRepairAnchor(currentWaypoints, currentActions, currentIndex, companionPos, oldTarget, newTarget);
        if (anchorIdx < currentIndex) {
            return null;
        }
        BlockPosDto anchor = currentWaypoints.get(anchorIdx);
        PathSearch.PathResult tail = PathSearch.findPath(
            tailSnap, anchor, newTarget, acceptRange, TAIL_REPAIR_MAX_NODES, SearchOptions.DEFAULT
        );
        if (!tail.found() || tail.waypoints().isEmpty()) {
            return null;
        }
        int prefixLen = anchorIdx - currentIndex + 1;
        int tailStart = tail.waypoints().get(0).equals(anchor) ? 1 : 0;
        int tailLen = tail.waypoints().size() - tailStart;
        int maxStitched = Math.max(12, (int) Math.ceil(blockDist(companionPos, newTarget) * 1.45) + 6);
        if (prefixLen + tailLen > maxStitched) {
            return null;
        }
        java.util.ArrayList<BlockPosDto> stitchedWps = new java.util.ArrayList<>(prefixLen + tailLen);
        java.util.ArrayList<WaypointAction> stitchedActs = new java.util.ArrayList<>(prefixLen + tailLen);
        for (int i = currentIndex; i <= anchorIdx; i++) {
            stitchedWps.add(currentWaypoints.get(i));
            stitchedActs.add((currentActions != null && i < currentActions.size()) ? currentActions.get(i) : WaypointAction.WALK);
        }
        List<BlockPosDto> tailWps = tail.waypoints();
        List<WaypointAction> tailActs = tail.actions();
        for (int i = tailStart; i < tailWps.size(); i++) {
            stitchedWps.add(tailWps.get(i));
            stitchedActs.add(i < tailActs.size() ? tailActs.get(i) : WaypointAction.WALK);
        }
        return new RepairedRoute(List.copyOf(stitchedWps), List.copyOf(stitchedActs), anchorIdx);
    }

    private boolean computePath(
        ServerLevel level,
        CompanionPlayer companion,
        BlockPosDto target,
        double range,
        boolean sprinting,
        @Nullable AccessPolicy policy
    ) {
        this.routeSearchExhausted = false;
        this.lastEstimate = Map.of();
        this.lastSight = null;
        this.plannedEye = null;
        this.standSurface = null;
        this.goalTarget = target;
        this.acceptRange = range;
        this.sprint = sprinting;

        BlockPosDto start = BlockPosDto.from(companion.blockPosition());
        SearchOptions options;
        if (companion.isPassenger() && companion.getVehicle() != null) {
            Entity vehicle = companion.getVehicle();
            options = SearchOptions.mounted(vehicle.getBbWidth(), vehicle.getBbHeight() + 1.2);
        } else {
            int clearBudget = (allowClear && policy != null) ? effectiveRemainingBreakBudget() : 0;
            int placeBudget = (allowPlace && policy != null) ? effectiveRemainingPlaceBudget() : 0;
            int blocks = placeBudget > 0 ? output.scaffolds(companion).count() : 0;
            options = (clearBudget > 0 || blocks > 0)
                ? new SearchOptions(clearBudget > 0, clearBudget, false, 0.6, 1.8, blocks > 0, placeBudget,
                    new RouteCost(blocks, companion.getYRot()))
                : SearchOptions.DEFAULT;
        }
        if (standSearch != null && (!standSearch.start.equals(start) || !standSearch.options.equals(options)
            || standSearch.goal.crouching() != companion.isShiftKeyDown()
            || !standSearch.terrain.matchesFooting(level, start))) standSearch = null;
        if (standSearch == null) {
            this.fullReplanCount++;
            if (replanCount > 0 && !waypoints.isEmpty()) replacementSearches++;
        }
        if (goalMode == GoalMode.MOVE_TO && range < 1.0 && !start.equals(target)
            && !options.canClear() && !options.canPlace()
            && TerrainSnapshot.impossibleExactWalk(level, start, target, 10)) {
            this.waypoints = List.of();
            this.actions = List.of();
            this.waypointIndex = this.doorOpenAttempts = 0;
            this.isFrontierSegment = false;
            this.segmentTarget = null;
            this.lastReason = "No safe footing at " + target.key();
            return false;
        }
        TerrainSnapshot snap = standSearch != null ? standSearch.terrain :
            TerrainSnapshot.capture(level, start, target, 10, policy, options.canClear() ? companion : null);
        PathSearch.PathResult res;
        if (goalMode == GoalMode.INTERACTION) {
            TargetReachPolicy.ActionKind kind = interactionKind != null ? interactionKind : TargetReachPolicy.ActionKind.BREAK;
            String dimId = policy != null ? AccessPolicy.dimensionIdOf(level) : null;
            PathSearch.InteractionGoal goal = new PathSearch.InteractionGoal(
                kind,
                interactionFace,
                TargetReachPolicy.effectiveReach(kind, companion, interactionMaxReach),
                companion.isShiftKeyDown(),
                !options.canPlace(), // A verified scaffold can be only one block wide. Keep edge penalties and live braking.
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
                    : null,
                interactionFluidMode
            );
            boolean resumed = standSearch != null;
            if (!resumed) {
                standSearch = new PathSearch.InteractionSearch(snap, start, target, SEARCH_NODE_LIMIT, options, goal, interactionAim);
            }
            var iRes = standSearch.advance(tickBudget, goal.supportFilter());
            if (resumed && iRes.found() && !snap.matchesFooting(level, iRes.standPos())) {
                fullReplanCount++;
                replacementSearches++;
                snap = TerrainSnapshot.capture(level, start, target, 10, policy, options.canClear() ? companion : null);
                standSearch = new PathSearch.InteractionSearch(snap, start, target, SEARCH_NODE_LIMIT, options, goal, interactionAim);
                iRes = standSearch.advance(tickBudget, goal.supportFilter());
            }
            if (!standSearch.pending()) standSearch = null;
            if (!iRes.found()) {
                this.waypoints = List.of();
                this.actions = List.of();
                this.waypointIndex = 0;
                this.doorOpenAttempts = 0;
                this.activeHitCandidate = null;
                this.routeSearchExhausted = standSearch == null;
                this.lastReason = standSearch != null ? "searching_for_stand" : iRes.path().reason();
                return false;
            }
            this.activeHitCandidate = iRes.hitCandidate();
            this.lastStandPos = iRes.standPos();
            if (lastStandPos != null) {
                double eyeY = snap.standFootY(lastStandPos.x(), lastStandPos.y(), lastStandPos.z())
                    + (goal.crouching() ? TargetReachPolicy.CROUCHING_EYE_HEIGHT : TargetReachPolicy.STANDING_EYE_HEIGHT);
                plannedEye = new Vec3(lastStandPos.x() + 0.5, eyeY, lastStandPos.z() + 0.5);
            }
            if (iRes.hitCandidate() != null && iRes.hitCandidate().hitVec() != null) {
                this.activeInteractionAimVec = iRes.hitCandidate().hitVec();
            }
            res = iRes.path();
        } else {
            this.isFrontierSegment = false;
            this.segmentTarget = null;
            this.segmentStartDistToGoal = Double.POSITIVE_INFINITY;
            BlockPosDto searchTarget = target;
            double pathGoalRange = range;
            if (!snap.isInBounds(target.x(), target.y(), target.z())) {
                searchTarget = TerrainSnapshot.computeFrontierTarget(start, target, snap);
                this.isFrontierSegment = true;
                this.segmentTarget = searchTarget;
                this.segmentStartDistToGoal = target.distanceTo(companion.getX(), companion.getY() + 0.5, companion.getZ());
                pathGoalRange = 2.0;
            }
            res = PathSearch.findPath(snap, start, searchTarget, pathGoalRange, SEARCH_NODE_LIMIT, options);
        }
        if (!res.found() || res.waypoints().isEmpty()) {
            this.waypoints = List.of();
            this.actions = List.of();
            this.waypointIndex = 0;
            this.doorOpenAttempts = 0;
            this.lastReason = res.reason();
            return false;
        }
        var estimate = res.estimate();
        if (estimate != null) {
            lastEstimate = Map.of("ticks", estimate.ticks(), "score", estimate.score(),
                "breaks", estimate.breaks(), "places", estimate.places(),
                "expanded", res.expandedNodes(), "limit", SEARCH_NODE_LIMIT);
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
            if (!isFlatCorridorClear(level, companion, baseY, cand.x() + 0.5, cand.z() + 0.5)) {
                break;
            }
            best = look;
        }
        return best;
    }

    private static boolean isFlatCorridorClear(ServerLevel level, CompanionPlayer companion, int y, double ex, double ez) {
        double sx = companion.getX(), sz = companion.getZ();
        // Cutting a corner can miss the wall along the centre line but trap a
        // shoulder. Keep the original waypoint if the shortcut sweeps a block.
        var sweep = companion.getBoundingBox().deflate(1e-5).expandTowards(ex - sx, 0, ez - sz);
        if (level.getBlockCollisions(companion, sweep).iterator().hasNext()) return false;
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

    /** A route may pass through the goal in midair. Recheck collision even when the last physics
     * tick reported ground, since a supporting block may have disappeared in the meantime. */
    public static boolean hasArrivalSupport(ServerLevel level, CompanionPlayer companion) {
        if (!level.hasChunkAt(companion.blockPosition()) || companion.isInLava()) return false;
        var body = companion.getBoundingBox().deflate(1e-5);
        if (level.getBlockCollisions(companion, body).iterator().hasNext()) return false;
        if (companion.isPassenger() || companion.isInWater() || companion.onClimbable()) return true;
        return companion.isGrounded() && companion.hasSafeFootprint(companion.getX(), companion.getZ(), true)
            && level.getBlockCollisions(companion, body.move(0.0, -0.001, 0.0)).iterator().hasNext();
    }

    private static boolean isCloseEnough(CompanionPlayer companion, BlockPosDto target, double range) {
        double horizontal = target.horizontalDistSq(companion.getX(), companion.getZ());
        if (horizontal > range * range) return false;
        double feet = companion.getY();
        double dy = feet - target.y();
        BlockPos floor = target.toBlockPos();
        ServerLevel level = companion.serverLevel();
        if (level.hasChunkAt(floor)) {
            var shape = level.getBlockState(floor).getCollisionShape(level, floor);
            // Both the surface cell and the air above a partial block name that same surface,
            // regardless of which side of the height change we approach from.
            if (shape.isEmpty()) {
                floor = floor.below();
                shape = level.getBlockState(floor).getCollisionShape(level, floor);
            }
            if (!shape.isEmpty()) {
                double top = shape.max(Direction.Axis.Y);
                if (top > 0.0 && top < 1.0) dy = feet - (floor.getY() + top);
            }
        }
        return PathSearch.withinWalkRange(horizontal, dy, range) && hasArrivalSupport(level, companion);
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
