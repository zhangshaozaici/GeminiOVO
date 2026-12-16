import { EventEmitter } from 'node:events';
import type {
  CellFenceArg,
  DriverActiveHold,
  DriverArbiterLike,
  DriverNavigationPortLike,
  DriverOperationHandle,
  DriverPickupControllerLike,
  DriverPreparedPlacementLike,
  DriverSession,
  DriverTelemetryData,
  MineflayerDriverHost,
  Vec3Like,
} from './driver-types.js';
import type {
  BlockLike,
  ConnectedMineflayerBotLike,
  DriverProfileLike,
  MineflayerBotLike,
  MinecraftDataLike,
  OperationContextLike,
  SlotItemLike,
  UnknownRecord,
} from './protocol/types.js';
import { asRecord } from './protocol/types.js';
import { createDriverCoreWiring, type DriverCoreWiring } from './driver/driver-core-wiring.js';
import {
  createDriverSubsystems,
  executeControl,
  executeDrop,
  executeLook,
  executeMove,
  executeUse,
  executeWait,
  executeWindow,
  inspectWindow,
  type BotEventBridge,
  type CraftExecutor,
  type DigAndPlaceDriver,
  type DriverReflexObserver,
  type EquipExecutor,
  type WindowTransport,
} from './driver/driver-executors.js';
import {
  DEFAULT_CREATE_BOT_IMPL,
  armDriverSpawn,
  bindDriverNavigation,
  checkDriverSpawn,
  computeDriverTelemetry,
  connectDriver,
  disconnectDriver,
  emitReadinessIfChanged,
  ensureQuickBarSynced,
  getConnectedBot,
  readinessStateOf,
  setDriverAutonomyPolicy,
  setDriverAutonomyStack,
  setDriverEpoch,
  setDriverStopGeneration,
  waitForDriverSpawn,
  wrapBotGenericPlace,
} from './driver/driver-session.js';
import {
  buildDriverSnapshot,
  computeEffectiveSkyLight,
  driverDroppedItems,
  driverListOnlinePlayers,
  driverNearbyEntities,
  driverTrackPlayer,
  extractEntityMetaFields,
} from './driver/driver-snapshot.js';
import {
  buildDriverSlotSnapshot,
  buildDriverToolSnapshot,
  createDriverGeometrySetFacade,
  driverAuthoritativeItems,
  driverBedWorks,
  driverBlockAt,
  driverBlocksSight,
  driverDropNames,
  driverHarvestToolPolicy,
  driverHasActiveNavFences,
  driverHasPendingDoorOrPrepared,
  driverIsFullBlock,
  driverIsNavBlockedCell,
  driverIsPassable,
  driverIsProtectedCell,
  driverIsUltrawarm,
  driverIsWriteFencedCell,
  driverItemCooldownRemainingMs,
  driverKnownContainers,
  driverObservedBlock,
  driverPos,
  driverRawBlock,
  driverResolveExcludedDropPositions,
  driverRespawnAnchorWorks,
  driverScanAround,
  driverWaitForCondition,
} from './driver/driver-world.js';
import {
  createDriverNavigationHost,
  driverGeometry,
  driverNavigationTerrain,
  driverPlacementTerrain,
  driverRawTerrain,
  driverWorkPose,
  navigateDriver,
  navigateDriverShortStep,
  navigationTimingCtx,
  probeDriverNavigation,
  runDriverNavigation,
  type DriverTerrainView,
} from './driver/driver-nav-host.js';
import {
  driverAttackEntity,
  driverExpress,
  driverLookAt,
  driverOperation,
  driverRecordReflexOutcome,
  driverReleaseActiveHold,
  driverReleaseControlKeys,
  driverReleaseControlKeysOnly,
  driverStopControls,
  driverUseInput,
} from './driver/driver-actions.js';

export type { DriverSession, DriverTelemetryData, MineflayerDriverHost };
export { computeEffectiveSkyLight, extractEntityMetaFields };

