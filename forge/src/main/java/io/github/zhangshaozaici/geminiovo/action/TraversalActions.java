package io.github.zhangshaozaici.geminiovo.action;

import io.github.zhangshaozaici.geminiovo.companion.CompanionPlayer;
import io.github.zhangshaozaici.geminiovo.evidence.PacketEvidenceBus;
import io.github.zhangshaozaici.geminiovo.interaction.WorldInteractions;
import io.github.zhangshaozaici.geminiovo.model.BlockPosDto;
import io.github.zhangshaozaici.geminiovo.model.ReceiptModels.EffectsState;
import io.github.zhangshaozaici.geminiovo.navigation.PathFollower;
import net.minecraft.world.InteractionHand;
import net.minecraft.world.entity.player.Inventory;
import net.minecraft.world.inventory.ClickType;
import net.minecraft.world.item.*;

import javax.annotation.Nullable;
import java.util.HashMap;
import java.util.Map;
import java.util.Set;

/** Only an active, authorized plan can turn a waypoint into a world or inventory write. */
public final class TraversalActions implements PathFollower.Output {
    private final ActionExecutor owner;
    private final boolean idle;
    private String unknownStepKey = "";
    private final Map<String, WorldInteractions.ActionResult> unconfirmedTargets = new HashMap<>();

    public TraversalActions(ActionExecutor owner, boolean idle) {
        this.owner = owner;
        this.idle = idle;
    }

    private String currentStepKey() {
        String jobId = owner.stepState.activeJobId != null ? owner.stepState.activeJobId : "";
        String stepId = owner.stepState.activeStep != null ? owner.stepState.activeStep.id() : "";
        return jobId + "|" + stepId + "|" + owner.stepState.stepDispatchedTick;
    }

    private void syncUnknownStepKey() {
        String key = currentStepKey();
        if (!key.equals(this.unknownStepKey)) {
            this.unconfirmedTargets.clear();
            this.unknownStepKey = key;
        }
    }

    private static String targetKey(PathFollower.Change kind, BlockPosDto pos) {
        return kind.name() + "|" + pos.key();
    }

    @Nullable
    public WorldInteractions.ActionResult getCachedUnknownResult(PathFollower.Change kind, BlockPosDto pos) {
        syncUnknownStepKey();
        return unconfirmedTargets.get(targetKey(kind, pos));
    }

    public WorldInteractions.ActionResult recordTraversalOutcome(
        PathFollower.Change kind,
        BlockPosDto pos,
        WorldInteractions.ActionResult res,
        long tick
    ) {
        return recordTraversalOutcome(kind, pos, res, tick, false);
    }

    private WorldInteractions.ActionResult recordTraversalOutcome(
        PathFollower.Change kind, BlockPosDto pos, WorldInteractions.ActionResult res, long tick, boolean pillar
    ) {
        syncUnknownStepKey();
        String key = targetKey(kind, pos);
        WorldInteractions.ActionResult existing = unconfirmedTargets.get(key);
        if (existing != null) {
            return existing;
        }
        String opKind = switch (kind) {
            case CLEAR -> "path_clear";
            case SCAFFOLD -> "path_scaffold";
            case DOOR -> "path_door";
        };
        WorldInteractions.EffectClassification eff = WorldInteractions.classifyActionEffect(res);
        switch (eff.outcome()) {
            case CONFIRMED_CHANGE, ACCEPTED_ONLY -> {
                owner.markWorldWrite(tick);
                owner.stepState.traversalMutatedThisStep = true;
                String purpose = switch (kind) {
                    case SCAFFOLD -> pillar ? "pillar" : "bridge";
                    case CLEAR -> "clear";
                    case DOOR -> "open";
                };
                owner.recordBlockOp(opKind, purpose, eff, res.detail(), tick, res.change());
                if (eff.confirmedCount() == 0) {
                    unconfirmedTargets.put(key, res);
                }
            }
            case UNKNOWN_EFFECT -> {
                owner.markWorldWrite(tick);
                owner.stepState.traversalMutatedThisStep = true;
                if (kind == PathFollower.Change.CLEAR) {
                    owner.recordBreakUsed(1);
                } else if (kind == PathFollower.Change.SCAFFOLD) {
                    owner.recordPlaceUsed(1);
                }
                owner.recordOp(opKind, eff.effectsState(), 1, eff.confirmedCount(), res.detail(), tick);
                unconfirmedTargets.put(key, res);
            }
            default -> { }
        }
        return res;
    }

    private boolean allowed(CompanionPlayer player) {
        return !owner.isStoppedSupplier.getAsBoolean() && player.isAlive() && !player.isRemoved()
            && (idle ? !owner.hasActiveStep() : owner.hasActiveStep());
    }

