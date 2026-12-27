package io.github.zhangshaozaici.geminiovo.action;

import io.github.zhangshaozaici.geminiovo.model.BlockChange;
import io.github.zhangshaozaici.geminiovo.interaction.BlockAim;
import io.github.zhangshaozaici.geminiovo.interaction.BlockGoal;
import io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer;
import io.github.zhangshaozaici.geminiovo.evidence.OperationJournal;
import io.github.zhangshaozaici.geminiovo.evidence.PacketEvidenceBus;
import io.github.zhangshaozaici.geminiovo.interaction.CraftingAndSmelting;
import io.github.zhangshaozaici.geminiovo.interaction.EntityAndSurvivalInteractions;
import io.github.zhangshaozaici.geminiovo.interaction.HarvestLoopPlanner;
import io.github.zhangshaozaici.geminiovo.interaction.ExactTransfer;
import io.github.zhangshaozaici.geminiovo.interaction.MenuSession;
import io.github.zhangshaozaici.geminiovo.interaction.MenuTransfers.ItemVariantKey;
import io.github.zhangshaozaici.geminiovo.interaction.TargetReachPolicy;
import io.github.zhangshaozaici.geminiovo.interaction.WorldInteractions;
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto;
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.EffectsState;
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanStepDto;
import io.github.zhangshaozaici.geminiovo.quest.TeamInvitations;
import io.github.zhangshaozaici.geminiovo.navigation.PathFollower;
import io.github.zhangshaozaici.geminiovo.navigation.PathSearch;
import io.github.zhangshaozaici.geminiovo.navigation.TerrainSnapshot;
import io.github.zhangshaozaici.geminiovo.planning.ItemMatcher;
import io.github.zhangshaozaici.geminiovo.planning.StepExecutionStatus;
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy;
import net.minecraft.core.BlockPos;
import net.minecraft.core.Direction;
import net.minecraft.network.chat.Component;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.InteractionHand;
import net.minecraft.world.entity.item.ItemEntity;
import net.minecraft.world.inventory.ClickType;
import net.minecraft.tags.BlockTags;
import net.minecraftforge.common.ToolActions;
import net.minecraft.world.item.BlockItem;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.level.ClipContext;
import net.minecraft.world.level.block.state.BlockState;
import net.minecraft.world.phys.AABB;
import net.minecraft.world.phys.Vec3;

import javax.annotation.Nullable;
import java.util.ArrayList;
import java.util.Collection;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.UUID;
import java.util.function.BooleanSupplier;
import java.util.function.IntSupplier;
import java.util.function.Predicate;
import java.util.function.Supplier;

/**
 * Dispatcher and shared execution state/helpers for executing a single active PlanStepDto
 * synchronously on the Minecraft server thread.
 */
public final class ActionExecutor {

    public static void emitCompanionSay(MinecraftServer server, String companionName, String text) {
        String safeText = text != null ? text : "";
        server.getPlayerList().broadcastSystemMessage(
            Component.literal("<" + companionName + "> " + safeText), false
        );
    }

