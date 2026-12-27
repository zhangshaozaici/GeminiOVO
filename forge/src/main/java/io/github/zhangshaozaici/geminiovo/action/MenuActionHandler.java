package io.github.zhangshaozaici.geminiovo.action;

import io.github.zhangshaozaici.geminiovo.action.ActionExecutor.ConcreteAllocation;
import io.github.zhangshaozaici.geminiovo.action.ActionExecutor.StepExecutionState;
import io.github.zhangshaozaici.geminiovo.action.ActionExecutor.TickOutcome;
import io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer;
import io.github.zhangshaozaici.geminiovo.evidence.PacketEvidenceBus;
import io.github.zhangshaozaici.geminiovo.interaction.CraftingAndSmelting;
import io.github.zhangshaozaici.geminiovo.interaction.ExactTransfer;
import io.github.zhangshaozaici.geminiovo.interaction.MenuSession;
import io.github.zhangshaozaici.geminiovo.interaction.MenuTransfers;
import io.github.zhangshaozaici.geminiovo.interaction.TargetReachPolicy;
import io.github.zhangshaozaici.geminiovo.interaction.WorldInteractions;
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto;
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.EffectsState;
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.PlanStepDto;
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.SupplyProgress;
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
import net.minecraft.world.item.crafting.Recipe;
import net.minecraft.world.phys.Vec3;

