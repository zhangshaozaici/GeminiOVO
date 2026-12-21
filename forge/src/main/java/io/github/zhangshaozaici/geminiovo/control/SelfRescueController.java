package io.github.zhangshaozaici.geminiovo.control;

import io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer;
import io.github.zhangshaozaici.geminiovo.evidence.PacketEvidenceBus;
import io.github.zhangshaozaici.geminiovo.interaction.CraftingAndSmelting;
import io.github.zhangshaozaici.geminiovo.interaction.EntityAndSurvivalInteractions;
import io.github.zhangshaozaici.geminiovo.interaction.WorldInteractions;
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto;
import io.github.zhangshaozaici.geminiovo.navigation.TerrainSnapshot;
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy;
import net.minecraft.core.BlockPos;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.tags.FluidTags;
import net.minecraft.world.InteractionHand;
import net.minecraft.world.entity.Entity;
import net.minecraft.world.entity.LivingEntity;
import net.minecraft.world.entity.monster.Enemy;
import net.minecraft.world.food.FoodProperties;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.level.block.state.BlockState;

import javax.annotation.Nullable;
import java.util.List;
import java.util.Map;

/**
 * A2 defensive-only self-rescue tick controller (ready for Phase 3 ServerRuntime.onTickEnd wiring).
 *
 * Hard invariants:
 * - Immediately yields to owner stop lock (cancelling rescue movement and rescue eating).
 * - Defensive ONLY: eats inventory food when hungry/low HP, swims up when drowning,
 *   retreats from fire/lava/nearby hostile damage.
 * - NEVER breaks blocks to escape and NEVER auto-attacks any entity.
 * - Uses only genuine CompanionPlayer / WorldInteractions / EntityAndSurvivalInteractions APIs.
 */
public final class SelfRescueController {

    public enum RescueKind {
        NONE,
        YIELDED_STOPPED,
        SWIM_UP,
        RETREAT_HAZARD,
        RETREAT_HOSTILE,
        EAT_FOOD
    }

    public record RescuePolicy(
        float lowHealthEatThreshold,
        int lowFoodEatThreshold,
        int lowAirSwimThreshold,
        double hostileDetectRadius,
        int recentDamageWindowTicks,
        int eatCooldownTicks,
        int retreatBurstTicks
    ) {
        public static RescuePolicy defaults() {
            return new RescuePolicy(14.0F, 12, 150, 6.0, 60, 40, 30);
        }
    }

    public record HazardSnapshot(
        boolean stopped,
        boolean alive,
        float health,
        float maxHealth,
        int foodLevel,
        boolean canEat,
        boolean hasEdibleInInventory,
        boolean inWater,
        int airSupply,
        int maxAirSupply,
        boolean inLava,
        boolean onFire,
        boolean inFireBlock,
        boolean hasRecentHostileDamage,
        boolean hasNearbyHostile,
        boolean isCurrentlyEating
    ) {}

    public record RescueDecision(
        RescueKind kind,
        boolean shouldSuppressAutoAttack,
        String reason
    ) {}

    public record RetreatCandidate(
        BlockPosDto pos,
        boolean loaded,
        boolean safeStandable,
        boolean modifiesProtectedBlock,
        double distanceFromThreatSq
    ) {}

    public record RescueResult(
        RescueKind kind,
        boolean active,
        String detail,
        @Nullable BlockPosDto retreatTarget
    ) {}

    public static final float CRITICAL_COMBAT_RETREAT_HEALTH = 6.0F;

    private final RescuePolicy policy;
    private RescueKind activeKind = RescueKind.NONE;
    private boolean rescueControlsMovement = false;
    private boolean rescueStartedEating = false;
    private long lastHurtTick = Long.MIN_VALUE / 2;
    @Nullable private BlockPosDto lastThreatPos = null;
    private long lastEatAttemptTick = Long.MIN_VALUE / 2;
    private long retreatUntilTick = -1L;

    public SelfRescueController() {
        this(RescuePolicy.defaults());
    }

    public SelfRescueController(RescuePolicy policy) {
        this.policy = policy == null ? RescuePolicy.defaults() : policy;
    }

    public RescuePolicy getPolicy() {
        return policy;
    }

    public RescueKind getActiveKind() {
        return activeKind;
    }

    public boolean isRescuing() {
        return activeKind != RescueKind.NONE && activeKind != RescueKind.YIELDED_STOPPED;
    }

