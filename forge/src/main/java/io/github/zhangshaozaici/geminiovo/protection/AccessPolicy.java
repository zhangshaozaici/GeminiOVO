package io.github.zhangshaozaici.geminiovo.protection;

import io.github.zhangshaozaici.geminiovo.model.BlockPosDto;
import net.minecraft.core.BlockPos;
import net.minecraft.core.Direction;
import net.minecraft.world.level.Level;
import net.minecraft.world.level.block.ChestBlock;
import net.minecraft.world.level.block.state.BlockState;
import net.minecraft.world.level.block.state.properties.ChestType;

import javax.annotation.Nullable;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CopyOnWriteArrayList;

/**
 * Unified dimension-isolated protection & access policy for chests, double chests, and rectangular zones.
 *
 * Rules:
 * - Ordinary chests default to ALLOWED for observation and task transfer without per-chest approval.
 * - Private chests and zones are scoped by dimensionId (null/blank defaults to minecraft:overworld).
 * - Private chests block BOTH halves of a double chest symmetrically.
 * - Never triggers chunk loading when resolving double chest pairs.
 * - Notifies listeners immediately on mutation so observation caches and active plans invalidate.
 */
public final class AccessPolicy {

    public static final String DEFAULT_DIMENSION = "minecraft:overworld";

    public enum ContainerAccess {
        ALLOWED("allowed"),
        PRIVATE_DENIED("private_denied"),
        ZONE_DENIED("zone_denied"),
        UNLOADED("unloaded");

        private final String wire;
        ContainerAccess(String wire) { this.wire = wire; }
        public String wire() { return wire; }
    }

    public record DimensionPos(String dimensionId, BlockPosDto pos) {
        public DimensionPos {
            dimensionId = normalizeDimension(dimensionId);
        }
    }

    public record ProtectionZone(String name, String dimensionId, BlockPosDto min, BlockPosDto max) {
        public ProtectionZone {
            dimensionId = normalizeDimension(dimensionId);
        }

        public ProtectionZone(String name, BlockPosDto min, BlockPosDto max) {
            this(name, DEFAULT_DIMENSION, min, max);
        }

        public boolean contains(BlockPosDto pos) {
            return contains(DEFAULT_DIMENSION, pos);
        }

        public boolean contains(@Nullable String dimId, BlockPosDto pos) {
            if (!dimensionId.equals(normalizeDimension(dimId))) {
                return false;
            }
            int minX = Math.min(min.x(), max.x());
            int maxX = Math.max(min.x(), max.x());
            int minY = Math.min(min.y(), max.y());
            int maxY = Math.max(min.y(), max.y());
            int minZ = Math.min(min.z(), max.z());
            int maxZ = Math.max(min.z(), max.z());
            return pos.x() >= minX && pos.x() <= maxX
                && pos.y() >= minY && pos.y() <= maxY
                && pos.z() >= minZ && pos.z() <= maxZ;
        }
    }

    private final Set<DimensionPos> privateChests = new LinkedHashSet<>();
    private final Map<String, ProtectionZone> zones = new LinkedHashMap<>();
    private final List<Runnable> changeListeners = new CopyOnWriteArrayList<>();

    public static String normalizeDimension(@Nullable String dimensionId) {
        return (dimensionId == null || dimensionId.isBlank()) ? DEFAULT_DIMENSION : dimensionId.trim();
    }

    public static String dimensionIdOf(@Nullable Level level) {
        return level != null ? level.dimension().location().toString() : DEFAULT_DIMENSION;
    }

    public void addChangeListener(Runnable listener) {
        changeListeners.add(listener);
    }

    private void notifyChanged() {
        for (Runnable listener : changeListeners) {
            listener.run();
        }
    }

    public synchronized void clearAll() {
        privateChests.clear();
        zones.clear();
        notifyChanged();
    }

    public synchronized void loadFrom(Set<BlockPosDto> chests, List<ProtectionZone> loadedZones) {
        privateChests.clear();
        if (chests != null) {
            for (BlockPosDto pos : chests) {
                privateChests.add(new DimensionPos(DEFAULT_DIMENSION, pos));
            }
        }
        zones.clear();
        if (loadedZones != null) {
            for (ProtectionZone z : loadedZones) {
                zones.put(z.name(), z);
            }
        }
        notifyChanged();
    }

