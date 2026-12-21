package io.github.zhangshaozaici.geminiovo.control;

import io.github.zhangshaozaici.geminiovo.action.ActionRegistry;
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto;
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.JobStatus;
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanBudgetDto;
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanStepDto;
import io.github.zhangshaozaici.geminiovo.planning.PlanEngine;

import javax.annotation.Nullable;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.Collection;
import java.util.Comparator;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.TreeMap;

/**
 * Bounded in-memory request deduplication index mapping requestId to a compact
 * canonical SHA-256 hash and latest job metadata. Never evicts silently.
 */
public final class RequestDedupIndex {

    public static final int DEFAULT_MAX_ENTRIES = 65_536;
    private static final char[] HEX = "0123456789abcdef".toCharArray();

    public record LookupResult(
        boolean found,
        boolean conflict,
        @Nullable String jobId,
        int lastPlanRev,
        @Nullable JobStatus lastStatus
    ) {}

    private static final class Entry {
        final String jobId;
        final String canonicalHash;
        int lastPlanRev;
        JobStatus lastStatus;

        Entry(String jobId, String canonicalHash, int lastPlanRev, @Nullable JobStatus lastStatus) {
            this.jobId = jobId;
            this.canonicalHash = canonicalHash;
            this.lastPlanRev = lastPlanRev;
            this.lastStatus = lastStatus;
        }
    }

    private final int maxEntries;
    private final Map<String, Entry> entries = new HashMap<>();

    public RequestDedupIndex() {
        this(DEFAULT_MAX_ENTRIES);
    }

    public RequestDedupIndex(int maxEntries) {
        if (maxEntries < 1) {
            throw new IllegalArgumentException("maxEntries must be >= 1, got " + maxEntries);
        }
        this.maxEntries = maxEntries;
    }

    public static String normalizeAndValidatePriority(@Nullable String priority) {
        if (priority == null || priority.isBlank()) {
            return "normal";
        }
        String norm = priority.trim().toLowerCase(Locale.ROOT);
        if ("normal".equals(norm) || "preempt".equals(norm) || "urgent".equals(norm)) {
            return norm;
        }
        throw new IllegalArgumentException(
            "Invalid priority '" + priority + "'; expected 'normal', 'preempt', or 'urgent'"
        );
    }

    public static String computeCanonicalHash(
        @Nullable String worldId,
        @Nullable String normPriority,
        @Nullable String goal,
        @Nullable PlanBudgetDto budget,
        @Nullable List<PlanStepDto> steps
    ) {
        String effectivePriority = normalizeAndValidatePriority(normPriority);
        PlanBudgetDto effectiveBudget = (budget == null) ? PlanBudgetDto.defaults() : budget;

        Hasher hasher = new Hasher();
        hasher.writeInt(4); // canonical encoding version (all 56 PlanStepDto fields)
        hasher.writeStr(worldId == null ? "" : worldId);
        hasher.writeStr(effectivePriority);
        hasher.writeStr(goal == null ? "" : goal);

        hasher.writeInt(effectiveBudget.maxSteps());
        hasher.writeInt(effectiveBudget.maxTicks());
        hasher.writeInt(effectiveBudget.maxLoops());
        hasher.writeInt(effectiveBudget.breakBudget());
        hasher.writeInt(effectiveBudget.placeBudget());

        hasher.writeSteps(steps);
        return hasher.finishHex();
    }

    public synchronized LookupResult lookup(String requestId, String canonicalHash) {
        Objects.requireNonNull(requestId, "requestId");
        Objects.requireNonNull(canonicalHash, "canonicalHash");
        Entry e = entries.get(requestId);
        if (e == null) {
            return new LookupResult(false, false, null, 0, null);
        }
        boolean conflict = !e.canonicalHash.equals(canonicalHash);
        return new LookupResult(true, conflict, e.jobId, e.lastPlanRev, e.lastStatus);
    }

    public synchronized boolean canAcceptNew(String requestId) {
        Objects.requireNonNull(requestId, "requestId");
        return entries.containsKey(requestId) || entries.size() < maxEntries;
    }

    public synchronized void record(
        String requestId,
        String jobId,
        String canonicalHash,
        int planRev,
        @Nullable JobStatus status
    ) {
        Objects.requireNonNull(requestId, "requestId");
        Objects.requireNonNull(jobId, "jobId");
        Objects.requireNonNull(canonicalHash, "canonicalHash");
        if (!entries.containsKey(requestId) && entries.size() >= maxEntries) {
            throw new IllegalStateException("RequestDedupIndex capacity reached (" + maxEntries + ")");
        }
        entries.put(requestId, new Entry(jobId, canonicalHash, planRev, status));
    }