export interface MineflayerDriverOptions {
  resolveEndpoint?: (profile: { host: string; port?: number | string; fallbackPort?: number }, opts: { signal: AbortSignal }) => Promise<{ host: string; port: number }>;
  createBotImpl?: ((opts: UnknownRecord) => ConnectedMineflayerBotLike) | typeof DEFAULT_CREATE_BOT_IMPL;
  digConfirmTimeoutMs?: number;
  plugins?: UnknownRecord;
  blockPolicy?: DriverCoreWiring['blockPolicy'];
  loadPathfinder?: (bot: MineflayerBotLike) => void;
  tryAcquireFallWaterLease?: MineflayerDriverHost['tryAcquireFallWaterLease'];
  getFallWaterTimingEnvelope?: () => unknown;
}

export function createMineflayerDriver(profileConfig: DriverProfileLike, options: MineflayerDriverOptions = {}) {
  return new MineflayerDriver(profileConfig, options);
}

export class MineflayerDriver extends EventEmitter implements MineflayerDriverHost {
  declare profile: DriverProfileLike;
  declare resolveEndpoint: MineflayerDriverOptions['resolveEndpoint'];
  declare createBotImpl: MineflayerDriverOptions['createBotImpl'];
  declare loadPathfinder: ((bot: MineflayerBotLike) => void) | undefined;
  declare tryAcquireFallWaterLease: MineflayerDriverHost['tryAcquireFallWaterLease'];
  declare getFallWaterTimingEnvelope: (() => unknown) | undefined;
  declare plugins: UnknownRecord | undefined;
  declare usesNavigationEngine: boolean;
  declare blockPolicy: DriverCoreWiring['blockPolicy'];
  declare data: MinecraftDataLike;
  declare ledger: DriverCoreWiring['ledger'];
  declare verifier: DriverCoreWiring['verifier'];
  declare actionTxn: DriverCoreWiring['actionTxn'];
  declare _activeHold: DriverActiveHold | null;
  declare _activeControlKeys: Set<string>;
  declare controls: AbortController;
  declare pending: Set<Promise<unknown>>;
  declare autoDefend: boolean;
  declare combatStepEvaluator: DriverCoreWiring['combatStepEvaluator'] | undefined;
  declare stopLatch: DriverCoreWiring['stopLatch'];
  declare ownerRegistry: DriverCoreWiring['ownerRegistry'];
  declare _sharedAutonomyBound: boolean;
  declare _appliedStopGen: number;
  declare _hostArbiter: DriverArbiterLike | null;
  declare _isForegroundActive: (() => boolean) | null;
  declare _fallWaterReflexEnabled: boolean;
  declare autonomy: DriverCoreWiring['autonomy'];
  declare containerMemory: DriverCoreWiring['containerMemory'];
  declare isNavBlocked: (k: string, opts?: CellFenceArg) => boolean;
  declare isWriteFenced: (k: string, opts?: CellFenceArg) => boolean;
  declare isCellUncertain: (k: string, opts?: CellFenceArg) => boolean;
  declare pickupController: DriverPickupControllerLike | null;
  declare worldQuery: DriverCoreWiring['worldQuery'];
  declare _inGenericPlaceDepth: number;
  declare _wrappedGenericPlaceBots: WeakSet<object>;
  declare telemetryData: DriverTelemetryData;
  declare session: DriverSession | null;
  declare epoch: number;
  declare prepared: DriverPreparedPlacementLike | null;
  declare _lastEmittedReadiness: { epoch: number; state: string; reason: string | null } | null;
  declare navigationPort: DriverNavigationPortLike | null;
  declare rawView: ReturnType<typeof driverRawTerrain> | null;
  declare placementView: ReturnType<typeof driverPlacementTerrain> | null;
  declare view: ReturnType<typeof driverNavigationTerrain> | null;
  readonly _sharedSubchunkCache: DriverCoreWiring['sharedSubchunkCache'];
  readonly windowTransport: WindowTransport;
  readonly reflexObserver: DriverReflexObserver;
  readonly equipExecutor: EquipExecutor;
  readonly digAndPlace: DigAndPlaceDriver;
  readonly craftExecutor: CraftExecutor;
  readonly eventBridge: BotEventBridge;

