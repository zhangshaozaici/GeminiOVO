package io.github.zhangshaozaici.geminiovo.control;

import io.github.zhangshaozaici.geminiovo.action.ActionExecutor;
import io.github.zhangshaozaici.geminiovo.action.ActionRegistry;
import io.github.zhangshaozaici.geminiovo.companion.CompanionLifecycle;
import io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer;
import io.github.zhangshaozaici.geminiovo.evidence.OperationJournal;
import io.github.zhangshaozaici.geminiovo.evidence.PacketEvidenceBus;
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto;
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.DecisionTraceView;
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.EffectsState;
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.JobReceiptView;
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.JobStatus;
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PauseReason;
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanBudgetDto;
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanStepDto;
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.TaskMetricsView;
import io.github.zhangshaozaici.geminiovo.planning.ActiveInterleave;
import io.github.zhangshaozaici.geminiovo.planning.ConfirmResult;
import io.github.zhangshaozaici.geminiovo.planning.DetourTickResult;
import io.github.zhangshaozaici.geminiovo.planning.InterleaveContext;
import io.github.zhangshaozaici.geminiovo.planning.InterleaveDecision;
import io.github.zhangshaozaici.geminiovo.planning.InterleaveScheduler;
import io.github.zhangshaozaici.geminiovo.planning.ItemAllocation;
import io.github.zhangshaozaici.geminiovo.planning.ItemMatcher;
import io.github.zhangshaozaici.geminiovo.planning.OpportunisticCoordinator;
import io.github.zhangshaozaici.geminiovo.planning.OpportunisticProposal;
import io.github.zhangshaozaici.geminiovo.planning.PlanDecision;
import io.github.zhangshaozaici.geminiovo.planning.PlanEngine;
import io.github.zhangshaozaici.geminiovo.planning.PlanModifyResult;
import io.github.zhangshaozaici.geminiovo.planning.PlanState;
import io.github.zhangshaozaici.geminiovo.planning.PlanTickInput;
import io.github.zhangshaozaici.geminiovo.planning.PlanTickOutput;
import io.github.zhangshaozaici.geminiovo.planning.ProposalKey;
import io.github.zhangshaozaici.geminiovo.planning.ProposalOutcomeCode;
import io.github.zhangshaozaici.geminiovo.planning.QueuedJobCandidate;
import io.github.zhangshaozaici.geminiovo.planning.ReservationLedger;
import io.github.zhangshaozaici.geminiovo.planning.StepExecutionStatus;
import net.minecraft.world.inventory.AbstractFurnaceMenu;
import net.minecraft.world.item.ItemStack;
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy;
import io.github.zhangshaozaici.geminiovo.protection.OwnerRegistry;
import io.github.zhangshaozaici.geminiovo.storage.CompanionStore;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.server.level.ServerPlayer;

import javax.annotation.Nullable;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Deque;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.atomic.AtomicLong;

/**
 * Single authoritative execution controller bridging Kotlin PlanEngine and Java ActionExecutor.
 *
 * Guarantees:
 * - Only one plan controls the companion at a time; normal new plans queue FIFO instead of overwriting.
 * - Explicit priority="preempt" safely yields the active job and auto-resumes it afterward without resetting budget.
 * - Owner stop revokes execution authority immediately, drains queued/preempted/paused-waiting jobs to dormant todos,
 *   retains in-flight operations for late receipts, and increments stopGeneration.
 * - Stop lock can ONLY be cleared by an explicit in-game confirmation from the currently bound owner
 *   AFTER this stop (ADR 0012); MCP self-attestation is rejected.
 * - Request deduplication survives terminal-job history eviction via bounded RequestDedupIndex.
 * - Normal failure does not block independent queued tasks; unknown effects only allow unrelated jobs,
 *   and resumable paused jobs auto-resume when late packets confirm their effects.
 */
public final class ActionControl {
    private static final int MAX_RETAINED_TERMINAL_JOBS = 256;
    private static final int MAX_STOPPED_TODO_IDS = 256;

    public interface EventPublisher {
        void publish(String type, Map<String, Object> fields);
    }

    public static final int MAX_BLOCKING_OPS = UnresolvedDependencyGuard.MAX_BLOCKING_OP_IDS;
    public static final String QUEUED_REASON_BUSY = "busy";
    public static final String QUEUED_REASON_BLOCKED_UNRESOLVED = "blocked_by_unresolved";
    public static final String QUEUED_REASON_DEFERRED_PREEMPT = "deferred_preempt";
    public static final String NEXT_ACTION_WAIT_EVIDENCE = "wait_for_evidence";
    public static final String NEXT_ACTION_WAIT_TURN = "wait_for_turn";

    public record QueueStatusSummary(
        @Nullable String queuedReason,
        List<String> blockingOps,
        @Nullable String nextAction
    ) {
        public static final QueueStatusSummary NONE = new QueueStatusSummary(null, List.of(), null);

        public QueueStatusSummary {
            blockingOps = UnresolvedDependencyGuard.boundOpIds(blockingOps);
        }
    }

    public static final class JobEntry {
        public final String jobId;
        public final String requestId;
        public final String canonicalParamsHash;
        public final long submittedAtMs;
        public final String journeyId;
        public final long submittedStopGeneration;
        public final Map<String, Map<String, String>> confirmedStepOutputs = new LinkedHashMap<>();
        public final Set<String> registeredProposalIds = new HashSet<>();
        public final Set<ProposalKey> handledApprovedProposals = new HashSet<>();
        @Nullable public OpportunisticProposal pendingApprovedDetour = null;
        @Nullable public String activeDetourProposalId = null;
        public int activeDetourMainTailSize = -1;
        public boolean detourStripPending = false;
        public long settledAtMs = -1L;
        public long stoppedAtTick = -1L;
        public int pathClearBlocksUsed = 0;
        public int modelWakeups = 1;
        public int mcpRoundtrips = 1;
        public PlanState state;
        @Nullable public String queuedReason = null;
        public List<String> blockingOps = List.of();
        @Nullable public String nextAction = null;
        @Nullable private ActionExecutor.ReceiptContinuation suspendedReceipt;

        public QueueStatusSummary queueStatusSummary() {
            if (queuedReason == null && blockingOps.isEmpty() && nextAction == null) {
                return QueueStatusSummary.NONE;
            }
            return new QueueStatusSummary(queuedReason, blockingOps, nextAction);
        }

        public JobEntry(String jobId, String requestId, String canonicalParamsHash, long submittedAtMs, PlanState state) {
            this(jobId, requestId, canonicalParamsHash, submittedAtMs, state, 0L);
        }

        public JobEntry(
            String jobId,
            String requestId,
            String canonicalParamsHash,
            long submittedAtMs,
            PlanState state,
            long submittedStopGeneration
        ) {
            this.jobId = jobId;
            this.requestId = requestId;
            this.canonicalParamsHash = canonicalParamsHash;
            this.submittedAtMs = submittedAtMs;
            this.journeyId = jobId;
            this.submittedStopGeneration = submittedStopGeneration;
            this.state = state;
        }
    }

    public record SubmitOutcome(
        boolean ok,
        String errorCode,
        String message,
        String jobId,
        String requestId,
        boolean deduplicated,
        int planRev,
        JobStatus status,
        @Nullable String queuedReason,
        List<String> blockingOps,
        @Nullable String nextAction
    ) {
        public SubmitOutcome(
            boolean ok,
            String errorCode,
            String message,
            String jobId,
            String requestId,
            boolean deduplicated,
            int planRev,
            JobStatus status
        ) {
            this(ok, errorCode, message, jobId, requestId, deduplicated, planRev, status, null, List.of(), null);
        }

        public SubmitOutcome(
            boolean ok,
            String errorCode,
            String message,
            String jobId,
            String requestId,
            boolean deduplicated,
            int planRev,
            JobStatus status,
            @Nullable QueueStatusSummary queueStatus
        ) {
            this(
                ok, errorCode, message, jobId, requestId, deduplicated, planRev, status,
                queueStatus == null ? null : queueStatus.queuedReason(),
                queueStatus == null ? List.of() : queueStatus.blockingOps(),
                queueStatus == null ? null : queueStatus.nextAction()
            );
        }
    }

    public record StopOutcome(
        boolean stopped,
        long stopGeneration,
        long stopTick,
        double stopLatencyMs,
        String invalidatedJobId,
        List<String> inFlightOperations
    ) {}

    public record ResumeOutcome(boolean ok, String errorCode, String message, boolean stopped) {}

    public record ModifyOutcome(
        boolean ok,
        String errorCode,
        String message,
        String jobId,
        int planRev,
        int preservedCompletedSteps
    ) {}

    public record JobQuerySnapshot(
        String jobId,
        String requestId,
        String worldId,
        int planRev,
        JobStatus status,
        @Nullable PauseReason pauseReason,
        String detail,
        JobReceiptView receipt,
        DecisionTraceView decisionTrace,
        TaskMetricsView metrics,
        @Nullable String queuedReason,
        List<String> blockingOps,
        @Nullable String nextAction
    ) {
        public JobQuerySnapshot(
            String jobId,
            String requestId,
            String worldId,
            int planRev,
            JobStatus status,
            @Nullable PauseReason pauseReason,
            String detail,
            JobReceiptView receipt,
            DecisionTraceView decisionTrace,
            TaskMetricsView metrics
        ) {
            this(jobId, requestId, worldId, planRev, status, pauseReason, detail, receipt, decisionTrace, metrics,
                null, List.of(), null);
        }

        public JobQuerySnapshot(
            String jobId,
            String requestId,
            String worldId,
            int planRev,
            JobStatus status,
            @Nullable PauseReason pauseReason,
            String detail,
            JobReceiptView receipt,
            DecisionTraceView decisionTrace,
            TaskMetricsView metrics,
            @Nullable QueueStatusSummary queueStatus
        ) {
            this(
                jobId, requestId, worldId, planRev, status, pauseReason, detail, receipt, decisionTrace, metrics,
                queueStatus == null ? null : queueStatus.queuedReason(),
                queueStatus == null ? List.of() : queueStatus.blockingOps(),
                queueStatus == null ? null : queueStatus.nextAction()
            );
        }
    }

    private final OwnerRegistry ownerRegistry;
    private final AccessPolicy accessPolicy;
    private final OperationJournal journal;
    private final ActionExecutor executor;
    private final EventPublisher eventPublisher;
    private final RequestDedupIndex dedupIndex;
    private final ReservationLedger reservationLedger = new ReservationLedger();
    private final OpportunisticCoordinator opportunisticCoordinator = new OpportunisticCoordinator();
    private final List<Runnable> stateChangeListeners = new CopyOnWriteArrayList<>();

    private final String sessionToken = UUID.randomUUID().toString().substring(0, 8);
    private final AtomicLong jobSeq = new AtomicLong(1);
    private final Map<String, JobEntry> jobsById = new LinkedHashMap<>();
    private final Map<String, JobEntry> jobsByRequestId = new LinkedHashMap<>();
    private final Deque<String> queuedJobIds = new ArrayDeque<>();
    private final Deque<String> preemptedJobIds = new ArrayDeque<>();
    private final Deque<String> pausedWaitingJobIds = new ArrayDeque<>();
    private final List<String> stoppedTodoJobIds = new ArrayList<>();
    private final Map<String, CompanionStore.StoppedTodoRecord> persistedTodosByJobId = new LinkedHashMap<>();
    private final Set<String> completedJobIds = new HashSet<>();
    private final Set<String> pendingWakeEventTags = new HashSet<>();

    @Nullable private PacketEvidenceBus evidenceBus = null;
    @Nullable private ActiveInterleave activeInterleave = null;
    public static final class InventorySnapshotCache {
        public record CachedSnapshot(
            Map<String, Integer> counts,
            Map<String, Set<String>> tags,
            int timesChanged,
            long fingerprint
        ) {}

        @Nullable private UUID companionUuid = null;
        @Nullable private CachedSnapshot cached = null;
        private long buildCount = 0L;
        private long hitCount = 0L;

        public void clear() {
            companionUuid = null;
            cached = null;
        }

        public long getBuildCount() { return buildCount; }
        public long getHitCount() { return hitCount; }

        public CachedSnapshot getOrBuild(@Nullable CompanionPlayer companion) {
            if (companion == null) {
                return new CachedSnapshot(Map.of(), Map.of(), -1, 0L);
            }
            UUID uuid = companion.getUUID();
            var inv = companion.getInventory();
            int timesChanged = inv.getTimesChanged();
            long fp = computeFingerprint(inv.items, inv.offhand);
            if (cached != null
                && Objects.equals(companionUuid, uuid)
                && cached.timesChanged() == timesChanged
                && cached.fingerprint() == fp) {
                hitCount++;
                return cached;
            }
            Map<String, Integer> counts = new HashMap<>();
            Map<String, Set<String>> tags = new HashMap<>();
            scanStacks(inv.items, counts, tags);
            scanStacks(inv.offhand, counts, tags);
            cached = new CachedSnapshot(Map.copyOf(counts), Map.copyOf(tags), timesChanged, fp);
            companionUuid = uuid;
            buildCount++;
            return cached;
        }

        private static long computeFingerprint(List<ItemStack> main, List<ItemStack> offhand) {
            long h = 1125899906842597L;
            for (ItemStack st : main) {
                h = mixStack(h, st);
            }
            h = 31L * h + 17L;
            for (ItemStack st : offhand) {
                h = mixStack(h, st);
            }
            return h;
        }

        private static long mixStack(long h, @Nullable ItemStack st) {
            if (st == null || st.isEmpty()) {
                return 31L * h;
            }
            h = 31L * h + System.identityHashCode(st.getItem());
            h = 31L * h + st.getCount();
            h = 31L * h + st.getDamageValue();
            h = 31L * h + (st.hasTag() ? 1 : 0);
            return h;
        }

        private static void scanStacks(
            List<ItemStack> stacks,
            Map<String, Integer> counts,
            Map<String, Set<String>> tags
        ) {
            for (ItemStack st : stacks) {
                if (st == null || st.isEmpty()) continue;
                String itemId = io.github.zhangshaozaici.geminiovo.evidence.PacketEvidenceBus.itemIdOf(st);
                counts.merge(itemId, st.getCount(), Integer::sum);
                if (!tags.containsKey(itemId)) {
                    Set<String> t = new HashSet<>();
                    st.getTags().forEach(tk -> t.add(tk.location().toString()));
                    tags.put(itemId, Set.copyOf(t));
                }
            }
        }
    }

    private final InventorySnapshotCache inventorySnapshotCache = new InventorySnapshotCache();
    @Nullable private Map<String, Integer> lastObservedInventoryCounts = null;
    private Map<Integer, Integer> lastObservedMenuData = Map.of();
    private long lastObservedMenuGen = -1L;
    private String activeJobId = null;
    private boolean stopped = false;
    private long stopGeneration = 0L;
    private String stopReason = "";
    private long lastStopTick = -1L;
    private double lastStopLatencyMs = 0.0;
    private long lastStopLatencyTicks = 0L;
    private long lastCompletedTaskDurationMs = 0L;
    private StepExecutionStatus lastExecStatus = StepExecutionStatus.IDLE;
    private String lastExecDetail = "";
    private String lastExecOpId = null;

    public ActionControl(
        OwnerRegistry ownerRegistry,
        AccessPolicy accessPolicy,
        OperationJournal journal,
        ActionExecutor executor,
        EventPublisher eventPublisher
    ) {
        this(ownerRegistry, accessPolicy, journal, executor, eventPublisher, RequestDedupIndex.DEFAULT_MAX_ENTRIES);
    }

    public ActionControl(
        OwnerRegistry ownerRegistry,
        AccessPolicy accessPolicy,
        OperationJournal journal,
        ActionExecutor executor,
        EventPublisher eventPublisher,
        int maxDedupEntries
    ) {
        this.ownerRegistry = ownerRegistry;
        this.accessPolicy = accessPolicy;
        this.journal = journal;
        this.executor = executor;
        this.eventPublisher = eventPublisher;
        this.dedupIndex = new RequestDedupIndex(maxDedupEntries);
        this.executor.setBudgetSupplier(
            () -> remainingBreakBudgetForActive(),
            () -> remainingPlaceBudgetForActive()
        );
        this.executor.setReservationLedger(this.reservationLedger);
    }

    private synchronized int remainingBreakBudgetForActive() {
        if (activeJobId == null) return 0;
        JobEntry entry = jobsById.get(activeJobId);
        if (entry == null) return 0;
        return Math.max(0, entry.state.getBudget().breakBudget() - journal.countBreakBudgetUsed(activeJobId) - entry.pathClearBlocksUsed);
    }

    private synchronized int remainingPlaceBudgetForActive() {
        if (activeJobId == null) return 0;
        JobEntry entry = jobsById.get(activeJobId);
        if (entry == null) return 0;
        return Math.max(0, entry.state.getBudget().placeBudget() - journal.countPlaceBudgetUsed(activeJobId));
    }

    public void setEvidenceBus(@Nullable PacketEvidenceBus evidenceBus) {
        this.evidenceBus = evidenceBus;
        executor.setRuntimeContext(evidenceBus, this::isStopped);
    }

