package io.github.zhangshaozaici.geminiovo.mcp;

import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.JobStatus;
import javax.annotation.Nullable;
import java.time.Instant;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.Semaphore;

/**
 * Monotonic thread-safe event cursor supporting immediate and attention-mode long polling,
 * gap/resync detection, optional routine-progress coalescing, and bounded blocking admission.
 * Blocks strictly on HTTP worker threads, never on the Minecraft server thread.
 */
public final class EventCursor {
    public static final int MAX_BUFFER = 512;
    public static final int MAX_SETTLED_JOBS = 1024;
    public static final int MAX_CONCURRENT_BLOCKING_POLLS = 2;
    public static final long DEFAULT_RETRY_AFTER_MS = 250L;

    private static final Set<String> ATTENTION_TYPES = Set.of(
        "owner_chat",
        "companion_hurt",
        "companion_died",
        "late_evidence",
        "protection_changed",
        "owner_nearby",
        "delivery_updated"
    );

    private static final Map<String, String> SETTLEMENTS = java.util.Arrays.stream(JobStatus.values())
        .filter(JobStatus::isSettled)
        .collect(java.util.stream.Collectors.toUnmodifiableMap(JobStatus::wire, JobStatus::settlementEvent));
    private static final Set<String> SETTLED_PLAN_TYPES = Set.copyOf(SETTLEMENTS.values());

    public static boolean isAttentionType(String type) {
        return type != null && (ATTENTION_TYPES.contains(type) || SETTLED_PLAN_TYPES.contains(type));
    }

    static boolean isSettlement(String type) {
        return type != null && SETTLED_PLAN_TYPES.contains(type);
    }

    public static boolean isAttentionEvent(@Nullable EventItem item) {
        if (item == null) {
            return false;
        }
        return isAttentionEvent(item.type(), item.fields());
    }

    public static boolean isAttentionEvent(@Nullable String type, @Nullable Map<String, Object> fields) {
        return isAttentionType(type) || isDecisionRequiredSelfRescue(type, fields);
    }

    private static boolean isDecisionRequiredSelfRescue(EventItem item) {
        return isDecisionRequiredSelfRescue(item.type(), item.fields());
    }

    private static boolean isDecisionRequiredSelfRescue(@Nullable String type, @Nullable Map<String, Object> fields) {
        if (!"self_rescue".equals(type) || fields == null || fields.isEmpty()) {
            return false;
        }
        return Boolean.TRUE.equals(fields.get("requires_decision"))
            || Boolean.TRUE.equals(fields.get("decision_required"))
            || Boolean.TRUE.equals(fields.get("attention"));
    }

    private static boolean isJobScopedAttentionType(String type) {
        return type != null
            && ((type.startsWith("plan_") && !"plan_stopped".equals(type))
                || "delivery_updated".equals(type)
                || "late_evidence".equals(type));
    }

    public record EventItem(
        long seq,
        String type,
        long tick,
        String timestamp,
        Map<String, Object> fields
    ) {
        public Map<String, Object> toMap() {
            Map<String, Object> out = new LinkedHashMap<>();
            out.put("seq", seq);
            out.put("type", type);
            out.put("tick", tick);
            out.put("timestamp", timestamp);
            out.putAll(fields);
            return out;
        }
    }

    public record PollResult(
        long cursor,
        List<Map<String, Object>> events,
        boolean resyncRequired,
        long earliestSeq,
        boolean longPollBusy,
        long retryAfterMs
    ) {
        public PollResult(long cursor, List<Map<String, Object>> events) {
            this(cursor, events, false, 0L, false, 0L);
        }
    }

    private final Semaphore blockingPollPermits;
    private long nextSeq = 1L;
    private long latestAttentionSeq = 0L;
    private long latestOwnerSeq;
    private long latestSceneSeq = 0L;
    private final List<EventItem> buffer = new ArrayList<>();
    private final LinkedHashSet<String> settledJobIds = new LinkedHashSet<>();

    public EventCursor() {
        this(MAX_CONCURRENT_BLOCKING_POLLS);
    }

    public EventCursor(int maxConcurrentBlockingPolls) {
        this.blockingPollPermits = new Semaphore(Math.max(1, maxConcurrentBlockingPolls));
    }