  constructor(
    profile: DriverProfileLike,
    {
      resolveEndpoint,
      createBotImpl = DEFAULT_CREATE_BOT_IMPL,
      digConfirmTimeoutMs,
      plugins,
      blockPolicy,
      loadPathfinder,
      tryAcquireFallWaterLease,
      getFallWaterTimingEnvelope,
    }: MineflayerDriverOptions = {},
  ) {
    super();
    this.profile = profile;
    this.resolveEndpoint = resolveEndpoint;
    this.createBotImpl = createBotImpl;
    this.loadPathfinder = loadPathfinder;
    this.tryAcquireFallWaterLease = tryAcquireFallWaterLease;
    this.getFallWaterTimingEnvelope = getFallWaterTimingEnvelope;
    this.plugins = plugins;
    this.usesNavigationEngine = true;
    this.epoch = 0;
    this.session = null;
    this.prepared = null;
    this._lastEmittedReadiness = null;
    this.navigationPort = null;
    this.rawView = null;
    this.placementView = null;
    this.view = null;
    this._activeHold = null;
    this._activeControlKeys = new Set();
    this.controls = new AbortController();
    this.pending = new Set();
    this.autoDefend = true;
    this._sharedAutonomyBound = false;
    this._appliedStopGen = 0;
    this._hostArbiter = null;
    this._isForegroundActive = null;
    this._fallWaterReflexEnabled = false;
    this._inGenericPlaceDepth = 0;
    this._wrappedGenericPlaceBots = new WeakSet();
    this.telemetryData = { lastTickAt: null, tickDeltas: [], blockPackets: 0, inventoryPackets: 0, lastWorldTime: null, serverTpsSamples: [] };

    const core = createDriverCoreWiring(this, profile, { blockPolicy, digConfirmTimeoutMs });
    this.blockPolicy = core.blockPolicy;
    this.data = core.data;
    this.ledger = core.ledger;
    this.verifier = core.verifier;
    this.actionTxn = core.actionTxn;
    this.combatStepEvaluator = core.combatStepEvaluator;
    this.stopLatch = core.stopLatch;
    this.ownerRegistry = core.ownerRegistry;
    this.autonomy = core.autonomy;
    this.containerMemory = core.containerMemory;
    this.isNavBlocked = core.isNavBlocked;
    this.isWriteFenced = core.isWriteFenced;
    this.isCellUncertain = core.isCellUncertain;
    this.pickupController = core.pickupController;
    this.worldQuery = core.worldQuery;
    this._sharedSubchunkCache = core.sharedSubchunkCache;

    const subs = createDriverSubsystems(this);
    this.windowTransport = subs.windowTransport;
    this.reflexObserver = subs.reflexObserver;
    this.equipExecutor = subs.equipExecutor;
    this.digAndPlace = subs.digAndPlace;
    this.craftExecutor = subs.craftExecutor;
    this.eventBridge = subs.eventBridge;
  }

