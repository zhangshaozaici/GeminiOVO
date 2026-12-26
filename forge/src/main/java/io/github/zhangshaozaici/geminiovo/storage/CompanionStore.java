package io.github.zhangshaozaici.geminiovo.storage;

import io.github.zhangshaozaici.geminiovo.model.BlockPosDto;
import io.github.zhangshaozaici.geminiovo.perception.BlockHistory;
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy;
import net.minecraft.nbt.CompoundTag;
import net.minecraft.nbt.ListTag;
import net.minecraft.nbt.NbtIo;
import net.minecraft.nbt.NbtUtils;
import net.minecraft.nbt.Tag;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.world.level.saveddata.SavedData;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import javax.annotation.Nullable;
import java.io.File;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.StandardCopyOption;
import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;
import java.util.UUID;

/**
 * World-scoped SavedData persisted inside <world>/data/geminiovo_world.dat (schema v5).
 * Retains unowned NBT fields without executing or exposing their contents.
 * Refuses to overwrite saves with unsupported schemaVersion (< 1 or > CURRENT_SCHEMA_VERSION).
 */
public final class CompanionStore extends SavedData {
    private static final Logger LOGGER = LoggerFactory.getLogger("GeminiOVO");
    private static final String DATA_NAME = "geminiovo_world";
    public static final int CURRENT_SCHEMA_VERSION = 5;

    public record ItemClueRecord(String itemId, int count, int slot) {}

    public record EnvironmentMemoryRecord(
        String dimensionId,
        String ownerUuid,
        BlockPosDto pos,
        String blockId,
        List<ItemClueRecord> itemClues,
        long observedAtTick,
        String source
    ) {
        public EnvironmentMemoryRecord {
            dimensionId = AccessPolicy.normalizeDimension(dimensionId);
            ownerUuid = ownerUuid == null ? "" : ownerUuid;
            blockId = blockId == null ? "" : blockId;
            itemClues = itemClues == null ? List.of() : List.copyOf(itemClues);
            source = source == null ? "" : source;
        }
    }

    public record StoppedTodoRecord(
        String jobId,
        String requestId,
        String goal,
        int completedSteps,
        int totalSteps,
        int confirmedTaken,
        int confirmedPut,
        int confirmedDropped,
        int confirmedDelivered,
        int pendingUnknownCount,
        int deficitCount,
        long stoppedAtTick
    ) {}

    private int loadedSchemaVersion = CURRENT_SCHEMA_VERSION;
    private boolean writeBlockedByUnknownSchema = false;

    private final CompoundTag retainedFields = new CompoundTag();
    private String worldId;
    private UUID companionUuid;
    private String companionName;
    private boolean companionEverSpawned;
    private boolean companionWasPresentOnShutdown;
    private long stopGeneration = 0L;
    private final Set<AccessPolicy.DimensionPos> privateChests = new LinkedHashSet<>();
    private final List<AccessPolicy.ProtectionZone> zones = new ArrayList<>();
    private final List<StoppedTodoRecord> stoppedTodos = new ArrayList<>();
    private final List<EnvironmentMemoryRecord> environmentMemories = new ArrayList<>();
    private final BlockHistory blockHistory = new BlockHistory();

    public BlockHistory blockHistory() { return blockHistory; }

    public CompanionStore() {
        this.worldId = UUID.randomUUID().toString();
        this.companionUuid = UUID.randomUUID();
        this.companionName = "GeminiOVO";
        this.companionEverSpawned = false;
        this.companionWasPresentOnShutdown = false;
    }

    public static CompanionStore getOrCreate(ServerLevel overworld) {
        return overworld.getDataStorage().computeIfAbsent(
            CompanionStore::load,
            CompanionStore::new,
            DATA_NAME
        );
    }

