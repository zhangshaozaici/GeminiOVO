package io.github.zhangshaozaici.geminiovo.interaction;

import io.github.zhangshaozaici.geminiovo.evidence.PacketEvidenceBus;
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto;
import io.github.zhangshaozaici.geminiovo.perception.WorldObservation;
import io.github.zhangshaozaici.geminiovo.planning.ItemMatcher;
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy;
import net.minecraft.core.BlockPos;
import net.minecraft.core.RegistryAccess;
import net.minecraft.resources.ResourceLocation;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.tags.BlockTags;
import net.minecraft.tags.TagKey;
import net.minecraft.world.item.Item;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.item.crafting.AbstractCookingRecipe;
import net.minecraft.world.item.crafting.Ingredient;
import net.minecraft.world.item.crafting.Recipe;
import net.minecraft.world.item.crafting.RecipeManager;
import net.minecraft.world.item.crafting.RecipeType;
import net.minecraft.world.level.block.AbstractFurnaceBlock;
import net.minecraft.world.level.block.BlastFurnaceBlock;
import net.minecraft.world.level.block.Block;
import net.minecraft.world.level.block.CraftingTableBlock;
import net.minecraft.world.level.block.SmokerBlock;
import net.minecraft.world.level.block.state.BlockState;
import net.minecraft.world.level.chunk.LevelChunk;
import net.minecraftforge.registries.ForgeRegistries;
import net.minecraftforge.registries.tags.ITagManager;

import javax.annotation.Nullable;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collection;
import java.util.Comparator;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.function.Predicate;

/**
 * Pure read-only recipe, ingredient availability, and workstation lookup helper.
 *
 * Answers three distinct questions without mutating inventory or loading unloaded chunks:
 * 1. recipeExists: matching vanilla / modded / KubeJS runtime Recipe<?> in RecipeManager.
 * 2. ingredientsAvailable / missingIngredients: checked via Ingredient.test against unreserved stock.
 * 3. workstationRequired / craftableHere: 2x2 inventory vs nearby loaded, policy-allowed workstation.
 */
public final class RecipeLookup {

    public static final String WS_INVENTORY_2X2 = "inventory_2x2";
    public static final String WS_CRAFTING_TABLE = "crafting_table";
    public static final String WS_FURNACE = "furnace";
    public static final String WS_BLAST_FURNACE = "blast_furnace";
    public static final String WS_SMOKER = "smoker";
    public static final int DEFAULT_WORKSTATION_RADIUS = 16;
    public static final int DEFAULT_ASSIGNMENT_SEARCH_STEPS = 4096;

    private static final ConcurrentHashMap<Integer, int[][]> OFFSET_CACHE = new ConcurrentHashMap<>();
    private static final Object INDEX_LOCK = new Object();
    @Nullable private static OutputIndex sharedOutputIndex = null;
    @Nullable private static Object lastDirectEpochRm = null;
    @Nullable private static Object lastDirectEpochRa = null;
    private static int directEpochLookups = 0;

    public enum AssignmentStatus {
        SATISFIED,
        MISSING_INGREDIENTS,
        SEARCH_BUDGET_EXHAUSTED
    }

    public record AssignmentResult(
        AssignmentStatus status,
        int[] assignedCandidates,
        int stepsUsed
    ) {}

    public record OutputIndexEntry(
        int ordinal,
        Recipe<?> recipe,
        String typeLower,
        String outputItemId,
        int outputCount
    ) {}

    public static final class OutputIndex {
        @Nullable private final Object recipeManagerKey;
        @Nullable private final Object registryAccessKey;
        private final Map<String, List<OutputIndexEntry>> byOutputItemId;
        private final int totalEntryCount;

        private OutputIndex(
            @Nullable Object recipeManagerKey,
            @Nullable Object registryAccessKey,
            Map<String, List<OutputIndexEntry>> byOutputItemId,
            int totalEntryCount
        ) {
            this.recipeManagerKey = recipeManagerKey;
            this.registryAccessKey = registryAccessKey;
            this.byOutputItemId = byOutputItemId;
            this.totalEntryCount = totalEntryCount;
        }

        public static OutputIndex build(
            @Nullable Object recipeManagerKey,
            @Nullable Object registryAccessKey,
            Map<String, List<OutputIndexEntry>> byOutputItemId
        ) {
            Map<String, List<OutputIndexEntry>> immutable = new HashMap<>();
            int total = 0;
            if (byOutputItemId != null) {
                for (Map.Entry<String, List<OutputIndexEntry>> e : byOutputItemId.entrySet()) {
                    if (e.getKey() == null || e.getValue() == null || e.getValue().isEmpty()) {
                        continue;
                    }
                    List<OutputIndexEntry> copy = new ArrayList<>(e.getValue());
                    copy.sort(Comparator.comparingInt(OutputIndexEntry::ordinal));
                    List<OutputIndexEntry> frozen = List.copyOf(copy);
                    immutable.put(e.getKey(), frozen);
                    total += frozen.size();
                }
            }
            return new OutputIndex(recipeManagerKey, registryAccessKey, Map.copyOf(immutable), total);
        }

        public List<OutputIndexEntry> entriesForOutput(String outputItemId) {
            if (outputItemId == null || outputItemId.isBlank()) {
                return List.of();
            }
            return byOutputItemId.getOrDefault(outputItemId, List.of());
        }

        public int outputKeyCount() {
            return byOutputItemId.size();
        }

        public int totalEntryCount() {
            return totalEntryCount;
        }

