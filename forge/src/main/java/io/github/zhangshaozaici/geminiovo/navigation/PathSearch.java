package io.github.zhangshaozaici.geminiovo.navigation;

import io.github.zhangshaozaici.geminiovo.interaction.BlockAim;
import io.github.zhangshaozaici.geminiovo.interaction.TargetReachPolicy;
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto;
import it.unimi.dsi.fastutil.ints.IntArrays;
import it.unimi.dsi.fastutil.objects.Object2IntOpenCustomHashMap;
import it.unimi.dsi.fastutil.longs.Long2DoubleOpenHashMap;
import it.unimi.dsi.fastutil.longs.Long2IntOpenHashMap;
import net.minecraft.core.BlockPos;
import net.minecraft.core.Direction;
import net.minecraft.world.level.ClipContext;
import net.minecraft.world.phys.Vec3;

import javax.annotation.Nullable;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import java.util.function.Predicate;

/**
 * Synchronous zero-boxing 3D A* pathfinder operating strictly on flat TerrainSnapshot arrays.
 * Uses fastutil primitive maps, a primitive node arena, and a primitive binary min-heap.
 */
public final class PathSearch {

    public enum WaypointAction {
        WALK,
        OPEN_DOOR,
        CLIMB,
        SWIM,
        SNEAK,
        JUMP,
        DROP,
        CLEAR_BLOCK,
        PLACE_BLOCK
    }

    public record SearchOptions(
        boolean allowClear,
        int remainingBreakBudget,
        boolean mounted,
        double mountWidth,
        double mountHeight,
        boolean allowPlace,
        int placeBudget,
        RouteCost costs
    ) {
        public SearchOptions {
            placeBudget = Math.min(placeBudget, costs.availableBlocks());
        }

        public SearchOptions(boolean allowClear, int remainingBreakBudget, boolean mounted, double mountWidth,
                             double mountHeight, boolean allowPlace, int placeBudget) {
            this(allowClear, remainingBreakBudget, mounted, mountWidth, mountHeight, allowPlace, placeBudget, RouteCost.DEFAULT);
        }

        public SearchOptions(
            boolean allowClear,
            int remainingBreakBudget,
            boolean mounted,
            double mountWidth,
            double mountHeight
        ) {
            this(allowClear, remainingBreakBudget, mounted, mountWidth, mountHeight, false, 0);
        }

        public static final SearchOptions DEFAULT = new SearchOptions(false, 0, false, 0.6, 1.8, false, 0);

        public static SearchOptions clearing(int remainingBreakBudget) {
            return new SearchOptions(remainingBreakBudget > 0, Math.max(0, remainingBreakBudget), false, 0.6, 1.8, false, 0);
        }

        public static SearchOptions placing(int placeBudget) {
            return new SearchOptions(false, 0, false, 0.6, 1.8, placeBudget > 0, Math.max(0, placeBudget));
        }

        public static SearchOptions withBudgets(int remainingBreakBudget, int placeBudget) {
            return new SearchOptions(
                remainingBreakBudget > 0, Math.max(0, remainingBreakBudget),
                false, 0.6, 1.8,
                placeBudget > 0, Math.max(0, placeBudget)
            );
        }

        public static SearchOptions mounted(double mountWidth, double mountHeight) {
            return new SearchOptions(false, 0, true, Math.max(0.6, mountWidth), Math.max(1.8, mountHeight), false, 0);
        }

        public boolean canClear() {
            return allowClear && remainingBreakBudget > 0;
        }

        public boolean canPlace() {
            return allowPlace && placeBudget > 0;
        }
    }

    public record PathResult(
        boolean found,
        List<BlockPosDto> waypoints,
        List<WaypointAction> actions,
        int expandedNodes,
        String reason,
        @Nullable RouteCost.Estimate estimate
    ) {
        public PathResult(boolean found, List<BlockPosDto> waypoints, List<WaypointAction> actions, int expanded, String reason) {
            this(found, waypoints, actions, expanded, reason, null);
        }

        public PathResult(boolean found, List<BlockPosDto> waypoints, int expandedNodes, String reason) {
            this(found, waypoints, defaultActions(waypoints.size()), expandedNodes, reason);
        }

        public static PathResult success(List<BlockPosDto> waypoints, int expanded) {
            return new PathResult(true, List.copyOf(waypoints), defaultActions(waypoints.size()), expanded, "ok");
        }

        public static PathResult success(List<BlockPosDto> waypoints, List<WaypointAction> actions, int expanded) {
            return new PathResult(true, List.copyOf(waypoints), List.copyOf(actions), expanded, "ok");
        }

        public static PathResult blocked(int expanded, String reason) {
            return new PathResult(false, List.of(), List.of(), expanded, reason);
        }

        public int clearCount() {
            int count = 0;
            for (WaypointAction action : actions) {
                if (action == WaypointAction.CLEAR_BLOCK) {
                    count++;
                }
            }
            return count;
        }

        public int placesPlanned() {
            int count = 0;
            for (WaypointAction action : actions) {
                if (action == WaypointAction.PLACE_BLOCK) {
                    count++;
                }
            }
            return count;
        }

        private static List<WaypointAction> defaultActions(int count) {
            if (count <= 0) return List.of();
            return Collections.nCopies(count, WaypointAction.WALK);
        }
    }

    private static final class NodeArena {
        private long[] pos;
        private int[] parent;
        private byte[] action;
        private int[] breaksUsed;
        private int[] placesUsed;
        private TerrainSnapshot[] routes;
        private final Object2IntOpenCustomHashMap<int[]> variants = new Object2IntOpenCustomHashMap<>(IntArrays.HASH_STRATEGY);

        private final boolean trackHeading;

        int heading(long key, int parentId) {
            return !trackHeading || parentId == NO_PARENT ? RouteCost.START : RouteCost.direction(pos[parentId], key);
        }

        // The same position and edits can require different turns before the next click.
        long visitKey(TerrainSnapshot terrain, long pos, int parentId) {
            int[] edits = terrain.predictedEdits();
            int variant = edits.length == 0 ? 0
                : variants.computeIntIfAbsent(edits, ignored -> variants.size() + 1);
            return ((long) variant << 32) | ((long) terrain.localIndex(pos) << 4) | heading(pos, parentId);
        }
        private int size;
        @Nullable private BlockPosDto interactionTarget;

        NodeArena(int initialCapacity, RouteCost costs) {
            trackHeading = Float.isFinite(costs.yaw());
            int cap = Math.max(64, initialCapacity);
            this.pos = new long[cap];
            this.parent = new int[cap];
            this.action = new byte[cap];
            this.breaksUsed = new int[cap];
            this.placesUsed = new int[cap];
            this.routes = new TerrainSnapshot[cap];
        }

        int add(long posKey, int parentId, WaypointAction act, int breaks, int places, TerrainSnapshot terrain) {
            if (size == pos.length) {
                int newCap = pos.length << 1;
                pos = Arrays.copyOf(pos, newCap);
                parent = Arrays.copyOf(parent, newCap);
                action = Arrays.copyOf(action, newCap);
                breaksUsed = Arrays.copyOf(breaksUsed, newCap);
                placesUsed = Arrays.copyOf(placesUsed, newCap);
                routes = Arrays.copyOf(routes, newCap);
            }
            int id = size++;
            pos[id] = posKey;
            parent[id] = parentId;
            action[id] = (byte) act.ordinal();
            breaksUsed[id] = breaks;
            placesUsed[id] = places;
            routes[id] = terrain;
            return id;
        }
    }

    private static final class IntMinHeap {
        private int[] nodeIds;
        private double[] gVals;
        private double[] fVals;
        private int size;

        IntMinHeap(int initialCapacity) {
            int cap = Math.max(16, initialCapacity);
            this.nodeIds = new int[cap];
            this.gVals = new double[cap];
            this.fVals = new double[cap];
        }

        boolean isEmpty() {
            return size == 0;
        }

        void push(int nodeId, double g, double f) {
            if (size == nodeIds.length) {
                int newCap = nodeIds.length << 1;
                nodeIds = Arrays.copyOf(nodeIds, newCap);
                gVals = Arrays.copyOf(gVals, newCap);
                fVals = Arrays.copyOf(fVals, newCap);
            }
            int i = size++;
            while (i > 0) {
                int parent = (i - 1) >>> 1;
                if (fVals[parent] <= f) {
                    break;
                }
                nodeIds[i] = nodeIds[parent];
                gVals[i] = gVals[parent];
                fVals[i] = fVals[parent];
                i = parent;
            }
            nodeIds[i] = nodeId;
            gVals[i] = g;
            fVals[i] = f;
        }

