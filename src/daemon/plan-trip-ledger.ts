import {
  EFFECT_CERTAINTY as FX,
  classifyReceipt,
  isValidPoint,
  type PlanObjectiveSpec,
} from '../contracts/index.js';
import { resolveDoubleChestPartnerFromProps } from '../policy/index.js';
import { safeBodyDimension } from './body-accessors.js';
import {
  buildTransferReconciliationClue,
  confirmedContainerDelta,
  reconcilePlanPendingTransfer,
  type TransferEvidenceObservation,
} from './transfer-reconciliation.js';
import { observeInventorySnapshot } from './inventory-observation.js';
import type { UnresolvedWriteLedger } from './unresolved-writes.js';
import {
  asNumber,
  asRecord,
  asString,
  isRecord,
  type ActionReceipt,
  type DaemonBodyPortLike,
  type JobRecord,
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
  inventoryStale?: boolean;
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
  const obs = observeInventorySnapshot(body, currentEpoch);
  if (!obs.ok) return { ok: false, reason: obs.reason ?? 'inventory_stale' };
  const count = obs.exactCount(item);
  if (count === null) {
    return { ok: false, reason: obs.hasUnknownSlots ? 'inventory_unknown_slot' : 'inventory_unavailable' };
  }
  return { ok: true, count, freeSlots: obs.freeSlots };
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
      const candidatePos = receipt.containerPos ?? asRecord(args.aim)?.pos ?? args.pos;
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

  if (win?.isPlayerInventory === true && !receipt.containerPos) return;
  const from = asNumber(args.from);
  const to = asNumber(args.to);
  const fixedMove = args.action === 'move' && from !== undefined && to !== undefined &&
    invStart > 0 && Array.isArray(receipt.changedSlots);
  if (fixedMove && (from < invStart) === (to < invStart)) return;
  const netIntoContainer = confirmedContainerDelta(
    receipt, ledger.item, invStart,
    fixedMove ? Math.min(from, to) : null, fixedMove ? Math.max(from, to) : null,
  );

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
  const cell = body.worldSnapshot?.()?.readCell(targetPos) ?? null;
  const bodyRec = asRecord(body);
  const terrainObj = typeof bodyRec?.terrain === 'function' ? asRecord((bodyRec.terrain as () => unknown)()) : null;
  const tCell = typeof terrainObj?.at === 'function' ? asRecord((terrainObj.at as (p: Point3) => unknown)(targetPos)) : null;
  const driverRaw = asRecord(asRecord(body.driver)?.rawBlock && typeof asRecord(body.driver)?.rawBlock === 'function'
    ? (asRecord(body.driver)!.rawBlock as (p: Point3) => unknown)(targetPos)
    : null);
  const blockName = asString(cell?.block) ?? asString(tCell?.name) ?? asString(driverRaw?.name) ?? 'chest';
  const blockProps = asRecord(cell?.properties) ??
    asRecord(tCell?.properties) ??
    asRecord(typeof driverRaw?.getProperties === 'function' ? (driverRaw.getProperties as () => unknown)() : driverRaw?.properties);
  const partnerPos = resolveDoubleChestPartnerFromProps(blockName, blockProps, targetPos);
  const policyRec = asRecord(body.blockPolicy);
  const checkContainerAccess = typeof policyRec?.checkContainerAccess === 'function'
    ? (policyRec.checkContainerAccess as (req: UnknownRecord) => { allowed?: boolean; code?: string; reason?: string }).bind(body.blockPolicy)
    : null;
  const policyCheck = body.blockPolicy?.checkUse;
  if (checkContainerAccess || typeof policyCheck === 'function') {
    const baseReq = {
      worldProfile, ...(worldKey ? { worldKey } : {}), dimension, pos: targetPos, partnerPos, blockName,
    };
    const verdict = checkContainerAccess
      ? checkContainerAccess({ ...baseReq, purpose: 'dropoff' })
      : policyCheck!.call(body.blockPolicy, { ...baseReq, bufferRadius: 0, actionKind: 'container' });
    if (verdict && !verdict.allowed) {
      return {
        ok: false, reason: 'dropoff_unauthorized', requiresRevision: true,
        detail: {
          dropoff_pos: targetPos,
          ...(partnerPos ? { partner_pos: partnerPos } : {}),
          ...(verdict.code ? { policy_code: verdict.code } : {}),
          ...(verdict.reason ? { policy_reason: verdict.reason } : {}),
        },
      };
    }
  }
  if (cell && cell.state === 'known' && (!cell.block || !isStorageContainerBlock(cell.block))) {
    return { ok: false, reason: 'dropoff_missing', requiresRevision: true, detail: { dropoff_pos: targetPos, block: cell.block ?? null } };
  }
  return { ok: true };
}

