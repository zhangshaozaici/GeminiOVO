package io.github.zhangshaozaici.geminiovo.navigation;

import io.github.zhangshaozaici.geminiovo.interaction.TargetReachPolicy;
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto;
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy;
import it.unimi.dsi.fastutil.longs.Long2ObjectOpenHashMap;
import net.minecraft.core.BlockPos;
import net.minecraft.core.Direction;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.tags.BlockTags;
import net.minecraft.tags.FluidTags;
import net.minecraft.world.entity.player.Player;
import net.minecraft.world.level.BlockGetter;
import net.minecraft.world.level.ClipContext;
import net.minecraft.world.level.block.BaseFireBlock;
import net.minecraft.world.level.block.Blocks;
import net.minecraft.world.level.block.CactusBlock;
import net.minecraft.world.level.block.CampfireBlock;
import net.minecraft.world.level.block.DoorBlock;
import net.minecraft.world.level.block.FenceGateBlock;
import net.minecraft.world.level.block.HoneyBlock;
import net.minecraft.world.level.block.LadderBlock;
import net.minecraft.world.level.block.MagmaBlock;
import net.minecraft.world.level.block.PowderSnowBlock;
import net.minecraft.world.level.block.SlabBlock;
import net.minecraft.world.level.block.StairBlock;
import net.minecraft.world.level.block.SweetBerryBushBlock;
import net.minecraft.world.level.block.VineBlock;
import net.minecraft.world.level.block.WebBlock;
import net.minecraft.world.level.block.WitherRoseBlock;
import net.minecraft.world.level.block.state.BlockState;
import net.minecraft.world.level.block.state.properties.Half;
import net.minecraft.world.level.block.state.properties.SlabType;
import net.minecraft.world.level.chunk.LevelChunk;
import net.minecraft.world.level.material.FluidState;
import net.minecraft.world.level.material.Fluids;
import net.minecraft.world.level.pathfinder.BlockPathTypes;
import net.minecraft.world.phys.AABB;
import net.minecraft.world.phys.Vec3;
import net.minecraft.world.phys.shapes.Shapes;
import net.minecraft.world.phys.shapes.VoxelShape;

import javax.annotation.Nullable;
import java.util.Arrays;
import java.util.List;
import java.util.Map;

/**
 * Bounded, immutable local terrain snapshot stored in flat primitive byte arrays.
 * Copied strictly from already-loaded chunks — never triggers chunk loading.
 */
public final class TerrainSnapshot {
    public enum CellKind {
        PASSABLE,
        SOLID,
        HAZARD,
        UNLOADED,
        SLAB_BOTTOM,
        STAIRS,
        DOOR_CLOSED_OPENABLE,
        DOOR_OPEN,
        LADDER,
        WATER,
        WATER_FLOWING
    }

    public static boolean isWaterKind(@Nullable CellKind kind) {
        return kind == CellKind.WATER || kind == CellKind.WATER_FLOWING;
    }

    public enum HazardKind {
        NONE,
        LAVA,
        FIRE,
        MAGMA,
        CACTUS,
        SWEET_BERRY_BUSH,
        DEEP_VOID,
        OTHER
    }

    public static final int DEEP_VOID_DROP = 4;

    private static final CellKind[] KINDS = CellKind.values();
    private static final HazardKind[] HAZARDS = HazardKind.values();
    private static final int MAX_SPAN = 64;
    private static final int LONG_RANGE_ANCHOR_DIST = 48;
    private static final int MAX_HEIGHT_SIXTEENTHS = 32;
    private static final byte FLAG_PROTECTED = 1;
    private static final byte FLAG_UNBREAKABLE = 1 << 1;
    private static final byte FLAG_CLEARABLE = 1 << 2;
    private static final byte FLAG_HAS_OUTLINE = 1 << 3;
    private static final int HAZARD_SHIFT = 4;
    private static final int HAZARD_MASK = 0x07;
    private static final byte FLAG_SLOW = (byte) 0x80;
    private static final int MAX_DDA_STEPS = 128;
    private static final List<AABB> FULL_UNIT_BOX = List.of(new AABB(0.0, 0.0, 0.0, 1.0, 1.0, 1.0));
    private static final int[][] CARDINAL = {
        {1, 0}, {-1, 0}, {0, 1}, {0, -1}
    };

    private final int minX, maxX, minY, maxY, minZ, maxZ;
    private final int sizeY, sizeZ;
    private final byte[] cells;
    private final byte[] surfaceHeightSixteenths;
    private final byte[] flags;
    private final long[] replaceableBits;
    @Nullable private float[] destroyProgress;
    @Nullable private Long2ObjectOpenHashMap<List<AABB>> outlineBoxOverrides;

    // Sorted local edits share the capture. The low bit distinguishes a support (1) from air (0).
    private final int[] edits;

    private TerrainSnapshot(TerrainSnapshot base, int[] edits) {
        this.minX = base.minX;
        this.maxX = base.maxX;
        this.minY = base.minY;
        this.maxY = base.maxY;
        this.minZ = base.minZ;
        this.maxZ = base.maxZ;
        this.sizeY = base.sizeY;
        this.sizeZ = base.sizeZ;
        this.cells = base.cells;
        this.flags = base.flags;
        this.destroyProgress = base.destroyProgress;
        this.surfaceHeightSixteenths = base.surfaceHeightSixteenths;
        this.replaceableBits = base.replaceableBits;
        this.outlineBoxOverrides = base.outlineBoxOverrides;
        this.edits = edits;
    }

    int[] predictedEdits() {
        return edits;
    }

    int localIndex(long pos) {
        return index(BlockPos.getX(pos), BlockPos.getY(pos), BlockPos.getZ(pos));
    }

    TerrainSnapshot withSupport(int x, int y, int z) {
        int key = index(x, y, z) << 1;
        int prior = Arrays.binarySearch(edits, key);
        int[] next = Arrays.copyOf(edits, prior >= 0 ? edits.length : edits.length + 1);
        next[prior >= 0 ? prior : edits.length] = key | 1;
        Arrays.sort(next);
        return new TerrainSnapshot(this, next);
    }

    TerrainSnapshot withClearedColumn(int x, int y, int z, int count) {
        int[] next = Arrays.copyOf(edits, edits.length + count);
        int i = edits.length;
        for (int by = y; by <= y + 1; by++) {
            if (!isPassableBody(x, by, z)) next[i++] = index(x, by, z) << 1;
        }
        Arrays.sort(next);
        return new TerrainSnapshot(this, next);
    }

    private boolean added(int idx) {
        return edits.length != 0 && Arrays.binarySearch(edits, (idx << 1) | 1) >= 0;
    }

    private boolean cleared(int idx) {
        return edits.length != 0 && Arrays.binarySearch(edits, idx << 1) >= 0;
    }

