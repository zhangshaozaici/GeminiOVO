package io.github.zhangshaozaici.geminiovo.interaction;

import io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer;
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto;
import net.minecraft.core.BlockPos;
import net.minecraft.core.Direction;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.util.Mth;
import net.minecraft.world.entity.ai.attributes.AttributeInstance;
import net.minecraft.world.item.BlockItem;
import net.minecraft.world.item.BoatItem;
import net.minecraft.world.item.BottleItem;
import net.minecraft.world.item.BucketItem;
import net.minecraft.world.item.Item;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.item.PlaceOnWaterBlockItem;
import net.minecraft.world.level.ClipContext;
import net.minecraft.world.level.block.state.BlockState;
import net.minecraft.world.level.material.FluidState;
import net.minecraft.world.level.material.Fluids;
import net.minecraft.world.phys.AABB;
import net.minecraft.world.phys.BlockHitResult;
import net.minecraft.world.phys.HitResult;
import net.minecraft.world.phys.Vec3;
import net.minecraft.world.phys.shapes.Shapes;
import net.minecraft.world.phys.shapes.VoxelShape;
import net.minecraftforge.common.ForgeMod;
import net.minecraftforge.common.capabilities.ForgeCapabilities;
import net.minecraftforge.fluids.capability.IFluidHandlerItem;

import javax.annotation.Nullable;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Comparator;
import java.util.List;
import java.util.Locale;
import java.util.function.Predicate;

/**
 * Single source of truth for block reach, real selection-shape (OUTLINE) raycasting,
 * face-locked probe ordering, unloaded-chunk guards, and per-tick raycast/candidate caps.
 */
public final class TargetReachPolicy {

    public static final double DEFAULT_BLOCK_REACH = 4.5;
    public static final double CONTAINER_REACH = 5.0;
    public static final double STANDING_EYE_HEIGHT = 1.62;
    public static final double CROUCHING_EYE_HEIGHT = 1.27;
    public static final double FACE_INSET = 0.08;
    public static final int MAX_INSET_POINTS_PER_FACE = 4;
    public static final int MAX_PROBES_PER_FACE = 1 + 1 + MAX_INSET_POINTS_PER_FACE;
    public static final int MAX_RAYCASTS_PER_TICK = 64;
    public static final int MAX_CANDIDATE_POSITIONS_PER_TICK = 48;
    public static final int MAX_SEARCH_NODES_PER_TICK = 256;
    public static final int MAX_RECOMPUTES_PER_TICK = 4;

    private static final double EPS = 1e-6;
    private static final double DUP_DIST_SQR = 1e-6;
    private static final double MAX_NUDGE = 0.005;
    private static final int MAX_CHUNK_TRAVERSAL_STEPS = 64;
    private static final List<AABB> FULL_UNIT_BOX = List.of(new AABB(0.0, 0.0, 0.0, 1.0, 1.0, 1.0));

    public enum ActionKind {
        BREAK,
        USE_BLOCK,
        PLACE,
        CONTAINER
    }

    public enum HeldFluidUseKind {
        NONE,
        EMPTY_FLUID_CONTAINER,
        FILLED_FLUID_CONTAINER,
        ANY_FLUID_SURFACE
    }

    /**
     * Pure fluid-clip mode policy: never globally replaces Fluid.NONE.
     * Selects SOURCE_ONLY / ANY only for USE_BLOCK when the held item natively targets fluids.
     */
    public static ClipContext.Fluid fluidModeFor(ActionKind kind, @Nullable HeldFluidUseKind heldFluidUse) {
        if (kind != ActionKind.USE_BLOCK || heldFluidUse == null) {
            return ClipContext.Fluid.NONE;
        }
        return switch (heldFluidUse) {
            case EMPTY_FLUID_CONTAINER -> ClipContext.Fluid.SOURCE_ONLY;
            case ANY_FLUID_SURFACE -> ClipContext.Fluid.ANY;
            case NONE, FILLED_FLUID_CONTAINER -> ClipContext.Fluid.NONE;
        };
    }

    public static HeldFluidUseKind classifyHeldFluidUse(@Nullable ItemStack held) {
        if (held == null || held.isEmpty()) {
            return HeldFluidUseKind.NONE;
        }
        Item item = held.getItem();
        if (item instanceof BucketItem bucket) {
            return bucket.getFluid() == Fluids.EMPTY
                ? HeldFluidUseKind.EMPTY_FLUID_CONTAINER
                : HeldFluidUseKind.FILLED_FLUID_CONTAINER;
        }
        if (item instanceof BottleItem || item instanceof PlaceOnWaterBlockItem) {
            return HeldFluidUseKind.EMPTY_FLUID_CONTAINER;
        }
        if (item instanceof BoatItem) {
            return HeldFluidUseKind.ANY_FLUID_SURFACE;
        }
        if (!(item instanceof BlockItem)) {
            var opt = held.getCapability(ForgeCapabilities.FLUID_HANDLER_ITEM).resolve();
            if (opt.isPresent()) {
                IFluidHandlerItem handler = opt.get();
                boolean hasFluid = false;
                boolean hasSpace = false;
                for (int t = 0; t < handler.getTanks(); t++) {
                    var fs = handler.getFluidInTank(t);
                    int cap = handler.getTankCapacity(t);
                    if (!fs.isEmpty()) {
                        hasFluid = true;
                    }
                    if (fs.getAmount() < cap) {
                        hasSpace = true;
                    }
                }
                if (!hasFluid && hasSpace) {
                    return HeldFluidUseKind.EMPTY_FLUID_CONTAINER;
                }
                if (hasFluid) {
                    return HeldFluidUseKind.FILLED_FLUID_CONTAINER;
                }
            }
        }
        return HeldFluidUseKind.NONE;
    }

    public static ClipContext.Fluid fluidModeForHeldItem(@Nullable ItemStack held, ActionKind kind) {
        return fluidModeFor(kind, classifyHeldFluidUse(held));
    }

    public record HitCandidate(
        BlockPosDto targetPos,
        @Nullable BlockPosDto supportPos,
        @Nullable Vec3 hitVec,
        @Nullable Direction face,
        @Nullable BlockPosDto placePos,
        String failureReason,
        boolean reachable
    ) {
        public BlockPos hitBlockPos() {
            return supportPos != null ? supportPos.toBlockPos() : targetPos.toBlockPos();
        }

        @Nullable
        public BlockHitResult toBlockHitResult() {
            if (!reachable || hitVec == null || face == null) {
                return null;
            }
            return new BlockHitResult(hitVec, face, hitBlockPos(), false);
        }

        public static HitCandidate unreachable(
            BlockPosDto targetPos,
            @Nullable BlockPosDto supportPos,
            @Nullable Direction face,
            @Nullable BlockPosDto placePos,
            String reason
        ) {
            return new HitCandidate(targetPos, supportPos, null, face, placePos, reason == null ? "unreachable" : reason, false);
        }
    }

    public enum RayHitKind {
        MISS,
        BLOCK,
        UNLOADED
    }

    public record RayHit(
        RayHitKind kind,
        @Nullable BlockPos blockPos,
        @Nullable Direction face,
        @Nullable Vec3 hitVec
    ) {
        private static final RayHit MISS_INSTANCE = new RayHit(RayHitKind.MISS, null, null, null);

        public static RayHit miss() {
            return MISS_INSTANCE;
        }

        public static RayHit block(BlockPos pos, Direction face, Vec3 hitVec) {
            return new RayHit(RayHitKind.BLOCK, pos, face, hitVec);
        }

        public static RayHit unloaded(BlockPos pos) {
            return new RayHit(RayHitKind.UNLOADED, pos, null, null);
        }
    }

