import {
  EFFECT_CERTAINTY as FX,
  PLAN_STATES as P,
  classifyReceipt,
  isValidPoint,
  type PlanObjectiveSpec,
} from '../contracts/index.js';
import { safeBodyDimension } from './body-accessors.js';
import { buildTransferReconciliationClue } from './transfer-reconciliation.js';
import {
  asNumber,
  asRecord,
  asString,
  isRecord,
  type ActionReceipt,
  type DaemonBodyPortLike,
  type JobRecord,
  type PlanOutputEntry,
  type PlanRecord,
  type PlanRemainingNeed,
  type PlanStepRecord,
  type PlanTripLedger,
  type Point3,
  type UnknownRecord,
} from './types.js';

const STORAGE_SLOTS_START = 9;
const STORAGE_SLOTS_END = 44;
const ZERO_PROGRESS_TRIP_LIMIT = 2;
const WRITE_CAPABILITIES = new Set(['mc.dig', 'mc.use', 'mc.window', 'mc.drop', 'mc.attack', 'mc.equip']);
const STORAGE_CONTAINER_BLOCKS = new Set(['chest', 'trapped_chest', 'barrel', 'ender_chest', 'shulker_box']);

export interface TripStepResult {
  remainingNeed: PlanRemainingNeed | null;
  objectiveReached: boolean;
  zeroProgressEscalation: boolean;
}

export type TripLoopGuardResult =
  | { kind: 'ok' }
  | { kind: 'done'; reason: string; detail?: UnknownRecord }
  | { kind: 'pause'; reason: string; requiresRevision: boolean; detail?: UnknownRecord };

export type DropoffCheckResult =
  | { ok: true }
  | { ok: false; reason: string; requiresRevision: true; detail: UnknownRecord };

function floorPoint(p: Point3): Point3 {
  return { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) };
}

function samePoint(a: Point3 | null | undefined, b: Point3 | null | undefined): boolean {
  if (!a || !b) return false;
  return Math.floor(a.x) === Math.floor(b.x) && Math.floor(a.y) === Math.floor(b.y) && Math.floor(a.z) === Math.floor(b.z);
}

function isStorageContainerBlock(block: string): boolean {
  const clean = block.startsWith('minecraft:') ? block.slice(10) : block;
  return STORAGE_CONTAINER_BLOCKS.has(clean) || clean.endsWith('_shulker_box');
}

function readFreshInventoryState(
  body: DaemonBodyPortLike,
  currentEpoch: number,
  item: string,
):
  | { ok: true; count: number; freeSlots: number | null }
  | { ok: false; reason: string } {
  const inv = body.slotSnapshot?.();
  if (!inv || inv.stale === true || (inv.epoch !== undefined && inv.epoch !== currentEpoch)) {
    return { ok: false, reason: 'inventory_stale' };
  }
  let count: number | null = null;
  if (typeof body.authoritativeCount === 'function') {
    const c = body.authoritativeCount(item);
    if (typeof c === 'number' && Number.isFinite(c) && c >= 0) count = c;
  }
  if (count === null && Array.isArray(inv.slots)) {
    let total = 0;
    for (const slot of inv.slots) {
      if (isRecord(slot) && slot.name === item && typeof slot.count === 'number' && Number.isFinite(slot.count)) {
        total += slot.count;
      }
    }
    count = total;
  }
  if (count === null) return { ok: false, reason: 'inventory_unavailable' };
  let freeSlots: number | null = null;
  if (typeof inv.emptySlots === 'number' && Number.isSafeInteger(inv.emptySlots) && inv.emptySlots >= 0 && inv.emptySlots <= 36) {
    freeSlots = inv.emptySlots;
  } else if (Array.isArray(inv.slots) && inv.slots.length > STORAGE_SLOTS_END) {
    let empty = 0;
    for (let s = STORAGE_SLOTS_START; s <= STORAGE_SLOTS_END; s++) {
      if (!inv.slots[s]) empty++;
    }
    freeSlots = empty;
  }
  return { ok: true, count, freeSlots };
}

function extractReportedAmount(retObj: UnknownRecord | null, item: string, keys: readonly string[]): number {
  if (!retObj) return 0;
  for (const key of keys) {
    const raw = retObj[key];
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw;
    if (isRecord(raw)) {
      const byItem = asNumber(raw[item]);
      if (byItem !== undefined && byItem > 0) return byItem;
    }
  }
  const byItemMap = asRecord(retObj.confirmedByItem);
  const mapped = byItemMap ? asNumber(byItemMap[item]) : undefined;
  return mapped !== undefined && mapped > 0 ? mapped : 0;
}