    /**
     * Records a damage event from ServerRuntime.onCompanionHurt so hostile/hazard retreats trigger promptly.
     */
    public void recordCompanionHurt(long currentTick, @Nullable BlockPosDto threatPos, boolean hostileSource) {
        if (hostileSource) {
            this.lastHurtTick = currentTick;
            this.lastThreatPos = threatPos;
            this.retreatUntilTick = Math.max(this.retreatUntilTick, currentTick + policy.retreatBurstTicks());
        }
    }

    /**
     * Pure priority evaluator (zero live MC dependencies; safe for plain JUnit).
     * Always sets shouldSuppressAutoAttack = true (A2 defensive-only invariant).
     */
    public static RescueDecision evaluate(HazardSnapshot snap, RescuePolicy policy) {
        return evaluate(snap, policy, false);
    }

    public static RescueDecision evaluate(HazardSnapshot snap, RescuePolicy policy, boolean suppressDefensiveEat) {
        return evaluate(snap, policy, suppressDefensiveEat, false);
    }

    public static RescueDecision evaluate(
        HazardSnapshot snap,
        RescuePolicy policy,
        boolean suppressDefensiveEat,
        boolean inCombat
    ) {
        if (snap.stopped()) {
            return new RescueDecision(RescueKind.YIELDED_STOPPED, true, "Yielded immediately to owner stop lock");
        }
        if (!snap.alive()) {
            return new RescueDecision(RescueKind.NONE, true, "Companion not alive");
        }
        if (snap.inLava() || snap.inFireBlock()) {
            return new RescueDecision(RescueKind.RETREAT_HAZARD, true, "Retreating from lava/fire block");
        }
        if (snap.inWater() && snap.airSupply() <= policy.lowAirSwimThreshold()) {
            return new RescueDecision(RescueKind.SWIM_UP, true, "Swimming up to recover air supply");
        }
        if (snap.onFire() && !snap.inWater()) {
            return new RescueDecision(RescueKind.RETREAT_HAZARD, true, "Retreating while on fire");
        }
        if (snap.hasRecentHostileDamage() && (!inCombat || snap.health() <= CRITICAL_COMBAT_RETREAT_HEALTH)) {
            return new RescueDecision(RescueKind.RETREAT_HOSTILE, true, "Retreating from recent hostile damage");
        }
        if (!suppressDefensiveEat && snap.isCurrentlyEating()) {
            return new RescueDecision(RescueKind.EAT_FOOD, true, "Continuing defensive food consumption");
        }
        boolean hungryOrLowHp = snap.foodLevel() <= policy.lowFoodEatThreshold()
            || (snap.health() <= policy.lowHealthEatThreshold() && snap.foodLevel() < 20);
        if (!suppressDefensiveEat && snap.hasEdibleInInventory() && snap.canEat() && hungryOrLowHp) {
            return new RescueDecision(RescueKind.EAT_FOOD, true, "Eating inventory food defensively");
        }
        float hostileRetreatThreshold = inCombat ? CRITICAL_COMBAT_RETREAT_HEALTH : policy.lowHealthEatThreshold();
        if (snap.hasNearbyHostile() && snap.health() <= hostileRetreatThreshold) {
            return new RescueDecision(RescueKind.RETREAT_HOSTILE, true, "Retreating from nearby hostile at low health");
        }
        return new RescueDecision(RescueKind.NONE, true, "");
    }

    /**
     * Non-freezing result when no safe non-breaking retreat cell exists; never preempts ActionControl.
     */
    public static RescueResult noRetreatResult(RescueKind kind, String reason) {
        return new RescueResult(kind, false, reason + " (no safe non-breaking retreat cell nearby)", null);
    }

    /**
     * Picks the safest loaded standable retreat cell farthest from threat.
     * Never breaks blocks or picks unloaded/unsafe cells.
     */
    @Nullable
    public static BlockPosDto chooseBestRetreatCandidate(List<RetreatCandidate> candidates) {
        if (candidates == null || candidates.isEmpty()) {
            return null;
        }
        RetreatCandidate best = null;
        for (RetreatCandidate cand : candidates) {
            if (cand == null || !cand.loaded() || !cand.safeStandable() || cand.modifiesProtectedBlock()) {
                continue;
            }
            if (best == null || cand.distanceFromThreatSq() > best.distanceFromThreatSq()) {
                best = cand;
            }
        }
        return best == null ? null : best.pos();
    }