import javax.annotation.Nullable;
import java.util.ArrayList;
import java.util.HashMap;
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
    @Nullable private CraftingAndSmelting.SmeltingLayout cachedSmeltLayout = null;
    @Nullable private AbstractContainerMenu cachedSmeltMenuRef = null;
    private int cachedSmeltContainerId = -1;
    private long cachedSmeltMenuGen = -1L;
    private int cachedSmeltSlotCount = -1;

    MenuActionHandler(ActionExecutor exec) {
        this.exec = exec;
    }

    private void clearSmeltLayoutCache() {
        this.cachedSmeltLayout = null;
        this.cachedSmeltMenuRef = null;
        this.cachedSmeltContainerId = -1;
        this.cachedSmeltMenuGen = -1L;
        this.cachedSmeltSlotCount = -1;
    }

    @Nullable
    private CraftingAndSmelting.SmeltingLayout resolveSmeltLayoutForCurrentWindow(
        CompanionPlayer companion,
        long menuGen,
        @Nullable Recipe<?> recipe
    ) {
        AbstractContainerMenu menu = companion != null ? companion.containerMenu : null;
        if (menu == null || companion == null || menu == companion.inventoryMenu) {
            clearSmeltLayoutCache();
            return null;
        }
        int slotCount = menu.slots.size();
        if (this.cachedSmeltLayout != null
            && menu == this.cachedSmeltMenuRef
            && menu.containerId == this.cachedSmeltContainerId
            && menuGen == this.cachedSmeltMenuGen
            && slotCount == this.cachedSmeltSlotCount
            && CraftingAndSmelting.isSmeltingLayoutStable(menu, companion, this.cachedSmeltLayout)) {
            return this.cachedSmeltLayout;
        }
        CraftingAndSmelting.SmeltingLayout layout = CraftingAndSmelting.findSmeltingLayout(menu, companion, recipe);
        if (layout == null) {
            clearSmeltLayoutCache();
            return null;
        }
        this.cachedSmeltLayout = layout;
        this.cachedSmeltMenuRef = menu;
        this.cachedSmeltContainerId = menu.containerId;
        this.cachedSmeltMenuGen = menuGen;
        this.cachedSmeltSlotCount = slotCount;
        return layout;
    }

    @Nullable
    private TickOutcome alignWorkstation(ServerLevel level, CompanionPlayer companion, PlanStepDto step) {
        BlockPosDto target = exec.stepState.workstationToAlign;
        if (target == null && ActionExecutor.shouldAutoApproach(step)) target = step.targetPos();
        if (target == null) return null;
        if (exec.accessPolicy.checkContainerAccess(level, target) != AccessPolicy.ContainerAccess.ALLOWED) {
            return exec.denyMenuAccess(companion, "Workstation access denied at " + target.key());
        }
        return exec.maybeRunAtomicApproach(level, companion, step, target, TargetReachPolicy.ActionKind.CONTAINER, null, null);
    }

    @Nullable
    private TickOutcome checkTransferSlots(CompanionPlayer companion) {
        var menu = companion.containerMenu;
        if (!menu.getCarried().isEmpty()) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                "Cursor is non-empty. Inspect the menu before moving items."));
        }
        String issue = MenuTransfers.ownershipIssue(menu, companion);
        return issue == null ? null : exec.finishStep(companion, new TickOutcome(StepExecutionStatus.AMBIGUOUS_SLOT, issue));
    }

    // One workstation operation can issue several native clicks. Recheck the live generation
    // and origin between them, including while returning the cursor remainder.
    private BooleanSupplier menuRevoked(ServerLevel level, CompanionPlayer companion,
                                               @Nullable BlockPosDto pos, long generation) {
        var menu = companion.containerMenu;
        var slots = List.copyOf(menu.slots);
        return () -> {
            if (exec.isStoppedSupplier.getAsBoolean() || !companion.isAlive() || companion.isRemoved()
                || companion.containerMenu != menu || slots.size() != menu.slots.size()) return true;
            for (int i = 0; i < slots.size(); i++) {
                if (slots.get(i) != menu.slots.get(i)) return true;
            }
            if (pos == null) return menu != companion.inventoryMenu;
            return menu == companion.inventoryMenu || !menu.stillValid(companion)
                || !exec.isOpenMenuAuthorizedForClick(level, companion, pos, generation);
        };
    }

    private TickOutcome handleWorkstationFailure(CompanionPlayer companion, CraftingAndSmelting.CraftPrepareResult prepared,
                                                 long currentTick) {
        if (prepared.status() == CraftingAndSmelting.ResultStatus.NEEDS_ALIGNMENT && prepared.workstationPos() != null) {
            // Resolve an implicit workstation once, then move and aim without repeating the recipe lookup every tick.
            exec.stepState.workstationToAlign = prepared.workstationPos();
            return new TickOutcome(StepExecutionStatus.IN_PROGRESS, prepared.detail());
        }
        if (prepared.failedOpen() != null) return failedOpen(companion, prepared.failedOpen(), currentTick);
        return exec.finishStep(companion, new TickOutcome(ActionExecutor.mapCraftStatus(prepared.status()), prepared.detail()));
    }

    private TickOutcome failedOpen(CompanionPlayer companion, MenuTransfers.OpenResult open, long tick) {
        String op = null;
        if (open.input() != null) {
            exec.markWorldWrite(tick);
            exec.clearOpenContainerTracking();
            op = exec.recordBlockOp("use_block", "target", WorldInteractions.classifyActionEffect(open.input()),
                open.detail(), tick, open.input().change());
        }
        return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, open.detail(), op));
    }

    TickOutcome executeOpenContainer(ServerLevel level, CompanionPlayer companion, PlanStepDto step, long currentTick) {
        BlockPosDto pos = step.targetPos();
        if (pos == null) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "open_container requires pos"));
        }
        String curDim = AccessPolicy.dimensionIdOf(level);
        if (step.dimensionId() != null && !step.dimensionId().isBlank() && !step.dimensionId().trim().equals(curDim)) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                "Dimension mismatch for open_container (expected=" + step.dimensionId() + ", current=" + curDim + ")"));
        }
        AccessPolicy.ContainerAccess access = exec.accessPolicy.checkContainerAccess(level, pos);
        if (access != AccessPolicy.ContainerAccess.ALLOWED) {
            exec.closeOpenContainer(companion);
            exec.clearStep(companion, true);
            return new TickOutcome(StepExecutionStatus.PROTECTION_DENIED,
                "Container at " + pos.key() + " denied by protection (" + access.wire() + ")");
        }
        TickOutcome approach = exec.maybeRunAtomicApproach(
            level, companion, step, pos, TargetReachPolicy.ActionKind.CONTAINER, null, null
        );
        if (approach != null) return approach;
        clearSmeltLayoutCache();
        if (exec.isStoppedSupplier.getAsBoolean() || companion.isUsingItem()) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Cannot open a menu now"));
        }
        if (ActionRegistry.requiresEmptyHand(step) && !companion.getMainHandItem().isEmpty()) {
            return exec.worldHandler.prepareEmptyHand(level, companion, step, currentTick);
        }
        MenuTransfers.OpenResult openRes = MenuTransfers.openContainer(level, companion, pos, exec.evidenceBus);
        if (!openRes.ok()) {
            return failedOpen(companion, openRes, currentTick);
        }
        if (!exec.recordOpenContainer(pos, level, companion)
            || !exec.isOpenMenuAuthorizedForClick(level, companion, pos, openRes.generation())) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "menu_unreadable after opening"));
        }
        String opId = exec.recordOp("open_container", EffectsState.CONFIRMED, 1, 1, openRes.detail(), currentTick);
        return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.SUCCEEDED, "Opened container at " + pos.key(), opId));
    }

    TickOutcome executeCloseContainer(CompanionPlayer companion) {
        clearSmeltLayoutCache();
        exec.closeOpenContainer(companion);
        return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.SUCCEEDED, "Closed container"));
    }

    TickOutcome executeTransferItem(ServerLevel level, CompanionPlayer companion, PlanStepDto step, long currentTick) {
        var previous = exec.stepState.transfer;
        BlockPosDto pos = previous != null ? previous.pos()
            : step.targetPos() != null ? step.targetPos() : exec.openContainerPos;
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
        String curDim = AccessPolicy.dimensionIdOf(level);
        if ((previous != null && !previous.dimension().equals(curDim))
            || (step.dimensionId() != null && !step.dimensionId().isBlank() && !step.dimensionId().trim().equals(curDim))) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                "Dimension mismatch for transfer_item (expected=" + step.dimensionId() + ", current=" + curDim + ")"));
        }
        String view = (String) step.rawExtras().get("slot_view_id");
        if (view != null && !pos.equals(exec.openContainerPos)) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Stale transfer menu origin"));
        }
        AccessPolicy.ContainerAccess access = exec.accessPolicy.checkContainerAccess(level, pos);
        if (access != AccessPolicy.ContainerAccess.ALLOWED) {
            exec.closeOpenContainer(companion);
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.PROTECTION_DENIED,
                "Container at " + pos.key() + " denied by protection"));
        }
        long expectedMenuGen = step.expectedMenuGen() != null ? step.expectedMenuGen() : 0L;
        if (expectedMenuGen > 0L) {
            long curGenBeforeOpen = exec.evidenceBus != null ? exec.evidenceBus.getCurrentMenuGeneration() : 0L;
            if (companion.containerMenu == companion.inventoryMenu || curGenBeforeOpen != expectedMenuGen) {
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                    "Menu generation mismatch before transfer_item (expected=" + expectedMenuGen + ", current=" + curGenBeforeOpen + ")"));
            }
        }
        var transfer = exec.stepState.liveTransfer;
        if (transfer != null && (companion.containerMenu == companion.inventoryMenu
            || transfer.generation() != exec.openContainerMenuGen || !pos.equals(exec.openContainerPos))) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                "Menu closed or replaced during transfer. Inspect the menu and cursor."));
        }
        if (companion.containerMenu == companion.inventoryMenu || !pos.equals(exec.openContainerPos)) {
            if ((previous != null && previous.entityMenu())
                || (exec.openContainerIsEntity && (step.targetPos() == null || pos.equals(exec.openContainerPos)))) {
                clearStaleExternalMenuTracking(companion, level);
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                    "Entity-backed menu closed; reopen entity with use_entity before transfer_item"));
            }
            String jobId = exec.stepState.activeJobId;
            TickOutcome approach = exec.maybeRunAtomicApproach(
                level, companion, step, pos, TargetReachPolicy.ActionKind.CONTAINER, null, null
            );
            if (approach != null) {
                if (approach.status() == StepExecutionStatus.PATH_BLOCKED) {
                    exec.journal.recordSupply(jobId, new SupplyProgress(step.id(), dir, ActionExecutor.supplyItem(step),
                        requestedCount, previous == null ? 0 : previous.moved(), "unreachable"));
                }
                return approach;
            }
            MenuTransfers.OpenResult openRes = MenuTransfers.openContainer(level, companion, pos, exec.evidenceBus);
            if (!openRes.ok()) {
                return failedOpen(companion, openRes, currentTick);
            }
            if (!exec.recordOpenContainer(pos, level, companion)) {
                return exec.denyMenuAccess(companion, "Opened container identity changed");
            }
        }
        companion.releaseAutonomousMovement();
        companion.stepFacingToward(Vec3.atCenterOf(pos.toBlockPos()), CompanionPlayer.FacingOwner.AIM);
        long effectiveExpectedGen = expectedMenuGen > 0L ? expectedMenuGen : exec.openContainerMenuGen;
        if (!exec.isOpenMenuAuthorizedForClick(level, companion, pos, effectiveExpectedGen)) {
            if (exec.accessPolicy.checkContainerAccess(level, pos) != AccessPolicy.ContainerAccess.ALLOWED) {
                return exec.denyMenuAccess(companion, "Open container at " + pos.key() + " is not authorized for transfer");
            }
            clearStaleExternalMenuTracking(companion, level);
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                "Open container menu at " + pos.key() + " was closed or replaced; reacquire baseline before transfer"));
        }

        String label = ActionExecutor.supplyItem(step);
        int moved = previous == null ? 0 : previous.moved();
        int remaining = requestedCount - moved;
        if (transfer == null) {
            int from = -1, to = -1;
            if (view == null) {
                TickOutcome blocked = checkTransferSlots(companion);
                if (blocked != null) return blocked;
            } else {
                from = (int) step.rawExtras().get("source_slot");
                to = (int) step.rawExtras().get("destination_slot");
                String issue = MenuTransfers.directedIssue(companion, from, to, "take".equals(dir));
                if (issue != null) return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.AMBIGUOUS_SLOT, issue));
            }
            if (!MenuTransfers.isStructurallySafeStorageMenu(companion.containerMenu, companion)
                && !(Boolean.TRUE.equals(step.confirmAmbiguous()) && expectedMenuGen > 0L)) {
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.AMBIGUOUS_SLOT,
                    "Ambiguous non-storage menu " + companion.containerMenu.getClass().getName()
                        + " blocked transfer_item (confirm_ambiguous=true with matching expected_menu_gen required)"));
            }
            transfer = ExactTransfer.plan(companion, "take".equals(dir), remaining, allowPartial,
                stack -> ActionExecutor.matchesDropFilter(stack, step.itemId(), step.itemTag()), from, to, effectiveExpectedGen);
            if (view != null && !exec.menuSession.targets().accepts(companion, transfer.snapshot(), view)) {
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                    "Stale transfer target or cursor. Observe the menu again."));
            }
            if (transfer.movable() == 0) {
                String shortage = transfer.reason();
                exec.journal.recordSupply(exec.stepState.activeJobId,
                    new SupplyProgress(step.id(), dir, label, requestedCount, moved, shortage,
                        previous == null ? "" : previous.concreteItem()));
                exec.recordOp(dir, EffectsState.NONE, remaining, 0, shortage, currentTick, label);
                boolean stock = "source_short".equals(shortage) || "capacity_short".equals(shortage);
                return exec.finishStep(companion, new TickOutcome(allowPartial && moved > 0
                    ? StepExecutionStatus.SUCCEEDED : stock ? StepExecutionStatus.INSUFFICIENT_STOCK : StepExecutionStatus.FAILED,
                    "Transferred " + moved + "/" + requestedCount + " " + label + " (" + shortage + ")",
                    previous == null ? null : previous.lastOp()));
            }
            exec.stepState.liveTransfer = transfer;
        }
        BooleanSupplier authorized = () -> companion.isAlive() && !companion.isRemoved()
            && exec.isOpenMenuAuthorizedForClick(level, companion, pos, effectiveExpectedGen);
        var before = transfer.snapshot();
        var click = transfer.next(companion, authorized, exec.isStoppedSupplier);
        String item = click.item();
        moved += click.delta();
        String concrete = previous == null || item.equals(previous.concreteItem()) ? item : "";
        boolean verifiedInput = click.failure().isEmpty() || click.delta() > 0;
        if (verifiedInput) exec.menuSession.targets().advance(companion, before, transfer.snapshot());
        if (click.cursor() > 0 && verifiedInput) {
            String jobId = exec.stepState.activeJobId;
            var window = companion.containerMenu;
            var slots = List.copyOf(window.slots);
            int held = click.cursor();
            companion.watchCursorReturn(() -> pos.equals(exec.openContainerPos)
                && exec.openContainerMenuGen == effectiveExpectedGen && window.slots.equals(slots)
                && MenuSession.canInspectExternalMenu(window, exec.accessPolicy, companion.serverLevel(),
                    pos, curDim, effectiveExpectedGen, exec.evidenceBus),
                () -> exec.journal.onCursorReturned(jobId, step.id(), held));
        }
        if (!click.failure().isEmpty()) {
            if (!authorized.getAsBoolean()) clearStaleExternalMenuTracking(companion, level);
            String state = (click.delta() > 0 || !click.issued()) && click.cursor() > 0 ? "cursor_pending"
                : click.issued() ? "unconfirmed" : "interrupted";
            String op = exec.recordOp(dir, click.issued() ? EffectsState.UNKNOWN : EffectsState.NONE,
                remaining, click.delta(), click.failure(), currentTick, item);
            exec.journal.recordSupply(exec.stepState.activeJobId,
                new SupplyProgress(step.id(), dir, label, requestedCount, moved, state, concrete, click.cursor()));
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                click.failure() + ". Inspect the menu and cursor before continuing.", op));
        }

        boolean partial = click.finished() && moved < requestedCount;
        String state = !click.finished() ? "moving" : partial ? transfer.reason() : "satisfied";
        String detail = "Transferred " + moved + "/" + requestedCount + " " + label + " (" + dir + ", " + state
            + ", clicks=" + click.clicks() + ", cursor=" + click.cursor() + ")";
        String op = exec.recordOp(dir, EffectsState.CONFIRMED, partial ? remaining : click.delta(), click.delta(),
            detail, currentTick, item);
        exec.journal.recordSupply(exec.stepState.activeJobId,
            new SupplyProgress(step.id(), dir, label, requestedCount, moved, state, concrete, click.cursor()));
        if (click.finished()) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.SUCCEEDED, detail, op));
        }
        exec.stepState.transfer = new ActionExecutor.TransferProgress(pos, curDim, exec.openContainerIsEntity,
            moved, op, concrete);
        return new TickOutcome(StepExecutionStatus.IN_PROGRESS, detail, op);
    }

    TickOutcome executeMenuButton(ServerLevel level, CompanionPlayer companion, PlanStepDto step, long currentTick) {
        var menu = companion.containerMenu;
        var pos = exec.openContainerPos;
        long generation = step.expectedMenuGen() == null ? 0 : step.expectedMenuGen();
        if (menu == null || menu == companion.inventoryMenu || pos == null || generation <= 0
            || generation != exec.openContainerMenuGen)
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Menu closed or stale generation"));
        // A stop prevents a new input but must not suppress evidence for an input already issued.
        BooleanSupplier authorized = () -> companion.containerMenu == menu && companion.isAlive() && !companion.isRemoved()
            && exec.isOpenMenuAuthorizedForClick(level, companion, pos, generation) && menu.stillValid(companion);
        if (!authorized.getAsBoolean()) {
            if (exec.accessPolicy.checkContainerAccess(level, pos) != AccessPolicy.ContainerAccess.ALLOWED)
                return exec.denyMenuAccess(companion, "Menu control access denied");
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Menu replaced or unavailable"));
        }
        var result = exec.menuSession.controls().press(companion, exec.menuSession.currentSnapshot(), step,
            authorized, exec.isStoppedSupplier);
        String op = result.issued() ? exec.recordOp("menu_button", result.effects(), 1, result.succeeded() ? 1 : 0,
            result.detail(), currentTick) : "";
        return exec.finishStep(companion, new TickOutcome(
            result.succeeded() ? StepExecutionStatus.SUCCEEDED : StepExecutionStatus.FAILED, result.detail(), op));
    }

    TickOutcome executeMenuClick(ServerLevel level, CompanionPlayer companion, PlanStepDto step, long currentTick) {
        if (exec.isStoppedSupplier.getAsBoolean()) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Stopped before menu_click"));
        }
        String curDim = AccessPolicy.dimensionIdOf(level);
        if (step.dimensionId() != null && !step.dimensionId().isBlank() && !step.dimensionId().trim().equals(curDim)) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                "Dimension mismatch for menu_click (expected=" + step.dimensionId() + ", current=" + curDim + ")"));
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
            return finishMenuClickOutcome(companion, level, clickRes, false, currentTick);
        }

        if (step.selfViewId() != null && !step.selfViewId().isBlank()) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                "self_view_id is only valid when menu_origin='self'"));
        }
        if (expectedMenuGen > 0L && expectedMenuGen != currentMenuGen) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                "Menu generation mismatch (expected=" + expectedMenuGen + ", current=" + currentMenuGen + ")"));
        }
        long effectiveExpectedGen = expectedMenuGen > 0L ? expectedMenuGen : exec.openContainerMenuGen;
        if (step.targetPos() != null && !step.targetPos().equals(exec.openContainerPos))
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Menu origin changed before click"));
        if (!exec.isOpenMenuAuthorizedForClick(level, companion, exec.openContainerPos, effectiveExpectedGen)) {
            if (exec.openContainerPos != null
                && exec.accessPolicy.checkContainerAccess(level, exec.openContainerPos) == AccessPolicy.ContainerAccess.ALLOWED) {
                clearStaleExternalMenuTracking(companion, level);
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                    "Open container menu was closed or replaced; reacquire baseline before menu_click"));
            }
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
        BooleanSupplier revoked = menuRevoked(level, companion, exec.openContainerPos, effectiveExpectedGen);
        BooleanSupplier canContinue = () -> !revoked.getAsBoolean();
        MenuTransfers.ClickExecutionResult clickRes = MenuTransfers.executeMenuClick(
            companion, slotIndex, button, clickType, expectedMenuGen, currentMenuGen, confirmAmbiguous, canContinue,
            exec.menuSession.targets(), (String) step.rawExtras().get("slot_view_id")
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
        return finishMenuClickOutcome(companion, level, clickRes, true, currentTick);
    }

    private TickOutcome finishMenuClickOutcome(
        CompanionPlayer companion,
        ServerLevel level,
        MenuTransfers.ClickExecutionResult clickRes,
        boolean external,
        long currentTick
    ) {
        return switch (clickRes.outcome()) {
            case VERIFIED_CHANGE -> {
                String opId = exec.recordOp("menu_click", EffectsState.CONFIRMED, 1, 1, clickRes.detail(), currentTick);
                yield exec.finishStep(companion, new TickOutcome(StepExecutionStatus.SUCCEEDED, clickRes.detail(), opId));
            }
            case ALREADY_SATISFIED -> {
                String opId = exec.recordOp("menu_click", EffectsState.NONE, 1, 0, clickRes.detail(), currentTick);
                yield exec.finishStep(companion, new TickOutcome(StepExecutionStatus.SUCCEEDED, clickRes.detail(), opId));
            }
            case MENU_REPLACED -> {
                if (external) {
                    clearStaleExternalMenuTracking(companion, level);
                }
                String opId = exec.recordOp("menu_click", EffectsState.UNKNOWN, 1, 0, clickRes.detail(), currentTick);
                yield exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                    "Menu closed or replaced after click; reacquire baseline (" + clickRes.detail() + ")", opId));
            }
            case WAITING_DELAYED_RESULT -> {
                exec.stepState.actionIssued = true;
                yield new TickOutcome(StepExecutionStatus.IN_PROGRESS, clickRes.detail());
            }
            case NO_EXPECTED_CHANGE -> {
                String opId = exec.recordOp("menu_click", EffectsState.NONE, 1, 0, clickRes.detail(), currentTick);
                yield exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, clickRes.detail(), opId));
            }
        };
    }

    private void clearStaleExternalMenuTracking(CompanionPlayer companion, ServerLevel level) {
        clearSmeltLayoutCache();
        if (companion.containerMenu == companion.inventoryMenu && exec.evidenceBus != null) {
            exec.evidenceBus.onMenuClosed();
        }
        exec.clearOpenContainerTracking();
        exec.syncMenuSession(companion, level);
    }

    TickOutcome executeCraft(ServerLevel level, CompanionPlayer companion, PlanStepDto step, long currentTick) {
        String curDim = AccessPolicy.dimensionIdOf(level);
        if (step.dimensionId() != null && !step.dimensionId().isBlank() && !step.dimensionId().trim().equals(curDim)) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                "Dimension mismatch for craft (expected=" + step.dimensionId() + ", current=" + curDim + ")"));
        }
        StepExecutionState st = exec.stepState;
        if (st.pendingCraft != null) {
            if (exec.isStoppedSupplier.getAsBoolean()) {
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Stopped during pending craft"));
            }
            CraftingAndSmelting.CraftPrepareResult pendingPrep = st.pendingCraft.prepared();
            if (!pendingPrep.usesInventory2x2()) {
                long curGen = exec.evidenceBus != null ? exec.evidenceBus.getCurrentMenuGeneration() : 0L;
                if (curGen != pendingPrep.menuGeneration()
                    || !exec.isOpenMenuAuthorizedForClick(level, companion, pendingPrep.workstationPos(), pendingPrep.menuGeneration())) {
                    if (pendingPrep.workstationPos() != null
                        && exec.accessPolicy.checkContainerAccess(level, pendingPrep.workstationPos()) != AccessPolicy.ContainerAccess.ALLOWED) {
                        return exec.denyMenuAccess(companion, "Crafting workstation is no longer authorized");
                    }
                    clearStaleExternalMenuTracking(companion, level);
                    return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                        "Crafting menu closed or replaced while awaiting deferred result; reacquire baseline"));
                }
            }
            TickOutcome blocked = checkTransferSlots(companion);
            if (blocked != null) return blocked;
            CraftingAndSmelting.CraftStepResult craftRes = CraftingAndSmelting.completePendingCraft(
                level, companion, exec.accessPolicy, st.pendingCraft,
                menuRevoked(level, companion, pendingPrep.workstationPos(), pendingPrep.menuGeneration())
            );
            return handleCraftStepResult(companion, craftRes, currentTick);
        }
        if (exec.isStoppedSupplier.getAsBoolean()) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Stopped before craft"));
        }
        TickOutcome approach = alignWorkstation(level, companion, step);
        if (approach != null) return approach;
        Map<String, Integer> liveCounts = CraftingAndSmelting.countInventoryByItem(companion);
        if (step.rawExtras().get("objective_inputs") instanceof Map<?, ?> inputs) {
            // Do not let a flexible ingredient spend stock reserved for a different goal.
            liveCounts.keySet().retainAll(inputs.keySet());
            liveCounts.replaceAll((id, count) -> Math.min(count, (Integer) inputs.get(id)));
        }
        var previousMenu = companion.containerMenu;
        CraftingAndSmelting.CraftPrepareResult prepared = CraftingAndSmelting.prepareCraft(
            level, companion, exec.accessPolicy, exec.evidenceBus, step, exec.openContainerPos, liveCounts
        );
        if (companion.containerMenu != previousMenu && companion.containerMenu != companion.inventoryMenu) {
            st.borrowedWorkstation = companion.containerMenu;
        }
        if (companion.containerMenu == companion.inventoryMenu) {
            exec.clearOpenContainerTracking();
        } else if (prepared.ready() && prepared.workstationPos() != null && !prepared.usesInventory2x2()) {
            if (!exec.recordOpenContainer(prepared.workstationPos(), level, companion)) {
                return exec.denyMenuAccess(companion, "Workstation identity changed");
            }
        }
        if (!prepared.ready()) return handleWorkstationFailure(companion, prepared, currentTick);
        companion.releaseAutonomousMovement();
        long expectedGen = (step.expectedMenuGen() != null && step.expectedMenuGen() > 0L)
            ? step.expectedMenuGen() : prepared.menuGeneration();
        if (!prepared.usesInventory2x2() && !exec.isOpenMenuAuthorizedForClick(level, companion, prepared.workstationPos(), expectedGen)) {
            return exec.denyMenuAccess(companion, "Crafting workstation is no longer authorized");
        }
        TickOutcome blocked = checkTransferSlots(companion);
        if (blocked != null) return blocked;
        st.actionIssued = true;
        CraftingAndSmelting.CraftStepResult craftRes = CraftingAndSmelting.startPreparedCraft(
            level, companion, exec.accessPolicy, prepared,
            menuRevoked(level, companion, prepared.workstationPos(), expectedGen), liveCounts
        );
        return handleCraftStepResult(companion, craftRes, currentTick);
    }

    // No new clicks, menu reads or cleanup after revocation. Only the batch already in the
    // grid is unresolved. Unstarted batches and pre-existing stock are not operation effects.
    void settleInterruptedCraft(CraftingAndSmelting.PendingCraftState pending, long tick) {
        var prepared = pending.prepared();
        var lookup = prepared.lookup();
        if (pending.confirmedOutput() > 0 && prepared.beforeSnapshot() != null) {
            int count = pending.confirmedOutput();
            exec.recordOp("craft", EffectsState.CONFIRMED, count, count,
                "Verified output from " + pending.batchesCrafted() + " batch(es) before interruption", tick, lookup.outputItemId());
        }
        exec.recordOp("craft", EffectsState.UNKNOWN, lookup.outputCount() / lookup.batches(), 0,
            "Grid filled, result not collected before interruption", tick, lookup.outputItemId());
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
        if (delta.status() == CraftingAndSmelting.ResultStatus.ISSUED && changed && delta.expectedOutputCount() > 0) {
            String opId = exec.recordOp("craft", changed ? EffectsState.CONFIRMED : EffectsState.NONE,
                delta.expectedOutputCount(), delta.expectedOutputCount(), delta.detail(), currentTick, delta.outputItemId());
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.SUCCEEDED, delta.detail(), opId));
        }
        String opId = exec.recordOp("craft", changed ? EffectsState.UNKNOWN : EffectsState.NONE,
            delta.expectedOutputCount(), 0, delta.detail(), currentTick, delta.outputItemId());
        StepExecutionStatus failure = delta.status() == CraftingAndSmelting.ResultStatus.ISSUED
            ? StepExecutionStatus.FAILED : ActionExecutor.mapCraftStatus(delta.status());
        return exec.finishStep(companion, new TickOutcome(failure, delta.detail(), opId));
    }

    TickOutcome executeSmelt(ServerLevel level, CompanionPlayer companion, PlanStepDto step, long currentTick) {
        String curDim = AccessPolicy.dimensionIdOf(level);
        if (step.dimensionId() != null && !step.dimensionId().isBlank() && !step.dimensionId().trim().equals(curDim)) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                "Dimension mismatch for smelt (expected=" + step.dimensionId() + ", current=" + curDim + ")"));
        }
        StepExecutionState st = exec.stepState;
        int requestedCount = step.count() != null ? step.count() : 1;
        boolean allowPartial = PlanEngine.shouldAllowPartial(step);

        if ("load".equals(st.smeltPhase)) {
            if (exec.isStoppedSupplier.getAsBoolean()) {
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Stopped before smelt"));
            }
            TickOutcome approach = alignWorkstation(level, companion, step);
            if (approach != null) return approach;
            Map<String, Integer> liveCounts = CraftingAndSmelting.countInventoryByItem(companion);
            var previousMenu = companion.containerMenu;
            CraftingAndSmelting.CraftPrepareResult prepared = CraftingAndSmelting.prepareSmelt(
                level, companion, exec.accessPolicy, exec.evidenceBus, step, exec.openContainerPos, liveCounts
            );
            if (companion.containerMenu != previousMenu && companion.containerMenu != companion.inventoryMenu) {
                st.borrowedWorkstation = companion.containerMenu;
            }
            if (companion.containerMenu == companion.inventoryMenu) {
                exec.clearOpenContainerTracking();
                st.activeSmeltPos = null;
            } else if (prepared.ready() && prepared.workstationPos() != null) {
                if (!exec.recordOpenContainer(prepared.workstationPos(), level, companion)) {
                    return exec.denyMenuAccess(companion, "Workstation identity changed");
                }
                st.activeSmeltPos = prepared.workstationPos();
            }
            if (!prepared.ready()) return handleWorkstationFailure(companion, prepared, currentTick);
            companion.releaseAutonomousMovement();
            long expectedGen = (step.expectedMenuGen() != null && step.expectedMenuGen() > 0L)
                ? step.expectedMenuGen() : prepared.menuGeneration();
            if (!exec.isOpenMenuAuthorizedForClick(level, companion, prepared.workstationPos(), expectedGen)) {
                return exec.denyMenuAccess(companion, "Furnace menu is no longer authorized");
            }
            TickOutcome blocked = checkTransferSlots(companion);
            if (blocked != null) return blocked;
            st.expectedSmeltOutputItemId = prepared.lookup().outputItemId();
            int cookTime = Math.max(20, prepared.lookup().cookingTime() > 0 ? prepared.lookup().cookingTime() : 200);
            int batches = Math.max(1, requestedCount);
            CraftingAndSmelting.SmeltingLayout smeltLayout = resolveSmeltLayoutForCurrentWindow(
                companion, prepared.menuGeneration(), prepared.recipe()
            );
            CraftingAndSmelting.FurnaceStatusSnapshot preSnap = CraftingAndSmelting.inspectFurnace(
                companion, smeltLayout
            );
            int existingOut = (preSnap != null && ActionExecutor.outputMatchesExpected(preSnap.resultItemId(), st.expectedSmeltOutputItemId))
                ? preSnap.resultCount() : 0;
            int inputTargetCount = Math.max(0, batches - st.smeltCollectedTotal - existingOut);
            st.activeSmeltRequestedCount = batches;
            st.smeltMaxWaitTicks = step.maxWaitTicks() != null
                ? Math.max(20, step.maxWaitTicks())
                : Math.min(12000L, (long) batches * cookTime + 120L);

            if (existingOut > 0 && inputTargetCount == 0) {
                st.smeltPhase = "cooking";
                st.smeltBaselineOutputCount = existingOut;
                st.smeltWaitStartTick = currentTick;
                st.actionIssued = true;
                if (smeltLayout != null && preSnap != null) {
                    return issueSmeltCollect(
                        level, companion, step, smeltLayout, preSnap, requestedCount, allowPartial,
                        prepared.menuGeneration(), currentTick
                    );
                }
                return new TickOutcome(StepExecutionStatus.WAITING_FURNACE, "Furnace output already ready; collecting");
            }

            CraftingAndSmelting.MenuDeltaExecutionResult load = CraftingAndSmelting.executeSmeltLoadClicks(
                level, companion, exec.accessPolicy, prepared, step.fuelItemId(), inputTargetCount,
                menuRevoked(level, companion, prepared.workstationPos(), expectedGen), liveCounts
            );
            boolean changed = !load.changedSlots().isEmpty() || load.carriedChanged();
            if (load.status() == CraftingAndSmelting.ResultStatus.ABORTED
                || load.status() == CraftingAndSmelting.ResultStatus.FAILED
                || load.status() == CraftingAndSmelting.ResultStatus.PROTECTION_DENIED) {
                if (load.status() == CraftingAndSmelting.ResultStatus.FAILED
                    && (companion.containerMenu == companion.inventoryMenu
                        || !exec.isOpenMenuAuthorizedForClick(level, companion, prepared.workstationPos(), prepared.menuGeneration()))) {
                    clearStaleExternalMenuTracking(companion, level);
                }
                String opId = exec.recordOp("smelt_load", changed ? EffectsState.UNKNOWN : EffectsState.NONE,
                    inputTargetCount, 0, load.detail(), currentTick);
                return exec.finishStep(companion, new TickOutcome(ActionExecutor.mapCraftStatus(load.status()), load.detail(), opId));
            }
            if (load.status() != CraftingAndSmelting.ResultStatus.ISSUED && load.status() != CraftingAndSmelting.ResultStatus.NO_OP
                && !changed) {
                return exec.finishStep(companion, new TickOutcome(ActionExecutor.mapCraftStatus(load.status()), load.detail()));
            }
            if (load.detail().contains("No valid fuel")) st.smeltNoFuelWarned = true;
            String opId = exec.recordOp("smelt_load", changed ? EffectsState.CONFIRMED : EffectsState.NONE,
                inputTargetCount, changed ? inputTargetCount : 0, load.detail(), currentTick);
            CraftingAndSmelting.SmeltingLayout postLayout = resolveSmeltLayoutForCurrentWindow(
                companion, prepared.menuGeneration(), prepared.recipe()
            );
            CraftingAndSmelting.FurnaceStatusSnapshot postLoad = CraftingAndSmelting.inspectFurnace(
                companion, postLayout
            );
            if (postLoad != null && postLoad.inputCount() == 0 && postLoad.resultCount() == 0 && !postLoad.isLit()) {
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.INSUFFICIENT_STOCK,
                    "Furnace load completed with no input remaining", opId));
            }
            st.smeltBaselineOutputCount = (postLoad != null
                && ActionExecutor.outputMatchesExpected(postLoad.resultItemId(), st.expectedSmeltOutputItemId))
                ? postLoad.resultCount() : 0;
            st.smeltPhase = "cooking";
            st.smeltWaitStartTick = currentTick;
            st.actionIssued = true;
            return new TickOutcome(StepExecutionStatus.WAITING_FURNACE, "Furnace loaded; waiting for cooking completion", opId);
        }

        if ("reopen_cooking".equals(st.smeltPhase)) {
            if (exec.isStoppedSupplier.getAsBoolean()) {
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Stopped before reopening furnace"));
            }
            if (st.activeSmeltPos == null) {
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Missing furnace position on smelt resume"));
            }
            if (exec.accessPolicy.checkContainerAccess(level, st.activeSmeltPos) != AccessPolicy.ContainerAccess.ALLOWED) {
                return exec.denyMenuAccess(companion, "Furnace at " + st.activeSmeltPos.key() + " is no longer authorized");
            }
            TickOutcome approach = exec.maybeRunAtomicApproach(
                level, companion, step, st.activeSmeltPos, TargetReachPolicy.ActionKind.CONTAINER, null, null
            );
            if (approach != null) return approach;
            clearSmeltLayoutCache();
            MenuTransfers.OpenResult openRes = MenuTransfers.openContainer(level, companion, st.activeSmeltPos, exec.evidenceBus);
            if (!openRes.ok()) {
                return failedOpen(companion, openRes, currentTick);
            }
            if (!exec.recordOpenContainer(st.activeSmeltPos, level, companion)) {
                exec.closeOpenContainer(companion);
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Furnace menu tracking mismatch on resume"));
            }
            long reopenedGen = exec.evidenceBus != null ? exec.evidenceBus.getCurrentMenuGeneration() : 0L;
            if (!exec.isOpenMenuAuthorizedForClick(level, companion, st.activeSmeltPos, reopenedGen)) {
                return exec.denyMenuAccess(companion, "Reopened furnace menu is not authorized");
            }
            TickOutcome blocked = checkTransferSlots(companion);
            if (blocked != null) return blocked;
            CraftingAndSmelting.SmeltingLayout reopenedLayout = resolveSmeltLayoutForCurrentWindow(companion, reopenedGen, null);
            CraftingAndSmelting.FurnaceStatusSnapshot reopenedSnap = CraftingAndSmelting.inspectFurnace(companion, reopenedLayout);
            if (reopenedLayout == null || reopenedSnap == null) {
                clearSmeltLayoutCache();
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                    "Reopened block at " + st.activeSmeltPos.key() + " is no longer a valid smelting menu"));
            }
            if (reopenedSnap.resultCount() > 0
                && !ActionExecutor.outputMatchesExpected(reopenedSnap.resultItemId(), st.expectedSmeltOutputItemId)) {
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                    "Furnace output changed while preempted (found " + reopenedSnap.resultItemId()
                        + ", expected " + st.expectedSmeltOutputItemId + ", collected=" + st.smeltCollectedTotal + ")"));
            }
            if (reopenedSnap.inputCount() == 0 && reopenedSnap.resultCount() < st.smeltBaselineOutputCount) {
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.INSUFFICIENT_STOCK,
                    "Furnace contents were removed while preempted (collected=" + st.smeltCollectedTotal
                        + "/" + st.activeSmeltRequestedCount + ")"));
            }
            if (reopenedSnap.inputCount() == 0 && reopenedSnap.resultCount() == 0 && !reopenedSnap.isLit()) {
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.INSUFFICIENT_STOCK,
                    "Furnace is empty after preemption without reloading raw input (collected=" + st.smeltCollectedTotal
                        + "/" + st.activeSmeltRequestedCount + ")"));
            }
            st.borrowedWorkstation = companion.containerMenu;
            st.smeltPhase = "cooking";
            st.smeltReopenedAfterPreemption = true;
            st.actionIssued = true;
            return new TickOutcome(StepExecutionStatus.WAITING_FURNACE,
                "Reopened furnace at " + st.activeSmeltPos.key() + "; resuming cooking wait");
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
        long expectedGen = (!st.smeltReopenedAfterPreemption && step.expectedMenuGen() != null && step.expectedMenuGen() > 0L)
            ? step.expectedMenuGen() : exec.openContainerMenuGen;
        if (expectedGen > 0L && currentMenuGen != expectedGen) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                "Furnace menu changed/reopened (expected gen=" + expectedGen + ", current=" + currentMenuGen + ")"));
        }
        if (!exec.isOpenMenuAuthorizedForClick(level, companion, st.activeSmeltPos, expectedGen)) {
            if (st.activeSmeltPos != null
                && exec.accessPolicy.checkContainerAccess(level, st.activeSmeltPos) == AccessPolicy.ContainerAccess.ALLOWED) {
                clearStaleExternalMenuTracking(companion, level);
                return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                    "Furnace menu closed or replaced while smelting; reacquire baseline"));
            }
            return exec.denyMenuAccess(companion, "Furnace is no longer authorized");
        }
        TickOutcome blocked = checkTransferSlots(companion);
        if (blocked != null) return blocked;
        CraftingAndSmelting.SmeltingLayout layout = resolveSmeltLayoutForCurrentWindow(companion, currentMenuGen, null);
        CraftingAndSmelting.FurnaceStatusSnapshot status = CraftingAndSmelting.inspectFurnace(companion, layout);
        if (layout == null || status == null) {
            clearSmeltLayoutCache();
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
        // An empty fuel slot can mean the machine has just consumed the fuel. Only refill on known burnout.
        if (status.progressKnown() && layout.fuelSlot() >= 0 && status.inputCount() > 0
            && !status.isLit() && status.fuelCount() == 0) {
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
        String progressDetail = status.progressKnown()
            ? ("Smelting progress " + status.cookProgress() + "/" + status.cookTotalTime()
                + " (out=" + status.resultCount() + ", lit=" + status.isLit() + ")")
            : ("Smelting progress unknown (out=" + status.resultCount() + ")");
        return new TickOutcome(StepExecutionStatus.WAITING_FURNACE, progressDetail);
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
        long expectedCollectGen = (!st.smeltReopenedAfterPreemption && step.expectedMenuGen() != null)
            ? step.expectedMenuGen() : 0L;
        CraftingAndSmelting.MenuDeltaExecutionResult collect = CraftingAndSmelting.executeSmeltCollectClick(
            level, companion, exec.accessPolicy, st.activeSmeltPos,
            expectedCollectGen,
            currentMenuGen, st.expectedSmeltOutputItemId, remainingNeeded,
            menuRevoked(level, companion, st.activeSmeltPos, currentMenuGen)
        );
        if (collect.status() == CraftingAndSmelting.ResultStatus.NO_OP) {
            String opId = exec.recordOp("smelt_collect", EffectsState.NONE, requestedCount, 0, collect.detail(), currentTick);
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.INSUFFICIENT_STOCK, collect.detail(), opId));
        }
        if (collect.status() != CraftingAndSmelting.ResultStatus.ISSUED) {
            boolean mutated = !collect.changedSlots().isEmpty() || collect.carriedChanged();
            if (collect.status() == CraftingAndSmelting.ResultStatus.FAILED
                && (companion.containerMenu == companion.inventoryMenu
                    || !exec.isOpenMenuAuthorizedForClick(level, companion, st.activeSmeltPos, currentMenuGen))) {
                clearStaleExternalMenuTracking(companion, level);
            }
            String opId = exec.recordOp("smelt_collect", mutated ? EffectsState.UNKNOWN : EffectsState.NONE,
                requestedCount, 0, collect.detail(), currentTick);
            return exec.finishStep(companion, new TickOutcome(ActionExecutor.mapCraftStatus(collect.status()), collect.detail(), opId));
        }
        int collected = Math.max(0, Math.min(remainingNeeded, collect.expectedOutputCount()));
        st.smeltCollectedTotal += collected;
        String opId = exec.recordOp("smelt_collect", collected > 0 ? EffectsState.CONFIRMED : EffectsState.NONE,
            requestedCount, collected, collect.detail(), currentTick);
        if (st.smeltCollectedTotal <= 0 || (!allowPartial && st.smeltCollectedTotal < requestedCount)) {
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
        String curDim = AccessPolicy.dimensionIdOf(level);
        if (step.dimensionId() != null && !step.dimensionId().isBlank() && !step.dimensionId().trim().equals(curDim)) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                "Dimension mismatch for drop_item (expected=" + step.dimensionId() + ", current=" + curDim + ")"));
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
        StepExecutionState st = exec.stepState;
        Vec3 dropTarget = st.dropAimTarget != null
            ? st.dropAimTarget
            : companion.position().add(companion.getLookAngle().scale(1.5));
        st.dropAimTarget = dropTarget;
        companion.releaseAutonomousMovement();
        companion.stepFacingToward(dropTarget, CompanionPlayer.FacingOwner.DROP);
        if (!companion.isFacingWithin(dropTarget, 15.0F) && st.dropAimWaitTicks < 10) {
            st.dropAimWaitTicks++;
            return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Turning toward drop target");
        }
        st.dropAimWaitTicks = 0;
        st.dropAimTarget = null;
        int droppedTotal = 0;
        for (ConcreteAllocation alloc : allocs) {
            int delta = dropMatchingItemsFromCompanion(companion, alloc.itemId(), alloc.count(), dropTarget, null, null, currentTick);
            if (delta < 0) return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                "Unconfirmed drop; inspect before retrying"));
            droppedTotal += delta;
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
        if (boundOwner == null || boundOwner.isRemoved() || !boundOwner.isAlive() || boundOwner.serverLevel() != level) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED, "Bound owner not alive in this dimension"));
        }
        String curDim = AccessPolicy.dimensionIdOf(level);
        if (step.dimensionId() != null && !step.dimensionId().isBlank() && !step.dimensionId().trim().equals(curDim)) {
            return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.FAILED,
                "Dimension mismatch for deliver_to_owner (expected=" + step.dimensionId() + ", current=" + curDim + ")"));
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
                exec.wirePathFollower(level, step);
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
            Vec3 dropTarget = boundOwner.position();
            companion.stepFacingToward(dropTarget, CompanionPlayer.FacingOwner.DROP);
            if (!companion.isFacingWithin(dropTarget, 15.0F) && st.dropAimWaitTicks < 10) {
                st.dropAimWaitTicks++;
                return new TickOutcome(StepExecutionStatus.IN_PROGRESS, "Turning toward bound owner before drop");
            }
            st.dropAimWaitTicks = 0;
            st.activeResolvedItemId = alloc.itemId();
            st.activeResolvedCount = alloc.count();
            st.deliveryBaselineDelivered = exec.journal != null
                ? exec.journal.getConfirmedDeliveredForJob(st.activeJobId, alloc.itemId()) : 0;
            st.deliveryEntityUuids.clear();
            st.deliveryBatchOpIds.clear();
            int actualDropped = dropMatchingItemsFromCompanion(
                companion, alloc.itemId(), alloc.count(), dropTarget, boundOwner.getUUID(), step.id(), currentTick
            );
            st.deliveryWaitStartTick = currentTick;
            st.actionIssued = true;
            if (actualDropped > 0) companion.swing(InteractionHand.MAIN_HAND, true);
            companion.inventoryMenu.broadcastChanges();
            if (actualDropped < 0) return exec.finishStep(companion, new TickOutcome(StepExecutionStatus.DELIVERY_UNCONFIRMED,
                "Unconfirmed delivery drop; inspect before retrying"));
            if (actualDropped == 0) {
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
            ? exec.journal.getConfirmedDeliveredForOps(st.activeJobId, st.deliveryBatchOpIds)
            : 0;
        if (deliveredThisAlloc >= st.activeResolvedCount) {
            st.allocationConfirmedTotal += deliveredThisAlloc;
            st.pendingAllocationIndex++;
            st.actionIssued = false;
            st.deliveryEntityUuids.clear();
            st.deliveryBatchOpIds.clear();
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
        @Nullable UUID recipient,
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
            if (exec.isStoppedSupplier.getAsBoolean() || !companion.isAlive()) break;
            int before = st.getCount();
            int take = Math.min(remaining, before);
            ItemStack split = inv.removeItem(slot, take);
            if (!split.isEmpty()) {
                int removed = Math.max(0, before - inv.getItem(slot).getCount());
                ItemEntity droppedEntity = companion.dropStackToward(split, targetPos);
                if (droppedEntity == null || droppedEntity.isRemoved()
                    || !itemId.equals(PacketEvidenceBus.itemIdOf(droppedEntity.getItem()))
                    || droppedEntity.getItem().getCount() != removed) {
                    exec.recordOp("drop", EffectsState.UNKNOWN, take, 0,
                        "Unconfirmed drop after inventory change; inspect before retrying", currentTick, itemId);
                    return -1;
                }
                if (recipient != null && exec.journal != null) {
                    UUID entityUuid = droppedEntity.getUUID();
                    String opId = exec.journal.beginDeliveryOp(
                        exec.stepState.activeJobId, stepId == null ? "" : stepId,
                        itemId, removed, removed, entityUuid, currentTick, recipient
                    );
                    if (opId != null && !opId.isBlank()) {
                        exec.stepState.deliveryBatchOpIds.add(opId);
                    }
                    exec.stepState.deliveryEntityUuids.add(entityUuid);
                }
                totalDropped += removed;
                remaining -= removed;
            }
        }
        return totalDropped;
    }
}