    private TerrainSnapshot(int minX, int maxX, int minY, int maxY, int minZ, int maxZ) {
        if (maxX < minX || maxY < minY || maxZ < minZ) {
            throw new IllegalArgumentException("Invalid TerrainSnapshot bounds");
        }
        if ((maxX - minX) > MAX_SPAN || (maxY - minY) > MAX_SPAN || (maxZ - minZ) > MAX_SPAN) {
            throw new IllegalArgumentException("TerrainSnapshot span exceeds cap of " + MAX_SPAN);
        }
        this.minX = minX;
        this.maxX = maxX;
        this.minY = minY;
        this.maxY = maxY;
        this.minZ = minZ;
        this.maxZ = maxZ;
        int sizeX = maxX - minX + 1;
        this.sizeY = maxY - minY + 1;
        this.sizeZ = maxZ - minZ + 1;
        int volume = sizeX * sizeZ * sizeY;
        this.edits = new int[0];
        this.cells = new byte[volume];
        this.surfaceHeightSixteenths = new byte[volume];
        this.flags = new byte[volume];
        this.replaceableBits = new long[(volume + 63) >>> 6];
        Arrays.fill(this.cells, (byte) CellKind.UNLOADED.ordinal());
    }

    /**
     * Creates a pure-value snapshot initialized to UNLOADED for unit testing without a ServerLevel.
     */
    public static TerrainSnapshot forTesting(int minX, int maxX, int minY, int maxY, int minZ, int maxZ) {
        return new TerrainSnapshot(minX, maxX, minY, maxY, minZ, maxZ);
    }

    public TerrainSnapshot setCell(int x, int y, int z, CellKind kind) {
        return setCell(x, y, z, kind, defaultHeightSixteenths(kind));
    }

    public TerrainSnapshot setCell(int x, int y, int z, CellKind kind, int heightSixteenths) {
        if (!inBounds(x, y, z)) {
            return this;
        }
        int idx = index(x, y, z);
        cells[idx] = (byte) kind.ordinal();
        surfaceHeightSixteenths[idx] = (byte) Math.max(0, Math.min(MAX_HEIGHT_SIXTEENTHS, heightSixteenths));
        byte f = 0;
        if (kind == CellKind.SOLID) {
            f = FLAG_CLEARABLE;
        } else if (kind == CellKind.HAZARD) {
            f = (byte) (HazardKind.OTHER.ordinal() << HAZARD_SHIFT);
        }
        flags[idx] = f;
        setBit(replaceableBits, idx, kind == CellKind.PASSABLE || isWaterKind(kind));
        if (outlineBoxOverrides != null) {
            outlineBoxOverrides.remove(BlockPos.asLong(x, y, z));
        }
        return this;
    }

    public TerrainSnapshot setOutlineOpaque(int x, int y, int z, boolean hasOutline) {
        if (!inBounds(x, y, z)) {
            return this;
        }
        int idx = index(x, y, z);
        if (hasOutline) {
            flags[idx] = (byte) (flags[idx] | FLAG_HAS_OUTLINE);
        } else {
            flags[idx] = (byte) (flags[idx] & ~FLAG_HAS_OUTLINE);
            if (outlineBoxOverrides != null) {
                outlineBoxOverrides.remove(BlockPos.asLong(x, y, z));
            }
        }
        return this;
    }

    public TerrainSnapshot setOutlineBoxes(int x, int y, int z, List<AABB> localBoxes) {
        if (!inBounds(x, y, z)) {
            return this;
        }
        if (localBoxes == null || localBoxes.isEmpty()) {
            return setOutlineOpaque(x, y, z, false);
        }
        int idx = index(x, y, z);
        flags[idx] = (byte) (flags[idx] | FLAG_HAS_OUTLINE);
        putOutlineOverride(x, y, z, List.copyOf(localBoxes));
        return this;
    }

    private void putOutlineOverride(int x, int y, int z, List<AABB> boxes) {
        if (boxes.size() == 1 && isFullUnitBox(boxes.get(0))) {
            if (outlineBoxOverrides != null) {
                outlineBoxOverrides.remove(BlockPos.asLong(x, y, z));
            }
            return;
        }
        if (outlineBoxOverrides == null) {
            outlineBoxOverrides = new Long2ObjectOpenHashMap<>();
        }
        outlineBoxOverrides.put(BlockPos.asLong(x, y, z), boxes);
    }

    private static boolean isFullUnitBox(AABB b) {
        return Math.abs(b.minX) < 1e-6 && Math.abs(b.minY) < 1e-6 && Math.abs(b.minZ) < 1e-6
            && Math.abs(b.maxX - 1.0) < 1e-6 && Math.abs(b.maxY - 1.0) < 1e-6 && Math.abs(b.maxZ - 1.0) < 1e-6;
    }

    public TerrainSnapshot setHazard(int x, int y, int z, HazardKind hazardKind) {
        if (!inBounds(x, y, z)) {
            return this;
        }
        HazardKind hk = hazardKind == null ? HazardKind.NONE : hazardKind;
        if (hk == HazardKind.NONE) {
            return setCell(x, y, z, CellKind.PASSABLE);
        }
        if (hk == HazardKind.DEEP_VOID) {
            int idx = index(x, y, z);
            cells[idx] = (byte) CellKind.PASSABLE.ordinal();
            surfaceHeightSixteenths[idx] = 0;
            flags[idx] = (byte) (hk.ordinal() << HAZARD_SHIFT);
            setBit(replaceableBits, idx, false);
            return this;
        }
        int idx = index(x, y, z);
        cells[idx] = (byte) CellKind.HAZARD.ordinal();
        surfaceHeightSixteenths[idx] = 0;
        flags[idx] = (byte) (hk.ordinal() << HAZARD_SHIFT);
        setBit(replaceableBits, idx, false);
        return this;
    }

    public TerrainSnapshot setProtected(int x, int y, int z, boolean isProtected) {
        if (!inBounds(x, y, z)) {
            return this;
        }
        int idx = index(x, y, z);
        byte f = flags[idx];
        if (isProtected) {
            f = (byte) ((f | FLAG_PROTECTED) & ~FLAG_CLEARABLE);
        } else {
            f = (byte) (f & ~FLAG_PROTECTED);
        }
        flags[idx] = f;
        return this;
    }

    public TerrainSnapshot setReplaceable(int x, int y, int z, boolean replaceable) {
        if (!inBounds(x, y, z)) {
            return this;
        }
        int idx = index(x, y, z);
        CellKind kind = KINDS[cells[idx] & 0xFF];
        setBit(replaceableBits, idx, replaceable && (kind == CellKind.PASSABLE || isWaterKind(kind)));
        return this;
    }

    public TerrainSnapshot setUnbreakable(int x, int y, int z, boolean unbreakable) {
        if (!inBounds(x, y, z)) {
            return this;
        }
        int idx = index(x, y, z);
        byte f = flags[idx];
        if (unbreakable) {
            f = (byte) ((f | FLAG_UNBREAKABLE) & ~FLAG_CLEARABLE);
        } else {
            f = (byte) (f & ~FLAG_UNBREAKABLE);
        }
        flags[idx] = f;
        return this;
    }

    // Captured with the same Forge player, block and position as breakBlockTick.
    // Ordinary walking never allocates this array or calls the mining hooks.
    TerrainSnapshot setDestroyProgress(int x, int y, int z, float progress) {
        if (destroyProgress == null) destroyProgress = new float[cells.length];
        destroyProgress[index(x, y, z)] = progress;
        return this;
    }

    float destroyProgress(int x, int y, int z) {
        return destroyProgress == null ? 0 : destroyProgress[index(x, y, z)];
    }

