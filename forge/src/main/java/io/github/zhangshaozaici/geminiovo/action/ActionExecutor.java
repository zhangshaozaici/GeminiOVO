package io.github.zhangshaozaici.geminiovo.action;

import io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer;
import io.github.zhangshaozaici.geminiovo.evidence.OperationJournal;
import io.github.zhangshaozaici.geminiovo.evidence.PacketEvidenceBus;
import io.github.zhangshaozaici.geminiovo.interaction.CraftingAndSmelting;
import io.github.zhangshaozaici.geminiovo.interaction.EntityAndSurvivalInteractions;
import io.github.zhangshaozaici.geminiovo.interaction.HarvestLoopPlanner;
import io.github.zhangshaozaici.geminiovo.interaction.MenuSession;
import io.github.zhangshaozaici.geminiovo.interaction.TargetReachPolicy;
import io.github.zhangshaozaici.geminiovo.interaction.WorldInteractions;
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto;
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.EffectsState;
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanStepDto;
import io.github.zhangshaozaici.geminiovo.navigation.PathFollower;
import io.github.zhangshaozaici.geminiovo.navigation.TerrainSnapshot;
import io.github.zhangshaozaici.geminiovo.planning.ItemMatcher;
import io.github.zhangshaozaici.geminiovo.planning.StepExecutionStatus;
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy;
import net.minecraft.core.BlockPos;
import net.minecraft.core.Direction;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.InteractionHand;
import net.minecraft.world.entity.Entity;
import net.minecraft.world.entity.item.ItemEntity;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.level.block.state.BlockState;
import net.minecraft.world.phys.AABB;
import net.minecraft.world.phys.Vec3;

import javax.annotation.Nullable;
import java.util.ArrayList;
import java.util.Collection;
import java.util.Comparator;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;
import java.util.function.IntSupplier;

/**
 * Dispatcher and shared execution state/helpers for executing a single active PlanStepDto
 * synchronously on the Minecraft server thread.
 */
public final class ActionExecutor {

    public record SpeakEvent(String text, @Nullable String emotion, double intensity) {}

    public record TickOutcome(StepExecutionStatus status, String detail, @Nullable String opId) {
        public TickOutcome(StepExecutionStatus status, String detail) {
            this(status, detail, null);
        }
    }

    public record ConcreteAllocation(String itemId, int count) {}

    public enum DropStepKind {
        MOVING,
        WAITING_DELAY,
        COLLECTED,
        BLOCKED
    }

    static final class StepExecutionState {
        @Nullable String activeJobId = null;
        @Nullable PlanStepDto activeStep = null;
        @Nullable String activeOpId = null;
        @Nullable WorldInteractions.BreakSession activeBreakSession = null;
        long stepDispatchedTick = -1L;
        boolean actionIssued = false;
        boolean activeSustainedUse = false;
        long sustainedUseStartTick = -1L;
        int activeSustainedUseTargetTicks = 0;
        String smeltPhase = "load";
        @Nullable BlockPosDto activeSmeltPos = null;
        @Nullable String expectedSmeltOutputItemId = null;
        int activeSmeltRequestedCount = 0;
        long smeltWaitStartTick = -1L;
        long smeltMaxWaitTicks = 400L;
        int smeltFuelRefillAttempts = 0;
        boolean smeltNoFuelWarned = false;
        int smeltCollectedTotal = 0;
        List<ConcreteAllocation> pendingAllocations = List.of();
        int pendingAllocationIndex = 0;
        int allocationConfirmedTotal = 0;
        int allocationRequestedTotal = 0;
        boolean allocationsInitialized = false;
        @Nullable String activeResolvedItemId = null;
        int activeResolvedCount = 0;
        int deliveryBaselineDelivered = 0;
        long deliveryWaitStartTick = -1L;
        final List<UUID> deliveryEntityUuids = new ArrayList<>();
        int sleepMaxWaitTicks = 0;
        @Nullable HarvestLoopPlanner.HarvestSession harvestSession = null;
        @Nullable BlockPosDto activeHarvestTargetPos = null;
        boolean harvestScanDone = false;
        @Nullable String harvestDimId = null;
        int atomicRelocateAttempts = 0;
        boolean dropSweepPhase = false;
        @Nullable Vec3 dropSweepCenter = null;
        double dropSweepRadius = 4.0;
        long dropSweepStartTick = -1L;
        int dropSweepMaxTicks = 35;
        @Nullable String dropSweepOpId = null;
        @Nullable UUID dropSweepTargetUuid = null;
        int dropSweepLastInvCount = 0;
        int dropSweepCollectedCount = 0;
        final Set<UUID> dropSweepSkippedUuids = new HashSet<>();
        @Nullable UUID combatTargetUuid = null;
        int combatHitsIssued = 0;
        @Nullable CraftingAndSmelting.PendingCraftState pendingCraft = null;

        void reset() {
            this.activeJobId = null;
            this.activeStep = null;
            this.activeOpId = null;
            this.activeBreakSession = null;
            this.stepDispatchedTick = -1L;
            this.actionIssued = false;
            this.activeSustainedUse = false;
            this.sustainedUseStartTick = -1L;
            this.activeSustainedUseTargetTicks = 0;
            this.pendingCraft = null;
            this.smeltPhase = "load";
            this.activeSmeltPos = null;
            this.expectedSmeltOutputItemId = null;
            this.activeSmeltRequestedCount = 0;
            this.smeltWaitStartTick = -1L;
            this.smeltMaxWaitTicks = 400L;
            this.smeltFuelRefillAttempts = 0;
            this.smeltNoFuelWarned = false;
            this.smeltCollectedTotal = 0;
            resetAllocation();
            this.sleepMaxWaitTicks = 0;
            resetComposite();
        }