    public interface RaycastPort {
        boolean isChunkLoaded(BlockPos pos);

        List<AABB> getOutlineBoxes(BlockPos pos);

        RayHit clipFirstHit(Vec3 from, Vec3 to);

        @Nullable
        default RayHit probe(Vec3 from, Vec3 to, TickBudget budget) {
            return budget.tryConsumeRaycast() ? clipFirstHit(from, to) : null;
        }
    }

    /**
     * Hard per-tick caps for reach evaluation and stand-position search so raycasting never stalls server ticks.
     */
    public static final class TickBudget {
        private final int maxRaycasts;
        private final int maxCandidates;
        private final int maxRecomputes;
        private final int maxNodes;
        private int nodesUsed;
        private boolean hasTick;
        private long lastTick;
        private int raycastsUsed;
        private int candidatesUsed;
        private int recomputesUsed;

        public TickBudget(int maxRaycasts, int maxCandidates, int maxRecomputes) {
            this(maxRaycasts, maxCandidates, maxRecomputes, MAX_SEARCH_NODES_PER_TICK);
        }

        public TickBudget(int maxRaycasts, int maxCandidates, int maxRecomputes, int maxNodes) {
            this.maxNodes = Math.max(0, maxNodes);
            this.maxRaycasts = Math.max(0, maxRaycasts);
            this.maxCandidates = Math.max(0, maxCandidates);
            this.maxRecomputes = Math.max(0, maxRecomputes);
        }

        public static TickBudget defaultTick() {
            return new TickBudget(MAX_RAYCASTS_PER_TICK, MAX_CANDIDATE_POSITIONS_PER_TICK, MAX_RECOMPUTES_PER_TICK);
        }

        public static TickBudget forSingleCall(int maxRaycasts) {
            return new TickBudget(maxRaycasts, 1, 1);
        }

        public void resetIfNewTick(long currentTick) {
            if (!hasTick || lastTick != currentTick) {
                hasTick = true;
                lastTick = currentTick;
                nodesUsed = 0;
                raycastsUsed = 0;
                candidatesUsed = 0;
                recomputesUsed = 0;
            }
        }

        public int nodesUsed() { return nodesUsed; }

        public boolean tryConsumeNode() {
            if (nodesUsed >= maxNodes) return false;
            nodesUsed++;
            return true;
        }

        public boolean tryConsumeRaycast() {
            if (raycastsUsed >= maxRaycasts) {
                return false;
            }
            raycastsUsed++;
            return true;
        }

        public boolean tryConsumeCandidate() {
            if (candidatesUsed >= maxCandidates) {
                return false;
            }
            candidatesUsed++;
            return true;
        }

        public boolean tryConsumeRecompute() {
            if (recomputesUsed >= maxRecomputes) {
                return false;
            }
            recomputesUsed++;
            return true;
        }

        public int raycastsUsed() { return raycastsUsed; }
        public int candidatesUsed() { return candidatesUsed; }
        public int recomputesUsed() { return recomputesUsed; }
        public int raycastsRemaining() { return Math.max(0, maxRaycasts - raycastsUsed); }
        public int candidatesRemaining() { return Math.max(0, maxCandidates - candidatesUsed); }
        public int recomputesRemaining() { return Math.max(0, maxRecomputes - recomputesUsed); }
    }

    private record ProbeSpec(Vec3 point, AABB localBox) {}

    private TargetReachPolicy() {}

    public static double effectiveReach(ActionKind kind, @Nullable Double maxReachOverride) {
        double base = (kind == ActionKind.CONTAINER) ? CONTAINER_REACH : DEFAULT_BLOCK_REACH;
        if (maxReachOverride != null && Double.isFinite(maxReachOverride)) {
            return Math.min(base, Math.max(0.0, maxReachOverride));
        }
        return base;
    }

    public static double effectiveReach(
        ActionKind kind,
        @Nullable CompanionPlayer companion,
        @Nullable Double maxReachOverride
    ) {
        double reach = effectiveReach(kind, maxReachOverride);
        if (companion != null && ForgeMod.BLOCK_REACH.isPresent()) {
            AttributeInstance attr = companion.getAttribute(ForgeMod.BLOCK_REACH.get());
            if (attr != null) {
                double val = attr.getValue();
                if (Double.isFinite(val) && val > 0.0 && val < DEFAULT_BLOCK_REACH) {
                    reach = Math.min(reach, val);
                }
            }
        }
        return reach;
    }

    public static HitCandidate resolve(
        RaycastPort port,
        Vec3 eyePos,
        ActionKind kind,
        BlockPosDto targetPos,
        @Nullable BlockPosDto supportPos,
        @Nullable Direction requestedFace,
        @Nullable Double maxReachOverride,
        @Nullable TickBudget budget
    ) {
        return resolve(port, eyePos, kind, targetPos, supportPos, requestedFace, maxReachOverride, budget, null);
    }

    public static HitCandidate resolve(
        RaycastPort port,
        Vec3 eyePos,
        ActionKind kind,
        BlockPosDto targetPos,
        @Nullable BlockPosDto supportPos,
        @Nullable Direction requestedFace,
        @Nullable Double maxReachOverride,
        @Nullable TickBudget budget,
        @Nullable Predicate<BlockPosDto> supportFilter
    ) {
        return resolve(port, eyePos, kind, targetPos, supportPos, requestedFace, maxReachOverride, budget, supportFilter, null);
    }

    public static HitCandidate resolve(
        RaycastPort port,
        Vec3 eyePos,
        ActionKind kind,
        BlockPosDto targetPos,
        @Nullable BlockPosDto supportPos,
        @Nullable Direction requestedFace,
        @Nullable Double maxReachOverride,
        @Nullable TickBudget budget,
        @Nullable Predicate<BlockPosDto> supportFilter,
        @Nullable BlockAim aim
    ) {
        double maxReach = effectiveReach(kind, maxReachOverride);
        TickBudget activeBudget = budget != null ? budget : TickBudget.forSingleCall(MAX_RAYCASTS_PER_TICK);
        return resolveWithLimit(port, eyePos, kind, targetPos, supportPos, requestedFace, maxReach, activeBudget, supportFilter, aim);
    }

    public static HitCandidate resolveLive(
        ServerLevel level,
        CompanionPlayer companion,
        ActionKind kind,
        BlockPosDto targetPos,
        @Nullable BlockPosDto supportPos,
        @Nullable Direction requestedFace
    ) {
        return resolveLive(level, companion, kind, targetPos, supportPos, requestedFace, null, ClipContext.Fluid.NONE, null);
    }

    public static HitCandidate resolveLive(
        ServerLevel level,
        CompanionPlayer companion,
        ActionKind kind,
        BlockPosDto targetPos,
        @Nullable BlockPosDto supportPos,
        @Nullable Direction requestedFace,
        @Nullable Double maxReachOverride,
        ClipContext.Fluid fluidMode,
        @Nullable TickBudget budget
    ) {
        return resolveLive(level, companion, kind, targetPos, supportPos, requestedFace, maxReachOverride, fluidMode, budget, null);
    }

