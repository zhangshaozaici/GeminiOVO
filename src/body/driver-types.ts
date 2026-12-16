import type { EventEmitter } from 'node:events';
import type { BlockWritePolicy } from '../policy/block-write-policy.js';
import type { OwnerRegistry } from '../policy/owner-registry.js';
import type { ActionTxnManager } from './action-txn.js';
import type { AutonomyStack, StopLatch } from './autonomy-stack.js';
import type { ProjectileShotTracker } from './combat/projectile-763.js';
import type { ContainerMemory } from './inventory/container-memory.js';
import type { PlayerSlots } from './inventory/player-slots.js';
import type { TerrainViewLike as NavTerrainViewLike } from './navigation/types.js';
import type { TripMemory } from './navigation/stuck-watchdog.js';
import type { PlacementVerifier } from './placement-verifier.js';
import type { FallWaterLeaseLike, VitalExitPlan } from './reflex/types.js';
import type { WorldQuery } from './world-query/index.js';
import type {
  ActionTxnResultLike,
  BlockLike,
  ConnectedMineflayerBotLike,
  DamageWindowTrackerLike,
  DriverProfileLike,
  EntityLike,
  ForegroundRetreatKind,
  MineflayerBotLike,
  MinecraftDataLike,
  OperationContextLike,
  SlotItemLike,
  TerrainViewLike,
  UnknownRecord,
  Vec3Like,
  WindowLike,
  WorkHitLike,
  WorkPoseLike,
} from './protocol/types.js';

export type { Vec3Like } from './protocol/types.js';

export interface DriverSessionGate {
  done?: boolean;
  armed?: boolean;
  spawned?: boolean;
  spawnedAt?: number;
  inventory?: boolean;
  syncRequested?: boolean;
  promise: Promise<void>;
  resolve: () => void;
  reject: (err: unknown) => void;
}

export interface DriverSessionAttacker {
  at: number;
  entity?: EntityLike;
  [key: string]: unknown;
}

export interface OwnerAttackerEntry {
  at: number;
  ownerId?: number | null;
  ownerName?: string | null;
  entity?: EntityLike;
}

export interface DriverForegroundAnchor {
  targetPos: Vec3Like;
  pos?: Vec3Like;
  itemNames?: Set<string> | null;
  provisional?: boolean;
  at: number;
  epoch: number;
  stopGeneration: number;
}

export interface DriverActiveHold {
  itemName?: string;
  slot?: number;
  startedAt?: number;
  hand?: string;
  isBow?: boolean;
  quickBarSlot?: number;
  release?: () => boolean | void;
  [key: string]: unknown;
}

export interface DriverArbiterLeaseLike {
  jobId?: string;
  epoch?: number;
  stopGeneration?: number;
  signal: AbortSignal;
  softYieldSignal?: AbortSignal | null;
  yieldRequested?: boolean;
  revoked?: boolean;
  tier: number;
  nonPreemptible?: boolean;
  action?: string | null;
  foregroundRetreat?: ForegroundRetreatKind | null;
  foregroundRetreatDimension?: string | null;
  guard?: () => void;
  [key: string]: unknown;
}

export interface DriverArbiterLike {
  lease?: DriverArbiterLeaseLike | null;
  pausedLease?: DriverArbiterLeaseLike | null;
  [key: string]: unknown;
}

export interface DriverNavigationPortLike {
  blockPolicy?: BlockWritePolicy;
  profile?: string;
  verifier?: PlacementVerifier;
  autonomyAuthority?: {
    stack?: AutonomyStack | null;
    stopLatch?: StopLatch | null;
    arbiter?: DriverArbiterLike | null;
    isForegroundActive?: (() => boolean) | null;
  } | null;
  fallWaterAuthority?: { arbiter?: DriverArbiterLike | null; [key: string]: unknown };
  [key: string]: unknown;
}

