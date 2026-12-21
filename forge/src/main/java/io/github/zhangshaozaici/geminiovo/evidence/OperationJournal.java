package io.github.zhangshaozaici.geminiovo.evidence;

import io.github.zhangshaozaici.geminiovo.model.BlockPosDto;
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.EffectsState;
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.EvidenceSource;
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.JobReceiptView;
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.OperationReceiptView;
import io.github.zhangshaozaici.geminiovo.storage.CompanionStore;

import javax.annotation.Nullable;
import java.util.ArrayList;
import java.util.Collection;
import java.util.Collections;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.atomic.AtomicLong;
import java.util.function.Consumer;

/**
 * Authoritative write operation journal and inbound sync verifier.
 *
 * Guarantees:
 * - World and inventory writes (TAKE, PUT, DROP, DELIVER) are confirmed ONLY by inbound sync packets.
 * - Duplicate packets (same packetKey) are applied at most once.
 * - Tracks carried cursor slot (-1) and reconciles multi-slot packet bursts on tick boundaries,
 *   detecting concurrent third-party container changes purely from inbound sync packets.
 * - Taken, put, dropped, and delivered counts are tracked strictly separately;
 *   delivered_count is strictly capped by what this companion actually dropped/threw.
 * - Late sync packets update ONLY the original operation receipt (lateEvidenceApplied=true)
 *   and never unlock stop or revive plans.
 */
public final class OperationJournal implements PacketEvidenceBus.Listener {

    public enum OpKind {
        TAKE("take"),
        PUT("put"),
        DROP("drop"),
        DELIVER("deliver"),
        MENU_CLICK("menu_click"),
        BREAK_BLOCK("break_block"),
        PLACE_BLOCK("place_block"),
        USE_BLOCK("use_block"),
        USE_ITEM("use_item"),
        CRAFT("craft"),
        SMELT_LOAD("smelt_load"),
        SMELT_COLLECT("smelt_collect"),
        EAT("eat"),
        ATTACK_ENTITY("attack_entity"),
        USE_ENTITY("use_entity"),
        SLEEP("sleep"),
        MOUNT("mount"),
        DISMOUNT("dismount");

        private final String wire;
        OpKind(String wire) { this.wire = wire; }
        public String wire() { return wire; }
    }

    public record UnresolvedFootprint(
        String opId,
        String jobId,
        String kind,
        String itemId,
        @Nullable BlockPosDto containerPos,
        Set<BlockPosDto> containerCluster,
        @Nullable String dimensionId,
        boolean hasCursorAmbiguity,
        boolean restoredFromSave,
        int menuContainerId,
        long menuGeneration,
        @Nullable Integer slotIndex,
        int targetEntityId,
        @Nullable UUID targetEntityUuid
    ) {
        public UnresolvedFootprint {
            if (containerCluster == null || containerCluster.isEmpty()) {
                containerCluster = Set.of();
            } else {
                LinkedHashSet<BlockPosDto> copy = new LinkedHashSet<>();
                for (BlockPosDto pos : containerCluster) {
                    if (pos != null) copy.add(pos);
                }
                containerCluster = copy.isEmpty() ? Set.of() : Collections.unmodifiableSet(copy);
            }
        }

        public UnresolvedFootprint(
            String opId,
            String jobId,
            String kind,
            String itemId,
            @Nullable BlockPosDto containerPos,
            Set<BlockPosDto> containerCluster,
            @Nullable String dimensionId,
            boolean hasCursorAmbiguity,
            boolean restoredFromSave
        ) {
            this(
                opId, jobId, kind, itemId, containerPos, containerCluster,
                dimensionId, hasCursorAmbiguity, restoredFromSave,
                0, 0L, null, -1, null
            );
        }
    }

    private static final class RestoredEntry {
        final CompanionStore.UnresolvedOpRecord record;
        boolean inventoryVerified;
        boolean containerVerified;
        final Set<BlockPosDto> unverifiedBlocks = new HashSet<>();

        RestoredEntry(CompanionStore.UnresolvedOpRecord record) {
            this.record = record;
            // A right-click may have modified a different cell from the clicked
            // support. Re-observing inventory alone says nothing about either cell.
            if ("use_block".equals(record.kind()) || "place_block".equals(record.kind())
                || "break_block".equals(record.kind())) {
                unverifiedBlocks.addAll(record.clusterPositions());
                if (record.containerPos() != null) unverifiedBlocks.add(record.containerPos());
            }
        }
    }

    public static final class OperationRecord {
        public final String opId;
        public final String jobId;
        public final String stepId;
        public final OpKind kind;
        public final BlockPosDto containerPos;
        public final Set<BlockPosDto> containerCluster;
        @Nullable public final String dimensionId;
        public final long menuGeneration;
        public final int menuContainerId;
        public final int containerSlotCount;
        public final String itemId;
        public final int requestedCount;
        public final boolean allowPartial;
        public final long issuedAtTick;

        public final int baselineContainerCount;
        public final int baselineCompanionCount;
        public final int baselineCarriedCount;
        public final int baselineOwnerCount;
        public final Map<Integer, Integer> packetMenuSlotCounts = new HashMap<>();
        public final Map<Integer, Integer> packetPlayerSlotCounts = new HashMap<>();
        public final Map<Integer, Integer> lastMenuSlotStateId = new HashMap<>();
        public final Map<Integer, Integer> lastPlayerSlotStateId = new HashMap<>();
        public int lastCarriedStateId = -1;
        public int packetCarriedCount;
        public final Set<String> appliedPacketKeys = new HashSet<>();
        public final Set<UUID> trackedDropEntities = new HashSet<>();

        public boolean clickIssued;
        public boolean clickChangedAnything;
        public boolean anySyncPacketReceived;
        public long lastPacketTick = -1L;
        public long lastEvidenceTick = -1L;
        public long clickIssuedTick = -1L;
        public boolean settled;
        public boolean stoppedOrExpired;
        public boolean acceptsContainerSync = true;
        public boolean thirdPartyInterference;
        public int thirdPartyRemovedCount;
        public int stolenByOtherCount;
        public int registeredThrownTotal;

        // Other concrete item IDs already confirmed during this invocation of a tagged step.
        // Keep this separate from the per-operation counters used by buildJobReceipt.
        public int priorAllocationCount;
        public int takenCount;
        public int putCount;
        public int droppedCount;
        public int deliveredCount;
        public int pendingUnknownCount;
        public int deficitCount;
        public EffectsState effects = EffectsState.NONE;
        public EvidenceSource evidenceSource = EvidenceSource.SERVER_INBOUND_PACKET;
        public boolean lateEvidenceApplied;
        public long settledAtTick = -1L;
        public String detail = "";

        // Generic Stage 4-5 action receipt state
        public int clickedSlotIndex = -1;
        public boolean breakBudgetCounted;
        public boolean placeBudgetCounted;
        @Nullable public String expectedBeforeBlockId;
        @Nullable public String expectedAfterBlockId;
        @Nullable public String expectedBeforeBlockState;
        @Nullable public BlockPosDto secondaryExpectedPos;
        @Nullable public String secondaryExpectedBeforeBlockId;
        @Nullable public String secondaryExpectedBeforeBlockState;
        public long baselineMenuGeneration;
        @Nullable public String connectionSessionId;
        public long stoppedAtTick = -1L;
        public String baselineCarriedItemId = "minecraft:air";
        public String observedCarriedItemId = "minecraft:air";
        public boolean carriedPacketObserved;
        public boolean hasExpectedMenuClickDelta;
        public boolean expectedCarriedChanged;
        public String expectedCarriedItemId = "minecraft:air";
        public int expectedCarriedCount;
        public final Map<Integer, PacketEvidenceBus.SlotItemSnapshot> baselineAllSlots = new HashMap<>();
        public final Map<Integer, PacketEvidenceBus.SlotItemSnapshot> observedAllSlots = new HashMap<>();
        public final Map<Integer, PacketEvidenceBus.SlotItemSnapshot> expectedChangedSlots = new HashMap<>();
        public boolean menuClickConfirmed;
        public int menuClickChangedCount;
        public String useItemBaselineItemId = "minecraft:air";
        public int useItemBaselineCount;
        @Nullable public String useItemHand;
        @Nullable public Integer useItemBaselineDamage;
        @Nullable public String useItemBaselineVariant;
        public long baselineEvidenceSeq = -1L;
        public long lastUseSlotEvidenceSeq = -1L;
        @Nullable public String lastAppliedSlotPacketKey;
        // Live resource clearance (never rewrites historical effects/pendingUnknownCount/receipt).
        public boolean inventoryReconciledForOtherTasks;
        public long inventoryReconciledEvidenceSeq = -1L;
        public boolean blockReconciledForOtherTasks;
        public boolean useBlockHandBaselineRecorded;
        public boolean useBlockActionConsumed;
        @Nullable public String expectedBeforeBeNbtHash;

        // Stage 6 survival / crafting / entity / sleep / vehicle receipt state
        public int expectedOutputCount;
        public String expectedOutputItemId = "minecraft:air";
        public int targetEntityId = -1;
        @Nullable public UUID targetEntityUuid;
        public int companionEntityId = -1;
        public int baselineFood = -1;
        public float baselineHealth = -1.0F;
        public float baselineSaturation = -1.0F;
        public boolean requireHealthFoodIncrease = true;
        public boolean healthFoodPacketReceived;
        public boolean healthFoodConfirmed;
        public boolean slotConsumedConfirmed;
        public int observedFood = -1;
        public float observedHealth = -1.0F;
        public float observedSaturation = -1.0F;
        public boolean entityDamageConfirmed;
        public boolean entityRemovedConfirmed;
        public boolean sleepStateConfirmed;
        public boolean mountStateConfirmed;

        public OperationRecord(
            String opId,
            String jobId,
            String stepId,
            OpKind kind,
            BlockPosDto containerPos,
            int menuContainerId,
            int containerSlotCount,
            String itemId,
            int requestedCount,
            boolean allowPartial,
            long issuedAtTick,
            int baselineContainerCount,
            int baselineCompanionCount,
            int baselineCarriedCount,
            int baselineOwnerCount,
            Map<Integer, Integer> initialMenuSlots,
            Map<Integer, Integer> initialPlayerSlots
        ) {
            this(
                opId, jobId, stepId, kind, containerPos, menuContainerId, containerSlotCount,
                itemId, requestedCount, allowPartial, issuedAtTick,
                baselineContainerCount, baselineCompanionCount, baselineCarriedCount, baselineOwnerCount,
                initialMenuSlots, initialPlayerSlots, null, null, 0L
            );
        }

        public OperationRecord(
            String opId,
            String jobId,
            String stepId,
            OpKind kind,
            BlockPosDto containerPos,
            int menuContainerId,
            int containerSlotCount,
            String itemId,
            int requestedCount,
            boolean allowPartial,
            long issuedAtTick,
            int baselineContainerCount,
            int baselineCompanionCount,
            int baselineCarriedCount,
            int baselineOwnerCount,
            Map<Integer, Integer> initialMenuSlots,
            Map<Integer, Integer> initialPlayerSlots,
            @Nullable String dimensionId,
            @Nullable Collection<BlockPosDto> containerCluster,
            long menuGeneration
        ) {
            this.opId = opId;
            this.jobId = jobId;
            this.stepId = stepId;
            this.kind = kind;
            this.containerPos = containerPos;
            this.containerCluster = immutableCluster(containerPos, containerCluster);
            this.dimensionId = dimensionId;
            this.menuGeneration = menuGeneration;
            this.menuContainerId = menuContainerId;
            this.containerSlotCount = containerSlotCount;
            this.itemId = itemId;
            this.requestedCount = requestedCount;
            this.allowPartial = allowPartial;
            this.issuedAtTick = issuedAtTick;
            this.baselineContainerCount = baselineContainerCount;
            this.baselineCompanionCount = baselineCompanionCount;
            this.baselineCarriedCount = baselineCarriedCount;
            this.packetCarriedCount = baselineCarriedCount;
            this.baselineOwnerCount = baselineOwnerCount;
            if (initialMenuSlots != null) {
                this.packetMenuSlotCounts.putAll(initialMenuSlots);
            }
            if (initialPlayerSlots != null) {
                this.packetPlayerSlotCounts.putAll(initialPlayerSlots);
            }
        }

        public OperationReceiptView toView() {
            return new OperationReceiptView(
                opId,
                stepId,
                kind.wire(),
                itemId,
                requestedCount,
                takenCount,
                putCount,
                droppedCount,
                deliveredCount,
                pendingUnknownCount,
                deficitCount,
                effects,
                evidenceSource,
                lateEvidenceApplied,
                issuedAtTick,
                settledAtTick,
                detail
            );
        }
    }

    private static final int MAX_RETAINED_SETTLED_OPS = 256;
    private static final int MAX_CONSUMED_OPEN_KEYS = 512;

    private final String sessionToken = UUID.randomUUID().toString().substring(0, 8);
    private final AtomicLong opSeq = new AtomicLong(1);
    private record OpContribution(
        int taken,
        int put,
        int dropped,
        int delivered,
        int pendingUnknown,
        int deficitForJobMax,
        int takeReq,
        int putReq,
        boolean unknown,
        boolean confirmed,
        boolean ambiguous,
        boolean missing,
        boolean breakCounted,
        boolean placeCounted,
        int viewHash
    ) {
        static OpContribution from(OperationRecord rec) {
            int deficitMax = (rec.kind == OpKind.TAKE || rec.kind == OpKind.PUT
                || (rec.kind == OpKind.DELIVER && rec.deficitCount > 0)) ? rec.deficitCount : 0;
            int takeReq = rec.kind == OpKind.TAKE ? rec.requestedCount : 0;
            int putReq = rec.kind == OpKind.PUT ? rec.requestedCount : 0;
            int hash = Objects.hash(
                rec.opId, rec.stepId, rec.kind, rec.itemId, rec.requestedCount,
                rec.takenCount, rec.putCount, rec.droppedCount, rec.deliveredCount,
                rec.pendingUnknownCount, rec.deficitCount, rec.effects, rec.evidenceSource,
                rec.lateEvidenceApplied, rec.issuedAtTick, rec.settledAtTick, rec.detail
            );
            return new OpContribution(
                rec.takenCount,
                rec.putCount,
                rec.droppedCount,
                rec.deliveredCount,
                rec.pendingUnknownCount,
                deficitMax,
                takeReq,
                putReq,
                rec.effects == EffectsState.UNKNOWN,
                rec.effects == EffectsState.CONFIRMED,
                rec.evidenceSource == EvidenceSource.AMBIGUOUS,
                rec.evidenceSource == EvidenceSource.MISSING,
                rec.breakBudgetCounted,
                rec.placeBudgetCounted,
                hash
            );
        }
    }

    private static final class JobAggregate {
        final Map<String, OpContribution> byOp = new HashMap<>();
        final Set<String> unresolvedOpIds = new LinkedHashSet<>();
        int totalTaken = 0;
        int totalPut = 0;
        int totalDropped = 0;
        int totalDelivered = 0;
        int totalPendingUnknown = 0;
        int unknownOpCount = 0;
        int confirmedOpCount = 0;
        int ambiguousOpCount = 0;
        int missingOpCount = 0;
        int liveBreakBudgetUsed = 0;
        int livePlaceBudgetUsed = 0;
        int maxTakeRequested = 0;
        int maxPutRequested = 0;
        int maxDeficit = 0;
        long receiptVersion = 0L;

        void apply(OperationRecord rec) {
            OpContribution next = OpContribution.from(rec);
            OpContribution prev = byOp.put(rec.opId, next);
            if (prev == null) {
                totalTaken += next.taken();
                totalPut += next.put();
                totalDropped += next.dropped();
                totalDelivered += next.delivered();
                totalPendingUnknown += next.pendingUnknown();
                if (next.unknown()) unknownOpCount++;
                if (next.confirmed()) confirmedOpCount++;
                if (next.ambiguous()) ambiguousOpCount++;
                if (next.missing()) missingOpCount++;
                if (next.breakCounted()) liveBreakBudgetUsed++;
                if (next.placeCounted()) livePlaceBudgetUsed++;
                if (next.takeReq() > maxTakeRequested) maxTakeRequested = next.takeReq();
                if (next.putReq() > maxPutRequested) maxPutRequested = next.putReq();
                if (next.deficitForJobMax() > maxDeficit) maxDeficit = next.deficitForJobMax();
                receiptVersion++;
            } else {
                totalTaken += next.taken() - prev.taken();
                totalPut += next.put() - prev.put();
                totalDropped += next.dropped() - prev.dropped();
                totalDelivered += next.delivered() - prev.delivered();
                totalPendingUnknown += next.pendingUnknown() - prev.pendingUnknown();
                if (next.unknown() != prev.unknown()) unknownOpCount += next.unknown() ? 1 : -1;
                if (next.confirmed() != prev.confirmed()) confirmedOpCount += next.confirmed() ? 1 : -1;
                if (next.ambiguous() != prev.ambiguous()) ambiguousOpCount += next.ambiguous() ? 1 : -1;
                if (next.missing() != prev.missing()) missingOpCount += next.missing() ? 1 : -1;
                if (next.breakCounted() != prev.breakCounted()) liveBreakBudgetUsed += next.breakCounted() ? 1 : -1;
                if (next.placeCounted() != prev.placeCounted()) livePlaceBudgetUsed += next.placeCounted() ? 1 : -1;
                boolean needRecomputeMax = false;
                if (next.takeReq() > maxTakeRequested) maxTakeRequested = next.takeReq();
                else if (prev.takeReq() == maxTakeRequested && next.takeReq() < prev.takeReq()) needRecomputeMax = true;
                if (next.putReq() > maxPutRequested) maxPutRequested = next.putReq();
                else if (prev.putReq() == maxPutRequested && next.putReq() < prev.putReq()) needRecomputeMax = true;
                if (next.deficitForJobMax() > maxDeficit) maxDeficit = next.deficitForJobMax();
                else if (prev.deficitForJobMax() == maxDeficit && next.deficitForJobMax() < prev.deficitForJobMax()) needRecomputeMax = true;
                if (needRecomputeMax) recomputeMaxes();
                if (prev.viewHash() != next.viewHash()) receiptVersion++;
            }
            if (isUnknown(rec)) {
                unresolvedOpIds.add(rec.opId);
            } else {
                unresolvedOpIds.remove(rec.opId);
            }
        }

        void remove(String opId) {
            OpContribution prev = byOp.remove(opId);
            if (prev == null) return;
            totalTaken -= prev.taken();
            totalPut -= prev.put();
            totalDropped -= prev.dropped();
            totalDelivered -= prev.delivered();
            totalPendingUnknown -= prev.pendingUnknown();
            if (prev.unknown()) unknownOpCount--;
            if (prev.confirmed()) confirmedOpCount--;
            if (prev.ambiguous()) ambiguousOpCount--;
            if (prev.missing()) missingOpCount--;
            if (prev.breakCounted()) liveBreakBudgetUsed--;
            if (prev.placeCounted()) livePlaceBudgetUsed--;
            unresolvedOpIds.remove(opId);
            if (prev.takeReq() == maxTakeRequested || prev.putReq() == maxPutRequested || prev.deficitForJobMax() == maxDeficit) {
                recomputeMaxes();
            }
        }

        private void recomputeMaxes() {
            int mt = 0, mp = 0, md = 0;
            for (OpContribution c : byOp.values()) {
                if (c.takeReq() > mt) mt = c.takeReq();
                if (c.putReq() > mp) mp = c.putReq();
                if (c.deficitForJobMax() > md) md = c.deficitForJobMax();
            }
            maxTakeRequested = mt;
            maxPutRequested = mp;
            maxDeficit = md;
        }

        JobReceiptView toReceipt(List<OperationReceiptView> views) {
            int jobDeficit = maxDeficit;
            if (maxTakeRequested > 0 && totalTaken < maxTakeRequested) {
                jobDeficit = Math.max(jobDeficit, maxTakeRequested - totalTaken);
            }
            if (maxPutRequested > 0 && totalPut < maxPutRequested) {
                jobDeficit = Math.max(jobDeficit, maxPutRequested - totalPut);
            }
            EffectsState overallEffects;
            if (unknownOpCount > 0 || totalPendingUnknown > 0) {
                overallEffects = EffectsState.UNKNOWN;
            } else if (confirmedOpCount > 0) {
                overallEffects = EffectsState.CONFIRMED;
            } else {
                overallEffects = EffectsState.NONE;
            }
            EvidenceSource overallSource;
            if (ambiguousOpCount > 0) {
                overallSource = EvidenceSource.AMBIGUOUS;
            } else if (missingOpCount > 0 && overallEffects == EffectsState.UNKNOWN) {
                overallSource = EvidenceSource.MISSING;
            } else {
                overallSource = EvidenceSource.SERVER_INBOUND_PACKET;
            }
            return new JobReceiptView(
                overallEffects,
                overallSource,
                totalTaken,
                totalPut,
                totalDropped,
                totalDelivered,
                totalPendingUnknown,
                jobDeficit,
                views
            );
        }
    }

    private final Map<String, OperationRecord> opsById = new LinkedHashMap<>();
    private final LinkedHashSet<String> settledOpOrder = new LinkedHashSet<>();
    private final Map<String, List<OperationRecord>> opsByJob = new LinkedHashMap<>();
    private final Map<String, JobAggregate> jobAggregates = new HashMap<>();
    private final Map<String, Integer> evictedBreakBudgetByJob = new HashMap<>();
    private final Map<String, Integer> evictedPlaceBudgetByJob = new HashMap<>();

