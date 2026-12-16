import { randomUUID } from 'node:crypto';
import { AUTONOMY_TIERS, LIMITS, normalizeError } from '../contracts/index.js';
import { CommandPolicy, OwnerRegistry } from '../policy/index.js';
import { MineflayerAdapter } from '../body/index.js';
import { ScriptRunner } from '../runner/index.js';
import type { DaemonExecutionState } from './daemon-host.js';
import {
  activeWorldKey,
  activeWorldScope,
  handleContainerObserved,
  hasPendingOwnerDirective,
  type MemoryToolContext,
} from './memory-tool-handler.js';
import {
  type ActionReceipt,
  type CombatTrack,
  type CommandPolicyLike,
  type DaemonBodyPortLike,
  type DaemonEventRecord,
  type DaemonRunnerLike,
  type JobQueueEntry,
  type JobRecord,
  type OwnerRegistryLike,
  type PlanRecord,
  type ProfileMetaLike,
  type ReconnectConfig,
  type SnapshotLike,
  type TacticalFrameLike,
  type UnknownRecord,
} from './types.js';
import { createSupportServices, type ReflexAdapter, type SupportServices } from './core/support-wiring.js';
import { createExecutionSubsystems, type ExecutionSubsystems } from './core/execution-wiring.js';
import {
  SessionCoordinator,
  type ProfileMetaInput,
  type ProfileServiceBundle,
  type SessionGuard,
} from './core/session-coordinator.js';
import { StateSyncController } from './core/state-sync.js';
import { McpToolRouter, type DaemonCallOptions } from './core/mcp-tool-router.js';

export type { DaemonCallOptions, ProfileMetaInput, ProfileServiceBundle, SessionGuard };

const REFLEX_FAST_SETTLE_MS = 250;
const BODY_RESERVATION_MS = 30_000;

export interface DaemonCoreOptions {
  body?: DaemonBodyPortLike;
  runner?: DaemonRunnerLike;
  commandPolicy?: CommandPolicyLike;
  owners?: OwnerRegistryLike;
  profiles?: Iterable<string> | Map<string, ProfileMetaLike>;
  profileMeta?: ProfileMetaInput;
  resolveProfileServices?: ((profile: string) => ProfileServiceBundle | null | undefined) | null;
  beforeConnect?: ((profile: string) => Promise<void> | void) | null;
  reconnect?: boolean | Partial<ReconnectConfig> | null;
  syncWaitMs?: number;
  asyncLowWaterDelayMs?: number;
  reflexAdmissionWaitMs?: number;
  bodyReservationMs?: number;
  eventLog?: SupportServices['events'];
  cleanupMs?: number;
  metricsPath?: string | null;
  metrics?: SupportServices['metrics'];
  tracePath?: string | null;
  trace?: SupportServices['trace'];
  desktopCompact?: boolean;
  ambientChat?: boolean;
  ambientCooldownMs?: number;
  ownerAwayThresholdMs?: number;
  playbookOverrideDir?: string;
  overrideDir?: string;
  memoryDir?: string | null;
  memoryStore?: SupportServices['memoryStore'] | null;
  sharedMemoryStore?: SupportServices['sharedMemoryStore'] | null;
  clock?: () => number;
}

export class DaemonCore {
  body: DaemonBodyPortLike;
  runner: DaemonRunnerLike;
  commandPolicy: CommandPolicyLike;
  owners: OwnerRegistryLike;
  profiles: Set<string>;
  profileMeta: ProfileMetaInput;
  resolveProfileServices: ((profile: string) => ProfileServiceBundle | null | undefined) | null;
  beforeConnect: ((profile: string) => Promise<void> | void) | null;
  events: SupportServices['events'];
  desktopCompact: boolean;
  playbookOverrideDir: string | undefined;
  asyncLowWaterDelayMs: number;
  reflexAdmissionWaitMs: number;
  bodyReservationMs: number;
  maxQueueDepth: number;
  reconnectConfig: ReconnectConfig | null;
  syncWaitMs: number;
  metrics: SupportServices['metrics'];
  trace: SupportServices['trace'];
  recordPhase: (phase: string, ms: unknown) => void;
  arbiter: SupportServices['arbiter'];
  stopLatch: SupportServices['stopLatch'];
  reflex: ReflexAdapter;
  ownerChat: SupportServices['ownerChat'];
  ownerProposals: SupportServices['ownerProposals'];
  worldProtectionStore: SupportServices['worldProtectionStore'];
  memoryStore: SupportServices['memoryStore'];
  sharedMemoryStore: SupportServices['sharedMemoryStore'];
  sharedMemoryCurator: SupportServices['sharedMemoryCurator'];
  sharedMemoryRecall: ExecutionSubsystems['sharedMemoryRecall'];
  blueprintManager: SupportServices['blueprintManager'];
  projectManager: SupportServices['projectManager'];
  smeltWatch: SupportServices['smeltWatch'];
  enrouteDetour: ExecutionSubsystems['enrouteDetour'];
  enrouteProposals: ExecutionSubsystems['enrouteProposals'];
  missionSupervisor: ExecutionSubsystems['missionSupervisor'];
  instanceId: string;
  jobs: Map<string, JobRecord>;
  plans: Map<string, PlanRecord>;
  jobQueue: JobQueueEntry[];

