import { AutonomyStack, StopLatch, type AnchorKind, type ReflexOutcomeInput } from '../../body/index.js';
import { ActionArbiter } from '../action-arbiter.js';
import { BlueprintManager } from '../blueprint-manager.js';
import { EventLog } from '../event-log.js';
import { FlightRecorder } from '../flight-recorder.js';
import { MemoryStore } from '../memory-store.js';
import { SharedMemoryCurator } from '../shared-memory-curator.js';
import { SharedMemoryStore } from '../shared-memory-store.js';
import { MetricsTracker } from '../metrics-tracker.js';
import { OwnerChatController } from '../owner-chat.js';
import { OwnerProposalManager } from '../owner-proposals.js';
import { ProjectManager } from '../project-manager.js';
import { SmeltWatchManager } from '../smelt-watch.js';
import { WorldProtectionStore } from '../world-protection-store.js';
import type {
  CommandPolicyLike,
  DaemonBodyPortLike,
  JobRecord,
  OwnerRegistryLike,
  ProfileMetaLike,
} from '../types.js';

export interface ReflexAdapter {
  epoch: number | null;
  stack: AutonomyStack;
  getAnchor: (kind: AnchorKind | string) => ReturnType<AutonomyStack['getAnchor']>;
  setEpoch: (epoch: number | null, event?: string | null) => void;
  recordReflexOutcome: (outcome?: ReflexOutcomeInput) => ReturnType<AutonomyStack['recordReflexOutcome']>;
}

export interface SupportWiringHost {
  body: DaemonBodyPortLike;
  eventLog?: EventLog;
  cleanupMs?: number;
  metricsPath?: string | null;
  metrics?: MetricsTracker;
  tracePath?: string | null;
  trace?: FlightRecorder;
  memoryDir?: string | null;
  memoryStore?: MemoryStore | null;
  sharedMemoryStore?: SharedMemoryStore | null;
  ambientChat: boolean;
  ambientCooldownMs?: number;
  ownerAwayThresholdMs?: number;
  getBody: () => DaemonBodyPortLike;
  getOwners?: () => OwnerRegistryLike | null | undefined;
  getCommandPolicy: () => CommandPolicyLike;
  getEpoch: () => number;
  getState: () => string;
  getProfile: () => string | null | undefined;
  getProfileMeta: (profile: string | null | undefined) => ProfileMetaLike | null;
  getActiveJob: () => JobRecord | null;
  getJobRequestId: (jobId: string) => string | null;
  isClosed: () => boolean;
  isDisconnecting: () => boolean;
  isReflexTransition: () => boolean;
  getLastIssue: () => { reason: string; at: number } | null;
  activeWorldKey: () => string;
  wakeAdmissionWaiters: () => void;
  drainOrphanedQueuedReflex: () => void;
  clock?: () => number;
  hasPendingOwnerDirective?: () => boolean;
  isPlanCurrent?: (planId: string, planRev: number) => boolean;
}

export interface SupportServices {
  events: EventLog;
  metrics: MetricsTracker;
  trace: FlightRecorder;
  recordPhase: (phase: string, ms: unknown) => void;
  arbiter: ActionArbiter;
  stopLatch: StopLatch;
  reflex: ReflexAdapter;
  memoryStore: MemoryStore;
  sharedMemoryStore: SharedMemoryStore;
  sharedMemoryCurator: SharedMemoryCurator;
  blueprintManager: BlueprintManager;
  projectManager: ProjectManager;
  smeltWatch: SmeltWatchManager;
  ownerChat: OwnerChatController;
  ownerProposals: OwnerProposalManager;
  worldProtectionStore: WorldProtectionStore;
}

