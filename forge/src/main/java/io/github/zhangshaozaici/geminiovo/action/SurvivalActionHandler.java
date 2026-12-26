package io.github.zhangshaozaici.geminiovo.action;

import io.github.zhangshaozaici.geminiovo.action.ActionExecutor.StepExecutionState;
import io.github.zhangshaozaici.geminiovo.action.ActionExecutor.TickOutcome;
import io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer;
import io.github.zhangshaozaici.geminiovo.evidence.PacketEvidenceBus;
import io.github.zhangshaozaici.geminiovo.interaction.EntityAndSurvivalInteractions;
import io.github.zhangshaozaici.geminiovo.interaction.HarvestLoopPlanner;
import io.github.zhangshaozaici.geminiovo.interaction.MenuSession;
import io.github.zhangshaozaici.geminiovo.interaction.MenuTransfers;
import io.github.zhangshaozaici.geminiovo.interaction.WorldInteractions;
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto;
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.EffectsState;
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanStepDto;
import io.github.zhangshaozaici.geminiovo.navigation.PathFollower;
import io.github.zhangshaozaici.geminiovo.planning.ItemMatcher;
import io.github.zhangshaozaici.geminiovo.planning.StepExecutionStatus;
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy;
import net.minecraft.core.BlockPos;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.tags.FluidTags;
import net.minecraft.world.InteractionHand;
import net.minecraft.world.effect.MobEffectInstance;
import net.minecraft.world.entity.Entity;
import net.minecraft.world.entity.EquipmentSlot;
import net.minecraft.world.entity.LivingEntity;
import net.minecraft.world.entity.Pose;
import net.minecraft.world.entity.ai.attributes.AttributeModifier;
import net.minecraft.world.entity.ai.attributes.Attributes;
import net.minecraft.world.entity.projectile.Projectile;
import net.minecraft.world.entity.vehicle.Boat;
import net.minecraft.world.inventory.AbstractContainerMenu;
import net.minecraft.world.inventory.ClickType;
import net.minecraft.world.item.ArmorItem;
import net.minecraft.world.item.Item;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.item.ShieldItem;
import net.minecraft.world.item.SwordItem;
import net.minecraft.world.level.block.state.BlockState;
import net.minecraft.world.phys.Vec3;

import javax.annotation.Nullable;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.UUID;
import java.util.function.BooleanSupplier;

/**
 * Handles navigation, hotbar/equip, item use, eating, entity combat/interaction,
 * sleeping, mounting/dismounting, and chat output synchronously on the server thread.
 */
final class SurvivalActionHandler {

    record EquipResult(boolean ok, @Nullable TickOutcome outcome, @Nullable String opId, int targetHotbar) {}

    private static final int MAX_CONSECUTIVE_UNCONFIRMED_STRIKES = 3;

    interface TargetHandle {
        UUID uuid();
        Vec3 aimPoint();
        boolean hasLineOfSight();
        boolean isAimed(float yaw, float pitch);
        boolean isAlive();
        float health();
        float absorption();
        int hurtTime();
        boolean wasHitAttributed();
    }

    interface SustainedUsePort {
        boolean isAvailable();
        boolean isAlive();
        boolean hasExternalMenuOpen();
        boolean isCursorNonEmpty();
        void closeOpenContainer();
        void broadcastInventoryChanges();
        boolean isUsingItem();
        @Nullable InteractionHand getUsedItemHand();
        boolean isBlocking();
        CompanionPlayer.ItemUseOutcome getLastItemUseOutcome();
        int getSelectedHotbar();
        String getItemIdInHand(InteractionHand hand);
        PacketEvidenceBus.SlotItemSnapshot captureHandSnapshot(InteractionHand hand);
        @Nullable Item getItemRefInHand(InteractionHand hand);
        int getUseDurationTicks(InteractionHand hand);
        int countAllCarriedItems();
        int getFoodLevel();
        float getSaturationLevel();
        float getHealth();
        Map<String, EntityAndSurvivalInteractions.EffectSnapshot> captureEffects();
        Vec3 getPosition();
        boolean isOnCooldown(@Nullable Item itemRef);
        WorldInteractions.ActionResult useItem(@Nullable ServerLevel level, InteractionHand hand, BooleanSupplier isStopped);
        boolean startSustainedItemUse(InteractionHand hand, int maxUseTicks, boolean releaseOnTimeout);
        void clearSustainedItemUse();
        void releaseUsingItem();
        void stepFacingToward(Vec3 target);
        boolean isFacingWithin(Vec3 target, float deg);
        @Nullable TargetHandle resolveTarget(@Nullable ServerLevel level, @Nullable String uuid, @Nullable String type);
        Set<UUID> collectNearbyOwnedProjectiles(@Nullable ServerLevel level);
        boolean hasConfirmedImmediateHit(
            Set<UUID> newProjectileIds,
            @Nullable TargetHandle target,
            float healthBefore,
            float absorptionBefore,
            int hurtBefore
        );
    }

    private static final class LiveTargetHandle implements TargetHandle {
        final CompanionPlayer companion;
        final Entity entity;
        final EntityAndSurvivalInteractions.EntityAimResolution aim;
        final int lastHurtByTsBefore;

        LiveTargetHandle(CompanionPlayer companion, Entity entity, EntityAndSurvivalInteractions.EntityAimResolution aim) {
            this.companion = companion;
            this.entity = entity;
            this.aim = aim;
            this.lastHurtByTsBefore = entity instanceof LivingEntity le ? le.getLastHurtByMobTimestamp() : -1;
        }

        @Override public UUID uuid() { return entity.getUUID(); }
        @Override public Vec3 aimPoint() {
            return aim.aimPoint() != null ? aim.aimPoint() : entity.getBoundingBox().getCenter();
        }
        @Override public boolean hasLineOfSight() { return aim.hasLineOfSight(); }
        @Override public boolean isAimed(float yaw, float pitch) {
            return EntityAndSurvivalInteractions.isAimedAtEntity(companion, entity, aimPoint(), 64.0);
        }
        @Override public boolean isAlive() { return entity.isAlive() && !entity.isRemoved(); }
        @Override public float health() { return entity instanceof LivingEntity le ? le.getHealth() : Float.NaN; }
        @Override public float absorption() { return entity instanceof LivingEntity le ? le.getAbsorptionAmount() : Float.NaN; }
        @Override public int hurtTime() { return entity instanceof LivingEntity le ? le.hurtTime : 0; }
        @Override public boolean wasHitAttributed() {
            return entity instanceof LivingEntity le
                && le.getLastHurtByMob() == companion
                && (le.getLastHurtByMobTimestamp() != lastHurtByTsBefore || !le.isAlive() || le.isRemoved());
        }
    }

    private static final class LiveUsePort implements SustainedUsePort {
        final ActionExecutor exec;
        final CompanionPlayer companion;

        LiveUsePort(ActionExecutor exec, CompanionPlayer companion) {
            this.exec = exec;
            this.companion = companion;
        }

        @Override public boolean isAvailable() { return true; }
        @Override public boolean isAlive() { return companion.isAlive() && !companion.isRemoved(); }
        @Override public boolean hasExternalMenuOpen() { return companion.containerMenu != companion.inventoryMenu; }
        @Override public boolean isCursorNonEmpty() { return !companion.containerMenu.getCarried().isEmpty(); }
        @Override public void closeOpenContainer() { exec.closeOpenContainer(companion); }
        @Override public void broadcastInventoryChanges() { companion.inventoryMenu.broadcastChanges(); }
        @Override public boolean isUsingItem() { return companion.isUsingItem(); }
        @Override @Nullable public InteractionHand getUsedItemHand() {
            return companion.isUsingItem() ? companion.getUsedItemHand() : null;
        }
        @Override public boolean isBlocking() { return companion.isBlocking(); }
        @Override public CompanionPlayer.ItemUseOutcome getLastItemUseOutcome() {
            return companion.getLastItemUseOutcome();
        }
        @Override public int getSelectedHotbar() { return companion.getInventory().selected; }
        @Override public String getItemIdInHand(InteractionHand hand) {
            return PacketEvidenceBus.itemIdOf(companion.getItemInHand(hand));
        }
        @Override public PacketEvidenceBus.SlotItemSnapshot captureHandSnapshot(InteractionHand hand) {
            return PacketEvidenceBus.captureItemStack(-1, companion.getItemInHand(hand));
        }
        @Override @Nullable public Item getItemRefInHand(InteractionHand hand) {
            ItemStack st = companion.getItemInHand(hand);
            return st.isEmpty() ? null : st.getItem();
        }
        @Override public int getUseDurationTicks(InteractionHand hand) {
            return companion.getItemInHand(hand).getUseDuration();
        }
        @Override public int countAllCarriedItems() { return SurvivalActionHandler.countAllCarriedItems(companion); }
        @Override public int getFoodLevel() { return companion.getFoodData().getFoodLevel(); }
        @Override public float getSaturationLevel() { return companion.getFoodData().getSaturationLevel(); }
        @Override public float getHealth() { return companion.getHealth(); }
        @Override public Map<String, EntityAndSurvivalInteractions.EffectSnapshot> captureEffects() {
            return SurvivalActionHandler.captureEffects(companion);
        }
        @Override public Vec3 getPosition() { return companion.position(); }
        @Override public boolean isOnCooldown(@Nullable Item itemRef) {
            return itemRef != null && companion.getCooldowns().isOnCooldown(itemRef);
        }
        @Override public WorldInteractions.ActionResult useItem(
            @Nullable ServerLevel level, InteractionHand hand, BooleanSupplier isStopped
        ) {
            return WorldInteractions.useItem(level, companion, hand, isStopped);
        }
        @Override public boolean startSustainedItemUse(InteractionHand hand, int maxUseTicks, boolean releaseOnTimeout) {
            return companion.startSustainedItemUse(hand, maxUseTicks, releaseOnTimeout);
        }
        @Override public void clearSustainedItemUse() {
            if (companion.isUsingItem() || companion.isSustainedItemUseActive()) {
                companion.clearSustainedItemUse();
            }
        }
        @Override public void releaseUsingItem() { companion.releaseUsingItem(); }
        @Override public void stepFacingToward(Vec3 target) {
            companion.stepFacingToward(target, CompanionPlayer.FacingOwner.AIM);
        }
        @Override public boolean isFacingWithin(Vec3 target, float deg) {
            return companion.isFacingWithin(target, deg);
        }
        @Override @Nullable public TargetHandle resolveTarget(
            @Nullable ServerLevel level, @Nullable String uuid, @Nullable String type
        ) {
            if (level == null) return null;
            Entity target = EntityAndSurvivalInteractions.resolveTargetEntity(level, companion, uuid, type, 64.0);
            if (target == null) return null;
            EntityAndSurvivalInteractions.EntityAimResolution aim = EntityAndSurvivalInteractions.resolveLiveEntityAim(
                level, companion, target, 64.0
            );
            return new LiveTargetHandle(companion, target, aim);
        }
        @Override public Set<UUID> collectNearbyOwnedProjectiles(@Nullable ServerLevel level) {
            return level == null ? Set.of() : SurvivalActionHandler.collectNearbyOwnedProjectiles(level, companion);
        }
        @Override public boolean hasConfirmedImmediateHit(
            Set<UUID> newProjectileIds,
            @Nullable TargetHandle target,
            float healthBefore,
            float absorptionBefore,
            int hurtBefore
        ) {
            if (target == null || newProjectileIds.isEmpty()) return false;
            boolean dropped = (!Float.isNaN(healthBefore) && !Float.isNaN(target.health()) && target.health() < healthBefore - 1e-4F)
                || (!Float.isNaN(absorptionBefore) && !Float.isNaN(target.absorption()) && target.absorption() < absorptionBefore - 1e-4F)
                || target.hurtTime() > hurtBefore;
            return dropped && target.wasHitAttributed();
        }
    }

    static final class HeldUseSession {
        @Nullable final String jobId;
        final InteractionHand hand;
        final int selectedHotbar;
        final PacketEvidenceBus.SlotItemSnapshot handBefore;
        @Nullable final Item itemRef;
        final long startTick;
        final int totalInvCountBefore;
        final int foodBefore;
        final float saturationBefore;
        final float healthBefore;
        final Map<String, EntityAndSurvivalInteractions.EffectSnapshot> effectsBefore;
        final Vec3 posBefore;
        final boolean cooldownBefore;
        @Nullable UUID lockedAimEntityUuid;
        boolean becameBlocking;
        boolean settled;
        boolean naturallyCompleted;
        boolean interrupted;
        @Nullable String interruptedReason;
        @Nullable String settledOpId;
        @Nullable EntityAndSurvivalInteractions.UseVerificationResult settledResult;

        HeldUseSession(
            @Nullable String jobId,
            InteractionHand hand,
            int selectedHotbar,
            PacketEvidenceBus.SlotItemSnapshot handBefore,
            @Nullable Item itemRef,
            long startTick,
            int totalInvCountBefore,
            int foodBefore,
            float saturationBefore,
            float healthBefore,
            Map<String, EntityAndSurvivalInteractions.EffectSnapshot> effectsBefore,
            Vec3 posBefore,
            boolean cooldownBefore,
            @Nullable UUID lockedAimEntityUuid,
            boolean becameBlocking
        ) {
            this.jobId = jobId;
            this.hand = hand;
            this.selectedHotbar = selectedHotbar;
            this.handBefore = handBefore;
            this.itemRef = itemRef;
            this.startTick = startTick;
            this.totalInvCountBefore = totalInvCountBefore;
            this.foodBefore = foodBefore;
            this.saturationBefore = saturationBefore;
            this.healthBefore = healthBefore;
            this.effectsBefore = effectsBefore;
            this.posBefore = posBefore;
            this.cooldownBefore = cooldownBefore;
            this.lockedAimEntityUuid = lockedAimEntityUuid;
            this.becameBlocking = becameBlocking;
        }
    }

