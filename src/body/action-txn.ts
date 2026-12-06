import { isDeepStrictEqual } from 'node:util';
import { ContractError, ERROR_CODES as E, EFFECT_CERTAINTY as FX } from '../contracts/index.js';
import { diffSlotSnapshots, extractItemDamage } from './inventory/player-slots.js';
import { key as cellKey } from './navigation/terrain.js';
import { notSent, resolveBodyBot, resolveBodyDimension } from './placement-verifier.js';

const MAX_WINDOW_TITLE_LEN = 128;
const BED_ACTIONBAR_MAP: Record<string, { kind: 'reject' | 'confirm'; reason: string }> = {
  'block.minecraft.bed.no_sleep': { kind: 'reject', reason: 'not_night_or_thunder' },
  'block.minecraft.bed.not_safe': { kind: 'reject', reason: 'monsters_nearby' },
  'block.minecraft.bed.too_far_away': { kind: 'reject', reason: 'bed_too_far' },
  'block.minecraft.bed.occupied': { kind: 'reject', reason: 'bed_occupied' },
  'block.minecraft.bed.obstructed': { kind: 'reject', reason: 'bed_obstructed' },
  'sleep.players_sleeping': { kind: 'confirm', reason: 'waiting_other_players' },
  'sleep.skipping_night': { kind: 'confirm', reason: 'skipping_night' },
};

function sanitizeWindowTitle(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.replace(/[\x00-\x1f\x7f]/g, '').trim();
  return cleaned.length > MAX_WINDOW_TITLE_LEN ? cleaned.slice(0, MAX_WINDOW_TITLE_LEN) : cleaned;
}

function isReflexSuspensionReason(reason: unknown): boolean {
  if (reason === 'paused_by_reflex') return true;
  if (!reason || typeof reason !== 'object') return false;
  const r = reason as { code?: unknown; message?: unknown; details?: { reason?: unknown } };
  if (r.details?.reason === 'paused_by_reflex') return true;
  if (r.code === E.INTERRUPTED && typeof r.message === 'string') {
    return r.message === 'Paused by reflex.' || r.message === 'Body write interrupted by reflex.';
  }
  return false;
}

function isReflexSuspensionError(err: unknown, signal: AbortSignal | null | undefined): boolean {
  if (isReflexSuspensionReason(err)) return true;
  if (signal?.aborted && isReflexSuspensionReason(signal.reason)) {
    if (err instanceof ContractError && err.code === E.INTERRUPTED) return true;
    if (err === signal.reason) return true;
  }
  return false;
}

export function createMutationRecord() {
  const mutations: any[] = [];
  let observedPose: any = null, edits = {};
  const hasPendingMutation = () => mutations.some(handle => handle.status === 'pending');
  const hasConfirmedMutation = () => mutations.some(handle => handle.status === 'confirmed');
  return {
    inputsSent: 0,
    markInput() { this.inputsSent++; },
    beginMutation(meta: Record<string, any> = {}) {
      const handle: Record<string, any> = { kind: 'write', ...meta, id: mutations.length + 1, status: 'pending' };
      mutations.push(handle);
      return handle;
    },
    confirmMutation(handle: any) { handle.status = 'confirmed'; },
    rejectMutation(handle: any, reason: any) { handle.status = 'rejected'; handle.reason = reason; },
    recordObservedPose(pos: any) { observedPose = pos == null ? null : { ...pos }; },
    recordEdits(next: any) { edits = { ...edits, ...next }; },
    hasPendingMutation,
    hasConfirmedMutation,
    isDry: () => !hasPendingMutation() && !hasConfirmedMutation(),
    summary() {
      let pendingCount = 0, confirmedCount = 0, rejectedCount = 0;
      for (const handle of mutations) {
        if (handle.status === 'pending') pendingCount++;
        else if (handle.status === 'confirmed') confirmedCount++;
        else if (handle.status === 'rejected') rejectedCount++;
      }
      return { inputsSent: this.inputsSent, pendingCount, confirmedCount, rejectedCount,
        isDry: pendingCount === 0 && confirmedCount === 0, hasPending: pendingCount > 0, hasConfirmed: confirmedCount > 0,
        observedPose: observedPose && { ...observedPose }, edits: { ...edits } };
    },
  };
}

/**
 * Derives a child OperationContext that shares the exact same mutable write/mutation tracker
 * (`mutationRecord`, `_dispatched`, `_mutated`) with its parent so nested helpers never drop
 * dispatch or mutation evidence via shallow `{ ...op }` cloning.
 */
export function deriveOperationContext(op: any, overrides: Record<string, any> = {}): any {
  const base = op && typeof op === 'object' ? op : {};
  let tracker = base._mutationTracker;
  if (!tracker) {
    tracker = {
      mutationRecord: base.mutationRecord,
      dispatched: Boolean(base._dispatched),
      mutated: Boolean(base._mutated),
    };
    if (op && typeof op === 'object' && Object.isExtensible(op)) {
      Object.defineProperty(op, '_mutationTracker', { value: tracker, enumerable: false, configurable: true });
      const origOnDispatched = typeof base._onDispatched === 'function' ? base._onDispatched : null;
      Object.defineProperties(op, {
        _dispatched: {
          get() { return tracker.dispatched; },
          set(v) { tracker.dispatched = Boolean(v); },
          enumerable: true,
          configurable: true,
        },
        _mutated: {
          get() { return tracker.mutated; },
          set(v) { tracker.mutated = Boolean(v); },
          enumerable: true,
          configurable: true,
        },
        mutationRecord: {
          get() { return tracker.mutationRecord; },
          set(v) { tracker.mutationRecord = v; },
          enumerable: true,
          configurable: true,
        },
      });
      if (typeof op.derive !== 'function') {
        Object.defineProperty(op, 'derive', {
          value: (next: Record<string, any> = {}) => deriveOperationContext(op, next),
          enumerable: false,
          configurable: true,
        });
      }
      if (!origOnDispatched) {
        op._onDispatched = () => { tracker.dispatched = true; };
      }
    }
  }
  const derived: Record<string, any> = {};
  for (const key of Object.keys(base)) {
    if (key === '_dispatched' || key === '_mutated' || key === 'mutationRecord') continue;
    derived[key] = base[key];
  }
  for (const key of Object.keys(overrides)) {
    if (key === 'mutationRecord') {
      if (overrides.mutationRecord !== undefined) tracker.mutationRecord = overrides.mutationRecord;
      continue;
    }
    if (key === '_dispatched') {
      if (overrides._dispatched) tracker.dispatched = true;
      continue;
    }
    if (key === '_mutated') {
      if (overrides._mutated) tracker.mutated = true;
      continue;
    }
    derived[key] = overrides[key];
  }
  Object.defineProperty(derived, '_mutationTracker', { value: tracker, enumerable: false, configurable: true });
  Object.defineProperties(derived, {
    _dispatched: {
      get() { return tracker.dispatched; },
      set(v) { tracker.dispatched = Boolean(v); },
      enumerable: true,
      configurable: true,
    },
    _mutated: {
      get() { return tracker.mutated; },
      set(v) { tracker.mutated = Boolean(v); },
      enumerable: true,
      configurable: true,
    },
    mutationRecord: {
      get() { return tracker.mutationRecord; },
      set(v) { tracker.mutationRecord = v; },
      enumerable: true,
      configurable: true,
    },
    derive: {
      value: (next: Record<string, any> = {}) => deriveOperationContext(derived, next),
      enumerable: false,
      configurable: true,
    },
  });
  const baseOnDispatched = typeof base._onDispatched === 'function' ? base._onDispatched : null;
  derived._onDispatched = () => {
    tracker.dispatched = true;
    baseOnDispatched?.();
  };
  derived.markDispatched = () => { tracker.dispatched = true; };
  derived.markMutated = () => { tracker.mutated = true; };
  return derived;
}