        boolean matchesKeys(@Nullable Object rm, @Nullable Object ra) {
            return this.recipeManagerKey == rm && this.registryAccessKey == ra;
        }
    }

    public static void publishOutputIndex(@Nullable OutputIndex index) {
        synchronized (INDEX_LOCK) {
            sharedOutputIndex = index;
            if (index != null) {
                lastDirectEpochRm = index.recipeManagerKey;
                lastDirectEpochRa = index.registryAccessKey;
                directEpochLookups = 0;
            }
        }
    }

    public static void invalidateOutputIndex() {
        synchronized (INDEX_LOCK) {
            sharedOutputIndex = null;
            lastDirectEpochRm = null;
            lastDirectEpochRa = null;
            directEpochLookups = 0;
        }
    }

    @Nullable
    static OutputIndex getPublishedOutputIndexForTest() {
        synchronized (INDEX_LOCK) {
            return sharedOutputIndex;
        }
    }

    @FunctionalInterface
    interface WorkstationProbe {
        int probe(int x, int y, int z);
    }

    private static final class Tags {
        private static final TagKey<Block> FORGE_WORKBENCHES = BlockTags.create(new ResourceLocation("forge", "workbenches"));
        private static final TagKey<Block> C_WORKBENCHES = BlockTags.create(new ResourceLocation("c", "workbenches"));
        private static final TagKey<Block> FORGE_FURNACES = BlockTags.create(new ResourceLocation("forge", "furnaces"));
        private static final TagKey<Block> C_FURNACES = BlockTags.create(new ResourceLocation("c", "furnaces"));
    }

    public record MissingIngredient(
        String description,
        int required,
        int available,
        int deficit,
        List<String> candidateItemIds
    ) {
        public MissingIngredient {
            description = description == null ? "" : description;
            candidateItemIds = candidateItemIds == null ? List.of() : List.copyOf(candidateItemIds);
        }
    }

    public record IngredientCheckResult(
        boolean ingredientsAvailable,
        List<MissingIngredient> missingIngredients,
        AssignmentStatus status,
        List<Integer> assignedCandidateIndices
    ) {
        public IngredientCheckResult(
            boolean ingredientsAvailable,
            List<MissingIngredient> missingIngredients
        ) {
            this(
                ingredientsAvailable,
                missingIngredients,
                ingredientsAvailable ? AssignmentStatus.SATISFIED : AssignmentStatus.MISSING_INGREDIENTS,
                List.of()
            );
        }

        public IngredientCheckResult {
            missingIngredients = missingIngredients == null ? List.of() : List.copyOf(missingIngredients);
            status = status == null
                ? (ingredientsAvailable ? AssignmentStatus.SATISFIED : AssignmentStatus.MISSING_INGREDIENTS)
                : status;
            assignedCandidateIndices = assignedCandidateIndices == null
                ? List.of() : List.copyOf(assignedCandidateIndices);
        }
    }

    public record LookupResult(
        boolean recipeExists,
        @Nullable String recipeId,
        @Nullable String recipeType,
        @Nullable String outputItemId,
        int outputCount,
        int batches,
        boolean ingredientsAvailable,
        List<MissingIngredient> missingIngredients,
        String workstationRequired,
        boolean craftableHere,
        @Nullable BlockPosDto nearbyWorkstationPos,
        int cookingTime,
        float experience
    ) {
        public LookupResult {
            missingIngredients = missingIngredients == null ? List.of() : List.copyOf(missingIngredients);
            workstationRequired = workstationRequired == null ? "" : workstationRequired;
        }

        public static LookupResult notFound(@Nullable String query) {
            return new LookupResult(
                false, null, null, query, 0, 0,
                false, List.of(), "", false, null, 0, 0.0F
            );
        }
    }

    private RecipeLookup() {}

    public static LookupResult lookupById(
        ServerLevel level,
        String recipeId,
        int requestedCount,
        Map<String, Integer> unreservedCounts,
        List<ItemStack> inventoryStacks,
        @Nullable BlockPosDto origin,
        @Nullable AccessPolicy accessPolicy,
        int workstationRadius
    ) {
        if (level == null || recipeId == null || recipeId.isBlank()) {
            return LookupResult.notFound(recipeId);
        }
        ResourceLocation rl = ResourceLocation.tryParse(recipeId.trim());
        if (rl == null) {
            return LookupResult.notFound(recipeId);
        }
        Optional<? extends Recipe<?>> found = level.getRecipeManager().byKey(rl);
        if (found.isEmpty()) {
            return LookupResult.notFound(recipeId);
        }
        return buildResult(
            level, found.get(), requestedCount, unreservedCounts, inventoryStacks,
            origin, accessPolicy, workstationRadius
        );
    }

