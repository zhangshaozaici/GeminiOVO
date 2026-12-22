package io.github.zhangshaozaici.geminiovo.action;

import io.github.zhangshaozaici.geminiovo.action.ActionExecutor.StepExecutionState;
import io.github.zhangshaozaici.geminiovo.action.ActionExecutor.TickOutcome;
import io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer;
import io.github.zhangshaozaici.geminiovo.evidence.PacketEvidenceBus;
import io.github.zhangshaozaici.geminiovo.interaction.CraftingAndSmelting;
import io.github.zhangshaozaici.geminiovo.interaction.HarvestLoopPlanner;
import io.github.zhangshaozaici.geminiovo.interaction.TargetReachPolicy;
import io.github.zhangshaozaici.geminiovo.interaction.WorldInteractions;
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto;
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.EffectsState;
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanStepDto;
import io.github.zhangshaozaici.geminiovo.navigation.PathFollower;
import io.github.zhangshaozaici.geminiovo.perception.WorldObservation;
import io.github.zhangshaozaici.geminiovo.planning.StepExecutionStatus;
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy;
import net.minecraft.core.BlockPos;
import net.minecraft.core.Direction;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.world.InteractionHand;
import net.minecraft.world.entity.Entity;
import net.minecraft.world.entity.item.ItemEntity;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.level.ClipContext;
import net.minecraft.world.level.block.state.BlockState;
import net.minecraft.world.level.chunk.LevelChunk;
import net.minecraft.world.phys.Vec3;

import javax.annotation.Nullable;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.UUID;

/**
 * Handles synchronous world-interaction actions: break_block, place_block, use_block,
 * harvest_blocks, and collect_drops.
 */
final class WorldActionHandler {

    private static final int MAX_AIM_WAIT_TICKS = 24;

    private final ActionExecutor exec;

    // WorldActionHandler-exclusive state (kept out of shared ActionExecutor.StepExecutionState)
    private int aimWaitTicks = 0;
    private int placeLeanTicks = 0;
    @Nullable private HarvestLoopPlanner.HarvestSession harvestSession = null;
    @Nullable private BlockPosDto activeHarvestTargetPos = null;
    private boolean harvestScanDone = false;
    private int harvestScanResumeIndex = 0;
    private boolean harvestPassMadeProgress = false;
    private final Set<BlockPosDto> harvestPassVisited = new HashSet<>();
    @Nullable private String harvestDimId = null;
    private boolean dropSweepPhase = false;
    @Nullable private Vec3 dropSweepCenter = null;
    private double dropSweepRadius = 4.0;
    private long dropSweepStartTick = -1L;
    private int dropSweepMaxTicks = 35;
    @Nullable private String dropSweepOpId = null;
    @Nullable private UUID dropSweepTargetUuid = null;
    @Nullable private ItemStack dropSweepTargetStackTemplate = null;
    private int dropSweepTargetLastCount = 0;
    private int dropSweepVariantLastCount = 0;
    private int dropSweepCollectedCount = 0;
    private final Set<UUID> dropSweepSkippedUuids = new HashSet<>();

    WorldActionHandler(ActionExecutor exec) {
        this.exec = exec;
    }

    void resetState() {
        if (this.harvestSession != null) {
            exec.lastHarvestSummary = this.harvestSession.summary();
        }
        this.aimWaitTicks = 0;
        this.placeLeanTicks = 0;
        this.harvestSession = null;
        this.activeHarvestTargetPos = null;
        this.harvestScanDone = false;
        this.harvestScanResumeIndex = 0;
        this.harvestPassMadeProgress = false;
        this.harvestPassVisited.clear();
        this.harvestDimId = null;
        resetDropSweep();
    }

    private void resetDropSweep() {
        this.dropSweepPhase = false;
        this.dropSweepCenter = null;
        this.dropSweepRadius = 4.0;
        this.dropSweepStartTick = -1L;
        this.dropSweepMaxTicks = 35;
        this.dropSweepOpId = null;
        clearTrackedDropTarget();
        this.dropSweepCollectedCount = 0;
        this.dropSweepSkippedUuids.clear();
    }

    private void clearTrackedDropTarget() {
        this.dropSweepTargetUuid = null;
        this.dropSweepTargetStackTemplate = null;
        this.dropSweepTargetLastCount = 0;
        this.dropSweepVariantLastCount = 0;
    }

    static int computeVerifiedPickupDelta(
        int targetCountBefore,
        int targetCountAfter,
        int variantInvBefore,
        int variantInvAfter
    ) {
        return Math.min(Math.max(0, targetCountBefore - targetCountAfter), Math.max(0, variantInvAfter - variantInvBefore));
    }

    private static int countMatchingVariant(CompanionPlayer companion, @Nullable ItemStack template) {
        if (companion == null || companion.getInventory() == null || template == null || template.isEmpty()) {
            return 0;
        }
        int total = 0;
        var inv = companion.getInventory();
        for (ItemStack st : inv.items) {
            if (st != null && !st.isEmpty() && ItemStack.isSameItemSameTags(st, template)) {
                total += st.getCount();
            }
        }
        for (ItemStack st : inv.offhand) {
            if (st != null && !st.isEmpty() && ItemStack.isSameItemSameTags(st, template)) {
                total += st.getCount();
            }
        }
        return total;
    }

    private void settleTrackedDropPickup(ServerLevel level, CompanionPlayer companion) {
        if (this.dropSweepTargetUuid == null || this.dropSweepTargetStackTemplate == null) {
            return;
        }
        Entity entity = level.getEntity(this.dropSweepTargetUuid);
        int curTargetCount = 0;
        if (entity instanceof ItemEntity ie && !ie.isRemoved() && ie.isAlive() && !ie.getItem().isEmpty()
            && ItemStack.isSameItemSameTags(ie.getItem(), this.dropSweepTargetStackTemplate)) {
            curTargetCount = ie.getItem().getCount();
        }
        int curVariantCount = countMatchingVariant(companion, this.dropSweepTargetStackTemplate);
        this.dropSweepCollectedCount += computeVerifiedPickupDelta(
            this.dropSweepTargetLastCount, curTargetCount,
            this.dropSweepVariantLastCount, curVariantCount
        );
        this.dropSweepTargetLastCount = curTargetCount;
        this.dropSweepVariantLastCount = curVariantCount;
    }

    private void startDropSweep(
        CompanionPlayer companion,
        Vec3 center,
        double radius,
        int maxTicks,
        long currentTick,
        @Nullable String preservedOpId
    ) {
        this.dropSweepPhase = true;
        this.dropSweepCenter = center;
        this.dropSweepRadius = radius;
        this.dropSweepStartTick = currentTick;
        this.dropSweepMaxTicks = Math.max(10, maxTicks);
        this.dropSweepOpId = preservedOpId;
        clearTrackedDropTarget();
        this.dropSweepCollectedCount = 0;
        this.dropSweepSkippedUuids.clear();
        exec.pathFollower.clearRouteForTransition(companion != null ? companion.serverLevel() : null, companion);
    }