        void resetAllocation() {
            this.pendingAllocations = List.of();
            this.pendingAllocationIndex = 0;
            this.allocationConfirmedTotal = 0;
            this.allocationRequestedTotal = 0;
            this.allocationsInitialized = false;
            this.activeResolvedItemId = null;
            this.activeResolvedCount = 0;
            this.deliveryBaselineDelivered = 0;
            this.deliveryWaitStartTick = -1L;
            this.deliveryEntityUuids.clear();
        }

        void resetComposite() {
            this.harvestSession = null;
            this.activeHarvestTargetPos = null;
            this.harvestScanDone = false;
            this.harvestDimId = null;
            this.atomicRelocateAttempts = 0;
            resetDropSweep();
            this.combatTargetUuid = null;
            this.combatHitsIssued = 0;
        }

        void resetDropSweep() {
            this.dropSweepPhase = false;
            this.dropSweepCenter = null;
            this.dropSweepRadius = 4.0;
            this.dropSweepStartTick = -1L;
            this.dropSweepMaxTicks = 35;
            this.dropSweepOpId = null;
            this.dropSweepTargetUuid = null;
            this.dropSweepLastInvCount = 0;
            this.dropSweepCollectedCount = 0;
            this.dropSweepSkippedUuids.clear();
        }
    }

    final AccessPolicy accessPolicy;
    final OperationJournal journal;
    final PathFollower pathFollower = new PathFollower();
    final MenuSession menuSession = new MenuSession();
    final StepExecutionState stepState = new StepExecutionState();

    PacketEvidenceBus evidenceBus;
    BooleanSupplier isStoppedSupplier = () -> false;
    IntSupplier remainingBreakBudgetSupplier = () -> 0;
    IntSupplier remainingPlaceBudgetSupplier = () -> 0;
    @Nullable volatile Consumer<SpeakEvent> speakListener = null;

    @Nullable BlockPosDto openContainerPos = null;
    @Nullable String openContainerDimension = null;
    long openContainerMenuGen = 0L;
    int pathBlocksClearedDelta = 0;
    int pathBlocksPlacedDelta = 0;
    @Nullable HarvestLoopPlanner.HarvestSummary lastHarvestSummary = null;

    final WorldActionHandler worldHandler = new WorldActionHandler(this);
    final MenuActionHandler menuHandler = new MenuActionHandler(this);
    final SurvivalActionHandler survivalHandler = new SurvivalActionHandler(this);

    StepExecutionState getStepStateForTest() {
        return stepState;
    }

    public ActionExecutor(AccessPolicy accessPolicy, OperationJournal journal) {
        this.accessPolicy = accessPolicy;
        this.journal = journal;
        this.pathFollower.setAccessPolicy(accessPolicy);
    }

    public void setRuntimeContext(
        @Nullable PacketEvidenceBus evidenceBus,
        @Nullable BooleanSupplier isStoppedSupplier
    ) {
        this.evidenceBus = evidenceBus;
        this.isStoppedSupplier = isStoppedSupplier != null ? isStoppedSupplier : () -> false;
    }

    public void setBudgetSupplier(
        @Nullable IntSupplier remainingBreakBudget,
        @Nullable IntSupplier remainingPlaceBudget
    ) {
        this.remainingBreakBudgetSupplier = remainingBreakBudget != null ? remainingBreakBudget : () -> 0;
        this.remainingPlaceBudgetSupplier = remainingPlaceBudget != null ? remainingPlaceBudget : () -> 0;
    }

    public void setSpeakListener(@Nullable Consumer<SpeakEvent> listener) {
        this.speakListener = listener;
    }

    @Nullable
    public HarvestLoopPlanner.HarvestSummary getLastHarvestSummary() {
        return lastHarvestSummary;
    }

    @Nullable
    public BlockPosDto getOpenContainerPos() {
        return openContainerPos;
    }

    @Nullable
    public String getOpenContainerDimension() {
        return openContainerDimension;
    }

    public long getOpenContainerMenuGen() {
        return openContainerMenuGen;
    }

    public MenuSession getMenuSession() {
        return menuSession;
    }

    public boolean hasActiveStep() {
        return stepState.activeStep != null;
    }

    public boolean hasInFlightWriteStep() {
        if (stepState.activeStep == null || !stepState.actionIssued) return false;
        ActionRegistry.ActionSpec spec = ActionRegistry.get(stepState.activeStep.type());
        return spec != null && spec.unsafeToPreempt();
    }

    public int consumePathBlocksCleared() {
        int d = this.pathBlocksClearedDelta;
        this.pathBlocksClearedDelta = 0;
        return d;
    }

    public int consumePathBlocksPlaced() {
        int d = this.pathBlocksPlacedDelta;
        this.pathBlocksPlacedDelta = 0;
        return d;
    }

    public void startStep(String jobId, PlanStepDto step, long currentTick) {
        stepState.reset();
        stepState.activeJobId = jobId;
        stepState.activeStep = step;
        stepState.stepDispatchedTick = currentTick;
        if (step != null && "harvest_blocks".equals(step.type())) {
            this.lastHarvestSummary = null;
        }
        this.pathFollower.reset();
        wirePathFollower(step, false, false);
    }

