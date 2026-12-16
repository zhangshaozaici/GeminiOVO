import {
  AUTONOMY_TIERS,
  EFFECT_CERTAINTY as FX,
  ERROR_CODES as E,
  ContractError,
} from '../../contracts/index.js';
import { REVOKE_REASONS } from '../action-arbiter.js';
import type { DaemonExecutionState } from '../daemon-host.js';
import type {
  CommandPolicyLike,
  DaemonBodyPortLike,
  JobRecord,
  OwnerRegistryLike,
  PlanRecord,
  ProfileMetaLike,
  ReconnectConfig,
  UnknownRecord,
} from '../types.js';
import type { WorldScopeResolution } from '../world-key.js';
import type { SupportServices } from './support-wiring.js';

export interface ProfileServiceBundle {
  owners?: OwnerRegistryLike;
  commandPolicy?: CommandPolicyLike;
  body?: DaemonBodyPortLike;
  blockPolicy?: UnknownRecord;
  createDriver?: unknown;
}

export type ProfileMetaInput = Map<string, ProfileMetaLike> | Record<string, ProfileMetaLike> | ProfileMetaLike | null;

export interface SessionGuard {
  epoch: number;
  state: string;
  stopLatch: SupportServices['stopLatch'];
  cleanupChain: Promise<void>;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  reconnectAttempts: number;
  closed: boolean;
  boundBody: DaemonBodyPortLike | null;
  profile: string | null | undefined;
  controller: string | null;
  connecting: Promise<UnknownRecord> | null | undefined;
  disconnecting: Promise<UnknownRecord> | null | undefined;
  lastDeathMeta: { deathCause?: unknown; deathPos?: unknown; dimension?: unknown } | null;
  lastKnownDimension: string | null;
  readonly phaseWaiters: Set<() => void>;
  readonly admissionWaiters: Set<() => void>;
}

export interface SessionCoordinatorHost {
  execState: DaemonExecutionState;
  services: SupportServices;
  profiles: Set<string>;
  profileMeta: ProfileMetaInput;
  resolveProfileServices: ((profile: string) => ProfileServiceBundle | null | undefined) | null;
  beforeConnect?: ((profile: string) => Promise<void> | void) | null;
  reconnectConfig: boolean | Partial<ReconnectConfig> | null;
  getBody: () => DaemonBodyPortLike;
  setBody: (body: DaemonBodyPortLike) => void;
  getOwners: () => OwnerRegistryLike;
  setOwners: (owners: OwnerRegistryLike) => void;
  setCommandPolicy: (policy: CommandPolicyLike) => void;
  isForegroundReserved: () => boolean;
  activeWorldKey: (profile?: unknown, explicit?: string | null) => string;
  activeProtectionWorldScope?: (profile?: unknown, explicit?: string | null) => WorldScopeResolution;
  hasRepliedQuery?: (seq: number) => boolean;
  /** @deprecated Prefer `hasRepliedQuery`; retained for backward compatibility with direct SessionCoordinator callers. */
  repliedQuerySeqs?: Set<number>;
  clearDiscardedDrops: () => void;
  status: () => UnknownRecord;
  cancelJob: (job: JobRecord, opts?: { preserveOverlay?: boolean; reason?: string }) => Promise<unknown>;
  clearJobQueue: (reason?: string) => number;
  cancelPlan: (plan: PlanRecord) => void;
  clearWorkAndReturnIntent: (reason: unknown, opts?: { clearWork?: boolean; notifyCommand?: boolean }) => void;
  clearAllAnchors: () => void;
  syncProfileAnchorsAndPolicy: (profile: string) => void;
  syncDimension: (dimension: unknown) => void;
  autonomyStacks: () => Iterable<{ setEpoch?: (epoch: number, event?: string) => void }>;
  resumePausedLeaseIfIdle: () => void;
  onEpochReset?: (lifecycleEvent?: string) => void;
  onStop?: (stopGeneration: number) => void;
  listeners: {
    onChat: (msg: UnknownRecord) => void;
    onLifecycle: (e?: UnknownRecord) => void;
    onReadiness: (e?: UnknownRecord) => void;
    onNoise: (evt?: UnknownRecord) => void;
    onReflex: (intents: UnknownRecord) => Promise<void>;
    onVitalTrapped: (evt?: UnknownRecord) => void;
    onDrop: (pkt?: UnknownRecord) => void;
    onContainerObserved: (pkt?: UnknownRecord) => void;
    onServerInventory: (pkt?: UnknownRecord) => void;
    onEquipmentChange: () => void;
    onFallWater: (report?: UnknownRecord) => void;
    onBodyTrace: (ev?: UnknownRecord) => void;
  };
}

export function bindBodyAutonomyStack(
  host: SessionCoordinatorHost,
  guard: SessionGuard,
  body: DaemonBodyPortLike = host.getBody(),
): void {
  body?.bindAutonomyStack?.(host.services.reflex.stack, guard.stopLatch, {
    arbiter: host.services.arbiter,
    isForegroundActive: () => host.isForegroundReserved(),
  });
}

