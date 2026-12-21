package io.github.zhangshaozaici.geminiovo.interaction;

import com.mojang.datafixers.util.Either;
import io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer;
import io.github.zhangshaozaici.geminiovo.evidence.PacketEvidenceBus;
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto;
import io.github.zhangshaozaici.geminiovo.navigation.TerrainSnapshot;
import io.github.zhangshaozaici.geminiovo.planning.ItemMatcher;
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy;
import net.minecraft.core.BlockPos;
import net.minecraft.resources.ResourceLocation;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.tags.FluidTags;
import net.minecraft.util.Unit;
import net.minecraft.world.InteractionHand;
import net.minecraft.world.InteractionResult;
import net.minecraft.world.effect.MobEffectCategory;
import net.minecraft.world.entity.Entity;
import net.minecraft.world.entity.LivingEntity;
import net.minecraft.world.entity.player.Player;
import net.minecraft.world.food.FoodProperties;
import net.minecraft.world.inventory.AbstractContainerMenu;
import net.minecraft.world.inventory.ClickType;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.level.block.BedBlock;
import net.minecraft.world.level.block.Block;
import net.minecraft.world.level.block.Blocks;
import net.minecraft.world.level.block.HorizontalDirectionalBlock;
import net.minecraft.world.level.block.state.BlockState;
import net.minecraft.world.level.block.state.properties.BedPart;
import net.minecraft.world.level.chunk.LevelChunk;
import net.minecraft.world.phys.AABB;
import net.minecraft.world.phys.Vec3;
import net.minecraftforge.registries.ForgeRegistries;

import javax.annotation.Nullable;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;

/**
 * Genuine entity, eating, sustained item-use, sleep, and vehicle interaction helpers.
 *
 * Guarantees:
 * - Never fabricates inbound sync packets or directly edits inventory/health/food/sleep rules.
 * - Default refuses attacking players or the bound owner (and always refuses self).
 * - Never modifies GameRules.RULE_PLAYERS_SLEEPING_PERCENTAGE.
 * - Checks chunk loading, AccessPolicy, reach, and line of sight before every world/entity call.
 */
public final class EntityAndSurvivalInteractions {

    public static final double DEFAULT_ATTACK_REACH = 3.0;
    public static final double MAX_ENTITY_REACH = 4.5;
    public static final float DEFAULT_MIN_ATTACK_SCALE = 0.9F;
    public static final int DEFAULT_ENTITY_SEARCH_RADIUS = 12;
    public static final int DEFAULT_BED_SEARCH_RADIUS = 6;

    public enum Status {
        OK,
        IN_PROGRESS,
        PROTECTION_DENIED,
        INSUFFICIENT_STOCK,
        ABORTED,
        FAILED
    }

    public record EntityCheckResult(Status status, String detail, @Nullable Entity entity) {
        public boolean ok() {
            return status == Status.OK && entity != null;
        }
    }

    public record FoodSelectResult(
        Status status,
        String detail,
        InteractionHand hand,
        int menuSlotIndex,
        String itemId,
        int count,
        boolean alwaysEdible,
        int useDurationTicks
    ) {
        public boolean ok() {
            return status == Status.OK;
        }
    }

    public record SleepStartResult(Status status, String detail, @Nullable BlockPosDto bedHeadPos) {
        public boolean ok() {
            return status == Status.OK;
        }
    }

    public record ActionStatusResult(Status status, String detail) {
        public boolean ok() {
            return status == Status.OK;
        }
    }

    private EntityAndSurvivalInteractions() {}

    // --- Pure testable policy & safety helpers (zero MC Bootstrap required) ---

    public static boolean isAttackTargetRefused(
        boolean isPlayer,
        boolean isBoundOwner,
        boolean isSelf,
        boolean allowAttackPlayers
    ) {
        if (isSelf || isBoundOwner) {
            return true;
        }
        return isPlayer && !allowAttackPlayers;
    }

    public static boolean isAttackCooldownReady(float attackStrengthScale, float minScale) {
        return attackStrengthScale >= minScale;
    }

    public static boolean isFoodUseful(boolean alwaysEdible, int foodLevel) {
        return alwaysEdible || foodLevel < 20;
    }