    public synchronized EventItem publish(String type, long tick, Map<String, Object> fields) {
        long seq = nextSeq++;
        Map<String, Object> safeFields = fields == null ? Map.of() : new LinkedHashMap<>(fields);
        if (SETTLED_PLAN_TYPES.contains(type) && safeFields.get("status") instanceof String status) {
            type = SETTLEMENTS.getOrDefault(status, type);
        }
        EventItem item = new EventItem(seq, type, tick, Instant.now().toString(), safeFields);
        buffer.add(item);
        Object rawJobId = safeFields.get("job_id");
        if (rawJobId instanceof String jobId && !jobId.isBlank()) {
            if (SETTLED_PLAN_TYPES.contains(type)) {
                settledJobIds.remove(jobId);
                settledJobIds.add(jobId);
                while (settledJobIds.size() > MAX_SETTLED_JOBS) {
                    var it = settledJobIds.iterator();
                    it.next();
                    it.remove();
                }
            } else if ("plan_queued".equals(type) || "plan_started".equals(type) || "plan_resumed".equals(type)) {
                settledJobIds.remove(jobId);
            }
        }
        if (isWakeEventLocked(item)) {
            latestAttentionSeq = seq;
        }
        if ("idle_scene".equals(type)) latestSceneSeq = seq;
        if ("owner_chat".equals(type) || ("plan_stopped".equals(type) && safeFields.containsKey("stop_generation"))) {
            latestOwnerSeq = seq;
        }
        while (buffer.size() > MAX_BUFFER) {
            buffer.remove(0);
        }
        notifyAll();
        return item;
    }

    public synchronized boolean isWakeEvent(@Nullable Map<String, Object> event) {
        if (event == null || !(event.get("type") instanceof String type)) {
            return false;
        }
        return isWakeEvent(type, event);
    }

    public synchronized boolean isWakeEvent(@Nullable String type, @Nullable Map<String, Object> fields) {
        if (!isAttentionEvent(type, fields)) {
            return false;
        }
        if ("delivery_updated".equals(type)) {
            return !isMidJobPartialDeliveryLocked(fields);
        }
        return true;
    }

    private boolean isWakeEventLocked(EventItem item) {
        return isWakeEvent(item.type(), item.fields());
    }

    private boolean isMidJobPartialDeliveryLocked(@Nullable Map<String, Object> fields) {
        if (fields == null || fields.isEmpty()) {
            return false;
        }
        if (Boolean.TRUE.equals(fields.get("terminal"))) {
            return false;
        }
        Object status = fields.get("status");
        if (status instanceof String s && (SETTLEMENTS.containsKey(s.toLowerCase(Locale.ROOT))
                || "cancelled".equalsIgnoreCase(s) || "canceled".equalsIgnoreCase(s))) {
            return false;
        }
        Object rawJobId = fields.get("job_id");
        if (rawJobId instanceof String jobId && !jobId.isBlank() && settledJobIds.contains(jobId)) {
            return false;
        }
        Object remaining = fields.get("remaining");
        return remaining instanceof Number n && Double.isFinite(n.doubleValue()) && n.doubleValue() > 0.0;
    }

    public synchronized long currentCursor() {
        return currentCursorLocked();
    }

    /** Progress may outlive the event buffer. Only owner chat or a new stop supersedes an authorized decision. */
    public synchronized boolean ownerIntentCurrent(long processedThrough) {
        return processedThrough >= latestOwnerSeq && processedThrough <= currentCursorLocked();
    }

    public synchronized long earliestSeq() {
        return earliestSeqLocked();
    }

    /** Preserve public chat and monotonic cursors, retire instructions and choices from the old binding. */
    public synchronized void retireOwner(long tick) {
        buffer.removeIf(event -> "owner_chat".equals(event.type()) || "idle_scene".equals(event.type()));
        latestSceneSeq = 0L;
        latestOwnerSeq = publish("protection_changed", tick, Map.of("action", "binding_changed")).seq();
    }

    public synchronized void clear() {
        buffer.clear();
        settledJobIds.clear();
        latestAttentionSeq = 0L;
        latestSceneSeq = 0L;
        notifyAll();
    }

    public PollResult poll(long afterSeq, double waitSeconds, String waitMode) {
        return poll(afterSeq, waitSeconds, waitMode, false);
    }

    public PollResult poll(long afterSeq, double waitSeconds, String waitMode, boolean summary) {
        return poll(afterSeq, waitSeconds, waitMode, summary, null);
    }

    /** Ignore unrelated plan settlements as wake triggers, but deliver every event through the returned cursor. */
    public PollResult pollForJob(long afterSeq, double waitSeconds, String jobId) {
        return poll(afterSeq, waitSeconds, "attention", true, jobId);
    }

    public PollResult pollForJob(long afterSeq, double waitSeconds, boolean summary, String jobId) {
        return poll(afterSeq, waitSeconds, "attention", summary, jobId);
    }

