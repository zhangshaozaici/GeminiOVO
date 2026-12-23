package io.github.zhangshaozaici.geminiovo.interaction;

import com.mojang.datafixers.util.Either;
import io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer;
import io.github.zhangshaozaici.geminiovo.evidence.PacketEvidenceBus;
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto;
import io.github.zhangshaozaici.geminiovo.navigation.TerrainSnapshot;
import io.github.zhangshaozaici.geminiovo.planning.ItemMatcher;
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy;
import net.minecraft.core.BlockPos;
import net.minecraft.resources.ResourceLocation;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.tags.FluidTags;
import net.minecraft.util.Unit;
import net.minecraft.world.InteractionHand;
import net.minecraft.world.InteractionResult;
import net.minecraft.world.effect.MobEffectCategory;
import net.minecraft.world.entity.Entity;
import net.minecraft.world.entity.LivingEntity;
import net.minecraft.world.entity.Pose;
import net.minecraft.world.entity.player.Player;
import net.minecraft.world.food.FoodProperties;
import net.minecraft.world.inventory.AbstractContainerMenu;
import net.minecraft.world.inventory.ClickType;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.level.ClipContext;
import net.minecraft.world.level.block.BedBlock;
import net.minecraft.world.level.block.Block;
import net.minecraft.world.level.block.Blocks;
import net.minecraft.world.level.block.HorizontalDirectionalBlock;
import net.minecraft.world.level.block.state.BlockState;
import net.minecraft.world.level.block.state.properties.BedPart;
import net.minecraft.world.level.chunk.LevelChunk;
import net.minecraft.world.phys.AABB;
import net.minecraft.world.phys.BlockHitResult;
import net.minecraft.world.phys.HitResult;
import net.minecraft.world.phys.Vec3;
import net.minecraftforge.common.ForgeHooks;
import net.minecraftforge.registries.ForgeRegistries;

import javax.annotation.Nullable;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;

/**
 * Genuine entity, eating, sustained item-use, sleep, and vehicle interaction helpers.
 *
 * Guarantees:
 * - Never fabricates inbound sync packets or directly edits inventory/health/food/sleep rules.
 * - Default refuses attacking players or the bound owner (and always refuses self).
 * - Never modifies GameRules.RULE_PLAYERS_SLEEPING_PERCENTAGE.
 * - Checks chunk loading, AccessPolicy, reach, and line of sight before every world/entity call.
 */
public final class EntityAndSurvivalInteractions {

    public static final double DEFAULT_ATTACK_REACH = 3.0;
    public static final double MAX_ENTITY_REACH = 4.5;
    public static final float DEFAULT_MIN_ATTACK_SCALE = 0.9F;
    public static final int TARGET_IFRAME_THRESHOLD = 10;
    public static final int DEFAULT_ENTITY_SEARCH_RADIUS = 12;
    public static final int DEFAULT_BED_SEARCH_RADIUS = 6;

    public enum Status {
        OK,
        IN_PROGRESS,
        PROTECTION_DENIED,
        INSUFFICIENT_STOCK,
        ABORTED,
        FAILED
    }

    public record EntityCheckResult(Status status, String detail, @Nullable Entity entity) {
        public boolean ok() {
            return status == Status.OK && entity != null;
        }
    }

    public record FoodSelectResult(
        Status status,
        String detail,
        InteractionHand hand,
        int menuSlotIndex,
        String itemId,
        int count,
        boolean alwaysEdible,
        int useDurationTicks
    ) {
        public boolean ok() {
            return status == Status.OK;
        }
    }

    public record SleepStartResult(Status status, String detail, @Nullable BlockPosDto bedHeadPos) {
        public boolean ok() {
            return status == Status.OK;
        }
    }

    public record ActionStatusResult(Status status, String detail) {
        public boolean ok() {
            return status == Status.OK;
        }
    }

    public enum UseEndMode {
        RELEASE,
        CANCEL,
        HOLD
    }

    public enum SustainedUseAction {
        CONTINUE,
        NATURAL_COMPLETE,
        RELEASE,
        CANCEL,
        FINISH_HOLD,
        INTERRUPTED
    }

    public record SustainedUseTickDecision(SustainedUseAction action, String reason) {}

    public record UseVerificationResult(
        boolean stepSucceeded,
        boolean effectConfirmed,
        String outcomeTag,
        String detail
    ) {}

    public record EffectSnapshot(int amplifier, int duration) {}

    public record TargetLockDecision(
        @Nullable UUID lockedUuid,
        boolean allowTypeFallback,
        boolean invalidRequestedUuid
    ) {}

    public record EntityAimResolution(
        boolean inReach,
        boolean hasLineOfSight,
        double distance,
        @Nullable Vec3 aimPoint,
        String failureReason
    ) {}

    public record EntityAimCheckResult(
        Status status,
        String detail,
        @Nullable Entity entity,
        @Nullable EntityAimResolution aim
    ) {
        public boolean ok() {
            return status == Status.OK && entity != null;
        }
    }

    public record CombatFootwork(
        boolean shouldMove,
        double vx,
        double vz,
        boolean sprint,
        String mode
    ) {
        public static final CombatFootwork HOLD = new CombatFootwork(false, 0.0, 0.0, false, "hold");
    }

    public enum AttackOutcomeKind {
        KILLED_OR_REMOVED,
        DAMAGE_CONFIRMED,
        BLOCKED_BY_SHIELD,
        CONTACT_NO_DAMAGE,
        MISSED_OR_NO_EFFECT
    }

    public record AttackOutcome(
        Status status,
        AttackOutcomeKind kind,
        boolean damageConfirmed,
        String detail
    ) {
        public boolean ok() {
            return status == Status.OK;
        }
    }

    public record EntityInteractResult(
        Status status,
        boolean menuOpened,
        boolean mountedChanged,
        boolean handChanged,
        boolean verifiedStateChange,
        String detail
    ) {
        public boolean ok() {
            return status == Status.OK;
        }
    }

    private EntityAndSurvivalInteractions() {}

    // --- Pure testable policy & safety helpers (zero MC Bootstrap required) ---

    @Nullable
    public static UseEndMode parseUseEndMode(@Nullable Map<String, Object> rawExtras) {
        if (rawExtras == null || rawExtras.isEmpty()) {
            return UseEndMode.RELEASE;
        }
        Object rawMode = rawExtras.get("end_mode");
        if (rawMode != null) {
            String norm = String.valueOf(rawMode).trim().toLowerCase(Locale.ROOT);
            return switch (norm) {
                case "release" -> UseEndMode.RELEASE;
                case "cancel" -> UseEndMode.CANCEL;
                case "hold" -> UseEndMode.HOLD;
                default -> null;
            };
        }
        Object cancelOnEnd = rawExtras.get("cancel_on_end");
        if (Boolean.TRUE.equals(cancelOnEnd)
            || (cancelOnEnd != null && "true".equalsIgnoreCase(String.valueOf(cancelOnEnd).trim()))) {
            return UseEndMode.CANCEL;
        }
        Object release = rawExtras.get("release");
        if (Boolean.FALSE.equals(release)
            || (release != null && "false".equalsIgnoreCase(String.valueOf(release).trim()))) {
            return UseEndMode.CANCEL;
        }
        return UseEndMode.RELEASE;
    }