        int popNodeId() {
            return nodeIds[0];
        }

        double popG() {
            return gVals[0];
        }

        void removeMin() {
            int last = --size;
            if (last <= 0) {
                return;
            }
            int ln = nodeIds[last];
            double lg = gVals[last];
            double lf = fVals[last];
            int i = 0;
            int half = last >>> 1;
            while (i < half) {
                int child = (i << 1) + 1;
                int right = child + 1;
                if (right < last && fVals[right] < fVals[child]) {
                    child = right;
                }
                if (lf <= fVals[child]) {
                    break;
                }
                nodeIds[i] = nodeIds[child];
                gVals[i] = gVals[child];
                fVals[i] = fVals[child];
                i = child;
            }
            nodeIds[i] = ln;
            gVals[i] = lg;
            fVals[i] = lf;
        }
    }

    /**
     * Goal configuration for finding a safe stand position that can legitimately reach
     * and hit a target block from eye height via TargetReachPolicy (separate from move_to/follow).
     */
    public record InteractionGoal(
        TargetReachPolicy.ActionKind actionKind,
        @Nullable Direction requestedFace,
        @Nullable Double maxReachOverride,
        boolean crouching,
        boolean avoidEdgeDrop,
        @Nullable List<BlockPosDto> bonusTargets,
        @Nullable BlockPosDto preferredStandPos,
        @Nullable TargetReachPolicy.TickBudget budget,
        @Nullable Predicate<BlockPosDto> supportFilter,
        @Nullable ClipContext.Fluid fluidMode
    ) {
        public InteractionGoal(
            TargetReachPolicy.ActionKind actionKind,
            @Nullable Direction requestedFace,
            @Nullable Double maxReachOverride,
            boolean crouching,
            boolean avoidEdgeDrop,
            @Nullable List<BlockPosDto> bonusTargets,
            @Nullable BlockPosDto preferredStandPos,
            @Nullable TargetReachPolicy.TickBudget budget,
            @Nullable Predicate<BlockPosDto> supportFilter
        ) {
            this(actionKind, requestedFace, maxReachOverride, crouching, avoidEdgeDrop,
                bonusTargets, preferredStandPos, budget, supportFilter, ClipContext.Fluid.NONE);
        }

        public static InteractionGoal forBreak(@Nullable Direction requestedFace) {
            return new InteractionGoal(TargetReachPolicy.ActionKind.BREAK, requestedFace, null, false, false, null, null, null, null, ClipContext.Fluid.NONE);
        }

        public static InteractionGoal forUseBlock(@Nullable Direction requestedFace) {
            return forUseBlock(requestedFace, ClipContext.Fluid.NONE);
        }

        public static InteractionGoal forUseBlock(@Nullable Direction requestedFace, @Nullable ClipContext.Fluid fluidMode) {
            return new InteractionGoal(TargetReachPolicy.ActionKind.USE_BLOCK, requestedFace, null, false, false, null, null, null, null,
                fluidMode != null ? fluidMode : ClipContext.Fluid.NONE);
        }

        public static InteractionGoal forContainer(@Nullable Direction requestedFace) {
            return new InteractionGoal(TargetReachPolicy.ActionKind.CONTAINER, requestedFace, null, false, false, null, null, null, null, ClipContext.Fluid.NONE);
        }

        public static InteractionGoal forPlace(@Nullable Direction requestedFace) {
            return new InteractionGoal(TargetReachPolicy.ActionKind.PLACE, requestedFace, null, false, false, null, null, null, null, ClipContext.Fluid.NONE);
        }
    }

    public record InteractionPathResult(
        PathResult path,
        @Nullable BlockPosDto standPos,
        @Nullable TargetReachPolicy.HitCandidate hitCandidate,
        int reachableTargetsCount,
        double score,
        boolean reusedCurrentStandPos
    ) {
        public boolean found() {
            return path.found() && hitCandidate != null && hitCandidate.reachable();
        }

        public static InteractionPathResult blocked(int expanded, String reason) {
            return new InteractionPathResult(PathResult.blocked(expanded, reason), null, null, 0, Double.POSITIVE_INFINITY, false);
        }
    }

    private static final WaypointAction[] ACTIONS = WaypointAction.values();
    private static final int NO_PARENT = -1;
    private static final int MAX_CLEAR_BUDGET = 16;
    private static final int MAX_PLACE_BUDGET = 64;
    private static final int MAX_STAND_CANDIDATES = 8;
    private static final double STAND_SEARCH_EXTRA_COST = 2.0;
    private static final double BONUS_TARGET_WEIGHT = 1.5;
    private static final double EDGE_PENALTY = 4.0;
    private static final double HYSTERESIS_BONUS = 1.2;
    private static final int[][] CARDINAL = {
        {1, 0}, {-1, 0}, {0, 1}, {0, -1}
    };
    private static final int[][] DIAGONAL = {
        {1, 1}, {1, -1}, {-1, 1}, {-1, -1}
    };

    private static final double COST_WALK = 1.0;
    private static final double COST_SLAB_WALK = 1.05;
    private static final double COST_STEP_UP_WALK = 1.1;
    private static final double COST_SNEAK = 1.35;
    private static final double COST_JUMP = 1.45;
    private static final double COST_GAP_JUMP = 2.2;
    private static final double COST_SLOW_PENALTY = 2.5;
    private static final double COST_CLIMB_UP = 1.25;
    private static final double COST_CLIMB_DOWN = 1.2;
    private static final double COST_WATER = 2.1;
    private static final double COST_WATER_UP = 2.0;
    private static final double COST_WATER_DOWN = 2.2;
    private static final double COST_WATER_EXIT = 1.8;
    private static final double COST_WATER_EXIT_UP = 2.4;
    private static final double COST_OPEN_DOOR = 2.5;
    private static final double COST_DIAG = 1.414;

    private PathSearch() {}

    // A partial floor and the cell above it denote the same walk target. Short surfaces
    // use their own cell, higher surfaces use the passable body cell above them.
    private static int walkGoalY(TerrainSnapshot terrain, int x, int y, int z) {
        if (terrain.get(x, y, z) == TerrainSnapshot.CellKind.SOLID) {
            int height = terrain.surfaceHeightSixteenths(x, y, z);
            if (height > 0 && height < 16 && terrain.isPassableBody(x, y + 1, z)
                && terrain.isStandable(x, y + 1, z)) return y + 1;
        }
        if (terrain.get(x, y - 1, z) == TerrainSnapshot.CellKind.SLAB_BOTTOM
            && terrain.isPassableBody(x, y, z) && terrain.isStandable(x, y - 1, z)) return y - 1;
        return y;
    }

    private static int startFootCellY(TerrainSnapshot terrain, int x, int y, int z) {
        if (terrain.isStandable(x, y, z) || terrain.requiresDoorOpen(x, y, z)) return y;
        if (terrain.isStandable(x, y + 1, z)) return y + 1;
        if (terrain.isStandable(x, y - 1, z)) return y - 1;
        if (terrain.isStandable(x, y - 2, z)) return y - 2;
        return y;
    }

    // Exact walking goals cannot end mid-air. Water and ladder edges can also be entered vertically.
    static boolean canEndWalk(TerrainSnapshot terrain, int x, int y, int z) {
        y = walkGoalY(terrain, x, y, z);
        var cell = terrain.get(x, y, z);
        return terrain.isStandable(x, y, z) || terrain.requiresDoorOpen(x, y, z)
            || cell == TerrainSnapshot.CellKind.LADDER || TerrainSnapshot.isWaterKind(cell);
    }

    public static PathResult findPath(
        TerrainSnapshot terrain,
        BlockPosDto start,
        BlockPosDto target,
        double acceptRange,
        int maxNodes
    ) {
        return findPath(terrain, start, target, acceptRange, maxNodes, SearchOptions.DEFAULT);
    }