    public void clearStep(@Nullable CompanionPlayer companion) {
        clearStep(companion, false);
    }

    public void clearStep(@Nullable CompanionPlayer companion, boolean releaseMovement) {
        if (stepState.harvestSession != null) {
            this.lastHarvestSummary = stepState.harvestSession.summary();
        }
        WorldInteractions.BreakSession breakToAbort = stepState.activeBreakSession;
        boolean stopUse = stepState.activeSustainedUse;
        drainPathFollowerCounters();
        stepState.reset();
        if (companion != null) {
            this.pathFollower.resetWithAbort(companion.serverLevel(), companion);
        } else {
            this.pathFollower.reset();
        }
        this.pathFollower.setWriteContext(null, false, null, null, false, null, null, null);
        if (companion != null) {
            if (stopUse && companion.isUsingItem()) {
                companion.stopUsingItem();
            }
            if (breakToAbort != null) {
                WorldInteractions.abortBlockBreak(companion, companion.serverLevel(), breakToAbort);
            }
            if (releaseMovement) {
                companion.clearMovementIntent();
            }
        }
    }

    public void closeOpenContainer(@Nullable CompanionPlayer companion) {
        if (companion != null && companion.containerMenu != companion.inventoryMenu) {
            companion.closeContainer();
        }
        if (evidenceBus != null) {
            evidenceBus.onMenuClosed();
        }
        clearOpenContainerTracking();
    }

    public TickOutcome tickActiveStep(
        MinecraftServer server,
        ServerLevel level,
        CompanionPlayer companion,
        @Nullable ServerPlayer boundOwner,
        long currentTick
    ) {
        PlanStepDto step = stepState.activeStep;
        if (step == null) {
            return new TickOutcome(StepExecutionStatus.IDLE, "");
        }
        return switch (step.type()) {
            case "look_at" -> survivalHandler.executeLookAt(companion, step);
            case "move_to" -> survivalHandler.executeMoveTo(level, companion, step);
            case "follow" -> survivalHandler.executeFollow(level, companion, boundOwner, step);
            case "open_container" -> menuHandler.executeOpenContainer(level, companion, step, currentTick);
            case "close_container" -> menuHandler.executeCloseContainer(companion);
            case "transfer_item" -> menuHandler.executeTransferItem(level, companion, step, currentTick);
            case "menu_click" -> menuHandler.executeMenuClick(level, companion, step, currentTick);
            case "break_block" -> worldHandler.executeBreakBlock(level, companion, step, currentTick);
            case "place_block" -> worldHandler.executePlaceBlock(level, companion, step, currentTick);
            case "use_block" -> worldHandler.executeUseBlock(level, companion, step, currentTick);
            case "select_hotbar" -> survivalHandler.executeSelectHotbar(companion, step, currentTick);
            case "equip_item" -> survivalHandler.executeEquipItem(level, companion, step, currentTick);
            case "harvest_blocks" -> worldHandler.executeHarvestBlocks(level, companion, step, currentTick);
            case "collect_drops" -> worldHandler.executeCollectDrops(level, companion, step, currentTick);
            case "use_item" -> survivalHandler.executeUseItem(level, companion, step, currentTick);
            case "craft" -> menuHandler.executeCraft(level, companion, step, currentTick);
            case "smelt" -> menuHandler.executeSmelt(level, companion, step, currentTick);
            case "eat" -> survivalHandler.executeEat(level, companion, step, currentTick);
            case "attack_entity" -> survivalHandler.executeAttackEntity(level, companion, boundOwner, step, currentTick);
            case "use_entity" -> survivalHandler.executeUseEntity(level, companion, step, currentTick);
            case "sleep" -> survivalHandler.executeSleep(level, companion, step, currentTick);
            case "mount_entity" -> survivalHandler.executeMountEntity(level, companion, step, currentTick);
            case "dismount" -> survivalHandler.executeDismount(level, companion, currentTick);
            case "drop_item" -> menuHandler.executeDropItem(level, companion, step, currentTick);
            case "deliver_to_owner" -> menuHandler.executeDeliverToOwner(level, companion, boundOwner, step, currentTick);
            case "say" -> survivalHandler.executeSay(server, companion, step);
            default -> new TickOutcome(StepExecutionStatus.FAILED, "Unknown action type: " + step.type());
        };
    }

    public MenuSession.Snapshot syncMenuSession(@Nullable CompanionPlayer companion, @Nullable ServerLevel level) {
        return menuSession.sync(
            companion, level, openContainerPos, openContainerDimension,
            resolveClusterIfLoaded(level, openContainerPos), openContainerMenuGen, evidenceBus
        );
    }

    // --- Shared package-private helpers for handlers ---

    TickOutcome finishStep(CompanionPlayer companion, TickOutcome outcome) {
        clearStep(companion);
        return outcome;
    }

    TickOutcome denyMenuAccess(CompanionPlayer companion, String detail) {
        if (openContainerPos != null) closeOpenContainer(companion);
        return finishStep(companion, new TickOutcome(StepExecutionStatus.PROTECTION_DENIED, detail));
    }

    String recordOp(String kind, EffectsState effects, int requested, int confirmed, String detail, long tick) {
        if (journal == null) return "";
        String stepId = stepState.activeStep != null ? stepState.activeStep.id() : "";
        return journal.recordCompletedOp(stepState.activeJobId, stepId, kind, effects, requested, confirmed, detail, tick);
    }