    private void syncOpAggregate(OperationRecord rec) {
        if (rec == null || !opsById.containsKey(rec.opId)) return;
        jobAggregates.computeIfAbsent(rec.jobId, k -> new JobAggregate()).apply(rec);
    }

    private void syncActiveOpsAggregates() {
        for (OperationRecord rec : activeSyncOps) {
            syncOpAggregate(rec);
        }
    }

    private void removeOpFromAggregate(OperationRecord rec) {
        JobAggregate agg = jobAggregates.get(rec.jobId);
        if (agg != null) {
            agg.remove(rec.opId);
            if (agg.byOp.isEmpty()) {
                jobAggregates.remove(rec.jobId);
            }
        }
    }

    private void registerOp(OperationRecord rec) {
        opsById.put(rec.opId, rec);
        opsByJob.computeIfAbsent(rec.jobId, k -> new ArrayList<>()).add(rec);
        activeSyncOps.add(rec);
        syncOpAggregate(rec);
        evictSettledOpsIfNeeded();
    }
    private final Set<OperationRecord> activeSyncOps = new LinkedHashSet<>();
    private final Set<String> consumedOpenPacketKeys = new LinkedHashSet<>();
    private final Set<String> consumedUseItemSlotKeys = new LinkedHashSet<>();
    private final Map<String, Long> reconciledInventorySeqFloorBySession = new HashMap<>();
    private final Map<UUID, String> dropEntityToOpId = new HashMap<>();
    private final List<RestoredEntry> restoredUnresolvedOps = new ArrayList<>();
    private final List<Consumer<OperationRecord>> lateEvidenceListeners = new CopyOnWriteArrayList<>();
    private final List<Runnable> stateChangeListeners = new CopyOnWriteArrayList<>();
    private long lastReconcileTick = -1L;

    public void addLateEvidenceListener(Consumer<OperationRecord> listener) {
        if (listener != null) {
            lateEvidenceListeners.add(listener);
        }
    }

    public void addStateChangeListener(Runnable listener) {
        if (listener != null) {
            stateChangeListeners.add(listener);
        }
    }

    private void notifyStateChanged(boolean changed) {
        if (!changed) return;
        for (Runnable listener : stateChangeListeners) {
            listener.run();
        }
    }

    public void clear() {
        boolean hadUnknown = false;
        synchronized (this) {
            if (!restoredUnresolvedOps.isEmpty()) {
                hadUnknown = true;
            } else {
                for (OperationRecord rec : opsById.values()) {
                    if (isUnknown(rec)) {
                        hadUnknown = true;
                        break;
                    }
                }
            }
            opsById.clear();
            settledOpOrder.clear();
            opsByJob.clear();
            jobAggregates.clear();
            evictedBreakBudgetByJob.clear();
            evictedPlaceBudgetByJob.clear();
            activeSyncOps.clear();
            consumedOpenPacketKeys.clear();
            consumedUseItemSlotKeys.clear();
            reconciledInventorySeqFloorBySession.clear();
            dropEntityToOpId.clear();
            restoredUnresolvedOps.clear();
            lastReconcileTick = -1L;
        }
        notifyStateChanged(hadUnknown);
    }

    public synchronized OperationRecord beginTransferOp(
        String jobId,
        String stepId,
        OpKind kind,
        BlockPosDto containerPos,
        int menuContainerId,
        int containerSlotCount,
        String itemId,
        int requestedCount,
        boolean allowPartial,
        long tick,
        int baselineContainerCount,
        int baselineCompanionCount,
        Map<Integer, Integer> initialMenuSlots,
        Map<Integer, Integer> initialPlayerSlots
    ) {
        return beginTransferOp(
            jobId, stepId, kind, containerPos, menuContainerId, containerSlotCount,
            itemId, requestedCount, allowPartial, tick,
            baselineContainerCount, baselineCompanionCount, 0,
            initialMenuSlots, initialPlayerSlots, null, null, 0L
        );
    }

    public synchronized OperationRecord beginTransferOp(
        String jobId,
        String stepId,
        OpKind kind,
        BlockPosDto containerPos,
        int menuContainerId,
        int containerSlotCount,
        String itemId,
        int requestedCount,
        boolean allowPartial,
        long tick,
        int baselineContainerCount,
        int baselineCompanionCount,
        int baselineCarriedCount,
        Map<Integer, Integer> initialMenuSlots,
        Map<Integer, Integer> initialPlayerSlots
    ) {
        return beginTransferOp(
            jobId, stepId, kind, containerPos, menuContainerId, containerSlotCount,
            itemId, requestedCount, allowPartial, tick,
            baselineContainerCount, baselineCompanionCount, baselineCarriedCount,
            initialMenuSlots, initialPlayerSlots, null, null, 0L
        );
    }

    public synchronized OperationRecord beginTransferOp(
        String jobId,
        String stepId,
        OpKind kind,
        BlockPosDto containerPos,
        int menuContainerId,
        int containerSlotCount,
        String itemId,
        int requestedCount,
        boolean allowPartial,
        long tick,
        int baselineContainerCount,
        int baselineCompanionCount,
        int baselineCarriedCount,
        Map<Integer, Integer> initialMenuSlots,
        Map<Integer, Integer> initialPlayerSlots,
        @Nullable String dimensionId,
        @Nullable Collection<BlockPosDto> containerCluster,
        long menuGeneration
    ) {
        supersedeStoppedSyncOps(kind, menuContainerId, dimensionId, containerPos, containerCluster, menuGeneration, -1, itemId, -1, -1, null);
        String opId = nextOpId();
        OperationRecord rec = new OperationRecord(
            opId, jobId, stepId, kind, containerPos, menuContainerId, containerSlotCount,
            itemId, requestedCount, allowPartial, tick,
            baselineContainerCount, baselineCompanionCount, baselineCarriedCount, 0,
            initialMenuSlots, initialPlayerSlots, dimensionId, containerCluster, menuGeneration
        );
        rec.deficitCount = requestedCount;
        registerOp(rec);
        return rec;
    }

    public synchronized OperationRecord beginDeliveryOp(
        String jobId,
        String stepId,
        String itemId,
        int requestedCount,
        long tick,
        int baselineCompanionCount,
        int baselineOwnerCount,
        Map<Integer, Integer> initialPlayerSlots
    ) {
        supersedeStoppedSyncOps(OpKind.DELIVER, 0, null, null, null, 0L, -1, itemId, -1, -1, null);
        String opId = nextOpId();
        OperationRecord rec = new OperationRecord(
            opId, jobId, stepId, OpKind.DELIVER, null, 0, 0,
            itemId, requestedCount, true, tick,
            0, baselineCompanionCount, 0, baselineOwnerCount,
            Map.of(), initialPlayerSlots
        );
        rec.deficitCount = requestedCount;
        registerOp(rec);
        return rec;
    }

    public synchronized OperationRecord beginDropOp(
        String jobId,
        String stepId,
        String itemId,
        int requestedCount,
        long tick,
        int baselineCompanionCount,
        Map<Integer, Integer> initialPlayerSlots
    ) {
        supersedeStoppedSyncOps(OpKind.DROP, 0, null, null, null, 0L, -1, itemId, -1, -1, null);
        String opId = nextOpId();
        OperationRecord rec = new OperationRecord(
            opId, jobId, stepId, OpKind.DROP, null, 0, 0,
            itemId, requestedCount, true, tick,
            0, baselineCompanionCount, 0, 0,
            Map.of(), initialPlayerSlots
        );
        rec.deficitCount = requestedCount;
        registerOp(rec);
        return rec;
    }

    public synchronized OperationRecord beginMenuClickOp(
        String jobId,
        String stepId,
        @Nullable BlockPosDto containerPos,
        int menuContainerId,
        int containerSlotCount,
        int clickedSlotIndex,
        @Nullable String itemId,
        long tick,
        @Nullable Map<Integer, PacketEvidenceBus.SlotItemSnapshot> baselineSlots,
        @Nullable String baselineCarriedItemId,
        int baselineCarriedCount,
        @Nullable String dimensionId,
        @Nullable Collection<BlockPosDto> containerCluster,
        long menuGeneration
    ) {
        supersedeStoppedSyncOps(OpKind.MENU_CLICK, menuContainerId, dimensionId, containerPos, containerCluster, menuGeneration, clickedSlotIndex, itemId, -1, -1, null);
        if (menuContainerId == 0 && clickedSlotIndex >= 0) {
            supersedeReconciledUseItemsOnSlots(dimensionId, 0, Set.of(clickedSlotIndex));
        }
        String opId = nextOpId();
        String effItemId = (itemId == null || itemId.isBlank()) ? "minecraft:air" : itemId;
        String effCarriedId = (baselineCarriedItemId == null || baselineCarriedItemId.isBlank()) ? "minecraft:air" : baselineCarriedItemId;
        OperationRecord rec = new OperationRecord(
            opId, jobId, stepId, OpKind.MENU_CLICK, containerPos, menuContainerId, containerSlotCount,
            effItemId, 1, false, tick,
            0, 0, baselineCarriedCount, 0,
            Map.of(), Map.of(), dimensionId, containerCluster, menuGeneration
        );
        rec.clickedSlotIndex = clickedSlotIndex;
        rec.baselineCarriedItemId = effCarriedId;
        rec.observedCarriedItemId = effCarriedId;
        if (baselineSlots != null) {
            rec.baselineAllSlots.putAll(baselineSlots);
        }
        rec.deficitCount = 1;
        registerOp(rec);
        return rec;
    }

    public void setMenuClickExpectedDelta(
        String opId,
        @Nullable Map<Integer, PacketEvidenceBus.SlotItemSnapshot> changedSlots,
        boolean carriedChanged,
        @Nullable String expectedCarriedItemId,
        int expectedCarriedCount,
        long tick
    ) {
        List<OperationRecord> lateToNotify = new ArrayList<>();
        boolean changed = false;
        synchronized (this) {
            OperationRecord rec = opsById.get(opId);
            if (rec == null || !isMenuDeltaOp(rec.kind) || rec.settled) return;
            boolean wasUnknown = isUnknown(rec);
            rec.expectedChangedSlots.clear();
            if (changedSlots != null) {
                rec.expectedChangedSlots.putAll(changedSlots);
                supersedeReconciledUseItemsOnSlots(rec.dimensionId, rec.menuContainerId, rec.expectedChangedSlots.keySet());
            }
            rec.expectedCarriedChanged = carriedChanged;
            rec.expectedCarriedItemId = (expectedCarriedItemId == null || expectedCarriedItemId.isBlank())
                ? "minecraft:air" : expectedCarriedItemId;
            rec.expectedCarriedCount = Math.max(0, expectedCarriedCount);
            rec.hasExpectedMenuClickDelta = true;
            int expectedTotal = rec.expectedChangedSlots.size() + (carriedChanged ? 1 : 0);
            if (expectedTotal > 0 && rec.effects == EffectsState.UNKNOWN) {
                rec.pendingUnknownCount = expectedTotal;
            }
            if (rec.anySyncPacketReceived) {
                evaluateMenuClick(rec, tick, false, lateToNotify);
            }
            syncOpAggregate(rec);
            changed = wasUnknown != isUnknown(rec);
        }
        notifyLateEvidenceAll(lateToNotify);
        notifyStateChanged(changed);
    }

    public void markMenuClickNoOp(String opId, long tick, String reason) {
        boolean changed = false;
        synchronized (this) {
            OperationRecord rec = opsById.get(opId);
            if (rec == null || rec.settled) return;
            boolean wasUnknown = isUnknown(rec);
            rec.effects = EffectsState.NONE;
            rec.evidenceSource = EvidenceSource.SERVER_INBOUND_PACKET;
            rec.pendingUnknownCount = 0;
            rec.deficitCount = 0;
            rec.menuClickConfirmed = false;
            rec.menuClickChangedCount = 0;
            markSettled(rec, tick);
            rec.detail = reason == null ? "" : reason;
            deactivateSync(rec);
            syncOpAggregate(rec);
            evictSettledOpsIfNeeded();
            changed = wasUnknown;
        }
        notifyStateChanged(changed);
    }

    public synchronized OperationRecord beginBlockOp(
        OpKind kind,
        String jobId,
        String stepId,
        @Nullable String dimensionId,
        BlockPosDto pos,
        @Nullable String expectedBeforeBlockId,
        @Nullable String expectedAfterBlockId,
        long tick
    ) {
        return beginBlockOp(
            kind, jobId, stepId, dimensionId, pos,
            expectedBeforeBlockId, expectedAfterBlockId, null, 0L, null, tick
        );
    }

    public synchronized OperationRecord beginBlockOp(
        OpKind kind,
        String jobId,
        String stepId,
        @Nullable String dimensionId,
        BlockPosDto pos,
        @Nullable String expectedBeforeBlockId,
        @Nullable String expectedAfterBlockId,
        @Nullable String expectedBeforeBlockState,
        long tick
    ) {
        return beginBlockOp(
            kind, jobId, stepId, dimensionId, pos,
            expectedBeforeBlockId, expectedAfterBlockId, expectedBeforeBlockState, 0L, null, tick
        );
    }

    public synchronized OperationRecord beginBlockOp(
        OpKind kind,
        String jobId,
        String stepId,
        @Nullable String dimensionId,
        BlockPosDto pos,
        @Nullable String expectedBeforeBlockId,
        @Nullable String expectedAfterBlockId,
        @Nullable String expectedBeforeBlockState,
        long baselineMenuGeneration,
        @Nullable String connectionSessionId,
        long tick
    ) {
        if (kind != OpKind.BREAK_BLOCK && kind != OpKind.PLACE_BLOCK && kind != OpKind.USE_BLOCK) {
            throw new IllegalArgumentException("beginBlockOp requires BREAK_BLOCK, PLACE_BLOCK, or USE_BLOCK; got " + kind);
        }
        supersedeStoppedSyncOps(kind, 0, dimensionId, pos, pos != null ? List.of(pos) : null, 0L, -1, null, -1, -1, null);
        String opId = nextOpId();
        String effItem = (expectedAfterBlockId != null && !expectedAfterBlockId.isBlank())
            ? expectedAfterBlockId
            : (expectedBeforeBlockId == null ? "minecraft:air" : expectedBeforeBlockId);
        OperationRecord rec = new OperationRecord(
            opId, jobId, stepId, kind, pos, 0, 0,
            effItem, 1, false, tick,
            0, 0, 0, 0,
            Map.of(), Map.of(), dimensionId, List.of(pos), 0L
        );
        rec.expectedBeforeBlockId = expectedBeforeBlockId;
        rec.expectedAfterBlockId = expectedAfterBlockId;
        rec.expectedBeforeBlockState = expectedBeforeBlockState;
        rec.baselineMenuGeneration = Math.max(0L, baselineMenuGeneration);
        rec.connectionSessionId = connectionSessionId;
        rec.deficitCount = 1;
        registerOp(rec);
        return rec;
    }

    public synchronized void markBreakBudgetCounted(String opId) {
        OperationRecord rec = opsById.get(opId);
        if (rec != null && rec.kind == OpKind.BREAK_BLOCK) {
            rec.breakBudgetCounted = true;
            syncOpAggregate(rec);
        }
    }

    public synchronized void markPlaceBudgetCounted(String opId) {
        OperationRecord rec = opsById.get(opId);
        if (rec != null && (rec.kind == OpKind.PLACE_BLOCK || rec.kind == OpKind.USE_BLOCK)) {
            rec.placeBudgetCounted = true;
            syncOpAggregate(rec);
        }
    }

    public synchronized void setSecondaryBlockTarget(
        String opId,
        @Nullable BlockPosDto secondaryPos,
        @Nullable String beforeBlockId,
        @Nullable String beforeBlockState
    ) {
        OperationRecord rec = opsById.get(opId);
        if (rec != null && rec.kind == OpKind.USE_BLOCK) {
            rec.secondaryExpectedPos = secondaryPos;
            rec.secondaryExpectedBeforeBlockId = beforeBlockId;
            rec.secondaryExpectedBeforeBlockState = beforeBlockState;
        }
    }

    public synchronized void setExpectedBeforeBlockEntityHash(String opId, @Nullable String nbtHash) {
        OperationRecord rec = opsById.get(opId);
        if (rec != null && rec.kind == OpKind.USE_BLOCK) {
            rec.expectedBeforeBeNbtHash = nbtHash;
        }
    }

    public synchronized void setUseBlockHandBaseline(
        String opId,
        int menuSlot,
        PacketEvidenceBus.SlotItemSnapshot baseline,
        long baselineEvidenceSeq,
        @Nullable String connectionSessionId
    ) {
        OperationRecord rec = opsById.get(opId);
        if (rec == null || rec.kind != OpKind.USE_BLOCK || baseline == null || menuSlot < 0) {
            return;
        }
        String effItem = (baseline.itemId() == null || baseline.itemId().isBlank()) ? "minecraft:air" : baseline.itemId();
        int baseCount = Math.max(0, baseline.count());
        rec.clickedSlotIndex = menuSlot;
        rec.useBlockHandBaselineRecorded = true;
        rec.useItemBaselineItemId = effItem;
        rec.useItemBaselineCount = baseCount;
        rec.useItemBaselineDamage = baseline.damage();
        rec.useItemBaselineVariant = baseline.variantFingerprint();
        if (connectionSessionId != null && !connectionSessionId.isBlank()) {
            rec.connectionSessionId = connectionSessionId;
        }
        rec.baselineEvidenceSeq = applyReconciledSeqFloor(rec.connectionSessionId, baselineEvidenceSeq);
        rec.baselineAllSlots.put(menuSlot, new PacketEvidenceBus.SlotItemSnapshot(
            menuSlot, effItem, baseCount, baseline.damage(), baseline.variantFingerprint()
        ));
    }

    public void markUseBlockActionConsumed(String opId, boolean consumed) {
        List<OperationRecord> lateToNotify = new ArrayList<>();
        boolean changed = false;
        synchronized (this) {
            OperationRecord rec = opsById.get(opId);
            if (rec == null || rec.kind != OpKind.USE_BLOCK || rec.settled) {
                return;
            }
            rec.useBlockActionConsumed = consumed;
            if (consumed && rec.useBlockHandBaselineRecorded && rec.clickedSlotIndex >= 0
                && rec.observedAllSlots.containsKey(rec.clickedSlotIndex)) {
                long evalTick = rec.lastPacketTick >= 0L ? rec.lastPacketTick : rec.issuedAtTick;
                changed = evaluateUseBlockHandDelta(rec, evalTick, lateToNotify);
                syncOpAggregate(rec);
            }
        }
        notifyLateEvidenceAll(lateToNotify);
        notifyStateChanged(changed);
    }

    public synchronized int countBreakBudgetUsed(String jobId) {
        JobAggregate agg = jobAggregates.get(jobId);
        return evictedBreakBudgetByJob.getOrDefault(jobId, 0) + (agg == null ? 0 : agg.liveBreakBudgetUsed);
    }

    public synchronized int countPlaceBudgetUsed(String jobId) {
        JobAggregate agg = jobAggregates.get(jobId);
        return evictedPlaceBudgetByJob.getOrDefault(jobId, 0) + (agg == null ? 0 : agg.livePlaceBudgetUsed);
    }

    public synchronized boolean hasPendingUnknown(String jobId) {
        JobAggregate agg = jobAggregates.get(jobId);
        return agg != null && (agg.unknownOpCount > 0 || agg.totalPendingUnknown > 0);
    }

    public synchronized long getJobReceiptVersion(String jobId) {
        JobAggregate agg = jobAggregates.get(jobId);
        return agg == null ? 0L : agg.receiptVersion;
    }

    public synchronized OperationRecord beginUseItemOp(
        String jobId,
        String stepId,
        @Nullable String dimensionId,
        String itemId,
        int targetMenuSlotIndex,
        int baselineCount,
        long tick
    ) {
        String effItem = (itemId == null || itemId.isBlank()) ? "minecraft:air" : itemId;
        return beginUseItemOp(
            jobId, stepId, dimensionId, null,
            new PacketEvidenceBus.SlotItemSnapshot(targetMenuSlotIndex, effItem, baselineCount),
            null, -1L, tick
        );
    }

    public synchronized OperationRecord beginUseItemOp(
        String jobId,
        String stepId,
        @Nullable String dimensionId,
        @Nullable String hand,
        PacketEvidenceBus.SlotItemSnapshot baseline,
        @Nullable String connectionSessionId,
        long baselineEvidenceSeq,
        long tick
    ) {
        int slot = baseline.slot();
        String effItem = (baseline.itemId() == null || baseline.itemId().isBlank()) ? "minecraft:air" : baseline.itemId();
        int baseCount = Math.max(0, baseline.count());
        supersedeStoppedSyncOps(OpKind.USE_ITEM, 0, dimensionId, null, null, 0L, slot, effItem, -1, -1, null);
        String opId = nextOpId();
        OperationRecord rec = new OperationRecord(
            opId, jobId, stepId, OpKind.USE_ITEM, null, 0, 0,
            effItem, 1, false, tick,
            0, baseCount, 0, 0,
            Map.of(), Map.of(slot, baseCount), dimensionId, null, 0L
        );
        rec.clickedSlotIndex = slot;
        rec.useItemHand = hand;
        rec.useItemBaselineItemId = effItem;
        rec.useItemBaselineCount = baseCount;
        rec.useItemBaselineDamage = baseline.damage();
        rec.useItemBaselineVariant = baseline.variantFingerprint();
        rec.connectionSessionId = connectionSessionId;
        rec.baselineEvidenceSeq = applyReconciledSeqFloor(connectionSessionId, baselineEvidenceSeq);
        rec.baselineAllSlots.put(slot, new PacketEvidenceBus.SlotItemSnapshot(
            slot, effItem, baseCount, baseline.damage(), baseline.variantFingerprint()
        ));
        rec.deficitCount = 1;
        registerOp(rec);
        return rec;
    }

