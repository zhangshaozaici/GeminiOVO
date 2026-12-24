package io.github.zhangshaozaici.geminiovo.control;

import io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer;
import io.github.zhangshaozaici.geminiovo.evidence.PacketEvidenceBus;
import io.github.zhangshaozaici.geminiovo.interaction.CraftingAndSmelting;
import io.github.zhangshaozaici.geminiovo.interaction.EntityAndSurvivalInteractions;
import io.github.zhangshaozaici.geminiovo.interaction.TargetReachPolicy;
import io.github.zhangshaozaici.geminiovo.interaction.WorldInteractions;
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto;
import io.github.zhangshaozaici.geminiovo.navigation.TerrainSnapshot;
import io.github.zhangshaozaici.geminiovo.navigation.PathFollower.Motion;
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy;
import net.minecraft.core.BlockPos;
import net.minecraft.core.Direction;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.tags.FluidTags;
import net.minecraft.world.InteractionHand;
import net.minecraft.world.entity.Entity;
import net.minecraft.world.entity.monster.Enemy;
import net.minecraft.world.food.FoodProperties;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.level.ClipContext;
import net.minecraft.world.level.block.state.BlockState;

import javax.annotation.Nullable;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/**
 * A2 defensive-only self-rescue tick controller (ready for Phase 3 ServerRuntime.onTickEnd wiring).
 *
 * Hard invariants:
 * - Immediately yields to owner stop (cancelling rescue movement and rescue eating).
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

    public enum DefensiveEatTickAction {
        CONTINUE,
        FINISHED,
        ABORT_HAND_MISMATCH,
        ABORT_TIMEOUT
    }

    public record RescuePolicy(
        float lowHealthEatThreshold,
        int lowFoodEatThreshold,
        int lowAirSwimThreshold,
        double hostileDetectRadius,
        int recentDamageWindowTicks,
        int eatCooldownTicks,
        int retreatBurstTicks,
        int safeRecoveryTicksRequired
    ) {
        public RescuePolicy(
            float lowHealthEatThreshold,
            int lowFoodEatThreshold,
            int lowAirSwimThreshold,
            double hostileDetectRadius,
            int recentDamageWindowTicks,
            int eatCooldownTicks,
            int retreatBurstTicks
        ) {
            this(lowHealthEatThreshold, lowFoodEatThreshold, lowAirSwimThreshold,
                hostileDetectRadius, recentDamageWindowTicks, eatCooldownTicks, retreatBurstTicks, 2);
        }

        public static RescuePolicy defaults() {
            return new RescuePolicy(14.0F, 12, 150, 6.0, 60, 40, 30, 2);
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
        boolean isCurrentlyEating,
        boolean inWall
    ) {
        public HazardSnapshot(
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
        ) {
            this(stopped, alive, health, maxHealth, foodLevel, canEat, hasEdibleInInventory,
                inWater, airSupply, maxAirSupply, inLava, onFire, inFireBlock,
                hasRecentHostileDamage, hasNearbyHostile, isCurrentlyEating, false);
        }
    }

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

    public record RescueClearContext(
        boolean allowClear,
        int remainingBreakBudget,
        @Nullable BlockPosDto preferredEscapeTarget
    ) {
        public static final RescueClearContext DISALLOWED = new RescueClearContext(false, 0, null);
    }

    public record RescueClearIntent(BlockPosDto pos, Direction face) {}

    public record RescueResult(
        RescueKind kind,
        boolean active,
        String detail,
        @Nullable BlockPosDto retreatTarget,
        @Nullable Motion motion,
        @Nullable RescueClearIntent clearIntent
    ) {
        public RescueResult(RescueKind kind, boolean active, String detail, @Nullable BlockPosDto retreatTarget) {
            this(kind, active, detail, retreatTarget, null, null);
        }

        public RescueResult(
            RescueKind kind,
            boolean active,
            String detail,
            @Nullable BlockPosDto retreatTarget,
            @Nullable Motion motion
        ) {
            this(kind, active, detail, retreatTarget, motion, null);
        }
    }

    public static final float CRITICAL_COMBAT_RETREAT_HEALTH = 6.0F;

    private final RescuePolicy policy;
    private RescueKind activeKind = RescueKind.NONE;
    private boolean rescueControlsMovement = false;
    private boolean rescueStartedEating = false;
    @Nullable private InteractionHand rescueEatHand = null;
    private long rescueEatStartTick = -1L;
    private int rescueEatMaxTicks = 0;
    private int savedHotbarBeforeEat = -1;
    private long lastHurtTick = Long.MIN_VALUE / 2;
    @Nullable private BlockPosDto lastThreatPos = null;
    private long lastEnvHurtTick = Long.MIN_VALUE / 2;
    @Nullable private String lastEnvSource = null;
    private long inWallHurtTick = Long.MIN_VALUE / 2;
    private int consecutiveInWallTicks = 0;
    private int consecutiveSafeTicks = 0;
    private boolean trappedHazardNeedsDecision = false;
    @Nullable private BlockPosDto lastRetreatTarget = null;
    private long lastEatAttemptTick = Long.MIN_VALUE / 2;
    private long retreatUntilTick = -1L;

    public SelfRescueController() {
        this(RescuePolicy.defaults());
    }

    public SelfRescueController(RescuePolicy policy) {
        this.policy = policy == null ? RescuePolicy.defaults() : policy;
    }

    public void clearThreat() {
        lastHurtTick = Long.MIN_VALUE / 2;
        lastThreatPos = null;
        retreatUntilTick = -1;
        if (!rescueStartedEating) {
            savedHotbarBeforeEat = -1;
        }
    }

    /**
     * Pure continuation guard for defensive eating (zero live MC dependencies; safe for plain JUnit).
     */
    public static DefensiveEatTickAction evaluateDefensiveEatTick(
        boolean isUsingItem,
        @Nullable InteractionHand usedHand,
        @Nullable InteractionHand expectedHand,
        long elapsedTicks,
        int maxTicks
    ) {
        if (!isUsingItem) {
            return DefensiveEatTickAction.FINISHED;
        }
        if (expectedHand != null && usedHand != expectedHand) {
            return DefensiveEatTickAction.ABORT_HAND_MISMATCH;
        }
        if (maxTicks > 0 && elapsedTicks > maxTicks) {
            return DefensiveEatTickAction.ABORT_TIMEOUT;
        }
        return DefensiveEatTickAction.CONTINUE;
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

    @Nullable
    public BlockPosDto getLastThreatPos() {
        return lastThreatPos;
    }

    public long getLastEnvHurtTick() {
        return lastEnvHurtTick;
    }

    public boolean needsDecisionForTrappedHazard() {
        return trappedHazardNeedsDecision;
    }

    public boolean isInImmediateDanger(ServerLevel level, CompanionPlayer companion) {
        if (level == null || companion == null || !companion.isAlive() || companion.isRemoved()) {
            return false;
        }
        BlockPos feet = companion.blockPosition();
        BlockState feetState = level.hasChunkAt(feet) ? level.getBlockState(feet) : null;
        boolean inLava = companion.isInLava() || (feetState != null && feetState.getFluidState().is(FluidTags.LAVA));
        boolean inFireBlock = feetState != null && TerrainSnapshot.isHazardBlock(feetState)
            && !feetState.getFluidState().is(FluidTags.LAVA);
        boolean inWater = companion.isInWater() || companion.isEyeInFluid(FluidTags.WATER);
        if (inLava || inFireBlock || companion.isInWall()) {
            return true;
        }
        if (inWater && companion.getAirSupply() <= policy.lowAirSwimThreshold()) {
            return true;
        }
        if (companion.isOnFire() && !inWater) {
            return true;
        }
        if (lastThreatPos != null) {
            return true;
        }
        return companion.getHealth() <= policy.lowHealthEatThreshold()
            && findNearestHostile(level, companion, policy.hostileDetectRadius()) != null;
    }

    public static boolean isRetreatKind(@Nullable RescueKind kind) {
        return kind == RescueKind.RETREAT_HAZARD
            || kind == RescueKind.RETREAT_HOSTILE
            || kind == RescueKind.SWIM_UP;
    }

    public static boolean shouldHoldRecovery(
        @Nullable RescueKind currentActiveKind,
        boolean evaluatedSafe,
        int consecutiveSafeTicksAfterInc,
        int requiredSafeTicks
    ) {
        if (!evaluatedSafe || !isRetreatKind(currentActiveKind)) {
            return false;
        }
        return consecutiveSafeTicksAfterInc < Math.max(1, requiredSafeTicks);
    }

    /**
     * Records a damage event from ServerRuntime.onCompanionHurt so hostile/hazard retreats trigger promptly.
     * Non-hostile environmental damage never clears a prior hostile threat.
     */
    public void recordCompanionHurt(long currentTick, @Nullable BlockPosDto threatPos, boolean hostileSource) {
        recordCompanionHurt(currentTick, threatPos, hostileSource, hostileSource ? null : "environment");
    }

    public void recordCompanionHurt(
        long currentTick,
        @Nullable BlockPosDto threatPos,
        boolean hostileSource,
        @Nullable String envSource
    ) {
        if (!hostileSource) {
            this.lastEnvHurtTick = currentTick;
            this.lastEnvSource = envSource;
            if (envSource != null && envSource.toLowerCase(Locale.ROOT).contains("inwall")) {
                this.inWallHurtTick = currentTick;
            }
            return;
        }
        if (threatPos != null) {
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
            return new RescueDecision(RescueKind.YIELDED_STOPPED, true, "Yielded immediately to owner stop");
        }
        if (!snap.alive()) {
            return new RescueDecision(RescueKind.NONE, true, "Companion not alive");
        }
        if (snap.inLava() || snap.inFireBlock()) {
            return new RescueDecision(RescueKind.RETREAT_HAZARD, true, "Retreating from lava/fire block");
        }
        if (snap.inWall()) {
            return new RescueDecision(RescueKind.RETREAT_HAZARD, true, "Escaping wall suffocation");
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
        this.activeKind = RescueKind.NONE;
        this.consecutiveSafeTicks = 0;
        this.lastRetreatTarget = null;
        if (companion != null) {
            if (hadEating && companion.isUsingItem()) {
                companion.clearSustainedItemUse();
            }
            if (hadEating) {
                companion.inventoryMenu.broadcastChanges();
            }
            if (hadMovement) {
                companion.releaseAutonomousMovement();
            }
        }
        clearRescueEatState(companion, hadEating);
    }

    private void clearRescueEatState(@Nullable CompanionPlayer companion, boolean restoreHotbar) {
        int prevHotbar = this.savedHotbarBeforeEat;
        this.rescueStartedEating = false;
        this.rescueEatHand = null;
        this.rescueEatStartTick = -1L;
        this.rescueEatMaxTicks = 0;
        this.savedHotbarBeforeEat = -1;
        if (restoreHotbar && companion != null && companion.isAlive() && !companion.isRemoved()
            && prevHotbar >= 0 && prevHotbar <= 8
            && companion.getInventory().selected != prevHotbar) {
            WorldInteractions.selectHotbar(companion, prevHotbar);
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
        return tick(
            level, companion, accessPolicy, isOwnerStopped, inFlightMenuClick,
            suppressDefensiveEat, inCombat, RescueClearContext.DISALLOWED, currentTick
        );
    }

    public RescueResult tick(
        ServerLevel level,
        CompanionPlayer companion,
        AccessPolicy accessPolicy,
        boolean isOwnerStopped,
        boolean inFlightMenuClick,
        boolean suppressDefensiveEat,
        boolean inCombat,
        @Nullable RescueClearContext clearContext,
        long currentTick
    ) {
        return tick(
            level, companion, accessPolicy, isOwnerStopped, inFlightMenuClick,
            suppressDefensiveEat, inCombat, false, clearContext, currentTick
        );
    }

    public RescueResult tick(
        ServerLevel level,
        CompanionPlayer companion,
        AccessPolicy accessPolicy,
        boolean isOwnerStopped,
        boolean inFlightMenuClick,
        boolean suppressDefensiveEat,
        boolean inCombat,
        boolean blockHandWrites,
        @Nullable RescueClearContext clearContext,
        long currentTick
    ) {
        if (isOwnerStopped) {
            this.consecutiveInWallTicks = 0;
            this.trappedHazardNeedsDecision = false;
            cancelActiveRescue(companion);
            this.activeKind = RescueKind.YIELDED_STOPPED;
            return new RescueResult(RescueKind.YIELDED_STOPPED, false, "Yielded immediately to owner stop", null);
        }
        if (companion == null || !companion.isAlive() || companion.isRemoved()) {
            this.consecutiveInWallTicks = 0;
            this.trappedHazardNeedsDecision = false;
            cancelActiveRescue(companion);
            return new RescueResult(RescueKind.NONE, false, "Companion not alive", null);
        }
        if (inFlightMenuClick) {
            this.trappedHazardNeedsDecision = isInImmediateDanger(level, companion);
            return new RescueResult(RescueKind.NONE, false, "Deferred self-rescue: in-flight menu click", null);
        }
        boolean effectiveSuppressEat = suppressDefensiveEat || blockHandWrites;
        RescueClearContext effectiveClearContext = blockHandWrites ? RescueClearContext.DISALLOWED : clearContext;
        if (suppressDefensiveEat && !blockHandWrites && this.activeKind == RescueKind.EAT_FOOD) {
            cancelActiveRescue(companion);
        }

        BlockPos feet = companion.blockPosition();
        BlockState feetState = level.hasChunkAt(feet) ? level.getBlockState(feet) : null;
        boolean inLava = companion.isInLava() || (feetState != null && feetState.getFluidState().is(FluidTags.LAVA));
        boolean inFireBlock = feetState != null && TerrainSnapshot.isHazardBlock(feetState)
            && !feetState.getFluidState().is(FluidTags.LAVA);
        boolean inWater = companion.isInWater() || companion.isEyeInFluid(FluidTags.WATER);
        if (companion.isInWall()) {
            consecutiveInWallTicks++;
        } else {
            consecutiveInWallTicks = 0;
        }
        boolean suffocating = consecutiveInWallTicks >= 2 || (currentTick - inWallHurtTick <= 20L);

        if (currentTick - lastHurtTick > policy.recentDamageWindowTicks() && currentTick >= retreatUntilTick) {
            clearThreat();
        }
        boolean falling = companion.getY() < level.getMinBuildHeight()
            || (!companion.isGrounded() && !inWater && !inLava && companion.getDeltaMovement().y < -0.1);
        // Knockback lifts the feet out of the ground sampler's height range. Recheck the
        // selected landing surface at its own height and keep steering through descent.
        if (lastThreatPos != null && !inWater && !inLava && !companion.isPassenger()
            && !companion.onClimbable() && !companion.isSleeping() && !companion.isFallFlying()) {
            BlockPosDto landing = impactLanding(level, companion);
            if (landing != null) {
                return steerRetreat(companion, landing, RescueKind.RETREAT_HOSTILE, "Steering back onto support after impact");
            }
        }
        if (falling) {
            cancelActiveRescue(companion);
            return new RescueResult(RescueKind.NONE, false, "No supported retreat while falling", null);
        }
        boolean recentHostileDamage = lastThreatPos != null;
        Entity nearbyHostile = findNearestHostile(level, companion, policy.hostileDetectRadius());
        BlockPosDto threatPos = lastThreatPos != null ? lastThreatPos
            : nearbyHostile != null ? BlockPosDto.from(nearbyHostile.blockPosition()) : BlockPosDto.from(feet);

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
            rescueStartedEating && companion.isUsingItem(),
            suffocating
        );

        RescueDecision decision = evaluate(snap, policy, effectiveSuppressEat, inCombat);
        if (decision.kind() == RescueKind.NONE) {
            if (isRetreatKind(this.activeKind)) {
                consecutiveSafeTicks++;
                if (shouldHoldRecovery(this.activeKind, true, consecutiveSafeTicks, policy.safeRecoveryTicksRequired())) {
                    return new RescueResult(
                        this.activeKind, true,
                        "Holding rescue recovery (" + consecutiveSafeTicks + "/" + Math.max(1, policy.safeRecoveryTicksRequired()) + ")",
                        lastRetreatTarget,
                        new Motion(0.0, 0.0, false, false, false, false, false, false, companion.getYRot(), companion.getXRot())
                    );
                }
            }
            this.trappedHazardNeedsDecision = false;
            cancelActiveRescue(companion);
            return new RescueResult(
                RescueKind.NONE, false,
                effectiveSuppressEat ? "Deferred defensive eat: explicit eat plan active" : "",
                null
            );
        }
        this.consecutiveSafeTicks = 0;

        return switch (decision.kind()) {
            case SWIM_UP -> {
                this.trappedHazardNeedsDecision = false;
                yield executeSwimUp(level, companion, decision.reason());
            }
            case RETREAT_HAZARD, RETREAT_HOSTILE -> executeRetreat(level, companion, accessPolicy, threatPos, decision.kind(), decision.reason(), effectiveClearContext);
            case EAT_FOOD -> {
                this.trappedHazardNeedsDecision = false;
                yield executeDefensiveEat(level, companion, isOwnerStopped, currentTick, decision.reason());
            }
            case YIELDED_STOPPED -> {
                this.trappedHazardNeedsDecision = false;
                cancelActiveRescue(companion);
                yield new RescueResult(RescueKind.YIELDED_STOPPED, false, decision.reason(), null);
            }
            case NONE -> {
                this.trappedHazardNeedsDecision = false;
                cancelActiveRescue(companion);
                yield new RescueResult(RescueKind.NONE, false, "", null);
            }
        };
    }

    private RescueResult executeSwimUp(ServerLevel level, CompanionPlayer companion, String reason) {
        boolean wasRescueEating = this.rescueStartedEating;
        if (companion.isUsingItem()) {
            companion.clearSustainedItemUse();
        }
        if (wasRescueEating) {
            clearRescueEatState(companion, true);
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
        return new RescueResult(RescueKind.SWIM_UP, true, reason, null,
            new Motion(vx, vz, swimUp, false, false, false, false, swimUp, companion.getYRot(), companion.getXRot()));
    }

    private RescueResult executeRetreat(
        ServerLevel level,
        CompanionPlayer companion,
        AccessPolicy accessPolicy,
        BlockPosDto threatPos,
        RescueKind kind,
        String reason,
        @Nullable RescueClearContext clearContext
    ) {
        BlockPosDto target = findSafeRetreatTarget(level, companion, accessPolicy, threatPos);
        if (target == null) {
            if (clearContext != null && clearContext.allowClear() && clearContext.remainingBreakBudget() > 0) {
                RescueClearIntent clearIntent = findRescueClearIntent(level, companion, accessPolicy, threatPos, clearContext);
                if (clearIntent != null) {
                    boolean wasRescueEating = this.rescueStartedEating;
                    if (companion.isUsingItem()) {
                        companion.clearSustainedItemUse();
                    }
                    if (wasRescueEating) {
                        clearRescueEatState(companion, true);
                    }
                    if (this.rescueControlsMovement) {
                        companion.releaseAutonomousMovement();
                        this.rescueControlsMovement = false;
                    }
                    this.activeKind = kind;
                    this.trappedHazardNeedsDecision = false;
                    return new RescueResult(
                        kind, true, reason + " (clearing escape block at " + clearIntent.pos().key() + ")",
                        null, null, clearIntent
                    );
                }
            }
            cancelActiveRescue(companion);
            this.trappedHazardNeedsDecision = true;
            return noRetreatResult(kind, reason);
        }
        return steerRetreat(companion, target, kind, reason);
    }

    @Nullable
    private BlockPosDto impactLanding(ServerLevel level, CompanionPlayer player) {
        var velocity = player.getDeltaMovement();
        if (player.isGrounded()) {
            if (lastRetreatTarget != null && activeKind == RescueKind.RETREAT_HOSTILE
                && !player.hasSafeFootprint(player.getX(), player.getZ())
                && safeLanding(level, lastRetreatTarget.toBlockPos())
                && safeRetreatPath(level, player, lastRetreatTarget.toBlockPos())) return lastRetreatTarget;
            if (velocity.y <= 0 || velocity.horizontalDistanceSqr() < 0.0004
                || !player.hasLethalOrDeepDropAhead(player.getX() + velocity.x * 3, player.getZ() + velocity.z * 3)) {
                return null;
            }
        } else if (lastRetreatTarget != null && activeKind == RescueKind.RETREAT_HOSTILE) {
            BlockPos target = lastRetreatTarget.toBlockPos();
            if (player.getY() >= target.getY() && player.position().distanceToSqr(
                    net.minecraft.world.phys.Vec3.atBottomCenterOf(target)) <= 25
                && safeLanding(level, target)) return lastRetreatTarget;
        } else {
            return null;
        }
        if (!player.isGrounded()) return null;
        // Back into the platform, even if that means temporarily moving closer to the attacker.
        double speed = velocity.horizontalDistance();
        BlockPos best = null;
        double bestScore = Double.NEGATIVE_INFINITY;
        for (int dx = -2; dx <= 2; dx++) for (int dz = -2; dz <= 2; dz++) {
            BlockPos candidate = player.blockPosition().offset(dx, 0, dz);
            if (!safeLanding(level, candidate) || !safeRetreatPath(level, player, candidate)) continue;
            double x = candidate.getX() + 0.5 - player.getX(), z = candidate.getZ() + 0.5 - player.getZ();
            double score = -(x * velocity.x + z * velocity.z) / speed - 0.25 * (x * x + z * z);
            if (TerrainSnapshot.hasGroundMargin(level, candidate)) score += 2;
            if (score > bestScore) {
                bestScore = score;
                best = candidate;
            }
        }
        return best == null ? null : BlockPosDto.from(best);
    }

    private static boolean safeLanding(ServerLevel level, BlockPos pos) {
        if (!level.hasChunkAt(pos)) return false;
        var floor = level.getBlockState(pos.below());
        var feet = level.getBlockState(pos);
        var head = level.getBlockState(pos.above());
        return EntityAndSurvivalInteractions.isSafeLandingClearance(
            !floor.getCollisionShape(level, pos.below()).isEmpty(), TerrainSnapshot.isHazardBlock(floor),
            feet.getCollisionShape(level, pos).isEmpty(), TerrainSnapshot.isHazardBlock(feet),
            head.getCollisionShape(level, pos.above()).isEmpty(), TerrainSnapshot.isHazardBlock(head));
    }

    private RescueResult steerRetreat(CompanionPlayer companion, BlockPosDto target, RescueKind kind, String reason) {
        this.trappedHazardNeedsDecision = false;
        this.lastRetreatTarget = target;
        boolean wasRescueEating = this.rescueStartedEating;
        if (companion.isUsingItem()) {
            companion.clearSustainedItemUse();
        }
        if (wasRescueEating) {
            clearRescueEatState(companion, true);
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
        boolean partial = companion.isGrounded() && !inWater && companion.getDeltaMovement().y <= 0
            && !companion.hasSafeFootprint(companion.getX(), companion.getZ());
        return new RescueResult(kind, true, reason, target,
            new Motion(vx, vz, stepUp || inWater, false, partial, false, false, inWater, yaw, 0.0F));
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
            long elapsed = Math.max(0L, currentTick - rescueEatStartTick);
            DefensiveEatTickAction action = evaluateDefensiveEatTick(
                companion.isUsingItem(),
                companion.isUsingItem() ? companion.getUsedItemHand() : null,
                rescueEatHand,
                elapsed,
                rescueEatMaxTicks
            );
            if (action == DefensiveEatTickAction.CONTINUE) {
                this.activeKind = RescueKind.EAT_FOOD;
                return new RescueResult(RescueKind.EAT_FOOD, true, reason, null);
            }
            if (action == DefensiveEatTickAction.ABORT_HAND_MISMATCH || action == DefensiveEatTickAction.ABORT_TIMEOUT) {
                companion.clearSustainedItemUse();
            }
            companion.inventoryMenu.broadcastChanges();
            clearRescueEatState(companion, true);
            lastEatAttemptTick = currentTick;
            activeKind = RescueKind.NONE;
            String detail = switch (action) {
                case FINISHED -> "Finished defensive eating";
                case ABORT_TIMEOUT -> "Aborted defensive eating (timeout after " + elapsed + " ticks)";
                case ABORT_HAND_MISMATCH -> "Aborted defensive eating (active hand changed)";
                case CONTINUE -> "";
            };
            return new RescueResult(RescueKind.NONE, false, detail, null);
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
        if (companion.isUsingItem()) {
            companion.clearSustainedItemUse();
        }
        int prevHotbar = companion.getInventory().selected;
        EntityAndSurvivalInteractions.FoodSelectResult food = EntityAndSurvivalInteractions.prepareEdibleHand(
            companion, InteractionHand.MAIN_HAND, unreservedFoodId, null
        );
        if (!food.ok()) {
            if (prevHotbar >= 0 && prevHotbar <= 8 && companion.getInventory().selected != prevHotbar) {
                WorldInteractions.selectHotbar(companion, prevHotbar);
            }
            return new RescueResult(RescueKind.NONE, false, food.detail(), null);
        }
        lastEatAttemptTick = currentTick;
        WorldInteractions.ActionResult useRes = WorldInteractions.useItem(
            level, companion, food.hand(), () -> isOwnerStopped
        );
        if (!useRes.ok()) {
            if (prevHotbar >= 0 && prevHotbar <= 8 && companion.getInventory().selected != prevHotbar) {
                WorldInteractions.selectHotbar(companion, prevHotbar);
            }
            return new RescueResult(RescueKind.NONE, false, useRes.detail(), null);
        }
        boolean started = companion.isUsingItem() && companion.getUsedItemHand() == food.hand();
        if (started) {
            this.rescueStartedEating = true;
            this.rescueEatHand = food.hand();
            this.rescueEatStartTick = currentTick;
            this.rescueEatMaxTicks = Math.max(1, food.useDurationTicks()) + 40;
            this.savedHotbarBeforeEat = prevHotbar;
            this.activeKind = RescueKind.EAT_FOOD;
            return new RescueResult(RescueKind.EAT_FOOD, true, reason, null);
        }
        if (prevHotbar >= 0 && prevHotbar <= 8 && companion.getInventory().selected != prevHotbar) {
            WorldInteractions.selectHotbar(companion, prevHotbar);
        }
        this.activeKind = RescueKind.NONE;
        return new RescueResult(RescueKind.NONE, false, reason, null);
    }

    @Nullable
    private static RescueClearIntent findRescueClearIntent(
        ServerLevel level,
        CompanionPlayer companion,
        AccessPolicy accessPolicy,
        BlockPosDto threatPos,
        RescueClearContext clearContext
    ) {
        BlockPos origin = companion.blockPosition();
        Direction[] dirs = {Direction.NORTH, Direction.SOUTH, Direction.EAST, Direction.WEST};
        BlockPosDto preferred = clearContext.preferredEscapeTarget();
        java.util.Arrays.sort(dirs, (a, b) -> {
            BlockPos pa = origin.relative(a);
            BlockPos pb = origin.relative(b);
            if (preferred != null) {
                double da = sqHorizDist(pa, preferred);
                double db = sqHorizDist(pb, preferred);
                return Double.compare(da, db);
            }
            return Double.compare(sqHorizDist(pb, threatPos), sqHorizDist(pa, threatPos));
        });
        for (Direction dir : dirs) {
            BlockPos adjFeet = origin.relative(dir);
            BlockPos adjHead = adjFeet.above();
            BlockPos below = adjFeet.below();
            BlockPos beyondFeet = adjFeet.relative(dir);
            BlockPos beyondHead = beyondFeet.above();
            if (!level.hasChunkAt(below) || !level.hasChunkAt(adjFeet) || !level.hasChunkAt(adjHead)
                || !level.hasChunkAt(beyondFeet) || !level.hasChunkAt(beyondHead)) {
                continue;
            }
            if (TerrainSnapshot.isHazardBlock(level.getBlockState(below))
                || TerrainSnapshot.isHazardBlock(level.getBlockState(beyondFeet))
                || TerrainSnapshot.isHazardBlock(level.getBlockState(beyondHead))) {
                continue;
            }
            BlockPos[] candidates = {adjHead, adjFeet};
            for (BlockPos candPos : candidates) {
                BlockState state = level.getBlockState(candPos);
                if (state.isAir() || state.getCollisionShape(level, candPos).isEmpty()) {
                    continue;
                }
                if (TerrainSnapshot.isHazardBlock(state)) {
                    continue;
                }
                BlockPos other = candPos.equals(adjHead) ? adjFeet : adjHead;
                if (TerrainSnapshot.isHazardBlock(level.getBlockState(other))) {
                    continue;
                }
                BlockPosDto candDto = BlockPosDto.from(candPos);
                if (accessPolicy != null && accessPolicy.isBlockProtectedForModify(level, candDto)) {
                    continue;
                }
                if (state.getDestroySpeed(level, candPos) < 0.0F
                    || state.getDestroyProgress(companion, level, candPos) <= 0.0F) {
                    continue;
                }
                if (level.getBlockEntity(candPos) != null) {
                    continue;
                }
                TargetReachPolicy.HitCandidate hit = TargetReachPolicy.resolveLive(
                    level, companion, TargetReachPolicy.ActionKind.BREAK, candDto, null, null,
                    WorldInteractions.MAX_INTERACT_REACH, ClipContext.Fluid.NONE, null
                );
                if (hit.reachable() && hit.face() != null) {
                    return new RescueClearIntent(candDto, hit.face());
                }
            }
        }
        return null;
    }

    private static double sqHorizDist(BlockPos a, BlockPosDto b) {
        double dx = a.getX() - b.x();
        double dz = a.getZ() - b.z();
        return dx * dx + dz * dz;
    }

    @Nullable
    private static BlockPosDto findSafeRetreatTarget(
        ServerLevel level,
        CompanionPlayer companion,
        AccessPolicy accessPolicy,
        BlockPosDto threatPos
    ) {
        BlockPos origin = companion.blockPosition();
        boolean preferWaterToExtinguish = companion.isOnFire() || companion.isInLava();
        int[][] dirs = {
            {1, 0}, {-1, 0}, {0, 1}, {0, -1},
            {1, 1}, {-1, 1}, {1, -1}, {-1, -1}
        };
        BlockPosDto bestPos = null;
        double bestScore = Double.NEGATIVE_INFINITY;
        for (int radius = 2; radius <= 4; radius++) {
            for (int[] dir : dirs) {
                for (int dy : new int[]{0, 1, -1}) {
                    BlockPos cand = origin.offset(dir[0] * radius, dy, dir[1] * radius);
                    boolean loaded = level.hasChunkAt(cand) && level.hasChunkAt(cand.below()) && level.hasChunkAt(cand.above());
                    if (!loaded) {
                        continue;
                    }
                    BlockState below = level.getBlockState(cand.below());
                    BlockState feet = level.getBlockState(cand);
                    BlockState head = level.getBlockState(cand.above());
                    boolean belowSolid = !below.getCollisionShape(level, cand.below()).isEmpty();
                    boolean feetPassable = feet.getCollisionShape(level, cand).isEmpty();
                    boolean headPassable = head.getCollisionShape(level, cand.above()).isEmpty();
                    boolean feetWater = feet.getFluidState().is(FluidTags.WATER);
                    boolean belowWater = below.getFluidState().is(FluidTags.WATER);
                    boolean safe = EntityAndSurvivalInteractions.isSafeLandingClearance(
                        belowSolid, TerrainSnapshot.isHazardBlock(below),
                        feetPassable, TerrainSnapshot.isHazardBlock(feet),
                        headPassable, TerrainSnapshot.isHazardBlock(head)
                    );
                    boolean isSafeWater = false;
                    if (!safe && preferWaterToExtinguish) {
                        isSafeWater = EntityAndSurvivalInteractions.isSafeBoatWaterLanding(
                            TerrainSnapshot.isHazardBlock(below),
                            feetWater, belowWater,
                            feetPassable, TerrainSnapshot.isHazardBlock(feet),
                            headPassable, TerrainSnapshot.isHazardBlock(head)
                        );
                        safe = isSafeWater;
                    }
                    if (safe && !isSafeWater && !companion.isInWater() && !companion.isInLava()) {
                        safe = safeRetreatPath(level, companion, cand);
                    }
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
                    if (!safe) {
                        continue;
                    }
                    double dx = cand.getX() - threatPos.x();
                    double dz = cand.getZ() - threatPos.z();
                    double score = dx * dx + dz * dz;
                    if (isSafeWater || (preferWaterToExtinguish && feetWater)) {
                        score += 50.0;
                    } else if (!TerrainSnapshot.hasGroundMargin(level, cand)) {
                        score -= 100.0;
                    }
                    if (isAdjacentToFireOrLava(level, cand) || isAdjacentToFireOrLava(level, cand.above())) {
                        score -= 100.0;
                    }
                    BlockPos above2 = cand.above(2);
                    if (level.hasChunkAt(above2) && TerrainSnapshot.isHazardBlock(level.getBlockState(above2))) {
                        score -= 50.0;
                    }
                    if (accessPolicy != null && accessPolicy.isBlockProtectedForModify(level, BlockPosDto.from(cand))) {
                        // Prefer cells outside protected zones when equal/safe alternatives exist.
                        score -= Math.abs(score) * 0.1;
                    }
                    if (bestPos == null || score > bestScore) {
                        bestPos = BlockPosDto.from(cand);
                        bestScore = score;
                    }
                }
            }
        }
        return bestPos;
    }

    private static boolean isAdjacentToFireOrLava(ServerLevel level, BlockPos pos) {
        for (Direction d : new Direction[]{Direction.NORTH, Direction.SOUTH, Direction.EAST, Direction.WEST}) {
            BlockPos adj = pos.relative(d);
            if (!level.hasChunkAt(adj)) {
                continue;
            }
            if (TerrainSnapshot.isHazardBlock(level.getBlockState(adj))) {
                return true;
            }
        }
        return false;
    }

    private static boolean safeRetreatPath(ServerLevel level, CompanionPlayer companion, BlockPos target) {
        double dx = target.getX() + 0.5 - companion.getX(), dz = target.getZ() + 0.5 - companion.getZ();
        double distance = Math.hypot(dx, dz);
        if (distance > 7) return false;
        int samples = Math.max(1, (int) Math.ceil(distance / 0.35));
        boolean overhang = !companion.hasSafeFootprint(companion.getX(), companion.getZ())
            && companion.hasSafeFootprint(companion.getX(), companion.getZ(), true);
        for (int i = 1; i <= samples; i++) {
            double t = (double)i / samples;
            double x = companion.getX() + dx * t, z = companion.getZ() + dz * t;
            if (companion.hasSafeFootprint(x, z)) {
                overhang = false;
            } else if (!overhang || distance * t > companion.getBbWidth() || i == samples
                || !companion.hasSafeFootprint(x, z, true)) {
                return false;
            }
        }
        return true;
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
