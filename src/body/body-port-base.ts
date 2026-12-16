import { EventEmitter } from 'node:events';
import { BlockWritePolicy, isHostileEntity, isNonCombatEntity, isPlayerEntity, resolveDoubleChestPartnerFromProps } from '../policy/index.js';
import { ContractError, ERROR_CODES as E, EFFECT_CERTAINTY as FX, validateCapabilityArgs } from '../contracts/index.js';
import { scanAround } from './scan-around.js';
import { PlacementVerifier } from './placement-verifier.js';
import { Goals, NavigationEngine, TerrainView, TripMemory, WorldGeometry } from './navigation/index.js';
import type { EngineHostLike } from './navigation/engine.js';
import type { GoalLeash, GoalSet, GoalSetSpec, NavGoal } from './navigation/goals.js';
import type { SectionIndexLike } from './navigation/types.js';
import { cell, distance } from './navigation/terrain.js';
import { UnreachableTargetCache } from './combat/targeting.js';
import { resolveAttackCooldownMs } from './combat/melee.js';
import { buildThreatSample, buildToolSnapshot, isRangedThreatEntity } from './world-query/index.js';
import { AUTONOMY_TIERS } from './autonomy-stack.js';
import type { UnknownRecord, Vec3Like } from './protocol/types.js';
import { asArray, asBoolean, asNumber, asRecord, asString, isVec3Like } from './protocol/types.js';

export const BODY_RELAY_EVENTS = [
  'auth', 'serverBlock', 'serverInventory', 'serverEquipment', 'inventoryReceipt',
  'chunkUnload', 'lifecycle', 'chat', 'environment', 'reflex', 'drop', 'vital_trapped',
  'readiness', 'container_observed', 'trace',
] as const;

export type BodyRelayEventName = (typeof BODY_RELAY_EVENTS)[number];

export interface BodyEventMap {
  auth: [packet: Record<string, unknown> & { epoch: number; state: string }];
  serverBlock: [packet: Record<string, unknown> & { epoch: number }];
  serverInventory: [packet: Record<string, unknown> & { epoch: number; seq?: number }];
  serverEquipment: [packet: Record<string, unknown> & { epoch: number }];
  inventoryReceipt: [packet: Record<string, unknown> & { epoch: number; seq: number; windowId?: number; inventory?: boolean; bulk?: boolean; generation?: number }];
  chunkUnload: [packet: Record<string, unknown> & { epoch: number; chunkX?: number; chunkZ?: number }];
  lifecycle: [packet: Record<string, unknown> & { epoch: number; type: string }];
  chat: [packet: Record<string, unknown> & { epoch: number; name: string; text: string; uuid?: string | null }];
  environment: [packet: Record<string, unknown> & { epoch: number; type: string; text?: string }];
  reflex: [packet: Record<string, unknown> & { epoch: number }];
  drop: [packet: Record<string, unknown> & { epoch: number; type: string }];
  vital_trapped: [packet: Record<string, unknown> & { epoch: number; hazard: string }];
  readiness: [packet: Record<string, unknown> & { epoch: number; state: string; reason?: string }];
  container_observed: [packet: Record<string, unknown> & { epoch: number }];
  trace: [packet: Record<string, unknown> & { epoch?: number }];
  epoch: [epoch: number];
  fallWater: [report: Record<string, unknown>];
  windowProperty: [packet: Record<string, unknown> & { epoch: number; windowId: number; property: number; value: number }];
}

export interface Point3D {
  x: number;
  y: number;
  z: number;
}

export interface FallWaterLeaseRequest {
  epoch?: number;
  stopGeneration?: number;
  targetCells?: Point3D[] | null;
  cells?: Point3D[] | null;
  cell?: Point3D | null;
}

export interface FallWaterLeaseHandle {
  signal: AbortSignal;
  guard: () => void;
  release: (report?: Record<string, unknown> | null) => void;
}

export interface FallWaterLeaseHandler {
  requestPreempt?: (context: Record<string, unknown>) => boolean | unknown;
  tryAcquire: (
    request: FallWaterLeaseRequest & {
      tier: number;
      isBodyAllowed: () => boolean;
      emitReport: (report: Record<string, unknown>) => void;
    },
  ) => FallWaterLeaseHandle | null;
}

export interface FallWaterArbiterPort {
  body: unknown;
  dirty: boolean;
  lease: { signal: AbortSignal; guard: () => void } | null;
  pausedLease: unknown;
  revoking: Promise<unknown> | null;
  canPreempt(tier: number): boolean;
  acquire(jobId: string, epoch: number, tier: number, opts?: { nonPreemptible?: boolean; action?: string | null }): { signal: AbortSignal; guard: () => void };
  release(lease: unknown): void;
  resume(lease: unknown): boolean;
  markDirty?: (reason?: string) => void;
}

export interface FallWaterAuthority {
  arbiter: FallWaterArbiterPort;
  stopLatch: { halted: boolean; stopGeneration: number };
  onPreempt: ((ctx?: Record<string, unknown>) => boolean | void) | null;
  onRelease: ((report?: unknown) => void) | null;
  onDirty: (() => void) | null;
}

export interface BodyPortOptions {
  blockPolicy?: BlockWritePolicy;
  confirmationTimeoutMs?: number;
  digConfirmTimeoutMs?: number;
  navigationMode?: string;
}

export interface BodyCapabilityContext {
  guard: () => void;
  jobId?: string;
  epoch?: number;
  stopGeneration?: number;
  isReflex?: boolean;
  reflexHazard?: string | null;
  targetId?: number | string | null;
  excludedEntityIds?: Set<number>;
  signal?: AbortSignal;
  [key: string]: unknown;
}

export interface BodyEntityLike {
  id?: number;
  uuid?: string | null;
  name?: string;
  username?: string;
  type?: string;
  category?: string;
  pos?: Point3D;
  distance?: number;
  isValid?: boolean;
  item?: unknown;
  fusing?: boolean;
  fuseActive?: boolean;
  swelling?: boolean;
  fuse?: number;
  [key: string]: unknown;
}

export interface BodyDropLike {
  id?: number;
  item?: string;
  pos?: Point3D;
  distance?: number;
  [key: string]: unknown;
}

export interface BodySnapshotLike {
  epoch?: number;
  dimension: string;
  pos: Point3D;
  health?: number;
  food?: number;
  inventory?: Record<string, number>;
  effects?: unknown[];
  nearby?: BodyEntityLike[];
  shieldRaised?: boolean;
  shield?: { raised?: boolean; equipped?: boolean; [key: string]: unknown };
  [key: string]: unknown;
}

export interface BodyWorldCellLike {
  state: string;
  status: string;
  loaded: boolean;
  uncertain: boolean;
  reason?: string;
  block?: string | null;
  name: string | null;
  stateId: number | null;
  pos: Point3D | null;
  properties?: UnknownRecord;
  [key: string]: unknown;
}