    public TerrainSnapshot setClearable(int x, int y, int z, boolean clearable) {
        if (!inBounds(x, y, z)) {
            return this;
        }
        int idx = index(x, y, z);
        byte f = flags[idx];
        if (clearable && (f & (FLAG_PROTECTED | FLAG_UNBREAKABLE)) == 0 && KINDS[cells[idx] & 0xFF] == CellKind.SOLID) {
            f = (byte) (f | FLAG_CLEARABLE);
        } else if (!clearable) {
            f = (byte) (f & ~FLAG_CLEARABLE);
        }
        flags[idx] = f;
        return this;
    }

    public TerrainSnapshot fill(int x0, int x1, int y0, int y1, int z0, int z1, CellKind kind) {
        int h = defaultHeightSixteenths(kind);
        int bx0 = Math.max(minX, Math.min(x0, x1));
        int bx1 = Math.min(maxX, Math.max(x0, x1));
        int by0 = Math.max(minY, Math.min(y0, y1));
        int by1 = Math.min(maxY, Math.max(y0, y1));
        int bz0 = Math.max(minZ, Math.min(z0, z1));
        int bz1 = Math.min(maxZ, Math.max(z0, z1));
        byte ordinal = (byte) kind.ordinal();
        byte height = (byte) h;
        byte f = kind == CellKind.SOLID
            ? FLAG_CLEARABLE
            : (kind == CellKind.HAZARD ? (byte) (HazardKind.OTHER.ordinal() << HAZARD_SHIFT) : 0);
        for (int x = bx0; x <= bx1; x++) {
            for (int z = bz0; z <= bz1; z++) {
                int base = ((x - minX) * sizeZ + (z - minZ)) * sizeY;
                for (int y = by0; y <= by1; y++) {
                    int idx = base + (y - minY);
                    cells[idx] = ordinal;
                    surfaceHeightSixteenths[idx] = height;
                    flags[idx] = f;
                    setBit(replaceableBits, idx, kind == CellKind.PASSABLE || isWaterKind(kind));
                    if (outlineBoxOverrides != null) {
                        outlineBoxOverrides.remove(BlockPos.asLong(x, y, z));
                    }
                }
            }
        }
        return this;
    }

    public static TerrainSnapshot capture(ServerLevel level, BlockPosDto start, BlockPosDto target, int margin) {
        return capture(level, start, target, margin, null);
    }

    /**
     * Computes snapshot bounds [minX, maxX, minY, maxY, minZ, maxZ], anchoring around start
     * when distance exceeds LONG_RANGE_ANCHOR_DIST or span exceeds MAX_SPAN so long-range routes
     * always keep the companion inside the snapshot for frontier segmentation.
     */
    public static int[] computeCaptureBounds(
        int sx, int sy, int sz,
        int tx, int ty, int tz,
        int margin, int minBuild, int maxBuildInclusive
    ) {
        int m = Math.max(4, Math.min(margin, 14));
        int minY = Math.max(minBuild, Math.min(maxBuildInclusive, Math.min(sy, ty) - 8));
        int maxY = Math.max(minY, Math.min(maxBuildInclusive, Math.max(sy, ty) + 10));
        if ((maxY - minY) > MAX_SPAN) {
            minY = Math.max(minBuild, Math.min(maxBuildInclusive, sy - (MAX_SPAN / 2)));
            maxY = Math.max(minY, Math.min(maxBuildInclusive, sy + (MAX_SPAN / 2)));
        }

        double dist = Math.sqrt(
            (double) (tx - sx) * (tx - sx) + (double) (ty - sy) * (ty - sy) + (double) (tz - sz) * (tz - sz)
        );
        int minX, maxX, minZ, maxZ;
        if (dist > LONG_RANGE_ANCHOR_DIST) {
            minX = sx - (MAX_SPAN / 2);
            maxX = sx + (MAX_SPAN / 2);
            minZ = sz - (MAX_SPAN / 2);
            maxZ = sz + (MAX_SPAN / 2);
        } else {
            minX = Math.min(sx, tx) - m;
            maxX = Math.max(sx, tx) + m;
            minZ = Math.min(sz, tz) - m;
            maxZ = Math.max(sz, tz) + m;
            if ((maxX - minX) > MAX_SPAN) {
                minX = sx - (MAX_SPAN / 2);
                maxX = sx + (MAX_SPAN / 2);
            }
            if ((maxZ - minZ) > MAX_SPAN) {
                minZ = sz - (MAX_SPAN / 2);
                maxZ = sz + (MAX_SPAN / 2);
            }
        }
        return new int[]{minX, maxX, minY, maxY, minZ, maxZ};
    }

    /**
     * Projects a long-range goal onto the furthest loaded frontier cell inside snap along start -> target.
     */
    public static BlockPosDto computeFrontierTarget(BlockPosDto start, BlockPosDto target, TerrainSnapshot snap) {
        int innerMinX = snap.minX + 2;
        int innerMaxX = snap.maxX - 2;
        int innerMinZ = snap.minZ + 2;
        int innerMaxZ = snap.maxZ - 2;
        int innerMinY = snap.minY + 1;
        int innerMaxY = snap.maxY - 1;
        double dx = target.x() - start.x();
        double dy = target.y() - start.y();
        double dz = target.z() - start.z();
        double maxT = 1.0;
        if (dx > 0) maxT = Math.min(maxT, (innerMaxX - start.x()) / dx);
        else if (dx < 0) maxT = Math.min(maxT, (innerMinX - start.x()) / dx);
        if (dz > 0) maxT = Math.min(maxT, (innerMaxZ - start.z()) / dz);
        else if (dz < 0) maxT = Math.min(maxT, (innerMinZ - start.z()) / dz);
        maxT = Math.max(0.0, maxT);

        int fx = Math.max(innerMinX, Math.min(innerMaxX, (int) Math.round(start.x() + dx * maxT)));
        int fz = Math.max(innerMinZ, Math.min(innerMaxZ, (int) Math.round(start.z() + dz * maxT)));
        int fy = Math.max(innerMinY, Math.min(innerMaxY, (int) Math.round(start.y() + dy * maxT)));
        if (snap.isStandable(fx, fy, fz)) {
            return new BlockPosDto(fx, fy, fz);
        }
        for (int off = 1; off <= 8; off++) {
            if (fy + off <= innerMaxY && snap.isStandable(fx, fy + off, fz)) {
                return new BlockPosDto(fx, fy + off, fz);
            }
            if (fy - off >= innerMinY && snap.isStandable(fx, fy - off, fz)) {
                return new BlockPosDto(fx, fy - off, fz);
            }
        }
        return new BlockPosDto(fx, fy, fz);
    }

    public static TerrainSnapshot capture(
        ServerLevel level,
        BlockPosDto start,
        BlockPosDto target,
        int margin,
        @Nullable AccessPolicy accessPolicy
    ) {
        return capture(level, start, target, margin, accessPolicy, null);
    }

    static TerrainSnapshot capture(ServerLevel level, BlockPosDto start, BlockPosDto target,
                                   int margin, @Nullable AccessPolicy accessPolicy, @Nullable Player miner) {
        int[] bounds = computeCaptureBounds(
            start.x(), start.y(), start.z(),
            target.x(), target.y(), target.z(),
            margin, level.getMinBuildHeight(), level.getMaxBuildHeight() - 1
        );
        return captureBounds(level, bounds, accessPolicy, miner);
    }