    public static LookupResult lookupByOutput(
        ServerLevel level,
        @Nullable String itemId,
        @Nullable String itemTag,
        @Nullable String preferredType,
        int requestedCount,
        Map<String, Integer> unreservedCounts,
        List<ItemStack> inventoryStacks,
        @Nullable BlockPosDto origin,
        @Nullable AccessPolicy accessPolicy,
        int workstationRadius
    ) {
        if (level == null) {
            return LookupResult.notFound(itemId != null ? itemId : itemTag);
        }
        String spec = (itemId != null && !itemId.isBlank()) ? itemId.trim()
            : ((itemTag != null && !itemTag.isBlank()) ? itemTag.trim() : null);
        if (spec == null) {
            return LookupResult.notFound(null);
        }
        String normPreferred = preferredType == null || preferredType.isBlank()
            ? null : preferredType.trim().toLowerCase(Locale.ROOT);
        RecipeManager recipeManager = level.getRecipeManager();
        RegistryAccess registryAccess = level.registryAccess();

        OutputIndex activeIndex;
        boolean shouldBuildLazily = false;
        synchronized (INDEX_LOCK) {
            if (sharedOutputIndex != null && sharedOutputIndex.matchesKeys(recipeManager, registryAccess)) {
                activeIndex = sharedOutputIndex;
            } else {
                activeIndex = null;
                if (lastDirectEpochRm != recipeManager || lastDirectEpochRa != registryAccess) {
                    lastDirectEpochRm = recipeManager;
                    lastDirectEpochRa = registryAccess;
                    directEpochLookups = 0;
                }
                directEpochLookups++;
                if (directEpochLookups >= 2) {
                    shouldBuildLazily = true;
                }
            }
        }
        if (activeIndex == null && shouldBuildLazily) {
            activeIndex = buildOutputIndex(recipeManager, registryAccess);
            publishOutputIndex(activeIndex);
        }
        if (activeIndex != null) {
            List<OutputIndexEntry> candidates = ItemMatcher.isTagSpec(spec)
                ? resolveTagCandidatesFromIndex(activeIndex, spec)
                : activeIndex.entriesForOutput(spec);
            if (candidates != null) {
                List<OutputIndexEntry> liveCandidates = new ArrayList<>(candidates.size());
                for (OutputIndexEntry entry : candidates) {
                    if (entry != null && entry.recipe() != null && !entry.recipe().getResultItem(registryAccess).isEmpty()) {
                        liveCandidates.add(entry);
                    }
                }
                OutputIndexEntry chosen = selectIndexedCandidate(liveCandidates, normPreferred, entry -> {
                    ItemStack liveOut = entry.recipe().getResultItem(registryAccess);
                    int perBatch = Math.max(1, liveOut.getCount());
                    return evaluateIngredients(
                        entry.recipe(), batchesFor(requestedCount, perBatch), unreservedCounts, inventoryStacks
                    ).ingredientsAvailable();
                });
                if (chosen == null) {
                    return LookupResult.notFound(spec);
                }
                return buildResult(
                    level, chosen.recipe(), requestedCount, unreservedCounts, inventoryStacks,
                    origin, accessPolicy, workstationRadius
                );
            }
        }
        return lookupByOutputDirect(
            level, spec, normPreferred, requestedCount, unreservedCounts, inventoryStacks,
            origin, accessPolicy, workstationRadius
        );
    }

    private static LookupResult lookupByOutputDirect(
        ServerLevel level,
        String spec,
        @Nullable String normPreferred,
        int requestedCount,
        Map<String, Integer> unreservedCounts,
        List<ItemStack> inventoryStacks,
        @Nullable BlockPosDto origin,
        @Nullable AccessPolicy accessPolicy,
        int workstationRadius
    ) {
        var registryAccess = level.registryAccess();
        Recipe<?> fallbackCraftable = null;
        Recipe<?> fallbackAny = null;
        for (Recipe<?> recipe : level.getRecipeManager().getRecipes()) {
            var typeKey = ForgeRegistries.RECIPE_TYPES.getKey(recipe.getType());
            String typeStr = typeKey == null ? "" : typeKey.toString().toLowerCase(Locale.ROOT);
            if (normPreferred != null && !typeStr.equals(normPreferred)) {
                continue;
            }
            ItemStack out = recipe.getResultItem(registryAccess);
            if (out.isEmpty()) {
                continue;
            }
            String outId = PacketEvidenceBus.itemIdOf(out);
            Set<String> outTags = new HashSet<>();
            if (ItemMatcher.isTagSpec(spec)) {
                out.getTags().forEach(tk -> outTags.add(tk.location().toString()));
            }
            if (!ItemMatcher.matches(spec, outId, ItemMatcher.isTagSpec(spec) ? Map.of(outId, outTags) : Map.of())) {
                continue;
            }
            if (fallbackAny == null) {
                fallbackAny = recipe;
            }
            IngredientCheckResult check = evaluateIngredients(
                recipe, batchesFor(requestedCount, out.getCount()), unreservedCounts, inventoryStacks
            );
            if (check.ingredientsAvailable()) {
                fallbackCraftable = recipe;
                break;
            }
        }
        Recipe<?> chosen = fallbackCraftable != null ? fallbackCraftable : fallbackAny;
        if (chosen == null) {
            return LookupResult.notFound(spec);
        }
        return buildResult(
            level, chosen, requestedCount, unreservedCounts, inventoryStacks,
            origin, accessPolicy, workstationRadius
        );
    }

    private static OutputIndex buildOutputIndex(RecipeManager recipeManager, RegistryAccess registryAccess) {
        Map<String, List<OutputIndexEntry>> byOutput = new HashMap<>();
        int ordinal = 0;
        for (Recipe<?> recipe : recipeManager.getRecipes()) {
            var typeKey = ForgeRegistries.RECIPE_TYPES.getKey(recipe.getType());
            String typeLower = typeKey == null ? "" : typeKey.toString().toLowerCase(Locale.ROOT);
            ItemStack out = recipe.getResultItem(registryAccess);
            if (!out.isEmpty()) {
                String outId = PacketEvidenceBus.itemIdOf(out);
                byOutput.computeIfAbsent(outId, k -> new ArrayList<>())
                    .add(new OutputIndexEntry(ordinal, recipe, typeLower, outId, Math.max(1, out.getCount())));
            }
            ordinal++;
        }
        return OutputIndex.build(recipeManager, registryAccess, byOutput);
    }