    private static final class UseSession {
        @Nullable final String jobId;
        final PlanStepDto step;
        final long dispatchedTick;
        final long startTick;
        final InteractionHand hand;
        final int selectedHotbar;
        final EntityAndSurvivalInteractions.UseEndMode endMode;
        final PacketEvidenceBus.SlotItemSnapshot handBefore;
        @Nullable final Item itemRef;
        final int totalInvCountBefore;
        final int foodBefore;
        final float saturationBefore;
        final float healthBefore;
        final Map<String, EntityAndSurvivalInteractions.EffectSnapshot> effectsBefore;
        final Vec3 posBefore;
        final boolean cooldownBefore;
        @Nullable UUID lockedAimEntityUuid;
        boolean becameBlocking;
        boolean aimRequiredBeforeRelease;

        UseSession(
            @Nullable String jobId,
            PlanStepDto step,
            long dispatchedTick,
            long startTick,
            InteractionHand hand,
            int selectedHotbar,
            EntityAndSurvivalInteractions.UseEndMode endMode,
            PacketEvidenceBus.SlotItemSnapshot handBefore,
            @Nullable Item itemRef,
            int totalInvCountBefore,
            int foodBefore,
            float saturationBefore,
            float healthBefore,
            Map<String, EntityAndSurvivalInteractions.EffectSnapshot> effectsBefore,
            Vec3 posBefore,
            boolean cooldownBefore,
            @Nullable UUID lockedAimEntityUuid,
            boolean becameBlocking,
            boolean aimRequiredBeforeRelease
        ) {
            this.jobId = jobId;
            this.step = step;
            this.dispatchedTick = dispatchedTick;
            this.startTick = startTick;
            this.hand = hand;
            this.selectedHotbar = selectedHotbar;
            this.endMode = endMode;
            this.handBefore = handBefore;
            this.itemRef = itemRef;
            this.totalInvCountBefore = totalInvCountBefore;
            this.foodBefore = foodBefore;
            this.saturationBefore = saturationBefore;
            this.healthBefore = healthBefore;
            this.effectsBefore = effectsBefore;
            this.posBefore = posBefore;
            this.cooldownBefore = cooldownBefore;
            this.lockedAimEntityUuid = lockedAimEntityUuid;
            this.becameBlocking = becameBlocking;
            this.aimRequiredBeforeRelease = aimRequiredBeforeRelease;
        }

        UseSession(
            @Nullable String jobId,
            PlanStepDto step,
            long dispatchedTick,
            InteractionHand hand,
            int selectedHotbar,
            EntityAndSurvivalInteractions.UseEndMode endMode,
            PacketEvidenceBus.SlotItemSnapshot handBefore,
            @Nullable Item itemRef,
            int totalInvCountBefore,
            int foodBefore,
            float saturationBefore,
            float healthBefore,
            Map<String, EntityAndSurvivalInteractions.EffectSnapshot> effectsBefore,
            Vec3 posBefore,
            boolean cooldownBefore,
            @Nullable UUID lockedAimEntityUuid
        ) {
            this(
                jobId, step, dispatchedTick, dispatchedTick, hand, selectedHotbar, endMode,
                handBefore, itemRef, totalInvCountBefore, foodBefore, saturationBefore,
                healthBefore, effectsBefore, posBefore, cooldownBefore, lockedAimEntityUuid,
                false, false
            );
        }

        static UseSession fromHeld(
            HeldUseSession held,
            PlanStepDto step,
            long dispatchedTick,
            EntityAndSurvivalInteractions.UseEndMode endMode,
            @Nullable UUID resolvedTargetUuid,
            boolean aimRequiredBeforeRelease
        ) {
            return new UseSession(
                held.jobId, step, dispatchedTick, held.startTick, held.hand, held.selectedHotbar, endMode,
                held.handBefore, held.itemRef, held.totalInvCountBefore, held.foodBefore, held.saturationBefore,
                held.healthBefore, held.effectsBefore, held.posBefore, held.cooldownBefore,
                resolvedTargetUuid, held.becameBlocking, aimRequiredBeforeRelease
            );
        }

        HeldUseSession toHeldSession() {
            return new HeldUseSession(
                jobId, hand, selectedHotbar, handBefore, itemRef, startTick, totalInvCountBefore,
                foodBefore, saturationBefore, healthBefore, effectsBefore, posBefore, cooldownBefore,
                lockedAimEntityUuid, becameBlocking
            );
        }

        boolean matchesStep(@Nullable String curJobId, PlanStepDto curStep, long curDispatchedTick) {
            return this.step == curStep
                && this.dispatchedTick == curDispatchedTick
                && Objects.equals(this.jobId, curJobId);
        }
    }

    private static final class CombatSession {
        @Nullable final String jobId;
        final PlanStepDto step;
        final long dispatchedTick;
        @Nullable UUID lockedTargetUuid;
        int confirmedHits;
        int consecutiveUnconfirmedHits;
        boolean weaponPrepared;
        @Nullable String equippedWeaponId;
        int equippedHotbar = -1;
        int consecutiveUnreachableArrivals;
        long lastStrafeFlipTick;
        int strafeSign = 1;

        CombatSession(@Nullable String jobId, PlanStepDto step, long dispatchedTick) {
            this.jobId = jobId;
            this.step = step;
            this.dispatchedTick = dispatchedTick;
            this.lastStrafeFlipTick = dispatchedTick;
        }

        boolean matchesStep(@Nullable String curJobId, PlanStepDto curStep, long curDispatchedTick) {
            return this.step == curStep
                && this.dispatchedTick == curDispatchedTick
                && Objects.equals(this.jobId, curJobId);
        }
    }

    private final ActionExecutor exec;
    @Nullable private UseSession useSession = null;
    @Nullable private HeldUseSession heldUseSession = null;
    @Nullable private SustainedUsePort usePortOverride = null;
    @Nullable private CombatSession combatSession = null;

    SurvivalActionHandler(ActionExecutor exec) {
        this.exec = exec;
    }

    void setUsePortForTest(@Nullable SustainedUsePort port) {
        this.usePortOverride = port;
    }

    @Nullable
    private SustainedUsePort resolvePort(@Nullable CompanionPlayer companion) {
        if (this.usePortOverride != null) {
            return this.usePortOverride;
        }
        return companion != null ? new LiveUsePort(exec, companion) : null;
    }

    boolean hasHeldUseSession() {
        return this.heldUseSession != null;
    }

    boolean hasActiveHeldUse() {
        return this.heldUseSession != null && !this.heldUseSession.settled;
    }

    boolean isHoldingMainHandSlot(int selectedSlot) {
        return this.heldUseSession != null
            && !this.heldUseSession.settled
            && this.heldUseSession.hand == InteractionHand.MAIN_HAND
            && this.heldUseSession.selectedHotbar == selectedSlot;
    }

    void clearHeldUse(@Nullable CompanionPlayer companion) {
        HeldUseSession prev = this.heldUseSession;
        this.heldUseSession = null;
        this.useSession = null;
        exec.stepState.activeSustainedUse = false;
        SustainedUsePort port = resolvePort(companion);
        if (port != null && (companion == null || companion.isSustainedItemUseActive())
            && ((prev != null && !prev.settled) || port.isUsingItem())) {
            port.clearSustainedItemUse();
            port.broadcastInventoryChanges();
        }
    }

    void onStartStep(String jobId, boolean sameJob, @Nullable PlanStepDto step, @Nullable CompanionPlayer companion) {
        this.useSession = null;
        if (this.heldUseSession == null) {
            return;
        }
        boolean jobMismatch = !sameJob
            || (this.heldUseSession.jobId != null && !Objects.equals(this.heldUseSession.jobId, jobId));
        if (jobMismatch || step == null || !EntityAndSurvivalInteractions.isStepCompatibleWithHeldUse(step.type())) {
            clearHeldUse(companion);
        }
    }

    void observeHeldUseDuringCompatibleStep(
        @Nullable ServerLevel level,
        @Nullable CompanionPlayer companion,
        long currentTick
    ) {
        HeldUseSession held = this.heldUseSession;
        if (held == null) {
            return;
        }
        if (exec.isStoppedSupplier.getAsBoolean()) {
            clearHeldUse(companion);
            return;
        }
        if (held.settled) {
            return;
        }
        SustainedUsePort port = resolvePort(companion);
        if (port == null) {
            return;
        }
        if (port.isBlocking()) {
            held.becameBlocking = true;
        }
        if (!port.isUsingItem()) {
            if (port.getLastItemUseOutcome() == CompanionPlayer.ItemUseOutcome.COMPLETED) {
                settleHeldUseNaturalCompletion(port, held, currentTick);
            } else {
                held.settled = true;
                held.interrupted = true;
                held.interruptedReason = "interrupted_early";
                port.clearSustainedItemUse();
            }
            return;
        }
        boolean activeHandMismatch = port.getUsedItemHand() != held.hand;
        boolean hotbarSwitched = held.hand == InteractionHand.MAIN_HAND
            && port.getSelectedHotbar() != held.selectedHotbar;
        String curItemId = port.getItemIdInHand(held.hand);
        boolean itemChanged = curItemId.isEmpty()
            || "minecraft:air".equals(curItemId)
            || !curItemId.equals(held.handBefore.itemId());
        if (activeHandMismatch || hotbarSwitched || itemChanged) {
            held.settled = true;
            held.interrupted = true;
            held.interruptedReason = "hand_or_item_changed";
            port.clearSustainedItemUse();
            port.broadcastInventoryChanges();
            return;
        }
        if (held.lockedAimEntityUuid != null) {
            TargetHandle target = port.resolveTarget(level, held.lockedAimEntityUuid.toString(), null);
            if (target == null) {
                held.settled = true;
                held.interrupted = true;
                held.interruptedReason = "target_invalidated";
                port.clearSustainedItemUse();
                port.broadcastInventoryChanges();
            }
        }
    }

    private EntityAndSurvivalInteractions.UseVerificationResult verifyUseSnapshotOutcome(
        SustainedUsePort port,
        EntityAndSurvivalInteractions.SustainedUseAction action,
        InteractionHand hand,
        PacketEvidenceBus.SlotItemSnapshot handBefore,
        @Nullable Item itemRef,
        int totalInvCountBefore,
        int foodBefore,
        float saturationBefore,
        float healthBefore,
        Map<String, EntityAndSurvivalInteractions.EffectSnapshot> effectsBefore,
        Vec3 posBefore,
        boolean cooldownBefore,
        boolean becameBlocking,
        boolean projectileSpawned,
        long elapsed,
        int targetUseTicks,
        String reason,
        boolean hitConfirmed
    ) {
        PacketEvidenceBus.SlotItemSnapshot handAfter = port.captureHandSnapshot(hand);
        boolean handChanged = !handAfter.equals(handBefore);
        boolean invChanged = port.countAllCarriedItems() != totalInvCountBefore;
        boolean foodOrSatIncreased = port.getFoodLevel() > foodBefore
            || port.getSaturationLevel() > saturationBefore + 1e-4F;
        boolean healthOrEffectsChanged = port.getHealth() > healthBefore + 1e-4F
            || EntityAndSurvivalInteractions.hasMeaningfulEffectChange(effectsBefore, port.captureEffects(), elapsed);
        boolean cooldownStarted = !cooldownBefore && port.isOnCooldown(itemRef);
        boolean posChanged = port.getPosition().distanceToSqr(posBefore) > 0.25;
        return EntityAndSurvivalInteractions.verifySustainedUseOutcome(
            action, handChanged, invChanged, foodOrSatIncreased, healthOrEffectsChanged,
            cooldownStarted, projectileSpawned, becameBlocking, posChanged, elapsed,
            targetUseTicks, reason, hitConfirmed
        );
    }

    private void settleHeldUseNaturalCompletion(SustainedUsePort port, HeldUseSession held, long currentTick) {
        if (held.settled) {
            return;
        }
        port.broadcastInventoryChanges();
        long elapsed = Math.max(0L, currentTick - held.startTick);
        EntityAndSurvivalInteractions.UseVerificationResult vr = verifyUseSnapshotOutcome(
            port, EntityAndSurvivalInteractions.SustainedUseAction.NATURAL_COMPLETE,
            held.hand, held.handBefore, held.itemRef, held.totalInvCountBefore,
            held.foodBefore, held.saturationBefore, held.healthBefore, held.effectsBefore,
            held.posBefore, held.cooldownBefore, held.becameBlocking,
            false, elapsed, 0, "natural_complete", false
        );
        String opId = exec.recordOp("use_item",
            vr.effectConfirmed() ? EffectsState.CONFIRMED : EffectsState.NONE,
            1, vr.effectConfirmed() ? 1 : 0, vr.detail(), currentTick);
        held.settled = true;
        held.naturallyCompleted = true;
        held.settledOpId = opId;
        held.settledResult = vr;
    }