    public synchronized OperationRecord beginMenuDeltaOp(
        OpKind kind,
        String jobId,
        String stepId,
        @Nullable BlockPosDto containerPos,
        int menuContainerId,
        int containerSlotCount,
        @Nullable String outputItemId,
        int expectedOutputCount,
        long tick,
        @Nullable Map<Integer, PacketEvidenceBus.SlotItemSnapshot> baselineSlots,
        @Nullable String baselineCarriedItemId,
        int baselineCarriedCount,
        @Nullable String dimensionId,
        @Nullable Collection<BlockPosDto> containerCluster,
        long menuGeneration
    ) {
        if (kind != OpKind.CRAFT && kind != OpKind.SMELT_LOAD && kind != OpKind.SMELT_COLLECT) {
            throw new IllegalArgumentException("beginMenuDeltaOp requires CRAFT, SMELT_LOAD, or SMELT_COLLECT; got " + kind);
        }
        supersedeStoppedSyncOps(kind, menuContainerId, dimensionId, containerPos, containerCluster, menuGeneration, -1, outputItemId, -1, -1, null);
        if (menuContainerId == 0) {
            supersedeReconciledUseItemsOnSlots(dimensionId, 0, PLAYER_INVENTORY_MENU_SLOTS);
        }
        String opId = nextOpId();
        String effItem = (outputItemId == null || outputItemId.isBlank()) ? "minecraft:air" : outputItemId;
        String effCarriedId = (baselineCarriedItemId == null || baselineCarriedItemId.isBlank()) ? "minecraft:air" : baselineCarriedItemId;
        int effRequested = Math.max(1, expectedOutputCount);
        OperationRecord rec = new OperationRecord(
            opId, jobId, stepId, kind, containerPos, menuContainerId, containerSlotCount,
            effItem, effRequested, false, tick,
            0, 0, baselineCarriedCount, 0,
            Map.of(), Map.of(), dimensionId, containerCluster, menuGeneration
        );
        rec.baselineCarriedItemId = effCarriedId;
        rec.observedCarriedItemId = effCarriedId;
        rec.expectedOutputItemId = effItem;
        rec.expectedOutputCount = effRequested;
        if (baselineSlots != null) {
            rec.baselineAllSlots.putAll(baselineSlots);
        }
        rec.deficitCount = effRequested;
        registerOp(rec);
        return rec;
    }

    public synchronized OperationRecord beginEatOp(
        String jobId,
        String stepId,
        @Nullable String dimensionId,
        String itemId,
        int targetMenuSlotIndex,
        int baselineCount,
        int baselineFood,
        float baselineHealth,
        float baselineSaturation,
        long tick
    ) {
        return beginEatOp(
            jobId, stepId, dimensionId, itemId, targetMenuSlotIndex, baselineCount,
            baselineFood, baselineHealth, baselineSaturation, true, tick
        );
    }

    public synchronized OperationRecord beginEatOp(
        String jobId,
        String stepId,
        @Nullable String dimensionId,
        String itemId,
        int targetMenuSlotIndex,
        int baselineCount,
        int baselineFood,
        float baselineHealth,
        float baselineSaturation,
        boolean requireHealthFoodIncrease,
        long tick
    ) {
        supersedeStoppedSyncOps(OpKind.EAT, 0, dimensionId, null, null, 0L, targetMenuSlotIndex, itemId, -1, -1, null);
        String opId = nextOpId();
        String effItem = (itemId == null || itemId.isBlank()) ? "minecraft:air" : itemId;
        OperationRecord rec = new OperationRecord(
            opId, jobId, stepId, OpKind.EAT, null, 0, 0,
            effItem, 1, false, tick,
            0, baselineCount, 0, 0,
            Map.of(), Map.of(targetMenuSlotIndex, baselineCount), dimensionId, null, 0L
        );
        rec.clickedSlotIndex = targetMenuSlotIndex;
        rec.useItemBaselineItemId = effItem;
        rec.useItemBaselineCount = baselineCount;
        rec.baselineFood = baselineFood;
        rec.baselineHealth = baselineHealth;
        rec.baselineSaturation = baselineSaturation;
        rec.requireHealthFoodIncrease = requireHealthFoodIncrease;
        rec.deficitCount = 1;
        registerOp(rec);
        return rec;
    }

    public synchronized OperationRecord beginAttackEntityOp(
        String jobId,
        String stepId,
        @Nullable String dimensionId,
        int targetEntityId,
        @Nullable UUID targetEntityUuid,
        @Nullable String targetEntityType,
        int companionEntityId,
        long tick
    ) {
        supersedeStoppedSyncOps(OpKind.ATTACK_ENTITY, 0, dimensionId, null, null, 0L, -1, null, targetEntityId, companionEntityId, targetEntityUuid);
        String opId = nextOpId();
        String effItem = (targetEntityType == null || targetEntityType.isBlank()) ? "entity" : targetEntityType;
        OperationRecord rec = new OperationRecord(
            opId, jobId, stepId, OpKind.ATTACK_ENTITY, null, 0, 0,
            effItem, 1, false, tick,
            0, 0, 0, 0,
            Map.of(), Map.of(), dimensionId, null, 0L
        );
        rec.targetEntityId = targetEntityId;
        rec.targetEntityUuid = targetEntityUuid;
        rec.companionEntityId = companionEntityId;
        rec.deficitCount = 1;
        registerOp(rec);
        return rec;
    }

    public synchronized OperationRecord beginUseEntityOp(
        String jobId,
        String stepId,
        @Nullable String dimensionId,
        int targetEntityId,
        @Nullable UUID targetEntityUuid,
        @Nullable String targetEntityType,
        int companionEntityId,
        int handMenuSlotIndex,
        @Nullable String handItemId,
        int handBaselineCount,
        long tick
    ) {
        return beginUseEntityOp(
            jobId, stepId, dimensionId, targetEntityId, targetEntityUuid, targetEntityType,
            companionEntityId, handMenuSlotIndex, handItemId, handBaselineCount, 0L, null, tick
        );
    }

    public synchronized OperationRecord beginUseEntityOp(
        String jobId,
        String stepId,
        @Nullable String dimensionId,
        int targetEntityId,
        @Nullable UUID targetEntityUuid,
        @Nullable String targetEntityType,
        int companionEntityId,
        int handMenuSlotIndex,
        @Nullable String handItemId,
        int handBaselineCount,
        long baselineMenuGeneration,
        @Nullable String connectionSessionId,
        long tick
    ) {
        supersedeStoppedSyncOps(OpKind.USE_ENTITY, 0, dimensionId, null, null, 0L, handMenuSlotIndex, handItemId, targetEntityId, companionEntityId, targetEntityUuid);
        String opId = nextOpId();
        String effItem = (handItemId == null || handItemId.isBlank())
            ? ((targetEntityType == null || targetEntityType.isBlank()) ? "entity" : targetEntityType)
            : handItemId;
        OperationRecord rec = new OperationRecord(
            opId, jobId, stepId, OpKind.USE_ENTITY, null, 0, 0,
            effItem, 1, false, tick,
            0, handBaselineCount, 0, 0,
            Map.of(), handMenuSlotIndex >= 0 ? Map.of(handMenuSlotIndex, handBaselineCount) : Map.of(),
            dimensionId, null, 0L
        );
        rec.targetEntityId = targetEntityId;
        rec.targetEntityUuid = targetEntityUuid;
        rec.companionEntityId = companionEntityId;
        rec.clickedSlotIndex = handMenuSlotIndex;
        rec.useItemBaselineItemId = (handItemId == null || handItemId.isBlank()) ? "minecraft:air" : handItemId;
        rec.useItemBaselineCount = handBaselineCount;
        rec.baselineMenuGeneration = Math.max(0L, baselineMenuGeneration);
        rec.connectionSessionId = connectionSessionId;
        rec.baselineEvidenceSeq = applyReconciledSeqFloor(connectionSessionId, rec.baselineEvidenceSeq);
        rec.deficitCount = 1;
        registerOp(rec);
        return rec;
    }

    public synchronized OperationRecord beginSleepOp(
        String jobId,
        String stepId,
        @Nullable String dimensionId,
        BlockPosDto bedPos,
        int companionEntityId,
        long tick
    ) {
        supersedeStoppedSyncOps(OpKind.SLEEP, 0, dimensionId, bedPos, bedPos != null ? List.of(bedPos) : null, 0L, -1, null, -1, companionEntityId, null);
        String opId = nextOpId();
        OperationRecord rec = new OperationRecord(
            opId, jobId, stepId, OpKind.SLEEP, bedPos, 0, 0,
            "minecraft:bed", 1, false, tick,
            0, 0, 0, 0,
            Map.of(), Map.of(), dimensionId, bedPos != null ? List.of(bedPos) : null, 0L
        );
        rec.companionEntityId = companionEntityId;
        rec.deficitCount = 1;
        registerOp(rec);
        return rec;
    }

    public synchronized OperationRecord beginMountOp(
        String jobId,
        String stepId,
        @Nullable String dimensionId,
        int vehicleEntityId,
        @Nullable UUID vehicleEntityUuid,
        @Nullable String vehicleType,
        int companionEntityId,
        long tick
    ) {
        return beginVehicleOp(OpKind.MOUNT, jobId, stepId, dimensionId, vehicleEntityId, vehicleEntityUuid, vehicleType, companionEntityId, tick);
    }

    public synchronized OperationRecord beginDismountOp(
        String jobId,
        String stepId,
        @Nullable String dimensionId,
        int vehicleEntityId,
        @Nullable UUID vehicleEntityUuid,
        @Nullable String vehicleType,
        int companionEntityId,
        long tick
    ) {
        return beginVehicleOp(OpKind.DISMOUNT, jobId, stepId, dimensionId, vehicleEntityId, vehicleEntityUuid, vehicleType, companionEntityId, tick);
    }

    private OperationRecord beginVehicleOp(
        OpKind kind,
        String jobId,
        String stepId,
        @Nullable String dimensionId,
        int vehicleEntityId,
        @Nullable UUID vehicleEntityUuid,
        @Nullable String vehicleType,
        int companionEntityId,
        long tick
    ) {
        supersedeStoppedSyncOps(kind, 0, dimensionId, null, null, 0L, -1, null, vehicleEntityId, companionEntityId, vehicleEntityUuid);
        String opId = nextOpId();
        String effItem = (vehicleType == null || vehicleType.isBlank()) ? "vehicle" : vehicleType;
        OperationRecord rec = new OperationRecord(
            opId, jobId, stepId, kind, null, 0, 0,
            effItem, 1, false, tick,
            0, 0, 0, 0,
            Map.of(), Map.of(), dimensionId, null, 0L
        );
        rec.targetEntityId = vehicleEntityId;
        rec.targetEntityUuid = vehicleEntityUuid;
        rec.companionEntityId = companionEntityId;
        rec.deficitCount = 1;
        registerOp(rec);
        return rec;
    }

    private String nextOpId() {
        return "op-" + sessionToken + "-" + opSeq.getAndIncrement();
    }

    public void markTransferClickIssued(String opId, boolean anyStateChanged) {
        boolean changed = false;
        synchronized (this) {
            OperationRecord rec = opsById.get(opId);
            if (rec == null) return;
            boolean wasUnknown = isUnknown(rec);
            rec.clickIssued = true;
            if (rec.clickIssuedTick < 0L) {
                rec.clickIssuedTick = rec.issuedAtTick;
            }
            rec.clickChangedAnything = rec.clickChangedAnything || anyStateChanged;
            if (anyStateChanged && !rec.settled) {
                rec.effects = EffectsState.UNKNOWN;
                int confirmed = confirmedCountOf(rec);
                rec.pendingUnknownCount = Math.max(1, rec.requestedCount - confirmed);
                if (!rec.anySyncPacketReceived) {
                    rec.evidenceSource = EvidenceSource.MISSING;
                    rec.detail = "Click issued; awaiting server inbound sync packet";
                }
            }
            syncOpAggregate(rec);
            changed = wasUnknown != isUnknown(rec);
        }
        notifyStateChanged(changed);
    }

    public void markTransferNothingAvailable(String opId, long tick) {
        boolean changed = false;
        synchronized (this) {
            OperationRecord rec = opsById.get(opId);
            if (rec == null) return;
            boolean wasUnknown = isUnknown(rec);
            markSettled(rec, tick);
            rec.takenCount = 0;
            rec.putCount = 0;
            rec.pendingUnknownCount = 0;
            rec.deficitCount = rec.requestedCount;
            rec.effects = EffectsState.CONFIRMED;
            rec.evidenceSource = EvidenceSource.SERVER_INBOUND_PACKET;
            rec.detail = "No matching items available or no capacity";
            deactivateSync(rec);
            syncOpAggregate(rec);
            evictSettledOpsIfNeeded();
            changed = wasUnknown;
        }
        notifyStateChanged(changed);
    }

    public void cancelOpBeforeClick(String opId, long tick, String reason) {
        boolean changed = false;
        synchronized (this) {
            OperationRecord rec = opsById.get(opId);
            // A stale cancellation must never erase an issued write awaiting its packet.
            if (rec == null || rec.settled || rec.clickChangedAnything) return;
            boolean wasUnknown = isUnknown(rec);
            rec.effects = EffectsState.NONE;
            rec.pendingUnknownCount = 0;
            rec.breakBudgetCounted = false;
            rec.placeBudgetCounted = false;
            markSettled(rec, tick);
            rec.detail = reason == null ? "" : reason;
            deactivateSync(rec);
            syncOpAggregate(rec);
            evictSettledOpsIfNeeded();
            changed = wasUnknown;
        }
        notifyStateChanged(changed);
    }

    public void markOpExpired(String opId, long tick, String reason) {
        boolean changed = false;
        synchronized (this) {
            OperationRecord rec = opsById.get(opId);
            if (rec == null || rec.settled) return;
            boolean wasUnknown = isUnknown(rec);
            rec.stoppedOrExpired = true;
            if (rec.stoppedAtTick < 0L) {
                rec.stoppedAtTick = tick;
            }
            if (reason != null && !reason.isBlank()) {
                rec.detail = reason;
            }
            if (rec.effects != EffectsState.UNKNOWN) {
                markSettled(rec, tick);
                deactivateSync(rec);
                evictSettledOpsIfNeeded();
            }
            syncOpAggregate(rec);
            changed = wasUnknown != isUnknown(rec);
        }
        notifyStateChanged(changed);
    }

    public void registerThrownEntity(String opId, UUID entityUuid, int count) {
        boolean changed = false;
        synchronized (this) {
            OperationRecord rec = opsById.get(opId);
            if (rec == null) return;
            boolean wasUnknown = isUnknown(rec);
            rec.clickIssued = true;
            rec.clickChangedAnything = true;
            rec.registeredThrownTotal += Math.max(0, count);
            rec.trackedDropEntities.add(entityUuid);
            dropEntityToOpId.put(entityUuid, opId);
            if (rec.kind == OpKind.DELIVER) {
                rec.effects = EffectsState.UNKNOWN;
                rec.evidenceSource = EvidenceSource.MISSING;
                rec.pendingUnknownCount = Math.max(1, rec.requestedCount - rec.deliveredCount);
                rec.detail = "Dropped items near owner; awaiting bound owner pickup attribution";
            }
            syncOpAggregate(rec);
            changed = wasUnknown != isUnknown(rec);
        }
        notifyStateChanged(changed);
    }

    public synchronized String findDeliveryOpByEntity(UUID entityUuid) {
        return dropEntityToOpId.get(entityUuid);
    }

    public synchronized void recordThirdPartyPickupSteal(UUID itemEntityUuid, int stolenCount) {
        String opId = dropEntityToOpId.get(itemEntityUuid);
        if (opId == null) return;
        OperationRecord rec = opsById.get(opId);
        if (rec == null) return;
        rec.stolenByOtherCount += Math.max(0, stolenCount);
        rec.detail = "Dropped items picked up by non-owner player (stolen=" + rec.stolenByOtherCount + ")";
        syncOpAggregate(rec);
    }

    public synchronized void recordTrackedEntityVanished(UUID itemEntityUuid) {
        String opId = dropEntityToOpId.get(itemEntityUuid);
        if (opId == null) return;
        OperationRecord rec = opsById.get(opId);
        if (rec != null) {
            rec.trackedDropEntities.remove(itemEntityUuid);
            if (rec.settled && rec.trackedDropEntities.isEmpty()) {
                dropEntityToOpId.values().removeIf(id -> id.equals(rec.opId));
            }
        }
    }

    public List<String> markJobInFlightStopped(String jobId, long tick) {
        List<String> inFlightIds = new ArrayList<>();
        boolean changed = false;
        synchronized (this) {
            List<OperationRecord> list = opsByJob.getOrDefault(jobId, List.of());
            for (OperationRecord rec : list) {
                if (!rec.settled) {
                    boolean wasUnknown = isUnknown(rec);
                    rec.stoppedOrExpired = true;
                    if (rec.stoppedAtTick < 0L) {
                        rec.stoppedAtTick = tick;
                    }
                    if (rec.clickIssued && rec.clickChangedAnything) {
                        inFlightIds.add(rec.opId);
                        if (rec.effects != EffectsState.CONFIRMED) {
                            rec.effects = EffectsState.UNKNOWN;
                            if (rec.evidenceSource == EvidenceSource.SERVER_INBOUND_PACKET) {
                                rec.evidenceSource = EvidenceSource.MISSING;
                            }
                            rec.pendingUnknownCount = Math.max(1, rec.requestedCount - confirmedCountOf(rec));
                        } else {
                            deactivateSync(rec);
                        }
                    } else {
                        markSettled(rec, tick);
                        rec.effects = EffectsState.NONE;
                        rec.pendingUnknownCount = 0;
                        rec.breakBudgetCounted = false;
                        rec.placeBudgetCounted = false;
                        rec.detail = "Cancelled before issuing action";
                        deactivateSync(rec);
                    }
                    syncOpAggregate(rec);
                    if (wasUnknown != isUnknown(rec)) {
                        changed = true;
                    }
                }
            }
        }
        notifyStateChanged(changed);
        return inFlightIds;
    }

    public void markOpMissingTimeout(String opId, long tick, String reason) {
        boolean changed = false;
        synchronized (this) {
            OperationRecord rec = opsById.get(opId);
            if (rec == null || rec.settled) return;
            boolean wasUnknown = isUnknown(rec);
            rec.stoppedOrExpired = true;
            if (rec.stoppedAtTick < 0L) {
                rec.stoppedAtTick = tick;
            }
            if (rec.thirdPartyInterference) {
                rec.effects = EffectsState.UNKNOWN;
                rec.evidenceSource = EvidenceSource.AMBIGUOUS;
                rec.pendingUnknownCount = Math.max(1, Math.max(rec.thirdPartyRemovedCount, rec.pendingUnknownCount));
                rec.detail = reason;
            } else if (rec.kind == OpKind.DELIVER) {
                if (rec.pendingUnknownCount > 0 && rec.evidenceSource == EvidenceSource.MISSING && rec.stolenByOtherCount == 0) {
                    rec.effects = EffectsState.UNKNOWN;
                    rec.detail = reason;
                } else {
                    rec.effects = rec.deliveredCount > 0 ? EffectsState.CONFIRMED : EffectsState.NONE;
                    rec.evidenceSource = EvidenceSource.SERVER_INBOUND_PACKET;
                    rec.pendingUnknownCount = 0;
                    rec.deficitCount = Math.max(0, rec.requestedCount - rec.deliveredCount);
                    rec.detail = reason;
                }
            } else {
                rec.effects = EffectsState.UNKNOWN;
                if (!((rec.kind == OpKind.USE_ITEM || rec.kind == OpKind.USE_ENTITY)
                    && rec.evidenceSource == EvidenceSource.AMBIGUOUS)) {
                    rec.evidenceSource = EvidenceSource.MISSING;
                }
                rec.pendingUnknownCount = Math.max(1, rec.requestedCount - confirmedCountOf(rec));
                rec.detail = reason;
            }
            if (rec.effects != EffectsState.UNKNOWN || rec.pendingUnknownCount <= 0) {
                markSettled(rec, tick);
                deactivateSync(rec);
                evictSettledOpsIfNeeded();
            }
            syncOpAggregate(rec);
            changed = wasUnknown != isUnknown(rec);
        }
        notifyStateChanged(changed);
    }

    public void markDeliveryUnconfirmed(String opId, long tick, String detail, boolean missingProof) {
        boolean changed = false;
        synchronized (this) {
            OperationRecord rec = opsById.get(opId);
            if (rec == null) return;
            boolean wasUnknown = isUnknown(rec);
            rec.stoppedOrExpired = true;
            if (rec.stoppedAtTick < 0L) {
                rec.stoppedAtTick = tick;
            }
            markSettled(rec, tick);
            rec.deficitCount = Math.max(0, rec.requestedCount - rec.deliveredCount);
            if (missingProof) {
                rec.effects = EffectsState.UNKNOWN;
                rec.evidenceSource = EvidenceSource.MISSING;
                int expected = rec.droppedCount > 0 ? rec.droppedCount : rec.registeredThrownTotal;
                rec.pendingUnknownCount = Math.max(1, expected - rec.deliveredCount - rec.stolenByOtherCount);
                rec.detail = detail;
            } else {
                rec.pendingUnknownCount = 0;
                rec.effects = rec.deliveredCount > 0 ? EffectsState.CONFIRMED : EffectsState.NONE;
                rec.evidenceSource = EvidenceSource.SERVER_INBOUND_PACKET;
                rec.detail = detail;
                deactivateSync(rec);
            }
            syncOpAggregate(rec);
            evictSettledOpsIfNeeded();
            changed = wasUnknown != isUnknown(rec);
        }
        notifyStateChanged(changed);
    }