    public static boolean isSafeLandingClearance(
        boolean belowSolid,
        boolean belowHazard,
        boolean feetPassable,
        boolean feetHazard,
        boolean headPassable,
        boolean headHazard
    ) {
        return belowSolid && !belowHazard && feetPassable && !feetHazard && headPassable && !headHazard;
    }

    public static boolean isHazardBlock(BlockState state) {
        return TerrainSnapshot.isHazardBlock(state);
    }

    public static String entityTypeIdOf(Entity entity) {
        if (entity == null) {
            return "";
        }
        ResourceLocation key = ForgeRegistries.ENTITY_TYPES.getKey(entity.getType());
        return key == null ? "" : key.toString();
    }

    public record FoodCandidate(
        int inventorySlot,
        boolean harmfulEffect,
        int nutrition,
        float saturationModifier,
        int slotPreference
    ) {
        public float effectiveScore() {
            return nutrition + nutrition * saturationModifier * 2.0F;
        }
    }

    /**
     * Pure testable food ranking: strictly prefers foods without harmful effects,
     * then higher nutrition + saturation score, then hand/hotbar/main slot order.
     */
    public static int selectBestFoodCandidateIndex(List<FoodCandidate> candidates) {
        if (candidates == null || candidates.isEmpty()) {
            return -1;
        }
        int bestIdx = 0;
        FoodCandidate best = candidates.get(0);
        for (int i = 1; i < candidates.size(); i++) {
            FoodCandidate cur = candidates.get(i);
            if (compareFoodCandidates(cur, best) < 0) {
                best = cur;
                bestIdx = i;
            }
        }
        return bestIdx;
    }

    private static int compareFoodCandidates(FoodCandidate a, FoodCandidate b) {
        if (a.harmfulEffect() != b.harmfulEffect()) {
            return a.harmfulEffect() ? 1 : -1;
        }
        int scoreCmp = Float.compare(b.effectiveScore(), a.effectiveScore());
        if (scoreCmp != 0) {
            return scoreCmp;
        }
        int nutCmp = Integer.compare(b.nutrition(), a.nutrition());
        if (nutCmp != 0) {
            return nutCmp;
        }
        int prefCmp = Integer.compare(a.slotPreference(), b.slotPreference());
        if (prefCmp != 0) {
            return prefCmp;
        }
        return Integer.compare(a.inventorySlot(), b.inventorySlot());
    }

    private static boolean hasHarmfulEffect(@Nullable FoodProperties props) {
        if (props == null) {
            return false;
        }
        for (var pair : props.getEffects()) {
            var eff = pair.getFirst();
            float prob = pair.getSecond() == null ? 0.0F : pair.getSecond();
            if (prob > 0.0F && eff != null && eff.getEffect() != null
                && eff.getEffect().getCategory() == MobEffectCategory.HARMFUL) {
                return true;
            }
        }
        return false;
    }

    // --- Live entity & survival helpers ---

    @Nullable
    public static Entity resolveTargetEntity(
        ServerLevel level,
        CompanionPlayer companion,
        @Nullable String entityUuidRaw,
        @Nullable String entityTypeRaw,
        double searchRadius
    ) {
        if (level == null || companion == null) {
            return null;
        }
        if (entityUuidRaw != null && !entityUuidRaw.isBlank()) {
            try {
                UUID uuid = UUID.fromString(entityUuidRaw.trim());
                Entity e = level.getEntity(uuid);
                if (e != null && e.isAlive() && !e.isRemoved() && e != companion && level.hasChunkAt(e.blockPosition())) {
                    return e;
                }
                return null;
            } catch (IllegalArgumentException ignored) {
                return null;
            }
        }
        if (entityTypeRaw == null || entityTypeRaw.isBlank()) {
            return null;
        }
        String norm = entityTypeRaw.trim().toLowerCase(Locale.ROOT);
        if (!norm.contains(":")) {
            norm = "minecraft:" + norm;
        }
        double r = Math.max(1.0, Math.min(searchRadius > 0 ? searchRadius : DEFAULT_ENTITY_SEARCH_RADIUS, 24.0));
        AABB box = companion.getBoundingBox().inflate(r);
        List<Entity> candidates = level.getEntities(companion, box, e ->
            e.isAlive() && !e.isRemoved() && level.hasChunkAt(e.blockPosition())
        );
        Entity best = null;
        double bestDistSq = Double.POSITIVE_INFINITY;
        for (Entity e : candidates) {
            if (!norm.equals(entityTypeIdOf(e).toLowerCase(Locale.ROOT))) {
                continue;
            }
            double d = e.distanceToSqr(companion);
            if (d < bestDistSq) {
                bestDistSq = d;
                best = e;
            }
        }
        return best;
    }

