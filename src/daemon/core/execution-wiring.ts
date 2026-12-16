import { safeBodyDimension } from '../body-accessors.js';
import type { DaemonExecutionState } from '../daemon-host.js';
import { EnrouteJourneyTracker } from '../enroute-detour.js';
import { EnrouteProposalController } from '../enroute-proposal.js';
import { buildActiveDetourSummary, wrapMissionSupervisorForEnrouteDetour } from '../enroute-detour-scheduler.js';
import { JobQueueManager } from '../job-queue-manager.js';
import {
  syncLiveContainersToMemory,
  type MemoryToolContext,
} from '../memory-tool-handler.js';
import { MissionSupervisor } from '../mission-supervisor.js';
import { PlanRunner, type PlanInvocation } from '../plan-runner.js';
import { syncWorldProtectionPolicy } from '../protection-tool-handler.js';
import { ReflexOrchestrator } from '../reflex-orchestrator.js';
import { SharedMemoryRecallController } from '../chat/shared-memory-recall.js';
import type {
  CombatTrack,
  CommandPolicyLike,
  DaemonBodyPortLike,
  DaemonRunnerLike,
  OwnerRegistryLike,
  ProfileMetaLike,
  TacticalFrameLike,
  UnknownRecord,
} from '../types.js';
import type { UnresolvedWriteLedger } from '../unresolved-writes.js';
import type { SupportServices } from './support-wiring.js';

export interface ExecutionWiringHost {
  execState: DaemonExecutionState;
  services: SupportServices;
  getBody: () => DaemonBodyPortLike;
  getOwners: () => OwnerRegistryLike;
  getRunner: () => DaemonRunnerLike;
  getCommandPolicy: () => CommandPolicyLike;
  getProfile: () => string | null | undefined;
  getProfileMeta: (profile: string | null | undefined) => ProfileMetaLike | null;
  profileHints: (meta?: ProfileMetaLike | null) => UnknownRecord;
  getPlaybookOverrideDir: () => string | undefined;
  getInstanceId: () => string;
  getEpoch: () => number;
  getState: () => string;
  getController: () => string | null;
  isClosed: () => boolean;
  isDisconnecting: () => boolean;
  getBodyReservationMs: () => number;
  isForegroundReserved: () => boolean;
  getProcessedAfter: (client: string | null | undefined) => number;
  hasRepliedQuery: (seq: number) => boolean;
  ready: () => void;
  assertOwnerHaltAcked: (ackSeq?: number) => void;
  activeWorldKey: (profile?: unknown, explicit?: string | null) => string;
  hasPendingOwnerDirective: (ackSeq?: number) => boolean;
  getLatestDrainAckSeq: () => number;
  resumeAutonomy: () => void;
  rememberDiscardedDrops: (ids: unknown, item?: unknown, count?: unknown) => void;
  finalizeCombatTrack: (track: CombatTrack | null, resOrErr?: unknown, opts?: { checkHand?: boolean }) => void;
  tacticalFrame: () => TacticalFrameLike | null;
  compactRuntimeSnapshot: () => UnknownRecord | null;
  getRequestSignature?: (id: string) => string | null;
  unresolvedWrites?: UnresolvedWriteLedger;
  pruneJobs: () => void;
  metricsSnapshot: (opts?: UnknownRecord) => UnknownRecord;
  wakeAdmissionWaiters: () => void;
  waitReflexRecoveryStep: (maxMs: number, signal?: AbortSignal) => Promise<void>;
  onReflexDispatch: (payload: UnknownRecord) => void;
  recordOverrideLoaded: (details: Array<{ name: string; path: string; sha256: string }>) => void;
  clock?: () => number;
}