export interface DriverReflexProposal {
  id?: string;
  epoch?: number | null;
  stopGeneration?: number;
  hazard?: string | null;
  exitKey?: string | null;
  pos?: Vec3Like;
  args?: UnknownRecord | null;
  alternateExits?: Array<{
    to?: { x?: number; y?: number; z?: number } | null;
    pos?: { x?: number; y?: number; z?: number } | null;
    x?: number;
    y?: number;
    z?: number;
    exitKey?: string | null;
    stateSig?: string | number | null;
    regionKey?: string | null;
    waterRegionKey?: string | null;
  }> | null;
  [key: string]: unknown;
}

export interface DriverTacticalContextLike {
  dirty?: boolean;
  revision?: unknown;
  frame?: { dimension?: string; [key: string]: unknown } | null;
  read(epoch: number, dimension: string): UnknownRecord | null;
  due(now: number, revision: unknown, minIntervalMs?: number): boolean;
  sample(input: {
    epoch: number;
    dimension: string;
    now: number;
    entity?: unknown;
    terrain?: unknown;
    world?: unknown;
    query?: unknown;
    ledger?: unknown;
    data?: unknown;
    drops?: unknown;
    threatSample?: unknown;
    revision?: unknown;
    lastDeathHint?: unknown;
    home?: unknown;
    ultrawarm?: boolean;
  }): unknown;
  rememberTargets?(matches: unknown, pos?: Vec3Like | null): void;
  record?(cap: string, reason: unknown, pos?: Vec3Like | null, now?: number): void;
}

export interface DriverFallWaterLike {
  lease?: unknown;
  reset?(reason?: string): void;
  interrupt?(reason?: string): void;
}

export interface DriverPreparedPlacementLike {
  packet?: { pos?: Vec3Like; epoch?: number; [key: string]: unknown };
  pos?: Vec3Like;
  cells?: Vec3Like[];
  release?: () => void;
}

export interface DriverActiveEncounter {
  tracker: UnknownRecord;
  closed: Set<number>;
  [key: string]: unknown;
}

export interface DriverNavigationMemoryLike {
  pendingDoors?: Set<string>;
  epoch?: number | null;
  dimension?: string | null;
  [key: string]: unknown;
}

export interface DriverSessionAmbience {
  weather: string | undefined;
  weatherAt: number;
  dayPhase: string | null | undefined;
  dayPhaseAt: number;
  locationCellKey?: string | null;
  locationCheckAt?: number;
  ownersInside: Map<string, { inside: boolean; lastOutsideAt: number }>;
  ownerNearAt: number;
  tickCount: number;
}

export interface DriverSessionLifecycle {
  controller: AbortController;
  bot: ConnectedMineflayerBotLike;
  removers: Array<() => void>;
  warnings: Map<string, number>;
  gate?: DriverSessionGate | null;
  ended?: boolean;
  authPending: boolean;
  authTimer: ReturnType<typeof setTimeout> | null;
  levelId: string | number | null;
  hashedSeed?: string | null;
  lanMotd?: string | null;
  spawnPos?: Vec3Like | null;
  respawnLevelChanged: boolean;
  waitingPhysicsAfterRespawn: boolean;
  quickBarSynced: boolean;
  sequenceCounter: { next: () => number } | null;
  chunkEventSeq: number;
  loadedChunkRadiusCache: { world: unknown; bcx: number; bcz: number; seq: number; radius: number | null } | null;
  ultrawarm: boolean | { ultrawarm?: boolean } | null;
  dimensionMeta: UnknownRecord | null;
  dimensionType?: string | number | UnknownRecord | null;
  dimensionTypes: Map<string | number, UnknownRecord | { ultrawarm: boolean; bedWorks: boolean; respawnAnchorWorks: boolean }>;
  dimension?: string | null;
  lastAlivePose?: Vec3Like | null;
  lastDeathHint?: UnknownRecord | null;
  pendingDeathAt?: number | null;
}

export interface DriverActiveWriteLease {
  epoch: number;
  signal: AbortSignal;
  softYieldSignal?: AbortSignal | null;
  tier: number;
  generation: number;
  stopGeneration?: number;
  dimension?: string | null;
  isReflex?: boolean;
  jobId?: string | null;
  foregroundRetreat?: ForegroundRetreatKind | null;
}

