import type {
  PlanBranchSpec,
  PlanLoopLimits,
  PlanObjectiveSpec,
  TraceCategory,
  TraceRecordInput,
} from '../contracts/index.js';
import type { FallWaterArbiterPort, FallWaterLeaseHandler } from '../body/index.js';

export type UnknownRecord = Record<string, unknown>;
export type DaemonTraceCategory = TraceCategory | 'http' | 'runner' | 'fence';
export type DaemonTraceRecordInput = Omit<TraceRecordInput, 'cat'> & { cat: DaemonTraceCategory };

export interface Point3 {
  x: number;
  y: number;
  z: number;
}

export function isRecord(v: unknown): v is UnknownRecord {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

export function asRecord(v: unknown): UnknownRecord | null {
  return isRecord(v) ? v : null;
}

export function asString(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined;
}

export function asNumber(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

export function asArray(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

export function getErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (isRecord(err) && typeof err.message === 'string') return err.message;
  return String(err);
}

export interface ItemStackLike {
  name?: string;
  id?: string | number;
  count?: number;
  slot?: number;
  durabilityUsed?: number;
  maxDurability?: number;
  displayName?: string;
  enchants?: unknown[];
  nbt?: unknown;
  [key: string]: unknown;
}

export interface EquipmentSnapshotLike {
  hand?: ItemStackLike | null;
  offhand?: ItemStackLike | null;
  head?: ItemStackLike | null;
  chest?: ItemStackLike | null;
  legs?: ItemStackLike | null;
  feet?: ItemStackLike | null;
  armor?: Record<string, ItemStackLike | null> | ItemStackLike[];
  [key: string]: unknown;
}

export interface EntitySnapshotLike {
  id?: number | string;
  entityId?: number | string;
  name?: string;
  type?: string;
  kind?: string;
  username?: string;
  displayName?: string;
  pos?: Point3 | null;
  position?: Point3 | null;
  distance?: number;
  dist?: number;
  health?: number;
  hostile?: boolean;
  isHostile?: boolean;
  tamed?: boolean;
  owner?: string | null;
  uuid?: string | null;
  [key: string]: unknown;
}

export interface SnapshotLike {
  pos?: Point3 | null;
  position?: Point3 | null;
  dimension?: string | null;
  health?: number;
  maxHealth?: number;
  food?: number;
  saturation?: number;
  oxygen?: number;
  air?: number;
  onGround?: boolean;
  inWater?: boolean;
  inLava?: boolean;
  onFire?: boolean;
  burning?: boolean;
  isSleeping?: boolean;
  timeOfDay?: number;
  isRaining?: boolean;
  gameMode?: string;
  username?: string;
  equipment?: EquipmentSnapshotLike | null;
  inventory?: ItemStackLike[] | UnknownRecord | null;
  items?: ItemStackLike[] | null;
  entities?: EntitySnapshotLike[] | null;
  nearbyEntities?: EntitySnapshotLike[] | null;
  players?: EntitySnapshotLike[] | null;
  threats?: EntitySnapshotLike[] | null;
  hazards?: unknown[] | null;
  openWindow?: UnknownRecord | null;
  window?: UnknownRecord | null;
  vehicle?: UnknownRecord | null;
  readiness?: string | null;
  yaw?: number;
  pitch?: number;
  effects?: unknown;
  env?: { dayPhase?: unknown; weather?: unknown; [key: string]: unknown } | null;
  nearby?: unknown;
  stale?: boolean;
  epoch?: number;
  lastDeathHint?: UnknownRecord | null;
  emptySlots?: number;
  [key: string]: unknown;
}

export interface WorldQueryLike {
  sectionRev?: number;
  snapshot?: () => SnapshotLike | null | undefined;
  [key: string]: unknown;
}

export interface MutationSummaryLike {
  inputsSent: number;
  hasConfirmed: boolean;
  observedPose: Point3 | null;
  edits: Record<string, number>;
  [key: string]: unknown;
}

export interface MutationRecordLike {
  hasPendingMutation: () => boolean;
  hasConfirmedMutation?: () => boolean;
  hasCommitAwaitingAck?: () => boolean;
  markCommitAwaitingAck?: () => void;
  clearCommitAwaitingAck?: () => void;
  summary: () => MutationSummaryLike;
  noteInputSent?: (kind?: string) => void;
  noteConfirmed?: (kind?: string, count?: number) => void;
  noteObservedPose?: (pos: Point3 | null) => void;
}

export interface AutonomyStackLike {
  _worldProfile?: string | null;
  _dimension?: string | null;
  setWorldProfile?: (profile: string) => void;
  setDimension?: (dim: string) => void;
  setEpoch?: (epoch: number, lifecycleEvent?: string) => void;
  setAnchor?: (kind: string, entry: UnknownRecord) => void;
  setBaseAnchor?: (pos: Point3, opts?: UnknownRecord) => void;
  setWorkAnchor?: (pos: Point3, opts?: UnknownRecord) => void;
  getAnchor?: (kind: string) => UnknownRecord | null | undefined;
  clearAnchor?: (kind: string) => void;
  clearReturnIntent?: () => void;
  notifyNewCommand?: () => void;
  isReturnInProgress?: () => boolean;
  getReturnIntent?: () => UnknownRecord | null | undefined;
  setReturnIntent?: (intent: UnknownRecord | null) => void;
  setPolicy?: (policy: UnknownRecord) => void;
  resolveVitalExit?: (intent: UnknownRecord, ctx: UnknownRecord) => UnknownRecord | null;
  beginActiveEat?: (opts: UnknownRecord) => void;
  clearActiveEat?: () => void;
  onTick?: (snap?: SnapshotLike) => unknown;
}

export interface StopLatchLike {
  halted: boolean;
  haltedAt?: number | null;
  stopGeneration: number;
  cognitiveAllowed?: boolean;
  allowCognitiveTask?: () => void;
  halt?: (reason?: string) => number | void;
  release?: () => void;
  reset?: () => void;
  assertOpen?: (gen?: number) => void;
}

export interface DaemonBodyPortLike {
  epoch?: number;
  profile?: string;
  stopGeneration?: number;
  autoDefend?: boolean;
  fallWaterReflex?: boolean;
  blockPolicy?: {
    checkUse?: (req: {
      worldProfile?: string | null;
      worldKey?: string | null;
      dimension?: string | null;
      pos: Point3;
      partnerPos?: Point3 | null;
      bufferRadius?: number;
      requireAuthorized?: boolean;
      actionKind?: 'door' | 'facility' | 'mechanism' | 'container' | 'write' | 'generic';
      blockName?: string;
    }) => { allowed: boolean; code?: string; reason?: string; reasonCode?: string };
    checkContainerAccess?: (req: {
      worldProfile?: string | null;
      worldKey?: string | null;
      dimension?: string | null;
      pos: Point3;
      partnerPos?: Point3 | null;
      blockName?: string | null;
      requireAuthorized?: boolean;
    }) => { allowed: boolean; code?: string; reason?: string; reasonCode?: string };
    checkWrite?: (req: {
      action: 'dig' | 'place' | 'replace';
      worldProfile?: string | null;
      worldKey?: string | null;
      dimension?: string | null;
      pos: Point3;
      partnerPos?: Point3 | null;
      isTargetEmpty?: boolean;
      isTargetReplaceable?: boolean;
      allowOverwrite?: boolean;
      allowReplaceable?: boolean;
    }) => { allowed: boolean; code?: string; reason?: string; reasonCode?: string };
  } | null;
  autonomy?: AutonomyStackLike | null;
  autonomyAuthority?: {
    stack?: unknown;
    stopLatch?: unknown;
    arbiter?: unknown;
    isForegroundActive?: unknown;
  } | null;
  driver?: {
    autonomy?: AutonomyStackLike | null;
    stopLatch?: { resumeAutonomy?: () => void; [key: string]: unknown } | null;
    readinessState?: () => string;
    containerMemory?: { query?: (opts?: UnknownRecord) => unknown[]; [key: string]: unknown } | null;
    [key: string]: unknown;
  } | null;
  createDriver?: unknown;
  verifier?: {
    hasActiveWriteFence?: (mutationRecord?: unknown) => boolean;
  } | null;
  containerMemory?: {
    query?: (opts?: UnknownRecord) => unknown[];
  } | null;
  queryContainerMemory?: (opts?: UnknownRecord) => unknown[];
  navigationMemory?: {
    pendingDoors?: Set<string>;
    epoch?: number | null;
    dimension?: string | null;
  } | null;
  worldQuery?: WorldQueryLike | (() => WorldQueryLike | null | undefined) | null;
  snapshot?: () => SnapshotLike | null | undefined;
  dimension?: () => string | null | undefined;
  readinessState?: () => string;
  setEpoch?: (epoch: number) => void;
  setStopGeneration?: (gen: number, sampleAt?: number) => void;
  setAutonomyPolicy?: (opts?: UnknownRecord) => void;
  bindAutonomyStack?: (stack: unknown, stopLatch: unknown, opts?: UnknownRecord) => void;
  resumeAutonomy?: () => void;
  setFallWaterLeaseHandler?(handler: FallWaterLeaseHandler | null): void;
  bindFallWaterArbiter?(
    arbiter: FallWaterArbiterPort,
    stopLatch: { halted: boolean; stopGeneration: number },
    opts?: {
      onPreempt?: ((ctx?: Record<string, unknown>) => boolean | void) | null;
      onRelease?: ((report?: unknown) => void) | null;
      onDirty?: (() => void) | null;
    },
  ): void;
  connect?: (profile?: string, epoch?: number) => Promise<unknown>;
  waitForSpawn?: (epoch?: number) => Promise<unknown> | unknown;
  disconnect?: (reason?: string) => Promise<unknown>;
  telemetry?: () => UnknownRecord | null | undefined;
  tacticalFrame?: () => TacticalFrameLike | null | undefined;
  getWorldFingerprint?: () => string | null;
  getWorldIdentity?: () => { hashedSeed?: string | null; levelId?: string | null; lanMotd?: string | null; spawnPos?: Point3 | null; ambiguous?: boolean } | null;
  stop?: (opts?: UnknownRecord) => Promise<unknown> | unknown;
  stopControls?: () => Promise<unknown> | unknown;
  releaseControlKeys?: (opts?: { abortDig?: boolean }) => Promise<unknown> | unknown;
  cancelActive?: (reason?: string) => Promise<unknown> | unknown;
  releaseAllControls?: () => Promise<unknown> | unknown;
  settle?: (opts?: UnknownRecord) => Promise<unknown> | unknown;
  hasActiveWriteFence?: (mutationRecord?: unknown) => boolean;
  hasPendingMutation?: () => boolean;
  hasActiveHazard?: (hazard?: unknown) => boolean;
  canPreemptCombatTarget?: (intent: UnknownRecord) => { allowed: boolean; threatLevel?: string; reason?: string } | null;
  resampleReflex?: (opts?: UnknownRecord, extra?: UnknownRecord) => unknown;
  recordReflexOutcome?: (entry: UnknownRecord) => UnknownRecord | null;
  nearbyEntities?: (radius?: number) => EntitySnapshotLike[];
  listOnlinePlayers?: () => Array<{ name?: string | null; username?: string | null; uuid?: string | null; type?: string }>;
  execute?(capability: string, args: UnknownRecord, ctx?: UnknownRecord): Promise<ActionReceipt>;
  slotSnapshot?: (opts?: UnknownRecord) => { epoch?: number; stale?: boolean; [key: string]: unknown };
  inspectWindow?: () => unknown;
  authoritativeCount?: (item: string) => number;
  worldSnapshot?: (opts?: UnknownRecord) => {
    readCell: (pos: Point3) => { state?: string; block?: string | null; properties?: UnknownRecord } | null;
    [key: string]: unknown;
  };
  findBlocks?: (opts: UnknownRecord) => unknown;
  observeBlocks?(
    opts: { positions: Point3[]; includeProps?: boolean },
    ctx?: UnknownRecord,
  ): {
    blocks: Array<{ state?: string; block?: string; properties?: UnknownRecord } | null>;
  };
  rememberDiscardedDrops?: (ids: unknown, item?: unknown, count?: unknown) => void;
  observedContainers?: () => unknown[];
  getObservedContainers?: () => unknown[];
  say?: (text: string, opts?: UnknownRecord) => Promise<unknown> | unknown;
  chat?: (text: string, opts?: UnknownRecord) => Promise<unknown> | unknown;
  runCommand?: (command: string, opts?: UnknownRecord) => Promise<unknown>;
  on?(event: string, listener: (...args: unknown[]) => void): unknown;
  off?(event: string, listener: (...args: unknown[]) => void): unknown;
  removeListener?(event: string, listener: (...args: unknown[]) => void): unknown;
  emit?(event: string, ...args: unknown[]): boolean;
}

export interface RunnerJobHandle {
  done: Promise<ActionReceipt>;
  stop?: () => unknown;
  softYield?: (opts?: UnknownRecord) => unknown;
  cancel?: (...args: unknown[]) => unknown;
  [key: string]: unknown;
}

export interface DaemonRunnerLike {
  start?(code: string, dispatch: unknown, opts?: UnknownRecord): RunnerJobHandle;
  waitForHandoff?(): Promise<unknown> | void | null;
  close?(): Promise<void> | void;
  prewarm?(): Promise<void>;
  onOverrideLoaded?: ((details: Array<{ name: string; path: string; sha256: string }>) => void) | null;
  onTrace?: ((ev: UnknownRecord) => void) | null;
  engine?: { onTrace?: ((ev: UnknownRecord) => void) | null } | null;
}

export interface CommandPolicyLike {
  cheatShortcuts?: boolean;
  evaluate?(command: string, opts?: UnknownRecord): UnknownRecord;
  check?(command: string, opts?: UnknownRecord): UnknownRecord;
  assertAllowed?(command: string, opts?: UnknownRecord): void;
  validatePlainChat?(text: unknown, opts?: { recordRateLimit?: boolean }): string;
}

export interface OwnerRegistryLike {
  isOwner?(identity?: { name?: string | null; uuid?: string | null }): boolean;
  isFriend?(identity?: { name?: string | null; uuid?: string | null }): boolean;
  resolveOwnerKey?(identity?: { name?: string | null; uuid?: string | null }): string | null;
  roleOf?(identity?: { name?: string | null; uuid?: string | null }): string;
  getRole?(identity?: { name?: string | null; uuid?: string | null }): string;
  resolveOwner?(identity?: { name?: string | null; uuid?: string | null }): { ownerKey: string; name: string | null; uuid: string | null; trustedIdentity: boolean } | null;
  resolveOwnerIdentity?(identity?: { name?: string | null; uuid?: string | null }): {
    status: 'resolved' | 'ambiguous' | 'unknown';
    owner?: { ownerKey: string; name: string | null; uuid: string | null; trustedIdentity: boolean };
    candidates?: ReadonlyArray<{ ownerKey: string; name: string | null; uuid: string | null; trustedIdentity: boolean }>;
    reason?: string;
  };
  listOwners?(): ReadonlyArray<unknown>;
  owners?: Iterable<unknown>;
  friends?: Iterable<unknown>;
}

export function emptyOwnersSetupHint(
  owners: OwnerRegistryLike | null | undefined,
  profileMeta: ProfileMetaLike | null | undefined,
): string | null {
  let ownerCount: number | null = null;
  if (typeof owners?.listOwners === 'function') {
    ownerCount = owners.listOwners().length;
  } else if (owners?.owners && typeof owners.owners[Symbol.iterator] === 'function') {
    ownerCount = [...owners.owners].length;
  } else if (profileMeta && Array.isArray(profileMeta.owners)) {
    ownerCount = profileMeta.owners.length;
  }
  if (ownerCount !== 0) return null;
  return (
    'No owners configured in ~/.gemini-ovo/profiles.json. MCP control works normally, ' +
    'but in-game player chat commands are ignored. Run "npm run setup -- --owner <YourMCName>" ' +
    'to bind your Minecraft username (hot-reloads the running Daemon automatically).'
  );
}

export interface ProfileMetaLike {
  name?: string;
  host?: string;
  port?: number | string;
  auth?: string;
  username?: string;
  worldKey?: string;
  owners?: ReadonlyArray<string | { name?: string; uuid?: string }>;
  friends?: ReadonlyArray<string | { name?: string; uuid?: string }>;
  home?: (Point3 & { dimension?: string; radius?: number }) | null;
  baseAnchor?: (Point3 & { dimension?: string; radius?: number }) | null;
  autoDefend?: boolean;
  fallWaterReflex?: boolean;
  allowAutoDrop?: boolean;
  keepItems?: ReadonlyArray<string>;
  allowDiamondCraft?: boolean;
  allowDimensionTravel?: boolean;
  defensiveEditAllowance?: unknown;
  cheatShortcuts?: boolean;
  ambientChat?: boolean;
  hints?: UnknownRecord;
  writePolicy?: object;
}

export interface DaemonEventRecord {
  type: string;
  at: number;
  seq: number;
  event_id: string;
  count?: number;
  summary?: string;
  text?: string;
  state?: string;
  plan_id?: string | null;
  job_id?: string | null;
  final_event_seq?: number;
  local_answered?: boolean;
  attention?: boolean;
  kind?: string;
  subject?: string;
  significance?: number;
  expires_at?: number;
  [key: string]: unknown;
}

export type ActionReceipt = UnknownRecord;

export interface PlanStepCheckpoint {
  spentEdits: { broken: number; placed: number; opened: number; [key: string]: number };
  dispatched: boolean;
  unresolvedDispatch: boolean;
  reflexPaused: boolean;
  effects?: string;
  inventoryBaseline?: unknown;
  [key: string]: unknown;
}

export interface PlanStepRecord {
  id: string;
  mode?: 'playbook' | 'code' | 'branch' | string;
  playbook?: string;
  params?: UnknownRecord;
  inputs?: UnknownRecord;
  version?: number;
  code?: string;
  silent?: boolean;
  strict_order?: boolean;
  after?: string[];
  timeout_s?: number;
  expect?: UnknownRecord | null;
  branch?: PlanBranchSpec;
  next?: string;
  checkpoint?: PlanStepCheckpoint;
  refs: string[];
  [key: string]: unknown;
}

export interface PlanRemainingNeed {
  item: string;
  target: number;
  basis: 'collected' | 'carried';
  confirmed: number | null;
  remaining: number | null;
  deposited?: number;
  trips?: number;
  consecutive_zero_progress_trips?: number;
  last_confirmed?: number;
  unverifiable?: boolean;
  reason?: string;
}

export interface PlanPendingReconcile {
  opId?: string | null;
  jobId?: string | null;
  planRev?: number;
  stepId: string;
  invBefore: number | null;
  depositedBefore: number;
  collectedBefore: number;
  wasDeposit: boolean;
  expectedCount?: number | null;
  containerPos?: Point3 | null;
  containerBeforeCount?: number | null;
  sourceSlot?: number | null;
  targetSlot?: number | null;
  dimension?: string | null;
  worldKey?: string | null;
  windowGeneration?: number | null;
  epoch?: number;
  at: number;
}

export interface PlanTripLedger {
  item: string;
  basis: 'collected' | 'carried';
  target: number;
  dropoffPos: Point3 | null;
  baselineInventory: number | null;
  lastObservedInventory: number | null;
  depositedConfirmed: number;
  withdrawnConfirmed: number;
  collectedConfirmed: number;
  tripsCompleted: number;
  consecutiveZeroProgressTrips: number;
  startedMono: number;
  stepInvBefore: number | null;
  stepFreeSlotsBefore: number | null;
  stepContainerDeposited: number;
  stepContainerDepositedToDropoff: number;
  stepContainerWithdrawn: number;
  stepUsedBodyWrite: boolean;
  openContainerPos: Point3 | null;
  openContainerInvStart: number | null;
  pendingReconcile: PlanPendingReconcile | null;
}

export interface PlanBranchDecision {
  step_id: string;
  outcome: 'matched' | 'not_matched' | 'unknown' | 'jump' | 'limit_reached';
  next_step: string | null;
  reason: string;
  observed?: UnknownRecord;
  detail?: UnknownRecord;
  at: number;
}

export interface PlanBranchState {
  transitions: number;
  loopIterations: number;
  startedMono: number;
  lastDecision: PlanBranchDecision | null;
  history: PlanBranchDecision[];
  stepCounts: Record<string, number>;
  confirmedCollected: number;
  confirmedByItem: Record<string, number>;
  pendingBranchStepId: string | null;
  invalidatedBeforeRev: number;
}

export interface PlanBudget {
  wallMs: number;
  writeCalls: number;
  readCalls: number;
  usedWriteCalls: number;
  usedReadCalls: number;
}

export interface PlanBlocker {
  step_id?: string | null;
  plan_rev?: number;
  query_seq?: number | null;
  code?: string;
  reason?: string;
  requires_revision?: boolean;
  retryable?: boolean;
  completed?: number | null;
  trips?: number;
  stall?: UnknownRecord | null;
  branch_decision?: PlanBranchDecision | null;
  remaining_need?: PlanRemainingNeed | null;
  detail?: unknown;
  [key: string]: unknown;
}

export interface PlanFact {
  key: string;
  value: unknown;
  expect: UnknownRecord;
}

export interface PlanInterleaveStepRecord {
  step_id: string;
  status: 'completed' | 'partial';
  interleaved: true;
  watch_id?: string | null;
  confirmed?: unknown;
  remaining?: number | null;
  reason?: string | null;
  at: number;
}

export interface PlanInterleaveDecisionRecord {
  blocked_step_id: string | null;
  watch_id: string | null;
  outcome: 'selected' | 'skipped';
  selected_step_id?: string | null;
  reason: string;
  candidates?: Array<{ step_id: string; eligible: boolean; reason?: string }>;
  at: number;
}

export interface PlanInterleaveState {
  activeStepId: string | null;
  blockedStepId: string | null;
  activeWatchId: string | null;
  settledSteps: Record<string, PlanInterleaveStepRecord>;
  partialSteps: Record<string, PlanInterleaveStepRecord>;
  attemptedWatchByStep: Record<string, string>;
  lastDecision: PlanInterleaveDecisionRecord | null;
}

export interface PlanOutputEntry {
  effects?: string;
  confirmed?: unknown;
  fact?: PlanFact | null;
  interleaved?: boolean;
  [key: string]: unknown;
}

export interface PlanRecord {
  id: string;
  rev: number;
  revisedRev?: number;
  activeDetourTravelIndex?: number | null;
  jobId?: string;
  worldKey?: string | null;
  epoch: number;
  dimension: string | null;
  state: string;
  effects: string;
  silent?: boolean;
  strictOrder?: boolean;
  steps: PlanStepRecord[];
  next: number;
  activeIndex: number | null;
  current: string | null;
  outputs: Map<string, PlanOutputEntry>;
  blocker: PlanBlocker | null;
  retry: number | null;
  budget: PlanBudget;
  deadlineMono: number | null;
  finishing: boolean;
  finalSeq?: number | null;
  pausedAt?: number | null;
  writes?: UnknownRecord[];
  limits?: PlanLoopLimits | null;
  objective?: PlanObjectiveSpec | null;
  branchState?: PlanBranchState | null;
  completedInPass?: Set<string>;
  tripLedger?: PlanTripLedger | null;
  interleaveState?: PlanInterleaveState | null;
  reconciliation?: UnknownRecord | null;
  lastRemainingNeed?: PlanRemainingNeed | null;
  [key: string]: unknown;
}

export interface Deferred<T = ActionReceipt> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
}

export interface JobReservation {
  epoch: number;
  stopGeneration: number;
  controller: AbortController;
  deadline: number;
}

export interface JobRecord {
  id: string;
  requestId?: string | null;
  worldKey?: string | null;
  epoch?: number;
  state?: string;
  queued?: boolean;
  stopping?: boolean;
  synced?: boolean;
  queuedAt?: number;
  explicitStop?: boolean;
  callErrored?: boolean;
  erroredCounted?: boolean;
  preserveOverlay?: boolean;
  revokeReason?: string | null;
  yieldRequested?: boolean;
  yieldReason?: string | null;
  yieldQuerySeq?: number | null;
  yieldOwnerName?: string | null;
  createdAt?: number;
  startedAt?: number | null;
  finishedAt?: number | null;
  plan?: PlanRecord | null;
  planId?: string | null;
  planRev?: number | null;
  planBlocker?: PlanBlocker | null;
  planCancelled?: boolean;
  checkPlanFacts?: (() => void) | null;
  stepCheckpoint?: PlanStepCheckpoint | null;
  stepPlaybook?: string;
  stepHandle?: RunnerJobHandle | null;
  handle?: RunnerJobHandle | null;
  invocation?: UnknownRecord | null;
  inputSummary?: UnknownRecord | null;
  scriptSourceChars?: number;
  intent?: string | null;
  reason?: string | null;
  dedupSig?: string | null;
  strictOrder?: boolean;
  lastUnknownTransfer?: UnknownRecord | null;
  hasLocalUnknownWrite?: boolean;
  interleaved?: boolean;
  interleaveMeta?: UnknownRecord | null;
  stepSilent?: boolean;
  reservation?: JobReservation;
  receipt?: ActionReceipt | null;
  compactReceipt?: ActionReceipt | null;
  finalEventSeq?: number | null;
  lease?: unknown;
  cancel?: (opts?: { preserveOverlay?: boolean; reason?: string }) => unknown;
  done?: Promise<ActionReceipt>;
  [key: string]: unknown;
}

export interface JobQueueEntry {
  job: JobRecord;
  invocation: UnknownRecord;
  scriptSourceChars: number;
  client: string;
  clientAckSeq: number;
  doneDeferred: Deferred<ActionReceipt>;
  opts?: UnknownRecord;
  enqueuedAt?: number;
  [key: string]: unknown;
}

export interface CombatTrack {
  lastHand: unknown;
  swaps: number;
}

export interface TacticalFrameLike {
  rev?: number;
  epoch?: number;
  pos?: Point3 | null;
  dimension?: string | null;
  health?: number | null;
  food?: number | null;
  oxygen?: number | null;
  threats?: unknown[];
  hazards?: unknown[];
  [key: string]: unknown;
}

export interface ReconnectConfig {
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
}

export interface McpCallMeta {
  client?: string;
  signal?: AbortSignal;
  requestId?: string | null;
  reqBytes?: number;
  reqChars?: number;
  registerResponseMetrics?: (cb: (resBytes: number, resChars?: number) => void) => void;
  delivered?: unknown[];
  deliveredQuerySeqs?: number[];
  desktopCompact?: boolean;
  stateAck?: unknown;
  onEnvelope?: (env: unknown) => void;
}

export interface DaemonCoreHttpPort {
  instanceId: string;
  controller: string | null;
  trace?: { record: (input: DaemonTraceRecordInput) => unknown } | null;
  detach: (client: string) => void;
  call: (name: unknown, args: unknown, meta?: McpCallMeta) => Promise<unknown>;
  metricsSnapshot: (opts?: UnknownRecord) => UnknownRecord;
  recordStdioMetrics?: (metrics: UnknownRecord) => void;
}

export interface ContainerPositionRef {
  dimension: string;
  pos: Point3;
}

export interface ContainerItemSummary {
  name: string;
  count: number;
  slot?: number;
  [key: string]: unknown;
}

export interface ContainerSnapshot {
  key?: string;
  dimension: string;
  pos: Point3;
  containerType: string;
  partnerPos?: Point3 | null;
  positions?: ContainerPositionRef[];
  items?: Record<string, number> | ContainerItemSummary[];
  slots?: ContainerItemSummary[];
  last_seen?: number;
  updated_at?: number;
  label?: string | null;
  [key: string]: unknown;
}

export interface LandmarkRecord {
  id?: string;
  name: string;
  dimension?: string;
  pos: Point3;
  kind?: string;
  tags?: string[];
  notes?: string;
  updated_at?: number;
  [key: string]: unknown;
}

export interface MemoryNoteRecord {
  id: string;
  text: string;
  tags?: string[];
  at?: number;
  updated_at?: number;
  [key: string]: unknown;
}

export interface MemoryLessonRecord {
  id: string;
  text: string;
  category?: string;
  tags?: string[];
  at?: number;
  count?: number;
  [key: string]: unknown;
}

export interface MemoryCommitmentRecord {
  id: string;
  text: string;
  status?: string;
  owner?: string | null;
  at?: number;
  updated_at?: number;
  [key: string]: unknown;
}

export interface HabitProfile {
  key: string;
  count: number;
  lastUsedAt?: number;
  meta?: UnknownRecord;
  [key: string]: unknown;
}

export interface WorldMemoryDoc {
  schemaVersion: number;
  worldKey: string;
  updated_at?: number;
  home?: (Point3 & { dimension?: string }) | null;
  landmarks: Record<string, LandmarkRecord>;
  containers: Record<string, ContainerSnapshot>;
  notes: MemoryNoteRecord[];
  lessons: MemoryLessonRecord[];
  commitments: MemoryCommitmentRecord[];
  stalls: Record<string, UnknownRecord>;
  forgotten: string[];
  [key: string]: unknown;
}

export interface CharacterMemoryDoc {
  schemaVersion: number;
  updated_at?: number;
  habits: Record<string, HabitProfile>;
  notes?: MemoryNoteRecord[];
  lessons?: MemoryLessonRecord[];
  [key: string]: unknown;
}
