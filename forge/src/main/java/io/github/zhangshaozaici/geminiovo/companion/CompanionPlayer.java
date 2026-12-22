package io.github.zhangshaozaici.geminiovo.companion;

import com.mojang.authlib.GameProfile;
import net.minecraft.server.MinecraftServer;
import net.minecraft.core.BlockPos;
import net.minecraft.core.Direction;
import net.minecraft.core.SectionPos;
import net.minecraft.tags.BlockTags;
import net.minecraft.tags.FluidTags;
import net.minecraft.util.Mth;
import net.minecraft.world.level.block.Blocks;
import net.minecraft.world.level.block.state.BlockState;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.InteractionHand;
import net.minecraft.world.damagesource.DamageSource;
import net.minecraft.world.entity.Entity;
import net.minecraft.world.entity.item.ItemEntity;
import net.minecraft.world.entity.vehicle.Boat;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.phys.Vec3;

import javax.annotation.Nullable;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.UUID;

/**
 * Genuine persistent survival ServerPlayer controlled by GeminiOVO.
 *
 * Unlike Forge's FakePlayer (which stubs tick/hurt/die as no-ops), CompanionPlayer
 * extends ServerPlayer directly so it obeys real survival health, hunger, damage,
 * death drops, respawn, sleep count, chunk loading, independent container menus,
 * and server-inbound sync packets.
 */
public final class CompanionPlayer extends ServerPlayer {
    public interface LifecycleHooks {
        void onCompanionHurt(CompanionPlayer player, DamageSource source, float amount);
        void onCompanionDied(CompanionPlayer player, DamageSource source);
    }

    public enum ItemUseOutcome {
        NONE,
        IN_PROGRESS,
        COMPLETED,
        RELEASED,
        CANCELLED
    }

    public enum FacingOwner {
        NONE,
        MOVEMENT,
        AIM,
        SELF_RESCUE,
        DROP,
        IDLE
    }

    public static int facingPriority(@Nullable FacingOwner owner) {
        return FacingArbitrator.priority(owner);
    }

    public record FacingStep(
        boolean applied,
        float yaw,
        float pitch,
        boolean withinSnap,
        FacingOwner owner
    ) {}

    /**
     * Unifies per-tick facing intent so multiple callers in the same tick never stack
     * extra angular rotation and higher-priority owners cleanly override lower ones:
     * SELF_RESCUE > AIM > MOVEMENT > DROP > IDLE.
     * Kept independent of outer CompanionPlayer static members so pure-JVM unit tests
     * do not trigger Entity/ServerPlayer class initialization.
     */
    public static final class FacingArbitrator {
        public static final float MAX_YAW_STEP_DEG = 22.0F;
        public static final float MAX_PITCH_STEP_DEG = 22.0F;
        public static final float FACING_DAMPING = 0.35F;
        public static final float FACING_SNAP_DEG = 5.0F;
        public static final float MIN_END_STEP_DEG = 8.0F;

        private int activeTick = Integer.MIN_VALUE;
        private float baseYaw = 0.0F;
        private float basePitch = 0.0F;
        private FacingOwner tickOwner = FacingOwner.NONE;
        private boolean appliedThisTick = false;
        private FacingOwner lastOwner = FacingOwner.NONE;
        private int lastTick = Integer.MIN_VALUE;

        public static int priority(@Nullable FacingOwner owner) {
            if (owner == null) {
                return 0;
            }
            return switch (owner) {
                case SELF_RESCUE -> 5;
                case AIM -> 4;
                case MOVEMENT -> 3;
                case DROP -> 2;
                case IDLE -> 1;
                case NONE -> 0;
            };
        }

        public static float wrapDegrees(float deg) {
            float f = deg % 360.0F;
            if (f >= 180.0F) {
                f -= 360.0F;
            }
            if (f < -180.0F) {
                f += 360.0F;
            }
            return f;
        }

        public static float clamp(float val, float min, float max) {
            return val < min ? min : (val > max ? max : val);
        }

        public static float stepYawToward(float currentYaw, float targetYaw, float maxStepDeg) {
            float cur = wrapDegrees(currentYaw);
            float tgt = wrapDegrees(targetYaw);
            float delta = wrapDegrees(tgt - cur);
            float stepLimit = Math.max(0.0F, maxStepDeg);
            if (Math.abs(delta) <= stepLimit) {
                return tgt;
            }
            return wrapDegrees(cur + Math.copySign(stepLimit, delta));
        }

        public static float stepPitchToward(float currentPitch, float targetPitch, float maxStepDeg) {
            float cur = clamp(currentPitch, -90.0F, 90.0F);
            float tgt = clamp(targetPitch, -90.0F, 90.0F);
            float delta = tgt - cur;
            float stepLimit = Math.max(0.0F, maxStepDeg);
            if (Math.abs(delta) <= stepLimit) {
                return tgt;
            }
            return clamp(cur + Math.copySign(stepLimit, delta), -90.0F, 90.0F);
        }

