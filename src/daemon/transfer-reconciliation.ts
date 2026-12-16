import { EFFECT_CERTAINTY as FX, ERROR_CODES as E, classifyReceipt, isValidPoint } from '../contracts/index.js';
import { hasUnconfirmedEvidence } from '../runner/index.js';
import { safeBodyDimension } from './body-accessors.js';
import type { DaemonExecutionState } from './daemon-host.js';
import { SMELT_PHASES, type SmeltWatchManager } from './smelt-watch.js';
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
  type PlanStepRecord,
  type Point3,
  type UnknownRecord,
} from './types.js';

export interface TransferReconciliationClue extends UnknownRecord {
  operation: string;
  op_id?: string | null;
  job_id?: string | null;
  plan_id?: string | null;
  step_id?: string | null;
  item: string | null;
  container_pos: Point3 | null;
  dimension: string | null;
  expected_count?: number | null;
  source_slot?: number | null;
  target_slot?: number | null;
  window_generation?: number | null;
  missing_evidence: string[];
  reason: string;
  dispatch?: string | null;
  unconfirmed?: unknown[];
  at: number;
}

export interface TargetContainerObservation {
  pos?: Point3 | null;
  partnerPos?: Point3 | null;
  positions?: ReadonlyArray<{ dimension?: string | null; pos: Point3 }>;
  dimension?: string | null;
  epoch?: number | null;
  windowGeneration?: number | null;
  stale?: boolean;
  cursorUnknown?: boolean;
  isPlayerInventory?: boolean;
  serverConfirmed?: boolean;
  updatedAt?: number | null;
  itemCount?: number | null;
  beforeItemCount?: number | null;
  inboundDelta?: number | null;
  changedSlots?: ReadonlyArray<UnknownRecord>;
  inventoryStart?: number | null;
  containerDelta?: UnknownRecord | null;
  evidenceKey?: string | null;
}

export interface TransferEvidenceExpected {
  opId?: string | null;
  worldKey: string;
  dimension: string;
  epoch: number;
  windowGeneration?: number | null;
  wasDeposit: boolean;
  item: string | null;
  containerPos: Point3 | null;
  sourceSlot?: number | null;
  targetSlot?: number | null;
  invBefore: number | null;
  containerBeforeCount?: number | null;
  expectedCount?: number | null;
  confirmedCount?: number;
  remainingCount?: number | null;
  consumedEvidenceKeys?: readonly string[];
  at?: number;
}

export interface TransferEvidenceObservation {
  worldKey: string;
  dimension: string;
  epoch: number;
  windowGeneration?: number | null;
  hasWriteFence: boolean;
  cursorUnknown?: boolean;
  sourceInvAfter: number | null;
  targetContainer?: TargetContainerObservation | null;
}

export interface TransferEvidenceEvalResult {
  matched: boolean;
  confirmedDelta: number;
  remainingCount: number | null;
  resolved: boolean;
  evidenceKey: string | null;
  duplicateEvidence?: boolean;
  reason: string;
}

function floorPoint(raw: unknown): Point3 | null {
  if (!isValidPoint(raw)) return null;
  return { x: Math.floor(raw.x), y: Math.floor(raw.y), z: Math.floor(raw.z) };
}

function samePoint(a: Point3 | null | undefined, b: Point3 | null | undefined): boolean {
  if (!a || !b) return false;
  return Math.floor(a.x) === Math.floor(b.x) && Math.floor(a.y) === Math.floor(b.y) && Math.floor(a.z) === Math.floor(b.z);
}

function stripPrefix(name: unknown): string | null {
  if (typeof name !== 'string') return null;
  const clean = name.trim().replace(/^minecraft:/, '');
  return clean || null;
}

function extractItemFromParams(params: UnknownRecord | null): string | null {
  if (!params) return null;
  const direct = stripPrefix(params.item ?? params.output ?? params.input);
  if (direct) return direct;
  if (Array.isArray(params.items) && params.items.length > 0) {
    const first = params.items[0];
    if (typeof first === 'string') return stripPrefix(first);
    if (isRecord(first)) return stripPrefix(first.item);
  }
  return null;
}

