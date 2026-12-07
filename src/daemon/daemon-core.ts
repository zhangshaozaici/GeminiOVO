import { randomBytes, randomUUID } from 'node:crypto';
import {
  API_VERSION,
  AUTONOMY_TIERS,
  PROTOCOL_VERSION,
  LIMITS,
  CONNECTION_STATES as C,
  JOB_STATES as J,
  EFFECT_CERTAINTY as FX,
  ERROR_CODES as E,
  ContractError,
  normalizeError,
  isValidPoint,
  normalizeRunScriptInvocation,
  DEFAULT_DEFENSIVE_EDIT_ALLOWANCE,
} from '../contracts/index.js';
import { CommandPolicy, OwnerRegistry } from '../policy/index.js';
import { MineflayerAdapter, ReflexScheduler, StopLatch } from '../body/index.js';
import { ScriptRunner } from '../runner/index.js';
import { ActionArbiter, REVOKE_REASONS } from './action-arbiter.js';
import { BlueprintManager, handleBlueprintCall } from './blueprint-manager.js';
import { safeBodyDimension, safeBodyPos, safeHandItem } from './body-accessors.js';
import type { DaemonExecutionState } from './daemon-host.js';
import { EventLog, isAttentionEvent, isUrgentWorldMoment } from './event-log.js';
import { FlightRecorder, type FlightTraceCategory } from './flight-recorder.js';
import { JobQueueManager } from './job-queue-manager.js';
import { KnowledgeAdvisor } from './knowledge-advisor.js';
import { MemoryStore } from './memory-store.js';
import {
  activeWorldKey,
  checkProjectWait,
  handleContainerObserved,
  handleMemoryCall,
  hasPendingOwnerDirective,
  syncLiveContainersToMemory,
  type MemoryToolContext,
} from './memory-tool-handler.js';
import { MetricsTracker, estimateTokens, estimateTokensFromSizes } from './metrics-tracker.js';
import { MissionSupervisor } from './mission-supervisor.js';
import {
  OwnerChatController,
  classifyOwnerOrder,
  DEFAULT_OWNER_ACK_COOLDOWN_MS,
} from './owner-chat.js';
import { PlanRunner, type AppendPlanCommand, type PlanCommandBase, type PlanInvocation, type RevisePlanCommand } from './plan-runner.js';
import { ProjectManager } from './project-manager.js';
import {
  bad,
  capabilities,
  checkArgs,
  listPlaybookSummaries,
  normalizeReconnectConfig,
  projectCompactReceipt,
} from './receipt-projector.js';
import { ReflexOrchestrator, type ReflexIntent } from './reflex-orchestrator.js';
import { RuntimeStateTracker } from './runtime-state-tracker.js';
import {
  asNumber,
  asRecord,
  asString,
  type ActionReceipt,
  type CombatTrack,
  type CommandPolicyLike,
  type DaemonBodyPortLike,
  type DaemonEventRecord,
  type DaemonRunnerLike,
  type JobQueueEntry,
  type JobRecord,
  type McpCallMeta,
  type OwnerRegistryLike,
  type PlanRecord,
  type ProfileMetaLike,
  type ReconnectConfig,
  type SnapshotLike,
  type TacticalFrameLike,
  type UnknownRecord,
} from './types.js';

export interface ProfileServiceBundle {
  owners?: OwnerRegistryLike;
  commandPolicy?: CommandPolicyLike;
  body?: DaemonBodyPortLike;
  blockPolicy?: UnknownRecord;
  createDriver?: unknown;
}

export type ProfileMetaInput = Map<string, ProfileMetaLike> | Record<string, ProfileMetaLike> | ProfileMetaLike | null;

export interface DaemonCallOptions extends McpCallMeta {
  receiptSource?: string;
  _callMeta?: { countScriptError: boolean };
}

const MAX_COMPLETED_JOBS = 200;
const MAX_REQUESTS = 500;
const MAX_DELIVERED_JOBS = 500;
const MAX_RECEIPT_SOURCES = 64;
const MAX_ACKED_RECEIPTS_PER_SOURCE = 512;
const MAX_REPLIED_QUERY_SEQS = 512;
const MAX_INBOUND_CHAT_CHARS = 256;
const REFLEX_FAST_SETTLE_MS = 250;
const BODY_RESERVATION_MS = 30_000;
const PERMANENT_DISCONNECT_RE = /auth|ban|banned|duplicate|already logged|version|mismatch|whitelist|kick/i;

function sanitizeInboundChatText(raw: unknown): string {
  return String(raw ?? '').replace(/[\x00-\x1f\x7f]/g, '').slice(0, MAX_INBOUND_CHAT_CHARS);
}

function mintRequestId(): string {
  return 'req_' + randomBytes(4).toString('hex');
}

const RUNNER_TRACE_KNOWN_KEYS = new Set([
  'cat', 'event', 'type', 'level', 'epoch', 'job_id', 'plan_id',
  'request_id', 'step_id', 'ms', 'ok', 'reason', 'urgent', 'detail',
]);

export interface DaemonCoreOptions {
  body?: DaemonBodyPortLike;
  runner?: DaemonRunnerLike;
  commandPolicy?: CommandPolicyLike;
  owners?: OwnerRegistryLike;
  profiles?: Iterable<string> | Map<string, ProfileMetaLike>;
  profileMeta?: ProfileMetaInput;
  resolveProfileServices?: ((profile: string) => ProfileServiceBundle | null | undefined) | null;
  reconnect?: boolean | Partial<ReconnectConfig> | null;
  syncWaitMs?: number;
  reflexAdmissionWaitMs?: number;
  bodyReservationMs?: number;
  eventLog?: EventLog;
  cleanupMs?: number;
  metricsPath?: string | null;
  metrics?: MetricsTracker;
  tracePath?: string | null;
  trace?: FlightRecorder;
  desktopCompact?: boolean;
  ownerAck?: boolean;
  ownerAckCooldownMs?: number;
  ambientChat?: boolean;
  ambientCooldownMs?: number;
  ownerAwayThresholdMs?: number;
  playbookOverrideDir?: string;
  overrideDir?: string;
  memoryDir?: string | null;
  memoryStore?: MemoryStore | null;
}

export class DaemonCore {
  body: DaemonBodyPortLike;
  runner: DaemonRunnerLike;
  commandPolicy: CommandPolicyLike;
  owners: OwnerRegistryLike;
  profiles: Set<string>;
  profileMeta: ProfileMetaInput;
  resolveProfileServices: ((profile: string) => ProfileServiceBundle | null | undefined) | null;
  events: EventLog;
  desktopCompact: boolean;
  playbookOverrideDir: string | undefined;
  ownerAck: boolean;
  ownerAckCooldownMs: number;
  reflexAdmissionWaitMs: number;
  bodyReservationMs: number;
  _discardedDropIds: Map<unknown, unknown>;
  _repliedQuerySeqs: Set<number>;
  _chatReceivedAt: Map<number, number>;
  maxQueueDepth: number;
  reconnectConfig: ReconnectConfig | null;
  syncWaitMs: number;
  metrics: MetricsTracker;
  trace: FlightRecorder;
  recordPhase: (phase: string, ms: unknown) => void;
  recordBodyState: (state: string) => void;
  arbiter: ActionArbiter;
  stopLatch: StopLatch;
  reflex: ReflexScheduler;
  ownerChat: OwnerChatController;
  memoryStore: MemoryStore;
  blueprintManager: BlueprintManager;
  knowledgeAdvisor: KnowledgeAdvisor;
  projectManager: ProjectManager;
  missionSupervisor: MissionSupervisor;
  instanceId: string;
  epoch: number;
  state: string;
  deliveredJobs: Set<string>;
  issuedSyncReceipts: Map<string, Map<string, { instanceId: string; finalEventSeq: number }>>;
  ackedReceiptsBySource: Map<string, Map<string, number>>;
  ackedQueryWatermarkBySource: Map<string, { watermark: number; seqs: Set<number> }>;
  jobs: Map<string, JobRecord>;
  plans: Map<string, PlanRecord>;
  jobQueue: JobQueueEntry[];
  requests: Map<string, { signature: string; value: unknown; job?: JobRecord }>;
  trackers: Map<string, RuntimeStateTracker>;
  controller: string | null;
  processedAfter: Map<string, number>;
  _phaseWaiters: Set<() => void>;
  _admissionWaiters: Set<() => void>;
  _cleanupChain: Promise<void>;
  _reconnectTimer: ReturnType<typeof setTimeout> | null;
  _reconnectAttempts: number;
  _closed: boolean;
  _boundBody: DaemonBodyPortLike | null;
  profile?: string | null;
  connecting?: Promise<UnknownRecord> | null;
  disconnecting?: Promise<UnknownRecord> | null;

  readonly execState: DaemonExecutionState;
  readonly reflexOrchestrator: ReflexOrchestrator;
  readonly planRunner: PlanRunner;
  readonly jobQueueManager: JobQueueManager;
  private readonly _memoryCtx: MemoryToolContext;
  private _pendingRequestId: string | null = null;
  private _lastDeathMeta: { deathCause?: unknown; deathPos?: unknown; dimension?: unknown } | null = null;
  private _lastKnownDimension: string | null = null;
  private _lastPlainSayQuerySeq = 0;

  onDrop: (pkt?: UnknownRecord) => void;
  onContainerObserved: (pkt?: UnknownRecord) => void;
  onEquipmentChange: () => void;
  onServerInventory: (pkt?: UnknownRecord) => void;
  onChat: (msg: UnknownRecord) => void;
  onVitalTrapped: (evt?: UnknownRecord) => void;
  onReadiness: (e?: UnknownRecord) => void;
  onLifecycle: (e?: UnknownRecord) => void;
  onNoise: (evt?: UnknownRecord) => void;
  onFallWater: (report?: UnknownRecord) => void;
  onBodyTrace: (ev?: UnknownRecord) => void;
  onRunnerTrace: (ev?: Record<string, unknown>) => void;
  onReflex: (intents: UnknownRecord) => Promise<void>;

