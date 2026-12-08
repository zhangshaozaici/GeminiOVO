import { ContractError, ERROR_CODES as E, LIMITS } from '../../contracts/index.js';
import type { UnknownRecord, Vec3Like } from '../protocol/types.js';
import { asRecord, asString } from '../protocol/types.js';
import { offClientPacket, onClientPacket } from '../protocol/protocol-adapter.js';
import {
  UncertainCellSet,
  notSent,
  parseCellKey,
  readLiveBlockCell,
  resolveBodyBot,
  toCellKey,
  uncertain,
  type BlockPacketLike,
  type BodyBotLike,
  type ExternalInvCaptureHandle,
  type GeometryUncertainEntry,
  type InvTokenEntry,
  type LateMatchResult,
  type PlacementResult,
  type PlacementVerifierBodyLike,
  type PlacementVerifierOptions,
  type ReserveExternalWriteOptions,
  type VerifyDigOptions,
  type VerifyPlaceOptions,
  type WriteFenceEntry,
} from './verifier-types.js';
import { InvTokenPool } from './inv-token-pool.js';
import {
  handleObservedBlockPacket,
  pruneExpiredFences,
  reconcileUncertainDigFence,
  tryLiveReconcileFence,
  type FenceReconcileHost,
} from './fence-reconciler.js';
import {
  runVerifyDigFlow,
  runVerifyPlaceFlow,
  verifyPlacement,
  type VerifierFlowHost,
} from './verifier-flows.js';

export { verifyPlacement };

// The adapter emits serverBlock only from inbound authoritative packets, never cache updates.
export class PlacementVerifier {
  #writes = new Map<string, WriteFenceEntry>();
  #heldEntries = new Set<WriteFenceEntry>();
  #geometryUncertain = new Map<string, GeometryUncertainEntry>();
  #placements = new Set<WriteFenceEntry>();
  #externalInvWrites = new Set<WriteFenceEntry>();
  #tokenPool: InvTokenPool;
  #reconcileHost: FenceReconcileHost;
  #flowHost: VerifierFlowHost;
  #writeSeq = 0;
  #blockListening = false;
  #botLifecycleCleanup: (() => void) | null = null;
  #botLifecycleTarget: BodyBotLike | null = null;
  #lastDimension: string | null = null;
  #pruning = false;
  #reconciling = false;
  #pruneTimer: ReturnType<typeof setTimeout> | null = null;
  #pruneTimerIntervalMs = 0;
  #clock: () => number;
  #onEpoch: (epoch: unknown) => void;
  #onDimension: (nextDim: unknown) => void;
  #onDeath: () => void;
  #onLifecycle: (ev: unknown) => void;
  #onChunkUnload: (ev: unknown) => void;
  declare body: PlacementVerifierBodyLike;
  declare timeoutMs: number;
  declare digConfirmTimeoutMs: number;
  declare maxFencedCells: number;
  declare uncertainTtlMs: number;
  declare uncertainCells: UncertainCellSet;
  declare epoch: number;

