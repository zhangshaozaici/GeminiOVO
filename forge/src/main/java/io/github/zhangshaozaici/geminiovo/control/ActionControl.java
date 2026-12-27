package io.github.zhangshaozaici.geminiovo.control;

import io.github.zhangshaozaici.geminiovo.action.ActionExecutor;
import io.github.zhangshaozaici.geminiovo.action.ActionRegistry;
import io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer;
import io.github.zhangshaozaici.geminiovo.evidence.OperationJournal;
import io.github.zhangshaozaici.geminiovo.evidence.PacketEvidenceBus;
import io.github.zhangshaozaici.geminiovo.interaction.CraftingAndSmelting;
import io.github.zhangshaozaici.geminiovo.interaction.HarvestLoopPlanner;
import io.github.zhangshaozaici.geminiovo.interaction.WorldInteractions;
import io.github.zhangshaozaici.geminiovo.interaction.WorldInteractions.EffectOutcome;
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto;
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.DecisionTraceView;
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.EffectsState;
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.JobReceiptView;
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.JobStatus;
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.OperationReceiptView;
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PauseReason;
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanBudgetDto;
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanStepDto;
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.TaskMetricsView;
import io.github.zhangshaozaici.geminiovo.perception.BlockHistory;
import io.github.zhangshaozaici.geminiovo.perception.ObservationStore;
import io.github.zhangshaozaici.geminiovo.perception.WorldObservation;
import io.github.zhangshaozaici.geminiovo.planning.PlanDecision;
import io.github.zhangshaozaici.geminiovo.planning.Objective;
import io.github.zhangshaozaici.geminiovo.planning.PlanEngine;
import io.github.zhangshaozaici.geminiovo.planning.PlanDemand;
import io.github.zhangshaozaici.geminiovo.planning.PlanModifyResult;
import io.github.zhangshaozaici.geminiovo.planning.PlanState;
import io.github.zhangshaozaici.geminiovo.planning.PlanTickInput;
import io.github.zhangshaozaici.geminiovo.planning.PlanTickOutput;
import io.github.zhangshaozaici.geminiovo.planning.StepExecutionStatus;
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy;
import io.github.zhangshaozaici.geminiovo.protection.OwnerRegistry;
import io.github.zhangshaozaici.geminiovo.runtime.DiagnosticClock;
import io.github.zhangshaozaici.geminiovo.storage.CompanionStore;
import net.minecraft.resources.ResourceLocation;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.entity.Entity;
import net.minecraft.world.entity.item.ItemEntity;
import net.minecraft.world.level.entity.EntityTypeTest;
import net.minecraft.world.inventory.AbstractContainerMenu;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.phys.AABB;
import net.minecraftforge.registries.ForgeRegistries;

import javax.annotation.Nullable;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Collections;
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
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.concurrent.atomic.AtomicLong;
import java.util.function.BooleanSupplier;

/**
 * Single authoritative execution controller bridging Kotlin PlanEngine and Java ActionExecutor.
 * Provides FIFO queueing, priority preemption, one-shot cancellation, crash-safe stopped-todo
 * persistence, per-job break/place budgets, request dedup, and lock-free off-thread job queries.
 */
public final class ActionControl {
    private static final int MAX_RETAINED_TERMINAL_JOBS = 256;
    private static final int MAX_STOPPED_TODO_IDS = 256;

    public interface EventPublisher {
        void publish(String type, Map<String, Object> fields);
    }

    /** Optional test driver for exercising real onServerTick scheduling without constructing a live CompanionPlayer. */
    public interface StepDriver {
        ActionExecutor.TickOutcome tick(String jobId, int planRev, @Nullable PlanStepDto step, long currentTick);

        default void onLookahead(String jobId, int planRev, @Nullable PlanStepDto nextStep, long currentTick) {}
    }

    public static final int DEFAULT_LOCAL_WATCH_RECHECK_INTERVAL_TICKS = 5;
    public static final int DEFAULT_LOCAL_WATCH_MAX_CELLS_PER_TICK = 512;
    public static final int DEFAULT_LOCAL_WATCH_MAX_ENTITIES_PER_TICK = 64;
    public static final int MAX_LOCAL_WATCH_DIRTY_EVENTS = 256;
    private static final int MAX_LOCAL_WATCH_TIMING_SAMPLES = 2048;

    public enum LocalWatchMode {
        EVENT_ONLY,
        PERIODIC_ONLY,
        HYBRID
    }

    public record LocalWatchSpec(
        String wakeType,
        String dimensionId,
        @Nullable BlockPosDto center,
        int radius,
        Set<String> blockIds,
        @Nullable String entityType,
        @Nullable String entityUuid,
        @Nullable String itemId,
        @Nullable String itemTag
    ) {
        public LocalWatchSpec {
            wakeType = wakeType == null ? "" : wakeType.trim().toLowerCase(Locale.ROOT);
            dimensionId = AccessPolicy.normalizeDimension(dimensionId);
            radius = Math.max(0, radius);
            blockIds = blockIds == null ? Set.of() : Set.copyOf(blockIds);
        }

        public boolean isBlockWatch() {
            return "block_changed".equals(wakeType) || "block_present".equals(wakeType);
        }

        public boolean isChangeWatch() {
            return "block_changed".equals(wakeType);
        }

        public boolean isEntityOrDropWatch() {
            return "entity_present".equals(wakeType) || "drop_present".equals(wakeType);
        }

        public boolean overlapsPos(@Nullable String dim, @Nullable BlockPosDto pos) {
            if (pos == null || center == null) return false;
            if (!dimensionId.equals(AccessPolicy.normalizeDimension(dim))) return false;
            return Math.abs(pos.x() - center.x()) <= radius
                && Math.abs(pos.y() - center.y()) <= radius
                && Math.abs(pos.z() - center.z()) <= radius;
        }

        public boolean overlapsChunk(@Nullable String dim, int cx, int cz) {
            if (center == null) return false;
            if (!dimensionId.equals(AccessPolicy.normalizeDimension(dim))) return false;
            int minCx = (center.x() - radius) >> 4;
            int maxCx = (center.x() + radius) >> 4;
            int minCz = (center.z() - radius) >> 4;
            int maxCz = (center.z() + radius) >> 4;
            return cx >= minCx && cx <= maxCx && cz >= minCz && cz <= maxCz;
        }

        public String scopeKey() {
            String c = center == null ? "none" : center.key();
            return wakeType + ":" + dimensionId + "@" + c + ":r" + radius;
        }
    }

    public record LocalTargetEvalResult(
        WorldObservation.WatchEvalStatus status,
        @Nullable WorldObservation.LocalBlockSnapshot blockSnapshot,
        String detail,
        int scannedCount,
        boolean truncated,
        int unloadedChunks,
        int protectedCount,
        @Nullable BlockPosDto matchedPos,
        @Nullable String matchedId
    ) {}

    public interface LocalWatchProbe {
        String currentDimension();
        long policyVersion();

        LocalTargetEvalResult evaluateBlock(
            LocalWatchSpec spec,
            @Nullable WorldObservation.LocalBlockSnapshot previous,
            @Nullable Set<Long> dirtyChunks,
            @Nullable Set<BlockPosDto> dirtyPositions,
            long tick,
            int maxCellsBudget
        );

        LocalTargetEvalResult evaluateEntity(
            LocalWatchSpec spec,
            long tick,
            int maxEntitiesBudget
        );

        LocalTargetEvalResult evaluateDrop(
            LocalWatchSpec spec,
            long tick,
            int maxEntitiesBudget
        );
    }

    public record LocalWatchTelemetry(
        int activeWatchers,
        long totalChecks,
        long totalScans,
        long totalCellsOrEntitiesScanned,
        long maxSingleTickScanned,
        long totalDirtyEventsAccepted,
        long totalDirtyEventsDeduplicated,
        long totalDirtyEventsIgnoredPreReg,
        long totalPeriodicRechecks,
        long totalWakeups,
        long maxTickDurationNs,
        List<Long> tickDurationsNs
    ) {
        public LocalWatchTelemetry {
            tickDurationsNs = tickDurationsNs == null ? List.of() : List.copyOf(tickDurationsNs);
        }
    }

    private static final class ActiveLocalWatch {
        final String jobId;
        final int planRev;
        final String stepId;
        final LocalWatchSpec spec;
        final long policyVersion;
        final long registeredAtTick;
        @Nullable WorldObservation.LocalBlockSnapshot baselineSnapshot;
        @Nullable WorldObservation.LocalBlockSnapshot latestSnapshot;
        final Set<Long> dirtyChunks = new java.util.LinkedHashSet<>();
        final Set<BlockPosDto> dirtyPositions = new java.util.LinkedHashSet<>();
        boolean dirty = false;
        boolean dirtyOverflow = false;
        boolean policyRevoked = false;
        boolean dimensionInvalidated = false;
        long lastScanTick;
        Map<String, String> lastPayload = Map.of();

        ActiveLocalWatch(
            String jobId,
            int planRev,
            String stepId,
            LocalWatchSpec spec,
            long policyVersion,
            long registeredAtTick
        ) {
            this.jobId = jobId;
            this.planRev = planRev;
            this.stepId = stepId;
            this.spec = spec;
            this.policyVersion = policyVersion;
            this.registeredAtTick = registeredAtTick;
            this.lastScanTick = registeredAtTick;
        }

        boolean matches(String jobId, int planRev, @Nullable String stepId) {
            return this.jobId.equals(jobId) && this.planRev == planRev && Objects.equals(this.stepId, stepId);
        }
    }

    private static final class LocalWatchStats {
        long totalChecks = 0L;
        long totalScans = 0L;
        long totalCellsOrEntitiesScanned = 0L;
        long maxSingleTickScanned = 0L;
        long totalDirtyEventsAccepted = 0L;
        long totalDirtyEventsDeduplicated = 0L;
        long totalDirtyEventsIgnoredPreReg = 0L;
        long totalPeriodicRechecks = 0L;
        long totalWakeups = 0L;
        long maxTickDurationNs = 0L;
        final ArrayDeque<Long> tickDurationsNs = new ArrayDeque<>();

        void recordDuration(long ns) {
            if (ns > maxTickDurationNs) maxTickDurationNs = ns;
            if (tickDurationsNs.size() >= MAX_LOCAL_WATCH_TIMING_SAMPLES) {
                tickDurationsNs.pollFirst();
            }
            tickDurationsNs.addLast(ns);
        }

    }

    public static final String QUEUED_REASON_BUSY = "busy";
    public static final String QUEUED_REASON_DEFERRED_PREEMPT = "deferred_preempt";
    public static final String NEXT_ACTION_WAIT_TURN = "wait_for_turn";

    public record QueueStatusSummary(
        @Nullable String queuedReason,
        List<String> blockingOps,
        @Nullable String nextAction
    ) {
        public static final QueueStatusSummary NONE = new QueueStatusSummary(null, List.of(), null);

        public QueueStatusSummary {
            blockingOps = blockingOps == null ? List.of() : List.copyOf(blockingOps);
        }
    }

    private final ObjectiveController objectives = new ObjectiveController();

    public void invalidateRecipes() { objectives.invalidate(); }

    public static final class JobEntry {
        @Nullable private JobScope scope;
        @Nullable private BooleanSupplier ownerIntent;
        private boolean fromScene;
        @Nullable private BooleanSupplier directionCurrent;
        private final BlockGoals goals = new BlockGoals();
        @Nullable private BlockInput blockInput;
        @Nullable private BlockGoals.Report blockGoals;
        @Nullable private PositionSets batches;
        private Map<String, PositionSets.Published> positionSets = Map.of();
        private ObjectiveController.Memory objectiveMemory;
        private final Deque<Map<String, String>> attempts = new ArrayDeque<>();
        public final String jobId;
        public final String requestId;
        public final String payloadHash;
        public final long submittedAtMs;
        public final Map<String, Map<String, String>> confirmedStepOutputs = new LinkedHashMap<>();
        public long settledAtMs = -1L;
        public long stoppedAtTick = -1L;
        public int pathClearBlocksUsed = 0;
        public int modelWakeups = 1;
        public int mcpRoundtrips = 1;
        public PlanState state;
        @Nullable public String queuedReason = null;
        public List<String> blockingOps = List.of();
        @Nullable public String nextAction = null;
        @Nullable public HarvestLoopPlanner.HarvestSummary lastHarvestSummary = null;
        @Nullable private ActionExecutor.SuspendedStep suspendedStep;

        public QueueStatusSummary queueStatusSummary() {
            if (queuedReason == null && blockingOps.isEmpty() && nextAction == null) {
                return QueueStatusSummary.NONE;
            }
            return new QueueStatusSummary(queuedReason, blockingOps, nextAction);
        }

        public JobEntry(String jobId, String requestId, String payloadHash, long submittedAtMs, PlanState state) {
            this.jobId = jobId;
            this.requestId = requestId;
            this.payloadHash = payloadHash;
            this.submittedAtMs = submittedAtMs;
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


    public record ModifyOutcome(
        boolean ok,
        String errorCode,
        String message,
        String jobId,
        int planRev,
        int preservedCompletedSteps
    ) {}

    /** One occurrence, even when a loop reuses a step name. Navigation and hand swaps are separate operations. */
    public record BlockInput(int index, PlanStepDto step, String state, @Nullable String opId, @Nullable String actualBlock) {}

    /** Immutable admission identity and cells used so far. HTTP readers must not consult a live level. */
    public record JobScope(BlockHistory.Scope identity, List<BlockPosDto> targets, List<BlockPosDto> sources) {
        JobScope withSteps(List<PlanStepDto> steps) {
            return new JobScope(identity, steps.stream().map(PlanStepDto::targetPos)
                .filter(Objects::nonNull).distinct().toList(), sources);
        }

        JobScope withSource(List<BlockPosDto> cluster) {
            if (sources.containsAll(cluster)) return this;
            var cells = new java.util.LinkedHashSet<>(sources);
            cells.addAll(cluster);
            return new JobScope(identity, targets, List.copyOf(cells));
        }

        boolean matches(String world, String dimension, @Nullable UUID owner, @Nullable CompanionPlayer player) {
            return identity.world().equals(world) && identity.dimension().equals(dimension)
                && Objects.equals(identity.owner(), owner)
                && (player == null || identity.companion().equals(player.getUUID())
                    && identity.dimension().equals(AccessPolicy.dimensionIdOf(player.serverLevel())));
        }
    }

    /** Inputs frozen alongside the receipt, including remaining authorizations for the published revision. */
    public record DecisionInputs(@Nullable Objective objective, @Nullable PlanStepDto step, boolean started,
                                 @Nullable Integer remainingSteps, @Nullable Integer remainingTicks,
                                 boolean historyTruncated, @Nullable PlanDemand requirements,
                                 List<Map<String, String>> attempts) {
        static DecisionInputs from(JobEntry entry, boolean historyTruncated) {
            var state = entry.state;
            var budget = state.getBudget();
            int index = state.getStepIndex();
            var step = index >= 0 && index < state.getSteps().size() ? state.getSteps().get(index) : null;
            return new DecisionInputs(state.getObjective(), step, state.getStepStarted(),
                budget.maxSteps() > 0 ? Math.max(0, budget.maxSteps() - state.getExecutedActionCount()) : null,
                budget.maxTicks() > 0 ? Math.max(0, budget.maxTicks() - state.getTicksElapsed()) : null,
                historyTruncated, PlanDemand.remaining(state), List.copyOf(entry.attempts));
        }
    }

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
        int completedSteps, int totalSteps, int deliveryTarget,
        @Nullable String queuedReason,
        List<String> blockingOps,
        @Nullable String nextAction,
        @Nullable HarvestLoopPlanner.HarvestSummary harvestSummary,
        @Nullable String stepId,
        long capturedAtTick,
        long receiptVersion,
        @Nullable BlockGoals.Report blockGoals,
        Map<String, PositionSets.Published> positionSets,
        @Nullable BlockInput blockInput,
        @Nullable JobScope scope,
        @Nullable OperationJournal.BudgetBalance balance,
        @Nullable DecisionInputs decision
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
            TaskMetricsView metrics,
            int completedSteps, int totalSteps, int deliveryTarget,
            @Nullable String queuedReason,
            List<String> blockingOps,
            @Nullable String nextAction,
            @Nullable HarvestLoopPlanner.HarvestSummary harvestSummary,
            @Nullable String stepId
        ) {
            this(
                jobId, requestId, worldId, planRev, status, pauseReason, detail, receipt, decisionTrace, metrics,
                completedSteps, totalSteps, deliveryTarget, queuedReason, blockingOps, nextAction, harvestSummary, stepId,
                -1L, 0L, null, Map.of(), null, null, null, null
            );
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
            int completedSteps, int totalSteps, int deliveryTarget,
            @Nullable String queuedReason,
            List<String> blockingOps,
            @Nullable String nextAction
        ) {
            this(
                jobId, requestId, worldId, planRev, status, pauseReason, detail, receipt, decisionTrace, metrics,
                completedSteps, totalSteps, deliveryTarget, queuedReason, blockingOps, nextAction, null, null, -1L, 0L, null, Map.of(), null, null, null, null
            );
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
            int completedSteps, int totalSteps, int deliveryTarget,
            @Nullable QueueStatusSummary queueStatus
        ) {
            this(
                jobId, requestId, worldId, planRev, status, pauseReason, detail, receipt, decisionTrace, metrics, completedSteps, totalSteps, deliveryTarget,
                queueStatus == null ? null : queueStatus.queuedReason(),
                queueStatus == null ? List.of() : queueStatus.blockingOps(),
                queueStatus == null ? null : queueStatus.nextAction(),
                null, null, -1L, 0L, null, Map.of(), null, null, null, null
            );
        }
    }