  constructor({
    body = new MineflayerAdapter(),
    runner = new ScriptRunner(),
    commandPolicy = new CommandPolicy(),
    owners = new OwnerRegistry(),
    profiles = ['local'],
    profileMeta = null,
    resolveProfileServices = null,
    reconnect = false,
    syncWaitMs = LIMITS.RUN_SCRIPT_SYNC_WAIT_MS,
    reflexAdmissionWaitMs = REFLEX_FAST_SETTLE_MS,
    bodyReservationMs = BODY_RESERVATION_MS,
    eventLog = new EventLog(),
    cleanupMs,
    metricsPath = null,
    metrics,
    tracePath = null,
    trace,
    desktopCompact = false,
    ownerAck = true,
    ownerAckCooldownMs = DEFAULT_OWNER_ACK_COOLDOWN_MS,
    ambientChat = true,
    ambientCooldownMs,
    ownerAwayThresholdMs,
    playbookOverrideDir,
    overrideDir,
    memoryDir = process.env.GEMINI_OVO_MEMORY_DIR ?? null,
    memoryStore = null,
  }: DaemonCoreOptions = {}) {
    this.body = body;
    this.runner = runner;
    this.commandPolicy = commandPolicy;
    this.owners = owners;
    this.profiles = profiles instanceof Map ? new Set(profiles.keys()) : new Set(profiles);
    this.profileMeta = profileMeta ?? (profiles instanceof Map ? profiles : null);
    this.resolveProfileServices = resolveProfileServices;
    this.events = eventLog;
    this.desktopCompact = Boolean(desktopCompact);
    this.playbookOverrideDir = playbookOverrideDir ?? overrideDir ?? process.env.GEMINI_OVO_PLAYBOOK_OVERRIDE_DIR ?? undefined;
    this.ownerAck = ownerAck !== false;
    this.ownerAckCooldownMs =
      Number.isFinite(ownerAckCooldownMs) && ownerAckCooldownMs >= 0 ? ownerAckCooldownMs : DEFAULT_OWNER_ACK_COOLDOWN_MS;
    this.reflexAdmissionWaitMs =
      Number.isFinite(reflexAdmissionWaitMs) && reflexAdmissionWaitMs >= 0
        ? Math.min(reflexAdmissionWaitMs, REFLEX_FAST_SETTLE_MS)
        : REFLEX_FAST_SETTLE_MS;
    this.bodyReservationMs =
      Number.isFinite(bodyReservationMs) && bodyReservationMs >= 0 ? bodyReservationMs : BODY_RESERVATION_MS;
    this._discardedDropIds = new Map();
    this._repliedQuerySeqs = new Set();
    this._chatReceivedAt = new Map();
    this.maxQueueDepth = LIMITS.RUN_SCRIPT_MAX_QUEUE_DEPTH;
    this.reconnectConfig = normalizeReconnectConfig(reconnect);
    this.syncWaitMs = Math.min(syncWaitMs, LIMITS.RUN_SCRIPT_SYNC_WAIT_MS);
    this.metrics = metrics ?? new MetricsTracker({ metricsPath });
    this.trace = trace ?? new FlightRecorder({ tracePath, getEpoch: () => this.epoch });

    this.execState = {
      jobs: new Map(),
      plans: new Map(),
      jobQueue: [],
      active: null,
      queuePaused: false,
      queuePauseReason: null,
      drainingQueue: false,
      maxQueueDepth: this.maxQueueDepth,
      handoverSince: null,
      lastQueueFinishMono: null,
      bodyReadiness: null,
      bodyReadinessReason: null,
      lastIssueReason: null,
      lastIssueAt: 0,
      combatTrack: null,
    };
    this.jobs = this.execState.jobs;
    this.plans = this.execState.plans;
    this.jobQueue = this.execState.jobQueue;

    const recordOverrideLoaded = (details: Array<{ name: string; path: string; sha256: string }>) => {
      if (!Array.isArray(details) || details.length === 0) return;
      this.trace.record({
        cat: 'queue',
        event: 'playbook_override_loaded',
        level: 'warn',
        ok: true,
        detail: {
          count: details.length,
          overrides: details.map((d) => ({ name: d.name, sha256: d.sha256 })),
        },
      });
    };
    if (this.runner && typeof this.runner === 'object' && 'onOverrideLoaded' in this.runner) {
      const prevOnOverride = typeof this.runner.onOverrideLoaded === 'function' ? this.runner.onOverrideLoaded : null;
      this.runner.onOverrideLoaded = (details: Array<{ name: string; path: string; sha256: string }>) => {
        recordOverrideLoaded(details);
        prevOnOverride?.(details);
      };
    }

    this.onRunnerTrace = (ev?: Record<string, unknown>) => {
      if (!ev || typeof ev !== 'object') return;
      const rawEvent =
        typeof ev.event === 'string' && ev.event.trim()
          ? ev.event.trim()
          : typeof ev.type === 'string' && ev.type.trim()
            ? ev.type.trim()
            : null;
      if (!rawEvent) return;
      const eventName = rawEvent.startsWith('runner.') ? rawEvent.slice('runner.'.length) : rawEvent;
      const cat = (typeof ev.cat === 'string' && ev.cat.trim() ? ev.cat.trim() : 'runner') as FlightTraceCategory;
      const activeJob = this.execState.active;
      let extraDetail: Record<string, unknown> | null = null;
      for (const [k, v] of Object.entries(ev)) {
        if (!RUNNER_TRACE_KNOWN_KEYS.has(k) && v !== undefined) {
          extraDetail ??= {};
          extraDetail[k] = v;
        }
      }
      const baseDetail =
        ev.detail && typeof ev.detail === 'object' && !Array.isArray(ev.detail)
          ? (ev.detail as Record<string, unknown>)
          : null;
      const detail = baseDetail && extraDetail ? { ...baseDetail, ...extraDetail } : (baseDetail ?? extraDetail);
      const level =
        ev.level === 'error' || ev.level === 'warn' || ev.level === 'info'
          ? ev.level
          : eventName === 'kill' || eventName === 'rss_evict' || eventName === 'idle_timeout'
            ? 'warn'
            : 'info';
      this.trace.record({
        cat,
        event: eventName,
        level,
        epoch: typeof ev.epoch === 'number' ? ev.epoch : undefined,
        job_id: typeof ev.job_id === 'string' ? ev.job_id : (activeJob?.id ?? null),
        plan_id: typeof ev.plan_id === 'string' ? ev.plan_id : (activeJob?.plan?.id ?? null),
        request_id:
          typeof ev.request_id === 'string'
            ? ev.request_id
            : (activeJob?.requestId ?? this.arbiter?.lease?.requestId ?? this._pendingRequestId ?? null),
        step_id: typeof ev.step_id === 'string' ? ev.step_id : (activeJob?.plan?.current ?? null),
        ms: typeof ev.ms === 'number' ? ev.ms : null,
        ok: typeof ev.ok === 'boolean' ? ev.ok : eventName === 'cold_fork' ? true : null,
        reason: typeof ev.reason === 'string' ? ev.reason : null,
        urgent: ev.urgent === true,
        detail,
      });
    };
    if (this.runner && typeof this.runner === 'object') {
      const prevOnTrace = typeof this.runner.onTrace === 'function' ? this.runner.onTrace : null;
      this.runner.onTrace = (ev: Record<string, unknown>) => {
        this.onRunnerTrace(ev);
        prevOnTrace?.(ev);
      };
      if (this.runner.engine && typeof this.runner.engine === 'object' && !this.runner.engine.onTrace) {
        this.runner.engine.onTrace = (ev: Record<string, unknown>) => {
          this.onRunnerTrace(ev);
        };
      }
    }

    this.recordPhase = (phase, ms) => this.metrics.recordPhaseTiming(phase, ms);
    this.recordBodyState = (state) => this.metrics.recordBodyState(state);
    this.arbiter = new ActionArbiter(body, {
      cleanupMs,
      onAvailable: () => {
        this._wakeAdmissionWaiters();
        queueMicrotask(() => this.reflexOrchestrator?.drainOrphanedQueuedReflex?.());
        queueMicrotask(() => this.ownerChat?.flushDeferredMoment?.());
      },
      onTrace: (ev) => this.trace.record(ev),
      resolveRequestId: (jobId) => this.execState.jobs.get(jobId)?.requestId ?? this._pendingRequestId ?? null,
    });
    this.stopLatch = new StopLatch();
    this.reflex = new ReflexScheduler(0, { stopLatch: this.stopLatch });
    const stack = this.reflex.stack;
    if (stack && 'isDropBackedOff' in stack && typeof stack.isDropBackedOff === 'function') {
      const isDropBackedOff = stack.isDropBackedOff.bind(stack);
      stack.isDropBackedOff = (scope) => {
        const suppressed = isDropBackedOff(scope);
        if (suppressed) this.metrics.recordBackoffSuppression({ reason: 'idle_pickup_backoff' });
        return suppressed;
      };
    }

    this.memoryStore = memoryStore ?? new MemoryStore({ dir: memoryDir });
    this.blueprintManager = new BlueprintManager({ baseDir: this.memoryStore.dir });
    this.knowledgeAdvisor = new KnowledgeAdvisor();
    this.instanceId = randomUUID();
    this.epoch = 0;
    this.state = C.OFFLINE;
    this.deliveredJobs = new Set();
    this.issuedSyncReceipts = new Map();
    this.ackedReceiptsBySource = new Map();
    this.ackedQueryWatermarkBySource = new Map();
    this.requests = new Map();
    this.trackers = new Map();
    this.controller = null;
    this.processedAfter = new Map();
    this._phaseWaiters = new Set();
    this._admissionWaiters = new Set();
    this._cleanupChain = Promise.resolve();
    this._reconnectTimer = null;
    this._reconnectAttempts = 0;
    this._closed = false;
    this._boundBody = null;

    this.ownerChat = new OwnerChatController({
      getBody: () => this.body,
      getCommandPolicy: () => this.commandPolicy,
      getEvents: () => this.events,
      getStopLatch: () => this.stopLatch,
      getArbiter: () => this.arbiter,
      getActiveJob: () => this.execState.active,
      getActiveMissionProgress: () => this.missionSupervisor?.getActiveMissionProgress?.() ?? null,
      getProfileMeta: () => (this.profile ? this._getProfileMeta(this.profile) : null),
      getState: () => this.state,
      getEpoch: () => this.epoch,
      isClosed: () => this._closed,
      isDisconnecting: () => Boolean(this.disconnecting),
      isReflexTransition: () => Boolean(this.reflexOrchestrator._reflexTransition),
      getLastIssue: () =>
        this.execState.lastIssueReason
          ? { reason: this.execState.lastIssueReason, at: this.execState.lastIssueAt }
          : null,
      getBaseAnchor: () =>
        this.reflex?.getAnchor?.('base') ?? (this.profile ? this._getProfileMeta(this.profile)?.baseAnchor ?? null : null),
      getMetrics: () => this.metrics,
      getMemoryStore: () => this.memoryStore,
      getWorldKey: () => this._activeWorldKey(),
      ownerAck: this.ownerAck,
      ownerAckCooldownMs: this.ownerAckCooldownMs,
      ambientChat,
      ...(ambientCooldownMs !== undefined ? { ambientCooldownMs } : {}),
      ...(ownerAwayThresholdMs !== undefined ? { ownerAwayThresholdMs } : {}),
    });

    this.projectManager = new ProjectManager({
      memoryStore: this.memoryStore,
      events: this.events,
      getStopLatch: () => this.stopLatch,
      getWorldKey: () => this._activeWorldKey(),
    });

    this.missionSupervisor = new MissionSupervisor({
      getRunner: () => this.runner,
      getBody: () => this.body,
      getMemoryStore: () => this.memoryStore,
      getBlueprintManager: () => this.blueprintManager,
      getWorldKey: () => this._activeWorldKey(),
      getPolicy: () => {
        const meta = this.profile ? this._getProfileMeta(this.profile) : null;
        const dim = safeBodyDimension(this.body);
        return {
          allowAutoDrop: meta?.allowAutoDrop !== undefined ? meta.allowAutoDrop : true,
          keepItems: Array.isArray(meta?.keepItems) ? [...meta.keepItems] : [],
          cheatShortcuts: Boolean(this.commandPolicy?.cheatShortcuts),
          allowDiamondCraft: meta?.allowDiamondCraft === true,
          allowDimensionTravel: meta?.allowDimensionTravel === true,
          ...this._profileHints(),
          ...(this.profile && { worldProfile: this.profile }),
          ...(dim && { dimension: dim }),
        };
      },
      getOverrideDir: () => this.playbookOverrideDir,
      onOverrideLoaded: recordOverrideLoaded,
    });

    this._memoryCtx = {
      getBody: () => this.body,
      getProfile: () => this.profile,
      getProfileMeta: (prof) => this._getProfileMeta(prof),
      getEpoch: () => this.epoch,
      getState: () => this.state,
      isClosed: () => this._closed,
      isDisconnecting: () => Boolean(this.disconnecting),
      getController: () => this.controller,
      processedAfter: this.processedAfter,
      repliedQuerySeqs: this._repliedQuerySeqs,
      events: this.events,
      memoryStore: this.memoryStore,
      projectManager: this.projectManager,
      syncProfileAnchorsAndPolicy: (prof) => this.reflexOrchestrator.syncProfileAnchorsAndPolicy(prof),
    };

    this.reflexOrchestrator = new ReflexOrchestrator({
      getBody: () => this.body,
      getProfile: () => this.profile,
      getProfileMeta: (prof) => this._getProfileMeta(prof),
      profileHints: (meta) => this._profileHints(meta),
      getEpoch: () => this.epoch,
      getState: () => this.state,
      getActiveJob: () => this.execState.active,
      isForegroundReserved: () => this._isForegroundReserved(),
      arbiter: this.arbiter,
      stopLatch: this.stopLatch,
      reflex: this.reflex,
      events: this.events,
      metrics: this.metrics,
      trace: this.trace,
      ownerChat: this.ownerChat,
      recordPhase: this.recordPhase,
      setHandoverSince: (value) => {
        this.execState.handoverSince = value;
      },
      setCombatTrack: (track) => {
        this.execState.combatTrack = track;
      },
      getCombatTrack: () => this.execState.combatTrack,
      finalizeCombatTrack: (track, resOrErr, opts) => this._finalizeCombatTrack(track, resOrErr, opts),
      adviseForEvent: (eventType, extra) => this._adviseForEvent(eventType, extra),
      wakeAdmissionWaiters: () => this._wakeAdmissionWaiters(),
      cancelJob: (job, opts) => this.jobQueueManager.cancel(job, opts),
      onReflexDispatch: (payload) => {
        void this.onReflex(payload);
      },
    });

    this.planRunner = new PlanRunner(this.execState, {
      getBody: () => this.body,
      getRunner: () => this.runner,
      getEpoch: () => this.epoch,
      getState: () => this.state,
      getPlaybookOverrideDir: () => this.playbookOverrideDir,
      arbiter: this.arbiter,
      events: this.events,
      metrics: this.metrics,
      memoryStore: this.memoryStore,
      missionSupervisor: this.missionSupervisor,
      activeWorldKey: (prof, explicit) => this._activeWorldKey(prof, explicit),
      recordPhase: this.recordPhase,
      startJob: (invocationOrCode, opts) => this.jobQueueManager.startJob(invocationOrCode, opts),
      removeQueuedAt: (idx, reason) => this.jobQueueManager.removeQueuedAt(idx, reason),
      emitQueueLowWater: (job, extra) => this.jobQueueManager.emitQueueLowWater(job, extra),
    });

    this.jobQueueManager = new JobQueueManager(this.execState, {
      getBody: () => this.body,
      getRunner: () => this.runner,
      getCommandPolicy: () => this.commandPolicy,
      getProfile: () => this.profile,
      getProfileMeta: (prof) => this._getProfileMeta(prof),
      profileHints: (meta) => this._profileHints(meta),
      getPlaybookOverrideDir: () => this.playbookOverrideDir,
      getInstanceId: () => this.instanceId,
      getEpoch: () => this.epoch,
      getState: () => this.state,
      isClosed: () => this._closed,
      isDisconnecting: () => Boolean(this.disconnecting),
      getBodyReservationMs: () => this.bodyReservationMs,
      isReflexTransition: () => Boolean(this.reflexOrchestrator._reflexTransition),
      arbiter: this.arbiter,
      stopLatch: this.stopLatch,
      events: this.events,
      metrics: this.metrics,
      trace: this.trace,
      ownerChat: this.ownerChat,
      projectManager: this.projectManager,
      missionSupervisor: this.missionSupervisor,
      ready: () => this.ready(),
      assertOwnerHaltAcked: (ackSeq) => this._assertOwnerHaltAcked(ackSeq),
      activeWorldKey: (prof, explicit) => this._activeWorldKey(prof, explicit),
      hasPendingOwnerDirective: (ackSeq) => this._hasPendingOwnerDirective(ackSeq),
      getLatestDrainAckSeq: () => this._getLatestDrainAckSeq(),
      syncLiveContainersToMemory: (wKey) => syncLiveContainersToMemory(this._memoryCtx, wKey),
      adviseForEvent: (eventType, extra) => this._adviseForEvent(eventType, extra),
      recordPhase: this.recordPhase,
      recordBodyState: this.recordBodyState,
      resumeAutonomy: () => this._resumeAutonomy(),
      cancelPendingOwnerAcks: (opts) => this._cancelPendingOwnerAcks(opts),
      clearWorkAndReturnIntent: (reason, opts) => this.reflexOrchestrator.clearWorkAndReturnIntent(reason, opts),
      setWorkAnchor: (pos, opts) => this.reflexOrchestrator.setWorkAnchor(pos, opts),
      rememberDiscardedDrops: (ids, item, count) => this._rememberDiscardedDrops(ids, item, count),
      finalizeCombatTrack: (track, resOrErr, opts) => this._finalizeCombatTrack(track, resOrErr, opts),
      tacticalFrame: () => this._tacticalFrame(),
      compactRuntimeSnapshot: () => this._compactRuntimeSnapshot(),
      pruneJobs: () => this._pruneJobs(),
      metricsSnapshot: (opts) => this.metricsSnapshot(opts),
      wakeAdmissionWaiters: () => this._wakeAdmissionWaiters(),
      bodyNeedsAdmissionWait: (opts) => this.reflexOrchestrator.bodyNeedsAdmissionWait(opts),
      waitReflexRecoveryStep: (maxMs, sig) => this._waitReflexRecoveryStep(maxMs, sig),
      resumePlan: (cmd) => this.planRunner.resumePlan(cmd),
      createPlanRecord: (inv, opts) => this.planRunner.createPlanRecord(inv as PlanInvocation, opts),
      publishPlan: (plan) => this.planRunner.publishPlan(plan),
      chargePlan: (plan, kind) => this.planRunner.chargePlan(plan, kind),
      runPlan: (job, dispatch, getTactical, checkScope) => this.planRunner.runPlan(job, dispatch, getTactical, checkScope),
    });

    this.onDrop = (pkt: UnknownRecord = {}) => {
      if (pkt.epoch !== undefined && pkt.epoch !== this.epoch) return;
      const discarded = this._discardedDropIds.has(pkt.entityId) || pkt.recollected === true;
      if (pkt.epoch === this.epoch && this.state === C.READY) this.ownerChat.handleDrop(pkt, { discarded });
      if (pkt.type === 'collect' && pkt.self !== false) {
        const count = typeof pkt.count === 'number' && Number.isFinite(pkt.count) && pkt.count > 0 ? pkt.count : 1;
        this.metrics.recordLootCollection({ dropCollected: count, dropEvents: 1 });
        if (discarded) {
          if (pkt.entityId != null) this._discardedDropIds.delete(pkt.entityId);
          this.metrics.recordRecollectedJunk({ count, events: 1 });
        }
      }
    };
    this.onContainerObserved = (pkt: UnknownRecord = {}) => {
      handleContainerObserved(this._memoryCtx, pkt);
    };
    this.onEquipmentChange = () => {
      const track = this.execState.combatTrack;
      if (!track) return;
      const curHand = safeHandItem(this.body);
      if (curHand !== track.lastHand) {
        track.lastHand = curHand;
        track.swaps += 1;
      }
    };
    this.onServerInventory = (pkt?: UnknownRecord) => {
      this.onEquipmentChange();
      if (pkt?.epoch === this.epoch && this.state === C.READY) {
        this.ownerChat.handleInventory();
        checkProjectWait(this._memoryCtx);
      }
    };
    this.onChat = (msg: UnknownRecord) => {
      if ((this.state !== C.READY && this.state !== C.SPAWNING) || this.disconnecting || this._closed || msg.epoch !== this.epoch) {
        return;
      }
      const role =
        typeof this.owners.getRole === 'function'
          ? this.owners.getRole(msg)
          : this.owners.isOwner?.(msg)
            ? 'owner'
            : 'stranger';
      const text = sanitizeInboundChatText(msg.text);
      const safeMsg = text === msg.text ? msg : { ...msg, text };
      if (role !== 'owner') {
        const social =
          this.state === C.READY
            ? this.ownerChat.handleSocialChat(safeMsg, { role, memoryStore: this.memoryStore, worldKey: this._activeWorldKey() })
            : null;
        const needsAttention = social?.attention === true;
        this.trace.record({
          cat: 'chat',
          event: 'inbound',
          ok: true,
          detail: { role, speaker: msg.name, decision: social?.decision ?? null, attention: needsAttention },
        });
        const chatEvent = this.events.append(
          'chat',
          {
            name: msg.name,
            text,
            role,
            untrusted: true,
            ...(msg.whisper ? { channel: 'whisper' } : {}),
            ...(needsAttention ? { attention: true } : {}),
            ...(social?.decision ? { social_decision: social.decision } : {}),
            ...(social?.commitmentRequest ? { commitment_request: social.commitmentRequest } : {}),
          },
          needsAttention
            ? { noise: false }
            : { noise: true, foldKey: JSON.stringify(['chat', msg.name, text]) },
        );
        if (needsAttention) this._rememberChatReceivedAt(chatEvent.seq, chatEvent.at);
        checkProjectWait(this._memoryCtx, { name: msg.name, text });
        return;
      }
      const order = classifyOwnerOrder(text);
      this.trace.record({
        cat: 'chat',
        event: order ? `owner_${order}` : 'owner_chat',
        level: order === 'stop' ? 'warn' : 'info',
        ok: true,
        detail: { speaker: msg.name, len: text.length },
      });
      if (order === 'stop') {
        const event = this.events.append('query', { name: msg.name, text, untrusted: true, local_acked: false, local_answered: false, owner_intent: order });
        this._rememberChatReceivedAt(event.seq, event.at);
        this._executeLocalOwnerHalt(event, safeMsg);
        return;
      }
      if (!order) {
        this.metrics.recordCompanionChat({
          kind: 'non_directive',
          duringJob: Boolean(this.execState.active && !this.execState.active.stopping && !this.execState.active.yieldRequested),
        });
      }
      this.ownerChat.handleOwnerOffer(safeMsg);
      const prep = this.ownerChat.prepareOwnerQuery(safeMsg, { epoch: asNumber(msg.epoch), isSpawning: this.state === C.SPAWNING, order });
      const event = this.events.append('query', {
        name: msg.name,
        text,
        untrusted: true,
        ...(order ? { owner_intent: order } : {}),
        local_acked: false,
        local_answered: false,
      });
      this._rememberChatReceivedAt(event.seq, event.at);
      this.ownerChat.afterQueryAppended(event, safeMsg, prep);
      if (!order) checkProjectWait(this._memoryCtx, { name: msg.name, text });
      if (order === 'directive') {
        this._wakeAdmissionWaiters();
        if (this.execState.jobQueue.length > 0 && !this.execState.queuePaused) {
          this.jobQueueManager.pauseQueue('owner_query_yield', { querySeq: event?.seq ?? null });
        }
        if (this.execState.active) {
          this.jobQueueManager.requestOwnerSoftYield(this.execState.active, event, { name: asString(safeMsg.name) ?? null });
        }
      }
    };
    this.onVitalTrapped = (evt: UnknownRecord = {}) => {
      if (evt.epoch !== this.epoch || this.state !== C.READY || this.disconnecting || this._closed) return;
      this.events.append(
        'vital_trapped',
        {
          hazard: evt.hazard ?? 'drowning',
          ...(evt.oxygen != null ? { oxygen: evt.oxygen } : {}),
          ...(isValidPoint(evt.pos) ? { pos: { x: evt.pos.x, y: evt.pos.y, z: evt.pos.z } } : {}),
        },
        { noise: false },
      );
    };
    this.onReadiness = (e: UnknownRecord = {}) => {
      const { epoch } = e;
      if (epoch !== undefined && epoch !== this.epoch) return;
      if (this.state !== C.READY || this.disconnecting || this._closed) return;
      const raw = String(e.state ?? e.readiness ?? '').trim();
      if (!raw) return;
      const next =
        raw === 'ready/recovering' || raw === 'recovering'
          ? 'ready/recovering'
          : raw === 'ready/available' || raw === 'available'
            ? 'ready/available'
            : null;
      if (!next) return;
      const reason = typeof e.reason === 'string' && e.reason.trim() ? e.reason.trim() : null;
      const changed = this.execState.bodyReadiness !== next || this.execState.bodyReadinessReason !== reason;
      this.execState.bodyReadiness = next;
      this.execState.bodyReadinessReason = reason;
      if (changed) {
        this.events.append(
          'readiness',
          { state: next, connectionEpoch: this.epoch, ...(reason ? { reason } : {}) },
          { noise: true, foldKey: JSON.stringify(['readiness', next, reason]) },
        );
      }
      if (next === 'ready/available') this._wakeAdmissionWaiters();
    };
    this.onLifecycle = (e: UnknownRecord = {}) => {
      const epoch = e.epoch;
      const type = asString(e.type) ?? '';
      if (epoch !== this.epoch || this.state === C.OFFLINE || this.disconnecting) return;
      if (type === 'readiness') {
        this.onReadiness(e);
        return;
      }
      if (['end', 'error', 'kicked'].includes(type)) {
        this.trace.record({
          cat: 'conn',
          event: type,
          level: type === 'error' ? 'error' : 'warn',
          ok: false,
          reason: typeof e.reason === 'string' ? e.reason : type,
          urgent: true,
        });
        if (this._canTransientReconnect(type, e)) {
          this._scheduleTransientReconnect();
          return;
        }
        this.disconnect().catch(() => {});
        return;
      }
      if (['death', 'respawn', 'dimension'].includes(type)) {
        // #112: Capture death cause & coordinates BEFORE bumpEpoch clears combatTrack and session state.
        const reflexActive = asRecord(asRecord(this.reflex)?.active);
        const lastDeathHint = asRecord(e.lastDeathHint);
        const deathCause =
          type === 'death'
            ? (e.deathCause ??
              e.cause ??
              reflexActive?.hazard ??
              reflexActive?.ruleId ??
              this.execState.lastIssueReason ??
              null)
            : null;
        const deathPos = type === 'death' ? (e.deathPos ?? lastDeathHint?.pos ?? safeBodyPos(this.body) ?? null) : null;
        const deathDimension =
          type === 'death' ? (e.deathDimension ?? lastDeathHint?.dimension ?? safeBodyDimension(this.body) ?? null) : null;
        this.trace.record({
          cat: 'conn',
          event: type,
          level: type === 'death' ? 'error' : 'info',
          ok: type !== 'death',
          urgent: type === 'death',
          detail:
            e.dimension || deathCause || deathPos
              ? {
                  ...(e.dimension ? { dimension: e.dimension } : {}),
                  ...(deathCause ? { deathCause } : {}),
                  ...(deathPos ? { deathPos } : {}),
                  ...(deathDimension ? { deathDimension } : {}),
                }
              : null,
        });
        this.stopLatch.onLifecycle(type);
        this.jobQueueManager.clearJobQueue(type);
        this.reflexOrchestrator.clearWorkAndReturnIntent(type);
        // #113: Mark active pipeline cancelled on death/dimension so it transitions to CANCELLED and releases cleanly.
        if ((type === 'death' || type === 'dimension') && this.execState.active?.plan) {
          this.execState.active.planCancelled = true;
        }
        this.projectManager?.updateTurnState?.({
          worldKey: this._activeWorldKey(),
          phase: type === 'death' ? 'needs_decision' : 'idle',
          trigger: type,
          queueLen: 0,
          queuePaused: false,
          activeJobId: null,
        });
        this.bumpEpoch(type);
        this.setPhase(C.SPAWNING);
        if (type === 'dimension' && e.dimension) this.reflexOrchestrator.syncDimension(e.dimension);
        const enrichedEvent =
          type === 'death'
            ? {
                ...e,
                ...(deathCause ? { deathCause } : {}),
                ...(deathPos ? { deathPos } : {}),
                ...(deathDimension ? { deathDimension } : {}),
              }
            : e;
        const deathAdvisories = type === 'death' ? this._adviseForEvent('death', { result: enrichedEvent }) : undefined;
        this.events.append(
          type,
          {
            connectionEpoch: this.epoch,
            ...(e.dimension ? { dimension: e.dimension } : {}),
            ...(deathCause ? { deathCause } : {}),
            ...(deathPos ? { deathPos } : {}),
            ...(deathDimension ? { deathDimension } : {}),
            ...(deathAdvisories ? { advisories: deathAdvisories } : {}),
          },
          { noise: false },
        );
        const next = this.epoch;
        const activeJob = this.execState.active;
        const lease = this.arbiter.lease;
        const paused = this.arbiter.pausedLease;
        if (lease && !lease.signal.aborted) lease.controller.abort();
        if (paused && paused !== lease && !paused.signal.aborted) paused.controller.abort();
        const cleanup = this._cleanupChain
          .catch(() => {})
          .then(async () => {
            await Promise.all([
              activeJob && !activeJob.receipt && Promise.resolve(this.jobQueueManager.cancel(activeJob, { reason: REVOKE_REASONS.STALE })).catch(() => {}),
              lease && this.arbiter.revoke(lease, { reason: REVOKE_REASONS.STALE }),
              paused && paused !== lease && this.arbiter.revoke(paused, { reason: REVOKE_REASONS.STALE }),
            ]);
          });
        this._cleanupChain = cleanup.catch(() => {});
        if (type === 'death') {
          this._lastDeathMeta = { deathCause, deathPos, dimension: deathDimension };
          cleanup.catch(() => {});
          return;
        }
        const prevDimForEnter = this._lastKnownDimension;
        Promise.all([cleanup, Promise.resolve().then(() => this.body.waitForSpawn?.(next))])
          .then(() => {
            if (this.epoch !== next || this.state !== C.SPAWNING) return;
            if (this.arbiter.dirty) return this.disconnect();
            this.setPhase(C.READY);
            if (type === 'respawn' && this._lastDeathMeta) {
              const meta = this._lastDeathMeta;
              this._lastDeathMeta = null;
              this.ownerChat?.handleRespawnAfterDeath?.(meta);
            }
            if (type === 'dimension') {
              const snap = (() => {
                try {
                  return this.body.snapshot?.() ?? null;
                } catch {
                  return null;
                }
              })();
              const curDim = safeBodyDimension(this.body) ?? asString(e.dimension);
              if (curDim) {
                this.ownerChat?.handleDimensionEnter?.({
                  dimension: curDim,
                  prevDimension: prevDimForEnter,
                  pos: snap?.pos,
                });
              }
              const tac = this._tacticalFrame();
              const dimAdvisories = this._adviseForEvent('dimension', { snapshot: snap, tactical: tac });
              if (dimAdvisories?.length) {
                this.projectManager?.emitDecisionNeeded?.({
                  worldKey: this._activeWorldKey(),
                  trigger: 'dimension',
                  advisories: dimAdvisories,
                  hasPendingOwnerDirective: this._hasPendingOwnerDirective(),
                  queueLen: this.execState.jobQueue.length,
                  queuePaused: this.execState.queuePaused,
                  forceEdge: true,
                });
              }
            }
          })
          .catch(() => {
            if (this.epoch === next) this.disconnect().catch(() => {});
          });
      }
    };
    this.onNoise = (evt: UnknownRecord = {}) => {
      const epoch = evt.epoch;
      const type = asString(evt.type) ?? 'environment';
      const text = evt.text;
      if (epoch === this.epoch && this.state === C.READY) {
        this.events.append(type, { text }, { noise: true, foldKey: type });
        this.ownerChat.handleEnvironment(evt);
        checkProjectWait(this._memoryCtx);
      }
    };
    this.onFallWater = (report: UnknownRecord = {}) => {
      const isUnknown = report?.effects === FX.UNKNOWN;
      const isFailed = report?.ok === false || report?.status === 'failed' || report?.status === 'blocked';
      if (!isUnknown && !isFailed) return;
      this.trace.record({
        cat: 'reflex',
        event: 'fallWater',
        level: isUnknown ? 'error' : 'warn',
        ok: false,
        reason: typeof report?.reason === 'string' ? report.reason : isUnknown ? 'unknown_effects' : 'fall_water_failed',
        urgent: isUnknown,
        detail: report,
      });
    };
    this.onBodyTrace = (ev: UnknownRecord = {}) => {
      if (!ev || typeof ev.event !== 'string') return;
      const activeJob = this.execState.active;
      const activeLease = this.arbiter.lease;
      const level = ev.level === 'error' || ev.level === 'warn' || ev.level === 'info' ? ev.level : 'info';
      this.trace.record({
        cat: (asString(ev.cat) ?? 'reflex') as FlightTraceCategory,
        event: ev.event,
        level,
        epoch: typeof ev.epoch === 'number' ? ev.epoch : undefined,
        job_id: asString(ev.job_id) ?? activeLease?.jobId ?? activeJob?.id ?? null,
        plan_id: asString(ev.plan_id) ?? activeJob?.plan?.id ?? null,
        request_id: asString(ev.request_id) ?? activeLease?.requestId ?? activeJob?.requestId ?? null,
        step_id: asString(ev.step_id) ?? activeJob?.plan?.current ?? null,
        ms: typeof ev.ms === 'number' ? ev.ms : null,
        ok: typeof ev.ok === 'boolean' ? ev.ok : null,
        reason: typeof ev.reason === 'string' ? ev.reason : null,
        urgent: ev.urgent === true,
        detail: asRecord(ev.detail) ?? null,
      });
    };
    this.onReflex = (intents: UnknownRecord) =>
      this.reflexOrchestrator.runReflex(intents).catch((err: unknown) => {
        if (intents?.epoch === this.epoch) {
          const parsed = this.reflexOrchestrator.parseReflexProposal(intents);
          const target = parsed?.target ?? parsed?.args?.target ?? parsed?.targetId;
          this.events.append('reflex', {
            ...(parsed?.id ? { action: parsed.id } : {}),
            ...(parsed?.tier != null ? { tier: parsed.tier } : {}),
            ...(parsed?.hazard ? { hazard: parsed.hazard } : {}),
            ...(target != null ? { target } : {}),
            outcome: 'error',
            error: normalizeError(err),
          });
        }
      });
    this._bindBody(body);
  }