    @Nullable
    private static List<OutputIndexEntry> resolveTagCandidatesFromIndex(OutputIndex index, String spec) {
        ITagManager<Item> tagManager;
        try {
            tagManager = ForgeRegistries.ITEMS == null ? null : ForgeRegistries.ITEMS.tags();
        } catch (Throwable ignored) {
            return null;
        }
        if (tagManager == null) {
            return null;
        }
        String normTag = ItemMatcher.normalizeTag(spec);
        ResourceLocation rl = ResourceLocation.tryParse(normTag);
        if (rl == null) {
            return null;
        }
        TagKey<Item> key = tagManager.createTagKey(rl);
        if (!tagManager.isKnownTagName(key)) {
            return null;
        }
        List<List<OutputIndexEntry>> buckets = new ArrayList<>();
        for (Item item : tagManager.getTag(key)) {
            ResourceLocation itemRl = ForgeRegistries.ITEMS.getKey(item);
            if (itemRl == null) {
                continue;
            }
            List<OutputIndexEntry> bucket = index.entriesForOutput(itemRl.toString());
            if (!bucket.isEmpty()) {
                buckets.add(bucket);
            }
        }
        return mergeTagCandidatesByOrdinal(buckets);
    }

    @Nullable
    static OutputIndexEntry selectIndexedCandidate(
        List<OutputIndexEntry> orderedCandidates,
        @Nullable String preferredType,
        Predicate<OutputIndexEntry> isCraftable
    ) {
        if (orderedCandidates == null || orderedCandidates.isEmpty()) {
            return null;
        }
        String normPreferred = (preferredType == null || preferredType.isBlank())
            ? null : preferredType.trim().toLowerCase(Locale.ROOT);
        OutputIndexEntry fallbackAny = null;
        for (OutputIndexEntry entry : orderedCandidates) {
            if (entry == null) {
                continue;
            }
            if (normPreferred != null && !normPreferred.equals(entry.typeLower())) {
                continue;
            }
            if (fallbackAny == null) {
                fallbackAny = entry;
            }
            if (isCraftable.test(entry)) {
                return entry;
            }
        }
        return fallbackAny;
    }

    static List<OutputIndexEntry> mergeTagCandidatesByOrdinal(Collection<List<OutputIndexEntry>> buckets) {
        if (buckets == null || buckets.isEmpty()) {
            return List.of();
        }
        Map<Integer, OutputIndexEntry> byOrdinal = new HashMap<>();
        for (List<OutputIndexEntry> bucket : buckets) {
            if (bucket == null) {
                continue;
            }
            for (OutputIndexEntry entry : bucket) {
                if (entry != null) {
                    byOrdinal.putIfAbsent(entry.ordinal(), entry);
                }
            }
        }
        if (byOrdinal.isEmpty()) {
            return List.of();
        }
        List<OutputIndexEntry> merged = new ArrayList<>(byOrdinal.values());
        merged.sort(Comparator.comparingInt(OutputIndexEntry::ordinal));
        return List.copyOf(merged);
    }

    public static LookupResult lookup(
        ServerLevel level,
        @Nullable String recipeId,
        @Nullable String itemId,
        @Nullable String itemTag,
        @Nullable String preferredType,
        int requestedCount,
        Map<String, Integer> unreservedCounts,
        List<ItemStack> inventoryStacks,
        @Nullable BlockPosDto origin,
        @Nullable AccessPolicy accessPolicy,
        int workstationRadius
    ) {
        if (recipeId != null && !recipeId.isBlank()) {
            return lookupById(
                level, recipeId, requestedCount, unreservedCounts, inventoryStacks,
                origin, accessPolicy, workstationRadius
            );
        }
        return lookupByOutput(
            level, itemId, itemTag, preferredType, requestedCount, unreservedCounts, inventoryStacks,
            origin, accessPolicy, workstationRadius
        );
    }

    public static String classifyWorkstation(Recipe<?> recipe) {
        RecipeType<?> type = recipe.getType();
        if (type == RecipeType.CRAFTING) {
            return recipe.canCraftInDimensions(2, 2) ? WS_INVENTORY_2X2 : WS_CRAFTING_TABLE;
        }
        if (type == RecipeType.SMELTING) {
            return WS_FURNACE;
        }
        if (type == RecipeType.BLASTING) {
            return WS_BLAST_FURNACE;
        }
        if (type == RecipeType.SMOKING) {
            return WS_SMOKER;
        }
        ResourceLocation key = ForgeRegistries.RECIPE_TYPES.getKey(type);
        return key == null ? "unknown" : key.toString();
    }