    public static PathResult findPath(
        TerrainSnapshot terrain,
        BlockPosDto start,
        BlockPosDto target,
        double acceptRange,
        int maxNodes,
        SearchOptions rawOptions
    ) {
        SearchOptions options = rawOptions == null ? SearchOptions.DEFAULT : rawOptions;
        boolean allowClear = !options.mounted() && options.canClear();
        int maxBreaks = allowClear ? Math.min(options.remainingBreakBudget(), MAX_CLEAR_BUDGET) : 0;
        boolean allowPlace = !options.mounted() && options.canPlace();
        int maxPlaces = allowPlace ? Math.min(options.placeBudget(), MAX_PLACE_BUDGET) : 0;
        int placeStride = maxPlaces + 1;

        double range = Math.max(0.0, acceptRange);
        int nodeCap = Math.max(0, Math.min(maxNodes, 6000));

        int tx = target.x();
        int tz = target.z();
        int ty = walkGoalY(terrain, tx, target.y(), tz);

        int sx = start.x();
        int sz = start.z();
        int sy = startFootCellY(terrain, sx, start.y(), sz);

        if (terrain.isStandable(sx, sy, sz) && isGoal(sx, sy, sz, tx, ty, tz, range, terrain)) {
            WaypointAction initial = initialActionFor(terrain, sx, sy, sz);
            return PathResult.success(List.of(new BlockPosDto(sx, sy, sz)), List.of(initial), 0);
        }

        if (range < 1.0 && !allowClear && !allowPlace && !canEndWalk(terrain, tx, ty, tz)) {
            return PathResult.blocked(0, "No safe footing at " + target.key());
        }

        NodeArena arena = new NodeArena(256, options.costs());
        IntMinHeap open = new IntMinHeap(128);
        Long2DoubleOpenHashMap[] gScoreByBudget = new Long2DoubleOpenHashMap[(maxBreaks + 1) * placeStride];
        Long2IntOpenHashMap[] minPlacesClosedByBreaks = new Long2IntOpenHashMap[maxBreaks + 1];

        long startKey = BlockPos.asLong(sx, sy, sz);
        WaypointAction startAction = initialActionFor(terrain, sx, sy, sz);
        int startNode = arena.add(startKey, NO_PARENT, startAction, 0, 0, terrain);
        gScoreMap(gScoreByBudget, 0, 0, placeStride).put(arena.visitKey(terrain, startKey, NO_PARENT), 0.0);
        GoalBound bound = new GoalBound(tx, tz, range);
        open.push(startNode, 0.0, bound.estimate(sx, sz));

        int expanded = 0;
        while (!open.isEmpty() && expanded < nodeCap) {
            int curId = open.popNodeId();
            double curG = open.popG();
            open.removeMin();

            terrain = arena.routes[curId];
            long curKey = arena.pos[curId];
            int curBreaks = arena.breaksUsed[curId];
            int curPlaces = arena.placesUsed[curId];
            long visit = arena.visitKey(terrain, curKey, arena.parent[curId]);
            if (isClosedDominated(minPlacesClosedByBreaks, visit, curBreaks, curPlaces)) {
                continue;
            }
            markClosed(minPlacesClosedByBreaks, visit, curBreaks, curPlaces);
            expanded++;

            int cx = BlockPos.getX(curKey);
            int cy = BlockPos.getY(curKey);
            int cz = BlockPos.getZ(curKey);

            if (curId != startNode && isGoal(cx, cy, cz, tx, ty, tz, range, terrain)) {
                return reconstruct(arena, curId, expanded, options.costs(), curG);
            }

            expandNeighbors(curId, curG, curBreaks, curPlaces, cx, cy, cz, bound,
                terrain, options, allowClear, maxBreaks, allowPlace, maxPlaces,
                arena, gScoreByBudget, placeStride, minPlacesClosedByBreaks, open);
        }

        if (!open.isEmpty()) return PathResult.blocked(expanded, "node_budget_exhausted (expanded=" + expanded + ")");
        return PathResult.blocked(expanded, "No safe reachable path to " + target.key() + " (expanded=" + expanded + ")");
    }

    /**
     * Finds a safe, loaded stand position (preferring current stand position without moving)
     * from which eye height legitimately hits the target block via TargetReachPolicy.
     * Uses eye-to-hit reach independently of walking range and vertical tolerance.
     */
    public static InteractionPathResult findInteractionPath(
        TerrainSnapshot terrain,
        BlockPosDto start,
        BlockPosDto target,
        int maxNodes,
        SearchOptions rawOptions,
        InteractionGoal goal
    ) {
        return findInteractionPath(terrain, start, target, maxNodes, rawOptions, goal, null);
    }

