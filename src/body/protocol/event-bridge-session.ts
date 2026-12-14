import { createSequenceCounter } from './input-763.js';
import type { ProtocolAdapter, ProtocolPacketChannel } from './protocol-adapter.js';
import { TacticalContext } from '../world/tactical-context.js';
import { ANCHOR_KINDS } from '../autonomy-stack.js';
import { resetCombatEpisodeEvidence } from '../combat/evidence.js';
import { ProjectileShotTracker } from '../combat/projectile-763.js';
import type {
  DriverSession,
  DriverSessionAmbience,
  DriverSessionCombat,
  DriverSessionLifecycle,
  DriverSessionReflex,
  DriverSessionWindow,
  DriverTacticalContextLike,
  MineflayerDriverHost,
} from '../driver-types.js';
import type { WindowTransport } from '../inventory/window-transport.js';
import type { DriverReflexObserver } from '../reflex/driver-reflex-observer.js';
import {
  asRecord,
  type ConnectedMineflayerBotLike,
  type DamageWindowTrackerLike,
  type EventSourceLike,
  type MineflayerBotLike,
  type UnknownRecord,
  type Vec3Like,
} from './types.js';
import { resetAir } from '../world/driver-helpers.js';

export type { WindowTransport, DriverReflexObserver };

const MAX_ITEM_COOLDOWNS = 128;
const MAX_ENTITY_LAST_DAMAGE = 256;
const ENTITY_DAMAGE_STALE_MS = 60_000;
const MAX_SESSION_WARNINGS = 64;

const LIFECYCLE_KEYS: ReadonlyArray<keyof DriverSessionLifecycle> = [
  'controller',
  'bot',
  'removers',
  'warnings',
  'gate',
  'ended',
  'authPending',
  'authTimer',
  'levelId',
  'hashedSeed',
  'respawnLevelChanged',
  'waitingPhysicsAfterRespawn',
  'quickBarSynced',
  'sequenceCounter',
  'chunkEventSeq',
  'loadedChunkRadiusCache',
  'ultrawarm',
  'dimensionMeta',
  'dimensionType',
  'dimensionTypes',
  'dimension',
  'lastAlivePose',
  'lastDeathHint',
  'pendingDeathAt',
];

const WINDOW_KEYS: ReadonlyArray<keyof DriverSessionWindow> = [
  'slotReceipt',
  'windowPropertyReceipt',
  'writeGeneration',
  'activeWrite',
  'foregroundRetreats',
  'activeWindowClick',
  'activeSyncWindow',
  'allowSpawnSync',
  'closingWindowId',
  'closingWindowTracker',
  'expectingWindowOpen',
  'abandonedWindowOpen',
  'closingOrphanWindow',
  'gatedWrite',
  'playerCursor',
  'lastOpenedContainer',
];

const REFLEX_KEYS: ReadonlyArray<keyof DriverSessionReflex> = [
  'navigationMemory',
  'activeDigKeys',
  'projectedPlaces',
  'collectedBySelf',
  'collectedByOther',
  'collectEventSeq',
  'entitySpawnKeys',
  'entitySpawnSeq',
  'trackedDrops',
  'excludedDropIds',
  'attributedDrops',
  'cachedLosById',
  'lastSamples',
  '_seenHostiles',
  '_seenCloseHostiles',
  '_seenFusingCreepers',
  'reflexProposals',
  'foregroundAnchors',
  'lastThreatSample',
  'tactical',
  'tacticalInputs',
  'gaze',
  'gazeCandidate',
  'lastGazeAt',
  'idleAloneSince',
  '_lastProposedGazeId',
  'curiositySeq',
  'idleGaze',
  'lastReflexEvalAt',
  'lastReflexHealth',
  'lastReflexFood',
  'lastReflexOxygen',
  'lastReflexSpawnSeq',
  'lastReflexSectionRev',
  'navActive',
  'buoyancyAllowedDuringDig',
  'buoyancyOwnsJump',
  'lastLosScanAt',
  'lastPlayerLosScanAt',
  'lastNearWorldMutationAt',
  'lastVitalTrappedAt',
  'fallWater',
  'fallWaterLevel',
  'airSupply',
  'ownOxygenLevel',
  'suppressForeignBreath',
];