    public OpportunisticCoordinator getOpportunisticCoordinator() {
        return opportunisticCoordinator;
    }

    public synchronized boolean hasInFlightWriteStep() {
        return executor.hasInFlightWriteStep();
    }

    public synchronized void publishWakeEventTag(String tag) {
        if (tag != null && !tag.isBlank()) {
            pendingWakeEventTags.add(tag.trim());
        }
    }

    public synchronized void onOwnerDisconnected() {
        opportunisticCoordinator.clearOnlineOnlyTodos();
    }

    @Nullable
    public synchronized String getJourneyIdForJob(@Nullable String jobId) {
        if (jobId == null) return null;
        JobEntry e = jobsById.get(jobId);
        return e != null ? e.journeyId : null;
    }

    @Nullable
    private JobEntry findJobByJourneyId(@Nullable String journeyId) {
        if (journeyId == null || journeyId.isBlank()) return null;
        JobEntry direct = jobsById.get(journeyId);
        if (direct != null) return direct;
        for (JobEntry e : jobsById.values()) {
            if (journeyId.equals(e.journeyId)) {
                return e;
            }
        }
        return null;
    }

    public synchronized ConfirmResult handleOpportunisticReply(
        String proposalId,
        String senderUuid,
        String worldId,
        boolean approve,
        long currentTick
    ) {
        String boundOwner = ownerRegistry.getOwnerUuid() != null ? ownerRegistry.getOwnerUuid().toString() : null;
        if (boundOwner != null && proposalId != null && !proposalId.isBlank()) {
            OpportunisticProposal pending = opportunisticCoordinator.getPendingProposal(boundOwner);
            if (pending != null && pending.getKey().getProposalId().equals(proposalId.trim())) {
                JobEntry target = findJobByJourneyId(pending.getJourneyId());
                if (target == null
                    || target.state.getStatus().isTerminal()
                    || target.state.getStatus() == JobStatus.BLOCKED
                    || !target.state.getWorldId().equals(worldId)) {
                    opportunisticCoordinator.endJourney(pending.getJourneyId());
                }
            }
        }
        var res = opportunisticCoordinator.handleOwnerReply(
            proposalId, senderUuid, worldId, boundOwner, approve, currentTick, stopped, stopGeneration
        );
        Map<String, Object> fields = new LinkedHashMap<>();
        fields.put("proposal_id", proposalId);
        fields.put("sender_uuid", senderUuid);
        fields.put("approve", approve);
        fields.put("ok", res.getOk());
        fields.put("code", res.getCode().name());
        fields.put("detail", res.getDetail());
        if (res.getOnlineOnlyTodo() != null) {
            fields.put("saved_online_only_todo", true);
        }
        if (res.getOk() && approve && res.getCode() == ProposalOutcomeCode.OK && res.getProposal() != null) {
            OpportunisticProposal proposal = res.getProposal();
            String rejectedReason = null;
            JobEntry target = findJobByJourneyId(proposal.getJourneyId());
            if (boundOwner == null || !boundOwner.equals(proposal.getKey().getOwnerUuid())) {
                rejectedReason = "bound_owner_mismatch";
            } else if (!proposal.getKey().getWorldId().equals(worldId)) {
                rejectedReason = "world_mismatch";
            } else if (proposal.getStopGeneration() != stopGeneration) {
                rejectedReason = "stop_generation_mismatch";
            } else if (target == null
                || target.state.getStatus().isTerminal()
                || target.state.getStatus() == JobStatus.BLOCKED
                || !target.state.getWorldId().equals(worldId)) {
                rejectedReason = "journey_not_active";
            } else {
                String validationErr = PlanEngine.validateSteps(proposal.getSteps());
                if (validationErr != null) {
                    rejectedReason = "invalid_steps:" + validationErr;
                } else {
                    UnresolvedDependencyGuard.GuardResult guard = UnresolvedDependencyGuard.checkSteps(
                        proposal.getSteps(), target.jobId, null, accessPolicy, null,
                        executor.getOpenContainerPos(), journal.getAllUnresolvedFootprints(),
                        UnresolvedDependencyGuard.CheckMode.STATIC_PLAN, false
                    );
                    if (!guard.allowed()) {
                        rejectedReason = "unresolved_conflict:" + guard.reason();
                    } else if (!target.handledApprovedProposals.add(proposal.getKey())) {
                        rejectedReason = "duplicate_approval";
                    } else {
                        target.pendingApprovedDetour = proposal;
                        fields.put("detour_enqueued", true);
                    }
                }
            }
            if (rejectedReason != null) {
                opportunisticCoordinator.finishActiveDetour(proposal.getJourneyId());
                fields.put("detour_enqueued", false);
                fields.put("detour_rejected_reason", rejectedReason);
            }
        }
        eventPublisher.publish("opportunistic_reply", fields);
        return res;
    }

    public ReservationLedger getReservationLedger() {
        return reservationLedger;
    }

    public void addStateChangeListener(Runnable listener) {
        if (listener != null) {
            stateChangeListeners.add(listener);
        }
    }

    private void notifyStateChanged() {
        for (Runnable listener : stateChangeListeners) {
            listener.run();
        }
    }

    private void syncDedup(JobEntry entry) {
        dedupIndex.updateStatus(entry.requestId, entry.state.getPlanRev(), entry.state.getStatus());
    }

    public synchronized boolean isStopped() {
        return stopped;
    }

    public synchronized long getStopGeneration() {
        return stopGeneration;
    }

    public synchronized String getStopReason() {
        return stopReason;
    }

    public synchronized double getLastStopLatencyMs() {
        return lastStopLatencyMs;
    }

    public synchronized long getLastStopLatencyTicks() {
        return lastStopLatencyTicks;
    }

    public synchronized long getLastOrActiveTaskDurationMs() {
        if (activeJobId != null) {
            JobEntry active = jobsById.get(activeJobId);
            if (active != null && !active.state.getStatus().isSettled()) {
                return Math.max(1L, System.currentTimeMillis() - active.submittedAtMs);
            }
        }
        return lastCompletedTaskDurationMs;
    }

    @Nullable
    public synchronized String getActiveJobId() {
        if (activeJobId == null) return null;
        JobEntry entry = jobsById.get(activeJobId);
        if (entry == null || entry.state.getStatus().isSettled()) {
            return null;
        }
        return activeJobId;
    }

    public synchronized boolean isExplicitEatActive() {
        if (activeJobId == null) return false;
        JobEntry entry = jobsById.get(activeJobId);
        if (entry == null || entry.state.getStatus().isSettled()) {
            return false;
        }
        int idx = entry.state.getStepIndex();
        var steps = entry.state.getSteps();
        return idx >= 0 && idx < steps.size() && "eat".equals(steps.get(idx).type());
    }

    public synchronized List<String> listQueuedJobIds() {
        return List.copyOf(queuedJobIds);
    }

    public synchronized List<String> listPausedWaitingJobIds() {
        return List.copyOf(pausedWaitingJobIds);
    }

    public synchronized List<String> listStoppedTodoJobIds() {
        return List.copyOf(stoppedTodoJobIds);
    }

    public void restorePersistedState(
        boolean stopped,
        long stopGeneration,
        @Nullable String stopReason,
        List<CompanionStore.StoppedTodoRecord> todos
    ) {
        synchronized (this) {
            this.stopped = stopped;
            this.stopGeneration = Math.max(0L, stopGeneration);
            this.stopReason = stopReason == null ? "" : stopReason;
            this.activeJobId = null;
            this.queuedJobIds.clear();
            this.preemptedJobIds.clear();
            this.pausedWaitingJobIds.clear();
            this.stoppedTodoJobIds.clear();
            this.persistedTodosByJobId.clear();
            this.lastExecStatus = StepExecutionStatus.IDLE;
            this.lastExecDetail = "";
            this.lastExecOpId = null;
            if (todos != null) {
                for (CompanionStore.StoppedTodoRecord todo : todos) {
                    if (todo == null || todo.jobId() == null || todo.jobId().isBlank()) continue;
                    if (!persistedTodosByJobId.containsKey(todo.jobId())) {
                        stoppedTodoJobIds.add(todo.jobId());
                        persistedTodosByJobId.put(todo.jobId(), todo);
                    }
                }
            }
            while (stoppedTodoJobIds.size() > MAX_STOPPED_TODO_IDS) {
                String dropped = stoppedTodoJobIds.remove(0);
                persistedTodosByJobId.remove(dropped);
            }
        }
    }

    public synchronized List<CompanionStore.StoppedTodoRecord> exportStoppedTodos() {
        List<CompanionStore.StoppedTodoRecord> out = new ArrayList<>();
        for (String id : stoppedTodoJobIds) {
            JobEntry entry = jobsById.get(id);
            if (entry != null) {
                JobReceiptView receipt = journal.buildJobReceipt(entry.jobId);
                out.add(new CompanionStore.StoppedTodoRecord(
                    entry.jobId,
                    entry.requestId,
                    entry.state.getGoal(),
                    entry.state.getCompletedSteps(),
                    entry.state.getSteps().size(),
                    receipt.takenCount(),
                    receipt.putCount(),
                    receipt.droppedCount(),
                    receipt.deliveredCount(),
                    receipt.pendingUnknownCount(),
                    receipt.deficitCount(),
                    entry.stoppedAtTick >= 0L ? entry.stoppedAtTick : lastStopTick
                ));
            } else {
                CompanionStore.StoppedTodoRecord persisted = persistedTodosByJobId.get(id);
                if (persisted != null) {
                    out.add(persisted);
                }
            }
        }
        return List.copyOf(out);
    }

    private enum TransitionKind {
        COMPLETE,
        YIELD,
        CANCEL_OR_INVALIDATE
    }

    private void cleanupStepTransition(TransitionKind kind, @Nullable CompanionPlayer companion) {
        switch (kind) {
            case COMPLETE -> {
                if (executor.hasActiveStep()) {
                    executor.clearStep(companion);
                } else if (companion != null) {
                    companion.releaseAutonomousMovement();
                }
            }
            case YIELD -> {
                executor.clearStep(companion);
                if (companion != null) {
                    companion.releaseAutonomousMovement();
                }
            }
            case CANCEL_OR_INVALIDATE -> {
                executor.clearStep(companion);
                if (companion != null) {
                    companion.stopAllAutonomousInput();
                }
            }
        }
    }

    private boolean isContainerAccessAllowedForStep(@Nullable PlanStepDto step, @Nullable ServerLevel level) {
        if (step == null) {
            return true;
        }
        if ("open_container".equals(step.type()) || "transfer_item".equals(step.type()) || "smelt".equals(step.type())) {
            BlockPosDto pos = step.targetPos() != null ? step.targetPos() : executor.getOpenContainerPos();
            if (pos != null) {
                return accessPolicy.checkContainerAccess(level, pos) == AccessPolicy.ContainerAccess.ALLOWED;
            }
        }
        return true;
    }

    private boolean isEligibleBoundedHandoff(
        JobEntry entry,
        PlanState curState,
        StepExecutionStatus effectiveExecStatus,
        boolean exclusiveSlotConsumedThisTick,
        boolean preemptionPending,
        String worldId,
        @Nullable CompanionPlayer companion,
        JobReceiptView latestReceipt,
        @Nullable String activeProposalId
    ) {
        if (exclusiveSlotConsumedThisTick || preemptionPending || stopped) return false;
        if (companion == null || !companion.isAlive() || companion.isRemoved()) return false;
        if (!curState.getWorldId().equals(worldId)) return false;
        if (!curState.getStepStarted() || effectiveExecStatus != StepExecutionStatus.SUCCEEDED) return false;
        if (entry.suspendedReceipt != null) return false;
        if (activeProposalId != null && !activeProposalId.isBlank()) return false;
        if (curState.getPendingProposalId() != null && !curState.getPendingProposalId().isBlank()) return false;
        if (curState.getResumableOnReceiptConfirmation() || curState.getAwaitingOpId() != null || curState.getAwaitingStepIndex() >= 0) {
            return false;
        }
        if (companion.containerMenu != null && companion.containerMenu.getCarried() != null && !companion.containerMenu.getCarried().isEmpty()) {
            return false;
        }
        if (latestReceipt.effects() == EffectsState.UNKNOWN || latestReceipt.pendingUnknownCount() > 0) return false;
        if (executor.hasActiveStep() || executor.hasInFlightWriteStep()) return false;
        if (journal.hasUnsettledActiveOpForJob(entry.jobId)) return false;
        int curIdx = curState.getStepIndex();
        int nextIdx = curIdx + 1;
        if (curIdx < 0 || nextIdx >= curState.getSteps().size()) return false;
        PlanStepDto completedStep = curState.getSteps().get(curIdx);
        PlanStepDto nextStep = curState.getSteps().get(nextIdx);
        if (!"look_at".equals(completedStep.type()) || !"look_at".equals(nextStep.type())) return false;
        if (nextStep.fromStepRef() != null && !nextStep.fromStepRef().isBlank()) return false;
        if (nextStep.targetPos() == null) return false;
        ActionRegistry.ActionSpec completedSpec = ActionRegistry.get(completedStep.type());
        ActionRegistry.ActionSpec nextSpec = ActionRegistry.get(nextStep.type());
        return completedSpec != null && nextSpec != null
            && !completedSpec.mutatesAnyWrite() && !completedSpec.requiresBreakBudget() && !completedSpec.requiresPlaceBudget()
            && !nextSpec.mutatesAnyWrite() && !nextSpec.requiresBreakBudget() && !nextSpec.requiresPlaceBudget();
    }

    private void pauseBlockedDispatch(
        JobEntry entry,
        PlanState curState,
        PlanState postTickState,
        boolean isBoundedHandoffDispatch,
        JobStatus status,
        PauseReason pauseReason,
        String detail,
        boolean resumable,
        String rule,
        @Nullable CompanionPlayer companion,
        long currentTick,
        @Nullable ServerLevel level
    ) {
        PlanState baseState = isBoundedHandoffDispatch ? postTickState : curState;
        int adjustedActions = isBoundedHandoffDispatch
            ? Math.max(0, postTickState.getExecutedActionCount() - 1)
            : curState.getExecutedActionCount();
        int nextTicks = isBoundedHandoffDispatch
            ? postTickState.getTicksElapsed()
            : curState.getTicksElapsed() + 1;
        entry.state = baseState.recordDecision(
            status,
            pauseReason,
            detail,
            baseState.getStepIndex(),
            baseState.getCompletedSteps(),
            adjustedActions,
            nextTicks,
            false,
            -1L,
            baseState.getSteps(),
            baseState.getLoopIterations(),
            resumable,
            null,
            -1,
            rule
        );
        syncDedup(entry);
        entry.settledAtMs = System.currentTimeMillis();
        if (resumable && status == JobStatus.PAUSED) {
            if (!pausedWaitingJobIds.contains(entry.jobId)) {
                pausedWaitingJobIds.addLast(entry.jobId);
            }
        } else {
            reservationLedger.release(entry.jobId);
        }
        String eventType = status == JobStatus.BLOCKED ? "plan_blocked" : "plan_paused";
        Map<String, Object> ev = new LinkedHashMap<>();
        ev.put("job_id", entry.jobId);
        ev.put("status", entry.state.getStatus().wire());
        ev.put("pause_reason", pauseReason.wire());
        ev.put("detail", entry.state.getDetail());
        ev.put("resumable", resumable && status == JobStatus.PAUSED);
        ev.put("terminal", status.isTerminal());
        eventPublisher.publish(eventType, ev);
        releaseActiveJobOrReturnFromInterleave(entry, companion, "interleaved_dispatch_blocked", currentTick, level);
    }

    private void releaseActiveJobOrReturnFromInterleave(
        JobEntry entry,
        @Nullable CompanionPlayer companion,
        String reason,
        long currentTick,
        @Nullable ServerLevel level
    ) {
        if (activeInterleave != null && entry.jobId.equals(activeInterleave.getInterleavedJobId())) {
            JobEntry primaryEntry = jobsById.get(activeInterleave.getPrimaryJobId());
            if (primaryEntry != null && !stopped) {
                returnFromInterleave(primaryEntry, entry, companion, reason, currentTick, level);
            } else {
                InterleaveScheduler.releaseInterleavedReservations(activeInterleave, reservationLedger);
                activeInterleave = null;
                activeJobId = null;
            }
        } else {
            activeJobId = null;
        }
    }

    public void clearForArenaReset(@Nullable CompanionPlayer companion) {
        synchronized (this) {
            executor.clearStep(companion);
            executor.closeOpenContainer(companion);
            if (activeInterleave != null) {
                InterleaveScheduler.releaseInterleavedReservations(activeInterleave, reservationLedger);
                activeInterleave = null;
            }
            activeJobId = null;
            queuedJobIds.clear();
            preemptedJobIds.clear();
            pausedWaitingJobIds.clear();
            stoppedTodoJobIds.clear();
            persistedTodosByJobId.clear();
            completedJobIds.clear();
            pendingWakeEventTags.clear();
            inventorySnapshotCache.clear();
            lastObservedInventoryCounts = null;
            lastObservedMenuData = Map.of();
            lastObservedMenuGen = -1L;
            opportunisticCoordinator.clearOnlineOnlyTodos();
            for (JobEntry j : jobsById.values()) {
                reservationLedger.release(j.jobId);
                clearJobVolatileState(j);
            }
            lastExecStatus = StepExecutionStatus.IDLE;
            lastExecDetail = "";
            lastExecOpId = null;
        }
        notifyStateChanged();
    }