    public static InteractionPathResult findInteractionPath(
        TerrainSnapshot terrain,
        BlockPosDto start,
        BlockPosDto target,
        int maxNodes,
        SearchOptions rawOptions,
        InteractionGoal goal,
        @Nullable BlockAim aim
    ) {
        if (goal == null) {
            return InteractionPathResult.blocked(0, "interaction_goal_missing");
        }
        int tx = target.x();
        int ty = target.y();
        int tz = target.z();
        if (terrain.get(tx, ty, tz) == TerrainSnapshot.CellKind.UNLOADED) {
            return InteractionPathResult.blocked(0, "Target chunk is unloaded");
        }
        if (goal.actionKind() == TargetReachPolicy.ActionKind.PLACE && terrain.isProtected(tx, ty, tz)) {
            return InteractionPathResult.blocked(0, "Placement position " + target.key() + " is protected");
        }
        if (goal.actionKind() == TargetReachPolicy.ActionKind.PLACE && !terrain.isReplaceableForPlace(tx, ty, tz)) {
            return InteractionPathResult.blocked(0, "Placement position " + target.key() + " is occupied");
        }

        SearchOptions options = rawOptions == null ? SearchOptions.DEFAULT : rawOptions;
        boolean allowClear = !options.mounted() && options.canClear();
        int maxBreaks = allowClear ? Math.min(options.remainingBreakBudget(), MAX_CLEAR_BUDGET) : 0;
        boolean allowPlace = !options.mounted() && options.canPlace();
        int maxPlaces = allowPlace ? Math.min(options.placeBudget(), MAX_PLACE_BUDGET) : 0;
        int placeStride = maxPlaces + 1;
        int nodeCap = Math.max(0, Math.min(maxNodes, 6000));
        double eyeHeight = goal.crouching()
            ? TargetReachPolicy.CROUCHING_EYE_HEIGHT
            : TargetReachPolicy.STANDING_EYE_HEIGHT;
        double effectiveReach = TargetReachPolicy.effectiveReach(goal.actionKind(), goal.maxReachOverride());
        TargetReachPolicy.TickBudget budget = goal.budget() != null
            ? goal.budget()
            : TargetReachPolicy.TickBudget.defaultTick();
        TargetReachPolicy.RaycastPort port = terrain.asRaycastPort(
            goal.fluidMode() != null ? goal.fluidMode() : ClipContext.Fluid.NONE
        );
        Predicate<BlockPosDto> supportFilter = buildSupportFilter(terrain, goal);

        int sx = start.x();
        int sz = start.z();
        int sy = startFootCellY(terrain, sx, start.y(), sz);

        // 1. Always evaluate current stand position first and reuse without moving if already reachable.
        String lastReachFailure = null;
        boolean startOverlapsPlace = goal.actionKind() == TargetReachPolicy.ActionKind.PLACE
            && standOverlapsPlaceTarget(sx, terrain.standFootY(sx, sy, sz), sz, tx, ty, tz, goal.crouching());
        if (!startOverlapsPlace && isSafeInteractionStand(terrain, sx, sy, sz, goal.avoidEdgeDrop())) {
            Vec3 eye = new Vec3(sx + 0.5, terrain.standFootY(sx, sy, sz) + eyeHeight, sz + 0.5);
            if (minAimDistance(terrain, eye, tx, ty, tz, goal) <= effectiveReach + 0.05) {
                if (!budget.tryConsumeCandidate()) {
                    return InteractionPathResult.blocked(0, "candidate_budget_exhausted");
                }
                if (budget.raycastsRemaining() <= 0) {
                    return InteractionPathResult.blocked(0, "raycast_budget_exhausted");
                }
                TargetReachPolicy.HitCandidate currentHit = TargetReachPolicy.resolve(
                    port, eye, goal.actionKind(), target, null, goal.requestedFace(),
                    goal.maxReachOverride(), budget, supportFilter, aim
                );
                if (currentHit.reachable()) {
                    BlockPosDto curPos = new BlockPosDto(sx, sy, sz);
                    int bonus = countBonusTargets(port, eye, goal, budget, supportFilter);
                    double score = scoreStandCandidate(terrain, curPos, 0.0, bonus, goal.preferredStandPos());
                    WaypointAction initial = initialActionFor(terrain, sx, sy, sz);
                    return new InteractionPathResult(
                        PathResult.success(List.of(curPos), List.of(initial), 0),
                        curPos,
                        currentHit,
                        1 + bonus,
                        score,
                        true
                    );
                }
                lastReachFailure = currentHit.failureReason();
                if ("raycast_budget_exhausted".equals(lastReachFailure)) {
                    return InteractionPathResult.blocked(0, lastReachFailure);
                }
            }
        }

        // 2. Bounded A* search for safe, loaded stand positions within eye-to-hit reach.
        NodeArena arena = new NodeArena(256, options.costs());
        arena.interactionTarget = target;
        IntMinHeap open = new IntMinHeap(128);
        Long2DoubleOpenHashMap[] gScoreByBudget = new Long2DoubleOpenHashMap[(maxBreaks + 1) * placeStride];
        Long2IntOpenHashMap[] minPlacesClosedByBreaks = new Long2IntOpenHashMap[maxBreaks + 1];

        long startKey = BlockPos.asLong(sx, sy, sz);
        WaypointAction startAction = initialActionFor(terrain, sx, sy, sz);
        int startNode = arena.add(startKey, NO_PARENT, startAction, 0, 0, terrain);
        gScoreMap(gScoreByBudget, 0, 0, placeStride).put(arena.visitKey(terrain, startKey, NO_PARENT), 0.0);
        double boxExpand = goal.actionKind() == TargetReachPolicy.ActionKind.PLACE ? 1.0 : 0.0;
        // The hit may be on a corner or on an adjacent support face.
        GoalBound bound = new GoalBound(tx, tz, effectiveReach + 0.05 + Math.sqrt(2.0) * (0.5 + boxExpand));
        open.push(startNode, 0.0, bound.estimate(sx, sz));

        int expanded = 0;
        int expandedAfterBest = 0;
        int validCandidates = 0;
        double firstValidG = Double.POSITIVE_INFINITY;
        double bestScore = Double.POSITIVE_INFINITY;
        double bestG = Double.POSITIVE_INFINITY;
        BlockPosDto bestPos = null;
        int bestNodeId = NO_PARENT;
        TargetReachPolicy.HitCandidate bestHit = null;
        int bestReachCount = 0;

        while (!open.isEmpty() && expanded < nodeCap) {
            int curId = open.popNodeId();
            double curG = open.popG();
            open.removeMin();

            if (bestNodeId != NO_PARENT) {
                if (validCandidates >= MAX_STAND_CANDIDATES || expandedAfterBest >= 64) {
                    break;
                }
                if (curG > firstValidG + STAND_SEARCH_EXTRA_COST) {
                    continue;
                }
                expandedAfterBest++;
            }

            terrain = arena.routes[curId];
            long curKey = arena.pos[curId];
            int curBreaks = arena.breaksUsed[curId];
            int curPlaces = arena.placesUsed[curId];
            long visit = arena.visitKey(terrain, curKey, arena.parent[curId]);
            if (isClosedDominated(minPlacesClosedByBreaks, visit, curBreaks, curPlaces)) {
                continue;
            }
            markClosed(minPlacesClosedByBreaks, visit, curBreaks, curPlaces);
            expanded++;

            int cx = BlockPos.getX(curKey);
            int cy = BlockPos.getY(curKey);
            int cz = BlockPos.getZ(curKey);

            boolean overlapsPlace = goal.actionKind() == TargetReachPolicy.ActionKind.PLACE
                && standOverlapsPlaceTarget(cx, terrain.standFootY(cx, cy, cz), cz, tx, ty, tz, goal.crouching());
            if (!overlapsPlace && isSafeInteractionStand(terrain, cx, cy, cz, goal.avoidEdgeDrop())
                && curId != startNode) {
                Vec3 eye = new Vec3(cx + 0.5, terrain.standFootY(cx, cy, cz) + eyeHeight, cz + 0.5);
                if (minAimDistance(terrain, eye, tx, ty, tz, goal) <= effectiveReach + 0.05) {
                    if (!budget.tryConsumeCandidate()) {
                        if (bestNodeId == NO_PARENT) {
                            lastReachFailure = "candidate_budget_exhausted";
                        }
                        break;
                    }
                    if (budget.raycastsRemaining() <= 0) {
                        if (bestNodeId == NO_PARENT) {
                            lastReachFailure = "raycast_budget_exhausted";
                        }
                        break;
                    }
                    port = terrain.asRaycastPort(goal.fluidMode());
                    TargetReachPolicy.HitCandidate hit = TargetReachPolicy.resolve(
                        port, eye, goal.actionKind(), target, null, goal.requestedFace(),
                        goal.maxReachOverride(), budget, supportFilter, aim
                    );
                    if (hit.reachable()) {
                        BlockPosDto candidatePos = new BlockPosDto(cx, cy, cz);
                        int bonus = countBonusTargets(port, eye, goal, budget, supportFilter);
                        double score = scoreStandCandidate(terrain, candidatePos, curG, bonus, goal.preferredStandPos());
                        if (validCandidates == 0) {
                            firstValidG = curG;
                        }
                        validCandidates++;
                        if (isBetterStandCandidate(score, curG, candidatePos, bestScore, bestG, bestPos)) {
                            bestScore = score;
                            bestG = curG;
                            bestPos = candidatePos;
                            bestNodeId = curId;
                            bestHit = hit;
                            bestReachCount = 1 + bonus;
                        }
                    } else {
                        lastReachFailure = hit.failureReason();
                        if ("raycast_budget_exhausted".equals(lastReachFailure)) {
                            break;
                        }
                    }
                }
            }

            expandNeighbors(curId, curG, curBreaks, curPlaces, cx, cy, cz, bound,
                terrain, options, allowClear, maxBreaks, allowPlace, maxPlaces,
                arena, gScoreByBudget, placeStride, minPlacesClosedByBreaks, open);
        }

        if (bestNodeId != NO_PARENT && bestHit != null && bestPos != null) {
            return new InteractionPathResult(
                reconstruct(arena, bestNodeId, expanded, options.costs(), bestG),
                bestPos,
                bestHit,
                bestReachCount,
                bestScore,
                false
            );
        }
        if (!open.isEmpty() && expanded >= nodeCap && (lastReachFailure == null || !lastReachFailure.endsWith("budget_exhausted"))) {
            return InteractionPathResult.blocked(expanded, "node_budget_exhausted (expanded=" + expanded + ")");
        }
        String reason = lastReachFailure != null
            ? lastReachFailure
            : "No safe reachable stand position for " + target.key() + " (expanded=" + expanded + ")";
        return InteractionPathResult.blocked(expanded, reason);
    }

    public static boolean standOverlapsPlaceTarget(int sx, int sy, int sz, int tx, int ty, int tz) {
        return standOverlapsPlaceTarget(sx, sy, sz, tx, ty, tz, false);
    }

    private static boolean standOverlapsPlaceTarget(
        int sx, double feet, int sz, int tx, int ty, int tz, boolean crouching
    ) {
        double height = crouching ? 1.5 : 1.8;
        return sx == tx && sz == tz && feet < ty + 1.0 && feet + height > ty;
    }

    public static boolean isSafeInteractionStand(
        TerrainSnapshot terrain,
        int x, int y, int z,
        boolean avoidEdgeDrop
    ) {
        if (!terrain.isStandable(x, y, z)) {
            return false;
        }
        if (terrain.get(x, y, z) == TerrainSnapshot.CellKind.UNLOADED
            || terrain.get(x, y - 1, z) == TerrainSnapshot.CellKind.UNLOADED
            || terrain.get(x, y + 1, z) == TerrainSnapshot.CellKind.UNLOADED) {
            return false;
        }
        if (terrain.isLethalHazardCell(x, y, z)
            || terrain.get(x, y + 1, z) == TerrainSnapshot.CellKind.HAZARD
            || terrain.get(x, y - 1, z) == TerrainSnapshot.CellKind.HAZARD) {
            return false;
        }
        return !avoidEdgeDrop || !terrain.isEdgeDropRisk(x, y, z);
    }

    private static Predicate<BlockPosDto> buildSupportFilter(TerrainSnapshot terrain, InteractionGoal goal) {
        if (goal.actionKind() != TargetReachPolicy.ActionKind.PLACE) {
            return goal.supportFilter();
        }
        Predicate<BlockPosDto> extra = goal.supportFilter();
        return pos -> !terrain.isProtected(pos.x(), pos.y(), pos.z()) && (extra == null || extra.test(pos));
    }