    public synchronized boolean hasUnsettledActiveOpForJob(String jobId) {
        for (OperationRecord rec : opsByJob.getOrDefault(jobId, List.of())) {
            if (!rec.settled && rec.clickIssued) {
                return true;
            }
        }
        return false;
    }

    public void restoreUnresolvedRecords(List<CompanionStore.UnresolvedOpRecord> records) {
        boolean changed = false;
        synchronized (this) {
            boolean hadEntries = !restoredUnresolvedOps.isEmpty();
            restoredUnresolvedOps.clear();
            if (records != null) {
                for (CompanionStore.UnresolvedOpRecord rec : records) {
                    if (rec != null && rec.pendingUnknownCount() > 0 && "unknown".equalsIgnoreCase(rec.effects())) {
                        restoredUnresolvedOps.add(new RestoredEntry(rec));
                    }
                }
            }
            changed = hadEntries || !restoredUnresolvedOps.isEmpty();
        }
        notifyStateChanged(changed);
    }

    public record ObservedInventorySnapshot(
        @Nullable String dimensionId,
        @Nullable String itemFilter,
        boolean complete,
        boolean truncated,
        boolean inFlightActionActive,
        Map<Integer, PacketEvidenceBus.SlotItemSnapshot> slots,
        @Nullable PacketEvidenceBus.SlotItemSnapshot cursor,
        @Nullable String connectionSessionId,
        long observedEvidenceSeq,
        long currentEvidenceSeq,
        long observedAtTick
    ) {
        public ObservedInventorySnapshot {
            if (slots == null || slots.isEmpty()) {
                slots = Map.of();
            } else {
                Map<Integer, PacketEvidenceBus.SlotItemSnapshot> copy = new HashMap<>();
                for (Map.Entry<Integer, PacketEvidenceBus.SlotItemSnapshot> e : slots.entrySet()) {
                    if (e.getKey() != null && e.getValue() != null) {
                        copy.put(e.getKey(), e.getValue());
                    }
                }
                slots = copy.isEmpty() ? Map.of() : Collections.unmodifiableMap(copy);
            }
        }
    }

    private enum ObserveScope {
        INVENTORY,
        CONTAINER
    }

    public boolean reconcileObservedInventory(@Nullable ObservedInventorySnapshot snapshot) {
        if (snapshot == null) {
            return false;
        }
        return reconcileObservedState(
            ObserveScope.INVENTORY,
            snapshot.dimensionId(),
            null,
            snapshot.itemFilter(),
            snapshot
        );
    }

    public boolean markRestoredInventoryVerified(@Nullable String itemFilter) {
        return reconcileObservedState(ObserveScope.INVENTORY, null, null, itemFilter, null);
    }

    public boolean markRestoredContainerVerified(
        @Nullable String dimensionId,
        @Nullable Collection<BlockPosDto> observedCluster,
        @Nullable String itemFilter
    ) {
        return reconcileObservedState(ObserveScope.CONTAINER, dimensionId, observedCluster, itemFilter, null);
    }

    /**
     * Reconciles live timed-out block ops (USE_BLOCK / BREAK_BLOCK / PLACE_BLOCK) after observing
     * real server block state at all affected positions. Clears live blocking without rewriting
     * historical packet-proof {@code effects}.
     */
    public boolean reconcileLiveAtPositions(
        @Nullable String dimensionId,
        @Nullable Collection<BlockPosDto> observedPositions,
        long currentTick
    ) {
        if (observedPositions == null || observedPositions.isEmpty()) {
            return false;
        }
        Set<BlockPosDto> obsSet = observedPositions instanceof Set<BlockPosDto> s
            ? s : new HashSet<>(observedPositions);
        boolean clearedAny = false;
        synchronized (this) {
            for (OperationRecord rec : opsById.values()) {
                if (!isBlockOp(rec.kind) || !isUnknown(rec) || !rec.stoppedOrExpired || rec.blockReconciledForOtherTasks) {
                    continue;
                }
                if (!dimsOverlap(rec.dimensionId, dimensionId)) {
                    continue;
                }
                Set<BlockPosDto> affected = affectedPositions(rec);
                if (affected.isEmpty() || !obsSet.containsAll(affected)) {
                    continue;
                }
                rec.blockReconciledForOtherTasks = true;
                rec.detail = appendDetailNote(rec.detail, "live_reconciled_at_tick=" + currentTick);
                syncOpAggregate(rec);
                clearedAny = true;
            }
            Iterator<RestoredEntry> it = restoredUnresolvedOps.iterator();
            while (it.hasNext()) {
                RestoredEntry entry = it.next();
                CompanionStore.UnresolvedOpRecord rec = entry.record;
                if (dimensionId != null && rec.dimensionId() != null && !dimensionId.equals(rec.dimensionId())) {
                    continue;
                }
                if (entry.unverifiedBlocks.removeAll(obsSet) && isRestoredFullyVerified(entry)) {
                    it.remove();
                    clearedAny = true;
                }
            }
        }
        notifyStateChanged(clearedAny);
        return clearedAny;
    }

    /**
     * Reconciles a single timed-out block write op against live server block state so it cannot
     * deadlock future tasks with an un-clearable {@code effects="unknown"} footprint.
     */
    public boolean reconcileLiveTimedOutBlockOp(
        @Nullable String opId,
        @Nullable String liveBlockId,
        @Nullable String liveBlockState,
        long currentTick
    ) {
        if (opId == null || opId.isBlank()) {
            return false;
        }
        boolean cleared = false;
        synchronized (this) {
            OperationRecord rec = opsById.get(opId);
            if (rec == null || !isBlockOp(rec.kind) || !isUnknown(rec) || !rec.stoppedOrExpired
                || rec.blockReconciledForOtherTasks) {
                return false;
            }
            String outcome;
            if (rec.expectedAfterBlockId != null && !rec.expectedAfterBlockId.isBlank()) {
                outcome = rec.expectedAfterBlockId.equals(liveBlockId) ? "matches_expected" : "differs_from_expected";
            } else if (rec.kind == OpKind.USE_BLOCK) {
                boolean stateDiff = rec.expectedBeforeBlockState != null && !rec.expectedBeforeBlockState.isBlank()
                    && liveBlockState != null && !liveBlockState.isBlank()
                    && !rec.expectedBeforeBlockState.equals(liveBlockState);
                boolean idDiff = rec.expectedBeforeBlockId != null && !rec.expectedBeforeBlockId.isBlank()
                    && liveBlockId != null && !liveBlockId.isBlank()
                    && !rec.expectedBeforeBlockId.equals(liveBlockId);
                outcome = (stateDiff || idDiff) ? "changed" : "unchanged";
            } else {
                outcome = "observed";
            }
            rec.blockReconciledForOtherTasks = true;
            rec.detail = appendDetailNote(
                rec.detail,
                "live_reconciled=" + (liveBlockId == null ? "unknown" : liveBlockId)
                    + " (" + outcome + " at tick=" + currentTick + ")"
            );
            syncOpAggregate(rec);
            cleared = true;
        }
        notifyStateChanged(cleared);
        return cleared;
    }

    private static boolean isBlockOp(OpKind kind) {
        return kind == OpKind.BREAK_BLOCK || kind == OpKind.PLACE_BLOCK || kind == OpKind.USE_BLOCK;
    }

    private static String appendDetailNote(@Nullable String existing, String note) {
        if (existing == null || existing.isBlank()) {
            return note;
        }
        return existing + "; " + note;
    }

    private boolean reconcileObservedState(
        ObserveScope scope,
        @Nullable String dimensionId,
        @Nullable Collection<BlockPosDto> observedCluster,
        @Nullable String itemFilter,
        @Nullable ObservedInventorySnapshot liveInventory
    ) {
        if (scope == ObserveScope.CONTAINER && (observedCluster == null || observedCluster.isEmpty())) {
            return false;
        }
        boolean clearedAny = false;
        synchronized (this) {
            if (scope == ObserveScope.INVENTORY && liveInventory != null) {
                if (!isCompleteUnfilteredInventoryObservation(liveInventory)) {
                    return false;
                }
                long floor = Math.max(liveInventory.observedEvidenceSeq(), liveInventory.currentEvidenceSeq());
                for (OperationRecord rec : opsById.values()) {
                    if (!canReconcileLiveUseItem(rec, liveInventory)) continue;
                    rec.inventoryReconciledForOtherTasks = true;
                    rec.inventoryReconciledEvidenceSeq = floor;
                    clearedAny = true;
                }
                if (clearedAny) {
                    reconciledInventorySeqFloorBySession.merge(
                        normalizeSessionKey(liveInventory.connectionSessionId()), floor, Math::max
                    );
                }
            } else {
                Iterator<RestoredEntry> it = restoredUnresolvedOps.iterator();
                while (it.hasNext()) {
                    RestoredEntry entry = it.next();
                    CompanionStore.UnresolvedOpRecord rec = entry.record;
                    if (!itemMatches(rec.itemId(), itemFilter)) continue;
                    if (scope == ObserveScope.INVENTORY) {
                        entry.inventoryVerified = true;
                    } else {
                        if (dimensionId != null && rec.dimensionId() != null && !dimensionId.equals(rec.dimensionId())) {
                            continue;
                        }
                        if (!clusterIntersects(rec, observedCluster)) {
                            continue;
                        }
                        entry.unverifiedBlocks.removeAll(observedCluster);
                        entry.containerVerified = true;
                    }
                    if (isRestoredFullyVerified(entry)) {
                        it.remove();
                        clearedAny = true;
                    }
                }
            }
        }
        notifyStateChanged(clearedAny);
        return clearedAny;
    }

    // The persisted cluster and the live dependency guard must cover exactly the same cells.
    private static Set<BlockPosDto> affectedPositions(OperationRecord rec) {
        if (rec.secondaryExpectedPos == null || rec.containerCluster.contains(rec.secondaryExpectedPos)) {
            return rec.containerCluster;
        }
        Set<BlockPosDto> positions = new LinkedHashSet<>(rec.containerCluster);
        positions.add(rec.secondaryExpectedPos);
        return positions;
    }

    public synchronized Set<BlockPosDto> getAllUnresolvedContainers() {
        Set<BlockPosDto> out = new HashSet<>();
        for (OperationRecord rec : opsById.values()) {
            if (isLiveBlocked(rec)) {
                out.addAll(affectedPositions(rec));
            }
        }
        for (RestoredEntry entry : restoredUnresolvedOps) {
            CompanionStore.UnresolvedOpRecord rec = entry.record;
            if (!rec.clusterPositions().isEmpty()) {
                out.addAll(rec.clusterPositions());
            } else if (rec.containerPos() != null) {
                out.add(rec.containerPos());
            }
        }
        return out;
    }

    public synchronized List<UnresolvedFootprint> getAllUnresolvedFootprints() {
        return getUnresolvedFootprintsExcludingJob(null);
    }

    public synchronized List<UnresolvedFootprint> getUnresolvedFootprintsExcludingJob(@Nullable String excludeJobId) {
        List<UnresolvedFootprint> out = new ArrayList<>();
        for (OperationRecord rec : opsById.values()) {
            if (!isLiveBlocked(rec)) continue;
            if (excludeJobId != null && excludeJobId.equals(rec.jobId)) continue;
            boolean cursorAmbiguous = isMenuDeltaOp(rec.kind)
                ? (!Objects.equals(rec.observedCarriedItemId, rec.baselineCarriedItemId)
                    || rec.packetCarriedCount != rec.baselineCarriedCount)
                : (rec.packetCarriedCount != rec.baselineCarriedCount);
            Integer slotIdx = rec.clickedSlotIndex >= 0 ? rec.clickedSlotIndex : null;
            Set<BlockPosDto> footprintCluster = affectedPositions(rec);
            out.add(new UnresolvedFootprint(
                rec.opId,
                rec.jobId,
                rec.kind.wire(),
                rec.itemId,
                rec.containerPos,
                footprintCluster,
                rec.dimensionId,
                cursorAmbiguous,
                false,
                rec.menuContainerId,
                rec.menuGeneration,
                slotIdx,
                rec.targetEntityId,
                rec.targetEntityUuid
            ));
        }
        for (RestoredEntry entry : restoredUnresolvedOps) {
            CompanionStore.UnresolvedOpRecord rec = entry.record;
            if (excludeJobId != null && excludeJobId.equals(rec.jobId())) continue;
            Set<BlockPosDto> cluster = !rec.clusterPositions().isEmpty()
                ? Set.copyOf(rec.clusterPositions())
                : (rec.containerPos() != null ? Set.of(rec.containerPos()) : Set.of());
            out.add(new UnresolvedFootprint(
                rec.opId(),
                rec.jobId(),
                rec.kind(),
                rec.itemId(),
                rec.containerPos(),
                cluster,
                rec.dimensionId(),
                false,
                true
            ));
        }
        return out;
    }

    public synchronized Set<String> getAllUnresolvedItems() {
        Set<String> out = new HashSet<>();
        for (OperationRecord rec : opsById.values()) {
            if (isLiveBlocked(rec) && rec.itemId != null && !rec.itemId.isBlank()) {
                out.add(rec.itemId);
            }
        }
        for (RestoredEntry entry : restoredUnresolvedOps) {
            CompanionStore.UnresolvedOpRecord rec = entry.record;
            if (rec.itemId() != null && !rec.itemId().isBlank()) {
                out.add(rec.itemId());
            }
        }
        return out;
    }

    public synchronized Set<String> getUnresolvedJobIds() {
        Set<String> out = new HashSet<>();
        for (OperationRecord rec : opsById.values()) {
            if (isUnknown(rec) && rec.jobId != null) {
                out.add(rec.jobId);
            }
        }
        return out;
    }

    public synchronized List<CompanionStore.UnresolvedOpRecord> listUnresolvedRecords() {
        return exportUnresolvedRecords();
    }

    public synchronized List<CompanionStore.UnresolvedOpRecord> exportUnresolvedRecords() {
        return exportUnresolvedRecords(false);
    }

    public synchronized List<CompanionStore.UnresolvedOpRecord> exportLiveBlockedUnresolvedRecords() {
        return exportUnresolvedRecords(true);
    }

    private List<CompanionStore.UnresolvedOpRecord> exportUnresolvedRecords(boolean liveBlockedOnly) {
        List<CompanionStore.UnresolvedOpRecord> out = new ArrayList<>();
        Set<String> seenKeys = new HashSet<>();
        for (RestoredEntry entry : restoredUnresolvedOps) {
            CompanionStore.UnresolvedOpRecord rec = entry.record;
            if (seenKeys.add(unresolvedDedupKey(rec))) {
                out.add(rec);
            }
        }
        for (OperationRecord rec : opsById.values()) {
            if (liveBlockedOnly ? !isLiveBlocked(rec) : !isUnknown(rec)) continue;
            CompanionStore.UnresolvedOpRecord exported = new CompanionStore.UnresolvedOpRecord(
                rec.opId,
                rec.jobId,
                rec.kind.wire(),
                rec.itemId,
                rec.requestedCount,
                confirmedCountOf(rec),
                rec.pendingUnknownCount,
                rec.effects.wire(),
                rec.issuedAtTick,
                rec.containerPos,
                rec.dimensionId,
                List.copyOf(affectedPositions(rec))
            );
            if (seenKeys.add(unresolvedDedupKey(exported))) {
                out.add(exported);
            }
        }
        return out;
    }

    /**
     * Settles synchronous in-process {@code menu.broadcastChanges()} bursts immediately on the same tick
     * for partial conserved TAKE/PUT transfers, generic menu_click ops (without expected delta),
     * and partial DROP ops. Async multi-packet paths without this call keep tick-boundary safety.
     */
    public void settleSameTickIfBroadcastComplete(@Nullable String opId, long currentTick) {
        if (opId == null || opId.isBlank()) {
            return;
        }
        List<OperationRecord> lateToNotify = new ArrayList<>();
        boolean changed = false;
        synchronized (this) {
            OperationRecord rec = opsById.get(opId);
            if (rec == null || rec.settled || !rec.clickIssued || !rec.clickChangedAnything || !rec.anySyncPacketReceived) {
                return;
            }
            if (rec.kind == OpKind.TAKE || rec.kind == OpKind.PUT) {
                boolean isTake = rec.kind == OpKind.TAKE;
                int currentPlayerTotal = sumMap(rec.packetPlayerSlotCounts);
                int currentContainerTotal = sumMap(rec.packetMenuSlotCounts);
                int gain = isTake
                    ? Math.max(0, currentPlayerTotal - rec.baselineCompanionCount)
                    : Math.max(0, currentContainerTotal - rec.baselineContainerCount);
                int loss = isTake
                    ? Math.max(0, rec.baselineContainerCount - currentContainerTotal)
                    : Math.max(0, rec.baselineCompanionCount - currentPlayerTotal);
                int cursorDelta = Math.abs(rec.packetCarriedCount - rec.baselineCarriedCount);
                if (gain > 0 && loss == gain && cursorDelta == 0 && gain <= rec.requestedCount) {
                    changed = evaluateTransfer(rec, currentTick, true, lateToNotify);
                }
            } else if (isMenuDeltaOp(rec.kind) && !rec.hasExpectedMenuClickDelta) {
                changed = evaluateMenuClick(rec, currentTick, true, lateToNotify);
            } else if (rec.kind == OpKind.DROP && rec.droppedCount > 0) {
                boolean wasUnknown = isUnknown(rec);
                rec.pendingUnknownCount = 0;
                rec.deficitCount = Math.max(0, rec.requestedCount - rec.droppedCount);
                rec.effects = EffectsState.CONFIRMED;
                rec.evidenceSource = EvidenceSource.SERVER_INBOUND_PACKET;
                markSettled(rec, currentTick);
                rec.detail = "Confirmed drop of " + rec.droppedCount + " " + rec.itemId;
                deactivateSync(rec);
                if (rec.stoppedOrExpired && !rec.lateEvidenceApplied) {
                    rec.lateEvidenceApplied = true;
                    lateToNotify.add(rec);
                }
                syncOpAggregate(rec);
                evictSettledOpsIfNeeded();
                changed = wasUnknown != isUnknown(rec);
            }
            syncActiveOpsAggregates();
        }
        notifyLateEvidenceAll(lateToNotify);
        notifyStateChanged(changed);
    }

    /**
     * Settles multi-slot / partial / out-of-order TAKE, PUT, and DROP bursts after the packet tick completes,
     * keeping incomplete or ambiguous transfers subscribed for future inbound sync packets.
     */
    public void reconcileAtTick(long currentTick) {
        List<OperationRecord> lateToNotify = new ArrayList<>();
        boolean changed = false;
        synchronized (this) {
            lastReconcileTick = Math.max(lastReconcileTick, currentTick);
            for (OperationRecord rec : new ArrayList<>(activeSyncOps)) {
                if (rec.settled || !rec.clickIssued || !rec.clickChangedAnything || !rec.anySyncPacketReceived) continue;
                if (currentTick <= rec.lastEvidenceTick) continue;
                if (rec.kind == OpKind.TAKE || rec.kind == OpKind.PUT) {
                    if (evaluateTransfer(rec, currentTick, true, lateToNotify)) {
                        changed = true;
                    }
                } else if (isMenuDeltaOp(rec.kind)) {
                    if (evaluateMenuClick(rec, currentTick, true, lateToNotify)) {
                        changed = true;
                    }
                } else if (rec.kind == OpKind.DROP && rec.droppedCount > 0) {
                    boolean wasUnknown = isUnknown(rec);
                    rec.pendingUnknownCount = 0;
                    rec.deficitCount = Math.max(0, rec.requestedCount - rec.droppedCount);
                    rec.effects = EffectsState.CONFIRMED;
                    rec.evidenceSource = EvidenceSource.SERVER_INBOUND_PACKET;
                    markSettled(rec, currentTick);
                    rec.detail = "Confirmed drop of " + rec.droppedCount + " " + rec.itemId;
                    deactivateSync(rec);
                    if (rec.stoppedOrExpired && !rec.lateEvidenceApplied) {
                        rec.lateEvidenceApplied = true;
                        lateToNotify.add(rec);
                    }
                    syncOpAggregate(rec);
                    evictSettledOpsIfNeeded();
                    if (wasUnknown != isUnknown(rec)) {
                        changed = true;
                    }
                }
            }
            syncActiveOpsAggregates();
        }
        notifyLateEvidenceAll(lateToNotify);
        notifyStateChanged(changed);
    }

