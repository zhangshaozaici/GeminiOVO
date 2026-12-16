import { randomUUID } from 'node:crypto';
import type { WindowTransferEvidence } from '../body/index.js';
import { ContractError, ERROR_CODES as E, isValidPoint } from '../contracts/index.js';
import {
  asNumber,
  asRecord,
  asString,
  type ActionReceipt,
  type JobRecord,
  type Point3,
  type UnknownRecord,
} from './types.js';

const DEFAULT_UNRESOLVED_WRITE_CAPACITY = 64;
const MAX_RESOLVED_HISTORY = 512;

const HEAVY_RECEIPT_KEYS = ['code', 'script', 'source', 'chat', 'handle', 'stepHandle', 'lease', 'inventory', 'slots'] as const;

export type UnresolvedWriteStatus = 'unresolved' | 'resolved';

export interface UnresolvedWriteRecord {
  transfer?: Readonly<WindowTransferEvidence>;
  opId: string;
  requestId: string | null;
  signature: string | null;
  jobId: string;
  planId: string | null;
  planRev: number | null;
  stepId: string | null;
  worldKey: string;
  epoch: number | null;
  windowGeneration: number | null;
  operation: string;
  item: string | null;
  containerPos: Point3 | null;
  sourceSlot: number | null;
  targetSlot: number | null;
  dimension: string | null;
  expectedCount: number | null;
  confirmedCount: number;
  remainingCount: number | null;
  status: UnresolvedWriteStatus;
  consumedEvidenceKeys: string[];
  missingEvidence: string[];
  reason: string;
  reconciliation: UnknownRecord | null;
  receipt: ActionReceipt;
  compactReceipt: ActionReceipt;
  at: number;
}

export interface UnresolvedRequestIndexEntry {
  requestId: string;
  signature: string | null;
  jobId: string;
  worldKey: string;
  opIds: string[];
  receipt: ActionReceipt;
  compactReceipt: ActionReceipt;
}

export interface RecordUnresolvedWriteInput {
  transfer?: Readonly<WindowTransferEvidence>;
  opId?: string | null;
  requestId?: string | null;
  signature?: string | null;
  jobId: string;
  planId?: string | null;
  planRev?: number | null;
  stepId?: string | null;
  worldKey: string;
  epoch?: number | null;
  windowGeneration?: number | null;
  operation?: string | null;
  item?: string | null;
  containerPos?: Point3 | null;
  sourceSlot?: number | null;
  targetSlot?: number | null;
  dimension?: string | null;
  expectedCount?: number | null;
  missingEvidence?: string[] | null;
  reason?: string | null;
  reconciliation?: UnknownRecord | null;
  receipt: ActionReceipt;
  compactReceipt?: ActionReceipt | null;
}

function sanitizeReceiptCopy(receipt: ActionReceipt): ActionReceipt {
  const copy = asRecord(structuredClone(receipt)) ?? {};
  for (const key of HEAVY_RECEIPT_KEYS) {
    delete copy[key];
  }
  const ret = asRecord(copy.returned);
  if (ret) {
    for (const key of HEAVY_RECEIPT_KEYS) {
      delete ret[key];
    }
  }
  return copy;
}

function readMissingEvidence(raw: unknown, recObj: UnknownRecord | null): string[] {
  const source = Array.isArray(raw) ? raw : Array.isArray(recObj?.missing_evidence) ? recObj.missing_evidence : [];
  const out: string[] = [];
  for (const entry of source) {
    if (typeof entry === 'string' && entry.trim() && !out.includes(entry.trim())) {
      out.push(entry.trim());
    }
  }
  return out;
}

function readContainerPos(raw: Point3 | null | undefined, recObj: UnknownRecord | null): Point3 | null {
  if (isValidPoint(raw)) return { x: Math.floor(raw.x), y: Math.floor(raw.y), z: Math.floor(raw.z) };
  const fromRec = recObj?.container_pos;
  if (isValidPoint(fromRec)) return { x: Math.floor(fromRec.x), y: Math.floor(fromRec.y), z: Math.floor(fromRec.z) };
  return null;
}