    public synchronized void updateStatus(String requestId, int planRev, @Nullable JobStatus status) {
        if (requestId == null) {
            return;
        }
        Entry e = entries.get(requestId);
        if (e != null) {
            e.lastPlanRev = planRev;
            e.lastStatus = status;
        }
    }

    public synchronized int size() {
        return entries.size();
    }

    public int maxEntries() {
        return maxEntries;
    }

    public synchronized void clear() {
        entries.clear();
    }

    private static final class Hasher {
        private final MessageDigest md;
        private final byte[] scratch = new byte[8];

        Hasher() {
            try {
                this.md = MessageDigest.getInstance("SHA-256");
            } catch (NoSuchAlgorithmException e) {
                throw new IllegalStateException("SHA-256 MessageDigest unavailable", e);
            }
        }

        void writeByte(int b) {
            scratch[0] = (byte) b;
            md.update(scratch, 0, 1);
        }

        void writeInt(int v) {
            scratch[0] = (byte) (v >>> 24);
            scratch[1] = (byte) (v >>> 16);
            scratch[2] = (byte) (v >>> 8);
            scratch[3] = (byte) v;
            md.update(scratch, 0, 4);
        }

        void writeLong(long v) {
            scratch[0] = (byte) (v >>> 56);
            scratch[1] = (byte) (v >>> 48);
            scratch[2] = (byte) (v >>> 40);
            scratch[3] = (byte) (v >>> 32);
            scratch[4] = (byte) (v >>> 24);
            scratch[5] = (byte) (v >>> 16);
            scratch[6] = (byte) (v >>> 8);
            scratch[7] = (byte) v;
            md.update(scratch, 0, 8);
        }

        void writeBool(boolean v) {
            writeByte(v ? 1 : 0);
        }

        void writeStr(@Nullable String s) {
            if (s == null) {
                writeInt(-1);
                return;
            }
            byte[] bytes = s.getBytes(StandardCharsets.UTF_8);
            writeInt(bytes.length);
            md.update(bytes);
        }

        void writeOptInt(@Nullable Integer v) {
            if (v == null) {
                writeByte(0);
            } else {
                writeByte(1);
                writeInt(v);
            }
        }

        void writeOptBool(@Nullable Boolean v) {
            if (v == null) {
                writeByte(0);
            } else {
                writeByte(v ? 2 : 1);
            }
        }

        void writeOptLong(@Nullable Long v) {
            if (v == null) {
                writeByte(0);
            } else {
                writeByte(1);
                writeLong(v);
            }
        }

        void writeOptDouble(@Nullable Double v) {
            if (v == null) {
                writeByte(0);
            } else {
                double d = v;
                if (d == 0.0) {
                    d = 0.0; // normalize -0.0
                }
                long bits = Double.isNaN(d)
                    ? Double.doubleToRawLongBits(Double.NaN)
                    : Double.doubleToRawLongBits(d);
                writeByte(1);
                writeLong(bits);
            }
        }

        void writePos(@Nullable BlockPosDto pos) {
            if (pos == null) {
                writeByte(0);
            } else {
                writeByte(1);
                writeInt(pos.x());
                writeInt(pos.y());
                writeInt(pos.z());
            }
        }

        void writeStrList(@Nullable List<String> list) {
            if (list == null || list.isEmpty()) {
                writeInt(0);
                return;
            }
            writeInt(list.size());
            for (String item : list) {
                writeStr(item == null ? null : item.trim());
            }
        }

        void writeSteps(@Nullable List<PlanStepDto> steps) {
            if (steps == null || steps.isEmpty()) {
                writeInt(0);
                return;
            }
            writeInt(steps.size());
            for (PlanStepDto step : steps) {
                writeStep(step);
            }
        }