    private static int countBonusTargets(
        TargetReachPolicy.RaycastPort port,
        Vec3 eye,
        InteractionGoal goal,
        TargetReachPolicy.TickBudget budget,
        @Nullable Predicate<BlockPosDto> supportFilter
    ) {
        List<BlockPosDto> extras = goal.bonusTargets();
        if (extras == null || extras.isEmpty()) {
            return 0;
        }
        int count = 0;
        for (BlockPosDto extra : extras) {
            if (budget.raycastsRemaining() <= 0) {
                break;
            }
            TargetReachPolicy.HitCandidate hit = TargetReachPolicy.resolve(
                port, eye, goal.actionKind(), extra, null, null,
                goal.maxReachOverride(), budget, supportFilter
            );
            if (hit.reachable()) {
                count++;
            }
        }
        return count;
    }

    private static double scoreStandCandidate(
        TerrainSnapshot terrain,
        BlockPosDto pos,
        double gCost,
        int bonusTargetsReachable,
        @Nullable BlockPosDto preferredStandPos
    ) {
        double score = gCost - (BONUS_TARGET_WEIGHT * bonusTargetsReachable);
        if (terrain.isEdgeDropRisk(pos.x(), pos.y(), pos.z())) {
            score += EDGE_PENALTY;
        }
        if (preferredStandPos != null && pos.equals(preferredStandPos)) {
            score -= HYSTERESIS_BONUS;
        }
        return score;
    }

    private static boolean isBetterStandCandidate(
        double score,
        double gCost,
        BlockPosDto pos,
        double bestScore,
        double bestG,
        @Nullable BlockPosDto bestPos
    ) {
        if (bestPos == null) {
            return true;
        }
        if (Math.abs(score - bestScore) > 1e-6) {
            return score < bestScore;
        }
        if (Math.abs(gCost - bestG) > 1e-6) {
            return gCost < bestG;
        }
        if (pos.x() != bestPos.x()) return pos.x() < bestPos.x();
        if (pos.y() != bestPos.y()) return pos.y() < bestPos.y();
        return pos.z() < bestPos.z();
    }

    private static final Direction[] FACES = Direction.values();

    private static double minAimDistance(TerrainSnapshot terrain, Vec3 eye, int x, int y, int z, InteractionGoal goal) {
        // Charge the candidate allowance only for positions that might reach a selectable support.
        if (goal.actionKind() != TargetReachPolicy.ActionKind.PLACE) return minDistToTargetBox(eye, x, y, z);
        double distance = Double.POSITIVE_INFINITY;
        for (Direction face : FACES) {
            if (goal.requestedFace() != null && face != goal.requestedFace()) continue;
            int sx = x - face.getStepX(), sy = y - face.getStepY(), sz = z - face.getStepZ();
            if (terrain.hasOutline(sx, sy, sz)) {
                distance = Math.min(distance, minDistToTargetBox(eye, sx, sy, sz));
            }
        }
        return distance;
    }

    private static double minDistToTargetBox(Vec3 eye, int tx, int ty, int tz) {
        double dx = Math.max(0.0, Math.max(tx - eye.x, eye.x - (tx + 1.0)));
        double dy = Math.max(0.0, Math.max(ty - eye.y, eye.y - (ty + 1.0)));
        double dz = Math.max(0.0, Math.max(tz - eye.z, eye.z - (tz + 1.0)));
        return Math.sqrt(dx * dx + dy * dy + dz * dz);
    }

