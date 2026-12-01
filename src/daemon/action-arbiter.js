import { classifyReceipt, ContractError, EFFECT_CERTAINTY as FX, ERROR_CODES as E } from '../contracts/index.js';
import { createMutationRecord } from '../body/action-txn.js';
import { AUTONOMY_TIERS } from '../body/autonomy-stack.js';

export const REVOKE_REASONS = Object.freeze({
  PREEMPTED: 'preempted',
  STOPPED: 'stopped',
  STALE: 'stale',
  PHYSICAL_FAILURE: 'physical_failure',
});
const VALID_REVOKE_REASONS = new Set(Object.values(REVOKE_REASONS));

function normalizeRevokeReason(reason, fallback = REVOKE_REASONS.STOPPED) {
  return VALID_REVOKE_REASONS.has(reason) ? reason : fallback;
}

export function withMutationEvidence(receipt, op) {
  const pending = op.mutationRecord.hasPendingMutation();
  const fenced = op.hasActiveWriteFence();
  if (!pending && !fenced) {
    // Missing target damage attribution alone is not an unsettled item or block write.
    if (receipt?.reason === 'unconfirmed_hit' && receipt.shotsFired === 0 && receipt.effects === FX.UNKNOWN &&
      !classifyReceipt({ ...receipt, effects: FX.CONFIRMED }).isUnknown) {
      return { ...receipt, status: 'blocked', effects: FX.CONFIRMED };
    }
    return receipt;
  }
  return { ...receipt, effects: FX.UNKNOWN, dispatch: receipt?.dispatch === 'sent' ? 'sent' : 'inDoubt',
    ...(receipt?.wholeCallNotSent && { wholeCallNotSent: false }),
    ...(pending && { hasPendingMutation: true }), ...(fenced && { fenced: true }) };
}

function pausedReceipt(source, mutationRecord) {
  const { inputsSent, hasConfirmed, observedPose, edits } = mutationRecord.summary();
  const didWrite = hasConfirmed || Object.values(source.edits ?? edits).some(count => count > 0);
  const tracked = didWrite || inputsSent > 0 || observedPose !== null || source.basis === 'observed_pose';
  const receipt = { ...source, status: source.status ?? 'blocked', reason: 'paused_by_reflex',
    ...(source.reason === 'write_fence' && { fenced: true }) };
  const unknown = classifyReceipt({ ...receipt, hasPendingMutation: receipt.hasPendingMutation ?? (tracked ? false : undefined) }).isUnknown;
  return {
    ...receipt,
    effects: unknown ? FX.UNKNOWN : (!didWrite && tracked ? FX.CONFIRMED : source.effects ?? FX.CONFIRMED),
    dispatch: unknown ? (source.dispatch === 'sent' ? 'sent' : 'inDoubt')
      : (didWrite || (!tracked && source.dispatch === 'sent') ? 'sent' : 'notSent'),
    ...(didWrite && source.wholeCallNotSent && { wholeCallNotSent: false }),
    ...(observedPose && !source.pos && { pos: observedPose }),
    ...(Object.keys(edits).length && { edits: { ...edits, ...source.edits } }),
  };
}

// A lease fences both RPC entry and each subsequent physical step inside a compound action.
export class ActionArbiter {
  constructor(body, { cleanupMs = 2000, onAvailable } = {}) {
    this.body = body;
    this.cleanupMs = cleanupMs;
    this.onAvailable = onAvailable;
    this.dirty = false;
    this.lease = null;
    this.pausedLease = null;
    this.revoking = null;
  }

  canPreempt(incomingTier) {
    if (this.dirty || typeof incomingTier !== 'number' || !Number.isFinite(incomingTier)) return false;
    const active = this.lease ?? this.pausedLease;
    if (!active) return true;
    if (active.nonPreemptible || (this.pausedLease && this.pausedLease.nonPreemptible)) return false;
    return incomingTier < active.tier;
  }

  acquire(jobId, epoch, tier = AUTONOMY_TIERS.COGNITIVE_TASK, { nonPreemptible = false, action = null } = {}) {
    if (this.dirty) throw new ContractError(E.BODY_DIRTY, 'Body quarantined; disconnect and establish a fresh connection.');
    if (this.lease || this.revoking) throw new ContractError(E.BODY_BUSY, 'Another job owns the body.');
    if (typeof tier !== 'number' || !Number.isFinite(tier)) {
      throw new ContractError(E.BAD_ARGUMENT, 'BodySlot lease tier must be a finite number.');
    }
    const controller = new AbortController();
    const softYieldController = new AbortController();
    const lease = {
      jobId,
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
    };
    lease.guard = () => {
      if (lease.epoch !== this.body.epoch) throw new ContractError(E.EPOCH_STALE, 'Connection epoch changed.');
      if ((this.lease !== lease && this.pausedLease !== lease) || lease.signal.aborted) {
        throw new ContractError(E.INTERRUPTED, 'Body lease revoked.');
      }
    };
    this.lease = lease;
    return lease;
  }