        private void writeStep(@Nullable PlanStepDto step) {
            if (step == null) {
                writeByte(0);
                return;
            }
            writeByte(1);

            PlanStepDto s = ActionRegistry.canonicalizeDefaults(step);
            String id = s.id() == null ? "" : s.id();
            String type = s.type() == null ? "" : s.type();

            Double range = s.range();
            boolean sprint = Boolean.TRUE.equals(s.sprint());

            String direction;
            if ("transfer_item".equals(type)) {
                direction = (s.direction() == null || s.direction().isBlank())
                    ? "take"
                    : s.direction().trim().toLowerCase(Locale.ROOT);
            } else {
                direction = s.direction() == null ? "" : s.direction().trim().toLowerCase(Locale.ROOT);
            }

            String itemId = s.itemId() == null ? "" : s.itemId().trim();
            // A whole-step reference inherits a missing count, whereas an explicit 1
            // overrides the source. Ordinary steps still use their canonical defaults.
            String ref = step.fromStepRef();
            boolean inheritsCount = ref != null && !ref.isBlank() && !ref.contains(".");
            Integer count = inheritsCount ? step.count() : s.count();

            boolean usesShortagePolicy = "transfer_item".equals(type) || "smelt".equals(type);
            Boolean allowPartial = usesShortagePolicy
                ? Boolean.valueOf(PlanEngine.shouldAllowPartial(s))
                : s.allowPartial();
            String shortagePolicy = (s.shortagePolicy() == null || s.shortagePolicy().isBlank())
                ? (usesShortagePolicy ? "deliver_available" : "")
                : s.shortagePolicy().trim().toLowerCase(Locale.ROOT);

            Integer maxWaitTicks = s.maxWaitTicks() != null
                ? s.maxWaitTicks()
                : ("deliver_to_owner".equals(type) ? 160 : null);
            Integer ticks = s.ticks() != null
                ? s.ticks()
                : ("wait".equals(type) ? 1 : null);
            String text = s.text() == null ? "" : s.text();
            String condition = s.condition() == null ? "" : s.condition().trim();
            Integer maxIterations = s.maxIterations() != null
                ? s.maxIterations()
                : ("loop".equals(type) ? 1 : null);

            Integer button = s.button() != null
                ? s.button()
                : ("menu_click".equals(type) ? 0 : null);
            String clickType = "menu_click".equals(type)
                ? ((s.clickType() == null || s.clickType().isBlank())
                    ? "PICKUP"
                    : s.clickType().trim().toUpperCase(Locale.ROOT))
                : (s.clickType() == null ? "" : s.clickType().trim().toUpperCase(Locale.ROOT));
            String face = s.face() == null ? "" : s.face().trim().toLowerCase(Locale.ROOT);
            boolean usesHandDefault = "place_block".equals(type) || "use_block".equals(type)
                || "use_item".equals(type) || "eat".equals(type) || "use_entity".equals(type);
            String hand = (s.hand() == null || s.hand().isBlank())
                ? (usesHandDefault ? "main_hand" : "")
                : s.hand().trim().toLowerCase(Locale.ROOT);
            String itemTag = s.itemTag() == null ? "" : s.itemTag().trim();
            boolean sourceRestricted = Boolean.TRUE.equals(s.sourceRestricted());
            boolean confirmAmbiguous = Boolean.TRUE.equals(s.confirmAmbiguous());
            String dimensionId = s.dimensionId() == null ? "" : s.dimensionId().trim();
            String recipeId = s.recipeId() == null ? "" : s.recipeId().trim();
            String fuelItemId = s.fuelItemId() == null ? "" : s.fuelItemId().trim();
            String entityUuid = s.entityUuid() == null ? "" : s.entityUuid().trim();
            String entityType = s.entityType() == null ? "" : s.entityType().trim();
            boolean allowInterleave = Boolean.TRUE.equals(s.allowInterleave());
            String wakeOn = s.wakeOn() == null ? "" : s.wakeOn().trim();
            String fromStepRef = s.fromStepRef() == null ? "" : s.fromStepRef().trim();
            String memoryKey = s.memoryKey() == null ? "" : s.memoryKey().trim();
            String memorySource = s.memorySource() == null ? "" : s.memorySource().trim().toLowerCase(Locale.ROOT);
            String memorySummary = s.memorySummary() == null ? "" : s.memorySummary();
            String reusableName = s.reusableName() == null ? "" : s.reusableName().trim();
            String proposalId = s.proposalId() == null ? "" : s.proposalId().trim();
            boolean allowClear = Boolean.TRUE.equals(s.allowClear());
            String menuOrigin = s.menuOrigin() == null ? "" : s.menuOrigin().trim().toLowerCase(Locale.ROOT);
            String selfViewId = s.selfViewId() == null ? "" : s.selfViewId().trim();
            String order = "harvest_blocks".equals(type)
                ? ((s.order() == null || s.order().isBlank()) ? "nearest" : s.order().trim().toLowerCase(Locale.ROOT))
                : (s.order() == null ? "" : s.order().trim().toLowerCase(Locale.ROOT));
            String onFail = (s.onFail() == null || s.onFail().isBlank())
                ? "fail"
                : s.onFail().trim().toLowerCase(Locale.ROOT);

            writeStr(id);
            writeStr(type);
            writePos(s.targetPos());
            writeOptDouble(range);
            writeBool(sprint);
            writeStr(direction);
            writeStr(itemId);
            writeOptInt(count);
            writeOptBool(allowPartial);
            writeOptInt(maxWaitTicks);
            writeOptInt(ticks);
            writeStr(text);
            writeOptLong(s.replyTo());
            writeStr(condition);
            writeOptInt(maxIterations);
            writeSortedMap(s.rawExtras());
            writeOptInt(s.slotIndex());
            writeOptInt(button);
            writeStr(clickType);
            writeOptLong(s.expectedMenuGen());
            writeStr(face);
            writeOptInt(s.hotbarSlot());
            writeStr(hand);
            writeStr(itemTag);
            writeStr(shortagePolicy);
            writeBool(sourceRestricted);
            writeBool(confirmAmbiguous);
            writeStr(dimensionId);
            writeStr(recipeId);
            writeStr(fuelItemId);
            writeStr(entityUuid);
            writeStr(entityType);
            writeOptInt(s.useTicks());
            writeBool(allowInterleave);
            writeStr(wakeOn);
            writeStr(fromStepRef);
            writeStr(memoryKey);
            writeStr(memorySource);
            writeStr(memorySummary);
            writeStr(reusableName);
            writeStr(proposalId);
            writeOptInt(s.detourBudgetTicks());
            writeBool(allowClear);
            writeStr(menuOrigin);
            writeStr(selfViewId);
            writeOptInt(s.radius());
            writeStrList(s.blockIds());
            writeStr(order);
            writeOptInt(s.maxBlocks());
            writeOptBool(s.autoApproach());
            writeOptBool(s.autoEquip());
            writeOptBool(s.skipIfAir());
            writeStr(onFail);
            writeSteps(s.thenSteps());
            writeSteps(s.elseSteps());
            writeSteps(s.bodySteps());
        }