    public synchronized void loadFromWithDimension(Set<DimensionPos> chests, List<ProtectionZone> loadedZones) {
        privateChests.clear();
        if (chests != null) {
            privateChests.addAll(chests);
        }
        zones.clear();
        if (loadedZones != null) {
            for (ProtectionZone z : loadedZones) {
                zones.put(z.name(), z);
            }
        }
        notifyChanged();
    }

    public synchronized void setPrivateChest(BlockPosDto pos) {
        setPrivateChest(DEFAULT_DIMENSION, pos);
    }

    public synchronized void setPrivateChest(@Nullable String dimensionId, BlockPosDto pos) {
        privateChests.add(new DimensionPos(dimensionId, pos));
        notifyChanged();
    }

    public synchronized void removePrivateChest(@Nullable Level level, BlockPosDto pos) {
        String dim = dimensionIdOf(level);
        privateChests.remove(new DimensionPos(dim, pos));
        if (level != null) {
            for (BlockPosDto half : resolveChestCluster(level, pos)) {
                privateChests.remove(new DimensionPos(dim, half));
            }
        }
        notifyChanged();
    }

    public synchronized void removePrivateChest(@Nullable String dimensionId, BlockPosDto pos) {
        privateChests.remove(new DimensionPos(dimensionId, pos));
        notifyChanged();
    }

    public synchronized void setZone(String name, BlockPosDto min, BlockPosDto max) {
        setZone(name, DEFAULT_DIMENSION, min, max);
    }

    public synchronized void setZone(String name, @Nullable String dimensionId, BlockPosDto min, BlockPosDto max) {
        zones.put(name, new ProtectionZone(name, dimensionId, min, max));
        notifyChanged();
    }

    public synchronized void removeZone(String name) {
        zones.remove(name);
        notifyChanged();
    }

    public synchronized List<BlockPosDto> listPrivateChests() {
        List<BlockPosDto> out = new ArrayList<>();
        for (DimensionPos dp : privateChests) {
            if (DEFAULT_DIMENSION.equals(dp.dimensionId())) {
                out.add(dp.pos());
            }
        }
        return List.copyOf(out);
    }

    public synchronized List<DimensionPos> listPrivateChestsWithDimension() {
        return List.copyOf(privateChests);
    }

    public synchronized List<ProtectionZone> listZones() {
        return List.copyOf(zones.values());
    }

    /**
     * Resolves a chest and its connected double-chest partner ONLY if the chunks are already loaded.
     * Never causes chunk loading.
     */
    public List<BlockPosDto> resolveChestCluster(@Nullable Level level, BlockPosDto pos) {
        if (level == null) {
            return List.of(pos);
        }
        BlockPos mcPos = pos.toBlockPos();
        if (!level.hasChunkAt(mcPos)) {
            return List.of(pos);
        }
        BlockState state = level.getBlockState(mcPos);
        if (!(state.getBlock() instanceof ChestBlock)) {
            return List.of(pos);
        }
        ChestType type = state.getValue(ChestBlock.TYPE);
        if (type == ChestType.SINGLE) {
            return List.of(pos);
        }
        Direction connectedDir = ChestBlock.getConnectedDirection(state);
        BlockPos partner = mcPos.relative(connectedDir);
        List<BlockPosDto> result = new ArrayList<>(2);
        result.add(pos);
        result.add(BlockPosDto.from(partner));
        return Collections.unmodifiableList(result);
    }

    /**
     * Checks container/facility interaction access.
     * Explicit {@code privateChests} block both halves of a double chest symmetrically.
     * Rectangular {@link ProtectionZone}s guard block modification ({@link #isBlockProtectedForModify})
     * while keeping doors, workstations, and non-private containers usable inside a home zone.
     */
    public synchronized ContainerAccess checkContainerAccess(@Nullable Level level, BlockPosDto pos) {
        if (level != null && !level.hasChunkAt(pos.toBlockPos())) {
            return ContainerAccess.UNLOADED;
        }
        String dim = dimensionIdOf(level);
        List<BlockPosDto> cluster = resolveChestCluster(level, pos);
        for (BlockPosDto member : cluster) {
            if (privateChests.contains(new DimensionPos(dim, member))) {
                return ContainerAccess.PRIVATE_DENIED;
            }
        }
        return ContainerAccess.ALLOWED;
    }

