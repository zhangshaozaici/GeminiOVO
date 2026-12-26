package io.github.zhangshaozaici.geminiovo.perception;

import com.google.gson.Gson;
import com.google.gson.GsonBuilder;
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto;
import io.github.zhangshaozaici.geminiovo.model.ItemView;
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy;

import javax.annotation.Nullable;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collection;
import java.util.Collections;
import java.util.HashMap;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.TreeSet;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicLong;
import java.util.function.Function;
import java.util.function.Supplier;

/**
 * Ephemeral dimension-scoped observation metadata cache bound to snapshot version.
 * Immediately purged whenever protection rules change so cached observations can NEVER
 * leak private container contents.
 */
public final class ObservationStore {
    public record CachedContainerSummary(
        BlockPosDto pos,
        String blockId,
        long observedAtTick,
        long snapshotVersion,
        List<ItemView> items,
        String dimensionId
    ) {
        public CachedContainerSummary {
            dimensionId = AccessPolicy.normalizeDimension(dimensionId);
            items = items == null ? List.of() : List.copyOf(items);
        }

        public CachedContainerSummary(
            BlockPosDto pos,
            String blockId,
            long observedAtTick,
            long snapshotVersion,
            List<ItemView> items
        ) {
            this(pos, blockId, observedAtTick, snapshotVersion, items, AccessPolicy.DEFAULT_DIMENSION);
        }
    }

    public static final int MAX_SAME_TICK_CACHE_ENTRIES = 64;
    public static final int MAX_DELTA_BASELINES = 64;
    public static final int MAX_DELTA_BASELINE_BYTES = 512 * 1024;
    public static final long DELTA_BASELINE_TTL_TICKS = 6000L;
    public static final int MAX_LOCAL_WATCH_SNAPSHOTS = 32;

    public record LocalWatchCacheKey(
        String dimensionId,
        BlockPosDto center,
        int radius,
        int verticalRadius,
        Set<String> blockIds
    ) {
        public LocalWatchCacheKey {
            dimensionId = AccessPolicy.normalizeDimension(dimensionId);
            radius = Math.max(0, radius);
            verticalRadius = Math.max(0, verticalRadius);
            if (blockIds == null || blockIds.isEmpty()) {
                blockIds = Set.of();
            } else {
                TreeSet<String> sorted = new TreeSet<>();
                for (String id : blockIds) {
                    if (id != null && !id.isBlank()) {
                        sorted.add(id.trim().toLowerCase(java.util.Locale.ROOT));
                    }
                }
                blockIds = Collections.unmodifiableSet(new java.util.LinkedHashSet<>(sorted));
            }
        }
    }

    private static final Gson COMPACT_GSON = new GsonBuilder().serializeNulls().create();
    private static final Set<String> VOLATILE_ENVELOPE_FIELDS = Set.of(
        "observed_at_tick",
        "snapshot_id",
        "base_id",
        "mode",
        "full_reason"
    );

    public record DeltaScopeIdentity(
        String instanceId,
        String worldId,
        String dimensionId,
        String scope,
        String normalizedQuery,
        String ownerIdentity,
        String companionIdentity,
        long policyVersion,
        String extraEpoch
    ) {
        public DeltaScopeIdentity {
            instanceId = instanceId == null ? "" : instanceId;
            worldId = worldId == null ? "" : worldId;
            dimensionId = AccessPolicy.normalizeDimension(dimensionId);
            scope = scope == null ? "" : scope;
            normalizedQuery = normalizedQuery == null ? "" : normalizedQuery;
            ownerIdentity = ownerIdentity == null ? "" : ownerIdentity;
            companionIdentity = companionIdentity == null ? "" : companionIdentity;
            extraEpoch = extraEpoch == null ? "" : extraEpoch;
        }
    }

    private record DeltaBaselineEntry(
        long sequence,
        Reader reader,
        DeltaScopeIdentity identity,
        long tick,
        Map<String, Object> payload,
        long estimatedBytes
    ) {}

    /** Scope snapshots to a live reader without retaining its transport, credentials or job interests. */
    public final class Reader implements AutoCloseable {
        private boolean closed;
        public record Brief(long sequence, @Nullable String baseId) {}
        @Nullable private Brief retained;

        /** An event cursor alone says nothing about whether the host still holds the matching facts. */
        @Nullable public Brief brief(@Nullable String acknowledged, boolean reset) {
            synchronized (deltaLock) {
                // After losing its cache the client needs full replies until a new read is acknowledged.
                if (reset) retained = new Brief(deltaSnapshotSeq.get(), null);
                if (acknowledged != null) {
                    DeltaBaselineEntry entry = deltaBaselines.get(acknowledged);
                    if (entry == null || entry.reader() != this || !"brief".equals(entry.identity().scope())
                        || retained != null && entry.sequence() < retained.sequence())
                        return new Brief(0, null);
                    retained = new Brief(entry.sequence(), acknowledged);
                }
                return retained;
            }
        }