    public record TickOutcome(StepExecutionStatus status, String detail, @Nullable String opId,
                              @Nullable WorldInteractions.EffectOutcome blockEffect, @Nullable String observedBlock) {
        public TickOutcome(StepExecutionStatus status, String detail, @Nullable String opId,
                           @Nullable WorldInteractions.EffectOutcome blockEffect) {
            this(status, detail, opId, blockEffect, null);
        }

        public TickOutcome(StepExecutionStatus status, String detail, @Nullable String opId) {
            this(status, detail, opId, null);
        }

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

    /**
     * Strictly read-only precomputed hint for a single known subsequent step.
     * Never mutates world, inventory, plan state, or current step's aim/hands.
     */
    public record PreparedStepHint(
        String jobId,
        int planRev,
        String stepId,
        String stepType,
        String dimensionId,
        BlockPosDto targetPos,
        @Nullable Direction requestedFace,
        ClipContext.Fluid fluidMode,
        BlockPosDto originBlockPos,
        double originEyeY,
        @Nullable TargetReachPolicy.HitCandidate hitCandidate,
        @Nullable BlockPosDto standPos,
        List<BlockPosDto> waypoints,
        List<PathSearch.WaypointAction> actions,
        @Nullable InteractionHand hand
    ) {
        public PreparedStepHint(
            String jobId,
            int planRev,
            String stepId,
            String stepType,
            String dimensionId,
            BlockPosDto targetPos,
            @Nullable Direction requestedFace,
            ClipContext.Fluid fluidMode,
            BlockPosDto originBlockPos,
            double originEyeY,
            @Nullable TargetReachPolicy.HitCandidate hitCandidate,
            @Nullable BlockPosDto standPos,
            List<BlockPosDto> waypoints,
            List<PathSearch.WaypointAction> actions
        ) {
            this(
                jobId, planRev, stepId, stepType, dimensionId, targetPos, requestedFace,
                fluidMode, originBlockPos, originEyeY, hitCandidate, standPos, waypoints, actions,
                InteractionHand.MAIN_HAND
            );
        }
    }

    static final class StepExecutionState {
        @Nullable String activeJobId = null;
        @Nullable PlanStepDto activeStep = null;
        @Nullable String activeOpId = null;
        long stepDispatchedTick = -1L;
        boolean actionIssued = false;
        boolean activeSustainedUse = false;
        long sustainedUseStartTick = -1L;
        int activeSustainedUseTargetTicks = 0;
        String smeltPhase = "load";
        @Nullable BlockPosDto activeSmeltPos = null;
        @Nullable BlockPosDto workstationToAlign = null;
        @Nullable String expectedSmeltOutputItemId = null;
        @Nullable ItemVariantKey smeltOutputVariant;
        int activeSmeltRequestedCount = 0;
        long smeltWaitStartTick = -1L;
        long smeltMaxWaitTicks = 400L;
        int smeltFuelRefillAttempts = 0;
        boolean smeltNoFuelWarned = false;
        int smeltCollectedTotal = 0;
        int smeltBaselineOutputCount = 0;
        boolean smeltReopenedAfterPreemption = false;
        List<ConcreteAllocation> pendingAllocations = List.of();
        int pendingAllocationIndex = 0;
        int allocationConfirmedTotal = 0;
        @Nullable TransferProgress transfer;
        @Nullable ExactTransfer liveTransfer;
        int allocationRequestedTotal = 0;
        boolean allocationsInitialized = false;
        @Nullable String activeResolvedItemId = null;
        int activeResolvedCount = 0;
        int deliveryBaselineDelivered = 0;
        long deliveryWaitStartTick = -1L;
        int dropAimWaitTicks = 0;
        @Nullable Vec3 dropAimTarget = null;
        final List<UUID> deliveryEntityUuids = new ArrayList<>();
        final List<String> deliveryBatchOpIds = new ArrayList<>();
        boolean traversalMutatedThisStep = false;
        int reservedBreaks = 0;
        boolean useNeedsPlacement;
        final List<PlanStepDto> reservedPlacements = new ArrayList<>();
        final List<PlanStepDto> reservedDeliveries = new ArrayList<>();
        int sleepMaxWaitTicks = 0;
        int atomicRelocateAttempts = 0;
        @Nullable UUID combatTargetUuid = null;
        int combatHitsIssued = 0;
        @Nullable CraftingAndSmelting.PendingCraftState pendingCraft = null;
        @Nullable net.minecraft.world.inventory.AbstractContainerMenu borrowedWorkstation;

        void reset() {
            this.activeJobId = null;
            this.activeStep = null;
            this.transfer = null;
            this.liveTransfer = null;
            this.activeOpId = null;
            this.stepDispatchedTick = -1L;
            this.actionIssued = false;
            this.activeSustainedUse = false;
            this.sustainedUseStartTick = -1L;
            this.activeSustainedUseTargetTicks = 0;
            this.pendingCraft = null;
            this.borrowedWorkstation = null;
            this.smeltPhase = "load";
            this.activeSmeltPos = null;
            this.workstationToAlign = null;
            this.expectedSmeltOutputItemId = null;
            this.smeltOutputVariant = null;
            this.activeSmeltRequestedCount = 0;
            this.smeltWaitStartTick = -1L;
            this.smeltMaxWaitTicks = 400L;
            this.smeltFuelRefillAttempts = 0;
            this.smeltNoFuelWarned = false;
            this.smeltCollectedTotal = 0;
            this.smeltBaselineOutputCount = 0;
            this.smeltReopenedAfterPreemption = false;
            this.dropAimWaitTicks = 0;
            this.dropAimTarget = null;
            this.traversalMutatedThisStep = false;
            this.reservedBreaks = 0;
            this.useNeedsPlacement = false;
            this.reservedPlacements.clear();
            this.reservedDeliveries.clear();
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
            this.deliveryBatchOpIds.clear();
        }

        void resetComposite() {
            this.atomicRelocateAttempts = 0;
            this.combatTargetUuid = null;
            this.combatHitsIssued = 0;
        }
    }

    final AccessPolicy accessPolicy;
    final OperationJournal journal;
    private final TargetReachPolicy.TickBudget sharedTickBudget = TargetReachPolicy.TickBudget.defaultTick();
    final PathFollower pathFollower = new PathFollower(new TraversalActions(this, false));

    public PathFollower idleFollower() {
        var follower = new PathFollower(new TraversalActions(this, true));
        follower.setAccessPolicy(accessPolicy);
        return follower;
    }

    public void applyRescueMovement(CompanionPlayer player, PathFollower.Motion motion) {
        if (motion == null || isStoppedSupplier.getAsBoolean() || !player.isAlive() || player.isRemoved()) return;
        if (survivalHandler.hasActiveHeldUse()) {
            survivalHandler.clearHeldUse(player);
        }
        player.stepFacingToward(motion.yaw(), motion.pitch(), CompanionPlayer.FacingOwner.SELF_RESCUE);
        // The suspended step reasserts its own posture on resume.
        player.setHeldSneak(false);
        player.setMovementMotion(motion.vx(), motion.vz(), motion.jump(), false, motion.sneak(), false, false, motion.swimUp());
    }

    final MenuSession menuSession = new MenuSession();
    final StepExecutionState stepState = new StepExecutionState();

    PacketEvidenceBus evidenceBus;
    BooleanSupplier isStoppedSupplier = () -> false;
    private Supplier<List<PlanStepDto>> pendingSteps = List::of;
    private java.util.function.BiConsumer<String, List<BlockPosDto>> menuSource = (job, cells) -> {};

    public void setMenuSourceListener(java.util.function.BiConsumer<String, List<BlockPosDto>> listener) {
        menuSource = listener;
    }
    private java.util.function.BiFunction<CompanionPlayer, PlanStepDto, TeamInvitations.Result> acceptInvitation;

    public void setInvitationHandler(java.util.function.BiFunction<CompanionPlayer, PlanStepDto, TeamInvitations.Result> handler) {
        acceptInvitation = handler;
    }
    IntSupplier remainingBreakBudgetSupplier = () -> 0;
    IntSupplier remainingPlaceBudgetSupplier = () -> 0;

    @Nullable BlockPosDto openContainerPos = null;
    @Nullable String openContainerDimension = null;
    long openContainerMenuGen = 0L;
    boolean openContainerIsEntity = false;
    int pathBlocksClearedDelta = 0;
    int pathBlocksPlacedDelta = 0;
    @Nullable HarvestLoopPlanner.HarvestSummary lastHarvestSummary = null;
    private record LookaheadAttemptKey(
        String jobId,
        int planRev,
        String stepId,
        String dimensionId,
        BlockPosDto targetPos,
        @Nullable Direction requestedFace,
        InteractionHand hand,
        ClipContext.Fluid fluidMode,
        BlockPosDto originBlockPos,
        int quantizedEyeY
    ) {}

    @Nullable private WorldInteractions.BreakSession activeBreakSession = null;
    @Nullable private String lastActiveJobId = null;
    @Nullable private PreparedStepHint preparedNextStep = null;
    @Nullable private PreparedStepHint activeDirectHint = null;
    @Nullable private LookaheadAttemptKey lastLookaheadAttempt = null;
    private long lookaheadAttempts = 0L;
    private long lookaheadHits = 0L;
    private long lookaheadInvalidations = 0L;
    private long wastedPathExpansions = 0L;
    @Nullable private String explicitToolItemId = null;
    private int explicitToolSlot = -1;
    private long currentServerTick = Long.MIN_VALUE;
    private long lastWorldWriteTick = Long.MIN_VALUE;
    private int approachAimWaitTicks = 0;
    @Nullable private BorrowedScaffold borrowedScaffold = null;

    final WorldActionHandler worldHandler = new WorldActionHandler(this);
    final MenuActionHandler menuHandler = new MenuActionHandler(this);
    final SurvivalActionHandler survivalHandler = new SurvivalActionHandler(this);

    StepExecutionState getStepStateForTest() {
        return stepState;
    }

    public ActionExecutor(AccessPolicy accessPolicy, OperationJournal journal) {
        this.accessPolicy = accessPolicy;
        if (accessPolicy != null) accessPolicy.addChangeListener(menuSession.controls()::invalidate);
        if (accessPolicy != null) accessPolicy.addChangeListener(menuSession.targets()::invalidate);
        this.journal = journal;
        this.pathFollower.setAccessPolicy(accessPolicy);
        this.pathFollower.setSharedTickBudget(this.sharedTickBudget);
    }

    public void beginServerTick(long currentTick) {
        this.currentServerTick = currentTick;
        this.pathFollower.setExternalTick(currentTick);
        this.sharedTickBudget.resetIfNewTick(currentTick);
    }

    long getLastServerTick() {
        return this.currentServerTick;
    }

    TargetReachPolicy.TickBudget tickBudget(long currentTick) {
        this.sharedTickBudget.resetIfNewTick(currentTick);
        return this.sharedTickBudget;
    }

    public Map<String, Object> navigationMetrics() {
        return pathFollower.navigationMetrics();
    }

    public Map<String, Long> getLookaheadMetricsSnapshot() {
        return Map.of(
            "attempts", lookaheadAttempts,
            "hits", lookaheadHits,
            "invalidations", lookaheadInvalidations,
            "wasted_path_expansions", wastedPathExpansions
        );
    }

    @Nullable
    PreparedStepHint getActiveDirectHint() {
        return activeDirectHint;
    }

    @Nullable
    Direction activeDirectHintPreferredFace(
        @Nullable BlockPosDto targetPos,
        @Nullable Direction requestedFace,
        @Nullable InteractionHand hand
    ) {
        PreparedStepHint h = this.activeDirectHint;
        if (h == null || requestedFace != null || h.hitCandidate() == null || h.hitCandidate().face() == null) {
            return null;
        }
        if (!Objects.equals(h.targetPos(), targetPos)) {
            return null;
        }
        InteractionHand expectedHand = h.hand() != null ? h.hand() : InteractionHand.MAIN_HAND;
        InteractionHand actualHand = hand != null ? hand : InteractionHand.MAIN_HAND;
        if (expectedHand != actualHand) {
            return null;
        }
        return h.hitCandidate().face();
    }

    void recordExplicitToolSelection(CompanionPlayer companion, @Nullable String itemId, int hotbarSlot) {
        if (hotbarSlot < 0 || hotbarSlot > 8 || itemId == null || itemId.isBlank() || "minecraft:air".equals(itemId.trim())) {
            this.explicitToolItemId = null;
            this.explicitToolSlot = -1;
            return;
        }
        String normalized = itemId.trim();
        if (companion != null && companion.getInventory() != null) {
            ItemStack held = companion.getInventory().getItem(hotbarSlot);
            if (held.isEmpty() || !normalized.equals(PacketEvidenceBus.itemIdOf(held)) || !isStackUsable(held)) {
                this.explicitToolItemId = null;
                this.explicitToolSlot = -1;
                return;
            }
        }
        this.explicitToolItemId = normalized;
        this.explicitToolSlot = hotbarSlot;
    }

    @Nullable
    String currentExplicitMainHandTool(@Nullable CompanionPlayer companion) {
        if (this.explicitToolItemId == null || this.explicitToolSlot < 0 || this.explicitToolSlot > 8) {
            return null;
        }
        if (companion == null || companion.getInventory() == null) {
            return null;
        }
        if (companion.getInventory().selected != this.explicitToolSlot) {
            this.explicitToolItemId = null;
            this.explicitToolSlot = -1;
            return null;
        }
        ItemStack held = companion.getMainHandItem();
        if (held.isEmpty() || !this.explicitToolItemId.equals(PacketEvidenceBus.itemIdOf(held)) || !isStackUsable(held)) {
            this.explicitToolItemId = null;
            this.explicitToolSlot = -1;
            return null;
        }
        return this.explicitToolItemId;
    }

    public boolean executeRescueClearTick(
        ServerLevel level,
        CompanionPlayer companion,
        BlockPosDto pos,
        Direction face,
        int remainingBreakBudget,
        long currentTick
    ) {
        if (stepState.activeStep == null || !Boolean.TRUE.equals(stepState.activeStep.allowClear())) return false;
        reserveTraversalTargets(level, true, false);
        if (!canClearForStep(stepState.activeStep, pos)) return false;
        remainingBreakBudget = Math.min(remainingBreakBudget, clearingBudget(stepState.activeStep));
        if (survivalHandler.hasActiveHeldUse()) {
            survivalHandler.clearHeldUse(companion);
        }
        WorldInteractions.BreakTickResult res = tickActiveBreak(level, companion, pos, face, remainingBreakBudget);
        if (res.status() == WorldInteractions.Status.COMPLETED_ACTION) {
            markWorldWrite(currentTick);
            recordBreakUsed(1);
            recordBlockOp("rescue_clear", "rescue", WorldInteractions.classifyActionEffect(res), res.detail(), currentTick, res.change());
            return true;
        }
        return res.status() == WorldInteractions.Status.IN_PROGRESS;
    }

    public void setRuntimeContext(
        @Nullable PacketEvidenceBus evidenceBus,
        @Nullable BooleanSupplier isStoppedSupplier
    ) {
        this.evidenceBus = evidenceBus;
        this.isStoppedSupplier = isStoppedSupplier != null ? isStoppedSupplier : () -> false;
    }

    public void setPendingSteps(Supplier<List<PlanStepDto>> pendingSteps) {
        this.pendingSteps = pendingSteps;
    }

    public void setBudgetSupplier(
        @Nullable IntSupplier remainingBreakBudget,
        @Nullable IntSupplier remainingPlaceBudget
    ) {
        this.remainingBreakBudgetSupplier = remainingBreakBudget != null ? remainingBreakBudget : () -> 0;
        this.remainingPlaceBudgetSupplier = remainingPlaceBudget != null ? remainingPlaceBudget : () -> 0;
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

    /** End the native press now. The original step still owns its receipt and settles on its next tick. */
    public void interruptUseForPreemption(@Nullable CompanionPlayer companion) {
        if (stepState.activeSustainedUse && companion != null && companion.isSustainedItemUseActive()) {
            companion.clearSustainedItemUse();
        }
    }

    public boolean hasHeldUse() {
        return survivalHandler.hasHeldUseSession();
    }

    void invalidateBorrowedScaffoldForHotbarSelection(int hotbarSlot) {
        BorrowedScaffold borrow = this.borrowedScaffold;
        if (borrow != null && borrow.targetHotbarSlot() == hotbarSlot) {
            this.borrowedScaffold = null;
        }
    }

    void invalidateBorrowedScaffoldForSlot(int invSlot) {
        BorrowedScaffold borrow = this.borrowedScaffold;
        if (borrow != null && (borrow.targetHotbarSlot() == invSlot || borrow.swappedMainSlot() == invSlot)) {
            this.borrowedScaffold = null;
        }
    }

    public record BorrowedScaffold(
        int prevSelected,
        int swappedMainSlot,
        int targetHotbarSlot,
        @Nullable String prevHotbarItemId,
        String scaffoldItemId
    ) {}

    void recordBorrowedScaffold(
        int prevSelected,
        int swappedMainSlot,
        int targetHotbarSlot,
        @Nullable String prevHotbarItemId,
        String scaffoldItemId
    ) {
        if (this.borrowedScaffold != null || scaffoldItemId == null || scaffoldItemId.isBlank()) {
            return;
        }
        this.borrowedScaffold = new BorrowedScaffold(
            prevSelected, swappedMainSlot, targetHotbarSlot, prevHotbarItemId, scaffoldItemId
        );
    }

    @Nullable
    public BorrowedScaffold getBorrowedScaffold() {
        return this.borrowedScaffold;
    }

    public static boolean canRestoreBorrowedScaffold(
        boolean alive,
        boolean selfMenu,
        boolean cursorEmpty,
        @Nullable String curHotbarId,
        String expectedScaffoldId,
        @Nullable String curMainId,
        @Nullable String expectedPrevHotbarId,
        int swappedMainSlot
    ) {
        if (!alive || !selfMenu || !cursorEmpty || expectedScaffoldId == null || expectedScaffoldId.isBlank()) {
            return false;
        }
        if (!expectedScaffoldId.equals(curHotbarId)) {
            return false;
        }
        if (swappedMainSlot >= 0) {
            boolean mainEmpty = curMainId == null || curMainId.isBlank() || "minecraft:air".equals(curMainId);
            boolean prevEmpty = expectedPrevHotbarId == null || expectedPrevHotbarId.isBlank()
                || "minecraft:air".equals(expectedPrevHotbarId);
            return prevEmpty ? mainEmpty : (mainEmpty || expectedPrevHotbarId.equals(curMainId));
        }
        return true;
    }

    public boolean restoreBorrowedScaffoldIfSafe(@Nullable CompanionPlayer companion) {
        return restoreBorrowedScaffoldIfSafe(companion, false);
    }

    boolean restoreBorrowedScaffoldIfSafe(@Nullable CompanionPlayer companion, boolean consumedLast) {
        BorrowedScaffold borrow = this.borrowedScaffold;
        if (borrow == null) {
            return false;
        }
        if (companion == null || companion.getInventory() == null) {
            return false;
        }
        boolean alive = companion.isAlive() && !companion.isRemoved();
        boolean selfMenu = companion.containerMenu == companion.inventoryMenu;
        boolean cursorEmpty = selfMenu && companion.inventoryMenu.getCarried().isEmpty();
        if (!alive || !selfMenu || !cursorEmpty) {
            return false;
        }
        var inv = companion.getInventory();
        if (companion.isUsingItem() && companion.getUsedItemHand() == InteractionHand.MAIN_HAND
            && (inv.selected == borrow.targetHotbarSlot() || survivalHandler.isHoldingMainHandSlot(inv.selected))) {
            return false;
        }
        if (this.explicitToolItemId != null
            && this.explicitToolSlot == borrow.targetHotbarSlot()
            && this.explicitToolItemId.equals(borrow.scaffoldItemId())) {
            this.borrowedScaffold = null;
            return false;
        }
        this.borrowedScaffold = null;
        if (borrow.targetHotbarSlot() < 0 || borrow.targetHotbarSlot() > 8
            || borrow.prevSelected() < 0 || borrow.prevSelected() > 8) {
            return false;
        }
        String curHotbarId = PacketEvidenceBus.itemIdOf(inv.getItem(borrow.targetHotbarSlot()));
        String curMainId = borrow.swappedMainSlot() >= 0 && borrow.swappedMainSlot() < inv.items.size()
            ? PacketEvidenceBus.itemIdOf(inv.getItem(borrow.swappedMainSlot()))
            : null;
        // Only a synchronous, verified last-item placement may leave the borrowed slot empty.
        boolean exhausted = consumedLast && inv.getItem(borrow.targetHotbarSlot()).isEmpty();
        if (!canRestoreBorrowedScaffold(
            true, true, true, curHotbarId, exhausted ? "minecraft:air" : borrow.scaffoldItemId(),
            curMainId, borrow.prevHotbarItemId(), borrow.swappedMainSlot()
        )) {
            return false;
        }
        if (borrow.swappedMainSlot() >= 0) {
            ItemStack previous = inv.getItem(borrow.swappedMainSlot()).copy();
            ItemStack remainder = inv.getItem(borrow.targetHotbarSlot()).copy();
            companion.inventoryMenu.clicked(borrow.swappedMainSlot(), borrow.targetHotbarSlot(), ClickType.SWAP, companion);
            companion.inventoryMenu.broadcastChanges();
            if (!ItemStack.matches(previous, inv.getItem(borrow.targetHotbarSlot()))
                || !ItemStack.matches(remainder, inv.getItem(borrow.swappedMainSlot()))) return false;
        }
        if (inv.selected == borrow.targetHotbarSlot() && inv.selected != borrow.prevSelected()) {
            WorldInteractions.selectHotbar(companion, borrow.prevSelected());
        }
        return true;
    }

    public record SuspendedSmelt(
        BlockPosDto furnacePos,
        @Nullable String expectedOutputItemId,
        @Nullable ItemVariantKey outputVariant,
        int requestedCount,
        int collectedTotal,
        int baselineOutputCount,
        long waitStartTick,
        long maxWaitTicks,
        int fuelRefillAttempts,
        boolean noFuelWarned
    ) {}

    /** A transfer yields only between settled stacks with an empty cursor. */
    public record TransferProgress(BlockPosDto pos, String dimension, boolean entityMenu,
                                   int moved, String lastOp, String concreteItem) {}

    /** Preserve resolved intent and the frozen harvest/passive smelt, never a live player, menu, route or hit. */
    public record SuspendedStep(
        PlanStepDto step,
        long dispatchedTick,
        @Nullable HarvestLoopPlanner.HarvestSession harvest,
        @Nullable String dimension,
        @Nullable SuspendedSmelt smelt,
        @Nullable BlockRepeat repeat,
        @Nullable TransferProgress transfer,
        @Nullable WorldActionHandler.ToolPress toolPress
    ) {
        public SuspendedStep(PlanStepDto step, long dispatchedTick, @Nullable HarvestLoopPlanner.HarvestSession harvest,
                             @Nullable String dimension, @Nullable SuspendedSmelt smelt, @Nullable BlockRepeat repeat) {
            this(step, dispatchedTick, harvest, dimension, smelt, repeat, null, null);
        }

        public SuspendedStep(PlanStepDto step, long dispatchedTick, @Nullable HarvestLoopPlanner.HarvestSession harvest,
                             @Nullable String dimension, @Nullable SuspendedSmelt smelt) {
            this(step, dispatchedTick, harvest, dimension, smelt, null);
        }
        public SuspendedStep(
            PlanStepDto step,
            long dispatchedTick,
            @Nullable HarvestLoopPlanner.HarvestSession harvest,
            @Nullable String dimension
        ) {
            this(step, dispatchedTick, harvest, dimension, null);
        }
    }

    public boolean isPassivelyWaitingSmelt(@Nullable CompanionPlayer companion) {
        return stepState.activeStep != null
            && "smelt".equals(stepState.activeStep.type())
            && "cooking".equals(stepState.smeltPhase)
            && stepState.activeSmeltPos != null
            && stepState.pendingCraft == null
            && (companion == null || companion.containerMenu == null || companion.containerMenu.getCarried().isEmpty());
    }

    public boolean hasInFlightWriteStep() {
        return stepState.actionIssued || stepState.activeOpId != null || stepState.pendingCraft != null
            || stepState.combatHitsIssued > 0 || !stepState.deliveryEntityUuids.isEmpty()
            || stepState.allocationConfirmedTotal > 0 || hasActiveBreakSession();
    }

    public boolean hasInFlightWriteStep(@Nullable CompanionPlayer companion) {
        if (isPassivelyWaitingSmelt(companion)
            && !hasActiveBreakSession()
            && stepState.activeOpId == null
            && stepState.pendingCraft == null
            && stepState.combatHitsIssued <= 0
            && stepState.deliveryEntityUuids.isEmpty()
            && stepState.allocationConfirmedTotal <= 0) {
            return false;
        }
        return hasInFlightWriteStep();
    }

    @Nullable
    public SuspendedStep suspendForPreemption(@Nullable CompanionPlayer companion) {
        if (hasInFlightWriteStep(companion) || hasAtomicMenuOrCursorWrite(companion)) {
            throw new IllegalStateException("Wait for the issued operation before yielding");
        }
        SuspendedStep saved = null;
        if (stepState.activeStep != null) {
            SuspendedSmelt smelt = isPassivelyWaitingSmelt(companion)
                ? new SuspendedSmelt(
                    stepState.activeSmeltPos,
                    stepState.expectedSmeltOutputItemId,
                    stepState.smeltOutputVariant,
                    stepState.activeSmeltRequestedCount,
                    stepState.smeltCollectedTotal,
                    stepState.smeltBaselineOutputCount,
                    stepState.smeltWaitStartTick,
                    stepState.smeltMaxWaitTicks,
                    stepState.smeltFuelRefillAttempts,
                    stepState.smeltNoFuelWarned
                )
                : null;
            SuspendedStep base = worldHandler.suspend(stepState);
            String dim = smelt != null ? openContainerDimension : base.dimension();
            saved = new SuspendedStep(base.step(), base.dispatchedTick(), base.harvest(), dim, smelt, base.repeat(),
                base.transfer(), base.toolPress());
        }
        clearStep(companion, true);
        if (companion == null || companion.containerMenu == null || companion.containerMenu.getCarried().isEmpty()) {
            closeOpenContainer(companion);
        }
        return saved;
    }

    public void resumeAfterPreemption(String jobId, SuspendedStep saved) {
        startStep(jobId, saved.step(), saved.dispatchedTick());
        worldHandler.resume(saved);
        stepState.transfer = saved.transfer();
        if (saved.harvest() != null) lastHarvestSummary = saved.harvest().summary();
        if (saved.smelt() != null) {
            SuspendedSmelt s = saved.smelt();
            stepState.activeSmeltPos = s.furnacePos();
            stepState.expectedSmeltOutputItemId = s.expectedOutputItemId();
            stepState.smeltOutputVariant = s.outputVariant();
            stepState.activeSmeltRequestedCount = s.requestedCount();
            stepState.smeltCollectedTotal = s.collectedTotal();
            stepState.smeltBaselineOutputCount = s.baselineOutputCount();
            stepState.smeltWaitStartTick = s.waitStartTick();
            stepState.smeltMaxWaitTicks = s.maxWaitTicks();
            stepState.smeltFuelRefillAttempts = s.fuelRefillAttempts();
            stepState.smeltNoFuelWarned = s.noFuelWarned();
            stepState.smeltPhase = "reopen_cooking";
            stepState.smeltReopenedAfterPreemption = true;
            stepState.actionIssued = true;
        }
    }

    public static boolean isAtomicMenuOrCraftStepType(@Nullable String type) {
        return "menu_click".equals(type) || "transfer_item".equals(type) || "craft".equals(type);
    }

    /**
     * True only when cursor carries an item or an atomic menu/craft click is in flight
     * (never during multi-tick eat/use_item/break_block/smelt/harvest_blocks).
     */
    public boolean hasAtomicMenuOrCursorWrite(@Nullable CompanionPlayer companion) {
        if (companion != null && companion.containerMenu != null && !companion.containerMenu.getCarried().isEmpty()) {
            return true;
        }
        if (stepState.pendingCraft != null) {
            return true;
        }
        if (stepState.activeStep == null || !stepState.actionIssued) {
            return false;
        }
        return isAtomicMenuOrCraftStepType(stepState.activeStep.type());
    }

    public void reconcileClosedExternalMenu(@Nullable CompanionPlayer companion) {
        if (companion != null && companion.containerMenu == companion.inventoryMenu
            && (openContainerPos != null || openContainerIsEntity || openContainerMenuGen != 0L)) {
            if (evidenceBus != null) {
                evidenceBus.onMenuClosed();
            }
            clearOpenContainerTracking();
        }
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

    public boolean hasActiveBreakSession() {
        return activeBreakSession != null && activeBreakSession.started;
    }

    WorldInteractions.BreakTickResult tickActiveBreak(
        ServerLevel level,
        CompanionPlayer companion,
        BlockPosDto pos,
        @Nullable Direction face,
        int remainingBreakBudget
    ) {
        return tickActiveBreak(level, companion, pos, face, remainingBreakBudget, null, null);
    }

    WorldInteractions.BreakTickResult tickActiveBreak(
        ServerLevel level, CompanionPlayer companion, BlockPosDto pos, @Nullable Direction face,
        int remainingBreakBudget, @Nullable TargetReachPolicy.HitCandidate aimHint, @Nullable String expectedBlockId
    ) {
        return tickActiveBreak(level, companion, pos, face, remainingBreakBudget, aimHint, expectedBlockId, null);
    }

    WorldInteractions.BreakTickResult tickActiveBreak(
        ServerLevel level, CompanionPlayer companion, BlockPosDto pos, @Nullable Direction face,
        int remainingBreakBudget, @Nullable TargetReachPolicy.HitCandidate aimHint, @Nullable String expectedBlockId,
        @Nullable BlockAim aim
    ) {
        WorldInteractions.BreakTickResult res = WorldInteractions.breakBlockTick(
            level, companion, accessPolicy, pos, face, remainingBreakBudget, isStoppedSupplier, activeBreakSession,
            aimHint, expectedBlockId, aim
        );
        this.activeBreakSession = (res.status() == WorldInteractions.Status.IN_PROGRESS) ? res.session() : null;
        return res;
    }

    public void abortActiveBreak(@Nullable CompanionPlayer companion) {
        WorldInteractions.BreakSession toAbort = this.activeBreakSession;
        this.activeBreakSession = null;
        if (toAbort != null && companion != null) {
            WorldInteractions.abortBlockBreak(companion, companion.serverLevel(), toAbort);
        } else {
            WorldInteractions.clearBreakSessionState(toAbort);
        }
    }

    void markWorldWrite(long tick) {
        this.lastWorldWriteTick = tick;
    }

    public boolean shouldDeferWorldWrite(long tick) {
        return this.lastWorldWriteTick == tick;
    }

    @Nullable
    public PreparedStepHint getPreparedNextStep() {
        return preparedNextStep;
    }

    public void setPreparedNextStepForTest(@Nullable PreparedStepHint hint) {
        this.preparedNextStep = hint;
    }

    public void invalidatePreparedLookahead() {
        if (this.preparedNextStep != null) {
            this.lookaheadInvalidations++;
            if (!this.preparedNextStep.waypoints().isEmpty()) {
                this.wastedPathExpansions++;
            }
        }
        this.preparedNextStep = null;
        this.lastLookaheadAttempt = null;
    }

    private void replacePreparedNextStep(@Nullable PreparedStepHint nextHint) {
        if (this.preparedNextStep != null) {
            this.lookaheadInvalidations++;
            if (!this.preparedNextStep.waypoints().isEmpty()) {
                this.wastedPathExpansions++;
            }
        }
        this.preparedNextStep = nextHint;
    }

    @Nullable
    private static TargetReachPolicy.ActionKind approachKind(PlanStepDto step) {
        return switch (step.type()) {
            case "break_block" -> TargetReachPolicy.ActionKind.BREAK;
            case "place_block" -> TargetReachPolicy.ActionKind.PLACE;
            case "use_block" -> step.leftClickBlock() ? TargetReachPolicy.ActionKind.BREAK : TargetReachPolicy.ActionKind.USE_BLOCK;
            case "open_container" -> TargetReachPolicy.ActionKind.CONTAINER;
            default -> null;
        };
    }

    /**
     * Preview one known step. A plain walk may lead with the view on its final approach.
     * This never gives a preview permission to click, equip, change the route or start another task.
     */
    public void prepareNextStepLookahead(
        @Nullable ServerLevel level,
        @Nullable CompanionPlayer companion,
        String jobId,
        int planRev,
        @Nullable PlanStepDto nextStep
    ) {
        if (isStoppedSupplier.getAsBoolean() || level == null || companion == null
            || !companion.isAlive() || companion.isRemoved() || nextStep == null) {
            invalidatePreparedLookahead();
            return;
        }
        if (nextStep.fromStepRef() != null && !nextStep.fromStepRef().isBlank()) {
            invalidatePreparedLookahead();
            return;
        }
        BlockPosDto target = nextStep.targetPos();
        if (target == null) {
            invalidatePreparedLookahead();
            return;
        }
        PlanStepDto current = stepState.activeStep;
        if (current != null && ActionRegistry.get(current.type()).mutatesWorld()
                && (target.equals(current.targetPos()) || "move_to".equals(nextStep.type()))) {
            // A route also depends on the terrain between its endpoints. Wait until
            // the pending write and any movement into position have settled.
            invalidatePreparedLookahead();
            return;
        }
        if (!companion.onGround()) return;
        boolean leadView = current != null && "move_to".equals(current.type()) && current.targetPos() != null
            && !companion.isUsingItem() && !companion.isPassenger() && !hasActiveBreakSession()
            && !shouldDeferWorldWrite(currentServerTick)
            && companion.getLastFacingOwner() == CompanionPlayer.FacingOwner.MOVEMENT
            && companion.position().distanceToSqr(Vec3.atBottomCenterOf(current.targetPos().toBlockPos())) <= 6.25;
        boolean moving = companion.getDeltaMovement().horizontalDistanceSqr() > 0.0004;
        if (moving && !leadView) return;
        String type = nextStep.type();
        TargetReachPolicy.ActionKind kind = approachKind(nextStep);
        boolean isMove = "move_to".equals(type);
        // Plain previews cannot compare edits with the inventory, heading and
        // remaining budget at dispatch. Leave those routes to the active search.
        if (isMove && (Boolean.TRUE.equals(nextStep.allowClear()) || Boolean.TRUE.equals(nextStep.allowPlace()))) {
            invalidatePreparedLookahead();
            return;
        }
        if (moving && isMove) return;
        if (kind == null && !isMove) {
            invalidatePreparedLookahead();
            return;
        }
        String dimId = AccessPolicy.dimensionIdOf(level);
        BlockPosDto originPos = BlockPosDto.from(companion.blockPosition());
        double eyeY = companion.getEyeY();
        Direction face = (nextStep.face() != null && !nextStep.face().isBlank())
            ? parseStrictFace(nextStep.face())
            : null;
        InteractionHand hand = parseHand(nextStep.hand());
        InteractionHand effectiveHand = hand != null ? hand : InteractionHand.MAIN_HAND;
        ClipContext.Fluid fluidMode = (kind == TargetReachPolicy.ActionKind.USE_BLOCK && hand != null
            && !ActionRegistry.requiresEmptyHand(nextStep))
            ? TargetReachPolicy.fluidModeForHeldItem(companion.getItemInHand(hand), kind)
            : ClipContext.Fluid.NONE;

        LookaheadAttemptKey attemptKey = new LookaheadAttemptKey(
            jobId, planRev, nextStep.id(), dimId, target, face, effectiveHand, fluidMode,
            originPos, (int) Math.round(eyeY * 16.0)
        );
        if (attemptKey.equals(this.lastLookaheadAttempt)) {
            if (leadView && preparedNextStep != null && preparedNextStep.hitCandidate() != null) {
                companion.stepFacingToward(preparedNextStep.hitCandidate().hitVec(), CompanionPlayer.FacingOwner.MOVEMENT);
            }
            return;
        }
        int rayHeadroom = this.sharedTickBudget.raycastsRemaining() - 16;
        int candHeadroom = this.sharedTickBudget.candidatesRemaining();
        int recomputeHeadroom = this.sharedTickBudget.recomputesRemaining() - 1;
        if (rayHeadroom <= 0 || recomputeHeadroom <= 0 || (!isMove && candHeadroom <= 0)) {
            return;
        }
        this.lastLookaheadAttempt = attemptKey;
        this.lookaheadAttempts++;

        if (isMove) {
            this.sharedTickBudget.tryConsumeRecompute();
            TerrainSnapshot snap = TerrainSnapshot.capture(level, originPos, target, 6, accessPolicy);
            double range = nextStep.range() != null ? nextStep.range() : 2.2;
            PathSearch.PathResult pRes = PathSearch.findPath(snap, originPos, target, range, 1500, PathSearch.SearchOptions.DEFAULT);
            if (pRes.found() && !pRes.waypoints().isEmpty()) {
                replacePreparedNextStep(new PreparedStepHint(
                    jobId, planRev, nextStep.id(), type, dimId, target, null, ClipContext.Fluid.NONE,
                    originPos, eyeY, null, null, pRes.waypoints(), pRes.actions(), effectiveHand
                ));
            } else {
                replacePreparedNextStep(null);
            }
            return;
        }

        TargetReachPolicy.TickBudget readBudget = new TargetReachPolicy.TickBudget(
            Math.min(16, rayHeadroom), Math.min(16, candHeadroom), 1
        );
        Predicate<BlockPosDto> supportFilter = (kind == TargetReachPolicy.ActionKind.PLACE)
            ? buildPlaceSupportFilter(level, target)
            : null;
        BlockPosDto explicitSupport = (kind == TargetReachPolicy.ActionKind.PLACE && face != null)
            ? BlockPosDto.from(target.toBlockPos().relative(face.getOpposite()))
            : null;
        try {
            TargetReachPolicy.HitCandidate directHit = TargetReachPolicy.resolveLive(
                level, companion, kind, target, explicitSupport, face, null, fluidMode, readBudget, supportFilter, BlockAim.of(nextStep)
            );
            if (directHit.reachable()) {
                if (leadView) companion.stepFacingToward(directHit.hitVec(), CompanionPlayer.FacingOwner.MOVEMENT);
                replacePreparedNextStep(new PreparedStepHint(
                    jobId, planRev, nextStep.id(), type, dimId, target, face, fluidMode,
                    originPos, eyeY, directHit, originPos, List.of(), List.of(), effectiveHand
                ));
                return;
            }
            // The active follower owns expensive interaction routes and validates the live stance.
            replacePreparedNextStep(null);
        } finally {
            for (int i = 0; i < readBudget.raycastsUsed(); i++) this.sharedTickBudget.tryConsumeRaycast();
            for (int i = 0; i < readBudget.candidatesUsed(); i++) this.sharedTickBudget.tryConsumeCandidate();
            for (int i = 0; i < readBudget.recomputesUsed(); i++) this.sharedTickBudget.tryConsumeRecompute();
        }
    }

    public static boolean shouldHoldSneakForStep(@Nullable PlanStepDto step) {
        return step != null
            && ("move_to".equals(step.type()) || "place_block".equals(step.type()) || "use_block".equals(step.type()))
            && Boolean.TRUE.equals(step.rawExtras().get("sneak"));
    }

    public void startStep(String jobId, PlanStepDto step, long currentTick) {
        startStep(jobId, -1, step, null, null, currentTick);
    }

    public void startStep(
        String jobId,
        int planRev,
        PlanStepDto step,
        @Nullable ServerLevel level,
        @Nullable CompanionPlayer companion,
        long currentTick
    ) {
        boolean sameJob = Objects.equals(this.lastActiveJobId, jobId);
        abortActiveBreak(companion);
        worldHandler.resetState();
        survivalHandler.onStartStep(jobId, sameJob, step, companion);
        stepState.reset();
        stepState.activeJobId = jobId;
        stepState.activeStep = step;
        stepState.stepDispatchedTick = currentTick;
        this.approachAimWaitTicks = 0;
        this.lastActiveJobId = jobId;
        if (step != null && "harvest_blocks".equals(step.type())) {
            this.lastHarvestSummary = null;
        }
        if (companion != null) {
            companion.setHeldSneak(shouldHoldSneakForStep(step));
        }
        PreparedStepHint hint = this.preparedNextStep;
        this.preparedNextStep = null;
        this.activeDirectHint = null;
        this.lastLookaheadAttempt = null;
        if (sameJob) {
            this.pathFollower.clearRouteForTransition(level, companion);
        } else {
            this.explicitToolItemId = null;
            this.explicitToolSlot = -1;
            this.pathFollower.resetWithAbort(level, companion);
        }
        wirePathFollower(level, null); // Grant step-specific write authority only once movement is requested.
        if (hint != null) {
            Direction stepFace = (step != null && step.face() != null && !step.face().isBlank())
                ? parseStrictFace(step.face())
                : null;
            InteractionHand stepHand = step != null ? parseHand(step.hand()) : null;
            InteractionHand effectiveStepHand = stepHand != null ? stepHand : InteractionHand.MAIN_HAND;
            InteractionHand hintHand = hint.hand() != null ? hint.hand() : InteractionHand.MAIN_HAND;
            TargetReachPolicy.ActionKind kind = step == null ? null : approachKind(step);
            ClipContext.Fluid expectedFluid = (kind == TargetReachPolicy.ActionKind.USE_BLOCK
                && companion != null && stepHand != null && !ActionRegistry.requiresEmptyHand(step))
                ? TargetReachPolicy.fluidModeForHeldItem(companion.getItemInHand(stepHand), TargetReachPolicy.ActionKind.USE_BLOCK)
                : ClipContext.Fluid.NONE;
            boolean valid = step != null && level != null && companion != null && !isStoppedSupplier.getAsBoolean()
                && Objects.equals(hint.jobId(), jobId)
                && (planRev < 0 || hint.planRev() == planRev)
                && Objects.equals(hint.stepId(), step.id())
                && Objects.equals(hint.stepType(), step.type())
                && Objects.equals(hint.targetPos(), step.targetPos())
                && Objects.equals(hint.requestedFace(), stepFace)
                && Objects.equals(hintHand, effectiveStepHand)
                && Objects.equals(hint.fluidMode(), expectedFluid)
                && Objects.equals(hint.dimensionId(), AccessPolicy.dimensionIdOf(level))
                && Objects.equals(hint.originBlockPos(), BlockPosDto.from(companion.blockPosition()))
                && Math.abs(hint.originEyeY() - companion.getEyeY()) < 0.08;
            if (valid && !hint.waypoints().isEmpty()) {
                PathFollower.GoalMode mode = "move_to".equals(step.type())
                    ? PathFollower.GoalMode.MOVE_TO : PathFollower.GoalMode.INTERACTION;
                boolean accepted = this.pathFollower.seedPreparedRoute(
                    hint.targetPos(), mode, kind, hint.requestedFace(), null, hint.fluidMode(),
                    hint.standPos(), hint.hitCandidate(), hint.waypoints(), hint.actions(),
                    BlockPosDto.from(companion.blockPosition())
                );
                if (accepted) this.lookaheadHits++;
                else {
                    this.lookaheadInvalidations++;
                    this.wastedPathExpansions++;
                }
            } else if (valid && hint.hitCandidate() != null && hint.hitCandidate().reachable()) {
                this.activeDirectHint = hint;
                this.lookaheadHits++;
            } else {
                this.lookaheadInvalidations++;
                if (!hint.waypoints().isEmpty()) {
                    this.wastedPathExpansions++;
                }
            }
        }
    }

    public void clearStep(@Nullable CompanionPlayer companion) {
        clearStep(companion, false);
    }

    public void clearStep(@Nullable CompanionPlayer companion, boolean releaseMovement) {
        String prevJob = stepState.activeJobId;
        if (prevJob != null) {
            this.lastActiveJobId = prevJob;
        }
        boolean stopUse = stepState.activeSustainedUse;
        if (stepState.pendingCraft != null) {
            menuHandler.settleInterruptedCraft(stepState.pendingCraft, currentServerTick);
        } else if (companion != null && stepState.borrowedWorkstation != null
            && companion.containerMenu == stepState.borrowedWorkstation && companion.containerMenu.getCarried().isEmpty()) {
            closeOpenContainer(companion);
        }
        drainPathFollowerCounters();
        worldHandler.resetState();
        abortActiveBreak(companion);
        restoreBorrowedScaffoldIfSafe(companion);
        stepState.reset();
        this.activeDirectHint = null;
        this.approachAimWaitTicks = 0;
        ServerLevel compLevel = companion != null ? companion.serverLevel() : null;
        if (releaseMovement) {
            invalidatePreparedLookahead();
            this.lastActiveJobId = null;
            this.explicitToolItemId = null;
            this.explicitToolSlot = -1;
            this.borrowedScaffold = null;
            this.pathFollower.resetWithAbort(compLevel, companion);
        } else {
            this.lastLookaheadAttempt = null;
            this.pathFollower.clearRouteForTransition(compLevel, companion);
        }
        this.pathFollower.setWriteContext(null, false, null, null, false, null, null, null);
        if (companion != null) {
            companion.setHeldSneak(false);
            if (releaseMovement) {
                survivalHandler.clearHeldUse(companion);
            }
            if (stopUse && companion.isSustainedItemUseActive()) {
                companion.clearSustainedItemUse();
            }
            if (releaseMovement) {
                companion.releaseAutonomousMovement();
            }
        } else if (releaseMovement) {
            survivalHandler.clearHeldUse(null);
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
        if (companion.isUsingItem() && !companion.matchesSustainedUse()
            && (stepState.activeSustainedUse || survivalHandler.hasActiveHeldUse()
                || "use_item".equals(step.type()) || "eat".equals(step.type()))) {
            survivalHandler.clearHeldUse(companion);
            return finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Item use replaced or hand changed"));
        }
        if (shouldHoldSneakForStep(step) && !companion.isHeldSneak()) {
            companion.setHeldSneak(true);
        }
        if (!"use_item".equals(step.type()) && survivalHandler.hasHeldUseSession()) {
            survivalHandler.observeHeldUseDuringCompatibleStep(level, companion, currentTick);
        }
        return switch (step.type()) {
            case "look_at" -> survivalHandler.executeLookAt(companion, step);
            case "move_to" -> survivalHandler.executeMoveTo(level, companion, step);
            case "follow" -> survivalHandler.executeFollow(level, companion, boundOwner, step, currentTick);
            case "open_container" -> menuHandler.executeOpenContainer(level, companion, step, currentTick);
            case "close_container" -> menuHandler.executeCloseContainer(companion);
            case "transfer_item" -> menuHandler.executeTransferItem(level, companion, step, currentTick);
            case "menu_click" -> step.rawExtras().containsKey("control")
                ? menuHandler.executeMenuButton(level, companion, step, currentTick)
                : menuHandler.executeMenuClick(level, companion, step, currentTick);
            case "break_block" -> worldHandler.executeBreakBlock(level, companion, step, currentTick);
            case "place_block" -> worldHandler.executePlaceBlock(level, companion, step, currentTick);
            case "use_block" -> worldHandler.executeBlockClick(level, companion, step, currentTick);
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
            case "accept_team_invite" -> {
                var result = acceptInvitation.apply(companion, step);
                boolean joined = result.effect() == EffectsState.CONFIRMED;
                String op = recordOp(step.type(), result.effect(), 1, joined ? 1 : 0, result.status(), currentTick);
                yield finishStep(companion, new TickOutcome(joined || "member".equals(result.status())
                    ? StepExecutionStatus.SUCCEEDED : StepExecutionStatus.FAILED, result.status(), op));
            }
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
        closeOpenContainer(companion);
        return finishStep(companion, new TickOutcome(StepExecutionStatus.PROTECTION_DENIED, detail));
    }

    String recordBlockOp(String kind, String purpose, WorldInteractions.EffectClassification effect,
                         String detail, long tick, @Nullable BlockChange change) {
        if (journal == null) return "";
        String stepId = stepState.activeStep == null ? "" : stepState.activeStep.id();
        return journal.recordBlockOp(stepState.activeJobId, stepId, kind, purpose,
            effect.effectsState(), effect.confirmedCount(), detail, tick, change);
    }

    String recordOp(String kind, EffectsState effects, int requested, int confirmed, String detail, long tick) {
        return recordOp(kind, effects, requested, confirmed, detail, tick, "");
    }

    String recordOp(String kind, EffectsState effects, int requested, int confirmed, String detail, long tick, String itemId) {
        if (journal == null) return "";
        String stepId = stepState.activeStep != null ? stepState.activeStep.id() : "";
        return journal.recordCompletedOp(stepState.activeJobId, stepId, kind, effects, requested, confirmed, detail, tick, itemId);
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

    // Only navigation and rescue need reservations. Stock and budget share these observations
    // until the next movement decision. Goal execution still inspects its target independently.
    private void reserveTraversalTargets(@Nullable ServerLevel level, boolean clear, boolean place) {
        stepState.reservedBreaks = 0;
        stepState.reservedPlacements.clear();
        stepState.reservedDeliveries.clear();
        if (!clear && !place) return;
        if (place && stepState.activeStep != null && "deliver_to_owner".equals(stepState.activeStep.type())) {
            stepState.reservedDeliveries.add(stepState.activeStep);
        }
        for (var pending : pendingSteps.get()) {
            var spec = ActionRegistry.get(pending.type());
            if (clear && spec.requiresBreakBudget() && needsReservation(level, pending)) {
                stepState.reservedBreaks++;
            }
            if (place && spec.requiresPlaceBudget() && needsReservation(level, pending)) {
                stepState.reservedPlacements.add(pending);
            }
            if (place && "deliver_to_owner".equals(pending.type())) stepState.reservedDeliveries.add(pending);
        }
    }

    private boolean needsReservation(@Nullable ServerLevel level, PlanStepDto pending) {
        if (!pending.ensureBlock()) return true;
        return switch (BlockGoal.inspect(level, accessPolicy, pending).result()) {
            case MATCH, CONFLICT -> false;
            case NEEDS_WRITE, UNKNOWN, PROTECTED -> true;
        };
    }

    int scaffoldBudget(@Nullable PlanStepDto step) {
        int reserved = stepState.reservedPlacements.size();
        if (step != null && ("place_block".equals(step.type()) || stepState.useNeedsPlacement)) reserved++;
        return Math.max(0, remainingPlaceBudgetSupplier.getAsInt() - reserved);
    }

    boolean allowPlaceForStep(@Nullable PlanStepDto step) {
        return step != null && Boolean.TRUE.equals(step.allowPlace())
            && scaffoldBudget(step) > 0;
    }

    int clearingBudget(@Nullable PlanStepDto step) {
        if (step == null || !Boolean.TRUE.equals(step.allowClear())) return 0;
        int reserved = stepState.reservedBreaks;
        if (ActionRegistry.get(step.type()).requiresBreakBudget()) reserved++;
        return Math.max(0, remainingBreakBudgetSupplier.getAsInt() - reserved);
    }

    boolean canClearForStep(@Nullable PlanStepDto step, BlockPosDto pos) {
        if (clearingBudget(step) <= 0 || pathFollower.reservedForInteraction(pos)) return false;
        return "move_to".equals(step.type()) || "harvest_blocks".equals(step.type())
            || !PathSearch.reservedForInteraction(step.targetPos(), pos.x(), pos.y(), pos.z());
    }

    void wirePathFollower(@Nullable ServerLevel level, @Nullable PlanStepDto step) {
        boolean clear = step != null && Boolean.TRUE.equals(step.allowClear()) && remainingBreakBudgetSupplier.getAsInt() > 0;
        boolean place = step != null && Boolean.TRUE.equals(step.allowPlace()) && remainingPlaceBudgetSupplier.getAsInt() > 0;
        // Installed for this movement decision only. Straight walking need not inspect
        // any future target. A search or pending terrain edit shares one fresh scan.
        class Reservations {
            boolean ready;
            void ensure() {
                if (ready) return;
                reserveTraversalTargets(level, clear, place);
                ready = true;
            }
        }
        var reservations = new Reservations();
        final String jobId = stepState.activeJobId;
        pathFollower.setWriteContext(
            accessPolicy,
            clear,
            () -> { reservations.ensure(); return clearingBudget(step); },
            () -> { if (journal != null && jobId != null) journal.recordBreakUsed(jobId, 1); },
            place,
            () -> { reservations.ensure(); return scaffoldBudget(step); },
            () -> { if (journal != null && jobId != null) journal.recordPlaceUsed(jobId, 1); },
            isStoppedSupplier
        );
    }

    void drainPathFollowerCounters() {
        int cleared = pathFollower.consumePathBlocksCleared();
        int placed = pathFollower.consumePathBlocksPlaced();
        if (cleared > 0 || placed > 0) {
            stepState.traversalMutatedThisStep = true;
        }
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
        return recordOpenContainer(pos, level, companion, false);
    }

    boolean recordOpenContainer(BlockPosDto pos, @Nullable ServerLevel level, CompanionPlayer companion, boolean isEntity) {
        this.openContainerPos = pos;
        this.openContainerDimension = level != null ? AccessPolicy.dimensionIdOf(level) : null;
        this.openContainerMenuGen = evidenceBus != null ? evidenceBus.getCurrentMenuGeneration() : 0L;
        this.openContainerIsEntity = isEntity;
        if (evidenceBus == null || !evidenceBus.matchesOpenMenu(companion.containerMenu, companion.containerMenu.containerId, openContainerMenuGen)) {
            clearOpenContainerTracking();
            return false;
        }
        var cluster = isEntity ? List.of(pos) : resolveClusterIfLoaded(level, pos);
        menuSource.accept(stepState.activeJobId, cluster);
        this.menuSession.onExternalMenuOpened(this.openContainerPos, this.openContainerDimension, cluster, this.openContainerMenuGen);
        return true;
    }

    void recordOpenContainer(BlockPosDto pos, @Nullable String dimId, long menuGen, boolean isEntity) {
        this.openContainerPos = pos;
        this.openContainerDimension = dimId;
        this.openContainerMenuGen = menuGen;
        this.openContainerIsEntity = isEntity;
        this.menuSession.onExternalMenuOpened(
            this.openContainerPos, this.openContainerDimension,
            pos != null ? List.of(pos) : List.of(), this.openContainerMenuGen
        );
    }

    void clearOpenContainerTracking() {
        this.openContainerPos = null;
        this.openContainerDimension = null;
        this.openContainerMenuGen = 0L;
        this.openContainerIsEntity = false;
        this.menuSession.onExternalMenuClosed();
    }

    boolean isOpenMenuAuthorizedForClick(
        @Nullable ServerLevel level, CompanionPlayer companion, @Nullable BlockPosDto pos, long expectedMenuGen
    ) {
        if (pos == null || !pos.equals(openContainerPos) || openContainerMenuGen <= 0) return false;
        var session = syncMenuSession(companion, level);
        // A different job may have opened this menu. Freeze the source for the current reader as well.
        if (session.isExternalContainer()) menuSource.accept(stepState.activeJobId, session.containerCluster());
        return MenuSession.isExternalAccessAuthorized(session, accessPolicy, level, pos, expectedMenuGen, evidenceBus);
    }

    Predicate<BlockPosDto> buildPlaceSupportFilter(ServerLevel level, BlockPosDto placePos) {
        String dimId = AccessPolicy.dimensionIdOf(level);
        boolean placeLoaded = level.hasChunkAt(placePos.toBlockPos());
        AccessPolicy.ContainerAccess placeAccess = placeLoaded
            ? accessPolicy.checkContainerAccess(level, placePos)
            : AccessPolicy.ContainerAccess.UNLOADED;
        return supportDto -> {
            boolean loaded = level.hasChunkAt(supportDto.toBlockPos());
            AccessPolicy.ContainerAccess access = loaded
                ? accessPolicy.checkContainerAccess(level, supportDto)
                : AccessPolicy.ContainerAccess.UNLOADED;
            return WorldInteractions.checkPlaceProtection(
                accessPolicy, dimId, placePos, placeLoaded, placeAccess, supportDto, loaded, access
            ) == null;
        };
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
        return maybeRunAtomicApproach(level, companion, step, targetPos, kind, supportPos, face, ClipContext.Fluid.NONE);
    }

    private static boolean isStandingInsideSolidPlaceTarget(
        ServerLevel level,
        CompanionPlayer companion,
        PlanStepDto step,
        BlockPosDto targetPos
    ) {
        BlockPos mcPos = targetPos.toBlockPos();
        if (!companion.getBoundingBox().intersects(new AABB(mcPos))) {
            return false;
        }
        InteractionHand hand = parseHand(step.hand());
        ItemStack held = companion.getItemInHand(hand != null ? hand : InteractionHand.MAIN_HAND);
        if (held.getItem() instanceof BlockItem bi
            && bi.getBlock().defaultBlockState().getCollisionShape(level, mcPos).isEmpty()) {
            return false;
        }
        return true;
    }

    @Nullable
    TickOutcome maybeRunAtomicApproach(
        ServerLevel level,
        CompanionPlayer companion,
        PlanStepDto step,
        BlockPosDto targetPos,
        TargetReachPolicy.ActionKind kind,
        @Nullable BlockPosDto supportPos,
        @Nullable Direction face,
        @Nullable ClipContext.Fluid fluidMode
    ) {
        return maybeRunAtomicApproachWithBudget(
            level, companion, step, targetPos, kind, supportPos, face, fluidMode, this.sharedTickBudget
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
        @Nullable Direction face,
        @Nullable ClipContext.Fluid fluidMode,
        long currentTick
    ) {
        return maybeRunAtomicApproachWithBudget(
            level, companion, step, targetPos, kind, supportPos, face, fluidMode, tickBudget(currentTick)
        );
    }

    static boolean isReachBudgetExhausted(@Nullable String reason) {
        return "raycast_budget_exhausted".equals(reason)
            || "candidate_budget_exhausted".equals(reason)
            || "reach_recompute_budget_exhausted".equals(reason);
    }

    @Nullable
    private TickOutcome maybeRunAtomicApproachWithBudget(
        ServerLevel level,
        CompanionPlayer companion,
        PlanStepDto step,
        BlockPosDto targetPos,
        TargetReachPolicy.ActionKind kind,
        @Nullable BlockPosDto supportPos,
        @Nullable Direction face,
        @Nullable ClipContext.Fluid fluidMode,
        TargetReachPolicy.TickBudget budget
    ) {
        ClipContext.Fluid effectiveFluid = fluidMode != null ? fluidMode : ClipContext.Fluid.NONE;
        Direction preferredFace = (face == null)
            ? activeDirectHintPreferredFace(targetPos, null, parseHand(step.hand()))
            : null;
        Predicate<BlockPosDto> supportFilter = (kind == TargetReachPolicy.ActionKind.PLACE)
            ? buildPlaceSupportFilter(level, targetPos)
            : null;
        boolean selfObstructed = kind == TargetReachPolicy.ActionKind.PLACE
            && isStandingInsideSolidPlaceTarget(level, companion, step, targetPos);
        BlockAim aim = BlockAim.of(step);
        boolean supported = PathFollower.hasArrivalSupport(level, companion);
        if (supported && !selfObstructed && TargetReachPolicy.resolveLookHitLive(level, companion, kind, targetPos,
            supportPos, face, null, effectiveFluid, supportFilter, aim).reachable()) {
            companion.releaseAutonomousMovement();
            approachAimWaitTicks = 0;
            stepState.atomicRelocateAttempts = 0;
            return null;
        }
        TargetReachPolicy.HitCandidate candidate = selfObstructed || !supported
            ? TargetReachPolicy.HitCandidate.unreachable(targetPos, supportPos, face, targetPos,
                selfObstructed ? "Companion stands inside placement target " + targetPos.key() : "No safe footing yet")
            : TargetReachPolicy.resolveLiveWithPreferredFace(
                level, companion, kind, targetPos, supportPos, face, preferredFace,
                null, effectiveFluid, budget, supportFilter, aim
            );
        if (!candidate.reachable()) {
            if (isReachBudgetExhausted(candidate.failureReason())) {
                return new TickOutcome(StepExecutionStatus.IN_PROGRESS,
                    "Waiting for reach budget on " + targetPos.key());
            }
            this.approachAimWaitTicks = 0;
            // A walkable cell centre cannot expose the outer face below our feet.
            if (kind == TargetReachPolicy.ActionKind.PLACE && !selfObstructed) {
                TickOutcome lean = worldHandler.maybeLeanOutForPlace(level, companion, targetPos, face);
                if (lean != null) return lean;
            }
            if (kind == TargetReachPolicy.ActionKind.CONTAINER
                && (!shouldAutoApproach(step) || "transfer_item".equals(step.type()))) {
                return finishStep(companion, new TickOutcome(StepExecutionStatus.PATH_BLOCKED, candidate.failureReason()));
            }
            wirePathFollower(level, step);
            PathFollower.FollowStatus fs = pathFollower.startOrContinueInteraction(
                level, companion, targetPos, kind, face, null, effectiveFluid, true, accessPolicy, aim
            );
            drainPathFollowerCounters();
            if (fs == PathFollower.FollowStatus.BLOCKED) {
                String reason = pathFollower.getLastReason();
                if (pathFollower.hasUnconfirmedTraversal()) {
                    return finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, reason));
                }
                // A completed search has either exhausted the frontier or its total allowance.
                if (pathFollower.routeSearchExhausted()) {
                    return finishStep(companion, new TickOutcome(StepExecutionStatus.PATH_BLOCKED, reason));
                }
                // A traversal can still fail after a successful search. Bound those retries.
                pathFollower.resetWithAbort(level, companion);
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
            if (fs == PathFollower.FollowStatus.MOVING) {
                return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Approaching " + targetPos.key());
            }
            boolean stillObstructed = kind == TargetReachPolicy.ActionKind.PLACE
                && isStandingInsideSolidPlaceTarget(level, companion, step, targetPos);
            candidate = stillObstructed ? null : pathFollower.getLastHitCandidate();
            if (!stillObstructed && (candidate == null || !candidate.reachable())) {
                candidate = TargetReachPolicy.resolveLiveWithPreferredFace(
                    level, companion, kind, targetPos, supportPos, face, preferredFace,
                    null, effectiveFluid, budget, supportFilter, aim
                );
            }
        }
        if (candidate == null || !candidate.reachable() || candidate.hitVec() == null) {
            if (candidate != null && isReachBudgetExhausted(candidate.failureReason())) {
                return new TickOutcome(StepExecutionStatus.IN_PROGRESS,
                    "Waiting for reach budget on " + targetPos.key());
            }
            stepState.atomicRelocateAttempts++;
            if (stepState.atomicRelocateAttempts >= HarvestLoopPlanner.MAX_RELOCATES_PER_TARGET) {
                return finishStep(companion, new TickOutcome(StepExecutionStatus.PATH_BLOCKED,
                    "Unable to reach " + targetPos.key() + " after "
                        + HarvestLoopPlanner.MAX_RELOCATES_PER_TARGET + " attempts"
                        + (candidate != null && !candidate.failureReason().isBlank() ? ": " + candidate.failureReason() : "")));
            }
            return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Approaching " + targetPos.key());
        }
        companion.releaseAutonomousMovement();
        companion.stepFacingToward(candidate.hitVec(), CompanionPlayer.FacingOwner.AIM);
        TargetReachPolicy.HitCandidate liveLook = TargetReachPolicy.resolveLookHitLive(
            level, companion, kind, targetPos, supportPos, face, null, effectiveFluid, supportFilter, aim
        );
        if (!liveLook.reachable()) {
            this.approachAimWaitTicks++;
            if (this.approachAimWaitTicks == 8 && face == null) {
                this.activeDirectHint = null;
                TargetReachPolicy.HitCandidate alternate = TargetReachPolicy.resolveLiveWithPreferredFace(
                    level, companion, kind, targetPos, supportPos, null, null,
                    null, effectiveFluid, budget, supportFilter, aim
                );
                if (alternate.reachable() && alternate.hitVec() != null) {
                    companion.stepFacingToward(alternate.hitVec(), CompanionPlayer.FacingOwner.AIM);
                }
            }
            if (this.approachAimWaitTicks > 24) {
                this.approachAimWaitTicks = 0;
                return finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                    "Unable to align crosshair on " + targetPos.key() + ": " + liveLook.failureReason()));
            }
            return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Aiming at " + targetPos.key());
        }
        this.approachAimWaitTicks = 0;
        stepState.atomicRelocateAttempts = 0;
        return null;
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
        wirePathFollower(level, step);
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
            pathFollower.resetWithAbort(level, companion);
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

    // --- Static pure helpers (public API preserved for ServerRuntime & tests) ---

    public static List<ConcreteAllocation> resolveConcreteAllocations(
        @Nullable String itemId,
        @Nullable String itemTag,
        @Nullable Map<String, Integer> availableCounts,
        @Nullable Map<String, Set<String>> itemTags,
        int requestedCount
    ) {
        if (availableCounts == null) return List.of();
        return ItemMatcher.resolveConcreteAllocations(itemId, itemTag, availableCounts,
            itemTags == null ? Map.of() : itemTags, requestedCount).stream()
            .map(a -> new ConcreteAllocation(a.getItemId(), a.getCount())).toList();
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
            int remDur = damageable ? Math.max(0, maxDur - stack.getDamageValue())
                : stack.getMaxDamage() > 0 ? Integer.MAX_VALUE : 0;
            boolean usable = !damageable || stack.getDamageValue() < maxDur;
            double speed = targetState != null ? stack.getDestroySpeed(targetState) : 1.0;
            boolean canHarvest = targetState == null || !targetState.requiresCorrectToolForDrops()
                || stack.isCorrectToolForDrops(targetState);
            int unreserved = unreservedCounts == null ? Integer.MAX_VALUE : Math.max(0, unreservedCounts.getOrDefault(id, 0));
            boolean needsSwap = (kind == HarvestLoopPlanner.SlotKind.MAIN_INVENTORY)
                || (targetHotbarOverride >= 0 && slot != targetHotbarOverride);
            boolean reserved = unreserved <= 0 || (needsSwap && unreserved < stack.getCount());
            candidates.add(new HarvestLoopPlanner.ToolCandidate(
                kind, menuSlotIndex, hotbarIndex, id, speed, remDur, maxDur, canHarvest, reserved, usable,
                targetState != null && matchesMiningAction(targetState, stack)
            ));
        }
        return candidates;
    }

    private static boolean matchesMiningAction(BlockState state, ItemStack stack) {
        return (state.is(BlockTags.MINEABLE_WITH_AXE) && stack.canPerformAction(ToolActions.AXE_DIG))
            || (state.is(BlockTags.MINEABLE_WITH_PICKAXE) && stack.canPerformAction(ToolActions.PICKAXE_DIG))
            || (state.is(BlockTags.MINEABLE_WITH_SHOVEL) && stack.canPerformAction(ToolActions.SHOVEL_DIG))
            || (state.is(BlockTags.MINEABLE_WITH_HOE) && stack.canPerformAction(ToolActions.HOE_DIG));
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

    static boolean matchesDropFilter(
        ItemStack stack,
        @Nullable String itemFilter,
        @Nullable String itemTagFilter
    ) {
        if (stack == null || stack.isEmpty()) {
            return false;
        }
        String spec = (itemFilter != null && !itemFilter.isBlank()) ? itemFilter.trim()
            : ((itemTagFilter != null && !itemTagFilter.isBlank()) ? ItemMatcher.asTagSpec(itemTagFilter) : null);
        if (spec == null) {
            return true;
        }
        String id = PacketEvidenceBus.itemIdOf(stack);
        if (ItemMatcher.isTagSpec(spec)) {
            Set<String> tags = new HashSet<>();
            stack.getTags().forEach(tk -> tags.add(tk.location().toString()));
            return ItemMatcher.matches(spec, id, Map.of(id, tags));
        }
        return ItemMatcher.matches(spec, id, Map.of());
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
        double vy = Math.min(radius, 4.0);
        AABB box = new AABB(center, center).inflate(radius, vy, radius);
        List<ItemEntity> candidates = level.getEntitiesOfClass(ItemEntity.class, box, ie -> {
            if (ie.isRemoved() || !ie.isAlive()) return false;
            ItemStack stack = ie.getItem();
            if (stack.isEmpty() || companion.isIgnoringPickup(ie.getUUID())) return false;
            if (skipUuids != null && skipUuids.contains(ie.getUUID())) return false;
            return matchesDropFilter(stack, itemFilter, itemTagFilter);
        });
        Vec3 compPos = companion.position();
        ItemEntity best = null;
        double bestDistance = Double.POSITIVE_INFINITY;
        for (ItemEntity ie : candidates) {
            double distance = ie.position().distanceToSqr(compPos);
            if (distance < bestDistance && hasFreeInventorySpace(companion, ie.getItem())
                && isSafeDropPosition(level, ie.blockPosition())) {
                best = ie;
                bestDistance = distance;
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
        if (fs == PathFollower.FollowStatus.ARRIVED) {
            // The stand position may be safe even when the item itself hangs over the void.
            companion.releaseAutonomousMovement();
            return DropStepKind.BLOCKED;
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

    static String supplyItem(PlanStepDto step) {
        if (step.itemId() != null && !step.itemId().isBlank()) return step.itemId().trim();
        return step.itemTag() == null ? "" : ItemMatcher.asTagSpec(step.itemTag());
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
        return d.contains("reach") || d.contains("far") || d.contains("distance") || d.contains("line of sight") || d.contains("obstructed");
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
            case ISSUED -> StepExecutionStatus.SUCCEEDED;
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