    @Override public void move(CompanionPlayer player, PathFollower.Motion m) {
        if (!allowed(player)) {
            if (!idle) {
                owner.abortActiveBreak(player);
                owner.restoreBorrowedScaffoldIfSafe(player);
            }
            player.releaseAutonomousMovement();
            return;
        }
        player.setMovementIntent(m.vx(), m.vz(), m.jump(), m.sprint(), m.sneak(),
            m.climbUp(), m.climbDown(), m.swimUp(), m.yaw(), m.pitch());
    }

    @Override public void steer(CompanionPlayer player, float forward, boolean left, boolean right, boolean jump, float yaw) {
        if (allowed(player) && player.isPassenger()) player.setMountedIntent(forward, 0, left, right, jump, false, yaw);
    }

    @Override public void abortPending(CompanionPlayer player) {
        if (!idle) {
            owner.abortActiveBreak(player);
            owner.restoreBorrowedScaffoldIfSafe(player);
        }
    }

    @Override public PathFollower.ScaffoldSupply scaffolds(CompanionPlayer player) {
        var step = owner.stepState.activeStep;
        boolean reserveHeld = step != null && ActionExecutor.parseHand(step.hand()) == InteractionHand.MAIN_HAND
            && ("place_block".equals(step.type())
                || (("use_block".equals(step.type()) || "left_click_block".equals(step.type()))
                    && !ActionRegistry.requiresEmptyHand(step)));
        // Protect the selected stack first. Later placements may still need a different
        // stack of that item after the current hand has been consumed.
        Inventory inventory = player.getInventory();
        int[] reserved = new int[36];
        if (reserveHeld) reserved[inventory.selected]++;
        var required = new HashMap<String, Integer>();
        for (var pending : owner.stepState.reservedPlacements) {
            if (!"place_block".equals(pending.type()) || ActionExecutor.parseHand(pending.hand()) == InteractionHand.OFF_HAND) continue;
            String item = pending.itemId() == null || pending.itemId().isBlank()
                ? PacketEvidenceBus.itemIdOf(player.getMainHandItem()) : pending.itemId();
            required.merge(item, 1, Integer::sum);
        }
        if (!owner.stepState.reservedDeliveries.isEmpty()) {
            // Use the same ID/tag allocation as delivery, excluding the stack already
            // claimed by this hand and the blocks needed by later placements.
            var available = new HashMap<String, Integer>();
            var tags = new HashMap<String, Set<String>>();
            ActionExecutor.collectCountsAndTags(inventory.items, available, tags);
            if (reserveHeld) available.computeIfPresent(PacketEvidenceBus.itemIdOf(player.getMainHandItem()),
                (id, count) -> Math.max(0, count - 1));
            required.forEach((item, count) -> available.computeIfPresent(item, (id, n) -> Math.max(0, n - count)));
            for (var goal : owner.stepState.reservedDeliveries) {
                var allocations = ActionExecutor.resolveConcreteAllocations(goal.itemId(), goal.itemTag(), available, tags,
                    goal.count() == null ? 1 : goal.count());
                for (var allocation : allocations) {
                    required.merge(allocation.itemId(), allocation.count(), Integer::sum);
                    available.merge(allocation.itemId(), -allocation.count(), Integer::sum);
                }
            }
        }
        for (int i = 0; i < 36 && !required.isEmpty(); i++) {
            int slot = i == 0 ? inventory.selected : i == inventory.selected ? 0 : i;
            ItemStack stack = inventory.getItem(slot);
            String item = PacketEvidenceBus.itemIdOf(stack);
            int needed = required.getOrDefault(item, 0);
            if (needed == 0) continue;
            int keep = Math.min(needed, Math.max(0, stack.getCount() - reserved[slot]));
            reserved[slot] += keep;
            if (needed == keep) required.remove(item);
            else required.put(item, needed - keep);
        }
        return PathFollower.scaffoldSupply(player, reserved);
    }