        @Override public void close() {
            synchronized (deltaLock) {
                closed = true;
                deltaBaselines.values().removeIf(entry -> {
                    if (entry.reader() != this) return false;
                    deltaBaselineBytes -= entry.estimatedBytes();
                    return true;
                });
            }
        }
    }

    public record ReadCacheKey(
        long tick,
        String worldId,
        String dimensionId,
        String scope,
        String normalizedParams,
        String stateStamp,
        long invalidationVersion
    ) {
        public ReadCacheKey {
            worldId = worldId == null ? "" : worldId;
            dimensionId = AccessPolicy.normalizeDimension(dimensionId);
            scope = scope == null ? "" : scope;
            normalizedParams = normalizedParams == null ? "" : normalizedParams;
            stateStamp = stateStamp == null ? "" : stateStamp;
        }
    }

    private final AtomicLong snapshotVersion = new AtomicLong(1);
    private final AtomicLong sameTickEpoch = new AtomicLong(1);
    // IDs leave the process. A reconnecting host can still hold a baseline from a previous server.
    private final String deltaPrefix = "obs-" + Long.toUnsignedString(java.util.UUID.randomUUID().getLeastSignificantBits(), 36) + "-";
    private final AtomicLong deltaSnapshotSeq = new AtomicLong(1);
    private final Map<AccessPolicy.DimensionPos, CachedContainerSummary> containerCache = new ConcurrentHashMap<>();
    private final Object sameTickLock = new Object();
    private final Object deltaLock = new Object();
    private final Object localWatchLock = new Object();
    private long sameTickCachedTick = Long.MIN_VALUE;
    private long sameTickCachedEpoch = Long.MIN_VALUE;
    private long deltaBaselineBytes = 0L;
    private final LinkedHashMap<ReadCacheKey, Map<String, Object>> sameTickReadCache =
        new LinkedHashMap<>(16, 0.75f, true) {
            @Override
            protected boolean removeEldestEntry(Map.Entry<ReadCacheKey, Map<String, Object>> eldest) {
                return size() > MAX_SAME_TICK_CACHE_ENTRIES;
            }
        };
    private final LinkedHashMap<String, DeltaBaselineEntry> deltaBaselines =
        new LinkedHashMap<>(16, 0.75f, true);
    private final LinkedHashMap<LocalWatchCacheKey, WorldObservation.LocalBlockSnapshot> localWatchCache =
        new LinkedHashMap<>(16, 0.75f, true) {
            @Override
            protected boolean removeEldestEntry(Map.Entry<LocalWatchCacheKey, WorldObservation.LocalBlockSnapshot> eldest) {
                return size() > MAX_LOCAL_WATCH_SNAPSHOTS;
            }
        };

    public long currentVersion() {
        return snapshotVersion.get();
    }

    public long bumpVersion() {
        long next = snapshotVersion.incrementAndGet();
        invalidateSameTickReads();
        clearDeltaBaselines();
        clearLocalWatchSnapshots();
        return next;
    }

    public void invalidateAll() {
        snapshotVersion.incrementAndGet();
        containerCache.clear();
        invalidateSameTickReads();
        clearDeltaBaselines();
        clearLocalWatchSnapshots();
    }

    private void clearLocalWatchSnapshots() {
        synchronized (localWatchLock) {
            localWatchCache.clear();
        }
    }

    public void putLocalWatchSnapshot(LocalWatchCacheKey key, @Nullable WorldObservation.LocalBlockSnapshot snapshot) {
        if (key == null || snapshot == null) {
            return;
        }
        synchronized (localWatchLock) {
            if (snapshot.policyVersion() != snapshotVersion.get()) {
                return;
            }
            localWatchCache.put(key, snapshot);
        }
    }

    @Nullable
    public WorldObservation.LocalBlockSnapshot getLocalWatchSnapshot(@Nullable LocalWatchCacheKey key) {
        if (key == null) {
            return null;
        }
        synchronized (localWatchLock) {
            WorldObservation.LocalBlockSnapshot snap = localWatchCache.get(key);
            if (snap == null) {
                return null;
            }
            if (snap.policyVersion() != snapshotVersion.get()) {
                localWatchCache.remove(key);
                return null;
            }
            return snap;
        }
    }

    public void invalidateLocalWatchDimension(@Nullable String dimensionId) {
        String normDim = AccessPolicy.normalizeDimension(dimensionId);
        synchronized (localWatchLock) {
            localWatchCache.entrySet().removeIf(e -> normDim.equals(e.getKey().dimensionId()));
        }
    }

    public void invalidateLocalWatchChunk(@Nullable String dimensionId, int cx, int cz) {
        String normDim = AccessPolicy.normalizeDimension(dimensionId);
        synchronized (localWatchLock) {
            localWatchCache.entrySet().removeIf(e ->
                normDim.equals(e.getKey().dimensionId()) && e.getValue().scope().containsChunk(cx, cz)
            );
        }
    }

    public boolean evictLocalWatchSnapshot(@Nullable LocalWatchCacheKey key) {
        if (key == null) {
            return false;
        }
        synchronized (localWatchLock) {
            return localWatchCache.remove(key) != null;
        }
    }

