import { isDeepStrictEqual } from 'node:util';
import { ContractError, ERROR_CODES as E, EFFECT_CERTAINTY as FX } from '../contracts/index.js';
import { diffSlotSnapshots, extractItemDamage } from './inventory/player-slots.js';
import { key as cellKey } from './navigation/terrain.js';
import {
  notSent,
  resolveBodyBot,
  resolveBodyDimension,
  type InvTokenEntry,
  type LateMatchResult,
  type PlacementVerifier,
  type WriteFenceEntry,
} from './placement-verifier.js';
import type {
  MineflayerBotLike,
  UnknownRecord,
  Vec3Like,
  WindowLike,
} from './protocol/types.js';
import { asRecord, asString, errorMessage } from './protocol/types.js';
import { offClientPacket, onClientPacket } from './protocol/protocol-adapter.js';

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

export interface MutationHandle {
  kind: string;
  id: number;
  status: 'pending' | 'confirmed' | 'rejected';
  reason?: string;
  cellKey?: string;
  [key: string]: unknown;
}

export type MutationSummary = {
  inputsSent: number;
  pendingCount: number;
  confirmedCount: number;
  rejectedCount: number;
  isDry: boolean;
  hasPending: boolean;
  hasConfirmed: boolean;
  observedPose: Vec3Like | null;
  edits: Record<string, number>;
};

export type MutationRecord = {
  inputsSent: number;
  markInput(): void;
  beginMutation(meta?: UnknownRecord): MutationHandle;
  confirmMutation(handle: MutationHandle): void;
  rejectMutation(handle: MutationHandle, reason?: string): void;
  recordObservedPose(pos: Vec3Like | null | undefined): void;
  recordEdits(next: Record<string, number> | UnknownRecord): void;
  hasPendingMutation(): boolean;
  hasConfirmedMutation(): boolean;
  pendingMutations?(): Array<{ kind: string; cellKey?: string }>;
  isDry(): boolean;
  summary(): MutationSummary;
};

interface OperationMutationTracker {
  mutationRecord: MutationRecord | UnknownRecord | undefined;
  dispatched: boolean;
  mutated: boolean;
}

export interface DerivedOperationContext {
  _dispatched: boolean;
  _mutated: boolean;
  mutationRecord?: MutationRecord | UnknownRecord;
  derive(next?: UnknownRecord): UnknownRecord & DerivedOperationContext;
  _onDispatched: () => void;
  markDispatched: () => void;
  markMutated: () => void;
  [key: string]: unknown;
}

export interface BlockSnapshotEntry {
  pos: Vec3Like;
  state: string | null;
  stateId: number | null;
  properties: UnknownRecord;
}

export interface ObservedBlockChange {
  pos: Vec3Like;
  beforeState: string | null;
  beforeStateId: number | null;
  afterState: string | null;
  afterStateId: number | null;
  properties: UnknownRecord;
}

export interface SlotDiffEntry {
  slot: number | null;
  before: UnknownRecord | null;
  after: UnknownRecord | null;
  countDelta: number;
  damageDelta: number | null;
  transformed: boolean;
  [key: string]: unknown;
}

export interface VitalsSnapshot {
  health: number | null;
  food: number | null;
  saturation: number | null;
}

export interface WindowOpenedSnapshot {
  id: number;
  generation: number;
  type: string | number | null;
  title: string | null;
  slotCount: number | null;
}

export interface VitalsDeltaSnapshot {
  healthBefore: number | null;
  healthAfter: number | null;
  foodBefore: number | null;
  foodAfter: number | null;
}

export interface EntityDeltaSnapshot {
  mounted: boolean;
  vehicleId: number | null;
}

export interface ActionTxnObserved {
  changedBlocks: ObservedBlockChange[];
  changedSlots: SlotDiffEntry[];
  windowOpened: WindowOpenedSnapshot | null;
  windowOpenPending: boolean;
  vitalsDelta: VitalsDeltaSnapshot | null;
  entityDelta: EntityDeltaSnapshot | null;
  slept: boolean;
  sleepNote: string | null;
  truncated: boolean;
}

export interface ActionTxnReceipt {
  status?: string;
  dispatch: string;
  effects: string;
  goalMet: boolean | null;
  confirmed?: boolean;
  observed: ActionTxnObserved;
  missingEvidence: string[];
  fencedCells: Vec3Like[];
  reason?: string;
  [key: string]: unknown;
}

interface ExpectedBlockSpec {
  states: string[] | null;
  props: UnknownRecord | null;
}

interface BlockPacketLike {
  pos?: Vec3Like;
  epoch?: number;
  dimension?: string | null;
  rawName?: string | null;
  state?: string | null;
  stateId?: number | null;
  properties?: UnknownRecord | null;
  [key: string]: unknown;
}

interface MatchVerdict {
  matched: boolean;
  missing: string[];
}

interface ExternalInvCaptureLike {
  startTokenSeq: number;
  end(): void;
}

export interface ActionTxnPlacementVerifierLike {
  setSlotSnapshotProvider?(fn: () => Map<number, UnknownRecord>): void;
  reserveExternalWrite(opts: Parameters<PlacementVerifier['reserveExternalWrite']>[0]): WriteFenceEntry;
  releaseExternalWrite(handle: WriteFenceEntry | null | undefined): void;
  holdExternalWrite(handle: WriteFenceEntry | null | undefined): boolean;
  beginExternalGeometry?(handle: WriteFenceEntry | null | undefined): boolean;
  confirmGeometryCell?(key: string, packet: BlockPacketLike): boolean;
  markGeometryUncertain?(key: string, opts: Parameters<PlacementVerifier['markGeometryUncertain']>[1]): string;
  beginExternalInventoryCapture?(
    epoch: number,
    getSnapshot: () => Map<number, UnknownRecord>,
    opts: { writeSeq: number | null; onTokens: ((ev: UnknownRecord, eventKind: string | null) => void) | null },
  ): ExternalInvCaptureLike;
  peekExternalInvTokens(opts: { sinceTokenId: number }): InvTokenEntry[];
  claimExternalInvTokens(tokens: InvTokenEntry[] | null | undefined): void;
  unclaimExternalInvTokens?(tokens: InvTokenEntry[] | null | undefined): void;
  reconcileExternalInventory?(ev: UnknownRecord, getSnapshot: () => Map<number, UnknownRecord>): void;
}

interface ActionTxnLedgerLike {
  seq: number;
  craftingSeq?: number;
  armorSeq?: number;
  windowGeneration?: number;
  current?: { id?: number; generation?: number } | null;
  snapshotSlots?(opts?: { includeCrafting?: boolean; includeArmor?: boolean }): Map<number, UnknownRecord>;
}

