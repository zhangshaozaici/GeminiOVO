import type { UnknownRecord, Vec3Like } from '../protocol/types.js';
import { asRecord } from '../protocol/types.js';
import {
  brokenBy,
  brokenStates,
  cellKey,
  inScope,
  matchesState,
  readLiveBlockCell,
  resolveBodyBot,
  uncertain,
  type BlockPacketLike,
  type GeometryUncertainEntry,
  type InvTokenEntry,
  type LateMatchResult,
  type PlacementVerifierBodyLike,
  type WriteFenceEntry,
} from './verifier-types.js';

export interface FenceReconcileHost {
  readonly body: PlacementVerifierBodyLike;
  readonly uncertainTtlMs: number;
  readonly writes: Map<string, WriteFenceEntry>;
  readonly heldEntries: Set<WriteFenceEntry>;
  readonly geometryUncertain: Map<string, GeometryUncertainEntry>;
  clock(): number;
  safeBodyDimension(): string | null;
  isPruning(): boolean;
  setPruning(v: boolean): void;
  isReconciling(): boolean;
  setReconciling(v: boolean): void;
  peekExternalInvTokens(opts?: { sinceTokenId?: number }): InvTokenEntry[];
  claimExternalInvTokens(tokens: InvTokenEntry[] | null | undefined): void;
  consumeMatchedResult(res: boolean | LateMatchResult | null | undefined, entry: WriteFenceEntry): boolean;
  completePlacement(entry: WriteFenceEntry, observedFootprint?: boolean): boolean;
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
  release(entry: WriteFenceEntry, releaseReason?: string): void;
  syncBlockListener(): void;
  syncPruneTimer(): void;
  emitTrace(event: string, opts?: {
    level?: string;
    ok?: boolean | null;
    reason?: string | null;
    detail?: Record<string, unknown> | null;
  }): void;
}

/**
 * Dynamically expires and reconciles held uncertain fences whose TTL has elapsed
 * without touching actively in-flight write reservations.
 */
