package io.github.zhangshaozaici.geminiovo.action;

import io.github.zhangshaozaici.geminiovo.companion.CompanionLifecycle;
import io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer;
import io.github.zhangshaozaici.geminiovo.control.UnresolvedDependencyGuard;
import io.github.zhangshaozaici.geminiovo.evidence.OperationJournal;
import io.github.zhangshaozaici.geminiovo.evidence.PacketEvidenceBus;
import io.github.zhangshaozaici.geminiovo.interaction.BlockWriteRunner;
import io.github.zhangshaozaici.geminiovo.interaction.CraftingAndSmelting;
import io.github.zhangshaozaici.geminiovo.interaction.EntityAndSurvivalInteractions;
import io.github.zhangshaozaici.geminiovo.interaction.HarvestLoopPlanner;
import io.github.zhangshaozaici.geminiovo.interaction.MenuSession;
import io.github.zhangshaozaici.geminiovo.interaction.MenuTransfers;
import io.github.zhangshaozaici.geminiovo.interaction.TargetReachPolicy;
import io.github.zhangshaozaici.geminiovo.interaction.WorldInteractions;
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto;
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.EffectsState;
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.EvidenceSource;
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanStepDto;
import io.github.zhangshaozaici.geminiovo.navigation.PathFollower;
import io.github.zhangshaozaici.geminiovo.planning.ItemMatcher;
import io.github.zhangshaozaici.geminiovo.planning.PlanEngine;
import io.github.zhangshaozaici.geminiovo.planning.ReservationLedger;
import io.github.zhangshaozaici.geminiovo.planning.StepExecutionStatus;
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy;
import io.github.zhangshaozaici.geminiovo.storage.CompanionStore;
import net.minecraft.core.Direction;
import net.minecraft.core.BlockPos;
import net.minecraft.network.chat.Component;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.InteractionHand;
import net.minecraft.world.entity.Entity;
import net.minecraft.world.entity.item.ItemEntity;
import net.minecraft.world.food.FoodProperties;
import net.minecraft.world.inventory.AbstractFurnaceMenu;
import net.minecraft.world.inventory.ClickType;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.level.block.state.BlockState;
import net.minecraft.world.level.chunk.LevelChunk;
import net.minecraft.world.phys.Vec3;

import javax.annotation.Nullable;
import java.util.ArrayList;
import java.util.Collection;
import java.util.Comparator;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.UUID;
import java.util.function.BooleanSupplier;
import java.util.function.IntSupplier;

/**
 * Executes a single active PlanStepDto on the Minecraft server thread.
 * Re-checks stop state, protection policy, reach, and live survival conditions before every action
 * and before every container slot click.
 * Never reads PacketEvidenceBus fault switches or fabricates receipt counters.
 */
public final class ActionExecutor {

    public sealed interface ReceiptContinuation {
        PlanStepDto step();
        String opId();
    }

    private record SmeltContinuation(
        PlanStepDto step, String opId, int requested, long waitLimit, int refillAttempts, boolean noFuelWarned
    ) implements ReceiptContinuation {}

    private record TransferContinuation(
        PlanStepDto step, String opId, List<ConcreteAllocation> allocations, int index, int requested
    ) implements ReceiptContinuation {}

    private record SwapContinuation(
        PlanStepDto step, String opId, int targetHotbar, boolean staging,
        @Nullable HarvestLoopPlanner.HarvestSession harvest, @Nullable String connectionId
    ) implements ReceiptContinuation {}

    private record HarvestBreakContinuation(
        PlanStepDto step, String opId, HarvestLoopPlanner.HarvestSession harvest,
        Map<BlockPosDto, String> neighbors
    ) implements ReceiptContinuation {}

    public record TickOutcome(StepExecutionStatus status, String detail, @Nullable String opId,
                              @Nullable ReceiptContinuation suspendedReceipt) {
        public TickOutcome(StepExecutionStatus status, String detail, @Nullable String opId) {
            this(status, detail, opId, null);
        }

        public TickOutcome(StepExecutionStatus status, String detail) {
            this(status, detail, null);
        }
    }

    /**
     * Optional Phase 3 hook for memory, reusable-step, and opportunistic proposal steps.
     */
    @FunctionalInterface
    public interface Stage6StepHandler {
        TickOutcome handle(String jobId, PlanStepDto step, @Nullable ServerPlayer boundOwner, long currentTick);
    }

    private final AccessPolicy accessPolicy;
    private final OperationJournal journal;
    private final PathFollower pathFollower = new PathFollower();
    private final MenuSession menuSession = new MenuSession();

    public record ConcreteAllocation(String itemId, int count) {}

    private enum EquipStepKind {
        READY,
        CONFIRMED_NOW,
        WAITING_SYNC,
        ERROR
    }

    private record EquipStepResult(
        EquipStepKind kind,
        @Nullable TickOutcome outcome,
        @Nullable String opId,
        int targetHotbar,
        boolean staging
    ) {}

    private PacketEvidenceBus evidenceBus;
    @Nullable private ReservationLedger reservationLedger = null;
    private BooleanSupplier isStoppedSupplier = () -> false;
    private IntSupplier remainingBreakBudgetSupplier = () -> 0;
    private IntSupplier remainingPlaceBudgetSupplier = () -> 0;
    @Nullable private Stage6StepHandler stage6StepHandler = null;

    private BlockPosDto openContainerPos = null;
    @Nullable private String openContainerDimension = null;
    private long openContainerMenuGen = 0L;
    static final class StepExecutionState {
        @Nullable String activeJobId = null;
        @Nullable PlanStepDto activeStep = null;
        @Nullable String activeOpId = null;
        @Nullable WorldInteractions.BreakSession activeBreakSession = null;
        long stepDispatchedTick = -1L;
        boolean actionIssued = false;
        long waitStartTick = -1L;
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
        int smeltLastCollectCount = 0;
        List<ConcreteAllocation> pendingAllocations = List.of();
        int pendingAllocationIndex = 0;
        int allocationConfirmedTotal = 0;
        int allocationRequestedTotal = 0;
        boolean allocationsInitialized = false;
        @Nullable String activeResolvedItemId = null;
        int activeResolvedCount = 0;
        boolean sleepConfirmedOnce = false;
        long sleepConfirmedTick = -1L;
        int sleepMaxWaitTicks = 0;
        int lastPathBlocksCleared = 0;
        @Nullable HarvestLoopPlanner.HarvestSession harvestSession = null;
        @Nullable BlockPosDto activeHarvestTargetPos = null;
        boolean harvestScanDone = false;
        @Nullable String harvestDimId = null;
        @Nullable Map<BlockPosDto, String> harvestNeighborSnapshot = null;
        @Nullable String pendingSwapOpId = null;
        @Nullable String pendingSwapConnectionId = null;
        long pendingSwapWaitStartTick = -1L;
        int pendingSwapTargetHotbar = -1;
        boolean pendingSwapIsStaging = false;
        int atomicRelocateAttempts = 0;

        void reset() {
            this.activeJobId = null;
            this.activeStep = null;
            this.activeOpId = null;
            this.activeBreakSession = null;
            this.stepDispatchedTick = -1L;
            this.actionIssued = false;
            this.waitStartTick = -1L;
            this.activeSustainedUse = false;
            this.sustainedUseStartTick = -1L;
            this.activeSustainedUseTargetTicks = 0;
            this.smeltPhase = "load";
            this.activeSmeltPos = null;
            this.expectedSmeltOutputItemId = null;
            this.activeSmeltRequestedCount = 0;
            this.smeltWaitStartTick = -1L;
            this.smeltMaxWaitTicks = 400L;
            this.smeltFuelRefillAttempts = 0;
            this.smeltNoFuelWarned = false;
            this.smeltCollectedTotal = 0;
            this.smeltLastCollectCount = 0;
            resetAllocation();
            this.sleepConfirmedOnce = false;
            this.sleepConfirmedTick = -1L;
            this.sleepMaxWaitTicks = 0;
            this.lastPathBlocksCleared = 0;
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
        }

        void resetComposite() {
            this.harvestSession = null;
            this.activeHarvestTargetPos = null;
            this.harvestScanDone = false;
            this.harvestDimId = null;
            this.harvestNeighborSnapshot = null;
            resetPendingSwap();
            this.atomicRelocateAttempts = 0;
        }

        void resetPendingSwap() {
            this.pendingSwapOpId = null;
            this.pendingSwapConnectionId = null;
            this.pendingSwapWaitStartTick = -1L;
            this.pendingSwapTargetHotbar = -1;
            this.pendingSwapIsStaging = false;
        }
    }

    private final StepExecutionState stepState = new StepExecutionState();
    private int pathBlocksClearedDelta = 0;
    @Nullable private HarvestLoopPlanner.HarvestSummary lastHarvestSummary = null;

    StepExecutionState getStepStateForTest() {
        return stepState;
    }