/**
 * Single authoritative ledger for unresolved (FX.UNKNOWN) write operations,
 * atomic capacity reservations, request-level recovery dedup, and reconciliation settlement.
 */
export class UnresolvedWriteLedger {
  readonly maxCapacity: number;
  private readonly byOpId = new Map<string, UnresolvedWriteRecord>();
  private readonly opIdsByJobId = new Map<string, string[]>();
  private readonly byRequestId = new Map<string, UnresolvedRequestIndexEntry>();
  private unresolvedOpCount = 0;
  private inFlightWriteReservations = 0;

  constructor(maxCapacity = DEFAULT_UNRESOLVED_WRITE_CAPACITY) {
    this.maxCapacity = Number.isInteger(maxCapacity) && maxCapacity > 0 ? maxCapacity : DEFAULT_UNRESOLVED_WRITE_CAPACITY;
  }

  get size(): number {
    return this.unresolvedOpCount;
  }

  get unresolvedCount(): number {
    return this.unresolvedOpCount;
  }

  get reservedCount(): number {
    return this.inFlightWriteReservations;
  }

  isAtCapacity(): boolean {
    return this.unresolvedOpCount + this.inFlightWriteReservations >= this.maxCapacity;
  }

  tryReserveWriteSlot(): boolean {
    if (this.unresolvedOpCount + this.inFlightWriteReservations >= this.maxCapacity) {
      return false;
    }
    this.inFlightWriteReservations++;
    return true;
  }

  releaseWriteReservation(): void {
    if (this.inFlightWriteReservations > 0) {
      this.inFlightWriteReservations--;
    }
  }

  hasRequest(reqId: string): boolean {
    return typeof reqId === 'string' && reqId.length > 0 && this.byRequestId.has(reqId);
  }

  getByRequest(reqId: string): UnresolvedRequestIndexEntry | undefined {
    return typeof reqId === 'string' && reqId.length > 0 ? this.byRequestId.get(reqId) : undefined;
  }

  getOperation(opId: string): UnresolvedWriteRecord | undefined {
    return typeof opId === 'string' && opId.length > 0 ? this.byOpId.get(opId) : undefined;
  }

  getByJobId(jobId: string): UnresolvedWriteRecord | undefined {
    if (typeof jobId !== 'string' || !jobId) return undefined;
    const opIds = this.opIdsByJobId.get(jobId);
    if (!opIds?.length) return undefined;
    for (const opId of opIds) {
      const rec = this.byOpId.get(opId);
      if (rec && rec.status === 'unresolved') return rec;
    }
    return this.byOpId.get(opIds[0]);
  }

  hasUnresolvedForJob(jobId: string): boolean {
    if (typeof jobId !== 'string' || !jobId) return false;
    const opIds = this.opIdsByJobId.get(jobId);
    return Boolean(opIds?.some((opId) => this.byOpId.get(opId)?.status === 'unresolved'));
  }

  isJobResolved(jobId: string): boolean {
    if (typeof jobId !== 'string' || !jobId) return false;
    const opIds = this.opIdsByJobId.get(jobId);
    if (!opIds?.length) return false;
    return opIds.every((opId) => this.byOpId.get(opId)?.status === 'resolved');
  }

  hasUnresolvedForPlan(planId: string): boolean {
    if (typeof planId !== 'string' || !planId) return false;
    for (const rec of this.byOpId.values()) {
      if (rec.planId === planId && rec.status === 'unresolved') return true;
    }
    return false;
  }

  isPlanResolved(planId: string): boolean {
    if (typeof planId !== 'string' || !planId) return false;
    let saw = false;
    for (const rec of this.byOpId.values()) {
      if (rec.planId !== planId) continue;
      saw = true;
      if (rec.status === 'unresolved') return false;
    }
    return saw;
  }