    public SubmitOutcome submitPlan(
        String worldId,
        String requestId,
        String goal,
        PlanBudgetDto budget,
        List<PlanStepDto> steps,
        boolean companionPresent
    ) {
        return submitPlan(worldId, requestId, goal, budget, steps, companionPresent, "normal", null, null);
    }

    public SubmitOutcome submitPlan(
        String worldId,
        String requestId,
        String goal,
        PlanBudgetDto budget,
        List<PlanStepDto> steps,
        boolean companionPresent,
        @Nullable String priority
    ) {
        return submitPlan(worldId, requestId, goal, budget, steps, companionPresent, priority, null, null);
    }

    public SubmitOutcome submitPlan(
        String worldId,
        String requestId,
        String goal,
        PlanBudgetDto budget,
        List<PlanStepDto> steps,
        boolean companionPresent,
        @Nullable String priority,
        @Nullable CompanionPlayer companion
    ) {
        return submitPlan(worldId, requestId, goal, budget, steps, companionPresent, priority, companion, null);
    }

    public SubmitOutcome submitPlan(
        String worldId,
        String requestId,
        String goal,
        PlanBudgetDto budget,
        List<PlanStepDto> steps,
        boolean companionPresent,
        @Nullable String priority,
        @Nullable CompanionPlayer companion,
        @Nullable ServerLevel level
    ) {
        synchronized (this) {
            if (requestId == null || requestId.isBlank()) {
                return new SubmitOutcome(false, "INVALID_PARAMS", "request_id is required", null, null, false, 0, null);
            }
            if (steps == null) {
                return new SubmitOutcome(false, "INVALID_PARAMS", "Plan must contain at least one step", null, requestId, false, 0, null);
            }
            String validationErr = PlanEngine.validateSteps(steps);
            if (validationErr != null) {
                return new SubmitOutcome(false, "INVALID_PARAMS", validationErr, null, requestId, false, 0, null);
            }

            final String normPriority;
            try {
                normPriority = RequestDedupIndex.normalizeAndValidatePriority(priority);
            } catch (IllegalArgumentException e) {
                return new SubmitOutcome(false, "INVALID_PARAMS", e.getMessage(), null, requestId, false, 0, null);
            }

            String effectiveGoal = goal == null ? "" : goal;
            PlanBudgetDto effectiveBudget = budget == null ? PlanBudgetDto.defaults() : budget;
            String budgetErr = validateCompositeBudget(steps, effectiveBudget);
            if (budgetErr != null) {
                return new SubmitOutcome(false, "INVALID_PARAMS", budgetErr, null, requestId, false, 0, null);
            }
            String paramHash = RequestDedupIndex.computeCanonicalHash(
                worldId, normPriority, effectiveGoal, effectiveBudget, steps
            );

            // Idempotency check BEFORE stop lock/world ready/capacity so re-querying an accepted request works deterministically
            RequestDedupIndex.LookupResult dup = dedupIndex.lookup(requestId, paramHash);
            if (dup.conflict()) {
                return new SubmitOutcome(false, "REQUEST_CONFLICT",
                    "request_id '" + requestId + "' already exists with different parameters",
                    dup.jobId(), requestId, false, dup.lastPlanRev(), dup.lastStatus());
            }
            if (dup.found()) {
                JobEntry live = jobsById.get(dup.jobId());
                if (live != null) {
                    live.mcpRoundtrips++;
                    return new SubmitOutcome(true, null, "deduplicated",
                        dup.jobId(), requestId, true, live.state.getPlanRev(), live.state.getStatus(), live.queueStatusSummary());
                }
                return new SubmitOutcome(true, null, "deduplicated",
                    dup.jobId(), requestId, true, dup.lastPlanRev(), dup.lastStatus());
            }

            if (stopped) {
                return new SubmitOutcome(false, "STOP_LOCKED",
                    "Companion is stop-locked; bound owner must explicitly unlock in game first",
                    null, requestId, false, 0, null);
            }
            if (!companionPresent) {
                return new SubmitOutcome(false, "WORLD_NOT_READY",
                    "Companion has not joined this world yet",
                    null, requestId, false, 0, null);
            }
            if (!dedupIndex.canAcceptNew(requestId)) {
                return new SubmitOutcome(false, "DEDUP_CAPACITY_EXCEEDED",
                    "Request deduplication index is full; refusing to accept new request without risking duplicate execution",
                    null, requestId, false, 0, null);
            }

            String jobId = "job-" + sessionToken + "-" + jobSeq.getAndIncrement();
            PlanState initial = PlanState.createInitial(
                jobId, requestId, worldId, effectiveGoal, effectiveBudget, steps
            );
            JobEntry entry = new JobEntry(jobId, requestId, paramHash, System.currentTimeMillis(), initial, this.stopGeneration);
            jobsById.put(jobId, entry);
            jobsByRequestId.put(requestId, entry);
            dedupIndex.record(requestId, jobId, paramHash, initial.getPlanRev(), initial.getStatus());

            boolean isPreempt = "preempt".equals(normPriority) || "urgent".equals(normPriority);
            BlockPosDto openPos = executor.getOpenContainerPos();
            List<OperationJournal.UnresolvedFootprint> unresolved = journal.getAllUnresolvedFootprints();
            UnresolvedDependencyGuard.GuardResult guard = UnresolvedDependencyGuard.checkSteps(
                steps, null, level, accessPolicy, companion, openPos, unresolved
            );
            boolean disjointFromUnresolved = guard.allowed();
            String outcomeMessage;
            if (!disjointFromUnresolved) {
                // Defer item reservations until unresolved conflict clears and job is promoted.
                if (isPreempt) {
                    preemptedJobIds.addLast(jobId);
                    outcomeMessage = "queued_blocked_by_unresolved";
                } else {
                    queuedJobIds.addLast(jobId);
                    outcomeMessage = "accepted";
                }
                updateQueueBlockState(entry, QUEUED_REASON_BLOCKED_UNRESOLVED, guard.blockingOpIds(), NEXT_ACTION_WAIT_EVIDENCE, true);
            } else if (isPreempt) {
                if (activeJobId != null) {
                    JobEntry prev = jobsById.get(activeJobId);
                    if (prev != null && !prev.state.getStatus().isSettled()) {
                        if (isActiveStepUnsafeToPreempt(prev)
                            || (companion != null && companion.containerMenu != null && !companion.containerMenu.getCarried().isEmpty())) {
                            reserveDeclaredItemsForJob(jobId, steps, companion);
                            preemptedJobIds.addFirst(jobId);
                            updateQueueBlockState(entry, QUEUED_REASON_DEFERRED_PREEMPT, List.of(), NEXT_ACTION_WAIT_TURN, true);
                            outcomeMessage = "deferred_preempt_write_in_flight";
                        } else {
                            final JobEntry yieldingPrev = prev;
                            UnresolvedDependencyGuard.GuardResult handoff = tryAcquireAndHandover(
                                entry, steps, false, level, companion, openPos, unresolved, null, null, () -> {
                                    if (activeInterleave != null && yieldingPrev.jobId.equals(activeInterleave.getInterleavedJobId())) {
                                        ActiveInterleave binding = this.activeInterleave;
                                        JobEntry primaryEntry = jobsById.get(binding.getPrimaryJobId());
                                        if (primaryEntry != null) {
                                            returnFromInterleave(primaryEntry, yieldingPrev, companion, "preempted", -1L, level);
                                            if (!primaryEntry.state.getStatus().isSettled()) {
                                                if (!preemptedJobIds.contains(primaryEntry.jobId)) {
                                                    preemptedJobIds.addFirst(primaryEntry.jobId);
                                                }
                                                updateQueueBlockState(primaryEntry, QUEUED_REASON_BUSY, List.of(), NEXT_ACTION_WAIT_TURN, true);
                                            }
                                        } else {
                                            this.activeInterleave = null;
                                            cleanupStepTransition(TransitionKind.YIELD, companion);
                                            if (canCloseOpenContainer(yieldingPrev.jobId, level, companion)) {
                                                executor.closeOpenContainer(companion);
                                            }
                                            InterleaveScheduler.releaseInterleavedReservations(binding, reservationLedger);
                                            if (!yieldingPrev.state.getStatus().isSettled()) {
                                                yieldInterleavedEntryToQueue(
                                                    yieldingPrev, "Yielded for preempting job " + jobId, "yield_preempt"
                                                );
                                            }
                                        }
                                        activeJobId = jobId;
                                        lastExecStatus = StepExecutionStatus.IDLE;
                                        lastExecDetail = "";
                                        lastExecOpId = null;
                                        return;
                                    }
                                    cleanupStepTransition(TransitionKind.YIELD, companion);
                                    if (canCloseOpenContainer(yieldingPrev.jobId, level, companion)) {
                                        executor.closeOpenContainer(companion);
                                    }
                                    // Preserve prev's stepIndex, executedActionCount, ticksElapsed; reset stepStarted so it re-verifies on return
                                    yieldingPrev.state = yieldingPrev.state.recordDecision(
                                        JobStatus.QUEUED,
                                        null,
                                        "Yielded for preempting job " + jobId,
                                        yieldingPrev.state.getStepIndex(),
                                        yieldingPrev.state.getCompletedSteps(),
                                        yieldingPrev.state.getExecutedActionCount(),
                                        yieldingPrev.state.getTicksElapsed(),
                                        false,
                                        -1L,
                                        yieldingPrev.state.getSteps(),
                                        yieldingPrev.state.getLoopIterations(),
                                        "yield_preempt"
                                    );
                                    syncDedup(yieldingPrev);
                                    preemptedJobIds.addFirst(yieldingPrev.jobId);
                                    updateQueueBlockState(yieldingPrev, QUEUED_REASON_BUSY, List.of(), NEXT_ACTION_WAIT_TURN, true);
                                    activeJobId = jobId;
                                    lastExecStatus = StepExecutionStatus.IDLE;
                                    lastExecDetail = "";
                                    lastExecOpId = null;
                                }
                            );
                            if (handoff.allowed()) {
                                outcomeMessage = "preempted";
                            } else {
                                preemptedJobIds.addLast(jobId);
                                updateQueueBlockState(entry, QUEUED_REASON_BLOCKED_UNRESOLVED, handoff.blockingOpIds(), NEXT_ACTION_WAIT_EVIDENCE, true);
                                outcomeMessage = "queued_blocked_by_unresolved";
                            }
                        }
                    } else {
                        UnresolvedDependencyGuard.GuardResult handoff = tryAcquireAndHandover(
                            entry, steps, false, level, companion, openPos, unresolved, null, null, () -> {
                                activeJobId = jobId;
                                lastExecStatus = StepExecutionStatus.IDLE;
                                lastExecDetail = "";
                                lastExecOpId = null;
                            }
                        );
                        if (handoff.allowed()) {
                            outcomeMessage = "preempted";
                        } else {
                            preemptedJobIds.addLast(jobId);
                            updateQueueBlockState(entry, QUEUED_REASON_BLOCKED_UNRESOLVED, handoff.blockingOpIds(), NEXT_ACTION_WAIT_EVIDENCE, true);
                            outcomeMessage = "queued_blocked_by_unresolved";
                        }
                    }
                } else {
                    UnresolvedDependencyGuard.GuardResult handoff = tryAcquireAndHandover(
                        entry, steps, false, level, companion, openPos, unresolved, null, null, () -> {
                            activeJobId = jobId;
                            lastExecStatus = StepExecutionStatus.IDLE;
                            lastExecDetail = "";
                            lastExecOpId = null;
                            executor.clearStep(companion);
                        }
                    );
                    if (handoff.allowed()) {
                        outcomeMessage = "preempted";
                    } else {
                        preemptedJobIds.addLast(jobId);
                        updateQueueBlockState(entry, QUEUED_REASON_BLOCKED_UNRESOLVED, handoff.blockingOpIds(), NEXT_ACTION_WAIT_EVIDENCE, true);
                        outcomeMessage = "queued_blocked_by_unresolved";
                    }
                }
            } else if (activeJobId == null) {
                UnresolvedDependencyGuard.GuardResult handoff = tryAcquireAndHandover(
                    entry, steps, false, level, companion, openPos, unresolved, null, null, () -> {
                        activeJobId = jobId;
                        lastExecStatus = StepExecutionStatus.IDLE;
                        lastExecDetail = "";
                        lastExecOpId = null;
                        executor.clearStep(companion);
                    }
                );
                if (handoff.allowed()) {
                    outcomeMessage = "accepted";
                } else {
                    queuedJobIds.addLast(jobId);
                    updateQueueBlockState(entry, QUEUED_REASON_BLOCKED_UNRESOLVED, handoff.blockingOpIds(), NEXT_ACTION_WAIT_EVIDENCE, true);
                    outcomeMessage = "accepted";
                }
            } else {
                // Plain busy-queued job keeps existing reservation policy.
                reserveDeclaredItemsForJob(jobId, steps, companion);
                queuedJobIds.addLast(jobId);
                updateQueueBlockState(entry, QUEUED_REASON_BUSY, List.of(), NEXT_ACTION_WAIT_TURN, true);
                outcomeMessage = "accepted";
            }

            evictTerminalJobsIfNeeded();
            return new SubmitOutcome(true, null, outcomeMessage,
                jobId, requestId, false, initial.getPlanRev(), initial.getStatus(), entry.queueStatusSummary());
        }
    }

    @Nullable
    private static String validateCompositeBudget(List<PlanStepDto> steps, PlanBudgetDto budget) {
        boolean hasComposite = hasCompositeSteps(steps);
        String budgetErr = budget.validateForComposite(hasComposite);
        if (budgetErr != null) {
            return budgetErr;
        }
        if (containsHarvestBlocks(steps) && budget.breakBudget() <= 0) {
            return "harvest_blocks requires explicit positive break_budget";
        }
        return null;
    }

    private static boolean hasCompositeSteps(@Nullable List<PlanStepDto> steps) {
        return containsStepType(steps, "harvest_blocks", "equip_item");
    }

    private static boolean containsHarvestBlocks(@Nullable List<PlanStepDto> steps) {
        return containsStepType(steps, "harvest_blocks", null);
    }

    private static boolean containsStepType(
        @Nullable List<PlanStepDto> steps,
        String targetA,
        @Nullable String targetB
    ) {
        if (steps == null || steps.isEmpty()) {
            return false;
        }
        for (PlanStepDto s : steps) {
            if (s == null) continue;
            String type = s.type();
            if (targetA.equals(type) || (targetB != null && targetB.equals(type))) {
                return true;
            }
            if ("branch".equals(type) || "loop".equals(type)) {
                if (containsStepType(s.thenSteps(), targetA, targetB)
                    || containsStepType(s.elseSteps(), targetA, targetB)
                    || containsStepType(s.bodySteps(), targetA, targetB)) {
                    return true;
                }
            }
        }
        return false;
    }

    public ModifyOutcome modifyPlan(String jobId, int expectedRev, List<PlanStepDto> tailSteps) {
        return modifyPlan(jobId, expectedRev, tailSteps, null, null);
    }

