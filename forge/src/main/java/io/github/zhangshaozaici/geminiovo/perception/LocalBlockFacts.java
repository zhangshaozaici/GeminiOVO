package io.github.zhangshaozaici.geminiovo.perception;

import io.github.zhangshaozaici.geminiovo.model.BlockChange;
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto;
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy;
import net.minecraft.core.BlockPos;
import net.minecraft.core.Direction;
import net.minecraft.nbt.CompoundTag;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.world.level.BlockGetter;
import net.minecraft.world.level.block.entity.BlockEntity;
import net.minecraft.world.level.block.state.BlockState;
import net.minecraft.world.level.material.FluidState;
import net.minecraft.world.level.chunk.LevelChunk;
import net.minecraft.world.phys.AABB;
import net.minecraftforge.registries.ForgeRegistries;

import javax.annotation.Nullable;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.function.Function;

/** Game-thread observations, bounded independently of the durable write history. */
public final class LocalBlockFacts {
    public enum Strategy { HYBRID, EVENTS, RECHECK }
    private final Strategy strategy;

    public LocalBlockFacts() { this(Strategy.HYBRID); }
    public LocalBlockFacts(Strategy strategy) { this.strategy = strategy; }

    private static final Sample UNREADABLE = new Sample(new BlockHistory.Reading(false, null), null);
    private static final Sample UNLOADED = new Sample(new BlockHistory.Reading(true, null), null);
    private static final int MAX_ENTITY_BYTES = 64 * 1024;
    private static final int LIMIT = 128;
    private static final int NOTIFIED_PER_TICK = 8;
    private static final int RECHECK_PER_TICK = 4;
    private static final int MIN_RECHECK_AGE = 8;
    private final Map<BlockPosDto, Fact> cells = new LinkedHashMap<>();
    private final LinkedHashSet<BlockPosDto> pending = new LinkedHashSet<>();
    private BlockHistory.Scope active;
    private volatile long eventReads;
    private volatile long rechecks;
    private volatile long failedReads;

    /** Cumulative background cell reads, including unchanged results. HTTP readers never traverse the cells. */
    public Map<String, Object> metrics() {
        return Map.of("strategy", strategy.name(), "event_reads", eventReads, "rechecks", rechecks, "failed_reads", failedReads);
    }

    // Only compare saved values locally. Reading an unopened container's slots can generate loot.
    private record Contents(List<CompoundTag> data) {
        @Override public String toString() { return "[local]"; }
    }

    public record Sample(BlockHistory.Reading reading, @Nullable Double surfaceY, List<AABB> collision,
                         List<AABB> outline, String fluid, int amount, @Nullable Contents contents) {
        public Sample(BlockHistory.Reading reading, @Nullable Double surfaceY) {
            this(reading, surfaceY, List.of(), List.of(), "", 0, null);
        }
    }
    public enum Comparison { UNCHANGED, CHANGED, UNKNOWN }
    public record Fact(Sample sample, long changedAt, long checkedAt, Object lifetime) {
        public Map<String, Object> view() {
            var reading = sample.reading();
            if (!reading.readable()) return Map.of("status", "unreadable");
            if (reading.state() == null) return Map.of("status", "unloaded");
            var out = new LinkedHashMap<String, Object>(reading.state().view());
            out.put("status", "known");
            out.put("changed_at_tick", changedAt);
            // Clearance of the player-width column in this cell alone. Headroom and hazards are separate.
            out.put("center_clear", sample.surfaceY() == null);
            if (sample.surfaceY() != null) out.put("surface_y", sample.surfaceY());
            if (!sample.fluid().isEmpty()) {
                out.put("fluid", sample.fluid());
                out.put("fluid_amount", sample.amount());
            }
            return out;
        }
    }

    public void activate(@Nullable BlockHistory.Scope scope) {
        if (Objects.equals(active, scope)) return;
        cells.clear();
        pending.clear();
        active = scope;
    }

    public Fact read(BlockPosDto pos, long tick, Function<BlockPosDto, Sample> reader) {
        if (active == null || active.owner() == null) return refresh(pos, tick, UNREADABLE);
        Sample sample;
        try {
            sample = reader.apply(pos);
        } catch (RuntimeException unavailable) {
            // A mod can reject a shape or block entity read. Keep the tick and journal settlement running.
            failedReads++;
            sample = UNREADABLE;
        }
        return refresh(pos, tick, sample);
    }

    public Fact refresh(BlockPosDto pos, long tick, Sample sample) {
        pending.remove(pos);
        Fact old = cells.remove(pos);
        if (active == null || active.owner() == null) return new Fact(UNREADABLE, tick, tick, null);
        if (!sample.reading().readable() || sample.reading().state() == null) {
            return new Fact(sample, tick, tick, null);
        }
        if (cells.size() >= LIMIT) {
            var first = cells.keySet().iterator().next();
            pending.remove(first);
            cells.remove(first);
        }
        long changed = old != null && old.sample().equals(sample) ? old.changedAt() : tick;
        Fact fact = new Fact(sample, changed, tick, old == null ? new Object() : old.lifetime());
        cells.put(pos, fact);
        return fact;
    }

    /** A hint for rechecking local route dependencies. An unchanged hint never grants permission to act. */
    public Comparison compare(BlockPosDto pos, @Nullable Fact baseline) {
        var now = cells.get(pos);
        if (now == null || baseline == null || pending.contains(pos) || now.lifetime() != baseline.lifetime()) {
            return Comparison.UNKNOWN;
        }
        return now.sample().equals(baseline.sample()) ? Comparison.UNCHANGED : Comparison.CHANGED;
    }

