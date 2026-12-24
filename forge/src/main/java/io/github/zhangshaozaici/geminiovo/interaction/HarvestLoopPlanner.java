package io.github.zhangshaozaici.geminiovo.interaction;

import io.github.zhangshaozaici.geminiovo.model.BlockPosDto;
import net.minecraft.resources.ResourceLocation;
import net.minecraft.tags.TagKey;
import net.minecraft.world.level.block.Block;
import net.minecraftforge.registries.ForgeRegistries;
import net.minecraftforge.registries.tags.ITagManager;

import javax.annotation.Nullable;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.EnumMap;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.function.Function;
import java.util.function.Predicate;

/**
 * Pure domain core for Wave C2 {@code harvest_blocks}: frozen target set,
 * same-stand-position target selection, safety caps, out-of-scope chain-mine
 * detection, strict mutually-exclusive accounting, and pure tool selection.
 *
 * <p>Has zero side effects on Minecraft world/player state and never grants
 * execution authority; Round 3B execution wiring remains responsible for
 * live access checks, raycasts, packet evidence, and stop-generation gating.
 */
public final class HarvestLoopPlanner {
    private HarvestLoopPlanner() {}

    public static final int MIN_RADIUS = 1;
    public static final int MAX_RADIUS = 8;
    public static final int MIN_MAX_BLOCKS = 1;
    public static final int MAX_BLOCKS_LIMIT = 64;
    public static final int MAX_RELOCATES_PER_TARGET = 2;
    public static final int MAX_CONSECUTIVE_NO_PROGRESS = 2;

    public static final String ORDER_NEAREST = "nearest";
    public static final String ORDER_BOTTOM_UP = "bottom_up";
    public static final String ORDER_TOP_DOWN = "top_down";

    public static final String STOP_OWNER_STOPPED = "owner_stopped";
    public static final String STOP_BLOCK_DISAPPEARED = "block_disappeared";
    public static final String STOP_MAX_RELOCATES = "max_relocates_per_target";
    public static final String STOP_MAX_NO_PROGRESS = "max_consecutive_no_progress";
    public static final String STOP_UNKNOWN_EFFECT = "unknown_effect";

    private static final double SPEED_EPSILON = 1e-9;

    private static final Set<String> VALID_ORDERS = Set.of(
        ORDER_NEAREST,
        ORDER_BOTTOM_UP,
        ORDER_TOP_DOWN
    );

    private static final Set<String> AIR_BLOCK_IDS = Set.of(
        "minecraft:air",
        "minecraft:cave_air",
        "minecraft:void_air"
    );

    public enum TargetState {
        PENDING,
        IN_FLIGHT,
        CONFIRMED,
        SKIPPED_AIR,
        SKIPPED_REPLACED,
        UNRESOLVED,
        STOPPED,
        FAILED
    }

    public enum LiveBlockDecision {
        PROCEED,
        SKIP_ALREADY_AIR,
        STOP_BLOCK_DISAPPEARED,
        SKIP_REPLACED
    }

    public enum SelectionKind {
        DEFERRED,
        REACHABLE_HERE,
        RELOCATE_REQUIRED,
        DONE,
        STOPPED
    }

    public enum SlotKind {
        MAIN_HAND(0),
        HOTBAR(1),
        MAIN_INVENTORY(2);

        private final int swapCost;

        SlotKind(int swapCost) {
            this.swapCost = swapCost;
        }

        public int swapCost() {
            return swapCost;
        }
    }

    public enum ToolAction {
        KEEP_MAIN_HAND,
        SELECT_HOTBAR,
        SELF_SWAP,
        NONE
    }

    public record ScannedTarget(BlockPosDto pos, String blockId) {
        public ScannedTarget {
            Objects.requireNonNull(pos, "pos");
            Objects.requireNonNull(blockId, "blockId");
            if (blockId.isBlank()) {
                throw new IllegalArgumentException("blockId must not be blank");
            }
        }
    }

    /**
     * Mutually-exclusive accounting snapshot:
     * {@code matched == confirmed + skipped + unresolved + remaining + failed}.
     * {@code attempted} counts issued write operations and is never summed into target states.
     * {@code remaining} includes {@code PENDING}, {@code IN_FLIGHT}, and {@code STOPPED} targets.
     */
    public record HarvestSummary(
        int matched,
        int attempted,
        int confirmed,
        int skipped,
        int unresolved,
        int remaining,
        int failed,
        int collected,
        int replanted,
        int breakBudgetOccupied,
        @Nullable String stopReason,
        boolean truncated
    ) {}

    public record TargetSelection(
        SelectionKind kind,
        @Nullable ScannedTarget target,
        @Nullable TargetReachPolicy.HitCandidate hit
    ) {}