    /**
     * Pure state transition for sustained item use.
     * Guarantees stop, target invalidation, hand/item switch, and explicit cancel end_mode
     * ALWAYS route to CANCEL (stopUsingItem) and NEVER accidentally trigger RELEASE (releaseUsingItem).
     */
    public static SustainedUseTickDecision evaluateSustainedUseTick(
        boolean stopped,
        boolean handOrItemChanged,
        boolean targetInvalidated,
        boolean currentlyUsingItem,
        @Nullable CompanionPlayer.ItemUseOutcome lastOutcome,
        long elapsedTicks,
        int targetUseTicks,
        @Nullable UseEndMode endMode
    ) {
        UseEndMode effectiveMode = endMode == null ? UseEndMode.RELEASE : endMode;
        if (stopped) {
            return new SustainedUseTickDecision(SustainedUseAction.CANCEL, "stopped");
        }
        if (targetInvalidated) {
            return new SustainedUseTickDecision(SustainedUseAction.CANCEL, "target_invalidated");
        }
        if (!currentlyUsingItem) {
            if (lastOutcome == CompanionPlayer.ItemUseOutcome.COMPLETED) {
                return new SustainedUseTickDecision(SustainedUseAction.NATURAL_COMPLETE, "natural_complete");
            }
            if (lastOutcome == CompanionPlayer.ItemUseOutcome.RELEASED) {
                return new SustainedUseTickDecision(SustainedUseAction.RELEASE, "already_released");
            }
            return new SustainedUseTickDecision(SustainedUseAction.INTERRUPTED, "interrupted_early");
        }
        if (handOrItemChanged) {
            return new SustainedUseTickDecision(SustainedUseAction.CANCEL, "hand_or_item_changed");
        }
        if (targetUseTicks > 0 && elapsedTicks < targetUseTicks) {
            return new SustainedUseTickDecision(SustainedUseAction.CONTINUE, "holding");
        }
        return switch (effectiveMode) {
            case CANCEL -> new SustainedUseTickDecision(SustainedUseAction.CANCEL, "cancel_on_end");
            case HOLD -> new SustainedUseTickDecision(SustainedUseAction.FINISH_HOLD, "keep_holding");
            case RELEASE -> new SustainedUseTickDecision(SustainedUseAction.RELEASE, "release_on_end");
        };
    }

    /**
     * Step types compatible with keeping an explicit cross-step held item use active.
     * All other step types (menus, containers, break/place/drop, combat, hotbar/equip changes)
     * must cancel the held use via stopUsingItem() rather than releasing or keeping it active.
     */
    public static boolean isStepCompatibleWithHeldUse(@Nullable String stepType) {
        return "move_to".equals(stepType)
            || "follow".equals(stepType)
            || "look_at".equals(stepType)
            || "use_item".equals(stepType);
    }

    /**
     * Checks whether an active held use matches a subsequent use_item step's job, hand,
     * main-hand hotbar slot, and item identity before reusing the original hold session.
     */
    public static boolean matchesHeldUseIdentity(
        @Nullable String heldJobId,
        @Nullable String currentJobId,
        InteractionHand heldHand,
        InteractionHand requestedHand,
        int heldHotbarSlot,
        int currentHotbarSlot,
        String heldItemId,
        @Nullable String currentItemId
    ) {
        if (heldJobId != null && currentJobId != null && !heldJobId.equals(currentJobId)) {
            return false;
        }
        if (heldHand != requestedHand) {
            return false;
        }
        if (heldHand == InteractionHand.MAIN_HAND && heldHotbarSlot != currentHotbarSlot) {
            return false;
        }
        return currentItemId != null && !currentItemId.isEmpty() && heldItemId.equals(currentItemId);
    }

    public static UseVerificationResult verifySustainedUseOutcome(
        SustainedUseAction terminalAction,
        boolean handChanged,
        boolean inventoryCountChanged,
        boolean foodOrSaturationIncreased,
        boolean healthOrEffectsChanged,
        boolean cooldownStarted,
        boolean projectileSpawned,
        boolean becameBlocking,
        boolean positionChanged,
        long elapsedTicks,
        int targetUseTicks,
        String reason
    ) {
        return verifySustainedUseOutcome(
            terminalAction, handChanged, inventoryCountChanged, foodOrSaturationIncreased,
            healthOrEffectsChanged, cooldownStarted, projectileSpawned, becameBlocking,
            positionChanged, elapsedTicks, targetUseTicks, reason, false
        );
    }

    public static UseVerificationResult verifySustainedUseOutcome(
        SustainedUseAction terminalAction,
        boolean handChanged,
        boolean inventoryCountChanged,
        boolean foodOrSaturationIncreased,
        boolean healthOrEffectsChanged,
        boolean cooldownStarted,
        boolean projectileSpawned,
        boolean becameBlocking,
        boolean positionChanged,
        long elapsedTicks,
        int targetUseTicks,
        String reason,
        boolean hitConfirmed
    ) {
        List<String> changes = new ArrayList<>(10);
        if (handChanged) changes.add("hand_changed");
        if (inventoryCountChanged) changes.add("inventory_changed");
        if (foodOrSaturationIncreased) changes.add("food_or_saturation");
        if (healthOrEffectsChanged) changes.add("health_or_effects");
        if (cooldownStarted) changes.add("cooldown_started");
        if (projectileSpawned) changes.add("projectile_launched");
        if (hitConfirmed) changes.add("hit_confirmed");
        if (positionChanged) changes.add("position_changed");
        boolean stateChanged = !changes.isEmpty();
        if (terminalAction == SustainedUseAction.RELEASE && projectileSpawned && !hitConfirmed) {
            changes.add("hit_not_observed");
        }
        if (becameBlocking) changes.add("blocking_active");
        String evidenceSuffix = changes.isEmpty() ? "no_state_change" : String.join(",", changes);

        return switch (terminalAction) {
            case NATURAL_COMPLETE -> stateChanged
                ? new UseVerificationResult(true, true, "natural_completed",
                    "Sustained use_item completed naturally (" + evidenceSuffix + ") after " + elapsedTicks + " ticks")
                : new UseVerificationResult(false, false, "natural_completed_no_effect",
                    "Sustained use_item ended naturally without observed state change after " + elapsedTicks + " ticks");
            case RELEASE -> {
                if (stateChanged) {
                    String tag = hitConfirmed
                        ? (projectileSpawned ? "released_projectile_hit" : "released_hit_confirmed")
                        : (projectileSpawned ? "released_projectile_launched" : "released_confirmed");
                    yield new UseVerificationResult(true, true, tag,
                        "Released use_item after " + elapsedTicks + " ticks (" + evidenceSuffix + ")");
                }
                if (becameBlocking) {
                    yield new UseVerificationResult(true, false, "released_after_blocking",
                        "Ended blocking posture after " + elapsedTicks + " ticks (blocking_active,no_damage_blocked)");
                }
                yield new UseVerificationResult(false, false, "released_no_effect",
                    "Released use_item after " + elapsedTicks + "/" + targetUseTicks + " ticks with no observed effect");
            }
            case CANCEL -> {
                if ("cancel_on_end".equals(reason)) {
                    yield new UseVerificationResult(true, stateChanged, "cancelled_on_end",
                        "Cancelled sustained use_item via stopUsingItem after " + elapsedTicks + " ticks (did not release; " + evidenceSuffix + ")");
                }
                yield new UseVerificationResult(false, false, "cancelled_" + reason,
                    "Cancelled sustained use_item via stopUsingItem (" + reason + "; did not release; " + evidenceSuffix + ")");
            }
            case FINISH_HOLD -> new UseVerificationResult(true, stateChanged,
                becameBlocking ? "holding_blocking" : "holding_active",
                "Sustained use_item kept active after " + elapsedTicks + " ticks (" + evidenceSuffix + ")");
            case INTERRUPTED -> new UseVerificationResult(false, false, "interrupted_early",
                "Sustained use_item interrupted early after " + elapsedTicks + "/" + targetUseTicks + " ticks (" + evidenceSuffix + ")");
            case CONTINUE -> new UseVerificationResult(false, false, "in_progress",
                "Sustained use_item still in progress");
        };
    }