    public void cancelActiveRescue(@Nullable CompanionPlayer companion) {
        boolean hadMovement = this.rescueControlsMovement;
        boolean hadEating = this.rescueStartedEating;
        this.rescueControlsMovement = false;
        this.rescueStartedEating = false;
        this.activeKind = RescueKind.NONE;
        if (companion != null) {
            if (hadEating && companion.isUsingItem()) {
                companion.stopUsingItem();
            }
            if (hadMovement) {
                companion.releaseAutonomousMovement();
            }
        }
    }

    public RescueResult tick(
        ServerLevel level,
        CompanionPlayer companion,
        AccessPolicy accessPolicy,
        boolean isOwnerStopped,
        long currentTick
    ) {
        return tick(level, companion, accessPolicy, isOwnerStopped, false, currentTick);
    }

    public RescueResult tick(
        ServerLevel level,
        CompanionPlayer companion,
        AccessPolicy accessPolicy,
        boolean isOwnerStopped,
        boolean inFlightMenuClick,
        long currentTick
    ) {
        return tick(level, companion, accessPolicy, isOwnerStopped, inFlightMenuClick, false, currentTick);
    }

    public RescueResult tick(
        ServerLevel level,
        CompanionPlayer companion,
        AccessPolicy accessPolicy,
        boolean isOwnerStopped,
        boolean inFlightMenuClick,
        boolean suppressDefensiveEat,
        long currentTick
    ) {
        return tick(level, companion, accessPolicy, isOwnerStopped, inFlightMenuClick, suppressDefensiveEat, false, currentTick);
    }

    public RescueResult tick(
        ServerLevel level,
        CompanionPlayer companion,
        AccessPolicy accessPolicy,
        boolean isOwnerStopped,
        boolean inFlightMenuClick,
        boolean suppressDefensiveEat,
        boolean inCombat,
        long currentTick
    ) {
        if (isOwnerStopped) {
            cancelActiveRescue(companion);
            this.activeKind = RescueKind.YIELDED_STOPPED;
            return new RescueResult(RescueKind.YIELDED_STOPPED, false, "Yielded immediately to owner stop lock", null);
        }
        if (companion == null || !companion.isAlive() || companion.isRemoved()) {
            cancelActiveRescue(companion);
            return new RescueResult(RescueKind.NONE, false, "Companion not alive", null);
        }
        if (inFlightMenuClick) {
            return new RescueResult(RescueKind.NONE, false, "Deferred self-rescue: in-flight menu click", null);
        }
        if (suppressDefensiveEat && this.activeKind == RescueKind.EAT_FOOD) {
            cancelActiveRescue(companion);
        }

        BlockPos feet = companion.blockPosition();
        BlockState feetState = level.hasChunkAt(feet) ? level.getBlockState(feet) : null;
        boolean inLava = companion.isInLava() || (feetState != null && feetState.getFluidState().is(FluidTags.LAVA));
        boolean inFireBlock = feetState != null && TerrainSnapshot.isHazardBlock(feetState)
            && !feetState.getFluidState().is(FluidTags.LAVA);
        boolean inWater = companion.isInWater() || companion.isEyeInFluid(FluidTags.WATER);

        LivingEntity lastAttacker = companion.getLastHurtByMob();
        boolean vanillaRecentHurt = companion.hurtTime > 0
            || (lastAttacker != null && lastAttacker.isAlive() && companion.tickCount - companion.getLastHurtByMobTimestamp() <= policy.recentDamageWindowTicks());
        boolean recentHostileDamage = vanillaRecentHurt
            || (currentTick - lastHurtTick <= policy.recentDamageWindowTicks())
            || (currentTick < retreatUntilTick);

        Entity nearbyHostile = findNearestHostile(level, companion, policy.hostileDetectRadius());
        BlockPosDto threatPos = lastThreatPos != null
            ? lastThreatPos
            : (lastAttacker != null && lastAttacker.isAlive()
                ? BlockPosDto.from(lastAttacker.blockPosition())
                : (nearbyHostile != null ? BlockPosDto.from(nearbyHostile.blockPosition()) : BlockPosDto.from(feet)));

        boolean hasEdible = hasUsableEdible(companion);
        HazardSnapshot snap = new HazardSnapshot(
            false,
            companion.isAlive(),
            companion.getHealth(),
            companion.getMaxHealth(),
            companion.getFoodData().getFoodLevel(),
            companion.canEat(false),
            hasEdible,
            inWater,
            companion.getAirSupply(),
            companion.getMaxAirSupply(),
            inLava,
            companion.isOnFire(),
            inFireBlock,
            recentHostileDamage,
            nearbyHostile != null,
            rescueStartedEating && companion.isUsingItem()
        );

        RescueDecision decision = evaluate(snap, policy, suppressDefensiveEat, inCombat);
        if (decision.kind() == RescueKind.NONE) {
            cancelActiveRescue(companion);
            return new RescueResult(
                RescueKind.NONE, false,
                suppressDefensiveEat ? "Deferred defensive eat: explicit eat plan active" : "",
                null
            );
        }

        return switch (decision.kind()) {
            case SWIM_UP -> executeSwimUp(level, companion, decision.reason());
            case RETREAT_HAZARD, RETREAT_HOSTILE -> executeRetreat(level, companion, accessPolicy, threatPos, decision.kind(), decision.reason());
            case EAT_FOOD -> executeDefensiveEat(level, companion, isOwnerStopped, currentTick, decision.reason());
            case YIELDED_STOPPED -> {
                cancelActiveRescue(companion);
                yield new RescueResult(RescueKind.YIELDED_STOPPED, false, decision.reason(), null);
            }
            case NONE -> {
                cancelActiveRescue(companion);
                yield new RescueResult(RescueKind.NONE, false, "", null);
            }
        };
    }

