import { AUTONOMY_TIERS, classifyReceipt, ContractError, EFFECT_CERTAINTY as FX, ERROR_CODES as E, type TraceRecordInput } from '../contracts/index.js';
import { createMutationRecord, type ForegroundRetreatKind } from '../body/index.js';
import { HazardModeSupervisor } from './hazard-mode-supervisor.js';
import {
  asRecord,
  asString,
  getErrorMessage,
  type ActionReceipt,
  type DaemonBodyPortLike,
  type MutationRecordLike,
  type UnknownRecord,
} from './types.js';

export const REVOKE_REASONS = Object.freeze({
  PREEMPTED: 'preempted',
  STOPPED: 'stopped',
  STALE: 'stale',
  PHYSICAL_FAILURE: 'physical_failure',
  TIMEOUT: 'timeout',
} as const);
export type RevokeReason = (typeof REVOKE_REASONS)[keyof typeof REVOKE_REASONS];
const VALID_REVOKE_REASONS = new Set<string>(Object.values(REVOKE_REASONS));

function normalizeRevokeReason(reason: unknown, fallback: RevokeReason = REVOKE_REASONS.STOPPED): RevokeReason {
  return VALID_REVOKE_REASONS.has(reason as string) ? (reason as RevokeReason) : fallback;
}

export function explicitPlaybookRetreatKind(invocation: UnknownRecord | null | undefined): ForegroundRetreatKind | null {
  if (invocation?.mode !== 'playbook' || invocation.playbook !== 'travel') return null;
  const intent = asRecord(invocation.params)?.intent;
  return intent === 'retreat_home' || intent === 'surface' ? intent : null;
}

export interface ArbiterOpContext {
  mutationRecord?: MutationRecordLike | null;
  hasActiveWriteFence?: () => boolean;
}

export function withMutationEvidence<T>(receipt: T, op: ArbiterOpContext): T | ActionReceipt {
  const pending = op.mutationRecord?.hasPendingMutation() === true;
  const fenced = op.hasActiveWriteFence?.() === true;
  const rec = asRecord(receipt);
  if (!pending && !fenced) {
    // Missing target damage attribution alone is not an unsettled item or block write.
    if (rec?.reason === 'unconfirmed_hit' && rec.shotsFired === 0 && rec.effects === FX.UNKNOWN &&
      !classifyReceipt({ ...rec, effects: FX.CONFIRMED }).isUnknown) {
      return { ...rec, status: 'blocked', effects: FX.CONFIRMED };
    }
    return receipt;
  }
  return { ...(rec ?? {}), effects: FX.UNKNOWN, dispatch: rec?.dispatch === 'sent' ? 'sent' : 'inDoubt',
    ...(rec?.wholeCallNotSent ? { wholeCallNotSent: false } : {}),
    ...(pending ? { hasPendingMutation: true } : {}), ...(fenced ? { fenced: true } : {}) };
}

function pausedReceipt(source: UnknownRecord, mutationRecord: MutationRecordLike): ActionReceipt {
  const { inputsSent, hasConfirmed, observedPose, edits } = mutationRecord.summary();
  const sourceEdits = asRecord(source.edits) ?? edits;
  const didWrite = hasConfirmed || Object.values(sourceEdits).some((count) => typeof count === 'number' && count > 0);
  const tracked = didWrite || inputsSent > 0 || observedPose !== null || source.basis === 'observed_pose';
  const receipt: ActionReceipt = { ...source, status: source.status ?? 'blocked', reason: 'paused_by_reflex',
    ...(source.reason === 'write_fence' ? { fenced: true } : {}) };
  const hasPendingMut = typeof receipt.hasPendingMutation === 'boolean' ? receipt.hasPendingMutation : (tracked ? false : undefined);
  const unknown = classifyReceipt({ ...receipt, hasPendingMutation: hasPendingMut }).isUnknown;
  return {
    ...receipt,
    effects: unknown ? FX.UNKNOWN : (!didWrite && tracked ? FX.CONFIRMED : source.effects ?? FX.CONFIRMED),
    dispatch: unknown ? (source.dispatch === 'sent' ? 'sent' : 'inDoubt')
      : (didWrite || (!tracked && source.dispatch === 'sent') ? 'sent' : 'notSent'),
    ...(didWrite && source.wholeCallNotSent ? { wholeCallNotSent: false } : {}),
    ...(observedPose && !source.pos ? { pos: observedPose } : {}),
    ...(Object.keys(edits).length ? { edits: { ...edits, ...(asRecord(source.edits) ?? {}) } } : {}),
  };
}