export interface DriverSessionWindow {
  slotReceipt: number;
  windowPropertyReceipt?: number;
  writeGeneration: number;
  activeWrite: DriverActiveWriteLease | null;
  foregroundRetreats?: Set<DriverActiveWriteLease>;
  activeWindowClick: UnknownRecord | null;
  activeSyncWindow: WindowLike | UnknownRecord | null;
  allowSpawnSync: boolean;
  closingWindowId: number | null;
  closingWindowTracker: UnknownRecord | null;
  expectingWindowOpen: boolean;
  abandonedWindowOpen: { expiresAt: number; epoch: number } | null;
  closingOrphanWindow: { id: number; generation: number; epoch: number; expiresAt: number } | null;
  gatedWrite: ((type: string, data?: UnknownRecord, ...rest: unknown[]) => unknown) | null;
  playerCursor: SlotItemLike | null | undefined;
  lastOpenedContainer: { block?: unknown; windowId?: unknown; epoch?: number; dimension?: string | null; generation?: number; pos?: Vec3Like } | null;
}

export interface DriverSessionReflex {
  navigationMemory: TripMemory | null;
  activeDigKeys: Map<string, number>;
  projectedPlaces: Map<string, UnknownRecord> | UnknownRecord | null;
  collectedBySelf: Map<number, UnknownRecord> & { delete(key: number | undefined): boolean };
  collectedByOther: Map<number, UnknownRecord> & { delete(key: number | undefined): boolean };
  collectEventSeq: number;
  entitySpawnKeys: Map<number, string>;
  entitySpawnSeq: number;
  trackedDrops: Map<number, UnknownRecord>;
  excludedDropIds: Set<number>;
  attributedDrops: Map<number, UnknownRecord>;
  cachedLosById: Map<number, { visible: boolean | null; reachDistance: number | null; rangedLos?: boolean }>;
  lastSamples: Map<string | number, { key: string; gen: number | undefined; at: number }>;
  _seenHostiles: Set<number>;
  _seenCloseHostiles: Set<number>;
  _seenFusingCreepers: Set<number>;
  reflexProposals: DriverReflexProposal[];
  foregroundAnchors: DriverForegroundAnchor[];
  lastThreatSample: UnknownRecord | null;
  tactical: DriverTacticalContextLike;
  tacticalInputs: { threatSample: UnknownRecord | null; drops: ReadonlyArray<UnknownRecord>; spawnSeq: number; dimension: string } | null;
  gaze: {
    targetId?: number | string | null;
    yaw?: number;
    pitch?: number;
    targetYaw?: number;
    targetPitch?: number;
    expiresAt?: number;
    until?: number;
    [key: string]: unknown;
  } | null;
  gazeCandidate: { player?: EntityLike; pos?: Vec3Like; since: number; seen: number; [key: string]: unknown } | null;
  lastGazeAt: number | null;
  idleAloneSince: number | null;
  _lastProposedGazeId: number | null;
  curiositySeq?: number;
  idleGaze?: boolean;
  lastReflexEvalAt: number | null;
  lastReflexHealth: number | null;
  lastReflexFood: number | null;
  lastReflexOxygen: number | null;
  lastReflexSpawnSeq: number | null;
  lastReflexSectionRev: number | null;
  lastReflexInWater?: boolean;
  navActive?: boolean;
  buoyancyAllowedDuringDig?: boolean;
  buoyancyOwnsJump?: boolean;
  lastLosScanAt: number;
  lastPlayerLosScanAt: number;
  lastNearWorldMutationAt: number;
  lastVitalTrappedAt: number;
  fallWater: DriverFallWaterLike | null;
  fallWaterLevel?: string | number | null;
  airSupply?: number | null;
  ownOxygenLevel?: number | null;
  suppressForeignBreath?: { prevOxygen: number | null } | null;
}

export interface RecentDamageEvent {
  at: number;
  epoch: number;
  damageType: string | null;
  sourceId: number | null;
  sourceName: string | null;
  sourceKind: string | null;
  hpDelta: number | null;
  healthAfter: number | null;
}