    public int localWatchCacheSize() {
        synchronized (localWatchLock) {
            return localWatchCache.size();
        }
    }

    private void clearDeltaBaselines() {
        synchronized (deltaLock) {
            deltaBaselines.clear();
            deltaBaselineBytes = 0L;
        }
    }

    public long currentSameTickEpoch() {
        return sameTickEpoch.get();
    }

    public long invalidateSameTickReads() {
        long next = sameTickEpoch.incrementAndGet();
        synchronized (sameTickLock) {
            sameTickReadCache.clear();
            sameTickCachedTick = Long.MIN_VALUE;
            sameTickCachedEpoch = next;
        }
        return next;
    }

    @Nullable
    public Map<String, Object> getSameTickRead(@Nullable ReadCacheKey key) {
        if (key == null) {
            return null;
        }
        synchronized (sameTickLock) {
            if (key.tick() != sameTickCachedTick
                || key.invalidationVersion() != sameTickCachedEpoch
                || key.invalidationVersion() != sameTickEpoch.get()) {
                return null;
            }
            return sameTickReadCache.get(key);
        }
    }

    public Map<String, Object> putSameTickRead(@Nullable ReadCacheKey key, Map<String, Object> value) {
        Map<String, Object> frozen = freezeMap(value);
        if (key == null) {
            return frozen;
        }
        synchronized (sameTickLock) {
            // If an invalidation occurred while computing this read, return fresh result without caching it.
            if (key.invalidationVersion() != sameTickEpoch.get()) {
                return frozen;
            }
            if (key.tick() != sameTickCachedTick || key.invalidationVersion() != sameTickCachedEpoch) {
                sameTickReadCache.clear();
                sameTickCachedTick = key.tick();
                sameTickCachedEpoch = key.invalidationVersion();
            }
            sameTickReadCache.put(key, frozen);
            return frozen;
        }
    }

    public Map<String, Object> getOrComputeSameTickRead(
        @Nullable ReadCacheKey key,
        Supplier<Map<String, Object>> supplier
    ) {
        Map<String, Object> hit = getSameTickRead(key);
        if (hit != null) {
            return hit;
        }
        Map<String, Object> computed = supplier.get();
        if (computed == null) {
            return Map.of();
        }
        if (Boolean.FALSE.equals(computed.get("ok"))) {
            return freezeMap(computed);
        }
        return putSameTickRead(key, computed);
    }

    public static Map<String, Object> freezeMap(@Nullable Map<String, Object> map) {
        if (map == null) {
            return Map.of();
        }
        Map<String, Object> copy = new LinkedHashMap<>(map.size());
        for (Map.Entry<String, Object> entry : map.entrySet()) {
            copy.put(entry.getKey(), freezeValue(entry.getValue()));
        }
        return Collections.unmodifiableMap(copy);
    }

    private static Object freezeValue(@Nullable Object val) {
        if (val instanceof Map<?, ?> m) {
            Map<Object, Object> copy = new LinkedHashMap<>(m.size());
            for (Map.Entry<?, ?> entry : m.entrySet()) {
                copy.put(entry.getKey(), freezeValue(entry.getValue()));
            }
            return Collections.unmodifiableMap(copy);
        }
        if (val instanceof List<?> list) {
            List<Object> copy = new ArrayList<>(list.size());
            for (Object item : list) {
                copy.add(freezeValue(item));
            }
            return Collections.unmodifiableList(copy);
        }
        return val;
    }

    /**
     * Encodes an observation payload against an explicit caller-held baseline ID.
     * Legacy callers omitting both wantDelta and requestedBaseId receive freshFullPayload unchanged.
     */
    public Map<String, Object> encodeIncrementalResponse(
        DeltaScopeIdentity identity,
        long tick,
        @Nullable String requestedBaseId,
        boolean wantDelta,
        Map<String, Object> freshFullPayload
    ) {
        return encodeIncrementalResponse(null, identity, tick, requestedBaseId, wantDelta, freshFullPayload);
    }

