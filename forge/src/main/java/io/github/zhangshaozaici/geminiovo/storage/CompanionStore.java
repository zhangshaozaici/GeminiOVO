package io.github.zhangshaozaici.geminiovo.storage;

import io.github.zhangshaozaici.geminiovo.model.BlockPosDto;
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy;
import net.minecraft.nbt.CompoundTag;
import net.minecraft.nbt.ListTag;
import net.minecraft.nbt.NbtIo;
import net.minecraft.nbt.StringTag;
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
 * World-scoped SavedData persisted inside <world>/data/geminiovo_world.dat.
 *
 * Schema v5 guarantees:
 * - Recognizes legacy v1 saves (no schemaVersion field), v2, v3, and v4 saves, creating a verified backup
 *   (<file>.v<loadedSchemaVersion>.bak) before the first upgraded write.
 * - Refuses migration and silently skips overwriting if schemaVersion < 1 or > CURRENT_SCHEMA_VERSION.
 * - Persists dimensionId on privateChests and zones (legacy saves default to minecraft:overworld),
 *   unresolved write metadata, stop state, environment memory records, shared memory records, and
 *   reusable step templates for post-reload inspection without duplicating player inventory.
 */
public final class CompanionStore extends SavedData {
    private static final Logger LOGGER = LoggerFactory.getLogger("GeminiOVO");
    private static final String DATA_NAME = "geminiovo_world";
    public static final int CURRENT_SCHEMA_VERSION = 5;

    public record SharedMemoryRecord(
        String id,
        String worldId,
        String ownerUuid,
        String source,
        boolean pinned,
        long createdTick,
        long lastRecalledTick,
        String dimensionId,
        @Nullable BlockPosDto pos,
        String summary,
        List<String> tags
    ) {
        public SharedMemoryRecord {
            id = id == null ? "" : id;
            worldId = worldId == null ? "" : worldId;
            ownerUuid = ownerUuid == null ? "" : ownerUuid;
            source = source == null ? "" : source;
            dimensionId = AccessPolicy.normalizeDimension(dimensionId);
            summary = summary == null ? "" : summary;
            tags = tags == null ? List.of() : List.copyOf(tags);
        }
    }

    public record ReusableStepRecord(
        String name,
        String description,
        String worldId,
        String stepsJson,
        List<String> requiredRecipeIds,
        List<String> requiredModIds,
        long validatedAtTick
    ) {
        public ReusableStepRecord {
            name = name == null ? "" : name;
            description = description == null ? "" : description;
            worldId = worldId == null ? "" : worldId;
            stepsJson = stepsJson == null ? "[]" : stepsJson;
            requiredRecipeIds = requiredRecipeIds == null ? List.of() : List.copyOf(requiredRecipeIds);
            requiredModIds = requiredModIds == null ? List.of() : List.copyOf(requiredModIds);
        }
    }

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