function resolveTransferMode(invocation: UnknownRecord | undefined): string | null {
  if (!invocation || invocation.mode !== 'playbook' || invocation.playbook !== 'transfer') return null;
  const params = asRecord(invocation.params);
  const explicit = asString(params?.mode);
  if (explicit) return explicit;
  if (params?.toPlayer || params?.player) return 'give';
  if (params?.chestPos || params?.chest || params?.pos) return 'stash';
  return 'make_room';
}

function resolveStepTargetContainer(
  ledger: PlanTripLedger,
  step: PlanStepRecord,
  invocation: UnknownRecord | undefined,
): Point3 | null {
  const params = asRecord(invocation?.params);
  const explicit = params?.chestPos ?? params?.pos ?? params?.chest;
  if (isValidPoint(explicit)) return floorPoint(explicit);
  const expectPos = asRecord(step.expect)?.pos;
  if (ledger.dropoffPos && isValidPoint(expectPos) && samePoint(expectPos, ledger.dropoffPos)) {
    return ledger.dropoffPos;
  }
  const transferMode = resolveTransferMode(invocation);
  if (transferMode && (transferMode === 'stash' || transferMode === 'sort' || transferMode === 'deposit')) {
    return ledger.dropoffPos;
  }
  return null;
}

function isDepositLikeStep(
  ledger: PlanTripLedger,
  step: PlanStepRecord,
  invocation: UnknownRecord | undefined,
): boolean {
  const transferMode = resolveTransferMode(invocation);
  if (transferMode === 'stash' || transferMode === 'sort' || transferMode === 'deposit') return true;
  if (ledger.dropoffPos) {
    const expectRec = asRecord(step.expect);
    const expectPos = expectRec?.pos;
    const expectBlock = asString(expectRec?.block);
    if (isValidPoint(expectPos) && samePoint(expectPos, ledger.dropoffPos) && (!expectBlock || isStorageContainerBlock(expectBlock))) {
      return true;
    }
  }
  return false;
}

export function ensureTripLedger(
  plan: PlanRecord,
  body: DaemonBodyPortLike,
  currentEpoch: number,
): PlanTripLedger | null {
  const obj = plan.objective;
  if (!obj) return null;
  if (plan.tripLedger) return plan.tripLedger;
  const fresh = readFreshInventoryState(body, currentEpoch, obj.item);
  const initialCount = fresh.ok ? fresh.count : null;
  const startedMono = plan.branchState?.startedMono ?? performance.now();
  const initialCollected = plan.branchState?.confirmedCollected ?? 0;
  const ledger: PlanTripLedger = {
    item: obj.item,
    basis: obj.basis,
    target: obj.target,
    dropoffPos: obj.dropoff_pos ? floorPoint(obj.dropoff_pos) : null,
    baselineInventory: initialCount,
    lastObservedInventory: initialCount,
    depositedConfirmed: 0,
    withdrawnConfirmed: 0,
    collectedConfirmed: initialCollected,
    tripsCompleted: 0,
    consecutiveZeroProgressTrips: 0,
    startedMono,
    stepInvBefore: initialCount,
    stepFreeSlotsBefore: fresh.ok ? fresh.freeSlots : null,
    stepContainerDeposited: 0,
    stepContainerDepositedToDropoff: 0,
    stepContainerWithdrawn: 0,
    stepUsedBodyWrite: false,
    openContainerPos: null,
    openContainerInvStart: null,
    pendingReconcile: null,
  };
  plan.tripLedger = ledger;
  return ledger;
}

export function syncTripLedgerOnRevise(
  plan: PlanRecord,
  prevObjective: PlanObjectiveSpec | null,
  body: DaemonBodyPortLike,
  currentEpoch: number,
): void {
  const nextObj = plan.objective ?? null;
  if (!nextObj) {
    plan.tripLedger = null;
    plan.lastRemainingNeed = null;
    return;
  }
  const ledger = ensureTripLedger(plan, body, currentEpoch);
  if (!ledger) return;
  const sameItem = prevObjective?.item === nextObj.item && ledger.item === nextObj.item;
  if (sameItem) {
    ledger.target = nextObj.target;
    ledger.basis = nextObj.basis;
    ledger.dropoffPos = nextObj.dropoff_pos ? floorPoint(nextObj.dropoff_pos) : null;
    ledger.consecutiveZeroProgressTrips = 0;
  } else {
    const fresh = readFreshInventoryState(body, currentEpoch, nextObj.item);
    ledger.item = nextObj.item;
    ledger.basis = nextObj.basis;
    ledger.target = nextObj.target;
    ledger.dropoffPos = nextObj.dropoff_pos ? floorPoint(nextObj.dropoff_pos) : null;
    ledger.baselineInventory = fresh.ok ? fresh.count : null;
    ledger.lastObservedInventory = fresh.ok ? fresh.count : null;
    ledger.depositedConfirmed = 0;
    ledger.withdrawnConfirmed = 0;
    ledger.collectedConfirmed = 0;
    ledger.consecutiveZeroProgressTrips = 0;
    ledger.pendingReconcile = null;
    if (plan.branchState) {
      plan.branchState.confirmedCollected = 0;
    }
  }
  const updatedNeed = computeTripRemainingNeed(plan, body, currentEpoch);
  plan.lastRemainingNeed = updatedNeed;
  if (plan.blocker && updatedNeed) {
    plan.blocker.remaining_need = updatedNeed;
    plan.blocker.completed = updatedNeed.confirmed;
  }
}

