package io.github.zhangshaozaici.geminiovo.perception;

import io.github.zhangshaozaici.geminiovo.companion.CompanionLifecycle;
import io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer;
import io.github.zhangshaozaici.geminiovo.evidence.PacketEvidenceBus;
import io.github.zhangshaozaici.geminiovo.interaction.MenuSession;
import io.github.zhangshaozaici.geminiovo.interaction.MenuTransfers;
import io.github.zhangshaozaici.geminiovo.interaction.RecipeLookup;
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto;
import io.github.zhangshaozaici.geminiovo.model.ItemView;
import io.github.zhangshaozaici.geminiovo.navigation.TerrainSnapshot;
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy;
import io.github.zhangshaozaici.geminiovo.protection.OwnerRegistry;
import net.minecraft.core.BlockPos;
import net.minecraft.core.Direction;
import net.minecraft.core.RegistryAccess;
import net.minecraft.resources.ResourceLocation;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.tags.BlockTags;
import net.minecraft.tags.TagKey;
import net.minecraft.world.Container;
import net.minecraft.world.effect.MobEffectInstance;
import net.minecraft.world.entity.Entity;
import net.minecraft.world.entity.EquipmentSlot;
import net.minecraft.world.entity.item.ItemEntity;
import net.minecraft.world.entity.player.Player;
import net.minecraft.world.inventory.AbstractContainerMenu;
import net.minecraft.world.inventory.AbstractFurnaceMenu;
import net.minecraft.world.inventory.ClickType;
import net.minecraft.world.inventory.Slot;
import net.minecraft.world.item.Item;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.item.Items;
import net.minecraft.world.item.crafting.Ingredient;
import net.minecraft.world.item.crafting.Recipe;
import net.minecraft.world.level.block.Block;
import net.minecraft.world.level.block.Blocks;
import net.minecraft.world.level.block.ChestBlock;
import net.minecraft.world.level.block.DoorBlock;
import net.minecraft.world.level.block.FenceGateBlock;
import net.minecraft.world.level.block.entity.BlockEntity;
import net.minecraft.world.level.block.entity.ChestBlockEntity;
import net.minecraft.world.level.block.state.BlockState;
import net.minecraft.world.level.block.state.properties.ChestType;
import net.minecraft.world.level.chunk.LevelChunk;
import net.minecraft.world.level.material.Fluids;
import net.minecraft.world.phys.AABB;
import net.minecraftforge.common.capabilities.ForgeCapabilities;
import net.minecraftforge.items.IItemHandler;
import net.minecraftforge.registries.ForgeRegistries;
import net.minecraftforge.registries.IForgeRegistry;
import net.minecraftforge.registries.tags.ITag;
import net.minecraftforge.registries.tags.ITagManager;

import javax.annotation.Nullable;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.PriorityQueue;
import java.util.Set;
import java.util.function.Function;

/**
 * Strictly read-only world, container, menu, inventory, and on-demand catalog observation.
 *
 * Guarantees:
 * - NEVER triggers chunk loading: always checks getChunkSource().hasChunk(cx, cz) / getChunkNow(cx, cz),
 *   and guards double-chest partner chunks before calling ChestBlock.getContainer.
 * - Checks dimension-aware AccessPolicy (including double-chest symmetry) BEFORE reading any container
 *   items or capabilities. Private containers return access='private_denied', state='denied', items=null
 *   with zero cache or environment memory leak.
 * - IItemHandler access is strictly read-only (never calls extractItem or insertItem), trying null side
 *   first, then Direction.values(), and falling back to Container when absent or 0 slots.
 * - observeMenu reads only the companion's own containerMenu and never guesses mod-private progress.
 */
public final class WorldObservation {

    public static final int DEFAULT_CATALOG_LIMIT = 32;
    public static final int MAX_CATALOG_LIMIT = 64;
    public static final int DEFAULT_SCAN_RADIUS = 8;
    public static final int MAX_SCAN_RADIUS = 32;
    public static final int DEFAULT_SCAN_LIMIT = 32;
    public static final int MAX_SCAN_LIMIT = 128;
    public static final int MAX_SCHEMATIC_RADIUS = 6;
    private static final int MAX_TAGS_PER_ENTRY = 8;
    private static final int MAX_RECIPES_PER_ITEM = 4;
    private static final int MAX_RECIPE_INPUTS = 9;
    private static final int MAX_ITEMS_PER_INGREDIENT = 3;
    private static final int MAX_TAG_MEMBERS = 16;
    private static final Map<String, String> SCHEMATIC_LEGEND = Map.ofEntries(
        Map.entry("@", "COMPANION"),
        Map.entry("P", "PRIVATE"),
        Map.entry("?", "UNLOADED"),
        Map.entry("!", "HAZARD"),
        Map.entry("~", "WATER"),
        Map.entry("D", "DOOR"),
        Map.entry("C", "CONTAINER"),
        Map.entry("#", "SOLID"),
        Map.entry("_", "DROP"),
        Map.entry(".", "OPEN")
    );

    public record ContainerObservation(
        BlockPosDto pos,
        String blockId,
        String state,
        String access,
        @Nullable List<ItemView> items,
        int slotLimit,
        String capabilitySource,
        String dimensionId
    ) {
        public ContainerObservation {
            capabilitySource = (capabilitySource == null || capabilitySource.isBlank()) ? "none" : capabilitySource;
            dimensionId = AccessPolicy.normalizeDimension(dimensionId);
        }

        public ContainerObservation(
            BlockPosDto pos,
            String blockId,
            String state,
            String access,
            @Nullable List<ItemView> items
        ) {
            this(pos, blockId, state, access, items, 0, "none", AccessPolicy.DEFAULT_DIMENSION);
        }
    }

    public record WorldContainerEntry(
        BlockPosDto pos,
        String blockId,
        String access
    ) {}

    public record WorldEntityEntry(
        String uuid,
        String type,
        String name,
        double x,
        double y,
        double z,
        boolean isBoundOwner,
        @Nullable String itemId,
        int count
    ) {
        public WorldEntityEntry(
            String uuid,
            String type,
            String name,
            double x,
            double y,
            double z,
            boolean isBoundOwner
        ) {
            this(uuid, type, name, x, y, z, isBoundOwner, null, 0);
        }
    }

    public record WorldVitals(
        long dayTime,
        boolean isNight,
        String weather,
        String biome,
        int lightLevel,
        int airSupply,
        int maxAirSupply,
        List<String> activeEffects,
        Map<String, String> armorSummary,
        @Nullable String offhandSummary,
        List<WorldEntityEntry> nearbyDrops
    ) {
        public WorldVitals {
            weather = weather == null ? "clear" : weather;
            biome = biome == null ? "unknown" : biome;
            activeEffects = activeEffects == null ? List.of() : List.copyOf(activeEffects);
            armorSummary = armorSummary == null ? Map.of() : Map.copyOf(armorSummary);
            nearbyDrops = nearbyDrops == null ? List.of() : List.copyOf(nearbyDrops);
        }
    }

    public record WorldSummary(
        BlockPosDto center,
        int radius,
        List<WorldContainerEntry> containers,
        List<WorldEntityEntry> entities,
        @Nullable WorldVitals vitals
    ) {
        public WorldSummary(
            BlockPosDto center,
            int radius,
            List<WorldContainerEntry> containers,
            List<WorldEntityEntry> entities
        ) {
            this(center, radius, containers, entities, null);
        }
    }

    public record RecipeSummary(
        String recipeId,
        String type,
        String resultItemId,
        int resultCount
    ) {}

    public record MenuSlotObservation(
        int index,
        String ownerKind,
        @Nullable ItemView item,
        int maxStackSize,
        boolean mayPickup,
        boolean mayPlaceCarried,
        String slotClass,
        @Nullable String confirmReason,
        Map<String, String> confirmReasonByClickType,
        boolean mayPlaceHeld
    ) {
        public MenuSlotObservation {
            confirmReasonByClickType = confirmReasonByClickType == null ? Map.of() : Map.copyOf(confirmReasonByClickType);
        }

        public MenuSlotObservation(
            int index,
            String ownerKind,
            @Nullable ItemView item,
            int maxStackSize,
            boolean mayPickup,
            boolean mayPlaceCarried,
            String slotClass,
            @Nullable String confirmReason,
            Map<String, String> confirmReasonByClickType
        ) {
            this(index, ownerKind, item, maxStackSize, mayPickup, mayPlaceCarried, slotClass, confirmReason, confirmReasonByClickType, false);
        }

        public MenuSlotObservation(
            int index,
            String ownerKind,
            @Nullable ItemView item,
            int maxStackSize,
            boolean mayPickup,
            boolean mayPlaceCarried,
            String slotClass
        ) {
            this(index, ownerKind, item, maxStackSize, mayPickup, mayPlaceCarried, slotClass, null, Map.of(), false);
        }

        public int maxStack() {
            return maxStackSize;
        }
    }

    public record SelfMenuSlotView(
        int menuSlotIndex,
        String section,
        @Nullable Integer hotbarButton,
        @Nullable ItemView item,
        int maxStackSize,
        boolean mayPickup,
        boolean swapAllowed,
        String slotClass
    ) {}

    public record InventoryMenuView(
        boolean available,
        String menuOrigin,
        @Nullable String selfViewId,
        int containerId,
        long menuGeneration,
        long openCloseSeq,
        long inventoryRevision,
        boolean carriedEmpty,
        @Nullable ItemView carried,
        List<SelfMenuSlotView> mainSlots,
        List<SelfMenuSlotView> hotbarSlots,
        String reason
    ) {
        public InventoryMenuView {
            menuOrigin = (menuOrigin == null || menuOrigin.isBlank()) ? MenuSession.Kind.TRANSITIONAL_UNKNOWN.wire() : menuOrigin;
            mainSlots = mainSlots == null ? List.of() : List.copyOf(mainSlots);
            hotbarSlots = hotbarSlots == null ? List.of() : List.copyOf(hotbarSlots);
            reason = reason == null ? "" : reason;
        }
    }

    public record MenuObservation(
        boolean menuOpen,
        int containerId,
        long menuGeneration,
        @Nullable BlockPosDto openPos,
        @Nullable ItemView carried,
        List<MenuSlotObservation> slots,
        Map<Integer, Integer> dataSlots,
        String progressKnown,
        String containerClass
    ) {
        public MenuObservation {
            containerClass = containerClass == null ? "" : containerClass;
        }

        public MenuObservation(
            boolean menuOpen,
            int containerId,
            long menuGeneration,
            @Nullable BlockPosDto openPos,
            @Nullable ItemView carried,
            List<MenuSlotObservation> slots,
            Map<Integer, Integer> dataSlots,
            String progressKnown
        ) {
            this(menuOpen, containerId, menuGeneration, openPos, carried, slots, dataSlots, progressKnown, "");
        }
    }