  // Session, lifecycle & fencing
  _wrapBotGenericPlace(bot: MineflayerBotLike | null | undefined) { wrapBotGenericPlace(this, bot); }
  _hasPendingDoorOrPrepared(k: string, opts?: { includePrepared?: boolean; ignorePreparedPacket?: unknown }) { return driverHasPendingDoorOrPrepared(this, k, opts); }
  hasActiveNavFences(opts?: { includePrepared?: boolean; ignorePreparedPacket?: unknown }): boolean { return driverHasActiveNavFences(this, opts); }
  isNavBlockedCell(k: string, opts: CellFenceArg = {}): boolean { return driverIsNavBlockedCell(this, k, opts); }
  isWriteFencedCell(k: string, opts: CellFenceArg = {}): boolean { return driverIsWriteFencedCell(this, k, opts); }
  _createGeometrySetFacade(): UnknownRecord { return createDriverGeometrySetFacade(this); }
  connect(epoch: number) { return connectDriver(this, epoch); }
  armSpawn(s: DriverSession) { armDriverSpawn(this, s); }
  checkSpawn(s: DriverSession) { checkDriverSpawn(this, s); }
  _ensureQuickBarSynced(s: DriverSession | null, bot: MineflayerBotLike | null | undefined, op: OperationContextLike | null = null) { ensureQuickBarSynced(s, bot, op); }
  readinessState() { return readinessStateOf(this); }
  _emitReadinessIfChanged(reason: string | null = null) { emitReadinessIfChanged(this, reason); }
  waitForSpawn(epoch?: number) { return waitForDriverSpawn(this, epoch); }
  setEpoch(epoch: number) { setDriverEpoch(this, epoch); }
  setAutonomyStack(
    stack: DriverCoreWiring['autonomy'] | null | undefined,
    stopLatch: DriverCoreWiring['stopLatch'] | null = null,
    opts: { arbiter?: DriverArbiterLike | null; isForegroundActive?: (() => boolean) | null } = {},
  ) { setDriverAutonomyStack(this, stack, stopLatch, opts); }
  get stopGeneration() { return this.stopLatch.stopGeneration; }
  setStopGeneration(gen: number, sampleAt = Date.now()) { setDriverStopGeneration(this, gen, sampleAt); }
  setAutonomyPolicy(opts: { autoDefend?: boolean; fallWaterReflex?: boolean } = {}) { setDriverAutonomyPolicy(this, opts); }
  disconnect() { return disconnectDriver(this); }
  telemetry(): UnknownRecord { return computeDriverTelemetry(this); }
  getWorldFingerprint(): string | null { return this.session?.hashedSeed ?? null; }
  getWorldIdentity(): { hashedSeed: string | null; levelId: string | null; lanMotd: string | null; spawnPos: Vec3Like | null } | null {
    if (!this.session) return null;
    const rawSpawn = this.session.spawnPos ?? this.session.bot?.spawnPoint ?? null;
    const spawnRec = rawSpawn && typeof rawSpawn === 'object' ? (rawSpawn as { x?: unknown; y?: unknown; z?: unknown }) : null;
    const spawnPos =
      spawnRec && typeof spawnRec.x === 'number' && typeof spawnRec.y === 'number' && typeof spawnRec.z === 'number' &&
      Number.isFinite(spawnRec.x) && Number.isFinite(spawnRec.y) && Number.isFinite(spawnRec.z)
        ? { x: Math.floor(spawnRec.x), y: Math.floor(spawnRec.y), z: Math.floor(spawnRec.z) }
        : null;
    return {
      hashedSeed: this.session.hashedSeed ?? null,
      levelId: this.session.levelId != null ? String(this.session.levelId) : null,
      lanMotd: this.session.lanMotd ?? null,
      spawnPos,
    };
  }
  get bot(): ConnectedMineflayerBotLike { return getConnectedBot(this); }
  authoritativeCount(name: string, lastSlot = 45) { return this.ledger.count(name, lastSlot); }
  authoritativeInventorySeq() { return this.ledger.seq; }
  slotSnapshot() { return buildDriverSlotSnapshot(this); }
  dimension(): string { return this.bot.game.dimension ?? 'overworld'; }
  pos() { return driverPos(this); }