    @Override
    public void onEvidence(PacketEvidenceBus.InboundEvidence evidence) {
        List<OperationRecord> lateToNotify = new ArrayList<>();
        boolean changed = false;
        synchronized (this) {
            if (evidence instanceof PacketEvidenceBus.ContainerSlotPacketEvidence slotEv) {
                changed = reconcileContainerSlotPacket(slotEv, lateToNotify);
            } else if (evidence instanceof PacketEvidenceBus.ContainerContentPacketEvidence contentEv) {
                changed = reconcileContainerContentPacket(contentEv, lateToNotify);
            } else if (evidence instanceof PacketEvidenceBus.ContainerOpenEvidence openEv) {
                changed = reconcileContainerOpenPacket(openEv, lateToNotify);
            } else if (evidence instanceof PacketEvidenceBus.ContainerCloseEvidence closeEv) {
                changed = reconcileContainerClosePacket(closeEv);
            } else if (evidence instanceof PacketEvidenceBus.BlockUpdateEvidence blockEv) {
                changed = reconcileBlockUpdatePacket(blockEv, lateToNotify);
            } else if (evidence instanceof PacketEvidenceBus.BlockEntityUpdateEvidence beEv) {
                changed = reconcileBlockEntityUpdatePacket(beEv, lateToNotify);
            } else if (evidence instanceof PacketEvidenceBus.DeliveryAttributionEvidence delEv) {
                changed = reconcileDeliveryAttribution(delEv, lateToNotify);
            } else if (evidence instanceof PacketEvidenceBus.PlayerHealthFoodEvidence hfEv) {
                changed = reconcileHealthFoodPacket(hfEv, lateToNotify);
            } else if (evidence instanceof PacketEvidenceBus.EntityMountEvidence mountEv) {
                changed = reconcileEntityMountPacket(mountEv, lateToNotify);
            } else if (evidence instanceof PacketEvidenceBus.EntityEventEvidence entEv) {
                changed = reconcileEntityEventPacket(entEv, lateToNotify);
            } else if (evidence instanceof PacketEvidenceBus.SleepStateEvidence sleepEv) {
                changed = reconcileSleepStatePacket(sleepEv, lateToNotify);
            }
            syncActiveOpsAggregates();
        }
        notifyLateEvidenceAll(lateToNotify);
        notifyStateChanged(changed);
    }

    private boolean reconcileContainerOpenPacket(
        PacketEvidenceBus.ContainerOpenEvidence ev,
        List<OperationRecord> lateToNotify
    ) {
        if (consumedOpenPacketKeys.contains(ev.packetKey())) {
            return false;
        }
        boolean hasExplicitOp = ev.sourceOpId() != null && !ev.sourceOpId().isBlank();
        boolean hasExplicitPos = ev.sourcePos() != null;
        boolean hasExplicitEntity = ev.sourceEntityId() > 0;
        boolean hasExplicitAttr = hasExplicitOp || hasExplicitPos || hasExplicitEntity;
        boolean evHasSession = ev.connectionSessionId() != null && !ev.connectionSessionId().isBlank();

        List<OperationRecord> candidates = new ArrayList<>();
        for (OperationRecord rec : new ArrayList<>(activeSyncOps)) {
            if (rec.settled) {
                deactivateSync(rec);
                continue;
            }
            if (!rec.clickIssued || !rec.acceptsContainerSync) continue;
            if (rec.kind != OpKind.USE_BLOCK && rec.kind != OpKind.USE_ENTITY) continue;
            if (!hasExplicitAttr && rec.stoppedOrExpired) continue;
            if (rec.appliedPacketKeys.contains(ev.packetKey())) continue;
            if (ev.capturedAtTick() < rec.issuedAtTick) continue;

            boolean recHasSession = rec.connectionSessionId != null && !rec.connectionSessionId.isBlank();
            if (evHasSession && recHasSession && !ev.connectionSessionId().equals(rec.connectionSessionId)) {
                continue;
            }
            if ((rec.baselineMenuGeneration > 0L || ev.menuGeneration() > 0L)
                && ev.menuGeneration() <= rec.baselineMenuGeneration) {
                continue;
            }
            if (hasExplicitAttr) {
                if (ev.dimensionId() != null && rec.dimensionId != null && !ev.dimensionId().equals(rec.dimensionId)) {
                    continue;
                }
                if (hasExplicitOp && !ev.sourceOpId().equals(rec.opId)) {
                    continue;
                }
                if (hasExplicitPos && !hasExplicitEntity && (rec.kind != OpKind.USE_BLOCK || rec.containerPos == null || !ev.sourcePos().equals(rec.containerPos))) {
                    continue;
                }
                if (hasExplicitEntity && (rec.kind != OpKind.USE_ENTITY || rec.targetEntityId != ev.sourceEntityId())) {
                    continue;
                }
            }
            candidates.add(rec);
        }

        if (!hasExplicitAttr && candidates.size() > 1) {
            List<OperationRecord> live = new ArrayList<>();
            for (OperationRecord rec : candidates) {
                if (!rec.stoppedOrExpired && rec.issuedAtTick <= ev.capturedAtTick()) {
                    live.add(rec);
                }
            }
            if (!live.isEmpty()) {
                candidates = live;
            }
        }

        if (candidates.size() != 1) {
            return false;
        }

        OperationRecord rec = candidates.get(0);
        if (!rec.appliedPacketKeys.add(ev.packetKey())) {
            return false;
        }
        consumedOpenPacketKeys.add(ev.packetKey());
        if (consumedOpenPacketKeys.size() > MAX_CONSUMED_OPEN_KEYS) {
            Iterator<String> it = consumedOpenPacketKeys.iterator();
            if (it.hasNext()) {
                it.next();
                it.remove();
            }
        }

        boolean wasUnknown = isUnknown(rec);
        long evTick = Math.max(ev.capturedAtTick(), lastReconcileTick);
        rec.anySyncPacketReceived = true;
        rec.lastPacketTick = evTick;
        rec.lastEvidenceTick = evTick;
        rec.effects = EffectsState.CONFIRMED;
        rec.evidenceSource = EvidenceSource.SERVER_INBOUND_PACKET;
        rec.pendingUnknownCount = 0;
        rec.deficitCount = 0;
        markSettled(rec, ev.capturedAtTick());
        rec.detail = "Confirmed " + rec.kind.wire() + " opened containerId=" + ev.containerId() + " (menuGen=" + ev.menuGeneration() + ")";
        deactivateSync(rec);
        if (rec.stoppedOrExpired && !rec.lateEvidenceApplied) {
            rec.lateEvidenceApplied = true;
            lateToNotify.add(rec);
        }
        syncOpAggregate(rec);
        evictSettledOpsIfNeeded();
        return wasUnknown != isUnknown(rec);
    }

    private boolean reconcileContainerClosePacket(PacketEvidenceBus.ContainerCloseEvidence ev) {
        boolean changed = false;
        for (OperationRecord rec : new ArrayList<>(activeSyncOps)) {
            if (!rec.clickIssued || !rec.acceptsContainerSync || rec.settled) continue;
            if ((rec.kind == OpKind.TAKE || rec.kind == OpKind.PUT || isMenuDeltaOp(rec.kind))
                && rec.menuContainerId == ev.containerId()) {
                if (rec.effects != EffectsState.CONFIRMED) {
                    boolean wasUnknown = isUnknown(rec);
                    rec.effects = EffectsState.UNKNOWN;
                    rec.evidenceSource = rec.thirdPartyInterference ? EvidenceSource.AMBIGUOUS : EvidenceSource.MISSING;
                    rec.detail = "Container menu closed before transfer sync was fully confirmed";
                    if (wasUnknown != isUnknown(rec)) {
                        changed = true;
                    }
                }
            }
        }
        return changed;
    }

    private boolean reconcileContainerSlotPacket(
        PacketEvidenceBus.ContainerSlotPacketEvidence ev,
        List<OperationRecord> lateToNotify
    ) {
        boolean changed = false;
        List<OperationRecord> useSlotCandidates = null;
        String useSlotKey = ev.packetKey() + "#" + ev.slot();
        boolean useSlotConsumed = consumedUseItemSlotKeys.contains(useSlotKey);
        for (OperationRecord rec : new ArrayList<>(activeSyncOps)) {
            if (rec.settled) {
                deactivateSync(rec);
                continue;
            }
            if (!rec.clickIssued || !rec.acceptsContainerSync) continue;

            boolean touched = false;
            if (rec.kind == OpKind.TAKE || rec.kind == OpKind.PUT) {
                if (ev.containerId() == -1 && ev.slot() == -1) {
                    if (rec.menuGeneration > 0L && ev.menuGeneration() != rec.menuGeneration) {
                        continue;
                    }
                    if (rec.appliedPacketKeys.contains(ev.packetKey())) {
                        continue;
                    }
                    if (isStaleStateId(rec.lastCarriedStateId, ev.stateId())) {
                        continue;
                    }
                    rec.appliedPacketKeys.add(ev.packetKey());
                    rec.lastCarriedStateId = ev.stateId();
                    rec.packetCarriedCount = rec.itemId.equals(ev.itemId()) ? ev.count() : 0;
                    touched = true;
                } else if (ev.containerId() == rec.menuContainerId) {
                    if (rec.menuGeneration > 0L && ev.menuGeneration() > 0L && rec.menuGeneration != ev.menuGeneration()) {
                        continue;
                    }
                    if (rec.appliedPacketKeys.contains(ev.packetKey())) {
                        continue;
                    }
                    int matchCount = rec.itemId.equals(ev.itemId()) ? ev.count() : 0;
                    if (ev.slot() >= 0 && ev.slot() < rec.containerSlotCount) {
                        int lastState = rec.lastMenuSlotStateId.getOrDefault(ev.slot(), -1);
                        if (isStaleStateId(lastState, ev.stateId())) {
                            continue;
                        }
                        rec.appliedPacketKeys.add(ev.packetKey());
                        rec.lastMenuSlotStateId.put(ev.slot(), ev.stateId());
                        rec.packetMenuSlotCounts.put(ev.slot(), matchCount);
                        touched = true;
                    } else if (ev.slot() >= rec.containerSlotCount) {
                        int lastState = rec.lastPlayerSlotStateId.getOrDefault(ev.slot(), -1);
                        if (isStaleStateId(lastState, ev.stateId())) {
                            continue;
                        }
                        rec.appliedPacketKeys.add(ev.packetKey());
                        rec.lastPlayerSlotStateId.put(ev.slot(), ev.stateId());
                        rec.packetPlayerSlotCounts.put(ev.slot(), matchCount);
                        touched = true;
                    }
                }
            } else if (isMenuDeltaOp(rec.kind)) {
                if (ev.containerId() == -1 && ev.slot() == -1) {
                    if (!menuGenerationMatches(rec, ev.menuGeneration())) {
                        continue;
                    }
                    if (rec.appliedPacketKeys.contains(ev.packetKey())) {
                        continue;
                    }
                    if (isStaleStateId(rec.lastCarriedStateId, ev.stateId())) {
                        continue;
                    }
                    rec.appliedPacketKeys.add(ev.packetKey());
                    rec.lastCarriedStateId = ev.stateId();
                    rec.carriedPacketObserved = true;
                    rec.observedCarriedItemId = ev.itemId() == null ? "minecraft:air" : ev.itemId();
                    rec.packetCarriedCount = ev.count();
                    touched = true;
                } else if (ev.containerId() == rec.menuContainerId) {
                    if (!menuGenerationMatches(rec, ev.menuGeneration())) {
                        continue;
                    }
                    if (rec.appliedPacketKeys.contains(ev.packetKey())) {
                        continue;
                    }
                    int lastState = rec.lastMenuSlotStateId.getOrDefault(ev.slot(), -1);
                    if (isStaleStateId(lastState, ev.stateId())) {
                        continue;
                    }
                    rec.appliedPacketKeys.add(ev.packetKey());
                    rec.lastMenuSlotStateId.put(ev.slot(), ev.stateId());
                    rec.observedAllSlots.put(ev.slot(), ev.toSlotSnapshot());
                    touched = true;
                }
            } else if (isUseSlotOp(rec)) {
                if (!useSlotConsumed && matchesUseSlotCandidate(
                    rec, ev.containerId(), ev.menuGeneration(), ev.slot(), ev.stateId(),
                    ev.packetKey(), ev.capturedAtTick(), ev.evidenceSeq(), ev.connectionSessionId()
                )) {
                    if (useSlotCandidates == null) {
                        useSlotCandidates = new ArrayList<>();
                    }
                    useSlotCandidates.add(rec);
                }
                continue;
            } else if ((rec.kind == OpKind.DROP || rec.kind == OpKind.DELIVER)
                && (ev.containerId() == 0 || ev.containerId() == rec.menuContainerId)) {
                if (ev.slot() >= 9 && ev.slot() < 45) {
                    if (rec.appliedPacketKeys.contains(ev.packetKey())) {
                        continue;
                    }
                    int lastState = rec.lastPlayerSlotStateId.getOrDefault(ev.slot(), -1);
                    if (isStaleStateId(lastState, ev.stateId())) {
                        continue;
                    }
                    rec.appliedPacketKeys.add(ev.packetKey());
                    rec.lastPlayerSlotStateId.put(ev.slot(), ev.stateId());
                    int matchCount = rec.itemId.equals(ev.itemId()) ? ev.count() : 0;
                    rec.packetPlayerSlotCounts.put(ev.slot(), matchCount);
                    touched = true;
                }
            }

            if (touched) {
                long evTick = Math.max(ev.capturedAtTick(), lastReconcileTick);
                rec.anySyncPacketReceived = true;
                rec.lastPacketTick = evTick;
                rec.lastEvidenceTick = evTick;
                if (rec.kind == OpKind.TAKE || rec.kind == OpKind.PUT) {
                    if (evaluateTransfer(rec, ev.capturedAtTick(), false, lateToNotify)) {
                        changed = true;
                    }
                } else if (isMenuDeltaOp(rec.kind)) {
                    if (evaluateMenuClick(rec, ev.capturedAtTick(), false, lateToNotify)) {
                        changed = true;
                    }
                } else if (evaluateDropOrDeliver(rec, ev.capturedAtTick(), lateToNotify)) {
                    changed = true;
                }
            }
        }
        if (useSlotCandidates != null && !useSlotCandidates.isEmpty()) {
            if (applyUseSlotSnapshot(useSlotCandidates, ev.packetKey(), useSlotKey, ev.capturedAtTick(), ev.stateId(), ev.evidenceSeq(), ev.toSlotSnapshot(), lateToNotify)) {
                changed = true;
            }
        }
        return changed;
    }

    private boolean reconcileContainerContentPacket(
        PacketEvidenceBus.ContainerContentPacketEvidence ev,
        List<OperationRecord> lateToNotify
    ) {
        boolean changed = false;
        boolean hasUseSlotOp = false;
        for (OperationRecord rec : new ArrayList<>(activeSyncOps)) {
            if (rec.settled) {
                deactivateSync(rec);
                continue;
            }
            if (!rec.clickIssued || !rec.acceptsContainerSync) continue;

            boolean touched = false;
            if (rec.kind == OpKind.TAKE || rec.kind == OpKind.PUT) {
                if (ev.containerId() != rec.menuContainerId) {
                    continue;
                }
                if (rec.menuGeneration > 0L && ev.menuGeneration() > 0L && rec.menuGeneration != ev.menuGeneration()) {
                    continue;
                }
                if (!rec.appliedPacketKeys.add(ev.packetKey())) {
                    continue;
                }
                for (PacketEvidenceBus.SlotItemSnapshot s : ev.slots()) {
                    int matchCount = rec.itemId.equals(s.itemId()) ? s.count() : 0;
                    if (s.slot() >= 0 && s.slot() < rec.containerSlotCount) {
                        int lastState = rec.lastMenuSlotStateId.getOrDefault(s.slot(), -1);
                        if (!isStaleStateId(lastState, ev.stateId())) {
                            rec.lastMenuSlotStateId.put(s.slot(), ev.stateId());
                            rec.packetMenuSlotCounts.put(s.slot(), matchCount);
                            touched = true;
                        }
                    } else if (s.slot() >= rec.containerSlotCount) {
                        int lastState = rec.lastPlayerSlotStateId.getOrDefault(s.slot(), -1);
                        if (!isStaleStateId(lastState, ev.stateId())) {
                            rec.lastPlayerSlotStateId.put(s.slot(), ev.stateId());
                            rec.packetPlayerSlotCounts.put(s.slot(), matchCount);
                            touched = true;
                        }
                    }
                }
                if (!isStaleStateId(rec.lastCarriedStateId, ev.stateId())) {
                    rec.lastCarriedStateId = ev.stateId();
                    rec.packetCarriedCount = rec.itemId.equals(ev.carriedItemId()) ? ev.carriedCount() : 0;
                    touched = true;
                }
            } else if (isMenuDeltaOp(rec.kind)) {
                if (ev.containerId() != rec.menuContainerId) {
                    continue;
                }
                if (!menuGenerationMatches(rec, ev.menuGeneration())) {
                    continue;
                }
                if (!rec.appliedPacketKeys.add(ev.packetKey())) {
                    continue;
                }
                for (PacketEvidenceBus.SlotItemSnapshot s : ev.slots()) {
                    int lastState = rec.lastMenuSlotStateId.getOrDefault(s.slot(), -1);
                    if (!isStaleStateId(lastState, ev.stateId())) {
                        rec.lastMenuSlotStateId.put(s.slot(), ev.stateId());
                        rec.observedAllSlots.put(s.slot(), s);
                        touched = true;
                    }
                }
                if (!isStaleStateId(rec.lastCarriedStateId, ev.stateId())) {
                    rec.lastCarriedStateId = ev.stateId();
                    rec.carriedPacketObserved = true;
                    rec.observedCarriedItemId = ev.carriedItemId() == null ? "minecraft:air" : ev.carriedItemId();
                    rec.packetCarriedCount = ev.carriedCount();
                    touched = true;
                }
            } else if (isUseSlotOp(rec)) {
                hasUseSlotOp = true;
                continue;
            } else if ((rec.kind == OpKind.DROP || rec.kind == OpKind.DELIVER) && ev.containerId() == 0) {
                if (!rec.appliedPacketKeys.add(ev.packetKey())) {
                    continue;
                }
                for (PacketEvidenceBus.SlotItemSnapshot s : ev.slots()) {
                    if (s.slot() >= 9 && s.slot() < 45) {
                        int lastState = rec.lastPlayerSlotStateId.getOrDefault(s.slot(), -1);
                        if (!isStaleStateId(lastState, ev.stateId())) {
                            rec.lastPlayerSlotStateId.put(s.slot(), ev.stateId());
                            int matchCount = rec.itemId.equals(s.itemId()) ? s.count() : 0;
                            rec.packetPlayerSlotCounts.put(s.slot(), matchCount);
                            touched = true;
                        }
                    }
                }
            }

            if (touched) {
                long evTick = Math.max(ev.capturedAtTick(), lastReconcileTick);
                rec.anySyncPacketReceived = true;
                rec.lastPacketTick = evTick;
                rec.lastEvidenceTick = evTick;
                if (rec.kind == OpKind.TAKE || rec.kind == OpKind.PUT) {
                    if (evaluateTransfer(rec, ev.capturedAtTick(), false, lateToNotify)) {
                        changed = true;
                    }
                } else if (isMenuDeltaOp(rec.kind)) {
                    if (evaluateMenuClick(rec, ev.capturedAtTick(), false, lateToNotify)) {
                        changed = true;
                    }
                } else if (evaluateDropOrDeliver(rec, ev.capturedAtTick(), lateToNotify)) {
                    changed = true;
                }
            }
        }
        if (hasUseSlotOp && ev.containerId() == 0 && ev.menuGeneration() == 0L) {
            List<OperationRecord> snapshotOps = new ArrayList<>(activeSyncOps);
            for (OperationRecord rec : snapshotOps) {
                if (rec.settled || !rec.clickIssued || !rec.acceptsContainerSync || rec.kind != OpKind.USE_ITEM) continue;
                if (ev.capturedAtTick() < rec.issuedAtTick) continue;
                if (rec.baselineEvidenceSeq >= 0L && ev.evidenceSeq() <= rec.baselineEvidenceSeq) continue;
                boolean recHasSession = rec.connectionSessionId != null && !rec.connectionSessionId.isBlank();
                if (recHasSession && (ev.connectionSessionId() == null || !rec.connectionSessionId.equals(ev.connectionSessionId()))) continue;
                if (!isStaleStateId(rec.lastCarriedStateId, ev.stateId())) {
                    String carriedId = (ev.carriedItemId() == null || ev.carriedItemId().isBlank())
                        ? "minecraft:air" : ev.carriedItemId();
                    int carriedCount = Math.max(0, ev.carriedCount());
                    rec.lastCarriedStateId = ev.stateId();
                    rec.carriedPacketObserved = true;
                    rec.observedCarriedItemId = carriedId;
                    rec.packetCarriedCount = carriedCount;
                    if (!Objects.equals(carriedId, rec.baselineCarriedItemId) || carriedCount != rec.baselineCarriedCount) {
                        rec.thirdPartyInterference = true;
                    }
                }
            }
            for (PacketEvidenceBus.SlotItemSnapshot s : ev.slots()) {
                String useSlotKey = ev.packetKey() + "#" + s.slot();
                if (consumedUseItemSlotKeys.contains(useSlotKey)) continue;
                List<OperationRecord> candidates = null;
                for (OperationRecord rec : snapshotOps) {
                    if (rec.settled || !rec.clickIssued || !rec.acceptsContainerSync || !isUseSlotOp(rec)) continue;
                    if (matchesUseSlotCandidate(
                        rec, ev.containerId(), ev.menuGeneration(), s.slot(), ev.stateId(),
                        ev.packetKey(), ev.capturedAtTick(), ev.evidenceSeq(), ev.connectionSessionId()
                    )) {
                        if (candidates == null) candidates = new ArrayList<>();
                        candidates.add(rec);
                    }
                }
                if (candidates != null && !candidates.isEmpty()) {
                    if (applyUseSlotSnapshot(candidates, ev.packetKey(), useSlotKey, ev.capturedAtTick(), ev.stateId(), ev.evidenceSeq(), s, lateToNotify)) {
                        changed = true;
                    }
                }
            }
        }
        return changed;
    }