    void recordBreakUsed(int delta) {
        if (journal != null && stepState.activeJobId != null && delta > 0) {
            journal.recordBreakUsed(stepState.activeJobId, delta);
        }
    }

    void recordPlaceUsed(int delta) {
        if (journal != null && stepState.activeJobId != null && delta > 0) {
            journal.recordPlaceUsed(stepState.activeJobId, delta);
        }
    }

    boolean allowPlaceForStep(@Nullable PlanStepDto step) {
        return (step == null || !Boolean.FALSE.equals(step.allowPlace()))
            && remainingPlaceBudgetSupplier.getAsInt() > 0;
    }

    void wirePathFollower(@Nullable PlanStepDto step, boolean allowClear, boolean allowPlace) {
        boolean effClear = allowClear && remainingBreakBudgetSupplier.getAsInt() > 0;
        boolean effPlace = allowPlace && allowPlaceForStep(step);
        final String jobId = stepState.activeJobId;
        pathFollower.setWriteContext(
            accessPolicy,
            effClear,
            remainingBreakBudgetSupplier,
            () -> { if (journal != null && jobId != null) journal.recordBreakUsed(jobId, 1); },
            effPlace,
            remainingPlaceBudgetSupplier,
            () -> { if (journal != null && jobId != null) journal.recordPlaceUsed(jobId, 1); },
            isStoppedSupplier
        );
    }

    void drainPathFollowerCounters() {
        int cleared = pathFollower.consumePathBlocksCleared();
        int placed = pathFollower.consumePathBlocksPlaced();
        if (journal == null) {
            pathBlocksClearedDelta += cleared;
            pathBlocksPlacedDelta += placed;
        }
    }

    List<BlockPosDto> resolveClusterIfLoaded(@Nullable ServerLevel level, @Nullable BlockPosDto pos) {
        if (level == null || pos == null) return List.of();
        if (!level.getChunkSource().hasChunk(pos.x() >> 4, pos.z() >> 4)) return List.of(pos);
        return accessPolicy.resolveChestCluster(level, pos);
    }

    boolean recordOpenContainer(BlockPosDto pos, @Nullable ServerLevel level, CompanionPlayer companion) {
        this.openContainerPos = pos;
        this.openContainerDimension = level != null ? AccessPolicy.dimensionIdOf(level) : null;
        this.openContainerMenuGen = evidenceBus != null ? evidenceBus.getCurrentMenuGeneration() : 0L;
        if (evidenceBus == null || !evidenceBus.matchesOpenMenu(companion.containerMenu, companion.containerMenu.containerId, openContainerMenuGen)) {
            clearOpenContainerTracking();
            return false;
        }
        this.menuSession.onExternalMenuOpened(
            this.openContainerPos, this.openContainerDimension,
            resolveClusterIfLoaded(level, pos), this.openContainerMenuGen
        );
        return true;
    }

    void clearOpenContainerTracking() {
        this.openContainerPos = null;
        this.openContainerDimension = null;
        this.openContainerMenuGen = 0L;
        this.menuSession.onExternalMenuClosed();
    }

    boolean isOpenMenuAuthorizedForClick(
        @Nullable ServerLevel level, CompanionPlayer companion, @Nullable BlockPosDto pos, long expectedMenuGen
    ) {
        return pos != null && pos.equals(openContainerPos) && openContainerMenuGen > 0
            && MenuSession.isExternalAccessAuthorized(
                syncMenuSession(companion, level), accessPolicy, level, pos, expectedMenuGen, evidenceBus
            );
    }

    @Nullable
    TickOutcome maybeRunAtomicApproach(
        ServerLevel level,
        CompanionPlayer companion,
        PlanStepDto step,
        BlockPosDto targetPos,
        TargetReachPolicy.ActionKind kind,
        @Nullable BlockPosDto supportPos,
        @Nullable Direction face
    ) {
        if (TargetReachPolicy.resolveLive(level, companion, kind, targetPos, supportPos, face).reachable()) {
            stepState.atomicRelocateAttempts = 0;
            return null;
        }
        wirePathFollower(step, false, allowPlaceForStep(step));
        PathFollower.FollowStatus fs = pathFollower.startOrContinueInteraction(
            level, companion, targetPos, kind, face, null, true, accessPolicy, false, 0, null
        );
        drainPathFollowerCounters();
        if (fs == PathFollower.FollowStatus.ARRIVED) {
            stepState.atomicRelocateAttempts = 0;
            return null;
        }
        if (fs == PathFollower.FollowStatus.BLOCKED) {
            String reason = pathFollower.getLastReason();
            pathFollower.reset();
            stepState.atomicRelocateAttempts++;
            if (stepState.atomicRelocateAttempts >= HarvestLoopPlanner.MAX_RELOCATES_PER_TARGET) {
                return finishStep(companion, new TickOutcome(StepExecutionStatus.PATH_BLOCKED,
                    "Unable to approach " + targetPos.key() + " after "
                        + HarvestLoopPlanner.MAX_RELOCATES_PER_TARGET + " attempts: " + reason));
            }
            return new TickOutcome(StepExecutionStatus.IN_PROGRESS,
                "Retrying approach to " + targetPos.key() + " (" + stepState.atomicRelocateAttempts + "/"
                    + HarvestLoopPlanner.MAX_RELOCATES_PER_TARGET + "): " + reason);
        }
        return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Approaching " + targetPos.key());
    }