    public record UnresolvedOpRecord(
        String opId,
        String jobId,
        String kind,
        String itemId,
        int requestedCount,
        int confirmedCount,
        int pendingUnknownCount,
        String effects,
        long issuedAtTick,
        @Nullable BlockPosDto containerPos,
        @Nullable String dimensionId,
        List<BlockPosDto> clusterPositions
    ) {
        public UnresolvedOpRecord {
            if (clusterPositions == null || clusterPositions.isEmpty()) {
                clusterPositions = containerPos != null ? List.of(containerPos) : List.of();
            } else {
                clusterPositions = List.copyOf(clusterPositions);
            }
        }

        public UnresolvedOpRecord(
            String opId,
            String jobId,
            String kind,
            String itemId,
            int requestedCount,
            int confirmedCount,
            int pendingUnknownCount,
            String effects,
            long issuedAtTick,
            @Nullable BlockPosDto containerPos
        ) {
            this(
                opId, jobId, kind, itemId, requestedCount, confirmedCount,
                pendingUnknownCount, effects, issuedAtTick, containerPos,
                null, containerPos != null ? List.of(containerPos) : List.of()
            );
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
    private boolean backupCreatedForUpgrade = false;

    private String worldId;
    private UUID companionUuid;
    private String companionName;
    private boolean companionEverSpawned;
    private boolean companionWasPresentOnShutdown;
    private boolean stopped = false;
    private long stopGeneration = 0L;
    private String stopReason = "";
    private final Set<AccessPolicy.DimensionPos> privateChests = new LinkedHashSet<>();
    private final List<AccessPolicy.ProtectionZone> zones = new ArrayList<>();
    private final List<UnresolvedOpRecord> unresolvedOps = new ArrayList<>();
    private final List<StoppedTodoRecord> stoppedTodos = new ArrayList<>();
    private final List<EnvironmentMemoryRecord> environmentMemories = new ArrayList<>();
    private final List<SharedMemoryRecord> sharedMemories = new ArrayList<>();
    private final List<ReusableStepRecord> reusableSteps = new ArrayList<>();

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
                    "Refusing migration and disabling saves for geminiovo_world.dat: unsupported schemaVersion={} (supported 1..{})",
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
        store.stopped = tag.getBoolean("stopped");
        store.stopGeneration = tag.getLong("stopGeneration");
        store.stopReason = tag.contains("stopReason", Tag.TAG_STRING) ? tag.getString("stopReason") : "";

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
                String name = z.getString("name");
                String dim = z.contains("dimensionId", Tag.TAG_STRING)
                    ? z.getString("dimensionId") : AccessPolicy.DEFAULT_DIMENSION;
                BlockPosDto min = new BlockPosDto(z.getInt("minX"), z.getInt("minY"), z.getInt("minZ"));
                BlockPosDto max = new BlockPosDto(z.getInt("maxX"), z.getInt("maxY"), z.getInt("maxZ"));
                store.zones.add(new AccessPolicy.ProtectionZone(name, dim, min, max));
            }
        }
        if (tag.contains("unresolvedOps", Tag.TAG_LIST)) {
            ListTag opList = tag.getList("unresolvedOps", Tag.TAG_COMPOUND);
            for (int i = 0; i < opList.size(); i++) {
                CompoundTag o = opList.getCompound(i);
                BlockPosDto containerPos = o.contains("containerX", Tag.TAG_INT)
                    ? new BlockPosDto(o.getInt("containerX"), o.getInt("containerY"), o.getInt("containerZ"))
                    : null;
                String dimensionId = o.contains("dimensionId", Tag.TAG_STRING) && !o.getString("dimensionId").isBlank()
                    ? o.getString("dimensionId")
                    : null;
                List<BlockPosDto> clusterPositions;
                if (o.contains("clusterPositions", Tag.TAG_LIST)) {
                    ListTag clusterList = o.getList("clusterPositions", Tag.TAG_COMPOUND);
                    List<BlockPosDto> parsed = new ArrayList<>(clusterList.size());
                    for (int j = 0; j < clusterList.size(); j++) {
                        CompoundTag p = clusterList.getCompound(j);
                        parsed.add(new BlockPosDto(p.getInt("x"), p.getInt("y"), p.getInt("z")));
                    }
                    clusterPositions = parsed;
                } else {
                    clusterPositions = containerPos != null ? List.of(containerPos) : List.of();
                }
                store.unresolvedOps.add(new UnresolvedOpRecord(
                    o.getString("opId"),
                    o.getString("jobId"),
                    o.getString("kind"),
                    o.getString("itemId"),
                    o.getInt("requestedCount"),
                    o.getInt("confirmedCount"),
                    o.getInt("pendingUnknownCount"),
                    o.getString("effects"),
                    o.getLong("issuedAtTick"),
                    containerPos,
                    dimensionId,
                    clusterPositions
                ));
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
                        clues.add(new ItemClueRecord(
                            cl.getString("itemId"),
                            cl.getInt("count"),
                            cl.getInt("slot")
                        ));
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
        if (tag.contains("sharedMemories", Tag.TAG_LIST)) {
            ListTag sharedList = tag.getList("sharedMemories", Tag.TAG_COMPOUND);
            for (int i = 0; i < sharedList.size(); i++) {
                CompoundTag sm = sharedList.getCompound(i);
                BlockPosDto pos = sm.contains("x", Tag.TAG_INT) && sm.contains("y", Tag.TAG_INT) && sm.contains("z", Tag.TAG_INT)
                    ? new BlockPosDto(sm.getInt("x"), sm.getInt("y"), sm.getInt("z"))
                    : null;
                store.sharedMemories.add(new SharedMemoryRecord(
                    sm.getString("id"),
                    sm.getString("worldId"),
                    sm.getString("ownerUuid"),
                    sm.getString("source"),
                    sm.getBoolean("pinned"),
                    sm.getLong("createdTick"),
                    sm.getLong("lastRecalledTick"),
                    sm.contains("dimensionId", Tag.TAG_STRING) ? sm.getString("dimensionId") : AccessPolicy.DEFAULT_DIMENSION,
                    pos,
                    sm.getString("summary"),
                    readStringList(sm, "tags")
                ));
            }
        }
        if (tag.contains("reusableSteps", Tag.TAG_LIST)) {
            ListTag stepList = tag.getList("reusableSteps", Tag.TAG_COMPOUND);
            for (int i = 0; i < stepList.size(); i++) {
                CompoundTag rs = stepList.getCompound(i);
                store.reusableSteps.add(new ReusableStepRecord(
                    rs.getString("name"),
                    rs.getString("description"),
                    rs.getString("worldId"),
                    rs.getString("stepsJson"),
                    readStringList(rs, "requiredRecipeIds"),
                    readStringList(rs, "requiredModIds"),
                    rs.getLong("validatedAtTick")
                ));
            }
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

    @Override
    public void save(File file) {
        if (writeBlockedByUnknownSchema) {
            LOGGER.warn(
                "Refused overwriting {} due to unsupported schemaVersion={}; original file preserved.",
                file.getName(), loadedSchemaVersion
            );
            return;
        }
        if (!this.isDirty()) {
            return;
        }
        boolean createdBackup = false;
        if (loadedSchemaVersion >= 1 && loadedSchemaVersion < CURRENT_SCHEMA_VERSION && !backupCreatedForUpgrade && file.exists()) {
            File backup = new File(file.getParentFile(), file.getName() + ".v" + loadedSchemaVersion + ".bak");
            try {
                Files.copy(file.toPath(), backup.toPath(), StandardCopyOption.REPLACE_EXISTING);
                CompoundTag check = NbtIo.readCompressed(backup);
                if (check == null || !check.contains("data", Tag.TAG_COMPOUND)) {
                    throw new IOException("Backup missing 'data' compound");
                }
                createdBackup = true;
                LOGGER.info("Created verified pre-migration backup {}", backup.getName());
            } catch (IOException e) {
                LOGGER.error("Backup verification failed before migration; refusing to overwrite {}", file.getName(), e);
                return;
            }
        }

        CompoundTag root = new CompoundTag();
        root.put("data", this.save(new CompoundTag()));
        net.minecraft.nbt.NbtUtils.addCurrentDataVersion(root);
        File tmp = new File(file.getParentFile(), file.getName() + ".tmp");
        try {
            if (file.getParentFile() != null) {
                file.getParentFile().mkdirs();
            }
            NbtIo.writeCompressed(root, tmp);
            try {
                Files.move(tmp.toPath(), file.toPath(), StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
            } catch (IOException moveEx) {
                Files.move(tmp.toPath(), file.toPath(), StandardCopyOption.REPLACE_EXISTING);
            }
            if (createdBackup) {
                backupCreatedForUpgrade = true;
            }
            if (loadedSchemaVersion >= 1 && loadedSchemaVersion < CURRENT_SCHEMA_VERSION) {
                loadedSchemaVersion = CURRENT_SCHEMA_VERSION;
            }
            this.setDirty(false);
        } catch (IOException e) {
            LOGGER.error("Could not save data {}", this, e);
            try {
                Files.deleteIfExists(tmp.toPath());
            } catch (IOException ignored) {
            }
        }
    }

    @Override
    public CompoundTag save(CompoundTag tag) {
        tag.putInt("schemaVersion", CURRENT_SCHEMA_VERSION);
        tag.putString("worldId", worldId);
        tag.putUUID("companionUuid", companionUuid);
        tag.putString("companionName", companionName);
        tag.putBoolean("companionEverSpawned", companionEverSpawned);
        tag.putBoolean("companionWasPresentOnShutdown", companionWasPresentOnShutdown);
        tag.putBoolean("stopped", stopped);
        tag.putLong("stopGeneration", stopGeneration);
        tag.putString("stopReason", stopReason != null ? stopReason : "");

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

        ListTag opList = new ListTag();
        for (UnresolvedOpRecord op : unresolvedOps) {
            CompoundTag o = new CompoundTag();
            o.putString("opId", op.opId());
            o.putString("jobId", op.jobId());
            o.putString("kind", op.kind());
            o.putString("itemId", op.itemId());
            o.putInt("requestedCount", op.requestedCount());
            o.putInt("confirmedCount", op.confirmedCount());
            o.putInt("pendingUnknownCount", op.pendingUnknownCount());
            o.putString("effects", op.effects());
            o.putLong("issuedAtTick", op.issuedAtTick());
            if (op.containerPos() != null) {
                o.putInt("containerX", op.containerPos().x());
                o.putInt("containerY", op.containerPos().y());
                o.putInt("containerZ", op.containerPos().z());
            }
            if (op.dimensionId() != null && !op.dimensionId().isBlank()) {
                o.putString("dimensionId", op.dimensionId());
            }
            if (!op.clusterPositions().isEmpty()) {
                ListTag clusterList = new ListTag();
                for (BlockPosDto pos : op.clusterPositions()) {
                    CompoundTag p = new CompoundTag();
                    p.putInt("x", pos.x());
                    p.putInt("y", pos.y());
                    p.putInt("z", pos.z());
                    clusterList.add(p);
                }
                o.put("clusterPositions", clusterList);
            }
            opList.add(o);
        }
        tag.put("unresolvedOps", opList);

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

        ListTag sharedList = new ListTag();
        for (SharedMemoryRecord sm : sharedMemories) {
            CompoundTag st = new CompoundTag();
            st.putString("id", sm.id());
            st.putString("worldId", sm.worldId());
            st.putString("ownerUuid", sm.ownerUuid());
            st.putString("source", sm.source());
            st.putBoolean("pinned", sm.pinned());
            st.putLong("createdTick", sm.createdTick());
            st.putLong("lastRecalledTick", sm.lastRecalledTick());
            st.putString("dimensionId", sm.dimensionId());
            if (sm.pos() != null) {
                st.putInt("x", sm.pos().x());
                st.putInt("y", sm.pos().y());
                st.putInt("z", sm.pos().z());
            }
            st.putString("summary", sm.summary());
            st.put("tags", writeStringList(sm.tags()));
            sharedList.add(st);
        }
        tag.put("sharedMemories", sharedList);

        ListTag reusableList = new ListTag();
        for (ReusableStepRecord rs : reusableSteps) {
            CompoundTag rt = new CompoundTag();
            rt.putString("name", rs.name());
            rt.putString("description", rs.description());
            rt.putString("worldId", rs.worldId());
            rt.putString("stepsJson", rs.stepsJson());
            rt.put("requiredRecipeIds", writeStringList(rs.requiredRecipeIds()));
            rt.put("requiredModIds", writeStringList(rs.requiredModIds()));
            rt.putLong("validatedAtTick", rs.validatedAtTick());
            reusableList.add(rt);
        }
        tag.put("reusableSteps", reusableList);
        return tag;
    }

    public int getLoadedSchemaVersion() {
        return loadedSchemaVersion;
    }

    public boolean isWriteBlockedByUnknownSchema() {
        return writeBlockedByUnknownSchema;
    }

    public List<UnresolvedOpRecord> listUnresolvedOps() {
        return List.copyOf(unresolvedOps);
    }

    public boolean setUnresolvedOps(List<UnresolvedOpRecord> ops) {
        if (writeBlockedByUnknownSchema) return false;
        List<UnresolvedOpRecord> next = ops == null ? List.of() : List.copyOf(ops);
        if (this.unresolvedOps.equals(next)) return false;
        this.unresolvedOps.clear();
        this.unresolvedOps.addAll(next);
        setDirty();
        return true;
    }

    public boolean isStopped() {
        return stopped;
    }

    public long getStopGeneration() {
        return stopGeneration;
    }

    public String getStopReason() {
        return stopReason;
    }

    public List<StoppedTodoRecord> listStoppedTodos() {
        return List.copyOf(stoppedTodos);
    }

    public boolean setStopState(boolean stopped, long stopGeneration, @Nullable String stopReason, List<StoppedTodoRecord> todos) {
        if (writeBlockedByUnknownSchema) return false;
        String nextReason = stopReason != null ? stopReason : "";
        List<StoppedTodoRecord> nextTodos = todos == null ? List.of() : List.copyOf(todos);
        if (this.stopped == stopped
            && this.stopGeneration == stopGeneration
            && this.stopReason.equals(nextReason)
            && this.stoppedTodos.equals(nextTodos)) {
            return false;
        }
        this.stopped = stopped;
        this.stopGeneration = stopGeneration;
        this.stopReason = nextReason;
        this.stoppedTodos.clear();
        this.stoppedTodos.addAll(nextTodos);
        setDirty();
        return true;
    }

    public String getWorldId() {
        return worldId;
    }

    public UUID getCompanionUuid() {
        return companionUuid;
    }

    public String getCompanionName() {
        return companionName;
    }

    public boolean isCompanionEverSpawned() {
        return companionEverSpawned;
    }

    public void markCompanionSpawned() {
        if (!this.companionEverSpawned && !writeBlockedByUnknownSchema) {
            this.companionEverSpawned = true;
            setDirty();
        }
    }

    public boolean wasCompanionPresentOnShutdown() {
        return companionWasPresentOnShutdown;
    }

    public void setCompanionWasPresentOnShutdown(boolean present) {
        if (this.companionWasPresentOnShutdown != present && !writeBlockedByUnknownSchema) {
            this.companionWasPresentOnShutdown = present;
            setDirty();
        }
    }

    public List<EnvironmentMemoryRecord> listEnvironmentMemories() {
        return List.copyOf(environmentMemories);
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

    public List<SharedMemoryRecord> listSharedMemories() {
        return List.copyOf(sharedMemories);
    }

    public boolean setSharedMemories(List<SharedMemoryRecord> memories) {
        if (writeBlockedByUnknownSchema) return false;
        List<SharedMemoryRecord> next = memories == null ? List.of() : List.copyOf(memories);
        if (this.sharedMemories.equals(next)) return false;
        this.sharedMemories.clear();
        this.sharedMemories.addAll(next);
        setDirty();
        return true;
    }

    public List<ReusableStepRecord> listReusableSteps() {
        return List.copyOf(reusableSteps);
    }

    public boolean setReusableSteps(List<ReusableStepRecord> steps) {
        if (writeBlockedByUnknownSchema) return false;
        List<ReusableStepRecord> next = steps == null ? List.of() : List.copyOf(steps);
        if (this.reusableSteps.equals(next)) return false;
        this.reusableSteps.clear();
        this.reusableSteps.addAll(next);
        setDirty();
        return true;
    }

    private static List<String> readStringList(CompoundTag parent, String key) {
        if (!parent.contains(key, Tag.TAG_LIST)) {
            return List.of();
        }
        ListTag list = parent.getList(key, Tag.TAG_STRING);
        List<String> out = new ArrayList<>(list.size());
        for (int i = 0; i < list.size(); i++) {
            out.add(list.getString(i));
        }
        return out;
    }

    private static ListTag writeStringList(List<String> values) {
        ListTag list = new ListTag();
        for (String v : values) {
            list.add(StringTag.valueOf(v == null ? "" : v));
        }
        return list;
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
