import mineflayer from 'mineflayer';
import { ENTITY_METADATA_1201, ERROR_CODES as E } from '../../contracts/index.js';
import { createSequenceCounter } from './input-763.js';
import { installDig763 } from './dig-763.js';
import { TacticalContext } from '../world/tactical-context.js';
import { ANCHOR_KINDS } from '../autonomy-stack.js';
import { readDimensionTypes } from '../reflex/mineflayer-fall-water.js';
import { resetCombatEpisodeEvidence } from '../combat/evidence.js';
import { ProjectileShotTracker, RANGED_DAMAGE_TYPES } from '../combat/projectile-763.js';
import { getRegistryTables, sectionCoord } from '../world-query/index.js';
import { handSlot, mapPlayerSetSlot, patchSmithingWindow1201, safeDroppedItem } from '../inventory/player-slots.js';
import { itemVariantKey } from '../inventory/capacity.js';
import type {
  DriverSession,
  DriverSessionAmbience,
  DriverSessionCombat,
  DriverSessionLifecycle,
  DriverSessionReflex,
  DriverSessionWindow,
  MineflayerDriverHost,
} from '../driver-types.js';
import type { WindowTransport } from '../inventory/window-transport.js';
import type { DriverReflexObserver } from '../reflex/driver-reflex-observer.js';
import { installDismountFix } from '../navigation/dismount-physics.js';
import { blockProperties, distance, key } from '../navigation/terrain.js';
import {
  NEAR_CHUNK_MUTATION_RADIUS,
  NEAR_WORLD_MUTATION_RADIUS,
  computeAttributeValue,
  damageKinds,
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

export function shouldInvalidateContainerMemory({
  prevName,
  prevProps,
  nextName,
  nextProps,
  knownType,
  partnerPos,
}: {
  prevName?: string | null;
  prevProps?: Record<string, any> | null;
  nextName?: string | null;
  nextProps?: Record<string, any> | null;
  knownType?: string | null;
  partnerPos?: any;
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

  private ensureSessionBuckets(s: Record<string, any>): DriverSession {
    if (s.lifecycle && s.window && s.reflex && s.combatState && s.ambience) {
      return s as DriverSession;
    }
    const lifecycle: DriverSessionLifecycle = {
      controller: s.controller ?? new AbortController(),
      bot: s.bot ?? null,
      removers: s.removers ?? [],
      warnings: s.warnings ?? new Map(),
      gate: s.gate,
      ended: s.ended,
      authPending: Boolean(s.authPending),
      authTimer: s.authTimer ?? null,
      levelId: s.levelId ?? null,
      respawnLevelChanged: Boolean(s.respawnLevelChanged),
      waitingPhysicsAfterRespawn: Boolean(s.waitingPhysicsAfterRespawn),
      quickBarSynced: s.quickBarSynced ?? true,
      sequenceCounter: s.sequenceCounter ?? null,
      chunkEventSeq: s.chunkEventSeq ?? 0,
      loadedChunkRadiusCache: s.loadedChunkRadiusCache ?? null,
      ultrawarm: s.ultrawarm ?? null,
      dimensionMeta: s.dimensionMeta ?? null,
      dimensionType: s.dimensionType,
      dimensionTypes: s.dimensionTypes ?? new Map(),
      dimension: s.dimension,
      lastAlivePose: s.lastAlivePose,
      lastDeathHint: s.lastDeathHint,
      pendingDeathAt: s.pendingDeathAt,
    };

    let openedContainerState: any = s.lastOpenedContainer ?? null;
    const windowState: DriverSessionWindow = {
      slotReceipt: s.slotReceipt ?? 0,
      windowPropertyReceipt: s.windowPropertyReceipt,
      writeGeneration: s.writeGeneration ?? 0,
      activeWrite: s.activeWrite ?? null,
      activeWindowClick: s.activeWindowClick ?? null,
      activeSyncWindow: s.activeSyncWindow ?? null,
      allowSpawnSync: Boolean(s.allowSpawnSync),
      closingWindowId: s.closingWindowId ?? null,
      closingWindowTracker: s.closingWindowTracker ?? null,
      expectingWindowOpen: Boolean(s.expectingWindowOpen),
      abandonedWindowOpen: s.abandonedWindowOpen ?? null,
      closingOrphanWindow: s.closingOrphanWindow ?? null,
      gatedWrite: s.gatedWrite ?? null,
      playerCursor: s.playerCursor ?? null,
      lastOpenedContainer: null,
    };
    Object.defineProperty(windowState, 'lastOpenedContainer', {
      enumerable: true,
      configurable: true,
      get: () => openedContainerState,
      set: (value) => {
        openedContainerState = value ?? null;
        if (openedContainerState && this.driver.session === (s as DriverSession)) {
          this.windowTransport.recordOpenedContainerSnapshot(s, openedContainerState);
        }
      },
    });

    const reflex: DriverSessionReflex = {
      navigationMemory: s.navigationMemory ?? null,
      activeDigKeys: s.activeDigKeys ?? new Map(),
      projectedPlaces: s.projectedPlaces ?? this.driver._createGeometrySetFacade(),
      collectedBySelf: s.collectedBySelf ?? new Map(),
      collectedByOther: s.collectedByOther ?? new Map(),
      collectEventSeq: s.collectEventSeq ?? 0,
      entitySpawnKeys: s.entitySpawnKeys ?? new Map(),
      entitySpawnSeq: s.entitySpawnSeq ?? 0,
      trackedDrops: s.trackedDrops ?? new Map(),
      excludedDropIds: s.excludedDropIds ?? new Set(),
      attributedDrops: s.attributedDrops ?? new Map(),
      cachedLosById: s.cachedLosById ?? new Map(),
      lastSamples: s.lastSamples ?? new Map(),
      _seenHostiles: s._seenHostiles ?? new Set(),
      _seenCloseHostiles: s._seenCloseHostiles ?? new Set(),
      _seenFusingCreepers: s._seenFusingCreepers ?? new Set(),
      reflexProposals: s.reflexProposals ?? [],
      foregroundAnchors: s.foregroundAnchors ?? [],
      lastThreatSample: s.lastThreatSample ?? null,
      tactical: s.tactical ?? new TacticalContext(),
      tacticalInputs: s.tacticalInputs ?? null,
      gaze: s.gaze ?? null,
      gazeCandidate: s.gazeCandidate ?? null,
      lastGazeAt: s.lastGazeAt ?? null,
      idleAloneSince: s.idleAloneSince ?? null,
      _lastProposedGazeId: s._lastProposedGazeId ?? null,
      curiositySeq: s.curiositySeq,
      idleGaze: s.idleGaze,
      lastReflexEvalAt: s.lastReflexEvalAt ?? null,
      lastReflexHealth: s.lastReflexHealth ?? null,
      lastReflexFood: s.lastReflexFood ?? null,
      lastReflexOxygen: s.lastReflexOxygen ?? null,
      lastReflexSpawnSeq: s.lastReflexSpawnSeq ?? null,
      lastReflexSectionRev: s.lastReflexSectionRev ?? null,
      lastLosScanAt: s.lastLosScanAt ?? -Infinity,
      lastPlayerLosScanAt: s.lastPlayerLosScanAt ?? -Infinity,
      lastNearWorldMutationAt: s.lastNearWorldMutationAt ?? -Infinity,
      lastVitalTrappedAt: s.lastVitalTrappedAt ?? -Infinity,
      fallWater: s.fallWater ?? null,
      fallWaterLevel: s.fallWaterLevel,
      airSupply: s.airSupply,
      ownOxygenLevel: s.ownOxygenLevel,
      suppressForeignBreath: s.suppressForeignBreath,
    };

    let shieldRaisedState = Boolean(s.shieldRaised);
    const combatState: DriverSessionCombat = {
      damageKinds: s.damageKinds ?? new Map(),
      damageTracker: s.damageTracker ?? null,
      attackers: s.attackers ?? new Map(),
      relatedEntityIds: s.relatedEntityIds ?? new Map(),
      entityLastDamageAt: s.entityLastDamageAt ?? new Map(),
      _defenseCache: s._defenseCache ?? null,
      _combatEpisodeStore: s._combatEpisodeStore ?? null,
      lastDamageEventAt: s.lastDamageEventAt ?? -Infinity,
      lastShieldBlockEndAt: s.lastShieldBlockEndAt ?? -Infinity,
      shieldDisabledUntil: s.shieldDisabledUntil ?? 0,
      itemCooldowns: s.itemCooldowns ?? new Map(),
      absorption: s.absorption ?? 0,
      lastDamageSourceId: s.lastDamageSourceId ?? null,
      lastDamageSourceAt: s.lastDamageSourceAt ?? null,
      lastDamageType: s.lastDamageType ?? null,
      lastDamageTypeAt: s.lastDamageTypeAt ?? null,
      shotTracker: s.shotTracker ?? null,
      attackSpeedAttr: s.attackSpeedAttr ?? null,
      shieldRaised: false,
      shieldRaisedAt: s.shieldRaisedAt,
      activeEncounter: s.combat ?? null,
      combatPrepActive: s.combatPrepActive,
    };
    Object.defineProperty(combatState, 'shieldRaised', {
      enumerable: true,
      configurable: true,
      get: () => shieldRaisedState,
      set: (value) => {
        const next = Boolean(value);
        if (shieldRaisedState && !next) combatState.lastShieldBlockEndAt = Date.now();
        if (shieldRaisedState !== next) reflex.lastThreatSample = null;
        shieldRaisedState = next;
      },
    });

    const ambience: DriverSessionAmbience = s.ambience ?? createFreshAmbience();

    const bindBucket = (bucket: Record<string, any>, keys: readonly string[]) => {
      for (const k of keys) {
        Object.defineProperty(s, k, {
          enumerable: true,
          configurable: true,
          get: () => bucket[k],
          set: (v) => { bucket[k] = v; },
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
      set: (v) => { combatState.activeEncounter = v ?? null; },
    });

    return s as DriverSession;
  }

  resetSessionState(raw: Record<string, any> | DriverSession | null, mode = 'connect', { dimension = null }: { dimension?: any } = {}): DriverSession {
    if (!raw) return raw as any;
    const s = this.ensureSessionBuckets(raw);
    const { lifecycle, window: winState, reflex, combatState } = s;

    const resetMap = (obj: Record<string, any>, k: string) => { if (obj[k]) obj[k].clear(); else obj[k] = new Map(); };
    const resetSet = (obj: Record<string, any>, k: string) => { if (obj[k]) obj[k].clear(); else obj[k] = new Set(); };
    const resetGeo = (obj: Record<string, any>, k: string) => { if (obj[k]) obj[k].clear(); else obj[k] = this.driver._createGeometrySetFacade(); };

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
    winState.playerCursor = undefined as any;
    reflex.reflexProposals = [];
    reflex.foregroundAnchors = [];
    reflex.lastThreatSample = null;
    reflex.tactical = new TacticalContext();
    reflex.tacticalInputs = null;
    reflex.gaze = null;
    reflex.gazeCandidate = null;
    reflex.lastGazeAt = null;
    reflex.idleAloneSince = null;
    reflex._lastProposedGazeId = null;
    reflex.lastReflexEvalAt = null;
    delete (s as unknown as Record<string, unknown>).lastReflexInWater;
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
      combatState.shotTracker = new ProjectileShotTracker({ epoch: this.driver.epoch });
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
      combatState.shotTracker?.setEpoch?.(this.driver.epoch);
      combatState.damageTracker?.reset(lifecycle.bot?.health, 0);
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
      combatState.shotTracker?.setEpoch?.(this.driver.epoch);
      combatState.damageTracker?.reset(lifecycle.bot?.health, 0);
      resetAir(s);
      combatState.attackSpeedAttr = null;
      this.driver.telemetryData.lastWorldTime = null;
    }
    return s;
  }

  bind(s: DriverSession, bot: any) {
    const on = (emitter: any, type: any, fn: any, prepend: any = false) => {
      if (!emitter || typeof emitter.on !== 'function') return;
      const handler = (...args: any[]) => { if (this.driver.session === s && !s.ended) fn(...args); };
      const shouldPrepend = prepend === true || prepend?.prepend === true;
      if (shouldPrepend && typeof emitter.prependListener === 'function') emitter.prependListener(type, handler);
      else emitter.on(type, handler);
      s.removers.push(() => emitter.off?.(type, handler));
    };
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
      installDig763(bot, {
        ledger: this.driver.ledger,
        body: this.driver,
        getEpoch: () => this.driver.epoch,
        getDimension: () => this.driver.dimension(),
        sequenceCounter: s.sequenceCounter,
        ...(Number.isFinite(this.driver.verifier?.digConfirmTimeoutMs) && { confirmTimeoutMs: this.driver.verifier.digConfirmTimeoutMs }),
      });
    }
    if (bot.dig763?.destroy) s.removers.push(() => bot.dig763?.destroy?.());
    if (typeof bot.setControlState === 'function') {
      const rawSetControlState = bot.setControlState.bind(bot);
      const trackedSetControlState = (keyName: any, state: any) => {
        if (state) this.driver._activeControlKeys.add(keyName);
        else this.driver._activeControlKeys.delete(keyName);
        return rawSetControlState(keyName, state);
      };
      bot.setControlState = trackedSetControlState;
      s.removers.push(() => { if (bot.setControlState === trackedSetControlState) bot.setControlState = rawSetControlState; });
    }
    if (typeof bot._client?.write === 'function') {
      const rawWrite = bot._client.write.bind(bot._client);
      const gatedWrite = (type: any, data: any, ...rest: any[]) => {
        if (s.fallWater.sending) return s.fallWater.write(rawWrite, type, data, rest);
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
            if (data?.slot === 0) pin.armResult?.();
            const sent = rawWrite(type, data, ...rest);
            if (sent === false) { pin.sent = hadSent; pin.blocked = true; }
            return sent;
          } else if (s.activeSyncWindow) {
            const syncPin = s.activeSyncWindow;
            const liveWin = bot.currentWindow ?? bot.inventory;
            const sameWindow = syncPin.isPlayer ? !bot.currentWindow : bot.currentWindow === syncPin.window;
            const sameGen = this.driver.ledger.windowGeneration === syncPin.generation;
            if (liveWin !== syncPin.window || !sameWindow || !sameGen || data?.windowId !== syncPin.windowId) {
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
          let sent;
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
      s.gatedWrite = gatedWrite;
      bot._client.write = gatedWrite;
      s.removers.push(() => { if (bot._client.write === gatedWrite) bot._client.write = rawWrite; if (s.gatedWrite === gatedWrite) s.gatedWrite = null; });
    }
    const event = (type: any, payload: any) => this.driver.emit(type, { epoch: this.driver.epoch, ...payload });
    const completeAuth = () => {
      if (!s.authPending) return;
      s.authPending = false;
      if (s.authTimer) clearTimeout(s.authTimer);
      s.authTimer = null;
      this.driver.emit('auth', { epoch: this.driver.epoch, state: 'authenticated' });
      this.driver.armSpawn(s);
    };
    on(bot._client, 'session', completeAuth);
    on(bot._client, 'connect', completeAuth);
    on(bot, 'connect', completeAuth);
    on(bot, 'login', completeAuth);
    on(bot._client, 'error', (err: any) => {
      const raw = err instanceof Error ? err.message : String(err ?? 'client error');
      const code = typeof err?.code === 'string' && err.code.length ? `${err.code}: ` : '';
      const clean = raw.replace(/\s+/g, ' ').trim() || 'client error';
      console.warn(`[mineflayer:_client] ${code}${clean}`.slice(0, 256));
    });
    for (const type of ['error', 'kicked', 'end']) on(bot, type, (reason: any) => {
      const wasAuth = s.authPending;
      s.authPending = false;
      if (s.authTimer) clearTimeout(s.authTimer);
      s.authTimer = null;
      s.ended = true;
      s.fallWater.interrupt(type);
      if (wasAuth) s.gate?.reject(error(E.AUTH_FAILED, `Microsoft sign-in failed (${type}): ${reason instanceof Error ? reason.message : String(reason)}`));
      else s.gate?.reject(error(E.NOT_CONNECTED, `Bot ${type}: ${String(reason)}`));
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
    const readWorldName = (packet: any) => {
      const raw = packet?.worldState?.worldName ?? packet?.worldName ?? null;
      return typeof raw === 'string' && raw.length ? raw.replace(/^minecraft:/, '') : null;
    };
    on(bot._client, 'login', (packet: any) => {
      s.fallWater.reset('login');
      resetAir(s);
      s.dimensionTypes = readDimensionTypes(packet.dimensionCodec);
      joinedDimension(packet);
      if (packet.dimensionCodec) s.damageKinds = damageKinds(packet.dimensionCodec);
      const levelId = readWorldName(packet);
      if (levelId) s.levelId = levelId;
    }, true);
    on(bot._client, 'respawn', (packet: any) => {
      s.quickBarSynced = false;
      s.fallWater.reset('respawn');
      joinedDimension(packet);
      const levelId = readWorldName(packet);
      if (s.levelId && levelId && levelId !== s.levelId) s.respawnLevelChanged = true;
      if (levelId) s.levelId = levelId;
      const last = packet?.death, pos = point(last?.location), dimension = dimensionName(last?.dimensionName);
      if (pos && dimension) {
        const prior = s.lastDeathHint;
        const at = s.pendingDeathAt ?? (prior?.dimension === dimension && samePoint(prior.pos, pos) ? prior.at : null);
        s.lastDeathHint = deathHint(pos, dimension, at, 'respawn_packet');
      }
      s.pendingDeathAt = null;
    }, true);
    function joinedDimension(packet: any) {
      const state = packet.worldState ?? packet, type = state.worldType ?? state.dimension;
      s.dimensionType = typeof type === 'string' ? type.replace(/^minecraft:/, '') : null;
      s.fallWaterLevel = readWorldName(packet);
      const meta = s.dimensionTypes.get(s.dimensionType) ?? null;
      s.dimensionMeta = meta;
      s.ultrawarm = meta?.ultrawarm ?? null;
    }
    on(bot, 'game', () => {
      const meta = bot.game?.dimension === s.dimensionType ? (s.dimensionTypes.get(s.dimensionType) ?? null) : null;
      s.dimensionMeta = meta;
      s.ultrawarm = meta?.ultrawarm ?? null;
    });
    on(bot._client, 'player_info', (p: any) => s.fallWater.ping(p, Date.now()));
    on(bot, 'entityHurt', (victim: any, source: any) => {
      if (victim === bot.entity) this.reflexObserver.markRelated(source);
      else if (source === bot.entity) this.reflexObserver.markRelated(victim);
    });
    on(bot._client, 'damage_event', (p: any) => {
      const own = bot.entity?.id, cause = sourceId(p.sourceCauseId), direct = sourceId(p.sourceDirectId), type = s.damageKinds.get(p.sourceTypeId);
      const now = Date.now();
      if (p.entityId != null) setBoundedEntityDamageAt(s.entityLastDamageAt, p.entityId, now);
      s.lastDamageEventAt = now;
      if (own != null && p.entityId === own) {
        s.lastDamageSourceId = cause;
        s.lastDamageSourceAt = cause != null ? now : null;
        s.lastDamageType = type ?? null;
        s.lastDamageTypeAt = type ? now : null;
        if (cause != null && cause !== own) {
          setBoundedEntityDamageAt(s.entityLastDamageAt, cause, now);
          const attacker = bot.entities[cause];
          if (attacker) { s.attackers.set(cause, { entity: attacker, at: now }); this.reflexObserver.markRelated(attacker); }
        }
      }
      // For melee, both IDs must identify this bot. Animations without a
      // source are useful for display, never for attribution.
      const rangedType = RANGED_DAMAGE_TYPES.has(type);
      const attributable = own != null && cause === own && direct === own && type === 'player_attack';
      const effCause = rangedType ? cause : (attributable ? own : (cause === own ? null : cause));
      const effDirect = rangedType ? direct : (attributable ? own : (direct === own ? null : direct));
      s.combat?.tracker.onDamageEvent({
        epoch: this.driver.epoch, targetId: p.entityId, targetUuid: bot.entities[p.entityId]?.uuid,
        causeId: effCause, directId: effDirect, damageType: type, validAttackTypes: meleeTypes,
      });
      if (rangedType && !s.combat) {
        s.shotTracker?.matchDamageEvent?.({
          epoch: this.driver.epoch,
          targetId: p.entityId,
          targetUuid: bot.entities[p.entityId]?.uuid,
          causeId: effCause,
          directId: effDirect,
          damageType: type,
          shooterEntityId: own,
        });
      }
      if (p.entityId === own) sendReflex();
    });
    on(bot._client, 'entity_status', (p: any) => {
      if (p.entityStatus === 3) s.combat?.closed.add(p.entityId);
      if (p.entityStatus === 30 && p.entityId === bot.entity?.id) {
        const now = Date.now(), until = now + 5000;
        s.shieldDisabledUntil = Math.max(s.shieldDisabledUntil ?? 0, until);
        setBoundedCooldown(s.itemCooldowns, 'shield', Math.max(s.itemCooldowns.get('shield') ?? 0, until), now);
        sendReflex();
      }
      s.combat?.tracker.onEntityStatus({
        epoch: this.driver.epoch, entityId: p.entityId,
        entityUuid: bot.entities[p.entityId]?.uuid, status: p.entityStatus,
      });
    });
    on(bot._client, 'set_cooldown', (p: any) => {
      const rawId = p?.itemID ?? p?.itemId;
      const itemName = rawId != null ? (bot.registry?.items?.[rawId]?.name ?? String(rawId)) : null;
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
    const readDropInfo = (e: any): Record<string, any> | null => {
      if (!e || e.name !== 'item' || e.isValid === false || !e.position) return null;
      const metaIx = typeof bot.registry?.supportFeature === 'function' ? bot.registry.supportFeature('metadataIxOfItem') : null;
      if (e.metadata && metaIx != null && !e.metadata[metaIx]) return null;
      const dropped = e.getDroppedItem?.();
      if (!dropped?.name) return null;
      return {
        id: e.id, uuid: e.uuid ?? null, item: dropped.name, count: dropped.count ?? 1, variantKey: itemVariantKey(dropped),
        ...(dropped.count == null && { countKnown: false }), pos: xyz(e.position),
      };
    };
    const maybeAttributeDrop = (drop: any) => {
      const anchor = this.reflexObserver.foregroundAnchors(s, Date.now()).findLast((a: any) =>
        (!a.itemNames || a.itemNames.has(drop.item)) && distance(drop.pos, a.targetPos) <= 4);
      if (anchor) s.attributedDrops.set(drop.id, anchor);
    };
    const syncDropEntity = (e: any) => {
      const drop = readDropInfo(e);
      if (!drop) return;
      const prev = s.trackedDrops.get(drop.id);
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
    on(bot._client, 'entity_metadata', (p: any) => {
      if (!p || !Array.isArray(p.metadata)) return;
      const ownId = bot.entity?.id;
      const isOwn = ownId != null && p.entityId === ownId;
      const entity = bot.entities?.[p.entityId] ?? (isOwn ? bot.entity : null);
      const entityName = entity?.name ?? (isOwn ? 'player' : null);
      if (entity?.name === 'item') queueMicrotask(() => { if (this.driver.session === s && !s.ended) syncDropEntity(entity); });
      const mKeys = (entityName && (bot.registry?.entitiesByName?.[entityName]?.metadataKeys ?? this.driver.data.entitiesByName[entityName]?.metadataKeys)) ?? null;
      if (isOwn) {
        const absIdx = mKeys ? mKeys.indexOf('player_absorption') : ENTITY_METADATA_1201.player.player_absorption;
        if (absIdx >= 0) {
          const abs = p.metadata.find((m: any) => m.key === absIdx);
          if (abs != null && Number.isFinite(abs.value)) s.absorption = Math.max(0, abs.value);
        }
      }
      const airIdx = mKeys ? mKeys.indexOf('air_supply') : ENTITY_METADATA_1201.entity.air_supply;
      if (airIdx < 0) return;
      const air = p.metadata.find((m: any) => m.key === airIdx);
      if (air == null || !Number.isFinite(air.value)) return;
      if (isOwn) {
        s.airSupply = Math.max(0, Math.round(air.value));
        s.suppressForeignBreath = null;
        bot.oxygenLevel = s.ownOxygenLevel = Math.round(s.airSupply / 15);
      } else {
        // Mineflayer may emit breath for another entity and overwrite its global mirror.
        const foreign = { prevOxygen: this.reflexObserver.ownOxygenLevel() };
        s.suppressForeignBreath = foreign;
        queueMicrotask(() => {
          if (this.driver.session === s && s.suppressForeignBreath === foreign) {
            bot.oxygenLevel = foreign.prevOxygen;
            s.suppressForeignBreath = null;
          }
        });
      }
    }, true);
    const onAttributes = (p: any) => {
      if (bot.entity?.id == null || p?.entityId !== bot.entity.id) return;
      for (const prop of p.properties ?? []) {
        const attrName = prop?.name ?? prop?.key;
        if (attrName === 'minecraft:generic.attack_speed' || attrName === 'generic.attack_speed') {
          s.attackSpeedAttr = computeAttributeValue(prop);
        }
      }
    };
    on(bot._client, 'entity_update_attributes', onAttributes);
    on(bot._client, 'update_attributes', onAttributes);
    const removed = (id: any, uuid: any) => {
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
      s.combat?.tracker.onEntityRemoved({ epoch: this.driver.epoch, entityId: id, entityUuid: uuid });
    };
    on(bot, 'entityGone', (e: any) => removed(e.id, e.uuid));
    on(bot._client, 'entity_destroy', (p: any) => { for (const id of p.entityIds) removed(id, bot.entities[id]?.uuid); }, true);
    on(bot, 'entitySpawn', (e: any) => {
      if (e?.id != null) {
        const spawn = ++s.entitySpawnSeq;
        s.entitySpawnKeys.set(e.id, e.uuid ? `${e.id}:${e.uuid}` : `${e.id}:${spawn}`);
        s.cachedLosById.delete(e.id);
      }
      s.combat?.tracker.onEntitySpawned({ epoch: this.driver.epoch, entityId: e.id, entityUuid: e.uuid });
      if (e?.id != null && (e.type === 'projectile' || /arrow|trident|fireball|potion|firework/i.test(e.name ?? ''))) {
        const shooterId = e.shooterId ?? e.ownerId ?? (Number.isInteger(e.objectData) && e.objectData > 0 ? e.objectData - 1 : null);
        s.shotTracker?.onProjectileSpawned?.({ epoch: this.driver.epoch, projectileId: e.id, projectileName: e.name ?? 'arrow', shooterId });
      }
      syncDropEntity(e);
    });
    on(bot, 'entityUpdate', syncDropEntity);
    on(bot, 'entityMoved', syncDropEntity);
    on(bot._client, 'collect', (p: any) => {
      const tracked = s.trackedDrops.get(p.collectedEntityId) ?? null;
      const e = bot.entities[p.collectedEntityId], name = safeDroppedItem(bot, e)?.name ?? tracked?.item ?? null;
      const selfCollect = p.collectorEntityId === bot.entity?.id;
      const now = Date.now(), count = Math.max(1, p.pickupItemCount ?? tracked?.count ?? 1);
      if (p.collectedEntityId != null) {
        const eventSeq = (s.collectEventSeq = (s.collectEventSeq ?? 0) + 1);
        const destMap = selfCollect ? s.collectedBySelf : s.collectedByOther;
        const otherMap = selfCollect ? s.collectedByOther : s.collectedBySelf;
        otherMap?.delete(p.collectedEntityId);
        if (destMap) {
          if (destMap.size >= 128) destMap.delete(destMap.keys().next().value);
          destMap.set(p.collectedEntityId, {
            collectedEntityId: p.collectedEntityId,
            collectorEntityId: p.collectorEntityId,
            self: selfCollect,
            item: name,
            count,
            at: now,
            eventSeq,
          });
        }
      }
      this.driver.autonomy?.clearDropBackoff?.(p.collectedEntityId);
      if (tracked || e?.name === 'item') {
        s.trackedDrops.delete(p.collectedEntityId);
        s.attributedDrops.delete(p.collectedEntityId);
        event('drop', {
          type: 'collect', entityId: p.collectedEntityId, collectorEntityId: p.collectorEntityId,
          self: selfCollect, item: name, ...(p.pickupItemCount == null && { countKnown: false }),
          count: p.pickupItemCount ?? tracked?.count ?? 1, drop: tracked, inventorySeq: this.driver.ledger.seq,
        });
      }
    });
    on(bot, 'death', () => {
      const pos = point(bot.entity?.position) ?? s.lastAlivePose;
      s.pendingDeathAt = Date.now();
      if (pos) s.lastDeathHint = deathHint(pos, dimensionName(bot.game?.dimension) ?? dimensionName(s.dimension), s.pendingDeathAt, 'observed_pose');
      resetAir(s);
      s.fallWater.interrupt('death'); s.ultrawarm = null; s.dimensionMeta = null;
      s.tactical = new TacticalContext(); s.tacticalInputs = null;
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
      if (type === 'dimension') s.navigationMemory.edges.clear();
      this.driver.worldQuery.clear();
      this.resetSessionState(s, 'respawn', { dimension });
      if (this.driver.createBotImpl === mineflayer.createBot || bot._client?.listenerCount?.('position') > 0) {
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
      bot.oxygenLevel = s.ownOxygenLevel;
      s.dimension = bot.game.dimension;
      s.lastDamageSourceId = null;
      s.lastDamageSourceAt = null;
      s.lastDamageType = null;
      s.lastDamageTypeAt = null;
      s.damageTracker.reset(bot.health, bot.entity?.absorption ?? bot.absorption ?? s.absorption ?? 0);
      s.gate.spawned = true; s.gate.spawnedAt = Date.now(); this.driver.checkSpawn(s);
      if (s.gate?.done && !s.ended && s.quickBarSynced === false) this.driver._ensureQuickBarSynced(s, bot);
    });
    const onPhysicsReady = () => {
      if (bot.health > 0) s.lastAlivePose = point(bot.entity?.position);
      if (s.waitingPhysicsAfterRespawn) {
        s.waitingPhysicsAfterRespawn = false;
        this.driver.checkSpawn(s);
      }
    };
    on(bot, 'forcedMove', onPhysicsReady);
    on(bot, 'forcedMove', () => s.fallWater.reset('position_corrected'));
    on(bot, 'physicsTick', onPhysicsReady);
    // 4.39's legacy chat pattern also matches formatted system text. Keep
    // packet provenance by object identity; never extract a user from system text.
    const playerMessages = new WeakMap();
    on(bot, 'message', (message: any, position: any, sender: any) => {
      if (position === 'chat' && sender && message && typeof message === 'object') playerMessages.set(message, sender);
    });
    on(bot, 'chat', (name: any, text: any, _translate: any, message: any) => {
      const uuid = bot.players[name]?.uuid ?? null;
      if (name === bot.username || (message && (!playerMessages.has(message) ||
          (uuid && playerMessages.get(message) !== uuid)))) return;
      event('chat', { name, text, uuid });
    });
    on(bot, 'health', () => {
      const now = Date.now();
      this.reflexObserver.recordDamageSample(s, bot, now);
      for (const [type, value, threshold] of [['low_food', bot.food, 14], ['low_health', bot.health, 12]] as const) {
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
        bot.oxygenLevel = prevOxygen;
        return;
      }
      sendReflex();
    });
    on(bot._client, 'update_time', (packet: any) => {
      const age = toWorldAge(packet?.age);
      if (age == null) return;
      const now = Date.now(), prev = this.driver.telemetryData.lastWorldTime;
      if (prev && age > prev.age && now > prev.at) {
        const tps = Math.min(20, ((age - prev.age) * 1000) / (now - prev.at));
        s.fallWater.tpsAt = now;
        this.driver.telemetryData.serverTpsSamples.push(tps);
        if (this.driver.telemetryData.serverTpsSamples.length > 20) this.driver.telemetryData.serverTpsSamples.shift();
      } else s.fallWater.tpsAt = null;
      this.driver.telemetryData.lastWorldTime = { age, at: now };
    });
    const markWorldMutation = (pos: any) => {
      const botPos = bot.entity?.position;
      if (botPos && pos && distance(pos, botPos) <= NEAR_WORLD_MUTATION_RADIUS) s.lastNearWorldMutationAt = Date.now();
      s.tactical.invalidate(pos);
    };
    const markChunkMutation = (cx: any, cz: any) => {
      const botPos = bot.entity?.position;
      if (botPos) {
        const bcx = sectionCoord(botPos.x), bcz = sectionCoord(botPos.z);
        if (Math.abs(cx - bcx) <= NEAR_CHUNK_MUTATION_RADIUS && Math.abs(cz - bcz) <= NEAR_CHUNK_MUTATION_RADIUS) {
          s.lastNearWorldMutationAt = Date.now();
        }
      }
    };
    const syncPatched = new Map();
    let syncFlushScheduled = false;
    const noteSyncPatch = (k: any, stateId: any, source: any) => {
      if (!syncFlushScheduled) {
        syncFlushScheduled = true;
        queueMicrotask(() => { syncPatched.clear(); syncFlushScheduled = false; });
      }
      syncPatched.set(k, { stateId, source });
    };
    const captureCellBeforePatch = (pos: any) => {
      const dim = bot.game?.dimension ?? 'overworld';
      const existing = this.driver.containerMemory?.get?.({ epoch: this.driver.epoch, dimension: dim, pos }) ?? null;
      if (!existing) return { existing: null, prevStateId: null, prevName: null, prevProps: null, dim };
      let prevStateId: any = null;
      try {
        const si = this.driver.worldQuery?.sectionIndex as { getStateId?: (pos: any) => any } | undefined;
        if (si && typeof si.getStateId === 'function') prevStateId = si.getStateId(pos);
      } catch {
        recordCatchWarning('container_invalidation_section_read_err');
      }
      if (prevStateId == null) {
        try { prevStateId = bot.blockAt?.(vec(pos))?.stateId ?? null; } catch {
          recordCatchWarning('container_invalidation_block_read_err');
        }
      }
      const prevDef = prevStateId != null ? bot.registry?.blocksByStateId?.[prevStateId] : null;
      const prevName = prevDef?.name ? normalize(prevDef.name) : null;
      const prevProps = prevDef ? blockProperties(prevDef, prevStateId) : null;
      return { existing, prevStateId, prevName, prevProps, dim };
    };
    const maybeInvalidateContainer = (pos: any, nextStateId: any, preCaptured: any) => {
      const dim = preCaptured?.dim ?? (bot.game?.dimension ?? 'overworld');
      if (!preCaptured?.existing) {
        this.driver.containerMemory?.invalidatePos?.({ epoch: this.driver.epoch, dimension: dim, pos });
        return;
      }
      const { existing, prevName, prevProps } = preCaptured;
      const nextDef = nextStateId != null ? bot.registry?.blocksByStateId?.[nextStateId] : null;
      const nextName = nextDef?.name ? normalize(nextDef.name) : null;
      const nextProps = nextDef ? blockProperties(nextDef, nextStateId) : null;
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
    const patchWorldCell = (pos: any, stateId: any = undefined, preCaptured: any = null) => {
      const before = preCaptured ?? captureCellBeforePatch(pos);
      markWorldMutation(pos);
      if (typeof this.driver.worldQuery.patchPos === 'function') this.driver.worldQuery.patchPos(pos, stateId);
      else this.driver.worldQuery.invalidatePos(pos, stateId);
      maybeInvalidateContainer(pos, stateId, before);
    };
    const block = (pos: any, stateId: any, { skipPatch = false } = {}) => {
      if (!skipPatch) {
        patchWorldCell(pos, stateId);
      }
      const def = bot.registry.blocksByStateId[stateId], name = def?.name;
      if (name) {
        const state = normalize(name), properties: Record<string, any> = blockProperties(def, stateId);
        const k = key(pos);
        s.fallWater.controller.serverBlock({ epoch: this.driver.epoch, dimension: bot.game.dimension, ...xyz(pos), name, level: properties.level });
        if (!this.driver.verifier?.isWriteLocked?.(k)) {
          this.driver.verifier?.confirmGeometryCell?.(pos, { epoch: this.driver.epoch, dimension: bot.game.dimension });
        }
        s.projectedPlaces?._manualKeys?.delete(k);
        s.navigationMemory.serverBlock({ epoch: this.driver.epoch, pos, state, stateId, properties, dimension: bot.game.dimension });
        event('serverBlock', { pos: xyz(pos), state, stateId, rawName: name, properties, dimension: bot.game.dimension });
      }
    };
    on(bot, 'physicsTick', () => {
      const now = Date.now();
      if (this.driver.telemetryData.lastTickAt !== null) {
        this.driver.telemetryData.tickDeltas.push(now - this.driver.telemetryData.lastTickAt);
        if (this.driver.telemetryData.tickDeltas.length > 60) this.driver.telemetryData.tickDeltas.shift();
      }
      this.driver.telemetryData.lastTickAt = now;
      s.fallWater.tick(now);
      this.reflexObserver.tickSmoothGaze(s, bot, now);
      this.reflexObserver.observeReflex(s, bot, now, event);
    });
    on(bot._client, 'block_change', (p: any) => {
      this.driver.telemetryData.blockPackets++;
      const k = p?.location ? key(p.location) : null;
      const seen = k ? syncPatched.get(k) : null;
      const alreadyPatched = Boolean(seen && seen.source === 'update' && (seen.stateId === p.type || seen.stateId === undefined));
      if (k && !alreadyPatched) noteSyncPatch(k, p.type, 'packet');
      block(p.location, p.type, { skipPatch: alreadyPatched });
    });
    const parseMultiBlockRecords = (c: any, records: any) => {
      const parsed = [];
      if (c && Array.isArray(records)) {
        for (const record of records) {
          const r = BigInt(record);
          const lx = Number((r >> 8n) & 15n), lz = Number((r >> 4n) & 15n), ly = Number(r & 15n);
          parsed.push({
            lx, ly, lz,
            pos: { x: c.x * 16 + lx, y: c.y * 16 + ly, z: c.z * 16 + lz },
            stateId: Number(r >> 12n),
          });
        }
      }
      return parsed;
    };
    const patchMultiBlockPacket = (c: any, parsed: any) => {
      if (!c) return;
      const unpatched = parsed.filter((r: any) => {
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
    const prePatchedMultiBlocks = new WeakMap();
    const preMultiContainerSnapshots = new WeakMap();
    on(bot._client, 'multi_block_change', (pkt: any) => {
      const c = pkt?.chunkCoordinates;
      const parsed = parseMultiBlockRecords(c, pkt?.records);
      if (c && parsed.length > 0) {
        const captured = parsed.map((r: any) => ({ r, before: captureCellBeforePatch(r.pos) }));
        if (pkt && typeof pkt === 'object') preMultiContainerSnapshots.set(pkt, captured);
      }
      patchMultiBlockPacket(c, parsed);
      if (pkt && typeof pkt === 'object') prePatchedMultiBlocks.set(pkt, parsed);
    }, { prepend: true });
    on(bot._client, 'multi_block_change', (pkt: any) => {
      this.driver.telemetryData.blockPackets++;
      const c = pkt?.chunkCoordinates;
      const preParsed = pkt && typeof pkt === 'object' ? prePatchedMultiBlocks.get(pkt) : null;
      if (preParsed) prePatchedMultiBlocks.delete(pkt);
      const preSnapshots = pkt && typeof pkt === 'object' ? preMultiContainerSnapshots.get(pkt) : null;
      if (preSnapshots) preMultiContainerSnapshots.delete(pkt);
      const parsed = preParsed ?? parseMultiBlockRecords(c, pkt?.records);
      if (c) {
        const snapshots = preSnapshots ?? parsed.map((r: any) => ({ r, before: captureCellBeforePatch(r.pos) }));
        if (!preParsed || parsed.length > 0) patchMultiBlockPacket(c, parsed);
        const now = Date.now();
        const botPos = bot.entity?.position;
        if (botPos && parsed.some((r: any) => distance(r.pos, botPos) <= NEAR_WORLD_MUTATION_RADIUS)) {
          s.lastNearWorldMutationAt = now;
        }
        for (const { r, before } of snapshots) {
          maybeInvalidateContainer(r.pos, r.stateId, before);
        }
      }
      for (const r of parsed) {
        if (c) s.tactical.invalidate(r.pos);
        block(r.pos, r.stateId, { skipPatch: Boolean(c) });
      }
    });
    const purgeProjectedColumn = (cx: any, cz: any, unload = false) => {
      if (unload) {
        this.driver.verifier?.clearChunk?.(cx, cz);
        this.driver.emit('chunkUnload', { epoch: this.driver.epoch, chunkX: cx, chunkZ: cz });
      }
      s.projectedPlaces?.purgeColumn?.(cx, cz);
      s.tactical.invalidate({ x: cx * 16, z: cz * 16 }, true);
    };
    on(bot._client, 'unload_chunk', (p: any) => {
      if (p && Number.isFinite(p.chunkX) && Number.isFinite(p.chunkZ)) {
        s.chunkEventSeq = (s.chunkEventSeq ?? 0) + 1;
        markChunkMutation(p.chunkX, p.chunkZ);
        this.driver.worldQuery.invalidateColumn(p.chunkX, p.chunkZ);
        this.driver.containerMemory?.markStaleByChunk?.(p.chunkX, p.chunkZ, this.driver.epoch, bot.game?.dimension ?? 'overworld');
        purgeProjectedColumn(p.chunkX, p.chunkZ, true);
      }
    });
    const onBlockUpdate = (a: any, b: any) => {
      const p = b?.position ?? a?.position ?? (a && Number.isFinite(a.x) ? a : null);
      if (!p) return;
      const k = key(p), sid = b?.stateId;
      const seen = syncPatched.get(k);
      if (seen && seen.source === 'packet' && (seen.stateId === sid || sid === undefined)) return;
      const before = a?.name ? {
        existing: this.driver.containerMemory?.get?.({ epoch: this.driver.epoch, dimension: bot.game?.dimension ?? 'overworld', pos: p }),
        prevStateId: a.stateId ?? null,
        prevName: normalize(a.name),
        prevProps: a.getProperties?.() ?? (a.stateId != null && bot.registry?.blocksByStateId?.[a.stateId] ? blockProperties(bot.registry.blocksByStateId[a.stateId], a.stateId) : null),
        dim: bot.game?.dimension ?? 'overworld',
      } : null;
      noteSyncPatch(k, sid, 'update');
      patchWorldCell(p, sid, before);
    };
    const onColEvent = (corner: any, unload = false) => {
      if (corner && Number.isFinite(corner.x) && Number.isFinite(corner.z)) {
        s.chunkEventSeq = (s.chunkEventSeq ?? 0) + 1;
        const cx = Math.floor(corner.x / 16), cz = Math.floor(corner.z / 16);
        markChunkMutation(cx, cz);
        this.driver.worldQuery.invalidateColumn(cx, cz);
        if (unload) this.driver.containerMemory?.markStaleByChunk?.(cx, cz, this.driver.epoch, bot.game?.dimension ?? 'overworld');
        purgeProjectedColumn(cx, cz, unload);
      }
    };
    on(bot, 'blockUpdate', onBlockUpdate);
    on(bot, 'chunkColumnLoad', (corner: any) => onColEvent(corner, false));
    on(bot, 'chunkColumnUnload', (corner: any) => onColEvent(corner, true));
    for (const type of ['open_window', 'open_horse_window']) on(bot._client, type, (p: any) => {
      this.reflexObserver.cancelSmoothGaze(s);
      this.driver.ledger.open(p.windowId);
      const abandoned = s.abandonedWindowOpen;
      if (abandoned && !s.expectingWindowOpen && Date.now() <= abandoned.expiresAt && abandoned.epoch === this.driver.epoch) {
        s.abandonedWindowOpen = null;
        if (bot.currentWindow?.id === p.windowId) {
          this.windowTransport.closeWindowSafely(s, bot, bot.currentWindow);
        } else {
          s.closingOrphanWindow = { id: p.windowId, generation: this.driver.ledger.windowGeneration, epoch: this.driver.epoch, expiresAt: abandoned.expiresAt };
          this.windowTransport.closeAbandonedPacketWindow(s, bot, p.windowId);
        }
      }
    }, true);
    on(bot._client, 'open_window', (p: any) => {
      if (bot.currentWindow && bot.currentWindow.id === p?.windowId) {
        patchSmithingWindow1201(bot.currentWindow);
      }
    });
    on(bot._client, 'craft_progress_bar', (p: any) => {
      if (this.driver.ledger.setWindowProperty(p.windowId, p.property, p.value)) {
        s.windowPropertyReceipt = (s.windowPropertyReceipt ?? 0) + 1;
        this.driver.emit('windowProperty', { epoch: this.driver.epoch, windowId: p.windowId, property: p.property, value: p.value, seq: s.windowPropertyReceipt });
      }
    });
    on(bot, 'windowOpen', (win: any) => {
      patchSmithingWindow1201(win);
      if (win === bot.currentWindow) this.driver.ledger.bindWindow(win);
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
    on(bot, 'windowClose', (win: any) => this.driver.ledger.close(win));
    on(bot._client, 'held_item_slot', (packet: any) => {
      const slot = packet?.slot ?? packet?.slotId;
      if (Number.isInteger(slot) && slot >= 0 && slot <= 8) {
        bot.quickBarSlot = slot;
        bot.updateHeldItem?.();
      }
      s.quickBarSynced = true;
    });
    for (const [type, bulk] of [['set_slot', false], ['window_items', true]]) on(bot._client, type, (packet: any) => {
      this.driver.telemetryData.inventoryPackets++;
      const { inventory, armor, crafting } = this.driver.ledger.apply(bot, packet, bulk);
      this.windowTransport.captureSlotPacket(s, bot, packet, bulk, inventory, armor, crafting);
      if (inventory) {
        const selected = handSlot(bot), item = this.driver.ledger.item(selected);
        // Only a slot actually present in THIS inbound packet can witness a transform.
        if (selected != null && (packet.windowId === 0 && (bulk ? packet.items.length > selected : packet.slot === selected) ||
          !bulk && packet.windowId === -2 && mapPlayerSetSlot(packet.slot) === selected))
          s.fallWater.controller.serverSlot({ epoch: this.driver.epoch, slot: selected, name: item?.name ?? null, count: item?.count ?? 0 });
      }
      if (inventory) event('serverInventory', { seq: this.driver.ledger.seq, dimension: bot.game.dimension });
      if (armor) event('serverEquipment', { seq: this.driver.ledger.armorSeq });
      if (bulk && packet.windowId === 0 && s.gate) { s.gate.inventory = true; this.driver.checkSpawn(s); }
    });
  }
}
