import type { EventEmitter } from 'node:events';
import type { BlockWritePolicy } from '../policy/block-write-policy.js';
import type { OwnerRegistry } from '../policy/owner-registry.js';
import type { ActionTxnManager } from './action-txn.js';
import type { AutonomyStack, StopLatch } from './autonomy-stack.js';
import type { ContainerMemory } from './inventory/container-memory.js';
import type { PlayerSlots } from './inventory/player-slots.js';
import type { PlacementVerifier } from './placement-verifier.js';
import type { WorldQuery } from './world-query/index.js';

export interface Vec3Like {
  x: number;
  y: number;
  z: number;
}

export interface DriverSessionAmbience {
  weather: string | undefined;
  weatherAt: number;
  dayPhase: string | null | undefined;
  dayPhaseAt: number;
  ownersInside: Map<string, { inside: boolean; lastOutsideAt: number }>;
  ownerNearAt: number;
  tickCount: number;
}

export interface DriverSessionLifecycle {
  controller: AbortController;
  bot: any;
  removers: Array<() => void>;
  warnings: Map<string, number>;
  gate?: any;
  ended?: boolean;
  authPending: boolean;
  authTimer: ReturnType<typeof setTimeout> | null;
  levelId: string | number | null;
  respawnLevelChanged: boolean;
  waitingPhysicsAfterRespawn: boolean;
  quickBarSynced: boolean;
  sequenceCounter: { next: () => number } | null;
  chunkEventSeq: number;
  loadedChunkRadiusCache: { world: unknown; bcx: number; bcz: number; seq: number; radius: number | null } | null;
  ultrawarm: boolean | { ultrawarm?: boolean } | null;
  dimensionMeta: Record<string, any> | null;
  dimensionType?: any;
  dimensionTypes: Map<any, any>;
  dimension?: string | null;
  lastAlivePose?: any;
  lastDeathHint?: any;
  pendingDeathAt?: number | null;
}

export interface DriverSessionWindow {
  slotReceipt: number;
  windowPropertyReceipt?: number;
  writeGeneration: number;
  activeWrite: { epoch: number; signal: AbortSignal; tier: number; generation: number } | null;
  activeWindowClick: any;
  activeSyncWindow: any;
  allowSpawnSync: boolean;
  closingWindowId: number | null;
  closingWindowTracker: any;
  expectingWindowOpen: boolean;
  abandonedWindowOpen: { expiresAt: number; epoch: number } | null;
  closingOrphanWindow: { id: number; generation: number; epoch: number; expiresAt: number } | null;
  gatedWrite: any;
  playerCursor: { epoch?: number; dimension?: string | null; generation?: number; pos?: Vec3Like } | null;
  lastOpenedContainer: { block?: unknown; windowId?: unknown; epoch?: number; dimension?: string | null; generation?: number; pos?: Vec3Like } | null;
}

export interface DriverSessionReflex {
  navigationMemory: any;
  activeDigKeys: Map<string, number>;
  projectedPlaces: any;
  collectedBySelf: Map<number, Record<string, unknown>> & { delete(key: number | undefined): boolean };
  collectedByOther: Map<number, Record<string, unknown>> & { delete(key: number | undefined): boolean };
  collectEventSeq: number;
  entitySpawnKeys: Map<number, string>;
  entitySpawnSeq: number;
  trackedDrops: Map<number, any>;
  excludedDropIds: Set<number>;
  attributedDrops: Map<number, any>;
  cachedLosById: Map<number, any>;
  lastSamples: Map<string, any>;
  _seenHostiles: Set<number>;
  _seenCloseHostiles: Set<number>;
  _seenFusingCreepers: Set<number>;
  reflexProposals: any[];
  foregroundAnchors: any[];
  lastThreatSample: any;
  tactical: any;
  tacticalInputs: any;
  gaze: any;
  gazeCandidate: any;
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
  lastLosScanAt: number;
  lastPlayerLosScanAt: number;
  lastNearWorldMutationAt: number;
  lastVitalTrappedAt: number;
  fallWater: any;
  fallWaterLevel?: string | number | null;
  airSupply?: number | null;
  ownOxygenLevel?: number | null;
  suppressForeignBreath?: { prevOxygen: number | null } | null;
}

