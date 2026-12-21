package io.github.zhangshaozaici.geminiovo.control;

import io.github.zhangshaozaici.geminiovo.action.ActionRegistry;
import io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer;
import io.github.zhangshaozaici.geminiovo.evidence.OperationJournal;
import io.github.zhangshaozaici.geminiovo.evidence.PacketEvidenceBus;
import io.github.zhangshaozaici.geminiovo.interaction.HarvestLoopPlanner;
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto;
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanStepDto;
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy;
import net.minecraft.core.BlockPos;
import net.minecraft.core.Direction;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.world.level.block.state.BlockState;

import javax.annotation.Nullable;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.UUID;
import java.util.function.Function;

/**
 * Checks whether plan steps can execute safely without colliding with unresolved
 * write operation footprints or a live non-empty companion cursor.
 * Driven by ActionRegistry metadata so every registered step type is explicitly guarded.
 */
public final class UnresolvedDependencyGuard {

    public static final int MAX_BLOCKING_OP_IDS = 4;

    public enum CheckMode {
        STATIC_PLAN,
        BEFORE_EXECUTE,
        CONTINUE_CONFIRMED_CURSOR
    }

    public record GuardResult(
        boolean allowed,
        @Nullable String errorCode,
        String reason,
        List<String> blockingOpIds
    ) {
        public GuardResult {
            blockingOpIds = boundOpIds(blockingOpIds);
        }

        public GuardResult(boolean allowed, @Nullable String errorCode, String reason) {
            this(allowed, errorCode, reason, List.of());
        }

        public static GuardResult ok() {
            return new GuardResult(true, null, "", List.of());
        }

        public static GuardResult blocked(String reason) {
            return new GuardResult(false, "UNRESOLVED_CONFLICT", reason, List.of());
        }

        public static GuardResult blocked(String reason, @Nullable String opId) {
            return (opId == null || opId.isBlank())
                ? blocked(reason)
                : new GuardResult(false, "UNRESOLVED_CONFLICT", reason, List.of(opId));
        }

        public static GuardResult blocked(String reason, List<String> opIds) {
            return new GuardResult(false, "UNRESOLVED_CONFLICT", reason, opIds);
        }
    }

    public static List<String> boundOpIds(@Nullable List<String> raw) {
        if (raw == null || raw.isEmpty()) {
            return List.of();
        }
        List<String> bounded = new java.util.ArrayList<>(Math.min(raw.size(), MAX_BLOCKING_OP_IDS));
        for (String id : raw) {
            if (id == null) continue;
            String trimmed = id.trim();
            if (trimmed.isEmpty() || bounded.contains(trimmed)) continue;
            bounded.add(trimmed);
            if (bounded.size() >= MAX_BLOCKING_OP_IDS) break;
        }
        return List.copyOf(bounded);
    }

    private static List<String> collectOpIds(List<OperationJournal.UnresolvedFootprint> footprints) {
        if (footprints == null || footprints.isEmpty()) {
            return List.of();
        }
        List<String> ids = new java.util.ArrayList<>(Math.min(footprints.size(), MAX_BLOCKING_OP_IDS));
        for (OperationJournal.UnresolvedFootprint u : footprints) {
            if (u == null || u.opId() == null) continue;
            String trimmed = u.opId().trim();
            if (trimmed.isEmpty() || ids.contains(trimmed)) continue;
            ids.add(trimmed);
            if (ids.size() >= MAX_BLOCKING_OP_IDS) break;
        }
        return List.copyOf(ids);
    }

    private UnresolvedDependencyGuard() {}

    public static GuardResult checkSteps(
        @Nullable List<PlanStepDto> steps,
        @Nullable String currentJobId,
        @Nullable ServerLevel level,
        AccessPolicy accessPolicy,
        @Nullable CompanionPlayer companion,
        @Nullable BlockPosDto currentOpenContainerPos,
        List<OperationJournal.UnresolvedFootprint> unresolved
    ) {
        return checkSteps(
            steps, currentJobId, level, accessPolicy, companion, currentOpenContainerPos,
            unresolved, CheckMode.STATIC_PLAN, false
        );
    }

    public static GuardResult checkSteps(
        @Nullable List<PlanStepDto> steps,
        @Nullable String currentJobId,
        @Nullable ServerLevel level,
        AccessPolicy accessPolicy,
        @Nullable CompanionPlayer companion,
        @Nullable BlockPosDto currentOpenContainerPos,
        List<OperationJournal.UnresolvedFootprint> unresolved,
        CheckMode mode,
        boolean sameJobAwaitingUnresolved
    ) {
        if (steps == null || steps.isEmpty()) {
            return GuardResult.ok();
        }
        CheckMode effectiveMode = mode == null ? CheckMode.STATIC_PLAN : mode;
        GuardResult firstBlocked = null;
        List<String> blockingIds = null;
        BlockPosDto virtualOpenPos = null;
        for (PlanStepDto step : steps) {
            if (step == null) {
                continue;
            }
            BlockPosDto effectiveOpenPos = virtualOpenPos != null ? virtualOpenPos : currentOpenContainerPos;
            GuardResult result = checkSingleStep(
                step, currentJobId, level, accessPolicy, companion, effectiveOpenPos,
                unresolved, effectiveMode, sameJobAwaitingUnresolved
            );
            if (!result.allowed()) {
                if (firstBlocked == null) {
                    firstBlocked = result;
                    blockingIds = new java.util.ArrayList<>(result.blockingOpIds());
                } else {
                    for (String id : result.blockingOpIds()) {
                        if (blockingIds.size() >= MAX_BLOCKING_OP_IDS) break;
                        if (!blockingIds.contains(id)) blockingIds.add(id);
                    }
                }
                if (blockingIds.size() >= MAX_BLOCKING_OP_IDS) {
                    break;
                }
            }
            String type = step.type() == null ? "" : step.type();
            if ("open_container".equals(type) && step.targetPos() != null) {
                virtualOpenPos = step.targetPos();
            } else if ("close_container".equals(type)) {
                virtualOpenPos = null;
            }
        }
        if (firstBlocked != null) {
            return new GuardResult(false, firstBlocked.errorCode(), firstBlocked.reason(), blockingIds);
        }
        return GuardResult.ok();
    }

