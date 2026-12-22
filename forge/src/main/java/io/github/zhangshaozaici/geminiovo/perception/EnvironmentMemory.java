package io.github.zhangshaozaici.geminiovo.perception;

import io.github.zhangshaozaici.geminiovo.model.BlockPosDto;
import io.github.zhangshaozaici.geminiovo.model.ItemView;
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy;
import io.github.zhangshaozaici.geminiovo.storage.CompanionStore;

import javax.annotation.Nullable;
import java.util.ArrayList;
import java.util.Collection;
import java.util.Comparator;
import java.util.HashSet;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.concurrent.atomic.AtomicLong;

/**
 * Dimension- and owner-scoped observed environment clue store.
 *
 * Guarantees:
 * - Stores clues only (isLiveStock is ALWAYS false; never presented as live stock).
 * - Registers an AccessPolicy change listener so adding a private chest or protection
 *   zone immediately purges matching (dimensionId, pos) clues, including known double-chest partners.
 * - Exports/restores CompanionStore.EnvironmentMemoryRecord lists for Schema v4 persistence.
 */
public final class EnvironmentMemory {

    public static final String SOURCE_OBSERVED_CLUE = "observed_clue";
    public static final int DEFAULT_QUERY_LIMIT = 32;
    public static final int MAX_QUERY_LIMIT = 128;
    public static final int MAX_ENTRIES = 2048;

    public record MemoryKey(String dimensionId, String ownerUuid, BlockPosDto pos) {
        public MemoryKey {
            dimensionId = AccessPolicy.normalizeDimension(dimensionId);
            ownerUuid = normalizeOwner(ownerUuid);
            Objects.requireNonNull(pos, "pos");
        }
    }

    public record MemoryEntry(
        String dimensionId,
        String ownerUuid,
        BlockPosDto pos,
        String blockId,
        List<CompanionStore.ItemClueRecord> itemClues,
        long observedAtTick,
        String source,
        boolean isLiveStock
    ) {
        public MemoryEntry {
            dimensionId = AccessPolicy.normalizeDimension(dimensionId);
            ownerUuid = normalizeOwner(ownerUuid);
            Objects.requireNonNull(pos, "pos");
            blockId = blockId == null ? "" : blockId;
            itemClues = itemClues == null ? List.of() : List.copyOf(itemClues);
            source = (source == null || source.isBlank()) ? SOURCE_OBSERVED_CLUE : source;
            isLiveStock = false;
        }
    }

    public record QueryResult(
        boolean isLiveStock,
        String source,
        List<MemoryEntry> entries
    ) {
        public QueryResult {
            isLiveStock = false;
            source = (source == null || source.isBlank()) ? SOURCE_OBSERVED_CLUE : source;
            entries = entries == null ? List.of() : List.copyOf(entries);
        }
    }

    private final AccessPolicy accessPolicy;
    private final Map<MemoryKey, MemoryEntry> entries = new LinkedHashMap<>();
    private final Map<MemoryKey, Set<BlockPosDto>> knownClusters = new LinkedHashMap<>();
    private final AtomicLong revision = new AtomicLong(1L);

    public EnvironmentMemory(AccessPolicy accessPolicy) {
        this.accessPolicy = Objects.requireNonNull(accessPolicy, "accessPolicy");
        this.accessPolicy.addChangeListener(() -> purgeProtected(this.accessPolicy));
    }

    public long revision() {
        return revision.get();
    }

    public boolean recordObservedContainer(
        @Nullable String dimensionId,
        @Nullable String ownerUuid,
        BlockPosDto pos,
        String blockId,
        @Nullable List<ItemView> items,
        long observedAtTick
    ) {
        return recordObservedContainer(dimensionId, ownerUuid, pos, List.of(pos), blockId, items, observedAtTick);
    }