        private void writeSortedMap(@Nullable Map<?, ?> map) {
            if (map == null || map.isEmpty()) {
                writeInt(0);
                return;
            }
            TreeMap<String, Object> sorted = new TreeMap<>(Comparator.nullsFirst(Comparator.naturalOrder()));
            for (Map.Entry<?, ?> entry : map.entrySet()) {
                String key = entry.getKey() == null ? null : String.valueOf(entry.getKey());
                sorted.put(key, entry.getValue());
            }
            writeInt(sorted.size());
            for (Map.Entry<String, Object> entry : sorted.entrySet()) {
                writeStr(entry.getKey());
                writeDynamic(entry.getValue());
            }
        }

        private void writeDynamic(@Nullable Object value) {
            if (value == null) {
                writeByte('N');
            } else if (value instanceof Boolean b) {
                writeByte('B');
                writeBool(b);
            } else if (value instanceof Byte || value instanceof Short || value instanceof Integer || value instanceof Long) {
                writeByte('I');
                writeLong(((Number) value).longValue());
            } else if (value instanceof Float || value instanceof Double) {
                writeByte('D');
                writeOptDouble(((Number) value).doubleValue());
            } else if (value instanceof Number num) {
                writeByte('#');
                writeStr(num.toString());
            } else if (value instanceof String s) {
                writeByte('S');
                writeStr(s);
            } else if (value instanceof Map<?, ?> map) {
                writeByte('M');
                writeSortedMap(map);
            } else if (value instanceof Collection<?> col) {
                writeByte('L');
                writeInt(col.size());
                for (Object item : col) {
                    writeDynamic(item);
                }
            } else {
                writeByte('O');
                writeStr(value.toString());
            }
        }

        String finishHex() {
            byte[] digest = md.digest();
            char[] out = new char[digest.length * 2];
            for (int i = 0; i < digest.length; i++) {
                int v = digest[i] & 0xFF;
                out[i * 2] = HEX[v >>> 4];
                out[i * 2 + 1] = HEX[v & 0x0F];
            }
            return new String(out);
        }
    }
}
