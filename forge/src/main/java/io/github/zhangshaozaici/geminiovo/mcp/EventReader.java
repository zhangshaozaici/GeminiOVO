package io.github.zhangshaozaici.geminiovo.mcp;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.function.Predicate;

/** Only a session's interest in a job lives here. The job itself remains in the world. */
public final class EventReader {
    private static final class Interest {
        Set<String> items;
        final long started;
        long settled;

        Interest(Set<String> items, long started) {
            this.items = items;
            this.started = started;
        }
    }

    private final Map<String, Interest> jobs = new LinkedHashMap<>();
    private final Set<Long> sent = new LinkedHashSet<>();
    private long processed;
    private boolean automatic;
    private long initiativeSince = -1;

    public synchronized void track(String jobId, Set<String> watch, long started) {
        jobs.put(jobId, new Interest(watch, started));
        if (jobs.size() > 32) jobs.remove(jobs.keySet().iterator().next());
    }

    /** A stop or settlement may have fallen out of the event ring. Keep the job until recovery is acknowledged. */
    public synchronized void reconcile(long through, Predicate<String> settled) {
        jobs.forEach((id, job) -> {
            if (through > job.started && job.settled == 0 && settled.test(id)) job.settled = through;
        });
    }

    /** The HTTP response may still get lost. Only the next client's explicit acknowledgment commits it. */
    synchronized void offered(long cursor, List<?> events) {
        for (var raw : events) {
            if (!(raw instanceof Map<?, ?> event) || !(event.get("type") instanceof String type)
                || !EventCursor.isSettlement(type) || !(event.get("seq") instanceof Number seq)) continue;
            long at = seq.longValue();
            if (event.containsKey("stop_generation")) {
                for (var job : jobs.values()) if (at > job.started && job.settled == 0) job.settled = at;
            } else {
                var job = jobs.get(event.get("job_id"));
                if (job != null && at > job.started) job.settled = at;
            }
        }
        if (cursor <= processed) return;
        sent.add(cursor);
        if (sent.size() > 64) sent.remove(sent.iterator().next());
    }

    public synchronized void prepare(String tool, JsonObject args, Long ack, String activeJob, EventCursor cursor,
                                     Set<String> requestedItems) {
        if (ack != null) {
            if (ack > processed) {
                if (!sent.contains(ack)) throw new IllegalArgumentException("Use a cursor returned to this session");
                processed = ack;
                sent.removeIf(seq -> seq <= processed);
            }
            automatic = true;
        }
        boolean wait = "get_events".equals(tool);
        boolean resume = wait && !args.has("wait_mode") && (args.has("ack_snapshot")
            || (!args.has("after") || automatic) && (args.has("wait_s") || ack != null));
        if (resume) automatic = true;
        if (automatic && (!wait || resume || ack != null) && (!args.has("after") || args.get("after").isJsonNull())) {
            // A late decision must not borrow a newer acknowledgment from another concurrent call.
            args.addProperty("after", !wait && ack != null ? ack : processed);
        }
        if (!resume) {
            if (wait && args.has("wait_mode") && !args.has("continuation")
                && args.get("wait_mode").isJsonPrimitive() && "attention".equalsIgnoreCase(args.get("wait_mode").getAsString()))
                initiativeSince = -1;
            return;
        }
        args.addProperty("wait_mode", "attention");
        if (!args.has("summary")) args.addProperty("summary", true);
        if (!args.has("brief_state") && !args.has("full_state")) args.addProperty("brief_state", true);
        // Keep an interrupting job until its settlement has been processed. A lost reply must
        // replay its receipt, even if the suspended job is already active again in the world.
        String target = activeJob;
        for (var entry : jobs.entrySet()) {
            long settled = entry.getValue().settled;
            if (settled == 0 || settled > processed) target = entry.getKey();
        }
        boolean select = args.has("job_id") || !requestedItems.isEmpty();
        if (!args.has("job_id") && target != null) args.addProperty("job_id", target);
        if (!args.has("job_id") && initiativeSince >= 0 && cursor.ownerIntentCurrent(initiativeSince)
            && cursor.ownerIntentCurrent(processed)) args.addProperty("wait_mode", "initiative");
        if (args.has("job_id") && args.get("job_id").isJsonPrimitive() && args.getAsJsonPrimitive("job_id").isString()) {
            String id = args.get("job_id").getAsString();
            Interest focus = jobs.get(id);
            if (select && focus != null) {
                if (!requestedItems.isEmpty()) focus.items = requestedItems;
                jobs.remove(id);
                jobs.put(id, focus);
            } else if (select && id.equals(activeJob)) {
                track(id, requestedItems, cursor.currentCursor());
            }
            if (!args.has("watch_items") && !args.has("full_state") && focus != null && !focus.items.isEmpty()) {
                var ids = new JsonArray();
                focus.items.forEach(ids::add);
                args.add("watch_items", ids);
            }
        }
    }

    /** Only an explicit, controller-authorized initiative request can establish this preference. */
    public synchronized void enableInitiative(long after) {
        initiativeSince = after;
    }
}