    private static boolean isUseSlotOp(OperationRecord rec) {
        return rec.kind == OpKind.USE_ITEM
            || rec.kind == OpKind.EAT
            || (rec.kind == OpKind.USE_ENTITY && rec.clickedSlotIndex >= 0)
            || (rec.kind == OpKind.USE_BLOCK && rec.useBlockHandBaselineRecorded && rec.clickedSlotIndex >= 0);
    }

    private static boolean matchesUseSlotCandidate(
        OperationRecord rec,
        int containerId,
        long menuGeneration,
        int slot,
        int stateId,
        String packetKey,
        long capturedAtTick,
        long evidenceSeq,
        @Nullable String evSessionId
    ) {
        if (containerId != 0 || menuGeneration != 0L) return false;
        if (rec.clickedSlotIndex != slot) return false;
        if (capturedAtTick < rec.issuedAtTick) return false;
        if (rec.baselineEvidenceSeq >= 0L && evidenceSeq <= rec.baselineEvidenceSeq) return false;
        boolean recHasSession = rec.connectionSessionId != null && !rec.connectionSessionId.isBlank();
        if (recHasSession && (evSessionId == null || !rec.connectionSessionId.equals(evSessionId))) return false;
        if (rec.appliedPacketKeys.contains(packetKey)) return false;
        int lastState = rec.lastPlayerSlotStateId.getOrDefault(slot, -1);
        return !isStaleStateId(lastState, stateId);
    }

    private boolean applyUseSlotSnapshot(
        List<OperationRecord> candidates,
        String packetKey,
        String slotKey,
        long capturedAtTick,
        int stateId,
        long evidenceSeq,
        PacketEvidenceBus.SlotItemSnapshot snap,
        List<OperationRecord> lateToNotify
    ) {
        long evTick = Math.max(capturedAtTick, lastReconcileTick);
        if (candidates.size() > 1) {
            boolean changed = false;
            markConsumedUseItemKey(slotKey);
            for (OperationRecord rec : candidates) {
                if (!rec.appliedPacketKeys.add(packetKey)) continue;
                boolean wasUnknown = isUnknown(rec);
                rec.anySyncPacketReceived = true;
                rec.lastPacketTick = evTick;
                rec.lastEvidenceTick = evTick;
                rec.effects = EffectsState.UNKNOWN;
                rec.evidenceSource = EvidenceSource.AMBIGUOUS;
                rec.thirdPartyInterference = true;
                rec.pendingUnknownCount = Math.max(1, rec.pendingUnknownCount);
                rec.detail = "Ambiguous slot " + snap.slot() + " sync matches " + candidates.size() + " operations";
                if (wasUnknown != isUnknown(rec)) {
                    changed = true;
                }
            }
            return changed;
        }
        OperationRecord rec = candidates.get(0);
        if (!rec.appliedPacketKeys.add(packetKey)) {
            return false;
        }
        rec.lastPlayerSlotStateId.put(snap.slot(), stateId);
        rec.observedAllSlots.put(snap.slot(), snap);
        rec.lastAppliedSlotPacketKey = packetKey;
        if (evidenceSeq >= 0L) {
            rec.lastUseSlotEvidenceSeq = Math.max(rec.lastUseSlotEvidenceSeq, evidenceSeq);
        }
        rec.anySyncPacketReceived = true;
        rec.lastPacketTick = evTick;
        rec.lastEvidenceTick = evTick;
        if (rec.kind == OpKind.EAT) {
            return evaluateEat(rec, capturedAtTick, lateToNotify);
        }
        if (rec.kind == OpKind.USE_BLOCK) {
            return rec.useBlockActionConsumed && evaluateUseBlockHandDelta(rec, capturedAtTick, lateToNotify);
        }
        return evaluateUseItem(rec, capturedAtTick, lateToNotify);
    }

    private void markConsumedUseItemKey(@Nullable String slotKey) {
        if (slotKey == null || slotKey.isBlank()) return;
        consumedUseItemSlotKeys.add(slotKey);
        if (consumedUseItemSlotKeys.size() > MAX_CONSUMED_OPEN_KEYS) {
            Iterator<String> it = consumedUseItemSlotKeys.iterator();
            if (it.hasNext()) {
                it.next();
                it.remove();
            }
        }
    }

    private boolean evaluateDropOrDeliver(OperationRecord rec, long tick, List<OperationRecord> lateToNotify) {
        int currentPlayerTotal = sumMap(rec.packetPlayerSlotCounts);
        int companionLoss = Math.max(0, rec.baselineCompanionCount - currentPlayerTotal);
        if (companionLoss > rec.droppedCount) {
            rec.droppedCount = Math.min(companionLoss, rec.requestedCount);
        }
        if (rec.kind == OpKind.DROP && rec.droppedCount >= rec.requestedCount) {
            boolean wasUnknown = isUnknown(rec);
            rec.pendingUnknownCount = 0;
            rec.deficitCount = 0;
            rec.effects = EffectsState.CONFIRMED;
            rec.evidenceSource = EvidenceSource.SERVER_INBOUND_PACKET;
            markSettled(rec, tick);
            rec.detail = "Confirmed drop of " + rec.droppedCount + " " + rec.itemId;
            deactivateSync(rec);
            if (rec.stoppedOrExpired && !rec.lateEvidenceApplied) {
                rec.lateEvidenceApplied = true;
                lateToNotify.add(rec);
            }
            syncOpAggregate(rec);
            evictSettledOpsIfNeeded();
            return wasUnknown != isUnknown(rec);
        }
        return false;
    }

    private boolean evaluateTransfer(
        OperationRecord rec,
        long tick,
        boolean tickBoundary,
        List<OperationRecord> lateToNotify
    ) {
        boolean wasUnknown = isUnknown(rec);
        boolean isTake = rec.kind == OpKind.TAKE;
        int currentPlayerTotal = sumMap(rec.packetPlayerSlotCounts);
        int currentContainerTotal = sumMap(rec.packetMenuSlotCounts);
        int gain = isTake
            ? Math.max(0, currentPlayerTotal - rec.baselineCompanionCount)
            : Math.max(0, currentContainerTotal - rec.baselineContainerCount);
        int loss = isTake
            ? Math.max(0, rec.baselineContainerCount - currentContainerTotal)
            : Math.max(0, rec.baselineCompanionCount - currentPlayerTotal);
        int cursorDelta = Math.abs(rec.packetCarriedCount - rec.baselineCarriedCount);
        boolean conserved = (loss == gain) && (cursorDelta == 0);
        boolean withinRequest = (gain <= rec.requestedCount && loss <= rec.requestedCount);

        // Case 1: Exact full conservation (runs in both onEvidence and reconcileAtTick)
        if (gain == rec.requestedCount && conserved) {
            confirmTransfer(rec, rec.requestedCount, 0, tick, isTake, lateToNotify);
            return wasUnknown != isUnknown(rec);
        }

        // Case 2: Partial conservation (tick boundary only)
        if (tickBoundary && gain > 0 && gain < rec.requestedCount && conserved) {
            confirmTransfer(rec, gain, rec.requestedCount - gain, tick, isTake, lateToNotify);
            return wasUnknown != isUnknown(rec);
        }

        // Case 3: Incomplete / non-conserved (tick boundary only; stays subscribed)
        if (!tickBoundary) {
            return false;
        }
        if (gain == 0 && loss == 0 && cursorDelta == 0) {
            rec.effects = EffectsState.UNKNOWN;
            rec.evidenceSource = EvidenceSource.MISSING;
            rec.thirdPartyInterference = false;
            if (isTake) rec.takenCount = 0;
            else rec.putCount = 0;
            rec.deficitCount = rec.requestedCount;
            rec.pendingUnknownCount = Math.max(1, rec.requestedCount);
        } else if (((loss > 0 && gain == 0) || (gain > 0 && loss == 0)) && cursorDelta == 0) {
            rec.effects = EffectsState.UNKNOWN;
            rec.evidenceSource = EvidenceSource.MISSING;
            rec.thirdPartyInterference = false;
            if (isTake) rec.takenCount = 0;
            else rec.putCount = 0;
            rec.deficitCount = rec.requestedCount;
            rec.pendingUnknownCount = Math.max(1, rec.requestedCount);
            rec.detail = isTake
                ? "Incomplete transfer sync (companionGain=" + gain + ", containerLoss=" + loss + ")"
                : "Incomplete put sync (containerGain=" + gain + ", companionLoss=" + loss + ")";
        } else if ((loss > 0 && gain > 0 && loss != gain) || !withinRequest || cursorDelta > 0) {
            rec.effects = EffectsState.UNKNOWN;
            rec.evidenceSource = EvidenceSource.AMBIGUOUS;
            rec.thirdPartyInterference = true;
            int confirmed = Math.min(Math.min(gain, loss), rec.requestedCount);
            if (isTake) rec.takenCount = confirmed;
            else rec.putCount = confirmed;
            rec.deficitCount = Math.max(0, rec.requestedCount - confirmed);
            int overflow = Math.max(0, Math.max(gain, loss) - rec.requestedCount);
            rec.pendingUnknownCount = Math.max(1, Math.abs(loss - gain) + cursorDelta + overflow);
            rec.detail = isTake
                ? "Ambiguous container change (companionGain=" + gain + ", containerLoss=" + loss + ", cursorDelta=" + cursorDelta + ")"
                : "Ambiguous put change (containerGain=" + gain + ", companionLoss=" + loss + ", cursorDelta=" + cursorDelta + ")";
        }
        return wasUnknown != isUnknown(rec);
    }

    private void confirmTransfer(
        OperationRecord rec,
        int confirmed,
        int deficit,
        long tick,
        boolean isTake,
        List<OperationRecord> lateToNotify
    ) {
        if (isTake) rec.takenCount = confirmed;
        else rec.putCount = confirmed;
        rec.deficitCount = deficit;
        rec.pendingUnknownCount = 0;
        rec.effects = EffectsState.CONFIRMED;
        rec.evidenceSource = EvidenceSource.SERVER_INBOUND_PACKET;
        rec.thirdPartyInterference = false;
        markSettled(rec, tick);
        rec.detail = (isTake ? "Confirmed " : "Confirmed put of ") + confirmed + " " + rec.itemId + " via server inbound sync";
        deactivateSync(rec);
        if (rec.stoppedOrExpired && !rec.lateEvidenceApplied) {
            rec.lateEvidenceApplied = true;
            lateToNotify.add(rec);
        }
        syncOpAggregate(rec);
        evictSettledOpsIfNeeded();
    }

    private boolean reconcileDeliveryAttribution(
        PacketEvidenceBus.DeliveryAttributionEvidence ev,
        List<OperationRecord> lateToNotify
    ) {
        OperationRecord rec = opsById.get(ev.opId());
        if (rec == null || rec.kind != OpKind.DELIVER) return false;
        if (!rec.appliedPacketKeys.add(ev.packetKey())) {
            return false;
        }
        boolean wasUnknown = isUnknown(rec);

        // Strict cap: NEVER credit items obtained by the owner outside this delivery!
        int maxAttributable = rec.registeredThrownTotal > 0
            ? Math.min(rec.requestedCount, rec.registeredThrownTotal)
            : rec.requestedCount;
        if (rec.droppedCount > 0) {
            maxAttributable = Math.min(maxAttributable, rec.droppedCount);
        }

        rec.deliveredCount = Math.min(rec.deliveredCount + Math.max(0, ev.pickedCount()), maxAttributable);
        rec.deficitCount = Math.max(0, rec.requestedCount - rec.deliveredCount);

        boolean wasLate = rec.stoppedOrExpired;
        int expectedThrown = rec.droppedCount > 0 ? rec.droppedCount : rec.registeredThrownTotal;
        if (rec.deliveredCount >= rec.requestedCount) {
            rec.pendingUnknownCount = 0;
            rec.effects = EffectsState.CONFIRMED;
            rec.evidenceSource = EvidenceSource.SERVER_INBOUND_PACKET;
            markSettled(rec, ev.capturedAtTick());
            rec.detail = "Confirmed delivery of " + rec.deliveredCount + " " + rec.itemId + " into bound owner inventory";
            deactivateSync(rec);
        } else {
            int remaining = Math.max(0, expectedThrown - rec.deliveredCount - rec.stolenByOtherCount);
            rec.pendingUnknownCount = remaining;
            if (wasLate && remaining == 0 && rec.deliveredCount > 0) {
                rec.effects = EffectsState.CONFIRMED;
                markSettled(rec, ev.capturedAtTick());
                deactivateSync(rec);
            } else {
                rec.effects = EffectsState.UNKNOWN;
            }
            rec.evidenceSource = EvidenceSource.SERVER_INBOUND_PACKET;
            rec.detail = "Partially delivered " + rec.deliveredCount + "/" + rec.requestedCount + " to bound owner";
        }

        if (wasLate) {
            rec.lateEvidenceApplied = true;
            lateToNotify.add(rec);
        }
        syncOpAggregate(rec);
        evictSettledOpsIfNeeded();
        return wasUnknown != isUnknown(rec);
    }

    private void notifyLateEvidenceAll(List<OperationRecord> lateToNotify) {
        if (lateToNotify.isEmpty()) return;
        for (OperationRecord rec : lateToNotify) {
            for (Consumer<OperationRecord> l : lateEvidenceListeners) {
                l.accept(rec);
            }
        }
    }

    public synchronized boolean ownsConfirmedCursor(
        String jobId, int containerId, long generation, String itemId, int count
    ) {
        if (generation <= 0 || count <= 0 || jobId == null) return false;
        OperationRecord last = null;
        for (OperationRecord op : opsById.values()) {
            if (op.menuContainerId == containerId && op.menuGeneration == generation
                && op.clickIssued && op.expectedCarriedChanged) last = op;
        }
        return last != null && last.kind == OpKind.MENU_CLICK && jobId.equals(last.jobId)
            && last.menuClickConfirmed && last.effects == EffectsState.CONFIRMED && last.carriedPacketObserved
            && last.packetCarriedCount == count && itemId.equals(last.observedCarriedItemId);
    }

    public synchronized OperationRecord getOperation(String opId) {
        return opsById.get(opId);
    }

    public synchronized JobReceiptView buildJobReceipt(String jobId) {
        JobAggregate agg = jobAggregates.get(jobId);
        List<OperationRecord> list = opsByJob.get(jobId);
        if (agg == null || list == null || list.isEmpty()) {
            return JobReceiptView.empty();
        }
        List<OperationReceiptView> views = new ArrayList<>(list.size());
        for (OperationRecord rec : list) {
            views.add(rec.toView());
        }
        return agg.toReceipt(views);
    }

    /**
     * O(1)-total receipt projection for per-tick Kotlin planning: attaches only the 0-1 awaited op view.
     */
    public synchronized JobReceiptView buildJobReceiptForPlanning(
        String jobId,
        @Nullable String awaitingOpId,
        @Nullable String awaitedStepId
    ) {
        JobAggregate agg = jobAggregates.get(jobId);
        if (agg == null) {
            return JobReceiptView.empty();
        }
        // A step can issue several writes. Never substitute another write after eviction.
        OperationRecord match = awaitingOpId == null ? null : opsById.get(awaitingOpId);
        return agg.toReceipt(match != null && jobId.equals(match.jobId) && match.stepId.equals(awaitedStepId)
            ? List.of(match.toView()) : List.of());
    }

    synchronized JobReceiptView buildJobReceiptFullScanForTest(String jobId) {
        List<OperationRecord> list = opsByJob.get(jobId);
        if (list == null || list.isEmpty()) {
            return JobReceiptView.empty();
        }
        int totalTaken = 0;
        int totalPut = 0;
        int totalDropped = 0;
        int totalDelivered = 0;
        int totalPendingUnknown = 0;
        int maxDeficit = 0;
        int takeRequestedSum = 0;
        int putRequestedSum = 0;
        boolean anyUnknown = false;
        boolean anyConfirmed = false;
        boolean anyAmbiguous = false;
        boolean anyMissing = false;
        List<OperationReceiptView> views = new ArrayList<>(list.size());

        for (OperationRecord rec : list) {
            totalTaken += rec.takenCount;
            totalPut += rec.putCount;
            totalDropped += rec.droppedCount;
            totalDelivered += rec.deliveredCount;
            totalPendingUnknown += rec.pendingUnknownCount;
            if (rec.kind == OpKind.TAKE) {
                takeRequestedSum = Math.max(takeRequestedSum, rec.requestedCount);
            } else if (rec.kind == OpKind.PUT) {
                putRequestedSum = Math.max(putRequestedSum, rec.requestedCount);
            }
            if (rec.effects == EffectsState.UNKNOWN) anyUnknown = true;
            if (rec.effects == EffectsState.CONFIRMED) anyConfirmed = true;
            if (rec.evidenceSource == EvidenceSource.AMBIGUOUS) anyAmbiguous = true;
            if (rec.evidenceSource == EvidenceSource.MISSING) anyMissing = true;
            views.add(rec.toView());
        }

        for (OperationRecord rec : list) {
            if (rec.kind == OpKind.TAKE || rec.kind == OpKind.PUT) {
                maxDeficit = Math.max(maxDeficit, rec.deficitCount);
            } else if (rec.kind == OpKind.DELIVER && rec.deficitCount > 0) {
                maxDeficit = Math.max(maxDeficit, rec.deficitCount);
            }
        }
        int jobDeficit = maxDeficit;
        if (takeRequestedSum > 0 && totalTaken < takeRequestedSum) {
            jobDeficit = Math.max(jobDeficit, takeRequestedSum - totalTaken);
        }
        if (putRequestedSum > 0 && totalPut < putRequestedSum) {
            jobDeficit = Math.max(jobDeficit, putRequestedSum - totalPut);
        }

        EffectsState overallEffects;
        if (anyUnknown || totalPendingUnknown > 0) {
            overallEffects = EffectsState.UNKNOWN;
        } else if (anyConfirmed) {
            overallEffects = EffectsState.CONFIRMED;
        } else {
            overallEffects = EffectsState.NONE;
        }

        EvidenceSource overallSource;
        if (anyAmbiguous) {
            overallSource = EvidenceSource.AMBIGUOUS;
        } else if (anyMissing && overallEffects == EffectsState.UNKNOWN) {
            overallSource = EvidenceSource.MISSING;
        } else {
            overallSource = EvidenceSource.SERVER_INBOUND_PACKET;
        }

        return new JobReceiptView(
            overallEffects,
            overallSource,
            totalTaken,
            totalPut,
            totalDropped,
            totalDelivered,
            totalPendingUnknown,
            jobDeficit,
            views
        );
    }

    private void deactivateSync(OperationRecord rec) {
        rec.acceptsContainerSync = false;
        activeSyncOps.remove(rec);
        syncOpAggregate(rec);
        if (rec.settled && rec.trackedDropEntities.isEmpty()) {
            dropEntityToOpId.values().removeIf(id -> id.equals(rec.opId));
        }
    }

    private boolean reconcileBlockUpdatePacket(
        PacketEvidenceBus.BlockUpdateEvidence ev,
        List<OperationRecord> lateToNotify
    ) {
        // A position-only packet is not proof of causality if two issued writes could
        // have produced it. Consume it for both without granting either confirmation.
        OperationRecord rec = null;
        boolean ambiguous = false;
        for (OperationRecord candidate : activeSyncOps) {
            if (candidate.settled || !candidate.clickIssued || !candidate.acceptsContainerSync) continue;
            if (candidate.kind != OpKind.BREAK_BLOCK && candidate.kind != OpKind.PLACE_BLOCK
                && candidate.kind != OpKind.USE_BLOCK) continue;
            if (!ev.pos().equals(candidate.containerPos) && !ev.pos().equals(candidate.secondaryExpectedPos)) continue;
            if (!dimsOverlap(candidate.dimensionId, ev.dimensionId()) || ev.capturedAtTick() < candidate.issuedAtTick) continue;
            if (rec != null) {
                ambiguous = true;
                candidate.appliedPacketKeys.add(ev.packetKey());
            } else {
                rec = candidate;
            }
        }
        if (rec == null || !rec.appliedPacketKeys.add(ev.packetKey()) || ambiguous) return false;
        boolean matchSecondary = ev.pos().equals(rec.secondaryExpectedPos);
        boolean wasUnknown = isUnknown(rec);
        long evTick = Math.max(ev.capturedAtTick(), lastReconcileTick);
        rec.anySyncPacketReceived = true;
        rec.lastPacketTick = evTick;
        rec.lastEvidenceTick = evTick;

        boolean matched;
        if (rec.expectedAfterBlockId != null && !rec.expectedAfterBlockId.isBlank()) {
            matched = rec.expectedAfterBlockId.equals(ev.blockId());
        } else if (rec.kind == OpKind.USE_BLOCK) {
            String beforeState = matchSecondary ? rec.secondaryExpectedBeforeBlockState : rec.expectedBeforeBlockState;
            String beforeBlockId = matchSecondary ? rec.secondaryExpectedBeforeBlockId : rec.expectedBeforeBlockId;
            boolean stateChanged = beforeState != null
                && !beforeState.isBlank()
                && ev.blockStateSignature() != null
                && !ev.blockStateSignature().isBlank()
                && !beforeState.equals(ev.blockStateSignature());
            boolean blockIdChanged = beforeBlockId != null
                && !beforeBlockId.isBlank()
                && ev.blockId() != null
                && !ev.blockId().isBlank()
                && !beforeBlockId.equals(ev.blockId());
            matched = stateChanged || blockIdChanged;
        } else {
            matched = rec.expectedBeforeBlockId == null || !rec.expectedBeforeBlockId.equals(ev.blockId());
        }

        String budgetTag = rec.breakBudgetCounted
            ? "break_budget=1; "
            : (rec.placeBudgetCounted ? "place_budget=1; " : "");

        if (matched) {
            rec.effects = EffectsState.CONFIRMED;
            rec.evidenceSource = EvidenceSource.SERVER_INBOUND_PACKET;
            rec.pendingUnknownCount = 0;
            rec.deficitCount = 0;
            markSettled(rec, ev.capturedAtTick());
            rec.detail = budgetTag + "Confirmed " + rec.kind.wire() + " at " + ev.pos().key() + " -> " + ev.blockId();
            deactivateSync(rec);
            if (rec.stoppedOrExpired && !rec.lateEvidenceApplied) {
                rec.lateEvidenceApplied = true;
                lateToNotify.add(rec);
            }
            syncOpAggregate(rec);
            evictSettledOpsIfNeeded();
        } else {
            rec.effects = EffectsState.UNKNOWN;
            rec.evidenceSource = EvidenceSource.AMBIGUOUS;
            rec.pendingUnknownCount = 1;
            rec.detail = budgetTag + "Inbound block update at " + ev.pos().key() + " was " + ev.blockId()
                + (rec.expectedAfterBlockId != null ? " (expected " + rec.expectedAfterBlockId + ")"
                    : (ev.blockStateSignature() != null ? " (unchanged state " + ev.blockStateSignature() + ")"
                        : " (unchanged from " + rec.expectedBeforeBlockId + ")"));
        }
        return wasUnknown != isUnknown(rec);
    }