    public record ToolCandidate(
        SlotKind slotKind,
        int menuSlotIndex,
        int hotbarIndex,
        String itemId,
        double destroySpeed,
        int remainingDurability,
        int maxDurability,
        boolean canCorrectlyHarvest,
        boolean reservedByOtherJob,
        boolean usable,
        boolean matchesMiningAction
    ) {
        public ToolCandidate(SlotKind slotKind, int menuSlotIndex, int hotbarIndex, String itemId,
            double destroySpeed, int remainingDurability, int maxDurability, boolean canCorrectlyHarvest,
            boolean reservedByOtherJob, boolean usable) {
            this(slotKind, menuSlotIndex, hotbarIndex, itemId, destroySpeed, remainingDurability,
                maxDurability, canCorrectlyHarvest, reservedByOtherJob, usable, false);
        }

        public ToolCandidate {
            Objects.requireNonNull(slotKind, "slotKind");
            Objects.requireNonNull(itemId, "itemId");
        }
    }

    public record ToolChoice(
        ToolAction action,
        @Nullable ToolCandidate candidate,
        String reason
    ) {}

    public static boolean isAirBlockId(@Nullable String blockId) {
        return blockId != null && AIR_BLOCK_IDS.contains(blockId.trim());
    }

    public static LiveBlockDecision classifyLiveBlock(
        String expectedBlockId,
        @Nullable String actualBlockId,
        boolean skipIfAir
    ) {
        Objects.requireNonNull(expectedBlockId, "expectedBlockId");
        if (actualBlockId != null && actualBlockId.equals(expectedBlockId)) {
            return LiveBlockDecision.PROCEED;
        }
        if (isAirBlockId(actualBlockId)) {
            return skipIfAir
                ? LiveBlockDecision.SKIP_ALREADY_AIR
                : LiveBlockDecision.STOP_BLOCK_DISAPPEARED;
        }
        return LiveBlockDecision.SKIP_REPLACED;
    }

    public static ToolChoice selectBestTool(
        @Nullable List<ToolCandidate> candidates,
        @Nullable String requestedItemId,
        boolean requiresCorrectTool
    ) {
        return selectBestTool(candidates, requestedItemId, requiresCorrectTool, null);
    }

    public static ToolChoice selectBestTool(
        @Nullable List<ToolCandidate> candidates,
        @Nullable String requestedItemId,
        boolean requiresCorrectTool,
        @Nullable String explicitMainHandItemId
    ) {
        if (candidates == null || candidates.isEmpty()) {
            return new ToolChoice(ToolAction.NONE, null, "no_candidates");
        }
        boolean hasRequest = requestedItemId != null && !requestedItemId.isBlank();
        String requested = hasRequest ? requestedItemId.trim() : null;
        boolean hasExplicit = !hasRequest && explicitMainHandItemId != null && !explicitMainHandItemId.isBlank();
        String explicit = hasExplicit ? explicitMainHandItemId.trim() : null;

        if (hasExplicit) {
            for (ToolCandidate candidate : candidates) {
                if (candidate == null || candidate.slotKind() != SlotKind.MAIN_HAND) {
                    continue;
                }
                if (!explicit.equals(candidate.itemId())) {
                    continue;
                }
                if (!candidate.usable() || candidate.reservedByOtherJob()) {
                    break;
                }
                if (!requiresCorrectTool || candidate.canCorrectlyHarvest()) {
                    return new ToolChoice(ToolAction.KEEP_MAIN_HAND, candidate, "explicit_tool_preserved");
                }
                return new ToolChoice(ToolAction.NONE, null, "explicit_tool_cannot_harvest");
            }
        }

        List<ToolCandidate> eligible = new ArrayList<>();
        boolean matchedRequested = false;
        boolean matchedReserved = false;
        boolean matchedUnusable = false;
        boolean matchedWrongHarvest = false;

        for (ToolCandidate candidate : candidates) {
            if (candidate == null) {
                continue;
            }
            if (hasRequest) {
                if (!requested.equals(candidate.itemId())) {
                    continue;
                }
                matchedRequested = true;
            }
            if (candidate.reservedByOtherJob()) {
                if (hasRequest) matchedReserved = true;
                continue;
            }
            if (!candidate.usable()) {
                if (hasRequest) matchedUnusable = true;
                continue;
            }
            if (requiresCorrectTool && !candidate.canCorrectlyHarvest()) {
                if (hasRequest) matchedWrongHarvest = true;
                continue;
            }
            eligible.add(candidate);
        }

        if (eligible.isEmpty()) {
            if (hasRequest) {
                if (!matchedRequested) {
                    return new ToolChoice(ToolAction.NONE, null, "requested_tool_missing");
                }
                if (matchedReserved) {
                    return new ToolChoice(ToolAction.NONE, null, "requested_tool_reserved");
                }
                if (matchedUnusable) {
                    return new ToolChoice(ToolAction.NONE, null, "requested_tool_unusable");
                }
                if (matchedWrongHarvest) {
                    return new ToolChoice(ToolAction.NONE, null, "requested_tool_cannot_harvest");
                }
            }
            return new ToolChoice(ToolAction.NONE, null, "no_eligible_tool");
        }

        ToolCandidate best = java.util.Collections.min(eligible, HarvestLoopPlanner::compareToolCandidates);
        ToolAction action = switch (best.slotKind()) {
            case MAIN_HAND -> ToolAction.KEEP_MAIN_HAND;
            case HOTBAR -> ToolAction.SELECT_HOTBAR;
            case MAIN_INVENTORY -> ToolAction.SELF_SWAP;
        };
        return new ToolChoice(
            action,
            best,
            hasRequest ? "requested_tool_selected" : "best_tool_selected"
        );
    }