    public ModifyOutcome modifyPlan(
        String jobId,
        int expectedRev,
        List<PlanStepDto> tailSteps,
        @Nullable ServerLevel level,
        @Nullable CompanionPlayer companion
    ) {
        synchronized (this) {
            JobEntry entry = jobsById.get(jobId);
            if (entry == null) {
                return new ModifyOutcome(false, "JOB_NOT_FOUND", "Unknown job_id: " + jobId, jobId, 0, 0);
            }
            if (stopped) {
                return new ModifyOutcome(false, "STOP_LOCKED",
                    "Companion is stop-locked; cannot modify plan",
                    jobId, entry.state.getPlanRev(), entry.state.getCompletedSteps());
            }
            entry.mcpRoundtrips++;
            if (entry.state.getPlanRev() != expectedRev) {
                return new ModifyOutcome(false, "REV_CONFLICT", "Plan revision conflict",
                    jobId, entry.state.getPlanRev(), entry.state.getCompletedSteps());
            }
            if (entry.state.getStatus().isTerminal() || entry.state.getStatus() == JobStatus.BLOCKED) {
                return new ModifyOutcome(false, "INVALID_PARAMS", "Cannot modify terminal or blocked plan",
                    jobId, entry.state.getPlanRev(), entry.state.getCompletedSteps());
            }
            if (tailSteps == null) {
                return new ModifyOutcome(false, "INVALID_PARAMS", "Plan must contain at least one step",
                    jobId, entry.state.getPlanRev(), entry.state.getCompletedSteps());
            }
            String validationErr = PlanEngine.validateSteps(tailSteps);
            if (validationErr != null) {
                return new ModifyOutcome(false, "INVALID_PARAMS", validationErr,
                    jobId, entry.state.getPlanRev(), entry.state.getCompletedSteps());
            }
            String budgetErr = validateCompositeBudget(tailSteps, entry.state.getBudget());
            if (budgetErr != null) {
                return new ModifyOutcome(false, "INVALID_PARAMS", budgetErr,
                    jobId, entry.state.getPlanRev(), entry.state.getCompletedSteps());
            }
            boolean sameJobAwaitingUnresolved = entry.state.getStatus() == JobStatus.PAUSED
                && entry.state.getResumableOnReceiptConfirmation();
            UnresolvedDependencyGuard.GuardResult guard = UnresolvedDependencyGuard.checkSteps(
                tailSteps, jobId, level, accessPolicy, companion, executor.getOpenContainerPos(),
                journal.getAllUnresolvedFootprints(),
                UnresolvedDependencyGuard.CheckMode.STATIC_PLAN,
                sameJobAwaitingUnresolved
            );
            if (!guard.allowed()) {
                return new ModifyOutcome(false, guard.errorCode(), guard.reason(),
                    jobId, entry.state.getPlanRev(), entry.state.getCompletedSteps());
            }
            PlanModifyResult res = PlanEngine.modifyTail(entry.state, expectedRev, tailSteps);
            if (!res.getOk()) {
                String msg = "REV_CONFLICT".equals(res.getErrorCode())
                    ? "Plan revision conflict"
                    : "Cannot modify plan";
                return new ModifyOutcome(false, res.getErrorCode(), msg, jobId,
                    entry.state.getPlanRev(), res.getPreservedCompletedSteps());
            }
            PlanState prevState = entry.state;
            int remStart = res.getState().getStepStarted()
                ? Math.min(res.getState().getStepIndex() + 1, res.getState().getSteps().size())
                : Math.min(res.getState().getStepIndex(), res.getState().getSteps().size());
            List<PlanStepDto> remainingUnstarted = res.getState().getSteps().subList(remStart, res.getState().getSteps().size());
            Map<String, Integer> prevReservations = reservationLedger.snapshot(jobId);
            Map<String, Integer> newReservations = computeDeclaredItemReservations(
                jobId, remainingUnstarted, companion, null, null
            );
            if (newReservations == null) {
                return new ModifyOutcome(false, "INSUFFICIENT_STOCK", "Insufficient unreserved stock for modified tail",
                    jobId, prevState.getPlanRev(), prevState.getCompletedSteps());
            }
            try {
                reservationLedger.replace(jobId, newReservations);
                entry.state = stripNonInternalStepOutputs(res.getState());
            } catch (RuntimeException ex) {
                entry.state = prevState;
                reservationLedger.replace(jobId, prevReservations);
                throw ex;
            }
            // Invalidate confirmed step outputs on tail modification so edited steps re-verify live facts.
            entry.confirmedStepOutputs.clear();
            if (entry.activeDetourProposalId != null) {
                // modifyTail preserves an in-flight step. Keep charging that step to
                // the original journey until it finishes or its remaining budget expires.
                if (entry.state.getStepStarted() || entry.state.getAwaitingStepIndex() >= entry.state.getStepIndex()) {
                    entry.activeDetourMainTailSize = tailSteps.size();
                } else {
                    entry.activeDetourProposalId = null;
                    entry.activeDetourMainTailSize = -1;
                    entry.detourStripPending = false;
                    opportunisticCoordinator.finishActiveDetour(entry.journeyId);
                }
            }
            if (queuedJobIds.contains(jobId) || preemptedJobIds.contains(jobId)) {
                refreshSingleQueuedBlockState(
                    entry, level, companion, journal.getAllUnresolvedFootprints(), executor.getOpenContainerPos()
                );
            }
            opportunisticCoordinator.onReplan(entry.journeyId);
            syncDedup(entry);
            return new ModifyOutcome(true, null, "modified", jobId,
                entry.state.getPlanRev(), res.getPreservedCompletedSteps());
        }
    }

    @Nullable
    public StopOutcome triggerStopByOwner(
        @Nullable UUID speakerUuid,
        String reason,
        long currentTick,
        @Nullable CompanionPlayer companion
    ) {
        StopOutcome outcome;
        synchronized (this) {
            if (speakerUuid == null || !ownerRegistry.isBoundOwner(speakerUuid)) {
                return null;
            }
            outcome = triggerStopLocked(reason, currentTick, companion);
        }
        notifyStateChanged();
        return outcome;
    }

    public StopOutcome triggerStop(String reason, long currentTick, @Nullable CompanionPlayer companion) {
        StopOutcome outcome;
        synchronized (this) {
            outcome = triggerStopLocked(reason, currentTick, companion);
        }
        notifyStateChanged();
        return outcome;
    }

    private StopOutcome triggerStopLocked(String reason, long currentTick, @Nullable CompanionPlayer companion) {
        long startNs = System.nanoTime();
        String stopText = reason != null && !reason.isBlank() ? reason : "Stopped by owner";
        this.stopped = true;
        this.stopGeneration++;
        this.stopReason = stopText;
        this.lastStopTick = currentTick;
        this.lastStopLatencyTicks = 0L;
        opportunisticCoordinator.onOwnerStop(currentTick);

        cleanupStepTransition(TransitionKind.CANCEL_OR_INVALIDATE, companion);
        String invalidatedId = null;
        List<String> inFlight = List.of();

        if (activeInterleave != null) {
            String suspendedPrimaryId = activeInterleave.getPrimaryJobId();
            InterleaveScheduler.releaseInterleavedReservations(activeInterleave, reservationLedger);
            activeInterleave = null;
            if (suspendedPrimaryId != null && !suspendedPrimaryId.equals(activeJobId) && !queuedJobIds.contains(suspendedPrimaryId)) {
                queuedJobIds.addFirst(suspendedPrimaryId);
            }
        }

        if (activeJobId != null) {
            JobEntry entry = jobsById.get(activeJobId);
            if (entry != null && !entry.state.getStatus().isTerminal()) {
                invalidatedId = entry.jobId;
                inFlight = journal.markJobInFlightStopped(entry.jobId, currentTick);
                entry.state = entry.state.withClearedResumablePause().recordDecision(
                    JobStatus.STOPPED,
                    PauseReason.OWNER_STOPPED,
                    stopText,
                    entry.state.getStepIndex(),
                    entry.state.getCompletedSteps(),
                    entry.state.getExecutedActionCount(),
                    entry.state.getTicksElapsed(),
                    false,
                    -1L,
                    entry.state.getSteps(),
                    entry.state.getLoopIterations(),
                    "immediate_local_stop"
                );
                syncDedup(entry);
                entry.settledAtMs = System.currentTimeMillis();
                entry.stoppedAtTick = currentTick;
                lastCompletedTaskDurationMs = Math.max(1L, entry.settledAtMs - entry.submittedAtMs);
                if (!stoppedTodoJobIds.contains(entry.jobId)) {
                    stoppedTodoJobIds.add(entry.jobId);
                }
                clearJobVolatileState(entry);
                reservationLedger.release(entry.jobId);
            }
            activeJobId = null;
        }

        // Convert all paused-waiting, preempted & queued jobs into dormant todos; unlocking stop never auto-resumes them!
        drainQueueToStatus(pausedWaitingJobIds, JobStatus.STOPPED, PauseReason.OWNER_STOPPED, stopText, currentTick, true);
        drainQueueToStatus(preemptedJobIds, JobStatus.STOPPED, PauseReason.OWNER_STOPPED, stopText, currentTick, true);
        drainQueueToStatus(queuedJobIds, JobStatus.STOPPED, PauseReason.OWNER_STOPPED, stopText, currentTick, true);

        this.lastExecStatus = StepExecutionStatus.IDLE;
        this.lastExecDetail = "";
        this.lastExecOpId = null;
        this.lastStopLatencyMs = Math.max(0.01, (System.nanoTime() - startNs) / 1_000_000.0);

        Map<String, Object> fields = new LinkedHashMap<>();
        fields.put("reason", reason == null ? "stop" : reason);
        fields.put("stop_generation", stopGeneration);
        fields.put("invalidated_job_id", invalidatedId);
        fields.put("in_flight_operations", inFlight);
        fields.put("stop_latency_ms", lastStopLatencyMs);
        fields.put("stop_latency_ticks", lastStopLatencyTicks);
        eventPublisher.publish("plan_stopped", fields);
        evictTerminalJobsIfNeeded();

        return new StopOutcome(true, stopGeneration, currentTick, lastStopLatencyMs, invalidatedId, inFlight);
    }

    /**
     * Unlocks stop lock strictly upon an explicit in-game event from the currently bound owner
     * AFTER the most recent stop generation (ADR 0012). Never resurrects old/queued tasks.
     */
    public ResumeOutcome unlockByBoundOwnerInGame(
        @Nullable UUID speakerUuid,
        String source,
        long currentTick
    ) {
        ResumeOutcome outcome;
        synchronized (this) {
            if (speakerUuid == null || !ownerRegistry.isBoundOwner(speakerUuid)) {
                return new ResumeOutcome(false, "UNAUTHORIZED",
                    "Only the current bound owner in game can unlock stop", stopped);
            }
            this.stopped = false;
            this.stopReason = "";
            Map<String, Object> fields = new LinkedHashMap<>();
            fields.put("source", source == null ? "owner_in_game" : source);
            fields.put("stop_generation", stopGeneration);
            fields.put("unlocked_at_tick", currentTick);
            eventPublisher.publish("stop_unlocked", fields);
            outcome = new ResumeOutcome(true, null, "unlocked_by_bound_owner_in_game", false);
        }
        notifyStateChanged();
        return outcome;
    }

    /**
     * MCP resume entry point: refuses self-attested unlocking while stop-locked (ADR 0012).
     */
    public synchronized ResumeOutcome triggerResume(boolean ownerConfirmed, @Nullable String confirmationSource) {
        if (!ownerConfirmed) {
            return new ResumeOutcome(false, "UNAUTHORIZED",
                "Stop lock can only be unlocked by the current bound owner in game ('继续' or /geminiovo resume)", stopped);
        }
        if (stopped) {
            return new ResumeOutcome(false, "UNAUTHORIZED",
                "MCP self-attested confirmation cannot unlock stop; current bound owner must confirm in game ('继续' or /geminiovo resume) after this stop",
                true);
        }
        return new ResumeOutcome(true, null, "already_unlocked", false);
    }

    public void onCompanionDied(long currentTick, @Nullable CompanionPlayer companion) {
        boolean changed;
        synchronized (this) {
            cleanupStepTransition(TransitionKind.CANCEL_OR_INVALIDATE, companion);
            executor.closeOpenContainer(companion);
            changed = invalidateActiveAndQueuedJobs("Companion died", currentTick);
        }
        if (changed) {
            notifyStateChanged();
        }
    }

    public void onWorldInterrupted(long currentTick, @Nullable CompanionPlayer companion) {
        boolean changed;
        synchronized (this) {
            cleanupStepTransition(TransitionKind.CANCEL_OR_INVALIDATE, companion);
            executor.closeOpenContainer(companion);
            changed = invalidateActiveAndQueuedJobs("World session interrupted", currentTick);
        }
        if (changed) {
            notifyStateChanged();
        }
    }

    private boolean invalidateActiveAndQueuedJobs(String detail, long currentTick) {
        boolean changed = false;
        if (activeInterleave != null) {
            String suspendedPrimaryId = activeInterleave.getPrimaryJobId();
            InterleaveScheduler.releaseInterleavedReservations(activeInterleave, reservationLedger);
            activeInterleave = null;
            if (suspendedPrimaryId != null && !suspendedPrimaryId.equals(activeJobId) && !queuedJobIds.contains(suspendedPrimaryId)) {
                queuedJobIds.addFirst(suspendedPrimaryId);
            }
        }
        if (activeJobId != null) {
            JobEntry entry = jobsById.get(activeJobId);
            if (entry != null && !entry.state.getStatus().isTerminal()) {
                journal.markJobInFlightStopped(entry.jobId, currentTick);
                entry.state = entry.state.withClearedResumablePause().recordDecision(
                    JobStatus.INVALIDATED,
                    PauseReason.WORLD_INTERRUPTED,
                    detail,
                    entry.state.getStepIndex(),
                    entry.state.getCompletedSteps(),
                    entry.state.getExecutedActionCount(),
                    entry.state.getTicksElapsed(),
                    false,
                    -1L,
                    entry.state.getSteps(),
                    entry.state.getLoopIterations(),
                    "invalidate_world_interrupt"
                );
                syncDedup(entry);
                entry.settledAtMs = System.currentTimeMillis();
                lastCompletedTaskDurationMs = Math.max(1L, entry.settledAtMs - entry.submittedAtMs);
                clearJobVolatileState(entry);
                opportunisticCoordinator.endJourney(entry.journeyId);
                reservationLedger.release(entry.jobId);
                changed = true;
            }
            activeJobId = null;
        }
        changed |= drainQueueToStatus(pausedWaitingJobIds, JobStatus.INVALIDATED, PauseReason.WORLD_INTERRUPTED, detail, currentTick, false);
        changed |= drainQueueToStatus(preemptedJobIds, JobStatus.INVALIDATED, PauseReason.WORLD_INTERRUPTED, detail, currentTick, false);
        changed |= drainQueueToStatus(queuedJobIds, JobStatus.INVALIDATED, PauseReason.WORLD_INTERRUPTED, detail, currentTick, false);
        lastExecStatus = StepExecutionStatus.IDLE;
        lastExecDetail = "";
        lastExecOpId = null;
        evictTerminalJobsIfNeeded();
        return changed;
    }

    private boolean drainQueueToStatus(
        Deque<String> queue,
        JobStatus newStatus,
        PauseReason reason,
        String detail,
        long currentTick,
        boolean addToStoppedTodos
    ) {
        boolean changed = false;
        while (!queue.isEmpty()) {
            String qid = queue.pollFirst();
            JobEntry qe = jobsById.get(qid);
            if (qe == null || qe.state.getStatus().isTerminal()) continue;
            journal.markJobInFlightStopped(qe.jobId, currentTick);
            qe.state = qe.state.withClearedResumablePause().recordDecision(
                newStatus,
                reason,
                detail,
                qe.state.getStepIndex(),
                qe.state.getCompletedSteps(),
                qe.state.getExecutedActionCount(),
                qe.state.getTicksElapsed(),
                false,
                -1L,
                qe.state.getSteps(),
                qe.state.getLoopIterations(),
                newStatus == JobStatus.STOPPED ? "queued_stopped_to_todo" : "queued_invalidated"
            );
            syncDedup(qe);
            qe.settledAtMs = System.currentTimeMillis();
            if (newStatus == JobStatus.STOPPED) {
                qe.stoppedAtTick = currentTick;
            }
            if (addToStoppedTodos && !stoppedTodoJobIds.contains(qe.jobId)) {
                stoppedTodoJobIds.add(qe.jobId);
            }
            clearJobVolatileState(qe);
            if (newStatus != JobStatus.STOPPED) {
                opportunisticCoordinator.endJourney(qe.journeyId);
            }
            reservationLedger.release(qe.jobId);
            changed = true;
        }
        return changed;
    }

    private boolean isActiveStepUnsafeToPreempt(JobEntry prev) {
        if (executor.hasInFlightWriteStep() || journal.hasUnsettledActiveOpForJob(prev.jobId)) {
            return true;
        }
        if (!prev.state.getStepStarted()) {
            return false;
        }
        int idx = prev.state.getStepIndex();
        if (idx < 0 || idx >= prev.state.getSteps().size()) {
            return false;
        }
        String type = prev.state.getSteps().get(idx).type();
        ActionRegistry.ActionSpec spec = ActionRegistry.get(type);
        return spec != null && spec.unsafeToPreempt();
    }

    void promoteNextEligibleJob() {
        promoteNextEligibleJob(null, null);
    }

    void promoteNextEligibleJob(@Nullable ServerLevel level, @Nullable CompanionPlayer companion) {
        if (stopped || activeJobId != null) return;
        List<OperationJournal.UnresolvedFootprint> unresolved = journal.getAllUnresolvedFootprints();
        boolean promoted = promoteFirstEligibleFrom(preemptedJobIds, unresolved, level, companion)
            || promoteFirstEligibleFrom(queuedJobIds, unresolved, level, companion);
        if (promoted) {
            refreshQueuedBlockStates(level, companion, unresolved);
        }
    }

    private List<PlanStepDto> remainingStepsForPromotion(JobEntry next) {
        List<PlanStepDto> steps = next.state.getSteps();
        int start = Math.min(Math.max(0, next.state.getStepIndex()), steps.size());
        if (next.state.getStatus() == JobStatus.PAUSED && next.state.getAwaitingStepIndex() >= 0) {
            start = Math.min(Math.max(start, next.state.getAwaitingStepIndex() + 1), steps.size());
        }
        return steps.subList(start, steps.size());
    }