        public static float stepYawEased(float currentYaw, float targetYaw, float damping, float maxStepDeg) {
            float cur = wrapDegrees(currentYaw);
            float tgt = wrapDegrees(targetYaw);
            float delta = wrapDegrees(tgt - cur);
            if (Math.abs(delta) < 0.5F) {
                return tgt;
            }
            float stepLimit = Math.max(0.0F, maxStepDeg);
            float mag = Math.abs(delta * damping);
            if (damping >= FACING_DAMPING - 1e-4F && mag < MIN_END_STEP_DEG) {
                mag = Math.min(Math.abs(delta), Math.min(stepLimit, MIN_END_STEP_DEG));
            } else {
                mag = Math.min(mag, stepLimit);
            }
            if (mag >= Math.abs(delta)) {
                return tgt;
            }
            return wrapDegrees(cur + Math.copySign(mag, delta));
        }

        public static float stepPitchEased(float currentPitch, float targetPitch, float damping, float maxStepDeg) {
            float cur = clamp(currentPitch, -90.0F, 90.0F);
            float tgt = clamp(targetPitch, -90.0F, 90.0F);
            float delta = tgt - cur;
            if (Math.abs(delta) < 0.5F) {
                return tgt;
            }
            float stepLimit = Math.max(0.0F, maxStepDeg);
            float mag = Math.abs(delta * damping);
            if (damping >= FACING_DAMPING - 1e-4F && mag < MIN_END_STEP_DEG) {
                mag = Math.min(Math.abs(delta), Math.min(stepLimit, MIN_END_STEP_DEG));
            } else {
                mag = Math.min(mag, stepLimit);
            }
            if (mag >= Math.abs(delta)) {
                return tgt;
            }
            return clamp(cur + Math.copySign(mag, delta), -90.0F, 90.0F);
        }

        public static float[] anglesToward(Vec3 eyePos, Vec3 targetPos) {
            double dx = targetPos.x - eyePos.x;
            double dy = targetPos.y - eyePos.y;
            double dz = targetPos.z - eyePos.z;
            double horiz = Math.hypot(dx, dz);
            float yaw = wrapDegrees((float) (Math.atan2(dz, dx) * (180.0 / Math.PI)) - 90.0F);
            float pitch = clamp((float) (-(Math.atan2(dy, Math.max(1e-6, horiz)) * (180.0 / Math.PI))), -90.0F, 90.0F);
            return new float[]{yaw, pitch};
        }

        public static boolean isFacingAnglesWithin(
            float currentYaw,
            float currentPitch,
            float targetYaw,
            float targetPitch,
            float tolDeg
        ) {
            float tol = Math.max(0.0F, tolDeg);
            float yawDiff = Math.abs(wrapDegrees(targetYaw - currentYaw));
            float pitchDiff = Math.abs(clamp(targetPitch, -90.0F, 90.0F) - clamp(currentPitch, -90.0F, 90.0F));
            return yawDiff <= tol && pitchDiff <= tol;
        }

        public FacingStep step(
            int tickCount,
            float currentYaw,
            float currentPitch,
            float targetYaw,
            float targetPitch,
            @Nullable FacingOwner owner,
            float damping,
            float maxYawStepDeg,
            float maxPitchStepDeg
        ) {
            FacingOwner effectiveOwner = owner == null ? FacingOwner.AIM : owner;
            if (activeTick != tickCount) {
                activeTick = tickCount;
                baseYaw = wrapDegrees(currentYaw);
                basePitch = clamp(currentPitch, -90.0F, 90.0F);
                tickOwner = FacingOwner.NONE;
                appliedThisTick = false;
            }
            if (appliedThisTick && priority(effectiveOwner) < priority(tickOwner)) {
                return new FacingStep(
                    false,
                    currentYaw,
                    currentPitch,
                    isFacingAnglesWithin(currentYaw, currentPitch, targetYaw, targetPitch, FACING_SNAP_DEG),
                    tickOwner
                );
            }
            float nextYaw = stepYawEased(baseYaw, targetYaw, damping, maxYawStepDeg);
            float nextPitch = stepPitchEased(basePitch, targetPitch, damping, maxPitchStepDeg);
            tickOwner = effectiveOwner;
            appliedThisTick = true;
            lastOwner = effectiveOwner;
            lastTick = tickCount;
            return new FacingStep(
                true,
                nextYaw,
                nextPitch,
                isFacingAnglesWithin(nextYaw, nextPitch, targetYaw, targetPitch, FACING_SNAP_DEG),
                effectiveOwner
            );
        }

        public void recordDirect(int tickCount, float currentYaw, float currentPitch, FacingOwner owner) {
            FacingOwner effectiveOwner = owner == null ? FacingOwner.NONE : owner;
            if (activeTick != tickCount) {
                activeTick = tickCount;
                baseYaw = wrapDegrees(currentYaw);
                basePitch = clamp(currentPitch, -90.0F, 90.0F);
                tickOwner = FacingOwner.NONE;
                appliedThisTick = false;
            }
            if (!appliedThisTick || priority(effectiveOwner) >= priority(tickOwner)) {
                tickOwner = effectiveOwner;
                appliedThisTick = true;
                lastOwner = effectiveOwner;
                lastTick = tickCount;
            }
        }

        public FacingOwner getLastOwner() {
            return lastOwner == null ? FacingOwner.NONE : lastOwner;
        }

        public boolean hasActiveAtLeast(int tickCount, FacingOwner minOwner) {
            return appliedThisTick && activeTick == tickCount
                && priority(tickOwner) >= priority(minOwner);
        }

