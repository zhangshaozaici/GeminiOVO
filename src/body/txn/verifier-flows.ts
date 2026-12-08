import { ContractError, ERROR_CODES as E, EFFECT_CERTAINTY as FX } from '../../contracts/index.js';
import type { UnknownRecord, Vec3Like } from '../protocol/types.js';
import { asRecord, asString } from '../protocol/types.js';
import {
  brokenBy,
  cellKey,
  guardBeforeWrite,
  inScope,
  matchesState,
  notSent,
  occupiedByEntity,
  placementCells,
  uncertain,
  type BlockPacketLike,
  type GeometryUncertainEntry,
  type PlacementResult,
  type PlacementVerifierBodyLike,
  type UncertainCellSet,
  type VerifyDigOptions,
  type VerifyPlaceOptions,
  type VerifyPlacementContext,
  type VerifyPlacementOptions,
  type VerifyPlacementPacket,
  type WriteFenceEntry,
} from './verifier-types.js';
import type { InvTokenPool } from './inv-token-pool.js';

export interface VerifierFlowHost {
  readonly body: PlacementVerifierBodyLike;
  readonly timeoutMs: number;
  readonly digConfirmTimeoutMs: number;
  readonly uncertainCells: UncertainCellSet;
  readonly writes: Map<string, WriteFenceEntry>;
  readonly geometryUncertain: Map<string, GeometryUncertainEntry>;
  readonly tokenPool: InvTokenPool;
  nextWriteSeq(): number;
  pruneExpired(): number;
  reserve(entry: WriteFenceEntry): void;
  release(entry: WriteFenceEntry, releaseReason?: string): void;
  hold(entry: WriteFenceEntry, error: unknown): void;
  setGeometryEntry(k: string, opts?: {
    pos?: Vec3Like | null;
    epoch?: number;
    dimension?: string | null;
    entryRef?: WriteFenceEntry | null;
    active?: boolean;
    at?: number | null;
    ttlMs?: number | null;
    matcher?: ((packet: BlockPacketLike) => boolean) | null;
  }): void;
  syncBlockListener(): void;
  completePlacement(entry: WriteFenceEntry, observedFootprint?: boolean): boolean;
}

export interface PlacementVerifierPlaceLike {
  place(opts: VerifyPlaceOptions, send: (input: unknown) => unknown): Promise<PlacementResult>;
}

// Both ordinary placement and traversal scaffolding enter the same dispatch
// boundary. The witness must be built synchronously before the write window.
export function verifyPlacement(
  body: PlacementVerifierBodyLike,
  verifier: PlacementVerifierPlaceLike,
  packet: VerifyPlacementPacket,
  ctx: VerifyPlacementContext,
  { authorize, expectedStates, expectedProps, receiptScope, prepareInput, footprint }: VerifyPlacementOptions = {},
): Promise<PlacementResult> {
  const { pos } = packet;
  const block = packet.block ?? '';
  const epoch = packet.epoch ?? body.epoch;
  return verifier.place({
    epoch,
    pos,
    expectedState: block,
    expectedStates,
    expectedProps,
    receiptScope,
    footprint,
    before: body.authoritativeCount(block),
    startSeq: body.authoritativeInventorySeq(),
    signal: ctx.signal,
    mutationRecord: ctx.mutationRecord,
    softYieldSignal: ctx.softYieldSignal,
    beforeSend: () => {
      const occupy = (target: Vec3Like, states: unknown[]) => {
        if (states.some((s) => occupiedByEntity(body, target, s))) {
          throw notSent(new ContractError(E.BODY_BUSY, 'An entity occupies the placement cell.', {
            details: { pos: target, reason: 'occupied_by_entity' },
          }));
        }
      };
      ctx.guard();
      if (footprint) {
        for (const spec of footprint) {
          if (body.authorize) body.authorize('place', spec.pos);
          else if (!authorize) throw new ContractError(E.POLICY_DENIED, 'Placement footprint has no block policy.');
          authorize?.(spec.pos);
          const states = spec.allowedStateIds
            ? [...spec.allowedStateIds].map(stateId => ({ stateId }))
            : spec.expectedStates.map((name) => ({ name, properties: spec.expectedProps }));
          occupy(spec.pos, states);
        }
      } else {
        authorize?.();
        occupy(pos, [block]);
      }
      return prepareInput ? prepareInput() : body.placementInput?.(packet, ctx);
    },
  }, (send) => (typeof send === 'function' ? (send as () => unknown)() : body.sendPlacement?.(packet, ctx)));
}

