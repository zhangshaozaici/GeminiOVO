import { ContractError, ERROR_CODES as E } from '../../contracts/index.js';
import type {
  MineflayerBotLike,
  UnknownRecord,
  Vec3Like,
  WindowLike,
} from '../protocol/types.js';
import { asRecord } from '../protocol/types.js';
import type { InvTokenEntry, LateMatchResult, WriteFenceEntry } from './verifier-types.js';
import type { PlacementVerifier } from './placement-verifier.js';

const MAX_WINDOW_TITLE_LEN = 128;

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
  hasCommitAwaitingAck(): boolean;
  markCommitAwaitingAck(): void;
  clearCommitAwaitingAck(): void;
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

export interface ExpectedBlockSpec {
  states: string[] | null;
  props: UnknownRecord | null;
}

export interface TxnBlockPacketLike {
  pos?: Vec3Like;
  epoch?: number;
  dimension?: string | null;
  rawName?: string | null;
  state?: string | null;
  stateId?: number | null;
  properties?: UnknownRecord | null;
  [key: string]: unknown;
}

export interface MatchVerdict {
  matched: boolean;
  missing: string[];
}

export interface ExternalInvCaptureLike {
  startTokenSeq: number;
  end(): void;
}

export interface ActionTxnPlacementVerifierLike {
  setSlotSnapshotProvider?(fn: () => Map<number, UnknownRecord>): void;
  reserveExternalWrite(opts: Parameters<PlacementVerifier['reserveExternalWrite']>[0]): WriteFenceEntry;
  releaseExternalWrite(handle: WriteFenceEntry | null | undefined): void;
  holdExternalWrite(handle: WriteFenceEntry | null | undefined): boolean;
  beginExternalGeometry?(handle: WriteFenceEntry | null | undefined): boolean;
  confirmGeometryCell?(key: string, packet: TxnBlockPacketLike): boolean;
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

export interface ActionTxnLedgerLike {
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
  expectedAfter?: UnknownRecord | ((packet: TxnBlockPacketLike, prev: BlockSnapshotEntry | null | undefined) => boolean);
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
  onLateBlock?: (packet: TxnBlockPacketLike, getCandidateTokens: () => InvTokenEntry[]) => boolean | LateMatchResult;
  onLateInventory?: (ev: UnknownRecord, getCandidateTokens: () => InvTokenEntry[]) => boolean | LateMatchResult;
  onLateRelease?: () => void;
  onLateRollback?: (packet: TxnBlockPacketLike) => boolean;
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

export interface ActionTxnContext {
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
  expectedAfterFn: ((packet: TxnBlockPacketLike, prev: BlockSnapshotEntry | null | undefined) => boolean) | null;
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
  isNoOpBlock: (prev: BlockSnapshotEntry | null | undefined, packet: TxnBlockPacketLike) => boolean;
  isScopeValid: () => boolean;
  invalidateScope: (reason: string) => void;
  resolveRejectedByServer: () => void;
  triggerCheck: () => void;
}

export function sanitizeWindowTitle(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.replace(/[\x00-\x1f\x7f]/g, '').trim();
  return cleaned.length > MAX_WINDOW_TITLE_LEN ? cleaned.slice(0, MAX_WINDOW_TITLE_LEN) : cleaned;
}

export function isReflexSuspensionReason(reason: unknown): boolean {
  if (reason === 'paused_by_reflex') return true;
  if (!reason || typeof reason !== 'object') return false;
  const r = reason as { code?: unknown; message?: unknown; details?: { reason?: unknown } };
  if (r.details?.reason === 'paused_by_reflex') return true;
  if (r.code === E.INTERRUPTED && typeof r.message === 'string') {
    return r.message === 'Paused by reflex.' || r.message === 'Body write interrupted by reflex.';
  }
  return false;
}

export function isReflexSuspensionError(err: unknown, signal: AbortSignal | null | undefined): boolean {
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
  let commitAwaitingAck = false;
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
    hasCommitAwaitingAck: () => commitAwaitingAck,
    markCommitAwaitingAck() { commitAwaitingAck = true; },
    clearCommitAwaitingAck() { commitAwaitingAck = false; },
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