    public boolean recordObservedContainer(
        @Nullable String dimensionId,
        @Nullable String ownerUuid,
        BlockPosDto pos,
        @Nullable Collection<BlockPosDto> clusterPositions,
        String blockId,
        @Nullable List<ItemView> items,
        long observedAtTick
    ) {
        Objects.requireNonNull(pos, "pos");
        String dim = AccessPolicy.normalizeDimension(dimensionId);
        String owner = normalizeOwner(ownerUuid);
        Set<BlockPosDto> cluster = new LinkedHashSet<>();
        cluster.add(pos);
        if (clusterPositions != null) {
            for (BlockPosDto member : clusterPositions) {
                if (member != null) {
                    cluster.add(member);
                }
            }
        }

        // Snapshot protections outside synchronized(this) to avoid lock-order inversion with AccessPolicy.
        Set<AccessPolicy.DimensionPos> privateSet = snapshotPrivateChests(accessPolicy);
        List<AccessPolicy.ProtectionZone> zones = accessPolicy.listZones();
        for (BlockPosDto member : cluster) {
            if (isPosProtected(privateSet, zones, dim, member)) {
                removeCluster(dim, cluster);
                return false;
            }
        }

        List<CompanionStore.ItemClueRecord> clues = new ArrayList<>();
        if (items != null) {
            for (ItemView item : items) {
                if (item == null || item.count() <= 0 || item.itemId() == null || "minecraft:air".equals(item.itemId())) {
                    continue;
                }
                clues.add(new CompanionStore.ItemClueRecord(item.itemId(), item.count(), item.slot()));
            }
        }

        MemoryKey key = new MemoryKey(dim, owner, pos);
        MemoryEntry entry = new MemoryEntry(
            dim, owner, pos, blockId, clues, observedAtTick, SOURCE_OBSERVED_CLUE, false
        );
        synchronized (this) {
            if (!entries.containsKey(key) && entries.size() >= MAX_ENTRIES) {
                evictOldestLocked();
            }
            entries.put(key, entry);
            knownClusters.put(key, Set.copyOf(cluster));
            revision.incrementAndGet();
        }
        return true;
    }

    public int purgeProtected(AccessPolicy policy) {
        if (policy == null) {
            return 0;
        }
        Set<AccessPolicy.DimensionPos> privateSet = snapshotPrivateChests(policy);
        List<AccessPolicy.ProtectionZone> zones = policy.listZones();
        int removed = 0;
        synchronized (this) {
            Iterator<Map.Entry<MemoryKey, MemoryEntry>> it = entries.entrySet().iterator();
            while (it.hasNext()) {
                Map.Entry<MemoryKey, MemoryEntry> e = it.next();
                MemoryKey key = e.getKey();
                if (isEntryProtected(privateSet, zones, key, knownClusters.get(key))) {
                    it.remove();
                    knownClusters.remove(key);
                    removed++;
                }
            }
            if (removed > 0) {
                revision.incrementAndGet();
            }
        }
        return removed;
    }

    public int removeCluster(@Nullable String dimensionId, @Nullable Collection<BlockPosDto> positions) {
        if (positions == null || positions.isEmpty()) {
            return 0;
        }
        String dim = AccessPolicy.normalizeDimension(dimensionId);
        Set<BlockPosDto> targets = new HashSet<>();
        for (BlockPosDto p : positions) {
            if (p != null) {
                targets.add(p);
            }
        }
        if (targets.isEmpty()) {
            return 0;
        }
        int removed = 0;
        synchronized (this) {
            Iterator<Map.Entry<MemoryKey, MemoryEntry>> it = entries.entrySet().iterator();
            while (it.hasNext()) {
                Map.Entry<MemoryKey, MemoryEntry> e = it.next();
                MemoryKey key = e.getKey();
                if (!dim.equals(key.dimensionId())) {
                    continue;
                }
                boolean match = targets.contains(key.pos());
                if (!match) {
                    Set<BlockPosDto> cluster = knownClusters.get(key);
                    if (cluster != null) {
                        for (BlockPosDto member : cluster) {
                            if (targets.contains(member)) {
                                match = true;
                                break;
                            }
                        }
                    }
                }
                if (match) {
                    it.remove();
                    knownClusters.remove(key);
                    removed++;
                }
            }
            if (removed > 0) {
                revision.incrementAndGet();
            }
        }
        return removed;
    }

    public QueryResult query(
        @Nullable String dimensionId,
        @Nullable String ownerUuid,
        @Nullable String itemFilter,
        int limit
    ) {
        purgeProtected(accessPolicy);
        String dimFilter = (dimensionId == null || dimensionId.isBlank())
            ? null
            : AccessPolicy.normalizeDimension(dimensionId);
        String ownerFilter = (ownerUuid == null || ownerUuid.isBlank()) ? null : ownerUuid.trim();
        String item = (itemFilter == null || itemFilter.isBlank()) ? null : itemFilter.trim();
        int clampedLimit = limit <= 0 ? DEFAULT_QUERY_LIMIT : Math.min(limit, MAX_QUERY_LIMIT);

        List<MemoryEntry> matches = new ArrayList<>();
        synchronized (this) {
            for (MemoryEntry entry : entries.values()) {
                if (dimFilter != null && !dimFilter.equals(entry.dimensionId())) {
                    continue;
                }
                if (ownerFilter != null && !ownerFilter.equals(entry.ownerUuid())) {
                    continue;
                }
                if (item != null && !containsItemClue(entry, item)) {
                    continue;
                }
                matches.add(entry);
            }
        }
        matches.sort(
            Comparator.comparingLong(MemoryEntry::observedAtTick).reversed()
                .thenComparing(MemoryEntry::dimensionId)
                .thenComparing(e -> e.pos().key())
                .thenComparing(MemoryEntry::ownerUuid)
        );
        if (matches.size() > clampedLimit) {
            matches = matches.subList(0, clampedLimit);
        }
        return new QueryResult(false, SOURCE_OBSERVED_CLUE, List.copyOf(matches));
    }

