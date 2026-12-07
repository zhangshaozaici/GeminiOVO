import mineflayer from 'mineflayer';
import { ENTITY_METADATA_1201, ERROR_CODES as E, readEntityMetadata1201 } from '../../contracts/index.js';
import { createSequenceCounter } from './input-763.js';
import { installDig763 } from './dig-763.js';
import {
  clientChannel,
  getProtocolAdapter,
  type UnpackedMultiBlockRecord,
} from './protocol-adapter.js';
import { TacticalContext } from '../world/tactical-context.js';
import { ANCHOR_KINDS } from '../autonomy-stack.js';
import { resetCombatEpisodeEvidence } from '../combat/evidence.js';
import { ProjectileShotTracker, RANGED_DAMAGE_TYPES } from '../combat/projectile-763.js';
import { getRegistryTables, sectionCoord } from '../world-query/index.js';
import { handSlot, mapPlayerSetSlot, safeDroppedItem, type SlotPacketLike } from '../inventory/player-slots.js';
import { itemVariantKey } from '../inventory/capacity.js';
import type { ContainerMemoryRecord } from '../inventory/container-memory.js';
import type {
  DriverForegroundAnchor,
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
  errorCode,
  errorMessage,
  isVec3Like,
  type BlockLike,
  type ConnectedMineflayerBotLike,
  type DamageWindowTrackerLike,
  type EntityLike,
  type EventSourceLike,
  type MineflayerBotLike,
  type UnknownRecord,
  type Vec3Like,
  type WindowLike,
} from './types.js';
import { installDismountFix } from '../navigation/dismount-physics.js';
import { blockProperties, distance, key } from '../navigation/terrain.js';
import {
  NEAR_CHUNK_MUTATION_RADIUS,
  NEAR_WORLD_MUTATION_RADIUS,
  computeAttributeValue,
  deathHint,
  dimensionName,
  error,
  meleeTypes,
  normalize,
  point,
  vec,
  resetAir,
  samePoint,
  sourceId,
  toWorldAge,
  xyz,
} from '../world/driver-helpers.js';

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
  'shotTracker',
  'attackSpeedAttr',
  'shieldRaised',
  'shieldRaisedAt',
  'combatPrepActive',
];