const COMBAT_KEYS: ReadonlyArray<Exclude<keyof DriverSessionCombat, 'activeEncounter'>> = [
  'damageKinds',
  'damageTracker',
  'attackers',
  'ownerAttackers',
  'lastOwnerDamageAt',
  'relatedEntityIds',
  'entityLastDamageAt',
  '_defenseCache',
  '_combatEpisodeStore',
  'lastDamageEventAt',
  'lastShieldBlockEndAt',
  'shieldDisabledUntil',
  'itemCooldowns',
  'absorption',
  'lastDamageSourceId',
  'lastDamageSourceAt',
  'lastDamageType',
  'lastDamageTypeAt',
  'recentDamageEvents',
  'shotTracker',
  'attackSpeedAttr',
  'shieldRaised',
  'shieldRaisedAt',
  'combatPrepActive',
];

const GENERIC_WINDOW_MATCHERS: Record<string, (blockName: string) => boolean> = {
  generic_9x3: (n) => n === 'chest' || n === 'trapped_chest' || n === 'barrel' || n === 'ender_chest',
  generic_9x6: (n) => n === 'chest' || n === 'trapped_chest',
  generic_3x3: (n) => n === 'dispenser' || n === 'dropper',
  container: (n) => n === 'chest' || n === 'trapped_chest' || n === 'barrel' || n === 'ender_chest' || n === 'shulker_box' || n.endsWith('_shulker_box'),
  shulker_box: (n) => n === 'shulker_box' || n.endsWith('_shulker_box'),
};

export interface FallWaterHostLike extends UnknownRecord {
  lease?: unknown;
  fallPeakY?: number | null;
  sending?: boolean;
  tpsAt?: number | null;
  write?: (
    rawWrite: (type: string, data?: UnknownRecord, ...rest: unknown[]) => unknown,
    type: string,
    data: UnknownRecord | undefined,
    rest: unknown[],
  ) => unknown;
  interrupt?: (reason: string) => void;
  reset?: (reason: string) => void;
  ping?: (p: unknown, now: number) => void;
  tick?: (now: number) => void;
  controller?: {
    serverBlock?: (ev: UnknownRecord) => void;
    serverSlot?: (ev: UnknownRecord) => void;
  };
}

export interface CombatTrackerLike extends UnknownRecord {
  onDamageEvent?: (ev: UnknownRecord) => void;
  onEntityStatus?: (ev: UnknownRecord) => void;
  onEntityRemoved?: (ev: UnknownRecord) => void;
  onEntitySpawned?: (ev: UnknownRecord) => void;
}

export interface ShotTrackerLike extends UnknownRecord {
  setEpoch?: (epoch: number) => void;
  matchDamageEvent?: (ev: UnknownRecord) => void;
  onProjectileSpawned?: (ev: UnknownRecord) => void;
}

export interface BridgeBindContext {
  driver: MineflayerDriverHost;
  windowTransport: WindowTransport;
  reflexObserver: DriverReflexObserver;
  session: DriverSession;
  bot: MineflayerBotLike;
  channel: ProtocolPacketChannel | null;
  proto: ProtocolAdapter;
  on: (
    emitter: EventSourceLike | null | undefined,
    type: string,
    fn: (...args: unknown[]) => void,
    prepend?: boolean | { prepend?: boolean },
  ) => void;
  event: (type: string, payload: UnknownRecord) => void;
  sendReflex: () => void;
  recordCatchWarning: (warnKey: string) => void;
}

export function setBoundedCooldown(map: Map<string, number>, itemName: string, until: number, now: number): void {
  for (const [k, exp] of map) {
    if (exp <= now) map.delete(k);
  }
  if (map.has(itemName)) map.delete(itemName);
  while (map.size >= MAX_ITEM_COOLDOWNS) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
  map.set(itemName, until);
}