  requestSoftYield(lease = this.lease, { reason = 'owner_query_yield', querySeq = null } = {}) {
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

  hasActiveWriteFence(mutationRecord) {
    return this.body.verifier?.hasActiveWriteFence?.(mutationRecord) === true;
  }

  async execute(lease, write, operation, op = {}) {
    const mutationRecord = write ? (op.mutationRecord ??= createMutationRecord()) : null;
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
    const writeController = new AbortController();
    const writeSignal = AbortSignal.any([lease.signal, writeController.signal]);
    const writeCtx = {
      ...lease,
      hasActiveWriteFence: op.hasActiveWriteFence,
      signal: writeSignal,
      softYieldSignal: lease.softYieldSignal,
      guard: () => {
        lease.guard();
        if (writeController.signal.aborted) {
          throw new ContractError(E.INTERRUPTED, 'Body write interrupted by reflex.');
        }
      },
    };
    // Reserve before invocation; release only after the adapter has settled.
    const work = Promise.resolve().then(() => { writeCtx.guard(); return operation(writeCtx); });
    lease.write = work;
    lease.writeController = writeController;
    let result;
    let err = null;
    let hasError = false;
    try {
      result = withMutationEvidence(await work, op);
    } catch (e) {
      err = e;
      hasError = true;
      const details = withMutationEvidence(err?.details, op);
      if (details !== err?.details && err instanceof Error) err.details = details;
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
          lease.lastWriteError = err;
          throw err;
        }
        lease.guard();
        throw new ContractError(E.INTERRUPTED, 'Body lease revoked.');
      }
      const wasPreempted = (writeController._revokeReason ?? lease.revokeReason) === REVOKE_REASONS.PREEMPTED;
      if (!hasError) {
        if (
          wasPreempted &&
          result &&
          typeof result === 'object' &&
          ['interrupted', 'aborted', 'paused_by_reflex'].includes(result.reason)
        ) {
          return pausedReceipt(result, mutationRecord);
        }
        return result;
      }
      if (!wasPreempted) {
        lease.lastWriteError = err;
        throw err;
      }
      return pausedReceipt(err?.details ?? {}, mutationRecord);
    }
    if (hasError) {
      lease.lastWriteError = err;
      throw err;
    }
    if (
      lease.revokeReason === REVOKE_REASONS.PREEMPTED &&
      result &&
      typeof result === 'object' &&
      (result.reason === 'interrupted' || result.reason === 'aborted')
    ) {
      return pausedReceipt(result, mutationRecord);
    }
    return result;
  }
  async waitForResume(lease) {
    while (lease.pausePromise) await lease.pausePromise;
    lease.guard();
  }
  suspend(lease = this.lease, { reason = REVOKE_REASONS.PREEMPTED } = {}) {
    if (!lease || lease !== this.lease) return Promise.resolve(false);
    if (this.pausedLease || this.revoking || lease.cleanup) return Promise.resolve(false);
    const suspendReason = normalizeRevokeReason(reason, REVOKE_REASONS.PREEMPTED);
    if (!lease.pausePromise) {
      const pause = Promise.withResolvers();
      lease.pausePromise = pause.promise;
      lease.pauseResolve = pause.resolve;
      lease.pauses++;
    }
    lease.revokeReason = suspendReason;
    this.pausedLease = lease;
    this.lease = null;
    const pending = lease.write;
    if (pending && lease.writeController) {
      lease.writeController._pausedByReflex = true;
      lease.writeController._revokeReason = suspendReason;
      lease.writeController.abort(new ContractError(E.INTERRUPTED, 'Paused by reflex.'));
    }
    const work = (async () => {
      let timer;
      let fastTimer;
      try {
        const fastSettleMs = 150;
        const fastCleanup = async () => {
          let released = false;
          if (typeof this.body.releaseControlKeys === 'function') {
            try {
              const rel = await Promise.resolve().then(() => this.body.releaseControlKeys({ abortDig: true }));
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
            if (settled === true) return true;
          }
          const [clean] = await Promise.all([
            Promise.resolve().then(() => this.body.stopControls()),
            pending?.catch(() => {}),
          ]);
          return clean;
        };
        const clean = await Promise.race([
          fastCleanup(),
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error('Body cleanup deadline expired.')), this.cleanupMs);
          }),
        ]);
        if (clean !== true) throw new Error('Body did not acknowledge stop.');
        return !lease.signal.aborted && lease.epoch === this.body.epoch;
      } catch (err) {
        this.dirty = true;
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
        throw new ContractError(E.BODY_DIRTY, err.message, { details: { effects: 'unknown' } });
      } finally {
        clearTimeout(fastTimer);
        clearTimeout(timer);
        if (this.revoking === work) this.revoking = null;
      }
    })();
    this.revoking = work;
    return work;
  }
  resume(lease = this.pausedLease) {
    if (!lease || this.pausedLease !== lease) return false;
    this.pausedLease = null;
    const resolve = lease.pauseResolve;
    lease.pausePromise = null;
    lease.pauseResolve = null;
    if (!this.dirty && !this.lease && !this.revoking && !lease.signal.aborted && lease.epoch === this.body.epoch) {
      lease.revokeReason = null;
      this.lease = lease;
      resolve?.();
      return true;
    }
    lease.revoked = true;
    if (!lease.revokeReason || lease.revokeReason === REVOKE_REASONS.PREEMPTED) {
      lease.revokeReason = this.dirty
        ? REVOKE_REASONS.PHYSICAL_FAILURE
        : (lease.epoch !== this.body?.epoch ? REVOKE_REASONS.STALE : REVOKE_REASONS.STOPPED);
    }
    lease.controller.abort();
    resolve?.();
    return false;
  }
  release(lease) {
    if (!lease || lease.write || lease.cleanup) return;
    if (lease === this.lease) {
      lease.revoked = true;
      lease.controller.abort();
      this.lease = null;
      this.onAvailable?.();
    } else if (lease === this.pausedLease) {
      lease.revoked = true;
      lease.controller.abort();
      this.pausedLease = null;
      const resolve = lease.pauseResolve;
      lease.pausePromise = null;
      lease.pauseResolve = null;
      resolve?.();
    }
  }
  revoke(lease = this.lease, { preserveOverlay = false, reason } = {}) {
    if (!lease) return Promise.resolve();
    if (lease.cleanup) return lease.cleanup;
    const isActive = lease === this.lease;
    const isPaused = lease === this.pausedLease;
    if (!isActive && !isPaused) return Promise.resolve();
    const resolvedReason = VALID_REVOKE_REASONS.has(reason)
      ? reason
      : (lease.epoch !== this.body?.epoch
          ? REVOKE_REASONS.STALE
          : (this.dirty ? REVOKE_REASONS.PHYSICAL_FAILURE : REVOKE_REASONS.STOPPED));
    lease.revoked = true;
    lease.revokeReason = resolvedReason;
    if (lease.writeController && !lease.writeController._revokeReason) {
      lease.writeController._revokeReason = resolvedReason;
    }
    lease.controller.abort();
    const pending = lease.write;
    if (isPaused && preserveOverlay) {
      if (this.pausedLease === lease) this.pausedLease = null;
      const resolve = lease.pauseResolve;
      lease.pausePromise = null;
      lease.pauseResolve = null;
      resolve?.();
      const work = pending
        ? (async () => {
            let timer;
            try {
              await Promise.race([
                pending.catch(() => {}),
                new Promise((_, reject) => {
                  timer = setTimeout(() => reject(new Error('Body cleanup deadline expired.')), this.cleanupMs);
                }),
              ]);
            } catch (err) {
              this.dirty = true;
              lease.revokeReason = REVOKE_REASONS.PHYSICAL_FAILURE;
              throw new ContractError(E.BODY_DIRTY, err.message, { details: { effects: 'unknown' } });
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
      overlay.controller.abort();
    }
    const overlayPending = overlay?.write;
    const priorRevoking = this.revoking;
    const work = (async () => {
      let timer;
      try {
        if (priorRevoking) await priorRevoking.catch(() => {});
        const [clean] = await Promise.race([
          Promise.all([
            Promise.resolve().then(() => this.body.stopControls()),
            pending?.catch(() => {}),
            overlayPending?.catch(() => {}),
          ]),
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error('Body cleanup deadline expired.')), this.cleanupMs);
          }),
        ]);
        if (clean !== true) throw new Error('Body did not acknowledge stop.');
      } catch (err) {
        this.dirty = true;
        lease.revokeReason = REVOKE_REASONS.PHYSICAL_FAILURE;
        if (overlay) overlay.revokeReason = REVOKE_REASONS.PHYSICAL_FAILURE;
        throw new ContractError(E.BODY_DIRTY, err.message, { details: { effects: 'unknown' } });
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