function extractPosFromParams(params: UnknownRecord | null): Point3 | null {
  if (!params) return null;
  const direct = floorPoint(params.chestPos ?? params.stationPos ?? params.furnacePos ?? params.containerPos ?? params.pos ?? params.chest);
  if (direct) return direct;
  const cats = asRecord(params.categories);
  if (cats) {
    for (const rawRoute of Object.values(cats)) {
      const routeRec = asRecord(rawRoute);
      const pos = floorPoint(routeRec?.pos ?? rawRoute);
      if (pos) return pos;
    }
  }
  return null;
}

function normalizeMissingEvidence(raw: unknown, fallbackReason: string): string[] {
  const out: string[] = [];
  const push = (val: unknown) => {
    if (typeof val === 'string' && val.trim() && !out.includes(val.trim())) {
      out.push(val.trim());
    }
  };
  if (Array.isArray(raw)) {
    for (const entry of raw) push(entry);
  } else if (typeof raw === 'string') {
    push(raw);
  }
  if (out.length === 0) push(fallbackReason || 'unconfirmed_effect');
  return out;
}

function matchesTargetContainerPos(target: TargetContainerObservation, expectedPos: Point3, expectedDim: string): boolean {
  if (samePoint(target.pos, expectedPos) || samePoint(target.partnerPos, expectedPos)) return true;
  if (Array.isArray(target.positions)) {
    return target.positions.some(
      (entry) => samePoint(entry?.pos, expectedPos) && (!entry?.dimension || entry.dimension === expectedDim),
    );
  }
  return false;
}

/** Only a change on the container side is a deposit/withdrawal. A player
 * slot to cursor click changes neither, even when the click itself succeeded. */
export function confirmedContainerDelta(
  receipt: UnknownRecord, item: string, inventoryStart: number, containerSlot?: number | null,
  playerSlot?: number | null,
): number | null {
  if (!Array.isArray(receipt.changedSlots) || receipt.changedSlots.length === 0) {
    const map = asRecord(receipt.containerDelta) ?? asRecord(receipt.deltaByItem);
    return containerSlot == null ? asNumber(map?.[item] ?? map?.['minecraft:' + item]) ?? null : null;
  }
  if (!(inventoryStart > 0)) return null;
  const count = (raw: unknown) => {
    const slot = asRecord(raw);
    return stripPrefix(slot?.name) === item ? asNumber(slot?.count) ?? 0 : 0;
  };
  let net = 0, playerNet = 0;
  for (const raw of receipt.changedSlots) {
    const diff = asRecord(raw);
    const slot = asNumber(diff?.slot);
    if (slot === undefined || slot < 0) continue;
    const delta = count(diff?.after) - count(diff?.before);
    if (slot < inventoryStart && (containerSlot == null || slot === containerSlot)) net += delta;
    if (slot === playerSlot) playerNet += delta;
  }
  if (playerSlot != null && playerNet !== -net) return null;
  return net || null;
}

/**
 * Pure, side-effect-free matcher evaluating whether server-confirmed source + target-container
 * evidence proves full or partial completion of an unresolved transfer operation.
 */