    @Nullable
    TickOutcome maybeApproachPos(
        ServerLevel level,
        CompanionPlayer companion,
        PlanStepDto step,
        BlockPosDto targetPos,
        double range,
        String label
    ) {
        wirePathFollower(step, false, allowPlaceForStep(step));
        PathFollower.FollowStatus fs = pathFollower.startOrContinue(
            level, companion, targetPos, range, true, accessPolicy
        );
        drainPathFollowerCounters();
        if (fs == PathFollower.FollowStatus.ARRIVED) {
            stepState.atomicRelocateAttempts = 0;
            return null;
        }
        if (fs == PathFollower.FollowStatus.BLOCKED) {
            String reason = pathFollower.getLastReason();
            pathFollower.reset();
            stepState.atomicRelocateAttempts++;
            if (stepState.atomicRelocateAttempts >= HarvestLoopPlanner.MAX_RELOCATES_PER_TARGET) {
                return finishStep(companion, new TickOutcome(StepExecutionStatus.PATH_BLOCKED,
                    "Unable to approach " + label + " target at " + targetPos.key() + ": " + reason));
            }
            return new TickOutcome(StepExecutionStatus.IN_PROGRESS,
                "Retrying approach for " + label + " (" + stepState.atomicRelocateAttempts + "/"
                    + HarvestLoopPlanner.MAX_RELOCATES_PER_TARGET + "): " + reason);
        }
        return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Approaching " + label + " target " + targetPos.key());
    }

    void startDropSweep(
        CompanionPlayer companion,
        Vec3 center,
        double radius,
        int maxTicks,
        long currentTick,
        @Nullable String preservedOpId
    ) {
        stepState.dropSweepPhase = true;
        stepState.dropSweepCenter = center;
        stepState.dropSweepRadius = radius;
        stepState.dropSweepStartTick = currentTick;
        stepState.dropSweepMaxTicks = Math.max(10, maxTicks);
        stepState.dropSweepOpId = preservedOpId;
        stepState.dropSweepTargetUuid = null;
        stepState.dropSweepLastInvCount = countInventoryItems(companion);
        stepState.dropSweepCollectedCount = 0;
        stepState.dropSweepSkippedUuids.clear();
        pathFollower.reset();
    }

    StepExecutionStatus tickDropSweep(
        ServerLevel level,
        CompanionPlayer companion,
        @Nullable String itemFilter,
        @Nullable String itemTagFilter,
        long currentTick
    ) {
        int curInv = countInventoryItems(companion);
        if (curInv > stepState.dropSweepLastInvCount) {
            stepState.dropSweepCollectedCount += (curInv - stepState.dropSweepLastInvCount);
        }
        stepState.dropSweepLastInvCount = curInv;
        if (isStoppedSupplier.getAsBoolean()
            || currentTick - stepState.dropSweepStartTick >= stepState.dropSweepMaxTicks
            || !hasFreeInventorySpace(companion, null)) {
            return StepExecutionStatus.SUCCEEDED;
        }
        Vec3 center = stepState.dropSweepCenter != null ? stepState.dropSweepCenter : companion.position();
        ItemEntity target = null;
        if (stepState.dropSweepTargetUuid != null) {
            Entity existing = level.getEntity(stepState.dropSweepTargetUuid);
            if (existing instanceof ItemEntity ie && !ie.isRemoved() && ie.isAlive() && !ie.getItem().isEmpty()
                && !companion.isIgnoringPickup(ie.getUUID())
                && isSafeDropPosition(level, ie.blockPosition())
                && hasFreeInventorySpace(companion, ie.getItem())) {
                target = ie;
            } else {
                stepState.dropSweepTargetUuid = null;
            }
        }
        if (target == null) {
            target = findNearestReachableDrop(
                level, companion, center, stepState.dropSweepRadius,
                itemFilter, itemTagFilter, stepState.dropSweepSkippedUuids
            );
            if (target == null) return StepExecutionStatus.SUCCEEDED;
            stepState.dropSweepTargetUuid = target.getUUID();
        }
        DropStepKind kind = stepTowardDrop(level, companion, target, pathFollower, accessPolicy);
        if (kind == DropStepKind.BLOCKED) {
            stepState.dropSweepSkippedUuids.add(target.getUUID());
            stepState.dropSweepTargetUuid = null;
            if (stepState.dropSweepSkippedUuids.size() >= 16) return StepExecutionStatus.SUCCEEDED;
        } else if (kind == DropStepKind.COLLECTED) {
            int afterInv = countInventoryItems(companion);
            if (afterInv > stepState.dropSweepLastInvCount) {
                stepState.dropSweepCollectedCount += (afterInv - stepState.dropSweepLastInvCount);
            }
            stepState.dropSweepLastInvCount = afterInv;
            stepState.dropSweepTargetUuid = null;
        }
        return StepExecutionStatus.IN_PROGRESS;
    }

    // --- Static pure helpers (public API preserved for ServerRuntime & tests) ---