    static boolean impossibleExactWalk(ServerLevel level, BlockPosDto start, BlockPosDto target, int margin) {
        int x = target.x(), y = target.y(), z = target.z();
        int[] b = computeCaptureBounds(start.x(), start.y(), start.z(), x, y, z, margin,
            level.getMinBuildHeight(), level.getMaxBuildHeight() - 1);
        // Outside the current segment the frontier, rather than the final cell, is the immediate goal.
        if (x < b[0] || x > b[1] || y < b[2] || y > b[3] || z < b[4] || z > b[5]) return false;
        int[] column = {x, x, Math.max(y - 2, b[2]), Math.min(y + 2, b[3]), z, z};
        return !PathSearch.canEndWalk(captureBounds(level, column, null, null), x, y, z);
    }

    private static TerrainSnapshot captureBounds(ServerLevel level, int[] bounds, @Nullable AccessPolicy accessPolicy,
                                                 @Nullable Player miner) {
        int minX = bounds[0], maxX = bounds[1];
        int minY = bounds[2], maxY = bounds[3];
        int minZ = bounds[4], maxZ = bounds[5];

        TerrainSnapshot snap = new TerrainSnapshot(minX, maxX, minY, maxY, minZ, maxZ);
        BlockPos.MutableBlockPos cursor = new BlockPos.MutableBlockPos();
        String dimId = accessPolicy != null ? AccessPolicy.dimensionIdOf(level) : null;
        AccessPolicy.DimensionModifySnapshot modSnap = accessPolicy != null
            ? accessPolicy.snapshotModifyForDimension(dimId)
            : null;

        int minCx = minX >> 4;
        int maxCx = maxX >> 4;
        int minCz = minZ >> 4;
        int maxCz = maxZ >> 4;

        for (int cx = minCx; cx <= maxCx; cx++) {
            for (int cz = minCz; cz <= maxCz; cz++) {
                if (!level.getChunkSource().hasChunk(cx, cz)) {
                    continue;
                }
                LevelChunk chunk = level.getChunkSource().getChunkNow(cx, cz);
                if (chunk == null) continue;

                int x0 = Math.max(minX, cx << 4);
                int x1 = Math.min(maxX, (cx << 4) + 15);
                int z0 = Math.max(minZ, cz << 4);
                int z1 = Math.min(maxZ, (cz << 4) + 15);

                boolean unprotected = modSnap == null || modSnap.isEmpty();
                for (int x = x0; x <= x1; x++) {
                    for (int z = z0; z <= z1; z++) {
                        int base = ((x - minX) * snap.sizeZ + (z - minZ)) * snap.sizeY;
                        for (int y = minY; y <= maxY; y++) {
                            // LevelChunk returns empty space for an all-air section. Preserve protection flags.
                            if ((y == minY || (y & 15) == 0)
                                && chunk.getSection(chunk.getSectionIndex(y)).hasOnlyAir()) {
                                int end = Math.min(maxY, y | 15);
                                for (; y <= end; y++) {
                                    int i = base + (y - minY);
                                    snap.cells[i] = (byte) CellKind.PASSABLE.ordinal();
                                    if (!unprotected && modSnap.isProtected(x, y, z)) snap.flags[i] = FLAG_PROTECTED;
                                    setBit(snap.replaceableBits, i, true);
                                }
                                y--;
                                continue;
                            }
                            cursor.set(x, y, z);
                            BlockState st = chunk.getBlockState(cursor);
                            int packed = classifyPacked(level, cursor, st);
                            int idx = base + (y - minY);
                            CellKind kind = KINDS[packed & 0xFF];
                            snap.cells[idx] = (byte) (packed & 0xFF);
                            snap.surfaceHeightSixteenths[idx] = (byte) ((packed >>> 8) & 0xFF);
                            int hazardOrd = (packed >>> 16) & HAZARD_MASK;
                            byte f = (byte) (hazardOrd << HAZARD_SHIFT);
                            if ((packed & (1 << 19)) != 0) {
                                f |= FLAG_SLOW;
                            }
                            if (modSnap != null && modSnap.isProtected(x, y, z)) {
                                f |= FLAG_PROTECTED;
                            } else if (kind == CellKind.SOLID) {
                                float destroySpeed = st.getDestroySpeed(level, cursor);
                                if (destroySpeed < 0.0F) {
                                    f |= FLAG_UNBREAKABLE;
                                } else if (chunk.getBlockEntity(cursor) == null
                                    && !(st.getBlock() instanceof DoorBlock)
                                    && !(st.getBlock() instanceof FenceGateBlock)) {
                                    float speed = miner == null ? 1.0F : st.getDestroyProgress(miner, level, cursor);
                                    if (speed > 0) {
                                        f |= FLAG_CLEARABLE;
                                        if (miner != null) snap.setDestroyProgress(x, y, z, speed);
                                    }
                                }
                            }
                            if (kind == CellKind.WATER_FLOWING) {
                                VoxelShape surface = st.getFluidState().getShape(level, cursor);
                                if (!surface.isEmpty() && surface != Shapes.block()) {
                                    snap.putOutlineOverride(x, y, z, List.copyOf(surface.toAabbs()));
                                }
                            } else if (!st.isAir() && kind != CellKind.WATER) {
                                VoxelShape outline = st.getShape(level, cursor);
                                if (!outline.isEmpty()) {
                                    f |= FLAG_HAS_OUTLINE;
                                    if (outline != Shapes.block()) {
                                        snap.putOutlineOverride(x, y, z, List.copyOf(outline.toAabbs()));
                                    }
                                }
                            }
                            snap.flags[idx] = f;
                            if ((kind == CellKind.PASSABLE || isWaterKind(kind)) && st.canBeReplaced()) {
                                setBit(snap.replaceableBits, idx, true);
                            }
                        }
                    }
                }
            }
        }
        return snap;
    }

    public static HazardKind classifyHazard(@Nullable BlockState st) {
        return classifyHazard(null, null, st);
    }

    public static HazardKind classifyHazard(@Nullable BlockGetter level, @Nullable BlockPos pos, @Nullable BlockState st) {
        if (st == null) {
            return HazardKind.OTHER;
        }
        if (st.getFluidState().is(FluidTags.LAVA)
            || st.is(Blocks.LAVA)
            || st.getFluidState().is(Fluids.LAVA)
            || st.getFluidState().is(Fluids.FLOWING_LAVA)) {
            return HazardKind.LAVA;
        }
        if (st.is(BlockTags.FIRE) || st.getBlock() instanceof BaseFireBlock) {
            return HazardKind.FIRE;
        }
        if (st.is(BlockTags.CAMPFIRES) || st.getBlock() instanceof CampfireBlock) {
            return (!st.hasProperty(CampfireBlock.LIT) || st.getValue(CampfireBlock.LIT))
                ? HazardKind.FIRE
                : HazardKind.NONE;
        }
        if (level != null && pos != null) {
            BlockPathTypes pt = st.getBlockPathType(level, pos, null);
            if (pt == BlockPathTypes.LAVA) return HazardKind.LAVA;
            if (pt == BlockPathTypes.DAMAGE_FIRE || pt == BlockPathTypes.DANGER_FIRE) return HazardKind.FIRE;
            if (pt == BlockPathTypes.POWDER_SNOW || pt == BlockPathTypes.DANGER_POWDER_SNOW
                || pt == BlockPathTypes.DAMAGE_OTHER || pt == BlockPathTypes.DANGER_OTHER
                || pt == BlockPathTypes.DAMAGE_CAUTIOUS) {
                return HazardKind.OTHER;
            }
        }
        if (st.getBlock() instanceof MagmaBlock) {
            return HazardKind.MAGMA;
        }
        if (st.getBlock() instanceof CactusBlock) {
            return HazardKind.CACTUS;
        }
        if (st.getBlock() instanceof SweetBerryBushBlock) {
            return HazardKind.SWEET_BERRY_BUSH;
        }
        if (st.getBlock() instanceof WitherRoseBlock || st.getBlock() instanceof PowderSnowBlock) {
            return HazardKind.OTHER;
        }
        return HazardKind.NONE;
    }