    private boolean promoteFirstEligibleFrom(
        Deque<String> queue,
        List<OperationJournal.UnresolvedFootprint> unresolved,
        @Nullable ServerLevel level,
        @Nullable CompanionPlayer companion
    ) {
        BlockPosDto openPos = executor.getOpenContainerPos();
        Iterator<String> it = queue.iterator();
        while (it.hasNext()) {
            String nextId = it.next();
            JobEntry next = jobsById.get(nextId);
            if (next == null
                || next.state.getStatus().isTerminal()
                || next.state.getStatus() == JobStatus.BLOCKED
                || (next.state.getStatus() == JobStatus.PAUSED && !next.state.getResumableOnReceiptConfirmation())) {
                it.remove();
                continue;
            }
            List<PlanStepDto> remaining = remainingStepsForPromotion(next);
            // A confirmed pickup may be waiting for its own second click. Only
            // admit that next click here. Every subsequent step is checked afresh.
            boolean continuingCursor = next.state.getResumableOnReceiptConfirmation() && !remaining.isEmpty()
                && executor.executionMode(nextId, remaining.get(0), companion)
                    == UnresolvedDependencyGuard.CheckMode.CONTINUE_CONFIRMED_CURSOR;
            UnresolvedDependencyGuard.GuardResult handoff = tryAcquireAndHandover(
                next, remaining, continuingCursor, level, companion, openPos, unresolved, null, null, () -> {
                    it.remove();
                    next.settledAtMs = -1L;
                    activeJobId = nextId;
                    lastExecStatus = StepExecutionStatus.IDLE;
                    lastExecDetail = "";
                    lastExecOpId = null;
                    syncDedup(next);
                    updateQueueBlockState(next, null, List.of(), null, true);
                }
            );
            if (handoff.allowed()) {
                return true;
            }
            reservationLedger.release(next.jobId);
            updateQueueBlockState(next, QUEUED_REASON_BLOCKED_UNRESOLVED, handoff.blockingOpIds(), NEXT_ACTION_WAIT_EVIDENCE, true);
        }
        return false;
    }

    private static boolean isEvictableStatus(PlanState state) {
        JobStatus status = state.getStatus();
        return status.isTerminal()
            || status == JobStatus.BLOCKED
            || (status == JobStatus.PAUSED && !state.getResumableOnReceiptConfirmation());
    }

    private void evictTerminalJobsIfNeeded() {
        while (stoppedTodoJobIds.size() > MAX_STOPPED_TODO_IDS) {
            String dropped = stoppedTodoJobIds.remove(0);
            persistedTodosByJobId.remove(dropped);
        }
        if (jobsById.size() <= MAX_RETAINED_TERMINAL_JOBS) return;
        Set<String> protectedIds = new HashSet<>(journal.getUnresolvedJobIds());
        if (activeJobId != null) protectedIds.add(activeJobId);
        if (activeInterleave != null) {
            protectedIds.add(activeInterleave.getPrimaryJobId());
            protectedIds.add(activeInterleave.getInterleavedJobId());
        }
        protectedIds.addAll(queuedJobIds);
        protectedIds.addAll(preemptedJobIds);
        protectedIds.addAll(pausedWaitingJobIds);

        int evictableCount = 0;
        for (JobEntry entry : jobsById.values()) {
            if (isEvictableStatus(entry.state) && !protectedIds.contains(entry.jobId)) {
                evictableCount++;
            }
        }
        if (evictableCount <= MAX_RETAINED_TERMINAL_JOBS) return;
        int toEvict = evictableCount - MAX_RETAINED_TERMINAL_JOBS;
        Iterator<Map.Entry<String, JobEntry>> it = jobsById.entrySet().iterator();
        while (it.hasNext() && toEvict > 0) {
            JobEntry entry = it.next().getValue();
            if (!isEvictableStatus(entry.state) || protectedIds.contains(entry.jobId)) {
                continue;
            }
            it.remove();
            jobsByRequestId.remove(entry.requestId, entry);
            stoppedTodoJobIds.remove(entry.jobId);
            persistedTodosByJobId.remove(entry.jobId);
            toEvict--;
        }
    }