export function unbindSessionBody(host: SessionCoordinatorHost, guard: SessionGuard): void {
  const bound = guard.boundBody;
  if (!bound) return;
  const { listeners } = host;
  bound.off?.('chat', listeners.onChat as (...args: unknown[]) => void);
  bound.off?.('lifecycle', listeners.onLifecycle as (...args: unknown[]) => void);
  bound.off?.('readiness', listeners.onReadiness as (...args: unknown[]) => void);
  bound.off?.('environment', listeners.onNoise as (...args: unknown[]) => void);
  bound.off?.('reflex', listeners.onReflex as (...args: unknown[]) => void);
  bound.off?.('vital_trapped', listeners.onVitalTrapped as (...args: unknown[]) => void);
  bound.off?.('drop', listeners.onDrop as (...args: unknown[]) => void);
  bound.off?.('container_observed', listeners.onContainerObserved as (...args: unknown[]) => void);
  bound.off?.('serverInventory', listeners.onServerInventory as (...args: unknown[]) => void);
  bound.off?.('serverEquipment', listeners.onEquipmentChange);
  bound.off?.('fallWater', listeners.onFallWater as (...args: unknown[]) => void);
  bound.off?.('trace', listeners.onBodyTrace as (...args: unknown[]) => void);
  bound.setFallWaterLeaseHandler?.(null);
  guard.boundBody = null;
}

export function bindSessionBody(
  host: SessionCoordinatorHost,
  guard: SessionGuard,
  body: DaemonBodyPortLike | null | undefined,
): void {
  if (!body || guard.boundBody === body) return;
  unbindSessionBody(host, guard);
  guard.boundBody = body;
  host.setBody(body);
  const { arbiter } = host.services;
  arbiter.body = body;
  const handler = {
    requestPreempt: (ctx: Record<string, unknown> = {}) => {
      if (host.getBody() !== body || guard.stopLatch.halted || arbiter.dirty) return false;
      if (ctx.epoch !== undefined && ctx.epoch !== guard.epoch) return false;
      const lease = arbiter.lease;
      if (!lease || lease.nonPreemptible || lease.signal.aborted) return false;
      if (!arbiter.canPreempt(AUTONOMY_TIERS.VITAL_ESCAPE)) return false;
      if (host.execState.active && host.execState.active.lease === lease) {
        host.cancelJob(host.execState.active, { reason: REVOKE_REASONS.PREEMPTED }).catch(() => {});
      } else {
        arbiter.revoke(lease, { reason: REVOKE_REASONS.PREEMPTED }).catch(() => {});
      }
      return true;
    },
    tryAcquire: ({
      epoch,
      stopGeneration,
      tier,
      isBodyAllowed,
      emitReport,
    }: {
      epoch?: number;
      stopGeneration?: number;
      tier: number;
      isBodyAllowed: () => boolean;
      emitReport: (report: Record<string, unknown>) => void;
    }) => {
      const allowed = () =>
        host.getBody() === body &&
        arbiter.body === body &&
        isBodyAllowed() &&
        !guard.stopLatch.halted &&
        guard.stopLatch.stopGeneration === stopGeneration &&
        !arbiter.dirty;
      if (!allowed() || arbiter.lease || arbiter.revoking || (arbiter.pausedLease && !arbiter.canPreempt(tier))) {
        return null;
      }
      const lease = arbiter.acquire('fall-water', epoch!, tier, { nonPreemptible: true, action: 'fall-water' });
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
          if (report?.effects === FX.UNKNOWN && arbiter.body === body) {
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
                lc &&
                typeof lc.x === 'number' &&
                Number.isFinite(lc.x) &&
                typeof lc.y === 'number' &&
                Number.isFinite(lc.y) &&
                typeof lc.z === 'number' &&
                Number.isFinite(lc.z),
            );
            if (!isWorldCellOnly) {
              arbiter.markDirty('fall_water_unknown');
            }
          }
          arbiter.release(lease);
          if (report) emitReport(report);
          host.resumePausedLeaseIfIdle();
        },
      };
    },
  };
  if (typeof body?.setFallWaterLeaseHandler === 'function') {
    body.setFallWaterLeaseHandler(handler);
  } else {
    body?.bindFallWaterArbiter?.(arbiter, guard.stopLatch, {
      onPreempt: handler.requestPreempt,
      onRelease: () => host.resumePausedLeaseIfIdle(),
      onDirty: () => arbiter.markDirty('fall_water_unknown'),
    });
  }
  bindBodyAutonomyStack(host, guard, body);
  const { listeners } = host;
  body.on?.('chat', listeners.onChat as (...args: unknown[]) => void);
  body.on?.('lifecycle', listeners.onLifecycle as (...args: unknown[]) => void);
  body.on?.('readiness', listeners.onReadiness as (...args: unknown[]) => void);
  body.on?.('environment', listeners.onNoise as (...args: unknown[]) => void);
  body.on?.('reflex', listeners.onReflex as (...args: unknown[]) => void);
  body.on?.('vital_trapped', listeners.onVitalTrapped as (...args: unknown[]) => void);
  body.on?.('drop', listeners.onDrop as (...args: unknown[]) => void);
  body.on?.('container_observed', listeners.onContainerObserved as (...args: unknown[]) => void);
  body.on?.('serverInventory', listeners.onServerInventory as (...args: unknown[]) => void);
  body.on?.('serverEquipment', listeners.onEquipmentChange);
  body.on?.('fallWater', listeners.onFallWater as (...args: unknown[]) => void);
  body.on?.('trace', listeners.onBodyTrace as (...args: unknown[]) => void);
}