    public static CompanionStore load(CompoundTag tag) {
        CompanionStore store = new CompanionStore();
        if (tag.contains("schemaVersion", Tag.TAG_INT)) {
            int ver = tag.getInt("schemaVersion");
            store.loadedSchemaVersion = ver;
            if (ver < 1 || ver > CURRENT_SCHEMA_VERSION) {
                store.writeBlockedByUnknownSchema = true;
                LOGGER.warn(
                    "Disabling saves for geminiovo_world.dat: unsupported schemaVersion={} (supported 1..{})",
                    ver, CURRENT_SCHEMA_VERSION
                );
            }
        } else {
            store.loadedSchemaVersion = 1;
        }

        if (tag.contains("worldId", Tag.TAG_STRING)) {
            store.worldId = tag.getString("worldId");
        }
        if (tag.hasUUID("companionUuid")) {
            store.companionUuid = tag.getUUID("companionUuid");
        }
        if (tag.contains("companionName", Tag.TAG_STRING)) {
            store.companionName = tag.getString("companionName");
        }
        store.companionEverSpawned = tag.getBoolean("companionEverSpawned");
        store.companionWasPresentOnShutdown = tag.getBoolean("companionWasPresentOnShutdown");
        store.stopGeneration = tag.getLong("stopGeneration");

        if (tag.contains("privateChests", Tag.TAG_LIST)) {
            ListTag chestList = tag.getList("privateChests", Tag.TAG_COMPOUND);
            for (int i = 0; i < chestList.size(); i++) {
                CompoundTag c = chestList.getCompound(i);
                String dim = c.contains("dimensionId", Tag.TAG_STRING)
                    ? c.getString("dimensionId") : AccessPolicy.DEFAULT_DIMENSION;
                store.privateChests.add(new AccessPolicy.DimensionPos(
                    dim, new BlockPosDto(c.getInt("x"), c.getInt("y"), c.getInt("z"))
                ));
            }
        }
        if (tag.contains("zones", Tag.TAG_LIST)) {
            ListTag zoneList = tag.getList("zones", Tag.TAG_COMPOUND);
            for (int i = 0; i < zoneList.size(); i++) {
                CompoundTag z = zoneList.getCompound(i);
                String dim = z.contains("dimensionId", Tag.TAG_STRING)
                    ? z.getString("dimensionId") : AccessPolicy.DEFAULT_DIMENSION;
                BlockPosDto min = new BlockPosDto(z.getInt("minX"), z.getInt("minY"), z.getInt("minZ"));
                BlockPosDto max = new BlockPosDto(z.getInt("maxX"), z.getInt("maxY"), z.getInt("maxZ"));
                store.zones.add(new AccessPolicy.ProtectionZone(z.getString("name"), dim, min, max));
            }
        }
        if (tag.contains("stoppedTodos", Tag.TAG_LIST)) {
            ListTag todoList = tag.getList("stoppedTodos", Tag.TAG_COMPOUND);
            for (int i = 0; i < todoList.size(); i++) {
                CompoundTag t = todoList.getCompound(i);
                store.stoppedTodos.add(new StoppedTodoRecord(
                    t.getString("jobId"),
                    t.getString("requestId"),
                    t.getString("goal"),
                    t.getInt("completedSteps"),
                    t.getInt("totalSteps"),
                    t.getInt("confirmedTaken"),
                    t.getInt("confirmedPut"),
                    t.getInt("confirmedDropped"),
                    t.getInt("confirmedDelivered"),
                    t.getInt("pendingUnknownCount"),
                    t.getInt("deficitCount"),
                    t.getLong("stoppedAtTick")
                ));
            }
        }
        if (tag.contains("environmentMemories", Tag.TAG_LIST)) {
            ListTag memList = tag.getList("environmentMemories", Tag.TAG_COMPOUND);
            for (int i = 0; i < memList.size(); i++) {
                CompoundTag m = memList.getCompound(i);
                List<ItemClueRecord> clues = new ArrayList<>();
                if (m.contains("itemClues", Tag.TAG_LIST)) {
                    ListTag clueList = m.getList("itemClues", Tag.TAG_COMPOUND);
                    for (int j = 0; j < clueList.size(); j++) {
                        CompoundTag cl = clueList.getCompound(j);
                        clues.add(new ItemClueRecord(cl.getString("itemId"), cl.getInt("count"), cl.getInt("slot")));
                    }
                }
                store.environmentMemories.add(new EnvironmentMemoryRecord(
                    m.contains("dimensionId", Tag.TAG_STRING) ? m.getString("dimensionId") : AccessPolicy.DEFAULT_DIMENSION,
                    m.getString("ownerUuid"),
                    new BlockPosDto(m.getInt("x"), m.getInt("y"), m.getInt("z")),
                    m.getString("blockId"),
                    clues,
                    m.getLong("observedAtTick"),
                    m.getString("source")
                ));
            }
        }
        BlockHistoryTag.load(store.blockHistory, tag.getList("blockHistory", Tag.TAG_COMPOUND));
        BlockHistoryTag.loadGaps(store.blockHistory, tag.getList("blockHistoryGaps", Tag.TAG_COMPOUND));
        // Preserve extension fields and old v5 records verbatim. Known fields are always rebuilt from live state.
        var owned = Set.of("schemaVersion", "worldId", "companionUuid", "companionName",
            "companionEverSpawned", "companionWasPresentOnShutdown", "stopped", "stopGeneration",
            "stopReason", "privateChests", "zones", "stoppedTodos", "environmentMemories", "blockHistory", "blockHistoryGaps");
        for (String key : tag.getAllKeys()) {
            if (!owned.contains(key)) store.retainedFields.put(key, tag.get(key).copy());
        }
        return store;
    }

