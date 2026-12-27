package io.github.zhangshaozaici.geminiovo.evidence;

import io.github.zhangshaozaici.geminiovo.model.BlockChange;
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto;
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.EffectsState;
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.SupplyProgress;
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.EvidenceSource;
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.JobReceiptView;
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.OperationReceiptView;

import javax.annotation.Nullable;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Collection;
import java.util.Deque;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicLong;

/**
 * Direct synchronous operation log, owner delivery pickup attribution,
 * job receipt builder, and per-job break/place budget ledger.
 */
public final class OperationJournal {
    public static final int MAX_RECENT_OPS = 256;
    private static final int MAX_TRACKED_DELIVERIES = 1024;
    private static final JobReceiptView EMPTY_RECEIPT = JobReceiptView.empty();

    private static final class JobState {
        final Deque<OperationReceiptView> recentOps = new ArrayDeque<>();
        final Map<String, Integer> deliveredByItem = new HashMap<>();
        int takenCount = 0;
        int putCount = 0;
        int droppedCount = 0;
        int deliveredCount = 0;
        int pendingDeliveries = 0;
        int deficitCount = 0;
        int breakBudgetUsed = 0;
        int placeBudgetUsed = 0;
        int pathClear = 0;
        int pathScaffold = 0;
        boolean hasConfirmedOp = false;
        boolean hasUnknownOp = false;
        boolean historyTruncated = false;
        @Nullable SupplyProgress supply;
        @Nullable JobReceiptView cachedReceipt = null;
    }

    private static final class DeliveryRef {
        final String opId;
        final String jobId;
        final String stepId;
        final String itemId;
        final int requestedCount;
        final int droppedCap;
        @Nullable final UUID recipient;
        final long issuedAtTick;
        int delivered = 0;

        DeliveryRef(
            String opId,
            String jobId,
            String stepId,
            String itemId,
            int requestedCount,
            int droppedCap,
            @Nullable UUID recipient,
            long issuedAtTick
        ) {
            this.opId = opId;
            this.jobId = jobId;
            this.stepId = stepId;
            this.itemId = itemId;
            this.requestedCount = requestedCount;
            this.droppedCap = droppedCap;
            this.recipient = recipient;
            this.issuedAtTick = issuedAtTick;
        }
    }

    public record BlockWrite(String jobId, String stepId, String opId, String source, String purpose,
                             long tick, BlockChange change) {}

    private java.util.function.Consumer<BlockWrite> blockListener = ignored -> {};

    public void setBlockListener(java.util.function.Consumer<BlockWrite> listener) {
        blockListener = java.util.Objects.requireNonNull(listener);
    }

    public String recordBlockOp(String jobId, String stepId, String kind, String purpose,
                                EffectsState effects, int confirmed, String detail, long tick,
                                @Nullable BlockChange change) {
        // Keep the actual cell with the operation for permission checks even after
        // the independent, world-wide history has rolled over.
        String opId = recordCompletedOp(jobId, stepId, kind, effects, 1, confirmed, detail, tick, "",
            change == null ? null : change.pos());
        if (effects == EffectsState.CONFIRMED && confirmed == 1 && change != null
            && !change.before().blockId().isBlank() && !change.after().blockId().isBlank()
            && !change.before().equals(change.after()) && jobId != null && !jobId.isBlank()) {
            blockListener.accept(new BlockWrite(jobId, stepId, opId, kind, purpose, tick, change));
        }
        return opId;
    }

    private volatile java.util.function.ObjLongConsumer<String> deliveryChanged = (jobId, tick) -> {};
    private volatile java.util.function.Consumer<String> cursorChanged = ignored -> {};

    public void setCursorReturnListener(java.util.function.Consumer<String> listener) {
        cursorChanged = java.util.Objects.requireNonNull(listener);
    }

    public void setDeliveryListener(java.util.function.ObjLongConsumer<String> listener) {
        deliveryChanged = java.util.Objects.requireNonNull(listener);
    }

    private final AtomicLong opSeq = new AtomicLong(0);
    private final Map<String, JobState> jobs = new HashMap<>();
    private final LinkedHashMap<UUID, DeliveryRef> deliveryByEntity = new LinkedHashMap<>() {
        @Override
        protected boolean removeEldestEntry(Map.Entry<UUID, DeliveryRef> eldest) {
            return size() > MAX_TRACKED_DELIVERIES;
        }
    };

