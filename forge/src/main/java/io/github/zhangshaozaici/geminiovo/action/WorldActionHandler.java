package io.github.zhangshaozaici.geminiovo.action;

import io.github.zhangshaozaici.geminiovo.interaction.BlockAim;
import io.github.zhangshaozaici.geminiovo.interaction.BlockGoal;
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
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.SupplyProgress;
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
import net.minecraft.world.level.block.Block;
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
import java.util.function.Predicate;

/**
 * Handles synchronous world-interaction actions: break_block, place_block, use_block,
 * harvest_blocks, and collect_drops.
 */
public final class WorldActionHandler {

    private static final int MAX_AIM_WAIT_TICKS = 24;

    private final ActionExecutor exec;

    // WorldActionHandler-exclusive state (kept out of shared ActionExecutor.StepExecutionState)
    private int aimWaitTicks = 0;
    private int placeLeanTicks = 0;
    @Nullable private BlockRepeat repeat;
    @Nullable private ToolPress toolPress;
    enum ToolStage { READY, REJECTED, SPARE }

    /** No hit or live stack survives a hand-off. Recheck both the tool and the target before each press. */
    public record ToolPress(String dimension, String target, String blockData, @Nullable Direction face,
                            PacketEvidenceBus.SlotItemSnapshot held, ToolStage stage) {
        static ToolPress capture(ServerLevel level, BlockPos pos, CompanionPlayer player, @Nullable Direction face, ToolStage stage) {
            var entity = level.getBlockEntity(pos);
            return new ToolPress(AccessPolicy.dimensionIdOf(level), level.getBlockState(pos).toString(),
                entity == null ? "" : PacketEvidenceBus.canonicalTagFingerprint(entity.saveWithoutMetadata()), face,
                PacketEvidenceBus.captureItemStack(player.getInventory().selected, player.getMainHandItem()), stage);
        }

        boolean matches(ServerLevel level, BlockPos pos, CompanionPlayer player) {
            return equals(capture(level, pos, player, face, stage)) && ActionExecutor.isStackUsable(player.getMainHandItem());
        }
    }
    private record HeldClick(long until, Block target, PacketEvidenceBus.SlotItemSnapshot handAfterPress,
                             String op, WorldInteractions.EffectOutcome effect) {}
    @Nullable private HeldClick heldClick;
    private int supportRelocateTicks = 0;
    @Nullable private HarvestLoopPlanner.HarvestSession harvestSession = null;
    @Nullable private HarvestLoopPlanner.ScannedTarget activeHarvestTarget = null;
    private int relocationBudgetWaits;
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

    ActionExecutor.SuspendedStep suspend(StepExecutionState state) {
        return new ActionExecutor.SuspendedStep(state.activeStep, state.stepDispatchedTick, harvestSession, harvestDimId,
            null, repeat, state.transfer, toolPress);
    }

    void resume(ActionExecutor.SuspendedStep saved) {
        harvestSession = saved.harvest();
        harvestDimId = saved.dimension();
        repeat = saved.repeat();
        toolPress = saved.toolPress();
    }