  // Shared execution state & reflex state accessors (preserved for existing unit/integration tests)
  get active(): JobRecord | null { return this.execState.active; }
  set active(value: JobRecord | null) { this.execState.active = value; }
  get queuePaused(): boolean { return this.execState.queuePaused; }
  set queuePaused(value: boolean) { this.execState.queuePaused = value; }
  get queuePauseReason(): string | null { return this.execState.queuePauseReason; }
  set queuePauseReason(value: string | null) { this.execState.queuePauseReason = value; }
  get handoverSince(): number | null { return this.execState.handoverSince; }
  set handoverSince(value: number | null) { this.execState.handoverSince = value; }
  get _activeReflex() { return this.reflexOrchestrator._activeReflex; }
  set _activeReflex(value) { this.reflexOrchestrator._activeReflex = value; }
  get _queuedReflex() { return this.reflexOrchestrator._queuedReflex; }
  set _queuedReflex(value) { this.reflexOrchestrator._queuedReflex = value; }
  get _reflexTransition() { return this.reflexOrchestrator._reflexTransition; }
  set _reflexTransition(value) { this.reflexOrchestrator._reflexTransition = value; }
  get _bodyReadiness(): string | null { return this.execState.bodyReadiness; }
  set _bodyReadiness(value: string | null) { this.execState.bodyReadiness = value; }
  get _bodyReadinessReason(): string | null { return this.execState.bodyReadinessReason; }
  set _bodyReadinessReason(value: string | null) { this.execState.bodyReadinessReason = value; }
  get _lastIssueReason(): string | null { return this.execState.lastIssueReason; }
  set _lastIssueReason(value: string | null) { this.execState.lastIssueReason = value; }
  get _lastIssueAt(): number { return this.execState.lastIssueAt; }
  set _lastIssueAt(value: number) { this.execState.lastIssueAt = value; }
  get _combatTrack() { return this.execState.combatTrack; }
  set _combatTrack(value) { this.execState.combatTrack = value; }

  // Thin forwarding methods to composed sub-controllers for callers and unit tests
  runReflex(payload?: UnknownRecord) { return this.reflexOrchestrator.runReflex(payload); }
  _syncProfileAnchorsAndPolicy(profile: string) { return this.reflexOrchestrator.syncProfileAnchorsAndPolicy(profile); }
  _parseReflexProposal(payload: unknown) { return this.reflexOrchestrator.parseReflexProposal(payload); }
  _resampleThreatResponse(intent: ReflexIntent) { return this.reflexOrchestrator.resampleThreatResponse(intent); }
  _activeWorldKey(profile: unknown = this.profile, explicit: string | null = null): string {
    return activeWorldKey(this._memoryCtx, profile, explicit);
  }
  _hasPendingOwnerDirective(clientAckSeq = 0): boolean {
    return hasPendingOwnerDirective(this._memoryCtx, clientAckSeq);
  }
  _observePlaybookAnchor(plan: PlanRecord, playbook: string, ret: unknown) {
    return this.planRunner.observePlaybookAnchor(plan, playbook, ret);
  }
  startJob(invocationOrCode: UnknownRecord | string, opts?: UnknownRecord) {
    return this.jobQueueManager.startJob(invocationOrCode, opts);
  }
  cancel(job: JobRecord, opts?: { preserveOverlay?: boolean; reason?: string }) {
    return this.jobQueueManager.cancel(job, opts);
  }
  _requestOwnerSoftYield(job: JobRecord | null | undefined, event: DaemonEventRecord | UnknownRecord | null | undefined, msg?: { name?: string | null }) {
    return this.jobQueueManager.requestOwnerSoftYield(job, event, msg);
  }