    @Nullable
    public MemoryEntry queryByPos(@Nullable String dimensionId, @Nullable String ownerUuid, BlockPosDto pos) {
        Objects.requireNonNull(pos, "pos");
        purgeProtected(accessPolicy);
        MemoryKey key = new MemoryKey(dimensionId, ownerUuid, pos);
        synchronized (this) {
            return entries.get(key);
        }
    }

    public synchronized void clearAll() {
        entries.clear();
        knownClusters.clear();
        revision.incrementAndGet();
    }

    public synchronized int size() {
        return entries.size();
    }

    public List<CompanionStore.EnvironmentMemoryRecord> exportRecords() {
        purgeProtected(accessPolicy);
        synchronized (this) {
            List<CompanionStore.EnvironmentMemoryRecord> out = new ArrayList<>(entries.size());
            for (MemoryEntry e : entries.values()) {
                out.add(new CompanionStore.EnvironmentMemoryRecord(
                    e.dimensionId(),
                    e.ownerUuid(),
                    e.pos(),
                    e.blockId(),
                    e.itemClues(),
                    e.observedAtTick(),
                    e.source()
                ));
            }
            return List.copyOf(out);
        }
    }

    public void restoreRecords(@Nullable List<CompanionStore.EnvironmentMemoryRecord> records) {
        synchronized (this) {
            entries.clear();
            knownClusters.clear();
            if (records != null) {
                for (CompanionStore.EnvironmentMemoryRecord rec : records) {
                    if (rec == null || rec.pos() == null) {
                        continue;
                    }
                    MemoryKey key = new MemoryKey(rec.dimensionId(), rec.ownerUuid(), rec.pos());
                    MemoryEntry entry = new MemoryEntry(
                        key.dimensionId(),
                        key.ownerUuid(),
                        key.pos(),
                        rec.blockId(),
                        rec.itemClues(),
                        rec.observedAtTick(),
                        rec.source(),
                        false
                    );
                    if (!entries.containsKey(key) && entries.size() >= MAX_ENTRIES) {
                        evictOldestLocked();
                    }
                    entries.put(key, entry);
                    knownClusters.put(key, Set.of(key.pos()));
                }
            }
            revision.incrementAndGet();
        }
        purgeProtected(accessPolicy);
    }

    private void evictOldestLocked() {
        MemoryKey oldestKey = null;
        long oldestTick = Long.MAX_VALUE;
        for (Map.Entry<MemoryKey, MemoryEntry> e : entries.entrySet()) {
            if (e.getValue().observedAtTick() < oldestTick) {
                oldestTick = e.getValue().observedAtTick();
                oldestKey = e.getKey();
            }
        }
        if (oldestKey != null) {
            entries.remove(oldestKey);
            knownClusters.remove(oldestKey);
        }
    }

    private static Set<AccessPolicy.DimensionPos> snapshotPrivateChests(AccessPolicy policy) {
        return new HashSet<>(policy.listPrivateChestsWithDimension());
    }

    private static boolean isEntryProtected(
        Set<AccessPolicy.DimensionPos> privateSet,
        List<AccessPolicy.ProtectionZone> zones,
        MemoryKey key,
        @Nullable Set<BlockPosDto> cluster
    ) {
        if (isPosProtected(privateSet, zones, key.dimensionId(), key.pos())) {
            return true;
        }
        if (cluster != null) {
            for (BlockPosDto member : cluster) {
                if (isPosProtected(privateSet, zones, key.dimensionId(), member)) {
                    return true;
                }
            }
        }
        return false;
    }

    private static boolean isPosProtected(
        Set<AccessPolicy.DimensionPos> privateSet,
        List<AccessPolicy.ProtectionZone> zones,
        String dimensionId,
        BlockPosDto pos
    ) {
        if (privateSet.contains(new AccessPolicy.DimensionPos(dimensionId, pos))) {
            return true;
        }
        for (AccessPolicy.ProtectionZone zone : zones) {
            if (zone.contains(dimensionId, pos)) {
                return true;
            }
        }
        return false;
    }

    private static boolean containsItemClue(MemoryEntry entry, String itemId) {
        for (CompanionStore.ItemClueRecord clue : entry.itemClues()) {
            if (itemId.equals(clue.itemId())) {
                return true;
            }
        }
        return false;
    }

    private static String normalizeOwner(@Nullable String ownerUuid) {
        return ownerUuid == null ? "" : ownerUuid.trim();
    }
}