export function setBoundedEntityDamageAt(map: Map<number, number>, entityId: number, now: number): void {
  for (const [id, at] of map) {
    if (now - at > ENTITY_DAMAGE_STALE_MS) map.delete(id);
  }
  if (map.has(entityId)) map.delete(entityId);
  while (map.size >= MAX_ENTITY_LAST_DAMAGE) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
  map.set(entityId, now);
}

export function setBoundedWarning(map: Map<string, number>, warnKey: string, value: number): void {
  if (map.has(warnKey)) map.delete(warnKey);
  while (map.size >= MAX_SESSION_WARNINGS) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
  map.set(warnKey, value);
}

export function setBotOxygenLevel(bot: MineflayerBotLike, value: number | null | undefined): void {
  (bot as UnknownRecord).oxygenLevel = value;
}

export function asFallWater(raw: unknown): FallWaterHostLike | null {
  return asRecord(raw) as FallWaterHostLike | null;
}

export function createTacticalContext(): DriverTacticalContextLike {
  const inst: unknown = new TacticalContext();
  return inst as DriverTacticalContextLike;
}

function createFreshAmbience(): DriverSessionAmbience {
  return {
    weather: undefined,
    weatherAt: -Infinity,
    dayPhase: undefined,
    dayPhaseAt: -Infinity,
    ownersInside: new Map(),
    ownerNearAt: -Infinity,
    tickCount: 0,
  };
}

function bindBucket<B extends object>(target: UnknownRecord, bucket: B, keys: ReadonlyArray<keyof B>): void {
  for (const k of keys) {
    Object.defineProperty(target, k, {
      enumerable: true,
      configurable: true,
      get: () => bucket[k],
      set: (v: B[typeof k]) => { bucket[k] = v; },
    });
  }
}

function asDriverSession(raw: unknown): DriverSession {
  return raw as DriverSession;
}

function resetClearableField<T extends object, K extends keyof T>(obj: T, field: K, fallback: () => T[K]): void {
  const existing: unknown = obj[field];
  if (existing && typeof existing === 'object' && typeof (existing as { clear?: unknown }).clear === 'function') {
    (existing as { clear: () => void }).clear();
  } else {
    obj[field] = fallback();
  }
}

export function shouldInvalidateContainerMemory({
  prevName,
  prevProps,
  nextName,
  nextProps,
  knownType,
  partnerPos,
}: {
  prevName?: string | null;
  prevProps?: UnknownRecord | null;
  nextName?: string | null;
  nextProps?: UnknownRecord | null;
  knownType?: string | null;
  partnerPos?: Vec3Like | null;
}): boolean {
  if (!nextName) return true;
  if (prevName && prevName !== nextName) {
    return true;
  }
  const normKnown = typeof knownType === 'string'
    ? knownType.trim().toLowerCase().replace(/^minecraft:/, '')
    : null;
  if (normKnown) {
    if (Object.hasOwn(GENERIC_WINDOW_MATCHERS, normKnown)) {
      if (!GENERIC_WINDOW_MATCHERS[normKnown](nextName)) return true;
    } else if (normKnown !== nextName) {
      return true;
    }
  }
  if (nextName === 'chest' || nextName === 'trapped_chest') {
    const prevType = prevProps?.type ?? null;
    const nextType = nextProps?.type ?? null;
    if (prevType && nextType && prevType !== nextType) return true;
    if (partnerPos != null && nextType === 'single') return true;
    if (partnerPos == null && (nextType === 'left' || nextType === 'right')) return true;
  }
  return false;
}