    private static int compareToolCandidates(ToolCandidate a, ToolCandidate b) {
        if (a.matchesMiningAction() != b.matchesMiningAction()) return a.matchesMiningAction() ? -1 : 1;
        double speedA = sanitizeSpeed(a.destroySpeed());
        double speedB = sanitizeSpeed(b.destroySpeed());
        if (Math.abs(speedA - speedB) > SPEED_EPSILON) {
            return Double.compare(speedB, speedA);
        }
        int swapCmp = Integer.compare(a.slotKind().swapCost(), b.slotKind().swapCost());
        if (swapCmp != 0) {
            return swapCmp;
        }
        int durCmp = Integer.compare(b.remainingDurability(), a.remainingDurability());
        if (durCmp != 0) {
            return durCmp;
        }
        int menuCmp = Integer.compare(a.menuSlotIndex(), b.menuSlotIndex());
        if (menuCmp != 0) {
            return menuCmp;
        }
        int hotbarCmp = Integer.compare(a.hotbarIndex(), b.hotbarIndex());
        if (hotbarCmp != 0) {
            return hotbarCmp;
        }
        return a.itemId().compareTo(b.itemId());
    }

    private static double sanitizeSpeed(double speed) {
        if (Double.isNaN(speed) || Double.isInfinite(speed) || speed < 0.0) {
            return 0.0;
        }
        return speed;
    }

    private static String normalizeAndValidateOrder(String order) {
        if (order == null || order.isBlank()) {
            throw new IllegalArgumentException("order must not be blank");
        }
        String normalized = order.trim().toLowerCase(Locale.ROOT);
        if (!VALID_ORDERS.contains(normalized)) {
            throw new IllegalArgumentException("Unsupported harvest order: " + order);
        }
        return normalized;
    }

    public static boolean isBlockTagSpec(@Nullable String spec) {
        if (spec == null) return false;
        String trimmed = spec.trim();
        return trimmed.startsWith("#") && trimmed.length() > 1;
    }

    public static Set<String> expandBlockSpecs(Set<String> blockSpecs) {
        return expandBlockSpecs(blockSpecs, HarvestLoopPlanner::resolveForgeBlockTagMembers);
    }

    public static Set<String> expandBlockSpecs(
        Set<String> blockSpecs,
        Function<String, Set<String>> tagResolver
    ) {
        Set<String> validated = validateBlockSpecs(blockSpecs);
        Set<String> expanded = new LinkedHashSet<>();
        for (String spec : validated) {
            if (isBlockTagSpec(spec)) {
                Set<String> members = tagResolver != null ? tagResolver.apply(spec.substring(1)) : Set.of();
                if (members != null) {
                    expanded.addAll(members);
                }
            } else {
                expanded.add(spec);
            }
        }
        return Set.copyOf(expanded);
    }

    private static Set<String> resolveForgeBlockTagMembers(String rawTag) {
        ITagManager<Block> tagManager;
        try {
            tagManager = ForgeRegistries.BLOCKS == null ? null : ForgeRegistries.BLOCKS.tags();
        } catch (Throwable ignored) {
            return Set.of();
        }
        if (tagManager == null) {
            return Set.of();
        }
        String norm = rawTag.trim().toLowerCase(Locale.ROOT);
        Set<String> members = new LinkedHashSet<>();
        if (norm.contains(":")) {
            ResourceLocation rl = ResourceLocation.tryParse(norm);
            if (rl == null) {
                return Set.of();
            }
            TagKey<Block> key = tagManager.createTagKey(rl);
            if (!tagManager.isKnownTagName(key)) {
                return Set.of();
            }
            for (Block block : tagManager.getTag(key)) {
                ResourceLocation keyRl = ForgeRegistries.BLOCKS.getKey(block);
                if (keyRl != null) {
                    members.add(keyRl.toString());
                }
            }
            return Set.copyOf(members);
        }
        for (TagKey<Block> key : tagManager.getTagNames().toList()) {
            if (key.location().getPath().toLowerCase(Locale.ROOT).equals(norm)) {
                for (Block block : tagManager.getTag(key)) {
                    ResourceLocation keyRl = ForgeRegistries.BLOCKS.getKey(block);
                    if (keyRl != null) {
                        members.add(keyRl.toString());
                    }
                }
            }
        }
        return Set.copyOf(members);
    }