    public static EntityCheckResult checkAttackPreconditions(
        ServerLevel level,
        CompanionPlayer companion,
        AccessPolicy accessPolicy,
        @Nullable ServerPlayer boundOwner,
        @Nullable String entityUuid,
        @Nullable String entityType,
        double maxReach
    ) {
        Entity target = resolveTargetEntity(level, companion, entityUuid, entityType, DEFAULT_ENTITY_SEARCH_RADIUS);
        if (target == null) {
            return new EntityCheckResult(Status.FAILED, "Target entity not found or unloaded", null);
        }
        boolean isPlayer = target instanceof Player;
        boolean isBoundOwner = boundOwner != null && boundOwner.getUUID().equals(target.getUUID());
        boolean isSelf = target == companion;
        if (isAttackTargetRefused(isPlayer, isBoundOwner, isSelf, false)) {
            return new EntityCheckResult(Status.PROTECTION_DENIED,
                "Refusing to attack " + (isBoundOwner ? "bound owner" : (isSelf ? "self" : "player entity")), null);
        }
        if (accessPolicy.isBlockProtectedForModify(level, BlockPosDto.from(target.blockPosition()))) {
            return new EntityCheckResult(Status.PROTECTION_DENIED,
                "Target entity stands inside protected zone at " + BlockPosDto.from(target.blockPosition()).key(), null);
        }
        double reach = Math.max(1.0, Math.min(maxReach > 0 ? maxReach : DEFAULT_ATTACK_REACH, MAX_ENTITY_REACH));
        double dist = distanceEyeToBox(companion.getEyePosition(), target.getBoundingBox());
        if (dist > reach) {
            return new EntityCheckResult(Status.FAILED,
                "Target entity out of attack reach (" + String.format("%.2f", dist) + " > " + String.format("%.2f", reach) + ")", null);
        }
        if (!companion.hasLineOfSight(target)) {
            return new EntityCheckResult(Status.FAILED, "No line of sight to target entity", null);
        }
        if (!isAttackCooldownReady(companion.getAttackStrengthScale(0.5F), DEFAULT_MIN_ATTACK_SCALE)) {
            return new EntityCheckResult(Status.IN_PROGRESS, "Waiting for attack cooldown", target);
        }
        return new EntityCheckResult(Status.OK, "", target);
    }

    public static ActionStatusResult performAttack(CompanionPlayer companion, Entity target) {
        boolean aliveBefore = target.isAlive();
        float healthBefore = (target instanceof LivingEntity le) ? le.getHealth() : Float.NaN;
        int hurtBefore = (target instanceof LivingEntity le) ? le.hurtTime : 0;
        Vec3 velBefore = target.getDeltaMovement();

        companion.stepFacingToward(target.getBoundingBox().getCenter(), CompanionPlayer.FacingOwner.AIM);
        companion.swing(InteractionHand.MAIN_HAND, true);
        companion.attack(target);
        companion.inventoryMenu.broadcastChanges();

        boolean removedOrKilled = target.isRemoved() || (aliveBefore && !target.isAlive());
        boolean healthDropped = (target instanceof LivingEntity le)
            && !Float.isNaN(healthBefore) && le.getHealth() < healthBefore;
        boolean hurtTriggered = (target instanceof LivingEntity le) && le.hurtTime > hurtBefore;
        boolean knocked = !target.getDeltaMovement().equals(velBefore);

        List<String> changes = new ArrayList<>(4);
        if (removedOrKilled) changes.add("removed");
        if (healthDropped) changes.add("health_delta=" + String.format("%.2f", ((LivingEntity) target).getHealth() - healthBefore));
        if (hurtTriggered) changes.add("hurt");
        if (knocked) changes.add("knockback");
        if (!changes.isEmpty()) {
            return new ActionStatusResult(Status.OK,
                "Attack verified (" + String.join(",", changes) + ") on " + entityTypeIdOf(target) + " (id=" + target.getId() + ")");
        }
        return new ActionStatusResult(Status.FAILED,
            "Attack caused no state change on " + entityTypeIdOf(target) + " (id=" + target.getId() + ")");
    }