    public ActionExecutor(
        AccessPolicy accessPolicy,
        OperationJournal journal
    ) {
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

    public void setStage6StepHandler(@Nullable Stage6StepHandler handler) {
        this.stage6StepHandler = handler;
    }

    public void setReservationLedger(@Nullable ReservationLedger reservationLedger) {
        this.reservationLedger = reservationLedger;
    }

    @Nullable
    public HarvestLoopPlanner.HarvestSummary getLastHarvestSummary() {
        return lastHarvestSummary;
    }

    private void resetCompositeState() {
        stepState.resetComposite();
    }

    private void resetPendingSwapState() {
        stepState.resetPendingSwap();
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

    public MenuSession.Snapshot syncMenuSession(@Nullable CompanionPlayer companion, @Nullable ServerLevel level) {
        return menuSession.sync(
            companion,
            level,
            openContainerPos,
            openContainerDimension,
            resolveClusterIfLoaded(level, openContainerPos),
            openContainerMenuGen,
            evidenceBus
        );
    }

    private List<BlockPosDto> resolveClusterIfLoaded(@Nullable ServerLevel level, @Nullable BlockPosDto pos) {
        if (level == null || pos == null) {
            return List.of();
        }
        if (!level.getChunkSource().hasChunk(pos.x() >> 4, pos.z() >> 4)) {
            return List.of(pos);
        }
        return accessPolicy.resolveChestCluster(level, pos);
    }

    private boolean recordOpenContainer(BlockPosDto pos, @Nullable ServerLevel level, CompanionPlayer companion) {
        this.openContainerPos = pos;
        this.openContainerDimension = level != null ? AccessPolicy.dimensionIdOf(level) : null;
        this.openContainerMenuGen = evidenceBus != null ? evidenceBus.getCurrentMenuGeneration() : 0L;
        if (evidenceBus == null || !evidenceBus.matchesOpenMenu(companion.containerMenu, openContainerMenuGen)) {
            clearOpenContainerTracking();
            return false;
        }
        this.menuSession.onExternalMenuOpened(
            this.openContainerPos,
            this.openContainerDimension,
            resolveClusterIfLoaded(level, pos),
            this.openContainerMenuGen
        );
        return true;
    }

    private void clearOpenContainerTracking() {
        this.openContainerPos = null;
        this.openContainerDimension = null;
        this.openContainerMenuGen = 0L;
        this.menuSession.onExternalMenuClosed();
    }

    private boolean isOpenMenuAuthorizedForClick(
        @Nullable ServerLevel level, CompanionPlayer companion, @Nullable BlockPosDto pos, long expectedMenuGen
    ) {
        return pos != null && pos.equals(openContainerPos) && openContainerMenuGen > 0
            && MenuSession.isExternalAccessAuthorized(syncMenuSession(companion, level),
                accessPolicy, level, pos, expectedMenuGen, evidenceBus);
    }

    public static List<ConcreteAllocation> resolveConcreteAllocations(
        @Nullable String itemId,
        @Nullable String itemTag,
        @Nullable Map<String, Integer> availableCounts,
        @Nullable Map<String, Set<String>> itemTags,
        int requestedCount
    ) {
        if (requestedCount <= 0 || availableCounts == null || availableCounts.isEmpty()) {
            return List.of();
        }
        if (itemId != null && !itemId.isBlank()) {
            String exact = itemId.trim();
            int avail = Math.max(0, availableCounts.getOrDefault(exact, 0));
            return avail > 0 ? List.of(new ConcreteAllocation(exact, Math.min(requestedCount, avail))) : List.of();
        }
        if (itemTag == null || itemTag.isBlank()) {
            return List.of();
        }
        String normalizedTag = ItemMatcher.normalizeTag(itemTag);
        if (normalizedTag.isEmpty()) {
            return List.of();
        }
        String tagSpec = "#" + normalizedTag;
        Map<String, Set<String>> tags = itemTags == null ? Map.of() : itemTags;
        List<String> matchingIds = new ArrayList<>();
        for (Map.Entry<String, Integer> entry : availableCounts.entrySet()) {
            String candidateId = entry.getKey();
            int count = entry.getValue() == null ? 0 : entry.getValue();
            if (count > 0 && ItemMatcher.matches(tagSpec, candidateId, tags)) {
                matchingIds.add(candidateId);
            }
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

    public static Map<String, Integer> subtractPendingOutgoing(
        @Nullable Map<String, Integer> availableCounts,
        @Nullable List<CompanionStore.UnresolvedOpRecord> unresolvedRecords
    ) {
        Map<String, Integer> out = new HashMap<>();
        if (availableCounts == null || availableCounts.isEmpty()) {
            return out;
        }
        for (Map.Entry<String, Integer> entry : availableCounts.entrySet()) {
            if (entry.getKey() != null && !entry.getKey().isBlank() && entry.getValue() != null) {
                out.put(entry.getKey(), Math.max(0, entry.getValue()));
            }
        }
        if (unresolvedRecords == null || unresolvedRecords.isEmpty()) {
            return out;
        }
        for (CompanionStore.UnresolvedOpRecord rec : unresolvedRecords) {
            if (rec == null || rec.pendingUnknownCount() <= 0 || rec.itemId() == null || rec.itemId().isBlank()) {
                continue;
            }
            String kind = rec.kind() == null ? "" : rec.kind().toLowerCase(Locale.ROOT);
            boolean outgoing = "put".equals(kind)
                || "drop".equals(kind)
                || "deliver".equals(kind)
                || "eat".equals(kind)
                || "use_item".equals(kind)
                || "smelt_load".equals(kind);
            if (outgoing) {
                out.computeIfPresent(rec.itemId(), (k, v) -> Math.max(0, v - rec.pendingUnknownCount()));
            }
        }
        return out;
    }

    public static int computeConfirmedSmeltCollectDelta(
        @Nullable OperationJournal.OperationRecord op,
        @Nullable String expectedItemId
    ) {
        return computeConfirmedSmeltCollectDelta(op, expectedItemId, Integer.MAX_VALUE);
    }

    public static int computeConfirmedSmeltCollectDelta(
        @Nullable OperationJournal.OperationRecord op,
        @Nullable String expectedItemId,
        int maxCount
    ) {
        if (op == null || op.kind != OperationJournal.OpKind.SMELT_COLLECT
            || !op.settled || op.effects != EffectsState.CONFIRMED
            || op.evidenceSource != EvidenceSource.SERVER_INBOUND_PACKET
            || maxCount <= 0) {
            return 0;
        }
        String targetItem = (expectedItemId != null && !expectedItemId.isBlank())
            ? expectedItemId.trim()
            : (op.expectedOutputItemId != null && !op.expectedOutputItemId.isBlank()
                ? op.expectedOutputItemId.trim() : null);
        if (targetItem == null || "minecraft:air".equals(targetItem)) {
            return 0;
        }
        if (op.expectedOutputItemId != null && !op.expectedOutputItemId.isBlank()
            && !"minecraft:air".equals(op.expectedOutputItemId)
            && !targetItem.equals(op.expectedOutputItemId.trim())) {
            return 0;
        }
        int resultSlotIdx = AbstractFurnaceMenu.RESULT_SLOT;
        PacketEvidenceBus.SlotItemSnapshot baseRes = op.baselineAllSlots.get(resultSlotIdx);
        PacketEvidenceBus.SlotItemSnapshot obsRes = op.observedAllSlots.get(resultSlotIdx);
        if (baseRes == null || obsRes == null) {
            return 0;
        }
        int baseResCount = targetItem.equals(baseRes.itemId()) ? Math.max(0, baseRes.count()) : 0;
        int obsResCount = targetItem.equals(obsRes.itemId()) ? Math.max(0, obsRes.count()) : 0;
        int furnaceDrop = Math.max(0, baseResCount - obsResCount);
        if (furnaceDrop <= 0) {
            return 0;
        }
        int playerStart = op.containerSlotCount > 0 ? op.containerSlotCount : AbstractFurnaceMenu.SLOT_COUNT;
        int playerGain = 0;
        for (Map.Entry<Integer, PacketEvidenceBus.SlotItemSnapshot> entry : op.observedAllSlots.entrySet()) {
            int slot = entry.getKey();
            if (slot < playerStart) continue;
            PacketEvidenceBus.SlotItemSnapshot obs = entry.getValue();
            PacketEvidenceBus.SlotItemSnapshot base = op.baselineAllSlots.get(slot);
            int obsCnt = (obs != null && targetItem.equals(obs.itemId())) ? Math.max(0, obs.count()) : 0;
            int baseCnt = (base != null && targetItem.equals(base.itemId())) ? Math.max(0, base.count()) : 0;
            if (obsCnt > baseCnt) {
                playerGain += (obsCnt - baseCnt);
            }
        }
        if (playerGain <= 0) {
            return 0;
        }
        int confirmed = Math.min(furnaceDrop, playerGain);
        if (op.expectedOutputCount > 0) {
            confirmed = Math.min(confirmed, op.expectedOutputCount);
        }
        return Math.min(confirmed, maxCount);
    }

    private Map<String, Integer> computeAvailableCountsForJob(Map<String, Integer> rawInventoryCounts) {
        Map<String, Integer> avail = (reservationLedger != null)
            ? reservationLedger.availableForJob(stepState.activeJobId != null ? stepState.activeJobId : "__executor__", rawInventoryCounts)
            : new HashMap<>(rawInventoryCounts);
        return subtractPendingOutgoing(avail, journal != null ? journal.exportLiveBlockedUnresolvedRecords() : List.of());
    }

    private void resetAllocationState() {
        stepState.resetAllocation();
    }

    private static void collectCountsAndTags(
        Collection<ItemStack> stacks,
        Map<String, Integer> counts,
        Map<String, Set<String>> itemTags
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

    private static int sumAllocations(List<ConcreteAllocation> allocs) {
        int total = 0;
        for (ConcreteAllocation a : allocs) {
            total += Math.max(0, a.count());
        }
        return total;
    }

    private static String itemLabel(PlanStepDto step) {
        if (step.itemId() != null && !step.itemId().isBlank()) return step.itemId().trim();
        if (step.itemTag() != null && !step.itemTag().isBlank()) return step.itemTag().trim();
        return "item";
    }

    private static boolean outputMatchesExpected(@Nullable String observedItemId, @Nullable String expectedItemId) {
        if (expectedItemId == null || expectedItemId.isBlank() || "minecraft:air".equals(expectedItemId.trim())) {
            return true;
        }
        return observedItemId != null && expectedItemId.trim().equals(observedItemId.trim());
    }

    public UnresolvedDependencyGuard.CheckMode executionMode(
        String jobId, PlanStepDto step, @Nullable CompanionPlayer companion
    ) {
        if ("menu_click".equals(step.type()) && companion != null && companion.containerMenu != null
            && companion.containerMenu != companion.inventoryMenu && evidenceBus != null) {
            ItemStack carried = companion.containerMenu.getCarried();
            long generation = evidenceBus.getCurrentMenuGeneration();
            if (!carried.isEmpty() && openContainerMenuGen == generation
                && journal.ownsConfirmedCursor(jobId, companion.containerMenu.containerId, generation,
                    PacketEvidenceBus.itemIdOf(carried), carried.getCount())) {
                return UnresolvedDependencyGuard.CheckMode.CONTINUE_CONFIRMED_CURSOR;
            }
        }
        return UnresolvedDependencyGuard.CheckMode.BEFORE_EXECUTE;
    }

    private boolean maySpend(CompanionPlayer companion, ItemStack stack, int required) {
        if (stack.isEmpty() || required <= 0) return true;
        String item = PacketEvidenceBus.itemIdOf(stack);
        int stock = CompanionLifecycle.countInventoryItem(companion, item);
        // Delivery reservations only cover the main inventory. An offhand copy
        // cannot replace stock promised to another job.
        if (stack == companion.getOffhandItem()) stock += stack.getCount();
        return computeAvailableCountsForJob(Map.of(item, stock)).getOrDefault(item, 0) >= required;
    }

    private boolean maySpendThroughClick(CompanionPlayer companion, int slotIndex, int button, ClickType type) {
        var menu = companion.containerMenu;
        var slot = menu.getSlot(slotIndex);
        if (MenuTransfers.isPlayerInventorySlot(slot, companion)) {
            ItemStack stack = slot.getItem();
            int spend = switch (type) {
                case THROW -> button == 0 ? 1 : stack.getCount();
                case PICKUP -> button == 1 && menu.getCarried().isEmpty() ? (stack.getCount() + 1) / 2 : stack.getCount();
                default -> stack.getCount();
            };
            if (!maySpend(companion, stack, spend)) return false;
        }
        if (type == ClickType.SWAP && ((button >= 0 && button < 9) || button == 40)) {
            ItemStack swapped = companion.getInventory().getItem(button);
            if (!maySpend(companion, swapped, swapped.getCount())) return false;
        }
        if (type == ClickType.PICKUP_ALL && !menu.getCarried().isEmpty()) {
            ItemStack cursor = menu.getCarried();
            int possible = CompanionLifecycle.countInventoryItem(companion, PacketEvidenceBus.itemIdOf(cursor));
            if (!maySpend(companion, cursor, Math.min(possible, cursor.getMaxStackSize() - cursor.getCount()))) return false;
        }
        return true;
    }

    private TickOutcome checkUnresolvedGuardOnly(ServerLevel level, CompanionPlayer companion, PlanStepDto step) {
        UnresolvedDependencyGuard.GuardResult guard = UnresolvedDependencyGuard.checkSingleStep(
            step,
            stepState.activeJobId,
            level,
            accessPolicy,
            companion,
            openContainerPos,
            journal.getAllUnresolvedFootprints(),
            executionMode(stepState.activeJobId, step, companion),
            false
        );
        if (!guard.allowed()) {
            clearStep(companion);
            return new TickOutcome(StepExecutionStatus.UNKNOWN_EFFECTS, guard.reason(), null);
        }
        return null;
    }

    private TickOutcome checkPreWriteGuard(ServerLevel level, CompanionPlayer companion, PlanStepDto step) {
        TickOutcome unresolved = checkUnresolvedGuardOnly(level, companion, step);
        if (unresolved != null) {
            return unresolved;
        }
        if (switch (step.type()) {
            case "place_block", "use_block", "use_item", "use_entity" -> true;
            default -> false;
        }) {
            InteractionHand hand = parseHand(step.hand());
            if (hand != null) {
                ItemStack held = companion.getItemInHand(hand);
                // A placement spends one block. Other interactions can consume an entire modded stack.
                int possible = switch (step.type()) {
                    case "place_block" -> 1;
                    case "use_block" -> held.getItem() instanceof net.minecraft.world.item.BlockItem ? 1 : held.getCount();
                    default -> held.getCount();
                };
                if (!maySpend(companion, held, possible)) {
                    clearStep(companion);
                    return new TickOutcome(StepExecutionStatus.INSUFFICIENT_STOCK, "Held item is reserved or pending");
                }
            }
        }
        return null;
    }

    @Nullable
    public BlockPosDto getOpenContainerPos() {
        return openContainerPos;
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

    public void startStep(String jobId, PlanStepDto step, long currentTick) {
        stepState.reset();
        stepState.activeJobId = jobId;
        stepState.activeStep = step;
        stepState.stepDispatchedTick = currentTick;
        if (step != null && "harvest_blocks".equals(step.type())) {
            this.lastHarvestSummary = null;
        }
        this.pathFollower.reset();
        this.pathFollower.configureWriteContext(journal, jobId, step != null ? step.id() : null, isStoppedSupplier, remainingBreakBudgetSupplier);
    }

    private TickOutcome finishStep(CompanionPlayer companion, TickOutcome outcome) {
        clearStep(companion);
        return outcome;
    }

    private TickOutcome denyMenuAccess(CompanionPlayer companion, String detail) {
        if (openContainerPos != null) closeOpenContainer(companion);
        return finishStep(companion, new TickOutcome(StepExecutionStatus.PROTECTION_DENIED, detail));
    }

    public void clearStep(@Nullable CompanionPlayer companion) {
        if (stepState.harvestSession != null) {
            this.lastHarvestSummary = stepState.harvestSession.summary();
        }
        WorldInteractions.BreakSession breakToAbort = stepState.activeBreakSession;
        boolean stopUse = stepState.activeSustainedUse;
        stepState.reset();
        if (companion != null) {
            this.pathFollower.resetWithAbort(companion.serverLevel(), companion);
        } else {
            this.pathFollower.reset();
        }
        this.pathFollower.configureWriteContext(null, null, null, null, null);
        if (companion != null) {
            if (stopUse && companion.isUsingItem()) {
                companion.stopUsingItem();
            }
            if (breakToAbort != null) {
                BlockWriteRunner.abortBreak(companion.serverLevel(), companion, breakToAbort, null, null, true, 0L, "");
            }
            companion.clearMovementIntent();
        }
    }

    public void closeOpenContainer(@Nullable CompanionPlayer companion) {
        if (companion != null && companion.containerMenu != companion.inventoryMenu) {
            companion.closeContainer();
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
        if (stepState.activeStep == null) {
            return new TickOutcome(StepExecutionStatus.IDLE, "");
        }
        PlanStepDto step = stepState.activeStep;
        return switch (step.type()) {
            case "look_at" -> executeLookAt(companion, step);
            case "move_to" -> executeMoveTo(level, companion, step);
            case "follow" -> executeFollow(level, companion, boundOwner, step);
            case "open_container" -> executeOpenContainer(level, companion, step);
            case "close_container" -> executeCloseContainer(level, companion, step);
            case "transfer_item" -> executeTransferItem(level, companion, step, currentTick);
            case "menu_click" -> executeMenuClick(level, companion, step, currentTick);
            case "break_block" -> executeBreakBlock(level, companion, step, currentTick);
            case "place_block" -> executePlaceBlock(level, companion, step, currentTick);
            case "use_block" -> executeUseBlock(level, companion, step, currentTick);
            case "select_hotbar" -> executeSelectHotbar(level, companion, step);
            case "equip_item" -> executeEquipItem(level, companion, step, currentTick);
            case "harvest_blocks" -> executeHarvestBlocks(level, companion, step, currentTick);
            case "use_item" -> executeUseItem(level, companion, step, currentTick);
            case "craft" -> executeCraft(level, companion, step, currentTick);
            case "smelt" -> executeSmelt(level, companion, step, currentTick);
            case "eat" -> executeEat(level, companion, step, currentTick);
            case "attack_entity" -> executeAttackEntity(level, companion, boundOwner, step, currentTick);
            case "use_entity" -> executeUseEntity(level, companion, step, currentTick);
            case "sleep" -> executeSleep(level, companion, step, currentTick);
            case "mount_entity" -> executeMountEntity(level, companion, step, currentTick);
            case "dismount" -> executeDismount(level, companion, step, currentTick);
            case "save_memory", "forget_memory", "save_reusable_step", "propose_opportunistic" ->
                executeStage6Delegated(companion, boundOwner, step, currentTick);
            case "drop_item" -> executeDropItem(level, companion, step, currentTick);
            case "deliver_to_owner" -> executeDeliverToOwner(level, companion, boundOwner, step, currentTick);
            case "say" -> executeSay(server, companion, step);
            default -> new TickOutcome(StepExecutionStatus.FAILED, "Unknown action type: " + step.type());
        };
    }

    private TickOutcome executeLookAt(CompanionPlayer companion, PlanStepDto step) {
        BlockPosDto target = step.targetPos();
        if (target == null) {
            return new TickOutcome(StepExecutionStatus.FAILED, "look_at requires target");
        }
        Vec3 targetVec = new Vec3(target.x() + 0.5, target.y() + 0.5, target.z() + 0.5);
        companion.stepFacingToward(targetVec, CompanionPlayer.FacingOwner.AIM);
        if (!companion.isFacingWithin(targetVec, CompanionPlayer.FACING_SNAP_DEG)) {
            return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Turning toward " + target.key());
        }
        clearStep(companion);
        return new TickOutcome(StepExecutionStatus.SUCCEEDED, "Looked at " + target.key());
    }

    private TickOutcome executeMoveTo(ServerLevel level, CompanionPlayer companion, PlanStepDto step) {
        BlockPosDto target = step.targetPos();
        if (target == null) {
            return new TickOutcome(StepExecutionStatus.FAILED, "move_to requires target");
        }
        double range = step.range() != null ? step.range() : 2.2;
        boolean sprint = Boolean.TRUE.equals(step.sprint());
        boolean allowClear = Boolean.TRUE.equals(step.allowClear());
        int breakBudget = allowClear ? remainingBreakBudgetSupplier.getAsInt() : 0;
        pathFollower.configureWriteContext(
            journal, stepState.activeJobId, step.id(), isStoppedSupplier, remainingBreakBudgetSupplier
        );
        PathFollower.FollowStatus fs = pathFollower.startOrContinue(
            level, companion, target, range, sprint, accessPolicy, allowClear, breakBudget
        );
        if (journal == null) {
            int clearedNow = pathFollower.getUnjournaledBlocksCleared();
            if (clearedNow > stepState.lastPathBlocksCleared) {
                pathBlocksClearedDelta += (clearedNow - stepState.lastPathBlocksCleared);
                stepState.lastPathBlocksCleared = clearedNow;
            }
        }
        if (fs == PathFollower.FollowStatus.ARRIVED) {
            clearStep(companion);
            return new TickOutcome(StepExecutionStatus.SUCCEEDED, "Arrived near " + target.key());
        }
        if (fs == PathFollower.FollowStatus.BLOCKED) {
            String reason = pathFollower.getLastReason();
            clearStep(companion);
            return new TickOutcome(StepExecutionStatus.PATH_BLOCKED, reason);
        }
        return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Moving to " + target.key());
    }

    private TickOutcome executeFollow(ServerLevel level, CompanionPlayer companion, @Nullable ServerPlayer owner, PlanStepDto step) {
        if (owner == null || owner.isRemoved()) {
            clearStep(companion);
            return new TickOutcome(StepExecutionStatus.FAILED, "Bound owner is not present in world");
        }
        BlockPosDto ownerPos = BlockPosDto.from(owner.blockPosition());
        double range = step.range() != null ? step.range() : 2.5;
        boolean sprint = Boolean.TRUE.equals(step.sprint());
        pathFollower.configureWriteContext(
            journal, stepState.activeJobId, step.id(), isStoppedSupplier, remainingBreakBudgetSupplier
        );
        PathFollower.FollowStatus fs = pathFollower.startOrContinue(level, companion, ownerPos, range, sprint);
        if (fs == PathFollower.FollowStatus.ARRIVED) {
            clearStep(companion);
            return new TickOutcome(StepExecutionStatus.SUCCEEDED, "Reached bound owner");
        }
        if (fs == PathFollower.FollowStatus.BLOCKED) {
            String reason = pathFollower.getLastReason();
            clearStep(companion);
            return new TickOutcome(StepExecutionStatus.PATH_BLOCKED, reason);
        }
        return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Following bound owner");
    }

    private TickOutcome executeOpenContainer(ServerLevel level, CompanionPlayer companion, PlanStepDto step) {
        BlockPosDto pos = step.targetPos();
        if (pos == null) {
            clearStep(companion);
            return new TickOutcome(StepExecutionStatus.FAILED, "open_container requires pos");
        }
        TickOutcome blocked = checkPreWriteGuard(level, companion, step);
        if (blocked != null) {
            return blocked;
        }
        // Re-check AccessPolicy right before opening!
        AccessPolicy.ContainerAccess access = accessPolicy.checkContainerAccess(level, pos);
        if (access != AccessPolicy.ContainerAccess.ALLOWED) {
            closeOpenContainer(companion);
            clearStep(companion);
            return new TickOutcome(StepExecutionStatus.PROTECTION_DENIED,
                "Container at " + pos.key() + " denied by protection (" + access.wire() + ")");
        }
        MenuTransfers.OpenResult openRes = MenuTransfers.openContainer(
            level, companion, pos, evidenceBus,
            "open_container:" + (stepState.activeJobId != null ? stepState.activeJobId : "none") + ":" + step.id()
        );
        if (!openRes.ok()) {
            clearStep(companion);
            return new TickOutcome(StepExecutionStatus.FAILED, openRes.detail());
        }
        if (!recordOpenContainer(pos, level, companion)) {
            closeOpenContainer(companion);
            clearStep(companion);
            return new TickOutcome(StepExecutionStatus.FAILED, "No matching container open packet");
        }
        clearStep(companion);
        return new TickOutcome(StepExecutionStatus.SUCCEEDED, "Opened container at " + pos.key());
    }

    private TickOutcome executeCloseContainer(ServerLevel level, CompanionPlayer companion, PlanStepDto step) {
        TickOutcome blocked = checkPreWriteGuard(level, companion, step);
        if (blocked != null) {
            return blocked;
        }
        closeOpenContainer(companion);
        clearStep(companion);
        return new TickOutcome(StepExecutionStatus.SUCCEEDED, "Closed container");
    }

    private TickOutcome executeTransferItem(
        ServerLevel level,
        CompanionPlayer companion,
        PlanStepDto step,
        long currentTick
    ) {
        BlockPosDto resolvedPos = step.targetPos() != null ? step.targetPos() : openContainerPos;
        if (resolvedPos == null && stepState.actionIssued && stepState.activeOpId != null && journal != null) {
            OperationJournal.OperationRecord activeOp = journal.getOperation(stepState.activeOpId);
            if (activeOp != null) {
                resolvedPos = activeOp.containerPos;
            }
        }
        BlockPosDto pos = resolvedPos;
        int requestedCount = step.count() != null ? step.count() : 1;
        boolean allowPartial = PlanEngine.shouldAllowPartial(step);
        String dir = step.direction() != null ? step.direction().trim().toLowerCase() : "take";
        if (!"take".equals(dir) && !"put".equals(dir)) {
            clearStep(companion);
            return new TickOutcome(StepExecutionStatus.FAILED,
                "Invalid transfer_item direction '" + step.direction() + "'; expected 'take' or 'put'");
        }
        String label = itemLabel(step);
        long expectedMenuGen = step.expectedMenuGen() != null ? step.expectedMenuGen() : 0L;
        boolean confirmAmbiguous = Boolean.TRUE.equals(step.confirmAmbiguous());
        OperationJournal.OpKind opKind = "put".equals(dir) ? OperationJournal.OpKind.PUT : OperationJournal.OpKind.TAKE;

        // Re-verify unresolved guard and AccessPolicy BEFORE any side effect or click!
        if (!stepState.actionIssued) {
            if (pos == null) {
                clearStep(companion);
                return new TickOutcome(StepExecutionStatus.FAILED, "transfer_item has no target container pos");
            }
            TickOutcome blocked = checkPreWriteGuard(level, companion, step);
            if (blocked != null) {
                return blocked;
            }
            AccessPolicy.ContainerAccess access = accessPolicy.checkContainerAccess(level, pos);
            if (access != AccessPolicy.ContainerAccess.ALLOWED) {
                closeOpenContainer(companion);
                clearStep(companion);
                return new TickOutcome(StepExecutionStatus.PROTECTION_DENIED,
                    "Container at " + pos.key() + " became protected before transfer");
            }
            if (companion.containerMenu == companion.inventoryMenu || openContainerPos == null || !openContainerPos.equals(pos)) {
                MenuTransfers.OpenResult openRes = MenuTransfers.openContainer(
                    level, companion, pos, evidenceBus,
                    "open_container:" + (stepState.activeJobId != null ? stepState.activeJobId : "none") + ":" + step.id()
                );
                if (!openRes.ok()) {
                    clearStep(companion);
                    return new TickOutcome(StepExecutionStatus.FAILED, openRes.detail());
                }
                recordOpenContainer(pos, level, companion);
            }
            if (!isOpenMenuAuthorizedForClick(level, companion, pos, 0L)) {
                closeOpenContainer(companion);
                clearStep(companion);
                return new TickOutcome(StepExecutionStatus.PROTECTION_DENIED,
                    "Open container at " + pos.key() + " is not authorized for transfer");
            }

            long currentMenuGen = evidenceBus != null ? evidenceBus.getCurrentMenuGeneration() : 0L;
            if (!MenuTransfers.isStandardSafeStorageMenu(companion.containerMenu)) {
                boolean scopedConfirm = confirmAmbiguous && expectedMenuGen > 0L && expectedMenuGen == currentMenuGen;
                if (expectedMenuGen > 0L && expectedMenuGen != currentMenuGen) {
                    clearStep(companion);
                    return new TickOutcome(StepExecutionStatus.FAILED,
                        "Menu generation mismatch (expected=" + expectedMenuGen + ", current=" + currentMenuGen + ")");
                }
                if (!scopedConfirm) {
                    clearStep(companion);
                    return new TickOutcome(StepExecutionStatus.AMBIGUOUS_SLOT,
                        "Ambiguous non-storage menu " + companion.containerMenu.getClass().getName()
                            + " blocked transfer_item (confirm_ambiguous=true with matching expected_menu_gen required)");
                }
            }

            if (!stepState.allocationsInitialized) {
                stepState.allocationRequestedTotal = requestedCount;
                stepState.allocationConfirmedTotal = 0;
                stepState.pendingAllocationIndex = 0;
                stepState.allocationsInitialized = true;
                boolean exactItemSpecified = step.itemId() != null && !step.itemId().isBlank();
                if (exactItemSpecified && opKind == OperationJournal.OpKind.TAKE && allowPartial) {
                    stepState.pendingAllocations = List.of(new ConcreteAllocation(step.itemId().trim(), requestedCount));
                } else {
                    Map<String, Integer> sourceCounts = new HashMap<>();
                    Map<String, Set<String>> sourceTags = new HashMap<>();
                    if (opKind == OperationJournal.OpKind.TAKE) {
                        int containerSlots = MenuTransfers.computeContainerSlotCount(companion.containerMenu);
                        List<ItemStack> containerStacks = new ArrayList<>(containerSlots);
                        for (int i = 0; i < Math.min(containerSlots, companion.containerMenu.slots.size()); i++) {
                            containerStacks.add(companion.containerMenu.slots.get(i).getItem());
                        }
                        collectCountsAndTags(containerStacks, sourceCounts, sourceTags);
                    } else {
                        collectCountsAndTags(companion.getInventory().items, sourceCounts, sourceTags);
                        sourceCounts = computeAvailableCountsForJob(sourceCounts);
                    }
                    stepState.pendingAllocations = resolveConcreteAllocations(
                        step.itemId(), step.itemTag(), sourceCounts, sourceTags, requestedCount
                    );
                    if (stepState.pendingAllocations.isEmpty()) {
                        clearStep(companion);
                        if (opKind == OperationJournal.OpKind.TAKE && allowPartial) {
                            return new TickOutcome(StepExecutionStatus.SUCCEEDED,
                                "0 matching " + label + "; partial transfer allowed");
                        }
                        return new TickOutcome(StepExecutionStatus.INSUFFICIENT_STOCK,
                            opKind == OperationJournal.OpKind.TAKE
                                ? "Container has 0 matching " + label
                                : "Companion has 0 unreserved " + label + " to put");
                    }
                    int totalAvailable = sumAllocations(stepState.pendingAllocations);
                    if (!allowPartial && totalAvailable < requestedCount) {
                        clearStep(companion);
                        return new TickOutcome(StepExecutionStatus.INSUFFICIENT_STOCK,
                            opKind == OperationJournal.OpKind.TAKE
                                ? "Container has only " + totalAvailable + "/" + requestedCount + " " + label + " to take"
                                : "Only " + totalAvailable + "/" + requestedCount + " unreserved " + label + " available to put");
                    }
                }
            }

            if (stepState.pendingAllocationIndex >= stepState.pendingAllocations.size()) {
                int movedTotal = stepState.allocationConfirmedTotal;
                int reqTotal = stepState.allocationRequestedTotal;
                clearStep(companion);
                if (!allowPartial && movedTotal < reqTotal) {
                    return new TickOutcome(StepExecutionStatus.INSUFFICIENT_STOCK,
                        "Confirmed only " + movedTotal + "/" + reqTotal + " " + label);
                }
                return new TickOutcome(StepExecutionStatus.SUCCEEDED,
                    "Confirmed " + movedTotal + " " + label + " via inbound sync");
            }

            ConcreteAllocation alloc = stepState.pendingAllocations.get(stepState.pendingAllocationIndex);
            stepState.activeResolvedItemId = alloc.itemId();
            stepState.activeResolvedCount = alloc.count();
            String itemId = alloc.itemId();
            int allocCount = alloc.count();

            // 1. Register baseline BEFORE clicking (so synchronous inbound packets reconcile accurately!)
            MenuTransfers.BaselineSnapshot base = MenuTransfers.captureBaseline(companion, itemId);
            List<BlockPosDto> cluster = accessPolicy.resolveChestCluster(level, pos);
            String dimId = level.dimension().location().toString();
            OperationJournal.OperationRecord op = journal.beginTransferOp(
                stepState.activeJobId,
                step.id(),
                opKind,
                pos,
                base.containerId(),
                base.containerSlotCount(),
                itemId,
                allocCount,
                allowPartial,
                currentTick,
                base.totalContainerItemCount(),
                base.totalCompanionItemCount(),
                base.carriedCount(),
                base.menuSlotCounts(),
                base.playerSlotCounts(),
                dimId,
                cluster,
                currentMenuGen
            );
            op.priorAllocationCount = stepState.allocationConfirmedTotal;
            stepState.activeOpId = op.opId;
            stepState.actionIssued = true;
            stepState.waitStartTick = currentTick;

            // 2. Mark click intent before clicking so sync packets emitted inside broadcastChanges match op!
            journal.markTransferClickIssued(op.opId, false);

            // 3. Issue genuine Minecraft container clicks with per-click liveness and protection re-checks
            BooleanSupplier canContinueClick = () -> !isStoppedSupplier.getAsBoolean()
                && companion.isAlive()
                && !companion.isRemoved()
                && companion.containerMenu != companion.inventoryMenu
                && isOpenMenuAuthorizedForClick(level, companion, pos, 0L);

            MenuTransfers.ClickExecutionResult clickRes = (opKind == OperationJournal.OpKind.TAKE)
                ? MenuTransfers.executeTake(companion, itemId, allocCount, expectedMenuGen, currentMenuGen, confirmAmbiguous, canContinueClick)
                : MenuTransfers.executePut(companion, itemId, allocCount, expectedMenuGen, currentMenuGen, confirmAmbiguous, canContinueClick);

            if (clickRes.ambiguousSlot()) {
                journal.cancelOpBeforeClick(op.opId, currentTick, clickRes.detail());
                clearStep(companion);
                return new TickOutcome(StepExecutionStatus.AMBIGUOUS_SLOT, clickRes.detail(), null);
            }
            if (clickRes.abortedBeforeClick()) {
                String opId = op.opId;
                journal.cancelOpBeforeClick(opId, currentTick, clickRes.detail());
                boolean protectionDenied = !isOpenMenuAuthorizedForClick(level, companion, pos, 0L);
                if (protectionDenied) {
                    closeOpenContainer(companion);
                }
                clearStep(companion);
                return new TickOutcome(
                    protectionDenied ? StepExecutionStatus.PROTECTION_DENIED : StepExecutionStatus.FAILED,
                    clickRes.detail(),
                    opId
                );
            }

            if (clickRes.abortedMidTransfer()) {
                // Real mutation from an earlier click must still be reconciled by inbound sync packets
                journal.markTransferClickIssued(op.opId, true);
            } else if (!clickRes.clicked() || !clickRes.anyMoved()) {
                journal.markTransferNothingAvailable(op.opId, currentTick);
                stepState.pendingAllocationIndex++;
                if (stepState.pendingAllocationIndex < stepState.pendingAllocations.size()) {
                    stepState.activeOpId = null;
                    stepState.actionIssued = false;
                    stepState.waitStartTick = -1L;
                    return new TickOutcome(StepExecutionStatus.IN_PROGRESS,
                        "0 moved for " + itemId + "; continuing next resolved item");
                }
                int movedTotal = stepState.allocationConfirmedTotal;
                int reqTotal = stepState.allocationRequestedTotal;
                clearStep(companion);
                if (allowPartial && (movedTotal > 0 || opKind == OperationJournal.OpKind.TAKE)) {
                    return new TickOutcome(StepExecutionStatus.SUCCEEDED,
                        movedTotal > 0 ? "Confirmed " + movedTotal + " " + label + " via inbound sync" : "0 available; partial transfer allowed");
                }
                return new TickOutcome(StepExecutionStatus.INSUFFICIENT_STOCK,
                    movedTotal > 0 ? "Confirmed only " + movedTotal + "/" + reqTotal + " " + label : clickRes.detail());
            } else {
                // Record that server state changed; if sync wasn't delivered yet (held/dropped), effects stays UNKNOWN
                journal.markTransferClickIssued(op.opId, true);
            }
        }

        // Evaluate OperationJournal reconciliation status on this and subsequent ticks
        OperationJournal.OperationRecord op = journal.getOperation(stepState.activeOpId);
        if (op == null) {
            clearStep(companion);
            return new TickOutcome(StepExecutionStatus.FAILED, "Operation record missing");
        }

        if (op.settled && op.effects == EffectsState.CONFIRMED) {
            int moved = (op.kind == OperationJournal.OpKind.PUT) ? op.putCount : op.takenCount;
            stepState.allocationConfirmedTotal += moved;
            stepState.pendingAllocationIndex++;
            if (stepState.pendingAllocationIndex < stepState.pendingAllocations.size()) {
                stepState.activeOpId = null;
                stepState.actionIssued = false;
                stepState.waitStartTick = -1L;
                return new TickOutcome(StepExecutionStatus.IN_PROGRESS,
                    "Confirmed " + moved + " " + stepState.activeResolvedItemId + "; continuing transfer for " + label, op.opId);
            }
            int movedTotal = stepState.allocationConfirmedTotal;
            int reqTotal = stepState.allocationRequestedTotal;
            String opId = op.opId;
            clearStep(companion);
            if (!allowPartial && movedTotal < reqTotal) {
                return new TickOutcome(StepExecutionStatus.INSUFFICIENT_STOCK,
                    "Confirmed only " + movedTotal + "/" + reqTotal + " " + label, opId);
            }
            return new TickOutcome(StepExecutionStatus.SUCCEEDED,
                "Confirmed " + movedTotal + " " + label + " via inbound sync", opId);
        }

        if (op.evidenceSource == EvidenceSource.AMBIGUOUS && currentTick > op.lastEvidenceTick) {
            journal.markOpExpired(op.opId, currentTick, op.detail);
            return suspendMenuReceipt(companion, op.detail);
        }
        if (currentTick - stepState.waitStartTick >= 30) {
            journal.markOpMissingTimeout(op.opId, currentTick, "Timed out waiting for server inbound container sync packet");
            return suspendMenuReceipt(companion, "Missing inbound container sync packet; effects remain unknown");
        }

        return new TickOutcome(StepExecutionStatus.WAITING_SYNC, "Awaiting inbound container sync packet");
    }

    private TickOutcome executeMenuClick(
        ServerLevel level,
        CompanionPlayer companion,
        PlanStepDto step,
        long currentTick
    ) {
        if (!stepState.actionIssued) {
            TickOutcome blocked = checkPreWriteGuard(level, companion, step);
            if (blocked != null) {
                return blocked;
            }
            if (isStoppedSupplier.getAsBoolean()) {
                clearStep(companion);
                return new TickOutcome(StepExecutionStatus.FAILED, "Stopped before menu_click");
            }
            if (step.slotIndex() == null) {
                clearStep(companion);
                return new TickOutcome(StepExecutionStatus.FAILED, "menu_click requires slot_index");
            }
            int slotIndex = step.slotIndex();
            int button = step.button() != null ? step.button() : 0;
            ClickType clickType;
            try {
                clickType = step.clickType() == null
                    ? ClickType.PICKUP
                    : ClickType.valueOf(step.clickType().trim().toUpperCase(Locale.ROOT));
            } catch (IllegalArgumentException e) {
                clearStep(companion);
                return new TickOutcome(StepExecutionStatus.FAILED, "Invalid menu_click click_type: " + step.clickType());
            }
            long expectedMenuGen = step.expectedMenuGen() != null ? step.expectedMenuGen() : 0L;
            long currentMenuGen = evidenceBus != null ? evidenceBus.getCurrentMenuGeneration() : 0L;
            boolean confirmAmbiguous = Boolean.TRUE.equals(step.confirmAmbiguous());
            String rawOrigin = step.menuOrigin();
            String normOrigin = null;
            if (rawOrigin != null) {
                if (rawOrigin.isBlank()) {
                    clearStep(companion);
                    return new TickOutcome(StepExecutionStatus.FAILED, "menu_click menu_origin must not be blank");
                }
                normOrigin = rawOrigin.trim().toLowerCase(Locale.ROOT);
                if (!"self".equals(normOrigin) && !"external".equals(normOrigin)) {
                    clearStep(companion);
                    return new TickOutcome(StepExecutionStatus.FAILED, "Invalid menu_click menu_origin: " + rawOrigin);
                }
            }

            if ("self".equals(normOrigin)) {
                if (expectedMenuGen > 0L) {
                    clearStep(companion);
                    return new TickOutcome(StepExecutionStatus.FAILED,
                        "Self inventory SWAP must not specify positive expected_menu_gen");
                }
                if (step.targetPos() != null) {
                    clearStep(companion);
                    return new TickOutcome(StepExecutionStatus.FAILED,
                        "Self inventory SWAP must not specify target pos");
                }
                MenuSession.Snapshot selfSession = syncMenuSession(companion, level);
                MenuTransfers.MenuClickGateResult selfGate = MenuTransfers.checkSelfSwapGate(
                    companion, selfSession, normOrigin, step.selfViewId(), slotIndex, button, clickType
                );
                if (!selfGate.allowed()) {
                    clearStep(companion);
                    return new TickOutcome(StepExecutionStatus.FAILED, selfGate.detail(), null);
                }
                String conflictOpId = findConflictingSelfSwapOpId(slotIndex, button);
                if (conflictOpId != null) {
                    clearStep(companion);
                    return new TickOutcome(StepExecutionStatus.UNKNOWN_EFFECTS,
                        "Self inventory SWAP collides with unresolved operation " + conflictOpId, null);
                }
                if (!maySpendThroughClick(companion, slotIndex, button, clickType)) {
                    clearStep(companion);
                    return new TickOutcome(StepExecutionStatus.INSUFFICIENT_STOCK,
                        "Self inventory SWAP would spend reserved inventory");
                }
                MenuTransfers.MenuSnapshot before = MenuTransfers.captureAllMenuSlotCounts(companion);
                PacketEvidenceBus.SlotItemSnapshot mainBefore = before.slots().get(slotIndex);
                PacketEvidenceBus.SlotItemSnapshot hotbarBefore = before.slots().get(36 + button);
                String primaryItem = (mainBefore != null && !"minecraft:air".equals(mainBefore.itemId()))
                    ? mainBefore.itemId()
                    : ((hotbarBefore != null && !"minecraft:air".equals(hotbarBefore.itemId()))
                        ? hotbarBefore.itemId()
                        : (step.itemId() != null ? step.itemId() : "minecraft:air"));
                String dimId = level != null ? AccessPolicy.dimensionIdOf(level) : AccessPolicy.DEFAULT_DIMENSION;

                // Self inventory packets always use containerId=0 and menuGeneration=0L (never global external gen).
                OperationJournal.OperationRecord op = journal.beginMenuClickOp(
                    stepState.activeJobId, step.id(), null, 0, 0,
                    slotIndex, primaryItem, currentTick, before.slots(),
                    before.carriedItemId(), before.carriedCount(), dimId, List.of(), 0L
                );
                stepState.activeOpId = op.opId;
                stepState.actionIssued = true;
                stepState.waitStartTick = currentTick;
                journal.markTransferClickIssued(op.opId, false);

                BooleanSupplier canContinueSelf = () -> {
                    if (isStoppedSupplier.getAsBoolean() || !companion.isAlive() || companion.isRemoved()) {
                        return false;
                    }
                    if (companion.containerMenu != companion.inventoryMenu || companion.containerMenu.containerId != 0) {
                        return false;
                    }
                    if (!companion.containerMenu.getCarried().isEmpty()) {
                        return false;
                    }
                    MenuSession.Snapshot liveSession = syncMenuSession(companion, level);
                    return liveSession.isSelfInventory() && liveSession.matchesSelfView(step.selfViewId());
                };

                Set<Integer> mutatedSlots = (slotIndex == 36 + button)
                    ? Set.of(slotIndex)
                    : Set.of(slotIndex, 36 + button);
                journal.supersedeReconciledUseItemsOnSlots(dimId, 0, mutatedSlots);
                MenuTransfers.ClickExecutionResult selfClickRes = MenuTransfers.executeSelfSwap(
                    companion, selfSession, normOrigin, step.selfViewId(), slotIndex, button, clickType, canContinueSelf
                );
                if (selfClickRes.abortedBeforeClick()) {
                    journal.cancelOpBeforeClick(op.opId, currentTick, selfClickRes.detail());
                    clearStep(companion);
                    return new TickOutcome(StepExecutionStatus.FAILED, selfClickRes.detail(), op.opId);
                }
                // Consume self_view_id immediately even when identical items yield zero net delta.
                menuSession.invalidateSelfView();
                MenuTransfers.MenuSnapshot after = MenuTransfers.captureAllMenuSlotCounts(companion);
                Map<Integer, PacketEvidenceBus.SlotItemSnapshot> changedSlots = before.diffSlotsAgainst(after);
                boolean carriedChanged = before.carriedDiffersFrom(after);
                if (changedSlots.isEmpty() && !carriedChanged) {
                    journal.markMenuClickNoOp(op.opId, currentTick, "Self inventory SWAP caused no slot or cursor change");
                    clearStep(companion);
                    return new TickOutcome(StepExecutionStatus.SUCCEEDED,
                        "Self inventory SWAP caused no slot or cursor change", op.opId);
                }
                journal.markTransferClickIssued(op.opId, true);
                journal.setMenuClickExpectedDelta(
                    op.opId, changedSlots, carriedChanged, after.carriedItemId(), after.carriedCount(), currentTick
                );
            } else {
                if (step.selfViewId() != null && !step.selfViewId().isBlank()) {
                    clearStep(companion);
                    return new TickOutcome(StepExecutionStatus.FAILED,
                        "self_view_id is only valid when menu_origin='self'");
                }
                // Missing menu_origin (legacy external click) MUST NEVER fall back to self inventory.
                if (!isOpenMenuAuthorizedForClick(level, companion, openContainerPos, 0L)) {
                    return denyMenuAccess(companion, openContainerPos != null
                        ? "Open container at " + openContainerPos.key() + " is no longer authorized for menu_click"
                        : "Open container origin unknown; refusing menu_click");
                }
                // Pre-flight gate BEFORE creating any OperationJournal record!
                MenuTransfers.MenuClickGateResult gate = MenuTransfers.checkMenuClickGate(
                    companion, slotIndex, button, clickType, expectedMenuGen, currentMenuGen, confirmAmbiguous
                );
                if (gate.ambiguousSlot()) {
                    clearStep(companion);
                    return new TickOutcome(StepExecutionStatus.AMBIGUOUS_SLOT, gate.detail(), null);
                }
                if (!gate.allowed()) {
                    clearStep(companion);
                    return new TickOutcome(StepExecutionStatus.FAILED, gate.detail(), null);
                }

                if (!maySpendThroughClick(companion, slotIndex, button, clickType)) {
                    clearStep(companion);
                    return new TickOutcome(StepExecutionStatus.INSUFFICIENT_STOCK, "Menu click would spend reserved inventory");
                }
                MenuTransfers.MenuSnapshot before = MenuTransfers.captureAllMenuSlotCounts(companion);
                PacketEvidenceBus.SlotItemSnapshot clickedBefore = before.slots().get(slotIndex);
                String primaryItem = (clickedBefore != null && !"minecraft:air".equals(clickedBefore.itemId()))
                    ? clickedBefore.itemId()
                    : (step.itemId() != null ? step.itemId() : "minecraft:air");
                List<BlockPosDto> cluster = openContainerPos != null
                    ? accessPolicy.resolveChestCluster(level, openContainerPos)
                    : List.of();
                String dimId = level.dimension().location().toString();

                OperationJournal.OperationRecord op = journal.beginMenuClickOp(
                    stepState.activeJobId, step.id(), openContainerPos, before.containerId(), before.containerSlotCount(),
                    slotIndex, primaryItem, currentTick, before.slots(),
                    before.carriedItemId(), before.carriedCount(), dimId, cluster, currentMenuGen
                );
                stepState.activeOpId = op.opId;
                stepState.actionIssued = true;
                stepState.waitStartTick = currentTick;
                journal.markTransferClickIssued(op.opId, false);

                BooleanSupplier canContinue = () -> !isStoppedSupplier.getAsBoolean()
                    && companion.isAlive()
                    && !companion.isRemoved()
                    && companion.containerMenu != companion.inventoryMenu
                    && isOpenMenuAuthorizedForClick(level, companion, openContainerPos, 0L);

                MenuTransfers.ClickExecutionResult clickRes = MenuTransfers.executeMenuClick(
                    companion, slotIndex, button, clickType, expectedMenuGen, currentMenuGen, confirmAmbiguous, canContinue
                );
                if (clickRes.ambiguousSlot()) {
                    journal.cancelOpBeforeClick(op.opId, currentTick, clickRes.detail());
                    clearStep(companion);
                    return new TickOutcome(StepExecutionStatus.AMBIGUOUS_SLOT, clickRes.detail(), null);
                }
                if (clickRes.abortedBeforeClick()) {
                    journal.cancelOpBeforeClick(op.opId, currentTick, clickRes.detail());
                    boolean denied = openContainerPos != null
                        && accessPolicy.checkContainerAccess(level, openContainerPos) != AccessPolicy.ContainerAccess.ALLOWED;
                    if (denied) {
                        closeOpenContainer(companion);
                    }
                    clearStep(companion);
                    return new TickOutcome(denied ? StepExecutionStatus.PROTECTION_DENIED : StepExecutionStatus.FAILED, clickRes.detail(), op.opId);
                }

                MenuTransfers.MenuSnapshot after = MenuTransfers.captureAllMenuSlotCounts(companion);
                Map<Integer, PacketEvidenceBus.SlotItemSnapshot> changedSlots = before.diffSlotsAgainst(after);
                boolean carriedChanged = before.carriedDiffersFrom(after);
                if (changedSlots.isEmpty() && !carriedChanged) {
                    journal.markMenuClickNoOp(op.opId, currentTick, "Menu click changed no slots or cursor");
                    clearStep(companion);
                    return new TickOutcome(StepExecutionStatus.SUCCEEDED, "Menu click caused no slot or cursor change");
                }
                journal.markTransferClickIssued(op.opId, true);
                journal.setMenuClickExpectedDelta(
                    op.opId, changedSlots, carriedChanged, after.carriedItemId(), after.carriedCount(), currentTick
                );
            }
        }

        OperationJournal.OperationRecord op = journal.getOperation(stepState.activeOpId);
        if (op == null) {
            clearStep(companion);
            return new TickOutcome(StepExecutionStatus.FAILED, "menu_click operation record missing");
        }
        if (op.settled && op.effects == EffectsState.CONFIRMED) {
            clearStep(companion);
            return new TickOutcome(StepExecutionStatus.SUCCEEDED, op.detail, op.opId);
        }
        if (op.evidenceSource == EvidenceSource.AMBIGUOUS && currentTick > op.lastEvidenceTick) {
            String opId = stepState.activeOpId;
            journal.markOpExpired(op.opId, currentTick, op.detail);
            clearStep(companion);
            return new TickOutcome(StepExecutionStatus.UNKNOWN_EFFECTS, op.detail, opId);
        }
        if (currentTick - stepState.waitStartTick >= 30) {
            String opId = stepState.activeOpId;
            journal.markOpMissingTimeout(op.opId, currentTick, "Timed out waiting for inbound menu_click sync packets");
            clearStep(companion);
            return new TickOutcome(StepExecutionStatus.UNKNOWN_EFFECTS, "Missing inbound menu_click sync packet; effects remain unknown", opId);
        }
        return new TickOutcome(StepExecutionStatus.WAITING_SYNC, "Awaiting inbound menu_click sync packets");
    }

    @Nullable
    private String findConflictingSelfSwapOpId(int slotIndex, int button) {
        int hotbarMenuSlot = 36 + button;
        for (OperationJournal.UnresolvedFootprint u : journal.getAllUnresolvedFootprints()) {
            if (u.hasCursorAmbiguity()) {
                return u.opId();
            }
            if (u.menuContainerId() == 0 && u.menuGeneration() == 0L
                && u.slotIndex() != null
                && (u.slotIndex() == slotIndex || u.slotIndex() == hotbarMenuSlot)) {
                return u.opId();
            }
        }
        return null;
    }

    private TickOutcome executeBreakBlock(
        ServerLevel level,
        CompanionPlayer companion,
        PlanStepDto step,
        long currentTick
    ) {
        BlockPosDto pos = step.targetPos();
        if (pos == null) {
            clearStep(companion);
            return new TickOutcome(StepExecutionStatus.FAILED, "break_block requires pos");
        }
        Direction face = null;
        if (step.face() != null && !step.face().isBlank()) {
            face = parseStrictFace(step.face());
            if (face == null) {
                clearStep(companion);
                return new TickOutcome(StepExecutionStatus.FAILED, "Invalid break_block face: " + step.face());
            }
        }

        if (stepState.pendingSwapOpId != null) {
            return handlePendingSwapForAtomicModifier(companion, currentTick, "break_block");
        }
        if (!stepState.actionIssued) {
            boolean skipIfAir = Boolean.TRUE.equals(step.skipIfAir());
            boolean autoApproach = Boolean.TRUE.equals(step.autoApproach());
            boolean autoEquip = Boolean.TRUE.equals(step.autoEquip());
            if (skipIfAir || autoApproach || autoEquip) {
                TickOutcome unresolved = checkUnresolvedGuardOnly(level, companion, step);
                if (unresolved != null) {
                    return unresolved;
                }
                if (isStoppedSupplier.getAsBoolean()) {
                    clearStep(companion);
                    return new TickOutcome(StepExecutionStatus.FAILED, "Stopped before break_block");
                }
                if (!level.hasChunkAt(pos.toBlockPos())) {
                    clearStep(companion);
                    return new TickOutcome(StepExecutionStatus.FAILED, "Target block chunk is unloaded");
                }
                if (accessPolicy.isBlockProtectedForModify(level, pos)) {
                    clearStep(companion);
                    return new TickOutcome(StepExecutionStatus.PROTECTION_DENIED, "Block at " + pos.key() + " is protected");
                }
                if (skipIfAir && level.getBlockState(pos.toBlockPos()).isAir()) {
                    clearStep(companion);
                    return new TickOutcome(StepExecutionStatus.SUCCEEDED, "Target block already air; skipped with 0 break budget");
                }
                if (autoApproach) {
                    TickOutcome approachOutcome = maybeRunAtomicApproach(
                        level, companion, step, pos, TargetReachPolicy.ActionKind.BREAK, null, face
                    );
                    if (approachOutcome != null) {
                        return approachOutcome;
                    }
                }
                if (autoEquip) {
                    BlockState targetState = level.getBlockState(pos.toBlockPos());
                    if (!targetState.isAir()) {
                        TickOutcome equipOutcome = maybeAutoEquipToolForBlock(
                            level, companion, step, targetState, currentTick
                        );
                        if (equipOutcome != null) {
                            return equipOutcome;
                        }
                    }
                }
            }
            TickOutcome blocked = checkPreWriteGuard(level, companion, step);
            if (blocked != null) {
                return blocked;
            }
            if (isStoppedSupplier.getAsBoolean()) {
                clearStep(companion);
                return new TickOutcome(StepExecutionStatus.FAILED, "Stopped before break_block");
            }
            if (!skipIfAir && "skip".equals(step.onFail())
                && level.hasChunkAt(pos.toBlockPos())
                && !accessPolicy.isBlockProtectedForModify(level, pos)
                && level.getBlockState(pos.toBlockPos()).isAir()) {
                clearStep(companion);
                return new TickOutcome(StepExecutionStatus.SKIPPABLE_TARGET_MISS,
                    "Target block at " + pos.key() + " disappeared before break");
            }
            int remainingBudget = remainingBreakBudgetSupplier.getAsInt();
            WorldInteractions.PrecheckResult pre = WorldInteractions.checkBreakPreconditions(
                level, companion, accessPolicy, pos, face, remainingBudget
            );
            if (!pre.allowed()) {
                clearStep(companion);
                return new TickOutcome(mapWorldStatus(pre.status()), pre.detail());
            }
            String dimId = level.dimension().location().toString();
            long baselineMenuGen = evidenceBus != null ? evidenceBus.getCurrentMenuGeneration() : 0L;
            String sessionId = evidenceBus != null ? evidenceBus.getConnectionSessionId() : null;
            OperationJournal.OperationRecord op = BlockWriteRunner.beginWrite(
                journal, OperationJournal.OpKind.BREAK_BLOCK, stepState.activeJobId, step.id(), dimId, pos,
                pre.beforeBlockId(), pre.expectedAfterBlockId(), pre.beforeBlockState(),
                baselineMenuGen, sessionId, currentTick, true, false
            );
            stepState.activeOpId = op.opId;
            stepState.actionIssued = true;
            stepState.waitStartTick = currentTick;

            WorldInteractions.BreakTickResult res = WorldInteractions.breakBlockTick(
                level, companion, accessPolicy, pos, face, remainingBudget,
                isStoppedSupplier, null
            );
            if (res.status() == WorldInteractions.Status.IN_PROGRESS) {
                stepState.activeBreakSession = res.session();
                companion.swing(InteractionHand.MAIN_HAND, true);
                return new TickOutcome(StepExecutionStatus.IN_PROGRESS, res.detail(), op.opId);
            }
            if (res.status() != WorldInteractions.Status.COMPLETED_ACTION) {
                String opId = op.opId;
                BlockWriteRunner.cancelUnissued(journal, opId, currentTick, res.detail());
                clearStep(companion);
                return new TickOutcome(mapWorldStatus(res.status()), res.detail(), opId);
            }
            companion.swing(InteractionHand.MAIN_HAND, true);
            stepState.activeBreakSession = null;
            stepState.waitStartTick = currentTick;
            BlockWriteRunner.markDispatched(journal, op.opId);
        } else if (stepState.activeBreakSession != null) {
            WorldInteractions.BreakTickResult res = WorldInteractions.breakBlockTick(
                level, companion, accessPolicy, pos, face, remainingBreakBudgetSupplier.getAsInt(),
                isStoppedSupplier, stepState.activeBreakSession
            );
            if (res.status() == WorldInteractions.Status.IN_PROGRESS) {
                stepState.activeBreakSession = res.session();
                if ((currentTick - stepState.waitStartTick) % 4L == 0L) {
                    companion.swing(InteractionHand.MAIN_HAND, true);
                }
                return new TickOutcome(StepExecutionStatus.IN_PROGRESS, res.detail(), stepState.activeOpId);
            }
            if (res.status() != WorldInteractions.Status.COMPLETED_ACTION) {
                String opId = stepState.activeOpId;
                BlockWriteRunner.cancelUnissued(journal, opId, currentTick, res.detail());
                clearStep(companion);
                return new TickOutcome(mapWorldStatus(res.status()), res.detail(), opId);
            }
            companion.swing(InteractionHand.MAIN_HAND, true);
            stepState.activeBreakSession = null;
            stepState.waitStartTick = currentTick;
            BlockWriteRunner.markDispatched(journal, stepState.activeOpId);
        }

        return awaitBlockReceipt(companion, currentTick, "break_block");
    }

    private TickOutcome executePlaceBlock(
        ServerLevel level,
        CompanionPlayer companion,
        PlanStepDto step,
        long currentTick
    ) {
        BlockPosDto pos = step.targetPos();
        if (pos == null) {
            clearStep(companion);
            return new TickOutcome(StepExecutionStatus.FAILED, "place_block requires pos");
        }
        Direction face = parseFaceOrDefault(step.face(), Direction.UP);
        if (face == null) {
            clearStep(companion);
            return new TickOutcome(StepExecutionStatus.FAILED, "Invalid place_block face: " + step.face());
        }
        InteractionHand hand = parseHand(step.hand());
        if (hand == null) {
            clearStep(companion);
            return new TickOutcome(StepExecutionStatus.FAILED, "Invalid place_block hand: " + step.hand());
        }

        if (stepState.pendingSwapOpId != null) {
            return handlePendingSwapForAtomicModifier(companion, currentTick, "place_block");
        }
        if (!stepState.actionIssued) {
            boolean autoApproach = Boolean.TRUE.equals(step.autoApproach());
            boolean autoEquip = Boolean.TRUE.equals(step.autoEquip());
            if (autoApproach || autoEquip) {
                TickOutcome unresolved = checkUnresolvedGuardOnly(level, companion, step);
                if (unresolved != null) {
                    return unresolved;
                }
                if (isStoppedSupplier.getAsBoolean()) {
                    clearStep(companion);
                    return new TickOutcome(StepExecutionStatus.FAILED, "Stopped before place_block");
                }
                if (autoApproach) {
                    if (!level.hasChunkAt(pos.toBlockPos())) {
                        clearStep(companion);
                        return new TickOutcome(StepExecutionStatus.FAILED, "Placement chunk is unloaded");
                    }
                    if (accessPolicy.isBlockProtectedForModify(level, pos)) {
                        clearStep(companion);
                        return new TickOutcome(StepExecutionStatus.PROTECTION_DENIED, "Placement position " + pos.key() + " is protected");
                    }
                    BlockPosDto explicitSupport = BlockPosDto.from(pos.toBlockPos().relative(face.getOpposite()));
                    TickOutcome approachOutcome = maybeRunAtomicApproach(
                        level, companion, step, pos, TargetReachPolicy.ActionKind.PLACE, explicitSupport, face
                    );
                    if (approachOutcome != null) {
                        return approachOutcome;
                    }
                }
                if (autoEquip && step.itemId() != null && !step.itemId().isBlank()) {
                    String requestedItem = step.itemId().trim();
                    if (hand == InteractionHand.OFF_HAND) {
                        String offId = PacketEvidenceBus.itemIdOf(companion.getOffhandItem());
                        if (!requestedItem.equals(offId)) {
                            clearStep(companion);
                            return new TickOutcome(StepExecutionStatus.FAILED,
                                "auto_equip only supports main_hand hotbar in v1");
                        }
                    } else {
                        EquipStepResult eq = equipItemIntoHotbar(level, companion, step, requestedItem, null, currentTick);
                        if (eq.kind() == EquipStepKind.ERROR || eq.kind() == EquipStepKind.WAITING_SYNC) {
                            if (eq.kind() == EquipStepKind.ERROR) clearStep(companion);
                            return eq.outcome();
                        }
                        if (eq.kind() == EquipStepKind.CONFIRMED_NOW) {
                            WorldInteractions.ActionResult sel = selectHotbarIfNeeded(companion, eq.targetHotbar());
                            if (!sel.ok()) {
                                clearStep(companion);
                                return new TickOutcome(StepExecutionStatus.FAILED, sel.detail(), eq.opId());
                            }
                            stepState.actionIssued = false;
                            return new TickOutcome(StepExecutionStatus.IN_PROGRESS,
                                "Equipped " + requestedItem + " for place_block", eq.opId());
                        }
                    }
                }
            }
            TickOutcome blocked = checkPreWriteGuard(level, companion, step);
            if (blocked != null) {
                return blocked;
            }
            if (isStoppedSupplier.getAsBoolean()) {
                clearStep(companion);
                return new TickOutcome(StepExecutionStatus.FAILED, "Stopped before place_block");
            }
            int remainingBudget = remainingPlaceBudgetSupplier.getAsInt();
            WorldInteractions.PrecheckResult pre = WorldInteractions.checkPlacePreconditions(
                level, companion, accessPolicy, pos, face, hand, remainingBudget, step.itemId()
            );
            if (!pre.allowed()) {
                clearStep(companion);
                return new TickOutcome(mapWorldStatus(pre.status()), pre.detail());
            }
            String dimId = level.dimension().location().toString();
            long baselineMenuGen = evidenceBus != null ? evidenceBus.getCurrentMenuGeneration() : 0L;
            String sessionId = evidenceBus != null ? evidenceBus.getConnectionSessionId() : null;
            OperationJournal.OperationRecord op = BlockWriteRunner.beginWrite(
                journal, OperationJournal.OpKind.PLACE_BLOCK, stepState.activeJobId, step.id(), dimId, pos,
                pre.beforeBlockId(), pre.expectedAfterBlockId(), pre.beforeBlockState(),
                baselineMenuGen, sessionId, currentTick, false, true
            );
            stepState.activeOpId = op.opId;
            stepState.actionIssued = true;
            stepState.waitStartTick = currentTick;

            WorldInteractions.ActionResult res = WorldInteractions.placeBlock(
                level, companion, accessPolicy, pos, face, hand, remainingBudget, step.itemId()
            );
            if (!BlockWriteRunner.recordInteractionResult(journal, op.opId, res, currentTick)) {
                return finishStep(companion, new TickOutcome(mapWorldStatus(res.status()), res.detail(), op.opId));
            }
            if (res.ok()) companion.swing(hand, true);
        }

        return awaitBlockReceipt(companion, currentTick, "place_block");
    }

    private TickOutcome executeUseBlock(
        ServerLevel level,
        CompanionPlayer companion,
        PlanStepDto step,
        long currentTick
    ) {
        BlockPosDto pos = step.targetPos();
        if (pos == null) {
            clearStep(companion);
            return new TickOutcome(StepExecutionStatus.FAILED, "use_block requires pos");
        }
        Direction face = parseFaceOrDefault(step.face(), Direction.UP);
        if (face == null) {
            clearStep(companion);
            return new TickOutcome(StepExecutionStatus.FAILED, "Invalid use_block face: " + step.face());
        }
        InteractionHand hand = parseHand(step.hand());
        if (hand == null) {
            clearStep(companion);
            return new TickOutcome(StepExecutionStatus.FAILED, "Invalid use_block hand: " + step.hand());
        }

        if (!stepState.actionIssued) {
            if (Boolean.TRUE.equals(step.autoApproach())) {
                TickOutcome unresolved = checkUnresolvedGuardOnly(level, companion, step);
                if (unresolved != null) {
                    return unresolved;
                }
                if (isStoppedSupplier.getAsBoolean()) {
                    clearStep(companion);
                    return new TickOutcome(StepExecutionStatus.FAILED, "Stopped before use_block");
                }
                if (!level.hasChunkAt(pos.toBlockPos())) {
                    clearStep(companion);
                    return new TickOutcome(StepExecutionStatus.FAILED, "Target block chunk is unloaded");
                }
                AccessPolicy.ContainerAccess access = accessPolicy.checkContainerAccess(level, pos);
                if (access != AccessPolicy.ContainerAccess.ALLOWED) {
                    clearStep(companion);
                    return new TickOutcome(StepExecutionStatus.PROTECTION_DENIED,
                        "Block at " + pos.key() + " denied by protection (" + access.wire() + ")");
                }
                if (accessPolicy.isBlockProtectedForModify(level, pos)) {
                    clearStep(companion);
                    return new TickOutcome(StepExecutionStatus.PROTECTION_DENIED, "Block at " + pos.key() + " is protected");
                }
                TickOutcome approachOutcome = maybeRunAtomicApproach(
                    level, companion, step, pos, TargetReachPolicy.ActionKind.USE_BLOCK, null, face
                );
                if (approachOutcome != null) {
                    return approachOutcome;
                }
            }
            TickOutcome blocked = checkPreWriteGuard(level, companion, step);
            if (blocked != null) {
                return blocked;
            }
            if (isStoppedSupplier.getAsBoolean()) {
                clearStep(companion);
                return new TickOutcome(StepExecutionStatus.FAILED, "Stopped before use_block");
            }
            int remainingPlaceBudget = remainingPlaceBudgetSupplier.getAsInt();
            WorldInteractions.PrecheckResult pre = WorldInteractions.checkUseBlockPreconditions(
                level, companion, accessPolicy, pos, face, hand, remainingPlaceBudget
            );
            if (!pre.allowed()) {
                clearStep(companion);
                return new TickOutcome(mapWorldStatus(pre.status()), pre.detail());
            }
            String dimId = level.dimension().location().toString();
            long baselineMenuGen = evidenceBus != null ? evidenceBus.getCurrentMenuGeneration() : 0L;
            String sessionId = evidenceBus != null ? evidenceBus.getConnectionSessionId() : null;
            OperationJournal.OperationRecord op = BlockWriteRunner.beginWrite(
                journal, OperationJournal.OpKind.USE_BLOCK, stepState.activeJobId, step.id(), dimId, pos,
                pre.beforeBlockId(), null, pre.beforeBlockState(), baselineMenuGen, sessionId, currentTick,
                false, false
            );
            if (WorldInteractions.canUseBlockPlaceAdjacent(
                WorldInteractions.mayPlaceOrModifyAdjacent(companion.getItemInHand(hand)),
                WorldInteractions.isKnownPureInteractBlock(level.getBlockState(pos.toBlockPos())),
                companion.isSecondaryUseActive()
            )) {
                BlockPos adjMcPos = pos.toBlockPos().relative(face);
                if (level.hasChunkAt(adjMcPos)) {
                    BlockState adjBefore = level.getBlockState(adjMcPos);
                    journal.setSecondaryBlockTarget(
                        op.opId, BlockPosDto.from(adjMcPos),
                        PacketEvidenceBus.blockIdOf(adjBefore), adjBefore.toString()
                    );
                }
            }
            stepState.activeOpId = op.opId;
            stepState.actionIssued = true;
            stepState.waitStartTick = currentTick;

            // A lever or button can be used while a chest is still open. Only a new
            // menu opened by this interaction may acquire the clicked block as its origin.
            var previousMenu = companion.containerMenu;
            WorldInteractions.ActionResult res;
            if (evidenceBus != null) {
                evidenceBus.beginInteractionContext(op.opId, dimId, pos, -1, sessionId);
            }
            try {
                res = WorldInteractions.useBlock(
                    level, companion, accessPolicy, pos, face, hand, remainingPlaceBudget
                );
            } finally {
                if (evidenceBus != null) {
                    evidenceBus.endInteractionContext();
                }
            }
            if (companion.containerMenu == companion.inventoryMenu) {
                clearOpenContainerTracking();
            } else if (companion.containerMenu != previousMenu) {
                if (evidenceBus != null && evidenceBus.getCurrentMenuGeneration() > baselineMenuGen) {
                    recordOpenContainer(pos, level, companion);
                } else {
                    clearOpenContainerTracking();
                }
            }
            if (!BlockWriteRunner.recordInteractionResult(journal, op.opId, res, currentTick)) {
                String opId = op.opId;
                clearStep(companion);
                return new TickOutcome(mapWorldStatus(res.status()), res.detail(), opId);
            }
            if (res.ok()) {
                companion.swing(hand, true);
            }
        }

        return awaitBlockReceipt(companion, currentTick, "use_block");
    }

    private TickOutcome executeSelectHotbar(ServerLevel level, CompanionPlayer companion, PlanStepDto step) {
        TickOutcome blocked = checkPreWriteGuard(level, companion, step);
        if (blocked != null) {
            return blocked;
        }
        if (isStoppedSupplier.getAsBoolean()) {
            clearStep(companion);
            return new TickOutcome(StepExecutionStatus.FAILED, "Stopped before select_hotbar");
        }
        if (step.hotbarSlot() == null) {
            clearStep(companion);
            return new TickOutcome(StepExecutionStatus.FAILED, "select_hotbar requires hotbar_slot");
        }
        WorldInteractions.ActionResult res = WorldInteractions.selectHotbar(companion, step.hotbarSlot());
        clearStep(companion);
        return new TickOutcome(res.ok() ? StepExecutionStatus.SUCCEEDED : StepExecutionStatus.FAILED, res.detail());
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
        if (companion == null || companion.getInventory() == null) {
            return List.of();
        }
        var inv = companion.getInventory();
        int selected = inv.selected;
        List<HarvestLoopPlanner.ToolCandidate> candidates = new ArrayList<>();
        for (int slot = 0; slot < Math.min(36, inv.items.size()); slot++) {
            ItemStack stack = inv.items.get(slot);
            if (stack == null || stack.isEmpty()) {
                continue;
            }
            String id = PacketEvidenceBus.itemIdOf(stack);
            if ("minecraft:air".equals(id)) {
                continue;
            }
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
            boolean canHarvest = targetState == null
                || !targetState.requiresCorrectToolForDrops()
                || stack.isCorrectToolForDrops(targetState);
            int unreserved = unreservedCounts == null
                ? Integer.MAX_VALUE
                : Math.max(0, unreservedCounts.getOrDefault(id, 0));
            boolean needsSwap = (kind == HarvestLoopPlanner.SlotKind.MAIN_INVENTORY)
                || (targetHotbarOverride >= 0 && slot != targetHotbarOverride);
            boolean reserved = unreserved <= 0 || (needsSwap && unreserved < stack.getCount());
            candidates.add(new HarvestLoopPlanner.ToolCandidate(
                kind, menuSlotIndex, hotbarIndex, id, speed, remDur, maxDur, canHarvest, reserved, usable
            ));
        }
        return candidates;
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
            throw new IllegalArgumentException(
                "radius must be in [" + HarvestLoopPlanner.MIN_RADIUS + ".." + HarvestLoopPlanner.MAX_RADIUS + "], got " + radius
            );
        }
        String dimId = AccessPolicy.dimensionIdOf(level);
        AccessPolicy.DimensionModifySnapshot modSnap = accessPolicy.snapshotModifyForDimension(dimId);
        long radiusSq = (long) radius * radius;
        boolean truncated = false;
        List<HarvestLoopPlanner.ScannedTarget> targets = new ArrayList<>();

        for (int dy = -radius; dy <= radius; dy++) {
            int y = origin.y() + dy;
            if (level.isOutsideBuildHeight(y)) {
                continue;
            }
            for (int dx = -radius; dx <= radius; dx++) {
                int x = origin.x() + dx;
                int cx = x >> 4;
                for (int dz = -radius; dz <= radius; dz++) {
                    if ((long) dx * dx + (long) dy * dy + (long) dz * dz > radiusSq) {
                        continue;
                    }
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
                    BlockPos mcPos = new BlockPos(x, y, z);
                    BlockState state = chunk.getBlockState(mcPos);
                    String blockId = PacketEvidenceBus.blockIdOf(state);
                    if (!exactBlockIds.contains(blockId)) {
                        continue;
                    }
                    if (modSnap.isProtected(x, y, z)) {
                        continue;
                    }
                    targets.add(new HarvestLoopPlanner.ScannedTarget(new BlockPosDto(x, y, z), blockId));
                }
            }
        }
        // Radius 8 bounds the scan to 2,109 positions. Only the planner ranks and caps matches.
        return HarvestLoopPlanner.HarvestSession.create(
            origin, radius, exactBlockIds, order, maxBlocks, targets, truncated
        );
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

    private Map<String, Integer> computeUnreservedInventoryCounts(CompanionPlayer companion) {
        Map<String, Integer> raw = new HashMap<>();
        for (ItemStack st : companion.getInventory().items) {
            if (st == null || st.isEmpty()) {
                continue;
            }
            String id = PacketEvidenceBus.itemIdOf(st);
            if (!"minecraft:air".equals(id)) {
                raw.merge(id, st.getCount(), Integer::sum);
            }
        }
        return computeAvailableCountsForJob(raw);
    }

    private static boolean isExactResourceId(@Nullable String raw) {
        if (raw == null) {
            return false;
        }
        String trimmed = raw.trim();
        if (trimmed.isEmpty() || trimmed.startsWith("#") || trimmed.startsWith("tag:") || trimmed.contains("*")) {
            return false;
        }
        for (int i = 0; i < trimmed.length(); i++) {
            if (Character.isWhitespace(trimmed.charAt(i))) {
                return false;
            }
        }
        return true;
    }

    private static WorldInteractions.ActionResult selectHotbarIfNeeded(CompanionPlayer companion, int targetHotbar) {
        if (companion.getInventory().selected == targetHotbar) {
            return new WorldInteractions.ActionResult(
                WorldInteractions.Status.OK, "Hotbar slot " + targetHotbar + " already selected", null, null
            );
        }
        return WorldInteractions.selectHotbar(companion, targetHotbar);
    }

    @Nullable
    private TickOutcome maybeRunAtomicApproach(
        ServerLevel level,
        CompanionPlayer companion,
        PlanStepDto step,
        BlockPosDto targetPos,
        TargetReachPolicy.ActionKind kind,
        @Nullable BlockPosDto supportPos,
        @Nullable Direction face
    ) {
        TargetReachPolicy.HitCandidate liveHit = TargetReachPolicy.resolveLive(
            level, companion, kind, targetPos, supportPos, face
        );
        if (liveHit.reachable()) {
            stepState.atomicRelocateAttempts = 0;
            return null;
        }
        pathFollower.configureWriteContext(journal, stepState.activeJobId, step.id(), isStoppedSupplier, () -> 0);
        PathFollower.FollowStatus fs = pathFollower.startOrContinueInteraction(
            level, companion, targetPos, kind, face, null, false, accessPolicy, false, 0, null
        );
        if (fs == PathFollower.FollowStatus.ARRIVED) {
            stepState.atomicRelocateAttempts = 0;
            return null;
        }
        if (fs == PathFollower.FollowStatus.BLOCKED) {
            String reason = pathFollower.getLastReason();
            pathFollower.reset();
            stepState.atomicRelocateAttempts++;
            if (stepState.atomicRelocateAttempts >= HarvestLoopPlanner.MAX_RELOCATES_PER_TARGET) {
                clearStep(companion);
                return new TickOutcome(StepExecutionStatus.PATH_BLOCKED,
                    "Unable to approach " + targetPos.key() + " after " + HarvestLoopPlanner.MAX_RELOCATES_PER_TARGET
                        + " attempts: " + reason);
            }
            return new TickOutcome(StepExecutionStatus.IN_PROGRESS,
                "Retrying approach to " + targetPos.key() + " (" + stepState.atomicRelocateAttempts + "/"
                    + HarvestLoopPlanner.MAX_RELOCATES_PER_TARGET + "): " + reason);
        }
        return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Approaching " + targetPos.key());
    }

    @Nullable
    private TickOutcome maybeAutoEquipToolForBlock(
        ServerLevel level,
        CompanionPlayer companion,
        PlanStepDto step,
        BlockState targetState,
        long currentTick
    ) {
        String requestedItem = (step.itemId() != null && !step.itemId().isBlank()) ? step.itemId().trim() : null;
        boolean requiresCorrect = targetState.requiresCorrectToolForDrops();
        Map<String, Integer> unreserved = computeUnreservedInventoryCounts(companion);
        List<HarvestLoopPlanner.ToolCandidate> candidates = buildToolCandidates(companion, targetState, unreserved);
        HarvestLoopPlanner.ToolChoice choice = HarvestLoopPlanner.selectBestTool(
            candidates, requestedItem, requiresCorrect
        );
        if (choice.action() == HarvestLoopPlanner.ToolAction.NONE || choice.candidate() == null) {
            if (requestedItem != null) {
                clearStep(companion);
                return new TickOutcome(StepExecutionStatus.INSUFFICIENT_STOCK,
                    equipFailureDetail(requestedItem, choice.reason()));
            }
            return null;
        }
        HarvestLoopPlanner.ToolCandidate best = choice.candidate();
        if (requestedItem == null && !requiresCorrect && best.destroySpeed() <= 1.0) {
            return null;
        }
        return switch (choice.action()) {
            case KEEP_MAIN_HAND -> null;
            case SELECT_HOTBAR -> {
                WorldInteractions.ActionResult sel = selectHotbarIfNeeded(companion, best.hotbarIndex());
                if (!sel.ok()) {
                    clearStep(companion);
                    yield new TickOutcome(StepExecutionStatus.FAILED, sel.detail());
                }
                yield null;
            }
            case SELF_SWAP -> {
                int targetHotbar = companion.getInventory().selected;
                EquipStepResult swap = startSelfSwap(
                    level, companion, step.id(), best.menuSlotIndex(), targetHotbar, currentTick, false
                );
                if (swap.kind() == EquipStepKind.ERROR || swap.kind() == EquipStepKind.WAITING_SYNC) {
                    if (swap.kind() == EquipStepKind.ERROR) clearStep(companion);
                    yield swap.outcome();
                }
                if (swap.kind() == EquipStepKind.CONFIRMED_NOW) {
                    WorldInteractions.ActionResult sel = selectHotbarIfNeeded(companion, targetHotbar);
                    if (!sel.ok()) {
                        clearStep(companion);
                        yield new TickOutcome(StepExecutionStatus.FAILED, sel.detail(), swap.opId());
                    }
                    stepState.actionIssued = false;
                    yield new TickOutcome(StepExecutionStatus.IN_PROGRESS,
                        "Swapped " + best.itemId() + " into hotbar slot " + targetHotbar, swap.opId());
                }
                yield null;
            }
            case NONE -> null;
        };
    }

    private static String equipFailureDetail(String itemId, String reason) {
        return switch (reason) {
            case "requested_tool_reserved" -> "Item " + itemId + " is reserved by another job or pending";
            case "requested_tool_unusable" -> "Item " + itemId + " is broken or unusable";
            case "requested_tool_cannot_harvest" -> "Item " + itemId + " cannot correctly harvest target block";
            default -> "Item " + itemId + " not found in companion inventory";
        };
    }

    private TickOutcome handlePendingSwapForAtomicModifier(
        CompanionPlayer companion,
        long currentTick,
        String label
    ) {
        if (isStoppedSupplier.getAsBoolean()) {
            clearStep(companion);
            return new TickOutcome(StepExecutionStatus.FAILED, "Stopped while awaiting " + label + " tool self SWAP sync");
        }
        EquipStepResult polled = pollPendingSelfSwap(companion, currentTick, label + " auto_equip");
        if (polled.kind() == EquipStepKind.WAITING_SYNC) {
            return polled.outcome();
        }
        if (polled.kind() == EquipStepKind.ERROR) {
            clearStep(companion);
            return polled.outcome();
        }
        if (polled.targetHotbar() >= 0 && !polled.staging()) {
            WorldInteractions.ActionResult sel = selectHotbarIfNeeded(companion, polled.targetHotbar());
            if (!sel.ok()) {
                clearStep(companion);
                return new TickOutcome(StepExecutionStatus.FAILED, sel.detail(), polled.opId());
            }
        }
        stepState.actionIssued = false;
        return new TickOutcome(StepExecutionStatus.IN_PROGRESS,
            "Confirmed tool swap for " + label, polled.opId());
    }

    private EquipStepResult pollPendingSelfSwap(CompanionPlayer companion, long currentTick, String label) {
        String opId = stepState.pendingSwapOpId;
        OperationJournal.OperationRecord op = journal.getOperation(opId);
        if (op == null) {
            resetPendingSwapState();
            return new EquipStepResult(
                EquipStepKind.ERROR,
                new TickOutcome(StepExecutionStatus.FAILED, label + " self SWAP operation record missing", opId),
                opId, -1, false
            );
        }
        if (op.settled && op.effects == EffectsState.CONFIRMED) {
            int targetHotbar = stepState.pendingSwapTargetHotbar;
            boolean staging = stepState.pendingSwapIsStaging;
            resetPendingSwapState();
            stepState.actionIssued = false;
            return new EquipStepResult(EquipStepKind.CONFIRMED_NOW, null, opId, targetHotbar, staging);
        }
        if (op.evidenceSource == EvidenceSource.AMBIGUOUS && currentTick > op.lastEvidenceTick) {
            journal.markOpExpired(op.opId, currentTick, op.detail);
            return suspendSwap(opId, op.detail);
        }
        if (currentTick - stepState.pendingSwapWaitStartTick >= 30) {
            String detail = "Timed out waiting for inbound " + label + " self SWAP sync packets";
            journal.markOpMissingTimeout(opId, currentTick, detail);
            return suspendSwap(opId, detail);
        }
        return new EquipStepResult(
            EquipStepKind.WAITING_SYNC,
            new TickOutcome(StepExecutionStatus.WAITING_SYNC, "Awaiting inbound " + label + " self SWAP sync packets", opId),
            opId, stepState.pendingSwapTargetHotbar, stepState.pendingSwapIsStaging
        );
    }

    private EquipStepResult suspendSwap(String opId, String detail) {
        var saved = new SwapContinuation(stepState.activeStep, opId, stepState.pendingSwapTargetHotbar,
            stepState.pendingSwapIsStaging, stepState.harvestSession, stepState.pendingSwapConnectionId);
        return new EquipStepResult(EquipStepKind.ERROR,
            new TickOutcome(StepExecutionStatus.UNKNOWN_EFFECTS, detail, opId, saved), opId, -1, false);
    }

    private EquipStepResult startSelfSwap(
        ServerLevel level,
        CompanionPlayer companion,
        String stepId,
        int mainSlotIndex,
        int targetHotbar,
        long currentTick,
        boolean staging
    ) {
        if (companion.containerMenu != companion.inventoryMenu) {
            return new EquipStepResult(
                EquipStepKind.ERROR,
                new TickOutcome(StepExecutionStatus.FAILED, "External container menu is open; refusing self inventory SWAP"),
                null, targetHotbar, staging
            );
        }
        MenuSession.Snapshot selfSession = syncMenuSession(companion, level);
        MenuTransfers.MenuClickGateResult selfGate = MenuTransfers.checkSelfSwapGate(
            companion, selfSession, "self", selfSession.selfViewId(), mainSlotIndex, targetHotbar, ClickType.SWAP
        );
        if (!selfGate.allowed()) {
            return new EquipStepResult(
                EquipStepKind.ERROR,
                new TickOutcome(StepExecutionStatus.FAILED, selfGate.detail()),
                null, targetHotbar, staging
            );
        }
        String conflictOpId = findConflictingSelfSwapOpId(mainSlotIndex, targetHotbar);
        if (conflictOpId != null) {
            return new EquipStepResult(
                EquipStepKind.ERROR,
                new TickOutcome(StepExecutionStatus.UNKNOWN_EFFECTS,
                    "Self inventory SWAP collides with unresolved operation " + conflictOpId),
                null, targetHotbar, staging
            );
        }
        if (!maySpendThroughClick(companion, mainSlotIndex, targetHotbar, ClickType.SWAP)) {
            return new EquipStepResult(
                EquipStepKind.ERROR,
                new TickOutcome(StepExecutionStatus.INSUFFICIENT_STOCK,
                    "Self inventory SWAP would spend reserved inventory"),
                null, targetHotbar, staging
            );
        }
        MenuTransfers.MenuSnapshot before = MenuTransfers.captureAllMenuSlotCounts(companion);
        PacketEvidenceBus.SlotItemSnapshot mainBefore = before.slots().get(mainSlotIndex);
        PacketEvidenceBus.SlotItemSnapshot hotbarBefore = before.slots().get(36 + targetHotbar);
        String primaryItem = (mainBefore != null && !"minecraft:air".equals(mainBefore.itemId()))
            ? mainBefore.itemId()
            : ((hotbarBefore != null && !"minecraft:air".equals(hotbarBefore.itemId()))
                ? hotbarBefore.itemId()
                : "minecraft:air");
        String dimId = level != null ? AccessPolicy.dimensionIdOf(level) : AccessPolicy.DEFAULT_DIMENSION;
        String expectedViewId = selfSession.selfViewId();

        OperationJournal.OperationRecord op = journal.beginMenuClickOp(
            stepState.activeJobId, stepId, null, 0, 0,
            mainSlotIndex, primaryItem, currentTick, before.slots(),
            before.carriedItemId(), before.carriedCount(), dimId, List.of(), 0L
        );
        stepState.pendingSwapOpId = op.opId;
        stepState.pendingSwapConnectionId = evidenceBus == null ? null : evidenceBus.getConnectionSessionId();
        stepState.pendingSwapWaitStartTick = currentTick;
        stepState.pendingSwapTargetHotbar = targetHotbar;
        stepState.pendingSwapIsStaging = staging;
        stepState.actionIssued = true;
        journal.markTransferClickIssued(op.opId, false);

        BooleanSupplier canContinueSelf = () -> {
            if (isStoppedSupplier.getAsBoolean() || !companion.isAlive() || companion.isRemoved()) {
                return false;
            }
            if (companion.containerMenu != companion.inventoryMenu || companion.containerMenu.containerId != 0) {
                return false;
            }
            if (!companion.containerMenu.getCarried().isEmpty()) {
                return false;
            }
            MenuSession.Snapshot liveSession = syncMenuSession(companion, level);
            return liveSession.isSelfInventory() && liveSession.matchesSelfView(expectedViewId);
        };

        Set<Integer> mutatedSlots = (mainSlotIndex == 36 + targetHotbar)
            ? Set.of(mainSlotIndex)
            : Set.of(mainSlotIndex, 36 + targetHotbar);
        journal.supersedeReconciledUseItemsOnSlots(dimId, 0, mutatedSlots);
        MenuTransfers.ClickExecutionResult selfClickRes = MenuTransfers.executeSelfSwap(
            companion, selfSession, "self", expectedViewId, mainSlotIndex, targetHotbar, ClickType.SWAP, canContinueSelf
        );
        if (selfClickRes.abortedBeforeClick()) {
            journal.cancelOpBeforeClick(op.opId, currentTick, selfClickRes.detail());
            resetPendingSwapState();
            return new EquipStepResult(
                EquipStepKind.ERROR,
                new TickOutcome(StepExecutionStatus.FAILED, selfClickRes.detail(), op.opId),
                op.opId, targetHotbar, staging
            );
        }
        menuSession.invalidateSelfView();
        MenuTransfers.MenuSnapshot after = MenuTransfers.captureAllMenuSlotCounts(companion);
        Map<Integer, PacketEvidenceBus.SlotItemSnapshot> changedSlots = before.diffSlotsAgainst(after);
        boolean carriedChanged = before.carriedDiffersFrom(after);
        if (changedSlots.isEmpty() && !carriedChanged) {
            journal.markMenuClickNoOp(op.opId, currentTick, "Self inventory SWAP caused no slot or cursor change");
            resetPendingSwapState();
            stepState.actionIssued = false;
            return new EquipStepResult(EquipStepKind.READY, null, op.opId, targetHotbar, staging);
        }
        journal.markTransferClickIssued(op.opId, true);
        journal.setMenuClickExpectedDelta(
            op.opId, changedSlots, carriedChanged, after.carriedItemId(), after.carriedCount(), currentTick
        );
        OperationJournal.OperationRecord currentOp = journal.getOperation(op.opId);
        if (currentOp != null && currentOp.settled && currentOp.effects == EffectsState.CONFIRMED) {
            resetPendingSwapState();
            stepState.actionIssued = false;
            return new EquipStepResult(EquipStepKind.CONFIRMED_NOW, null, op.opId, targetHotbar, staging);
        }
        return new EquipStepResult(
            EquipStepKind.WAITING_SYNC,
            new TickOutcome(StepExecutionStatus.WAITING_SYNC, "Awaiting inbound self SWAP sync packets", op.opId),
            op.opId, targetHotbar, staging
        );
    }

    private EquipStepResult equipItemIntoHotbar(
        ServerLevel level,
        CompanionPlayer companion,
        PlanStepDto step,
        String targetItemId,
        @Nullable Integer explicitHotbarSlot,
        long currentTick
    ) {
        int targetHotbar = explicitHotbarSlot != null ? explicitHotbarSlot : companion.getInventory().selected;
        var inv = companion.getInventory();
        Map<String, Integer> unreserved = computeUnreservedInventoryCounts(companion);
        int unreservedTargetCount = unreserved.getOrDefault(targetItemId, 0);

        // 1. Already in targetHotbar and unreserved
        ItemStack inTarget = inv.getItem(targetHotbar);
        if (!inTarget.isEmpty()
            && targetItemId.equals(PacketEvidenceBus.itemIdOf(inTarget))
            && isStackUsable(inTarget)
            && unreservedTargetCount > 0) {
            WorldInteractions.ActionResult sel = selectHotbarIfNeeded(companion, targetHotbar);
            if (!sel.ok()) {
                return new EquipStepResult(
                    EquipStepKind.ERROR,
                    new TickOutcome(StepExecutionStatus.FAILED, sel.detail()),
                    null, targetHotbar, false
                );
            }
            return new EquipStepResult(EquipStepKind.READY, null, null, targetHotbar, false);
        }

        // 2. In another hotbar slot when hotbar_slot is unspecified
        if (explicitHotbarSlot == null) {
            for (int h = 0; h < 9; h++) {
                ItemStack st = inv.getItem(h);
                if (!st.isEmpty()
                    && targetItemId.equals(PacketEvidenceBus.itemIdOf(st))
                    && isStackUsable(st)
                    && unreservedTargetCount > 0) {
                    WorldInteractions.ActionResult sel = selectHotbarIfNeeded(companion, h);
                    if (!sel.ok()) {
                        return new EquipStepResult(
                            EquipStepKind.ERROR,
                            new TickOutcome(StepExecutionStatus.FAILED, sel.detail()),
                            null, h, false
                        );
                    }
                    return new EquipStepResult(EquipStepKind.READY, null, null, h, false);
                }
            }
        }

        // 3. In main inventory (9..35) -> guarded A4 self SWAP
        for (int mainSlot = 9; mainSlot < Math.min(36, inv.items.size()); mainSlot++) {
            ItemStack st = inv.getItem(mainSlot);
            if (!st.isEmpty()
                && targetItemId.equals(PacketEvidenceBus.itemIdOf(st))
                && isStackUsable(st)
                && unreservedTargetCount >= st.getCount()) {
                return startSelfSwap(level, companion, step.id(), mainSlot, targetHotbar, currentTick, false);
            }
        }

        // 4. Explicit hotbar_slot requested and item is in another hotbar slot -> stage via empty main slot
        if (explicitHotbarSlot != null) {
            int foundOtherHotbar = -1;
            for (int h = 0; h < 9; h++) {
                if (h == targetHotbar) continue;
                ItemStack st = inv.getItem(h);
                if (!st.isEmpty()
                    && targetItemId.equals(PacketEvidenceBus.itemIdOf(st))
                    && isStackUsable(st)
                    && unreservedTargetCount >= st.getCount()) {
                    foundOtherHotbar = h;
                    break;
                }
            }
            if (foundOtherHotbar >= 0) {
                if (companion.containerMenu != companion.inventoryMenu) {
                    return new EquipStepResult(
                        EquipStepKind.ERROR,
                        new TickOutcome(StepExecutionStatus.FAILED,
                            "External container menu is open; refusing self inventory SWAP"),
                        null, targetHotbar, false
                    );
                }
                int emptyMain = findEmptyMainInventorySlot(companion);
                if (emptyMain < 0) {
                    return new EquipStepResult(
                        EquipStepKind.ERROR,
                        new TickOutcome(StepExecutionStatus.FAILED,
                            "Cannot move item from hotbar slot " + foundOtherHotbar + " to " + targetHotbar
                                + " without an empty main inventory slot"),
                        null, targetHotbar, false
                    );
                }
                if (!maySpendThroughClick(companion, emptyMain, targetHotbar, ClickType.SWAP)) {
                    return new EquipStepResult(
                        EquipStepKind.ERROR,
                        new TickOutcome(StepExecutionStatus.INSUFFICIENT_STOCK,
                            "Self inventory SWAP would spend reserved inventory"),
                        null, targetHotbar, false
                    );
                }
                return startSelfSwap(level, companion, step.id(), emptyMain, foundOtherHotbar, currentTick, true);
            }
        }

        // 5. Missing, reserved, or unusable
        List<HarvestLoopPlanner.ToolCandidate> candidates = buildToolCandidates(
            companion, null, unreserved, explicitHotbarSlot != null ? targetHotbar : -1
        );
        HarvestLoopPlanner.ToolChoice choice = HarvestLoopPlanner.selectBestTool(candidates, targetItemId, false);
        return new EquipStepResult(
            EquipStepKind.ERROR,
            new TickOutcome(StepExecutionStatus.INSUFFICIENT_STOCK, equipFailureDetail(targetItemId, choice.reason())),
            null, targetHotbar, false
        );
    }

    private static boolean isStackUsable(ItemStack stack) {
        return !stack.isDamageableItem() || stack.getDamageValue() < stack.getMaxDamage();
    }

    private static int findEmptyMainInventorySlot(CompanionPlayer companion) {
        var menu = companion.inventoryMenu;
        for (int slotIdx = 9; slotIdx <= 35 && slotIdx < menu.slots.size(); slotIdx++) {
            var slot = menu.slots.get(slotIdx);
            if (MenuTransfers.isPlayerInventorySlot(slot, companion)
                && slot.getItem().isEmpty()
                && slot.mayPickup(companion)) {
                return slotIdx;
            }
        }
        return -1;
    }

    private TickOutcome executeEquipItem(
        ServerLevel level,
        CompanionPlayer companion,
        PlanStepDto step,
        long currentTick
    ) {
        if (!isExactResourceId(step.itemId())) {
            clearStep(companion);
            return new TickOutcome(StepExecutionStatus.FAILED, "equip_item requires exact item_id");
        }
        String targetItemId = step.itemId().trim();
        Integer explicitHotbar = step.hotbarSlot();
        if (explicitHotbar != null && (explicitHotbar < 0 || explicitHotbar > 8)) {
            clearStep(companion);
            return new TickOutcome(StepExecutionStatus.FAILED, "equip_item hotbar_slot must be in 0..8");
        }
        if (stepState.pendingSwapOpId != null) {
            if (isStoppedSupplier.getAsBoolean()) {
                clearStep(companion);
                return new TickOutcome(StepExecutionStatus.FAILED, "Stopped while awaiting equip_item self SWAP sync");
            }
            EquipStepResult polled = pollPendingSelfSwap(companion, currentTick, "equip_item");
            if (polled.kind() == EquipStepKind.WAITING_SYNC) {
                return polled.outcome();
            }
            if (polled.kind() == EquipStepKind.ERROR) {
                clearStep(companion);
                return polled.outcome();
            }
            if (polled.staging()) {
                return new TickOutcome(StepExecutionStatus.IN_PROGRESS,
                    "Staged " + targetItemId + " in main inventory; continuing equip swap", polled.opId());
            }
            int finalHotbar = polled.targetHotbar();
            WorldInteractions.ActionResult sel = selectHotbarIfNeeded(companion, finalHotbar);
            if (!sel.ok()) {
                clearStep(companion);
                return new TickOutcome(StepExecutionStatus.FAILED, sel.detail(), polled.opId());
            }
            clearStep(companion);
            return new TickOutcome(StepExecutionStatus.SUCCEEDED,
                "Equipped " + targetItemId + " in hotbar slot " + finalHotbar, polled.opId());
        }

        TickOutcome blocked = checkPreWriteGuard(level, companion, step);
        if (blocked != null) {
            return blocked;
        }
        if (isStoppedSupplier.getAsBoolean()) {
            clearStep(companion);
            return new TickOutcome(StepExecutionStatus.FAILED, "Stopped before equip_item");
        }

        EquipStepResult res = equipItemIntoHotbar(level, companion, step, targetItemId, explicitHotbar, currentTick);
        if (res.kind() == EquipStepKind.WAITING_SYNC || res.kind() == EquipStepKind.ERROR) {
            if (res.kind() == EquipStepKind.ERROR) clearStep(companion);
            return res.outcome();
        }
        if (res.kind() == EquipStepKind.CONFIRMED_NOW) {
            if (res.staging()) {
                return new TickOutcome(StepExecutionStatus.IN_PROGRESS,
                    "Staged " + targetItemId + " in main inventory; continuing equip swap", res.opId());
            }
            WorldInteractions.ActionResult sel = selectHotbarIfNeeded(companion, res.targetHotbar());
            if (!sel.ok()) {
                clearStep(companion);
                return new TickOutcome(StepExecutionStatus.FAILED, sel.detail(), res.opId());
            }
            clearStep(companion);
            return new TickOutcome(StepExecutionStatus.SUCCEEDED,
                "Equipped " + targetItemId + " in hotbar slot " + res.targetHotbar(), res.opId());
        }
        int finalHotbar = res.targetHotbar();
        clearStep(companion);
        return new TickOutcome(StepExecutionStatus.SUCCEEDED,
            "Equipped " + targetItemId + " in hotbar slot " + finalHotbar, res.opId());
    }

    private Map<BlockPosDto, String> captureLoadedNeighbors(ServerLevel level, BlockPosDto center) {
        Map<BlockPosDto, String> snap = new HashMap<>();
        for (Direction dir : Direction.values()) {
            BlockPos mcPos = center.toBlockPos().relative(dir);
            if (level.isOutsideBuildHeight(mcPos.getY())) {
                continue;
            }
            int cx = mcPos.getX() >> 4;
            int cz = mcPos.getZ() >> 4;
            if (!level.getChunkSource().hasChunk(cx, cz)) {
                continue;
            }
            LevelChunk chunk = level.getChunkSource().getChunkNow(cx, cz);
            if (chunk == null) {
                continue;
            }
            snap.put(BlockPosDto.from(mcPos), PacketEvidenceBus.blockIdOf(chunk.getBlockState(mcPos)));
        }
        return snap;
    }

    private List<BlockPosDto> detectChangedNonFrozenNeighbors(
        ServerLevel level,
        HarvestLoopPlanner.HarvestSession session,
        @Nullable Map<BlockPosDto, String> beforeSnapshot
    ) {
        if (beforeSnapshot == null || beforeSnapshot.isEmpty()) {
            return List.of();
        }
        List<BlockPosDto> changed = new ArrayList<>();
        for (Map.Entry<BlockPosDto, String> entry : beforeSnapshot.entrySet()) {
            BlockPosDto neighborPos = entry.getKey();
            if (session.targetState(neighborPos) != null) {
                continue;
            }
            BlockPos mcPos = neighborPos.toBlockPos();
            if (level.isOutsideBuildHeight(mcPos.getY())) {
                continue;
            }
            int cx = mcPos.getX() >> 4;
            int cz = mcPos.getZ() >> 4;
            if (!level.getChunkSource().hasChunk(cx, cz)) {
                continue;
            }
            LevelChunk chunk = level.getChunkSource().getChunkNow(cx, cz);
            if (chunk == null) {
                continue;
            }
            String afterId = PacketEvidenceBus.blockIdOf(chunk.getBlockState(mcPos));
            if (!afterId.equals(entry.getValue())) {
                changed.add(neighborPos);
            }
        }
        return changed;
    }

    private void clearHarvestInFlightBreakState() {
        stepState.activeOpId = null;
        stepState.activeBreakSession = null;
        stepState.activeHarvestTargetPos = null;
        stepState.harvestNeighborSnapshot = null;
        stepState.actionIssued = false;
        stepState.waitStartTick = -1L;
    }

    private TickOutcome pollHarvestBreakReceipt(ServerLevel level, CompanionPlayer companion, long currentTick) {
        String opId = stepState.activeOpId;
        BlockWriteRunner.PollResult poll = BlockWriteRunner.pollBlockReceipt(
            journal, opId, currentTick - stepState.waitStartTick, 30L, currentTick,
            "Timed out waiting for inbound block update packet"
        );
        if (poll.status() == BlockWriteRunner.PollStatus.MISSING) {
            stepState.harvestSession.markOpUnresolved(opId);
            this.lastHarvestSummary = stepState.harvestSession.summary();
            String msg = formatHarvestSummary(this.lastHarvestSummary);
            clearStep(companion);
            return new TickOutcome(StepExecutionStatus.FAILED, "harvest_blocks operation record missing; " + msg, opId);
        }
        if (poll.status() == BlockWriteRunner.PollStatus.CONFIRMED) {
            if (!stepState.harvestSession.recordOpConfirmed(opId)) {
                clearStep(companion);
                return new TickOutcome(StepExecutionStatus.FAILED, "Break does not match the frozen harvest", opId);
            }
            List<BlockPosDto> changedNeighbors = detectChangedNonFrozenNeighbors(
                level, stepState.harvestSession, stepState.harvestNeighborSnapshot
            );
            if (!changedNeighbors.isEmpty() && stepState.harvestSession.detectOutOfScopeMutation(changedNeighbors)) {
                this.lastHarvestSummary = stepState.harvestSession.summary();
                String msg = formatHarvestSummary(this.lastHarvestSummary);
                clearStep(companion);
                return new TickOutcome(StepExecutionStatus.FAILED, msg, opId);
            }
            clearHarvestInFlightBreakState();
            this.lastHarvestSummary = stepState.harvestSession.summary();
            return new TickOutcome(StepExecutionStatus.IN_PROGRESS,
                "Confirmed break op " + opId + "; " + formatHarvestSummary(this.lastHarvestSummary), opId);
        }
        if (poll.status() == BlockWriteRunner.PollStatus.TIMED_OUT_UNKNOWN) {
            stepState.harvestSession.markOpUnresolved(opId);
            var saved = new HarvestBreakContinuation(stepState.activeStep, opId, stepState.harvestSession,
                Map.copyOf(stepState.harvestNeighborSnapshot));
            clearStep(companion);
            return new TickOutcome(StepExecutionStatus.UNKNOWN_EFFECTS, formatHarvestSummary(lastHarvestSummary), opId, saved);
        }
        return new TickOutcome(StepExecutionStatus.WAITING_SYNC,
            "Awaiting inbound block update packet for harvest_blocks", opId);
    }

    private TickOutcome executeHarvestBlocks(
        ServerLevel level,
        CompanionPlayer companion,
        PlanStepDto step,
        long currentTick
    ) {
        if (isStoppedSupplier.getAsBoolean()) {
            if (stepState.harvestSession != null) {
                stepState.harvestSession.markStopped();
                this.lastHarvestSummary = stepState.harvestSession.summary();
                String msg = formatHarvestSummary(this.lastHarvestSummary);
                return finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, msg,
                    stepState.activeOpId != null ? stepState.activeOpId : stepState.pendingSwapOpId));
            }
            clearStep(companion);
            return new TickOutcome(StepExecutionStatus.FAILED, "Stopped before harvest_blocks");
        }

        BlockPosDto origin = step.targetPos();
        if (origin == null || step.radius() == null || step.maxBlocks() == null || step.blockIds().isEmpty()) {
            clearStep(companion);
            return new TickOutcome(StepExecutionStatus.FAILED,
                "harvest_blocks requires pos, radius, max_blocks, and non-empty block_ids");
        }
        boolean autoApproach = step.autoApproach() == null || Boolean.TRUE.equals(step.autoApproach());
        boolean autoEquip = step.autoEquip() == null || Boolean.TRUE.equals(step.autoEquip());
        boolean skipIfAir = step.skipIfAir() == null || Boolean.TRUE.equals(step.skipIfAir());
        String order = (step.order() == null || step.order().isBlank())
            ? HarvestLoopPlanner.ORDER_NEAREST
            : step.order().trim().toLowerCase(Locale.ROOT);

        // 1. Initial bounded chunk-safe scan creating frozen HarvestSession
        if (!stepState.harvestScanDone) {
            TickOutcome unresolved = checkUnresolvedGuardOnly(level, companion, step);
            if (unresolved != null) {
                return unresolved;
            }
            Set<String> exactIds = new LinkedHashSet<>();
            for (String rawId : step.blockIds()) {
                if (!isExactResourceId(rawId)) {
                    clearStep(companion);
                    return new TickOutcome(StepExecutionStatus.FAILED,
                        "harvest_blocks block_ids must contain exact IDs; got '" + rawId + "'");
                }
                exactIds.add(rawId.trim());
            }
            try {
                stepState.harvestSession = scanHarvestTargets(
                    level, accessPolicy, origin, step.radius(), exactIds, order, step.maxBlocks()
                );
            } catch (IllegalArgumentException e) {
                clearStep(companion);
                return new TickOutcome(StepExecutionStatus.FAILED, e.getMessage());
            }
            stepState.harvestScanDone = true;
            stepState.harvestDimId = AccessPolicy.dimensionIdOf(level);
            this.lastHarvestSummary = stepState.harvestSession.summary();
        }

        // 2. Dimension stability guard
        if (stepState.harvestDimId != null && !stepState.harvestDimId.equals(AccessPolicy.dimensionIdOf(level))) {
            stepState.harvestSession.markStopped("dimension_changed");
            this.lastHarvestSummary = stepState.harvestSession.summary();
            String msg = formatHarvestSummary(this.lastHarvestSummary);
            clearStep(companion);
            return new TickOutcome(StepExecutionStatus.FAILED, msg);
        }

        // 3. Await in-flight tool self SWAP before any mining
        if (stepState.pendingSwapOpId != null) {
            EquipStepResult polled = pollPendingSelfSwap(companion, currentTick, "harvest_blocks");
            if (polled.kind() == EquipStepKind.WAITING_SYNC) {
                return polled.outcome();
            }
            if (polled.kind() == EquipStepKind.ERROR) {
                TickOutcome failure = polled.outcome();
                if (failure.suspendedReceipt() == null) {
                    stepState.harvestSession.markStopped("tool_equip_failed");
                }
                clearStep(companion);
                return new TickOutcome(failure.status(), failure.detail() + "; " + formatHarvestSummary(lastHarvestSummary),
                    polled.opId(), failure.suspendedReceipt());
            }
            if (polled.targetHotbar() >= 0 && !polled.staging()) {
                WorldInteractions.ActionResult sel = selectHotbarIfNeeded(companion, polled.targetHotbar());
                if (!sel.ok()) {
                    stepState.harvestSession.markStopped("tool_equip_failed");
                    this.lastHarvestSummary = stepState.harvestSession.summary();
                    String msg = formatHarvestSummary(this.lastHarvestSummary);
                    clearStep(companion);
                    return new TickOutcome(StepExecutionStatus.FAILED, msg, polled.opId());
                }
            }
            return new TickOutcome(StepExecutionStatus.IN_PROGRESS,
                "Confirmed tool swap for harvest_blocks", polled.opId());
        }

        // 4. Continue active break session or poll active break op receipt
        if (stepState.activeOpId != null) {
            if (stepState.activeBreakSession != null && stepState.activeHarvestTargetPos != null) {
                WorldInteractions.BreakTickResult res = WorldInteractions.breakBlockTick(
                    level, companion, accessPolicy, stepState.activeHarvestTargetPos, null,
                    remainingBreakBudgetSupplier.getAsInt(), isStoppedSupplier, stepState.activeBreakSession
                );
                if (res.status() == WorldInteractions.Status.IN_PROGRESS) {
                    stepState.activeBreakSession = res.session();
                    if ((currentTick - stepState.waitStartTick) % 4L == 0L) {
                        companion.swing(InteractionHand.MAIN_HAND, true);
                    }
                    return new TickOutcome(StepExecutionStatus.IN_PROGRESS, res.detail(), stepState.activeOpId);
                }
                if (res.status() != WorldInteractions.Status.COMPLETED_ACTION) {
                    String failedOpId = stepState.activeOpId;
                    BlockWriteRunner.cancelUnissued(journal, failedOpId, currentTick, res.detail());
                    if (res.status() == WorldInteractions.Status.BUDGET_EXHAUSTED) {
                        stepState.harvestSession.abortUnissuedOp(failedOpId);
                        clearHarvestInFlightBreakState();
                        this.lastHarvestSummary = stepState.harvestSession.summary();
                        String msg = formatHarvestSummary(this.lastHarvestSummary);
                        clearStep(companion);
                        return new TickOutcome(StepExecutionStatus.BUDGET_EXHAUSTED, msg, failedOpId);
                    }
                    stepState.harvestSession.markOpFailed(failedOpId, false);
                    clearHarvestInFlightBreakState();
                    this.lastHarvestSummary = stepState.harvestSession.summary();
                    if (res.status() == WorldInteractions.Status.PROTECTION_DENIED) {
                        stepState.harvestSession.markStopped("protection_denied");
                        this.lastHarvestSummary = stepState.harvestSession.summary();
                        String msg = formatHarvestSummary(this.lastHarvestSummary);
                        clearStep(companion);
                        return new TickOutcome(StepExecutionStatus.PROTECTION_DENIED, msg, failedOpId);
                    }
                    if (res.status() == WorldInteractions.Status.ABORTED) {
                        stepState.harvestSession.markStopped();
                        this.lastHarvestSummary = stepState.harvestSession.summary();
                        String msg = formatHarvestSummary(this.lastHarvestSummary);
                        clearStep(companion);
                        return new TickOutcome(StepExecutionStatus.FAILED, msg, failedOpId);
                    }
                    if (stepState.harvestSession.isStopped()) {
                        String msg = formatHarvestSummary(this.lastHarvestSummary);
                        clearStep(companion);
                        return new TickOutcome(StepExecutionStatus.FAILED, msg, failedOpId);
                    }
                    return new TickOutcome(StepExecutionStatus.IN_PROGRESS, res.detail(), failedOpId);
                }
                companion.swing(InteractionHand.MAIN_HAND, true);
                stepState.activeBreakSession = null;
                stepState.waitStartTick = currentTick;
                BlockWriteRunner.markDispatched(journal, stepState.activeOpId);
            }
            return pollHarvestBreakReceipt(level, companion, currentTick);
        }

        // 5. Enforce unified effectiveWriteCap before picking next target
        int remainingBreak = remainingBreakBudgetSupplier.getAsInt();
        int cap = stepState.harvestSession.effectiveWriteCap(remainingBreak);
        HarvestLoopPlanner.HarvestSummary curSummary = stepState.harvestSession.summary();
        if (cap <= 0) {
            boolean sessionStopped = stepState.harvestSession.isStopped();
            int sessionMaxBlocks = stepState.harvestSession.maxBlocks();
            this.lastHarvestSummary = curSummary;
            String msg = formatHarvestSummary(curSummary);
            clearStep(companion);
            if (sessionStopped) {
                return new TickOutcome(StepExecutionStatus.FAILED, msg);
            }
            if (curSummary.confirmed() >= sessionMaxBlocks || curSummary.remaining() == 0) {
                return new TickOutcome(StepExecutionStatus.SUCCEEDED, msg);
            }
            if (remainingBreak <= 0) {
                return new TickOutcome(StepExecutionStatus.BUDGET_EXHAUSTED, msg);
            }
            return new TickOutcome(StepExecutionStatus.SUCCEEDED, msg);
        }

        // 6. Select next target (preferring targets reachable from current stand pos first)
        BlockPosDto standPos = BlockPosDto.from(companion.blockPosition());
        Vec3 eyePos = companion.getEyePosition();
        TargetReachPolicy.TickBudget rayBudget = TargetReachPolicy.TickBudget.defaultTick();
        HarvestLoopPlanner.TargetSelection selection = stepState.harvestSession.selectNextTarget(pos -> {
            if (!level.hasChunkAt(pos.toBlockPos())) {
                return false;
            }
            double distSq = eyePos.distanceToSqr(pos.x() + 0.5, pos.y() + 0.5, pos.z() + 0.5);
            if (distSq > 36.0) {
                return false;
            }
            return TargetReachPolicy.resolveLive(
                level, companion, TargetReachPolicy.ActionKind.BREAK, pos, null, null,
                null, net.minecraft.world.level.ClipContext.Fluid.NONE, rayBudget
            ).reachable();
        }, standPos);

        if (selection.kind() == HarvestLoopPlanner.SelectionKind.DONE) {
            this.lastHarvestSummary = stepState.harvestSession.summary();
            String msg = formatHarvestSummary(this.lastHarvestSummary);
            clearStep(companion);
            return new TickOutcome(StepExecutionStatus.SUCCEEDED, msg);
        }
        if (selection.kind() == HarvestLoopPlanner.SelectionKind.STOPPED) {
            this.lastHarvestSummary = stepState.harvestSession.summary();
            String msg = formatHarvestSummary(this.lastHarvestSummary);
            clearStep(companion);
            return new TickOutcome(StepExecutionStatus.FAILED, msg);
        }

        HarvestLoopPlanner.ScannedTarget target = selection.target();
        BlockPosDto targetPos = target.pos();

        // 7. Air and replacements have no reliable hit shape. Check them before navigating.
        if (!level.hasChunkAt(targetPos.toBlockPos())) {
            stepState.harvestSession.markStopped("chunk_unloaded");
            this.lastHarvestSummary = stepState.harvestSession.summary();
            String msg = formatHarvestSummary(this.lastHarvestSummary);
            clearStep(companion);
            return new TickOutcome(StepExecutionStatus.FAILED, msg);
        }
        if (accessPolicy.isBlockProtectedForModify(level, targetPos)) {
            stepState.harvestSession.markStopped("protection_denied");
            this.lastHarvestSummary = stepState.harvestSession.summary();
            String msg = formatHarvestSummary(this.lastHarvestSummary);
            clearStep(companion);
            return new TickOutcome(StepExecutionStatus.PROTECTION_DENIED, msg);
        }
        BlockState actualState = level.getBlockState(targetPos.toBlockPos());
        String actualId = PacketEvidenceBus.blockIdOf(actualState);
        HarvestLoopPlanner.LiveBlockDecision liveDecision = HarvestLoopPlanner.classifyLiveBlock(
            target.blockId(), actualId, skipIfAir
        );
        if (liveDecision == HarvestLoopPlanner.LiveBlockDecision.SKIP_ALREADY_AIR) {
            stepState.harvestSession.recordSkipAlreadyAir(targetPos);
            this.lastHarvestSummary = stepState.harvestSession.summary();
            return new TickOutcome(StepExecutionStatus.IN_PROGRESS,
                "Skipped already-air target " + targetPos.key() + " with 0 break budget");
        }
        if (liveDecision == HarvestLoopPlanner.LiveBlockDecision.STOP_BLOCK_DISAPPEARED) {
            stepState.harvestSession.markStopped(HarvestLoopPlanner.STOP_BLOCK_DISAPPEARED);
            this.lastHarvestSummary = stepState.harvestSession.summary();
            String msg = formatHarvestSummary(this.lastHarvestSummary);
            clearStep(companion);
            return new TickOutcome(StepExecutionStatus.FAILED, msg);
        }
        if (liveDecision == HarvestLoopPlanner.LiveBlockDecision.STOP_BLOCK_REPLACED) {
            stepState.harvestSession.markStopped(HarvestLoopPlanner.STOP_BLOCK_REPLACED);
            this.lastHarvestSummary = stepState.harvestSession.summary();
            String msg = formatHarvestSummary(this.lastHarvestSummary);
            clearStep(companion);
            return new TickOutcome(StepExecutionStatus.FAILED, msg);
        }

        if (selection.kind() == HarvestLoopPlanner.SelectionKind.RELOCATE_REQUIRED) {
            if (!autoApproach) {
                stepState.harvestSession.recordTargetFailed(targetPos);
                this.lastHarvestSummary = stepState.harvestSession.summary();
                if (stepState.harvestSession.isStopped()) {
                    var summary = this.lastHarvestSummary;
                    String msg = formatHarvestSummary(summary);
                    clearStep(companion);
                    boolean zeroWriteMiss = summary.attempted() == 0 && summary.unresolved() == 0
                        && HarvestLoopPlanner.STOP_MAX_NO_PROGRESS.equals(summary.stopReason());
                    return new TickOutcome(
                        zeroWriteMiss ? StepExecutionStatus.SKIPPABLE_TARGET_MISS : StepExecutionStatus.FAILED, msg
                    );
                }
                return new TickOutcome(StepExecutionStatus.IN_PROGRESS,
                    "Target unreachable with auto_approach=false; skipping " + targetPos.key());
            }
            List<BlockPosDto> bonusTargets = new ArrayList<>();
            for (HarvestLoopPlanner.ScannedTarget cand : stepState.harvestSession.frozenTargets()) {
                if (cand.pos().equals(targetPos)) continue;
                if (stepState.harvestSession.targetState(cand.pos()) == HarvestLoopPlanner.TargetState.PENDING) {
                    bonusTargets.add(cand.pos());
                    if (bonusTargets.size() >= 8) break;
                }
            }
            pathFollower.configureWriteContext(journal, stepState.activeJobId, step.id(), isStoppedSupplier, () -> 0);
            PathFollower.FollowStatus fs = pathFollower.startOrContinueInteraction(
                level, companion, targetPos, TargetReachPolicy.ActionKind.BREAK, null, null,
                false, accessPolicy, false, 0, bonusTargets
            );
            if (fs == PathFollower.FollowStatus.MOVING) {
                return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Approaching harvest target " + targetPos.key());
            }
            if (fs == PathFollower.FollowStatus.ARRIVED) {
                stepState.harvestSession.recordRelocationAttempt(targetPos);
                return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Arrived in reach of " + targetPos.key());
            }
            String reason = pathFollower.getLastReason();
            pathFollower.reset();
            stepState.harvestSession.recordRelocationFailure(targetPos);
            this.lastHarvestSummary = stepState.harvestSession.summary();
            if (stepState.harvestSession.isStopped()) {
                String msg = formatHarvestSummary(this.lastHarvestSummary);
                clearStep(companion);
                return new TickOutcome(StepExecutionStatus.FAILED, msg);
            }
            return new TickOutcome(StepExecutionStatus.IN_PROGRESS,
                "Relocation attempt failed for " + targetPos.key() + ": " + reason);
        }

        // A paused harvest can outlive other jobs. Recheck conflicts before each new write.
        TickOutcome blocked = checkUnresolvedGuardOnly(level, companion, step);
        if (blocked != null) return blocked;

        // 8. Auto-equip best unreserved tool before mining (wait for confirmed self SWAP if needed)
        if (autoEquip) {
            Map<String, Integer> unreserved = computeUnreservedInventoryCounts(companion);
            boolean requiresCorrect = actualState.requiresCorrectToolForDrops();
            List<HarvestLoopPlanner.ToolCandidate> candidates = buildToolCandidates(companion, actualState, unreserved);
            HarvestLoopPlanner.ToolChoice choice = HarvestLoopPlanner.selectBestTool(candidates, null, requiresCorrect);
            if (choice.action() != HarvestLoopPlanner.ToolAction.NONE && choice.candidate() != null) {
                HarvestLoopPlanner.ToolCandidate best = choice.candidate();
                if (requiresCorrect || best.destroySpeed() > 1.0) {
                    if (choice.action() == HarvestLoopPlanner.ToolAction.SELECT_HOTBAR) {
                        WorldInteractions.ActionResult sel = selectHotbarIfNeeded(companion, best.hotbarIndex());
                        if (!sel.ok()) {
                            stepState.harvestSession.markStopped("tool_equip_failed");
                            this.lastHarvestSummary = stepState.harvestSession.summary();
                            String msg = formatHarvestSummary(this.lastHarvestSummary);
                            clearStep(companion);
                            return new TickOutcome(StepExecutionStatus.FAILED, msg);
                        }
                    } else if (choice.action() == HarvestLoopPlanner.ToolAction.SELF_SWAP) {
                        int targetHotbar = companion.getInventory().selected;
                        EquipStepResult swap = startSelfSwap(
                            level, companion, step.id(), best.menuSlotIndex(), targetHotbar, currentTick, false
                        );
                        if (swap.kind() == EquipStepKind.WAITING_SYNC) {
                            return swap.outcome();
                        }
                        if (swap.kind() == EquipStepKind.ERROR) {
                            stepState.harvestSession.markStopped("tool_equip_failed");
                            this.lastHarvestSummary = stepState.harvestSession.summary();
                            StepExecutionStatus st = swap.outcome() != null ? swap.outcome().status() : StepExecutionStatus.FAILED;
                            String msg = formatHarvestSummary(this.lastHarvestSummary);
                            clearStep(companion);
                            return new TickOutcome(st, msg, swap.opId());
                        }
                        if (swap.kind() == EquipStepKind.CONFIRMED_NOW) {
                            WorldInteractions.ActionResult sel = selectHotbarIfNeeded(companion, targetHotbar);
                            if (!sel.ok()) {
                                stepState.harvestSession.markStopped("tool_equip_failed");
                                this.lastHarvestSummary = stepState.harvestSession.summary();
                                String msg = formatHarvestSummary(this.lastHarvestSummary);
                                clearStep(companion);
                                return new TickOutcome(StepExecutionStatus.FAILED, msg, swap.opId());
                            }
                            return new TickOutcome(StepExecutionStatus.IN_PROGRESS,
                                "Swapped " + best.itemId() + " into hotbar slot " + targetHotbar, swap.opId());
                        }
                    }
                }
            }
        }

        // 9. Pre-aim, verify break preconditions, register journal op, and start mining
        companion.stepFacingToward(
            new Vec3(targetPos.x() + 0.5, targetPos.y() + 0.5, targetPos.z() + 0.5),
            CompanionPlayer.FacingOwner.AIM
        );
        WorldInteractions.PrecheckResult pre = WorldInteractions.checkBreakPreconditions(
            level, companion, accessPolicy, targetPos, null, remainingBreak
        );
        if (!pre.allowed()) {
            if (pre.status() == WorldInteractions.Status.BUDGET_EXHAUSTED) {
                this.lastHarvestSummary = stepState.harvestSession.summary();
                String msg = formatHarvestSummary(this.lastHarvestSummary);
                clearStep(companion);
                return new TickOutcome(StepExecutionStatus.BUDGET_EXHAUSTED, msg);
            }
            if (pre.status() == WorldInteractions.Status.PROTECTION_DENIED) {
                stepState.harvestSession.markStopped("protection_denied");
                this.lastHarvestSummary = stepState.harvestSession.summary();
                String msg = formatHarvestSummary(this.lastHarvestSummary);
                clearStep(companion);
                return new TickOutcome(StepExecutionStatus.PROTECTION_DENIED, msg);
            }
            stepState.harvestSession.recordTargetFailed(targetPos);
            this.lastHarvestSummary = stepState.harvestSession.summary();
            if (stepState.harvestSession.isStopped()) {
                String msg = formatHarvestSummary(this.lastHarvestSummary);
                clearStep(companion);
                return new TickOutcome(StepExecutionStatus.FAILED, msg);
            }
            return new TickOutcome(StepExecutionStatus.IN_PROGRESS, pre.detail());
        }

        Map<BlockPosDto, String> beforeNeighbors = captureLoadedNeighbors(level, targetPos);
        String dimId = level.dimension().location().toString();
        long baselineMenuGen = evidenceBus != null ? evidenceBus.getCurrentMenuGeneration() : 0L;
        String sessionId = evidenceBus != null ? evidenceBus.getConnectionSessionId() : null;
        OperationJournal.OperationRecord op = BlockWriteRunner.beginWrite(
            journal, OperationJournal.OpKind.BREAK_BLOCK, stepState.activeJobId, step.id(), dimId, targetPos,
            pre.beforeBlockId(), pre.expectedAfterBlockId(), pre.beforeBlockState(),
            baselineMenuGen, sessionId, currentTick, true, false
        );
        if (!stepState.harvestSession.beginBreakAttempt(targetPos, op.opId, remainingBreak)) {
            BlockWriteRunner.cancelUnissued(journal, op.opId, currentTick, "HarvestSession rejected break attempt");
            this.lastHarvestSummary = stepState.harvestSession.summary();
            String msg = formatHarvestSummary(this.lastHarvestSummary);
            clearStep(companion);
            return new TickOutcome(StepExecutionStatus.FAILED, msg, op.opId);
        }
        stepState.activeOpId = op.opId;
        stepState.activeHarvestTargetPos = targetPos;
        stepState.harvestNeighborSnapshot = beforeNeighbors;
        stepState.actionIssued = true;
        stepState.waitStartTick = currentTick;

        WorldInteractions.BreakTickResult res = WorldInteractions.breakBlockTick(
            level, companion, accessPolicy, targetPos, null, remainingBreak, isStoppedSupplier, null
        );
        if (res.status() == WorldInteractions.Status.IN_PROGRESS) {
            stepState.activeBreakSession = res.session();
            companion.swing(InteractionHand.MAIN_HAND, true);
            this.lastHarvestSummary = stepState.harvestSession.summary();
            return new TickOutcome(StepExecutionStatus.IN_PROGRESS, res.detail(), op.opId);
        }
        if (res.status() != WorldInteractions.Status.COMPLETED_ACTION) {
            String opId = op.opId;
            BlockWriteRunner.cancelUnissued(journal, opId, currentTick, res.detail());
            stepState.harvestSession.abortUnissuedOp(opId);
            clearHarvestInFlightBreakState();
            this.lastHarvestSummary = stepState.harvestSession.summary();
            if (res.status() == WorldInteractions.Status.PROTECTION_DENIED) {
                stepState.harvestSession.markStopped("protection_denied");
                this.lastHarvestSummary = stepState.harvestSession.summary();
                String msg = formatHarvestSummary(this.lastHarvestSummary);
                clearStep(companion);
                return new TickOutcome(StepExecutionStatus.PROTECTION_DENIED, msg, opId);
            }
            if (res.status() == WorldInteractions.Status.ABORTED) {
                stepState.harvestSession.markStopped();
                this.lastHarvestSummary = stepState.harvestSession.summary();
                String msg = formatHarvestSummary(this.lastHarvestSummary);
                clearStep(companion);
                return new TickOutcome(StepExecutionStatus.FAILED, msg, opId);
            }
            if (res.status() == WorldInteractions.Status.BUDGET_EXHAUSTED) {
                String msg = formatHarvestSummary(this.lastHarvestSummary);
                clearStep(companion);
                return new TickOutcome(StepExecutionStatus.BUDGET_EXHAUSTED, msg, opId);
            }
            stepState.harvestSession.recordTargetFailed(targetPos);
            this.lastHarvestSummary = stepState.harvestSession.summary();
            if (stepState.harvestSession.isStopped()) {
                String msg = formatHarvestSummary(this.lastHarvestSummary);
                clearStep(companion);
                return new TickOutcome(StepExecutionStatus.FAILED, msg, opId);
            }
            return new TickOutcome(StepExecutionStatus.IN_PROGRESS, res.detail(), opId);
        }
        companion.swing(InteractionHand.MAIN_HAND, true);
        stepState.activeBreakSession = null;
        stepState.waitStartTick = currentTick;
        BlockWriteRunner.markDispatched(journal, op.opId);
        return pollHarvestBreakReceipt(level, companion, currentTick);
    }

    private TickOutcome executeUseItem(
        ServerLevel level,
        CompanionPlayer companion,
        PlanStepDto step,
        long currentTick
    ) {
        InteractionHand hand = parseHand(step.hand());
        if (hand == null) {
            clearStep(companion);
            return new TickOutcome(StepExecutionStatus.FAILED, "Invalid use_item hand: " + step.hand());
        }

        if (!stepState.actionIssued) {
            TickOutcome blocked = checkPreWriteGuard(level, companion, step);
            if (blocked != null) {
                return blocked;
            }
            if (isStoppedSupplier.getAsBoolean()) {
                clearStep(companion);
                return new TickOutcome(StepExecutionStatus.FAILED, "Stopped before use_item");
            }
            closeOpenContainer(companion);
            companion.inventoryMenu.broadcastChanges();
            ItemStack held = companion.getItemInHand(hand);
            if (held.isEmpty()) {
                clearStep(companion);
                return new TickOutcome(StepExecutionStatus.FAILED, "No item held in " + hand.name());
            }
            int menuSlot = (hand == InteractionHand.OFF_HAND) ? 45 : (36 + companion.getInventory().selected);
            PacketEvidenceBus.SlotItemSnapshot baseline = PacketEvidenceBus.snapshotOf(menuSlot, held);
            String dimId = level.dimension().location().toString();
            String sessionId = evidenceBus != null ? evidenceBus.getConnectionSessionId() : null;
            long baselineEvidenceSeq = evidenceBus != null ? evidenceBus.getCurrentEvidenceSeq() : -1L;
            OperationJournal.OperationRecord op = journal.beginUseItemOp(
                stepState.activeJobId, step.id(), dimId, hand.name(), baseline, sessionId, baselineEvidenceSeq, currentTick
            );
            stepState.activeOpId = op.opId;
            stepState.actionIssued = true;
            stepState.waitStartTick = currentTick;
            journal.markTransferClickIssued(op.opId, false);

            WorldInteractions.ActionResult res = WorldInteractions.useItem(level, companion, hand, isStoppedSupplier);
            if (!res.ok()) {
                OperationJournal.OperationRecord currentOp = journal.getOperation(op.opId);
                if (currentOp != null && (currentOp.settled || currentOp.anySyncPacketReceived)) {
                    clearStep(companion);
                    if (currentOp.settled && currentOp.effects == EffectsState.CONFIRMED) {
                        return new TickOutcome(StepExecutionStatus.SUCCEEDED, currentOp.detail, op.opId);
                    }
                    return new TickOutcome(StepExecutionStatus.UNKNOWN_EFFECTS, currentOp.detail, op.opId);
                }
                String opId = op.opId;
                journal.cancelOpBeforeClick(opId, currentTick, res.detail());
                clearStep(companion);
                return new TickOutcome(mapWorldStatus(res.status()), res.detail(), opId);
            }
            journal.markTransferClickIssued(op.opId, true);
            int targetUseTicks = step.useTicks() != null ? step.useTicks() : 0;
            if (targetUseTicks > 0 && companion.isUsingItem()) {
                stepState.activeSustainedUse = true;
                stepState.sustainedUseStartTick = currentTick;
                stepState.activeSustainedUseTargetTicks = targetUseTicks;
                return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Using item for " + targetUseTicks + " ticks", op.opId);
            }
        }

        if (stepState.activeSustainedUse) {
            if (isStoppedSupplier.getAsBoolean()) {
                clearStep(companion);
                return new TickOutcome(StepExecutionStatus.FAILED, "Stopped during sustained use_item");
            }
            if (!companion.isUsingItem()) {
                companion.inventoryMenu.broadcastChanges();
                stepState.activeSustainedUse = false;
                stepState.waitStartTick = currentTick;
            } else if (currentTick - stepState.sustainedUseStartTick >= stepState.activeSustainedUseTargetTicks) {
                companion.releaseUsingItem();
                companion.inventoryMenu.broadcastChanges();
                stepState.activeSustainedUse = false;
                stepState.waitStartTick = currentTick;
            } else {
                return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Holding item use ("
                    + (currentTick - stepState.sustainedUseStartTick) + "/" + stepState.activeSustainedUseTargetTicks + " ticks)", stepState.activeOpId);
            }
        }

        OperationJournal.OperationRecord op = journal.getOperation(stepState.activeOpId);
        if (op == null) {
            clearStep(companion);
            return new TickOutcome(StepExecutionStatus.FAILED, "use_item operation record missing");
        }
        if (op.settled && op.effects == EffectsState.CONFIRMED) {
            clearStep(companion);
            return new TickOutcome(StepExecutionStatus.SUCCEEDED, op.detail, op.opId);
        }
        if (currentTick - stepState.waitStartTick >= 30) {
            String opId = stepState.activeOpId;
            String timeoutReason = (op.anySyncPacketReceived && op.detail != null && !op.detail.isBlank())
                ? op.detail
                : "Timed out waiting for inbound use_item slot sync";
            journal.markOpMissingTimeout(op.opId, currentTick, timeoutReason);
            clearStep(companion);
            return new TickOutcome(StepExecutionStatus.UNKNOWN_EFFECTS, timeoutReason, opId);
        }
        return new TickOutcome(StepExecutionStatus.WAITING_SYNC, "Awaiting inbound use_item slot sync");
    }

    private TickOutcome executeCraft(
        ServerLevel level,
        CompanionPlayer companion,
        PlanStepDto step,
        long currentTick
    ) {
        if (!stepState.actionIssued) {
            TickOutcome blocked = checkPreWriteGuard(level, companion, step);
            if (blocked != null) {
                return blocked;
            }
            if (isStoppedSupplier.getAsBoolean()) {
                clearStep(companion);
                return new TickOutcome(StepExecutionStatus.FAILED, "Stopped before craft");
            }
            Map<String, Integer> unreservedCounts = computeAvailableCountsForJob(
                CraftingAndSmelting.countInventoryByItem(companion)
            );
            CraftingAndSmelting.CraftPrepareResult prepared = CraftingAndSmelting.prepareCraft(
                level, companion, accessPolicy, evidenceBus, step, this.openContainerPos, unreservedCounts
            );
            if (companion.containerMenu == companion.inventoryMenu) {
                clearOpenContainerTracking();
            } else if (prepared.ready() && prepared.workstationPos() != null && !prepared.usesInventory2x2()) {
                recordOpenContainer(prepared.workstationPos(), level, companion);
            }
            if (!prepared.ready()) {
                clearStep(companion);
                return new TickOutcome(mapCraftStatus(prepared.status()), prepared.detail(), null);
            }
            if (!prepared.usesInventory2x2() && !isOpenMenuAuthorizedForClick(level, companion, prepared.workstationPos(), 0L)) {
                closeOpenContainer(companion);
                clearStep(companion);
                return new TickOutcome(StepExecutionStatus.PROTECTION_DENIED,
                    "Crafting workstation is no longer authorized", null);
            }
            String dimId = level.dimension().location().toString();
            List<BlockPosDto> cluster = prepared.workstationPos() != null
                ? accessPolicy.resolveChestCluster(level, prepared.workstationPos())
                : List.of();
            OperationJournal.OperationRecord op = journal.beginMenuDeltaOp(
                OperationJournal.OpKind.CRAFT,
                stepState.activeJobId, step.id(), prepared.workstationPos(),
                prepared.menuContainerId(), prepared.containerSlotCount(),
                prepared.lookup().outputItemId(), Math.max(1, prepared.lookup().outputCount()),
                currentTick, prepared.beforeSnapshot().slots(),
                prepared.beforeSnapshot().carriedItemId(), prepared.beforeSnapshot().carriedCount(),
                dimId, cluster, prepared.menuGeneration()
            );
            stepState.activeOpId = op.opId;
            stepState.actionIssued = true;
            stepState.waitStartTick = currentTick;
            journal.markTransferClickIssued(op.opId, false);

            CraftingAndSmelting.MenuDeltaExecutionResult exec = CraftingAndSmelting.executePreparedCraftClicks(
                level, companion, accessPolicy, prepared, isStoppedSupplier, unreservedCounts
            );
            if (exec.status() == CraftingAndSmelting.ResultStatus.NO_OP) {
                journal.markMenuClickNoOp(op.opId, currentTick, exec.detail());
                clearStep(companion);
                return new TickOutcome(StepExecutionStatus.SUCCEEDED, exec.detail(), op.opId);
            }
            if (exec.status() != CraftingAndSmelting.ResultStatus.ISSUED
                && exec.changedSlots().isEmpty() && !exec.carriedChanged()) {
                String opId = op.opId;
                journal.cancelOpBeforeClick(opId, currentTick, exec.detail());
                clearStep(companion);
                return new TickOutcome(mapCraftStatus(exec.status()), exec.detail(), opId);
            }
            journal.markTransferClickIssued(op.opId, true);
            journal.setMenuClickExpectedDelta(
                op.opId, exec.changedSlots(), exec.carriedChanged(),
                exec.afterSnapshot().carriedItemId(), exec.afterSnapshot().carriedCount(), currentTick
            );
        }

        return awaitMenuDeltaReceipt(companion, currentTick, "craft");
    }

    private TickOutcome executeSmelt(
        ServerLevel level,
        CompanionPlayer companion,
        PlanStepDto step,
        long currentTick
    ) {
        int requestedCount = step.count() != null ? step.count() : 1;
        boolean allowPartial = PlanEngine.shouldAllowPartial(step);

        if ("load".equals(stepState.smeltPhase)) {
            TickOutcome blocked = checkPreWriteGuard(level, companion, step);
            if (blocked != null) {
                return blocked;
            }
            if (isStoppedSupplier.getAsBoolean()) {
                clearStep(companion);
                return new TickOutcome(StepExecutionStatus.FAILED, "Stopped before smelt");
            }
            Map<String, Integer> unreservedCounts = computeAvailableCountsForJob(
                CraftingAndSmelting.countInventoryByItem(companion)
            );
            CraftingAndSmelting.CraftPrepareResult prepared = CraftingAndSmelting.prepareSmelt(
                level, companion, accessPolicy, evidenceBus, step, this.openContainerPos, unreservedCounts
            );
            if (companion.containerMenu == companion.inventoryMenu) {
                clearOpenContainerTracking();
                stepState.activeSmeltPos = null;
            } else if (prepared.ready() && prepared.workstationPos() != null) {
                recordOpenContainer(prepared.workstationPos(), level, companion);
                stepState.activeSmeltPos = prepared.workstationPos();
            }
            if (!prepared.ready()) {
                clearStep(companion);
                return new TickOutcome(mapCraftStatus(prepared.status()), prepared.detail(), null);
            }
            if (!isOpenMenuAuthorizedForClick(level, companion, prepared.workstationPos(), 0L)) {
                closeOpenContainer(companion);
                clearStep(companion);
                return new TickOutcome(StepExecutionStatus.PROTECTION_DENIED,
                    "Furnace menu is no longer authorized", null);
            }
            stepState.expectedSmeltOutputItemId = prepared.lookup().outputItemId();
            int cookTime = Math.max(20, prepared.lookup().cookingTime() > 0 ? prepared.lookup().cookingTime() : 200);
            int batches = Math.max(1, requestedCount);
            int existingOut = 0;
            CraftingAndSmelting.FurnaceStatusSnapshot preSnap = CraftingAndSmelting.inspectFurnace(
                companion, evidenceBus, prepared.menuGeneration()
            );
            if (preSnap != null && outputMatchesExpected(preSnap.resultItemId(), stepState.expectedSmeltOutputItemId)) {
                existingOut = preSnap.resultCount();
            }
            int inputTargetCount = Math.max(0, batches - stepState.smeltCollectedTotal - existingOut);
            stepState.activeSmeltRequestedCount = batches;
            stepState.smeltMaxWaitTicks = step.maxWaitTicks() != null
                ? Math.max(20, step.maxWaitTicks())
                : Math.min(12000L, (long) batches * cookTime + 120L);

            String dimId = level.dimension().location().toString();
            List<BlockPosDto> cluster = prepared.workstationPos() != null
                ? accessPolicy.resolveChestCluster(level, prepared.workstationPos())
                : List.of();
            OperationJournal.OperationRecord op = journal.beginMenuDeltaOp(
                OperationJournal.OpKind.SMELT_LOAD,
                stepState.activeJobId, step.id(), prepared.workstationPos(),
                prepared.menuContainerId(), prepared.containerSlotCount(),
                prepared.lookup().outputItemId(), batches,
                currentTick, prepared.beforeSnapshot().slots(),
                prepared.beforeSnapshot().carriedItemId(), prepared.beforeSnapshot().carriedCount(),
                dimId, cluster, prepared.menuGeneration()
            );
            stepState.activeOpId = op.opId;
            stepState.actionIssued = true;
            stepState.waitStartTick = currentTick;
            journal.markTransferClickIssued(op.opId, false);

            CraftingAndSmelting.MenuDeltaExecutionResult load = CraftingAndSmelting.executeSmeltLoadClicks(
                level, companion, accessPolicy, prepared, step.fuelItemId(), inputTargetCount, isStoppedSupplier, unreservedCounts
            );
            if (load.status() == CraftingAndSmelting.ResultStatus.NO_OP) {
                journal.markMenuClickNoOp(op.opId, currentTick, load.detail());
                stepState.activeOpId = null;
                stepState.actionIssued = false;
                stepState.smeltPhase = "cooking";
                stepState.smeltWaitStartTick = currentTick;
                return new TickOutcome(StepExecutionStatus.WAITING_FURNACE, "Furnace already loaded; waiting for smelting");
            }
            if (load.status() != CraftingAndSmelting.ResultStatus.ISSUED
                && load.changedSlots().isEmpty() && !load.carriedChanged()) {
                String opId = op.opId;
                journal.cancelOpBeforeClick(opId, currentTick, load.detail());
                clearStep(companion);
                return new TickOutcome(mapCraftStatus(load.status()), load.detail(), opId);
            }
            if (load.detail().contains("No valid fuel")) {
                stepState.smeltNoFuelWarned = true;
            }
            journal.markTransferClickIssued(op.opId, true);
            journal.setMenuClickExpectedDelta(
                op.opId, load.changedSlots(), load.carriedChanged(),
                load.afterSnapshot().carriedItemId(), load.afterSnapshot().carriedCount(), currentTick
            );
            stepState.smeltPhase = "await_load_sync";
            return new TickOutcome(StepExecutionStatus.WAITING_SYNC, "Awaiting inbound smelt_load sync", op.opId);
        }

        if ("await_load_sync".equals(stepState.smeltPhase)) {
            TickOutcome sync = pollMenuDeltaReceipt(companion, currentTick, "smelt_load");
            if (sync.status() == StepExecutionStatus.SUCCEEDED) {
                long currentMenuGen = evidenceBus != null ? evidenceBus.getCurrentMenuGeneration() : 0L;
                CraftingAndSmelting.FurnaceStatusSnapshot postLoad = CraftingAndSmelting.inspectFurnace(
                    companion, evidenceBus, currentMenuGen
                );
                if (postLoad != null && postLoad.inputCount() == 0 && postLoad.resultCount() == 0 && !postLoad.isLit()) {
                    clearStep(companion);
                    return new TickOutcome(StepExecutionStatus.INSUFFICIENT_STOCK,
                        "Furnace load confirmed with no input remaining", sync.opId());
                }
                stepState.activeOpId = null;
                stepState.actionIssued = false;
                stepState.smeltPhase = "cooking";
                stepState.smeltWaitStartTick = currentTick;
                return new TickOutcome(StepExecutionStatus.WAITING_FURNACE, "Furnace loaded; waiting for cooking completion", sync.opId());
            }
            return sync;
        }

        if ("cooking".equals(stepState.smeltPhase)) {
            if (isStoppedSupplier.getAsBoolean()) {
                clearStep(companion);
                return new TickOutcome(StepExecutionStatus.FAILED, "Stopped while waiting on furnace");
            }
            long currentMenuGen = evidenceBus != null ? evidenceBus.getCurrentMenuGeneration() : 0L;
            if (stepState.activeSmeltPos != null && !stepState.activeSmeltPos.equals(openContainerPos)) {
                clearStep(companion);
                return new TickOutcome(StepExecutionStatus.FAILED, "Furnace target changed while smelting");
            }
            if (openContainerMenuGen > 0L && currentMenuGen != openContainerMenuGen) {
                clearStep(companion);
                return new TickOutcome(StepExecutionStatus.FAILED,
                    "Furnace menu changed/reopened (expected gen=" + openContainerMenuGen + ", current=" + currentMenuGen + ")");
            }
            if (!isOpenMenuAuthorizedForClick(level, companion, stepState.activeSmeltPos, 0L)) {
                return denyMenuAccess(companion, stepState.activeSmeltPos != null
                    ? "Furnace at " + stepState.activeSmeltPos.key() + " is no longer authorized"
                    : "Furnace origin is no longer authorized");
            }
            CraftingAndSmelting.FurnaceStatusSnapshot status = CraftingAndSmelting.inspectFurnace(
                companion, evidenceBus, currentMenuGen
            );
            if (status == null) {
                clearStep(companion);
                return new TickOutcome(StepExecutionStatus.FAILED, "Furnace menu closed while smelting");
            }
            if (status.resultCount() > 0 && !outputMatchesExpected(status.resultItemId(), stepState.expectedSmeltOutputItemId)) {
                return finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                    "Furnace output slot holds unrelated item " + status.resultItemId()
                        + " (expected " + stepState.expectedSmeltOutputItemId + ")"));
            }
            long waited = currentTick - stepState.smeltWaitStartTick;
            int remaining = Math.max(0, stepState.activeSmeltRequestedCount - stepState.smeltCollectedTotal);
            boolean readyToCollect = status.resultCount() >= remaining
                || (status.resultCount() > 0 && status.inputCount() == 0 && !status.isLit())
                || (status.resultCount() > 0 && waited >= stepState.smeltMaxWaitTicks);
            if (readyToCollect) {
                return issueSmeltCollect(level, companion, step, currentTick, currentMenuGen, status);
            }
            if (status.inputCount() > 0 && !status.isLit() && status.fuelCount() == 0) {
                if (!stepState.smeltNoFuelWarned && stepState.smeltFuelRefillAttempts < 16) {
                    stepState.smeltFuelRefillAttempts++;
                    stepState.smeltPhase = "load";
                    return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Furnace needs fuel refill");
                }
                if (status.resultCount() > 0) {
                    return issueSmeltCollect(level, companion, step, currentTick, currentMenuGen, status);
                }
                clearStep(companion);
                return new TickOutcome(StepExecutionStatus.INSUFFICIENT_STOCK, "Furnace ran out of fuel before producing output");
            }
            if (waited >= stepState.smeltMaxWaitTicks) {
                clearStep(companion);
                return new TickOutcome(StepExecutionStatus.FAILED, "Furnace smelting timed out after " + waited + " ticks");
            }
            return new TickOutcome(StepExecutionStatus.WAITING_FURNACE,
                "Smelting progress " + status.cookProgress() + "/" + status.cookTotalTime()
                    + " (out=" + status.resultCount() + ", lit=" + status.isLit() + ")");
        }

        // await_collect_sync
        TickOutcome sync = pollMenuDeltaReceipt(companion, currentTick, "smelt_collect");
        if (sync.status() == StepExecutionStatus.SUCCEEDED) {
            String opId = sync.opId();
            OperationJournal.OperationRecord settledOp = opId != null ? journal.getOperation(opId) : null;
            int remainingNeeded = Math.max(0, requestedCount - stepState.smeltCollectedTotal);
            int confirmedDelta = computeConfirmedSmeltCollectDelta(
                settledOp, stepState.expectedSmeltOutputItemId, remainingNeeded > 0 ? remainingNeeded : requestedCount
            );
            int totalCollected = stepState.smeltCollectedTotal + confirmedDelta;
            clearStep(companion);
            if (!allowPartial && totalCollected < requestedCount) {
                return new TickOutcome(StepExecutionStatus.INSUFFICIENT_STOCK,
                    "Smelted only " + totalCollected + "/" + requestedCount, opId);
            }
            return new TickOutcome(StepExecutionStatus.SUCCEEDED,
                "Confirmed smelt collect of " + totalCollected + " item(s)", opId);
        }
        return sync;
    }

    private TickOutcome issueSmeltCollect(
        ServerLevel level,
        CompanionPlayer companion,
        PlanStepDto step,
        long currentTick,
        long currentMenuGen,
        CraftingAndSmelting.FurnaceStatusSnapshot status
    ) {
        TickOutcome blocked = checkPreWriteGuard(level, companion, step);
        if (blocked != null) {
            return blocked;
        }
        if (stepState.activeSmeltPos != null && !stepState.activeSmeltPos.equals(openContainerPos)) {
            clearStep(companion);
            return new TickOutcome(StepExecutionStatus.FAILED, "Furnace target changed before collect");
        }
        if (openContainerMenuGen > 0L && currentMenuGen != openContainerMenuGen) {
            clearStep(companion);
            return new TickOutcome(StepExecutionStatus.FAILED,
                "Furnace menu changed/reopened before collect (expected gen=" + openContainerMenuGen + ", current=" + currentMenuGen + ")");
        }
        if (!isOpenMenuAuthorizedForClick(level, companion, stepState.activeSmeltPos, 0L)) {
            closeOpenContainer(companion);
            clearStep(companion);
            return new TickOutcome(StepExecutionStatus.PROTECTION_DENIED,
                "Furnace menu is no longer authorized before collect");
        }
        if (!outputMatchesExpected(status.resultItemId(), stepState.expectedSmeltOutputItemId)) {
            return finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                "Furnace output slot holds unrelated item " + status.resultItemId()
                    + " (expected " + stepState.expectedSmeltOutputItemId + ")"));
        }
        int remainingNeeded = Math.max(0, stepState.activeSmeltRequestedCount - stepState.smeltCollectedTotal);
        if (remainingNeeded <= 0) {
            int doneTotal = stepState.smeltCollectedTotal;
            clearStep(companion);
            return new TickOutcome(StepExecutionStatus.SUCCEEDED,
                "Confirmed smelt collect of " + doneTotal + " item(s)");
        }
        if (!(companion.containerMenu instanceof AbstractFurnaceMenu furnaceMenu)) {
            clearStep(companion);
            return new TickOutcome(StepExecutionStatus.FAILED, "Furnace menu not open for smelt_collect");
        }
        ItemStack resultStack = furnaceMenu.slots.get(AbstractFurnaceMenu.RESULT_SLOT).getItem();
        if (resultStack.isEmpty()) {
            clearStep(companion);
            return new TickOutcome(StepExecutionStatus.INSUFFICIENT_STOCK, "Furnace output slot is empty");
        }
        int freeCap = MenuTransfers.computeFreeCapacity(
            furnaceMenu, AbstractFurnaceMenu.SLOT_COUNT, furnaceMenu.slots.size(), resultStack
        );
        if (freeCap <= 0) {
            clearStep(companion);
            return new TickOutcome(StepExecutionStatus.INSUFFICIENT_STOCK,
                "Companion inventory has 0 free capacity for " + status.resultItemId());
        }
        int expectedCollect = Math.min(resultStack.getCount(), Math.min(freeCap, remainingNeeded));
        // Flush any newly smelted output into remoteSlots before snapshotting baseline so clicking RESULT_SLOT emits genuine slot delta packets.
        companion.containerMenu.broadcastChanges();
        MenuTransfers.MenuSnapshot before = MenuTransfers.captureAllMenuSlotCounts(companion);
        String dimId = level.dimension().location().toString();
        List<BlockPosDto> cluster = stepState.activeSmeltPos != null ? accessPolicy.resolveChestCluster(level, stepState.activeSmeltPos) : List.of();
        OperationJournal.OperationRecord op = journal.beginMenuDeltaOp(
            OperationJournal.OpKind.SMELT_COLLECT,
            stepState.activeJobId, step.id(), stepState.activeSmeltPos,
            before.containerId(), before.containerSlotCount(),
            status.resultItemId(), Math.max(1, Math.min(resultStack.getCount(), freeCap)),
            currentTick, before.slots(), before.carriedItemId(), before.carriedCount(),
            dimId, cluster, currentMenuGen
        );
        stepState.activeOpId = op.opId;
        stepState.actionIssued = true;
        stepState.waitStartTick = currentTick;
        stepState.smeltLastCollectCount = expectedCollect;
        journal.markTransferClickIssued(op.opId, false);

        CraftingAndSmelting.MenuDeltaExecutionResult collect = CraftingAndSmelting.executeSmeltCollectClick(
            level, companion, accessPolicy, stepState.activeSmeltPos,
            step.expectedMenuGen() != null ? step.expectedMenuGen() : 0L,
            currentMenuGen, stepState.expectedSmeltOutputItemId, remainingNeeded, isStoppedSupplier
        );
        if (collect.status() == CraftingAndSmelting.ResultStatus.NO_OP) {
            journal.markMenuClickNoOp(op.opId, currentTick, collect.detail());
            clearStep(companion);
            return new TickOutcome(StepExecutionStatus.INSUFFICIENT_STOCK, collect.detail(), op.opId);
        }
        if (collect.status() != CraftingAndSmelting.ResultStatus.ISSUED) {
            String opId = op.opId;
            journal.cancelOpBeforeClick(opId, currentTick, collect.detail());
            clearStep(companion);
            return new TickOutcome(mapCraftStatus(collect.status()), collect.detail(), opId);
        }
        journal.markTransferClickIssued(op.opId, true);
        journal.setMenuClickExpectedDelta(
            op.opId, collect.changedSlots(), collect.carriedChanged(),
            collect.afterSnapshot().carriedItemId(), collect.afterSnapshot().carriedCount(), currentTick
        );
        stepState.smeltPhase = "await_collect_sync";
        return new TickOutcome(StepExecutionStatus.WAITING_SYNC, "Awaiting inbound smelt_collect sync", op.opId);
    }

    private TickOutcome executeEat(
        ServerLevel level,
        CompanionPlayer companion,
        PlanStepDto step,
        long currentTick
    ) {
        InteractionHand hand = parseHand(step.hand());
        if (hand == null) {
            clearStep(companion);
            return new TickOutcome(StepExecutionStatus.FAILED, "Invalid eat hand: " + step.hand());
        }
        if (!stepState.actionIssued) {
            TickOutcome blocked = checkPreWriteGuard(level, companion, step);
            if (blocked != null) {
                return blocked;
            }
            if (isStoppedSupplier.getAsBoolean()) {
                clearStep(companion);
                return new TickOutcome(StepExecutionStatus.FAILED, "Stopped before eat");
            }
            Map<String, Integer> unreservedCounts = computeAvailableCountsForJob(
                CraftingAndSmelting.countInventoryByItem(companion)
            );
            String chosenFoodId = selectUnreservedEdibleItemId(companion, hand, step.itemId(), step.itemTag(), unreservedCounts);
            if (chosenFoodId == null) {
                clearStep(companion);
                return new TickOutcome(StepExecutionStatus.INSUFFICIENT_STOCK,
                    "No unreserved edible item matching " + itemLabel(step) + " in inventory");
            }
            EntityAndSurvivalInteractions.FoodSelectResult food = EntityAndSurvivalInteractions.prepareEdibleHand(
                companion, hand, chosenFoodId, null
            );
            if (!food.ok()) {
                clearStep(companion);
                return new TickOutcome(mapEntityStatus(food.status()), food.detail());
            }
            String dimId = level.dimension().location().toString();
            OperationJournal.OperationRecord op = journal.beginEatOp(
                stepState.activeJobId, step.id(), dimId, food.itemId(), food.menuSlotIndex(), food.count(),
                companion.getFoodData().getFoodLevel(), companion.getHealth(),
                companion.getFoodData().getSaturationLevel(), !food.alwaysEdible(), currentTick
            );
            stepState.activeOpId = op.opId;
            stepState.actionIssued = true;
            stepState.waitStartTick = currentTick;
            journal.markTransferClickIssued(op.opId, false);

            WorldInteractions.ActionResult res = WorldInteractions.useItem(level, companion, food.hand(), isStoppedSupplier);
            if (!res.ok()) {
                String opId = op.opId;
                journal.cancelOpBeforeClick(opId, currentTick, res.detail());
                clearStep(companion);
                return new TickOutcome(mapWorldStatus(res.status()), res.detail(), opId);
            }
            journal.markTransferClickIssued(op.opId, true);
            if (companion.isUsingItem()) {
                stepState.activeSustainedUse = true;
                stepState.sustainedUseStartTick = currentTick;
                stepState.activeSustainedUseTargetTicks = Math.max(
                    food.useDurationTicks(), step.useTicks() != null ? step.useTicks() : 0
                );
                return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Eating " + food.itemId(), op.opId);
            }
        }

        if (stepState.activeSustainedUse) {
            if (isStoppedSupplier.getAsBoolean()) {
                clearStep(companion);
                return new TickOutcome(StepExecutionStatus.FAILED, "Stopped while eating");
            }
            if (companion.isUsingItem()) {
                if (currentTick - stepState.sustainedUseStartTick > stepState.activeSustainedUseTargetTicks + 40L) {
                    companion.stopUsingItem();
                    stepState.activeSustainedUse = false;
                    stepState.waitStartTick = currentTick;
                } else {
                    return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Eating in progress", stepState.activeOpId);
                }
            } else {
                companion.inventoryMenu.broadcastChanges();
                stepState.activeSustainedUse = false;
                stepState.waitStartTick = currentTick;
            }
        }

        OperationJournal.OperationRecord op = journal.getOperation(stepState.activeOpId);
        if (op == null) {
            clearStep(companion);
            return new TickOutcome(StepExecutionStatus.FAILED, "eat operation record missing");
        }
        if (op.settled && op.effects == EffectsState.CONFIRMED) {
            clearStep(companion);
            return new TickOutcome(StepExecutionStatus.SUCCEEDED, op.detail, op.opId);
        }
        if (currentTick - stepState.waitStartTick >= 30) {
            String opId = stepState.activeOpId;
            journal.markOpMissingTimeout(op.opId, currentTick, "Timed out waiting for inbound eat slot and health/food sync");
            clearStep(companion);
            return new TickOutcome(StepExecutionStatus.UNKNOWN_EFFECTS,
                "Missing inbound eat slot or health/food packet; effects remain unknown", opId);
        }
        return new TickOutcome(StepExecutionStatus.WAITING_SYNC, "Awaiting inbound eat slot and health/food sync");
    }

    private TickOutcome executeAttackEntity(
        ServerLevel level,
        CompanionPlayer companion,
        @Nullable ServerPlayer boundOwner,
        PlanStepDto step,
        long currentTick
    ) {
        if (!stepState.actionIssued) {
            TickOutcome blocked = checkPreWriteGuard(level, companion, step);
            if (blocked != null) {
                return blocked;
            }
            if (isStoppedSupplier.getAsBoolean()) {
                clearStep(companion);
                return new TickOutcome(StepExecutionStatus.FAILED, "Stopped before attack_entity");
            }
            double reach = step.range() != null ? step.range() : EntityAndSurvivalInteractions.DEFAULT_ATTACK_REACH;
            EntityAndSurvivalInteractions.EntityCheckResult check = EntityAndSurvivalInteractions.checkAttackPreconditions(
                level, companion, accessPolicy, boundOwner, step.entityUuid(), step.entityType(), reach
            );
            if (check.status() == EntityAndSurvivalInteractions.Status.IN_PROGRESS) {
                return new TickOutcome(StepExecutionStatus.IN_PROGRESS, check.detail());
            }
            if (!check.ok()) {
                clearStep(companion);
                return new TickOutcome(mapEntityStatus(check.status()), check.detail());
            }
            Entity target = check.entity();
            String dimId = level.dimension().location().toString();
            OperationJournal.OperationRecord op = journal.beginAttackEntityOp(
                stepState.activeJobId, step.id(), dimId, target.getId(), target.getUUID(),
                EntityAndSurvivalInteractions.entityTypeIdOf(target), companion.getId(), currentTick
            );
            stepState.activeOpId = op.opId;
            stepState.actionIssued = true;
            stepState.waitStartTick = currentTick;
            journal.markTransferClickIssued(op.opId, false);

            EntityAndSurvivalInteractions.ActionStatusResult res = EntityAndSurvivalInteractions.performAttack(companion, target);
            if (!res.ok()) {
                String opId = op.opId;
                journal.cancelOpBeforeClick(opId, currentTick, res.detail());
                clearStep(companion);
                return new TickOutcome(mapEntityStatus(res.status()), res.detail(), opId);
            }
            journal.markTransferClickIssued(op.opId, true);
        }

        return awaitSimpleReceipt(companion, currentTick, "attack_entity", "damage packet");
    }

    private TickOutcome executeUseEntity(
        ServerLevel level,
        CompanionPlayer companion,
        PlanStepDto step,
        long currentTick
    ) {
        InteractionHand hand = parseHand(step.hand());
        if (hand == null) {
            clearStep(companion);
            return new TickOutcome(StepExecutionStatus.FAILED, "Invalid use_entity hand: " + step.hand());
        }
        if (!stepState.actionIssued) {
            TickOutcome blocked = checkPreWriteGuard(level, companion, step);
            if (blocked != null) {
                return blocked;
            }
            if (isStoppedSupplier.getAsBoolean()) {
                clearStep(companion);
                return new TickOutcome(StepExecutionStatus.FAILED, "Stopped before use_entity");
            }
            double reach = step.range() != null ? step.range() : EntityAndSurvivalInteractions.MAX_ENTITY_REACH;
            EntityAndSurvivalInteractions.EntityCheckResult check = EntityAndSurvivalInteractions.checkUseEntityPreconditions(
                level, companion, accessPolicy, step.entityUuid(), step.entityType(), reach, false
            );
            if (!check.ok()) {
                clearStep(companion);
                return new TickOutcome(mapEntityStatus(check.status()), check.detail());
            }
            Entity target = check.entity();
            ItemStack held = companion.getItemInHand(hand);
            int menuSlot = (hand == InteractionHand.OFF_HAND) ? 45 : (36 + companion.getInventory().selected);
            String dimId = level.dimension().location().toString();
            long baselineMenuGen = evidenceBus != null ? evidenceBus.getCurrentMenuGeneration() : 0L;
            String sessionId = evidenceBus != null ? evidenceBus.getConnectionSessionId() : null;
            OperationJournal.OperationRecord op = journal.beginUseEntityOp(
                stepState.activeJobId, step.id(), dimId, target.getId(), target.getUUID(),
                EntityAndSurvivalInteractions.entityTypeIdOf(target), companion.getId(),
                menuSlot, PacketEvidenceBus.itemIdOf(held), held.isEmpty() ? 0 : held.getCount(),
                baselineMenuGen, sessionId, currentTick
            );
            stepState.activeOpId = op.opId;
            stepState.actionIssued = true;
            stepState.waitStartTick = currentTick;
            journal.markTransferClickIssued(op.opId, false);

            EntityAndSurvivalInteractions.ActionStatusResult res;
            if (evidenceBus != null) {
                evidenceBus.beginInteractionContext(op.opId, dimId, null, target.getId(), sessionId);
            }
            try {
                res = EntityAndSurvivalInteractions.performInteractEntity(companion, target, hand);
            } finally {
                if (evidenceBus != null) {
                    evidenceBus.endInteractionContext();
                }
            }
            long afterMenuGen = evidenceBus != null ? evidenceBus.getCurrentMenuGeneration() : 0L;
            if (companion.containerMenu != companion.inventoryMenu && afterMenuGen != baselineMenuGen) {
                // Entity menu does not belong to a previously opened block coordinate.
                clearOpenContainerTracking();
            }
            if (!res.ok()) {
                String opId = op.opId;
                journal.cancelOpBeforeClick(opId, currentTick, res.detail());
                clearStep(companion);
                return new TickOutcome(mapEntityStatus(res.status()), res.detail(), opId);
            }
            journal.markTransferClickIssued(op.opId, true);
        }

        return awaitSimpleReceipt(companion, currentTick, "use_entity", "inbound entity/open/slot evidence");
    }

    private TickOutcome executeSleep(
        ServerLevel level,
        CompanionPlayer companion,
        PlanStepDto step,
        long currentTick
    ) {
        if (!stepState.actionIssued) {
            TickOutcome blocked = checkPreWriteGuard(level, companion, step);
            if (blocked != null) {
                return blocked;
            }
            if (isStoppedSupplier.getAsBoolean()) {
                clearStep(companion);
                return new TickOutcome(StepExecutionStatus.FAILED, "Stopped before sleep");
            }
            stepState.sleepMaxWaitTicks = step.maxWaitTicks() != null ? step.maxWaitTicks() : 0;
            String dimId = level.dimension().location().toString();
            final String[] createdOpId = {null};
            EntityAndSurvivalInteractions.SleepStartResult res = EntityAndSurvivalInteractions.startSleepInNearestOrTargetBed(
                level, companion, accessPolicy, step.targetPos(), headDto -> {
                    OperationJournal.OperationRecord op = journal.beginSleepOp(
                        stepState.activeJobId, step.id(), dimId, headDto, companion.getId(), currentTick
                    );
                    createdOpId[0] = op.opId;
                    stepState.activeOpId = op.opId;
                    stepState.actionIssued = true;
                    stepState.waitStartTick = currentTick;
                    journal.markTransferClickIssued(op.opId, false);
                }
            );
            if (!res.ok()) {
                String opId = createdOpId[0];
                if (opId != null) {
                    journal.cancelOpBeforeClick(opId, currentTick, res.detail());
                }
                clearStep(companion);
                return new TickOutcome(mapEntityStatus(res.status()), res.detail(), opId);
            }
            if (createdOpId[0] != null) {
                journal.markTransferClickIssued(createdOpId[0], true);
            }
        }

        if (!stepState.sleepConfirmedOnce) {
            OperationJournal.OperationRecord op = journal.getOperation(stepState.activeOpId);
            if (op == null) {
                clearStep(companion);
                return new TickOutcome(StepExecutionStatus.FAILED, "sleep operation record missing");
            }
            if (op.settled && op.effects == EffectsState.CONFIRMED) {
                stepState.sleepConfirmedOnce = true;
                stepState.sleepConfirmedTick = currentTick;
                if (stepState.sleepMaxWaitTicks <= 0) {
                    clearStep(companion);
                    return new TickOutcome(StepExecutionStatus.SUCCEEDED, op.detail, op.opId);
                }
                return new TickOutcome(StepExecutionStatus.SLEEPING, op.detail, op.opId);
            }
            if (currentTick - stepState.waitStartTick >= 30) {
                String opId = stepState.activeOpId;
                journal.markOpMissingTimeout(op.opId, currentTick, "Timed out waiting for SleepStateEvidence");
                clearStep(companion);
                return new TickOutcome(StepExecutionStatus.UNKNOWN_EFFECTS,
                    "Missing inbound SleepStateEvidence for companion; effects remain unknown", opId);
            }
            return new TickOutcome(StepExecutionStatus.WAITING_SYNC, "Awaiting inbound SleepStateEvidence");
        }

        if (isStoppedSupplier.getAsBoolean()) {
            clearStep(companion);
            return new TickOutcome(StepExecutionStatus.FAILED, "Stopped while sleeping");
        }
        if (!companion.isSleeping() || currentTick - stepState.stepDispatchedTick >= Math.max(0, stepState.sleepMaxWaitTicks - 1)) {
            String opId = stepState.activeOpId;
            clearStep(companion);
            return new TickOutcome(StepExecutionStatus.SUCCEEDED, "Sleep completed", opId);
        }
        return new TickOutcome(StepExecutionStatus.SLEEPING, "Companion sleeping", stepState.activeOpId);
    }

    private TickOutcome executeMountEntity(
        ServerLevel level,
        CompanionPlayer companion,
        PlanStepDto step,
        long currentTick
    ) {
        if (!stepState.actionIssued) {
            TickOutcome blocked = checkPreWriteGuard(level, companion, step);
            if (blocked != null) {
                return blocked;
            }
            if (isStoppedSupplier.getAsBoolean()) {
                clearStep(companion);
                return new TickOutcome(StepExecutionStatus.FAILED, "Stopped before mount_entity");
            }
            double reach = step.range() != null ? step.range() : EntityAndSurvivalInteractions.MAX_ENTITY_REACH;
            EntityAndSurvivalInteractions.EntityCheckResult check = EntityAndSurvivalInteractions.checkUseEntityPreconditions(
                level, companion, accessPolicy, step.entityUuid(), step.entityType(), reach, true
            );
            if (!check.ok()) {
                clearStep(companion);
                return new TickOutcome(mapEntityStatus(check.status()), check.detail());
            }
            Entity target = check.entity();
            companion.setShiftKeyDown(false);
            String dimId = level.dimension().location().toString();
            OperationJournal.OperationRecord op = journal.beginMountOp(
                stepState.activeJobId, step.id(), dimId, target.getId(), target.getUUID(),
                EntityAndSurvivalInteractions.entityTypeIdOf(target), companion.getId(), currentTick
            );
            stepState.activeOpId = op.opId;
            stepState.actionIssued = true;
            stepState.waitStartTick = currentTick;
            journal.markTransferClickIssued(op.opId, false);

            EntityAndSurvivalInteractions.ActionStatusResult res = EntityAndSurvivalInteractions.performInteractEntity(
                companion, target, InteractionHand.MAIN_HAND
            );
            if (!res.ok() && !companion.isPassenger()) {
                String opId = op.opId;
                journal.cancelOpBeforeClick(opId, currentTick, res.detail());
                clearStep(companion);
                return new TickOutcome(mapEntityStatus(res.status()), res.detail(), opId);
            }
            journal.markTransferClickIssued(op.opId, true);
        }

        return awaitSimpleReceipt(companion, currentTick, "mount_entity", "EntityMountEvidence");
    }

    private TickOutcome executeDismount(
        ServerLevel level,
        CompanionPlayer companion,
        PlanStepDto step,
        long currentTick
    ) {
        if (!stepState.actionIssued) {
            TickOutcome blocked = checkPreWriteGuard(level, companion, step);
            if (blocked != null) {
                return blocked;
            }
            if (isStoppedSupplier.getAsBoolean()) {
                clearStep(companion);
                return new TickOutcome(StepExecutionStatus.FAILED, "Stopped before dismount");
            }
            if (!companion.isPassenger() || companion.getVehicle() == null) {
                clearStep(companion);
                return new TickOutcome(StepExecutionStatus.SUCCEEDED, "Companion is not riding any entity");
            }
            Entity vehicle = companion.getVehicle();
            BlockPosDto landing = EntityAndSurvivalInteractions.findSafeDismountLanding(level, vehicle.blockPosition());
            if (landing == null) {
                clearStep(companion);
                return new TickOutcome(StepExecutionStatus.FAILED, "No safe landing spot found to dismount");
            }
            String dimId = level.dimension().location().toString();
            OperationJournal.OperationRecord op = journal.beginDismountOp(
                stepState.activeJobId, step.id(), dimId, vehicle.getId(), vehicle.getUUID(),
                EntityAndSurvivalInteractions.entityTypeIdOf(vehicle), companion.getId(), currentTick
            );
            stepState.activeOpId = op.opId;
            stepState.actionIssued = true;
            stepState.waitStartTick = currentTick;
            journal.markTransferClickIssued(op.opId, false);

            companion.stopRiding();
            journal.markTransferClickIssued(op.opId, true);
        }

        return awaitSimpleReceipt(companion, currentTick, "dismount", "EntityMountEvidence");
    }

    private TickOutcome executeStage6Delegated(
        CompanionPlayer companion,
        @Nullable ServerPlayer boundOwner,
        PlanStepDto step,
        long currentTick
    ) {
        String jobId = stepState.activeJobId;
        clearStep(companion);
        if (stage6StepHandler != null) {
            return stage6StepHandler.handle(jobId, step, boundOwner, currentTick);
        }
        if ("propose_opportunistic".equals(step.type())) {
            return new TickOutcome(
                StepExecutionStatus.OPPORTUNISTIC_PENDING,
                "Proposal '" + step.proposalId() + "' awaiting explicit owner approval",
                null
            );
        }
        return new TickOutcome(
            StepExecutionStatus.FAILED,
            step.type() + " requires Phase 3 Stage6StepHandler wiring",
            null
        );
    }

    private TickOutcome awaitMenuDeltaReceipt(CompanionPlayer companion, long currentTick, String label) {
        return pollMenuDeltaReceipt(companion, currentTick, label);
    }

    private TickOutcome suspendMenuReceipt(CompanionPlayer companion, String detail) {
        ReceiptContinuation suspended = switch (stepState.activeStep.type()) {
            case "smelt" -> new SmeltContinuation(stepState.activeStep, stepState.activeOpId, stepState.activeSmeltRequestedCount,
                stepState.smeltMaxWaitTicks, stepState.smeltFuelRefillAttempts, stepState.smeltNoFuelWarned);
            case "transfer_item" -> new TransferContinuation(stepState.activeStep, stepState.activeOpId,
                List.copyOf(stepState.pendingAllocations), stepState.pendingAllocationIndex, stepState.allocationRequestedTotal);
            default -> null;
        };
        String opId = stepState.activeOpId;
        clearStep(companion);
        return new TickOutcome(StepExecutionStatus.UNKNOWN_EFFECTS, detail, opId, suspended);
    }

    private boolean sameExecutionContext(OperationJournal.OperationRecord op, ServerLevel level, String connectionId) {
        return level != null && AccessPolicy.dimensionIdOf(level).equals(op.dimensionId)
            && evidenceBus != null && evidenceBus.getConnectionSessionId().equals(connectionId);
    }

    private void restoreHarvest(@Nullable HarvestLoopPlanner.HarvestSession harvest, String dimensionId) {
        if (harvest == null) return;
        stepState.harvestSession = harvest;
        stepState.harvestDimId = dimensionId;
        stepState.harvestScanDone = true;
        lastHarvestSummary = harvest.summary();
    }

    public TickOutcome resumeReceipt(String jobId, String opId, @Nullable ReceiptContinuation saved,
                                         ServerLevel level, CompanionPlayer companion, long currentTick) {
        OperationJournal.OperationRecord op = journal.getOperation(opId);
        if (saved == null || !opId.equals(saved.opId()) || op == null || !jobId.equals(op.jobId)
            || !saved.step().id().equals(op.stepId) || !op.settled || op.effects != EffectsState.CONFIRMED
            || companion == null || isStoppedSupplier.getAsBoolean()) {
            return new TickOutcome(StepExecutionStatus.FAILED, "Missing matching operation continuation");
        }
        if (saved instanceof SwapContinuation swap) {
            if (op.kind != OperationJournal.OpKind.MENU_CLICK || op.menuContainerId != 0
                || !op.menuClickConfirmed || companion.containerMenu != companion.inventoryMenu
                || !companion.inventoryMenu.getCarried().isEmpty()
                || !sameExecutionContext(op, level, swap.connectionId())) {
                return new TickOutcome(StepExecutionStatus.FAILED, "Original self swap context is no longer valid", opId);
            }
            var liveSlots = MenuTransfers.captureAllMenuSlotCounts(companion).slots();
            for (var changed : op.expectedChangedSlots.entrySet()) {
                if (!changed.getValue().equals(liveSlots.get(changed.getKey()))) {
                    return new TickOutcome(StepExecutionStatus.FAILED, "Swapped slots changed before resume", opId);
                }
            }
            startStep(jobId, swap.step(), currentTick);
            restoreHarvest(swap.harvest(), op.dimensionId);
            stepState.pendingSwapOpId = opId;
            stepState.pendingSwapConnectionId = swap.connectionId();
            stepState.pendingSwapTargetHotbar = swap.targetHotbar();
            stepState.pendingSwapIsStaging = swap.staging();
            stepState.actionIssued = true;
            return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Resuming after confirmed self swap", opId);
        }
        if (saved instanceof HarvestBreakContinuation broken) {
            if (op.kind != OperationJournal.OpKind.BREAK_BLOCK || !sameExecutionContext(op, level, op.connectionSessionId)
                || broken.harvest().targetState(op.containerPos) != HarvestLoopPlanner.TargetState.UNRESOLVED) {
                return new TickOutcome(StepExecutionStatus.FAILED, "Original harvest context is no longer valid", opId);
            }
            startStep(jobId, broken.step(), currentTick);
            restoreHarvest(broken.harvest(), op.dimensionId);
            stepState.activeOpId = opId;
            stepState.activeHarvestTargetPos = op.containerPos;
            stepState.harvestNeighborSnapshot = broken.neighbors();
            stepState.actionIssued = true;
            return pollHarvestBreakReceipt(level, companion, currentTick);
        }
        boolean moreClicks = op.kind == OperationJournal.OpKind.SMELT_LOAD
            || (saved instanceof TransferContinuation transfer && transfer.index() + 1 < transfer.allocations().size());
        if (moreClicks && (op.containerPos == null || !op.containerPos.equals(openContainerPos)
            || op.menuContainerId != companion.containerMenu.containerId || op.menuGeneration != openContainerMenuGen
            || !isOpenMenuAuthorizedForClick(level, companion, op.containerPos, op.menuGeneration))) {
            return new TickOutcome(StepExecutionStatus.PROTECTION_DENIED, "Original menu is no longer authorized");
        }
        // Re-enter after dispatch. The normal receipt branch checks the delta and
        // advances the allocation index, so the completed click cannot run twice.
        if (saved instanceof TransferContinuation transfer
            && (op.kind == OperationJournal.OpKind.TAKE || op.kind == OperationJournal.OpKind.PUT)) {
            startStep(jobId, saved.step(), currentTick);
            stepState.activeOpId = opId;
            stepState.actionIssued = true;
            stepState.pendingAllocations = transfer.allocations();
            stepState.pendingAllocationIndex = transfer.index();
            stepState.allocationsInitialized = true;
            stepState.allocationConfirmedTotal = op.priorAllocationCount;
            stepState.allocationRequestedTotal = transfer.requested();
            stepState.activeResolvedItemId = op.itemId;
            return executeTransferItem(level, companion, saved.step(), currentTick);
        }
        if (saved instanceof SmeltContinuation smelt
            && (op.kind == OperationJournal.OpKind.SMELT_LOAD || op.kind == OperationJournal.OpKind.SMELT_COLLECT)) {
            startStep(jobId, saved.step(), currentTick);
            stepState.activeSmeltPos = op.containerPos;
            stepState.activeOpId = opId;
            stepState.actionIssued = true;
            stepState.expectedSmeltOutputItemId = op.itemId;
            stepState.activeSmeltRequestedCount = smelt.requested();
            stepState.smeltMaxWaitTicks = smelt.waitLimit();
            stepState.smeltFuelRefillAttempts = smelt.refillAttempts();
            stepState.smeltNoFuelWarned = smelt.noFuelWarned();
            stepState.smeltPhase = op.kind == OperationJournal.OpKind.SMELT_LOAD ? "await_load_sync" : "await_collect_sync";
            return executeSmelt(level, companion, saved.step(), currentTick);
        }
        return new TickOutcome(StepExecutionStatus.FAILED, "Receipt kind changed");
    }

    private TickOutcome pollMenuDeltaReceipt(CompanionPlayer companion, long currentTick, String label) {
        OperationJournal.OperationRecord op = journal.getOperation(stepState.activeOpId);
        if (op == null) {
            clearStep(companion);
            return new TickOutcome(StepExecutionStatus.FAILED, label + " operation record missing");
        }
        if (op.settled && op.effects == EffectsState.CONFIRMED) {
            if (!"await_load_sync".equals(stepState.smeltPhase) && !"await_collect_sync".equals(stepState.smeltPhase)) {
                clearStep(companion);
            }
            return new TickOutcome(StepExecutionStatus.SUCCEEDED, op.detail, op.opId);
        }
        if (op.evidenceSource == EvidenceSource.AMBIGUOUS && currentTick > op.lastEvidenceTick) {
            journal.markOpExpired(op.opId, currentTick, op.detail);
            return suspendMenuReceipt(companion, op.detail);
        }
        if (currentTick - stepState.waitStartTick >= 30) {
            journal.markOpMissingTimeout(op.opId, currentTick, "Timed out waiting for inbound " + label + " sync packets");
            return suspendMenuReceipt(companion, "Missing inbound " + label + " sync packet; effects remain unknown");
        }
        return new TickOutcome(StepExecutionStatus.WAITING_SYNC, "Awaiting inbound " + label + " sync packets");
    }

    private TickOutcome awaitSimpleReceipt(CompanionPlayer companion, long currentTick, String label, String expectedPacket) {
        OperationJournal.OperationRecord op = journal.getOperation(stepState.activeOpId);
        if (op == null) {
            clearStep(companion);
            return new TickOutcome(StepExecutionStatus.FAILED, label + " operation record missing");
        }
        if (op.settled && op.effects == EffectsState.CONFIRMED) {
            clearStep(companion);
            return new TickOutcome(StepExecutionStatus.SUCCEEDED, op.detail, op.opId);
        }
        if (currentTick - stepState.waitStartTick >= 30) {
            String opId = stepState.activeOpId;
            journal.markOpMissingTimeout(op.opId, currentTick, "Timed out waiting for inbound " + expectedPacket);
            clearStep(companion);
            return new TickOutcome(StepExecutionStatus.UNKNOWN_EFFECTS,
                "Missing inbound " + expectedPacket + " for " + label + "; effects remain unknown", opId);
        }
        return new TickOutcome(StepExecutionStatus.WAITING_SYNC, "Awaiting inbound " + expectedPacket + " for " + label);
    }

    private static StepExecutionStatus mapCraftStatus(CraftingAndSmelting.ResultStatus status) {
        return switch (status) {
            case ISSUED, NO_OP -> StepExecutionStatus.SUCCEEDED;
            case INSUFFICIENT_STOCK -> StepExecutionStatus.INSUFFICIENT_STOCK;
            case PROTECTION_DENIED -> StepExecutionStatus.PROTECTION_DENIED;
            case AMBIGUOUS_SLOT -> StepExecutionStatus.AMBIGUOUS_SLOT;
            default -> StepExecutionStatus.FAILED;
        };
    }

    private static StepExecutionStatus mapEntityStatus(EntityAndSurvivalInteractions.Status status) {
        return switch (status) {
            case OK -> StepExecutionStatus.SUCCEEDED;
            case IN_PROGRESS -> StepExecutionStatus.IN_PROGRESS;
            case PROTECTION_DENIED -> StepExecutionStatus.PROTECTION_DENIED;
            case INSUFFICIENT_STOCK -> StepExecutionStatus.INSUFFICIENT_STOCK;
            default -> StepExecutionStatus.FAILED;
        };
    }

    private TickOutcome awaitBlockReceipt(CompanionPlayer companion, long currentTick, String label) {
        BlockWriteRunner.PollResult poll = BlockWriteRunner.pollBlockReceipt(
            journal, stepState.activeOpId, currentTick - stepState.waitStartTick, 30L, currentTick,
            "Timed out waiting for inbound block update packet"
        );
        if (poll.status() == BlockWriteRunner.PollStatus.MISSING) {
            clearStep(companion);
            return new TickOutcome(StepExecutionStatus.FAILED, label + " operation record missing");
        }
        if (poll.status() == BlockWriteRunner.PollStatus.CONFIRMED && poll.op() != null) {
            clearStep(companion);
            return new TickOutcome(StepExecutionStatus.SUCCEEDED, poll.op().detail, poll.op().opId);
        }
        if (poll.status() == BlockWriteRunner.PollStatus.TIMED_OUT_UNKNOWN) {
            String opId = stepState.activeOpId;
            clearStep(companion);
            return new TickOutcome(StepExecutionStatus.UNKNOWN_EFFECTS,
                "Missing inbound block update packet for " + label + "; effects remain unknown", opId);
        }
        return new TickOutcome(StepExecutionStatus.WAITING_SYNC, "Awaiting inbound block update packet for " + label);
    }

    private static StepExecutionStatus mapWorldStatus(WorldInteractions.Status status) {
        return switch (status) {
            case PROTECTION_DENIED -> StepExecutionStatus.PROTECTION_DENIED;
            case BUDGET_EXHAUSTED -> StepExecutionStatus.BUDGET_EXHAUSTED;
            case IN_PROGRESS -> StepExecutionStatus.IN_PROGRESS;
            case OK, COMPLETED_ACTION -> StepExecutionStatus.SUCCEEDED;
            default -> StepExecutionStatus.FAILED;
        };
    }

    @Nullable
    private static Direction parseStrictFace(@Nullable String raw) {
        if (raw == null || raw.isBlank()) {
            return null;
        }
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
    private static Direction parseFaceOrDefault(@Nullable String raw, Direction defaultFace) {
        if (raw == null || raw.isBlank()) {
            return defaultFace;
        }
        return parseStrictFace(raw);
    }

    @Nullable
    private static InteractionHand parseHand(@Nullable String raw) {
        if (raw == null || raw.isBlank()) {
            return InteractionHand.MAIN_HAND;
        }
        return switch (raw.trim().toLowerCase(Locale.ROOT)) {
            case "main_hand" -> InteractionHand.MAIN_HAND;
            case "off_hand" -> InteractionHand.OFF_HAND;
            default -> null;
        };
    }

    private TickOutcome executeDropItem(ServerLevel level, CompanionPlayer companion, PlanStepDto step, long currentTick) {
        int requestedCount = step.count() != null ? step.count() : 1;
        boolean allowPartial = PlanEngine.shouldAllowPartial(step);
        String label = itemLabel(step);

        if (!stepState.actionIssued) {
            TickOutcome blocked = checkPreWriteGuard(level, companion, step);
            if (blocked != null) {
                return blocked;
            }
            closeOpenContainer(companion);
            companion.inventoryMenu.broadcastChanges();

            if (!stepState.allocationsInitialized) {
                stepState.allocationRequestedTotal = requestedCount;
                stepState.allocationConfirmedTotal = 0;
                stepState.pendingAllocationIndex = 0;
                stepState.allocationsInitialized = true;
                Map<String, Integer> rawCounts = new HashMap<>();
                Map<String, Set<String>> itemTags = new HashMap<>();
                collectCountsAndTags(companion.getInventory().items, rawCounts, itemTags);
                Map<String, Integer> availCounts = computeAvailableCountsForJob(rawCounts);
                stepState.pendingAllocations = resolveConcreteAllocations(
                    step.itemId(), step.itemTag(), availCounts, itemTags, requestedCount
                );
                if (stepState.pendingAllocations.isEmpty()) {
                    clearStep(companion);
                    return new TickOutcome(StepExecutionStatus.INSUFFICIENT_STOCK, "No unreserved " + label + " to drop");
                }
                int totalAvailable = sumAllocations(stepState.pendingAllocations);
                if (!allowPartial && totalAvailable < requestedCount) {
                    clearStep(companion);
                    return new TickOutcome(StepExecutionStatus.INSUFFICIENT_STOCK,
                        "Only " + totalAvailable + "/" + requestedCount + " unreserved " + label + " available to drop");
                }
            }

            if (stepState.pendingAllocationIndex >= stepState.pendingAllocations.size()) {
                int droppedTotal = stepState.allocationConfirmedTotal;
                clearStep(companion);
                return new TickOutcome(StepExecutionStatus.SUCCEEDED, "Dropped " + droppedTotal + " " + label);
            }

            ConcreteAllocation alloc = stepState.pendingAllocations.get(stepState.pendingAllocationIndex);
            stepState.activeResolvedItemId = alloc.itemId();
            stepState.activeResolvedCount = alloc.count();
            String itemId = alloc.itemId();
            int allocCount = alloc.count();

            int baseCount = CompanionLifecycle.countInventoryItem(companion, itemId);
            Map<Integer, Integer> slotCounts = MenuTransfers.captureInventoryMenuSlotCounts(companion, itemId);
            OperationJournal.OperationRecord op = journal.beginDropOp(
                stepState.activeJobId, step.id(), itemId, allocCount, currentTick, baseCount, slotCounts
            );
            op.priorAllocationCount = stepState.allocationConfirmedTotal;
            stepState.activeOpId = op.opId;
            stepState.actionIssued = true;
            stepState.waitStartTick = currentTick;

            int dropped = dropMatchingItemsFromCompanion(companion, itemId, allocCount,
                companion.position().add(companion.getLookAngle().scale(1.5)), op.opId);
            if (dropped <= 0) {
                journal.markTransferNothingAvailable(op.opId, currentTick);
                stepState.pendingAllocationIndex++;
                if (stepState.pendingAllocationIndex < stepState.pendingAllocations.size()) {
                    stepState.activeOpId = null;
                    stepState.actionIssued = false;
                    stepState.waitStartTick = -1L;
                    return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "0 dropped for " + itemId + "; continuing");
                }
                int droppedTotal = stepState.allocationConfirmedTotal;
                clearStep(companion);
                if (droppedTotal > 0 && allowPartial) {
                    return new TickOutcome(StepExecutionStatus.SUCCEEDED, "Dropped " + droppedTotal + " " + label);
                }
                return new TickOutcome(StepExecutionStatus.INSUFFICIENT_STOCK, "No " + label + " to drop");
            }
            companion.inventoryMenu.broadcastChanges();
        }

        OperationJournal.OperationRecord op = journal.getOperation(stepState.activeOpId);
        if (op != null && op.settled && op.effects == EffectsState.CONFIRMED) {
            stepState.allocationConfirmedTotal += op.droppedCount;
            stepState.pendingAllocationIndex++;
            if (stepState.pendingAllocationIndex < stepState.pendingAllocations.size()) {
                stepState.activeOpId = null;
                stepState.actionIssued = false;
                stepState.waitStartTick = -1L;
                return new TickOutcome(StepExecutionStatus.IN_PROGRESS,
                    "Dropped " + op.droppedCount + " " + stepState.activeResolvedItemId + "; continuing drop for " + label, op.opId);
            }
            int droppedTotal = stepState.allocationConfirmedTotal;
            String opId = op.opId;
            clearStep(companion);
            return new TickOutcome(StepExecutionStatus.SUCCEEDED, "Dropped " + droppedTotal + " " + label, opId);
        }
        if (currentTick - stepState.waitStartTick >= 40) {
            String opId = stepState.activeOpId;
            if (op != null) {
                journal.markOpMissingTimeout(op.opId, currentTick, "Missing inbound drop sync");
            }
            clearStep(companion);
            return new TickOutcome(StepExecutionStatus.UNKNOWN_EFFECTS, "Missing inbound drop sync", opId);
        }
        return new TickOutcome(StepExecutionStatus.WAITING_SYNC, "Awaiting inbound drop sync");
    }

    private TickOutcome executeDeliverToOwner(
        ServerLevel level,
        CompanionPlayer companion,
        @Nullable ServerPlayer boundOwner,
        PlanStepDto step,
        long currentTick
    ) {
        if (boundOwner == null || boundOwner.isRemoved()) {
            clearStep(companion);
            return new TickOutcome(StepExecutionStatus.FAILED, "Bound owner not found in world");
        }
        int requestedCount = step.count() != null ? step.count() : 1;
        boolean allowPartial = PlanEngine.shouldAllowPartial(step);
        int maxWaitTicks = step.maxWaitTicks() != null ? step.maxWaitTicks() : 160;
        String label = itemLabel(step);

        // Phase 1: Walk / jump / detour to bound owner's LIVE position (re-tracks if owner moved!)
        if (!stepState.actionIssued) {
            TickOutcome blocked = checkPreWriteGuard(level, companion, step);
            if (blocked != null) {
                return blocked;
            }
            closeOpenContainer(companion);
            double dist = companion.position().distanceTo(boundOwner.position());
            if (dist > 2.4) {
                BlockPosDto ownerBlock = BlockPosDto.from(boundOwner.blockPosition());
                pathFollower.configureWriteContext(
                    journal, stepState.activeJobId, step.id(), isStoppedSupplier, remainingBreakBudgetSupplier
                );
                PathFollower.FollowStatus fs = pathFollower.startOrContinue(level, companion, ownerBlock, 2.2, true);
                if (fs == PathFollower.FollowStatus.BLOCKED) {
                    String reason = pathFollower.getLastReason();
                    clearStep(companion);
                    return new TickOutcome(StepExecutionStatus.PATH_BLOCKED, "Cannot reach bound owner: " + reason);
                }
                if (fs == PathFollower.FollowStatus.MOVING) {
                    return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Approaching bound owner");
                }
            }

            // Phase 2: Resolve unreserved concrete allocations and drop ONCE per species toward bound owner!
            companion.clearMovementIntent();
            companion.inventoryMenu.broadcastChanges();

            if (!stepState.allocationsInitialized) {
                stepState.allocationRequestedTotal = requestedCount;
                stepState.allocationConfirmedTotal = 0;
                stepState.pendingAllocationIndex = 0;
                stepState.allocationsInitialized = true;
                Map<String, Integer> rawCounts = new HashMap<>();
                Map<String, Set<String>> itemTags = new HashMap<>();
                collectCountsAndTags(companion.getInventory().items, rawCounts, itemTags);
                Map<String, Integer> availCounts = computeAvailableCountsForJob(rawCounts);
                stepState.pendingAllocations = resolveConcreteAllocations(
                    step.itemId(), step.itemTag(), availCounts, itemTags, requestedCount
                );
                if (stepState.pendingAllocations.isEmpty()) {
                    clearStep(companion);
                    return new TickOutcome(StepExecutionStatus.INSUFFICIENT_STOCK,
                        "Companion had no unreserved " + label + " to deliver");
                }
                int totalAvailable = sumAllocations(stepState.pendingAllocations);
                if (!allowPartial && totalAvailable < requestedCount) {
                    clearStep(companion);
                    return new TickOutcome(StepExecutionStatus.INSUFFICIENT_STOCK,
                        "Only " + totalAvailable + "/" + requestedCount + " unreserved " + label + " available to deliver");
                }
            }

            if (stepState.pendingAllocationIndex >= stepState.pendingAllocations.size()) {
                int deliveredTotal = stepState.allocationConfirmedTotal;
                int reqTotal = stepState.allocationRequestedTotal;
                clearStep(companion);
                if (deliveredTotal >= reqTotal) {
                    return new TickOutcome(StepExecutionStatus.SUCCEEDED,
                        "Confirmed owner received " + deliveredTotal + " " + label);
                }
                return new TickOutcome(StepExecutionStatus.DELIVERY_UNCONFIRMED,
                    "Bound owner received " + deliveredTotal + "/" + reqTotal + " " + label
                        + " (deficit=" + (reqTotal - deliveredTotal) + ")");
            }

            ConcreteAllocation alloc = stepState.pendingAllocations.get(stepState.pendingAllocationIndex);
            stepState.activeResolvedItemId = alloc.itemId();
            stepState.activeResolvedCount = alloc.count();
            String itemId = alloc.itemId();
            int allocCount = alloc.count();

            int baseCompanionCount = CompanionLifecycle.countInventoryItem(companion, itemId);
            int baseOwnerCount = CompanionLifecycle.countInventoryItem(boundOwner, itemId);
            Map<Integer, Integer> slotCounts = MenuTransfers.captureInventoryMenuSlotCounts(companion, itemId);

            OperationJournal.OperationRecord op = journal.beginDeliveryOp(
                stepState.activeJobId, step.id(), itemId, allocCount, currentTick,
                baseCompanionCount, baseOwnerCount, slotCounts
            );
            op.priorAllocationCount = stepState.allocationConfirmedTotal;
            stepState.activeOpId = op.opId;
            stepState.actionIssued = true;
            stepState.waitStartTick = currentTick;

            int actualDropped = dropMatchingItemsFromCompanion(companion, itemId, allocCount, boundOwner.position(), op.opId);
            companion.inventoryMenu.broadcastChanges();
            if (actualDropped <= 0) {
                journal.markDeliveryUnconfirmed(op.opId, currentTick, "Companion carried 0 " + itemId + " to deliver", false);
                stepState.pendingAllocationIndex++;
                if (stepState.pendingAllocationIndex < stepState.pendingAllocations.size()) {
                    stepState.activeOpId = null;
                    stepState.actionIssued = false;
                    stepState.waitStartTick = -1L;
                    return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "0 dropped for " + itemId + "; continuing");
                }
                int deliveredTotal = stepState.allocationConfirmedTotal;
                int reqTotal = stepState.allocationRequestedTotal;
                clearStep(companion);
                if (deliveredTotal <= 0) {
                    return new TickOutcome(StepExecutionStatus.INSUFFICIENT_STOCK,
                        "Companion had no " + label + " to deliver");
                }
                return new TickOutcome(StepExecutionStatus.DELIVERY_UNCONFIRMED,
                    "Bound owner received " + deliveredTotal + "/" + reqTotal + " " + label
                        + " (deficit=" + (reqTotal - deliveredTotal) + ")");
            }
            return new TickOutcome(StepExecutionStatus.WAITING_SYNC, "Dropped " + actualDropped + " items; awaiting bound owner pickup attribution");
        }

        // Phase 3: Await attributed bound owner inventory pickup — NEVER blindly re-drop!
        OperationJournal.OperationRecord op = journal.getOperation(stepState.activeOpId);
        if (op == null) {
            clearStep(companion);
            return new TickOutcome(StepExecutionStatus.FAILED, "Delivery op missing");
        }

        if (op.deliveredCount >= stepState.activeResolvedCount && op.effects == EffectsState.CONFIRMED) {
            stepState.allocationConfirmedTotal += op.deliveredCount;
            stepState.pendingAllocationIndex++;
            if (stepState.pendingAllocationIndex < stepState.pendingAllocations.size()) {
                stepState.activeOpId = null;
                stepState.actionIssued = false;
                stepState.waitStartTick = -1L;
                return new TickOutcome(StepExecutionStatus.IN_PROGRESS,
                    "Confirmed owner received " + op.deliveredCount + " " + stepState.activeResolvedItemId + "; continuing delivery for " + label,
                    op.opId);
            }
            int deliveredTotal = stepState.allocationConfirmedTotal;
            int reqTotal = stepState.allocationRequestedTotal;
            String opId = op.opId;
            clearStep(companion);
            if (deliveredTotal >= reqTotal) {
                return new TickOutcome(StepExecutionStatus.SUCCEEDED,
                    "Confirmed owner received " + deliveredTotal + " " + label, opId);
            }
            return new TickOutcome(StepExecutionStatus.DELIVERY_UNCONFIRMED,
                "Bound owner received " + deliveredTotal + "/" + reqTotal + " " + label
                    + " (deficit=" + (reqTotal - deliveredTotal) + ")", opId);
        }

        long waited = currentTick - stepState.waitStartTick;
        // If stolen by third party and all tracked ground entities are gone, settle honestly as delivery_unconfirmed!
        if (op.stolenByOtherCount > 0 && op.trackedDropEntities.isEmpty() && waited >= 4) {
            int deliveredTotal = stepState.allocationConfirmedTotal + op.deliveredCount;
            journal.markDeliveryUnconfirmed(op.opId, currentTick,
                "Dropped items were picked up by a non-owner player (delivered=" + deliveredTotal + ", stolen=" + op.stolenByOtherCount + ")",
                false);
            clearStep(companion);
            return new TickOutcome(StepExecutionStatus.DELIVERY_UNCONFIRMED, op.detail);
        }

        // If all dropped items were cleanly received by owner (fewer than requested), settle promptly as partial
        int expectedDropped = op.droppedCount > 0 ? op.droppedCount : op.registeredThrownTotal;
        if (expectedDropped > 0 && op.deliveredCount >= expectedDropped && op.droppedCount > 0
            && op.trackedDropEntities.isEmpty() && waited >= 4) {
            int deliveredTotal = stepState.allocationConfirmedTotal + op.deliveredCount;
            int reqTotal = stepState.allocationRequestedTotal;
            journal.markDeliveryUnconfirmed(op.opId, currentTick,
                "Bound owner received " + deliveredTotal + "/" + reqTotal + " (dropped=" + op.droppedCount + ")",
                false);
            clearStep(companion);
            return new TickOutcome(StepExecutionStatus.DELIVERY_UNCONFIRMED, op.detail);
        }

        if (waited >= maxWaitTicks) {
            int stillOnGround = 0;
            for (UUID entUuid : op.trackedDropEntities) {
                Entity e = level.getEntity(entUuid);
                if (e instanceof ItemEntity ie && !ie.isRemoved() && ie.isAlive() && !ie.getItem().isEmpty()) {
                    stillOnGround += ie.getItem().getCount();
                }
            }
            int accounted = op.deliveredCount + op.stolenByOtherCount + stillOnGround;
            boolean missingProof = (op.droppedCount == 0) || (accounted < expectedDropped);
            int deliveredTotal = stepState.allocationConfirmedTotal + op.deliveredCount;
            int reqTotal = stepState.allocationRequestedTotal;
            journal.markDeliveryUnconfirmed(op.opId, currentTick,
                missingProof
                    ? "Delivery sync/pickup attribution incomplete (confirmed=" + deliveredTotal + ", dropped=" + op.droppedCount + ")"
                    : "Bound owner received " + deliveredTotal + "/" + reqTotal + " (dropped=" + op.droppedCount + ")",
                missingProof);
            clearStep(companion);
            if (missingProof) {
                return new TickOutcome(StepExecutionStatus.UNKNOWN_EFFECTS, op.detail, op.opId);
            }
            return new TickOutcome(StepExecutionStatus.DELIVERY_UNCONFIRMED, op.detail);
        }

        return new TickOutcome(StepExecutionStatus.WAITING_SYNC,
            "Waiting for bound owner pickup attribution (" + (stepState.allocationConfirmedTotal + op.deliveredCount) + "/" + stepState.allocationRequestedTotal + ")");
    }