    private StepExecutionStatus tickDropSweep(
        ServerLevel level,
        CompanionPlayer companion,
        @Nullable String itemFilter,
        @Nullable String itemTagFilter,
        long currentTick
    ) {
        settleTrackedDropPickup(level, companion);
        if (exec.isStoppedSupplier.getAsBoolean()
            || currentTick - this.dropSweepStartTick >= this.dropSweepMaxTicks) {
            return StepExecutionStatus.SUCCEEDED;
        }
        Vec3 center = this.dropSweepCenter != null ? this.dropSweepCenter : companion.position();
        ItemEntity target = null;
        if (this.dropSweepTargetUuid != null) {
            Entity existing = level.getEntity(this.dropSweepTargetUuid);
            if (existing instanceof ItemEntity ie && !ie.isRemoved() && ie.isAlive() && !ie.getItem().isEmpty()
                && !companion.isIgnoringPickup(ie.getUUID())
                && this.dropSweepTargetStackTemplate != null
                && ItemStack.isSameItemSameTags(ie.getItem(), this.dropSweepTargetStackTemplate)
                && ActionExecutor.matchesDropFilter(ie.getItem(), itemFilter, itemTagFilter)
                && ActionExecutor.isSafeDropPosition(level, ie.blockPosition())
                && ActionExecutor.hasFreeInventorySpace(companion, ie.getItem())) {
                target = ie;
            } else {
                clearTrackedDropTarget();
            }
        }
        if (target == null) {
            target = ActionExecutor.findNearestReachableDrop(
                level, companion, center, this.dropSweepRadius,
                itemFilter, itemTagFilter, this.dropSweepSkippedUuids
            );
            if (target == null) return StepExecutionStatus.SUCCEEDED;
            this.dropSweepTargetUuid = target.getUUID();
            this.dropSweepTargetStackTemplate = target.getItem().copyWithCount(1);
            this.dropSweepTargetLastCount = target.getItem().getCount();
            this.dropSweepVariantLastCount = countMatchingVariant(companion, this.dropSweepTargetStackTemplate);
        }
        ActionExecutor.DropStepKind kind = ActionExecutor.stepTowardDrop(level, companion, target, exec.pathFollower, exec.accessPolicy);
        if (kind == ActionExecutor.DropStepKind.BLOCKED) {
            settleTrackedDropPickup(level, companion);
            this.dropSweepSkippedUuids.add(target.getUUID());
            clearTrackedDropTarget();
            if (this.dropSweepSkippedUuids.size() >= 16) return StepExecutionStatus.SUCCEEDED;
        } else if (kind == ActionExecutor.DropStepKind.COLLECTED) {
            settleTrackedDropPickup(level, companion);
            clearTrackedDropTarget();
        }
        return StepExecutionStatus.IN_PROGRESS;
    }