    public static HitCandidate resolveLive(
        ServerLevel level,
        CompanionPlayer companion,
        ActionKind kind,
        BlockPosDto targetPos,
        @Nullable BlockPosDto supportPos,
        @Nullable Direction requestedFace,
        @Nullable Double maxReachOverride,
        ClipContext.Fluid fluidMode,
        @Nullable TickBudget budget,
        @Nullable Predicate<BlockPosDto> supportFilter
    ) {
        return resolveLive(level, companion, kind, targetPos, supportPos, requestedFace, maxReachOverride, fluidMode, budget, supportFilter, null);
    }

    public static HitCandidate resolveLive(
        ServerLevel level,
        CompanionPlayer companion,
        ActionKind kind,
        BlockPosDto targetPos,
        @Nullable BlockPosDto supportPos,
        @Nullable Direction requestedFace,
        @Nullable Double maxReachOverride,
        ClipContext.Fluid fluidMode,
        @Nullable TickBudget budget,
        @Nullable Predicate<BlockPosDto> supportFilter,
        @Nullable BlockAim aim
    ) {
        double maxReach = effectiveReach(kind, companion, maxReachOverride);
        ClipContext.Fluid effectiveFluid = fluidMode != null ? fluidMode : ClipContext.Fluid.NONE;
        TickBudget activeBudget = budget != null ? budget : TickBudget.forSingleCall(MAX_RAYCASTS_PER_TICK);
        RaycastPort port = livePort(level, companion, effectiveFluid);
        return resolveWithLimit(port, companion.getEyePosition(), kind, targetPos, supportPos, requestedFace, maxReach, activeBudget, supportFilter, aim);
    }

    public static HitCandidate resolveLiveWithPreferredFace(
        ServerLevel level,
        CompanionPlayer companion,
        ActionKind kind,
        BlockPosDto targetPos,
        @Nullable BlockPosDto supportPos,
        @Nullable Direction requestedFace,
        @Nullable Direction preferredFace,
        @Nullable Double maxReachOverride,
        ClipContext.Fluid fluidMode,
        @Nullable TickBudget budget,
        @Nullable Predicate<BlockPosDto> supportFilter
    ) {
        return resolveLiveWithPreferredFace(level, companion, kind, targetPos, supportPos, requestedFace, preferredFace, maxReachOverride, fluidMode, budget, supportFilter, null);
    }

    public static HitCandidate resolveLiveWithPreferredFace(
        ServerLevel level,
        CompanionPlayer companion,
        ActionKind kind,
        BlockPosDto targetPos,
        @Nullable BlockPosDto supportPos,
        @Nullable Direction requestedFace,
        @Nullable Direction preferredFace,
        @Nullable Double maxReachOverride,
        ClipContext.Fluid fluidMode,
        @Nullable TickBudget budget,
        @Nullable Predicate<BlockPosDto> supportFilter,
        @Nullable BlockAim aim
    ) {
        if (requestedFace != null || preferredFace == null) {
            return resolveLive(level, companion, kind, targetPos, supportPos, requestedFace, maxReachOverride, fluidMode, budget, supportFilter, aim);
        }
        HitCandidate first = resolveLive(level, companion, kind, targetPos, supportPos, preferredFace, maxReachOverride, fluidMode, budget, supportFilter, aim);
        if (first.reachable() || "raycast_budget_exhausted".equals(first.failureReason())) {
            return first;
        }
        return resolveLive(level, companion, kind, targetPos, supportPos, null, maxReachOverride, fluidMode, budget, supportFilter, aim);
    }

    public static RaycastPort livePort(ServerLevel level, CompanionPlayer companion, ClipContext.Fluid fluidMode) {
        ClipContext.Fluid effectiveFluid = fluidMode != null ? fluidMode : ClipContext.Fluid.NONE;
        return new RaycastPort() {
            @Override
            public boolean isChunkLoaded(BlockPos pos) {
                return level.getChunkSource().hasChunk(pos.getX() >> 4, pos.getZ() >> 4);
            }

            @Override
            public List<AABB> getOutlineBoxes(BlockPos pos) {
                if (!isChunkLoaded(pos)) {
                    return List.of();
                }
                BlockState state = level.getBlockState(pos);
                VoxelShape blockShape = state.isAir() ? Shapes.empty() : state.getShape(level, pos, net.minecraft.world.phys.shapes.CollisionContext.of(companion));
                if (effectiveFluid != ClipContext.Fluid.NONE) {
                    FluidState fluidState = state.getFluidState();
                    if (!fluidState.isEmpty() && effectiveFluid.canPick(fluidState)) {
                        VoxelShape fluidShape = fluidState.getShape(level, pos);
                        if (!fluidShape.isEmpty()) {
                            VoxelShape combined = blockShape.isEmpty() ? fluidShape : Shapes.or(blockShape, fluidShape);
                            return combined.toAabbs();
                        }
                    }
                }
                if (blockShape.isEmpty()) {
                    return List.of();
                }
                return blockShape.toAabbs();
            }

            @Override
            public RayHit clipFirstHit(Vec3 from, Vec3 to) {
                return TargetReachPolicy.clipFirstHit(level, companion, from, to, effectiveFluid);
            }
        };
    }

    public static Vec3 lookDirection(float yawDeg, float pitchDeg) {
        float pitchRad = pitchDeg * ((float) Math.PI / 180.0F);
        float negYawRad = -yawDeg * ((float) Math.PI / 180.0F);
        float cosYaw = Mth.cos(negYawRad);
        float sinYaw = Mth.sin(negYawRad);
        float cosPitch = Mth.cos(pitchRad);
        float sinPitch = Mth.sin(pitchRad);
        return new Vec3(sinYaw * cosPitch, -sinPitch, cosYaw * cosPitch);
    }

    public static RayHit clipLookRay(RaycastPort port, Vec3 eyePos, float yawDeg, float pitchDeg, double maxReach) {
        Vec3 dir = lookDirection(yawDeg, pitchDeg);
        Vec3 to = eyePos.add(dir.scale(Math.max(0.0, maxReach) + 0.05));
        return port.clipFirstHit(eyePos, to);
    }

    /**
     * Verifies whether the current eye ray along (yawDeg, pitchDeg) actually hits the required
     * target block (or valid support face for PLACE) as its first hit within maxReach.
     */
    public static HitCandidate resolveLookHit(
        RaycastPort port,
        Vec3 eyePos,
        float yawDeg,
        float pitchDeg,
        ActionKind kind,
        BlockPosDto targetPos,
        @Nullable BlockPosDto supportPos,
        @Nullable Direction requestedFace,
        double maxReach,
        @Nullable Predicate<BlockPosDto> supportFilter
    ) {
        return resolveLookHit(port, eyePos, yawDeg, pitchDeg, kind, targetPos, supportPos, requestedFace, maxReach, supportFilter, null);
    }