export interface WriteAbortController extends AbortController {
  _pausedByReflex?: boolean;
  _revokeReason?: RevokeReason | null;
}

export interface BodyWriteContext extends BodyLease {
  hasActiveWriteFence?: () => boolean;
}

export interface BodyLease {
  jobId: string;
  requestId: string | null;
  request_id: string | null;
  epoch: number;
  stopGeneration?: number;
  tier: number;
  nonPreemptible: boolean;
  action: string | null;
  foregroundRetreat?: ForegroundRetreatKind | null;
  foregroundRetreatDimension?: string | null;
  onLegBoundary?: (info: unknown) => unknown;
  controller: AbortController;
  signal: AbortSignal;
  softYieldController: AbortController;
  softYieldSignal: AbortSignal;
  yieldRequested: boolean;
  yieldReason: string | null;
  yieldQuerySeq: number | null;
  write: Promise<unknown> | null;
  writeController: WriteAbortController | null;
  cleanup: Promise<void> | null;
  pausePromise: Promise<void> | null;
  pauseResolve: (() => void) | null;
  pauses: number;
  revoked: boolean;
  revokeReason: RevokeReason | null;
  guard: () => void;
  lastWriteError?: unknown;
  mutationRecord?: MutationRecordLike | null;
  drainAbortController?: AbortController | null;
  hazard?: string | null;
  target?: unknown;
  priority?: string;
}

// A lease fences both RPC entry and each subsequent physical step inside a compound action.
export class ActionArbiter {
  body: DaemonBodyPortLike;
  cleanupMs: number;
  onAvailable: (() => void) | undefined;
  onTrace: ((input: TraceRecordInput) => void) | undefined;
  resolveRequestId: ((jobId: string) => string | null) | undefined;
  dirty: boolean;
  lease: BodyLease | null;
  pausedLease: BodyLease | null;
  revoking: Promise<unknown> | null;
  readonly hazardMode = new HazardModeSupervisor();

  constructor(
    body: DaemonBodyPortLike,
    {
      cleanupMs = 2000,
      onAvailable,
      onTrace,
      resolveRequestId,
    }: {
      cleanupMs?: number;
      onAvailable?: () => void;
      onTrace?: (input: TraceRecordInput) => void;
      resolveRequestId?: (jobId: string) => string | null;
    } = {},
  ) {
    this.body = body;
    this.cleanupMs = cleanupMs;
    this.onAvailable = onAvailable;
    this.onTrace = onTrace;
    this.resolveRequestId = resolveRequestId;
    this.dirty = false;
    this.lease = null;
    this.pausedLease = null;
    this.revoking = null;
  }