    public void onServerTick(
        MinecraftServer server,
        ServerLevel level,
        String worldId,
        long currentTick,
        @Nullable CompanionPlayer companion,
        @Nullable ServerPlayer boundOwner
    ) {
        boolean notifyPersist = false;
        synchronized (this) {
            // 0. Enqueue resumable PAUSED jobs whose receipts are now resolved into preemptedJobIds
            if (!stopped && companion != null && companion.isAlive() && !pausedWaitingJobIds.isEmpty()) {
                Iterator<String> pit = pausedWaitingJobIds.iterator();
                while (pit.hasNext()) {
                    String pid = pit.next();
                    JobEntry pe = jobsById.get(pid);
                    if (pe == null
                        || pe.state.getStatus() != JobStatus.PAUSED
                        || !pe.state.getResumableOnReceiptConfirmation()) {
                        pit.remove();
                        continue;
                    }
                    if (!journal.hasPendingUnknown(pid)) {
                        pit.remove();
                        if (!preemptedJobIds.contains(pid)) {
                            preemptedJobIds.addLast(pid);
                        }
                    }
                }
            }

            if (activeJobId == null) {
                if (!stopped && companion != null && companion.isAlive()) {
                    promoteNextEligibleJob(level, companion);
                }
                if (activeJobId == null) return;
            } else {
                refreshQueuedBlockStates(level, companion, journal.getAllUnresolvedFootprints());
            }
            JobEntry entry = jobsById.get(activeJobId);
            if (entry == null
                || entry.state.getStatus().isTerminal()
                || entry.state.getStatus() == JobStatus.BLOCKED
                || (entry.state.getStatus() == JobStatus.PAUSED && !entry.state.getResumableOnReceiptConfirmation())) {
                activeJobId = null;
                return;
            }

            // 0.5 Re-check unresolved dependency guard before dispatching an unstarted step
            PlanState curState = entry.state;
            if (!stopped
                && companion != null
                && companion.isAlive()
                && !curState.getStepStarted()
                && curState.getStatus() != JobStatus.PAUSED
                && curState.getStepIndex() < curState.getSteps().size()) {
                PlanStepDto upcoming = curState.getSteps().get(curState.getStepIndex());
                BlockPosDto openPos = executor.getOpenContainerPos();
                UnresolvedDependencyGuard.GuardResult allGuard = UnresolvedDependencyGuard.checkSingleStep(
                    upcoming, entry.jobId, level, accessPolicy, companion, openPos,
                    journal.getAllUnresolvedFootprints(),
                    executor.executionMode(entry.jobId, upcoming, companion),
                    false
                );
                if (!allGuard.allowed()) {
                    UnresolvedDependencyGuard.GuardResult otherGuard = UnresolvedDependencyGuard.checkSingleStep(
                        upcoming, entry.jobId, level, accessPolicy, companion, openPos,
                        journal.getUnresolvedFootprintsExcludingJob(entry.jobId),
                        executor.executionMode(entry.jobId, upcoming, companion),
                        false
                    );
                    if (!otherGuard.allowed()) {
                        String deferredId = entry.jobId;
                        if (activeInterleave != null && deferredId.equals(activeInterleave.getInterleavedJobId())) {
                            JobEntry primaryEntry = jobsById.get(activeInterleave.getPrimaryJobId());
                            if (primaryEntry != null) {
                                returnFromInterleave(primaryEntry, entry, companion, "interleaved_blocked_unresolved", currentTick, level);
                                updateQueueBlockState(entry, QUEUED_REASON_BLOCKED_UNRESOLVED, otherGuard.blockingOpIds(), NEXT_ACTION_WAIT_EVIDENCE, true);
                                return;
                            }
                            InterleaveScheduler.releaseInterleavedReservations(activeInterleave, reservationLedger);
                            activeInterleave = null;
                        }
                        activeJobId = null;
                        lastExecStatus = StepExecutionStatus.IDLE;
                        lastExecDetail = "";
                        lastExecOpId = null;
                        reservationLedger.release(deferredId);
                        updateQueueBlockState(entry, QUEUED_REASON_BLOCKED_UNRESOLVED, otherGuard.blockingOpIds(), NEXT_ACTION_WAIT_EVIDENCE, true);
                        promoteNextEligibleJob(level, companion);
                        if (!queuedJobIds.contains(deferredId) && !preemptedJobIds.contains(deferredId)) {
                            queuedJobIds.addFirst(deferredId);
                        }
                        return;
                    } else if (!journal.hasPendingUnknown(entry.jobId)) {
                        // Own unresolved footprint (e.g. restored op or cursor ambiguity) absent from opsByJob receipt:
                        // pause non-destructively instead of bypassing UnresolvedDependencyGuard.
                        entry.state = entry.state.recordDecision(
                            JobStatus.PAUSED,
                            PauseReason.UNKNOWN_EFFECTS,
                            allGuard.reason(),
                            entry.state.getStepIndex(),
                            entry.state.getCompletedSteps(),
                            entry.state.getExecutedActionCount(),
                            entry.state.getTicksElapsed() + 1,
                            false,
                            -1L,
                            entry.state.getSteps(),
                            entry.state.getLoopIterations(),
                            false,
                            null,
                            -1,
                            "guard_own_unresolved_pause"
                        );
                        syncDedup(entry);
                        reservationLedger.release(entry.jobId);
                        entry.settledAtMs = System.currentTimeMillis();
                        lastExecStatus = StepExecutionStatus.IDLE;
                        lastExecDetail = "";
                        lastExecOpId = null;
                        Map<String, Object> pauseEv = new LinkedHashMap<>();
                        pauseEv.put("job_id", entry.jobId);
                        pauseEv.put("status", entry.state.getStatus().wire());
                        pauseEv.put("pause_reason", PauseReason.UNKNOWN_EFFECTS.wire());
                        pauseEv.put("detail", entry.state.getDetail());
                        pauseEv.put("resumable", false);
                        pauseEv.put("terminal", false);
                        eventPublisher.publish("plan_paused", pauseEv);
                        releaseActiveJobOrReturnFromInterleave(entry, companion, "interleaved_own_unresolved_pause", currentTick, level);
                        return;
                    }
                }
            }

            // 1. If a Java action step is currently active and we're not stopped & companion alive, tick it first
            boolean exclusiveSlotConsumedThisTick = false;
            if (!stopped && companion != null && companion.isAlive() && executor.hasActiveStep()) {
                exclusiveSlotConsumedThisTick = true;
                PlanStepDto activeStepBeforeTick = (entry.state.getStepIndex() >= 0 && entry.state.getStepIndex() < entry.state.getSteps().size())
                    ? entry.state.getSteps().get(entry.state.getStepIndex())
                    : null;
                ActionExecutor.TickOutcome out = executor.tickActiveStep(server, level, companion, boundOwner, currentTick);
                entry.pathClearBlocksUsed += executor.consumePathBlocksCleared();
                lastExecStatus = out.status();
                lastExecDetail = out.detail();
                lastExecOpId = out.opId();
                if (out.suspendedReceipt() != null) entry.suspendedReceipt = out.suspendedReceipt();
                if (activeStepBeforeTick != null && lastExecStatus == StepExecutionStatus.OPPORTUNISTIC_PENDING) {
                    registerPendingProposalStopGen(entry, activeStepBeforeTick);
                }
            }

            // 1.5 R11: opportunistic proposal passing, safe-point detour splicing, and non-refreshing budget tick
            if (!stopped && companion != null && companion.isAlive()) {
                opportunisticCoordinator.markPassedForJourneyIfMoved(
                    entry.journeyId, BlockPosDto.from(companion.blockPosition())
                );
            }
            if (entry.activeDetourProposalId != null) {
                handleActiveDetourTick(entry, companion, stopped);
            }
            if (entry.pendingApprovedDetour != null && entry.activeDetourProposalId == null) {
                trySpliceApprovedDetour(entry, level, worldId, companion);
            }

            // 1.6 R10: invalidate stale outputs and capture verified facts for any newly succeeded step
            curState = entry.state;
            invalidateStaleStepOutputs(entry, companion, level, worldId);
            if (lastExecStatus == StepExecutionStatus.SUCCEEDED
                && curState.getStepStarted()
                && curState.getStepIndex() >= 0
                && curState.getStepIndex() < curState.getSteps().size()) {
                recordConfirmedStepOutput(entry, curState.getSteps().get(curState.getStepIndex()), lastExecOpId, level, worldId, currentTick);
            } else if (entry.suspendedReceipt == null && curState.getResumableOnReceiptConfirmation() && curState.getAwaitingOpId() != null
                && curState.getAwaitingStepIndex() == curState.getStepIndex()
                && curState.getStepIndex() >= 0 && curState.getStepIndex() < curState.getSteps().size()) {
                OperationJournal.OperationRecord late = journal.getOperation(curState.getAwaitingOpId());
                if (late != null && entry.jobId.equals(late.jobId) && curState.confirmsAwaitedWrite(late.toView(), null)) {
                    recordConfirmedStepOutput(entry, curState.getSteps().get(curState.getStepIndex()), late.opId, level, worldId, currentTick);
                    invalidateStaleStepOutputs(entry, companion, level, worldId);
                }
            }

            // 2. Check container access for the upcoming step (if container-related)
            boolean containerAccessAllowed = true;
            curState = entry.state;
            if (!curState.getStepStarted() && curState.getStepIndex() < curState.getSteps().size()) {
                containerAccessAllowed = isContainerAccessAllowedForStep(curState.getSteps().get(curState.getStepIndex()), level);
            }

            // 3. Build immutable snapshot (cached by timesChanged + slot fingerprint) and invoke Kotlin PlanEngine.tick()
            InventorySnapshotCache.CachedSnapshot invSnap = inventorySnapshotCache.getOrBuild(companion);
            Map<String, Integer> immutableInv = invSnap.counts();
            Map<String, Integer> pendingOutgoing = computePendingOutgoingByItem();
            Map<String, Integer> unreservedInv = Map.copyOf(
                reservationLedger.availableForJob(entry.jobId, immutableInv, pendingOutgoing)
            );
            Map<String, Set<String>> immutableTags = invSnap.tags();
            Set<String> eventTags = collectWakeEventTags(companion, immutableInv);
            boolean primaryWakeReady = false;

            // 3.1 Evaluate active interleave return BEFORE advancing interleaved job (never interrupt in-flight writes unless stopped)
            if (activeInterleave != null) {
                JobEntry primaryEntry = jobsById.get(activeInterleave.getPrimaryJobId());
                if (primaryEntry != null && (!executor.hasInFlightWriteStep() || stopped)) {
                    boolean cursorDirty = companion != null && !companion.containerMenu.getCarried().isEmpty();
                    boolean ownerNearby = companion != null && boundOwner != null && !boundOwner.isRemoved()
                        && companion.distanceTo(boundOwner) <= PlanEngine.DEFAULT_OWNER_NEARBY_RANGE;
                    primaryWakeReady = isPrimaryWakeReady(primaryEntry.state, eventTags, ownerNearby);
                    InterleaveContext iCtx = new InterleaveContext(
                        primaryEntry.state,
                        currentTick,
                        stopped,
                        cursorDirty,
                        List.of(),
                        List.of(),
                        Set.copyOf(completedJobIds),
                        immutableInv,
                        activeInterleave.getReturnDeadlineTick(),
                        activeInterleave,
                        entry.state,
                        primaryWakeReady,
                        AccessPolicy.dimensionIdOf(level),
                        executor.getOpenContainerPos(),
                        pendingOutgoing
                    );
                    InterleaveDecision iDec = InterleaveScheduler.evaluate(iCtx, reservationLedger);
                    if (iDec instanceof InterleaveDecision.ReturnToPrimary ret) {
                        returnFromInterleave(primaryEntry, entry, companion, ret.getReason(), currentTick, level);
                        entry = primaryEntry;
                        curState = entry.state;
                        unreservedInv = Map.copyOf(
                            reservationLedger.availableForJob(entry.jobId, immutableInv, pendingOutgoing)
                        );
                    }
                }
            }

            // 3.2 If primary job is in a safe WAITING window with allowInterleave, evaluate picking one independent queued job
            boolean hasEligibleInterleave = false;
            if (activeInterleave == null && !stopped && !executor.hasActiveStep() && !queuedJobIds.isEmpty()
                && curState.getStatus() == JobStatus.WAITING && curState.getInterleaveWindowOpen()
                && companion != null && companion.isAlive()) {
                boolean cursorDirty = !companion.containerMenu.getCarried().isEmpty();
                boolean ownerNearby = boundOwner != null && !boundOwner.isRemoved()
                    && companion.distanceTo(boundOwner) <= PlanEngine.DEFAULT_OWNER_NEARBY_RANGE;
                primaryWakeReady = isPrimaryWakeReady(curState, eventTags, ownerNearby);
                List<QueuedJobCandidate> candidates = buildInterleaveCandidates(
                    level, companion, AccessPolicy.dimensionIdOf(level), immutableTags
                );
                long deadline = InterleaveScheduler.computeReturnDeadlineTick(curState, 2L);
                InterleaveContext iCtx = new InterleaveContext(
                    curState,
                    currentTick,
                    stopped,
                    cursorDirty,
                    List.of(),
                    candidates,
                    Set.copyOf(completedJobIds),
                    immutableInv,
                    deadline,
                    null,
                    null,
                    primaryWakeReady,
                    AccessPolicy.dimensionIdOf(level),
                    executor.getOpenContainerPos(),
                    pendingOutgoing
                );
                List<QueuedJobCandidate> ranked = InterleaveScheduler.rankEligibleCandidates(iCtx, reservationLedger);
                if (!ranked.isEmpty()) {
                    List<OperationJournal.UnresolvedFootprint> liveUnresolved = journal.getAllUnresolvedFootprints();
                    BlockPosDto openPosNow = executor.getOpenContainerPos();
                    final JobEntry primaryEntry = entry;
                    for (QueuedJobCandidate candidate : ranked) {
                        JobEntry chosen = jobsById.get(candidate.getState().getJobId());
                        if (chosen == null || chosen.state.getStatus() != JobStatus.QUEUED) continue;
                        List<PlanStepDto> chosenRemaining = remainingStepsForPromotion(chosen);
                        UnresolvedDependencyGuard.GuardResult handoff = tryAcquireAndHandover(
                            chosen, chosenRemaining, false, level, companion, openPosNow, liveUnresolved,
                            candidate.getRequiredItems(), candidate.getItemTags(), () -> {
                                queuedJobIds.remove(chosen.jobId);
                                if (companion.containerMenu != companion.inventoryMenu && !cursorDirty
                                    && canCloseOpenContainer(primaryEntry.jobId, level, companion)) {
                                    executor.closeOpenContainer(companion);
                                }
                                activeInterleave = InterleaveScheduler.buildBinding(
                                    primaryEntry.state, chosen.jobId, currentTick, deadline,
                                    reservationLedger.snapshot(chosen.jobId)
                                );
                                activeJobId = chosen.jobId;
                                lastExecStatus = StepExecutionStatus.IDLE;
                                lastExecDetail = "";
                                lastExecOpId = null;
                                updateQueueBlockState(chosen, null, List.of(), null, true);
                                eventPublisher.publish("interleave_started", Map.of(
                                    "primary_job_id", primaryEntry.jobId,
                                    "interleaved_job_id", chosen.jobId,
                                    "return_deadline_tick", activeInterleave.getReturnDeadlineTick(),
                                    "reason", "independent_queued_job_selected"
                                ));
                            }
                        );
                        if (handoff.allowed()) {
                            hasEligibleInterleave = true;
                            entry = chosen;
                            curState = entry.state;
                            unreservedInv = Map.copyOf(
                                reservationLedger.availableForJob(entry.jobId, immutableInv, pendingOutgoing)
                            );
                            break;
                        }
                        if ("UNRESOLVED_CONFLICT".equals(handoff.errorCode())) {
                            reservationLedger.release(chosen.jobId);
                            updateQueueBlockState(chosen, QUEUED_REASON_BLOCKED_UNRESOLVED, handoff.blockingOpIds(), NEXT_ACTION_WAIT_EVIDENCE, true);
                        }
                    }
                }
            }

            int remBreak = Math.max(0, curState.getBudget().breakBudget() - journal.countBreakBudgetUsed(entry.jobId) - entry.pathClearBlocksUsed);
            int remPlace = Math.max(0, curState.getBudget().placeBudget() - journal.countPlaceBudgetUsed(entry.jobId));
            String ownerUuidStr = ownerRegistry.getOwnerUuid() != null ? ownerRegistry.getOwnerUuid().toString() : null;
            var pendingProp = ownerUuidStr != null ? opportunisticCoordinator.getPendingProposal(ownerUuidStr) : null;
            String activeProposalId = pendingProp != null ? pendingProp.getKey().getProposalId() : null;
            boolean inHazard = companion != null && (companion.isInLava() || companion.isOnFire());

            // R11: Keep main route moving while a registered opportunistic proposal awaits owner reply.
            // Direct PlanEngine.tick callers passing OPPORTUNISTIC_PENDING still pause with PROPOSAL_REQUIRED.
            StepExecutionStatus effectiveExecStatus = lastExecStatus;
            String effectiveExecDetail = lastExecDetail;
            if (lastExecStatus == StepExecutionStatus.OPPORTUNISTIC_PENDING
                && curState.getStepStarted()
                && curState.getStepIndex() >= 0
                && curState.getStepIndex() < curState.getSteps().size()) {
                PlanStepDto curStep = curState.getSteps().get(curState.getStepIndex());
                if ("propose_opportunistic".equals(curStep.type())) {
                    String propId = proposalIdOfStep(curStep);
                    boolean registered = entry.registeredProposalIds.contains(propId)
                        || (pendingProp != null
                            && pendingProp.getJourneyId().equals(entry.journeyId)
                            && pendingProp.getKey().getProposalId().equals(propId));
                    if (registered) {
                        effectiveExecStatus = StepExecutionStatus.SUCCEEDED;
                        effectiveExecDetail = "Proposal '" + propId + "' registered; continuing main route";
                    }
                }
            }

            String awaitedStepId = (curState.getStepIndex() >= 0 && curState.getStepIndex() < curState.getSteps().size())
                ? curState.getSteps().get(curState.getStepIndex()).id()
                : null;
            JobReceiptView latestReceipt = journal.buildJobReceiptForPlanning(
                entry.jobId, curState.getAwaitingOpId(), awaitedStepId
            );
            boolean preemptionPending = !preemptedJobIds.isEmpty();
            boolean allowBoundedHandoff = isEligibleBoundedHandoff(
                entry, curState, effectiveExecStatus, exclusiveSlotConsumedThisTick,
                preemptionPending, worldId, companion, latestReceipt, activeProposalId
            );
            PlanTickInput input = new PlanTickInput(
                worldId,
                currentTick,
                stopped,
                companion != null && companion.isAlive(),
                companion != null && !companion.isRemoved(),
                companion != null ? BlockPosDto.from(companion.blockPosition()) : null,
                boundOwner != null && !boundOwner.isRemoved(),
                boundOwner != null ? BlockPosDto.from(boundOwner.blockPosition()) : null,
                executor.getOpenContainerPos(),
                effectiveExecStatus,
                effectiveExecDetail,
                latestReceipt,
                immutableInv,
                containerAccessAllowed,
                lastExecOpId,
                unreservedInv,
                immutableTags,
                remBreak,
                remPlace,
                latestReceipt.deliveredCount(),
                entry.jobId,
                companion != null ? companion.getHealth() : 20f,
                companion != null ? companion.getFoodData().getFoodLevel() : 20,
                inHazard,
                companion != null && companion.isSleeping(),
                companion != null && companion.isPassenger(),
                eventTags,
                Map.copyOf(entry.confirmedStepOutputs),
                activeProposalId,
                hasEligibleInterleave,
                entry.suspendedReceipt == null ? null : entry.suspendedReceipt.opId(),
                preemptionPending,
                allowBoundedHandoff
            );

            PlanTickOutput output = PlanEngine.tick(curState, input);
            entry.state = output.getState();
            syncDedup(entry);
            PlanDecision decision = output.getDecision();
            boolean isBoundedHandoffDispatch = allowBoundedHandoff
                && decision instanceof PlanDecision.IssueAction
                && curState.getStepStarted()
                && entry.state.getStepIndex() == curState.getStepIndex() + 1;

            // Reset one-shot exec status once Kotlin consumed a terminal step result
            if (lastExecStatus != StepExecutionStatus.IN_PROGRESS && lastExecStatus != StepExecutionStatus.WAITING_SYNC) {
                lastExecStatus = StepExecutionStatus.IDLE;
                lastExecDetail = "";
                lastExecOpId = null;
            }

            // 4. Execute Kotlin decision on the Java side
            if (decision instanceof PlanDecision.ResumeReceipt resume) {
                ActionExecutor.TickOutcome out = executor.resumeReceipt(entry.jobId, resume.getOpId(),
                    entry.suspendedReceipt, level, companion, currentTick);
                entry.suspendedReceipt = null;
                lastExecStatus = out.status();
                lastExecDetail = out.detail();
                lastExecOpId = out.opId();
            } else if (decision instanceof PlanDecision.IssueAction issue) {
                if (companion != null && !stopped) {
                    PlanStepDto nextStep = issue.getStep();
                    if (isBoundedHandoffDispatch) {
                        if (!ownerRegistry.isBound()
                            || !companion.isAlive()
                            || companion.isRemoved()
                            || !entry.state.getWorldId().equals(worldId)) {
                            pauseBlockedDispatch(
                                entry, curState, entry.state, true,
                                JobStatus.PAUSED, PauseReason.WORLD_INTERRUPTED,
                                "Bounded handoff blocked: stop/owner/world precondition failed",
                                false, "guard_bounded_handoff_context",
                                companion, currentTick, level
                            );
                            return;
                        }
                        String stepErr = ActionRegistry.validate(nextStep);
                        if (stepErr != null || ("look_at".equals(nextStep.type()) && nextStep.targetPos() == null)) {
                            pauseBlockedDispatch(
                                entry, curState, entry.state, true,
                                JobStatus.PAUSED, PauseReason.UNKNOWN_EFFECTS,
                                stepErr != null ? stepErr : "Bounded handoff blocked: missing target",
                                false, "guard_bounded_handoff_invalid",
                                companion, currentTick, level
                            );
                            return;
                        }
                        if (!isContainerAccessAllowedForStep(nextStep, level)) {
                            pauseBlockedDispatch(
                                entry, curState, entry.state, true,
                                JobStatus.BLOCKED, PauseReason.PROTECTION_DENIED,
                                "Bounded handoff blocked: container access denied for next step",
                                false, "guard_bounded_handoff_access",
                                companion, currentTick, level
                            );
                            return;
                        }
                        ActionRegistry.ActionSpec nextSpec = ActionRegistry.get(nextStep.type());
                        if (nextSpec != null && (
                            (nextSpec.requiresBreakBudget() && remainingBreakBudgetForActive() <= 0)
                                || (nextSpec.requiresPlaceBudget() && remainingPlaceBudgetForActive() <= 0)
                        )) {
                            pauseBlockedDispatch(
                                entry, curState, entry.state, true,
                                JobStatus.PAUSED, PauseReason.BUDGET_EXHAUSTED,
                                "Bounded handoff blocked: budget exhausted for next step",
                                false, "guard_bounded_handoff_budget",
                                companion, currentTick, level
                            );
                            return;
                        }
                    }
                    UnresolvedDependencyGuard.GuardResult handoffGuard = UnresolvedDependencyGuard.checkSingleStep(
                        nextStep, entry.jobId, level, accessPolicy, companion, executor.getOpenContainerPos(),
                        journal.getAllUnresolvedFootprints(),
                        executor.executionMode(entry.jobId, nextStep, companion),
                        false
                    );
                    if (!handoffGuard.allowed()) {
                        boolean resumable = journal.hasPendingUnknown(entry.jobId);
                        pauseBlockedDispatch(
                            entry, curState, entry.state, isBoundedHandoffDispatch,
                            JobStatus.PAUSED, PauseReason.UNKNOWN_EFFECTS,
                            handoffGuard.reason(), resumable, "guard_handoff_blocked",
                            companion, currentTick, level
                        );
                    } else {
                        if (isBoundedHandoffDispatch) {
                            companion.releaseAutonomousMovement();
                        }
                        executor.startStep(entry.jobId, nextStep, currentTick);
                        ActionExecutor.TickOutcome firstTick = executor.tickActiveStep(server, level, companion, boundOwner, currentTick);
                        entry.pathClearBlocksUsed += executor.consumePathBlocksCleared();
                        lastExecStatus = firstTick.status();
                        lastExecDetail = firstTick.detail();
                        lastExecOpId = firstTick.opId();
                        if (lastExecStatus == StepExecutionStatus.OPPORTUNISTIC_PENDING) {
                            registerPendingProposalStopGen(entry, nextStep);
                        }
                    }
                }
            } else if (decision instanceof PlanDecision.Complete
                || decision instanceof PlanDecision.Pause
                || decision instanceof PlanDecision.Block
                || decision instanceof PlanDecision.Fail
                || decision instanceof PlanDecision.Stop
                || decision instanceof PlanDecision.Invalidate) {
                TransitionKind transitionKind = (decision instanceof PlanDecision.Complete)
                    ? TransitionKind.COMPLETE
                    : (decision instanceof PlanDecision.Pause ? TransitionKind.YIELD : TransitionKind.CANCEL_OR_INVALIDATE);
                cleanupStepTransition(transitionKind, companion);
                entry.settledAtMs = System.currentTimeMillis();
                if (decision instanceof PlanDecision.Stop) {
                    entry.stoppedAtTick = currentTick;
                }
                if (decision instanceof PlanDecision.Complete) {
                    completedJobIds.add(entry.jobId);
                }
                lastCompletedTaskDurationMs = Math.max(1L, entry.settledAtMs - entry.submittedAtMs);
                activeJobId = null;

                if (decision instanceof PlanDecision.Pause
                    && entry.state.getPauseReason() == PauseReason.UNKNOWN_EFFECTS
                    && entry.state.getResumableOnReceiptConfirmation()) {
                    if (!pausedWaitingJobIds.contains(entry.jobId)) {
                        pausedWaitingJobIds.addLast(entry.jobId);
                    }
                }
                if (decision instanceof PlanDecision.Complete
                    || decision instanceof PlanDecision.Fail
                    || decision instanceof PlanDecision.Stop
                    || decision instanceof PlanDecision.Invalidate
                    || decision instanceof PlanDecision.Block) {
                    clearJobVolatileState(entry);
                    if (!(decision instanceof PlanDecision.Stop)) {
                        opportunisticCoordinator.endJourney(entry.journeyId);
                    }
                    reservationLedger.release(entry.jobId);
                } else if (decision instanceof PlanDecision.Pause && !entry.state.getResumableOnReceiptConfirmation()) {
                    reservationLedger.release(entry.jobId);
                }
                if (decision instanceof PlanDecision.Stop || decision instanceof PlanDecision.Invalidate) {
                    notifyPersist = true;
                }

                JobStatus settledStatus = entry.state.getStatus();
                String eventType = switch (settledStatus) {
                    case COMPLETED -> "plan_completed";
                    case BLOCKED -> "plan_blocked";
                    case STOPPED -> "plan_stopped";
                    case FAILED, INVALIDATED, PAUSED -> "plan_paused";
                    default -> "plan_paused";
                };
                Map<String, Object> ev = new LinkedHashMap<>();
                ev.put("job_id", entry.jobId);
                ev.put("status", settledStatus.wire());
                ev.put("pause_reason", entry.state.getPauseReason() == null ? null : entry.state.getPauseReason().wire());
                ev.put("detail", entry.state.getDetail());
                ev.put("resumable", settledStatus == JobStatus.PAUSED && entry.state.getResumableOnReceiptConfirmation());
                ev.put("terminal", settledStatus.isTerminal());
                eventPublisher.publish(eventType, ev);

                // If an interleaved job settled, immediately return to the primary job instead of promoting another job
                if (activeInterleave != null && entry.jobId.equals(activeInterleave.getInterleavedJobId())) {
                    JobEntry primaryEntry = jobsById.get(activeInterleave.getPrimaryJobId());
                    if (primaryEntry != null && !(decision instanceof PlanDecision.Stop) && !(decision instanceof PlanDecision.Invalidate) && !stopped) {
                        returnFromInterleave(primaryEntry, entry, companion, "interleaved_settled", currentTick, level);
                    } else {
                        InterleaveScheduler.releaseInterleavedReservations(activeInterleave, reservationLedger);
                        activeInterleave = null;
                    }
                } else if (!stopped && !(decision instanceof PlanDecision.Stop) && !(decision instanceof PlanDecision.Invalidate)) {
                    // Advance queued / preempted jobs while persistently isolating all unresolved containers/items;
                    // never promote on stop/invalidate.
                    promoteNextEligibleJob(level, companion);
                }
                evictTerminalJobsIfNeeded();
            }
        }
        if (notifyPersist) {
            notifyStateChanged();
        }
    }

    private Set<String> collectWakeEventTags(@Nullable CompanionPlayer companion, Map<String, Integer> currentInv) {
        Set<String> tags = new HashSet<>(pendingWakeEventTags);
        pendingWakeEventTags.clear();

        if (lastObservedInventoryCounts != null) {
            Set<String> keys = new HashSet<>(lastObservedInventoryCounts.keySet());
            keys.addAll(currentInv.keySet());
            for (String itemId : keys) {
                int prev = lastObservedInventoryCounts.getOrDefault(itemId, 0);
                int now = currentInv.getOrDefault(itemId, 0);
                if (prev != now) {
                    tags.add("inventory_changed:" + itemId);
                }
            }
        }
        lastObservedInventoryCounts = currentInv;

        if (evidenceBus != null && companion != null && companion.containerMenu != companion.inventoryMenu) {
            long gen = evidenceBus.getCurrentMenuGeneration();
            Map<Integer, Integer> data = evidenceBus.getLatestMenuData(companion.containerMenu.containerId, gen);
            if (gen == lastObservedMenuGen && !data.equals(lastObservedMenuData)) {
                tags.add("menu_data_changed");
            }
            lastObservedMenuGen = gen;
            lastObservedMenuData = data == null ? Map.of() : Map.copyOf(data);
        } else {
            lastObservedMenuGen = -1L;
            lastObservedMenuData = Map.of();
        }

        if (companion != null && companion.containerMenu instanceof AbstractFurnaceMenu fm
            && fm.slots.size() > 2 && !fm.getSlot(2).getItem().isEmpty()) {
            tags.add("furnace_output_ready");
        }
        return Set.copyOf(tags);
    }