function setBoundedCooldown(map: Map<string, number>, itemName: string, until: number, now: number): void {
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

function setBoundedEntityDamageAt(map: Map<number, number>, entityId: number, now: number): void {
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

function setBoundedWarning(map: Map<string, number>, warnKey: string, value: number): void {
  if (map.has(warnKey)) map.delete(warnKey);
  while (map.size >= MAX_SESSION_WARNINGS) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
  map.set(warnKey, value);
}

const GENERIC_WINDOW_MATCHERS: Record<string, (blockName: string) => boolean> = {
  generic_9x3: (n) => n === 'chest' || n === 'trapped_chest' || n === 'barrel' || n === 'ender_chest',
  generic_9x6: (n) => n === 'chest' || n === 'trapped_chest',
  generic_3x3: (n) => n === 'dispenser' || n === 'dropper',
  container: (n) => n === 'chest' || n === 'trapped_chest' || n === 'barrel' || n === 'ender_chest' || n === 'shulker_box' || n.endsWith('_shulker_box'),
  shulker_box: (n) => n === 'shulker_box' || n.endsWith('_shulker_box'),
};

interface FallWaterHostLike extends UnknownRecord {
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

interface CombatTrackerLike extends UnknownRecord {
  onDamageEvent?: (ev: UnknownRecord) => void;
  onEntityStatus?: (ev: UnknownRecord) => void;
  onEntityRemoved?: (ev: UnknownRecord) => void;
  onEntitySpawned?: (ev: UnknownRecord) => void;
}

interface ShotTrackerLike extends UnknownRecord {
  setEpoch?: (epoch: number) => void;
  matchDamageEvent?: (ev: UnknownRecord) => void;
  onProjectileSpawned?: (ev: UnknownRecord) => void;
}

interface DropRecord {
  id: number;
  uuid: string | null;
  item: string;
  count: number;
  variantKey: string | null;
  countKnown?: boolean;
  pos: { x: number; y: number; z: number };
  spawnSeq?: number;
  [key: string]: unknown;
}

type ParsedMultiBlockRecord = UnpackedMultiBlockRecord;

interface CapturedCellBeforePatch {
  existing: ContainerMemoryRecord | null;
  prevStateId: number | null;
  prevName: string | null;
  prevProps: UnknownRecord | null;
  dim: string;
}

function asFallWater(raw: unknown): FallWaterHostLike | null {
  return asRecord(raw) as FallWaterHostLike | null;
}

function asDriverSession(raw: unknown): DriverSession {
  return raw as DriverSession;
}

function createTacticalContext(): DriverTacticalContextLike {
  const inst: unknown = new TacticalContext();
  return inst as DriverTacticalContextLike;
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
    // Block replaced or broken (e.g. chest/barrel -> air or another block)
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
  // barrel[open], furnace/smoker/blast_furnace[lit] attribute flips must NOT invalidate container memory
  return false;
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

export class BotEventBridge {
  readonly driver: MineflayerDriverHost;
  readonly windowTransport: WindowTransport;
  readonly reflexObserver: DriverReflexObserver;

  constructor(driver: MineflayerDriverHost, windowTransport: WindowTransport, reflexObserver: DriverReflexObserver) {
    this.driver = driver;
    this.windowTransport = windowTransport;
    this.reflexObserver = reflexObserver;
  }

  private ensureSessionBuckets(raw: DriverSession | UnknownRecord): DriverSession {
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
      activeWindowClick: (s.activeWindowClick as UnknownRecord | null | undefined) ?? null,
      activeSyncWindow: (s.activeSyncWindow as DriverSessionWindow['activeSyncWindow'] | undefined) ?? null,
      allowSpawnSync: Boolean(s.allowSpawnSync),
      closingWindowId: (s.closingWindowId as number | null | undefined) ?? null,
      closingWindowTracker: (s.closingWindowTracker as UnknownRecord | null | undefined) ?? null,
      expectingWindowOpen: Boolean(s.expectingWindowOpen),
      abandonedWindowOpen: (s.abandonedWindowOpen as DriverSessionWindow['abandonedWindowOpen'] | undefined) ?? null,
      closingOrphanWindow: (s.closingOrphanWindow as DriverSessionWindow['closingOrphanWindow'] | undefined) ?? null,
      gatedWrite: (s.gatedWrite as UnknownRecord | null | undefined) ?? null,
      playerCursor: (s.playerCursor as DriverSessionWindow['playerCursor'] | undefined) ?? null,
      lastOpenedContainer: null,
    };
    Object.defineProperty(windowState, 'lastOpenedContainer', {
      enumerable: true,
      configurable: true,
      get: () => openedContainerState,
      set: (value: DriverSessionWindow['lastOpenedContainer']) => {
        openedContainerState = value ?? null;
        if (openedContainerState && this.driver.session === asDriverSession(s)) {
          this.windowTransport.recordOpenedContainerSnapshot(asDriverSession(s), openedContainerState);
        }
      },
    });

    const reflex: DriverSessionReflex = {
      navigationMemory: (s.navigationMemory as DriverSessionReflex['navigationMemory'] | undefined) ?? null,
      activeDigKeys: (s.activeDigKeys as Map<string, number> | undefined) ?? new Map(),
      projectedPlaces: (s.projectedPlaces as DriverSessionReflex['projectedPlaces'] | undefined) ?? this.driver._createGeometrySetFacade(),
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

    const bindBucket = (bucket: object, keys: readonly string[]) => {
      for (const k of keys) {
        Object.defineProperty(s, k, {
          enumerable: true,
          configurable: true,
          get: () => Reflect.get(bucket, k),
          set: (v: unknown) => { Reflect.set(bucket, k, v); },
        });
      }
    };

    s.lifecycle = lifecycle;
    s.window = windowState;
    s.reflex = reflex;
    s.combatState = combatState;
    s.ambience = ambience;

    bindBucket(lifecycle, LIFECYCLE_KEYS);
    bindBucket(windowState, WINDOW_KEYS);
    bindBucket(reflex, REFLEX_KEYS);
    bindBucket(combatState, COMBAT_KEYS);
    Object.defineProperty(s, 'combat', {
      enumerable: true,
      configurable: true,
      get: () => combatState.activeEncounter,
      set: (v: DriverSessionCombat['activeEncounter']) => { combatState.activeEncounter = v ?? null; },
    });

    return asDriverSession(s);
  }

  resetSessionState(raw: null, mode?: string, opts?: { dimension?: string | null }): null;
  resetSessionState(raw: DriverSession | UnknownRecord, mode?: string, opts?: { dimension?: string | null }): DriverSession;
  resetSessionState(raw: DriverSession | UnknownRecord | null, mode?: string, opts?: { dimension?: string | null }): DriverSession | null;
  resetSessionState(raw: DriverSession | UnknownRecord | null, mode = 'connect', { dimension = null }: { dimension?: string | null } = {}): DriverSession | null {
    if (!raw) return null;
    const s = this.ensureSessionBuckets(raw);
    const { lifecycle, window: winState, reflex, combatState } = s;

    const resetMap = (obj: object, k: string) => {
      const existing: unknown = Reflect.get(obj, k);
      if (existing && typeof (existing as { clear?: () => void }).clear === 'function') {
        (existing as { clear: () => void }).clear();
      } else {
        Reflect.set(obj, k, new Map());
      }
    };
    const resetSet = (obj: object, k: string) => {
      const existing: unknown = Reflect.get(obj, k);
      if (existing && typeof (existing as { clear?: () => void }).clear === 'function') {
        (existing as { clear: () => void }).clear();
      } else {
        Reflect.set(obj, k, new Set());
      }
    };
    const resetGeo = (obj: object, k: string) => {
      const existing: unknown = Reflect.get(obj, k);
      if (existing && typeof (existing as { clear?: () => void }).clear === 'function') {
        (existing as { clear: () => void }).clear();
      } else {
        Reflect.set(obj, k, this.driver._createGeometrySetFacade());
      }
    };

    if (mode !== 'respawn') {
      resetMap(reflex, 'activeDigKeys');
      resetMap(combatState, 'attackers');
      resetMap(combatState, 'relatedEntityIds');
    }
    resetGeo(reflex, 'projectedPlaces');
    resetMap(lifecycle, 'warnings');
    resetMap(reflex, 'collectedBySelf');
    resetMap(reflex, 'collectedByOther');
    resetMap(reflex, 'entitySpawnKeys');
    resetMap(combatState, 'entityLastDamageAt');
    resetMap(reflex, 'trackedDrops');
    resetSet(reflex, 'excludedDropIds');
    resetMap(reflex, 'attributedDrops');
    resetMap(reflex, 'cachedLosById');
    resetMap(reflex, 'lastSamples');
    resetSet(reflex, '_seenHostiles');
    resetSet(reflex, '_seenCloseHostiles');
    resetSet(reflex, '_seenFusingCreepers');

    reflex.collectEventSeq = 0;
    Reflect.set(winState, 'playerCursor', undefined);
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
    Reflect.deleteProperty(s, 'lastReflexInWater');
    reflex.lastReflexHealth = null;
    reflex.lastReflexFood = null;
    reflex.lastReflexOxygen = null;
    reflex.lastReflexSpawnSeq = null;
    reflex.lastReflexSectionRev = null;
    lifecycle.loadedChunkRadiusCache = null;
    combatState._defenseCache = null;
    if (combatState._combatEpisodeStore) resetCombatEpisodeEvidence(combatState._combatEpisodeStore);
    combatState._combatEpisodeStore = null;
    reflex.lastLosScanAt = -Infinity;
    reflex.lastPlayerLosScanAt = -Infinity;
    reflex.lastNearWorldMutationAt = -Infinity;
    combatState.lastDamageEventAt = -Infinity;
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

    if (mode === 'connect') {
      reflex.entitySpawnSeq = 0;
      winState.slotReceipt = 0;
      winState.writeGeneration = 0;
      lifecycle.chunkEventSeq = 0;
      s.ambience = createFreshAmbience();
      lifecycle.levelId = null;
      lifecycle.respawnLevelChanged = false;
      lifecycle.waitingPhysicsAfterRespawn = false;
      lifecycle.quickBarSynced = true;
      lifecycle.sequenceCounter = createSequenceCounter(0);
      Reflect.set(combatState, 'shotTracker', new ProjectileShotTracker({ epoch: this.driver.epoch }));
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
      (combatState.shotTracker as ShotTrackerLike | null)?.setEpoch?.(this.driver.epoch);
      const resetTracker = combatState.damageTracker?.reset as ((hp?: number, abs?: number) => void) | undefined;
      resetTracker?.call(combatState.damageTracker, lifecycle.bot?.health, 0);
    } else if (mode === 'respawn') {
      lifecycle.respawnLevelChanged = false;
      lifecycle.quickBarSynced = false;
      if (dimension !== null) lifecycle.dimension = dimension;
      lifecycle.chunkEventSeq = (lifecycle.chunkEventSeq ?? 0) + 1;
      this.driver.autonomy.clearAnchor(ANCHOR_KINDS.WORK);
      this.driver.autonomy.clearReturnIntent();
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
      (combatState.shotTracker as ShotTrackerLike | null)?.setEpoch?.(this.driver.epoch);
      const resetTracker = combatState.damageTracker?.reset as ((hp?: number, abs?: number) => void) | undefined;
      resetTracker?.call(combatState.damageTracker, lifecycle.bot?.health, 0);
      resetAir(s);
      combatState.attackSpeedAttr = null;
      this.driver.telemetryData.lastWorldTime = null;
    }
    return s;
  }

  bind(s: DriverSession, bot: MineflayerBotLike): void {
    const proto = getProtocolAdapter(bot.version);
    const channel = clientChannel(bot);
    const on = (
      emitter: EventSourceLike | null | undefined,
      type: string,
      fn: (...args: unknown[]) => void,
      prepend: boolean | { prepend?: boolean } = false,
    ) => {
      if (!emitter || typeof emitter.on !== 'function') return;
      const handler = (...args: unknown[]) => { if (this.driver.session === s && !s.ended) fn(...args); };
      const shouldPrepend = prepend === true || (typeof prepend === 'object' && prepend?.prepend === true);
      if (shouldPrepend && typeof emitter.prependListener === 'function') emitter.prependListener(type, handler);
      else emitter.on(type, handler);
      s.removers.push(() => emitter.off?.(type, handler));
    };
    on(bot, 'protocol_drift', (rawDrift: unknown) => {
      const drift = asRecord(rawDrift) ?? { message: String(rawDrift ?? 'protocol_drift') };
      const reason = typeof drift.target === 'string'
        ? drift.target
        : (typeof drift.reason === 'string' ? drift.reason : 'protocol_drift');
      this.driver.emit('trace', {
        epoch: this.driver.epoch,
        cat: 'protocol',
        event: 'protocol_drift',
        level: 'warn',
        ok: false,
        reason,
        detail: drift,
      });
    });
    const disposeDismount = installDismountFix(bot);
    if (typeof disposeDismount === 'function') s.removers.push(disposeDismount);
    s.removers.push(() => {
      if (s._combatEpisodeStore) {
        resetCombatEpisodeEvidence(s._combatEpisodeStore);
        s._combatEpisodeStore = null;
      }
    });
    const recordCatchWarning = (warnKey: string) => {
      if (!s.warnings) s.warnings = new Map();
      setBoundedWarning(s.warnings, warnKey, (s.warnings.get(warnKey) ?? 0) + 1);
    };
    this.driver._wrapBotGenericPlace(bot);
    if (!bot.dig763 && typeof bot.dig !== 'function') {
      const confirmTimeoutMs = this.driver.verifier?.digConfirmTimeoutMs;
      installDig763(bot, {
        ledger: this.driver.ledger,
        body: this.driver,
        getEpoch: () => this.driver.epoch,
        getDimension: () => this.driver.dimension(),
        sequenceCounter: s.sequenceCounter,
        ...(typeof confirmTimeoutMs === 'number' && Number.isFinite(confirmTimeoutMs) ? { confirmTimeoutMs } : {}),
      });
    }
    const dig763Rec = asRecord(bot.dig763);
    if (typeof dig763Rec?.destroy === 'function') {
      const destroyDig763 = dig763Rec.destroy as () => void;
      s.removers.push(() => destroyDig763.call(dig763Rec));
    }
    if (typeof bot.setControlState === 'function') {
      const rawSetControlState = bot.setControlState.bind(bot);
      const trackedSetControlState = (keyName: string, state: boolean) => {
        if (state) this.driver._activeControlKeys.add(keyName);
        else this.driver._activeControlKeys.delete(keyName);
        return rawSetControlState(keyName, state);
      };
      bot.setControlState = trackedSetControlState;
      s.removers.push(() => { if (bot.setControlState === trackedSetControlState) bot.setControlState = rawSetControlState; });
    }
    if (typeof channel?.write === 'function') {
      const client = channel;
      const rawWrite = (client.write as (type: string, data?: UnknownRecord, ...rest: unknown[]) => unknown).bind(client);
      const gatedWrite = (type: string, data?: UnknownRecord, ...rest: unknown[]): unknown => {
        const fw = asFallWater(s.fallWater);
        if (fw?.sending && fw.write) return fw.write(rawWrite, type, data, rest);
        if (type === 'window_click') {
          const isSyncProbe = data?.slot === -999 && data?.mode === 5 && data?.stateId === -1;
          const expectedWindowId = bot.currentWindow?.id ?? 0;
          const spawnAllowed = s.allowSpawnSync && !this.driver.controls.signal.aborted && data?.windowId === 0;
          const write = s.activeWrite;
          const writeAllowed = Boolean(write && !write.signal.aborted && write.epoch === this.driver.epoch && !this.driver.controls.signal.aborted);
          if (this.driver.session !== s || s.ended || data?.windowId !== expectedWindowId || (!spawnAllowed && !writeAllowed)) {
            if (!isSyncProbe && s.activeWindowClick) s.activeWindowClick.blocked = true;
            return false;
          }
          if (!isSyncProbe) {
            const pin = s.activeWindowClick;
            if (!pin) return false;
            if (pin.blocked || pin.pendingOpen || pin.closed) {
              pin.blocked = true;
              return false;
            }
            const liveWin = bot.currentWindow ?? bot.inventory;
            const sameWindow = pin.isPlayer ? !bot.currentWindow : bot.currentWindow === pin.window;
            const sameGen = this.driver.ledger.windowGeneration === pin.generation;
            if (liveWin !== pin.window || !sameWindow || !sameGen || data?.windowId !== pin.windowId) {
              pin.blocked = true;
              return false;
            }
            const hadSent = pin.sent;
            pin.sent = true;
            if (data?.slot === 0 && typeof pin.armResult === 'function') (pin.armResult as () => void)();
            const sent = rawWrite(type, data, ...rest);
            if (sent === false) { pin.sent = hadSent; pin.blocked = true; }
            return sent;
          } else if (s.activeSyncWindow) {
            const syncPin = asRecord(s.activeSyncWindow);
            const liveWin = bot.currentWindow ?? bot.inventory;
            const sameWindow = syncPin?.isPlayer ? !bot.currentWindow : bot.currentWindow === syncPin?.window;
            const sameGen = this.driver.ledger.windowGeneration === syncPin?.generation;
            if (liveWin !== syncPin?.window || !sameWindow || !sameGen || data?.windowId !== syncPin?.windowId) {
              return false;
            }
          }
        } else if (type === 'close_window') {
          const expectedWindowId = bot.currentWindow?.id ?? 0;
          const write = s.activeWrite;
          const writeAllowed = Boolean(write && !write.signal.aborted && write.epoch === this.driver.epoch && !this.driver.controls.signal.aborted);
          const cleanupAllowed = s.closingWindowId != null && data?.windowId === s.closingWindowId;
          const tracker = s.closingWindowTracker;
          const idMatches = data?.windowId === expectedWindowId || (cleanupAllowed && !bot.currentWindow);
          if (this.driver.session !== s || s.ended || !idMatches || (!writeAllowed && !cleanupAllowed)) {
            if (tracker) { tracker.sawWrite = true; tracker.failed = true; }
            return false;
          }
          const pin = s.activeWindowClick;
          if (pin && !pin.pendingOpen && !pin.blocked && !pin.isPlayer && data?.windowId === pin.windowId && bot.currentWindow === pin.window) {
            pin.clientClosed = true;
          }
          let sent: unknown;
          try { sent = rawWrite(type, data, ...rest); }
          catch (err) {
            if (tracker) { tracker.sawWrite = true; tracker.failed = true; }
            throw err;
          }
          if (tracker) {
            tracker.sawWrite = true;
            if (sent === false) tracker.failed = true;
          }
          return sent;
        }
        return rawWrite(type, data, ...rest);
      };
      Reflect.set(s, 'gatedWrite', gatedWrite);
      client.write = gatedWrite;
      s.removers.push(() => {
        if (client.write === gatedWrite) client.write = rawWrite;
        const curGated: unknown = Reflect.get(s, 'gatedWrite');
        if (curGated === gatedWrite) Reflect.set(s, 'gatedWrite', null);
      });
    }
    const event = (type: string, payload: UnknownRecord) => this.driver.emit(type, { epoch: this.driver.epoch, ...payload });
    const completeAuth = () => {
      if (!s.authPending) return;
      s.authPending = false;
      if (s.authTimer) clearTimeout(s.authTimer);
      s.authTimer = null;
      this.driver.emit('auth', { epoch: this.driver.epoch, state: 'authenticated' });
      this.driver.armSpawn(s);
    };
    on(channel, 'session', completeAuth);
    on(channel, 'connect', completeAuth);
    on(bot, 'connect', completeAuth);
    on(bot, 'login', completeAuth);
    on(channel, 'error', (err: unknown) => {
      const raw = err instanceof Error ? err.message : String(err ?? 'client error');
      const errCd = errorCode(err);
      const code = errCd && errCd.length ? `${errCd}: ` : '';
      const clean = raw.replace(/\s+/g, ' ').trim() || 'client error';
      console.warn(`[mineflayer:_client] ${code}${clean}`.slice(0, 256));
    });
    for (const type of ['error', 'kicked', 'end']) on(bot, type, (reason: unknown) => {
      const wasAuth = s.authPending;
      s.authPending = false;
      if (s.authTimer) clearTimeout(s.authTimer);
      s.authTimer = null;
      s.ended = true;
      asFallWater(s.fallWater)?.interrupt?.(type);
      if (wasAuth) s.gate?.reject?.(error(E.AUTH_FAILED, `Microsoft sign-in failed (${type}): ${errorMessage(reason)}`));
      else s.gate?.reject?.(error(E.NOT_CONNECTED, `Bot ${type}: ${String(reason)}`));
      this.driver.ledger.reset();
      event('lifecycle', { type, reason });
    });
    let reflexForceActive = false;
    let reflexForceDeferred = false;
    const sendReflex = () => {
      if (reflexForceActive) {
        reflexForceDeferred = true;
        return;
      }
      reflexForceActive = true;
      reflexForceDeferred = false;
      queueMicrotask(() => {
        const runDeferred = reflexForceDeferred;
        reflexForceActive = false;
        reflexForceDeferred = false;
        if (runDeferred && this.driver.session === s && !s.ended) {
          this.reflexObserver.observeReflex(s, bot, Date.now(), event, { forceEval: true });
        }
      });
      this.reflexObserver.observeReflex(s, bot, Date.now(), event, { forceEval: true });
    };
    const readWorldName = (packet: UnknownRecord | null) => {
      const worldState = asRecord(packet?.worldState);
      const raw = worldState?.worldName ?? packet?.worldName ?? null;
      return typeof raw === 'string' && raw.length ? raw.replace(/^minecraft:/, '') : null;
    };
    on(channel, 'login', (rawPacket: unknown) => {
      const packet = asRecord(rawPacket);
      asFallWater(s.fallWater)?.reset?.('login');
      resetAir(s);
      s.dimensionTypes = proto.decodeDimensionTypes(packet?.dimensionCodec);
      joinedDimension(packet);
      if (packet?.dimensionCodec) s.damageKinds = proto.decodeDamageTypes(packet.dimensionCodec);
      const levelId = readWorldName(packet);
      if (levelId) s.levelId = levelId;
    }, true);
    on(channel, 'respawn', (rawPacket: unknown) => {
      const packet = asRecord(rawPacket);
      s.quickBarSynced = false;
      asFallWater(s.fallWater)?.reset?.('respawn');
      joinedDimension(packet);
      const levelId = readWorldName(packet);
      if (s.levelId && levelId && levelId !== s.levelId) s.respawnLevelChanged = true;
      if (levelId) s.levelId = levelId;
      const last = asRecord(packet?.death), pos = point(last?.location), dimension = dimensionName(last?.dimensionName);
      if (pos && dimension) {
        const prior = s.lastDeathHint;
        const priorPos = asRecord(prior?.pos) as Partial<Vec3Like> | null;
        const at = s.pendingDeathAt ?? (prior?.dimension === dimension && samePoint(priorPos, pos) ? (prior.at as number | null) : null);
        s.lastDeathHint = deathHint(pos, dimension, at, 'respawn_packet');
      }
      s.pendingDeathAt = null;
    }, true);
    function joinedDimension(packet: UnknownRecord | null) {
      const state = asRecord(packet?.worldState) ?? packet;
      const type = state?.worldType ?? state?.dimension;
      s.dimensionType = typeof type === 'string' ? type.replace(/^minecraft:/, '') : null;
      s.fallWaterLevel = readWorldName(packet);
      const meta = s.dimensionType != null ? (s.dimensionTypes.get(s.dimensionType) ?? null) : null;
      s.dimensionMeta = meta;
      const uw = meta?.ultrawarm;
      s.ultrawarm = typeof uw === 'boolean' ? uw : (asRecord(uw) as { ultrawarm?: boolean } | null);
    }
    on(bot, 'game', () => {
      const dimKey = typeof s.dimensionType === 'string' || typeof s.dimensionType === 'number' ? s.dimensionType : null;
      const meta = bot.game?.dimension === s.dimensionType && dimKey != null ? (s.dimensionTypes.get(dimKey) ?? null) : null;
      s.dimensionMeta = meta;
      const uw = meta?.ultrawarm;
      s.ultrawarm = typeof uw === 'boolean' ? uw : (asRecord(uw) as { ultrawarm?: boolean } | null);
    });
    on(channel, 'player_info', (p: unknown) => asFallWater(s.fallWater)?.ping?.(p, Date.now()));
    on(bot, 'entityHurt', (victim: unknown, source: unknown) => {
      if (victim === bot.entity) this.reflexObserver.markRelated(source as EntityLike);
      else if (source === bot.entity) this.reflexObserver.markRelated(victim as EntityLike);
    });
    on(channel, 'damage_event', (rawP: unknown) => {
      const p = asRecord(rawP);
      if (!p) return;
      const entityId = typeof p.entityId === 'number' ? p.entityId : null;
      const own = bot.entity?.id, cause = sourceId(p.sourceCauseId), direct = sourceId(p.sourceDirectId);
      const sourceTypeId = typeof p.sourceTypeId === 'string' || typeof p.sourceTypeId === 'number' ? p.sourceTypeId : null;
      const rawType = sourceTypeId != null ? s.damageKinds.get(sourceTypeId) : undefined;
      const type = typeof rawType === 'string' ? rawType : undefined;
      const now = Date.now();
      if (entityId != null) setBoundedEntityDamageAt(s.entityLastDamageAt, entityId, now);
      s.lastDamageEventAt = now;
      if (own != null && entityId === own) {
        s.lastDamageSourceId = cause;
        s.lastDamageSourceAt = cause != null ? now : null;
        s.lastDamageType = type ?? null;
        s.lastDamageTypeAt = type ? now : null;
        if (cause != null && cause !== own) {
          setBoundedEntityDamageAt(s.entityLastDamageAt, cause, now);
          const attacker = bot.entities?.[cause];
          if (attacker) { s.attackers.set(cause, { entity: attacker, at: now }); this.reflexObserver.markRelated(attacker); }
        }
      }
      // For melee, both IDs must identify this bot. Animations without a
      // source are useful for display, never for attribution.
      const rangedType = Boolean(type && RANGED_DAMAGE_TYPES.has(type));
      const attributable = own != null && cause === own && direct === own && type === 'player_attack';
      const effCause = rangedType ? cause : (attributable ? own : (cause === own ? null : cause));
      const effDirect = rangedType ? direct : (attributable ? own : (direct === own ? null : direct));
      const tracker = s.combat?.tracker as CombatTrackerLike | undefined;
      tracker?.onDamageEvent?.({
        epoch: this.driver.epoch, targetId: entityId, targetUuid: entityId != null ? bot.entities?.[entityId]?.uuid : undefined,
        causeId: effCause, directId: effDirect, damageType: type, validAttackTypes: meleeTypes,
      });
      if (rangedType && !s.combat) {
        (s.shotTracker as ShotTrackerLike | null)?.matchDamageEvent?.({
          epoch: this.driver.epoch,
          targetId: entityId,
          targetUuid: entityId != null ? bot.entities?.[entityId]?.uuid : undefined,
          causeId: effCause,
          directId: effDirect,
          damageType: type,
          shooterEntityId: own,
        });
      }
      if (entityId === own) sendReflex();
    });
    on(channel, 'entity_status', (rawP: unknown) => {
      const p = asRecord(rawP);
      if (!p) return;
      const entityId = typeof p.entityId === 'number' ? p.entityId : null;
      if (p.entityStatus === proto.entityStatus.DEATH && entityId != null) s.combat?.closed.add(entityId);
      if (p.entityStatus === proto.entityStatus.SHIELD_DISABLE && entityId === bot.entity?.id) {
        const now = Date.now(), until = now + 5000;
        s.shieldDisabledUntil = Math.max(s.shieldDisabledUntil ?? 0, until);
        setBoundedCooldown(s.itemCooldowns, 'shield', Math.max(s.itemCooldowns.get('shield') ?? 0, until), now);
        sendReflex();
      }
      const tracker = s.combat?.tracker as CombatTrackerLike | undefined;
      tracker?.onEntityStatus?.({
        epoch: this.driver.epoch, entityId,
        entityUuid: entityId != null ? bot.entities?.[entityId]?.uuid : undefined, status: p.entityStatus,
      });
    });
    on(channel, 'set_cooldown', (rawP: unknown) => {
      const p = asRecord(rawP);
      const rawId = p?.itemID ?? p?.itemId;
      const itemEntry = typeof rawId === 'number' ? bot.registry?.items?.[rawId] : undefined;
      const itemName = rawId != null ? (typeof itemEntry?.name === 'string' ? itemEntry.name : String(rawId)) : null;
      if (!itemName) return;
      const ticks = Number(p?.cooldownTicks ?? p?.ticks ?? 0);
      if (ticks > 0) {
        const now = Date.now(), until = now + ticks * 50;
        setBoundedCooldown(s.itemCooldowns, itemName, until, now);
        if (itemName === 'shield') {
          s.shieldDisabledUntil = Math.max(s.shieldDisabledUntil ?? 0, until);
          sendReflex();
        }
      } else {
        s.itemCooldowns.delete(itemName);
        if (itemName === 'shield') s.shieldDisabledUntil = 0;
      }
    });
    const readDropInfo = (rawE: unknown): DropRecord | null => {
      const e = asRecord(rawE) as EntityLike | null;
      if (!e || e.name !== 'item' || e.isValid === false || !e.position) return null;
      const regRec = asRecord(bot.registry);
      const supportFeature = typeof regRec?.supportFeature === 'function'
        ? (regRec.supportFeature as (name: string) => unknown)
        : null;
      const metaIx = supportFeature ? supportFeature.call(bot.registry, 'metadataIxOfItem') : null;
      if (e.metadata && typeof metaIx === 'number' && !readEntityMetadata1201(e, metaIx)) return null;
      const getDroppedItem = typeof e.getDroppedItem === 'function'
        ? (e.getDroppedItem as () => { name?: string; count?: number; [key: string]: unknown } | null | undefined)
        : null;
      const dropped = getDroppedItem ? getDroppedItem.call(e) : null;
      if (!dropped?.name) return null;
      return {
        id: e.id, uuid: e.uuid ?? null, item: dropped.name, count: dropped.count ?? 1, variantKey: itemVariantKey(dropped),
        ...(dropped.count == null && { countKnown: false }), pos: xyz(e.position),
      };
    };
    const maybeAttributeDrop = (drop: DropRecord) => {
      const anchor = this.reflexObserver.foregroundAnchors(s, Date.now()).findLast((a: DriverForegroundAnchor) =>
        (!a.itemNames || a.itemNames.has(drop.item)) && distance(drop.pos, a.targetPos) <= 4);
      if (anchor) s.attributedDrops.set(drop.id, anchor);
    };
    const syncDropEntity = (e: unknown) => {
      const drop = readDropInfo(e);
      if (!drop) return;
      const prev = s.trackedDrops.get(drop.id) as DropRecord | undefined;
      if (!prev) {
        drop.spawnSeq = ++s.entitySpawnSeq;
        s.trackedDrops.set(drop.id, drop);
        maybeAttributeDrop(drop);
        event('drop', { type: 'spawn', drop, inventorySeq: this.driver.ledger.seq });
      } else if (distance(prev.pos, drop.pos) > 1e-4 || prev.count !== drop.count || prev.item !== drop.item) {
        drop.spawnSeq = prev.spawnSeq;
        s.trackedDrops.set(drop.id, drop);
        event('drop', { type: 'move', drop, inventorySeq: this.driver.ledger.seq });
      }
    };
    on(channel, 'entity_metadata', (rawP: unknown) => {
      const p = asRecord(rawP);
      if (!p || !Array.isArray(p.metadata)) return;
      const entityId = typeof p.entityId === 'number' ? p.entityId : null;
      const ownId = bot.entity?.id;
      const isOwn = ownId != null && entityId === ownId;
      const entity = (entityId != null ? bot.entities?.[entityId] : null) ?? (isOwn ? bot.entity : null);
      const entityName = entity?.name ?? (isOwn ? 'player' : null);
      if (entity?.name === 'item') queueMicrotask(() => { if (this.driver.session === s && !s.ended) syncDropEntity(entity); });
      const botEntityMeta = entityName ? asRecord(bot.registry?.entitiesByName?.[entityName]) : null;
      const dataEntityMeta = entityName ? asRecord(this.driver.data.entitiesByName?.[entityName]) : null;
      const rawMKeys = botEntityMeta?.metadataKeys ?? dataEntityMeta?.metadataKeys ?? null;
      const mKeys = Array.isArray(rawMKeys) ? (rawMKeys as string[]) : null;
      if (isOwn) {
        const absIdx = mKeys ? mKeys.indexOf('player_absorption') : ENTITY_METADATA_1201.player.player_absorption;
        if (absIdx >= 0) {
          const abs = p.metadata.find((m) => asRecord(m)?.key === absIdx);
          const absVal = asRecord(abs)?.value;
          if (typeof absVal === 'number' && Number.isFinite(absVal)) s.absorption = Math.max(0, absVal);
        }
      }
      const airIdx = mKeys ? mKeys.indexOf('air_supply') : ENTITY_METADATA_1201.entity.air_supply;
      if (airIdx < 0) return;
      const air = p.metadata.find((m) => asRecord(m)?.key === airIdx);
      const airVal = asRecord(air)?.value;
      if (typeof airVal !== 'number' || !Number.isFinite(airVal)) return;
      if (isOwn) {
        s.airSupply = Math.max(0, Math.round(airVal));
        s.suppressForeignBreath = null;
        const ox = Math.round(s.airSupply / 15);
        s.ownOxygenLevel = ox;
        bot.oxygenLevel = ox;
      } else {
        // Mineflayer may emit breath for another entity and overwrite its global mirror.
        const foreign = { prevOxygen: this.reflexObserver.ownOxygenLevel() };
        s.suppressForeignBreath = foreign;
        queueMicrotask(() => {
          if (this.driver.session === s && s.suppressForeignBreath === foreign) {
            Reflect.set(bot, 'oxygenLevel', foreign.prevOxygen);
            s.suppressForeignBreath = null;
          }
        });
      }
    }, true);
    const onAttributes = (rawP: unknown) => {
      const p = asRecord(rawP);
      if (bot.entity?.id == null || p?.entityId !== bot.entity.id) return;
      const props = Array.isArray(p.properties) ? p.properties : [];
      for (const rawProp of props) {
        const prop = asRecord(rawProp);
        const attrName = prop?.name ?? prop?.key;
        if (attrName === 'minecraft:generic.attack_speed' || attrName === 'generic.attack_speed') {
          s.attackSpeedAttr = computeAttributeValue(prop);
        }
      }
    };
    on(channel, 'entity_update_attributes', onAttributes);
    on(channel, 'update_attributes', onAttributes);
    const removed = (id: number, uuid: string | null | undefined) => {
      s.attackers.delete(id); s.relatedEntityIds.delete(id);
      if (s.entitySpawnKeys.delete(id)) s.entitySpawnSeq++;
      s.cachedLosById.delete(id); s.entityLastDamageAt.delete(id);
      s.attributedDrops.delete(id);
      s.excludedDropIds.delete(id);
      this.driver.autonomy?.clearDropBackoff?.(id);
      if (s.trackedDrops.has(id)) {
        const drop = s.trackedDrops.get(id);
        s.trackedDrops.delete(id);
        event('drop', { type: 'despawn', entityId: id, drop, inventorySeq: this.driver.ledger.seq });
      }
      s.combat?.closed.add(id);
      (s.combat?.tracker as CombatTrackerLike | undefined)?.onEntityRemoved?.({ epoch: this.driver.epoch, entityId: id, entityUuid: uuid });
    };
    on(bot, 'entityGone', (rawE: unknown) => {
      const e = asRecord(rawE) as EntityLike | null;
      if (e && typeof e.id === 'number') removed(e.id, e.uuid);
    });
    on(channel, 'entity_destroy', (rawP: unknown) => {
      const p = asRecord(rawP);
      if (!Array.isArray(p?.entityIds)) return;
      for (const id of p.entityIds) {
        if (typeof id === 'number') removed(id, bot.entities?.[id]?.uuid);
      }
    }, true);
    on(bot, 'entitySpawn', (rawE: unknown) => {
      const e = asRecord(rawE) as EntityLike | null;
      if (!e) return;
      if (typeof e.id === 'number') {
        const spawn = ++s.entitySpawnSeq;
        s.entitySpawnKeys.set(e.id, e.uuid ? `${e.id}:${e.uuid}` : `${e.id}:${spawn}`);
        s.cachedLosById.delete(e.id);
      }
      (s.combat?.tracker as CombatTrackerLike | undefined)?.onEntitySpawned?.({ epoch: this.driver.epoch, entityId: e.id, entityUuid: e.uuid });
      if (typeof e.id === 'number' && (e.type === 'projectile' || /arrow|trident|fireball|potion|firework/i.test(e.name ?? ''))) {
        const objectData = e.objectData;
        const shooterId = e.shooterId ?? e.ownerId ?? (typeof objectData === 'number' && Number.isInteger(objectData) && objectData > 0 ? objectData - 1 : null);
        (s.shotTracker as ShotTrackerLike | null)?.onProjectileSpawned?.({ epoch: this.driver.epoch, projectileId: e.id, projectileName: e.name ?? 'arrow', shooterId });
      }
      syncDropEntity(e);
    });
    on(bot, 'entityUpdate', syncDropEntity);
    on(bot, 'entityMoved', syncDropEntity);
    on(channel, 'collect', (rawP: unknown) => {
      const p = asRecord(rawP);
      if (!p) return;
      const collectedEntityId = typeof p.collectedEntityId === 'number' ? p.collectedEntityId : null;
      const collectorEntityId = typeof p.collectorEntityId === 'number' ? p.collectorEntityId : null;
      const tracked = collectedEntityId != null ? (s.trackedDrops.get(collectedEntityId) ?? null) : null;
      const e = collectedEntityId != null ? bot.entities?.[collectedEntityId] : undefined;
      const trackedItem = typeof tracked?.item === 'string' ? tracked.item : null;
      const trackedCount = typeof tracked?.count === 'number' ? tracked.count : null;
      const name = safeDroppedItem(bot, e)?.name ?? trackedItem ?? null;
      const selfCollect = collectorEntityId === bot.entity?.id;
      const pickupItemCount = typeof p.pickupItemCount === 'number' ? p.pickupItemCount : null;
      const now = Date.now(), count = Math.max(1, pickupItemCount ?? trackedCount ?? 1);
      if (collectedEntityId != null) {
        const eventSeq = (s.collectEventSeq = (s.collectEventSeq ?? 0) + 1);
        const destMap = selfCollect ? s.collectedBySelf : s.collectedByOther;
        const otherMap = selfCollect ? s.collectedByOther : s.collectedBySelf;
        otherMap?.delete(collectedEntityId);
        if (destMap) {
          if (destMap.size >= 128) destMap.delete(destMap.keys().next().value);
          destMap.set(collectedEntityId, {
            collectedEntityId,
            collectorEntityId,
            self: selfCollect,
            item: name,
            count,
            at: now,
            eventSeq,
          });
        }
      }
      if (collectedEntityId != null) this.driver.autonomy?.clearDropBackoff?.(collectedEntityId);
      if (collectedEntityId != null && (tracked || e?.name === 'item')) {
        s.trackedDrops.delete(collectedEntityId);
        s.attributedDrops.delete(collectedEntityId);
        event('drop', {
          type: 'collect', entityId: collectedEntityId, collectorEntityId,
          self: selfCollect, item: name, ...(pickupItemCount == null && { countKnown: false }),
          count: pickupItemCount ?? trackedCount ?? 1, drop: tracked, inventorySeq: this.driver.ledger.seq,
        });
      }
    });
    on(bot, 'death', () => {
      const pos = point(bot.entity?.position) ?? s.lastAlivePose;
      s.pendingDeathAt = Date.now();
      if (pos) s.lastDeathHint = deathHint(pos, dimensionName(bot.game?.dimension) ?? dimensionName(s.dimension), s.pendingDeathAt, 'observed_pose');
      resetAir(s);
      asFallWater(s.fallWater)?.interrupt?.('death'); s.ultrawarm = null; s.dimensionMeta = null;
      s.tactical = createTacticalContext(); s.tacticalInputs = null;
      if (s._combatEpisodeStore) resetCombatEpisodeEvidence(s._combatEpisodeStore);
      s._combatEpisodeStore = null;
      this.driver.autonomy.clearAnchor(ANCHOR_KINDS.WORK); this.driver.autonomy.clearReturnIntent();
      this.driver.autonomy.setEpoch?.(this.driver.epoch, 'death');
      this.driver._emitReadinessIfChanged('death');
      const hint = s.lastDeathHint;
      event('lifecycle', { type: 'death', ...(hint && { deathPos: hint.pos, deathDimension: hint.dimension, deathAt: hint.at, lastDeathHint: hint }) });
    });
    on(bot, 'respawn', () => {
      const oldWin = bot.currentWindow ?? null;
      bot.currentWindow = null;
      const dimension = bot.game?.dimension;
      const type = (s.dimension && dimension !== s.dimension) || s.respawnLevelChanged ? 'dimension' : 'respawn';
      if (type === 'dimension') {
        const edges = asRecord(s.navigationMemory?.edges);
        if (typeof edges?.clear === 'function') (edges.clear as () => void)();
      }
      this.driver.worldQuery.clear();
      this.resetSessionState(s, 'respawn', { dimension: dimension ?? null });
      const clientListenerCount = typeof channel?.listenerCount === 'function'
        ? channel.listenerCount('position')
        : 0;
      if (this.driver.createBotImpl === mineflayer.createBot || clientListenerCount > 0) {
        s.waitingPhysicsAfterRespawn = true;
      }
      this.driver.ledger.reset();
      if (oldWin) {
        try { bot.emit?.('windowClose', oldWin); } catch {
          recordCatchWarning('respawn_window_close_err');
        }
      }
      this.driver.autonomy.setEpoch?.(this.driver.epoch, type, { respawnPos: bot.entity?.position ? xyz(bot.entity.position) : null });
      event('lifecycle', {
        type, dimension, ...(s.levelId && { levelId: s.levelId }),
        ...(s.lastDeathHint && { lastDeathHint: s.lastDeathHint }),
      });
      this.driver._emitReadinessIfChanged(type);
      if (!s.gate) this.driver.armSpawn(s);
    });
    on(bot, 'spawn', () => {
      if (s.authPending) completeAuth();
      if (!s.gate) this.driver.armSpawn(s);
      // Keep self metadata received between respawn and the health/spawn packet.
      Reflect.set(bot, 'oxygenLevel', s.ownOxygenLevel);
      s.dimension = bot.game?.dimension;
      s.lastDamageSourceId = null;
      s.lastDamageSourceAt = null;
      s.lastDamageType = null;
      s.lastDamageTypeAt = null;
      const resetTracker = s.damageTracker?.reset as ((hp?: number, abs?: number) => void) | undefined;
      resetTracker?.call(s.damageTracker, bot.health, bot.entity?.absorption ?? bot.absorption ?? s.absorption ?? 0);
      if (s.gate) { s.gate.spawned = true; s.gate.spawnedAt = Date.now(); }
      this.driver.checkSpawn(s);
      if (s.gate?.done && !s.ended && s.quickBarSynced === false) this.driver._ensureQuickBarSynced(s, bot);
    });
    const onPhysicsReady = () => {
      if ((bot.health ?? 0) > 0) s.lastAlivePose = point(bot.entity?.position);
      if (s.waitingPhysicsAfterRespawn) {
        s.waitingPhysicsAfterRespawn = false;
        this.driver.checkSpawn(s);
      }
    };
    on(bot, 'forcedMove', onPhysicsReady);
    on(bot, 'forcedMove', () => {
      const fw = asFallWater(s.fallWater);
      if (fw?.lease) fw.interrupt?.('position_corrected');
      else if (fw) fw.fallPeakY = null;
    });
    on(bot, 'physicsTick', onPhysicsReady);
    // 4.39's legacy chat pattern also matches formatted system text. Keep
    // packet provenance by object identity; never extract a user from system text.
    const playerMessages = new WeakMap<object, unknown>();
    on(bot, 'message', (message: unknown, position: unknown, sender: unknown) => {
      if (position === 'chat' && sender && message && typeof message === 'object') playerMessages.set(message, sender);
    });
    on(bot, 'chat', (name: unknown, text: unknown, _translate: unknown, message: unknown) => {
      const nameStr = typeof name === 'string' ? name : '';
      const uuid = bot.players?.[nameStr]?.uuid ?? null;
      if (nameStr === bot.username || (message && typeof message === 'object' && (!playerMessages.has(message) ||
          (uuid && playerMessages.get(message) !== uuid)))) return;
      event('chat', { name: nameStr, text, uuid });
    });
    on(bot, 'health', () => {
      const now = Date.now();
      this.reflexObserver.recordDamageSample(s, bot, now);
      for (const [type, value, threshold] of [['low_food', bot.food ?? 20, 14], ['low_health', bot.health ?? 20, 12]] as const) {
        if (value <= threshold && now - (s.warnings.get(type) ?? -Infinity) >= 10000) {
          setBoundedWarning(s.warnings, type, now); event('environment', { type, text: `${type}: ${value}` });
        }
      }
      sendReflex();
    });
    on(bot, 'breath', () => {
      if (s.suppressForeignBreath) {
        const { prevOxygen } = s.suppressForeignBreath;
        s.suppressForeignBreath = null;
        Reflect.set(bot, 'oxygenLevel', prevOxygen);
        return;
      }
      sendReflex();
    });
    on(channel, 'update_time', (rawPacket: unknown) => {
      const packet = asRecord(rawPacket);
      const age = toWorldAge(packet?.age);
      if (age == null) return;
      const now = Date.now(), prev = this.driver.telemetryData.lastWorldTime;
      const fw = asFallWater(s.fallWater);
      if (prev && age > prev.age && now > prev.at) {
        const tps = Math.min(20, ((age - prev.age) * 1000) / (now - prev.at));
        if (fw) fw.tpsAt = now;
        this.driver.telemetryData.serverTpsSamples.push(tps);
        if (this.driver.telemetryData.serverTpsSamples.length > 20) this.driver.telemetryData.serverTpsSamples.shift();
      } else if (fw) fw.tpsAt = null;
      this.driver.telemetryData.lastWorldTime = { age, at: now };
    });
    const invalidateTactical = (pos: unknown, isChunk?: boolean) => {
      const fn = asRecord(s.tactical)?.invalidate;
      if (typeof fn === 'function') (fn as (pos: unknown, isChunk?: boolean) => void).call(s.tactical, pos, isChunk);
    };
    const markWorldMutation = (pos: Vec3Like | null | undefined) => {
      const botPos = bot.entity?.position;
      if (botPos && pos && distance(pos, botPos) <= NEAR_WORLD_MUTATION_RADIUS) s.lastNearWorldMutationAt = Date.now();
      invalidateTactical(pos);
    };
    const markChunkMutation = (cx: number, cz: number) => {
      const botPos = bot.entity?.position;
      if (botPos) {
        const bcx = sectionCoord(botPos.x), bcz = sectionCoord(botPos.z);
        if (Math.abs(cx - bcx) <= NEAR_CHUNK_MUTATION_RADIUS && Math.abs(cz - bcz) <= NEAR_CHUNK_MUTATION_RADIUS) {
          s.lastNearWorldMutationAt = Date.now();
        }
      }
    };
    const syncPatched = new Map<string, { stateId: number | undefined; source: string }>();
    let syncFlushScheduled = false;
    const noteSyncPatch = (k: string, stateId: number | undefined, source: string) => {
      if (!syncFlushScheduled) {
        syncFlushScheduled = true;
        queueMicrotask(() => { syncPatched.clear(); syncFlushScheduled = false; });
      }
      syncPatched.set(k, { stateId, source });
    };
    const captureCellBeforePatch = (pos: Vec3Like): CapturedCellBeforePatch => {
      const dim = bot.game?.dimension ?? 'overworld';
      const existing = this.driver.containerMemory?.get?.({ epoch: this.driver.epoch, dimension: dim, pos }) ?? null;
      if (!existing) return { existing: null, prevStateId: null, prevName: null, prevProps: null, dim };
      let prevStateId: number | null = null;
      try {
        const si = this.driver.worldQuery?.sectionIndex as { getStateId?: (pos: Vec3Like) => number | null | undefined } | undefined;
        if (si && typeof si.getStateId === 'function') prevStateId = si.getStateId(pos) ?? null;
      } catch {
        recordCatchWarning('container_invalidation_section_read_err');
      }
      if (prevStateId == null) {
        try { prevStateId = bot.blockAt?.(vec(pos))?.stateId ?? null; } catch {
          recordCatchWarning('container_invalidation_block_read_err');
        }
      }
      const prevDef = prevStateId != null ? bot.registry?.blocksByStateId?.[prevStateId] : null;
      const prevName = typeof prevDef?.name === 'string' ? normalize(prevDef.name) : null;
      const prevProps = prevDef && prevStateId != null ? (blockProperties(prevDef, prevStateId) as UnknownRecord) : null;
      return { existing, prevStateId, prevName, prevProps, dim };
    };
    const maybeInvalidateContainer = (pos: Vec3Like, nextStateId: number | undefined, preCaptured: CapturedCellBeforePatch | null) => {
      const dim = preCaptured?.dim ?? (bot.game?.dimension ?? 'overworld');
      if (!preCaptured?.existing) {
        this.driver.containerMemory?.invalidatePos?.({ epoch: this.driver.epoch, dimension: dim, pos });
        return;
      }
      const { existing, prevName, prevProps } = preCaptured;
      const nextDef = nextStateId != null ? bot.registry?.blocksByStateId?.[nextStateId] : null;
      const nextName = typeof nextDef?.name === 'string' ? normalize(nextDef.name) : null;
      const nextProps = nextDef && nextStateId != null ? (blockProperties(nextDef, nextStateId) as UnknownRecord) : null;
      const knownType = typeof existing.containerType === 'string'
        ? normalize(existing.containerType.replace(/^minecraft:/, ''))
        : null;
      const shouldInvalidate = shouldInvalidateContainerMemory({
        prevName,
        prevProps,
        nextName,
        nextProps,
        knownType,
        partnerPos: existing.partnerPos,
      });
      if (shouldInvalidate) {
        this.driver.containerMemory?.invalidatePos?.({ epoch: this.driver.epoch, dimension: dim, pos });
      }
    };
    const patchWorldCell = (pos: Vec3Like, stateId: number | undefined = undefined, preCaptured: CapturedCellBeforePatch | null = null) => {
      const before = preCaptured ?? captureCellBeforePatch(pos);
      markWorldMutation(pos);
      if (typeof this.driver.worldQuery.patchPos === 'function') this.driver.worldQuery.patchPos(pos, stateId);
      else this.driver.worldQuery.invalidatePos(pos, stateId);
      maybeInvalidateContainer(pos, stateId, before);
    };
    const block = (pos: Vec3Like, stateId: number, { skipPatch = false } = {}) => {
      if (!skipPatch) {
        patchWorldCell(pos, stateId);
      }
      const def = bot.registry?.blocksByStateId?.[stateId];
      const name = typeof def?.name === 'string' ? def.name : null;
      if (name) {
        const state = normalize(name), properties: UnknownRecord = blockProperties(def, stateId);
        const k = key(pos);
        asFallWater(s.fallWater)?.controller?.serverBlock?.({ epoch: this.driver.epoch, dimension: bot.game?.dimension, ...xyz(pos), name, level: properties.level });
        if (!this.driver.verifier?.isWriteLocked?.(k)) {
          this.driver.verifier?.confirmGeometryCell?.(pos, { epoch: this.driver.epoch, dimension: bot.game?.dimension });
        }
        const projected = asRecord(s.projectedPlaces);
        const manualKeys = projected?._manualKeys;
        if (manualKeys instanceof Set) manualKeys.delete(k);
        if (typeof s.navigationMemory?.serverBlock === 'function') {
          s.navigationMemory.serverBlock({ epoch: this.driver.epoch, pos, stateId, properties, dimension: bot.game?.dimension });
        }
        event('serverBlock', { pos: xyz(pos), state, stateId, rawName: name, properties, dimension: bot.game?.dimension });
      }
    };
    on(bot, 'physicsTick', () => {
      const now = Date.now();
      if (this.driver.telemetryData.lastTickAt !== null) {
        this.driver.telemetryData.tickDeltas.push(now - this.driver.telemetryData.lastTickAt);
        if (this.driver.telemetryData.tickDeltas.length > 60) this.driver.telemetryData.tickDeltas.shift();
      }
      this.driver.telemetryData.lastTickAt = now;
      asFallWater(s.fallWater)?.tick?.(now);
      this.reflexObserver.tickSmoothGaze(s, bot, now);
      this.reflexObserver.observeReflex(s, bot, now, event);
    });
    on(channel, 'block_change', (rawP: unknown) => {
      const p = asRecord(rawP);
      this.driver.telemetryData.blockPackets++;
      const loc = asRecord(p?.location) as Vec3Like | null;
      const typeId = typeof p?.type === 'number' ? p.type : undefined;
      const k = loc ? key(loc) : null;
      const seen = k ? syncPatched.get(k) : null;
      const alreadyPatched = Boolean(seen && seen.source === 'update' && (seen.stateId === typeId || seen.stateId === undefined));
      if (k && !alreadyPatched) noteSyncPatch(k, typeId, 'packet');
      if (loc && typeId !== undefined) block(loc, typeId, { skipPatch: alreadyPatched });
    });
    const parseMultiBlockRecords = (c: Vec3Like | null, records: unknown): ParsedMultiBlockRecord[] =>
      proto.unpackMultiBlockRecords(c, records);
    const patchMultiBlockPacket = (c: Vec3Like | null, parsed: ParsedMultiBlockRecord[]) => {
      if (!c) return;
      const unpatched = parsed.filter((r) => {
        const seen = syncPatched.get(key(r.pos));
        return !(seen && (seen.source === 'update' || seen.source === 'packet') && (seen.stateId === r.stateId || seen.stateId === undefined));
      });
      if (unpatched.length > 0) {
        const si = this.driver.worldQuery?.sectionIndex;
        if (si && typeof si.patchSectionBatch === 'function') {
          const tables = getRegistryTables(bot.registry?.blocksByStateId ?? this.driver.data.blocksByStateId,
            bot.registry?.blocksByName ?? this.driver.data.blocksByName, this.driver.data);
          si.patchSectionBatch(c.x, c.y, c.z, unpatched, tables);
        } else {
          this.driver.worldQuery.invalidateSection(c.x, c.y, c.z);
        }
        for (const r of unpatched) noteSyncPatch(key(r.pos), r.stateId, 'packet');
      } else if (parsed.length === 0) {
        this.driver.worldQuery.invalidateSection(c.x, c.y, c.z);
      }
    };
    const prePatchedMultiBlocks = new WeakMap<object, ParsedMultiBlockRecord[]>();
    const preMultiContainerSnapshots = new WeakMap<object, Array<{ r: ParsedMultiBlockRecord; before: CapturedCellBeforePatch }>>();
    on(channel, 'multi_block_change', (rawPkt: unknown) => {
      const pkt = asRecord(rawPkt);
      const c = asRecord(pkt?.chunkCoordinates) as Vec3Like | null;
      const parsed = parseMultiBlockRecords(c, pkt?.records);
      if (c && parsed.length > 0) {
        const captured = parsed.map((r) => ({ r, before: captureCellBeforePatch(r.pos) }));
        if (pkt) preMultiContainerSnapshots.set(pkt, captured);
      }
      patchMultiBlockPacket(c, parsed);
      if (pkt) prePatchedMultiBlocks.set(pkt, parsed);
    }, { prepend: true });
    on(channel, 'multi_block_change', (rawPkt: unknown) => {
      const pkt = asRecord(rawPkt);
      this.driver.telemetryData.blockPackets++;
      const c = asRecord(pkt?.chunkCoordinates) as Vec3Like | null;
      const preParsed = pkt ? prePatchedMultiBlocks.get(pkt) : null;
      if (pkt && preParsed) prePatchedMultiBlocks.delete(pkt);
      const preSnapshots = pkt ? preMultiContainerSnapshots.get(pkt) : null;
      if (pkt && preSnapshots) preMultiContainerSnapshots.delete(pkt);
      const parsed = preParsed ?? parseMultiBlockRecords(c, pkt?.records);
      if (c) {
        const snapshots = preSnapshots ?? parsed.map((r) => ({ r, before: captureCellBeforePatch(r.pos) }));
        if (!preParsed || parsed.length > 0) patchMultiBlockPacket(c, parsed);
        const now = Date.now();
        const botPos = bot.entity?.position;
        if (botPos && parsed.some((r) => distance(r.pos, botPos) <= NEAR_WORLD_MUTATION_RADIUS)) {
          s.lastNearWorldMutationAt = now;
        }
        for (const { r, before } of snapshots) {
          maybeInvalidateContainer(r.pos, r.stateId, before);
        }
      }
      for (const r of parsed) {
        if (c) invalidateTactical(r.pos);
        block(r.pos, r.stateId, { skipPatch: Boolean(c) });
      }
    });
    const purgeProjectedColumn = (cx: number, cz: number, unload = false) => {
      if (unload) {
        this.driver.verifier?.clearChunk?.(cx, cz);
        this.driver.emit('chunkUnload', { epoch: this.driver.epoch, chunkX: cx, chunkZ: cz });
      }
      const projected = asRecord(s.projectedPlaces);
      if (typeof projected?.purgeColumn === 'function') {
        (projected.purgeColumn as (x: number, z: number) => void).call(projected, cx, cz);
      }
      invalidateTactical({ x: cx * 16, z: cz * 16 }, true);
    };
    on(channel, 'unload_chunk', (rawP: unknown) => {
      const p = asRecord(rawP);
      if (p && typeof p.chunkX === 'number' && Number.isFinite(p.chunkX) && typeof p.chunkZ === 'number' && Number.isFinite(p.chunkZ)) {
        s.chunkEventSeq = (s.chunkEventSeq ?? 0) + 1;
        markChunkMutation(p.chunkX, p.chunkZ);
        this.driver.worldQuery.invalidateColumn(p.chunkX, p.chunkZ);
        this.driver.containerMemory?.markStaleByChunk?.(p.chunkX, p.chunkZ, this.driver.epoch, bot.game?.dimension ?? 'overworld');
        purgeProjectedColumn(p.chunkX, p.chunkZ, true);
      }
    });
    const onBlockUpdate = (rawA: unknown, rawB: unknown) => {
      const a = asRecord(rawA) as BlockLike | null;
      const b = asRecord(rawB) as BlockLike | null;
      const p = b?.position ?? a?.position ?? (isVec3Like(a) ? a : null);
      if (!p) return;
      const k = key(p), sid = typeof b?.stateId === 'number' ? b.stateId : undefined;
      const seen = syncPatched.get(k);
      if (seen && seen.source === 'packet' && (seen.stateId === sid || sid === undefined)) return;
      const before: CapturedCellBeforePatch | null = a?.name ? {
        existing: this.driver.containerMemory?.get?.({ epoch: this.driver.epoch, dimension: bot.game?.dimension ?? 'overworld', pos: p }) ?? null,
        prevStateId: typeof a.stateId === 'number' ? a.stateId : null,
        prevName: normalize(a.name),
        prevProps: a.getProperties?.() ?? (a.stateId != null && bot.registry?.blocksByStateId?.[a.stateId] ? (blockProperties(bot.registry.blocksByStateId[a.stateId], a.stateId) as UnknownRecord) : null),
        dim: bot.game?.dimension ?? 'overworld',
      } : null;
      noteSyncPatch(k, sid, 'update');
      patchWorldCell(p, sid, before);
    };
    const onColEvent = (rawCorner: unknown, unload = false) => {
      const corner = asRecord(rawCorner);
      if (corner && typeof corner.x === 'number' && Number.isFinite(corner.x) && typeof corner.z === 'number' && Number.isFinite(corner.z)) {
        s.chunkEventSeq = (s.chunkEventSeq ?? 0) + 1;
        const cx = Math.floor(corner.x / 16), cz = Math.floor(corner.z / 16);
        markChunkMutation(cx, cz);
        this.driver.worldQuery.invalidateColumn(cx, cz);
        if (unload) this.driver.containerMemory?.markStaleByChunk?.(cx, cz, this.driver.epoch, bot.game?.dimension ?? 'overworld');
        purgeProjectedColumn(cx, cz, unload);
      }
    };
    on(bot, 'blockUpdate', onBlockUpdate);
    on(bot, 'chunkColumnLoad', (corner: unknown) => onColEvent(corner, false));
    on(bot, 'chunkColumnUnload', (corner: unknown) => onColEvent(corner, true));
    for (const type of ['open_window', 'open_horse_window']) on(channel, type, (rawP: unknown) => {
      const p = asRecord(rawP);
      const windowId = typeof p?.windowId === 'number' ? p.windowId : null;
      this.reflexObserver.cancelSmoothGaze(s);
      if (windowId != null) this.driver.ledger.open(windowId);
      const abandoned = s.abandonedWindowOpen;
      if (windowId != null && abandoned && !s.expectingWindowOpen && Date.now() <= abandoned.expiresAt && abandoned.epoch === this.driver.epoch) {
        s.abandonedWindowOpen = null;
        if (bot.currentWindow?.id === windowId) {
          this.windowTransport.closeWindowSafely(s, bot, bot.currentWindow);
        } else {
          s.closingOrphanWindow = { id: windowId, generation: this.driver.ledger.windowGeneration, epoch: this.driver.epoch, expiresAt: abandoned.expiresAt };
          this.windowTransport.closeAbandonedPacketWindow(s, bot, windowId);
        }
      }
    }, true);
    on(channel, 'open_window', (rawP: unknown) => {
      const p = asRecord(rawP);
      if (bot.currentWindow && bot.currentWindow.id === p?.windowId) {
        proto.patchSmithingWindow(bot.currentWindow);
      }
    });
    on(channel, 'craft_progress_bar', (rawP: unknown) => {
      const p = asRecord(rawP);
      if (typeof p?.windowId === 'number' && typeof p.property === 'number' && typeof p.value === 'number' &&
          this.driver.ledger.setWindowProperty(p.windowId, p.property, p.value)) {
        s.windowPropertyReceipt = (s.windowPropertyReceipt ?? 0) + 1;
        this.driver.emit('windowProperty', { epoch: this.driver.epoch, windowId: p.windowId, property: p.property, value: p.value, seq: s.windowPropertyReceipt });
      }
    });
    on(bot, 'windowOpen', (rawWin: unknown) => {
      const win = asRecord(rawWin) as WindowLike | null;
      proto.patchSmithingWindow(win);
      if (win && win === bot.currentWindow) this.driver.ledger.bindWindow(win);
      if (!win || s.expectingWindowOpen) return;
      const now = Date.now();
      const abandonedMatch = Boolean(s.abandonedWindowOpen && now <= s.abandonedWindowOpen.expiresAt && s.abandonedWindowOpen.epoch === this.driver.epoch);
      const orphanMatch = Boolean(s.closingOrphanWindow && win.id === s.closingOrphanWindow.id &&
        this.driver.ledger.windowGeneration === s.closingOrphanWindow.generation &&
        s.closingOrphanWindow.epoch === this.driver.epoch);
      if (abandonedMatch || orphanMatch) {
        if (abandonedMatch) s.abandonedWindowOpen = null;
        if (orphanMatch) s.closingOrphanWindow = null;
        const closed = this.windowTransport.closeWindowSafely(s, bot, win);
        if (!closed && typeof win.close !== 'function' && typeof bot?.closeWindow !== 'function') {
          if (!orphanMatch) this.windowTransport.closeAbandonedPacketWindow(s, bot, win.id);
          if (bot.currentWindow === win) {
            bot.currentWindow = null;
            this.driver.ledger.close(win);
          }
        }
      }
    });
    on(bot, 'windowClose', (rawWin: unknown) => this.driver.ledger.close(asRecord(rawWin) as WindowLike | null));
    on(channel, 'held_item_slot', (rawPacket: unknown) => {
      const packet = asRecord(rawPacket);
      const slot = packet?.slot ?? packet?.slotId;
      if (typeof slot === 'number' && Number.isInteger(slot) && slot >= 0 && slot <= 8) {
        bot.quickBarSlot = slot;
        if (typeof bot.updateHeldItem === 'function') (bot.updateHeldItem as () => void).call(bot);
      }
      s.quickBarSynced = true;
    });
    for (const [type, bulk] of [['set_slot', false], ['window_items', true]] as const) on(channel, type, (rawPacket: unknown) => {
      const packet = (asRecord(rawPacket) ?? {}) as SlotPacketLike;
      this.driver.telemetryData.inventoryPackets++;
      const { inventory, armor, crafting } = this.driver.ledger.apply(bot, packet, bulk);
      this.windowTransport.captureSlotPacket(s, bot, packet, bulk, Boolean(inventory), Boolean(armor), Boolean(crafting));
      if (inventory) {
        const selected = handSlot(bot), item = this.driver.ledger.item(selected);
        // Only a slot actually present in THIS inbound packet can witness a transform.
        if (selected != null && (packet.windowId === 0 && (bulk ? (packet.items?.length ?? 0) > selected : packet.slot === selected) ||
          !bulk && packet.windowId === -2 && mapPlayerSetSlot(packet.slot) === selected))
          asFallWater(s.fallWater)?.controller?.serverSlot?.({ epoch: this.driver.epoch, slot: selected, name: item?.name ?? null, count: item?.count ?? 0 });
      }
      if (inventory) event('serverInventory', { seq: this.driver.ledger.seq, dimension: bot.game?.dimension });
      if (armor) event('serverEquipment', { seq: this.driver.ledger.armorSeq });
      if (bulk && packet.windowId === 0 && s.gate) { s.gate.inventory = true; this.driver.checkSpawn(s); }
    });
  }
}