    public static EntityCheckResult checkUseEntityPreconditions(
        ServerLevel level,
        CompanionPlayer companion,
        AccessPolicy accessPolicy,
        @Nullable String entityUuid,
        @Nullable String entityType,
        double maxReach,
        boolean requireMountable
    ) {
        Entity target = resolveTargetEntity(level, companion, entityUuid, entityType, DEFAULT_ENTITY_SEARCH_RADIUS);
        if (target == null) {
            return new EntityCheckResult(Status.FAILED, "Target entity not found or unloaded", null);
        }
        if (target == companion) {
            return new EntityCheckResult(Status.FAILED, "Cannot interact with self", null);
        }
        if (accessPolicy.isBlockProtectedForModify(level, BlockPosDto.from(target.blockPosition()))) {
            return new EntityCheckResult(Status.PROTECTION_DENIED,
                "Target entity stands inside protected zone at " + BlockPosDto.from(target.blockPosition()).key(), null);
        }
        double reach = Math.max(1.0, Math.min(maxReach > 0 ? maxReach : MAX_ENTITY_REACH, MAX_ENTITY_REACH));
        double dist = distanceEyeToBox(companion.getEyePosition(), target.getBoundingBox());
        if (dist > reach) {
            return new EntityCheckResult(Status.FAILED,
                "Target entity out of reach (" + String.format("%.2f", dist) + " > " + String.format("%.2f", reach) + ")", null);
        }
        if (!companion.hasLineOfSight(target)) {
            return new EntityCheckResult(Status.FAILED, "No line of sight to target entity", null);
        }
        return new EntityCheckResult(Status.OK, "", target);
    }

    public static ActionStatusResult performInteractEntity(CompanionPlayer companion, Entity target, InteractionHand hand) {
        PacketEvidenceBus.SlotItemSnapshot handBefore = PacketEvidenceBus.captureItemStack(-1, companion.getItemInHand(hand));
        Entity vehicleBefore = companion.getVehicle();
        AbstractContainerMenu menuBefore = companion.containerMenu;
        int passengersBefore = target.getPassengers().size();
        boolean removedBefore = target.isRemoved();

        companion.stepFacingToward(target.getBoundingBox().getCenter(), CompanionPlayer.FacingOwner.AIM);
        companion.swing(hand, true);
        InteractionResult res = companion.interactOn(target, hand);
        companion.inventoryMenu.broadcastChanges();
        if (companion.containerMenu != null) {
            companion.containerMenu.broadcastChanges();
        }

        PacketEvidenceBus.SlotItemSnapshot handAfter = PacketEvidenceBus.captureItemStack(-1, companion.getItemInHand(hand));
        boolean mountedChanged = companion.getVehicle() != vehicleBefore;
        boolean menuOpened = companion.containerMenu != menuBefore;
        boolean handChanged = !handAfter.equals(handBefore);
        boolean passengersChanged = target.getPassengers().size() != passengersBefore;
        boolean targetRemoved = target.isRemoved() && !removedBefore;
        boolean consumed = res.consumesAction();

        List<String> changes = new ArrayList<>(6);
        if (mountedChanged) changes.add(companion.getVehicle() != null ? "mounted" : "dismounted");
        if (menuOpened) changes.add("opened_menu");
        if (handChanged) changes.add("hand_changed");
        if (passengersChanged) changes.add("passengers_changed");
        if (targetRemoved) changes.add("target_removed");
        if (consumed) changes.add("consumed");

        if (!changes.isEmpty()) {
            return new ActionStatusResult(Status.OK,
                "interactOn verified (" + String.join(",", changes) + ") on " + entityTypeIdOf(target) + " (id=" + target.getId() + ")");
        }
        return new ActionStatusResult(Status.FAILED,
            "interactOn caused no change on " + entityTypeIdOf(target) + " (" + res + ")");
    }

    public static ActionStatusResult performDismount(CompanionPlayer companion) {
        Entity vehicle = companion.getVehicle();
        if (vehicle == null) {
            return new ActionStatusResult(Status.OK, "Not riding any vehicle");
        }
        String vehicleId = entityTypeIdOf(vehicle);
        companion.stopRiding();
        if (companion.getVehicle() == null) {
            return new ActionStatusResult(Status.OK, "Dismount verified from " + vehicleId);
        }
        return new ActionStatusResult(Status.FAILED, "stopRiding did not dismount from " + vehicleId);
    }