    public record CatalogObservation(
        String kind,
        String detail,
        int totalMatched,
        int offset,
        int limit,
        boolean hasMore,
        List<Map<String, Object>> entries
    ) {}

    public record BlockScanEntry(
        BlockPosDto pos,
        String blockId,
        String dimensionId,
        double distance
    ) {}

    public record BlockPaletteEntry(
        String blockId,
        int count,
        BlockPosDto nearestPos,
        double nearestDistance
    ) {}

    public record BlockScanResult(
        BlockPosDto center,
        int radius,
        int verticalRadius,
        String dimensionId,
        @Nullable String blockIdFilter,
        @Nullable String blockTagFilter,
        int scannedChunks,
        int skippedUnloadedChunks,
        int skippedProtected,
        boolean truncated,
        List<BlockScanEntry> blocks,
        List<BlockPaletteEntry> palette
    ) {
        public BlockScanResult(
            BlockPosDto center,
            int radius,
            int verticalRadius,
            String dimensionId,
            @Nullable String blockIdFilter,
            @Nullable String blockTagFilter,
            int scannedChunks,
            int skippedUnloadedChunks,
            int skippedProtected,
            boolean truncated,
            List<BlockScanEntry> blocks
        ) {
            this(
                center, radius, verticalRadius, dimensionId, blockIdFilter, blockTagFilter,
                scannedChunks, skippedUnloadedChunks, skippedProtected, truncated, blocks, List.of()
            );
        }
    }

    public record RecipeQueryResult(
        boolean recipeExists,
        @Nullable String recipeId,
        @Nullable String recipeType,
        @Nullable String outputItemId,
        int outputCount,
        int batches,
        boolean ingredientsReady,
        List<RecipeLookup.MissingIngredient> missingIngredients,
        String workstationRequired,
        boolean craftableHere,
        @Nullable BlockPosDto nearbyWorkstationPos,
        int cookingTime,
        float experience
    ) {
        public RecipeQueryResult {
            missingIngredients = missingIngredients == null ? List.of() : List.copyOf(missingIngredients);
            workstationRequired = workstationRequired == null ? "" : workstationRequired;
        }

        public static RecipeQueryResult fromLookup(RecipeLookup.LookupResult lookup) {
            return new RecipeQueryResult(
                lookup.recipeExists(),
                lookup.recipeId(),
                lookup.recipeType(),
                lookup.outputItemId(),
                lookup.outputCount(),
                lookup.batches(),
                lookup.ingredientsAvailable(),
                lookup.missingIngredients(),
                lookup.workstationRequired(),
                lookup.craftableHere(),
                lookup.nearbyWorkstationPos(),
                lookup.cookingTime(),
                lookup.experience()
            );
        }
    }

    public record SchematicMenuCell(
        int slotIndex,
        String ownerKind,
        @Nullable String itemId,
        int count,
        boolean mayPickup,
        boolean mayPlaceCarried
    ) {}

    public record SchematicObservation(
        String scope,
        String dimensionId,
        @Nullable BlockPosDto origin,
        int radius,
        boolean menuOpen,
        boolean menuMaskedPrivate,
        @Nullable String menuAscii,
        List<SchematicMenuCell> menuSlots,
        @Nullable String terrainAscii,
        List<List<String>> terrainGrid,
        Map<String, String> legend
    ) {}

    record StorageReadResult(List<ItemView> items, int slotLimit, String capabilitySource) {}

    private record TagEntryCandidate(String tag, String domain, int size, List<String> sampleMembers) {}

    private final AccessPolicy accessPolicy;
    private final OwnerRegistry ownerRegistry;
    private final ObservationStore store;
    @Nullable
    private final EnvironmentMemory environmentMemory;

    public WorldObservation(AccessPolicy accessPolicy, OwnerRegistry ownerRegistry, ObservationStore store) {
        this(accessPolicy, ownerRegistry, store, null);
    }

    public WorldObservation(
        AccessPolicy accessPolicy,
        OwnerRegistry ownerRegistry,
        ObservationStore store,
        @Nullable EnvironmentMemory environmentMemory
    ) {
        this.accessPolicy = accessPolicy;
        this.ownerRegistry = ownerRegistry;
        this.store = store;
        this.environmentMemory = environmentMemory;
        this.accessPolicy.addChangeListener(this.store::invalidateAll);
    }

    public ContainerObservation observeContainer(
        ServerLevel level,
        BlockPosDto pos,
        @Nullable String itemFilter,
        long currentTick
    ) {
        int cx = pos.x() >> 4;
        int cz = pos.z() >> 4;
        String dimensionId = AccessPolicy.dimensionIdOf(level);
        // CRITICAL: Never trigger chunk loading on read-only observation!
        if (!level.getChunkSource().hasChunk(cx, cz)) {
            return new ContainerObservation(pos, "unknown", "unloaded", "unloaded", null, 0, "none", dimensionId);
        }
        LevelChunk chunk = level.getChunkSource().getChunkNow(cx, cz);
        if (chunk == null) {
            return new ContainerObservation(pos, "unknown", "unloaded", "unloaded", null, 0, "none", dimensionId);
        }

        BlockPos mcPos = pos.toBlockPos();
        BlockState state = chunk.getBlockState(mcPos);
        String blockId = blockIdOf(state);

        // Policy check MUST run before touching container inventory, capabilities, cache, or memory!
        AccessPolicy.ContainerAccess access = accessPolicy.checkContainerAccess(level, pos);
        if (access == AccessPolicy.ContainerAccess.UNLOADED) {
            return new ContainerObservation(pos, blockId, "unloaded", "unloaded", null, 0, "none", dimensionId);
        }
        if (access == AccessPolicy.ContainerAccess.PRIVATE_DENIED || access == AccessPolicy.ContainerAccess.ZONE_DENIED) {
            List<BlockPosDto> cluster = accessPolicy.resolveChestCluster(level, pos);
            store.removeContainers(dimensionId, cluster);
            if (environmentMemory != null) {
                environmentMemory.removeCluster(dimensionId, cluster);
            }
            return new ContainerObservation(pos, blockId, "denied", "private_denied", null, 0, "none", dimensionId);
        }

        BlockEntity be = chunk.getBlockEntity(mcPos);
        StorageReadResult read = readStorageReadOnly(level, mcPos, state, be);
        if (read == null) {
            if (environmentMemory != null) {
                environmentMemory.removeCluster(dimensionId, List.of(pos));
            }
            return new ContainerObservation(pos, blockId, "not_container", "allowed", List.of(), 0, "none", dimensionId);
        }

        store.putAllowedContainer(dimensionId, pos, blockId, currentTick, read.items());
        if (environmentMemory != null) {
            String ownerUuid = ownerRegistry != null && ownerRegistry.getOwnerUuid() != null
                ? ownerRegistry.getOwnerUuid().toString()
                : "";
            List<BlockPosDto> cluster = accessPolicy.resolveChestCluster(level, pos);
            environmentMemory.recordObservedContainer(
                dimensionId, ownerUuid, pos, cluster, blockId, read.items(), currentTick
            );
        }

        List<ItemView> filtered = read.items();
        if (itemFilter != null && !itemFilter.isBlank()) {
            filtered = read.items().stream().filter(it -> itemFilter.equals(it.itemId())).toList();
        }
        return new ContainerObservation(
            pos, blockId, "loaded", "allowed", filtered, read.slotLimit(), read.capabilitySource(), dimensionId
        );
    }

    public WorldSummary observeWorld(
        ServerLevel level,
        BlockPosDto center,
        int requestedRadius,
        @Nullable ServerPlayer companion
    ) {
        int radius = Math.max(1, Math.min(requestedRadius, 32));
        int minCx = (center.x() - radius) >> 4;
        int maxCx = (center.x() + radius) >> 4;
        int minCz = (center.z() - radius) >> 4;
        int maxCz = (center.z() + radius) >> 4;

        List<WorldContainerEntry> containers = new ArrayList<>();
        Set<BlockPosDto> visited = new LinkedHashSet<>();

        for (int cx = minCx; cx <= maxCx; cx++) {
            for (int cz = minCz; cz <= maxCz; cz++) {
                // Strictly skip unloaded chunks — NEVER call level.getChunk(cx, cz)!
                if (!level.getChunkSource().hasChunk(cx, cz)) {
                    continue;
                }
                LevelChunk chunk = level.getChunkSource().getChunkNow(cx, cz);
                if (chunk == null) {
                    continue;
                }
                for (BlockEntity be : chunk.getBlockEntities().values()) {
                    BlockPos bp = be.getBlockPos();
                    if (Math.abs(bp.getX() - center.x()) > radius
                        || Math.abs(bp.getY() - center.y()) > radius
                        || Math.abs(bp.getZ() - center.z()) > radius) {
                        continue;
                    }
                    if (!isDiscoverableContainer(be)) {
                        continue;
                    }
                    BlockPosDto dto = BlockPosDto.from(bp);
                    if (!visited.add(dto)) continue;
                    AccessPolicy.ContainerAccess access = accessPolicy.checkContainerAccess(level, dto);
                    String wireAccess = (access == AccessPolicy.ContainerAccess.ALLOWED) ? "allowed" : "private_denied";
                    containers.add(new WorldContainerEntry(dto, blockIdOf(chunk.getBlockState(bp)), wireAccess));
                }
            }
        }

        // Sort deterministic by distance from center so Agent discovery is clean & predictable
        containers.sort(Comparator.comparingDouble(c -> c.pos().distanceTo(center.x() + 0.5, center.y() + 0.5, center.z() + 0.5)));

        List<WorldEntityEntry> entities = new ArrayList<>();
        List<WorldEntityEntry> nearbyDrops = new ArrayList<>();
        boolean centerLoaded = level.getChunkSource().hasChunk(center.x() >> 4, center.z() >> 4);
        if (centerLoaded) {
            int safeRadius = Math.min(radius, 24);
            AABB box = new AABB(
                center.x() - safeRadius, center.y() - 8, center.z() - safeRadius,
                center.x() + safeRadius + 1, center.y() + 8, center.z() + safeRadius + 1
            );
            for (Entity ent : level.getEntities((Entity) null, box, e -> e.isAlive() && !e.isRemoved())) {
                if (companion != null && ent.getUUID().equals(companion.getUUID())) {
                    continue;
                }
                var typeKey = ForgeRegistries.ENTITY_TYPES.getKey(ent.getType());
                String typeId = typeKey == null ? "unknown" : typeKey.toString();
                boolean isOwner = ownerRegistry.isBoundOwner(ent.getUUID()) && ent instanceof ServerPlayer;
                String itemId = null;
                int itemCount = 0;
                if (ent instanceof ItemEntity itemEnt) {
                    ItemStack st = itemEnt.getItem();
                    if (!st.isEmpty()) {
                        itemId = PacketEvidenceBus.itemIdOf(st);
                        itemCount = st.getCount();
                    }
                }
                WorldEntityEntry entry = new WorldEntityEntry(
                    ent.getUUID().toString(),
                    typeId,
                    ent.getName().getString(),
                    ent.getX(),
                    ent.getY(),
                    ent.getZ(),
                    isOwner,
                    itemId,
                    itemCount
                );
                entities.add(entry);
                if (itemId != null && itemCount > 0) {
                    nearbyDrops.add(entry);
                }
            }
        }

        WorldVitals vitals = buildWorldVitals(level, center, centerLoaded, companion, nearbyDrops);
        return new WorldSummary(center, radius, List.copyOf(containers), List.copyOf(entities), vitals);
    }