    TickOutcome executeLookAt(CompanionPlayer companion, PlanStepDto step) {
        BlockPosDto target = step.targetPos();
        if (target == null) {
            return new TickOutcome(StepExecutionStatus.FAILED, "look_at requires target");
        }
        Vec3 targetVec = new Vec3(target.x() + 0.5, target.y() + 0.5, target.z() + 0.5);
        companion.stepFacingToward(targetVec, CompanionPlayer.FacingOwner.AIM);
        if (!companion.isFacingWithin(targetVec, CompanionPlayer.FACING_SNAP_DEG)) {
            return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Turning toward " + target.key());
        }
        return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.SUCCEEDED, "Looked at " + target.key()));
    }

    TickOutcome executeMoveTo(ServerLevel level, CompanionPlayer companion, PlanStepDto step) {
        BlockPosDto target = step.targetPos();
        if (target == null) {
            return new TickOutcome(StepExecutionStatus.FAILED, "move_to requires target");
        }
        double range = step.range() != null ? step.range() : 2.2;
        boolean sprint = Boolean.TRUE.equals(step.sprint());
        exec.wirePathFollower(level, step);
        PathFollower.FollowStatus fs = exec.pathFollower.startOrContinue(
            level, companion, target, range, sprint, exec.accessPolicy
        );
        exec.drainPathFollowerCounters();
        if (fs == PathFollower.FollowStatus.ARRIVED) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.SUCCEEDED, "Arrived near " + target.key()));
        }
        if (fs == PathFollower.FollowStatus.BLOCKED) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.PATH_BLOCKED, exec.pathFollower.getLastReason()));
        }
        return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Moving to " + target.key());
    }

    TickOutcome executeFollow(
        ServerLevel level, CompanionPlayer companion, @Nullable ServerPlayer owner, PlanStepDto step, long currentTick
    ) {
        if (exec.isStoppedSupplier.getAsBoolean()) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Stopped during follow"));
        }
        if (owner == null || owner.isRemoved()) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Bound owner is not present in world"));
        }
        if (owner.level() != level) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Bound owner is in another dimension"));
        }
        BlockPosDto ownerPos = BlockPosDto.from(owner.blockPosition());
        double range = step.range() != null ? step.range() : 2.5;
        boolean sprint = Boolean.TRUE.equals(step.sprint());
        Integer rawDuration = (step.maxWaitTicks() != null && step.maxWaitTicks() > 0) ? step.maxWaitTicks() : step.ticks();
        int maxWait = rawDuration != null ? rawDuration : 0;
        if (maxWait <= 0) {
            exec.wirePathFollower(level, step);
            PathFollower.FollowStatus fs = exec.pathFollower.startOrContinue(level, companion, ownerPos, range, sprint);
            exec.drainPathFollowerCounters();
            if (fs == PathFollower.FollowStatus.ARRIVED) {
                if (companion.isPassenger()) {
                    companion.releaseMountedSteering();
                }
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.SUCCEEDED, "Reached bound owner"));
            }
            if (fs == PathFollower.FollowStatus.BLOCKED) {
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.PATH_BLOCKED, exec.pathFollower.getLastReason()));
            }
            return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Following bound owner");
        }
        long startTick = exec.stepState.stepDispatchedTick >= 0L ? exec.stepState.stepDispatchedTick : currentTick;
        long elapsed = Math.max(0L, currentTick - startTick);
        if (elapsed >= maxWait) {
            companion.releaseAutonomousMovement();
            if (companion.isPassenger()) {
                companion.releaseMountedSteering();
            }
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.SUCCEEDED,
                "Followed bound owner for " + elapsed + " tick(s)"));
        }
        double dist = companion.position().distanceTo(owner.position());
        double dy = Math.abs(companion.getY() - owner.getY());
        if (dist <= range && dy <= 1.5) {
            exec.pathFollower.clearRouteForTransition(level, companion);
            companion.releaseAutonomousMovement();
            if (companion.isPassenger()) {
                companion.releaseMountedSteering();
            }
            return new TickOutcome(StepExecutionStatus.IN_PROGRESS,
                "Staying near bound owner (" + elapsed + "/" + maxWait + " ticks)");
        }
        if (dist > range + 1.0 || dy > 1.5) {
            exec.wirePathFollower(level, step);
            PathFollower.FollowStatus fs = exec.pathFollower.startOrContinue(level, companion, ownerPos, range, sprint);
            exec.drainPathFollowerCounters();
            if (fs == PathFollower.FollowStatus.BLOCKED) {
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.PATH_BLOCKED, exec.pathFollower.getLastReason()));
            }
            if (fs == PathFollower.FollowStatus.ARRIVED) {
                companion.releaseAutonomousMovement();
                if (companion.isPassenger()) {
                    companion.releaseMountedSteering();
                }
            }
            return new TickOutcome(StepExecutionStatus.IN_PROGRESS,
                "Following bound owner (" + elapsed + "/" + maxWait + " ticks)");
        }
        companion.releaseAutonomousMovement();
        if (companion.isPassenger()) {
            companion.releaseMountedSteering();
        }
        return new TickOutcome(StepExecutionStatus.IN_PROGRESS,
            "Holding near bound owner (" + elapsed + "/" + maxWait + " ticks)");
    }

    TickOutcome executeSelectHotbar(CompanionPlayer companion, PlanStepDto step, long currentTick) {
        if (exec.isStoppedSupplier.getAsBoolean()) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Stopped before select_hotbar"));
        }
        if (step.hotbarSlot() == null) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "select_hotbar requires hotbar_slot"));
        }
        if (companion.isUsingItem() && companion.getUsedItemHand() == InteractionHand.MAIN_HAND
            && companion.getInventory().selected != step.hotbarSlot()) {
            clearHeldUse(companion);
        }
        WorldInteractions.ActionResult res = WorldInteractions.selectHotbar(companion, step.hotbarSlot());
        if (res.ok()) {
            int selected = companion.getInventory().selected;
            exec.invalidateBorrowedScaffoldForHotbarSelection(selected);
            exec.recordExplicitToolSelection(
                companion, PacketEvidenceBus.itemIdOf(companion.getMainHandItem()), selected
            );
        }
        String opId = exec.recordOp("select_hotbar", res.ok() ? EffectsState.CONFIRMED : EffectsState.NONE,
            1, res.ok() ? 1 : 0, res.detail(), currentTick);
        return exec.finishStep(companion, new TickOutcome(res.ok() ? StepExecutionStatus.SUCCEEDED : StepExecutionStatus.FAILED,
            res.detail(), opId));
    }

    TickOutcome executeEquipItem(ServerLevel level, CompanionPlayer companion, PlanStepDto step, long currentTick) {
        if (exec.isStoppedSupplier.getAsBoolean()) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Stopped before equip_item"));
        }
        Object rawObj = step.rawExtras().get("slot");
        String rawSlot = rawObj == null ? "mainhand" : String.valueOf(rawObj).trim().toLowerCase(Locale.ROOT);
        if (rawSlot.isEmpty()) rawSlot = "mainhand";
        Integer explicitHotbar = step.hotbarSlot();
        if (explicitHotbar != null && (explicitHotbar < 0 || explicitHotbar > 8)) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                "equip_item hotbar_slot must be in 0..8"));
        }
        String targetItemId = resolveEquipItemId(companion, step, rawSlot);
        if (targetItemId == null || targetItemId.isBlank()) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.INSUFFICIENT_STOCK,
                "No usable item matching " + ActionExecutor.itemLabel(step)));
        }
        String effectiveSlot = rawSlot;
        if ("auto".equals(rawSlot)) {
            int invSlot = findInventorySlotForItem(companion, targetItemId);
            if (invSlot >= 0) {
                ItemStack st = companion.getInventory().getItem(invSlot);
                if (st.getItem() instanceof ArmorItem ai) effectiveSlot = ai.getEquipmentSlot().getName();
                else if (st.getItem() instanceof ShieldItem) effectiveSlot = "offhand";
                else effectiveSlot = "mainhand";
            } else {
                effectiveSlot = "mainhand";
            }
        }
        if (companion.isUsingItem() && (("mainhand".equals(effectiveSlot) && companion.getUsedItemHand() == InteractionHand.MAIN_HAND)
            || ("offhand".equals(effectiveSlot) && companion.getUsedItemHand() == InteractionHand.OFF_HAND))) {
            clearHeldUse(companion);
        }
        if (!"mainhand".equals(effectiveSlot)) {
            int srcInvSlot = findInventorySlotForItem(companion, targetItemId);
            EquipResult res = equipIntoArmorOrOffhand(level, companion, targetItemId, effectiveSlot, currentTick);
            if (!res.ok()) return exec.finishStep(companion, res.outcome());
            if (srcInvSlot >= 0) {
                exec.invalidateBorrowedScaffoldForSlot(srcInvSlot);
            }
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.SUCCEEDED,
                "Equipped " + targetItemId + " in slot " + effectiveSlot, res.opId()));
        }
        EquipResult res = equipItemIntoHotbar(level, companion, step.id(), targetItemId, explicitHotbar, currentTick);
        if (!res.ok()) return exec.finishStep(companion, res.outcome());
        WorldInteractions.ActionResult sel = ActionExecutor.selectHotbarIfNeeded(companion, res.targetHotbar());
        if (!sel.ok()) return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, sel.detail(), res.opId()));
        exec.invalidateBorrowedScaffoldForHotbarSelection(res.targetHotbar());
        exec.recordExplicitToolSelection(companion, targetItemId, res.targetHotbar());
        return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.SUCCEEDED,
            "Equipped " + targetItemId + " in hotbar slot " + res.targetHotbar(), res.opId()));
    }

    TickOutcome executeUseItem(@Nullable ServerLevel level, @Nullable CompanionPlayer companion, PlanStepDto step, long currentTick) {
        StepExecutionState st = exec.stepState;
        InteractionHand hand = ActionExecutor.parseHand(step.hand());
        if (hand == null) {
            clearHeldUse(companion);
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Invalid use_item hand: " + step.hand()));
        }
        EntityAndSurvivalInteractions.UseEndMode endMode = EntityAndSurvivalInteractions.parseUseEndMode(step.rawExtras());
        if (endMode == null) {
            clearHeldUse(companion);
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                "Invalid use_item end_mode: " + step.rawExtras().get("end_mode")));
        }
        SustainedUsePort port = resolvePort(companion);
        if (port == null || !port.isAvailable()) {
            clearHeldUse(companion);
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Companion unavailable for use_item"));
        }

        if (!st.actionIssued) {
            if (exec.isStoppedSupplier.getAsBoolean()) {
                clearHeldUse(companion);
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Stopped before use_item"));
            }

            if (this.heldUseSession != null) {
                HeldUseSession held = this.heldUseSession;
                if (port.isBlocking()) {
                    held.becameBlocking = true;
                }
                if (held.settled && held.naturallyCompleted) {
                    this.heldUseSession = null;
                    boolean sameHandAndJob = held.hand == hand
                        && (held.jobId == null || st.activeJobId == null || held.jobId.equals(st.activeJobId));
                    if (!sameHandAndJob) {
                        String msg = "Previous held use already completed naturally on a different hand/job; did not restart";
                        return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, msg, held.settledOpId));
                    }
                    EntityAndSurvivalInteractions.UseVerificationResult vr = held.settledResult;
                    return exec.finishStep(companion, new TickOutcome(
                        vr != null && vr.stepSucceeded() ? StepExecutionStatus.SUCCEEDED : StepExecutionStatus.FAILED,
                        vr != null ? vr.detail() : "Held use_item already completed naturally",
                        held.settledOpId));
                }
                if (held.settled && held.interrupted) {
                    this.heldUseSession = null;
                    if (endMode == EntityAndSurvivalInteractions.UseEndMode.CANCEL) {
                        return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.SUCCEEDED,
                            "Held use_item already cancelled (" + held.interruptedReason + "); did not release"));
                    }
                    return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                        "Held use_item was interrupted (" + held.interruptedReason + "); did not restart or release"));
                }
                if (!port.isUsingItem()) {
                    if (port.getLastItemUseOutcome() == CompanionPlayer.ItemUseOutcome.COMPLETED) {
                        settleHeldUseNaturalCompletion(port, held, currentTick);
                        EntityAndSurvivalInteractions.UseVerificationResult vr = held.settledResult;
                        String opId = held.settledOpId;
                        this.heldUseSession = null;
                        return exec.finishStep(companion, new TickOutcome(
                            vr != null && vr.stepSucceeded() ? StepExecutionStatus.SUCCEEDED : StepExecutionStatus.FAILED,
                            vr != null ? vr.detail() : "Held use_item completed naturally", opId));
                    }
                    clearHeldUse(companion);
                    if (endMode == EntityAndSurvivalInteractions.UseEndMode.CANCEL) {
                        return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.SUCCEEDED,
                            "Held use_item was already stopped externally; did not release"));
                    }
                    String msg = "Held use_item interrupted before " + endMode.name().toLowerCase(Locale.ROOT)
                        + "; did not restart or release";
                    String opId = exec.recordOp("use_item", EffectsState.NONE, 1, 0, msg, currentTick);
                    return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, msg, opId));
                }

                boolean activeHandMismatch = port.getUsedItemHand() != held.hand;
                String curHeldItemId = port.getItemIdInHand(held.hand);
                boolean identityMatch = !activeHandMismatch && EntityAndSurvivalInteractions.matchesHeldUseIdentity(
                    held.jobId, st.activeJobId, held.hand, hand,
                    held.selectedHotbar, port.getSelectedHotbar(),
                    held.handBefore.itemId(), curHeldItemId
                );
                if (!identityMatch) {
                    clearHeldUse(companion);
                    String msg = "Held use_item cancelled via stopUsingItem: hand, hotbar slot, or item changed; did not restart or release";
                    String opId = exec.recordOp("use_item", EffectsState.NONE, 1, 0, msg, currentTick);
                    return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, msg, opId));
                }

                int targetUseTicks = (step.useTicks() != null && step.useTicks() > 0) ? step.useTicks() : 0;
                if (endMode == EntityAndSurvivalInteractions.UseEndMode.CANCEL && targetUseTicks == 0) {
                    long elapsed = Math.max(0L, currentTick - held.startTick);
                    port.clearSustainedItemUse();
                    port.broadcastInventoryChanges();
                    if (port.isBlocking()) {
                        held.becameBlocking = true;
                    }
                    EntityAndSurvivalInteractions.UseVerificationResult vr = verifyUseSnapshotOutcome(
                        port, EntityAndSurvivalInteractions.SustainedUseAction.CANCEL,
                        held.hand, held.handBefore, held.itemRef, held.totalInvCountBefore,
                        held.foodBefore, held.saturationBefore, held.healthBefore, held.effectsBefore,
                        held.posBefore, held.cooldownBefore, held.becameBlocking,
                        false, elapsed, 0, "cancel_on_end", false
                    );
                    this.heldUseSession = null;
                    this.useSession = null;
                    st.activeSustainedUse = false;
                    String opId = exec.recordOp("use_item",
                        vr.effectConfirmed() ? EffectsState.CONFIRMED : EffectsState.NONE,
                        1, vr.effectConfirmed() ? 1 : 0, vr.detail(), currentTick);
                    return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.SUCCEEDED, vr.detail(), opId));
                }

                UUID resolvedTargetUuid = held.lockedAimEntityUuid;
                boolean aimRequired = false;
                boolean requestsEntity = (step.entityUuid() != null && !step.entityUuid().isBlank())
                    || (step.entityType() != null && !step.entityType().isBlank());
                if (requestsEntity) {
                    UUID existingForLock = (step.entityUuid() != null && !step.entityUuid().isBlank())
                        ? null : held.lockedAimEntityUuid;
                    EntityAndSurvivalInteractions.TargetLockDecision lock = EntityAndSurvivalInteractions.resolveTargetLock(
                        existingForLock, step.entityUuid()
                    );
                    if (lock.invalidRequestedUuid()) {
                        clearHeldUse(companion);
                        String msg = "Invalid entity_uuid for use_item: " + step.entityUuid() + "; cancelled via stopUsingItem";
                        String opId = exec.recordOp("use_item", EffectsState.NONE, 1, 0, msg, currentTick);
                        return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, msg, opId));
                    }
                    TargetHandle target = port.resolveTarget(
                        level,
                        lock.lockedUuid() != null ? lock.lockedUuid().toString() : null,
                        lock.allowTypeFallback() ? step.entityType() : null
                    );
                    if (target == null) {
                        clearHeldUse(companion);
                        String msg = "Target entity for use_item not found or unloaded; cancelled via stopUsingItem";
                        String opId = exec.recordOp("use_item", EffectsState.NONE, 1, 0, msg, currentTick);
                        return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, msg, opId));
                    }
                    if (!target.hasLineOfSight()) {
                        clearHeldUse(companion);
                        String msg = "No line of sight to use_item target; cancelled via stopUsingItem";
                        String opId = exec.recordOp("use_item", EffectsState.NONE, 1, 0, msg, currentTick);
                        return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, msg, opId));
                    }
                    resolvedTargetUuid = target.uuid();
                    st.combatTargetUuid = resolvedTargetUuid;
                    aimRequired = (endMode == EntityAndSurvivalInteractions.UseEndMode.RELEASE);
                } else if (step.targetPos() != null) {
                    resolvedTargetUuid = null;
                    aimRequired = (endMode == EntityAndSurvivalInteractions.UseEndMode.RELEASE);
                }

                // Reuse the ORIGINAL held action without calling clearSustainedItemUse() or useItem() again.
                this.useSession = UseSession.fromHeld(held, step, st.stepDispatchedTick, endMode, resolvedTargetUuid, aimRequired);
                this.heldUseSession = null;
                st.actionIssued = true;
                st.activeSustainedUse = true;
                st.sustainedUseStartTick = held.startTick;
                st.activeSustainedUseTargetTicks = targetUseTicks;
            } else {
                if (endMode == EntityAndSurvivalInteractions.UseEndMode.CANCEL
                    && (step.useTicks() == null || step.useTicks() == 0)) {
                    boolean wasUsing = port.isUsingItem();
                    port.clearSustainedItemUse();
                    port.broadcastInventoryChanges();
                    this.useSession = null;
                    String detail = wasUsing
                        ? "Cancelled active item use via stopUsingItem (did not release)"
                        : "No active item use to cancel";
                    String opId = exec.recordOp("use_item", EffectsState.NONE, 1, 0, detail, currentTick);
                    return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.SUCCEEDED, detail, opId));
                }
                if (port.hasExternalMenuOpen()) {
                    if (port.isCursorNonEmpty()) {
                        this.useSession = null;
                        return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                            "Cursor non-empty in open container; cannot use_item"));
                    }
                    port.closeOpenContainer();
                }
                if (port.isUsingItem()) {
                    port.clearSustainedItemUse();
                }
                port.broadcastInventoryChanges();
                String heldItemId = port.getItemIdInHand(hand);
                if (heldItemId.isEmpty() || "minecraft:air".equals(heldItemId)) {
                    this.useSession = null;
                    return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "No item held in " + hand.name()));
                }

                UUID lockedTargetUuid = null;
                if ((step.entityUuid() != null && !step.entityUuid().isBlank())
                    || (step.entityType() != null && !step.entityType().isBlank())) {
                    EntityAndSurvivalInteractions.TargetLockDecision lock = EntityAndSurvivalInteractions.resolveTargetLock(
                        st.combatTargetUuid, step.entityUuid()
                    );
                    if (lock.invalidRequestedUuid()) {
                        this.useSession = null;
                        return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                            "Invalid entity_uuid for use_item: " + step.entityUuid()));
                    }
                    TargetHandle target = port.resolveTarget(
                        level,
                        lock.lockedUuid() != null ? lock.lockedUuid().toString() : null,
                        lock.allowTypeFallback() ? step.entityType() : null
                    );
                    if (target == null) {
                        this.useSession = null;
                        return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                            "Target entity for use_item not found or unloaded"));
                    }
                    lockedTargetUuid = target.uuid();
                    st.combatTargetUuid = lockedTargetUuid;
                    if (!target.hasLineOfSight()) {
                        this.useSession = null;
                        return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                            "No line of sight to target entity"));
                    }
                    Vec3 aimPoint = target.aimPoint();
                    port.stepFacingToward(aimPoint);
                    if (!target.isAimed(0F, 0F)) {
                        return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Aiming at use_item target");
                    }
                } else if (step.targetPos() != null) {
                    Vec3 targetVec = Vec3.atCenterOf(step.targetPos().toBlockPos());
                    port.stepFacingToward(targetVec);
                    if (!port.isFacingWithin(targetVec, CompanionPlayer.FACING_SNAP_DEG)) {
                        return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Aiming toward " + step.targetPos().key());
                    }
                }

                PacketEvidenceBus.SlotItemSnapshot handBefore = port.captureHandSnapshot(hand);
                Item itemRef = port.getItemRefInHand(hand);
                int useDurationTicks = port.getUseDurationTicks(hand);
                int selectedHotbar = port.getSelectedHotbar();
                int totalInvBefore = port.countAllCarriedItems();
                int foodBefore = port.getFoodLevel();
                float satBefore = port.getSaturationLevel();
                float healthBefore = port.getHealth();
                Map<String, EntityAndSurvivalInteractions.EffectSnapshot> effectsBefore = port.captureEffects();
                Vec3 posBefore = port.getPosition();
                boolean cooldownBefore = port.isOnCooldown(itemRef);

                WorldInteractions.ActionResult res = port.useItem(level, hand, exec.isStoppedSupplier);
                st.actionIssued = true;
                if (!res.ok()) {
                    this.useSession = null;
                    String opId = exec.recordOp("use_item", EffectsState.NONE, 1, 0, res.detail(), currentTick);
                    return exec.finishStep(companion, new TickOutcome(ActionExecutor.mapWorldStatus(res.status()), res.detail(), opId));
                }
                if (!port.isUsingItem()) {
                    this.useSession = null;
                    String opId = exec.recordOp("use_item", EffectsState.CONFIRMED, 1, 1, res.detail(), currentTick);
                    return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.SUCCEEDED, res.detail(), opId));
                }

                int targetUseTicks;
                if (step.useTicks() != null && step.useTicks() > 0) {
                    targetUseTicks = step.useTicks();
                } else if (endMode == EntityAndSurvivalInteractions.UseEndMode.HOLD) {
                    targetUseTicks = 0;
                } else if (useDurationTicks > 0 && useDurationTicks < 72000) {
                    targetUseTicks = useDurationTicks;
                } else {
                    port.clearSustainedItemUse();
                    this.useSession = null;
                    String msg = "Sustained item " + handBefore.itemId() + " requires positive use_ticks or end_mode='hold'";
                    String opId = exec.recordOp("use_item", EffectsState.NONE, 1, 0, msg, currentTick);
                    return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, msg, opId));
                }

                // Track sustained use on CompanionPlayer once without auto-releasing behind our back.
                port.startSustainedItemUse(hand, 0, false);
                UseSession created = new UseSession(
                    st.activeJobId, step, st.stepDispatchedTick, currentTick, hand, selectedHotbar, endMode,
                    handBefore, itemRef, totalInvBefore, foodBefore, satBefore, healthBefore,
                    effectsBefore, posBefore, cooldownBefore, lockedTargetUuid,
                    port.isBlocking(), false
                );
                if (endMode == EntityAndSurvivalInteractions.UseEndMode.HOLD && targetUseTicks == 0) {
                    st.activeSustainedUse = false;
                    this.heldUseSession = created.toHeldSession();
                    this.useSession = null;
                    EntityAndSurvivalInteractions.UseVerificationResult vr = verifyUseSnapshotOutcome(
                        port, EntityAndSurvivalInteractions.SustainedUseAction.FINISH_HOLD,
                        created.hand, created.handBefore, created.itemRef, created.totalInvCountBefore,
                        created.foodBefore, created.saturationBefore, created.healthBefore, created.effectsBefore,
                        created.posBefore, created.cooldownBefore, created.becameBlocking,
                        false, 0L, 0, "keep_holding", false
                    );
                    String opId = exec.recordOp("use_item",
                        vr.effectConfirmed() ? EffectsState.CONFIRMED : EffectsState.NONE,
                        1, vr.effectConfirmed() ? 1 : 0, vr.detail(), currentTick);
                    return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.SUCCEEDED, vr.detail(), opId));
                }

                st.activeSustainedUse = true;
                st.sustainedUseStartTick = currentTick;
                st.activeSustainedUseTargetTicks = targetUseTicks;
                this.useSession = created;
                return new TickOutcome(StepExecutionStatus.IN_PROGRESS,
                    "Using " + handBefore.itemId() + " for " + targetUseTicks + " ticks");
            }
        }

        if (this.useSession == null || !this.useSession.matchesStep(st.activeJobId, step, st.stepDispatchedTick)) {
            clearHeldUse(companion);
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                "Sustained use_item session lost; cancelled without releasing"));
        }
        UseSession session = this.useSession;
        if (port.isBlocking()) {
            session.becameBlocking = true;
        }
        long elapsed = Math.max(0L, currentTick - session.startTick);
        boolean targetInvalidated = false;
        boolean aimReady = true;
        TargetHandle trackedTarget = null;
        if (session.lockedAimEntityUuid != null) {
            trackedTarget = port.resolveTarget(level, session.lockedAimEntityUuid.toString(), null);
            if (trackedTarget == null) {
                targetInvalidated = true;
            } else {
                port.stepFacingToward(trackedTarget.aimPoint());
                aimReady = trackedTarget.hasLineOfSight() && trackedTarget.isAimed(0F, 0F);
                if (elapsed >= st.activeSustainedUseTargetTicks
                    && session.endMode == EntityAndSurvivalInteractions.UseEndMode.RELEASE
                    && !trackedTarget.hasLineOfSight()) {
                    targetInvalidated = true;
                }
            }
        } else if (step.targetPos() != null) {
            Vec3 targetVec = Vec3.atCenterOf(step.targetPos().toBlockPos());
            port.stepFacingToward(targetVec);
            aimReady = port.isFacingWithin(targetVec, CompanionPlayer.FACING_SNAP_DEG);
        }

        boolean currentlyUsing = port.isUsingItem();
        boolean handOrItemChanged = false;
        if (currentlyUsing) {
            String curItemId = port.getItemIdInHand(session.hand);
            boolean activeHandMismatch = port.getUsedItemHand() != session.hand;
            boolean hotbarSwitched = session.hand == InteractionHand.MAIN_HAND
                && port.getSelectedHotbar() != session.selectedHotbar;
            boolean itemChanged = curItemId.isEmpty()
                || "minecraft:air".equals(curItemId)
                || !curItemId.equals(session.handBefore.itemId());
            handOrItemChanged = activeHandMismatch || hotbarSwitched || itemChanged;
        }

        EntityAndSurvivalInteractions.SustainedUseTickDecision decision =
            EntityAndSurvivalInteractions.evaluateSustainedUseTick(
                exec.isStoppedSupplier.getAsBoolean(),
                handOrItemChanged,
                targetInvalidated,
                currentlyUsing,
                port.getLastItemUseOutcome(),
                elapsed,
                st.activeSustainedUseTargetTicks,
                session.endMode
            );

        if (decision.action() == EntityAndSurvivalInteractions.SustainedUseAction.CONTINUE) {
            return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Holding " + session.handBefore.itemId()
                + " (" + elapsed + "/" + st.activeSustainedUseTargetTicks + " ticks)");
        }
        if (decision.action() == EntityAndSurvivalInteractions.SustainedUseAction.RELEASE
            && session.aimRequiredBeforeRelease
            && !aimReady) {
            return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Aiming before releasing " + session.handBefore.itemId());
        }

        boolean projectileSpawned = false;
        boolean hitConfirmed = false;
        switch (decision.action()) {
            case CANCEL -> {
                port.clearSustainedItemUse();
                port.broadcastInventoryChanges();
            }
            case RELEASE -> {
                Set<UUID> prevProjectiles = port.collectNearbyOwnedProjectiles(level);
                float preHealth = trackedTarget != null ? trackedTarget.health() : Float.NaN;
                float preAbsorb = trackedTarget != null ? trackedTarget.absorption() : Float.NaN;
                int preHurt = trackedTarget != null ? trackedTarget.hurtTime() : 0;
                if (port.isUsingItem()) {
                    port.releaseUsingItem();
                }
                port.broadcastInventoryChanges();
                Set<UUID> newProjectiles = new HashSet<>(port.collectNearbyOwnedProjectiles(level));
                newProjectiles.removeAll(prevProjectiles);
                projectileSpawned = !newProjectiles.isEmpty();
                if (projectileSpawned && trackedTarget != null) {
                    hitConfirmed = port.hasConfirmedImmediateHit(newProjectiles, trackedTarget, preHealth, preAbsorb, preHurt);
                }
            }
            case FINISH_HOLD -> {
                st.activeSustainedUse = false;
                this.heldUseSession = session.toHeldSession();
                port.broadcastInventoryChanges();
            }
            case NATURAL_COMPLETE, INTERRUPTED -> port.broadcastInventoryChanges();
            case CONTINUE -> {}
        }

        if (port.isBlocking()) {
            session.becameBlocking = true;
        }
        EntityAndSurvivalInteractions.UseVerificationResult vr = verifyUseSnapshotOutcome(
            port, decision.action(), session.hand, session.handBefore, session.itemRef,
            session.totalInvCountBefore, session.foodBefore, session.saturationBefore,
            session.healthBefore, session.effectsBefore, session.posBefore, session.cooldownBefore,
            session.becameBlocking, projectileSpawned, elapsed, st.activeSustainedUseTargetTicks,
            decision.reason(), hitConfirmed
        );
        this.useSession = null;
        String opId = exec.recordOp("use_item",
            vr.effectConfirmed() ? EffectsState.CONFIRMED : EffectsState.NONE,
            1, vr.effectConfirmed() ? 1 : 0, vr.detail(), currentTick);
        return exec.finishStep(companion, new TickOutcome(
            vr.stepSucceeded() ? StepExecutionStatus.SUCCEEDED : StepExecutionStatus.FAILED,
            vr.detail(), opId));
    }

    TickOutcome executeEat(ServerLevel level, CompanionPlayer companion, PlanStepDto step, long currentTick) {
        StepExecutionState st = exec.stepState;
        InteractionHand hand = ActionExecutor.parseHand(step.hand());
        if (hand == null) {
            useSession = null;
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Invalid eat hand: " + step.hand()));
        }
        if (!st.actionIssued) {
            if (exec.isStoppedSupplier.getAsBoolean()) {
                companion.clearSustainedItemUse();
                useSession = null;
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Stopped before eat"));
            }
            if (companion.isUsingItem() || this.heldUseSession != null) {
                clearHeldUse(companion);
            }
            if (companion.containerMenu != companion.inventoryMenu) {
                if (!companion.containerMenu.getCarried().isEmpty()) {
                    useSession = null;
                    return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Cursor non-empty; cannot eat"));
                }
                exec.closeOpenContainer(companion);
            }
            EntityAndSurvivalInteractions.FoodSelectResult food = EntityAndSurvivalInteractions.prepareEdibleHand(
                companion, hand, step.itemId(), step.itemTag()
            );
            if (!food.ok()) {
                useSession = null;
                return exec.finishStep(companion, new TickOutcome(ActionExecutor.mapEntityStatus(food.status()), food.detail()));
            }
            exec.menuSession.invalidateSelfView();
            ItemStack foodStack = companion.getItemInHand(food.hand());
            PacketEvidenceBus.SlotItemSnapshot handBefore = PacketEvidenceBus.captureItemStack(-1, foodStack);
            Item itemRef = foodStack.getItem();
            int selectedHotbar = companion.getInventory().selected;
            int totalInvBefore = countAllCarriedItems(companion);
            int foodBefore = companion.getFoodData().getFoodLevel();
            float satBefore = companion.getFoodData().getSaturationLevel();
            float healthBefore = companion.getHealth();
            Map<String, EntityAndSurvivalInteractions.EffectSnapshot> effectsBefore = captureEffects(companion);
            Vec3 posBefore = companion.position();

            WorldInteractions.ActionResult res = WorldInteractions.useItem(level, companion, food.hand(), exec.isStoppedSupplier);
            st.actionIssued = true;
            if (!res.ok()) {
                useSession = null;
                String opId = exec.recordOp("eat", EffectsState.NONE, 1, 0, res.detail(), currentTick);
                return exec.finishStep(companion, new TickOutcome(ActionExecutor.mapWorldStatus(res.status()), res.detail(), opId));
            }
            if (companion.isUsingItem()) {
                companion.startSustainedItemUse(food.hand(), 0, false);
                st.activeSustainedUse = true;
                st.sustainedUseStartTick = currentTick;
                st.activeSustainedUseTargetTicks = Math.max(food.useDurationTicks(), step.useTicks() != null ? step.useTicks() : 0);
                useSession = new UseSession(
                    st.activeJobId, step, st.stepDispatchedTick, food.hand(), selectedHotbar,
                    EntityAndSurvivalInteractions.UseEndMode.RELEASE, handBefore, itemRef,
                    totalInvBefore, foodBefore, satBefore, healthBefore, effectsBefore, posBefore, false, null
                );
                return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Eating " + food.itemId());
            }
            PacketEvidenceBus.SlotItemSnapshot handAfter = PacketEvidenceBus.captureItemStack(-1, companion.getItemInHand(food.hand()));
            boolean stackConsumed = !handAfter.itemId().equals(handBefore.itemId()) || handAfter.count() < handBefore.count();
            boolean foodInc = companion.getFoodData().getFoodLevel() > foodBefore;
            boolean satInc = companion.getFoodData().getSaturationLevel() > satBefore + 1e-4F;
            boolean effOrPos = EntityAndSurvivalInteractions.hasMeaningfulEffectChange(effectsBefore, captureEffects(companion), 0L)
                || companion.position().distanceToSqr(posBefore) > 0.25;
            EntityAndSurvivalInteractions.UseVerificationResult vr = EntityAndSurvivalInteractions.verifyEatOutcome(
                companion.getLastItemUseOutcome(), true, stackConsumed, foodInc, satInc, effOrPos
            );
            useSession = null;
            String opId = exec.recordOp("eat", vr.effectConfirmed() ? EffectsState.CONFIRMED : EffectsState.NONE,
                1, vr.effectConfirmed() ? 1 : 0, vr.detail(), currentTick);
            return exec.finishStep(companion, new TickOutcome(
                vr.stepSucceeded() ? StepExecutionStatus.SUCCEEDED : StepExecutionStatus.FAILED, vr.detail(), opId));
        }

        if (exec.isStoppedSupplier.getAsBoolean()) {
            companion.clearSustainedItemUse();
            useSession = null;
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Stopped while eating"));
        }
        if (useSession == null || !useSession.matchesStep(st.activeJobId, step, st.stepDispatchedTick)) {
            companion.clearSustainedItemUse();
            useSession = null;
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Eat session lost; cancelled"));
        }
        UseSession session = useSession;
        long elapsed = Math.max(0L, currentTick - st.sustainedUseStartTick);
        if (companion.isUsingItem()) {
            ItemStack curStack = companion.getItemInHand(session.hand);
            boolean handMismatch = companion.getUsedItemHand() != session.hand
                || (session.hand == InteractionHand.MAIN_HAND && companion.getInventory().selected != session.selectedHotbar)
                || curStack.isEmpty()
                || !PacketEvidenceBus.itemIdOf(curStack).equals(session.handBefore.itemId());
            if (handMismatch) {
                companion.clearSustainedItemUse();
                useSession = null;
                String msg = "Eat cancelled: active hand or food item changed";
                String opId = exec.recordOp("eat", EffectsState.NONE, 1, 0, msg, currentTick);
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, msg, opId));
            }
            if (elapsed <= st.activeSustainedUseTargetTicks + 40L) {
                return new TickOutcome(StepExecutionStatus.IN_PROGRESS,
                    "Eating " + session.handBefore.itemId() + " (" + elapsed + "/" + st.activeSustainedUseTargetTicks + " ticks)");
            }
            companion.clearSustainedItemUse();
            companion.inventoryMenu.broadcastChanges();
            useSession = null;
            String msg = "Timed out while eating " + session.handBefore.itemId() + " after " + elapsed + " ticks";
            String opId = exec.recordOp("eat", EffectsState.NONE, 1, 0, msg, currentTick);
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, msg, opId));
        }
        companion.inventoryMenu.broadcastChanges();
        PacketEvidenceBus.SlotItemSnapshot handAfter = PacketEvidenceBus.captureItemStack(-1, companion.getItemInHand(session.hand));
        boolean stackConsumed = !handAfter.itemId().equals(session.handBefore.itemId())
            || handAfter.count() < session.handBefore.count();
        boolean foodInc = companion.getFoodData().getFoodLevel() > session.foodBefore;
        boolean satInc = companion.getFoodData().getSaturationLevel() > session.saturationBefore + 1e-4F;
        boolean effOrPos = EntityAndSurvivalInteractions.hasMeaningfulEffectChange(session.effectsBefore, captureEffects(companion), elapsed)
            || companion.position().distanceToSqr(session.posBefore) > 0.25;
        EntityAndSurvivalInteractions.UseVerificationResult vr = EntityAndSurvivalInteractions.verifyEatOutcome(
            companion.getLastItemUseOutcome(), false, stackConsumed, foodInc, satInc, effOrPos
        );
        useSession = null;
        String opId = exec.recordOp("eat", vr.effectConfirmed() ? EffectsState.CONFIRMED : EffectsState.NONE,
            1, vr.effectConfirmed() ? 1 : 0, vr.detail(), currentTick);
        return exec.finishStep(companion, new TickOutcome(
            vr.stepSucceeded() ? StepExecutionStatus.SUCCEEDED : StepExecutionStatus.FAILED, vr.detail(), opId));
    }

    TickOutcome executeAttackEntity(
        ServerLevel level, CompanionPlayer companion, @Nullable ServerPlayer boundOwner, PlanStepDto step, long currentTick
    ) {
        StepExecutionState st = exec.stepState;
        CombatSession session = ensureCombatSession(st, step);
        long maxCombatTicks = step.maxWaitTicks() != null ? Math.max(20, step.maxWaitTicks()) : 200L;
        int maxHits = (step.count() != null && step.count() > 0) ? step.count() : Integer.MAX_VALUE;
        if (exec.isStoppedSupplier.getAsBoolean()) {
            if (companion.isUsingItem()) companion.clearSustainedItemUse();
            combatSession = null;
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Stopped before attack_entity"));
        }
        if (companion.containerMenu != companion.inventoryMenu) {
            combatSession = null;
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                "Container or entity menu is open; close menu before attack_entity"));
        }

        UUID locked = session.lockedTargetUuid != null ? session.lockedTargetUuid : st.combatTargetUuid;
        EntityAndSurvivalInteractions.TargetLockDecision lock = EntityAndSurvivalInteractions.resolveTargetLock(
            locked, step.entityUuid()
        );
        if (lock.invalidRequestedUuid()) {
            if (companion.isUsingItem()) companion.clearSustainedItemUse();
            combatSession = null;
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                "Invalid entity_uuid for attack_entity: " + step.entityUuid()));
        }
        String uuidFilter = lock.lockedUuid() != null ? lock.lockedUuid().toString() : null;
        String typeFilter = lock.allowTypeFallback() ? step.entityType() : null;
        double reach = step.range() != null ? step.range() : EntityAndSurvivalInteractions.DEFAULT_ATTACK_REACH;

        Entity target = EntityAndSurvivalInteractions.resolveTargetEntity(level, companion, uuidFilter, typeFilter, 16.0);
        if (target == null) {
            if (companion.isUsingItem()) companion.clearSustainedItemUse();
            companion.releaseAutonomousMovement();
            int hits = session.confirmedHits;
            combatSession = null;
            if (hits > 0 && lock.lockedUuid() != null) {
                Entity raw = level.getEntity(lock.lockedUuid());
                if (raw == null || !raw.isAlive() || raw.isRemoved()) {
                    return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.SUCCEEDED,
                        "Target defeated after " + hits + " hit(s)"));
                }
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                    "Locked target moved into unloaded chunk after " + hits + " hit(s)"));
            }
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                "Target entity not found or unloaded"));
        }

        // Strictly lock target identity by UUID on first acquisition; never swap to another entity.
        session.lockedTargetUuid = target.getUUID();
        st.combatTargetUuid = target.getUUID();

        EntityAndSurvivalInteractions.EntityAimCheckResult check = EntityAndSurvivalInteractions.checkAttackPreconditionsDetailed(
            level, companion, exec.accessPolicy, boundOwner, target.getUUID().toString(), null, reach
        );
        if (check.status() == EntityAndSurvivalInteractions.Status.PROTECTION_DENIED) {
            if (companion.isUsingItem()) companion.clearSustainedItemUse();
            companion.releaseAutonomousMovement();
            combatSession = null;
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.PROTECTION_DENIED, check.detail()));
        }

        String curMainId = PacketEvidenceBus.itemIdOf(companion.getMainHandItem());
        int curHotbar = companion.getInventory().selected;
        boolean needsWeaponPrep = !session.weaponPrepared
            || curHotbar != session.equippedHotbar
            || !Objects.equals(curMainId, session.equippedWeaponId);
        if (needsWeaponPrep) {
            PacketEvidenceBus.SlotItemSnapshot mainBefore = PacketEvidenceBus.captureItemStack(
                curHotbar, companion.getMainHandItem()
            );
            TickOutcome weaponErr = maybeAutoEquipBestMeleeWeapon(level, companion, step, currentTick);
            if (weaponErr != null) {
                combatSession = null;
                return weaponErr;
            }
            session.weaponPrepared = true;
            session.equippedHotbar = companion.getInventory().selected;
            session.equippedWeaponId = PacketEvidenceBus.itemIdOf(companion.getMainHandItem());
            PacketEvidenceBus.SlotItemSnapshot mainAfter = PacketEvidenceBus.captureItemStack(
                session.equippedHotbar, companion.getMainHandItem()
            );
            if (!mainAfter.equals(mainBefore)) {
                EntityAndSurvivalInteractions.EntityAimResolution aimNow = check.aim();
                Vec3 lookAt = (aimNow != null && aimNow.aimPoint() != null)
                    ? aimNow.aimPoint() : target.getBoundingBox().getCenter();
                companion.stepFacingToward(lookAt, CompanionPlayer.FacingOwner.AIM);
                return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Equipped melee weapon; waiting for attack readiness");
            }
        }

        EntityAndSurvivalInteractions.EntityAimResolution aim = check.aim();
        Vec3 aimPoint = (aim != null && aim.aimPoint() != null) ? aim.aimPoint() : target.getBoundingBox().getCenter();
        boolean timedOut = (currentTick - st.stepDispatchedTick) >= maxCombatTicks;

        if (aim == null || !aim.inReach() || !aim.hasLineOfSight()) {
            if (timedOut) {
                if (companion.isUsingItem()) companion.clearSustainedItemUse();
                companion.releaseAutonomousMovement();
                int hits = session.confirmedHits;
                combatSession = null;
                return exec.finishStep(companion, new TickOutcome(
                    hits > 0 ? StepExecutionStatus.SUCCEEDED : StepExecutionStatus.FAILED,
                    hits > 0 ? ("Attack finished after " + hits + " hit(s) (target moved out of reach)") : check.detail()));
            }
            if (ActionExecutor.shouldAutoApproach(step)) {
                if (aim != null && (aim.hasLineOfSight() || aim.distance() <= 8.0)) {
                    companion.stepFacingToward(aimPoint, CompanionPlayer.FacingOwner.AIM);
                }
                TickOutcome approach = exec.maybeApproachPos(
                    level, companion, step, BlockPosDto.from(target.blockPosition()),
                    Math.max(1.5, reach - 0.6), "attack_entity"
                );
                if (approach != null) {
                    if (approach.status() == StepExecutionStatus.IN_PROGRESS) {
                        session.consecutiveUnreachableArrivals = 0;
                    } else {
                        if (companion.isUsingItem()) companion.clearSustainedItemUse();
                        combatSession = null;
                    }
                    return approach;
                }
                session.consecutiveUnreachableArrivals++;
                if (session.consecutiveUnreachableArrivals == 1) {
                    TickOutcome tighter = exec.maybeApproachPos(
                        level, companion, step, BlockPosDto.from(target.blockPosition()),
                        1.0, "attack_entity"
                    );
                    if (tighter != null) {
                        if (tighter.status() != StepExecutionStatus.IN_PROGRESS) {
                            if (companion.isUsingItem()) companion.clearSustainedItemUse();
                            combatSession = null;
                        }
                        return tighter;
                    }
                    return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Tightening approach to combat target");
                }
                if (companion.isUsingItem()) companion.clearSustainedItemUse();
                companion.releaseAutonomousMovement();
                combatSession = null;
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.PATH_BLOCKED,
                    "Reached combat target vicinity without live reach/LOS: " + check.detail()));
            }
            combatSession = null;
            return exec.finishStep(companion, new TickOutcome(ActionExecutor.mapEntityStatus(check.status()), check.detail()));
        }

        // Target is in reach with live LOS: track aim every tick and keep footwork responsive.
        session.consecutiveUnreachableArrivals = 0;
        companion.stepFacingToward(aimPoint, CompanionPlayer.FacingOwner.AIM);
        if (check.status() == EntityAndSurvivalInteractions.Status.IN_PROGRESS) {
            if (timedOut) {
                if (companion.isUsingItem()) companion.clearSustainedItemUse();
                companion.releaseAutonomousMovement();
                int hits = session.confirmedHits;
                combatSession = null;
                return exec.finishStep(companion, new TickOutcome(
                    hits > 0 ? StepExecutionStatus.SUCCEEDED : StepExecutionStatus.FAILED,
                    hits > 0 ? ("Attack finished after " + hits + " hit(s)") : "Timed out waiting for attack cooldown"));
            }
            if (ActionExecutor.shouldAutoApproach(step)) {
                applyCombatFootwork(companion, target, aim.distance(), reach, currentTick, session);
            }
            return new TickOutcome(StepExecutionStatus.IN_PROGRESS, check.detail());
        }

        if (!EntityAndSurvivalInteractions.isAimedAtEntity(companion, target, aimPoint, reach)) {
            if (ActionExecutor.shouldAutoApproach(step)) {
                applyCombatFootwork(companion, target, aim.distance(), reach, currentTick, session);
            }
            return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Aiming at combat target");
        }

        // Final pre-strike re-verification: stop, active hand / sustained use, live reach, LOS, cooldown.
        if (exec.isStoppedSupplier.getAsBoolean()) {
            if (companion.isUsingItem()) companion.clearSustainedItemUse();
            combatSession = null;
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Stopped before strike"));
        }
        if (companion.isUsingItem()) {
            companion.clearSustainedItemUse();
        }
        EntityAndSurvivalInteractions.EntityAimResolution finalAim = EntityAndSurvivalInteractions.resolveLiveEntityAim(
            level, companion, target, reach
        );
        boolean targetIFrames = target instanceof LivingEntity living
            && EntityAndSurvivalInteractions.isTargetInvulnerableToMelee(living.invulnerableTime);
        if (!finalAim.inReach() || !finalAim.hasLineOfSight()
            || targetIFrames
            || !EntityAndSurvivalInteractions.isAttackCooldownReady(
                companion.getAttackStrengthScale(0.5F), EntityAndSurvivalInteractions.DEFAULT_MIN_ATTACK_SCALE)) {
            return new TickOutcome(StepExecutionStatus.IN_PROGRESS,
                targetIFrames ? "Waiting for target i-frames" : "Re-verifying strike conditions");
        }

        EntityAndSurvivalInteractions.AttackOutcome res = EntityAndSurvivalInteractions.performAttackDetailed(
            companion, target, null
        );
        if (!res.ok()) {
            String opId = exec.recordOp("attack_entity", EffectsState.NONE, 1, 0, res.detail(), currentTick);
            session.consecutiveUnconfirmedHits++;
            if (maxHits == 1
                || session.consecutiveUnconfirmedHits >= MAX_CONSECUTIVE_UNCONFIRMED_STRIKES
                || timedOut
                || exec.isStoppedSupplier.getAsBoolean()) {
                companion.releaseAutonomousMovement();
                combatSession = null;
                return exec.finishStep(companion, new TickOutcome(ActionExecutor.mapEntityStatus(res.status()), res.detail(), opId));
            }
            return new TickOutcome(StepExecutionStatus.IN_PROGRESS, res.detail() + " (retrying)", opId);
        }

        session.confirmedHits++;
        session.consecutiveUnconfirmedHits = 0;
        st.combatHitsIssued = session.confirmedHits;
        companion.lockFacingForTick(CompanionPlayer.FacingOwner.AIM);
        String opId = exec.recordOp("attack_entity", EffectsState.CONFIRMED, 1, 1, res.detail(), currentTick);
        boolean goneOrDead = !target.isAlive() || target.isRemoved();
        boolean fled = !goneOrDead && target.distanceTo(companion) > 20.0;
        if (!goneOrDead && !fled && session.confirmedHits < maxHits
            && (currentTick - st.stepDispatchedTick) < maxCombatTicks
            && !exec.isStoppedSupplier.getAsBoolean()) {
            return new TickOutcome(StepExecutionStatus.IN_PROGRESS,
                "Continuing combat (hits=" + session.confirmedHits + ")", opId);
        }
        companion.releaseAutonomousMovement();
        int totalHits = session.confirmedHits;
        combatSession = null;
        String msg = goneOrDead ? "Target defeated after " + totalHits + " hit(s)"
            : (fled ? "Target fled after " + totalHits + " hit(s)"
                : "Attack finished after " + totalHits + " hit(s)");
        return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.SUCCEEDED, msg, opId));
    }

    TickOutcome executeUseEntity(ServerLevel level, CompanionPlayer companion, PlanStepDto step, long currentTick) {
        StepExecutionState st = exec.stepState;
        if (st.activeSustainedUse) return advanceEntityUse(level, companion, step, currentTick);
        CombatSession session = ensureCombatSession(st, step);
        InteractionHand hand = ActionExecutor.parseHand(step.hand());
        if (hand == null) {
            combatSession = null;
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Invalid use_entity hand: " + step.hand()));
        }
        if (exec.isStoppedSupplier.getAsBoolean() || companion.isUsingItem()) {
            combatSession = null;
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Stopped or already using an item before use_entity"));
        }
        if (companion.containerMenu != companion.inventoryMenu) {
            combatSession = null;
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                "Container or entity menu is open; close menu before use_entity"));
        }
        UUID locked = session.lockedTargetUuid != null ? session.lockedTargetUuid : st.combatTargetUuid;
        EntityAndSurvivalInteractions.TargetLockDecision lock = EntityAndSurvivalInteractions.resolveTargetLock(
            locked, step.entityUuid()
        );
        if (lock.invalidRequestedUuid()) {
            combatSession = null;
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                "Invalid entity_uuid for use_entity: " + step.entityUuid()));
        }
        String uuidFilter = lock.lockedUuid() != null ? lock.lockedUuid().toString() : null;
        String typeFilter = lock.allowTypeFallback() ? step.entityType() : null;
        double reach = step.range() != null ? step.range() : EntityAndSurvivalInteractions.MAX_ENTITY_REACH;

        Entity target = EntityAndSurvivalInteractions.resolveTargetEntity(level, companion, uuidFilter, typeFilter, 16.0);
        if (target == null) {
            if (companion.isUsingItem()) companion.clearSustainedItemUse();
            combatSession = null;
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Target entity not found or unloaded"));
        }
        session.lockedTargetUuid = target.getUUID();
        st.combatTargetUuid = target.getUUID();

        EntityAndSurvivalInteractions.EntityAimCheckResult check = EntityAndSurvivalInteractions.checkUseEntityPreconditionsDetailed(
            level, companion, exec.accessPolicy, target.getUUID().toString(), null, reach, false
        );
        if (!check.ok()) {
            if (ActionExecutor.shouldAutoApproach(step) && ActionExecutor.isOutOfReachOrLosFailure(check.detail())) {
                EntityAndSurvivalInteractions.EntityAimResolution aim = check.aim();
                if (aim != null && aim.aimPoint() != null && (aim.hasLineOfSight() || aim.distance() <= 8.0)) {
                    companion.stepFacingToward(aim.aimPoint(), CompanionPlayer.FacingOwner.AIM);
                }
                TickOutcome approach = exec.maybeApproachPos(
                    level, companion, step, BlockPosDto.from(target.blockPosition()),
                    Math.max(1.5, reach - 0.5), "use_entity"
                );
                if (approach != null) {
                    if (approach.status() == StepExecutionStatus.IN_PROGRESS) {
                        session.consecutiveUnreachableArrivals = 0;
                    } else {
                        combatSession = null;
                    }
                    return approach;
                }
                session.consecutiveUnreachableArrivals++;
                if (session.consecutiveUnreachableArrivals == 1) {
                    TickOutcome tighter = exec.maybeApproachPos(
                        level, companion, step, BlockPosDto.from(target.blockPosition()),
                        1.0, "use_entity"
                    );
                    if (tighter != null) {
                        if (tighter.status() != StepExecutionStatus.IN_PROGRESS) combatSession = null;
                        return tighter;
                    }
                    return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Tightening approach to use_entity target");
                }
                companion.releaseAutonomousMovement();
                combatSession = null;
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.PATH_BLOCKED,
                    "Reached use_entity target vicinity without live reach/LOS: " + check.detail()));
            }
            combatSession = null;
            return exec.finishStep(companion, new TickOutcome(ActionExecutor.mapEntityStatus(check.status()), check.detail()));
        }

        session.consecutiveUnreachableArrivals = 0;
        Vec3 aimPoint = (check.aim() != null && check.aim().aimPoint() != null)
            ? check.aim().aimPoint() : target.getBoundingBox().getCenter();
        companion.stepFacingToward(aimPoint, CompanionPlayer.FacingOwner.AIM);
        if (!EntityAndSurvivalInteractions.isAimedAtEntity(companion, target, aimPoint, reach)) {
            return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Aiming at use_entity target");
        }
        companion.releaseAutonomousMovement();
        AbstractContainerMenu previousMenu = companion.containerMenu;
        int previousContainerId = previousMenu != null ? previousMenu.containerId : -1;
        EntityAndSurvivalInteractions.EntityInteractResult res = EntityAndSurvivalInteractions.performInteractEntityDetailed(
            companion, target, hand, aimPoint
        );
        if (companion.containerMenu == companion.inventoryMenu) {
            if (exec.evidenceBus != null && previousMenu != companion.inventoryMenu) {
                exec.evidenceBus.onMenuClosed();
            }
            exec.clearOpenContainerTracking();
        } else if (companion.containerMenu != null
            && (res.menuOpened()
                || companion.containerMenu != previousMenu
                || companion.containerMenu.containerId != previousContainerId)) {
            BlockPosDto menuOrigin = BlockPosDto.from(target.blockPosition());
            if (exec.evidenceBus != null) {
                exec.evidenceBus.onMenuOpened(
                    companion.containerMenu.containerId, menuOrigin, AccessPolicy.dimensionIdOf(level)
                );
            }
            exec.recordOpenContainer(menuOrigin, level, companion, true);
        }
        combatSession = null;
        String opId = exec.recordOp("use_entity", res.ok() ? EffectsState.CONFIRMED : EffectsState.NONE,
            1, res.ok() ? 1 : 0, res.detail(), currentTick);
        if (res.startedUsing()) {
            st.actionIssued = true;
            st.activeOpId = opId;
            st.activeSustainedUse = companion.startSustainedItemUse(companion.getUsedItemHand(), 0, false);
            st.sustainedUseStartTick = currentTick;
            st.activeSustainedUseTargetTicks = Math.max(1, step.useTicks() == null ? 1 : step.useTicks());
            exec.markWorldWrite(currentTick);
            return new TickOutcome(StepExecutionStatus.IN_PROGRESS, res.detail(), opId);
        }
        return exec.finishStep(companion, new TickOutcome(
            res.ok() ? StepExecutionStatus.SUCCEEDED : ActionExecutor.mapEntityStatus(res.status()), res.detail(), opId));
    }

    private TickOutcome advanceEntityUse(ServerLevel level, CompanionPlayer companion, PlanStepDto step, long tick) {
        var st = exec.stepState;
        if (!companion.isUsingItem()) {
            boolean completed = companion.getLastItemUseOutcome() == CompanionPlayer.ItemUseOutcome.COMPLETED;
            return exec.finishStep(companion, new TickOutcome(completed ? StepExecutionStatus.SUCCEEDED : StepExecutionStatus.FAILED,
                completed ? "Entity use completed naturally" : "Entity use interrupted", st.activeOpId));
        }
        double reach = step.range() == null ? EntityAndSurvivalInteractions.MAX_ENTITY_REACH : step.range();
        var check = EntityAndSurvivalInteractions.checkUseEntityPreconditionsDetailed(level, companion, exec.accessPolicy,
            st.combatTargetUuid.toString(), null, reach, false);
        if (!check.ok() || exec.isStoppedSupplier.getAsBoolean() || companion.containerMenu != companion.inventoryMenu
            || !companion.inventoryMenu.getCarried().isEmpty() || companion.getUsedItemHand() != ActionExecutor.parseHand(step.hand())
            || !EntityAndSurvivalInteractions.isAimedAtEntity(companion, check.entity(), check.aim().aimPoint(), reach)) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                "Held entity interaction interrupted", st.activeOpId));
        }
        if (tick - st.sustainedUseStartTick < st.activeSustainedUseTargetTicks) {
            companion.lockFacingForTick(CompanionPlayer.FacingOwner.AIM);
            return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Holding entity interaction", st.activeOpId);
        }
        boolean cancel = "cancel".equals(step.rawExtras().get("end_mode"));
        if (cancel) companion.clearSustainedItemUse();
        else companion.releaseUsingItem();
        companion.inventoryMenu.broadcastChanges();
        exec.markWorldWrite(tick);
        return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.SUCCEEDED,
            cancel ? "Entity use cancelled" : "Entity use released", st.activeOpId));
    }

    TickOutcome executeSleep(ServerLevel level, CompanionPlayer companion, PlanStepDto step, long currentTick) {
        StepExecutionState st = exec.stepState;
        if (!st.actionIssued) {
            if (exec.isStoppedSupplier.getAsBoolean()) {
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Stopped before sleep"));
            }
            if (ActionExecutor.shouldAutoApproach(step) && step.targetPos() != null
                && companion.position().distanceTo(Vec3.atCenterOf(step.targetPos().toBlockPos())) > 3.5) {
                TickOutcome approach = exec.maybeApproachPos(level, companion, step, step.targetPos(), 2.5, "sleep");
                if (approach != null) return approach;
            }
            companion.releaseAutonomousMovement();
            st.sleepMaxWaitTicks = step.maxWaitTicks() != null ? step.maxWaitTicks() : 0;
            EntityAndSurvivalInteractions.SleepStartResult res = EntityAndSurvivalInteractions.startSleepInNearestOrTargetBed(
                level, companion, exec.accessPolicy, step.targetPos(), headDto -> {}
            );
            st.actionIssued = true;
            if (!res.ok() && !companion.isSleeping()) {
                String opId = exec.recordOp("sleep", EffectsState.NONE, 1, 0, res.detail(), currentTick);
                return exec.finishStep(companion, new TickOutcome(ActionExecutor.mapEntityStatus(res.status()), res.detail(), opId));
            }
            String opId = exec.recordOp("sleep", EffectsState.CONFIRMED, 1, 1, res.detail(), currentTick);
            st.activeOpId = opId;
            if (st.sleepMaxWaitTicks <= 0) {
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.SUCCEEDED, res.detail(), opId));
            }
            return new TickOutcome(StepExecutionStatus.SLEEPING, res.detail(), opId);
        }
        if (exec.isStoppedSupplier.getAsBoolean()) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Stopped while sleeping"));
        }
        if (!companion.isSleeping() || currentTick - st.stepDispatchedTick >= Math.max(0, st.sleepMaxWaitTicks - 1)) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.SUCCEEDED, "Sleep completed", st.activeOpId));
        }
        return new TickOutcome(StepExecutionStatus.SLEEPING, "Companion sleeping", st.activeOpId);
    }

    TickOutcome executeMountEntity(ServerLevel level, CompanionPlayer companion, PlanStepDto step, long currentTick) {
        StepExecutionState st = exec.stepState;
        CombatSession session = ensureCombatSession(st, step);
        if (exec.isStoppedSupplier.getAsBoolean()) {
            if (companion.isUsingItem()) companion.clearSustainedItemUse();
            combatSession = null;
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Stopped before mount_entity"));
        }
        UUID locked = session.lockedTargetUuid != null ? session.lockedTargetUuid : st.combatTargetUuid;
        EntityAndSurvivalInteractions.TargetLockDecision lock = EntityAndSurvivalInteractions.resolveTargetLock(
            locked, step.entityUuid()
        );
        if (lock.invalidRequestedUuid()) {
            combatSession = null;
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                "Invalid entity_uuid for mount_entity: " + step.entityUuid()));
        }
        String uuidFilter = lock.lockedUuid() != null ? lock.lockedUuid().toString() : null;
        String typeFilter = lock.allowTypeFallback() ? step.entityType() : null;
        double reach = step.range() != null ? step.range() : EntityAndSurvivalInteractions.MAX_ENTITY_REACH;
        Entity target = EntityAndSurvivalInteractions.resolveTargetEntity(level, companion, uuidFilter, typeFilter, 16.0);
        if (target == null) {
            if (companion.isUsingItem()) companion.clearSustainedItemUse();
            combatSession = null;
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Target entity not found or unloaded"));
        }
        session.lockedTargetUuid = target.getUUID();
        st.combatTargetUuid = target.getUUID();

        EntityAndSurvivalInteractions.EntityAimCheckResult check = EntityAndSurvivalInteractions.checkUseEntityPreconditionsDetailed(
            level, companion, exec.accessPolicy, target.getUUID().toString(), null, reach, true
        );
        if (!check.ok()) {
            if (ActionExecutor.shouldAutoApproach(step) && ActionExecutor.isOutOfReachOrLosFailure(check.detail())) {
                TickOutcome approach = exec.maybeApproachPos(
                    level, companion, step, BlockPosDto.from(target.blockPosition()), 2.5, "mount_entity"
                );
                if (approach != null) {
                    if (approach.status() == StepExecutionStatus.IN_PROGRESS) {
                        session.consecutiveUnreachableArrivals = 0;
                    } else {
                        combatSession = null;
                    }
                    return approach;
                }
                session.consecutiveUnreachableArrivals++;
                if (session.consecutiveUnreachableArrivals == 1) {
                    TickOutcome tighter = exec.maybeApproachPos(
                        level, companion, step, BlockPosDto.from(target.blockPosition()), 1.0, "mount_entity"
                    );
                    if (tighter != null) {
                        if (tighter.status() != StepExecutionStatus.IN_PROGRESS) combatSession = null;
                        return tighter;
                    }
                    return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Tightening approach to mount_entity target");
                }
                companion.releaseAutonomousMovement();
                combatSession = null;
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.PATH_BLOCKED,
                    "Reached mount_entity target vicinity without live reach/LOS: " + check.detail()));
            }
            combatSession = null;
            return exec.finishStep(companion, new TickOutcome(ActionExecutor.mapEntityStatus(check.status()), check.detail()));
        }
        session.consecutiveUnreachableArrivals = 0;
        Vec3 aimPoint = (check.aim() != null && check.aim().aimPoint() != null)
            ? check.aim().aimPoint() : target.getBoundingBox().getCenter();
        companion.stepFacingToward(aimPoint, CompanionPlayer.FacingOwner.AIM);
        if (!EntityAndSurvivalInteractions.isAimedAtEntity(companion, target, aimPoint, reach)) {
            return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Aiming at mount_entity target");
        }
        if (companion.isUsingItem()) {
            companion.clearSustainedItemUse();
        }
        companion.releaseAutonomousMovement();
        companion.setShiftKeyDown(false);
        EntityAndSurvivalInteractions.EntityInteractResult res = EntityAndSurvivalInteractions.performInteractEntityDetailed(
            companion, target, InteractionHand.MAIN_HAND, aimPoint
        );
        boolean mounted = companion.isPassenger();
        // Mount has no hold request. Cancel an incidental use without triggering release.
        if (res.startedUsing()) companion.stopUsingItem();
        combatSession = null;
        String opId = exec.recordOp("mount_entity", mounted ? EffectsState.CONFIRMED : EffectsState.NONE,
            1, mounted ? 1 : 0, res.detail(), currentTick);
        if (!mounted && !res.ok()) {
            return exec.finishStep(companion, new TickOutcome(ActionExecutor.mapEntityStatus(res.status()), res.detail(), opId));
        }
        return exec.finishStep(companion, new TickOutcome(
            mounted ? StepExecutionStatus.SUCCEEDED : StepExecutionStatus.FAILED,
            mounted ? "Mounted entity: " + res.detail() : "Mount did not attach companion to vehicle", opId));
    }

    TickOutcome executeDismount(ServerLevel level, CompanionPlayer companion, long currentTick) {
        if (exec.isStoppedSupplier.getAsBoolean()) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Stopped before dismount"));
        }
        Entity vehicle = companion.getVehicle();
        if (!companion.isPassenger() || vehicle == null) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.SUCCEEDED, "Companion is not riding any entity"));
        }
        boolean isBoat = vehicle instanceof Boat;
        Vec3 vanillaSpot = vehicle.getDismountLocationForPassenger(companion);
        BlockPos spotPos = BlockPos.containing(vanillaSpot);
        boolean actualLandingSafe = false;
        if (level.hasChunkAt(spotPos) && level.hasChunkAt(spotPos.below()) && level.hasChunkAt(spotPos.above())) {
            BlockState below = level.getBlockState(spotPos.below());
            BlockState feet = level.getBlockState(spotPos);
            BlockState head = level.getBlockState(spotPos.above());
            boolean belowSolid = !below.getCollisionShape(level, spotPos.below()).isEmpty();
            boolean feetPassable = feet.getCollisionShape(level, spotPos).isEmpty();
            boolean headPassable = head.getCollisionShape(level, spotPos.above()).isEmpty();
            boolean noWallSuffocation = level.noCollision(
                companion,
                companion.getDimensions(Pose.STANDING).makeBoundingBox(vanillaSpot).deflate(1e-3)
            );
            boolean solidLanding = EntityAndSurvivalInteractions.isSafeLandingClearance(
                belowSolid, EntityAndSurvivalInteractions.isHazardBlock(below),
                feetPassable, EntityAndSurvivalInteractions.isHazardBlock(feet),
                headPassable, EntityAndSurvivalInteractions.isHazardBlock(head)
            );
            boolean waterLanding = isBoat && EntityAndSurvivalInteractions.isSafeBoatWaterLanding(
                EntityAndSurvivalInteractions.isHazardBlock(below),
                feet.getFluidState().is(FluidTags.WATER),
                below.getFluidState().is(FluidTags.WATER),
                feetPassable, EntityAndSurvivalInteractions.isHazardBlock(feet),
                headPassable, EntityAndSurvivalInteractions.isHazardBlock(head)
            );
            actualLandingSafe = noWallSuffocation && (solidLanding || waterLanding);
        }
        if (!actualLandingSafe) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                "Actual dismount landing spot is unsafe"));
        }
        EntityAndSurvivalInteractions.ActionStatusResult res = EntityAndSurvivalInteractions.performDismount(companion);
        if (res.ok()) {
            companion.releaseMountedSteering();
            companion.releaseAutonomousMovement();
        }
        String opId = exec.recordOp("dismount", res.ok() ? EffectsState.CONFIRMED : EffectsState.NONE,
            1, res.ok() ? 1 : 0, res.detail(), currentTick);
        return exec.finishStep(companion, new TickOutcome(ActionExecutor.mapEntityStatus(res.status()), res.detail(), opId));
    }

    TickOutcome executeSay(MinecraftServer server, CompanionPlayer companion, PlanStepDto step) {
        String text = step.text() != null ? step.text() : "";
        ActionExecutor.emitCompanionSay(server, companion.getGameProfile().getName(), text);
        return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.SUCCEEDED, "Sent chat message"));
    }

    @Nullable
    private TickOutcome maybeAutoEquipBestMeleeWeapon(
        ServerLevel level, CompanionPlayer companion, PlanStepDto step, long currentTick
    ) {
        var inv = companion.getInventory();
        int selected = inv.selected;
        int bestSlot = -1;
        double bestScore = -1.0;
        for (int slot = 0; slot < Math.min(36, inv.items.size()); slot++) {
            ItemStack st = inv.items.get(slot);
            if (st.isEmpty() || !ActionExecutor.isStackUsable(st)) continue;
            double dmg = 1.0;
            for (AttributeModifier mod : st.getAttributeModifiers(EquipmentSlot.MAINHAND).get(Attributes.ATTACK_DAMAGE)) {
                if (mod.getOperation() == AttributeModifier.Operation.ADDITION) dmg += mod.getAmount();
            }
            if (dmg <= 1.0 && !(st.getItem() instanceof SwordItem)) continue;
            double score = dmg * 100.0 + (st.getItem() instanceof SwordItem ? 10.0 : 0.0)
                + (slot == selected ? 2.0 : (slot < 9 ? 1.0 : 0.0));
            if (score > bestScore) {
                bestScore = score;
                bestSlot = slot;
            }
        }
        if (bestSlot < 0 || bestSlot == selected) return null;
        if (companion.isUsingItem() && companion.getUsedItemHand() == InteractionHand.MAIN_HAND) {
            companion.clearSustainedItemUse();
        }
        if (bestSlot < 9) {
            WorldInteractions.ActionResult sel = ActionExecutor.selectHotbarIfNeeded(companion, bestSlot);
            return sel.ok() ? null : exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, sel.detail()));
        }
        EquipResult swap = performSelfSwapSync(level, companion, step.id(), bestSlot, selected, currentTick);
        if (!swap.ok()) return exec.finishStep(companion, swap.outcome());
        ActionExecutor.selectHotbarIfNeeded(companion, selected);
        return null;
    }

    EquipResult performSelfSwapSync(
        ServerLevel level, CompanionPlayer companion, String stepId, int mainSlotIndex, int targetHotbar, long currentTick
    ) {
        if (companion.containerMenu != companion.inventoryMenu) {
            return new EquipResult(false, new TickOutcome(StepExecutionStatus.FAILED,
                "External container menu is open; refusing self inventory SWAP"), null, targetHotbar);
        }
        MenuSession.Snapshot selfSession = exec.syncMenuSession(companion, level);
        MenuTransfers.MenuClickGateResult gate = MenuTransfers.checkSelfSwapGate(
            companion, selfSession, "self", selfSession.selfViewId(), mainSlotIndex, targetHotbar, ClickType.SWAP
        );
        if (!gate.allowed()) {
            return new EquipResult(false, new TickOutcome(StepExecutionStatus.FAILED, gate.detail()), null, targetHotbar);
        }
        String expectedViewId = selfSession.selfViewId();
        BooleanSupplier canContinue = () -> !exec.isStoppedSupplier.getAsBoolean()
            && companion.isAlive() && !companion.isRemoved()
            && companion.containerMenu == companion.inventoryMenu
            && companion.containerMenu.containerId == 0
            && companion.containerMenu.getCarried().isEmpty()
            && exec.syncMenuSession(companion, level).matchesSelfView(expectedViewId);
        var inventory = companion.getInventory();
        ItemStack expected = inventory.getItem(mainSlotIndex).copy();
        ItemStack displaced = inventory.getItem(targetHotbar).copy();
        MenuTransfers.ClickExecutionResult clickRes = MenuTransfers.executeSelfSwap(
            companion, selfSession, "self", expectedViewId, mainSlotIndex, targetHotbar, ClickType.SWAP, canContinue
        );
        if (clickRes.abortedBeforeClick()) {
            return new EquipResult(false, new TickOutcome(StepExecutionStatus.FAILED, clickRes.detail()), null, targetHotbar);
        }
        exec.menuSession.invalidateSelfView();
        boolean verified = companion.containerMenu == companion.inventoryMenu && companion.inventoryMenu.getCarried().isEmpty()
            && ItemStack.matches(expected, inventory.getItem(targetHotbar))
            && ItemStack.matches(displaced, inventory.getItem(mainSlotIndex));
        String detail = verified ? clickRes.detail() : "SWAP mismatch; inspect inventory and cursor before continuing";
        String opId = exec.recordOp("menu_click",
            verified ? (clickRes.anyMoved() ? EffectsState.CONFIRMED : EffectsState.NONE) : EffectsState.UNKNOWN,
            1, verified && clickRes.anyMoved() ? 1 : 0, detail, currentTick);
        if (!verified) return new EquipResult(false, new TickOutcome(StepExecutionStatus.FAILED, detail, opId), opId, targetHotbar);
        return new EquipResult(true, null, opId, targetHotbar);
    }

    EquipResult equipItemIntoHotbar(
        ServerLevel level, CompanionPlayer companion, String stepId, String targetItemId,
        @Nullable Integer explicitHotbarSlot, long currentTick
    ) {
        int slot = findInventorySlotForItem(companion, targetItemId, explicitHotbarSlot, null);
        return equipSlot(level, companion, stepId, targetItemId, explicitHotbarSlot, slot, currentTick);
    }

    EquipResult equipSlot(ServerLevel level, CompanionPlayer companion, String stepId, String targetItemId,
                          @Nullable Integer explicitHotbarSlot, int slot, long currentTick) {
        int targetHotbar = explicitHotbarSlot != null ? explicitHotbarSlot : companion.getInventory().selected;
        if (slot >= 9) {
            return performSelfSwapSync(level, companion, stepId, slot, targetHotbar, currentTick);
        }
        if (slot >= 0) {
            if (explicitHotbarSlot == null || slot == targetHotbar) {
                WorldInteractions.ActionResult sel = ActionExecutor.selectHotbarIfNeeded(companion, slot);
                return sel.ok() ? new EquipResult(true, null, null, slot)
                    : new EquipResult(false, new TickOutcome(StepExecutionStatus.FAILED, sel.detail()), null, slot);
            }
            int emptyMain = findEmptyMainInventorySlot(companion);
            if (emptyMain < 0) {
                return new EquipResult(false, new TickOutcome(StepExecutionStatus.FAILED,
                    "Cannot move item from hotbar slot " + slot + " to " + targetHotbar
                        + " without an empty main inventory slot"), null, targetHotbar);
            }
            EquipResult stage = performSelfSwapSync(level, companion, stepId, emptyMain, slot, currentTick);
            if (!stage.ok()) return stage;
            return performSelfSwapSync(level, companion, stepId, emptyMain, targetHotbar, currentTick);
        }
        var candidates = ActionExecutor.buildToolCandidates(companion, null, null, explicitHotbarSlot != null ? targetHotbar : -1);
        var choice = HarvestLoopPlanner.selectBestTool(candidates, targetItemId, false);
        return new EquipResult(false, new TickOutcome(StepExecutionStatus.INSUFFICIENT_STOCK,
            equipFailureDetail(targetItemId, choice.reason())), null, targetHotbar);
    }

    EquipResult equipIntoArmorOrOffhand(
        ServerLevel level, CompanionPlayer companion, String targetItemId, String targetSlot, long currentTick
    ) {
        if (companion.containerMenu != companion.inventoryMenu) {
            return new EquipResult(false, new TickOutcome(StepExecutionStatus.FAILED,
                "External container menu is open; refusing equip_item into " + targetSlot), null, -1);
        }
        if (!companion.inventoryMenu.getCarried().isEmpty()) {
            return new EquipResult(false, new TickOutcome(StepExecutionStatus.FAILED,
                "Cursor is non-empty; refusing equip_item into " + targetSlot), null, -1);
        }
        int targetMenuSlot = switch (targetSlot) {
            case "offhand" -> 45; case "head" -> 5; case "chest" -> 6; case "legs" -> 7; case "feet" -> 8; default -> -1;
        };
        if (targetMenuSlot < 0) {
            return new EquipResult(false, new TickOutcome(StepExecutionStatus.FAILED,
                "Unsupported equip slot: " + targetSlot), null, -1);
        }
        ItemStack already = switch (targetSlot) {
            case "offhand" -> companion.getOffhandItem();
            case "head" -> companion.getItemBySlot(EquipmentSlot.HEAD);
            case "chest" -> companion.getItemBySlot(EquipmentSlot.CHEST);
            case "legs" -> companion.getItemBySlot(EquipmentSlot.LEGS);
            default -> companion.getItemBySlot(EquipmentSlot.FEET);
        };
        if (!already.isEmpty() && targetItemId.equals(PacketEvidenceBus.itemIdOf(already)) && ActionExecutor.isStackUsable(already)) {
            return new EquipResult(true, null, null, -1);
        }
        int invSlot = findInventorySlotForItem(companion, targetItemId);
        if (invSlot < 0) {
            return new EquipResult(false, new TickOutcome(StepExecutionStatus.INSUFFICIENT_STOCK,
                "Item " + targetItemId + " not available for slot " + targetSlot), null, -1);
        }
        int srcMenuSlot = invSlot < 9 ? 36 + invSlot : invSlot;
        MenuTransfers.MenuSnapshot before = MenuTransfers.captureAllMenuSlotCounts(companion);
        if ("offhand".equals(targetSlot)) {
            companion.inventoryMenu.clicked(srcMenuSlot, 40, ClickType.SWAP, companion);
        } else if (companion.inventoryMenu.getSlot(targetMenuSlot).getItem().isEmpty()) {
            companion.inventoryMenu.clicked(srcMenuSlot, 0, ClickType.QUICK_MOVE, companion);
        } else {
            companion.inventoryMenu.clicked(srcMenuSlot, 0, ClickType.PICKUP, companion);
            companion.inventoryMenu.clicked(targetMenuSlot, 0, ClickType.PICKUP, companion);
            if (!companion.inventoryMenu.getCarried().isEmpty()) {
                companion.inventoryMenu.clicked(srcMenuSlot, 0, ClickType.PICKUP, companion);
            }
        }
        companion.inventoryMenu.broadcastChanges();
        exec.menuSession.invalidateSelfView();
        MenuTransfers.MenuSnapshot after = MenuTransfers.captureAllMenuSlotCounts(companion);
        if (before.diffSlotsAgainst(after).isEmpty() && !before.carriedDiffersFrom(after)) {
            return new EquipResult(false, new TickOutcome(StepExecutionStatus.FAILED,
                "Cannot equip " + targetItemId + " into slot " + targetSlot), null, -1);
        }
        String opId = exec.recordOp("equip_item", EffectsState.CONFIRMED, 1, 1,
            "Equipped " + targetItemId + " in " + targetSlot, currentTick);
        return new EquipResult(true, null, opId, -1);
    }

    @Nullable
    static String resolveEquipItemId(CompanionPlayer companion, PlanStepDto step, String targetSlot) {
        String rawItem = step.itemId() != null ? step.itemId().trim() : "";
        String rawTag = step.itemTag() != null ? step.itemTag().trim() : "";
        String spec = !rawItem.isEmpty() ? rawItem : rawTag;
        if (spec.isEmpty()) return null;
        if (!ItemMatcher.isTagSpec(spec)) return spec;
        EquipmentSlot armorFilter = switch (targetSlot) {
            case "head" -> EquipmentSlot.HEAD; case "chest" -> EquipmentSlot.CHEST;
            case "legs" -> EquipmentSlot.LEGS; case "feet" -> EquipmentSlot.FEET; default -> null;
        };
        var inv = companion.getInventory();
        String bestId = null;
        int bestRemDur = -1;
        for (int i = 0; i < Math.min(36, inv.items.size()); i++) {
            ItemStack st = inv.items.get(i);
            if (st.isEmpty() || !ActionExecutor.isStackUsable(st)) continue;
            if (armorFilter != null && (!(st.getItem() instanceof ArmorItem ai) || ai.getEquipmentSlot() != armorFilter)) continue;
            String id = PacketEvidenceBus.itemIdOf(st);
            Set<String> tags = new HashSet<>();
            st.getTags().forEach(tk -> tags.add(tk.location().toString()));
            if (!ItemMatcher.matches(spec, id, Map.of(id, tags))) continue;
            int remDur = st.isDamageableItem() ? (st.getMaxDamage() - st.getDamageValue()) : Integer.MAX_VALUE;
            if (remDur > bestRemDur) { bestRemDur = remDur; bestId = id; }
        }
        return bestId;
    }

    static int findInventorySlotForItem(CompanionPlayer companion, String itemId) {
        return findInventorySlotForItem(companion, itemId, null, null);
    }

    static int findInventorySlotForItem(CompanionPlayer companion, String itemId, @Nullable Integer target,
                                        @Nullable ItemStack rejected) {
        var inv = companion.getInventory();
        int best = -1, bestLife = -1, bestCost = Integer.MAX_VALUE;
        for (int i = 0; i < Math.min(36, inv.items.size()); i++) {
            ItemStack stack = inv.getItem(i);
            if (stack.isEmpty() || !itemId.equals(PacketEvidenceBus.itemIdOf(stack)) || !ActionExecutor.isStackUsable(stack)) continue;
            if (rejected != null && ItemStack.isSameItemSameTags(rejected, stack)) continue;
            int life = stack.isDamageableItem() ? stack.getMaxDamage() - stack.getDamageValue() : Integer.MAX_VALUE;
            int cost = target == null ? (i == inv.selected ? 0 : i < 9 ? 1 : 2) : (i == target ? 0 : i >= 9 ? 1 : 2);
            if (life > bestLife || (life == bestLife && cost < bestCost)) {
                best = i;
                bestLife = life;
                bestCost = cost;
            }
        }
        return best;
    }

    static int findEmptyMainInventorySlot(CompanionPlayer companion) {
        var menu = companion.inventoryMenu;
        for (int slotIdx = 9; slotIdx <= 35 && slotIdx < menu.slots.size(); slotIdx++) {
            var slot = menu.slots.get(slotIdx);
            if (MenuTransfers.isPlayerInventorySlot(slot, companion) && slot.getItem().isEmpty() && slot.mayPickup(companion)) {
                return slotIdx;
            }
        }
        return -1;
    }

    static String equipFailureDetail(String itemId, String reason) {
        return switch (reason) {
            case "requested_tool_reserved" -> "Item " + itemId + " is reserved";
            case "requested_tool_unusable" -> "Item " + itemId + " is broken or unusable";
            case "requested_tool_cannot_harvest" -> "Item " + itemId + " cannot correctly harvest target block";
            default -> "Item " + itemId + " not found in companion inventory";
        };
    }

    private CombatSession ensureCombatSession(StepExecutionState st, PlanStepDto step) {
        if (combatSession == null || !combatSession.matchesStep(st.activeJobId, step, st.stepDispatchedTick)) {
            combatSession = new CombatSession(st.activeJobId, step, st.stepDispatchedTick);
        }
        return combatSession;
    }

    private static void applyCombatFootwork(
        CompanionPlayer companion,
        Entity target,
        double boxDistance,
        double reach,
        long currentTick,
        CombatSession session
    ) {
        if (companion.isPassenger() || companion.isSleeping()) {
            return;
        }
        if (currentTick - session.lastStrafeFlipTick >= 20L) {
            session.strafeSign = -session.strafeSign;
            session.lastStrafeFlipTick = currentTick;
        }
        Vec3 targetVel = target.getDeltaMovement();
        EntityAndSurvivalInteractions.CombatFootwork fw = EntityAndSurvivalInteractions.computeCombatFootwork(
            companion.getX(), companion.getZ(),
            target.getX(), target.getZ(),
            targetVel.x, targetVel.z,
            boxDistance, reach, companion.isUsingItem(), session.strafeSign
        );
        if (!fw.shouldMove()) {
            companion.releaseAutonomousMovement();
            return;
        }
        double probeX = companion.getX() + fw.vx() * 2.5;
        double probeZ = companion.getZ() + fw.vz() * 2.5;
        if (!companion.hasSafeFootprint(probeX, probeZ)) {
            if ("strafe".equals(fw.mode())) {
                session.strafeSign = -session.strafeSign;
                session.lastStrafeFlipTick = currentTick;
                fw = EntityAndSurvivalInteractions.computeCombatFootwork(
                    companion.getX(), companion.getZ(),
                    target.getX(), target.getZ(),
                    targetVel.x, targetVel.z,
                    boxDistance, reach, companion.isUsingItem(), session.strafeSign
                );
                if (!fw.shouldMove()
                    || !companion.hasSafeFootprint(companion.getX() + fw.vx() * 2.5, companion.getZ() + fw.vz() * 2.5)) {
                    companion.releaseAutonomousMovement();
                    return;
                }
            } else {
                companion.releaseAutonomousMovement();
                return;
            }
        }
        companion.setMovementMotion(fw.vx(), fw.vz(), false, fw.sprint(), false, false, false, false);
    }

    private static int countAllCarriedItems(CompanionPlayer companion) {
        int total = ActionExecutor.countInventoryItems(companion);
        if (companion != null && companion.getInventory() != null) {
            for (ItemStack st : companion.getInventory().offhand) {
                if (st != null && !st.isEmpty()) {
                    total += st.getCount();
                }
            }
        }
        return total;
    }

    static Set<UUID> collectNearbyOwnedProjectiles(ServerLevel level, CompanionPlayer companion) {
        Set<UUID> ids = new HashSet<>();
        for (Projectile p : level.getEntitiesOfClass(
            Projectile.class, companion.getBoundingBox().inflate(3.0),
            proj -> proj.isAlive() && !proj.isRemoved() && proj.getOwner() == companion
        )) {
            ids.add(p.getUUID());
        }
        return ids;
    }

    private static Map<String, EntityAndSurvivalInteractions.EffectSnapshot> captureEffects(CompanionPlayer companion) {
        Map<String, EntityAndSurvivalInteractions.EffectSnapshot> out = new HashMap<>();
        for (MobEffectInstance eff : companion.getActiveEffects()) {
            if (eff == null) continue;
            out.put(eff.getDescriptionId(),
                new EntityAndSurvivalInteractions.EffectSnapshot(eff.getAmplifier(), eff.getDuration()));
        }
        return out;
    }
}