  readonly execState: DaemonExecutionState;
  readonly reflexOrchestrator: ExecutionSubsystems['reflexOrchestrator'];
  readonly planRunner: ExecutionSubsystems['planRunner'];
  readonly jobQueueManager: ExecutionSubsystems['jobQueueManager'];
  readonly sessionCoordinator: SessionCoordinator;
  readonly stateSync: StateSyncController;
  readonly mcpToolRouter: McpToolRouter;
  private readonly _memoryCtx: MemoryToolContext;
  private readonly _getActiveDetour: ExecutionSubsystems['getActiveDetour'];
  private readonly _listSessionTodos: ExecutionSubsystems['listSessionTodos'];
  private _pendingRequestId: string | null = null;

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
    beforeConnect = null,
    reconnect = false,
    syncWaitMs = LIMITS.RUN_SCRIPT_SYNC_WAIT_MS,
    asyncLowWaterDelayMs = 1500,
    reflexAdmissionWaitMs = REFLEX_FAST_SETTLE_MS,
    bodyReservationMs = BODY_RESERVATION_MS,
    eventLog,
    cleanupMs,
    metricsPath = null,
    metrics,
    tracePath = null,
    trace,
    desktopCompact = false,
    ambientChat = true,
    ambientCooldownMs,
    ownerAwayThresholdMs,
    playbookOverrideDir,
    overrideDir,
    memoryDir = process.env.GEMINI_OVO_MEMORY_DIR ?? null,
    memoryStore = null,
    sharedMemoryStore = null,
    clock,
  }: DaemonCoreOptions = {}) {
    this.body = body;
    this.runner = runner;
    this.commandPolicy = commandPolicy;
    this.owners = owners;
    this.profiles = profiles instanceof Map ? new Set(profiles.keys()) : new Set(profiles);
    this.profileMeta = profileMeta ?? (profiles instanceof Map ? profiles : null);
    this.resolveProfileServices = resolveProfileServices;
    this.beforeConnect = beforeConnect;
    this.desktopCompact = Boolean(desktopCompact);
    this.playbookOverrideDir = playbookOverrideDir ?? overrideDir ?? process.env.GEMINI_OVO_PLAYBOOK_OVERRIDE_DIR ?? undefined;
    this.asyncLowWaterDelayMs = Number.isFinite(asyncLowWaterDelayMs) && asyncLowWaterDelayMs >= 0 ? asyncLowWaterDelayMs : 1500;
    this.reflexAdmissionWaitMs =
      Number.isFinite(reflexAdmissionWaitMs) && reflexAdmissionWaitMs >= 0
        ? Math.min(reflexAdmissionWaitMs, REFLEX_FAST_SETTLE_MS)
        : REFLEX_FAST_SETTLE_MS;
    this.bodyReservationMs = Number.isFinite(bodyReservationMs) && bodyReservationMs >= 0 ? bodyReservationMs : BODY_RESERVATION_MS;
    this.maxQueueDepth = LIMITS.RUN_SCRIPT_MAX_QUEUE_DEPTH;
    this.syncWaitMs = Math.min(syncWaitMs, LIMITS.RUN_SCRIPT_SYNC_WAIT_MS);
    this.instanceId = randomUUID();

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

    const services = createSupportServices({
      body,
      eventLog,
      cleanupMs,
      metricsPath,
      metrics,
      tracePath,
      trace,
      memoryDir,
      memoryStore,
      sharedMemoryStore,
      ambientChat,
      ambientCooldownMs,
      ownerAwayThresholdMs,
      getBody: () => this.body,
      getOwners: () => this.owners,
      getCommandPolicy: () => this.commandPolicy,
      getEpoch: () => this.sessionCoordinator.guard.epoch,
      getState: () => this.sessionCoordinator.guard.state,
      getProfile: () => this.sessionCoordinator.guard.profile,
      getProfileMeta: (prof) => this.sessionCoordinator.getProfileMeta(prof),
      getActiveJob: () => this.execState.active,
      getJobRequestId: (jobId) => this.execState.jobs.get(jobId)?.requestId ?? this._pendingRequestId ?? null,
      isClosed: () => this.sessionCoordinator.guard.closed,
      isDisconnecting: () => Boolean(this.sessionCoordinator.guard.disconnecting),
      isReflexTransition: () => Boolean(this.reflexOrchestrator?._reflexTransition),
      getLastIssue: () =>
        this.execState.lastIssueReason ? { reason: this.execState.lastIssueReason, at: this.execState.lastIssueAt } : null,
      activeWorldKey: () => this._activeWorldKey(),
      wakeAdmissionWaiters: () => this.sessionCoordinator?.wakeAdmissionWaiters(),
      drainOrphanedQueuedReflex: () => this.reflexOrchestrator?.drainOrphanedQueuedReflex?.(),
      clock: clock ?? eventLog?.clock,
      hasPendingOwnerDirective: () => this._hasPendingOwnerDirective(),
      isPlanCurrent: (planId, planRev) => {
        const p = this.execState.plans.get(planId);
        return Boolean(p && p.rev === planRev && p.state !== 'cancelled');
      },
    });
    this.events = services.events;
    this.metrics = services.metrics;
    this.trace = services.trace;
    this.recordPhase = services.recordPhase;
    this.arbiter = services.arbiter;
    this.stopLatch = services.stopLatch;
    this.reflex = services.reflex;
    this.memoryStore = services.memoryStore;
    this.sharedMemoryStore = services.sharedMemoryStore;
    this.sharedMemoryCurator = services.sharedMemoryCurator;
    this.blueprintManager = services.blueprintManager;
    this.projectManager = services.projectManager;
    this.smeltWatch = services.smeltWatch;
    this.ownerChat = services.ownerChat;
    this.ownerProposals = services.ownerProposals;
    this.worldProtectionStore = services.worldProtectionStore;

    this.onDrop = (pkt?: UnknownRecord) => this.stateSync.handleDrop(pkt);
    this.onContainerObserved = (pkt: UnknownRecord = {}) => handleContainerObserved(this._memoryCtx, pkt);
    this.onEquipmentChange = () => this.stateSync.handleEquipmentChange();
    this.onServerInventory = (pkt?: UnknownRecord) => this.stateSync.handleServerInventory(pkt);
    this.onChat = (msg: UnknownRecord) => this.stateSync.handleChat(msg);
    this.onVitalTrapped = (evt?: UnknownRecord) => this.stateSync.handleVitalTrapped(evt);
    this.onReadiness = (e?: UnknownRecord) => this.stateSync.handleReadiness(e);
    this.onLifecycle = (e?: UnknownRecord) => this.sessionCoordinator.handleLifecycle(e);
    this.onNoise = (evt?: UnknownRecord) => this.stateSync.handleNoise(evt);
    this.onFallWater = (report?: UnknownRecord) => this.stateSync.handleFallWater(report);
    this.onBodyTrace = (ev?: UnknownRecord) => this.stateSync.handleBodyTrace(ev);
    this.onRunnerTrace = (ev?: Record<string, unknown>) => this.stateSync.handleRunnerTrace(ev);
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

    this.stateSync = new StateSyncController({
      instanceId: this.instanceId,
      desktopCompact: this.desktopCompact,
      execState: this.execState,
      services,
      getBody: () => this.body,
      getOwners: () => this.owners,
      getCommandPolicy: () => this.commandPolicy,
      getEpoch: () => this.sessionCoordinator.guard.epoch,
      getState: () => this.sessionCoordinator.guard.state,
      getProfile: () => this.sessionCoordinator.guard.profile,
      getController: () => this.sessionCoordinator.guard.controller,
      setController: (client) => {
        this.sessionCoordinator.guard.controller = client;
      },
      isClosed: () => this.sessionCoordinator.guard.closed,
      isDisconnecting: () => Boolean(this.sessionCoordinator.guard.disconnecting),
      getPendingRequestId: () => this._pendingRequestId,
      getMemoryCtx: () => this._memoryCtx,
      profileHints: () => this.sessionCoordinator.profileHints(),
      activeWorldKey: () => this._activeWorldKey(),
      listQueuedJobs: () => this.jobQueueManager.listQueuedJobs(),
      getActiveDetour: () => this._getActiveDetour?.() ?? null,
      listSessionTodos: () => this._listSessionTodos?.() ?? [],
      wakeAdmissionWaiters: () => this.sessionCoordinator.wakeAdmissionWaiters(),
      executeLocalOwnerHalt: (event, msg) => this.sessionCoordinator.executeLocalOwnerHalt(event, msg),
      pauseQueue: (reason, opts) => this.jobQueueManager.pauseQueue(reason, opts),
      requestOwnerSoftYield: (job, event, msg) => this.jobQueueManager.requestOwnerSoftYield(job, event, msg),
    });

    this.sessionCoordinator = new SessionCoordinator({
      execState: this.execState,
      services,
      profiles: this.profiles,
      profileMeta: this.profileMeta,
      resolveProfileServices: this.resolveProfileServices,
      beforeConnect: this.beforeConnect,
      reconnectConfig: reconnect,
      getBody: () => this.body,
      setBody: (nextBody) => {
        this.body = nextBody;
      },
      getOwners: () => this.owners,
      setOwners: (nextOwners) => {
        this.owners = nextOwners;
      },
      setCommandPolicy: (nextPolicy) => {
        this.commandPolicy = nextPolicy;
      },
      isForegroundReserved: () => this._isForegroundReserved(),
      activeWorldKey: (prof, explicit) => this._activeWorldKey(prof, explicit),
      activeProtectionWorldScope: (prof, explicit) => this._activeProtectionWorldScope(prof, explicit),
      hasRepliedQuery: (seq) => this.stateSync.hasRepliedQuery(seq),
      clearDiscardedDrops: () => this.stateSync.clearDiscardedDrops(),
      status: () => this.stateSync.status(),
      cancelJob: (job, opts) => this.jobQueueManager.cancel(job, opts),
      clearJobQueue: (reason) => this.jobQueueManager.clearJobQueue(reason),
      cancelPlan: (plan) => this.planRunner.cancelPlan(plan),
      clearWorkAndReturnIntent: (reason, opts) => this.reflexOrchestrator.clearWorkAndReturnIntent(reason, opts),
      clearAllAnchors: () => this.reflexOrchestrator.clearAllAnchors(),
      syncProfileAnchorsAndPolicy: (prof) => this.reflexOrchestrator.syncProfileAnchorsAndPolicy(prof),
      syncDimension: (dim) => this.reflexOrchestrator.syncDimension(dim),
      autonomyStacks: () => this.reflexOrchestrator.autonomyStacks(),
      resumePausedLeaseIfIdle: () => this.reflexOrchestrator.resumePausedLeaseIfIdle(),
      onEpochReset: (lifecycleEvent?: string) => {
        if (lifecycleEvent === undefined) {
          this.sharedMemoryRecall?.resetForSession?.();
        } else {
          this.sharedMemoryRecall?.clearPendingCandidate?.();
        }
        const nextEpoch = this.sessionCoordinator.guard.epoch + 1;
        this.enrouteDetour?.onDisconnect(nextEpoch);
        this.enrouteProposals?.onDisconnect(nextEpoch);
      },
      onStop: (gen) => {
        this.enrouteDetour?.onStop('stop', gen);
        this.enrouteProposals?.onStop('stop', gen);
      },
      listeners: {
        onChat: this.onChat,
        onLifecycle: this.onLifecycle,
        onReadiness: this.onReadiness,
        onNoise: this.onNoise,
        onReflex: this.onReflex,
        onVitalTrapped: this.onVitalTrapped,
        onDrop: this.onDrop,
        onContainerObserved: this.onContainerObserved,
        onServerInventory: this.onServerInventory,
        onEquipmentChange: this.onEquipmentChange,
        onFallWater: this.onFallWater,
        onBodyTrace: this.onBodyTrace,
      },
    });
    this.reconnectConfig = this.sessionCoordinator.reconnectConfig;

    const recordOverrideLoaded = (details: Array<{ name: string; path: string; sha256: string }>) => {
      if (!Array.isArray(details) || details.length === 0) return;
      this.trace.record({
        cat: 'queue',
        event: 'playbook_override_loaded',
        level: 'warn',
        ok: true,
        detail: { count: details.length, overrides: details.map((d) => ({ name: d.name, sha256: d.sha256 })) },
      });
    };
    if (this.runner && typeof this.runner === 'object' && 'onOverrideLoaded' in this.runner) {
      const prevOnOverride = typeof this.runner.onOverrideLoaded === 'function' ? this.runner.onOverrideLoaded : null;
      this.runner.onOverrideLoaded = (details: Array<{ name: string; path: string; sha256: string }>) => {
        recordOverrideLoaded(details);
        prevOnOverride?.(details);
      };
    }
    if (this.runner && typeof this.runner === 'object') {
      const prevOnTrace = typeof this.runner.onTrace === 'function' ? this.runner.onTrace : null;
      this.runner.onTrace = (ev: Record<string, unknown>) => {
        this.onRunnerTrace(ev);
        prevOnTrace?.(ev);
      };
      if (this.runner.engine && typeof this.runner.engine === 'object' && !this.runner.engine.onTrace) {
        this.runner.engine.onTrace = (ev: Record<string, unknown>) => this.onRunnerTrace(ev);
      }
    }

    const subsystems = createExecutionSubsystems({
      execState: this.execState,
      services,
      getBody: () => this.body,
      getOwners: () => this.owners,
      getRunner: () => this.runner,
      getCommandPolicy: () => this.commandPolicy,
      getProfile: () => this.sessionCoordinator.guard.profile,
      getProfileMeta: (prof) => this.sessionCoordinator.getProfileMeta(prof),
      profileHints: (meta) => this.sessionCoordinator.profileHints(meta),
      getPlaybookOverrideDir: () => this.playbookOverrideDir,
      getInstanceId: () => this.instanceId,
      getEpoch: () => this.sessionCoordinator.guard.epoch,
      getState: () => this.sessionCoordinator.guard.state,
      getController: () => this.sessionCoordinator.guard.controller,
      isClosed: () => this.sessionCoordinator.guard.closed,
      isDisconnecting: () => Boolean(this.sessionCoordinator.guard.disconnecting),
      getBodyReservationMs: () => this.bodyReservationMs,
      isForegroundReserved: () => this._isForegroundReserved(),
      getProcessedAfter: (client) => this.stateSync.getProcessedAfter(client),
      hasRepliedQuery: (seq) => this.stateSync.hasRepliedQuery(seq),
      ready: () => this.sessionCoordinator.ready(),
      assertOwnerHaltAcked: (ackSeq) => this.sessionCoordinator.assertOwnerHaltAcked(ackSeq),
      activeWorldKey: (prof, explicit) => this._activeWorldKey(prof, explicit),
      hasPendingOwnerDirective: (ackSeq) => this._hasPendingOwnerDirective(ackSeq),
      getLatestDrainAckSeq: () => this.stateSync.getLatestDrainAckSeq(),
      resumeAutonomy: () => this.sessionCoordinator.resumeAutonomy(),
      rememberDiscardedDrops: (ids, item, count) => this.stateSync.rememberDiscardedDrops(ids, item, count),
      finalizeCombatTrack: (track, resOrErr, opts) => this.stateSync.finalizeCombatTrack(track, resOrErr, opts),
      tacticalFrame: () => this.stateSync.tacticalFrame(),
      compactRuntimeSnapshot: () => this.stateSync.compactRuntimeSnapshot(),
      getRequestSignature: (id) => this.stateSync.getRequestSignature(id),
      unresolvedWrites: this.stateSync.unresolvedWrites,
      pruneJobs: () => this.stateSync.pruneJobs(),
      metricsSnapshot: (opts) => this.stateSync.metricsSnapshot(opts),
      wakeAdmissionWaiters: () => this.sessionCoordinator.wakeAdmissionWaiters(),
      waitReflexRecoveryStep: (maxMs, sig) => this.sessionCoordinator.waitReflexRecoveryStep(maxMs, sig),
      onReflexDispatch: (payload) => {
        void this.onReflex(payload);
      },
      recordOverrideLoaded,
      clock: clock ?? eventLog?.clock,
    });
    this.missionSupervisor = subsystems.missionSupervisor;
    this.enrouteDetour = subsystems.enrouteDetour;
    this.enrouteProposals = subsystems.enrouteProposals;
    this._getActiveDetour = subsystems.getActiveDetour;
    this._listSessionTodos = subsystems.listSessionTodos;
    this._memoryCtx = subsystems.memoryCtx;
    this.sharedMemoryRecall = subsystems.sharedMemoryRecall;
    this.reflexOrchestrator = subsystems.reflexOrchestrator;
    this.planRunner = subsystems.planRunner;
    this.jobQueueManager = subsystems.jobQueueManager;

    this.mcpToolRouter = new McpToolRouter({
      instanceId: this.instanceId,
      desktopCompact: this.desktopCompact,
      maxQueueDepth: this.maxQueueDepth,
      syncWaitMs: this.syncWaitMs,
      asyncLowWaterDelayMs: this.asyncLowWaterDelayMs,
      reflexAdmissionWaitMs: this.reflexAdmissionWaitMs,
      execState: this.execState,
      services,
      planRunner: this.planRunner,
      getBody: () => this.body,
      getOwners: () => this.owners,
      getProfileMeta: (prof) => this.sessionCoordinator.getProfileMeta(prof),
      getCommandPolicy: () => this.commandPolicy,
      getEpoch: () => this.sessionCoordinator.guard.epoch,
      getState: () => this.sessionCoordinator.guard.state,
      getController: () => this.sessionCoordinator.guard.controller,
      setController: (client) => {
        this.sessionCoordinator.guard.controller = client;
      },
      setPendingRequestId: (id) => {
        this._pendingRequestId = id;
      },
      getPendingRequestId: () => this._pendingRequestId,
      getMemoryCtx: () => this._memoryCtx,
      activeWorldKey: () => this._activeWorldKey(),
      ready: () => this.sessionCoordinator.ready(),
      status: (jobId, incM, incC, opts) => this.stateSync.status(jobId, incM, incC, opts),
      connect: (prof, opts) => this.sessionCoordinator.connect(prof, opts),
      disconnect: (opts) => this.sessionCoordinator.disconnect(opts),
      metricsSnapshot: (opts) => this.stateSync.metricsSnapshot(opts),
      once: (id, sig, fn, onReuse) => this.stateSync.once(id, sig, fn, onReuse),
      hasRequest: (id) => this.stateSync.hasRequest(id),
      isUnresolvedPoolFull: () => this.stateSync.isUnresolvedPoolFull(),
      buildRenderRuntime: (client, args, isCompact, stateAck, onEnvelope) =>
        this.stateSync.buildRenderRuntime(client, args, isCompact, stateAck, onEnvelope),
      advanceProcessedAfter: (client, seq) => this.stateSync.advanceProcessedAfter(client, seq),
      getProcessedAfter: (client) => this.stateSync.getProcessedAfter(client),
      recordAckedReceipts: (src, delivered) => this.stateSync.recordAckedReceipts(src, delivered),
      isReceiptAckedForSource: (src, jobId, seq) => this.stateSync.isReceiptAckedForSource(src, jobId, seq),
      recordAckedQueries: (src, seqs) => this.stateSync.recordAckedQueries(src, seqs),
      isQueryAckedForSource: (src, seq) => this.stateSync.isQueryAckedForSource(src, seq),
      hasRepliedQuery: (seq) => this.stateSync.hasRepliedQuery(seq),
      rememberRepliedQuery: (seq) => this.stateSync.rememberRepliedQuery(seq),
      takeChatReceivedAt: (seq) => this.stateSync.takeChatReceivedAt(seq),
      advanceLastPlainSayQuerySeq: (seq) => this.stateSync.advanceLastPlainSayQuerySeq(seq),
      recordSyncReceipt: (src, receipt) => this.stateSync.recordSyncReceipt(src, receipt),
      recordDelivery: (receipt, opts) => this.stateSync.recordDelivery(receipt, opts),
      assertOwnerHaltAcked: (ackSeq) => this.sessionCoordinator.assertOwnerHaltAcked(ackSeq),
      executeLocalOwnerHalt: (ev, msg) => this.sessionCoordinator.executeLocalOwnerHalt(ev, msg),
      syncStopLatch: (method, now, meta) => this.sessionCoordinator.syncStopLatch(method, now, meta),
      wakeAdmissionWaiters: () => this.sessionCoordinator.wakeAdmissionWaiters(),
      waitReflexRecoveryStep: (maxMs, sig) => this.sessionCoordinator.waitReflexRecoveryStep(maxMs, sig),
      hasReflexTransition: () => Boolean(this.reflexOrchestrator._reflexTransition),
      bodyNeedsAdmissionWait: () => this.reflexOrchestrator.bodyNeedsAdmissionWait(),
      clearWorkAndReturnIntent: (reason) => this.reflexOrchestrator.clearWorkAndReturnIntent(reason),
      onJobStopped: (jobId) => {
        this.enrouteDetour?.onJobCancelled(jobId);
        this.enrouteProposals?.onJobCancelled(jobId);
      },
      handleQueueControl: (action, opts) => this.jobQueueManager.handleQueueControl(action, opts),
      startJob: (inv, opts) => this.jobQueueManager.startJob(inv, opts),
      enqueueJob: (inv, opts) => this.jobQueueManager.enqueueJob(inv, opts),
      replaceQueuedJob: (id, inv, opts) => this.jobQueueManager.replaceQueuedJob(id, inv, opts),
      removeQueuedAt: (idx, reason) => this.jobQueueManager.removeQueuedAt(idx, reason),
      clearJobQueue: (reason) => this.jobQueueManager.clearJobQueue(reason),
      cancelJob: (job, opts) => this.jobQueueManager.cancel(job, opts),
      scheduleAsyncLowWater: (job, delayMs) => this.jobQueueManager.scheduleAsyncLowWater(job, delayMs),
    });

    this.sessionCoordinator.bindBody(body);
  }

  // Unified session & state accessors preserving 100% DaemonCore public & test API
  get epoch(): number { return this.sessionCoordinator.guard.epoch; }
  set epoch(value: number) { this.sessionCoordinator.guard.epoch = value; }
  get state(): string { return this.sessionCoordinator.guard.state; }
  set state(value: string) { this.sessionCoordinator.guard.state = value; }
  get profile(): string | null | undefined { return this.sessionCoordinator.guard.profile; }
  set profile(value: string | null | undefined) { this.sessionCoordinator.guard.profile = value; }
  get controller(): string | null { return this.sessionCoordinator.guard.controller; }
  set controller(value: string | null) { this.sessionCoordinator.guard.controller = value; }
  get connecting(): Promise<UnknownRecord> | null | undefined { return this.sessionCoordinator.guard.connecting; }
  set connecting(value: Promise<UnknownRecord> | null | undefined) { this.sessionCoordinator.guard.connecting = value; }
  get disconnecting(): Promise<UnknownRecord> | null | undefined { return this.sessionCoordinator.guard.disconnecting; }
  set disconnecting(value: Promise<UnknownRecord> | null | undefined) { this.sessionCoordinator.guard.disconnecting = value; }
  get _cleanupChain(): Promise<void> { return this.sessionCoordinator.guard.cleanupChain; }
  set _cleanupChain(value: Promise<void>) { this.sessionCoordinator.guard.cleanupChain = value; }
  get _reconnectTimer(): ReturnType<typeof setTimeout> | null { return this.sessionCoordinator.guard.reconnectTimer; }
  set _reconnectTimer(value: ReturnType<typeof setTimeout> | null) { this.sessionCoordinator.guard.reconnectTimer = value; }
  get _reconnectAttempts(): number { return this.sessionCoordinator.guard.reconnectAttempts; }
  set _reconnectAttempts(value: number) { this.sessionCoordinator.guard.reconnectAttempts = value; }
  get _closed(): boolean { return this.sessionCoordinator.guard.closed; }
  set _closed(value: boolean) { this.sessionCoordinator.guard.closed = value; }
  get _boundBody(): DaemonBodyPortLike | null { return this.sessionCoordinator.guard.boundBody; }
  set _boundBody(value: DaemonBodyPortLike | null) { this.sessionCoordinator.guard.boundBody = value; }

  /**
   * @deprecated Owned by `StateSyncController`. Use `recordDelivery()` instead of reading or mutating this set directly.
   * Retained with live reference semantics for external compatibility until a major release confirms no external consumers.
   */
  get deliveredJobs() { return this.stateSync.deliveredJobs; }
  /**
   * @deprecated Owned by `StateSyncController`. Use `recordSyncReceipt()`, `clearReceiptSource()`, and `detach()` instead.
   * Retained with live reference semantics for external compatibility until a major release confirms no external consumers.
   */
  get issuedSyncReceipts() { return this.stateSync.issuedSyncReceipts; }
  /**
   * @deprecated Owned by `StateSyncController`. Use `stateSync.recordAckedReceipts()`, `stateSync.isReceiptAckedForSource()`, `clearReceiptSource()`, and `detach()` instead.
   * Retained with live reference semantics for external compatibility until a major release confirms no external consumers.
   */
  get ackedReceiptsBySource() { return this.stateSync.ackedReceiptsBySource; }
  /**
   * @deprecated Owned by `StateSyncController`. Use `stateSync.recordAckedQueries()`, `stateSync.isQueryAckedForSource()`, `stateSync.getLatestDrainAckSeq()`, `clearReceiptSource()`, and `detach()` instead.
   * Retained with live reference semantics for external compatibility until a major release confirms no external consumers.
   */
  get ackedQueryWatermarkBySource() { return this.stateSync.ackedQueryWatermarkBySource; }
  /**
   * @deprecated Owned by `StateSyncController`. Use `once()` and `stateSync.hasRequest()` instead.
   * Retained with live reference semantics for external compatibility until a major release confirms no external consumers.
   */
  get requests() { return this.stateSync.requests; }
  /**
   * @deprecated Owned by `StateSyncController`. Use `runtime()` and `detach()` instead.
   * Retained with live reference semantics for external compatibility until a major release confirms no external consumers.
   */
  get trackers() { return this.stateSync.trackers; }
  /**
   * @deprecated Owned by `StateSyncController`. Use `advanceProcessedAfter()`, `getProcessedAfter()`, and `detach()` instead.
   * Retained with live reference semantics for external compatibility (and multi-client cursor inspection) until a major release confirms no external consumers.
   */
  get processedAfter() { return this.stateSync.processedAfter; }
  /**
   * @deprecated Internal state owned by `StateSyncController`. Use `stateSync.rememberDiscardedDrops()` and `stateSync.clearDiscardedDrops()` instead.
   * Retained with live reference semantics for external compatibility until a major release confirms no external consumers.
   */
  get _discardedDropIds() { return this.stateSync.discardedDropIds; }
  /**
   * @deprecated Internal state owned by `StateSyncController`. Use `stateSync.rememberRepliedQuery()` and `stateSync.hasRepliedQuery()` instead.
   * Retained with live reference semantics for external compatibility until a major release confirms no external consumers.
   */
  get _repliedQuerySeqs() { return this.stateSync.repliedQuerySeqs; }
  /**
   * @deprecated Internal state owned by `StateSyncController`. Use `stateSync.rememberChatReceivedAt()` and `stateSync.takeChatReceivedAt()` instead.
   * Retained with live reference semantics for external compatibility until a major release confirms no external consumers.
   */
  get _chatReceivedAt() { return this.stateSync.chatReceivedAt; }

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

  _isForegroundReserved(): boolean {
    return Boolean(
      this.execState.active ||
        (this.arbiter.lease && this.arbiter.lease.tier === AUTONOMY_TIERS.COGNITIVE_TASK && this.arbiter.lease.jobId !== 'reflex') ||
        (this.arbiter.pausedLease && this.arbiter.pausedLease.tier === AUTONOMY_TIERS.COGNITIVE_TASK && this.arbiter.pausedLease.jobId !== 'reflex') ||
        this.reflexOrchestrator._reflexTransition?.source === 'run_script',
    );
  }

  runReflex(payload?: UnknownRecord) { return this.reflexOrchestrator.runReflex(payload); }
  _syncProfileAnchorsAndPolicy(profile: string) { return this.reflexOrchestrator.syncProfileAnchorsAndPolicy(profile); }
  _parseReflexProposal(payload: unknown) { return this.reflexOrchestrator.parseReflexProposal(payload); }
  _activeWorldKey(profile: unknown = this.profile, explicit: string | null = null): string { return activeWorldKey(this._memoryCtx, profile, explicit); }
  _activeProtectionWorldScope(profile: unknown = this.profile, explicit: string | null = null) { return activeWorldScope(this._memoryCtx, profile, explicit); }
  _hasPendingOwnerDirective(clientAckSeq = 0): boolean { return hasPendingOwnerDirective(this._memoryCtx, clientAckSeq); }
  _observePlaybookAnchor(plan: PlanRecord, playbook: string, ret: unknown) { return this.planRunner.observePlaybookAnchor(plan, playbook, ret); }
  startJob(invocationOrCode: UnknownRecord | string, opts?: UnknownRecord) { return this.jobQueueManager.startJob(invocationOrCode, opts); }
  cancel(job: JobRecord, opts?: { preserveOverlay?: boolean; reason?: string }) { return this.jobQueueManager.cancel(job, opts); }
  _requestOwnerSoftYield(job: JobRecord | null | undefined, event: DaemonEventRecord | UnknownRecord | null | undefined, msg?: { name?: string | null }) { return this.jobQueueManager.requestOwnerSoftYield(job, event, msg); }
  _getProfileMeta(profile: string | null | undefined): ProfileMetaLike | null { return this.sessionCoordinator.getProfileMeta(profile); }
  _profileHints(meta?: ProfileMetaLike | null): UnknownRecord { return this.sessionCoordinator.profileHints(meta); }
  _bindBody(body: DaemonBodyPortLike | null | undefined): void { this.sessionCoordinator.bindBody(body); }
  _unbindBody(): void { this.sessionCoordinator.unbindBody(); }
  _syncStopLatch(method: 'stop' | 'cancelTask' | null, now = Date.now(), meta?: UnknownRecord): number { return this.sessionCoordinator.syncStopLatch(method, now, meta); }
  _executeLocalOwnerHalt(event: DaemonEventRecord | UnknownRecord | null | undefined, msg: UnknownRecord = {}): number { return this.sessionCoordinator.executeLocalOwnerHalt(event, msg); }
  setPhase(state: string): void { this.sessionCoordinator.setPhase(state); }
  readinessState(): string { return this.sessionCoordinator.readinessState(); }
  bumpEpoch(lifecycleEvent?: string): void { this.sessionCoordinator.bumpEpoch(lifecycleEvent); }
  ready(): void { this.sessionCoordinator.ready(); }
  connect(profile: string, opts?: { fromReconnect?: boolean; requestId?: string | null }): Promise<UnknownRecord> | UnknownRecord { return this.sessionCoordinator.connect(profile, opts); }
  disconnect(opts?: { preserveReconnect?: boolean; requestId?: string | null }): Promise<UnknownRecord> { return this.sessionCoordinator.disconnect(opts); }
  status(jobId?: string, includeMetrics = false, includeCapabilities = false, opts?: { desktopCompact?: boolean }): UnknownRecord { return this.stateSync.status(jobId, includeMetrics, includeCapabilities, opts); }
  metricsSnapshot(opts: UnknownRecord = {}): UnknownRecord { return this.stateSync.metricsSnapshot(opts); }
  runtime(client: string, opts: boolean | UnknownRecord = false, snapshot?: SnapshotLike | null): string { return this.stateSync.runtime(client, opts, snapshot); }
  detach(client: string): void { this.stateSync.detach(client); }
  clearReceiptSource(source: string): void { this.stateSync.clearReceiptSource(source); }
  advanceProcessedAfter(client: string, seq: number): void { this.stateSync.advanceProcessedAfter(client, seq); }
  getProcessedAfter(client: string): number { return this.stateSync.getProcessedAfter(client); }
  recordStdioMetrics(stdio: UnknownRecord | null | undefined): void { this.stateSync.recordStdioMetrics(stdio); }
  once<T>(id: string, signature: string, fn: () => T, onReuse?: () => void): T { return this.stateSync.once(id, signature, fn, onReuse); }
  recordSyncReceipt(sourceKey: string, receipt: ActionReceipt | null | undefined): void { this.stateSync.recordSyncReceipt(sourceKey, receipt); }
  recordDelivery(receipt: ActionReceipt, opts?: { autoAcked?: boolean; savedChars?: number }): void { this.stateSync.recordDelivery(receipt, opts); }
  _finalizeCombatTrack(track: CombatTrack | null, resOrErr: unknown = null, opts?: { checkHand?: boolean }): void { this.stateSync.finalizeCombatTrack(track, resOrErr, opts); }
  _compactRuntimeSnapshot(): UnknownRecord | null { return this.stateSync.compactRuntimeSnapshot(); }
  _tacticalFrame(): TacticalFrameLike | null { return this.stateSync.tacticalFrame(); }
  call(name: unknown, rawArgs: unknown = {}, opts: DaemonCallOptions = {}): Promise<unknown> { return this.mcpToolRouter.call(name, rawArgs, opts); }
  _dispatchCall(name: string, rawArgs: unknown = {}, opts: DaemonCallOptions = {}): Promise<unknown> { return this.mcpToolRouter.dispatchCall(name, rawArgs, opts); }

  refreshProfiles({
    profiles,
    activeServices = null,
    reconnectRequired = false,
  }: {
    profiles: Map<string, ProfileMetaLike>;
    activeServices?: { owners: OwnerRegistryLike; commandPolicy: CommandPolicyLike } | null;
    reconnectRequired?: boolean;
  }): UnknownRecord {
    this.profiles.clear();
    for (const key of profiles.keys()) this.profiles.add(key);
    if (this.profileMeta instanceof Map) {
      this.profileMeta.clear();
      for (const [k, v] of profiles.entries()) this.profileMeta.set(k, v);
    } else {
      this.profileMeta = new Map(profiles);
      this.sessionCoordinator.setProfileMeta(this.profileMeta);
    }
    const activeProfile = this.profile ?? null;
    if (activeServices) {
      this.owners = activeServices.owners;
      this.commandPolicy = activeServices.commandPolicy;
    }
    if (activeProfile && this.profiles.has(activeProfile) && this.state !== 'offline') {
      this._syncProfileAnchorsAndPolicy(activeProfile);
    }
    const ownerCount = typeof this.owners?.listOwners === 'function' ? this.owners.listOwners().length : null;
    return {
      ok: true,
      profiles: [...this.profiles],
      active_profile: activeProfile,
      state: this.state,
      ...(ownerCount !== null ? { active_owners_count: ownerCount } : {}),
      reconnect_required: Boolean(reconnectRequired),
    };
  }

  async close(): Promise<void> {
    this.sessionCoordinator.guard.closed = true;
    this.smeltWatch?.close?.();
    this.jobQueueManager?.cancelAsyncLowWater?.();
    this.sessionCoordinator.clearReconnectTimer();
    this.events.close();
    await this.disconnect();
    this.sessionCoordinator.wakePhaseWaiters();
    await this.runner?.close?.();
    await this.memoryStore?.flush?.();
    await this.worldProtectionStore?.flush?.();
    await this.sharedMemoryStore?.flush?.();
    await this.metrics.flushNow(() => this.metricsSnapshot({ includeDiagnosis: false }));
    await this.trace.close();
    this.sessionCoordinator.unbindBody();
  }
}