    public static GuardResult checkSingleStep(
        @Nullable PlanStepDto step,
        @Nullable String currentJobId,
        @Nullable ServerLevel level,
        AccessPolicy accessPolicy,
        @Nullable CompanionPlayer companion,
        @Nullable BlockPosDto currentOpenContainerPos,
        List<OperationJournal.UnresolvedFootprint> unresolved
    ) {
        return checkSingleStep(
            step, currentJobId, level, accessPolicy, companion, currentOpenContainerPos,
            unresolved, CheckMode.STATIC_PLAN, false
        );
    }

    public static GuardResult checkSingleStep(
        @Nullable PlanStepDto step,
        @Nullable String currentJobId,
        @Nullable ServerLevel level,
        AccessPolicy accessPolicy,
        @Nullable CompanionPlayer companion,
        @Nullable BlockPosDto currentOpenContainerPos,
        List<OperationJournal.UnresolvedFootprint> unresolved,
        CheckMode mode,
        boolean sameJobAwaitingUnresolved
    ) {
        if (step == null) {
            return GuardResult.ok();
        }
        CheckMode effectiveMode = mode == null ? CheckMode.STATIC_PLAN : mode;
        String type = step.type() == null ? "" : step.type();
        ActionRegistry.ActionSpec spec = ActionRegistry.get(type);

        boolean autoEquip = usesAutoEquip(type, step);
        if ((isInventoryOrContainerMutating(spec) || autoEquip)
            && !(effectiveMode == CheckMode.CONTINUE_CONFIRMED_CURSOR && "menu_click".equals(type))
            && companion != null
            && companion.containerMenu != null
            && !companion.containerMenu.getCarried().isEmpty()) {
            return GuardResult.blocked("Companion cursor is non-empty; cannot issue " + type);
        }

        List<OperationJournal.UnresolvedFootprint> footprints = (unresolved == null) ? List.of() : unresolved;
        if (footprints.isEmpty()) {
            if ("branch".equals(type) || "loop".equals(type)) {
                return checkNestedSteps(
                    step, currentJobId, level, accessPolicy, companion, currentOpenContainerPos,
                    footprints, effectiveMode, sameJobAwaitingUnresolved
                );
            }
            return GuardResult.ok();
        }

        if (spec == null) {
            return GuardResult.blocked("Unknown step type '" + type + "' cannot be proven disjoint while unresolved writes exist", collectOpIds(footprints));
        }

        if (isInventoryOrContainerMutating(spec) || autoEquip) {
            for (OperationJournal.UnresolvedFootprint u : footprints) {
                if (u.hasCursorAmbiguity()) {
                    return GuardResult.blocked("Unresolved cursor state from " + u.opId() + " blocks " + type, u.opId());
                }
            }
        }

        String stepDim = resolveStepDimension(step, level);

        return switch (type) {
            case "transfer_item" -> checkTransferItem(step, stepDim, level, accessPolicy, currentOpenContainerPos, footprints);
            case "open_container" -> checkOpenContainer(step, stepDim, level, accessPolicy, footprints);
            case "close_container" -> checkCloseContainer(
                currentJobId, stepDim, level, accessPolicy, currentOpenContainerPos,
                footprints, effectiveMode, sameJobAwaitingUnresolved
            );
            case "menu_click" -> checkMenuClick(step, stepDim, level, accessPolicy, currentOpenContainerPos, footprints);
            case "drop_item", "deliver_to_owner" -> checkInventoryItemOp(type, step.itemId(), step.itemTag(), footprints);
            case "select_hotbar" -> checkSelectHotbar(step, footprints);
            case "equip_item" -> checkEquipItem(step, footprints);
            case "use_item" -> checkUseItem(step, stepDim, level, accessPolicy, companion, footprints);
            case "eat" -> checkEat(step, companion, footprints);
            case "craft" -> checkCraft(step, stepDim, level, accessPolicy, currentOpenContainerPos, footprints);
            case "smelt" -> checkSmelt(step, stepDim, level, accessPolicy, currentOpenContainerPos, footprints);
            case "break_block" -> checkBreakBlock(step, stepDim, level, accessPolicy, footprints);
            case "harvest_blocks" -> checkHarvestBlocks(step, stepDim, level, footprints);
            case "place_block" -> checkPlaceBlock(step, stepDim, level, accessPolicy, footprints);
            case "use_block" -> checkBlockPosOp(type, step.targetPos(), faceNeighbor(step, false),
                stepDim, level, accessPolicy, footprints);
            case "attack_entity", "use_entity" -> checkEntityOp(type, step, stepDim, footprints);
            case "mount_entity" -> checkVehicleOp(type, step, stepDim, footprints, true);
            case "dismount" -> checkVehicleOp(type, step, stepDim, footprints, false);
            case "sleep" -> checkSleep(step, stepDim, level, accessPolicy, footprints);
            case "move_to", "follow" -> checkNavigation(step, stepDim, footprints);
            case "branch", "loop" -> checkControlFlow(
                step, currentJobId, stepDim, level, accessPolicy, companion, currentOpenContainerPos,
                footprints, effectiveMode, sameJobAwaitingUnresolved
            );
            case "look_at", "say", "wait" ->
                GuardResult.ok();
            default -> spec.mutatesAnyWrite()
                ? GuardResult.blocked("Mutating action '" + type + "' cannot be proven disjoint while unresolved writes exist", collectOpIds(footprints))
                : GuardResult.ok();
        };
    }