    @Nullable
    private static String selectUnreservedEdibleItemId(
        CompanionPlayer companion,
        InteractionHand preferredHand,
        @Nullable String itemId,
        @Nullable String itemTag,
        Map<String, Integer> unreservedCounts
    ) {
        String spec = (itemId != null && !itemId.isBlank()) ? itemId.trim()
            : ((itemTag != null && !itemTag.isBlank()) ? itemTag.trim() : null);
        ItemStack handStack = companion.getItemInHand(preferredHand);
        if (matchesUnreservedEdible(handStack, companion, spec, unreservedCounts)) {
            return PacketEvidenceBus.itemIdOf(handStack);
        }
        for (ItemStack st : companion.getInventory().items) {
            if (matchesUnreservedEdible(st, companion, spec, unreservedCounts)) {
                return PacketEvidenceBus.itemIdOf(st);
            }
        }
        return null;
    }

    private static boolean matchesUnreservedEdible(
        @Nullable ItemStack stack,
        CompanionPlayer companion,
        @Nullable String spec,
        Map<String, Integer> unreservedCounts
    ) {
        if (stack == null || stack.isEmpty() || !stack.isEdible()) {
            return false;
        }
        String id = PacketEvidenceBus.itemIdOf(stack);
        if (unreservedCounts.getOrDefault(id, 0) <= 0) {
            return false;
        }
        FoodProperties props = stack.getFoodProperties(companion);
        boolean always = props != null && props.canAlwaysEat();
        if (!companion.canEat(always) || !EntityAndSurvivalInteractions.isFoodUseful(always, companion.getFoodData().getFoodLevel())) {
            return false;
        }
        if (spec == null) {
            return true;
        }
        if (ItemMatcher.isTagSpec(spec)) {
            Set<String> tags = new HashSet<>();
            stack.getTags().forEach(tk -> tags.add(tk.location().toString()));
            return ItemMatcher.matches(spec, id, Map.of(id, tags));
        }
        return ItemMatcher.matches(spec, id, Map.of());
    }