function beginPlanStepAccounting(
  plan: PlanRecord,
  body: DaemonBodyPortLike,
  currentEpoch: number,
): void {
  const ledger = ensureTripLedger(plan, body, currentEpoch);
  if (!ledger) return;
  const fresh = readFreshInventoryState(body, currentEpoch, ledger.item);
  ledger.stepInvBefore = fresh.ok ? fresh.count : null;
  ledger.stepFreeSlotsBefore = fresh.ok ? fresh.freeSlots : null;
  ledger.stepContainerDeposited = 0;
  ledger.stepContainerDepositedToDropoff = 0;
  ledger.stepContainerWithdrawn = 0;
  ledger.stepUsedBodyWrite = false;
}

function observePlanCapabilityReceipt(
  plan: PlanRecord,
  cap: string,
  args: UnknownRecord,
  receipt: ActionReceipt,
  body: DaemonBodyPortLike,
): void {
  const ledger = plan.tripLedger;
  if (!ledger) return;
  if (WRITE_CAPABILITIES.has(cap)) {
    ledger.stepUsedBodyWrite = true;
  }
  const proof = classifyReceipt(receipt);
  if (proof.isUnknown || proof.isNotSent || proof.isRejected) return;

  if (cap === 'mc.use') {
    const want = asRecord(args.want);
    if (want?.window || receipt.windowId != null) {
      const candidatePos = receipt.containerPos ?? args.pos;
      if (isValidPoint(candidatePos)) ledger.openContainerPos = floorPoint(candidatePos);
      const win = asRecord(body.inspectWindow?.());
      const invStart = asNumber(receipt.inventoryStart) ?? asNumber(win?.inventoryStart) ?? null;
      if (invStart !== null && invStart > 0) ledger.openContainerInvStart = invStart;
    }
    return;
  }

  if (cap !== 'mc.window') return;
  if (args.action === 'close') {
    ledger.openContainerPos = null;
    ledger.openContainerInvStart = null;
    return;
  }

  const win = asRecord(body.inspectWindow?.());
  const rawContainerPos = receipt.containerPos ?? ledger.openContainerPos ?? win?.pos;
  const containerPos = isValidPoint(rawContainerPos) ? floorPoint(rawContainerPos) : null;
  const invStart = asNumber(receipt.inventoryStart) ?? ledger.openContainerInvStart ?? asNumber(win?.inventoryStart) ?? 0;

  let netIntoContainer: number | null = null;
  if (Array.isArray(receipt.changedSlots) && invStart > 0) {
    let containerNet = 0;
    let sawContainerSlot = false;
    let playerNet = 0;
    let sawPlayerSlot = false;
    for (const rawDiff of receipt.changedSlots) {
      const diff = asRecord(rawDiff);
      const slot = asNumber(diff?.slot);
      if (slot === undefined || slot < 0) continue;
      const before = asRecord(diff?.before);
      const after = asRecord(diff?.after);
      const beforeCount = before && before.name === ledger.item ? (asNumber(before.count) ?? 0) : 0;
      const afterCount = after && after.name === ledger.item ? (asNumber(after.count) ?? 0) : 0;
      const delta = afterCount - beforeCount;
      if (slot < invStart) {
        containerNet += delta;
        if (delta !== 0) sawContainerSlot = true;
      } else {
        playerNet += delta;
        if (delta !== 0) sawPlayerSlot = true;
      }
    }
    if (sawContainerSlot) netIntoContainer = containerNet;
    else if (sawPlayerSlot) netIntoContainer = -playerNet;
  }

  if (netIntoContainer === null) {
    const deltaMap = asRecord(receipt.containerDelta) ?? asRecord(receipt.deltaByItem);
    const val = deltaMap ? asNumber(deltaMap[ledger.item]) : undefined;
    if (val !== undefined && val !== 0) netIntoContainer = val;
  }

  if (netIntoContainer === null || netIntoContainer === 0) return;
  if (netIntoContainer > 0) {
    ledger.stepContainerDeposited += netIntoContainer;
    if (!ledger.dropoffPos || samePoint(containerPos, ledger.dropoffPos)) {
      ledger.stepContainerDepositedToDropoff += netIntoContainer;
    }
  } else {
    ledger.stepContainerWithdrawn += -netIntoContainer;
  }
}