    public void unload(String dimension, int cx, int cz) {
        if (cells.isEmpty() || active == null || !active.dimension().equals(dimension)) return;
        // Also discard the one-block fringe where a connected shape can cross the boundary.
        cells.keySet().removeIf(pos -> {
            int dx = pos.x() - (cx << 4);
            int dz = pos.z() - (cz << 4);
            if (dx < -1 || dx > 16 || dz < -1 || dz > 16) return false;
            pending.remove(pos);
            return true;
        });
    }

    public void notifyChange(String dimension, BlockPosDto pos) {
        if (strategy == Strategy.RECHECK || cells.isEmpty() || active == null || !active.dimension().equals(dimension)) return;
        if (cells.containsKey(pos)) pending.add(pos);
        for (Direction face : Direction.values()) {
            var related = new BlockPosDto(pos.x() + face.getStepX(), pos.y() + face.getStepY(), pos.z() + face.getStepZ());
            if (cells.containsKey(related)) pending.add(related);
        }
    }

    public void tick(long tick, Function<BlockPosDto, Sample> reader) {
        for (int i = 0; i < NOTIFIED_PER_TICK && !pending.isEmpty(); i++) {
            var pos = pending.iterator().next();
            read(pos, tick, reader);
            eventReads++;
        }
        if (strategy == Strategy.EVENTS) return;
        // Successful reads move to the back. A full event queue cannot starve an older missed change.
        for (int i = 0; i < RECHECK_PER_TICK && !cells.isEmpty(); i++) {
            var oldest = cells.entrySet().iterator().next();
            if (tick - oldest.getValue().checkedAt() < MIN_RECHECK_AGE) break;
            var pos = oldest.getKey();
            read(pos, tick, reader);
            rechecks++;
        }
    }

    /** Dynamic shapes can consult adjacent cells. Never let a shape load a missing chunk. */
    record LoadedView(ServerLevel level, AccessPolicy access) implements BlockGetter {
        private LevelChunk loaded(BlockPos pos) {
            var chunk = level.getChunkSource().getChunkNow(pos.getX() >> 4, pos.getZ() >> 4);
            if (chunk == null || access.isBlockProtectedForModify(level, BlockPosDto.from(pos))) {
                throw new IllegalStateException("Shape dependency unavailable");
            }
            return chunk;
        }
        @Override public BlockState getBlockState(BlockPos pos) { return loaded(pos).getBlockState(pos); }
        @Override public FluidState getFluidState(BlockPos pos) { return loaded(pos).getFluidState(pos); }
        @Override public BlockEntity getBlockEntity(BlockPos pos) {
            return loaded(pos).getBlockEntity(pos, LevelChunk.EntityCreationType.CHECK);
        }
        @Override public int getHeight() { return level.getHeight(); }
        @Override public int getMinBuildHeight() { return level.getMinBuildHeight(); }
    }

    public static Sample inspect(ServerLevel level, AccessPolicy access, BlockPosDto pos,
                                 @Nullable BlockChange.State confirmed) {
        if (access.isBlockProtectedForModify(level, pos)) return UNREADABLE;
        var chunk = level.getChunkSource().getChunkNow(pos.x() >> 4, pos.z() >> 4);
        if (chunk == null) return UNLOADED;
        if (access.checkContainerAccess(level, pos) != AccessPolicy.ContainerAccess.ALLOWED)
            return UNREADABLE;
        var bp = pos.toBlockPos();
        var state = chunk.getBlockState(bp);
        Contents contents = null;
        if (state.hasBlockEntity()) {
            var values = new ArrayList<CompoundTag>();
            for (var part : access.resolveChestCluster(level, pos)) {
                if (access.isBlockProtectedForModify(level, part)) return UNREADABLE;
                var loaded = level.getChunkSource().getChunkNow(part.x() >> 4, part.z() >> 4);
                if (loaded == null) return UNLOADED;
                var be = loaded.getBlockEntity(part.toBlockPos(), LevelChunk.EntityCreationType.CHECK);
                if (be == null) return UNREADABLE;
                var data = be.saveWithoutMetadata();
                if (data.sizeInBytes() > MAX_ENTITY_BYTES) return UNREADABLE;
                values.add(data);
            }
            contents = new Contents(List.copyOf(values));
        }
        var view = new LoadedView(level, access);
        var collision = List.copyOf(state.getCollisionShape(view, bp).toAabbs());
        Double surfaceY = centeredSurface(pos.y(), collision);
        var fluid = state.getFluidState();
        String id = fluid.isEmpty() ? "" : Objects.toString(ForgeRegistries.FLUIDS.getKey(fluid.getType()), "");
        return new Sample(new BlockHistory.Reading(true, confirmed != null ? confirmed : BlockChange.State.capture(state)),
            surfaceY, collision, List.copyOf(state.getShape(view, bp).toAabbs()), id, fluid.getAmount(), contents);
    }

    @Nullable
    static Double centeredSurface(int baseY, List<AABB> collision) {
        Double surfaceY = null;
        for (AABB box : collision) {
            if (box.maxX <= 0.2 || box.minX >= 0.8 || box.maxZ <= 0.2 || box.minZ >= 0.8) continue;
            double height = baseY + box.maxY;
            if (surfaceY == null || height > surfaceY) surfaceY = height;
        }
        return surfaceY;
    }
}