    public static UseVerificationResult verifyEatOutcome(
        @Nullable CompanionPlayer.ItemUseOutcome lastOutcome,
        boolean instantUse,
        boolean stackConsumed,
        boolean foodIncreased,
        boolean saturationIncreased,
        boolean effectsOrPositionChanged
    ) {
        if (!instantUse && lastOutcome != CompanionPlayer.ItemUseOutcome.COMPLETED) {
            return new UseVerificationResult(false, false, "eat_interrupted_early",
                "Eating stopped early without natural completion (outcome=" + lastOutcome + ")");
        }
        List<String> changes = new ArrayList<>(4);
        if (stackConsumed) changes.add("stack_consumed");
        if (foodIncreased) changes.add("food_increased");
        if (saturationIncreased) changes.add("saturation_increased");
        if (effectsOrPositionChanged) changes.add("effects_or_position_changed");
        if (!changes.isEmpty()) {
            return new UseVerificationResult(true, true, "eat_confirmed",
                "Eat verified (" + String.join(",", changes) + ")");
        }
        return new UseVerificationResult(false, false, "eat_no_effect",
            "Eating ended without food/saturation gain or stack consumption");
    }

    public static boolean hasMeaningfulEffectChange(
        @Nullable Map<String, EffectSnapshot> before,
        @Nullable Map<String, EffectSnapshot> after,
        long elapsedTicks
    ) {
        Map<String, EffectSnapshot> prev = before == null ? Map.of() : before;
        Map<String, EffectSnapshot> next = after == null ? Map.of() : after;
        for (Map.Entry<String, EffectSnapshot> entry : next.entrySet()) {
            EffectSnapshot oldEff = prev.get(entry.getKey());
            EffectSnapshot newEff = entry.getValue();
            if (oldEff == null) {
                return true;
            }
            if (newEff.amplifier() > oldEff.amplifier() || newEff.duration() > oldEff.duration()) {
                return true;
            }
        }
        for (Map.Entry<String, EffectSnapshot> entry : prev.entrySet()) {
            if (!next.containsKey(entry.getKey()) && entry.getValue().duration() > elapsedTicks + 5L) {
                return true;
            }
        }
        return false;
    }

    /**
     * Strict entity target lock: once a UUID is locked or explicitly requested,
     * never fall back to entity_type search if that entity disappears.
     */
    public static TargetLockDecision resolveTargetLock(
        @Nullable UUID existingLockedUuid,
        @Nullable String requestedUuidRaw
    ) {
        if (existingLockedUuid != null) {
            return new TargetLockDecision(existingLockedUuid, false, false);
        }
        if (requestedUuidRaw != null && !requestedUuidRaw.isBlank()) {
            try {
                return new TargetLockDecision(UUID.fromString(requestedUuidRaw.trim()), false, false);
            } catch (IllegalArgumentException ignored) {
                return new TargetLockDecision(null, false, true);
            }
        }
        return new TargetLockDecision(null, true, false);
    }

    public static List<Vec3> buildEntityAimProbes(Vec3 eyePos, AABB box, double targetEyeY) {
        List<Vec3> probes = new ArrayList<>(5);
        Vec3 center = box.getCenter();
        double h = Math.max(0.05, box.maxY - box.minY);
        double eyeClampedY = Math.max(box.minY + h * 0.15, Math.min(targetEyeY, box.maxY - h * 0.15));
        addDistinctProbe(probes, new Vec3(center.x, eyeClampedY, center.z));
        addDistinctProbe(probes, center);

        double insetX = Math.min(0.05, (box.maxX - box.minX) * 0.1);
        double insetY = Math.min(0.05, h * 0.1);
        double insetZ = Math.min(0.05, (box.maxZ - box.minZ) * 0.1);
        AABB inset = box.deflate(insetX, insetY, insetZ);
        double cx = Math.max(inset.minX, Math.min(eyePos.x, inset.maxX));
        double cy = Math.max(inset.minY, Math.min(eyePos.y, inset.maxY));
        double cz = Math.max(inset.minZ, Math.min(eyePos.z, inset.maxZ));
        addDistinctProbe(probes, new Vec3(cx, cy, cz));

        addDistinctProbe(probes, new Vec3(center.x, box.maxY - Math.min(0.2, h * 0.2), center.z));
        addDistinctProbe(probes, new Vec3(center.x, box.minY + Math.min(0.25, h * 0.25), center.z));
        return probes;
    }

    private static void addDistinctProbe(List<Vec3> probes, Vec3 candidate) {
        for (Vec3 existing : probes) {
            if (existing.distanceToSqr(candidate) < 1e-4) {
                return;
            }
        }
        probes.add(candidate);
    }

    /**
     * Pure combat footwork during cooldown or aiming: follow drifting targets,
     * back off if crowded inside min sweet-spot, or strafe laterally while keeping aim independent.
     */
    public static CombatFootwork computeCombatFootwork(
        double compX, double compZ,
        double targetX, double targetZ,
        double targetVx, double targetVz,
        double boxDistance,
        double reach,
        boolean usingItem,
        int strafeSign
    ) {
        double dx = targetX - compX;
        double dz = targetZ - compZ;
        double horiz = Math.hypot(dx, dz);
        if (horiz < 1e-4) {
            return CombatFootwork.HOLD;
        }
        double ux = dx / horiz;
        double uz = dz / horiz;
        double clampedReach = Math.max(1.5, reach);
        double maxSweet = Math.max(1.6, clampedReach - 0.55);
        double minSweet = Math.min(1.25, maxSweet - 0.45);
        double speed = usingItem ? 0.09 : 0.16;
        double radialSpeed = targetVx * ux + targetVz * uz;

        if (boxDistance > maxSweet || (boxDistance > maxSweet - 0.35 && radialSpeed > 0.04)) {
            boolean sprint = !usingItem && boxDistance > maxSweet + 0.25;
            return new CombatFootwork(true, ux * speed, uz * speed, sprint, "follow");
        }
        if (boxDistance < minSweet) {
            return new CombatFootwork(true, -ux * (speed * 0.75), -uz * (speed * 0.75), false, "retreat");
        }
        if (strafeSign != 0) {
            double sign = strafeSign > 0 ? 1.0 : -1.0;
            double px = -uz * sign;
            double pz = ux * sign;
            return new CombatFootwork(true, px * (speed * 0.65), pz * (speed * 0.65), false, "strafe");
        }
        return CombatFootwork.HOLD;
    }

