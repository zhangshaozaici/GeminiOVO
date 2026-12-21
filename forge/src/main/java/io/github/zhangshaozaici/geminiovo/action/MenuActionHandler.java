package io.github.zhangshaozaici.geminiovo.action;

import io.github.zhangshaozaici.geminiovo.action.ActionExecutor.ConcreteAllocation;
import io.github.zhangshaozaici.geminiovo.action.ActionExecutor.StepExecutionState;
import io.github.zhangshaozaici.geminiovo.action.ActionExecutor.TickOutcome;
import io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer;
import io.github.zhangshaozaici.geminiovo.evidence.PacketEvidenceBus;
import io.github.zhangshaozaici.geminiovo.interaction.CraftingAndSmelting;
import io.github.zhangshaozaici.geminiovo.interaction.MenuSession;
import io.github.zhangshaozaici.geminiovo.interaction.MenuTransfers;
import io.github.zhangshaozaici.geminiovo.interaction.TargetReachPolicy;
import io.github.zhangshaozaici.geminiovo.interaction.WorldInteractions;
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto;
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.EffectsState;
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanStepDto;
import io.github.zhangshaozaici.geminiovo.navigation.PathFollower;
import io.github.zhangshaozaici.geminiovo.planning.PlanEngine;
import io.github.zhangshaozaici.geminiovo.planning.StepExecutionStatus;
import io.github.zhangshaozaici.geminiovo.protection.AccessPolicy;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.world.InteractionHand;
import net.minecraft.world.entity.Entity;
import net.minecraft.world.entity.item.ItemEntity;
import net.minecraft.world.inventory.AbstractContainerMenu;
import net.minecraft.world.inventory.ClickType;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.phys.Vec3;

import javax.annotation.Nullable;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.function.BooleanSupplier;

/**
 * Handles container, inventory, crafting, smelting, dropping, and delivery actions
 * using synchronous BEFORE/AFTER verification against real Minecraft menus.
 */
final class MenuActionHandler {

    private final ActionExecutor exec;

    MenuActionHandler(ActionExecutor exec) {
        this.exec = exec;
    }