    public Map<String, Object> encodeIncrementalResponse(
        @Nullable Reader reader, DeltaScopeIdentity identity, long tick, @Nullable String requestedBaseId,
        boolean wantDelta, Map<String, Object> freshFullPayload
    ) {
        boolean hasBaseId = requestedBaseId != null && !requestedBaseId.isBlank();
        if (!wantDelta && !hasBaseId) {
            return freshFullPayload;
        }
        Map<String, Object> frozenFresh = freezeMap(freshFullPayload);
        long sequence = deltaSnapshotSeq.getAndIncrement();
        String snapshotId = deltaPrefix + sequence;
        long activeVersion = snapshotVersion.get();
        // The query can be much larger than its result, especially for an unknown identifier.
        long freshBytes = (long) compactJsonBytes(frozenFresh) + compactJsonBytes(identity);

        if (Boolean.FALSE.equals(frozenFresh.get("ok"))) {
            return buildFullIncrementalResponse(snapshotId, "requested_full", frozenFresh);
        }
        DeltaBaselineEntry base = null;
        String fullReason = null;
        if (!wantDelta || !hasBaseId) {
            fullReason = "requested_full";
        } else {
            synchronized (deltaLock) {
                base = deltaBaselines.get(requestedBaseId);
            }
            if (base == null || base.reader() != reader) {
                fullReason = identity.policyVersion() != activeVersion ? "policy_changed" : "missing_base";
            } else if (base.identity().policyVersion() != activeVersion
                || base.identity().policyVersion() != identity.policyVersion()) {
                fullReason = "policy_changed";
            } else if (!base.identity().equals(identity)) {
                fullReason = "identity_mismatch";
            } else if (tick < base.tick() || tick - base.tick() > DELTA_BASELINE_TTL_TICKS) {
                fullReason = "expired_base";
            } else if ("quests".equals(identity.scope())
                && !sameQuestPage(base.payload().get("quests"), frozenFresh.get("quests"))) {
                fullReason = "identity_mismatch";
            }
        }

        // Only cache authorized snapshots matching the current policy version within the byte budget.
        if (!Boolean.FALSE.equals(frozenFresh.get("ok"))
            && identity.policyVersion() == snapshotVersion.get()
            && freshBytes <= MAX_DELTA_BASELINE_BYTES) {
            DeltaBaselineEntry entry = new DeltaBaselineEntry(sequence, reader, identity, tick, frozenFresh, freshBytes);
            synchronized (deltaLock) {
                if (identity.policyVersion() == snapshotVersion.get() && (reader == null || !reader.closed)) {
                    DeltaBaselineEntry prev = deltaBaselines.put(snapshotId, entry);
                    if (prev != null) {
                        deltaBaselineBytes -= prev.estimatedBytes();
                    }
                    deltaBaselineBytes += freshBytes;
                    Iterator<Map.Entry<String, DeltaBaselineEntry>> it = deltaBaselines.entrySet().iterator();
                    while ((deltaBaselines.size() > MAX_DELTA_BASELINES || deltaBaselineBytes > MAX_DELTA_BASELINE_BYTES)
                        && it.hasNext()) {
                        Map.Entry<String, DeltaBaselineEntry> eldest = it.next();
                        deltaBaselineBytes -= eldest.getValue().estimatedBytes();
                        it.remove();
                    }
                }
            }
        }

        if (fullReason != null) {
            return buildFullIncrementalResponse(snapshotId, fullReason, frozenFresh);
        }

        Map<String, Object> patch = new LinkedHashMap<>();
        List<String> unset = new ArrayList<>();
        Map<String, Object> deltas = new LinkedHashMap<>();
        computeObjectDiff(base.payload(), frozenFresh, true, patch, unset, deltas);

        if (patch.isEmpty() && unset.isEmpty() && deltas.isEmpty()) {
            Map<String, Object> unchanged = new LinkedHashMap<>();
            unchanged.put("ok", frozenFresh.containsKey("ok") ? frozenFresh.get("ok") : true);
            unchanged.put("mode", "unchanged");
            unchanged.put("base_id", requestedBaseId);
            unchanged.put("snapshot_id", snapshotId);
            unchanged.put("observed_at_tick", frozenFresh.containsKey("observed_at_tick")
                ? frozenFresh.get("observed_at_tick") : tick);
            if (frozenFresh.containsKey("snapshot_version")) {
                unchanged.put("snapshot_version", frozenFresh.get("snapshot_version"));
            }
            return unchanged;
        }

        Map<String, Object> deltaCandidate = new LinkedHashMap<>();
        deltaCandidate.put("ok", frozenFresh.containsKey("ok") ? frozenFresh.get("ok") : true);
        deltaCandidate.put("mode", "delta");
        deltaCandidate.put("base_id", requestedBaseId);
        deltaCandidate.put("snapshot_id", snapshotId);
        deltaCandidate.put("observed_at_tick", frozenFresh.containsKey("observed_at_tick")
            ? frozenFresh.get("observed_at_tick") : tick);
        if (!patch.isEmpty()) {
            deltaCandidate.put("patch", patch);
        }
        if (!unset.isEmpty()) {
            deltaCandidate.put("unset", unset);
        }
        if (!deltas.isEmpty()) {
            deltaCandidate.put("deltas", deltas);
        }

        Map<String, Object> fullFallback = buildFullIncrementalResponse(snapshotId, "delta_not_smaller", frozenFresh);
        if (compactJsonBytes(deltaCandidate) >= compactJsonBytes(fullFallback)) {
            return fullFallback;
        }
        return deltaCandidate;
    }