    public static HitCandidate resolveLookHit(
        RaycastPort port,
        Vec3 eyePos,
        float yawDeg,
        float pitchDeg,
        ActionKind kind,
        BlockPosDto targetPos,
        @Nullable BlockPosDto supportPos,
        @Nullable Direction requestedFace,
        double maxReach,
        @Nullable Predicate<BlockPosDto> supportFilter,
        @Nullable BlockAim aim
    ) {
        RayHit hit = clipLookRay(port, eyePos, yawDeg, pitchDeg, maxReach);
        if (hit.kind() == RayHitKind.UNLOADED) {
            return HitCandidate.unreachable(targetPos, supportPos, requestedFace,
                kind == ActionKind.PLACE ? targetPos : null, "Ray crosses unloaded chunk");
        }
        if (hit.kind() != RayHitKind.BLOCK || hit.blockPos() == null || hit.face() == null || hit.hitVec() == null) {
            return HitCandidate.unreachable(targetPos, supportPos, requestedFace,
                kind == ActionKind.PLACE ? targetPos : null, "Crosshair not aimed at target");
        }
        if (eyePos.distanceTo(hit.hitVec()) > maxReach + EPS) {
            return HitCandidate.unreachable(targetPos, supportPos, requestedFace,
                kind == ActionKind.PLACE ? targetPos : null, "Crosshair hit out of reach");
        }
        BlockPos hitPos = hit.blockPos();
        Direction hitFace = hit.face();
        if (aim != null && (!aim.acceptsPoint(hitPos, hitFace, hit.hitVec()) || !aim.acceptsAngles(yawDeg, pitchDeg))) {
            return HitCandidate.unreachable(targetPos, supportPos, requestedFace,
                kind == ActionKind.PLACE ? targetPos : null, "Crosshair outside requested aim region or view angles");
        }
        if (kind == ActionKind.PLACE) {
            BlockPos expectedPlace = targetPos.toBlockPos();
            if (!hitPos.relative(hitFace).equals(expectedPlace)) {
                return HitCandidate.unreachable(targetPos, supportPos, requestedFace, targetPos,
                    "Crosshair hit " + hitPos.toShortString() + ":" + hitFace.getName()
                        + " does not place into " + targetPos.key());
            }
            if (requestedFace != null && hitFace != requestedFace) {
                return HitCandidate.unreachable(targetPos, supportPos, requestedFace, targetPos,
                    "Crosshair on face " + hitFace.getName() + " instead of " + requestedFace.getName());
            }
            if (supportPos != null && !supportPos.toBlockPos().equals(hitPos)) {
                return HitCandidate.unreachable(targetPos, supportPos, requestedFace, targetPos,
                    "Crosshair on support " + hitPos.toShortString() + " instead of " + supportPos.key());
            }
            BlockPosDto actualSupport = BlockPosDto.from(hitPos);
            if (supportFilter != null && !supportFilter.test(actualSupport)) {
                return HitCandidate.unreachable(targetPos, actualSupport, hitFace, targetPos,
                    "Support block at " + actualSupport.key() + " denied");
            }
            return new HitCandidate(targetPos, actualSupport, hit.hitVec(), hitFace, targetPos, "", true);
        }
        if (!hitPos.equals(targetPos.toBlockPos())) {
            return HitCandidate.unreachable(targetPos, null, requestedFace, null,
                "Crosshair aimed at " + hitPos.toShortString() + " instead of " + targetPos.key());
        }
        if (requestedFace != null && hitFace != requestedFace) {
            return HitCandidate.unreachable(targetPos, null, requestedFace, null,
                "Crosshair on face " + hitFace.getName() + " instead of " + requestedFace.getName());
        }
        BlockPosDto resolvedPlacePos = (kind == ActionKind.USE_BLOCK)
            ? BlockPosDto.from(hitPos.relative(hitFace))
            : null;
        return new HitCandidate(targetPos, null, hit.hitVec(), hitFace, resolvedPlacePos, "", true);
    }

    public static HitCandidate resolveLookHitLive(
        ServerLevel level,
        CompanionPlayer companion,
        ActionKind kind,
        BlockPosDto targetPos,
        @Nullable BlockPosDto supportPos,
        @Nullable Direction requestedFace,
        @Nullable Double maxReachOverride,
        ClipContext.Fluid fluidMode,
        @Nullable Predicate<BlockPosDto> supportFilter
    ) {
        return resolveLookHitLive(level, companion, kind, targetPos, supportPos, requestedFace, maxReachOverride, fluidMode, supportFilter, null);
    }

    public static HitCandidate resolveLookHitLive(
        ServerLevel level,
        CompanionPlayer companion,
        ActionKind kind,
        BlockPosDto targetPos,
        @Nullable BlockPosDto supportPos,
        @Nullable Direction requestedFace,
        @Nullable Double maxReachOverride,
        ClipContext.Fluid fluidMode,
        @Nullable Predicate<BlockPosDto> supportFilter,
        @Nullable BlockAim aim
    ) {
        double maxReach = effectiveReach(kind, companion, maxReachOverride);
        ClipContext.Fluid effectiveFluid = fluidMode != null ? fluidMode : ClipContext.Fluid.NONE;
        RaycastPort port = livePort(level, companion, effectiveFluid);
        return resolveLookHit(
            port, companion.getEyePosition(), companion.getYRot(), companion.getXRot(),
            kind, targetPos, supportPos, requestedFace, maxReach, supportFilter, aim
        );
    }

    public static RayHit clipFirstHit(
        ServerLevel level,
        CompanionPlayer companion,
        Vec3 from,
        Vec3 to,
        ClipContext.Fluid fluidMode
    ) {
        BlockPos unloadedPos = findFirstUnloadedChunkPos(level, from, to);
        if (unloadedPos != null) {
            return RayHit.unloaded(unloadedPos);
        }
        BlockHitResult hit = level.clip(new ClipContext(
            from,
            to,
            ClipContext.Block.OUTLINE,
            fluidMode != null ? fluidMode : ClipContext.Fluid.NONE,
            companion
        ));
        if (hit.getType() == HitResult.Type.BLOCK) {
            return RayHit.block(hit.getBlockPos(), hit.getDirection(), hit.getLocation());
        }
        return RayHit.miss();
    }

    @Nullable
    public static String checkLineOfSight(
        ServerLevel level,
        CompanionPlayer companion,
        Vec3 target,
        BlockPos allowedHitA,
        @Nullable BlockPos allowedHitB
    ) {
        return checkLineOfSight(level, companion, target, allowedHitA, allowedHitB, ClipContext.Fluid.NONE);
    }

    @Nullable
    public static String checkLineOfSight(
        ServerLevel level,
        CompanionPlayer companion,
        Vec3 target,
        BlockPos allowedHitA,
        @Nullable BlockPos allowedHitB,
        ClipContext.Fluid fluidMode
    ) {
        RayHit hit = clipFirstHit(level, companion, companion.getEyePosition(), target, fluidMode);
        if (hit.kind() == RayHitKind.UNLOADED) {
            return "Line of sight crosses unloaded chunk at " + hit.blockPos().toShortString();
        }
        if (hit.kind() == RayHitKind.BLOCK) {
            BlockPos hitPos = hit.blockPos();
            if (!hitPos.equals(allowedHitA) && !hitPos.equals(allowedHitB)) {
                return "Line of sight obstructed by " + hitPos.toShortString();
            }
        }
        return null;
    }