  // World, snapshot & observation queries
  snapshot() { return buildDriverSnapshot(this); }
  express(kind: string, opts: { entityId?: number | null; targetPos?: Vec3Like | null } = {}) { return driverExpress(this, kind, opts); }
  chat(line: string) { this.bot.chat?.(line); }
  rawBlock(pos: Vec3Like): BlockLike | null { return driverRawBlock(this, pos); }
  _rawTerrain(): DriverTerrainView { return driverRawTerrain(this); }
  _placementTerrain(): DriverTerrainView { return driverPlacementTerrain(this); }
  _navigationTerrain(opts?: { ignorePreparedPacket?: unknown }): DriverTerrainView { return driverNavigationTerrain(this, opts); }
  terrain(): DriverTerrainView { return this._navigationTerrain(); }
  scanAround(opts: UnknownRecord = {}) { return driverScanAround(this, opts); }
  bedWorks() { return driverBedWorks(this); }
  respawnAnchorWorks() { return driverRespawnAnchorWorks(this); }
  itemCooldownRemainingMs(itemName: string, now = Date.now()) { return driverItemCooldownRemainingMs(this, itemName, now); }
  isUltrawarm() { return driverIsUltrawarm(this); }
  knownContainers(radius = 32, origin: Vec3Like | null = null): UnknownRecord[] { return driverKnownContainers(this, radius, origin); }
  workPose() { return driverWorkPose(this); }
  geometry(terrain: DriverTerrainView = this.terrain()) { return driverGeometry(this, terrain); }
  bindNavigation(port: DriverNavigationPortLike | null | undefined) { bindDriverNavigation(this, port); }
  _navigationTimingCtx(ctx: UnknownRecord = {}) { return navigationTimingCtx(this, ctx); }
  navigate(goal: unknown, spec: unknown, ctx: OperationContextLike = {}) { return navigateDriver(this, goal, spec, ctx); }
  navigateShortStep(goal: unknown, spec: UnknownRecord | undefined, ctx: OperationContextLike = {}) { return navigateDriverShortStep(this, goal, spec, ctx); }
  harvestToolPolicy(raw: BlockLike | null | undefined, bot: MineflayerBotLike = this.bot) { return driverHarvestToolPolicy(this, raw, bot); }
  worldSnapshot(scope: UnknownRecord = {}) {
    return this.worldQuery.snapshot({
      epoch: this.epoch,
      dimension: this.session?.bot?.game?.dimension ?? this.session?.dimension ?? 'overworld',
      ...(scope && typeof scope === 'object' ? scope : {}),
    });
  }
  toolSnapshot(scope: UnknownRecord = {}): UnknownRecord { return buildDriverToolSnapshot(this, scope); }
  threatSample(): UnknownRecord {
    const s = this.session;
    if (!s?.bot) return {};
    const cachedShield = asRecord(s.lastThreatSample?.shield);
    if (s.lastThreatSample && Boolean(cachedShield?.raised) === Boolean(s.shieldRaised)) return s.lastThreatSample;
    return this.computeThreatSample(s, s.bot, Date.now());
  }
  _resolveExcludedDropPositions() { return driverResolveExcludedDropPositions(this); }
  _navigationHost(op: OperationContextLike, opts?: { readOnly?: boolean }) { return createDriverNavigationHost(this, op, opts); }
  runNavigation(goal: unknown, spec: unknown, op: OperationContextLike): Promise<UnknownRecord> { return runDriverNavigation(this, goal, spec, op); }
  probeNavigation(goalSet: unknown, spec: UnknownRecord = {}, ctx: OperationContextLike = {}) { return probeDriverNavigation(this, goalSet, spec, ctx); }
  blockAt(pos: Vec3Like) { return driverBlockAt(this, pos); }
  observedBlock(pos: Vec3Like) { return driverObservedBlock(this, pos); }
  isPassable(pos: Vec3Like) { return driverIsPassable(this, pos); }
  blocksSight(pos: Vec3Like) { return driverBlocksSight(this, pos); }
  isFullBlock(name: string) { return driverIsFullBlock(this, name); }
  nearbyEntities(radius = 24, origin: Vec3Like | null = null, username?: string) { return driverNearbyEntities(this, radius, origin, username); }
  listOnlinePlayers() { return driverListOnlinePlayers(this); }
  trackPlayer(player: string) { return driverTrackPlayer(this, player); }
  lookAt(point: Vec3Like, ctx: OperationContextLike = {}) { return driverLookAt(this, point, ctx); }
  droppedItems(radius: number, origin: Vec3Like | null = null) { return driverDroppedItems(this, radius, origin); }
  observeBlocks(opts: { positions: Vec3Like[]; includeProps?: boolean } = { positions: [] }, ctx: { guard?: () => void } | null = null) { return this.worldQuery.observeBlocks(opts, ctx); }
  observeBox(opts: { min: Vec3Like; max: Vec3Like; includeProps?: boolean }, ctx: { guard?: () => void } | null = null) { return this.worldQuery.observeBox(opts, ctx); }
  findBlocks(opts: UnknownRecord = {}) {
    const matches = this.worldQuery.findBlocksSync(opts);
    const s = this.session;
    s?.tactical?.rememberTargets?.(matches, s.bot?.entity?.position);
    return matches;
  }
  async findBlocksAsync(opts: UnknownRecord = {}, ctx: OperationContextLike | null = null) {
    const s = this.session;
    const epoch = this.epoch;
    const tactical = s?.tactical;
    const dimension = s?.bot?.game?.dimension;
    const matches = await this.worldQuery.findBlocks(opts, ctx);
    if (s === this.session && epoch === this.epoch && tactical === this.session?.tactical && dimension === s?.bot?.game?.dimension) {
      tactical?.rememberTargets?.(matches, s?.bot?.entity?.position);
    }
    return matches;
  }