    private static WorldVitals buildWorldVitals(
        ServerLevel level,
        BlockPosDto center,
        boolean centerLoaded,
        @Nullable ServerPlayer companion,
        List<WorldEntityEntry> nearbyDrops
    ) {
        long dayTime = level.getDayTime();
        long timeOfDay = Math.floorMod(dayTime, 24000L);
        boolean isNight = timeOfDay >= 13000L && timeOfDay < 23000L;
        String weather = level.isThundering() ? "thunder" : (level.isRaining() ? "rain" : "clear");
        BlockPos centerPos = center.toBlockPos();
        String biome = centerLoaded
            ? level.getBiome(centerPos).unwrapKey().map(k -> k.location().toString()).orElse("unknown")
            : "unloaded";
        int lightLevel = centerLoaded ? level.getMaxLocalRawBrightness(centerPos) : 0;
        int airSupply = companion != null ? companion.getAirSupply() : 0;
        int maxAirSupply = companion != null ? companion.getMaxAirSupply() : 0;
        List<String> effects = new ArrayList<>();
        Map<String, String> armor = new LinkedHashMap<>();
        String offhand = null;
        if (companion != null) {
            for (MobEffectInstance eff : companion.getActiveEffects()) {
                var key = ForgeRegistries.MOB_EFFECTS.getKey(eff.getEffect());
                String effId = key == null ? "unknown" : key.toString();
                effects.add(effId + "x" + (eff.getAmplifier() + 1) + "(" + (eff.getDuration() / 20) + "s)");
            }
            for (EquipmentSlot slot : new EquipmentSlot[]{EquipmentSlot.HEAD, EquipmentSlot.CHEST, EquipmentSlot.LEGS, EquipmentSlot.FEET}) {
                ItemStack st = companion.getItemBySlot(slot);
                if (!st.isEmpty()) {
                    armor.put(slot.getName(), PacketEvidenceBus.itemIdOf(st));
                }
            }
            ItemStack offStack = companion.getOffhandItem();
            if (!offStack.isEmpty()) {
                offhand = PacketEvidenceBus.itemIdOf(offStack) + "x" + offStack.getCount();
            }
        }
        return new WorldVitals(
            dayTime, isNight, weather, biome, lightLevel, airSupply, maxAirSupply,
            effects, armor, offhand, nearbyDrops
        );
    }

    /**
     * Strictly read-only snapshot of the companion's OWN open containerMenu.
     * Accepting CompanionPlayer makes it impossible to inspect another player's menu.
     */
    public MenuObservation observeMenu(
        @Nullable CompanionPlayer companion,
        @Nullable BlockPosDto openPos,
        @Nullable PacketEvidenceBus evidenceBus
    ) {
        ServerLevel companionLevel = (companion != null && !companion.isRemoved())
            ? companion.serverLevel()
            : null;
        return observeMenu(companion, companionLevel, openPos, null,
            evidenceBus == null ? 0L : evidenceBus.getCurrentMenuGeneration(), evidenceBus);
    }

    /**
     * Strictly read-only snapshot of the companion's OWN open containerMenu, authorized
     * against the companion's live ServerLevel, origin coordinate/dimension, and menu generation.
     */
    public MenuObservation observeMenu(
        @Nullable CompanionPlayer companion,
        @Nullable ServerLevel companionLevel,
        @Nullable BlockPosDto openPos,
        @Nullable String openDim,
        long expectedMenuGen,
        @Nullable PacketEvidenceBus evidenceBus
    ) {
        if (companion == null || companion.containerMenu == null) {
            return new MenuObservation(false, 0, 0L, null, null, List.of(), Map.of(), "unknown", "");
        }
        AbstractContainerMenu menu = companion.containerMenu;
        boolean menuOpen = menu != companion.inventoryMenu;
        ItemStack carried = menu.getCarried();
        ItemView carriedView = carried.isEmpty() ? null : toItemView(-1, carried);
        if (!menuOpen) {
            return new MenuObservation(false, menu.containerId, 0L, null, carriedView, List.of(), Map.of(), "unknown", "");
        }

        int containerId = menu.containerId;
        long menuGeneration = evidenceBus != null ? evidenceBus.getCurrentMenuGeneration() : 0L;
        if (!MenuSession.canInspectExternalMenu(menu, accessPolicy, companionLevel, openPos, openDim, expectedMenuGen, evidenceBus)) {
            return new MenuObservation(true, containerId, menuGeneration, null, null, List.of(), Map.of(), "unknown", "");
        }
        ItemStack held = companion.getMainHandItem();
        List<MenuSlotObservation> slots = snapshotMenuSlots(menu, companion.getInventory(), companion, carried, held);
        Map<Integer, Integer> dataSlots = readKnownMenuData(menu);
        String progressKnown = progressKnownOf(dataSlots);
        return new MenuObservation(
            true, containerId, menuGeneration, openPos, carriedView, slots, dataSlots, progressKnown,
            menu.getClass().getName()
        );
    }

    private static Map<Integer, Integer> readKnownMenuData(AbstractContainerMenu menu) {
        if (menu instanceof AbstractFurnaceMenu fm) {
            Map<Integer, Integer> data = new LinkedHashMap<>(3);
            data.put(0, fm.isLit() ? 1 : 0);
            data.put(1, fm.getLitProgress());
            data.put(2, fm.getBurnProgress());
            return Map.copyOf(data);
        }
        return Map.of();
    }

    static String progressKnownOf(Map<Integer, Integer> dataSlots) {
        return (dataSlots == null || dataSlots.isEmpty()) ? "unknown" : "known";
    }

    private static final ClickType[] EXTERNAL_CONFIRM_CLICK_TYPES = {
        ClickType.PICKUP, ClickType.QUICK_MOVE, ClickType.SWAP,
        ClickType.THROW, ClickType.PICKUP_ALL, ClickType.QUICK_CRAFT
    };

    /**
     * Additive view of the companion's own InventoryMenu exposing explicit menu slot indices
     * (9..35 main, 36..44 hotbar with hotbarButton 0..8) and a fresh MenuSession-bound selfViewId.
     * Does not overwrite external container tracking when called while an external menu is open.
     */
    public InventoryMenuView observeSelfInventoryMenu(
        @Nullable CompanionPlayer companion,
        @Nullable PacketEvidenceBus evidenceBus,
        @Nullable MenuSession menuSession
    ) {
        if (menuSession == null) {
            return new InventoryMenuView(
                false, MenuSession.Kind.TRANSITIONAL_UNKNOWN.wire(), null,
                -1, 0L, 0L, 0L, true, null, List.of(), List.of(), "MenuSession unavailable"
            );
        }
        if (companion == null || companion.isRemoved() || companion.containerMenu == null || companion.inventoryMenu == null) {
            ServerLevel level = (companion != null && !companion.isRemoved()) ? companion.serverLevel() : null;
            MenuSession.Snapshot snap = menuSession.sync(companion, level, null, null, List.of(), 0L, evidenceBus);
            return unavailableSelfView(snap, true, snap.reason());
        }
        if (companion.containerMenu != companion.inventoryMenu) {
            long busGen = evidenceBus != null ? evidenceBus.getCurrentMenuGeneration() : 0L;
            MenuSession.Snapshot cur = menuSession.currentSnapshot();
            return new InventoryMenuView(
                false,
                MenuSession.Kind.EXTERNAL_CONTAINER.wire(),
                null,
                companion.containerMenu.containerId,
                busGen,
                cur.openCloseSeq(),
                cur.inventoryRevision(),
                true,
                null,
                List.of(),
                List.of(),
                "External container menu is open; self inventory menu is unavailable"
            );
        }
        ServerLevel companionLevel = companion.serverLevel();
        return observeSelfInventoryMenu(
            companion, companionLevel, null, null, List.of(), 0L, evidenceBus, menuSession
        );
    }