export interface DriverSessionCombat {
  damageKinds: Map<string | number, string | UnknownRecord>;
  damageTracker: DamageWindowTrackerLike;
  attackers: Map<number, DriverSessionAttacker>;
  ownerAttackers: Map<number, OwnerAttackerEntry>;
  lastOwnerDamageAt: number | null;
  relatedEntityIds: Map<number | string, number> & { delete(key: number | string | undefined): boolean };
  entityLastDamageAt: Map<number, number>;
  _defenseCache: unknown;
  _combatEpisodeStore: unknown;
  lastDamageEventAt: number;
  lastShieldBlockEndAt: number;
  shieldDisabledUntil: number;
  itemCooldowns: Map<string, number>;
  absorption: number;
  lastDamageSourceId: number | null;
  lastDamageSourceAt: number | null;
  lastDamageType: string | null;
  lastDamageTypeAt: number | null;
  recentDamageEvents?: RecentDamageEvent[];
  shotTracker: ProjectileShotTracker | null;
  attackSpeedAttr: number | UnknownRecord | null;
  shieldRaised: boolean;
  shieldRaisedAt?: number | null;
  activeEncounter: DriverActiveEncounter | null;
  combatPrepActive?: boolean;
}

export interface DriverSession
  extends DriverSessionLifecycle,
    DriverSessionWindow,
    DriverSessionReflex,
    Omit<DriverSessionCombat, 'activeEncounter'> {
  lifecycle: DriverSessionLifecycle;
  window: DriverSessionWindow;
  reflex: DriverSessionReflex;
  combatState: DriverSessionCombat;
  ambience: DriverSessionAmbience;
  /** Nullable active combat encounter handle (kept top-level for encounter.ts / evidence.ts compatibility). */
  combat?: DriverActiveEncounter | null;
}

export interface DriverTelemetryData {
  lastTickAt: number | null;
  tickDeltas: number[];
  blockPackets: number;
  inventoryPackets: number;
  lastWorldTime: { age: number; at: number } | null;
  serverTpsSamples: number[];
}

/**
 * Second argument of the driver fence predicates. `TerrainView` also invokes them as
 * `(cellKey, pos)`, so a position is accepted and ignored in place of the options.
 */
export interface CellFenceArg {
  includePrepared?: boolean;
  ignorePreparedPacket?: unknown;
  x?: number;
  y?: number;
  z?: number;
}

export interface DriverOperationHandle extends OperationContextLike {
  _trackMutationOnly?: boolean;
  _mutated?: boolean;
  _dispatched?: boolean;
  epoch: number;
  signal: AbortSignal;
  bot: ConnectedMineflayerBotLike;
  session: DriverSession;
  guard: () => void;
  check: () => void;
  deadlineAt?: number;
  stopGeneration?: number;
}

export interface DriverPickupControllerLike {
  pickup?(opts?: UnknownRecord, op?: OperationContextLike): Promise<UnknownRecord>;
  collect?(opts?: UnknownRecord, op?: OperationContextLike): Promise<UnknownRecord>;
}