export interface ActionTxnBodyLike {
  epoch: number;
  dimension?(): string | null | undefined;
  session?: { bot?: MineflayerBotLike | null } | null;
  _bot?: MineflayerBotLike | null;
  bot?: MineflayerBotLike | null;
  observedBlock?(pos: Vec3Like): UnknownRecord | null;
  rawBlock?(pos: Vec3Like): unknown;
  blockAt?(pos: Vec3Like): unknown;
  slotSnapshot?(): unknown;
  inventorySnapshot?(): unknown;
  authoritativeInventorySeq?(): number;
  on?(event: string, listener: (...args: unknown[]) => void): unknown;
  off?(event: string, listener: (...args: unknown[]) => void): unknown;
}

export interface ActionTxnSpec {
  kind?: string;
  epoch?: number;
  dimension?: string | null;
  signal?: AbortSignal | null;
  softYieldSignal?: AbortSignal | null;
  mutationRecord?: MutationRecord | null;
  guard?: () => void;
  writeCells?: Vec3Like[];
  watchCells?: Vec3Like[];
  targetCells?: Array<Vec3Like | (UnknownRecord & { pos?: Vec3Like })>;
  expectedAfter?: UnknownRecord | ((packet: BlockPacketLike, prev: BlockSnapshotEntry | null | undefined) => boolean);
  detectServerRollback?: boolean;
  allowSameStateBlock?: boolean;
  trackAllBlocks?: boolean;
  watchSlots?: number[] | Set<number>;
  match?: (obs: ActionTxnObserved) => boolean | { matched?: boolean; missing?: string[] } | null | undefined;
  missingEvidence?: string[];
  timeoutMs?: number;
  settleMs?: number;
  graceMs?: number;
  fenceTtlMs?: number;
  trackVitals?: boolean;
  trackSleep?: boolean;
  trackInventory?: boolean;
  nonDestructive?: boolean;
  beforeSend?: () => unknown;
  onLateBlock?: (packet: BlockPacketLike, getCandidateTokens: () => InvTokenEntry[]) => boolean | LateMatchResult;
  onLateInventory?: (ev: UnknownRecord, getCandidateTokens: () => InvTokenEntry[]) => boolean | LateMatchResult;
  onLateRelease?: () => void;
  onLateRollback?: (packet: BlockPacketLike) => boolean;
  [key: string]: unknown;
}

export interface ActionTxnManagerOptions {
  body?: ActionTxnBodyLike | null;
  placementVerifier?: PlacementVerifier | ActionTxnPlacementVerifierLike | null;
  ledger?: ActionTxnLedgerLike | null;
  defaultTimeoutMs?: number;
  settleMs?: number;
  graceMs?: number;
  maxObservedBlocks?: number;
}

interface ActionTxnContext {
  spec: ActionTxnSpec;
  body: ActionTxnBodyLike;
  placementVerifier: ActionTxnPlacementVerifierLike | null;
  ledger: ActionTxnLedgerLike | null;
  mutationRecord: MutationRecord | null | undefined;
  epoch: number;
  signal: AbortSignal | null;
  softYieldSignal: AbortSignal | null;
  dimension: string | null | undefined;
  writeCells: Vec3Like[];
  watchCells: Vec3Like[];
  writeKeys: string[];
  watchKeys: string[];
  rollbackTargets: Map<string, ExpectedBlockSpec | null>;
  rollbackCells: Vec3Like[];
  expectedAfterFn: ((packet: BlockPacketLike, prev: BlockSnapshotEntry | null | undefined) => boolean) | null;
  trackedKeys: Set<string>;
  trackAllBlocks: boolean;
  trackInventory: boolean;
  watchSlotSet: Set<number> | null;
  matchFn: ((obs: ActionTxnObserved) => boolean | { matched?: boolean; missing?: string[] } | null | undefined) | null;
  missingDefault: string[];
  rawBot: MineflayerBotLike | null;
  sending: boolean;
  sent: boolean;
  mutation: MutationHandle | undefined;
  beforeBlocks: Map<string, BlockSnapshotEntry | null>;
  beforeSlots: Map<number, UnknownRecord>;
  startInventorySeq: number;
  startCraftingSeq: number;
  startArmorSeq: number;
  startWindowGen: number;
  startCurrentWindow: WindowLike | null;
  beforeVitals: VitalsSnapshot | null;
  beforeVehicleId: number | null;
  beforeMounted: boolean;
  startInputsSent: number;
  observedBlocksByKey: Map<string, ObservedBlockChange>;
  everChangedKeys: Set<string>;
  pendingNoOpKeys: Set<string>;
  buildObserved: () => ActionTxnObserved;
  observed: ActionTxnObserved;
  invCapture: ExternalInvCaptureLike | null;
  fenceHandle: WriteFenceEntry | null;
  capturing: boolean;
  settled: boolean;
  waitEnded: boolean;
  rejectedByServer: boolean;
  rejectedReason: string;
  invalidatedReason: string | null;
  claimedMatch: boolean;
  claimedTokens: InvTokenEntry[];
  inventoryObserved: boolean;
  reconcilingSelf: boolean;
  latestWireWindow: { id: unknown; rawType: unknown; title: string | null } | null;
  graceTimer: ReturnType<typeof setTimeout> | undefined;
  mainTimer: ReturnType<typeof setTimeout> | undefined;
  waitPromise: Promise<unknown>;
  resolveWait: (reason: unknown) => void;
  cleanupListeners: () => void;
  onCaptureTokens: ((ev: UnknownRecord, eventKind: string | null) => void) | null;
  refreshEntityDelta: () => boolean;
  confirmed: (receipt: ActionTxnReceipt) => ActionTxnReceipt;
  rejectMutation: (reason?: string) => void;
  makeSoftYieldError: () => ContractError;
  assertPreSend: () => void;
  evaluateMatch: (obs: ActionTxnObserved) => MatchVerdict;
  isNoOpBlock: (prev: BlockSnapshotEntry | null | undefined, packet: BlockPacketLike) => boolean;
  isScopeValid: () => boolean;
  invalidateScope: (reason: string) => void;
  resolveRejectedByServer: () => void;
  triggerCheck: () => void;
}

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