    private static Set<String> validateBlockSpecs(Set<String> blockSpecs) {
        if (blockSpecs == null || blockSpecs.isEmpty()) {
            throw new IllegalArgumentException("exactBlockIds must not be empty");
        }
        Set<String> validated = new LinkedHashSet<>();
        for (String id : blockSpecs) {
            if (id == null || id.isBlank()) {
                throw new IllegalArgumentException("exactBlockIds must not contain blank entries");
            }
            String trimmed = id.trim();
            if ("#".equals(trimmed)) {
                throw new IllegalArgumentException("Block tag spec must not be empty '#'");
            }
            validated.add(trimmed);
        }
        return Set.copyOf(validated);
    }

    private static long squaredDistance(BlockPosDto a, BlockPosDto b) {
        long dx = (long) a.x() - b.x();
        long dy = (long) a.y() - b.y();
        long dz = (long) a.z() - b.z();
        return dx * dx + dy * dy + dz * dz;
    }

    private static Comparator<ScannedTarget> comparatorFor(BlockPosDto origin, String order) {
        Comparator<ScannedTarget> coordTieBreak = Comparator
            .comparingInt((ScannedTarget t) -> t.pos().y())
            .thenComparingInt(t -> t.pos().x())
            .thenComparingInt(t -> t.pos().z());
        return switch (order) {
            case ORDER_NEAREST -> Comparator
                .comparingLong((ScannedTarget t) -> squaredDistance(origin, t.pos()))
                .thenComparing(coordTieBreak);
            case ORDER_BOTTOM_UP -> coordTieBreak;
            case ORDER_TOP_DOWN -> Comparator
                .comparingInt((ScannedTarget t) -> t.pos().y()).reversed()
                .thenComparingInt(t -> t.pos().x())
                .thenComparingInt(t -> t.pos().z());
            default -> throw new IllegalArgumentException("Unsupported harvest order: " + order);
        };
    }

    public static final class HarvestSession {
        private final BlockPosDto origin;
        private final int radius;
        private final Set<String> exactBlockIds;
        private final String order;
        private final int maxBlocks;
        private final boolean truncated;
        private final List<ScannedTarget> frozenTargets;
        private final Map<BlockPosDto, TargetState> targetStates = new LinkedHashMap<>();
        private final Map<BlockPosDto, Integer> relocateCounts = new HashMap<>();
        private final Map<BlockPosDto, String> failureReasons = new LinkedHashMap<>();
        private final Map<String, BlockPosDto> opToTarget = new HashMap<>();
        private final Map<BlockPosDto, String> activeOpByTarget = new HashMap<>();
        private final Set<String> occupiedOpIds = new HashSet<>();

        private int attempted;
        private int collected;
        private int replanted;
        private int consecutiveNoProgress;
        private int passNoProgressRounds;
        private boolean stopped;
        @Nullable
        private String stopReason;

        private HarvestSession(
            BlockPosDto origin,
            int radius,
            Set<String> exactBlockIds,
            String order,
            int maxBlocks,
            boolean truncated,
            List<ScannedTarget> frozenTargets
        ) {
            this.origin = origin;
            this.radius = radius;
            this.exactBlockIds = exactBlockIds;
            this.order = order;
            this.maxBlocks = maxBlocks;
            this.truncated = truncated;
            this.frozenTargets = List.copyOf(frozenTargets);
            for (ScannedTarget target : this.frozenTargets) {
                this.targetStates.put(target.pos(), TargetState.PENDING);
            }
        }

        public static HarvestSession create(
            BlockPosDto origin,
            int radius,
            Set<String> exactBlockIds,
            String order,
            int maxBlocks,
            List<ScannedTarget> initialScannedTargets
        ) {
            return create(origin, radius, exactBlockIds, order, maxBlocks, initialScannedTargets, false);
        }

        public static HarvestSession create(
            BlockPosDto origin,
            int radius,
            Set<String> exactBlockIds,
            String order,
            int maxBlocks,
            List<ScannedTarget> initialScannedTargets,
            boolean scanTruncated
        ) {
            return create(origin, radius, exactBlockIds, order, maxBlocks, initialScannedTargets, scanTruncated, null);
        }