export interface MineflayerDriverHost extends EventEmitter {
  profile: DriverProfileLike;
  resolveEndpoint: ((profile: { host: string; port?: number | string; fallbackPort?: number }, opts: { signal: AbortSignal }) => Promise<{ host: string; port: number }>) | undefined;
  createBotImpl: ((opts: UnknownRecord) => ConnectedMineflayerBotLike) | ((opts: never) => unknown) | undefined;
  loadPathfinder: ((bot: MineflayerBotLike) => void) | undefined;
  tryAcquireFallWaterLease: ((opts?: UnknownRecord) => FallWaterLeaseLike | null) | undefined;
  getFallWaterTimingEnvelope: (() => unknown) | undefined;
  plugins: UnknownRecord | undefined;
  usesNavigationEngine: boolean;
  blockPolicy: BlockWritePolicy;
  data: MinecraftDataLike;
  ledger: PlayerSlots;
  verifier: PlacementVerifier;
  actionTxn: ActionTxnManager;
  _activeHold: DriverActiveHold | null;
  _activeControlKeys: Set<string>;
  controls: AbortController;
  pending: Set<Promise<unknown>>;
  autoDefend: boolean;
  combatStepEvaluator: unknown;
  stopLatch: StopLatch;
  ownerRegistry: OwnerRegistry;
  _sharedAutonomyBound: boolean;
  _appliedStopGen: number;
  _hostArbiter: DriverArbiterLike | null;
  _isForegroundActive: (() => boolean) | null;
  _fallWaterReflexEnabled: boolean;
  autonomy: AutonomyStack;
  containerMemory: Omit<ContainerMemory, 'markStaleByChunk'> & {
    markStaleByChunk(chunkX: number, chunkZ: number, epoch?: number, dimension?: string): number;
  };
  isNavBlocked: (k: string, opts?: CellFenceArg) => boolean;
  isWriteFenced: (k: string, opts?: CellFenceArg) => boolean;
  isCellUncertain: (k: string, opts?: CellFenceArg) => boolean;
  pickupController: DriverPickupControllerLike | null;
  worldQuery: WorldQuery;
  _inGenericPlaceDepth: number;
  _wrappedGenericPlaceBots: WeakSet<object>;
  telemetryData: DriverTelemetryData;
  session: DriverSession | null;
  epoch: number;
  prepared: DriverPreparedPlacementLike | null;
  _lastEmittedReadiness: { epoch: number; state: string; reason: string | null } | null;
  navigationPort: DriverNavigationPortLike | null;
  rawView: TerrainViewLike | null;
  placementView: TerrainViewLike | null;
  view: TerrainViewLike | null;

  readonly bot: ConnectedMineflayerBotLike;
  readonly stopGeneration: number;

  // Core driver methods shared with composed sub-controllers
  _wrapBotGenericPlace(bot: MineflayerBotLike): void;
  _createGeometrySetFacade(): UnknownRecord;
  armSpawn(s: DriverSession): void;
  checkSpawn(s: DriverSession): void;
  _ensureQuickBarSynced(s: DriverSession | null, bot: MineflayerBotLike | null | undefined, op?: OperationContextLike | null): void;
  _emitReadinessIfChanged(reason?: string | null): void;
  authoritativeCount(name: string, lastSlot?: number): number;
  authoritativeInventorySeq(): number;
  authoritativeItems(bot: MineflayerBotLike | null | undefined, start?: number, end?: number): SlotItemLike[];
  snapshot(): UnknownRecord & { pos: Vec3Like; dimension: string; yaw?: unknown; ultrawarm?: unknown };
  dropNames(name: string, item: unknown): Set<string>;
  dimension(): string;
  rawBlock(pos: Vec3Like): BlockLike | null;
  _placementTerrain(): NavTerrainViewLike;
  terrain(): NavTerrainViewLike;
  workPose(): WorkPoseLike;
  geometry(terrain?: TerrainViewLike | null): object;
  runNavigation(goal: unknown, spec: unknown, op: OperationContextLike): Promise<UnknownRecord>;
  blockAt(pos: Vec3Like): string | null;
  droppedItems(radius: number, origin?: Vec3Like | null): UnknownRecord[];
  findBlocks(opts?: UnknownRecord): UnknownRecord[];
  findBlocksAsync(opts?: UnknownRecord, ctx?: OperationContextLike): Promise<UnknownRecord[]>;
  track<T>(promise: Promise<T> | T): Promise<T>;
  operation<T = unknown>(ctx: OperationContextLike | null | undefined, fn: (op: DriverOperationHandle) => T, cap?: string | null, target?: unknown): Promise<Awaited<T>>;
  _releaseActiveHold(session: DriverSession | null, bot: MineflayerBotLike | null | undefined, activeHold?: DriverActiveHold | null, hadShield?: boolean): boolean;
  waitForCondition(op: { guard: () => void; signal: AbortSignal }, checkFn: () => boolean, timeoutMs: number, events: readonly (readonly [unknown, string])[]): Promise<boolean>;
  isProtectedCell(pos: Vec3Like, dimension: string | null | undefined): boolean;
  itemCooldownRemainingMs(itemName: string, now?: number): number;
  useInput(bot: MineflayerBotLike, pos: Vec3Like, opts: UnknownRecord): unknown;