    public static boolean classifySlow(@Nullable BlockGetter level, @Nullable BlockPos pos, @Nullable BlockState st) {
        if (st == null) {
            return false;
        }
        if (level != null && pos != null) {
            BlockPathTypes pt = st.getBlockPathType(level, pos, null);
            if (pt == BlockPathTypes.STICKY_HONEY || pt == BlockPathTypes.POWDER_SNOW) {
                return true;
            }
        }
        return st.getBlock() instanceof WebBlock
            || st.getBlock() instanceof HoneyBlock
            || st.is(BlockTags.SOUL_SPEED_BLOCKS);
    }

    public static int heightSixteenthsFromMaxY(double shapeMaxY) {
        if (Double.isNaN(shapeMaxY) || shapeMaxY <= 0.0) {
            return 0;
        }
        return Math.max(1, Math.min(MAX_HEIGHT_SIXTEENTHS, (int) Math.round(shapeMaxY * 16.0)));
    }

    public static boolean isHazardBlock(@Nullable BlockState st) {
        return classifyHazard(st) != HazardKind.NONE;
    }

    /**
     * Packs CellKind ordinal in bits 0..7, surface height in 1/16ths in bits 8..15,
     * HazardKind ordinal in bits 16..18, and slow-block flag in bit 19.
     */
    private static int classifyPacked(ServerLevel level, BlockPos pos, BlockState st) {
        HazardKind hk = classifyHazard(level, pos, st);
        if (hk != HazardKind.NONE) {
            return CellKind.HAZARD.ordinal() | (hk.ordinal() << 16);
        }
        int slowBit = classifySlow(level, pos, st) ? (1 << 19) : 0;
        FluidState fluidState = st.getFluidState();
        boolean hasWaterFluid = fluidState.is(FluidTags.WATER)
            || fluidState.is(Fluids.WATER) || fluidState.is(Fluids.FLOWING_WATER);
        if (hasWaterFluid && st.getCollisionShape(level, pos).isEmpty()) {
            CellKind waterKind = fluidState.isSource() ? CellKind.WATER : CellKind.WATER_FLOWING;
            return waterKind.ordinal() | slowBit;
        }
        if (st.getBlock() instanceof LadderBlock || st.getBlock() instanceof VineBlock
            || st.is(BlockTags.CLIMBABLE) || st.isLadder(level, pos, null)) {
            return CellKind.LADDER.ordinal() | slowBit;
        }
        if (st.getBlock() instanceof DoorBlock door) {
            if (st.getValue(DoorBlock.OPEN)) {
                return CellKind.DOOR_OPEN.ordinal() | slowBit;
            }
            if (door.type().canOpenByHand()) {
                return CellKind.DOOR_CLOSED_OPENABLE.ordinal() | slowBit;
            }
            return packCell(CellKind.SOLID, 16) | slowBit;
        }
        if (st.getBlock() instanceof FenceGateBlock) {
            return (st.getValue(FenceGateBlock.OPEN)
                ? CellKind.DOOR_OPEN.ordinal()
                : CellKind.DOOR_CLOSED_OPENABLE.ordinal()) | slowBit;
        }
        if (st.getBlock() instanceof SlabBlock && st.getValue(SlabBlock.TYPE) == SlabType.BOTTOM) {
            return packCell(CellKind.SLAB_BOTTOM, 8) | slowBit;
        }
        if (st.getBlock() instanceof StairBlock && st.getValue(StairBlock.HALF) == Half.BOTTOM) {
            return packCell(CellKind.STAIRS, 12) | slowBit;
        }
        VoxelShape shape = st.getCollisionShape(level, pos);
        if (shape.isEmpty()) {
            return CellKind.PASSABLE.ordinal() | slowBit;
        }
        double shapeMaxY = shape.max(Direction.Axis.Y);
        int sixteenths = heightSixteenthsFromMaxY(shapeMaxY);
        if (shapeMaxY <= 0.5625) {
            return packCell(CellKind.SLAB_BOTTOM, sixteenths) | slowBit;
        }
        return packCell(CellKind.SOLID, sixteenths) | slowBit;
    }

    private static int packCell(CellKind kind, int heightSixteenths) {
        return kind.ordinal() | (heightSixteenths << 8);
    }

    private static int defaultHeightSixteenths(CellKind kind) {
        return switch (kind) {
            case SOLID -> 16;
            case SLAB_BOTTOM -> 8;
            case STAIRS -> 12;
            default -> 0;
        };
    }

    public boolean isInBounds(int x, int y, int z) {
        return inBounds(x, y, z);
    }

    public boolean isSlow(int x, int y, int z) {
        if (!inBounds(x, y, z)) {
            return false;
        }
        int idx = index(x, y, z);
        return (flags[idx] & FLAG_SLOW) != 0 && !cleared(idx) && !added(idx);
    }

    private boolean inBounds(int x, int y, int z) {
        return x >= minX && x <= maxX && y >= minY && y <= maxY && z >= minZ && z <= maxZ;
    }

    private int index(int x, int y, int z) {
        return ((x - minX) * sizeZ + (z - minZ)) * sizeY + (y - minY);
    }

    private static void setBit(long[] bits, int idx, boolean value) {
        int word = idx >>> 6;
        long mask = 1L << (idx & 63);
        if (value) {
            bits[word] |= mask;
        } else {
            bits[word] &= ~mask;
        }
    }

    private static boolean isBitSet(long[] bits, int idx) {
        return (bits[idx >>> 6] & (1L << (idx & 63))) != 0L;
    }

    public int getMinX() { return minX; }
    public int getMaxX() { return maxX; }
    public int getMinY() { return minY; }
    public int getMaxY() { return maxY; }
    public int getMinZ() { return minZ; }
    public int getMaxZ() { return maxZ; }

    public CellKind get(int x, int y, int z) {
        if (!inBounds(x, y, z)) {
            return CellKind.UNLOADED;
        }
        int idx = index(x, y, z);
        if (cleared(idx)) return CellKind.PASSABLE;
        return added(idx) ? CellKind.SOLID : KINDS[cells[idx] & 0xFF];
    }

    public HazardKind hazardKind(int x, int y, int z) {
        if (!inBounds(x, y, z)) {
            return HazardKind.NONE;
        }
        int idx = index(x, y, z);
        if (added(idx)) return HazardKind.NONE;
        int ord = (flags[idx] >>> HAZARD_SHIFT) & HAZARD_MASK;
        HazardKind hk = ord < HAZARDS.length ? HAZARDS[ord] : HazardKind.OTHER;
        if (hk == HazardKind.NONE && isDeepVoidBelow(x, y, z)) {
            return HazardKind.DEEP_VOID;
        }
        return hk;
    }