    /**
     * Selects an eligible edible stack from hand, hotbar, or main inventory via genuine hotbar/SWAP actions.
     * Caller must verify !isStopped and empty cursor before invoking.
     */
    public static FoodSelectResult prepareEdibleHand(
        CompanionPlayer companion,
        InteractionHand preferredHand,
        @Nullable String itemId,
        @Nullable String itemTag
    ) {
        if (companion.containerMenu != companion.inventoryMenu) {
            if (!companion.containerMenu.getCarried().isEmpty()) {
                return new FoodSelectResult(Status.FAILED, "Cursor non-empty; cannot eat", preferredHand, -1, "minecraft:air", 0, false, 0);
            }
            companion.closeContainer();
        }
        String spec = (itemId != null && !itemId.isBlank()) ? itemId.trim()
            : ((itemTag != null && !itemTag.isBlank()) ? itemTag.trim() : null);

        var inv = companion.getInventory();
        List<FoodCandidate> candidates = new ArrayList<>();
        ItemStack current = companion.getItemInHand(preferredHand);
        if (isMatchingEdible(current, companion, spec)) {
            FoodProperties props = current.getFoodProperties(companion);
            int curSlot = preferredHand == InteractionHand.OFF_HAND ? -2 : inv.selected;
            candidates.add(new FoodCandidate(
                curSlot,
                hasHarmfulEffect(props),
                props != null ? props.getNutrition() : 0,
                props != null ? props.getSaturationModifier() : 0.0F,
                0
            ));
        }
        for (int hb = 0; hb < 9; hb++) {
            if (preferredHand == InteractionHand.MAIN_HAND && hb == inv.selected) continue;
            ItemStack st = inv.items.get(hb);
            if (isMatchingEdible(st, companion, spec)) {
                FoodProperties props = st.getFoodProperties(companion);
                candidates.add(new FoodCandidate(
                    hb,
                    hasHarmfulEffect(props),
                    props != null ? props.getNutrition() : 0,
                    props != null ? props.getSaturationModifier() : 0.0F,
                    1
                ));
            }
        }
        for (int slot = 9; slot < 36; slot++) {
            ItemStack st = inv.items.get(slot);
            if (isMatchingEdible(st, companion, spec)) {
                FoodProperties props = st.getFoodProperties(companion);
                candidates.add(new FoodCandidate(
                    slot,
                    hasHarmfulEffect(props),
                    props != null ? props.getNutrition() : 0,
                    props != null ? props.getSaturationModifier() : 0.0F,
                    2
                ));
            }
        }

        int winnerIdx = selectBestFoodCandidateIndex(candidates);
        if (winnerIdx >= 0) {
            FoodCandidate winner = candidates.get(winnerIdx);
            if (winner.slotPreference() == 0) {
                return buildFoodResult(companion.getItemInHand(preferredHand), companion, preferredHand);
            }
            if (winner.slotPreference() == 1) {
                WorldInteractions.ActionResult sel = WorldInteractions.selectHotbar(companion, winner.inventorySlot());
                if (!sel.ok()) {
                    return new FoodSelectResult(Status.FAILED, sel.detail(), InteractionHand.MAIN_HAND, -1, "minecraft:air", 0, false, 0);
                }
                return buildFoodResult(companion.getMainHandItem(), companion, InteractionHand.MAIN_HAND);
            }
            int hotbar = inv.selected;
            companion.inventoryMenu.clicked(winner.inventorySlot(), hotbar, ClickType.SWAP, companion);
            companion.inventoryMenu.broadcastChanges();
            ItemStack swapped = companion.getMainHandItem();
            if (isMatchingEdible(swapped, companion, spec)) {
                return buildFoodResult(swapped, companion, InteractionHand.MAIN_HAND);
            }
        }

        return new FoodSelectResult(
            Status.INSUFFICIENT_STOCK,
            spec != null ? "No edible item matching " + spec + " in inventory" : "No edible food available in inventory (or hunger is full)",
            preferredHand, -1, "minecraft:air", 0, false, 0
        );
    }