    private static GuardResult checkTransferItem(
        PlanStepDto step,
        @Nullable String stepDim,
        @Nullable ServerLevel level,
        AccessPolicy accessPolicy,
        @Nullable BlockPosDto currentOpenContainerPos,
        List<OperationJournal.UnresolvedFootprint> footprints
    ) {
        BlockPosDto effPos = step.targetPos() != null ? step.targetPos() : currentOpenContainerPos;
        GuardResult posCheck = checkContainerTarget(
            "transfer_item", effPos, step.expectedMenuGen(), stepDim, level, accessPolicy, footprints
        );
        if (!posCheck.allowed()) {
            return posCheck;
        }
        return checkInventoryItemOp("transfer_item", step.itemId(), step.itemTag(), footprints);
    }

    private static GuardResult checkOpenContainer(
        PlanStepDto step,
        @Nullable String stepDim,
        @Nullable ServerLevel level,
        AccessPolicy accessPolicy,
        List<OperationJournal.UnresolvedFootprint> footprints
    ) {
        if (step.targetPos() == null) {
            return GuardResult.blocked("open_container target unspecified while unresolved writes exist", collectOpIds(footprints));
        }
        Set<BlockPosDto> stepCluster = resolveCluster(level, accessPolicy, step.targetPos());
        for (OperationJournal.UnresolvedFootprint u : footprints) {
            if (positionsCollide(stepCluster, stepDim, u)) {
                return GuardResult.blocked(
                    "Container at " + step.targetPos().key() + " collides with unresolved op " + u.opId(),
                    u.opId()
                );
            }
        }
        return GuardResult.ok();
    }

    private static GuardResult checkCloseContainer(
        @Nullable String currentJobId,
        @Nullable String stepDim,
        @Nullable ServerLevel level,
        AccessPolicy accessPolicy,
        @Nullable BlockPosDto currentOpenContainerPos,
        List<OperationJournal.UnresolvedFootprint> footprints,
        CheckMode mode,
        boolean sameJobAwaitingUnresolved
    ) {
        if (currentOpenContainerPos == null) {
            return GuardResult.ok();
        }
        boolean skipSameJob = (mode == CheckMode.STATIC_PLAN) && sameJobAwaitingUnresolved;
        Set<BlockPosDto> stepCluster = resolveCluster(level, accessPolicy, currentOpenContainerPos);
        for (OperationJournal.UnresolvedFootprint u : footprints) {
            if (skipSameJob && currentJobId != null && currentJobId.equals(u.jobId())) {
                continue;
            }
            if (positionsCollide(stepCluster, stepDim, u)) {
                return GuardResult.blocked(
                    "Open container at " + currentOpenContainerPos.key() + " collides with unresolved op " + u.opId(),
                    u.opId()
                );
            }
        }
        return GuardResult.ok();
    }

    private static GuardResult checkMenuClick(
        PlanStepDto step,
        @Nullable String stepDim,
        @Nullable ServerLevel level,
        AccessPolicy accessPolicy,
        @Nullable BlockPosDto currentOpenContainerPos,
        List<OperationJournal.UnresolvedFootprint> footprints
    ) {
        BlockPosDto effPos = step.targetPos() != null ? step.targetPos() : currentOpenContainerPos;
        GuardResult containerCheck = checkContainerTarget(
            "menu_click", effPos, step.expectedMenuGen(), stepDim, level, accessPolicy, footprints
        );
        if (!containerCheck.allowed()) {
            return containerCheck;
        }
        for (OperationJournal.UnresolvedFootprint u : footprints) {
            if (!isMenuOrContainerOp(u) || !dimsCollide(stepDim, u.dimensionId())) {
                continue;
            }
            if (step.slotIndex() != null && u.slotIndex() != null
                && step.slotIndex().equals(u.slotIndex())
                && (effPos == null || u.containerPos() == null || positionsCollide(resolveCluster(level, accessPolicy, effPos), stepDim, u))) {
                return GuardResult.blocked(
                    "menu_click slot " + step.slotIndex() + " collides with unresolved op " + u.opId(),
                    u.opId()
                );
            }
        }
        if (step.clickType() != null && "SWAP".equalsIgnoreCase(step.clickType().trim()) && step.button() != null) {
            int swapMenuSlot = (step.button() >= 0 && step.button() <= 8)
                ? (36 + step.button())
                : (step.button() == 40 ? 45 : -1);
            if (swapMenuSlot >= 0) {
                for (OperationJournal.UnresolvedFootprint u : footprints) {
                    if (isSlotSensitiveOp(u)
                        && (u.slotIndex() == null || u.slotIndex() < 0 || u.slotIndex() == swapMenuSlot)) {
                        return GuardResult.blocked(
                            "menu_click SWAP button " + step.button() + " collides with unresolved op " + u.opId(),
                            u.opId()
                        );
                    }
                }
            }
        }
        return checkInventoryItemOp("menu_click", step.itemId(), step.itemTag(), footprints);
    }

    private static GuardResult checkContainerTarget(
        String type,
        @Nullable BlockPosDto effPos,
        @Nullable Long expectedMenuGen,
        @Nullable String stepDim,
        @Nullable ServerLevel level,
        AccessPolicy accessPolicy,
        List<OperationJournal.UnresolvedFootprint> footprints
    ) {
        if (effPos == null) {
            for (OperationJournal.UnresolvedFootprint u : footprints) {
                if (isMenuOrContainerOp(u) && dimsCollide(stepDim, u.dimensionId())) {
                    return GuardResult.blocked(
                        "Cannot prove container independence for " + type + " with omitted pos while " + u.opId() + " is unresolved",
                        u.opId()
                    );
                }
            }
            return GuardResult.ok();
        }
        Set<BlockPosDto> stepCluster = resolveCluster(level, accessPolicy, effPos);
        for (OperationJournal.UnresolvedFootprint u : footprints) {
            if (expectedMenuGen != null && expectedMenuGen > 0L
                && u.menuGeneration() > 0L && expectedMenuGen == u.menuGeneration()
                && dimsCollide(stepDim, u.dimensionId())) {
                return GuardResult.blocked(
                    type + " menuGeneration=" + expectedMenuGen + " collides with unresolved op " + u.opId(),
                    u.opId()
                );
            }
            if (positionsCollide(stepCluster, stepDim, u)) {
                return GuardResult.blocked(
                    "Container at " + effPos.key() + " collides with unresolved op " + u.opId(),
                    u.opId()
                );
            }
        }
        return GuardResult.ok();
    }