        public static HarvestSession create(
            BlockPosDto origin,
            int radius,
            Set<String> blockSpecs,
            String order,
            int maxBlocks,
            List<ScannedTarget> initialScannedTargets,
            boolean scanTruncated,
            @Nullable Function<String, Set<String>> tagResolver
        ) {
            Objects.requireNonNull(origin, "origin");
            Objects.requireNonNull(initialScannedTargets, "initialScannedTargets");
            if (radius < MIN_RADIUS || radius > MAX_RADIUS) {
                throw new IllegalArgumentException(
                    "radius must be in [" + MIN_RADIUS + ".." + MAX_RADIUS + "], got " + radius
                );
            }
            if (maxBlocks < MIN_MAX_BLOCKS || maxBlocks > MAX_BLOCKS_LIMIT) {
                throw new IllegalArgumentException(
                    "maxBlocks must be in [" + MIN_MAX_BLOCKS + ".." + MAX_BLOCKS_LIMIT + "], got " + maxBlocks
                );
            }
            Set<String> validatedSpecs = validateBlockSpecs(blockSpecs);
            Set<String> expandedIds = tagResolver != null
                ? expandBlockSpecs(validatedSpecs, tagResolver)
                : expandBlockSpecs(validatedSpecs);
            String normalizedOrder = normalizeAndValidateOrder(order);
            long radiusSq = (long) radius * radius;

            Map<BlockPosDto, ScannedTarget> deduped = new LinkedHashMap<>();
            for (ScannedTarget candidate : initialScannedTargets) {
                if (candidate == null) {
                    continue;
                }
                if (!expandedIds.contains(candidate.blockId())) {
                    continue;
                }
                if (squaredDistance(origin, candidate.pos()) > radiusSq) {
                    continue;
                }
                deduped.putIfAbsent(candidate.pos(), candidate);
            }

            List<ScannedTarget> matched = new ArrayList<>(deduped.values());
            matched.sort(comparatorFor(origin, normalizedOrder));

            int cap = Math.min(maxBlocks, MAX_BLOCKS_LIMIT);
            boolean hitCap = matched.size() > cap;
            List<ScannedTarget> frozen = hitCap ? matched.subList(0, cap) : matched;
            return new HarvestSession(
                origin,
                radius,
                validatedSpecs,
                normalizedOrder,
                cap,
                scanTruncated || hitCap,
                frozen
            );
        }

        public BlockPosDto origin() {
            return origin;
        }

        public int radius() {
            return radius;
        }

        public Set<String> exactBlockIds() {
            return exactBlockIds;
        }

        public String order() {
            return order;
        }

        public int maxBlocks() {
            return maxBlocks;
        }

        public boolean truncated() {
            return truncated;
        }

        public List<ScannedTarget> frozenTargets() {
            return frozenTargets;
        }

        public boolean isStopped() {
            return stopped;
        }

        @Nullable
        public String stopReason() {
            return stopReason;
        }

        public int consecutiveNoProgress() {
            return consecutiveNoProgress;
        }

        @Nullable
        public TargetState targetState(BlockPosDto pos) {
            return targetStates.get(pos);
        }

        public int relocateCount(BlockPosDto pos) {
            return relocateCounts.getOrDefault(pos, 0);
        }

        public Map<BlockPosDto, String> failureReasons() {
            return Map.copyOf(failureReasons);
        }

        @Nullable
        public ScannedTarget peekNextPendingTarget(@Nullable BlockPosDto excludePos) {
            if (stopped) {
                return null;
            }
            for (ScannedTarget target : frozenTargets) {
                if (excludePos != null && excludePos.equals(target.pos())) {
                    continue;
                }
                if (targetStates.get(target.pos()) == TargetState.PENDING) {
                    return target;
                }
            }
            return null;
        }

        public int effectiveWriteCap(int remainingBreakBudget) {
            if (stopped || remainingBreakBudget <= 0) {
                return 0;
            }
            int byMaxBlocks = Math.max(0, maxBlocks - occupiedOpIds.size());
            return Math.min(byMaxBlocks, remainingBreakBudget);
        }

        // A pass ends at the end of the frozen list, even if raycasts span several ticks.
        // Only the target identity survives a tick. Never reuse a live hit after movement.
        private int scanIndex;
        @Nullable private ScannedTarget firstRelocation;
        @Nullable private ScannedTarget relocating;
        @Nullable private ScannedTarget aiming;
        @Nullable private ScannedTarget deferred;

        private void resetScan() {
            scanIndex = 0;
            firstRelocation = null;
            deferred = null;
        }