function dedupeCells(cells: any) {
  if (!Array.isArray(cells) || cells.length === 0) return [];
  const seen = new Map();
  for (const pos of cells) {
    if (!pos || !['x', 'y', 'z'].every((k) => Number.isSafeInteger(pos[k]))) {
      throw new ContractError(E.BAD_ARGUMENT, 'Transaction cells must have integer x, y, z.');
    }
    const k = cellKey(pos);
    if (!seen.has(k)) seen.set(k, { x: pos.x, y: pos.y, z: pos.z });
  }
  return [...seen.values()];
}

function normalizeExpectedSpec(raw: any) {
  if (!raw || typeof raw !== 'object') return null;
  const states = Array.isArray(raw.expectedStates)
    ? raw.expectedStates
    : Array.isArray(raw.states)
      ? raw.states
      : typeof raw.expectedState === 'string'
        ? [raw.expectedState]
        : typeof raw.state === 'string'
          ? [raw.state]
          : typeof raw.block === 'string'
            ? [raw.block]
            : null;
  const props = raw.expectedProps ?? raw.props ?? raw.properties ?? null;
  if (!states && !props) return null;
  return { states, props };
}

function resolveRollbackTargets(spec: any, writeCells: any) {
  const perCell = new Map();
  const cells: any[] = [];
  if (Array.isArray(spec.targetCells) && spec.targetCells.length > 0) {
    for (const item of spec.targetCells) {
      const pos = item?.pos ?? item;
      if (!pos || !['x', 'y', 'z'].every((k) => Number.isSafeInteger(pos[k]))) {
        throw new ContractError(E.BAD_ARGUMENT, 'Transaction targetCells must have integer x, y, z.');
      }
      const cellObj = { x: pos.x, y: pos.y, z: pos.z };
      const k = cellKey(cellObj);
      const cellExpected = normalizeExpectedSpec(item) ?? normalizeExpectedSpec(spec.expectedAfter?.[k] ?? spec.expectedAfter);
      perCell.set(k, cellExpected);
      cells.push(cellObj);
    }
    return { perCell, cells: dedupeCells(cells) };
  }

  if (spec.expectedAfter && writeCells.length > 0) {
    const shared = typeof spec.expectedAfter === 'function' ? null : normalizeExpectedSpec(spec.expectedAfter);
    for (const pos of writeCells) {
      const k = cellKey(pos);
      const cellExpected = shared ?? normalizeExpectedSpec(spec.expectedAfter[k]);
      perCell.set(k, cellExpected);
      cells.push(pos);
    }
    return { perCell, cells: dedupeCells(cells) };
  }

  if (
    spec.detectServerRollback !== false &&
    (spec.detectServerRollback === true || (typeof spec.match === 'function' && writeCells.length > 0))
  ) {
    for (const pos of writeCells) {
      perCell.set(cellKey(pos), null);
      cells.push(pos);
    }
  }
  return { perCell, cells: dedupeCells(cells) };
}

function packetMatchesExpected(expectedSpec: any, expectedAfterFn: any, packet: any, prev: any) {
  if (typeof expectedAfterFn === 'function') {
    return Boolean(expectedAfterFn(packet, prev));
  }
  if (!expectedSpec) return false;
  const afterState = packet.rawName ?? packet.state ?? null;
  if (expectedSpec.states && !expectedSpec.states.includes(afterState)) return false;
  if (expectedSpec.props) {
    for (const [k, v] of Object.entries(expectedSpec.props)) {
      if (packet.properties?.[k] !== v) return false;
    }
  }
  return true;
}

function captureBlocks(body: any, cells: any) {
  const map = new Map();
  if (!cells.length) return map;
  for (const pos of cells) {
    const k = cellKey(pos);
    const live = body.observedBlock?.(pos) ?? body.rawBlock?.(pos) ?? body.blockAt?.(pos) ?? null;
    map.set(k, live ? {
      pos: { ...pos },
      state: live.rawName ?? live.state ?? live.name ?? null,
      stateId: live.stateId ?? null,
      properties: live.properties ? { ...live.properties } : (live.getProperties?.() ?? {}),
    } : null);
  }
  return map;
}

function captureVitals(body: any) {
  const bot = resolveBodyBot(body);
  if (!bot) return null;
  return {
    health: typeof bot.health === 'number' ? bot.health : null,
    food: typeof bot.food === 'number' ? bot.food : null,
    saturation: typeof bot.foodSaturation === 'number' ? bot.foodSaturation : null,
  };
}

function resolveDimension(body: any) {
  return resolveBodyDimension(body);
}

function normalizeBotSlotItem(item: any) {
  if (item == null) return null;
  if (item.count != null && item.count <= 0) return null;
  return {
    state: item.state ?? (item.name ? 'known' : 'present_unknown'),
    itemId: item.itemId ?? item.type ?? null,
    name: item.name ?? null,
    count: item.count ?? 1,
    nbt: item.nbt ?? null,
    damage: item.damage ?? extractItemDamage(item.nbt),
  };
}

function normalizeRawSlots(raw: any, { normalizeMineflayer = false } = {}) {
  const source = raw?.slots ?? raw;
  if (!source) return new Map();
  const map = new Map();
  const convert = normalizeMineflayer ? normalizeBotSlotItem : (v: any) => (v != null ? structuredClone(v) : null);
  if (source instanceof Map) {
    for (const [k, v] of source) {
      const entry = convert(v);
      if (entry != null) map.set(k, entry);
    }
  } else if (Array.isArray(source)) {
    for (let i = 0; i < source.length; i++) {
      const entry = convert(source[i]);
      if (entry != null) map.set(i, entry);
    }
  } else if (typeof source === 'object') {
    for (const [k, v] of Object.entries(source)) {
      const entry = convert(v);
      if (entry != null) map.set(Number(k), entry);
    }
  }
  return map;
}

function hasSlotSnapshotSource(body: any, ledger: any) {
  if (typeof ledger?.snapshotSlots === 'function') return true;
  if (typeof body?.slotSnapshot === 'function') return true;
  if (typeof body?.inventorySnapshot === 'function') return true;
  const botInv = body?.session?.bot?.inventory ?? body?._bot?.inventory ?? body?.bot?.inventory;
  return Boolean(botInv?.slots);
}

function snapshotSlots(body: any, ledger: any) {
  if (typeof ledger?.snapshotSlots === 'function') {
    return ledger.snapshotSlots({ includeCrafting: true, includeArmor: true });
  }
  if (typeof body?.slotSnapshot === 'function') {
    return normalizeRawSlots(body.slotSnapshot());
  }
  if (typeof body?.inventorySnapshot === 'function') {
    return normalizeRawSlots(body.inventorySnapshot());
  }
  const botInv = body?.session?.bot?.inventory ?? body?._bot?.inventory ?? body?.bot?.inventory;
  if (botInv?.slots) {
    return normalizeRawSlots(botInv.slots, { normalizeMineflayer: true });
  }
  return new Map();
}

function cloneSlotDiff(t: any) {
  return {
    slot: t.slot,
    before: t.before ? structuredClone(t.before) : null,
    after: t.after ? structuredClone(t.after) : null,
    countDelta: t.countDelta,
    damageDelta: t.damageDelta,
    transformed: t.transformed,
  };
}

function selectMinimalTokens(candidates: any, evalSlotsFn: any) {
  if (evalSlotsFn([])) return { matched: true, consumedTokens: [] };
  if (!candidates.length) return { matched: false, consumedTokens: [] };
  if (!evalSlotsFn(candidates)) return { matched: false, consumedTokens: [] };
  let required = [...candidates];
  for (const tok of candidates) {
    const without = required.filter((c) => c !== tok);
    if (evalSlotsFn(without)) {
      required = without;
    }
  }
  return { matched: true, consumedTokens: required };
}