function checkDropoffBeforeStep(
  plan: PlanRecord,
  step: PlanStepRecord,
  invocation: UnknownRecord,
  body: DaemonBodyPortLike,
  profile?: string | null,
  worldKey?: string | null,
): DropoffCheckResult {
  const ledger = plan.tripLedger;
  if (!ledger) return { ok: true };
  if (!isDepositLikeStep(ledger, step, invocation)) return { ok: true };
  const targetPos = resolveStepTargetContainer(ledger, step, invocation);
  if (!targetPos) return { ok: true };

  const worldProfile = profile ?? body.profile ?? 'local';
  const dimension = safeBodyDimension(body) ?? 'overworld';
  const policyCheck = body.blockPolicy?.checkUse;
  if (typeof policyCheck === 'function') {
    const verdict = policyCheck.call(body.blockPolicy, {
      worldProfile,
      ...(worldKey ? { worldKey } : {}),
      dimension,
      pos: targetPos,
      bufferRadius: 0,
      actionKind: 'container',
    });
    if (verdict && !verdict.allowed) {
      return {
        ok: false,
        reason: 'dropoff_unauthorized',
        requiresRevision: true,
        detail: {
          dropoff_pos: targetPos,
          ...(verdict.code ? { policy_code: verdict.code } : {}),
          ...(verdict.reason ? { policy_reason: verdict.reason } : {}),
        },
      };
    }
  }

  const cell = body.worldSnapshot?.()?.readCell(targetPos) ?? null;
  if (cell && cell.state === 'known' && (!cell.block || !isStorageContainerBlock(cell.block))) {
    return {
      ok: false,
      reason: 'dropoff_missing',
      requiresRevision: true,
      detail: { dropoff_pos: targetPos, block: cell.block ?? null },
    };
  }
  return { ok: true };
}

export function wrapPlanDispatch(
  plan: PlanRecord,
  dispatch: unknown,
  getBody: () => DaemonBodyPortLike,
): unknown {
  if (!plan.objective || typeof dispatch !== 'function') return dispatch;
  const raw = dispatch as (cap: string, args: UnknownRecord, ctx?: UnknownRecord) => Promise<ActionReceipt>;
  return async (cap: string, args: UnknownRecord, ctx?: UnknownRecord): Promise<ActionReceipt> => {
    const res = await raw(cap, args, ctx);
    observePlanCapabilityReceipt(plan, cap, args, res, getBody());
    return res;
  };
}

export function preparePlanTripStep(opts: {
  plan: PlanRecord;
  step: PlanStepRecord;
  invocation: UnknownRecord;
  body: DaemonBodyPortLike;
  currentEpoch: number;
  profile?: string | null;
  worldKey?: string | null;
}): UnknownRecord | null {
  const { plan, step, invocation, body, currentEpoch, profile, worldKey } = opts;
  if (plan.limits?.max_duration_ms !== undefined) {
    const startedMono = plan.tripLedger?.startedMono ?? plan.branchState?.startedMono ?? performance.now();
    if (performance.now() - startedMono >= plan.limits.max_duration_ms) {
      const remainingNeed = computeTripRemainingNeed(plan, body, currentEpoch);
      plan.lastRemainingNeed = remainingNeed;
      return {
        reason: 'loop_duration_limit_reached',
        requires_revision: false,
        ...(remainingNeed ? { completed: remainingNeed.confirmed, trips: remainingNeed.trips, remaining_need: remainingNeed } : {}),
      };
    }
  }
  const dropCheck = checkDropoffBeforeStep(plan, step, invocation, body, profile, worldKey);
  if (!dropCheck.ok) {
    const remainingNeed = computeTripRemainingNeed(plan, body, currentEpoch);
    plan.lastRemainingNeed = remainingNeed;
    return {
      reason: dropCheck.reason,
      requires_revision: dropCheck.requiresRevision,
      detail: dropCheck.detail,
      ...(remainingNeed ? { completed: remainingNeed.confirmed, trips: remainingNeed.trips, remaining_need: remainingNeed } : {}),
    };
  }
  if (plan.objective) beginPlanStepAccounting(plan, body, currentEpoch);
  return null;
}

