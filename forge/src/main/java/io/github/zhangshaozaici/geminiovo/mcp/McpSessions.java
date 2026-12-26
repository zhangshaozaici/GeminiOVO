package io.github.zhangshaozaici.geminiovo.mcp;

import io.github.zhangshaozaici.geminiovo.perception.ObservationStore;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Objects;
import java.util.UUID;
import java.util.concurrent.TimeUnit;
import java.util.function.LongSupplier;
import java.util.function.Supplier;

/** Per-endpoint transport state. Jobs and deduplication remain owned by the world. */
public final class McpSessions {
    // Longer than a 45s poll plus the 25s game-thread deadline.
    private static final long LEASE_MS = 120_000;
    private static final long LEASE_NANOS = TimeUnit.MILLISECONDS.toNanos(LEASE_MS);
    private static final int MAX_SESSIONS = 64;
    private final LongSupplier clock;
    private final Supplier<UUID> boundOwner;
    private UUID owner;
    private final Map<String, Session> active = new LinkedHashMap<>();
    private Session controller;
    private long generation;
    private volatile long authority;
    private volatile int recorders;
    private long nextSession;

    McpSessions(LongSupplier clock, Supplier<UUID> boundOwner) {
        this.clock = clock;
        this.boundOwner = boundOwner;
        this.owner = boundOwner.get();
    }

    final class Session {
        final String id = UUID.randomUUID().toString();
        final long number;
        final boolean observer;
        final boolean recorder;
        final EventReader events = new EventReader();
        ObservationStore.Reader snapshots;
        long checked;
        long touched;

        Session(long number, boolean observer, boolean recorder) {
            this.number = number;
            this.observer = observer || recorder;
            this.recorder = recorder;
            if (recorder) recorders++;
        }

        void close() {
            if (recorder) recorders--;
            if (snapshots != null) snapshots.close();
        }
    }

    public static final class Rejected extends RuntimeException {
        final int status;
        final String code;
        Rejected(int status, String code, String message) {
            super(message);
            this.status = status;
            this.code = code;
        }
    }

    long authority() { return authority; }

    synchronized Session open(long expected, String previous, boolean observer, boolean recorder) {
        if (expected != authority) throw expired();
        long now = expire();
        release(previous);
        if (active.size() >= MAX_SESSIONS) {
            var oldest = active.values().stream().filter(s -> s != controller)
                .min(java.util.Comparator.comparingLong(s -> s.touched)).orElseThrow();
            release(oldest.id);
        }
        var session = new Session(++nextSession, observer, recorder);
        session.touched = now;
        active.put(session.id, session);
        return session;
    }

    private long expire() {
        UUID current = boundOwner.get();
        if (!Objects.equals(owner, current)) {
            owner = current;
            clear();
        }
        long now = clock.getAsLong();
        if (controller != null && now - controller.touched >= LEASE_NANOS) release(controller.id);
        active.values().removeIf(s -> {
            if (now - s.touched < LEASE_NANOS) return false;
            s.close();
            return true;
        });
        return now;
    }

    synchronized void release(String id) {
        var removed = active.remove(id);
        if (removed != null) removed.close();
        if (removed != null && removed == controller) {
            controller = null;
            generation++;
        }
    }

    synchronized void clear() {
        authority++;
        generation++;
        active.values().forEach(Session::close);
        active.clear();
        controller = null;
    }

    synchronized boolean isObserver(String id) {
        expire();
        var session = active.get(id);
        return session != null && session.observer;
    }

    boolean hasRecorder() {
        if (recorders == 0) return false;
        synchronized (this) {
            expire(); // A disconnected recorder must not leave profiling enabled indefinitely.
            return recorders != 0;
        }
    }

    synchronized Call begin(long expected, String id, boolean write, boolean stop) {
        if (expected != authority) throw expired();
        long now = expire();
        var session = active.get(id);
        if (id != null && session == null) throw expired();
        if (write && session == null) throw new Rejected(400, "SESSION_REQUIRED", "Initialize before writing");
        if (session != null && (write || stop)) {
            if (session.observer) throw new Rejected(403, "OBSERVER_READ_ONLY", "Observer sessions are read-only");
            if (controller != null && controller != session)
                throw new Rejected(409, "CONTROLLER_CONFLICT", "Another session controls the companion");
            if (write && controller == null) {
                if (session.checked != generation) throw new Rejected(409, "SESSION_CHECK_REQUIRED",
                    "Read companion_status and check prior request_id results before writing");
                controller = session;
            }
        }
        if (session != null) session.touched = now;
        return new Call(session, generation, write || stop);
    }

    private static Rejected expired() {
        return new Rejected(404, "SESSION_EXPIRED", "Session expired, initialize again and read companion_status");
    }

    public final class Call {
        private final Session session;
        private final long started;
        private final boolean mutating;

        private Call(Session session, long started, boolean mutating) {
            this.session = session;
            this.started = started;
            this.mutating = mutating;
        }

        public boolean observer() { return session != null && session.observer; }
        public EventReader events() { return session == null ? null : session.events; }
        public ObservationStore.Reader snapshots(ObservationStore store) {
            if (session == null) return null;
            synchronized (McpSessions.this) {
                verify();
                if (session.snapshots == null) session.snapshots = store.new Reader();
                return session.snapshots;
            }
        }
        public long controlGeneration() { return started; }
        public boolean mutating() { return mutating; }

        public void verify() {
            if (!current()) throw expired();
        }

        public boolean current() {
            synchronized (McpSessions.this) {
                expire();
                return (session == null || active.get(session.id) == session) && (!mutating ||
                    (started == generation && (session == null || controller == null || controller == session)));
            }
        }

        /** Serialize only the final authorization and dispatch with release. Never wait for ticks or events here. */
        public <T> T onGameThread(Supplier<T> operation) {
            synchronized (McpSessions.this) {
                verify();
                return operation.get();
            }
        }

        Map<String, Object> finish(String tool, Map<String, Object> result) {
            synchronized (McpSessions.this) {
                verify();
                if (session == null) return result;
                if (Boolean.TRUE.equals(result.get("ok")) && result.get("events") instanceof java.util.List<?> events
                    && result.get("cursor") instanceof Number cursor && !Boolean.TRUE.equals(result.get("long_poll_busy"))
                    && !Boolean.TRUE.equals(result.get("resync_required"))) {
                    session.events.offered(cursor.longValue(), events);
                }
                long now = clock.getAsLong();
                if (!"companion_status".equals(tool) || !Boolean.TRUE.equals(result.get("ok"))) return result;
                if (started != generation) throw new Rejected(409, "SESSION_CHECK_REQUIRED", "Read companion_status again");
                if (!Boolean.FALSE.equals(result.get("world_ready"))) session.checked = generation;
                var out = new LinkedHashMap<>(result);
                out.put("session_generation", session.number);
                out.put("control_generation", generation);
                out.put("controller", session == controller);
                out.put("read_only", session.observer);
                out.put("controller_lease_ms", LEASE_MS);
                if (controller != null && session != controller)
                    out.put("controller_retry_ms", LEASE_MS - TimeUnit.NANOSECONDS.toMillis(now - controller.touched));
                return out;
            }
        }
    }
}