  _rememberDiscardedDrops(ids: unknown, item?: unknown, count?: unknown): void {
    if (!Array.isArray(ids) || !ids.length) return;
    for (const rawId of ids) {
      if (rawId === undefined || rawId === null) continue;
      this._discardedDropIds.set(rawId, { item: item ?? null, count: count ?? 1, epoch: this.epoch });
      if (this._discardedDropIds.size > 256) {
        this._discardedDropIds.delete(this._discardedDropIds.keys().next().value);
      }
    }
  }

  _isForegroundReserved(): boolean {
    return Boolean(
      this.execState.active ||
        (this.arbiter.lease && this.arbiter.lease.tier === AUTONOMY_TIERS.COGNITIVE_TASK && this.arbiter.lease.jobId !== 'reflex') ||
        (this.arbiter.pausedLease && this.arbiter.pausedLease.tier === AUTONOMY_TIERS.COGNITIVE_TASK && this.arbiter.pausedLease.jobId !== 'reflex') ||
        this.reflexOrchestrator._reflexTransition?.source === 'run_script',
    );
  }

  _bindBodyAutonomy(body: DaemonBodyPortLike = this.body): void {
    body?.bindAutonomyStack?.(this.reflex.stack, this.stopLatch, {
      arbiter: this.arbiter,
      isForegroundActive: () => this._isForegroundReserved(),
    });
  }

  _cancelPendingOwnerAcks(opts: UnknownRecord = {}): void {
    this.ownerChat?.cancelPendingAcks?.(opts);
  }

  _rememberRepliedQuery(seq: number): void {
    if (!Number.isSafeInteger(seq) || seq < 1) return;
    this._repliedQuerySeqs.delete(seq);
    this._repliedQuerySeqs.add(seq);
    while (this._repliedQuerySeqs.size > MAX_REPLIED_QUERY_SEQS) {
      this._repliedQuerySeqs.delete(this._repliedQuerySeqs.values().next().value!);
    }
  }

  _rememberChatReceivedAt(seq: number, at: number): void {
    if (!Number.isSafeInteger(seq) || seq < 1 || !Number.isFinite(at)) return;
    this._chatReceivedAt.delete(seq);
    this._chatReceivedAt.set(seq, at);
    while (this._chatReceivedAt.size > MAX_REPLIED_QUERY_SEQS) {
      this._chatReceivedAt.delete(this._chatReceivedAt.keys().next().value!);
    }
  }

  _resumeAutonomy(): void {
    this.stopLatch.resumeAutonomy?.();
    if (typeof this.body?.resumeAutonomy === 'function') {
      this.body.resumeAutonomy();
    } else {
      this.body?.driver?.stopLatch?.resumeAutonomy?.();
    }
  }

  _syncStopLatch(method: 'stop' | 'cancelTask' | null, now = Date.now(), meta?: UnknownRecord): number {
    const gen = method === 'stop'
      ? this.stopLatch.stop(now, meta)
      : method === 'cancelTask'
        ? this.stopLatch.cancelTask(now)
        : this.stopLatch.stopGeneration;
    this.body?.setStopGeneration?.(gen, now);
    return gen;
  }

  _wakeAdmissionWaiters(): void {
    for (const wake of [...this._admissionWaiters]) wake();
  }

  _executeLocalOwnerHalt(event: DaemonEventRecord | UnknownRecord | null | undefined, msg: UnknownRecord = {}): number {
    const now = Date.now();
    const querySeq = asNumber(event?.seq) ?? null;
    const gen = this._syncStopLatch('stop', now, { origin: 'owner_chat', querySeq });
    this.jobQueueManager.clearJobQueue('owner_halt');
    for (const plan of this.execState.plans.values()) this.planRunner.cancelPlan(plan);
    this.projectManager?.updateTurnState?.({
      worldKey: this._activeWorldKey(),
      phase: 'idle',
      trigger: 'owner_halt',
      queueLen: 0,
      queuePaused: false,
      activeJobId: null,
    });
    this.execState.handoverSince = null;
    this.recordBodyState('stopped');
    this.reflexOrchestrator.clearWorkAndReturnIntent('owner_halt');
    this._cancelPendingOwnerAcks({ clearAll: true });
    this._wakeAdmissionWaiters();

    const activeLease = this.arbiter.lease;
    const pausedLease = this.arbiter.pausedLease;
    if (this.execState.active) {
      this.jobQueueManager.cancel(this.execState.active, { reason: REVOKE_REASONS.STOPPED }).catch(() => {});
    }
    if (activeLease && activeLease !== this.execState.active?.lease) {
      this.arbiter.revoke(activeLease, { reason: REVOKE_REASONS.STOPPED }).catch(() => {});
    }
    if (pausedLease && pausedLease !== activeLease && pausedLease !== this.execState.active?.lease) {
      this.arbiter.revoke(pausedLease, { reason: REVOKE_REASONS.STOPPED }).catch(() => {});
    }
    if (!this.execState.active && !activeLease && !pausedLease && this.state === C.READY && !this.arbiter.dirty) {
      Promise.resolve()
        .then(() => this.body?.stopControls?.())
        .catch(() => {});
    }

    this.events.append(
      'owner_halt',
      {
        ...(querySeq != null ? { query_seq: querySeq } : {}),
        name: msg?.name ?? event?.name ?? null,
        text: event?.text ?? String(msg?.text ?? ''),
        stop_generation: gen,
      },
      { noise: false },
    );
    return gen;
  }

  _unbindBody(): void {
    if (!this._boundBody) return;
    this._boundBody.off?.('chat', this.onChat as (...args: unknown[]) => void);
    this._boundBody.off?.('lifecycle', this.onLifecycle as (...args: unknown[]) => void);
    this._boundBody.off?.('readiness', this.onReadiness as (...args: unknown[]) => void);
    this._boundBody.off?.('environment', this.onNoise as (...args: unknown[]) => void);
    this._boundBody.off?.('reflex', this.onReflex as (...args: unknown[]) => void);
    this._boundBody.off?.('vital_trapped', this.onVitalTrapped as (...args: unknown[]) => void);
    this._boundBody.off?.('drop', this.onDrop as (...args: unknown[]) => void);
    this._boundBody.off?.('container_observed', this.onContainerObserved as (...args: unknown[]) => void);
    this._boundBody.off?.('serverInventory', this.onServerInventory as (...args: unknown[]) => void);
    this._boundBody.off?.('serverEquipment', this.onEquipmentChange);
    this._boundBody.off?.('fallWater', this.onFallWater as (...args: unknown[]) => void);
    this._boundBody.off?.('trace', this.onBodyTrace as (...args: unknown[]) => void);
    this._boundBody.setFallWaterLeaseHandler?.(null);
    this._boundBody = null;
  }

  _bindBody(body: DaemonBodyPortLike | null | undefined): void {
    if (!body || this._boundBody === body) return;
    this._unbindBody();
    this._boundBody = body;
    this.body = body;
    this.arbiter.body = body;
    const handler = {
      requestPreempt: (ctx: Record<string, unknown> = {}) => {
        if (this.body !== body || this.stopLatch.halted || this.arbiter.dirty) return false;
        if (ctx.epoch !== undefined && ctx.epoch !== this.epoch) return false;
        const lease = this.arbiter.lease;
        if (!lease || lease.nonPreemptible || lease.signal.aborted) return false;
        if (!this.arbiter.canPreempt(AUTONOMY_TIERS.VITAL_ESCAPE)) return false;
        if (this.execState.active && this.execState.active.lease === lease) {
          this.jobQueueManager.cancel(this.execState.active, { reason: REVOKE_REASONS.PREEMPTED }).catch(() => {});
        } else {
          this.arbiter.revoke(lease, { reason: REVOKE_REASONS.PREEMPTED }).catch(() => {});
        }
        return true;
      },
      tryAcquire: ({ epoch, stopGeneration, tier, isBodyAllowed, emitReport }: {
        epoch?: number;
        stopGeneration?: number;
        tier: number;
        isBodyAllowed: () => boolean;
        emitReport: (report: Record<string, unknown>) => void;
      }) => {
        const allowed = () =>
          this.body === body &&
          this.arbiter.body === body &&
          isBodyAllowed() &&
          !this.stopLatch.halted &&
          this.stopLatch.stopGeneration === stopGeneration &&
          !this.arbiter.dirty;
        if (
          !allowed() ||
          this.arbiter.lease ||
          this.arbiter.revoking ||
          (this.arbiter.pausedLease && !this.arbiter.canPreempt(tier))
        ) {
          return null;
        }
        const lease = this.arbiter.acquire('fall-water', epoch!, tier, { nonPreemptible: true, action: 'fall-water' });
        let released = false;
        return {
          signal: lease.signal,
          guard: () => {
            lease.guard();
            if (!allowed()) throw new ContractError(E.INTERRUPTED, 'Fall-water authority changed.');
          },
          release: (report?: Record<string, unknown> | null) => {
            if (released) return;
            released = true;
            if (report?.effects === FX.UNKNOWN && this.arbiter.body === body) {
              const lc = report.leftoverCell as { x?: unknown; y?: unknown; z?: unknown } | null | undefined;
              const reason = typeof report.reason === 'string' ? report.reason : '';
              const worldCellOnlyReason =
                reason === 'cleanup_veto' ||
                reason === 'landing_timeout' ||
                reason === 'source_not_visible' ||
                reason === 'source_replaced' ||
                reason === 'drainage_unverified';
              const isWorldCellOnly = Boolean(
                worldCellOnlyReason &&
                report.pourConfirmed === true &&
                lc && typeof lc.x === 'number' && Number.isFinite(lc.x) &&
                typeof lc.y === 'number' && Number.isFinite(lc.y) &&
                typeof lc.z === 'number' && Number.isFinite(lc.z),
              );
              if (!isWorldCellOnly) {
                this.arbiter.markDirty('fall_water_unknown');
              }
            }
            this.arbiter.release(lease);
            if (report) emitReport(report);
            this.reflexOrchestrator.resumePausedLeaseIfIdle();
          },
        };
      },
    };
    if (typeof this.body?.setFallWaterLeaseHandler === 'function') {
      this.body.setFallWaterLeaseHandler(handler);
    } else {
      this.body?.bindFallWaterArbiter?.(this.arbiter, this.stopLatch, {
        onPreempt: handler.requestPreempt,
        onRelease: () => this.reflexOrchestrator.resumePausedLeaseIfIdle(),
        onDirty: () => this.arbiter.markDirty('fall_water_unknown'),
      });
    }
    this._bindBodyAutonomy(this.body);
    body.on?.('chat', this.onChat as (...args: unknown[]) => void);
    body.on?.('lifecycle', this.onLifecycle as (...args: unknown[]) => void);
    body.on?.('readiness', this.onReadiness as (...args: unknown[]) => void);
    body.on?.('environment', this.onNoise as (...args: unknown[]) => void);
    body.on?.('reflex', this.onReflex as (...args: unknown[]) => void);
    body.on?.('vital_trapped', this.onVitalTrapped as (...args: unknown[]) => void);
    body.on?.('drop', this.onDrop as (...args: unknown[]) => void);
    body.on?.('container_observed', this.onContainerObserved as (...args: unknown[]) => void);
    body.on?.('serverInventory', this.onServerInventory as (...args: unknown[]) => void);
    body.on?.('serverEquipment', this.onEquipmentChange);
    body.on?.('fallWater', this.onFallWater as (...args: unknown[]) => void);
    body.on?.('trace', this.onBodyTrace as (...args: unknown[]) => void);
  }

  _applyProfileServices(profile: string): void {
    if (!this.resolveProfileServices) return;
    const services = this.resolveProfileServices(profile);
    if (!services || typeof services !== 'object') return;
    if (services.owners) this.owners = services.owners;
    if (services.commandPolicy) this.commandPolicy = services.commandPolicy;
    if (services.body) {
      this._bindBody(services.body);
    } else {
      if (services.blockPolicy && this.body) this.body.blockPolicy = services.blockPolicy;
      if (services.createDriver && this.body) this.body.createDriver = services.createDriver;
    }
  }

  _wakePhaseWaiters(): void {
    for (const wake of [...this._phaseWaiters]) wake();
    this._wakeAdmissionWaiters();
  }