    private RescueResult executeSwimUp(ServerLevel level, CompanionPlayer companion, String reason) {
        if (rescueStartedEating && companion.isUsingItem()) {
            companion.stopUsingItem();
            rescueStartedEating = false;
        }
        BlockPos origin = companion.blockPosition();
        BlockPos overhead = origin.above(2);
        boolean overheadBlocked = level.hasChunkAt(overhead)
            && !level.getBlockState(overhead).getCollisionShape(level, overhead).isEmpty();
        double vx = 0.0;
        double vz = 0.0;
        boolean swimUp = true;
        if (overheadBlocked) {
            int[][] dirs = {{1, 0}, {-1, 0}, {0, 1}, {0, -1}, {1, 1}, {-1, 1}, {1, -1}, {-1, -1}};
            for (int radius = 1; radius <= 3 && vx == 0.0 && vz == 0.0; radius++) {
                for (int[] d : dirs) {
                    BlockPos cand = origin.offset(d[0] * radius, 0, d[1] * radius);
                    if (!level.hasChunkAt(cand)) continue;
                    BlockState feet = level.getBlockState(cand);
                    BlockState head = level.getBlockState(cand.above());
                    BlockState above = level.getBlockState(cand.above(2));
                    if (TerrainSnapshot.isHazardBlock(feet) || TerrainSnapshot.isHazardBlock(head) || TerrainSnapshot.isHazardBlock(above)) {
                        continue;
                    }
                    if (feet.getCollisionShape(level, cand).isEmpty()
                        && head.getCollisionShape(level, cand.above()).isEmpty()
                        && above.getCollisionShape(level, cand.above(2)).isEmpty()) {
                        double dx = (cand.getX() + 0.5) - companion.getX();
                        double dz = (cand.getZ() + 0.5) - companion.getZ();
                        double dist = Math.max(0.05, Math.hypot(dx, dz));
                        vx = (dx / dist) * 0.14;
                        vz = (dz / dist) * 0.14;
                        swimUp = false;
                        break;
                    }
                }
            }
        }
        this.activeKind = RescueKind.SWIM_UP;
        this.rescueControlsMovement = true;
        companion.setMovementMotion(vx, vz, swimUp, false, false, false, false, swimUp);
        return new RescueResult(RescueKind.SWIM_UP, true, reason, null);
    }