    public synchronized String recordCompletedOp(
        String jobId,
        String stepId,
        String kind,
        EffectsState effects,
        int requested,
        int confirmed,
        String detail,
        long tick
    ) {
        return recordCompletedOp(jobId, stepId, kind, effects, requested, confirmed, detail, tick, "");
    }

    public synchronized String recordCompletedOp(String jobId, String stepId, String kind, EffectsState effects,
        int requested, int confirmed, String detail, long tick, String itemId) {
        return recordCompletedOp(jobId, stepId, kind, effects, requested, confirmed, detail, tick, itemId, null);
    }

    private synchronized String recordCompletedOp(String jobId, String stepId, String kind, EffectsState effects,
        int requested, int confirmed, String detail, long tick, String itemId, @Nullable BlockPosDto changedCell) {
        String opId = nextOpId();
        String effJobId = jobId == null ? "" : jobId;
        String effStepId = stepId == null ? "" : stepId;
        String normKind = kind == null ? "" : kind.trim().toLowerCase(Locale.ROOT);
        EffectsState effState = effects == null ? EffectsState.NONE : effects;
        int safeReq = Math.max(0, requested);
        int safeConf = Math.max(0, confirmed);

        int taken = 0;
        int put = 0;
        int dropped = 0;
        int delivered = 0;
        int deficit = 0;
        switch (normKind) {
            case "take", "smelt_collect" -> {
                taken = safeConf;
                deficit = Math.max(0, safeReq - safeConf);
            }
            case "put" -> {
                put = safeConf;
                deficit = Math.max(0, safeReq - safeConf);
            }
            case "drop" -> {
                dropped = safeConf;
                deficit = Math.max(0, safeReq - safeConf);
            }
            case "deliver" -> {
                delivered = safeConf;
                deficit = Math.max(0, safeReq - safeConf);
            }
            default -> { }
        }

        EvidenceSource source = effState == EffectsState.NONE ? EvidenceSource.NONE : EvidenceSource.SERVER_DIRECT;
        OperationReceiptView view = new OperationReceiptView(
            opId,
            effStepId,
            normKind,
            itemId == null ? "" : itemId,
            safeReq,
            taken,
            put,
            dropped,
            delivered,
            0,
            deficit,
            effState,
            source,
            false,
            tick,
            tick,
            detail == null ? "" : detail,
            changedCell
        );

        JobState state = stateFor(effJobId);
        state.takenCount += taken;
        state.putCount += put;
        state.droppedCount += dropped;
        state.deliveredCount += delivered;
        state.deficitCount += deficit;
        if (effState == EffectsState.UNKNOWN) {
            state.hasUnknownOp = true;
        }
        if (effState == EffectsState.CONFIRMED) {
            state.hasConfirmedOp = true;
            if ("path_clear".equals(normKind)) state.pathClear += safeConf;
            if ("path_scaffold".equals(normKind)) state.pathScaffold += safeConf;
        }
        appendRecent(state, view);
        state.cachedReceipt = null;
        return opId;
    }

    /** Upgrade the original accepted click, preserving its identity, issue tick and any budget debit. */
    public synchronized void confirmHeldClick(String jobId, String opId, long tick, String detail) {
        JobState state = jobs.get(jobId);
        if (state == null) return;
        for (var op : state.recentOps) {
            if (!op.opId().equals(opId) || !"use_block".equals(op.kind()) || op.effects() != EffectsState.NONE) continue;
            replaceOrAppendRecent(state, new OperationReceiptView(opId, op.stepId(), op.kind(), op.itemId(),
                op.requestedCount(), op.takenCount(), op.putCount(), op.droppedCount(), op.deliveredCount(),
                op.pendingUnknownCount(), op.deficitCount(), EffectsState.CONFIRMED, EvidenceSource.SERVER_DIRECT,
                false, op.issuedAtTick(), tick, detail, op.changedCell()));
            state.hasConfirmedOp = true;
            state.cachedReceipt = null;
            return;
        }
    }