  _waitForSpawnLifecycle(): Promise<void> {
    if (this.state === C.READY || this.state === C.OFFLINE || this.disconnecting) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const check = () => {
        if (this.state === C.READY || this.state === C.OFFLINE || this.disconnecting) {
          this._phaseWaiters.delete(check);
          resolve();
        }
      };
      this._phaseWaiters.add(check);
    });
  }

  _clearReconnectTimer(): void {
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
  }

  _canTransientReconnect(type: string, event: UnknownRecord | null | undefined): boolean {
    if (!this.reconnectConfig || this._closed || this.connecting || !this.profile) return false;
    if (type === 'kicked') return false;
    const reasonText = event?.reason instanceof Error ? event.reason.message : String(event?.reason ?? '');
    if (reasonText && PERMANENT_DISCONNECT_RE.test(reasonText)) return false;
    return this._reconnectAttempts < this.reconnectConfig.maxAttempts;
  }

  _scheduleTransientReconnect(): void {
    const attempt = ++this._reconnectAttempts;
    const profile = this.profile;
    const delayMs = Math.min(this.reconnectConfig!.maxDelayMs, this.reconnectConfig!.baseDelayMs * 2 ** (attempt - 1));
    this.disconnect({ preserveReconnect: true })
      .then(() => {
        if (this._closed || this.disconnecting || this.state !== C.OFFLINE || this.connecting) return;
        this._clearReconnectTimer();
        this._reconnectTimer = setTimeout(() => {
          this._reconnectTimer = null;
          if (this._closed || this.disconnecting || this.state !== C.OFFLINE || this.connecting) return;
          Promise.resolve(this.connect(profile!, { fromReconnect: true })).catch(() => {
            if (
              !this._closed &&
              !this.disconnecting &&
              this.state === C.OFFLINE &&
              this._reconnectAttempts < this.reconnectConfig!.maxAttempts
            ) {
              this._scheduleTransientReconnect();
            } else if (!this.disconnecting && this.state === C.OFFLINE) {
              this.controller = null;
            }
          });
        }, delayMs);
        this._reconnectTimer.unref?.();
      })
      .catch(() => {});
  }

  _getProfileMeta(profile: string | null | undefined): ProfileMetaLike | null {
    if (!this.profileMeta) return null;
    if (this.profileMeta instanceof Map) return profile ? (this.profileMeta.get(profile) ?? null) : null;
    const metaObj = asRecord(this.profileMeta);
    if (metaObj) {
      if (profile && Object.hasOwn(metaObj, profile)) {
        const entry = asRecord(metaObj[profile]);
        if (entry) return entry as ProfileMetaLike;
      }
      if (
        ('autoDefend' in metaObj ||
          'name' in metaObj ||
          'baseAnchor' in metaObj ||
          'home' in metaObj ||
          'defensiveEditAllowance' in metaObj ||
          'allowAutoDrop' in metaObj ||
          'keepItems' in metaObj) &&
        (!metaObj.name || metaObj.name === profile)
      ) {
        return metaObj as ProfileMetaLike;
      }
    }
    return null;
  }

  _profileHints(meta: ProfileMetaLike | null = this._getProfileMeta(this.profile)): UnknownRecord {
    const dim = safeBodyDimension(this.body);
    const memHome =
      !meta?.home && this.profile
        ? this.memoryStore?.getHome(this._activeWorldKey(this.profile), { dimension: dim })
        : null;
    const resolvedHome = meta?.home
      ? { dimension: 'overworld', ...meta.home }
      : memHome
        ? { x: memHome.x, y: memHome.y, z: memHome.z, dimension: memHome.dimension ?? 'overworld' }
        : null;
    return {
      home: resolvedHome,
      ...(!resolvedHome && meta?.baseAnchor ? { baseAnchor: { dimension: 'overworld', ...meta.baseAnchor } } : {}),
      defensiveEditAllowance: meta?.defensiveEditAllowance ?? DEFAULT_DEFENSIVE_EDIT_ALLOWANCE,
    };
  }

  setPhase(state: string): void {
    this.state = state;
    if (state === C.READY) {
      const liveReadiness = this.body?.readinessState?.();
      this.execState.bodyReadiness =
        liveReadiness === 'ready/recovering' || liveReadiness === 'recovering'
          ? 'ready/recovering'
          : 'ready/available';
    } else {
      this.execState.bodyReadiness = null;
    }
    this.execState.bodyReadinessReason = null;
    this.events.append('connection', { state, connectionEpoch: this.epoch });
    if (state === C.READY) {
      this._reconnectAttempts = 0;
      const dim = safeBodyDimension(this.body);
      if (dim) {
        this._lastKnownDimension = dim;
        this.reflexOrchestrator.syncDimension(dim);
      }
      this.recordBodyState(this.stopLatch.halted ? 'stopped' : 'no_intent');
      this.ownerChat?.flushDeferredSpawnAcks?.();
      try {
        this.ownerChat.handleInventory();
        this.ownerChat.observeCurrentBiome();
      } catch {} // Optional facts never delay spawn.
    }
    if (state === C.READY || state === C.OFFLINE) this._wakePhaseWaiters();
  }

  readinessState(): string {
    if (this.state !== C.READY) return this.state;
    return this.execState.bodyReadiness === 'ready/recovering' ? 'ready/recovering' : 'ready/available';
  }

  _adviseForEvent(eventType: string, extra: UnknownRecord = {}) {
    if (!this.knowledgeAdvisor || !eventType) return undefined;
    try {
      const profile = this.profile ?? 'local';
      const snapshot =
        extra.snapshot !== undefined
          ? extra.snapshot
          : this.state === C.READY
            ? (() => {
                try {
                  return this.body.snapshot?.() ?? null;
                } catch {
                  return null;
                }
              })()
            : null;
      const tactical = extra.tactical !== undefined ? extra.tactical : this._tacticalFrame();
      const characterMemory = this.memoryStore?.getCharacterSync?.(profile) ?? null;
      return this.knowledgeAdvisor.advise({
        ...extra,
        eventType,
        snapshot,
        tactical,
        characterMemory,
        epoch: this.epoch,
        onHit: (ids, meta) => {
          for (const id of ids) {
            this.memoryStore?.recordHabitHit?.(profile, id, meta);
          }
        },
      });
    } catch {
      return undefined;
    }
  }

  bumpEpoch(lifecycleEvent?: string): void {
    this.ownerChat?.resetForEpoch?.();
    this.knowledgeAdvisor?.reset?.();
    this._discardedDropIds?.clear();
    this.execState.combatTrack = null;
    this.execState.bodyReadiness = null;
    this.execState.bodyReadinessReason = null;
    this.execState.handoverSince = null;
    this.body.setEpoch?.(++this.epoch);
    if (lifecycleEvent !== undefined) this.reflex.setEpoch(this.epoch, lifecycleEvent);
    else {
      this.reflex.epoch = this.epoch;
      this.reflex.stack?.setEpoch(this.epoch);
    }
    for (const stack of this.reflexOrchestrator.autonomyStacks()) {
      if (stack !== this.reflex?.stack) stack.setEpoch?.(this.epoch, lifecycleEvent);
    }
    this._syncStopLatch(null, this.stopLatch.haltedAt ?? Date.now());
    this._wakePhaseWaiters();
  }

  ready(): void {
    if (this.state !== C.READY || this.disconnecting) {
      throw new ContractError(E.NOT_CONNECTED, 'Connect a configured profile and wait for spawn.');
    }
    if (this.arbiter.dirty) {
      throw new ContractError(E.BODY_DIRTY, 'Body quarantined until a fresh login.');
    }
  }

  metricsSnapshot(opts: UnknownRecord = {}): UnknownRecord {
    const snap = this.metrics.snapshot({
      bodyTelemetry: this.body.telemetry?.() ?? null,
      eventStats: this.events.stats(),
      connectionState: this.state,
      connectionEpoch: this.epoch,
      ...opts,
    });
    if (opts?.includeTraces !== false) {
      snap.recent_traces = this.trace.recent(20);
    }
    return snap;
  }

  _turnSummary() {
    return this.projectManager.getTurnState({
      worldKey: this._activeWorldKey(),
      queueLen: this.execState.jobQueue.length,
      queuePaused: this.execState.queuePaused,
      activeJobId: this.execState.active?.id ?? null,
    });
  }

  status(
    jobId?: string,
    includeMetrics = false,
    includeCapabilities = false,
    { desktopCompact = this.desktopCompact }: { desktopCompact?: boolean } = {},
  ): UnknownRecord {
    if (jobId !== undefined) {
      const job = this.execState.jobs.get(jobId);
      if (!job) bad('Unknown job_id.');
      if (job.queued && !job.receipt) {
        const pos = this.execState.jobQueue.findIndex((e) => e.job === job) + 1;
        return {
          job_id: job.id,
          state: J.QUEUED,
          queue_pos: pos,
          queue_len: this.execState.jobQueue.length,
          queue_paused: this.execState.queuePaused,
          ...(job.plan ? { plan_id: job.plan.id, plan_rev: job.plan.rev, plan_state: job.plan.state } : {}),
          ...(job.inputSummary ? { input: job.inputSummary } : {}),
        };
      }
      if (!job.receipt) {
        return {
          job_id: job.id,
          state: job.stopping ? 'stopping' : J.RUNNING,
          ...(job.reservation ? { phase: 'waiting_for_body' } : {}),
          ...(job.inputSummary ? { input: job.inputSummary } : {}),
        };
      }
      return (desktopCompact ? job.compactReceipt : job.receipt) ?? job.receipt;
    }
    const lastDeathHint = this.state !== C.OFFLINE ? this._compactRuntimeSnapshot()?.lastDeathHint : null;
    const out: UnknownRecord = {
      daemon_instance_id: this.instanceId,
      protocol_version: PROTOCOL_VERSION,
      api_version: API_VERSION,
      state: this.state,
      connectionEpoch: this.epoch,
      profile: this.profile ?? null,
      ...this._profileHints(),
      ...(lastDeathHint ? { lastDeathHint } : {}),
      ...(includeCapabilities === true ? { capabilities: [...capabilities.keys()], playbooks: listPlaybookSummaries() } : {}),
      cheat_shortcuts: this.commandPolicy.cheatShortcuts,
      active_job: this.execState.active?.id ?? null,
      queue_len: this.execState.jobQueue.length,
      queue_paused: this.execState.queuePaused,
      queued_jobs: this.jobQueueManager.listQueuedJobs(),
      turn: this._turnSummary(),
      active_action: this.arbiter.lease?.action ?? null,
      body_dirty: this.arbiter.dirty,
      controller: this.controller,
    };
    if (includeMetrics === true) out.metrics = this.metricsSnapshot();
    return out;
  }

  connect(profile: string, { fromReconnect = false, requestId = null }: { fromReconnect?: boolean; requestId?: string | null } = {}): Promise<UnknownRecord> | UnknownRecord {
    if (!this.profiles.has(profile)) bad('Use a preconfigured local profile name.');
    if (this.disconnecting || (this.state !== C.OFFLINE && this.profile !== profile)) {
      throw new ContractError(E.BODY_BUSY, 'Disconnect before changing profiles.');
    }
    if (this.connecting) return this.connecting;
    if (this.state === C.SPAWNING) throw new ContractError(E.BODY_BUSY, 'The current body is respawning.');
    if (this.state === C.READY) return this.status();
    if (!fromReconnect) {
      this._clearReconnectTimer();
      this._reconnectAttempts = 0;
    }
    this._applyProfileServices(profile);
    this.profile = profile;
    this.bumpEpoch();
    const epoch = this.epoch;
    const current = () => {
      if (epoch !== this.epoch || this.disconnecting) throw new ContractError(E.EPOCH_STALE, 'Login superseded.');
    };
    this.setPhase(C.CONNECTING);
    this.connecting = Promise.resolve()
      .then(async () => {
        current();
        const memoryLoad = this.memoryStore.load({ worldKey: this._activeWorldKey(profile), profile }).catch(() => {});
        await this.body.connect?.(profile, epoch);
        if (this.disconnecting || this.state === C.OFFLINE) throw new ContractError(E.EPOCH_STALE, 'Login superseded.');
        this._bindBodyAutonomy(this.body);
        this._syncStopLatch(null);
        const homeBefore = JSON.stringify(this._profileHints(this._getProfileMeta(profile)).home);
        this.reflexOrchestrator.syncProfileAnchorsAndPolicy(profile);
        if (epoch === this.epoch) {
          this.setPhase(C.SPAWNING);
          const spawnWait = Promise.resolve().then(() => this.body.waitForSpawn?.(epoch));
          let cancelWait: (() => void) | undefined;
          const superseded = new Promise<void>((resolve) => {
            if (this.epoch !== epoch || this.disconnecting || this.state !== C.SPAWNING) return resolve();
            const check = () => {
              if (this.epoch !== epoch || this.disconnecting || this.state !== C.SPAWNING) {
                this._phaseWaiters.delete(check);
                resolve();
              }
            };
            cancelWait = () => {
              this._phaseWaiters.delete(check);
              resolve();
            };
            this._phaseWaiters.add(check);
          });
          try {
            await Promise.race([spawnWait, superseded]);
          } catch (err) {
            if (this.disconnecting || this.state !== C.SPAWNING || this.epoch === epoch) throw err;
          } finally {
            cancelWait?.();
            spawnWait.catch(() => {});
          }
        }
        if (epoch === this.epoch && !this.disconnecting && this.state === C.SPAWNING) {
          await memoryLoad;
          if (epoch === this.epoch && !this.disconnecting && this.state === C.SPAWNING) {
            if (JSON.stringify(this._profileHints(this._getProfileMeta(profile)).home) !== homeBefore) {
              this.reflexOrchestrator.syncProfileAnchorsAndPolicy(profile);
            }
            if (this.arbiter.dirty) {
              await this.disconnect();
              throw new ContractError(E.BODY_DIRTY, 'Body quarantined; disconnect and establish a fresh connection.');
            }
            this.setPhase(C.READY);
            this.trace.record({
              cat: 'conn',
              event: 'connect',
              request_id: requestId ?? null,
              ok: true,
              detail: { profile, fromReconnect },
            });
            return this.status();
          }
        }
        await this._waitForSpawnLifecycle();
        await memoryLoad;
        if (this.state !== C.READY || this.disconnecting) {
          throw new ContractError(E.NOT_CONNECTED, 'Connection closed before spawn completed.');
        }
        if (JSON.stringify(this._profileHints(this._getProfileMeta(profile)).home) !== homeBefore) {
          this.reflexOrchestrator.syncProfileAnchorsAndPolicy(profile);
        }
        return this.status();
      })
      .catch(async (err) => {
        const norm = normalizeError(err);
        this.trace.record({
          cat: 'conn',
          event: 'connect',
          level: 'error',
          request_id: requestId ?? null,
          ok: false,
          reason: norm.code,
          detail: { profile, message: norm.message },
          urgent: true,
        });
        if (!this.disconnecting && this.state !== C.OFFLINE) {
          this.setPhase(C.OFFLINE);
          await Promise.resolve()
            .then(() => this.body.disconnect?.())
            .catch(() => {});
        }
        throw err;
      })
      .finally(() => {
        this.connecting = null;
      });
    return this.connecting;
  }

  disconnect({ preserveReconnect = false, requestId = null }: { preserveReconnect?: boolean; requestId?: string | null } = {}): Promise<UnknownRecord> {
    if (!preserveReconnect) {
      this._clearReconnectTimer();
      this._reconnectAttempts = 0;
    }
    this._cancelPendingOwnerAcks({ clearAll: true });
    if (this.disconnecting) return this.disconnecting;
    if (this.state === C.OFFLINE && !this.execState.active && !this.arbiter.lease && !this.arbiter.pausedLease) {
      this._wakePhaseWaiters();
      this.arbiter.dirty = false;
      if (!preserveReconnect) this.controller = null;
      return Promise.resolve(this.status());
    }
    const login = this.connecting;
    this.jobQueueManager.clearJobQueue('disconnected');
    this.reflexOrchestrator.clearWorkAndReturnIntent('disconnect');
    this.reflexOrchestrator.clearAllAnchors();
    this.bumpEpoch();
    this.setPhase(C.OFFLINE);
    this.trace.record({
      cat: 'conn',
      event: 'disconnect',
      request_id: requestId ?? null,
      ok: true,
      detail: { preserveReconnect },
      urgent: true,
    });
    const cleanup = this.execState.active
      ? Promise.all([this.jobQueueManager.cancel(this.execState.active, { reason: REVOKE_REASONS.STOPPED }), this.arbiter.waitUntilClear()])
      : Promise.all([
          this.arbiter.lease && this.arbiter.revoke(this.arbiter.lease, { reason: REVOKE_REASONS.STOPPED }),
          this.arbiter.pausedLease && this.arbiter.revoke(this.arbiter.pausedLease, { reason: REVOKE_REASONS.STOPPED }),
        ]);
    this.disconnecting = Promise.resolve()
      .then(async () => {
        await cleanup.catch(() => {});
        await this.body.disconnect?.();
        await login?.catch(() => {});
        this.arbiter.dirty = false;
        this._lastDeathMeta = null;
        this._lastKnownDimension = null;
        if (!preserveReconnect) this.controller = null;
        return this.status();
      })
      .finally(() => {
        this.disconnecting = null;
      });
    return this.disconnecting;
  }

  detach(client: string): void {
    this.trackers.delete(client);
    this.issuedSyncReceipts.delete(client);
    this.ackedReceiptsBySource.delete(client);
    this.ackedQueryWatermarkBySource.delete(client);
    this.processedAfter.delete(client);
    if (this.controller === client) this.controller = null;
  }

  clearReceiptSource(source: string): void {
    if (!source) return;
    this.issuedSyncReceipts.delete(source);
    this.ackedReceiptsBySource.delete(source);
    this.ackedQueryWatermarkBySource.delete(source);
  }

  private _getLatestDrainAckSeq(): number {
    let maxSeq = this._lastPlainSayQuerySeq;
    for (const seq of this._repliedQuerySeqs) {
      if (seq > maxSeq) maxSeq = seq;
    }
    for (const entry of this.ackedQueryWatermarkBySource.values()) {
      if (entry.watermark > maxSeq) maxSeq = entry.watermark;
      for (const seq of entry.seqs) {
        if (seq > maxSeq) maxSeq = seq;
      }
    }
    return maxSeq;
  }

  private _recordAckedReceipts(sourceKey: string, delivered: unknown[] | undefined): void {
    if (!sourceKey || !Array.isArray(delivered) || delivered.length === 0) return;
    const issuedForSource = this.issuedSyncReceipts.get(sourceKey);
    if (!issuedForSource) return;
    let acked = this.ackedReceiptsBySource.get(sourceKey);
    for (const raw of delivered) {
      const rec = asRecord(raw);
      if (!rec || rec.daemon_instance_id !== this.instanceId) continue;
      const jobId = asString(rec.job_id);
      const finalSeq = asNumber(rec.final_event_seq);
      if (!jobId || finalSeq === undefined || !Number.isSafeInteger(finalSeq) || finalSeq < 1) continue;
      const issued = issuedForSource.get(jobId);
      if (!issued || issued.instanceId !== this.instanceId || issued.finalEventSeq !== finalSeq) continue;
      if (!acked) {
        acked = new Map();
        if (this.ackedReceiptsBySource.size >= MAX_RECEIPT_SOURCES) {
          this.ackedReceiptsBySource.delete(this.ackedReceiptsBySource.keys().next().value!);
        }
        this.ackedReceiptsBySource.set(sourceKey, acked);
      }
      acked.set(jobId, finalSeq);
      if (acked.size > MAX_ACKED_RECEIPTS_PER_SOURCE) {
        acked.delete(acked.keys().next().value!);
      }
    }
  }

  private _isReceiptAckedForSource(sourceKey: string, jobId: string, finalEventSeq: number): boolean {
    if (!sourceKey || !jobId) return false;
    return this.ackedReceiptsBySource.get(sourceKey)?.get(jobId) === finalEventSeq;
  }

  private _recordAckedQueries(sourceKey: string, seqs: number[] | undefined): void {
    if (!sourceKey || !Array.isArray(seqs) || seqs.length === 0) return;
    let entry = this.ackedQueryWatermarkBySource.get(sourceKey);
    if (!entry) {
      entry = { watermark: 0, seqs: new Set() };
      if (this.ackedQueryWatermarkBySource.size >= MAX_RECEIPT_SOURCES) {
        this.ackedQueryWatermarkBySource.delete(this.ackedQueryWatermarkBySource.keys().next().value!);
      }
      this.ackedQueryWatermarkBySource.set(sourceKey, entry);
    }
    const maxSeq = this.events.seq;
    for (const seq of seqs) {
      if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 1 || seq > maxSeq) continue;
      if (seq <= entry.watermark) continue;
      entry.seqs.add(seq);
      if (entry.seqs.size > MAX_REPLIED_QUERY_SEQS) {
        let minSeq = Infinity;
        for (const s of entry.seqs) if (s < minSeq) minSeq = s;
        if (Number.isFinite(minSeq)) {
          entry.seqs.delete(minSeq);
          if (minSeq > entry.watermark) entry.watermark = minSeq;
        }
      }
    }
  }

  private _isQueryAckedForSource(sourceKey: string, seq: number): boolean {
    const entry = this.ackedQueryWatermarkBySource.get(sourceKey);
    if (!entry) return false;
    return seq <= entry.watermark || entry.seqs.has(seq);
  }

  advanceProcessedAfter(client: string, seq: number): void {
    if (seq <= this.events.seq && seq > (this.processedAfter.get(client) ?? 0)) {
      this.processedAfter.set(client, seq);
    }
  }

  runtime(client: string, opts: boolean | UnknownRecord = false, snapshot?: SnapshotLike | null): string {
    const optObj: UnknownRecord = typeof opts === 'boolean' ? { forceFull: opts } : (opts ?? {});
    const compact = Boolean(optObj.desktopCompact ?? optObj.compact ?? this.desktopCompact);
    const autoAnchor = Boolean(optObj.desktopCompact ?? optObj.autoAnchor ?? this.desktopCompact);
    if (!this.trackers.has(client)) this.trackers.set(client, new RuntimeStateTracker({ compact, autoAnchor }));
    const online = this.state === C.READY;
    const s: SnapshotLike = (online ? (snapshot ?? this.body.snapshot?.()) : null) ?? {};
    const round = (value: number, places: number) => Number(value.toFixed(places));
    const tracker = this.trackers.get(client)!;
    const rendered = tracker.render(
      {
        position: online && s.pos
          ? {
              dimension: s.dimension,
              pos: { x: round(s.pos.x, 2), y: round(s.pos.y, 2), z: round(s.pos.z, 2) },
              yaw: round(s.yaw ?? 0, 1),
              pitch: round(s.pitch ?? 0, 1),
            }
          : null,
        vitals: online ? { health: s.health, food: s.food } : null,
        equipment: online && s.equipment ? s.equipment : null,
        inventory: s.inventory,
        effects: s.effects,
        env: online && s.env && (s.env.dayPhase != null || s.env.weather != null) ? [s.env.dayPhase ?? null, s.env.weather ?? null] : null,
        nearby: s.nearby,
        active_job: this.execState.active?.id ?? null,
        turn: online ? this._turnSummary() : null,
      },
      { epoch: this.epoch, offline: !online, stale: !online || !!s.stale || s.epoch !== this.epoch, ...optObj, compact, autoAnchor },
    );
    if (tracker.lastRenderStats) this.metrics.recordRuntimeRender(tracker.lastRenderStats);
    return rendered;
  }

  recordStdioMetrics(stdio: UnknownRecord | null | undefined): void {
    if (!stdio || typeof stdio !== 'object') return;
    this.metrics.recordStdioEmit(stdio);
    let shouldFlush = false;
    const outcomes = asRecord(stdio.receipt_outcomes);
    if (outcomes) {
      this.metrics.recordReceiptTotals(asString(stdio.receipt_source) ?? '', outcomes);
      shouldFlush = true;
    }
    const bridgeTiming = asRecord(stdio.bridge_timing);
    if (bridgeTiming) {
      this.metrics.recordBridgeTiming(bridgeTiming);
      shouldFlush = true;
    }
    if (shouldFlush) this.metrics.scheduleFlush(() => this.metricsSnapshot({ includeDiagnosis: false }));
  }

  once<T>(id: string, signature: string, fn: () => T, onReuse?: () => void): T {
    const previous = this.requests.get(id);
    if (previous) {
      if (previous.signature !== signature) {
        throw new ContractError(E.REQUEST_CONFLICT, 'request_id previously used with different arguments.');
      }
      onReuse?.();
      return previous.value as T;
    }
    const value = fn();
    const entry: { signature: string; value: unknown; job?: JobRecord } = { signature, value };
    this.requests.set(id, entry);
    if (this.requests.size > MAX_REQUESTS) {
      for (const [key, req] of this.requests) {
        if (this.requests.size <= MAX_REQUESTS) break;
        const reqVal = asRecord(req.value);
        if (
          req.value === this.execState.active ||
          (this.execState.active && req.job === this.execState.active) ||
          reqVal?.queued ||
          req.job?.queued
        ) {
          continue;
        }
        this.requests.delete(key);
      }
    }
    if (value && typeof value === 'object' && 'then' in value && typeof (value as { then?: unknown }).then === 'function') {
      Promise.resolve(value).then(
        (res) => {
          if (res && typeof res === 'object' && 'id' in res) entry.job = res as JobRecord;
        },
        () => {
          if (this.requests.get(id) === entry) this.requests.delete(id);
        },
      );
    }
    return value;
  }

  _pruneJobs(): void {
    let excess = 0;
    for (const job of this.execState.jobs.values()) {
      if (job !== this.execState.active && job.receipt) excess++;
    }
    excess -= MAX_COMPLETED_JOBS;
    if (excess <= 0) return;
    for (const [id, job] of this.execState.jobs) {
      if (excess <= 0) break;
      if (job !== this.execState.active && job.receipt) {
        this.execState.jobs.delete(id);
        excess--;
      }
    }
  }

  _finalizeCombatTrack(track: CombatTrack | null, resOrErr: unknown = null, { checkHand = true }: { checkHand?: boolean } = {}): void {
    if (!track) return;
    if (checkHand) {
      const finalHand = safeHandItem(this.body);
      if (finalHand !== track.lastHand) {
        track.lastHand = finalHand;
        track.swaps += 1;
      }
    }
    if (this.execState.combatTrack === track) this.execState.combatTrack = null;
    if (resOrErr === undefined) return;
    const src = resOrErr instanceof Error
      ? asRecord((resOrErr as Error & { details?: unknown }).details)
      : asRecord(resOrErr);
    const swapsNum = asNumber(src?.combatWeaponSwaps);
    const explicitSwaps = swapsNum !== undefined
      ? swapsNum
      : src?.swappedForCombat || src?.weaponSwapped
        ? 1
        : 0;
    const totalSwaps = Math.max(track.swaps, explicitSwaps);
    if (totalSwaps > 0) this.metrics.recordCombatWeaponSwap({ count: totalSwaps });
  }

  _assertOwnerHaltAcked(clientAckSeq = 0): void {
    if (this.stopLatch.halted && this.stopLatch.haltOrigin === 'owner_chat' && this.stopLatch.haltQuerySeq != null) {
      const haltSeq = this.stopLatch.haltQuerySeq;
      const acked = clientAckSeq >= haltSeq || this._repliedQuerySeqs.has(haltSeq);
      if (!acked) {
        const haltRow =
          this.events.rows.find((r) => r.event.seq === haltSeq)?.event ??
          this.events.rows.find((r) => r.event.type === 'owner_halt' && r.event.query_seq === haltSeq)?.event;
        const haltQuery = haltRow
          ? {
              seq: haltSeq,
              name: haltRow.name ?? null,
              text: asString(haltRow.text) ?? '',
              at: haltRow.at,
              local_acked: Boolean(haltRow.local_acked),
              owner_intent: 'stop',
            }
          : null;
        throw new ContractError(E.INTERRUPTED, 'Owner halt in chat must be acknowledged before starting a new script.', {
          details: {
            reason: 'owner_halt_unacknowledged',
            halt_query_seq: haltSeq,
            ...(haltQuery ? { halt_query: haltQuery, pending_queries: [haltQuery] } : {}),
          },
        });
      }
    }
  }

  _compactRuntimeSnapshot(): UnknownRecord | null {
    try {
      const s = this.body?.snapshot?.();
      if (!s || typeof s !== 'object') return null;
      return {
        ...this._profileHints(),
        ...(s.lastDeathHint ? { lastDeathHint: structuredClone(s.lastDeathHint) } : {}),
        dimension: s.dimension ?? null,
        health: s.health ?? null,
        food: s.food ?? null,
        emptySlots: s.emptySlots ?? null,
        pos: isValidPoint(s.pos) ? { x: s.pos.x, y: s.pos.y, z: s.pos.z } : null,
      };
    } catch {
      return null;
    }
  }

  _tacticalFrame(): TacticalFrameLike | null {
    try {
      return this.body?.tacticalFrame?.() ?? null;
    } catch {
      return null;
    }
  }

  async call(name: unknown, rawArgs: unknown = {}, opts: DaemonCallOptions = {}): Promise<unknown> {
    const toolName = typeof name === 'string' ? name : String(name ?? '');
    const args = asRecord(rawArgs) ?? {};
    const startedAt = Date.now();
    const explicitReqId =
      typeof args.request_id === 'string' && args.request_id.trim().length > 0
        ? args.request_id.trim()
        : null;
    const requestId =
      explicitReqId ??
      (typeof opts?.requestId === 'string' && opts.requestId.trim().length > 0
        ? opts.requestId.trim()
        : mintRequestId());
    const hasPreSerializedReq =
      typeof opts?.reqBytes === 'number' && Number.isFinite(opts.reqBytes) && opts.reqBytes >= 0;
    let reqChars: number;
    let reqTokens: number;
    if (hasPreSerializedReq) {
      const reqBytes = opts.reqBytes!;
      reqChars =
        typeof opts.reqChars === 'number' && Number.isFinite(opts.reqChars) && opts.reqChars >= 0
          ? opts.reqChars
          : reqBytes;
      reqTokens = estimateTokensFromSizes(reqChars, reqBytes);
    } else {
      const reqText = JSON.stringify(rawArgs ?? {});
      reqChars = reqText.length;
      reqTokens = estimateTokens(reqText);
    }
    const callMeta = { countScriptError: true };
    let errorCode: string | null = null;
    let reply: unknown;
    try {
      reply = await this._dispatchCall(toolName, rawArgs, { ...opts, requestId, _callMeta: callMeta });
      return reply;
    } catch (err) {
      const normalized = normalizeError(err);
      errorCode = normalized.code;
      reply = { error: normalized };
      throw err;
    } finally {
      const durationMs = Date.now() - startedAt;
      let metricsRecorded = false;
      const recordCallMetrics = (responseChars: number, responseTokens: number) => {
        if (metricsRecorded) return;
        metricsRecorded = true;
        this.metrics.recordToolCall({
          name: toolName,
          requestChars: reqChars,
          responseChars,
          requestTokens: reqTokens,
          responseTokens,
          durationMs,
          errorCode,
          countScriptError: callMeta.countScriptError,
        });
        this.metrics.scheduleFlush(() => this.metricsSnapshot({ includeDiagnosis: false }));
      };
      if (typeof opts?.registerResponseMetrics === 'function') {
        opts.registerResponseMetrics((resBytes: number, resChars?: number) => {
          const safeBytes = Number.isFinite(resBytes) && resBytes >= 0 ? resBytes : 0;
          const safeChars =
            typeof resChars === 'number' && Number.isFinite(resChars) && resChars >= 0
              ? resChars
              : safeBytes;
          recordCallMetrics(safeChars, estimateTokensFromSizes(safeChars, safeBytes));
        });
      } else {
        const resText = JSON.stringify(reply ?? {});
        recordCallMetrics(resText.length, estimateTokens(resText));
      }
      const replyObj = asRecord(reply);
      const quietKeepalive = toolName === 'get_events' && !errorCode && Array.isArray(replyObj?.events) && replyObj.events.length === 0;
      if (!quietKeepalive) {
        this.trace.record({
          cat: 'mcp',
          event: toolName,
          level: errorCode ? 'error' : 'info',
          job_id: typeof replyObj?.job_id === 'string' ? replyObj.job_id : typeof args.job_id === 'string' ? args.job_id : null,
          plan_id: typeof replyObj?.plan_id === 'string' ? replyObj.plan_id : typeof args.plan_id === 'string' ? args.plan_id : null,
          request_id: requestId,
          step_id: typeof replyObj?.current_step === 'string' ? replyObj.current_step : null,
          ms: durationMs,
          ok: !errorCode,
          reason: errorCode,
          detail: {
            ...(typeof args.playbook === 'string' ? { playbook: args.playbook } : {}),
            ...(typeof args.action === 'string' ? { action: args.action } : {}),
            ...(Array.isArray(replyObj?.events) ? { events: replyObj.events.length } : {}),
          },
        });
      }
    }
  }

  recordSyncReceipt(sourceKey: string, receipt: ActionReceipt | null | undefined): void {
    const finalEventSeq = asNumber(receipt?.final_event_seq);
    const jobId = asString(receipt?.job_id);
    if (!sourceKey || !finalEventSeq || !jobId) return;
    let map = this.issuedSyncReceipts.get(sourceKey);
    if (!map) {
      map = new Map();
      if (this.issuedSyncReceipts.size >= MAX_RECEIPT_SOURCES) {
        this.issuedSyncReceipts.delete(this.issuedSyncReceipts.keys().next().value!);
      }
      this.issuedSyncReceipts.set(sourceKey, map);
    }
    map.set(jobId, {
      instanceId: asString(receipt?.daemon_instance_id) ?? this.instanceId,
      finalEventSeq,
    });
    if (map.size > MAX_ACKED_RECEIPTS_PER_SOURCE) map.delete(map.keys().next().value!);
  }

  recordDelivery(receipt: ActionReceipt, { autoAcked = false, savedChars = 0 }: { autoAcked?: boolean; savedChars?: number } = {}): void {
    const jobId = asString(receipt.job_id) ?? '';
    if (!this.deliveredJobs.has(jobId) && !autoAcked && !receipt.acked) {
      const stderrText = asString(receipt.stderr) ?? '';
      this.metrics.recordStderrEmitted(stderrText.length, Buffer.byteLength(stderrText, 'utf8'));
      const retText = receipt.returned !== undefined ? JSON.stringify(receipt.returned) : '';
      if (retText.length > 0) {
        this.metrics.recordReturnedEmitted(retText.length, Buffer.byteLength(retText, 'utf8'));
      }
    }
    this.metrics.recordJobFinishedDelivery({
      chars: JSON.stringify(receipt).length,
      duplicate: this.deliveredJobs.has(jobId),
      autoAcked,
      savedChars,
    });
    this.deliveredJobs.add(jobId);
    while (this.deliveredJobs.size > MAX_DELIVERED_JOBS) {
      this.deliveredJobs.delete(this.deliveredJobs.values().next().value!);
    }
  }

  async _waitReflexRecoveryStep(maxMs: number, signal?: AbortSignal): Promise<void> {
    if (maxMs <= 0 || signal?.aborted) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let wake: (() => void) | undefined;
    try {
      await new Promise<void>((resolve) => {
        wake = resolve;
        this._admissionWaiters.add(wake);
        signal?.addEventListener('abort', wake, { once: true });
        timer = setTimeout(wake, maxMs);
      });
    } finally {
      clearTimeout(timer);
      if (wake) {
        this._admissionWaiters.delete(wake);
        signal?.removeEventListener('abort', wake);
      }
    }
  }

  private _buildRenderRuntime(
    client: string,
    args: UnknownRecord,
    isCompact: boolean,
    stateAck: unknown,
    onEnvelope: ((env: UnknownRecord) => void) | undefined,
  ): (opts?: { gap?: boolean; keepalive?: boolean }) => UnknownRecord {
    return ({ gap = false, keepalive = false }: { gap?: boolean; keepalive?: boolean } = {}) => {
      const hasExplicitRev = Object.hasOwn(args, 'state_rev');
      const forceFull = args.full_state === true;
      let baseRev: number | undefined;
      let isAutoBase = false;
      const ackObj = asRecord(stateAck);
      if (!forceFull) {
        if (hasExplicitRev) {
          baseRev = asNumber(args.state_rev);
        } else if (isCompact && ackObj && ackObj.epoch === this.epoch) {
          baseRev = typeof ackObj.rev === 'number' && Number.isSafeInteger(ackObj.rev)
            ? ackObj.rev
            : typeof ackObj.anchor_rev === 'number' && Number.isSafeInteger(ackObj.anchor_rev)
              ? ackObj.anchor_rev
              : undefined;
          isAutoBase = baseRev !== undefined;
        }
      }
      const snapshot: SnapshotLike = (this.state === C.READY ? this.body.snapshot?.() : null) ?? {};
      const rendered = this.runtime(
        client,
        {
          compact: isCompact,
          autoAnchor: isCompact,
          forceFull,
          gap,
          baseRev,
          explicitBaseRev: hasExplicitRev,
          isAutoBase,
          keepalive,
        },
        snapshot,
      );
      if (isCompact && typeof onEnvelope === 'function') {
        const meta = this.trackers.get(client)?.lastRenderMeta;
        if (meta) {
          onEnvelope({
            epoch: meta.epoch,
            rev: meta.rev,
            base_rev: meta.baseRev,
            anchor_rev: meta.anchorRev,
            is_delta: meta.isDelta,
          });
        }
      }
      const { baseAnchor } = this._profileHints();
      const { lastDeathHint } = snapshot;
      return {
        runtime_state: rendered,
        ...(baseAnchor ? { baseAnchor } : {}),
        ...(lastDeathHint ? { lastDeathHint } : {}),
      };
    };
  }

  private async _dispatchGetEvents(
    client: string,
    args: UnknownRecord,
    { signal, delivered, deliveredQuerySeqs, receiptSource, isCompact }: { signal?: AbortSignal; delivered?: unknown[]; deliveredQuerySeqs?: number[]; receiptSource?: string; isCompact: boolean },
    renderRuntime: (opts?: { gap?: boolean; keepalive?: boolean }) => UnknownRecord,
  ): Promise<UnknownRecord> {
    checkProjectWait(this._memoryCtx);
    const attention = args.wait_mode === 'attention';
    const after = asNumber(args.after) ?? 0;
    this.advanceProcessedAfter(client, after);
    const receiptKey = receiptSource ?? client;
    this._recordAckedReceipts(receiptKey, delivered);
    this._recordAckedQueries(receiptKey, deliveredQuerySeqs);
    const isJobFinishedAcked = (event: DaemonEventRecord) => {
      if (event?.type !== 'job_finished') return false;
      if (event.acked === true) return true;
      if (event.daemon_instance_id !== this.instanceId) return false;
      const jobId = asString(event.job_id);
      if (!jobId) return false;
      if (args.ack_job_id === jobId && args.ack_final_seq === event.final_event_seq) return true;
      const finalSeq = asNumber(event.final_event_seq);
      return finalSeq !== undefined && this._isReceiptAckedForSource(receiptKey, jobId, finalSeq);
    };
    const wakeFilter = (event: DaemonEventRecord) => {
      if (!event || typeof event !== 'object') return false;
      const now = this.events.clock();
      if (event.type === 'query') {
        return (!attention || isAttentionEvent(event, now)) && !this._repliedQuerySeqs.has(event.seq) && !this._isQueryAckedForSource(receiptKey, event.seq);
      }
      if (event.type === 'chat' && event.attention === true) {
        return !this._repliedQuerySeqs.has(event.seq) && !this._isQueryAckedForSource(receiptKey, event.seq);
      }
      if (event.type === 'world_moment') {
        return isAttentionEvent(event, now) && isUrgentWorldMoment(event);
      }
      if (event.type === 'queue_low_water') {
        if (!this.execState.active || this.execState.jobQueue.length > 0 || this.execState.queuePaused) return false;
        const evJobId = asString(event.active_job_id);
        if (evJobId && this.execState.active.id !== evJobId) return false;
        const evPlanId = asString(event.plan_id);
        if (evPlanId) {
          const activePlan = this.execState.active.plan;
          if (!activePlan || activePlan.id !== evPlanId || activePlan.next < activePlan.steps.length) return false;
        }
        return true;
      }
      if (event.type === 'job_finished') return !isJobFinishedAcked(event) && (!attention || isAttentionEvent(event, now));
      if (attention) return isAttentionEvent(event, now);
      if (event.type === 'death' || event.type === 'respawn' || event.type === 'dimension' || event.type === 'disconnected') {
        return true;
      }
      if (event.type === 'connection' && (event.state === 'offline' || event.state === 'ready')) return true;
      if (
        event.type === 'stop' ||
        event.type === 'owner_halt' ||
        event.type === 'vital_trapped' ||
        event.type === 'decision_needed' ||
        event.type === 'wait_triggered' ||
        event.type === 'queue_paused'
      ) {
        return true;
      }
      if (event.type === 'reflex') {
        const tier = asNumber(event.tier);
        return tier !== undefined && tier <= AUTONOMY_TIERS.COMBAT_DEFENSE;
      }
      return false;
    };
    const includeFilter = attention
      ? (event: DaemonEventRecord) => {
          const now = this.events.clock();
          if (event.type === 'job_finished') return !event.plan_id && !isJobFinishedAcked(event);
          if (event.type === 'world_moment') return isAttentionEvent(event, now);
          return wakeFilter(event);
        }
      : undefined;
    const page = await this.events.waitForEvents({
      after,
      waitS: asNumber(args.wait_s),
      limit: asNumber(args.limit),
      signal,
      attention,
      wakeFilter,
      includeFilter,
    });
    const events = page.events.map((event) => {
      if (event.type !== 'job_finished') return event;
      const { type, seq, event_id, at, daemon_instance_id, job_id, final_event_seq, state, effects } = event;
      const jobIdStr = asString(job_id) ?? '';
      const sameInstance = daemon_instance_id === this.instanceId;
      const explicitAck = sameInstance && args.ack_job_id === jobIdStr && args.ack_final_seq === final_event_seq;
      const autoAck =
        sameInstance &&
        typeof final_event_seq === 'number' &&
        this._isReceiptAckedForSource(receiptKey, jobIdStr, final_event_seq);
      if (explicitAck || autoAck) {
        const errObj = asRecord(event.error);
        const compacted: ActionReceipt = {
          type,
          seq,
          event_id,
          at,
          daemon_instance_id,
          job_id: jobIdStr,
          final_event_seq,
          state,
          effects,
          ...(errObj?.code ? { error_code: errObj.code } : {}),
          ...(event.body_progress ? { body_progress: event.body_progress } : {}),
          acked: true,
        };
        const savedChars = Math.max(0, JSON.stringify(event).length - JSON.stringify(compacted).length);
        this.recordDelivery(compacted, { autoAcked: !explicitAck && autoAck, savedChars });
        return compacted;
      }
      const compactReceipt = jobIdStr ? this.execState.jobs.get(jobIdStr)?.compactReceipt : undefined;
      const outEvent: ActionReceipt = isCompact
        ? compactReceipt
          ? { type, seq, event_id, at, ...compactReceipt }
          : projectCompactReceipt(event)
        : event;
      this.recordDelivery(outEvent);
      if (sameInstance) this.recordSyncReceipt(receiptKey, event);
      return outEvent;
    });
    const hasWakeworthyEvent = events.some((ev) => {
      if (ev.type === 'plan_progress' || ev.type === 'readiness' || ev.type === 'environment' || ev.type === 'notice') return false;
      if (ev.type === 'world_moment') return isUrgentWorldMoment(ev);
      if (ev.type === 'job_finished' && ev.acked === true) return false;
      if (ev.type === 'reflex') {
        const tier = asNumber(ev.tier);
        return tier !== undefined && tier <= AUTONOMY_TIERS.COMBAT_DEFENSE;
      }
      return true;
    });
    const slimKeepalive = Boolean(isCompact && !page.gap && args.full_state !== true && this.execState.active && !hasWakeworthyEvent);
    return { ...page, events, ...renderRuntime({ gap: page.gap, keepalive: slimKeepalive }) };
  }

  private async _dispatchStop(args: UnknownRecord, requestId: string | null = null): Promise<UnknownRecord> {
    const planId = asString(args.plan_id);
    const jobIdArg = asString(args.job_id);
    const plan = planId !== undefined ? this.planRunner.getPlan(planId) : null;
    if (plan && this.execState.active?.plan !== plan) {
      this.planRunner.cancelPlan(plan);
      return this.planRunner.planStatus(plan);
    }
    const targeted = jobIdArg !== undefined || plan !== null;
    const job = jobIdArg !== undefined ? (this.execState.jobs.get(jobIdArg) ?? null) : this.execState.active;
    if (targeted && !job) bad('Unknown job_id.');
    if (targeted && job && job.queued && !job.receipt) {
      const qIdx = this.execState.jobQueue.findIndex((e) => e.job === job);
      const receipt = qIdx >= 0 ? this.jobQueueManager.removeQueuedAt(qIdx, 'stopped') : job.receipt;
      return plan ? this.planRunner.planStatus(plan) : (receipt ?? { state: J.STOPPED });
    }
    if (targeted && job && (!this.execState.active || this.execState.active.id !== jobIdArg) && job.receipt) {
      return job.receipt;
    }
    const now = Date.now();
    if (targeted && job) {
      const stopping: UnknownRecord = { state: 'stopping', job_id: job.id, ...(job.plan ? { plan_id: job.plan.id, plan_rev: job.plan.rev } : {}) };
      job.explicitStop = true;
      if (job.plan) {
        this.planRunner.cancelPlan(job.plan);
        if (job.stopping) return stopping;
      }
      const hasActiveOverlay = Boolean(
        (this.arbiter.lease && this.arbiter.lease !== job.lease) || this.reflexOrchestrator._reflexTransition,
      );
      this.execState.handoverSince = null;
      this.reflexOrchestrator.clearWorkAndReturnIntent('stop');
      if (!hasActiveOverlay) {
        this._syncStopLatch('cancelTask', now);
      }
      Promise.resolve(this.jobQueueManager.cancel(job, { preserveOverlay: true })).catch((err: unknown) => {
        this.trace.record({
          cat: 'queue',
          event: 'cancel_error',
          level: 'warn',
          job_id: job?.id ?? null,
          request_id: job?.requestId ?? requestId ?? null,
          ok: false,
          reason: normalizeError(err).code,
        });
      });
      return stopping;
    }
    this._cancelPendingOwnerAcks({ clearAll: true });
    const generation = this._syncStopLatch('stop', now, { origin: 'tool_stop' });
    this.events.append('stop', { stop_generation: generation }, { attentionOnly: true });
    this.jobQueueManager.clearJobQueue('stopped');
    for (const p of this.execState.plans.values()) this.planRunner.cancelPlan(p);
    this.projectManager?.updateTurnState?.({
      worldKey: this._activeWorldKey(),
      phase: 'idle',
      trigger: 'stop',
      queueLen: 0,
      queuePaused: false,
      activeJobId: null,
    });
    this.execState.handoverSince = null;
    this.recordBodyState('stopped');
    this.reflexOrchestrator.clearWorkAndReturnIntent('stop');
    this._wakeAdmissionWaiters();
    if (job?.receipt) {
      if (!this.execState.active && this.arbiter.lease) {
        await this.arbiter.revoke(this.arbiter.lease, { reason: REVOKE_REASONS.STOPPED });
      }
      return job.receipt;
    }
    if (!job) {
      if (this.state === C.READY) {
        if (this.arbiter.dirty && !this.arbiter.lease) {
          return { state: J.STOPPED, body_dirty: true };
        }
        if (!this.arbiter.lease && this.arbiter.revoking) await this.arbiter.waitUntilClear();
        if (this.arbiter.dirty && !this.arbiter.lease) {
          return { state: J.STOPPED, body_dirty: true };
        }
        const lease = this.arbiter.lease ?? this.arbiter.acquire('stop', this.epoch, AUTONOMY_TIERS.VITAL_ESCAPE, { requestId });
        await this.arbiter.revoke(lease, { reason: REVOKE_REASONS.STOPPED });
      }
      return { state: J.STOPPED };
    }
    Promise.resolve(this.jobQueueManager.cancel(job, { reason: REVOKE_REASONS.STOPPED })).catch((err: unknown) => {
      this.trace.record({
        cat: 'queue',
        event: 'cancel_error',
        level: 'warn',
        job_id: job?.id ?? null,
        request_id: job?.requestId ?? requestId ?? null,
        ok: false,
        reason: normalizeError(err).code,
      });
    });
    return { state: 'stopping', job_id: job.id };
  }

  private _dispatchSay(client: string, args: UnknownRecord): Promise<{ sent: boolean }> {
    const requestId = asString(args.request_id) ?? '';
    const replyTo = asNumber(args.reply_to);
    return this.once(requestId, JSON.stringify(['say', args.text, replyTo ?? null]), () => {
      this.ready();
      this.controller ??= client;
      const safeText = this.commandPolicy.validatePlainChat!(args.text);
      if (replyTo != null) this._cancelPendingOwnerAcks({ replyTo });
      this.ownerChat.recordSpeech({ lane: 'owner' });
      return Promise.resolve(this.body.chat?.(safeText)).then(() => {
        if (replyTo != null) {
          if (!this._repliedQuerySeqs.has(replyTo)) {
            const receivedAt = this._chatReceivedAt.get(replyTo);
            if (receivedAt !== undefined) {
              this.metrics.recordCompanionChat({
                kind: 'reply_sent',
                latencyMs: Math.max(0, this.events.clock() - receivedAt),
              });
              this._chatReceivedAt.delete(replyTo);
            }
          }
          this._rememberRepliedQuery(replyTo);
          this.ownerChat.triggerMicroExpression('nod');
        } else {
          for (let i = this.events.rows.length - 1; i >= 0; i--) {
            const ev = this.events.rows[i].event;
            if (ev.type === 'query') {
              if (ev.seq > this._lastPlainSayQuerySeq) this._lastPlainSayQuerySeq = ev.seq;
              break;
            }
          }
        }
        return { sent: true };
      });
    });
  }

  private async _dispatchRunScript(
    client: string,
    name: string,
    args: UnknownRecord,
    parsedInvocation: UnknownRecord | null,
    { signal, deliveredQuerySeqs, receiptSource, isCompact, _callMeta }: { signal?: AbortSignal; deliveredQuerySeqs?: number[]; receiptSource?: string; isCompact: boolean; _callMeta?: { countScriptError: boolean } },
    renderRuntime: (opts?: { gap?: boolean; keepalive?: boolean }) => UnknownRecord,
  ): Promise<UnknownRecord> {
    const processedAfter = asNumber(args.processed_after);
    if (processedAfter !== undefined) this.advanceProcessedAfter(client, processedAfter);
    const receiptKey = receiptSource ?? client;
    // Delivery proof from this attachment cannot cover a future arrival.
    this._recordAckedQueries(receiptKey, deliveredQuerySeqs);
    const callStartSeq = this.events.seq;
    const effectiveAckSeq = this.processedAfter.get(client) ?? 0;
    const pendingOrder = (event: DaemonEventRecord, forAdmission = false): 'stop' | 'directive' | null => {
      if (
        event.type !== 'query' ||
        event.seq <= (this.processedAfter.get(client) ?? 0) ||
        this._repliedQuerySeqs.has(event.seq) ||
        (!forAdmission && this._isQueryAckedForSource(receiptKey, event.seq))
      ) {
        return null;
      }
      const order = asString(event.owner_intent) ?? classifyOwnerOrder(asString(event.text) ?? '');
      return order === 'stop' || (order === 'directive' && event.local_answered !== true) ? order : null;
    };
    const pendingAttentionChat = (event: DaemonEventRecord): 'stop' | 'directive' | 'chat' | 'social' | null => {
      if (
        event.seq <= (this.processedAfter.get(client) ?? 0) ||
        this._repliedQuerySeqs.has(event.seq) ||
        this._isQueryAckedForSource(receiptKey, event.seq)
      ) {
        return null;
      }
      if (event.type === 'query') {
        const order = asString(event.owner_intent) ?? classifyOwnerOrder(asString(event.text) ?? '');
        if (order === 'stop') return 'stop';
        if (event.local_answered === true) return null;
        return order === 'directive' ? 'directive' : 'chat';
      }
      if (event.type === 'chat' && event.attention === true) {
        return 'social';
      }
      return null;
    };
    const listPendingQueries = ({ forAdmission = false } = {}) =>
      this.events.rows.flatMap(({ event }) => {
        const intent = forAdmission ? pendingOrder(event, true) : pendingAttentionChat(event);
        return intent
          ? [
              {
                seq: event.seq,
                name: event.name ?? null,
                text: event.text ?? '',
                at: event.at,
                local_acked: Boolean(event.local_acked),
                owner_intent: intent,
                ...(event.local_ack_text ? { local_ack_text: event.local_ack_text } : {}),
                ...(event.type === 'chat' && event.role ? { role: event.role } : {}),
              },
            ]
          : [];
      });
    const hasPendingOrder = () => this.events.rows.some(({ event }) => pendingOrder(event) !== null);
    const hasPendingAttentionChat = (afterSeq = 0) =>
      this.events.rows.some(({ event }) => event.seq > afterSeq && pendingAttentionChat(event) !== null);
    const invocation: UnknownRecord = parsedInvocation ?? (normalizeRunScriptInvocation(args) as UnknownRecord);
    const keyParts = Array.isArray(invocation.keyParts) ? invocation.keyParts : [];
    const reqId = asString(args.request_id) ?? '';
    const queueMode = (asString(args.queue_mode) as 'append' | 'front' | 'replace' | undefined) ?? 'append';
    const replaceJobId = asString(args.replace_job_id);
    const rawSyncWait = asNumber(args.sync_wait_ms);
    const effectiveSyncWaitMs = rawSyncWait !== undefined ? Math.min(rawSyncWait, this.syncWaitMs) : this.syncWaitMs;
    const dedupSig = JSON.stringify([
      name,
      ...keyParts,
      args.intent ?? null,
      args.reason ?? null,
      queueMode === 'append' ? null : queueMode,
      replaceJobId ?? null,
    ]);
    if (invocation.mode === 'queue') {
      return this.once(
        reqId,
        dedupSig,
        () => {
          this.controller ??= client;
          return this.jobQueueManager.handleQueueControl(asString(invocation.action) ?? '', { clientAckSeq: effectiveAckSeq, renderRuntime });
        },
        () => this.metrics.recordRecoveryLookup(),
      );
    }
    const pipeline = asRecord(invocation.command);
    if (pipeline?.op === 'revise') {
      return this.once(reqId, dedupSig, () => ({
        ...this.planRunner.revisePlan(pipeline as RevisePlanCommand),
        ...renderRuntime(),
      }));
    }
    if (pipeline?.op === 'append') {
      return this.once(reqId, dedupSig, () => ({
        ...this.planRunner.appendPlan(pipeline as AppendPlanCommand),
        ...renderRuntime(),
      }));
    }
    const admissionStarted = performance.now();
    let handoverSince: number | null = null;
    let waitingForBody = false;
    let shouldQueue = false;
    const allowQueueFull = queueMode === 'replace' || replaceJobId !== undefined;
    if (!this.requests.has(reqId)) {
      if (pipeline?.op === 'resume' && replaceJobId === undefined) this.planRunner.resumePlan(pipeline as PlanCommandBase);
      const checkPrePending = ({ allowBusyQueue = false, allowFull = false } = {}) => {
        this.ready();
        this._assertOwnerHaltAcked(effectiveAckSeq);
        if (this.execState.active) {
          if (!allowBusyQueue) throw new ContractError(E.BODY_BUSY, 'Previous job has not released its Runner and body.');
          if (!allowFull && this.execState.jobQueue.length >= this.maxQueueDepth) {
            throw new ContractError(E.BODY_BUSY, 'Foreground script queue is full.');
          }
        }
        const pending = listPendingQueries({ forAdmission: true });
        if (!pending.length) return null;
        const stop = pending.find((q) => q.owner_intent === 'stop');
        if (stop) this._executeLocalOwnerHalt(stop);
        this.execState.handoverSince = null;
        return {
          state: stop ? J.STOPPED : 'deferred',
          reason: stop ? 'owner_stop_pending' : 'owner_query_pending',
          owner_query_pending: stop?.seq ?? pending[0].seq,
          pending_queries: pending,
          ...renderRuntime(),
        };
      };

      const preReply = checkPrePending({ allowBusyQueue: true, allowFull: allowQueueFull });
      if (preReply) return preReply;
      if (replaceJobId !== undefined) {
        shouldQueue = true;
      } else if (this.execState.active) {
        shouldQueue = true;
      } else {
        const stopGeneration = this.stopLatch.stopGeneration;
        const epoch = this.epoch;
        const candidateHandover = this.stopLatch.halted ? null : this.execState.handoverSince;
        this.execState.handoverSince = null;
        const deadline = performance.now() + Math.min(this.reflexAdmissionWaitMs, effectiveSyncWaitMs);
        let waited = false;
        while (this.reflexOrchestrator.bodyNeedsAdmissionWait()) {
          const remaining = deadline - performance.now();
          if (remaining <= 0) {
            waitingForBody = true;
            break;
          }
          waited = true;
          await this._waitReflexRecoveryStep(remaining, signal);
          if (this.requests.has(reqId)) break;
          if (signal?.aborted || this.stopLatch.stopGeneration !== stopGeneration || this.epoch !== epoch) {
            throw new ContractError(E.INTERRUPTED, 'Aborted while waiting for the body.');
          }
          const midReply = checkPrePending({ allowBusyQueue: true, allowFull: allowQueueFull });
          if (midReply) return midReply;
          if (this.execState.active) {
            shouldQueue = true;
            break;
          }
        }
        if (!waited && !waitingForBody && !shouldQueue) handoverSince = candidateHandover;
        if (signal?.aborted && !this.requests.has(reqId)) {
          throw new ContractError(E.INTERRUPTED, 'Aborted before body admission.');
        }
      }
    }
    const job = this.once(
      reqId,
      dedupSig,
      () => {
        this.controller ??= client;
        if (replaceJobId !== undefined) {
          return this.jobQueueManager.replaceQueuedJob(replaceJobId, invocation, {
            client,
            clientAckSeq: effectiveAckSeq,
            intent: asString(args.intent) ?? null,
            reason: asString(args.reason) ?? null,
            requestId: reqId,
          });
        }
        if (shouldQueue || this.execState.active) {
          return this.jobQueueManager.enqueueJob(invocation, {
            client,
            clientAckSeq: effectiveAckSeq,
            intent: asString(args.intent) ?? null,
            reason: asString(args.reason) ?? null,
            requestId: reqId,
            queueMode,
          });
        }
        const clearStalePausedQueue =
          (queueMode === 'replace' && this.execState.jobQueue.length > 0) ||
          this.execState.queuePaused;
        const reclaimablePlanIds =
          clearStalePausedQueue && this.execState.jobQueue.length > 0
            ? new Set(this.execState.jobQueue.map((e) => e.job.plan?.id).filter((id): id is string => Boolean(id)))
            : undefined;
        const admission: UnknownRecord = {
          handoverSince,
          clientAckSeq: effectiveAckSeq,
          waitingForBody,
          admissionStarted,
          intent: asString(args.intent) ?? null,
          reason: asString(args.reason) ?? null,
          requestId: reqId,
        };
        const prevPendingReqId = this._pendingRequestId;
        this._pendingRequestId = reqId;
        try {
          const started = pipeline
            ? this.planRunner.startPlan(invocation as PlanInvocation, admission, { reclaimablePlanIds })
            : this.jobQueueManager.startJob(invocation, admission);
          if (clearStalePausedQueue) {
            if (this.execState.jobQueue.length > 0) {
              const cleared = this.jobQueueManager.clearJobQueue(
                queueMode === 'replace' ? 'queue_replaced' : 'superseded_by_new_script',
              );
              if (cleared > 0 && queueMode === 'replace') this.metrics.recordQueueEvent('replace', { depth: 0 });
            } else {
              this.execState.queuePaused = false;
              this.execState.queuePauseReason = null;
            }
            this.projectManager?.updateTurnState?.({
              worldKey: this._activeWorldKey(),
              phase: 'acting',
              queueLen: this.execState.jobQueue.length,
              queuePaused: false,
              activeJobId: started.id,
            });
          }
          return started;
        } finally {
          this._pendingRequestId = prevPendingReqId;
        }
      },
      () => this.metrics.recordRecoveryLookup(),
    );
    if (job.queued && !job.receipt) {
      const queuePos = this.execState.jobQueue.findIndex((e) => e.job === job) + 1;
      const pendingQueries = listPendingQueries();
      const blockingOrder =
        pendingQueries.find((q) => q.owner_intent === 'stop') ??
        pendingQueries.find((q) => q.owner_intent === 'directive');
      const finalPendingSeq = blockingOrder?.seq;
      return {
        state: J.QUEUED,
        job_id: job.id,
        daemon_instance_id: this.instanceId,
        queue_pos: queuePos,
        queue_len: this.execState.jobQueue.length,
        queue_paused: this.execState.queuePaused,
        ...(replaceJobId ? { replaced_job_id: replaceJobId } : {}),
        ...(job.plan ? { plan_id: job.plan.id, plan_rev: job.plan.rev, plan_state: job.plan.state } : {}),
        ...(finalPendingSeq != null ? { owner_query_pending: finalPendingSeq } : {}),
        ...(pendingQueries.length > 0 ? { pending_queries: pendingQueries } : {}),
        ...renderRuntime(),
      };
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    let offQuery: (() => boolean) | null | undefined;
    try {
      if (signal?.aborted) throw new ContractError(E.INTERRUPTED, 'Receipt transport closed; recover by request_id.');
      if (effectiveSyncWaitMs > 0 && !job.receipt && !job.reservation && !hasPendingOrder() && !hasPendingAttentionChat(callStartSeq)) {
        const races: Array<Promise<unknown>> = [
          job.done!,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, effectiveSyncWaitMs);
          }),
        ];
        if (signal) {
          races.push(
            new Promise<never>((_, reject) => {
              onAbort = () => reject(new ContractError(E.INTERRUPTED, 'Receipt transport closed; recover by request_id.'));
              signal.addEventListener('abort', onAbort, { once: true });
            }),
          );
        }
        do {
          const queryWake = new Promise<string>((resolve) => {
            offQuery = this.events.onQuery(() => {
              if (hasPendingOrder() || hasPendingAttentionChat(callStartSeq)) resolve('query');
            });
          });
          const winner = await Promise.race([...races, queryWake]);
          offQuery!();
          offQuery = null;
          // Eviction or a concurrent acknowledgment can make a query wake stale.
          if (winner !== 'query') break;
        } while (!job.receipt && !hasPendingOrder() && !hasPendingAttentionChat(callStartSeq));
      }
      if (signal?.aborted) throw new ContractError(E.INTERRUPTED, 'Receipt transport closed; recover by request_id.');
      const result: ActionReceipt = job.receipt ?? {
        state: J.RUNNING,
        job_id: job.id,
        ...(job.reservation ? { phase: 'waiting_for_body' } : {}),
        ...(job.plan ? { plan_id: job.plan.id, plan_rev: job.plan.rev, plan_state: job.plan.state } : {}),
      };
      if (!job.receipt) job.synced = false;
      let outResult: ActionReceipt = result;
      if (result.final_event_seq) {
        outResult = (isCompact ? job.compactReceipt : result) ?? result;
        this.recordDelivery(outResult);
        this.recordSyncReceipt(receiptKey, result);
      }
      const pendingQueries = listPendingQueries();
      const blockingOrder =
        pendingQueries.find((q) => q.owner_intent === 'stop') ??
        pendingQueries.find((q) => q.owner_intent === 'directive');
      const finalPendingSeq = blockingOrder?.seq;
      return {
        ...outResult,
        ...(finalPendingSeq !== undefined ? { owner_query_pending: finalPendingSeq } : {}),
        ...(pendingQueries.length > 0 ? { pending_queries: pendingQueries } : {}),
        ...renderRuntime(),
      };
    } catch (err) {
      if (job.erroredCounted) {
        if (_callMeta) _callMeta.countScriptError = false;
      } else if (!job.receipt) {
        job.callErrored = true;
      }
      throw err;
    } finally {
      clearTimeout(timer);
      offQuery?.();
      if (onAbort) signal?.removeEventListener('abort', onAbort);
    }
  }

  async _dispatchCall(
    name: string,
    rawArgs: unknown = {},
    {
      client = 'local',
      signal,
      delivered,
      deliveredQuerySeqs,
      receiptSource,
      desktopCompact,
      stateAck,
      onEnvelope,
      requestId = null,
      _callMeta,
    }: DaemonCallOptions = {},
  ): Promise<unknown> {
    const parsedInvocation = checkArgs(name, rawArgs);
    const args = asRecord(rawArgs) ?? {};
    const isCompact = Boolean(desktopCompact ?? this.desktopCompact);
    const renderRuntime = this._buildRenderRuntime(client, args, isCompact, stateAck, onEnvelope);

    if (name === 'status') {
      const planId = asString(args.plan_id);
      const jobId = asString(args.job_id);
      if (planId !== undefined) return this.planRunner.planStatus(this.planRunner.getPlan(planId));
      if (jobId !== undefined) this.metrics.recordRecoveryLookup();
      return this.status(jobId, args.metrics === true, args.capabilities === true, { desktopCompact: isCompact });
    }
    if (name === 'memory') {
      const action = asString(args.action) ?? '';
      const isReadMemory =
        ['recall', 'world_get', 'project_status', 'knowledge_search'].includes(action) ||
        (action === 'commitments' && (!args.op || args.op === 'list'));
      if (!isReadMemory && this.controller && this.controller !== client) {
        throw new ContractError(E.BODY_BUSY, 'Another attached driver holds control.');
      }
      return handleMemoryCall(this._memoryCtx, args);
    }
    if (name === 'blueprint') {
      const action = asString(args.action) ?? '';
      const isReadBlueprint = ['list', 'inspect', 'materials'].includes(action);
      if (!isReadBlueprint && this.controller && this.controller !== client) {
        throw new ContractError(E.BODY_BUSY, 'Another attached driver holds control.');
      }
      return handleBlueprintCall(
        {
          blueprintManager: this.blueprintManager,
          getBody: () => this.body,
          getWorldKey: () => this._activeWorldKey(),
        },
        args,
      );
    }
    if (name === 'get_events') {
      return this._dispatchGetEvents(client, args, { signal, delivered, deliveredQuerySeqs, receiptSource, isCompact }, renderRuntime);
    }
    if (this.controller && this.controller !== client && name !== 'stop') {
      throw new ContractError(E.BODY_BUSY, 'Another attached driver holds control.');
    }
    if (name === 'connect') {
      const pending = this.connect(asString(args.profile) ?? '', { requestId });
      this.controller = client;
      try {
        await pending;
        return this.status();
      } catch (err) {
        if (this.controller === client) this.controller = null;
        throw err;
      }
    }
    if (name === 'disconnect') return this.disconnect({ requestId });
    if (name === 'stop') return this._dispatchStop(args, requestId);
    if (name === 'say') return this._dispatchSay(client, args);
    return this._dispatchRunScript(client, name, args, parsedInvocation, { signal, deliveredQuerySeqs, receiptSource, isCompact, _callMeta }, renderRuntime);
  }

  async close(): Promise<void> {
    this._closed = true;
    this._cancelPendingOwnerAcks({ clearAll: true });
    this._clearReconnectTimer();
    this.events.close();
    await this.disconnect();
    this._wakePhaseWaiters();
    await this.runner?.close?.();
    await this.memoryStore?.flush?.();
    await this.metrics.flushNow(() => this.metricsSnapshot({ includeDiagnosis: false }));
    await this.trace.close();
    this._unbindBody();
  }
}