function ensureSessionBuckets(
  driver: MineflayerDriverHost,
  windowTransport: WindowTransport,
  raw: DriverSession | UnknownRecord,
): DriverSession {
  const s = raw as UnknownRecord;
  if (s.lifecycle && s.window && s.reflex && s.combatState && s.ambience) {
    return raw as DriverSession;
  }
  const lifecycle: DriverSessionLifecycle = {
    controller: (s.controller as AbortController | undefined) ?? new AbortController(),
    bot: (s.bot ?? null) as ConnectedMineflayerBotLike,
    removers: (s.removers as Array<() => void> | undefined) ?? [],
    warnings: (s.warnings as Map<string, number> | undefined) ?? new Map(),
    gate: s.gate as DriverSessionLifecycle['gate'],
    ended: s.ended as boolean | undefined,
    authPending: Boolean(s.authPending),
    authTimer: (s.authTimer as ReturnType<typeof setTimeout> | null | undefined) ?? null,
    levelId: (s.levelId as string | number | null | undefined) ?? null,
    hashedSeed: (s.hashedSeed as string | null | undefined) ?? null,
    respawnLevelChanged: Boolean(s.respawnLevelChanged),
    waitingPhysicsAfterRespawn: Boolean(s.waitingPhysicsAfterRespawn),
    quickBarSynced: (s.quickBarSynced as boolean | undefined) ?? true,
    sequenceCounter: (s.sequenceCounter as { next: () => number } | null | undefined) ?? null,
    chunkEventSeq: (s.chunkEventSeq as number | undefined) ?? 0,
    loadedChunkRadiusCache: (s.loadedChunkRadiusCache as DriverSessionLifecycle['loadedChunkRadiusCache'] | undefined) ?? null,
    ultrawarm: (s.ultrawarm as DriverSessionLifecycle['ultrawarm'] | undefined) ?? null,
    dimensionMeta: (s.dimensionMeta as UnknownRecord | null | undefined) ?? null,
    dimensionType: s.dimensionType as DriverSessionLifecycle['dimensionType'],
    dimensionTypes: (s.dimensionTypes as Map<string | number, UnknownRecord> | undefined) ?? new Map(),
    dimension: s.dimension as string | null | undefined,
    lastAlivePose: s.lastAlivePose as Vec3Like | null | undefined,
    lastDeathHint: s.lastDeathHint as UnknownRecord | null | undefined,
    pendingDeathAt: s.pendingDeathAt as number | null | undefined,
  };

  let openedContainerState: DriverSessionWindow['lastOpenedContainer'] =
    (s.lastOpenedContainer as DriverSessionWindow['lastOpenedContainer'] | undefined) ?? null;
  const windowState: DriverSessionWindow = {
    slotReceipt: (s.slotReceipt as number | undefined) ?? 0,
    windowPropertyReceipt: s.windowPropertyReceipt as number | undefined,
    writeGeneration: (s.writeGeneration as number | undefined) ?? 0,
    activeWrite: (s.activeWrite as DriverSessionWindow['activeWrite'] | undefined) ?? null,
    foregroundRetreats: (s.foregroundRetreats as DriverSessionWindow['foregroundRetreats'] | undefined) ?? new Set(),
    activeWindowClick: (s.activeWindowClick as UnknownRecord | null | undefined) ?? null,
    activeSyncWindow: (s.activeSyncWindow as DriverSessionWindow['activeSyncWindow'] | undefined) ?? null,
    allowSpawnSync: Boolean(s.allowSpawnSync),
    closingWindowId: (s.closingWindowId as number | null | undefined) ?? null,
    closingWindowTracker: (s.closingWindowTracker as UnknownRecord | null | undefined) ?? null,
    expectingWindowOpen: Boolean(s.expectingWindowOpen),
    abandonedWindowOpen: (s.abandonedWindowOpen as DriverSessionWindow['abandonedWindowOpen'] | undefined) ?? null,
    closingOrphanWindow: (s.closingOrphanWindow as DriverSessionWindow['closingOrphanWindow'] | undefined) ?? null,
    gatedWrite: (s.gatedWrite as DriverSessionWindow['gatedWrite'] | undefined) ?? null,
    playerCursor: (s.playerCursor as DriverSessionWindow['playerCursor'] | undefined) ?? null,
    lastOpenedContainer: null,
  };
  Object.defineProperty(windowState, 'lastOpenedContainer', {
    enumerable: true,
    configurable: true,
    get: () => openedContainerState,
    set: (value: DriverSessionWindow['lastOpenedContainer']) => {
      openedContainerState = value ?? null;
      if (openedContainerState && driver.session === asDriverSession(s)) {
        windowTransport.recordOpenedContainerSnapshot(asDriverSession(s), openedContainerState);
      }
    },
  });

  const reflex: DriverSessionReflex = {
    navigationMemory: (s.navigationMemory as DriverSessionReflex['navigationMemory'] | undefined) ?? null,
    activeDigKeys: (s.activeDigKeys as Map<string, number> | undefined) ?? new Map(),
    projectedPlaces: (s.projectedPlaces as DriverSessionReflex['projectedPlaces'] | undefined) ?? driver._createGeometrySetFacade(),
    collectedBySelf: (s.collectedBySelf as DriverSessionReflex['collectedBySelf'] | undefined) ?? new Map(),
    collectedByOther: (s.collectedByOther as DriverSessionReflex['collectedByOther'] | undefined) ?? new Map(),
    collectEventSeq: (s.collectEventSeq as number | undefined) ?? 0,
    entitySpawnKeys: (s.entitySpawnKeys as Map<number, string> | undefined) ?? new Map(),
    entitySpawnSeq: (s.entitySpawnSeq as number | undefined) ?? 0,
    trackedDrops: (s.trackedDrops as Map<number, UnknownRecord> | undefined) ?? new Map(),
    excludedDropIds: (s.excludedDropIds as Set<number> | undefined) ?? new Set(),
    attributedDrops: (s.attributedDrops as Map<number, UnknownRecord> | undefined) ?? new Map(),
    cachedLosById: (s.cachedLosById as Map<number, UnknownRecord> | undefined) ?? new Map(),
    lastSamples: (s.lastSamples as Map<string | number, UnknownRecord> | undefined) ?? new Map(),
    _seenHostiles: (s._seenHostiles as Set<number> | undefined) ?? new Set(),
    _seenCloseHostiles: (s._seenCloseHostiles as Set<number> | undefined) ?? new Set(),
    _seenFusingCreepers: (s._seenFusingCreepers as Set<number> | undefined) ?? new Set(),
    reflexProposals: (s.reflexProposals as DriverSessionReflex['reflexProposals'] | undefined) ?? [],
    foregroundAnchors: (s.foregroundAnchors as DriverSessionReflex['foregroundAnchors'] | undefined) ?? [],
    lastThreatSample: (s.lastThreatSample as UnknownRecord | null | undefined) ?? null,
    tactical: (s.tactical as DriverSessionReflex['tactical'] | undefined) ?? createTacticalContext(),
    tacticalInputs: (s.tacticalInputs as DriverSessionReflex['tacticalInputs'] | undefined) ?? null,
    gaze: (s.gaze as UnknownRecord | null | undefined) ?? null,
    gazeCandidate: (s.gazeCandidate as DriverSessionReflex['gazeCandidate'] | undefined) ?? null,
    lastGazeAt: (s.lastGazeAt as number | null | undefined) ?? null,
    idleAloneSince: (s.idleAloneSince as number | null | undefined) ?? null,
    _lastProposedGazeId: (s._lastProposedGazeId as number | null | undefined) ?? null,
    curiositySeq: s.curiositySeq as number | undefined,
    idleGaze: s.idleGaze as boolean | undefined,
    lastReflexEvalAt: (s.lastReflexEvalAt as number | null | undefined) ?? null,
    lastReflexHealth: (s.lastReflexHealth as number | null | undefined) ?? null,
    lastReflexFood: (s.lastReflexFood as number | null | undefined) ?? null,
    lastReflexOxygen: (s.lastReflexOxygen as number | null | undefined) ?? null,
    lastReflexSpawnSeq: (s.lastReflexSpawnSeq as number | null | undefined) ?? null,
    lastReflexSectionRev: (s.lastReflexSectionRev as number | null | undefined) ?? null,
    navActive: Boolean(s.navActive),
    buoyancyAllowedDuringDig: Boolean(s.buoyancyAllowedDuringDig),
    buoyancyOwnsJump: Boolean(s.buoyancyOwnsJump),
    lastLosScanAt: (s.lastLosScanAt as number | undefined) ?? -Infinity,
    lastPlayerLosScanAt: (s.lastPlayerLosScanAt as number | undefined) ?? -Infinity,
    lastNearWorldMutationAt: (s.lastNearWorldMutationAt as number | undefined) ?? -Infinity,
    lastVitalTrappedAt: (s.lastVitalTrappedAt as number | undefined) ?? -Infinity,
    fallWater: (s.fallWater as UnknownRecord | null | undefined) ?? null,
    fallWaterLevel: s.fallWaterLevel as string | number | null | undefined,
    airSupply: s.airSupply as number | null | undefined,
    ownOxygenLevel: s.ownOxygenLevel as number | null | undefined,
    suppressForeignBreath: s.suppressForeignBreath as DriverSessionReflex['suppressForeignBreath'],
  };

  let shieldRaisedState = Boolean(s.shieldRaised);
  const combatState: DriverSessionCombat = {
    damageKinds: (s.damageKinds as DriverSessionCombat['damageKinds'] | undefined) ?? new Map(),
    damageTracker: (s.damageTracker ?? null) as DamageWindowTrackerLike,
    attackers: (s.attackers as DriverSessionCombat['attackers'] | undefined) ?? new Map(),
    ownerAttackers: (s.ownerAttackers as DriverSessionCombat['ownerAttackers'] | undefined) ?? new Map(),
    lastOwnerDamageAt: (s.lastOwnerDamageAt as number | null | undefined) ?? null,
    relatedEntityIds: (s.relatedEntityIds as DriverSessionCombat['relatedEntityIds'] | undefined) ?? new Map(),
    entityLastDamageAt: (s.entityLastDamageAt as Map<number, number> | undefined) ?? new Map(),
    _defenseCache: s._defenseCache ?? null,
    _combatEpisodeStore: s._combatEpisodeStore ?? null,
    lastDamageEventAt: (s.lastDamageEventAt as number | undefined) ?? -Infinity,
    lastShieldBlockEndAt: (s.lastShieldBlockEndAt as number | undefined) ?? -Infinity,
    shieldDisabledUntil: (s.shieldDisabledUntil as number | undefined) ?? 0,
    itemCooldowns: (s.itemCooldowns as Map<string, number> | undefined) ?? new Map(),
    absorption: (s.absorption as number | undefined) ?? 0,
    lastDamageSourceId: (s.lastDamageSourceId as number | null | undefined) ?? null,
    lastDamageSourceAt: (s.lastDamageSourceAt as number | null | undefined) ?? null,
    lastDamageType: (s.lastDamageType as string | null | undefined) ?? null,
    lastDamageTypeAt: (s.lastDamageTypeAt as number | null | undefined) ?? null,
    recentDamageEvents: Array.isArray(s.recentDamageEvents) ? (s.recentDamageEvents as DriverSessionCombat['recentDamageEvents']) : [],
    shotTracker: (s.shotTracker as DriverSessionCombat['shotTracker'] | undefined) ?? null,
    attackSpeedAttr: (s.attackSpeedAttr as number | UnknownRecord | null | undefined) ?? null,
    shieldRaised: false,
    shieldRaisedAt: s.shieldRaisedAt as number | null | undefined,
    activeEncounter: (s.combat as DriverSessionCombat['activeEncounter'] | undefined) ?? null,
    combatPrepActive: s.combatPrepActive as boolean | undefined,
  };
  Object.defineProperty(combatState, 'shieldRaised', {
    enumerable: true,
    configurable: true,
    get: () => shieldRaisedState,
    set: (value: unknown) => {
      const next = Boolean(value);
      if (shieldRaisedState && !next) combatState.lastShieldBlockEndAt = Date.now();
      if (shieldRaisedState !== next) reflex.lastThreatSample = null;
      shieldRaisedState = next;
    },
  });

  const ambience: DriverSessionAmbience = (s.ambience as DriverSessionAmbience | undefined) ?? createFreshAmbience();

  s.lifecycle = lifecycle;
  s.window = windowState;
  s.reflex = reflex;
  s.combatState = combatState;
  s.ambience = ambience;

  bindBucket(s, lifecycle, LIFECYCLE_KEYS);
  bindBucket(s, windowState, WINDOW_KEYS);
  bindBucket(s, reflex, REFLEX_KEYS);
  bindBucket(s, combatState, COMBAT_KEYS);
  Object.defineProperty(s, 'combat', {
    enumerable: true,
    configurable: true,
    get: () => combatState.activeEncounter,
    set: (v: DriverSessionCombat['activeEncounter']) => { combatState.activeEncounter = v ?? null; },
  });

  return asDriverSession(s);
}