    public static AssignmentResult solveIngredientAssignment(
        List<List<Integer>> allowedCandidatesPerNeed,
        int[] candidateCapacities,
        @Nullable int[] candidateGroupIds,
        @Nullable int[] groupCapacities,
        int maxSearchSteps
    ) {
        if (allowedCandidatesPerNeed == null || allowedCandidatesPerNeed.isEmpty()) {
            return new AssignmentResult(AssignmentStatus.SATISFIED, new int[0], 0);
        }
        int needCount = allowedCandidatesPerNeed.size();
        int candCount = candidateCapacities == null ? 0 : candidateCapacities.length;
        int[] assigned = new int[needCount];
        Arrays.fill(assigned, -1);
        int[] candUsed = new int[candCount];
        boolean hasGroups = candidateGroupIds != null && groupCapacities != null;
        int[] groupUsed = hasGroups ? new int[groupCapacities.length] : null;

        // Fast path: greedy assignment in need order.
        int matched = 0;
        for (int i = 0; i < needCount; i++) {
            List<Integer> allowed = allowedCandidatesPerNeed.get(i);
            if (allowed == null) {
                continue;
            }
            for (Integer rawC : allowed) {
                if (rawC == null) {
                    continue;
                }
                int c = rawC;
                if (c < 0 || c >= candCount || candUsed[c] >= candidateCapacities[c]) {
                    continue;
                }
                if (hasGroups) {
                    int g = candidateGroupIds[c];
                    if (g >= 0 && (g >= groupCapacities.length || groupUsed[g] >= groupCapacities[g])) {
                        continue;
                    }
                    assigned[i] = c;
                    candUsed[c]++;
                    if (g >= 0) {
                        groupUsed[g]++;
                    }
                } else {
                    assigned[i] = c;
                    candUsed[c]++;
                }
                matched++;
                break;
            }
        }
        if (matched == needCount) {
            return new AssignmentResult(AssignmentStatus.SATISFIED, assigned, 0);
        }

        // Conflict path: bounded capacitated augmenting-path DFS across candidates and shared item groups.
        int budgetLimit = Math.max(0, maxSearchSteps);
        int[] steps = {0};
        boolean[] exhausted = {false};
        for (int i = 0; i < needCount; i++) {
            if (assigned[i] >= 0) {
                continue;
            }
            if (steps[0] >= budgetLimit) {
                return new AssignmentResult(AssignmentStatus.SEARCH_BUDGET_EXHAUSTED, assigned, steps[0]);
            }
            boolean[] visitedNeed = new boolean[needCount];
            boolean[] visitedCand = new boolean[candCount];
            boolean[] visitedGroup = hasGroups ? new boolean[groupCapacities.length] : null;
            boolean augmented = tryAugmentNeed(
                i, allowedCandidatesPerNeed, candidateCapacities, candidateGroupIds, groupCapacities,
                hasGroups, assigned, candUsed, groupUsed,
                visitedNeed, visitedCand, visitedGroup, steps, budgetLimit, exhausted
            );
            if (exhausted[0]) {
                return new AssignmentResult(AssignmentStatus.SEARCH_BUDGET_EXHAUSTED, assigned, steps[0]);
            }
            if (augmented) {
                matched++;
            }
        }
        AssignmentStatus status = (matched == needCount)
            ? AssignmentStatus.SATISFIED
            : AssignmentStatus.MISSING_INGREDIENTS;
        return new AssignmentResult(status, assigned, steps[0]);
    }

    private static boolean tryAugmentNeed(
        int needIdx,
        List<List<Integer>> allowedCandidatesPerNeed,
        int[] candidateCapacities,
        @Nullable int[] candidateGroupIds,
        @Nullable int[] groupCapacities,
        boolean hasGroups,
        int[] assigned,
        int[] candUsed,
        @Nullable int[] groupUsed,
        boolean[] visitedNeed,
        boolean[] visitedCand,
        @Nullable boolean[] visitedGroup,
        int[] steps,
        int maxSearchSteps,
        boolean[] exhausted
    ) {
        if (visitedNeed[needIdx]) {
            return false;
        }
        visitedNeed[needIdx] = true;
        List<Integer> allowed = allowedCandidatesPerNeed.get(needIdx);
        if (allowed == null || allowed.isEmpty()) {
            return false;
        }
        int candCount = candidateCapacities.length;

        // Prefer a direct free slot before displacing an existing assignment.
        for (Integer rawC : allowed) {
            if (rawC == null) {
                continue;
            }
            int c = rawC;
            if (c < 0 || c >= candCount || candUsed[c] >= candidateCapacities[c]) {
                continue;
            }
            int g = hasGroups ? candidateGroupIds[c] : -1;
            if (g >= 0 && (g >= groupCapacities.length || groupUsed[g] >= groupCapacities[g])) {
                continue;
            }
            assigned[needIdx] = c;
            candUsed[c]++;
            if (g >= 0) {
                groupUsed[g]++;
            }
            return true;
        }

        // Augment through a saturated candidate or saturated shared group capacity.
        for (Integer rawC : allowed) {
            if (rawC == null) {
                continue;
            }
            int c = rawC;
            if (c < 0 || c >= candCount || candidateCapacities[c] <= 0) {
                continue;
            }
            int g = hasGroups ? candidateGroupIds[c] : -1;
            if (g >= 0 && (g >= groupCapacities.length || groupCapacities[g] <= 0)) {
                continue;
            }
            if (steps[0] >= maxSearchSteps) {
                exhausted[0] = true;
                return false;
            }
            steps[0]++;

            if (candUsed[c] >= candidateCapacities[c]) {
                if (visitedCand[c]) {
                    continue;
                }
                visitedCand[c] = true;
                for (int other = 0; other < assigned.length; other++) {
                    if (assigned[other] != c || visitedNeed[other]) {
                        continue;
                    }
                    if (tryAugmentNeed(
                        other, allowedCandidatesPerNeed, candidateCapacities, candidateGroupIds, groupCapacities,
                        hasGroups, assigned, candUsed, groupUsed,
                        visitedNeed, visitedCand, visitedGroup, steps, maxSearchSteps, exhausted
                    )) {
                        assigned[needIdx] = c;
                        return true;
                    }
                    if (exhausted[0]) {
                        return false;
                    }
                }
            } else if (g >= 0 && groupUsed[g] >= groupCapacities[g]) {
                if (visitedGroup[g]) {
                    continue;
                }
                visitedGroup[g] = true;
                for (int other = 0; other < assigned.length; other++) {
                    int oldC = assigned[other];
                    if (oldC < 0 || candidateGroupIds[oldC] != g || visitedNeed[other]) {
                        continue;
                    }
                    if (tryAugmentNeed(
                        other, allowedCandidatesPerNeed, candidateCapacities, candidateGroupIds, groupCapacities,
                        hasGroups, assigned, candUsed, groupUsed,
                        visitedNeed, visitedCand, visitedGroup, steps, maxSearchSteps, exhausted
                    )) {
                        candUsed[oldC]--;
                        assigned[needIdx] = c;
                        candUsed[c]++;
                        return true;
                    }
                    if (exhausted[0]) {
                        return false;
                    }
                }
            }
        }
        return false;
    }