    private static void expandNeighbors(
        int curId,
        double curG,
        int curBreaks,
        int curPlaces,
        int cx, int cy, int cz,
        GoalBound bound,
        TerrainSnapshot terrain,
        SearchOptions options,
        boolean allowClear,
        int maxBreaks,
        boolean allowPlace,
        int maxPlaces,
        NodeArena arena,
        Long2DoubleOpenHashMap[] gScoreByBudget,
        int placeStride,
        Long2IntOpenHashMap[] minPlacesClosedByBreaks,
        IntMinHeap open
    ) {
        TerrainSnapshot.CellKind curKind = terrain.get(cx, cy, cz);
        double curFootY = terrain.standFootY(cx, cy, cz);
        boolean curHasSupport = terrain.get(cx, cy - 1, cz) == TerrainSnapshot.CellKind.SOLID
            || curKind == TerrainSnapshot.CellKind.SLAB_BOTTOM
            || curKind == TerrainSnapshot.CellKind.STAIRS;

            // 1. Ladder vertical climb (up / down; disallowed when mounted)
            if (!options.mounted()) {
                if (curKind == TerrainSnapshot.CellKind.LADDER) {
                    if (terrain.get(cx, cy + 1, cz) == TerrainSnapshot.CellKind.LADDER
                        && terrain.isPassableBody(cx, cy + 2, cz)) {
                        relax(curId, curG, curBreaks, curPlaces, cx, cy + 1, cz, COST_CLIMB_UP, WaypointAction.CLIMB,
                            bound, terrain, options, arena, gScoreByBudget, placeStride, minPlacesClosedByBreaks, open);
                    }
                    if (terrain.get(cx, cy - 1, cz) == TerrainSnapshot.CellKind.LADDER) {
                        relax(curId, curG, curBreaks, curPlaces, cx, cy - 1, cz, COST_CLIMB_DOWN, WaypointAction.CLIMB,
                            bound, terrain, options, arena, gScoreByBudget, placeStride, minPlacesClosedByBreaks, open);
                    }
                } else if (terrain.get(cx, cy - 1, cz) == TerrainSnapshot.CellKind.LADDER
                    && terrain.isPassableBody(cx, cy, cz)) {
                    relax(curId, curG, curBreaks, curPlaces, cx, cy - 1, cz, COST_CLIMB_DOWN, WaypointAction.CLIMB,
                        bound, terrain, options, arena, gScoreByBudget, placeStride, minPlacesClosedByBreaks, open);
                }
            }

            // 1b. Guarded vertical pillaring (PLACE_BLOCK directly below feet to ascend 1 block)
            if (allowPlace && !options.mounted() && curPlaces < maxPlaces
                && curHasSupport && !terrain.isProtected(cx, cy - 1, cz)
                && curFootY + 1.25 >= cy + 1.01 // clear the new block during a vanilla jump
                && !TerrainSnapshot.isWaterKind(curKind)
                && curKind != TerrainSnapshot.CellKind.LADDER
                && terrain.isReplaceableForPlace(cx, cy, cz)
                && terrain.isPassableBody(cx, cy + 1, cz)
                && terrain.isPassableBody(cx, cy + 2, cz)
                && terrain.get(cx, cy + 1, cz) != TerrainSnapshot.CellKind.HAZARD
                && terrain.get(cx, cy + 2, cz) != TerrainSnapshot.CellKind.HAZARD) {
                relax(curId, curG, curBreaks, curPlaces + 1, cx, cy + 1, cz,
                    COST_JUMP + options.costs().place(curPlaces), WaypointAction.PLACE_BLOCK,
                    bound, terrain, options, arena, gScoreByBudget, placeStride, minPlacesClosedByBreaks, open);
            }

            // 2. Water vertical swimming (up / down)
            if (TerrainSnapshot.isWaterKind(curKind)) {
                if (TerrainSnapshot.isWaterKind(terrain.get(cx, cy + 1, cz))
                    && terrain.isPassableBody(cx, cy + 2, cz)) {
                    relax(curId, curG, curBreaks, curPlaces, cx, cy + 1, cz, COST_WATER_UP, WaypointAction.SWIM,
                        bound, terrain, options, arena, gScoreByBudget, placeStride, minPlacesClosedByBreaks, open);
                }
                if (TerrainSnapshot.isWaterKind(terrain.get(cx, cy - 1, cz))) {
                    relax(curId, curG, curBreaks, curPlaces, cx, cy - 1, cz, COST_WATER_DOWN, WaypointAction.SWIM,
                        bound, terrain, options, arena, gScoreByBudget, placeStride, minPlacesClosedByBreaks, open);
                }
            }

            // 3. Cardinal moves
            for (int[] d : CARDINAL) {
                int nx = cx + d[0];
                int nz = cz + d[1];
                TerrainSnapshot.CellKind destSame = terrain.get(nx, cy, nz);

                // 3a. Openable wooden door or fence gate (never iron doors; disallowed when mounted)
                if (!options.mounted() && terrain.requiresDoorOpen(nx, cy, nz)) {
                    relax(curId, curG, curBreaks, curPlaces, nx, cy, nz, COST_OPEN_DOOR, WaypointAction.OPEN_DOOR,
                        bound, terrain, options, arena, gScoreByBudget, placeStride, minPlacesClosedByBreaks, open);
                    continue;
                }

                // 3b. Same-Y standable move (flat walk, slab/stair transition, water, ladder, open door)
                if (terrain.isStandable(nx, cy, nz)) {
                    if (TerrainSnapshot.isWaterKind(destSame)) {
                        relax(curId, curG, curBreaks, curPlaces, nx, cy, nz, COST_WATER, WaypointAction.SWIM,
                            bound, terrain, options, arena, gScoreByBudget, placeStride, minPlacesClosedByBreaks, open);
                    } else if (destSame == TerrainSnapshot.CellKind.LADDER) {
                        if (!options.mounted()) {
                            relax(curId, curG, curBreaks, curPlaces, nx, cy, nz, COST_CLIMB_UP, WaypointAction.CLIMB,
                                bound, terrain, options, arena, gScoreByBudget, placeStride, minPlacesClosedByBreaks, open);
                        }
                    } else if (TerrainSnapshot.isWaterKind(curKind)) {
                        relax(curId, curG, curBreaks, curPlaces, nx, cy, nz, COST_WATER_EXIT, WaypointAction.SWIM,
                            bound, terrain, options, arena, gScoreByBudget, placeStride, minPlacesClosedByBreaks, open);
                    } else if (destSame == TerrainSnapshot.CellKind.SLAB_BOTTOM
                        || destSame == TerrainSnapshot.CellKind.STAIRS) {
                        double dh = terrain.standFootY(nx, cy, nz) - curFootY;
                        if (dh <= 0.76) {
                            boolean sneak = terrain.isEdgeDropRisk(nx, cy, nz);
                            double cost = sneak ? COST_SNEAK : COST_SLAB_WALK;
                            WaypointAction act = sneak ? WaypointAction.SNEAK : WaypointAction.WALK;
                            relax(curId, curG, curBreaks, curPlaces, nx, cy, nz, cost, act,
                                bound, terrain, options, arena, gScoreByBudget, placeStride, minPlacesClosedByBreaks, open);
                        }
                    } else {
                        boolean sneak = (destSame != TerrainSnapshot.CellKind.DOOR_OPEN)
                            && terrain.isEdgeDropRisk(nx, cy, nz);
                        double cost = sneak ? COST_SNEAK : COST_WALK;
                        WaypointAction act = sneak ? WaypointAction.SNEAK : WaypointAction.WALK;
                        relax(curId, curG, curBreaks, curPlaces, nx, cy, nz, cost, act,
                            bound, terrain, options, arena, gScoreByBudget, placeStride, minPlacesClosedByBreaks, open);
                    }
                    continue;
                }

                // 3c. Step-up / jump / exit ladder / exit water onto (nx, cy + 1, nz)
                if (terrain.isStandable(nx, cy + 1, nz) && terrain.isPassableBody(cx, cy + 2, cz)) {
                    TerrainSnapshot.CellKind destUp = terrain.get(nx, cy + 1, nz);
                    double destFootY = terrain.standFootY(nx, cy + 1, nz);
                    double dh = destFootY - curFootY;
                    if (curKind == TerrainSnapshot.CellKind.LADDER) {
                        if (!options.mounted()) {
                            relax(curId, curG, curBreaks, curPlaces, nx, cy + 1, nz, COST_CLIMB_UP, WaypointAction.CLIMB,
                                bound, terrain, options, arena, gScoreByBudget, placeStride, minPlacesClosedByBreaks, open);
                        }
                    } else if (TerrainSnapshot.isWaterKind(curKind)) {
                        relax(curId, curG, curBreaks, curPlaces, nx, cy + 1, nz, COST_WATER_EXIT_UP, WaypointAction.SWIM,
                            bound, terrain, options, arena, gScoreByBudget, placeStride, minPlacesClosedByBreaks, open);
                    } else if (dh <= 0.6001
                        || (curKind == TerrainSnapshot.CellKind.STAIRS
                            && (destUp == TerrainSnapshot.CellKind.STAIRS
                                || destUp == TerrainSnapshot.CellKind.PASSABLE
                                || destUp == TerrainSnapshot.CellKind.SLAB_BOTTOM
                                || destUp == TerrainSnapshot.CellKind.DOOR_OPEN))) {
                        relax(curId, curG, curBreaks, curPlaces, nx, cy + 1, nz, COST_STEP_UP_WALK, WaypointAction.WALK,
                            bound, terrain, options, arena, gScoreByBudget, placeStride, minPlacesClosedByBreaks, open);
                    } else if (dh <= 1.25) {
                        relax(curId, curG, curBreaks, curPlaces, nx, cy + 1, nz, COST_JUMP, WaypointAction.JUMP,
                            bound, terrain, options, arena, gScoreByBudget, placeStride, minPlacesClosedByBreaks, open);
                    }
                    continue;
                }

                // 3d. Safe drop down 1..3 blocks (refuse hazards and deep void drops), plus 1-block gap-jump & PLACE_BLOCK bridging
                if (terrain.isPassableColumn(nx, cy, nz)) {
                    for (int drop = 1; drop <= 3; drop++) {
                        int ny = cy - drop;
                        TerrainSnapshot.CellKind atLanding = terrain.get(nx, ny, nz);
                        if (atLanding == TerrainSnapshot.CellKind.HAZARD
                            || terrain.get(nx, ny - 1, nz) == TerrainSnapshot.CellKind.HAZARD
                            || terrain.isDeepVoidBelow(nx, ny, nz)) {
                            break;
                        }
                        if (terrain.isStandable(nx, ny, nz) && isSafeDropLanding(terrain, nx, ny, nz)) {
                            double verticalDrop = curFootY - terrain.standFootY(nx, ny, nz);
                            WaypointAction act;
                            double cost;
                            if (TerrainSnapshot.isWaterKind(atLanding)) {
                                act = WaypointAction.SWIM;
                                cost = COST_WATER + drop * 0.25;
                            } else if (atLanding == TerrainSnapshot.CellKind.LADDER) {
                                if (options.mounted()) {
                                    break;
                                }
                                act = WaypointAction.CLIMB;
                                cost = COST_CLIMB_DOWN + (drop - 1) * 0.2;
                            } else if (verticalDrop <= 0.6001) {
                                act = WaypointAction.WALK;
                                cost = COST_SLAB_WALK;
                            } else {
                                act = WaypointAction.DROP;
                                cost = 1.0 + drop * (drop == 3 ? 0.6 : 0.35);
                            }
                            relax(curId, curG, curBreaks, curPlaces, nx, ny, nz, cost, act,
                                bound, terrain, options, arena, gScoreByBudget, placeStride, minPlacesClosedByBreaks, open);
                            break;
                        }
                        if (atLanding != TerrainSnapshot.CellKind.PASSABLE) {
                            break;
                        }
                    }
                    // Only jump a known shallow gap. Deep/unknown gaps require an authorized bridge.
                    if (!options.mounted() && !terrain.isDeepVoidBelow(nx, cy, nz)
                        && !TerrainSnapshot.isWaterKind(curKind)
                        && curKind != TerrainSnapshot.CellKind.LADDER
                        && terrain.isPassableBody(cx, cy + 2, cz)
                        && terrain.isPassableBody(nx, cy + 2, nz)
                        && terrain.get(nx, cy - 1, nz) != TerrainSnapshot.CellKind.HAZARD) {
                        int lx = cx + d[0] * 2;
                        int lz = cz + d[1] * 2;
                        TerrainSnapshot.CellKind landKind = terrain.get(lx, cy, lz);
                        if (terrain.isStandable(lx, cy, lz)
                            && landKind != TerrainSnapshot.CellKind.LADDER
                            && landKind != TerrainSnapshot.CellKind.DOOR_CLOSED_OPENABLE
                            && terrain.isPassableBody(lx, cy + 2, lz)
                            && terrain.standFootY(lx, cy, lz) - curFootY <= 0.6001) {
                            relax(curId, curG, curBreaks, curPlaces, lx, cy, lz, COST_GAP_JUMP, WaypointAction.JUMP,
                                bound, terrain, options, arena, gScoreByBudget, placeStride, minPlacesClosedByBreaks, open);
                        }
                    }
                    // 3g. Guarded PLACE_BLOCK bridging across gap / void / non-hazard water (multi-block chains bounded by placeBudget)
                    if (allowPlace && !options.mounted() && curPlaces < maxPlaces
                        && curHasSupport && !terrain.isProtected(cx, cy - 1, cz)
                        && !TerrainSnapshot.isWaterKind(curKind)
                        && curKind != TerrainSnapshot.CellKind.LADDER
                        && terrain.get(nx, cy, nz) != TerrainSnapshot.CellKind.HAZARD
                        && terrain.get(nx, cy + 1, nz) != TerrainSnapshot.CellKind.HAZARD
                        && terrain.isReplaceableForPlace(nx, cy - 1, nz)) {
                        relax(curId, curG, curBreaks, curPlaces + 1, nx, cy, nz,
                            COST_WALK + options.costs().place(curPlaces), WaypointAction.PLACE_BLOCK,
                            bound, terrain, options, arena, gScoreByBudget, placeStride, minPlacesClosedByBreaks, open);
                    }
                    continue;
                }

                // 3e. Guarded CLEAR_BLOCK move (same-Y, plus staircase up/down) ONLY when allowClear, budget remains, solid floor, no hazards, not protected/unbreakable
                if (allowClear && curBreaks < maxBreaks) {
                    int neededBreaks = countClearableBlocks(terrain, nx, cy, nz);
                    if (neededBreaks > 0 && curBreaks + neededBreaks <= maxBreaks) {
                        relax(curId, curG, curBreaks + neededBreaks, curPlaces, nx, cy, nz,
                            COST_WALK + RouteCost.clear(terrain, nx, cy, nz), WaypointAction.CLEAR_BLOCK,
                            bound, terrain, options, arena, gScoreByBudget, placeStride, minPlacesClosedByBreaks, open);
                    }
                    // Staircase up clearing onto (nx, cy + 1, nz)
                    if (!options.mounted() && terrain.isPassableBody(cx, cy + 2, cz)
                        && terrain.get(nx, cy, nz) == TerrainSnapshot.CellKind.SOLID) {
                        int upBreaks = countClearableBlocks(terrain, nx, cy + 1, nz);
                        if (upBreaks > 0 && curBreaks + upBreaks <= maxBreaks) {
                            relax(curId, curG, curBreaks + upBreaks, curPlaces, nx, cy + 1, nz,
                                COST_JUMP + RouteCost.clear(terrain, nx, cy + 1, nz), WaypointAction.CLEAR_BLOCK,
                                bound, terrain, options, arena, gScoreByBudget, placeStride, minPlacesClosedByBreaks, open);
                        }
                    }
                    // Staircase down clearing into (nx, cy - 1, nz)
                    if (!options.mounted() && terrain.isPassableBody(nx, cy + 1, nz)
                        && terrain.get(nx, cy - 2, nz) == TerrainSnapshot.CellKind.SOLID) {
                        int downBreaks = countClearableBlocks(terrain, nx, cy - 1, nz);
                        if (downBreaks > 0 && curBreaks + downBreaks <= maxBreaks) {
                            relax(curId, curG, curBreaks + downBreaks, curPlaces, nx, cy - 1, nz,
                                COST_WALK + 0.5 + RouteCost.clear(terrain, nx, cy - 1, nz), WaypointAction.CLEAR_BLOCK,
                                bound, terrain, options, arena, gScoreByBudget, placeStride, minPlacesClosedByBreaks, open);
                        }
                    }
                }
            }

            // 4. Corner-checked flat diagonal moves (no squeezing across corners or doors/ladders)
            for (int[] d : DIAGONAL) {
                int nx = cx + d[0];
                int nz = cz + d[1];
                TerrainSnapshot.CellKind dest = terrain.get(nx, cy, nz);
                if (dest == TerrainSnapshot.CellKind.LADDER
                    || dest == TerrainSnapshot.CellKind.DOOR_CLOSED_OPENABLE) {
                    continue;
                }
                if (terrain.isStandable(nx, cy, nz)
                    && terrain.isPassableColumn(cx + d[0], cy, cz)
                    && terrain.isPassableColumn(cx, cy, cz + d[1])) {
                    if (TerrainSnapshot.isWaterKind(dest)) {
                        relax(curId, curG, curBreaks, curPlaces, nx, cy, nz, COST_DIAG * COST_WATER, WaypointAction.SWIM,
                            bound, terrain, options, arena, gScoreByBudget, placeStride, minPlacesClosedByBreaks, open);
                    } else if (TerrainSnapshot.isWaterKind(curKind)) {
                        relax(curId, curG, curBreaks, curPlaces, nx, cy, nz, COST_DIAG * COST_WATER_EXIT, WaypointAction.SWIM,
                            bound, terrain, options, arena, gScoreByBudget, placeStride, minPlacesClosedByBreaks, open);
                    } else if (dest == TerrainSnapshot.CellKind.SLAB_BOTTOM
                        || dest == TerrainSnapshot.CellKind.STAIRS) {
                        double dh = terrain.standFootY(nx, cy, nz) - curFootY;
                        if (dh <= 0.6001) {
                            boolean sneak = terrain.isEdgeDropRisk(nx, cy, nz);
                            relax(curId, curG, curBreaks, curPlaces, nx, cy, nz,
                                sneak ? COST_DIAG * COST_SNEAK : COST_DIAG * COST_SLAB_WALK,
                                sneak ? WaypointAction.SNEAK : WaypointAction.WALK,
                                bound, terrain, options, arena, gScoreByBudget, placeStride, minPlacesClosedByBreaks, open);
                        }
                    } else {
                        boolean sneak = (dest != TerrainSnapshot.CellKind.DOOR_OPEN)
                            && terrain.isEdgeDropRisk(nx, cy, nz);
                        relax(curId, curG, curBreaks, curPlaces, nx, cy, nz,
                            sneak ? COST_DIAG * COST_SNEAK : COST_DIAG,
                            sneak ? WaypointAction.SNEAK : WaypointAction.WALK,
                            bound, terrain, options, arena, gScoreByBudget, placeStride, minPlacesClosedByBreaks, open);
                    }
                }
            }
    }