    /**
     * Pure melee attack outcome classifier separating killed/removed, confirmed health/absorption
     * damage, shield-blocked strikes, non-damaging contact, and missed/no-effect swings.
     */
    public static AttackOutcome classifyAttackOutcome(
        boolean isLivingTarget,
        boolean aliveBefore,
        boolean aliveAfter,
        boolean removedAfter,
        float healthBefore,
        float healthAfter,
        float absorptionBefore,
        float absorptionAfter,
        int hurtTimeBefore,
        int hurtTimeAfter,
        boolean wasBlockingBefore,
        boolean isBlockingAfter,
        boolean blockingItemDamaged,
        boolean targetVelocityChanged,
        boolean attackerVelocityChanged,
        boolean attributedToAttacker,
        String targetLabel
    ) {
        boolean removedOrKilled = removedAfter || (aliveBefore && !aliveAfter);
        float healthDelta = (isLivingTarget && !Float.isNaN(healthBefore) && !Float.isNaN(healthAfter))
            ? (healthAfter - healthBefore) : 0.0F;
        float absorptionDelta = (isLivingTarget && !Float.isNaN(absorptionBefore) && !Float.isNaN(absorptionAfter))
            ? (absorptionAfter - absorptionBefore) : 0.0F;
        boolean healthDropped = healthDelta < -1e-4F;
        boolean absorptionDropped = absorptionDelta < -1e-4F;
        boolean hurtTriggered = isLivingTarget && hurtTimeAfter > hurtTimeBefore;

        if (removedOrKilled) {
            List<String> tags = new ArrayList<>(4);
            tags.add("removed");
            if (healthDropped) tags.add("health_delta=" + String.format(Locale.ROOT, "%.2f", healthDelta));
            if (absorptionDropped) tags.add("absorption_delta=" + String.format(Locale.ROOT, "%.2f", absorptionDelta));
            if (attributedToAttacker) tags.add("attributed");
            return new AttackOutcome(Status.OK, AttackOutcomeKind.KILLED_OR_REMOVED, true,
                "Attack killed/removed (" + String.join(",", tags) + ") " + targetLabel);
        }

        if (healthDropped || absorptionDropped) {
            List<String> tags = new ArrayList<>(5);
            if (healthDropped) tags.add("health_delta=" + String.format(Locale.ROOT, "%.2f", healthDelta));
            if (absorptionDropped) tags.add("absorption_delta=" + String.format(Locale.ROOT, "%.2f", absorptionDelta));
            if (hurtTriggered) tags.add("hurt");
            if (targetVelocityChanged) tags.add("knockback");
            if (attributedToAttacker) tags.add("attributed");
            return new AttackOutcome(Status.OK, AttackOutcomeKind.DAMAGE_CONFIRMED, true,
                "Attack damage verified (" + String.join(",", tags) + ") on " + targetLabel);
        }

        if (isLivingTarget && wasBlockingBefore && !hurtTriggered) {
            List<String> tags = new ArrayList<>(3);
            tags.add("blocked_by_shield");
            if (blockingItemDamaged) tags.add("shield_damaged");
            if (!isBlockingAfter) tags.add("shield_disabled");
            if (attackerVelocityChanged || targetVelocityChanged) tags.add("shield_recoil");
            return new AttackOutcome(Status.FAILED, AttackOutcomeKind.BLOCKED_BY_SHIELD, false,
                "Attack issued but blocked (" + String.join(",", tags) + ") on " + targetLabel);
        }

        if (hurtTriggered || targetVelocityChanged) {
            if (!isLivingTarget) {
                return new AttackOutcome(Status.OK, AttackOutcomeKind.CONTACT_NO_DAMAGE, false,
                    "Attack contact verified (knockback) on " + targetLabel);
            }
            List<String> tags = new ArrayList<>(2);
            if (hurtTriggered) tags.add("hurt");
            if (targetVelocityChanged) tags.add("knockback");
            return new AttackOutcome(Status.FAILED, AttackOutcomeKind.CONTACT_NO_DAMAGE, false,
                "Attack contact without confirmed damage (" + String.join(",", tags) + ") on " + targetLabel);
        }

        return new AttackOutcome(Status.FAILED, AttackOutcomeKind.MISSED_OR_NO_EFFECT, false,
            "Attack issued with no hit or damage confirmed on " + targetLabel);
    }

    public static boolean isAttackTargetRefused(
        boolean isPlayer,
        boolean isBoundOwner,
        boolean isSelf,
        boolean allowAttackPlayers
    ) {
        if (isSelf || isBoundOwner) {
            return true;
        }
        return isPlayer && !allowAttackPlayers;
    }

    public static boolean shouldBlockCompanionDamage(
        boolean isVictimPlayer,
        boolean isVictimBoundOwner,
        boolean isVictimSelf,
        boolean inProtectedZone
    ) {
        return isAttackTargetRefused(isVictimPlayer, isVictimBoundOwner, isVictimSelf, false) || inProtectedZone;
    }

    public static boolean shouldBlockCompanionDamage(
        @Nullable CompanionPlayer companion,
        @Nullable Entity victim,
        @Nullable AccessPolicy accessPolicy,
        @Nullable ServerPlayer boundOwner
    ) {
        if (victim == null) {
            return false;
        }
        boolean isPlayer = victim instanceof Player;
        boolean isBoundOwner = boundOwner != null && boundOwner.getUUID().equals(victim.getUUID());
        boolean isSelf = companion != null && victim == companion;
        boolean inProtectedZone = accessPolicy != null
            && victim.level() instanceof ServerLevel serverLevel
            && accessPolicy.isBlockProtectedForModify(serverLevel, BlockPosDto.from(victim.blockPosition()));
        return shouldBlockCompanionDamage(isPlayer, isBoundOwner, isSelf, inProtectedZone);
    }

    public static boolean isAttackCooldownReady(float attackStrengthScale, float minScale) {
        return attackStrengthScale >= minScale;
    }

    public static boolean isTargetInvulnerableToMelee(int invulnerableTime) {
        return invulnerableTime > TARGET_IFRAME_THRESHOLD;
    }

    public static boolean isFoodUseful(boolean alwaysEdible, int foodLevel) {
        return alwaysEdible || foodLevel < 20;
    }

    public static boolean isSafeLandingClearance(
        boolean belowSolid,
        boolean belowHazard,
        boolean feetPassable,
        boolean feetHazard,
        boolean headPassable,
        boolean headHazard
    ) {
        return belowSolid && !belowHazard && feetPassable && !feetHazard && headPassable && !headHazard;
    }

    public static boolean isSafeBoatWaterLanding(
        boolean belowHazard,
        boolean feetIsWater,
        boolean belowIsWater,
        boolean feetPassable,
        boolean feetHazard,
        boolean headPassable,
        boolean headHazard
    ) {
        return (feetIsWater || belowIsWater)
            && !belowHazard
            && feetPassable && !feetHazard
            && headPassable && !headHazard;
    }

    public static boolean isHazardBlock(BlockState state) {
        return TerrainSnapshot.isHazardBlock(state);
    }

    public static String entityTypeIdOf(Entity entity) {
        if (entity == null) {
            return "";
        }
        ResourceLocation key = ForgeRegistries.ENTITY_TYPES.getKey(entity.getType());
        return key == null ? "" : key.toString();
    }

    public record FoodCandidate(
        int inventorySlot,
        boolean harmfulEffect,
        int nutrition,
        float saturationModifier,
        int slotPreference
    ) {
        public float effectiveScore() {
            return nutrition + nutrition * saturationModifier * 2.0F;
        }
    }

    /**
     * Pure testable food ranking: strictly prefers foods without harmful effects,
     * then higher nutrition + saturation score, then hand/hotbar/main slot order.
     */
    public static int selectBestFoodCandidateIndex(List<FoodCandidate> candidates) {
        return selectBestFoodCandidateIndex(candidates, false);
    }

    public static int selectBestFoodCandidateIndex(List<FoodCandidate> candidates, boolean preferHeldSlot) {
        if (candidates == null || candidates.isEmpty()) {
            return -1;
        }
        if (preferHeldSlot) {
            for (int i = 0; i < candidates.size(); i++) {
                if (candidates.get(i).slotPreference() == 0) {
                    return i;
                }
            }
        }
        int bestIdx = 0;
        FoodCandidate best = candidates.get(0);
        for (int i = 1; i < candidates.size(); i++) {
            FoodCandidate cur = candidates.get(i);
            if (compareFoodCandidates(cur, best) < 0) {
                best = cur;
                bestIdx = i;
            }
        }
        return bestIdx;
    }

    private static int compareFoodCandidates(FoodCandidate a, FoodCandidate b) {
        if (a.harmfulEffect() != b.harmfulEffect()) {
            return a.harmfulEffect() ? 1 : -1;
        }
        int scoreCmp = Float.compare(b.effectiveScore(), a.effectiveScore());
        if (scoreCmp != 0) {
            return scoreCmp;
        }
        int nutCmp = Integer.compare(b.nutrition(), a.nutrition());
        if (nutCmp != 0) {
            return nutCmp;
        }
        int prefCmp = Integer.compare(a.slotPreference(), b.slotPreference());
        if (prefCmp != 0) {
            return prefCmp;
        }
        return Integer.compare(a.inventorySlot(), b.inventorySlot());
    }

    private static boolean hasHarmfulEffect(@Nullable FoodProperties props) {
        if (props == null) {
            return false;
        }
        for (var pair : props.getEffects()) {
            var eff = pair.getFirst();
            float prob = pair.getSecond() == null ? 0.0F : pair.getSecond();
            if (prob > 0.0F && eff != null && eff.getEffect() != null
                && eff.getEffect().getCategory() == MobEffectCategory.HARMFUL) {
                return true;
            }
        }
        return false;
    }