    public static List<ConcreteAllocation> resolveConcreteAllocations(
        @Nullable String itemId,
        @Nullable String itemTag,
        @Nullable Map<String, Integer> availableCounts,
        @Nullable Map<String, Set<String>> itemTags,
        int requestedCount
    ) {
        if (requestedCount <= 0 || availableCounts == null || availableCounts.isEmpty()) return List.of();
        if (itemId != null && !itemId.isBlank()) {
            String exact = itemId.trim();
            int avail = Math.max(0, availableCounts.getOrDefault(exact, 0));
            return avail > 0 ? List.of(new ConcreteAllocation(exact, Math.min(requestedCount, avail))) : List.of();
        }
        if (itemTag == null || itemTag.isBlank()) return List.of();
        String normalizedTag = ItemMatcher.normalizeTag(itemTag);
        if (normalizedTag.isEmpty()) return List.of();
        String tagSpec = "#" + normalizedTag;
        Map<String, Set<String>> tags = itemTags == null ? Map.of() : itemTags;
        List<String> matchingIds = new ArrayList<>();
        for (Map.Entry<String, Integer> entry : availableCounts.entrySet()) {
            String cid = entry.getKey();
            int count = entry.getValue() == null ? 0 : entry.getValue();
            if (count > 0 && ItemMatcher.matches(tagSpec, cid, tags)) matchingIds.add(cid);
        }
        matchingIds.sort(Comparator.naturalOrder());
        List<ConcreteAllocation> out = new ArrayList<>();
        int remaining = requestedCount;
        for (String id : matchingIds) {
            if (remaining <= 0) break;
            int avail = Math.max(0, availableCounts.getOrDefault(id, 0));
            if (avail <= 0) continue;
            int take = Math.min(remaining, avail);
            out.add(new ConcreteAllocation(id, take));
            remaining -= take;
        }
        return out;
    }

    public static List<HarvestLoopPlanner.ToolCandidate> buildToolCandidates(
        CompanionPlayer companion,
        @Nullable BlockState targetState,
        @Nullable Map<String, Integer> unreservedCounts
    ) {
        return buildToolCandidates(companion, targetState, unreservedCounts, -1);
    }

    public static List<HarvestLoopPlanner.ToolCandidate> buildToolCandidates(
        CompanionPlayer companion,
        @Nullable BlockState targetState,
        @Nullable Map<String, Integer> unreservedCounts,
        int targetHotbarOverride
    ) {
        if (companion == null || companion.getInventory() == null) return List.of();
        var inv = companion.getInventory();
        int selected = inv.selected;
        List<HarvestLoopPlanner.ToolCandidate> candidates = new ArrayList<>();
        for (int slot = 0; slot < Math.min(36, inv.items.size()); slot++) {
            ItemStack stack = inv.items.get(slot);
            if (stack == null || stack.isEmpty()) continue;
            String id = PacketEvidenceBus.itemIdOf(stack);
            if ("minecraft:air".equals(id)) continue;
            HarvestLoopPlanner.SlotKind kind;
            int menuSlotIndex;
            int hotbarIndex;
            if (slot < 9) {
                kind = (slot == selected) ? HarvestLoopPlanner.SlotKind.MAIN_HAND : HarvestLoopPlanner.SlotKind.HOTBAR;
                menuSlotIndex = 36 + slot;
                hotbarIndex = slot;
            } else {
                kind = HarvestLoopPlanner.SlotKind.MAIN_INVENTORY;
                menuSlotIndex = slot;
                hotbarIndex = -1;
            }
            boolean damageable = stack.isDamageableItem();
            int maxDur = damageable ? stack.getMaxDamage() : 0;
            int remDur = damageable ? Math.max(0, maxDur - stack.getDamageValue()) : 0;
            boolean usable = !damageable || stack.getDamageValue() < maxDur;
            double speed = targetState != null ? stack.getDestroySpeed(targetState) : 1.0;
            boolean canHarvest = targetState == null || !targetState.requiresCorrectToolForDrops()
                || stack.isCorrectToolForDrops(targetState);
            int unreserved = unreservedCounts == null ? Integer.MAX_VALUE : Math.max(0, unreservedCounts.getOrDefault(id, 0));
            boolean needsSwap = (kind == HarvestLoopPlanner.SlotKind.MAIN_INVENTORY)
                || (targetHotbarOverride >= 0 && slot != targetHotbarOverride);
            boolean reserved = unreserved <= 0 || (needsSwap && unreserved < stack.getCount());
            candidates.add(new HarvestLoopPlanner.ToolCandidate(
                kind, menuSlotIndex, hotbarIndex, id, speed, remDur, maxDur, canHarvest, reserved, usable
            ));
        }
        return candidates;
    }

    public static String formatHarvestSummary(HarvestLoopPlanner.HarvestSummary s) {
        return "harvest_blocks summary: matched=" + s.matched()
            + ", attempted=" + s.attempted()
            + ", confirmed=" + s.confirmed()
            + ", skipped=" + s.skipped()
            + ", unresolved=" + s.unresolved()
            + ", remaining=" + s.remaining()
            + ", failed=" + s.failed()
            + ", collected=" + s.collected()
            + ", replanted=" + s.replanted()
            + ", break_budget_occupied=" + s.breakBudgetOccupied()
            + ", stop_reason=" + (s.stopReason() == null ? "none" : s.stopReason())
            + ", truncated=" + s.truncated();
    }

    public static int countInventoryItems(CompanionPlayer companion) {
        if (companion == null || companion.getInventory() == null) return 0;
        int total = 0;
        var items = companion.getInventory().items;
        for (int i = 0; i < Math.min(36, items.size()); i++) {
            ItemStack st = items.get(i);
            if (st != null && !st.isEmpty()) total += st.getCount();
        }
        return total;
    }