  listPendingOperations(worldKey?: string): UnresolvedWriteRecord[] {
    const pending: UnresolvedWriteRecord[] = [];
    for (const rec of this.byOpId.values()) {
      if (rec.status !== 'unresolved') continue;
      if (worldKey && rec.worldKey !== worldKey) continue;
      pending.push(structuredClone(rec));
    }
    return pending;
  }

  record(input: RecordUnresolvedWriteInput): UnresolvedWriteRecord {
    const opId = asString(input.opId) ?? randomUUID();
    const existing = this.byOpId.get(opId);
    const reqId = typeof input.requestId === 'string' && input.requestId.length > 0 ? input.requestId : null;
    if (existing) {
      if (reqId && !existing.requestId) existing.requestId = reqId;
      if (input.signature && !existing.signature) existing.signature = input.signature;
      this.upsertRequestIndex(existing);
      return existing;
    }

    const recObj = asRecord(input.reconciliation);
    const receipt = sanitizeReceiptCopy(input.receipt);
    const compactReceipt = sanitizeReceiptCopy(input.compactReceipt ?? input.receipt);
    const expectedCountRaw = asNumber(input.expectedCount) ?? asNumber(recObj?.expected_count);
    const expectedCount = expectedCountRaw !== undefined && expectedCountRaw > 0 ? Math.floor(expectedCountRaw) : null;
    const sourceSlot = asNumber(input.sourceSlot) ?? asNumber(recObj?.source_slot) ?? null;
    const targetSlot = asNumber(input.targetSlot) ?? asNumber(recObj?.target_slot) ?? null;
    const reconciliation = recObj ? structuredClone(recObj) : null;
    if (reconciliation) {
      reconciliation.op_id = opId;
      if (reconciliation.job_id == null) reconciliation.job_id = input.jobId;
      if (expectedCount !== null && reconciliation.expected_count == null) reconciliation.expected_count = expectedCount;
      if (sourceSlot !== null && reconciliation.source_slot == null) reconciliation.source_slot = sourceSlot;
      if (targetSlot !== null && reconciliation.target_slot == null) reconciliation.target_slot = targetSlot;
    }
    const reason =
      asString(input.reason) ??
      asString(recObj?.reason) ??
      asString(receipt.reason) ??
      'unconfirmed_effect';

    const record: UnresolvedWriteRecord = {
      opId,
      transfer: input.transfer,
      requestId: reqId,
      signature: input.signature ?? null,
      jobId: input.jobId,
      planId: input.planId ?? asString(recObj?.plan_id) ?? null,
      planRev: asNumber(input.planRev) ?? asNumber(recObj?.plan_rev) ?? null,
      stepId: input.stepId ?? asString(recObj?.step_id) ?? null,
      worldKey: input.worldKey,
      epoch: typeof input.epoch === 'number' && Number.isFinite(input.epoch) ? input.epoch : null,
      windowGeneration: typeof input.windowGeneration === 'number' && Number.isFinite(input.windowGeneration) ? input.windowGeneration : null,
      operation: asString(input.operation) ?? asString(recObj?.operation) ?? 'write',
      item: asString(input.item) ?? asString(recObj?.item) ?? null,
      containerPos: readContainerPos(input.containerPos, recObj),
      sourceSlot,
      targetSlot,
      dimension: asString(input.dimension) ?? asString(recObj?.dimension) ?? null,
      expectedCount,
      confirmedCount: 0,
      remainingCount: expectedCount,
      status: 'unresolved',
      consumedEvidenceKeys: [],
      missingEvidence: readMissingEvidence(input.missingEvidence, recObj),
      reason,
      reconciliation,
      receipt,
      compactReceipt,
      at: typeof recObj?.at === 'number' ? recObj.at : Date.now(),
    };

    this.byOpId.set(opId, record);
    this.unresolvedOpCount++;
    const jobOps = this.opIdsByJobId.get(record.jobId) ?? [];
    jobOps.push(opId);
    this.opIdsByJobId.set(record.jobId, jobOps);
    this.upsertRequestIndex(record);
    return record;
  }