export function resetDriverSessionState(
  driver: MineflayerDriverHost,
  windowTransport: WindowTransport,
  raw: DriverSession | UnknownRecord | null,
  mode = 'connect',
  { dimension = null }: { dimension?: string | null } = {},
): DriverSession | null {
  if (!raw) return null;
  const s = ensureSessionBuckets(driver, windowTransport, raw);
  const { lifecycle, window: winState, reflex, combatState } = s;

  if (mode !== 'respawn') {
    resetClearableField(reflex, 'activeDigKeys', () => new Map());
    resetClearableField(combatState, 'attackers', () => new Map());
    resetClearableField(combatState, 'ownerAttackers', () => new Map());
    resetClearableField(combatState, 'relatedEntityIds', () => new Map());
  }
  resetClearableField(reflex, 'projectedPlaces', () => driver._createGeometrySetFacade());
  resetClearableField(winState, 'foregroundRetreats', () => new Set());
  resetClearableField(lifecycle, 'warnings', () => new Map());
  resetClearableField(reflex, 'collectedBySelf', () => new Map());
  resetClearableField(reflex, 'collectedByOther', () => new Map());
  resetClearableField(reflex, 'entitySpawnKeys', () => new Map());
  resetClearableField(combatState, 'entityLastDamageAt', () => new Map());
  resetClearableField(reflex, 'trackedDrops', () => new Map());
  resetClearableField(reflex, 'excludedDropIds', () => new Set());
  resetClearableField(reflex, 'attributedDrops', () => new Map());
  resetClearableField(reflex, 'cachedLosById', () => new Map());
  resetClearableField(reflex, 'lastSamples', () => new Map());
  resetClearableField(reflex, '_seenHostiles', () => new Set());
  resetClearableField(reflex, '_seenCloseHostiles', () => new Set());
  resetClearableField(reflex, '_seenFusingCreepers', () => new Set());

  reflex.collectEventSeq = 0;
  winState.playerCursor = undefined;
  reflex.reflexProposals = [];
  reflex.foregroundAnchors = [];
  reflex.lastThreatSample = null;
  reflex.tactical = createTacticalContext();
  reflex.tacticalInputs = null;
  reflex.gaze = null;
  reflex.gazeCandidate = null;
  reflex.lastGazeAt = null;
  reflex.idleAloneSince = null;
  reflex._lastProposedGazeId = null;
  reflex.lastReflexEvalAt = null;
  delete reflex.lastReflexInWater;
  delete s.lastReflexInWater;
  reflex.lastReflexHealth = null;
  reflex.lastReflexFood = null;
  reflex.lastReflexOxygen = null;
  reflex.lastReflexSpawnSeq = null;
  reflex.lastReflexSectionRev = null;
  reflex.navActive = false;
  reflex.buoyancyAllowedDuringDig = false;
  reflex.buoyancyOwnsJump = false;
  lifecycle.loadedChunkRadiusCache = null;
  combatState._defenseCache = null;
  if (combatState._combatEpisodeStore) resetCombatEpisodeEvidence(combatState._combatEpisodeStore);
  combatState._combatEpisodeStore = null;
  reflex.lastLosScanAt = -Infinity;
  reflex.lastPlayerLosScanAt = -Infinity;
  reflex.lastNearWorldMutationAt = -Infinity;
  combatState.lastDamageEventAt = -Infinity;
  combatState.lastOwnerDamageAt = null;
  reflex.lastVitalTrappedAt = -Infinity;
  combatState.lastShieldBlockEndAt = -Infinity;
  combatState.shieldDisabledUntil = 0;
  if (!combatState.itemCooldowns) combatState.itemCooldowns = new Map();
  else if (mode === 'connect' || mode === 'respawn') combatState.itemCooldowns.clear();
  combatState.absorption = 0;
  combatState.lastDamageSourceId = null;
  combatState.lastDamageSourceAt = null;
  combatState.lastDamageType = null;
  combatState.lastDamageTypeAt = null;
  if (mode === 'connect' || mode === 'respawn') combatState.recentDamageEvents = [];

  if (mode === 'connect') {
    reflex.entitySpawnSeq = 0;
    winState.slotReceipt = 0;
    winState.writeGeneration = 0;
    lifecycle.chunkEventSeq = 0;
    s.ambience = createFreshAmbience();
    lifecycle.levelId = null;
    lifecycle.hashedSeed = null;
    lifecycle.respawnLevelChanged = false;
    lifecycle.waitingPhysicsAfterRespawn = false;
    lifecycle.quickBarSynced = true;
    lifecycle.sequenceCounter = createSequenceCounter(0);
    combatState.shotTracker = new ProjectileShotTracker({ epoch: driver.epoch });
    resetAir(s);
    combatState.attackSpeedAttr = null;
    winState.activeWrite = null;
    winState.activeWindowClick = null;
    winState.activeSyncWindow = null;
    winState.allowSpawnSync = false;
    winState.closingWindowId = null;
    winState.closingWindowTracker = null;
    winState.expectingWindowOpen = false;
    winState.abandonedWindowOpen = null;
    winState.closingOrphanWindow = null;
    winState.gatedWrite = null;
    lifecycle.authPending = false;
    lifecycle.authTimer = null;
  } else if (mode === 'epoch') {
    winState.lastOpenedContainer = null;
    winState.activeWrite = null;
    winState.writeGeneration++;
    winState.expectingWindowOpen = false;
    winState.abandonedWindowOpen = null;
    winState.closingOrphanWindow = null;
    (combatState.shotTracker as ShotTrackerLike | null)?.setEpoch?.(driver.epoch);
    const resetTracker = combatState.damageTracker?.reset as ((hp?: number, abs?: number) => void) | undefined;
    resetTracker?.call(combatState.damageTracker, lifecycle.bot?.health, 0);
  } else if (mode === 'respawn') {
    lifecycle.respawnLevelChanged = false;
    lifecycle.quickBarSynced = false;
    if (dimension !== null) lifecycle.dimension = dimension;
    lifecycle.chunkEventSeq = (lifecycle.chunkEventSeq ?? 0) + 1;
    driver.autonomy.clearAnchor(ANCHOR_KINDS.WORK);
    driver.autonomy.clearReturnIntent();
    winState.lastOpenedContainer = null;
    winState.expectingWindowOpen = false;
    winState.abandonedWindowOpen = null;
    winState.closingOrphanWindow = null;
    winState.playerCursor = null;
    if (winState.activeWindowClick) {
      winState.activeWindowClick.closed = true;
      winState.activeWindowClick.blocked = true;
    }
    winState.activeWindowClick = null;
    winState.activeSyncWindow = null;
    s.ambience = createFreshAmbience();
    (combatState.shotTracker as ShotTrackerLike | null)?.setEpoch?.(driver.epoch);
    const resetTracker = combatState.damageTracker?.reset as ((hp?: number, abs?: number) => void) | undefined;
    resetTracker?.call(combatState.damageTracker, lifecycle.bot?.health, 0);
    resetAir(s);
    combatState.attackSpeedAttr = null;
    driver.telemetryData.lastWorldTime = null;
  }
  return s;
}