        public void clearMovementOwnerOnly() {
            if (getLastOwner() == FacingOwner.MOVEMENT || getLastOwner() == FacingOwner.IDLE) {
                lastOwner = FacingOwner.NONE;
                lastTick = Integer.MIN_VALUE;
            }
            if (tickOwner == FacingOwner.MOVEMENT || tickOwner == FacingOwner.IDLE) {
                tickOwner = FacingOwner.NONE;
                appliedThisTick = false;
            }
        }

        public void clearAll() {
            lastOwner = FacingOwner.NONE;
            lastTick = Integer.MIN_VALUE;
            tickOwner = FacingOwner.NONE;
            appliedThisTick = false;
        }
    }

    /**
     * Pure autonomous input state (movement, facing ownership, sustained item use)
     * so releaseAutonomousMovement() vs stopAllAutonomousInput() semantics stay exact and testable.
     */
    public static final class AutonomousInputState {
        double desiredVelX = 0.0;
        double desiredVelZ = 0.0;
        boolean wantsJump = false;
        boolean wantsSprinting = false;
        boolean wantsSneak = false;
        boolean wantsClimbUp = false;
        boolean wantsClimbDown = false;
        boolean wantsSwimUp = false;
        boolean hasMovementInput = false;
        final FacingArbitrator facing = new FacingArbitrator();

        boolean sustainedUseActive = false;
        int sustainedUseTicksRemaining = 0;
        boolean releaseWhenTicksElapsed = false;
        ItemUseOutcome lastItemUseOutcome = ItemUseOutcome.NONE;

        public void setMovementMotion(
            double vx,
            double vz,
            boolean jump,
            boolean sprinting,
            boolean sneak,
            boolean climbUp,
            boolean climbDown,
            boolean swimUp
        ) {
            this.desiredVelX = vx;
            this.desiredVelZ = vz;
            this.wantsJump = jump;
            this.wantsSprinting = sprinting && !sneak;
            this.wantsSneak = sneak;
            this.wantsClimbUp = climbUp;
            this.wantsClimbDown = climbDown;
            this.wantsSwimUp = swimUp;
            this.hasMovementInput = true;
        }

        public void beginSustainedUse(int maxUseTicks, boolean releaseOnTimeout) {
            this.sustainedUseActive = true;
            this.sustainedUseTicksRemaining = Math.max(0, maxUseTicks);
            this.releaseWhenTicksElapsed = releaseOnTimeout && maxUseTicks > 0;
            this.lastItemUseOutcome = ItemUseOutcome.IN_PROGRESS;
        }

        public void releaseAutonomousMovement() {
            this.desiredVelX = 0.0;
            this.desiredVelZ = 0.0;
            this.wantsJump = false;
            this.wantsSprinting = false;
            this.wantsSneak = false;
            this.wantsClimbUp = false;
            this.wantsClimbDown = false;
            this.wantsSwimUp = false;
            this.hasMovementInput = false;
            this.facing.clearMovementOwnerOnly();
        }

        public void stopAllAutonomousInput(boolean wasUsingItem) {
            releaseAutonomousMovement();
            boolean wasActive = this.sustainedUseActive || wasUsingItem;
            this.sustainedUseActive = false;
            this.sustainedUseTicksRemaining = 0;
            this.releaseWhenTicksElapsed = false;
            if (wasActive && this.lastItemUseOutcome == ItemUseOutcome.IN_PROGRESS) {
                this.lastItemUseOutcome = ItemUseOutcome.CANCELLED;
            }
            this.facing.clearAll();
        }

        public boolean hasMovementInput() { return hasMovementInput; }
        public boolean isSustainedUseActive() { return sustainedUseActive; }
        public ItemUseOutcome getLastItemUseOutcome() { return lastItemUseOutcome; }
        public FacingOwner getLastFacingOwner() { return facing.getLastOwner(); }
        public FacingArbitrator facing() { return facing; }

        public static boolean canSprintNow(boolean wantsSprinting, boolean usingItem, int foodLevel) {
            return wantsSprinting && !usingItem && foodLevel > 6;
        }

        public static float itemUseMoveScale(boolean usingItem, boolean isPassenger) {
            return (usingItem && !isPassenger) ? 0.2F : 1.0F;
        }

        public static boolean shouldApplyEdgeBrake(
            boolean onGround,
            boolean onLadder,
            boolean inWater,
            boolean inLava,
            boolean hasMovementInput,
            boolean wantsJump,
            boolean hasHorizontalMotion,
            boolean safeFootprint,
            boolean lethalOrDeepDropAhead
        ) {
            if (!onGround || onLadder || inWater || inLava || !hasHorizontalMotion) {
                return false;
            }
            if (!hasMovementInput) {
                return !safeFootprint;
            }
            return !wantsJump && lethalOrDeepDropAhead;
        }
    }

    public static final float MAX_YAW_STEP_DEG = FacingArbitrator.MAX_YAW_STEP_DEG;
    public static final float MAX_PITCH_STEP_DEG = FacingArbitrator.MAX_PITCH_STEP_DEG;
    public static final float FACING_DAMPING = FacingArbitrator.FACING_DAMPING;
    public static final float FACING_SNAP_DEG = FacingArbitrator.FACING_SNAP_DEG;

    private final LifecycleHooks hooks;
    private final Set<UUID> ignoredDeliveryPickupEntities = new HashSet<>();
    private final AutonomousInputState inputState = new AutonomousInputState();