    /**
     * Immutable, lock-free snapshot of modify-protection state for a single normalized dimension.
     * Private chest coordinates are stored sorted via {@link BlockPos#asLong(int, int, int)}
     * (covering standard Minecraft coordinates); zone bounds are stored flat as
     * {@code [minX, maxX, minY, maxY, minZ, maxZ, ...]}.
     */
    public static final class DimensionModifySnapshot {
        private static final long[] EMPTY_LONGS = new long[0];
        private static final int[] EMPTY_INTS = new int[0];
        private static final DimensionModifySnapshot EMPTY = new DimensionModifySnapshot(EMPTY_LONGS, EMPTY_INTS);

        private final long[] privateChestCoords;
        private final int[] zoneBounds;

        private DimensionModifySnapshot(long[] privateChestCoords, int[] zoneBounds) {
            this.privateChestCoords = privateChestCoords;
            this.zoneBounds = zoneBounds;
        }

        public boolean isEmpty() {
            return privateChestCoords.length == 0 && zoneBounds.length == 0;
        }

        public boolean isProtected(int x, int y, int z) {
            if (privateChestCoords.length > 0
                && Arrays.binarySearch(privateChestCoords, BlockPos.asLong(x, y, z)) >= 0) {
                return true;
            }
            for (int i = 0; i < zoneBounds.length; i += 6) {
                if (x >= zoneBounds[i] && x <= zoneBounds[i + 1]
                    && y >= zoneBounds[i + 2] && y <= zoneBounds[i + 3]
                    && z >= zoneBounds[i + 4] && z <= zoneBounds[i + 5]) {
                    return true;
                }
            }
            return false;
        }
    }

    public synchronized DimensionModifySnapshot snapshotModifyForDimension(@Nullable String dimensionId) {
        String dim = normalizeDimension(dimensionId);
        int chestCount = 0;
        for (DimensionPos dp : privateChests) {
            if (dim.equals(dp.dimensionId())) {
                chestCount++;
            }
        }
        int zoneCount = 0;
        for (ProtectionZone zone : zones.values()) {
            if (dim.equals(zone.dimensionId())) {
                zoneCount++;
            }
        }
        if (chestCount == 0 && zoneCount == 0) {
            return DimensionModifySnapshot.EMPTY;
        }

        long[] packedChests;
        if (chestCount == 0) {
            packedChests = DimensionModifySnapshot.EMPTY_LONGS;
        } else {
            packedChests = new long[chestCount];
            int ci = 0;
            for (DimensionPos dp : privateChests) {
                if (dim.equals(dp.dimensionId())) {
                    BlockPosDto p = dp.pos();
                    packedChests[ci++] = BlockPos.asLong(p.x(), p.y(), p.z());
                }
            }
            if (packedChests.length > 1) {
                Arrays.sort(packedChests);
            }
        }

        int[] bounds;
        if (zoneCount == 0) {
            bounds = DimensionModifySnapshot.EMPTY_INTS;
        } else {
            bounds = new int[zoneCount * 6];
            int zi = 0;
            for (ProtectionZone zone : zones.values()) {
                if (dim.equals(zone.dimensionId())) {
                    bounds[zi++] = Math.min(zone.min().x(), zone.max().x());
                    bounds[zi++] = Math.max(zone.min().x(), zone.max().x());
                    bounds[zi++] = Math.min(zone.min().y(), zone.max().y());
                    bounds[zi++] = Math.max(zone.min().y(), zone.max().y());
                    bounds[zi++] = Math.min(zone.min().z(), zone.max().z());
                    bounds[zi++] = Math.max(zone.min().z(), zone.max().z());
                }
            }
        }
        return new DimensionModifySnapshot(packedChests, bounds);
    }

    public synchronized boolean isBlockProtectedForModify(BlockPosDto pos) {
        return isBlockProtectedForModify(DEFAULT_DIMENSION, pos);
    }

    public synchronized boolean isBlockProtectedForModify(@Nullable Level level, BlockPosDto pos) {
        return isBlockProtectedForModify(dimensionIdOf(level), pos);
    }

    public synchronized boolean isBlockProtectedForModify(@Nullable String dimensionId, BlockPosDto pos) {
        String dim = normalizeDimension(dimensionId);
        if (privateChests.contains(new DimensionPos(dim, pos))) {
            return true;
        }
        for (ProtectionZone zone : zones.values()) {
            if (zone.contains(dim, pos)) {
                return true;
            }
        }
        return false;
    }
}