function hasRelevantObservedDiff(observed: any, { writeCells, watchSlotSet }: any) {
  if (
    observed.changedBlocks.length ||
    observed.windowOpened ||
    observed.vitalsDelta ||
    observed.entityDelta ||
    observed.slept
  ) {
    return true;
  }
  if (writeCells.length > 0) {
    return false;
  }
  if (watchSlotSet) {
    return observed.changedSlots.some((s: any) => watchSlotSet.has(s.slot));
  }
  return observed.changedSlots.length > 0;
}

/**
 * Unified transaction kernel for physical world/inventory/window mutations.
 * Shares the cell write fence with PlacementVerifier and merges inbound
 * block, inventory, window, and vitals receipts under strict epoch/dimension checks.
 */
export class ActionTxnManager {
  #placementVerifier: any = null;
  #slotSnapshotProvider: any = null;
  declare body: any;
  declare ledger: any;
  declare defaultTimeoutMs: number;
  declare settleMs: number;
  declare graceMs: number;
  declare maxObservedBlocks: number;

  constructor({
    body,
    placementVerifier = null,
    ledger = null,
    defaultTimeoutMs = 1500,
    settleMs = 150,
    graceMs = 35,
    maxObservedBlocks = 128,
  }: Record<string, any> = {}) {
    this.body = body;
    this.ledger = ledger;
    this.defaultTimeoutMs = defaultTimeoutMs;
    this.settleMs = settleMs;
    this.graceMs = graceMs;
    this.maxObservedBlocks = maxObservedBlocks;
    this.#slotSnapshotProvider = () => snapshotSlots(this.body, this.ledger);
    this.placementVerifier = placementVerifier;
  }

  get placementVerifier() {
    return this.#placementVerifier;
  }

  set placementVerifier(verifier) {
    this.#placementVerifier = verifier ?? null;
    if (
      this.#placementVerifier &&
      typeof this.#placementVerifier.setSlotSnapshotProvider === 'function' &&
      hasSlotSnapshotSource(this.body, this.ledger)
    ) {
      this.#placementVerifier.setSlotSnapshotProvider(this.#slotSnapshotProvider);
    }
  }

  async run(spec: Record<string, any> = {}, send?: any) {
    if (typeof send !== 'function') {
      throw notSent(new ContractError(E.BAD_ARGUMENT, 'ActionTxn requires a send callback.'));
    }

    const tx = this._createTxnContext(spec);
    tx.assertPreSend();
    this._reserveFence(tx);

    try {
      const dispatchOutcome = await this._wireAndDispatch(tx, send);
      if (dispatchOutcome.done) return dispatchOutcome.receipt;
      return this._reconcileAndFence(tx);
    } finally {
      tx.invCapture?.end();
      tx.cleanupListeners();
    }
  }

  private _createTxnContext(spec: Record<string, any>) {
    const { body, placementVerifier, ledger } = this;
    const { mutationRecord } = spec;
    const epoch = spec.epoch ?? body.epoch;
    const signal = spec.signal ?? null;
    const softYieldSignal = spec.softYieldSignal ?? null;
    const dimension = spec.dimension ?? resolveDimension(body);
    const writeCells = dedupeCells(spec.writeCells);
    const watchCells = dedupeCells(spec.watchCells);
    const writeKeys = writeCells.map((p) => cellKey(p));
    const watchKeys = watchCells.map((p) => cellKey(p));
    const { perCell: rollbackTargets, cells: rollbackCells } = resolveRollbackTargets(spec, writeCells);
    const expectedAfterFn = typeof spec.expectedAfter === 'function' ? spec.expectedAfter : null;
    const trackedKeys = new Set([...writeKeys, ...watchKeys, ...rollbackTargets.keys()]);
    const trackAllBlocks = spec.trackAllBlocks === true;
    const watchSlotSet = Array.isArray(spec.watchSlots) || spec.watchSlots instanceof Set ? new Set(spec.watchSlots) : null;
    const matchFn = typeof spec.match === 'function' ? spec.match : null;
    const missingDefault = Array.isArray(spec.missingEvidence) && spec.missingEvidence.length
      ? [...spec.missingEvidence]
      : ['missing_server_receipt'];

    const observedBlocksByKey = new Map();
    const everChangedKeys = new Set();
    const pendingNoOpKeys = new Set();
    const buildObserved = () => ({
      changedBlocks: [...observedBlocksByKey.values()].map((b) => ({ ...b, pos: { ...b.pos }, properties: { ...b.properties } })),
      changedSlots: [] as any[],
      windowOpened: null as any,
      windowOpenPending: false,
      vitalsDelta: null as any,
      entityDelta: null as any,
      slept: false,
      sleepNote: null as any,
      truncated: false,
    });
    const observed: Record<string, any> = buildObserved();

    let resolveWait: (reason: unknown) => void = () => {};
    const waitPromise = new Promise((resolve) => {
      resolveWait = resolve;
    });

    const tx: Record<string, any> = {
      spec,
      body,
      placementVerifier,
      ledger,
      mutationRecord,
      epoch,
      signal,
      softYieldSignal,
      dimension,
      writeCells,
      watchCells,
      writeKeys,
      watchKeys,
      rollbackTargets,
      rollbackCells,
      expectedAfterFn,
      trackedKeys,
      trackAllBlocks,
      watchSlotSet,
      matchFn,
      missingDefault,
      rawBot: body?.session?.bot ?? body?._bot ?? null,
      sending: false,
      sent: false,
      mutation: undefined as any,
      beforeBlocks: new Map(),
      beforeSlots: new Map(),
      startInventorySeq: 0,
      startCraftingSeq: 0,
      startArmorSeq: 0,
      startWindowGen: 0,
      startCurrentWindow: null as any,
      beforeVitals: null as any,
      beforeVehicleId: null as any,
      beforeMounted: false,
      startInputsSent: 0,
      observedBlocksByKey,
      everChangedKeys,
      pendingNoOpKeys,
      buildObserved,
      observed,
      invCapture: null as any,
      fenceHandle: null as any,
      capturing: false,
      settled: false,
      waitEnded: false,
      rejectedByServer: false,
      rejectedReason: 'rejected_by_server',
      invalidatedReason: null as any,
      claimedMatch: false,
      claimedTokens: [] as any[],
      inventoryObserved: false,
      reconcilingSelf: false,
      latestWireWindow: null as any,
      graceTimer: null as any,
      mainTimer: null as any,
      waitPromise,
      resolveWait,
      cleanupListeners: () => {},
      onCaptureTokens: null as any,
      refreshEntityDelta: () => false,
    };

    tx.confirmed = (receipt: any) => {
      if (tx.mutation) mutationRecord.confirmMutation(tx.mutation);
      return receipt;
    };
    tx.rejectMutation = (reason: any) => {
      if (tx.mutation) mutationRecord.rejectMutation(tx.mutation, reason);
    };
    tx.makeSoftYieldError = () =>
      notSent(
        new ContractError(E.INTERRUPTED, 'Transaction yielded to owner before dispatch.', {
          details: {
            reason: 'yielded_to_owner',
            dispatch: 'notSent',
            wholeCallNotSent: true,
            effects: FX.CONFIRMED,
          },
        }),
      );
    tx.assertPreSend = () => {
      if (body.epoch !== epoch) {
        throw notSent(new ContractError(E.EPOCH_STALE, 'Connection epoch changed before dispatch.'));
      }
      if (!tx.sending && !tx.sent && softYieldSignal?.aborted) {
        throw tx.makeSoftYieldError();
      }
      if (signal?.aborted) {
        const err = signal.reason instanceof ContractError ? signal.reason : new ContractError(E.INTERRUPTED, 'Transaction aborted before dispatch.');
        throw notSent(err);
      }
      if (dimension != null && resolveDimension(body) !== dimension) {
        throw notSent(new ContractError(E.EPOCH_STALE, 'Dimension changed before dispatch.'));
      }
      try {
        spec.guard?.();
      } catch (err) {
        throw notSent(err instanceof Error ? err : new ContractError(E.INTERRUPTED, String(err)));
      }
    };
    tx.evaluateMatch = (obs: any) => {
      if (!matchFn) return { matched: false, missing: [] };
      const res = matchFn(obs);
      if (typeof res === 'boolean') return { matched: res, missing: res ? [] : missingDefault };
      return {
        matched: Boolean(res?.matched),
        missing: Array.isArray(res?.missing) && res.missing.length ? res.missing : (res?.matched ? [] : missingDefault),
      };
    };
    tx.isNoOpBlock = (prev: any, packet: any) =>
      Boolean(
        !spec.allowSameStateBlock &&
        prev &&
        prev.stateId === (packet.stateId ?? null) &&
        prev.state === (packet.rawName ?? packet.state ?? null) &&
        isDeepStrictEqual(prev.properties ?? {}, packet.properties ?? {}),
      );
    tx.isScopeValid = () =>
      !tx.invalidatedReason &&
      body.epoch === epoch &&
      (dimension == null || resolveDimension(body) === dimension);
    tx.invalidateScope = (reason: any) => {
      if (!tx.invalidatedReason) tx.invalidatedReason = reason;
      tx.waitEnded = true;
      if (!tx.settled) {
        tx.settled = true;
        clearTimeout(tx.graceTimer);
        clearTimeout(tx.mainTimer);
        resolveWait(reason);
      }
    };
    tx.resolveRejectedByServer = () => {
      if (tx.settled) return;
      tx.waitEnded = true;
      tx.rejectedByServer = true;
      tx.settled = true;
      clearTimeout(tx.graceTimer);
      clearTimeout(tx.mainTimer);
      if (tx.fenceHandle) placementVerifier?.releaseExternalWrite(tx.fenceHandle);
      resolveWait('rejected_by_server');
    };
    tx.triggerCheck = () => {
      if (tx.waitEnded || tx.settled || !tx.capturing || !tx.isScopeValid()) return;
      if (matchFn) {
        if (tx.invCapture) {
          if (!tx.isScopeValid() || signal?.aborted) return;
          const candidates = tx.inventoryObserved
            ? placementVerifier.peekExternalInvTokens({ sinceTokenId: tx.invCapture.startTokenSeq })
            : [];
          observed.changedSlots = candidates.map(cloneSlotDiff);
          const pick = selectMinimalTokens(candidates, (toks: any) =>
            tx.evaluateMatch({ ...observed, changedSlots: toks.map(cloneSlotDiff) }).matched,
          );
          if (!pick.matched) return;
          placementVerifier.claimExternalInvTokens(pick.consumedTokens);
          tx.claimedTokens = pick.consumedTokens;
          tx.claimedMatch = true;
          tx.settled = true;
          resolveWait('matched');
          return;
        }
        if (tx.evaluateMatch(observed).matched) {
          tx.claimedMatch = true;
          tx.settled = true;
          resolveWait('matched');
        }
        return;
      }
      if (hasRelevantObservedDiff(observed, { writeCells, watchSlotSet }) && spec.graceMs !== 0 && !tx.graceTimer) {
        const g = Math.min(spec.graceMs ?? this.graceMs, Math.max(1, spec.settleMs ?? this.settleMs));
        tx.graceTimer = setTimeout(() => {
          tx.waitEnded = true;
          if (!tx.settled) {
            tx.settled = true;
            resolveWait('settled');
          }
        }, g);
        tx.graceTimer.unref?.();
      }
    };

    return tx;
  }