export function buildPlanZeroProgressBlocker(
  tripOutcome: TripStepResult | null,
  step: PlanStepRecord,
): UnknownRecord | null {
  if (!tripOutcome?.zeroProgressEscalation || (step.branch === undefined && step.next === undefined)) return null;
  const need = tripOutcome.remainingNeed;
  return {
    reason: 'zero_progress_trips',
    requires_revision: false,
    ...(need ? { completed: need.confirmed, trips: need.trips, remaining_need: need } : {}),
  };
}

export function buildPlanFailureBlocker(opts: {
  plan: PlanRecord;
  job?: JobRecord | null;
  step: PlanStepRecord;
  invocation: UnknownRecord | undefined;
  result?: ActionReceipt | null;
  body: DaemonBodyPortLike;
  currentEpoch: number;
  unresolved: boolean;
  effects: string;
  reason: string | undefined;
  requiresRevision: boolean;
  stall: UnknownRecord | null;
}): UnknownRecord {
  const { plan, job, step, invocation, result, body, currentEpoch, unresolved, effects, reason, requiresRevision, stall } = opts;
  const isUnknown = unresolved || effects === FX.UNKNOWN;
  const remainingNeed = isUnknown
    ? recordUnconfirmedTripFence(plan, step, invocation, body, currentEpoch)
    : computeTripRemainingNeed(plan, body, currentEpoch, effects);
  if (plan.objective) plan.lastRemainingNeed = remainingNeed;
  const reconciliation = isUnknown
    ? buildTransferReconciliationClue({ job, plan, step, invocation, result, body, reason })
    : null;
  if (reconciliation) plan.reconciliation = reconciliation;
  return {
    reason,
    requires_revision: requiresRevision,
    ...(stall ? { stall } : {}),
    ...(reconciliation ? { detail: reconciliation } : {}),
    ...(remainingNeed ? { completed: remainingNeed.confirmed, trips: remainingNeed.trips, remaining_need: remainingNeed } : {}),
  };
}

function recordUnconfirmedTripFence(
  plan: PlanRecord,
  step: PlanStepRecord,
  invocation: UnknownRecord | undefined,
  body: DaemonBodyPortLike,
  currentEpoch: number,
): PlanRemainingNeed | null {
  const ledger = ensureTripLedger(plan, body, currentEpoch);
  if (ledger && !ledger.pendingReconcile) {
    ledger.pendingReconcile = {
      stepId: step.id,
      invBefore: ledger.stepInvBefore,
      depositedBefore: ledger.depositedConfirmed,
      collectedBefore: ledger.collectedConfirmed,
      wasDeposit: isDepositLikeStep(ledger, step, invocation),
      at: Date.now(),
    };
  }
  plan.effects = FX.UNKNOWN;
  const need = computeTripRemainingNeed(plan, body, currentEpoch, FX.UNKNOWN);
  plan.lastRemainingNeed = need;
  return need;
}

export function reconcilePendingUnknownOnResume(
  plan: PlanRecord,
  body: DaemonBodyPortLike,
  currentEpoch: number,
  hasWriteFence: boolean,
): boolean {
  const ledger = plan.tripLedger;
  if (!ledger?.pendingReconcile) return false;
  if (hasWriteFence) return false;
  const fresh = readFreshInventoryState(body, currentEpoch, ledger.item);
  if (!fresh.ok) return false;

  const pending = ledger.pendingReconcile;
  if (pending.invBefore !== null) {
    const delta = fresh.count - pending.invBefore;
    if (delta > 0 && !pending.wasDeposit) {
      ledger.collectedConfirmed = pending.collectedBefore + delta;
    } else if (delta < 0 && pending.wasDeposit) {
      ledger.depositedConfirmed = pending.depositedBefore + -delta;
      ledger.collectedConfirmed = pending.collectedBefore;
    }
  }
  ledger.lastObservedInventory = fresh.count;
  ledger.pendingReconcile = null;
  ledger.consecutiveZeroProgressTrips = 0;
  if (plan.branchState) {
    plan.branchState.confirmedCollected = ledger.collectedConfirmed;
    plan.branchState.confirmedByItem[ledger.item] = ledger.collectedConfirmed;
  }
  plan.effects = FX.CONFIRMED;
  plan.lastRemainingNeed = computeTripRemainingNeed(plan, body, currentEpoch, FX.CONFIRMED);
  return true;
}