        public TargetSelection selectNextTarget(Predicate<BlockPosDto> reachableNow, BlockPosDto currentStandPos) {
            Objects.requireNonNull(currentStandPos);
            return scan(target -> reachableNow.test(target.pos())
                ? new TargetSelection(SelectionKind.REACHABLE_HERE, target, null) : null);
        }

        public TargetSelection selectNextTarget(Function<BlockPosDto, TargetReachPolicy.HitCandidate> probe) {
            return scan(target -> {
                var hit = probe.apply(target.pos());
                if (hit.reachable()) return new TargetSelection(SelectionKind.REACHABLE_HERE, target, hit);
                if ("raycast_budget_exhausted".equals(hit.failureReason())) {
                    return new TargetSelection(SelectionKind.DEFERRED, target, null);
                }
                return null;
            });
        }

        private TargetSelection scan(Function<ScannedTarget, TargetSelection> probe) {
            if (stopped) return new TargetSelection(SelectionKind.STOPPED, null, null);
            if (relocating != null && targetState(relocating.pos()) == TargetState.PENDING) {
                return new TargetSelection(SelectionKind.RELOCATE_REQUIRED, relocating, null);
            }
            relocating = null;
            if (aiming != null && targetState(aiming.pos()) == TargetState.PENDING) {
                TargetSelection refreshed = probe.apply(aiming);
                if (refreshed != null && refreshed.kind() == SelectionKind.REACHABLE_HERE) return refreshed;
            }
            aiming = null;
            while (scanIndex < frozenTargets.size()) {
                ScannedTarget target = frozenTargets.get(scanIndex);
                if (targetState(target.pos()) == TargetState.PENDING) {
                    TargetSelection choice = probe.apply(target);
                    if (choice != null && choice.kind() == SelectionKind.REACHABLE_HERE) {
                        resetScan();
                        aiming = target;
                        return choice;
                    }
                    // Retry a partial probe once with a new tick budget. Even one complex shape
                    // must not monopolize every future pass.
                    if (choice != null && deferred != target) {
                        deferred = target;
                        return choice;
                    }
                    if (firstRelocation == null && relocateCount(target.pos()) < MAX_RELOCATES_PER_TARGET) {
                        firstRelocation = target;
                    }
                }
                scanIndex++;
            }
            relocating = firstRelocation;
            resetScan();
            if (relocating != null) return new TargetSelection(SelectionKind.RELOCATE_REQUIRED, relocating, null);
            if (peekNextPendingTarget(null) == null) return new TargetSelection(SelectionKind.DONE, null, null);
            markStopped(STOP_MAX_RELOCATES);
            return new TargetSelection(SelectionKind.STOPPED, null, null);
        }

        public boolean recordRelocationAttempt(BlockPosDto targetPos) {
            Objects.requireNonNull(targetPos, "targetPos");
            TargetState current = requireKnownTarget(targetPos);
            if (stopped || current != TargetState.PENDING) {
                return false;
            }
            int count = relocateCounts.getOrDefault(targetPos, 0);
            if (count >= MAX_RELOCATES_PER_TARGET) {
                targetStates.put(targetPos, TargetState.FAILED);
                failureReasons.putIfAbsent(targetPos, STOP_MAX_RELOCATES);
                if (countState(TargetState.PENDING) == 0 && countState(TargetState.IN_FLIGHT) == 0) {
                    markStopped(STOP_MAX_RELOCATES);
                }
                return false;
            }
            if (relocating != null && relocating.pos().equals(targetPos)) {
                aiming = relocating;
                relocating = null;
            }
            relocateCounts.put(targetPos, count + 1);
            return true;
        }

        public void recordRelocationFailure(BlockPosDto targetPos) {
            recordRelocationFailure(targetPos, null);
        }

        public void recordRelocationFailure(BlockPosDto targetPos, @Nullable String reason) {
            Objects.requireNonNull(targetPos, "targetPos");
            TargetState current = requireKnownTarget(targetPos);
            if (stopped || current != TargetState.PENDING) {
                return;
            }
            if (relocating != null && relocating.pos().equals(targetPos)) relocating = null;
            recordFailureReason(targetPos, reason);
            int next = relocateCounts.getOrDefault(targetPos, 0) + 1;
            relocateCounts.put(targetPos, next);
            if (next >= MAX_RELOCATES_PER_TARGET) {
                targetStates.put(targetPos, TargetState.FAILED);
                if (countState(TargetState.PENDING) == 0 && countState(TargetState.IN_FLIGHT) == 0) {
                    markStopped(STOP_MAX_RELOCATES);
                }
            }
        }

