import {
  ContractError,
  DEFAULT_DEFENSIVE_EDIT_ALLOWANCE,
  EFFECT_CERTAINTY as FX,
  ERROR_CODES as E,
  JOB_STATES as J,
  LIMITS,
  buildRuntimeSurvivalPolicy,
  classifyReceipt,
  getCapability,
  isValidPoint,
  journeyEditDefaults,
  mergeEffects,
  normalizeError,
  type NormalizedError,
} from '../contracts/index.js';
import { DiagnosticLedger } from '../runner/index.js';
import type { BlueprintManager, BlueprintSlicePlan } from './blueprint-manager.js';
import {
  GENERIC_ITEM_CONFIRMED_KEYS,
  ITEM_OBJECTIVE_PLAYBOOKS,
  buildInventorySignature,
  buildSegmentLoopSignature,
  buildStallFingerprint,
  captureTransfer,
  cloneJsonSafe,
  computeWorldRevBucket,
  extractObjectiveConfirmed,
  filterObjectiveConfirmed,
  hasObjectiveCompletionEvidence,
  isObjectiveItemMatch,
  isZeroRemaining,
  mergeObjectiveCheckpointConfirmed,
  objectiveInventory,
  planStockGoal,
  refreshPlanStock,
  resolveObjectiveRequirements,
  safeWorldRev,
  sumConfirmedNumbers,
  toClassifiableReceipt,
  type BookState,
  type MissionBodyInput,
  type MissionObjectiveState,
  type MissionSpentEdits,
  type MissionStockGoal,
  type ObjectiveParams,
  type PlaybookReturnObject,
} from './mission-objective-accounting.js';
import {
  DEFAULT_MAX_SEGMENTS,
  DEFAULT_MAX_TRANSIENT_RETRIES,
  PHYSICAL_PLAYBOOKS,
  UNRECOVERABLE_REASONS,
  appendBoundedStdout,
  appendSegmentDiagnostics,
  buildCompactEscalationReceipt,
  evaluateRecoveryRule,
  isMakeRoomAuthorized,
  isRoomAcquiringPlaybook,
  resolveAvoidHeading,
  sanitizeBookState,
  suggestEscalationDecision,
  type EvaluateRecoveryRuleInput,
  type MissionPolicyLike,
  type MissionSegment,
  type RecoveryRuleResult,
  type ToolSnapshotLike,
} from './mission-recovery-policy.js';
import {
  asNumber,
  asRecord,
  asString,
  isRecord,
  type DaemonBodyPortLike,
  type DaemonRunnerLike,
  type PlanBudget,
  type PlanRecord,
  type Point3,
  type RunnerJobHandle,
  type SnapshotLike,
  type TacticalFrameLike,
  type UnknownRecord,
} from './types.js';

export {
  computeWorldRevBucket,
  buildInventorySignature,
  buildStallFingerprint,
  resolveAvoidHeading,
  buildCompactEscalationReceipt,
  suggestEscalationDecision,
};

export interface MissionRunnerLike {
  start?: (opts: UnknownRecord, dispatchArg?: unknown) => unknown;
  run?: (opts: UnknownRecord, dispatchArg?: unknown) => unknown;
  waitForHandoff?: () => Promise<unknown> | unknown;
}

export type MissionRunnerInput = MissionRunnerLike | DaemonRunnerLike | null | undefined;

export interface MissionStallRecord {
  fingerprint: string;
  targetKey: string;
  inventorySig: string;
  worldRevBucket: number;
  count: number;
  reason: string;
  stalled: boolean;
  deferredUntil: number;
  [key: string]: unknown;
}

export interface MissionMemoryStoreLike {
  recordStall?: (opts: {
    worldKey?: string;
    targetKey?: string;
    inventorySig?: string;
    worldRevBucket?: number;
    reason?: string;
    threshold?: number;
    deferMs?: number;
    now?: number;
  }) => UnknownRecord;
  isStallDeferred?: (opts: {
    worldKey?: string;
    targetKey?: string;
    inventorySig?: string;
    worldRevBucket?: number;
    now?: number;
  }) => UnknownRecord | null;
  clearStall?: (opts: { worldKey?: string; targetKey?: string }) => unknown;
}

export type OverrideLoadedHandler = (details: Array<{ name: string; path: string; sha256: string }>) => void;

export interface MissionSupervisorOptions {
  getRunner?: (() => MissionRunnerInput) | MissionRunnerInput;
  getBody?: (() => MissionBodyInput) | MissionBodyInput;
  getPolicy?: (() => MissionPolicyLike | null | undefined) | MissionPolicyLike | null;
  getOverrideDir?: (() => string | undefined) | string;
  overrideDir?: string;
  getMemoryStore?: (() => MissionMemoryStoreLike | null | undefined) | MissionMemoryStoreLike | null;
  getBlueprintManager?: (() => BlueprintManager | null | undefined) | BlueprintManager | null;
  getWorldKey?: (() => string) | string | null;
  onOverrideLoaded?: OverrideLoadedHandler | null;
  stallThreshold?: number;
  wallMs?: number;
  maxWriteCalls?: number;
  maxReadCalls?: number;
  maxSegments?: number;
}

export interface MissionInvocation {
  playbook: string;
  params?: ObjectiveParams;
  version?: number;
  overrideDir?: string;
  mode?: string;
  [key: string]: unknown;
}

export type MissionReceiptCapture = (cap: string, args: UnknownRecord) => ((res: unknown) => void) | undefined;
export type MissionDispatchFn = (cap: string, args: UnknownRecord, ctx?: UnknownRecord) => unknown;

export interface SegmentProgress {
  confirmed?: Record<string, number>;
  remaining?: unknown;
  first_blocker?: unknown;
  unconfirmed?: unknown;
  unconfirmed_count?: number;
  recovered_blocked?: UnknownRecord;
  diagnostic_reasons?: Record<string, number>;
  [key: string]: unknown;
}

export interface SegmentPhases {
  action_gaps_ms?: number[];
  fork_to_ready_ms?: number;
  first_rpc_ms?: number;
  prewarm_outcome?: unknown;
  [key: string]: unknown;
}

export interface SegmentTruncated {
  stdout_chars?: number;
  stdout_lines?: number;
  stderr_chars?: number;
  stderr_records?: number;
  returned_chars?: number;
  [key: string]: unknown;
}

export interface SegmentResult {
  state: string;
  error?: NormalizedError | null;
  elapsed_ms?: number;
  api_calls?: number;
  effects: string;
  stdout?: string;
  stderr?: string;
  returned?: unknown;
  truncated?: SegmentTruncated;
  phases?: SegmentPhases;
  compactEligible?: boolean;
  progress?: SegmentProgress | null;
  stderrRows?: unknown[];
  [key: string]: unknown;
}

export interface MissionRunnerHandle {
  readonly pid: number | null;
  done: Promise<SegmentResult>;
  stop?: () => Promise<unknown> | unknown;
  softYield?: (opts?: UnknownRecord) => Promise<unknown> | unknown;
}

export interface MissionHandle extends RunnerJobHandle {
  readonly pid: number | null;
  done: Promise<SegmentResult>;
  softYield: (opts?: UnknownRecord) => Promise<SegmentResult>;
  stop: () => Promise<SegmentResult>;
}

export interface MissionObjectiveSpec {
  playbook: string;
  params: ObjectiveParams;
  version?: number;
}

export interface MissionPrimaryCheckpoint {
  objective: MissionObjectiveSpec;
  confirmed: Record<string, number>;
  remaining: unknown;
  bookState: BookState | undefined;
  spentEdits: MissionSpentEdits;
}

export interface MissionCheckpoint {
  objective: MissionObjectiveSpec;
  book: string;
  confirmed: Record<string, number>;
  uncertain: unknown[];
  remaining: unknown;
  attempts: number;
  budget: PlanBudget;
}

export interface ActiveMissionEntry {
  invocation: MissionInvocation;
  checkpoint: MissionCheckpoint;
  primaryCheckpoint: MissionPrimaryCheckpoint;
}

export interface ActiveMissionProgress {
  playbook: string | null;
  item: string | null;
  target: number;
  confirmed: number;
  remaining: number;
}

export interface MissionGate {
  isStopping?: () => boolean;
  isSoftYielded?: () => boolean;
  isTimedOut?: () => boolean;
  markTimedOut?: () => void;
  deadlineMono?: number;
}

export interface LaunchSegmentOptions {
  segment: MissionSegment;
  checkpoint: MissionCheckpoint;
  primaryCheckpoint?: MissionPrimaryCheckpoint;
  overrideDir?: string;
  dispatch: MissionDispatchFn;
  policy: MissionPolicyLike;
  snapshot: SnapshotLike | UnknownRecord | null;
  wallMs?: number;
  missionGate?: MissionGate;
  onDispatchOutcome?: (cap: string, res: unknown) => void;
  getTactical?: (() => TacticalFrameLike | UnknownRecord | null | undefined) | null;
  captureReceipt?: MissionReceiptCapture | null;
}

export interface SegmentMergeStats {
  segConfirmedGain: number;
  segRemainingDropped: boolean;
  unbackedZeroRemaining: boolean;
}

export interface SegmentDispatchObserverState {
  lastDispatchPos: Point3 | null;
  itemGain: boolean;
  routeProgress: boolean;
  unknown: boolean;
}

export interface MissionPlanContext {
  budget?: PlanBudget | null;
  deadlineMono?: number | null;
}

export interface MissionStartOptions {
  dispatch?: MissionDispatchFn;
  checkAdmission?: (() => void) | null;
  waitForResume?: (() => Promise<unknown> | null | undefined) | null;
  plan?: MissionPlanContext | Pick<PlanRecord, 'budget' | 'deadlineMono'> | null;
  objectiveState?: MissionObjectiveState | null;
  getTactical?: (() => TacticalFrameLike | UnknownRecord | null | undefined) | null;
  onRunnerPhases?: ((phases: SegmentPhases | undefined) => void) | null;
  onVerified?: (() => void) | null;
}

export interface MissionState {
  invocation: MissionInvocation;
  dispatch: MissionDispatchFn;
  checkAdmission: (() => void) | null;
  waitForResume: (() => Promise<unknown> | null | undefined) | null;
  objectiveState: MissionObjectiveState | null;
  getTactical: (() => TacticalFrameLike | UnknownRecord | null | undefined) | null;
  onRunnerPhases: ((phases: SegmentPhases | undefined) => void) | null;
  onVerified: (() => void) | null;
  startMono: number;
  missionDeadlineMono: number;
  overrideDir: string | undefined;
  stockGoal: MissionStockGoal | null;
  captureReceipt: MissionReceiptCapture | null;
  primaryCheckpoint: MissionPrimaryCheckpoint;
  checkpoint: MissionCheckpoint;
  stopping: boolean;
  softYielded: boolean;
  timedOut: boolean;
  currentHandle: MissionRunnerHandle | null;
  stopListeners: Set<() => void>;
  softYieldListeners: Set<(opts: UnknownRecord) => void>;
  aggApiCalls: number;
  aggEffects: string;
  aggStdout: string;
  aggStdoutOmitted: number;
  aggStdoutLines: number;
  aggLedger: DiagnosticLedger;
  hasAggregateDiagnostics: boolean;
  aggDiagnosticReasons: Record<string, number>;
  aggStderrCharsTruncated: number;
  aggStderrRecordsTruncated: number;
  aggReturnedCharsTruncated: number;
  aggCompactEligible: boolean;
  aggFirstBlocker: unknown;
  lastSegProgress: SegmentProgress | null;
  aggUnconfirmed: unknown[];
  unconfirmedSeen: Set<string>;
  aggPhases: {
    action_gaps_ms: number[];
    fork_to_ready_ms?: number;
    first_rpc_ms?: number;
    prewarm_outcome?: unknown;
  };
  firstForkRecorded: boolean;
  attemptedStrategies: Set<string>;
  failedStrategies: Set<string>;
  sustainCraftCount: number;
  transientRetryCount: number;
  primarySegments: number;
  lastProgressScore: number;
  lastRemaining: unknown;
  prevZeroProgressPrimarySig: string | null;
  lastSegRetObj: PlaybookReturnObject | null;
  needsPreflight: boolean;
  nextSegment: MissionSegment | null;
  activeBlueprintSlice: BlueprintSlicePlan | null;
  timeoutPromise: Promise<void>;
}

export type ScheduledRecoveryResult = RecoveryRuleResult & { scheduled: boolean };

function isPromiseLike(v: unknown): v is PromiseLike<unknown> {
  return Boolean(v) && (typeof v === 'object' || typeof v === 'function') && typeof (v as { then?: unknown }).then === 'function';
}

function isRunnerHandle(v: unknown): v is MissionRunnerHandle {
  const rec = asRecord(v);
  return Boolean(rec && isPromiseLike(rec.done));
}

function isStartRunner(v: unknown): v is { start: (opts: UnknownRecord, dispatchArg?: unknown) => unknown } {
  return Boolean(v) && typeof v === 'object' && typeof (v as { start?: unknown }).start === 'function';
}