    /**
     * Purely reconstructs the visible payload represented by response on top of baseFullPayload.
     * Verifies base_id matches when baseFullPayload carries snapshot_id.
     */
    public static Map<String, Object> applyIncrementalResponse(
        @Nullable Map<String, Object> baseFullPayload,
        Map<String, Object> response
    ) {
        if (response == null) {
            throw new IllegalArgumentException("Incremental response must not be null");
        }
        String mode = response.get("mode") instanceof String s ? s : "full";
        if ("full".equals(mode)) {
            Map<String, Object> out = new LinkedHashMap<>();
            for (Map.Entry<String, Object> e : response.entrySet()) {
                if (!"mode".equals(e.getKey()) && !"full_reason".equals(e.getKey())
                    && !"base_id".equals(e.getKey()) && !"snapshot_id".equals(e.getKey())) {
                    out.put(e.getKey(), deepCopyValue(e.getValue()));
                }
            }
            return out;
        }
        if (baseFullPayload == null) {
            throw new IllegalArgumentException("Cannot apply mode=" + mode + " without baseFullPayload");
        }
        Object heldSnapId = baseFullPayload.get("snapshot_id");
        Object respBaseId = response.get("base_id");
        if (heldSnapId != null && !Objects.equals(heldSnapId, respBaseId)) {
            throw new IllegalArgumentException(
                "Delta base_id mismatch: held=" + heldSnapId + ", response.base_id=" + respBaseId
            );
        }
        Map<String, Object> out = new LinkedHashMap<>();
        for (Map.Entry<String, Object> e : baseFullPayload.entrySet()) {
            if (!"mode".equals(e.getKey()) && !"full_reason".equals(e.getKey())
                && !"base_id".equals(e.getKey()) && !"snapshot_id".equals(e.getKey())) {
                out.put(e.getKey(), deepCopyValue(e.getValue()));
            }
        }
        // Observation deltas never patch the event stream. Only the current envelope owns it.
        for (String key : List.of("events", "cursor", "resync_required", "earliest_seq")) {
            if (response.containsKey(key)) out.put(key, deepCopyValue(response.get(key)));
            else out.remove(key);
        }
        if (baseFullPayload.containsKey("observed_at_tick") && response.containsKey("observed_at_tick")) {
            out.put("observed_at_tick", deepCopyValue(response.get("observed_at_tick")));
        }
        if ("unchanged".equals(mode)) {
            if (response.containsKey("snapshot_version")) {
                out.put("snapshot_version", deepCopyValue(response.get("snapshot_version")));
            }
            return out;
        }
        if (!"delta".equals(mode)) {
            throw new IllegalArgumentException("Unsupported incremental response mode: " + mode);
        }
        applyPatchAndUnset(out, response.get("patch"), response.get("unset"));
        Object rawDeltas = response.get("deltas");
        if (rawDeltas instanceof Map<?, ?> sectionDeltas) {
            for (Map.Entry<?, ?> entry : sectionDeltas.entrySet()) {
                if (!(entry.getKey() instanceof String sectionKey)
                    || !(entry.getValue() instanceof Map<?, ?> sectionDelta)) {
                    continue;
                }
                Object existingSection = out.get(sectionKey);
                if (!(existingSection instanceof Map<?, ?> existingMap)) {
                    throw new IllegalArgumentException("Missing base section for delta key: " + sectionKey);
                }
                @SuppressWarnings("unchecked")
                Map<String, Object> sectionCopy = new LinkedHashMap<>((Map<String, Object>) existingMap);
                applySectionDelta(sectionKey, sectionCopy, sectionDelta);
                out.put(sectionKey, sectionCopy);
            }
        }
        return out;
    }

    private static Map<String, Object> buildFullIncrementalResponse(
        String snapshotId,
        String fullReason,
        Map<String, Object> frozenFresh
    ) {
        Map<String, Object> out = new LinkedHashMap<>();
        out.put("mode", "full");
        out.put("snapshot_id", snapshotId);
        out.put("full_reason", fullReason);
        for (Map.Entry<String, Object> e : frozenFresh.entrySet()) {
            String k = e.getKey();
            if (!"mode".equals(k) && !"snapshot_id".equals(k)
                && !"full_reason".equals(k) && !"base_id".equals(k)) {
                out.put(k, e.getValue());
            }
        }
        return out;
    }

    private static void computeObjectDiff(
        Map<String, Object> oldMap,
        Map<String, Object> newMap,
        boolean topLevel,
        Map<String, Object> patch,
        List<String> unset,
        Map<String, Object> deltas
    ) {
        for (String key : oldMap.keySet()) {
            if (topLevel && VOLATILE_ENVELOPE_FIELDS.contains(key)) {
                continue;
            }
            if (!newMap.containsKey(key)) {
                unset.add(key);
            }
        }
        for (Map.Entry<String, Object> e : newMap.entrySet()) {
            String key = e.getKey();
            if (topLevel && VOLATILE_ENVELOPE_FIELDS.contains(key)) {
                continue;
            }
            Object newVal = e.getValue();
            if (!oldMap.containsKey(key)) {
                patch.put(key, newVal);
                continue;
            }
            Object oldVal = oldMap.get(key);
            if (Objects.equals(oldVal, newVal)) {
                continue;
            }
            if (topLevel && isStructuredSection(key)
                && oldVal instanceof Map<?, ?> oldSec && newVal instanceof Map<?, ?> newSec) {
                @SuppressWarnings("unchecked")
                Map<String, Object> sectionDelta = computeSectionDelta(
                    key, (Map<String, Object>) oldSec, (Map<String, Object>) newSec
                );
                if (!sectionDelta.isEmpty()) {
                    deltas.put(key, sectionDelta);
                }
                continue;
            }
            patch.put(key, newVal);
        }
    }