export interface BodyWorldSnapshotLike {
  scope: { epoch: number; dimension: string; [key: string]: unknown };
  readCell: (pos: Point3D | null | undefined) => BodyWorldCellLike;
  sectionRev: number;
  [key: string]: unknown;
}

export interface BodyReflexIntentLike {
  targetId?: number | string | null;
  args?: UnknownRecord;
  [key: string]: unknown;
}

export type BodyObservedBlockEntry =
  | { pos: Point3D; state: string; block?: string; properties?: UnknownRecord }
  | { pos: Point3D; state: string };

export type BodyObserveBlocksResult = {
  epoch: number;
  dimension: string;
  blocks: BodyObservedBlockEntry[];
};

export type BodyDriverAutonomyLike = {
  _worldProfile?: string | null;
  _dimension?: string | null;
  setWorldProfile?(profile: string): void;
  setDimension?(dim: string): void;
  setEpoch?(epoch: number, lifecycleEvent?: string): void;
};

export type BodyDriverStopLatchLike = {
  resumeAutonomy?: () => void;
};

export type BodyDriverContainerMemoryLike = {
  query?: (opts?: UnknownRecord) => unknown[];
};

export type BodyDriverWorldQueryLike = {
  sectionRev?: number;
  sectionIndex?: SectionIndexLike | null;
};

export type BodyDriverLike = {
  usesNavigationEngine?: boolean;
  autonomy?: BodyDriverAutonomyLike | null;
  stopLatch?: BodyDriverStopLatchLike | null;
  containerMemory?: BodyDriverContainerMemoryLike | null;
  session?: {
    shieldRaised?: boolean;
    excludedDropIds?: Set<number>;
    navigationMemory?: { pendingDoors?: Set<string> | Map<string, unknown>; epoch?: number | null; dimension?: string | null } | null;
  } | null;
  worldQuery?: BodyDriverWorldQueryLike | null;
  on(event: string, listener: (packet: UnknownRecord) => void): unknown;
  off(event: string, listener: (packet: UnknownRecord) => void): unknown;
  connect(epoch: number): Promise<void> | void;
  disconnect(): Promise<void> | void;
  setEpoch(epoch: number): void;
  setStopGeneration?(gen: number, sampleAt?: number): void;
  setAutonomyPolicy?(policy: { autoDefend?: boolean; fallWaterReflex?: boolean }): void;
  setAutonomyStack?(stack: unknown, stopLatch?: unknown, opts?: UnknownRecord): void;
  bindNavigation?(port: unknown): void;
  waitForSpawn(epoch?: number): unknown;
  stopControls(): unknown;
  releaseControlKeys?(opts?: unknown): unknown;
  telemetry?(): UnknownRecord | null;
  getWorldFingerprint?(): string | null;
  getWorldIdentity?(): { hashedSeed?: string | null; levelId?: string | null; lanMotd?: string | null; spawnPos?: Point3D | null; ambiguous?: boolean } | null;
  tacticalFrame?(): UnknownRecord | null;
  readinessState?(): string;
  snapshot(): BodySnapshotLike;
  dimension?(): string;
  terrain?(): TerrainView;
  workPose?(): { feet: Point3D; eye?: Point3D; width?: number; height?: number; eyeHeight?: number };
  hasActiveHazard?(hazard?: unknown): boolean;
  canPreemptCombatTarget?(intent: UnknownRecord): { allowed: boolean; threatLevel?: string; reason?: string } | null;
  resampleReflex?(intent?: BodyReflexIntentLike, ctx?: UnknownRecord): unknown;
  reflexContext?(id: string, args: unknown, ctx?: UnknownRecord): UnknownRecord | undefined;
  recordReflexOutcome?(entry: UnknownRecord): UnknownRecord | null;
  recordForegroundAnchor?(opts?: unknown): unknown;
  navigate(goal: unknown, routeSpec: unknown, ctx: UnknownRecord): unknown;
  probeNavigation(goalSet: unknown, routeSpec: unknown, ctx: unknown): unknown;
  blockAt(pos: Point3D): string | { name?: string; rawName?: string; state?: string; [key: string]: unknown } | null;
  observedBlock(pos: Point3D): UnknownRecord | null;
  isPassable?(pos: Point3D): boolean;
  blocksSight?(pos: Point3D): boolean;
  authoritativeCount?(name: string, lastSlot?: number): number;
  authoritativeInventorySeq?(): number;
  slotSnapshot?(opts?: UnknownRecord): { epoch?: number; stale?: boolean; [key: string]: unknown };
  isFullBlock(name: string): boolean;
  knownContainers?(radius?: number, origin?: Point3D | null): UnknownRecord[];
  bedWorks?(): boolean;
  express?(kind: string, opts?: UnknownRecord): boolean;
  preparePlacement?(packet: UnknownRecord, ctx: unknown): Promise<(() => void) | undefined> | (() => void) | undefined;
  prepareJumpPlacement?(op: unknown, hit: unknown): unknown;
  placementInput(packet: UnknownRecord, ctx: unknown): unknown;
  sendPlacement(packet: UnknownRecord, ctx: unknown): unknown;
  nearbyEntities(radius?: number, origin?: Point3D | null, username?: string): BodyEntityLike[];
  listOnlinePlayers?(): Array<{ name?: string | null; username?: string | null; uuid?: string | null; type?: string }>;
  trackPlayer(player: unknown): unknown;
  lookAt(point: Point3D, ctx: unknown): unknown;
  droppedItems(radius: number, origin?: Point3D | null): BodyDropLike[];
  findBlocks(opts: UnknownRecord): unknown;
  findBlocksAsync(opts: UnknownRecord, ctx?: unknown): Promise<unknown>;
  observeBlocks?(opts: { positions: Point3D[]; includeProps?: boolean }, ctx?: { guard?: () => void }): BodyObserveBlocksResult;
  observeBox?(opts: { min: Point3D; max: Point3D; includeProps?: boolean }, ctx?: { guard?: () => void }): {
    epoch: number;
    dimension: string;
    min: Point3D;
    max: Point3D;
    size: Point3D;
    palette: Array<string | { block: string; props: UnknownRecord | null }>;
    rle: number[][];
    complete: boolean;
  };
  findRecipes?(opts: UnknownRecord): UnknownRecord[];
  v5InspectWindow(): unknown;
  worldSnapshot(scope?: UnknownRecord): BodyWorldSnapshotLike;
  toolSnapshot(scope?: UnknownRecord): UnknownRecord;
  threatSample(): UnknownRecord;
  v5Wait(opts: UnknownRecord, ctx: unknown): unknown;
  v5Look(opts: UnknownRecord, ctx: unknown): unknown;
  v5Control(opts: UnknownRecord, ctx: unknown): unknown;
  v5Move(opts: UnknownRecord, ctx: unknown): unknown;
  equipItem(opts: UnknownRecord, ctx: unknown): unknown;
  v5Use(opts: UnknownRecord, ctx: unknown): unknown;
  attackEntity(opts: UnknownRecord, ctx: unknown): unknown;
  v5Drop(opts: UnknownRecord, ctx: unknown): unknown;
  v5Window(opts: UnknownRecord, ctx: unknown): unknown;
  chat(line: string): unknown;
  digAt(opts: Point3D, ctx: unknown, authorize?: (pos: Point3D) => void, verifier?: PlacementVerifier): unknown;
};