    private boolean readyForJob(long afterSeq, @Nullable String jobId) {
        if (latestAttentionSeq <= afterSeq) return false;
        if (jobId == null) return true;
        for (int i = buffer.size() - 1; i >= 0; i--) {
            EventItem item = buffer.get(i);
            if (item.seq() <= afterSeq) break;
            if (!isWakeEventLocked(item)) continue;
            if ("plan_stopped".equals(item.type()) || !isJobScopedAttentionType(item.type())) return true;
            Object rawEvJobId = item.fields().get("job_id");
            if (rawEvJobId instanceof String evJobId && !evJobId.isBlank()) {
                if (jobId.equals(evJobId)) return true;
            } else {
                return true;
            }
        }
        return false;
    }

    private PollResult poll(long afterSeq, double waitSeconds, String waitMode, boolean summary, String jobId) {
        return poll(afterSeq, waitSeconds, waitMode, summary, jobId, null);
    }

    public PollResult poll(long afterSeq, double waitSeconds, String waitMode, boolean summary,
                           @Nullable String jobId, @Nullable Runnable verifySession) {
        boolean initiative = "initiative".equalsIgnoreCase(waitMode);
        boolean attention = initiative || "attention".equalsIgnoreCase(waitMode);
        double safeWait = Double.isFinite(waitSeconds) ? waitSeconds : 0.0;
        long waitMs = (long) Math.max(0.0, Math.min(safeWait, 45.0) * 1000.0);
        long deadline = System.currentTimeMillis() + waitMs;
        boolean permitAcquired = false;

        try {
            while (true) {
                // Check outside the cursor monitor. The game thread can publish while retiring a session.
                if (verifySession != null) verifySession.run();
                synchronized (this) {
                    long earliest = earliestSeqLocked();
                    boolean resyncRequired = isResyncRequiredLocked(afterSeq);
                    boolean ready = resyncRequired || (initiative && latestSceneSeq > afterSeq) || (!attention
                        ? (currentCursorLocked() > afterSeq || waitMs <= 0)
                        : readyForJob(afterSeq, jobId));
                    if (ready) {
                        return toResult(afterSeq, collectAfter(afterSeq), summary, resyncRequired, earliest);
                    }
                    long remaining = deadline - System.currentTimeMillis();
                    if (remaining <= 0) {
                        return toResult(afterSeq, collectAfter(afterSeq), summary, false, earliest);
                    }
                    if (!permitAcquired) {
                        permitAcquired = blockingPollPermits.tryAcquire();
                        if (!permitAcquired) {
                            long current = currentCursorLocked();
                            long busyCursor = afterSeq > current ? current : Math.max(0L, afterSeq);
                            return new PollResult(busyCursor, List.of(), false, earliest, true, DEFAULT_RETRY_AFTER_MS);
                        }
                    }
                    try {
                        wait(Math.min(remaining, 500L));
                    } catch (InterruptedException ie) {
                        Thread.currentThread().interrupt();
                        return toResult(afterSeq, collectAfter(afterSeq), summary, isResyncRequiredLocked(afterSeq), earliestSeqLocked());
                    }
                }
            }
        } finally {
            if (permitAcquired) {
                blockingPollPermits.release();
            }
        }
    }

    private long currentCursorLocked() {
        return nextSeq - 1L;
    }

    private long earliestSeqLocked() {
        return buffer.isEmpty() ? 0L : buffer.get(0).seq();
    }

    private boolean isResyncRequiredLocked(long afterSeq) {
        long current = currentCursorLocked();
        if (afterSeq > current) {
            return true;
        }
        long effectiveEarliest = buffer.isEmpty() ? nextSeq : buffer.get(0).seq();
        return afterSeq < effectiveEarliest - 1L;
    }

    private List<EventItem> collectAfter(long afterSeq) {
        List<EventItem> out = new ArrayList<>();
        for (EventItem ev : buffer) {
            if (ev.seq() > afterSeq) {
                out.add(ev);
            }
        }
        return out;
    }

    private PollResult toResult(
        long afterSeq,
        List<EventItem> items,
        boolean summary,
        boolean resyncRequired,
        long earliestSeq
    ) {
        List<EventItem> delivered = coalesceEvents(items, summary);
        long current = currentCursorLocked();
        long cursor;
        if (!delivered.isEmpty()) {
            cursor = delivered.get(delivered.size() - 1).seq();
        } else if (afterSeq > current || resyncRequired) {
            cursor = current;
        } else {
            cursor = Math.max(afterSeq, current);
        }
        List<Map<String, Object>> maps = new ArrayList<>(delivered.size());
        for (EventItem item : delivered) {
            maps.add(item.toMap());
        }
        return new PollResult(cursor, maps, resyncRequired, earliestSeq, false, 0L);
    }