export function createSupportServices(host: SupportWiringHost): SupportServices {
  const events = host.eventLog ?? new EventLog();
  const metrics = host.metrics ?? new MetricsTracker({ metricsPath: host.metricsPath ?? null });
  const trace = host.trace ?? new FlightRecorder({ tracePath: host.tracePath ?? null, getEpoch: () => host.getEpoch() });
  const recordPhase = (phase: string, ms: unknown) => metrics.recordPhaseTiming(phase, ms);

  let ownerChatRef: OwnerChatController | null = null;
  const arbiter = new ActionArbiter(host.body, {
    cleanupMs: host.cleanupMs,
    onAvailable: () => {
      host.wakeAdmissionWaiters();
      queueMicrotask(() => host.drainOrphanedQueuedReflex());
      queueMicrotask(() => ownerChatRef?.flushDeferredMoment?.());
    },
    onTrace: (ev) => trace.record(ev),
    resolveRequestId: (jobId) => host.getJobRequestId(jobId),
  });

  const stopLatch = new StopLatch();
  const stack = new AutonomyStack({ epoch: 0, stopLatch }).ensureSlotRules();
  const reflex: ReflexAdapter = {
    epoch: 0,
    stack,
    getAnchor: (kind) => stack.getAnchor(kind),
    setEpoch: (ep, event) => {
      reflex.epoch = ep;
      stack.setEpoch(ep, event);
    },
    recordReflexOutcome: (outcome = {}) =>
      stack.recordReflexOutcome({
        epoch: reflex.epoch,
        stopGeneration: stopLatch.stopGeneration,
        ...outcome,
      }),
  };
  if (stack && 'isDropBackedOff' in stack && typeof stack.isDropBackedOff === 'function') {
    const isDropBackedOff = stack.isDropBackedOff.bind(stack);
    stack.isDropBackedOff = (scope) => {
      const suppressed = isDropBackedOff(scope);
      if (suppressed) metrics.recordBackoffSuppression({ reason: 'idle_pickup_backoff' });
      return suppressed;
    };
  }

  const memoryStore = host.memoryStore ?? new MemoryStore({ dir: host.memoryDir ?? null });
  const sharedMemoryStore = host.sharedMemoryStore ?? new SharedMemoryStore({ dir: memoryStore.dir });
  const sharedMemoryCurator = new SharedMemoryCurator({
    getBody: host.getBody,
    getOwners: () => host.getOwners?.() ?? null,
    getProfile: host.getProfile,
    getProfileMeta: host.getProfileMeta,
    getEpoch: host.getEpoch,
    getState: host.getState,
    isClosed: host.isClosed,
    isDisconnecting: host.isDisconnecting,
    sharedMemoryStore,
  });
  sharedMemoryStore.onForget((evt) => {
    sharedMemoryCurator.purgeForgotten(evt);
    events.purgeMatching((ev) => {
      if (ev.type !== 'world_moment') return false;
      const evWorld = typeof ev.world_scope_key === 'string' ? ev.world_scope_key : null;
      const evOwner = typeof ev.owner_key === 'string' ? ev.owner_key : null;
      if (evWorld && evWorld !== evt.worldScopeKey) return false;
      if (evOwner && evOwner !== evt.ownerKey) return false;
      const memId = typeof ev.memory_id === 'string' ? ev.memory_id : null;
      const evHash = typeof ev.evidence_hash === 'string' ? ev.evidence_hash.toLowerCase() : null;
      return Boolean((memId && evt.ids.includes(memId)) || (evHash && evt.evidenceHashes.includes(evHash)));
    });
  });
  const worldProtectionStore = new WorldProtectionStore({ dir: memoryStore.dir });
  const ownerProposals = new OwnerProposalManager();
  const blueprintManager = new BlueprintManager({ baseDir: memoryStore.dir });
  const projectManager = new ProjectManager({
    memoryStore,
    events,
    getStopLatch: () => stopLatch,
    getWorldKey: () => host.activeWorldKey(),
    ...(host.clock ? { clock: host.clock } : {}),
  });
  const smeltWatch = new SmeltWatchManager({
    events,
    getEpoch: host.getEpoch,
    getState: host.getState,
    getStopLatch: () => stopLatch,
    isClosed: host.isClosed,
    isDisconnecting: host.isDisconnecting,
    hasPendingOwnerDirective: host.hasPendingOwnerDirective,
    isPlanCurrent: host.isPlanCurrent,
    ...(host.clock ? { clock: host.clock } : {}),
  });
  const ownerChat = new OwnerChatController({
    getBody: host.getBody,
    getCommandPolicy: host.getCommandPolicy,
    getEvents: () => events,
    getStopLatch: () => stopLatch,
    getArbiter: () => arbiter,
    getActiveJob: host.getActiveJob,
    getProfileMeta: () => {
      const prof = host.getProfile();
      return prof ? host.getProfileMeta(prof) : null;
    },
    getState: host.getState,
    getEpoch: host.getEpoch,
    isClosed: host.isClosed,
    isDisconnecting: host.isDisconnecting,
    isReflexTransition: host.isReflexTransition,
    getLastIssue: host.getLastIssue,
    getBaseAnchor: () => {
      const prof = host.getProfile();
      return reflex.getAnchor('base') ?? (prof ? host.getProfileMeta(prof)?.baseAnchor ?? null : null);
    },
    getMetrics: () => metrics,
    getMemoryStore: () => memoryStore,
    getWorldKey: host.activeWorldKey,
    ambientChat: host.ambientChat,
    ...(host.ambientCooldownMs !== undefined ? { ambientCooldownMs: host.ambientCooldownMs } : {}),
    ...(host.ownerAwayThresholdMs !== undefined ? { ownerAwayThresholdMs: host.ownerAwayThresholdMs } : {}),
  });
  ownerChatRef = ownerChat;

  return {
    events,
    metrics,
    trace,
    recordPhase,
    arbiter,
    stopLatch,
    reflex,
    memoryStore,
    sharedMemoryStore,
    sharedMemoryCurator,
    blueprintManager,
    projectManager,
    smeltWatch,
    ownerChat,
    ownerProposals,
    worldProtectionStore,
  };
}
