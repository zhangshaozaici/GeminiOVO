package io.github.zhangshaozaici.geminiovo.perception;

import io.github.zhangshaozaici.geminiovo.companion.CompanionLifecycle;
import io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer;
import io.github.zhangshaozaici.geminiovo.evidence.PacketEvidenceBus;
import io.github.zhangshaozaici.geminiovo.interaction.MenuSession;
import io.github.zhangshaozaici.geminiovo.interaction.MenuTransfers;
import io.github.zhangshaozaici.geminiovo.interaction.RecipeLookup;
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto;
import io.github.zhangshaozaici.geminiovo.model.ItemView;
import io.github.zhangshaozaici.geminiovo.model.FluidView;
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
import net.minecraft.world.item.crafting.RecipeManager;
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
import net.minecraft.world.level.chunk.LevelChunkSection;
import net.minecraft.world.level.material.Fluids;
import net.minecraft.world.phys.AABB;
import net.minecraftforge.common.capabilities.ForgeCapabilities;
import net.minecraftforge.items.IItemHandler;
import net.minecraftforge.items.SlotItemHandler;
import net.minecraftforge.registries.ForgeRegistries;
import net.minecraftforge.registries.IForgeRegistry;
import net.minecraftforge.registries.tags.ITag;
import net.minecraftforge.registries.tags.ITagManager;