  private _reserveFence(tx: Record<string, any>) {
    const {
      spec, placementVerifier, body, ledger, mutationRecord,
      epoch, dimension, writeCells, writeKeys, trackedKeys,
      rollbackTargets, expectedAfterFn, matchFn, observedBlocksByKey,
      everChangedKeys, buildObserved, observed,
    } = tx;
    if (!writeKeys.length || !placementVerifier) return;

    const lateBlocksByKey = new Map();
    let lateSeeded = false;
    let lateOwnSlots: any = null;
    const ensureLateBlocksSeeded = () => {
      if (lateSeeded) return;
      lateSeeded = true;
      for (const [bk, bv] of observedBlocksByKey) lateBlocksByKey.set(bk, { ...bv });
    };
    const buildLateObserved = (changedSlotsOverride: any[] = []) => ({
      ...buildObserved(),
      changedBlocks: [...lateBlocksByKey.values()].map((b) => ({
        ...b,
        pos: { ...b.pos },
        properties: { ...b.properties },
      })),
      changedSlots: changedSlotsOverride,
      windowOpened: observed.windowOpened ? { ...observed.windowOpened } : null,
      windowOpenPending: Boolean(observed.windowOpenPending),
      vitalsDelta: observed.vitalsDelta ? { ...observed.vitalsDelta } : null,
      entityDelta: observed.entityDelta ? structuredClone(observed.entityDelta) : null,
    });
    const evaluateLateWithTokens = (getCandidateTokens: any) => {
      const candidates = typeof getCandidateTokens === 'function' ? getCandidateTokens() : [];
      if (tx.invCapture) {
        const pick = selectMinimalTokens(candidates, (toks: any) =>
          tx.evaluateMatch(buildLateObserved(toks.map(cloneSlotDiff))).matched,
        );
        if (!pick.matched) return false;
        spec.onLateRelease?.();
        return pick;
      }
      if (!lateOwnSlots) {
        lateOwnSlots = observed.changedSlots.map((s: any) => structuredClone(s));
      }
      const pick = selectMinimalTokens(candidates, (toks: any) =>
        tx.evaluateMatch(buildLateObserved([...lateOwnSlots, ...toks])).matched,
      );
      if (!pick.matched) return false;
      spec.onLateRelease?.();
      return pick;
    };
    const onLateBlock = (packet: any, getCandidateTokens: any) => {
      if (typeof spec.onLateBlock === 'function') {
        const res = spec.onLateBlock(packet, getCandidateTokens);
        if (res === true || res?.matched === true) spec.onLateRelease?.();
        return res;
      }
      if (!packet?.pos) return false;
      if (packet.epoch != null && packet.epoch !== epoch) return false;
      if (dimension != null && packet.dimension != null && packet.dimension !== dimension) return false;
      const k = cellKey(packet.pos);
      if (!matchFn) {
        if (!trackedKeys.has(k)) return false;
        if (!tx.isNoOpBlock(tx.beforeBlocks.get(k), packet)) {
          tx.fenceHandle?.confirmedGeoKeys?.add(k);
          tx.fenceHandle?.rolledBackGeoKeys?.delete(k);
          placementVerifier?.confirmGeometryCell?.(k, packet);
          spec.onLateRelease?.();
          return true;
        }
        return false;
      }
      ensureLateBlocksSeeded();
      const prev = tx.beforeBlocks.get(k);
      if (tx.isNoOpBlock(prev, packet)) {
        lateBlocksByKey.delete(k);
        if (everChangedKeys.has(k)) {
          tx.fenceHandle?.rolledBackGeoKeys?.add(k);
          tx.fenceHandle?.confirmedGeoKeys?.delete(k);
          placementVerifier?.markGeometryUncertain?.(k, {
            entryRef: tx.fenceHandle,
            active: false,
            epoch,
            dimension,
            ...(spec.fenceTtlMs != null && { ttlMs: spec.fenceTtlMs }),
          });
        }
      } else {
        lateBlocksByKey.set(k, {
          pos: { x: packet.pos.x, y: packet.pos.y, z: packet.pos.z },
          beforeState: prev?.state ?? null,
          beforeStateId: prev?.stateId ?? null,
          afterState: packet.rawName ?? packet.state ?? null,
          afterStateId: packet.stateId ?? null,
          properties: packet.properties ? { ...packet.properties } : {},
        });
        if (writeKeys.includes(k)) {
          const targetSpec = rollbackTargets.get(k);
          if (targetSpec != null || expectedAfterFn != null) {
            if (packetMatchesExpected(targetSpec, expectedAfterFn, packet, prev)) {
              tx.fenceHandle?.confirmedGeoKeys?.add(k);
              tx.fenceHandle?.rolledBackGeoKeys?.delete(k);
              placementVerifier?.confirmGeometryCell?.(k, packet);
            }
          } else {
            tx.fenceHandle?.confirmedGeoKeys?.add(k);
            tx.fenceHandle?.rolledBackGeoKeys?.delete(k);
            placementVerifier?.confirmGeometryCell?.(k, packet);
          }
        }
      }
      return evaluateLateWithTokens(getCandidateTokens);
    };
    const onLateInventory = (matchFn || typeof spec.onLateInventory === 'function')
      ? (ev: any, getCandidateTokens: any) => {
          if (typeof spec.onLateInventory === 'function') {
            const res = spec.onLateInventory(ev, getCandidateTokens);
            if (res === true || res?.matched === true) spec.onLateRelease?.();
            return res;
          }
          if (!matchFn) return false;
          if (ev?.epoch != null && ev.epoch !== epoch) return false;
          if (dimension != null && ev?.dimension != null && ev.dimension !== dimension) return false;
          ensureLateBlocksSeeded();
          return evaluateLateWithTokens(getCandidateTokens);
        }
      : null;

    tx.fenceHandle = placementVerifier.reserveExternalWrite({
      epoch,
      pos: writeCells[0],
      keys: writeKeys,
      onLateBlock,
      onLateInventory,
      mutationRecord,
      getSlotSnapshot: () => snapshotSlots(body, ledger),
      ...(spec.fenceTtlMs != null && { uncertainTtlMs: spec.fenceTtlMs }),
      ...(typeof spec.onLateRollback === 'function' && { onLateRollback: spec.onLateRollback }),
    });
  }