  // Operations, controls & actions
  track<T>(promise: Promise<T> | T): Promise<T> {
    const task = Promise.resolve(promise);
    this.pending.add(task);
    task.then(() => this.pending.delete(task), () => this.pending.delete(task));
    return task;
  }
  operation<T = unknown>(
    ctx: OperationContextLike | null | undefined,
    fn: (op: DriverOperationHandle) => T,
    cap: string | null = null,
    target: unknown = null,
  ): Promise<Awaited<T>> { return driverOperation(this, ctx, fn, cap, target); }
  attackEntity(opts: UnknownRecord = {}, ctx: OperationContextLike = {}) { return driverAttackEntity(this, opts, ctx); }
  _releaseActiveHold(session: DriverSession | null, bot: MineflayerBotLike | null | undefined, activeHold: DriverActiveHold | null = this._activeHold, hadShield = Boolean(session?.shieldRaised)) {
    return driverReleaseActiveHold(this, session, bot, activeHold, hadShield);
  }
  _releaseControlKeysOnly(bot: MineflayerBotLike | null | undefined) { driverReleaseControlKeysOnly(this, bot); }
  releaseControlKeys(opts: { abortDig?: boolean } = {}) { return driverReleaseControlKeys(this, opts); }
  stopControls() { return driverStopControls(this); }
  recordReflexOutcome(entry: UnknownRecord = {}) { return driverRecordReflexOutcome(this, entry); }

  // Shared driver core helpers
  authoritativeItems(bot: MineflayerBotLike | null | undefined, start = 9, end = 46): SlotItemLike[] { return driverAuthoritativeItems(this, bot, start, end); }
  dropNames(name: string, item: unknown): Set<string> { return driverDropNames(this, name, item); }
  waitForCondition(op: Parameters<typeof driverWaitForCondition>[0], checkFn: () => boolean, timeoutMs: number, events: Parameters<typeof driverWaitForCondition>[3]) {
    return driverWaitForCondition(op, checkFn, timeoutMs, events);
  }
  isProtectedCell(pos: Vec3Like, dimension: string | null | undefined) { return driverIsProtectedCell(this, pos, dimension); }
  useInput(bot: Parameters<typeof driverUseInput>[0], pos: Vec3Like, opts: Record<string, unknown>) { return driverUseInput(bot, pos, opts); }

  // Thin forwarding facade to composed sub-controllers
  v5Use(args: Parameters<typeof executeUse>[1], ctx: Parameters<typeof executeUse>[2]) { return executeUse(this, args, ctx); }
  v5Window(args: Parameters<typeof executeWindow>[1], ctx: Parameters<typeof executeWindow>[2]) { return executeWindow(this, args, ctx); }
  v5InspectWindow() { return inspectWindow(this); }
  v5Look(args: Parameters<typeof executeLook>[1], ctx: Parameters<typeof executeLook>[2]) { return executeLook(this, args, ctx); }
  v5Control(args: Parameters<typeof executeControl>[1], ctx: Parameters<typeof executeControl>[2]) { return executeControl(this, args, ctx); }
  v5Wait(args: Parameters<typeof executeWait>[1], ctx: Parameters<typeof executeWait>[2]) { return executeWait(this, args, ctx); }
  v5Drop(args: Parameters<typeof executeDrop>[1], ctx: Parameters<typeof executeDrop>[2]) { return executeDrop(this, args, ctx); }
  v5Move(args: Record<string, unknown> = {}, ctx: Record<string, unknown> = {}) { return executeMove(this, args, ctx); }