import javax.annotation.Nullable;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.HashMap;
import java.util.HashSet;
import java.util.IdentityHashMap;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.PriorityQueue;
import java.util.Set;
import java.util.TreeMap;
import java.util.TreeSet;
import java.util.function.BooleanSupplier;
import java.util.function.Function;
import java.util.function.Predicate;
import java.util.function.Supplier;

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
        String dimensionId,
        @Nullable FluidView fluids
    ) {
        public ContainerObservation {
            capabilitySource = (capabilitySource == null || capabilitySource.isBlank()) ? "none" : capabilitySource;
            dimensionId = AccessPolicy.normalizeDimension(dimensionId);
        }

        public ContainerObservation(BlockPosDto pos, String blockId, String state, String access,
            @Nullable List<ItemView> items, int slotLimit, String capabilitySource, String dimensionId) {
            this(pos, blockId, state, access, items, slotLimit, capabilitySource, dimensionId, null);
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
        boolean mayPlaceHeld,
        @Nullable String blockedReason,
        @Nullable Integer sourceSlot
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
            this(index, ownerKind, item, maxStackSize, mayPickup, mayPlaceCarried, slotClass, confirmReason, confirmReasonByClickType, false, null, null);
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
            this(index, ownerKind, item, maxStackSize, mayPickup, mayPlaceCarried, slotClass, null, Map.of(), false, null, null);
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
        String containerClass,
        @Nullable String blockedReason,
        @Nullable String transferBlockedReason
    ) {
        public MenuObservation {
            containerClass = containerClass == null ? "" : containerClass;
        }

        public MenuObservation(
            boolean menuOpen, int containerId, long menuGeneration, @Nullable BlockPosDto openPos,
            @Nullable ItemView carried, List<MenuSlotObservation> slots, Map<Integer, Integer> dataSlots,
            String progressKnown, String containerClass
        ) {
            this(menuOpen, containerId, menuGeneration, openPos, carried, slots, dataSlots, progressKnown,
                containerClass, null, null);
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

    private record IndexedItem(
        String id,
        String idLower,
        String namespaceLower,
        Item item,
        int maxStackSize,
        int maxDamage
    ) {}

    private record IndexedBlock(
        String id,
        String idLower,
        String namespaceLower,
        Block block
    ) {}

    private record IndexedRecipe(
        String recipeId,
        String recipeIdLower,
        String recipeNamespaceLower,
        String typeId,
        Item resultItem,
        String resultItemId,
        String resultItemIdLower,
        String resultNamespaceLower,
        int resultCount,
        Recipe<?> recipe
    ) {}

    private record RecipeIndex(
        Map<String, List<IndexedRecipe>> byResultId,
        List<IndexedRecipe> sortedCatalogEntries
    ) {}

    private record ItemRecipeRefs(
        Map<String, List<String>> outputsByItem,
        Map<String, List<String>> inputsByItem
    ) {}

    private record IndexedTag(
        String tag,
        String tagLower,
        String namespaceLower,
        String pathLower,
        String domain,
        int size,
        @Nullable TagKey<Item> itemTagKey,
        @Nullable TagKey<Block> blockTagKey
    ) {}

    public static final class LoadedChunkCache<C> {
        private static final Object ABSENT = new Object();
        private final java.util.function.BiFunction<Integer, Integer, C> loader;
        private final Map<Long, Object> cache = new HashMap<>();

        public LoadedChunkCache(java.util.function.BiFunction<Integer, Integer, C> loader) {
            this.loader = loader;
        }

        public static LoadedChunkCache<LevelChunk> forLevel(ServerLevel level) {
            return new LoadedChunkCache<>((cx, cz) ->
                level.getChunkSource().hasChunk(cx, cz) ? level.getChunkSource().getChunkNow(cx, cz) : null
            );
        }

        @SuppressWarnings("unchecked")
        @Nullable
        public C getLoadedChunk(int cx, int cz) {
            long key = ((long) cx << 32) ^ (cz & 0xffffffffL);
            Object hit = cache.get(key);
            if (hit != null) {
                return hit == ABSENT ? null : (C) hit;
            }
            C loaded = loader.apply(cx, cz);
            cache.put(key, loaded == null ? ABSENT : loaded);
            return loaded;
        }

        public int cachedChunkCount() {
            return cache.size();
        }
    }

    public static final class ReloadScopedCache<T> {
        @Nullable private Object serverRef;
        @Nullable private Object resourcesRef;
        @Nullable private Object recipeManagerRef;
        @Nullable private Object registryAccessRef;
        @Nullable private T value;

        public synchronized T getOrBuild(
            @Nullable Object server,
            @Nullable Object resources,
            @Nullable Object recipeManager,
            @Nullable Object registryAccess,
            Supplier<T> builder
        ) {
            if (value != null
                && serverRef == server
                && resourcesRef == resources
                && recipeManagerRef == recipeManager
                && registryAccessRef == registryAccess) {
                return value;
            }
            T built = builder.get();
            this.serverRef = server;
            this.resourcesRef = resources;
            this.recipeManagerRef = recipeManager;
            this.registryAccessRef = registryAccess;
            this.value = built;
            return built;
        }

        public synchronized void invalidate() {
            serverRef = null;
            resourcesRef = null;
            recipeManagerRef = null;
            registryAccessRef = null;
            value = null;
        }
    }

    private static final class StaticIndexEpoch {
        private final RecipeManager recipeManager;
        private final RegistryAccess registryAccess;
        @Nullable private RecipeIndex recipeIndex;
        @Nullable private ItemRecipeRefs itemRecipeRefs;
        @Nullable private List<IndexedItem> sortedItems;
        @Nullable private List<IndexedBlock> sortedBlocks;
        @Nullable private List<IndexedTag> sortedTags;
        private final Map<IndexedTag, List<String>> tagMembersCache = new HashMap<>();
        private final Map<String, Set<Item>> itemTagObjectsCache = new HashMap<>();
        private final Map<String, Set<Block>> blockTagObjectsCache = new HashMap<>();

        StaticIndexEpoch(RecipeManager recipeManager, RegistryAccess registryAccess) {
            this.recipeManager = recipeManager;
            this.registryAccess = registryAccess;
        }

        synchronized RecipeIndex recipes() {
            if (recipeIndex == null) {
                recipeIndex = buildRecipeIndex(recipeManager, registryAccess);
            }
            return recipeIndex;
        }

        synchronized ItemRecipeRefs itemRecipeRefs() {
            if (itemRecipeRefs == null) {
                itemRecipeRefs = buildItemRecipeRefs(recipeManager, registryAccess);
            }
            return itemRecipeRefs;
        }

        synchronized List<IndexedItem> sortedItems() {
            if (sortedItems == null) {
                sortedItems = buildItemCatalogIndex();
            }
            return sortedItems;
        }

        synchronized List<IndexedBlock> sortedBlocks() {
            if (sortedBlocks == null) {
                sortedBlocks = buildBlockCatalogIndex();
            }
            return sortedBlocks;
        }

        synchronized List<IndexedTag> sortedTags() {
            if (sortedTags == null) {
                sortedTags = buildTagCatalogIndex();
            }
            return sortedTags;
        }

        synchronized List<String> tagSampleMembers(IndexedTag tag) {
            return tagMembersCache.computeIfAbsent(tag, StaticIndexEpoch::resolveTagSampleMembers);
        }

        synchronized Set<Item> itemTagObjects(String normTag) {
            return itemTagObjectsCache.computeIfAbsent(
                normTag,
                t -> Set.copyOf(collectTaggedObjects(ForgeRegistries.ITEMS, t))
            );
        }

        synchronized Set<Block> blockTagObjects(String normTag) {
            return blockTagObjectsCache.computeIfAbsent(
                normTag,
                t -> Set.copyOf(collectTaggedObjects(ForgeRegistries.BLOCKS, t))
            );
        }

        private static List<String> resolveTagSampleMembers(IndexedTag tag) {
            if (tag.itemTagKey() != null) {
                return collectTagMemberSample(ForgeRegistries.ITEMS, tag.itemTagKey());
            }
            if (tag.blockTagKey() != null) {
                return collectTagMemberSample(ForgeRegistries.BLOCKS, tag.blockTagKey());
            }
            return List.of();
        }
    }

    private final AccessPolicy accessPolicy;
    private final OwnerRegistry ownerRegistry;
    private final ObservationStore store;
    @Nullable
    private final EnvironmentMemory environmentMemory;
    private final ReloadScopedCache<StaticIndexEpoch> staticIndexCache = new ReloadScopedCache<>();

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

    public void invalidateStaticCaches() {
        staticIndexCache.invalidate();
        RecipeLookup.invalidateOutputIndex();
    }

    private StaticIndexEpoch staticIndexFor(MinecraftServer server) {
        Object resources = server.getServerResources();
        RecipeManager recipeManager = server.getRecipeManager();
        RegistryAccess registryAccess = server.registryAccess();
        return staticIndexCache.getOrBuild(
            server,
            resources,
            recipeManager,
            registryAccess,
            () -> new StaticIndexEpoch(recipeManager, registryAccess)
        );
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
        FluidView fluids = StorageViews.block(be);
        StorageReadResult read = readStorageReadOnly(level, mcPos, state, be);
        if (read == null) {
            if (environmentMemory != null) {
                environmentMemory.removeCluster(dimensionId, List.of(pos));
            }
            if (fluids != null) {
                return new ContainerObservation(pos, blockId, "loaded", "allowed", List.of(), 0, "none", dimensionId, fluids);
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
            pos, blockId, "loaded", "allowed", filtered, read.slotLimit(), read.capabilitySource(), dimensionId, fluids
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
        AccessPolicy.DimensionModifySnapshot modifySnapshot =
            accessPolicy.snapshotModifyForDimension(AccessPolicy.dimensionIdOf(level));
        boolean noProtections = modifySnapshot.isEmpty();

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
                    String wireAccess;
                    if (noProtections) {
                        wireAccess = "allowed";
                    } else {
                        AccessPolicy.ContainerAccess access = accessPolicy.checkContainerAccess(level, dto);
                        wireAccess = (access == AccessPolicy.ContainerAccess.ALLOWED) ? "allowed" : "private_denied";
                    }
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
        if (!menuOpen) {
            ItemStack carried = menu.getCarried();
            ItemView carriedView = carried.isEmpty() ? null : StorageViews.item(-1, carried);
            return new MenuObservation(false, menu.containerId, 0L, null, carriedView, List.of(), Map.of(), "unknown", "");
        }

        int containerId = menu.containerId;
        long menuGeneration = evidenceBus != null ? evidenceBus.getCurrentMenuGeneration() : 0L;
        String blocker = MenuSession.externalViewBlocker(
            menu, accessPolicy, companionLevel, openPos, openDim, expectedMenuGen, evidenceBus);
        if (blocker != null) {
            return new MenuObservation(true, containerId, menuGeneration, null, null, List.of(), Map.of(), "unknown", "",
                blocker, null);
        }
        ItemStack carried = menu.getCarried();
        ItemView carriedView = carried.isEmpty() ? null : StorageViews.item(-1, carried);
        String transferBlocker = MenuTransfers.ownershipIssue(menu, companion);
        // Only the unsided block view can be associated with an exact menu reader. The
        // container summary may select a sided fallback and never grants menu access.
        IItemHandler blockView = null;
        if (transferBlocker != null && menu.slots.stream().anyMatch(SlotItemHandler.class::isInstance)) {
            BlockEntity source = companionLevel.getBlockEntity(openPos.toBlockPos());
            if (source != null) blockView = source.getCapability(ForgeCapabilities.ITEM_HANDLER, null).resolve().orElse(null);
        }
        List<MenuSlotObservation> slots = snapshotMenuSlots(menu, companion.getInventory(), companion, carried,
            companion.getMainHandItem(), transferBlocker, blockView);
        Map<Integer, Integer> dataSlots = readKnownMenuData(menu);
        String progressKnown = progressKnownOf(dataSlots);
        return new MenuObservation(
            true, containerId, menuGeneration, openPos, carriedView, slots, dataSlots, progressKnown,
            menu.getClass().getName(), null, transferBlocker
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
        ClickType.QUICK_MOVE, ClickType.SWAP, ClickType.THROW, ClickType.PICKUP_ALL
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
        ItemView carriedView = carriedEmpty ? null : StorageViews.item(-1, carried);
        AbstractContainerMenu invMenu = companion.inventoryMenu;
        List<SelfMenuSlotView> mainSlots = new ArrayList<>(27);
        List<SelfMenuSlotView> hotbarSlots = new ArrayList<>(9);
        int size = invMenu.slots == null ? 0 : invMenu.slots.size();
        for (int i = 9; i < Math.min(36, size); i++) {
            Slot slot = invMenu.slots.get(i);
            ItemStack stack = slot.getItem();
            ItemView itemView = (stack == null || stack.isEmpty()) ? null : StorageViews.item(i, stack);
            int maxStack = (stack == null || stack.isEmpty()) ? slot.getMaxStackSize() : slot.getMaxStackSize(stack);
            boolean mayPickup = slot.mayPickup(companion);
            boolean swapAllowed = carriedEmpty && MenuTransfers.isPlayerInventorySlot(slot, companion) && mayPickup;
            mainSlots.add(new SelfMenuSlotView(
                i, "main", null, itemView, maxStack, mayPickup, swapAllowed, slot.getClass().getSimpleName()
            ));
        }
        for (int i = 36; i < Math.min(45, size); i++) {
            Slot slot = invMenu.slots.get(i);
            ItemStack stack = slot.getItem();
            ItemView itemView = (stack == null || stack.isEmpty()) ? null : StorageViews.item(i, stack);
            int maxStack = (stack == null || stack.isEmpty()) ? slot.getMaxStackSize() : slot.getMaxStackSize(stack);
            boolean mayPickup = slot.mayPickup(companion);
            boolean swapAllowed = carriedEmpty && MenuTransfers.isPlayerInventorySlot(slot, companion) && mayPickup;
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
        String issue = companion instanceof CompanionPlayer cp ? MenuTransfers.ownershipIssue(menu, cp) : null;
        return snapshotMenuSlots(menu, companionInventory, companion, carried, held, issue, null);
    }

    private static List<MenuSlotObservation> snapshotMenuSlots(
        AbstractContainerMenu menu, Container companionInventory, @Nullable Player companion,
        ItemStack carried, @Nullable ItemStack held, @Nullable String transferBlocker, @Nullable IItemHandler blockView
    ) {
        List<MenuSlotObservation> slots = new ArrayList<>(menu.slots.size());
        CompanionPlayer cp = (companion instanceof CompanionPlayer c) ? c : null;
        boolean safeStorage = cp != null && MenuTransfers.isStructurallySafeStorageMenu(menu, cp);
        for (int i = 0; i < menu.slots.size(); i++) {
            Slot slot = menu.slots.get(i);
            String ownerKind = MenuTransfers.ownerOf(slot, companionInventory).name().toLowerCase(Locale.ROOT);
            ItemStack stack = slot.getItem();
            ItemView itemView = stack.isEmpty() ? null : StorageViews.item(i, stack);
            int maxStackSize = MenuTransfers.slotLimit(slot, stack);
            String blocker = cp == null ? null : MenuTransfers.clickBlocker(cp, menu, i, ClickType.PICKUP);
            boolean writable = MenuTransfers.slotWriteIssue(slot, companionInventory, i) == null && slot.isActive();
            boolean mayPickup = writable && companion != null && slot.mayPickup(companion);
            // may_place_carried / may_place_held apply strictly to the live carried / main-hand stack.
            boolean mayPlaceCarried = writable && carried != null && !carried.isEmpty() && slot.mayPlace(carried);
            boolean mayPlaceHeld = writable && held != null && !held.isEmpty() && slot.mayPlace(held);
            Map<String, String> reasonsByType = new LinkedHashMap<>();
            if (cp != null && blocker == null && mayPickup && !safeStorage) {
                for (ClickType ct : EXTERNAL_CONFIRM_CLICK_TYPES) {
                    if (transferBlocker != null && ct != ClickType.THROW) continue;
                    String reason = MenuTransfers.layoutIssue(cp, menu, i, ct, safeStorage);
                    if (reason != null) {
                        reasonsByType.put(ct.name(), reason);
                    }
                }
            }
            String confirmReason = reasonsByType.isEmpty() ? null : reasonsByType.values().iterator().next();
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
                mayPlaceHeld,
                blocker,
                "unknown".equals(ownerKind) ? MenuTransfers.readSourceIndex(slot, blockView) : null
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

    public record RecipePage(List<RecipeSummary> entries, boolean hasMore) {}

    /** Page the reload-scoped index, stopping at the first extra match. */
    public RecipePage recipePage(MinecraftServer server, @Nullable String itemFilter, String query, int offset, int limit) {
        RecipeIndex index = staticIndexFor(server).recipes();
        List<IndexedRecipe> source = itemFilter == null || itemFilter.isBlank()
            ? index.sortedCatalogEntries() : index.byResultId().getOrDefault(itemFilter, List.of());
        List<RecipeSummary> entries = new ArrayList<>(limit);
        int skipped = 0;
        for (IndexedRecipe entry : source) {
            if (!entry.recipeIdLower().contains(query) && !entry.resultItemIdLower().contains(query)) continue;
            if (skipped++ < offset) continue;
            if (entries.size() == limit) return new RecipePage(List.copyOf(entries), true);
            entries.add(new RecipeSummary(entry.recipeId(), entry.typeId(), entry.resultItemId(), entry.resultCount()));
        }
        return new RecipePage(List.copyOf(entries), false);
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

    public interface BlockScanGrid<C, S> {
        int minBuildHeight();
        int maxBuildHeight();
        @Nullable C getLoadedChunk(int cx, int cz);
        int sectionCount(C chunk);
        int sectionIndex(C chunk, int y);
        int sectionBaseY(C chunk, int sectionIndex);
        @Nullable S getSection(C chunk, int sectionIndex);
        boolean isSectionSkipped(S section);
        @Nullable String matchingBlockIdAt(S section, int localX, int localY, int localZ);
        boolean isProtected(int x, int y, int z, String blockId);
        boolean hasNoProtections();
    }

    public enum WatchEvalStatus {
        MATCHED,
        NOT_MATCHED,
        UNKNOWN
    }

    private static final Comparator<BlockPosDto> CANONICAL_POS_ORDER = Comparator
        .comparingInt(BlockPosDto::x)
        .thenComparingInt(BlockPosDto::y)
        .thenComparingInt(BlockPosDto::z);

    public record LocalWatchScope(
        String dimensionId,
        BlockPosDto center,
        int radius,
        int verticalRadius,
        Set<String> blockIds
    ) {
        public LocalWatchScope {
            dimensionId = AccessPolicy.normalizeDimension(dimensionId);
            radius = Math.max(0, radius);
            verticalRadius = Math.max(0, verticalRadius);
            if (blockIds == null || blockIds.isEmpty()) {
                blockIds = Set.of();
            } else {
                TreeSet<String> sorted = new TreeSet<>();
                for (String id : blockIds) {
                    if (id != null && !id.isBlank()) {
                        sorted.add(id.trim().toLowerCase(Locale.ROOT));
                    }
                }
                blockIds = Collections.unmodifiableSet(new LinkedHashSet<>(sorted));
            }
        }

        public boolean contains(int x, int y, int z) {
            return Math.abs(x - center.x()) <= radius
                && Math.abs(y - center.y()) <= verticalRadius
                && Math.abs(z - center.z()) <= radius;
        }

        public boolean containsChunk(int cx, int cz) {
            int minCx = (center.x() - radius) >> 4;
            int maxCx = (center.x() + radius) >> 4;
            int minCz = (center.z() - radius) >> 4;
            int maxCz = (center.z() + radius) >> 4;
            return cx >= minCx && cx <= maxCx && cz >= minCz && cz <= maxCz;
        }

        public String scopeKey() {
            return dimensionId + "@" + center.key() + ":r" + radius + "v" + verticalRadius
                + (blockIds.isEmpty() ? "" : ":" + String.join(",", blockIds));
        }

        public static long packChunkKey(int cx, int cz) {
            return ((long) cx << 32) ^ (cz & 0xffffffffL);
        }

        public static int unpackChunkX(long key) {
            return (int) (key >> 32);
        }

        public static int unpackChunkZ(long key) {
            return (int) key;
        }
    }

    public record LocalBlockSnapshot(
        LocalWatchScope scope,
        long policyVersion,
        long lastUpdatedTick,
        boolean truncated,
        int scannedChunks,
        int cellsScanned,
        int skippedUnloadedChunks,
        int skippedProtected,
        Set<Long> unloadedChunks,
        Set<BlockPosDto> protectedPositions,
        Map<BlockPosDto, String> knownBlocks
    ) {
        public LocalBlockSnapshot {
            unloadedChunks = freezeSortedLongs(unloadedChunks);
            protectedPositions = freezeSortedPositions(protectedPositions);
            knownBlocks = freezeSortedBlockMap(knownBlocks);
            skippedUnloadedChunks = unloadedChunks.size();
            skippedProtected = protectedPositions.size();
        }

        public boolean hasUnknown() {
            return truncated || !unloadedChunks.isEmpty() || !protectedPositions.isEmpty();
        }

        public boolean contentEquals(@Nullable LocalBlockSnapshot other) {
            if (other == null) return false;
            return Objects.equals(scope, other.scope)
                && policyVersion == other.policyVersion
                && truncated == other.truncated
                && skippedUnloadedChunks == other.skippedUnloadedChunks
                && skippedProtected == other.skippedProtected
                && Objects.equals(unloadedChunks, other.unloadedChunks)
                && Objects.equals(protectedPositions, other.protectedPositions)
                && Objects.equals(knownBlocks, other.knownBlocks);
        }

        public WatchEvalStatus evaluatePresent(Set<String> targetBlockIds) {
            boolean anyFilter = targetBlockIds != null && !targetBlockIds.isEmpty();
            for (String blockId : knownBlocks.values()) {
                if (!anyFilter || targetBlockIds.contains(blockId)) {
                    return WatchEvalStatus.MATCHED;
                }
            }
            return hasUnknown() ? WatchEvalStatus.UNKNOWN : WatchEvalStatus.NOT_MATCHED;
        }

        public WatchEvalStatus evaluateChanged(@Nullable LocalBlockSnapshot baseline, Set<String> targetBlockIds) {
            if (baseline == null
                || !Objects.equals(baseline.scope(), this.scope)
                || baseline.policyVersion() != this.policyVersion) {
                return WatchEvalStatus.UNKNOWN;
            }
            boolean anyFilter = targetBlockIds != null && !targetBlockIds.isEmpty();
            TreeSet<BlockPosDto> union = new TreeSet<>(CANONICAL_POS_ORDER);
            union.addAll(baseline.knownBlocks.keySet());
            union.addAll(this.knownBlocks.keySet());
            for (BlockPosDto pos : union) {
                long ck = LocalWatchScope.packChunkKey(pos.x() >> 4, pos.z() >> 4);
                if (baseline.unloadedChunks.contains(ck) || this.unloadedChunks.contains(ck)) {
                    continue;
                }
                if (baseline.protectedPositions.contains(pos) || this.protectedPositions.contains(pos)) {
                    continue;
                }
                String oldId = baseline.knownBlocks.get(pos);
                String newId = this.knownBlocks.get(pos);
                if (!Objects.equals(oldId, newId)) {
                    if (!anyFilter
                        || (oldId != null && targetBlockIds.contains(oldId))
                        || (newId != null && targetBlockIds.contains(newId))) {
                        return WatchEvalStatus.MATCHED;
                    }
                }
            }
            return (this.hasUnknown() || baseline.hasUnknown())
                ? WatchEvalStatus.UNKNOWN
                : WatchEvalStatus.NOT_MATCHED;
        }

        private static Set<Long> freezeSortedLongs(@Nullable Set<Long> src) {
            if (src == null || src.isEmpty()) return Set.of();
            return Collections.unmodifiableSet(new LinkedHashSet<>(new TreeSet<>(src)));
        }

        private static Set<BlockPosDto> freezeSortedPositions(@Nullable Set<BlockPosDto> src) {
            if (src == null || src.isEmpty()) return Set.of();
            TreeSet<BlockPosDto> sorted = new TreeSet<>(CANONICAL_POS_ORDER);
            sorted.addAll(src);
            return Collections.unmodifiableSet(new LinkedHashSet<>(sorted));
        }

        private static Map<BlockPosDto, String> freezeSortedBlockMap(@Nullable Map<BlockPosDto, String> src) {
            if (src == null || src.isEmpty()) return Map.of();
            TreeMap<BlockPosDto, String> sorted = new TreeMap<>(CANONICAL_POS_ORDER);
            sorted.putAll(src);
            return Collections.unmodifiableMap(new LinkedHashMap<>(sorted));
        }
    }

    public static <C, S> LocalBlockSnapshot buildLocalSnapshot(
        BlockScanGrid<C, S> grid,
        LocalWatchScope scope,
        long policyVersion,
        long tick,
        int maxCells
    ) {
        int safeMaxCells = Math.max(1, maxCells);
        int minY = Math.max(grid.minBuildHeight(), scope.center().y() - scope.verticalRadius());
        int maxY = Math.min(grid.maxBuildHeight() - 1, scope.center().y() + scope.verticalRadius());
        int minCx = (scope.center().x() - scope.radius()) >> 4;
        int maxCx = (scope.center().x() + scope.radius()) >> 4;
        int minCz = (scope.center().z() - scope.radius()) >> 4;
        int maxCz = (scope.center().z() + scope.radius()) >> 4;

        TreeSet<Long> unloadedChunks = new TreeSet<>();
        TreeSet<BlockPosDto> protectedPositions = new TreeSet<>(CANONICAL_POS_ORDER);
        TreeMap<BlockPosDto, String> knownBlocks = new TreeMap<>(CANONICAL_POS_ORDER);
        boolean noProtections = grid.hasNoProtections();
        boolean truncated = false;
        int scannedChunks = 0;
        int cellsScanned = 0;

        for (int cx = minCx; cx <= maxCx; cx++) {
            int x0 = Math.max(scope.center().x() - scope.radius(), cx << 4);
            int x1 = Math.min(scope.center().x() + scope.radius(), (cx << 4) + 15);
            for (int cz = minCz; cz <= maxCz; cz++) {
                long ck = LocalWatchScope.packChunkKey(cx, cz);
                C chunk = grid.getLoadedChunk(cx, cz);
                if (chunk == null) {
                    unloadedChunks.add(ck);
                    continue;
                }
                if (truncated || minY > maxY) {
                    continue;
                }
                scannedChunks++;
                int secCount = grid.sectionCount(chunk);
                if (secCount <= 0) {
                    continue;
                }
                int sLo = Math.max(0, grid.sectionIndex(chunk, minY));
                int sHi = Math.min(secCount - 1, grid.sectionIndex(chunk, maxY));
                int z0 = Math.max(scope.center().z() - scope.radius(), cz << 4);
                int z1 = Math.min(scope.center().z() + scope.radius(), (cz << 4) + 15);
                outerChunk:
                for (int secIdx = sLo; secIdx <= sHi; secIdx++) {
                    S section = grid.getSection(chunk, secIdx);
                    if (section == null || grid.isSectionSkipped(section)) {
                        continue;
                    }
                    int secBaseY = grid.sectionBaseY(chunk, secIdx);
                    int sy0 = Math.max(minY, secBaseY);
                    int sy1 = Math.min(maxY, secBaseY + 15);
                    for (int y = sy0; y <= sy1; y++) {
                        int ly = y & 15;
                        for (int z = z0; z <= z1; z++) {
                            int lz = z & 15;
                            for (int x = x0; x <= x1; x++) {
                                if (cellsScanned >= safeMaxCells) {
                                    truncated = true;
                                    break outerChunk;
                                }
                                cellsScanned++;
                                String blockId = grid.matchingBlockIdAt(section, x & 15, ly, lz);
                                if (blockId == null) {
                                    continue;
                                }
                                BlockPosDto dto = new BlockPosDto(x, y, z);
                                if (!noProtections && grid.isProtected(x, y, z, blockId)) {
                                    protectedPositions.add(dto);
                                } else {
                                    knownBlocks.put(dto, blockId);
                                }
                            }
                        }
                    }
                }
            }
        }
        return new LocalBlockSnapshot(
            scope, policyVersion, tick, truncated, scannedChunks, cellsScanned,
            unloadedChunks.size(), protectedPositions.size(), unloadedChunks, protectedPositions, knownBlocks
        );
    }

    public static <C, S> LocalBlockSnapshot rebuildLocalSnapshotIncremental(
        @Nullable LocalBlockSnapshot previous,
        BlockScanGrid<C, S> grid,
        LocalWatchScope scope,
        long policyVersion,
        long tick,
        @Nullable Set<Long> dirtyChunks,
        @Nullable Set<BlockPosDto> dirtyPositions,
        int maxCells
    ) {
        if (previous == null
            || !Objects.equals(previous.scope(), scope)
            || previous.policyVersion() != policyVersion
            || previous.truncated()
            || (dirtyChunks == null && dirtyPositions == null)) {
            return buildLocalSnapshot(grid, scope, policyVersion, tick, maxCells);
        }
        boolean hasDirtyChunks = dirtyChunks != null && !dirtyChunks.isEmpty();
        boolean hasDirtyPositions = dirtyPositions != null && !dirtyPositions.isEmpty();
        if (!hasDirtyChunks && !hasDirtyPositions) {
            return new LocalBlockSnapshot(
                scope, policyVersion, tick, previous.truncated(), 0, 0,
                previous.skippedUnloadedChunks(), previous.skippedProtected(),
                previous.unloadedChunks(), previous.protectedPositions(), previous.knownBlocks()
            );
        }
        int safeMaxCells = Math.max(1, maxCells);
        int minY = Math.max(grid.minBuildHeight(), scope.center().y() - scope.verticalRadius());
        int maxY = Math.min(grid.maxBuildHeight() - 1, scope.center().y() + scope.verticalRadius());

        TreeSet<Long> chunksToRescan = new TreeSet<>();
        if (hasDirtyChunks) {
            for (Long ck : dirtyChunks) {
                if (ck != null && scope.containsChunk(LocalWatchScope.unpackChunkX(ck), LocalWatchScope.unpackChunkZ(ck))) {
                    chunksToRescan.add(ck);
                }
            }
        }
        List<BlockPosDto> pointPositions = new ArrayList<>();
        if (hasDirtyPositions) {
            for (BlockPosDto pos : dirtyPositions) {
                if (pos == null || !scope.contains(pos.x(), pos.y(), pos.z())) {
                    continue;
                }
                long ck = LocalWatchScope.packChunkKey(pos.x() >> 4, pos.z() >> 4);
                if (chunksToRescan.contains(ck)) {
                    continue;
                }
                if (previous.unloadedChunks().contains(ck)) {
                    chunksToRescan.add(ck);
                    continue;
                }
                pointPositions.add(pos);
            }
        }

        if (chunksToRescan.isEmpty() && pointPositions.isEmpty()) {
            return new LocalBlockSnapshot(
                scope, policyVersion, tick, previous.truncated(), 0, 0,
                previous.skippedUnloadedChunks(), previous.skippedProtected(),
                previous.unloadedChunks(), previous.protectedPositions(), previous.knownBlocks()
            );
        }

        TreeSet<Long> unloadedChunks = new TreeSet<>(previous.unloadedChunks());
        TreeSet<BlockPosDto> protectedPositions = new TreeSet<>(CANONICAL_POS_ORDER);
        protectedPositions.addAll(previous.protectedPositions());
        TreeMap<BlockPosDto, String> knownBlocks = new TreeMap<>(CANONICAL_POS_ORDER);
        knownBlocks.putAll(previous.knownBlocks());
        boolean noProtections = grid.hasNoProtections();
        Set<Long> touchedLoadedChunks = new LinkedHashSet<>();
        int cellsScanned = 0;

        for (BlockPosDto pos : pointPositions) {
            int cx = pos.x() >> 4;
            int cz = pos.z() >> 4;
            long ck = LocalWatchScope.packChunkKey(cx, cz);
            if (chunksToRescan.contains(ck)) {
                continue;
            }
            C chunk = grid.getLoadedChunk(cx, cz);
            if (chunk == null) {
                removeChunkEntries(ck, knownBlocks, protectedPositions);
                unloadedChunks.add(ck);
                chunksToRescan.add(ck);
                continue;
            }
            if (pos.y() < minY || pos.y() > maxY) {
                continue;
            }
            if (cellsScanned >= safeMaxCells) {
                return buildLocalSnapshot(grid, scope, policyVersion, tick, safeMaxCells);
            }
            touchedLoadedChunks.add(ck);
            cellsScanned++;
            knownBlocks.remove(pos);
            protectedPositions.remove(pos);
            int secCount = grid.sectionCount(chunk);
            int secIdx = grid.sectionIndex(chunk, pos.y());
            if (secIdx >= 0 && secIdx < secCount) {
                S section = grid.getSection(chunk, secIdx);
                if (section != null && !grid.isSectionSkipped(section)) {
                    String blockId = grid.matchingBlockIdAt(section, pos.x() & 15, pos.y() & 15, pos.z() & 15);
                    if (blockId != null) {
                        if (!noProtections && grid.isProtected(pos.x(), pos.y(), pos.z(), blockId)) {
                            protectedPositions.add(pos);
                        } else {
                            knownBlocks.put(pos, blockId);
                        }
                    }
                }
            }
        }

        for (long ck : chunksToRescan) {
            removeChunkEntries(ck, knownBlocks, protectedPositions);
            int cx = LocalWatchScope.unpackChunkX(ck);
            int cz = LocalWatchScope.unpackChunkZ(ck);
            C chunk = grid.getLoadedChunk(cx, cz);
            if (chunk == null) {
                unloadedChunks.add(ck);
                continue;
            }
            unloadedChunks.remove(ck);
            if (minY > maxY) {
                continue;
            }
            touchedLoadedChunks.add(ck);
            int secCount = grid.sectionCount(chunk);
            if (secCount <= 0) {
                continue;
            }
            int x0 = Math.max(scope.center().x() - scope.radius(), cx << 4);
            int x1 = Math.min(scope.center().x() + scope.radius(), (cx << 4) + 15);
            int z0 = Math.max(scope.center().z() - scope.radius(), cz << 4);
            int z1 = Math.min(scope.center().z() + scope.radius(), (cz << 4) + 15);
            int sLo = Math.max(0, grid.sectionIndex(chunk, minY));
            int sHi = Math.min(secCount - 1, grid.sectionIndex(chunk, maxY));
            for (int secIdx = sLo; secIdx <= sHi; secIdx++) {
                S section = grid.getSection(chunk, secIdx);
                if (section == null || grid.isSectionSkipped(section)) {
                    continue;
                }
                int secBaseY = grid.sectionBaseY(chunk, secIdx);
                int sy0 = Math.max(minY, secBaseY);
                int sy1 = Math.min(maxY, secBaseY + 15);
                for (int y = sy0; y <= sy1; y++) {
                    int ly = y & 15;
                    for (int z = z0; z <= z1; z++) {
                        int lz = z & 15;
                        for (int x = x0; x <= x1; x++) {
                            if (cellsScanned >= safeMaxCells) {
                                return buildLocalSnapshot(grid, scope, policyVersion, tick, safeMaxCells);
                            }
                            cellsScanned++;
                            String blockId = grid.matchingBlockIdAt(section, x & 15, ly, lz);
                            if (blockId == null) {
                                continue;
                            }
                            BlockPosDto dto = new BlockPosDto(x, y, z);
                            if (!noProtections && grid.isProtected(x, y, z, blockId)) {
                                protectedPositions.add(dto);
                            } else {
                                knownBlocks.put(dto, blockId);
                            }
                        }
                    }
                }
            }
        }
        return new LocalBlockSnapshot(
            scope, policyVersion, tick, false, touchedLoadedChunks.size(), cellsScanned,
            unloadedChunks.size(), protectedPositions.size(), unloadedChunks, protectedPositions, knownBlocks
        );
    }

    private static void removeChunkEntries(
        long chunkKey,
        Map<BlockPosDto, String> knownBlocks,
        Set<BlockPosDto> protectedPositions
    ) {
        int cx = LocalWatchScope.unpackChunkX(chunkKey);
        int cz = LocalWatchScope.unpackChunkZ(chunkKey);
        knownBlocks.keySet().removeIf(p -> (p.x() >> 4) == cx && (p.z() >> 4) == cz);
        protectedPositions.removeIf(p -> (p.x() >> 4) == cx && (p.z() >> 4) == cz);
    }

    public LocalBlockSnapshot observeLocalBlockSnapshot(
        ServerLevel level,
        LocalWatchScope scope,
        long tick,
        int maxCells
    ) {
        return observeLocalBlockSnapshotIncremental(level, null, scope, tick, null, null, maxCells);
    }

    public LocalBlockSnapshot observeLocalBlockSnapshotIncremental(
        ServerLevel level,
        @Nullable LocalBlockSnapshot previous,
        LocalWatchScope scope,
        long tick,
        @Nullable Set<Long> dirtyChunks,
        @Nullable Set<BlockPosDto> dirtyPositions,
        int maxCells
    ) {
        BlockScanGrid<LevelChunk, LevelChunkSection> liveGrid = createLocalWatchGrid(level, accessPolicy, scope.blockIds());
        return rebuildLocalSnapshotIncremental(
            previous, liveGrid, scope, store.currentVersion(), tick, dirtyChunks, dirtyPositions, maxCells
        );
    }

    public static BlockScanGrid<LevelChunk, LevelChunkSection> createLocalWatchGrid(
        ServerLevel level,
        AccessPolicy accessPolicy,
        Set<String> blockIds
    ) {
        String dimensionId = AccessPolicy.dimensionIdOf(level);
        AccessPolicy.DimensionModifySnapshot modifySnapshot = accessPolicy.snapshotModifyForDimension(dimensionId);
        boolean noProtections = modifySnapshot.isEmpty();
        boolean anyBlock = blockIds == null || blockIds.isEmpty();
        Set<Block> allowedBlocks = anyBlock ? null : resolveExactBlocks(blockIds);
        Predicate<BlockState> sectionPred = anyBlock
            ? s -> !s.isAir()
            : (allowedBlocks.isEmpty() ? s -> false : s -> !s.isAir() && allowedBlocks.contains(s.getBlock()));
        Map<Block, String> blockIdCache = new IdentityHashMap<>();
        LoadedChunkCache<LevelChunk> chunkCache = LoadedChunkCache.forLevel(level);
        return new BlockScanGrid<>() {
            @Nullable private Block lastMatchedBlock = null;

            @Override
            public int minBuildHeight() { return level.getMinBuildHeight(); }

            @Override
            public int maxBuildHeight() { return level.getMaxBuildHeight(); }

            @Override
            @Nullable
            public LevelChunk getLoadedChunk(int cx, int cz) { return chunkCache.getLoadedChunk(cx, cz); }

            @Override
            public int sectionCount(LevelChunk chunk) { return chunk.getSections().length; }

            @Override
            public int sectionIndex(LevelChunk chunk, int y) { return chunk.getSectionIndex(y); }

            @Override
            public int sectionBaseY(LevelChunk chunk, int sectionIndex) {
                return chunk.getSectionYFromSectionIndex(sectionIndex) << 4;
            }

            @Override
            @Nullable
            public LevelChunkSection getSection(LevelChunk chunk, int sectionIndex) {
                LevelChunkSection[] sections = chunk.getSections();
                return (sectionIndex >= 0 && sectionIndex < sections.length) ? sections[sectionIndex] : null;
            }

            @Override
            public boolean isSectionSkipped(LevelChunkSection section) {
                return section.hasOnlyAir() || (!anyBlock && (allowedBlocks.isEmpty() || !section.maybeHas(sectionPred)));
            }

            @Override
            @Nullable
            public String matchingBlockIdAt(LevelChunkSection section, int localX, int localY, int localZ) {
                BlockState state = section.getBlockState(localX, localY, localZ);
                if (state.isAir()) return null;
                Block block = state.getBlock();
                if (!anyBlock && !allowedBlocks.contains(block)) return null;
                lastMatchedBlock = block;
                return blockIdCache.computeIfAbsent(block, WorldObservation::blockIdOfBlock);
            }

            @Override
            public boolean isProtected(int x, int y, int z, String blockId) {
                if (modifySnapshot.isProtected(x, y, z)) return true;
                if (lastMatchedBlock instanceof ChestBlock) {
                    return accessPolicy.checkContainerAccess(level, new BlockPosDto(x, y, z))
                        != AccessPolicy.ContainerAccess.ALLOWED;
                }
                return false;
            }

            @Override
            public boolean hasNoProtections() { return noProtections; }
        };
    }

    private static Set<Block> resolveExactBlocks(Set<String> blockIds) {
        Set<Block> resolved = new HashSet<>();
        for (String id : blockIds) {
            ResourceLocation rl = ResourceLocation.tryParse(id);
            if (rl != null && ForgeRegistries.BLOCKS.containsKey(rl)) {
                resolved.add(ForgeRegistries.BLOCKS.getValue(rl));
            }
        }
        return resolved.isEmpty() ? Set.of() : Collections.unmodifiableSet(resolved);
    }

    private record ChunkScanTarget(int cx, int cz, int x0, int x1, int z0, int z1, long minHorizDistSq) {}

    /**
     * Bounded read-only block scan in already-loaded chunks only (for underground/occluded ores and blocks).
     * Uses chunk-section palette pre-filtering and safe distance pruning while strictly preserving exact
     * nearest-neighbor ordering, tie-breaking, unloaded-chunk handling, protection masking, and truncation.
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
        String exactBlockId = null;
        if (!normId.isEmpty()) {
            ResourceLocation rl = ResourceLocation.tryParse(normId);
            if (rl == null || !ForgeRegistries.BLOCKS.containsKey(rl)) {
                return new BlockScanResult(center, radius, vRadius, dimensionId, cleanId, cleanTag, 0, 0, 0, false, List.of());
            }
            exactBlock = ForgeRegistries.BLOCKS.getValue(rl);
            exactBlockId = rl.toString();
        }
        Set<Block> tagAllowed = null;
        if (!normTag.isEmpty()) {
            MinecraftServer server = level.getServer();
            tagAllowed = server != null
                ? staticIndexFor(server).blockTagObjects(normTag)
                : collectTaggedObjects(ForgeRegistries.BLOCKS, normTag);
        }
        if (tagAllowed != null && tagAllowed.isEmpty()) {
            return new BlockScanResult(center, radius, vRadius, dimensionId, cleanId, cleanTag, 0, 0, 0, false, List.of());
        }

        final Block targetExactBlock = exactBlock;
        final String targetExactBlockId = exactBlockId;
        final Set<Block> targetTagAllowed = tagAllowed;
        final boolean disjointFilters = targetExactBlock != null
            && targetTagAllowed != null
            && !targetTagAllowed.contains(targetExactBlock);
        final Predicate<BlockState> sectionPred;
        if (disjointFilters) {
            sectionPred = s -> false;
        } else if (targetExactBlock != null) {
            sectionPred = s -> !s.isAir() && s.getBlock() == targetExactBlock;
        } else {
            sectionPred = s -> !s.isAir() && targetTagAllowed.contains(s.getBlock());
        }

        AccessPolicy.DimensionModifySnapshot modifySnapshot = accessPolicy.snapshotModifyForDimension(dimensionId);
        boolean noProtections = modifySnapshot.isEmpty();
        Map<Block, String> blockIdCache = targetExactBlock == null ? new IdentityHashMap<>() : null;

        LoadedChunkCache<LevelChunk> chunkCache = LoadedChunkCache.forLevel(level);
        BlockScanGrid<LevelChunk, LevelChunkSection> liveGrid = new BlockScanGrid<>() {
            @Nullable private Block lastMatchedBlock = null;

            @Override
            public int minBuildHeight() {
                return level.getMinBuildHeight();
            }

            @Override
            public int maxBuildHeight() {
                return level.getMaxBuildHeight();
            }

            @Override
            @Nullable
            public LevelChunk getLoadedChunk(int cx, int cz) {
                return chunkCache.getLoadedChunk(cx, cz);
            }

            @Override
            public int sectionCount(LevelChunk chunk) {
                return chunk.getSections().length;
            }

            @Override
            public int sectionIndex(LevelChunk chunk, int y) {
                return chunk.getSectionIndex(y);
            }

            @Override
            public int sectionBaseY(LevelChunk chunk, int sectionIndex) {
                return chunk.getSectionYFromSectionIndex(sectionIndex) << 4;
            }

            @Override
            @Nullable
            public LevelChunkSection getSection(LevelChunk chunk, int sectionIndex) {
                LevelChunkSection[] sections = chunk.getSections();
                return (sectionIndex >= 0 && sectionIndex < sections.length) ? sections[sectionIndex] : null;
            }

            @Override
            public boolean isSectionSkipped(LevelChunkSection section) {
                return disjointFilters || section.hasOnlyAir() || !section.maybeHas(sectionPred);
            }

            @Override
            @Nullable
            public String matchingBlockIdAt(LevelChunkSection section, int localX, int localY, int localZ) {
                BlockState state = section.getBlockState(localX, localY, localZ);
                if (state.isAir()) {
                    return null;
                }
                Block block = state.getBlock();
                if (targetExactBlock != null) {
                    if (block != targetExactBlock) {
                        return null;
                    }
                    if (targetTagAllowed != null && !targetTagAllowed.contains(block)) {
                        return null;
                    }
                    lastMatchedBlock = block;
                    return targetExactBlockId;
                }
                if (targetTagAllowed != null && !targetTagAllowed.contains(block)) {
                    return null;
                }
                lastMatchedBlock = block;
                return blockIdCache.computeIfAbsent(block, WorldObservation::blockIdOfBlock);
            }

            @Override
            public boolean isProtected(int x, int y, int z, String blockId) {
                if (modifySnapshot.isProtected(x, y, z)) {
                    return true;
                }
                if (lastMatchedBlock instanceof ChestBlock) {
                    return accessPolicy.checkContainerAccess(level, new BlockPosDto(x, y, z))
                        != AccessPolicy.ContainerAccess.ALLOWED;
                }
                return false;
            }

            @Override
            public boolean hasNoProtections() {
                return noProtections;
            }
        };

        return scanBlocksWithGrid(
            liveGrid, center, radius, vRadius, dimensionId, cleanId, cleanTag, limit
        );
    }

    public static <C, S> BlockScanResult scanBlocksWithGrid(
        BlockScanGrid<C, S> grid,
        BlockPosDto center,
        int radius,
        int vRadius,
        String dimensionId,
        @Nullable String cleanId,
        @Nullable String cleanTag,
        int limit
    ) {
        int safeRadius = Math.max(0, radius);
        int safeVRadius = Math.max(0, vRadius);
        int safeLimit = Math.max(1, limit);
        int minY = Math.max(grid.minBuildHeight(), center.y() - safeVRadius);
        int maxY = Math.min(grid.maxBuildHeight() - 1, center.y() + safeVRadius);
        int minCx = (center.x() - safeRadius) >> 4;
        int maxCx = (center.x() + safeRadius) >> 4;
        int minCz = (center.z() - safeRadius) >> 4;
        int maxCz = (center.z() + safeRadius) >> 4;

        List<ChunkScanTarget> targets = new ArrayList<>((maxCx - minCx + 1) * (maxCz - minCz + 1));
        for (int cx = minCx; cx <= maxCx; cx++) {
            int x0 = Math.max(center.x() - safeRadius, cx << 4);
            int x1 = Math.min(center.x() + safeRadius, (cx << 4) + 15);
            long minDx = minAxisDist(center.x(), x0, x1);
            long minDx2 = minDx * minDx;
            for (int cz = minCz; cz <= maxCz; cz++) {
                int z0 = Math.max(center.z() - safeRadius, cz << 4);
                int z1 = Math.min(center.z() + safeRadius, (cz << 4) + 15);
                long minDz = minAxisDist(center.z(), z0, z1);
                targets.add(new ChunkScanTarget(cx, cz, x0, x1, z0, z1, minDx2 + minDz * minDz));
            }
        }
        targets.sort(Comparator.comparingLong(ChunkScanTarget::minHorizDistSq)
            .thenComparingInt(ChunkScanTarget::cx)
            .thenComparingInt(ChunkScanTarget::cz));

        Comparator<BlockScanEntry> farthestFirst = Comparator
            .comparingDouble(BlockScanEntry::distance).reversed()
            .thenComparing(Comparator.comparingInt((BlockScanEntry e) -> e.pos().x()).reversed())
            .thenComparing(Comparator.comparingInt((BlockScanEntry e) -> e.pos().y()).reversed())
            .thenComparing(Comparator.comparingInt((BlockScanEntry e) -> e.pos().z()).reversed());
        PriorityQueue<BlockScanEntry> topClosest = new PriorityQueue<>(safeLimit + 1, farthestFirst);

        int scannedChunks = 0;
        int skippedUnloadedChunks = 0;
        int skippedProtected = 0;
        boolean truncated = false;
        long worstDistSq = Long.MAX_VALUE;
        boolean noProtections = grid.hasNoProtections();

        for (ChunkScanTarget target : targets) {
            C chunk = grid.getLoadedChunk(target.cx(), target.cz());
            if (chunk == null) {
                skippedUnloadedChunks++;
                continue;
            }
            scannedChunks++;
            if (minY > maxY) {
                continue;
            }
            // Only prune farther chunks when truncation is already established and skippedProtected is guaranteed 0.
            if (truncated && topClosest.size() >= safeLimit && noProtections
                && minBoxDistSq(center, target.x0(), target.x1(), minY, maxY, target.z0(), target.z1()) > worstDistSq) {
                continue;
            }

            int secCount = grid.sectionCount(chunk);
            if (secCount <= 0) {
                continue;
            }
            int sLo = Math.max(0, grid.sectionIndex(chunk, minY));
            int sHi = Math.min(secCount - 1, grid.sectionIndex(chunk, maxY));
            if (sLo > sHi) {
                continue;
            }
            int centerSec = Math.max(sLo, Math.min(sHi, grid.sectionIndex(chunk, center.y())));
            int maxSecOff = Math.max(centerSec - sLo, sHi - centerSec);

            for (int off = 0; off <= maxSecOff; off++) {
                for (int dir = 0; dir < 2; dir++) {
                    if (off == 0 && dir == 1) {
                        continue;
                    }
                    int secIdx = dir == 0 ? (centerSec - off) : (centerSec + off);
                    if (secIdx < sLo || secIdx > sHi) {
                        continue;
                    }
                    int secBaseY = grid.sectionBaseY(chunk, secIdx);
                    int sy0 = Math.max(minY, secBaseY);
                    int sy1 = Math.min(maxY, secBaseY + 15);
                    if (sy0 > sy1) {
                        continue;
                    }
                    if (truncated && topClosest.size() >= safeLimit && noProtections
                        && minBoxDistSq(center, target.x0(), target.x1(), sy0, sy1, target.z0(), target.z1()) > worstDistSq) {
                        continue;
                    }
                    S section = grid.getSection(chunk, secIdx);
                    if (section == null || grid.isSectionSkipped(section)) {
                        continue;
                    }

                    for (int y = sy0; y <= sy1; y++) {
                        int ly = y & 15;
                        long dy = (long) y - center.y();
                        long dy2 = dy * dy;
                        for (int z = target.z0(); z <= target.z1(); z++) {
                            int lz = z & 15;
                            long dz = (long) z - center.z();
                            long dyz2 = dy2 + dz * dz;
                            for (int x = target.x0(); x <= target.x1(); x++) {
                                String blockId = grid.matchingBlockIdAt(section, x & 15, ly, lz);
                                if (blockId == null) {
                                    continue;
                                }
                                if (!noProtections && grid.isProtected(x, y, z, blockId)) {
                                    skippedProtected++;
                                    continue;
                                }
                                long dx = (long) x - center.x();
                                long distSq = dyz2 + dx * dx;
                                if (topClosest.size() >= safeLimit && distSq > worstDistSq) {
                                    truncated = true;
                                    continue;
                                }
                                BlockPosDto dto = new BlockPosDto(x, y, z);
                                double dist = Math.sqrt((double) distSq);
                                BlockScanEntry entry = new BlockScanEntry(dto, blockId, dimensionId, dist);
                                if (topClosest.size() < safeLimit) {
                                    topClosest.add(entry);
                                    if (topClosest.size() == safeLimit) {
                                        worstDistSq = distSqBetween(topClosest.peek().pos(), center);
                                    }
                                } else if (farthestFirst.compare(entry, topClosest.peek()) > 0) {
                                    topClosest.poll();
                                    topClosest.add(entry);
                                    worstDistSq = distSqBetween(topClosest.peek().pos(), center);
                                    truncated = true;
                                } else {
                                    truncated = true;
                                }
                            }
                        }
                    }
                }
            }
        }

        List<BlockScanEntry> sorted = new ArrayList<>(topClosest);
        sorted.sort(farthestFirst.reversed());
        return new BlockScanResult(
            center, safeRadius, safeVRadius, dimensionId, cleanId, cleanTag,
            scannedChunks, skippedUnloadedChunks, skippedProtected, truncated, List.copyOf(sorted)
        );
    }

    private static long minAxisDist(int coord, int min, int max) {
        if (coord < min) return (long) min - coord;
        if (coord > max) return (long) coord - max;
        return 0L;
    }

    private static long minBoxDistSq(BlockPosDto center, int x0, int x1, int y0, int y1, int z0, int z1) {
        long dx = minAxisDist(center.x(), x0, x1);
        long dy = minAxisDist(center.y(), y0, y1);
        long dz = minAxisDist(center.z(), z0, z1);
        return dx * dx + dy * dy + dz * dz;
    }

    private static long distSqBetween(BlockPosDto a, BlockPosDto b) {
        long dx = (long) a.x() - b.x();
        long dy = (long) a.y() - b.y();
        long dz = (long) a.z() - b.z();
        return dx * dx + dy * dy + dz * dz;
    }

    private BlockScanResult observeExposedBlockPalette(
        ServerLevel level,
        BlockPosDto center,
        int radius,
        int vRadius,
        int limit,
        String dimensionId
    ) {
        int minBuildY = level.getMinBuildHeight();
        int maxBuildY = level.getMaxBuildHeight() - 1;
        int minY = Math.max(minBuildY, center.y() - vRadius);
        int maxY = Math.min(maxBuildY, center.y() + vRadius);
        int minCx = (center.x() - radius) >> 4;
        int maxCx = (center.x() + radius) >> 4;
        int minCz = (center.z() - radius) >> 4;
        int maxCz = (center.z() + radius) >> 4;

        int scannedChunks = 0;
        int skippedUnloadedChunks = 0;
        int skippedProtected = 0;
        Map<String, int[]> countsById = new HashMap<>();
        Map<String, BlockScanEntry> nearestById = new HashMap<>();
        Map<Block, String> blockIdCache = new IdentityHashMap<>();
        AccessPolicy.DimensionModifySnapshot modifySnapshot = accessPolicy.snapshotModifyForDimension(dimensionId);
        boolean noProtections = modifySnapshot.isEmpty();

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
                if (minY > maxY) {
                    continue;
                }
                int x0 = Math.max(center.x() - radius, cx << 4);
                int x1 = Math.min(center.x() + radius, (cx << 4) + 15);
                int z0 = Math.max(center.z() - radius, cz << 4);
                int z1 = Math.min(center.z() + radius, (cz << 4) + 15);

                LevelChunkSection[] sections = chunk.getSections();
                if (sections.length == 0) {
                    continue;
                }
                int sLo = Math.max(0, chunk.getSectionIndex(minY));
                int sHi = Math.min(sections.length - 1, chunk.getSectionIndex(maxY));
                if (sLo > sHi) {
                    continue;
                }

                // Lazily resolve already-loaded cardinal neighbor chunks only if boundary blocks are inspected.
                LevelChunk[] cardinalNeighbors = new LevelChunk[4];
                boolean[] cardinalResolved = new boolean[4];

                for (int secIdx = sLo; secIdx <= sHi; secIdx++) {
                    LevelChunkSection section = sections[secIdx];
                    if (section == null || section.hasOnlyAir() || !section.maybeHas(WorldObservation::isPaletteCandidateState)) {
                        continue;
                    }
                    int secBaseY = chunk.getSectionYFromSectionIndex(secIdx) << 4;
                    int sy0 = Math.max(minY, secBaseY);
                    int sy1 = Math.min(maxY, secBaseY + 15);
                    for (int y = sy0; y <= sy1; y++) {
                        int ly = y & 15;
                        long dy = (long) y - center.y();
                        long dy2 = dy * dy;
                        for (int z = z0; z <= z1; z++) {
                            int lz = z & 15;
                            long dz = (long) z - center.z();
                            long dyz2 = dy2 + dz * dz;
                            for (int x = x0; x <= x1; x++) {
                                int lx = x & 15;
                                BlockState state = section.getBlockState(lx, ly, lz);
                                if (!isPaletteCandidateState(state)) {
                                    continue;
                                }
                                if (!isExposedInLoadedChunksFast(
                                    level, sections, secIdx, section, cx, cz,
                                    lx, ly, lz, y, minBuildY, maxBuildY,
                                    cardinalNeighbors, cardinalResolved
                                )) {
                                    continue;
                                }
                                Block block = state.getBlock();
                                BlockPosDto dto = new BlockPosDto(x, y, z);
                                if (!noProtections
                                    && isPaletteBlockProtected(
                                        modifySnapshot, x, y, z, block instanceof ChestBlock,
                                        () -> accessPolicy.checkContainerAccess(level, dto) == AccessPolicy.ContainerAccess.ALLOWED
                                    )) {
                                    skippedProtected++;
                                    continue;
                                }
                                String blockId = blockIdCache.computeIfAbsent(block, WorldObservation::blockIdOfBlock);
                                long dx = (long) x - center.x();
                                double dist = Math.sqrt((double) (dyz2 + dx * dx));
                                countsById.computeIfAbsent(blockId, k -> new int[1])[0]++;
                                BlockScanEntry prev = nearestById.get(blockId);
                                if (prev == null || isCloserEntry(dto, dist, prev)) {
                                    nearestById.put(blockId, new BlockScanEntry(dto, blockId, dimensionId, dist));
                                }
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

    static boolean isPaletteBlockProtected(
        @Nullable AccessPolicy.DimensionModifySnapshot modifySnapshot,
        int x,
        int y,
        int z,
        boolean isChestBlock,
        @Nullable BooleanSupplier containerAccessAllowed
    ) {
        if (modifySnapshot == null || modifySnapshot.isEmpty()) {
            return false;
        }
        if (modifySnapshot.isProtected(x, y, z)) {
            return true;
        }
        return isChestBlock && containerAccessAllowed != null && !containerAccessAllowed.getAsBoolean();
    }

    private static boolean isPaletteCandidateState(BlockState state) {
        return !state.isAir() && !isPaletteBackgroundBlock(state);
    }

    private static boolean isCloserEntry(BlockPosDto pos, double dist, BlockScanEntry prev) {
        int cmp = Double.compare(dist, prev.distance());
        if (cmp != 0) return cmp < 0;
        if (pos.x() != prev.pos().x()) return pos.x() < prev.pos().x();
        if (pos.y() != prev.pos().y()) return pos.y() < prev.pos().y();
        return pos.z() < prev.pos().z();
    }

    private static boolean isPaletteBackgroundBlock(BlockState state) {
        return state.is(BlockTags.BASE_STONE_OVERWORLD)
            || state.is(BlockTags.BASE_STONE_NETHER)
            || state.is(Blocks.END_STONE)
            || state.is(Blocks.BEDROCK)
            || state.is(Blocks.DIRT);
    }

    private static boolean isExposedInLoadedChunksFast(
        ServerLevel level,
        LevelChunkSection[] homeSections,
        int secIdx,
        LevelChunkSection homeSection,
        int homeCx,
        int homeCz,
        int lx,
        int ly,
        int lz,
        int y,
        int minBuildY,
        int maxBuildY,
        LevelChunk[] cardinalNeighbors,
        boolean[] cardinalResolved
    ) {
        if (y + 1 <= maxBuildY) {
            if (ly < 15) {
                BlockState ns = homeSection.getBlockState(lx, ly + 1, lz);
                if (ns.isAir() || !ns.canOcclude()) return true;
            } else if (secIdx + 1 < homeSections.length) {
                LevelChunkSection up = homeSections[secIdx + 1];
                if (up == null || up.hasOnlyAir()) return true;
                BlockState ns = up.getBlockState(lx, 0, lz);
                if (ns.isAir() || !ns.canOcclude()) return true;
            }
        }
        if (y - 1 >= minBuildY) {
            if (ly > 0) {
                BlockState ns = homeSection.getBlockState(lx, ly - 1, lz);
                if (ns.isAir() || !ns.canOcclude()) return true;
            } else if (secIdx - 1 >= 0) {
                LevelChunkSection down = homeSections[secIdx - 1];
                if (down == null || down.hasOnlyAir()) return true;
                BlockState ns = down.getBlockState(lx, 15, lz);
                if (ns.isAir() || !ns.canOcclude()) return true;
            }
        }
        if (lx > 0) {
            BlockState ns = homeSection.getBlockState(lx - 1, ly, lz);
            if (ns.isAir() || !ns.canOcclude()) return true;
        } else if (isNeighborSectionCellExposed(level, cardinalNeighbors, cardinalResolved, 0, homeCx - 1, homeCz, secIdx, 15, ly, lz)) {
            return true;
        }
        if (lx < 15) {
            BlockState ns = homeSection.getBlockState(lx + 1, ly, lz);
            if (ns.isAir() || !ns.canOcclude()) return true;
        } else if (isNeighborSectionCellExposed(level, cardinalNeighbors, cardinalResolved, 1, homeCx + 1, homeCz, secIdx, 0, ly, lz)) {
            return true;
        }
        if (lz > 0) {
            BlockState ns = homeSection.getBlockState(lx, ly, lz - 1);
            if (ns.isAir() || !ns.canOcclude()) return true;
        } else if (isNeighborSectionCellExposed(level, cardinalNeighbors, cardinalResolved, 2, homeCx, homeCz - 1, secIdx, lx, ly, 15)) {
            return true;
        }
        if (lz < 15) {
            BlockState ns = homeSection.getBlockState(lx, ly, lz + 1);
            if (ns.isAir() || !ns.canOcclude()) return true;
        } else if (isNeighborSectionCellExposed(level, cardinalNeighbors, cardinalResolved, 3, homeCx, homeCz + 1, secIdx, lx, ly, 0)) {
            return true;
        }
        return false;
    }

    private static boolean isNeighborSectionCellExposed(
        ServerLevel level,
        LevelChunk[] cardinalNeighbors,
        boolean[] cardinalResolved,
        int dirIdx,
        int ncx,
        int ncz,
        int secIdx,
        int nlx,
        int nly,
        int nlz
    ) {
        if (!cardinalResolved[dirIdx]) {
            cardinalResolved[dirIdx] = true;
            cardinalNeighbors[dirIdx] = level.getChunkSource().hasChunk(ncx, ncz)
                ? level.getChunkSource().getChunkNow(ncx, ncz)
                : null;
        }
        LevelChunk neighborChunk = cardinalNeighbors[dirIdx];
        if (neighborChunk == null) {
            return false;
        }
        LevelChunkSection[] nSections = neighborChunk.getSections();
        if (secIdx < 0 || secIdx >= nSections.length) {
            return false;
        }
        LevelChunkSection nSection = nSections[secIdx];
        if (nSection == null || nSection.hasOnlyAir()) {
            return true;
        }
        BlockState ns = nSection.getBlockState(nlx, nly, nlz);
        return ns.isAir() || !ns.canOcclude();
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
            var loaded = LoadedChunkCache.forLevel(level);
            var protections = accessPolicy.snapshotModifyForDimension(dimensionId);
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
                    LevelChunk chunk = loaded.getLoadedChunk(cx, cz);
                    if (chunk == null) {
                        row.add("UNLOADED");
                        continue;
                    }
                    feet.set(x, y, z);
                    head.set(x, y + 1, z);
                    below.set(x, y - 1, z);
                    BlockState feetState = chunk.getBlockState(feet);
                    BlockEntity feetBe = feetState.hasBlockEntity() ? chunk.getBlockEntity(feet) : null;
                    BlockState headState = chunk.getBlockState(head);
                    boolean isProtected = protections.isProtected(x, y, z) || protections.isProtected(x, y + 1, z);
                    if (!isProtected && feetBe != null && isDiscoverableContainer(feetBe)) {
                        AccessPolicy.ContainerAccess ca = accessPolicy.checkContainerAccess(level, new BlockPosDto(x, y, z));
                        isProtected = ca == AccessPolicy.ContainerAccess.PRIVATE_DENIED
                            || ca == AccessPolicy.ContainerAccess.ZONE_DENIED;
                    }
                    if (!isProtected) {
                        BlockEntity headBe = headState.hasBlockEntity() ? chunk.getBlockEntity(head) : null;
                        if (headBe != null && isDiscoverableContainer(headBe)) {
                            AccessPolicy.ContainerAccess ca = accessPolicy.checkContainerAccess(level, new BlockPosDto(x, y + 1, z));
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
            case "blocks" -> observeBlocksCatalog(server, normQuery, normMod, normTag, full, normDetail, clampedLimit, clampedOffset);
            case "recipes" -> observeRecipesCatalog(server, normQuery, normMod, normTag, full, normDetail, clampedLimit, clampedOffset);
            case "tags" -> observeTagsCatalog(server, normQuery, normMod, normTag, full, normDetail, clampedLimit, clampedOffset);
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
        StaticIndexEpoch epoch = staticIndexFor(server);
        List<IndexedItem> allItems = epoch.sortedItems();
        Set<Item> tagAllowed = normTag.isEmpty() ? null : epoch.itemTagObjects(normTag);
        List<IndexedItem> matched;
        if (normQuery.isEmpty() && normMod.isEmpty() && tagAllowed == null) {
            matched = allItems;
        } else {
            matched = new ArrayList<>();
            for (IndexedItem entry : allItems) {
                if (!matchesPreLoweredFilter(entry.idLower(), entry.namespaceLower(), normQuery, normMod)) continue;
                if (tagAllowed != null && !tagAllowed.contains(entry.item())) continue;
                matched.add(entry);
            }
        }

        List<IndexedItem> page = slicePage(matched, offset, limit);
        ItemRecipeRefs recipeRefs = (full && !page.isEmpty()) ? epoch.itemRecipeRefs() : null;

        List<Map<String, Object>> out = new ArrayList<>(page.size());
        for (IndexedItem entry : page) {
            String id = entry.id();
            Item item = entry.item();
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("id", id);
            m.put("max_stack_size", entry.maxStackSize());
            if (full) {
                m.put("max_damage", entry.maxDamage());
                m.put("tags", tagsForItem(item, MAX_TAGS_PER_ENTRY));
                m.put("recipe_outputs", recipeRefs.outputsByItem().getOrDefault(id, List.of()));
                m.put("recipe_inputs", recipeRefs.inputsByItem().getOrDefault(id, List.of()));
            }
            out.add(m);
        }
        return new CatalogObservation("items", normDetail, matched.size(), offset, limit, offset + page.size() < matched.size(), List.copyOf(out));
    }

    private CatalogObservation observeBlocksCatalog(
        MinecraftServer server,
        String normQuery,
        String normMod,
        String normTag,
        boolean full,
        String normDetail,
        int limit,
        int offset
    ) {
        StaticIndexEpoch epoch = staticIndexFor(server);
        List<IndexedBlock> allBlocks = epoch.sortedBlocks();
        Set<Block> tagAllowed = normTag.isEmpty() ? null : epoch.blockTagObjects(normTag);
        List<IndexedBlock> matched;
        if (normQuery.isEmpty() && normMod.isEmpty() && tagAllowed == null) {
            matched = allBlocks;
        } else {
            matched = new ArrayList<>();
            for (IndexedBlock entry : allBlocks) {
                if (!matchesPreLoweredFilter(entry.idLower(), entry.namespaceLower(), normQuery, normMod)) continue;
                if (tagAllowed != null && !tagAllowed.contains(entry.block())) continue;
                matched.add(entry);
            }
        }

        List<IndexedBlock> page = slicePage(matched, offset, limit);
        List<Map<String, Object>> out = new ArrayList<>(page.size());
        for (IndexedBlock entry : page) {
            Block block = entry.block();
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("id", entry.id());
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
        StaticIndexEpoch epoch = staticIndexFor(server);
        List<IndexedRecipe> allRecipes = epoch.recipes().sortedCatalogEntries();
        Set<Item> tagAllowed = normTag.isEmpty() ? null : epoch.itemTagObjects(normTag);
        List<IndexedRecipe> matched;
        if (normQuery.isEmpty() && normMod.isEmpty() && tagAllowed == null) {
            matched = allRecipes;
        } else {
            matched = new ArrayList<>();
            for (IndexedRecipe entry : allRecipes) {
                if (!normQuery.isEmpty()
                    && !entry.recipeIdLower().contains(normQuery)
                    && !entry.resultItemIdLower().contains(normQuery)) {
                    continue;
                }
                if (!normMod.isEmpty()
                    && !normMod.equals(entry.recipeNamespaceLower())
                    && !normMod.equals(entry.resultNamespaceLower())) {
                    continue;
                }
                if (tagAllowed != null && !recipeMatchesTag(entry.recipe(), entry.resultItem(), tagAllowed)) {
                    continue;
                }
                matched.add(entry);
            }
        }

        List<IndexedRecipe> page = slicePage(matched, offset, limit);
        List<Map<String, Object>> out = new ArrayList<>(page.size());
        for (IndexedRecipe entry : page) {
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("recipe_id", entry.recipeId());
            m.put("type", entry.typeId());
            m.put("result_item_id", entry.resultItemId());
            m.put("result_count", entry.resultCount());
            if (full) {
                List<List<String>> inputs = new ArrayList<>();
                for (Ingredient ing : entry.recipe().getIngredients()) {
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
        MinecraftServer server,
        String normQuery,
        String normMod,
        String normTag,
        boolean full,
        String normDetail,
        int limit,
        int offset
    ) {
        StaticIndexEpoch epoch = staticIndexFor(server);
        List<IndexedTag> allTags = epoch.sortedTags();
        List<IndexedTag> matched;
        if (normQuery.isEmpty() && normMod.isEmpty() && normTag.isEmpty()) {
            matched = allTags;
        } else {
            matched = new ArrayList<>();
            for (IndexedTag entry : allTags) {
                if (!matchesPreLoweredFilter(entry.tagLower(), entry.namespaceLower(), normQuery, normMod)) continue;
                if (!normTag.isEmpty() && !matchesPreLoweredTagKey(entry.tagLower(), entry.pathLower(), normTag)) continue;
                matched.add(entry);
            }
        }

        List<IndexedTag> page = slicePage(matched, offset, limit);
        List<Map<String, Object>> out = new ArrayList<>(page.size());
        for (IndexedTag c : page) {
            Map<String, Object> m = new LinkedHashMap<>();
            m.put("tag", c.tag());
            m.put("domain", c.domain());
            m.put("size", c.size());
            if (full) {
                m.put("members", epoch.tagSampleMembers(c));
            }
            out.add(m);
        }
        return new CatalogObservation("tags", normDetail, matched.size(), offset, limit, offset + page.size() < matched.size(), List.copyOf(out));
    }

    private static List<IndexedItem> buildItemCatalogIndex() {
        List<IndexedItem> items = new ArrayList<>();
        for (Map.Entry<net.minecraft.resources.ResourceKey<Item>, Item> e : ForgeRegistries.ITEMS.getEntries()) {
            ResourceLocation rl = e.getKey().location();
            String id = rl.toString();
            Item item = e.getValue();
            items.add(new IndexedItem(
                id,
                id.toLowerCase(Locale.ROOT),
                rl.getNamespace().toLowerCase(Locale.ROOT),
                item,
                item.getMaxStackSize(),
                item.getMaxDamage()
            ));
        }
        items.sort(Comparator.comparing(IndexedItem::id));
        return List.copyOf(items);
    }

    private static List<IndexedBlock> buildBlockCatalogIndex() {
        List<IndexedBlock> blocks = new ArrayList<>();
        for (Map.Entry<net.minecraft.resources.ResourceKey<Block>, Block> e : ForgeRegistries.BLOCKS.getEntries()) {
            ResourceLocation rl = e.getKey().location();
            String id = rl.toString();
            blocks.add(new IndexedBlock(
                id,
                id.toLowerCase(Locale.ROOT),
                rl.getNamespace().toLowerCase(Locale.ROOT),
                e.getValue()
            ));
        }
        blocks.sort(Comparator.comparing(IndexedBlock::id));
        return List.copyOf(blocks);
    }

    private static RecipeIndex buildRecipeIndex(RecipeManager recipeManager, RegistryAccess registryAccess) {
        Map<String, List<RecipeLookup.OutputIndexEntry>> fullByOutput = new HashMap<>();
        List<IndexedRecipe> catalogEntries = new ArrayList<>();
        int ordinal = 0;
        for (Recipe<?> recipe : recipeManager.getRecipes()) {
            ItemStack out = recipe.getResultItem(registryAccess);
            if (out.isEmpty()) continue;
            ResourceLocation rid = recipe.getId();
            String recipeId = rid.toString();
            String outId = PacketEvidenceBus.itemIdOf(out);
            var typeKey = ForgeRegistries.RECIPE_TYPES.getKey(recipe.getType());
            String typeId = typeKey == null ? "unknown" : typeKey.toString();
            int outCount = out.getCount();
            fullByOutput.computeIfAbsent(outId, k -> new ArrayList<>(4))
                .add(new RecipeLookup.OutputIndexEntry(
                    ordinal++, recipe, typeId.toLowerCase(Locale.ROOT), outId, outCount
                ));
            ResourceLocation outRl = ForgeRegistries.ITEMS.getKey(out.getItem());
            String outNs = outRl == null ? "" : outRl.getNamespace().toLowerCase(Locale.ROOT);
            catalogEntries.add(new IndexedRecipe(
                recipeId,
                recipeId.toLowerCase(Locale.ROOT),
                rid.getNamespace().toLowerCase(Locale.ROOT),
                typeId,
                out.getItem(),
                outId,
                outId.toLowerCase(Locale.ROOT),
                outNs,
                outCount,
                recipe
            ));
        }
        RecipeLookup.publishOutputIndex(
            RecipeLookup.OutputIndex.build(recipeManager, registryAccess, fullByOutput)
        );
        catalogEntries.sort(Comparator.comparing(IndexedRecipe::recipeId));
        Map<String, List<IndexedRecipe>> byResult = new HashMap<>();
        for (IndexedRecipe entry : catalogEntries) {
            byResult.computeIfAbsent(entry.resultItemId(), ignored -> new ArrayList<>(2)).add(entry);
        }
        byResult.replaceAll((id, entries) -> List.copyOf(entries));
        return new RecipeIndex(Collections.unmodifiableMap(byResult), List.copyOf(catalogEntries));
    }

    private static ItemRecipeRefs buildItemRecipeRefs(RecipeManager recipeManager, RegistryAccess registryAccess) {
        Map<String, List<String>> outputsMutable = new HashMap<>();
        Map<String, List<String>> inputsMutable = new HashMap<>();
        for (Recipe<?> recipe : recipeManager.getRecipes()) {
            String rid = recipe.getId().toString();
            ItemStack out = recipe.getResultItem(registryAccess);
            if (!out.isEmpty()) {
                String outId = PacketEvidenceBus.itemIdOf(out);
                appendBoundedUnique(outputsMutable, outId, rid, MAX_RECIPES_PER_ITEM);
            }
            for (Ingredient ing : recipe.getIngredients()) {
                if (ing.isEmpty()) continue;
                for (ItemStack st : ing.getItems()) {
                    String inId = PacketEvidenceBus.itemIdOf(st);
                    appendBoundedUnique(inputsMutable, inId, rid, MAX_RECIPES_PER_ITEM);
                }
            }
        }
        Map<String, List<String>> outputs = new HashMap<>(outputsMutable.size());
        outputsMutable.forEach((k, v) -> outputs.put(k, List.copyOf(v)));
        Map<String, List<String>> inputs = new HashMap<>(inputsMutable.size());
        inputsMutable.forEach((k, v) -> inputs.put(k, List.copyOf(v)));
        return new ItemRecipeRefs(Collections.unmodifiableMap(outputs), Collections.unmodifiableMap(inputs));
    }

    private static List<IndexedTag> buildTagCatalogIndex() {
        List<IndexedTag> tags = new ArrayList<>();
        ITagManager<Item> itemTags = ForgeRegistries.ITEMS.tags();
        if (itemTags != null) {
            for (TagKey<Item> tagKey : itemTags.getTagNames().toList()) {
                ResourceLocation rl = tagKey.location();
                String id = rl.toString();
                ITag<Item> tag = itemTags.getTag(tagKey);
                tags.add(new IndexedTag(
                    id,
                    id.toLowerCase(Locale.ROOT),
                    rl.getNamespace().toLowerCase(Locale.ROOT),
                    rl.getPath().toLowerCase(Locale.ROOT),
                    "item",
                    tag.size(),
                    tagKey,
                    null
                ));
            }
        }
        ITagManager<Block> blockTags = ForgeRegistries.BLOCKS.tags();
        if (blockTags != null) {
            for (TagKey<Block> tagKey : blockTags.getTagNames().toList()) {
                ResourceLocation rl = tagKey.location();
                String id = rl.toString();
                ITag<Block> tag = blockTags.getTag(tagKey);
                tags.add(new IndexedTag(
                    id,
                    id.toLowerCase(Locale.ROOT),
                    rl.getNamespace().toLowerCase(Locale.ROOT),
                    rl.getPath().toLowerCase(Locale.ROOT),
                    "block",
                    tag.size(),
                    null,
                    tagKey
                ));
            }
        }
        tags.sort(Comparator.comparing(IndexedTag::tag).thenComparing(IndexedTag::domain));
        return List.copyOf(tags);
    }

    private static <T> List<String> collectTagMemberSample(IForgeRegistry<T> registry, TagKey<T> tagKey) {
        ITagManager<T> tagManager = registry.tags();
        if (tagManager == null) {
            return List.of();
        }
        ITag<T> tag = tagManager.getTag(tagKey);
        List<String> collected = new ArrayList<>();
        for (T val : tag) {
            ResourceLocation key = registry.getKey(val);
            if (key != null) {
                collected.add(key.toString());
            }
        }
        collected.sort(Comparator.naturalOrder());
        return collected.size() > MAX_TAG_MEMBERS
            ? List.copyOf(collected.subList(0, MAX_TAG_MEMBERS))
            : List.copyOf(collected);
    }

    private static boolean matchesPreLoweredFilter(String idLower, String namespaceLower, String normQuery, String normMod) {
        if (!normMod.isEmpty() && !normMod.equals(namespaceLower)) {
            return false;
        }
        return normQuery.isEmpty() || idLower.contains(normQuery);
    }

    private static boolean matchesPreLoweredTagKey(String tagLower, String pathLower, String normTag) {
        return normTag.contains(":") ? tagLower.equals(normTag) : pathLower.equals(normTag);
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
                items.add(StorageViews.item(slot, st));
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
                items.add(StorageViews.item(slot, st));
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

    public static String blockIdOf(BlockState state) {
        return blockIdOfBlock(state.getBlock());
    }

    private static String blockIdOfBlock(Block block) {
        var key = ForgeRegistries.BLOCKS.getKey(block);
        return key == null ? "minecraft:air" : key.toString();
    }
}