  // Cross-controller methods exposed on the driver facade
  ownOxygenLevel(): number | null;
  ownAirSupply(bot?: MineflayerBotLike | null): number | null | undefined;
  markRelated(entity: { id?: number | string | null } | null | undefined): void;
  recordForegroundAnchor(sessionOrOpts?: unknown, botArg?: unknown, optsArg?: UnknownRecord): void;
  foregroundAnchors(s: DriverSession, now: number): DriverForegroundAnchor[];
  recentAttackers(s: DriverSession, bot: MineflayerBotLike, now?: number): Set<unknown>;
  currentHazard(): string | null;
  activeLeash(bot?: MineflayerBotLike | null): UnknownRecord | null;
  computeThreatSample(s: DriverSession, bot: MineflayerBotLike, now?: number, opts?: UnknownRecord): UnknownRecord;
  _sampleReflexMotion(motion: unknown): UnknownRecord;
  vitalExits(motion: unknown, hazard: string | null, breath?: unknown): VitalExitPlan[];
  reflexContext(id: unknown, args: unknown, ctx?: UnknownRecord): UnknownRecord | undefined;
  _cancelSmoothGaze(s?: DriverSession | null): void;
  _tickSmoothGaze(s: DriverSession, bot: MineflayerBotLike, now?: number): void;
  _recordDamageSample(s: DriverSession, bot: MineflayerBotLike, now?: number): number;
  prepareJumpPlacement?(op: OperationContextLike, hit: WorkHitLike, options?: UnknownRecord): Promise<{ hit?: WorkHitLike }>;
  observeReflex(s: DriverSession, bot: MineflayerBotLike, now: number, emit: (ev: string, data: unknown) => void, opts?: UnknownRecord): void;
  captureSlotPacket(s: DriverSession, bot: MineflayerBotLike, p: UnknownRecord, bulk: boolean, inventory: boolean, armor: boolean, crafting?: boolean): void;
  _recordOpenedContainerSnapshot(s: DriverSession, opened?: unknown, win?: WindowLike | null, active?: unknown): void;
  inventoryWindow(window: WindowLike | null | undefined, op: OperationContextLike): UnknownRecord;
  withPinnedWindowClick(scope: UnknownRecord, fn: (pin: UnknownRecord) => unknown): Promise<unknown>;
  withDynamicWindowClick(opts: UnknownRecord | undefined, op: OperationContextLike, fn: (scope: UnknownRecord) => unknown): Promise<unknown>;
  inventoryWaitMs(op: OperationContextLike, maximum?: number): number;
  syncWindowOnce(window: WindowLike | null | undefined, scope: UnknownRecord, timeoutMs?: number): Promise<{ timedOut: boolean; failed?: boolean }>;
  syncEvidence(window: WindowLike | null | undefined, op: OperationContextLike, timeoutMs?: number): Promise<void>;
  syncPlayerInventory(op: OperationContextLike, ready?: (() => boolean) | null, timeoutMs?: number): Promise<void>;
  closeAbandonedPacketWindow(s: DriverSession | null, bot: MineflayerBotLike, windowId: number): boolean;
  closeWindowSafely(s: DriverSession | null, bot: MineflayerBotLike | null | undefined, win: WindowLike | null | undefined): boolean;
  equip(item: unknown, op: OperationContextLike): Promise<unknown>;
  _unequipHand(op: OperationContextLike): Promise<boolean>;
  workHit(mode: string, pos: Vec3Like, bot: MineflayerBotLike, opts?: UnknownRecord): WorkHitLike | null;
  sendLookPacket(yaw: number, pitch: number, op: OperationContextLike): void;
}