    private static GuardResult checkInventoryItemOp(
        String type,
        @Nullable String rawItemId,
        @Nullable String rawItemTag,
        List<OperationJournal.UnresolvedFootprint> footprints
    ) {
        boolean hasItemId = rawItemId != null && !rawItemId.isBlank();
        boolean hasTag = rawItemTag != null && !rawItemTag.isBlank();
        if (!hasItemId && !hasTag) {
            for (OperationJournal.UnresolvedFootprint u : footprints) {
                if (isInventoryOp(u)) {
                    return GuardResult.blocked(type + " item unspecified while unresolved inventory write " + u.opId() + " exists", u.opId());
                }
            }
            return GuardResult.ok();
        }
        if (!hasItemId) {
            for (OperationJournal.UnresolvedFootprint u : footprints) {
                if (isInventoryOp(u)) {
                    return GuardResult.blocked(
                        type + " item_tag '" + rawItemTag.trim() + "' cannot be proven disjoint from unresolved write " + u.opId(),
                        u.opId()
                    );
                }
            }
            return GuardResult.ok();
        }
        String itemId = rawItemId.trim();
        for (OperationJournal.UnresolvedFootprint u : footprints) {
            if (itemsCollide(itemId, u)) {
                return GuardResult.blocked("Item " + itemId + " has unresolved write " + u.opId(), u.opId());
            }
        }
        return GuardResult.ok();
    }

    private static GuardResult checkSelectHotbar(
        PlanStepDto step,
        List<OperationJournal.UnresolvedFootprint> footprints
    ) {
        return checkHotbarSlotConflict("select_hotbar", step.hotbarSlot(), footprints);
    }

    private static GuardResult checkHotbarSlotConflict(
        String type,
        @Nullable Integer hotbar,
        List<OperationJournal.UnresolvedFootprint> footprints
    ) {
        int targetMenuSlot = hotbar == null ? -1 : (36 + hotbar);
        for (OperationJournal.UnresolvedFootprint u : footprints) {
            if (!isSlotSensitiveOp(u)) {
                continue;
            }
            if (u.slotIndex() == null || u.slotIndex() < 0) {
                return GuardResult.blocked(
                    type + " cannot be proven disjoint from unresolved op " + u.opId() + " (slot unspecified)",
                    u.opId()
                );
            }
            if (targetMenuSlot < 0 || u.slotIndex() == targetMenuSlot) {
                return GuardResult.blocked(
                    type + " slot " + hotbar + " collides with unresolved op " + u.opId(),
                    u.opId()
                );
            }
        }
        return GuardResult.ok();
    }

    private static GuardResult checkEquipItem(
        PlanStepDto step,
        List<OperationJournal.UnresolvedFootprint> footprints
    ) {
        // Cursor ambiguity is already blocked by isInventoryOrContainerMutating(spec) in checkSingleStep.
        for (OperationJournal.UnresolvedFootprint u : footprints) {
            if (isSelfMenuOp(u)) {
                return GuardResult.blocked("equip_item blocked by unresolved self-menu op " + u.opId(), u.opId());
            }
        }
        GuardResult slotCheck = checkHotbarSlotConflict("equip_item", step.hotbarSlot(), footprints);
        if (!slotCheck.allowed()) {
            return slotCheck;
        }
        return checkInventoryItemOp("equip_item", step.itemId(), null, footprints);
    }

    public static GuardResult checkHarvestBlocks(
        PlanStepDto step,
        @Nullable String stepDim,
        List<OperationJournal.UnresolvedFootprint> footprints
    ) {
        return checkHarvestBlocks(step, stepDim, (Function<BlockPosDto, String>) null, footprints);
    }

    public static GuardResult checkHarvestBlocks(
        PlanStepDto step,
        @Nullable String stepDim,
        @Nullable ServerLevel level,
        List<OperationJournal.UnresolvedFootprint> footprints
    ) {
        if (level == null) {
            return checkHarvestBlocks(step, stepDim, (Function<BlockPosDto, String>) null, footprints);
        }
        return checkHarvestBlocks(step, stepDim, pos -> {
            BlockPos mcPos = pos.toBlockPos();
            if (!level.hasChunkAt(mcPos)) {
                return null;
            }
            BlockState st = level.getBlockState(mcPos);
            return PacketEvidenceBus.blockIdOf(st);
        }, footprints);
    }