    @Override
    public void setDirty(boolean dirty) {
        if (writeBlockedByUnknownSchema && dirty) {
            return;
        }
        super.setDirty(dirty);
    }

    /** Stop history must be durable now. Other mods' SavedData keeps the normal server save cadence. */
    public void flushOwnData(net.minecraft.server.MinecraftServer server) {
        save(server.getWorldPath(net.minecraft.world.level.storage.LevelResource.ROOT)
            .resolve("data").resolve(DATA_NAME + ".dat").toFile());
    }

    @Override
    public void save(File file) {
        if (writeBlockedByUnknownSchema) {
            LOGGER.warn("Refused overwriting {} due to unsupported schemaVersion={}", file.getName(), loadedSchemaVersion);
            return;
        }
        if (!this.isDirty()) {
            return;
        }
        CompoundTag root = new CompoundTag();
        root.put("data", this.save(new CompoundTag()));
        NbtUtils.addCurrentDataVersion(root);
        File tmp = new File(file.getParentFile(), file.getName() + ".tmp");
        try {
            if (file.getParentFile() != null) {
                file.getParentFile().mkdirs();
            }
            if (loadedSchemaVersion < CURRENT_SCHEMA_VERSION && file.isFile()) {
                // Keep the original until a matching, readable pre-upgrade backup exists.
                File backup = new File(file.getParentFile(), file.getName() + ".v" + loadedSchemaVersion + ".bak");
                if (!backup.exists()) Files.copy(file.toPath(), backup.toPath());
                if (Files.mismatch(file.toPath(), backup.toPath()) != -1L
                    || !NbtIo.readCompressed(backup).contains("data", Tag.TAG_COMPOUND)) {
                    throw new IOException("Refusing migration: backup missing, stale or unreadable");
                }
            }
            NbtIo.writeCompressed(root, tmp);
            try {
                Files.move(tmp.toPath(), file.toPath(), StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
            } catch (IOException moveEx) {
                Files.move(tmp.toPath(), file.toPath(), StandardCopyOption.REPLACE_EXISTING);
            }
            loadedSchemaVersion = CURRENT_SCHEMA_VERSION;
            this.setDirty(false);
        } catch (IOException e) {
            LOGGER.error("Could not save data {}", this, e);
            try { Files.deleteIfExists(tmp.toPath()); } catch (IOException ignored) { }
        }
    }

    @Override
    public CompoundTag save(CompoundTag tag) {
        tag.merge(retainedFields);
        tag.putInt("schemaVersion", CURRENT_SCHEMA_VERSION);
        tag.putString("worldId", worldId);
        tag.putUUID("companionUuid", companionUuid);
        tag.putString("companionName", companionName);
        tag.putBoolean("companionEverSpawned", companionEverSpawned);
        tag.putBoolean("companionWasPresentOnShutdown", companionWasPresentOnShutdown);
        // Discard legacy v5 latches, including when the caller reuses its input tag.
        tag.remove("stopped");
        tag.remove("stopReason");
        tag.putLong("stopGeneration", stopGeneration);

        ListTag chestList = new ListTag();
        for (AccessPolicy.DimensionPos dp : privateChests) {
            CompoundTag c = new CompoundTag();
            c.putString("dimensionId", dp.dimensionId());
            c.putInt("x", dp.pos().x());
            c.putInt("y", dp.pos().y());
            c.putInt("z", dp.pos().z());
            chestList.add(c);
        }
        tag.put("privateChests", chestList);

        ListTag zoneList = new ListTag();
        for (AccessPolicy.ProtectionZone z : zones) {
            CompoundTag zt = new CompoundTag();
            zt.putString("name", z.name());
            zt.putString("dimensionId", z.dimensionId());
            zt.putInt("minX", z.min().x());
            zt.putInt("minY", z.min().y());
            zt.putInt("minZ", z.min().z());
            zt.putInt("maxX", z.max().x());
            zt.putInt("maxY", z.max().y());
            zt.putInt("maxZ", z.max().z());
            zoneList.add(zt);
        }
        tag.put("zones", zoneList);

        ListTag todoList = new ListTag();
        for (StoppedTodoRecord todo : stoppedTodos) {
            CompoundTag t = new CompoundTag();
            t.putString("jobId", todo.jobId());
            t.putString("requestId", todo.requestId());
            t.putString("goal", todo.goal());
            t.putInt("completedSteps", todo.completedSteps());
            t.putInt("totalSteps", todo.totalSteps());
            t.putInt("confirmedTaken", todo.confirmedTaken());
            t.putInt("confirmedPut", todo.confirmedPut());
            t.putInt("confirmedDropped", todo.confirmedDropped());
            t.putInt("confirmedDelivered", todo.confirmedDelivered());
            t.putInt("pendingUnknownCount", todo.pendingUnknownCount());
            t.putInt("deficitCount", todo.deficitCount());
            t.putLong("stoppedAtTick", todo.stoppedAtTick());
            todoList.add(t);
        }
        tag.put("stoppedTodos", todoList);

        ListTag memList = new ListTag();
        for (EnvironmentMemoryRecord mem : environmentMemories) {
            CompoundTag m = new CompoundTag();
            m.putString("dimensionId", mem.dimensionId());
            m.putString("ownerUuid", mem.ownerUuid());
            m.putInt("x", mem.pos().x());
            m.putInt("y", mem.pos().y());
            m.putInt("z", mem.pos().z());
            m.putString("blockId", mem.blockId());
            ListTag clueList = new ListTag();
            for (ItemClueRecord cl : mem.itemClues()) {
                CompoundTag ct = new CompoundTag();
                ct.putString("itemId", cl.itemId());
                ct.putInt("count", cl.count());
                ct.putInt("slot", cl.slot());
                clueList.add(ct);
            }
            m.put("itemClues", clueList);
            m.putLong("observedAtTick", mem.observedAtTick());
            m.putString("source", mem.source());
            memList.add(m);
        }
        tag.put("environmentMemories", memList);
        tag.put("blockHistory", BlockHistoryTag.save(blockHistory));
        if (!blockHistory.incompleteScopes().isEmpty()) tag.put("blockHistoryGaps", BlockHistoryTag.gaps(blockHistory));
        return tag;
    }

    public int getLoadedSchemaVersion() { return loadedSchemaVersion; }
    public boolean isWriteBlockedByUnknownSchema() { return writeBlockedByUnknownSchema; }
    public long getStopGeneration() { return stopGeneration; }
    public List<StoppedTodoRecord> listStoppedTodos() { return List.copyOf(stoppedTodos); }
    public String getWorldId() { return worldId; }
    public UUID getCompanionUuid() { return companionUuid; }
    public String getCompanionName() { return companionName; }
    public boolean isCompanionEverSpawned() { return companionEverSpawned; }
    public boolean wasCompanionPresentOnShutdown() { return companionWasPresentOnShutdown; }
    public List<EnvironmentMemoryRecord> listEnvironmentMemories() { return List.copyOf(environmentMemories); }

    public boolean setStopHistory(long stopGeneration, List<StoppedTodoRecord> todos) {
        if (writeBlockedByUnknownSchema) return false;
        List<StoppedTodoRecord> nextTodos = todos == null ? List.of() : List.copyOf(todos);
        if (this.stopGeneration == stopGeneration && this.stoppedTodos.equals(nextTodos)) return false;
        this.stopGeneration = stopGeneration;
        this.stoppedTodos.clear();
        this.stoppedTodos.addAll(nextTodos);
        setDirty();
        return true;
    }

    public void markCompanionSpawned() {
        if (!this.companionEverSpawned && !writeBlockedByUnknownSchema) {
            this.companionEverSpawned = true;
            setDirty();
        }
    }

    public void setCompanionWasPresentOnShutdown(boolean present) {
        if (this.companionWasPresentOnShutdown != present && !writeBlockedByUnknownSchema) {
            this.companionWasPresentOnShutdown = present;
            setDirty();
        }
    }

    public boolean setEnvironmentMemories(List<EnvironmentMemoryRecord> memories) {
        if (writeBlockedByUnknownSchema) return false;
        List<EnvironmentMemoryRecord> next = memories == null ? List.of() : List.copyOf(memories);
        if (this.environmentMemories.equals(next)) return false;
        this.environmentMemories.clear();
        this.environmentMemories.addAll(next);
        setDirty();
        return true;
    }

    public boolean syncProtectionsFrom(AccessPolicy policy) {
        if (writeBlockedByUnknownSchema) return false;
        var nextChests = new LinkedHashSet<>(policy.listPrivateChestsWithDimension());
        var nextZones = List.copyOf(policy.listZones());
        if (this.privateChests.equals(nextChests) && this.zones.equals(nextZones)) {
            return false;
        }
        this.privateChests.clear();
        this.privateChests.addAll(nextChests);
        this.zones.clear();
        this.zones.addAll(nextZones);
        setDirty();
        return true;
    }

    public void applyProtectionsTo(AccessPolicy policy) {
        policy.loadFromWithDimension(this.privateChests, this.zones);
    }
}
