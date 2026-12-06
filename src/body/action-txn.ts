import { isDeepStrictEqual } from 'node:util';
import { ContractError, ERROR_CODES as E, EFFECT_CERTAINTY as FX } from '../contracts/index.js';
import { diffSlotSnapshots, extractItemDamage } from './inventory/player-slots.js';
import { key as cellKey } from './navigation/terrain.js';
import { notSent } from './placement-verifier.js';

const MAX_WINDOW_TITLE_LEN = 128;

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
  const bot = body?.session?.bot ?? body?._bot ?? body?.bot;
  if (!bot) return null;
  return {
    health: typeof bot.health === 'number' ? bot.health : null,
    food: typeof bot.food === 'number' ? bot.food : null,
    saturation: typeof bot.foodSaturation === 'number' ? bot.foodSaturation : null,
  };
}

function resolveDimension(body: any) {
  if (typeof body?.dimension === 'function') {
    try {
      const d = body.dimension();
      if (d !== undefined) return d;
    } catch { /* fall back to session bot dimension when unconnected */ }
  }
  return body?.session?.bot?.game?.dimension ?? null;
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

    let sending = false;
    let sent = false;
    let mutation: any;
    const confirmed = (receipt: any) => {
      if (mutation) mutationRecord.confirmMutation(mutation);
      return receipt;
    };
    const rejectMutation = (reason: any) => { if (mutation) mutationRecord.rejectMutation(mutation, reason); };
    const makeSoftYieldError = () =>
      notSent(
        new ContractError(E.INTERRUPTED, 'Transaction yielded to owner before dispatch.', {
          details: {
            reason: 'yielded_to_owner',
            dispatch: 'notSent',
            wholeCallNotSent: true,
            effects: FX.CONFIRMED,
          },
        })
      );

    const assertPreSend = () => {
      if (body.epoch !== epoch) {
        throw notSent(new ContractError(E.EPOCH_STALE, 'Connection epoch changed before dispatch.'));
      }
      if (!sending && !sent && softYieldSignal?.aborted) {
        throw makeSoftYieldError();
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

    assertPreSend();

    let beforeBlocks = new Map();
    let beforeSlots = new Map();
    let startInventorySeq = 0;
    let startCraftingSeq = 0;
    let startArmorSeq = 0;
    let startWindowGen = 0;
    let startCurrentWindow = null;
    let beforeVitals: any = null;
    let beforeVehicleId: any = null;
    let beforeMounted = false;

    const observedBlocksByKey = new Map();
    const everChangedKeys = new Set();
    const pendingNoOpKeys = new Set();
    const buildObserved = () => ({
      changedBlocks: [...observedBlocksByKey.values()].map((b) => ({ ...b, pos: { ...b.pos }, properties: { ...b.properties } })),
      changedSlots: [],
      windowOpened: null,
      windowOpenPending: false,
      vitalsDelta: null,
      entityDelta: null,
      slept: false,
      sleepNote: null,
      truncated: false,
    });
    const observed: Record<string, any> = buildObserved();

    const evaluateMatch = (obs: any) => {
      if (!matchFn) return { matched: false, missing: [] };
      const res = matchFn(obs);
      if (typeof res === 'boolean') return { matched: res, missing: res ? [] : missingDefault };
      return {
        matched: Boolean(res?.matched),
        missing: Array.isArray(res?.missing) && res.missing.length ? res.missing : (res?.matched ? [] : missingDefault),
      };
    };

    const isNoOpBlock = (prev: any, packet: any) =>
      Boolean(
        !spec.allowSameStateBlock &&
        prev &&
        prev.stateId === (packet.stateId ?? null) &&
        prev.state === (packet.rawName ?? packet.state ?? null) &&
        isDeepStrictEqual(prev.properties ?? {}, packet.properties ?? {})
      );

    // Build automatic late-receipt fence release using the same matchFn or caller hook.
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
    let invCapture: any = null;
    const evaluateLateWithTokens = (getCandidateTokens: any) => {
      const candidates = typeof getCandidateTokens === 'function' ? getCandidateTokens() : [];
      if (invCapture) {
        const pick = selectMinimalTokens(candidates, (toks: any) =>
          evaluateMatch(buildLateObserved(toks.map(cloneSlotDiff))).matched
        );
        if (!pick.matched) return false;
        spec.onLateRelease?.();
        return pick;
      }
      if (!lateOwnSlots) {
        lateOwnSlots = observed.changedSlots.map((s: any) => structuredClone(s));
      }
      const pick = selectMinimalTokens(candidates, (toks: any) =>
        evaluateMatch(buildLateObserved([...lateOwnSlots, ...toks])).matched
      );
      if (!pick.matched) return false;
      spec.onLateRelease?.();
      return pick;
    };
    const onLateBlock = writeKeys.length
      ? (packet: any, getCandidateTokens: any) => {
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
            if (!isNoOpBlock(beforeBlocks.get(k), packet)) {
              fenceHandle?.confirmedGeoKeys?.add(k);
              fenceHandle?.rolledBackGeoKeys?.delete(k);
              placementVerifier?.confirmGeometryCell?.(k, packet);
              spec.onLateRelease?.();
              return true;
            }
            return false;
          }
          ensureLateBlocksSeeded();
          const prev = beforeBlocks.get(k);
          if (isNoOpBlock(prev, packet)) {
            lateBlocksByKey.delete(k);
            if (everChangedKeys.has(k)) {
              fenceHandle?.rolledBackGeoKeys?.add(k);
              fenceHandle?.confirmedGeoKeys?.delete(k);
              placementVerifier?.markGeometryUncertain?.(k, {
                entryRef: fenceHandle,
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
                  fenceHandle?.confirmedGeoKeys?.add(k);
                  fenceHandle?.rolledBackGeoKeys?.delete(k);
                  placementVerifier?.confirmGeometryCell?.(k, packet);
                }
              } else {
                fenceHandle?.confirmedGeoKeys?.add(k);
                fenceHandle?.rolledBackGeoKeys?.delete(k);
                placementVerifier?.confirmGeometryCell?.(k, packet);
              }
            }
          }
          return evaluateLateWithTokens(getCandidateTokens);
        }
      : null;
    const onLateInventory = writeKeys.length && (matchFn || typeof spec.onLateInventory === 'function')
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

    let fenceHandle: any = null;
    if (writeKeys.length && placementVerifier) {
      fenceHandle = placementVerifier.reserveExternalWrite({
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

    let capturing = false;
    let settled = false;
    let waitEnded = false;
    let rejectedByServer = false;
    let rejectedReason = 'rejected_by_server';
    let invalidatedReason: any = null;
    let claimedMatch = false;
    let claimedTokens: any[] = [];
    let inventoryObserved = false;
    let reconcilingSelf = false;
    let resolveWait: any;
    const waitPromise = new Promise((resolve) => {
      resolveWait = resolve;
    });
    let graceTimer: any = null;
    let mainTimer: any = null;

    const isScopeValid = () =>
      !invalidatedReason &&
      body.epoch === epoch &&
      (dimension == null || resolveDimension(body) === dimension);

    const invalidateScope = (reason: any) => {
      if (!invalidatedReason) invalidatedReason = reason;
      waitEnded = true;
      if (!settled) {
        settled = true;
        clearTimeout(graceTimer);
        clearTimeout(mainTimer);
        resolveWait(reason);
      }
    };

    const resolveRejectedByServer = () => {
      if (settled) return;
      waitEnded = true;
      rejectedByServer = true;
      settled = true;
      clearTimeout(graceTimer);
      clearTimeout(mainTimer);
      if (fenceHandle) placementVerifier?.releaseExternalWrite(fenceHandle);
      resolveWait('rejected_by_server');
    };

    const triggerCheck = () => {
      if (waitEnded || settled || !capturing || !isScopeValid()) return;
      if (matchFn) {
        if (invCapture) {
          if (!isScopeValid() || signal?.aborted) return;
          const candidates = inventoryObserved
            ? placementVerifier.peekExternalInvTokens({ sinceTokenId: invCapture.startTokenSeq })
            : [];
          observed.changedSlots = candidates.map(cloneSlotDiff);
          const pick = selectMinimalTokens(candidates, (toks: any) =>
            evaluateMatch({ ...observed, changedSlots: toks.map(cloneSlotDiff) }).matched
          );
          if (!pick.matched) return;
          placementVerifier.claimExternalInvTokens(pick.consumedTokens);
          claimedTokens = pick.consumedTokens;
          claimedMatch = true;
          settled = true;
          resolveWait('matched');
          return;
        }
        if (evaluateMatch(observed).matched) {
          claimedMatch = true;
          settled = true;
          resolveWait('matched');
        }
        return;
      }
      if (hasRelevantObservedDiff(observed, { writeCells, watchSlotSet }) && spec.graceMs !== 0 && !graceTimer) {
        const g = Math.min(spec.graceMs ?? this.graceMs, Math.max(1, spec.settleMs ?? this.settleMs));
        graceTimer = setTimeout(() => {
          waitEnded = true;
          if (!settled) {
            settled = true;
            resolveWait('settled');
          }
        }, g);
        graceTimer.unref?.();
      }
    };

    const onServerBlock = (packet: any) => {
      if (waitEnded || !capturing || rejectedByServer || !packet?.pos) return;
      if (!isScopeValid() || packet.epoch !== epoch) return;
      if (dimension != null && packet.dimension != null && packet.dimension !== dimension) return;
      const k = cellKey(packet.pos);
      if (!trackAllBlocks && !trackedKeys.has(k)) return;
      const prev = beforeBlocks.get(k);
      if (isNoOpBlock(prev, packet)) {
        if (observedBlocksByKey.delete(k)) {
          observed.changedBlocks = [...observedBlocksByKey.values()];
        }
        if (everChangedKeys.has(k) && writeKeys.includes(k)) {
          fenceHandle?.rolledBackGeoKeys?.add(k);
          fenceHandle?.confirmedGeoKeys?.delete(k);
          placementVerifier?.markGeometryUncertain?.(k, { entryRef: fenceHandle, active: true, epoch, dimension });
        }
        if (
          rollbackTargets.has(k) &&
          !everChangedKeys.has(k) &&
          !packetMatchesExpected(rollbackTargets.get(k), expectedAfterFn, packet, prev)
        ) {
          if (sent) {
            resolveRejectedByServer();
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
            fenceHandle?.confirmedGeoKeys?.add(k);
            fenceHandle?.rolledBackGeoKeys?.delete(k);
            placementVerifier?.confirmGeometryCell?.(k, packet);
          } else {
            fenceHandle?.rolledBackGeoKeys?.add(k);
            fenceHandle?.confirmedGeoKeys?.delete(k);
            placementVerifier?.markGeometryUncertain?.(k, { entryRef: fenceHandle, active: true, epoch, dimension });
          }
        } else {
          fenceHandle?.confirmedGeoKeys?.add(k);
          fenceHandle?.rolledBackGeoKeys?.delete(k);
          placementVerifier?.confirmGeometryCell?.(k, packet);
        }
      }
      triggerCheck();
    };

    const refreshInventoryDiff = () => {
      if (settled || !isScopeValid()) return;
      if (invCapture) {
        const candidates = placementVerifier.peekExternalInvTokens({ sinceTokenId: invCapture.startTokenSeq });
        observed.changedSlots = candidates.map(cloneSlotDiff);
      } else {
        const afterSlots = snapshotSlots(body, ledger);
        observed.changedSlots = diffSlotSnapshots(beforeSlots, afterSlots);
      }
      triggerCheck();
    };

    const onCaptureTokens = matchFn
      ? (ev: any, eventKind: any) => {
          if (reconcilingSelf || !capturing || settled || claimedMatch || !isScopeValid()) return;
          if (ev?.epoch != null && ev.epoch !== epoch) return;
          if (dimension != null && ev?.dimension != null && ev.dimension !== dimension) return;
          if (ledger) {
            const seqOk =
              eventKind === 'serverInventory'
                ? ledger.seq > startInventorySeq
                : ledger.seq > startInventorySeq ||
                  ledger.craftingSeq > startCraftingSeq ||
                  ledger.armorSeq > startArmorSeq;
            if (!seqOk) return;
          }
          inventoryObserved = true;
          refreshInventoryDiff();
        }
      : null;

    const onInventoryReceipt = (ev: any) => {
      if (!capturing || settled || claimedMatch || !isScopeValid()) return;
      if (ev?.epoch != null && ev.epoch !== epoch) return;
      if (dimension != null && ev?.dimension != null && ev.dimension !== dimension) return;
      if (ledger && ledger.seq <= startInventorySeq && ledger.craftingSeq <= startCraftingSeq && ledger.armorSeq <= startArmorSeq) {
        return;
      }
      reconcilingSelf = true;
      try {
        placementVerifier?.reconcileExternalInventory?.(ev, () => snapshotSlots(body, ledger));
      } finally {
        reconcilingSelf = false;
      }
      inventoryObserved = true;
      refreshInventoryDiff();
    };

    const onServerInventory = (ev: any) => {
      if (!capturing || settled || claimedMatch || !isScopeValid()) return;
      if (ev?.epoch != null && ev.epoch !== epoch) return;
      if (dimension != null && ev?.dimension != null && ev.dimension !== dimension) return;
      if (ledger && ledger.seq <= startInventorySeq) return;
      reconcilingSelf = true;
      try {
        placementVerifier?.reconcileExternalInventory?.(ev, () => snapshotSlots(body, ledger));
      } finally {
        reconcilingSelf = false;
      }
      inventoryObserved = true;
      refreshInventoryDiff();
    };

    const rawBot = body?.session?.bot ?? body?._bot ?? null;
    let latestWireWindow: any = null;
    const onOpenWindowPacket = (p: any) => {
      if (!capturing || !p) return;
      observed.windowOpenPending = true;
      latestWireWindow = {
        id: p.windowId,
        rawType: p.inventoryType ?? p.windowType ?? null,
        title: sanitizeWindowTitle(typeof p.windowTitle === 'string' ? p.windowTitle : (p.windowTitle?.toString?.() ?? null)),
      };
    };
    const onWindowOpen = (win: any) => {
      if (!capturing || !win) return;
      const generation = ledger?.current?.id === win.id ? ledger.current.generation : (ledger?.windowGeneration ?? startWindowGen + 1);
      const type = typeof win.type === 'string' ? win.type.replace(/^minecraft:/, '') : (win.type ?? null);
      observed.windowOpened = {
        id: win.id,
        generation,
        type,
        title: sanitizeWindowTitle(typeof win.title === 'string' ? win.title : (latestWireWindow?.title ?? null)),
        slotCount: Array.isArray(win.slots) ? win.slots.length : null,
      };
      observed.windowOpenPending = false;
      triggerCheck();
    };

    const onVitals = () => {
      if (!capturing || !beforeVitals) return;
      const nowVitals = captureVitals(body);
      if (!nowVitals) return;
      if (nowVitals.health !== beforeVitals.health || nowVitals.food !== beforeVitals.food) {
        observed.vitalsDelta = {
          healthBefore: beforeVitals.health,
          healthAfter: nowVitals.health,
          foodBefore: beforeVitals.food,
          foodAfter: nowVitals.food,
        };
        triggerCheck();
      }
    };

    const refreshEntityDelta = () => {
      const vehicle = rawBot?.vehicle ?? null;
      const mounted = Boolean(vehicle);
      const vehicleId = vehicle?.id ?? null;
      if (vehicleId !== beforeVehicleId || mounted !== beforeMounted) {
        observed.entityDelta = { mounted, vehicleId };
        return true;
      }
      return false;
    };
    const onVehicleChange = () => {
      if (!capturing) return;
      if (refreshEntityDelta()) triggerCheck();
    };

    const onAbort = () => {
      waitEnded = true;
      if (!settled) {
        settled = true;
        clearTimeout(graceTimer);
        clearTimeout(mainTimer);
        resolveWait('aborted');
      }
    };
    const onEpoch = (nextEpoch: any) => {
      if (nextEpoch !== epoch) invalidateScope('epoch_changed');
    };
    const onDimension = (nextDim: any) => {
      if (dimension != null && nextDim !== undefined && nextDim !== dimension) {
        invalidateScope('dimension_changed');
      }
    };
    const onDeath = () => invalidateScope('death');
    const onLifecycle = (ev: any) => {
      if (!ev || typeof ev !== 'object') return;
      if (ev.type === 'death') invalidateScope('death');
      else if (ev.type === 'end' || ev.type === 'kicked' || ev.type === 'error') {
        invalidateScope('disconnected');
      } else if (ev.type === 'dimension' || ev.type === 'respawn') {
        if (dimension == null || ev.dimension == null || ev.dimension !== dimension) {
          invalidateScope(ev.type === 'dimension' ? 'dimension_changed' : 'respawn');
        }
      }
    };
    const hasWriteCellInChunk = (cx: any, cz: any) =>
      writeCells.some((p) => Math.floor(p.x / 16) === cx && Math.floor(p.z / 16) === cz);
    const onBodyChunkUnload = (ev: any) => {
      if (Number.isInteger(ev?.chunkX) && Number.isInteger(ev?.chunkZ) && hasWriteCellInChunk(ev.chunkX, ev.chunkZ)) {
        invalidateScope('chunk_unloaded');
      }
    };
    const onBotColUnload = (corner: any) => {
      if (corner && Number.isFinite(corner.x) && Number.isFinite(corner.z) &&
          hasWriteCellInChunk(Math.floor(corner.x / 16), Math.floor(corner.z / 16))) {
        invalidateScope('chunk_unloaded');
      }
    };
    const BED_ACTIONBAR_MAP: Record<string, { kind: 'reject' | 'confirm'; reason: string }> = {
      'block.minecraft.bed.no_sleep': { kind: 'reject', reason: 'not_night_or_thunder' },
      'block.minecraft.bed.not_safe': { kind: 'reject', reason: 'monsters_nearby' },
      'block.minecraft.bed.too_far_away': { kind: 'reject', reason: 'bed_too_far' },
      'block.minecraft.bed.occupied': { kind: 'reject', reason: 'bed_occupied' },
      'block.minecraft.bed.obstructed': { kind: 'reject', reason: 'bed_obstructed' },
      'sleep.players_sleeping': { kind: 'confirm', reason: 'waiting_other_players' },
      'sleep.skipping_night': { kind: 'confirm', reason: 'skipping_night' },
    };
    const onSleep = () => {
      if (waitEnded || !capturing || rejectedByServer || !isScopeValid()) return;
      observed.slept = true;
      if (matchFn) triggerCheck();
      else {
        settled = true;
        waitEnded = true;
        clearTimeout(graceTimer);
        clearTimeout(mainTimer);
        resolveWait('sleep_confirmed');
      }
    };
    const onActionBar = (msg: any) => {
      if (waitEnded || !capturing || rejectedByServer || !isScopeValid()) return;
      const key = typeof msg === 'string'
        ? msg
        : (msg?.translate ?? msg?.json?.translate ?? msg?.extra?.[0]?.translate ?? null);
      if (!key || !Object.hasOwn(BED_ACTIONBAR_MAP, key)) return;
      const mapped = BED_ACTIONBAR_MAP[key];
      if (mapped.kind === 'reject') {
        rejectedReason = mapped.reason;
        resolveRejectedByServer();
      } else {
        observed.slept = true;
        observed.sleepNote = mapped.reason;
        if (matchFn) triggerCheck();
        else {
          settled = true;
          waitEnded = true;
          clearTimeout(graceTimer);
          clearTimeout(mainTimer);
          resolveWait('sleep_confirmed');
        }
      }
    };
    const onBotRespawn = () => {
      if (dimension == null || resolveDimension(body) !== dimension) {
        invalidateScope('dimension_changed');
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

    const cleanupListeners = () => {
      clearTimeout(graceTimer);
      clearTimeout(mainTimer);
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

    try {
      let input;
      try {
        input = await spec.beforeSend?.();
        assertPreSend();
        beforeBlocks = captureBlocks(body, dedupeCells([...writeCells, ...watchCells, ...rollbackCells]));
        beforeSlots = snapshotSlots(body, ledger);
        startInventorySeq = ledger ? ledger.seq : (body.authoritativeInventorySeq?.() ?? 0);
        startCraftingSeq = ledger?.craftingSeq ?? 0;
        startArmorSeq = ledger?.armorSeq ?? 0;
        startWindowGen = ledger?.windowGeneration ?? 0;
        startCurrentWindow = rawBot?.currentWindow ?? null;
        beforeVitals = spec.trackVitals ? captureVitals(body) : null;
        beforeMounted = Boolean(rawBot?.vehicle);
        beforeVehicleId = rawBot?.vehicle?.id ?? null;
        if (placementVerifier?.beginExternalInventoryCapture) {
          invCapture = placementVerifier.beginExternalInventoryCapture(
            epoch,
            () => snapshotSlots(body, ledger),
            { writeSeq: fenceHandle?.writeSeq ?? null, onTokens: onCaptureTokens }
          );
          if (fenceHandle) fenceHandle.startTokenSeq = invCapture.startTokenSeq;
        }
      } catch (err) {
        if (fenceHandle) placementVerifier?.releaseExternalWrite(fenceHandle);
        cleanupListeners();
        throw notSent(err instanceof Error ? err : new ContractError(E.INTERRUPTED, String(err)));
      }

      if (!sending && !sent && softYieldSignal?.aborted) {
        if (fenceHandle) placementVerifier?.releaseExternalWrite(fenceHandle);
        throw makeSoftYieldError();
      }
      capturing = true;
      if (fenceHandle) placementVerifier?.beginExternalGeometry?.(fenceHandle);

      let dispatchResult;
      const startInputsSent = mutationRecord?.inputsSent ?? 0;
      try {
        if (!sending && !sent && softYieldSignal?.aborted) {
          throw makeSoftYieldError();
        }
        if (!sending && !sent && signal?.aborted) {
          const abortErr = signal.reason instanceof ContractError
            ? signal.reason
            : new ContractError(E.INTERRUPTED, 'Transaction aborted before dispatch.');
          throw notSent(abortErr);
        }
        sending = true;
        mutation = mutationRecord?.beginMutation({
          kind: spec.kind ?? (writeKeys.length ? 'block' : 'inventory'),
          ...(writeKeys.length && { cellKey: writeKeys[0] }),
        });
        if (fenceHandle) fenceHandle.mutation = mutation;
        dispatchResult = await send(input);
      } catch (err: any) {
        const hasObservedEffect =
          observedBlocksByKey.size > 0 ||
          observed.changedSlots.length > 0 ||
          Boolean(observed.windowOpened || observed.windowOpenPending || observed.vitalsDelta || observed.entityDelta || observed.slept);
        const reflexPreSend =
          isReflexSuspensionError(err, signal) &&
          (mutationRecord == null || (mutationRecord.inputsSent ?? 0) === startInputsSent) &&
          !hasObservedEffect;
        const cleanPreSend =
          err?.details?.dispatch === 'notSent' ||
          (err?.details?.effects === FX.CONFIRMED &&
            (err?.details?.reason === 'aborted_clean' || err?.details?.rejected === true)) ||
          reflexPreSend;
        if (cleanPreSend) {
          rejectMutation(err?.details?.reason ?? (reflexPreSend ? 'paused_by_reflex' : 'not_sent'));
          if (fenceHandle) placementVerifier?.releaseExternalWrite(fenceHandle);
          throw err?.details?.dispatch === 'notSent' || err?.details?.effects === FX.CONFIRMED ? err : notSent(err);
        }
        sent = true;
        const fenced = fenceHandle && body.epoch === epoch && placementVerifier?.holdExternalWrite(fenceHandle);
        if (!fenced && fenceHandle) placementVerifier?.releaseExternalWrite(fenceHandle);
        return {
          dispatch: 'sent',
          effects: FX.UNKNOWN,
          goalMet: false,
          observed: structuredClone(observed),
          missingEvidence: missingDefault,
          fencedCells: fenced ? writeCells.map((p) => ({ ...p })) : [],
          reason: err?.message || 'send_interrupted',
        };
      }
      if (dispatchResult === false) {
        rejectMutation('send_declined');
        if (fenceHandle) placementVerifier?.releaseExternalWrite(fenceHandle);
        return {
          dispatch: 'notSent',
          effects: FX.CONFIRMED,
          goalMet: false,
          observed: buildObserved(),
          missingEvidence: [],
          fencedCells: [],
          reason: 'send_declined',
        };
      }
      sent = true;

      // Check once immediately after synchronous dispatch + await for early inbound packets or server rollback.
      if (!settled && pendingNoOpKeys.size > 0) {
        resolveRejectedByServer();
      } else {
        triggerCheck();
      }
      if (!settled) {
        const waitLimit = matchFn
          ? Math.max(1, spec.timeoutMs ?? this.defaultTimeoutMs)
          : Math.max(0, spec.settleMs ?? this.settleMs);
        if (waitLimit === 0) {
          settled = true;
        } else {
          mainTimer = setTimeout(() => {
            waitEnded = true;
            if (!settled) {
              settled = true;
              resolveWait('timeout');
            }
          }, waitLimit);
          await waitPromise;
        }
      }

      if (rejectedByServer) {
        rejectMutation(rejectedReason);
        if (fenceHandle) placementVerifier?.releaseExternalWrite(fenceHandle);
        return {
          status: 'blocked',
          dispatch: 'sent',
          effects: FX.CONFIRMED,
          goalMet: false,
          confirmed: false,
          observed: structuredClone(observed),
          missingEvidence: [],
          fencedCells: [],
          reason: rejectedReason,
        };
      }

      const isReflexPause = Boolean(signal?.aborted && isReflexSuspensionReason(signal.reason));
      const canConfirmOnSettle = !signal?.aborted || isReflexPause;

      // Refresh slot diff one final time on settle if ledger exists and scope is intact.
      if (!claimedMatch && isScopeValid()) {
        if (invCapture) {
          if (
            isScopeValid() &&
            canConfirmOnSettle &&
            (inventoryObserved ||
              (ledger && (ledger.seq > startInventorySeq || ledger.craftingSeq > startCraftingSeq || ledger.armorSeq > startArmorSeq)))
          ) {
            reconcilingSelf = true;
            try {
              placementVerifier.reconcileExternalInventory?.({ epoch, dimension }, () => snapshotSlots(body, ledger));
            } finally {
              reconcilingSelf = false;
            }
            inventoryObserved = true;
          }
          const candidates = inventoryObserved
            ? placementVerifier.peekExternalInvTokens({ sinceTokenId: invCapture.startTokenSeq })
            : [];
          observed.changedSlots = candidates.map(cloneSlotDiff);
        } else if (
          ledger &&
          (ledger.seq > startInventorySeq || ledger.craftingSeq > startCraftingSeq || ledger.armorSeq > startArmorSeq)
        ) {
          observed.changedSlots = diffSlotSnapshots(beforeSlots, snapshotSlots(body, ledger));
        }
      }

      if (
        !observed.windowOpened &&
        (latestWireWindow != null ||
          (rawBot?.currentWindow && rawBot.currentWindow !== startCurrentWindow) ||
          (ledger?.windowGeneration ?? 0) > startWindowGen)
      ) {
        observed.windowOpenPending = true;
      }
      refreshEntityDelta();

      if (matchFn) {
        if (claimedMatch) {
          const verdict = evaluateMatch(observed);
          if (verdict.matched && isScopeValid()) {
            if (fenceHandle) placementVerifier?.releaseExternalWrite(fenceHandle);
            return confirmed({
              dispatch: 'sent',
              effects: FX.CONFIRMED,
              goalMet: true,
              observed: structuredClone(observed),
              missingEvidence: [],
              fencedCells: [],
            });
          }
          if (claimedTokens.length) {
            placementVerifier?.unclaimExternalInvTokens?.(claimedTokens);
            claimedTokens = [];
          }
          claimedMatch = false;
        } else if (invCapture) {
          const candidates = inventoryObserved && isScopeValid()
            ? placementVerifier.peekExternalInvTokens({ sinceTokenId: invCapture.startTokenSeq })
            : [];
          if (isScopeValid() && canConfirmOnSettle) {
            const pick = selectMinimalTokens(candidates, (toks: any) =>
              evaluateMatch({ ...observed, changedSlots: toks.map(cloneSlotDiff) }).matched
            );
            if (pick.matched) {
              observed.changedSlots = candidates.map(cloneSlotDiff);
              placementVerifier.claimExternalInvTokens(pick.consumedTokens);
              claimedTokens = pick.consumedTokens;
              claimedMatch = true;
              if (fenceHandle) placementVerifier?.releaseExternalWrite(fenceHandle);
              return confirmed({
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
          const verdict = evaluateMatch(observed);
          if (verdict.matched && isScopeValid() && canConfirmOnSettle) {
            if (fenceHandle) placementVerifier?.releaseExternalWrite(fenceHandle);
            return confirmed({
              dispatch: 'sent',
              effects: FX.CONFIRMED,
              goalMet: true,
              observed: structuredClone(observed),
              missingEvidence: [],
              fencedCells: [],
            });
          }
        }
        const hasObservedEffect =
          observed.changedBlocks.length > 0 ||
          observed.changedSlots.length > 0 ||
          Boolean(observed.windowOpened || observed.windowOpenPending || observed.vitalsDelta || observed.entityDelta || observed.slept);
        if (isReflexPause && isScopeValid() && mutationRecord != null && (mutationRecord.inputsSent ?? 0) === startInputsSent && !hasObservedEffect) {
          rejectMutation('paused_by_reflex');
          if (fenceHandle) placementVerifier?.releaseExternalWrite(fenceHandle);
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
        const verdict = evaluateMatch(observed);
        const reason = invalidatedReason
          ? invalidatedReason
          : body.epoch !== epoch
            ? 'epoch_changed'
            : (dimension != null && resolveDimension(body) !== dimension)
              ? 'dimension_changed'
              : signal?.aborted
                ? 'aborted'
                : (verdict.missing[0] ?? 'missing_server_receipt');
        const fenced = fenceHandle && isScopeValid() && placementVerifier?.holdExternalWrite(fenceHandle);
        if (!fenced && fenceHandle) placementVerifier?.releaseExternalWrite(fenceHandle);
        const unknownRes: Record<string, any> = {
          dispatch: 'sent',
          effects: FX.UNKNOWN,
          goalMet: false,
          observed: structuredClone(observed),
          missingEvidence: verdict.missing,
          fencedCells: fenced ? writeCells.map((p) => ({ ...p })) : [],
          reason,
        };
        if (mutation && writeCells.length === 0) {
          Object.defineProperty(unknownRes, '_settleAbortedClean', {
            value: () => { rejectMutation('aborted_clean'); },
            enumerable: false,
          });
        }
        return unknownRes;
      }

      // Open (unmatched) action path: report whatever authoritative deltas arrived.
      if (isScopeValid() && canConfirmOnSettle && hasRelevantObservedDiff(observed, { writeCells, watchSlotSet })) {
        if (invCapture && writeCells.length === 0) {
          const candidates = inventoryObserved
            ? placementVerifier.peekExternalInvTokens({ sinceTokenId: invCapture.startTokenSeq })
            : [];
          const toClaim = watchSlotSet ? candidates.filter((t: any) => watchSlotSet.has(t.slot)) : candidates;
          if (toClaim.length) {
            placementVerifier.claimExternalInvTokens(toClaim);
          }
        }
        if (fenceHandle) placementVerifier?.releaseExternalWrite(fenceHandle);
        return confirmed({
          dispatch: 'sent',
          effects: FX.CONFIRMED,
          goalMet: null,
          observed: structuredClone(observed),
          missingEvidence: [],
          fencedCells: [],
        });
      }

      const hasObservedOpenEffect =
        observed.changedBlocks.length > 0 ||
        observed.changedSlots.length > 0 ||
        Boolean(observed.windowOpened || observed.windowOpenPending || observed.vitalsDelta || observed.entityDelta || observed.slept);
      if (isReflexPause && isScopeValid() && mutationRecord != null && (mutationRecord.inputsSent ?? 0) === startInputsSent && !hasObservedOpenEffect) {
        rejectMutation('paused_by_reflex');
        if (fenceHandle) placementVerifier?.releaseExternalWrite(fenceHandle);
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

      const reason = invalidatedReason
        ? invalidatedReason
        : body.epoch !== epoch
          ? 'epoch_changed'
          : (dimension != null && resolveDimension(body) !== dimension)
            ? 'dimension_changed'
            : signal?.aborted
              ? 'aborted'
              : 'missing_server_receipt';
      const fenced = fenceHandle && isScopeValid() && placementVerifier?.holdExternalWrite(fenceHandle);
      if (!fenced && fenceHandle) placementVerifier?.releaseExternalWrite(fenceHandle);
      const openUnknownRes: Record<string, unknown> = {
        dispatch: 'sent',
        effects: FX.UNKNOWN,
        goalMet: false,
        observed: structuredClone(observed),
        missingEvidence: missingDefault,
        fencedCells: fenced ? writeCells.map((p) => ({ ...p })) : [],
        reason,
      };
      if (mutation && writeCells.length === 0) {
        Object.defineProperty(openUnknownRes, '_settleAbortedClean', {
          value: () => { rejectMutation('aborted_clean'); },
          enumerable: false,
        });
      }
      return openUnknownRes;
    } finally {
      invCapture?.end();
      cleanupListeners();
    }
  }
}