    public static boolean hasFreeInventorySpace(CompanionPlayer companion, @Nullable ItemStack incoming) {
        if (companion == null || companion.getInventory() == null) return false;
        var items = companion.getInventory().items;
        int maxInvStack = companion.getInventory().getMaxStackSize();
        for (int i = 0; i < Math.min(36, items.size()); i++) {
            ItemStack st = items.get(i);
            if (st == null || st.isEmpty()) return true;
            if (incoming != null && !incoming.isEmpty() && st.isStackable()
                && ItemStack.isSameItemSameTags(st, incoming)
                && st.getCount() < Math.min(st.getMaxStackSize(), maxInvStack)) {
                return true;
            }
        }
        return false;
    }

    public static boolean isSafeDropPosition(ServerLevel level, BlockPos pos) {
        if (level == null || pos == null || !level.hasChunkAt(pos) || !level.hasChunkAt(pos.below())) return false;
        if (TerrainSnapshot.isHazardBlock(level.getBlockState(pos))
            || TerrainSnapshot.isHazardBlock(level.getBlockState(pos.below()))) {
            return false;
        }
        for (int d = 1; d <= TerrainSnapshot.DEEP_VOID_DROP; d++) {
            BlockPos below = pos.below(d);
            if (!level.hasChunkAt(below)) return false;
            BlockState st = level.getBlockState(below);
            if (TerrainSnapshot.isHazardBlock(st)) return false;
            if (!st.getCollisionShape(level, below).isEmpty()) return true;
        }
        return false;
    }

    @Nullable
    public static ItemEntity findNearestReachableDrop(
        ServerLevel level,
        CompanionPlayer companion,
        Vec3 center,
        double radius,
        @Nullable String itemFilter,
        @Nullable String itemTagFilter,
        @Nullable Set<UUID> skipUuids
    ) {
        if (level == null || companion == null || center == null || radius <= 0.0) return null;
        String spec = (itemFilter != null && !itemFilter.isBlank()) ? itemFilter.trim()
            : ((itemTagFilter != null && !itemTagFilter.isBlank()) ? itemTagFilter.trim() : null);
        double vy = Math.min(radius, 4.0);
        AABB box = new AABB(center, center).inflate(radius, vy, radius);
        List<ItemEntity> candidates = level.getEntitiesOfClass(ItemEntity.class, box, ie -> {
            if (ie.isRemoved() || !ie.isAlive()) return false;
            ItemStack stack = ie.getItem();
            if (stack.isEmpty() || companion.isIgnoringPickup(ie.getUUID())) return false;
            if (skipUuids != null && skipUuids.contains(ie.getUUID())) return false;
            if (!isSafeDropPosition(level, ie.blockPosition()) || !hasFreeInventorySpace(companion, stack)) return false;
            if (spec != null) {
                String id = PacketEvidenceBus.itemIdOf(stack);
                if (ItemMatcher.isTagSpec(spec)) {
                    Set<String> tags = new HashSet<>();
                    stack.getTags().forEach(tk -> tags.add(tk.location().toString()));
                    return ItemMatcher.matches(spec, id, Map.of(id, tags));
                }
                return ItemMatcher.matches(spec, id, Map.of());
            }
            return true;
        });
        ItemEntity best = null;
        double bestDistSq = Double.POSITIVE_INFINITY;
        Vec3 compPos = companion.position();
        for (ItemEntity ie : candidates) {
            double dSq = ie.position().distanceToSqr(compPos);
            if (dSq < bestDistSq) {
                bestDistSq = dSq;
                best = ie;
            }
        }
        return best;
    }

    public static DropStepKind stepTowardDrop(
        ServerLevel level,
        CompanionPlayer companion,
        ItemEntity target,
        PathFollower follower,
        AccessPolicy accessPolicy
    ) {
        if (target == null || target.isRemoved() || !target.isAlive() || target.getItem().isEmpty()) {
            return DropStepKind.COLLECTED;
        }
        if (!isSafeDropPosition(level, target.blockPosition())) return DropStepKind.BLOCKED;
        Vec3 tPos = target.position();
        double dist = companion.position().distanceTo(tPos);
        companion.stepFacingToward(tPos.add(0.0, 0.25, 0.0), CompanionPlayer.FacingOwner.MOVEMENT);
        if (dist <= 0.7) {
            companion.releaseAutonomousMovement();
            if (!target.hasPickUpDelay()) {
                target.playerTouch(companion);
                if (target.isRemoved() || target.getItem().isEmpty()) return DropStepKind.COLLECTED;
            }
            return DropStepKind.WAITING_DELAY;
        }
        PathFollower.FollowStatus fs = follower.startOrContinue(
            level, companion, BlockPosDto.from(target.blockPosition()), 0.5, true, accessPolicy
        );
        if (fs == PathFollower.FollowStatus.BLOCKED) {
            follower.reset();
            return DropStepKind.BLOCKED;
        }
        if (fs == PathFollower.FollowStatus.ARRIVED && dist <= 1.6) {
            Vec3 delta = tPos.subtract(companion.position());
            double horiz = Math.hypot(delta.x, delta.z);
            if (horiz > 0.05) {
                companion.setMovementMotion((delta.x / horiz) * 0.25, (delta.z / horiz) * 0.25,
                    false, false, false, false, false, false);
            }
        }
        return DropStepKind.MOVING;
    }