    public String beginDeliveryOp(String jobId, String stepId, String itemId, int requested,
                                  int droppedCount, @Nullable UUID itemEntityUuid, long tick) {
        return beginDeliveryOp(jobId, stepId, itemId, requested, droppedCount, itemEntityUuid, tick, null);
    }

    public synchronized String beginDeliveryOp(
        String jobId,
        String stepId,
        String itemId,
        int requested,
        int droppedCount,
        @Nullable UUID itemEntityUuid,
        long tick,
        @Nullable UUID recipient
    ) {
        String opId = nextOpId();
        String effJobId = jobId == null ? "" : jobId;
        String effStepId = stepId == null ? "" : stepId;
        String normItem = PacketEvidenceBus.normalizeItemId(itemId);
        int safeReq = Math.max(0, requested);
        int safeDropped = Math.max(0, droppedCount);

        EffectsState effects = safeDropped > 0 ? EffectsState.CONFIRMED : EffectsState.NONE;
        EvidenceSource source = safeDropped > 0 ? EvidenceSource.SERVER_DIRECT : EvidenceSource.NONE;
        int deficit = safeReq;
        OperationReceiptView view = new OperationReceiptView(
            opId,
            effStepId,
            "deliver",
            normItem,
            safeReq,
            0,
            0,
            safeDropped,
            0,
            safeDropped,
            deficit,
            effects,
            source,
            false,
            tick,
            tick,
            safeDropped > 0 ? "dropped_for_owner" : "nothing_dropped"
        );

        JobState state = stateFor(effJobId);
        state.droppedCount += safeDropped;
        state.pendingDeliveries += safeDropped;
        state.deficitCount += deficit;
        if (effects == EffectsState.CONFIRMED) {
            state.hasConfirmedOp = true;
        }
        appendRecent(state, view);
        state.cachedReceipt = null;

        if (itemEntityUuid != null && safeDropped > 0) {
            deliveryByEntity.put(itemEntityUuid, new DeliveryRef(
                opId, effJobId, effStepId, normItem, safeReq, safeDropped, recipient, tick
            ));
        }
        return opId;
    }

    public void onOwnerPickedUpDelivery(@Nullable UUID itemEntityUuid, @Nullable String itemId, int count, long tick) {
        onOwnerPickedUpDelivery(itemEntityUuid, itemId, count, tick, null);
    }

    public void onOwnerPickedUpDelivery(@Nullable UUID itemEntityUuid, @Nullable String itemId, int count, long tick,
                                        @Nullable UUID picker) {
        String changedJob = applyPickup(itemEntityUuid, itemId, count, tick, picker);
        // Publish only after releasing the journal lock. Queries acquire control first, then journal.
        if (changedJob != null) deliveryChanged.accept(changedJob, tick);
    }

    @Nullable
    private synchronized String applyPickup(
        @Nullable UUID itemEntityUuid,
        @Nullable String itemId,
        int count,
        long tick,
        @Nullable UUID picker
    ) {
        if (itemEntityUuid == null || count <= 0) {
            return null;
        }
        DeliveryRef ref = deliveryByEntity.get(itemEntityUuid);
        if (ref == null || !java.util.Objects.equals(ref.recipient, picker)) {
            return null;
        }
        if (itemId != null && !itemId.isBlank()) {
            String normItem = PacketEvidenceBus.normalizeItemId(itemId);
            if (!"minecraft:air".equals(normItem) && !normItem.equals(ref.itemId)) {
                return null;
            }
        }
        int remainingCap = Math.max(0, ref.droppedCap - ref.delivered);
        int delta = Math.min(count, remainingCap);
        if (delta <= 0) {
            deliveryByEntity.remove(itemEntityUuid);
            return null;
        }

        int prevDeficit = Math.max(0, ref.requestedCount - ref.delivered);
        ref.delivered += delta;
        int nextDeficit = Math.max(0, ref.requestedCount - ref.delivered);

        JobState state = jobs.get(ref.jobId);
        if (state != null) {
            state.deliveredCount += delta;
            state.pendingDeliveries -= delta;
            state.deficitCount = Math.max(0, state.deficitCount - (prevDeficit - nextDeficit));
            state.deliveredByItem.merge(ref.itemId, delta, Integer::sum);
            state.hasConfirmedOp = true;
            OperationReceiptView updated = new OperationReceiptView(
                ref.opId,
                ref.stepId,
                "deliver",
                ref.itemId,
                ref.requestedCount,
                0,
                0,
                ref.droppedCap,
                ref.delivered,
                ref.droppedCap - ref.delivered,
                nextDeficit,
                EffectsState.CONFIRMED,
                EvidenceSource.SERVER_DIRECT,
                false,
                ref.issuedAtTick,
                tick,
                "owner_picked_up:" + ref.delivered + "/" + ref.requestedCount
            );
            replaceOrAppendRecent(state, updated);
            state.cachedReceipt = null;
        }

        if (ref.delivered >= ref.droppedCap) {
            deliveryByEntity.remove(itemEntityUuid);
        }
        return state == null ? null : ref.jobId;
    }