  attachJobReceipt(
    jobId: string,
    opts: {
      requestId?: string | null;
      signature?: string | null;
      reconciliation?: UnknownRecord | null;
      receipt: ActionReceipt;
      compactReceipt?: ActionReceipt | null;
    },
  ): void {
    const opIds = this.opIdsByJobId.get(jobId);
    if (!opIds?.length) return;
    const receipt = sanitizeReceiptCopy(opts.receipt);
    const compactReceipt = sanitizeReceiptCopy(opts.compactReceipt ?? opts.receipt);
    const reqId = typeof opts.requestId === 'string' && opts.requestId.length > 0 ? opts.requestId : null;
    for (const opId of opIds) {
      const rec = this.byOpId.get(opId);
      if (!rec) continue;
      if (reqId && !rec.requestId) rec.requestId = reqId;
      if (opts.signature && !rec.signature) rec.signature = opts.signature;
      if (!rec.reconciliation && opts.reconciliation) {
        const clone = structuredClone(opts.reconciliation);
        clone.op_id = rec.opId;
        rec.reconciliation = clone;
      }
      rec.receipt = structuredClone(receipt);
      rec.compactReceipt = structuredClone(compactReceipt);
      this.upsertRequestIndex(rec);
    }
  }

  private upsertRequestIndex(record: UnresolvedWriteRecord): void {
    if (!record.requestId) return;
    const existing = this.byRequestId.get(record.requestId);
    if (existing) {
      if (!existing.opIds.includes(record.opId)) existing.opIds.push(record.opId);
      if (record.signature && !existing.signature) existing.signature = record.signature;
      existing.receipt = structuredClone(record.receipt);
      existing.compactReceipt = structuredClone(record.compactReceipt);
      return;
    }
    this.byRequestId.set(record.requestId, {
      requestId: record.requestId,
      signature: record.signature,
      jobId: record.jobId,
      worldKey: record.worldKey,
      opIds: [record.opId],
      receipt: structuredClone(record.receipt),
      compactReceipt: structuredClone(record.compactReceipt),
    });
  }

  listClues(worldKey?: string): UnknownRecord[] {
    const clues: UnknownRecord[] = [];
    for (const rec of this.byOpId.values()) {
      if (rec.status !== 'unresolved') continue;
      if (worldKey && rec.worldKey !== worldKey) continue;
      if (!rec.reconciliation) continue;
      const clue = structuredClone(rec.reconciliation);
      clue.op_id = rec.opId;
      if (rec.expectedCount !== null) clue.expected_count = rec.expectedCount;
      if (rec.confirmedCount > 0) clue.confirmed_count = rec.confirmedCount;
      if (rec.remainingCount !== null) clue.remaining_count = rec.remainingCount;
      clues.push(clue);
    }
    return clues;
  }

  applyEvidenceConfirmation(opId: string, delta: number, evidenceKey: string) {
    const rec = this.byOpId.get(opId);
    if (!rec || rec.status === 'resolved' || !evidenceKey || rec.consumedEvidenceKeys.includes(evidenceKey) ||
        !Number.isSafeInteger(delta) || delta <= 0 || rec.remainingCount === null) return null;
    const confirmedDelta = Math.min(delta, rec.remainingCount);
    rec.consumedEvidenceKeys.push(evidenceKey);
    rec.confirmedCount += confirmedDelta;
    rec.remainingCount -= confirmedDelta;
    const resolved = rec.remainingCount === 0;
    if (resolved) {
      rec.status = 'resolved';
      this.unresolvedOpCount--;
      this.pruneResolvedHistory();
    }
    return { confirmedDelta, confirmedCount: rec.confirmedCount, remainingCount: rec.remainingCount, resolved };
  }