    public static GuardResult checkHarvestBlocks(
        PlanStepDto step,
        @Nullable String stepDim,
        @Nullable Function<BlockPosDto, String> liveBlockIdAt,
        List<OperationJournal.UnresolvedFootprint> footprints
    ) {
        if (usesAutoEquip("harvest_blocks", step)) {
            GuardResult equipCheck = checkAutoEquipConflicts("harvest_blocks", step, footprints);
            if (!equipCheck.allowed()) {
                return equipCheck;
            }
        }
        BlockPosDto origin = step.targetPos();
        int radius = step.radius() != null ? step.radius() : 8;
        Set<String> targetSpecs = harvestTargetSpecs(step);
        Set<String> expandedTargets = (!targetSpecs.isEmpty() && liveBlockIdAt != null)
            ? HarvestLoopPlanner.expandBlockSpecs(targetSpecs)
            : Set.of();
        for (OperationJournal.UnresolvedFootprint u : footprints) {
            if (!isPositionalOp(u) || !dimsCollide(stepDim, u.dimensionId())) {
                continue;
            }
            if (origin == null) {
                return GuardResult.blocked(
                    "Cannot prove position independence for harvest_blocks with omitted origin while " + u.opId() + " is unresolved",
                    u.opId()
                );
            }
            Set<BlockPosDto> uCluster = u.containerCluster();
            if ((uCluster == null || uCluster.isEmpty()) && u.containerPos() == null) {
                if (isWorldBlockOp(u) || !isSelfMenuOp(u)) {
                    return GuardResult.blocked(
                        "harvest_blocks cannot be proven disjoint from positional unresolved op " + u.opId(),
                        u.opId()
                    );
                }
                continue;
            }
            Set<BlockPosDto> colliding = new LinkedHashSet<>();
            if (u.containerPos() != null && withinRadiusPlusOne(origin, u.containerPos(), radius)) {
                colliding.add(u.containerPos());
            }
            if (uCluster != null) {
                for (BlockPosDto p : uCluster) {
                    if (withinRadiusPlusOne(origin, p, radius)) {
                        colliding.add(p);
                    }
                }
            }
            if (colliding.isEmpty()) {
                continue;
            }
            if (liveBlockIdAt != null && !targetSpecs.isEmpty() && !expandedTargets.isEmpty()) {
                boolean anyMatchedOrUnknown = false;
                for (BlockPosDto p : colliding) {
                    String liveBlockId = liveBlockIdAt.apply(p);
                    if (liveBlockId == null || liveBlockId.isBlank() || expandedTargets.contains(liveBlockId)) {
                        anyMatchedOrUnknown = true;
                        break;
                    }
                }
                if (!anyMatchedOrUnknown) {
                    continue;
                }
            }
            return GuardResult.blocked(
                "harvest_blocks around " + origin.key() + " collides with unresolved op " + u.opId(),
                u.opId()
            );
        }
        return GuardResult.ok();
    }

    private static Set<String> harvestTargetSpecs(PlanStepDto step) {
        Set<String> specs = new LinkedHashSet<>();
        if (step.blockIds() != null) {
            for (String id : step.blockIds()) {
                if (id != null && !id.isBlank()) {
                    specs.add(id.trim());
                }
            }
        }
        if (specs.isEmpty() && step.itemId() != null && !step.itemId().isBlank()) {
            specs.add(step.itemId().trim());
        }
        return specs;
    }

    private static boolean isSelfMenuOp(OperationJournal.UnresolvedFootprint u) {
        return isMenuOrContainerOp(u)
            && u.menuContainerId() == 0
            && (!u.restoredFromSave() || u.containerPos() == null);
    }

    private static boolean withinRadiusPlusOne(BlockPosDto origin, BlockPosDto p, int radius) {
        long limit = (long) Math.max(0, radius) + 1L;
        return Math.abs((long) p.x() - origin.x()) <= limit
            && Math.abs((long) p.y() - origin.y()) <= limit
            && Math.abs((long) p.z() - origin.z()) <= limit;
    }

    private static GuardResult checkUseItem(
        PlanStepDto step,
        @Nullable String stepDim,
        @Nullable ServerLevel level,
        AccessPolicy accessPolicy,
        @Nullable CompanionPlayer companion,
        List<OperationJournal.UnresolvedFootprint> footprints
    ) {
        int slot = resolveHandMenuSlot(step.hand(), companion);
        for (OperationJournal.UnresolvedFootprint u : footprints) {
            if (isSlotSensitiveOp(u)
                && (slot < 0 || u.slotIndex() == null || u.slotIndex() < 0 || u.slotIndex() == slot)) {
                return GuardResult.blocked("use_item collides with unresolved op " + u.opId(), u.opId());
            }
        }
        if (step.targetPos() != null) {
            GuardResult posCheck = checkBlockPosOp("use_item", step.targetPos(), null, stepDim, level, accessPolicy, footprints);
            if (!posCheck.allowed()) {
                return posCheck;
            }
        }
        return checkInventoryItemOp("use_item", step.itemId(), step.itemTag(), footprints);
    }

    private static GuardResult checkEat(
        PlanStepDto step,
        @Nullable CompanionPlayer companion,
        List<OperationJournal.UnresolvedFootprint> footprints
    ) {
        int slot = resolveHandMenuSlot(step.hand(), companion);
        for (OperationJournal.UnresolvedFootprint u : footprints) {
            if ("eat".equalsIgnoreCase(u.kind())) {
                return GuardResult.blocked("eat collides with unresolved eat op " + u.opId(), u.opId());
            }
            if (isSlotSensitiveOp(u) && (slot < 0 || u.slotIndex() == null || u.slotIndex() < 0 || u.slotIndex() == slot)) {
                return GuardResult.blocked("eat collides with unresolved op " + u.opId(), u.opId());
            }
        }
        return checkInventoryItemOp("eat", step.itemId(), step.itemTag(), footprints);
    }

    private static GuardResult checkCraft(
        PlanStepDto step,
        @Nullable String stepDim,
        @Nullable ServerLevel level,
        AccessPolicy accessPolicy,
        @Nullable BlockPosDto currentOpenContainerPos,
        List<OperationJournal.UnresolvedFootprint> footprints
    ) {
        BlockPosDto effPos = step.targetPos() != null ? step.targetPos() : currentOpenContainerPos;
        if (effPos != null) {
            Set<BlockPosDto> stepCluster = resolveCluster(level, accessPolicy, effPos);
            for (OperationJournal.UnresolvedFootprint u : footprints) {
                if (positionsCollide(stepCluster, stepDim, u)) {
                    return GuardResult.blocked("craft workstation at " + effPos.key() + " collides with unresolved op " + u.opId(), u.opId());
                }
            }
        }
        // Crafting consumes unknown ingredients and outputs items, so any unresolved inventory write blocks it.
        for (OperationJournal.UnresolvedFootprint u : footprints) {
            if (isInventoryOp(u)) {
                return GuardResult.blocked("craft cannot prove ingredient/output disjointness from unresolved op " + u.opId(), u.opId());
            }
        }
        return GuardResult.ok();
    }