    public static AssignmentResult planBatchSlotAssignments(
        List<Ingredient> neededIngredients,
        List<ItemStack> slotStacks,
        @Nullable Map<String, Integer> remainingBudget
    ) {
        if (neededIngredients == null || neededIngredients.isEmpty()) {
            return new AssignmentResult(AssignmentStatus.SATISFIED, new int[0], 0);
        }
        List<ItemStack> stacks = slotStacks == null ? List.of() : slotStacks;
        StackPool pool = buildStackPool(stacks, remainingBudget, false);
        List<List<Integer>> allowedPerNeed = new ArrayList<>(neededIngredients.size());
        for (Ingredient ing : neededIngredients) {
            if (ing == null || ing.isEmpty()) {
                allowedPerNeed.add(List.of());
                continue;
            }
            List<Integer> allowed = new ArrayList<>();
            for (int c = 0; c < pool.stacks.size(); c++) {
                if (pool.candCaps[c] <= 0) {
                    continue;
                }
                if (pool.groupCaps != null && pool.candGroupIds[c] >= 0 && pool.groupCaps[pool.candGroupIds[c]] <= 0) {
                    continue;
                }
                if (ing.test(pool.stacks.get(c))) {
                    allowed.add(c);
                }
            }
            allowedPerNeed.add(allowed);
        }
        return solveIngredientAssignment(
            allowedPerNeed, pool.candCaps, pool.candGroupIds, pool.groupCaps, DEFAULT_ASSIGNMENT_SEARCH_STEPS
        );
    }

    private record StackPool(
        List<ItemStack> stacks,
        int[] candCaps,
        @Nullable int[] candGroupIds,
        @Nullable int[] groupCaps
    ) {}

    private static StackPool buildStackPool(
        List<ItemStack> rawStacks,
        @Nullable Map<String, Integer> unreservedCounts,
        boolean skipEmpty
    ) {
        List<ItemStack> stacks = new ArrayList<>(rawStacks.size());
        List<Integer> caps = new ArrayList<>(rawStacks.size());
        List<Integer> groups = unreservedCounts != null ? new ArrayList<>(rawStacks.size()) : null;
        Map<String, Integer> groupIndexById = unreservedCounts != null ? new HashMap<>() : null;
        List<Integer> groupCapList = unreservedCounts != null ? new ArrayList<>() : null;

        for (ItemStack st : rawStacks) {
            if (st == null || st.isEmpty()) {
                if (skipEmpty) {
                    continue;
                }
                stacks.add(ItemStack.EMPTY);
                caps.add(0);
                if (groups != null) {
                    groups.add(-1);
                }
                continue;
            }
            stacks.add(st);
            caps.add(Math.max(0, st.getCount()));
            if (groups != null) {
                String id = PacketEvidenceBus.itemIdOf(st);
                Integer existing = groupIndexById.get(id);
                if (existing == null) {
                    existing = groupCapList.size();
                    groupIndexById.put(id, existing);
                    Integer limit = unreservedCounts.get(id);
                    groupCapList.add(limit == null ? 0 : Math.max(0, limit));
                }
                groups.add(existing);
            }
        }
        int[] candCaps = toIntArray(caps);
        int[] candGroups = groups != null ? toIntArray(groups) : null;
        int[] grpCaps = groupCapList != null ? toIntArray(groupCapList) : null;
        return new StackPool(stacks, candCaps, candGroups, grpCaps);
    }

    private static int[] toIntArray(List<Integer> list) {
        int[] out = new int[list.size()];
        for (int i = 0; i < list.size(); i++) {
            out[i] = list.get(i);
        }
        return out;
    }

    private static List<Integer> toIntList(int[] arr) {
        List<Integer> out = new ArrayList<>(arr.length);
        for (int v : arr) {
            out.add(v);
        }
        return out;
    }