export function pruneExpiredFences(host: FenceReconcileHost, now: number): number {
  if (host.isPruning()) return 0;
  if (host.heldEntries.size === 0 && host.geometryUncertain.size === 0) return 0;
  host.setPruning(true);
  let released = 0;
  try {
    for (const entry of [...host.heldEntries]) {
      if (!entry.uncertain || host.writes.get(entry.key) !== entry) {
        host.heldEntries.delete(entry);
        continue;
      }
      const ttl = entry.uncertainTtlMs ?? host.uncertainTtlMs;
      if (!Number.isFinite(ttl) || ttl < 0) continue;
      if (typeof entry.uncertainAt !== 'number' || !Number.isFinite(entry.uncertainAt) || now - entry.uncertainAt < ttl) {
        continue;
      }
      if (entry.external) {
        const live = readLiveBlockCell(host.body, entry.pos);
        const hasLiveWorld = Boolean(resolveBodyBot(host.body)?.world);
        const hadConflict = Boolean((entry.rolledBackGeoKeys?.size ?? 0) > 0);
        let rollbackThrew = false;
        let settledMutation = false;
        if (live?.loaded && typeof entry.onLateRollback === 'function') {
          try {
            if (
              entry.onLateRollback({
                epoch: entry.epoch,
                pos: entry.pos,
                state: live.name,
                stateId: live.stateId,
              }) === true &&
              entry.mutation
            ) {
              entry.mutationRecord?.rejectMutation(entry.mutation, 'ttl_reconciled_rollback');
              settledMutation = true;
            }
          } catch {
            rollbackThrew = true;
            /* keep mutation unsettled if rollback predicate throws */
          }
        }
        if (
          !settledMutation &&
          !rollbackThrew &&
          entry.mutation?.status === 'pending' &&
          live?.loaded &&
          typeof entry.onLateBlock === 'function'
        ) {
          try {
            const res = entry.onLateBlock(
              {
                epoch: entry.epoch,
                pos: entry.pos,
                state: live.name,
                rawName: live.name,
                stateId: live.stateId,
                properties: live.properties ?? {},
              },
              () => host.peekExternalInvTokens({ sinceTokenId: entry.startTokenSeq ?? 0 }),
            );
            if (res === true || (typeof res === 'object' && res?.matched === true)) {
              if (res !== true && res.consumedTokens) host.claimExternalInvTokens(res.consumedTokens);
              entry.mutationRecord?.confirmMutation(entry.mutation);
              settledMutation = true;
            }
          } catch { /* ignore late block matcher errors during TTL reconciliation */ }
        }
        if (
          !settledMutation &&
          !rollbackThrew &&
          !hadConflict &&
          entry.mutation?.status === 'pending' &&
          (!hasLiveWorld || live?.loaded)
        ) {
          entry.mutationRecord?.rejectMutation(entry.mutation, 'ttl_expired');
        }
      } else if (!entry.footprint) {
        const live = readLiveBlockCell(host.body, entry.pos);
        if (
          live?.loaded &&
          live.name != null &&
          brokenStates.has(live.name) &&
          (entry.prevStateId == null || live.stateId !== entry.prevStateId)
        ) {
          if (entry.mutation) entry.mutationRecord?.confirmMutation(entry.mutation);
        } else if (live?.loaded && entry.prevStateId != null && live.stateId === entry.prevStateId) {
          if (entry.mutation) entry.mutationRecord?.rejectMutation(entry.mutation, 'ttl_reconciled_unchanged');
        }
      } else {
        let allMatched = entry.footprint.size > 0;
        for (const spec of entry.footprint.values()) {
          if (Object.keys(spec.expectedProps ?? {}).length > 0) {
            allMatched = false;
            break;
          }
          const cellLive = readLiveBlockCell(host.body, spec.pos);
          if (
            !cellLive?.loaded ||
            cellLive.name == null ||
            !spec.expectedStates.includes(cellLive.name) ||
            (spec.allowedStateIds && (cellLive.stateId == null || !spec.allowedStateIds.has(cellLive.stateId)))
          ) {
            allMatched = false;
            break;
          }
        }
        if (allMatched && entry.mutation) {
          entry.mutationRecord?.confirmMutation(entry.mutation);
        }
      }
      host.emitTrace('fence.expire', {
        level: 'warn',
        ok: false,
        reason: 'ttl_expired',
        detail: {
          key: entry.key,
          keys: entry.keys?.length ?? 1,
          kind: entry.external ? 'external' : entry.footprint ? 'place' : 'dig',
          ageMs: typeof entry.uncertainAt === 'number' && Number.isFinite(entry.uncertainAt) ? Math.max(0, now - entry.uncertainAt) : null,
        },
      });
      host.release(entry, 'ttl_expired');
      released++;
    }
    const curDim = host.safeBodyDimension();
    for (const [k, geo] of [...host.geometryUncertain]) {
      if (geo.epoch !== host.body.epoch || (geo.dimension != null && curDim != null && geo.dimension !== curDim)) {
        host.geometryUncertain.delete(k);
        continue;
      }
      if (geo.active && geo.entryRef && host.writes.get(k) === geo.entryRef && !geo.entryRef.uncertain) {
        continue;
      }
      const ttl = geo.ttlMs ?? host.uncertainTtlMs;
      if (!Number.isFinite(ttl) || ttl < 0) continue;
      if (typeof geo.at === 'number' && Number.isFinite(geo.at) && now - geo.at >= ttl) {
        host.geometryUncertain.delete(k);
      }
    }
  } finally {
    host.setPruning(false);
    host.syncBlockListener();
    host.syncPruneTimer();
  }
  return released;
}

/**
 * Attempts fast live-chunk reconciliation for a held uncertain fence BEFORE TTL expiry
 * so coalesced chunk/block updates clear stale fences without causing write_fence lockouts.
 */