function isRunRunner(v: unknown): v is { run: (opts: UnknownRecord, dispatchArg?: unknown) => unknown } {
  return Boolean(v) && typeof v === 'object' && typeof (v as { run?: unknown }).run === 'function';
}

function normalizeMissionInvocation(raw: MissionInvocation | UnknownRecord): MissionInvocation {
  const params = asRecord(raw.params) ?? undefined;
  const version = asNumber(raw.version);
  const overrideDir = asString(raw.overrideDir);
  const playbook = asString(raw.playbook) ?? '';
  return {
    ...raw,
    playbook,
    ...(params !== undefined ? { params } : {}),
    ...(version !== undefined ? { version } : {}),
    ...(overrideDir !== undefined ? { overrideDir } : {}),
  };
}

function isPlanBudget(v: unknown): v is PlanBudget {
  const rec = asRecord(v);
  return Boolean(
    rec &&
      typeof rec.wallMs === 'number' &&
      typeof rec.writeCalls === 'number' &&
      typeof rec.readCalls === 'number' &&
      typeof rec.usedWriteCalls === 'number' &&
      typeof rec.usedReadCalls === 'number'
  );
}

function normalizeMissionStartOptions(raw: MissionStartOptions | UnknownRecord): MissionStartOptions {
  const rec = asRecord(raw);
  if (!rec) return {};
  const planRec = asRecord(rec.plan);
  const plan: MissionPlanContext | null = planRec
    ? {
        ...(isPlanBudget(planRec.budget) ? { budget: planRec.budget } : {}),
        deadlineMono: typeof planRec.deadlineMono === 'number' ? planRec.deadlineMono : null,
      }
    : null;
  const objectiveStateRec = asRecord(rec.objectiveState);
  return {
    dispatch: typeof rec.dispatch === 'function' ? (rec.dispatch as MissionDispatchFn) : undefined,
    checkAdmission: typeof rec.checkAdmission === 'function' ? (rec.checkAdmission as () => void) : null,
    waitForResume:
      typeof rec.waitForResume === 'function'
        ? (rec.waitForResume as () => Promise<unknown> | null | undefined)
        : null,
    plan,
    objectiveState: objectiveStateRec ? (objectiveStateRec as MissionObjectiveState) : null,
    getTactical:
      typeof rec.getTactical === 'function'
        ? (rec.getTactical as () => TacticalFrameLike | UnknownRecord | null | undefined)
        : null,
    onRunnerPhases:
      typeof rec.onRunnerPhases === 'function'
        ? (rec.onRunnerPhases as (phases: SegmentPhases | undefined) => void)
        : null,
    onVerified: typeof rec.onVerified === 'function' ? (rec.onVerified as () => void) : null,
  };
}

export class MissionSupervisor {
  getRunner: () => MissionRunnerInput;
  getBody: () => MissionBodyInput;
  getPolicy: () => MissionPolicyLike | null | undefined;
  getOverrideDir: () => string | undefined;
  getMemoryStore: () => MissionMemoryStoreLike | null | undefined;
  getBlueprintManager: () => BlueprintManager | null | undefined;
  getWorldKey: () => string;
  onOverrideLoaded: OverrideLoadedHandler | null;
  stallThreshold: number;
  wallMs: number;
  maxWriteCalls: number | undefined;
  maxReadCalls: number | undefined;
  maxSegments: number;
  _activeMission: ActiveMissionEntry | null;
  _localStalls: Map<string, MissionStallRecord>;
  _failedClusters: Map<string, number>;
  _failedClusterEpoch: number | null;

  constructor({
    getRunner,
    getBody,
    getPolicy,
    getOverrideDir,
    overrideDir,
    getMemoryStore = null,
    getBlueprintManager = null,
    getWorldKey = null,
    onOverrideLoaded = null,
    stallThreshold = 3,
    wallMs = LIMITS.RUN_SCRIPT_WALL_MS,
    maxWriteCalls,
    maxReadCalls,
    maxSegments = DEFAULT_MAX_SEGMENTS,
  }: MissionSupervisorOptions = {}) {
    this.getRunner = typeof getRunner === 'function' ? getRunner : () => getRunner;
    this.getBody = typeof getBody === 'function' ? getBody : () => getBody;
    this.getPolicy = typeof getPolicy === 'function' ? getPolicy : () => (getPolicy ?? {});
    this.getOverrideDir = typeof getOverrideDir === 'function'
      ? getOverrideDir
      : () => (overrideDir ?? process.env.GEMINI_OVO_PLAYBOOK_OVERRIDE_DIR ?? undefined);
    this.getMemoryStore = typeof getMemoryStore === 'function' ? getMemoryStore : () => getMemoryStore;
    this.getBlueprintManager = typeof getBlueprintManager === 'function' ? getBlueprintManager : () => getBlueprintManager;
    this.getWorldKey = typeof getWorldKey === 'function' ? getWorldKey : () => (getWorldKey ?? 'local');
    this.onOverrideLoaded = typeof onOverrideLoaded === 'function' ? onOverrideLoaded : null;
    this.stallThreshold = Number.isSafeInteger(stallThreshold) && stallThreshold >= 2 ? stallThreshold : 3;
    this.wallMs = Math.min(wallMs, LIMITS.RUN_SCRIPT_WALL_MS);
    this.maxWriteCalls = maxWriteCalls;
    this.maxReadCalls = maxReadCalls;
    this.maxSegments = Math.max(2, maxSegments);
    this._activeMission = null;
    this._localStalls = new Map();
    this._failedClusters = new Map();
    this._failedClusterEpoch = null;
  }

  _getActiveFailedClusters(dimension: unknown, now = Date.now()): string[] {
    const dim = String(dimension ?? 'overworld');
    const curEpoch = this.getBody?.()?.epoch ?? null;
    if (curEpoch != null && this._failedClusterEpoch != null && curEpoch !== this._failedClusterEpoch) {
      this._failedClusters.clear();
    }
    this._failedClusterEpoch = curEpoch;
    const out: string[] = [];
    for (const [k, exp] of this._failedClusters) {
      if (exp <= now) { this._failedClusters.delete(k); continue; }
      if (k.startsWith(`${dim}|`)) out.push(k.slice(dim.length + 1));
    }
    return out.slice(-32);
  }

  _recordFailedClusters(dimension: unknown, keys: unknown, ttlMs = 90_000, now = Date.now()): void {
    if (!Array.isArray(keys) || !keys.length) return;
    const dim = String(dimension ?? 'overworld');
    for (const ck of keys) {
      if (typeof ck === 'string' && ck.trim()) {
        this._failedClusters.set(`${dim}|${ck.trim()}`, now + ttlMs);
      }
    }
    while (this._failedClusters.size > 128) {
      const oldest = this._failedClusters.keys().next().value;
      if (oldest === undefined) break;
      this._failedClusters.delete(oldest);
    }
  }

  _recordStall({
    playbook,
    params,
    snapshot,
    worldRev,
    reason,
  }: {
    playbook?: string | null;
    params?: ObjectiveParams | null;
    snapshot?: SnapshotLike | UnknownRecord | null;
    worldRev?: number | null;
    reason?: unknown;
  }): UnknownRecord {
    const fp = buildStallFingerprint({ playbook, params, snapshot, worldRev });
    const store = this.getMemoryStore?.();
    if (store?.recordStall) {
      return store.recordStall({
        worldKey: this.getWorldKey?.() || 'local',
        ...fp,
        reason: typeof reason === 'string' ? reason : String(reason ?? 'blocked'),
        threshold: this.stallThreshold,
      });
    }
    const key = `${fp.targetKey}|${fp.inventorySig}|${fp.worldRevBucket}`;
    const prev = this._localStalls.get(key) ?? { count: 0 };
    const count = prev.count + 1;
    const entry: MissionStallRecord = {
      fingerprint: key,
      ...fp,
      count,
      reason: String(reason ?? 'blocked'),
      stalled: count >= this.stallThreshold,
      deferredUntil: count >= this.stallThreshold ? Date.now() + 5 * 60_000 : 0,
    };
    this._localStalls.set(key, entry);
    if (this._localStalls.size > 128) this._localStalls.delete(this._localStalls.keys().next().value!);
    return entry;
  }

  _checkStallDeferred({
    playbook,
    params,
    snapshot,
    worldRev,
  }: {
    playbook?: string | null;
    params?: ObjectiveParams | null;
    snapshot?: SnapshotLike | UnknownRecord | null;
    worldRev?: number | null;
  }): UnknownRecord | null {
    const fp = buildStallFingerprint({ playbook, params, snapshot, worldRev });
    const store = this.getMemoryStore?.();
    if (store?.isStallDeferred) {
      return store.isStallDeferred({ worldKey: this.getWorldKey?.() || 'local', ...fp });
    }
    const key = `${fp.targetKey}|${fp.inventorySig}|${fp.worldRevBucket}`;
    const entry = this._localStalls.get(key);
    return entry?.stalled && entry.deferredUntil > Date.now() ? entry : null;
  }

  _clearStall({
    playbook,
    params,
    snapshot,
    worldRev,
  }: {
    playbook?: string | null;
    params?: ObjectiveParams | null;
    snapshot?: SnapshotLike | UnknownRecord | null;
    worldRev?: number | null;
  }): void {
    const fp = buildStallFingerprint({ playbook, params, snapshot, worldRev });
    const store = this.getMemoryStore?.();
    if (store?.clearStall) {
      store.clearStall({ worldKey: this.getWorldKey?.() || 'local', targetKey: fp.targetKey });
    }
    for (const [k, entry] of this._localStalls.entries()) {
      if (entry.targetKey === fp.targetKey) this._localStalls.delete(k);
    }
  }