    public static SleepStartResult startSleepInNearestOrTargetBed(
        ServerLevel level,
        CompanionPlayer companion,
        AccessPolicy accessPolicy,
        @Nullable BlockPosDto targetBedPos
    ) {
        return startSleepInNearestOrTargetBed(level, companion, accessPolicy, targetBedPos, null);
    }

    public static SleepStartResult startSleepInNearestOrTargetBed(
        ServerLevel level,
        CompanionPlayer companion,
        AccessPolicy accessPolicy,
        @Nullable BlockPosDto targetBedPos,
        @Nullable java.util.function.Consumer<BlockPosDto> onValidatedBeforeSleep
    ) {
        // NEVER modify GameRules.RULE_PLAYERS_SLEEPING_PERCENTAGE.
        BlockPos bedPos = targetBedPos != null
            ? targetBedPos.toBlockPos()
            : findNearbyBed(level, companion, accessPolicy, DEFAULT_BED_SEARCH_RADIUS);
        if (bedPos == null) {
            return new SleepStartResult(Status.FAILED, "No accessible bed found nearby", null);
        }
        if (!level.hasChunkAt(bedPos)) {
            return new SleepStartResult(Status.FAILED, "Bed chunk is unloaded", null);
        }
        BlockState state = level.getBlockState(bedPos);
        if (!(state.getBlock() instanceof BedBlock)) {
            return new SleepStartResult(Status.FAILED, "Block at " + BlockPosDto.from(bedPos).key() + " is not a bed", null);
        }
        BlockPos headPos = state.getValue(BedBlock.PART) == BedPart.HEAD
            ? bedPos
            : bedPos.relative(state.getValue(HorizontalDirectionalBlock.FACING));
        if (!level.hasChunkAt(headPos)) {
            return new SleepStartResult(Status.FAILED, "Bed head chunk is unloaded", null);
        }
        BlockPosDto headDto = BlockPosDto.from(headPos);
        if (accessPolicy.checkContainerAccess(level, BlockPosDto.from(bedPos)) != AccessPolicy.ContainerAccess.ALLOWED
            || accessPolicy.checkContainerAccess(level, headDto) != AccessPolicy.ContainerAccess.ALLOWED) {
            return new SleepStartResult(Status.PROTECTION_DENIED, "Bed at " + headDto.key() + " is protected", null);
        }
        double dist = headDto.distanceTo(companion.getX(), companion.getEyeY(), companion.getZ());
        if (dist > MAX_ENTITY_REACH) {
            return new SleepStartResult(Status.FAILED,
                "Bed out of reach (" + String.format("%.2f", dist) + " > 4.5)", headDto);
        }
        BlockState headState = level.getBlockState(headPos);
        if (!(headState.getBlock() instanceof BedBlock)) {
            return new SleepStartResult(Status.FAILED, "Bed head block missing at " + headDto.key(), headDto);
        }
        if (Boolean.TRUE.equals(headState.getValue(BedBlock.OCCUPIED))) {
            return new SleepStartResult(Status.FAILED, "Bed at " + headDto.key() + " is already occupied", headDto);
        }
        if (onValidatedBeforeSleep != null) {
            onValidatedBeforeSleep.accept(headDto);
        }
        Either<Player.BedSleepingProblem, Unit> res = companion.startSleepInBed(headPos);
        if (res.left().isPresent()) {
            return new SleepStartResult(Status.FAILED, "Cannot sleep: " + res.left().get().name(), headDto);
        }
        if (!companion.isSleeping()) {
            return new SleepStartResult(Status.FAILED, "startSleepInBed did not enter sleeping state at " + headDto.key(), headDto);
        }
        return new SleepStartResult(Status.OK, "Entered bed at " + headDto.key() + " (sleeping=true)", headDto);
    }