    @Override public WorldInteractions.ActionResult perform(CompanionPlayer player, PathFollower.BlockRequest request) {
        var step = owner.stepState.activeStep;
        if (idle || step == null || !allowed(player)) {
            if (!idle) owner.abortActiveBreak(player);
            return denied("No current write authority");
        }
        var level = player.serverLevel();
        var pos = request.pos();
        var face = request.face();
        WorldInteractions.ActionResult cachedUnknown = getCachedUnknownResult(request.kind(), pos);
        if (cachedUnknown != null) {
            return cachedUnknown;
        }
        return switch (request.kind()) {
            case CLEAR -> {
                int budget = Math.min(request.budget(), owner.clearingBudget(step));
                if (budget <= 0 || !owner.canClearForStep(step, pos)) {
                    owner.abortActiveBreak(player);
                    yield denied("Path clearing not authorized");
                }
                WorldInteractions.BreakTickResult tickRes = owner.tickActiveBreak(level, player, pos, face, budget);
                WorldInteractions.ActionResult res = new WorldInteractions.ActionResult(
                    tickRes.status(), tickRes.detail(), null, null, false, tickRes.change());
                yield recordTraversalOutcome(PathFollower.Change.CLEAR, pos, res, owner.getLastServerTick());
            }
            case SCAFFOLD -> {
                int budget = Math.min(request.budget(), owner.scaffoldBudget(step));
                if (pos.equals(step.targetPos()) && !"move_to".equals(step.type())) yield denied("Reserved target");
                if (!owner.allowPlaceForStep(step) || budget <= 0) yield denied("Scaffold not authorized");
                if (!ensureScaffoldInHotbar(owner, player, scaffolds(player).slot()) || !allowed(player)) {
                    yield denied("Cannot safely equip scaffold");
                }
                boolean last = player.getMainHandItem().getCount() == 1;
                WorldInteractions.ActionResult res = WorldInteractions.placeBlock(level, player, owner.accessPolicy, pos, face, InteractionHand.MAIN_HAND,
                    budget, PacketEvidenceBus.itemIdOf(player.getMainHandItem()));
                var outcome = recordTraversalOutcome(PathFollower.Change.SCAFFOLD, pos, res, owner.getLastServerTick(), request.pillar());
                boolean confirmed = outcome.status() == WorldInteractions.Status.COMPLETED_ACTION;
                owner.restoreBorrowedScaffoldIfSafe(player, last && confirmed);
                yield outcome;
            }
            case DOOR -> {
                InteractionHand hand = WorldInteractions.mayPlaceOrModifyAdjacent(player.getMainHandItem())
                    ? InteractionHand.OFF_HAND : InteractionHand.MAIN_HAND;
                WorldInteractions.ActionResult res = WorldInteractions.useBlock(level, player, owner.accessPolicy, pos, face, hand, 0);
                yield recordTraversalOutcome(PathFollower.Change.DOOR, pos, res, owner.getLastServerTick());
            }
        };
    }

    private static WorldInteractions.ActionResult denied(String reason) {
        return new WorldInteractions.ActionResult(WorldInteractions.Status.PROTECTION_DENIED, reason, null, null);
    }

    private static boolean isToolOrGear(ItemStack stack) {
        if (stack.isEmpty()) {
            return false;
        }
        Item item = stack.getItem();
        return item instanceof TieredItem
            || item instanceof ProjectileWeaponItem
            || item instanceof ArmorItem
            || item instanceof ShieldItem
            || item instanceof TridentItem;
    }

    private static boolean isSafeScaffoldStack(ItemStack stack) {
        return !stack.isEmpty()
            && stack.getItem() instanceof BlockItem bi
            && PathFollower.isSafeScaffoldBlock(bi.getBlock());
    }

    private static boolean ensureScaffoldInHotbar(ActionExecutor owner, CompanionPlayer companion, int slot) {
        if (slot < 0) {
            return false;
        }
        Inventory inv = companion.getInventory();
        if (slot <= 8) {
            if (!isSafeScaffoldStack(inv.getItem(slot))) {
                return false;
            }
            if (inv.selected != slot) {
                owner.recordBorrowedScaffold(
                    inv.selected,
                    -1,
                    slot,
                    PacketEvidenceBus.itemIdOf(inv.getItem(inv.selected)),
                    PacketEvidenceBus.itemIdOf(inv.getItem(slot))
                );
            }
            if (!WorldInteractions.selectHotbar(companion, slot).ok()) {
                return false;
            }
            return inv.selected == slot && isSafeScaffoldStack(companion.getMainHandItem());
        }
        int targetHotbar = -1;
        for (int h = 0; h < 9; h++) {
            if (inv.getItem(h).isEmpty()) {
                targetHotbar = h;
                break;
            }
        }
        if (targetHotbar < 0) {
            for (int h = 0; h < 9; h++) {
                if (!isToolOrGear(inv.getItem(h))) {
                    targetHotbar = h;
                    break;
                }
            }
        }
        if (targetHotbar < 0) {
            targetHotbar = inv.selected;
        }
        // Never borrow an external menu or a non-empty cursor for automatic equipment.
        if (companion.containerMenu != companion.inventoryMenu || !companion.inventoryMenu.getCarried().isEmpty()) return false;
        ItemStack before = inv.getItem(slot).copy();
        if (!isSafeScaffoldStack(before)) {
            return false;
        }
        owner.recordBorrowedScaffold(
            inv.selected,
            slot,
            targetHotbar,
            PacketEvidenceBus.itemIdOf(inv.getItem(targetHotbar)),
            PacketEvidenceBus.itemIdOf(before)
        );
        companion.inventoryMenu.clicked(slot, targetHotbar, ClickType.SWAP, companion);
        companion.inventoryMenu.broadcastChanges();
        if (!ItemStack.matches(before, inv.getItem(targetHotbar))) return false;
        if (!isSafeScaffoldStack(inv.getItem(targetHotbar))) {
            return false;
        }
        if (!WorldInteractions.selectHotbar(companion, targetHotbar).ok()) {
            return false;
        }
        return inv.selected == targetHotbar && isSafeScaffoldStack(companion.getMainHandItem());
    }
}