    private RescueResult executeRetreat(
        ServerLevel level,
        CompanionPlayer companion,
        AccessPolicy accessPolicy,
        BlockPosDto threatPos,
        RescueKind kind,
        String reason
    ) {
        if (rescueStartedEating && companion.isUsingItem()) {
            companion.stopUsingItem();
            rescueStartedEating = false;
        }
        BlockPosDto target = findSafeRetreatTarget(level, companion, accessPolicy, threatPos);
        if (target == null) {
            // Never break blocks to escape and never freeze ActionControl without a concrete maneuver.
            this.activeKind = RescueKind.NONE;
            this.rescueControlsMovement = false;
            return noRetreatResult(kind, reason);
        }
        double dx = (target.x() + 0.5) - companion.getX();
        double dz = (target.z() + 0.5) - companion.getZ();
        double dist = Math.hypot(dx, dz);
        boolean inWater = companion.isInWater();
        double speed = inWater ? 0.14 : 0.28;
        double vx = dist > 0.05 ? (dx / dist) * Math.min(speed, dist) : 0.0;
        double vz = dist > 0.05 ? (dz / dist) * Math.min(speed, dist) : 0.0;
        boolean stepUp = target.y() > companion.blockPosition().getY() && companion.isGrounded();
        float yaw = dist > 0.05 ? (float) (Math.atan2(dz, dx) * (180.0 / Math.PI)) - 90.0F : companion.getYRot();
        this.activeKind = kind;
        this.rescueControlsMovement = true;
        if (dist > 0.05) {
            companion.stepFacingToward(yaw, 0.0F, CompanionPlayer.FacingOwner.SELF_RESCUE);
        }
        companion.setMovementMotion(vx, vz, stepUp || inWater, !inWater, false, false, false, inWater);
        return new RescueResult(kind, true, reason, target);
    }

    private RescueResult executeDefensiveEat(
        ServerLevel level,
        CompanionPlayer companion,
        boolean isOwnerStopped,
        long currentTick,
        String reason
    ) {
        if (rescueControlsMovement) {
            companion.releaseAutonomousMovement();
            rescueControlsMovement = false;
        }
        if (rescueStartedEating) {
            if (companion.isUsingItem()) {
                this.activeKind = RescueKind.EAT_FOOD;
                return new RescueResult(RescueKind.EAT_FOOD, true, reason, null);
            }
            companion.inventoryMenu.broadcastChanges();
            rescueStartedEating = false;
            lastEatAttemptTick = currentTick;
            activeKind = RescueKind.NONE;
            return new RescueResult(RescueKind.NONE, false, "Finished defensive eating", null);
        }
        if (currentTick - lastEatAttemptTick < policy.eatCooldownTicks()) {
            return new RescueResult(RescueKind.NONE, false, "", null);
        }
        if (!companion.containerMenu.getCarried().isEmpty()) {
            return new RescueResult(RescueKind.NONE, false, "Deferred defensive eat: cursor non-empty", null);
        }
        String unreservedFoodId = findFirstUnreservedEdibleItemId(companion);
        if (unreservedFoodId == null) {
            return new RescueResult(RescueKind.NONE, false, "No unreserved edible food available", null);
        }
        EntityAndSurvivalInteractions.FoodSelectResult food = EntityAndSurvivalInteractions.prepareEdibleHand(
            companion, InteractionHand.MAIN_HAND, unreservedFoodId, null
        );
        if (!food.ok()) {
            return new RescueResult(RescueKind.NONE, false, food.detail(), null);
        }
        lastEatAttemptTick = currentTick;
        WorldInteractions.ActionResult useRes = WorldInteractions.useItem(
            level, companion, food.hand(), () -> isOwnerStopped
        );
        if (!useRes.ok()) {
            return new RescueResult(RescueKind.NONE, false, useRes.detail(), null);
        }
        this.rescueStartedEating = companion.isUsingItem();
        this.activeKind = this.rescueStartedEating ? RescueKind.EAT_FOOD : RescueKind.NONE;
        return new RescueResult(this.activeKind, this.rescueStartedEating, reason, null);
    }