export function recordTripStepOutcome(
  plan: PlanRecord,
  step: PlanStepRecord,
  invocation: UnknownRecord | undefined,
  result: ActionReceipt,
  body: DaemonBodyPortLike,
  currentEpoch: number,
): TripStepResult {
  const ledger = ensureTripLedger(plan, body, currentEpoch);
  if (!ledger) return { remainingNeed: null, objectiveReached: false, zeroProgressEscalation: false };

  const retObj = asRecord(result.returned);
  const freshAfter = readFreshInventoryState(body, currentEpoch, ledger.item);
  const invAfter = freshAfter.ok ? freshAfter.count : null;
  const freeSlotsAfter = freshAfter.ok ? freshAfter.freeSlots : null;
  const invDelta = invAfter !== null && ledger.stepInvBefore !== null ? invAfter - ledger.stepInvBefore : null;

  const transferMode = resolveTransferMode(invocation);
  const reportedWithdrawn = extractReportedAmount(retObj, ledger.item, ['withdrawn', 'fetched', 'withdrawnByItem', 'fetchedByItem']);
  const reportedDeposited = extractReportedAmount(retObj, ledger.item, ['deposited', 'stashed', 'depositedByItem', 'stashedByItem']);

  let stepRole: 'deposit' | 'withdraw' | 'other_transfer' | 'work' = 'work';
  if (transferMode === 'stash' || transferMode === 'sort' || transferMode === 'deposit') {
    stepRole = 'deposit';
  } else if (transferMode === 'fetch' || transferMode === 'restock') {
    stepRole = 'withdraw';
  } else if (transferMode === 'give' || transferMode === 'make_room') {
    stepRole = 'other_transfer';
  } else if (ledger.stepContainerWithdrawn > 0 && ledger.stepContainerDeposited === 0) {
    stepRole = 'withdraw';
  } else if (ledger.stepContainerDeposited > 0 && ledger.stepContainerWithdrawn === 0) {
    stepRole = 'deposit';
  } else if (reportedWithdrawn > 0 && reportedDeposited === 0) {
    stepRole = 'withdraw';
  } else if (reportedDeposited > 0 && reportedWithdrawn === 0) {
    stepRole = 'deposit';
  }

  let depositedTotal = ledger.stepContainerDeposited;
  let depositedToDropoff = ledger.stepContainerDepositedToDropoff;
  let withdrawnTotal = ledger.stepContainerWithdrawn;

  if (depositedTotal === 0 && stepRole === 'deposit') {
    const reported = reportedDeposited > 0 ? reportedDeposited : extractReportedAmount(retObj, ledger.item, ['confirmed']);
    depositedTotal = invDelta !== null && ledger.stepUsedBodyWrite ? Math.min(reported, Math.max(0, -invDelta)) : reported;
    const stepTarget = resolveStepTargetContainer(ledger, step, invocation);
    if (!ledger.dropoffPos || samePoint(stepTarget, ledger.dropoffPos)) {
      depositedToDropoff = depositedTotal;
    }
  }
  if (withdrawnTotal === 0 && stepRole === 'withdraw') {
    const reported = reportedWithdrawn > 0 ? reportedWithdrawn : extractReportedAmount(retObj, ledger.item, ['confirmed']);
    withdrawnTotal = invDelta !== null && ledger.stepUsedBodyWrite ? Math.min(reported, Math.max(0, invDelta)) : reported;
  }

  ledger.depositedConfirmed = Math.max(0, ledger.depositedConfirmed + depositedToDropoff - withdrawnTotal);
  ledger.withdrawnConfirmed += withdrawnTotal;

  let stepNetGathered = 0;
  if (invDelta !== null) {
    const conserved = invDelta + depositedToDropoff - withdrawnTotal;
    if (conserved > 0) {
      stepNetGathered = conserved;
    } else if (
      conserved === 0 &&
      !ledger.stepUsedBodyWrite &&
      stepRole === 'work' &&
      depositedTotal === 0 &&
      withdrawnTotal === 0
    ) {
      stepNetGathered = extractReportedAmount(retObj, ledger.item, ['confirmed', 'obtained']);
    }
  } else if (stepRole === 'work' && !ledger.stepUsedBodyWrite && depositedTotal === 0 && withdrawnTotal === 0) {
    stepNetGathered = extractReportedAmount(retObj, ledger.item, ['confirmed', 'obtained']);
  }

  ledger.collectedConfirmed += stepNetGathered;
  if (invAfter !== null) ledger.lastObservedInventory = invAfter;

  if (plan.branchState) {
    plan.branchState.confirmedCollected = ledger.collectedConfirmed;
    plan.branchState.confirmedByItem[ledger.item] = ledger.collectedConfirmed;
  }

  if (stepRole === 'work') {
    ledger.tripsCompleted++;
    const madeProgress =
      ledger.basis === 'carried'
        ? (invDelta !== null ? invDelta > 0 : stepNetGathered > 0)
        : stepNetGathered > 0;
    ledger.consecutiveZeroProgressTrips = madeProgress ? 0 : ledger.consecutiveZeroProgressTrips + 1;
  } else if (stepRole === 'deposit') {
    const freedSlot =
      freeSlotsAfter !== null && ledger.stepFreeSlotsBefore !== null && freeSlotsAfter > ledger.stepFreeSlotsBefore;
    if (depositedTotal === 0 && !freedSlot) {
      ledger.tripsCompleted++;
      ledger.consecutiveZeroProgressTrips++;
    }
  } else if (stepRole === 'withdraw') {
    if (ledger.basis === 'carried' && invDelta !== null && invDelta > 0) {
      ledger.consecutiveZeroProgressTrips = 0;
    } else if (ledger.basis === 'collected' && (step.next !== undefined || step.branch !== undefined)) {
      ledger.consecutiveZeroProgressTrips++;
    }
  }

  const remainingNeed = computeTripRemainingNeed(plan, body, currentEpoch);
  plan.lastRemainingNeed = remainingNeed;
  const objectiveReached = Boolean(remainingNeed && !remainingNeed.unverifiable && remainingNeed.remaining === 0);
  const zeroProgressEscalation = !objectiveReached && ledger.consecutiveZeroProgressTrips >= ZERO_PROGRESS_TRIP_LIMIT;
  return { remainingNeed, objectiveReached, zeroProgressEscalation };
}

