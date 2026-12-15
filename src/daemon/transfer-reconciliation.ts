import { EFFECT_CERTAINTY as FX, ERROR_CODES as E, classifyReceipt, isValidPoint } from '../contracts/index.js';
import { hasUnconfirmedEvidence } from '../runner/index.js';
import { safeBodyDimension } from './body-accessors.js';
import type { DaemonExecutionState } from './daemon-host.js';
import { SMELT_PHASES, type SmeltWatchManager } from './smelt-watch.js';
import {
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
  job_id?: string | null;
  plan_id?: string | null;
  step_id?: string | null;
  item: string | null;
  container_pos: Point3 | null;
  dimension: string | null;
  missing_evidence: string[];
  reason: string;
  dispatch?: string | null;
  unconfirmed?: unknown[];
  at: number;
}

function floorPoint(raw: unknown): Point3 | null {
  if (!isValidPoint(raw)) return null;
  return { x: Math.floor(raw.x), y: Math.floor(raw.y), z: Math.floor(raw.z) };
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
): void {
  const isWindowOp = cap === 'mc.window' || (cap === 'mc.use' && Boolean(asRecord(args.want)?.window));
  if (!isWindowOp) return;
  const rec = asRecord(resOrDetails);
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
    stripPrefix(asRecord(win?.cursor)?.name) ??
    null;
  const containerPos = floorPoint(rec?.containerPos ?? rec?.stationPos ?? args.pos ?? win?.pos);
  const dimension = asString(rec?.dimension) ?? safeBodyDimension(body) ?? 'overworld';
  const missingEvidence = normalizeMissingEvidence(rec?.missingEvidence ?? rec?.missing_evidence, reason);
  const dispatch = asString(rec?.dispatch) ?? 'inDoubt';
  const unconfirmed = Array.isArray(rec?.unconfirmed) ? structuredClone(rec.unconfirmed) : undefined;

  const clue: TransferReconciliationClue = {
    operation: cap === 'mc.window' ? `mc.window:${asString(args.action) ?? 'transfer'}` : 'mc.use:window',
    job_id: job.id,
    ...(job.plan ? { plan_id: job.plan.id, step_id: job.plan.current } : {}),
    item,
    container_pos: containerPos,
    dimension,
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

  return {
    operation:
      asString(captured?.operation) ??
      asString(retRec?.operation) ??
      (playbook ? `${playbook}:${asString(params?.mode) ?? asString(params?.method) ?? 'write'}` : 'transfer'),
    ...(job?.id ? { job_id: job.id } : {}),
    ...(plan?.id ? { plan_id: plan.id } : {}),
    ...(step?.id ?? plan?.current ? { step_id: step?.id ?? plan?.current } : {}),
    item,
    container_pos: containerPos,
    dimension,
    missing_evidence: missingEvidence,
    reason,
    dispatch,
    ...(unconfirmed ? { unconfirmed: structuredClone(unconfirmed) } : {}),
    at: typeof captured?.at === 'number' ? captured.at : Date.now(),
  };
}

/**
 * Aggregates unresolved FX.UNKNOWN transfer and smelt reconciliation clues for `status()`
 * without mutating state or replaying any action.
 */
export function collectPendingReconciliations(
  execState: DaemonExecutionState,
  smeltWatch: SmeltWatchManager | null | undefined,
  worldKey: string,
): UnknownRecord[] {
  const out: UnknownRecord[] = [];
  const seenPlanIds = new Set<string>();
  const seenJobIds = new Set<string>();

  for (const plan of execState.plans.values()) {
    if (plan.effects !== FX.UNKNOWN || !plan.reconciliation) continue;
    seenPlanIds.add(plan.id);
    if (plan.jobId) seenJobIds.add(plan.jobId);
    out.push(structuredClone(plan.reconciliation));
  }

  for (const job of execState.jobs.values()) {
    if (seenJobIds.has(job.id)) continue;
    const rec = asRecord(job.receipt?.reconciliation);
    if (job.receipt?.effects !== FX.UNKNOWN || !rec) continue;
    const recPlanId = asString(rec.plan_id);
    if (recPlanId && seenPlanIds.has(recPlanId)) continue;
    seenJobIds.add(job.id);
    out.push(structuredClone(rec));
  }

  if (smeltWatch) {
    for (const w of smeltWatch.listWatches(worldKey)) {
      if (w.phase !== SMELT_PHASES.RECONCILE_REQUIRED || !w.reconciliation) continue;
      if ((w.planId && seenPlanIds.has(w.planId)) || (w.jobId && seenJobIds.has(w.jobId))) continue;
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