  private async _captureBaseline(tx: Record<string, any>) {
    const { spec, body, ledger, placementVerifier, epoch, writeCells, watchCells, rollbackCells, rawBot } = tx;
    try {
      const input = await spec.beforeSend?.();
      tx.assertPreSend();
      tx.beforeBlocks = captureBlocks(body, dedupeCells([...writeCells, ...watchCells, ...rollbackCells]));
      tx.beforeSlots = snapshotSlots(body, ledger);
      tx.startInventorySeq = ledger ? ledger.seq : (body.authoritativeInventorySeq?.() ?? 0);
      tx.startCraftingSeq = ledger?.craftingSeq ?? 0;
      tx.startArmorSeq = ledger?.armorSeq ?? 0;
      tx.startWindowGen = ledger?.windowGeneration ?? 0;
      tx.startCurrentWindow = rawBot?.currentWindow ?? null;
      tx.beforeVitals = spec.trackVitals ? captureVitals(body) : null;
      tx.beforeMounted = Boolean(rawBot?.vehicle);
      tx.beforeVehicleId = rawBot?.vehicle?.id ?? null;
      if (placementVerifier?.beginExternalInventoryCapture) {
        tx.invCapture = placementVerifier.beginExternalInventoryCapture(
          epoch,
          () => snapshotSlots(body, ledger),
          { writeSeq: tx.fenceHandle?.writeSeq ?? null, onTokens: tx.onCaptureTokens },
        );
        if (tx.fenceHandle) tx.fenceHandle.startTokenSeq = tx.invCapture.startTokenSeq;
      }
      return input;
    } catch (err) {
      if (tx.fenceHandle) placementVerifier?.releaseExternalWrite(tx.fenceHandle);
      tx.cleanupListeners();
      throw notSent(err instanceof Error ? err : new ContractError(E.INTERRUPTED, String(err)));
    }
  }