    private boolean reconcileBlockEntityUpdatePacket(
        PacketEvidenceBus.BlockEntityUpdateEvidence ev,
        List<OperationRecord> lateToNotify
    ) {
        OperationRecord rec = null;
        boolean ambiguous = false;
        for (OperationRecord candidate : activeSyncOps) {
            if (candidate.settled || !candidate.clickIssued || !candidate.acceptsContainerSync) continue;
            if (candidate.kind != OpKind.USE_BLOCK) continue;
            if (!ev.pos().equals(candidate.containerPos) && !ev.pos().equals(candidate.secondaryExpectedPos)) continue;
            if (!dimsOverlap(candidate.dimensionId, ev.dimensionId()) || ev.capturedAtTick() < candidate.issuedAtTick) continue;
            if (candidate.appliedPacketKeys.contains(ev.packetKey())) continue;
            if (rec != null) {
                ambiguous = true;
                candidate.appliedPacketKeys.add(ev.packetKey());
            } else {
                rec = candidate;
            }
        }
        if (rec == null || !rec.appliedPacketKeys.add(ev.packetKey()) || ambiguous) return false;
        if (rec.expectedBeforeBeNbtHash != null && rec.expectedBeforeBeNbtHash.equals(ev.nbtHash())) {
            return false;
        }
        boolean wasUnknown = isUnknown(rec);
        long evTick = Math.max(ev.capturedAtTick(), lastReconcileTick);
        rec.anySyncPacketReceived = true;
        rec.lastPacketTick = evTick;
        rec.lastEvidenceTick = evTick;
        String budgetTag = rec.placeBudgetCounted ? "place_budget=1; " : "";
        rec.effects = EffectsState.CONFIRMED;
        rec.evidenceSource = EvidenceSource.SERVER_INBOUND_PACKET;
        rec.pendingUnknownCount = 0;
        rec.deficitCount = 0;
        markSettled(rec, ev.capturedAtTick());
        rec.detail = budgetTag + "Confirmed use_block BE update at " + ev.pos().key()
            + (ev.nbtHash().isEmpty() ? "" : " (" + ev.nbtHash() + ")");
        deactivateSync(rec);
        if (rec.stoppedOrExpired && !rec.lateEvidenceApplied) {
            rec.lateEvidenceApplied = true;
            lateToNotify.add(rec);
        }
        syncOpAggregate(rec);
        evictSettledOpsIfNeeded();
        return wasUnknown != isUnknown(rec);
    }

    private boolean evaluateUseBlockHandDelta(OperationRecord rec, long tick, List<OperationRecord> lateToNotify) {
        PacketEvidenceBus.SlotItemSnapshot obs = rec.observedAllSlots.get(rec.clickedSlotIndex);
        if (obs == null) {
            return false;
        }
        boolean itemChanged = !rec.useItemBaselineItemId.equals(obs.itemId());
        boolean countChanged = rec.useItemBaselineCount != obs.count();
        boolean damageChanged = rec.useItemBaselineDamage != null
            && obs.damage() != null
            && !rec.useItemBaselineDamage.equals(obs.damage());
        boolean variantChanged = rec.useItemBaselineVariant != null
            && obs.variantFingerprint() != null
            && !rec.useItemBaselineVariant.equals(obs.variantFingerprint());
        if (!itemChanged && !countChanged && !damageChanged && !variantChanged) {
            return false;
        }
        String deltaKind = itemChanged ? "replaced" : (countChanged ? "count" : (damageChanged ? "damage" : "nbt"));
        boolean wasUnknown = isUnknown(rec);
        String budgetTag = rec.placeBudgetCounted ? "place_budget=1; " : "";
        rec.effects = EffectsState.CONFIRMED;
        rec.evidenceSource = EvidenceSource.SERVER_INBOUND_PACKET;
        rec.pendingUnknownCount = 0;
        rec.deficitCount = 0;
        markSettled(rec, tick);
        rec.detail = budgetTag + "Confirmed use_block held_slot_delta=" + deltaKind + " slot " + obs.slot();
        if (rec.lastAppliedSlotPacketKey != null) {
            markConsumedUseItemKey(rec.lastAppliedSlotPacketKey + "#" + obs.slot());
        }
        deactivateSync(rec);
        if (rec.stoppedOrExpired && !rec.lateEvidenceApplied) {
            rec.lateEvidenceApplied = true;
            lateToNotify.add(rec);
        }
        syncOpAggregate(rec);
        evictSettledOpsIfNeeded();
        return wasUnknown != isUnknown(rec);
    }

    private boolean evaluateMenuClick(
        OperationRecord rec,
        long tick,
        boolean tickBoundary,
        List<OperationRecord> lateToNotify
    ) {
        boolean wasUnknown = isUnknown(rec);
        if (rec.hasExpectedMenuClickDelta) {
            boolean unexpected = false;
            boolean mismatch = false;
            boolean allMatched = true;
            String issue = "";

            for (Map.Entry<Integer, PacketEvidenceBus.SlotItemSnapshot> entry : rec.observedAllSlots.entrySet()) {
                int slot = entry.getKey();
                if (!rec.expectedChangedSlots.containsKey(slot)) {
                    PacketEvidenceBus.SlotItemSnapshot base = rec.baselineAllSlots.get(slot);
                    if (base != null && !base.matchesComparable(entry.getValue())) {
                        unexpected = true;
                        issue = "Unexpected inbound change in slot " + slot + " during menu_click";
                        break;
                    }
                }
            }
            if (!unexpected && !rec.expectedCarriedChanged && rec.carriedPacketObserved) {
                if (!rec.observedCarriedItemId.equals(rec.baselineCarriedItemId)
                    || rec.packetCarriedCount != rec.baselineCarriedCount) {
                    unexpected = true;
                    issue = "Unexpected cursor change during menu_click";
                }
            }
            if (!unexpected) {
                for (Map.Entry<Integer, PacketEvidenceBus.SlotItemSnapshot> entry : rec.expectedChangedSlots.entrySet()) {
                    PacketEvidenceBus.SlotItemSnapshot obs = rec.observedAllSlots.get(entry.getKey());
                    if (obs == null) {
                        allMatched = false;
                    } else if (!obs.matchesComparable(entry.getValue())) {
                        mismatch = true;
                        allMatched = false;
                        issue = "Slot " + entry.getKey() + " observed " + obs.itemId() + "x" + obs.count()
                            + " (expected " + entry.getValue().itemId() + "x" + entry.getValue().count() + ")";
                        break;
                    }
                }
            }
            if (!unexpected && !mismatch && rec.expectedCarriedChanged) {
                if (!rec.carriedPacketObserved) {
                    allMatched = false;
                } else if (!rec.observedCarriedItemId.equals(rec.expectedCarriedItemId)
                    || rec.packetCarriedCount != rec.expectedCarriedCount) {
                    mismatch = true;
                    allMatched = false;
                    issue = "Cursor observed " + rec.observedCarriedItemId + "x" + rec.packetCarriedCount
                        + " (expected " + rec.expectedCarriedItemId + "x" + rec.expectedCarriedCount + ")";
                }
            }

            int expectedCount = rec.expectedChangedSlots.size() + (rec.expectedCarriedChanged ? 1 : 0);
            if (!unexpected && !mismatch && allMatched && expectedCount > 0) {
                rec.menuClickConfirmed = true;
                rec.menuClickChangedCount = expectedCount;
                rec.effects = EffectsState.CONFIRMED;
                rec.evidenceSource = EvidenceSource.SERVER_INBOUND_PACKET;
                rec.thirdPartyInterference = false;
                rec.pendingUnknownCount = 0;
                rec.deficitCount = 0;
                markSettled(rec, tick);
                rec.detail = "Confirmed " + rec.kind.wire() + " (" + expectedCount + " slot/cursor changes via inbound sync)";
                deactivateSync(rec);
                if (rec.stoppedOrExpired && !rec.lateEvidenceApplied) {
                    rec.lateEvidenceApplied = true;
                    lateToNotify.add(rec);
                }
                syncOpAggregate(rec);
                evictSettledOpsIfNeeded();
                return wasUnknown != isUnknown(rec);
            }
            if (tickBoundary && (unexpected || mismatch)) {
                rec.effects = EffectsState.UNKNOWN;
                rec.evidenceSource = EvidenceSource.AMBIGUOUS;
                rec.thirdPartyInterference = true;
                rec.pendingUnknownCount = Math.max(1, expectedCount);
                rec.detail = issue;
            }
            return wasUnknown != isUnknown(rec);
        }

        if (!tickBoundary) {
            return false;
        }
        int changedCount = 0;
        for (Map.Entry<Integer, PacketEvidenceBus.SlotItemSnapshot> entry : rec.observedAllSlots.entrySet()) {
            PacketEvidenceBus.SlotItemSnapshot base = rec.baselineAllSlots.get(entry.getKey());
            if (base == null || !base.matchesComparable(entry.getValue())) {
                changedCount++;
            }
        }
        if (rec.carriedPacketObserved
            && (!rec.observedCarriedItemId.equals(rec.baselineCarriedItemId)
                || rec.packetCarriedCount != rec.baselineCarriedCount)) {
            changedCount++;
        }
        if (changedCount > 0) {
            rec.menuClickConfirmed = true;
            rec.menuClickChangedCount = changedCount;
            rec.effects = EffectsState.CONFIRMED;
            rec.evidenceSource = EvidenceSource.SERVER_INBOUND_PACKET;
            rec.pendingUnknownCount = 0;
            rec.deficitCount = 0;
            markSettled(rec, tick);
            rec.detail = "Confirmed " + rec.kind.wire() + " (" + changedCount + " observed slot/cursor changes)";
            deactivateSync(rec);
            if (rec.stoppedOrExpired && !rec.lateEvidenceApplied) {
                rec.lateEvidenceApplied = true;
                lateToNotify.add(rec);
            }
            syncOpAggregate(rec);
            evictSettledOpsIfNeeded();
        }
        return wasUnknown != isUnknown(rec);
    }

    private boolean evaluateUseItem(OperationRecord rec, long tick, List<OperationRecord> lateToNotify) {
        PacketEvidenceBus.SlotItemSnapshot obs = rec.observedAllSlots.get(rec.clickedSlotIndex);
        if (obs == null) {
            return false;
        }
        boolean itemChanged = !rec.useItemBaselineItemId.equals(obs.itemId());
        boolean countChanged = rec.useItemBaselineCount != obs.count();
        boolean damageChanged = rec.useItemBaselineDamage != null
            && obs.damage() != null
            && !rec.useItemBaselineDamage.equals(obs.damage());
        boolean variantChanged = rec.useItemBaselineVariant != null
            && obs.variantFingerprint() != null
            && !rec.useItemBaselineVariant.equals(obs.variantFingerprint());

        if (!itemChanged && !countChanged && !damageChanged) {
            boolean wasUnknown = isUnknown(rec);
            rec.effects = EffectsState.UNKNOWN;
            if (rec.pendingUnknownCount <= 0) {
                rec.pendingUnknownCount = 1;
            }
            if (variantChanged) {
                // Normalized variant drift alone cannot credit success or leak raw NBT.
                rec.evidenceSource = EvidenceSource.AMBIGUOUS;
                rec.detail = "Attempted " + rec.kind.wire() + "; slot " + obs.slot()
                    + " item/count/damage unchanged (variant changed; world_effect=unverified)";
            } else {
                if (rec.evidenceSource != EvidenceSource.AMBIGUOUS) {
                    rec.evidenceSource = EvidenceSource.MISSING;
                }
                rec.detail = "Attempted " + rec.kind.wire() + "; slot " + obs.slot()
                    + " unchanged (" + obs.itemId() + "x" + obs.count() + "; world_effect=unverified)";
            }
            return wasUnknown != isUnknown(rec);
        }

        String deltaKind = itemChanged ? "replaced" : (countChanged ? "count" : "damage");
        String deltaText = (itemChanged || countChanged)
            ? (rec.useItemBaselineItemId + "x" + rec.useItemBaselineCount + " -> " + obs.itemId() + "x" + obs.count())
            : (obs.itemId() + " damage " + rec.useItemBaselineDamage + " -> " + obs.damage());
        boolean wasUnknown = isUnknown(rec);
        rec.effects = EffectsState.CONFIRMED;
        rec.evidenceSource = EvidenceSource.SERVER_INBOUND_PACKET;
        rec.pendingUnknownCount = 0;
        rec.deficitCount = 0;
        markSettled(rec, tick);
        rec.detail = "Confirmed " + rec.kind.wire() + " slot_delta=" + deltaKind + " slot " + obs.slot()
            + ": " + deltaText + " (world_effect=unverified)";
        if (rec.lastAppliedSlotPacketKey != null) {
            markConsumedUseItemKey(rec.lastAppliedSlotPacketKey + "#" + obs.slot());
        }
        deactivateSync(rec);
        if (rec.stoppedOrExpired && !rec.lateEvidenceApplied) {
            rec.lateEvidenceApplied = true;
            lateToNotify.add(rec);
        }
        syncOpAggregate(rec);
        evictSettledOpsIfNeeded();
        return wasUnknown != isUnknown(rec);
    }

    private boolean reconcileHealthFoodPacket(
        PacketEvidenceBus.PlayerHealthFoodEvidence ev,
        List<OperationRecord> lateToNotify
    ) {
        boolean changed = false;
        for (OperationRecord rec : new ArrayList<>(activeSyncOps)) {
            if (rec.settled) {
                deactivateSync(rec);
                continue;
            }
            if (!rec.clickIssued || !rec.acceptsContainerSync || rec.kind != OpKind.EAT) continue;
            if (!rec.appliedPacketKeys.add(ev.packetKey())) continue;

            long evTick = Math.max(ev.capturedAtTick(), lastReconcileTick);
            rec.anySyncPacketReceived = true;
            rec.lastPacketTick = evTick;
            rec.lastEvidenceTick = evTick;
            rec.healthFoodPacketReceived = true;
            rec.observedFood = ev.food();
            rec.observedHealth = ev.health();
            rec.observedSaturation = ev.saturation();
            boolean gained = ev.food() > rec.baselineFood
                || ev.saturation() > rec.baselineSaturation
                || ev.health() > rec.baselineHealth;
            if (gained || !rec.requireHealthFoodIncrease) {
                rec.healthFoodConfirmed = true;
            }
            if (evaluateEat(rec, ev.capturedAtTick(), lateToNotify)) {
                changed = true;
            }
        }
        return changed;
    }

    private boolean evaluateEat(OperationRecord rec, long tick, List<OperationRecord> lateToNotify) {
        PacketEvidenceBus.SlotItemSnapshot obs = rec.observedAllSlots.get(rec.clickedSlotIndex);
        if (obs != null) {
            boolean changedItem = !rec.useItemBaselineItemId.equals(obs.itemId());
            boolean decreasedCount = obs.count() < rec.useItemBaselineCount;
            if (changedItem || decreasedCount) {
                rec.slotConsumedConfirmed = true;
            }
        }
        if (!rec.slotConsumedConfirmed || !rec.healthFoodConfirmed) {
            return false;
        }
        boolean wasUnknown = isUnknown(rec);
        rec.effects = EffectsState.CONFIRMED;
        rec.evidenceSource = EvidenceSource.SERVER_INBOUND_PACKET;
        rec.pendingUnknownCount = 0;
        rec.deficitCount = 0;
        markSettled(rec, tick);
        rec.detail = "Confirmed eat " + rec.useItemBaselineItemId + " (food " + rec.baselineFood + "->" + rec.observedFood
            + ", health " + rec.baselineHealth + "->" + rec.observedHealth + ")";
        if (rec.lastAppliedSlotPacketKey != null) {
            markConsumedUseItemKey(rec.lastAppliedSlotPacketKey + "#" + rec.clickedSlotIndex);
        }
        deactivateSync(rec);
        if (rec.stoppedOrExpired && !rec.lateEvidenceApplied) {
            rec.lateEvidenceApplied = true;
            lateToNotify.add(rec);
        }
        syncOpAggregate(rec);
        evictSettledOpsIfNeeded();
        return wasUnknown != isUnknown(rec);
    }

    private boolean reconcileEntityEventPacket(
        PacketEvidenceBus.EntityEventEvidence ev,
        List<OperationRecord> lateToNotify
    ) {
        boolean changed = false;
        for (OperationRecord rec : new ArrayList<>(activeSyncOps)) {
            if (rec.settled) {
                deactivateSync(rec);
                continue;
            }
            if (!rec.clickIssued || !rec.acceptsContainerSync) continue;
            if (rec.kind != OpKind.ATTACK_ENTITY && rec.kind != OpKind.USE_ENTITY) continue;
            if (rec.targetEntityId <= 0) continue;

            if ("remove_entities".equals(ev.eventKind())) {
                if (ev.removedEntityIds().contains(rec.targetEntityId) && rec.appliedPacketKeys.add(ev.packetKey())) {
                    long evTick = Math.max(ev.capturedAtTick(), lastReconcileTick);
                    rec.anySyncPacketReceived = true;
                    rec.lastPacketTick = evTick;
                    rec.lastEvidenceTick = evTick;
                    rec.entityRemovedConfirmed = true;
                }
                continue;
            }

            // PacketEvidenceBus stores entityId=-1 for ClientboundEntityEventPacket; never match unrelated entities.
            if (ev.entityId() != rec.targetEntityId) continue;

            if (rec.kind == OpKind.ATTACK_ENTITY && "damage".equals(ev.eventKind())) {
                boolean attackerMatched = rec.companionEntityId <= 0
                    || ev.sourceCauseId() == rec.companionEntityId
                    || ev.sourceDirectId() == rec.companionEntityId;
                if (!attackerMatched) {
                    continue;
                }
                if (!rec.appliedPacketKeys.add(ev.packetKey())) continue;
                boolean wasUnknown = isUnknown(rec);
                long evTick = Math.max(ev.capturedAtTick(), lastReconcileTick);
                rec.anySyncPacketReceived = true;
                rec.lastPacketTick = evTick;
                rec.lastEvidenceTick = evTick;
                rec.entityDamageConfirmed = true;
                rec.effects = EffectsState.CONFIRMED;
                rec.evidenceSource = EvidenceSource.SERVER_INBOUND_PACKET;
                rec.pendingUnknownCount = 0;
                rec.deficitCount = 0;
                markSettled(rec, ev.capturedAtTick());
                rec.detail = "Confirmed attack_entity damage on entityId=" + rec.targetEntityId;
                deactivateSync(rec);
                if (rec.stoppedOrExpired && !rec.lateEvidenceApplied) {
                    rec.lateEvidenceApplied = true;
                    lateToNotify.add(rec);
                }
                syncOpAggregate(rec);
                evictSettledOpsIfNeeded();
                if (wasUnknown != isUnknown(rec)) {
                    changed = true;
                }
            } else if (rec.kind == OpKind.USE_ENTITY && ev.entityId() == rec.targetEntityId) {
                if (!rec.appliedPacketKeys.add(ev.packetKey())) continue;
                boolean wasUnknown = isUnknown(rec);
                long evTick = Math.max(ev.capturedAtTick(), lastReconcileTick);
                rec.anySyncPacketReceived = true;
                rec.lastPacketTick = evTick;
                rec.lastEvidenceTick = evTick;
                rec.effects = EffectsState.CONFIRMED;
                rec.evidenceSource = EvidenceSource.SERVER_INBOUND_PACKET;
                rec.pendingUnknownCount = 0;
                rec.deficitCount = 0;
                markSettled(rec, ev.capturedAtTick());
                rec.detail = "Confirmed use_entity via " + ev.eventKind() + " on entityId=" + rec.targetEntityId;
                deactivateSync(rec);
                if (rec.stoppedOrExpired && !rec.lateEvidenceApplied) {
                    rec.lateEvidenceApplied = true;
                    lateToNotify.add(rec);
                }
                syncOpAggregate(rec);
                evictSettledOpsIfNeeded();
                if (wasUnknown != isUnknown(rec)) {
                    changed = true;
                }
            }
        }
        return changed;
    }