export function wrapPlanDispatch(plan: PlanRecord, dispatch: unknown, getBody: () => DaemonBodyPortLike): unknown {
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
  if (tripOutcome?.inventoryStale) {
    const need = tripOutcome.remainingNeed;
    return {
      reason: 'inventory_stale',
      requires_revision: false,
      retryable: true,
      ...(need ? { completed: need.confirmed, trips: need.trips, remaining_need: need } : {}),
    };
  }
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
  worldKey?: string | null;
}): UnknownRecord {
  const { plan, job, step, invocation, result, body, currentEpoch, unresolved, effects, reason, requiresRevision, stall, worldKey } = opts;
  const isUnknown = unresolved || effects === FX.UNKNOWN;
  const shouldBuildReconciliation = isUnknown && (!plan.reconciliation || Boolean(job?.hasLocalUnknownWrite));
  const reconciliation = shouldBuildReconciliation
    ? buildTransferReconciliationClue({ job, plan, step, invocation, result, body, reason })
    : (plan.reconciliation ?? null);
  if (reconciliation && shouldBuildReconciliation) plan.reconciliation = reconciliation;
  const remainingNeed = isUnknown
    ? recordUnconfirmedTripFence(plan, step, invocation, body, currentEpoch, {
        job,
        reconciliation,
        worldKey: worldKey ?? job?.worldKey ?? plan.worldKey ?? null,
      })
    : computeTripRemainingNeed(plan, body, currentEpoch, effects);
  if (plan.objective) plan.lastRemainingNeed = remainingNeed;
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
  meta?: {
    job?: JobRecord | null;
    reconciliation?: UnknownRecord | null;
    worldKey?: string | null;
  },
): PlanRemainingNeed | null {
  const ledger = ensureTripLedger(plan, body, currentEpoch);
  if (ledger && !ledger.pendingReconcile) {
    const rec = asRecord(meta?.reconciliation);
    const cluePos = isValidPoint(rec?.container_pos) ? floorPoint(rec.container_pos) : null;
    const stepPos = resolveStepTargetContainer(ledger, step, invocation);
    const expectedCount = asNumber(rec?.expected_count) ?? null;
    const win = asRecord(body.inspectWindow?.());
    ledger.pendingReconcile = {
      opId: asString(rec?.op_id) ?? null,
      jobId: meta?.job?.id ?? plan.jobId ?? asString(rec?.job_id) ?? null,
      planRev: plan.rev,
      stepId: step.id,
      invBefore: ledger.stepInvBefore,
      depositedBefore: ledger.depositedConfirmed,
      collectedBefore: ledger.collectedConfirmed,
      wasDeposit: isDepositLikeStep(ledger, step, invocation),
      expectedCount,
      containerPos: cluePos ?? stepPos ?? ledger.dropoffPos,
      sourceSlot: asNumber(rec?.source_slot) ?? null,
      targetSlot: asNumber(rec?.target_slot) ?? null,
      dimension: asString(rec?.dimension) ?? safeBodyDimension(body) ?? plan.dimension ?? 'overworld',
      worldKey: meta?.worldKey ?? meta?.job?.worldKey ?? plan.worldKey ?? null,
      windowGeneration:
        asNumber(rec?.window_generation) ??
        (win && win.isPlayerInventory !== true ? asNumber(win.windowGeneration) : undefined) ??
        null,
      epoch: currentEpoch,
      at: typeof rec?.at === 'number' ? rec.at : Date.now(),
    };
  }
  plan.effects = FX.UNKNOWN;
  const need = computeTripRemainingNeed(plan, body, currentEpoch, FX.UNKNOWN);
  plan.lastRemainingNeed = need;
  return need;
}

export interface ReconcileResumeOptions {
  worldKey?: string | null;
  unresolvedWrites?: UnresolvedWriteLedger | null;
  observation?: Partial<TransferEvidenceObservation> | null;
}