  private async _wireAndDispatch(tx: Record<string, any>, send: any): Promise<{ done: true; receipt: Record<string, any> } | { done: false }> {
    const {
      spec, body, placementVerifier, ledger, mutationRecord,
      epoch, signal, softYieldSignal, dimension, writeCells, writeKeys,
      trackedKeys, trackAllBlocks, rollbackTargets, expectedAfterFn,
      matchFn, missingDefault, observedBlocksByKey, everChangedKeys,
      pendingNoOpKeys, observed, rawBot,
    } = tx;

    const onServerBlock = (packet: any) => {
      if (tx.waitEnded || !tx.capturing || tx.rejectedByServer || !packet?.pos) return;
      if (!tx.isScopeValid() || packet.epoch !== epoch) return;
      if (dimension != null && packet.dimension != null && packet.dimension !== dimension) return;
      const k = cellKey(packet.pos);
      if (!trackAllBlocks && !trackedKeys.has(k)) return;
      const prev = tx.beforeBlocks.get(k);
      if (tx.isNoOpBlock(prev, packet)) {
        if (observedBlocksByKey.delete(k)) {
          observed.changedBlocks = [...observedBlocksByKey.values()];
        }
        if (everChangedKeys.has(k) && writeKeys.includes(k)) {
          tx.fenceHandle?.rolledBackGeoKeys?.add(k);
          tx.fenceHandle?.confirmedGeoKeys?.delete(k);
          placementVerifier?.markGeometryUncertain?.(k, { entryRef: tx.fenceHandle, active: true, epoch, dimension });
        }
        if (
          rollbackTargets.has(k) &&
          !everChangedKeys.has(k) &&
          !packetMatchesExpected(rollbackTargets.get(k), expectedAfterFn, packet, prev)
        ) {
          if (tx.sent) {
            tx.resolveRejectedByServer();
          } else {
            pendingNoOpKeys.add(k);
          }
        }
        return;
      }
      pendingNoOpKeys.delete(k);
      everChangedKeys.add(k);
      if (!observedBlocksByKey.has(k) && observedBlocksByKey.size >= this.maxObservedBlocks) {
        observed.truncated = true;
        return;
      }
      observedBlocksByKey.set(k, {
        pos: { x: packet.pos.x, y: packet.pos.y, z: packet.pos.z },
        beforeState: prev?.state ?? null,
        beforeStateId: prev?.stateId ?? null,
        afterState: packet.rawName ?? packet.state ?? null,
        afterStateId: packet.stateId ?? null,
        properties: packet.properties ? { ...packet.properties } : {},
      });
      observed.changedBlocks = [...observedBlocksByKey.values()];
      if (writeKeys.includes(k)) {
        const targetSpec = rollbackTargets.get(k);
        if (targetSpec != null || expectedAfterFn != null) {
          if (packetMatchesExpected(targetSpec, expectedAfterFn, packet, prev)) {
            tx.fenceHandle?.confirmedGeoKeys?.add(k);
            tx.fenceHandle?.rolledBackGeoKeys?.delete(k);
            placementVerifier?.confirmGeometryCell?.(k, packet);
          } else {
            tx.fenceHandle?.rolledBackGeoKeys?.add(k);
            tx.fenceHandle?.confirmedGeoKeys?.delete(k);
            placementVerifier?.markGeometryUncertain?.(k, { entryRef: tx.fenceHandle, active: true, epoch, dimension });
          }
        } else {
          tx.fenceHandle?.confirmedGeoKeys?.add(k);
          tx.fenceHandle?.rolledBackGeoKeys?.delete(k);
          placementVerifier?.confirmGeometryCell?.(k, packet);
        }
      }
      tx.triggerCheck();
    };

    const refreshInventoryDiff = () => {
      if (tx.settled || !tx.isScopeValid()) return;
      if (tx.invCapture) {
        const candidates = placementVerifier.peekExternalInvTokens({ sinceTokenId: tx.invCapture.startTokenSeq });
        observed.changedSlots = candidates.map(cloneSlotDiff);
      } else {
        const afterSlots = snapshotSlots(body, ledger);
        observed.changedSlots = diffSlotSnapshots(tx.beforeSlots, afterSlots);
      }
      tx.triggerCheck();
    };

    tx.onCaptureTokens = matchFn
      ? (ev: any, eventKind: any) => {
          if (tx.reconcilingSelf || !tx.capturing || tx.settled || tx.claimedMatch || !tx.isScopeValid()) return;
          if (ev?.epoch != null && ev.epoch !== epoch) return;
          if (dimension != null && ev?.dimension != null && ev.dimension !== dimension) return;
          if (ledger) {
            const seqOk =
              eventKind === 'serverInventory'
                ? ledger.seq > tx.startInventorySeq
                : ledger.seq > tx.startInventorySeq ||
                  ledger.craftingSeq > tx.startCraftingSeq ||
                  ledger.armorSeq > tx.startArmorSeq;
            if (!seqOk) return;
          }
          tx.inventoryObserved = true;
          refreshInventoryDiff();
        }
      : null;

    const onInventoryReceipt = (ev: any) => {
      if (!tx.capturing || tx.settled || tx.claimedMatch || !tx.isScopeValid()) return;
      if (ev?.epoch != null && ev.epoch !== epoch) return;
      if (dimension != null && ev?.dimension != null && ev.dimension !== dimension) return;
      if (ledger && ledger.seq <= tx.startInventorySeq && ledger.craftingSeq <= tx.startCraftingSeq && ledger.armorSeq <= tx.startArmorSeq) {
        return;
      }
      tx.reconcilingSelf = true;
      try {
        placementVerifier?.reconcileExternalInventory?.(ev, () => snapshotSlots(body, ledger));
      } finally {
        tx.reconcilingSelf = false;
      }
      tx.inventoryObserved = true;
      refreshInventoryDiff();
    };

    const onServerInventory = (ev: any) => {
      if (!tx.capturing || tx.settled || tx.claimedMatch || !tx.isScopeValid()) return;
      if (ev?.epoch != null && ev.epoch !== epoch) return;
      if (dimension != null && ev?.dimension != null && ev.dimension !== dimension) return;
      if (ledger && ledger.seq <= tx.startInventorySeq) return;
      tx.reconcilingSelf = true;
      try {
        placementVerifier?.reconcileExternalInventory?.(ev, () => snapshotSlots(body, ledger));
      } finally {
        tx.reconcilingSelf = false;
      }
      tx.inventoryObserved = true;
      refreshInventoryDiff();
    };

    const onOpenWindowPacket = (p: any) => {
      if (!tx.capturing || !p) return;
      observed.windowOpenPending = true;
      tx.latestWireWindow = {
        id: p.windowId,
        rawType: p.inventoryType ?? p.windowType ?? null,
        title: sanitizeWindowTitle(typeof p.windowTitle === 'string' ? p.windowTitle : (p.windowTitle?.toString?.() ?? null)),
      };
    };
    const onWindowOpen = (win: any) => {
      if (!tx.capturing || !win) return;
      const generation = ledger?.current?.id === win.id ? ledger.current.generation : (ledger?.windowGeneration ?? tx.startWindowGen + 1);
      const type = typeof win.type === 'string' ? win.type.replace(/^minecraft:/, '') : (win.type ?? null);
      observed.windowOpened = {
        id: win.id,
        generation,
        type,
        title: sanitizeWindowTitle(typeof win.title === 'string' ? win.title : (tx.latestWireWindow?.title ?? null)),
        slotCount: Array.isArray(win.slots) ? win.slots.length : null,
      };
      observed.windowOpenPending = false;
      tx.triggerCheck();
    };

    const onVitals = () => {
      if (!tx.capturing || !tx.beforeVitals) return;
      const nowVitals = captureVitals(body);
      if (!nowVitals) return;
      if (nowVitals.health !== tx.beforeVitals.health || nowVitals.food !== tx.beforeVitals.food) {
        observed.vitalsDelta = {
          healthBefore: tx.beforeVitals.health,
          healthAfter: nowVitals.health,
          foodBefore: tx.beforeVitals.food,
          foodAfter: nowVitals.food,
        };
        tx.triggerCheck();
      }
    };

    tx.refreshEntityDelta = () => {
      const vehicle = rawBot?.vehicle ?? null;
      const mounted = Boolean(vehicle);
      const vehicleId = vehicle?.id ?? null;
      if (vehicleId !== tx.beforeVehicleId || mounted !== tx.beforeMounted) {
        observed.entityDelta = { mounted, vehicleId };
        return true;
      }
      return false;
    };
    const onVehicleChange = () => {
      if (!tx.capturing) return;
      if (tx.refreshEntityDelta()) tx.triggerCheck();
    };

    const onAbort = () => {
      tx.waitEnded = true;
      if (!tx.settled) {
        tx.settled = true;
        clearTimeout(tx.graceTimer);
        clearTimeout(tx.mainTimer);
        tx.resolveWait('aborted');
      }
    };
    const onEpoch = (nextEpoch: any) => {
      if (nextEpoch !== epoch) tx.invalidateScope('epoch_changed');
    };
    const onDimension = (nextDim: any) => {
      if (dimension != null && nextDim !== undefined && nextDim !== dimension) {
        tx.invalidateScope('dimension_changed');
      }
    };
    const onDeath = () => tx.invalidateScope('death');
    const onLifecycle = (ev: any) => {
      if (!ev || typeof ev !== 'object') return;
      if (ev.type === 'death') tx.invalidateScope('death');
      else if (ev.type === 'end' || ev.type === 'kicked' || ev.type === 'error') {
        tx.invalidateScope('disconnected');
      } else if (ev.type === 'dimension' || ev.type === 'respawn') {
        if (dimension == null || ev.dimension == null || ev.dimension !== dimension) {
          tx.invalidateScope(ev.type === 'dimension' ? 'dimension_changed' : 'respawn');
        }
      }
    };
    const hasWriteCellInChunk = (cx: any, cz: any) =>
      writeCells.some((p: any) => Math.floor(p.x / 16) === cx && Math.floor(p.z / 16) === cz);
    const onBodyChunkUnload = (ev: any) => {
      if (Number.isInteger(ev?.chunkX) && Number.isInteger(ev?.chunkZ) && hasWriteCellInChunk(ev.chunkX, ev.chunkZ)) {
        tx.invalidateScope('chunk_unloaded');
      }
    };
    const onBotColUnload = (corner: any) => {
      if (corner && Number.isFinite(corner.x) && Number.isFinite(corner.z) &&
          hasWriteCellInChunk(Math.floor(corner.x / 16), Math.floor(corner.z / 16))) {
        tx.invalidateScope('chunk_unloaded');
      }
    };
    const onSleep = () => {
      if (tx.waitEnded || !tx.capturing || tx.rejectedByServer || !tx.isScopeValid()) return;
      observed.slept = true;
      if (matchFn) tx.triggerCheck();
      else {
        tx.settled = true;
        tx.waitEnded = true;
        clearTimeout(tx.graceTimer);
        clearTimeout(tx.mainTimer);
        tx.resolveWait('sleep_confirmed');
      }
    };
    const onActionBar = (msg: any) => {
      if (tx.waitEnded || !tx.capturing || tx.rejectedByServer || !tx.isScopeValid()) return;
      const k = typeof msg === 'string'
        ? msg
        : (msg?.translate ?? msg?.json?.translate ?? msg?.extra?.[0]?.translate ?? null);
      if (!k || !Object.hasOwn(BED_ACTIONBAR_MAP, k)) return;
      const mapped = BED_ACTIONBAR_MAP[k];
      if (mapped.kind === 'reject') {
        tx.rejectedReason = mapped.reason;
        tx.resolveRejectedByServer();
      } else {
        observed.slept = true;
        observed.sleepNote = mapped.reason;
        if (matchFn) tx.triggerCheck();
        else {
          tx.settled = true;
          tx.waitEnded = true;
          clearTimeout(tx.graceTimer);
          clearTimeout(tx.mainTimer);
          tx.resolveWait('sleep_confirmed');
        }
      }
    };
    const onBotRespawn = () => {
      if (dimension == null || resolveDimension(body) !== dimension) {
        tx.invalidateScope('dimension_changed');
      }
    };

    body.on?.('serverBlock', onServerBlock);
    body.on?.('inventoryReceipt', onInventoryReceipt);
    body.on?.('serverInventory', onServerInventory);
    body.on?.('serverEquipment', onInventoryReceipt);
    body.on?.('epoch', onEpoch);
    body.on?.('dimension', onDimension);
    body.on?.('death', onDeath);
    body.on?.('lifecycle', onLifecycle);
    body.on?.('chunkUnload', onBodyChunkUnload);
    rawBot?._client?.on?.('open_window', onOpenWindowPacket);
    rawBot?._client?.on?.('open_horse_window', onOpenWindowPacket);
    rawBot?._client?.on?.('unload_chunk', onBodyChunkUnload);
    rawBot?.on?.('windowOpen', onWindowOpen);
    rawBot?.on?.('mount', onVehicleChange);
    rawBot?.on?.('dismount', onVehicleChange);
    rawBot?.on?.('death', onDeath);
    rawBot?.on?.('respawn', onBotRespawn);
    rawBot?.on?.('chunkColumnUnload', onBotColUnload);
    if (spec.trackVitals) rawBot?.on?.('health', onVitals);
    if (spec.trackSleep) {
      rawBot?.on?.('sleep', onSleep);
      rawBot?.on?.('actionBar', onActionBar);
      body.on?.('sleep', onSleep);
      body.on?.('actionBar', onActionBar);
    }
    signal?.addEventListener('abort', onAbort, { once: true });

    tx.cleanupListeners = () => {
      clearTimeout(tx.graceTimer);
      clearTimeout(tx.mainTimer);
      body.off?.('serverBlock', onServerBlock);
      body.off?.('inventoryReceipt', onInventoryReceipt);
      body.off?.('serverInventory', onServerInventory);
      body.off?.('serverEquipment', onInventoryReceipt);
      body.off?.('epoch', onEpoch);
      body.off?.('dimension', onDimension);
      body.off?.('death', onDeath);
      body.off?.('lifecycle', onLifecycle);
      body.off?.('chunkUnload', onBodyChunkUnload);
      rawBot?._client?.off?.('open_window', onOpenWindowPacket);
      rawBot?._client?.off?.('open_horse_window', onOpenWindowPacket);
      rawBot?._client?.off?.('unload_chunk', onBodyChunkUnload);
      rawBot?.off?.('windowOpen', onWindowOpen);
      rawBot?.off?.('mount', onVehicleChange);
      rawBot?.off?.('dismount', onVehicleChange);
      rawBot?.off?.('death', onDeath);
      rawBot?.off?.('respawn', onBotRespawn);
      rawBot?.off?.('chunkColumnUnload', onBotColUnload);
      if (spec.trackVitals) rawBot?.off?.('health', onVitals);
      if (spec.trackSleep) {
        rawBot?.off?.('sleep', onSleep);
        rawBot?.off?.('actionBar', onActionBar);
        body.off?.('sleep', onSleep);
        body.off?.('actionBar', onActionBar);
      }
      signal?.removeEventListener('abort', onAbort);
    };

    const input = await this._captureBaseline(tx);

    if (!tx.sending && !tx.sent && softYieldSignal?.aborted) {
      if (tx.fenceHandle) placementVerifier?.releaseExternalWrite(tx.fenceHandle);
      throw tx.makeSoftYieldError();
    }
    tx.capturing = true;
    if (tx.fenceHandle) placementVerifier?.beginExternalGeometry?.(tx.fenceHandle);

    let dispatchResult;
    tx.startInputsSent = mutationRecord?.inputsSent ?? 0;
    try {
      if (!tx.sending && !tx.sent && softYieldSignal?.aborted) {
        throw tx.makeSoftYieldError();
      }
      if (!tx.sending && !tx.sent && signal?.aborted) {
        const abortErr = signal.reason instanceof ContractError
          ? signal.reason
          : new ContractError(E.INTERRUPTED, 'Transaction aborted before dispatch.');
        throw notSent(abortErr);
      }
      tx.sending = true;
      tx.mutation = mutationRecord?.beginMutation({
        kind: spec.kind ?? (writeKeys.length ? 'block' : 'inventory'),
        ...(writeKeys.length && { cellKey: writeKeys[0] }),
      });
      if (tx.fenceHandle) tx.fenceHandle.mutation = tx.mutation;
      dispatchResult = await send(input);
    } catch (err: any) {
      const hasObservedEffect =
        observedBlocksByKey.size > 0 ||
        observed.changedSlots.length > 0 ||
        Boolean(observed.windowOpened || observed.windowOpenPending || observed.vitalsDelta || observed.entityDelta || observed.slept);
      const reflexPreSend =
        isReflexSuspensionError(err, signal) &&
        (mutationRecord == null || (mutationRecord.inputsSent ?? 0) === tx.startInputsSent) &&
        !hasObservedEffect;
      const cleanPreSend =
        err?.details?.dispatch === 'notSent' ||
        (err?.details?.effects === FX.CONFIRMED &&
          (err?.details?.reason === 'aborted_clean' || err?.details?.rejected === true)) ||
        reflexPreSend;
      if (cleanPreSend) {
        tx.rejectMutation(err?.details?.reason ?? (reflexPreSend ? 'paused_by_reflex' : 'not_sent'));
        if (tx.fenceHandle) placementVerifier?.releaseExternalWrite(tx.fenceHandle);
        throw err?.details?.dispatch === 'notSent' || err?.details?.effects === FX.CONFIRMED ? err : notSent(err);
      }
      tx.sent = true;
      const fenced = tx.fenceHandle && body.epoch === epoch && placementVerifier?.holdExternalWrite(tx.fenceHandle);
      if (!fenced && tx.fenceHandle) placementVerifier?.releaseExternalWrite(tx.fenceHandle);
      return {
        done: true,
        receipt: {
          dispatch: 'sent',
          effects: FX.UNKNOWN,
          goalMet: false,
          observed: structuredClone(observed),
          missingEvidence: missingDefault,
          fencedCells: fenced ? writeCells.map((p: any) => ({ ...p })) : [],
          reason: err?.message || 'send_interrupted',
        },
      };
    }

    if (dispatchResult === false) {
      tx.rejectMutation('send_declined');
      if (tx.fenceHandle) placementVerifier?.releaseExternalWrite(tx.fenceHandle);
      return {
        done: true,
        receipt: {
          dispatch: 'notSent',
          effects: FX.CONFIRMED,
          goalMet: false,
          observed: tx.buildObserved(),
          missingEvidence: [],
          fencedCells: [],
          reason: 'send_declined',
        },
      };
    }
    tx.sent = true;

    // Check once immediately after synchronous dispatch + await for early inbound packets or server rollback.
    if (!tx.settled && pendingNoOpKeys.size > 0) {
      tx.resolveRejectedByServer();
    } else {
      tx.triggerCheck();
    }
    if (!tx.settled) {
      const waitLimit = matchFn
        ? Math.max(1, spec.timeoutMs ?? this.defaultTimeoutMs)
        : Math.max(0, spec.settleMs ?? this.settleMs);
      if (waitLimit === 0) {
        tx.settled = true;
      } else {
        tx.mainTimer = setTimeout(() => {
          tx.waitEnded = true;
          if (!tx.settled) {
            tx.settled = true;
            tx.resolveWait('timeout');
          }
        }, waitLimit);
        await tx.waitPromise;
      }
    }

    if (tx.rejectedByServer) {
      tx.rejectMutation(tx.rejectedReason);
      if (tx.fenceHandle) placementVerifier?.releaseExternalWrite(tx.fenceHandle);
      return {
        done: true,
        receipt: {
          status: 'blocked',
          dispatch: 'sent',
          effects: FX.CONFIRMED,
          goalMet: false,
          confirmed: false,
          observed: structuredClone(observed),
          missingEvidence: [],
          fencedCells: [],
          reason: tx.rejectedReason,
        },
      };
    }

    return { done: false };
  }