    public static final class InventorySnapshotCache {
        public record CachedSnapshot(
            Map<String, Integer> counts,
            Map<String, Set<String>> tags,
            int timesChanged,
            long fingerprint,
            Map<String, Integer> mainCounts,
            Map<String, Integer> offhandCounts,
            int freeMainSlots,
            Map<String, Integer> partialStackSpaceByPlainItem,
            boolean anyTaggedStack,
            long tick
        ) {
            public CachedSnapshot(
                Map<String, Integer> counts,
                Map<String, Set<String>> tags,
                int timesChanged,
                long fingerprint
            ) {
                this(counts, tags, timesChanged, fingerprint, counts, Map.of(), 36, Map.of(), false, -1L);
            }
        }

        @Nullable private UUID companionUuid = null;
        @Nullable private CachedSnapshot cached = null;
        private long scanCount = 0L;

        public long getScanCount() {
            return scanCount;
        }

        public void clear() {
            companionUuid = null;
            cached = null;
        }

        public CachedSnapshot getOrBuild(@Nullable CompanionPlayer companion) {
            return getOrBuild(companion, -1L);
        }

        public static boolean canReuseSameTick(
            @Nullable CachedSnapshot cached,
            @Nullable UUID cachedUuid,
            @Nullable UUID requestUuid,
            int timesChanged,
            long currentTick
        ) {
            return currentTick >= 0L
                && cached != null
                && Objects.equals(cachedUuid, requestUuid)
                && cached.timesChanged() == timesChanged
                && cached.tick() == currentTick;
        }

        public CachedSnapshot getOrCompute(
            @Nullable UUID uuid,
            int timesChanged,
            long currentTick,
            java.util.function.LongSupplier fingerprintSupplier,
            java.util.function.Function<Long, CachedSnapshot> rebuild
        ) {
            if (canReuseSameTick(cached, companionUuid, uuid, timesChanged, currentTick)) {
                return cached;
            }
            scanCount++;
            long fp = fingerprintSupplier.getAsLong();
            if (cached != null
                && Objects.equals(companionUuid, uuid)
                && cached.timesChanged() == timesChanged
                && cached.fingerprint() == fp) {
                if (currentTick >= 0L && cached.tick() != currentTick) {
                    cached = new CachedSnapshot(
                        cached.counts(), cached.tags(), cached.timesChanged(), cached.fingerprint(),
                        cached.mainCounts(), cached.offhandCounts(), cached.freeMainSlots(),
                        cached.partialStackSpaceByPlainItem(), cached.anyTaggedStack(), currentTick
                    );
                }
                return cached;
            }
            cached = rebuild.apply(fp);
            companionUuid = uuid;
            return cached;
        }

        public CachedSnapshot getOrBuild(@Nullable CompanionPlayer companion, long currentTick) {
            if (companion == null) {
                return new CachedSnapshot(Map.of(), Map.of(), -1, 0L, Map.of(), Map.of(), 36, Map.of(), false, currentTick);
            }
            UUID uuid = companion.getUUID();
            var inv = companion.getInventory();
            int timesChanged = inv.getTimesChanged();
            return getOrCompute(
                uuid,
                timesChanged,
                currentTick,
                () -> computeFingerprint(inv.items, inv.offhand),
                fp -> {
                    Map<String, Integer> counts = new HashMap<>();
                    Map<String, Integer> mainCounts = new HashMap<>();
                    Map<String, Integer> offhandCounts = new HashMap<>();
                    Map<String, Set<String>> tags = new HashMap<>();
                    Map<String, Integer> partialSpace = new HashMap<>();
                    boolean anyTagged = false;
                    int freeMainSlots = 0;
                    List<ItemStack> main = inv.items;
                    for (int i = 0; i < main.size(); i++) {
                        ItemStack st = main.get(i);
                        if (st == null || st.isEmpty()) {
                            if (i < 36) freeMainSlots++;
                            continue;
                        }
                        String itemId = PacketEvidenceBus.itemIdOf(st);
                        int cnt = st.getCount();
                        counts.merge(itemId, cnt, Integer::sum);
                        mainCounts.merge(itemId, cnt, Integer::sum);
                        boolean tagged = st.hasTag();
                        if (tagged) anyTagged = true;
                        if (i < 36 && !tagged && st.getDamageValue() == 0 && cnt < st.getMaxStackSize()) {
                            partialSpace.merge(itemId, st.getMaxStackSize() - cnt, Integer::sum);
                        }
                        recordTags(st, itemId, tags);
                    }
                    for (ItemStack st : inv.offhand) {
                        if (st == null || st.isEmpty()) continue;
                        String itemId = PacketEvidenceBus.itemIdOf(st);
                        int cnt = st.getCount();
                        counts.merge(itemId, cnt, Integer::sum);
                        offhandCounts.merge(itemId, cnt, Integer::sum);
                        if (st.hasTag()) anyTagged = true;
                        recordTags(st, itemId, tags);
                    }
                    return new CachedSnapshot(
                        Map.copyOf(counts), Map.copyOf(tags), timesChanged, fp,
                        Map.copyOf(mainCounts), Map.copyOf(offhandCounts), freeMainSlots,
                        Map.copyOf(partialSpace), anyTagged, currentTick
                    );
                }
            );
        }

        private static long computeFingerprint(List<ItemStack> main, List<ItemStack> offhand) {
            long h = 1125899906842597L;
            for (ItemStack st : main) h = mixStack(h, st);
            h = 31L * h + 17L;
            for (ItemStack st : offhand) h = mixStack(h, st);
            return h;
        }

        private static long mixStack(long h, @Nullable ItemStack st) {
            if (st == null || st.isEmpty()) return 31L * h;
            h = 31L * h + System.identityHashCode(st.getItem());
            h = 31L * h + st.getCount();
            h = 31L * h + st.getDamageValue();
            h = 31L * h + (st.hasTag() ? Objects.hashCode(st.getTag()) : 0);
            return h;
        }

        private static void recordTags(ItemStack st, String itemId, Map<String, Set<String>> tags) {
            if (!tags.containsKey(itemId)) {
                Set<String> t = new HashSet<>();
                st.getTags().forEach(tk -> t.add(tk.location().toString()));
                tags.put(itemId, Set.copyOf(t));
            }
        }
    }

    private final OwnerRegistry ownerRegistry;
    private final AccessPolicy accessPolicy;
    private final OperationJournal journal;
    private final ActionExecutor executor;
    private final EventPublisher eventPublisher;
    private final RequestDedupIndex dedupIndex;
    private final List<Runnable> stateChangeListeners = new CopyOnWriteArrayList<>();

    private final String sessionToken = UUID.randomUUID().toString().substring(0, 8);
    private final AtomicLong jobSeq = new AtomicLong(1);
    private final Map<String, JobEntry> jobsById = new LinkedHashMap<>();
    private final Map<String, JobEntry> jobsByRequestId = new LinkedHashMap<>();
    private final ConcurrentHashMap<String, JobQuerySnapshot> publishedJobSnapshots = new ConcurrentHashMap<>();
    private final Map<String, Integer> pendingByJob = new LinkedHashMap<>();
    private final ConcurrentHashMap<String, String> publishedJobIdByRequestId = new ConcurrentHashMap<>();
    private volatile @Nullable String publishedActiveJobId = null;
    @Nullable private String lastSettledJobId;
    private final Deque<String> queuedJobIds = new ArrayDeque<>();
    private final Deque<String> preemptedJobIds = new ArrayDeque<>();
    private final List<String> stoppedTodoJobIds = new ArrayList<>();
    private final Map<String, CompanionStore.StoppedTodoRecord> persistedTodosByJobId = new LinkedHashMap<>();
    private final InventorySnapshotCache inventorySnapshotCache = new InventorySnapshotCache();

    @Nullable private PacketEvidenceBus evidenceBus = null;
    @Nullable private StepDriver stepDriverForTest = null;
    @Nullable private LocalWatchProbe localWatchProbeForTest = null;
    @Nullable private ObservationStore externalObservationStore = null;
    private final ObservationStore internalLocalWatchStore = new ObservationStore();
    private LocalWatchMode localWatchMode = LocalWatchMode.HYBRID;
    private int localWatchRecheckIntervalTicks = DEFAULT_LOCAL_WATCH_RECHECK_INTERVAL_TICKS;
    private int localWatchMaxCellsPerTick = DEFAULT_LOCAL_WATCH_MAX_CELLS_PER_TICK;
    private int localWatchMaxEntitiesPerTick = DEFAULT_LOCAL_WATCH_MAX_ENTITIES_PER_TICK;
    @Nullable private volatile ActiveLocalWatch activeLocalWatch = null;
    private final LocalWatchStats localWatchStats = new LocalWatchStats();
    private final DiagnosticClock diagnostics;
    @Nullable private java.util.function.ToLongBiFunction<String, JobReceiptView> receiptVersionSupplier = null;
    private final Map<String, LocalReceiptVersion> localReceiptVersions = new HashMap<>();
    @Nullable private Map<String, Integer> lastObservedInventoryCounts = null;
    private long inventoryChangeSeq = 0L;
    private long menuChangeSeq = 0L;
    private long lastObservedFurnaceMenuGen = -1L;
    private String lastObservedFurnaceState = "";
    @Nullable private CraftingAndSmelting.SmeltingLayout lastWakeSmeltLayout = null;
    @Nullable private AbstractContainerMenu lastWakeSmeltMenu = null;
    private int lastWakeSmeltContainerId = -1;
    private int lastWakeSmeltSlotCount = -1;
    private long lastServerTick = 0L;
    @Nullable private String activeJobId = null;

    private record LocalReceiptVersion(JobReceiptView lastRef, long version) {}
    // Only true while unwinding the active input stack. This is never an admission or restart condition.
    private boolean cancelling;
    private long stopGeneration = 0L;
    private volatile long submissionEpoch;

    public long submissionEpoch() { return submissionEpoch; }
    private long lastStopTick = -1L;
    private double lastStopLatencyMs = 0.0;
    private long lastStopLatencyTicks = 0L;
    private long lastCompletedTaskDurationMs = 0L;
    private StepExecutionStatus lastExecStatus = StepExecutionStatus.IDLE;
    private String lastExecDetail = "";
    @Nullable private String lastExecOpId = null;
    private long lastExecStatusTick = Long.MIN_VALUE;

    private void setLastExecOutcome(JobEntry entry, ActionExecutor.TickOutcome outcome, long currentTick) {
        this.lastExecStatus = outcome.status();
        this.lastExecDetail = outcome.detail();
        this.lastExecOpId = outcome.opId();
        this.lastExecStatusTick = currentTick;
        int index = entry.state.getStepIndex();
        var input = entry.blockInput;
        if (input == null || input.index() != index) return;
        if (outcome.blockEffect() == EffectOutcome.DELAYED_IN_PROGRESS) {
            entry.blockInput = new BlockInput(index, input.step(), "in_progress", null, null);
        } else if (outcome.observedBlock() != null) {
            entry.blockInput = new BlockInput(index, input.step(), "not_issued", null, outcome.observedBlock());
        }
        if (lastExecOpId != null) {
            var op = findReceiptOp(journal.buildJobReceipt(entry.jobId), lastExecOpId);
            if (op != null && input.step().id().equals(op.stepId()) && input.step().blockInputKind().equals(op.kind())) {
                String state = op.effects().wire();
                if (outcome.blockEffect() == EffectOutcome.ACCEPTED_ONLY) state = "accepted";
                if (outcome.blockEffect() == EffectOutcome.NOT_ISSUED) state = "not_issued";
                entry.blockInput = new BlockInput(index, input.step(), state, op.opId(), null);
                if (input.step().ensureBlock()) entry.goals.record(index, op);
            }
        }
    }