const unavailable = (name: string): never => { throw new ContractError(E.NOT_CONNECTED, 'Body port not connected: ' + name); };
export class BodyPort extends EventEmitter {
  declare blockPolicy: BlockWritePolicy;
  declare navigationMode: string | undefined;
  declare autoDefend: boolean;
  declare fallWaterReflex: boolean;
  declare verifier: PlacementVerifier;
  declare unreachableCache: UnreachableTargetCache;
  declare epoch: number;
  declare stopGeneration: number;
  declare stopSampleAt: number | null;
  declare invSeq: number;
  declare driver: BodyDriverLike | null | undefined;
  declare profile: string | undefined;
  declare view: TerrainView | undefined;
  declare fallWaterAuthority: FallWaterAuthority | undefined;
  declare fallWaterLeaseHandler: FallWaterLeaseHandler | null | undefined;
  declare autonomyAuthority: { stack: unknown; stopLatch: unknown; arbiter: unknown; isForegroundActive: unknown } | null | undefined;
  declare lastFallWaterReport: Record<string, unknown> | undefined;
  declare navigationMemory: { pendingDoors?: Set<string>; epoch?: number | null; dimension?: string | null } | undefined;
  declare predictions: Map<unknown, unknown> | Set<string> | undefined;
  declare clearRay: ((a: Point3D, b: Point3D) => boolean) | undefined;
  declare blockProperties: ((pos: Point3D) => Record<string, unknown>) | undefined;
  declare _activeHold: { item?: string } | null | undefined;
  worldQuery?(): BodyDriverWorldQueryLike | null;
  reflexContext?(id: string, raw: unknown, ctx?: BodyCapabilityContext): UnknownRecord | undefined;
  recordReflexOutcome?(entry: UnknownRecord): UnknownRecord | null;