export function evaluateTransferReconciliationEvidence(
  expected: TransferEvidenceExpected,
  observation: TransferEvidenceObservation,
): TransferEvidenceEvalResult {
  const confirmedAlready = expected.confirmedCount ?? 0;
  const remainingBefore =
    expected.remainingCount !== undefined && expected.remainingCount !== null
      ? expected.remainingCount
      : expected.expectedCount != null
        ? Math.max(0, expected.expectedCount - confirmedAlready)
        : null;
  const fail = (reason: string, duplicateEvidence = false): TransferEvidenceEvalResult => ({
    matched: false,
    confirmedDelta: 0,
    remainingCount: remainingBefore,
    resolved: false,
    evidenceKey: null,
    ...(duplicateEvidence ? { duplicateEvidence: true } : {}),
    reason,
  });

  if (observation.hasWriteFence || observation.cursorUnknown || observation.targetContainer?.cursorUnknown) {
    return fail('active_write_fence');
  }
  if (
    observation.worldKey !== expected.worldKey ||
    observation.dimension !== expected.dimension ||
    observation.epoch !== expected.epoch
  ) {
    return fail('scope_mismatch');
  }
  if (!expected.item || !expected.containerPos || expected.invBefore === null || observation.sourceInvAfter === null) {
    return fail('missing_source_evidence');
  }

  const sourceDelta = expected.wasDeposit
    ? expected.invBefore - observation.sourceInvAfter
    : observation.sourceInvAfter - expected.invBefore;
  if (!(sourceDelta > 0)) {
    return fail('no_matching_source_change');
  }

  const target = observation.targetContainer;
  if (!target || target.serverConfirmed === false || target.stale === true || target.isPlayerInventory === true) {
    return fail('missing_target_container_confirmation');
  }
  if (!matchesTargetContainerPos(target, expected.containerPos, expected.dimension)) {
    return fail('container_pos_mismatch');
  }
  if (target.dimension && target.dimension !== expected.dimension) {
    return fail('dimension_mismatch');
  }
  if (target.epoch != null && target.epoch !== expected.epoch) {
    return fail('epoch_mismatch');
  }
  if (expected.windowGeneration != null && (target.windowGeneration == null || target.windowGeneration !== expected.windowGeneration)) {
    return fail('window_generation_mismatch');
  }
  if (target.updatedAt != null && expected.at != null && target.updatedAt < expected.at) {
    return fail('stale_container_snapshot');
  }

  if (remainingBefore === null) return fail('missing_expected_count');
  let targetDelta: number | null = null;
  if (Array.isArray(target.changedSlots) && target.changedSlots.length > 0) {
    const slotNet = confirmedContainerDelta(
      { changedSlots: target.changedSlots }, expected.item, target.inventoryStart ?? 0, expected.targetSlot,
      expected.wasDeposit ? expected.sourceSlot : null,
    );
    if (slotNet !== null) targetDelta = expected.wasDeposit ? slotNet : -slotNet;
  } else if (expected.targetSlot == null && target.serverConfirmed === true && typeof target.inboundDelta === 'number') {
    targetDelta = target.inboundDelta;
  } else if (expected.targetSlot == null && target.serverConfirmed === true && target.containerDelta) {
    const net = confirmedContainerDelta({ containerDelta: target.containerDelta }, expected.item, 0);
    if (net !== null) targetDelta = expected.wasDeposit ? net : -net;
  } else if (typeof target.itemCount === 'number' && Number.isFinite(target.itemCount)) {
    const beforeCount = target.beforeItemCount ?? expected.containerBeforeCount;
    if (typeof beforeCount !== 'number' || !Number.isFinite(beforeCount)) {
      return fail('missing_container_baseline');
    }
    targetDelta = expected.wasDeposit ? target.itemCount - beforeCount : beforeCount - target.itemCount;
  }

  if (targetDelta === null || !(targetDelta > 0)) {
    return fail('no_target_inbound_confirmation');
  }

  const candidateDelta = Math.min(sourceDelta, targetDelta, remainingBefore ?? Infinity);
  if (!(candidateDelta > 0)) {
    return fail('zero_confirmed_delta');
  }

  const posKey = floorPoint(expected.containerPos)!;
  const evidenceKey =
    asString(target.evidenceKey) ??
    JSON.stringify([
      expected.worldKey,
      expected.dimension,
      expected.epoch,
      posKey.x,
      posKey.y,
      posKey.z,
      expected.item,
      target.windowGeneration ?? null,
      target.updatedAt ?? null,
      targetDelta,
      observation.sourceInvAfter,
    ]);

  if (expected.consumedEvidenceKeys?.includes(evidenceKey)) {
    return fail('duplicate_evidence', true);
  }

  const nextRemaining = Math.max(0, remainingBefore - candidateDelta);
  const resolved = nextRemaining === 0;
  return {
    matched: true,
    confirmedDelta: candidateDelta,
    remainingCount: nextRemaining,
    resolved,
    evidenceKey,
    reason: resolved ? 'confirmed' : 'partial_confirmation',
  };
}