  constructor(
    body: PlacementVerifierBodyLike,
    {
      timeoutMs = LIMITS.PLACEMENT_CONFIRM_TIMEOUT_MS,
      digConfirmTimeoutMs = 1500,
      maxFencedCells = 128,
      uncertainTtlMs = 600,
      clock = () => Date.now(),
    }: PlacementVerifierOptions = {},
  ) {
    this.body = body;
    this.timeoutMs = Math.min(timeoutMs, LIMITS.PLACEMENT_CONFIRM_TIMEOUT_MS);
    this.digConfirmTimeoutMs = Math.min(digConfirmTimeoutMs, LIMITS.PLACEMENT_CONFIRM_TIMEOUT_MS);
    this.maxFencedCells = maxFencedCells;
    this.uncertainTtlMs = uncertainTtlMs == null ? Infinity : uncertainTtlMs;
    this.#clock = typeof clock === 'function' ? clock : () => Date.now();
    this.uncertainCells = new UncertainCellSet(() => this.pruneExpired());
    this.epoch = body.epoch;
    this.#lastDimension = this.#safeBodyDimension();

    this.#tokenPool = new InvTokenPool({
      body: this.body,
      maxFencedCells: this.maxFencedCells,
      writes: this.#writes,
      placements: this.#placements,
      externalInvWrites: this.#externalInvWrites,
      nextWriteSeq: () => ++this.#writeSeq,
      currentWriteSeq: () => this.#writeSeq,
      safeBodyDimension: () => this.#safeBodyDimension(),
      consumeMatchedResult: (res, entry) => this.#consumeMatchedResult(res, entry),
      completePlacement: (entry, observedFootprint) => this.#completePlacement(entry, observedFootprint),
    });

    this.#reconcileHost = {
      body: this.body,
      uncertainTtlMs: this.uncertainTtlMs,
      writes: this.#writes,
      heldEntries: this.#heldEntries,
      geometryUncertain: this.#geometryUncertain,
      clock: () => this.#clock(),
      safeBodyDimension: () => this.#safeBodyDimension(),
      isPruning: () => this.#pruning,
      setPruning: (v) => { this.#pruning = v; },
      isReconciling: () => this.#reconciling,
      setReconciling: (v) => { this.#reconciling = v; },
      peekExternalInvTokens: (opts) => this.peekExternalInvTokens(opts),
      claimExternalInvTokens: (tokens) => this.claimExternalInvTokens(tokens),
      consumeMatchedResult: (res, entry) => this.#consumeMatchedResult(res, entry),
      completePlacement: (entry, observedFootprint) => this.#completePlacement(entry, observedFootprint),
      setGeometryEntry: (k, opts) => this.#setGeometryEntry(k, opts),
      release: (entry, reason) => this.#release(entry, reason),
      syncBlockListener: () => this.#syncBlockListener(),
      syncPruneTimer: () => this.#syncPruneTimer(),
      emitTrace: (event, opts) => this.#emitTrace(event, opts),
    };

    this.#flowHost = {
      body: this.body,
      timeoutMs: this.timeoutMs,
      digConfirmTimeoutMs: this.digConfirmTimeoutMs,
      uncertainCells: this.uncertainCells,
      writes: this.#writes,
      geometryUncertain: this.#geometryUncertain,
      tokenPool: this.#tokenPool,
      nextWriteSeq: () => ++this.#writeSeq,
      pruneExpired: () => this.pruneExpired(),
      reserve: (entry) => this.#reserve(entry),
      release: (entry, reason) => this.#release(entry, reason),
      hold: (entry, err) => this.#hold(entry, err),
      setGeometryEntry: (k, opts) => this.#setGeometryEntry(k, opts),
      syncBlockListener: () => this.#syncBlockListener(),
      completePlacement: (entry, observedFootprint) => this.#completePlacement(entry, observedFootprint),
    };

    this.#onEpoch = (epoch: unknown) => {
      if (this.epoch === epoch) return;
      if (typeof epoch === 'number') this.epoch = epoch;
      this.#lastDimension = this.#safeBodyDimension() ?? this.#lastDimension;
      this.cleanup('epoch_changed');
    };
    this.#onDimension = (nextDim: unknown) => {
      if (nextDim !== undefined && nextDim === this.#lastDimension) return;
      this.#lastDimension = asString(nextDim) ?? this.#safeBodyDimension();
      this.cleanup('dimension_changed');
    };
    this.#onDeath = () => this.cleanup('death');
    this.#onLifecycle = (ev: unknown) => {
      if (!ev || typeof ev !== 'object') return;
      const evt = ev as Record<string, unknown>;
      if (evt.type === 'dimension' || evt.type === 'respawn') {
        if (evt.dimension !== undefined) this.#lastDimension = asString(evt.dimension);
        this.cleanup(String(evt.type));
      } else if (evt.type === 'death' || evt.type === 'end' || evt.type === 'kicked') {
        this.cleanup(String(evt.type));
      }
    };
    this.#onChunkUnload = (ev: unknown) => {
      const chunkEv = ev as { chunkX?: unknown; chunkZ?: unknown } | null | undefined;
      if (typeof chunkEv?.chunkX === 'number' && Number.isInteger(chunkEv.chunkX) &&
          typeof chunkEv?.chunkZ === 'number' && Number.isInteger(chunkEv.chunkZ)) {
        this.clearChunk(chunkEv.chunkX, chunkEv.chunkZ);
      }
    };
    body.on?.('epoch', this.#onEpoch);
    body.on?.('dimension', this.#onDimension);
    body.on?.('death', this.#onDeath);
    body.on?.('lifecycle', this.#onLifecycle);
    body.on?.('chunkUnload', this.#onChunkUnload);
  }

  dispose() {
    this.cleanup('disposed');
    this.body?.off?.('epoch', this.#onEpoch);
    this.body?.off?.('dimension', this.#onDimension);
    this.body?.off?.('death', this.#onDeath);
    this.body?.off?.('lifecycle', this.#onLifecycle);
    this.body?.off?.('chunkUnload', this.#onChunkUnload);
  }

  #safeBodyDimension(): string | null {
    if (typeof this.body?.dimension !== 'function') return null;
    try {
      return this.body.dimension() ?? null;
    } catch {
      return null;
    }
  }

  #emitTrace(
    event: string,
    {
      level = 'info',
      ok = null,
      reason = null,
      detail = null,
    }: {
      level?: string;
      ok?: boolean | null;
      reason?: string | null;
      detail?: Record<string, unknown> | null;
    } = {},
  ) {
    this.body?.emit?.('trace', {
      epoch: this.body?.epoch,
      cat: 'fence',
      event,
      level,
      ok,
      reason,
      detail,
    });
  }

  setSlotSnapshotProvider(fn: (() => Map<number, UnknownRecord>) | null | undefined) {
    this.#tokenPool.setSlotSnapshotProvider(fn);
  }

  #ensureBlockListener() {
    if (!this.#blockListening && (this.#writes.size > 0 || this.#geometryUncertain.size > 0)) {
      this.#blockListening = true;
      this.body.on?.('serverBlock', this.#observeBlock);
    }
    this.#ensureBotLifecycleListeners();
  }

  #syncBlockListener() {
    if (this.#blockListening && this.#writes.size === 0 && this.#geometryUncertain.size === 0) {
      this.#blockListening = false;
      this.body.off?.('serverBlock', this.#observeBlock);
    }
    this.#maybeDetachBotLifecycleListeners();
  }

  #ensureBotLifecycleListeners() {
    const bot = resolveBodyBot(this.body);
    if (!bot || (this.#writes.size === 0 && this.#geometryUncertain.size === 0)) return;
    if (this.#botLifecycleTarget === bot && this.#botLifecycleCleanup) return;
    this.#detachBotLifecycleListeners();
    const onColUnload = (rawCorner: unknown) => {
      const corner = asRecord(rawCorner);
      if (corner && typeof corner.x === 'number' && Number.isFinite(corner.x) &&
          typeof corner.z === 'number' && Number.isFinite(corner.z)) {
        this.clearChunk(Math.floor(corner.x / 16), Math.floor(corner.z / 16));
      }
    };
    const onUnloadChunk = (rawP: unknown) => {
      const p = asRecord(rawP);
      if (p && typeof p.chunkX === 'number' && Number.isInteger(p.chunkX) &&
          typeof p.chunkZ === 'number' && Number.isInteger(p.chunkZ)) {
        this.clearChunk(p.chunkX, p.chunkZ);
      }
    };
    const onDeath = () => this.cleanup('death');
    const onRespawn = () => this.cleanup('respawn');
    bot.on?.('chunkColumnUnload', onColUnload);
    bot.on?.('death', onDeath);
    bot.on?.('respawn', onRespawn);
    onClientPacket(bot, 'unload_chunk', onUnloadChunk);
    this.#botLifecycleTarget = bot;
    this.#botLifecycleCleanup = () => {
      bot.off?.('chunkColumnUnload', onColUnload);
      bot.off?.('death', onDeath);
      bot.off?.('respawn', onRespawn);
      offClientPacket(bot, 'unload_chunk', onUnloadChunk);
    };
  }

  #detachBotLifecycleListeners() {
    this.#botLifecycleCleanup?.();
    this.#botLifecycleCleanup = null;
    this.#botLifecycleTarget = null;
  }

  #maybeDetachBotLifecycleListeners() {
    if (this.#writes.size === 0 && this.#geometryUncertain.size === 0) {
      this.#detachBotLifecycleListeners();
    }
  }

  #stopPruneTimer() {
    if (this.#pruneTimer !== null) {
      clearTimeout(this.#pruneTimer);
      this.#pruneTimer = null;
      this.#pruneTimerIntervalMs = 0;
    }
  }

  #syncPruneTimer() {
    if (this.#heldEntries.size === 0) {
      this.#stopPruneTimer();
      return;
    }
    let minTtl = Infinity;
    for (const entry of this.#heldEntries) {
      const ttl = entry.uncertainTtlMs ?? this.uncertainTtlMs;
      if (Number.isFinite(ttl) && ttl >= 0 && ttl < minTtl) minTtl = ttl;
    }
    if (!Number.isFinite(minTtl)) {
      this.#stopPruneTimer();
      return;
    }
    const desiredMs = Math.max(10, Math.min(1000, Math.floor(minTtl / 2) || 10));
    if (this.#pruneTimer !== null && this.#pruneTimerIntervalMs <= desiredMs) return;
    this.#stopPruneTimer();
    this.#pruneTimerIntervalMs = desiredMs;
    this.#pruneTimer = setTimeout(() => {
      this.#pruneTimer = null;
      this.#pruneTimerIntervalMs = 0;
      this.pruneExpired();
      if (this.#heldEntries.size > 0) this.#syncPruneTimer();
    }, desiredMs);
    this.#pruneTimer.unref?.();
  }

  #setGeometryEntry(
    k: string,
    {
      pos = null,
      epoch = this.body.epoch,
      dimension = undefined,
      entryRef = null,
      active = false,
      at = null,
      ttlMs = this.uncertainTtlMs,
      matcher = null,
    }: {
      pos?: Vec3Like | null;
      epoch?: number;
      dimension?: string | null;
      entryRef?: WriteFenceEntry | null;
      active?: boolean;
      at?: number | null;
      ttlMs?: number | null;
      matcher?: ((packet: BlockPacketLike) => boolean) | null;
    } = {},
  ) {
    const resolvedPos = pos ?? parseCellKey(k) ?? { x: 0, y: 0, z: 0 };
    const resolvedDim = dimension !== undefined ? dimension : this.#safeBodyDimension();
    this.#geometryUncertain.set(k, {
      key: k,
      pos: { x: resolvedPos.x, y: resolvedPos.y, z: resolvedPos.z },
      epoch,
      dimension: resolvedDim,
      entryRef,
      active: Boolean(active),
      at: active ? null : (at ?? this.#clock()),
      ttlMs: ttlMs == null ? Infinity : ttlMs,
      matcher: typeof matcher === 'function' ? matcher : null,
    });
    this.#ensureBlockListener();
  }

  pruneExpired(now = this.#clock()) {
    return pruneExpiredFences(this.#reconcileHost, now);
  }

  clearChunk(chunkX: number, chunkZ: number) {
    if (!Number.isInteger(chunkX) || !Number.isInteger(chunkZ)) return 0;
    let cleared = 0;
    const matchedEntries = new Set<WriteFenceEntry>();
    for (const [k, entry] of this.#writes) {
      const parsed = parseCellKey(k);
      if (parsed && parsed.cx === chunkX && parsed.cz === chunkZ) {
        matchedEntries.add(entry);
      }
    }
    for (const entry of matchedEntries) {
      entry.revokedReason = 'chunk_unloaded';
      this.#release(entry);
      entry.revoke?.();
      cleared++;
    }
    for (const k of [...this.#geometryUncertain.keys()]) {
      const parsed = parseCellKey(k);
      if (parsed && parsed.cx === chunkX && parsed.cz === chunkZ) {
        this.#geometryUncertain.delete(k);
        cleared++;
      }
    }
    this.#syncBlockListener();
    return cleared;
  }

  cleanup(reason = 'cleanup') {
    for (const entry of new Set(this.#writes.values())) {
      entry.revokedReason = reason;
      this.#release(entry);
      entry.revoke?.();
    }
    for (const entry of [...this.#externalInvWrites]) {
      entry.revokedReason = reason;
      this.#release(entry);
    }
    this.#heldEntries.clear();
    this.#stopPruneTimer();
    this.#geometryUncertain.clear();
    this.#placements.clear();
    this.#blockListening = false;
    this.#detachBotLifecycleListeners();
    this.body.off?.('serverBlock', this.#observeBlock);
    this.#tokenPool.cleanup();
    this.uncertainCells.clear();
  }

  isGeometryUncertain(cellOrKey: string | Vec3Like) {
    this.pruneExpired();
    const k = toCellKey(cellOrKey);
    const held = this.#writes.get(k);
    if (held?.uncertain) tryLiveReconcileFence(this.#reconcileHost, held);
    const geo = this.#geometryUncertain.get(k);
    if (!geo) return false;
    const curDim = this.#safeBodyDimension();
    if (geo.epoch !== this.body.epoch || (geo.dimension != null && curDim != null && geo.dimension !== curDim)) {
      this.#geometryUncertain.delete(k);
      this.#syncBlockListener();
      return false;
    }
    if (!geo.active && geo.matcher && !this.#pruning && !this.#reconciling) {
      this.#reconciling = true;
      let live = null;
      try {
        live = readLiveBlockCell(this.body, geo.pos);
      } finally {
        this.#reconciling = false;
      }
      if (
        live?.loaded &&
        geo.matcher({
          epoch: geo.epoch,
          dimension: geo.dimension,
          pos: geo.pos,
          state: live.name,
          rawName: live.name,
          stateId: live.stateId,
          properties: live.properties,
        })
      ) {
        this.#geometryUncertain.delete(k);
        this.#syncBlockListener();
        return false;
      }
    }
    return true;
  }

  isWriteLocked(cellOrKey: string | Vec3Like) {
    this.pruneExpired();
    const k = toCellKey(cellOrKey);
    const held = this.#writes.get(k);
    if (held?.uncertain) tryLiveReconcileFence(this.#reconcileHost, held);
    return this.#writes.has(k) || this.uncertainCells.has(k);
  }

  hasActiveWriteFence(mutationRecord?: unknown) {
    this.pruneExpired();
    for (const entry of [...this.#writes.values()]) {
      if (entry.mutation && entry.mutationRecord === mutationRecord) {
        if (entry.uncertain && tryLiveReconcileFence(this.#reconcileHost, entry)) continue;
        if (this.#writes.has(entry.key)) return true;
      }
    }
    return false;
  }

  activeFencedCount() {
    this.pruneExpired();
    return this.#writes.size;
  }

  hasActiveGeometryFences(): boolean {
    return this.#geometryUncertain.size > 0;
  }

  hasActiveNavFences(): boolean {
    return this.#geometryUncertain.size > 0 || this.uncertainCells.size > 0;
  }

  isUncertain(cellOrKey: string | Vec3Like) {
    return this.isGeometryUncertain(cellOrKey);
  }

  confirmGeometryCell(cellOrKey: string | Vec3Like, packet: BlockPacketLike | null = null) {
    const k = toCellKey(cellOrKey);
    if (packet) {
      if (packet.epoch != null && packet.epoch !== this.body.epoch) return false;
      const curDim = this.#safeBodyDimension();
      if (packet.dimension != null && curDim != null && packet.dimension !== curDim) return false;
    }
    const existed = this.#geometryUncertain.delete(k);
    this.#syncBlockListener();
    return existed;
  }

  markGeometryUncertain(
    cellOrKey: string | Vec3Like,
    opts: {
      pos?: Vec3Like | null;
      epoch?: number;
      dimension?: string | null;
      entryRef?: WriteFenceEntry | null;
      active?: boolean;
      at?: number | null;
      ttlMs?: number | null;
      matcher?: ((packet: BlockPacketLike) => boolean) | null;
    } = {},
  ) {
    const k = toCellKey(cellOrKey);
    const pos = typeof cellOrKey === 'object' ? cellOrKey : parseCellKey(k);
    this.#setGeometryEntry(k, { ...opts, pos: opts.pos ?? pos });
    return k;
  }

  beginExternalInventoryCapture(
    epoch: number,
    getSlotSnapshot: (() => Map<number, UnknownRecord>) | null | undefined,
    opts: {
      writeSeq?: number | null;
      onTokens?: ((ev: UnknownRecord, eventKind: string | null) => void) | null;
    } = {},
  ): ExternalInvCaptureHandle {
    return this.#tokenPool.beginCapture(epoch, getSlotSnapshot, opts);
  }

  syncExternalInvTokens(epoch: number, getSlotSnapshot: (() => Map<number, UnknownRecord>) | null | undefined) {
    this.#tokenPool.syncTokens(epoch, getSlotSnapshot);
  }

  peekExternalInvTokens(opts: { sinceTokenId?: number } = {}): InvTokenEntry[] {
    return this.#tokenPool.peekTokens(opts);
  }

  claimExternalInvTokens(tokens: InvTokenEntry[] | null | undefined) {
    this.#tokenPool.claimTokens(tokens);
  }

  unclaimExternalInvTokens(tokens: InvTokenEntry[] | null | undefined) {
    this.#tokenPool.unclaimTokens(tokens);
  }

  reconcileExternalInventory(ev: UnknownRecord | null | undefined, getSlotSnapshot: (() => Map<number, UnknownRecord>) | null = null) {
    this.#tokenPool.reconcileAll(ev, getSlotSnapshot, null);
  }

  reserveExternalWrite({
    epoch,
    pos,
    keys,
    onLateBlock = null,
    onLateInventory = null,
    onLateRollback = null,
    uncertainTtlMs = undefined,
    getSlotSnapshot = null,
    startTokenSeq = 0,
    mutationRecord,
  }: ReserveExternalWriteOptions): WriteFenceEntry {
    if (this.body.epoch !== epoch) {
      throw notSent(new ContractError(E.EPOCH_STALE, 'Write lease epoch changed before dispatch.'));
    }
    if (!Array.isArray(keys) || keys.length === 0) {
      throw notSent(new ContractError(E.BAD_ARGUMENT, 'External write fence reservation requires at least one cell key.'));
    }
    const anchor = pos ?? { x: 0, y: 0, z: 0 };
    const handle: WriteFenceEntry = {
      external: true,
      epoch,
      pos: { ...anchor },
      key: keys[0],
      keys: [...keys],
      sent: true,
      uncertain: false,
      uncertainAt: null,
      ...(uncertainTtlMs != null && { uncertainTtlMs }),
      writeSeq: ++this.#writeSeq,
      onLateBlock,
      onLateInventory,
      onLateRollback,
      getSlotSnapshot,
      startTokenSeq,
      mutationRecord,
      confirmedGeoKeys: new Set(),
      rolledBackGeoKeys: new Set(),
    };
    this.#reserve(handle);
    return handle;
  }

  beginExternalGeometry(handle: WriteFenceEntry | null | undefined) {
    if (!handle || !handle.external || this.#writes.get(handle.key) !== handle || handle.epoch !== this.body.epoch) {
      return false;
    }
    for (const k of handle.keys) {
      if (!handle.confirmedGeoKeys?.has(k)) {
        this.#setGeometryEntry(k, { entryRef: handle, active: true, epoch: handle.epoch });
      }
    }
    return true;
  }

  holdExternalWrite(handle: WriteFenceEntry | null | undefined) {
    if (!handle || !handle.external || this.#writes.get(handle.key) !== handle || handle.epoch !== this.body.epoch) {
      return false;
    }
    handle.uncertain = true;
    handle.uncertainAt = this.#clock();
    this.#heldEntries.add(handle);
    this.#syncPruneTimer();
    const ttl = handle.uncertainTtlMs ?? this.uncertainTtlMs;
    for (const key of handle.keys) {
      this.uncertainCells.add(key);
      if (handle.rolledBackGeoKeys?.has(key) || !handle.confirmedGeoKeys?.has(key)) {
        this.#setGeometryEntry(key, {
          entryRef: handle,
          active: false,
          at: handle.uncertainAt,
          ttlMs: ttl,
          epoch: handle.epoch,
        });
      }
    }
    if (typeof handle.onLateInventory === 'function' && !this.#externalInvWrites.has(handle)) {
      this.#externalInvWrites.add(handle);
      this.#tokenPool.ensureListeners();
      this.#tokenPool.seedExternalBaseline(handle.getSlotSnapshot);
    }
    this.#emitTrace('fence.hold', {
      level: 'warn',
      ok: false,
      reason: 'external_unconfirmed',
      detail: { key: handle.key, keys: handle.keys?.length ?? 1, kind: 'external' },
    });
    return true;
  }

  releaseExternalWrite(handle: WriteFenceEntry | null | undefined) {
    if (!handle || !handle.external) return;
    this.#release(handle, 'released');
  }

  #reserve(entry: WriteFenceEntry) {
    this.pruneExpired();
    const busy = (message: string) => notSent(new ContractError(E.BODY_BUSY, message, {
      details: { pos: entry.pos, reason: 'write_fence' },
    }));
    for (const key of entry.keys) {
      const existing = this.#writes.get(key);
      if (existing?.uncertain) tryLiveReconcileFence(this.#reconcileHost, existing);
      if (this.uncertainCells.has(key)) {
        const err = uncertain(entry.footprint?.get(key)?.pos ?? entry.pos, 'Unreconciled write in this footprint.');
        const details = asRecord(err.details);
        if (details) details.reason = 'write_fence';
        throw notSent(err);
      }
      if (this.#writes.has(key)) throw busy('Another write owns a cell in this footprint.');
    }
    if (this.#writes.size + entry.keys.length > this.maxFencedCells) throw busy('Write fence is full.');
    for (const key of entry.keys) this.#writes.set(key, entry);
    this.#ensureBlockListener();
    if (entry.footprint) {
      entry.writeSeq ||= ++this.#writeSeq;
      const provider = this.#tokenPool.slotSnapshotProvider;
      if (provider) {
        this.#tokenPool.ensureListeners();
        if (entry.before !== undefined) {
          this.#tokenPool.collectTokens(provider);
        }
      }
      entry.startTokenSeq ??= this.#tokenPool.tokenSeq;
      this.#placements.add(entry);
    }
  }

  #release(entry: WriteFenceEntry, releaseReason?: string) {
    this.#heldEntries.delete(entry);
    if (this.#heldEntries.size === 0) this.#stopPruneTimer();
    if (entry.external) {
      entry.onLateBlock = null;
      entry.onLateInventory = null;
      entry.onLateRollback = null;
      entry.getSlotSnapshot = null;
    }
    if (this.#externalInvWrites.delete(entry)) {
      this.#tokenPool.maybeDetachListeners();
    }
    if (this.#writes.get(entry.key) !== entry) return;
    const wasUncertain = Boolean(entry.uncertain);
    for (const key of entry.keys) {
      this.#writes.delete(key);
      if (entry.uncertain) this.uncertainCells.delete(key);
      const geo = this.#geometryUncertain.get(key);
      if (geo && geo.entryRef === entry) {
        this.#geometryUncertain.delete(key);
      }
    }
    this.#syncBlockListener();
    if (wasUncertain && releaseReason !== 'ttl_expired') {
      const reason = entry.revokedReason ?? releaseReason ?? 'reconciled';
      this.#emitTrace('fence.release', {
        level: entry.revokedReason ? 'warn' : 'info',
        ok: !entry.revokedReason,
        reason,
        detail: {
          key: entry.key,
          keys: entry.keys?.length ?? 1,
          kind: entry.external ? 'external' : entry.footprint ? 'place' : 'dig',
        },
      });
    }
    if (entry.external) return;
    if (entry.footprint) {
      this.#placements.delete(entry);
      this.#tokenPool.maybeDetachListeners();
    }
  }

  #hold(entry: WriteFenceEntry, error: unknown) {
    if (this.#writes.get(entry.key) !== entry) return;
    const errRec = asRecord(error);
    const errCodeStr = asString(errRec?.code);
    const errMsgStr = asString(errRec?.message);
    entry.uncertain = true;
    entry.uncertainAt = this.#clock();
    this.#heldEntries.add(entry);
    this.#syncPruneTimer();
    this.#emitTrace('fence.hold', {
      level: 'warn',
      ok: false,
      reason: errCodeStr ?? 'unconfirmed',
      detail: {
        key: entry.key,
        keys: entry.keys?.length ?? 1,
        kind: entry.footprint ? 'place' : 'dig',
        message: errMsgStr ? errMsgStr.slice(0, 120) : null,
      },
    });
    entry.revoke = null;
    for (const key of entry.keys) this.uncertainCells.add(key);
    const ttl = entry.uncertainTtlMs ?? this.uncertainTtlMs;
    if (!entry.footprint) {
      entry.changed = null;
      entry.receipt = null;
      for (const k of entry.keys) {
        this.#setGeometryEntry(k, { entryRef: entry, active: false, at: entry.uncertainAt, ttlMs: ttl, epoch: entry.epoch });
      }
    } else {
      entry.finish = null;
      for (const k of entry.keys) {
        if (!entry.matched?.has(k)) {
          this.#setGeometryEntry(k, {
            pos: entry.footprint.get(k)?.pos ?? entry.pos,
            entryRef: entry,
            active: false,
            at: entry.uncertainAt,
            ttlMs: ttl,
            epoch: entry.epoch,
          });
        }
      }
    }
  }

  #completePlacement(entry: WriteFenceEntry, observedFootprint = false): boolean {
    if (entry.epoch !== this.body.epoch || (!observedFootprint && (entry.matched?.size ?? 0) !== (entry.footprint?.size ?? 0))) {
      return false;
    }
    if (entry.before !== undefined) {
      const proof = this.#tokenPool.findPlacementProof(entry);
      if (!proof) return false;
      this.claimExternalInvTokens([proof]);
    }
    if (entry.mutation) entry.mutationRecord?.confirmMutation(entry.mutation);
    if (entry.uncertain) this.#release(entry, 'late_confirmed');
    else entry.finish?.();
    return true;
  }

  #consumeMatchedResult(res: boolean | LateMatchResult | null | undefined, entry: WriteFenceEntry): boolean {
    if (res !== true && (typeof res !== 'object' || res?.matched !== true)) return false;
    if (res !== true && res.consumedTokens) this.claimExternalInvTokens(res.consumedTokens);
    if (entry.mutation) entry.mutationRecord?.confirmMutation(entry.mutation);
    this.#release(entry, 'late_confirmed');
    return true;
  }

  #observeBlock = (rawPacket: unknown) => {
    handleObservedBlockPacket(this.#reconcileHost, rawPacket);
  };

  verifyDig(opts: VerifyDigOptions, send: (input: unknown) => unknown, afterBreak?: () => unknown): Promise<void> {
    return runVerifyDigFlow(this.#flowHost, opts, send, afterBreak);
  }

  reconcileUncertainDig(opts: {
    epoch: number;
    pos: Vec3Like;
    prevStateId?: number | null;
    signal?: AbortSignal | null;
  }): Promise<{ outcome: 'broken' | 'intact' | 'unknown'; stateId?: number | null; state?: string | null }> {
    return reconcileUncertainDigFence(this.#reconcileHost, opts);
  }

  place(opts: VerifyPlaceOptions, send: (input: unknown) => unknown): Promise<PlacementResult> {
    return runVerifyPlaceFlow(this.#flowHost, opts, send);
  }
}