    private static GuardResult checkSmelt(
        PlanStepDto step,
        @Nullable String stepDim,
        @Nullable ServerLevel level,
        AccessPolicy accessPolicy,
        @Nullable BlockPosDto currentOpenContainerPos,
        List<OperationJournal.UnresolvedFootprint> footprints
    ) {
        BlockPosDto effPos = step.targetPos() != null ? step.targetPos() : currentOpenContainerPos;
        GuardResult posCheck = checkContainerTarget(
            "smelt", effPos, step.expectedMenuGen(), stepDim, level, accessPolicy, footprints
        );
        if (!posCheck.allowed()) {
            return posCheck;
        }
        for (OperationJournal.UnresolvedFootprint u : footprints) {
            if (isInventoryOp(u)) {
                return GuardResult.blocked("smelt cannot prove fuel/input/output disjointness from unresolved op " + u.opId(), u.opId());
            }
        }
        return GuardResult.ok();
    }

    @Nullable
    private static BlockPosDto faceNeighbor(PlanStepDto step, boolean support) {
        if (step.targetPos() == null) return null;
        Direction face = step.face() == null || step.face().isBlank()
            ? Direction.UP : Direction.byName(step.face().trim().toLowerCase(Locale.ROOT));
        if (face == null) return null;
        return BlockPosDto.from(step.targetPos().toBlockPos().relative(support ? face.getOpposite() : face));
    }

    private static GuardResult checkBreakBlock(
        PlanStepDto step,
        @Nullable String stepDim,
        @Nullable ServerLevel level,
        AccessPolicy accessPolicy,
        List<OperationJournal.UnresolvedFootprint> footprints
    ) {
        if (usesAutoEquip("break_block", step)) {
            GuardResult equipCheck = checkAutoEquipConflicts("break_block", step, footprints);
            if (!equipCheck.allowed()) {
                return equipCheck;
            }
            if (step.itemId() != null && !step.itemId().isBlank()) {
                GuardResult itemCheck = checkInventoryItemOp("break_block", step.itemId(), null, footprints);
                if (!itemCheck.allowed()) {
                    return itemCheck;
                }
            }
        }
        return checkBlockPosOp("break_block", step.targetPos(), null, stepDim, level, accessPolicy, footprints);
    }

    private static GuardResult checkPlaceBlock(
        PlanStepDto step,
        @Nullable String stepDim,
        @Nullable ServerLevel level,
        AccessPolicy accessPolicy,
        List<OperationJournal.UnresolvedFootprint> footprints
    ) {
        if (usesAutoEquip("place_block", step)) {
            GuardResult equipCheck = checkAutoEquipConflicts("place_block", step, footprints);
            if (!equipCheck.allowed()) {
                return equipCheck;
            }
        }
        BlockPosDto supportPos = faceNeighbor(step, true);
        GuardResult posCheck = checkBlockPosOp("place_block", step.targetPos(), supportPos, stepDim, level, accessPolicy, footprints);
        if (!posCheck.allowed()) {
            return posCheck;
        }
        return checkInventoryItemOp("place_block", step.itemId(), step.itemTag(), footprints);
    }

    private static GuardResult checkAutoEquipConflicts(
        String type,
        PlanStepDto step,
        List<OperationJournal.UnresolvedFootprint> footprints
    ) {
        for (OperationJournal.UnresolvedFootprint u : footprints) {
            if (isSelfMenuOp(u)) {
                return GuardResult.blocked(
                    type + " with auto_equip blocked by unresolved self-menu op " + u.opId(),
                    u.opId()
                );
            }
        }
        return checkHotbarSlotConflict(type, step.hotbarSlot(), footprints);
    }

    private static boolean usesAutoEquip(String type, PlanStepDto step) {
        return ("harvest_blocks".equals(type) && !Boolean.FALSE.equals(step.autoEquip()))
            || (("break_block".equals(type) || "place_block".equals(type)) && Boolean.TRUE.equals(step.autoEquip()));
    }

    private static GuardResult checkBlockPosOp(
        String type,
        @Nullable BlockPosDto pos,
        @Nullable BlockPosDto secondaryPos,
        @Nullable String stepDim,
        @Nullable ServerLevel level,
        AccessPolicy accessPolicy,
        List<OperationJournal.UnresolvedFootprint> footprints
    ) {
        if (pos == null) {
            for (OperationJournal.UnresolvedFootprint u : footprints) {
                if (isPositionalOp(u) && dimsCollide(stepDim, u.dimensionId())) {
                    return GuardResult.blocked(
                        "Cannot prove position independence for " + type + " with omitted pos while " + u.opId() + " is unresolved",
                        u.opId()
                    );
                }
            }
            return GuardResult.ok();
        }
        Set<BlockPosDto> stepCluster = resolveCluster(level, accessPolicy, pos);
        Set<BlockPosDto> secondaryCluster = secondaryPos != null ? resolveCluster(level, accessPolicy, secondaryPos) : Set.of();
        for (OperationJournal.UnresolvedFootprint u : footprints) {
            if (positionsCollide(stepCluster, stepDim, u)
                || (!secondaryCluster.isEmpty() && positionsCollide(secondaryCluster, stepDim, u))) {
                return GuardResult.blocked(
                    type + " at " + pos.key() + " collides with unresolved op " + u.opId(),
                    u.opId()
                );
            }
        }
        return GuardResult.ok();
    }

    private static GuardResult checkEntityOp(
        String type,
        PlanStepDto step,
        @Nullable String stepDim,
        List<OperationJournal.UnresolvedFootprint> footprints
    ) {
        UUID stepUuid = parseUuidOrNull(step.entityUuid());
        String stepType = step.entityType() == null ? null : step.entityType().trim();
        for (OperationJournal.UnresolvedFootprint u : footprints) {
            if (!isEntityOp(u) || !dimsCollide(stepDim, u.dimensionId())) {
                continue;
            }
            if (stepUuid != null && u.targetEntityUuid() != null) {
                if (stepUuid.equals(u.targetEntityUuid())) {
                    return GuardResult.blocked(type + " entity " + stepUuid + " collides with unresolved op " + u.opId(), u.opId());
                }
                continue;
            }
            if (stepType != null && !stepType.isBlank()
                && !"use_entity".equalsIgnoreCase(u.kind())
                && u.itemId() != null && u.itemId().contains(":") && !stepType.equals(u.itemId().trim())) {
                continue;
            }
            return GuardResult.blocked(type + " cannot be proven disjoint from unresolved entity op " + u.opId(), u.opId());
        }
        return GuardResult.ok();
    }