    // Mounted steering/braking intent
    private boolean hasMountedInput = false;
    private float mountedForward = 0.0F;
    private float mountedStrafe = 0.0F;
    private boolean mountedSteerLeft = false;
    private boolean mountedSteerRight = false;
    private boolean mountedJump = false;
    private boolean mountedBrake = false;
    private float boatDeltaRotation = 0.0F;

    public CompanionPlayer(MinecraftServer server, ServerLevel level, GameProfile profile, LifecycleHooks hooks) {
        super(server, level, profile);
        this.hooks = hooks;
        this.setMaxUpStep(0.6F);
    }

    public boolean isGrounded() {
        return this.onGround();
    }

    public void enableAllSkinLayers() {
        this.getEntityData().set(DATA_PLAYER_MODE_CUSTOMISATION, (byte) 0x7F);
    }

    public void setSwimUp(boolean swimUp) {
        this.inputState.wantsSwimUp = swimUp;
    }

    public boolean isSwimUpRequested() {
        return this.inputState.wantsSwimUp;
    }

    public boolean startSustainedItemUse(InteractionHand hand, int maxUseTicks, boolean releaseOnTimeout) {
        this.startUsingItem(hand);
        if (!this.isUsingItem()) {
            this.inputState.sustainedUseActive = false;
            this.inputState.sustainedUseTicksRemaining = 0;
            this.inputState.releaseWhenTicksElapsed = false;
            return false;
        }
        this.inputState.beginSustainedUse(maxUseTicks, releaseOnTimeout);
        return true;
    }

    public boolean isSustainedItemUseActive() {
        return inputState.sustainedUseActive;
    }

    public int getSustainedUseTicksRemaining() {
        return inputState.sustainedUseTicksRemaining;
    }

    public ItemUseOutcome getLastItemUseOutcome() {
        return inputState.lastItemUseOutcome;
    }

    public void clearSustainedItemUse() {
        boolean wasActive = this.inputState.sustainedUseActive || this.isUsingItem();
        this.inputState.sustainedUseActive = false;
        this.inputState.sustainedUseTicksRemaining = 0;
        this.inputState.releaseWhenTicksElapsed = false;
        if (this.isUsingItem()) {
            this.stopUsingItem();
        }
        if (wasActive && this.inputState.lastItemUseOutcome == ItemUseOutcome.IN_PROGRESS) {
            this.inputState.lastItemUseOutcome = ItemUseOutcome.CANCELLED;
        }
    }

    public void setMountedIntent(
        float forward,
        float strafe,
        boolean steerLeft,
        boolean steerRight,
        boolean jump,
        boolean brake,
        float yaw
    ) {
        this.hasMountedInput = true;
        this.mountedBrake = brake;
        if (brake) {
            this.mountedForward = 0.0F;
            this.mountedStrafe = 0.0F;
            this.mountedSteerLeft = false;
            this.mountedSteerRight = false;
            this.mountedJump = false;
        } else {
            this.mountedForward = Math.max(-1.0F, Math.min(1.0F, forward));
            this.mountedStrafe = Math.max(-1.0F, Math.min(1.0F, strafe));
            this.mountedSteerLeft = steerLeft;
            this.mountedSteerRight = steerRight;
            this.mountedJump = jump;
        }
        this.stepFacingToward(yaw, this.getXRot(), FacingOwner.MOVEMENT);
    }

    public boolean hasMountedIntent() {
        return hasMountedInput;
    }

    public boolean isMountedBraking() {
        return hasMountedInput && mountedBrake;
    }

    private void applyMountedIntent() {
        Entity vehicle = this.getVehicle();
        if (vehicle == null) {
            clearMountedIntent();
            return;
        }
        if (!hasMountedInput || mountedBrake) {
            this.xxa = 0.0F;
            this.zza = 0.0F;
            this.yya = 0.0F;
            this.boatDeltaRotation = 0.0F;
            this.setJumping(false);
            if (vehicle instanceof Boat boat) {
                boat.setInput(false, false, false, false);
                boat.setPaddleState(false, false);
            }
            return;
        }
        this.zza = mountedForward;
        this.xxa = mountedStrafe;
        this.setJumping(mountedJump);
        if (vehicle instanceof Boat boat) {
            boolean forward = mountedForward > 0.05F;
            boolean backward = mountedForward < -0.05F;
            boat.setInput(mountedSteerLeft, mountedSteerRight, forward, backward);
            boat.setPaddleState(mountedSteerRight || forward, mountedSteerLeft || forward);
            this.boatDeltaRotation *= 0.9F;
            if (mountedSteerLeft) {
                this.boatDeltaRotation -= 1.0F;
            }
            if (mountedSteerRight) {
                this.boatDeltaRotation += 1.0F;
            }
            float thrust = 0.0F;
            if (mountedSteerRight != mountedSteerLeft && !forward && !backward) {
                thrust += 0.005F;
            }
            boat.setYRot(boat.getYRot() + this.boatDeltaRotation);
            if (forward) {
                thrust += 0.04F;
            }
            if (backward) {
                thrust -= 0.005F;
            }
            float rad = boat.getYRot() * ((float) Math.PI / 180.0F);
            boat.setDeltaMovement(boat.getDeltaMovement().add(Mth.sin(-rad) * thrust, 0.0, Mth.cos(rad) * thrust));
        }
        this.mountedJump = false;
    }