export function computeTripRemainingNeed(
  plan: PlanRecord,
  body: DaemonBodyPortLike,
  currentEpoch: number,
  effectiveEffects?: string,
): PlanRemainingNeed | null {
  const obj = plan.objective;
  if (!obj) return null;
  const ledger = plan.tripLedger ?? null;
  const trips = ledger?.tripsCompleted ?? 0;
  const zeroTrips = ledger?.consecutiveZeroProgressTrips ?? 0;
  const deposited = ledger?.depositedConfirmed ?? 0;
  const lastConfirmed = ledger?.collectedConfirmed ?? plan.branchState?.confirmedCollected ?? 0;

  if ((effectiveEffects ?? plan.effects) === FX.UNKNOWN || ledger?.pendingReconcile) {
    return {
      item: obj.item,
      target: obj.target,
      basis: obj.basis,
      confirmed: null,
      remaining: null,
      ...(obj.basis === 'collected' ? { deposited, last_confirmed: lastConfirmed } : {}),
      trips,
      consecutive_zero_progress_trips: zeroTrips,
      unverifiable: true,
      reason: 'unconfirmed_write_fence',
    };
  }

  if (obj.basis === 'carried') {
    const fresh = readFreshInventoryState(body, currentEpoch, obj.item);
    if (!fresh.ok) {
      return {
        item: obj.item,
        target: obj.target,
        basis: obj.basis,
        confirmed: null,
        remaining: null,
        trips,
        consecutive_zero_progress_trips: zeroTrips,
        unverifiable: true,
        reason: fresh.reason,
      };
    }
    return {
      item: obj.item,
      target: obj.target,
      basis: obj.basis,
      confirmed: fresh.count,
      remaining: Math.max(0, obj.target - fresh.count),
      trips,
      consecutive_zero_progress_trips: zeroTrips,
    };
  }

  const confirmed = ledger ? ledger.collectedConfirmed : (plan.branchState?.confirmedCollected ?? 0);
  return {
    item: obj.item,
    target: obj.target,
    basis: obj.basis,
    confirmed,
    remaining: Math.max(0, obj.target - confirmed),
    deposited,
    trips,
    consecutive_zero_progress_trips: zeroTrips,
  };
}