export interface ReconcileLedgerPendingInput {
  plan: PlanRecord;
  body: DaemonBodyPortLike;
  currentEpoch: number;
  hasWriteFence: boolean;
  curDim: string;
  curWorldKey: string;
  sourceInvAfter: number | null;
  unresolvedWrites?: UnresolvedWriteLedger | null;
  observation?: Partial<TransferEvidenceObservation> | null;
}

export function reconcilePlanPendingTransfer(input: ReconcileLedgerPendingInput):
  | { kind: 'no_match' }
  | { kind: 'matched'; confirmedDelta: number; remainingCount: number | null; resolved: boolean; targetItemCount: number | null } {
  const { plan, body, currentEpoch, hasWriteFence, curDim, curWorldKey, sourceInvAfter, unresolvedWrites, observation } = input;
  const ledger = plan.tripLedger;
  const pending = ledger?.pendingReconcile;
  if (!ledger || !pending || hasWriteFence) return { kind: 'no_match' };
  if (pending.epoch !== undefined && pending.epoch !== currentEpoch) return { kind: 'no_match' };
  if (pending.invBefore === null) return { kind: 'no_match' };

  const unresolvedRec = pending.opId ? unresolvedWrites?.getOperation(pending.opId) : undefined;
  // A packet-backed operation must never fall back to a later inventory snapshot.
  if (!unresolvedWrites || !unresolvedRec || unresolvedRec.transfer || unresolvedRec.status !== 'unresolved' ||
      unresolvedRec.planId !== plan.id || unresolvedRec.worldKey !== curWorldKey || unresolvedRec.epoch !== currentEpoch ||
      (unresolvedRec.item && unresolvedRec.item !== ledger.item)) return { kind: 'no_match' };
  const targetPos = unresolvedRec.containerPos ?? pending.containerPos ?? ledger.dropoffPos ?? null;
  const { sourceSlot, targetSlot } = unresolvedRec;
  const targetContainer =
    observation?.targetContainer !== undefined
      ? observation.targetContainer
      : collectTargetContainerObservation({
          body,
          dimension: curDim,
          containerPos: targetPos,
          item: ledger.item,
          currentEpoch,
          targetSlot,
        });
  const evalRes = evaluateTransferReconciliationEvidence(
    {
      opId: unresolvedRec.opId,
      worldKey: pending.worldKey ?? plan.worldKey ?? curWorldKey,
      dimension: pending.dimension ?? plan.dimension ?? curDim,
      epoch: pending.epoch ?? plan.epoch,
      windowGeneration: unresolvedRec?.windowGeneration ?? pending.windowGeneration ?? null,
      wasDeposit: pending.wasDeposit,
      item: ledger.item,
      containerPos: targetPos,
      sourceSlot,
      targetSlot,
      invBefore: pending.invBefore,
      containerBeforeCount: pending.containerBeforeCount ?? null,
      expectedCount: unresolvedRec.expectedCount,
      confirmedCount: unresolvedRec.confirmedCount,
      remainingCount: unresolvedRec.remainingCount,
      consumedEvidenceKeys: unresolvedRec.consumedEvidenceKeys,
      at: pending.at,
    },
    {
      worldKey: curWorldKey,
      dimension: curDim,
      epoch: currentEpoch,
      hasWriteFence,
      cursorUnknown: Boolean(observation?.cursorUnknown ?? asRecord(body.inspectWindow?.())?.cursorUnknown),
      sourceInvAfter,
      targetContainer,
    },
  );
  if (!evalRes.matched) return { kind: 'no_match' };
  const applied = unresolvedWrites.applyEvidenceConfirmation(unresolvedRec.opId, evalRes.confirmedDelta, evalRes.evidenceKey ?? '');
  if (!applied) return { kind: 'no_match' };
  return {
    kind: 'matched',
    ...applied,
    targetItemCount: typeof targetContainer?.itemCount === 'number' ? targetContainer.itemCount : null,
  };
}