    public boolean isProtected(int x, int y, int z) {
        if (!inBounds(x, y, z)) {
            return false;
        }
        return (flags[index(x, y, z)] & FLAG_PROTECTED) != 0;
    }

    public boolean isUnbreakable(int x, int y, int z) {
        if (!inBounds(x, y, z)) {
            return false;
        }
        return (flags[index(x, y, z)] & FLAG_UNBREAKABLE) != 0;
    }

    public boolean isClearable(int x, int y, int z) {
        if (!inBounds(x, y, z)) {
            return false;
        }
        int idx = index(x, y, z);
        return KINDS[cells[idx] & 0xFF] == CellKind.SOLID && !cleared(idx) && !added(idx)
            && (flags[idx] & FLAG_CLEARABLE) != 0
            && (flags[idx] & (FLAG_PROTECTED | FLAG_UNBREAKABLE)) == 0;
    }

    public boolean isModifiable(int x, int y, int z) {
        if (!inBounds(x, y, z)) {
            return false;
        }
        int idx = index(x, y, z);
        return KINDS[cells[idx] & 0xFF] != CellKind.UNLOADED
            && (flags[idx] & (FLAG_PROTECTED | FLAG_UNBREAKABLE)) == 0;
    }

    /**
     * True when (x, y, z) is loaded, modifiable (not protected/unbreakable), non-hazard
     * PASSABLE or WATER, and replaceable for scaffold placement (bridging or pillaring).
     */
    public boolean isReplaceableForPlace(int x, int y, int z) {
        if (!inBounds(x, y, z)) {
            return false;
        }
        int idx = index(x, y, z);
        if (added(idx)) return false;
        if (cleared(idx)) return true;
        CellKind kind = KINDS[cells[idx] & 0xFF];
        if (kind != CellKind.PASSABLE && !isWaterKind(kind)) {
            return false;
        }
        return (flags[idx] & (FLAG_PROTECTED | FLAG_UNBREAKABLE)) == 0
            && isBitSet(replaceableBits, idx);
    }

    /**
     * True when at least DEEP_VOID_DROP cells directly below (x, y, z) are all PASSABLE
     * with no solid, water, slab, stair, or ladder support (or bottom of snapshot is reached still PASSABLE).
     */
    public boolean isDeepVoidBelow(int x, int y, int z) {
        if (!inBounds(x, y, z) || get(x, y, z) != CellKind.PASSABLE) {
            return false;
        }
        int passableDepth = 0;
        for (int drop = 1; drop <= DEEP_VOID_DROP; drop++) {
            int cy = y - drop;
            if (cy < minY) {
                return true;
            }
            CellKind k = get(x, cy, z);
            if (k == CellKind.UNLOADED) return true;
            if (k == CellKind.PASSABLE) {
                passableDepth++;
            } else {
                return false;
            }
        }
        return passableDepth >= DEEP_VOID_DROP;
    }

    public boolean isLethalHazardCell(int x, int y, int z) {
        return get(x, y, z) == CellKind.HAZARD || hazardKind(x, y, z) == HazardKind.DEEP_VOID;
    }

    public int surfaceHeightSixteenths(int x, int y, int z) {
        if (!inBounds(x, y, z)) {
            return 0;
        }
        int idx = index(x, y, z);
        if (cleared(idx)) return 0;
        return added(idx) ? 16 : surfaceHeightSixteenths[idx] & 0xFF;
    }

    public double surfaceTopY(int x, int y, int z) {
        return y + (surfaceHeightSixteenths(x, y, z) / 16.0);
    }

    // The frontier may have outlived the block its selected stance was based on.
    // Compare the base column before applying the route's predicted edits.
    boolean matchesFooting(ServerLevel level, BlockPosDto feet) {
        BlockPos pos = feet.toBlockPos();
        if (!level.hasChunkAt(pos)) return false;
        for (int dy = -1; dy <= 1; dy++) {
            int x = feet.x(), y = feet.y() + dy, z = feet.z();
            BlockPos cell = pos.above(dy);
            int packed = classifyPacked(level, cell, level.getBlockState(cell));
            if (KINDS[packed & 0xFF] != get(x, y, z)
                || ((packed >>> 8) & 0xFF) != surfaceHeightSixteenths(x, y, z)) return false;
        }
        return true;
    }

    public double standFootY(int x, int y, int z) {
        CellKind kind = get(x, y, z);
        if (kind == CellKind.SLAB_BOTTOM || kind == CellKind.STAIRS) {
            return surfaceTopY(x, y, z);
        }
        if (get(x, y - 1, z) == CellKind.SOLID) {
            int belowSixteenths = surfaceHeightSixteenths(x, y - 1, z);
            if (belowSixteenths > 16 || (belowSixteenths > 0 && belowSixteenths < 16
                && (kind == CellKind.PASSABLE || kind == CellKind.DOOR_OPEN))) {
                return (y - 1) + (belowSixteenths / 16.0);
            }
        }
        return y;
    }

    public double standingEyeY(int x, int y, int z) {
        return standFootY(x, y, z) + TargetReachPolicy.STANDING_EYE_HEIGHT;
    }

    public double crouchingEyeY(int x, int y, int z) {
        return standFootY(x, y, z) + TargetReachPolicy.CROUCHING_EYE_HEIGHT;
    }

    public boolean hasOutline(int x, int y, int z) {
        if (!inBounds(x, y, z)) {
            return false;
        }
        int idx = index(x, y, z);
        if (cleared(idx)) return false;
        if (added(idx)) return true;
        CellKind kind = KINDS[cells[idx] & 0xFF];
        if (kind == CellKind.SOLID || kind == CellKind.SLAB_BOTTOM || kind == CellKind.STAIRS
            || kind == CellKind.DOOR_CLOSED_OPENABLE || kind == CellKind.HAZARD) {
            return true;
        }
        return (flags[idx] & FLAG_HAS_OUTLINE) != 0;
    }

    public List<AABB> outlineBoxes(int x, int y, int z) {
        if (!hasOutline(x, y, z)) {
            return List.of();
        }
        if (added(index(x, y, z))) return FULL_UNIT_BOX;
        if (outlineBoxOverrides != null) {
            List<AABB> override = outlineBoxOverrides.get(BlockPos.asLong(x, y, z));
            if (override != null) {
                return override;
            }
        }
        CellKind kind = get(x, y, z);
        if (kind == CellKind.SLAB_BOTTOM) {
            double h = Math.max(0.0625, surfaceHeightSixteenths(x, y, z) / 16.0);
            return List.of(new AABB(0.0, 0.0, 0.0, 1.0, h, 1.0));
        }
        return FULL_UNIT_BOX;
    }

    private static final List<AABB> WATER_SURFACE_BOX = List.of(new AABB(0.0, 0.0, 0.0, 1.0, 8.0 / 9.0, 1.0));

    List<AABB> outlineBoxesForFluidMode(int x, int y, int z, ClipContext.Fluid fluidMode) {
        CellKind kind = get(x, y, z);
        if (isWaterKind(kind)) {
            if (fluidMode == null || fluidMode == ClipContext.Fluid.NONE) {
                return List.of();
            }
            if (fluidMode == ClipContext.Fluid.SOURCE_ONLY && kind != CellKind.WATER) {
                return List.of();
            }
            if (outlineBoxOverrides != null) {
                var surface = outlineBoxOverrides.get(BlockPos.asLong(x, y, z));
                if (surface != null) return surface;
            }
            return isWaterKind(get(x, y + 1, z)) ? FULL_UNIT_BOX : WATER_SURFACE_BOX;
        }
        return outlineBoxes(x, y, z);
    }