    public InventoryMenuView observeSelfInventoryMenu(
        @Nullable CompanionPlayer companion,
        @Nullable ServerLevel companionLevel,
        @Nullable BlockPosDto openPos,
        @Nullable String openDim,
        @Nullable List<BlockPosDto> openCluster,
        long openMenuGen,
        @Nullable PacketEvidenceBus evidenceBus,
        @Nullable MenuSession menuSession
    ) {
        if (menuSession == null) {
            return new InventoryMenuView(
                false, MenuSession.Kind.TRANSITIONAL_UNKNOWN.wire(), null,
                -1, 0L, 0L, 0L, true, null, List.of(), List.of(), "MenuSession unavailable"
            );
        }
        MenuSession.Snapshot snap = menuSession.sync(
            companion, companionLevel, openPos, openDim, openCluster, openMenuGen, evidenceBus
        );
        ItemStack carried = (companion != null && companion.containerMenu != null)
            ? companion.containerMenu.getCarried()
            : ItemStack.EMPTY;
        boolean carriedEmpty = carried == null || carried.isEmpty();
        if (!snap.isSelfInventory() || companion == null || companion.inventoryMenu == null) {
            String reason = !snap.reason().isBlank()
                ? snap.reason()
                : (snap.isExternalContainer()
                    ? "External container menu is open; self inventory menu is unavailable"
                    : "Self inventory menu is unavailable");
            return unavailableSelfView(snap, true, reason);
        }
        ItemView carriedView = carriedEmpty ? null : toItemView(-1, carried);
        AbstractContainerMenu invMenu = companion.inventoryMenu;
        List<SelfMenuSlotView> mainSlots = new ArrayList<>(27);
        List<SelfMenuSlotView> hotbarSlots = new ArrayList<>(9);
        int size = invMenu.slots == null ? 0 : invMenu.slots.size();
        for (int i = 9; i < Math.min(36, size); i++) {
            Slot slot = invMenu.slots.get(i);
            ItemStack stack = slot.getItem();
            ItemView itemView = (stack == null || stack.isEmpty()) ? null : toItemView(i, stack);
            int maxStack = (stack == null || stack.isEmpty()) ? slot.getMaxStackSize() : slot.getMaxStackSize(stack);
            boolean mayPickup = slot.mayPickup(companion);
            boolean swapAllowed = carriedEmpty && slot.container == companion.getInventory() && mayPickup;
            mainSlots.add(new SelfMenuSlotView(
                i, "main", null, itemView, maxStack, mayPickup, swapAllowed, slot.getClass().getSimpleName()
            ));
        }
        for (int i = 36; i < Math.min(45, size); i++) {
            Slot slot = invMenu.slots.get(i);
            ItemStack stack = slot.getItem();
            ItemView itemView = (stack == null || stack.isEmpty()) ? null : toItemView(i, stack);
            int maxStack = (stack == null || stack.isEmpty()) ? slot.getMaxStackSize() : slot.getMaxStackSize(stack);
            boolean mayPickup = slot.mayPickup(companion);
            boolean swapAllowed = carriedEmpty && slot.container == companion.getInventory() && mayPickup;
            hotbarSlots.add(new SelfMenuSlotView(
                i, "hotbar", i - 36, itemView, maxStack, mayPickup, swapAllowed, slot.getClass().getSimpleName()
            ));
        }
        return new InventoryMenuView(
            true,
            MenuSession.Kind.SELF_INVENTORY.wire(),
            snap.selfViewId(),
            0,
            0L,
            snap.openCloseSeq(),
            snap.inventoryRevision(),
            carriedEmpty,
            carriedView,
            mainSlots,
            hotbarSlots,
            ""
        );
    }

    private static InventoryMenuView unavailableSelfView(
        MenuSession.Snapshot snap,
        boolean carriedEmpty,
        String reason
    ) {
        return new InventoryMenuView(
            false,
            snap.kind().wire(),
            null,
            snap.containerId(),
            snap.menuGeneration(),
            snap.openCloseSeq(),
            snap.inventoryRevision(),
            carriedEmpty,
            null,
            List.of(),
            List.of(),
            reason
        );
    }

    static List<MenuSlotObservation> snapshotMenuSlots(
        AbstractContainerMenu menu,
        Container companionInventory,
        @Nullable Player companion,
        ItemStack carried
    ) {
        ItemStack held = companion != null ? companion.getMainHandItem() : ItemStack.EMPTY;
        return snapshotMenuSlots(menu, companionInventory, companion, carried, held);
    }

    static List<MenuSlotObservation> snapshotMenuSlots(
        AbstractContainerMenu menu,
        Container companionInventory,
        @Nullable Player companion,
        ItemStack carried,
        @Nullable ItemStack held
    ) {
        List<MenuSlotObservation> slots = new ArrayList<>(menu.slots.size());
        CompanionPlayer cp = (companion instanceof CompanionPlayer c) ? c : null;
        for (int i = 0; i < menu.slots.size(); i++) {
            Slot slot = menu.slots.get(i);
            String ownerKind = (slot.container == companionInventory) ? "player" : "container";
            ItemStack stack = slot.getItem();
            ItemView itemView = stack.isEmpty() ? null : toItemView(i, stack);
            int maxStackSize = stack.isEmpty() ? slot.getMaxStackSize() : slot.getMaxStackSize(stack);
            boolean mayPickup = companion != null && slot.mayPickup(companion);
            // may_place_carried / may_place_held apply strictly to the live carried / main-hand stack.
            boolean mayPlaceCarried = carried != null && !carried.isEmpty() && slot.mayPlace(carried);
            boolean mayPlaceHeld = held != null && !held.isEmpty() && slot.mayPlace(held);
            Map<String, String> reasonsByType = new LinkedHashMap<>();
            if (cp != null) {
                for (ClickType ct : EXTERNAL_CONFIRM_CLICK_TYPES) {
                    String reason = MenuTransfers.classifyExternalSlotGateReason(cp, menu, i, ct);
                    if (reason != null) {
                        reasonsByType.put(ct.name(), reason);
                    }
                }
            }
            String confirmReason = reasonsByType.get("PICKUP");
            if (confirmReason == null && !reasonsByType.isEmpty()) {
                confirmReason = reasonsByType.values().iterator().next();
            }
            slots.add(new MenuSlotObservation(
                i,
                ownerKind,
                itemView,
                maxStackSize,
                mayPickup,
                mayPlaceCarried,
                slot.getClass().getSimpleName(),
                confirmReason,
                reasonsByType,
                mayPlaceHeld
            ));
        }
        return List.copyOf(slots);
    }

    public List<ItemView> observeInventory(@Nullable ServerPlayer companion, @Nullable String itemFilter) {
        List<ItemView> inv = CompanionLifecycle.snapshotInventory(companion);
        if (itemFilter == null || itemFilter.isBlank()) {
            return inv;
        }
        return inv.stream().filter(it -> itemFilter.equals(it.itemId())).toList();
    }

    public List<RecipeSummary> observeRecipes(MinecraftServer server, @Nullable String itemFilter) {
        List<RecipeSummary> results = new ArrayList<>();
        var registryAccess = server.registryAccess();
        int cap = 64;
        for (Recipe<?> recipe : server.getRecipeManager().getRecipes()) {
            ItemStack out = recipe.getResultItem(registryAccess);
            if (out.isEmpty()) continue;
            String outId = PacketEvidenceBus.itemIdOf(out);
            if (itemFilter != null && !itemFilter.isBlank() && !itemFilter.equals(outId)) {
                continue;
            }
            var typeKey = ForgeRegistries.RECIPE_TYPES.getKey(recipe.getType());
            results.add(new RecipeSummary(
                recipe.getId().toString(),
                typeKey == null ? "unknown" : typeKey.toString(),
                outId,
                out.getCount()
            ));
            if (results.size() >= cap) break;
        }
        return List.copyOf(results);
    }

    /**
     * Answers Doc 12's three distinct recipe questions using RecipeLookup:
     * 1. recipeExists, 2. ingredientsReady / missingIngredients, 3. workstationRequired / craftableHere.
     * Never mutates inventory or loads unloaded chunks.
     */
    public RecipeQueryResult observeRecipes(
        ServerLevel level,
        @Nullable CompanionPlayer companion,
        @Nullable String recipeId,
        @Nullable String itemId,
        @Nullable String itemTag,
        @Nullable String preferredType,
        int requestedCount,
        @Nullable Map<String, Integer> unreservedCounts,
        int workstationRadius
    ) {
        List<ItemStack> stacks = new ArrayList<>();
        Map<String, Integer> derivedCounts = new HashMap<>();
        if (companion != null) {
            for (ItemStack st : companion.getInventory().items) {
                if (st != null && !st.isEmpty()) {
                    stacks.add(st);
                    derivedCounts.merge(PacketEvidenceBus.itemIdOf(st), st.getCount(), Integer::sum);
                }
            }
            for (ItemStack st : companion.getInventory().offhand) {
                if (st != null && !st.isEmpty()) {
                    stacks.add(st);
                    derivedCounts.merge(PacketEvidenceBus.itemIdOf(st), st.getCount(), Integer::sum);
                }
            }
        }
        Map<String, Integer> effectiveCounts = unreservedCounts != null ? unreservedCounts : derivedCounts;
        BlockPosDto origin = companion != null ? BlockPosDto.from(companion.blockPosition()) : null;
        RecipeLookup.LookupResult lookup = RecipeLookup.lookup(
            level,
            recipeId,
            itemId,
            itemTag,
            preferredType,
            Math.max(1, requestedCount),
            effectiveCounts,
            stacks,
            origin,
            accessPolicy,
            workstationRadius <= 0 ? RecipeLookup.DEFAULT_WORKSTATION_RADIUS : workstationRadius
        );
        return RecipeQueryResult.fromLookup(lookup);
    }