    private void clearLastExecStatus() {
        this.lastExecStatus = StepExecutionStatus.IDLE;
        this.lastExecDetail = "";
        this.lastExecOpId = null;
        this.lastExecStatusTick = Long.MIN_VALUE;
    }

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
        this(ownerRegistry, accessPolicy, journal, executor, eventPublisher, maxDedupEntries, new DiagnosticClock());
    }

    public ActionControl(
        OwnerRegistry ownerRegistry,
        AccessPolicy accessPolicy,
        OperationJournal journal,
        ActionExecutor executor,
        EventPublisher eventPublisher,
        int maxDedupEntries,
        DiagnosticClock diagnostics
    ) {
        this.diagnostics = diagnostics;
        this.ownerRegistry = ownerRegistry;
        this.accessPolicy = accessPolicy;
        this.journal = journal;
        this.executor = executor;
        this.eventPublisher = eventPublisher;
        this.dedupIndex = new RequestDedupIndex(maxDedupEntries);
        this.journal.setDeliveryListener(this::onDeliveryChanged);
        this.journal.setCursorReturnListener(this::onCursorReturned);
        this.executor.setBudgetSupplier(this::remainingBreakBudgetForActive, this::remainingPlaceBudgetForActive);
        this.executor.setPendingSteps(this::pendingStepsForActive);
        this.executor.setMenuSourceListener(this::recordMenuSource);
        this.accessPolicy.addChangeListener(this::onLocalWatchPolicyChanged);
    }

    private void onLocalWatchPolicyChanged() {
        internalLocalWatchStore.invalidateAll();
        synchronized (this) {
            if (activeLocalWatch != null) {
                activeLocalWatch.policyRevoked = true;
                activeLocalWatch.baselineSnapshot = null;
                activeLocalWatch.latestSnapshot = null;
            }
        }
    }

    private ObservationStore activeLocalWatchStore() {
        return externalObservationStore != null ? externalObservationStore : internalLocalWatchStore;
    }

    public synchronized void setObservationStore(@Nullable ObservationStore store) {
        this.externalObservationStore = store;
    }

    public synchronized void setLocalWatchMode(LocalWatchMode mode) {
        this.localWatchMode = mode == null ? LocalWatchMode.HYBRID : mode;
    }

    public synchronized void setLocalWatchRecheckIntervalTicks(int ticks) {
        this.localWatchRecheckIntervalTicks = Math.max(1, ticks);
    }

    public synchronized void setLocalWatchMaxCellsPerTick(int maxCells) {
        this.localWatchMaxCellsPerTick = Math.max(1, maxCells);
    }

    public synchronized void setLocalWatchMaxEntitiesPerTick(int maxEntities) {
        this.localWatchMaxEntitiesPerTick = Math.max(1, maxEntities);
    }

    public synchronized void setLocalWatchProbeForTest(@Nullable LocalWatchProbe probe) {
        this.localWatchProbeForTest = probe;
    }

    public boolean hasActiveLocalWatch() {
        return activeLocalWatch != null;
    }

    public synchronized int getActiveLocalWatchCount() {
        return activeLocalWatch == null ? 0 : 1;
    }

    public synchronized LocalWatchTelemetry getLocalWatchTelemetry() {
        return new LocalWatchTelemetry(
            activeLocalWatch == null ? 0 : 1,
            localWatchStats.totalChecks,
            localWatchStats.totalScans,
            localWatchStats.totalCellsOrEntitiesScanned,
            localWatchStats.maxSingleTickScanned,
            localWatchStats.totalDirtyEventsAccepted,
            localWatchStats.totalDirtyEventsDeduplicated,
            localWatchStats.totalDirtyEventsIgnoredPreReg,
            localWatchStats.totalPeriodicRechecks,
            localWatchStats.totalWakeups,
            localWatchStats.maxTickDurationNs,
            List.copyOf(localWatchStats.tickDurationsNs)
        );
    }

    public synchronized void notifyLocalBlockChanged(@Nullable String dimensionId, @Nullable BlockPosDto pos) {
        if (pos == null) return;
        activeLocalWatchStore().invalidateLocalWatchChunk(dimensionId, pos.x() >> 4, pos.z() >> 4);
        ActiveLocalWatch watch = activeLocalWatch;
        if (watch == null) {
            localWatchStats.totalDirtyEventsIgnoredPreReg++;
            return;
        }
        if (!watch.spec.isBlockWatch() || !watch.spec.overlapsPos(dimensionId, pos)) {
            return;
        }
        if (watch.dirtyOverflow) {
            localWatchStats.totalDirtyEventsDeduplicated++;
            return;
        }
        if (!watch.dirtyPositions.add(pos)) {
            localWatchStats.totalDirtyEventsDeduplicated++;
            return;
        }
        if (watch.dirtyPositions.size() > MAX_LOCAL_WATCH_DIRTY_EVENTS) {
            watch.dirtyPositions.clear();
            watch.dirtyChunks.clear();
            watch.dirtyOverflow = true;
        }
        watch.dirty = true;
        localWatchStats.totalDirtyEventsAccepted++;
    }

    public synchronized void notifyLocalChunkDirty(@Nullable String dimensionId, int cx, int cz) {
        activeLocalWatchStore().invalidateLocalWatchChunk(dimensionId, cx, cz);
        ActiveLocalWatch watch = activeLocalWatch;
        if (watch == null) {
            localWatchStats.totalDirtyEventsIgnoredPreReg++;
            return;
        }
        if (!watch.spec.isBlockWatch() || !watch.spec.overlapsChunk(dimensionId, cx, cz)) {
            return;
        }
        long ck = WorldObservation.LocalWatchScope.packChunkKey(cx, cz);
        if (watch.dirtyOverflow || !watch.dirtyChunks.add(ck)) {
            localWatchStats.totalDirtyEventsDeduplicated++;
            return;
        }
        if (watch.dirtyChunks.size() > MAX_LOCAL_WATCH_DIRTY_EVENTS) {
            watch.dirtyChunks.clear();
            watch.dirtyPositions.clear();
            watch.dirtyOverflow = true;
        }
        watch.dirty = true;
        localWatchStats.totalDirtyEventsAccepted++;
    }

    public synchronized void notifyLocalChunkUnloaded(@Nullable String dimensionId, int cx, int cz) {
        notifyLocalChunkDirty(dimensionId, cx, cz);
    }

    public synchronized void notifyLocalEntityChanged(@Nullable String dimensionId, @Nullable BlockPosDto pos) {
        ActiveLocalWatch watch = activeLocalWatch;
        if (watch == null) {
            localWatchStats.totalDirtyEventsIgnoredPreReg++;
            return;
        }
        if (!watch.spec.isEntityOrDropWatch()) {
            return;
        }
        if (pos != null && !watch.spec.overlapsPos(dimensionId, pos)) {
            return;
        }
        if (watch.dirty) {
            localWatchStats.totalDirtyEventsDeduplicated++;
            return;
        }
        watch.dirty = true;
        localWatchStats.totalDirtyEventsAccepted++;
    }

    public synchronized void notifyDimensionChanged(@Nullable String newDimensionId) {
        String normNew = AccessPolicy.normalizeDimension(newDimensionId);
        ActiveLocalWatch watch = activeLocalWatch;
        if (watch != null && !normNew.equals(watch.spec.dimensionId())) {
            activeLocalWatchStore().invalidateLocalWatchDimension(watch.spec.dimensionId());
            watch.dimensionInvalidated = true;
            watch.baselineSnapshot = null;
            watch.latestSnapshot = null;
        }
    }

    private void clearLocalWatch() {
        activeLocalWatch = null;
    }

    private void clearLocalWatchIfNot(String jobId, int planRev, @Nullable String stepId) {
        if (activeLocalWatch != null && !activeLocalWatch.matches(jobId, planRev, stepId)) {
            activeLocalWatch = null;
        }
    }

    private synchronized void onCursorReturned(String jobId) {
        var entry = jobsById.get(jobId);
        if (entry != null) publishJobSnapshot(entry);
    }

    private void onDeliveryChanged(String jobId, long pickupTick) {
        boolean durable;
        synchronized (this) {
            JobEntry entry = jobsById.get(jobId);
            if (entry == null) return;
            lastServerTick = Math.max(lastServerTick, pickupTick);
            publishJobSnapshot(entry);
            durable = stoppedTodoJobIds.contains(jobId) || pendingByJob.containsKey(jobId) || entry.state.getStatus().isSettled();
            JobQuerySnapshot snap = publishedJobSnapshots.get(jobId);
            var receipt = snap.receipt();
            int delivered = receipt.deliveredCount();
            int target = snap.deliveryTarget();
            int pending = receipt.pendingUnknownCount();
            Map<String, Object> fields = new LinkedHashMap<>();
            fields.put("job_id", jobId);
            fields.put("delivered_count", delivered);
            fields.put("pending_unknown_count", pending);
            fields.put("target", target);
            fields.put("received", delivered);
            fields.put("remaining", Math.max(0, target - delivered));
            fields.put("pending", pending);
            eventPublisher.publish("delivery_updated", fields);
        }
        if (durable) notifyStateChanged();
    }

    private synchronized List<PlanStepDto> pendingStepsForActive() {
        JobEntry entry = activeJobId == null ? null : jobsById.get(activeJobId);
        if (entry == null) return List.of();
        var steps = entry.state.getSteps();
        int next = entry.state.getStepIndex() + 1;
        return next >= steps.size() ? List.of() : steps.subList(next, steps.size());
    }

    private synchronized int remainingBreakBudgetForActive() {
        if (activeJobId == null) return 0;
        JobEntry entry = jobsById.get(activeJobId);
        if (entry == null) return 0;
        return Math.max(0, entry.state.getBudget().breakBudget() - journal.getBreakBudgetUsed(activeJobId) - entry.pathClearBlocksUsed);
    }

    private synchronized int remainingPlaceBudgetForActive() {
        if (activeJobId == null) return 0;
        JobEntry entry = jobsById.get(activeJobId);
        if (entry == null) return 0;
        return Math.max(0, entry.state.getBudget().placeBudget() - journal.getPlaceBudgetUsed(activeJobId));
    }

    public void setEvidenceBus(@Nullable PacketEvidenceBus evidenceBus) {
        this.evidenceBus = evidenceBus;
        executor.setRuntimeContext(evidenceBus, this::isStopped);
    }

    public void setReceiptVersionSupplier(@Nullable java.util.function.ToLongBiFunction<String, JobReceiptView> supplier) {
        this.receiptVersionSupplier = supplier;
    }

    private long computeReceiptVersion(String jobId, JobReceiptView receipt) {
        java.util.function.ToLongBiFunction<String, JobReceiptView> sup = this.receiptVersionSupplier;
        if (sup != null) {
            return sup.applyAsLong(jobId, receipt);
        }
        LocalReceiptVersion prev = localReceiptVersions.get(jobId);
        if (prev != null && prev.lastRef() == receipt) {
            return prev.version();
        }
        long next = prev == null ? receipt.operations().size() : Math.max(prev.version() + 1L, receipt.operations().size());
        localReceiptVersions.put(jobId, new LocalReceiptVersion(receipt, next));
        return next;
    }

    public synchronized boolean hasInFlightWriteStep() {
        return executor.hasInFlightWriteStep();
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

    public synchronized BlockHistory.Scope recordBatchWrite(BlockHistory.Scope current, OperationJournal.BlockWrite write) {
        JobEntry entry = jobsById.get(write.jobId());
        var scope = entry != null && entry.scope != null ? entry.scope.identity() : current;
        if (entry != null && entry.batches != null) entry.batches.record(scope, write);
        return scope;
    }

    private void publishJobSnapshot(@Nullable JobEntry entry) {
        if (entry == null) return;
        long durationMs = (entry.settledAtMs > 0 ? entry.settledAtMs : System.currentTimeMillis()) - entry.submittedAtMs;
        TaskMetricsView metrics = new TaskMetricsView(
            entry.modelWakeups, entry.mcpRoundtrips, Math.max(0L, durationMs), "unmeasured", "unmeasured"
        );
        JobReceiptView receipt = entry.state.taskReceipt(journal.buildJobReceipt(entry.jobId));
        long receiptVersion = computeReceiptVersion(entry.jobId, receipt);
        if (entry.batches != null && entry.state.getStatus().isSettled() && entry.positionSets.isEmpty()) {
            entry.positionSets = entry.batches.publish(entry.jobId, entry.state.getPlanRev(), entry.blockGoals);
            entry.batches = null;
        }
        JobQuerySnapshot snap = new JobQuerySnapshot(
            entry.jobId,
            entry.requestId,
            entry.state.getWorldId(),
            entry.state.getPlanRev(),
            entry.state.getStatus(),
            entry.state.getPauseReason(),
            entry.state.getDetail(),
            receipt,
            entry.state.toDecisionTrace(),
            metrics,
            entry.state.getCompletedSteps(), entry.state.getSteps().size(), entry.state.getDeliveryTarget(),
            entry.queueStatusSummary().queuedReason(),
            entry.queueStatusSummary().blockingOps(),
            entry.queueStatusSummary().nextAction(),
            entry.lastHarvestSummary,
            entry.state.getStepIndex() >= 0 && entry.state.getStepIndex() < entry.state.getSteps().size()
                ? entry.state.getSteps().get(entry.state.getStepIndex()).id() : null,
            lastServerTick,
            receiptVersion,
            entry.blockGoals, entry.positionSets, entry.blockInput, entry.scope,
            journal.budgetBalance(entry.jobId, entry.state.getBudget().breakBudget() - entry.pathClearBlocksUsed,
                entry.state.getBudget().placeBudget()), DecisionInputs.from(entry, journal.historyTruncated(entry.jobId))
        );
        publishedJobSnapshots.put(entry.jobId, snap);
        // Only the foreground transition changes the default decision. A later pickup,
        // query, or cancellation of a queued job must not replace it.
        if (snap.status().isSettled() && entry.jobId.equals(publishedActiveJobId)) {
            lastSettledJobId = entry.jobId;
        }
        if (snap.receipt().pendingUnknownCount() > 0) {
            pendingByJob.put(entry.jobId, snap.receipt().pendingUnknownCount());
        } else {
            pendingByJob.remove(entry.jobId);
        }
        if (entry.requestId != null && !entry.requestId.isBlank()) {
            publishedJobIdByRequestId.put(entry.requestId, entry.jobId);
        }
        publishedActiveJobId = getActiveJobId();
    }

    private void syncDedup(JobEntry entry) {
        if (entry.state.getStatus().isSettled()) journal.interruptTransfer(entry.jobId);
        // Out-of-band cancellation can interrupt the gap between the native call and
        // the next planning tick. Retain confirmed operations but make no live-state
        // claims after the world has gone away or the owner has stopped the job.
        if (entry.blockGoals == null && (entry.state.getStatus() == JobStatus.STOPPED
            || entry.state.getStatus() == JobStatus.INVALIDATED)) {
            var budget = entry.state.getBudget();
            entry.blockGoals = entry.goals.review(entry.state.getSteps(), null, accessPolicy,
                Math.max(0, budget.breakBudget() - journal.getBreakBudgetUsed(entry.jobId) - entry.pathClearBlocksUsed),
                Math.max(0, budget.placeBudget() - journal.getPlaceBudgetUsed(entry.jobId)));
        }
        dedupIndex.updateStatus(entry.requestId, entry.state.getPlanRev(), entry.state.getStatus());
        publishJobSnapshot(entry);
    }

    public synchronized boolean isStopped() { return cancelling; }
    public synchronized long getStopGeneration() { return stopGeneration; }
    public synchronized double getLastStopLatencyMs() { return lastStopLatencyMs; }
    public synchronized long getLastStopLatencyTicks() { return lastStopLatencyTicks; }

    public synchronized long getLastExecStatusTick() { return lastExecStatusTick; }

    public synchronized void setStepDriverForTest(@Nullable StepDriver driver) {
        this.stepDriverForTest = driver;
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
        return (entry == null || entry.state.getStatus().isSettled()) ? null : activeJobId;
    }

    public synchronized boolean isExplicitEatActive() {
        return isActiveStepType("eat");
    }

    public synchronized boolean isAttackActive() {
        return isActiveStepType("attack_entity");
    }

    public synchronized boolean isActiveJobClearAllowed() {
        PlanStepDto step = activeStepOrNull();
        return step != null && Boolean.TRUE.equals(step.allowClear()) && directionCurrent(jobsById.get(activeJobId));
    }

    public synchronized int getActiveJobRemainingBreakBudget() {
        return remainingBreakBudgetForActive();
    }

    public synchronized InventorySnapshotCache.CachedSnapshot inventorySnapshot(CompanionPlayer companion) {
        return inventorySnapshotCache.getOrBuild(companion);
    }

    private boolean isActiveStepType(String type) {
        PlanStepDto step = activeStepOrNull();
        return step != null && type.equals(step.type());
    }

    @Nullable
    private PlanStepDto activeStepOrNull() {
        if (activeJobId == null) return null;
        JobEntry entry = jobsById.get(activeJobId);
        if (entry == null || entry.state.getStatus().isSettled()) return null;
        int idx = entry.state.getStepIndex();
        var steps = entry.state.getSteps();
        return (idx >= 0 && idx < steps.size()) ? steps.get(idx) : null;
    }

    private static boolean isEntryStepType(JobEntry entry, String type) {
        int idx = entry.state.getStepIndex();
        var steps = entry.state.getSteps();
        return idx >= 0 && idx < steps.size() && type.equals(steps.get(idx).type());
    }

    private void captureHarvestSummaryIfActive(JobEntry entry) {
        HarvestLoopPlanner.HarvestSummary hs = executor.getLastHarvestSummary();
        if (hs != null && isEntryStepType(entry, "harvest_blocks")) {
            entry.lastHarvestSummary = hs;
        }
    }

    public synchronized List<String> listQueuedJobIds() { return List.copyOf(queuedJobIds); }
    public synchronized List<String> listStoppedTodoJobIds() { return List.copyOf(stoppedTodoJobIds); }

    public void restoreHistory(
        long stopGeneration,
        List<CompanionStore.StoppedTodoRecord> todos
    ) {
        synchronized (this) {
            this.stopGeneration = Math.max(0L, stopGeneration);
            this.activeJobId = null;
            this.lastSettledJobId = null;
            this.queuedJobIds.clear();
            this.preemptedJobIds.clear();
            this.stoppedTodoJobIds.clear();
            this.persistedTodosByJobId.clear();
            this.pendingByJob.clear();
            clearLastExecStatus();
            if (todos != null) {
                for (CompanionStore.StoppedTodoRecord todo : todos) {
                    if (todo == null || todo.jobId() == null || todo.jobId().isBlank()) continue;
                    if (!persistedTodosByJobId.containsKey(todo.jobId())) {
                        stoppedTodoJobIds.add(todo.jobId());
                        persistedTodosByJobId.put(todo.jobId(), todo);
                        if (todo.pendingUnknownCount() > 0) pendingByJob.put(todo.jobId(), todo.pendingUnknownCount());
                    }
                }
            }
            while (stoppedTodoJobIds.size() > MAX_STOPPED_TODO_IDS) {
                persistedTodosByJobId.remove(stoppedTodoJobIds.remove(0));
            }
        }
    }

    public synchronized List<Map<String, Object>> pendingDeliverySummaries() {
        if (pendingByJob.isEmpty()) return List.of();
        var pending = new ArrayList<Map<String, Object>>();
        pendingByJob.forEach((id, count) -> pending.add(Map.of("job_id", id, "pending_count", count)));
        return List.copyOf(pending);
    }

    public synchronized List<CompanionStore.StoppedTodoRecord> exportStoppedTodos() {
        List<CompanionStore.StoppedTodoRecord> out = new ArrayList<>();
        // Pending deliveries survive a world interruption without reviving a runnable plan.
        Set<String> durable = new java.util.LinkedHashSet<>(stoppedTodoJobIds);
        durable.addAll(pendingByJob.keySet());
        for (String id : durable) {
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
                    entry.state.deliveryGapOr(receipt),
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

    private enum TransitionKind { COMPLETE, YIELD, CANCEL_OR_INVALIDATE }

    private void cleanupStepTransition(TransitionKind kind, @Nullable CompanionPlayer companion) {
        switch (kind) {
            case COMPLETE -> {
                if (executor.hasActiveStep() || executor.hasHeldUse()) executor.clearStep(companion, true);
                else if (companion != null) companion.releaseAutonomousMovement();
                if (companion != null && companion.isPassenger()) companion.releaseMountedSteering();
            }
            case YIELD -> {
                executor.clearStep(companion, true);
                if (companion != null) {
                    companion.releaseAutonomousMovement();
                    if (companion.isPassenger()) companion.releaseMountedSteering();
                }
            }
            case CANCEL_OR_INVALIDATE -> {
                executor.clearStep(companion, true);
                if (companion != null) companion.stopAllAutonomousInput();
            }
        }
    }

    private synchronized void recordMenuSource(String jobId, List<BlockPosDto> cluster) {
        JobEntry entry = jobsById.get(jobId);
        if (entry != null && entry.scope != null) entry.scope = entry.scope.withSource(cluster);
    }

    private boolean isContainerAccessAllowedForStep(@Nullable PlanStepDto step, @Nullable ServerLevel level) {
        if (step == null) return true;
        if ("open_container".equals(step.type()) || "transfer_item".equals(step.type()) || "smelt".equals(step.type())) {
            BlockPosDto pos = step.targetPos() != null ? step.targetPos() : executor.getOpenContainerPos();
            if (pos != null) {
                recordMenuSource(activeJobId, accessPolicy.resolveChestCluster(level, pos));
                return accessPolicy.checkContainerAccess(level, pos) == AccessPolicy.ContainerAccess.ALLOWED;
            }
        }
        return true;
    }

    public SubmitOutcome submitPlan(
        String worldId, String requestId, String goal, PlanBudgetDto budget, List<PlanStepDto> steps, boolean companionPresent
    ) {
        return submitPlan(worldId, requestId, goal, budget, steps, companionPresent, "normal", null, null);
    }

    public SubmitOutcome submitPlan(
        String worldId, String requestId, String goal, PlanBudgetDto budget, List<PlanStepDto> steps,
        boolean companionPresent, @Nullable String priority
    ) {
        return submitPlan(worldId, requestId, goal, budget, steps, companionPresent, priority, null, null);
    }

    public SubmitOutcome submitPlan(
        String worldId, String requestId, String goal, PlanBudgetDto budget, List<PlanStepDto> steps,
        boolean companionPresent, @Nullable String priority, @Nullable CompanionPlayer companion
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
        PreparedPlan prepared;
        try {
            prepared = preparePlan(worldId, requestId, goal, budget, steps, priority, null);
        } catch (IllegalArgumentException invalid) {
            return new SubmitOutcome(false, "INVALID_PARAMS", invalid.getMessage(), null, requestId, false, 0, null);
        }
        return submitPrepared(prepared, companionPresent, companion);
    }

    /** Pure request work may run on the HTTP worker. No lock, game object or queue mutation here. */
    public static final class PreparedPlan {
        private final String worldId, requestId, goal, priority, signature;
        private final PlanBudgetDto budget;
        private final List<PlanStepDto> steps;
        private final Objective objective;
        private final boolean fromScene;

        private PreparedPlan(String worldId, String requestId, String goal, PlanBudgetDto budget,
                             List<PlanStepDto> steps, String priority, Objective objective, boolean fromScene) {
            this.worldId = worldId;
            this.requestId = requestId;
            this.goal = goal;
            this.budget = budget;
            this.steps = steps;
            this.priority = priority;
            this.objective = objective;
            this.fromScene = fromScene;
            this.signature = RequestDedupIndex.computePayloadSignature(worldId, priority,
                objective == null ? goal : goal + "\n" + objective, budget, steps);
        }
    }

    public static PreparedPlan preparePlan(String worldId, String requestId, String goal, PlanBudgetDto budget,
        List<PlanStepDto> steps, @Nullable String priority, @Nullable Objective objective) {
        return preparePlan(worldId, requestId, goal, budget, steps, priority, objective, false);
    }

    public static PreparedPlan preparePlan(String worldId, String requestId, String goal, PlanBudgetDto budget,
        List<PlanStepDto> steps, @Nullable String priority, @Nullable Objective objective, boolean fromScene) {
        if (requestId == null || requestId.isBlank()) throw new IllegalArgumentException("request_id is required");
        if (steps == null) throw new IllegalArgumentException("Plan must contain at least one step");
        List<PlanStepDto> canonical = canonicalizeSteps(steps, 0);
        String invalid = objective == null ? validatePlanSteps(canonical, fromScene)
            : canonical.isEmpty() ? null : "Cannot combine steps and objective";
        if (invalid != null) throw new IllegalArgumentException(invalid);
        String normalized = RequestDedupIndex.normalizeAndValidatePriority(priority);
        PlanBudgetDto limits = budget == null ? PlanBudgetDto.defaults() : budget;
        String budgetErr = objective == null ? validateCompositeBudget(canonical, limits) : limits.validateForComposite(true);
        if (objective != null && limits.maxSteps() > 256) budgetErr = "Objective max_steps exceeds 256";
        if (budgetErr != null) throw new IllegalArgumentException(budgetErr);
        return new PreparedPlan(worldId, requestId, goal == null ? "" : goal, limits, canonical, normalized, objective, fromScene);
    }

    private static String validatePlanSteps(List<PlanStepDto> steps, boolean fromScene) {
        if (fromScene && containsStepType(steps, "accept_team_invite", null))
            return "Invitation acceptance requires a direct owner-authorized request";
        return PlanEngine.validateSteps(steps);
    }

    public SubmitOutcome submitPrepared(PreparedPlan plan, boolean companionPresent, @Nullable CompanionPlayer companion) {
        return submitPrepared(plan, companionPresent, companion, true);
    }

    public SubmitOutcome submitPrepared(PreparedPlan plan, boolean companionPresent, @Nullable CompanionPlayer companion,
                                        boolean currentContext) {
        return submitPrepared(plan, companionPresent, companion, currentContext, false);
    }

    public SubmitOutcome submitPrepared(PreparedPlan plan, boolean companionPresent, @Nullable CompanionPlayer companion,
                                        boolean currentContext, boolean hasPositionBatch) {
        return submitPrepared(new PreparedRequest(plan.requestId, plan.signature, plan),
            companionPresent, companion, currentContext, hasPositionBatch, null);
    }

    /** A duplicate may outlive its source snapshot. Only a fresh request needs to expand the reference. */
    public record PreparedRequest(String requestId, String signature, @Nullable PreparedPlan plan) {}

    public PreparedRequest prepareRequest(String requestId, @Nullable String referenceSignature,
                                          java.util.function.Supplier<PreparedPlan> prepare) {
        if (requestId == null || requestId.isBlank()) throw new IllegalArgumentException("request_id is required");
        if (referenceSignature != null && dedupIndex.lookup(requestId, referenceSignature).found()) {
            return new PreparedRequest(requestId, referenceSignature, null);
        }
        var plan = prepare.get();
        return new PreparedRequest(requestId, referenceSignature == null ? plan.signature : referenceSignature, plan);
    }

    public SubmitOutcome submitPrepared(PreparedRequest request, boolean companionPresent, @Nullable CompanionPlayer companion,
                                        boolean currentContext, boolean hasPositionBatch, @Nullable PositionSets batches) {
        return submitPrepared(request, companionPresent, companion, currentContext, hasPositionBatch, batches, null);
    }

    public SubmitOutcome submitPrepared(PreparedRequest request, boolean companionPresent, @Nullable CompanionPlayer companion,
                                        boolean currentContext, boolean hasPositionBatch, @Nullable PositionSets batches,
                                        @Nullable BooleanSupplier directionCurrent) {
        return submitPrepared(request, companionPresent, companion, currentContext, hasPositionBatch, batches, directionCurrent, null);
    }

    public SubmitOutcome submitPrepared(PreparedRequest request, boolean companionPresent, @Nullable CompanionPlayer companion,
                                        boolean currentContext, boolean hasPositionBatch, @Nullable PositionSets batches,
                                        @Nullable BooleanSupplier directionCurrent, @Nullable BooleanSupplier ownerIntent) {
        synchronized (this) {
            String requestId = request.requestId(), payloadHash = request.signature();
            RequestDedupIndex.LookupResult dup = dedupIndex.lookup(requestId, payloadHash);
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

            PreparedPlan plan = request.plan();
            if (plan == null) return new SubmitOutcome(false, "POSITION_REF_EXPIRED",
                "Request is no longer retained. Check the job before submitting new work", null, requestId, false, 0, null);
            String normPriority = plan.priority;
            Objective objective = plan.objective;
            if (!currentContext) {
                return new SubmitOutcome(false, "STALE_SCENE",
                    "Idle context changed. Read new events and choose from current facts.",
                    null, requestId, false, 0, null);
            }
            if (ownerIntent != null && !ownerIntent.getAsBoolean()) {
                return new SubmitOutcome(false, "STALE_INTENT",
                    "Read owner messages and check confirmed progress before choosing again. Pass the processed cursor as after.",
                    null, requestId, false, 0, null);
            }
            if (!companionPresent) {
                return new SubmitOutcome(false, "WORLD_NOT_READY",
                    "Companion must be present and alive",
                    null, requestId, false, 0, null);
            }
            if (batches != null) {
                String error = batches.sourceError(this::findPositionSet, accessPolicy, companion == null ? null : companion.serverLevel());
                if (error != null) return new SubmitOutcome(false, error,
                    "Use an accessible position set in the current world and dimension, or explicit authorized positions",
                    null, requestId, false, 0, null);
            }
            if ((hasPositionBatch || batches != null) && companion != null) {
                String invalid = validatePositionBatch(plan.steps, companion.serverLevel());
                if (invalid != null) return new SubmitOutcome(false, "INVALID_PARAMS", invalid, null, requestId, false, 0, null);
            }
            if (!dedupIndex.canAcceptNew(requestId)) {
                return new SubmitOutcome(false, "DEDUP_CAPACITY_EXCEEDED",
                    "Request deduplication index is full",
                    null, requestId, false, 0, null);
            }

            String jobId = "job-" + sessionToken + "-" + jobSeq.getAndIncrement();
            PlanState initial = PlanState.createInitial(jobId, requestId, plan.worldId, plan.goal, plan.budget, plan.steps);
            if (objective != null) initial = initial.withObjective(objective);
            JobEntry entry = new JobEntry(jobId, requestId, payloadHash, System.currentTimeMillis(), initial);
            if (batches != null || companion != null) {
                var identity = batches != null ? batches.scope() : new BlockHistory.Scope(plan.worldId,
                    companion.getUUID(), ownerRegistry.getOwnerUuid(), AccessPolicy.dimensionIdOf(companion.serverLevel()));
                entry.scope = new JobScope(identity, List.of(), batches == null ? List.of() : batches.sourcePoints())
                    .withSteps(plan.steps);
            }
            entry.batches = batches;
            entry.ownerIntent = ownerIntent;
            entry.fromScene = plan.fromScene;
            entry.directionCurrent = directionCurrent;
            if (objective != null) entry.objectiveMemory = new ObjectiveController.Memory();
            jobsById.put(jobId, entry);
            jobsByRequestId.put(requestId, entry);
            dedupIndex.record(requestId, jobId, payloadHash, initial.getPlanRev(), initial.getStatus());

            boolean isPreempt = "preempt".equals(normPriority) || "urgent".equals(normPriority);
            String outcomeMessage;
            if (isPreempt) {
                JobEntry prev = activeJobId != null ? jobsById.get(activeJobId) : null;
                if (prev != null && !prev.state.getStatus().isSettled()) {
                    if (!canYield(companion)) {
                        executor.interruptUseForPreemption(companion);
                        preemptedJobIds.addFirst(jobId);
                        updateQueueState(entry, QUEUED_REASON_DEFERRED_PREEMPT, NEXT_ACTION_WAIT_TURN);
                        outcomeMessage = "deferred_preempt_write_in_flight";
                    } else {
                        yieldTo(prev, entry, companion);
                        outcomeMessage = "preempted";
                    }
                } else {
                    activateJob(jobId, companion);
                    outcomeMessage = "preempted";
                }
            } else if (activeJobId == null) {
                activateJob(jobId, companion);
                outcomeMessage = "accepted";
            } else {
                queuedJobIds.addLast(jobId);
                updateQueueState(entry, QUEUED_REASON_BUSY, NEXT_ACTION_WAIT_TURN);
                outcomeMessage = "accepted";
            }

            evictTerminalJobsIfNeeded();
            publishJobSnapshot(entry);
            return new SubmitOutcome(true, null, outcomeMessage,
                jobId, requestId, false, initial.getPlanRev(), initial.getStatus(), entry.queueStatusSummary());
        }
    }

    /** After duplicate lookup, before admission. The executor still checks the live target before each input. */
    @Nullable
    public String validatePositionBatch(List<PlanStepDto> steps, ServerLevel level) {
        for (PlanStepDto step : steps) {
            BlockPosDto target = step.targetPos();
            if (target == null || !ActionRegistry.requiresPosition(step.type())) continue;
            var pos = target.toBlockPos();
            if (!level.isInWorldBounds(pos) || !level.getWorldBorder().isWithinBounds(pos)
                || step.dimensionId() != null && !AccessPolicy.dimensionIdOf(level).equals(step.dimensionId())) {
                return "Step " + step.id() + " outside current world bounds at " + target.key();
            }
            // A zone restricts direct modifications, not walking, looking, or ordinary container use.
            boolean modifying = "place_block".equals(step.type()) || "break_block".equals(step.type())
                || step.leftClickBlock();
            boolean interacting = modifying || "open_container".equals(step.type()) || "use_block".equals(step.type());
            if (modifying && accessPolicy.isBlockProtectedForModify(level, target)
                || interacting && accessPolicy.checkContainerAccess(level, target) == AccessPolicy.ContainerAccess.PRIVATE_DENIED) {
                return "Step " + step.id() + " denied by protection at " + target.key();
            }
        }
        return null;
    }

    private void activateJob(String jobId, @Nullable CompanionPlayer clearCompanion) {
        activeJobId = jobId;
        JobEntry activated = jobsById.get(jobId);
        activated.queuedReason = null;
        activated.nextAction = null;
        activated.blockingOps = List.of();
        clearLastExecStatus();
        executor.invalidatePreparedLookahead();
        if (clearCompanion != null) {
            executor.clearStep(clearCompanion);
        }
        if (activated.suspendedStep != null) {
            executor.resumeAfterPreemption(jobId, activated.suspendedStep);
            activated.suspendedStep = null;
        }
    }

    private static List<PlanStepDto> canonicalizeSteps(List<PlanStepDto> steps, int depth) {
        if (steps.isEmpty() || depth > ActionRegistry.MAX_NESTING_DEPTH + 1) {
            return steps;
        }
        List<PlanStepDto> out = new ArrayList<>(steps.size());
        for (PlanStepDto s : steps) {
            if (s == null) {
                out.add(null);
                continue;
            }
            PlanStepDto c = ActionRegistry.canonicalizeDefaults(s);
            if ("branch".equals(c.type()) || "loop".equals(c.type())) {
                c = new PlanStepDto(
                    c.id(), c.type(), c.targetPos(), c.range(), c.sprint(), c.direction(), c.itemId(), c.count(),
                    c.allowPartial(), c.maxWaitTicks(), c.ticks(), c.text(), c.replyTo(), c.condition(),
                    canonicalizeSteps(c.thenSteps(), depth + 1),
                    canonicalizeSteps(c.elseSteps(), depth + 1),
                    canonicalizeSteps(c.bodySteps(), depth + 1),
                    c.maxIterations(), c.rawExtras(), c.slotIndex(), c.button(), c.clickType(), c.expectedMenuGen(),
                    c.face(), c.hotbarSlot(), c.hand(), c.itemTag(), c.shortagePolicy(), c.sourceRestricted(),
                    c.confirmAmbiguous(), c.dimensionId(), c.recipeId(), c.fuelItemId(), c.entityUuid(), c.entityType(),
                    c.useTicks(), c.wakeOn(), c.fromStepRef(), c.allowClear(), c.menuOrigin(), c.selfViewId(),
                    c.radius(), c.blockIds(), c.order(), c.maxBlocks(), c.autoApproach(), c.autoEquip(),
                    c.skipIfAir(), c.onFail(), c.allowPlace()
                );
            }
            out.add(c);
        }
        return Collections.unmodifiableList(out);
    }

    @Nullable
    private static String validateCompositeBudget(List<PlanStepDto> steps, PlanBudgetDto budget) {
        String budgetErr = budget.validateForComposite(containsStepType(steps, "harvest_blocks", "equip_item"));
        if (budgetErr != null) return budgetErr;
        if (containsStepType(steps, "harvest_blocks", null) && budget.breakBudget() <= 0) {
            return "harvest_blocks requires explicit positive break_budget";
        }
        return null;
    }

    private static boolean containsStepType(@Nullable List<PlanStepDto> steps, String targetA, @Nullable String targetB) {
        if (steps == null || steps.isEmpty()) return false;
        for (PlanStepDto s : steps) {
            if (s == null) continue;
            String type = s.type();
            if (targetA.equals(type) || (targetB != null && targetB.equals(type))) return true;
            if (("branch".equals(type) || "loop".equals(type))
                && (containsStepType(s.thenSteps(), targetA, targetB)
                    || containsStepType(s.elseSteps(), targetA, targetB)
                    || containsStepType(s.bodySteps(), targetA, targetB))) {
                return true;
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
            entry.mcpRoundtrips++;
            if (companion != null && entry.scope != null && !entry.scope.matches(entry.state.getWorldId(),
                AccessPolicy.dimensionIdOf(level), ownerRegistry.getOwnerUuid(), companion)) {
                return new ModifyOutcome(false, "WORLD_NOT_READY", "Task scope changed", jobId,
                    entry.state.getPlanRev(), entry.state.getCompletedSteps());
            }
            if (entry.state.getPlanRev() != expectedRev) {
                return new ModifyOutcome(false, "REV_CONFLICT", "Plan revision conflict",
                    jobId, entry.state.getPlanRev(), entry.state.getCompletedSteps());
            }
            if (entry.ownerIntent != null && !entry.ownerIntent.getAsBoolean()) {
                return new ModifyOutcome(false, "STALE_INTENT", "Owner instructions changed. Check the job before choosing again.",
                    jobId, entry.state.getPlanRev(), entry.state.getCompletedSteps());
            }
            if (entry.state.getStatus().isTerminal() || entry.state.getStatus() == JobStatus.BLOCKED) {
                return new ModifyOutcome(false, "INVALID_PARAMS", "Cannot modify terminal or blocked plan",
                    jobId, entry.state.getPlanRev(), entry.state.getCompletedSteps());
            }
            if (entry.state.getObjective() != null) {
                return new ModifyOutcome(false, "INVALID_PARAMS", "Stop and submit a new objective to change its authorization",
                    jobId, entry.state.getPlanRev(), entry.state.getCompletedSteps());
            }
            if (tailSteps == null) {
                return new ModifyOutcome(false, "INVALID_PARAMS", "Plan must contain at least one step",
                    jobId, entry.state.getPlanRev(), entry.state.getCompletedSteps());
            }
            List<PlanStepDto> canonicalTail = canonicalizeSteps(tailSteps, 0);
            String validationErr = validatePlanSteps(canonicalTail, entry.fromScene);
            if (validationErr != null) {
                return new ModifyOutcome(false, "INVALID_PARAMS", validationErr,
                    jobId, entry.state.getPlanRev(), entry.state.getCompletedSteps());
            }
            String budgetErr = validateCompositeBudget(canonicalTail, entry.state.getBudget());
            if (budgetErr != null) {
                return new ModifyOutcome(false, "INVALID_PARAMS", budgetErr,
                    jobId, entry.state.getPlanRev(), entry.state.getCompletedSteps());
            }
            int splitPoint = entry.state.getStepStarted()
                ? Math.min(entry.state.getStepIndex() + 1, entry.state.getSteps().size())
                : Math.min(entry.state.getStepIndex(), entry.state.getSteps().size());
            Set<String> prefixIds = new HashSet<>();
            collectStepIds(entry.state.getSteps().subList(0, splitPoint), prefixIds);

            PlanModifyResult res = PlanEngine.modifyTail(entry.state, expectedRev, canonicalTail);
            if (!res.getOk()) {
                String msg = "REV_CONFLICT".equals(res.getErrorCode()) ? "Plan revision conflict" : "Cannot modify plan";
                return new ModifyOutcome(false, res.getErrorCode(), msg, jobId,
                    entry.state.getPlanRev(), res.getPreservedCompletedSteps());
            }
            entry.confirmedStepOutputs.entrySet().removeIf(
                e -> !prefixIds.contains(e.getKey()) || (e.getValue() != null && e.getValue().containsKey("menu_gen"))
            );
            entry.state = retainSafePrefixStepOutputs(res.getState(), prefixIds);
            if (entry.scope != null) entry.scope = entry.scope.withSteps(entry.state.getSteps());
            // A changed tail cannot keep advertising the layout of the previous revision.
            entry.batches = null;
            entry.positionSets = Map.of();
            entry.goals.retainPrefix(splitPoint);
            if (entry.blockInput != null && entry.blockInput.index() >= splitPoint) entry.blockInput = null;
            if (entry.blockGoals != null) {
                entry.blockGoals = entry.goals.review(entry.state.getSteps(), level, accessPolicy,
                    entry.blockGoals.remainingBreak(), entry.blockGoals.remainingPlace());
            }
            invalidateStaleStepOutputs(entry, companion, level, entry.state.getWorldId());
            clearLocalWatch();
            executor.invalidatePreparedLookahead();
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
            ownerRegistry.reload();
            if (speakerUuid == null || !ownerRegistry.isBoundOwner(speakerUuid)) {
                return null;
            }
            outcome = cancelPlans(reason, currentTick, companion);
        }
        notifyStateChanged();
        return outcome;
    }

    public StopOutcome triggerStop(String reason, long currentTick, @Nullable CompanionPlayer companion) {
        StopOutcome outcome;
        synchronized (this) {
            outcome = cancelPlans(reason, currentTick, companion);
        }
        notifyStateChanged();
        return outcome;
    }

    private StopOutcome cancelPlans(String reason, long currentTick, @Nullable CompanionPlayer companion) {
        long startNs = diagnostics.start();
        String stopText = reason != null && !reason.isBlank() ? reason : "Stopped by owner";
        this.lastServerTick = Math.max(this.lastServerTick, currentTick);
        submissionEpoch++;
        this.stopGeneration++;
        this.lastStopTick = currentTick;
        this.lastStopLatencyTicks = 0L;

        String invalidatedId = null;
        cancelling = true;
        try {
            cleanupStepTransition(TransitionKind.CANCEL_OR_INVALIDATE, companion);

            if (activeJobId != null) {
                JobEntry entry = jobsById.get(activeJobId);
                if (entry != null && !entry.state.getStatus().isTerminal()) {
                    invalidatedId = entry.jobId;
                    entry.state = entry.state.recordDecision(
                        JobStatus.STOPPED, PauseReason.OWNER_STOPPED, stopText,
                        entry.state.getStepIndex(), entry.state.getCompletedSteps(),
                        entry.state.getExecutedActionCount(), entry.state.getTicksElapsed(),
                        false, -1L, entry.state.getSteps(), entry.state.getLoopIterations(),
                        "immediate_local_stop"
                    );
                    entry.settledAtMs = System.currentTimeMillis();
                    entry.stoppedAtTick = currentTick;
                    lastCompletedTaskDurationMs = Math.max(1L, entry.settledAtMs - entry.submittedAtMs);
                    if (!stoppedTodoJobIds.contains(entry.jobId)) {
                        stoppedTodoJobIds.add(entry.jobId);
                    }
                    clearJobVolatileState(entry);
                    syncDedup(entry);
                }
                activeJobId = null;
            }

            drainQueueToStatus(preemptedJobIds, JobStatus.STOPPED, PauseReason.OWNER_STOPPED, stopText, currentTick, true);
            drainQueueToStatus(queuedJobIds, JobStatus.STOPPED, PauseReason.OWNER_STOPPED, stopText, currentTick, true);

            clearLastExecStatus();
            clearLocalWatch();
        } finally {
            cancelling = false;
        }
        this.lastStopLatencyMs = startNs == 0L ? 0.0 : Math.max(0.01, (System.nanoTime() - startNs) / 1_000_000.0);

        Map<String, Object> fields = new LinkedHashMap<>();
        fields.put("reason", reason == null ? "stop" : reason);
        fields.put("stop_generation", stopGeneration);
        fields.put("invalidated_job_id", invalidatedId);
        fields.put("in_flight_operations", List.of());
        fields.put("stop_latency_ms", startNs == 0L ? null : lastStopLatencyMs);
        fields.put("stop_latency_ticks", startNs == 0L ? null : lastStopLatencyTicks);
        eventPublisher.publish("plan_stopped", fields);
        evictTerminalJobsIfNeeded();
        return new StopOutcome(true, stopGeneration, currentTick, lastStopLatencyMs, invalidatedId, List.of());
    }

    public void onCompanionDied(long currentTick, @Nullable CompanionPlayer companion) {
        boolean changed;
        synchronized (this) {
            submissionEpoch++;
            cleanupStepTransition(TransitionKind.CANCEL_OR_INVALIDATE, companion);
            executor.closeOpenContainer(companion);
            changed = invalidateActiveAndQueuedJobs("Companion died", currentTick);
        }
        if (changed) notifyStateChanged();
    }

    public void onWorldInterrupted(long currentTick, @Nullable CompanionPlayer companion) {
        boolean changed;
        synchronized (this) {
            submissionEpoch++;
            cleanupStepTransition(TransitionKind.CANCEL_OR_INVALIDATE, companion);
            executor.closeOpenContainer(companion);
            changed = invalidateActiveAndQueuedJobs("World session interrupted", currentTick);
        }
        if (changed) notifyStateChanged();
    }

    private void invalidateActive(JobEntry entry, PauseReason reason, String detail, String rule) {
        var state = entry.state;
        entry.state = state.recordDecision(JobStatus.INVALIDATED, reason, detail, state.getStepIndex(),
            state.getCompletedSteps(), state.getExecutedActionCount(), state.getTicksElapsed(), false, -1L,
            state.getSteps(), state.getLoopIterations(), rule);
        entry.settledAtMs = System.currentTimeMillis();
        lastCompletedTaskDurationMs = Math.max(1L, entry.settledAtMs - entry.submittedAtMs);
        clearJobVolatileState(entry);
        activeJobId = null;
        clearLastExecStatus();
        clearLocalWatch();
        syncDedup(entry);
        publishSettlement(entry);
    }

    private boolean directionCurrent(JobEntry entry) {
        // Check the same decision at every dispatch, including repeated input, rescue and preemption.
        if (entry.scope != null || entry.directionCurrent != null) ownerRegistry.reload();
        if (entry.scope != null && !ownerRegistry.isBoundOwner(entry.scope.identity().owner())) return false;
        if (entry.ownerIntent != null && !entry.ownerIntent.getAsBoolean()) return false;
        if (entry.directionCurrent == null) return true;
        if (entry.directionCurrent.getAsBoolean()) return true;
        // Once a check fails, restoring permissions or resuming a suspended step needs a fresh choice.
        entry.directionCurrent = () -> false;
        return false;
    }

    private boolean invalidateStaleDirection(JobEntry entry, @Nullable CompanionPlayer companion) {
        if (directionCurrent(entry)) return false;
        cleanupStepTransition(TransitionKind.CANCEL_OR_INVALIDATE, companion);
        invalidateActive(entry, PauseReason.DIRECTION_CHANGED,
            "Direction or access changed. Recheck current facts before choosing again.", "invalidate_direction");
        promoteNextEligibleJob();
        evictTerminalJobsIfNeeded();
        return true;
    }

    private boolean invalidateActiveAndQueuedJobs(String detail, long currentTick) {
        boolean changed = false;
        if (activeJobId != null) {
            JobEntry entry = jobsById.get(activeJobId);
            if (entry != null && !entry.state.getStatus().isTerminal()) {
                invalidateActive(entry, PauseReason.WORLD_INTERRUPTED, detail, "invalidate_world_interrupt");
                changed = true;
            }
            activeJobId = null;
        }
        changed |= drainQueueToStatus(preemptedJobIds, JobStatus.INVALIDATED, PauseReason.WORLD_INTERRUPTED, detail, currentTick, false);
        changed |= drainQueueToStatus(queuedJobIds, JobStatus.INVALIDATED, PauseReason.WORLD_INTERRUPTED, detail, currentTick, false);
        clearLastExecStatus();
        clearLocalWatch();
        evictTerminalJobsIfNeeded();
        return changed;
    }

    private boolean drainQueueToStatus(
        Deque<String> queue, JobStatus newStatus, PauseReason reason, String detail, long currentTick, boolean addToStoppedTodos
    ) {
        boolean changed = false;
        while (!queue.isEmpty()) {
            String qid = queue.pollFirst();
            JobEntry qe = jobsById.get(qid);
            if (qe == null || qe.state.getStatus().isTerminal()) continue;
            qe.state = qe.state.recordDecision(
                newStatus, reason, detail,
                qe.state.getStepIndex(), qe.state.getCompletedSteps(),
                qe.state.getExecutedActionCount(), qe.state.getTicksElapsed(),
                false, -1L, qe.state.getSteps(), qe.state.getLoopIterations(),
                newStatus == JobStatus.STOPPED ? "queued_stopped_to_todo" : "queued_invalidated"
            );
            qe.settledAtMs = System.currentTimeMillis();
            if (newStatus == JobStatus.STOPPED) qe.stoppedAtTick = currentTick;
            if (addToStoppedTodos && !stoppedTodoJobIds.contains(qe.jobId)) stoppedTodoJobIds.add(qe.jobId);
            clearJobVolatileState(qe);
            syncDedup(qe);
            if (newStatus == JobStatus.INVALIDATED) publishSettlement(qe);
            changed = true;
        }
        return changed;
    }

    private boolean canYield(@Nullable CompanionPlayer companion) {
        // A finished executor may still have a result waiting for the planner on the next tick.
        boolean statusYieldable = lastExecStatus == StepExecutionStatus.IDLE
            || lastExecStatus == StepExecutionStatus.IN_PROGRESS
            || (lastExecStatus == StepExecutionStatus.WAITING_FURNACE && executor.isPassivelyWaitingSmelt(companion));
        return statusYieldable
            && !executor.hasAtomicMenuOrCursorWrite(companion)
            && !executor.hasInFlightWriteStep(companion);
    }

    private void yieldTo(JobEntry prev, JobEntry next, @Nullable CompanionPlayer companion) {
        clearLocalWatch();
        prev.suspendedStep = executor.suspendForPreemption(companion);
        if (companion != null && companion.isPassenger()) {
            companion.releaseMountedSteering();
        }
        prev.state = prev.state.recordDecision(
            JobStatus.QUEUED, null, "Yielded for preempting job " + next.jobId,
            prev.state.getStepIndex(), prev.state.getCompletedSteps(),
            prev.state.getExecutedActionCount(), prev.state.getTicksElapsed(),
            prev.state.getStepStarted(), prev.state.getStepStartTick(),
            prev.state.getSteps(), prev.state.getLoopIterations(), "yield_preempt"
        );
        preemptedJobIds.addFirst(prev.jobId);
        updateQueueState(prev, QUEUED_REASON_BUSY, NEXT_ACTION_WAIT_TURN);
        syncDedup(prev);
        activateJob(next.jobId, null);
        syncDedup(next);
    }

    private boolean yieldIfRequested(JobEntry entry, @Nullable CompanionPlayer companion) {
        if (cancelling || preemptedJobIds.isEmpty()) return false;
        JobEntry next = jobsById.get(preemptedJobIds.getFirst());
        if (next == null || !QUEUED_REASON_DEFERRED_PREEMPT.equals(next.queuedReason) || !canYield(companion)) return false;
        preemptedJobIds.removeFirst();
        yieldTo(entry, next, companion);
        return true;
    }

    private boolean promoteNextEligibleJob() {
        if (cancelling || activeJobId != null) return false;
        return promoteFirstFrom(preemptedJobIds) || promoteFirstFrom(queuedJobIds);
    }

    private boolean promoteFirstFrom(Deque<String> queue) {
        Iterator<String> it = queue.iterator();
        while (it.hasNext()) {
            String nextId = it.next();
            JobEntry next = jobsById.get(nextId);
            if (next == null || next.state.getStatus().isSettled()) {
                it.remove();
                continue;
            }
            it.remove();
            next.settledAtMs = -1L;
            activateJob(nextId, null);
            syncDedup(next);
            return true;
        }
        return false;
    }

    private void evictTerminalJobsIfNeeded() {
        while (stoppedTodoJobIds.size() > MAX_STOPPED_TODO_IDS) {
            persistedTodosByJobId.remove(stoppedTodoJobIds.remove(0));
        }
        if (jobsById.size() <= MAX_RETAINED_TERMINAL_JOBS) return;
        Set<String> protectedIds = new HashSet<>();
        if (activeJobId != null) protectedIds.add(activeJobId);
        protectedIds.addAll(queuedJobIds);
        protectedIds.addAll(preemptedJobIds);
        protectedIds.addAll(pendingByJob.keySet());

        int evictableCount = 0;
        for (JobEntry entry : jobsById.values()) {
            if (entry.state.getStatus().isSettled() && !protectedIds.contains(entry.jobId)) {
                evictableCount++;
            }
        }
        if (evictableCount <= MAX_RETAINED_TERMINAL_JOBS) return;
        int toEvict = evictableCount - MAX_RETAINED_TERMINAL_JOBS;
        Iterator<Map.Entry<String, JobEntry>> it = jobsById.entrySet().iterator();
        while (it.hasNext() && toEvict > 0) {
            JobEntry entry = it.next().getValue();
            if (!entry.state.getStatus().isSettled() || protectedIds.contains(entry.jobId)) continue;
            it.remove();
            jobsByRequestId.remove(entry.requestId, entry);
            publishedJobSnapshots.remove(entry.jobId);
            localReceiptVersions.remove(entry.jobId);
            journal.clearForJob(entry.jobId);
            if (entry.requestId != null) publishedJobIdByRequestId.remove(entry.requestId, entry.jobId);
            stoppedTodoJobIds.remove(entry.jobId);
            persistedTodosByJobId.remove(entry.jobId);
            toEvict--;
        }
    }

    /** Invalidate before self-rescue can borrow permissions and before a new command joins an old queue. */
    public synchronized boolean invalidateChangedScope(String world, ServerLevel level, long tick,
                                                       @Nullable CompanionPlayer companion) {
        JobEntry entry = activeJobId == null ? null : jobsById.get(activeJobId);
        if (entry == null || entry.scope == null || entry.scope.matches(world, AccessPolicy.dimensionIdOf(level),
            ownerRegistry.getOwnerUuid(), companion)) return false;
        onWorldInterrupted(tick, companion);
        return true;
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
            this.lastServerTick = currentTick;
            if (companion != null && currentTick % 200L == 0L) {
                companion.pruneIgnoredDeliveryPickups(journal::isDeliveryEntityTracked, 200);
            }
            boolean driverMode = companion == null && stepDriverForTest != null;
            if (activeJobId == null) {
                if (!cancelling && ((companion != null && companion.isAlive()) || driverMode)) {
                    promoteNextEligibleJob();
                }
                if (activeJobId == null) {
                    clearLocalWatch();
                    return;
                }
            }
            JobEntry entry = jobsById.get(activeJobId);
            if (entry == null || entry.state.getStatus().isSettled()) {
                activeJobId = null;
                clearLocalWatch();
                return;
            }

            if (invalidateChangedScope(worldId, level, currentTick, companion)) return;
            if (!cancelling && executor.hasActiveStep() && ((companion != null && companion.isAlive()) || driverMode)) {
                if (invalidateStaleDirection(entry, companion)) return;
                ActionExecutor.TickOutcome out = driverMode
                    ? stepDriverForTest.tick(entry.jobId, entry.state.getPlanRev(), activeStepOrNull(), currentTick)
                    : executor.tickActiveStep(server, level, companion, boundOwner, currentTick);
                entry.pathClearBlocksUsed += executor.consumePathBlocksCleared();
                captureHarvestSummaryIfActive(entry);
                setLastExecOutcome(entry, out, currentTick);
            }

            final int maxChainIterations = 16;
            final int maxNonBlockingSteps = PlanEngine.MAX_SAME_TICK_CHAIN_STEPS;
            int nonBlockingStepsIssued = 0;
            WatchBudget watchBudget = null;
            boolean writeCompletedThisTick = executor.shouldDeferWorldWrite(currentTick);

            for (int chainIter = 0; chainIter < maxChainIterations; chainIter++) {
                if (invalidateChangedScope(worldId, level, currentTick, companion)) return;
                // Let the planner account for a finished input before deciding whether to start the next.
                if (lastExecStatus == StepExecutionStatus.IDLE && invalidateStaleDirection(entry, companion)) return;
                PlanState curState = entry.state;
                invalidateStaleStepOutputs(entry, companion, level, worldId);
                // Objective actions have no from_step_ref. The journal alone owns their effects.
                if (curState.getObjective() == null && lastExecStatus == StepExecutionStatus.SUCCEEDED
                    && curState.getStepStarted()
                    && curState.getStepIndex() >= 0
                    && curState.getStepIndex() < curState.getSteps().size()) {
                    long confirmedTick = (lastExecStatusTick >= 0L && lastExecStatusTick <= currentTick)
                        ? lastExecStatusTick
                        : currentTick;
                    recordConfirmedStepOutput(entry, curState.getSteps().get(curState.getStepIndex()), lastExecOpId, level, worldId, confirmedTick);
                }

                curState = entry.state;
                PlanStepDto currentPlanStep = (curState.getStepIndex() >= 0 && curState.getStepIndex() < curState.getSteps().size())
                    ? curState.getSteps().get(curState.getStepIndex()) : null;
                if (currentPlanStep != null
                    && lastExecStatusTick == currentTick
                    && shouldStopSameTickChain(currentPlanStep, currentTick)) {
                    writeCompletedThisTick = true;
                }
                boolean containerAccessAllowed = curState.getStepStarted()
                    || currentPlanStep == null
                    || isContainerAccessAllowedForStep(currentPlanStep, level);

                InventorySnapshotCache.CachedSnapshot invSnap = inventorySnapshotCache.getOrBuild(companion, currentTick);
                Map<String, Integer> immutableInv = invSnap.counts();
                Set<String> eventTags = collectWakeEventTags(companion, immutableInv, stepWantsMenuWake(currentPlanStep));

                Map<String, Map<String, String>> stepOutputsForTick = entry.confirmedStepOutputs.isEmpty()
                    ? Map.of()
                    : Map.copyOf(entry.confirmedStepOutputs);
                String watchType = currentPlanStep == null ? null : PlanEngine.localWatchFor(curState, currentPlanStep);
                if (watchType != null) {
                    if (watchBudget == null) watchBudget = new WatchBudget();
                    Map<String, String> localWatchPayload = evaluateLocalWatchForStep(
                        entry, currentPlanStep, watchType, level, companion, currentTick, curState.getStepStarted(), watchBudget
                    );
                    if (localWatchPayload == null) break; // Exhausted this tick's read budget.
                    Map<String, Map<String, String>> merged = new LinkedHashMap<>(stepOutputsForTick);
                    merged.put(PlanEngine.LOCAL_WATCH_PREFIX + currentPlanStep.id(), localWatchPayload);
                    stepOutputsForTick = Collections.unmodifiableMap(merged);
                } else {
                    clearLocalWatchIfNot(entry.jobId, curState.getPlanRev(), currentPlanStep == null ? null : currentPlanStep.id());
                }

                int remBreak = Math.max(0, curState.getBudget().breakBudget() - journal.getBreakBudgetUsed(entry.jobId) - entry.pathClearBlocksUsed);
                int remPlace = Math.max(0, curState.getBudget().placeBudget() - journal.getPlaceBudgetUsed(entry.jobId));
                boolean inHazard = companion != null && (companion.isInLava() || companion.isOnFire());
                float compHealth = companion != null ? companion.getHealth() : 20f;
                int compFood = companion != null ? companion.getFoodData().getFoodLevel() : 20;
                int freeSlots = invSnap.freeMainSlots();
                float mainHandDur = computeMainHandDurabilityRatio(companion);
                JobReceiptView latestReceipt = curState.taskReceipt(journal.buildJobReceipt(entry.jobId));
                boolean ownerPresent = boundOwner != null && !boundOwner.isRemoved();
                boolean ownerSameDim = ownerPresent && companion != null && boundOwner.serverLevel() == companion.serverLevel();

                Objective.Advice advice = null;
                if (curState.getObjective() != null && currentPlanStep == null && !cancelling
                    && companion != null && companion.isAlive() && !latestReceipt.hasUnresolvedEffects()) {
                    try {
                        advice = objectives.decide(curState, entry.objectiveMemory, companion, level,
                            invSnap.mainCounts(), accessPolicy, currentTick);
                    } catch (RuntimeException failure) {
                        // Third-party recipe and capability probes can throw. Never dispatch a partial choice.
                        advice = Objective.Advice.blocked(PauseReason.RECIPE_UNAVAILABLE,
                            "Failed to inspect objective inputs: " + failure.getClass().getSimpleName());
                    }
                }
                var mainStock = companion == null ? null : invSnap.mainCounts();
                // With an empty hand the current target may already forbid placement. Keep
                // the executor's more specific denial instead of blaming inventory.
                if (mainStock != null && !curState.getStepStarted() && currentPlanStep != null
                    && "place_block".equals(currentPlanStep.type()) && !currentPlanStep.ensureBlock()
                    && currentPlanStep.targetPos() != null && currentPlanStep.itemId() != null
                    && !mainStock.containsKey(currentPlanStep.itemId())
                    && WorldInteractions.placementDenial(level, accessPolicy, currentPlanStep.targetPos(), remPlace) != null) {
                    mainStock = null;
                }
                PlanTickInput input = new PlanTickInput(
                    worldId,
                    currentTick,
                    cancelling,
                    (companion != null && companion.isAlive()) || driverMode,
                    (companion != null && !companion.isRemoved()) || driverMode,
                    companion != null ? BlockPosDto.from(companion.blockPosition()) : null,
                    ownerPresent,
                    boundOwner != null ? BlockPosDto.from(boundOwner.blockPosition()) : null,
                    executor.getOpenContainerPos(),
                    lastExecStatus,
                    lastExecDetail,
                    latestReceipt,
                    immutableInv,
                    containerAccessAllowed,
                    lastExecOpId,
                    immutableInv,
                    invSnap.tags(),
                    remBreak,
                    remPlace,
                    latestReceipt.deliveredCount(),
                    entry.jobId,
                    compHealth,
                    compFood,
                    inHazard,
                    companion != null && companion.isSleeping(),
                    companion != null && companion.isPassenger(),
                    eventTags,
                    stepOutputsForTick,
                    !preemptedJobIds.isEmpty(),
                    freeSlots,
                    mainHandDur,
                    compHealth,
                    compFood,
                    ownerSameDim,
                    inventoryChangeSeq,
                    menuChangeSeq,
                    advice,
                    mainStock
                );

                PlanTickOutput output = PlanEngine.tick(curState, input);
                if (output.getState().getStatus().isSettled()) {
                    entry.blockGoals = entry.goals.review(output.getState().getSteps(),
                        worldId.equals(curState.getWorldId()) ? level : null, accessPolicy, remBreak, remPlace);
                    if (entry.blockGoals != null) output = output.reviewBlockGoals(entry.blockGoals.problem());
                }
                entry.state = output.getState();
                syncDedup(entry);
                PlanDecision decision = output.getDecision();

                if (lastExecStatus != StepExecutionStatus.IN_PROGRESS) {
                    clearLastExecStatus();
                }

                if (decision instanceof PlanDecision.IssueAction issue) {
                    if ((companion != null || driverMode) && !cancelling) {
                        if (invalidateStaleDirection(entry, companion)) return;
                        PlanStepDto nextStep = issue.getStep();
                        if (entry.attempts.size() == 4) entry.attempts.removeFirst();
                        entry.attempts.addLast(Map.of("step_id", nextStep.id(), "type", nextStep.type()));
                        entry.blockInput = switch (nextStep.type()) {
                            case "place_block", "break_block", "use_block" ->
                                new BlockInput(issue.getStepIndex(), nextStep, "not_issued", null, null);
                            default -> null;
                        };
                        if (nextStep.ensureBlock()) entry.goals.begin(issue.getStepIndex(), nextStep);
                        executor.startStep(entry.jobId, entry.state.getPlanRev(), nextStep, level, companion, currentTick);
                        ActionExecutor.TickOutcome firstTick = driverMode
                            ? stepDriverForTest.tick(entry.jobId, entry.state.getPlanRev(), nextStep, currentTick)
                            : executor.tickActiveStep(server, level, companion, boundOwner, currentTick);
                        entry.pathClearBlocksUsed += executor.consumePathBlocksCleared();
                        captureHarvestSummaryIfActive(entry);
                        setLastExecOutcome(entry, firstTick, currentTick);
                        publishJobSnapshot(entry);
                        if (shouldStopSameTickChain(nextStep, currentTick)) {
                            writeCompletedThisTick = true;
                            break;
                        }
                        nonBlockingStepsIssued++;
                        if (lastExecStatus == StepExecutionStatus.SUCCEEDED
                            && nonBlockingStepsIssued < maxNonBlockingSteps
                            && !cancelling) {
                            continue;
                        }
                    }
                    break;
                } else if (decision instanceof PlanDecision.WaitTick wt) {
                    if ("wait_woken".equals(wt.getReason()) || "advance_next_step".equals(wt.getReason())) {
                        clearLocalWatch();
                    }
                    if (yieldIfRequested(entry, companion)) break;
                    if (("wait_started".equals(wt.getReason()) || "advance_next_step".equals(wt.getReason()))
                        && companion != null) {
                        if ("wait_started".equals(wt.getReason())) {
                            companion.releaseAutonomousMovement();
                        }
                        if (companion.isPassenger()) {
                            companion.releaseMountedSteering();
                        }
                    }
                    if ("step_in_progress".equals(wt.getReason()) && (companion != null || driverMode) && !cancelling && entry.state.getStepStarted()) {
                        int lookaheadIndex = entry.state.getStepIndex() + 1;
                        List<PlanStepDto> curSteps = entry.state.getSteps();
                        if (lookaheadIndex >= 0 && lookaheadIndex < curSteps.size()) {
                            if (driverMode) {
                                stepDriverForTest.onLookahead(
                                    entry.jobId, entry.state.getPlanRev(), curSteps.get(lookaheadIndex), currentTick
                                );
                            } else {
                                executor.prepareNextStepLookahead(
                                    level, companion, entry.jobId, entry.state.getPlanRev(), curSteps.get(lookaheadIndex)
                                );
                            }
                        } else {
                            executor.invalidatePreparedLookahead();
                        }
                    }
                    if (PlanEngine.isChainableWait(wt)
                        && !cancelling
                        && !writeCompletedThisTick
                        && !executor.shouldDeferWorldWrite(currentTick)
                        && nonBlockingStepsIssued < maxNonBlockingSteps) {
                        continue;
                    }
                    break;
                } else {
                    TransitionKind transitionKind = (decision instanceof PlanDecision.Complete)
                        ? TransitionKind.COMPLETE
                        : (decision instanceof PlanDecision.Pause || decision instanceof PlanDecision.Fail
                            ? TransitionKind.YIELD : TransitionKind.CANCEL_OR_INVALIDATE);
                    cleanupStepTransition(transitionKind, companion);
                    clearLastExecStatus();
                    clearLocalWatch();
                    entry.settledAtMs = System.currentTimeMillis();
                    if (decision instanceof PlanDecision.Stop) entry.stoppedAtTick = currentTick;
                    lastCompletedTaskDurationMs = Math.max(1L, entry.settledAtMs - entry.submittedAtMs);
                    activeJobId = null;
                    clearJobVolatileState(entry);
                    if (decision instanceof PlanDecision.Stop || decision instanceof PlanDecision.Invalidate) {
                        notifyPersist = true;
                    }

                    publishJobSnapshot(entry);
                    publishSettlement(entry);

                    if (!cancelling && !(decision instanceof PlanDecision.Stop) && !(decision instanceof PlanDecision.Invalidate)) {
                        promoteNextEligibleJob();
                    }
                    evictTerminalJobsIfNeeded();
                    break;
                }
            }
            publishedActiveJobId = getActiveJobId();
        }
        if (notifyPersist) {
            notifyStateChanged();
        }
    }

    private boolean shouldStopSameTickChain(PlanStepDto step, long tick) {
        boolean deferred = executor.shouldDeferWorldWrite(tick);
        if (step.ensureBlock() && lastExecStatus == StepExecutionStatus.SUCCEEDED && lastExecOpId == null) {
            return deferred;
        }
        return shouldStopSameTickChain(step.type(), lastExecStatus, deferred);
    }

    public static boolean shouldStopSameTickChain(
        @Nullable String stepType,
        StepExecutionStatus status,
        boolean worldWriteDeferred
    ) {
        if (worldWriteDeferred) {
            return true;
        }
        if (status != StepExecutionStatus.SUCCEEDED || stepType == null) {
            return false;
        }
        ActionRegistry.ActionSpec spec = ActionRegistry.get(stepType);
        return spec != null && spec.mutatesAnyWrite();
    }

    /** One allowance per server tick, shared by chained conditions and waits. */
    private final class WatchBudget {
        int cells = localWatchMaxCellsPerTick;
        int entities = localWatchMaxEntitiesPerTick;

        boolean canRead(LocalWatchSpec spec) {
            if (!spec.isBlockWatch()) return entities > 0;
            int side = 2 * spec.radius() + 1;
            return cells >= Math.min(localWatchMaxCellsPerTick, side * side * side);
        }
    }

    @Nullable
    private Map<String, String> evaluateLocalWatchForStep(
        JobEntry entry,
        PlanStepDto step,
        String wakeType,
        @Nullable ServerLevel level,
        @Nullable CompanionPlayer companion,
        long currentTick,
        boolean alreadyStarted,
        WatchBudget budget
    ) {
        long startNs = diagnostics.start();
        localWatchStats.totalChecks++;
        try {
            LocalWatchProbe probe = localWatchProbeForTest != null
                ? localWatchProbeForTest
                : (level != null ? createLiveLocalWatchProbe(level, companion) : null);
            if (probe == null) {
                clearLocalWatch();
                return fatalUnknownPayload("local_watch_probe_unavailable", wakeType);
            }
            String currentDim = AccessPolicy.normalizeDimension(probe.currentDimension());
            String requestedDim = step.dimensionId() != null && !step.dimensionId().isBlank()
                ? AccessPolicy.normalizeDimension(step.dimensionId())
                : currentDim;
            int defaultRadius = ("block_changed".equals(wakeType) || "block_present".equals(wakeType))
                ? ActionRegistry.DEFAULT_LOCAL_BLOCK_WATCH_RADIUS
                : ActionRegistry.DEFAULT_LOCAL_ENTITY_WATCH_RADIUS;
            int radius = step.radius() != null ? step.radius() : defaultRadius;
            BlockPosDto center = step.targetPos() != null
                ? step.targetPos()
                : (companion != null ? BlockPosDto.from(companion.blockPosition()) : BlockPosDto.from(net.minecraft.core.BlockPos.ZERO));
            Set<String> blockIds = step.blockIds().isEmpty()
                ? Set.of()
                : Set.copyOf(step.blockIds().stream().map(b -> b.trim().toLowerCase(Locale.ROOT)).toList());
            LocalWatchSpec spec = new LocalWatchSpec(
                wakeType, requestedDim, center, radius, blockIds,
                step.entityType(), step.entityUuid(), step.itemId(), step.itemTag()
            );

            if (!requestedDim.equals(currentDim)) {
                clearLocalWatch();
                return fatalUnknownPayload("dimension_changed: expected " + requestedDim + ", actual " + currentDim, spec.scopeKey());
            }

            if (!budget.canRead(spec)) return null;
            // Presence guards sample the current decision only. A later loop iteration must re-read,
            // even if no event fired and the periodic wait recheck interval has not elapsed yet.
            if (!"wait".equals(step.type())) {
                clearLocalWatch();
                if (level != null && !knownConditionTargets(spec)) {
                    return fatalUnknownPayload("Unknown or unsupported local " + wakeType + " target", spec.scopeKey());
                }
                boolean shared = !spec.isBlockWatch() && budget.entities < localWatchMaxEntitiesPerTick;
                LocalTargetEvalResult sample = runLocalWatchProbe(probe, spec, null, null, null, currentTick, budget);
                recordLocalWatchScan(sample, false);
                if (shared && sample.truncated() && sample.status() == WorldObservation.WatchEvalStatus.UNKNOWN) return null;
                return toLocalWatchPayload(spec, sample.status(), sample);
            }

            long curPolicyVer = probe.policyVersion();
            ActiveLocalWatch watch = activeLocalWatch;
            boolean isNew = watch == null || !watch.matches(entry.jobId, entry.state.getPlanRev(), step.id());
            if (isNew) {
                watch = new ActiveLocalWatch(entry.jobId, entry.state.getPlanRev(), step.id(), spec, curPolicyVer, currentTick);
                activeLocalWatch = watch;
                LocalTargetEvalResult initial = runLocalWatchProbe(probe, spec, null, null, null, currentTick, budget);
                watch.lastScanTick = currentTick;
                watch.baselineSnapshot = initial.blockSnapshot();
                watch.latestSnapshot = initial.blockSnapshot();
                recordLocalWatchScan(initial, false);
                WorldObservation.WatchEvalStatus entryStatus = spec.isChangeWatch()
                    ? (initial.status() == WorldObservation.WatchEvalStatus.MATCHED ? WorldObservation.WatchEvalStatus.NOT_MATCHED : initial.status())
                    : initial.status();
                Map<String, String> payload = toLocalWatchPayload(spec, entryStatus, initial);
                watch.lastPayload = payload;
                if (entryStatus == WorldObservation.WatchEvalStatus.MATCHED) {
                    localWatchStats.totalWakeups++;
                    clearLocalWatch();
                }
                return payload;
            }

            if (watch.policyRevoked || watch.policyVersion != curPolicyVer) {
                clearLocalWatch();
                return fatalUnknownPayload("policy_revoked: protection policy changed during local watch", spec.scopeKey());
            }
            if (watch.dimensionInvalidated || !watch.spec.dimensionId().equals(currentDim)) {
                clearLocalWatch();
                return fatalUnknownPayload("dimension_changed: dimension changed during local watch", spec.scopeKey());
            }
            if (!alreadyStarted) {
                return watch.lastPayload;
            }

            boolean dirtyTriggered = watch.dirty || watch.dirtyOverflow;
            boolean periodicDue = (currentTick - watch.lastScanTick) >= localWatchRecheckIntervalTicks;
            boolean shouldScan = switch (localWatchMode) {
                case EVENT_ONLY -> dirtyTriggered;
                case PERIODIC_ONLY -> periodicDue;
                case HYBRID -> dirtyTriggered || periodicDue;
            };
            if (!shouldScan) {
                return watch.lastPayload;
            }

            boolean useFullRecheck = (localWatchMode == LocalWatchMode.PERIODIC_ONLY)
                || !dirtyTriggered
                || watch.dirtyOverflow;
            Set<Long> dirtyChunksArg = useFullRecheck ? null : Set.copyOf(watch.dirtyChunks);
            Set<BlockPosDto> dirtyPosArg = useFullRecheck ? null : Set.copyOf(watch.dirtyPositions);
            watch.dirtyChunks.clear();
            watch.dirtyPositions.clear();
            watch.dirty = false;
            watch.dirtyOverflow = false;
            watch.lastScanTick = currentTick;

            WorldObservation.LocalBlockSnapshot prevForScan = watch.latestSnapshot;
            LocalTargetEvalResult res = runLocalWatchProbe(probe, spec, prevForScan, dirtyChunksArg, dirtyPosArg, currentTick, budget);
            if (res.blockSnapshot() != null) {
                watch.latestSnapshot = res.blockSnapshot();
            }
            WorldObservation.WatchEvalStatus effectiveStatus = res.status();
            if (spec.isChangeWatch() && res.blockSnapshot() != null) {
                effectiveStatus = res.blockSnapshot().evaluateChanged(watch.baselineSnapshot, spec.blockIds());
            }
            recordLocalWatchScan(res, useFullRecheck);
            Map<String, String> payload = toLocalWatchPayload(spec, effectiveStatus, res);
            watch.lastPayload = payload;
            if (effectiveStatus == WorldObservation.WatchEvalStatus.MATCHED) {
                localWatchStats.totalWakeups++;
                clearLocalWatch();
            }
            return payload;
        } finally {
            if (startNs != 0L) localWatchStats.recordDuration(System.nanoTime() - startNs);
        }
    }

    // Check the current server's registries here, never on the HTTP validation thread.
    private static boolean knownConditionTargets(LocalWatchSpec spec) {
        if (spec.isBlockWatch()) {
            for (String id : spec.blockIds()) {
                var key = ResourceLocation.tryParse(id);
                if (key == null || !ForgeRegistries.BLOCKS.containsKey(key)) return false;
                var block = ForgeRegistries.BLOCKS.getValue(key);
                if (block == null || block.defaultBlockState().isAir()) return false;
            }
        } else if ("entity_present".equals(spec.wakeType())) {
            if (spec.entityType() != null) {
                var key = ResourceLocation.tryParse(spec.entityType());
                if (key == null || !ForgeRegistries.ENTITY_TYPES.containsKey(key)) return false;
            }
        } else {
            if (spec.itemId() != null) {
                var key = ResourceLocation.tryParse(spec.itemId());
                if (key == null || !ForgeRegistries.ITEMS.containsKey(key) || "minecraft:air".equals(spec.itemId())) return false;
            }
            if (spec.itemTag() != null) {
                var key = ResourceLocation.tryParse(spec.itemTag().replaceFirst("^(#|tag:)", ""));
                var tags = ForgeRegistries.ITEMS.tags();
                if (key == null || tags == null || !tags.isKnownTagName(tags.createTagKey(key))) return false;
            }
        }
        return true;
    }

    private LocalTargetEvalResult runLocalWatchProbe(
        LocalWatchProbe probe,
        LocalWatchSpec spec,
        @Nullable WorldObservation.LocalBlockSnapshot previous,
        @Nullable Set<Long> dirtyChunks,
        @Nullable Set<BlockPosDto> dirtyPositions,
        long tick,
        WatchBudget budget
    ) {
        LocalTargetEvalResult result = switch (spec.wakeType()) {
            case "block_changed", "block_present" ->
                probe.evaluateBlock(spec, previous, dirtyChunks, dirtyPositions, tick, budget.cells);
            case "entity_present" ->
                probe.evaluateEntity(spec, tick, budget.entities);
            case "drop_present" ->
                probe.evaluateDrop(spec, tick, budget.entities);
            default -> new LocalTargetEvalResult(
                WorldObservation.WatchEvalStatus.UNKNOWN, null, "unsupported_watch_type",
                0, false, 0, 0, null, null
            );
        };
        if (spec.isBlockWatch()) budget.cells -= result.scannedCount();
        else budget.entities -= result.scannedCount();
        return result;
    }

    private void recordLocalWatchScan(LocalTargetEvalResult res, boolean isPeriodic) {
        localWatchStats.totalScans++;
        if (isPeriodic) {
            localWatchStats.totalPeriodicRechecks++;
        }
        int scanned = Math.max(0, res.scannedCount());
        localWatchStats.totalCellsOrEntitiesScanned += scanned;
        if (scanned > localWatchStats.maxSingleTickScanned) {
            localWatchStats.maxSingleTickScanned = scanned;
        }
    }

    private static Map<String, String> fatalUnknownPayload(String detail, @Nullable String scopeKey) {
        Map<String, String> out = new LinkedHashMap<>();
        out.put("status", "fatal_unknown");
        out.put("detail", detail);
        if (scopeKey != null) out.put("scope", scopeKey);
        return out;
    }

    private static Map<String, String> toLocalWatchPayload(
        LocalWatchSpec spec,
        WorldObservation.WatchEvalStatus status,
        LocalTargetEvalResult res
    ) {
        Map<String, String> out = new LinkedHashMap<>();
        out.put("status", status.name().toLowerCase(Locale.ROOT));
        out.put("scope", spec.scopeKey());
        String detail = res.detail() == null ? "" : res.detail();
        if (status == WorldObservation.WatchEvalStatus.UNKNOWN) {
            StringBuilder sb = new StringBuilder(detail.isBlank() ? "unknown" : detail);
            if (res.unloadedChunks() > 0 && !detail.toLowerCase(Locale.ROOT).contains("unloaded")) {
                sb.append(" (unloaded_chunks=").append(res.unloadedChunks()).append(")");
            }
            if (res.protectedCount() > 0 && !detail.toLowerCase(Locale.ROOT).contains("protected")) {
                sb.append(" (protected=").append(res.protectedCount()).append(")");
            }
            if (res.truncated() && !detail.toLowerCase(Locale.ROOT).contains("truncated")) {
                sb.append(" (truncated=true)");
            }
            detail = sb.toString();
        }
        out.put("detail", detail);
        out.put("unloaded_chunks", Integer.toString(res.unloadedChunks()));
        out.put("protected_count", Integer.toString(res.protectedCount()));
        out.put("truncated", Boolean.toString(res.truncated()));
        if (res.matchedPos() != null) out.put("matched_pos", res.matchedPos().key());
        if (res.matchedId() != null) out.put("matched_id", res.matchedId());
        return out;
    }

    private LocalWatchProbe createLiveLocalWatchProbe(ServerLevel level, @Nullable CompanionPlayer companion) {
        ObservationStore store = activeLocalWatchStore();
        return new LocalWatchProbe() {
            @Override
            public String currentDimension() {
                return AccessPolicy.dimensionIdOf(level);
            }

            @Override
            public long policyVersion() {
                return store.currentVersion();
            }

            @Override
            public LocalTargetEvalResult evaluateBlock(
                LocalWatchSpec spec,
                @Nullable WorldObservation.LocalBlockSnapshot previous,
                @Nullable Set<Long> dirtyChunks,
                @Nullable Set<BlockPosDto> dirtyPositions,
                long tick,
                int maxCellsBudget
            ) {
                BlockPosDto center = spec.center() != null ? spec.center() : BlockPosDto.from(net.minecraft.core.BlockPos.ZERO);
                WorldObservation.LocalWatchScope scope = new WorldObservation.LocalWatchScope(
                    spec.dimensionId(), center, spec.radius(), spec.radius(), spec.blockIds()
                );
                var grid = WorldObservation.createLocalWatchGrid(level, accessPolicy, scope.blockIds());
                WorldObservation.LocalBlockSnapshot snap = WorldObservation.rebuildLocalSnapshotIncremental(
                    previous, grid, scope, store.currentVersion(), tick, dirtyChunks, dirtyPositions, maxCellsBudget
                );
                store.putLocalWatchSnapshot(
                    new ObservationStore.LocalWatchCacheKey(scope.dimensionId(), scope.center(), scope.radius(), scope.verticalRadius(), scope.blockIds()),
                    snap
                );
                WorldObservation.WatchEvalStatus status = spec.isChangeWatch()
                    ? (previous == null ? WorldObservation.WatchEvalStatus.NOT_MATCHED : snap.evaluateChanged(previous, spec.blockIds()))
                    : snap.evaluatePresent(spec.blockIds());
                return new LocalTargetEvalResult(
                    status,
                    snap,
                    "block_" + status.name().toLowerCase(Locale.ROOT),
                    snap.cellsScanned(),
                    snap.truncated(),
                    snap.unloadedChunks().size(),
                    snap.protectedPositions().size(),
                    snap.knownBlocks().isEmpty() ? null : snap.knownBlocks().keySet().iterator().next(),
                    snap.knownBlocks().isEmpty() ? null : snap.knownBlocks().values().iterator().next()
                );
            }

            @Override
            public LocalTargetEvalResult evaluateEntity(LocalWatchSpec spec, long tick, int maxEntitiesBudget) {
                BlockPosDto center = spec.center() != null ? spec.center() : BlockPosDto.from(net.minecraft.core.BlockPos.ZERO);
                int r = Math.max(1, spec.radius());
                int unloadedChunks = countUnloadedChunks(center, r, level.getChunkSource()::hasChunk);
                if (unloadedChunks >= totalChunksInRadius(center, r)) {
                    return new LocalTargetEvalResult(WorldObservation.WatchEvalStatus.UNKNOWN, null, "chunk_unloaded", 0, false, unloadedChunks, 0, null, null);
                }
                AABB box = new AABB(center.x() - r, center.y() - r, center.z() - r, center.x() + r + 1, center.y() + r + 1, center.z() + r + 1);
                List<Entity> candidates = new ArrayList<>();
                level.getEntities(EntityTypeTest.forClass(Entity.class), box,
                    e -> e != companion && e.isAlive() && !e.isRemoved(), candidates, maxEntitiesBudget + 1);
                int scanned = 0;
                boolean truncated = false;
                for (Entity ent : candidates) {
                    if (scanned >= maxEntitiesBudget) {
                        truncated = true;
                        break;
                    }
                    scanned++;
                    var typeKey = ForgeRegistries.ENTITY_TYPES.getKey(ent.getType());
                    String typeId = typeKey == null ? "" : typeKey.toString();
                    boolean uuidMatch = spec.entityUuid() == null || spec.entityUuid().isBlank()
                        || spec.entityUuid().equalsIgnoreCase(ent.getUUID().toString());
                    boolean typeMatch = spec.entityType() == null || spec.entityType().isBlank()
                        || spec.entityType().equalsIgnoreCase(typeId);
                    if (uuidMatch && typeMatch) {
                        return new LocalTargetEvalResult(
                            WorldObservation.WatchEvalStatus.MATCHED, null, "entity_matched",
                            scanned, false, unloadedChunks, 0, BlockPosDto.from(ent.blockPosition()), typeId
                        );
                    }
                }
                WorldObservation.WatchEvalStatus st = resolveEntitySearchStatus(truncated, unloadedChunks);
                String detail = !truncated && unloadedChunks > 0 ? "chunk_unloaded" : "entity_" + st.name().toLowerCase(Locale.ROOT);
                return new LocalTargetEvalResult(st, null, detail, scanned, truncated, unloadedChunks, 0, null, null);
            }

            @Override
            public LocalTargetEvalResult evaluateDrop(LocalWatchSpec spec, long tick, int maxEntitiesBudget) {
                BlockPosDto center = spec.center() != null ? spec.center() : BlockPosDto.from(net.minecraft.core.BlockPos.ZERO);
                int r = Math.max(1, spec.radius());
                int unloadedChunks = countUnloadedChunks(center, r, level.getChunkSource()::hasChunk);
                if (unloadedChunks >= totalChunksInRadius(center, r)) {
                    return new LocalTargetEvalResult(WorldObservation.WatchEvalStatus.UNKNOWN, null, "chunk_unloaded", 0, false, unloadedChunks, 0, null, null);
                }
                AABB box = new AABB(center.x() - r, center.y() - r, center.z() - r, center.x() + r + 1, center.y() + r + 1, center.z() + r + 1);
                List<ItemEntity> candidates = new ArrayList<>();
                level.getEntities(EntityTypeTest.forClass(ItemEntity.class), box,
                    e -> e.isAlive() && !e.isRemoved(), candidates, maxEntitiesBudget + 1);
                String normTag = spec.itemTag() == null ? null : spec.itemTag().trim().toLowerCase(Locale.ROOT)
                    .replaceFirst("^#", "").replaceFirst("^tag:", "");
                int scanned = 0;
                boolean truncated = false;
                for (ItemEntity itemEnt : candidates) {
                    if (scanned >= maxEntitiesBudget) {
                        truncated = true;
                        break;
                    }
                    scanned++;
                    ItemStack st = itemEnt.getItem();
                    if (st.isEmpty()) continue;
                    String itemId = PacketEvidenceBus.itemIdOf(st);
                    boolean idMatch = spec.itemId() == null || spec.itemId().isBlank() || spec.itemId().equalsIgnoreCase(itemId);
                    boolean tagMatch = normTag == null || normTag.isEmpty()
                        || st.getTags().anyMatch(tk -> tk.location().toString().equalsIgnoreCase(normTag));
                    if (idMatch && tagMatch) {
                        return new LocalTargetEvalResult(
                            WorldObservation.WatchEvalStatus.MATCHED, null, "drop_matched",
                            scanned, false, unloadedChunks, 0, BlockPosDto.from(itemEnt.blockPosition()), itemId
                        );
                    }
                }
                WorldObservation.WatchEvalStatus st = resolveEntitySearchStatus(truncated, unloadedChunks);
                String detail = !truncated && unloadedChunks > 0 ? "chunk_unloaded" : "drop_" + st.name().toLowerCase(Locale.ROOT);
                return new LocalTargetEvalResult(st, null, detail, scanned, truncated, unloadedChunks, 0, null, null);
            }
        };
    }

    public static int countUnloadedChunks(
        BlockPosDto center,
        int radius,
        java.util.function.BiPredicate<Integer, Integer> isChunkLoaded
    ) {
        int r = Math.max(1, radius);
        int minCx = (center.x() - r) >> 4;
        int maxCx = (center.x() + r) >> 4;
        int minCz = (center.z() - r) >> 4;
        int maxCz = (center.z() + r) >> 4;
        int unloaded = 0;
        for (int cx = minCx; cx <= maxCx; cx++) {
            for (int cz = minCz; cz <= maxCz; cz++) {
                if (!isChunkLoaded.test(cx, cz)) {
                    unloaded++;
                }
            }
        }
        return unloaded;
    }

    public static int totalChunksInRadius(BlockPosDto center, int radius) {
        int r = Math.max(1, radius);
        int minCx = (center.x() - r) >> 4;
        int maxCx = (center.x() + r) >> 4;
        int minCz = (center.z() - r) >> 4;
        int maxCz = (center.z() + r) >> 4;
        return (maxCx - minCx + 1) * (maxCz - minCz + 1);
    }

    public static WorldObservation.WatchEvalStatus resolveEntitySearchStatus(boolean truncated, int unloadedChunks) {
        return (truncated || unloadedChunks > 0)
            ? WorldObservation.WatchEvalStatus.UNKNOWN
            : WorldObservation.WatchEvalStatus.NOT_MATCHED;
    }

    private static boolean stepWantsMenuWake(@Nullable PlanStepDto step) {
        if (step == null || !"wait".equals(step.type()) || step.wakeOn() == null || step.wakeOn().isBlank()) {
            return false;
        }
        String wake = step.wakeOn().toLowerCase(Locale.ROOT);
        return wake.contains("menu_data_changed") || wake.contains("furnace_output_ready");
    }

    private Set<String> collectWakeEventTags(
        @Nullable CompanionPlayer companion,
        Map<String, Integer> currentInv,
        boolean inspectMenuForWake
    ) {
        Set<String> tags = new HashSet<>();

        if (lastObservedInventoryCounts != null) {
            boolean anyInvChanged = false;
            Set<String> keys = new HashSet<>(lastObservedInventoryCounts.keySet());
            keys.addAll(currentInv.keySet());
            for (String itemId : keys) {
                if (!Objects.equals(lastObservedInventoryCounts.getOrDefault(itemId, 0), currentInv.getOrDefault(itemId, 0))) {
                    tags.add("inventory_changed:" + itemId);
                    anyInvChanged = true;
                }
            }
            if (anyInvChanged) {
                inventoryChangeSeq++;
            }
        }
        lastObservedInventoryCounts = currentInv;

        if (!inspectMenuForWake) {
            if (companion == null || companion.containerMenu == null || companion.containerMenu == companion.inventoryMenu) {
                clearWakeSmeltCache();
            }
            return Set.copyOf(tags);
        }

        if (companion != null && companion.containerMenu != null && companion.containerMenu != companion.inventoryMenu) {
            AbstractContainerMenu menu = companion.containerMenu;
            long gen = evidenceBus != null ? evidenceBus.getCurrentMenuGeneration() : 0L;
            int slotCount = menu.slots.size();
            boolean sameMenu = menu == lastWakeSmeltMenu
                && menu.containerId == lastWakeSmeltContainerId
                && gen == lastObservedFurnaceMenuGen;
            CraftingAndSmelting.SmeltingLayout layout;
            if (lastWakeSmeltLayout != null
                && sameMenu
                && slotCount == lastWakeSmeltSlotCount
                && CraftingAndSmelting.isSmeltingLayoutStable(menu, companion, lastWakeSmeltLayout)) {
                layout = lastWakeSmeltLayout;
            } else {
                layout = CraftingAndSmelting.findSmeltingLayout(menu, companion, null);
                lastWakeSmeltLayout = layout;
                lastWakeSmeltMenu = menu;
                lastWakeSmeltContainerId = menu.containerId;
                lastWakeSmeltSlotCount = slotCount;
                if (!sameMenu) {
                    lastObservedFurnaceState = "";
                }
            }
            CraftingAndSmelting.FurnaceStatusSnapshot snap = layout != null
                ? CraftingAndSmelting.inspectFurnace(companion, layout)
                : null;
            if (snap != null) {
                String state = snap.progressKnown()
                    ? (snap.isLit() + ":" + snap.cookProgress() + ":" + snap.resultCount() + ":" + snap.resultItemId())
                    : (snap.inputCount() + ":" + snap.inputItemId() + ":" + snap.fuelCount() + ":" + snap.resultCount() + ":" + snap.resultItemId());
                if (sameMenu && !state.equals(lastObservedFurnaceState)) {
                    tags.add("menu_data_changed");
                    menuChangeSeq++;
                }
                lastObservedFurnaceMenuGen = gen;
                lastObservedFurnaceState = state;
                if (snap.resultCount() > 0) {
                    tags.add("furnace_output_ready");
                }
            } else {
                lastObservedFurnaceMenuGen = gen;
                lastObservedFurnaceState = "";
            }
        } else {
            clearWakeSmeltCache();
        }
        return Set.copyOf(tags);
    }

    private void clearWakeSmeltCache() {
        lastWakeSmeltLayout = null;
        lastWakeSmeltMenu = null;
        lastWakeSmeltContainerId = -1;
        lastWakeSmeltSlotCount = -1;
        lastObservedFurnaceMenuGen = -1L;
        lastObservedFurnaceState = "";
    }

    private void publishSettlement(JobEntry entry) {
        JobStatus status = entry.state.getStatus();
        // Preserve the in-process stop notification for invalidated jobs. EventCursor
        // derives the distinct MCP event from status without sending two notifications.
        String type = status == JobStatus.INVALIDATED ? "plan_stopped" : status.settlementEvent();
        Map<String, Object> ev = new LinkedHashMap<>();
        ev.put("job_id", entry.jobId);
        ev.put("status", status.wire());
        ev.put("pause_reason", entry.state.getPauseReason() == null ? null : entry.state.getPauseReason().wire());
        ev.put("detail", entry.state.getDetail());
        ev.put("resumable", false);
        ev.put("terminal", status.isTerminal());
        eventPublisher.publish(type, ev);
    }

    private void clearJobVolatileState(JobEntry entry) {
        entry.ownerIntent = null;
        entry.directionCurrent = null;
        entry.objectiveMemory = null;
        entry.suspendedStep = null;
        entry.confirmedStepOutputs.clear();
        entry.queuedReason = null;
        entry.blockingOps = List.of();
        entry.nextAction = null;
    }

    private void updateQueueState(JobEntry entry, String reason, String nextAction) {
        if (Objects.equals(entry.queuedReason, reason)) return;
        entry.queuedReason = Objects.requireNonNull(reason);
        entry.blockingOps = List.of();
        entry.nextAction = nextAction;
        publishJobSnapshot(entry);
        Map<String, Object> ev = new LinkedHashMap<>();
        ev.put("job_id", entry.jobId);
        ev.put("status", entry.state.getStatus().wire());
        ev.put("queued_reason", reason);
        ev.put("blocking_ops", List.of());
        ev.put("next_action", nextAction);
        eventPublisher.publish("plan_queued", ev);
    }

    private static void collectStepIds(List<PlanStepDto> steps, Set<String> out) {
        if (steps == null || steps.isEmpty()) return;
        for (PlanStepDto s : steps) {
            if (s == null) continue;
            if (s.id() != null && !s.id().isBlank()) out.add(s.id());
            if ("branch".equals(s.type())) {
                collectStepIds(s.thenSteps(), out);
                collectStepIds(s.elseSteps(), out);
            } else if ("loop".equals(s.type())) {
                collectStepIds(s.bodySteps(), out);
            }
        }
    }

    private static PlanState retainSafePrefixStepOutputs(PlanState state, Set<String> prefixIds) {
        Map<String, Map<String, String>> existing = state.getStepOutputs();
        if (existing.isEmpty()) return state;
        Map<String, Map<String, String>> kept = new LinkedHashMap<>();
        for (var e : existing.entrySet()) {
            String key = e.getKey();
            Map<String, String> val = e.getValue();
            if (key.startsWith("__")) {
                int colon = key.indexOf(':');
                String ownerId = colon >= 0 ? key.substring(colon + 1) : "";
                if (ownerId.isEmpty() || prefixIds.contains(ownerId)) {
                    kept.put(key, val);
                }
            } else if (prefixIds.contains(key) && (val == null || !val.containsKey("menu_gen"))) {
                kept.put(key, val);
            }
        }
        return kept.size() == existing.size() ? state : state.withStepOutputs(Map.copyOf(kept));
    }

    private void invalidateStaleStepOutputs(
        JobEntry entry, @Nullable CompanionPlayer companion, @Nullable ServerLevel level, String worldId
    ) {
        if (entry.confirmedStepOutputs.isEmpty() && entry.state.getStepOutputs().isEmpty()) return;
        BlockPosDto openPos = executor.getOpenContainerPos();
        String curDim = level != null ? AccessPolicy.dimensionIdOf(level) : null;
        Set<String> invalidated = new HashSet<>();
        for (var e : entry.confirmedStepOutputs.entrySet()) {
            Map<String, String> out = e.getValue();
            String outWorld = out.get("world_id");
            if (outWorld != null && !outWorld.isBlank() && !outWorld.equals(worldId)) {
                invalidated.add(e.getKey());
                continue;
            }
            String outDim = out.get("dimension_id");
            if (curDim != null && outDim != null && !outDim.isBlank() && !outDim.equals(curDim)) {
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
                    if (companion == null || companion.containerMenu == null || evidenceBus == null
                        || !evidenceBus.matchesOpenMenu(companion.containerMenu, companion.containerMenu.containerId, savedGen)) {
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
        if (invalidated.isEmpty()) return;
        for (String key : invalidated) entry.confirmedStepOutputs.remove(key);
        Map<String, Map<String, String>> stateOutputs = entry.state.getStepOutputs();
        if (invalidated.stream().anyMatch(stateOutputs::containsKey)) {
            Map<String, Map<String, String>> cleaned = new LinkedHashMap<>(stateOutputs);
            for (String key : invalidated) cleaned.remove(key);
            entry.state = entry.state.withStepOutputs(Map.copyOf(cleaned));
        }
    }

    private void recordConfirmedStepOutput(
        JobEntry entry,
        PlanStepDto completedStep,
        @Nullable String confirmedOpId,
        @Nullable ServerLevel level,
        String worldId,
        long currentTick
    ) {
        String stepId = completedStep.id();
        if (stepId == null || stepId.isBlank() || stepId.startsWith("__")) return;
        // A matching cell has no operation. Even an empty output with just a step id
        // would change the loop fingerprint on the first pass.
        if (completedStep.ensureBlock() && (confirmedOpId == null || confirmedOpId.isBlank())) return;
        Map<String, String> out = new LinkedHashMap<>();
        out.put("job_id", entry.jobId);
        out.put("world_id", worldId);
        out.put("dimension_id", AccessPolicy.dimensionIdOf(level));
        out.put("tick", Long.toString(currentTick));

        if ("open_container".equals(completedStep.type())) {
            BlockPosDto openPos = executor.getOpenContainerPos();
            if (openPos != null && (level == null || accessPolicy.checkContainerAccess(level, openPos) == AccessPolicy.ContainerAccess.ALLOWED)) {
                out.put("pos", openPos.key());
                long menuGen = evidenceBus != null ? evidenceBus.getCurrentMenuGeneration() : 0L;
                out.put("menu_gen", Long.toString(menuGen));
            }
        }
        if (confirmedOpId != null && !confirmedOpId.isBlank()) {
            var receipt = journal.buildJobReceipt(entry.jobId);
            OperationReceiptView op = findReceiptOp(receipt, confirmedOpId);
            if (op != null && op.effects() == EffectsState.CONFIRMED && stepId.equals(op.stepId())) {
                if (op.itemId() != null && !op.itemId().isBlank() && !"minecraft:air".equals(op.itemId())) {
                    out.putIfAbsent("item_id", op.itemId());
                }
                int confirmedCount = switch (op.kind()) {
                    case "take" -> op.takenCount();
                    case "put" -> op.putCount();
                    case "drop" -> op.droppedCount();
                    case "deliver" -> op.deliveredCount();
                    default -> 0;
                };
                // A reference follows the logical step, not the last stack. A mixed tag has no single item to return.
                var supply = receipt.supply();
                if (supply != null && "transfer_item".equals(completedStep.type())
                    && stepId.equals(supply.stepId()) && op.kind().equals(supply.kind())) {
                    if (supply.concreteItem().isEmpty()) out.remove("item_id");
                    confirmedCount = supply.confirmed();
                }
                if (confirmedCount > 0) {
                    out.putIfAbsent("count", Integer.toString(confirmedCount));
                }
                if ("take".equals(op.kind()) || "put".equals(op.kind()) || "menu_click".equals(op.kind()) || "menu_button".equals(op.kind())
                    || "smelt_load".equals(op.kind()) || "smelt_collect".equals(op.kind())) {
                    long menuGen = evidenceBus != null ? evidenceBus.getCurrentMenuGeneration() : 0L;
                    out.putIfAbsent("menu_gen", Long.toString(menuGen));
                }
            }
        }
        entry.confirmedStepOutputs.put(stepId, Map.copyOf(out));
    }

    @Nullable
    private static OperationReceiptView findReceiptOp(JobReceiptView receipt, String opId) {
        for (OperationReceiptView op : receipt.operations()) {
            if (opId.equals(op.opId())) return op;
        }
        return null;
    }

    @Nullable
    public PositionSets.Published findPositionSet(String ref) {
        String[] parts = ref.split("/", 3);
        if (parts.length != 3) return null;
        var snapshot = publishedJobSnapshots.get(parts[0]);
        if (snapshot == null) return null;
        var published = snapshot.positionSets().get(parts[2]);
        return published != null && ref.equals(published.ref()) ? published : null;
    }

    @Nullable
    public synchronized JobQuerySnapshot decisionJob(@Nullable String jobId) {
        String selected = jobId == null ? getActiveJobId() : jobId;
        if (selected == null) selected = lastSettledJobId;
        return selected == null ? null : publishedJobSnapshots.get(selected);
    }

    @Nullable
    public JobQuerySnapshot queryJobOffThread(@Nullable String jobId, @Nullable String requestId) {
        String resolvedId = (jobId != null && !jobId.isBlank()) ? jobId
            : ((requestId != null && !requestId.isBlank()) ? publishedJobIdByRequestId.get(requestId) : publishedActiveJobId);
        return resolvedId == null ? null : publishedJobSnapshots.get(resolvedId);
    }

    @Nullable
    public synchronized JobQuerySnapshot queryJob(@Nullable String jobId, @Nullable String requestId) {
        JobEntry entry = (jobId != null && !jobId.isBlank()) ? jobsById.get(jobId)
            : ((requestId != null && !requestId.isBlank()) ? jobsByRequestId.get(requestId)
                : (activeJobId != null ? jobsById.get(activeJobId) : null));
        if (entry == null) return null;
        entry.mcpRoundtrips++;
        publishJobSnapshot(entry);
        return publishedJobSnapshots.get(entry.jobId);
    }

    private static float computeMainHandDurabilityRatio(@Nullable CompanionPlayer companion) {
        if (companion == null) return 1.0f;
        ItemStack main = companion.getMainHandItem();
        if (main == null || main.isEmpty() || !main.isDamageableItem() || main.getMaxDamage() <= 0) return 1.0f;
        float rem = Math.max(0, main.getMaxDamage() - main.getDamageValue());
        return Math.max(0.0f, Math.min(1.0f, rem / (float) main.getMaxDamage()));
    }
}
