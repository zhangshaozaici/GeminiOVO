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

    private static final class UseSession {
        @Nullable final String jobId;
        final PlanStepDto step;
        final long dispatchedTick;
        final InteractionHand hand;
        final int selectedHotbar;
        final EntityAndSurvivalInteractions.UseEndMode endMode;
        final PacketEvidenceBus.SlotItemSnapshot handBefore;
        final Item itemRef;
        final int totalInvCountBefore;
        final int foodBefore;
        final float saturationBefore;
        final float healthBefore;
        final Map<String, EntityAndSurvivalInteractions.EffectSnapshot> effectsBefore;
        final Vec3 posBefore;
        final boolean cooldownBefore;
        @Nullable UUID lockedAimEntityUuid;
        boolean becameBlocking;

        UseSession(
            @Nullable String jobId,
            PlanStepDto step,
            long dispatchedTick,
            InteractionHand hand,
            int selectedHotbar,
            EntityAndSurvivalInteractions.UseEndMode endMode,
            PacketEvidenceBus.SlotItemSnapshot handBefore,
            Item itemRef,
            int totalInvCountBefore,
            int foodBefore,
            float saturationBefore,
            float healthBefore,
            Map<String, EntityAndSurvivalInteractions.EffectSnapshot> effectsBefore,
            Vec3 posBefore,
            boolean cooldownBefore,
            @Nullable UUID lockedAimEntityUuid
        ) {
            this.jobId = jobId;
            this.step = step;
            this.dispatchedTick = dispatchedTick;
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
    @Nullable private CombatSession combatSession = null;

    SurvivalActionHandler(ActionExecutor exec) {
        this.exec = exec;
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
        boolean allowClear = Boolean.TRUE.equals(step.allowClear());
        int breakBudget = allowClear ? exec.remainingBreakBudgetSupplier.getAsInt() : 0;
        exec.wirePathFollower(step, allowClear, exec.allowPlaceForStep(step));
        PathFollower.FollowStatus fs = exec.pathFollower.startOrContinue(
            level, companion, target, range, sprint, exec.accessPolicy, allowClear, breakBudget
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
            exec.wirePathFollower(step, Boolean.TRUE.equals(step.allowClear()), exec.allowPlaceForStep(step));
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
            exec.wirePathFollower(step, Boolean.TRUE.equals(step.allowClear()), exec.allowPlaceForStep(step));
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
            companion.clearSustainedItemUse();
        }
        WorldInteractions.ActionResult res = WorldInteractions.selectHotbar(companion, step.hotbarSlot());
        if (res.ok()) {
            exec.recordExplicitToolSelection(
                companion, PacketEvidenceBus.itemIdOf(companion.getMainHandItem()), companion.getInventory().selected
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
            companion.clearSustainedItemUse();
        }
        if (!"mainhand".equals(effectiveSlot)) {
            EquipResult res = equipIntoArmorOrOffhand(level, companion, targetItemId, effectiveSlot, currentTick);
            if (!res.ok()) return exec.finishStep(companion, res.outcome());
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.SUCCEEDED,
                "Equipped " + targetItemId + " in slot " + effectiveSlot, res.opId()));
        }
        EquipResult res = equipItemIntoHotbar(level, companion, step.id(), targetItemId, explicitHotbar, currentTick);
        if (!res.ok()) return exec.finishStep(companion, res.outcome());
        WorldInteractions.ActionResult sel = ActionExecutor.selectHotbarIfNeeded(companion, res.targetHotbar());
        if (!sel.ok()) return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, sel.detail(), res.opId()));
        exec.recordExplicitToolSelection(companion, targetItemId, res.targetHotbar());
        return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.SUCCEEDED,
            "Equipped " + targetItemId + " in hotbar slot " + res.targetHotbar(), res.opId()));
    }

    TickOutcome executeUseItem(ServerLevel level, CompanionPlayer companion, PlanStepDto step, long currentTick) {
        StepExecutionState st = exec.stepState;
        InteractionHand hand = ActionExecutor.parseHand(step.hand());
        if (hand == null) {
            useSession = null;
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Invalid use_item hand: " + step.hand()));
        }
        EntityAndSurvivalInteractions.UseEndMode endMode = EntityAndSurvivalInteractions.parseUseEndMode(step.rawExtras());
        if (endMode == null) {
            useSession = null;
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                "Invalid use_item end_mode: " + step.rawExtras().get("end_mode")));
        }

        if (!st.actionIssued) {
            if (exec.isStoppedSupplier.getAsBoolean()) {
                companion.clearSustainedItemUse();
                useSession = null;
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Stopped before use_item"));
            }
            if (endMode == EntityAndSurvivalInteractions.UseEndMode.CANCEL
                && (step.useTicks() == null || step.useTicks() == 0)) {
                boolean wasUsing = companion.isUsingItem();
                companion.clearSustainedItemUse();
                companion.inventoryMenu.broadcastChanges();
                useSession = null;
                String detail = wasUsing
                    ? "Cancelled active item use via stopUsingItem (did not release)"
                    : "No active item use to cancel";
                String opId = exec.recordOp("use_item", EffectsState.NONE, 1, 0, detail, currentTick);
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.SUCCEEDED, detail, opId));
            }
            if (companion.containerMenu != companion.inventoryMenu) {
                if (!companion.containerMenu.getCarried().isEmpty()) {
                    useSession = null;
                    return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                        "Cursor non-empty in open container; cannot use_item"));
                }
                exec.closeOpenContainer(companion);
            }
            if (companion.isUsingItem()) {
                companion.clearSustainedItemUse();
            }
            companion.inventoryMenu.broadcastChanges();
            ItemStack held = companion.getItemInHand(hand);
            if (held.isEmpty()) {
                useSession = null;
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "No item held in " + hand.name()));
            }

            UUID lockedTargetUuid = null;
            if ((step.entityUuid() != null && !step.entityUuid().isBlank())
                || (step.entityType() != null && !step.entityType().isBlank())) {
                EntityAndSurvivalInteractions.TargetLockDecision lock = EntityAndSurvivalInteractions.resolveTargetLock(
                    st.combatTargetUuid, step.entityUuid()
                );
                if (lock.invalidRequestedUuid()) {
                    useSession = null;
                    return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                        "Invalid entity_uuid for use_item: " + step.entityUuid()));
                }
                Entity target = EntityAndSurvivalInteractions.resolveTargetEntity(
                    level, companion,
                    lock.lockedUuid() != null ? lock.lockedUuid().toString() : null,
                    lock.allowTypeFallback() ? step.entityType() : null,
                    64.0
                );
                if (target == null) {
                    useSession = null;
                    return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                        "Target entity for use_item not found or unloaded"));
                }
                lockedTargetUuid = target.getUUID();
                st.combatTargetUuid = lockedTargetUuid;
                EntityAndSurvivalInteractions.EntityAimResolution aim = EntityAndSurvivalInteractions.resolveLiveEntityAim(
                    level, companion, target, 64.0
                );
                if (!aim.hasLineOfSight()) {
                    useSession = null;
                    return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, aim.failureReason()));
                }
                Vec3 aimPoint = aim.aimPoint() != null ? aim.aimPoint() : target.getBoundingBox().getCenter();
                companion.stepFacingToward(aimPoint, CompanionPlayer.FacingOwner.AIM);
                if (!EntityAndSurvivalInteractions.isAimedAtEntity(companion, target, aimPoint, 64.0)) {
                    return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Aiming at use_item target");
                }
            } else if (step.targetPos() != null) {
                Vec3 targetVec = Vec3.atCenterOf(step.targetPos().toBlockPos());
                companion.stepFacingToward(targetVec, CompanionPlayer.FacingOwner.AIM);
                if (!companion.isFacingWithin(targetVec, CompanionPlayer.FACING_SNAP_DEG)) {
                    return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Aiming toward " + step.targetPos().key());
                }
            }

            PacketEvidenceBus.SlotItemSnapshot handBefore = PacketEvidenceBus.captureItemStack(-1, held);
            Item itemRef = held.getItem();
            int useDurationTicks = held.getUseDuration();
            int selectedHotbar = companion.getInventory().selected;
            int totalInvBefore = countAllCarriedItems(companion);
            int foodBefore = companion.getFoodData().getFoodLevel();
            float satBefore = companion.getFoodData().getSaturationLevel();
            float healthBefore = companion.getHealth();
            Map<String, EntityAndSurvivalInteractions.EffectSnapshot> effectsBefore = captureEffects(companion);
            Vec3 posBefore = companion.position();
            boolean cooldownBefore = companion.getCooldowns().isOnCooldown(itemRef);

            WorldInteractions.ActionResult res = WorldInteractions.useItem(level, companion, hand, exec.isStoppedSupplier);
            st.actionIssued = true;
            if (!res.ok()) {
                useSession = null;
                String opId = exec.recordOp("use_item", EffectsState.NONE, 1, 0, res.detail(), currentTick);
                return exec.finishStep(companion, new TickOutcome(ActionExecutor.mapWorldStatus(res.status()), res.detail(), opId));
            }
            if (!companion.isUsingItem()) {
                useSession = null;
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
                companion.clearSustainedItemUse();
                useSession = null;
                String msg = "Sustained item " + handBefore.itemId() + " requires positive use_ticks or end_mode='hold'";
                String opId = exec.recordOp("use_item", EffectsState.NONE, 1, 0, msg, currentTick);
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, msg, opId));
            }

            // Track sustained use on CompanionPlayer once without auto-releasing behind our back.
            companion.startSustainedItemUse(hand, 0, false);
            if (endMode == EntityAndSurvivalInteractions.UseEndMode.HOLD && targetUseTicks == 0) {
                st.activeSustainedUse = false;
                useSession = null;
                String msg = "Started holding " + handBefore.itemId() + " in " + hand.name() + " (end_mode=hold)";
                String opId = exec.recordOp("use_item", EffectsState.NONE, 1, 0, msg, currentTick);
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.SUCCEEDED, msg, opId));
            }

            st.activeSustainedUse = true;
            st.sustainedUseStartTick = currentTick;
            st.activeSustainedUseTargetTicks = targetUseTicks;
            useSession = new UseSession(
                st.activeJobId, step, st.stepDispatchedTick, hand, selectedHotbar, endMode,
                handBefore, itemRef, totalInvBefore, foodBefore, satBefore, healthBefore,
                effectsBefore, posBefore, cooldownBefore, lockedTargetUuid
            );
            return new TickOutcome(StepExecutionStatus.IN_PROGRESS,
                "Using " + handBefore.itemId() + " for " + targetUseTicks + " ticks");
        }

        if (useSession == null || !useSession.matchesStep(st.activeJobId, step, st.stepDispatchedTick)) {
            companion.clearSustainedItemUse();
            useSession = null;
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                "Sustained use_item session lost; cancelled without releasing"));
        }
        UseSession session = useSession;
        if (companion.isBlocking()) {
            session.becameBlocking = true;
        }
        long elapsed = Math.max(0L, currentTick - st.sustainedUseStartTick);
        boolean targetInvalidated = false;
        if (session.lockedAimEntityUuid != null) {
            Entity target = EntityAndSurvivalInteractions.resolveTargetEntity(
                level, companion, session.lockedAimEntityUuid.toString(), null, 64.0
            );
            if (target == null) {
                targetInvalidated = true;
            } else {
                EntityAndSurvivalInteractions.EntityAimResolution aim = EntityAndSurvivalInteractions.resolveLiveEntityAim(
                    level, companion, target, 64.0
                );
                if (aim.aimPoint() != null) {
                    companion.stepFacingToward(aim.aimPoint(), CompanionPlayer.FacingOwner.AIM);
                }
                if (elapsed >= st.activeSustainedUseTargetTicks
                    && session.endMode == EntityAndSurvivalInteractions.UseEndMode.RELEASE
                    && !aim.hasLineOfSight()) {
                    targetInvalidated = true;
                }
            }
        } else if (step.targetPos() != null) {
            companion.stepFacingToward(Vec3.atCenterOf(step.targetPos().toBlockPos()), CompanionPlayer.FacingOwner.AIM);
        }

        boolean currentlyUsing = companion.isUsingItem();
        boolean handOrItemChanged = false;
        if (currentlyUsing) {
            ItemStack curStack = companion.getItemInHand(session.hand);
            boolean activeHandMismatch = companion.getUsedItemHand() != session.hand;
            boolean hotbarSwitched = session.hand == InteractionHand.MAIN_HAND
                && companion.getInventory().selected != session.selectedHotbar;
            boolean itemChanged = curStack.isEmpty()
                || !PacketEvidenceBus.itemIdOf(curStack).equals(session.handBefore.itemId());
            handOrItemChanged = activeHandMismatch || hotbarSwitched || itemChanged;
        }

        EntityAndSurvivalInteractions.SustainedUseTickDecision decision =
            EntityAndSurvivalInteractions.evaluateSustainedUseTick(
                exec.isStoppedSupplier.getAsBoolean(),
                handOrItemChanged,
                targetInvalidated,
                currentlyUsing,
                companion.getLastItemUseOutcome(),
                elapsed,
                st.activeSustainedUseTargetTicks,
                session.endMode
            );

        if (decision.action() == EntityAndSurvivalInteractions.SustainedUseAction.CONTINUE) {
            return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Holding " + session.handBefore.itemId()
                + " (" + elapsed + "/" + st.activeSustainedUseTargetTicks + " ticks)");
        }

        boolean projectileSpawned = false;
        switch (decision.action()) {
            case CANCEL -> {
                companion.clearSustainedItemUse();
                companion.inventoryMenu.broadcastChanges();
            }
            case RELEASE -> {
                Set<UUID> prevProjectiles = collectNearbyOwnedProjectiles(level, companion);
                if (companion.isUsingItem()) {
                    companion.releaseUsingItem();
                }
                companion.inventoryMenu.broadcastChanges();
                for (UUID pid : collectNearbyOwnedProjectiles(level, companion)) {
                    if (!prevProjectiles.contains(pid)) {
                        projectileSpawned = true;
                        break;
                    }
                }
            }
            case FINISH_HOLD -> {
                st.activeSustainedUse = false;
                companion.inventoryMenu.broadcastChanges();
            }
            case NATURAL_COMPLETE, INTERRUPTED -> companion.inventoryMenu.broadcastChanges();
            case CONTINUE -> {}
        }

        if (companion.isBlocking()) {
            session.becameBlocking = true;
        }
        PacketEvidenceBus.SlotItemSnapshot handAfter = PacketEvidenceBus.captureItemStack(-1, companion.getItemInHand(session.hand));
        boolean handChanged = !handAfter.equals(session.handBefore);
        boolean invChanged = countAllCarriedItems(companion) != session.totalInvCountBefore;
        boolean foodOrSatIncreased = companion.getFoodData().getFoodLevel() > session.foodBefore
            || companion.getFoodData().getSaturationLevel() > session.saturationBefore + 1e-4F;
        boolean healthOrEffectsChanged = companion.getHealth() > session.healthBefore + 1e-4F
            || EntityAndSurvivalInteractions.hasMeaningfulEffectChange(session.effectsBefore, captureEffects(companion), elapsed);
        boolean cooldownStarted = !session.cooldownBefore && companion.getCooldowns().isOnCooldown(session.itemRef);
        boolean posChanged = companion.position().distanceToSqr(session.posBefore) > 0.25;

        EntityAndSurvivalInteractions.UseVerificationResult vr = EntityAndSurvivalInteractions.verifySustainedUseOutcome(
            decision.action(), handChanged, invChanged, foodOrSatIncreased, healthOrEffectsChanged,
            cooldownStarted, projectileSpawned, session.becameBlocking, posChanged, elapsed,
            st.activeSustainedUseTargetTicks, decision.reason()
        );
        useSession = null;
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
            if (companion.isUsingItem()) {
                companion.clearSustainedItemUse();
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
        CombatSession session = ensureCombatSession(st, step);
        InteractionHand hand = ActionExecutor.parseHand(step.hand());
        if (hand == null) {
            combatSession = null;
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Invalid use_entity hand: " + step.hand()));
        }
        if (exec.isStoppedSupplier.getAsBoolean()) {
            if (companion.isUsingItem()) companion.clearSustainedItemUse();
            combatSession = null;
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Stopped before use_entity"));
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
        if (companion.isUsingItem()) {
            companion.clearSustainedItemUse();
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
        return exec.finishStep(companion, new TickOutcome(
            res.ok() ? StepExecutionStatus.SUCCEEDED : ActionExecutor.mapEntityStatus(res.status()), res.detail(), opId));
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
        Object rawEmotion = step.rawExtras().get("emotion");
        String emotion = rawEmotion != null ? String.valueOf(rawEmotion) : null;
        Object rawInt = step.rawExtras().get("intensity");
        Double intensity = (rawInt instanceof Number num) ? num.doubleValue() : null;
        ActionExecutor.emitCompanionSay(
            server, companion.getGameProfile().getName(), text, emotion, intensity, exec.speakListener
        );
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
        MenuTransfers.ClickExecutionResult clickRes = MenuTransfers.executeSelfSwap(
            companion, selfSession, "self", expectedViewId, mainSlotIndex, targetHotbar, ClickType.SWAP, canContinue
        );
        if (clickRes.abortedBeforeClick()) {
            return new EquipResult(false, new TickOutcome(StepExecutionStatus.FAILED, clickRes.detail()), null, targetHotbar);
        }
        exec.menuSession.invalidateSelfView();
        String opId = exec.recordOp("menu_click",
            clickRes.anyMoved() ? EffectsState.CONFIRMED : EffectsState.NONE,
            1, clickRes.anyMoved() ? 1 : 0, clickRes.detail(), currentTick);
        return new EquipResult(true, null, opId, targetHotbar);
    }

    EquipResult equipItemIntoHotbar(
        ServerLevel level, CompanionPlayer companion, String stepId, String targetItemId,
        @Nullable Integer explicitHotbarSlot, long currentTick
    ) {
        int targetHotbar = explicitHotbarSlot != null ? explicitHotbarSlot : companion.getInventory().selected;
        var inv = companion.getInventory();
        ItemStack inTarget = inv.getItem(targetHotbar);
        if (!inTarget.isEmpty() && targetItemId.equals(PacketEvidenceBus.itemIdOf(inTarget)) && ActionExecutor.isStackUsable(inTarget)) {
            WorldInteractions.ActionResult sel = ActionExecutor.selectHotbarIfNeeded(companion, targetHotbar);
            return sel.ok() ? new EquipResult(true, null, null, targetHotbar)
                : new EquipResult(false, new TickOutcome(StepExecutionStatus.FAILED, sel.detail()), null, targetHotbar);
        }
        if (explicitHotbarSlot == null) {
            for (int h = 0; h < 9; h++) {
                ItemStack st = inv.getItem(h);
                if (!st.isEmpty() && targetItemId.equals(PacketEvidenceBus.itemIdOf(st)) && ActionExecutor.isStackUsable(st)) {
                    WorldInteractions.ActionResult sel = ActionExecutor.selectHotbarIfNeeded(companion, h);
                    return sel.ok() ? new EquipResult(true, null, null, h)
                        : new EquipResult(false, new TickOutcome(StepExecutionStatus.FAILED, sel.detail()), null, h);
                }
            }
        }
        for (int mainSlot = 9; mainSlot < Math.min(36, inv.items.size()); mainSlot++) {
            ItemStack st = inv.getItem(mainSlot);
            if (!st.isEmpty() && targetItemId.equals(PacketEvidenceBus.itemIdOf(st)) && ActionExecutor.isStackUsable(st)) {
                return performSelfSwapSync(level, companion, stepId, mainSlot, targetHotbar, currentTick);
            }
        }
        if (explicitHotbarSlot != null) {
            int otherHotbar = -1;
            for (int h = 0; h < 9; h++) {
                if (h == targetHotbar) continue;
                ItemStack st = inv.getItem(h);
                if (!st.isEmpty() && targetItemId.equals(PacketEvidenceBus.itemIdOf(st)) && ActionExecutor.isStackUsable(st)) {
                    otherHotbar = h;
                    break;
                }
            }
            if (otherHotbar >= 0) {
                int emptyMain = findEmptyMainInventorySlot(companion);
                if (emptyMain < 0) {
                    return new EquipResult(false, new TickOutcome(StepExecutionStatus.FAILED,
                        "Cannot move item from hotbar slot " + otherHotbar + " to " + targetHotbar
                            + " without an empty main inventory slot"), null, targetHotbar);
                }
                EquipResult stage = performSelfSwapSync(level, companion, stepId, emptyMain, otherHotbar, currentTick);
                if (!stage.ok()) return stage;
                return performSelfSwapSync(level, companion, stepId, emptyMain, targetHotbar, currentTick);
            }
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
        var inv = companion.getInventory();
        for (int i = 0; i < Math.min(36, inv.items.size()); i++) {
            ItemStack st = inv.items.get(i);
            if (!st.isEmpty() && itemId.equals(PacketEvidenceBus.itemIdOf(st)) && ActionExecutor.isStackUsable(st)) return i;
        }
        return -1;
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

    private static Set<UUID> collectNearbyOwnedProjectiles(ServerLevel level, CompanionPlayer companion) {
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