        public boolean recordCompletedPassNoProgress() {
            if (stopped) {
                return false;
            }
            if (countState(TargetState.PENDING) == 0 && countState(TargetState.IN_FLIGHT) == 0) {
                markStopped(STOP_MAX_NO_PROGRESS);
                return true;
            }
            passNoProgressRounds++;
            consecutiveNoProgress = Math.max(consecutiveNoProgress, passNoProgressRounds);
            if (passNoProgressRounds >= MAX_CONSECUTIVE_NO_PROGRESS) {
                markStopped(STOP_MAX_NO_PROGRESS);
                return true;
            }
            return false;
        }

        public boolean beginBreakAttempt(BlockPosDto targetPos, String opId, int remainingBreakBudget) {
            Objects.requireNonNull(targetPos, "targetPos");
            if (opId == null || opId.isBlank()) {
                throw new IllegalArgumentException("opId must not be blank");
            }
            TargetState current = requireKnownTarget(targetPos);
            if (opToTarget.containsKey(opId)) {
                throw new IllegalArgumentException("Duplicate opId in HarvestSession: " + opId);
            }
            if (stopped || current != TargetState.PENDING) {
                return false;
            }
            if (effectiveWriteCap(remainingBreakBudget) <= 0) {
                return false;
            }
            targetStates.put(targetPos, TargetState.IN_FLIGHT);
            opToTarget.put(opId, targetPos);
            activeOpByTarget.put(targetPos, opId);
            occupiedOpIds.add(opId);
            attempted++;
            return true;
        }

        /**
         * Cancels an op registration strictly when the native interaction was definitely not issued.
         */
        public boolean abortUnissuedOp(String opId) {
            BlockPosDto targetPos = opToTarget.get(opId);
            if (targetPos == null) {
                return false;
            }
            if (targetStates.get(targetPos) != TargetState.IN_FLIGHT
                || !opId.equals(activeOpByTarget.get(targetPos))) {
                return false;
            }
            opToTarget.remove(opId);
            activeOpByTarget.remove(targetPos);
            occupiedOpIds.remove(opId);
            attempted = Math.max(0, attempted - 1);
            targetStates.put(targetPos, stopped ? TargetState.STOPPED : TargetState.PENDING);
            return true;
        }

        public boolean recordSkipAlreadyAir(BlockPosDto targetPos) {
            return recordSkip(targetPos, LiveBlockDecision.SKIP_ALREADY_AIR);
        }

        public boolean recordSkip(BlockPosDto targetPos, LiveBlockDecision decision) {
            TargetState skip = switch (decision) {
                case SKIP_ALREADY_AIR -> TargetState.SKIPPED_AIR;
                case SKIP_REPLACED -> TargetState.SKIPPED_REPLACED;
                default -> throw new IllegalArgumentException("Cannot skip " + decision);
            };
            TargetState current = requireKnownTarget(targetPos);
            if (stopped || current != TargetState.PENDING) {
                return false;
            }
            targetStates.put(targetPos, skip);
            return true;
        }

        public boolean recordTargetFailed(BlockPosDto targetPos) {
            return recordTargetFailed(targetPos, null);
        }

        public boolean recordTargetFailed(BlockPosDto targetPos, @Nullable String reason) {
            Objects.requireNonNull(targetPos, "targetPos");
            TargetState current = requireKnownTarget(targetPos);
            if (stopped || current != TargetState.PENDING) {
                return false;
            }
            recordFailureReason(targetPos, reason);
            targetStates.put(targetPos, TargetState.FAILED);
            if (countState(TargetState.PENDING) == 0 && countState(TargetState.IN_FLIGHT) == 0) {
                markStopped(STOP_MAX_NO_PROGRESS);
            }
            return true;
        }

        /**
         * Settles an {@code IN_FLIGHT} or {@code UNRESOLVED} break op as confirmed.
         * Duplicate confirmations are idempotent no-ops returning {@code false} and never
         * double-charge {@code breakBudgetOccupied}. Allowed even after {@link #markStopped()}
         * so already-issued ops still reconcile late packets without touching remaining targets.
         */
        public boolean recordOpConfirmed(String opId) {
            if (opId == null) {
                return false;
            }
            BlockPosDto targetPos = opToTarget.get(opId);
            if (targetPos == null || !opId.equals(activeOpByTarget.get(targetPos))) {
                return false;
            }
            TargetState current = targetStates.get(targetPos);
            if (current != TargetState.IN_FLIGHT && current != TargetState.UNRESOLVED) {
                return false;
            }
            targetStates.put(targetPos, TargetState.CONFIRMED);
            consecutiveNoProgress = 0;
            passNoProgressRounds = 0;
            return true;
        }