    public static IngredientCheckResult evaluateIngredients(
        Recipe<?> recipe,
        int batches,
        @Nullable Map<String, Integer> unreservedCounts,
        @Nullable List<ItemStack> inventoryStacks
    ) {
        int safeBatches = Math.max(1, batches);
        List<ItemStack> stacks = inventoryStacks == null ? List.of() : inventoryStacks;
        StackPool pool = buildStackPool(stacks, unreservedCounts, true);

        List<Ingredient> nonEmptyIngs = new ArrayList<>();
        List<List<Integer>> allowedPerNeed = new ArrayList<>();
        List<Integer> needToIngIdx = new ArrayList<>();

        for (Ingredient ing : recipe.getIngredients()) {
            if (ing.isEmpty()) {
                continue;
            }
            int ingIdx = nonEmptyIngs.size();
            nonEmptyIngs.add(ing);
            List<Integer> allowed = new ArrayList<>();
            for (int c = 0; c < pool.stacks.size(); c++) {
                if (pool.candCaps[c] <= 0) {
                    continue;
                }
                if (pool.groupCaps != null && pool.candGroupIds[c] >= 0 && pool.groupCaps[pool.candGroupIds[c]] <= 0) {
                    continue;
                }
                if (ing.test(pool.stacks.get(c))) {
                    allowed.add(c);
                }
            }
            for (int b = 0; b < safeBatches; b++) {
                allowedPerNeed.add(allowed);
                needToIngIdx.add(ingIdx);
            }
        }

        AssignmentResult res = solveIngredientAssignment(
            allowedPerNeed, pool.candCaps, pool.candGroupIds, pool.groupCaps, DEFAULT_ASSIGNMENT_SEARCH_STEPS
        );
        if (res.status() == AssignmentStatus.SATISFIED) {
            return new IngredientCheckResult(true, List.of(), AssignmentStatus.SATISFIED, toIntList(res.assignedCandidates()));
        }
        if (res.status() == AssignmentStatus.SEARCH_BUDGET_EXHAUSTED) {
            return new IngredientCheckResult(false, List.of(), AssignmentStatus.SEARCH_BUDGET_EXHAUSTED, List.of());
        }
        int[] matchedPerIng = new int[nonEmptyIngs.size()];
        for (int i = 0; i < res.assignedCandidates().length; i++) {
            if (res.assignedCandidates()[i] >= 0) {
                matchedPerIng[needToIngIdx.get(i)]++;
            }
        }
        List<MissingIngredient> missing = new ArrayList<>();
        for (int i = 0; i < nonEmptyIngs.size(); i++) {
            int found = matchedPerIng[i];
            if (found < safeBatches) {
                Ingredient ing = nonEmptyIngs.get(i);
                List<String> candidates = candidateItemIds(ing);
                String desc = candidates.isEmpty() ? ing.toString() : String.join("|", candidates);
                missing.add(new MissingIngredient(desc, safeBatches, found, safeBatches - found, candidates));
            }
        }
        return new IngredientCheckResult(false, missing, AssignmentStatus.MISSING_INGREDIENTS, toIntList(res.assignedCandidates()));
    }

    private static int[][] getSortedOffsets(int r, int vRadius) {
        int safeR = Math.max(1, Math.min(r, 16));
        int safeV = Math.max(0, vRadius);
        if (safeV <= 255) {
            int key = (safeR << 8) | safeV;
            return OFFSET_CACHE.computeIfAbsent(key, k -> computeSortedOffsets(safeR, safeV));
        }
        return computeSortedOffsets(safeR, safeV);
    }

    private static int[][] computeSortedOffsets(int r, int vRadius) {
        int count = (2 * r + 1) * (2 * r + 1) * (2 * vRadius + 1);
        int[][] offsets = new int[count][4];
        int idx = 0;
        for (int dx = -r; dx <= r; dx++) {
            for (int dz = -r; dz <= r; dz++) {
                for (int dy = -vRadius; dy <= vRadius; dy++) {
                    offsets[idx][0] = dx;
                    offsets[idx][1] = dy;
                    offsets[idx][2] = dz;
                    offsets[idx][3] = dx * dx + dy * dy + dz * dz;
                    idx++;
                }
            }
        }
        Arrays.sort(offsets, (a, b) -> {
            int cmp = Integer.compare(a[3], b[3]);
            if (cmp != 0) return cmp;
            cmp = Integer.compare(a[0], b[0]);
            if (cmp != 0) return cmp;
            cmp = Integer.compare(a[2], b[2]);
            if (cmp != 0) return cmp;
            return Integer.compare(a[1], b[1]);
        });
        return offsets;
    }

    @Nullable
    static BlockPosDto findNearestWorkstationInOffsets(
        BlockPosDto origin,
        int radius,
        int minY,
        int maxY,
        WorkstationProbe probe
    ) {
        int r = Math.max(1, Math.min(radius, 16));
        if (maxY < minY) {
            return null;
        }
        int vRadius = Math.max(0, Math.max(origin.y() - minY, maxY - origin.y()));
        int[][] offsets = getSortedOffsets(r, vRadius);
        BlockPosDto best = null;
        int bestPriority = Integer.MAX_VALUE;
        int bestDistSq = Integer.MAX_VALUE;
        int ox = origin.x();
        int oy = origin.y();
        int oz = origin.z();
        for (int[] off : offsets) {
            int y = oy + off[1];
            if (y < minY || y > maxY) {
                continue;
            }
            int x = ox + off[0];
            int z = oz + off[2];
            int distSq = off[3];
            int priority = probe.probe(x, y, z);
            if (priority < 0) {
                continue;
            }
            if (priority == 0) {
                return new BlockPosDto(x, y, z);
            }
            if (priority < bestPriority || (priority == bestPriority && distSq < bestDistSq)) {
                bestPriority = priority;
                bestDistSq = distSq;
                best = new BlockPosDto(x, y, z);
            }
        }
        return best;
    }