export function createMutationRecord(): MutationRecord {
  const mutations: MutationHandle[] = [];
  let observedPose: Vec3Like | null = null;
  let edits: Record<string, number> = {};
  const hasPendingMutation = () => mutations.some(handle => handle.status === 'pending');
  const hasConfirmedMutation = () => mutations.some(handle => handle.status === 'confirmed');
  return {
    inputsSent: 0,
    markInput() { this.inputsSent++; },
    beginMutation(meta: UnknownRecord = {}) {
      const handle: MutationHandle = { kind: 'write', ...meta, id: mutations.length + 1, status: 'pending' };
      mutations.push(handle);
      return handle;
    },
    confirmMutation(handle: MutationHandle) { handle.status = 'confirmed'; },
    rejectMutation(handle: MutationHandle, reason?: string) { handle.status = 'rejected'; handle.reason = reason; },
    recordObservedPose(pos: Vec3Like | null | undefined) { observedPose = pos == null ? null : { ...pos }; },
    recordEdits(next: Record<string, number> | UnknownRecord) {
      const nextRec = asRecord(next);
      if (!nextRec) return;
      const merged: Record<string, number> = { ...edits };
      for (const [k, v] of Object.entries(nextRec)) {
        if (typeof v === 'number') merged[k] = v;
      }
      edits = merged;
    },
    hasPendingMutation,
    hasConfirmedMutation,
    pendingMutations() {
      const out: Array<{ kind: string; cellKey?: string }> = [];
      for (const handle of mutations) {
        if (handle.status === 'pending') {
          out.push({ kind: handle.kind, ...(handle.cellKey !== undefined ? { cellKey: handle.cellKey } : {}) });
        }
      }
      return out;
    },
    isDry: () => !hasPendingMutation() && !hasConfirmedMutation(),
    summary() {
      let pendingCount = 0, confirmedCount = 0, rejectedCount = 0;
      for (const handle of mutations) {
        if (handle.status === 'pending') pendingCount++;
        else if (handle.status === 'confirmed') confirmedCount++;
        else if (handle.status === 'rejected') rejectedCount++;
      }
      return {
        inputsSent: this.inputsSent,
        pendingCount,
        confirmedCount,
        rejectedCount,
        isDry: pendingCount === 0 && confirmedCount === 0,
        hasPending: pendingCount > 0,
        hasConfirmed: confirmedCount > 0,
        observedPose: observedPose && { ...observedPose },
        edits: { ...edits },
      };
    },
  };
}

/**
 * Derives a child OperationContext that shares the exact same mutable write/mutation tracker
 * (`mutationRecord`, `_dispatched`, `_mutated`) with its parent so nested helpers never drop
 * dispatch or mutation evidence via shallow `{ ...op }` cloning.
 */
export function deriveOperationContext<T extends object = UnknownRecord>(
  op: T | null | undefined,
  overrides: UnknownRecord = {},
): T & DerivedOperationContext {
  const base: UnknownRecord = op && typeof op === 'object' ? (op as UnknownRecord) : {};
  let tracker = base._mutationTracker as OperationMutationTracker | undefined;
  if (!tracker) {
    tracker = {
      mutationRecord: base.mutationRecord as MutationRecord | UnknownRecord | undefined,
      dispatched: Boolean(base._dispatched),
      mutated: Boolean(base._mutated),
    };
    if (op && typeof op === 'object' && Object.isExtensible(op)) {
      const targetOp = op as UnknownRecord;
      Object.defineProperty(targetOp, '_mutationTracker', { value: tracker, enumerable: false, configurable: true });
      const origOnDispatched = typeof base._onDispatched === 'function' ? base._onDispatched : null;
      const t = tracker;
      Object.defineProperties(targetOp, {
        _dispatched: {
          get() { return t.dispatched; },
          set(v: unknown) { t.dispatched = Boolean(v); },
          enumerable: true,
          configurable: true,
        },
        _mutated: {
          get() { return t.mutated; },
          set(v: unknown) { t.mutated = Boolean(v); },
          enumerable: true,
          configurable: true,
        },
        mutationRecord: {
          get() { return t.mutationRecord; },
          set(v: unknown) { t.mutationRecord = v as MutationRecord | UnknownRecord | undefined; },
          enumerable: true,
          configurable: true,
        },
      });
      if (typeof targetOp.derive !== 'function') {
        Object.defineProperty(targetOp, 'derive', {
          value: (next: UnknownRecord = {}) => deriveOperationContext(op, next),
          enumerable: false,
          configurable: true,
        });
      }
      if (!origOnDispatched) {
        targetOp._onDispatched = () => { t.dispatched = true; };
      }
    }
  }
  const activeTracker = tracker;
  const derived: UnknownRecord = {};
  for (const key of Object.keys(base)) {
    if (key === '_dispatched' || key === '_mutated' || key === 'mutationRecord') continue;
    derived[key] = base[key];
  }
  for (const key of Object.keys(overrides)) {
    if (key === 'mutationRecord') {
      if (overrides.mutationRecord !== undefined) {
        activeTracker.mutationRecord = overrides.mutationRecord as MutationRecord | UnknownRecord;
      }
      continue;
    }
    if (key === '_dispatched') {
      if (overrides._dispatched) activeTracker.dispatched = true;
      continue;
    }
    if (key === '_mutated') {
      if (overrides._mutated) activeTracker.mutated = true;
      continue;
    }
    derived[key] = overrides[key];
  }
  Object.defineProperty(derived, '_mutationTracker', { value: activeTracker, enumerable: false, configurable: true });
  Object.defineProperties(derived, {
    _dispatched: {
      get() { return activeTracker.dispatched; },
      set(v: unknown) { activeTracker.dispatched = Boolean(v); },
      enumerable: true,
      configurable: true,
    },
    _mutated: {
      get() { return activeTracker.mutated; },
      set(v: unknown) { activeTracker.mutated = Boolean(v); },
      enumerable: true,
      configurable: true,
    },
    mutationRecord: {
      get() { return activeTracker.mutationRecord; },
      set(v: unknown) { activeTracker.mutationRecord = v as MutationRecord | UnknownRecord | undefined; },
      enumerable: true,
      configurable: true,
    },
    derive: {
      value: (next: UnknownRecord = {}) => deriveOperationContext(derived, next),
      enumerable: false,
      configurable: true,
    },
  });
  const baseOnDispatched = typeof base._onDispatched === 'function' ? (base._onDispatched as () => void) : null;
  derived._onDispatched = () => {
    activeTracker.dispatched = true;
    baseOnDispatched?.();
  };
  derived.markDispatched = () => { activeTracker.dispatched = true; };
  derived.markMutated = () => { activeTracker.mutated = true; };
  return derived as T & DerivedOperationContext;
}

function isIntegerCell(pos: unknown): pos is Vec3Like {
  const rec = asRecord(pos);
  if (!rec) return false;
  return Number.isSafeInteger(rec.x) && Number.isSafeInteger(rec.y) && Number.isSafeInteger(rec.z);
}