export async function runVerifyDigFlow(
  host: VerifierFlowHost,
  { epoch, pos, prevStateId, signal, beforeSend, receiptScope, mutationRecord }: VerifyDigOptions,
  send: (input: unknown) => unknown,
  afterBreak?: () => unknown,
): Promise<void> {
  const body = host.body;
  const key = cellKey(pos);
  try { guardBeforeWrite(body, epoch, signal); } catch (err) { throw notSent(err); }
  const dimension = body.dimension?.();
  const stillScoped = () => dimension == null || body.dimension?.() === dimension;
  const scope = (packet: BlockPacketLike) =>
    stillScoped() && (dimension == null || packet.dimension == null || packet.dimension === dimension) &&
    (!receiptScope || receiptScope(packet));
  const EXPIRED_SENTINEL = Symbol('dig_expired');
  const changed = Promise.withResolvers<void>();
  const expired = Promise.withResolvers<symbol>();
  const onExpired = () => expired.resolve(EXPIRED_SENTINEL);
  const entry: WriteFenceEntry = {
    epoch,
    pos,
    key,
    keys: [key],
    prevStateId,
    changed,
    receiptScope: scope,
    revoke: onExpired,
    sent: false,
    receipt: null,
    mutationRecord,
    writeSeq: host.nextWriteSeq(),
  };
  const checkLease = () => {
    if (entry.revokedReason || body.epoch !== epoch || !stillScoped() || (signal?.aborted && !entry.receipt)) {
      throw uncertain(pos, entry.revokedReason ? `Dig lease revoked (${entry.revokedReason}).` : 'Dig lease expired.');
    }
  };
  host.reserve(entry);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let broken = false;
  const checkBreak = () => {
    checkLease();
    if (!entry.receipt) throw uncertain(pos, 'Dig confirmation timed out.');
    if (!brokenBy(entry.receipt, prevStateId)) {
      if (prevStateId != null && entry.receipt.stateId === prevStateId) {
        entry.intactConfirmed = true;
      }
      throw uncertain(pos, 'Server did not confirm the block was broken.');
    }
  };
  signal?.addEventListener('abort', onExpired, { once: true });
  try {
    let input: unknown;
    try {
      input = beforeSend?.();
      guardBeforeWrite(body, epoch, signal);
      if (!stillScoped()) throw new ContractError(E.EPOCH_STALE, 'Dig world changed before dispatch.');
    } catch (err) { throw notSent(err); }
    try {
      entry.sent = true;
      host.setGeometryEntry(key, { pos, entryRef: entry, active: true, epoch, dimension });
      entry.mutation = mutationRecord?.beginMutation({ kind: 'block', cellKey: key });
      const sendPromise = Promise.resolve(send(input));
      sendPromise.catch(() => {});
      const raceResult = await Promise.race([sendPromise, expired.promise]);
      if (raceResult === false) {
        throw notSent(new ContractError(E.INTERRUPTED, 'Dig input was declined.'));
      }
      if (raceResult === EXPIRED_SENTINEL && signal?.aborted) {
        let abortGraceTimer: ReturnType<typeof setTimeout> | undefined;
        try {
          const settled = await Promise.race([
            sendPromise,
            new Promise<symbol>((resolve) => {
              abortGraceTimer = setTimeout(() => resolve(EXPIRED_SENTINEL), 20);
            }),
          ]);
          if (settled === false) {
            throw notSent(new ContractError(E.INTERRUPTED, 'Dig input was declined.'));
          }
        } finally {
          clearTimeout(abortGraceTimer);
        }
      }
    } catch (err: unknown) {
      const errRec = asRecord(err);
      const errDetails = asRecord(errRec?.details);
      const cleanPreCommit = Boolean(
        errDetails?.dispatch === 'notSent' ||
        (errDetails?.effects === FX.CONFIRMED &&
          (errDetails?.reason === 'aborted_clean' || errDetails?.rejected === true)),
      );
      if (cleanPreCommit && (!entry.receipt || !brokenBy(entry.receipt, prevStateId))) {
        if (entry.mutation) mutationRecord?.rejectMutation(entry.mutation, asString(errDetails?.reason) ?? 'not_sent');
        entry.sent = false;
        host.geometryUncertain.delete(key);
        host.syncBlockListener();
        throw err;
      }
      if (!entry.receipt || !brokenBy(entry.receipt, prevStateId)) {
        throw uncertain(pos, asString(errRec?.message) || 'Dig interrupted.');
      }
    }
    checkLease();
    if (!entry.receipt) {
      await Promise.race([
        changed.promise,
        expired.promise,
        new Promise<void>(resolve => { timer = setTimeout(resolve, host.digConfirmTimeoutMs); }),
      ]);
    }
    checkBreak();
    broken = true;
    if (afterBreak) {
      try { await Promise.race([afterBreak(), expired.promise]); }
      finally { broken = false; checkBreak(); broken = true; }
    }
  } catch (err: unknown) {
    const errRec = asRecord(err);
    if (entry.sent && !broken && errRec?.code === E.UNCONFIRMED_EFFECT && epoch === body.epoch && !entry.revokedReason && stillScoped()) {
      host.hold(entry, err);
    }
    throw err;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onExpired);
    mutationRecord?.clearCommitAwaitingAck?.();
    if (broken && entry.mutation) mutationRecord?.confirmMutation(entry.mutation);
    if (!entry.uncertain) host.release(entry);
  }
}