  private async _attemptSoftReset(
    lease: BodyLease,
    pendingWrites: Array<Promise<unknown> | null | undefined>,
    phase: 'suspend' | 'revoke',
  ): Promise<boolean> {
    if (lease.epoch !== this.body.epoch) return false;
    const retryMs = Math.min(250, Math.max(20, Math.floor(this.cleanupMs / 2)));
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      const resetAll: Promise<unknown[]> = Promise.all([
        Promise.resolve()
          .then(() => this.body.releaseControlKeys?.({ abortDig: true }))
          .catch(() => undefined)
          .then(() => this.body.stopControls?.())
          .catch(() => false),
        ...pendingWrites.filter((p): p is Promise<unknown> => Boolean(p)).map((p) => p.catch(() => {})),
      ]);
      const results = await Promise.race([
        resetAll,
        new Promise<never>((_, reject) => {
          retryTimer = setTimeout(() => reject(new Error('Body soft-reset deadline expired.')), retryMs);
        }),
      ]);
      const clean = results[0];
      if (clean === true && lease.epoch === this.body.epoch) {
        this.onTrace?.({
          cat: 'lease',
          event: 'soft_reset_recovered',
          level: 'info',
          epoch: lease.epoch,
          job_id: lease.jobId,
          request_id: lease.requestId,
          ok: true,
          reason: phase,
          detail: { owner: lease.jobId, tier: lease.tier },
        });
        return true;
      }
      return false;
    } catch {
      return false;
    } finally {
      clearTimeout(retryTimer);
    }
  }

  markDirty(reason = 'dirty', lease: BodyLease | null = this.lease ?? this.pausedLease): void {
    const wasDirty = this.dirty;
    this.dirty = true;
    if (!wasDirty) {
      this.onTrace?.({
        cat: 'lease',
        event: 'dirty',
        level: 'error',
        epoch: lease?.epoch,
        job_id: lease?.jobId ?? null,
        request_id: lease?.requestId ?? null,
        ok: false,
        reason,
        urgent: true,
        detail: {
          owner: lease?.jobId ?? null,
          tier: lease?.tier ?? null,
        },
      });
    }
  }

  canPreempt(incomingTier: unknown): boolean {
    if (this.dirty || typeof incomingTier !== 'number' || !Number.isFinite(incomingTier)) return false;
    const active = this.lease ?? this.pausedLease;
    if (!active) return true;
    if (active.nonPreemptible || (this.pausedLease && this.pausedLease.nonPreemptible)) return false;
    // Hard Tier 30 combat sovereignty: ONLY Tier 10 fatal hazards may preempt an active Tier 30 combat lease.
    if (active.tier === AUTONOMY_TIERS.COMBAT_DEFENSE && incomingTier > AUTONOMY_TIERS.VITAL_ESCAPE) {
      return false;
    }
    return incomingTier < active.tier;
  }

  acquire(
    jobId: string,
    epoch: number,
    tier: number = AUTONOMY_TIERS.COGNITIVE_TASK,
    { nonPreemptible = false, action = null, requestId = null }: { nonPreemptible?: boolean; action?: string | null; requestId?: string | null } = {},
  ): BodyLease {
    if (this.dirty) throw new ContractError(E.BODY_DIRTY, 'Body quarantined; disconnect and establish a fresh connection.');
    if (tier >= AUTONOMY_TIERS.COGNITIVE_TASK && this.hazardMode.isActive({ epoch })) {
      throw new ContractError(E.BODY_BUSY, 'Body is in VITAL_RECOVERY hazard mode.');
    }
    if (this.lease || this.revoking) throw new ContractError(E.BODY_BUSY, 'Another job owns the body.');
    if (typeof tier !== 'number' || !Number.isFinite(tier)) {
      throw new ContractError(E.BAD_ARGUMENT, 'BodySlot lease tier must be a finite number.');
    }
    const resolvedRequestId =
      typeof requestId === 'string' && requestId.trim().length > 0
        ? requestId.trim()
        : (this.resolveRequestId?.(jobId) ?? null);
    const controller = new AbortController();
    const softYieldController = new AbortController();
    const lease = {
      jobId,
      requestId: resolvedRequestId,
      request_id: resolvedRequestId,
      epoch,
      tier,
      nonPreemptible: Boolean(nonPreemptible),
      action,
      controller,
      signal: controller.signal,
      softYieldController,
      softYieldSignal: softYieldController.signal,
      yieldRequested: false,
      yieldReason: null,
      yieldQuerySeq: null,
      write: null,
      writeController: null,
      cleanup: null,
      pausePromise: null,
      pauseResolve: null,
      pauses: 0,
      revoked: false,
      revokeReason: null,
    } as BodyLease;
    lease.guard = () => {
      if (lease.epoch !== this.body.epoch) throw new ContractError(E.EPOCH_STALE, 'Connection epoch changed.');
      if ((this.lease !== lease && this.pausedLease !== lease) || lease.signal.aborted) {
        if (lease.revokeReason === REVOKE_REASONS.TIMEOUT) {
          throw new ContractError(E.TIMEOUT, 'Body lease timed out.');
        }
        throw new ContractError(E.INTERRUPTED, 'Body lease revoked.');
      }
    };
    this.lease = lease;
    this.onTrace?.({
      cat: 'lease',
      event: 'acquire',
      epoch,
      job_id: jobId,
      request_id: resolvedRequestId,
      ok: true,
      detail: {
        owner: jobId,
        tier,
        nonPreemptible: lease.nonPreemptible,
        ...(action ? { action } : {}),
      },
    });
    return lease;
  }

  requestSoftYield(lease: BodyLease | null = this.lease, { reason = 'owner_query_yield', querySeq = null }: { reason?: string; querySeq?: number | null } = {}): boolean {
    if (!lease || (lease !== this.lease && lease !== this.pausedLease) || lease.revoked) {
      return false;
    }
    lease.yieldRequested = true;
    lease.yieldReason = reason;
    if (querySeq != null) lease.yieldQuerySeq = querySeq;
    if (!lease.softYieldController.signal.aborted) {
      lease.softYieldController.abort(
        new ContractError(E.INTERRUPTED, 'Yielded to owner query.', {
          details: {
            dispatch: 'notSent',
            wholeCallNotSent: true,
            reason: 'yielded_to_owner',
            effects: 'confirmed',
            ...(querySeq != null ? { querySeq } : {}),
          },
        })
      );
    }
    return true;
  }

  hasActiveWriteFence(mutationRecord: MutationRecordLike | null): boolean {
    if (typeof this.body?.hasActiveWriteFence === 'function') {
      return this.body.hasActiveWriteFence(mutationRecord) === true;
    }
    return this.body.verifier?.hasActiveWriteFence?.(mutationRecord) === true;
  }

  private _hasNoSentWrite(mutationRecord: MutationRecordLike | null | undefined): boolean {
    if (!mutationRecord) return true;
    if (mutationRecord.hasPendingMutation() || this.hasActiveWriteFence(mutationRecord)) return false;
    const summary = mutationRecord.summary();
    return summary.inputsSent <= 0 && !summary.hasConfirmed;
  }

  async execute<T = ActionReceipt>(
    lease: BodyLease,
    write: boolean,
    operation: (ctx: BodyWriteContext) => Promise<T> | T,
    op: ArbiterOpContext = {},
  ): Promise<T | ActionReceipt> {
    const mutationRecord: MutationRecordLike | null = write ? (op.mutationRecord ??= createMutationRecord()) : null;
    if (write) op.hasActiveWriteFence = () => this.hasActiveWriteFence(mutationRecord);
    lease.guard();
    if (!write) return operation(lease);
    if (lease.pausePromise) await this.waitForResume(lease);
    if (lease.write) throw new ContractError(E.BODY_BUSY, 'One physical write is already in flight.');
    if (lease.softYieldSignal?.aborted) {
      throw new ContractError(E.INTERRUPTED, 'Yielded to owner query.', {
        details: {
          dispatch: 'notSent',
          wholeCallNotSent: true,
          reason: 'yielded_to_owner',
          effects: 'confirmed',
          ...(lease.yieldQuerySeq != null ? { querySeq: lease.yieldQuerySeq } : {}),
        },
      });
    }
    lease.lastWriteError = null;
    lease.mutationRecord = mutationRecord;
    const writeController: WriteAbortController = new AbortController();
    const writeSignal = AbortSignal.any([lease.signal, writeController.signal]);
    const writeCtx: BodyWriteContext = {
      ...lease,
      hasActiveWriteFence: op.hasActiveWriteFence,
      signal: writeSignal,
      softYieldSignal: lease.softYieldSignal,
      guard: () => {
        lease.guard();
        if (writeController.signal.aborted) {
          const notSent = this._hasNoSentWrite(mutationRecord);
          throw new ContractError(E.INTERRUPTED, 'Body write interrupted by reflex.', {
            details: {
              reason: writeController._pausedByReflex ? 'paused_by_reflex' : 'interrupted',
              ...(notSent ? { dispatch: 'notSent', wholeCallNotSent: true } : {}),
            },
          });
        }
      },
    };
    // Reserve before invocation; release only after the adapter has settled.
    const work = Promise.resolve().then(() => { writeCtx.guard(); return operation(writeCtx); });
    lease.write = work;
    lease.writeController = writeController;
    let result: T | ActionReceipt | undefined;
    let err: unknown = null;
    let hasError = false;
    try {
      result = await work;
    } catch (e: unknown) {
      err = e;
      hasError = true;
    } finally {
      if (lease.write === work) {
        lease.write = null;
        lease.writeController = null;
      }
    }
    if (writeController._pausedByReflex && !lease.signal.aborted) {
      while (lease.pausePromise) {
        await lease.pausePromise;
      }
      if (lease.signal.aborted || lease !== this.lease || lease.revoked) {
        if (hasError) {
          const errObj = err as Error & { details?: unknown };
          const details = withMutationEvidence(errObj?.details, op);
          if (details !== errObj?.details && err instanceof Error) errObj.details = details;
          lease.lastWriteError = err;
          throw err;
        }
        lease.guard();
        throw new ContractError(E.INTERRUPTED, 'Body lease revoked.');
      }
      const wasPreempted = (writeController._revokeReason ?? lease.revokeReason) === REVOKE_REASONS.PREEMPTED;
      const fencedNow = op.hasActiveWriteFence?.() === true;
      const pendingNow = mutationRecord?.hasPendingMutation() === true;
      const recomputeEvidence = (src: UnknownRecord): UnknownRecord => {
        const cleaned: UnknownRecord = { ...src };
        delete cleaned.fenced;
        delete cleaned.hasPendingMutation;
        if (pendingNow || fencedNow) {
          return {
            ...cleaned,
            effects: FX.UNKNOWN,
            dispatch: cleaned.dispatch === 'sent' ? 'sent' : 'inDoubt',
            ...(cleaned.wholeCallNotSent ? { wholeCallNotSent: false } : {}),
            ...(pendingNow ? { hasPendingMutation: true } : {}),
            ...(fencedNow ? { fenced: true } : {}),
          };
        }
        return {
          ...cleaned,
          hasPendingMutation: false,
          ...(cleaned.effects === FX.UNKNOWN ? { effects: FX.CONFIRMED } : {}),
        };
      };
      if (!hasError) {
        const resultRec = asRecord(result);
        const resultReason = asString(resultRec?.reason);
        if (
          wasPreempted &&
          resultRec &&
          resultReason &&
          ['interrupted', 'aborted', 'paused_by_reflex'].includes(resultReason) &&
          mutationRecord
        ) {
          return pausedReceipt(recomputeEvidence(resultRec), mutationRecord);
        }
        return withMutationEvidence(result, op) as T | ActionReceipt;
      }
      if (!wasPreempted) {
        const errObj = err as Error & { details?: unknown };
        const details = withMutationEvidence(errObj?.details, op);
        if (details !== errObj?.details && err instanceof Error) errObj.details = details;
        lease.lastWriteError = err;
        throw err;
      }
      const rawErrDetails = asRecord((err as { details?: unknown } | null)?.details) ?? {};
      return pausedReceipt(recomputeEvidence(rawErrDetails), mutationRecord!);
    }
    if (hasError) {
      const errObj = err as Error & { details?: unknown };
      const details = withMutationEvidence(errObj?.details, op);
      if (details !== errObj?.details && err instanceof Error) errObj.details = details;
      lease.lastWriteError = err;
      throw err;
    }
    result = withMutationEvidence(result, op);
    const resultRec = asRecord(result);
    const resultReason = asString(resultRec?.reason);
    if (
      lease.revokeReason === REVOKE_REASONS.PREEMPTED &&
      resultRec &&
      (resultReason === 'interrupted' || resultReason === 'aborted') &&
      mutationRecord
    ) {
      return pausedReceipt(resultRec, mutationRecord);
    }
    return result as T | ActionReceipt;
  }
  async waitForResume(lease: BodyLease): Promise<void> {
    while (lease.pausePromise) await lease.pausePromise;
    lease.guard();
  }
  suspend(lease: BodyLease | null = this.lease, { reason = REVOKE_REASONS.PREEMPTED }: { reason?: string } = {}): Promise<boolean> {
    if (!lease || lease !== this.lease) return Promise.resolve(false);
    if (this.pausedLease || this.revoking || lease.cleanup) return Promise.resolve(false);
    const suspendReason = normalizeRevokeReason(reason, REVOKE_REASONS.PREEMPTED);
    if (!lease.pausePromise) {
      const pause = Promise.withResolvers<void>();
      lease.pausePromise = pause.promise;
      lease.pauseResolve = pause.resolve;
      lease.pauses++;
    }
    lease.revokeReason = suspendReason;
    this.pausedLease = lease;
    this.lease = null;
    this.onTrace?.({
      cat: 'lease',
      event: 'suspend',
      epoch: lease.epoch,
      job_id: lease.jobId,
      request_id: lease.requestId,
      ok: true,
      reason: suspendReason,
      detail: { owner: lease.jobId, tier: lease.tier },
    });
    const pending = lease.write;
    const awaitingAck = Boolean(pending && lease.writeController && lease.mutationRecord?.hasCommitAwaitingAck?.() === true);
    const abortWriteNow = () => {
      if (pending && lease.writeController && !lease.writeController.signal.aborted) {
        lease.writeController._pausedByReflex = true;
        lease.writeController._revokeReason = suspendReason;
        const notSent = this._hasNoSentWrite(lease.mutationRecord);
        lease.writeController.abort(new ContractError(E.INTERRUPTED, 'Paused by reflex.', {
          details: {
            reason: 'paused_by_reflex',
            ...(notSent ? { dispatch: 'notSent', wholeCallNotSent: true } : {}),
          },
        }));
      }
    };
    const drainAc = awaitingAck ? new AbortController() : null;
    if (drainAc) lease.drainAbortController = drainAc;
    if (!awaitingAck) abortWriteNow();
    let work!: Promise<boolean>;
    work = (async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let fastTimer: ReturnType<typeof setTimeout> | undefined;
      let drainTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        if (awaitingAck && pending && drainAc) {
          if (typeof this.body.releaseControlKeys === 'function') {
            try { await Promise.resolve().then(() => this.body.releaseControlKeys?.({ abortDig: false })); } catch { /* fall through */ }
          }
          const drainOutcome = await Promise.race([
            pending.then(() => 'settled' as const, () => 'settled' as const),
            new Promise<'timeout'>((resolve) => { drainTimer = setTimeout(() => resolve('timeout'), 200); }),
            new Promise<'aborted'>((resolve) => {
              if (drainAc.signal.aborted) resolve('aborted');
              else drainAc.signal.addEventListener('abort', () => resolve('aborted'), { once: true });
            }),
          ]);
          clearTimeout(drainTimer);
          drainTimer = undefined;
          if (drainOutcome === 'settled' && !drainAc.signal.aborted && !lease.signal.aborted && lease.epoch === this.body.epoch) {
            if (typeof this.body.releaseControlKeys === 'function') {
              try { await Promise.resolve().then(() => this.body.releaseControlKeys?.({ abortDig: true })); } catch { /* ignore */ }
            }
            return true;
          }
          abortWriteNow();
        }
        const fastSettleMs = 150;
        const fastCleanup = async () => {
          let released = false;
          if (typeof this.body.releaseControlKeys === 'function') {
            try {
              const rel = await Promise.resolve().then(() => this.body.releaseControlKeys?.({ abortDig: true }));
              released = rel !== false;
            } catch {
              released = false;
            }
          }
          if (released) {
            if (!pending) return true;
            const settled = await Promise.race([
              pending.then(() => true, () => true),
              new Promise((resolve) => {
                fastTimer = setTimeout(() => resolve(false), fastSettleMs);
              }),
            ]);
            clearTimeout(fastTimer);
            fastTimer = undefined;
            if (settled === true) {
              try {
                const postRel = await Promise.resolve().then(() => this.body.releaseControlKeys?.({ abortDig: true }));
                if (postRel !== false) return true;
              } catch {
                // Fall through to full stopControls()
              }
            }
          }
          const [clean] = await Promise.all([
            Promise.resolve().then(() => this.body.stopControls?.()),
            pending?.catch(() => {}),
          ]);
          return clean;
        };
        const clean = await Promise.race([
          fastCleanup(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('Body cleanup deadline expired.')), this.cleanupMs);
          }),
        ]);
        if (clean !== true) throw new Error('Body did not acknowledge stop.');
        return !lease.signal.aborted && lease.epoch === this.body.epoch;
      } catch (err: unknown) {
        if (await this._attemptSoftReset(lease, [pending], 'suspend')) {
          return !lease.signal.aborted && lease.epoch === this.body.epoch;
        }
        const msg = getErrorMessage(err);
        this.markDirty(msg || 'suspend_cleanup_failed', lease);
        lease.revoked = true;
        lease.revokeReason = REVOKE_REASONS.PHYSICAL_FAILURE;
        lease.controller.abort();
        if (this.pausedLease === lease) {
          this.pausedLease = null;
          const resolve = lease.pauseResolve;
          lease.pausePromise = null;
          lease.pauseResolve = null;
          resolve?.();
        }
        throw new ContractError(E.BODY_DIRTY, msg, { details: { effects: 'unknown' } });
      } finally {
        clearTimeout(drainTimer);
        clearTimeout(fastTimer);
        clearTimeout(timer);
        if (drainAc && lease.drainAbortController === drainAc) lease.drainAbortController = null;
        if (this.revoking === work) this.revoking = null;
      }
    })();
    this.revoking = work;
    return work;
  }
  resume(lease: BodyLease | null = this.pausedLease): boolean {
    if (!lease || this.pausedLease !== lease) return false;
    // If another lease or revoke is transiently active, keep pausedLease intact and decline cleanly
    // rather than permanently aborting the paused foreground job.
    if (!this.dirty && !lease.signal.aborted && lease.epoch === this.body.epoch && (this.lease || this.revoking)) {
      return false;
    }
    this.pausedLease = null;
    const resolve = lease.pauseResolve;
    lease.pausePromise = null;
    lease.pauseResolve = null;
    if (!this.dirty && !this.lease && !this.revoking && !lease.signal.aborted && lease.epoch === this.body.epoch) {
      lease.revokeReason = null;
      this.lease = lease;
      this.onTrace?.({
        cat: 'lease',
        event: 'resume',
        epoch: lease.epoch,
        job_id: lease.jobId,
        request_id: lease.requestId,
        ok: true,
        detail: { owner: lease.jobId, tier: lease.tier },
      });
      resolve?.();
      return true;
    }
    lease.revoked = true;
    if (!lease.revokeReason || lease.revokeReason === REVOKE_REASONS.PREEMPTED) {
      lease.revokeReason = this.dirty
        ? REVOKE_REASONS.PHYSICAL_FAILURE
        : (lease.epoch !== this.body?.epoch ? REVOKE_REASONS.STALE : REVOKE_REASONS.STOPPED);
    }
    this.onTrace?.({
      cat: 'lease',
      event: 'resume',
      level: 'warn',
      epoch: lease.epoch,
      job_id: lease.jobId,
      request_id: lease.requestId,
      ok: false,
      reason: lease.revokeReason,
      detail: { owner: lease.jobId, tier: lease.tier },
    });
    lease.controller.abort();
    resolve?.();
    return false;
  }
  release(lease: BodyLease | null): void {
    if (!lease || lease.write || lease.cleanup) return;
    if (lease === this.lease) {
      lease.revoked = true;
      lease.foregroundRetreat = null;
      lease.foregroundRetreatDimension = null;
      lease.controller.abort();
      this.lease = null;
      this.onAvailable?.();
    } else if (lease === this.pausedLease) {
      lease.revoked = true;
      lease.foregroundRetreat = null;
      lease.foregroundRetreatDimension = null;
      lease.controller.abort();
      this.pausedLease = null;
      const resolve = lease.pauseResolve;
      lease.pausePromise = null;
      lease.pauseResolve = null;
      resolve?.();
    }
  }
  private _abortActiveDrain(): void {
    for (const l of [this.lease, this.pausedLease]) {
      if (l?.drainAbortController && !l.drainAbortController.signal.aborted) {
        l.drainAbortController.abort();
      }
      if (l?.writeController && !l.writeController.signal.aborted) {
        l.writeController._revokeReason ??= l.revokeReason ?? REVOKE_REASONS.PREEMPTED;
        l.writeController.abort(new ContractError(E.INTERRUPTED, 'Body lease revoked.'));
      }
    }
  }
  revoke(lease: BodyLease | null = this.lease, { preserveOverlay = false, reason }: { preserveOverlay?: boolean; reason?: string } = {}): Promise<void> {
    if (!lease) return Promise.resolve();
    if (lease.cleanup) return lease.cleanup;
    const isActive = lease === this.lease;
    const isPaused = lease === this.pausedLease;
    if (!isActive && !isPaused) return Promise.resolve();
    this._abortActiveDrain();
    const resolvedReason: RevokeReason = VALID_REVOKE_REASONS.has(reason as string)
      ? (reason as RevokeReason)
      : (lease.epoch !== this.body?.epoch
          ? REVOKE_REASONS.STALE
          : (this.dirty ? REVOKE_REASONS.PHYSICAL_FAILURE : REVOKE_REASONS.STOPPED));
    lease.revoked = true;
    lease.revokeReason = resolvedReason;
    lease.foregroundRetreat = null;
    lease.foregroundRetreatDimension = null;
    this.onTrace?.({
      cat: 'lease',
      event: 'revoke',
      level: resolvedReason === REVOKE_REASONS.PHYSICAL_FAILURE ? 'warn' : 'info',
      epoch: lease.epoch,
      job_id: lease.jobId,
      request_id: lease.requestId,
      ok: resolvedReason !== REVOKE_REASONS.PHYSICAL_FAILURE,
      reason: resolvedReason,
      detail: { owner: lease.jobId, tier: lease.tier, preserveOverlay },
    });
    if (lease.writeController && !lease.writeController._revokeReason) {
      lease.writeController._revokeReason = resolvedReason;
    }
    const abortReasonErr = resolvedReason === REVOKE_REASONS.TIMEOUT
      ? new ContractError(E.TIMEOUT, 'Body lease timed out.')
      : undefined;
    lease.controller.abort(abortReasonErr);
    const pending = lease.write;
    if (isPaused && preserveOverlay) {
      if (this.pausedLease === lease) this.pausedLease = null;
      const resolve = lease.pauseResolve;
      lease.pausePromise = null;
      lease.pauseResolve = null;
      resolve?.();
      const work = pending
        ? (async () => {
            let timer: ReturnType<typeof setTimeout> | undefined;
            try {
              await Promise.race([
                pending.catch(() => {}),
                new Promise((_, reject) => {
                  timer = setTimeout(() => reject(new Error('Body cleanup deadline expired.')), this.cleanupMs);
                }),
              ]);
            } catch (err: unknown) {
              const msg = getErrorMessage(err);
              this.markDirty(msg || 'revoke_overlay_cleanup_failed', lease);
              lease.revokeReason = REVOKE_REASONS.PHYSICAL_FAILURE;
              throw new ContractError(E.BODY_DIRTY, msg, { details: { effects: 'unknown' } });
            } finally {
              clearTimeout(timer);
            }
          })()
        : Promise.resolve();
      lease.cleanup = work;
      return work;
    }
    const overlay = isPaused && this.lease && this.lease !== lease ? this.lease : null;
    if (overlay) {
      overlay.revoked = true;
      overlay.revokeReason = resolvedReason;
      overlay.controller.abort(abortReasonErr);
    }
    const overlayPending = overlay?.write;
    const priorRevoking = this.revoking;
    let work!: Promise<void>;
    work = (async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        if (priorRevoking) await priorRevoking.catch(() => {});
        const [clean] = await Promise.race<[unknown, unknown, unknown]>([
          Promise.all([
            Promise.resolve().then(() => this.body.stopControls?.()),
            pending?.catch(() => {}),
            overlayPending?.catch(() => {}),
          ]),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('Body cleanup deadline expired.')), this.cleanupMs);
          }),
        ]);
        if (clean !== true) throw new Error('Body did not acknowledge stop.');
      } catch (err: unknown) {
        if (await this._attemptSoftReset(lease, [pending, overlayPending], 'revoke')) {
          return;
        }
        const msg = getErrorMessage(err);
        this.markDirty(msg || 'revoke_cleanup_failed', lease);
        lease.revokeReason = REVOKE_REASONS.PHYSICAL_FAILURE;
        if (overlay) overlay.revokeReason = REVOKE_REASONS.PHYSICAL_FAILURE;
        throw new ContractError(E.BODY_DIRTY, msg, { details: { effects: 'unknown' } });
      } finally {
        clearTimeout(timer);
        if (overlay && this.lease === overlay) this.lease = null;
        if (this.lease === lease) this.lease = null;
        if (this.pausedLease === lease) this.pausedLease = null;
        const resolve = lease.pauseResolve;
        lease.pausePromise = null;
        lease.pauseResolve = null;
        resolve?.();
        if (this.revoking === work) this.revoking = null;
        this.onAvailable?.();
      }
    })();
    lease.cleanup = work;
    if (overlay && !overlay.cleanup) overlay.cleanup = work;
    this.revoking = work;
    return work;
  }
  async waitUntilClear() {
    if (this.revoking) await this.revoking.catch(() => {});
  }
}