function collectTargetContainerObservation(opts: {
  body: DaemonBodyPortLike;
  dimension: string;
  containerPos: Point3 | null;
  item: string;
  currentEpoch: number;
  targetSlot?: number | null;
}): TargetContainerObservation | null {
  const { body, dimension, containerPos, item, currentEpoch, targetSlot } = opts;
  if (!containerPos) return null;
  const win = asRecord(body.inspectWindow?.());
  if (
    win &&
    win.isPlayerInventory !== true &&
    win.inventoryStateStale !== true &&
    win.stale !== true &&
    win.cursorUnknown !== true &&
    (typeof win.epoch !== 'number' || win.epoch === currentEpoch)
  ) {
    const winPos = isValidPoint(win.pos) ? win.pos : isValidPoint(win.containerPos) ? win.containerPos : null;
    const partnerPos = isValidPoint(win.partnerPos) ? win.partnerPos : null;
    if (samePoint(winPos, containerPos) || samePoint(partnerPos, containerPos)) {
      let itemCount: number | null = null;
      if (Array.isArray(win.containerSlots)) {
        itemCount = 0;
        for (const rawSlot of win.containerSlots) {
          const slot = asRecord(rawSlot);
          if (targetSlot != null && asNumber(slot?.slot) !== targetSlot) continue;
          if (stripPrefix(slot?.name) === item) itemCount += asNumber(slot?.count) ?? 0;
        }
      } else if (targetSlot == null && isRecord(win.items)) {
        const direct = asNumber(win.items[item]);
        if (direct !== undefined) itemCount = direct;
      }
      return {
        pos: winPos,
        partnerPos,
        dimension: asString(win.dimension) ?? dimension,
        epoch: asNumber(win.epoch) ?? currentEpoch,
        windowGeneration: asNumber(win.windowGeneration) ?? null,
        stale: Boolean(win.stale || win.inventoryStateStale),
        cursorUnknown: Boolean(win.cursorUnknown),
        isPlayerInventory: false,
        serverConfirmed: win.serverConfirmed === true ||
          (win.serverConfirmed !== false && typeof win.beforeItemCount === 'number' && typeof win.updatedAt === 'number'),
        updatedAt: asNumber(win.updatedAt) ?? null,
        itemCount,
        beforeItemCount: asNumber(win.beforeItemCount) ?? null,
        inboundDelta: asNumber(win.inboundDelta) ?? null,
        changedSlots: Array.isArray(win.changedSlots) ? (win.changedSlots as UnknownRecord[]) : undefined,
        inventoryStart: asNumber(win.inventoryStart) ?? null,
        containerDelta: asRecord(win.containerDelta) ?? asRecord(win.deltaByItem) ?? null,
        evidenceKey: asString(win.evidenceKey) ?? null,
      };
    }
  }
  return null;
}

/**
 * Captures transfer/container unknown-effect evidence directly at the ActionArbiter
 * capability dispatch seam so reconciliation clues survive even if a script wrapper
 * omits containerPos/item/missingEvidence from its returned summary.
 */