    private void clearMountedIntent() {
        this.hasMountedInput = false;
        this.mountedForward = 0.0F;
        this.mountedStrafe = 0.0F;
        this.mountedSteerLeft = false;
        this.mountedSteerRight = false;
        this.mountedJump = false;
        this.mountedBrake = false;
        this.boatDeltaRotation = 0.0F;
        this.xxa = 0.0F;
        this.zza = 0.0F;
        this.yya = 0.0F;
        this.setJumping(false);
        if (this.getVehicle() instanceof Boat boat) {
            boat.setInput(false, false, false, false);
            boat.setPaddleState(false, false);
        }
    }

    public static float stepYawToward(float currentYaw, float targetYaw, float maxStepDeg) {
        return FacingArbitrator.stepYawToward(currentYaw, targetYaw, maxStepDeg);
    }

    public static float stepPitchToward(float currentPitch, float targetPitch, float maxStepDeg) {
        return FacingArbitrator.stepPitchToward(currentPitch, targetPitch, maxStepDeg);
    }

    public static float stepYawEased(float currentYaw, float targetYaw, float damping, float maxStepDeg) {
        return FacingArbitrator.stepYawEased(currentYaw, targetYaw, damping, maxStepDeg);
    }

    public static float stepPitchEased(float currentPitch, float targetPitch, float damping, float maxStepDeg) {
        return FacingArbitrator.stepPitchEased(currentPitch, targetPitch, damping, maxStepDeg);
    }

    public static float[] anglesToward(Vec3 eyePos, Vec3 targetPos) {
        return FacingArbitrator.anglesToward(eyePos, targetPos);
    }

    public static boolean isFacingAnglesWithin(
        float currentYaw,
        float currentPitch,
        float targetYaw,
        float targetPitch,
        float tolDeg
    ) {
        return FacingArbitrator.isFacingAnglesWithin(currentYaw, currentPitch, targetYaw, targetPitch, tolDeg);
    }

    public FacingOwner getLastFacingOwner() {
        return inputState.getLastFacingOwner();
    }

    public void clearFacingOwner() {
        inputState.facing.clearAll();
    }

    public boolean stepFacingToward(Vec3 targetPos) {
        return stepFacingToward(targetPos, FacingOwner.AIM);
    }

    public boolean stepFacingToward(Vec3 targetPos, FacingOwner owner) {
        if (targetPos == null) {
            return false;
        }
        float[] angles = anglesToward(this.getEyePosition(), targetPos);
        return stepFacingToward(angles[0], angles[1], owner);
    }

    public boolean stepFacingToward(float targetYaw, float targetPitch) {
        return stepFacingToward(targetYaw, targetPitch, FacingOwner.AIM);
    }

    public boolean stepFacingToward(float targetYaw, float targetPitch, FacingOwner owner) {
        return stepFacingToward(targetYaw, targetPitch, owner, FACING_DAMPING, MAX_YAW_STEP_DEG, MAX_PITCH_STEP_DEG);
    }

    private boolean stepFacingToward(
        float targetYaw,
        float targetPitch,
        FacingOwner owner,
        float damping,
        float maxYawStepDeg,
        float maxPitchStepDeg
    ) {
        FacingStep step = inputState.facing.step(
            this.tickCount,
            this.getYRot(),
            this.getXRot(),
            targetYaw,
            targetPitch,
            owner,
            damping,
            maxYawStepDeg,
            maxPitchStepDeg
        );
        if (!step.applied()) {
            return step.withinSnap();
        }
        this.setYRot(step.yaw());
        this.setYHeadRot(step.yaw());
        this.setXRot(step.pitch());
        return step.withinSnap();
    }

    /**
     * When idle, smoothly glances toward nearby bound owner (10b) or nearest ItemEntity (6b),
     * and gently levels pitch toward 0.0F. Never preempts SELF_RESCUE, AIM, MOVEMENT, or DROP.
     */
    public void tickIdleLook(@javax.annotation.Nullable ServerPlayer boundOwner) {
        if (!this.isAlive() || this.isRemoved() || this.isSleeping()
            || this.inputState.hasMovementInput || this.hasMountedInput
            || this.inputState.facing.hasActiveAtLeast(this.tickCount, FacingOwner.DROP)) {
            return;
        }
        Vec3 target = null;
        if (boundOwner != null && !boundOwner.isRemoved() && boundOwner.level() == this.level()
            && boundOwner.distanceToSqr(this) <= 10.0 * 10.0) {
            target = boundOwner.getEyePosition();
        } else {
            List<ItemEntity> items = this.level().getEntitiesOfClass(
                ItemEntity.class,
                this.getBoundingBox().inflate(6.0),
                e -> e.isAlive() && !e.isRemoved() && !isIgnoringPickup(e.getUUID())
            );
            ItemEntity nearest = null;
            double bestDistSq = 6.0 * 6.0;
            for (ItemEntity item : items) {
                double d2 = item.distanceToSqr(this);
                if (d2 < bestDistSq) {
                    bestDistSq = d2;
                    nearest = item;
                }
            }
            if (nearest != null) {
                target = nearest.position().add(0.0, 0.25, 0.0);
            }
        }
        if (target != null) {
            float[] angles = anglesToward(this.getEyePosition(), target);
            stepFacingToward(angles[0], angles[1], FacingOwner.IDLE);
        } else {
            stepFacingToward(this.getYRot(), 0.0F, FacingOwner.IDLE, 0.2F, 6.0F, 6.0F);
        }
    }