    @Nullable
    private static BlockPosDto findSafeRetreatTarget(
        ServerLevel level,
        CompanionPlayer companion,
        AccessPolicy accessPolicy,
        BlockPosDto threatPos
    ) {
        BlockPos origin = companion.blockPosition();
        int[][] dirs = {
            {1, 0}, {-1, 0}, {0, 1}, {0, -1},
            {1, 1}, {-1, 1}, {1, -1}, {-1, -1}
        };
        List<RetreatCandidate> candidates = new java.util.ArrayList<>();
        for (int radius = 2; radius <= 4; radius++) {
            for (int[] dir : dirs) {
                for (int dy : new int[]{0, 1, -1}) {
                    BlockPos cand = origin.offset(dir[0] * radius, dy, dir[1] * radius);
                    boolean loaded = level.hasChunkAt(cand) && level.hasChunkAt(cand.below()) && level.hasChunkAt(cand.above());
                    if (!loaded) {
                        candidates.add(new RetreatCandidate(BlockPosDto.from(cand), false, false, false, 0.0));
                        continue;
                    }
                    BlockState below = level.getBlockState(cand.below());
                    BlockState feet = level.getBlockState(cand);
                    BlockState head = level.getBlockState(cand.above());
                    boolean belowSolid = !below.getCollisionShape(level, cand.below()).isEmpty();
                    boolean feetPassable = feet.getCollisionShape(level, cand).isEmpty();
                    boolean headPassable = head.getCollisionShape(level, cand.above()).isEmpty();
                    boolean safe = EntityAndSurvivalInteractions.isSafeLandingClearance(
                        belowSolid, TerrainSnapshot.isHazardBlock(below),
                        feetPassable, TerrainSnapshot.isHazardBlock(feet),
                        headPassable, TerrainSnapshot.isHazardBlock(head)
                    );
                    if (safe) {
                        var hit = level.clip(new net.minecraft.world.level.ClipContext(
                            companion.getEyePosition(),
                            net.minecraft.world.phys.Vec3.atCenterOf(cand.above()),
                            net.minecraft.world.level.ClipContext.Block.COLLIDER,
                            net.minecraft.world.level.ClipContext.Fluid.ANY,
                            companion
                        ));
                        if (hit.getType() == net.minecraft.world.phys.HitResult.Type.BLOCK
                            && !hit.getBlockPos().equals(cand)
                            && !hit.getBlockPos().equals(cand.above())) {
                            safe = false;
                        }
                    }
                    // Self-rescue never breaks or modifies blocks; keep protected-block flag false since we only walk.
                    double dx = cand.getX() - threatPos.x();
                    double dz = cand.getZ() - threatPos.z();
                    double distSq = dx * dx + dz * dz;
                    if (safe && accessPolicy != null && accessPolicy.isBlockProtectedForModify(level, BlockPosDto.from(cand))) {
                        // Prefer cells outside protected zones when equal/safe alternatives exist.
                        distSq *= 0.9;
                    }
                    candidates.add(new RetreatCandidate(BlockPosDto.from(cand), true, safe, false, distSq));
                }
            }
        }
        return chooseBestRetreatCandidate(candidates);
    }

    @Nullable
    private static Entity findNearestHostile(ServerLevel level, CompanionPlayer companion, double radius) {
        List<Entity> list = level.getEntities(
            companion,
            companion.getBoundingBox().inflate(radius),
            e -> e instanceof Enemy && e.isAlive() && !e.isRemoved() && level.hasChunkAt(e.blockPosition())
        );
        Entity best = null;
        double bestDistSq = Double.POSITIVE_INFINITY;
        for (Entity e : list) {
            if (!companion.hasLineOfSight(e)) {
                continue;
            }
            double d = e.distanceToSqr(companion);
            if (d < bestDistSq) {
                bestDistSq = d;
                best = e;
            }
        }
        return best;
    }

    private boolean hasUsableEdible(CompanionPlayer companion) {
        return findFirstUnreservedEdibleItemId(companion) != null;
    }

    @Nullable
    private String findFirstUnreservedEdibleItemId(CompanionPlayer companion) {
        if (companion == null) {
            return null;
        }
        Map<String, Integer> available = CraftingAndSmelting.countInventoryByItem(companion);
        ItemStack main = companion.getMainHandItem();
        if (isEdibleAndUnreserved(main, companion, available)) {
            return PacketEvidenceBus.itemIdOf(main);
        }
        for (ItemStack st : companion.getInventory().items) {
            if (isEdibleAndUnreserved(st, companion, available)) {
                return PacketEvidenceBus.itemIdOf(st);
            }
        }
        return null;
    }

    private static boolean isEdibleAndUnreserved(
        @Nullable ItemStack st,
        CompanionPlayer companion,
        Map<String, Integer> available
    ) {
        if (st == null || st.isEmpty() || !st.isEdible()) {
            return false;
        }
        String id = PacketEvidenceBus.itemIdOf(st);
        if (available.getOrDefault(id, 0) <= 0) {
            return false;
        }
        FoodProperties props = st.getFoodProperties(companion);
        boolean always = props != null && props.canAlwaysEat();
        return companion.canEat(always) && EntityAndSurvivalInteractions.isFoodUseful(always, companion.getFoodData().getFoodLevel());
    }
}
