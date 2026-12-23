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
        "owner_nearby",
        "stop_unlocked",
        "delivery_updated"
    );

    public static boolean isAttentionType(String type) {
        return type != null && ATTENTION_TYPES.contains(type);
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
        if (ATTENTION_TYPES.contains(type)) {
            latestAttentionSeq = seq;
        }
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
        latestAttentionSeq = 0L;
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
        return poll(afterSeq, waitSeconds, waitMode, summary, null);
    }

    /** Ignore unrelated plan settlements as wake triggers, but deliver every event through the returned cursor. */
    public PollResult pollForJob(long afterSeq, double waitSeconds, String jobId) {
        return poll(afterSeq, waitSeconds, "attention", true, jobId);
    }

    private boolean readyForJob(long afterSeq, String jobId) {
        if (latestAttentionSeq <= afterSeq) return false;
        if (jobId == null) return true;
        for (int i = buffer.size() - 1; i >= 0; i--) {
            EventItem item = buffer.get(i);
            if (item.seq() <= afterSeq) break;
            if (!isAttentionType(item.type())) continue;
            if (!item.type().startsWith("plan_") || "plan_stopped".equals(item.type())
                || jobId.equals(item.fields().get("job_id"))) return true;
        }
        return false;
    }

    private PollResult poll(long afterSeq, double waitSeconds, String waitMode, boolean summary, String jobId) {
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
                    boolean ready = resyncRequired || (!attention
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
            return items;
        }
        List<EventItem> out = new ArrayList<>(items.size());
        for (int i = 0; i < items.size(); i++) {
            EventItem item = items.get(i);
            String key = coalescibleKey(item, summary);
            if (key == null || lastIndexByKey.get(key) == i) {
                out.add(item);
            }
        }
        return out;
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
        if (Boolean.TRUE.equals(fields.get("requires_decision"))
            || Boolean.TRUE.equals(fields.get("decision_required"))
            || Boolean.TRUE.equals(fields.get("attention"))) {
            return null;
        }
        return type + "\0" + jobId;
    }
}
