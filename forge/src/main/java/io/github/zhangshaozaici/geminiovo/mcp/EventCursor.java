package io.github.zhangshaozaici.geminiovo.mcp;

import java.time.Instant;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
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
    public static final int MAX_CONCURRENT_BLOCKING_POLLS = 2;
    public static final long DEFAULT_RETRY_AFTER_MS = 250L;

    private static final Set<String> ATTENTION_TYPES = Set.of(
        "owner_chat",
        "companion_hurt",
        "companion_died",
        "plan_completed",
        "plan_paused",
        "plan_blocked",
        "plan_stopped",
        "late_evidence",
        "protection_changed",
        "owner_nearby"
    );

    private static final Set<String> PRESERVED_TYPES = Set.of(
        "owner_chat",
        "companion_hurt",
        "companion_died",
        "plan_completed",
        "plan_paused",
        "plan_blocked",
        "plan_stopped",
        "late_evidence",
        "protection_changed",
        "owner_nearby",
        "stop_unlocked",
        "opportunistic_proposed",
        "opportunistic_reply",
        "opportunistic_detour_rejected",
        "opportunistic_detour_budget_exhausted"
    );

    private static final Set<String> COALESCIBLE_PROGRESS_TYPES = Set.of(
        "plan_progress",
        "job_progress",
        "step_progress",
        "interleave_started",
        "interleave_returned",
        "opportunistic_detour_started",
        "opportunistic_detour_finished",
        "self_rescue"
    );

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
    private final List<EventItem> buffer = new ArrayList<>();

    public EventCursor() {
        this(MAX_CONCURRENT_BLOCKING_POLLS);
    }

    public EventCursor(int maxConcurrentBlockingPolls) {
        this.blockingPollPermits = new Semaphore(Math.max(1, maxConcurrentBlockingPolls));
    }

    public synchronized EventItem publish(String type, long tick, Map<String, Object> fields) {
        long seq = nextSeq++;
        Map<String, Object> safeFields = fields == null ? Map.of() : new LinkedHashMap<>(fields);
        EventItem item = new EventItem(seq, type, tick, Instant.now().toString(), safeFields);
        buffer.add(item);
        while (buffer.size() > MAX_BUFFER) {
            buffer.remove(0);
        }
        notifyAll();
        return item;
    }

    public synchronized long currentCursor() {
        return currentCursorLocked();
    }

    public synchronized long earliestSeq() {
        return earliestSeqLocked();
    }

    public synchronized void clear() {
        buffer.clear();
        notifyAll();
    }

    public synchronized PollResult busyResult(long afterSeq) {
        long current = currentCursorLocked();
        long earliest = earliestSeqLocked();
        boolean resyncRequired = isResyncRequiredLocked(afterSeq);
        long busyCursor = afterSeq > current ? current : Math.max(0L, afterSeq);
        return new PollResult(busyCursor, List.of(), resyncRequired, earliest, true, DEFAULT_RETRY_AFTER_MS);
    }

    public PollResult poll(long afterSeq, double waitSeconds, String waitMode) {
        return poll(afterSeq, waitSeconds, waitMode, false);
    }

    public PollResult poll(long afterSeq, double waitSeconds, String waitMode, boolean summary) {
        boolean attention = "attention".equalsIgnoreCase(waitMode);
        double safeWait = Double.isFinite(waitSeconds) ? waitSeconds : 0.0;
        long waitMs = (long) Math.max(0.0, Math.min(safeWait, 45.0) * 1000.0);
        long deadline = System.currentTimeMillis() + waitMs;
        boolean permitAcquired = false;

        try {
            while (true) {
                synchronized (this) {
                    long earliest = earliestSeqLocked();
                    boolean resyncRequired = isResyncRequiredLocked(afterSeq);
                    List<EventItem> matched = collectAfter(afterSeq);
                    boolean ready = resyncRequired || (!attention
                        ? (!matched.isEmpty() || waitMs <= 0)
                        : matched.stream().anyMatch(e -> ATTENTION_TYPES.contains(e.type())));
                    if (ready) {
                        return toResult(afterSeq, matched, summary, resyncRequired, earliest);
                    }
                    long remaining = deadline - System.currentTimeMillis();
                    if (remaining <= 0) {
                        return toResult(afterSeq, matched, summary, false, earliest);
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
        List<EventItem> delivered = summary ? coalesceRoutineProgress(items) : items;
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

    private static List<EventItem> coalesceRoutineProgress(List<EventItem> items) {
        if (items.size() <= 1) {
            return items;
        }
        Map<String, Integer> lastIndexByKey = new LinkedHashMap<>();
        for (int i = 0; i < items.size(); i++) {
            String key = coalescibleKey(items.get(i));
            if (key != null) {
                lastIndexByKey.put(key, i);
            }
        }
        if (lastIndexByKey.isEmpty()) {
            return items;
        }
        List<EventItem> out = new ArrayList<>(items.size());
        for (int i = 0; i < items.size(); i++) {
            EventItem item = items.get(i);
            String key = coalescibleKey(item);
            if (key == null || lastIndexByKey.get(key) == i) {
                out.add(item);
            }
        }
        return out;
    }

    private static String coalescibleKey(EventItem item) {
        if (item == null || !COALESCIBLE_PROGRESS_TYPES.contains(item.type()) || PRESERVED_TYPES.contains(item.type())) {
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
        if (Boolean.TRUE.equals(fields.get("requires_decision"))
            || Boolean.TRUE.equals(fields.get("decision_required"))
            || Boolean.TRUE.equals(fields.get("attention"))) {
            return null;
        }
        return item.type() + "\0" + jobId;
    }
}