    public boolean isFacingWithin(Vec3 targetPos, float tolDeg) {
        if (targetPos == null) {
            return false;
        }
        float[] angles = anglesToward(this.getEyePosition(), targetPos);
        return isFacingWithin(angles[0], angles[1], tolDeg);
    }

    public boolean isFacingWithin(float targetYaw, float targetPitch, float tolDeg) {
        return isFacingAnglesWithin(this.getYRot(), this.getXRot(), targetYaw, targetPitch, tolDeg);
    }

    public void setMovementMotion(
        double vx,
        double vz,
        boolean jump,
        boolean sprinting,
        boolean sneak,
        boolean climbUp,
        boolean climbDown,
        boolean swimUp
    ) {
        if (this.isPassenger() || this.hasMountedInput) {
            clearMountedIntent();
        }
        this.inputState.setMovementMotion(vx, vz, jump, sprinting, sneak, climbUp, climbDown, swimUp);
        this.setShiftKeyDown(sneak);
        this.setSprinting(AutonomousInputState.canSprintNow(
            this.inputState.wantsSprinting, this.isUsingItem(), this.getFoodData().getFoodLevel()
        ));
    }

    public void setMovementIntent(double vx, double vz, boolean jump, boolean sprinting, float yaw, float pitch) {
        setMovementIntent(vx, vz, jump, sprinting, false, false, false, false, yaw, pitch);
    }

    public void setMovementIntent(
        double vx,
        double vz,
        boolean jump,
        boolean sprinting,
        boolean sneak,
        boolean climbUp,
        boolean climbDown,
        boolean swimUp,
        float yaw,
        float pitch
    ) {
        setMovementMotion(vx, vz, jump, sprinting, sneak, climbUp, climbDown, swimUp);
        stepFacingToward(yaw, pitch, FacingOwner.MOVEMENT);
    }

    /**
     * Releases autonomous horizontal and posture movement input without wiping
     * {@code deltaMovement} (gravity, knockback, currents), sustained item use,
     * mounted input, or active aim facing.
     */
    public void releaseAutonomousMovement() {
        this.inputState.releaseAutonomousMovement();
        this.setShiftKeyDown(false);
        this.setSprinting(false);
    }

    /**
     * Immediately halts all autonomous horizontal movement, sustained item use, and mounted
     * steering while preserving {@code deltaMovement} (gravity and knockback velocity).
     */
    public void stopAllAutonomousInput() {
        boolean wasUsing = this.isUsingItem();
        this.inputState.stopAllAutonomousInput(wasUsing);
        this.setShiftKeyDown(false);
        this.setSprinting(false);
        clearMountedIntent();
        if (wasUsing) {
            this.stopUsingItem();
        }
    }

    public void clearMovementIntent() {
        stopAllAutonomousInput();
    }

    @Override
    protected void completeUsingItem() {
        super.completeUsingItem();
        this.inputState.sustainedUseActive = false;
        this.inputState.sustainedUseTicksRemaining = 0;
        this.inputState.releaseWhenTicksElapsed = false;
        this.inputState.lastItemUseOutcome = ItemUseOutcome.COMPLETED;
    }

    @Override
    public void releaseUsingItem() {
        super.releaseUsingItem();
        this.inputState.sustainedUseActive = false;
        this.inputState.sustainedUseTicksRemaining = 0;
        this.inputState.releaseWhenTicksElapsed = false;
        this.inputState.lastItemUseOutcome = ItemUseOutcome.RELEASED;
    }

    public void ignorePickupForDeliveryEntity(UUID itemEntityUuid) {
        if (itemEntityUuid != null) {
            ignoredDeliveryPickupEntities.add(itemEntityUuid);
        }
    }

    public boolean isIgnoringPickup(UUID itemEntityUuid) {
        return itemEntityUuid != null && ignoredDeliveryPickupEntities.contains(itemEntityUuid);
    }

    /**
     * Driven once per server tick by ServerRuntime.
     * Feeds local movement inputs (xxa/zza/jumping) into vanilla ServerPlayer.doTick() ->
     * Player.aiStep() -> LivingEntity.aiStep() -> Player.travel() -> LivingEntity.travel().
     * Bytecode-verified in MC 1.20.1: ServerPlayer does not override aiStep/travel/isEffectiveAi/
     * isControlledByLocalInstance, and Entity.isControlledByLocalInstance() returns true on the
     * server when unmounted, so vanilla physics, gravity, friction, knockback, explosions,
     * water currents, swimming pose, head-body turn lag, walkAnimation, and item touch() all run natively.
     */
    public void tickCompanionPhysics() {
        if (!this.isAlive() || this.isRemoved()) {
            return;
        }

        if (this.isSleeping()) {
            this.xxa = 0.0F;
            this.zza = 0.0F;
            this.yya = 0.0F;
            this.inputState.wantsJump = false;
            this.setJumping(false);
        } else if (this.isPassenger()) {
            applyMountedIntent();
            this.inputState.wantsJump = false;
        } else {
            if (this.hasMountedInput) {
                clearMountedIntent();
            }
            applyVanillaMovementInput();
        }

        this.doTick();
        SectionPos curSection = SectionPos.of(this);
        if (!curSection.equals(this.getLastSectionPos())) {
            this.serverLevel().getChunkSource().move(this);
        }
        this.inputState.wantsJump = false;

        // Advance sustained item use timeout (doTick() already called Player.tick() -> updatingUsingItem()).
        if (this.inputState.sustainedUseActive) {
            if (!this.isUsingItem()) {
                this.inputState.sustainedUseActive = false;
                this.inputState.sustainedUseTicksRemaining = 0;
                this.inputState.releaseWhenTicksElapsed = false;
            } else if (this.inputState.sustainedUseTicksRemaining > 0) {
                this.inputState.sustainedUseTicksRemaining--;
                if (this.inputState.sustainedUseTicksRemaining == 0 && this.inputState.releaseWhenTicksElapsed) {
                    this.releaseUsingItem();
                }
            }
        }
    }