    private static GuardResult checkVehicleOp(
        String type,
        PlanStepDto step,
        @Nullable String stepDim,
        List<OperationJournal.UnresolvedFootprint> footprints,
        boolean checkTargetEntity
    ) {
        for (OperationJournal.UnresolvedFootprint u : footprints) {
            String k = u.kind() == null ? "" : u.kind().toLowerCase(Locale.ROOT);
            if ("mount".equals(k) || "dismount".equals(k)) {
                return GuardResult.blocked(type + " collides with unresolved vehicle op " + u.opId(), u.opId());
            }
        }
        if (checkTargetEntity) {
            return checkEntityOp(type, step, stepDim, footprints);
        }
        return GuardResult.ok();
    }

    private static GuardResult checkSleep(
        PlanStepDto step,
        @Nullable String stepDim,
        @Nullable ServerLevel level,
        AccessPolicy accessPolicy,
        List<OperationJournal.UnresolvedFootprint> footprints
    ) {
        for (OperationJournal.UnresolvedFootprint u : footprints) {
            if ("sleep".equalsIgnoreCase(u.kind())) {
                return GuardResult.blocked("sleep collides with unresolved sleep op " + u.opId(), u.opId());
            }
        }
        if (step.targetPos() != null) {
            return checkBlockPosOp("sleep", step.targetPos(), null, stepDim, level, accessPolicy, footprints);
        }
        for (OperationJournal.UnresolvedFootprint u : footprints) {
            if (isWorldBlockOp(u) && dimsCollide(stepDim, u.dimensionId())) {
                return GuardResult.blocked("sleep without explicit bed pos cannot be proven disjoint from unresolved block op " + u.opId(), u.opId());
            }
        }
        return GuardResult.ok();
    }

    private static GuardResult checkNavigation(
        PlanStepDto step,
        @Nullable String stepDim,
        List<OperationJournal.UnresolvedFootprint> footprints
    ) {
        if (!Boolean.TRUE.equals(step.allowClear())) {
            return GuardResult.ok();
        }
        for (OperationJournal.UnresolvedFootprint u : footprints) {
            if (isPositionalOp(u) && dimsCollide(stepDim, u.dimensionId())) {
                return GuardResult.blocked(
                    step.type() + " with allow_clear=true cannot be proven disjoint from unresolved op " + u.opId(),
                    u.opId()
                );
            }
        }
        return GuardResult.ok();
    }

    private static GuardResult checkControlFlow(
        PlanStepDto step,
        @Nullable String currentJobId,
        @Nullable String stepDim,
        @Nullable ServerLevel level,
        AccessPolicy accessPolicy,
        @Nullable CompanionPlayer companion,
        @Nullable BlockPosDto currentOpenContainerPos,
        List<OperationJournal.UnresolvedFootprint> footprints,
        CheckMode mode,
        boolean sameJobAwaitingUnresolved
    ) {
        String cond = step.condition();
        if (cond != null && !cond.isBlank()) {
            String trimmed = cond.trim();
            if ("owner_present".equals(trimmed)) {
                // Independent of container/inventory writes
            } else if ("container_open".equals(trimmed)) {
                if (currentOpenContainerPos != null) {
                    Set<BlockPosDto> stepCluster = resolveCluster(level, accessPolicy, currentOpenContainerPos);
                    for (OperationJournal.UnresolvedFootprint u : footprints) {
                        if (positionsCollide(stepCluster, stepDim, u)) {
                            return GuardResult.blocked(
                                "Condition 'container_open' collides with unresolved op " + u.opId(),
                                u.opId()
                            );
                        }
                    }
                }
            } else if ("has_deficit".equals(trimmed) || trimmed.startsWith("taken_lt:")) {
                if (currentJobId != null) {
                    for (OperationJournal.UnresolvedFootprint u : footprints) {
                        if (currentJobId.equals(u.jobId())) {
                            return GuardResult.blocked(
                                "Condition '" + trimmed + "' depends on unresolved op in job " + currentJobId,
                                u.opId()
                            );
                        }
                    }
                }
            } else if (trimmed.startsWith("has_item:")) {
                String rest = trimmed.substring("has_item:".length()).trim();
                if (rest.startsWith("#") || rest.toLowerCase(Locale.ROOT).startsWith("tag:")) {
                    GuardResult tagCheck = checkInventoryItemOp("branch", null, rest, footprints);
                    if (!tagCheck.allowed()) {
                        return tagCheck;
                    }
                } else {
                    String[] parts = rest.split(":");
                    String itemId = (parts.length >= 3 ? parts[0] + ":" + parts[1] : rest).trim();
                    if (itemId.isEmpty()) {
                        return GuardResult.blocked(
                            "Cannot prove independence of condition '" + trimmed + "' while unresolved writes exist",
                            collectOpIds(footprints)
                        );
                    }
                    for (OperationJournal.UnresolvedFootprint u : footprints) {
                        if (itemsCollide(itemId, u)) {
                            return GuardResult.blocked("Condition references unresolved item " + itemId, u.opId());
                        }
                    }
                }
            } else {
                return GuardResult.blocked(
                    "Cannot prove independence of condition '" + trimmed + "' while unresolved writes exist",
                    collectOpIds(footprints)
                );
            }
        }
        return checkNestedSteps(
            step, currentJobId, level, accessPolicy, companion, currentOpenContainerPos,
            footprints, mode, sameJobAwaitingUnresolved
        );
    }