export function tryLiveReconcileFence(host: FenceReconcileHost, entry: WriteFenceEntry | null | undefined): boolean {
  if (host.isPruning() || host.isReconciling()) return false;
  if (!entry || !entry.uncertain || host.writes.get(entry.key) !== entry || entry.epoch !== host.body.epoch) {
    return false;
  }
  host.setReconciling(true);
  try {
    if (entry.external) {
      const live = readLiveBlockCell(host.body, entry.pos);
      if (live?.loaded && typeof entry.onLateBlock === 'function') {
        try {
          const res = entry.onLateBlock(
            {
              epoch: entry.epoch,
              pos: entry.pos,
              state: live.name,
              rawName: live.name,
              stateId: live.stateId,
              properties: live.properties ?? {},
              liveProbe: true,
            },
            () => host.peekExternalInvTokens({ sinceTokenId: entry.startTokenSeq ?? 0 }),
          );
          if (host.consumeMatchedResult(res, entry)) return true;
        } catch { /* keep fence held if matcher throws */ }
      }
      return false;
    }
    if (!entry.footprint) {
      const live = readLiveBlockCell(host.body, entry.pos);
      if (
        live?.loaded &&
        live.name != null &&
        brokenStates.has(live.name) &&
        (entry.prevStateId == null || live.stateId !== entry.prevStateId)
      ) {
        if (entry.mutation) entry.mutationRecord?.confirmMutation(entry.mutation);
        host.release(entry, 'live_reconciled');
        return true;
      }
      return false;
    }
    if (entry.footprint.size === 0) return false;
    for (const spec of entry.footprint.values()) {
      const cellLive = readLiveBlockCell(host.body, spec.pos);
      if (
        !cellLive?.loaded ||
        cellLive.name == null ||
        !spec.expectedStates.includes(cellLive.name) ||
        (spec.allowedStateIds && (cellLive.stateId == null || !spec.allowedStateIds.has(cellLive.stateId))) ||
        !Object.entries(spec.expectedProps ?? {}).every(([pk, pv]) => cellLive.properties?.[pk] === pv)
      ) {
        return false;
      }
    }
    return host.completePlacement(entry, true);
  } finally {
    host.setReconciling(false);
  }
}

export function handleObservedBlockPacket(host: FenceReconcileHost, rawPacket: unknown): void {
  const packet = asRecord(rawPacket) as BlockPacketLike | null;
  if (!packet?.pos || packet.epoch !== host.body.epoch) return;
  const key = cellKey(packet.pos);
  const entry = host.writes.get(key);
  if (!entry) {
    const geo = host.geometryUncertain.get(key);
    if (
      geo &&
      geo.epoch === host.body.epoch &&
      (geo.dimension == null || packet.dimension == null || packet.dimension === geo.dimension) &&
      (!geo.matcher || geo.matcher(packet))
    ) {
      host.geometryUncertain.delete(key);
      host.syncBlockListener();
    }
    return;
  }
  if (!entry.sent || !inScope(entry, packet)) return;
  if (entry.external) {
    if (entry.uncertain && typeof entry.onLateRollback === 'function') {
      try {
        if (entry.onLateRollback(packet) === true) {
          if (entry.mutation) entry.mutationRecord?.rejectMutation(entry.mutation, 'rejected_by_server');
          host.release(entry, 'rejected_by_server');
          return;
        }
      } catch { /* ignore rollback matcher errors */ }
    }
    if (entry.uncertain && typeof entry.onLateBlock === 'function') {
      try {
        const res = entry.onLateBlock(packet, () =>
          host.peekExternalInvTokens({ sinceTokenId: entry.startTokenSeq ?? 0 }),
        );
        host.consumeMatchedResult(res, entry);
      } catch { /* keep fence held if matcher fails */ }
    }
    return;
  }
  if (!entry.footprint) {
    if (entry.uncertain) {
      if (brokenBy(packet, entry.prevStateId)) {
        if (entry.mutation && entry.mutation.status === 'pending') entry.mutationRecord?.confirmMutation(entry.mutation);
        host.release(entry, 'late_confirmed');
      } else if (entry.prevStateId != null && packet.stateId === entry.prevStateId) {
        entry.intactConfirmed = true;
        if (entry.mutation && entry.mutation.status === 'pending') entry.mutationRecord?.rejectMutation(entry.mutation, 'dig_confirm_timeout');
        host.release(entry, 'late_intact_confirmed');
      }
    } else {
      entry.receipt = packet;
      entry.changed?.resolve();
      if (brokenBy(packet, entry.prevStateId)) {
        host.geometryUncertain.delete(key);
        host.syncBlockListener();
      } else {
        host.setGeometryEntry(key, {
          pos: entry.pos,
          entryRef: entry,
          active: true,
          epoch: entry.epoch,
        });
      }
    }
    return;
  }
  if (matchesState(packet, entry.footprint.get(key))) {
    entry.matched?.add(key);
    host.geometryUncertain.delete(key);
    host.syncBlockListener();
    host.completePlacement(entry);
  } else {
    entry.matched?.delete(key); // A rollback invalidates the earlier witness for this cell.
    host.setGeometryEntry(key, {
      pos: entry.footprint.get(key)?.pos ?? entry.pos,
      entryRef: entry,
      active: !entry.uncertain,
      at: entry.uncertainAt ?? host.clock(),
      ttlMs: entry.uncertainTtlMs ?? host.uncertainTtlMs,
      epoch: entry.epoch,
    });
    if (!entry.uncertain) entry.finish?.(uncertain(packet.pos, 'Server did not confirm the expected block.'));
  }
}