    /**
     * Bounded read-only block scan in already-loaded chunks only (for underground/occluded ores and blocks).
     * Never triggers chunk loading and omits blocks protected by AccessPolicy in the current dimension.
     */
    public BlockScanResult observeBlocks(
        ServerLevel level,
        BlockPosDto center,
        int requestedRadius,
        int requestedVerticalRadius,
        @Nullable String blockIdFilter,
        @Nullable String blockTagFilter,
        int requestedLimit
    ) {
        int radius = clampScanRadius(requestedRadius);
        int vRadius = clampScanRadius(requestedVerticalRadius);
        int limit = clampScanLimit(requestedLimit);
        String dimensionId = AccessPolicy.dimensionIdOf(level);
        String normId = normalizeLower(blockIdFilter);
        String normTag = normalizeTagFilter(blockTagFilter);
        String cleanId = normId.isEmpty() ? null : normId;
        String cleanTag = normTag.isEmpty() ? null : normTag;

        if (normId.isEmpty() && normTag.isEmpty()) {
            return observeExposedBlockPalette(level, center, Math.min(radius, 12), Math.min(vRadius, 8), limit, dimensionId);
        }

        Block exactBlock = null;
        if (!normId.isEmpty()) {
            ResourceLocation rl = ResourceLocation.tryParse(normId);
            if (rl == null || !ForgeRegistries.BLOCKS.containsKey(rl)) {
                return new BlockScanResult(center, radius, vRadius, dimensionId, cleanId, cleanTag, 0, 0, 0, false, List.of());
            }
            exactBlock = ForgeRegistries.BLOCKS.getValue(rl);
        }
        Set<Block> tagAllowed = normTag.isEmpty() ? null : collectTaggedObjects(ForgeRegistries.BLOCKS, normTag);
        if (tagAllowed != null && tagAllowed.isEmpty()) {
            return new BlockScanResult(center, radius, vRadius, dimensionId, cleanId, cleanTag, 0, 0, 0, false, List.of());
        }

        int minY = Math.max(level.getMinBuildHeight(), center.y() - vRadius);
        int maxY = Math.min(level.getMaxBuildHeight() - 1, center.y() + vRadius);
        int minCx = (center.x() - radius) >> 4;
        int maxCx = (center.x() + radius) >> 4;
        int minCz = (center.z() - radius) >> 4;
        int maxCz = (center.z() + radius) >> 4;

        Comparator<BlockScanEntry> farthestFirst = Comparator
            .comparingDouble(BlockScanEntry::distance).reversed()
            .thenComparing(Comparator.comparingInt((BlockScanEntry e) -> e.pos().x()).reversed())
            .thenComparing(Comparator.comparingInt((BlockScanEntry e) -> e.pos().y()).reversed())
            .thenComparing(Comparator.comparingInt((BlockScanEntry e) -> e.pos().z()).reversed());
        PriorityQueue<BlockScanEntry> topClosest = new PriorityQueue<>(limit + 1, farthestFirst);

        int scannedChunks = 0;
        int skippedUnloadedChunks = 0;
        int skippedProtected = 0;
        boolean truncated = false;
        BlockPos.MutableBlockPos cursor = new BlockPos.MutableBlockPos();

        for (int cx = minCx; cx <= maxCx; cx++) {
            for (int cz = minCz; cz <= maxCz; cz++) {
                if (!level.getChunkSource().hasChunk(cx, cz)) {
                    skippedUnloadedChunks++;
                    continue;
                }
                LevelChunk chunk = level.getChunkSource().getChunkNow(cx, cz);
                if (chunk == null) {
                    skippedUnloadedChunks++;
                    continue;
                }
                scannedChunks++;

                int x0 = Math.max(center.x() - radius, cx << 4);
                int x1 = Math.min(center.x() + radius, (cx << 4) + 15);
                int z0 = Math.max(center.z() - radius, cz << 4);
                int z1 = Math.min(center.z() + radius, (cz << 4) + 15);

                for (int x = x0; x <= x1; x++) {
                    for (int z = z0; z <= z1; z++) {
                        for (int y = minY; y <= maxY; y++) {
                            cursor.set(x, y, z);
                            BlockState state = chunk.getBlockState(cursor);
                            if (state.isAir()) {
                                continue;
                            }
                            Block block = state.getBlock();
                            if (exactBlock != null && block != exactBlock) {
                                continue;
                            }
                            if (tagAllowed != null && !tagAllowed.contains(block)) {
                                continue;
                            }
                            BlockPosDto dto = new BlockPosDto(x, y, z);
                            if (accessPolicy.isBlockProtectedForModify(dimensionId, dto)
                                || (block instanceof ChestBlock
                                    && accessPolicy.checkContainerAccess(level, dto) != AccessPolicy.ContainerAccess.ALLOWED)) {
                                skippedProtected++;
                                continue;
                            }
                            double dist = dto.distanceTo(center.x() + 0.5, center.y() + 0.5, center.z() + 0.5);
                            BlockScanEntry entry = new BlockScanEntry(dto, blockIdOf(state), dimensionId, dist);
                            if (topClosest.size() < limit) {
                                topClosest.add(entry);
                            } else if (farthestFirst.compare(entry, topClosest.peek()) > 0) {
                                topClosest.poll();
                                topClosest.add(entry);
                                truncated = true;
                            } else {
                                truncated = true;
                            }
                        }
                    }
                }
            }
        }

        List<BlockScanEntry> sorted = new ArrayList<>(topClosest);
        sorted.sort(farthestFirst.reversed());
        return new BlockScanResult(
            center, radius, vRadius, dimensionId, cleanId, cleanTag,
            scannedChunks, skippedUnloadedChunks, skippedProtected, truncated, List.copyOf(sorted)
        );
    }

    private BlockScanResult observeExposedBlockPalette(
        ServerLevel level,
        BlockPosDto center,
        int radius,
        int vRadius,
        int limit,
        String dimensionId
    ) {
        int minY = Math.max(level.getMinBuildHeight(), center.y() - vRadius);
        int maxY = Math.min(level.getMaxBuildHeight() - 1, center.y() + vRadius);
        int minCx = (center.x() - radius) >> 4;
        int maxCx = (center.x() + radius) >> 4;
        int minCz = (center.z() - radius) >> 4;
        int maxCz = (center.z() + radius) >> 4;

        int scannedChunks = 0;
        int skippedUnloadedChunks = 0;
        int skippedProtected = 0;
        Map<String, int[]> countsById = new HashMap<>();
        Map<String, BlockScanEntry> nearestById = new HashMap<>();
        BlockPos.MutableBlockPos cursor = new BlockPos.MutableBlockPos();
        BlockPos.MutableBlockPos neighbor = new BlockPos.MutableBlockPos();

        for (int cx = minCx; cx <= maxCx; cx++) {
            for (int cz = minCz; cz <= maxCz; cz++) {
                if (!level.getChunkSource().hasChunk(cx, cz)) {
                    skippedUnloadedChunks++;
                    continue;
                }
                LevelChunk chunk = level.getChunkSource().getChunkNow(cx, cz);
                if (chunk == null) {
                    skippedUnloadedChunks++;
                    continue;
                }
                scannedChunks++;
                int x0 = Math.max(center.x() - radius, cx << 4);
                int x1 = Math.min(center.x() + radius, (cx << 4) + 15);
                int z0 = Math.max(center.z() - radius, cz << 4);
                int z1 = Math.min(center.z() + radius, (cz << 4) + 15);
                for (int x = x0; x <= x1; x++) {
                    for (int z = z0; z <= z1; z++) {
                        for (int y = minY; y <= maxY; y++) {
                            cursor.set(x, y, z);
                            BlockState state = chunk.getBlockState(cursor);
                            if (state.isAir() || isPaletteBackgroundBlock(state)) {
                                continue;
                            }
                            if (!isExposedInLoadedChunks(level, chunk, cx, cz, x, y, z, neighbor)) {
                                continue;
                            }
                            BlockPosDto dto = new BlockPosDto(x, y, z);
                            if (state.getBlock() instanceof ChestBlock
                                && accessPolicy.checkContainerAccess(level, dto) != AccessPolicy.ContainerAccess.ALLOWED) {
                                skippedProtected++;
                                continue;
                            }
                            String blockId = blockIdOf(state);
                            double dist = dto.distanceTo(center.x() + 0.5, center.y() + 0.5, center.z() + 0.5);
                            countsById.computeIfAbsent(blockId, k -> new int[1])[0]++;
                            BlockScanEntry prev = nearestById.get(blockId);
                            if (prev == null || dist < prev.distance()) {
                                nearestById.put(blockId, new BlockScanEntry(dto, blockId, dimensionId, dist));
                            }
                        }
                    }
                }
            }
        }

        List<BlockPaletteEntry> allPalette = new ArrayList<>(nearestById.size());
        for (Map.Entry<String, BlockScanEntry> entry : nearestById.entrySet()) {
            String blockId = entry.getKey();
            BlockScanEntry nearest = entry.getValue();
            int count = countsById.get(blockId)[0];
            allPalette.add(new BlockPaletteEntry(blockId, count, nearest.pos(), nearest.distance()));
        }
        allPalette.sort(Comparator.comparingDouble(BlockPaletteEntry::nearestDistance)
            .thenComparing(BlockPaletteEntry::blockId));
        boolean truncated = allPalette.size() > limit;
        List<BlockPaletteEntry> cappedPalette = truncated ? List.copyOf(allPalette.subList(0, limit)) : List.copyOf(allPalette);
        List<BlockScanEntry> representatives = new ArrayList<>(cappedPalette.size());
        for (BlockPaletteEntry pe : cappedPalette) {
            representatives.add(new BlockScanEntry(pe.nearestPos(), pe.blockId(), dimensionId, pe.nearestDistance()));
        }
        return new BlockScanResult(
            center, radius, vRadius, dimensionId, null, null,
            scannedChunks, skippedUnloadedChunks, skippedProtected, truncated,
            List.copyOf(representatives), cappedPalette
        );
    }

    private static boolean isPaletteBackgroundBlock(BlockState state) {
        return state.is(BlockTags.BASE_STONE_OVERWORLD)
            || state.is(BlockTags.BASE_STONE_NETHER)
            || state.is(Blocks.END_STONE)
            || state.is(Blocks.BEDROCK)
            || state.is(Blocks.DIRT);
    }

    private static boolean isExposedInLoadedChunks(
        ServerLevel level,
        LevelChunk homeChunk,
        int homeCx,
        int homeCz,
        int x,
        int y,
        int z,
        BlockPos.MutableBlockPos cursor
    ) {
        int minY = level.getMinBuildHeight();
        int maxY = level.getMaxBuildHeight() - 1;
        for (Direction dir : Direction.values()) {
            int nx = x + dir.getStepX();
            int ny = y + dir.getStepY();
            int nz = z + dir.getStepZ();
            if (ny < minY || ny > maxY) {
                continue;
            }
            int ncx = nx >> 4;
            int ncz = nz >> 4;
            LevelChunk targetChunk = (ncx == homeCx && ncz == homeCz)
                ? homeChunk
                : (level.getChunkSource().hasChunk(ncx, ncz) ? level.getChunkSource().getChunkNow(ncx, ncz) : null);
            if (targetChunk == null) {
                continue;
            }
            cursor.set(nx, ny, nz);
            BlockState ns = targetChunk.getBlockState(cursor);
            if (ns.isAir() || !ns.canOcclude()) {
                return true;
            }
        }
        return false;
    }

    /**
     * Compact local ASCII + structured grid of the companion's OWN open menu slots and/or immediate loaded terrain.
     * Private containers and protected zones are strictly masked as PRIVATE; unloaded chunks are marked UNLOADED ('?').
     * Never captures owner screen or reads another player's inventory.
     */
    public SchematicObservation observeSchematic(
        @Nullable ServerLevel level,
        @Nullable CompanionPlayer companion,
        @Nullable BlockPosDto openPos,
        @Nullable PacketEvidenceBus evidenceBus,
        int requestedRadius,
        boolean includeTerrain,
        boolean includeMenu
    ) {
        return observeSchematic(level, companion, openPos, null,
            evidenceBus == null ? 0L : evidenceBus.getCurrentMenuGeneration(), evidenceBus, requestedRadius, includeTerrain, includeMenu);
    }