    private boolean reconcileSleepStatePacket(
        PacketEvidenceBus.SleepStateEvidence ev,
        List<OperationRecord> lateToNotify
    ) {
        boolean changed = false;
        for (OperationRecord rec : new ArrayList<>(activeSyncOps)) {
            if (rec.settled) {
                deactivateSync(rec);
                continue;
            }
            if (!rec.clickIssued || !rec.acceptsContainerSync || rec.kind != OpKind.SLEEP) continue;
            // ClientboundSetEntityDataPacket fires for all tracked entities; filter strictly by companionEntityId.
            if (rec.companionEntityId <= 0 || ev.entityId() != rec.companionEntityId) continue;
            if (!rec.appliedPacketKeys.add(ev.packetKey())) continue;

            long evTick = Math.max(ev.capturedAtTick(), lastReconcileTick);
            rec.anySyncPacketReceived = true;
            rec.lastPacketTick = evTick;
            rec.lastEvidenceTick = evTick;
            if (!ev.sleeping()) {
                continue;
            }
            boolean wasUnknown = isUnknown(rec);
            rec.sleepStateConfirmed = true;
            rec.effects = EffectsState.CONFIRMED;
            rec.evidenceSource = EvidenceSource.SERVER_INBOUND_PACKET;
            rec.pendingUnknownCount = 0;
            rec.deficitCount = 0;
            markSettled(rec, ev.capturedAtTick());
            rec.detail = "Confirmed sleep for companionEntityId=" + rec.companionEntityId
                + (rec.containerPos != null ? " at " + rec.containerPos.key() : "");
            deactivateSync(rec);
            if (rec.stoppedOrExpired && !rec.lateEvidenceApplied) {
                rec.lateEvidenceApplied = true;
                lateToNotify.add(rec);
            }
            syncOpAggregate(rec);
            evictSettledOpsIfNeeded();
            if (wasUnknown != isUnknown(rec)) {
                changed = true;
            }
        }
        return changed;
    }

    private boolean reconcileEntityMountPacket(
        PacketEvidenceBus.EntityMountEvidence ev,
        List<OperationRecord> lateToNotify
    ) {
        boolean changed = false;
        for (OperationRecord rec : new ArrayList<>(activeSyncOps)) {
            if (rec.settled) {
                deactivateSync(rec);
                continue;
            }
            if (!rec.clickIssued || !rec.acceptsContainerSync) continue;
            if (rec.kind != OpKind.MOUNT && rec.kind != OpKind.DISMOUNT && rec.kind != OpKind.USE_ENTITY) continue;
            if (rec.companionEntityId <= 0 || rec.targetEntityId <= 0) continue;
            if (ev.vehicleEntityId() != rec.targetEntityId) continue;

            boolean isPassenger = ev.passengerEntityIds().contains(rec.companionEntityId);
            boolean matched = (rec.kind == OpKind.DISMOUNT) ? !isPassenger : isPassenger;
            if (!matched) continue;
            if (!rec.appliedPacketKeys.add(ev.packetKey())) continue;

            boolean wasUnknown = isUnknown(rec);
            long evTick = Math.max(ev.capturedAtTick(), lastReconcileTick);
            rec.anySyncPacketReceived = true;
            rec.lastPacketTick = evTick;
            rec.lastEvidenceTick = evTick;
            rec.mountStateConfirmed = true;
            rec.effects = EffectsState.CONFIRMED;
            rec.evidenceSource = EvidenceSource.SERVER_INBOUND_PACKET;
            rec.pendingUnknownCount = 0;
            rec.deficitCount = 0;
            markSettled(rec, ev.capturedAtTick());
            rec.detail = "Confirmed " + rec.kind.wire() + " vehicleEntityId=" + rec.targetEntityId
                + " passenger=" + isPassenger;
            deactivateSync(rec);
            if (rec.stoppedOrExpired && !rec.lateEvidenceApplied) {
                rec.lateEvidenceApplied = true;
                lateToNotify.add(rec);
            }
            syncOpAggregate(rec);
            evictSettledOpsIfNeeded();
            if (wasUnknown != isUnknown(rec)) {
                changed = true;
            }
        }
        return changed;
    }

    private void supersedeStoppedSyncOps(
        OpKind newKind,
        int menuContainerId,
        @Nullable String dimensionId,
        @Nullable BlockPosDto pos,
        @Nullable Collection<BlockPosDto> containerCluster,
        long menuGeneration,
        int slotIndex,
        @Nullable String itemId,
        int targetEntityId,
        int companionEntityId,
        @Nullable UUID targetEntityUuid
    ) {
        int newGroup = syncGroup(newKind);
        Iterator<OperationRecord> it = activeSyncOps.iterator();
        while (it.hasNext()) {
            OperationRecord old = it.next();
            if (!old.stoppedOrExpired) continue;
            if (syncGroup(old.kind) != newGroup) continue;
            if (newGroup == 0) {
                if (old.menuContainerId != menuContainerId) continue;
                if (!dimsOverlap(old.dimensionId, dimensionId)) continue;
                if (old.menuGeneration != menuGeneration) continue;
                if (!clustersOverlap(old.containerCluster, old.containerPos, containerCluster, pos)) continue;
                if (old.clickedSlotIndex >= 0 && slotIndex >= 0 && old.clickedSlotIndex != slotIndex) continue;
                if ((old.kind == OpKind.TAKE || old.kind == OpKind.PUT)
                    && (newKind == OpKind.TAKE || newKind == OpKind.PUT)
                    && !itemsOverlap(old.itemId, itemId)) continue;
                old.acceptsContainerSync = false;
                it.remove();
            } else if (newGroup == 1) {
                if (!dimsOverlap(old.dimensionId, dimensionId)) continue;
                if (old.clickedSlotIndex >= 0 && slotIndex >= 0) {
                    if (old.clickedSlotIndex != slotIndex) continue;
                } else if ((old.kind == OpKind.USE_ITEM || old.kind == OpKind.EAT)
                    && (newKind == OpKind.DROP || newKind == OpKind.DELIVER)) {
                    if (old.clickedSlotIndex < 9 || old.clickedSlotIndex >= 45 || !itemsOverlap(old.itemId, itemId)) continue;
                } else if ((newKind == OpKind.USE_ITEM || newKind == OpKind.EAT)
                    && (old.kind == OpKind.DROP || old.kind == OpKind.DELIVER)) {
                    if (slotIndex < 9 || slotIndex >= 45 || !itemsOverlap(old.itemId, itemId)) continue;
                } else if (!itemsOverlap(old.itemId, itemId)) {
                    continue;
                }
                old.acceptsContainerSync = false;
                it.remove();
            } else if (newGroup == 2) {
                if (!Objects.equals(old.dimensionId, dimensionId) || !Objects.equals(old.containerPos, pos)) continue;
                old.acceptsContainerSync = false;
                it.remove();
            } else if (newGroup == 3) {
                if (!Objects.equals(old.dimensionId, dimensionId)) continue;
                boolean sameId = old.targetEntityId > 0 && targetEntityId > 0 && old.targetEntityId == targetEntityId;
                boolean sameUuid = old.targetEntityUuid != null && targetEntityUuid != null && old.targetEntityUuid.equals(targetEntityUuid);
                if (!sameId && !sameUuid) continue;
                old.acceptsContainerSync = false;
                it.remove();
            } else if (newGroup == 4) {
                if (old.companionEntityId <= 0 || old.companionEntityId != companionEntityId) continue;
                if (old.containerPos != null && pos != null && !old.containerPos.equals(pos)) continue;
                old.acceptsContainerSync = false;
                it.remove();
            } else if (newGroup == 5) {
                if (old.companionEntityId <= 0 || old.companionEntityId != companionEntityId) continue;
                boolean sameId = old.targetEntityId > 0 && targetEntityId > 0 && old.targetEntityId == targetEntityId;
                boolean sameUuid = old.targetEntityUuid != null && targetEntityUuid != null && old.targetEntityUuid.equals(targetEntityUuid);
                if (!sameId && !sameUuid) continue;
                old.acceptsContainerSync = false;
                it.remove();
            }
        }
    }

    private static boolean dimsOverlap(@Nullable String a, @Nullable String b) {
        return a == null || b == null || a.equals(b);
    }

    private static boolean itemsOverlap(@Nullable String a, @Nullable String b) {
        if (a == null || a.isBlank() || "minecraft:air".equals(a)) return true;
        if (b == null || b.isBlank() || "minecraft:air".equals(b)) return true;
        return a.trim().equals(b.trim());
    }

    private static boolean clustersOverlap(
        @Nullable Set<BlockPosDto> aCluster,
        @Nullable BlockPosDto aPos,
        @Nullable Collection<BlockPosDto> bCluster,
        @Nullable BlockPosDto bPos
    ) {
        Set<BlockPosDto> a = immutableCluster(aPos, aCluster);
        Set<BlockPosDto> b = immutableCluster(bPos, bCluster);
        if (a.isEmpty() || b.isEmpty()) return true;
        for (BlockPosDto p : a) {
            if (b.contains(p)) return true;
        }
        return false;
    }

    private static int syncGroup(OpKind kind) {
        return switch (kind) {
            case TAKE, PUT, MENU_CLICK, CRAFT, SMELT_LOAD, SMELT_COLLECT -> 0;
            case DROP, DELIVER, USE_ITEM, EAT -> 1;
            case BREAK_BLOCK, PLACE_BLOCK, USE_BLOCK -> 2;
            case ATTACK_ENTITY, USE_ENTITY -> 3;
            case SLEEP -> 4;
            case MOUNT, DISMOUNT -> 5;
        };
    }

    private static boolean isMenuDeltaOp(OpKind kind) {
        return kind == OpKind.MENU_CLICK
            || kind == OpKind.CRAFT
            || kind == OpKind.SMELT_LOAD
            || kind == OpKind.SMELT_COLLECT;
    }

    private static boolean menuGenerationMatches(OperationRecord rec, long evMenuGen) {
        if (rec.menuGeneration > 0L) {
            return evMenuGen == rec.menuGeneration;
        }
        return evMenuGen == 0L;
    }

    private static final Set<Integer> PLAYER_INVENTORY_MENU_SLOTS;
    static {
        LinkedHashSet<Integer> slots = new LinkedHashSet<>();
        for (int slot = 9; slot <= 45; slot++) {
            slots.add(slot);
        }
        PLAYER_INVENTORY_MENU_SLOTS = Collections.unmodifiableSet(slots);
    }

    private void markSettled(OperationRecord rec, long tick) {
        rec.settled = true;
        rec.settledAtTick = tick;
        settledOpOrder.add(rec.opId);
    }

    private void evictSettledOpsIfNeeded() {
        if (opsById.size() <= MAX_RETAINED_SETTLED_OPS) return;
        Set<String> protectedJobs = new HashSet<>();
        for (OperationRecord rec : opsById.values()) {
            if (!rec.settled || activeSyncOps.contains(rec)
                || (rec.effects == EffectsState.UNKNOWN && rec.pendingUnknownCount > 0)) {
                protectedJobs.add(rec.jobId);
            }
        }
        int evictableCount = 0;
        for (OperationRecord rec : opsById.values()) {
            if (!protectedJobs.contains(rec.jobId)) {
                evictableCount++;
            }
        }
        if (evictableCount <= MAX_RETAINED_SETTLED_OPS) return;
        int toEvict = evictableCount - MAX_RETAINED_SETTLED_OPS;
        Iterator<String> it = settledOpOrder.iterator();
        while (it.hasNext() && toEvict > 0) {
            String opId = it.next();
            OperationRecord rec = opsById.get(opId);
            if (rec == null) {
                it.remove();
                continue;
            }
            if (protectedJobs.contains(rec.jobId)) continue;
            it.remove();
            opsById.remove(opId);
            if (rec.breakBudgetCounted) {
                evictedBreakBudgetByJob.merge(rec.jobId, 1, Integer::sum);
            }
            if (rec.placeBudgetCounted) {
                evictedPlaceBudgetByJob.merge(rec.jobId, 1, Integer::sum);
            }
            removeOpFromAggregate(rec);
            List<OperationRecord> jobOps = opsByJob.get(rec.jobId);
            if (jobOps != null) {
                jobOps.remove(rec);
                if (jobOps.isEmpty()) {
                    opsByJob.remove(rec.jobId);
                }
            }
            dropEntityToOpId.values().removeIf(id -> id.equals(rec.opId));
            toEvict--;
        }
    }

    public synchronized void supersedeReconciledUseItemsOnSlots(
        @Nullable String dimensionId,
        int menuContainerId,
        Set<Integer> mutatedSlots
    ) {
        if (menuContainerId != 0 || mutatedSlots == null || mutatedSlots.isEmpty()) return;
        Iterator<OperationRecord> it = activeSyncOps.iterator();
        while (it.hasNext()) {
            OperationRecord old = it.next();
            if (!old.stoppedOrExpired || !old.inventoryReconciledForOtherTasks) continue;
            if (old.kind != OpKind.USE_ITEM || old.clickedSlotIndex < 0) continue;
            if (!dimsOverlap(old.dimensionId, dimensionId)) continue;
            if (!mutatedSlots.contains(old.clickedSlotIndex)) continue;
            old.acceptsContainerSync = false;
            it.remove();
        }
    }

    private long applyReconciledSeqFloor(@Nullable String connectionSessionId, long requestedBaseline) {
        Long floor = reconciledInventorySeqFloorBySession.get(normalizeSessionKey(connectionSessionId));
        return floor != null ? Math.max(requestedBaseline, floor) : requestedBaseline;
    }

    private static String normalizeSessionKey(@Nullable String sessionId) {
        return (sessionId == null || sessionId.isBlank()) ? "" : sessionId.trim();
    }

    private static boolean isCompleteUnfilteredInventoryObservation(ObservedInventorySnapshot snap) {
        if (!snap.complete() || snap.truncated() || snap.inFlightActionActive()) {
            return false;
        }
        if (snap.itemFilter() != null && !snap.itemFilter().isBlank()) {
            return false;
        }
        if (snap.connectionSessionId() == null || snap.connectionSessionId().isBlank()) {
            return false;
        }
        if (snap.observedEvidenceSeq() < 0L || snap.currentEvidenceSeq() < 0L
            || snap.observedEvidenceSeq() > snap.currentEvidenceSeq()) {
            return false;
        }
        if (snap.cursor() == null
            || snap.cursor().count() != 0
            || !"minecraft:air".equals(snap.cursor().itemId())) {
            return false;
        }
        for (int slot = 9; slot <= 45; slot++) {
            if (!snap.slots().containsKey(slot)) {
                return false;
            }
        }
        return true;
    }

    private static boolean canReconcileLiveUseItem(OperationRecord rec, ObservedInventorySnapshot snap) {
        if (rec.kind != OpKind.USE_ITEM) return false;
        if (!isUnknown(rec) || rec.inventoryReconciledForOtherTasks) return false;
        if (!rec.clickIssued || !rec.stoppedOrExpired) return false;
        if (rec.thirdPartyInterference || rec.evidenceSource == EvidenceSource.AMBIGUOUS) return false;
        if (!affectedPositions(rec).isEmpty()) return false;
        if (rec.clickedSlotIndex < 0) return false;
        if (rec.dimensionId != null && (snap.dimensionId() == null || !rec.dimensionId.equals(snap.dimensionId()))) {
            return false;
        }
        if (rec.connectionSessionId == null || rec.connectionSessionId.isBlank()
            || !rec.connectionSessionId.equals(snap.connectionSessionId())) {
            return false;
        }
        if (rec.baselineEvidenceSeq < 0L) return false;
        if (!rec.anySyncPacketReceived || rec.lastUseSlotEvidenceSeq <= rec.baselineEvidenceSeq) {
            return false;
        }
        if (snap.observedEvidenceSeq() < rec.lastUseSlotEvidenceSeq) {
            return false;
        }
        if (snap.observedAtTick() < rec.issuedAtTick
            || (rec.stoppedAtTick >= 0L && snap.observedAtTick() < rec.stoppedAtTick)
            || (rec.lastPacketTick >= 0L && snap.observedAtTick() < rec.lastPacketTick)) {
            return false;
        }
        if (!rec.carriedPacketObserved
            || rec.packetCarriedCount != rec.baselineCarriedCount
            || !Objects.equals(rec.observedCarriedItemId, rec.baselineCarriedItemId)) {
            return false;
        }
        PacketEvidenceBus.SlotItemSnapshot cursor = snap.cursor();
        if (cursor == null
            || cursor.count() != rec.baselineCarriedCount
            || !Objects.equals(cursor.itemId(), rec.baselineCarriedItemId)) {
            return false;
        }
        PacketEvidenceBus.SlotItemSnapshot base = rec.baselineAllSlots.get(rec.clickedSlotIndex);
        PacketEvidenceBus.SlotItemSnapshot inbound = rec.observedAllSlots.get(rec.clickedSlotIndex);
        PacketEvidenceBus.SlotItemSnapshot observed = snap.slots().get(rec.clickedSlotIndex);
        if (base == null || inbound == null || observed == null) {
            return false;
        }
        return matchesStrictly(base, inbound) && matchesStrictly(base, observed) && matchesStrictly(inbound, observed);
    }

    private static boolean matchesStrictly(
        PacketEvidenceBus.SlotItemSnapshot base,
        PacketEvidenceBus.SlotItemSnapshot candidate
    ) {
        if (base.slot() != candidate.slot()
            || base.count() != candidate.count()
            || !Objects.equals(base.itemId(), candidate.itemId())) {
            return false;
        }
        if (base.damage() != null && (candidate.damage() == null || !base.damage().equals(candidate.damage()))) {
            return false;
        }
        return base.variantFingerprint() == null
            || (candidate.variantFingerprint() != null && base.variantFingerprint().equals(candidate.variantFingerprint()));
    }

    private static boolean isUnknown(OperationRecord rec) {
        return rec.effects == EffectsState.UNKNOWN && rec.pendingUnknownCount > 0;
    }

    private static boolean isLiveBlocked(OperationRecord rec) {
        if (!isUnknown(rec)) {
            return false;
        }
        if (rec.inventoryReconciledForOtherTasks && affectedPositions(rec).isEmpty()) {
            return false;
        }
        return !rec.blockReconciledForOtherTasks;
    }

    private static boolean isStaleStateId(int last, int curr) {
        if (last < 0 || curr < 0) return false;
        int diff = (last - curr) & 0x7FFF;
        return diff > 0 && diff < 16384;
    }

    private static Set<BlockPosDto> immutableCluster(@Nullable BlockPosDto primary, @Nullable Collection<BlockPosDto> cluster) {
        LinkedHashSet<BlockPosDto> set = new LinkedHashSet<>();
        if (cluster != null) {
            for (BlockPosDto pos : cluster) {
                if (pos != null) set.add(pos);
            }
        }
        if (primary != null) {
            set.add(primary);
        }
        return set.isEmpty() ? Set.of() : Collections.unmodifiableSet(set);
    }

    private static String unresolvedDedupKey(CompanionStore.UnresolvedOpRecord rec) {
        String posKey = rec.containerPos() == null ? "" : rec.containerPos().key();
        return rec.opId() + "|" + rec.jobId() + "|" + rec.kind() + "|" + rec.itemId() + "|" + posKey + "|" + rec.issuedAtTick();
    }

    private static boolean itemMatches(@Nullable String recordItem, @Nullable String itemFilter) {
        if (itemFilter == null || itemFilter.isBlank()) return true;
        return itemFilter.equals(recordItem);
    }

    private static boolean clusterIntersects(CompanionStore.UnresolvedOpRecord rec, Collection<BlockPosDto> observed) {
        if (!rec.clusterPositions().isEmpty()) {
            for (BlockPosDto pos : rec.clusterPositions()) {
                if (observed.contains(pos)) return true;
            }
        }
        return rec.containerPos() != null && observed.contains(rec.containerPos());
    }

    private static boolean isRestoredFullyVerified(RestoredEntry entry) {
        CompanionStore.UnresolvedOpRecord rec = entry.record;
        String kind = rec.kind() == null ? "" : rec.kind().toLowerCase(Locale.ROOT);
        boolean needsContainer = ("take".equals(kind) || "put".equals(kind))
            && (rec.containerPos() != null || !rec.clusterPositions().isEmpty());
        if (needsContainer) {
            return entry.inventoryVerified && entry.containerVerified;
        }
        return entry.inventoryVerified && entry.unverifiedBlocks.isEmpty();
    }

    private static int confirmedCountOf(OperationRecord rec) {
        return switch (rec.kind) {
            case TAKE -> rec.takenCount;
            case PUT -> rec.putCount;
            case DROP -> rec.droppedCount;
            case DELIVER -> rec.deliveredCount;
            case MENU_CLICK -> rec.menuClickConfirmed ? 1 : 0;
            case CRAFT, SMELT_LOAD, SMELT_COLLECT -> rec.menuClickConfirmed ? Math.max(1, rec.requestedCount) : 0;
            case BREAK_BLOCK, PLACE_BLOCK, USE_BLOCK, USE_ITEM,
                 EAT, ATTACK_ENTITY, USE_ENTITY, SLEEP, MOUNT, DISMOUNT -> rec.effects == EffectsState.CONFIRMED ? 1 : 0;
        };
    }

    private static int sumMap(Map<Integer, Integer> map) {
        int s = 0;
        for (Integer v : map.values()) {
            if (v != null && v > 0) s += v;
        }
        return s;
    }
}