export function runVerifyPlaceFlow(
  host: VerifierFlowHost,
  {
    epoch,
    pos,
    expectedState,
    expectedStates = [expectedState],
    expectedProps = {},
    expectedItem = expectedState,
    before,
    startSeq = host.body.authoritativeInventorySeq(),
    signal,
    softYieldSignal,
    beforeSend,
    observedExisting,
    receiptScope,
    footprint,
    mutationRecord,
  }: VerifyPlaceOptions,
  send: (input: unknown) => unknown,
): Promise<PlacementResult> {
  const body = host.body;
  const key = cellKey(pos);
  const entry: WriteFenceEntry = {
    epoch,
    pos,
    key,
    keys: [],
    expectedItem,
    before,
    startSeq,
    receiptScope,
    matched: new Set(),
    sent: false,
    mutationRecord,
    writeSeq: 0,
  };
  try {
    guardBeforeWrite(body, epoch, signal);
    entry.footprint = placementCells(pos, expectedStates, expectedProps, footprint);
    entry.keys = [...entry.footprint.keys()];
    host.pruneExpired();
    if (observedExisting) {
      const list = Array.isArray(observedExisting) ? observedExisting : [observedExisting];
      const observations = new Map<string, BlockPacketLike>(
        list.filter((p): p is BlockPacketLike & { pos: Vec3Like } => Boolean(p?.pos) && inScope(entry, p))
          .map(p => [cellKey(p.pos), p]),
      );
      const fits = (write: WriteFenceEntry, k: string): boolean => {
        const packet = observations.get(k);
        return Boolean(packet && inScope(write, packet) && matchesState(packet, write.footprint?.get(k)));
      };
      if (entry.keys.every((k) => fits(entry, k))) {
        for (const pending of new Set(entry.keys.map((k) => host.writes.get(k)))) {
          if (!pending?.uncertain || !pending.footprint || !pending.keys.every((k) => fits(pending, k))) continue;
          host.completePlacement(pending, true);
        }
        if (entry.keys.every((k) => !host.writes.has(k) && !host.uncertainCells.has(k))) {
          return Promise.resolve({ pos, block: expectedState, confirmed: false, alreadySatisfied: true, effects: FX.CONFIRMED });
        }
      }
    }
    if (footprint !== undefined || receiptScope) {
      const count = body.authoritativeCount(expectedItem);
      entry.before = before ?? count;
      if (typeof expectedItem !== 'string' || !Number.isSafeInteger(entry.before) || entry.before < 1 || entry.before !== count) {
        throw new ContractError(E.BAD_ARGUMENT, 'No authoritative placement material baseline.');
      }
    }
    host.reserve(entry);
  } catch (err) {
    return Promise.reject(notSent(err));
  }
  return new Promise<PlacementResult>((resolve, reject) => {
    let settled = false;
    const finish = entry.finish = (error?: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', expired);
      mutationRecord?.clearCommitAwaitingAck?.();
      if (error && entry.sent && epoch === body.epoch && !entry.revokedReason) host.hold(entry, error);
      else host.release(entry);
      if (error) reject(error);
      else resolve({ pos, block: expectedState, confirmed: true, effects: FX.CONFIRMED });
    };
    const expired = entry.revoke = () => {
      if (entry.sent) {
        finish(uncertain(pos, entry.revokedReason ? `Placement revoked (${entry.revokedReason}).` : 'Connection changed or placement interrupted.'));
      } else {
        finish(notSent(new ContractError(body.epoch !== epoch ? E.EPOCH_STALE : E.INTERRUPTED, 'Placement revoked before dispatch.')));
      }
    };
    const timer = setTimeout(() => finish(uncertain(pos, 'Server confirmation timed out.')), host.timeoutMs);
    signal?.addEventListener('abort', expired, { once: true });
    let input: unknown;
    try {
      input = beforeSend?.();
      guardBeforeWrite(body, epoch, signal);
      if (softYieldSignal?.aborted) {
        const raw = softYieldSignal.reason;
        if (raw instanceof ContractError) throw raw;
        const rawRec = asRecord(raw);
        const reasonStr = typeof raw === 'string'
          ? raw
          : (asString(rawRec?.reason) ?? 'yielded_to_owner');
        const msg = typeof raw === 'string'
          ? raw
          : (asString(rawRec?.message) ?? 'Placement yielded to owner before dispatch.');
        throw new ContractError(E.INTERRUPTED, msg, {
          details: {
            ...(rawRec && !(raw instanceof Error) ? rawRec : {}),
            reason: reasonStr,
            dispatch: 'notSent',
            wholeCallNotSent: true,
            effects: FX.CONFIRMED,
          },
        });
      }
      const provider = host.tokenPool.slotSnapshotProvider;
      if (provider && entry.before !== undefined) {
        host.tokenPool.collectTokens(provider);
        entry.startTokenSeq = host.tokenPool.tokenSeq;
      }
    } catch (err) { finish(notSent(err)); return; }
    if (settled) return;
    const failSend = (err: unknown) => {
      if (settled) return;
      const errRec = asRecord(err);
      const errDetails = asRecord(errRec?.details);
      if (errDetails?.dispatch === 'notSent') {
        if (entry.mutation) mutationRecord?.rejectMutation(entry.mutation, asString(errDetails.reason) ?? 'not_sent');
        entry.sent = false;
        finish(err);
      } else {
        finish(uncertain(pos, asString(errRec?.message) || 'Placement interrupted.'));
      }
    };
    try {
      entry.sent = true;
      for (const k of entry.keys) {
        host.setGeometryEntry(k, {
          pos: entry.footprint?.get(k)?.pos ?? pos,
          entryRef: entry,
          active: true,
          epoch,
        });
      }
      entry.mutation = mutationRecord?.beginMutation({ kind: 'block', cellKey: key });
      mutationRecord?.markCommitAwaitingAck?.();
      Promise.resolve(send(input)).then(sent => {
        if (sent === false) failSend(notSent(new ContractError(E.INTERRUPTED, 'Placement input was declined.')));
      }, failSend);
    } catch (err) { failSend(err); }
  });
}