export function reconcilePendingUnknownOnResume(
  plan: PlanRecord,
  body: DaemonBodyPortLike,
  currentEpoch: number,
  hasWriteFence: boolean,
  opts: ReconcileResumeOptions = {},
): boolean {
  if (hasWriteFence) return false;
  const ledger = plan.tripLedger;
  const pending = ledger?.pendingReconcile;
  const curDim = safeBodyDimension(body) ?? plan.dimension ?? 'overworld';
  const curWorldKey = opts.worldKey ?? plan.worldKey ?? pending?.worldKey ?? 'local';
  const settled = opts.unresolvedWrites?.settleWindowTransfers(plan.id, curWorldKey, curDim, currentEpoch) ?? [];
  const credit = (deposit: boolean, amount: number, pos: Point3 | null) => {
    if (!ledger) return;
    if (deposit) {
      if (!ledger.dropoffPos || samePoint(pos, ledger.dropoffPos)) ledger.depositedConfirmed += amount;
    } else {
      ledger.withdrawnConfirmed += amount;
      if (!ledger.dropoffPos || samePoint(pos, ledger.dropoffPos)) {
        ledger.depositedConfirmed = Math.max(0, ledger.depositedConfirmed - amount);
      }
    }
  };
  for (const { transfer, opId, confirmedDelta, resolved } of settled) {
    if (ledger && transfer.item === ledger.item) credit(transfer.deposit, confirmedDelta, transfer.pos);
    if (ledger && pending?.opId === opId && resolved) ledger.pendingReconcile = null;
  }

  if (!settled.length) {
    if (!ledger || !pending) return false;
    const fresh = readFreshInventoryState(body, currentEpoch, ledger.item);
    const sourceInvAfter = opts.observation?.sourceInvAfter !== undefined
      ? opts.observation.sourceInvAfter : (fresh.ok ? fresh.count : null);
    const outcome = reconcilePlanPendingTransfer({
      plan, body, currentEpoch, hasWriteFence, curDim, curWorldKey, sourceInvAfter,
      unresolvedWrites: opts.unresolvedWrites, observation: opts.observation,
    });
    if (outcome.kind !== 'matched') return false;
    credit(pending.wasDeposit, outcome.confirmedDelta, pending.containerPos ?? null);
    if (sourceInvAfter !== null) pending.invBefore = sourceInvAfter;
    if (outcome.targetItemCount !== null) pending.containerBeforeCount = outcome.targetItemCount;
    if (outcome.resolved) ledger.pendingReconcile = null;
  }

  if (ledger) {
    const fresh = readFreshInventoryState(body, currentEpoch, ledger.item);
    if (fresh.ok) ledger.lastObservedInventory = fresh.count;
    if (!ledger.pendingReconcile) ledger.consecutiveZeroProgressTrips = 0;
  }
  const stillHasUnresolved = Boolean(opts.unresolvedWrites?.hasUnresolvedForPlan(plan.id));
  if (stillHasUnresolved || ledger?.pendingReconcile) {
    plan.effects = FX.UNKNOWN;
    plan.reconciliation = opts.unresolvedWrites?.listClues(curWorldKey).find((c) => asString(c.plan_id) === plan.id) ?? null;
    plan.lastRemainingNeed = computeTripRemainingNeed(plan, body, currentEpoch, FX.UNKNOWN);
    return false;
  }
  plan.effects = FX.CONFIRMED;
  plan.reconciliation = null;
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

  const depositedTotal = ledger.stepContainerDeposited;
  const depositedToDropoff = ledger.stepContainerDepositedToDropoff;
  let withdrawnTotal = ledger.stepContainerWithdrawn;

  if (withdrawnTotal === 0 && stepRole === 'withdraw') {
    const reported = reportedWithdrawn > 0 ? reportedWithdrawn : extractReportedAmount(retObj, ledger.item, ['confirmed']);
    withdrawnTotal = invDelta !== null && invDelta > 0 ? Math.min(reported, Math.max(0, invDelta)) : 0;
  }

  ledger.depositedConfirmed = Math.max(0, ledger.depositedConfirmed + depositedToDropoff - withdrawnTotal);
  ledger.withdrawnConfirmed += withdrawnTotal;

  if (ledger.stepUsedBodyWrite && (ledger.stepInvBefore === null || invAfter === null)) {
    const baseNeed = computeTripRemainingNeed(plan, body, currentEpoch);
    const staleNeed: PlanRemainingNeed | null = baseNeed
      ? { ...baseNeed, confirmed: null, remaining: null, unverifiable: true, reason: freshAfter.ok ? 'inventory_stale' : freshAfter.reason }
      : null;
    plan.lastRemainingNeed = staleNeed;
    return { remainingNeed: staleNeed, objectiveReached: false, zeroProgressEscalation: false, inventoryStale: true };
  }

  let stepNetGathered = 0;
  if (invDelta !== null) {
    const conserved = invDelta + depositedToDropoff - withdrawnTotal;
    if (conserved > 0) {
      stepNetGathered = conserved;
    }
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