export function captureUnknownTransferEvidence(
  job: JobRecord,
  cap: string,
  args: UnknownRecord,
  resOrDetails: unknown,
  body: DaemonBodyPortLike | null | undefined,
  errCode?: string | null,
  extra?: {
    opId?: string | null;
    expectedCount?: number | null;
    item?: string | null;
    sourceSlot?: number | null;
    targetSlot?: number | null;
    windowGeneration?: number | null;
  },
): void {
  const isWindowOp = cap === 'mc.window' || (cap === 'mc.use' && Boolean(asRecord(args.want)?.window));
  if (!isWindowOp) return;
  const rec = asRecord(resOrDetails);
  if (rec?.wholeCallNotSent === true || rec?.dispatch === 'notSent') return;
  const isUnknown =
    errCode === E.UNCONFIRMED_EFFECT ||
    rec?.effects === FX.UNKNOWN ||
    (rec != null && (classifyReceipt(rec).isUnknown || hasUnconfirmedEvidence(rec)));
  if (!isUnknown) return;

  const win = asRecord(body?.inspectWindow?.());
  const reason = asString(rec?.reason) ?? asString(errCode) ?? 'unconfirmed_effect';
  const item =
    stripPrefix(rec?.item) ??
    stripPrefix(args.item) ??
    stripPrefix(extra?.item) ??
    stripPrefix(asRecord(win?.cursor)?.name) ??
    null;
  const containerPos = floorPoint(rec?.containerPos ?? rec?.stationPos ?? args.pos ?? win?.pos);
  const dimension = asString(rec?.dimension) ?? safeBodyDimension(body) ?? 'overworld';
  const missingEvidence = normalizeMissingEvidence(rec?.missingEvidence ?? rec?.missing_evidence, reason);
  const dispatch = asString(rec?.dispatch) ?? 'inDoubt';
  const unconfirmed = Array.isArray(rec?.unconfirmed) ? structuredClone(rec.unconfirmed) : undefined;
  const expectedCount = asNumber(args.count) ?? asNumber(rec?.count) ?? asNumber(extra?.expectedCount) ?? null;
  const opId = asString(extra?.opId);
  const sourceSlot = asNumber(extra?.sourceSlot) ?? asNumber(rec?.sourceSlot) ?? asNumber(rec?.source_slot) ?? null;
  const targetSlot = asNumber(extra?.targetSlot) ?? asNumber(rec?.targetSlot) ?? asNumber(rec?.target_slot) ?? null;
  const windowGeneration =
    asNumber(extra?.windowGeneration) ??
    (win && win.isPlayerInventory !== true ? asNumber(win.windowGeneration) : undefined) ??
    null;

  const clue: TransferReconciliationClue = {
    operation: cap === 'mc.window' ? `mc.window:${asString(args.action) ?? 'transfer'}` : 'mc.use:window',
    ...(opId ? { op_id: opId } : {}),
    job_id: job.id,
    ...(job.plan ? { plan_id: job.plan.id, step_id: job.plan.current } : {}),
    item,
    container_pos: containerPos,
    dimension,
    ...(expectedCount !== null && expectedCount > 0 ? { expected_count: Math.floor(expectedCount) } : {}),
    ...(sourceSlot !== null ? { source_slot: sourceSlot } : {}),
    ...(targetSlot !== null ? { target_slot: targetSlot } : {}),
    ...(windowGeneration !== null ? { window_generation: windowGeneration } : {}),
    missing_evidence: missingEvidence,
    reason,
    dispatch,
    ...(unconfirmed ? { unconfirmed } : {}),
    at: Date.now(),
  };
  job.lastUnknownTransfer = clue;
}

/**
 * Synthesizes a structured reconciliation clue for an FX.UNKNOWN transfer or plan step
 * by combining direct capability evidence, receipt returned/body_progress payloads,
 * and invocation target metadata.
 */