export interface DriverSessionCombat {
  damageKinds: Map<any, any>;
  damageTracker: any;
  attackers: Map<number, any>;
  relatedEntityIds: Map<any, number>;
  entityLastDamageAt: Map<number, number>;
  _defenseCache: unknown;
  _combatEpisodeStore: unknown;
  lastDamageEventAt: number;
  lastShieldBlockEndAt: number;
  shieldDisabledUntil: number;
  itemCooldowns: Map<string, number>;
  absorption: number;
  lastDamageSourceId: any;
  lastDamageSourceAt: number | null;
  lastDamageType: any;
  lastDamageTypeAt: number | null;
  shotTracker: any;
  attackSpeedAttr: any;
  shieldRaised: boolean;
  shieldRaisedAt?: number | null;
  activeEncounter: { tracker: Record<string, any>; closed: Set<number>; [key: string]: unknown } | null;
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
  combat?: { tracker: Record<string, any>; closed: Set<number>; [key: string]: unknown } | null;
}

export interface DriverTelemetryData {
  lastTickAt: number | null;
  tickDeltas: number[];
  blockPackets: number;
  inventoryPackets: number;
  lastWorldTime: { age: number; at: number } | null;
  serverTpsSamples: number[];
}

export interface MineflayerDriverHost extends EventEmitter {
  profile: any;
  resolveEndpoint: ((profile: unknown, opts: { signal: AbortSignal }) => Promise<{ host: string; port: number }>) | undefined;
  createBotImpl: any;
  loadPathfinder: ((bot: unknown) => void) | undefined;
  tryAcquireFallWaterLease: ((opts?: Record<string, unknown>) => any) | undefined;
  getFallWaterTimingEnvelope: (() => unknown) | undefined;
  plugins: Record<string, unknown> | undefined;
  usesNavigationEngine: boolean;
  blockPolicy: BlockWritePolicy;
  data: any;
  ledger: PlayerSlots;
  verifier: PlacementVerifier;
  actionTxn: ActionTxnManager;
  _activeHold: any;
  _activeControlKeys: Set<string>;
  controls: AbortController;
  pending: Set<Promise<unknown>>;
  autoDefend: boolean;
  combatStepEvaluator: unknown;
  stopLatch: StopLatch;
  ownerRegistry: OwnerRegistry;
  _sharedAutonomyBound: boolean;
  _appliedStopGen: number;
  _hostArbiter: any;
  _isForegroundActive: (() => boolean) | null;
  _fallWaterReflexEnabled: boolean;
  autonomy: AutonomyStack;
  containerMemory: Omit<ContainerMemory, 'markStaleByChunk'> & {
    markStaleByChunk(chunkX: number, chunkZ: number, epoch?: number, dimension?: string): number;
  };
  isNavBlocked: (k: string, opts?: Record<string, unknown>) => boolean;
  isWriteFenced: (k: string, opts?: Record<string, unknown>) => boolean;
  isCellUncertain: (k: string, opts?: Record<string, unknown>) => boolean;
  pickupController: any;
  worldQuery: WorldQuery;
  _inGenericPlaceDepth: number;
  _wrappedGenericPlaceBots: WeakSet<object>;
  telemetryData: DriverTelemetryData;
  session: DriverSession | null;
  epoch: number;
  prepared: any;
  _lastEmittedReadiness: { epoch: number; state: string; reason: string | null } | null;
  navigationPort: any;
  rawView: any;
  placementView: any;
  view: any;

  readonly bot: any;
  readonly stopGeneration: number;