    // Even the "removed" list of a keyed patch would disclose previously visible IDs.
    // Keep deltas local to one readable page, replacing it if the visible set changes.
    private static boolean sameQuestPage(Object before, Object after) {
        if (!(before instanceof Map<?, ?> oldPage) || !(after instanceof Map<?, ?> page)
            || !"ready".equals(oldPage.get("status")) || !"ready".equals(page.get("status"))) return false;
        String field = page.containsKey("nodes") ? "nodes" : "chapters";
        String id = field.equals("nodes") ? "quest_id" : "id";
        if (!(oldPage.get(field) instanceof List<?> oldRows) || !(page.get(field) instanceof List<?> rows)
            || oldRows.size() != rows.size()) return false;
        for (int i = 0; i < rows.size(); i++) {
            if (!(oldRows.get(i) instanceof Map<?, ?> oldRow) || !(rows.get(i) instanceof Map<?, ?> row)
                || !(row.get(id) instanceof String key) || !key.equals(oldRow.get(id))
                || !Objects.equals(oldRow.get("details_hidden"), row.get("details_hidden"))) return false;
        }
        return true;
    }

    private static boolean isStructuredSection(String key) {
        return "job".equals(key) || "menu".equals(key) || "inventory_menu".equals(key)
            || "world".equals(key) || "blocks".equals(key) || "quests".equals(key);
    }

    private static Map<String, Object> computeSectionDelta(
        String sectionKey,
        Map<String, Object> oldSec,
        Map<String, Object> newSec
    ) {
        Map<String, Object> patch = new LinkedHashMap<>();
        List<String> unset = new ArrayList<>();
        Map<String, Object> out = new LinkedHashMap<>();

        for (String key : oldSec.keySet()) {
            if (!newSec.containsKey(key)) {
                unset.add(key);
            }
        }
        boolean blocksComparable = "blocks".equals(sectionKey)
            && !Boolean.TRUE.equals(oldSec.get("truncated"))
            && !Boolean.TRUE.equals(newSec.get("truncated"));

        for (Map.Entry<String, Object> e : newSec.entrySet()) {
            String key = e.getKey();
            Object newVal = e.getValue();
            if (!oldSec.containsKey(key)) {
                patch.put(key, newVal);
                continue;
            }
            Object oldVal = oldSec.get(key);
            if (Objects.equals(oldVal, newVal)) {
                continue;
            }
            Map<String, Object> keyedDelta = tryComputeKeyedFieldDelta(
                sectionKey, key, blocksComparable, oldVal, newVal
            );
            if (keyedDelta != null) {
                out.put(key + "_delta", keyedDelta);
            } else {
                patch.put(key, newVal);
            }
        }
        if (!patch.isEmpty()) {
            out.put("patch", patch);
        }
        if (!unset.isEmpty()) {
            out.put("unset", unset);
        }
        return out;
    }

    @Nullable
    private static Map<String, Object> tryComputeKeyedFieldDelta(
        String sectionKey,
        String fieldKey,
        boolean blocksComparable,
        Object oldVal,
        Object newVal
    ) {
        if (!(oldVal instanceof List<?> oldList) || !(newVal instanceof List<?> newList)) {
            return null;
        }
        if (("menu".equals(sectionKey) || "inventory_menu".equals(sectionKey)) && "slots".equals(fieldKey)) {
            return computeKeyedListDelta(oldList, newList, ObservationStore::slotIndexKey);
        }
        if ("world".equals(sectionKey) && "entities".equals(fieldKey)) {
            return computeKeyedListDelta(oldList, newList, ObservationStore::entityUuidKey);
        }
        if ("world".equals(sectionKey) && "containers".equals(fieldKey)) {
            return computeKeyedListDelta(oldList, newList, ObservationStore::posMapKey);
        }
        if ("blocks".equals(sectionKey) && "blocks".equals(fieldKey) && blocksComparable) {
            return computeKeyedListDelta(oldList, newList, ObservationStore::posMapKey);
        }
        if ("quests".equals(sectionKey)) {
            if ("chapters".equals(fieldKey)) return computeKeyedListDelta(oldList, newList, row -> row.get("id"));
            if ("nodes".equals(fieldKey)) return computeKeyedListDelta(oldList, newList, row -> row.get("quest_id"));
        }
        return null;
    }

