package io.github.zhangshaozaici.geminiovo.companion;

import com.mojang.authlib.GameProfile;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.util.Mth;
import net.minecraft.world.InteractionHand;
import net.minecraft.world.damagesource.DamageSource;
import net.minecraft.world.entity.Entity;
import net.minecraft.world.entity.MoverType;
import net.minecraft.world.entity.item.ItemEntity;
import net.minecraft.world.entity.vehicle.Boat;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.phys.AABB;
import net.minecraft.world.phys.Vec3;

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
        DROP
    }

    public static final float MAX_YAW_STEP_DEG = 40.0F;
    public static final float MAX_PITCH_STEP_DEG = 30.0F;
    public static final float FACING_SNAP_DEG = 5.0F;

    private final LifecycleHooks hooks;
    private final Set<UUID> ignoredDeliveryPickupEntities = new HashSet<>();

    // Local movement intent applied on each server tick
    private double desiredVelX = 0.0;
    private double desiredVelZ = 0.0;
    private double trackedVy = 0.0;
    private boolean grounded = true;
    private boolean wantsJump = false;
    private boolean wantsSneak = false;
    private boolean wantsClimbUp = false;
    private boolean wantsClimbDown = false;
    private boolean wantsSwimUp = false;
    private boolean hasMovementInput = false;
    private FacingOwner lastFacingOwner = FacingOwner.NONE;
    private int lastFacingTickCount = Integer.MIN_VALUE;
    private boolean suppressTravelWalkAnim = false;

    // Sustained item use intent (vanilla updatingUsingItem runs inside doTick -> Player.tick)
    private boolean sustainedUseActive = false;
    private int sustainedUseTicksRemaining = 0;
    private boolean releaseWhenTicksElapsed = false;
    private ItemUseOutcome lastItemUseOutcome = ItemUseOutcome.NONE;

    // Mounted steering/braking intent
    private boolean hasMountedInput = false;
    private float mountedForward = 0.0F;
    private float mountedStrafe = 0.0F;
    private boolean mountedSteerLeft = false;
    private boolean mountedSteerRight = false;
    private boolean mountedJump = false;
    private boolean mountedBrake = false;

    public CompanionPlayer(MinecraftServer server, ServerLevel level, GameProfile profile, LifecycleHooks hooks) {
        super(server, level, profile);
        this.hooks = hooks;
        this.setMaxUpStep(0.6F);
    }

    public boolean isGrounded() {
        return grounded;
    }

    public void setSwimUp(boolean swimUp) {
        this.wantsSwimUp = swimUp;
    }

    public boolean isSwimUpRequested() {
        return this.wantsSwimUp;
    }

    public boolean startSustainedItemUse(InteractionHand hand, int maxUseTicks, boolean releaseOnTimeout) {
        this.startUsingItem(hand);
        if (!this.isUsingItem()) {
            this.sustainedUseActive = false;
            this.sustainedUseTicksRemaining = 0;
            this.releaseWhenTicksElapsed = false;
            return false;
        }
        this.sustainedUseActive = true;
        this.sustainedUseTicksRemaining = Math.max(0, maxUseTicks);
        this.releaseWhenTicksElapsed = releaseOnTimeout && maxUseTicks > 0;
        this.lastItemUseOutcome = ItemUseOutcome.IN_PROGRESS;
        return true;
    }

    public boolean isSustainedItemUseActive() {
        return sustainedUseActive;
    }

    public int getSustainedUseTicksRemaining() {
        return sustainedUseTicksRemaining;
    }

    public ItemUseOutcome getLastItemUseOutcome() {
        return lastItemUseOutcome;
    }

    public void clearSustainedItemUse() {
        boolean wasActive = this.sustainedUseActive || this.isUsingItem();
        this.sustainedUseActive = false;
        this.sustainedUseTicksRemaining = 0;
        this.releaseWhenTicksElapsed = false;
        if (this.isUsingItem()) {
            this.stopUsingItem();
        }
        if (wasActive && this.lastItemUseOutcome == ItemUseOutcome.IN_PROGRESS) {
            this.lastItemUseOutcome = ItemUseOutcome.CANCELLED;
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
            this.setJumping(false);
            if (vehicle instanceof Boat boat) {
                boat.setInput(false, false, false, false);
            }
            return;
        }
        this.zza = mountedForward;
        this.xxa = mountedStrafe;
        this.setJumping(mountedJump);
        if (vehicle instanceof Boat boat) {
            boat.setInput(mountedSteerLeft, mountedSteerRight, mountedForward > 0.05F, mountedForward < -0.05F);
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
        this.xxa = 0.0F;
        this.zza = 0.0F;
        this.yya = 0.0F;
        this.setJumping(false);
        if (this.getVehicle() instanceof Boat boat) {
            boat.setInput(false, false, false, false);
        }
    }

    public static float stepYawToward(float currentYaw, float targetYaw, float maxStepDeg) {
        float cur = Mth.wrapDegrees(currentYaw);
        float tgt = Mth.wrapDegrees(targetYaw);
        float delta = Mth.wrapDegrees(tgt - cur);
        float stepLimit = Math.max(0.0F, maxStepDeg);
        if (Math.abs(delta) <= stepLimit) {
            return tgt;
        }
        return Mth.wrapDegrees(cur + Math.copySign(stepLimit, delta));
    }

    public static float stepPitchToward(float currentPitch, float targetPitch, float maxStepDeg) {
        float cur = Mth.clamp(currentPitch, -90.0F, 90.0F);
        float tgt = Mth.clamp(targetPitch, -90.0F, 90.0F);
        float delta = tgt - cur;
        float stepLimit = Math.max(0.0F, maxStepDeg);
        if (Math.abs(delta) <= stepLimit) {
            return tgt;
        }
        return Mth.clamp(cur + Math.copySign(stepLimit, delta), -90.0F, 90.0F);
    }

    public static float[] anglesToward(Vec3 eyePos, Vec3 targetPos) {
        double dx = targetPos.x - eyePos.x;
        double dy = targetPos.y - eyePos.y;
        double dz = targetPos.z - eyePos.z;
        double horiz = Math.hypot(dx, dz);
        float yaw = Mth.wrapDegrees((float) (Math.atan2(dz, dx) * (180.0 / Math.PI)) - 90.0F);
        float pitch = Mth.clamp((float) (-(Math.atan2(dy, Math.max(0.01, horiz)) * (180.0 / Math.PI))), -90.0F, 90.0F);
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
        float yawDiff = Math.abs(Mth.wrapDegrees(targetYaw - currentYaw));
        float pitchDiff = Math.abs(Mth.clamp(targetPitch, -90.0F, 90.0F) - Mth.clamp(currentPitch, -90.0F, 90.0F));
        return yawDiff <= tol && pitchDiff <= tol;
    }

    public static float computeGaitDisplacement(double actualDx, double actualDz) {
        double horiz = Math.hypot(actualDx, actualDz);
        return horiz < 1.0e-4 ? 0.0F : (float) horiz;
    }

    public FacingOwner getLastFacingOwner() {
        return lastFacingOwner == null ? FacingOwner.NONE : lastFacingOwner;
    }

    public void clearFacingOwner() {
        this.lastFacingOwner = FacingOwner.NONE;
        this.lastFacingTickCount = Integer.MIN_VALUE;
    }

    private boolean isAimFacingActiveThisTick() {
        return getLastFacingOwner() == FacingOwner.AIM && this.lastFacingTickCount == this.tickCount;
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
        FacingOwner effectiveOwner = owner == null ? FacingOwner.AIM : owner;
        if (effectiveOwner == FacingOwner.MOVEMENT && isAimFacingActiveThisTick()) {
            return false;
        }
        float nextYaw = stepYawToward(this.getYRot(), targetYaw, MAX_YAW_STEP_DEG);
        float nextPitch = stepPitchToward(this.getXRot(), targetPitch, MAX_PITCH_STEP_DEG);
        float nextBodyYaw = stepYawToward(this.yBodyRot, nextYaw, MAX_YAW_STEP_DEG);
        this.setYRot(nextYaw);
        this.setYHeadRot(nextYaw);
        this.setYBodyRot(nextBodyYaw);
        this.setXRot(nextPitch);
        this.lastFacingOwner = effectiveOwner;
        this.lastFacingTickCount = this.tickCount;
        return isFacingAnglesWithin(nextYaw, nextPitch, targetYaw, targetPitch, FACING_SNAP_DEG);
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
        this.desiredVelX = vx;
        this.desiredVelZ = vz;
        this.wantsJump = jump;
        this.wantsSneak = sneak;
        this.wantsClimbUp = climbUp;
        this.wantsClimbDown = climbDown;
        this.wantsSwimUp = swimUp;
        this.hasMovementInput = true;
        this.setShiftKeyDown(sneak);
        this.setSprinting(sprinting && !sneak);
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
        if (!isAimFacingActiveThisTick()) {
            stepFacingToward(yaw, pitch, FacingOwner.MOVEMENT);
        }
    }

    /**
     * Releases autonomous horizontal and posture movement input without wiping vertical
     * gravity ({@code trackedVy}), knockback ({@code deltaMovement}), sustained item use,
     * mounted input, or active aim facing.
     */
    public void releaseAutonomousMovement() {
        this.desiredVelX = 0.0;
        this.desiredVelZ = 0.0;
        this.wantsJump = false;
        this.wantsSneak = false;
        this.wantsClimbUp = false;
        this.wantsClimbDown = false;
        this.wantsSwimUp = false;
        this.hasMovementInput = false;
        this.setShiftKeyDown(false);
        this.setSprinting(false);
        if (getLastFacingOwner() == FacingOwner.MOVEMENT) {
            clearFacingOwner();
        }
    }

    /**
     * Immediately halts all autonomous horizontal movement, sustained item use, and mounted
     * steering while preserving vertical gravity ({@code trackedVy}) and knockback velocity.
     */
    public void stopAllAutonomousInput() {
        releaseAutonomousMovement();
        clearMountedIntent();
        clearSustainedItemUse();
        clearFacingOwner();
    }

    public void clearMovementIntent() {
        stopAllAutonomousInput();
    }

    @Override
    protected void completeUsingItem() {
        super.completeUsingItem();
        this.sustainedUseActive = false;
        this.sustainedUseTicksRemaining = 0;
        this.releaseWhenTicksElapsed = false;
        this.lastItemUseOutcome = ItemUseOutcome.COMPLETED;
    }

    @Override
    public void releaseUsingItem() {
        super.releaseUsingItem();
        this.sustainedUseActive = false;
        this.sustainedUseTicksRemaining = 0;
        this.releaseWhenTicksElapsed = false;
        this.lastItemUseOutcome = ItemUseOutcome.RELEASED;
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
     * Applies single-gravity vanilla jump/walk/sprint physics using trackedVy so
     * ServerPlayer.doTick() never applies double gravity during 1-block step-ups.
     * Compatible with sleeping (no bed displacement), riding (vehicle input only),
     * and sustained item use countdowns (vanilla updatingUsingItem runs inside doTick()).
     */
    @Override
    public void calculateEntityAnimation(boolean includeHeight) {
        if (this.suppressTravelWalkAnim) {
            return;
        }
        super.calculateEntityAnimation(includeHeight);
    }

    void applyWalkGaitFromDisplacement(double actualDx, double actualDz) {
        float horizDisp = computeGaitDisplacement(actualDx, actualDz);
        this.updateWalkAnimation(horizDisp);
    }

    public void tickCompanionPhysics() {
        if (!this.isAlive() || this.isRemoved()) {
            return;
        }
        // Zero deltaMovement before doTick() so LivingEntity.travel() never double-integrates velocity or gravity
        this.setDeltaMovement(Vec3.ZERO);
        this.suppressTravelWalkAnim = true;
        try {
            this.doTick();
        } finally {
            this.suppressTravelWalkAnim = false;
        }

        // Advance sustained item use timeout (doTick() already called Player.tick() -> updatingUsingItem()).
        if (this.sustainedUseActive) {
            if (!this.isUsingItem()) {
                this.sustainedUseActive = false;
                this.sustainedUseTicksRemaining = 0;
                this.releaseWhenTicksElapsed = false;
            } else if (this.sustainedUseTicksRemaining > 0) {
                this.sustainedUseTicksRemaining--;
                if (this.sustainedUseTicksRemaining == 0 && this.releaseWhenTicksElapsed) {
                    this.releaseUsingItem();
                }
            }
        }

        // Sleep compatibility: keep sleeping companion stationary in bed without gravity or move().
        if (this.isSleeping()) {
            this.trackedVy = 0.0;
            this.wantsJump = false;
            this.grounded = true;
            this.setDeltaMovement(Vec3.ZERO);
            applyWalkGaitFromDisplacement(0.0, 0.0);
            return;
        }

        // Mounted compatibility: forward steering/braking to ridden vehicle without moving passenger directly.
        if (this.isPassenger()) {
            applyMountedIntent();
            this.trackedVy = 0.0;
            this.wantsJump = false;
            this.grounded = false;
            this.setDeltaMovement(Vec3.ZERO);
            applyWalkGaitFromDisplacement(0.0, 0.0);
            return;
        }
        if (this.hasMountedInput) {
            clearMountedIntent();
        }

        double vx = hasMovementInput ? desiredVelX : 0.0;
        double vz = hasMovementInput ? desiredVelZ : 0.0;
        if (Math.abs(vx) < 0.003) vx = 0.0;
        if (Math.abs(vz) < 0.003) vz = 0.0;

        boolean sneakActive = hasMovementInput && wantsSneak;
        this.setShiftKeyDown(sneakActive);

        boolean onLadder = this.onClimbable();
        boolean inWater = this.isInWater();
        double vy;

        if (onLadder) {
            if (hasMovementInput && wantsClimbUp) {
                vy = 0.14;
            } else if (hasMovementInput && wantsClimbDown) {
                vy = -0.15;
            } else if (hasMovementInput && wantsJump) {
                vy = 0.20;
            } else {
                // Hold steady on ladder without gravity fall-off
                vy = 0.0;
            }
            trackedVy = 0.0;
            double horiz = Math.hypot(vx, vz);
            double cap = (wantsClimbUp || wantsClimbDown) ? 0.15 : 0.215;
            if (horiz > cap) {
                double scale = cap / horiz;
                vx *= scale;
                vz *= scale;
            }
        } else if (inWater) {
            if (wantsSwimUp || (hasMovementInput && wantsJump)) {
                if (this.horizontalCollision) {
                    // Vanilla shore-exit boost when pressing against shoreline in water
                    trackedVy = 0.30;
                } else {
                    trackedVy = Math.min(0.18, trackedVy + 0.08);
                }
            } else {
                trackedVy = (trackedVy - 0.02) * 0.8;
                if (trackedVy < -0.15) {
                    trackedVy = -0.15;
                }
            }
            vy = trackedVy;
            double horiz = Math.hypot(vx, vz);
            if (horiz > 0.14 && !this.horizontalCollision) {
                double scale = 0.14 / horiz;
                vx *= scale;
                vz *= scale;
            }
        } else if (grounded) {
            if (wantsJump && !sneakActive) {
                trackedVy = 0.48;
                vy = trackedVy;
                grounded = false;
                this.setOnGround(false);
                this.causeFoodExhaustion(this.isSprinting() ? 0.2F : 0.05F);
            } else {
                // Probe solid ground every tick with -0.08 gravity (exact vanilla client behavior)
                trackedVy = 0.0;
                vy = -0.08;
            }
        } else {
            trackedVy = (trackedVy - 0.08) * 0.98;
            if (trackedVy < -3.0) trackedVy = -3.0;
            vy = trackedVy;
        }

        double beforeX = this.getX();
        double beforeY = this.getY();
        double beforeZ = this.getZ();
        Vec3 moveVec = new Vec3(vx, vy, vz);
        this.move(MoverType.SELF, moveVec);
        double actualDx = this.getX() - beforeX;
        double actualDy = this.getY() - beforeY;
        double actualDz = this.getZ() - beforeZ;
        applyWalkGaitFromDisplacement(actualDx, actualDz);

        if (vy < 0.0 && Math.abs(actualDy - vy) > 1e-4) {
            grounded = true;
            this.setOnGround(true);
            trackedVy = 0.0;
        } else if (vy > 0.0 && Math.abs(actualDy - vy) > 1e-4) {
            grounded = false;
            this.setOnGround(false);
            trackedVy = 0.0;
        } else {
            grounded = onLadder;
            this.setOnGround(false);
        }
        this.setDeltaMovement(Vec3.ZERO);

        // Reset one-shot jump flag after applying
        this.wantsJump = false;

        // Pickup nearby ground items (excluding items companion just dropped for delivery)
        if (this.isAlive() && this.tickCount % 2 == 0) {
            AABB box = this.getBoundingBox().inflate(1.0, 0.5, 1.0);
            List<Entity> nearby = this.level().getEntities(this, box);
            for (Entity ent : nearby) {
                if (ent instanceof ItemEntity itemEnt && !itemEnt.isRemoved()) {
                    if (!isIgnoringPickup(itemEnt.getUUID())) {
                        itemEnt.playerTouch(this);
                    }
                }
            }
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
        this.lastFacingOwner = FacingOwner.DROP;
        this.lastFacingTickCount = this.tickCount;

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
        this.trackedVy = 0.0;
        this.setDeltaMovement(Vec3.ZERO);
        this.stopAllAutonomousInput();
        super.die(cause);
        if (hooks != null) {
            hooks.onCompanionDied(this, cause);
        }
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