    TickOutcome executeOpenContainer(ServerLevel level, CompanionPlayer companion, PlanStepDto step, long currentTick) {
        BlockPosDto pos = step.targetPos();
        if (pos == null) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "open_container requires pos"));
        }
        AccessPolicy.ContainerAccess access = exec.accessPolicy.checkContainerAccess(level, pos);
        if (access != AccessPolicy.ContainerAccess.ALLOWED) {
            exec.closeOpenContainer(companion);
            exec.clearStep(companion, true);
            return new TickOutcome(StepExecutionStatus.PROTECTION_DENIED,
                "Container at " + pos.key() + " denied by protection (" + access.wire() + ")");
        }
        if (ActionExecutor.shouldAutoApproach(step)) {
            TickOutcome approach = exec.maybeRunAtomicApproach(
                level, companion, step, pos, TargetReachPolicy.ActionKind.CONTAINER, null, null
            );
            if (approach != null) return approach;
        }
        companion.releaseAutonomousMovement();
        companion.stepFacingToward(Vec3.atCenterOf(pos.toBlockPos()), CompanionPlayer.FacingOwner.AIM);
        MenuTransfers.OpenResult openRes = MenuTransfers.openContainer(level, companion, pos, exec.evidenceBus);
        if (!openRes.ok()) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, openRes.detail()));
        }
        if (!exec.recordOpenContainer(pos, level, companion)) {
            exec.closeOpenContainer(companion);
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Container menu tracking mismatch"));
        }
        companion.swing(InteractionHand.MAIN_HAND, true);
        String opId = exec.recordOp("open_container", EffectsState.CONFIRMED, 1, 1, openRes.detail(), currentTick);
        return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.SUCCEEDED, "Opened container at " + pos.key(), opId));
    }

    TickOutcome executeCloseContainer(CompanionPlayer companion) {
        exec.closeOpenContainer(companion);
        return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.SUCCEEDED, "Closed container"));
    }

    TickOutcome executeTransferItem(ServerLevel level, CompanionPlayer companion, PlanStepDto step, long currentTick) {
        BlockPosDto pos = step.targetPos() != null ? step.targetPos() : exec.openContainerPos;
        int requestedCount = step.count() != null ? step.count() : 1;
        boolean allowPartial = PlanEngine.shouldAllowPartial(step);
        String dir = step.direction() != null ? step.direction().trim().toLowerCase(Locale.ROOT) : "take";
        if (!"take".equals(dir) && !"put".equals(dir)) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                "Invalid transfer_item direction '" + step.direction() + "'; expected 'take' or 'put'"));
        }
        if (pos == null) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "transfer_item has no target container pos"));
        }
        if (exec.isStoppedSupplier.getAsBoolean()) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Stopped before transfer_item"));
        }
        AccessPolicy.ContainerAccess access = exec.accessPolicy.checkContainerAccess(level, pos);
        if (access != AccessPolicy.ContainerAccess.ALLOWED) {
            exec.closeOpenContainer(companion);
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.PROTECTION_DENIED,
                "Container at " + pos.key() + " denied by protection"));
        }
        if (companion.containerMenu == companion.inventoryMenu || !pos.equals(exec.openContainerPos)) {
            companion.stepFacingToward(Vec3.atCenterOf(pos.toBlockPos()), CompanionPlayer.FacingOwner.AIM);
            MenuTransfers.OpenResult openRes = MenuTransfers.openContainer(level, companion, pos, exec.evidenceBus);
            if (!openRes.ok()) {
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, openRes.detail()));
            }
            exec.recordOpenContainer(pos, level, companion);
        }
        companion.releaseAutonomousMovement();
        companion.stepFacingToward(Vec3.atCenterOf(pos.toBlockPos()), CompanionPlayer.FacingOwner.AIM);
        if (!exec.isOpenMenuAuthorizedForClick(level, companion, pos, 0L)) {
            return exec.denyMenuAccess(companion, "Open container at " + pos.key() + " is not authorized for transfer");
        }

        long expectedMenuGen = step.expectedMenuGen() != null ? step.expectedMenuGen() : 0L;
        long currentMenuGen = exec.evidenceBus != null ? exec.evidenceBus.getCurrentMenuGeneration() : 0L;
        boolean confirmAmbiguous = Boolean.TRUE.equals(step.confirmAmbiguous());
        if (!MenuTransfers.isStructurallySafeStorageMenu(companion.containerMenu, companion)) {
            if (expectedMenuGen > 0L && expectedMenuGen != currentMenuGen) {
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                    "Menu generation mismatch (expected=" + expectedMenuGen + ", current=" + currentMenuGen + ")"));
            }
            if (!(confirmAmbiguous && expectedMenuGen > 0L && expectedMenuGen == currentMenuGen)) {
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.AMBIGUOUS_SLOT,
                    "Ambiguous non-storage menu " + companion.containerMenu.getClass().getName()
                        + " blocked transfer_item (confirm_ambiguous=true with matching expected_menu_gen required)"));
            }
        }

        boolean isTake = "take".equals(dir);
        String label = ActionExecutor.itemLabel(step);
        List<ConcreteAllocation> allocations;
        if (isTake && allowPartial && step.itemId() != null && !step.itemId().isBlank()) {
            allocations = List.of(new ConcreteAllocation(step.itemId().trim(), requestedCount));
        } else {
            Map<String, Integer> sourceCounts = new HashMap<>();
            Map<String, Set<String>> sourceTags = new HashMap<>();
            if (isTake) {
                int containerSlots = MenuTransfers.computeContainerSlotCount(companion.containerMenu, companion);
                List<ItemStack> stacks = new ArrayList<>(containerSlots);
                for (int i = 0; i < Math.min(containerSlots, companion.containerMenu.slots.size()); i++) {
                    stacks.add(companion.containerMenu.slots.get(i).getItem());
                }
                ActionExecutor.collectCountsAndTags(stacks, sourceCounts, sourceTags);
            } else {
                ActionExecutor.collectCountsAndTags(companion.getInventory().items, sourceCounts, sourceTags);
            }
            allocations = ActionExecutor.resolveConcreteAllocations(
                step.itemId(), step.itemTag(), sourceCounts, sourceTags, requestedCount
            );
            if (allocations.isEmpty()) {
                return exec.finishStep(companion, isTake && allowPartial
                    ? new TickOutcome(StepExecutionStatus.SUCCEEDED, "0 matching " + label + "; partial transfer allowed")
                    : new TickOutcome(StepExecutionStatus.INSUFFICIENT_STOCK,
                        isTake ? "Container has 0 matching " + label : "Companion has 0 " + label + " to put"));
            }
            int avail = ActionExecutor.sumAllocations(allocations);
            if (!allowPartial && avail < requestedCount) {
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.INSUFFICIENT_STOCK,
                    (isTake ? "Container has only " : "Companion has only ") + avail + "/" + requestedCount + " " + label));
            }
        }

        BooleanSupplier canContinue = () -> !exec.isStoppedSupplier.getAsBoolean()
            && companion.isAlive() && !companion.isRemoved()
            && companion.containerMenu != companion.inventoryMenu
            && exec.isOpenMenuAuthorizedForClick(level, companion, pos, 0L);

        int movedTotal = 0;
        String lastOpId = null;
        String lastDetail = "";
        for (ConcreteAllocation alloc : allocations) {
            MenuTransfers.MenuSnapshot before = MenuTransfers.captureAllMenuSlotCounts(companion);
            int invBefore = countItemInMenu(before, alloc.itemId(), true);
            MenuTransfers.ClickExecutionResult clickRes = isTake
                ? MenuTransfers.executeTake(companion, alloc.itemId(), alloc.count(), expectedMenuGen, currentMenuGen, confirmAmbiguous, canContinue)
                : MenuTransfers.executePut(companion, alloc.itemId(), alloc.count(), expectedMenuGen, currentMenuGen, confirmAmbiguous, canContinue);
            if (clickRes.ambiguousSlot()) {
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.AMBIGUOUS_SLOT, clickRes.detail()));
            }
            if (clickRes.abortedBeforeClick()) {
                if (!exec.isOpenMenuAuthorizedForClick(level, companion, pos, 0L)) {
                    return exec.denyMenuAccess(companion, clickRes.detail());
                }
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, clickRes.detail()));
            }
            MenuTransfers.MenuSnapshot after = MenuTransfers.captureAllMenuSlotCounts(companion);
            int invAfter = countItemInMenu(after, alloc.itemId(), true);
            int moved = Math.max(0, isTake ? (invAfter - invBefore) : (invBefore - invAfter));
            lastDetail = clickRes.detail();
            if (moved > 0 || clickRes.anyMoved()) {
                lastOpId = exec.recordOp(dir, EffectsState.CONFIRMED, alloc.count(), moved, clickRes.detail(), currentTick);
                movedTotal += moved;
            } else {
                lastOpId = exec.recordOp(dir, EffectsState.NONE, alloc.count(), 0, clickRes.detail(), currentTick);
            }
            if (clickRes.abortedMidTransfer()) {
                break;
            }
        }
        if (!allowPartial && movedTotal < requestedCount) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.INSUFFICIENT_STOCK,
                "Moved only " + movedTotal + "/" + requestedCount + " " + label + " (" + lastDetail + ")", lastOpId));
        }
        return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.SUCCEEDED,
            "Transferred " + movedTotal + " " + label + " (" + dir + ")", lastOpId));
    }

    TickOutcome executeMenuClick(ServerLevel level, CompanionPlayer companion, PlanStepDto step, long currentTick) {
        if (exec.isStoppedSupplier.getAsBoolean()) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Stopped before menu_click"));
        }
        if (step.slotIndex() == null) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "menu_click requires slot_index"));
        }
        int slotIndex = step.slotIndex();
        int button = step.button() != null ? step.button() : 0;
        ClickType clickType;
        try {
            clickType = step.clickType() == null ? ClickType.PICKUP
                : ClickType.valueOf(step.clickType().trim().toUpperCase(Locale.ROOT));
        } catch (IllegalArgumentException e) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                "Invalid menu_click click_type: " + step.clickType()));
        }
        long expectedMenuGen = step.expectedMenuGen() != null ? step.expectedMenuGen() : 0L;
        long currentMenuGen = exec.evidenceBus != null ? exec.evidenceBus.getCurrentMenuGeneration() : 0L;
        boolean confirmAmbiguous = Boolean.TRUE.equals(step.confirmAmbiguous());
        String normOrigin = null;
        if (step.menuOrigin() != null) {
            if (step.menuOrigin().isBlank()) {
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "menu_click menu_origin must not be blank"));
            }
            normOrigin = step.menuOrigin().trim().toLowerCase(Locale.ROOT);
            if (!"self".equals(normOrigin) && !"external".equals(normOrigin)) {
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                    "Invalid menu_click menu_origin: " + step.menuOrigin()));
            }
        }

        if ("self".equals(normOrigin)) {
            if (expectedMenuGen > 0L) {
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                    "Self inventory SWAP must not specify positive expected_menu_gen"));
            }
            if (step.targetPos() != null) {
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                    "Self inventory SWAP must not specify target pos"));
            }
            MenuSession.Snapshot selfSession = exec.syncMenuSession(companion, level);
            MenuTransfers.MenuClickGateResult gate = MenuTransfers.checkSelfSwapGate(
                companion, selfSession, normOrigin, step.selfViewId(), slotIndex, button, clickType
            );
            if (!gate.allowed()) {
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, gate.detail()));
            }
            BooleanSupplier canContinueSelf = () -> !exec.isStoppedSupplier.getAsBoolean()
                && companion.isAlive() && !companion.isRemoved()
                && companion.containerMenu == companion.inventoryMenu
                && companion.containerMenu.containerId == 0
                && companion.containerMenu.getCarried().isEmpty()
                && exec.syncMenuSession(companion, level).matchesSelfView(step.selfViewId());
            MenuTransfers.ClickExecutionResult clickRes = MenuTransfers.executeSelfSwap(
                companion, selfSession, normOrigin, step.selfViewId(), slotIndex, button, clickType, canContinueSelf
            );
            if (clickRes.abortedBeforeClick()) {
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, clickRes.detail()));
            }
            exec.menuSession.invalidateSelfView();
            String opId = exec.recordOp("menu_click",
                clickRes.anyMoved() ? EffectsState.CONFIRMED : EffectsState.NONE,
                1, clickRes.anyMoved() ? 1 : 0, clickRes.detail(), currentTick);
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.SUCCEEDED, clickRes.detail(), opId));
        }

        if (step.selfViewId() != null && !step.selfViewId().isBlank()) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                "self_view_id is only valid when menu_origin='self'"));
        }
        if (!exec.isOpenMenuAuthorizedForClick(level, companion, exec.openContainerPos, 0L)) {
            return exec.denyMenuAccess(companion, exec.openContainerPos != null
                ? "Open container at " + exec.openContainerPos.key() + " is no longer authorized for menu_click"
                : "Open container origin unknown; refusing menu_click");
        }
        MenuTransfers.MenuClickGateResult gate = MenuTransfers.checkMenuClickGate(
            companion, slotIndex, button, clickType, expectedMenuGen, currentMenuGen, confirmAmbiguous
        );
        if (gate.ambiguousSlot()) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.AMBIGUOUS_SLOT, gate.detail()));
        }
        if (!gate.allowed()) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, gate.detail()));
        }
        BooleanSupplier canContinue = () -> !exec.isStoppedSupplier.getAsBoolean()
            && companion.isAlive() && !companion.isRemoved()
            && companion.containerMenu != companion.inventoryMenu
            && exec.isOpenMenuAuthorizedForClick(level, companion, exec.openContainerPos, 0L);
        MenuTransfers.ClickExecutionResult clickRes = MenuTransfers.executeMenuClick(
            companion, slotIndex, button, clickType, expectedMenuGen, currentMenuGen, confirmAmbiguous, canContinue
        );
        if (clickRes.ambiguousSlot()) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.AMBIGUOUS_SLOT, clickRes.detail()));
        }
        if (clickRes.abortedBeforeClick()) {
            if (exec.openContainerPos != null
                && exec.accessPolicy.checkContainerAccess(level, exec.openContainerPos) != AccessPolicy.ContainerAccess.ALLOWED) {
                return exec.denyMenuAccess(companion, clickRes.detail());
            }
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, clickRes.detail()));
        }
        String opId = exec.recordOp("menu_click",
            clickRes.anyMoved() ? EffectsState.CONFIRMED : EffectsState.NONE,
            1, clickRes.anyMoved() ? 1 : 0, clickRes.detail(), currentTick);
        return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.SUCCEEDED, clickRes.detail(), opId));
    }

    TickOutcome executeCraft(ServerLevel level, CompanionPlayer companion, PlanStepDto step, long currentTick) {
        StepExecutionState st = exec.stepState;
        if (st.pendingCraft != null) {
            if (exec.isStoppedSupplier.getAsBoolean()) {
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Stopped during pending craft"));
            }
            CraftingAndSmelting.CraftStepResult craftRes = CraftingAndSmelting.completePendingCraft(
                level, companion, exec.accessPolicy, st.pendingCraft, exec.isStoppedSupplier
            );
            return handleCraftStepResult(companion, craftRes, currentTick);
        }
        if (exec.isStoppedSupplier.getAsBoolean()) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Stopped before craft"));
        }
        if (ActionExecutor.shouldAutoApproach(step) && step.targetPos() != null) {
            TickOutcome approach = exec.maybeRunAtomicApproach(
                level, companion, step, step.targetPos(), TargetReachPolicy.ActionKind.CONTAINER, null, null
            );
            if (approach != null) return approach;
        }
        Map<String, Integer> liveCounts = CraftingAndSmelting.countInventoryByItem(companion);
        CraftingAndSmelting.CraftPrepareResult prepared = CraftingAndSmelting.prepareCraft(
            level, companion, exec.accessPolicy, exec.evidenceBus, step, exec.openContainerPos, liveCounts
        );
        if (companion.containerMenu == companion.inventoryMenu) {
            exec.clearOpenContainerTracking();
        } else if (prepared.ready() && prepared.workstationPos() != null && !prepared.usesInventory2x2()) {
            exec.recordOpenContainer(prepared.workstationPos(), level, companion);
        }
        if (!prepared.ready()) {
            if (ActionExecutor.shouldAutoApproach(step) && prepared.workstationPos() != null
                && ActionExecutor.isOutOfReachOrLosFailure(prepared.detail())) {
                TickOutcome approach = exec.maybeRunAtomicApproach(
                    level, companion, step, prepared.workstationPos(), TargetReachPolicy.ActionKind.CONTAINER, null, null
                );
                if (approach != null) return approach;
            }
            return exec.finishStep(companion, new TickOutcome(ActionExecutor.mapCraftStatus(prepared.status()), prepared.detail()));
        }
        companion.releaseAutonomousMovement();
        if (prepared.workstationPos() != null) {
            companion.stepFacingToward(Vec3.atCenterOf(prepared.workstationPos().toBlockPos()), CompanionPlayer.FacingOwner.AIM);
        }
        if (!prepared.usesInventory2x2() && !exec.isOpenMenuAuthorizedForClick(level, companion, prepared.workstationPos(), 0L)) {
            return exec.denyMenuAccess(companion, "Crafting workstation is no longer authorized");
        }
        st.actionIssued = true;
        CraftingAndSmelting.CraftStepResult craftRes = CraftingAndSmelting.startPreparedCraft(
            level, companion, exec.accessPolicy, prepared, exec.isStoppedSupplier, liveCounts
        );
        return handleCraftStepResult(companion, craftRes, currentTick);
    }

    private TickOutcome handleCraftStepResult(
        CompanionPlayer companion, CraftingAndSmelting.CraftStepResult craftRes, long currentTick
    ) {
        if (craftRes.awaitingResultSlot()) {
            exec.stepState.pendingCraft = craftRes.pendingState();
            return new TickOutcome(StepExecutionStatus.IN_PROGRESS, craftRes.delta().detail());
        }
        exec.stepState.pendingCraft = null;
        CraftingAndSmelting.MenuDeltaExecutionResult delta = craftRes.delta();
        boolean changed = !delta.changedSlots().isEmpty() || delta.carriedChanged();
        if (delta.status() == CraftingAndSmelting.ResultStatus.ISSUED || delta.status() == CraftingAndSmelting.ResultStatus.NO_OP) {
            String opId = exec.recordOp("craft", changed ? EffectsState.CONFIRMED : EffectsState.NONE,
                delta.expectedOutputCount(), changed ? delta.expectedOutputCount() : 0, delta.detail(), currentTick);
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.SUCCEEDED, delta.detail(), opId));
        }
        String opId = exec.recordOp("craft", EffectsState.NONE, delta.expectedOutputCount(), 0, delta.detail(), currentTick);
        return exec.finishStep(companion, new TickOutcome(ActionExecutor.mapCraftStatus(delta.status()), delta.detail(), opId));
    }

    TickOutcome executeSmelt(ServerLevel level, CompanionPlayer companion, PlanStepDto step, long currentTick) {
        StepExecutionState st = exec.stepState;
        int requestedCount = step.count() != null ? step.count() : 1;
        boolean allowPartial = PlanEngine.shouldAllowPartial(step);

        if ("load".equals(st.smeltPhase)) {
            if (exec.isStoppedSupplier.getAsBoolean()) {
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Stopped before smelt"));
            }
            if (ActionExecutor.shouldAutoApproach(step) && step.targetPos() != null) {
                TickOutcome approach = exec.maybeRunAtomicApproach(
                    level, companion, step, step.targetPos(), TargetReachPolicy.ActionKind.CONTAINER, null, null
                );
                if (approach != null) return approach;
            }
            Map<String, Integer> liveCounts = CraftingAndSmelting.countInventoryByItem(companion);
            CraftingAndSmelting.CraftPrepareResult prepared = CraftingAndSmelting.prepareSmelt(
                level, companion, exec.accessPolicy, exec.evidenceBus, step, exec.openContainerPos, liveCounts
            );
            if (companion.containerMenu == companion.inventoryMenu) {
                exec.clearOpenContainerTracking();
                st.activeSmeltPos = null;
            } else if (prepared.ready() && prepared.workstationPos() != null) {
                exec.recordOpenContainer(prepared.workstationPos(), level, companion);
                st.activeSmeltPos = prepared.workstationPos();
            }
            if (!prepared.ready()) {
                if (ActionExecutor.shouldAutoApproach(step) && prepared.workstationPos() != null
                    && ActionExecutor.isOutOfReachOrLosFailure(prepared.detail())) {
                    TickOutcome approach = exec.maybeRunAtomicApproach(
                        level, companion, step, prepared.workstationPos(), TargetReachPolicy.ActionKind.CONTAINER, null, null
                    );
                    if (approach != null) return approach;
                }
                return exec.finishStep(companion, new TickOutcome(ActionExecutor.mapCraftStatus(prepared.status()), prepared.detail()));
            }
            companion.releaseAutonomousMovement();
            if (prepared.workstationPos() != null) {
                companion.stepFacingToward(Vec3.atCenterOf(prepared.workstationPos().toBlockPos()), CompanionPlayer.FacingOwner.AIM);
            }
            if (!exec.isOpenMenuAuthorizedForClick(level, companion, prepared.workstationPos(), 0L)) {
                return exec.denyMenuAccess(companion, "Furnace menu is no longer authorized");
            }
            st.expectedSmeltOutputItemId = prepared.lookup().outputItemId();
            int cookTime = Math.max(20, prepared.lookup().cookingTime() > 0 ? prepared.lookup().cookingTime() : 200);
            int batches = Math.max(1, requestedCount);
            CraftingAndSmelting.FurnaceStatusSnapshot preSnap = CraftingAndSmelting.inspectFurnace(
                companion, exec.evidenceBus, prepared.menuGeneration()
            );
            int existingOut = (preSnap != null && ActionExecutor.outputMatchesExpected(preSnap.resultItemId(), st.expectedSmeltOutputItemId))
                ? preSnap.resultCount() : 0;
            int inputTargetCount = Math.max(0, batches - st.smeltCollectedTotal - existingOut);
            st.activeSmeltRequestedCount = batches;
            st.smeltMaxWaitTicks = step.maxWaitTicks() != null
                ? Math.max(20, step.maxWaitTicks())
                : Math.min(12000L, (long) batches * cookTime + 120L);

            CraftingAndSmelting.MenuDeltaExecutionResult load = CraftingAndSmelting.executeSmeltLoadClicks(
                level, companion, exec.accessPolicy, prepared, step.fuelItemId(), inputTargetCount, exec.isStoppedSupplier, liveCounts
            );
            if (load.status() != CraftingAndSmelting.ResultStatus.ISSUED && load.status() != CraftingAndSmelting.ResultStatus.NO_OP
                && load.changedSlots().isEmpty() && !load.carriedChanged()) {
                return exec.finishStep(companion, new TickOutcome(ActionExecutor.mapCraftStatus(load.status()), load.detail()));
            }
            if (load.detail().contains("No valid fuel")) st.smeltNoFuelWarned = true;
            boolean changed = !load.changedSlots().isEmpty() || load.carriedChanged();
            String opId = exec.recordOp("smelt_load", changed ? EffectsState.CONFIRMED : EffectsState.NONE,
                inputTargetCount, changed ? inputTargetCount : 0, load.detail(), currentTick);
            CraftingAndSmelting.FurnaceStatusSnapshot postLoad = CraftingAndSmelting.inspectFurnace(
                companion, exec.evidenceBus, prepared.menuGeneration()
            );
            if (postLoad != null && postLoad.inputCount() == 0 && postLoad.resultCount() == 0 && !postLoad.isLit()) {
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.INSUFFICIENT_STOCK,
                    "Furnace load completed with no input remaining", opId));
            }
            st.smeltPhase = "cooking";
            st.smeltWaitStartTick = currentTick;
            st.actionIssued = true;
            return new TickOutcome(StepExecutionStatus.WAITING_FURNACE, "Furnace loaded; waiting for cooking completion", opId);
        }

        // cooking phase
        if (st.activeSmeltPos != null) {
            companion.stepFacingToward(Vec3.atCenterOf(st.activeSmeltPos.toBlockPos()), CompanionPlayer.FacingOwner.AIM);
        }
        if (exec.isStoppedSupplier.getAsBoolean()) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Stopped while waiting on furnace"));
        }
        long currentMenuGen = exec.evidenceBus != null ? exec.evidenceBus.getCurrentMenuGeneration() : 0L;
        if (st.activeSmeltPos != null && !st.activeSmeltPos.equals(exec.openContainerPos)) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Furnace target changed while smelting"));
        }
        if (exec.openContainerMenuGen > 0L && currentMenuGen != exec.openContainerMenuGen) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                "Furnace menu changed/reopened (expected gen=" + exec.openContainerMenuGen + ", current=" + currentMenuGen + ")"));
        }
        if (!exec.isOpenMenuAuthorizedForClick(level, companion, st.activeSmeltPos, 0L)) {
            return exec.denyMenuAccess(companion, "Furnace is no longer authorized");
        }
        CraftingAndSmelting.SmeltingLayout layout = CraftingAndSmelting.findSmeltingLayout(companion.containerMenu, companion, null);
        CraftingAndSmelting.FurnaceStatusSnapshot status = CraftingAndSmelting.inspectFurnace(
            companion, exec.evidenceBus, currentMenuGen
        );
        if (layout == null || status == null) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Furnace menu closed while smelting"));
        }
        if (status.resultCount() > 0 && !ActionExecutor.outputMatchesExpected(status.resultItemId(), st.expectedSmeltOutputItemId)) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                "Furnace output slot holds unrelated item " + status.resultItemId()
                    + " (expected " + st.expectedSmeltOutputItemId + ")"));
        }
        long waited = currentTick - st.smeltWaitStartTick;
        int remaining = Math.max(0, st.activeSmeltRequestedCount - st.smeltCollectedTotal);
        boolean readyToCollect = status.resultCount() >= remaining
            || (status.resultCount() > 0 && status.inputCount() == 0 && !status.isLit())
            || (status.resultCount() > 0 && waited >= st.smeltMaxWaitTicks);
        if (readyToCollect) {
            return issueSmeltCollect(level, companion, step, layout, status, requestedCount, allowPartial, currentMenuGen, currentTick);
        }
        // Only trigger fuel refill / out-of-fuel logic when the furnace actually has a fuel slot (fuelSlot >= 0).
        if (layout.fuelSlot() >= 0 && status.inputCount() > 0 && !status.isLit() && status.fuelCount() == 0) {
            if (!st.smeltNoFuelWarned && st.smeltFuelRefillAttempts < 16) {
                st.smeltFuelRefillAttempts++;
                st.smeltPhase = "load";
                return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Furnace needs fuel refill");
            }
            if (status.resultCount() > 0) {
                return issueSmeltCollect(level, companion, step, layout, status, requestedCount, allowPartial, currentMenuGen, currentTick);
            }
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.INSUFFICIENT_STOCK,
                "Furnace ran out of fuel before producing output"));
        }
        if (waited >= st.smeltMaxWaitTicks) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                "Furnace smelting timed out after " + waited + " ticks"));
        }
        return new TickOutcome(StepExecutionStatus.WAITING_FURNACE,
            "Smelting progress " + status.cookProgress() + "/" + status.cookTotalTime()
                + " (out=" + status.resultCount() + ", lit=" + status.isLit() + ")");
    }

    private TickOutcome issueSmeltCollect(
        ServerLevel level,
        CompanionPlayer companion,
        PlanStepDto step,
        CraftingAndSmelting.SmeltingLayout layout,
        CraftingAndSmelting.FurnaceStatusSnapshot status,
        int requestedCount,
        boolean allowPartial,
        long currentMenuGen,
        long currentTick
    ) {
        StepExecutionState st = exec.stepState;
        int remainingNeeded = Math.max(0, st.activeSmeltRequestedCount - st.smeltCollectedTotal);
        if (remainingNeeded <= 0) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.SUCCEEDED,
                "Collected " + st.smeltCollectedTotal + " smelted item(s)"));
        }
        AbstractContainerMenu menu = companion.containerMenu;
        ItemStack resultStack = menu.slots.get(layout.outputSlot()).getItem();
        if (resultStack.isEmpty()) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.INSUFFICIENT_STOCK, "Furnace output slot is empty"));
        }
        int freeCap = MenuTransfers.computeFreeCapacityByRole(menu, companion, true, resultStack);
        if (freeCap <= 0) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.INSUFFICIENT_STOCK,
                "Companion inventory has 0 free capacity for " + status.resultItemId()));
        }
        MenuTransfers.MenuSnapshot before = MenuTransfers.captureAllMenuSlotCounts(companion);
        int invBefore = countItemInMenu(before, status.resultItemId(), true);
        CraftingAndSmelting.MenuDeltaExecutionResult collect = CraftingAndSmelting.executeSmeltCollectClick(
            level, companion, exec.accessPolicy, st.activeSmeltPos,
            step.expectedMenuGen() != null ? step.expectedMenuGen() : 0L,
            currentMenuGen, st.expectedSmeltOutputItemId, remainingNeeded, exec.isStoppedSupplier
        );
        if (collect.status() == CraftingAndSmelting.ResultStatus.NO_OP) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.INSUFFICIENT_STOCK, collect.detail()));
        }
        if (collect.status() != CraftingAndSmelting.ResultStatus.ISSUED) {
            return exec.finishStep(companion, new TickOutcome(ActionExecutor.mapCraftStatus(collect.status()), collect.detail()));
        }
        MenuTransfers.MenuSnapshot after = MenuTransfers.captureAllMenuSlotCounts(companion);
        int invAfter = countItemInMenu(after, status.resultItemId(), true);
        int collected = Math.max(0, Math.min(remainingNeeded, invAfter - invBefore));
        st.smeltCollectedTotal += collected;
        String opId = exec.recordOp("smelt_collect", collected > 0 ? EffectsState.CONFIRMED : EffectsState.NONE,
            requestedCount, collected, collect.detail(), currentTick);
        if (!allowPartial && st.smeltCollectedTotal < requestedCount) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.INSUFFICIENT_STOCK,
                "Smelted only " + st.smeltCollectedTotal + "/" + requestedCount, opId));
        }
        return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.SUCCEEDED,
            "Collected " + st.smeltCollectedTotal + " smelted item(s)", opId));
    }

    TickOutcome executeDropItem(ServerLevel level, CompanionPlayer companion, PlanStepDto step, long currentTick) {
        if (exec.isStoppedSupplier.getAsBoolean()) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Stopped before drop_item"));
        }
        int requestedCount = step.count() != null ? step.count() : 1;
        boolean allowPartial = PlanEngine.shouldAllowPartial(step);
        String label = ActionExecutor.itemLabel(step);
        exec.closeOpenContainer(companion);
        companion.inventoryMenu.broadcastChanges();

        Map<String, Integer> rawCounts = new HashMap<>();
        Map<String, Set<String>> itemTags = new HashMap<>();
        ActionExecutor.collectCountsAndTags(companion.getInventory().items, rawCounts, itemTags);
        List<ConcreteAllocation> allocs = ActionExecutor.resolveConcreteAllocations(
            step.itemId(), step.itemTag(), rawCounts, itemTags, requestedCount
        );
        if (allocs.isEmpty()) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.INSUFFICIENT_STOCK,
                "No " + label + " to drop"));
        }
        int totalAvail = ActionExecutor.sumAllocations(allocs);
        if (!allowPartial && totalAvail < requestedCount) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.INSUFFICIENT_STOCK,
                "Only " + totalAvail + "/" + requestedCount + " " + label + " available to drop"));
        }
        Vec3 dropTarget = companion.position().add(companion.getLookAngle().scale(1.5));
        companion.releaseAutonomousMovement();
        companion.stepFacingToward(dropTarget, CompanionPlayer.FacingOwner.DROP);
        int droppedTotal = 0;
        for (ConcreteAllocation alloc : allocs) {
            droppedTotal += dropMatchingItemsFromCompanion(companion, alloc.itemId(), alloc.count(), dropTarget, false, null, currentTick);
        }
        companion.inventoryMenu.broadcastChanges();
        if (droppedTotal > 0) companion.swing(InteractionHand.MAIN_HAND, true);
        String opId = exec.recordOp("drop", droppedTotal > 0 ? EffectsState.CONFIRMED : EffectsState.NONE,
            requestedCount, droppedTotal, "Dropped " + droppedTotal + " " + label, currentTick);
        if (droppedTotal <= 0) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.INSUFFICIENT_STOCK,
                "No " + label + " to drop", opId));
        }
        return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.SUCCEEDED,
            "Dropped " + droppedTotal + " " + label, opId));
    }

    TickOutcome executeDeliverToOwner(
        ServerLevel level, CompanionPlayer companion, @Nullable ServerPlayer boundOwner, PlanStepDto step, long currentTick
    ) {
        if (boundOwner == null || boundOwner.isRemoved()) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Bound owner not found in world"));
        }
        StepExecutionState st = exec.stepState;
        int requestedCount = step.count() != null ? step.count() : 1;
        boolean allowPartial = PlanEngine.shouldAllowPartial(step);
        int maxWaitTicks = step.maxWaitTicks() != null ? step.maxWaitTicks() : 160;
        String label = ActionExecutor.itemLabel(step);

        if (!st.actionIssued) {
            if (exec.isStoppedSupplier.getAsBoolean()) {
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Stopped before deliver_to_owner"));
            }
            exec.closeOpenContainer(companion);
            if (companion.position().distanceTo(boundOwner.position()) > 2.4) {
                exec.wirePathFollower(step, Boolean.TRUE.equals(step.allowClear()), exec.allowPlaceForStep(step));
                PathFollower.FollowStatus fs = exec.pathFollower.startOrContinue(
                    level, companion, BlockPosDto.from(boundOwner.blockPosition()), 2.2, true
                );
                exec.drainPathFollowerCounters();
                if (fs == PathFollower.FollowStatus.BLOCKED) {
                    return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.PATH_BLOCKED,
                        "Cannot reach bound owner: " + exec.pathFollower.getLastReason()));
                }
                if (fs == PathFollower.FollowStatus.MOVING) {
                    return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Approaching bound owner");
                }
            }
            companion.clearMovementIntent();
            companion.inventoryMenu.broadcastChanges();

            if (!st.allocationsInitialized) {
                st.allocationRequestedTotal = requestedCount;
                st.allocationConfirmedTotal = 0;
                st.pendingAllocationIndex = 0;
                st.allocationsInitialized = true;
                Map<String, Integer> rawCounts = new HashMap<>();
                Map<String, Set<String>> itemTags = new HashMap<>();
                ActionExecutor.collectCountsAndTags(companion.getInventory().items, rawCounts, itemTags);
                st.pendingAllocations = ActionExecutor.resolveConcreteAllocations(
                    step.itemId(), step.itemTag(), rawCounts, itemTags, requestedCount
                );
                if (st.pendingAllocations.isEmpty()) {
                    return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.INSUFFICIENT_STOCK,
                        "Companion had no " + label + " to deliver"));
                }
                int totalAvail = ActionExecutor.sumAllocations(st.pendingAllocations);
                if (!allowPartial && totalAvail < requestedCount) {
                    return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.INSUFFICIENT_STOCK,
                        "Only " + totalAvail + "/" + requestedCount + " " + label + " available to deliver"));
                }
            }

            if (st.pendingAllocationIndex >= st.pendingAllocations.size()) {
                return finishDelivery(companion, label, st.allocationConfirmedTotal, st.allocationRequestedTotal);
            }
            ConcreteAllocation alloc = st.pendingAllocations.get(st.pendingAllocationIndex);
            st.activeResolvedItemId = alloc.itemId();
            st.activeResolvedCount = alloc.count();
            st.deliveryBaselineDelivered = exec.journal != null
                ? exec.journal.getConfirmedDeliveredForJob(st.activeJobId, alloc.itemId()) : 0;
            st.deliveryEntityUuids.clear();
            int actualDropped = dropMatchingItemsFromCompanion(
                companion, alloc.itemId(), alloc.count(), boundOwner.position(), true, step.id(), currentTick
            );
            st.deliveryWaitStartTick = currentTick;
            st.actionIssued = true;
            if (actualDropped > 0) companion.swing(InteractionHand.MAIN_HAND, true);
            companion.inventoryMenu.broadcastChanges();
            if (actualDropped <= 0) {
                st.pendingAllocationIndex++;
                st.actionIssued = false;
                if (st.pendingAllocationIndex < st.pendingAllocations.size()) {
                    return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "0 dropped for " + alloc.itemId() + "; continuing");
                }
                return st.allocationConfirmedTotal <= 0
                    ? exec.finishStep(companion, new TickOutcome(StepExecutionStatus.INSUFFICIENT_STOCK,
                        "Companion had no " + label + " to deliver"))
                    : finishDelivery(companion, label, st.allocationConfirmedTotal, st.allocationRequestedTotal);
            }
            return new TickOutcome(StepExecutionStatus.IN_PROGRESS,
                "Dropped " + actualDropped + " " + alloc.itemId() + "; awaiting bound owner pickup");
        }

        int deliveredThisAlloc = exec.journal != null
            ? Math.max(0, exec.journal.getConfirmedDeliveredForJob(st.activeJobId, st.activeResolvedItemId) - st.deliveryBaselineDelivered)
            : 0;
        if (deliveredThisAlloc >= st.activeResolvedCount) {
            st.allocationConfirmedTotal += deliveredThisAlloc;
            st.pendingAllocationIndex++;
            st.actionIssued = false;
            st.deliveryEntityUuids.clear();
            if (st.pendingAllocationIndex < st.pendingAllocations.size()) {
                return new TickOutcome(StepExecutionStatus.IN_PROGRESS,
                    "Confirmed owner received " + deliveredThisAlloc + " " + st.activeResolvedItemId + "; continuing");
            }
            return finishDelivery(companion, label, st.allocationConfirmedTotal, st.allocationRequestedTotal);
        }

        long waited = currentTick - st.deliveryWaitStartTick;
        boolean anyEntityAlive = false;
        for (UUID uuid : st.deliveryEntityUuids) {
            Entity e = level.getEntity(uuid);
            if (e instanceof ItemEntity ie && !ie.isRemoved() && ie.isAlive() && !ie.getItem().isEmpty()) {
                anyEntityAlive = true;
                break;
            }
        }
        if ((!anyEntityAlive && waited >= 4) || waited >= maxWaitTicks) {
            int totalDelivered = st.allocationConfirmedTotal + deliveredThisAlloc;
            return finishDelivery(companion, label, totalDelivered, st.allocationRequestedTotal);
        }
        return new TickOutcome(StepExecutionStatus.IN_PROGRESS,
            "Waiting for bound owner pickup (" + (st.allocationConfirmedTotal + deliveredThisAlloc)
                + "/" + st.allocationRequestedTotal + ")");
    }

    private TickOutcome finishDelivery(CompanionPlayer companion, String label, int delivered, int requested) {
        if (delivered >= requested) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.SUCCEEDED,
                "Confirmed owner received " + delivered + " " + label));
        }
        return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.DELIVERY_UNCONFIRMED,
            "Bound owner received " + delivered + "/" + requested + " " + label
                + " (deficit=" + Math.max(0, requested - delivered) + ")"));
    }

    private int dropMatchingItemsFromCompanion(
        CompanionPlayer companion,
        String itemId,
        int maxCount,
        Vec3 targetPos,
        boolean trackDelivery,
        @Nullable String stepId,
        long currentTick
    ) {
        if (itemId.isBlank() || maxCount <= 0) return 0;
        int remaining = maxCount;
        int totalDropped = 0;
        var inv = companion.getInventory();
        for (int slot = 0; slot < inv.items.size() && remaining > 0; slot++) {
            ItemStack st = inv.items.get(slot);
            if (st.isEmpty() || !itemId.equals(PacketEvidenceBus.itemIdOf(st))) continue;
            int take = Math.min(remaining, st.getCount());
            ItemStack split = inv.removeItem(slot, take);
            if (!split.isEmpty()) {
                ItemEntity droppedEntity = companion.dropStackToward(split, targetPos);
                if (trackDelivery && exec.journal != null) {
                    UUID entityUuid = droppedEntity != null ? droppedEntity.getUUID() : null;
                    exec.journal.beginDeliveryOp(
                        exec.stepState.activeJobId, stepId == null ? "" : stepId,
                        itemId, split.getCount(), split.getCount(), entityUuid, currentTick
                    );
                    if (entityUuid != null) exec.stepState.deliveryEntityUuids.add(entityUuid);
                }
                totalDropped += split.getCount();
                remaining -= split.getCount();
            }
        }
        return totalDropped;
    }

    private static int countItemInMenu(MenuTransfers.MenuSnapshot snap, String itemId, boolean playerSlotsOnly) {
        int total = 0;
        for (var entry : snap.slots().entrySet()) {
            boolean isPlayer = Boolean.TRUE.equals(snap.playerSlots().get(entry.getKey()));
            if (playerSlotsOnly && !isPlayer) continue;
            var s = entry.getValue();
            if (s != null && itemId.equals(s.itemId())) total += s.count();
        }
        return total;
    }
}