export function buildTransferReconciliationClue(opts: {
  job?: JobRecord | null;
  plan?: PlanRecord | null;
  step?: PlanStepRecord | null;
  invocation?: UnknownRecord | null;
  result?: ActionReceipt | null;
  body?: DaemonBodyPortLike | null;
  reason?: string;
}): TransferReconciliationClue | null {
  const { job, plan, step, invocation, result, body } = opts;
  const captured = asRecord(job?.lastUnknownTransfer);
  const ret = asRecord(result?.returned);
  const retRec = asRecord(ret?.reconciliation);
  const bp = asRecord(result?.body_progress);
  const params = asRecord(invocation?.params);
  const playbook = asString(invocation?.playbook) ?? asString(ret?.playbook);

  const isTransferLike = Boolean(
    captured ||
      retRec ||
      playbook === 'transfer' ||
      (playbook === 'produce' && params?.method === 'smelt') ||
      ret?.containerPos ||
      ret?.stationPos ||
      bp?.containerPos,
  );
  if (!isTransferLike) return null;

  const reason =
    asString(captured?.reason) ??
    asString(retRec?.reason) ??
    asString(ret?.reason) ??
    asString(bp?.reason) ??
    opts.reason ??
    'unconfirmed_effect';
  const item =
    stripPrefix(captured?.item) ??
    stripPrefix(retRec?.item) ??
    stripPrefix(ret?.item) ??
    stripPrefix(bp?.item) ??
    extractItemFromParams(params);
  const containerPos =
    floorPoint(captured?.container_pos) ??
    floorPoint(retRec?.container_pos ?? retRec?.containerPos ?? retRec?.stationPos) ??
    floorPoint(ret?.containerPos ?? ret?.stationPos ?? bp?.containerPos) ??
    extractPosFromParams(params);
  const dimension =
    asString(captured?.dimension) ??
    asString(retRec?.dimension) ??
    asString(ret?.dimension) ??
    safeBodyDimension(body) ??
    'overworld';
  const expectedCount =
    asNumber(captured?.expected_count) ??
    asNumber(retRec?.expected_count) ??
    asNumber(params?.count) ??
    null;
  const missingEvidence = normalizeMissingEvidence(
    captured?.missing_evidence ??
      retRec?.missing_evidence ??
      retRec?.missingEvidence ??
      ret?.missingEvidence ??
      ret?.missing_evidence ??
      bp?.missingEvidence ??
      bp?.missing_evidence,
    reason,
  );
  const dispatch = asString(captured?.dispatch) ?? asString(ret?.dispatch) ?? asString(result?.dispatch) ?? 'inDoubt';
  const unconfirmed =
    (Array.isArray(captured?.unconfirmed) ? captured.unconfirmed : null) ??
    (Array.isArray(ret?.unconfirmed) ? ret.unconfirmed : null) ??
    (Array.isArray(bp?.unconfirmed) ? bp.unconfirmed : null) ??
    undefined;

  const opId = asString(captured?.op_id) ?? asString(retRec?.op_id);
  const sourceSlot = asNumber(captured?.source_slot) ?? asNumber(retRec?.source_slot ?? retRec?.sourceSlot) ?? null;
  const targetSlot = asNumber(captured?.target_slot) ?? asNumber(retRec?.target_slot ?? retRec?.targetSlot) ?? null;
  const windowGeneration =
    asNumber(captured?.window_generation) ?? asNumber(retRec?.window_generation ?? retRec?.windowGeneration) ?? null;
  return {
    operation:
      asString(captured?.operation) ??
      asString(retRec?.operation) ??
      (playbook ? `${playbook}:${asString(params?.mode) ?? asString(params?.method) ?? 'write'}` : 'transfer'),
    ...(opId ? { op_id: opId } : {}),
    ...(job?.id ? { job_id: job.id } : {}),
    ...(plan?.id ? { plan_id: plan.id } : {}),
    ...(step?.id ?? plan?.current ? { step_id: step?.id ?? plan?.current } : {}),
    item,
    container_pos: containerPos,
    dimension,
    ...(expectedCount !== null && expectedCount > 0 ? { expected_count: Math.floor(expectedCount) } : {}),
    ...(sourceSlot !== null ? { source_slot: sourceSlot } : {}),
    ...(targetSlot !== null ? { target_slot: targetSlot } : {}),
    ...(windowGeneration !== null ? { window_generation: windowGeneration } : {}),
    missing_evidence: missingEvidence,
    reason,
    dispatch,
    ...(unconfirmed ? { unconfirmed: structuredClone(unconfirmed) } : {}),
    at: typeof captured?.at === 'number' ? captured.at : Date.now(),
  };
}

/**
 * Aggregates unresolved FX.UNKNOWN transfer and smelt reconciliation clues for `status()`
 * strictly scoped to `worldKey` and treating `UnresolvedWriteLedger` as the authoritative
 * source for resolved vs unresolved write status.
 */