    void resetState() {
        if (this.harvestSession != null) {
            exec.lastHarvestSummary = this.harvestSession.summary();
        }
        this.aimWaitTicks = 0;
        this.placeLeanTicks = 0;
        this.repeat = null;
        this.toolPress = null;
        this.heldClick = null;
        this.supportRelocateTicks = 0;
        this.harvestSession = null;
        this.activeHarvestTarget = null;
        this.relocationBudgetWaits = 0;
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
        this.dropSweepMaxTicks = Math.max(1, maxTicks);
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

    public static boolean canEmitCleanSkippableMiss(
        boolean actionIssued,
        boolean traversalMutatedThisStep,
        boolean stopped
    ) {
        return !actionIssued && !traversalMutatedThisStep && !stopped;
    }

    public static boolean canEmitCleanSkippableMiss(
        boolean actionIssued,
        boolean traversalMutatedThisStep,
        boolean stopped,
        int remainingBreakBudget
    ) {
        return canEmitCleanSkippableMiss(actionIssued, traversalMutatedThisStep, stopped)
            && remainingBreakBudget > 0;
    }

    public static TickOutcome settleBreakResult(
        ActionExecutor exec,
        @Nullable CompanionPlayer companion,
        WorldInteractions.BreakTickResult res,
        long currentTick
    ) {
        WorldInteractions.EffectClassification eff = WorldInteractions.classifyActionEffect(res);
        return switch (eff.outcome()) {
            case CONFIRMED_CHANGE -> {
                exec.markWorldWrite(currentTick);
                if (companion != null) {
                    companion.lockFacingForTick(CompanionPlayer.FacingOwner.AIM);
                }
                exec.recordBreakUsed(1);
                String opId = exec.recordBlockOp("break_block", "target", eff, res.detail(), currentTick, res.change());
                yield exec.finishStep(companion, new TickOutcome(StepExecutionStatus.SUCCEEDED, res.detail(), opId));
            }
            case UNKNOWN_EFFECT -> {
                exec.markWorldWrite(currentTick);
                if (companion != null) {
                    companion.lockFacingForTick(CompanionPlayer.FacingOwner.AIM);
                }
                exec.recordBreakUsed(1);
                String opId = exec.recordOp("break_block", eff.effectsState(), 1, eff.confirmedCount(), res.detail(), currentTick);
                yield exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, res.detail(), opId));
            }
            case ACCEPTED_ONLY -> {
                exec.markWorldWrite(currentTick);
                if (companion != null) {
                    companion.lockFacingForTick(CompanionPlayer.FacingOwner.AIM);
                }
                String opId = exec.recordOp("break_block", eff.effectsState(), 1, eff.confirmedCount(), res.detail(), currentTick);
                yield exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, res.detail(), opId, eff.outcome()));
            }
            default -> {
                String opId = exec.recordOp("break_block", eff.effectsState(), 1, 0, res.detail(), currentTick);
                yield exec.finishStep(companion, new TickOutcome(ActionExecutor.mapWorldStatus(res.status()), res.detail(), opId, eff.outcome()));
            }
        };
    }

    public static TickOutcome settlePlaceResult(
        ActionExecutor exec,
        @Nullable CompanionPlayer companion,
        WorldInteractions.ActionResult res,
        long currentTick
    ) {
        WorldInteractions.EffectClassification eff = WorldInteractions.classifyActionEffect(res);
        return switch (eff.outcome()) {
            case CONFIRMED_CHANGE -> {
                exec.markWorldWrite(currentTick);
                if (companion != null) {
                    companion.lockFacingForTick(CompanionPlayer.FacingOwner.AIM);
                }
                exec.recordPlaceUsed(1);
                String opId = exec.recordBlockOp("place_block", "target", eff, res.detail(), currentTick, res.change());
                yield exec.finishStep(companion, new TickOutcome(StepExecutionStatus.SUCCEEDED, res.detail(), opId));
            }
            case UNKNOWN_EFFECT -> {
                exec.markWorldWrite(currentTick);
                if (companion != null) {
                    companion.lockFacingForTick(CompanionPlayer.FacingOwner.AIM);
                }
                exec.recordPlaceUsed(1);
                String opId = exec.recordOp("place_block", eff.effectsState(), 1, eff.confirmedCount(), res.detail(), currentTick);
                yield exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, res.detail(), opId));
            }
            case ACCEPTED_ONLY -> {
                exec.markWorldWrite(currentTick);
                if (companion != null) {
                    companion.lockFacingForTick(CompanionPlayer.FacingOwner.AIM);
                }
                String opId = exec.recordOp("place_block", eff.effectsState(), 1, eff.confirmedCount(), res.detail(), currentTick);
                yield exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, res.detail(), opId, eff.outcome()));
            }
            default -> {
                String opId = exec.recordOp("place_block", eff.effectsState(), 1, 0, res.detail(), currentTick);
                yield exec.finishStep(companion, new TickOutcome(ActionExecutor.mapWorldStatus(res.status()), res.detail(), opId, eff.outcome()));
            }
        };
    }

    public static TickOutcome settleUseBlockResult(
        ActionExecutor exec,
        @Nullable CompanionPlayer companion,
        WorldInteractions.ActionResult res,
        long currentTick
    ) {
        WorldInteractions.EffectClassification eff = WorldInteractions.classifyActionEffect(res);
        return switch (eff.outcome()) {
            case CONFIRMED_CHANGE, ACCEPTED_ONLY -> {
                exec.markWorldWrite(currentTick);
                if (companion != null) {
                    companion.lockFacingForTick(CompanionPlayer.FacingOwner.AIM);
                }
                String opId = exec.recordBlockOp("use_block", "target", eff, res.detail(), currentTick, res.change());
                yield exec.finishStep(companion, new TickOutcome(StepExecutionStatus.SUCCEEDED, res.detail(), opId, eff.outcome()));
            }
            case UNKNOWN_EFFECT -> {
                exec.markWorldWrite(currentTick);
                if (companion != null) {
                    companion.lockFacingForTick(CompanionPlayer.FacingOwner.AIM);
                }
                String opId = exec.recordOp("use_block", eff.effectsState(), 1, eff.confirmedCount(), res.detail(), currentTick);
                yield exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, res.detail(), opId));
            }
            default -> {
                String opId = exec.recordOp("use_block", eff.effectsState(), 1, 0, res.detail(), currentTick);
                yield exec.finishStep(companion, new TickOutcome(ActionExecutor.mapWorldStatus(res.status()), res.detail(), opId, eff.outcome()));
            }
        };
    }

    public static TickOutcome settleHarvestBreakResult(
        ActionExecutor exec,
        @Nullable CompanionPlayer companion,
        HarvestLoopPlanner.HarvestSession session,
        WorldInteractions.BreakTickResult res,
        String trackingOpId,
        long currentTick
    ) {
        WorldInteractions.EffectClassification eff = WorldInteractions.classifyActionEffect(res);
        return switch (eff.outcome()) {
            case CONFIRMED_CHANGE -> {
                exec.markWorldWrite(currentTick);
                if (companion != null) {
                    companion.lockFacingForTick(CompanionPlayer.FacingOwner.AIM);
                }
                exec.recordBreakUsed(1);
                String recordedOpId = exec.recordBlockOp("break_block", "harvest", eff, res.detail(), currentTick, res.change());
                session.recordOpConfirmed(trackingOpId);
                exec.lastHarvestSummary = session.summary();
                yield new TickOutcome(StepExecutionStatus.IN_PROGRESS,
                    ActionExecutor.formatHarvestSummary(exec.lastHarvestSummary), recordedOpId);
            }
            case UNKNOWN_EFFECT -> {
                exec.markWorldWrite(currentTick);
                if (companion != null) {
                    companion.lockFacingForTick(CompanionPlayer.FacingOwner.AIM);
                }
                exec.recordBreakUsed(1);
                String recordedOpId = exec.recordOp("break_block", eff.effectsState(), 1, eff.confirmedCount(), res.detail(), currentTick);
                session.markOpUnresolved(trackingOpId);
                session.markStopped(HarvestLoopPlanner.STOP_UNKNOWN_EFFECT);
                exec.lastHarvestSummary = session.summary();
                yield exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                    ActionExecutor.formatHarvestSummary(exec.lastHarvestSummary), recordedOpId));
            }
            case ACCEPTED_ONLY -> {
                exec.markWorldWrite(currentTick);
                if (companion != null) {
                    companion.lockFacingForTick(CompanionPlayer.FacingOwner.AIM);
                }
                String recordedOpId = exec.recordOp("break_block", eff.effectsState(), 1, eff.confirmedCount(), res.detail(), currentTick);
                session.markOpFailed(trackingOpId, false);
                exec.lastHarvestSummary = session.summary();
                if (session.isStopped()) {
                    yield exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                        ActionExecutor.formatHarvestSummary(exec.lastHarvestSummary), recordedOpId));
                }
                yield new TickOutcome(StepExecutionStatus.IN_PROGRESS, res.detail(), recordedOpId);
            }
            default -> {
                String recordedOpId = exec.recordOp("break_block", eff.effectsState(), 1, 0, res.detail(), currentTick);
                if (res.status() == WorldInteractions.Status.BUDGET_EXHAUSTED) {
                    session.abortUnissuedOp(trackingOpId);
                    exec.lastHarvestSummary = session.summary();
                    yield exec.finishStep(companion, new TickOutcome(StepExecutionStatus.BUDGET_EXHAUSTED,
                        ActionExecutor.formatHarvestSummary(exec.lastHarvestSummary), recordedOpId));
                }
                if (res.status() == WorldInteractions.Status.PROTECTION_DENIED) {
                    session.markOpFailed(trackingOpId, false);
                    session.markStopped("protection_denied");
                    exec.lastHarvestSummary = session.summary();
                    yield exec.finishStep(companion, new TickOutcome(StepExecutionStatus.PROTECTION_DENIED,
                        ActionExecutor.formatHarvestSummary(exec.lastHarvestSummary), recordedOpId));
                }
                if (res.status() == WorldInteractions.Status.ABORTED) {
                    session.markOpFailed(trackingOpId, false);
                    session.markStopped();
                    exec.lastHarvestSummary = session.summary();
                    yield exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                        ActionExecutor.formatHarvestSummary(exec.lastHarvestSummary), recordedOpId));
                }
                session.markOpFailed(trackingOpId, false);
                exec.lastHarvestSummary = session.summary();
                if (session.isStopped()) {
                    yield exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                        ActionExecutor.formatHarvestSummary(exec.lastHarvestSummary), recordedOpId));
                }
                yield new TickOutcome(StepExecutionStatus.IN_PROGRESS, res.detail(), recordedOpId);
            }
        };
    }

    @Nullable
    private TickOutcome checkGoal(ServerLevel level, CompanionPlayer companion, PlanStepDto step) {
        if (!step.ensureBlock()) return null;
        var result = BlockGoal.inspect(level, exec.accessPolicy, step).result();
        if (result == BlockGoal.Result.NEEDS_WRITE) return null;
        var status = switch (result) {
            case MATCH -> StepExecutionStatus.SUCCEEDED;
            case PROTECTED -> StepExecutionStatus.PROTECTION_DENIED;
            default -> StepExecutionStatus.FAILED;
        };
        return exec.finishStep(companion, new TickOutcome(status, "Block goal " + result + " at " + step.targetPos().key()));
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

        TickOutcome goal = checkGoal(level, companion, step);
        if (goal != null) return goal;
        if (step.ensureBlock() && exec.remainingBreakBudgetSupplier.getAsInt() <= 0) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.BUDGET_EXHAUSTED,
                "break_budget exhausted at " + pos.key()));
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
            if (!skipIfAir && "skip".equals(step.onFail()) && ActionRegistry.isSkippableOnFail(step.type())
                && level.getBlockState(pos.toBlockPos()).isAir()) {
                int remainingBeforeSkip = exec.remainingBreakBudgetSupplier.getAsInt();
                if (remainingBeforeSkip <= 0) {
                    return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.BUDGET_EXHAUSTED,
                        "break_budget exhausted before skipping missing target at " + pos.key()));
                }
                if (canEmitCleanSkippableMiss(st.actionIssued, st.traversalMutatedThisStep,
                    exec.isStoppedSupplier.getAsBoolean(), remainingBeforeSkip)) {
                    return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.SKIPPABLE_TARGET_MISS,
                        "Target block at " + pos.key() + " disappeared before break"));
                }
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                    "Target block at " + pos.key() + " disappeared after traversal/action side effects; cannot cleanly skip"));
            }
            if (autoApproach && WorldInteractions.wouldBreakRemoveOwnSupport(level, companion, pos.toBlockPos())) {
                TickOutcome stepOff = maybeStepOffSupportBlock(level, companion, pos);
                if (stepOff != null) return stepOff;
            } else {
                this.supportRelocateTicks = 0;
            }
            int remainingBudget = exec.remainingBreakBudgetSupplier.getAsInt();
            WorldInteractions.PrecheckResult pre = WorldInteractions.checkBreakPreconditions(
                level, companion, exec.accessPolicy, pos, remainingBudget
            );
            if (!pre.allowed()) {
                return exec.finishStep(companion, new TickOutcome(ActionExecutor.mapWorldStatus(pre.status()), pre.detail()));
            }
            companion.releaseAutonomousMovement();
            if (exec.shouldDeferWorldWrite(currentTick)) {
                Direction preferredFace = exec.activeDirectHintPreferredFace(pos, face, InteractionHand.MAIN_HAND);
                TargetReachPolicy.HitCandidate cand = TargetReachPolicy.resolveLiveWithPreferredFace(
                    level, companion, TargetReachPolicy.ActionKind.BREAK, pos, null, face, preferredFace,
                    WorldInteractions.MAX_INTERACT_REACH, ClipContext.Fluid.NONE, exec.tickBudget(currentTick), null, BlockAim.of(step)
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
        goal = checkGoal(level, companion, step);
        if (goal != null) return goal;
        WorldInteractions.BreakTickResult res = exec.tickActiveBreak(level, companion, pos, face, remainingBudget, null, null, BlockAim.of(step));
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
            return new TickOutcome(StepExecutionStatus.IN_PROGRESS, res.detail(), null,
                WorldInteractions.classifyActionEffect(res).outcome());
        }
        aimWaitTicks = 0;
        return settleBreakResult(exec, companion, res, currentTick);
    }

    private record Alignment(TargetReachPolicy.HitCandidate hit, boolean turning) {}

    private Alignment alignForClick(
        ServerLevel level, CompanionPlayer companion, PlanStepDto step, BlockPosDto pos,
        TargetReachPolicy.ActionKind kind, @Nullable BlockPosDto support, @Nullable Direction face,
        InteractionHand hand, ClipContext.Fluid fluid, @Nullable Predicate<BlockPosDto> filter, long tick
    ) {
        companion.releaseAutonomousMovement();
        BlockAim aim = BlockAim.of(step);
        var actual = TargetReachPolicy.resolveLookHitLive(level, companion, kind, pos, support, face,
            WorldInteractions.MAX_INTERACT_REACH, fluid, filter, aim);
        if (actual.reachable()) return new Alignment(actual, false);
        var candidate = TargetReachPolicy.resolveLiveWithPreferredFace(level, companion, kind, pos, support, face,
            exec.activeDirectHintPreferredFace(pos, face, hand), WorldInteractions.MAX_INTERACT_REACH,
            fluid, exec.tickBudget(tick), filter, aim);
        if (!candidate.reachable() || candidate.hitVec() == null) return new Alignment(candidate, false);
        companion.stepFacingToward(candidate.hitVec(), CompanionPlayer.FacingOwner.AIM);
        var hit = TargetReachPolicy.resolveLookHitLive(level, companion, kind, pos, support, face,
            WorldInteractions.MAX_INTERACT_REACH, fluid, filter, aim);
        return new Alignment(hit, !hit.reachable());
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
        TickOutcome goal = checkGoal(level, companion, step);
        if (goal != null) return goal;
        BlockPosDto explicitSupport = face != null
            ? BlockPosDto.from(pos.toBlockPos().relative(face.getOpposite()))
            : null;
        int remainingBudget = exec.remainingPlaceBudgetSupplier.getAsInt();
        boolean requireSpace = Boolean.TRUE.equals(step.rawExtras().get("require_space"));
        WorldInteractions.PrecheckResult denial = WorldInteractions.placementDenial(level, exec.accessPolicy, pos, remainingBudget);
        if (denial == null && requireSpace) denial = WorldInteractions.spaceDenial(level, exec.accessPolicy, companion, pos);
        if (denial == null && explicitSupport != null && !requireSpace) {
            var support = explicitSupport.toBlockPos();
            boolean loaded = level.hasChunkAt(support);
            denial = WorldInteractions.checkPlaceProtection(exec.accessPolicy, AccessPolicy.dimensionIdOf(level),
                pos, true, AccessPolicy.ContainerAccess.ALLOWED, explicitSupport, loaded,
                loaded ? exec.accessPolicy.checkContainerAccess(level, explicitSupport) : AccessPolicy.ContainerAccess.UNLOADED);
        }
        if (denial != null) {
            return exec.finishStep(companion, new TickOutcome(ActionExecutor.mapWorldStatus(denial.status()), denial.detail(),
                null, WorldInteractions.EffectOutcome.NOT_ISSUED, denial.beforeBlockId()));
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
        denial = WorldInteractions.placementHandDenial(companion.getItemInHand(hand), hand, step.itemId());
        if (denial != null) {
            return exec.finishStep(companion, new TickOutcome(ActionExecutor.mapWorldStatus(denial.status()), denial.detail()));
        }
        // A fixed face cannot use a different neighbor. Check its outline with the selected hand
        // before approaching or leaning. An ordinary support need not be a walkable floor.
        if (explicitSupport != null && TargetReachPolicy.livePort(level, companion, ClipContext.Fluid.NONE)
            .getOutlineBoxes(explicitSupport.toBlockPos()).isEmpty()) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                "No support block for the requested face", null, WorldInteractions.EffectOutcome.NOT_ISSUED, null));
        }
        if (ActionExecutor.shouldAutoApproach(step)) {
            TickOutcome approach = exec.maybeRunAtomicApproach(
                level, companion, step, pos, TargetReachPolicy.ActionKind.PLACE, explicitSupport, face, ClipContext.Fluid.NONE, currentTick
            );
            if (approach != null) return approach;
        }
        var alignment = alignForClick(level, companion, step, pos, TargetReachPolicy.ActionKind.PLACE,
            explicitSupport, face, hand, ClipContext.Fluid.NONE, exec.buildPlaceSupportFilter(level, pos), currentTick);
        var liveLook = alignment.hit();
        if (!liveLook.reachable()) {
            if (ActionExecutor.isReachBudgetExhausted(liveLook.failureReason())) {
                return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Waiting for reach budget on " + pos.key());
            }
            if (alignment.turning() && ++aimWaitTicks <= MAX_AIM_WAIT_TICKS) {
                return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Aiming at " + pos.key());
            }
            if (!alignment.turning() && ActionExecutor.shouldAutoApproach(step)) {
                TickOutcome lean = maybeLeanOutForPlace(level, companion, pos, face);
                if (lean != null) return lean;
            }
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, liveLook.failureReason()));
        }
        this.placeLeanTicks = 0;
        if (exec.shouldDeferWorldWrite(currentTick)) {
            return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Aligned for place_block at " + pos.key());
        }
        aimWaitTicks = 0;
        goal = checkGoal(level, companion, step);
        if (goal != null) return goal;
        exec.stepState.actionIssued = true;
        WorldInteractions.ActionResult res = WorldInteractions.placeBlockWithHit(
            level, companion, exec.accessPolicy, pos, face, hand, remainingBudget, step.itemId(), liveLook,
            BlockAim.expected(step), step.rawExtras().get("sneak") == null, requireSpace
        );
        return settlePlaceResult(exec, companion, res, currentTick);
    }

    TickOutcome executeBlockClick(
        ServerLevel level,
        CompanionPlayer companion,
        PlanStepDto step,
        long currentTick
    ) {
        BlockPosDto pos = step.targetPos();
        if (pos == null) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, step.type() + " requires pos"));
        }
        Direction face = null;
        if (step.face() != null && !step.face().isBlank()) {
            face = ActionExecutor.parseStrictFace(step.face());
            if (face == null) {
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Invalid " + step.type() + " face: " + step.face()));
            }
        }
        InteractionHand hand = ActionExecutor.parseHand(step.hand());
        if (hand == null) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Invalid " + step.type() + " hand: " + step.hand()));
        }
        if (exec.isStoppedSupplier.getAsBoolean()) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Stopped before " + step.type()));
        }
        if (repeat != null && currentTick < repeat.nextTick()) {
            return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Holding right click");
        }
        if (!level.hasChunkAt(pos.toBlockPos())) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Target block chunk is unloaded"));
        }
        boolean left = "left_click_block".equals(step.type());
        boolean emptyHand = ActionRegistry.requiresEmptyHand(step);
        if (repeat != null && !repeat.matchesTarget(level, pos)) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                "Held click target changed"));
        }
        if (heldClick != null) return advanceHeldClick(level, companion, step, hand, face, currentTick, heldClick);
        boolean autoTool = Boolean.TRUE.equals(step.autoEquip());
        if (companion.isUsingItem() || ((left || repeat != null || emptyHand || autoTool) && (companion.containerMenu != companion.inventoryMenu
            || !companion.inventoryMenu.getCarried().isEmpty()))) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                step.type() + " interrupted by active item use, open menu or occupied cursor"));
        }
        AccessPolicy.ContainerAccess access = exec.accessPolicy.checkContainerAccess(level, pos);
        if (access != AccessPolicy.ContainerAccess.ALLOWED) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.PROTECTION_DENIED,
                "Block at " + pos.key() + " denied by protection (" + access.wire() + ")"));
        }
        if (left) {
            if (exec.accessPolicy.isBlockProtectedForModify(level, pos)) {
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.PROTECTION_DENIED,
                    "Left click at " + pos.key() + " is protected"));
            }
            if (toolPress == null) toolPress = ToolPress.capture(level, pos.toBlockPos(), companion, face, ToolStage.READY);
            if (!toolPress.matches(level, pos.toBlockPos(), companion)) {
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                    "Hand or target changed before left click"));
            }
        }
        if (autoTool) {
            if (exec.accessPolicy.isBlockProtectedForModify(level, pos)) {
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.PROTECTION_DENIED,
                    "Tool use at " + pos.key() + " is protected"));
            }
            if (toolPress != null && !toolPress.matches(level, pos.toBlockPos(), companion)) {
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                    "Tool or target changed; inspect inventory and target before continuing"));
            }
            if (toolPress == null || toolPress.stage() == ToolStage.REJECTED) {
                TickOutcome preparing = prepareTool(level, companion, step, currentTick);
                if (preparing != null) return preparing;
            }
            face = toolPress.face() == null ? face : toolPress.face();
        }
        var held = PacketEvidenceBus.captureItemStack(-1, companion.getItemInHand(hand));
        var handAction = BlockRepeat.checkHand(repeat, held, emptyHand, step.itemId());
        int slot = BlockRepeat.handSlot(companion, hand);
        if (handAction == BlockRepeat.HandAction.STOP || (emptyHand && hand != InteractionHand.MAIN_HAND)
            || (repeat != null && !emptyHand && repeat.slot() != slot)) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                step.type() + " hand mismatch: holding " + held.itemId()));
        }
        var kind = left ? TargetReachPolicy.ActionKind.BREAK : TargetReachPolicy.ActionKind.USE_BLOCK;
        ClipContext.Fluid fluidMode = emptyHand || left ? ClipContext.Fluid.NONE : TargetReachPolicy.fluidModeForHeldItem(
            companion.getItemInHand(hand), kind
        );
        if (ActionExecutor.shouldAutoApproach(step) && (toolPress == null || toolPress.stage() != ToolStage.SPARE)) {
            exec.stepState.useNeedsPlacement = !left && !emptyHand
                && WorldInteractions.mayPlaceOrModifyAdjacent(companion.getItemInHand(hand));
            TickOutcome approach = exec.maybeRunAtomicApproach(
                level, companion, step, pos, kind, null, face, fluidMode, currentTick
            );
            if (approach != null) return approach;
        }
        int remainingPlaceBudget = exec.remainingPlaceBudgetSupplier.getAsInt();
        var alignment = alignForClick(level, companion, step, pos, kind,
            null, face, hand, fluidMode, null, currentTick);
        var liveLook = alignment.hit();
        if (!liveLook.reachable()) {
            if (ActionExecutor.isReachBudgetExhausted(liveLook.failureReason())) {
                return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Waiting for reach budget on " + pos.key());
            }
            if (alignment.turning() && ++aimWaitTicks <= MAX_AIM_WAIT_TICKS) {
                return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Aiming at " + pos.key());
            }
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, liveLook.failureReason()));
        }
        if (exec.shouldDeferWorldWrite(currentTick)) {
            return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Aligned for " + step.type() + " at " + pos.key());
        }
        if (handAction == BlockRepeat.HandAction.CLEAR_MAIN_HAND) {
            TickOutcome prepared = prepareEmptyHand(level, companion, step, currentTick);
            if (left && prepared.status() == StepExecutionStatus.IN_PROGRESS) {
                toolPress = ToolPress.capture(level, pos.toBlockPos(), companion, face, ToolStage.READY);
            }
            return prepared;
        }
        aimWaitTicks = 0;
        exec.stepState.actionIssued = true;
        var previousMenu = companion.containerMenu;
        var beforeBlock = level.getBlockState(pos.toBlockPos()).getBlock();
        ItemStack beforeStack = companion.getItemInHand(hand);
        String choice = held.itemId() + " slot=" + slot + " damage=" + held.damage()
            + (beforeStack.hasTag() ? " nbt_hash=" + Integer.toHexString(beforeStack.getTag().hashCode()) : "");
        WorldInteractions.ActionResult res = left
            ? WorldInteractions.leftClickBlock(level, companion, exec.accessPolicy, pos, liveLook.face(), BlockAim.of(step),
                exec.remainingBreakBudgetSupplier.getAsInt(), () -> !exec.isStoppedSupplier.getAsBoolean() && toolPress.matches(level, pos.toBlockPos(), companion))
            : WorldInteractions.useBlockWithHit(level, companion, exec.accessPolicy, pos, face, hand, remainingPlaceBudget,
                liveLook, held);
        res = res.withDetail(res.detail() + " [" + choice + "]");
        if (res.rejectedUnchanged() && toolPress != null && toolPress.stage() == ToolStage.READY
            && toolPress.matches(level, pos.toBlockPos(), companion)) {
            toolPress = ToolPress.capture(level, pos.toBlockPos(), companion, liveLook.face(), ToolStage.REJECTED);
            exec.markWorldWrite(currentTick);
            String op = exec.recordOp("use_block", EffectsState.NONE, 1, 0, res.detail(), currentTick);
            exec.stepState.actionIssued = false;
            return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Checking for a distinct spare", op);
        }
        if (companion.containerMenu != previousMenu && companion.containerMenu != companion.inventoryMenu) {
            res = res.withDetail(res.detail() + " Observe menu before clicking slots");
        } else if (!res.ok()) {
            res = res.withDetail(res.detail() + " Inspect target and inventory before another attempt");
        }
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
        if (left) {
            var effect = WorldInteractions.classifyActionEffect(res);
            if (effect.outcome() == WorldInteractions.EffectOutcome.NOT_ISSUED) {
                return exec.finishStep(companion, new TickOutcome(ActionExecutor.mapWorldStatus(res.status()),
                    res.detail(), null, effect.outcome(), res.beforeBlockId()));
            }
            if (res.change() != null && !res.change().before().blockId().equals(res.change().after().blockId())
                || res.status() == WorldInteractions.Status.UNKNOWN_EFFECT) {
                exec.recordBreakUsed(1);
            }
            exec.markWorldWrite(currentTick);
            companion.lockFacingForTick(CompanionPlayer.FacingOwner.AIM);
            String op = exec.recordBlockOp(step.type(), "target", effect, res.detail(), currentTick, res.change());
            return exec.finishStep(companion, new TickOutcome(ActionExecutor.mapWorldStatus(res.status()),
                res.detail(), op, effect.outcome()));
        }
        if (res.placedSideEffect()) {
            exec.recordPlaceUsed(1);
        }
        int remaining = repeat == null ? (step.useTicks() == null ? 0 : step.useTicks()) : repeat.remainingTicks();
        if (companion.isUsingItem() && companion.getUsedItemHand() == hand) {
            companion.startSustainedItemUse(hand, 0, false);
            exec.stepState.activeSustainedUse = true;
            if (res.ok()) {
                companion.lockFacingForTick(CompanionPlayer.FacingOwner.AIM);
                exec.markWorldWrite(currentTick);
                var effect = WorldInteractions.classifyActionEffect(res);
                String op = exec.recordBlockOp("use_block", "target", effect, res.detail(), currentTick, res.change());
                heldClick = new HeldClick(currentTick + Math.max(1, remaining), beforeBlock,
                    PacketEvidenceBus.captureItemStack(-1, companion.getUseItem()), op, effect.outcome());
                repeat = null;
                return new TickOutcome(StepExecutionStatus.IN_PROGRESS, res.detail(), op, effect.outcome());
            }
        }
        if (remaining > BlockRepeat.INTERVAL && res.status() == WorldInteractions.Status.COMPLETED_ACTION
            && !res.placedSideEffect() && previousMenu == companion.inventoryMenu && companion.containerMenu == previousMenu
            && !companion.isUsingItem() && (emptyHand || (beforeStack == companion.getItemInHand(hand)
                && slot == BlockRepeat.handSlot(companion, hand)
                && held.itemId().equals(PacketEvidenceBus.itemIdOf(beforeStack))))
            && level.getBlockState(pos.toBlockPos()).is(beforeBlock)) {
            repeat = BlockRepeat.afterClick(level, companion, hand, pos, currentTick, remaining);
            exec.markWorldWrite(currentTick);
            companion.lockFacingForTick(CompanionPlayer.FacingOwner.AIM);
            String op = exec.recordBlockOp("use_block", "target", WorldInteractions.classifyActionEffect(res),
                res.detail(), currentTick, res.change());
            exec.stepState.actionIssued = false;
            return new TickOutcome(StepExecutionStatus.IN_PROGRESS, res.detail(), op);
        }
        return settleUseBlockResult(exec, companion, res, currentTick);
    }

    @Nullable
    private TickOutcome prepareTool(ServerLevel level, CompanionPlayer player, PlanStepDto step, long tick) {
        boolean retry = toolPress != null;
        var inventory = player.getInventory();
        String itemId = PacketEvidenceBus.normalizeItemId(step.itemId());
        int slot = SurvivalActionHandler.findInventorySlotForItem(player, itemId, null,
            retry ? player.getMainHandItem() : null);
        if (slot < 0 || inventory.getItem(slot).getMaxDamage() <= 0) {
            return exec.finishStep(player, new TickOutcome(StepExecutionStatus.FAILED,
                (retry ? "Tool rejected unchanged; no distinct usable spare for " : "No usable tool for ")
                    + step.itemId() + ". Inspect inventory and supply a usable tool"));
        }
        ItemStack expected = inventory.getItem(slot).copy();
        int selected = inventory.selected;
        var before = ToolPress.capture(level, step.targetPos().toBlockPos(), player,
            retry ? toolPress.face() : null, retry ? ToolStage.SPARE : ToolStage.READY);
        var equipped = exec.survivalHandler.equipSlot(level, player, step.id(), itemId, null, slot, tick);
        if (!equipped.ok()) return exec.finishStep(player, equipped.outcome());
        int target = equipped.targetHotbar();
        toolPress = new ToolPress(before.dimension(), before.target(), before.blockData(), before.face(),
            PacketEvidenceBus.captureItemStack(target, expected), before.stage());
        if (!ItemStack.matches(expected, player.getMainHandItem()) || inventory.selected != target) {
            return exec.finishStep(player, new TickOutcome(StepExecutionStatus.FAILED,
                "Equipped tool mismatch; inspect inventory", equipped.opId()));
        }
        if (slot == selected) return null;
        exec.invalidateBorrowedScaffoldForHotbarSelection(target);
        exec.invalidateBorrowedScaffoldForSlot(slot);
        return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Rechecking selected tool and aim", equipped.opId());
    }

    private TickOutcome advanceHeldClick(ServerLevel level, CompanionPlayer player, PlanStepDto step, InteractionHand hand,
                                         @Nullable Direction face, long tick, HeldClick press) {
        var pos = step.targetPos();
        var kind = TargetReachPolicy.ActionKind.USE_BLOCK;
        boolean active = player.isUsingItem();
        if (active && (!level.getBlockState(pos.toBlockPos()).is(press.target())
            || player.getUsedItemHand() != hand || player.containerMenu != player.inventoryMenu
            || !player.inventoryMenu.getCarried().isEmpty()
            || exec.accessPolicy.checkContainerAccess(level, pos) != AccessPolicy.ContainerAccess.ALLOWED
            || !TargetReachPolicy.resolveLookHitLive(level, player, kind, pos, null, face, null,
                TargetReachPolicy.fluidModeForHeldItem(player.getUseItem(), kind), null, BlockAim.of(step)).reachable())) {
            return exec.finishStep(player, new TickOutcome(StepExecutionStatus.FAILED,
                "Held click hand or target changed", press.op(), press.effect()));
        }
        if (active && tick < press.until()) {
            player.lockFacingForTick(CompanionPlayer.FacingOwner.AIM);
            return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Holding right click", press.op(), press.effect());
        }
        boolean launched = false;
        boolean cancel = active && "cancel".equals(step.rawExtras().get("end_mode"));
        if (cancel) {
            player.clearSustainedItemUse();
            player.inventoryMenu.broadcastChanges();
        } else if (active) {
            var before = SurvivalActionHandler.collectNearbyOwnedProjectiles(level, player);
            player.releaseUsingItem();
            player.inventoryMenu.broadcastChanges();
            exec.markWorldWrite(tick);
            launched = !before.containsAll(SurvivalActionHandler.collectNearbyOwnedProjectiles(level, player));
        } else if (player.getLastItemUseOutcome() != CompanionPlayer.ItemUseOutcome.COMPLETED) {
            return exec.finishStep(player, new TickOutcome(StepExecutionStatus.FAILED,
                "Held click interrupted", press.op(), press.effect()));
        }

        String detail = cancel ? "Held click cancelled" : active ? "Held click released" : "Held click completed naturally";
        var effect = press.effect();
        boolean changed = !press.handAfterPress().equals(PacketEvidenceBus.captureItemStack(-1, player.getItemInHand(hand)));
        if ((launched || changed) && effect == WorldInteractions.EffectOutcome.ACCEPTED_ONLY) {
            effect = WorldInteractions.EffectOutcome.CONFIRMED_CHANGE;
            detail += launched ? " (projectile_launched)" : " (hand_changed)";
            if (exec.journal != null) exec.journal.confirmHeldClick(exec.stepState.activeJobId, press.op(), tick, detail);
        }
        return exec.finishStep(player, new TickOutcome(StepExecutionStatus.SUCCEEDED, detail, press.op(), effect));
    }

    /** Prepare once, then recheck the target, permissions and actual hand before the next click. */
    private TickOutcome prepareEmptyHand(ServerLevel level, CompanionPlayer companion, PlanStepDto step, long tick) {
        var inventory = companion.getInventory();
        int free = inventory.getFreeSlot();
        if (free < 0 || free >= 36) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.INSUFFICIENT_STOCK,
                "empty_hand needs a free hotbar or main inventory slot"));
        }
        if (exec.isStoppedSupplier.getAsBoolean() || companion.containerMenu != companion.inventoryMenu
            || !companion.inventoryMenu.getCarried().isEmpty() || companion.isUsingItem()) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Cannot change hand now"));
        }
        int selected = inventory.selected;
        ItemStack before = companion.getMainHandItem().copy();
        String op;
        if (free < 9) {
            var selection = WorldInteractions.selectHotbar(companion, free);
            op = exec.recordOp("select_hotbar", selection.ok() ? EffectsState.CONFIRMED : EffectsState.NONE,
                1, selection.ok() ? 1 : 0, selection.detail(), tick);
            if (!selection.ok()) return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, selection.detail(), op));
        } else {
            var swap = exec.survivalHandler.performSelfSwapSync(level, companion, step.id(), free, selected, tick);
            if (!swap.ok()) return exec.finishStep(companion, swap.outcome());
            op = swap.opId();
            exec.invalidateBorrowedScaffoldForSlot(selected);
        }
        exec.markWorldWrite(tick);
        exec.invalidateBorrowedScaffoldForSlot(free);
        if (!companion.getMainHandItem().isEmpty() || !ItemStack.matches(before, inventory.getItem(free < 9 ? selected : free))
            || companion.containerMenu != companion.inventoryMenu || !companion.inventoryMenu.getCarried().isEmpty()) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                "Could not verify empty hand and preserved stack", op));
        }
        exec.recordExplicitToolSelection(companion, null, inventory.selected);
        return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Main hand ready for " + step.type(), op);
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

        if (this.harvestSession == null) {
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

        if (st.activeOpId != null && activeHarvestTarget != null) {
            // Even if losing sight cancels the native session, re-aim only at the frozen identity.
            BlockPosDto pos = activeHarvestTarget.pos();
            WorldInteractions.BreakTickResult res = exec.tickActiveBreak(
                level, companion, pos, null, exec.remainingBreakBudgetSupplier.getAsInt(), null, activeHarvestTarget.blockId()
            );
            return handleHarvestBreakResult(level, companion, res, st.activeOpId, pos, currentTick);
        }

        int remainingBreak = exec.remainingBreakBudgetSupplier.getAsInt();
        int cap = this.harvestSession.effectiveWriteCap(remainingBreak);
        HarvestLoopPlanner.HarvestSummary curSummary = this.harvestSession.summary();
        if (cap <= 0) {
            boolean sessionStopped = this.harvestSession.isStopped();
            int sessionMaxBlocks = this.harvestSession.maxBlocks();
            exec.lastHarvestSummary = curSummary;
            if (!sessionStopped && curSummary.unresolved() == 0
                && (curSummary.confirmed() >= sessionMaxBlocks || curSummary.remaining() == 0)) {
                TickOutcome sweep = maybeStartHarvestDropSweep(level, companion, origin, step.radius(), currentTick);
                if (sweep != null) return sweep;
            }
            String msg = ActionExecutor.formatHarvestSummary(curSummary);
            StepExecutionStatus status = (sessionStopped || curSummary.unresolved() > 0) ? StepExecutionStatus.FAILED
                : (curSummary.confirmed() >= sessionMaxBlocks || curSummary.remaining() == 0)
                    ? ((curSummary.confirmed() == 0 && curSummary.failed() > 0) ? StepExecutionStatus.FAILED : StepExecutionStatus.SUCCEEDED)
                    : (remainingBreak <= 0 ? StepExecutionStatus.BUDGET_EXHAUSTED : StepExecutionStatus.SUCCEEDED);
            return exec.finishStep(companion, new TickOutcome(status, msg));
        }

        Vec3 eyePos = companion.getEyePosition();
        TargetReachPolicy.TickBudget rayBudget = exec.tickBudget(currentTick);
        HarvestLoopPlanner.TargetSelection selection = harvestSession.selectNextTarget(pos -> {
            if (!level.hasChunkAt(pos.toBlockPos()) || eyePos.distanceToSqr(pos.x() + 0.5, pos.y() + 0.5, pos.z() + 0.5) > 36.0) {
                return TargetReachPolicy.HitCandidate.unreachable(pos, null, null, null, "outside_scan_range");
            }
            return TargetReachPolicy.resolveLive(level, companion, TargetReachPolicy.ActionKind.BREAK,
                pos, null, null, WorldInteractions.MAX_INTERACT_REACH, ClipContext.Fluid.NONE, rayBudget);
        });
        if (selection.kind() == HarvestLoopPlanner.SelectionKind.DEFERRED) {
            return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Continuing harvest scan on next tick");
        }

        if (selection.kind() == HarvestLoopPlanner.SelectionKind.DONE) {
            HarvestLoopPlanner.HarvestSummary doneSummary = this.harvestSession.summary();
            exec.lastHarvestSummary = doneSummary;
            if (doneSummary.unresolved() > 0 || (doneSummary.confirmed() == 0 && doneSummary.failed() > 0)) {
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                    ActionExecutor.formatHarvestSummary(doneSummary)));
            }
            TickOutcome sweep = maybeStartHarvestDropSweep(level, companion, origin, step.radius(), currentTick);
            if (sweep != null) return sweep;
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.SUCCEEDED,
                ActionExecutor.formatHarvestSummary(doneSummary)));
        }
        if (selection.kind() == HarvestLoopPlanner.SelectionKind.STOPPED) {
            exec.lastHarvestSummary = this.harvestSession.summary();
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                ActionExecutor.formatHarvestSummary(exec.lastHarvestSummary)));
        }

        HarvestLoopPlanner.ScannedTarget target = selection.target();
        BlockPosDto targetPos = target.pos();
        if (!target.equals(activeHarvestTarget)) {
            activeHarvestTarget = target;
            aimWaitTicks = 0;
            relocationBudgetWaits = 0;
        }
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
        if (liveDecision == HarvestLoopPlanner.LiveBlockDecision.SKIP_ALREADY_AIR
            || liveDecision == HarvestLoopPlanner.LiveBlockDecision.SKIP_REPLACED) {
            this.harvestSession.recordSkip(targetPos, liveDecision);
            exec.pathFollower.clearRouteForTransition(level, companion);
            companion.releaseAutonomousMovement();
            this.harvestPassMadeProgress = true;
            this.harvestPassVisited.clear();
            exec.lastHarvestSummary = this.harvestSession.summary();
            return new TickOutcome(StepExecutionStatus.IN_PROGRESS,
                liveDecision + " at " + targetPos.key() + " with 0 break budget");
        }
        if (liveDecision == HarvestLoopPlanner.LiveBlockDecision.STOP_BLOCK_DISAPPEARED) {
            return stopHarvest(companion, HarvestLoopPlanner.STOP_BLOCK_DISAPPEARED, StepExecutionStatus.FAILED, null);
        }

        if (selection.kind() == HarvestLoopPlanner.SelectionKind.RELOCATE_REQUIRED) {
            if (!autoApproach) {
                this.harvestSession.recordTargetFailed(targetPos, "unreachable_auto_approach_false");
                recordHarvestPassAttempt(targetPos);
                exec.lastHarvestSummary = this.harvestSession.summary();
                if (this.harvestSession.isStopped()) {
                    var summary = exec.lastHarvestSummary;
                    boolean zeroWriteMiss = canEmitCleanSkippableMiss(
                            summary.attempted() > 0,
                            st.traversalMutatedThisStep,
                            exec.isStoppedSupplier.getAsBoolean(),
                            exec.remainingBreakBudgetSupplier.getAsInt())
                        && summary.unresolved() == 0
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
            exec.wirePathFollower(level, step);
            PathFollower.FollowStatus fs = exec.pathFollower.startOrContinueInteraction(
                level, companion, targetPos, TargetReachPolicy.ActionKind.BREAK, null, null,
                false, exec.accessPolicy, exec.pathFollower.isAllowClear(), exec.clearingBudget(step), bonusTargets
            );
            exec.drainPathFollowerCounters();
            if (fs == PathFollower.FollowStatus.MOVING && !ActionExecutor.isReachBudgetExhausted(exec.pathFollower.getLastReason())) {
                relocationBudgetWaits = 0;
                return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Approaching harvest target " + targetPos.key());
            }
            if (fs == PathFollower.FollowStatus.ARRIVED) {
                this.harvestSession.recordRelocationAttempt(targetPos);
                return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Arrived in reach of " + targetPos.key());
            }
            String reason = exec.pathFollower.getLastReason();
            if (exec.pathFollower.hasUnconfirmedTraversal()) {
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, reason));
            }
            if (ActionExecutor.isReachBudgetExhausted(reason) && relocationBudgetWaits++ == 0) {
                return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Waiting for reach budget on " + targetPos.key());
            }
            exec.pathFollower.resetWithAbort(level, companion);
            relocationBudgetWaits = 0;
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

        companion.releaseAutonomousMovement();
        if (exec.shouldDeferWorldWrite(currentTick)) {
            companion.stepFacingToward(selection.hit().hitVec(), CompanionPlayer.FacingOwner.AIM);
            return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Preparing harvest at " + targetPos.key());
        }

        String opId = "hv-" + currentTick + "-" + targetPos.key();
        if (!this.harvestSession.beginBreakAttempt(targetPos, opId, remainingBreak)) {
            exec.lastHarvestSummary = this.harvestSession.summary();
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                ActionExecutor.formatHarvestSummary(exec.lastHarvestSummary)));
        }
        WorldInteractions.BreakTickResult res = exec.tickActiveBreak(
            level, companion, targetPos, null, remainingBreak, selection.hit(), target.blockId()
        );
        if (res.status() == WorldInteractions.Status.IN_PROGRESS && res.session() == null) {
            harvestSession.abortUnissuedOp(opId);
            if (++aimWaitTicks > MAX_AIM_WAIT_TICKS) {
                harvestSession.recordTargetFailed(targetPos, "aim_timeout");
                recordHarvestPassAttempt(targetPos);
                exec.lastHarvestSummary = harvestSession.summary();
            }
            return new TickOutcome(StepExecutionStatus.IN_PROGRESS, res.detail());
        }
        st.activeOpId = opId;
        st.actionIssued = true;
        st.stepDispatchedTick = currentTick;
        return handleHarvestBreakResult(level, companion, res, opId, targetPos, currentTick);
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
    private TickOutcome maybeStepOffSupportBlock(
        ServerLevel level,
        CompanionPlayer companion,
        BlockPosDto targetPos
    ) {
        if (this.supportRelocateTicks >= 20) {
            return null;
        }
        BlockPos base = companion.blockPosition();
        BlockPos targetMc = targetPos.toBlockPos();
        int[][] offsets = {{1, 0}, {-1, 0}, {0, 1}, {0, -1}, {1, 1}, {-1, 1}, {1, -1}, {-1, -1}};
        BlockPos best = null;
        double bestDistSq = -1.0;
        double maxReachSq = WorldInteractions.MAX_INTERACT_REACH * WorldInteractions.MAX_INTERACT_REACH;
        for (int[] off : offsets) {
            BlockPos cand = base.offset(off[0], 0, off[1]);
            BlockPos below = cand.below();
            BlockPos head = cand.above();
            if (below.equals(targetMc)) continue;
            if (!level.hasChunkAt(cand) || !level.hasChunkAt(below) || !level.hasChunkAt(head)) continue;
            BlockState belowSt = level.getBlockState(below);
            BlockState feetSt = level.getBlockState(cand);
            BlockState headSt = level.getBlockState(head);
            if (belowSt.getCollisionShape(level, below).isEmpty()) continue;
            if (!feetSt.getCollisionShape(level, cand).isEmpty() || !headSt.getCollisionShape(level, head).isEmpty()) continue;
            if (io.github.zhangshaozaici.geminiovo.navigation.TerrainSnapshot.isHazardBlock(belowSt)
                || io.github.zhangshaozaici.geminiovo.navigation.TerrainSnapshot.isHazardBlock(feetSt)
                || io.github.zhangshaozaici.geminiovo.navigation.TerrainSnapshot.isHazardBlock(headSt)) {
                continue;
            }
            double targetDistSq = cand.distToCenterSqr(targetMc.getX() + 0.5, targetMc.getY() + 0.5, targetMc.getZ() + 0.5);
            if (targetDistSq > maxReachSq) continue;
            if (targetDistSq > bestDistSq) {
                bestDistSq = targetDistSq;
                best = cand;
            }
        }
        if (best == null) {
            return null;
        }
        this.supportRelocateTicks++;
        double dx = (best.getX() + 0.5) - companion.getX();
        double dz = (best.getZ() + 0.5) - companion.getZ();
        double dist = Math.max(0.05, Math.hypot(dx, dz));
        double speed = Math.min(0.14, dist);
        companion.setHeldSneak(true);
        companion.setMovementMotion((dx / dist) * speed, (dz / dist) * speed, false, false, true, false, false, false);
        companion.stepFacingToward(Vec3.atCenterOf(targetMc), CompanionPlayer.FacingOwner.AIM);
        return new TickOutcome(StepExecutionStatus.IN_PROGRESS,
            "Stepping off support block " + targetPos.key() + " before breaking");
    }

    @Nullable
    TickOutcome maybeLeanOutForPlace(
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
        if (dist <= 0.055 || this.placeLeanTicks >= MAX_AIM_WAIT_TICKS || !companion.isGrounded()) {
            return null;
        }
        this.placeLeanTicks++;
        double speed = Math.min(0.10, dist);
        companion.setHeldSneak(true);
        companion.setMovementMotion((dx / dist) * speed, (dz / dist) * speed, false, false, true, false, false, false);
        Vec3 center = Vec3.atCenterOf(pos.toBlockPos());
        companion.stepFacingToward(new Vec3(2 * lean.x - center.x, center.y, 2 * lean.z - center.z),
            CompanionPlayer.FacingOwner.AIM);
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
        if (choice.candidate() == null && (requiresCorrect || !ActionExecutor.isStackUsable(companion.getMainHandItem()))) {
            return stopHarvest(companion, "no_usable_tool_check_inventory", StepExecutionStatus.FAILED, null);
        }
        if (choice.action() != HarvestLoopPlanner.ToolAction.NONE && choice.candidate() != null) {
            HarvestLoopPlanner.ToolCandidate best = choice.candidate();
            if (requiresCorrect || best.destroySpeed() > 1.0 || !ActionExecutor.isStackUsable(companion.getMainHandItem())) {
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

    private int matchingStock(CompanionPlayer companion, PlanStepDto step) {
        int count = 0;
        for (var stack : companion.getInventory().items) {
            if (ActionExecutor.matchesDropFilter(stack, step.itemId(), step.itemTag())) count += stack.getCount();
        }
        return count;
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
        if (step.count() != null) {
            int stock = matchingStock(companion, step);
            boolean expired = currentTick - exec.stepState.stepDispatchedTick >= this.dropSweepMaxTicks;
            if (stock < step.count() && !expired) {
                tickDropSweep(level, companion, step.itemId(), step.itemTag(), currentTick);
                stock = matchingStock(companion, step);
            }
            boolean enough = stock >= step.count();
            exec.journal.recordSupply(exec.stepState.activeJobId, new SupplyProgress(step.id(), "inventory",
                ActionExecutor.supplyItem(step), step.count(), stock, enough ? "satisfied" : expired ? "source_short" : "waiting"));
            String detail = "Main inventory " + stock + "/" + step.count() + " " + ActionExecutor.itemLabel(step);
            if (!expired && !enough) return new TickOutcome(StepExecutionStatus.IN_PROGRESS, detail);
            return exec.finishStep(companion, new TickOutcome(enough ? StepExecutionStatus.SUCCEEDED
                : StepExecutionStatus.INSUFFICIENT_STOCK, detail));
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
        WorldInteractions.EffectClassification eff = WorldInteractions.classifyActionEffect(res);
        TickOutcome settled = settleHarvestBreakResult(exec, companion, this.harvestSession, res, trackingOpId, currentTick);
        clearHarvestInFlightBreakState();
        if (eff.outcome() == WorldInteractions.EffectOutcome.CONFIRMED_CHANGE) {
            this.harvestPassMadeProgress = true;
            this.harvestPassVisited.clear();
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
            return new TickOutcome(StepExecutionStatus.IN_PROGRESS,
                "Broke " + targetPos.key() + "; " + settled.detail(), settled.opId());
        }
        return settled;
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
        this.activeHarvestTarget = null;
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
            if (requiresCorrect || !ActionExecutor.isStackUsable(companion.getMainHandItem())) {
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                    "No usable harvesting tool; inspect inventory and equip a suitable tool before breaking"));
            }
            return null;
        }
        HarvestLoopPlanner.ToolCandidate best = choice.candidate();
        if (requestedItem == null && !requiresCorrect && best.destroySpeed() <= 1.0
            && ActionExecutor.isStackUsable(companion.getMainHandItem())) return null;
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