    // --- Live entity & survival helpers ---

    @Nullable
    public static Entity resolveTargetEntity(
        ServerLevel level,
        CompanionPlayer companion,
        @Nullable String entityUuidRaw,
        @Nullable String entityTypeRaw,
        double searchRadius
    ) {
        if (level == null || companion == null) {
            return null;
        }
        if (entityUuidRaw != null && !entityUuidRaw.isBlank()) {
            try {
                UUID uuid = UUID.fromString(entityUuidRaw.trim());
                Entity e = level.getEntity(uuid);
                if (e != null && e.isAlive() && !e.isRemoved() && e != companion && level.hasChunkAt(e.blockPosition())) {
                    return e;
                }
                return null;
            } catch (IllegalArgumentException ignored) {
                return null;
            }
        }
        if (entityTypeRaw == null || entityTypeRaw.isBlank()) {
            return null;
        }
        String norm = entityTypeRaw.trim().toLowerCase(Locale.ROOT);
        if (!norm.contains(":")) {
            norm = "minecraft:" + norm;
        }
        double r = Math.max(1.0, Math.min(searchRadius > 0 ? searchRadius : DEFAULT_ENTITY_SEARCH_RADIUS, 24.0));
        AABB box = companion.getBoundingBox().inflate(r);
        List<Entity> candidates = level.getEntities(companion, box, e ->
            e.isAlive() && !e.isRemoved() && level.hasChunkAt(e.blockPosition())
        );
        Entity best = null;
        double bestDistSq = Double.POSITIVE_INFINITY;
        for (Entity e : candidates) {
            if (!norm.equals(entityTypeIdOf(e).toLowerCase(Locale.ROOT))) {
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

    public static EntityAimResolution resolveLiveEntityAim(
        ServerLevel level,
        CompanionPlayer companion,
        Entity target,
        double maxReach
    ) {
        Vec3 eye = companion.getEyePosition();
        AABB box = target.getBoundingBox();
        double boxDist = distanceEyeToBox(eye, box);
        boolean inReach = boxDist <= maxReach + 1e-4;
        List<Vec3> probes = buildEntityAimProbes(eye, box, target.getEyeY());
        boolean sawUnloaded = false;
        for (Vec3 probe : probes) {
            if (!TargetReachPolicy.isSegmentChunksLoaded(level, eye, probe)) {
                sawUnloaded = true;
                continue;
            }
            BlockHitResult hit = level.clip(new ClipContext(
                eye, probe, ClipContext.Block.COLLIDER, ClipContext.Fluid.NONE, companion
            ));
            boolean clear = hit.getType() == HitResult.Type.MISS
                || eye.distanceToSqr(hit.getLocation()) >= eye.distanceToSqr(probe) - 1e-3;
            if (clear) {
                String reason = inReach ? "" : "Target entity out of reach ("
                    + String.format(Locale.ROOT, "%.2f", boxDist) + " > " + String.format(Locale.ROOT, "%.2f", maxReach) + ")";
                return new EntityAimResolution(inReach, true, boxDist, probe, reason);
            }
        }
        String reason = sawUnloaded
            ? "Line of sight to target entity crosses unloaded chunk"
            : "No line of sight to target entity";
        return new EntityAimResolution(inReach, false, boxDist, box.getCenter(), reason);
    }

    public static boolean isAimedAtEntity(
        CompanionPlayer companion,
        Entity target,
        @Nullable Vec3 aimPoint,
        double reach
    ) {
        Vec3 point = aimPoint != null ? aimPoint : target.getBoundingBox().getCenter();
        if (companion.isFacingWithin(point, CompanionPlayer.FACING_SNAP_DEG)) {
            return true;
        }
        Vec3 eye = companion.getEyePosition();
        Vec3 rayEnd = eye.add(companion.getLookAngle().scale(Math.max(1.0, reach) + 0.75));
        return target.getBoundingBox().inflate(0.15).clip(eye, rayEnd).isPresent();
    }

    public static EntityAimCheckResult checkAttackPreconditionsDetailed(
        ServerLevel level,
        CompanionPlayer companion,
        AccessPolicy accessPolicy,
        @Nullable ServerPlayer boundOwner,
        @Nullable String entityUuid,
        @Nullable String entityType,
        double maxReach
    ) {
        Entity target = resolveTargetEntity(level, companion, entityUuid, entityType, DEFAULT_ENTITY_SEARCH_RADIUS);
        if (target == null) {
            return new EntityAimCheckResult(Status.FAILED, "Target entity not found or unloaded", null, null);
        }
        boolean isPlayer = target instanceof Player;
        boolean isBoundOwner = boundOwner != null && boundOwner.getUUID().equals(target.getUUID());
        boolean isSelf = target == companion;
        if (isAttackTargetRefused(isPlayer, isBoundOwner, isSelf, false)) {
            return new EntityAimCheckResult(Status.PROTECTION_DENIED,
                "Refusing to attack " + (isBoundOwner ? "bound owner" : (isSelf ? "self" : "player entity")), null, null);
        }
        if (accessPolicy.isBlockProtectedForModify(level, BlockPosDto.from(target.blockPosition()))) {
            return new EntityAimCheckResult(Status.PROTECTION_DENIED,
                "Target entity stands inside protected zone at " + BlockPosDto.from(target.blockPosition()).key(), null, null);
        }
        double reach = Math.max(1.0, Math.min(maxReach > 0 ? maxReach : DEFAULT_ATTACK_REACH, MAX_ENTITY_REACH));
        EntityAimResolution aim = resolveLiveEntityAim(level, companion, target, reach);
        if (!aim.inReach()) {
            return new EntityAimCheckResult(Status.FAILED,
                "Target entity out of attack reach (" + String.format(Locale.ROOT, "%.2f", aim.distance())
                    + " > " + String.format(Locale.ROOT, "%.2f", reach) + ")", target, aim);
        }
        if (!aim.hasLineOfSight()) {
            return new EntityAimCheckResult(Status.FAILED, aim.failureReason(), target, aim);
        }
        if (!isAttackCooldownReady(companion.getAttackStrengthScale(0.5F), DEFAULT_MIN_ATTACK_SCALE)) {
            return new EntityAimCheckResult(Status.IN_PROGRESS, "Waiting for attack cooldown", target, aim);
        }
        if (target instanceof LivingEntity living && isTargetInvulnerableToMelee(living.invulnerableTime)) {
            return new EntityAimCheckResult(Status.IN_PROGRESS, "Waiting for target i-frames", target, aim);
        }
        return new EntityAimCheckResult(Status.OK, "", target, aim);
    }

    public static EntityCheckResult checkAttackPreconditions(
        ServerLevel level,
        CompanionPlayer companion,
        AccessPolicy accessPolicy,
        @Nullable ServerPlayer boundOwner,
        @Nullable String entityUuid,
        @Nullable String entityType,
        double maxReach
    ) {
        EntityAimCheckResult res = checkAttackPreconditionsDetailed(
            level, companion, accessPolicy, boundOwner, entityUuid, entityType, maxReach
        );
        return new EntityCheckResult(res.status(), res.detail(), res.ok() || res.status() == Status.IN_PROGRESS ? res.entity() : null);
    }

    public static AttackOutcome performAttackDetailed(
        CompanionPlayer companion,
        Entity target,
        @Nullable Vec3 aimPoint
    ) {
        boolean isLiving = target instanceof LivingEntity;
        LivingEntity living = isLiving ? (LivingEntity) target : null;
        boolean aliveBefore = target.isAlive();
        float healthBefore = living != null ? living.getHealth() : Float.NaN;
        float absorptionBefore = living != null ? living.getAbsorptionAmount() : Float.NaN;
        int hurtBefore = living != null ? living.hurtTime : 0;
        boolean wasBlockingBefore = living != null && living.isBlocking();
        ItemStack blockStackBefore = (living != null && living.isUsingItem()) ? living.getUseItem() : ItemStack.EMPTY;
        int blockDamageBefore = blockStackBefore.isEmpty() ? 0 : blockStackBefore.getDamageValue();
        int lastHurtByTsBefore = living != null ? living.getLastHurtByMobTimestamp() : -1;
        Vec3 targetVelBefore = target.getDeltaMovement();
        Vec3 attackerVelBefore = companion.getDeltaMovement();

        if (aimPoint != null) {
            companion.stepFacingToward(aimPoint, CompanionPlayer.FacingOwner.AIM);
        }
        companion.swing(InteractionHand.MAIN_HAND, true);
        companion.attack(target);
        companion.inventoryMenu.broadcastChanges();

        boolean aliveAfter = target.isAlive();
        boolean removedAfter = target.isRemoved();
        float healthAfter = living != null ? living.getHealth() : Float.NaN;
        float absorptionAfter = living != null ? living.getAbsorptionAmount() : Float.NaN;
        int hurtAfter = living != null ? living.hurtTime : 0;
        boolean isBlockingAfter = living != null && living.isBlocking();
        ItemStack blockStackAfter = (living != null && living.isUsingItem()) ? living.getUseItem() : ItemStack.EMPTY;
        boolean blockingItemDamaged = wasBlockingBefore && !blockStackBefore.isEmpty()
            && (blockStackAfter.isEmpty() || blockStackAfter.getDamageValue() > blockDamageBefore);
        boolean targetVelChanged = !target.getDeltaMovement().equals(targetVelBefore);
        boolean attackerVelChanged = !companion.getDeltaMovement().equals(attackerVelBefore);
        boolean attributed = living != null && living.getLastHurtByMob() == companion
            && (living.getLastHurtByMobTimestamp() != lastHurtByTsBefore || hurtAfter > hurtBefore || !aliveAfter || removedAfter);

        String targetLabel = entityTypeIdOf(target) + " (id=" + target.getId() + ")";
        return classifyAttackOutcome(
            isLiving,
            aliveBefore,
            aliveAfter,
            removedAfter,
            healthBefore,
            healthAfter,
            absorptionBefore,
            absorptionAfter,
            hurtBefore,
            hurtAfter,
            wasBlockingBefore,
            isBlockingAfter,
            blockingItemDamaged,
            targetVelChanged,
            attackerVelChanged,
            attributed,
            targetLabel
        );
    }

    public static ActionStatusResult performAttack(CompanionPlayer companion, Entity target) {
        AttackOutcome out = performAttackDetailed(companion, target, target.getBoundingBox().getCenter());
        return new ActionStatusResult(out.status(), out.detail());
    }

    public static EntityAimCheckResult checkUseEntityPreconditionsDetailed(
        ServerLevel level,
        CompanionPlayer companion,
        AccessPolicy accessPolicy,
        @Nullable String entityUuid,
        @Nullable String entityType,
        double maxReach,
        boolean requireMountable
    ) {
        Entity target = resolveTargetEntity(level, companion, entityUuid, entityType, DEFAULT_ENTITY_SEARCH_RADIUS);
        if (target == null) {
            return new EntityAimCheckResult(Status.FAILED, "Target entity not found or unloaded", null, null);
        }
        if (target == companion) {
            return new EntityAimCheckResult(Status.FAILED, "Cannot interact with self", null, null);
        }
        if (accessPolicy.isBlockProtectedForModify(level, BlockPosDto.from(target.blockPosition()))) {
            return new EntityAimCheckResult(Status.PROTECTION_DENIED,
                "Target entity stands inside protected zone at " + BlockPosDto.from(target.blockPosition()).key(), null, null);
        }
        double reach = Math.max(1.0, Math.min(maxReach > 0 ? maxReach : MAX_ENTITY_REACH, MAX_ENTITY_REACH));
        EntityAimResolution aim = resolveLiveEntityAim(level, companion, target, reach);
        if (!aim.inReach()) {
            return new EntityAimCheckResult(Status.FAILED,
                "Target entity out of reach (" + String.format(Locale.ROOT, "%.2f", aim.distance())
                    + " > " + String.format(Locale.ROOT, "%.2f", reach) + ")", target, aim);
        }
        if (!aim.hasLineOfSight()) {
            return new EntityAimCheckResult(Status.FAILED, aim.failureReason(), target, aim);
        }
        return new EntityAimCheckResult(Status.OK, "", target, aim);
    }

    public static EntityCheckResult checkUseEntityPreconditions(
        ServerLevel level,
        CompanionPlayer companion,
        AccessPolicy accessPolicy,
        @Nullable String entityUuid,
        @Nullable String entityType,
        double maxReach,
        boolean requireMountable
    ) {
        EntityAimCheckResult res = checkUseEntityPreconditionsDetailed(
            level, companion, accessPolicy, entityUuid, entityType, maxReach, requireMountable
        );
        return new EntityCheckResult(res.status(), res.detail(), res.ok() ? res.entity() : null);
    }

    public static EntityInteractResult performInteractEntityDetailed(
        CompanionPlayer companion,
        Entity target,
        InteractionHand hand,
        @Nullable Vec3 aimPoint
    ) {
        InteractionHand otherHand = hand == InteractionHand.MAIN_HAND ? InteractionHand.OFF_HAND : InteractionHand.MAIN_HAND;
        PacketEvidenceBus.SlotItemSnapshot handBefore = PacketEvidenceBus.captureItemStack(-1, companion.getItemInHand(hand));
        PacketEvidenceBus.SlotItemSnapshot otherHandBefore = PacketEvidenceBus.captureItemStack(-1, companion.getItemInHand(otherHand));
        Entity vehicleBefore = companion.getVehicle();
        AbstractContainerMenu menuBefore = companion.containerMenu;
        int containerIdBefore = menuBefore != null ? menuBefore.containerId : -1;
        int passengersBefore = target.getPassengers().size();
        boolean removedBefore = target.isRemoved();
        Pose poseBefore = target.getPose();

        if (aimPoint != null) {
            companion.stepFacingToward(aimPoint, CompanionPlayer.FacingOwner.AIM);
        }
        companion.swing(hand, true);
        Vec3 relHit = (aimPoint != null ? aimPoint : target.getBoundingBox().getCenter()).subtract(target.position());
        InteractionResult res = ForgeHooks.onInteractEntityAt(companion, target, relHit, hand);
        if (res == null) {
            res = target.interactAt(companion, relHit, hand);
        }
        if (res == InteractionResult.PASS) {
            res = companion.interactOn(target, hand);
        }
        companion.inventoryMenu.broadcastChanges();
        if (companion.containerMenu != null) {
            companion.containerMenu.broadcastChanges();
        }

        PacketEvidenceBus.SlotItemSnapshot handAfter = PacketEvidenceBus.captureItemStack(-1, companion.getItemInHand(hand));
        PacketEvidenceBus.SlotItemSnapshot otherHandAfter = PacketEvidenceBus.captureItemStack(-1, companion.getItemInHand(otherHand));
        boolean mountedChanged = companion.getVehicle() != vehicleBefore;
        boolean menuOpened = companion.containerMenu != null
            && companion.containerMenu != companion.inventoryMenu
            && (companion.containerMenu != menuBefore || companion.containerMenu.containerId != containerIdBefore);
        boolean handChanged = !handAfter.equals(handBefore) || !otherHandAfter.equals(otherHandBefore);
        boolean passengersChanged = target.getPassengers().size() != passengersBefore;
        boolean targetRemoved = target.isRemoved() && !removedBefore;
        boolean poseChanged = target.getPose() != poseBefore;
        boolean startedUsing = companion.isUsingItem();
        boolean consumed = res.consumesAction();
        boolean stateChanged = mountedChanged || menuOpened || handChanged || passengersChanged
            || targetRemoved || poseChanged || startedUsing;

        List<String> changes = new ArrayList<>(8);
        if (mountedChanged) changes.add(companion.getVehicle() != null ? "mounted" : "dismounted");
        if (menuOpened) changes.add("opened_menu");
        if (handChanged) changes.add("hand_changed");
        if (passengersChanged) changes.add("passengers_changed");
        if (targetRemoved) changes.add("target_removed");
        if (poseChanged) changes.add("pose_changed");
        if (startedUsing) changes.add("using_item");
        if (consumed) changes.add("consumed");

        if (!changes.isEmpty()) {
            return new EntityInteractResult(
                Status.OK, menuOpened, mountedChanged, handChanged, stateChanged,
                "interactOn verified (" + String.join(",", changes) + ") on " + entityTypeIdOf(target) + " (id=" + target.getId() + ")"
            );
        }
        return new EntityInteractResult(
            Status.FAILED, false, false, false, false,
            "interactOn caused no change on " + entityTypeIdOf(target) + " (" + res + ")"
        );
    }

    public static ActionStatusResult performInteractEntity(CompanionPlayer companion, Entity target, InteractionHand hand) {
        EntityInteractResult out = performInteractEntityDetailed(companion, target, hand, target.getBoundingBox().getCenter());
        return new ActionStatusResult(out.status(), out.detail());
    }

    public static ActionStatusResult performDismount(CompanionPlayer companion) {
        Entity vehicle = companion.getVehicle();
        if (vehicle == null) {
            return new ActionStatusResult(Status.OK, "Not riding any vehicle");
        }
        String vehicleId = entityTypeIdOf(vehicle);
        companion.stopRiding();
        if (companion.getVehicle() == null) {
            return new ActionStatusResult(Status.OK, "Dismount verified from " + vehicleId);
        }
        return new ActionStatusResult(Status.FAILED, "stopRiding did not dismount from " + vehicleId);
    }

    /**
     * Selects an eligible edible stack from hand, hotbar, or main inventory via genuine hotbar/SWAP actions.
     * Caller must verify !isStopped and empty cursor before invoking.
     */
    public static FoodSelectResult prepareEdibleHand(
        CompanionPlayer companion,
        InteractionHand preferredHand,
        @Nullable String itemId,
        @Nullable String itemTag
    ) {
        if (companion.containerMenu != companion.inventoryMenu) {
            if (!companion.containerMenu.getCarried().isEmpty()) {
                return new FoodSelectResult(Status.FAILED, "Cursor non-empty; cannot eat", preferredHand, -1, "minecraft:air", 0, false, 0);
            }
            companion.closeContainer();
        }
        String spec = (itemId != null && !itemId.isBlank()) ? itemId.trim()
            : ((itemTag != null && !itemTag.isBlank()) ? itemTag.trim() : null);

        var inv = companion.getInventory();
        List<FoodCandidate> candidates = new ArrayList<>();
        ItemStack current = companion.getItemInHand(preferredHand);
        if (isMatchingEdible(current, companion, spec)) {
            FoodProperties props = current.getFoodProperties(companion);
            int curSlot = preferredHand == InteractionHand.OFF_HAND ? -2 : inv.selected;
            candidates.add(new FoodCandidate(
                curSlot,
                hasHarmfulEffect(props),
                props != null ? props.getNutrition() : 0,
                props != null ? props.getSaturationModifier() : 0.0F,
                0
            ));
        }
        for (int hb = 0; hb < 9; hb++) {
            if (preferredHand == InteractionHand.MAIN_HAND && hb == inv.selected) continue;
            ItemStack st = inv.items.get(hb);
            if (isMatchingEdible(st, companion, spec)) {
                FoodProperties props = st.getFoodProperties(companion);
                candidates.add(new FoodCandidate(
                    hb,
                    hasHarmfulEffect(props),
                    props != null ? props.getNutrition() : 0,
                    props != null ? props.getSaturationModifier() : 0.0F,
                    1
                ));
            }
        }
        for (int slot = 9; slot < 36; slot++) {
            ItemStack st = inv.items.get(slot);
            if (isMatchingEdible(st, companion, spec)) {
                FoodProperties props = st.getFoodProperties(companion);
                candidates.add(new FoodCandidate(
                    slot,
                    hasHarmfulEffect(props),
                    props != null ? props.getNutrition() : 0,
                    props != null ? props.getSaturationModifier() : 0.0F,
                    2
                ));
            }
        }

        int winnerIdx = selectBestFoodCandidateIndex(candidates, preferredHand == InteractionHand.OFF_HAND);
        if (winnerIdx >= 0) {
            FoodCandidate winner = candidates.get(winnerIdx);
            if (winner.slotPreference() == 0) {
                return buildFoodResult(companion.getItemInHand(preferredHand), companion, preferredHand);
            }
            if (winner.slotPreference() == 1) {
                WorldInteractions.ActionResult sel = WorldInteractions.selectHotbar(companion, winner.inventorySlot());
                if (!sel.ok()) {
                    return new FoodSelectResult(Status.FAILED, sel.detail(), InteractionHand.MAIN_HAND, -1, "minecraft:air", 0, false, 0);
                }
                return buildFoodResult(companion.getMainHandItem(), companion, InteractionHand.MAIN_HAND);
            }
            int hotbar = inv.selected;
            companion.inventoryMenu.clicked(winner.inventorySlot(), hotbar, ClickType.SWAP, companion);
            companion.inventoryMenu.broadcastChanges();
            ItemStack swapped = companion.getMainHandItem();
            if (isMatchingEdible(swapped, companion, spec)) {
                return buildFoodResult(swapped, companion, InteractionHand.MAIN_HAND);
            }
        }

        return new FoodSelectResult(
            Status.INSUFFICIENT_STOCK,
            spec != null ? "No edible item matching " + spec + " in inventory" : "No edible food available in inventory (or hunger is full)",
            preferredHand, -1, "minecraft:air", 0, false, 0
        );
    }

    public static SleepStartResult startSleepInNearestOrTargetBed(
        ServerLevel level,
        CompanionPlayer companion,
        AccessPolicy accessPolicy,
        @Nullable BlockPosDto targetBedPos
    ) {
        return startSleepInNearestOrTargetBed(level, companion, accessPolicy, targetBedPos, null);
    }

    public static SleepStartResult startSleepInNearestOrTargetBed(
        ServerLevel level,
        CompanionPlayer companion,
        AccessPolicy accessPolicy,
        @Nullable BlockPosDto targetBedPos,
        @Nullable java.util.function.Consumer<BlockPosDto> onValidatedBeforeSleep
    ) {
        // NEVER modify GameRules.RULE_PLAYERS_SLEEPING_PERCENTAGE.
        BlockPos bedPos = targetBedPos != null
            ? targetBedPos.toBlockPos()
            : findNearbyBed(level, companion, accessPolicy, DEFAULT_BED_SEARCH_RADIUS);
        if (bedPos == null) {
            return new SleepStartResult(Status.FAILED, "No accessible bed found nearby", null);
        }
        if (!level.hasChunkAt(bedPos)) {
            return new SleepStartResult(Status.FAILED, "Bed chunk is unloaded", null);
        }
        BlockState state = level.getBlockState(bedPos);
        if (!(state.getBlock() instanceof BedBlock)) {
            return new SleepStartResult(Status.FAILED, "Block at " + BlockPosDto.from(bedPos).key() + " is not a bed", null);
        }
        BlockPos headPos = state.getValue(BedBlock.PART) == BedPart.HEAD
            ? bedPos
            : bedPos.relative(state.getValue(HorizontalDirectionalBlock.FACING));
        if (!level.hasChunkAt(headPos)) {
            return new SleepStartResult(Status.FAILED, "Bed head chunk is unloaded", null);
        }
        BlockPosDto headDto = BlockPosDto.from(headPos);
        if (accessPolicy.checkContainerAccess(level, BlockPosDto.from(bedPos)) != AccessPolicy.ContainerAccess.ALLOWED
            || accessPolicy.checkContainerAccess(level, headDto) != AccessPolicy.ContainerAccess.ALLOWED) {
            return new SleepStartResult(Status.PROTECTION_DENIED, "Bed at " + headDto.key() + " is protected", null);
        }
        double dist = headDto.distanceTo(companion.getX(), companion.getEyeY(), companion.getZ());
        if (dist > MAX_ENTITY_REACH) {
            return new SleepStartResult(Status.FAILED,
                "Bed out of reach (" + String.format("%.2f", dist) + " > 4.5)", headDto);
        }
        BlockState headState = level.getBlockState(headPos);
        if (!(headState.getBlock() instanceof BedBlock)) {
            return new SleepStartResult(Status.FAILED, "Bed head block missing at " + headDto.key(), headDto);
        }
        if (Boolean.TRUE.equals(headState.getValue(BedBlock.OCCUPIED))) {
            return new SleepStartResult(Status.FAILED, "Bed at " + headDto.key() + " is already occupied", headDto);
        }
        if (onValidatedBeforeSleep != null) {
            onValidatedBeforeSleep.accept(headDto);
        }
        Either<Player.BedSleepingProblem, Unit> res = companion.startSleepInBed(headPos);
        if (res.left().isPresent()) {
            return new SleepStartResult(Status.FAILED, "Cannot sleep: " + res.left().get().name(), headDto);
        }
        if (!companion.isSleeping()) {
            return new SleepStartResult(Status.FAILED, "startSleepInBed did not enter sleeping state at " + headDto.key(), headDto);
        }
        return new SleepStartResult(Status.OK, "Entered bed at " + headDto.key() + " (sleeping=true)", headDto);
    }

    @Nullable
    public static BlockPosDto findSafeDismountLanding(ServerLevel level, BlockPos vehiclePos) {
        return findSafeDismountLanding(level, vehiclePos, false);
    }

    @Nullable
    public static BlockPosDto findSafeDismountLanding(ServerLevel level, BlockPos vehiclePos, boolean allowWater) {
        if (level == null || vehiclePos == null) {
            return null;
        }
        int[][] offsets = {
            {1, 0}, {-1, 0}, {0, 1}, {0, -1},
            {1, 1}, {-1, 1}, {1, -1}, {-1, -1},
            {0, 0}
        };
        for (int dy : new int[]{0, 1, -1}) {
            for (int[] off : offsets) {
                BlockPos cand = vehiclePos.offset(off[0], dy, off[1]);
                if (!level.hasChunkAt(cand) || !level.hasChunkAt(cand.below()) || !level.hasChunkAt(cand.above())) {
                    continue;
                }
                BlockState below = level.getBlockState(cand.below());
                BlockState feet = level.getBlockState(cand);
                BlockState head = level.getBlockState(cand.above());
                boolean belowSolid = !below.getCollisionShape(level, cand.below()).isEmpty();
                boolean feetPassable = feet.getCollisionShape(level, cand).isEmpty();
                boolean headPassable = head.getCollisionShape(level, cand.above()).isEmpty();
                if (isSafeLandingClearance(
                    belowSolid, isHazardBlock(below),
                    feetPassable, isHazardBlock(feet),
                    headPassable, isHazardBlock(head)
                )) {
                    return BlockPosDto.from(cand);
                }
            }
        }
        if (allowWater) {
            for (int dy : new int[]{0, 1, -1}) {
                for (int[] off : offsets) {
                    BlockPos cand = vehiclePos.offset(off[0], dy, off[1]);
                    if (!level.hasChunkAt(cand) || !level.hasChunkAt(cand.below()) || !level.hasChunkAt(cand.above())) {
                        continue;
                    }
                    BlockState below = level.getBlockState(cand.below());
                    BlockState feet = level.getBlockState(cand);
                    BlockState head = level.getBlockState(cand.above());
                    boolean feetPassable = feet.getCollisionShape(level, cand).isEmpty();
                    boolean headPassable = head.getCollisionShape(level, cand.above()).isEmpty();
                    if (isSafeBoatWaterLanding(
                        isHazardBlock(below),
                        feet.getFluidState().is(FluidTags.WATER),
                        below.getFluidState().is(FluidTags.WATER),
                        feetPassable, isHazardBlock(feet),
                        headPassable, isHazardBlock(head)
                    )) {
                        return BlockPosDto.from(cand);
                    }
                }
            }
        }
        return null;
    }

    @Nullable
    private static BlockPos findNearbyBed(
        ServerLevel level,
        CompanionPlayer companion,
        AccessPolicy accessPolicy,
        int radius
    ) {
        BlockPos origin = companion.blockPosition();
        int r = Math.max(1, Math.min(radius, 8));
        int minY = Math.max(level.getMinBuildHeight(), origin.getY() - 2);
        int maxY = Math.min(level.getMaxBuildHeight() - 1, origin.getY() + 2);
        BlockPos best = null;
        double bestDistSq = Double.POSITIVE_INFINITY;
        BlockPos.MutableBlockPos cursor = new BlockPos.MutableBlockPos();
        for (int x = origin.getX() - r; x <= origin.getX() + r; x++) {
            int cx = x >> 4;
            for (int z = origin.getZ() - r; z <= origin.getZ() + r; z++) {
                int cz = z >> 4;
                if (!level.getChunkSource().hasChunk(cx, cz)) continue;
                LevelChunk chunk = level.getChunkSource().getChunkNow(cx, cz);
                if (chunk == null) continue;
                for (int y = minY; y <= maxY; y++) {
                    cursor.set(x, y, z);
                    BlockState st = chunk.getBlockState(cursor);
                    if (!(st.getBlock() instanceof BedBlock)) continue;
                    BlockPosDto dto = BlockPosDto.from(cursor);
                    if (accessPolicy.checkContainerAccess(level, dto) != AccessPolicy.ContainerAccess.ALLOWED) continue;
                    double d = cursor.distSqr(origin);
                    if (d < bestDistSq) {
                        bestDistSq = d;
                        best = cursor.immutable();
                    }
                }
            }
        }
        return best;
    }

    private static boolean isMatchingEdible(ItemStack stack, CompanionPlayer companion, @Nullable String spec) {
        if (stack == null || stack.isEmpty() || !stack.isEdible()) {
            return false;
        }
        FoodProperties props = stack.getFoodProperties(companion);
        boolean always = props != null && props.canAlwaysEat();
        if (!companion.canEat(always) || !isFoodUseful(always, companion.getFoodData().getFoodLevel())) {
            return false;
        }
        if (spec == null) {
            return true;
        }
        String id = PacketEvidenceBus.itemIdOf(stack);
        if (ItemMatcher.isTagSpec(spec)) {
            Set<String> tags = new HashSet<>();
            stack.getTags().forEach(tk -> tags.add(tk.location().toString()));
            return ItemMatcher.matches(spec, id, Map.of(id, tags));
        }
        return ItemMatcher.matches(spec, id, Map.of());
    }

    private static FoodSelectResult buildFoodResult(ItemStack stack, CompanionPlayer companion, InteractionHand hand) {
        int menuSlot = (hand == InteractionHand.OFF_HAND) ? 45 : (36 + companion.getInventory().selected);
        FoodProperties props = stack.getFoodProperties(companion);
        boolean always = props != null && props.canAlwaysEat();
        return new FoodSelectResult(
            Status.OK, "", hand, menuSlot,
            PacketEvidenceBus.itemIdOf(stack), stack.getCount(), always, stack.getUseDuration()
        );
    }

    private static double distanceEyeToBox(Vec3 eye, AABB box) {
        double cx = Math.max(box.minX, Math.min(eye.x, box.maxX));
        double cy = Math.max(box.minY, Math.min(eye.y, box.maxY));
        double cz = Math.max(box.minZ, Math.min(eye.z, box.maxZ));
        return eye.distanceTo(new Vec3(cx, cy, cz));
    }
}