  // Core driver methods shared with composed sub-controllers
  _wrapBotGenericPlace(bot: unknown): void;
  _createGeometrySetFacade(): Record<string, unknown>;
  armSpawn(s: DriverSession): void;
  checkSpawn(s: DriverSession): void;
  _ensureQuickBarSynced(s: DriverSession | null, bot: unknown, op?: unknown): void;
  _emitReadinessIfChanged(reason?: any): void;
  authoritativeCount(name: string, lastSlot?: number): number;
  authoritativeItems(bot: unknown, start?: number, end?: number): any[];
  dropNames(name: string, item: unknown): Set<string>;
  dimension(): string;
  rawBlock(pos: Vec3Like): any;
  _placementTerrain(): any;
  terrain(): any;
  workPose(): any;
  geometry(terrain?: unknown): any;
  runNavigation(goal: unknown, spec: unknown, op: unknown): Promise<any>;
  blockAt(pos: Vec3Like): string | null;
  droppedItems(radius: number, origin?: Vec3Like | null): Array<Record<string, unknown>>;
  findBlocks(opts?: Record<string, unknown>): Array<Record<string, unknown>>;
  findBlocksAsync(opts?: Record<string, unknown>, ctx?: unknown): Promise<Array<Record<string, unknown>>>;
  track<T>(promise: Promise<T> | T): Promise<T>;
  operation<T = any>(ctx: unknown, fn: (op: any) => T, cap?: string | null, target?: unknown): Promise<Awaited<T>>;
  _releaseActiveHold(session: DriverSession | null, bot: unknown, activeHold?: unknown, hadShield?: boolean): boolean;
  waitForCondition(op: any, checkFn: () => boolean, timeoutMs: number, events: any): Promise<boolean>;
  isProtectedCell(pos: Vec3Like, dimension: string | null | undefined): boolean;
  itemCooldownRemainingMs(itemName: string, now?: number): number;
  useInput(bot: unknown, pos: Vec3Like, opts: Record<string, unknown>): unknown;

  // Cross-controller methods exposed on the driver facade
  ownOxygenLevel(): any;
  ownAirSupply(bot?: unknown): any;
  markRelated(entity: { id?: number } | null | undefined): void;
  recordForegroundAnchor(sessionOrOpts?: unknown, botArg?: unknown, optsArg?: Record<string, unknown>): void;
  foregroundAnchors(s: DriverSession, now: number): Array<Record<string, any>>;
  recentAttackers(s: DriverSession, bot: unknown, now: number): Set<any>;
  currentHazard(): any;
  activeLeash(bot?: unknown): any;
  computeThreatSample(s: DriverSession, bot: unknown, now?: number, opts?: Record<string, unknown>): any;
  _sampleReflexMotion(motion: unknown): any;
  vitalExits(motion: unknown, hazard: string | null, breath?: unknown): any;
  reflexContext(id: unknown, args: unknown, ctx?: Record<string, unknown>): Record<string, any> | undefined;
  _cancelSmoothGaze(s?: DriverSession | null): void;
  _tickSmoothGaze(s: DriverSession, bot: unknown, now?: number): void;
  _recordDamageSample(s: DriverSession, bot: unknown, now?: number): number;
  prepareJumpPlacement?(op: unknown, hit: unknown, options?: Record<string, unknown>): Promise<{ hit?: unknown }>;
  observeReflex(s: DriverSession, bot: unknown, now: number, emit: (ev: string, data: unknown) => void, opts?: Record<string, unknown>): void;
  captureSlotPacket(s: DriverSession, bot: unknown, p: unknown, bulk: unknown, inventory: unknown, armor: unknown, crafting?: unknown): void;
  _recordOpenedContainerSnapshot(s: DriverSession, opened?: unknown, win?: unknown, active?: unknown): void;
  inventoryWindow(window: unknown, op: unknown): any;
  withPinnedWindowClick(scope: unknown, fn: (pin: any) => unknown): Promise<any>;
  withDynamicWindowClick(opts: Record<string, unknown> | undefined, op: unknown, fn: (scope: any) => unknown): Promise<any>;
  inventoryWaitMs(op: unknown, maximum?: number): number;
  syncWindowOnce(window: unknown, scope: Record<string, unknown>, timeoutMs?: number): Promise<{ timedOut: boolean; failed?: boolean }>;
  syncEvidence(window: unknown, op: unknown, timeoutMs?: number): Promise<void>;
  syncPlayerInventory(op: unknown, ready?: (() => boolean) | null, timeoutMs?: number): Promise<void>;
  closeAbandonedPacketWindow(s: DriverSession | null, bot: unknown, windowId: number): boolean;
  closeWindowSafely(s: DriverSession | null, bot: unknown, win: unknown): boolean;
  equip(item: unknown, op: unknown): Promise<any>;
  _unequipHand(op: unknown): Promise<boolean>;
  workHit(mode: string, pos: Vec3Like, bot: unknown, opts?: Record<string, unknown>): any;
  sendLookPacket(yaw: number, pitch: number, op: unknown): void;
}