    private static GuardResult checkNestedSteps(
        PlanStepDto step,
        @Nullable String currentJobId,
        @Nullable ServerLevel level,
        AccessPolicy accessPolicy,
        @Nullable CompanionPlayer companion,
        @Nullable BlockPosDto currentOpenContainerPos,
        List<OperationJournal.UnresolvedFootprint> footprints,
        CheckMode mode,
        boolean sameJobAwaitingUnresolved
    ) {
        GuardResult thenRes = checkSteps(
            step.thenSteps(), currentJobId, level, accessPolicy, companion, currentOpenContainerPos,
            footprints, mode, sameJobAwaitingUnresolved
        );
        if (!thenRes.allowed()) {
            return thenRes;
        }
        GuardResult elseRes = checkSteps(
            step.elseSteps(), currentJobId, level, accessPolicy, companion, currentOpenContainerPos,
            footprints, mode, sameJobAwaitingUnresolved
        );
        if (!elseRes.allowed()) {
            return elseRes;
        }
        return checkSteps(
            step.bodySteps(), currentJobId, level, accessPolicy, companion, currentOpenContainerPos,
            footprints, mode, sameJobAwaitingUnresolved
        );
    }

    private static boolean isInventoryOrContainerMutating(@Nullable ActionRegistry.ActionSpec spec) {
        return spec != null && (spec.mutatesContainer() || spec.mutatesInventory());
    }

    @Nullable
    private static String resolveStepDimension(PlanStepDto step, @Nullable ServerLevel level) {
        if (step.dimensionId() != null && !step.dimensionId().isBlank()) {
            return step.dimensionId().trim();
        }
        return level != null ? level.dimension().location().toString() : null;
    }

    private static int resolveHandMenuSlot(@Nullable String hand, @Nullable CompanionPlayer companion) {
        if (hand != null && "off_hand".equalsIgnoreCase(hand.trim())) {
            return 45;
        }
        if (companion != null && companion.getInventory() != null) {
            return 36 + companion.getInventory().selected;
        }
        return -1;
    }

    @Nullable
    private static UUID parseUuidOrNull(@Nullable String raw) {
        if (raw == null || raw.isBlank()) {
            return null;
        }
        try {
            return UUID.fromString(raw.trim());
        } catch (IllegalArgumentException ignored) {
            return null;
        }
    }

    private static boolean isMenuOrContainerOp(OperationJournal.UnresolvedFootprint u) {
        String k = u.kind() == null ? "" : u.kind().toLowerCase(Locale.ROOT);
        return "take".equals(k)
            || "put".equals(k)
            || "menu_click".equals(k)
            || "craft".equals(k)
            || "smelt_load".equals(k)
            || "smelt_collect".equals(k);
    }

    private static boolean isWorldBlockOp(OperationJournal.UnresolvedFootprint u) {
        String k = u.kind() == null ? "" : u.kind().toLowerCase(Locale.ROOT);
        return "break_block".equals(k)
            || "place_block".equals(k)
            || "use_block".equals(k)
            || "sleep".equals(k);
    }

    private static boolean isPositionalOp(OperationJournal.UnresolvedFootprint u) {
        return isMenuOrContainerOp(u) || isWorldBlockOp(u);
    }

    private static boolean isInventoryOp(OperationJournal.UnresolvedFootprint u) {
        String k = u.kind() == null ? "" : u.kind().toLowerCase(Locale.ROOT);
        return "take".equals(k)
            || "put".equals(k)
            || "drop".equals(k)
            || "deliver".equals(k)
            || "menu_click".equals(k)
            || "craft".equals(k)
            || "smelt_load".equals(k)
            || "smelt_collect".equals(k)
            || "use_item".equals(k)
            || "eat".equals(k);
    }

    private static boolean isSlotSensitiveOp(OperationJournal.UnresolvedFootprint u) {
        String k = u.kind() == null ? "" : u.kind().toLowerCase(Locale.ROOT);
        return "use_item".equals(k) || "eat".equals(k);
    }

    private static boolean isEntityOp(OperationJournal.UnresolvedFootprint u) {
        String k = u.kind() == null ? "" : u.kind().toLowerCase(Locale.ROOT);
        return "attack_entity".equals(k)
            || "use_entity".equals(k)
            || "mount".equals(k)
            || "dismount".equals(k);
    }

    private static boolean dimsCollide(@Nullable String a, @Nullable String b) {
        return a == null || b == null || a.equals(b);
    }

    private static boolean itemsCollide(String itemId, OperationJournal.UnresolvedFootprint u) {
        if (!isInventoryOp(u)) {
            return false;
        }
        return u.itemId() == null || u.itemId().isBlank() || itemId.equals(u.itemId().trim());
    }

    private static Set<BlockPosDto> resolveCluster(
        @Nullable ServerLevel level,
        @Nullable AccessPolicy accessPolicy,
        BlockPosDto pos
    ) {
        if (level != null && accessPolicy != null) {
            List<BlockPosDto> resolved = accessPolicy.resolveChestCluster(level, pos);
            if (resolved != null && !resolved.isEmpty()) {
                return Set.copyOf(resolved);
            }
        }
        return Set.of(pos);
    }

    private static boolean intersects(Set<BlockPosDto> a, @Nullable Set<BlockPosDto> b) {
        if (b == null || b.isEmpty()) {
            return false;
        }
        for (BlockPosDto pos : a) {
            if (b.contains(pos)) {
                return true;
            }
        }
        return false;
    }

    private static boolean positionsCollide(
        Set<BlockPosDto> stepCluster,
        @Nullable String stepDim,
        OperationJournal.UnresolvedFootprint u
    ) {
        if (!isPositionalOp(u) || !dimsCollide(stepDim, u.dimensionId())) {
            return false;
        }
        Set<BlockPosDto> uCluster = u.containerCluster();
        if ((uCluster == null || uCluster.isEmpty()) && u.containerPos() == null) {
            return isMenuOrContainerOp(u) || isWorldBlockOp(u);
        }
        if (intersects(stepCluster, uCluster)) {
            return true;
        }
        return u.containerPos() != null && stepCluster.contains(u.containerPos());
    }
}