    public synchronized int getConfirmedDeliveredForJob(String jobId, @Nullable String itemId) {
        if (jobId == null || jobId.isBlank()) {
            return 0;
        }
        JobState state = jobs.get(jobId);
        if (state == null) {
            return 0;
        }
        if (itemId == null || itemId.isBlank()) {
            return state.deliveredCount;
        }
        return state.deliveredByItem.getOrDefault(PacketEvidenceBus.normalizeItemId(itemId), 0);
    }

    public synchronized int getConfirmedDeliveredForOps(String jobId, @Nullable Collection<String> opIds) {
        if (jobId == null || jobId.isBlank() || opIds == null || opIds.isEmpty()) {
            return 0;
        }
        JobState state = jobs.get(jobId);
        if (state == null) {
            return 0;
        }
        Set<String> targetIds = new HashSet<>();
        for (String opId : opIds) {
            if (opId != null && !opId.isBlank()) {
                targetIds.add(opId);
            }
        }
        if (targetIds.isEmpty()) {
            return 0;
        }
        Set<String> counted = new HashSet<>();
        int total = 0;
        for (OperationReceiptView op : state.recentOps) {
            if (targetIds.contains(op.opId()) && counted.add(op.opId())) {
                total += Math.max(0, op.deliveredCount());
            }
        }
        for (DeliveryRef ref : deliveryByEntity.values()) {
            if (jobId.equals(ref.jobId) && targetIds.contains(ref.opId) && counted.add(ref.opId)) {
                total += Math.max(0, ref.delivered);
            }
        }
        return total;
    }

    public synchronized boolean isDeliveryEntityTracked(@Nullable UUID entityUuid) {
        return entityUuid != null && deliveryByEntity.containsKey(entityUuid);
    }

    public synchronized void recordBreakUsed(String jobId, int delta) {
        if (jobId == null || jobId.isBlank() || delta <= 0) {
            return;
        }
        stateFor(jobId).breakBudgetUsed += delta;
    }

    public synchronized void recordPlaceUsed(String jobId, int delta) {
        if (jobId == null || jobId.isBlank() || delta <= 0) {
            return;
        }
        stateFor(jobId).placeBudgetUsed += delta;
    }

    /** Counts survive recent-operation eviction. Unknown writes can spend budget without a confirmed edit. */
    public record BudgetBalance(int remainingBreak, int remainingPlace, int pathClear, int pathScaffold) {}

    public synchronized BudgetBalance budgetBalance(String jobId, int breaks, int places) {
        var state = jobs.get(jobId);
        if (state == null) return new BudgetBalance(Math.max(0, breaks), Math.max(0, places), 0, 0);
        return new BudgetBalance(Math.max(0, breaks - state.breakBudgetUsed), Math.max(0, places - state.placeBudgetUsed),
            state.pathClear, state.pathScaffold);
    }

    public synchronized int getBreakBudgetUsed(String jobId) {
        if (jobId == null || jobId.isBlank()) {
            return 0;
        }
        JobState state = jobs.get(jobId);
        return state == null ? 0 : state.breakBudgetUsed;
    }

    public synchronized int getPlaceBudgetUsed(String jobId) {
        if (jobId == null || jobId.isBlank()) {
            return 0;
        }
        JobState state = jobs.get(jobId);
        return state == null ? 0 : state.placeBudgetUsed;
    }