  // Reflex observer facade
  markRelated(...args: Parameters<DriverReflexObserver['markRelated']>) { return this.reflexObserver.markRelated(...args); }
  ownOxygenLevel() { return this.reflexObserver.ownOxygenLevel(); }
  ownAirSupply(...args: Parameters<DriverReflexObserver['ownAirSupply']>) { return this.reflexObserver.ownAirSupply(...args); }
  _recordDamageSample(...args: Parameters<DriverReflexObserver['recordDamageSample']>) { return this.reflexObserver.recordDamageSample(...args); }
  computeThreatSample(...args: Parameters<DriverReflexObserver['computeThreatSample']>) { return this.reflexObserver.computeThreatSample(...args); }
  recordForegroundAnchor(...args: Parameters<DriverReflexObserver['recordForegroundAnchor']>) { return this.reflexObserver.recordForegroundAnchor(...args); }
  foregroundAnchors(...args: Parameters<DriverReflexObserver['foregroundAnchors']>) { return this.reflexObserver.foregroundAnchors(...args); }
  activeForegroundRetreat(...args: Parameters<DriverReflexObserver['activeForegroundRetreat']>) { return this.reflexObserver.activeForegroundRetreat(...args); }
  recentAttackers(...args: Parameters<DriverReflexObserver['recentAttackers']>) { return this.reflexObserver.recentAttackers(...args); }
  currentHazard() { return this.reflexObserver.currentHazard(); }
  hasActiveHazard(...args: Parameters<DriverReflexObserver['hasActiveHazard']>) { return this.reflexObserver.hasActiveHazard(...args); }
  canPreemptCombatTarget(...args: Parameters<DriverReflexObserver['canPreemptCombatTarget']>) { return this.reflexObserver.canPreemptCombatTarget(...args); }
  activeLeash(...args: Parameters<DriverReflexObserver['activeLeash']>) { return this.reflexObserver.activeLeash(...args); }
  _sampleReflexMotion(...args: Parameters<DriverReflexObserver['sampleReflexMotion']>) { return this.reflexObserver.sampleReflexMotion(...args); }
  vitalExits(...args: Parameters<DriverReflexObserver['vitalExits']>) { return this.reflexObserver.vitalExits(...args); }
  stampReflex(...args: Parameters<DriverReflexObserver['stampReflex']>) { return this.reflexObserver.stampReflex(...args); }
  reflexContext(...args: Parameters<DriverReflexObserver['reflexContext']>) { return this.reflexObserver.reflexContext(...args); }
  _planDefense(...args: Parameters<DriverReflexObserver['planDefense']>) { return this.reflexObserver.planDefense(...args); }
  resampleReflex(...args: Parameters<DriverReflexObserver['resampleReflex']>) { return this.reflexObserver.resampleReflex(...args); }
  _cancelSmoothGaze(...args: Parameters<DriverReflexObserver['cancelSmoothGaze']>) { return this.reflexObserver.cancelSmoothGaze(...args); }
  _tickSmoothGaze(...args: Parameters<DriverReflexObserver['tickSmoothGaze']>) { return this.reflexObserver.tickSmoothGaze(...args); }
  tacticalFrame() { return this.reflexObserver.tacticalFrame(); }
  observeReflex(...args: Parameters<DriverReflexObserver['observeReflex']>) { return this.reflexObserver.observeReflex(...args); }

