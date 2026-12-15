import type { NormalizedError } from '../contracts/index.js';
import type { DiagnosticLedger, UnconfirmedEvidenceCollector } from '../runner/index.js';
import type { BlueprintManager, BlueprintSlicePlan } from './blueprint-manager.js';
import type {
  BookState,
  MissionBodyInput,
  MissionObjectiveState,
  MissionSpentEdits,
  MissionStockGoal,
  ObjectiveParams,
  PlaybookReturnObject,
} from './mission-objective-accounting.js';
import type { MissionPolicyLike, MissionSegment } from './mission-receipt-helpers.js';
import type {
  DaemonRunnerLike,
  PlanBudget,
  PlanRecord,
  Point3,
  RunnerJobHandle,
  SnapshotLike,
  TacticalFrameLike,
  UnknownRecord,
} from './types.js';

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
  unconfirmed_min_count?: number;
  unconfirmed_count_exact?: boolean;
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
  enrouteDetour?: boolean;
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
  enrouteDetour?: boolean;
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
  unconfirmedLedger: UnconfirmedEvidenceCollector;
  aggPhases: {
    action_gaps_ms: number[];
    fork_to_ready_ms?: number;
    first_rpc_ms?: number;
    prewarm_outcome?: unknown;
  };
  firstForkRecorded: boolean;
  primarySegments: number;
  lastProgressScore: number;
  lastRemaining: unknown;
  prevZeroProgressPrimarySig: string | null;
  lastSegRetObj: PlaybookReturnObject | null;
  nextSegment: MissionSegment | null;
  activeBlueprintSlice: BlueprintSlicePlan | null;
  timeoutPromise: Promise<void>;
}

export interface StallLedgerHost {
  getBody: () => MissionBodyInput;
  getMemoryStore: () => MissionMemoryStoreLike | null | undefined;
  getWorldKey: () => string;
  stallThreshold: number;
  localStalls: Map<string, MissionStallRecord>;
  failedClusters: Map<string, number>;
  getFailedClusterEpoch: () => number | null;
  setFailedClusterEpoch: (epoch: number | null) => void;
}