    public synchronized boolean historyTruncated(String jobId) {
        var state = jobs.get(jobId);
        return state != null && state.historyTruncated;
    }

    public synchronized void recordSupply(String jobId, SupplyProgress supply) {
        var state = stateFor(jobId);
        if (supply.equals(state.supply)) return;
        state.supply = supply;
        state.cachedReceipt = null;
    }

    /** Until the last click, operation quantities contain only settled increments. If the
     * job ends between inputs, account for the unissued remainder once, without another op. */
    public synchronized void interruptTransfer(String jobId) {
        var state = jobs.get(jobId);
        var progress = state == null ? null : state.supply;
        if (progress == null || !"moving".equals(progress.state())) return;
        state.deficitCount += progress.remaining();
        recordSupply(jobId, new SupplyProgress(progress.stepId(), progress.kind(), progress.item(),
            progress.target(), progress.confirmed(), progress.cursorCount() > 0 ? "cursor_pending" : "interrupted",
            progress.concreteItem(), progress.cursorCount()));
    }

    /** Returning a cursor on close is separate from the transfer and from an owner's pickup. */
    public void onCursorReturned(String jobId, String stepId, int count) {
        synchronized (this) {
            var state = jobs.get(jobId);
            var supply = state == null ? null : state.supply;
            if (supply == null || !stepId.equals(supply.stepId()) || count <= 0 || count != supply.cursorCount()) return;
            interruptTransfer(jobId);
            recordSupply(jobId, new SupplyProgress(stepId, supply.kind(), supply.item(), supply.target(),
                supply.confirmed(), "interrupted", supply.concreteItem(), 0, count));
        }
        cursorChanged.accept(jobId);
    }

    public synchronized JobReceiptView buildJobReceipt(String jobId) {
        if (jobId == null || jobId.isBlank()) {
            return EMPTY_RECEIPT;
        }
        JobState state = jobs.get(jobId);
        if (state == null) {
            return EMPTY_RECEIPT;
        }
        if (state.cachedReceipt != null) {
            return state.cachedReceipt;
        }
        EffectsState overallEffects = state.hasUnknownOp ? EffectsState.UNKNOWN
            : state.hasConfirmedOp ? EffectsState.CONFIRMED : EffectsState.NONE;
        EvidenceSource overallSource = state.hasConfirmedOp || state.takenCount > 0 || state.putCount > 0
            ? EvidenceSource.SERVER_DIRECT : EvidenceSource.NONE;
        JobReceiptView built = new JobReceiptView(
            overallEffects,
            overallSource,
            state.takenCount,
            state.putCount,
            state.droppedCount,
            state.deliveredCount,
            state.pendingDeliveries,
            state.deficitCount,
            List.copyOf(state.recentOps), state.supply
        );
        state.cachedReceipt = built;
        return built;
    }

    public synchronized void clearForJob(String jobId) {
        if (jobId == null || jobId.isBlank()) {
            return;
        }
        jobs.remove(jobId);
        deliveryByEntity.entrySet().removeIf(e -> jobId.equals(e.getValue().jobId));
    }

    public synchronized void clearAll() {
        jobs.clear();
        deliveryByEntity.clear();
    }

    private String nextOpId() {
        return "op-" + opSeq.incrementAndGet();
    }

    private JobState stateFor(String jobId) {
        return jobs.computeIfAbsent(jobId, ignored -> new JobState());
    }

    private static void appendRecent(JobState state, OperationReceiptView op) {
        state.recentOps.addLast(op);
        while (state.recentOps.size() > MAX_RECENT_OPS) {
            state.historyTruncated = true;
            state.recentOps.removeFirst();
        }
    }

    private static void replaceOrAppendRecent(JobState state, OperationReceiptView updated) {
        List<OperationReceiptView> snapshot = new ArrayList<>(state.recentOps);
        for (int i = 0; i < snapshot.size(); i++) {
            if (updated.opId().equals(snapshot.get(i).opId())) {
                snapshot.set(i, updated);
                state.recentOps.clear();
                state.recentOps.addAll(snapshot);
                return;
            }
        }
        appendRecent(state, updated);
    }
}
