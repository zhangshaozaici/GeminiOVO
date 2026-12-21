package io.github.zhangshaozaici.geminiovo.perception;

import io.github.zhangshaozaici.geminiovo.model.BlockPosDto;
import io.github.zhangshaozaici.geminiovo.model.ItemView;
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy;

import javax.annotation.Nullable;
import java.util.Collection;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicLong;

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

    private final AtomicLong snapshotVersion = new AtomicLong(1);
    private final Map<AccessPolicy.DimensionPos, CachedContainerSummary> containerCache = new ConcurrentHashMap<>();

    public long currentVersion() {
        return snapshotVersion.get();
    }

    public long bumpVersion() {
        return snapshotVersion.incrementAndGet();
    }

    public void invalidateAll() {
        snapshotVersion.incrementAndGet();
        containerCache.clear();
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