export interface ExecutionSubsystems {
  missionSupervisor: MissionSupervisor;
  enrouteDetour: EnrouteJourneyTracker;
  enrouteProposals: EnrouteProposalController;
  getActiveDetour: () => UnknownRecord | null;
  listSessionTodos: () => UnknownRecord[];
  memoryCtx: MemoryToolContext;
  sharedMemoryRecall: SharedMemoryRecallController;
  reflexOrchestrator: ReflexOrchestrator;
  planRunner: PlanRunner;
  jobQueueManager: JobQueueManager;
}

export function createExecutionSubsystems(host: ExecutionWiringHost): ExecutionSubsystems {
  const { execState, services } = host;

  const missionSupervisor = new MissionSupervisor({
    getRunner: host.getRunner,
    getBody: host.getBody,
    getMemoryStore: () => services.memoryStore,
    getBlueprintManager: () => services.blueprintManager,
    getWorldKey: () => host.activeWorldKey(),
    getPolicy: () => {
      const profile = host.getProfile();
      const meta = profile ? host.getProfileMeta(profile) : null;
      const dim = safeBodyDimension(host.getBody());
      return {
        allowAutoDrop: meta?.allowAutoDrop !== undefined ? meta.allowAutoDrop : true,
        keepItems: Array.isArray(meta?.keepItems) ? [...meta.keepItems] : [],
        cheatShortcuts: Boolean(host.getCommandPolicy()?.cheatShortcuts),
        allowDiamondCraft: meta?.allowDiamondCraft === true,
        allowDimensionTravel: meta?.allowDimensionTravel === true,
        ...host.profileHints(),
        ...(profile && { worldProfile: profile }),
        ...(dim && { dimension: dim }),
      };
    },
    getOverrideDir: host.getPlaybookOverrideDir,
    onOverrideLoaded: host.recordOverrideLoaded,
  });

  const enrouteDetour = new EnrouteJourneyTracker();
  let reflexOrchestrator!: ReflexOrchestrator;
  let planRunner!: PlanRunner;
  let jobQueueManager!: JobQueueManager;
  const enrouteProposals = new EnrouteProposalController({
    getBody: host.getBody,
    getOwners: host.getOwners,
    getCommandPolicy: host.getCommandPolicy,
    getProfile: host.getProfile,
    getProfileMeta: host.getProfileMeta,
    getEpoch: host.getEpoch,
    arbiter: services.arbiter,
    events: services.events,
    ownerProposals: services.ownerProposals,
    enrouteDetour,
    stopLatch: services.stopLatch,
    smeltWatch: services.smeltWatch,
    getSharedMemoryRecall: () => sharedMemoryRecall,
    sharedMemoryStore: services.sharedMemoryStore,
    hasPendingOwnerDirective: host.hasPendingOwnerDirective,
    isReflexTransition: () => Boolean(reflexOrchestrator?._reflexTransition),
    activeWorldKey: host.activeWorldKey,
    clock: host.clock ?? services.events.clock,
  });

  const sharedMemoryRecall = new SharedMemoryRecallController({
    getBody: host.getBody,
    getOwners: host.getOwners,
    getCommandPolicy: host.getCommandPolicy,
    getProfile: host.getProfile,
    getProfileMeta: host.getProfileMeta,
    getState: host.getState,
    isClosed: host.isClosed,
    isDisconnecting: host.isDisconnecting,
    getActiveJob: () => execState.active,
    getStopLatch: () => services.stopLatch,
    getArbiter: () => services.arbiter,
    isReflexTransition: () => Boolean(reflexOrchestrator?._reflexTransition),
    isAmbientChatEnabled: () => services.ownerChat._isAmbientEnabled(),
    recordSpeech: (opts) => services.ownerChat.recordSpeech(opts),
    events: services.events,
    sharedMemoryStore: services.sharedMemoryStore,
    clock: host.clock ?? services.events.clock,
  });
  services.sharedMemoryStore.onForget((evt) => {
    sharedMemoryRecall.purgeForgotten(evt);
  });

  const memoryCtx: MemoryToolContext = {
    getBody: host.getBody,
    getOwners: host.getOwners,
    getProfile: host.getProfile,
    getProfileMeta: host.getProfileMeta,
    getEpoch: host.getEpoch,
    activeWorldKey: host.activeWorldKey,
    getState: host.getState,
    isClosed: host.isClosed,
    isDisconnecting: host.isDisconnecting,
    getController: host.getController,
    getProcessedAfter: host.getProcessedAfter,
    hasRepliedQuery: host.hasRepliedQuery,
    events: services.events,
    memoryStore: services.memoryStore,
    sharedMemoryStore: services.sharedMemoryStore,
    sharedMemoryRecall,
    projectManager: services.projectManager,
    smeltWatch: services.smeltWatch,
    ownerProposals: services.ownerProposals,
    worldProtectionStore: services.worldProtectionStore,
    onOwnerActivity: (ownerKey, ownerName) => enrouteProposals.noteOwnerActivity(ownerKey, ownerName),
    onEnrouteProposalConfirmed: (proposal, ownerName) => { enrouteProposals.handleConfirmedProposal(proposal, ownerName); },
    syncProfileAnchorsAndPolicy: (prof) => reflexOrchestrator.syncProfileAnchorsAndPolicy(prof),
  };

  reflexOrchestrator = new ReflexOrchestrator({
    getBody: host.getBody,
    getProfile: host.getProfile,
    getProfileMeta: host.getProfileMeta,
    profileHints: host.profileHints,
    syncWorldProtection: (prof) => { syncWorldProtectionPolicy(memoryCtx, prof); },
    getEpoch: host.getEpoch,
    getState: host.getState,
    getActiveJob: () => execState.active,
    isForegroundReserved: host.isForegroundReserved,
    arbiter: services.arbiter,
    stopLatch: services.stopLatch,
    reflex: services.reflex,
    events: services.events,
    metrics: services.metrics,
    trace: services.trace,
    ownerChat: services.ownerChat,
    recordPhase: services.recordPhase,
    setHandoverSince: (value) => {
      execState.handoverSince = value;
    },
    setCombatTrack: (track) => {
      execState.combatTrack = track;
    },
    getCombatTrack: () => execState.combatTrack,
    finalizeCombatTrack: host.finalizeCombatTrack,
    wakeAdmissionWaiters: host.wakeAdmissionWaiters,
    cancelJob: (job, opts) => jobQueueManager.cancel(job, opts),
    onReflexDispatch: host.onReflexDispatch,
  });

  planRunner = new PlanRunner(execState, {
    getBody: host.getBody,
    getRunner: host.getRunner,
    getProfile: host.getProfile,
    getProfileMeta: host.getProfileMeta,
    getEpoch: host.getEpoch,
    getState: host.getState,
    getPlaybookOverrideDir: host.getPlaybookOverrideDir,
    arbiter: services.arbiter,
    events: services.events,
    metrics: services.metrics,
    memoryStore: services.memoryStore,
    smeltWatch: services.smeltWatch,
    enrouteDetour,
    enrouteProposals,
    stopLatch: services.stopLatch,
    hasPendingOwnerDirective: host.hasPendingOwnerDirective,
    isReflexTransition: () => Boolean(reflexOrchestrator._reflexTransition),
    missionSupervisor,
    activeWorldKey: host.activeWorldKey,
    recordPhase: services.recordPhase,
    startJob: (invocationOrCode, opts) => jobQueueManager.startJob(invocationOrCode, opts),
    removeQueuedAt: (idx, reason) => jobQueueManager.removeQueuedAt(idx, reason),
    emitQueueLowWater: (job, extra) => jobQueueManager.emitQueueLowWater(job, extra),
    unresolvedWrites: host.unresolvedWrites,
  });

  jobQueueManager = new JobQueueManager(execState, {
    getBody: host.getBody,
    getRunner: host.getRunner,
    getCommandPolicy: host.getCommandPolicy,
    getProfile: host.getProfile,
    getProfileMeta: host.getProfileMeta,
    profileHints: host.profileHints,
    getPlaybookOverrideDir: host.getPlaybookOverrideDir,
    getInstanceId: host.getInstanceId,
    getEpoch: host.getEpoch,
    getState: host.getState,
    isClosed: host.isClosed,
    isDisconnecting: host.isDisconnecting,
    getBodyReservationMs: host.getBodyReservationMs,
    isReflexTransition: () => Boolean(reflexOrchestrator._reflexTransition),
    arbiter: services.arbiter,
    stopLatch: services.stopLatch,
    events: services.events,
    metrics: services.metrics,
    trace: services.trace,
    ownerChat: services.ownerChat,
    projectManager: services.projectManager,
    smeltWatch: services.smeltWatch,
    enrouteDetour,
    sharedMemoryRecall,
    missionSupervisor: wrapMissionSupervisorForEnrouteDetour({
      supervisor: missionSupervisor,
      exec: execState,
      host: {
        getBody: host.getBody,
        getProfile: host.getProfile,
        getProfileMeta: host.getProfileMeta,
        getEpoch: host.getEpoch,
        arbiter: services.arbiter,
        events: services.events,
        smeltWatch: services.smeltWatch,
        enrouteDetour,
        enrouteProposals,
        stopLatch: services.stopLatch,
        hasPendingOwnerDirective: host.hasPendingOwnerDirective,
        isReflexTransition: () => Boolean(reflexOrchestrator._reflexTransition),
        activeWorldKey: host.activeWorldKey,
        publishQueuedDetourReceipt: (job, result) => jobQueueManager.publishJobReceipt(job, result),
      },
    }),
    ready: host.ready,
    assertOwnerHaltAcked: host.assertOwnerHaltAcked,
    activeWorldKey: host.activeWorldKey,
    hasPendingOwnerDirective: host.hasPendingOwnerDirective,
    getLatestDrainAckSeq: host.getLatestDrainAckSeq,
    syncLiveContainersToMemory: (wKey) => syncLiveContainersToMemory(memoryCtx, wKey),
    recordPhase: services.recordPhase,
    resumeAutonomy: host.resumeAutonomy,
    clearWorkAndReturnIntent: (reason, opts) => reflexOrchestrator.clearWorkAndReturnIntent(reason, opts),
    setWorkAnchor: (pos, opts) => reflexOrchestrator.setWorkAnchor(pos, opts),
    rememberDiscardedDrops: host.rememberDiscardedDrops,
    finalizeCombatTrack: host.finalizeCombatTrack,
    tacticalFrame: host.tacticalFrame,
    compactRuntimeSnapshot: host.compactRuntimeSnapshot,
    getRequestSignature: host.getRequestSignature,
    unresolvedWrites: host.unresolvedWrites,
    pruneJobs: host.pruneJobs,
    metricsSnapshot: host.metricsSnapshot,
    wakeAdmissionWaiters: host.wakeAdmissionWaiters,
    bodyNeedsAdmissionWait: (opts) => reflexOrchestrator.bodyNeedsAdmissionWait(opts),
    waitReflexRecoveryStep: host.waitReflexRecoveryStep,
    resumePlan: (cmd) => planRunner.resumePlan(cmd),
    createPlanRecord: (inv, opts) => planRunner.createPlanRecord(inv as PlanInvocation, opts),
    publishPlan: (plan) => planRunner.publishPlan(plan),
    chargePlan: (plan, kind) => planRunner.chargePlan(plan, kind),
    runPlan: (job, dispatch, getTactical, checkScope) => planRunner.runPlan(job, dispatch, getTactical, checkScope),
  });

  return {
    missionSupervisor,
    enrouteDetour,
    enrouteProposals,
    getActiveDetour: () => buildActiveDetourSummary(enrouteDetour),
    listSessionTodos: () => enrouteProposals.listSessionTodos().map((t) => ({ ...t })),
    memoryCtx,
    sharedMemoryRecall,
    reflexOrchestrator,
    planRunner,
    jobQueueManager,
  };
}