    /**
     * Returns 1 or 2 when (x, y, z) can be safely cleared for passage (solid floor, zero adjacent hazards,
     * every blocking cell in {y, y+1} is clearable — never protected or unbreakable). Returns 0 otherwise.
     */
    static int countClearableBlocks(TerrainSnapshot terrain, int x, int y, int z) {
        if (terrain.get(x, y - 1, z) != TerrainSnapshot.CellKind.SOLID) {
            return 0;
        }
        if (terrain.get(x, y, z) == TerrainSnapshot.CellKind.HAZARD
            || terrain.get(x, y + 1, z) == TerrainSnapshot.CellKind.HAZARD
            || terrain.get(x, y + 2, z) == TerrainSnapshot.CellKind.HAZARD
            || terrain.get(x, y - 1, z) == TerrainSnapshot.CellKind.HAZARD) {
            return 0;
        }
        int needed = 0;
        for (int by = y; by <= y + 1; by++) {
            if (terrain.isPassableBody(x, by, z)) {
                continue;
            }
            if (terrain.isClearable(x, by, z)) {
                needed++;
            } else {
                return 0;
            }
        }
        return needed;
    }

    private static WaypointAction initialActionFor(TerrainSnapshot terrain, int x, int y, int z) {
        TerrainSnapshot.CellKind kind = terrain.get(x, y, z);
        if (TerrainSnapshot.isWaterKind(kind)) return WaypointAction.SWIM;
        if (kind == TerrainSnapshot.CellKind.LADDER) return WaypointAction.CLIMB;
        return WaypointAction.WALK;
    }

    private static boolean isSafeDropLanding(TerrainSnapshot terrain, int x, int y, int z) {
        TerrainSnapshot.CellKind at = terrain.get(x, y, z);
        if (at == TerrainSnapshot.CellKind.HAZARD) return false;
        if (at == TerrainSnapshot.CellKind.PASSABLE && terrain.isDeepVoidBelow(x, y, z)) return false;
        if (TerrainSnapshot.isWaterKind(at)
            || at == TerrainSnapshot.CellKind.SLAB_BOTTOM
            || at == TerrainSnapshot.CellKind.STAIRS
            || at == TerrainSnapshot.CellKind.LADDER) {
            return true;
        }
        return terrain.get(x, y - 1, z) == TerrainSnapshot.CellKind.SOLID;
    }