  constructor({ blockPolicy = new BlockWritePolicy(), confirmationTimeoutMs, digConfirmTimeoutMs, navigationMode }: BodyPortOptions = {}) {
    super();
    this.blockPolicy = blockPolicy;
    this.navigationMode = navigationMode;
    this.autoDefend=true;
    this.fallWaterReflex = false;
    this.verifier = new PlacementVerifier(this, { timeoutMs: confirmationTimeoutMs, digConfirmTimeoutMs });
    this.unreachableCache = new UnreachableTargetCache();
    this.epoch = 0;
    this.stopGeneration = 0;
    this.stopSampleAt = null;
    this.invSeq = 0;
  }
  setEpoch(epoch: number) { this.epoch = epoch; this.unreachableCache?.clear(); this.emit('epoch', epoch); }
  readinessState(): string { return this.driver?.readinessState?.() ?? 'ready/available'; }
  setStopGeneration(gen: number, sampleAt = Date.now()) {
    if (!Number.isSafeInteger(gen) || gen < this.stopGeneration) return;
    this.stopGeneration = gen;
    this.stopSampleAt = sampleAt;
  }
  setAutonomyPolicy({ autoDefend, fallWaterReflex }: { autoDefend?: boolean; fallWaterReflex?: boolean } = {}) {
    if (autoDefend !== undefined) this.autoDefend = autoDefend !== false;
    if (fallWaterReflex !== undefined) this.fallWaterReflex = fallWaterReflex === true;
  }
  // Inverted lease callback hook: Daemon owns arbiter/stopLatch state transitions.
  setFallWaterLeaseHandler(handler: FallWaterLeaseHandler | null) {
    if (handler !== null && typeof handler?.tryAcquire !== 'function') {
      throw new ContractError(E.BAD_ARGUMENT, 'Fall-water lease handler must provide tryAcquire(request).');
    }
    this.fallWaterLeaseHandler = handler;
    if (!handler) {
      this.fallWaterAuthority = undefined;
    }
  }
  // Compatibility wrapper delegating to setFallWaterLeaseHandler until Daemon migrates.
  bindFallWaterArbiter(
    arbiter: FallWaterArbiterPort,
    stopLatch: { halted: boolean; stopGeneration: number },
    {
      onPreempt = null,
      onRelease = null,
      onDirty = null,
    }: {
      onPreempt?: ((ctx?: Record<string, unknown>) => boolean | void) | null;
      onRelease?: ((report?: unknown) => void) | null;
      onDirty?: (() => void) | null;
    } = {},
  ) {
    if (arbiter?.body !== this || typeof stopLatch?.halted !== 'boolean')
      throw new ContractError(E.BAD_ARGUMENT, 'Fall-water requires this body’s arbiter and host stop latch.');
    if (onPreempt !== undefined && onPreempt !== null && typeof onPreempt !== 'function') {
      throw new ContractError(E.BAD_ARGUMENT, 'Fall-water onPreempt must be a function when provided.');
    }
    if (onRelease !== undefined && onRelease !== null && typeof onRelease !== 'function') {
      throw new ContractError(E.BAD_ARGUMENT, 'Fall-water onRelease must be a function when provided.');
    }
    if (onDirty !== undefined && onDirty !== null && typeof onDirty !== 'function') {
      throw new ContractError(E.BAD_ARGUMENT, 'Fall-water onDirty must be a function when provided.');
    }
    const authority: FallWaterAuthority = {
      arbiter,
      stopLatch,
      onPreempt: onPreempt ?? null,
      onRelease: onRelease ?? null,
      onDirty: onDirty ?? null,
    };
    this.fallWaterAuthority = authority;
    this.setFallWaterLeaseHandler({
      requestPreempt: (context) => {
        if (
          this.fallWaterAuthority !== authority ||
          typeof authority.onPreempt !== 'function' ||
          arbiter?.body !== this ||
          stopLatch?.halted ||
          arbiter?.dirty ||
          !arbiter?.lease ||
          !arbiter.canPreempt?.(AUTONOMY_TIERS.VITAL_ESCAPE)
        ) {
          return false;
        }
        const res = authority.onPreempt(context);
        return res === undefined ? true : res;
      },
      tryAcquire: ({ epoch, stopGeneration, tier, isBodyAllowed, emitReport }) => {
        const allowed = () =>
          this.fallWaterAuthority === authority &&
          arbiter.body === this &&
          isBodyAllowed() &&
          !stopLatch.halted &&
          stopLatch.stopGeneration === stopGeneration &&
          !arbiter.dirty;
        if (
          !allowed() ||
          arbiter.lease ||
          arbiter.revoking ||
          (arbiter.pausedLease && !arbiter.canPreempt?.(tier))
        ) {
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
          release: (report) => {
            if (released) return;
            released = true;
            if (report?.effects === FX.UNKNOWN && arbiter.body === this) {
              const lc = report.leftoverCell as { x?: unknown; y?: unknown; z?: unknown } | null | undefined;
              const reason = typeof report.reason === 'string' ? report.reason : '';
              const worldCellOnlyReason =
                reason === 'cleanup_veto' ||
                reason === 'landing_timeout' ||
                reason === 'source_not_visible' ||
                reason === 'source_replaced' ||
                reason === 'drainage_unverified';
              const hasWorldCell = Boolean(
                worldCellOnlyReason &&
                report.pourConfirmed === true &&
                lc && typeof lc.x === 'number' && Number.isFinite(lc.x) &&
                typeof lc.y === 'number' && Number.isFinite(lc.y) &&
                typeof lc.z === 'number' && Number.isFinite(lc.z),
              );
              if (hasWorldCell && lc) {
                this.verifier.uncertainCells.add(`${Math.floor(lc.x as number)},${Math.floor(lc.y as number)},${Math.floor(lc.z as number)}`);
              } else if (typeof authority.onDirty === 'function') authority.onDirty();
              else if (typeof arbiter.markDirty === 'function') arbiter.markDirty('fall_water_unknown');
              else arbiter.dirty = true;
            }
            arbiter.release(lease);
            if (report) emitReport(report);
            if (typeof authority.onRelease === 'function') {
              authority.onRelease(report);
            } else if (arbiter.pausedLease && !arbiter.lease && !arbiter.revoking) {
              arbiter.resume(arbiter.pausedLease);
            }
          },
        };
      },
    });
  }
  requestFallWaterPreempt(context: Record<string, unknown> = {}) {
    const handler = this.fallWaterLeaseHandler;
    if (!handler || typeof handler.requestPreempt !== 'function' || !this.fallWaterReflex) return false;
    const res = handler.requestPreempt(context);
    return res === undefined ? true : res;
  }
  bindAutonomyStack(stack: unknown, stopLatch: unknown = null, { arbiter = null, isForegroundActive = null }: Record<string, unknown> = {}) {
    this.autonomyAuthority = stack ? { stack, stopLatch, arbiter, isForegroundActive } : null;
    this.driver?.setAutonomyStack?.(stack, stopLatch, { arbiter, isForegroundActive });
  }
  tryAcquireFallWaterLease({ epoch, stopGeneration, targetCells = null, cells = null, cell: targetCell = null }: FallWaterLeaseRequest = {}) {
    const handler = this.fallWaterLeaseHandler;
    if (!handler) return null;
    const explicitCells = targetCells ?? cells ?? (targetCell ? [targetCell] : null);
    const hasUncertainBasin = () => {
      if (!this.verifier.uncertainCells.size) return false;
      if (Array.isArray(explicitCells)) {
        return explicitCells.some(p =>
          this.verifier.uncertainCells.has([Math.floor(p.x), Math.floor(p.y), Math.floor(p.z)].join(','))
        );
      }
      let snapPos: Point3D | null = null;
      try { snapPos = this.snapshot?.()?.pos ?? null; } catch { snapPos = null; }
      if (!snapPos) return true;
      const px = Math.floor(snapPos.x), py = Math.floor(snapPos.y), pz = Math.floor(snapPos.z);
      for (const k of this.verifier.uncertainCells) {
        const [cx, cy, cz] = k.split(',').map(Number);
        if (Math.abs(cx - px) <= 1 && Math.abs(cz - pz) <= 1 && cy <= py + 1) return true;
      }
      return false;
    };
    const isBodyAllowed = () =>
      this.fallWaterLeaseHandler === handler &&
      this.fallWaterReflex &&
      !hasUncertainBasin() &&
      this.epoch === epoch &&
      this.stopGeneration === stopGeneration;
    if (!isBodyAllowed()) return null;
    let emitted = false;
    const emitReport = (report: Record<string, unknown>) => {
      if (emitted) return;
      emitted = true;
      this.lastFallWaterReport = report;
      this.emit('fallWater', report);
    };
    const handle = handler.tryAcquire({
      epoch,
      stopGeneration,
      targetCells,
      cells,
      cell: targetCell,
      tier: AUTONOMY_TIERS.VITAL_ESCAPE,
      isBodyAllowed,
      emitReport,
    });
    if (!handle) return null;
    let released = false;
    return {
      signal: handle.signal,
      guard: () => {
        handle.guard();
        if (!isBodyAllowed()) throw new ContractError(E.INTERRUPTED, 'Fall-water authority changed.');
      },
      release: (report?: Record<string, unknown> | null) => {
        if (released) return;
        released = true;
        if (report?.effects === FX.UNKNOWN && report.reason !== 'bucket_swap_unconfirmed') {
          const lc = report.leftoverCell as { x?: unknown; y?: unknown; z?: unknown } | null | undefined;
          if (lc && typeof lc.x === 'number' && Number.isFinite(lc.x) &&
              typeof lc.y === 'number' && Number.isFinite(lc.y) &&
              typeof lc.z === 'number' && Number.isFinite(lc.z)) {
            this.verifier.uncertainCells.add(`${Math.floor(lc.x)},${Math.floor(lc.y)},${Math.floor(lc.z)}`);
          }
        }
        handle.release(report);
        if (report && !emitted) emitReport(report);
      },
    };
  }
  hasActiveHazard(_hazard?: unknown) { return false; }
  canPreemptCombatTarget(_intent: UnknownRecord) { return { allowed: true }; }
  resampleReflex(intent?: BodyReflexIntentLike, _ctx?: UnknownRecord): unknown {
    if (intent?.targetId != null && typeof this.nearbyEntities === 'function') {
      let entities: BodyEntityLike[] | null;
      try { entities = this.nearbyEntities(32); } catch { entities = null; }
      if (Array.isArray(entities)) {
        const live = entities.find(e => e?.id === intent.targetId);
        if (!live) return null;
        if (live.pos && intent.args?.awayFrom !== undefined) {
          return {
            ...intent,
            args: {
              ...intent.args,
              awayFrom: { ...live.pos },
            },
          };
        }
      }
    }
    return intent ?? null;
  }
  recordForegroundAnchor(_opts?: unknown) {}
  connect(_profile?: string, _epoch?: number): void | Promise<void> { return unavailable('connect'); }
  waitForSpawn(_epoch?: number): unknown { return unavailable('spawn'); }
  disconnect(): void | Promise<void> { return unavailable('disconnect'); }
  stopControls(): unknown { return unavailable('stopControls'); } // Return true only after all controls and callbacks are quiescent.
  releaseControlKeys(_opts?: unknown): unknown { return undefined; }
  telemetry(): Record<string, unknown> | null { return null; }
  getWorldFingerprint(): string | null { return null; }
  tacticalFrame(): Record<string, unknown> | null { return null; }
  snapshot(): BodySnapshotLike { return unavailable('snapshot'); }
  dimension(): string { return this.snapshot().dimension; }
  blockAt(_pos: Point3D): string | { name?: string; rawName?: string; state?: string; [key: string]: unknown } | null { return unavailable('blockAt'); } // null means unloaded, never air.
  terrain(): TerrainView { return this.view ??= new TerrainView(this); }
  workPose(): { feet: Point3D; eye?: Point3D; width?: number; height?: number; eyeHeight?: number } { return WorldGeometry.pose({position:this.snapshot().pos}); }
  observedBlock(_pos: Point3D): Record<string, unknown> | null { return null; }
  navigationHost(_ctx?: unknown): Omit<EngineHostLike, 'terrain' | 'body' | 'dimension'> & Partial<Pick<EngineHostLike, 'terrain' | 'body' | 'dimension'>> { return unavailable('navigationHost'); }
  navigate(goal: unknown, routeSpec: unknown, ctx: UnknownRecord) {
    const memory = ctx.memory instanceof TripMemory ? ctx.memory : undefined;
    const rawLeash = ctx.leash;
    const hasLeash = Boolean(rawLeash && typeof rawLeash === 'object' && 'pos' in rawLeash && 'radius' in rawLeash);
    const navGoal = goal as GoalSet | GoalSetSpec | NavGoal;
    const effectiveGoal = hasLeash && !(goal as Record<string, unknown>).leash
      ? Goals.withLeash(navGoal, rawLeash as GoalLeash)
      : navGoal;
    return new NavigationEngine({...this.navigationHost(ctx),body:this,terrain:this.terrain(),verifier:this.verifier,memory,
      worldProfile:this.profile,blockPolicy:this.blockPolicy,dimension:()=>this.dimension()}).run(
        effectiveGoal,routeSpec,ctx);
  }
  probeNavigation(_goalSet: unknown, _routeSpec: unknown, _ctx: unknown): unknown { return unavailable('probeNavigation'); }
  isPassable(pos: Point3D) { return this.blockAt(pos) === 'air'; }
  blocksSight(pos: Point3D) { return this.blockAt(pos) !== 'air'; }
  isFullBlock(_name: string): boolean { return unavailable('isFullBlock'); }
  count(block: string, _lastSlot = 45) { return this.snapshot().inventory?.[block] ?? 0; }
  authoritativeCount(block: string, lastSlot = 45) { return this.count(block, lastSlot); }
  authoritativeInventorySeq() { return this.invSeq; }
  slotSnapshot(_opts?: UnknownRecord): { epoch?: number; stale?: boolean; [key: string]: unknown } { return unavailable('slotSnapshot'); }
  authorize(action: string, pos: Point3D) {
    const state = this.snapshot(), block = this.blockAt(pos);
    if (block === null) throw new ContractError(E.NO_PATH, 'Target chunk is not loaded.');
    let partnerPos: Point3D | null = null;
    if (action === 'dig' || action === 'replace') {
      const desc = asRecord(this.terrain?.()?.at?.(pos)), obs = asRecord(this.observedBlock?.(pos)), raw = asRecord((this.driver as { rawBlock?: (p: Point3D) => unknown } | null)?.rawBlock?.(pos));
      const name = asString(desc?.name) ?? asString(raw?.name) ?? asString(obs?.name) ?? (typeof block === 'string' ? block : asString(asRecord(block)?.name));
      const props = asRecord(desc?.properties) ?? asRecord(obs?.properties) ?? asRecord(typeof raw?.getProperties === 'function' ? (raw.getProperties as () => unknown)() : raw?.properties);
      partnerPos = resolveDoubleChestPartnerFromProps(name, props, pos);
    }
    this.blockPolicy.assertWrite({ action, pos, partnerPos, worldProfile: this.profile, dimension: state.dimension, isTargetEmpty: block === 'air' });
  }
  findBlocks(_opts: Record<string, unknown>): unknown { return unavailable('findBlocks'); }
  findBlocksAsync(opts: Record<string, unknown>, _ctx?: unknown): Promise<unknown> { return Promise.resolve(this.findBlocks(opts)); }
  worldSnapshot(scope: Record<string, unknown> = {}): BodyWorldSnapshotLike {
    const dim = this.dimension() ?? 'overworld';
    const resolvedScope = { epoch: this.epoch, dimension: dim, ...(scope && typeof scope === 'object' ? scope : {}) };
    const readCell = (pos: Point3D | null | undefined): BodyWorldCellLike => {
      if (!pos || !Number.isFinite(pos.x) || !Number.isFinite(pos.y) || !Number.isFinite(pos.z)) {
        return { state: 'unloaded', status: 'unloaded', loaded: false, uncertain: false, name: null, stateId: null, pos: null };
      }
      const floored = { x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z) };
      if (this.epoch !== resolvedScope.epoch || this.dimension() !== resolvedScope.dimension) {
        return { state: 'uncertain', status: 'uncertain', loaded: false, uncertain: true, reason: 'scope_stale', name: null, stateId: null, pos: floored };
      }
      const raw = this.blockAt(floored);
      const block = typeof raw === 'string' ? raw : (raw?.name ?? raw?.rawName ?? raw?.state ?? null);
      if (block === null) {
        return { state: 'unloaded', status: 'unloaded', loaded: false, uncertain: false, name: null, stateId: null, pos: floored };
      }
      const k = [floored.x, floored.y, floored.z].join(',');
      const doorUncertain = Boolean(
        this.navigationMemory?.pendingDoors?.has(k) &&
        (this.navigationMemory.epoch == null || this.navigationMemory.epoch === resolvedScope.epoch) &&
        (this.navigationMemory.dimension == null || this.navigationMemory.dimension === resolvedScope.dimension)
      );
      if (this.verifier?.uncertainCells?.has(k) || this.predictions?.has(k) || doorUncertain) {
        return { state: 'uncertain', status: 'uncertain', loaded: true, uncertain: true, block, name: block, stateId: null, pos: floored };
      }
      return { state: 'known', status: 'known', loaded: true, uncertain: false, block, name: block, stateId: null, pos: floored };
    };
    return { scope: resolvedScope, readCell, sectionRev: this._worldSectionRev() };
  }
  observeBlocks({ positions, includeProps = false }: { positions: Point3D[]; includeProps?: boolean }, ctx?: { guard?: () => void }): BodyObserveBlocksResult {
    ctx?.guard?.();
    const originCell = cell(this.workPose().feet);
    for (const p of positions) {
      if (distance(originCell, p) > 48) {
        throw new ContractError(E.BAD_ARGUMENT, 'Requested block position is beyond 48-block observation range.', {
          details: { wholeCallNotSent: true, pos: { x: p.x, y: p.y, z: p.z } },
        });
      }
    }
    const snap = this.worldSnapshot();
    const blocks: BodyObservedBlockEntry[] = positions.map((p) => {
      const pos = { x: p.x, y: p.y, z: p.z };
      const r: BodyWorldCellLike = snap.readCell(pos);
      if (r?.state === 'known') {
        const blockName = r.block ?? undefined;
        if (includeProps) {
          const props = r.properties ?? this.blockProperties?.(pos) ?? {};
          return { pos, state: 'known', block: blockName, properties: props };
        }
        return { pos, state: 'known', block: blockName };
      }
      if (r?.state === 'unloaded') return { pos, state: 'unloaded' };
      return { pos, state: 'uncertain' };
    });
    return { epoch: snap.scope.epoch, dimension: snap.scope.dimension, blocks };
  }
  observeBox({ min, max, includeProps = false }: { min: Point3D; max: Point3D; includeProps?: boolean }, ctx?: { guard?: () => void }) {
    ctx?.guard?.();
    if (!min || !max || !(['x', 'y', 'z'] as const).every(k => Number.isSafeInteger(min[k]) && Number.isSafeInteger(max[k]))) {
      throw new ContractError(E.BAD_ARGUMENT, 'Box "min" and "max" must have integer x, y, z.', {
        details: { wholeCallNotSent: true },
      });
    }
    if (min.x > max.x || min.y > max.y || min.z > max.z) {
      throw new ContractError(E.BAD_ARGUMENT, 'Box "min" must be <= "max" on all axes.', {
        details: { wholeCallNotSent: true },
      });
    }
    const size = { x: max.x - min.x + 1, y: max.y - min.y + 1, z: max.z - min.z + 1 };
    if (size.x * size.y * size.z < 1 || size.x * size.y * size.z > 4096) {
      throw new ContractError(E.BAD_ARGUMENT, 'Box volume must be in 1..4096 cells.', {
        details: { wholeCallNotSent: true },
      });
    }
    const originCell = cell(this.workPose().feet);
    const fx = Math.abs(min.x - originCell.x) >= Math.abs(max.x - originCell.x) ? min.x : max.x;
    const fy = Math.abs(min.y - originCell.y) >= Math.abs(max.y - originCell.y) ? min.y : max.y;
    const fz = Math.abs(min.z - originCell.z) >= Math.abs(max.z - originCell.z) ? min.z : max.z;
    if (Math.hypot(fx - originCell.x, fy - originCell.y, fz - originCell.z) > 48) {
      throw new ContractError(E.BAD_ARGUMENT, 'Requested box extends beyond 48-block observation range.', {
        details: { wholeCallNotSent: true, min: { ...min }, max: { ...max } },
      });
    }
    const snap = this.worldSnapshot();
    const palette: Array<string | { block: string; props: Record<string, unknown> | null }> = [];
    const paletteMap = new Map<string, number>();
    const rle: number[][] = [];
    let complete = true;
    const idxOf = (pos: Point3D) => {
      const r: BodyWorldCellLike = snap.readCell(pos);
      if (r?.state !== 'known' || typeof r.block !== 'string') {
        complete = false;
        const sentinel = r?.state === 'uncertain' ? 'uncertain' : 'unloaded';
        const k = `\0${sentinel}`;
        let idx = paletteMap.get(k);
        if (idx === undefined) {
          idx = palette.length;
          palette.push(includeProps ? { block: sentinel, props: null } : sentinel);
          paletteMap.set(k, idx);
        }
        return idx;
      }
      if (!includeProps) {
        let idx = paletteMap.get(r.block);
        if (idx === undefined) {
          idx = palette.length;
          palette.push(r.block);
          paletteMap.set(r.block, idx);
        }
        return idx;
      }
      const props: UnknownRecord = r.properties ?? this.blockProperties?.(pos) ?? {};
      const propKeys = Object.keys(props).sort();
      const k = propKeys.length ? `${r.block}|${propKeys.map(p => `${p}=${props[p]}`).join(',')}` : r.block;
      let idx = paletteMap.get(k);
      if (idx === undefined) {
        idx = palette.length;
        palette.push({ block: r.block, props });
        paletteMap.set(k, idx);
      }
      return idx;
    };
    let lastIdx = -1, runLen = 0;
    for (let y = min.y; y <= max.y; y++) {
      for (let z = min.z; z <= max.z; z++) {
        for (let x = min.x; x <= max.x; x++) {
          const idx = idxOf({ x, y, z });
          if (idx === lastIdx) runLen++;
          else {
            if (runLen > 0) rle.push([lastIdx, runLen]);
            lastIdx = idx;
            runLen = 1;
          }
        }
      }
    }
    if (runLen > 0) rle.push([lastIdx, runLen]);
    return {
      epoch: snap.scope.epoch,
      dimension: snap.scope.dimension,
      min: { x: min.x, y: min.y, z: min.z },
      max: { x: max.x, y: max.y, z: max.z },
      size,
      palette,
      rle,
      complete,
    };
  }
  toolSnapshot(scope: Record<string, unknown> = {}): UnknownRecord {
    const snap = this.snapshot();
    const mcData = this.terrain()?.data ?? null;
    const items: Array<{ name: string; count: number; slot: number | null; type: number | null }> = (Object.entries(snap.inventory ?? {}) as [string, number][])
      .filter(([, count]) => count > 0)
      .map(([name, count]) => ({ name, count, slot: null, type: mcData?.itemsByName?.[name]?.id ?? null }));
    const equip = asRecord(snap.equipment);
    const heldHand = asString(equip?.hand);
    if (heldHand) {
      const held = items.find(i => i.name === heldHand);
      if (held) held.slot = 36;
      else items.push({ name: heldHand, count: 1, slot: 36, type: mcData?.itemsByName?.[heldHand]?.id ?? null });
    }
    return buildToolSnapshot({
      scope,
      epoch: snap.epoch ?? this.epoch,
      dimension: snap.dimension ?? 'overworld',
      inventorySeq: this.authoritativeInventorySeq(),
      heldSlot: heldHand ? 36 : null,
      items,
      totals: snap.inventory,
      foodsByName: mcData?.foodsByName ?? {},
      mcData,
      foodLevel: snap.food ?? 20,
      entityEffects: snap.effects ?? [],
    });
  }
  _worldSectionRev(): number {
    const wqProp = this.worldQuery;
    const wq = asRecord(typeof wqProp === 'function' ? wqProp.call(this) : wqProp);
    return asNumber(wq?.sectionRev) ?? 0;
  }
  threatSample(): UnknownRecord {
    const snap = this.snapshot();
    const equip = asRecord(snap.equipment);
    const heldHand = asString(equip?.hand);
    const heldOffhand = asString(equip?.offhand);
    const pose = this.workPose();
    const eye = pose.eye ?? { x: pose.feet.x, y: pose.feet.y + (pose.eyeHeight ?? 1.62), z: pose.feet.z };
    const entities: BodyEntityLike[] = this.nearbyEntities?.(24) ?? snap.nearby ?? [];
    const threats = entities.filter((e) => e && e.isValid !== false && !isPlayerEntity(e) && !isNonCombatEntity(e)).map((e) => {
      const pos = e.pos ?? { x: 0, y: 0, z: 0 };
      const dist = distance(pos, snap.pos);
      const visible = typeof this.clearRay === 'function'
        ? Boolean(this.clearRay(eye, { x: pos.x, y: pos.y + 0.9, z: pos.z }))
        : true;
      return {
        id: e.id,
        spawnKey: e.uuid ? `${e.id}:${e.uuid}` : `${e.id}:${e.name ?? 'entity'}`,
        uuid: e.uuid ?? null,
        name: e.name,
        type: e.type,
        pos,
        geometry: { distance: dist, centerDistance: dist, visible, reachDistance: dist },
        reachDistance: dist,
        hasLineOfSight: visible,
        lastDamageAt: null,
        fusing: Boolean(e.fusing || e.fuseActive || e.swelling || (typeof e.fuse === 'number' && Number.isFinite(e.fuse) && e.fuse > 0)),
        rangedLos: isRangedThreatEntity(e) && dist <= 24 && visible,
      };
    });
    const shieldRaised = Boolean(
      snap.shieldRaised ??
      snap.shield?.raised ??
      this.driver?.session?.shieldRaised ??
      (this._activeHold?.item === 'shield')
    );
    return buildThreatSample({
      scope: { epoch: snap.epoch ?? this.epoch, dimension: snap.dimension ?? 'overworld', sectionRev: this._worldSectionRev() },
      sampleAt: Date.now(),
      stopGeneration: this.stopGeneration ?? 0,
      pose,
      pos: snap.pos,
      hp: snap.health ?? 20,
      absorption: 0,
      food: snap.food ?? 20,
      equipment: equip ?? {},
      shield: { equipped: heldOffhand === 'shield', raised: shieldRaised },
      weapon: { name: heldHand ?? null, slot: heldHand ? 36 : null, cooldownMs: resolveAttackCooldownMs(heldHand), attackSpeedAttr: null },
      damageWindow: { windowMs: 10_000, totalLoss: 0, lastDamageAt: null, events: [] },
      threats,
      rawEntities: entities,
    });
  }
  findRecipes(_opts: Record<string, unknown>, _ctx?: unknown): Array<Record<string, unknown>> { return []; }
  inspectWindow(): unknown { return unavailable('inspectWindow'); }
  wait(_opts: Record<string, unknown>, _ctx: unknown): unknown { return unavailable('wait'); }
  look(_opts: Record<string, unknown>, _ctx: unknown): unknown { return unavailable('look'); }
  control(_opts: Record<string, unknown>, _ctx: unknown): unknown { return unavailable('control'); }
  move(_opts: Record<string, unknown>, _ctx: unknown): unknown { return unavailable('move'); }
  equipItem(_opts: Record<string, unknown>, _ctx: unknown): unknown { return unavailable('equipItem'); }
  use(_opts: Record<string, unknown>, _ctx: unknown): unknown { return unavailable('use'); }
  digAt(_opts: Point3D, _ctx: unknown): unknown { return unavailable('digAt'); }
  attackEntity(_opts: Record<string, unknown>, _ctx: unknown): unknown { return unavailable('attackEntity'); }
  drop(_opts: Record<string, unknown>, _ctx: unknown): unknown { return unavailable('drop'); }
  window(_opts: Record<string, unknown>, _ctx: unknown): unknown { return unavailable('window'); }
  preparePlacement(_packet: Record<string, unknown>, _ctx: unknown): Promise<(() => void) | undefined> | (() => void) | undefined { return unavailable('preparePlacement'); }
  placementInput(_packet: Record<string, unknown>, _ctx: unknown): unknown { return unavailable('placementInput'); }
  sendPlacement(_packet: Record<string, unknown>, _ctx: unknown): unknown { return unavailable('sendPlacement'); }
  nearbyEntities(_radius?: number, _origin?: Point3D | null, _username?: string): BodyEntityLike[] { return unavailable('nearbyEntities'); }
  listOnlinePlayers(): Array<{ name?: string | null; username?: string | null; uuid?: string | null; type?: string }> { return []; }
  knownContainers(_radius?: number, _origin?: Point3D | null): Array<Record<string, unknown>> { return []; }
  bedWorks() {
    try { const dim = this.dimension?.(); if (typeof dim === 'string' && dim.length > 0) return dim === 'overworld' || dim === 'minecraft:overworld'; } catch { /* ignore: dimension probe fallback */ }
    return true;
  }
  express(_kind: string, _opts: Record<string, unknown> = {}) { return false; }
  lookAt(_point: Point3D, _ctx: unknown): unknown { return unavailable('lookAt'); }
  droppedItems(_radius: number, _origin?: Point3D | null): BodyDropLike[] { return unavailable('droppedItems'); }
  chat(_line: string): unknown { return unavailable('chat'); }

  execute(id: string, raw: unknown, ctx: BodyCapabilityContext): Promise<UnknownRecord> {
    // The daemon owns receipts for its leased reflex, including failures that
    // occur before entering the body. Standalone reflex callers use this sink.
    if (!ctx.isReflex || ctx.jobId==='reflex' && ctx.action===id) {
      return Promise.resolve(this.#execute(id, raw, ctx) as UnknownRecord);
    }
    const meta = this.reflexContext?.(id, raw, ctx);
    const scope = {
      ...meta,
      id,
      args: raw,
      epoch: ctx.epoch ?? this.epoch,
      stopGeneration: ctx.stopGeneration ?? this.stopGeneration,
      hazard: ctx.reflexHazard ?? meta?.hazard,
      targetId: ctx.targetId ?? meta?.targetId,
    };
    const success = (result: unknown): UnknownRecord => {
      this.recordReflexOutcome?.({ ...scope, result });
      return result as UnknownRecord;
    };
    const failure = (error: unknown): never => {
      try { this.recordReflexOutcome?.({ ...scope, error, threw: true }); } finally { throw error; }
    };
    let result: unknown;
    try { result = this.#execute(id, raw, ctx); } catch (error) { return failure(error); }
    return Promise.resolve(result).then(success, failure);
  }

  #execute(id: string, raw: unknown, ctx: BodyCapabilityContext): unknown {
    const a: UnknownRecord = validateCapabilityArgs(id, raw);
    ctx.guard();
    const selfDrops = 'excludedDropIds' in this && this.excludedDropIds instanceof Set
      ? (this.excludedDropIds as Set<number>)
      : undefined;
    if (selfDrops && !ctx.excludedEntityIds) ctx = { ...ctx, excludedEntityIds: selfDrops };
    switch (id) {
      case 'mc.observe': {
        if (a.what === 'state') return { ...this.snapshot(), activeJob: ctx.jobId };
        if (a.what === 'blocks') {
          const positions = (asArray<Point3D>(a.positions) ?? []);
          const includeProps = asBoolean(a.includeProps);
          return this.observeBlocks({
            positions,
            ...(includeProps !== null && { includeProps }),
          }, ctx);
        }
        if (a.what === 'box') {
          const min = a.min as Point3D;
          const max = a.max as Point3D;
          const includeProps = asBoolean(a.includeProps);
          return this.observeBox({
            min,
            max,
            ...(includeProps !== null && { includeProps }),
          }, ctx);
        }
        if (a.what === 'scan') return scanAround(this, { radius: asNumber(a.radius) ?? undefined });
        if (a.what === 'window') return this.inspectWindow();
        if (a.what === 'containers') {
          const radius = asNumber(a.radius) ?? undefined;
          const origin = isVec3Like(a.origin) ? a.origin : undefined;
          const res = this.knownContainers(radius, origin);
          return Array.isArray(res) ? { containers: res } : (res ?? { containers: [] });
        }
        throw new ContractError(E.BAD_ARGUMENT, `Unsupported observe view "${String(a.what)}".`);
      }
      case 'mc.find': {
        if (a.kind === 'blocks') {
          return this.findBlocksAsync({
            ...(a.name !== undefined && { block: a.name, name: a.name }),
            ...(a.names !== undefined && { names: a.names }),
            radius: a.radius,
            limit: a.limit,
            exposedOnly: a.exposedOnly,
            ...(a.yMin !== undefined && { yMin: a.yMin }),
            ...(a.yMax !== undefined && { yMax: a.yMax }),
            ...(a.origin !== undefined && { origin: a.origin }),
            ...(a.props !== undefined && { props: a.props }),
            ...(a.cluster !== undefined && { cluster: a.cluster }),
          }, ctx);
        }
        if (a.kind === 'entities') {
          const origin: Vec3Like = isVec3Like(a.origin) ? a.origin : this.workPose().feet;
          const radius = asNumber(a.radius) ?? 24;
          const limit = asNumber(a.limit) ?? 32;
          const nameFilter = asString(a.name);
          const categoryFilter = asString(a.category);
          const usernameFilter = asString(a.username);
          const defs = this.terrain()?.data?.entitiesByName;
          const catOf = (e: BodyEntityLike) => e.category ?? (isPlayerEntity(e) ? 'player' : isHostileEntity(e, defs) ? 'hostile' : 'passive');
          const entities = (this.nearbyEntities(radius, isVec3Like(a.origin) ? a.origin : undefined, usernameFilter ?? undefined) ?? [])
            .filter((e: BodyEntityLike) => e && !e.item && e.name !== 'item' && (!nameFilter || e.name === nameFilter) && (!categoryFilter || catOf(e) === categoryFilter))
            .filter((e: BodyEntityLike) => usernameFilter === null || e.username === usernameFilter || e.name === usernameFilter)
            .filter((e: BodyEntityLike) => (e.pos ? distance(e.pos, origin) <= radius : (e.distance === undefined || e.distance <= radius)))
            .map((e: BodyEntityLike) => {
              const dist = e.pos ? Number(distance(e.pos, origin).toFixed(2)) : e.distance;
              const category = catOf(e);
              return { ...e, category, ...(dist !== undefined && { distance: dist }) };
            });
          entities.sort((x, y) => ((x.distance ?? 0) - (y.distance ?? 0)) || ((x.id ?? 0) - (y.id ?? 0)));
          return entities.slice(0, limit);
        }
        if (a.kind === 'drops') {
          const origin: Vec3Like = isVec3Like(a.origin) ? a.origin : this.workPose().feet;
          const radius = asNumber(a.radius) ?? 24;
          const limit = asNumber(a.limit) ?? 32;
          const nameFilter = asString(a.name);
          const seen = new Set<number>();
          const drops: BodyDropLike[] = [];
          for (const d of this.droppedItems(radius, isVec3Like(a.origin) ? a.origin : undefined) ?? []) {
            if (!d || (nameFilter && d.item !== nameFilter)) continue;
            if (d.id != null) {
              if (seen.has(d.id)) continue;
              seen.add(d.id);
            }
            if (d.pos ? distance(d.pos, origin) > radius : (d.distance !== undefined && d.distance > radius)) continue;
            const dist = d.pos ? Number(distance(d.pos, origin).toFixed(2)) : d.distance;
            drops.push({ ...d, ...(dist !== undefined && { distance: dist }) });
          }
          drops.sort((x, y) => ((x.distance ?? 0) - (y.distance ?? 0)) || ((x.id ?? 0) - (y.id ?? 0)));
          return drops.slice(0, limit);
        }
        if (a.kind === 'recipes') {
          return { recipes: this.findRecipes({ name: a.name, limit: a.limit, useTable: a.useTable }, ctx) };
        }
        throw new ContractError(E.BAD_ARGUMENT, `Unsupported find kind "${String(a.kind)}".`);
      }
      case 'mc.wait': return this.wait(a, ctx);
      case 'mc.look': return this.look(a, ctx);
      case 'mc.control': return this.control(a, ctx);
      case 'mc.move': return this.move(a, ctx);
      case 'mc.equip': return this.equipItem(a, ctx);
      case 'mc.use': {
        if (ctx.isReflex && a.via === 'held' && a.held) {
          const destination = a.hand === 'off' ? 'off-hand' : 'hand';
          return Promise.resolve(this.equipItem({ item: a.held, destination }, ctx)).then((eq) => {
            const eqRec = asRecord(eq);
            if (!eqRec?.equipped) return eq;
            return this.use(a, ctx);
          });
        }
        return this.use(a, ctx);
      }
      case 'mc.dig': return this.digAt(a.pos as Point3D, {
        ...ctx,
        requireDrops: a.requireDrops,
        ...(a.expectedBlock !== undefined && { expectedBlock: a.expectedBlock }),
        ...(a.collect !== undefined && { collect: a.collect }),
        ...(a.autoApproach !== undefined && { autoApproach: a.autoApproach }),
        timeoutMs: a.timeoutMs,
      });
      case 'mc.attack': return this.attackEntity(a, ctx);
      case 'mc.drop': return this.drop(a, ctx);
      case 'mc.window': return this.window(a, ctx);
      default:
        throw new ContractError(E.API_UNKNOWN, `Unknown capability "${id}".`);
    }
  }
}