    static void collectCountsAndTags(
        Collection<ItemStack> stacks, Map<String, Integer> counts, Map<String, Set<String>> itemTags
    ) {
        for (ItemStack st : stacks) {
            if (st == null || st.isEmpty()) continue;
            String id = PacketEvidenceBus.itemIdOf(st);
            if ("minecraft:air".equals(id)) continue;
            counts.merge(id, st.getCount(), Integer::sum);
            Set<String> tags = itemTags.computeIfAbsent(id, k -> new HashSet<>());
            st.getTags().forEach(tk -> tags.add(tk.location().toString()));
        }
    }

    static int sumAllocations(List<ConcreteAllocation> allocs) {
        int total = 0;
        for (ConcreteAllocation a : allocs) total += Math.max(0, a.count());
        return total;
    }

    static String itemLabel(PlanStepDto step) {
        if (step.itemId() != null && !step.itemId().isBlank()) return step.itemId().trim();
        if (step.itemTag() != null && !step.itemTag().isBlank()) return step.itemTag().trim();
        return "item";
    }

    static boolean outputMatchesExpected(@Nullable String observedItemId, @Nullable String expectedItemId) {
        if (expectedItemId == null || expectedItemId.isBlank() || "minecraft:air".equals(expectedItemId.trim())) {
            return true;
        }
        return observedItemId != null && expectedItemId.trim().equals(observedItemId.trim());
    }

    static boolean shouldAutoApproach(PlanStepDto step) {
        return !Boolean.FALSE.equals(step.autoApproach());
    }

    static boolean isOutOfReachOrLosFailure(@Nullable String detail) {
        if (detail == null || detail.isBlank()) return false;
        String d = detail.toLowerCase(Locale.ROOT);
        return d.contains("reach") || d.contains("far") || d.contains("distance") || d.contains("line of sight");
    }

    static boolean isExactResourceId(@Nullable String raw) {
        if (raw == null) return false;
        String trimmed = raw.trim();
        if (trimmed.isEmpty() || trimmed.startsWith("#") || trimmed.startsWith("tag:") || trimmed.contains("*")) {
            return false;
        }
        for (int i = 0; i < trimmed.length(); i++) {
            if (Character.isWhitespace(trimmed.charAt(i))) return false;
        }
        return true;
    }

    static boolean isStackUsable(ItemStack stack) {
        return !stack.isDamageableItem() || stack.getDamageValue() < stack.getMaxDamage();
    }

    static WorldInteractions.ActionResult selectHotbarIfNeeded(CompanionPlayer companion, int targetHotbar) {
        if (companion.getInventory().selected == targetHotbar) {
            return new WorldInteractions.ActionResult(
                WorldInteractions.Status.OK, "Hotbar slot " + targetHotbar + " already selected", null, null
            );
        }
        return WorldInteractions.selectHotbar(companion, targetHotbar);
    }

    static StepExecutionStatus mapWorldStatus(WorldInteractions.Status status) {
        return switch (status) {
            case PROTECTION_DENIED -> StepExecutionStatus.PROTECTION_DENIED;
            case BUDGET_EXHAUSTED -> StepExecutionStatus.BUDGET_EXHAUSTED;
            case IN_PROGRESS -> StepExecutionStatus.IN_PROGRESS;
            case OK, COMPLETED_ACTION -> StepExecutionStatus.SUCCEEDED;
            default -> StepExecutionStatus.FAILED;
        };
    }

    static StepExecutionStatus mapCraftStatus(CraftingAndSmelting.ResultStatus status) {
        return switch (status) {
            case ISSUED, NO_OP -> StepExecutionStatus.SUCCEEDED;
            case INSUFFICIENT_STOCK -> StepExecutionStatus.INSUFFICIENT_STOCK;
            case PROTECTION_DENIED -> StepExecutionStatus.PROTECTION_DENIED;
            case AMBIGUOUS_SLOT -> StepExecutionStatus.AMBIGUOUS_SLOT;
            default -> StepExecutionStatus.FAILED;
        };
    }

    static StepExecutionStatus mapEntityStatus(EntityAndSurvivalInteractions.Status status) {
        return switch (status) {
            case OK -> StepExecutionStatus.SUCCEEDED;
            case IN_PROGRESS -> StepExecutionStatus.IN_PROGRESS;
            case PROTECTION_DENIED -> StepExecutionStatus.PROTECTION_DENIED;
            case INSUFFICIENT_STOCK -> StepExecutionStatus.INSUFFICIENT_STOCK;
            default -> StepExecutionStatus.FAILED;
        };
    }

    @Nullable
    static Direction parseStrictFace(@Nullable String raw) {
        if (raw == null || raw.isBlank()) return null;
        return switch (raw.trim().toLowerCase(Locale.ROOT)) {
            case "down" -> Direction.DOWN;
            case "up" -> Direction.UP;
            case "north" -> Direction.NORTH;
            case "south" -> Direction.SOUTH;
            case "west" -> Direction.WEST;
            case "east" -> Direction.EAST;
            default -> null;
        };
    }

    @Nullable
    static Direction parseFaceOrDefault(@Nullable String raw, Direction defaultFace) {
        if (raw == null || raw.isBlank()) return defaultFace;
        return parseStrictFace(raw);
    }

    @Nullable
    static InteractionHand parseHand(@Nullable String raw) {
        if (raw == null || raw.isBlank()) return InteractionHand.MAIN_HAND;
        return switch (raw.trim().toLowerCase(Locale.ROOT)) {
            case "main_hand" -> InteractionHand.MAIN_HAND;
            case "off_hand" -> InteractionHand.OFF_HAND;
            default -> null;
        };
    }
}