    private int dropMatchingItemsFromCompanion(
        CompanionPlayer companion,
        @Nullable String itemId,
        int maxCount,
        Vec3 targetPos,
        String opId
    ) {
        if (itemId == null || itemId.isBlank() || maxCount <= 0) {
            return 0;
        }
        int remaining = maxCount;
        int totalDropped = 0;
        var inv = companion.getInventory();

        for (int slot = 0; slot < inv.items.size() && remaining > 0; slot++) {
            ItemStack st = inv.items.get(slot);
            if (st.isEmpty() || !itemId.equals(PacketEvidenceBus.itemIdOf(st))) {
                continue;
            }
            int take = Math.min(remaining, st.getCount());
            ItemStack split = inv.removeItem(slot, take);
            if (!split.isEmpty()) {
                ItemEntity droppedEntity = companion.dropStackToward(split, targetPos);
                if (droppedEntity != null) {
                    journal.registerThrownEntity(opId, droppedEntity.getUUID(), split.getCount());
                }
                totalDropped += split.getCount();
                remaining -= split.getCount();
            }
        }
        return totalDropped;
    }

    private TickOutcome executeSay(MinecraftServer server, CompanionPlayer companion, PlanStepDto step) {
        String text = step.text() != null ? step.text() : "";
        server.getPlayerList().broadcastSystemMessage(
            Component.literal("<" + companion.getGameProfile().getName() + "> " + text), false
        );
        clearStep(companion);
        return new TickOutcome(StepExecutionStatus.SUCCEEDED, "Sent chat message");
    }
}