    public SchematicObservation observeSchematic(
        @Nullable ServerLevel level,
        @Nullable CompanionPlayer companion,
        @Nullable BlockPosDto openPos,
        @Nullable String openDim,
        long expectedMenuGen,
        @Nullable PacketEvidenceBus evidenceBus,
        int requestedRadius,
        boolean includeTerrain,
        boolean includeMenu
    ) {
        int radius = Math.max(1, Math.min(requestedRadius <= 0 ? 4 : requestedRadius, MAX_SCHEMATIC_RADIUS));
        String dimensionId = AccessPolicy.dimensionIdOf(level);
        boolean companionInLevel = companion != null
            && !companion.isRemoved()
            && AccessPolicy.dimensionIdOf(companion.serverLevel()).equals(dimensionId);
        BlockPosDto origin = companionInLevel ? BlockPosDto.from(companion.blockPosition()) : null;

        boolean menuOpen = false;
        boolean menuMaskedPrivate = false;
        String menuAscii = null;
        List<SchematicMenuCell> menuSlots = List.of();
        if (includeMenu) {
            boolean isNonInvOpen = companion != null
                && companion.containerMenu != null
                && companion.containerMenu != companion.inventoryMenu;
            if (isNonInvOpen) {
                // Always authorize the companion's open menu against the companion's own level, never query `level`.
                ServerLevel companionLevel = !companion.isRemoved() ? companion.serverLevel() : null;
                MenuObservation menuObs = observeMenu(companion, companionLevel, openPos, openDim, expectedMenuGen, evidenceBus);
                if (menuObs.openPos() == null) {
                    menuOpen = true;
                    menuMaskedPrivate = true;
                    menuAscii = formatMenuAscii(List.of(), true);
                } else {
                    menuOpen = menuObs.menuOpen();
                    if (menuOpen) {
                        List<SchematicMenuCell> cells = new ArrayList<>(menuObs.slots().size());
                        for (MenuSlotObservation s : menuObs.slots()) {
                            cells.add(new SchematicMenuCell(
                                s.index(),
                                s.ownerKind(),
                                s.item() == null ? null : s.item().itemId(),
                                s.item() == null ? 0 : s.item().count(),
                                s.mayPickup(),
                                s.mayPlaceCarried()
                            ));
                        }
                        menuSlots = List.copyOf(cells);
                        menuAscii = formatMenuAscii(menuSlots, false);
                    }
                }
            }
        }

        String terrainAscii = null;
        List<List<String>> terrainGrid = List.of();
        if (includeTerrain && level != null && origin != null) {
            int size = radius * 2 + 1;
            List<List<String>> rows = new ArrayList<>(size);
            BlockPos.MutableBlockPos feet = new BlockPos.MutableBlockPos();
            BlockPos.MutableBlockPos head = new BlockPos.MutableBlockPos();
            BlockPos.MutableBlockPos below = new BlockPos.MutableBlockPos();
            for (int dz = -radius; dz <= radius; dz++) {
                List<String> row = new ArrayList<>(size);
                for (int dx = -radius; dx <= radius; dx++) {
                    int x = origin.x() + dx;
                    int y = origin.y();
                    int z = origin.z() + dz;
                    int cx = x >> 4;
                    int cz = z >> 4;
                    if (!level.getChunkSource().hasChunk(cx, cz)) {
                        row.add("UNLOADED");
                        continue;
                    }
                    LevelChunk chunk = level.getChunkSource().getChunkNow(cx, cz);
                    if (chunk == null) {
                        row.add("UNLOADED");
                        continue;
                    }
                    feet.set(x, y, z);
                    head.set(x, y + 1, z);
                    below.set(x, y - 1, z);
                    BlockPosDto feetDto = new BlockPosDto(x, y, z);
                    BlockPosDto headDto = new BlockPosDto(x, y + 1, z);
                    BlockState feetState = chunk.getBlockState(feet);
                    BlockEntity feetBe = chunk.getBlockEntity(feet);
                    boolean isProtected = accessPolicy.isBlockProtectedForModify(dimensionId, feetDto)
                        || accessPolicy.isBlockProtectedForModify(dimensionId, headDto);
                    if (!isProtected && feetBe != null && isDiscoverableContainer(feetBe)) {
                        AccessPolicy.ContainerAccess ca = accessPolicy.checkContainerAccess(level, feetDto);
                        isProtected = ca == AccessPolicy.ContainerAccess.PRIVATE_DENIED
                            || ca == AccessPolicy.ContainerAccess.ZONE_DENIED;
                    }
                    if (!isProtected) {
                        BlockEntity headBe = chunk.getBlockEntity(head);
                        if (headBe != null && isDiscoverableContainer(headBe)) {
                            AccessPolicy.ContainerAccess ca = accessPolicy.checkContainerAccess(level, headDto);
                            isProtected = ca == AccessPolicy.ContainerAccess.PRIVATE_DENIED
                                || ca == AccessPolicy.ContainerAccess.ZONE_DENIED;
                        }
                    }
                    if (isProtected) {
                        row.add(maskProtectedCell(true, "CONTAINER"));
                        continue;
                    }
                    if (dx == 0 && dz == 0) {
                        row.add("COMPANION");
                        continue;
                    }
                    BlockState headState = chunk.getBlockState(head);
                    BlockState belowState = chunk.getBlockState(below);
                    row.add(classifySchematicCell(level, feet, head, below, feetState, headState, belowState, feetBe));
                }
                rows.add(List.copyOf(row));
            }
            terrainGrid = List.copyOf(rows);
            terrainAscii = formatTerrainAscii(terrainGrid);
        }

        String scope = (includeTerrain && includeMenu) ? "both" : (includeMenu ? "menu" : "terrain");
        return new SchematicObservation(
            scope,
            dimensionId,
            origin,
            radius,
            menuOpen,
            menuMaskedPrivate,
            menuAscii,
            menuSlots,
            terrainAscii,
            terrainGrid,
            SCHEMATIC_LEGEND
        );
    }

    private static String classifySchematicCell(
        ServerLevel level,
        BlockPos feet,
        BlockPos head,
        BlockPos below,
        BlockState feetState,
        BlockState headState,
        BlockState belowState,
        @Nullable BlockEntity feetBe
    ) {
        if (TerrainSnapshot.isHazardBlock(feetState)
            || TerrainSnapshot.isHazardBlock(headState)
            || TerrainSnapshot.isHazardBlock(belowState)) {
            return "HAZARD";
        }
        if (feetState.getFluidState().is(Fluids.WATER) || feetState.getFluidState().is(Fluids.FLOWING_WATER)) {
            return "WATER";
        }
        if (feetState.getBlock() instanceof DoorBlock || feetState.getBlock() instanceof FenceGateBlock) {
            return "DOOR";
        }
        if (feetBe != null && isDiscoverableContainer(feetBe)) {
            return "CONTAINER";
        }
        if (!feetState.getCollisionShape(level, feet).isEmpty()
            || !headState.getCollisionShape(level, head).isEmpty()) {
            return "SOLID";
        }
        if (belowState.getCollisionShape(level, below).isEmpty()) {
            return "DROP";
        }
        return "OPEN";
    }

    /**
     * On-demand paginated catalog search across items, blocks, recipes, and tags.
     * Never touches chunks, BlockEntities, or private container contents.
     */
    public CatalogObservation observeCatalog(
        MinecraftServer server,
        @Nullable String kind,
        @Nullable String query,
        @Nullable String modId,
        @Nullable String tagFilter,
        @Nullable String detail,
        int limit,
        int offset
    ) {
        String normKind = normalizeCatalogKind(kind);
        String normQuery = normalizeLower(query);
        String normMod = normalizeLower(modId);
        String normTag = normalizeTagFilter(tagFilter);
        String normDetail = "full".equalsIgnoreCase(detail == null ? "" : detail.trim()) ? "full" : "summary";
        int clampedLimit = clampCatalogLimit(limit);
        int clampedOffset = Math.max(0, offset);
        boolean full = "full".equals(normDetail);

        return switch (normKind) {
            case "items" -> observeItemsCatalog(server, normQuery, normMod, normTag, full, normDetail, clampedLimit, clampedOffset);
            case "blocks" -> observeBlocksCatalog(normQuery, normMod, normTag, full, normDetail, clampedLimit, clampedOffset);
            case "recipes" -> observeRecipesCatalog(server, normQuery, normMod, normTag, full, normDetail, clampedLimit, clampedOffset);
            case "tags" -> observeTagsCatalog(normQuery, normMod, normTag, full, normDetail, clampedLimit, clampedOffset);
            default -> throw new IllegalArgumentException("Unsupported catalog kind: " + kind);
        };
    }

    private CatalogObservation observeItemsCatalog(
        MinecraftServer server,
        String normQuery,
        String normMod,
        String normTag,
        boolean full,
        String normDetail,
        int limit,
        int offset
    ) {
        Set<Item> tagAllowed = normTag.isEmpty() ? null : collectTaggedObjects(ForgeRegistries.ITEMS, normTag);
        List<Map.Entry<String, Item>> matched = new ArrayList<>();
        for (Map.Entry<net.minecraft.resources.ResourceKey<Item>, Item> e : ForgeRegistries.ITEMS.getEntries()) {
            ResourceLocation rl = e.getKey().location();
            String id = rl.toString();
            Item item = e.getValue();
            if (!matchesCatalogFilter(id, rl.getNamespace(), normQuery, normMod)) continue;
            if (tagAllowed != null && !tagAllowed.contains(item)) continue;
            matched.add(Map.entry(id, item));
        }
        matched.sort(Map.Entry.comparingByKey());

        List<Map.Entry<String, Item>> page = slicePage(matched, offset, limit);
        Map<String, List<String>> recipeOutputs = new HashMap<>();
        Map<String, List<String>> recipeInputs = new HashMap<>();
        if (full && !page.isEmpty()) {
            Set<String> pageIds = new HashSet<>(page.size());
            for (var entry : page) {
                pageIds.add(entry.getKey());
            }
            indexRecipesForItems(server, pageIds, recipeOutputs, recipeInputs);
        }

        List<Map<String, Object>> out = new ArrayList<>(page.size());
        for (var entry : page) {
            String id = entry.getKey();
            Item item = entry.getValue();
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("id", id);
            m.put("max_stack_size", item.getMaxStackSize());
            if (full) {
                m.put("max_damage", item.getMaxDamage());
                m.put("tags", tagsForItem(item, MAX_TAGS_PER_ENTRY));
                m.put("recipe_outputs", recipeOutputs.getOrDefault(id, List.of()));
                m.put("recipe_inputs", recipeInputs.getOrDefault(id, List.of()));
            }
            out.add(m);
        }
        return new CatalogObservation("items", normDetail, matched.size(), offset, limit, offset + page.size() < matched.size(), List.copyOf(out));
    }