  // Window transport facade
  _recordOpenedContainerSnapshot(...args: Parameters<WindowTransport['recordOpenedContainerSnapshot']>) { return this.windowTransport.recordOpenedContainerSnapshot(...args); }
  captureSlotPacket(...args: Parameters<WindowTransport['captureSlotPacket']>) { return this.windowTransport.captureSlotPacket(...args); }
  inventoryWindow(...args: Parameters<WindowTransport['inventoryWindow']>) { return this.windowTransport.inventoryWindow(...args); }
  withPinnedWindowClick(...args: Parameters<WindowTransport['withPinnedWindowClick']>) { return this.windowTransport.withPinnedWindowClick(...args); }
  withDynamicWindowClick(...args: Parameters<WindowTransport['withDynamicWindowClick']>) { return this.windowTransport.withDynamicWindowClick(...args); }
  inventoryWaitMs(...args: Parameters<WindowTransport['inventoryWaitMs']>) { return this.windowTransport.inventoryWaitMs(...args); }
  inventoryEvidence(...args: Parameters<WindowTransport['inventoryEvidence']>) { return this.windowTransport.inventoryEvidence(...args); }
  inventoryReady(...args: Parameters<WindowTransport['inventoryReady']>) { return this.windowTransport.inventoryReady(...args); }
  inventoryClick(...args: Parameters<WindowTransport['inventoryClick']>) { return this.windowTransport.inventoryClick(...args); }
  _dispatchRawWindowClick(...args: Parameters<WindowTransport['dispatchRawWindowClick']>) { return this.windowTransport.dispatchRawWindowClick(...args); }
  moveInventoryStack(...args: Parameters<WindowTransport['moveInventoryStack']>) { return this.windowTransport.moveInventoryStack(...args); }
  syncWindowOnce(...args: Parameters<WindowTransport['syncWindowOnce']>) { return this.windowTransport.syncWindowOnce(...args); }
  syncEvidence(...args: Parameters<WindowTransport['syncEvidence']>) { return this.windowTransport.syncEvidence(...args); }
  syncPlayerInventory(...args: Parameters<WindowTransport['syncPlayerInventory']>) { return this.windowTransport.syncPlayerInventory(...args); }
  closeAbandonedPacketWindow(...args: Parameters<WindowTransport['closeAbandonedPacketWindow']>) { return this.windowTransport.closeAbandonedPacketWindow(...args); }
  closeWindowSafely(...args: Parameters<WindowTransport['closeWindowSafely']>) { return this.windowTransport.closeWindowSafely(...args); }

  // Equip facade
  _unequipHand(...args: Parameters<EquipExecutor['unequipHand']>) { return this.equipExecutor.unequipHand(...args); }
  equip(...args: Parameters<EquipExecutor['equip']>) { return this.equipExecutor.equip(...args); }
  equipItem(...args: Parameters<EquipExecutor['equipItem']>) { return this.equipExecutor.equipItem(...args); }
  executePrepSteps(...args: Parameters<EquipExecutor['executePrepSteps']>) { return this.equipExecutor.executePrepSteps(...args); }

  // Dig & place facade
  workHit(...args: Parameters<DigAndPlaceDriver['workHit']>) { return this.digAndPlace.workHit(...args); }
  sendLookPacket(...args: Parameters<DigAndPlaceDriver['sendLookPacket']>) { return this.digAndPlace.sendLookPacket(...args); }
  aimOnWire(...args: Parameters<DigAndPlaceDriver['aimOnWire']>) { return this.digAndPlace.aimOnWire(...args); }
  placeHit(...args: Parameters<DigAndPlaceDriver['placeHit']>) { return this.digAndPlace.placeHit(...args); }
  prepareJumpPlacement(...args: Parameters<DigAndPlaceDriver['prepareJumpPlacement']>) { return this.digAndPlace.prepareJumpPlacement(...args); }
  preparePlacement(...args: Parameters<DigAndPlaceDriver['preparePlacement']>) { return this.digAndPlace.preparePlacement(...args); }
  placementInput(...args: Parameters<DigAndPlaceDriver['placementInput']>) { return this.digAndPlace.placementInput(...args); }
  sendPlacement(...args: Parameters<DigAndPlaceDriver['sendPlacement']>) { return this.digAndPlace.sendPlacement(...args); }
  pickup(...args: Parameters<DigAndPlaceDriver['pickup']>) { return this.digAndPlace.pickup(...args); }
  cutBlock(...args: Parameters<DigAndPlaceDriver['cutBlock']>) { return this.digAndPlace.cutBlock(...args); }
  digAt(...args: Parameters<DigAndPlaceDriver['digAt']>) { return this.digAndPlace.digAt(...args); }

  // Craft facade
  craft(...args: Parameters<CraftExecutor['craft']>) { return this.craftExecutor.craft(...args); }
  findRecipes(...args: Parameters<CraftExecutor['findRecipes']>) { return this.craftExecutor.findRecipes(...args); }
}