    private static boolean isGoal(int x, int y, int z, int tx, int ty, int tz, double range, TerrainSnapshot terrain) {
        double dx = x - tx;
        double dz = z - tz;
        double horizontalSq = dx * dx + dz * dz;
        if (horizontalSq > range * range) return false;
        double dy = terrain.standFootY(x, y, z) - terrain.standFootY(tx, ty, tz);
        return withinWalkRange(horizontalSq, dy, range)
            && hasLineOfSight(terrain, x, y, z, tx, ty, tz, Math.sqrt(horizontalSq + dy * dy));
    }

    static boolean withinWalkRange(double horizontalSq, double dy, double range) {
        return Math.abs(dy) <= 2.2 && horizontalSq + dy * dy <= range * range;
    }

    private static boolean hasLineOfSight(
        TerrainSnapshot terrain,
        int fx, int fy, int fz,
        int tx, int ty, int tz,
        double dist
    ) {
        if (fx == tx && fy == ty && fz == tz) {
            return true;
        }
        double sx = fx + 0.5;
        double sy = terrain.standFootY(fx, fy, fz) + 1.35;
        double sz = fz + 0.5;
        double ex = tx + 0.5;
        double ey = ty + 0.5;
        double ez = tz + 0.5;
        int steps = Math.max(12, (int) Math.ceil(dist * 4.0));
        for (int i = 1; i < steps; i++) {
            double t = i / (double) steps;
            double rx = sx + (ex - sx) * t;
            double ry = sy + (ey - sy) * t;
            double rz = sz + (ez - sz) * t;
            int bx = (int) Math.floor(rx);
            int by = (int) Math.floor(ry);
            int bz = (int) Math.floor(rz);
            if ((bx == fx && bz == fz && (by == fy || by == fy + 1))
                || (bx == tx && by == ty && bz == tz)) {
                continue;
            }
            if (!terrain.isTransparentForLos(bx, by, bz, ry - by)) {
                return false;
            }
        }
        return true;
    }

    // Each edge costs at least its horizontal octile length, even on a drop.
    // Subtract the maximum octile length inside the allowed disk. For radii below
    // one cell only the target column can qualify. Visibility may narrow this set.
    private record GoalBound(int x, int z, double range) {
        private static final double DIAGONAL_EXTRA = COST_DIAG - COST_WALK;
        private static final double MAX_OCTILE_PER_BLOCK = Math.hypot(COST_WALK, DIAGONAL_EXTRA);

        double estimate(int fromX, int fromZ) {
            double dx = Math.abs(fromX - x);
            double dz = Math.abs(fromZ - z);
            double octile = COST_WALK * Math.max(dx, dz) + DIAGONAL_EXTRA * Math.min(dx, dz);
            return range < 1.0 ? octile : Math.max(0.0, octile - range * MAX_OCTILE_PER_BLOCK);
        }
    }

    private static boolean isClosedDominated(
        Long2IntOpenHashMap[] minPlacesClosedByBreaks,
        long posKey,
        int curBreaks,
        int curPlaces
    ) {
        for (int b = 0; b <= curBreaks; b++) {
            Long2IntOpenHashMap map = minPlacesClosedByBreaks[b];
            if (map != null && map.get(posKey) <= curPlaces) {
                return true;
            }
        }
        return false;
    }

    private static void markClosed(
        Long2IntOpenHashMap[] minPlacesClosedByBreaks,
        long posKey,
        int curBreaks,
        int curPlaces
    ) {
        Long2IntOpenHashMap map = minPlacesClosedByBreaks[curBreaks];
        if (map == null) {
            map = new Long2IntOpenHashMap(curBreaks == 0 ? 256 : 64);
            map.defaultReturnValue(Integer.MAX_VALUE);
            minPlacesClosedByBreaks[curBreaks] = map;
        }
        if (curPlaces < map.get(posKey)) {
            map.put(posKey, curPlaces);
        }
    }

    private static Long2DoubleOpenHashMap gScoreMap(
        Long2DoubleOpenHashMap[] byBudget,
        int breaks,
        int places,
        int placeStride
    ) {
        int slot = breaks * placeStride + places;
        Long2DoubleOpenHashMap map = byBudget[slot];
        if (map == null) {
            map = new Long2DoubleOpenHashMap((breaks == 0 && places == 0) ? 256 : 64);
            map.defaultReturnValue(Double.POSITIVE_INFINITY);
            byBudget[slot] = map;
        }
        return map;
    }

    // A snapshot cannot prove which neighbouring face holds a wall, ceiling or floor attachment.
    // Keep the target and all potential anchors intact, even when the cheaper path cuts through one.
    public static boolean reservedForInteraction(@Nullable BlockPosDto target, int x, int y, int z) {
        return target != null && Math.abs(target.x() - x) + Math.abs(target.y() - y) + Math.abs(target.z() - z) <= 1;
    }

    private static void relax(
        int curId,
        double curG,
        int nextBreaks,
        int nextPlaces,
        int nx, int ny, int nz,
        double stepCost,
        WaypointAction action,
        GoalBound bound,
        TerrainSnapshot terrain,
        SearchOptions options,
        NodeArena arena,
        Long2DoubleOpenHashMap[] gScoreByBudget,
        int placeStride,
        Long2IntOpenHashMap[] minPlacesClosedByBreaks,
        IntMinHeap open
    ) {
        if (options.mounted() && !terrain.hasMountedClearance(nx, ny, nz, options.mountWidth(), options.mountHeight())) {
            return;
        }
        BlockPosDto reserved = arena.interactionTarget;
        if (action == WaypointAction.CLEAR_BLOCK && reserved != null) {
            for (int y = ny; y <= ny + 1; y++) {
                if (!terrain.isPassableBody(nx, y, nz) && reservedForInteraction(reserved, nx, y, nz)) return;
            }
        }
        if (action == WaypointAction.PLACE_BLOCK && reserved != null
            && nx == reserved.x() && ny - 1 == reserved.y() && nz == reserved.z()) return;
        long nextKey = BlockPos.asLong(nx, ny, nz);
        TerrainSnapshot route = switch (action) {
            case PLACE_BLOCK -> terrain.withSupport(nx, ny - 1, nz);
            case CLEAR_BLOCK -> terrain.withClearedColumn(nx, ny, nz, nextBreaks - arena.breaksUsed[curId]);
            default -> terrain;
        };
        long visit = arena.visitKey(route, nextKey, curId);
        if (isClosedDominated(minPlacesClosedByBreaks, visit, nextBreaks, nextPlaces)) {
            return;
        }
        double slowPenalty = (terrain.isSlow(nx, ny, nz) || terrain.isSlow(nx, ny - 1, nz))
            ? COST_SLOW_PENALTY
            : 0.0;
        if (action == WaypointAction.CLEAR_BLOCK || action == WaypointAction.PLACE_BLOCK) {
            stepCost += options.costs().turn(arena.heading(arena.pos[curId], arena.parent[curId]),
                arena.heading(nextKey, curId), action == WaypointAction.PLACE_BLOCK);
        }
        double tentativeG = curG + stepCost + slowPenalty;
        Long2DoubleOpenHashMap gMap = gScoreMap(gScoreByBudget, nextBreaks, nextPlaces, placeStride);
        if (tentativeG < gMap.get(visit)) {
            gMap.put(visit, tentativeG);
            int nextId = arena.add(nextKey, curId, action, nextBreaks, nextPlaces, route);
            open.push(nextId, tentativeG, tentativeG + bound.estimate(nx, nz));
        }
    }

    private static PathResult reconstruct(NodeArena arena, int goalNodeId, int expanded, RouteCost costs, double g) {
        List<BlockPosDto> path = new ArrayList<>();
        List<WaypointAction> acts = new ArrayList<>();
        int cur = goalNodeId;
        while (cur != NO_PARENT) {
            long posKey = arena.pos[cur];
            path.add(new BlockPosDto(BlockPos.getX(posKey), BlockPos.getY(posKey), BlockPos.getZ(posKey)));
            acts.add(ACTIONS[arena.action[cur] & 0xFF]);
            cur = arena.parent[cur];
        }
        Collections.reverse(path);
        Collections.reverse(acts);
        return new PathResult(true, List.copyOf(path), List.copyOf(acts), expanded, "ok",
            costs.estimate(g, arena.breaksUsed[goalNodeId], arena.placesUsed[goalNodeId]));
    }
}
