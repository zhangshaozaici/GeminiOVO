package io.github.zhangshaozaici.geminiovo.action;

import io.github.zhangshaozaici.geminiovo.action.ActionExecutor.SpeakEvent;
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
import net.minecraft.network.chat.Component;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.InteractionHand;
import net.minecraft.world.entity.Entity;
import net.minecraft.world.entity.EquipmentSlot;
import net.minecraft.world.entity.ai.attributes.AttributeModifier;
import net.minecraft.world.entity.ai.attributes.Attributes;
import net.minecraft.world.food.FoodProperties;
import net.minecraft.world.inventory.ClickType;
import net.minecraft.world.item.ArmorItem;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.item.ShieldItem;
import net.minecraft.world.item.SwordItem;
import net.minecraft.world.phys.Vec3;

import javax.annotation.Nullable;
import java.util.HashSet;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;

/**
 * Handles navigation, hotbar/equip, item use, eating, entity combat/interaction,
 * sleeping, mounting/dismounting, and chat output synchronously on the server thread.
 */
final class SurvivalActionHandler {

    record EquipResult(boolean ok, @Nullable TickOutcome outcome, @Nullable String opId, int targetHotbar) {}

    private final ActionExecutor exec;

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

    TickOutcome executeFollow(ServerLevel level, CompanionPlayer companion, @Nullable ServerPlayer owner, PlanStepDto step) {
        if (owner == null || owner.isRemoved()) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Bound owner is not present in world"));
        }
        BlockPosDto ownerPos = BlockPosDto.from(owner.blockPosition());
        double range = step.range() != null ? step.range() : 2.5;
        boolean sprint = Boolean.TRUE.equals(step.sprint());
        exec.wirePathFollower(step, Boolean.TRUE.equals(step.allowClear()), exec.allowPlaceForStep(step));
        PathFollower.FollowStatus fs = exec.pathFollower.startOrContinue(level, companion, ownerPos, range, sprint);
        exec.drainPathFollowerCounters();
        if (fs == PathFollower.FollowStatus.ARRIVED) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.SUCCEEDED, "Reached bound owner"));
        }
        if (fs == PathFollower.FollowStatus.BLOCKED) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.PATH_BLOCKED, exec.pathFollower.getLastReason()));
        }
        return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Following bound owner");
    }

    TickOutcome executeSelectHotbar(CompanionPlayer companion, PlanStepDto step, long currentTick) {
        if (exec.isStoppedSupplier.getAsBoolean()) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Stopped before select_hotbar"));
        }
        if (step.hotbarSlot() == null) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "select_hotbar requires hotbar_slot"));
        }
        WorldInteractions.ActionResult res = WorldInteractions.selectHotbar(companion, step.hotbarSlot());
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
        return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.SUCCEEDED,
            "Equipped " + targetItemId + " in hotbar slot " + res.targetHotbar(), res.opId()));
    }

    TickOutcome executeUseItem(ServerLevel level, CompanionPlayer companion, PlanStepDto step, long currentTick) {
        StepExecutionState st = exec.stepState;
        InteractionHand hand = ActionExecutor.parseHand(step.hand());
        if (hand == null) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Invalid use_item hand: " + step.hand()));
        }
        if (!st.actionIssued) {
            if (exec.isStoppedSupplier.getAsBoolean()) {
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Stopped before use_item"));
            }
            exec.closeOpenContainer(companion);
            companion.inventoryMenu.broadcastChanges();
            if (companion.getItemInHand(hand).isEmpty()) {
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "No item held in " + hand.name()));
            }
            WorldInteractions.ActionResult res = WorldInteractions.useItem(level, companion, hand, exec.isStoppedSupplier);
            st.actionIssued = true;
            if (!res.ok()) {
                String opId = exec.recordOp("use_item", EffectsState.NONE, 1, 0, res.detail(), currentTick);
                return exec.finishStep(companion, new TickOutcome(ActionExecutor.mapWorldStatus(res.status()), res.detail(), opId));
            }
            int targetUseTicks = step.useTicks() != null ? step.useTicks() : 0;
            if (targetUseTicks > 0 && companion.isUsingItem()) {
                st.activeSustainedUse = true;
                st.sustainedUseStartTick = currentTick;
                st.activeSustainedUseTargetTicks = targetUseTicks;
                return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Using item for " + targetUseTicks + " ticks");
            }
            String opId = exec.recordOp("use_item", EffectsState.CONFIRMED, 1, 1, res.detail(), currentTick);
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.SUCCEEDED, res.detail(), opId));
        }
        if (exec.isStoppedSupplier.getAsBoolean()) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Stopped during sustained use_item"));
        }
        if (companion.isUsingItem() && currentTick - st.sustainedUseStartTick < st.activeSustainedUseTargetTicks) {
            return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Holding item use ("
                + (currentTick - st.sustainedUseStartTick) + "/" + st.activeSustainedUseTargetTicks + " ticks)");
        }
        if (companion.isUsingItem()) companion.releaseUsingItem();
        companion.inventoryMenu.broadcastChanges();
        String opId = exec.recordOp("use_item", EffectsState.CONFIRMED, 1, 1, "Completed sustained use_item", currentTick);
        return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.SUCCEEDED, "Completed sustained use_item", opId));
    }

    TickOutcome executeEat(ServerLevel level, CompanionPlayer companion, PlanStepDto step, long currentTick) {
        StepExecutionState st = exec.stepState;
        InteractionHand hand = ActionExecutor.parseHand(step.hand());
        if (hand == null) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Invalid eat hand: " + step.hand()));
        }
        if (!st.actionIssued) {
            if (exec.isStoppedSupplier.getAsBoolean()) {
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Stopped before eat"));
            }
            String chosenFoodId = selectEdibleItemId(companion, hand, step.itemId(), step.itemTag());
            if (chosenFoodId == null) {
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.INSUFFICIENT_STOCK,
                    "No edible item matching " + ActionExecutor.itemLabel(step) + " in inventory"));
            }
            EntityAndSurvivalInteractions.FoodSelectResult food = EntityAndSurvivalInteractions.prepareEdibleHand(
                companion, hand, chosenFoodId, null
            );
            if (!food.ok()) {
                return exec.finishStep(companion, new TickOutcome(ActionExecutor.mapEntityStatus(food.status()), food.detail()));
            }
            WorldInteractions.ActionResult res = WorldInteractions.useItem(level, companion, food.hand(), exec.isStoppedSupplier);
            st.actionIssued = true;
            if (!res.ok()) {
                String opId = exec.recordOp("eat", EffectsState.NONE, 1, 0, res.detail(), currentTick);
                return exec.finishStep(companion, new TickOutcome(ActionExecutor.mapWorldStatus(res.status()), res.detail(), opId));
            }
            if (companion.isUsingItem()) {
                st.activeSustainedUse = true;
                st.sustainedUseStartTick = currentTick;
                st.activeSustainedUseTargetTicks = Math.max(food.useDurationTicks(), step.useTicks() != null ? step.useTicks() : 0);
                return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Eating " + food.itemId());
            }
            String opId = exec.recordOp("eat", EffectsState.CONFIRMED, 1, 1, res.detail(), currentTick);
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.SUCCEEDED, res.detail(), opId));
        }
        if (exec.isStoppedSupplier.getAsBoolean()) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Stopped while eating"));
        }
        if (companion.isUsingItem()) {
            if (currentTick - st.sustainedUseStartTick <= st.activeSustainedUseTargetTicks + 40L) {
                return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Eating in progress");
            }
            companion.stopUsingItem();
        }
        companion.inventoryMenu.broadcastChanges();
        String opId = exec.recordOp("eat", EffectsState.CONFIRMED, 1, 1, "Finished eating", currentTick);
        return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.SUCCEEDED, "Finished eating", opId));
    }

    TickOutcome executeAttackEntity(
        ServerLevel level, CompanionPlayer companion, @Nullable ServerPlayer boundOwner, PlanStepDto step, long currentTick
    ) {
        StepExecutionState st = exec.stepState;
        long maxCombatTicks = step.maxWaitTicks() != null ? Math.max(20, step.maxWaitTicks()) : 200L;
        int maxHits = (step.count() != null && step.count() > 0) ? step.count() : Integer.MAX_VALUE;
        if (exec.isStoppedSupplier.getAsBoolean()) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Stopped before attack_entity"));
        }
        String uuidFilter = st.combatTargetUuid != null ? st.combatTargetUuid.toString() : step.entityUuid();
        double reach = step.range() != null ? step.range() : EntityAndSurvivalInteractions.DEFAULT_ATTACK_REACH;
        EntityAndSurvivalInteractions.EntityCheckResult check = EntityAndSurvivalInteractions.checkAttackPreconditions(
            level, companion, exec.accessPolicy, boundOwner, uuidFilter, step.entityType(), reach
        );
        if (!check.ok() && check.status() != EntityAndSurvivalInteractions.Status.IN_PROGRESS) {
            if (st.combatHitsIssued > 0 && check.detail().contains("not found")) {
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.SUCCEEDED,
                    "Target defeated after " + st.combatHitsIssued + " hit(s)"));
            }
            if (ActionExecutor.shouldAutoApproach(step) && ActionExecutor.isOutOfReachOrLosFailure(check.detail())) {
                Entity target = EntityAndSurvivalInteractions.resolveTargetEntity(
                    level, companion, uuidFilter, step.entityType(), 16.0
                );
                if (target != null && target.isAlive() && !target.isRemoved()) {
                    st.combatTargetUuid = target.getUUID();
                    TickOutcome approach = exec.maybeApproachPos(
                        level, companion, step, BlockPosDto.from(target.blockPosition()),
                        Math.max(1.5, reach - 0.5), "attack_entity"
                    );
                    if (approach != null) return approach;
                    return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Approached attack target");
                }
            }
            return exec.finishStep(companion, new TickOutcome(ActionExecutor.mapEntityStatus(check.status()), check.detail()));
        }
        if (check.status() == EntityAndSurvivalInteractions.Status.IN_PROGRESS) {
            if (check.entity() != null) {
                companion.stepFacingToward(check.entity().getBoundingBox().getCenter(), CompanionPlayer.FacingOwner.AIM);
            }
            return new TickOutcome(StepExecutionStatus.IN_PROGRESS, check.detail());
        }
        Entity target = check.entity();
        st.combatTargetUuid = target.getUUID();
        TickOutcome weaponErr = maybeAutoEquipBestMeleeWeapon(level, companion, step, currentTick);
        if (weaponErr != null) return weaponErr;

        companion.releaseAutonomousMovement();
        EntityAndSurvivalInteractions.ActionStatusResult res = EntityAndSurvivalInteractions.performAttack(companion, target);
        if (!res.ok()) {
            String opId = exec.recordOp("attack_entity", EffectsState.NONE, 1, 0, res.detail(), currentTick);
            return exec.finishStep(companion, new TickOutcome(ActionExecutor.mapEntityStatus(res.status()), res.detail(), opId));
        }
        st.combatHitsIssued++;
        String opId = exec.recordOp("attack_entity", EffectsState.CONFIRMED, 1, 1, res.detail(), currentTick);
        boolean goneOrDead = !target.isAlive() || target.isRemoved();
        boolean fled = !goneOrDead && target.distanceTo(companion) > 20.0;
        if (!goneOrDead && !fled && st.combatHitsIssued < maxHits
            && (currentTick - st.stepDispatchedTick) < maxCombatTicks
            && !exec.isStoppedSupplier.getAsBoolean()) {
            return new TickOutcome(StepExecutionStatus.IN_PROGRESS,
                "Continuing combat (hits=" + st.combatHitsIssued + ")", opId);
        }
        String msg = goneOrDead ? "Target defeated after " + st.combatHitsIssued + " hit(s)"
            : (fled ? "Target fled after " + st.combatHitsIssued + " hit(s)"
                : "Attack finished after " + st.combatHitsIssued + " hit(s)");
        return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.SUCCEEDED, msg, opId));
    }

    TickOutcome executeUseEntity(ServerLevel level, CompanionPlayer companion, PlanStepDto step, long currentTick) {
        InteractionHand hand = ActionExecutor.parseHand(step.hand());
        if (hand == null) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Invalid use_entity hand: " + step.hand()));
        }
        if (exec.isStoppedSupplier.getAsBoolean()) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Stopped before use_entity"));
        }
        double reach = step.range() != null ? step.range() : EntityAndSurvivalInteractions.MAX_ENTITY_REACH;
        EntityAndSurvivalInteractions.EntityCheckResult check = EntityAndSurvivalInteractions.checkUseEntityPreconditions(
            level, companion, exec.accessPolicy, step.entityUuid(), step.entityType(), reach, false
        );
        if (!check.ok()) {
            if (ActionExecutor.shouldAutoApproach(step) && ActionExecutor.isOutOfReachOrLosFailure(check.detail())) {
                Entity target = EntityAndSurvivalInteractions.resolveTargetEntity(
                    level, companion, step.entityUuid(), step.entityType(), 16.0
                );
                if (target != null && target.isAlive() && !target.isRemoved()) {
                    TickOutcome approach = exec.maybeApproachPos(
                        level, companion, step, BlockPosDto.from(target.blockPosition()),
                        Math.max(1.5, reach - 0.5), "use_entity"
                    );
                    if (approach != null) return approach;
                    return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Approached use_entity target");
                }
            }
            return exec.finishStep(companion, new TickOutcome(ActionExecutor.mapEntityStatus(check.status()), check.detail()));
        }
        companion.releaseAutonomousMovement();
        Entity target = check.entity();
        var previousMenu = companion.containerMenu;
        EntityAndSurvivalInteractions.ActionStatusResult res = EntityAndSurvivalInteractions.performInteractEntity(companion, target, hand);
        if (companion.containerMenu != companion.inventoryMenu && companion.containerMenu != previousMenu) {
            exec.clearOpenContainerTracking();
        }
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
        if (exec.isStoppedSupplier.getAsBoolean()) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Stopped before mount_entity"));
        }
        double reach = step.range() != null ? step.range() : EntityAndSurvivalInteractions.MAX_ENTITY_REACH;
        EntityAndSurvivalInteractions.EntityCheckResult check = EntityAndSurvivalInteractions.checkUseEntityPreconditions(
            level, companion, exec.accessPolicy, step.entityUuid(), step.entityType(), reach, true
        );
        if (!check.ok()) {
            if (ActionExecutor.shouldAutoApproach(step) && ActionExecutor.isOutOfReachOrLosFailure(check.detail())) {
                Entity target = EntityAndSurvivalInteractions.resolveTargetEntity(
                    level, companion, step.entityUuid(), step.entityType(), 16.0
                );
                if (target != null && target.isAlive() && !target.isRemoved()) {
                    TickOutcome approach = exec.maybeApproachPos(
                        level, companion, step, BlockPosDto.from(target.blockPosition()), 2.5, "mount_entity"
                    );
                    if (approach != null) return approach;
                    return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Approached mount_entity target");
                }
            }
            return exec.finishStep(companion, new TickOutcome(ActionExecutor.mapEntityStatus(check.status()), check.detail()));
        }
        companion.releaseAutonomousMovement();
        companion.setShiftKeyDown(false);
        EntityAndSurvivalInteractions.ActionStatusResult res = EntityAndSurvivalInteractions.performInteractEntity(
            companion, check.entity(), InteractionHand.MAIN_HAND
        );
        boolean mounted = companion.isPassenger();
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
        if (!companion.isPassenger() || companion.getVehicle() == null) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.SUCCEEDED, "Companion is not riding any entity"));
        }
        if (EntityAndSurvivalInteractions.findSafeDismountLanding(level, companion.getVehicle().blockPosition()) == null) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                "No safe landing spot found to dismount"));
        }
        EntityAndSurvivalInteractions.ActionStatusResult res = EntityAndSurvivalInteractions.performDismount(companion);
        String opId = exec.recordOp("dismount", res.ok() ? EffectsState.CONFIRMED : EffectsState.NONE,
            1, res.ok() ? 1 : 0, res.detail(), currentTick);
        return exec.finishStep(companion, new TickOutcome(ActionExecutor.mapEntityStatus(res.status()), res.detail(), opId));
    }

    TickOutcome executeSay(MinecraftServer server, CompanionPlayer companion, PlanStepDto step) {
        String text = step.text() != null ? step.text() : "";
        server.getPlayerList().broadcastSystemMessage(
            Component.literal("<" + companion.getGameProfile().getName() + "> " + text), false
        );
        Consumer<SpeakEvent> listener = exec.speakListener;
        if (listener != null && !text.isBlank()) {
            Object rawEmotion = step.rawExtras().get("emotion");
            String emotion = rawEmotion != null ? String.valueOf(rawEmotion).trim() : null;
            if (emotion != null && emotion.isEmpty()) emotion = null;
            double intensity = 1.0;
            Object rawInt = step.rawExtras().get("intensity");
            if (rawInt instanceof Number num && Double.isFinite(num.doubleValue())) {
                intensity = Math.max(0.0, Math.min(1.0, num.doubleValue()));
            }
            try {
                listener.accept(new SpeakEvent(text, emotion, intensity));
            } catch (Exception ignored) {
            }
        }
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

    @Nullable
    private static String selectEdibleItemId(
        CompanionPlayer companion, InteractionHand preferredHand, @Nullable String itemId, @Nullable String itemTag
    ) {
        String spec = (itemId != null && !itemId.isBlank()) ? itemId.trim()
            : ((itemTag != null && !itemTag.isBlank()) ? itemTag.trim() : null);
        ItemStack handStack = companion.getItemInHand(preferredHand);
        if (matchesEdible(handStack, companion, spec)) return PacketEvidenceBus.itemIdOf(handStack);
        for (ItemStack st : companion.getInventory().items) {
            if (matchesEdible(st, companion, spec)) return PacketEvidenceBus.itemIdOf(st);
        }
        return null;
    }

    private static boolean matchesEdible(@Nullable ItemStack stack, CompanionPlayer companion, @Nullable String spec) {
        if (stack == null || stack.isEmpty() || !stack.isEdible()) return false;
        FoodProperties props = stack.getFoodProperties(companion);
        boolean always = props != null && props.canAlwaysEat();
        if (!companion.canEat(always) || !EntityAndSurvivalInteractions.isFoodUseful(always, companion.getFoodData().getFoodLevel())) {
            return false;
        }
        if (spec == null) return true;
        String id = PacketEvidenceBus.itemIdOf(stack);
        if (ItemMatcher.isTagSpec(spec)) {
            Set<String> tags = new HashSet<>();
            stack.getTags().forEach(tk -> tags.add(tk.location().toString()));
            return ItemMatcher.matches(spec, id, Map.of(id, tags));
        }
        return ItemMatcher.matches(spec, id, Map.of());
    }
}