  /** Apply only new quantities from the original dispatch's cumulative packet evidence. */
  settleWindowTransfers(planId: string | null, worldKey: string, dimension: string, epoch: number) {
    const settled: Array<{
      opId: string; transfer: Readonly<WindowTransferEvidence>; confirmedDelta: number; resolved: boolean;
    }> = [];
    if (!this.unresolvedOpCount) return settled;
    for (const rec of this.byOpId.values()) {
      const transfer = rec.transfer;
      const proof = transfer?.received;
      if (!transfer || !proof || rec.status !== 'unresolved' || rec.planId !== planId ||
          rec.worldKey !== worldKey || rec.epoch !== epoch || rec.dimension !== dimension ||
          transfer.epoch !== epoch || transfer.dimension !== dimension || transfer.generation !== rec.windowGeneration ||
          proof.removed !== proof.added || proof.removed > transfer.expectedCount) continue;
      const key = [epoch, transfer.generation, transfer.windowId, transfer.from, transfer.to, proof.seq, proof.added].join('/');
      const applied = this.applyEvidenceConfirmation(rec.opId, proof.added - rec.confirmedCount, key);
      if (applied) settled.push({ opId: rec.opId, transfer, ...applied });
    }
    return settled;
  }

  private pruneResolvedHistory(): void {
    let resolvedCount = this.byOpId.size - this.unresolvedOpCount;
    if (resolvedCount <= MAX_RESOLVED_HISTORY) return;
    for (const [opId, rec] of this.byOpId) {
      if (resolvedCount <= MAX_RESOLVED_HISTORY) break;
      if (rec.status !== 'resolved') continue;
      this.byOpId.delete(opId);
      resolvedCount--;
      const list = this.opIdsByJobId.get(rec.jobId);
      if (list) {
        const next = list.filter((id) => id !== opId);
        if (next.length > 0) this.opIdsByJobId.set(rec.jobId, next);
        else this.opIdsByJobId.delete(rec.jobId);
      }
      if (rec.requestId) {
        const reqEntry = this.byRequestId.get(rec.requestId);
        if (reqEntry && reqEntry.opIds.every((id) => !this.byOpId.has(id)) && this.byRequestId.size > MAX_RESOLVED_HISTORY) {
          this.byRequestId.delete(rec.requestId);
        }
      }
    }
  }
}

export function lookupUnresolvedRecovery(
  ledger: UnresolvedWriteLedger,
  requestId: string,
  signature: string,
  currentWorldKey: string,
): JobRecord | null {
  const rec = ledger.getByRequest(requestId);
  if (!rec) return null;
  if (rec.signature !== null && rec.signature !== signature) {
    throw new ContractError(E.REQUEST_CONFLICT, 'request_id previously used with different arguments.');
  }
  if (rec.worldKey && currentWorldKey && rec.worldKey !== currentWorldKey) {
    throw new ContractError(E.REQUEST_CONFLICT, 'request_id belongs to an unresolved operation from another world.');
  }
  return {
    id: rec.jobId,
    queued: false,
    receipt: structuredClone(rec.receipt),
    compactReceipt: structuredClone(rec.compactReceipt),
  };
}

export function pruneRequestCache(
  requests: Map<string, { signature: string; value: unknown; job?: JobRecord }>,
  {
    active,
    maxRequests,
  }: {
    active: JobRecord | null;
    maxRequests: number;
  },
): void {
  if (requests.size <= maxRequests) return;
  for (const [key, req] of requests) {
    if (requests.size <= maxRequests) break;
    const reqVal = asRecord(req.value);
    if (req.value === active || (active && req.job === active) || reqVal?.queued || req.job?.queued) continue;
    const jobRec = (req.job ?? (reqVal?.id ? reqVal : null)) as JobRecord | null;
    if (jobRec && !jobRec.receipt) continue;
    requests.delete(key);
  }
}

export function pruneCompletedJobs(
  jobs: Map<string, JobRecord>,
  {
    active,
    maxCompleted,
  }: {
    active: JobRecord | null;
    maxCompleted: number;
  },
): void {
  let excess = 0;
  for (const job of jobs.values()) {
    if (job !== active && job.receipt) excess++;
  }
  excess -= maxCompleted;
  if (excess <= 0) return;
  for (const [id, job] of jobs) {
    if (excess <= 0) break;
    if (job !== active && job.receipt) {
      jobs.delete(id);
      excess--;
    }
  }
}