    private static boolean isEdgeHazardState(BlockState state) {
        return state.getFluidState().is(FluidTags.LAVA) || state.is(BlockTags.FIRE)
            || state.is(Blocks.MAGMA_BLOCK) || state.is(Blocks.CACTUS) || state.is(Blocks.POWDER_SNOW)
            || state.is(Blocks.CAMPFIRE) || state.is(Blocks.SOUL_CAMPFIRE);
    }

    /** Check loaded support beneath the full player width, including half-height floors. */
    public boolean hasSafeFootprint(double x, double z) {
        double half = getBbWidth() * 0.5 - 0.01;
        for (int sx = -1; sx <= 1; sx += 2) for (int sz = -1; sz <= 1; sz += 2) {
            double cx = x + sx * half, cz = z + sz * half;
            BlockPos p = BlockPos.containing(cx, getY() + 0.55, cz);
            if (!level().hasChunkAt(p)) return false;
            boolean supported = false;
            for (int down = 0; down <= 2; down++, p = p.below()) {
                var state = level().getBlockState(p);
                if (isEdgeHazardState(state)) return false;
                var shape = state.getCollisionShape(level(), p);
                for (var box : shape.toAabbs()) {
                    double top = p.getY() + box.maxY;
                    if (top >= getY() - 0.65 && top <= getY() + 0.65
                        && cx >= p.getX() + box.minX && cx <= p.getX() + box.maxX
                        && cz >= p.getZ() + box.minZ && cz <= p.getZ() + box.maxZ) {
                        supported = true;
                        break;
                    }
                }
                if (supported) break;
            }
            if (!supported) return false;
        }
        return true;
    }

    /** True when projected footprint enters an unloaded cell, lethal hazard, or non-water drop >= 4 blocks. */
    public boolean hasLethalOrDeepDropAhead(double x, double z) {
        double half = getBbWidth() * 0.5 - 0.01;
        for (int sx = -1; sx <= 1; sx += 2) for (int sz = -1; sz <= 1; sz += 2) {
            double cx = x + sx * half, cz = z + sz * half;
            BlockPos p = BlockPos.containing(cx, getY() + 0.55, cz);
            boolean landed = false;
            for (int down = 0; down <= 4; down++, p = p.below()) {
                if (!level().hasChunkAt(p)) return true;
                var state = level().getBlockState(p);
                if (isEdgeHazardState(state)) return true;
                if (state.getFluidState().is(FluidTags.WATER)) {
                    landed = true;
                    break;
                }
                var shape = state.getCollisionShape(level(), p);
                if (!shape.isEmpty()) {
                    double top = p.getY() + shape.max(Direction.Axis.Y);
                    if (getY() - top < 4.0) {
                        landed = true;
                    }
                    break;
                }
            }
            if (!landed) return true;
        }
        return false;
    }