    private static HitCandidate resolveWithLimit(
        RaycastPort port,
        Vec3 eyePos,
        ActionKind kind,
        BlockPosDto targetPos,
        @Nullable BlockPosDto supportPos,
        @Nullable Direction requestedFace,
        double maxReach,
        TickBudget budget,
        @Nullable Predicate<BlockPosDto> supportFilter, @Nullable BlockAim aim
    ) {
        BlockPos targetMcPos = targetPos.toBlockPos();
        if (!port.isChunkLoaded(targetMcPos)) {
            return HitCandidate.unreachable(
                targetPos,
                supportPos,
                requestedFace,
                kind == ActionKind.PLACE ? targetPos : null,
                kind == ActionKind.PLACE ? "Placement chunk is unloaded" : "Target block chunk is unloaded"
            );
        }

        if (kind == ActionKind.PLACE) {
            return resolvePlace(port, eyePos, targetPos, supportPos, requestedFace, maxReach, budget, supportFilter, aim);
        }

        List<AABB> localBoxes = port.getOutlineBoxes(targetMcPos);
        if (localBoxes.isEmpty()) {
            return HitCandidate.unreachable(targetPos, null, requestedFace, null, "Target block has empty selection shape");
        }

        List<Direction> faces = orderFacesBySight(eyePos, targetMcPos, localBoxes, requestedFace);
        if (faces.isEmpty()) {
            return HitCandidate.unreachable(targetPos, null, requestedFace, null, "No visible face on target block");
        }

        FailureTracker failures = new FailureTracker();
        boolean allowInsideAnyFace = (requestedFace == null);
        for (Direction face : faces) {
            HitCandidate hit = probeFace(port, eyePos, kind, targetPos, null, targetMcPos, localBoxes, face, maxReach, budget, failures, allowInsideAnyFace, aim);
            if (hit != null) {
                return hit;
            }
            if (failures.budgetExhausted) {
                return HitCandidate.unreachable(targetPos, null, requestedFace, null, "raycast_budget_exhausted");
            }
        }
        return HitCandidate.unreachable(
            targetPos,
            null,
            requestedFace,
            null,
            failures.describe(requestedFace, maxReach, targetMcPos)
        );
    }

    private static HitCandidate resolvePlace(
        RaycastPort port,
        Vec3 eyePos,
        BlockPosDto placePos,
        @Nullable BlockPosDto explicitSupport,
        @Nullable Direction requestedFace,
        double maxReach,
        TickBudget budget,
        @Nullable Predicate<BlockPosDto> supportFilter, @Nullable BlockAim aim
    ) {
        BlockPos placeMcPos = placePos.toBlockPos();
        List<Direction> candidateFaces;
        if (requestedFace != null) {
            candidateFaces = List.of(requestedFace);
        } else {
            candidateFaces = orderPlaceFaces(eyePos, placeMcPos);
        }

        FailureTracker failures = new FailureTracker();
        boolean sawLoadedSupport = false;
        boolean sawFilteredSupport = false;
        BlockPosDto lastSupport = explicitSupport;

        for (Direction face : candidateFaces) {
            BlockPos supportMcPos = (requestedFace != null && explicitSupport != null)
                ? explicitSupport.toBlockPos()
                : placeMcPos.relative(face.getOpposite());
            BlockPosDto supportDto = BlockPosDto.from(supportMcPos);
            lastSupport = supportDto;

            if (!port.isChunkLoaded(supportMcPos)) {
                failures.sawUnloaded = true;
                if (requestedFace != null) {
                    return HitCandidate.unreachable(placePos, supportDto, face, placePos, "Support block chunk is unloaded");
                }
                continue;
            }
            if (supportFilter != null && !supportFilter.test(supportDto)) {
                sawFilteredSupport = true;
                if (requestedFace != null) {
                    return HitCandidate.unreachable(placePos, supportDto, face, placePos, "Support block at " + supportDto.key() + " denied");
                }
                continue;
            }
            List<AABB> supportBoxes = port.getOutlineBoxes(supportMcPos);
            if (supportBoxes.isEmpty()) {
                if (requestedFace != null) {
                    return HitCandidate.unreachable(placePos, supportDto, face, placePos, "No support block at " + supportDto.key());
                }
                continue;
            }
            sawLoadedSupport = true;

            HitCandidate hit = probeFace(
                port,
                eyePos,
                ActionKind.PLACE,
                placePos,
                supportDto,
                supportMcPos,
                supportBoxes,
                face,
                maxReach,
                budget,
                failures,
                false, aim
            );
            if (hit != null) {
                return hit;
            }
            if (failures.budgetExhausted) {
                return HitCandidate.unreachable(placePos, supportDto, requestedFace, placePos, "raycast_budget_exhausted");
            }
        }

        if (!sawLoadedSupport) {
            if (failures.sawUnloaded) {
                return HitCandidate.unreachable(placePos, lastSupport, requestedFace, placePos, "Support block chunk is unloaded");
            }
            if (sawFilteredSupport) {
                return HitCandidate.unreachable(placePos, lastSupport, requestedFace, placePos, "All candidate support blocks denied");
            }
            return HitCandidate.unreachable(placePos, lastSupport, requestedFace, placePos, "No support block for placement at " + placePos.key());
        }
        return HitCandidate.unreachable(
            placePos,
            lastSupport,
            requestedFace,
            placePos,
            failures.describe(requestedFace, maxReach, lastSupport != null ? lastSupport.toBlockPos() : placeMcPos)
        );
    }

    @Nullable
    private static HitCandidate probeFace(
        RaycastPort port,
        Vec3 eyePos,
        ActionKind kind,
        BlockPosDto targetPos,
        @Nullable BlockPosDto supportPos,
        BlockPos hitBlockPos,
        List<AABB> localBoxes,
        Direction face,
        double maxReach,
        TickBudget budget,
        FailureTracker failures,
        boolean allowInsideAnyFace, @Nullable BlockAim aim
    ) {
        boolean eyeInside = false;
        if (allowInsideAnyFace && kind != ActionKind.PLACE) {
            for (AABB box : localBoxes) {
                if (box.move(hitBlockPos).contains(eyePos)) {
                    eyeInside = true;
                    break;
                }
            }
        }
        if (aim != null && aim.u() != null) {
            List<AABB> regions = new ArrayList<>();
            for (AABB box : localBoxes) {
                AABB region = aim.region(box, face);
                if (region != null) regions.add(region);
            }
            if (regions.isEmpty()) {
                failures.outsideAim = true;
                return null;
            }
            localBoxes = regions;
        }
        List<ProbeSpec> probes = buildProbesForBoxes(eyePos, hitBlockPos, localBoxes, face);
        if (aim != null && (aim.yaw() != null || aim.pitch() != null)) {
            for (int i = 0; i < probes.size(); i++) {
                ProbeSpec probe = probes.get(i);
                if (aim.reachableFrom(eyePos, probe.point())) continue;
                Vec3 projected = aim.anglePoint(eyePos, hitBlockPos, probe.localBox(), face, probe.point());
                if (projected != null) probes.set(i, new ProbeSpec(projected, probe.localBox()));
            }
        }
        for (ProbeSpec probe : probes) {
            if (aim != null && !aim.reachableFrom(eyePos, probe.point())) {
                failures.outsideAim = true;
                continue;
            }
            if (eyePos.distanceTo(probe.point()) > maxReach + EPS) {
                failures.sawOutOfReach = true;
                continue;
            }
            Vec3 rayEnd = nudgeIntoBox(eyePos, probe.point(), probe.localBox(), face);
            RayHit hit = port.probe(eyePos, rayEnd, budget);
            if (hit == null) {
                failures.budgetExhausted = true;
                return null;
            }
            if (hit.kind() == RayHitKind.UNLOADED) {
                failures.sawUnloaded = true;
                continue;
            }
            if (hit.kind() == RayHitKind.MISS) {
                failures.sawMiss = true;
                continue;
            }
            BlockPos actualPos = hit.blockPos();
            Direction actualFace = hit.face();
            Vec3 actualVec = hit.hitVec();
            if (actualPos == null || !hitBlockPos.equals(actualPos)) {
                failures.lastObstructor = actualPos;
                continue;
            }
            if (actualFace == null || (actualFace != face && !eyeInside)) {
                failures.sawWrongFace = true;
                continue;
            }
            if (actualVec == null || eyePos.distanceTo(actualVec) > maxReach + EPS) {
                failures.sawOutOfReach = true;
                continue;
            }
            if (aim != null && (!aim.acceptsPoint(actualPos, actualFace, actualVec) || !aim.reachableFrom(eyePos, actualVec))) {
                failures.outsideAim = true;
                continue;
            }
            BlockPosDto resolvedPlacePos = switch (kind) {
                case PLACE -> targetPos;
                case USE_BLOCK -> BlockPosDto.from(hitBlockPos.relative(actualFace));
                case BREAK, CONTAINER -> null;
            };
            return new HitCandidate(targetPos, supportPos, actualVec, actualFace, resolvedPlacePos, "", true);
        }
        return null;
    }