  private _reconcileAndFence(tx: Record<string, any>) {
    const {
      body, placementVerifier, ledger, mutationRecord, epoch, signal, dimension,
      writeCells, watchSlotSet, matchFn, missingDefault, observed, rawBot,
    } = tx;

    const isReflexPause = Boolean(signal?.aborted && isReflexSuspensionReason(signal.reason));
    const canConfirmOnSettle = !signal?.aborted || isReflexPause;

    // Refresh slot diff one final time on settle if ledger exists and scope is intact.
    if (!tx.claimedMatch && tx.isScopeValid()) {
      if (tx.invCapture) {
        if (
          tx.isScopeValid() &&
          canConfirmOnSettle &&
          (tx.inventoryObserved ||
            (ledger && (ledger.seq > tx.startInventorySeq || ledger.craftingSeq > tx.startCraftingSeq || ledger.armorSeq > tx.startArmorSeq)))
        ) {
          tx.reconcilingSelf = true;
          try {
            placementVerifier.reconcileExternalInventory?.({ epoch, dimension }, () => snapshotSlots(body, ledger));
          } finally {
            tx.reconcilingSelf = false;
          }
          tx.inventoryObserved = true;
        }
        const candidates = tx.inventoryObserved
          ? placementVerifier.peekExternalInvTokens({ sinceTokenId: tx.invCapture.startTokenSeq })
          : [];
        observed.changedSlots = candidates.map(cloneSlotDiff);
      } else if (
        ledger &&
        (ledger.seq > tx.startInventorySeq || ledger.craftingSeq > tx.startCraftingSeq || ledger.armorSeq > tx.startArmorSeq)
      ) {
        observed.changedSlots = diffSlotSnapshots(tx.beforeSlots, snapshotSlots(body, ledger));
      }
    }

    if (
      !observed.windowOpened &&
      (tx.latestWireWindow != null ||
        (rawBot?.currentWindow && rawBot.currentWindow !== tx.startCurrentWindow) ||
        (ledger?.windowGeneration ?? 0) > tx.startWindowGen)
    ) {
      observed.windowOpenPending = true;
    }
    tx.refreshEntityDelta();

    const buildUnknownReceipt = (missingEvidence: string[], fallbackReason: string) => {
      const hasObservedEffect =
        observed.changedBlocks.length > 0 ||
        observed.changedSlots.length > 0 ||
        Boolean(observed.windowOpened || observed.windowOpenPending || observed.vitalsDelta || observed.entityDelta || observed.slept);
      if (isReflexPause && tx.isScopeValid() && mutationRecord != null && (mutationRecord.inputsSent ?? 0) === tx.startInputsSent && !hasObservedEffect) {
        tx.rejectMutation('paused_by_reflex');
        if (tx.fenceHandle) placementVerifier?.releaseExternalWrite(tx.fenceHandle);
        return {
          dispatch: 'notSent',
          effects: FX.CONFIRMED,
          goalMet: false,
          observed: structuredClone(observed),
          missingEvidence: [],
          fencedCells: [],
          reason: 'paused_by_reflex',
        };
      }
      const reason = tx.invalidatedReason
        ? tx.invalidatedReason
        : body.epoch !== epoch
          ? 'epoch_changed'
          : (dimension != null && resolveDimension(body) !== dimension)
            ? 'dimension_changed'
            : signal?.aborted
              ? 'aborted'
              : fallbackReason;
      const fenced = tx.fenceHandle && tx.isScopeValid() && placementVerifier?.holdExternalWrite(tx.fenceHandle);
      if (!fenced && tx.fenceHandle) placementVerifier?.releaseExternalWrite(tx.fenceHandle);
      const unknownRes: Record<string, unknown> = {
        dispatch: 'sent',
        effects: FX.UNKNOWN,
        goalMet: false,
        observed: structuredClone(observed),
        missingEvidence,
        fencedCells: fenced ? writeCells.map((p: any) => ({ ...p })) : [],
        reason,
      };
      if (tx.mutation && writeCells.length === 0) {
        Object.defineProperty(unknownRes, '_settleAbortedClean', {
          value: () => { tx.rejectMutation('aborted_clean'); },
          enumerable: false,
        });
      }
      return unknownRes;
    };

    if (matchFn) {
      if (tx.claimedMatch) {
        const verdict = tx.evaluateMatch(observed);
        if (verdict.matched && tx.isScopeValid()) {
          if (tx.fenceHandle) placementVerifier?.releaseExternalWrite(tx.fenceHandle);
          return tx.confirmed({
            dispatch: 'sent',
            effects: FX.CONFIRMED,
            goalMet: true,
            observed: structuredClone(observed),
            missingEvidence: [],
            fencedCells: [],
          });
        }
        if (tx.claimedTokens.length) {
          placementVerifier?.unclaimExternalInvTokens?.(tx.claimedTokens);
          tx.claimedTokens = [];
        }
        tx.claimedMatch = false;
      } else if (tx.invCapture) {
        const candidates = tx.inventoryObserved && tx.isScopeValid()
          ? placementVerifier.peekExternalInvTokens({ sinceTokenId: tx.invCapture.startTokenSeq })
          : [];
        if (tx.isScopeValid() && canConfirmOnSettle) {
          const pick = selectMinimalTokens(candidates, (toks: any) =>
            tx.evaluateMatch({ ...observed, changedSlots: toks.map(cloneSlotDiff) }).matched,
          );
          if (pick.matched) {
            observed.changedSlots = candidates.map(cloneSlotDiff);
            placementVerifier.claimExternalInvTokens(pick.consumedTokens);
            tx.claimedTokens = pick.consumedTokens;
            tx.claimedMatch = true;
            if (tx.fenceHandle) placementVerifier?.releaseExternalWrite(tx.fenceHandle);
            return tx.confirmed({
              dispatch: 'sent',
              effects: FX.CONFIRMED,
              goalMet: true,
              observed: structuredClone(observed),
              missingEvidence: [],
              fencedCells: [],
            });
          }
        }
      } else {
        const verdict = tx.evaluateMatch(observed);
        if (verdict.matched && tx.isScopeValid() && canConfirmOnSettle) {
          if (tx.fenceHandle) placementVerifier?.releaseExternalWrite(tx.fenceHandle);
          return tx.confirmed({
            dispatch: 'sent',
            effects: FX.CONFIRMED,
            goalMet: true,
            observed: structuredClone(observed),
            missingEvidence: [],
            fencedCells: [],
          });
        }
      }
      const verdict = tx.evaluateMatch(observed);
      return buildUnknownReceipt(verdict.missing, verdict.missing[0] ?? 'missing_server_receipt');
    }

    // Open (unmatched) action path: report whatever authoritative deltas arrived.
    if (tx.isScopeValid() && canConfirmOnSettle && hasRelevantObservedDiff(observed, { writeCells, watchSlotSet })) {
      if (tx.invCapture && writeCells.length === 0) {
        const candidates = tx.inventoryObserved
          ? placementVerifier.peekExternalInvTokens({ sinceTokenId: tx.invCapture.startTokenSeq })
          : [];
        const toClaim = watchSlotSet ? candidates.filter((t: any) => watchSlotSet.has(t.slot)) : candidates;
        if (toClaim.length) {
          placementVerifier.claimExternalInvTokens(toClaim);
        }
      }
      if (tx.fenceHandle) placementVerifier?.releaseExternalWrite(tx.fenceHandle);
      return tx.confirmed({
        dispatch: 'sent',
        effects: FX.CONFIRMED,
        goalMet: null,
        observed: structuredClone(observed),
        missingEvidence: [],
        fencedCells: [],
      });
    }

    return buildUnknownReceipt(missingDefault, 'missing_server_receipt');
  }
}