    @Nullable
    public static BlockPosDto findSafeDismountLanding(ServerLevel level, BlockPos vehiclePos) {
        if (level == null || vehiclePos == null) {
            return null;
        }
        int[][] offsets = {
            {1, 0}, {-1, 0}, {0, 1}, {0, -1},
            {1, 1}, {-1, 1}, {1, -1}, {-1, -1},
            {0, 0}
        };
        for (int dy : new int[]{0, 1, -1}) {
            for (int[] off : offsets) {
                BlockPos cand = vehiclePos.offset(off[0], dy, off[1]);
                if (!level.hasChunkAt(cand) || !level.hasChunkAt(cand.below()) || !level.hasChunkAt(cand.above())) {
                    continue;
                }
                BlockState below = level.getBlockState(cand.below());
                BlockState feet = level.getBlockState(cand);
                BlockState head = level.getBlockState(cand.above());
                boolean belowSolid = !below.getCollisionShape(level, cand.below()).isEmpty();
                boolean feetPassable = feet.getCollisionShape(level, cand).isEmpty();
                boolean headPassable = head.getCollisionShape(level, cand.above()).isEmpty();
                if (isSafeLandingClearance(
                    belowSolid, isHazardBlock(below),
                    feetPassable, isHazardBlock(feet),
                    headPassable, isHazardBlock(head)
                )) {
                    return BlockPosDto.from(cand);
                }
            }
        }
        return null;
    }

    @Nullable
    private static BlockPos findNearbyBed(
        ServerLevel level,
        CompanionPlayer companion,
        AccessPolicy accessPolicy,
        int radius
    ) {
        BlockPos origin = companion.blockPosition();
        int r = Math.max(1, Math.min(radius, 8));
        int minY = Math.max(level.getMinBuildHeight(), origin.getY() - 2);
        int maxY = Math.min(level.getMaxBuildHeight() - 1, origin.getY() + 2);
        BlockPos best = null;
        double bestDistSq = Double.POSITIVE_INFINITY;
        BlockPos.MutableBlockPos cursor = new BlockPos.MutableBlockPos();
        for (int x = origin.getX() - r; x <= origin.getX() + r; x++) {
            int cx = x >> 4;
            for (int z = origin.getZ() - r; z <= origin.getZ() + r; z++) {
                int cz = z >> 4;
                if (!level.getChunkSource().hasChunk(cx, cz)) continue;
                LevelChunk chunk = level.getChunkSource().getChunkNow(cx, cz);
                if (chunk == null) continue;
                for (int y = minY; y <= maxY; y++) {
                    cursor.set(x, y, z);
                    BlockState st = chunk.getBlockState(cursor);
                    if (!(st.getBlock() instanceof BedBlock)) continue;
                    BlockPosDto dto = BlockPosDto.from(cursor);
                    if (accessPolicy.checkContainerAccess(level, dto) != AccessPolicy.ContainerAccess.ALLOWED) continue;
                    double d = cursor.distSqr(origin);
                    if (d < bestDistSq) {
                        bestDistSq = d;
                        best = cursor.immutable();
                    }
                }
            }
        }
        return best;
    }

    private static boolean isMatchingEdible(ItemStack stack, CompanionPlayer companion, @Nullable String spec) {
        if (stack == null || stack.isEmpty() || !stack.isEdible()) {
            return false;
        }
        FoodProperties props = stack.getFoodProperties(companion);
        boolean always = props != null && props.canAlwaysEat();
        if (!companion.canEat(always) || !isFoodUseful(always, companion.getFoodData().getFoodLevel())) {
            return false;
        }
        if (spec == null) {
            return true;
        }
        String id = PacketEvidenceBus.itemIdOf(stack);
        if (ItemMatcher.isTagSpec(spec)) {
            Set<String> tags = new HashSet<>();
            stack.getTags().forEach(tk -> tags.add(tk.location().toString()));
            return ItemMatcher.matches(spec, id, Map.of(id, tags));
        }
        return ItemMatcher.matches(spec, id, Map.of());
    }

    private static FoodSelectResult buildFoodResult(ItemStack stack, CompanionPlayer companion, InteractionHand hand) {
        int menuSlot = (hand == InteractionHand.OFF_HAND) ? 45 : (36 + companion.getInventory().selected);
        FoodProperties props = stack.getFoodProperties(companion);
        boolean always = props != null && props.canAlwaysEat();
        return new FoodSelectResult(
            Status.OK, "", hand, menuSlot,
            PacketEvidenceBus.itemIdOf(stack), stack.getCount(), always, stack.getUseDuration()
        );
    }

    private static double distanceEyeToBox(Vec3 eye, AABB box) {
        double cx = Math.max(box.minX, Math.min(eye.x, box.maxX));
        double cy = Math.max(box.minY, Math.min(eye.y, box.maxY));
        double cz = Math.max(box.minZ, Math.min(eye.z, box.maxZ));
        return eye.distanceTo(new Vec3(cx, cy, cz));
    }
}
