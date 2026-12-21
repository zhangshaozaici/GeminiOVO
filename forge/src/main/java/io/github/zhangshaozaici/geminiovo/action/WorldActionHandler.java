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
import io.github.zhangshaozaici.geminiovo.planning.StepExecutionStatus;
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy;
import net.minecraft.core.BlockPos;
import net.minecraft.core.Direction;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.world.InteractionHand;
import net.minecraft.world.level.ClipContext;
import net.minecraft.world.level.block.state.BlockState;
import net.minecraft.world.level.chunk.LevelChunk;
import net.minecraft.world.phys.Vec3;

import javax.annotation.Nullable;
import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.Set;

/**
 * Handles synchronous world-interaction actions: break_block, place_block, use_block,
 * harvest_blocks, and collect_drops.
 */
final class WorldActionHandler {

    private final ActionExecutor exec;

    WorldActionHandler(ActionExecutor exec) {
        this.exec = exec;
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
        if (st.dropSweepPhase) {
            if (exec.isStoppedSupplier.getAsBoolean()) {
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.SUCCEEDED,
                    "Break confirmed (drop sweep stopped)", st.dropSweepOpId));
            }
            if (exec.tickDropSweep(level, companion, null, null, currentTick) != StepExecutionStatus.IN_PROGRESS) {
                int collected = st.dropSweepCollectedCount;
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.SUCCEEDED,
                    collected > 0 ? "Broke block and collected " + collected + " drop(s)" : "Broke block",
                    st.dropSweepOpId));
            }
            return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Collecting dropped items after break", st.dropSweepOpId);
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
                    level, companion, step, pos, TargetReachPolicy.ActionKind.BREAK, null, face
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
            st.actionIssued = true;
            st.stepDispatchedTick = currentTick;
            companion.releaseAutonomousMovement();
            companion.stepFacingToward(Vec3.atCenterOf(pos.toBlockPos()), CompanionPlayer.FacingOwner.AIM);
        }

        int remainingBudget = exec.remainingBreakBudgetSupplier.getAsInt();
        companion.stepFacingToward(Vec3.atCenterOf(pos.toBlockPos()), CompanionPlayer.FacingOwner.AIM);
        WorldInteractions.BreakTickResult res = WorldInteractions.breakBlockTick(
            level, companion, exec.accessPolicy, pos, face, remainingBudget, exec.isStoppedSupplier, st.activeBreakSession
        );
        if (res.status() == WorldInteractions.Status.IN_PROGRESS) {
            st.activeBreakSession = res.session();
            if ((currentTick - st.stepDispatchedTick) % 4L == 0L) {
                companion.swing(InteractionHand.MAIN_HAND, true);
            }
            return new TickOutcome(StepExecutionStatus.IN_PROGRESS, res.detail());
        }
        st.activeBreakSession = null;
        if (res.status() != WorldInteractions.Status.COMPLETED_ACTION) {
            exec.recordOp("break_block", EffectsState.NONE, 1, 0, res.detail(), currentTick);
            return exec.finishStep(companion, new TickOutcome(ActionExecutor.mapWorldStatus(res.status()), res.detail()));
        }
        companion.swing(InteractionHand.MAIN_HAND, true);
        exec.recordBreakUsed(1);
        String opId = exec.recordOp("break_block", EffectsState.CONFIRMED, 1, 1, res.detail(), currentTick);
        Vec3 center = Vec3.atCenterOf(pos.toBlockPos());
        if (!exec.isStoppedSupplier.getAsBoolean()
            && ActionExecutor.findNearestReachableDrop(level, companion, center, 4.0, null, null, null) != null) {
            exec.startDropSweep(companion, center, 4.0, 35, currentTick, opId);
            return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Broke block; sweeping drops", opId);
        }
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
        if (ActionExecutor.shouldAutoApproach(step)) {
            if (!level.hasChunkAt(pos.toBlockPos())) {
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Placement chunk is unloaded"));
            }
            if (exec.accessPolicy.isBlockProtectedForModify(level, pos)) {
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.PROTECTION_DENIED,
                    "Placement position " + pos.key() + " is protected"));
            }
            BlockPosDto explicitSupport = face != null
                ? BlockPosDto.from(pos.toBlockPos().relative(face.getOpposite()))
                : null;
            TickOutcome approach = exec.maybeRunAtomicApproach(
                level, companion, step, pos, TargetReachPolicy.ActionKind.PLACE, explicitSupport, face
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
            return exec.finishStep(companion, new TickOutcome(ActionExecutor.mapWorldStatus(pre.status()), pre.detail()));
        }
        companion.releaseAutonomousMovement();
        companion.stepFacingToward(Vec3.atCenterOf(pos.toBlockPos()), CompanionPlayer.FacingOwner.AIM);
        WorldInteractions.ActionResult res = WorldInteractions.placeBlock(
            level, companion, exec.accessPolicy, pos, face, hand, remainingBudget, step.itemId()
        );
        if (res.ok()) {
            companion.swing(hand, true);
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
        Direction face = ActionExecutor.parseFaceOrDefault(step.face(), Direction.UP);
        if (face == null) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Invalid use_block face: " + step.face()));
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
        if (ActionExecutor.shouldAutoApproach(step)) {
            AccessPolicy.ContainerAccess access = exec.accessPolicy.checkContainerAccess(level, pos);
            if (access != AccessPolicy.ContainerAccess.ALLOWED) {
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.PROTECTION_DENIED,
                    "Block at " + pos.key() + " denied by protection (" + access.wire() + ")"));
            }
            TickOutcome approach = exec.maybeRunAtomicApproach(
                level, companion, step, pos, TargetReachPolicy.ActionKind.USE_BLOCK, null, face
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
        companion.stepFacingToward(Vec3.atCenterOf(pos.toBlockPos()), CompanionPlayer.FacingOwner.AIM);
        var previousMenu = companion.containerMenu;
        WorldInteractions.ActionResult res = WorldInteractions.useBlock(
            level, companion, exec.accessPolicy, pos, face, hand, remainingPlaceBudget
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
            companion.swing(hand, true);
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
            if (st.harvestSession != null) {
                st.harvestSession.markStopped();
                exec.lastHarvestSummary = st.harvestSession.summary();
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

        if (!st.harvestScanDone) {
            Set<String> exactIds = new LinkedHashSet<>();
            for (String rawId : step.blockIds()) {
                if (!ActionExecutor.isExactResourceId(rawId)) {
                    return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                        "harvest_blocks block_ids must contain exact IDs; got '" + rawId + "'"));
                }
                exactIds.add(rawId.trim());
            }
            try {
                st.harvestSession = scanHarvestTargets(
                    level, exec.accessPolicy, origin, step.radius(), exactIds, order, step.maxBlocks()
                );
            } catch (IllegalArgumentException e) {
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, e.getMessage()));
            }
            st.harvestScanDone = true;
            st.harvestDimId = AccessPolicy.dimensionIdOf(level);
            exec.lastHarvestSummary = st.harvestSession.summary();
        }

        if (st.harvestDimId != null && !st.harvestDimId.equals(AccessPolicy.dimensionIdOf(level))) {
            st.harvestSession.markStopped("dimension_changed");
            exec.lastHarvestSummary = st.harvestSession.summary();
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                ActionExecutor.formatHarvestSummary(exec.lastHarvestSummary)));
        }

        if (st.dropSweepPhase) {
            int before = st.dropSweepCollectedCount;
            StepExecutionStatus sweepStatus = exec.tickDropSweep(level, companion, null, null, currentTick);
            int delta = Math.max(0, st.dropSweepCollectedCount - before);
            if (delta > 0) st.harvestSession.recordCollected(delta);
            exec.lastHarvestSummary = st.harvestSession.summary();
            if (sweepStatus == StepExecutionStatus.IN_PROGRESS) {
                return new TickOutcome(StepExecutionStatus.IN_PROGRESS,
                    "Sweeping harvest drops; " + ActionExecutor.formatHarvestSummary(exec.lastHarvestSummary));
            }
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.SUCCEEDED,
                ActionExecutor.formatHarvestSummary(exec.lastHarvestSummary)));
        }

        // Continue active multi-tick break session
        if (st.activeOpId != null && st.activeBreakSession != null && st.activeHarvestTargetPos != null) {
            companion.stepFacingToward(Vec3.atCenterOf(st.activeHarvestTargetPos.toBlockPos()), CompanionPlayer.FacingOwner.AIM);
            WorldInteractions.BreakTickResult res = WorldInteractions.breakBlockTick(
                level, companion, exec.accessPolicy, st.activeHarvestTargetPos, null,
                exec.remainingBreakBudgetSupplier.getAsInt(), exec.isStoppedSupplier, st.activeBreakSession
            );
            return handleHarvestBreakResult(companion, res, st.activeOpId, st.activeHarvestTargetPos, currentTick);
        }

        int remainingBreak = exec.remainingBreakBudgetSupplier.getAsInt();
        int cap = st.harvestSession.effectiveWriteCap(remainingBreak);
        HarvestLoopPlanner.HarvestSummary curSummary = st.harvestSession.summary();
        if (cap <= 0) {
            boolean sessionStopped = st.harvestSession.isStopped();
            int sessionMaxBlocks = st.harvestSession.maxBlocks();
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

        BlockPosDto standPos = BlockPosDto.from(companion.blockPosition());
        Vec3 eyePos = companion.getEyePosition();
        TargetReachPolicy.TickBudget rayBudget = TargetReachPolicy.TickBudget.defaultTick();
        HarvestLoopPlanner.TargetSelection selection = st.harvestSession.selectNextTarget(pos -> {
            if (!level.hasChunkAt(pos.toBlockPos())) return false;
            if (eyePos.distanceToSqr(pos.x() + 0.5, pos.y() + 0.5, pos.z() + 0.5) > 36.0) return false;
            return TargetReachPolicy.resolveLive(
                level, companion, TargetReachPolicy.ActionKind.BREAK, pos, null, null,
                null, ClipContext.Fluid.NONE, rayBudget
            ).reachable();
        }, standPos);

        if (selection.kind() == HarvestLoopPlanner.SelectionKind.DONE) {
            TickOutcome sweep = maybeStartHarvestDropSweep(level, companion, origin, step.radius(), currentTick);
            if (sweep != null) return sweep;
            exec.lastHarvestSummary = st.harvestSession.summary();
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.SUCCEEDED,
                ActionExecutor.formatHarvestSummary(exec.lastHarvestSummary)));
        }
        if (selection.kind() == HarvestLoopPlanner.SelectionKind.STOPPED) {
            exec.lastHarvestSummary = st.harvestSession.summary();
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
            st.harvestSession.recordSkipAlreadyAir(targetPos);
            exec.lastHarvestSummary = st.harvestSession.summary();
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
                st.harvestSession.recordTargetFailed(targetPos);
                exec.lastHarvestSummary = st.harvestSession.summary();
                if (st.harvestSession.isStopped()) {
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
            for (HarvestLoopPlanner.ScannedTarget cand : st.harvestSession.frozenTargets()) {
                if (cand.pos().equals(targetPos)) continue;
                if (st.harvestSession.targetState(cand.pos()) == HarvestLoopPlanner.TargetState.PENDING) {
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
                st.harvestSession.recordRelocationAttempt(targetPos);
                return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Arrived in reach of " + targetPos.key());
            }
            String reason = exec.pathFollower.getLastReason();
            exec.pathFollower.reset();
            st.harvestSession.recordRelocationFailure(targetPos);
            exec.lastHarvestSummary = st.harvestSession.summary();
            if (st.harvestSession.isStopped()) {
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                    ActionExecutor.formatHarvestSummary(exec.lastHarvestSummary)));
            }
            return new TickOutcome(StepExecutionStatus.IN_PROGRESS,
                "Relocation attempt failed for " + targetPos.key() + ": " + reason);
        }

        if (autoEquip) {
            Map<String, Integer> liveCounts = CraftingAndSmelting.countInventoryByItem(companion);
            boolean requiresCorrect = actualState.requiresCorrectToolForDrops();
            List<HarvestLoopPlanner.ToolCandidate> candidates = ActionExecutor.buildToolCandidates(
                companion, actualState, liveCounts
            );
            HarvestLoopPlanner.ToolChoice choice = HarvestLoopPlanner.selectBestTool(candidates, null, requiresCorrect);
            if (choice.action() != HarvestLoopPlanner.ToolAction.NONE && choice.candidate() != null) {
                HarvestLoopPlanner.ToolCandidate best = choice.candidate();
                if (requiresCorrect || best.destroySpeed() > 1.0) {
                    if (choice.action() == HarvestLoopPlanner.ToolAction.SELECT_HOTBAR) {
                        WorldInteractions.ActionResult sel = ActionExecutor.selectHotbarIfNeeded(companion, best.hotbarIndex());
                        if (!sel.ok()) return stopHarvest(companion, "tool_equip_failed", StepExecutionStatus.FAILED, null);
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
                        if (!sel.ok()) return stopHarvest(companion, "tool_equip_failed", StepExecutionStatus.FAILED, swap.opId());
                    }
                }
            }
        }

        companion.stepFacingToward(Vec3.atCenterOf(targetPos.toBlockPos()), CompanionPlayer.FacingOwner.AIM);
        WorldInteractions.PrecheckResult pre = WorldInteractions.checkBreakPreconditions(
            level, companion, exec.accessPolicy, targetPos, null, remainingBreak
        );
        if (!pre.allowed()) {
            if (pre.status() == WorldInteractions.Status.BUDGET_EXHAUSTED) {
                exec.lastHarvestSummary = st.harvestSession.summary();
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.BUDGET_EXHAUSTED,
                    ActionExecutor.formatHarvestSummary(exec.lastHarvestSummary)));
            }
            if (pre.status() == WorldInteractions.Status.PROTECTION_DENIED) {
                return stopHarvest(companion, "protection_denied", StepExecutionStatus.PROTECTION_DENIED, null);
            }
            st.harvestSession.recordTargetFailed(targetPos);
            exec.lastHarvestSummary = st.harvestSession.summary();
            if (st.harvestSession.isStopped()) {
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                    ActionExecutor.formatHarvestSummary(exec.lastHarvestSummary)));
            }
            return new TickOutcome(StepExecutionStatus.IN_PROGRESS, pre.detail());
        }

        String opId = "hv-" + currentTick + "-" + targetPos.key();
        if (!st.harvestSession.beginBreakAttempt(targetPos, opId, remainingBreak)) {
            exec.lastHarvestSummary = st.harvestSession.summary();
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                ActionExecutor.formatHarvestSummary(exec.lastHarvestSummary)));
        }
        st.activeOpId = opId;
        st.activeHarvestTargetPos = targetPos;
        st.actionIssued = true;
        st.stepDispatchedTick = currentTick;

        WorldInteractions.BreakTickResult res = WorldInteractions.breakBlockTick(
            level, companion, exec.accessPolicy, targetPos, null, remainingBreak, exec.isStoppedSupplier, null
        );
        return handleHarvestBreakResult(companion, res, opId, targetPos, currentTick);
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
        if (!exec.stepState.dropSweepPhase) {
            Vec3 center = step.targetPos() != null ? Vec3.atCenterOf(step.targetPos().toBlockPos()) : companion.position();
            double radius = step.radius() != null ? Math.max(1, Math.min(16, step.radius())) : 6.0;
            int maxTicks = step.maxWaitTicks() != null ? Math.max(1, Math.min(400, step.maxWaitTicks())) : 100;
            exec.startDropSweep(companion, center, radius, maxTicks, currentTick, null);
        }
        StepExecutionStatus status = exec.tickDropSweep(level, companion, step.itemId(), step.itemTag(), currentTick);
        if (status == StepExecutionStatus.IN_PROGRESS) {
            return new TickOutcome(StepExecutionStatus.IN_PROGRESS,
                "Collecting nearby drops (collected=" + exec.stepState.dropSweepCollectedCount + ")");
        }
        return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.SUCCEEDED,
            "Collected " + exec.stepState.dropSweepCollectedCount + " dropped item(s)"));
    }

    private TickOutcome handleHarvestBreakResult(
        CompanionPlayer companion,
        WorldInteractions.BreakTickResult res,
        String trackingOpId,
        BlockPosDto targetPos,
        long currentTick
    ) {
        StepExecutionState st = exec.stepState;
        if (res.status() == WorldInteractions.Status.IN_PROGRESS) {
            st.activeBreakSession = res.session();
            if ((currentTick - st.stepDispatchedTick) % 4L == 0L) {
                companion.swing(InteractionHand.MAIN_HAND, true);
            }
            exec.lastHarvestSummary = st.harvestSession.summary();
            return new TickOutcome(StepExecutionStatus.IN_PROGRESS, res.detail(), trackingOpId);
        }
        st.activeBreakSession = null;
        if (res.status() == WorldInteractions.Status.COMPLETED_ACTION) {
            companion.swing(InteractionHand.MAIN_HAND, true);
            exec.recordBreakUsed(1);
            String recordedOpId = exec.recordOp("break_block", EffectsState.CONFIRMED, 1, 1, res.detail(), currentTick);
            st.harvestSession.recordOpConfirmed(trackingOpId);
            clearHarvestInFlightBreakState();
            exec.lastHarvestSummary = st.harvestSession.summary();
            return new TickOutcome(StepExecutionStatus.IN_PROGRESS,
                "Broke " + targetPos.key() + "; " + ActionExecutor.formatHarvestSummary(exec.lastHarvestSummary),
                recordedOpId);
        }
        exec.recordOp("break_block", EffectsState.NONE, 1, 0, res.detail(), currentTick);
        if (res.status() == WorldInteractions.Status.BUDGET_EXHAUSTED) {
            st.harvestSession.abortUnissuedOp(trackingOpId);
            clearHarvestInFlightBreakState();
            exec.lastHarvestSummary = st.harvestSession.summary();
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.BUDGET_EXHAUSTED,
                ActionExecutor.formatHarvestSummary(exec.lastHarvestSummary), trackingOpId));
        }
        if (res.status() == WorldInteractions.Status.PROTECTION_DENIED) {
            st.harvestSession.markOpFailed(trackingOpId, false);
            clearHarvestInFlightBreakState();
            return stopHarvest(companion, "protection_denied", StepExecutionStatus.PROTECTION_DENIED, trackingOpId);
        }
        if (res.status() == WorldInteractions.Status.ABORTED) {
            st.harvestSession.markOpFailed(trackingOpId, false);
            clearHarvestInFlightBreakState();
            return stopHarvest(companion, null, StepExecutionStatus.FAILED, trackingOpId);
        }
        st.harvestSession.markOpFailed(trackingOpId, false);
        clearHarvestInFlightBreakState();
        exec.lastHarvestSummary = st.harvestSession.summary();
        if (st.harvestSession.isStopped()) {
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
            exec.startDropSweep(companion, originVec, sweepRadius, 60, currentTick, null);
            exec.lastHarvestSummary = exec.stepState.harvestSession.summary();
            return new TickOutcome(StepExecutionStatus.IN_PROGRESS,
                "Harvest finished; sweeping drops around " + origin.key());
        }
        return null;
    }

    private TickOutcome stopHarvest(
        CompanionPlayer companion, @Nullable String reason, StepExecutionStatus status, @Nullable String opId
    ) {
        if (reason == null) {
            exec.stepState.harvestSession.markStopped();
        } else {
            exec.stepState.harvestSession.markStopped(reason);
        }
        exec.lastHarvestSummary = exec.stepState.harvestSession.summary();
        return exec.finishStep(companion, new TickOutcome(status,
            ActionExecutor.formatHarvestSummary(exec.lastHarvestSummary), opId));
    }

    private void clearHarvestInFlightBreakState() {
        exec.stepState.activeOpId = null;
        exec.stepState.activeBreakSession = null;
        exec.stepState.activeHarvestTargetPos = null;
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
        HarvestLoopPlanner.ToolChoice choice = HarvestLoopPlanner.selectBestTool(candidates, requestedItem, requiresCorrect);
        if (choice.action() == HarvestLoopPlanner.ToolAction.NONE || choice.candidate() == null) {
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
                yield sel.ok() ? null : exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, sel.detail()));
            }
            case SELF_SWAP -> {
                int targetHotbar = companion.getInventory().selected;
                SurvivalActionHandler.EquipResult swap = exec.survivalHandler.performSelfSwapSync(
                    level, companion, step.id(), best.menuSlotIndex(), targetHotbar, currentTick
                );
                if (!swap.ok()) yield exec.finishStep(companion, swap.outcome());
                WorldInteractions.ActionResult sel = ActionExecutor.selectHotbarIfNeeded(companion, targetHotbar);
                yield sel.ok() ? null : exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, sel.detail(), swap.opId()));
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
                    if (!level.getChunkSource().hasChunk(cx, cz)) {
                        truncated = true;
                        continue;
                    }
                    LevelChunk chunk = level.getChunkSource().getChunkNow(cx, cz);
                    if (chunk == null) {
                        truncated = true;
                        continue;
                    }
                    BlockState state = chunk.getBlockState(new BlockPos(x, y, z));
                    String blockId = PacketEvidenceBus.blockIdOf(state);
                    if (!exactBlockIds.contains(blockId) || modSnap.isProtected(x, y, z)) continue;
                    targets.add(new HarvestLoopPlanner.ScannedTarget(new BlockPosDto(x, y, z), blockId));
                }
            }
        }
        return HarvestLoopPlanner.HarvestSession.create(origin, radius, exactBlockIds, order, maxBlocks, targets, truncated);
    }
}