    private static boolean isPrimaryWakeReady(PlanState primaryState, Set<String> eventTags, boolean ownerNearby) {
        int idx = primaryState.getStepIndex();
        if (idx < 0 || idx >= primaryState.getSteps().size()) return false;
        PlanStepDto step = primaryState.getSteps().get(idx);
        if (!"wait".equals(step.type()) || step.wakeOn() == null || step.wakeOn().isBlank()) return false;
        String wake = step.wakeOn().trim().toLowerCase();
        if ("owner_nearby".equals(wake)) return ownerNearby;
        if ("menu_data_changed".equals(wake)) return eventTags.contains("menu_data_changed");
        if ("furnace_output_ready".equals(wake)) return eventTags.contains("furnace_output_ready");
        if (wake.startsWith("inventory_changed:")) {
            String target = wake.substring("inventory_changed:".length()).trim();
            if ("*".equals(target)) {
                return eventTags.stream().anyMatch(t -> t.startsWith("inventory_changed:"));
            }
            return eventTags.contains("inventory_changed:" + target);
        }
        return false;
    }

    private List<QueuedJobCandidate> buildInterleaveCandidates(
        @Nullable ServerLevel level,
        @Nullable CompanionPlayer companion,
        String dimId,
        Map<String, Set<String>> itemTags
    ) {
        List<QueuedJobCandidate> out = new ArrayList<>();
        List<OperationJournal.UnresolvedFootprint> unresolved = journal.getAllUnresolvedFootprints();
        BlockPosDto openPos = executor.getOpenContainerPos();
        int order = 0;
        for (String qid : queuedJobIds) {
            JobEntry qe = jobsById.get(qid);
            if (qe == null || qe.state.getStatus() != JobStatus.QUEUED) continue;
            List<PlanStepDto> steps = qe.state.getSteps();
            int start = Math.min(Math.max(0, qe.state.getStepIndex()), steps.size());
            List<PlanStepDto> remaining = steps.subList(start, steps.size());
            UnresolvedDependencyGuard.GuardResult guard = UnresolvedDependencyGuard.checkSteps(
                remaining, qe.jobId, level, accessPolicy, companion, openPos, unresolved,
                UnresolvedDependencyGuard.CheckMode.STATIC_PLAN, false
            );
            if (!guard.allowed()) {
                continue;
            }
            Map<String, Integer> req = new HashMap<>();
            accumulateDeclaredItems(remaining, req, Map.of(), itemTags);
            out.add(new QueuedJobCandidate(
                qe.state,
                Set.of(),
                order++,
                0,
                dimId,
                req,
                itemTags,
                true
            ));
        }
        return out;
    }

    private void returnFromInterleave(
        JobEntry primaryEntry,
        JobEntry interleavedEntry,
        @Nullable CompanionPlayer companion,
        String reason,
        long currentTick
    ) {
        returnFromInterleave(primaryEntry, interleavedEntry, companion, reason, currentTick, null);
    }

    private void yieldInterleavedEntryToQueue(JobEntry interleavedEntry, String detail, String rule) {
        interleavedEntry.state = interleavedEntry.state.recordDecision(
            JobStatus.QUEUED,
            null,
            detail,
            interleavedEntry.state.getStepIndex(),
            interleavedEntry.state.getCompletedSteps(),
            interleavedEntry.state.getExecutedActionCount(),
            interleavedEntry.state.getTicksElapsed(),
            false,
            -1L,
            interleavedEntry.state.getSteps(),
            interleavedEntry.state.getLoopIterations(),
            rule
        );
        syncDedup(interleavedEntry);
        if (!queuedJobIds.contains(interleavedEntry.jobId) && !preemptedJobIds.contains(interleavedEntry.jobId)) {
            queuedJobIds.addFirst(interleavedEntry.jobId);
        }
        updateQueueBlockState(interleavedEntry, QUEUED_REASON_BUSY, List.of(), NEXT_ACTION_WAIT_TURN, true);
    }

    private void returnFromInterleave(
        JobEntry primaryEntry,
        JobEntry interleavedEntry,
        @Nullable CompanionPlayer companion,
        String reason,
        long currentTick,
        @Nullable ServerLevel level
    ) {
        ActiveInterleave binding = this.activeInterleave;
        this.activeInterleave = null;
        if (binding == null) return;
        cleanupStepTransition(TransitionKind.YIELD, companion);
        if (companion != null && companion.containerMenu != companion.inventoryMenu
            && companion.containerMenu.getCarried().isEmpty()
            && canCloseOpenContainer(primaryEntry.jobId, level, companion)) {
            executor.closeOpenContainer(companion);
        }
        primaryEntry.state = InterleaveScheduler.restorePrimaryState(primaryEntry.state, binding);
        InterleaveScheduler.releaseInterleavedReservations(binding, reservationLedger);
        if (!interleavedEntry.jobId.equals(primaryEntry.jobId) && !interleavedEntry.state.getStatus().isSettled()) {
            yieldInterleavedEntryToQueue(
                interleavedEntry,
                "Yielded back to primary job " + primaryEntry.jobId + " (" + reason + ")",
                "yield_interleave"
            );
        }
        activeJobId = primaryEntry.jobId;
        updateQueueBlockState(primaryEntry, null, List.of(), null, false);
        lastExecStatus = StepExecutionStatus.IDLE;
        lastExecDetail = "";
        lastExecOpId = null;
        syncDedup(primaryEntry);
        eventPublisher.publish("interleave_returned", Map.of(
            "primary_job_id", primaryEntry.jobId,
            "interleaved_job_id", interleavedEntry.jobId,
            "reason", reason,
            "tick", currentTick
        ));
    }

    private boolean canCloseOpenContainer(
        @Nullable String jobId,
        @Nullable ServerLevel level,
        @Nullable CompanionPlayer companion
    ) {
        BlockPosDto openPos = executor.getOpenContainerPos();
        if (openPos == null) return true;
        PlanStepDto closeDummy = new PlanStepDto(
            "__close_guard", "close_container", null, null, null, null, null, null,
            null, null, null, null, null, null,
            List.of(), List.of(), List.of(), null, Map.of()
        );
        return UnresolvedDependencyGuard.checkSingleStep(
            closeDummy, jobId, level, accessPolicy, companion, openPos,
            journal.getAllUnresolvedFootprints(),
            UnresolvedDependencyGuard.CheckMode.BEFORE_EXECUTE,
            false
        ).allowed();
    }

    private void clearJobVolatileState(JobEntry entry) {
        entry.confirmedStepOutputs.clear();
        entry.pendingApprovedDetour = null;
        entry.activeDetourProposalId = null;
        entry.activeDetourMainTailSize = -1;
        entry.suspendedReceipt = null;
        entry.detourStripPending = false;
        entry.queuedReason = null;
        entry.blockingOps = List.of();
        entry.nextAction = null;
    }

    private void updateQueueBlockState(
        JobEntry entry,
        @Nullable String reason,
        @Nullable List<String> blockingOps,
        @Nullable String nextAction,
        boolean emitEvent
    ) {
        String prevReason = entry.queuedReason;
        List<String> prevOps = entry.blockingOps;
        String normReason = (reason == null || reason.isBlank()) ? null : reason;
        List<String> normOps = QUEUED_REASON_BLOCKED_UNRESOLVED.equals(normReason)
            ? UnresolvedDependencyGuard.boundOpIds(blockingOps)
            : List.of();
        String normNextAction = normReason == null ? null : nextAction;
        entry.queuedReason = normReason;
        entry.blockingOps = normOps;
        entry.nextAction = normNextAction;
        if (!emitEvent) return;
        if (prevReason == null && normReason == null) return;
        if (Objects.equals(prevReason, normReason) && Objects.equals(prevOps, normOps)) return;
        String eventType = QUEUED_REASON_BLOCKED_UNRESOLVED.equals(normReason) ? "plan_blocked" : "plan_queued";
        Map<String, Object> ev = new LinkedHashMap<>();
        ev.put("job_id", entry.jobId);
        ev.put("status", entry.state.getStatus().wire());
        ev.put("queued_reason", normReason);
        ev.put("blocking_ops", normOps);
        ev.put("next_action", normNextAction);
        eventPublisher.publish(eventType, ev);
    }

    private void refreshQueuedBlockStates(
        @Nullable ServerLevel level,
        @Nullable CompanionPlayer companion,
        List<OperationJournal.UnresolvedFootprint> unresolved
    ) {
        if (queuedJobIds.isEmpty() && preemptedJobIds.isEmpty()) return;
        boolean needCheck = !unresolved.isEmpty();
        if (!needCheck) {
            for (String qid : preemptedJobIds) {
                JobEntry qe = jobsById.get(qid);
                if (qe != null && (QUEUED_REASON_BLOCKED_UNRESOLVED.equals(qe.queuedReason) || !qe.blockingOps.isEmpty())) {
                    needCheck = true;
                    break;
                }
            }
        }
        if (!needCheck) {
            for (String qid : queuedJobIds) {
                JobEntry qe = jobsById.get(qid);
                if (qe != null && (QUEUED_REASON_BLOCKED_UNRESOLVED.equals(qe.queuedReason) || !qe.blockingOps.isEmpty())) {
                    needCheck = true;
                    break;
                }
            }
        }
        if (!needCheck) return;
        BlockPosDto openPos = executor.getOpenContainerPos();
        for (String qid : preemptedJobIds) {
            JobEntry qe = jobsById.get(qid);
            if (qe != null) refreshSingleQueuedBlockState(qe, level, companion, unresolved, openPos);
        }
        for (String qid : queuedJobIds) {
            JobEntry qe = jobsById.get(qid);
            if (qe != null) refreshSingleQueuedBlockState(qe, level, companion, unresolved, openPos);
        }
    }

    private void refreshSingleQueuedBlockState(
        JobEntry entry,
        @Nullable ServerLevel level,
        @Nullable CompanionPlayer companion,
        List<OperationJournal.UnresolvedFootprint> unresolved,
        BlockPosDto openPos
    ) {
        if (entry.state.getStatus().isTerminal()
            || entry.state.getStatus() == JobStatus.BLOCKED
            || (entry.state.getStatus() == JobStatus.PAUSED && !entry.state.getResumableOnReceiptConfirmation())) {
            return;
        }
        List<PlanStepDto> remaining = remainingStepsForPromotion(entry);
        boolean continuingCursor = entry.state.getResumableOnReceiptConfirmation() && !remaining.isEmpty()
            && executor.executionMode(entry.jobId, remaining.get(0), companion)
                == UnresolvedDependencyGuard.CheckMode.CONTINUE_CONFIRMED_CURSOR;
        UnresolvedDependencyGuard.GuardResult guard = continuingCursor
            ? UnresolvedDependencyGuard.checkSingleStep(remaining.get(0), entry.jobId, level, accessPolicy, companion,
                openPos, unresolved, UnresolvedDependencyGuard.CheckMode.CONTINUE_CONFIRMED_CURSOR, false)
            : UnresolvedDependencyGuard.checkSteps(remaining, entry.jobId, level, accessPolicy, companion, openPos, unresolved);
        if (!guard.allowed()) {
            reservationLedger.release(entry.jobId);
            updateQueueBlockState(entry, QUEUED_REASON_BLOCKED_UNRESOLVED, guard.blockingOpIds(), NEXT_ACTION_WAIT_EVIDENCE, true);
        } else if (QUEUED_REASON_BLOCKED_UNRESOLVED.equals(entry.queuedReason)) {
            updateQueueBlockState(entry, QUEUED_REASON_BUSY, List.of(), NEXT_ACTION_WAIT_TURN, true);
        }
    }

    private UnresolvedDependencyGuard.GuardResult tryAcquireAndHandover(
        JobEntry candidate,
        List<PlanStepDto> remainingSteps,
        boolean continuingCursor,
        @Nullable ServerLevel level,
        @Nullable CompanionPlayer companion,
        BlockPosDto openPos,
        List<OperationJournal.UnresolvedFootprint> unresolved,
        @Nullable Map<String, Integer> requiredItemsForFullCheck,
        @Nullable Map<String, Set<String>> extraItemTags,
        Runnable handoverAction
    ) {
        UnresolvedDependencyGuard.GuardResult guard = continuingCursor
            ? UnresolvedDependencyGuard.checkSingleStep(remainingSteps.get(0), candidate.jobId, level, accessPolicy, companion,
                openPos, unresolved, UnresolvedDependencyGuard.CheckMode.CONTINUE_CONFIRMED_CURSOR, false)
            : UnresolvedDependencyGuard.checkSteps(remainingSteps, candidate.jobId, level, accessPolicy, companion, openPos, unresolved);
        if (!guard.allowed()) {
            return guard;
        }
        Map<String, Integer> granted = computeDeclaredItemReservations(
            candidate.jobId, remainingSteps, companion, requiredItemsForFullCheck, extraItemTags
        );
        if (granted == null) {
            return new UnresolvedDependencyGuard.GuardResult(false, "INSUFFICIENT_STOCK", "Insufficient unreserved stock", List.of());
        }
        Map<String, Integer> prevReservations = reservationLedger.snapshot(candidate.jobId);
        try {
            reservationLedger.replace(candidate.jobId, granted);
            handoverAction.run();
        } catch (RuntimeException ex) {
            reservationLedger.replace(candidate.jobId, prevReservations);
            throw ex;
        }
        return UnresolvedDependencyGuard.GuardResult.ok();
    }

    private static PlanState stripNonInternalStepOutputs(PlanState state) {
        Map<String, Map<String, String>> existing = state.getStepOutputs();
        if (existing.isEmpty()) return state;
        Map<String, Map<String, String>> kept = new LinkedHashMap<>();
        for (var e : existing.entrySet()) {
            if (e.getKey().startsWith("__")) {
                kept.put(e.getKey(), e.getValue());
            }
        }
        if (kept.size() == existing.size()) return state;
        return state.withStepOutputs(Map.copyOf(kept));
    }

    private void invalidateStaleStepOutputs(
        JobEntry entry, @Nullable CompanionPlayer companion, @Nullable ServerLevel level, String worldId
    ) {
        if (entry.confirmedStepOutputs.isEmpty() && entry.state.getStepOutputs().isEmpty()) {
            return;
        }
        BlockPosDto openPos = executor.getOpenContainerPos();
        String curDim = AccessPolicy.dimensionIdOf(level);
        Set<String> invalidated = new HashSet<>();
        for (var e : entry.confirmedStepOutputs.entrySet()) {
            Map<String, String> out = e.getValue();
            String outWorld = out.get("world_id");
            if (outWorld != null && !outWorld.isBlank() && !outWorld.equals(worldId)) {
                invalidated.add(e.getKey());
                continue;
            }
            String outDim = out.get("dimension_id");
            if (outDim != null && !outDim.isBlank() && !outDim.equals(curDim)) {
                invalidated.add(e.getKey());
                continue;
            }
            if (out.containsKey("menu_gen")) {
                String rawPos = out.get("pos");
                BlockPosDto savedPos = null;
                if (rawPos != null && !rawPos.isBlank()) {
                    try {
                        savedPos = BlockPosDto.parseKey(rawPos);
                    } catch (IllegalArgumentException ignored) {
                        invalidated.add(e.getKey());
                        continue;
                    }
                }
                if (openPos == null || (savedPos != null && !savedPos.equals(openPos))) {
                    invalidated.add(e.getKey());
                    continue;
                }
                try {
                    long savedGen = Long.parseLong(out.get("menu_gen"));
                    if (companion == null || evidenceBus == null
                        || !evidenceBus.matchesOpenMenu(companion.containerMenu, savedGen)) {
                        invalidated.add(e.getKey());
                        continue;
                    }
                } catch (NumberFormatException ignored) {
                    invalidated.add(e.getKey());
                    continue;
                }
                BlockPosDto checkPos = savedPos != null ? savedPos : openPos;
                if (level != null && accessPolicy.checkContainerAccess(level, checkPos) != AccessPolicy.ContainerAccess.ALLOWED) {
                    invalidated.add(e.getKey());
                }
            }
        }
        if (!invalidated.isEmpty()) {
            for (String key : invalidated) {
                entry.confirmedStepOutputs.remove(key);
            }
            Map<String, Map<String, String>> stateOutputs = entry.state.getStepOutputs();
            boolean stateDirty = false;
            for (String key : invalidated) {
                if (stateOutputs.containsKey(key)) {
                    stateDirty = true;
                    break;
                }
            }
            if (stateDirty) {
                Map<String, Map<String, String>> cleaned = new LinkedHashMap<>(stateOutputs);
                for (String key : invalidated) {
                    cleaned.remove(key);
                }
                entry.state = entry.state.withStepOutputs(Map.copyOf(cleaned));
            }
        }
    }