    private static List<ProbeSpec> buildProbesForBoxes(
        Vec3 eyePos,
        BlockPos blockPos,
        List<AABB> localBoxes,
        Direction face
    ) {
        if (localBoxes.size() == 1) {
            AABB box = localBoxes.get(0);
            List<Vec3> pts = buildFaceProbePoints(eyePos, blockPos, box, face);
            List<ProbeSpec> out = new ArrayList<>(pts.size());
            for (Vec3 p : pts) {
                out.add(new ProbeSpec(p, box));
            }
            return out;
        }

        List<AABB> ordered = new ArrayList<>(localBoxes);
        ordered.sort(Comparator.comparingDouble(box -> {
            Vec3 c = faceCenter(box.move(blockPos), face);
            double outward = faceOutwardDot(eyePos, c, face);
            double planeBonus = outward > -EPS ? -10.0 : 0.0;
            return planeBonus + c.distanceToSqr(eyePos) - outward * 0.5;
        }));

        List<ProbeSpec> probes = new ArrayList<>(MAX_PROBES_PER_FACE);
        // 1. Centers first across constituent boxes (e.g., stair top and lower treads)
        for (AABB box : ordered) {
            if (probes.size() >= MAX_PROBES_PER_FACE) {
                return probes;
            }
            Vec3 center = faceCenter(box.move(blockPos), face);
            addIfUnique(probes, center, box);
        }
        // 2. Sight-biased point on best box, then up to remaining cap of inset corners
        for (AABB box : ordered) {
            if (probes.size() >= MAX_PROBES_PER_FACE) {
                return probes;
            }
            List<Vec3> pts = buildFaceProbePoints(eyePos, blockPos, box, face);
            for (int i = 1; i < pts.size() && probes.size() < MAX_PROBES_PER_FACE; i++) {
                addIfUnique(probes, pts.get(i), box);
            }
        }
        return probes;
    }

    /**
     * Probe order for a single box face: face center first, then sight-biased point,
     * then up to 4 inset corners sorted closest-to-eye first.
     */
    public static List<Vec3> buildFaceProbePoints(Vec3 eyePos, BlockPos blockPos, AABB localBox, Direction face) {
        AABB box = localBox.move(blockPos);
        List<Vec3> out = new ArrayList<>(MAX_PROBES_PER_FACE);
        Vec3 center = faceCenter(box, face);
        out.add(center);

        Vec3 sight = sightBiasedPoint(eyePos, box, face);
        if (sight.distanceToSqr(center) > DUP_DIST_SQR) {
            out.add(sight);
        }

        List<Vec3> corners = insetCorners(box, face);
        corners.sort(Comparator.comparingDouble(p -> p.distanceToSqr(eyePos)));
        int addedInsets = 0;
        for (Vec3 corner : corners) {
            if (addedInsets >= MAX_INSET_POINTS_PER_FACE) {
                break;
            }
            if (!containsNear(out, corner)) {
                out.add(corner);
                addedInsets++;
            }
        }
        return out;
    }

    public static List<Direction> orderFacesBySight(
        Vec3 eyePos,
        BlockPos blockPos,
        List<AABB> localBoxes,
        @Nullable Direction requestedFace
    ) {
        if (requestedFace != null) {
            return List.of(requestedFace);
        }
        boolean eyeInside = false;
        for (AABB localBox : localBoxes) {
            if (localBox.move(blockPos).contains(eyePos)) {
                eyeInside = true;
                break;
            }
        }
        double[] maxDots = new double[6];
        Arrays.fill(maxDots, Double.NEGATIVE_INFINITY);
        for (Direction dir : Direction.values()) {
            double maxDot = Double.NEGATIVE_INFINITY;
            for (AABB localBox : localBoxes) {
                double dot = faceOutwardDot(eyePos, faceCenter(localBox.move(blockPos), dir), dir);
                if (dot > maxDot) {
                    maxDot = dot;
                }
            }
            maxDots[dir.ordinal()] = maxDot;
        }
        List<Direction> faces = new ArrayList<>(6);
        for (Direction dir : Direction.values()) {
            if (eyeInside || maxDots[dir.ordinal()] > -EPS) {
                faces.add(dir);
            }
        }
        faces.sort((a, b) -> {
            int cmp = Double.compare(maxDots[b.ordinal()], maxDots[a.ordinal()]);
            return cmp != 0 ? cmp : Integer.compare(a.ordinal(), b.ordinal());
        });
        return faces;
    }

    private static List<Direction> orderPlaceFaces(Vec3 eyePos, BlockPos placePos) {
        List<Direction> faces = new ArrayList<>(6);
        for (Direction dir : Direction.values()) {
            faces.add(dir);
        }
        faces.sort((a, b) -> {
            if (a == Direction.UP) return -1;
            if (b == Direction.UP) return 1;
            if (a == Direction.DOWN) return 1;
            if (b == Direction.DOWN) return -1;
            double da = Vec3.atCenterOf(placePos.relative(a.getOpposite())).distanceToSqr(eyePos);
            double db = Vec3.atCenterOf(placePos.relative(b.getOpposite())).distanceToSqr(eyePos);
            int cmp = Double.compare(da, db);
            return cmp != 0 ? cmp : Integer.compare(a.ordinal(), b.ordinal());
        });
        return faces;
    }

    public static boolean isSegmentChunksLoaded(ServerLevel level, Vec3 from, Vec3 to) {
        return findFirstUnloadedChunkPos(level, from, to) == null;
    }

    @Nullable
    private static BlockPos findFirstUnloadedChunkPos(ServerLevel level, Vec3 from, Vec3 to) {
        int x = (int) Math.floor(from.x);
        int z = (int) Math.floor(from.z);
        int endX = (int) Math.floor(to.x);
        int endZ = (int) Math.floor(to.z);

        int cx = x >> 4;
        int cz = z >> 4;
        int endCx = endX >> 4;
        int endCz = endZ >> 4;
        if (!level.getChunkSource().hasChunk(cx, cz)) {
            return new BlockPos(x, (int) Math.floor(from.y), z);
        }
        if (cx == endCx && cz == endCz) {
            return null;
        }

        double dx = to.x - from.x;
        double dz = to.z - from.z;
        int stepCx = dx > 0 ? 1 : (dx < 0 ? -1 : 0);
        int stepCz = dz > 0 ? 1 : (dz < 0 ? -1 : 0);
        double tMaxX = stepCx == 0 ? Double.POSITIVE_INFINITY
            : (((stepCx > 0 ? (cx + 1) * 16.0 : cx * 16.0) - from.x) / dx);
        double tMaxZ = stepCz == 0 ? Double.POSITIVE_INFINITY
            : (((stepCz > 0 ? (cz + 1) * 16.0 : cz * 16.0) - from.z) / dz);
        double tDeltaX = stepCx == 0 ? Double.POSITIVE_INFINITY : Math.abs(16.0 / dx);
        double tDeltaZ = stepCz == 0 ? Double.POSITIVE_INFINITY : Math.abs(16.0 / dz);

        for (int i = 0; i < MAX_CHUNK_TRAVERSAL_STEPS; i++) {
            if (cx == endCx && cz == endCz) {
                return null;
            }
            if (tMaxX < tMaxZ) {
                if (tMaxX > 1.0 + EPS) {
                    break;
                }
                cx += stepCx;
                tMaxX += tDeltaX;
            } else {
                if (tMaxZ > 1.0 + EPS) {
                    break;
                }
                cz += stepCz;
                tMaxZ += tDeltaZ;
            }
            if (!level.getChunkSource().hasChunk(cx, cz)) {
                return new BlockPos((cx << 4) + 8, (int) Math.floor(from.y), (cz << 4) + 8);
            }
        }
        if (!level.getChunkSource().hasChunk(endCx, endCz)) {
            return new BlockPos(endX, (int) Math.floor(to.y), endZ);
        }
        return null;
    }