    /**
     * Exact Amanatides & Woo 3D DDA raycast port over this snapshot's selection (OUTLINE) boxes.
     * Stops cleanly on UNLOADED cells and never treats saplings/foliage with outline boxes as invisible.
     */
    public TargetReachPolicy.RaycastPort asRaycastPort() {
        return asRaycastPort(ClipContext.Fluid.NONE);
    }

    public TargetReachPolicy.RaycastPort asRaycastPort(@Nullable ClipContext.Fluid fluidMode) {
        return asRaycastPort(fluidMode, null);
    }

    // One eye in one immutable route snapshot. A partially probed face can span
    // ticks even if only a single ray remains. Never cache live world hits.
    TargetReachPolicy.RaycastPort asRaycastPort(@Nullable ClipContext.Fluid fluidMode,
                                               @Nullable Map<Vec3, TargetReachPolicy.RayHit> probes) {
        ClipContext.Fluid effectiveFluid = fluidMode != null ? fluidMode : ClipContext.Fluid.NONE;
        return new TargetReachPolicy.RaycastPort() {
            @Override
            public TargetReachPolicy.RayHit probe(Vec3 from, Vec3 to, TargetReachPolicy.TickBudget budget) {
                if (probes == null) return TargetReachPolicy.RaycastPort.super.probe(from, to, budget);
                return probes.computeIfAbsent(to, end -> budget.tryConsumeRaycast() ? clipFirstHit(from, end) : null);
            }

            @Override
            public boolean isChunkLoaded(BlockPos pos) {
                return get(pos.getX(), pos.getY(), pos.getZ()) != CellKind.UNLOADED;
            }

            @Override
            public List<AABB> getOutlineBoxes(BlockPos pos) {
                return outlineBoxesForFluidMode(pos.getX(), pos.getY(), pos.getZ(), effectiveFluid);
            }

            @Override
            public TargetReachPolicy.RayHit clipFirstHit(Vec3 from, Vec3 to) {
                return raycastExact(from, to, effectiveFluid);
            }
        };
    }

    private TargetReachPolicy.RayHit raycastExact(Vec3 from, Vec3 to, ClipContext.Fluid fluidMode) {
        int bx = (int) Math.floor(from.x);
        int by = (int) Math.floor(from.y);
        int bz = (int) Math.floor(from.z);
        int endX = (int) Math.floor(to.x);
        int endY = (int) Math.floor(to.y);
        int endZ = (int) Math.floor(to.z);

        double dx = to.x - from.x;
        double dy = to.y - from.y;
        double dz = to.z - from.z;
        int stepX = dx > 0 ? 1 : (dx < 0 ? -1 : 0);
        int stepY = dy > 0 ? 1 : (dy < 0 ? -1 : 0);
        int stepZ = dz > 0 ? 1 : (dz < 0 ? -1 : 0);

        double tMaxX = stepX == 0 ? Double.POSITIVE_INFINITY : (((stepX > 0 ? bx + 1.0 : bx) - from.x) / dx);
        double tMaxY = stepY == 0 ? Double.POSITIVE_INFINITY : (((stepY > 0 ? by + 1.0 : by) - from.y) / dy);
        double tMaxZ = stepZ == 0 ? Double.POSITIVE_INFINITY : (((stepZ > 0 ? bz + 1.0 : bz) - from.z) / dz);
        double tDeltaX = stepX == 0 ? Double.POSITIVE_INFINITY : Math.abs(1.0 / dx);
        double tDeltaY = stepY == 0 ? Double.POSITIVE_INFINITY : Math.abs(1.0 / dy);
        double tDeltaZ = stepZ == 0 ? Double.POSITIVE_INFINITY : Math.abs(1.0 / dz);

        for (int i = 0; i < MAX_DDA_STEPS; i++) {
            CellKind kind = get(bx, by, bz);
            if (kind == CellKind.UNLOADED) {
                return TargetReachPolicy.RayHit.unloaded(new BlockPos(bx, by, bz));
            }
            if (!isWaterKind(kind) || fluidMode != ClipContext.Fluid.NONE) {
                List<AABB> boxes = outlineBoxesForFluidMode(bx, by, bz, fluidMode);
                if (!boxes.isEmpty()) {
                    BlockPos pos = new BlockPos(bx, by, bz);
                    TargetReachPolicy.RayHit best = null;
                    double bestDistSqr = Double.POSITIVE_INFINITY;
                    for (AABB box : boxes) {
                        TargetReachPolicy.RayHit hit = TargetReachPolicy.clipLocalAabb(pos, box, from, to);
                        if (hit != null && hit.hitVec() != null) {
                            double d2 = hit.hitVec().distanceToSqr(from);
                            if (d2 < bestDistSqr) {
                                bestDistSqr = d2;
                                best = hit;
                            }
                        }
                    }
                    if (best != null) {
                        return best;
                    }
                }
            }
            if (bx == endX && by == endY && bz == endZ) {
                return TargetReachPolicy.RayHit.miss();
            }
            if (tMaxX <= tMaxY && tMaxX <= tMaxZ) {
                if (tMaxX > 1.0 + 1e-6) {
                    return TargetReachPolicy.RayHit.miss();
                }
                bx += stepX;
                tMaxX += tDeltaX;
            } else if (tMaxY <= tMaxZ) {
                if (tMaxY > 1.0 + 1e-6) {
                    return TargetReachPolicy.RayHit.miss();
                }
                by += stepY;
                tMaxY += tDeltaY;
            } else {
                if (tMaxZ > 1.0 + 1e-6) {
                    return TargetReachPolicy.RayHit.miss();
                }
                bz += stepZ;
                tMaxZ += tDeltaZ;
            }
        }
        return TargetReachPolicy.RayHit.miss();
    }

    public boolean isPassableBody(int x, int y, int z) {
        CellKind kind = get(x, y, z);
        return kind == CellKind.PASSABLE
            || kind == CellKind.DOOR_OPEN
            || kind == CellKind.LADDER
            || isWaterKind(kind);
    }

    public boolean isPassableColumn(int x, int y, int z) {
        return isPassableBody(x, y, z) && isPassableBody(x, y + 1, z);
    }

    public boolean isStandable(int x, int y, int z) {
        CellKind cur = get(x, y, z);
        if (cur == CellKind.UNLOADED || cur == CellKind.HAZARD
            || cur == CellKind.SOLID || cur == CellKind.DOOR_CLOSED_OPENABLE) {
            return false;
        }
        if (get(x, y - 1, z) == CellKind.HAZARD) {
            return false;
        }
        if (cur == CellKind.SLAB_BOTTOM || cur == CellKind.STAIRS) {
            return isPassableBody(x, y + 1, z) && isPassableBody(x, y + 2, z);
        }
        if (cur == CellKind.LADDER || isWaterKind(cur)) {
            return isPassableBody(x, y + 1, z);
        }
        // PASSABLE or DOOR_OPEN standing on a full SOLID block below (tall >1.0 fences/walls need y+2 headroom too)
        if (get(x, y - 1, z) != CellKind.SOLID || !isPassableBody(x, y + 1, z)) {
            return false;
        }
        return surfaceHeightSixteenths(x, y - 1, z) <= 16 || isPassableBody(x, y + 2, z);
    }