    private static List<EventItem> coalesceEvents(List<EventItem> items, boolean summary) {
        if (items.size() <= 1) {
            return items;
        }
        Map<String, Integer> lastIndexByKey = new LinkedHashMap<>();
        for (int i = 0; i < items.size(); i++) {
            String key = coalescibleKey(items.get(i), summary);
            if (key != null) {
                lastIndexByKey.put(key, i);
            }
        }
        if (lastIndexByKey.isEmpty()) {
            return summary ? coalesceCompanionHurtRuns(items) : items;
        }
        List<EventItem> out = new ArrayList<>(items.size());
        for (int i = 0; i < items.size(); i++) {
            EventItem item = items.get(i);
            String key = coalescibleKey(item, summary);
            if (key == null || lastIndexByKey.get(key) == i) {
                out.add(item);
            }
        }
        return summary ? coalesceCompanionHurtRuns(out) : out;
    }

    private static final double CRITICAL_HURT_HEALTH = 6.0;

    private static List<EventItem> coalesceCompanionHurtRuns(List<EventItem> items) {
        if (items.size() <= 1) {
            return items;
        }
        List<EventItem> out = new ArrayList<>(items.size());
        int i = 0;
        while (i < items.size()) {
            EventItem first = items.get(i);
            String source = hurtSourceIfCoalescible(first);
            if (source == null) {
                out.add(first);
                i++;
                continue;
            }
            double totalDamage = hurtDamage(first);
            double minHealth = hurtHealth(first);
            int j = i + 1;
            while (j < items.size()) {
                EventItem next = items.get(j);
                String nextSource = hurtSourceIfCoalescible(next);
                if (!source.equals(nextSource)) {
                    break;
                }
                totalDamage += hurtDamage(next);
                double nextHealth = hurtHealth(next);
                if (nextHealth < minHealth) {
                    minHealth = nextHealth;
                }
                j++;
            }
            if (j - i == 1) {
                out.add(first);
            } else {
                EventItem last = items.get(j - 1);
                Map<String, Object> mergedFields = new LinkedHashMap<>(last.fields());
                mergedFields.put("coalesced_count", j - i);
                mergedFields.put("first_tick", first.tick());
                mergedFields.put("last_tick", last.tick());
                mergedFields.put("total_damage", totalDamage);
                mergedFields.put("min_health", minHealth);
                out.add(new EventItem(last.seq(), last.type(), last.tick(), last.timestamp(), mergedFields));
            }
            i = j;
        }
        return out;
    }

    @Nullable
    private static String hurtSourceIfCoalescible(@Nullable EventItem item) {
        if (item == null || !"companion_hurt".equals(item.type())) {
            return null;
        }
        Map<String, Object> fields = item.fields();
        if (fields == null) {
            return null;
        }
        Object rawSource = fields.get("source");
        if (!(rawSource instanceof String source) || source.isBlank()) {
            return null;
        }
        double health = hurtHealth(item);
        if (!Double.isFinite(health) || health <= CRITICAL_HURT_HEALTH) {
            return null;
        }
        return source;
    }

    private static double hurtHealth(EventItem item) {
        Object rawHealth = item.fields().get("health");
        return rawHealth instanceof Number n ? n.doubleValue() : Double.NaN;
    }

    private static double hurtDamage(EventItem item) {
        Object rawAmount = item.fields().get("amount");
        return rawAmount instanceof Number n ? n.doubleValue() : 0.0;
    }

    private static String coalescibleKey(EventItem item, boolean summary) {
        if (item == null) {
            return null;
        }
        String type = item.type();
        if ("delivery_updated".equals(type)) {
            Object rawJobId = item.fields().get("job_id");
            if (!(rawJobId instanceof String jobId) || jobId.isBlank()) {
                return null;
            }
            return "delivery_updated\0" + jobId;
        }
        if (!summary || !"self_rescue".equals(type)) {
            return null;
        }
        Map<String, Object> fields = item.fields();
        Object rawJobId = fields.get("job_id");
        if (!(rawJobId instanceof String jobId) || jobId.isBlank()) {
            return null;
        }
        Object effects = fields.get("effects");
        if (effects != null && "unknown".equalsIgnoreCase(String.valueOf(effects))) {
            return null;
        }
        if (isDecisionRequiredSelfRescue(item)) {
            return null;
        }
        return type + "\0" + jobId;
    }
}