function dedupeCells(cells: unknown): Vec3Like[] {
  if (!Array.isArray(cells) || cells.length === 0) return [];
  const seen = new Map<string, Vec3Like>();
  for (const pos of cells) {
    if (!isIntegerCell(pos)) {
      throw new ContractError(E.BAD_ARGUMENT, 'Transaction cells must have integer x, y, z.');
    }
    const k = cellKey(pos);
    if (!seen.has(k)) seen.set(k, { x: pos.x, y: pos.y, z: pos.z });
  }
  return [...seen.values()];
}

function normalizeExpectedSpec(raw: unknown): ExpectedBlockSpec | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const states = Array.isArray(rec.expectedStates)
    ? (rec.expectedStates as string[])
    : Array.isArray(rec.states)
      ? (rec.states as string[])
      : typeof rec.expectedState === 'string'
        ? [rec.expectedState]
        : typeof rec.state === 'string'
          ? [rec.state]
          : typeof rec.block === 'string'
            ? [rec.block]
            : null;
  const props = asRecord(rec.expectedProps ?? rec.props ?? rec.properties);
  if (!states && !props) return null;
  return { states, props };
}

function resolveRollbackTargets(spec: ActionTxnSpec, writeCells: Vec3Like[]) {
  const perCell = new Map<string, ExpectedBlockSpec | null>();
  const cells: Vec3Like[] = [];
  if (Array.isArray(spec.targetCells) && spec.targetCells.length > 0) {
    const expectedMap = typeof spec.expectedAfter === 'function' ? null : asRecord(spec.expectedAfter);
    for (const item of spec.targetCells) {
      const itemRec = asRecord(item);
      const pos = itemRec?.pos ?? item;
      if (!isIntegerCell(pos)) {
        throw new ContractError(E.BAD_ARGUMENT, 'Transaction targetCells must have integer x, y, z.');
      }
      const cellObj: Vec3Like = { x: pos.x, y: pos.y, z: pos.z };
      const k = cellKey(cellObj);
      const cellExpected = normalizeExpectedSpec(item) ?? normalizeExpectedSpec(expectedMap?.[k] ?? spec.expectedAfter);
      perCell.set(k, cellExpected);
      cells.push(cellObj);
    }
    return { perCell, cells: dedupeCells(cells) };
  }

  if (spec.expectedAfter && writeCells.length > 0) {
    const shared = typeof spec.expectedAfter === 'function' ? null : normalizeExpectedSpec(spec.expectedAfter);
    const expectedMap = typeof spec.expectedAfter === 'function' ? null : asRecord(spec.expectedAfter);
    for (const pos of writeCells) {
      const k = cellKey(pos);
      const cellExpected = shared ?? normalizeExpectedSpec(expectedMap?.[k]);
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

function packetMatchesExpected(
  expectedSpec: ExpectedBlockSpec | null | undefined,
  expectedAfterFn: ((packet: BlockPacketLike, prev: BlockSnapshotEntry | null | undefined) => boolean) | null,
  packet: BlockPacketLike,
  prev: BlockSnapshotEntry | null | undefined,
): boolean {
  if (typeof expectedAfterFn === 'function') {
    return Boolean(expectedAfterFn(packet, prev));
  }
  if (!expectedSpec) return false;
  const afterState = packet.rawName ?? packet.state ?? null;
  if (expectedSpec.states && (afterState === null || !expectedSpec.states.includes(afterState))) return false;
  if (expectedSpec.props) {
    for (const [k, v] of Object.entries(expectedSpec.props)) {
      if (packet.properties?.[k] !== v) return false;
    }
  }
  return true;
}

function captureBlocks(body: ActionTxnBodyLike, cells: Vec3Like[]): Map<string, BlockSnapshotEntry | null> {
  const map = new Map<string, BlockSnapshotEntry | null>();
  if (!cells.length) return map;
  for (const pos of cells) {
    const k = cellKey(pos);
    const liveRaw = body.observedBlock?.(pos) ?? body.rawBlock?.(pos) ?? body.blockAt?.(pos) ?? null;
    if (liveRaw == null) {
      map.set(k, null);
      continue;
    }
    if (typeof liveRaw === 'string') {
      map.set(k, { pos: { ...pos }, state: liveRaw, stateId: null, properties: {} });
      continue;
    }
    const live = asRecord(liveRaw);
    const getProps = typeof live?.getProperties === 'function' ? (live.getProperties as () => UnknownRecord) : null;
    const rawProps = asRecord(live?.properties) ?? (getProps ? asRecord(getProps.call(live)) : null) ?? {};
    map.set(k, live ? {
      pos: { ...pos },
      state: asString(live.rawName) ?? asString(live.state) ?? asString(live.name) ?? null,
      stateId: typeof live.stateId === 'number' ? live.stateId : null,
      properties: { ...rawProps },
    } : null);
  }
  return map;
}

function captureVitals(body: ActionTxnBodyLike): VitalsSnapshot | null {
  const bot = resolveBodyBot(body);
  if (!bot) return null;
  return {
    health: typeof bot.health === 'number' ? bot.health : null,
    food: typeof bot.food === 'number' ? bot.food : null,
    saturation: typeof bot.foodSaturation === 'number' ? bot.foodSaturation : null,
  };
}

function resolveDimension(body: ActionTxnBodyLike): string | null {
  return resolveBodyDimension(body);
}

function normalizeBotSlotItem(item: unknown): UnknownRecord | null {
  const rec = asRecord(item);
  if (!rec) return null;
  if (typeof rec.count === 'number' && rec.count <= 0) return null;
  return {
    state: rec.state ?? (rec.name ? 'known' : 'present_unknown'),
    itemId: rec.itemId ?? rec.type ?? null,
    name: rec.name ?? null,
    count: rec.count ?? 1,
    nbt: rec.nbt ?? null,
    damage: rec.damage ?? extractItemDamage(rec.nbt),
  };
}

function normalizeRawSlots(raw: unknown, { normalizeMineflayer = false } = {}): Map<number, UnknownRecord> {
  const rawRec = asRecord(raw);
  const source = rawRec?.slots ?? raw;
  if (!source) return new Map();
  const map = new Map<number, UnknownRecord>();
  const convert = normalizeMineflayer
    ? normalizeBotSlotItem
    : (v: unknown): UnknownRecord | null => (v != null ? (structuredClone(v) as UnknownRecord) : null);
  if (source instanceof Map) {
    for (const [k, v] of source) {
      const entry = convert(v);
      if (entry != null) map.set(Number(k), entry);
    }
  } else if (Array.isArray(source)) {
    for (let i = 0; i < source.length; i++) {
      const entry = convert(source[i]);
      if (entry != null) map.set(i, entry);
    }
  } else if (typeof source === 'object') {
    for (const [k, v] of Object.entries(source as UnknownRecord)) {
      const entry = convert(v);
      if (entry != null) map.set(Number(k), entry);
    }
  }
  return map;
}

function hasSlotSnapshotSource(body: ActionTxnBodyLike | null | undefined, ledger: ActionTxnLedgerLike | null | undefined): boolean {
  if (typeof ledger?.snapshotSlots === 'function') return true;
  if (typeof body?.slotSnapshot === 'function') return true;
  if (typeof body?.inventorySnapshot === 'function') return true;
  const botInv = body?.session?.bot?.inventory ?? body?._bot?.inventory ?? body?.bot?.inventory;
  return Boolean(botInv?.slots);
}

function snapshotSlots(body: ActionTxnBodyLike | null | undefined, ledger: ActionTxnLedgerLike | null | undefined): Map<number, UnknownRecord> {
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

function cloneSlotDiff(t: SlotDiffEntry): SlotDiffEntry {
  return {
    slot: t.slot,
    before: t.before ? structuredClone(t.before) : null,
    after: t.after ? structuredClone(t.after) : null,
    countDelta: t.countDelta,
    damageDelta: t.damageDelta,
    transformed: t.transformed,
  };
}

function selectMinimalTokens<T>(candidates: T[], evalSlotsFn: (tokens: T[]) => boolean): { matched: boolean; consumedTokens: T[] } {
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

function hasRelevantObservedDiff(
  observed: ActionTxnObserved,
  { writeCells, watchSlotSet }: { writeCells: Vec3Like[]; watchSlotSet: Set<number> | null },
): boolean {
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
    return observed.changedSlots.some((s) => s.slot !== null && watchSlotSet.has(s.slot));
  }
  return observed.changedSlots.length > 0;
}

/**
 * Unified transaction kernel for physical world/inventory/window mutations.
 * Shares the cell write fence with PlacementVerifier and merges inbound
 * block, inventory, window, and vitals receipts under strict epoch/dimension checks.
 */
export class ActionTxnManager {
  #placementVerifier: ActionTxnPlacementVerifierLike | null = null;
  #slotSnapshotProvider: () => Map<number, UnknownRecord>;
  declare body: ActionTxnBodyLike;
  declare ledger: ActionTxnLedgerLike | null;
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
  }: ActionTxnManagerOptions = {}) {
    this.body = body ?? { epoch: 0 };
    this.ledger = ledger;
    this.defaultTimeoutMs = defaultTimeoutMs;
    this.settleMs = settleMs;
    this.graceMs = graceMs;
    this.maxObservedBlocks = maxObservedBlocks;
    this.#slotSnapshotProvider = () => snapshotSlots(this.body, this.ledger);
    this.placementVerifier = placementVerifier;
  }

  get placementVerifier(): ActionTxnPlacementVerifierLike | null {
    return this.#placementVerifier;
  }

  set placementVerifier(verifier: ActionTxnPlacementVerifierLike | null) {
    this.#placementVerifier = verifier ?? null;
    if (
      this.#placementVerifier &&
      typeof this.#placementVerifier.setSlotSnapshotProvider === 'function' &&
      hasSlotSnapshotSource(this.body, this.ledger)
    ) {
      this.#placementVerifier.setSlotSnapshotProvider(this.#slotSnapshotProvider);
    }
  }

  async run(spec: ActionTxnSpec = {}, send?: (input: unknown) => unknown): Promise<ActionTxnReceipt> {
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

  private _createTxnContext(spec: ActionTxnSpec): ActionTxnContext {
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
    const trackInventory = spec.trackInventory !== false;
    const watchSlotSet = Array.isArray(spec.watchSlots) || spec.watchSlots instanceof Set ? new Set<number>(spec.watchSlots) : null;
    const matchFn = typeof spec.match === 'function' ? spec.match : null;
    const missingDefault = Array.isArray(spec.missingEvidence) && spec.missingEvidence.length
      ? [...spec.missingEvidence]
      : ['missing_server_receipt'];

    const observedBlocksByKey = new Map<string, ObservedBlockChange>();
    const everChangedKeys = new Set<string>();
    const pendingNoOpKeys = new Set<string>();
    const buildObserved = (): ActionTxnObserved => ({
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
    const observed: ActionTxnObserved = buildObserved();

    let resolveWait: (reason: unknown) => void = () => {};
    const waitPromise = new Promise<unknown>((resolve) => {
      resolveWait = resolve;
    });

    const tx: ActionTxnContext = {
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
      trackInventory,
      watchSlotSet,
      matchFn,
      missingDefault,
      rawBot: body?.session?.bot ?? body?._bot ?? null,
      sending: false,
      sent: false,
      mutation: undefined,
      beforeBlocks: new Map(),
      beforeSlots: new Map(),
      startInventorySeq: 0,
      startCraftingSeq: 0,
      startArmorSeq: 0,
      startWindowGen: 0,
      startCurrentWindow: null,
      beforeVitals: null,
      beforeVehicleId: null,
      beforeMounted: false,
      startInputsSent: 0,
      observedBlocksByKey,
      everChangedKeys,
      pendingNoOpKeys,
      buildObserved,
      observed,
      invCapture: null,
      fenceHandle: null,
      capturing: false,
      settled: false,
      waitEnded: false,
      rejectedByServer: false,
      rejectedReason: 'rejected_by_server',
      invalidatedReason: null,
      claimedMatch: false,
      claimedTokens: [],
      inventoryObserved: false,
      reconcilingSelf: false,
      latestWireWindow: null,
      graceTimer: undefined,
      mainTimer: undefined,
      waitPromise,
      resolveWait,
      cleanupListeners: () => {},
      onCaptureTokens: null,
      refreshEntityDelta: () => false,
      confirmed: (receipt: ActionTxnReceipt) => {
        if (tx.mutation) mutationRecord?.confirmMutation(tx.mutation);
        return receipt;
      },
      rejectMutation: (reason?: string) => {
        if (tx.mutation) mutationRecord?.rejectMutation(tx.mutation, reason);
      },
      makeSoftYieldError: () =>
        notSent(
          new ContractError(E.INTERRUPTED, 'Transaction yielded to owner before dispatch.', {
            details: {
              reason: 'yielded_to_owner',
              dispatch: 'notSent',
              wholeCallNotSent: true,
              effects: FX.CONFIRMED,
            },
          }),
        ),
      assertPreSend: () => {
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
      },
      evaluateMatch: (obs: ActionTxnObserved): MatchVerdict => {
        if (!matchFn) return { matched: false, missing: [] };
        const res = matchFn(obs);
        if (typeof res === 'boolean') return { matched: res, missing: res ? [] : missingDefault };
        return {
          matched: Boolean(res?.matched),
          missing: Array.isArray(res?.missing) && res.missing.length ? res.missing : (res?.matched ? [] : missingDefault),
        };
      },
      isNoOpBlock: (prev: BlockSnapshotEntry | null | undefined, packet: BlockPacketLike) =>
        Boolean(
          !spec.allowSameStateBlock &&
          prev &&
          prev.stateId === (packet.stateId ?? null) &&
          prev.state === (packet.rawName ?? packet.state ?? null) &&
          isDeepStrictEqual(prev.properties ?? {}, packet.properties ?? {}),
        ),
      isScopeValid: () =>
        !tx.invalidatedReason &&
        body.epoch === epoch &&
        (dimension == null || resolveDimension(body) === dimension),
      invalidateScope: (reason: string) => {
        if (!tx.invalidatedReason) tx.invalidatedReason = reason;
        tx.waitEnded = true;
        if (!tx.settled) {
          tx.settled = true;
          clearTimeout(tx.graceTimer);
          clearTimeout(tx.mainTimer);
          resolveWait(reason);
        }
      },
      resolveRejectedByServer: () => {
        if (tx.settled) return;
        tx.waitEnded = true;
        tx.rejectedByServer = true;
        tx.settled = true;
        clearTimeout(tx.graceTimer);
        clearTimeout(tx.mainTimer);
        if (tx.fenceHandle) placementVerifier?.releaseExternalWrite(tx.fenceHandle);
        resolveWait('rejected_by_server');
      },
      triggerCheck: () => {
        if (tx.waitEnded || tx.settled || !tx.capturing || !tx.isScopeValid()) return;
        if (matchFn) {
          if (tx.invCapture && placementVerifier) {
            if (!tx.isScopeValid() || signal?.aborted) return;
            const candidates = tx.inventoryObserved
              ? placementVerifier.peekExternalInvTokens({ sinceTokenId: tx.invCapture.startTokenSeq })
              : [];
            observed.changedSlots = candidates.map(cloneSlotDiff);
            const pick = selectMinimalTokens(candidates, (toks) =>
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
      },
    };

    return tx;
  }

  private _reserveFence(tx: ActionTxnContext) {
    const {
      spec, placementVerifier, body, ledger, mutationRecord,
      epoch, dimension, writeCells, writeKeys, trackedKeys,
      rollbackTargets, expectedAfterFn, matchFn, observedBlocksByKey,
      everChangedKeys, buildObserved, observed,
    } = tx;
    if (!writeKeys.length || !placementVerifier) return;

    const lateBlocksByKey = new Map<string, ObservedBlockChange>();
    let lateSeeded = false;
    let lateOwnSlots: SlotDiffEntry[] | null = null;
    const ensureLateBlocksSeeded = () => {
      if (lateSeeded) return;
      lateSeeded = true;
      for (const [bk, bv] of observedBlocksByKey) lateBlocksByKey.set(bk, { ...bv });
    };
    const buildLateObserved = (changedSlotsOverride: SlotDiffEntry[] = []): ActionTxnObserved => ({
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
    const evaluateLateWithTokens = (getCandidateTokens?: () => InvTokenEntry[]): boolean | LateMatchResult => {
      const candidates = typeof getCandidateTokens === 'function' ? getCandidateTokens() : [];
      if (tx.invCapture) {
        const pick = selectMinimalTokens(candidates, (toks) =>
          tx.evaluateMatch(buildLateObserved(toks.map(cloneSlotDiff))).matched,
        );
        if (!pick.matched) return false;
        spec.onLateRelease?.();
        return pick;
      }
      if (!lateOwnSlots) {
        lateOwnSlots = observed.changedSlots.map((s) => structuredClone(s));
      }
      const ownSlots = lateOwnSlots;
      const pick = selectMinimalTokens(candidates, (toks) =>
        tx.evaluateMatch(buildLateObserved([...ownSlots, ...toks])).matched,
      );
      if (!pick.matched) return false;
      spec.onLateRelease?.();
      return pick;
    };
    const onLateBlock = (packet: BlockPacketLike, getCandidateTokens: () => InvTokenEntry[]) => {
      if (typeof spec.onLateBlock === 'function') {
        const res = spec.onLateBlock(packet, getCandidateTokens);
        if (res === true || (typeof res === 'object' && res?.matched === true)) spec.onLateRelease?.();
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
        if (packet.liveProbe === true) return false;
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
    const onLateInventory = tx.trackInventory && (matchFn || typeof spec.onLateInventory === 'function')
      ? (ev: UnknownRecord, getCandidateTokens: () => InvTokenEntry[]) => {
          if (typeof spec.onLateInventory === 'function') {
            const res = spec.onLateInventory(ev, getCandidateTokens);
            if (res === true || (typeof res === 'object' && res?.matched === true)) spec.onLateRelease?.();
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
      getSlotSnapshot: tx.trackInventory ? () => snapshotSlots(body, ledger) : null,
      ...(spec.fenceTtlMs != null && { uncertainTtlMs: spec.fenceTtlMs }),
      ...(typeof spec.onLateRollback === 'function' && { onLateRollback: spec.onLateRollback }),
    });
  }

  private async _captureBaseline(tx: ActionTxnContext): Promise<unknown> {
    const { spec, body, ledger, placementVerifier, epoch, writeCells, watchCells, rollbackCells, rawBot } = tx;
    try {
      const input = await spec.beforeSend?.();
      tx.assertPreSend();
      tx.beforeBlocks = captureBlocks(body, dedupeCells([...writeCells, ...watchCells, ...rollbackCells]));
      tx.beforeSlots = tx.trackInventory ? snapshotSlots(body, ledger) : new Map();
      tx.startInventorySeq = tx.trackInventory ? (ledger ? ledger.seq : (body.authoritativeInventorySeq?.() ?? 0)) : 0;
      tx.startCraftingSeq = tx.trackInventory ? (ledger?.craftingSeq ?? 0) : 0;
      tx.startArmorSeq = tx.trackInventory ? (ledger?.armorSeq ?? 0) : 0;
      tx.startWindowGen = ledger?.windowGeneration ?? 0;
      tx.startCurrentWindow = rawBot?.currentWindow ?? null;
      tx.beforeVitals = spec.trackVitals ? captureVitals(body) : null;
      const botVehicle = rawBot?.vehicle as { id?: number } | null | undefined;
      tx.beforeMounted = Boolean(botVehicle);
      tx.beforeVehicleId = botVehicle?.id ?? null;
      if (tx.trackInventory && placementVerifier?.beginExternalInventoryCapture) {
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

  private async _wireAndDispatch(
    tx: ActionTxnContext,
    send: (input: unknown) => unknown,
  ): Promise<{ done: true; receipt: ActionTxnReceipt } | { done: false }> {
    const {
      spec, body, placementVerifier, ledger, mutationRecord,
      epoch, signal, softYieldSignal, dimension, writeCells, writeKeys,
      trackedKeys, trackAllBlocks, rollbackTargets, expectedAfterFn,
      matchFn, missingDefault, observedBlocksByKey, everChangedKeys,
      pendingNoOpKeys, observed, rawBot,
    } = tx;

    const onServerBlock = (rawPacket: unknown) => {
      const packet = asRecord(rawPacket) as BlockPacketLike | null;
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
      if (tx.invCapture && placementVerifier) {
        const candidates = placementVerifier.peekExternalInvTokens({ sinceTokenId: tx.invCapture.startTokenSeq });
        observed.changedSlots = candidates.map(cloneSlotDiff);
      } else {
        const afterSlots = snapshotSlots(body, ledger);
        observed.changedSlots = diffSlotSnapshots(tx.beforeSlots, afterSlots) as SlotDiffEntry[];
      }
      tx.triggerCheck();
    };

    tx.onCaptureTokens = matchFn
      ? (ev: UnknownRecord, eventKind: string | null) => {
          if (tx.reconcilingSelf || !tx.capturing || tx.settled || tx.claimedMatch || !tx.isScopeValid()) return;
          if (ev?.epoch != null && ev.epoch !== epoch) return;
          if (dimension != null && ev?.dimension != null && ev.dimension !== dimension) return;
          if (ledger) {
            const seqOk =
              eventKind === 'serverInventory'
                ? ledger.seq > tx.startInventorySeq
                : ledger.seq > tx.startInventorySeq ||
                  (ledger.craftingSeq ?? 0) > tx.startCraftingSeq ||
                  (ledger.armorSeq ?? 0) > tx.startArmorSeq;
            if (!seqOk) return;
          }
          tx.inventoryObserved = true;
          refreshInventoryDiff();
        }
      : null;

    const onInventoryReceipt = (rawEv: unknown) => {
      const ev = asRecord(rawEv) ?? {};
      if (!tx.capturing || tx.settled || tx.claimedMatch || !tx.isScopeValid()) return;
      if (ev.epoch != null && ev.epoch !== epoch) return;
      if (dimension != null && ev.dimension != null && ev.dimension !== dimension) return;
      if (ledger && ledger.seq <= tx.startInventorySeq && (ledger.craftingSeq ?? 0) <= tx.startCraftingSeq && (ledger.armorSeq ?? 0) <= tx.startArmorSeq) {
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

    const onServerInventory = (rawEv: unknown) => {
      const ev = asRecord(rawEv) ?? {};
      if (!tx.capturing || tx.settled || tx.claimedMatch || !tx.isScopeValid()) return;
      if (ev.epoch != null && ev.epoch !== epoch) return;
      if (dimension != null && ev.dimension != null && ev.dimension !== dimension) return;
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

    const onOpenWindowPacket = (rawP: unknown) => {
      const p = asRecord(rawP);
      if (!tx.capturing || !p) return;
      observed.windowOpenPending = true;
      const rawTitle = p.windowTitle;
      const titleStr = typeof rawTitle === 'string'
        ? rawTitle
        : (rawTitle && typeof rawTitle === 'object' && typeof (rawTitle as { toString?: () => string }).toString === 'function'
            ? (rawTitle as { toString: () => string }).toString()
            : null);
      tx.latestWireWindow = {
        id: p.windowId,
        rawType: p.inventoryType ?? p.windowType ?? null,
        title: sanitizeWindowTitle(titleStr),
      };
    };
    const onWindowOpen = (rawWin: unknown) => {
      const win = asRecord(rawWin) as WindowLike | null;
      if (!tx.capturing || !win) return;
      const generation = ledger?.current?.id === win.id
        ? (ledger.current.generation ?? tx.startWindowGen + 1)
        : (ledger?.windowGeneration ?? tx.startWindowGen + 1);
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
      const vehicle = (rawBot?.vehicle as { id?: number } | null | undefined) ?? null;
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
    const onEpoch = (nextEpoch: unknown) => {
      if (nextEpoch !== epoch) tx.invalidateScope('epoch_changed');
    };
    const onDimension = (nextDim: unknown) => {
      if (dimension != null && nextDim !== undefined && nextDim !== dimension) {
        tx.invalidateScope('dimension_changed');
      }
    };
    const onDeath = () => tx.invalidateScope('death');
    const onLifecycle = (rawEv: unknown) => {
      const ev = asRecord(rawEv);
      if (!ev) return;
      if (ev.type === 'death') tx.invalidateScope('death');
      else if (ev.type === 'end' || ev.type === 'kicked' || ev.type === 'error') {
        tx.invalidateScope('disconnected');
      } else if (ev.type === 'dimension' || ev.type === 'respawn') {
        if (dimension == null || ev.dimension == null || ev.dimension !== dimension) {
          tx.invalidateScope(ev.type === 'dimension' ? 'dimension_changed' : 'respawn');
        }
      }
    };
    const hasWriteCellInChunk = (cx: number, cz: number) =>
      writeCells.some((p) => Math.floor(p.x / 16) === cx && Math.floor(p.z / 16) === cz);
    const onBodyChunkUnload = (rawEv: unknown) => {
      const ev = asRecord(rawEv);
      if (typeof ev?.chunkX === 'number' && Number.isInteger(ev.chunkX) &&
          typeof ev?.chunkZ === 'number' && Number.isInteger(ev.chunkZ) &&
          hasWriteCellInChunk(ev.chunkX, ev.chunkZ)) {
        tx.invalidateScope('chunk_unloaded');
      }
    };
    const onBotColUnload = (rawCorner: unknown) => {
      const corner = asRecord(rawCorner);
      if (corner && typeof corner.x === 'number' && Number.isFinite(corner.x) &&
          typeof corner.z === 'number' && Number.isFinite(corner.z) &&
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
    const onActionBar = (msg: unknown) => {
      if (tx.waitEnded || !tx.capturing || tx.rejectedByServer || !tx.isScopeValid()) return;
      const msgRec = asRecord(msg);
      const jsonRec = asRecord(msgRec?.json);
      const extraFirst = Array.isArray(msgRec?.extra) ? asRecord(msgRec.extra[0]) : null;
      const k = typeof msg === 'string'
        ? msg
        : (asString(msgRec?.translate) ?? asString(jsonRec?.translate) ?? asString(extraFirst?.translate) ?? null);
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
    if (tx.trackInventory) {
      body.on?.('inventoryReceipt', onInventoryReceipt);
      body.on?.('serverInventory', onServerInventory);
      body.on?.('serverEquipment', onInventoryReceipt);
    }
    body.on?.('epoch', onEpoch);
    body.on?.('dimension', onDimension);
    body.on?.('death', onDeath);
    body.on?.('lifecycle', onLifecycle);
    body.on?.('chunkUnload', onBodyChunkUnload);
    onClientPacket(rawBot, 'open_window', onOpenWindowPacket);
    onClientPacket(rawBot, 'open_horse_window', onOpenWindowPacket);
    onClientPacket(rawBot, 'unload_chunk', onBodyChunkUnload);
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
      if (tx.trackInventory) {
        body.off?.('inventoryReceipt', onInventoryReceipt);
        body.off?.('serverInventory', onServerInventory);
        body.off?.('serverEquipment', onInventoryReceipt);
      }
      body.off?.('epoch', onEpoch);
      body.off?.('dimension', onDimension);
      body.off?.('death', onDeath);
      body.off?.('lifecycle', onLifecycle);
      body.off?.('chunkUnload', onBodyChunkUnload);
      offClientPacket(rawBot, 'open_window', onOpenWindowPacket);
      offClientPacket(rawBot, 'open_horse_window', onOpenWindowPacket);
      offClientPacket(rawBot, 'unload_chunk', onBodyChunkUnload);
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

    let dispatchResult: unknown;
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
    } catch (err: unknown) {
      const errRec = asRecord(err);
      const errDetails = asRecord(errRec?.details);
      const hasObservedEffect =
        observedBlocksByKey.size > 0 ||
        observed.changedSlots.length > 0 ||
        Boolean(observed.windowOpened || observed.windowOpenPending || observed.vitalsDelta || observed.entityDelta || observed.slept);
      const reflexPreSend =
        isReflexSuspensionError(err, signal) &&
        (mutationRecord == null || (mutationRecord.inputsSent ?? 0) === tx.startInputsSent) &&
        !hasObservedEffect;
      const cleanPreSend =
        errDetails?.dispatch === 'notSent' ||
        (errDetails?.effects === FX.CONFIRMED &&
          (errDetails?.reason === 'aborted_clean' || errDetails?.rejected === true)) ||
        reflexPreSend;
      if (cleanPreSend) {
        tx.rejectMutation(asString(errDetails?.reason) ?? (reflexPreSend ? 'paused_by_reflex' : 'not_sent'));
        if (tx.fenceHandle) placementVerifier?.releaseExternalWrite(tx.fenceHandle);
        throw errDetails?.dispatch === 'notSent' || errDetails?.effects === FX.CONFIRMED ? err : notSent(err);
      }
      tx.sent = true;
      const fenced = Boolean(tx.fenceHandle && body.epoch === epoch && placementVerifier?.holdExternalWrite(tx.fenceHandle));
      if (!fenced && tx.fenceHandle) placementVerifier?.releaseExternalWrite(tx.fenceHandle);
      return {
        done: true,
        receipt: {
          dispatch: 'sent',
          effects: FX.UNKNOWN,
          goalMet: false,
          observed: structuredClone(observed),
          missingEvidence: missingDefault,
          fencedCells: fenced ? writeCells.map((p) => ({ ...p })) : [],
          reason: errorMessage(err) || 'send_interrupted',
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

  private _reconcileAndFence(tx: ActionTxnContext): ActionTxnReceipt {
    const {
      body, placementVerifier, ledger, mutationRecord, epoch, signal, dimension,
      writeCells, watchSlotSet, matchFn, missingDefault, observed, rawBot,
    } = tx;

    const isReflexPause = Boolean(signal?.aborted && isReflexSuspensionReason(signal.reason));
    const canConfirmOnSettle = !signal?.aborted || isReflexPause;

    // Refresh slot diff one final time on settle if ledger exists and scope is intact.
    if (tx.trackInventory && !tx.claimedMatch && tx.isScopeValid()) {
      if (tx.invCapture && placementVerifier) {
        if (
          tx.isScopeValid() &&
          canConfirmOnSettle &&
          (tx.inventoryObserved ||
            (ledger && (ledger.seq > tx.startInventorySeq || (ledger.craftingSeq ?? 0) > tx.startCraftingSeq || (ledger.armorSeq ?? 0) > tx.startArmorSeq)))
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
        (ledger.seq > tx.startInventorySeq || (ledger.craftingSeq ?? 0) > tx.startCraftingSeq || (ledger.armorSeq ?? 0) > tx.startArmorSeq)
      ) {
        observed.changedSlots = diffSlotSnapshots(tx.beforeSlots, snapshotSlots(body, ledger)) as SlotDiffEntry[];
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

    const buildUnknownReceipt = (missingEvidence: string[], fallbackReason: string): ActionTxnReceipt => {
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
      if (tx.spec.nonDestructive === true && tx.isScopeValid() && !signal?.aborted && !hasObservedEffect) {
        tx.rejectMutation('no_op');
        if (tx.fenceHandle) placementVerifier?.releaseExternalWrite(tx.fenceHandle);
        return {
          ...(tx.spec.kind === 'window_open' ? {} : { status: 'blocked' }),
          dispatch: 'sent',
          effects: FX.CONFIRMED,
          goalMet: false,
          confirmed: false,
          observed: structuredClone(observed),
          missingEvidence: [],
          fencedCells: [],
          reason: 'no_op',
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
      const fenced = Boolean(tx.fenceHandle && tx.isScopeValid() && placementVerifier?.holdExternalWrite(tx.fenceHandle));
      if (!fenced && tx.fenceHandle) placementVerifier?.releaseExternalWrite(tx.fenceHandle);
      const unknownRes: ActionTxnReceipt = {
        dispatch: 'sent',
        effects: FX.UNKNOWN,
        goalMet: false,
        observed: structuredClone(observed),
        missingEvidence,
        fencedCells: fenced ? writeCells.map((p) => ({ ...p })) : [],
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
      } else if (tx.invCapture && placementVerifier) {
        const candidates = tx.inventoryObserved && tx.isScopeValid()
          ? placementVerifier.peekExternalInvTokens({ sinceTokenId: tx.invCapture.startTokenSeq })
          : [];
        if (tx.isScopeValid() && canConfirmOnSettle) {
          const pick = selectMinimalTokens(candidates, (toks) =>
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
      if (tx.invCapture && placementVerifier && writeCells.length === 0) {
        const candidates = tx.inventoryObserved
          ? placementVerifier.peekExternalInvTokens({ sinceTokenId: tx.invCapture.startTokenSeq })
          : [];
        const toClaim = watchSlotSet ? candidates.filter((t) => t.slot !== null && watchSlotSet.has(t.slot)) : candidates;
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