    /**
     * Exact slab ray-AABB intersection in block-local coordinates. Matches vanilla VoxelShape.clip /
     * AABB.clip behavior when the ray origin lies inside the box.
     */
    @Nullable
    public static RayHit clipLocalAabb(BlockPos blockPos, AABB localBox, Vec3 from, Vec3 to) {
        AABB box = localBox.move(blockPos);
        if (box.contains(from)) {
            Vec3 d = to.subtract(from);
            Direction face = d.lengthSqr() < 1e-12
                ? Direction.UP
                : Direction.getNearest(d.x, d.y, d.z).getOpposite();
            return RayHit.block(blockPos, face, from);
        }
        double dx = to.x - from.x;
        double dy = to.y - from.y;
        double dz = to.z - from.z;

        double tMin = 0.0;
        double tMax = 1.0;
        Direction enterFace = null;

        // X slab
        if (Math.abs(dx) < 1e-12) {
            if (from.x < box.minX - EPS || from.x > box.maxX + EPS) {
                return null;
            }
        } else {
            double inv = 1.0 / dx;
            double t1 = (box.minX - from.x) * inv;
            double t2 = (box.maxX - from.x) * inv;
            Direction f1 = Direction.WEST;
            if (t1 > t2) {
                double tmp = t1; t1 = t2; t2 = tmp;
                f1 = Direction.EAST;
            }
            if (t1 > tMin || enterFace == null && t1 >= 0.0 && Math.abs(from.x - (f1 == Direction.WEST ? box.minX : box.maxX)) <= EPS) {
                if (t1 >= tMin) {
                    tMin = t1;
                    enterFace = f1;
                }
            }
            tMax = Math.min(tMax, t2);
            if (tMin > tMax + EPS) {
                return null;
            }
        }

        // Y slab
        if (Math.abs(dy) < 1e-12) {
            if (from.y < box.minY - EPS || from.y > box.maxY + EPS) {
                return null;
            }
        } else {
            double inv = 1.0 / dy;
            double t1 = (box.minY - from.y) * inv;
            double t2 = (box.maxY - from.y) * inv;
            Direction f1 = Direction.DOWN;
            if (t1 > t2) {
                double tmp = t1; t1 = t2; t2 = tmp;
                f1 = Direction.UP;
            }
            if (t1 > tMin || enterFace == null && t1 >= 0.0 && Math.abs(from.y - (f1 == Direction.DOWN ? box.minY : box.maxY)) <= EPS) {
                if (t1 >= tMin) {
                    tMin = t1;
                    enterFace = f1;
                }
            }
            tMax = Math.min(tMax, t2);
            if (tMin > tMax + EPS) {
                return null;
            }
        }

        // Z slab
        if (Math.abs(dz) < 1e-12) {
            if (from.z < box.minZ - EPS || from.z > box.maxZ + EPS) {
                return null;
            }
        } else {
            double inv = 1.0 / dz;
            double t1 = (box.minZ - from.z) * inv;
            double t2 = (box.maxZ - from.z) * inv;
            Direction f1 = Direction.NORTH;
            if (t1 > t2) {
                double tmp = t1; t1 = t2; t2 = tmp;
                f1 = Direction.SOUTH;
            }
            if (t1 > tMin || enterFace == null && t1 >= 0.0 && Math.abs(from.z - (f1 == Direction.NORTH ? box.minZ : box.maxZ)) <= EPS) {
                if (t1 >= tMin) {
                    tMin = t1;
                    enterFace = f1;
                }
            }
            tMax = Math.min(tMax, t2);
            if (tMin > tMax + EPS) {
                return null;
            }
        }

        if (enterFace == null || tMin < 0.0 || tMin > 1.0 + EPS) {
            return null;
        }
        double clampedT = Math.max(0.0, Math.min(1.0, tMin));
        Vec3 hitVec = new Vec3(from.x + dx * clampedT, from.y + dy * clampedT, from.z + dz * clampedT);
        return RayHit.block(blockPos, enterFace, hitVec);
    }

    private static Vec3 nudgeIntoBox(Vec3 eyePos, Vec3 probePoint, AABB localBox, Direction face) {
        double thickness = switch (face.getAxis()) {
            case X -> localBox.getXsize();
            case Y -> localBox.getYsize();
            case Z -> localBox.getZsize();
        };
        double nudge = thickness > 0.0 ? Math.min(MAX_NUDGE, thickness * 0.25) : 0.001;
        Vec3 ray = probePoint.subtract(eyePos);
        if (ray.lengthSqr() >= 1e-12) {
            return probePoint.add(ray.normalize().scale(nudge));
        }
        return probePoint.add(
            -face.getStepX() * nudge,
            -face.getStepY() * nudge,
            -face.getStepZ() * nudge
        );
    }

    @Nullable
    public static AABB selectSupportBoxForStanding(List<AABB> localBoxes, BlockPos supportPos, double playerY) {
        if (localBoxes == null || localBoxes.isEmpty() || supportPos == null) {
            return null;
        }
        AABB best = null;
        double bestDy = Double.POSITIVE_INFINITY;
        double bestArea = -1.0;
        for (AABB box : localBoxes) {
            double top = supportPos.getY() + box.maxY;
            double dy = Math.abs(top - playerY);
            if (dy > 0.65) {
                continue;
            }
            double area = (box.maxX - box.minX) * (box.maxZ - box.minZ);
            if (best == null || dy < bestDy - 1e-6 || (Math.abs(dy - bestDy) <= 1e-6 && area > bestArea)) {
                best = box;
                bestDy = dy;
                bestArea = area;
            }
        }
        return best;
    }

    public static Vec3 supportFaceCenter(AABB localBox, BlockPos supportPos, Direction face) {
        return faceCenter(localBox.move(supportPos), face);
    }

    public static Vec3 outerEdgeLeanPoint(
        AABB localBox,
        BlockPos supportPos,
        double playerY,
        double halfWidth,
        Direction face
    ) {
        AABB box = localBox.move(supportPos);
        double overhang = Math.min(0.20, Math.max(0.05, halfWidth - 0.05));
        double mx = (box.minX + box.maxX) * 0.5;
        double mz = (box.minZ + box.maxZ) * 0.5;
        return switch (face) {
            case EAST -> new Vec3(box.maxX + overhang, playerY, mz);
            case WEST -> new Vec3(box.minX - overhang, playerY, mz);
            case SOUTH -> new Vec3(mx, playerY, box.maxZ + overhang);
            case NORTH -> new Vec3(mx, playerY, box.minZ - overhang);
            default -> new Vec3(mx, playerY, mz);
        };
    }

