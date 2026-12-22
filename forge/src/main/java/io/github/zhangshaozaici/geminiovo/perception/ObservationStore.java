package io.github.zhangshaozaici.geminiovo.perception;

import io.github.zhangshaozaici.geminiovo.model.BlockPosDto;
import io.github.zhangshaozaici.geminiovo.model.ItemView;
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy;

import javax.annotation.Nullable;
import java.util.ArrayList;
import java.util.Collection;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicLong;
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
    private final Map<AccessPolicy.DimensionPos, CachedContainerSummary> containerCache = new ConcurrentHashMap<>();
    private final Object sameTickLock = new Object();
    private long sameTickCachedTick = Long.MIN_VALUE;
    private long sameTickCachedEpoch = Long.MIN_VALUE;
    private final LinkedHashMap<ReadCacheKey, Map<String, Object>> sameTickReadCache =
        new LinkedHashMap<>(16, 0.75f, true) {
            @Override
            protected boolean removeEldestEntry(Map.Entry<ReadCacheKey, Map<String, Object>> eldest) {
                return size() > MAX_SAME_TICK_CACHE_ENTRIES;
            }
        };

    public long currentVersion() {
        return snapshotVersion.get();
    }

    public long bumpVersion() {
        long next = snapshotVersion.incrementAndGet();
        invalidateSameTickReads();
        return next;
    }

    public void invalidateAll() {
        snapshotVersion.incrementAndGet();
        containerCache.clear();
        invalidateSameTickReads();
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