export function evaluateTripLoopGuard(
  plan: PlanRecord,
  stepIndex: number,
  targetIndex: number,
  body: DaemonBodyPortLike,
  currentEpoch: number,
): TripLoopGuardResult {
  const isLoopEdge = targetIndex <= stepIndex;
  const ledger = plan.tripLedger;
  const limits = plan.limits;
  const startedMono = ledger?.startedMono ?? plan.branchState?.startedMono ?? performance.now();

  if (isLoopEdge && plan.objective) {
    const need = computeTripRemainingNeed(plan, body, currentEpoch);
    if (need && !need.unverifiable && need.remaining === 0) {
      plan.lastRemainingNeed = need;
      return {
        kind: 'done',
        reason: 'objective_reached',
        detail: { confirmed: need.confirmed, target: need.target, trips: need.trips ?? 0 },
      };
    }
  }

  if (ledger && ledger.consecutiveZeroProgressTrips >= ZERO_PROGRESS_TRIP_LIMIT) {
    return {
      kind: 'pause',
      reason: 'zero_progress_trips',
      requiresRevision: false,
      detail: {
        trips: ledger.tripsCompleted,
        consecutive_zero_progress_trips: ledger.consecutiveZeroProgressTrips,
      },
    };
  }

  if (limits?.max_duration_ms !== undefined && performance.now() - startedMono >= limits.max_duration_ms) {
    return {
      kind: 'pause',
      reason: 'loop_duration_limit_reached',
      requiresRevision: false,
      detail: {
        max_duration_ms: limits.max_duration_ms,
        trips: ledger?.tripsCompleted ?? 0,
      },
    };
  }

  if (isLoopEdge && limits?.max_trips !== undefined && ledger && ledger.tripsCompleted >= limits.max_trips) {
    return {
      kind: 'pause',
      reason: 'trip_limit_reached',
      requiresRevision: false,
      detail: {
        trips: ledger.tripsCompleted,
        limit: limits.max_trips,
      },
    };
  }

  if (isLoopEdge && limits?.max_iterations !== undefined) {
    const nextIter = (plan.branchState?.loopIterations ?? 0) + 1;
    if (nextIter >= limits.max_iterations) {
      return {
        kind: 'pause',
        reason: 'loop_limit_reached',
        requiresRevision: false,
        detail: {
          iterations: nextIter,
          limit: limits.max_iterations,
        },
      };
    }
  }

  return { kind: 'ok' };
}

export function buildPlanStatusSnapshot(
  plan: PlanRecord,
  body: DaemonBodyPortLike,
  currentEpoch: number,
): UnknownRecord {
  const { budget } = plan;
  const settled = plan.state === P.COMPLETED || plan.state === P.CANCELLED || plan.epoch !== currentEpoch;
  const remainingNeed = plan.objective
    ? ((settled && plan.lastRemainingNeed) || computeTripRemainingNeed(plan, body, currentEpoch))
    : null;
  const settledInterleave = plan.interleaveState?.settledSteps ?? null;
  const interleaveSummary = plan.interleaveState
    ? {
        ...(plan.interleaveState.activeStepId ? { active_step_id: plan.interleaveState.activeStepId } : {}),
        ...(plan.interleaveState.blockedStepId ? { blocked_step_id: plan.interleaveState.blockedStepId } : {}),
        ...(plan.interleaveState.activeWatchId ? { active_watch_id: plan.interleaveState.activeWatchId } : {}),
        settled_steps: Object.keys(plan.interleaveState.settledSteps),
        ...(Object.keys(plan.interleaveState.partialSteps).length ? { partial_steps: plan.interleaveState.partialSteps } : {}),
        ...(plan.interleaveState.lastDecision ? { last_decision: plan.interleaveState.lastDecision } : {}),
      }
    : null;
  return structuredClone({
    plan_id: plan.id,
    plan_rev: plan.rev,
    job_id: plan.jobId,
    state: plan.state,
    effects: plan.effects,
    current_step: plan.current,
    confirmed_outputs: Object.fromEntries(
      [...plan.outputs].map(([id, { fact, ...output }]: [string, PlanOutputEntry]) => [
        id,
        { ...output, ...(fact ? { [fact.key]: fact.value } : {}) },
      ]),
    ),
    remaining_tail: plan.steps
      .slice(plan.next)
      .filter((s) => !settledInterleave || !Object.hasOwn(settledInterleave, s.id))
      .map(({ refs, mode, checkpoint, ...step }: PlanStepRecord) => step),
    ...(plan.retry !== null && plan.retry !== undefined ? { retry_step: plan.steps[plan.retry]?.id ?? null } : {}),
    blocker: plan.blocker,
    ...(plan.branchState?.lastDecision ? { branch_decision: plan.branchState.lastDecision } : {}),
    ...(remainingNeed ? { remaining_need: remainingNeed } : {}),
    ...(plan.branchState ? { step_executions: { ...plan.branchState.stepCounts } } : {}),
    ...(interleaveSummary ? { interleave: interleaveSummary } : {}),
    ...(plan.reconciliation ? { reconciliation: plan.reconciliation } : {}),
    remaining_budget: {
      wall_ms: plan.deadlineMono == null ? budget.wallMs : Math.max(0, Math.floor(plan.deadlineMono - performance.now())),
      writes: budget.writeCalls - budget.usedWriteCalls,
      reads: budget.readCalls - budget.usedReadCalls,
    },
  });
}