/**
 * Bounded server-confirmed reconciliation after a dig confirmation timeout/mismatch.
 */
export async function reconcileUncertainDigFence(
  host: FenceReconcileHost,
  {
    epoch,
    pos,
    prevStateId,
    signal,
  }: {
    epoch: number;
    pos: Vec3Like;
    prevStateId?: number | null;
    signal?: AbortSignal | null;
  },
): Promise<{ outcome: 'broken' | 'intact' | 'unknown'; stateId?: number | null; state?: string | null }> {
  const key = cellKey(pos);
  const entry = host.writes.get(key);
  if (!entry || !entry.uncertain || entry.footprint || entry.external || entry.epoch !== epoch || host.body.epoch !== epoch) {
    return { outcome: 'unknown' };
  }
  const expectedPrevStateId = entry.prevStateId ?? prevStateId;
  if (entry.intactConfirmed) {
    if (entry.mutation && entry.mutation.status === 'pending') entry.mutationRecord?.rejectMutation(entry.mutation, 'dig_confirm_timeout');
    host.release(entry, 'reconciled_intact');
    return { outcome: 'intact', stateId: expectedPrevStateId ?? null };
  }
  const ttlMs = Math.max(0, entry.uncertainTtlMs ?? host.uncertainTtlMs);
  const elapsed = Math.max(0, host.clock() - (entry.uncertainAt ?? host.clock()));
  const remainingTtl = Math.max(0, ttlMs - elapsed);
  const waitMs = Math.min(200, Math.floor(remainingTtl / 3));
  if (waitMs > 0 && !signal?.aborted) {
    await new Promise<void>((resolve) => {
      let done = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      let checkTimer: ReturnType<typeof setTimeout> | null = null;
      const isResolved = () =>
        host.writes.get(key) !== entry || entry.intactConfirmed || Boolean(entry.revokedReason) || host.body.epoch !== epoch;
      const finish = () => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        if (checkTimer) clearTimeout(checkTimer);
        signal?.removeEventListener('abort', finish);
        host.body.off?.('serverBlock', onServerBlock);
        resolve();
      };
      const onServerBlock = () => {
        if (isResolved()) finish();
      };
      const scheduleCheck = () => {
        if (done) return;
        checkTimer = setTimeout(() => {
          checkTimer = null;
          if (done) return;
          if (isResolved()) finish();
          else scheduleCheck();
        }, 20);
        checkTimer.unref?.();
      };
      signal?.addEventListener('abort', finish, { once: true });
      host.body.on?.('serverBlock', onServerBlock);
      // Keep the bounded <=200ms awaited deadline timer ref'd so Node 22 does not
      // resolve the event loop early while a caller is awaiting reconciliation.
      timer = setTimeout(finish, waitMs);
      scheduleCheck();
    });
  }
  if (signal?.aborted || host.body.epoch !== epoch || entry.revokedReason) {
    return { outcome: 'unknown' };
  }
  if (entry.mutation?.status === 'confirmed') {
    const liveNow = readLiveBlockCell(host.body, pos);
    return { outcome: 'broken', stateId: liveNow?.stateId ?? null, state: liveNow?.name ?? null };
  }
  if (entry.intactConfirmed) {
    if (entry.mutation && entry.mutation.status === 'pending') entry.mutationRecord?.rejectMutation(entry.mutation, 'dig_confirm_timeout');
    if (host.writes.get(key) === entry) host.release(entry, 'reconciled_intact');
    return { outcome: 'intact', stateId: expectedPrevStateId ?? null };
  }
  if (host.writes.get(key) !== entry) {
    const liveAfter = readLiveBlockCell(host.body, pos);
    if (liveAfter?.loaded && liveAfter.name != null && brokenStates.has(liveAfter.name) &&
        (expectedPrevStateId == null || liveAfter.stateId !== expectedPrevStateId)) {
      if (entry.mutation && entry.mutation.status === 'pending') entry.mutationRecord?.confirmMutation(entry.mutation);
      return { outcome: 'broken', stateId: liveAfter.stateId, state: liveAfter.name };
    }
    return { outcome: 'unknown' };
  }
  if (tryLiveReconcileFence(host, entry)) {
    const liveBroken = readLiveBlockCell(host.body, pos);
    return { outcome: 'broken', stateId: liveBroken?.stateId ?? null, state: liveBroken?.name ?? null };
  }
  return { outcome: 'unknown' };
}