    private static Vec3 faceCenter(AABB box, Direction face) {
        double mx = (box.minX + box.maxX) * 0.5;
        double my = (box.minY + box.maxY) * 0.5;
        double mz = (box.minZ + box.maxZ) * 0.5;
        return switch (face) {
            case WEST -> new Vec3(box.minX, my, mz);
            case EAST -> new Vec3(box.maxX, my, mz);
            case DOWN -> new Vec3(mx, box.minY, mz);
            case UP -> new Vec3(mx, box.maxY, mz);
            case NORTH -> new Vec3(mx, my, box.minZ);
            case SOUTH -> new Vec3(mx, my, box.maxZ);
        };
    }

    private static Vec3 sightBiasedPoint(Vec3 eyePos, AABB box, Direction face) {
        double mu = marginFor(box, face, true);
        double mv = marginFor(box, face, false);
        return switch (face) {
            case WEST -> new Vec3(box.minX, clamp(eyePos.y, box.minY + mu, box.maxY - mu), clamp(eyePos.z, box.minZ + mv, box.maxZ - mv));
            case EAST -> new Vec3(box.maxX, clamp(eyePos.y, box.minY + mu, box.maxY - mu), clamp(eyePos.z, box.minZ + mv, box.maxZ - mv));
            case DOWN -> new Vec3(clamp(eyePos.x, box.minX + mu, box.maxX - mu), box.minY, clamp(eyePos.z, box.minZ + mv, box.maxZ - mv));
            case UP -> new Vec3(clamp(eyePos.x, box.minX + mu, box.maxX - mu), box.maxY, clamp(eyePos.z, box.minZ + mv, box.maxZ - mv));
            case NORTH -> new Vec3(clamp(eyePos.x, box.minX + mu, box.maxX - mu), clamp(eyePos.y, box.minY + mv, box.maxY - mv), box.minZ);
            case SOUTH -> new Vec3(clamp(eyePos.x, box.minX + mu, box.maxX - mu), clamp(eyePos.y, box.minY + mv, box.maxY - mv), box.maxZ);
        };
    }

    private static List<Vec3> insetCorners(AABB box, Direction face) {
        double mu = marginFor(box, face, true);
        double mv = marginFor(box, face, false);
        List<Vec3> pts = new ArrayList<>(4);
        switch (face) {
            case WEST -> {
                pts.add(new Vec3(box.minX, box.minY + mu, box.minZ + mv));
                pts.add(new Vec3(box.minX, box.minY + mu, box.maxZ - mv));
                pts.add(new Vec3(box.minX, box.maxY - mu, box.minZ + mv));
                pts.add(new Vec3(box.minX, box.maxY - mu, box.maxZ - mv));
            }
            case EAST -> {
                pts.add(new Vec3(box.maxX, box.minY + mu, box.minZ + mv));
                pts.add(new Vec3(box.maxX, box.minY + mu, box.maxZ - mv));
                pts.add(new Vec3(box.maxX, box.maxY - mu, box.minZ + mv));
                pts.add(new Vec3(box.maxX, box.maxY - mu, box.maxZ - mv));
            }
            case DOWN -> {
                pts.add(new Vec3(box.minX + mu, box.minY, box.minZ + mv));
                pts.add(new Vec3(box.minX + mu, box.minY, box.maxZ - mv));
                pts.add(new Vec3(box.maxX - mu, box.minY, box.minZ + mv));
                pts.add(new Vec3(box.maxX - mu, box.minY, box.maxZ - mv));
            }
            case UP -> {
                pts.add(new Vec3(box.minX + mu, box.maxY, box.minZ + mv));
                pts.add(new Vec3(box.minX + mu, box.maxY, box.maxZ - mv));
                pts.add(new Vec3(box.maxX - mu, box.maxY, box.minZ + mv));
                pts.add(new Vec3(box.maxX - mu, box.maxY, box.maxZ - mv));
            }
            case NORTH -> {
                pts.add(new Vec3(box.minX + mu, box.minY + mv, box.minZ));
                pts.add(new Vec3(box.minX + mu, box.maxY - mv, box.minZ));
                pts.add(new Vec3(box.maxX - mu, box.minY + mv, box.minZ));
                pts.add(new Vec3(box.maxX - mu, box.maxY - mv, box.minZ));
            }
            case SOUTH -> {
                pts.add(new Vec3(box.minX + mu, box.minY + mv, box.maxZ));
                pts.add(new Vec3(box.minX + mu, box.maxY - mv, box.maxZ));
                pts.add(new Vec3(box.maxX - mu, box.minY + mv, box.maxZ));
                pts.add(new Vec3(box.maxX - mu, box.maxY - mv, box.maxZ));
            }
        }
        return pts;
    }

    private static double marginFor(AABB box, Direction face, boolean firstTangent) {
        double span = switch (face.getAxis()) {
            case X -> firstTangent ? box.getYsize() : box.getZsize();
            case Y -> firstTangent ? box.getXsize() : box.getZsize();
            case Z -> firstTangent ? box.getXsize() : box.getYsize();
        };
        return Math.min(FACE_INSET, span * 0.25);
    }

    private static double faceOutwardDot(Vec3 eyePos, Vec3 faceCenter, Direction face) {
        return (eyePos.x - faceCenter.x) * face.getStepX()
            + (eyePos.y - faceCenter.y) * face.getStepY()
            + (eyePos.z - faceCenter.z) * face.getStepZ();
    }

    private static double clamp(double val, double min, double max) {
        return min > max ? (min + max) * 0.5 : Math.max(min, Math.min(max, val));
    }

    private static boolean containsNear(List<Vec3> list, Vec3 point) {
        for (Vec3 existing : list) {
            if (existing.distanceToSqr(point) <= DUP_DIST_SQR) {
                return true;
            }
        }
        return false;
    }

    private static void addIfUnique(List<ProbeSpec> probes, Vec3 point, AABB box) {
        for (ProbeSpec existing : probes) {
            if (existing.point().distanceToSqr(point) <= DUP_DIST_SQR) {
                return;
            }
        }
        probes.add(new ProbeSpec(point, box));
    }

    private static final class FailureTracker {
        boolean budgetExhausted;
        boolean sawOutOfReach;
        boolean sawUnloaded;
        boolean sawMiss;
        boolean sawWrongFace;
        boolean outsideAim;
        @Nullable BlockPos lastObstructor;

        String describe(@Nullable Direction requestedFace, double maxReach, BlockPos targetPos) {
            if (budgetExhausted) {
                return "raycast_budget_exhausted";
            }
            if (lastObstructor != null) {
                if (requestedFace != null) {
                    return "Requested face " + requestedFace.getName() + " occluded by " + lastObstructor.toShortString();
                }
                return "Line of sight obstructed by " + lastObstructor.toShortString();
            }
            if (sawUnloaded) {
                return "Ray crosses unloaded chunk";
            }
            if (outsideAim) return "No visible hit within requested aim region or view angles";
            if (sawOutOfReach && !sawMiss && !sawWrongFace) {
                return "Target block out of reach (> " + String.format(Locale.ROOT, "%.1f", maxReach) + ")";
            }
            if (sawWrongFace) {
                return "Ray did not hit requested face " + (requestedFace != null ? requestedFace.getName() : targetPos.toShortString());
            }
            return "Target ray missed";
        }
    }
}