    private void applyVanillaMovementInput() {
        double vx = inputState.hasMovementInput ? inputState.desiredVelX : 0.0;
        double vz = inputState.hasMovementInput ? inputState.desiredVelZ : 0.0;
        double horiz = Math.hypot(vx, vz);
        boolean onLadder = this.onClimbable();
        boolean inWater = this.isInWater();
        boolean inLava = this.isInLava();
        Vec3 inertia = getDeltaMovement();
        boolean hasHorizMotion = horiz > 0.003 || inertia.horizontalDistanceSqr() > 0.0004;
        double projX = getX() + inertia.x + vx * 1.5;
        double projZ = getZ() + inertia.z + vz * 1.5;
        boolean evalEdge = onGround() && !onLadder && !inWater && !inLava && hasHorizMotion;
        boolean safeFootprint = !evalEdge || inputState.hasMovementInput || hasSafeFootprint(projX, projZ);
        boolean lethalOrDeep = evalEdge && inputState.hasMovementInput && !inputState.wantsJump
            && hasLethalOrDeepDropAhead(projX, projZ);
        boolean edgeBrake = AutonomousInputState.shouldApplyEdgeBrake(
            onGround(), onLadder, inWater, inLava,
            inputState.hasMovementInput, inputState.wantsJump, hasHorizMotion,
            safeFootprint, lethalOrDeep
        );

        boolean usingItem = this.isUsingItem();
        int foodLevel = this.getFoodData().getFoodLevel();
        boolean canSprint = AutonomousInputState.canSprintNow(inputState.wantsSprinting, usingItem, foodLevel);
        float moveScale = AutonomousInputState.itemUseMoveScale(usingItem, this.isPassenger());

        this.yya = 0.0F;
        if (inputState.hasMovementInput && horiz > 0.003) {
            double yawRad = Math.toRadians(this.getYRot());
            double sin = Math.sin(yawRad);
            double cos = Math.cos(yawRad);
            double forward = -vx * sin + vz * cos;
            double left = vx * cos + vz * sin;
            boolean slowSneak = (inputState.wantsSneak || edgeBrake) && !onLadder && !inWater;
            float mag;
            if (slowSneak) {
                float scaled = (float) (horiz / 0.18);
                mag = (inputState.wantsSneak && !edgeBrake && horiz <= 0.12)
                    ? Math.min(1.0F, scaled)
                    : Math.min(0.3F, scaled);
            } else {
                mag = Math.min(1.0F, (float) (horiz / (canSprint ? 0.24 : 0.18)));
            }
            this.zza = (float) ((forward / horiz) * mag) * moveScale;
            this.xxa = (float) ((left / horiz) * mag) * moveScale;
        } else {
            this.zza = 0.0F;
            this.xxa = 0.0F;
        }

        if (onLadder) {
            this.setSprinting(false);
            Vec3 dm = this.getDeltaMovement();
            if (inputState.hasMovementInput && inputState.wantsClimbUp) {
                this.setShiftKeyDown(false);
                this.setJumping(true);
                if (dm.y < 0.14) {
                    this.setDeltaMovement(dm.x, 0.14, dm.z);
                }
            } else if (inputState.hasMovementInput && inputState.wantsClimbDown) {
                this.setShiftKeyDown(false);
                this.setJumping(false);
                if (dm.y > -0.15) {
                    this.setDeltaMovement(dm.x, -0.15, dm.z);
                }
            } else {
                // Hold steady on ladder without sliding
                this.setShiftKeyDown(true);
                this.setJumping(false);
            }
        } else if (inWater) {
            boolean sneakActive = inputState.hasMovementInput && inputState.wantsSneak;
            boolean swimUpActive = inputState.wantsSwimUp || (inputState.hasMovementInput && inputState.wantsJump);
            this.setShiftKeyDown(sneakActive);
            this.setJumping(swimUpActive);
            if (sneakActive) {
                this.setDeltaMovement(this.getDeltaMovement().add(0.0, -0.04, 0.0));
            }
            boolean swimSprint = inputState.hasMovementInput && !sneakActive && !swimUpActive && this.zza > 0.1F
                && !usingItem && foodLevel > 6
                && (inputState.wantsSprinting || this.isUnderWater());
            this.setSprinting(swimSprint);
            if (this.isUnderWater() && swimSprint && !this.isSwimming()) {
                this.setSwimming(true);
            } else if (((!this.isUnderWater() && swimUpActive) || usingItem) && this.isSwimming()) {
                this.setSwimming(false);
            }
        } else {
            boolean sneakActive = edgeBrake || (inputState.hasMovementInput && inputState.wantsSneak);
            this.setShiftKeyDown(sneakActive);
            this.setJumping(inputState.hasMovementInput && inputState.wantsJump && !sneakActive);
            this.setSprinting(inputState.hasMovementInput && canSprint && !sneakActive && this.zza > 0.1F);
        }
    }

    /**
     * Throws a specific ItemStack toward a target world position using genuine ServerPlayer.drop().
     */
    public ItemEntity dropStackToward(ItemStack stack, Vec3 targetPos) {
        if (stack == null || stack.isEmpty()) return null;
        // Face target before dropping
        float[] dropAngles = anglesToward(this.getEyePosition(), new Vec3(targetPos.x, targetPos.y + 0.5, targetPos.z));
        this.setYRot(dropAngles[0]);
        this.setYHeadRot(dropAngles[0]);
        this.setYBodyRot(dropAngles[0]);
        this.setXRot(dropAngles[1]);
        this.inputState.facing.recordDirect(this.tickCount, dropAngles[0], dropAngles[1], FacingOwner.DROP);

        ItemEntity dropped = this.drop(stack, false, true);
        if (dropped != null) {
            ignorePickupForDeliveryEntity(dropped.getUUID());
            // Low pickup delay so bound owner receives naturally once near, while companion ignores its own drop
            dropped.setPickUpDelay(2);
            // Gentle toss directly toward target so it lands right beside owner
            Vec3 from = new Vec3(this.getX(), this.getY() + 1.0, this.getZ());
            Vec3 delta = targetPos.add(0, 0.3, 0).subtract(from);
            double dist = delta.length();
            if (dist > 0.1) {
                double speed = Math.min(0.35, Math.max(0.08, dist * 0.14));
                Vec3 vel = delta.normalize().scale(speed).add(0, 0.12, 0);
                dropped.setDeltaMovement(vel);
            }
        }
        return dropped;
    }

    @Override
    public boolean hurt(DamageSource source, float amount) {
        boolean damaged = super.hurt(source, amount);
        if (damaged && hooks != null) {
            hooks.onCompanionHurt(this, source, amount);
        }
        return damaged;
    }

    @Override
    public void die(DamageSource cause) {
        this.setDeltaMovement(Vec3.ZERO);
        this.stopAllAutonomousInput();
        super.die(cause);
        if (hooks != null) {
            hooks.onCompanionDied(this, cause);
        }
    }

    @Override
    public boolean isLocalPlayer() {
        return this.isPassenger();
    }

    @Override
    public boolean isSpectator() {
        return false;
    }

    @Override
    public boolean isCreative() {
        return false;
    }
}