    void recordConfirmedStepOutput(
        JobEntry entry,
        PlanStepDto completedStep,
        @Nullable String confirmedOpId,
        @Nullable ServerLevel level,
        String worldId,
        long currentTick
    ) {
        String stepId = completedStep.id();
        if (stepId == null || stepId.isBlank() || stepId.startsWith("__")) {
            return;
        }
        Map<String, String> out = new LinkedHashMap<>();
        out.put("job_id", entry.jobId);
        out.put("world_id", worldId);
        out.put("dimension_id", AccessPolicy.dimensionIdOf(level));
        out.put("tick", Long.toString(currentTick));

        if ("open_container".equals(completedStep.type())) {
            BlockPosDto openPos = executor.getOpenContainerPos();
            if (openPos != null
                && (level == null || accessPolicy.checkContainerAccess(level, openPos) == AccessPolicy.ContainerAccess.ALLOWED)) {
                out.put("pos", openPos.key());
                long menuGen = evidenceBus != null ? evidenceBus.getCurrentMenuGeneration() : 0L;
                out.put("menu_gen", Long.toString(menuGen));
            }
        }

        if (confirmedOpId != null && !confirmedOpId.isBlank()) {
            OperationJournal.OperationRecord op = journal.getOperation(confirmedOpId);
            if (op != null && op.effects == EffectsState.CONFIRMED
                && entry.jobId.equals(op.jobId) && stepId.equals(op.stepId)) {
                if (op.containerPos != null) {
                    out.putIfAbsent("pos", op.containerPos.key());
                }
                // A mixed allocation has a count but no single truthful item_id.
                if (op.priorAllocationCount == 0 && op.itemId != null && !op.itemId.isBlank() && !"minecraft:air".equals(op.itemId)) {
                    out.putIfAbsent("item_id", op.itemId);
                }
                int confirmedCount = switch (op.kind) {
                    case TAKE -> op.takenCount;
                    case PUT -> op.putCount;
                    case DROP -> op.droppedCount;
                    case DELIVER -> op.deliveredCount;
                    default -> 0;
                };
                if (confirmedCount > 0) {
                    out.putIfAbsent("count", Integer.toString(op.priorAllocationCount + confirmedCount));
                }
                if (op.dimensionId != null && !op.dimensionId.isBlank()) {
                    out.put("dimension_id", op.dimensionId);
                }
                if (op.menuGeneration > 0L
                    || op.kind == OperationJournal.OpKind.TAKE
                    || op.kind == OperationJournal.OpKind.PUT
                    || op.kind == OperationJournal.OpKind.MENU_CLICK
                    || op.kind == OperationJournal.OpKind.SMELT_LOAD
                    || op.kind == OperationJournal.OpKind.SMELT_COLLECT) {
                    out.putIfAbsent("menu_gen", Long.toString(op.menuGeneration));
                }
            }
        }
        entry.confirmedStepOutputs.put(stepId, Map.copyOf(out));
    }

    private static String proposalIdOfStep(PlanStepDto step) {
        return (step.proposalId() != null && !step.proposalId().isBlank()) ? step.proposalId().trim() : step.id();
    }

    private void registerPendingProposalStopGen(JobEntry entry, PlanStepDto step) {
        if (!"propose_opportunistic".equals(step.type())) return;
        String propId = proposalIdOfStep(step);
        String ownerUuidStr = ownerRegistry.getOwnerUuid() != null ? ownerRegistry.getOwnerUuid().toString() : null;
        if (ownerUuidStr == null) return;
        OpportunisticProposal pending = opportunisticCoordinator.getPendingProposal(ownerUuidStr);
        if (pending != null
            && pending.getJourneyId().equals(entry.journeyId)
            && pending.getKey().getProposalId().equals(propId)) {
            entry.registeredProposalIds.add(propId);
            opportunisticCoordinator.bindStopGeneration(pending.getKey(), entry.submittedStopGeneration);
        }
    }

    private void handleActiveDetourTick(JobEntry entry, @Nullable CompanionPlayer companion, boolean isStopped) {
        if (entry.activeDetourProposalId == null || entry.activeDetourMainTailSize < 0) return;
        PlanState cur = entry.state;
        int detourEnd = Math.max(0, cur.getSteps().size() - entry.activeDetourMainTailSize);
        if (cur.getStepIndex() >= detourEnd) {
            String finishedId = entry.activeDetourProposalId;
            entry.activeDetourProposalId = null;
            entry.activeDetourMainTailSize = -1;
            entry.detourStripPending = false;
            opportunisticCoordinator.finishActiveDetour(entry.journeyId);
            eventPublisher.publish("opportunistic_detour_finished", Map.of(
                "job_id", entry.jobId,
                "proposal_id", finishedId
            ));
            return;
        }
        if (!entry.detourStripPending) {
            DetourTickResult tickRes = opportunisticCoordinator.tickActiveDetour(entry.journeyId, 1, isStopped);
            if (!tickRes.getAllowedToContinue()) {
                entry.detourStripPending = true;
            }
        }
        if (entry.detourStripPending && !isStopped && !executor.hasInFlightWriteStep()) {
            int stripFrom = Math.min(cur.getStepIndex(), detourEnd);
            List<PlanStepDto> updatedSteps = new ArrayList<>(cur.getSteps().subList(0, stripFrom));
            updatedSteps.addAll(cur.getSteps().subList(detourEnd, cur.getSteps().size()));
            String exhaustedId = entry.activeDetourProposalId;
            entry.activeDetourProposalId = null;
            entry.activeDetourMainTailSize = -1;
            entry.detourStripPending = false;
            cleanupStepTransition(TransitionKind.YIELD, companion);
            entry.state = cur.recordDecision(
                JobStatus.RUNNING,
                null,
                "Opportunistic detour '" + exhaustedId + "' budget exhausted; resuming main journey",
                stripFrom,
                cur.getCompletedSteps(),
                cur.getExecutedActionCount(),
                cur.getTicksElapsed(),
                false,
                -1L,
                List.copyOf(updatedSteps),
                cur.getLoopIterations(),
                "opportunistic_detour_budget_exhausted"
            );
            lastExecStatus = StepExecutionStatus.IDLE;
            lastExecDetail = "";
            lastExecOpId = null;
            opportunisticCoordinator.finishActiveDetour(entry.journeyId);
            eventPublisher.publish("opportunistic_detour_budget_exhausted", Map.of(
                "job_id", entry.jobId,
                "proposal_id", exhaustedId
            ));
        }
    }

    private void trySpliceApprovedDetour(
        JobEntry entry,
        @Nullable ServerLevel level,
        String worldId,
        @Nullable CompanionPlayer companion
    ) {
        OpportunisticProposal detour = entry.pendingApprovedDetour;
        if (detour == null || entry.activeDetourProposalId != null || stopped || companion == null || !companion.isAlive()) {
            return;
        }
        if (detour.getStopGeneration() != this.stopGeneration || !detour.getKey().getWorldId().equals(worldId)) {
            entry.pendingApprovedDetour = null;
            opportunisticCoordinator.finishActiveDetour(entry.journeyId);
            return;
        }
        PlanState cur = entry.state;
        if (cur.getStatus().isTerminal() || cur.getStatus() == JobStatus.BLOCKED || cur.getStatus() == JobStatus.PAUSED) {
            entry.pendingApprovedDetour = null;
            opportunisticCoordinator.finishActiveDetour(entry.journeyId);
            return;
        }
        if (executor.hasInFlightWriteStep() || journal.hasUnsettledActiveOpForJob(entry.jobId)) {
            return;
        }
        if (companion.containerMenu != null && !companion.containerMenu.getCarried().isEmpty()) {
            return;
        }
        if (cur.getStepStarted()) {
            if (cur.getStepIndex() < 0 || cur.getStepIndex() >= cur.getSteps().size()) {
                return;
            }
            String activeType = cur.getSteps().get(cur.getStepIndex()).type();
            boolean safeToInterrupt = "move_to".equals(activeType)
                || "follow".equals(activeType)
                || "look_at".equals(activeType)
                || "wait".equals(activeType);
            if (!safeToInterrupt) {
                return;
            }
        }
        String validationErr = PlanEngine.validateSteps(detour.getSteps());
        UnresolvedDependencyGuard.GuardResult guard = UnresolvedDependencyGuard.checkSteps(
            detour.getSteps(), entry.jobId, level, accessPolicy, companion, executor.getOpenContainerPos(),
            journal.getAllUnresolvedFootprints(), UnresolvedDependencyGuard.CheckMode.STATIC_PLAN, false
        );
        if (validationErr != null || !guard.allowed()) {
            entry.pendingApprovedDetour = null;
            opportunisticCoordinator.finishActiveDetour(entry.journeyId);
            eventPublisher.publish("opportunistic_detour_rejected", Map.of(
                "job_id", entry.jobId,
                "proposal_id", detour.getKey().getProposalId(),
                "reason", validationErr != null ? validationErr : guard.reason()
            ));
            return;
        }
        int insertAt = Math.min(Math.max(0, cur.getStepIndex()), cur.getSteps().size());
        List<PlanStepDto> mainTail = cur.getSteps().subList(insertAt, cur.getSteps().size());
        List<PlanStepDto> spliced = new ArrayList<>(cur.getSteps().size() + detour.getSteps().size());
        spliced.addAll(cur.getSteps().subList(0, insertAt));
        spliced.addAll(detour.getSteps());
        spliced.addAll(mainTail);
        if (cur.getStepStarted()) {
            cleanupStepTransition(TransitionKind.YIELD, companion);
        }
        entry.pendingApprovedDetour = null;
        entry.activeDetourProposalId = detour.getKey().getProposalId();
        entry.activeDetourMainTailSize = mainTail.size();
        entry.detourStripPending = false;
        entry.state = cur.recordDecision(
            JobStatus.RUNNING,
            null,
            "Spliced approved opportunistic detour '" + entry.activeDetourProposalId + "'",
            insertAt,
            cur.getCompletedSteps(),
            cur.getExecutedActionCount(),
            cur.getTicksElapsed(),
            false,
            -1L,
            List.copyOf(spliced),
            cur.getLoopIterations(),
            "opportunistic_detour_started"
        );
        lastExecStatus = StepExecutionStatus.IDLE;
        lastExecDetail = "";
        lastExecOpId = null;
        eventPublisher.publish("opportunistic_detour_started", Map.of(
            "job_id", entry.jobId,
            "proposal_id", entry.activeDetourProposalId,
            "step_count", detour.getSteps().size()
        ));
    }

    private Map<String, Integer> computePendingOutgoingByItem() {
        Map<String, Integer> out = new HashMap<>();
        for (CompanionStore.UnresolvedOpRecord rec : journal.exportLiveBlockedUnresolvedRecords()) {
            if (rec.pendingUnknownCount() <= 0) continue;
            if (rec.itemId() == null || rec.itemId().isBlank() || "minecraft:air".equals(rec.itemId())) continue;
            String kind = rec.kind() == null ? "" : rec.kind().toLowerCase(Locale.ROOT);
            if ("put".equals(kind) || "drop".equals(kind) || "deliver".equals(kind)
                || "smelt_load".equals(kind) || "eat".equals(kind) || "use_item".equals(kind)) {
                out.merge(rec.itemId().trim(), rec.pendingUnknownCount(), Integer::sum);
            }
        }
        return out;
    }

    @Nullable
    private Map<String, Integer> computeDeclaredItemReservations(
        String jobId,
        List<PlanStepDto> steps,
        @Nullable CompanionPlayer companion,
        @Nullable Map<String, Integer> requiredItemsForFullCheck,
        @Nullable Map<String, Set<String>> extraItemTags
    ) {
        boolean hasSteps = steps != null && !steps.isEmpty();
        boolean hasRequired = requiredItemsForFullCheck != null && !requiredItemsForFullCheck.isEmpty();
        if (!hasSteps && !hasRequired) {
            return Map.of();
        }
        Map<String, Integer> stock = new HashMap<>();
        Map<String, Set<String>> itemTags = new HashMap<>();
        if (companion != null) {
            for (var item : CompanionLifecycle.snapshotInventory(companion)) {
                stock.merge(item.itemId(), item.count(), Integer::sum);
            }
            for (ItemStack st : companion.getInventory().items) {
                collectItemTags(st, itemTags);
            }
            for (ItemStack st : companion.getInventory().offhand) {
                collectItemTags(st, itemTags);
            }
        } else if (lastObservedInventoryCounts != null) {
            stock.putAll(lastObservedInventoryCounts);
        }
        if (extraItemTags != null) {
            for (var e : extraItemTags.entrySet()) {
                itemTags.putIfAbsent(e.getKey(), e.getValue());
            }
        }
        if (stock.isEmpty()) {
            return hasRequired ? null : Map.of();
        }
        Map<String, Integer> pendingOutgoing = computePendingOutgoingByItem();
        Map<String, Integer> availableForJob = reservationLedger.availableForJob(jobId, stock, pendingOutgoing);
        if (hasRequired) {
            for (var req : requiredItemsForFullCheck.entrySet()) {
                if (req.getValue() == null || req.getValue() <= 0) continue;
                if (ItemMatcher.countMatching(req.getKey(), availableForJob, itemTags) < req.getValue()) {
                    return null;
                }
            }
        }
        Map<String, Integer> requestedByItem = new HashMap<>();
        accumulateDeclaredItems(steps, requestedByItem, availableForJob, itemTags);
        if (requestedByItem.isEmpty()) {
            return Map.of();
        }
        Map<String, Integer> granted = new LinkedHashMap<>();
        for (var e : requestedByItem.entrySet()) {
            int avail = Math.max(0, availableForJob.getOrDefault(e.getKey(), 0));
            int take = Math.min(Math.max(0, e.getValue()), avail);
            if (take > 0) {
                granted.put(e.getKey(), take);
            }
        }
        return granted;
    }

    private void reserveDeclaredItemsForJob(String jobId, List<PlanStepDto> steps, @Nullable CompanionPlayer companion) {
        Map<String, Integer> granted = computeDeclaredItemReservations(jobId, steps, companion, null, null);
        if (granted != null) {
            reservationLedger.replace(jobId, granted);
        }
    }

    private static void accumulateDeclaredItems(
        List<PlanStepDto> steps,
        Map<String, Integer> out,
        Map<String, Integer> availableCounts,
        Map<String, Set<String>> itemTags
    ) {
        if (steps == null) return;
        for (PlanStepDto s : steps) {
            if (s == null) continue;
            if (Boolean.TRUE.equals(s.sourceRestricted())) continue;
            String type = s.type();
            boolean consumesInventory = "deliver_to_owner".equals(type)
                || "drop_item".equals(type)
                || ("transfer_item".equals(type) && "put".equalsIgnoreCase(s.direction()));
            if (consumesInventory) {
                int count = s.count() != null && s.count() > 0 ? s.count() : 1;
                if (s.itemId() != null && !s.itemId().isBlank() && !ItemMatcher.isTagSpec(s.itemId())) {
                    out.merge(s.itemId().trim(), count, Integer::sum);
                } else if (!availableCounts.isEmpty()) {
                    for (ItemAllocation alloc : ItemMatcher.resolveConcreteAllocations(
                        s.itemId(), s.itemTag(), availableCounts, itemTags, count
                    )) {
                        out.merge(alloc.getItemId(), alloc.getCount(), Integer::sum);
                    }
                }
            }
            accumulateDeclaredItems(s.thenSteps(), out, availableCounts, itemTags);
            accumulateDeclaredItems(s.elseSteps(), out, availableCounts, itemTags);
            accumulateDeclaredItems(s.bodySteps(), out, availableCounts, itemTags);
        }
    }

    private static void collectItemTags(ItemStack stack, Map<String, Set<String>> out) {
        if (stack == null || stack.isEmpty()) return;
        String itemId = io.github.zhangshaozaici.geminiovo.evidence.PacketEvidenceBus.itemIdOf(stack);
        if (out.containsKey(itemId)) return;
        Set<String> tags = new HashSet<>();
        stack.getTags().forEach(tk -> tags.add(tk.location().toString()));
        out.put(itemId, Set.copyOf(tags));
    }

    @Nullable
    public synchronized JobQuerySnapshot queryJob(@Nullable String jobId, @Nullable String requestId) {
        JobEntry entry = null;
        if (jobId != null && !jobId.isBlank()) {
            entry = jobsById.get(jobId);
        } else if (requestId != null && !requestId.isBlank()) {
            entry = jobsByRequestId.get(requestId);
        } else if (activeJobId != null) {
            entry = jobsById.get(activeJobId);
        }
        if (entry == null) {
            return null;
        }
        entry.mcpRoundtrips++;
        long durationMs = (entry.settledAtMs > 0 ? entry.settledAtMs : System.currentTimeMillis()) - entry.submittedAtMs;
        TaskMetricsView metrics = new TaskMetricsView(
            entry.modelWakeups,
            entry.mcpRoundtrips,
            Math.max(0L, durationMs),
            "unmeasured",
            "unmeasured"
        );
        return new JobQuerySnapshot(
            entry.jobId,
            entry.requestId,
            entry.state.getWorldId(),
            entry.state.getPlanRev(),
            entry.state.getStatus(),
            entry.state.getPauseReason(),
            entry.state.getDetail(),
            journal.buildJobReceipt(entry.jobId),
            entry.state.toDecisionTrace(),
            metrics,
            entry.queueStatusSummary()
        );
    }
}