  getActiveMissionProgress(): ActiveMissionProgress | null {
    const active = this._activeMission;
    if (!active) return null;
    const { invocation, checkpoint, primaryCheckpoint } = active;
    const params = invocation?.params ?? {};
    const target = [params.net_gain, params.count, params.target, params.amount, sumConfirmedNumbers(params.quotas)].find(
      (v): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0
    );
    if (!target) return null;
    const rawItem = params.item ?? params.block ?? params.crop ?? params.material ?? params.target_item ?? null;
    const item = typeof rawItem === 'string' ? rawItem : null;
    const confObj = primaryCheckpoint?.confirmed ?? checkpoint?.confirmed ?? {};
    let confirmedFromMap = 0;
    if (item && typeof confObj[item] === 'number' && Number.isFinite(confObj[item])) {
      confirmedFromMap = Math.max(0, confObj[item]);
    } else {
      for (const k of ['obtained', 'placed', 'planted', 'crafted', 'harvested', 'confirmed']) {
        if (typeof confObj[k] === 'number' && Number.isFinite(confObj[k]) && confObj[k] > 0) {
          confirmedFromMap = Math.max(confirmedFromMap, confObj[k]);
        }
      }
      if (confirmedFromMap === 0) {
        for (const v of Object.values(confObj)) {
          if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
            confirmedFromMap += v;
          }
        }
      }
    }
    const rawRem = primaryCheckpoint?.remaining ?? checkpoint?.remaining;
    let confirmed: number;
    let remaining: number;
    if (typeof rawRem === 'number' && Number.isFinite(rawRem)) {
      remaining = Math.max(0, rawRem);
      confirmed = Math.max(0, Math.min(target, confirmedFromMap > 0 ? confirmedFromMap : target - remaining));
    } else {
      confirmed = Math.max(0, Math.min(target, confirmedFromMap));
      remaining = Math.max(0, target - confirmed);
    }
    return {
      playbook: invocation?.playbook ?? checkpoint?.book ?? null,
      item,
      target,
      confirmed,
      remaining,
    };
  }

  _resolvedWriteLimit(): number {
    return this.maxWriteCalls ?? LIMITS.RUN_SCRIPT_PLAYBOOK_MAX_WRITE_CALLS;
  }

  _resolvedReadLimit(): number {
    return this.maxReadCalls ?? LIMITS.RUN_SCRIPT_PLAYBOOK_MAX_READ_CALLS;
  }

  _safeSnapshots(): { snapshot: SnapshotLike | null; toolSnapshot: ToolSnapshotLike | null } {
    const body = this.getBody?.();
    let snapshot: SnapshotLike | null = null;
    let toolSnapshot: ToolSnapshotLike | null = null;
    try {
      snapshot = body?.snapshot?.() ?? null;
    } catch {}
    try {
      const toolFn = body && typeof (body as { toolSnapshot?: unknown }).toolSnapshot === 'function'
        ? (body as { toolSnapshot: () => unknown }).toolSnapshot
        : null;
      toolSnapshot = asRecord(toolFn ? toolFn.call(body) : null) as ToolSnapshotLike | null;
    } catch {}
    return { snapshot, toolSnapshot };
  }

  _isMakeRoomAuthorized(policy: MissionPolicyLike | null | undefined, objectiveParams: ObjectiveParams | null | undefined): boolean {
    return isMakeRoomAuthorized(policy, objectiveParams);
  }

  _evaluateRecoveryRule(opts: EvaluateRecoveryRuleInput): RecoveryRuleResult {
    return evaluateRecoveryRule(opts);
  }

  _launchSegment({
    segment,
    checkpoint,
    primaryCheckpoint,
    overrideDir,
    dispatch,
    policy,
    snapshot,
    wallMs,
    missionGate,
    onDispatchOutcome,
    getTactical,
    captureReceipt,
  }: LaunchSegmentOptions): MissionRunnerHandle {
    const runner = this.getRunner();
    const remWrite = Math.max(0, checkpoint.budget.writeCalls - checkpoint.budget.usedWriteCalls);
    const remRead = Math.max(0, checkpoint.budget.readCalls - checkpoint.budget.usedReadCalls);
    const segmentWallMs = Math.max(1, Math.min(this.wallMs, wallMs ?? checkpoint.budget.wallMs));
    const cpRef = primaryCheckpoint ?? checkpoint;
    const cpBookState = primaryCheckpoint ? primaryCheckpoint.bookState : undefined;
    const profileHints = {
      home: cloneJsonSafe(policy?.home ?? null),
      ...(!policy?.home && policy?.baseAnchor && { baseAnchor: cloneJsonSafe(policy.baseAnchor) }),
      defensiveEditAllowance: policy?.defensiveEditAllowance ?? DEFAULT_DEFENSIVE_EDIT_ALLOWANCE,
    };
    const snapRec = asRecord(snapshot);
    const snapPos = asRecord(snapRec?.pos);

    const runtimeCtx = {
      playbook: segment.playbook,
      params: cloneJsonSafe(segment.params ?? {}),
      mission: {
        playbook: cpRef.objective.playbook,
        params: cloneJsonSafe(cpRef.objective.params ?? {}),
        attempts: checkpoint.attempts + 1,
        isRecovery: Boolean(segment.isRecovery),
        ...(segment.transientRetry ? { transientRetry: { ...segment.transientRetry } } : {}),
      },
      checkpoint: {
        objective: cloneJsonSafe(cpRef.objective),
        book: segment.playbook,
        confirmed: cloneJsonSafe(cpRef.confirmed),
        ...(checkpoint.uncertain.length ? { uncertain: cloneJsonSafe(checkpoint.uncertain) } : {}),
        ...(cpRef.remaining !== undefined ? { remaining: cloneJsonSafe(cpRef.remaining) } : {}),
        ...(!segment.isRecovery && cpBookState ? { bookState: cloneJsonSafe(cpBookState) } : {}),
        attempts: checkpoint.attempts,
        budget: { ...checkpoint.budget },
      },
      policy: {
        ...buildRuntimeSurvivalPolicy(),
        ...profileHints,
        allowAutoDrop: policy?.allowAutoDrop !== false,
        keepItems: Array.isArray(policy?.keepItems) ? [...policy.keepItems] : [],
        cheatShortcuts: Boolean(policy?.cheatShortcuts),
        ...(policy?.worldProfile ? { worldProfile: policy.worldProfile } : {}),
        ...(policy?.dimension ? { dimension: policy.dimension } : {}),
        allowDiamondCraft: Boolean(policy?.allowDiamondCraft),
        ...(Number.isFinite(policy?.regenMinFood) ? { regenMinFood: policy.regenMinFood } : {}),
        ...(segment.playbook === 'gather' ? { failedClusters: this._getActiveFailedClusters(snapRec?.dimension ?? policy?.dimension) } : {}),
      },
      ...(snapRec ? {
        snapshot: {
          ...profileHints,
          ...(snapRec.lastDeathHint ? { lastDeathHint: cloneJsonSafe(snapRec.lastDeathHint) } : {}),
          dimension: snapRec.dimension ?? null,
          health: snapRec.health ?? null,
          food: snapRec.food ?? null,
          emptySlots: snapRec.emptySlots ?? null,
          pos: snapPos ? { ...snapPos } : null,
        },
      } : {}),
    };

    const segDispatch = (cap: string, args: UnknownRecord, ctx: UnknownRecord = {}): unknown => {
      if (missionGate?.isStopping?.()) {
        throw new ContractError(E.INTERRUPTED, 'Mission stopped.');
      }
      if (missionGate?.isSoftYielded?.()) {
        throw new ContractError(E.INTERRUPTED, 'Mission yielded to owner query.', {
          details: { dispatch: 'notSent', wholeCallNotSent: true, reason: 'yielded_to_owner', effects: FX.CONFIRMED },
        });
      }
      if (
        missionGate?.isTimedOut?.() ||
        (missionGate?.deadlineMono !== undefined && performance.now() >= missionGate.deadlineMono)
      ) {
        missionGate?.markTimedOut?.();
        throw new ContractError(E.TIMEOUT, `Mission wall-clock limit (${checkpoint.budget.wallMs}ms) reached.`);
      }
      const kind = getCapability(cap)?.kind;
      if (kind === 'write') {
        if (checkpoint.budget.usedWriteCalls >= checkpoint.budget.writeCalls) {
          throw new ContractError(E.LIMIT_EXCEEDED, `${checkpoint.budget.writeCalls}-write mission budget exhausted.`);
        }
        checkpoint.budget.usedWriteCalls++;
      } else {
        if (checkpoint.budget.usedReadCalls >= checkpoint.budget.readCalls) {
          throw new ContractError(E.LIMIT_EXCEEDED, `${checkpoint.budget.readCalls}-read mission budget exhausted.`);
        }
        checkpoint.budget.usedReadCalls++;
      }
      if (captureReceipt && !segment.isRecovery) ctx.captureReceipt = captureReceipt;
      const res = dispatch(cap, args, ctx);
      if (typeof onDispatchOutcome === 'function') {
        if (isPromiseLike(res)) {
          return res.then((resolved: unknown) => {
            onDispatchOutcome(cap, resolved);
            return resolved;
          });
        }
        onDispatchOutcome(cap, res);
      }
      return res;
    };

    const runOpts: UnknownRecord = {
      playbook: segment.playbook,
      params: cloneJsonSafe(segment.params ?? {}),
      ...(segment.version !== undefined && { version: segment.version }),
      ...(overrideDir !== undefined && { overrideDir }),
      ...(this.onOverrideLoaded && { onOverrideLoaded: this.onOverrideLoaded }),
      maxWriteCalls: remWrite,
      maxReadCalls: remRead,
      wallMs: segmentWallMs,
      runtimeCtx,
      getTactical,
      dispatch: segDispatch,
    };

    // Support both M3-B ScriptRunner.start/run(sourceOrOpts, opts) conventions (function dispatch or { dispatch } opts).
    const dispatchArg = Object.assign((cap: string, args: UnknownRecord, ctx?: UnknownRecord) => segDispatch(cap, args, ctx), {
      dispatch: segDispatch,
      ...(overrideDir !== undefined && { overrideDir }),
      ...(this.onOverrideLoaded && { onOverrideLoaded: this.onOverrideLoaded }),
      maxWriteCalls: remWrite,
      maxReadCalls: remRead,
      wallMs: segmentWallMs,
      runtimeCtx,
    });

    const normalizeHandle = (raw: unknown): MissionRunnerHandle => {
      if (isRunnerHandle(raw)) return raw;
      const rec = asRecord(raw);
      const pid = typeof rec?.pid === 'number' ? rec.pid : null;
      return {
        pid,
        done: Promise.resolve(raw) as Promise<SegmentResult>,
        stop: () => Promise.resolve(raw),
      };
    };
    if (isStartRunner(runner)) {
      return normalizeHandle(runner.start(runOpts, dispatchArg));
    }
    if (isRunRunner(runner)) {
      return normalizeHandle(runner.run(runOpts, dispatchArg));
    }
    throw new ContractError(E.API_UNKNOWN, 'Playbook execution requires ScriptRunner.start/run (M3-B).');
  }

  _recordMissionUnconfirmed(ms: MissionState, items: unknown): void {
    if (items === undefined || items === null) return;
    const list = Array.isArray(items) ? items : [items];
    for (const item of list) {
      const k = JSON.stringify(item);
      if (!ms.unconfirmedSeen.has(k)) {
        ms.unconfirmedSeen.add(k);
        if (ms.aggUnconfirmed.length < 8) ms.aggUnconfirmed.push(item);
        if (ms.checkpoint.uncertain.length < 8) ms.checkpoint.uncertain.push(item);
      }
    }
  }

  _buildMissionAggregatedResult(
    ms: MissionState,
    {
      state,
      error,
      returned,
      clearSolvedBlocker = false,
    }: {
      state?: string;
      error?: NormalizedError | null;
      returned?: unknown;
      clearSolvedBlocker?: boolean;
    } = {}
  ): SegmentResult {
    const stderr = ms.aggLedger.render();
    const truncated: SegmentTruncated = {
      stdout_chars: ms.aggStdoutOmitted,
      stdout_lines: ms.aggStdoutLines,
      stderr_chars: ms.aggStderrCharsTruncated + ms.aggLedger.chars,
      stderr_records: ms.aggStderrRecordsTruncated + ms.aggLedger.omitted,
      returned_chars: ms.aggReturnedCharsTruncated,
    };
    const hasDiagnosticReasons = Object.keys(ms.aggDiagnosticReasons).length > 0;
    const hasProgress =
      Object.keys(ms.checkpoint.confirmed).length > 0 ||
      ms.checkpoint.remaining !== undefined ||
      (!clearSolvedBlocker && Boolean(ms.aggFirstBlocker)) ||
      ms.aggUnconfirmed.length > 0 ||
      hasDiagnosticReasons;
    const progressSummary: SegmentProgress | null = hasProgress
      ? {
          ...(Object.keys(ms.checkpoint.confirmed).length && { confirmed: { ...ms.checkpoint.confirmed } }),
          ...(ms.checkpoint.remaining !== undefined && { remaining: ms.checkpoint.remaining }),
          ...(!clearSolvedBlocker && ms.aggFirstBlocker ? { first_blocker: ms.aggFirstBlocker } : {}),
          ...(ms.aggUnconfirmed.length && {
            unconfirmed: [...ms.aggUnconfirmed],
            unconfirmed_count: ms.unconfirmedSeen.size,
          }),
          ...(ms.lastSegProgress?.recovered_blocked && {
            recovered_blocked: { ...ms.lastSegProgress.recovered_blocked },
          }),
          ...(hasDiagnosticReasons && { diagnostic_reasons: { ...ms.aggDiagnosticReasons } }),
        }
      : null;

    const out: SegmentResult = {
      state: state ?? J.ERROR,
      ...(error && { error }),
      elapsed_ms: Math.round(performance.now() - ms.startMono),
      api_calls: ms.aggApiCalls,
      effects: ms.aggEffects,
      stdout: ms.aggStdout,
      stderr,
      returned: returned === undefined ? null : returned,
      truncated,
    };
    return Object.defineProperties(out, {
      phases: { value: ms.aggPhases },
      compactEligible: { value: ms.aggCompactEligible },
      progress: { value: progressSummary ?? ms.lastSegProgress },
      stderrRows: { value: ms.aggLedger.records() },
    });
  }

  _resolveEscalationErrorCode(aggEffects: string, reason: unknown): string {
    if (aggEffects === FX.UNKNOWN || reason === 'unknown_effects' || reason === 'unconfirmed_effect' || reason === E.UNCONFIRMED_EFFECT) {
      return E.UNCONFIRMED_EFFECT;
    }
    const r = String(reason ?? '').toLowerCase();
    if (r === 'protected_region' || reason === E.PROTECTED_REGION) return E.PROTECTED_REGION;
    if (r === 'no_path' || reason === E.NO_PATH) return E.NO_PATH;
    if (r === 'out_of_reach' || reason === E.OUT_OF_REACH) return E.OUT_OF_REACH;
    if (r === 'policy_denied' || reason === E.POLICY_DENIED) return E.POLICY_DENIED;
    if (r === 'timeout' || r === 'wall_clock_exhausted' || reason === E.TIMEOUT) return E.TIMEOUT;
    return E.OBJECTIVE_BLOCKED;
  }

  _escalateMissionResult(
    ms: MissionState,
    {
      reason,
      state = J.ERROR,
      error = null,
      decision,
      stall = null,
      readiness,
      deficits,
      blocker,
    }: {
      reason?: string | null;
      state?: string;
      error?: NormalizedError | null;
      decision?: unknown;
      stall?: UnknownRecord | null;
      readiness?: unknown;
      deficits?: unknown;
      blocker?: unknown;
    } = {}
  ): SegmentResult {
    ms.aggCompactEligible = false;
    const resolvedState = state === J.OK ? J.ERROR : state;
    const resolvedCode = error?.code && !(error.code === E.UNCONFIRMED_EFFECT && ms.aggEffects !== FX.UNKNOWN)
      ? error.code
      : this._resolveEscalationErrorCode(ms.aggEffects, reason);
    const resolvedError = error && !(error.code === E.UNCONFIRMED_EFFECT && ms.aggEffects !== FX.UNKNOWN)
      ? error
      : normalizeError(new ContractError(
          resolvedCode,
          `Playbook "${ms.invocation.playbook}" blocked: ${String(reason ?? 'unrecoverable_blocker')}`,
          { details: { playbook: ms.invocation.playbook, reason: String(reason ?? 'unrecoverable_blocker') } }
        ));
    const receipt = buildCompactEscalationReceipt({
      playbook: ms.invocation.playbook,
      checkpoint: ms.checkpoint,
      confirmed: ms.checkpoint.confirmed,
      remaining: ms.checkpoint.remaining,
      reason,
      attempts: ms.checkpoint.attempts,
      decision: decision !== undefined ? decision : suggestEscalationDecision(reason),
      readiness: readiness !== undefined ? readiness : ms.lastSegRetObj?.readiness,
      deficits: deficits !== undefined ? deficits : ms.lastSegRetObj?.deficits,
      blocker: blocker !== undefined ? blocker : (ms.lastSegRetObj?.blocker ?? ms.aggFirstBlocker),
    });
    if (stall) receipt.stall = stall;
    return this._buildMissionAggregatedResult(ms, {
      state: resolvedState,
      error: resolvedError,
      returned: receipt,
      clearSolvedBlocker: false,
    });
  }

  _buildMissionStoppedResult(ms: MissionState, segRes: SegmentResult | null = null): SegmentResult {
    return this._buildMissionAggregatedResult(ms, {
      state: J.STOPPED,
      returned:
        !segRes || ms.checkpoint.attempts === 1
          ? (segRes ? segRes.returned : ms.primaryCheckpoint.confirmed)
          : {
              status: 'stopped',
              playbook: ms.invocation.playbook,
              confirmed: { ...ms.primaryCheckpoint.confirmed },
              ...(ms.primaryCheckpoint.remaining !== undefined && { remaining: ms.primaryCheckpoint.remaining }),
              attempts: ms.checkpoint.attempts,
            },
    });
  }

  _checkMissionBoundaryGates(
    ms: MissionState,
    check: (() => void) | null = ms.checkAdmission
  ): { halt: true; result: SegmentResult } | { halt: false; result?: undefined } {
    if (ms.stopping || ms.softYielded) {
      return { halt: true, result: this._buildMissionStoppedResult(ms) };
    }
    try {
      check?.();
    } catch (err) {
      const norm = normalizeError(err);
      if (ms.aggEffects === FX.UNKNOWN || ms.aggUnconfirmed.length > 0) {
        return { halt: true, result: this._escalateMissionResult(ms, { reason: norm.code ?? 'admission_aborted', state: J.ERROR, error: norm }) };
      }
      return { halt: true, result: this._buildMissionAggregatedResult(ms, { state: J.ERROR, error: norm, returned: null }) };
    }
    if (ms.timedOut || performance.now() >= ms.missionDeadlineMono) {
      ms.timedOut = true;
      const err = normalizeError(new ContractError(E.TIMEOUT, 'Mission wall-clock limit reached.'));
      if (ms.aggEffects === FX.UNKNOWN || ms.aggUnconfirmed.length > 0) {
        return { halt: true, result: this._escalateMissionResult(ms, { reason: E.TIMEOUT, state: J.ERROR, error: err }) };
      }
      return { halt: true, result: this._buildMissionAggregatedResult(ms, { state: J.ERROR, error: err, returned: null }) };
    }
    return { halt: false };
  }

  _refreshMissionStock(ms: MissionState): void {
    if (!ms.stockGoal || !ms.objectiveState) return;
    const counts = objectiveInventory(this.getBody(), ms.invocation.playbook, ms.invocation.params);
    const confirmed = refreshPlanStock(ms.objectiveState, ms.stockGoal, counts);
    for (const key of Object.keys(ms.primaryCheckpoint.confirmed)) delete ms.primaryCheckpoint.confirmed[key];
    Object.assign(ms.primaryCheckpoint.confirmed, confirmed);
    ms.primaryCheckpoint.remaining = ms.objectiveState.remaining;
    if (ms.invocation.playbook === 'gather') {
      const baseline = ms.objectiveState.inventoryBaseline ?? {};
      const spentEdits = ms.objectiveState.spentEdits ?? { broken: 0, placed: 0 };
      ms.primaryCheckpoint.bookState = {
        ...ms.primaryCheckpoint.bookState,
        blocksBrokenUsed: spentEdits.broken,
        blocksPlacedUsed: spentEdits.placed,
        ...(ms.stockGoal.byItem
          ? { quotaBaseline: Object.fromEntries(Object.keys(ms.stockGoal.byItem).map((item) => [item, baseline[item] ?? 0])) }
          : { inventoryBaseline: sumConfirmedNumbers(baseline) }),
      };
    }
  }

  _buildPrimaryMissionSegment(ms: MissionState): MissionSegment {
    const params: ObjectiveParams = cloneJsonSafe(ms.invocation.params ?? {});
    const origNetGain = ms.primaryCheckpoint.objective.params?.net_gain;
    const origCount = ms.primaryCheckpoint.objective.params?.count;
    if (
      typeof origNetGain === 'number' &&
      typeof ms.primaryCheckpoint.remaining === 'number' &&
      ms.primaryCheckpoint.remaining > 0 &&
      ms.primaryCheckpoint.remaining <= origNetGain
    ) {
      params.net_gain = ms.primaryCheckpoint.remaining;
    } else if (
      origNetGain === undefined &&
      typeof origCount === 'number' &&
      typeof ms.primaryCheckpoint.remaining === 'number' &&
      ms.primaryCheckpoint.remaining > 0 &&
      ms.primaryCheckpoint.remaining <= origCount
    ) {
      params.count = ms.primaryCheckpoint.remaining;
    }
    if (
      ms.stockGoal?.transferMode &&
      !ms.stockGoal.absolute &&
      (ms.objectiveState?.remaining ?? 0) > 0 &&
      ms.objectiveState?.remainingByItem
    ) {
      delete params.item;
      delete params.count;
      params.items = Object.entries(ms.objectiveState.remainingByItem)
        .filter(([, count]) => count > 0)
        .map(([item, count]) => ({ item, count }));
    }
    if (ms.invocation.playbook === 'travel') {
      const defaults = journeyEditDefaults(asString(params.intent));
      const editPairs: ReadonlyArray<readonly ['maxBreak' | 'maxPlace', 'broken' | 'placed']> = [
        ['maxBreak', 'broken'],
        ['maxPlace', 'placed'],
      ];
      for (const [limit, edit] of editPairs) {
        const spent = ms.primaryCheckpoint.spentEdits[edit];
        if (spent > 0) {
          const baseLimit = asNumber(params[limit]) ?? (params.route === 'safe' ? 0 : defaults[limit]);
          params[limit] = Math.max(0, baseLimit - spent);
        }
      }
    }
    const origMaxBreakBudget = ms.primaryCheckpoint.objective.params?.maxBreakBudget;
    if (typeof origMaxBreakBudget === 'number' && Number.isFinite(origMaxBreakBudget)) {
      params.maxBreakBudget = Math.floor(origMaxBreakBudget);
    }
    return {
      playbook: ms.invocation.playbook,
      params,
      ...(ms.invocation.version !== undefined && { version: ms.invocation.version }),
      isRecovery: false,
    };
  }

  _completeMissionStock(ms: MissionState, retObj: PlaybookReturnObject = {}): SegmentResult {
    ms.onVerified?.();
    if (ms.aggEffects === FX.PARTIAL && ms.aggUnconfirmed.length === 0 && !ms.objectiveState?.unresolvedDispatch) {
      ms.aggEffects = FX.CONFIRMED;
    }
    const { reason: _reason, decision: _decision, continue: _more, escalation: _escalation, ...fields } = retObj;
    const confirmedByItem = { ...ms.primaryCheckpoint.confirmed };
    const confirmed = typeof retObj.confirmed === 'object' && retObj.confirmed !== null
      ? confirmedByItem : sumConfirmedNumbers(confirmedByItem);
    return this._buildMissionAggregatedResult(ms, {
      state: J.OK,
      clearSolvedBlocker: true,
      returned: {
        ...fields,
        status: 'ok',
        playbook: ms.invocation.playbook,
        remaining: 0,
        confirmed,
        confirmedByItem,
        attempts: ms.checkpoint.attempts,
        ...(ms.objectiveState?.remainingByItem && { remainingByItem: { ...ms.objectiveState.remainingByItem } }),
      },
    });
  }

  _tryScheduleMissionRecovery(
    ms: MissionState,
    {
      ret = null,
      errorReason = null,
      snapshot,
      toolSnapshot,
      policy,
      apply = true,
    }: {
      ret?: PlaybookReturnObject | UnknownRecord | null;
      errorReason?: string | null;
      snapshot?: SnapshotLike | UnknownRecord | null;
      toolSnapshot?: ToolSnapshotLike | UnknownRecord | null;
      policy?: MissionPolicyLike | null;
      apply?: boolean;
    } = {}
  ): ScheduledRecoveryResult {
    const snaps = snapshot !== undefined || toolSnapshot !== undefined ? { snapshot, toolSnapshot } : this._safeSnapshots();
    const evalRes = this._evaluateRecoveryRule({
      objectivePlaybook: ms.invocation.playbook,
      objectiveParams: ms.invocation.params,
      ret,
      errorReason,
      snapshot: snaps.snapshot,
      toolSnapshot: snaps.toolSnapshot,
      policy: policy ?? (this.getPolicy?.() ?? {}),
      attemptedStrategies: ms.attemptedStrategies,
      failedStrategies: ms.failedStrategies,
      sustainCraftCount: ms.sustainCraftCount,
      transientRetryCount: ms.transientRetryCount,
    });
    const canSchedule = apply && evalRes.action === 'recover';
    if (canSchedule) {
      ms.attemptedStrategies.add(evalRes.strategyKey);
      if (evalRes.isToolCraft) ms.sustainCraftCount++;
      ms.nextSegment = evalRes.segment;
    }
    return { ...evalRes, scheduled: canSchedule };
  }

  /**
   * Segment execution helper: launches a single bounded playbook segment and wires cancellation/yield hooks.
   */
  async _runMissionSegment(
    ms: MissionState,
    segment: MissionSegment,
    { onDispatchOutcome }: { onDispatchOutcome?: (cap: string, res: unknown) => void } = {}
  ): Promise<SegmentResult> {
    const remainingWallMs = ms.missionDeadlineMono - performance.now();
    if (ms.stopping || ms.softYielded) {
      return {
        state: J.STOPPED,
        effects: FX.CONFIRMED,
        api_calls: 0,
        stdout: '',
        stderr: '',
        returned: null,
        truncated: {},
      };
    }
    if (ms.timedOut || remainingWallMs <= 0) {
      ms.timedOut = true;
      return {
        state: J.ERROR,
        error: normalizeError(new ContractError(E.TIMEOUT, 'Mission wall-clock limit reached.')),
        effects: FX.CONFIRMED,
        api_calls: 0,
        stdout: '',
        stderr: '',
        returned: null,
        truncated: {},
      };
    }
    ms.checkpoint.book = segment.playbook;
    ms.checkpoint.attempts += 1;
    const { snapshot } = this._safeSnapshots();
    const policy = this.getPolicy?.() ?? {};
    let handle: MissionRunnerHandle;
    try {
      handle = this._launchSegment({
        segment,
        checkpoint: ms.checkpoint,
        primaryCheckpoint: ms.primaryCheckpoint,
        overrideDir: ms.overrideDir,
        dispatch: ms.dispatch,
        policy,
        snapshot,
        wallMs: remainingWallMs,
        onDispatchOutcome,
        getTactical: ms.getTactical,
        captureReceipt: ms.captureReceipt,
        missionGate: {
          isStopping: () => ms.stopping,
          isSoftYielded: () => ms.softYielded,
          isTimedOut: () => ms.timedOut,
          markTimedOut: () => { ms.timedOut = true; },
          deadlineMono: ms.missionDeadlineMono,
        },
      });
    } catch (err) {
      return {
        state: J.ERROR,
        error: normalizeError(err),
        effects: FX.CONFIRMED,
        api_calls: 0,
        stdout: '',
        stderr: '',
        returned: null,
        truncated: {},
      };
    }
    ms.currentHandle = handle;
    const onStop = () => {
      handle.stop?.();
    };
    const onSoftYield = (opts: UnknownRecord) => (typeof handle.softYield === 'function' ? handle.softYield(opts) : handle.stop?.());
    ms.stopListeners.add(onStop);
    ms.softYieldListeners.add(onSoftYield);
    if (ms.stopping || ms.timedOut) onStop();
    else if (ms.softYielded) onSoftYield({ reason: 'owner_query_yield' });
    let segRes: SegmentResult;
    try {
      segRes = await Promise.resolve(handle.done).catch((err: unknown): SegmentResult => {
        const errRec = asRecord(err);
        const errPhases = asRecord(errRec?.phases) as SegmentPhases | null;
        return {
          state: ms.stopping || ms.softYielded ? J.STOPPED : J.ERROR,
          error: normalizeError(err),
          effects: FX.UNKNOWN,
          ...(errPhases ? { phases: errPhases } : {}),
        };
      });
    } finally {
      ms.stopListeners.delete(onStop);
      ms.softYieldListeners.delete(onSoftYield);
      if (ms.currentHandle === handle) ms.currentHandle = null;
    }
    ms.onRunnerPhases?.(segRes.phases);
    return segRes;
  }

  /**
   * Result aggregation helper: merges segment counters, diagnostics, effects, and confirmed checkpoint progress.
   */
  _mergeMissionSegmentOutput(
    ms: MissionState,
    segment: MissionSegment,
    segRes: SegmentResult,
    { hostVerifiedProgress = false, postSnap = null }: { hostVerifiedProgress?: boolean; postSnap?: SnapshotLike | null } = {}
  ): SegmentMergeStats {
    ms.aggApiCalls += segRes.api_calls ?? 0;
    ms.aggEffects = mergeEffects(ms.aggEffects, segRes.effects);

    const segPhases = segRes.phases;
    if (segPhases) {
      if (!ms.firstForkRecorded) {
        ms.firstForkRecorded = true;
        if (segPhases.fork_to_ready_ms !== undefined) ms.aggPhases.fork_to_ready_ms = segPhases.fork_to_ready_ms;
        if (segPhases.first_rpc_ms !== undefined) ms.aggPhases.first_rpc_ms = segPhases.first_rpc_ms;
        if (segPhases.prewarm_outcome !== undefined) ms.aggPhases.prewarm_outcome = segPhases.prewarm_outcome;
      }
      if (Array.isArray(segPhases.action_gaps_ms)) {
        ms.aggPhases.action_gaps_ms.push(...segPhases.action_gaps_ms);
      }
    }

    const outJoin = appendBoundedStdout(ms.aggStdout, segRes.stdout);
    ms.aggStdout = outJoin.stdout;
    ms.aggStdoutOmitted += (segRes.truncated?.stdout_chars ?? 0) + outJoin.omitted;
    ms.aggStdoutLines += segRes.truncated?.stdout_lines ?? 0;
    ms.aggStderrCharsTruncated += segRes.truncated?.stderr_chars ?? 0;
    ms.aggStderrRecordsTruncated += segRes.truncated?.stderr_records ?? 0;
    ms.aggReturnedCharsTruncated += segRes.truncated?.returned_chars ?? 0;

    const stderrMerge = appendSegmentDiagnostics(ms.aggLedger, segRes, ms.aggDiagnosticReasons);
    ms.hasAggregateDiagnostics ||= stderrMerge.hasDiagnostic;
    const segHasRecoverableDiagnostic = stderrMerge.hasSoftDiagnostic || Boolean(segRes.progress?.recovered_blocked);
    const segOnlyRecoverablePartial = Boolean(
      segRes.state === J.OK &&
      !segRes.error &&
      segRes.effects !== FX.UNKNOWN &&
      ms.aggEffects !== FX.UNKNOWN &&
      ms.aggUnconfirmed.length === 0 &&
      !stderrMerge.hasHardDiagnostic &&
      segHasRecoverableDiagnostic
    );

    if (
      (segRes.compactEligible === false && !segOnlyRecoverablePartial) ||
      (segRes.effects !== FX.CONFIRMED && !segOnlyRecoverablePartial) ||
      segRes.state !== J.OK ||
      Boolean(segRes.error) ||
      stderrMerge.hasHardDiagnostic ||
      (stderrMerge.hasDiagnostic && !segOnlyRecoverablePartial) ||
      ms.aggStdoutOmitted > 0 ||
      ms.aggStdoutLines > 0 ||
      ms.aggStderrCharsTruncated > 0 ||
      ms.aggStderrRecordsTruncated > 0 ||
      ms.aggLedger.omitted > 0 || ms.aggLedger.chars > 0 ||
      ms.aggReturnedCharsTruncated > 0
    ) {
      ms.aggCompactEligible = false;
    }

    const ret = segRes.returned;
    const retObj = asRecord(ret) as PlaybookReturnObject | null;
    let segConfirmedGain = 0;
    let segRemainingDropped = false;
    let unbackedZeroRemaining = false;

    if (!segment.isRecovery) {
      ms.primarySegments += 1;
      const prevProgressScore = ms.lastProgressScore;
      const objectiveParams: ObjectiveParams = segment.params
        ? { ...(ms.primaryCheckpoint.objective.params ?? {}), ...segment.params }
        : ms.primaryCheckpoint.objective.params;
      if (!ms.stockGoal) {
        const extractedConfirmed = extractObjectiveConfirmed(segRes, retObj, ms.invocation.playbook, objectiveParams);
        mergeObjectiveCheckpointConfirmed(ms.primaryCheckpoint.confirmed, extractedConfirmed, ms.invocation.playbook);
      }

      const progressScore = sumConfirmedNumbers(ms.primaryCheckpoint.confirmed);
      segConfirmedGain = Math.max(0, progressScore - prevProgressScore);
      const reqCheck = ms.primaryCheckpoint.objective.playbook
        ? resolveObjectiveRequirements(ms.primaryCheckpoint.objective.playbook, objectiveParams)
        : { totalCount: null, byItem: null };
      const reportedZeroRemaining = isZeroRemaining(retObj?.remaining) || isZeroRemaining(segRes.progress?.remaining);
      const retCpInitialCount = asNumber(asRecord(retObj?.checkpoint)?.initialCount);
      const paramTarget = asNumber(objectiveParams?.target);
      unbackedZeroRemaining = Boolean(
        reportedZeroRemaining &&
        !hostVerifiedProgress &&
        segConfirmedGain === 0 &&
        reqCheck.totalCount !== null &&
        progressScore < reqCheck.totalCount &&
        !(
          retObj?.reason === 'already_satisfied' ||
          (ms.primaryCheckpoint.objective.playbook === 'gather' &&
            paramTarget !== undefined &&
            retCpInitialCount !== undefined &&
            retCpInitialCount >= paramTarget)
        )
      );

      if (!ms.stockGoal && !unbackedZeroRemaining) {
        const origNetGain = asNumber(ms.primaryCheckpoint.objective.params?.net_gain);
        if (retObj?.remaining !== undefined) {
          ms.primaryCheckpoint.remaining = retObj.remaining;
        } else if (segRes.progress?.remaining !== undefined) {
          ms.primaryCheckpoint.remaining = segRes.progress.remaining;
        } else if (origNetGain !== undefined) {
          ms.primaryCheckpoint.remaining = Math.max(0, origNetGain - progressScore);
        }
      }

      const incomingBookState = asRecord(retObj?.checkpoint)?.bookState ?? retObj?.bookState;
      if (isRecord(incomingBookState)) {
        const sanitized = sanitizeBookState(incomingBookState, ms.primaryCheckpoint.bookState);
        if (sanitized) ms.primaryCheckpoint.bookState = sanitized;
        if (ms.primaryCheckpoint.objective.playbook === 'gather' && Array.isArray(sanitized?.failedClusters) && sanitized.failedClusters.length) {
          const liveBody = this.getBody?.();
          const liveWorldDim = asString(asRecord(liveBody)?.worldDimension);
          const dim = postSnap?.dimension ?? liveBody?.snapshot?.()?.dimension ?? liveBody?.dimension?.() ?? liveWorldDim ?? 'overworld';
          this._recordFailedClusters(dim, sanitized.failedClusters);
        }
      }

      segRemainingDropped =
        !unbackedZeroRemaining &&
        typeof ms.lastRemaining === 'number' &&
        typeof ms.primaryCheckpoint.remaining === 'number' &&
        ms.primaryCheckpoint.remaining < ms.lastRemaining;
      if (progressScore > ms.lastProgressScore || segRemainingDropped || hostVerifiedProgress) {
        ms.lastProgressScore = Math.max(ms.lastProgressScore, progressScore);
        ms.lastRemaining = ms.primaryCheckpoint.remaining;
        ms.attemptedStrategies.clear();
        ms.failedStrategies.clear();
        ms.transientRetryCount = 0;
      }
      if (segRes.progress) ms.lastSegProgress = segRes.progress;
    }

    this._recordMissionUnconfirmed(ms, segRes.progress?.unconfirmed);
    this._recordMissionUnconfirmed(ms, retObj?.unconfirmed);
    if (segRes.progress?.first_blocker && !ms.aggFirstBlocker) {
      ms.aggFirstBlocker = segRes.progress.first_blocker;
    }
    return { segConfirmedGain, segRemainingDropped, unbackedZeroRemaining };
  }

  /**
   * Result aggregation helper for clean primary completion with item-objective confirmation filtering.
   */
  _handleCleanPrimaryCompletion(
    ms: MissionState,
    segRes: SegmentResult,
    ret: unknown,
    retObj: PlaybookReturnObject | null,
    segDispatchUnknown: boolean
  ): SegmentResult {
    if (ms.aggEffects !== FX.UNKNOWN) ms.onVerified?.();
    if (ms.aggEffects === FX.PARTIAL && ms.aggUnconfirmed.length === 0 && !segDispatchUnknown && !ms.objectiveState?.unresolvedDispatch) {
      ms.aggEffects = FX.CONFIRMED;
    }
    const isItemObjective = Boolean(ms.invocation.playbook && ITEM_OBJECTIVE_PLAYBOOKS.has(ms.invocation.playbook));
    const retConfirmedObj = isRecord(retObj?.confirmed) ? retObj.confirmed : null;
    const filteredRetConfirmed =
      isItemObjective && retConfirmedObj
        ? filterObjectiveConfirmed(retConfirmedObj, ms.invocation.playbook, ms.invocation.params)
        : null;
    const retConfirmedByItemObj = isRecord(retObj?.confirmedByItem) ? retObj.confirmedByItem : null;
    const hasRetConfirmedByItem = Boolean(!retConfirmedObj && retConfirmedByItemObj);
    const filteredRetConfirmedByItem =
      isItemObjective && hasRetConfirmedByItem && retConfirmedByItemObj
        ? filterObjectiveConfirmed(retConfirmedByItemObj, ms.invocation.playbook, ms.invocation.params)
        : null;
    const progressConfirmedObj = isRecord(segRes.progress?.confirmed) ? segRes.progress.confirmed : null;
    const filteredProgressConfirmed =
      isItemObjective && progressConfirmedObj
        ? filterObjectiveConfirmed(progressConfirmedObj, ms.invocation.playbook, ms.invocation.params)
        : null;
    const hadFilteredOutKeys = Boolean(
      (filteredRetConfirmed && retConfirmedObj &&
        Object.keys(retConfirmedObj).some((k) => !Object.hasOwn(filteredRetConfirmed, k))) ||
      (filteredRetConfirmedByItem && retConfirmedByItemObj &&
        Object.keys(retConfirmedByItemObj).some((k) => !Object.hasOwn(filteredRetConfirmedByItem, k))) ||
      (filteredProgressConfirmed && progressConfirmedObj &&
        Object.keys(progressConfirmedObj).some((k) => !Object.hasOwn(filteredProgressConfirmed, k)))
    );
    const scalarByItemMismatch = Boolean(
      filteredRetConfirmedByItem &&
      typeof retObj?.confirmed === 'number' &&
      Number.isFinite(retObj.confirmed) &&
      retObj.confirmed !== sumConfirmedNumbers(filteredRetConfirmedByItem)
    );
    if (
      ms.checkpoint.attempts === 1 &&
      segRes.effects === FX.CONFIRMED &&
      ms.aggEffects === FX.CONFIRMED &&
      !hadFilteredOutKeys &&
      !scalarByItemMismatch &&
      !ms.hasAggregateDiagnostics &&
      Object.keys(ms.aggDiagnosticReasons).length === 0
    ) {
      return segRes;
    }
    if (
      ms.checkpoint.attempts === 1 &&
      !hadFilteredOutKeys &&
      !scalarByItemMismatch &&
      ms.aggEffects !== FX.UNKNOWN
    ) {
      return this._buildMissionAggregatedResult(ms, { state: J.OK, returned: ret, clearSolvedBlocker: true });
    }
    let resolvedConfirmed: unknown;
    if (
      typeof retObj?.confirmed === 'number' &&
      Object.keys(ms.checkpoint.confirmed).length === 1 &&
      Object.hasOwn(ms.checkpoint.confirmed, 'confirmed')
    ) {
      resolvedConfirmed = ms.checkpoint.confirmed.confirmed;
    } else if (
      ms.primarySegments === 1 &&
      !hadFilteredOutKeys &&
      !scalarByItemMismatch &&
      typeof retObj?.confirmed === 'number' &&
      Number.isFinite(retObj.confirmed) &&
      filteredRetConfirmedByItem
    ) {
      resolvedConfirmed = retObj.confirmed;
    } else if (Object.keys(ms.checkpoint.confirmed).length > 0) {
      resolvedConfirmed = isItemObjective
        ? { ...filterObjectiveConfirmed(ms.checkpoint.confirmed, ms.invocation.playbook, ms.invocation.params, { deduplicate: false }) }
        : { ...ms.checkpoint.confirmed };
    } else if (isItemObjective) {
      resolvedConfirmed = filteredRetConfirmed
        ? { ...filteredRetConfirmed }
        : (typeof retObj?.confirmed === 'number' ? retObj.confirmed : {});
    } else {
      resolvedConfirmed = retObj?.confirmed;
    }
    let sanitizedConfirmedByItem: Record<string, number> | undefined;
    if (filteredRetConfirmedByItem) {
      if (ms.primarySegments > 1 && isRecord(resolvedConfirmed)) {
        const mergedByItem: Record<string, number> = {};
        for (const [k, v] of Object.entries(resolvedConfirmed)) {
          if (!GENERIC_ITEM_CONFIRMED_KEYS.has(k) && typeof v === 'number' && Number.isFinite(v) && v > 0) {
            mergedByItem[k] = v;
          }
        }
        sanitizedConfirmedByItem = mergedByItem;
      } else {
        sanitizedConfirmedByItem = { ...filteredRetConfirmedByItem };
      }
    }
    const finalReturned = retObj
      ? {
          ...retObj,
          confirmed: resolvedConfirmed,
          ...(sanitizedConfirmedByItem !== undefined && { confirmedByItem: sanitizedConfirmedByItem }),
          attempts: ms.checkpoint.attempts,
        }
      : ret;
    return this._buildMissionAggregatedResult(ms, { state: J.OK, returned: finalReturned, clearSolvedBlocker: true });
  }

  /**
   * Failure recovery helper for recovery-segment outcomes. Returns `{ done: true, result }` or `{ done: false }`.
   */
  _handleRecoverySegmentOutcome(
    ms: MissionState,
    segment: MissionSegment,
    segRes: SegmentResult,
    retObj: PlaybookReturnObject | null,
    isResumableReflexPause: boolean,
    snaps: { snapshot: SnapshotLike | null; toolSnapshot: ToolSnapshotLike | null },
    policy: MissionPolicyLike
  ): { done: true; result: SegmentResult } | { done: false; result?: undefined } {
    if (isResumableReflexPause) {
      ms.nextSegment = segment;
      return { done: false };
    }
    const recoveryStatus = typeof retObj?.status === 'string' ? retObj.status : null;
    const recoverySucceeded =
      segRes.state === J.OK &&
      !segRes.error &&
      recoveryStatus === 'ok' &&
      (segRes.effects === FX.CONFIRMED ||
        (segRes.effects === FX.PARTIAL &&
          hasObjectiveCompletionEvidence({
            retObj,
            segRes,
            checkpoint: ms.checkpoint,
            objectivePlaybook: segment.playbook,
            objectiveParams: segment.params,
            isRecovery: true,
          })));
    if (!recoverySucceeded) {
      if (segment.strategyKey) ms.failedStrategies.add(segment.strategyKey);
      const retReason = asString(retObj?.reason);
      const isDiamondApprovalBlock =
        retReason === 'diamond_craft_requires_approval' ||
        retReason === 'diamond_craft_requires_authorization' ||
        (segment.strategyKey === 'sustain:tool' &&
          segment.needsUnauthorizedDiamonds === true &&
          !segment.toolCraftDisabled &&
          segRes.state !== J.ERROR &&
          (!retReason || !UNRECOVERABLE_REASONS.has(retReason)));
      if (isDiamondApprovalBlock) {
        return { done: true, result: this._escalateMissionResult(ms, { reason: 'diamond_craft_requires_approval', state: J.OK }) };
      }
      if (recoveryStatus === 'escalate' || segRes.state === J.ERROR) {
        return {
          done: true,
          result: this._escalateMissionResult(ms, {
            reason: retReason ?? segRes.error?.code ?? (recoveryStatus === 'escalate' ? 'recovery_escalated' : 'recovery_failed'),
            state: segRes.state === J.ERROR ? J.ERROR : J.OK,
            ...(segRes.state === J.ERROR && segRes.error ? { error: segRes.error } : {}),
            decision: retObj?.decision,
          }),
        };
      }
      if (ms.failedStrategies.size >= 2) {
        return {
          done: true,
          result: this._escalateMissionResult(ms, {
            reason: retReason ?? segRes.error?.code ?? 'recovery_failed',
            state: J.OK,
            decision: retObj?.decision,
          }),
        };
      }
      const altRecovery = this._tryScheduleMissionRecovery(ms, { ret: retObj, snapshot: snaps.snapshot, toolSnapshot: snaps.toolSnapshot, policy });
      if (altRecovery.scheduled) return { done: false };
      const altReason = altRecovery.reason ?? retReason ?? segRes.error?.code ?? 'recovery_failed';
      return {
        done: true,
        result: this._escalateMissionResult(ms, {
          reason: altReason,
          ...(altReason === retReason ? { decision: retObj?.decision } : {}),
        }),
      };
    }

    if (ms.needsPreflight) {
      const followUp = this._tryScheduleMissionRecovery(ms, { snapshot: snaps.snapshot, toolSnapshot: snaps.toolSnapshot, policy });
      if (followUp.action === 'escalate') {
        return { done: true, result: this._escalateMissionResult(ms, { reason: followUp.reason }) };
      }
      if (followUp.scheduled) return { done: false };
    }
    ms.nextSegment = this._buildPrimaryMissionSegment(ms);
    return { done: false };
  }

  /**
   * Failure recovery & stall backoff helper for incomplete primary segments.
   */
  _handlePrimaryRecoveryAndBackoff(
    ms: MissionState,
    segment: MissionSegment,
    segRes: SegmentResult,
    retObj: PlaybookReturnObject | null,
    retStatus: string | null,
    segStats: SegmentMergeStats,
    segHostVerified: boolean,
    postSnap: SnapshotLike | null,
    postWorldRev: number,
    snaps: { snapshot: SnapshotLike | null; toolSnapshot: ToolSnapshotLike | null },
    policy: MissionPolicyLike
  ): { done: true; result: SegmentResult } | { done: false; result?: undefined } {
    const curSegSig = buildSegmentLoopSignature({
      playbook: segment.playbook,
      params: segment.params,
      snapshot: postSnap ?? snaps.snapshot,
      worldRev: postWorldRev,
      retObj,
      bookState: ms.primaryCheckpoint.bookState,
    });
    const madeProgress = Boolean(
      segHostVerified ||
      segStats.segConfirmedGain > 0 ||
      segStats.segRemainingDropped
    );
    if (madeProgress) {
      this._clearStall({
        playbook: segment.playbook,
        params: segment.params,
        snapshot: postSnap ?? snaps.snapshot,
        worldRev: postWorldRev,
      });
    }
    const retReason = asString(retObj?.reason);
    const segErrReason = asString(asRecord(segRes.error?.details)?.reason);
    const hasHardUnknown = Boolean(
      ms.aggEffects === FX.UNKNOWN ||
      segRes.effects === FX.UNKNOWN ||
      ms.aggUnconfirmed.length > 0 ||
      segStats.unbackedZeroRemaining ||
      (retReason !== undefined && UNRECOVERABLE_REASONS.has(retReason))
    );
    const hasHardBlocker = Boolean(
      hasHardUnknown ||
      segRes.state !== J.OK ||
      Boolean(segRes.error)
    );
    const evalRes = this._tryScheduleMissionRecovery(ms, {
      ret: retObj,
      errorReason: segErrReason,
      snapshot: snaps.snapshot,
      toolSnapshot: snaps.toolSnapshot,
      policy,
      apply: false,
    });
    if (evalRes.action === 'retry' && !hasHardUnknown) {
      ms.transientRetryCount++;
      const retrySeg = this._buildPrimaryMissionSegment(ms);
      retrySeg.transientRetry = {
        reason: evalRes.reason,
        attempt: ms.transientRetryCount,
        maxAttempts: DEFAULT_MAX_TRANSIENT_RETRIES,
      };
      ms.nextSegment = retrySeg;
      return { done: false };
    }
    const stallReason = retReason ?? segRes.error?.code ?? 'blocked';
    const stallEntry = !madeProgress
      ? this._recordStall({
          playbook: segment.playbook,
          params: segment.params,
          snapshot: postSnap ?? snaps.snapshot,
          worldRev: postWorldRev,
          reason: stallReason,
        })
      : null;
    if (stallEntry?.stalled) {
      const stallCount = asNumber(stallEntry.count) ?? 0;
      return {
        done: true,
        result: this._escalateMissionResult(ms, {
          reason: 'stall_deferred',
          decision: `Target stalled ${stallCount}x (${stallReason}) with unchanged inventory/world; defer and switch strategy.`,
          stall: {
            fingerprint: stallEntry.fingerprint,
            targetKey: stallEntry.targetKey,
            count: stallCount,
            underlyingReason: stallReason,
            deferred: true,
            deferredUntil: stallEntry.deferredUntil,
          },
        }),
      };
    }
    const isRepeatedZeroProgressLoop = Boolean(
      !madeProgress &&
      ms.prevZeroProgressPrimarySig !== null &&
      curSegSig === ms.prevZeroProgressPrimarySig
    );

    const requestedContinuation = retStatus === 'checkpoint' || retObj?.continue === true;
    const isContinuation = segRes.effects === FX.PARTIAL
      ? segHostVerified || Boolean(ms.stockGoal && segStats.segConfirmedGain > 0)
      : requestedContinuation;
    if (isContinuation && !hasHardBlocker && evalRes.action === 'none') {
      if (isRepeatedZeroProgressLoop) {
        return { done: true, result: this._escalateMissionResult(ms, { reason: 'zero_progress_loop', decision: retObj?.decision }) };
      }
      ms.prevZeroProgressPrimarySig = madeProgress ? null : curSegSig;
      ms.nextSegment = this._buildPrimaryMissionSegment(ms);
      return { done: false };
    }
    ms.prevZeroProgressPrimarySig = madeProgress ? null : curSegSig;

    if (ms.failedStrategies.size >= 2) {
      return {
        done: true,
        result: this._escalateMissionResult(ms, {
          reason: retReason ?? segRes.error?.code ?? 'two_strategies_exhausted',
          decision: retObj?.decision,
        }),
      };
    }

    if (evalRes.action === 'recover') {
      ms.attemptedStrategies.add(evalRes.strategyKey);
      if (evalRes.isToolCraft) ms.sustainCraftCount++;
      ms.nextSegment = evalRes.segment;
      return { done: false };
    }

    if (evalRes.action === 'escalate') {
      const keepPlaybookDecision =
        evalRes.reason === retReason ||
        evalRes.reason === 'playbook_escalated';
      return {
        done: true,
        result: this._escalateMissionResult(ms, {
          reason: evalRes.reason,
          ...(keepPlaybookDecision ? { decision: retObj?.decision } : {}),
        }),
      };
    }

    return {
      done: true,
      result: this._escalateMissionResult(ms, {
        reason: segRes.error?.code ?? (segRes.effects === FX.PARTIAL && (!retReason || retReason === 'budget_slice')
          ? 'partial_unresolved' : retReason) ?? (segRes.state === J.ERROR ? 'segment_error' : 'unrecoverable_blocker'),
        state: segRes.state === J.ERROR ? J.ERROR : J.OK,
        error: segRes.state === J.ERROR ? (segRes.error ?? null) : null,
        decision: retObj?.decision,
      }),
    };
  }

  _initMissionState(
    rawInvocation: MissionInvocation | UnknownRecord,
    rawOpts: MissionStartOptions | UnknownRecord,
  ): {
    ms: MissionState;
    activeEntry: ActiveMissionEntry;
    missionTimer: ReturnType<typeof setTimeout>;
    timeoutResolvers: PromiseWithResolvers<void>;
  } {
    const invocation = normalizeMissionInvocation(rawInvocation);
    const {
      dispatch,
      checkAdmission = null,
      waitForResume = null,
      plan = null,
      objectiveState = null,
      getTactical = null,
      onRunnerPhases = null,
      onVerified = null,
    } = normalizeMissionStartOptions(rawOpts);
    const startMono = performance.now();
    const missionDeadlineMono = Math.min(startMono + this.wallMs, plan?.deadlineMono ?? Infinity);
    const overrideDir = invocation.overrideDir ?? this.getOverrideDir?.();
    const stockGoal = objectiveState ? planStockGoal(invocation.playbook, invocation.params ?? {}) : null;
    const captureReceipt: MissionReceiptCapture | null =
      stockGoal?.transferMode && !stockGoal.absolute && objectiveState
        ? (cap: string, args: UnknownRecord) => captureTransfer(this.getBody(), objectiveState, stockGoal, invocation.params, cap, args)
        : null;

    const primaryCheckpoint: MissionPrimaryCheckpoint = {
      objective: {
        playbook: invocation.playbook,
        params: cloneJsonSafe(invocation.params ?? {}),
        ...(invocation.version !== undefined && { version: invocation.version }),
      },
      confirmed: Object.create(null),
      remaining:
        invocation.params?.net_gain ??
        invocation.params?.count ??
        (invocation.params?.quotas ? sumConfirmedNumbers(invocation.params.quotas) : undefined),
      bookState: undefined,
      spentEdits: objectiveState?.spentEdits ?? { broken: 0, placed: 0 },
    };

    const checkpoint: MissionCheckpoint = {
      objective: primaryCheckpoint.objective,
      book: invocation.playbook,
      confirmed: primaryCheckpoint.confirmed,
      uncertain: [],
      get remaining(): unknown {
        return primaryCheckpoint.remaining;
      },
      set remaining(v: unknown) {
        primaryCheckpoint.remaining = v;
      },
      attempts: 0,
      budget: plan?.budget ?? {
        writeCalls: this._resolvedWriteLimit(),
        readCalls: this._resolvedReadLimit(),
        wallMs: this.wallMs,
        usedWriteCalls: 0,
        usedReadCalls: 0,
      },
    };

    const timeoutResolvers = Promise.withResolvers<void>();
    const resolvedDispatch: MissionDispatchFn = dispatch ?? (() => {
      throw new ContractError(E.API_UNKNOWN, 'Mission dispatch is required.');
    });
    const ms: MissionState = {
      invocation,
      dispatch: resolvedDispatch,
      checkAdmission,
      waitForResume,
      objectiveState,
      getTactical,
      onRunnerPhases,
      onVerified,
      startMono,
      missionDeadlineMono,
      overrideDir,
      stockGoal,
      captureReceipt,
      primaryCheckpoint,
      checkpoint,
      stopping: false,
      softYielded: false,
      timedOut: false,
      currentHandle: null,
      stopListeners: new Set<() => void>(),
      softYieldListeners: new Set<(opts: UnknownRecord) => void>(),
      aggApiCalls: 0,
      aggEffects: FX.CONFIRMED,
      aggStdout: '',
      aggStdoutOmitted: 0,
      aggStdoutLines: 0,
      aggLedger: new DiagnosticLedger(LIMITS.STDERR_MAX_CHARS),
      hasAggregateDiagnostics: false,
      aggDiagnosticReasons: Object.create(null) as Record<string, number>,
      aggStderrCharsTruncated: 0,
      aggStderrRecordsTruncated: 0,
      aggReturnedCharsTruncated: 0,
      aggCompactEligible: true,
      aggFirstBlocker: null,
      lastSegProgress: null,
      aggUnconfirmed: [],
      unconfirmedSeen: new Set<string>(),
      aggPhases: { action_gaps_ms: [] },
      firstForkRecorded: false,
      attemptedStrategies: new Set<string>(),
      failedStrategies: new Set<string>(),
      sustainCraftCount: 0,
      transientRetryCount: 0,
      primarySegments: 0,
      lastProgressScore: 0,
      lastRemaining: primaryCheckpoint.remaining,
      prevZeroProgressPrimarySig: null,
      lastSegRetObj: null,
      needsPreflight:
        PHYSICAL_PLAYBOOKS.has(invocation.playbook) || isRoomAcquiringPlaybook(invocation.playbook, invocation.params),
      nextSegment: null,
      activeBlueprintSlice: null,
      timeoutPromise: timeoutResolvers.promise,
    };

    const activeEntry: ActiveMissionEntry = { invocation, checkpoint, primaryCheckpoint };
    this._activeMission = activeEntry;
    const missionTimer = setTimeout(() => {
      if (ms.stopping || ms.timedOut) return;
      ms.timedOut = true;
      timeoutResolvers.resolve();
      try {
        Promise.resolve(ms.currentHandle?.stop?.()).catch(() => {});
      } catch {}
    }, Math.max(0, missionDeadlineMono - startMono));
    missionTimer.unref?.();

    return { ms, activeEntry, missionTimer, timeoutResolvers };
  }

  _createSegmentDispatchObserver(
    ms: MissionState,
    segment: MissionSegment,
    preSnap: SnapshotLike | null
  ): { state: SegmentDispatchObserverState; onDispatchOutcome: (cap: string, res: unknown) => void } {
    const state: SegmentDispatchObserverState = {
      lastDispatchPos: isValidPoint(preSnap?.pos) ? { ...preSnap.pos } : null,
      itemGain: false,
      routeProgress: false,
      unknown: false,
    };
    const onDispatchOutcome = (cap: string, res: unknown) => {
      const resRec = asRecord(res);
      if (!resRec) return;
      if (
        classifyReceipt(toClassifiableReceipt(resRec)).isUnknown ||
        (Array.isArray(resRec.unconfirmed) ? resRec.unconfirmed.length > 0 : resRec.unconfirmed != null)
      ) {
        state.unknown = true;
        return;
      }
      if (!ms.objectiveState && ms.invocation.playbook === 'travel' && !segment.isRecovery && cap === 'mc.move') {
        const edits = asRecord(resRec.edits);
        for (const key of ['broken', 'placed'] as const) {
          const count = asNumber(edits?.[key]);
          if (count !== undefined && count > 0) ms.primaryCheckpoint.spentEdits[key] += count;
        }
      }
      for (const key of ['obtained', 'confirmed', 'crafted', 'placed', 'deposited', 'withdrawn', 'collected', 'harvested']) {
        const val = resRec[key];
        if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
          state.itemGain = true;
          break;
        }
      }
      if (cap === 'mc.move') {
        if (resRec.reached === true || resRec.status === 'ok') {
          state.routeProgress = true;
        } else if (isValidPoint(resRec.pos)) {
          if (state.lastDispatchPos) {
            const dist = Math.hypot(
              resRec.pos.x - state.lastDispatchPos.x,
              resRec.pos.y - state.lastDispatchPos.y,
              resRec.pos.z - state.lastDispatchPos.z,
            );
            if (dist >= 0.25) state.routeProgress = true;
          }
          state.lastDispatchPos = { ...resRec.pos };
        }
      }
    };
    return { state, onDispatchOutcome };
  }

  _measureHostSegmentProgress(
    ms: MissionState,
    preSnap: SnapshotLike | null,
    postSnap: SnapshotLike | null,
    segRes: SegmentResult,
    dispatchState: SegmentDispatchObserverState
  ): boolean {
    const hostPoseMoved = Boolean(
      isValidPoint(preSnap?.pos) &&
        isValidPoint(postSnap?.pos) &&
        Math.hypot(postSnap.pos.x - preSnap.pos.x, postSnap.pos.y - preSnap.pos.y, postSnap.pos.z - preSnap.pos.z) >= 0.25,
    );
    let hostInvGain = false;
    const preInv = asRecord(preSnap?.inventory);
    const postInv = asRecord(postSnap?.inventory);
    if (preInv && postInv) {
      const isItemObj = Boolean(ms.invocation.playbook && ITEM_OBJECTIVE_PLAYBOOKS.has(ms.invocation.playbook));
      for (const [k, rawAfter] of Object.entries(postInv)) {
        const after = typeof rawAfter === 'number' && Number.isFinite(rawAfter) ? rawAfter : 0;
        const rawBefore = preInv[k];
        const before = typeof rawBefore === 'number' && Number.isFinite(rawBefore) ? rawBefore : 0;
        if (after > before && (!isItemObj || isObjectiveItemMatch(k, ms.invocation.playbook, ms.invocation.params))) {
          hostInvGain = true;
          break;
        }
      }
    }
    return Boolean(
      !dispatchState.unknown &&
        segRes.effects !== FX.UNKNOWN &&
        ms.aggEffects !== FX.UNKNOWN &&
        ms.aggUnconfirmed.length === 0 &&
        (dispatchState.itemGain || dispatchState.routeProgress || hostPoseMoved || hostInvGain),
    );
  }

  _evaluateSegmentOutcome(
    ms: MissionState,
    segment: MissionSegment,
    segRes: SegmentResult,
    {
      scopeError,
      segStats,
      segHostVerified,
      segDispatchUnknown,
      postSnap,
      postWorldRev,
      stockComplete,
    }: {
      scopeError: unknown;
      segStats: SegmentMergeStats;
      segHostVerified: boolean;
      segDispatchUnknown: boolean;
      postSnap: SnapshotLike | null;
      postWorldRev: number;
      stockComplete: () => boolean;
    },
  ): { done: true; result: SegmentResult } | { done: false; result?: undefined } {
    // Rule 1: Stop / soft-yield / epoch / disconnect / wall-clock
    if (ms.stopping || ms.softYielded) return { done: true, result: this._buildMissionStoppedResult(ms, segRes) };
    if (segRes.error?.code === E.TIMEOUT && performance.now() >= ms.missionDeadlineMono) ms.timedOut = true;
    const gateAfter = this._checkMissionBoundaryGates(ms, () => {
      if (scopeError) throw scopeError;
    });
    if (gateAfter.halt) return { done: true, result: gateAfter.result };
    if (segRes.state === J.STOPPED) return { done: true, result: this._buildMissionStoppedResult(ms, segRes) };

    // Rule 2: Unknown effects, fence errors, or unconfirmed cells -> immediate stop & escalate!
    const errDetails = asRecord(segRes.error?.details);
    if (
      ms.aggEffects === FX.UNKNOWN ||
      segDispatchUnknown ||
      ms.objectiveState?.unresolvedDispatch ||
      classifyReceipt(toClassifiableReceipt(segRes)).isUnknown ||
      classifyReceipt(toClassifiableReceipt(segRes.returned)).isUnknown ||
      ms.aggUnconfirmed.length > 0 ||
      segRes.error?.code === E.UNCONFIRMED_EFFECT ||
      (segRes.error?.code === 'WRITE_FENCE' && classifyReceipt(toClassifiableReceipt({ ...(errDetails ?? {}), reason: 'write_fence' })).isUnknown)
    ) {
      ms.aggEffects = FX.UNKNOWN;
      const retUnknown = asRecord(segRes.returned);
      const reason = segRes.error?.code ?? asString(retUnknown?.reason) ?? 'unknown_effects';
      return {
        done: true,
        result: this._escalateMissionResult(ms, {
          reason,
          state: segRes.state === J.ERROR ? J.ERROR : J.OK,
          error: segRes.state === J.ERROR ? (segRes.error ?? null) : null,
          ...(retUnknown?.reason === reason && retUnknown?.decision !== undefined ? { decision: retUnknown.decision } : {}),
        }),
      };
    }

    const ret = segRes.returned;
    const retObj = asRecord(ret) as PlaybookReturnObject | null;
    if (retObj) ms.lastSegRetObj = retObj;
    const retStatus = typeof retObj?.status === 'string' ? retObj.status : null;
    const reason = retObj?.reason ?? errDetails?.reason;
    const isResumableReflexPause = classifyReceipt(
      toClassifiableReceipt({
        ...(retObj ?? {}),
        effects: mergeEffects(segRes.effects, asString(retObj?.effects)),
        reason,
      })
    ).isReflexPause;

    const needsRecoverySignal =
      segRes.state === J.ERROR ||
      isResumableReflexPause ||
      retStatus === 'escalate' ||
      retStatus === 'checkpoint' ||
      retStatus === 'blocked' ||
      retStatus === 'failed' ||
      retStatus === 'partial' ||
      retStatus === 'need_sustain' ||
      retStatus === 'make_room' ||
      retStatus === 'need_room' ||
      retStatus === 'need_tool';

    const isCleanPrimary = !segment.isRecovery && segRes.state === J.OK && !segRes.error && !needsRecoverySignal && retObj?.continue !== true;
    if (stockComplete() && (isResumableReflexPause || (segRes.state === J.OK && !segRes.error))) {
      return { done: true, result: this._completeMissionStock(ms, segment.isRecovery ? undefined : retObj ?? undefined) };
    }
    const hasObjectiveEvidence =
      !ms.stockGoal &&
      (!ms.invocation.playbook ||
        hasObjectiveCompletionEvidence({
          retObj,
          segRes,
          checkpoint: ms.checkpoint,
          objectivePlaybook: ms.invocation.playbook,
          objectiveParams: ms.invocation.params,
        }));
    const isConfirmedComplete = isCleanPrimary && segRes.effects === FX.CONFIRMED && (!ms.invocation.playbook || hasObjectiveEvidence);
    const isPartialComplete = isCleanPrimary && segRes.effects === FX.PARTIAL && retStatus === 'ok' && hasObjectiveEvidence;
    if (isConfirmedComplete || isPartialComplete) {
      return { done: true, result: this._handleCleanPrimaryCompletion(ms, segRes, ret, retObj, segDispatchUnknown) };
    }
    if (isCleanPrimary && segRes.effects === FX.CONFIRMED && !hasObjectiveEvidence) {
      return {
        done: true,
        result: this._escalateMissionResult(ms, {
          reason: asString(retObj?.reason) ?? 'incomplete_objective',
          decision: retObj?.decision,
        }),
      };
    }

    const snaps = this._safeSnapshots();
    const policy = this.getPolicy?.() ?? {};

    if (segment.isRecovery) {
      return this._handleRecoverySegmentOutcome(ms, segment, segRes, retObj, isResumableReflexPause, snaps, policy);
    }

    if (isResumableReflexPause) {
      if (ms.needsPreflight && this._tryScheduleMissionRecovery(ms).scheduled) return { done: false };
      ms.nextSegment = this._buildPrimaryMissionSegment(ms);
      return { done: false };
    }

    return this._handlePrimaryRecoveryAndBackoff(
      ms,
      segment,
      segRes,
      retObj,
      retStatus,
      segStats,
      segHostVerified,
      postSnap,
      postWorldRev,
      snaps,
      policy,
    );
  }

  async _runMissionLoop(
    ms: MissionState,
    activeEntry: ActiveMissionEntry,
    missionTimer: ReturnType<typeof setTimeout>,
    timeoutResolvers: PromiseWithResolvers<void>,
  ): Promise<SegmentResult> {
    const stockComplete = () => Boolean(ms.stockGoal && ms.primaryCheckpoint.remaining === 0);
    const waitWhilePaused = async () => {
      for (let pause: Promise<unknown> | null | undefined; !ms.stopping && !ms.softYielded && !ms.timedOut && (pause = ms.waitForResume?.()); ) {
        await Promise.race([pause, ms.timeoutPromise]);
      }
    };
    try {
      const admissionGate = this._checkMissionBoundaryGates(ms, () => {
        ms.checkAdmission?.();
        this._refreshMissionStock(ms);
      });
      if (admissionGate.halt) return admissionGate.result;
      if (stockComplete()) return this._completeMissionStock(ms, { reason: 'already_satisfied' });

      ms.nextSegment = this._buildPrimaryMissionSegment(ms);
      if (ms.needsPreflight) {
        const preflight = this._tryScheduleMissionRecovery(ms);
        if (preflight.action === 'escalate') {
          return this._escalateMissionResult(ms, { reason: preflight.reason });
        }
      }

      while (ms.checkpoint.attempts < this.maxSegments) {
        if (ms.checkpoint.attempts > 0) {
          const handoff = this.getRunner()?.waitForHandoff?.();
          if (handoff) await handoff;
        }
        await waitWhilePaused();
        const gateBefore = this._checkMissionBoundaryGates(ms, () => {
          ms.checkAdmission?.();
          if (ms.checkpoint.attempts > 0 && ms.nextSegment && !ms.nextSegment.isRecovery && ms.stockGoal) {
            this._refreshMissionStock(ms);
            ms.nextSegment = this._buildPrimaryMissionSegment(ms);
          }
        });
        if (gateBefore.halt) return gateBefore.result;
        if (stockComplete()) return this._completeMissionStock(ms);

        const segment = ms.nextSegment ?? this._buildPrimaryMissionSegment(ms);
        const preSnap = this._safeSnapshots().snapshot;
        ms.activeBlueprintSlice = null;
        let activeSegment = segment;
        const bpId = !segment.isRecovery && segment.playbook === 'place' ? asString(ms.invocation.params?.blueprintId) : undefined;
        if (bpId) {
          const bpManager = this.getBlueprintManager?.();
          if (!bpManager) {
            return this._escalateMissionResult(ms, { reason: 'blueprint_manager_unavailable', state: J.ERROR });
          }
          const worldKey = this.getWorldKey?.() ?? 'local';
          const slicePlan = await bpManager.planNextSlice(worldKey, {
            blueprintId: bpId,
            mode: asString(ms.invocation.params?.mode),
            scaffold: ms.invocation.params?.scaffold !== false,
            scaffoldBlock: asString(ms.invocation.params?.scaffoldBlock),
            maxCells: typeof ms.invocation.params?.maxCells === 'number' ? ms.invocation.params.maxCells : undefined,
            body: (this.getBody?.() ?? null) as DaemonBodyPortLike | null,
            snapshot: preSnap,
          });
          if (slicePlan.phase === 'done') {
            return {
              state: J.OK,
              effects: ms.aggEffects,
              api_calls: ms.aggApiCalls,
              stdout: ms.aggStdout,
              stderr: ms.aggLedger.render(),
              returned: {
                status: 'ok',
                playbook: 'place',
                blueprintId: bpId,
                blueprintPhase: 'done',
                confirmed: slicePlan.doneBlocks,
                blueprintDone: slicePlan.doneBlocks,
                blueprintTotal: slicePlan.totalBlocks,
                blueprintRemaining: 0,
                remaining: 0,
                scaffoldsRemaining: 0,
                effects: ms.aggEffects,
                ...(ms.checkpoint.attempts === 0 ? { reason: 'already_satisfied' } : {}),
              },
              truncated: {},
            };
          }
          if (slicePlan.phase === 'missing_material') {
            return {
              state: J.OK,
              effects: ms.aggEffects,
              api_calls: ms.aggApiCalls,
              stdout: ms.aggStdout,
              stderr: ms.aggLedger.render(),
              returned: {
                status: 'escalate',
                playbook: 'place',
                blueprintId: bpId,
                blueprintPhase: 'missing_material',
                reason: 'missing_material',
                confirmed: slicePlan.doneBlocks,
                blueprintDone: slicePlan.doneBlocks,
                blueprintTotal: slicePlan.totalBlocks,
                blueprintRemaining: slicePlan.remainingBlocks,
                remaining: slicePlan.remainingBlocks,
                scaffoldsRemaining: slicePlan.scaffoldsRemaining,
                missingMaterials: slicePlan.missingMaterials,
                effects: ms.aggEffects,
              },
              truncated: {},
            };
          }
          ms.activeBlueprintSlice = slicePlan;
          activeSegment = {
            ...segment,
            params: { ...(slicePlan.params ?? {}) },
          };
        }

        const observer = this._createSegmentDispatchObserver(ms, activeSegment, preSnap);
        const segRes = await this._runMissionSegment(ms, activeSegment, { onDispatchOutcome: observer.onDispatchOutcome });
        await waitWhilePaused();

        const postSnap = this._safeSnapshots().snapshot;
        const postWorldRev = safeWorldRev(this.getBody?.(), postSnap);
        const segHostVerified = this._measureHostSegmentProgress(ms, preSnap, postSnap, segRes, observer.state);
        let scopeError: unknown;
        if (!ms.stopping && !ms.softYielded) {
          try {
            ms.checkAdmission?.();
            if (ms.stockGoal && !observer.state.unknown && !ms.objectiveState?.unresolvedDispatch && !classifyReceipt(toClassifiableReceipt(segRes)).isUnknown) {
              this._refreshMissionStock(ms);
            }
          } catch (err) {
            scopeError = err;
          }
        }
        const segStats = this._mergeMissionSegmentOutput(ms, activeSegment, segRes, { hostVerifiedProgress: segHostVerified, postSnap });

        // Always sync persisted scaffolds even when unknown effects occurred so placed scaffolds are never orphaned.
        let bpSync: Awaited<ReturnType<BlueprintManager['syncAfterSlice']>> | null = null;
        if (ms.activeBlueprintSlice) {
          const bpManager = this.getBlueprintManager?.();
          if (bpManager) {
            bpSync = await bpManager.syncAfterSlice(this.getWorldKey?.() ?? 'local', ms.activeBlueprintSlice, {
              body: (this.getBody?.() ?? null) as DaemonBodyPortLike | null,
              snapshot: postSnap,
            });
          }
        }

        // Strict Rule 1 & Rule 2 pre-check: NEVER bypass stop, soft-yield, timeout, scopeError, unknown effects, or reflex pauses.
        const errDetailsPre = asRecord(segRes.error?.details);
        const hasAnyUnknown =
          ms.aggEffects === FX.UNKNOWN ||
          observer.state.unknown ||
          Boolean(ms.objectiveState?.unresolvedDispatch) ||
          classifyReceipt(toClassifiableReceipt(segRes)).isUnknown ||
          classifyReceipt(toClassifiableReceipt(segRes.returned)).isUnknown ||
          ms.aggUnconfirmed.length > 0 ||
          segRes.error?.code === E.UNCONFIRMED_EFFECT ||
          (segRes.error?.code === 'WRITE_FENCE' &&
            classifyReceipt(toClassifiableReceipt({ ...(errDetailsPre ?? {}), reason: 'write_fence' })).isUnknown);
        const retObjPre = asRecord(segRes.returned);
        const isReflexPausePre = classifyReceipt(
          toClassifiableReceipt({
            ...(retObjPre ?? {}),
            effects: mergeEffects(segRes.effects, asString(retObjPre?.effects)),
            reason: retObjPre?.reason ?? errDetailsPre?.reason,
          })
        ).isReflexPause;
        const haltedOrFence = Boolean(
          ms.stopping ||
          ms.softYielded ||
          ms.timedOut ||
          scopeError ||
          segRes.state === J.STOPPED ||
          hasAnyUnknown ||
          isReflexPausePre ||
          performance.now() >= ms.missionDeadlineMono
        );

        if (ms.activeBlueprintSlice && bpSync && !haltedOrFence) {
          const bpSlice = ms.activeBlueprintSlice;
          const retStatus = asString(retObjPre?.status);
          const sliceOk = segRes.state === J.OK && !segRes.error && (retStatus === 'ok' || retStatus === 'checkpoint');
          const totalPending = bpSync.remainingBlocks + bpSync.scaffoldsRemaining;
          const remWrite = ms.checkpoint.budget.writeCalls - ms.checkpoint.budget.usedWriteCalls;
          const hasNextBudget = remWrite >= 12 && ms.checkpoint.attempts < this.maxSegments;
          const madeSliceProgress =
            bpSlice.phase === 'scaffold_place'
              ? bpSync.scaffoldsRemaining > bpSlice.scaffoldsRemaining
              : bpSlice.phase === 'scaffold_clear'
                ? bpSync.scaffoldsRemaining < bpSlice.scaffoldsRemaining
                : (bpSync.doneBlocks > bpSlice.doneBlocks || segHostVerified);
          const enrichedRet: Record<string, unknown> = {
            ...(retObjPre ?? {}),
            playbook: 'place',
            blueprintId: bpSlice.blueprintId,
            blueprintPhase: totalPending === 0 ? 'done' : bpSlice.phase,
            blueprintDone: bpSync.doneBlocks,
            blueprintTotal: bpSync.totalBlocks,
            blueprintRemaining: bpSync.remainingBlocks,
            scaffoldsRemaining: bpSync.scaffoldsRemaining,
            remaining: totalPending,
            ...(Object.keys(bpSync.missingMaterials).length > 0 ? { missingMaterials: bpSync.missingMaterials } : {}),
          };
          if (sliceOk && totalPending > 0 && hasNextBudget && madeSliceProgress) {
            ms.nextSegment = this._buildPrimaryMissionSegment(ms);
            continue;
          }
          if (sliceOk && totalPending > 0) {
            return {
              ...segRes,
              state: J.OK,
              effects: ms.aggEffects,
              api_calls: ms.aggApiCalls,
              returned: {
                ...enrichedRet,
                status: 'checkpoint',
                reason: !madeSliceProgress
                  ? 'blueprint_slice_stalled'
                  : (remWrite < 12 || ms.checkpoint.attempts >= this.maxSegments ? 'budget_slice' : (asString(retObjPre?.reason) ?? 'blueprint_slice_incomplete')),
              },
            };
          }
          segRes.returned = enrichedRet;
        }

        const outcome = this._evaluateSegmentOutcome(ms, activeSegment, segRes, {
          scopeError,
          segStats,
          segHostVerified,
          segDispatchUnknown: observer.state.unknown,
          postSnap,
          postWorldRev,
          stockComplete,
        });
        if (outcome.done) return outcome.result;
      }

      return this._escalateMissionResult(ms, { reason: 'max_segments_reached' });
    } finally {
      clearTimeout(missionTimer);
      timeoutResolvers.resolve();
      if (this._activeMission === activeEntry) this._activeMission = null;
    }
  }

  _buildMissionHandle(
    ms: MissionState,
    done: Promise<SegmentResult>,
    missionTimer: ReturnType<typeof setTimeout>,
    wakePauseWaiters: () => void,
  ): MissionHandle {
    return {
      get pid() {
        return ms.currentHandle?.pid ?? null;
      },
      done,
      softYield: (opts: UnknownRecord = {}) => {
        if (!ms.stopping && !ms.softYielded) {
          ms.softYielded = true;
          clearTimeout(missionTimer);
          wakePauseWaiters();
          for (const listener of [...ms.softYieldListeners]) listener(opts);
        }
        return done;
      },
      stop: () => {
        if (!ms.stopping) {
          ms.stopping = true;
          clearTimeout(missionTimer);
          wakePauseWaiters();
          for (const listener of [...ms.stopListeners]) listener();
          ms.currentHandle?.stop?.();
        }
        return done;
      },
    };
  }

  start(
    invocation: MissionInvocation | UnknownRecord,
    opts: MissionStartOptions | UnknownRecord = {},
  ): MissionHandle {
    const { ms, activeEntry, missionTimer, timeoutResolvers } = this._initMissionState(invocation, opts);
    const done = this._runMissionLoop(ms, activeEntry, missionTimer, timeoutResolvers);
    return this._buildMissionHandle(ms, done, missionTimer, () => timeoutResolvers.resolve());
  }
}