    @Nullable
    private static Map<String, Object> computeKeyedListDelta(
        List<?> oldList,
        List<?> newList,
        Function<Map<?, ?>, Object> keyExtractor
    ) {
        Map<Object, Map<?, ?>> oldByKey = new LinkedHashMap<>(oldList.size());
        Map<Object, Integer> oldIndexByKey = new HashMap<>(oldList.size());
        for (int i = 0; i < oldList.size(); i++) {
            Object raw = oldList.get(i);
            if (!(raw instanceof Map<?, ?> m)) {
                return null;
            }
            Object k = keyExtractor.apply(m);
            if (k == null || oldByKey.containsKey(k)) {
                return null;
            }
            oldByKey.put(k, m);
            oldIndexByKey.put(k, i);
        }

        Map<Object, Map<?, ?>> newByKey = new LinkedHashMap<>(newList.size());
        List<Object> setEntries = new ArrayList<>();
        int lastOldIdx = -1;
        boolean seenNew = false;
        for (Object raw : newList) {
            if (!(raw instanceof Map<?, ?> m)) {
                return null;
            }
            Object k = keyExtractor.apply(m);
            if (k == null || newByKey.containsKey(k)) {
                return null;
            }
            Integer oldIdx = oldIndexByKey.get(k);
            if (oldIdx != null) {
                if (seenNew || oldIdx < lastOldIdx) {
                    return null;
                }
                lastOldIdx = oldIdx;
                if (!Objects.equals(oldByKey.get(k), m)) {
                    setEntries.add(m);
                }
            } else {
                seenNew = true;
                setEntries.add(m);
            }
            newByKey.put(k, m);
        }

        List<Object> removedKeys = new ArrayList<>();
        for (Object oldKey : oldByKey.keySet()) {
            if (!newByKey.containsKey(oldKey)) {
                removedKeys.add(oldKey);
            }
        }
        Map<String, Object> delta = new LinkedHashMap<>();
        if (!setEntries.isEmpty()) {
            delta.put("set", setEntries);
        }
        if (!removedKeys.isEmpty()) {
            delta.put("removed", removedKeys);
        }
        return delta;
    }

    private static void applySectionDelta(
        String sectionKey,
        Map<String, Object> sectionCopy,
        Map<?, ?> sectionDelta
    ) {
        applyPatchAndUnset(sectionCopy, sectionDelta.get("patch"), sectionDelta.get("unset"));
        if ("menu".equals(sectionKey) || "inventory_menu".equals(sectionKey)) {
            applyKeyedDeltaIfPresent(sectionCopy, "slots", sectionDelta.get("slots_delta"), ObservationStore::slotIndexKey);
        } else if ("world".equals(sectionKey)) {
            applyKeyedDeltaIfPresent(sectionCopy, "entities", sectionDelta.get("entities_delta"), ObservationStore::entityUuidKey);
            applyKeyedDeltaIfPresent(sectionCopy, "containers", sectionDelta.get("containers_delta"), ObservationStore::posMapKey);
        } else if ("blocks".equals(sectionKey)) {
            applyKeyedDeltaIfPresent(sectionCopy, "blocks", sectionDelta.get("blocks_delta"), ObservationStore::posMapKey);
        } else if ("quests".equals(sectionKey)) {
            applyKeyedDeltaIfPresent(sectionCopy, "chapters", sectionDelta.get("chapters_delta"), row -> row.get("id"));
            applyKeyedDeltaIfPresent(sectionCopy, "nodes", sectionDelta.get("nodes_delta"), row -> row.get("quest_id"));
        }
    }

    private static void applyKeyedDeltaIfPresent(
        Map<String, Object> sectionCopy,
        String fieldKey,
        @Nullable Object rawDelta,
        Function<Map<?, ?>, Object> keyExtractor
    ) {
        if (!(rawDelta instanceof Map<?, ?> delta)) {
            return;
        }
        Object rawBaseList = sectionCopy.get(fieldKey);
        if (!(rawBaseList instanceof List<?> baseList)) {
            throw new IllegalArgumentException("Missing base list '" + fieldKey + "' for keyed delta");
        }
        List<Object> result = new ArrayList<>(baseList.size());
        Map<Object, Integer> posByKey = new HashMap<>(baseList.size());
        for (Object rawItem : baseList) {
            if (!(rawItem instanceof Map<?, ?> item)) {
                throw new IllegalArgumentException("Non-map item in base list '" + fieldKey + "'");
            }
            Object key = keyExtractor.apply(item);
            if (key == null) {
                throw new IllegalArgumentException("Missing key in base list '" + fieldKey + "'");
            }
            posByKey.put(key, result.size());
            result.add(deepCopyValue(item));
        }

        Object rawSet = delta.get("set");
        if (rawSet instanceof List<?> setList) {
            for (Object rawItem : setList) {
                if (!(rawItem instanceof Map<?, ?> item)) {
                    throw new IllegalArgumentException("Non-map item in delta set for '" + fieldKey + "'");
                }
                Object key = keyExtractor.apply(item);
                if (key == null) {
                    throw new IllegalArgumentException("Missing key in delta set for '" + fieldKey + "'");
                }
                Integer existingPos = posByKey.get(key);
                Object copied = deepCopyValue(item);
                if (existingPos != null) {
                    result.set(existingPos, copied);
                } else {
                    posByKey.put(key, result.size());
                    result.add(copied);
                }
            }
        }

        Object rawRemoved = delta.get("removed");
        if (rawRemoved instanceof List<?> removedList && !removedList.isEmpty()) {
            Set<Object> removeSet = new java.util.HashSet<>(removedList.size());
            for (Object rk : removedList) {
                removeSet.add(rk instanceof Number n ? n.intValue() : rk);
            }
            result.removeIf(obj -> removeSet.contains(keyExtractor.apply((Map<?, ?>) obj)));
        }
        sectionCopy.put(fieldKey, result);
    }