    private CatalogObservation observeBlocksCatalog(
        String normQuery,
        String normMod,
        String normTag,
        boolean full,
        String normDetail,
        int limit,
        int offset
    ) {
        Set<Block> tagAllowed = normTag.isEmpty() ? null : collectTaggedObjects(ForgeRegistries.BLOCKS, normTag);
        List<Map.Entry<String, Block>> matched = new ArrayList<>();
        for (Map.Entry<net.minecraft.resources.ResourceKey<Block>, Block> e : ForgeRegistries.BLOCKS.getEntries()) {
            ResourceLocation rl = e.getKey().location();
            String id = rl.toString();
            Block block = e.getValue();
            if (!matchesCatalogFilter(id, rl.getNamespace(), normQuery, normMod)) continue;
            if (tagAllowed != null && !tagAllowed.contains(block)) continue;
            matched.add(Map.entry(id, block));
        }
        matched.sort(Map.Entry.comparingByKey());

        List<Map.Entry<String, Block>> page = slicePage(matched, offset, limit);
        List<Map<String, Object>> out = new ArrayList<>(page.size());
        for (var entry : page) {
            Block block = entry.getValue();
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("id", entry.getKey());
            if (full) {
                Item asItem = block.asItem();
                if (asItem != Items.AIR) {
                    ResourceLocation itemKey = ForgeRegistries.ITEMS.getKey(asItem);
                    if (itemKey != null) {
                        m.put("item_id", itemKey.toString());
                    }
                }
                m.put("destroy_time", block.defaultDestroyTime());
                m.put("tags", tagsForBlock(block, MAX_TAGS_PER_ENTRY));
            }
            out.add(m);
        }
        return new CatalogObservation("blocks", normDetail, matched.size(), offset, limit, offset + page.size() < matched.size(), List.copyOf(out));
    }

    private CatalogObservation observeRecipesCatalog(
        MinecraftServer server,
        String normQuery,
        String normMod,
        String normTag,
        boolean full,
        String normDetail,
        int limit,
        int offset
    ) {
        RegistryAccess registryAccess = server.registryAccess();
        Set<Item> tagAllowed = normTag.isEmpty() ? null : collectTaggedObjects(ForgeRegistries.ITEMS, normTag);
        List<Recipe<?>> matched = new ArrayList<>();
        for (Recipe<?> recipe : server.getRecipeManager().getRecipes()) {
            ItemStack out = recipe.getResultItem(registryAccess);
            if (out.isEmpty()) continue;
            ResourceLocation rid = recipe.getId();
            String recipeId = rid.toString();
            String outId = PacketEvidenceBus.itemIdOf(out);
            ResourceLocation outRl = ForgeRegistries.ITEMS.getKey(out.getItem());
            String outNs = outRl == null ? "" : outRl.getNamespace();

            if (!normQuery.isEmpty()
                && !recipeId.toLowerCase(Locale.ROOT).contains(normQuery)
                && !outId.toLowerCase(Locale.ROOT).contains(normQuery)) {
                continue;
            }
            if (!normMod.isEmpty()
                && !normMod.equals(rid.getNamespace().toLowerCase(Locale.ROOT))
                && !normMod.equals(outNs.toLowerCase(Locale.ROOT))) {
                continue;
            }
            if (tagAllowed != null && !recipeMatchesTag(recipe, out.getItem(), tagAllowed)) {
                continue;
            }
            matched.add(recipe);
        }
        matched.sort(Comparator.comparing(r -> r.getId().toString()));

        List<Recipe<?>> page = slicePage(matched, offset, limit);
        List<Map<String, Object>> out = new ArrayList<>(page.size());
        for (Recipe<?> recipe : page) {
            ItemStack res = recipe.getResultItem(registryAccess);
            var typeKey = ForgeRegistries.RECIPE_TYPES.getKey(recipe.getType());
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("recipe_id", recipe.getId().toString());
            m.put("type", typeKey == null ? "unknown" : typeKey.toString());
            m.put("result_item_id", PacketEvidenceBus.itemIdOf(res));
            m.put("result_count", res.getCount());
            if (full) {
                List<List<String>> inputs = new ArrayList<>();
                for (Ingredient ing : recipe.getIngredients()) {
                    if (inputs.size() >= MAX_RECIPE_INPUTS) break;
                    if (ing.isEmpty()) continue;
                    List<String> opts = new ArrayList<>();
                    for (ItemStack st : ing.getItems()) {
                        if (opts.size() >= MAX_ITEMS_PER_INGREDIENT) break;
                        String id = PacketEvidenceBus.itemIdOf(st);
                        if (!"minecraft:air".equals(id) && !opts.contains(id)) {
                            opts.add(id);
                        }
                    }
                    if (!opts.isEmpty()) {
                        inputs.add(List.copyOf(opts));
                    }
                }
                m.put("inputs", List.copyOf(inputs));
            }
            out.add(m);
        }
        return new CatalogObservation("recipes", normDetail, matched.size(), offset, limit, offset + page.size() < matched.size(), List.copyOf(out));
    }

    private CatalogObservation observeTagsCatalog(
        String normQuery,
        String normMod,
        String normTag,
        boolean full,
        String normDetail,
        int limit,
        int offset
    ) {
        List<TagEntryCandidate> matched = new ArrayList<>();
        collectTagCandidates(ForgeRegistries.ITEMS, "item", normQuery, normMod, normTag, full, matched);
        collectTagCandidates(ForgeRegistries.BLOCKS, "block", normQuery, normMod, normTag, full, matched);
        matched.sort(Comparator.comparing(TagEntryCandidate::tag).thenComparing(TagEntryCandidate::domain));

        List<TagEntryCandidate> page = slicePage(matched, offset, limit);
        List<Map<String, Object>> out = new ArrayList<>(page.size());
        for (TagEntryCandidate c : page) {
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("tag", c.tag());
            m.put("domain", c.domain());
            m.put("size", c.size());
            if (full) {
                m.put("members", c.sampleMembers());
            }
            out.add(m);
        }
        return new CatalogObservation("tags", normDetail, matched.size(), offset, limit, offset + page.size() < matched.size(), List.copyOf(out));
    }

    private static <T> void collectTagCandidates(
        IForgeRegistry<T> registry,
        String domain,
        String normQuery,
        String normMod,
        String normTag,
        boolean full,
        List<TagEntryCandidate> out
    ) {
        ITagManager<T> tagManager = registry.tags();
        if (tagManager == null) {
            return;
        }
        for (TagKey<T> tagKey : tagManager.getTagNames().toList()) {
            ResourceLocation rl = tagKey.location();
            String id = rl.toString();
            if (!matchesCatalogFilter(id, rl.getNamespace(), normQuery, normMod)) continue;
            if (!normTag.isEmpty() && !matchesTagKey(rl, normTag)) continue;
            ITag<T> tag = tagManager.getTag(tagKey);
            List<String> members = List.of();
            if (full) {
                List<String> collected = new ArrayList<>();
                for (T val : tag) {
                    ResourceLocation key = registry.getKey(val);
                    if (key != null) {
                        collected.add(key.toString());
                    }
                }
                collected.sort(Comparator.naturalOrder());
                members = collected.size() > MAX_TAG_MEMBERS
                    ? List.copyOf(collected.subList(0, MAX_TAG_MEMBERS))
                    : List.copyOf(collected);
            }
            out.add(new TagEntryCandidate(id, domain, tag.size(), members));
        }
    }

    private static void indexRecipesForItems(
        MinecraftServer server,
        Set<String> pageItemIds,
        Map<String, List<String>> outputsByItem,
        Map<String, List<String>> inputsByItem
    ) {
        RegistryAccess registryAccess = server.registryAccess();
        for (Recipe<?> recipe : server.getRecipeManager().getRecipes()) {
            String rid = recipe.getId().toString();
            ItemStack out = recipe.getResultItem(registryAccess);
            if (!out.isEmpty()) {
                String outId = PacketEvidenceBus.itemIdOf(out);
                if (pageItemIds.contains(outId)) {
                    appendBoundedUnique(outputsByItem, outId, rid, MAX_RECIPES_PER_ITEM);
                }
            }
            for (Ingredient ing : recipe.getIngredients()) {
                if (ing.isEmpty()) continue;
                for (ItemStack st : ing.getItems()) {
                    String inId = PacketEvidenceBus.itemIdOf(st);
                    if (pageItemIds.contains(inId)) {
                        appendBoundedUnique(inputsByItem, inId, rid, MAX_RECIPES_PER_ITEM);
                    }
                }
            }
        }
    }

    private static void appendBoundedUnique(Map<String, List<String>> map, String key, String value, int max) {
        List<String> list = map.computeIfAbsent(key, k -> new ArrayList<>(max));
        if (list.size() < max && !list.contains(value)) {
            list.add(value);
        }
    }

    private static boolean recipeMatchesTag(Recipe<?> recipe, Item outItem, Set<Item> tagAllowed) {
        if (tagAllowed.contains(outItem)) {
            return true;
        }
        for (Ingredient ing : recipe.getIngredients()) {
            for (ItemStack st : ing.getItems()) {
                if (tagAllowed.contains(st.getItem())) {
                    return true;
                }
            }
        }
        return false;
    }

    private static <T> Set<T> collectTaggedObjects(IForgeRegistry<T> registry, String normTag) {
        Set<T> matched = new HashSet<>();
        ITagManager<T> tagManager = registry.tags();
        if (tagManager == null) {
            return matched;
        }
        for (TagKey<T> tagKey : tagManager.getTagNames().toList()) {
            if (matchesTagKey(tagKey.location(), normTag)) {
                for (T val : tagManager.getTag(tagKey)) {
                    matched.add(val);
                }
            }
        }
        return matched;
    }

    private static List<String> tagsForItem(Item item, int max) {
        return ForgeRegistries.ITEMS.getHolder(item)
            .map(holder -> holder.tags().map(t -> t.location().toString()).sorted().limit(max).toList())
            .orElse(List.of());
    }

    private static List<String> tagsForBlock(Block block, int max) {
        return ForgeRegistries.BLOCKS.getHolder(block)
            .map(holder -> holder.tags().map(t -> t.location().toString()).sorted().limit(max).toList())
            .orElse(List.of());
    }

