package io.github.zhangshaozaici.geminiovo.companion;

import com.mojang.authlib.GameProfile;
import net.minecraft.server.MinecraftServer;
import net.minecraft.core.BlockPos;
import net.minecraft.core.Direction;
import net.minecraft.core.SectionPos;
import net.minecraft.network.chat.Component;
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
import net.minecraft.world.inventory.AbstractContainerMenu;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.phys.Vec3;

import javax.annotation.Nullable;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.function.BooleanSupplier;
import java.util.function.Predicate;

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
        default void onCompanionNotice(Component message) {}
    }

    @Override
    public void displayClientMessage(Component message, boolean overlay) {
        if (hooks != null && server.isSameThread()) hooks.onCompanionNotice(message);
        super.displayClientMessage(message, overlay);
    }

    private record CursorReturn(AbstractContainerMenu menu, ItemStack carried, ItemStack expected,
                                BooleanSupplier authorized, Runnable settled) {}
    @Nullable private CursorReturn cursorReturn;

    /** Track one carried stack through vanilla removal, including a passive close between ticks. */
    public void watchCursorReturn(BooleanSupplier authorized, Runnable settled) {
        ItemStack carried = containerMenu.getCarried();
        cursorReturn = new CursorReturn(containerMenu, carried, carried.copy(), authorized, settled);
    }

    public void forgetCursorReturn() {
        cursorReturn = null;
    }

    @Override
    public void doCloseContainer() {
        var pending = cursorReturn;
        cursorReturn = null;
        if (pending == null || pending.menu != containerMenu || pending.carried != containerMenu.getCarried()
            || !ItemStack.matches(pending.expected, pending.carried) || !pending.authorized.getAsBoolean()) {
            super.doCloseContainer();
            return;
        }
        var items = getInventory().items;
        var before = items.stream().map(ItemStack::copy).toList();
        super.doCloseContainer();
        if (containerMenu != inventoryMenu || !pending.menu.getCarried().isEmpty()
            || items.size() != before.size() || !pending.authorized.getAsBoolean()) return;
        int gain = 0;
        for (int i = 0; i < items.size(); i++) {
            var old = before.get(i);
            var now = items.get(i);
            if (ItemStack.matches(old, now)) continue;
            if (!ItemStack.isSameItemSameTags(now, pending.expected)
                || !old.isEmpty() && !ItemStack.isSameItemSameTags(old, pending.expected)
                || now.getCount() <= old.getCount()) return;
            gain += now.getCount() - old.getCount();
        }
        if (gain == pending.expected.getCount()) pending.settled.run();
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
        // Keep the prior tick's actual movement, never the result of another owner in this tick.
        private float priorYawStep, priorPitchStep;

        private int activeTick = Integer.MIN_VALUE;
        private float baseYaw = 0.0F;
        private float basePitch = 0.0F;
        private FacingOwner tickOwner = FacingOwner.NONE;
        private boolean appliedThisTick = false;
        private boolean lockedThisTick = false;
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

        private static float easedDelta(float delta, float damping, float limit, float prior) {
            float distance = Math.abs(delta);
            float cap = Math.max(0, limit);
            float speed;
            if (damping < FACING_DAMPING - 1e-4f) {
                speed = distance < 0.5f ? distance : distance * damping;
            } else {
                // Brake to the target instead of snapping every correction below eight degrees.
                speed = distance <= 2 ? distance : distance * 0.55f + 0.45f;
                if (prior * delta < 0) cap -= Math.min(cap, Math.abs(prior)) * 0.5f;
            }
            return Math.copySign(Math.min(distance, Math.min(cap, speed)), delta);
        }

        public static float stepYawEased(float currentYaw, float targetYaw, float damping, float maxStepDeg) {
            return wrapDegrees(currentYaw + easedDelta(wrapDegrees(targetYaw - currentYaw), damping, maxStepDeg, 0));
        }

        public static float stepPitchEased(float currentPitch, float targetPitch, float damping, float maxStepDeg) {
            float cur = clamp(currentPitch, -90, 90);
            return cur + easedDelta(clamp(targetPitch, -90, 90) - cur, damping, maxStepDeg, 0);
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
                boolean continuous = activeTick == tickCount - 1 && appliedThisTick;
                priorYawStep = continuous ? wrapDegrees(currentYaw - baseYaw) : 0;
                priorPitchStep = continuous ? currentPitch - basePitch : 0;
                activeTick = tickCount;
                baseYaw = wrapDegrees(currentYaw);
                basePitch = clamp(currentPitch, -90.0F, 90.0F);
                tickOwner = FacingOwner.NONE;
                appliedThisTick = false;
                lockedThisTick = false;
            }
            if (appliedThisTick) {
                int incomingPrio = priority(effectiveOwner);
                int currentPrio = priority(tickOwner);
                boolean blocked = lockedThisTick ? (incomingPrio <= currentPrio) : (incomingPrio < currentPrio);
                if (blocked) {
                    return new FacingStep(
                        false,
                        currentYaw,
                        currentPitch,
                        isFacingAnglesWithin(currentYaw, currentPitch, targetYaw, targetPitch, FACING_SNAP_DEG),
                        tickOwner
                    );
                }
            }
            float nextYaw = wrapDegrees(baseYaw + easedDelta(wrapDegrees(targetYaw - baseYaw),
                damping, maxYawStepDeg, priorYawStep));
            float nextPitch = basePitch + easedDelta(clamp(targetPitch, -90, 90) - basePitch,
                damping, maxPitchStepDeg, priorPitchStep);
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
            priorYawStep = priorPitchStep = 0;
            FacingOwner effectiveOwner = owner == null ? FacingOwner.NONE : owner;
            if (activeTick != tickCount) {
                activeTick = tickCount;
                baseYaw = wrapDegrees(currentYaw);
                basePitch = clamp(currentPitch, -90.0F, 90.0F);
                tickOwner = FacingOwner.NONE;
                appliedThisTick = false;
                lockedThisTick = false;
            }
            if (!appliedThisTick || priority(effectiveOwner) >= priority(tickOwner)) {
                tickOwner = effectiveOwner;
                appliedThisTick = true;
                lastOwner = effectiveOwner;
                lastTick = tickCount;
            }
        }

        public void lockForTick(int tickCount, float currentYaw, float currentPitch, @Nullable FacingOwner owner) {
            FacingOwner effectiveOwner = owner == null ? FacingOwner.AIM : owner;
            if (activeTick != tickCount) {
                activeTick = tickCount;
                baseYaw = wrapDegrees(currentYaw);
                basePitch = clamp(currentPitch, -90.0F, 90.0F);
                tickOwner = effectiveOwner;
                appliedThisTick = true;
                lockedThisTick = true;
                lastOwner = effectiveOwner;
                lastTick = tickCount;
                return;
            }
            if (!appliedThisTick || priority(effectiveOwner) >= priority(tickOwner)) {
                tickOwner = effectiveOwner;
                appliedThisTick = true;
                lockedThisTick = true;
                lastOwner = effectiveOwner;
                lastTick = tickCount;
            }
        }

        public void lockForTick(int tickCount, @Nullable FacingOwner owner) {
            lockForTick(tickCount, baseYaw, basePitch, owner);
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
                lockedThisTick = false;
            }
        }

        public void clearAll() {
            priorYawStep = priorPitchStep = 0;
            lastOwner = FacingOwner.NONE;
            lastTick = Integer.MIN_VALUE;
            tickOwner = FacingOwner.NONE;
            appliedThisTick = false;
            lockedThisTick = false;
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
        boolean jumpLandingVerified = false;
        boolean heldSneak = false;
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
            this.wantsSprinting = sprinting && !sneak && !this.heldSneak;
            this.wantsSneak = sneak;
            this.wantsClimbUp = climbUp;
            this.wantsClimbDown = climbDown;
            this.wantsSwimUp = swimUp;
            this.hasMovementInput = true;
        }

        public void setHeldSneak(boolean heldSneak) {
            this.heldSneak = heldSneak;
            if (heldSneak) {
                this.wantsSprinting = false;
            }
        }

        public boolean isHeldSneak() {
            return heldSneak;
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
            this.jumpLandingVerified = false;
            this.facing.clearMovementOwnerOnly();
        }

        public void stopAllAutonomousInput(boolean wasUsingItem) {
            releaseAutonomousMovement();
            this.heldSneak = false;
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

        public static boolean shouldKeepShiftKeyDown(
            boolean heldSneak,
            boolean edgeBrake,
            boolean hasMovementInput,
            boolean wantsSneak
        ) {
            return heldSneak || edgeBrake || (hasMovementInput && wantsSneak);
        }

        public interface FootprintSampler {
            boolean isLoaded(BlockPos pos);
            boolean isHazard(BlockPos pos);
            boolean isWater(BlockPos pos);
            List<net.minecraft.world.phys.AABB> getCollisionBoxes(BlockPos pos);
        }

        public static boolean hasSafeFootprint(
            FootprintSampler sampler,
            double x,
            double feetY,
            double z,
            double halfWidth,
            boolean allowOverhang
        ) {
            if (allowOverhang) {
                int bxMin = Mth.floor(x - halfWidth);
                int bxMax = Mth.floor(x + halfWidth);
                int bzMin = Mth.floor(z - halfWidth);
                int bzMax = Mth.floor(z + halfWidth);
                int startY = Mth.floor(feetY + 0.55);
                boolean anySupport = false;
                for (int bx = bxMin; bx <= bxMax; bx++) {
                    for (int bz = bzMin; bz <= bzMax; bz++) {
                        for (int down = 0; down <= 2; down++) {
                            BlockPos p = new BlockPos(bx, startY - down, bz);
                            if (!sampler.isLoaded(p) || sampler.isHazard(p)) {
                                return false;
                            }
                            boolean columnSupported = false;
                            for (net.minecraft.world.phys.AABB box : sampler.getCollisionBoxes(p)) {
                                double top = p.getY() + box.maxY;
                                if (top >= feetY - 0.65 && top <= feetY + 0.65
                                    && (x + halfWidth) > (p.getX() + box.minX + 1e-4)
                                    && (x - halfWidth) < (p.getX() + box.maxX - 1e-4)
                                    && (z + halfWidth) > (p.getZ() + box.minZ + 1e-4)
                                    && (z - halfWidth) < (p.getZ() + box.maxZ - 1e-4)) {
                                    columnSupported = true;
                                    break;
                                }
                            }
                            if (columnSupported) {
                                anySupport = true;
                                break;
                            }
                        }
                    }
                }
                return anySupport;
            }
            for (int sx = -1; sx <= 1; sx += 2) {
                for (int sz = -1; sz <= 1; sz += 2) {
                    double cx = x + sx * halfWidth;
                    double cz = z + sz * halfWidth;
                    BlockPos p = BlockPos.containing(cx, feetY + 0.55, cz);
                    if (!sampler.isLoaded(p)) {
                        return false;
                    }
                    boolean supported = false;
                    for (int down = 0; down <= 2; down++, p = p.below()) {
                        if (sampler.isHazard(p)) {
                            return false;
                        }
                        for (net.minecraft.world.phys.AABB box : sampler.getCollisionBoxes(p)) {
                            double top = p.getY() + box.maxY;
                            if (top >= feetY - 0.65 && top <= feetY + 0.65
                                && cx >= p.getX() + box.minX && cx <= p.getX() + box.maxX
                                && cz >= p.getZ() + box.minZ && cz <= p.getZ() + box.maxZ) {
                                supported = true;
                                break;
                            }
                        }
                        if (supported) {
                            break;
                        }
                    }
                    if (!supported) {
                        return false;
                    }
                }
            }
            return true;
        }

        public static boolean hasLethalOrDeepDropAhead(
            FootprintSampler sampler,
            double x,
            double feetY,
            double z,
            double halfWidth
        ) {
            for (int sx = -1; sx <= 1; sx += 2) {
                for (int sz = -1; sz <= 1; sz += 2) {
                    double cx = x + sx * halfWidth;
                    double cz = z + sz * halfWidth;
                    BlockPos p = BlockPos.containing(cx, feetY + 0.55, cz);
                    boolean landed = false;
                    for (int down = 0; down <= 4; down++, p = p.below()) {
                        if (!sampler.isLoaded(p) || sampler.isHazard(p)) {
                            return true;
                        }
                        if (sampler.isWater(p)) {
                            landed = true;
                            break;
                        }
                        List<net.minecraft.world.phys.AABB> boxes = sampler.getCollisionBoxes(p);
                        if (!boxes.isEmpty()) {
                            double maxY = Double.NEGATIVE_INFINITY;
                            for (net.minecraft.world.phys.AABB box : boxes) {
                                if (box.maxY > maxY) {
                                    maxY = box.maxY;
                                }
                            }
                            if (feetY - (p.getY() + maxY) < 4.0) {
                                landed = true;
                            }
                            break;
                        }
                    }
                    if (!landed) {
                        return true;
                    }
                }
            }
            return false;
        }

        public static boolean needsEdgeSneak(
            FootprintSampler sampler, double x, double feetY, double z, double halfWidth, double dx, double dz
        ) {
            // Near a waypoint, shorten the probe without treating proximity itself as an edge.
            double distance = Math.hypot(dx, dz);
            double scale = distance > 0.35 ? 0.35 / distance : 1.0;
            double px = x + dx * scale;
            double pz = z + dz * scale;
            return !hasSafeFootprint(sampler, x, feetY, z, halfWidth, false)
                || !hasSafeFootprint(sampler, px, feetY, pz, halfWidth, false)
                || hasLethalOrDeepDropAhead(sampler, px, feetY, pz, halfWidth);
        }

        public static boolean isProjectedMotionSafe(
            FootprintSampler sampler,
            double x,
            double feetY,
            double z,
            double halfWidth,
            double inertiaX,
            double inertiaZ,
            double vx,
            double vz,
            boolean activeInput,
            boolean sneaking
        ) {
            double[] scales = {0.5, 1.0, 1.5};
            for (double scale : scales) {
                double px = x + (inertiaX + vx) * scale;
                double pz = z + (inertiaZ + vz) * scale;
                if (sneaking) {
                    if (!hasSafeFootprint(sampler, px, feetY, pz, halfWidth, true)) {
                        return false;
                    }
                } else if (activeInput) {
                    if (hasLethalOrDeepDropAhead(sampler, px, feetY, pz, halfWidth)) {
                        return false;
                    }
                } else if (!hasSafeFootprint(sampler, px, feetY, pz, halfWidth, false)) {
                    return false;
                }
            }
            return true;
        }

        public static boolean countersImpulse(double ix, double iz, double vx, double vz) {
            // Normalized dot product: reject sideways shortcuts, including diagonal movement
            // that would add a new outward component to a predominantly inward correction.
            double dot = ix * vx + iz * vz;
            return dot < 0 && dot * dot >= 0.81 * (ix * ix + iz * iz) * (vx * vx + vz * vz);
        }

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

        public static boolean shouldAllowVerifiedJump(
            boolean wantsJump,
            boolean takeoffSafe,
            boolean headroomClear,
            boolean landingSafe
        ) {
            return wantsJump && takeoffSafe && headroomClear && landingSafe;
        }

        public static double[] clampHazardousHorizontalMotion(
            double vx,
            double vz,
            boolean combinedSafe,
            boolean xOnlySafe,
            boolean zOnlySafe
        ) {
            if (combinedSafe) {
                return new double[]{vx, vz};
            }
            if (xOnlySafe) {
                return new double[]{vx, 0.0};
            }
            if (zOnlySafe) {
                return new double[]{0.0, vz};
            }
            return new double[]{0.0, 0.0};
        }
    }

    public static final float MAX_YAW_STEP_DEG = FacingArbitrator.MAX_YAW_STEP_DEG;
    public static final float MAX_PITCH_STEP_DEG = FacingArbitrator.MAX_PITCH_STEP_DEG;
    public static final float FACING_DAMPING = FacingArbitrator.FACING_DAMPING;
    public static final float FACING_SNAP_DEG = FacingArbitrator.FACING_SNAP_DEG;

    private final LifecycleHooks hooks;
    private final Map<UUID, Integer> ignoredDeliveryPickupEntities = new HashMap<>();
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

    public void setJumpLandingVerified(boolean verified) {
        this.inputState.jumpLandingVerified = verified;
    }

    public void lockFacingForTick(FacingOwner owner) {
        this.inputState.facing.lockForTick(this.tickCount, this.getYRot(), this.getXRot(), owner);
    }

    // A native stop followed by a new start can reuse both the hand and the exact same stack.
    // Only the initiating step can claim that uninterrupted use.
    private ItemStack sustainedStack = ItemStack.EMPTY;

    @Override
    public void stopUsingItem() {
        super.stopUsingItem();
        sustainedStack = ItemStack.EMPTY;
        if (inputState.sustainedUseActive) {
            inputState.sustainedUseActive = false;
            inputState.sustainedUseTicksRemaining = 0;
            inputState.releaseWhenTicksElapsed = false;
            inputState.lastItemUseOutcome = ItemUseOutcome.CANCELLED;
        }
    }

    public boolean matchesSustainedUse() {
        return inputState.sustainedUseActive && isUsingItem() && getUseItem() == sustainedStack
            && getItemInHand(getUsedItemHand()) == sustainedStack;
    }

    public boolean startSustainedItemUse(InteractionHand hand, int maxUseTicks, boolean releaseOnTimeout) {
        if (!this.isUsingItem()) this.startUsingItem(hand);
        if (!this.isUsingItem()) {
            this.inputState.sustainedUseActive = false;
            this.inputState.sustainedUseTicksRemaining = 0;
            this.inputState.releaseWhenTicksElapsed = false;
            return false;
        }
        sustainedStack = getUseItem();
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

    public void releaseMountedSteering() {
        clearMountedIntent();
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
        // Player.aiStep owns head = gaze. LivingEntity.tickHeadTurn and the remote renderer
        // follow actual strides and swings; forcing yBodyRot here would erase strafing.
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

    public void setHeldSneak(boolean sneak) {
        this.inputState.setHeldSneak(sneak);
        if (sneak) {
            this.setShiftKeyDown(true);
            this.setSprinting(false);
        } else {
            this.setShiftKeyDown(this.inputState.hasMovementInput && this.inputState.wantsSneak);
        }
    }

    public boolean isHeldSneak() {
        return this.inputState.isHeldSneak();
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
        this.setShiftKeyDown(sneak || this.inputState.heldSneak);
        this.setSprinting(AutonomousInputState.canSprintNow(
            this.inputState.wantsSprinting && !this.inputState.heldSneak,
            this.isUsingItem(),
            this.getFoodData().getFoodLevel()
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
        this.setShiftKeyDown(this.inputState.isHeldSneak());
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
            ignoredDeliveryPickupEntities.put(itemEntityUuid, this.tickCount);
        }
    }

    public void unignorePickupForDeliveryEntity(UUID itemEntityUuid) {
        if (itemEntityUuid != null) {
            ignoredDeliveryPickupEntities.remove(itemEntityUuid);
        }
    }

    public void pruneIgnoredDeliveryPickups(Predicate<UUID> isStillTracked, int minAgeTicks) {
        if (isStillTracked == null || ignoredDeliveryPickupEntities.isEmpty()) {
            return;
        }
        int safeAge = Math.max(0, minAgeTicks);
        int nowTick = this.tickCount;
        ignoredDeliveryPickupEntities.entrySet().removeIf(e ->
            e.getKey() == null
                || (!isStillTracked.test(e.getKey()) && (nowTick - e.getValue()) >= safeAge)
        );
    }

    public boolean isIgnoringPickup(UUID itemEntityUuid) {
        return itemEntityUuid != null && ignoredDeliveryPickupEntities.containsKey(itemEntityUuid);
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
            this.inputState.jumpLandingVerified = false;
            this.setJumping(false);
        } else if (this.isPassenger()) {
            applyMountedIntent();
            this.inputState.wantsJump = false;
            this.inputState.jumpLandingVerified = false;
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
        this.inputState.jumpLandingVerified = false;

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

    public static boolean isEdgeHazardState(BlockState state) {
        return state.getFluidState().is(FluidTags.LAVA) || state.is(BlockTags.FIRE)
            || state.is(Blocks.MAGMA_BLOCK) || state.is(Blocks.CACTUS) || state.is(Blocks.POWDER_SNOW)
            || state.is(Blocks.CAMPFIRE) || state.is(Blocks.SOUL_CAMPFIRE);
    }

    private AutonomousInputState.FootprintSampler liveFootprintSampler() {
        return new AutonomousInputState.FootprintSampler() {
            @Override
            public boolean isLoaded(BlockPos pos) {
                return level().hasChunkAt(pos);
            }

            @Override
            public boolean isHazard(BlockPos pos) {
                return level().hasChunkAt(pos) && isEdgeHazardState(level().getBlockState(pos));
            }

            @Override
            public boolean isWater(BlockPos pos) {
                return level().hasChunkAt(pos) && level().getBlockState(pos).getFluidState().is(FluidTags.WATER);
            }

            @Override
            public List<net.minecraft.world.phys.AABB> getCollisionBoxes(BlockPos pos) {
                if (!level().hasChunkAt(pos)) {
                    return List.of();
                }
                var shape = level().getBlockState(pos).getCollisionShape(level(), pos);
                return shape.isEmpty() ? List.of() : shape.toAabbs();
            }
        };
    }

    /** Check loaded support beneath the player width, using overhang overlap when sneaking. */
    public boolean hasSafeFootprint(double x, double z) {
        return hasSafeFootprint(x, z, false);
    }

    public boolean hasSafeFootprint(double x, double z, boolean allowSneakOverhang) {
        return AutonomousInputState.hasSafeFootprint(
            liveFootprintSampler(), x, getY(), z, getBbWidth() * 0.5 - 0.01, allowSneakOverhang
        );
    }

    public boolean needsEdgeSneak(double dx, double dz) {
        return AutonomousInputState.needsEdgeSneak(
            liveFootprintSampler(), getX(), getY(), getZ(), getBbWidth() * 0.5 - 0.01, dx, dz
        );
    }

    /** True when projected footprint enters an unloaded cell, lethal hazard, or non-water drop >= 4 blocks. */
    public boolean hasLethalOrDeepDropAhead(double x, double z) {
        return hasLethalOrDeepDropAhead(x, z, false);
    }

    public boolean hasLethalOrDeepDropAhead(double x, double z, boolean allowSneakOverhang) {
        if (allowSneakOverhang) {
            return !hasSafeFootprint(x, z, true);
        }
        return AutonomousInputState.hasLethalOrDeepDropAhead(
            liveFootprintSampler(), x, getY(), z, getBbWidth() * 0.5 - 0.01
        );
    }

    private boolean isCellPassableAndSafe(BlockPos p) {
        if (!level().hasChunkAt(p)) {
            return false;
        }
        BlockState st = level().getBlockState(p);
        return !isEdgeHazardState(st) && st.getCollisionShape(level(), p).isEmpty();
    }

    private boolean isProjectedMotionSafe(
        double inertiaX,
        double inertiaZ,
        double vx,
        double vz,
        boolean activeInput,
        boolean sneaking
    ) {
        return AutonomousInputState.isProjectedMotionSafe(
            liveFootprintSampler(),
            getX(), getY(), getZ(), getBbWidth() * 0.5 - 0.01,
            inertiaX, inertiaZ, vx, vz, activeInput, sneaking
        );
    }

    private boolean hasLiveVerifiedJumpArc(double vx, double vz) {
        boolean takeoffSafe = hasSafeFootprint(getX(), getZ());
        if (!takeoffSafe) {
            BlockPos cur = blockPosition();
            BlockPos below = cur.below();
            if (level().hasChunkAt(cur) && level().hasChunkAt(below)) {
                BlockState curSt = level().getBlockState(cur);
                BlockState belowSt = level().getBlockState(below);
                takeoffSafe = !isEdgeHazardState(curSt) && !isEdgeHazardState(belowSt)
                    && (!curSt.getCollisionShape(level(), cur).isEmpty()
                        || !belowSt.getCollisionShape(level(), below).isEmpty());
            }
        }
        BlockPos cur = blockPosition();
        boolean headroomClear = isCellPassableAndSafe(cur.above()) && isCellPassableAndSafe(cur.above(2));
        if (!takeoffSafe || !headroomClear) {
            return false;
        }
        double horiz = Math.hypot(vx, vz);
        if (horiz <= 0.003) {
            return AutonomousInputState.shouldAllowVerifiedJump(true, takeoffSafe, headroomClear, true);
        }
        double dirX = vx / horiz;
        double dirZ = vz / horiz;
        boolean landingSafe = true;
        for (double d : new double[]{0.6, 1.0}) {
            if (!isSafeJumpLandingColumn(getX() + dirX * d, getZ() + dirZ * d)) {
                landingSafe = false;
                break;
            }
        }
        return AutonomousInputState.shouldAllowVerifiedJump(true, takeoffSafe, headroomClear, landingSafe);
    }

    private boolean isSafeJumpLandingColumn(double lx, double lz) {
        int bx = Mth.floor(lx);
        int bz = Mth.floor(lz);
        int baseY = Mth.floor(getY() + 0.01);
        for (int dy = 1; dy >= -3; dy--) {
            BlockPos feet = new BlockPos(bx, baseY + dy, bz);
            BlockPos below = feet.below();
            BlockPos head = feet.above();
            if (!level().hasChunkAt(feet) || !level().hasChunkAt(below) || !level().hasChunkAt(head)) {
                return false;
            }
            BlockState feetSt = level().getBlockState(feet);
            BlockState headSt = level().getBlockState(head);
            BlockState belowSt = level().getBlockState(below);
            if (isEdgeHazardState(feetSt) || isEdgeHazardState(headSt) || isEdgeHazardState(belowSt)) {
                return false;
            }
            boolean feetPass = feetSt.getCollisionShape(level(), feet).isEmpty();
            boolean headPass = headSt.getCollisionShape(level(), head).isEmpty();
            boolean belowSupport = !belowSt.getCollisionShape(level(), below).isEmpty()
                || belowSt.getFluidState().is(FluidTags.WATER);
            if (feetPass && headPass && (belowSupport || feetSt.getFluidState().is(FluidTags.WATER))) {
                return true;
            }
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
        if (!inWater) {
            inputState.wantsSwimUp = false;
        }
        if (!onLadder) {
            inputState.wantsClimbUp = false;
            inputState.wantsClimbDown = false;
        }
        Vec3 inertia = getDeltaMovement();
        boolean hasHorizMotion = horiz > 0.003 || inertia.horizontalDistanceSqr() > 0.0004;
        boolean evalEdge = onGround() && !onLadder && !inWater && !inLava && hasHorizMotion;
        boolean jumpAllowed = inputState.hasMovementInput && inputState.wantsJump;
        boolean jumpCancelled = false;
        if (onGround() && !onLadder && !inWater && !inLava && jumpAllowed) {
            if (!inputState.jumpLandingVerified && !hasLiveVerifiedJumpArc(vx, vz)) {
                inputState.wantsJump = false;
                jumpAllowed = false;
                jumpCancelled = true;
            }
        }
        boolean effectiveWantsSneak = inputState.heldSneak || (inputState.hasMovementInput && inputState.wantsSneak);
        boolean combinedSafe = !evalEdge || isProjectedMotionSafe(
            inertia.x, inertia.z, vx, vz, inputState.hasMovementInput, effectiveWantsSneak
        );
        // A positive vertical impulse bypasses vanilla's ground sneak clamp. Suppressing
        // a verified inward input here would leave the entire outward knockback intact.
        if (!combinedSafe && inertia.y > 0 && !jumpAllowed && inputState.hasMovementInput
                && AutonomousInputState.countersImpulse(inertia.x, inertia.z, vx, vz)
                && isProjectedMotionSafe(0, 0, vx, vz, true, false)) {
            combinedSafe = true;
        }
        boolean safeFootprint = !evalEdge || inputState.hasMovementInput || combinedSafe;
        boolean lethalOrDeep = evalEdge && inputState.hasMovementInput && !jumpAllowed && !combinedSafe;
        boolean edgeBrake = AutonomousInputState.shouldApplyEdgeBrake(
            onGround(), onLadder, inWater, inLava,
            inputState.hasMovementInput, jumpAllowed, hasHorizMotion,
            safeFootprint, lethalOrDeep
        ) || jumpCancelled;
        if (evalEdge && inputState.hasMovementInput && !jumpAllowed && !combinedSafe) {
            boolean xOnlySafe = Math.abs(vx) > 0.003
                && isProjectedMotionSafe(inertia.x, inertia.z, vx, 0.0, true, effectiveWantsSneak);
            boolean zOnlySafe = Math.abs(vz) > 0.003
                && isProjectedMotionSafe(inertia.x, inertia.z, 0.0, vz, true, effectiveWantsSneak);
            double[] clamped = AutonomousInputState.clampHazardousHorizontalMotion(vx, vz, false, xOnlySafe, zOnlySafe);
            vx = clamped[0];
            vz = clamped[1];
            horiz = Math.hypot(vx, vz);
            edgeBrake = true;
        }

        boolean usingItem = this.isUsingItem();
        int foodLevel = this.getFoodData().getFoodLevel();
        boolean canSprint = AutonomousInputState.canSprintNow(
            inputState.wantsSprinting && !inputState.heldSneak, usingItem, foodLevel
        );
        float moveScale = AutonomousInputState.itemUseMoveScale(usingItem, this.isPassenger());

        this.yya = 0.0F;
        if (inputState.hasMovementInput && horiz > 0.003) {
            double yawRad = Math.toRadians(this.getYRot());
            double sin = Math.sin(yawRad);
            double cos = Math.cos(yawRad);
            double forward = -vx * sin + vz * cos;
            double left = vx * cos + vz * sin;
            boolean slowSneak = (effectiveWantsSneak || edgeBrake) && !onLadder && !inWater;
            float mag;
            if (slowSneak) {
                float scaled = (float) (horiz / 0.18);
                mag = (effectiveWantsSneak && !edgeBrake && horiz <= 0.12)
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
            boolean sneakActive = effectiveWantsSneak;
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
            boolean sneakActive = AutonomousInputState.shouldKeepShiftKeyDown(
                inputState.heldSneak, edgeBrake, inputState.hasMovementInput, inputState.wantsSneak
            );
            this.setShiftKeyDown(sneakActive);
            // A ground jump has already passed the landing/arc guard. Shift is independent input.
            this.setJumping(jumpAllowed);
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
        stepFacingToward(dropAngles[0], dropAngles[1], FacingOwner.DROP);
        lockFacingForTick(FacingOwner.DROP);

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