export function collectPendingReconciliations(
  execState: DaemonExecutionState,
  smeltWatch: SmeltWatchManager | null | undefined,
  worldKey: string,
  unresolvedWrites?: UnresolvedWriteLedger | null,
): UnknownRecord[] {
  const out: UnknownRecord[] = [];
  const seenJobIds = new Set<string>();
  const seenPlanIds = new Set<string>();

  if (unresolvedWrites) {
    for (const clue of unresolvedWrites.listClues(worldKey)) {
      const clueJobId = asString(clue.job_id);
      const cluePlanId = asString(clue.plan_id);
      if (clueJobId) seenJobIds.add(clueJobId);
      if (cluePlanId) seenPlanIds.add(cluePlanId);
      out.push(clue);
    }
  }

  for (const plan of execState.plans.values()) {
    if (plan.worldKey && plan.worldKey !== worldKey) continue;
    if (!plan.worldKey && worldKey) continue;
    if (plan.effects !== FX.UNKNOWN || !plan.reconciliation) continue;
    const planJobId = plan.jobId ?? asString(plan.reconciliation.job_id);
    if (unresolvedWrites && ((planJobId && (unresolvedWrites.isJobResolved(planJobId) || unresolvedWrites.hasUnresolvedForJob(planJobId))) || unresolvedWrites.hasUnresolvedForPlan(plan.id))) {
      continue;
    }
    if (seenPlanIds.has(plan.id) || (planJobId && seenJobIds.has(planJobId))) continue;
    seenPlanIds.add(plan.id);
    if (planJobId) seenJobIds.add(planJobId);
    out.push(structuredClone(plan.reconciliation));
  }

  for (const job of execState.jobs.values()) {
    if (job.worldKey && job.worldKey !== worldKey) continue;
    if (!job.worldKey && worldKey) continue;
    if (seenJobIds.has(job.id)) continue;
    if (unresolvedWrites && (unresolvedWrites.isJobResolved(job.id) || unresolvedWrites.hasUnresolvedForJob(job.id))) {
      continue;
    }
    const rec = asRecord(job.receipt?.reconciliation);
    if (job.receipt?.effects !== FX.UNKNOWN || !rec) continue;
    const recOpId = asString(rec.op_id);
    const recJobId = asString(rec.job_id);
    const recPlanId = asString(rec.plan_id);
    if (
      unresolvedWrites &&
      ((recOpId && unresolvedWrites.getOperation(recOpId)?.status === 'resolved') ||
        (recJobId && (unresolvedWrites.isJobResolved(recJobId) || unresolvedWrites.hasUnresolvedForJob(recJobId))) ||
        (recPlanId && (unresolvedWrites.isPlanResolved(recPlanId) || unresolvedWrites.hasUnresolvedForPlan(recPlanId))))
    ) {
      continue;
    }
    const linkedPlan = recPlanId ? execState.plans.get(recPlanId) : undefined;
    if (linkedPlan && linkedPlan.effects === FX.CONFIRMED && !linkedPlan.tripLedger?.pendingReconcile) continue;
    if (recPlanId && seenPlanIds.has(recPlanId)) continue;
    if (recJobId && seenJobIds.has(recJobId)) continue;
    seenJobIds.add(job.id);
    if (recJobId) seenJobIds.add(recJobId);
    if (recPlanId) seenPlanIds.add(recPlanId);
    out.push(structuredClone(rec));
  }

  if (smeltWatch) {
    for (const w of smeltWatch.listActiveWatches(worldKey)) {
      if (w.phase !== SMELT_PHASES.RECONCILE_REQUIRED || !w.reconciliation) continue;
      if ((w.planId && seenPlanIds.has(w.planId)) || (w.jobId && seenJobIds.has(w.jobId))) {
        continue;
      }
      if (w.jobId) seenJobIds.add(w.jobId);
      if (w.planId) seenPlanIds.add(w.planId);
      const reason = w.reconciliation.reason ?? w.shortfallReason ?? 'unconfirmed_effect';
      out.push({
        operation: w.reconciliation.operation,
        watch_id: w.watchId,
        ...(w.jobId ? { job_id: w.jobId } : {}),
        ...(w.planId ? { plan_id: w.planId } : {}),
        item: w.reconciliation.item ?? w.outputItem,
        container_pos: w.reconciliation.stationPos ?? w.furnacePos,
        dimension: w.reconciliation.dimension ?? w.dimension,
        missing_evidence: [reason],
        reason,
        at: w.updatedAt,
      });
    }
  }

  return out;
}