    private static void applyPatchAndUnset(
        Map<String, Object> target,
        @Nullable Object rawPatch,
        @Nullable Object rawUnset
    ) {
        if (rawUnset instanceof List<?> unsetList) {
            for (Object key : unsetList) {
                if (key instanceof String s) {
                    target.remove(s);
                }
            }
        }
        if (rawPatch instanceof Map<?, ?> patchMap) {
            for (Map.Entry<?, ?> e : patchMap.entrySet()) {
                if (e.getKey() instanceof String s) {
                    target.put(s, deepCopyValue(e.getValue()));
                }
            }
        }
    }

    @Nullable
    private static Object slotIndexKey(Map<?, ?> slot) {
        Object raw = slot.get("index");
        if (raw instanceof Integer i) {
            return i;
        }
        if (raw instanceof Long || raw instanceof Short || raw instanceof Byte) {
            return ((Number) raw).intValue();
        }
        if (raw instanceof Double d && Double.isFinite(d) && d == Math.rint(d)
            && d >= Integer.MIN_VALUE && d <= Integer.MAX_VALUE) {
            return d.intValue();
        }
        return null;
    }

    @Nullable
    private static Object entityUuidKey(Map<?, ?> entity) {
        Object raw = entity.get("uuid");
        return raw instanceof String s && !s.isBlank() ? s : null;
    }

    @Nullable
    private static Object posMapKey(Map<?, ?> entry) {
        Object rawPos = entry.get("pos");
        if (!(rawPos instanceof Map<?, ?> pos)) {
            return null;
        }
        Long x = exactLong(pos.get("x"));
        Long y = exactLong(pos.get("y"));
        Long z = exactLong(pos.get("z"));
        if (x == null || y == null || z == null) {
            return null;
        }
        return x + "," + y + "," + z;
    }

    @Nullable
    private static Long exactLong(@Nullable Object raw) {
        if (raw instanceof Integer || raw instanceof Long || raw instanceof Short || raw instanceof Byte) {
            return ((Number) raw).longValue();
        }
        if (raw instanceof Double d && Double.isFinite(d) && d == Math.rint(d)
            && d >= Long.MIN_VALUE && d <= Long.MAX_VALUE) {
            return d.longValue();
        }
        return null;
    }

    private static Object deepCopyValue(@Nullable Object val) {
        if (val instanceof Map<?, ?> m) {
            Map<Object, Object> copy = new LinkedHashMap<>(m.size());
            for (Map.Entry<?, ?> entry : m.entrySet()) {
                copy.put(entry.getKey(), deepCopyValue(entry.getValue()));
            }
            return copy;
        }
        if (val instanceof List<?> list) {
            List<Object> copy = new ArrayList<>(list.size());
            for (Object item : list) {
                copy.add(deepCopyValue(item));
            }
            return copy;
        }
        return val;
    }

    private static int compactJsonBytes(Object payload) {
        return COMPACT_GSON.toJson(payload).getBytes(StandardCharsets.UTF_8).length;
    }

    public void putAllowedContainer(BlockPosDto pos, String blockId, long tick, List<ItemView> items) {
        putAllowedContainer(AccessPolicy.DEFAULT_DIMENSION, pos, blockId, tick, items);
    }

    public void putAllowedContainer(
        @Nullable String dimensionId,
        BlockPosDto pos,
        String blockId,
        long tick,
        List<ItemView> items
    ) {
        String dim = AccessPolicy.normalizeDimension(dimensionId);
        long ver = snapshotVersion.get();
        containerCache.put(
            new AccessPolicy.DimensionPos(dim, pos),
            new CachedContainerSummary(pos, blockId, tick, ver, List.copyOf(items), dim)
        );
    }

    public void removeContainer(BlockPosDto pos) {
        removeContainer(AccessPolicy.DEFAULT_DIMENSION, pos);
    }

    public void removeContainer(@Nullable String dimensionId, BlockPosDto pos) {
        containerCache.remove(new AccessPolicy.DimensionPos(dimensionId, pos));
    }

    public void removeContainers(@Nullable String dimensionId, @Nullable Collection<BlockPosDto> positions) {
        if (positions == null) {
            return;
        }
        String dim = AccessPolicy.normalizeDimension(dimensionId);
        for (BlockPosDto pos : positions) {
            if (pos != null) {
                containerCache.remove(new AccessPolicy.DimensionPos(dim, pos));
            }
        }
    }

    @Nullable
    public CachedContainerSummary getIfFresh(BlockPosDto pos) {
        return getIfFresh(AccessPolicy.DEFAULT_DIMENSION, pos);
    }

    @Nullable
    public CachedContainerSummary getIfFresh(@Nullable String dimensionId, BlockPosDto pos) {
        CachedContainerSummary s = containerCache.get(new AccessPolicy.DimensionPos(dimensionId, pos));
        if (s == null || s.snapshotVersion() != snapshotVersion.get()) {
            return null;
        }
        return s;
    }
}