    TickOutcome executeBreakBlock(
        ServerLevel level,
        CompanionPlayer companion,
        PlanStepDto step,
        long currentTick
    ) {
        StepExecutionState st = exec.stepState;
        BlockPosDto pos = step.targetPos();
        if (pos == null) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "break_block requires pos"));
        }
        Direction face = null;
        if (step.face() != null && !step.face().isBlank()) {
            face = ActionExecutor.parseStrictFace(step.face());
            if (face == null) {
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Invalid break_block face: " + step.face()));
            }
        }

        if (!st.actionIssued) {
            boolean skipIfAir = Boolean.TRUE.equals(step.skipIfAir());
            boolean autoApproach = ActionExecutor.shouldAutoApproach(step);
            boolean autoEquip = Boolean.TRUE.equals(step.autoEquip());
            if (exec.isStoppedSupplier.getAsBoolean()) {
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Stopped before break_block"));
            }
            if (!level.hasChunkAt(pos.toBlockPos())) {
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Target block chunk is unloaded"));
            }
            if (exec.accessPolicy.isBlockProtectedForModify(level, pos)) {
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.PROTECTION_DENIED,
                    "Block at " + pos.key() + " is protected"));
            }
            if (skipIfAir && level.getBlockState(pos.toBlockPos()).isAir()) {
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.SUCCEEDED,
                    "Target block already air; skipped with 0 break budget"));
            }
            if (autoApproach) {
                TickOutcome approach = exec.maybeRunAtomicApproach(
                    level, companion, step, pos, TargetReachPolicy.ActionKind.BREAK, null, face, ClipContext.Fluid.NONE, currentTick
                );
                if (approach != null) return approach;
            }
            if (autoEquip) {
                BlockState targetState = level.getBlockState(pos.toBlockPos());
                if (!targetState.isAir()) {
                    TickOutcome eq = maybeAutoEquipToolForBlock(level, companion, step, targetState, currentTick);
                    if (eq != null) return eq;
                }
            }
            if (!skipIfAir && "skip".equals(step.onFail()) && level.getBlockState(pos.toBlockPos()).isAir()) {
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.SKIPPABLE_TARGET_MISS,
                    "Target block at " + pos.key() + " disappeared before break"));
            }
            int remainingBudget = exec.remainingBreakBudgetSupplier.getAsInt();
            WorldInteractions.PrecheckResult pre = WorldInteractions.checkBreakPreconditions(
                level, companion, exec.accessPolicy, pos, face, remainingBudget
            );
            if (!pre.allowed()) {
                return exec.finishStep(companion, new TickOutcome(ActionExecutor.mapWorldStatus(pre.status()), pre.detail()));
            }
            companion.releaseAutonomousMovement();
            if (exec.shouldDeferWorldWrite(currentTick)) {
                Direction preferredFace = exec.activeDirectHintPreferredFace(pos, face, InteractionHand.MAIN_HAND);
                TargetReachPolicy.HitCandidate cand = TargetReachPolicy.resolveLiveWithPreferredFace(
                    level, companion, TargetReachPolicy.ActionKind.BREAK, pos, null, face, preferredFace,
                    WorldInteractions.MAX_INTERACT_REACH, ClipContext.Fluid.NONE, exec.tickBudget(currentTick), null
                );
                if (cand.reachable() && cand.hitVec() != null) {
                    companion.stepFacingToward(cand.hitVec(), CompanionPlayer.FacingOwner.AIM);
                }
                return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Aligned for break_block at " + pos.key());
            }
        }

        if (st.actionIssued && !exec.hasActiveBreakSession() && Boolean.TRUE.equals(step.autoEquip())
            && level.hasChunkAt(pos.toBlockPos())) {
            BlockState targetState = level.getBlockState(pos.toBlockPos());
            if (!targetState.isAir()) {
                TickOutcome eq = maybeAutoEquipToolForBlock(level, companion, step, targetState, currentTick);
                if (eq != null) return eq;
            }
        }

        int remainingBudget = exec.remainingBreakBudgetSupplier.getAsInt();
        WorldInteractions.BreakTickResult res = exec.tickActiveBreak(level, companion, pos, face, remainingBudget);
        if (res.status() == WorldInteractions.Status.IN_PROGRESS) {
            if (res.session() != null) {
                st.actionIssued = true;
                aimWaitTicks = 0;
            } else {
                aimWaitTicks++;
                if (aimWaitTicks > MAX_AIM_WAIT_TICKS) {
                    return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                        "Unable to align crosshair on " + pos.key()));
                }
            }
            return new TickOutcome(StepExecutionStatus.IN_PROGRESS, res.detail());
        }
        aimWaitTicks = 0;
        if (res.status() != WorldInteractions.Status.COMPLETED_ACTION) {
            exec.recordOp("break_block", EffectsState.NONE, 1, 0, res.detail(), currentTick);
            return exec.finishStep(companion, new TickOutcome(ActionExecutor.mapWorldStatus(res.status()), res.detail()));
        }
        exec.markWorldWrite(currentTick);
        exec.recordBreakUsed(1);
        String opId = exec.recordOp("break_block", EffectsState.CONFIRMED, 1, 1, res.detail(), currentTick);
        return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.SUCCEEDED, res.detail(), opId));
    }

    TickOutcome executePlaceBlock(
        ServerLevel level,
        CompanionPlayer companion,
        PlanStepDto step,
        long currentTick
    ) {
        BlockPosDto pos = step.targetPos();
        if (pos == null) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "place_block requires pos"));
        }
        Direction face = null;
        if (step.face() != null && !step.face().isBlank()) {
            face = ActionExecutor.parseStrictFace(step.face());
            if (face == null) {
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Invalid place_block face: " + step.face()));
            }
        }
        InteractionHand hand = ActionExecutor.parseHand(step.hand());
        if (hand == null) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Invalid place_block hand: " + step.hand()));
        }
        if (exec.isStoppedSupplier.getAsBoolean()) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Stopped before place_block"));
        }
        BlockPosDto explicitSupport = face != null
            ? BlockPosDto.from(pos.toBlockPos().relative(face.getOpposite()))
            : null;
        if (ActionExecutor.shouldAutoApproach(step)) {
            if (!level.hasChunkAt(pos.toBlockPos())) {
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Placement chunk is unloaded"));
            }
            if (exec.accessPolicy.isBlockProtectedForModify(level, pos)) {
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.PROTECTION_DENIED,
                    "Placement position " + pos.key() + " is protected"));
            }
            TickOutcome approach = exec.maybeRunAtomicApproach(
                level, companion, step, pos, TargetReachPolicy.ActionKind.PLACE, explicitSupport, face, ClipContext.Fluid.NONE, currentTick
            );
            if (approach != null) return approach;
        }
        if (Boolean.TRUE.equals(step.autoEquip()) && step.itemId() != null && !step.itemId().isBlank()) {
            String requestedItem = step.itemId().trim();
            if (hand == InteractionHand.OFF_HAND) {
                if (!requestedItem.equals(PacketEvidenceBus.itemIdOf(companion.getOffhandItem()))) {
                    return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                        "auto_equip only supports main_hand hotbar in v1"));
                }
            } else {
                SurvivalActionHandler.EquipResult eq = exec.survivalHandler.equipItemIntoHotbar(
                    level, companion, step.id(), requestedItem, null, currentTick
                );
                if (!eq.ok()) {
                    return exec.finishStep(companion, eq.outcome());
                }
                ActionExecutor.selectHotbarIfNeeded(companion, eq.targetHotbar());
            }
        }
        int remainingBudget = exec.remainingPlaceBudgetSupplier.getAsInt();
        WorldInteractions.PrecheckResult pre = WorldInteractions.checkPlacePreconditions(
            level, companion, exec.accessPolicy, pos, face, hand, remainingBudget, step.itemId()
        );
        if (!pre.allowed()) {
            if (pre.status() == WorldInteractions.Status.FAILED && ActionExecutor.isReachBudgetExhausted(pre.detail())) {
                return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Waiting for reach budget on " + pos.key());
            }
            if (pre.status() == WorldInteractions.Status.FAILED && ActionExecutor.shouldAutoApproach(step)) {
                TickOutcome lean = maybeLeanOutForPlace(level, companion, pos, face);
                if (lean != null) return lean;
            }
            return exec.finishStep(companion, new TickOutcome(ActionExecutor.mapWorldStatus(pre.status()), pre.detail()));
        }
        companion.releaseAutonomousMovement();
        var supportFilter = exec.buildPlaceSupportFilter(level, pos);
        Direction preferredFace = exec.activeDirectHintPreferredFace(pos, face, hand);
        TargetReachPolicy.HitCandidate cand = TargetReachPolicy.resolveLiveWithPreferredFace(
            level, companion, TargetReachPolicy.ActionKind.PLACE, pos, explicitSupport, face, preferredFace,
            WorldInteractions.MAX_INTERACT_REACH, ClipContext.Fluid.NONE, exec.tickBudget(currentTick), supportFilter
        );
        if (!cand.reachable() || cand.hitVec() == null) {
            if (ActionExecutor.isReachBudgetExhausted(cand.failureReason())) {
                return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Waiting for reach budget on " + pos.key());
            }
            if (ActionExecutor.shouldAutoApproach(step)) {
                TickOutcome lean = maybeLeanOutForPlace(level, companion, pos, face);
                if (lean != null) return lean;
            }
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, cand.failureReason()));
        }
        this.placeLeanTicks = 0;
        companion.stepFacingToward(cand.hitVec(), CompanionPlayer.FacingOwner.AIM);
        TargetReachPolicy.HitCandidate liveLook = TargetReachPolicy.resolveLookHitLive(
            level, companion, TargetReachPolicy.ActionKind.PLACE, pos, explicitSupport, face,
            WorldInteractions.MAX_INTERACT_REACH, ClipContext.Fluid.NONE, supportFilter
        );
        if (!liveLook.reachable()) {
            aimWaitTicks++;
            if (aimWaitTicks > MAX_AIM_WAIT_TICKS) {
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, liveLook.failureReason()));
            }
            return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Aiming at support face for " + pos.key());
        }
        if (exec.shouldDeferWorldWrite(currentTick)) {
            return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Aligned for place_block at " + pos.key());
        }
        aimWaitTicks = 0;
        exec.stepState.actionIssued = true;
        WorldInteractions.ActionResult res = WorldInteractions.placeBlockWithHit(
            level, companion, exec.accessPolicy, pos, face, hand, remainingBudget, step.itemId(), liveLook
        );
        if (res.ok()) {
            exec.markWorldWrite(currentTick);
            exec.recordPlaceUsed(1);
            String opId = exec.recordOp("place_block", EffectsState.CONFIRMED, 1, 1, res.detail(), currentTick);
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.SUCCEEDED, res.detail(), opId));
        }
        String opId = exec.recordOp("place_block", EffectsState.NONE, 1, 0, res.detail(), currentTick);
        return exec.finishStep(companion, new TickOutcome(ActionExecutor.mapWorldStatus(res.status()), res.detail(), opId));
    }

    TickOutcome executeUseBlock(
        ServerLevel level,
        CompanionPlayer companion,
        PlanStepDto step,
        long currentTick
    ) {
        BlockPosDto pos = step.targetPos();
        if (pos == null) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "use_block requires pos"));
        }
        Direction face = null;
        if (step.face() != null && !step.face().isBlank()) {
            face = ActionExecutor.parseStrictFace(step.face());
            if (face == null) {
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Invalid use_block face: " + step.face()));
            }
        }
        InteractionHand hand = ActionExecutor.parseHand(step.hand());
        if (hand == null) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Invalid use_block hand: " + step.hand()));
        }
        if (exec.isStoppedSupplier.getAsBoolean()) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Stopped before use_block"));
        }
        if (!level.hasChunkAt(pos.toBlockPos())) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Target block chunk is unloaded"));
        }
        ClipContext.Fluid fluidMode = TargetReachPolicy.fluidModeForHeldItem(
            companion.getItemInHand(hand), TargetReachPolicy.ActionKind.USE_BLOCK
        );
        if (ActionExecutor.shouldAutoApproach(step)) {
            AccessPolicy.ContainerAccess access = exec.accessPolicy.checkContainerAccess(level, pos);
            if (access != AccessPolicy.ContainerAccess.ALLOWED) {
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.PROTECTION_DENIED,
                    "Block at " + pos.key() + " denied by protection (" + access.wire() + ")"));
            }
            TickOutcome approach = exec.maybeRunAtomicApproach(
                level, companion, step, pos, TargetReachPolicy.ActionKind.USE_BLOCK, null, face, fluidMode, currentTick
            );
            if (approach != null) return approach;
        }
        int remainingPlaceBudget = exec.remainingPlaceBudgetSupplier.getAsInt();
        WorldInteractions.PrecheckResult pre = WorldInteractions.checkUseBlockPreconditions(
            level, companion, exec.accessPolicy, pos, face, hand, remainingPlaceBudget
        );
        if (!pre.allowed()) {
            return exec.finishStep(companion, new TickOutcome(ActionExecutor.mapWorldStatus(pre.status()), pre.detail()));
        }

        companion.releaseAutonomousMovement();
        Direction preferredFace = exec.activeDirectHintPreferredFace(pos, face, hand);
        TargetReachPolicy.HitCandidate cand = TargetReachPolicy.resolveLiveWithPreferredFace(
            level, companion, TargetReachPolicy.ActionKind.USE_BLOCK, pos, null, face, preferredFace,
            WorldInteractions.MAX_INTERACT_REACH, fluidMode, exec.tickBudget(currentTick), null
        );
        if (!cand.reachable() || cand.hitVec() == null) {
            if (ActionExecutor.isReachBudgetExhausted(cand.failureReason())) {
                return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Waiting for reach budget on " + pos.key());
            }
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, cand.failureReason()));
        }
        companion.stepFacingToward(cand.hitVec(), CompanionPlayer.FacingOwner.AIM);
        TargetReachPolicy.HitCandidate liveLook = TargetReachPolicy.resolveLookHitLive(
            level, companion, TargetReachPolicy.ActionKind.USE_BLOCK, pos, null, face,
            WorldInteractions.MAX_INTERACT_REACH, fluidMode, null
        );
        if (!liveLook.reachable()) {
            aimWaitTicks++;
            if (aimWaitTicks > MAX_AIM_WAIT_TICKS) {
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, liveLook.failureReason()));
            }
            return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Aiming at " + pos.key());
        }
        if (exec.shouldDeferWorldWrite(currentTick)) {
            return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Aligned for use_block at " + pos.key());
        }
        aimWaitTicks = 0;
        exec.stepState.actionIssued = true;
        var previousMenu = companion.containerMenu;
        WorldInteractions.ActionResult res = WorldInteractions.useBlockWithHit(
            level, companion, exec.accessPolicy, pos, face, hand, remainingPlaceBudget, liveLook
        );
        if (companion.containerMenu == companion.inventoryMenu) {
            if (exec.evidenceBus != null && previousMenu != companion.inventoryMenu) {
                exec.evidenceBus.onMenuClosed();
            }
            exec.clearOpenContainerTracking();
        } else if (companion.containerMenu != previousMenu) {
            if (exec.evidenceBus != null) {
                exec.evidenceBus.onMenuOpened(
                    companion.containerMenu.containerId, pos, AccessPolicy.dimensionIdOf(level)
                );
            }
            exec.recordOpenContainer(pos, level, companion);
        }
        if (res.placedSideEffect()) {
            exec.recordPlaceUsed(1);
        }
        if (res.ok()) {
            exec.markWorldWrite(currentTick);
            String opId = exec.recordOp("use_block", EffectsState.CONFIRMED, 1, 1, res.detail(), currentTick);
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.SUCCEEDED, res.detail(), opId));
        }
        String opId = exec.recordOp("use_block", EffectsState.NONE, 1, 0, res.detail(), currentTick);
        return exec.finishStep(companion, new TickOutcome(ActionExecutor.mapWorldStatus(res.status()), res.detail(), opId));
    }

    TickOutcome executeHarvestBlocks(
        ServerLevel level,
        CompanionPlayer companion,
        PlanStepDto step,
        long currentTick
    ) {
        StepExecutionState st = exec.stepState;
        if (exec.isStoppedSupplier.getAsBoolean()) {
            if (this.harvestSession != null) {
                this.harvestSession.markStopped();
                exec.lastHarvestSummary = this.harvestSession.summary();
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                    ActionExecutor.formatHarvestSummary(exec.lastHarvestSummary), st.activeOpId));
            }
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Stopped before harvest_blocks"));
        }
        BlockPosDto origin = step.targetPos();
        if (origin == null || step.radius() == null || step.maxBlocks() == null || step.blockIds().isEmpty()) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                "harvest_blocks requires pos, radius, max_blocks, and non-empty block_ids"));
        }
        boolean autoApproach = step.autoApproach() == null || Boolean.TRUE.equals(step.autoApproach());
        boolean autoEquip = step.autoEquip() == null || Boolean.TRUE.equals(step.autoEquip());
        boolean skipIfAir = step.skipIfAir() == null || Boolean.TRUE.equals(step.skipIfAir());
        String order = (step.order() == null || step.order().isBlank())
            ? HarvestLoopPlanner.ORDER_NEAREST
            : step.order().trim().toLowerCase(Locale.ROOT);

        if (!this.harvestScanDone) {
            Set<String> exactIds = new LinkedHashSet<>();
            for (String rawId : step.blockIds()) {
                if (!ActionExecutor.isExactResourceId(rawId)) {
                    return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                        "harvest_blocks block_ids must contain exact IDs; got '" + rawId + "'"));
                }
                exactIds.add(rawId.trim());
            }
            try {
                this.harvestSession = scanHarvestTargets(
                    level, exec.accessPolicy, origin, step.radius(), exactIds, order, step.maxBlocks()
                );
            } catch (IllegalArgumentException e) {
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, e.getMessage()));
            }
            this.harvestScanDone = true;
            this.harvestDimId = AccessPolicy.dimensionIdOf(level);
            exec.lastHarvestSummary = this.harvestSession.summary();
        }

        if (this.harvestDimId != null && !this.harvestDimId.equals(AccessPolicy.dimensionIdOf(level))) {
            this.harvestSession.markStopped("dimension_changed");
            exec.lastHarvestSummary = this.harvestSession.summary();
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                ActionExecutor.formatHarvestSummary(exec.lastHarvestSummary)));
        }

        if (this.dropSweepPhase) {
            int before = this.dropSweepCollectedCount;
            StepExecutionStatus sweepStatus = tickDropSweep(level, companion, null, null, currentTick);
            int delta = Math.max(0, this.dropSweepCollectedCount - before);
            if (delta > 0) this.harvestSession.recordCollected(delta);
            exec.lastHarvestSummary = this.harvestSession.summary();
            if (sweepStatus == StepExecutionStatus.IN_PROGRESS) {
                return new TickOutcome(StepExecutionStatus.IN_PROGRESS,
                    "Sweeping harvest drops; " + ActionExecutor.formatHarvestSummary(exec.lastHarvestSummary));
            }
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.SUCCEEDED,
                ActionExecutor.formatHarvestSummary(exec.lastHarvestSummary)));
        }

        // Continue active multi-tick break session (or re-aiming for the same in-flight target)
        if (st.activeOpId != null && this.activeHarvestTargetPos != null) {
            if (autoEquip && !exec.hasActiveBreakSession() && level.hasChunkAt(this.activeHarvestTargetPos.toBlockPos())) {
                BlockState resumeState = level.getBlockState(this.activeHarvestTargetPos.toBlockPos());
                if (!resumeState.isAir()) {
                    TickOutcome eq = maybeAutoEquipHarvestTool(level, companion, step, resumeState, currentTick);
                    if (eq != null) return eq;
                }
            }
            WorldInteractions.BreakTickResult res = exec.tickActiveBreak(
                level, companion, this.activeHarvestTargetPos, null, exec.remainingBreakBudgetSupplier.getAsInt()
            );
            return handleHarvestBreakResult(level, companion, res, st.activeOpId, this.activeHarvestTargetPos, currentTick);
        }

        int remainingBreak = exec.remainingBreakBudgetSupplier.getAsInt();
        int cap = this.harvestSession.effectiveWriteCap(remainingBreak);
        HarvestLoopPlanner.HarvestSummary curSummary = this.harvestSession.summary();
        if (cap <= 0) {
            boolean sessionStopped = this.harvestSession.isStopped();
            int sessionMaxBlocks = this.harvestSession.maxBlocks();
            exec.lastHarvestSummary = curSummary;
            if (!sessionStopped && (curSummary.confirmed() >= sessionMaxBlocks || curSummary.remaining() == 0)) {
                TickOutcome sweep = maybeStartHarvestDropSweep(level, companion, origin, step.radius(), currentTick);
                if (sweep != null) return sweep;
            }
            String msg = ActionExecutor.formatHarvestSummary(curSummary);
            StepExecutionStatus status = sessionStopped ? StepExecutionStatus.FAILED
                : (curSummary.confirmed() >= sessionMaxBlocks || curSummary.remaining() == 0)
                    ? StepExecutionStatus.SUCCEEDED
                    : (remainingBreak <= 0 ? StepExecutionStatus.BUDGET_EXHAUSTED : StepExecutionStatus.SUCCEEDED);
            return exec.finishStep(companion, new TickOutcome(status, msg));
        }

        Vec3 eyePos = companion.getEyePosition();
        TargetReachPolicy.TickBudget rayBudget = exec.tickBudget(currentTick);
        HarvestLoopPlanner.TargetSelection selection = selectHarvestTargetWithResume(level, companion, eyePos, rayBudget);
        if (selection == null) {
            return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Continuing harvest scan on next tick");
        }

        if (selection.kind() == HarvestLoopPlanner.SelectionKind.DONE) {
            TickOutcome sweep = maybeStartHarvestDropSweep(level, companion, origin, step.radius(), currentTick);
            if (sweep != null) return sweep;
            exec.lastHarvestSummary = this.harvestSession.summary();
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.SUCCEEDED,
                ActionExecutor.formatHarvestSummary(exec.lastHarvestSummary)));
        }
        if (selection.kind() == HarvestLoopPlanner.SelectionKind.STOPPED) {
            exec.lastHarvestSummary = this.harvestSession.summary();
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                ActionExecutor.formatHarvestSummary(exec.lastHarvestSummary)));
        }

        HarvestLoopPlanner.ScannedTarget target = selection.target();
        BlockPosDto targetPos = target.pos();
        if (!level.hasChunkAt(targetPos.toBlockPos())) {
            return stopHarvest(companion, "chunk_unloaded", StepExecutionStatus.FAILED, null);
        }
        if (exec.accessPolicy.isBlockProtectedForModify(level, targetPos)) {
            return stopHarvest(companion, "protection_denied", StepExecutionStatus.PROTECTION_DENIED, null);
        }
        BlockState actualState = level.getBlockState(targetPos.toBlockPos());
        HarvestLoopPlanner.LiveBlockDecision liveDecision = HarvestLoopPlanner.classifyLiveBlock(
            target.blockId(), PacketEvidenceBus.blockIdOf(actualState), skipIfAir
        );
        if (liveDecision == HarvestLoopPlanner.LiveBlockDecision.SKIP_ALREADY_AIR) {
            this.harvestSession.recordSkipAlreadyAir(targetPos);
            this.harvestPassMadeProgress = true;
            this.harvestPassVisited.clear();
            exec.lastHarvestSummary = this.harvestSession.summary();
            return new TickOutcome(StepExecutionStatus.IN_PROGRESS,
                "Skipped already-air target " + targetPos.key() + " with 0 break budget");
        }
        if (liveDecision == HarvestLoopPlanner.LiveBlockDecision.STOP_BLOCK_DISAPPEARED) {
            return stopHarvest(companion, HarvestLoopPlanner.STOP_BLOCK_DISAPPEARED, StepExecutionStatus.FAILED, null);
        }
        if (liveDecision == HarvestLoopPlanner.LiveBlockDecision.STOP_BLOCK_REPLACED) {
            return stopHarvest(companion, HarvestLoopPlanner.STOP_BLOCK_REPLACED, StepExecutionStatus.FAILED, null);
        }

        if (selection.kind() == HarvestLoopPlanner.SelectionKind.RELOCATE_REQUIRED) {
            if (!autoApproach) {
                this.harvestSession.recordTargetFailed(targetPos, "unreachable_auto_approach_false");
                recordHarvestPassAttempt(targetPos);
                exec.lastHarvestSummary = this.harvestSession.summary();
                if (this.harvestSession.isStopped()) {
                    var summary = exec.lastHarvestSummary;
                    boolean zeroWriteMiss = summary.attempted() == 0 && summary.unresolved() == 0
                        && HarvestLoopPlanner.STOP_MAX_NO_PROGRESS.equals(summary.stopReason());
                    return exec.finishStep(companion, new TickOutcome(
                        zeroWriteMiss ? StepExecutionStatus.SKIPPABLE_TARGET_MISS : StepExecutionStatus.FAILED,
                        ActionExecutor.formatHarvestSummary(summary)));
                }
                return new TickOutcome(StepExecutionStatus.IN_PROGRESS,
                    "Target unreachable with auto_approach=false; skipping " + targetPos.key());
            }
            List<BlockPosDto> bonusTargets = new ArrayList<>();
            for (HarvestLoopPlanner.ScannedTarget cand : this.harvestSession.frozenTargets()) {
                if (cand.pos().equals(targetPos)) continue;
                if (this.harvestSession.targetState(cand.pos()) == HarvestLoopPlanner.TargetState.PENDING) {
                    bonusTargets.add(cand.pos());
                    if (bonusTargets.size() >= 8) break;
                }
            }
            exec.wirePathFollower(step, false, exec.allowPlaceForStep(step));
            PathFollower.FollowStatus fs = exec.pathFollower.startOrContinueInteraction(
                level, companion, targetPos, TargetReachPolicy.ActionKind.BREAK, null, null,
                false, exec.accessPolicy, false, 0, bonusTargets
            );
            exec.drainPathFollowerCounters();
            if (fs == PathFollower.FollowStatus.MOVING) {
                return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Approaching harvest target " + targetPos.key());
            }
            if (fs == PathFollower.FollowStatus.ARRIVED) {
                this.harvestSession.recordRelocationAttempt(targetPos);
                return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Arrived in reach of " + targetPos.key());
            }
            String reason = exec.pathFollower.getLastReason();
            if (ActionExecutor.isReachBudgetExhausted(reason)) {
                return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Waiting for reach budget on " + targetPos.key());
            }
            exec.pathFollower.resetWithAbort(level, companion);
            this.harvestSession.recordRelocationFailure(targetPos, reason);
            recordHarvestPassAttempt(targetPos);
            exec.lastHarvestSummary = this.harvestSession.summary();
            if (this.harvestSession.isStopped()) {
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                    ActionExecutor.formatHarvestSummary(exec.lastHarvestSummary)));
            }
            return new TickOutcome(StepExecutionStatus.IN_PROGRESS,
                "Relocation attempt failed for " + targetPos.key() + ": " + reason);
        }

        if (autoEquip) {
            TickOutcome eq = maybeAutoEquipHarvestTool(level, companion, step, actualState, currentTick);
            if (eq != null) return eq;
        }

        WorldInteractions.PrecheckResult pre = WorldInteractions.checkBreakPreconditions(
            level, companion, exec.accessPolicy, targetPos, null, remainingBreak
        );
        if (!pre.allowed()) {
            if (pre.status() == WorldInteractions.Status.BUDGET_EXHAUSTED) {
                exec.lastHarvestSummary = this.harvestSession.summary();
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.BUDGET_EXHAUSTED,
                    ActionExecutor.formatHarvestSummary(exec.lastHarvestSummary)));
            }
            if (pre.status() == WorldInteractions.Status.PROTECTION_DENIED) {
                return stopHarvest(companion, "protection_denied", StepExecutionStatus.PROTECTION_DENIED, null);
            }
            if (ActionExecutor.isReachBudgetExhausted(pre.detail())) {
                return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Waiting for reach budget on " + targetPos.key());
            }
            this.harvestSession.recordTargetFailed(targetPos, pre.detail());
            recordHarvestPassAttempt(targetPos);
            exec.lastHarvestSummary = this.harvestSession.summary();
            if (this.harvestSession.isStopped()) {
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                    ActionExecutor.formatHarvestSummary(exec.lastHarvestSummary)));
            }
            return new TickOutcome(StepExecutionStatus.IN_PROGRESS, pre.detail());
        }

        companion.releaseAutonomousMovement();
        TargetReachPolicy.HitCandidate cand = TargetReachPolicy.resolveLiveWithPreferredFace(
            level, companion, TargetReachPolicy.ActionKind.BREAK, targetPos, null, null, null,
            WorldInteractions.MAX_INTERACT_REACH, ClipContext.Fluid.NONE, rayBudget, null
        );
        if (!cand.reachable() && ActionExecutor.isReachBudgetExhausted(cand.failureReason())) {
            return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Waiting for reach budget on " + targetPos.key());
        }
        if (cand.reachable() && cand.hitVec() != null) {
            companion.stepFacingToward(cand.hitVec(), CompanionPlayer.FacingOwner.AIM);
        }
        TargetReachPolicy.HitCandidate liveLook = TargetReachPolicy.resolveLookHitLive(
            level, companion, TargetReachPolicy.ActionKind.BREAK, targetPos, null, null,
            WorldInteractions.MAX_INTERACT_REACH, ClipContext.Fluid.NONE, null
        );
        if (!liveLook.reachable()) {
            aimWaitTicks++;
            if (aimWaitTicks > MAX_AIM_WAIT_TICKS) {
                aimWaitTicks = 0;
                this.harvestSession.recordTargetFailed(targetPos, "aim_timeout");
                recordHarvestPassAttempt(targetPos);
                exec.lastHarvestSummary = this.harvestSession.summary();
                if (this.harvestSession.isStopped()) {
                    return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                        ActionExecutor.formatHarvestSummary(exec.lastHarvestSummary)));
                }
            }
            return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Aiming at harvest target " + targetPos.key());
        }
        aimWaitTicks = 0;

        String opId = "hv-" + currentTick + "-" + targetPos.key();
        if (!this.harvestSession.beginBreakAttempt(targetPos, opId, remainingBreak)) {
            exec.lastHarvestSummary = this.harvestSession.summary();
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                ActionExecutor.formatHarvestSummary(exec.lastHarvestSummary)));
        }
        st.activeOpId = opId;
        this.activeHarvestTargetPos = targetPos;
        st.actionIssued = true;
        st.stepDispatchedTick = currentTick;

        WorldInteractions.BreakTickResult res = exec.tickActiveBreak(level, companion, targetPos, null, remainingBreak);
        return handleHarvestBreakResult(level, companion, res, opId, targetPos, currentTick);
    }

    @Nullable
    private HarvestLoopPlanner.TargetSelection selectHarvestTargetWithResume(
        ServerLevel level,
        CompanionPlayer companion,
        Vec3 eyePos,
        TargetReachPolicy.TickBudget rayBudget
    ) {
        if (this.harvestSession.isStopped()) {
            return new HarvestLoopPlanner.TargetSelection(
                HarvestLoopPlanner.SelectionKind.STOPPED, null, 0, this.harvestSession.stopReason()
            );
        }
        List<HarvestLoopPlanner.ScannedTarget> frozen = this.harvestSession.frozenTargets();
        int n = frozen.size();
        if (n == 0) {
            return new HarvestLoopPlanner.TargetSelection(
                HarvestLoopPlanner.SelectionKind.DONE, null, 0, this.harvestSession.stopReason()
            );
        }
        int startIdx = Math.floorMod(this.harvestScanResumeIndex, n);
        HarvestLoopPlanner.ScannedTarget firstEligibleRelocate = null;
        int firstEligibleRelocates = 0;
        boolean anyPending = false;
        for (int offset = 0; offset < n; offset++) {
            int idx = (startIdx + offset) % n;
            HarvestLoopPlanner.ScannedTarget cand = frozen.get(idx);
            if (this.harvestSession.targetState(cand.pos()) != HarvestLoopPlanner.TargetState.PENDING) {
                continue;
            }
            anyPending = true;
            int relocates = this.harvestSession.relocateCount(cand.pos());
            if (level.hasChunkAt(cand.pos().toBlockPos())
                && eyePos.distanceToSqr(cand.pos().x() + 0.5, cand.pos().y() + 0.5, cand.pos().z() + 0.5) <= 36.0) {
                TargetReachPolicy.HitCandidate hit = TargetReachPolicy.resolveLiveWithPreferredFace(
                    level, companion, TargetReachPolicy.ActionKind.BREAK, cand.pos(), null, null, null,
                    null, ClipContext.Fluid.NONE, rayBudget, null
                );
                if (hit.reachable()) {
                    this.harvestScanResumeIndex = (idx + 1) % n;
                    return new HarvestLoopPlanner.TargetSelection(
                        HarvestLoopPlanner.SelectionKind.REACHABLE_HERE, cand, relocates, null
                    );
                }
                if (ActionExecutor.isReachBudgetExhausted(hit.failureReason())) {
                    this.harvestScanResumeIndex = idx;
                    return null;
                }
            }
            if (firstEligibleRelocate == null && relocates < HarvestLoopPlanner.MAX_RELOCATES_PER_TARGET) {
                firstEligibleRelocate = cand;
                firstEligibleRelocates = relocates;
            }
        }
        this.harvestScanResumeIndex = 0;
        if (!anyPending) {
            return new HarvestLoopPlanner.TargetSelection(
                HarvestLoopPlanner.SelectionKind.DONE, null, 0, this.harvestSession.stopReason()
            );
        }
        if (firstEligibleRelocate != null) {
            return new HarvestLoopPlanner.TargetSelection(
                HarvestLoopPlanner.SelectionKind.RELOCATE_REQUIRED, firstEligibleRelocate, firstEligibleRelocates, null
            );
        }
        this.harvestSession.markStopped(HarvestLoopPlanner.STOP_MAX_RELOCATES);
        return new HarvestLoopPlanner.TargetSelection(
            HarvestLoopPlanner.SelectionKind.STOPPED, null, HarvestLoopPlanner.MAX_RELOCATES_PER_TARGET,
            this.harvestSession.stopReason()
        );
    }

    private void recordHarvestPassAttempt(BlockPosDto targetPos) {
        if (this.harvestSession.isStopped()) {
            return;
        }
        this.harvestPassVisited.add(targetPos);
        for (HarvestLoopPlanner.ScannedTarget t : this.harvestSession.frozenTargets()) {
            if (this.harvestSession.targetState(t.pos()) == HarvestLoopPlanner.TargetState.PENDING
                && !this.harvestPassVisited.contains(t.pos())) {
                return;
            }
        }
        this.harvestPassVisited.clear();
        if (!this.harvestPassMadeProgress) {
            this.harvestSession.recordCompletedPassNoProgress();
        }
        this.harvestPassMadeProgress = false;
    }

    @Nullable
    private TickOutcome maybeLeanOutForPlace(
        ServerLevel level,
        CompanionPlayer companion,
        BlockPosDto pos,
        @Nullable Direction face
    ) {
        Vec3 lean = PathFollower.computeOutwardLeanTarget(level, companion, pos, face);
        if (lean == null) {
            return null;
        }
        double dx = lean.x - companion.getX();
        double dz = lean.z - companion.getZ();
        double dist = Math.hypot(dx, dz);
        if (dist <= 0.08 || this.placeLeanTicks >= MAX_AIM_WAIT_TICKS) {
            this.placeLeanTicks = 0;
            return null;
        }
        this.placeLeanTicks++;
        double speed = Math.min(0.10, dist);
        companion.setMovementMotion((dx / dist) * speed, (dz / dist) * speed, false, false, true, false, false, false);
        companion.stepFacingToward(Vec3.atCenterOf(pos.toBlockPos()), CompanionPlayer.FacingOwner.AIM);
        return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Leaning out to place at " + pos.key());
    }

    @Nullable
    private TickOutcome maybeAutoEquipHarvestTool(
        ServerLevel level,
        CompanionPlayer companion,
        PlanStepDto step,
        BlockState actualState,
        long currentTick
    ) {
        Map<String, Integer> liveCounts = CraftingAndSmelting.countInventoryByItem(companion);
        boolean requiresCorrect = actualState.requiresCorrectToolForDrops();
        List<HarvestLoopPlanner.ToolCandidate> candidates = ActionExecutor.buildToolCandidates(
            companion, actualState, liveCounts
        );
        String explicitTool = exec.currentExplicitMainHandTool(companion);
        HarvestLoopPlanner.ToolChoice choice = HarvestLoopPlanner.selectBestTool(
            candidates, null, requiresCorrect, explicitTool
        );
        if ("explicit_tool_cannot_harvest".equals(choice.reason())) {
            return stopHarvest(companion, "explicit_tool_cannot_harvest", StepExecutionStatus.FAILED, null);
        }
        if (choice.action() != HarvestLoopPlanner.ToolAction.NONE && choice.candidate() != null) {
            HarvestLoopPlanner.ToolCandidate best = choice.candidate();
            if (requiresCorrect || best.destroySpeed() > 1.0) {
                if (choice.action() == HarvestLoopPlanner.ToolAction.SELECT_HOTBAR) {
                    WorldInteractions.ActionResult sel = ActionExecutor.selectHotbarIfNeeded(companion, best.hotbarIndex());
                    if (!sel.ok()
                        || companion.getInventory().selected != best.hotbarIndex()
                        || !best.itemId().equals(PacketEvidenceBus.itemIdOf(companion.getMainHandItem()))) {
                        return stopHarvest(companion, "tool_equip_failed", StepExecutionStatus.FAILED, null);
                    }
                } else if (choice.action() == HarvestLoopPlanner.ToolAction.SELF_SWAP) {
                    int targetHotbar = companion.getInventory().selected;
                    SurvivalActionHandler.EquipResult swap = exec.survivalHandler.performSelfSwapSync(
                        level, companion, step.id(), best.menuSlotIndex(), targetHotbar, currentTick
                    );
                    if (!swap.ok()) {
                        return stopHarvest(companion, "tool_equip_failed",
                            swap.outcome() != null ? swap.outcome().status() : StepExecutionStatus.FAILED, swap.opId());
                    }
                    WorldInteractions.ActionResult sel = ActionExecutor.selectHotbarIfNeeded(companion, targetHotbar);
                    if (!sel.ok()
                        || companion.getInventory().selected != targetHotbar
                        || !best.itemId().equals(PacketEvidenceBus.itemIdOf(companion.getMainHandItem()))) {
                        return stopHarvest(companion, "tool_equip_failed", StepExecutionStatus.FAILED, swap.opId());
                    }
                }
            }
        }
        return null;
    }

    TickOutcome executeCollectDrops(
        ServerLevel level,
        CompanionPlayer companion,
        PlanStepDto step,
        long currentTick
    ) {
        if (exec.isStoppedSupplier.getAsBoolean()) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Stopped during collect_drops"));
        }
        if (!this.dropSweepPhase) {
            Vec3 center = step.targetPos() != null ? Vec3.atCenterOf(step.targetPos().toBlockPos()) : companion.position();
            double radius = step.radius() != null ? Math.max(1, Math.min(16, step.radius())) : 6.0;
            int maxTicks = step.maxWaitTicks() != null ? Math.max(1, Math.min(400, step.maxWaitTicks())) : 100;
            startDropSweep(companion, center, radius, maxTicks, currentTick, null);
        }
        StepExecutionStatus status = tickDropSweep(level, companion, step.itemId(), step.itemTag(), currentTick);
        if (status == StepExecutionStatus.IN_PROGRESS) {
            return new TickOutcome(StepExecutionStatus.IN_PROGRESS,
                "Collecting nearby drops (collected=" + this.dropSweepCollectedCount + ")");
        }
        return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.SUCCEEDED,
            "Collected " + this.dropSweepCollectedCount + " dropped item(s)"));
    }

    private TickOutcome handleHarvestBreakResult(
        ServerLevel level,
        CompanionPlayer companion,
        WorldInteractions.BreakTickResult res,
        String trackingOpId,
        BlockPosDto targetPos,
        long currentTick
    ) {
        if (res.status() == WorldInteractions.Status.IN_PROGRESS) {
            if (res.session() != null) {
                aimWaitTicks = 0;
            } else {
                aimWaitTicks++;
                if (aimWaitTicks > MAX_AIM_WAIT_TICKS) {
                    aimWaitTicks = 0;
                    this.harvestSession.markOpFailed(trackingOpId, false);
                    clearHarvestInFlightBreakState();
                    exec.lastHarvestSummary = this.harvestSession.summary();
                    if (this.harvestSession.isStopped()) {
                        return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                            ActionExecutor.formatHarvestSummary(exec.lastHarvestSummary), trackingOpId));
                    }
                    return new TickOutcome(StepExecutionStatus.IN_PROGRESS,
                        "Lost alignment on " + targetPos.key(), trackingOpId);
                }
            }
            exec.lastHarvestSummary = this.harvestSession.summary();
            return new TickOutcome(StepExecutionStatus.IN_PROGRESS, res.detail(), trackingOpId);
        }
        aimWaitTicks = 0;
        if (res.status() == WorldInteractions.Status.COMPLETED_ACTION) {
            exec.markWorldWrite(currentTick);
            exec.recordBreakUsed(1);
            String recordedOpId = exec.recordOp("break_block", EffectsState.CONFIRMED, 1, 1, res.detail(), currentTick);
            this.harvestSession.recordOpConfirmed(trackingOpId);
            this.harvestPassMadeProgress = true;
            this.harvestPassVisited.clear();
            clearHarvestInFlightBreakState();
            HarvestLoopPlanner.ScannedTarget next = this.harvestSession.peekNextPendingTarget(targetPos);
            if (next != null && level.hasChunkAt(next.pos().toBlockPos())) {
                TargetReachPolicy.TickBudget budget = exec.tickBudget(currentTick);
                if (budget.raycastsRemaining() > 0) {
                    TargetReachPolicy.HitCandidate nextHit = TargetReachPolicy.resolveLiveWithPreferredFace(
                        level, companion, TargetReachPolicy.ActionKind.BREAK, next.pos(), null, null, null,
                        WorldInteractions.MAX_INTERACT_REACH, ClipContext.Fluid.NONE, budget, null
                    );
                    if (nextHit.reachable() && nextHit.hitVec() != null) {
                        companion.stepFacingToward(nextHit.hitVec(), CompanionPlayer.FacingOwner.AIM);
                    }
                }
            }
            exec.lastHarvestSummary = this.harvestSession.summary();
            return new TickOutcome(StepExecutionStatus.IN_PROGRESS,
                "Broke " + targetPos.key() + "; " + ActionExecutor.formatHarvestSummary(exec.lastHarvestSummary),
                recordedOpId);
        }
        exec.recordOp("break_block", EffectsState.NONE, 1, 0, res.detail(), currentTick);
        if (res.status() == WorldInteractions.Status.BUDGET_EXHAUSTED) {
            this.harvestSession.abortUnissuedOp(trackingOpId);
            clearHarvestInFlightBreakState();
            exec.lastHarvestSummary = this.harvestSession.summary();
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.BUDGET_EXHAUSTED,
                ActionExecutor.formatHarvestSummary(exec.lastHarvestSummary), trackingOpId));
        }
        if (res.status() == WorldInteractions.Status.PROTECTION_DENIED) {
            this.harvestSession.markOpFailed(trackingOpId, false);
            clearHarvestInFlightBreakState();
            return stopHarvest(companion, "protection_denied", StepExecutionStatus.PROTECTION_DENIED, trackingOpId);
        }
        if (res.status() == WorldInteractions.Status.ABORTED) {
            this.harvestSession.markOpFailed(trackingOpId, false);
            clearHarvestInFlightBreakState();
            return stopHarvest(companion, null, StepExecutionStatus.FAILED, trackingOpId);
        }
        this.harvestSession.markOpFailed(trackingOpId, false);
        clearHarvestInFlightBreakState();
        exec.lastHarvestSummary = this.harvestSession.summary();
        if (this.harvestSession.isStopped()) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                ActionExecutor.formatHarvestSummary(exec.lastHarvestSummary), trackingOpId));
        }
        return new TickOutcome(StepExecutionStatus.IN_PROGRESS, res.detail(), trackingOpId);
    }

    @Nullable
    private TickOutcome maybeStartHarvestDropSweep(
        ServerLevel level, CompanionPlayer companion, BlockPosDto origin, int radius, long currentTick
    ) {
        double sweepRadius = Math.max(4.5, Math.min(8.0, radius + 2.0));
        Vec3 originVec = Vec3.atCenterOf(origin.toBlockPos());
        if (!exec.isStoppedSupplier.getAsBoolean()
            && ActionExecutor.findNearestReachableDrop(level, companion, originVec, sweepRadius, null, null, null) != null) {
            startDropSweep(companion, originVec, sweepRadius, 60, currentTick, null);
            exec.lastHarvestSummary = this.harvestSession.summary();
            return new TickOutcome(StepExecutionStatus.IN_PROGRESS,
                "Harvest finished; sweeping drops around " + origin.key());
        }
        return null;
    }

    private TickOutcome stopHarvest(
        CompanionPlayer companion, @Nullable String reason, StepExecutionStatus status, @Nullable String opId
    ) {
        if (reason == null) {
            this.harvestSession.markStopped();
        } else {
            this.harvestSession.markStopped(reason);
        }
        exec.lastHarvestSummary = this.harvestSession.summary();
        return exec.finishStep(companion, new TickOutcome(status,
            ActionExecutor.formatHarvestSummary(exec.lastHarvestSummary), opId));
    }

    private void clearHarvestInFlightBreakState() {
        exec.stepState.activeOpId = null;
        this.activeHarvestTargetPos = null;
        exec.stepState.actionIssued = false;
    }

    @Nullable
    private TickOutcome maybeAutoEquipToolForBlock(
        ServerLevel level, CompanionPlayer companion, PlanStepDto step, BlockState targetState, long currentTick
    ) {
        String requestedItem = (step.itemId() != null && !step.itemId().isBlank()) ? step.itemId().trim() : null;
        boolean requiresCorrect = targetState.requiresCorrectToolForDrops();
        Map<String, Integer> liveCounts = CraftingAndSmelting.countInventoryByItem(companion);
        List<HarvestLoopPlanner.ToolCandidate> candidates = ActionExecutor.buildToolCandidates(
            companion, targetState, liveCounts
        );
        String explicitTool = (requestedItem == null) ? exec.currentExplicitMainHandTool(companion) : null;
        HarvestLoopPlanner.ToolChoice choice = HarvestLoopPlanner.selectBestTool(
            candidates, requestedItem, requiresCorrect, explicitTool
        );
        if (choice.action() == HarvestLoopPlanner.ToolAction.NONE || choice.candidate() == null) {
            if ("explicit_tool_cannot_harvest".equals(choice.reason())) {
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                    "Explicit main-hand tool " + explicitTool + " cannot harvest target block"));
            }
            if (requestedItem != null) {
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.INSUFFICIENT_STOCK,
                    SurvivalActionHandler.equipFailureDetail(requestedItem, choice.reason())));
            }
            return null;
        }
        HarvestLoopPlanner.ToolCandidate best = choice.candidate();
        if (requestedItem == null && !requiresCorrect && best.destroySpeed() <= 1.0) return null;
        return switch (choice.action()) {
            case KEEP_MAIN_HAND, NONE -> null;
            case SELECT_HOTBAR -> {
                WorldInteractions.ActionResult sel = ActionExecutor.selectHotbarIfNeeded(companion, best.hotbarIndex());
                if (!sel.ok()
                    || companion.getInventory().selected != best.hotbarIndex()
                    || !best.itemId().equals(PacketEvidenceBus.itemIdOf(companion.getMainHandItem()))) {
                    yield exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                        sel.ok() ? "Selected hotbar item mismatch for " + best.itemId() : sel.detail()));
                }
                yield null;
            }
            case SELF_SWAP -> {
                int targetHotbar = companion.getInventory().selected;
                SurvivalActionHandler.EquipResult swap = exec.survivalHandler.performSelfSwapSync(
                    level, companion, step.id(), best.menuSlotIndex(), targetHotbar, currentTick
                );
                if (!swap.ok()) yield exec.finishStep(companion, swap.outcome());
                WorldInteractions.ActionResult sel = ActionExecutor.selectHotbarIfNeeded(companion, targetHotbar);
                if (!sel.ok()
                    || companion.getInventory().selected != targetHotbar
                    || !best.itemId().equals(PacketEvidenceBus.itemIdOf(companion.getMainHandItem()))) {
                    yield exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                        sel.ok() ? "Swapped main-hand item mismatch for " + best.itemId() : sel.detail(), swap.opId()));
                }
                yield null;
            }
        };
    }

    static HarvestLoopPlanner.HarvestSession scanHarvestTargets(
        ServerLevel level,
        AccessPolicy accessPolicy,
        BlockPosDto origin,
        int radius,
        Set<String> exactBlockIds,
        String order,
        int maxBlocks
    ) {
        Objects.requireNonNull(level, "level");
        Objects.requireNonNull(accessPolicy, "accessPolicy");
        Objects.requireNonNull(origin, "origin");
        Objects.requireNonNull(exactBlockIds, "exactBlockIds");
        if (radius < HarvestLoopPlanner.MIN_RADIUS || radius > HarvestLoopPlanner.MAX_RADIUS) {
            throw new IllegalArgumentException("radius must be in [" + HarvestLoopPlanner.MIN_RADIUS
                + ".." + HarvestLoopPlanner.MAX_RADIUS + "], got " + radius);
        }
        String dimId = AccessPolicy.dimensionIdOf(level);
        AccessPolicy.DimensionModifySnapshot modSnap = accessPolicy.snapshotModifyForDimension(dimId);
        long radiusSq = (long) radius * radius;
        boolean truncated = false;
        WorldObservation.LoadedChunkCache<LevelChunk> chunkCache = WorldObservation.LoadedChunkCache.forLevel(level);
        BlockPos.MutableBlockPos cursor = new BlockPos.MutableBlockPos();
        List<HarvestLoopPlanner.ScannedTarget> targets = new ArrayList<>();
        for (int dy = -radius; dy <= radius; dy++) {
            int y = origin.y() + dy;
            if (level.isOutsideBuildHeight(y)) continue;
            for (int dx = -radius; dx <= radius; dx++) {
                int x = origin.x() + dx;
                int cx = x >> 4;
                for (int dz = -radius; dz <= radius; dz++) {
                    if ((long) dx * dx + (long) dy * dy + (long) dz * dz > radiusSq) continue;
                    int z = origin.z() + dz;
                    int cz = z >> 4;
                    LevelChunk chunk = chunkCache.getLoadedChunk(cx, cz);
                    if (chunk == null) {
                        truncated = true;
                        continue;
                    }
                    cursor.set(x, y, z);
                    BlockState state = chunk.getBlockState(cursor);
                    String blockId = PacketEvidenceBus.blockIdOf(state);
                    if (!exactBlockIds.contains(blockId) || modSnap.isProtected(x, y, z)) continue;
                    targets.add(new HarvestLoopPlanner.ScannedTarget(new BlockPosDto(x, y, z), blockId));
                }
            }
        }
        return HarvestLoopPlanner.HarvestSession.create(origin, radius, exactBlockIds, order, maxBlocks, targets, truncated);
    }
}