        /**
         * Marks an {@code IN_FLIGHT} op as {@code UNRESOLVED}. Keeps the op occupying 1 break budget.
         */
        public boolean markOpUnresolved(String opId) {
            if (opId == null) {
                return false;
            }
            BlockPosDto targetPos = opToTarget.get(opId);
            if (targetPos == null || !opId.equals(activeOpByTarget.get(targetPos))) {
                return false;
            }
            if (targetStates.get(targetPos) != TargetState.IN_FLIGHT) {
                return false;
            }
            // A pending receipt is not a failed attempt, even for the last frozen target.
            targetStates.put(targetPos, TargetState.UNRESOLVED);
            return true;
        }

        /**
         * Marks an {@code IN_FLIGHT} or {@code UNRESOLVED} op as {@code FAILED}.
         * Only frees the occupied break budget slot when {@code budgetConsumed} is {@code false}.
         */
        public boolean markOpFailed(String opId, boolean budgetConsumed) {
            if (opId == null) {
                return false;
            }
            BlockPosDto targetPos = opToTarget.get(opId);
            if (targetPos == null || !opId.equals(activeOpByTarget.get(targetPos))) {
                return false;
            }
            TargetState current = targetStates.get(targetPos);
            if (current != TargetState.IN_FLIGHT && current != TargetState.UNRESOLVED) {
                return false;
            }
            targetStates.put(targetPos, TargetState.FAILED);
            if (!budgetConsumed) {
                occupiedOpIds.remove(opId);
            }
            recordNoProgressInternal(STOP_MAX_NO_PROGRESS);
            return true;
        }

        public void markStopped() {
            markStopped(STOP_OWNER_STOPPED);
        }

        public void markStopped(@Nullable String reason) {
            String normalized = (reason == null || reason.isBlank()) ? STOP_OWNER_STOPPED : reason.trim();
            if (!stopped) {
                stopped = true;
                stopReason = normalized;
            }
            for (Map.Entry<BlockPosDto, TargetState> entry : targetStates.entrySet()) {
                if (entry.getValue() == TargetState.PENDING) {
                    entry.setValue(TargetState.STOPPED);
                }
            }
        }

        public void recordCollected(int delta) {
            if (delta < 0) {
                throw new IllegalArgumentException("collected delta must be >= 0, got " + delta);
            }
            collected += delta;
        }

        public void recordReplanted(int delta) {
            if (delta < 0) {
                throw new IllegalArgumentException("replanted delta must be >= 0, got " + delta);
            }
            replanted += delta;
        }

        public HarvestSummary summary() {
            EnumMap<TargetState, Integer> counts = new EnumMap<>(TargetState.class);
            for (TargetState state : targetStates.values()) {
                counts.merge(state, 1, Integer::sum);
            }
            int confirmed = counts.getOrDefault(TargetState.CONFIRMED, 0);
            int skipped = counts.getOrDefault(TargetState.SKIPPED_AIR, 0)
                + counts.getOrDefault(TargetState.SKIPPED_REPLACED, 0);
            int unresolved = counts.getOrDefault(TargetState.UNRESOLVED, 0);
            int failed = counts.getOrDefault(TargetState.FAILED, 0);
            int remaining = counts.getOrDefault(TargetState.PENDING, 0)
                + counts.getOrDefault(TargetState.IN_FLIGHT, 0)
                + counts.getOrDefault(TargetState.STOPPED, 0);
            return new HarvestSummary(
                frozenTargets.size(),
                attempted,
                confirmed,
                skipped,
                unresolved,
                remaining,
                failed,
                collected,
                replanted,
                occupiedOpIds.size(),
                stopReason,
                truncated
            );
        }

        private TargetState requireKnownTarget(BlockPosDto pos) {
            TargetState state = targetStates.get(pos);
            if (state == null) {
                throw new IllegalArgumentException("Position is not in frozen target set: " + pos.key());
            }
            return state;
        }

        private void recordFailureReason(BlockPosDto targetPos, @Nullable String reason) {
            if (reason != null && !reason.isBlank()) {
                failureReasons.put(targetPos, reason.trim());
            }
        }

        private void recordNoProgressInternal(String reasonIfExhausted) {
            consecutiveNoProgress++;
            if (stopped) {
                return;
            }
            if (consecutiveNoProgress >= MAX_CONSECUTIVE_NO_PROGRESS) {
                markStopped(STOP_MAX_NO_PROGRESS);
            } else if (countState(TargetState.PENDING) == 0 && countState(TargetState.IN_FLIGHT) == 0) {
                markStopped(reasonIfExhausted);
            }
        }

        private int countState(TargetState state) {
            int count = 0;
            for (TargetState value : targetStates.values()) {
                if (value == state) {
                    count++;
                }
            }
            return count;
        }
    }
}