    /**
     * Checks vertical headroom and horizontal width clearance for a mounted companion.
     * Wide mounts (>1.0 block) require at least one clear neighbor on BOTH the X axis and Z axis
     * so a 1-wide corridor is blocked regardless of orientation while a 2-wide corridor passes.
     */
    public boolean hasMountedClearance(int x, int y, int z, double entityWidth, double riderTotalHeight) {
        int neededY = Math.max(2, (int) Math.ceil(riderTotalHeight));
        if (!isMountColumnClear(x, y, z, neededY)) {
            return false;
        }
        if (entityWidth <= 1.0) {
            return true;
        }
        boolean clearX = isMountColumnClear(x - 1, y, z, neededY) || isMountColumnClear(x + 1, y, z, neededY);
        boolean clearZ = isMountColumnClear(x, y, z - 1, neededY) || isMountColumnClear(x, y, z + 1, neededY);
        return clearX && clearZ;
    }

    private boolean isMountColumnClear(int x, int y, int z, int neededY) {
        for (int dy = 0; dy < neededY; dy++) {
            if (!isPassableBody(x, y + dy, z)) {
                return false;
            }
        }
        return get(x, y - 1, z) != CellKind.HAZARD;
    }

    /**
     * Finds the nearest safe dismount landing position around (vx, vy, vz), avoiding hazards,
     * deep void drops, and non-standable cells. Prefers dry non-edge spots, then dry edge spots, then water.
     */
    @Nullable
    public BlockPosDto findSafeDismountPos(int vx, int vy, int vz, int searchRadius) {
        int r = Math.max(1, Math.min(searchRadius, 4));
        int[] yOffsets = {0, 1, -1, -2};
        BlockPosDto bestDrySafe = null;
        double bestDrySafeDistSq = Double.POSITIVE_INFINITY;
        BlockPosDto bestDryEdge = null;
        double bestDryEdgeDistSq = Double.POSITIVE_INFINITY;
        BlockPosDto bestWater = null;
        double bestWaterDistSq = Double.POSITIVE_INFINITY;

        for (int dx = -r; dx <= r; dx++) {
            for (int dz = -r; dz <= r; dz++) {
                int cx = vx + dx;
                int cz = vz + dz;
                for (int dy : yOffsets) {
                    int cy = vy + dy;
                    if (!isStandable(cx, cy, cz)) {
                        continue;
                    }
                    CellKind at = get(cx, cy, cz);
                    if (at == CellKind.DOOR_CLOSED_OPENABLE || at == CellKind.HAZARD) {
                        continue;
                    }
                    if (get(cx, cy + 1, cz) == CellKind.HAZARD || get(cx, cy - 1, cz) == CellKind.HAZARD) {
                        continue;
                    }
                    if (at == CellKind.PASSABLE && isDeepVoidBelow(cx, cy, cz)) {
                        continue;
                    }
                    double distSq = dx * dx + dy * dy + dz * dz;
                    if (isWaterKind(at)) {
                        if (distSq < bestWaterDistSq) {
                            bestWaterDistSq = distSq;
                            bestWater = new BlockPosDto(cx, cy, cz);
                        }
                    } else if (!isEdgeDropRisk(cx, cy, cz)) {
                        if (distSq < bestDrySafeDistSq) {
                            bestDrySafeDistSq = distSq;
                            bestDrySafe = new BlockPosDto(cx, cy, cz);
                        }
                    } else {
                        if (distSq < bestDryEdgeDistSq) {
                            bestDryEdgeDistSq = distSq;
                            bestDryEdge = new BlockPosDto(cx, cy, cz);
                        }
                    }
                }
            }
        }
        if (bestDrySafe != null) {
            return bestDrySafe;
        }
        if (bestDryEdge != null) {
            return bestDryEdge;
        }
        return bestWater;
    }

    /**
     * True when (x, y, z) is a standable doorway containing at least one closed openable door/gate half.
     */
    public boolean requiresDoorOpen(int x, int y, int z) {
        CellKind cur = get(x, y, z);
        CellKind above = get(x, y + 1, z);
        boolean hasClosedOpenable = (cur == CellKind.DOOR_CLOSED_OPENABLE)
            || (cur == CellKind.DOOR_OPEN && above == CellKind.DOOR_CLOSED_OPENABLE);
        boolean passableWithDoor = (cur == CellKind.DOOR_CLOSED_OPENABLE || cur == CellKind.DOOR_OPEN)
            && (above == CellKind.DOOR_CLOSED_OPENABLE || isPassableBody(x, y + 1, z));
        return hasClosedOpenable && passableWithDoor && get(x, y - 1, z) == CellKind.SOLID;
    }

    public boolean isClimbable(int x, int y, int z) {
        return get(x, y, z) == CellKind.LADDER;
    }

    public boolean isWater(int x, int y, int z) {
        return isWaterKind(get(x, y, z));
    }

    /** Optional movement prefers a loaded landing with room to stop in every direction. */
    public static boolean hasGroundMargin(ServerLevel level, BlockPos feet) {
        for (int dx = -1; dx <= 1; dx++) for (int dz = -1; dz <= 1; dz++) {
            BlockPos floor = feet.offset(dx, -1, dz);
            if (!level.hasChunkAt(floor)) return false;
            BlockState block = level.getBlockState(floor);
            if (isHazardBlock(block) || isHazardBlock(level.getBlockState(floor.above()))
                || block.getCollisionShape(level, floor).isEmpty()) return false;
        }
        return true;
    }

    public boolean isEdgeDropRisk(int x, int y, int z) {
        CellKind cur = get(x, y, z);
        if (cur == CellKind.UNLOADED || isWaterKind(cur)
            || cur == CellKind.LADDER || cur == CellKind.HAZARD) {
            return false;
        }
        for (int dx = -1; dx <= 1; dx++) for (int dz = -1; dz <= 1; dz++) {
            if (dx == 0 && dz == 0) continue;
            int nx = x + dx;
            int nz = z + dz;
            if (get(nx, y, nz) == CellKind.UNLOADED) return true;
            if (get(nx, y + 1, nz) == CellKind.HAZARD || get(nx, y, nz) == CellKind.HAZARD) {
                return true;
            }
            if (get(nx, y, nz) != CellKind.PASSABLE) continue;
            // One shallow, supported depression must not turn its entire rim into sneak waypoints.
            for (int drop = 1; drop <= DEEP_VOID_DROP; drop++) {
                CellKind below = get(nx, y - drop, nz);
                if (below == CellKind.HAZARD || below == CellKind.UNLOADED) return true;
                if (below != CellKind.PASSABLE && below != CellKind.DOOR_OPEN) break;
                if (drop == DEEP_VOID_DROP) return true;
            }
        }
        return false;
    }

    public boolean isTransparentForLos(int x, int y, int z, double rayLocalY) {
        CellKind kind = get(x, y, z);
        if (kind == CellKind.PASSABLE || kind == CellKind.DOOR_OPEN
            || isWaterKind(kind) || kind == CellKind.LADDER) {
            return true;
        }
        if (kind == CellKind.SLAB_BOTTOM || kind == CellKind.STAIRS) {
            return rayLocalY > (surfaceHeightSixteenths(x, y, z) / 16.0);
        }
        return false;
    }
}
