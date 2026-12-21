package io.github.zhangshaozaici.geminiovo.interaction;

import io.github.zhangshaozaici.geminiovo.evidence.PacketEvidenceBus;
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto;
import io.github.zhangshaozaici.geminiovo.planning.ItemMatcher;
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy;
import net.minecraft.core.BlockPos;
import net.minecraft.resources.ResourceLocation;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.tags.BlockTags;
import net.minecraft.tags.TagKey;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.item.crafting.AbstractCookingRecipe;
import net.minecraft.world.item.crafting.Ingredient;
import net.minecraft.world.item.crafting.Recipe;
import net.minecraft.world.item.crafting.RecipeType;
import net.minecraft.world.level.block.AbstractFurnaceBlock;
import net.minecraft.world.level.block.BlastFurnaceBlock;
import net.minecraft.world.level.block.Block;
import net.minecraft.world.level.block.CraftingTableBlock;
import net.minecraft.world.level.block.SmokerBlock;
import net.minecraft.world.level.block.state.BlockState;
import net.minecraft.world.level.chunk.LevelChunk;
import net.minecraftforge.registries.ForgeRegistries;

import javax.annotation.Nullable;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Optional;
import java.util.Set;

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

    private static final TagKey<Block> TAG_FORGE_WORKBENCHES = BlockTags.create(new ResourceLocation("forge", "workbenches"));
    private static final TagKey<Block> TAG_C_WORKBENCHES = BlockTags.create(new ResourceLocation("c", "workbenches"));
    private static final TagKey<Block> TAG_FORGE_FURNACES = BlockTags.create(new ResourceLocation("forge", "furnaces"));
    private static final TagKey<Block> TAG_C_FURNACES = BlockTags.create(new ResourceLocation("c", "furnaces"));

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
        List<MissingIngredient> missingIngredients
    ) {
        public IngredientCheckResult {
            missingIngredients = missingIngredients == null ? List.of() : List.copyOf(missingIngredients);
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

    public static IngredientCheckResult evaluateIngredients(
        Recipe<?> recipe,
        int batches,
        @Nullable Map<String, Integer> unreservedCounts,
        @Nullable List<ItemStack> inventoryStacks
    ) {
        int safeBatches = Math.max(1, batches);
        Map<String, Integer> remainingByItem = new HashMap<>();
        if (unreservedCounts != null) {
            unreservedCounts.forEach((id, cnt) -> {
                if (id != null && cnt != null && cnt > 0) {
                    remainingByItem.put(id, cnt);
                }
            });
        }
        List<ItemStack> stacks = inventoryStacks == null ? List.of() : inventoryStacks;
        List<MissingIngredient> missing = new ArrayList<>();

        for (Ingredient ing : recipe.getIngredients()) {
            if (ing.isEmpty()) {
                continue;
            }
            int found = 0;
            for (int b = 0; b < safeBatches; b++) {
                String matchedId = findAvailableMatch(ing, stacks, remainingByItem);
                if (matchedId != null) {
                    remainingByItem.put(matchedId, remainingByItem.get(matchedId) - 1);
                    found++;
                }
            }
            if (found < safeBatches) {
                List<String> candidates = candidateItemIds(ing);
                String desc = candidates.isEmpty() ? ing.toString() : String.join("|", candidates);
                missing.add(new MissingIngredient(desc, safeBatches, found, safeBatches - found, candidates));
            }
        }
        return new IngredientCheckResult(missing.isEmpty(), missing);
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
        BlockPosDto best = null;
        int bestPriority = Integer.MAX_VALUE;
        double bestDistSq = Double.POSITIVE_INFINITY;
        BlockPos.MutableBlockPos cursor = new BlockPos.MutableBlockPos();

        for (int x = origin.x() - r; x <= origin.x() + r; x++) {
            int cx = x >> 4;
            for (int z = origin.z() - r; z <= origin.z() + r; z++) {
                int cz = z >> 4;
                if (!level.getChunkSource().hasChunk(cx, cz)) {
                    continue;
                }
                LevelChunk chunk = level.getChunkSource().getChunkNow(cx, cz);
                if (chunk == null) {
                    continue;
                }
                for (int y = minY; y <= maxY; y++) {
                    cursor.set(x, y, z);
                    BlockState state = chunk.getBlockState(cursor);
                    int priority = workstationPriority(state, workstationRequired);
                    if (priority < 0) {
                        continue;
                    }
                    BlockPosDto dto = new BlockPosDto(x, y, z);
                    if (accessPolicy != null && accessPolicy.checkContainerAccess(level, dto) != AccessPolicy.ContainerAccess.ALLOWED) {
                        continue;
                    }
                    double dx = x - origin.x();
                    double dy = y - origin.y();
                    double dz = z - origin.z();
                    double distSq = dx * dx + dy * dy + dz * dz;
                    if (priority < bestPriority || (priority == bestPriority && distSq < bestDistSq)) {
                        bestPriority = priority;
                        bestDistSq = distSq;
                        best = dto;
                    }
                }
            }
        }
        return best;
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

    @Nullable
    private static String findAvailableMatch(
        Ingredient ing,
        List<ItemStack> inventoryStacks,
        Map<String, Integer> remainingByItem
    ) {
        for (ItemStack stack : inventoryStacks) {
            if (stack == null || stack.isEmpty()) {
                continue;
            }
            if (!ing.test(stack)) {
                continue;
            }
            String id = PacketEvidenceBus.itemIdOf(stack);
            if (remainingByItem.getOrDefault(id, 0) > 0) {
                return id;
            }
        }
        return null;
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
                || state.is(TAG_FORGE_WORKBENCHES)
                || state.is(TAG_C_WORKBENCHES)
                || path.contains("crafting_table")
                || path.contains("crafting_station")
                || path.contains("workbench")) {
                return 0;
            }
            return -1;
        }
        boolean isAnyFurnace = block instanceof AbstractFurnaceBlock
            || state.is(TAG_FORGE_FURNACES)
            || state.is(TAG_C_FURNACES)
            || path.contains("furnace")
            || path.contains("smelter")
            || path.contains("smoker");
        if (!isAnyFurnace) {
            return -1;
        }
        boolean isBlast = block instanceof BlastFurnaceBlock || path.contains("blast_furnace");
        boolean isSmoker = block instanceof SmokerBlock || path.contains("smoker");
        return switch (workstationRequired) {
            case WS_BLAST_FURNACE -> isBlast ? 0 : 1;
            case WS_SMOKER -> isSmoker ? 0 : 1;
            case WS_FURNACE -> (!isBlast && !isSmoker) ? 0 : 1;
            default -> -1;
        };
    }
}