    @Nullable
    private static StorageReadResult readStorageReadOnly(
        ServerLevel level,
        BlockPos pos,
        BlockState state,
        @Nullable BlockEntity be
    ) {
        if (state.getBlock() instanceof ChestBlock chestBlock) {
            if (isChestPartnerLoaded(level, pos, state)) {
                Container combined = ChestBlock.getContainer(chestBlock, state, level, pos, true);
                if (combined != null) {
                    return readFromContainer(combined);
                }
            } else {
                // Guard partner chunk: never load an unloaded half of a double chest.
                return (be instanceof Container c) ? readFromContainer(c) : null;
            }
            if (be instanceof ChestBlockEntity cbe) {
                return readFromContainer(cbe);
            }
        }
        if (be == null) {
            return null;
        }
        return resolveHandlerOrContainer(
            side -> be.getCapability(ForgeCapabilities.ITEM_HANDLER, side).resolve().orElse(null),
            (be instanceof Container c) ? c : null
        );
    }

    static boolean isChestPartnerLoaded(ServerLevel level, BlockPos pos, BlockState state) {
        ChestType type = state.getValue(ChestBlock.TYPE);
        if (type == ChestType.SINGLE) {
            return true;
        }
        BlockPos partner = pos.relative(ChestBlock.getConnectedDirection(state));
        return level.getChunkSource().hasChunk(partner.getX() >> 4, partner.getZ() >> 4);
    }

    record StorageSelection(@Nullable IItemHandler handler, @Nullable Container container, String capabilitySource) {}

    static StorageSelection selectStorage(
        Function<Direction, IItemHandler> handlerLookup,
        @Nullable Container fallbackContainer
    ) {
        IItemHandler handler = findPositiveSlotItemHandler(handlerLookup);
        if (handler != null) {
            return new StorageSelection(handler, null, "item_handler");
        }
        if (fallbackContainer != null) {
            return new StorageSelection(null, fallbackContainer, "container");
        }
        return new StorageSelection(null, null, "none");
    }

    @Nullable
    static StorageReadResult resolveHandlerOrContainer(
        Function<Direction, IItemHandler> handlerLookup,
        @Nullable Container fallbackContainer
    ) {
        StorageSelection selected = selectStorage(handlerLookup, fallbackContainer);
        if (selected.handler() != null) {
            return readFromItemHandler(selected.handler());
        }
        if (selected.container() != null) {
            return readFromContainer(selected.container());
        }
        return null;
    }

    private static boolean isDiscoverableContainer(BlockEntity be) {
        if (be instanceof Container) {
            return true;
        }
        if (be.getBlockState().getBlock() instanceof ChestBlock) {
            return false;
        }
        return findPositiveSlotItemHandler(
            side -> be.getCapability(ForgeCapabilities.ITEM_HANDLER, side).resolve().orElse(null)
        ) != null;
    }

    @Nullable
    static IItemHandler findPositiveSlotItemHandler(
        Function<Direction, IItemHandler> handlerLookup
    ) {
        IItemHandler nullSide = handlerLookup.apply(null);
        if (nullSide != null && nullSide.getSlots() > 0) {
            return nullSide;
        }
        for (Direction dir : Direction.values()) {
            IItemHandler side = handlerLookup.apply(dir);
            if (side != null && side.getSlots() > 0) {
                return side;
            }
        }
        return null;
    }

    static int maxSlotLimit(IItemHandler handler) {
        int slots = handler.getSlots();
        int maxLimit = 0;
        for (int slot = 0; slot < slots; slot++) {
            int slotLimit = handler.getSlotLimit(slot);
            if (slotLimit > maxLimit) {
                maxLimit = slotLimit;
            }
        }
        return maxLimit;
    }

    static StorageReadResult readFromItemHandler(IItemHandler handler) {
        int slots = handler.getSlots();
        int maxLimit = maxSlotLimit(handler);
        List<ItemView> items = new ArrayList<>();
        for (int slot = 0; slot < slots; slot++) {
            ItemStack st = handler.getStackInSlot(slot);
            if (!st.isEmpty()) {
                items.add(toItemView(slot, st));
            }
        }
        return new StorageReadResult(List.copyOf(items), maxLimit, "item_handler");
    }

    static StorageReadResult readFromContainer(Container container) {
        int size = container.getContainerSize();
        int limit = container.getMaxStackSize();
        List<ItemView> items = new ArrayList<>();
        for (int slot = 0; slot < size; slot++) {
            ItemStack st = container.getItem(slot);
            if (!st.isEmpty()) {
                items.add(toItemView(slot, st));
            }
        }
        return new StorageReadResult(List.copyOf(items), limit, "container");
    }

    static String normalizeCatalogKind(@Nullable String kind) {
        if (kind == null || kind.isBlank()) {
            return "items";
        }
        String norm = kind.trim().toLowerCase(Locale.ROOT);
        return switch (norm) {
            case "items", "blocks", "recipes", "tags" -> norm;
            default -> throw new IllegalArgumentException("Unsupported catalog kind: " + kind);
        };
    }

    public static int clampScanRadius(int radius) {
        if (radius <= 0) {
            return DEFAULT_SCAN_RADIUS;
        }
        return Math.min(radius, MAX_SCAN_RADIUS);
    }

    public static int clampScanLimit(int limit) {
        if (limit <= 0) {
            return DEFAULT_SCAN_LIMIT;
        }
        return Math.min(limit, MAX_SCAN_LIMIT);
    }

    public static boolean matchesBlockScanFilter(
        String blockId,
        Set<String> blockTags,
        @Nullable String blockIdFilter,
        @Nullable String blockTagFilter
    ) {
        String normId = normalizeLower(blockIdFilter);
        String normTag = normalizeTagFilter(blockTagFilter);
        if (normId.isEmpty() && normTag.isEmpty()) {
            return false;
        }
        if (!normId.isEmpty() && !normalizeLower(blockId).equals(normId)) {
            return false;
        }
        if (!normTag.isEmpty()) {
            boolean tagMatched = false;
            for (String tag : blockTags) {
                ResourceLocation rl = ResourceLocation.tryParse(tag);
                if (rl != null && matchesTagKey(rl, normTag)) {
                    tagMatched = true;
                    break;
                }
            }
            if (!tagMatched) {
                return false;
            }
        }
        return true;
    }

    public static String maskProtectedCell(boolean isProtected, String normalLabel) {
        return isProtected ? "PRIVATE" : normalLabel;
    }

    public static String formatTerrainAscii(List<List<String>> grid) {
        StringBuilder sb = new StringBuilder();
        for (int r = 0; r < grid.size(); r++) {
            if (r > 0) sb.append('\n');
            List<String> row = grid.get(r);
            for (String cell : row) {
                sb.append(schematicSymbolOf(cell));
            }
        }
        return sb.toString();
    }

    private static char schematicSymbolOf(String label) {
        if (label == null) return '?';
        return switch (label) {
            case "COMPANION" -> '@';
            case "PRIVATE" -> 'P';
            case "UNLOADED" -> '?';
            case "HAZARD" -> '!';
            case "WATER" -> '~';
            case "DOOR" -> 'D';
            case "CONTAINER" -> 'C';
            case "SOLID" -> '#';
            case "DROP" -> '_';
            case "OPEN" -> '.';
            default -> '?';
        };
    }

    public static String formatMenuAscii(List<SchematicMenuCell> slots, boolean maskedPrivate) {
        if (maskedPrivate) {
            return "PRIVATE";
        }
        if (slots == null || slots.isEmpty()) {
            return "(empty)";
        }
        StringBuilder sb = new StringBuilder();
        String currentKind = null;
        int col = 0;
        for (SchematicMenuCell cell : slots) {
            if (!cell.ownerKind().equals(currentKind)) {
                if (sb.length() > 0) sb.append('\n');
                currentKind = cell.ownerKind();
                sb.append(currentKind).append(':');
                col = 0;
            }
            if (col % 9 == 0) {
                sb.append('\n');
            } else {
                sb.append(' ');
            }
            if (cell.itemId() == null || cell.count() <= 0) {
                sb.append('[').append(cell.slotIndex()).append(":.]");
            } else {
                String shortId = cell.itemId().startsWith("minecraft:")
                    ? cell.itemId().substring("minecraft:".length())
                    : cell.itemId();
                sb.append('[').append(cell.slotIndex()).append(':').append(shortId).append('x').append(cell.count()).append(']');
            }
            col++;
        }
        return sb.toString();
    }

    static int clampCatalogLimit(int limit) {
        if (limit <= 0) {
            return DEFAULT_CATALOG_LIMIT;
        }
        return Math.min(limit, MAX_CATALOG_LIMIT);
    }

    static boolean matchesCatalogFilter(String id, String namespace, String normQuery, String normMod) {
        if (!normMod.isEmpty() && !normMod.equals(namespace.toLowerCase(Locale.ROOT))) {
            return false;
        }
        return normQuery.isEmpty() || id.toLowerCase(Locale.ROOT).contains(normQuery);
    }

    static boolean matchesTagKey(ResourceLocation tagLocation, String normTag) {
        if (normTag.contains(":")) {
            return tagLocation.toString().toLowerCase(Locale.ROOT).equals(normTag);
        }
        return tagLocation.getPath().toLowerCase(Locale.ROOT).equals(normTag);
    }

    static <T> List<T> slicePage(List<T> sorted, int offset, int limit) {
        if (offset >= sorted.size() || limit <= 0) {
            return List.of();
        }
        return sorted.subList(offset, Math.min(sorted.size(), offset + limit));
    }

    private static String normalizeLower(@Nullable String s) {
        return s == null ? "" : s.trim().toLowerCase(Locale.ROOT);
    }

    private static String normalizeTagFilter(@Nullable String tagFilter) {
        String s = normalizeLower(tagFilter);
        return s.startsWith("#") ? s.substring(1) : s;
    }

    private static ItemView toItemView(int slot, ItemStack st) {
        return new ItemView(
            slot,
            PacketEvidenceBus.itemIdOf(st),
            st.getCount(),
            st.getMaxStackSize(),
            st.getDamageValue(),
            st.getMaxDamage(),
            st.hasTag() ? Integer.toHexString(st.getTag().hashCode()) : ""
        );
    }

    public static String blockIdOf(BlockState state) {
        var key = ForgeRegistries.BLOCKS.getKey(state.getBlock());
        return key == null ? "minecraft:air" : key.toString();
    }
}