    /**
     * Scans only already-loaded chunks for an accessible matching workstation.
     * Never triggers chunk loading.
     */
    @Nullable
    public static BlockPosDto findNearbyWorkstation(
        ServerLevel level,
        @Nullable BlockPosDto origin,
        @Nullable AccessPolicy accessPolicy,
        String workstationRequired,
        int radius
    ) {
        if (level == null || origin == null || WS_INVENTORY_2X2.equals(workstationRequired)) {
            return origin;
        }
        if (!WS_CRAFTING_TABLE.equals(workstationRequired)
            && !WS_FURNACE.equals(workstationRequired)
            && !WS_BLAST_FURNACE.equals(workstationRequired)
            && !WS_SMOKER.equals(workstationRequired)) {
            return null;
        }
        int r = Math.max(1, Math.min(radius, 16));
        int minY = Math.max(level.getMinBuildHeight(), origin.y() - 4);
        int maxY = Math.min(level.getMaxBuildHeight() - 1, origin.y() + 4);
        WorldObservation.LoadedChunkCache<LevelChunk> chunkCache = WorldObservation.LoadedChunkCache.forLevel(level);
        BlockPos.MutableBlockPos cursor = new BlockPos.MutableBlockPos();
        return findNearestWorkstationInOffsets(origin, r, minY, maxY, (x, y, z) -> {
            LevelChunk chunk = chunkCache.getLoadedChunk(x >> 4, z >> 4);
            if (chunk == null) {
                return -1;
            }
            cursor.set(x, y, z);
            BlockState state = chunk.getBlockState(cursor);
            int priority = workstationPriority(state, workstationRequired);
            if (priority < 0) {
                return -1;
            }
            BlockPosDto dto = new BlockPosDto(x, y, z);
            if (accessPolicy != null && accessPolicy.checkContainerAccess(level, dto) != AccessPolicy.ContainerAccess.ALLOWED) {
                return -1;
            }
            return priority;
        });
    }

    private static LookupResult buildResult(
        ServerLevel level,
        Recipe<?> recipe,
        int requestedCount,
        Map<String, Integer> unreservedCounts,
        List<ItemStack> inventoryStacks,
        @Nullable BlockPosDto origin,
        @Nullable AccessPolicy accessPolicy,
        int workstationRadius
    ) {
        ItemStack out = recipe.getResultItem(level.registryAccess());
        String outId = out.isEmpty() ? null : PacketEvidenceBus.itemIdOf(out);
        int outCount = Math.max(1, out.getCount());
        int batches = batchesFor(requestedCount, outCount);

        IngredientCheckResult ingCheck = evaluateIngredients(recipe, batches, unreservedCounts, inventoryStacks);
        String ws = classifyWorkstation(recipe);
        boolean is2x2 = WS_INVENTORY_2X2.equals(ws);
        BlockPosDto wsPos = is2x2
            ? origin
            : findNearbyWorkstation(level, origin, accessPolicy, ws, workstationRadius <= 0 ? DEFAULT_WORKSTATION_RADIUS : workstationRadius);
        boolean craftableHere = ingCheck.ingredientsAvailable() && (is2x2 || wsPos != null);

        var typeKey = ForgeRegistries.RECIPE_TYPES.getKey(recipe.getType());
        int cookingTime = recipe instanceof AbstractCookingRecipe acr ? acr.getCookingTime() : 0;
        float xp = recipe instanceof AbstractCookingRecipe acr ? acr.getExperience() : 0.0F;
        return new LookupResult(
            true,
            recipe.getId().toString(),
            typeKey == null ? "unknown" : typeKey.toString(),
            outId,
            outCount * batches,
            batches,
            ingCheck.ingredientsAvailable(),
            ingCheck.missingIngredients(),
            ws,
            craftableHere,
            is2x2 ? null : wsPos,
            cookingTime,
            xp
        );
    }

    private static int batchesFor(int requestedCount, int perBatchOutput) {
        int safeReq = Math.max(1, requestedCount);
        int safeOut = Math.max(1, perBatchOutput);
        return (safeReq + safeOut - 1) / safeOut;
    }

    private static List<String> candidateItemIds(Ingredient ing) {
        Set<String> ids = new LinkedHashSet<>();
        for (ItemStack candidate : ing.getItems()) {
            if (candidate != null && !candidate.isEmpty()) {
                ids.add(PacketEvidenceBus.itemIdOf(candidate));
            }
            if (ids.size() >= 8) {
                break;
            }
        }
        return List.copyOf(ids);
    }

    private static boolean matchesWorkstation(BlockState state, String workstationRequired) {
        return workstationPriority(state, workstationRequired) >= 0;
    }

    private static int workstationPriority(BlockState state, String workstationRequired) {
        Block block = state.getBlock();
        ResourceLocation key = ForgeRegistries.BLOCKS.getKey(block);
        String path = key == null ? "" : key.getPath().toLowerCase(Locale.ROOT);
        if (WS_CRAFTING_TABLE.equals(workstationRequired)) {
            if (block instanceof CraftingTableBlock
                || state.is(Tags.FORGE_WORKBENCHES)
                || state.is(Tags.C_WORKBENCHES)
                || path.contains("crafting_table")
                || path.contains("crafting_station")
                || path.contains("workbench")) {
                return 0;
            }
            return -1;
        }
        boolean isAnyFurnace = block instanceof AbstractFurnaceBlock
            || state.is(Tags.FORGE_FURNACES)
            || state.is(Tags.C_FURNACES)
            || path.contains("furnace")
            || path.contains("smelter")
            || path.contains("smoker");
        if (!isAnyFurnace) {
            return -1;
        }
        boolean isBlast = block instanceof BlastFurnaceBlock || path.contains("blast_furnace");
        boolean isSmoker = block instanceof SmokerBlock || path.contains("smoker");
        return classifyFurnaceWorkstationPriority(isBlast, isSmoker, workstationRequired);
    }

    static int classifyFurnaceWorkstationPriority(boolean isBlast, boolean isSmoker, String workstationRequired) {
        return switch (workstationRequired) {
            case WS_BLAST_FURNACE -> isBlast ? 0 : -1;
            case WS_SMOKER -> isSmoker ? 0 : -1;
            case WS_FURNACE -> (!isBlast && !isSmoker) ? 0 : -1;
            default -> -1;
        };
    }
}
