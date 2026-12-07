import { isDeepStrictEqual } from 'node:util';
import type { DriverSession, MineflayerDriverHost } from '../driver-types.js';
import { isGhastCharging, isHighValueDrop } from '../../contracts/index.js';
import { canWriteClientPacket, writeClientPacket } from '../protocol/protocol-adapter.js';
import { dropApproachKey } from '../inventory/pickup.js';
import { isEyeSubmerged, resolveBlockDropNames } from '../world/work-quote.js';
import { TacticalContext } from '../world/tactical-context.js';
import { planBreathEscape } from './breath-plan.js';
import { createLocomotion, enchantsOf, geometryPoseOf, isItemLike, navTerrainOf } from './type-adapters.js';
import { Locomotion, WorldGeometry } from '../navigation/index.js';
import { cell, distance, key, offset, withinPickupBox } from '../navigation/terrain.js';
import { chooseFood } from '../policies.js';
import { computeVitalExitTimeoutMs } from '../autonomy/vital-policy.js';
import { shouldAllowReflexEat } from '../autonomy/maintenance-policy.js';
import { ANCHOR_KINDS, AUTONOMY_TIERS as T } from '../autonomy-stack.js';
import { resolveAttackCooldownMs } from '../combat/melee.js';
import { chooseBetterArmor, RECOVERED_HP } from '../combat/defense-planner.js';
import { buildFullCombatKit, createCombatEpisodeStore, evaluateDefenseIntent } from '../combat/defense-adapter.js';
import type { CombatDecision, StepEvaluator } from '../combat/types.js';
import { isAggressiveEntity, isCreeperFusing, rangedMaxRangeFor } from '../combat/targeting.js';
import { isDeflectableProjectile, isHostileEntity, isNonCombatEntity, isPlayerEntity } from '../../policy/entity-policy.js';
import { buildThreatSample, isRangedThreatEntity, readEntityStatusEffects, sampleHazardClouds, sampleHostileProjectiles } from '../world-query/index.js';
import { equipmentSlots, handSlot, readAuthoritativeItems, safeDroppedItem } from '../inventory/player-slots.js';
import { freeStorageFor } from '../inventory/capacity.js';
import {
  COSMETIC_GAZE_MAX_STEP_RAD,
  COSMETIC_GAZE_TTL_MS,
  ROUTINE_REFLEX_INTERVAL_MS,
  SHIELD_REBLOCK_COOLDOWN_MS,
  VITAL_TRAPPED_THROTTLE_MS,
  computeAttributeValue,
  dayPhaseFromTime,
  lookAngles,
  point,
  regionOf,
  samePoint,
  vec,
  xyz,
} from '../world/driver-helpers.js';
import {
  isBreathToolBot,
  isRecord,
  isVec3Like,
  type AlternateVitalExit,
  type BreathEscapePlan,
  type CombatEntitySnapshot,
  type ForegroundAnchorOptions,
  type ForegroundAnchorRecord,
  type ReflexBotLike,
  type ReflexEntityLike,
  type ReflexItemStackLike,
  type ReflexObservationMap,
  type ReflexProposalLike,
  type StampedReflexProposal,
  type TerrainViewLike,
  type UnknownRecord,
  type Vec3Like,
  type VitalExitPlan,
} from './types.js';

const WATER_REFLEX_INTERVAL_MS = 120;

export type ReflexSession = DriverSession & {
  lastReflexInWater?: boolean;
};

export interface ReflexLocomotionLike {
  bot: ReflexBotLike;
  t: TerrainViewLike;
  feet: Vec3Like;
  eye: (p?: Vec3Like) => Vec3Like;
  airSupply: () => number | null;
  oxygenLevel: () => number | null | undefined;
  waterCell: (p?: Vec3Like) => Vec3Like | null;
  stance: () => (Vec3Like & { recenter?: boolean }) | null;
  hazard: (opts?: { checkAir?: boolean; breathPlan?: () => BreathEscapePlan }) => string | null;
  findHazardExit: (hazard: string, excluded?: Set<string>) => { pos: Vec3Like; y: number; motion: string } | null;
}

export interface CombatEntitiesOptions {
  sightFilter?: ((entity: ReflexEntityLike, centerDistance: number) => boolean) | null;
  rawEntities?: ReadonlyArray<ReflexEntityLike> | null;
}

export interface ComputeThreatSampleOptions {
  radius?: number;
  geometry?: WorldGeometry | null;
  threatsOverride?: ReadonlyArray<CombatEntitySnapshot> | null;
  rawEntities?: ReadonlyArray<ReflexEntityLike> | null;
  checkSight?: boolean;
}

export interface ReflexContextInput {
  epoch?: number;
  stopGeneration?: number;
  reflexExitKey?: string;
  reflexHazard?: string;
  reflexIntent?: StampedReflexProposal | null;
  [key: string]: unknown;
}

export interface StartSmoothGazeOptions {
  targetId?: number | null;
  yaw?: number | null;
  pitch?: number | null;
  stepImmediately?: boolean;
  allowExpressLease?: boolean;
}

export interface ReflexEmitFn {
  (event: string, data: UnknownRecord): void;
}

interface DefenseEquipmentSlots {
  head: ReflexItemStackLike | null;
  torso: ReflexItemStackLike | null;
  legs: ReflexItemStackLike | null;
  feet: ReflexItemStackLike | null;
  offhand: ReflexItemStackLike | null;
  hand: ReflexItemStackLike | null;
}

export type FullCombatKit = ReturnType<typeof buildFullCombatKit>;
type CombatEpisodeStore = ReturnType<typeof createCombatEpisodeStore>;
export type ThreatSampleOutput = ReturnType<typeof buildThreatSample> & {
  airSupply: number | null;
  oxygenLevel: number | null;
  rangedCount: number;
};

interface DefenseCacheEntry {
  key: string;
  equipment: DefenseEquipmentSlots;
  bagItems: ReflexItemStackLike[];
  armorUpgrade: ReturnType<typeof chooseBetterArmor>;
  kitStateKey: string | null;
  kit: FullCombatKit | null;
}

export interface DefenseContactLike {
  entity: { id?: number | string | null };
  los?: boolean;
  fuse?: { active?: boolean } | null;
}

export type DefensePlanLike = ReturnType<typeof evaluateDefenseIntent>;

interface CalmMaintenanceProposal {
  id: string;
  args: UnknownRecord;
  extra: ReflexProposalLike;
}

interface ApplyDefensePlanContext {
  entities: CombatEntitySnapshot[];
  recent: Set<number>;
  threatSample: ThreatSampleOutput;
  idleCheckpoint?: boolean;
  foregroundActive?: boolean;
  returning?: boolean;
  kit: FullCombatKit;
}

interface TrackedDropCandidate {
  id: number;
  item: string;
  count: number;
  nbt: unknown;
  distance: number;
  spawnSeq: unknown;
  pos: Vec3Like;
  [key: string]: unknown;
}

interface PlayerDistanceEntry {
  e: ReflexEntityLike;
  d: number;
}

type AddCandidateFn = (tier: number, id: string, args: UnknownRecord, extra?: ReflexProposalLike) => unknown;

function isDefenseCache(value: unknown): value is DefenseCacheEntry {
  return isRecord(value) && typeof value.key === 'string' && Array.isArray(value.bagItems) && isRecord(value.equipment);
}

function isCombatEpisodeStore(value: unknown): value is CombatEpisodeStore {
  return isRecord(value) && typeof value.reset === 'function';
}

function isStepEvaluator(value: unknown): value is StepEvaluator {
  return typeof value === 'function';
}

function isCombatDecision(value: unknown): value is CombatDecision {
  return isRecord(value) && 'snapshot' in value && 'disposition' in value;
}

function isPlayerDistanceEntry(
  entry: PlayerDistanceEntry | ReflexEntityLike | undefined,
): entry is PlayerDistanceEntry {
  return isRecord(entry) && 'e' in entry && isRecord(entry.e) && typeof entry.d === 'number';
}

function isSessionArg(
  value: ReflexSession | ForegroundAnchorOptions | null,
  current: ReflexSession | null,
): value is ReflexSession {
  return value != null && (value === current || 'gate' in value);
}

function createObservationMap(): ReflexObservationMap {
  return new Map<number, ReflexProposalLike>();
}

const STAMP_FIELDS = [
  'hazard', 'critical', 'targetId', 'target', 'stateSig', 'regionKey', 'waterRegionKey',
  'exitKey', 'alternateExits', 'item', 'radius', 'dropPos', 'emptySlots',
  'dropSpawnKey', 'dropApproach', 'dropCapacity', 'escalationReason',
] as const;

export class DriverReflexObserver {
  readonly driver: MineflayerDriverHost;

  constructor(driver: MineflayerDriverHost) {
    this.driver = driver;
  }

  private getItems(bot: ReflexBotLike, start = 9, end = 46): ReflexItemStackLike[] {
    if (typeof this.driver.authoritativeItems === 'function') {
      return this.driver.authoritativeItems(bot, start, end);
    }
    return readAuthoritativeItems(this.driver.ledger, bot, start, end);
  }

  private getDropNames(name: string, item: unknown): Set<string> {
    return typeof this.driver.dropNames === 'function'
      ? this.driver.dropNames(name, item)
      : resolveBlockDropNames(this.driver.data?.blockLoot, name, item);
  }

  markRelated(entity: { id?: number | string | null } | null | undefined): void {
    const ids = this.driver.session?.relatedEntityIds;
    if (!ids || entity?.id == null) return;
    ids.delete(entity.id); ids.set(entity.id, Date.now() + 15000);
    if (ids.size > 64) {
      const oldest = ids.keys().next().value;
      if (oldest !== undefined) ids.delete(oldest);
    }
  }

  ownOxygenLevel(): number | null {
    const s = this.driver.session;
    if (!s) return null;
    const raw = s.suppressForeignBreath
      ? (s.suppressForeignBreath.prevOxygen ?? s.ownOxygenLevel ?? null)
      : (s.ownOxygenLevel ?? s.bot?.oxygenLevel ?? null);
    return typeof raw === 'number' ? raw : null;
  }

  ownAirSupply(_bot: unknown = this.driver.bot): number | null {
    const s = this.driver.session;
    if (!s) return null;
    if (typeof s.airSupply === 'number' && Number.isFinite(s.airSupply)) return s.airSupply;
    const ox = this.ownOxygenLevel();
    return typeof ox === 'number' && Number.isFinite(ox) ? Math.max(0, ox) * 15 : null;
  }

  private effectiveDamageSourceId(s: ReflexSession | null | undefined, now = Date.now()): unknown {
    return s?.lastDamageSourceId != null && s.lastDamageSourceAt != null && Number.isFinite(s.lastDamageSourceAt) && now - s.lastDamageSourceAt <= 1000
      ? s.lastDamageSourceId
      : null;
  }

  private inferDamageCause(s: ReflexSession | null | undefined, bot: ReflexBotLike, now = Date.now()): string | null {
    if (this.effectiveDamageSourceId(s, now) != null) return null;
    const activeType = s?.lastDamageType && s.lastDamageTypeAt != null && Number.isFinite(s.lastDamageTypeAt) && now - s.lastDamageTypeAt <= 1000
      ? s.lastDamageType
      : null;
    const fx = readEntityStatusEffects(bot?.entity?.effects);
    if (activeType === 'inFire' || activeType === 'onFire' || activeType === 'fire' || activeType === 'hotFloor') return 'fire';
    if (activeType === 'wither') return 'wither';
    if (activeType === 'poison' || activeType === 'magic' || activeType === 'indirectMagic') return fx.poison ? 'poison' : null;
    const typedDrown = activeType === 'drown' || activeType === 'drowning';
    if (activeType != null && !typedDrown) return null;
    const air = this.ownAirSupply();
    if (bot?.entity?.position && (typedDrown || air != null && air <= 30)) {
      const motion = createLocomotion(this.driver, bot);
      if (isEyeSubmerged(motion.t, motion.eye())) return 'drowning';
    }
    if (activeType == null) {
      if (bot?.entity?.isOnFire && !fx.fire_resistance) return 'fire';
      if (fx.wither) return 'wither';
      if (fx.poison) return 'poison';
    }
    return null;
  }

  recordDamageSample(s: ReflexSession, bot: ReflexBotLike, now = Date.now()): number {
    if (typeof bot?.health === 'number' && Number.isFinite(bot.health) && s.damageTracker.lastHp != null && bot.health > s.damageTracker.lastHp) {
      s.lastDamageSourceId = null;
      s.lastDamageSourceAt = null;
      s.lastDamageType = null;
      s.lastDamageTypeAt = null;
    }
    const absorption = bot?.entity?.absorption ?? bot?.absorption ?? s.absorption ?? 0;
    const loss = s.damageTracker.recordSample(bot?.health, absorption, now, this.effectiveDamageSourceId(s, now), this.inferDamageCause(s, bot, now));
    if (loss > 0) {
      s.lastDamageSourceId = null;
      s.lastDamageSourceAt = null;
      s.lastDamageType = null;
      s.lastDamageTypeAt = null;
    }
    return absorption;
  }

  combatEntities(
    radius: number,
    bot: ReflexBotLike = this.driver.bot,
    checkSight = true,
    sharedGeometry: WorldGeometry | null = null,
    { sightFilter = null, rawEntities = null }: CombatEntitiesOptions = {},
  ): CombatEntitySnapshot[] {
    const botPos = bot?.entity?.position;
    if (!botPos) return [];
    const s = this.driver.session, pose = geometryPoseOf(this.driver);
    const g = checkSight ? (sharedGeometry ?? new WorldGeometry(this.driver.terrain().cached())) : null;
    const source: ReadonlyArray<ReflexEntityLike | undefined> = rawEntities ?? Object.values(bot.entities ?? {});
    const out: CombatEntitySnapshot[] = [];
    for (const e of source) {
      if (!e || e === bot.entity || !e.position || e.isValid === false) continue;
      if (typeof e.id !== 'number' || !Number.isInteger(e.id)) continue;
      const centerDistance = distance(e.position, botPos);
      if (centerDistance > Math.max(radius, rangedMaxRangeFor(e.name))) continue;
      const fusing = isCreeperFusing(e, this.driver.data);
      const geom = g && (!sightFilter || sightFilter(e, centerDistance)) ? g.entityDistance(pose, e) : null;
      const spawnKey = s?.entitySpawnKeys.get(e.id) ?? (e.uuid ? `${e.id}:${e.uuid}` : `${e.id}:${e.name ?? 'entity'}`);
      const lastDamageAt: number | null = s?.attackers.get(e.id)?.at ?? null;
      const ranged = isRangedThreatEntity(e);
      const rangedLos = Boolean(geom && ranged && centerDistance <= Math.max(24, rangedMaxRangeFor(e.name)) && geom.visible);
      const aggressive = isAggressiveEntity(e, this.driver.data.entitiesByName);
      out.push({
        id: e.id, spawnKey, uuid: e.uuid, name: e.name, type: e.type, pos: xyz(e.position), width: e.width, height: e.height,
        isValid: true, fusing, lastDamageAt, isRanged: ranged, rangedLos,
        ...(aggressive && { aggressive: true }),
        ...(e.equipment !== undefined && { equipment: e.equipment }),
        ...(e.heldItem !== undefined && { heldItem: e.heldItem }),
        geometry: geom ? { distance: geom.distance, centerDistance, visible: geom.visible, reachDistance: geom.distance } : { distance: centerDistance, centerDistance, visible: null, reachDistance: null },
        ...(geom && { hasLineOfSight: geom.visible, reachDistance: geom.distance }),
      });
    }
    return out;
  }

  computeThreatSample(
    s: ReflexSession,
    bot: ReflexBotLike,
    now = Date.now(),
    { radius = 24, geometry = null, threatsOverride = null, rawEntities = null, checkSight = true }: ComputeThreatSampleOptions = {},
  ): ThreatSampleOutput {
    const absorption = this.recordDamageSample(s, bot, now);
    const slotName = (dest: string): string | null =>
      this.driver.ledger.item(dest === 'hand' ? handSlot(bot) : equipmentSlots[dest])?.name ?? null;
    const equipment = {
      hand: slotName('hand'), offhand: slotName('off-hand'),
      head: slotName('head'), torso: slotName('torso'), legs: slotName('legs'), feet: slotName('feet'),
    };
    const rawAttackSpeed = s.attackSpeedAttr ?? computeAttributeValue(
      bot.entity?.attributes?.['minecraft:generic.attack_speed'] ?? bot.entity?.attributes?.['generic.attack_speed'],
    );
    const attackSpeedAttr = typeof rawAttackSpeed === 'number' ? rawAttackSpeed : null;
    const weaponName = equipment.hand;
    const cooldownMs = resolveAttackCooldownMs(weaponName, attackSpeedAttr);
    const pose = geometryPoseOf(this.driver);
    const g = checkSight ? (geometry ?? new WorldGeometry(this.driver.terrain().cached())) : null;
    const defs = this.driver.data.entitiesByName;
    const recent = this.recentAttackers(s, bot, now);
    const allEntities = threatsOverride ?? this.combatEntities(radius, bot, checkSight, g, {
      sightFilter: (e: ReflexEntityLike) => !isPlayerEntity(e) && !isNonCombatEntity(e) && (isHostileEntity(e, defs) || isAggressiveEntity(e, defs) || (e.id != null && recent.has(e.id))),
    });
    const threats = allEntities
      .filter(e => e && e.isValid !== false && !isPlayerEntity(e) && !isNonCombatEntity(e) && (isHostileEntity(e, defs) || e.aggressive === true || recent.has(e.id)))
      .map(e => ({
        id: e.id, spawnKey: e.spawnKey ?? (e.uuid ? `${e.id}:${e.uuid}` : `${e.id}:${e.name ?? 'entity'}`),
        uuid: e.uuid ?? null, name: e.name, type: e.type, pos: e.pos, width: e.width, height: e.height,
        isValid: true, geometry: e.geometry ?? null, reachDistance: e.reachDistance, hasLineOfSight: e.hasLineOfSight,
        ...(e.aggressive === true && { aggressive: true }),
        lastDamageAt: e.lastDamageAt ?? s.attackers.get(e.id)?.at ?? null,
        fusing: Boolean(e.fusing), isRanged: Boolean(e.isRanged ?? isRangedThreatEntity(e)), rangedLos: Boolean(e.rangedLos),
      }));
    const botPos = bot.entity?.position ?? { x: 0, y: 0, z: 0 };
    const allRaw = rawEntities ?? Object.values(bot.entities ?? {});
    const rawProjectiles: unknown = Reflect.apply(sampleHostileProjectiles, undefined, [
      allRaw,
      botPos,
      { maxDist: 64, botEntityId: bot.entity?.id ?? null },
    ]);
    const projectiles = Array.isArray(rawProjectiles) ? rawProjectiles : [];
    const clouds = sampleHazardClouds(allRaw, botPos, { maxDist: 10 });
    const localSectionRev = this.driver.worldQuery?.localSectionRev?.(botPos, 1) ?? this.driver.worldQuery?.sectionRev ?? 0;
    const baseSample = buildThreatSample({
      scope: {
        epoch: this.driver.epoch, profile: this.driver.profile.name, dimension: bot.game?.dimension ?? s.dimension ?? 'overworld',
        sectionRev: this.driver.worldQuery?.sectionRev ?? 0, localSectionRev,
      },
      sampleAt: now, stopGeneration: this.driver.stopGeneration, pose, pos: xyz(botPos),
      hp: bot.health ?? 20, absorption, food: bot.food ?? 20, equipment, attributes: bot.entity?.attributes ?? null,
      effects: bot.entity?.effects ?? null,
      shield: { equipped: this.driver.ledger.item(45)?.name === 'shield', raised: Boolean(s.shieldRaised) },
      weapon: { name: weaponName, slot: handSlot(bot), cooldownMs, attackSpeedAttr },
      damageWindow: s.damageTracker.snapshot(now), threats, projectiles, clouds,
    });
    const sample: ThreatSampleOutput = {
      ...baseSample,
      airSupply: this.ownAirSupply(bot),
      oxygenLevel: this.ownOxygenLevel(),
      rangedCount: baseSample.threats.filter(t => t.isRanged || isRangedThreatEntity(t)).length,
    };
    s.lastThreatSample = sample;
    return sample;
  }

  recordForegroundAnchor(
    sessionOrOpts: ReflexSession | ForegroundAnchorOptions | null = null,
    botArg: ReflexBotLike | null = null,
    optsArg: ForegroundAnchorOptions = {},
  ): void {
    const hasSessionArg = isSessionArg(sessionOrOpts, this.driver.session);
    const singleArg = botArg == null && !hasSessionArg;
    const s: ReflexSession | null = singleArg ? this.driver.session : (hasSessionArg ? sessionOrOpts : null);
    const bot: ReflexBotLike | null | undefined = singleArg ? s?.bot : botArg;
    const opts: ForegroundAnchorOptions = (singleArg && !hasSessionArg ? sessionOrOpts : optsArg) ?? {};
    const { targetPos = null, itemNames = null, provisional = false } = opts;
    if (!s || !bot?.entity?.position) return;
    const motion = createLocomotion(this.driver, bot), stance = motion.stance();
    if (!stance) return;
    if (!provisional && !stance.recenter && bot.entity.onGround !== false && !motion.waterCell() && !motion.hazard()) {
      this.driver.autonomy.setAnchor(ANCHOR_KINDS.WORK, {
        pos: xyz(bot.entity.position), worldProfile: this.driver.profile.name,
        dimension: bot.game?.dimension, epoch: this.driver.epoch, stopGeneration: this.driver.stopGeneration, source: 'work',
      });
    }
    const now = Date.now(), target = targetPos ?? stance;
    const anchors = this.foregroundAnchors(s, now).filter(a => key(a.targetPos) !== key(target));
    anchors.push({
      pos: xyz(bot.entity.position), targetPos: xyz(target), itemNames: itemNames ? new Set(itemNames) : null,
      provisional: Boolean(provisional), at: now, epoch: this.driver.epoch, stopGeneration: this.driver.stopGeneration,
    });
    s.foregroundAnchors = anchors.slice(-8);
  }

  foregroundAnchors(s: ReflexSession, now: number): ForegroundAnchorRecord[] {
    return (s.foregroundAnchors as ForegroundAnchorRecord[]).filter(
      a => a.epoch === this.driver.epoch && a.stopGeneration === this.driver.stopGeneration && now - a.at <= 15000,
    );
  }

  recentAttackers(
    s: ReflexSession | { attackers?: Map<number, { at: number; entity?: unknown }> } | object,
    bot: { entities?: Record<string, unknown> },
    now: number,
  ): Set<number> {
    const rawAttackers = 'attackers' in s ? s.attackers : undefined;
    if (!(rawAttackers instanceof Map)) return new Set();
    const attackers: Map<number, { at: number; entity?: unknown }> = rawAttackers;
    for (const [id, hit] of attackers) if (now - hit.at > 4000 || hit.entity !== bot.entities?.[id]) attackers.delete(id);
    return new Set(attackers.keys());
  }

  currentHazard(): string | null {
    const s = this.driver.session, bot = s?.bot;
    if (!s || s.ended || !s.gate?.done || !bot?.entity?.position || bot.health <= 0) return null;
    return createLocomotion(this.driver, bot).hazard();
  }

  hasActiveHazard(hazard?: string | null): boolean {
    const current = this.currentHazard();
    return Boolean(current && (!hazard || current === hazard));
  }

  activeLeash(bot: { game?: { dimension?: string | null } } | null = this.driver.bot): ReturnType<MineflayerDriverHost['autonomy']['resolveActiveLeash']> {
    return this.driver.autonomy.resolveActiveLeash({
      profile: this.driver.profile.name, dimension: bot?.game?.dimension ?? this.driver.session?.dimension ?? 'overworld',
      epoch: this.driver.epoch, stopGeneration: this.driver.stopGeneration,
    });
  }

  private activeReflexOwner(s: ReflexSession): {
    activeSlotTier: number | null;
    activeSlotNonPreemptible?: boolean;
    foregroundActive: boolean;
  } {
    const arbiter = this.driver.navigationPort?.fallWaterAuthority?.arbiter ?? this.driver._hostArbiter;
    const lease = arbiter?.lease;
    const pausedLease = arbiter?.pausedLease;
    const hostFg = Boolean(this.driver._isForegroundActive?.());
    if (lease?.epoch === this.driver.epoch && !lease.signal.aborted) {
      return {
        activeSlotTier: lease.tier,
        activeSlotNonPreemptible: lease.nonPreemptible,
        foregroundActive: hostFg || (lease.tier === T.COGNITIVE_TASK && lease.jobId !== 'reflex'),
      };
    }
    const input = s.activeWrite;
    const writeTier = input?.epoch === this.driver.epoch && !input.signal.aborted ? input.tier ?? T.COGNITIVE_TASK : null;
    const pausedFg = Boolean(pausedLease?.epoch === this.driver.epoch && !pausedLease.signal?.aborted && pausedLease.tier === T.COGNITIVE_TASK && pausedLease.jobId !== 'reflex');
    return {
      activeSlotTier: writeTier,
      foregroundActive: hostFg || pausedFg || writeTier === T.COGNITIVE_TASK,
    };
  }

  private returnPending(bot: ReflexBotLike): boolean {
    if (this.driver.stopLatch.halted) return false;
    const botPos = bot.entity?.position;
    if (!botPos) return false;
    const leash = this.activeLeash(bot);
    if (!leash) return false;
    const intentVal: unknown = typeof this.driver.autonomy.getReturnIntent === 'function'
      ? this.driver.autonomy.getReturnIntent()
      : Reflect.get(this.driver.autonomy, '_returnIntent');
    const intent = isRecord(intentVal) ? intentVal : null;
    const sameIntent = intent?.anchorKind === leash.kind && intent?.epoch === this.driver.epoch &&
      intent?.stopGeneration === this.driver.stopGeneration && intent?.dimension === bot.game?.dimension;
    const outsideLeash = typeof this.driver.autonomy.isWithinLeash === 'function'
      ? !this.driver.autonomy.isWithinLeash(botPos, leash)
      : distance(botPos, leash.pos) > (leash.radius ?? 0);
    if (outsideLeash) {
      const lastThreatRaw: unknown = Reflect.get(this.driver.autonomy, '_lastThreatAt');
      const hasRecentThreat = typeof this.driver.autonomy.hasRecentThreat === 'function'
        ? this.driver.autonomy.hasRecentThreat()
        : typeof lastThreatRaw === 'number' && Number.isFinite(lastThreatRaw);
      return Boolean(sameIntent || hasRecentThreat);
    }
    const range = Math.min(4, Math.max(1, Math.floor((leash.radius ?? 0) * 0.25) || 1));
    return Boolean(sameIntent && intent?.inProgress && distance(botPos, leash.pos) > range);
  }

  private planDrowningEscape(motion: ReflexLocomotionLike): BreathEscapePlan {
    const { bot } = motion, items = this.getItems(bot), toolItems = items.filter(isItemLike);
    const airSupply = motion.airSupply(), oxygenLevel = motion.oxygenLevel();
    const terrain = typeof motion.t.cached === 'function' ? motion.t.cached() : motion.t;
    return planBreathEscape(terrain, {
      ...this.driver.workPose(), bot, onGround: bot.entity?.onGround !== false, airSupply, oxygenLevel,
    }, {
      toolContext: {
        ...(isBreathToolBot(bot) && { bot }),
        items: toolItems, airSupply, oxygenLevel,
        held: toolItems.find(i => i.slot === handSlot(bot) && i.name === bot.heldItem?.name) ?? null,
        helmetEffects: enchantsOf(this.getItems(bot, 5, 6)[0]),
        effects: bot.entity?.effects ?? {},
      },
      stopLatch: this.driver.stopLatch,
      blockPolicy: this.driver.navigationPort?.blockPolicy ?? this.driver.blockPolicy,
      isProtectedCell: (p: Vec3Like, dim?: string) => this.driver.isProtectedCell(p, dim),
      worldProfile: this.driver.navigationPort?.profile ?? this.driver.profile.name,
      dimension: bot.game?.dimension ?? this.driver.session?.dimension ?? 'overworld',
      mcData: bot.registry ?? this.driver.data,
      dropNames: (n: string, it: unknown) => this.getDropNames(n, it),
    });
  }

  sampleReflexMotion(motion: ReflexLocomotionLike): { hazard: string | null; breath: BreathEscapePlan | undefined } {
    // Share one search within this observation only. Pre-revoke and post-handover
    // samples (and the executor's own validation) still read the current world.
    let breath: BreathEscapePlan | undefined;
    const hazard = motion.hazard({ breathPlan: () => breath ??= this.planDrowningEscape(motion) });
    return { hazard, breath };
  }

  vitalExits(motion: ReflexLocomotionLike, hazard: string | null, breath?: BreathEscapePlan): VitalExitPlan[] {
    const t = typeof motion.t.cached === 'function' ? motion.t.cached() : motion.t;
    const origin: Vec3Like = cell(motion.feet), bot = motion.bot;
    let plans: VitalExitPlan[] = [];
    if (hazard === 'drowning') {
      const resolvedBreath = breath ?? this.planDrowningEscape(motion);
      plans = resolvedBreath.candidates.length ? resolvedBreath.candidates : (resolvedBreath.ascentOnly ? [resolvedBreath.ascentOnly] : []);
    } else if (hazard) {
      const excluded = new Set<string>();
      for (let i = 0; i < 4; i++) {
        const exit = motion.findHazardExit(hazard, excluded);
        if (!exit || excluded.has(key(exit.pos))) break;
        excluded.add(key(exit.pos));
        plans.push({ pos: { ...exit.pos, y: exit.y }, motion: exit.motion, route: [{ ...exit.pos, y: exit.y, motion: exit.motion }] });
      }
      if (hazard === 'suffocation' && !plans.length && !this.driver.stopLatch.halted) {
        const eyeCell: Vec3Like = cell(motion.eye());
        const eyeBlock = t.at(eyeCell);
        if (eyeBlock.loaded && eyeBlock.isFullBlock && eyeBlock.diggable !== false && this.canAuthorizeDigCell(eyeCell, bot)) {
          plans.push({
            pos: eyeCell,
            targetPos: eyeCell,
            requiresDig: true,
            category: 'suffocation_breach',
            kind: 'suffocation',
            route: [],
          });
        }
      }
    }
    const dimension = bot.game?.dimension ?? this.driver.session?.dimension ?? 'overworld';
    const regionKey = dimension + '|' + regionOf(origin);
    const neighborOffsets: ReadonlyArray<readonly [number, number, number]> = [
      [0, -1, 0], [0, 0, 0], [0, 1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1],
    ];
    return plans.map(plan => {
      // Section revision is useful context, but only the voxels of this
      // outlet (including neighbouring fluid levels) reset its failure backoff.
      const readings = new Set<string>(), signature: string[] = [];
      for (const p of [origin, ...(plan.route ?? []), plan.pos]) {
        for (const [dx, dy, dz] of neighborOffsets) {
          const q: Vec3Like = offset(cell(p), dx, dy, dz), k = key(q);
          if (readings.has(k)) continue;
          readings.add(k);
          const b = t.at(q);
          signature.push(k + ':' + (b.stateId ?? b.name ?? '?'));
        }
      }
      return {
        ...plan,
        ...(hazard != null && { hazard }),
        regionKey,
        ...(hazard === 'drowning' && { waterRegionKey: regionKey }),
        exitKey: key(cell(plan.pos)),
        stateSig: signature.join('|'),
      };
    });
  }

  private reflexObservation(candidates: ReflexObservationMap, _s: ReflexSession, bot: ReflexBotLike, threatSample: ThreatSampleOutput): void {
    const botPos = bot.entity?.position ?? { x: 0, y: 0, z: 0 };
    const pos: Vec3Like = xyz(botPos), dimension = bot.game?.dimension ?? 'overworld', profile = this.driver.profile.name;
    const scopeRec = isRecord(threatSample.scope) ? threatSample.scope : null;
    const scopeLocalRev = typeof scopeRec?.localSectionRev === 'number' ? scopeRec.localSectionRev : undefined;
    const scopeSectionRev = typeof scopeRec?.sectionRev === 'number' ? scopeRec.sectionRev : undefined;
    const localSectionRev = scopeLocalRev ?? this.driver.worldQuery?.localSectionRev?.(pos, 1) ?? this.driver.worldQuery?.sectionRev ?? 0;
    Object.assign(candidates, {
      threatSample, pos, dimension, profile,
      localSectionRev, sectionRev: scopeSectionRev ?? this.driver.worldQuery.sectionRev ?? 0,
    });
  }

  private canAuthorizeDigCell(pos: Vec3Like, bot: ReflexBotLike = this.driver.bot): boolean {
    const c: Vec3Like = cell(pos);
    const dim = bot?.game?.dimension ?? this.driver.session?.dimension ?? 'overworld';
    if (this.driver.isProtectedCell(c, dim)) return false;
    const policies = [this.driver.blockPolicy, this.driver.navigationPort?.blockPolicy].filter(
      (p): p is NonNullable<typeof p> => Boolean(p),
    );
    for (const policy of policies) {
      const worldProfile = policy === this.driver.navigationPort?.blockPolicy
        ? (this.driver.navigationPort?.profile ?? this.driver.profile.name)
        : this.driver.profile.name;
      if (typeof policy.checkWrite === 'function') {
        const v = policy.checkWrite({ action: 'dig', worldProfile, dimension: dim, pos: c, isTargetEmpty: false });
        if (!v?.allowed) return false;
      }
    }
    return true;
  }

  private proposeVital(candidates: ReflexObservationMap, motion: ReflexLocomotionLike, hazard: string, breath?: BreathEscapePlan): void {
    const [first, ...alternates] = this.vitalExits(motion, hazard, breath);
    const air = motion.airSupply();
    const critical = hazard === 'drowning' && air != null && Number.isFinite(air) && air <= 45;
    if (first?.requiresDoorPlace && first.supportPos && !this.driver.stopLatch.halted) {
      candidates.set(T.VITAL_ESCAPE, {
        id: 'mc.use',
        args: {
          via: 'block',
          aim: { pos: xyz(first.supportPos), normal: { x: 0, y: 1, z: 0 } },
          prep: [{ op: 'equip', item: first.doorItem }],
          want: { block: first.doorItem },
          timeoutMs: 2500,
        },
        hazard: 'drowning',
        critical,
        category: first.category,
        kind: first.kind,
        safeOnly: false,
        exitKey: first.exitKey,
        regionKey: first.regionKey,
        waterRegionKey: first.waterRegionKey,
        stateSig: first.stateSig,
      });
      return;
    }
    if (first?.requiresDig) {
      const cPos: Vec3Like = xyz(first.targetPos ?? first.pos);
      const digTimeout = Math.min(8000, Math.max(2500, Math.ceil(first.quote?.expectedMs ?? 2000) + 1500));
      candidates.set(T.VITAL_ESCAPE, {
        id: 'mc.dig',
        args: { pos: cPos, autoApproach: (first.route?.length ?? 0) > 0, collect: false, timeoutMs: digTimeout },
        hazard,
        critical: critical || hazard === 'suffocation',
        category: first.category,
        kind: first.kind,
        postBreakVerification: first.postBreakVerification,
        safeOnly: false,
        exitKey: first.exitKey,
        regionKey: first.regionKey,
        waterRegionKey: first.waterRegionKey,
        stateSig: first.stateSig,
      });
      return;
    }
    if (first) {
      const { pos, exitKey, stateSig, regionKey, waterRegionKey, category } = first;
      const dynamicTimeoutMs = hazard === 'drowning' ? computeVitalExitTimeoutMs(first.ms) : 4000;
      const altExits: AlternateVitalExit[] = alternates.map(x => ({
        pos: x.pos, exitKey: x.exitKey,
        stateSig: x.stateSig, regionKey: x.regionKey, waterRegionKey: x.waterRegionKey,
      }));
      candidates.set(T.VITAL_ESCAPE, {
        id: 'mc.move',
        args: { to: pos, range: 0.5, route: 'safe', maxBreak: 0, maxPlace: 0, timeoutMs: dynamicTimeoutMs },
        hazard,
        critical,
        ...(category && { category }),
        safeOnly: true,
        exitKey, stateSig, regionKey, waterRegionKey,
        alternateExits: altExits,
      });
      return;
    }
    if (hazard === 'drowning' || hazard === 'suffocation' || hazard === 'lava') {
      const s = this.driver.session, ox = motion.oxygenLevel();
      const now = Date.now();
      if (s && now - (s.lastVitalTrappedAt ?? -Infinity) >= VITAL_TRAPPED_THROTTLE_MS) {
        s.lastVitalTrappedAt = now;
        this.driver.emit('vital_trapped', { epoch: this.driver.epoch, hazard, oxygen: ox, pos: xyz(motion.feet) });
      }
    }
  }

  stampReflex(
    s: ReflexSession,
    proposal: ReflexProposalLike,
    obs: { pos?: Vec3Like; dimension?: string; profile?: string; sectionRev?: number; localSectionRev?: number },
  ): StampedReflexProposal {
    const { id, args, tier, epoch, stopGeneration, sampleAt, safeOnly, ruleId } = proposal;
    const stamped: StampedReflexProposal = {
      id, args, tier, epoch, stopGeneration, sampleAt, safeOnly, ruleId,
      pos: obs.pos, dimension: obs.dimension, profile: obs.profile, sectionRev: obs.sectionRev,
      ...(obs.localSectionRev !== undefined && { localSectionRev: obs.localSectionRev }),
      ...(proposal.silent && { silent: true }),
      ...(proposal.urgent !== undefined && { urgent: Boolean(proposal.urgent) }),
      ...(proposal.bypassWorkLeash !== undefined && { bypassWorkLeash: Boolean(proposal.bypassWorkLeash) }),
    };
    if (proposal.preferCover) stamped.preferCover = true;
    for (const field of STAMP_FIELDS) {
      if (proposal[field] != null) Reflect.set(stamped, field, proposal[field]);
    }
    if (Array.isArray(proposal.rangedOrigins) && proposal.rangedOrigins.length) {
      const origins: Vec3Like[] = [];
      for (const p of proposal.rangedOrigins) {
        if (isVec3Like(p)) origins.push({ x: p.x, y: p.y, z: p.z });
      }
      stamped.rangedOrigins = origins;
    }
    const resolvedReason = proposal.escalationReason ?? proposal.reason;
    if (resolvedReason != null) stamped.reason = resolvedReason;
    s.reflexProposals.push(stamped);
    if (s.reflexProposals.length > 8) s.reflexProposals.shift();
    return stamped;
  }

  reflexContext(
    id: unknown,
    args: UnknownRecord | null | undefined,
    ctx: ReflexContextInput = {},
  ): StampedReflexProposal | undefined {
    const entries: StampedReflexProposal[] = this.driver.session?.reflexProposals ?? [];
    const gen = ctx.stopGeneration ?? this.driver.stopGeneration;
    const recent = (entry: StampedReflexProposal): boolean =>
      entry.id === id && entry.epoch === (ctx.epoch ?? this.driver.epoch) && entry.stopGeneration === gen;
    const wantedExitKey = ctx.reflexExitKey ?? ctx.reflexIntent?.exitKey;
    if (wantedExitKey != null) {
      const byExitKey = entries.findLast(entry => recent(entry) && (!ctx.reflexHazard || entry.hazard === ctx.reflexHazard) && entry.exitKey === wantedExitKey);
      if (byExitKey) return byExitKey;
      for (const entry of entries.slice().reverse()) {
        if (!recent(entry) || (ctx.reflexHazard && entry.hazard !== ctx.reflexHazard)) continue;
        const alt = entry.alternateExits?.find(e => e.exitKey === wantedExitKey);
        if (alt) return { ...entry, ...alt, stateSig: typeof alt.stateSig === 'number' ? String(alt.stateSig) : (alt.stateSig ?? entry.stateSig), pos: entry.pos };
      }
      return {
        ...(ctx.reflexIntent && typeof ctx.reflexIntent === 'object' ? ctx.reflexIntent : null),
        ...(ctx.reflexHazard && { hazard: ctx.reflexHazard, tier: T.VITAL_ESCAPE }),
        exitKey: wantedExitKey,
      };
    }
    const argTo = point(args?.to) ?? (args && !('awayFrom' in args) ? point(args) : null);
    const argAway = point(args?.awayFrom);
    const common = entries.findLast(entry => {
      if (!recent(entry)) return false;
      if (entry.args === args) return true;
      if (argTo || entry.args?.to) return samePoint(point(entry.args?.to), argTo);
      if (argAway || entry.args?.awayFrom) return samePoint(point(entry.args?.awayFrom), argAway);
      if (args?.entityId != null && entry.args?.entityId != null) return entry.args.entityId === args.entityId;
      return isDeepStrictEqual(entry.args, args);
    });
    if (common) return common;
    const pt = argTo;
    if (ctx.reflexHazard && pt) for (const entry of entries.slice().reverse()) {
      if (!recent(entry) || entry.hazard !== ctx.reflexHazard) continue;
      const alt = entry.alternateExits?.find(e => e.exitKey === key(cell(pt)));
      if (alt) return { ...entry, ...alt, stateSig: typeof alt.stateSig === 'number' ? String(alt.stateSig) : (alt.stateSig ?? entry.stateSig), pos: entry.pos };
    }
    if (ctx.reflexHazard) {
      return {
        ...(ctx.reflexIntent && typeof ctx.reflexIntent === 'object' ? ctx.reflexIntent : null),
        hazard: ctx.reflexHazard,
        tier: T.VITAL_ESCAPE,
      };
    }
    return ctx.reflexIntent && typeof ctx.reflexIntent === 'object' ? ctx.reflexIntent : undefined;
  }

  planDefense(
    s: ReflexSession,
    bot: ReflexBotLike,
    now: number,
    entities: CombatEntitySnapshot[],
    recent: Set<number>,
    threatSample: ThreatSampleOutput,
    cachedTerrain?: TerrainViewLike,
  ): { plan: DefensePlanLike; kit: FullCombatKit; threats: ReadonlyArray<DefenseContactLike> } {
    const pos = bot.entity?.position ?? { x: 0, y: 0, z: 0 }, defs = this.driver.data.entitiesByName;
    const qb = bot.quickBarSlot ?? 0;
    const dim = bot.game?.dimension ?? s.dimension ?? 'overworld';
    const cacheKey = `${this.driver.ledger.seq}|${this.driver.ledger.armorSeq}|${this.driver.ledger.windowGeneration}|${qb}|${dim}`;
    let defCache: DefenseCacheEntry | null = isDefenseCache(s._defenseCache) ? s._defenseCache : null;
    if (!defCache || defCache.key !== cacheKey) {
      const slotItem = (dest: string): ReflexItemStackLike | null => {
        const slot = dest === 'hand' ? handSlot(bot) : equipmentSlots[dest];
        if (slot == null) return null;
        const li = this.driver.ledger.item(slot);
        if (!li) return null;
        const bi = bot.inventory?.slots?.[slot];
        return bi?.name === li.name ? { ...li, ...bi, slot } : { ...li, slot };
      };
      const equipment: DefenseEquipmentSlots = {
        head: slotItem('head'), torso: slotItem('torso'), legs: slotItem('legs'), feet: slotItem('feet'),
        offhand: slotItem('off-hand'), hand: slotItem('hand'),
      };
      const bagItems = this.getItems(bot, 9, 45);
      const armorUpgrade = chooseBetterArmor(bagItems, equipment, { dimension: dim });
      defCache = { key: cacheKey, equipment, bagItems, armorUpgrade, kitStateKey: null, kit: null };
      s._defenseCache = defCache;
    }
    const { equipment, bagItems, armorUpgrade } = defCache;
    const episodeStore: CombatEpisodeStore = isCombatEpisodeStore(s._combatEpisodeStore)
      ? s._combatEpisodeStore
      : (s._combatEpisodeStore = createCombatEpisodeStore(this.driver.autonomy?.unreachableCache));
    const reblockCd = Math.max(0, SHIELD_REBLOCK_COOLDOWN_MS - (now - (s.lastShieldBlockEndAt ?? -Infinity)));
    const itemCd = typeof this.driver.itemCooldownRemainingMs === 'function' ? this.driver.itemCooldownRemainingMs('shield', now) : 0;
    const shieldCooldownMs = Math.max(reblockCd, itemCd);
    const terrain = cachedTerrain ?? this.driver.terrain().cached(), leash = this.driver.activeLeash(bot);
    const kitStateKey = `${s.shieldRaised ? 1 : 0}|${shieldCooldownMs > 0 ? 1 : 0}`;
    let kit = defCache.kitStateKey === kitStateKey ? defCache.kit : null;
    if (!kit) {
      kit = buildFullCombatKit({
        items: bagItems, equipment, foodsByName: this.driver.data.foodsByName,
        shieldRaised: s.shieldRaised, shieldCooldownMs,
      });
      defCache.kit = kit;
      defCache.kitStateKey = kitStateKey;
    }
    const previewFn = s.combat?.preview;
    const rawEncounter: unknown = typeof previewFn === 'function' ? Reflect.apply(previewFn, s.combat, []) : undefined;
    const encounterDecision = isCombatDecision(rawEncounter) ? rawEncounter : undefined;
    const stepEvaluator = isStepEvaluator(this.driver.combatStepEvaluator) ? this.driver.combatStepEvaluator : undefined;
    const hpNow = bot.health ?? 20;
    if (hpNow >= RECOVERED_HP || (!s.combat && threatSample.threats.length === 0)) {
      this.driver.autonomy.recordCombatRecovery?.(false, this.driver.epoch, this.driver.stopGeneration);
    }
    const localSectionRev = threatSample.scope?.localSectionRev ?? this.driver.worldQuery?.localSectionRev?.(pos, 1) ?? 0;
    const retreatBlocked = this.driver.autonomy.isRetreatSuppressed?.(pos, localSectionRev, this.driver.epoch, now) ?? false;
    const plan: DefensePlanLike = evaluateDefenseIntent({
      threatSample, pos, terrain, liveEntities: bot.entities, entitiesByName: defs,
      kit, episodeStore, armorUpgrade, defensiveEditAllowance: this.driver.profile?.defensiveEditAllowance ?? 0,
      stepEvaluator,
      inside: (p: Vec3Like) => this.driver.autonomy.isWithinLeash(p, leash), encounterDecision,
      now, items: bagItems, equipment, recentAttackers: recent, shieldCooldownMs,
      shieldRaisedAt: s.shieldRaisedAt,
      velocity: bot.entity?.velocity, yaw: bot.entity?.yaw, onGround: bot.entity?.onGround,
      inWater: Boolean(bot.entity?.isInWater || terrain.at(pos).isWater), airSupply: threatSample?.airSupply,
      recovering: this.driver.autonomy.combatRecovering(this.driver.epoch, this.driver.stopGeneration),
      retreatBlocked,
      hasCombatLease: Boolean(s.combat),
    });
    const focus = plan.decision.target;
    if (focus?.los) {
      const e = entities.find(ent => ent.id === focus.entity.id);
      if (e) e.hasLineOfSight = true;
    }
    return { plan, kit, threats: plan.decision.snapshot.contacts };
  }

  private applyDefensePlan(
    add: AddCandidateFn,
    s: ReflexSession,
    bot: ReflexBotLike,
    plan: DefensePlanLike,
    { entities, recent, threatSample, idleCheckpoint, foregroundActive, returning, kit }: ApplyDefensePlanContext,
  ): CalmMaintenanceProposal | null {
    const pos = bot.entity?.position ?? { x: 0, y: 0, z: 0 };
    const foregroundCalmGate = (e: CombatEntitySnapshot | null | undefined): boolean => {
      if (!foregroundActive) return true;
      if (!e) return false;
      if (recent.has(e.id)) return true;
      if (e.name === 'creeper' && (e.fusing || distance(e.pos, pos) <= 4.5)) return true;
      const d = distance(e.pos, pos);
      if (e.isRanged || isRangedThreatEntity(e)) {
        return (d <= 12 || threatSample.projectiles.length > 0) && e.hasLineOfSight === true;
      }
      return d <= 4.0 && e.hasLineOfSight === true;
    };
    const idleMaintenance = Boolean(idleCheckpoint) && !foregroundActive && !returning && !this.driver.stopLatch.halted &&
      !s.activeWrite && !threatSample.damageWindow.totalLoss;
    const fuseControlledForEncounter = Boolean(
      !s.combat && this.driver.autoDefend && plan.decision.controlled &&
      (plan.reason === 'creeper_fuse' || plan.decision.emergency?.kind === 'creeper_fuse')
    );
    if (plan.action === 'equip_totem' && plan.slot != null && !bot.currentWindow && !this.driver.prepared) {
      add(T.THREAT_RESPONSE, 'mc.equip', {
        item: 'totem_of_undying', slot: plan.slot, destination: 'off-hand',
      }, { urgent: true, safeOnly: true, reason: plan.reason ?? 'totem_emergency_swap' });
    } else if (plan.action === 'deflect' && plan.entityId != null) {
      add(T.THREAT_RESPONSE, 'mc.attack', {
        entityId: plan.entityId, target: plan.targetName ?? 'fireball', mode: 'melee', radius: 5, maxHits: 1, timeoutMs: 1200,
      }, { urgent: true, safeOnly: true, reason: plan.reason ?? 'deflect_projectile', targetId: plan.entityId });
    } else if (plan.action === 'shield_block' && !fuseControlledForEncounter) {
      add(T.THREAT_RESPONSE, 'mc.use', {
        via: 'held', hand: 'off', gesture: 'hold', holdMs: plan.holdMs ?? 500, aim: plan.aim,
      }, { urgent: true, safeOnly: true, reason: plan.reason ?? undefined, targetId: plan.targetId });
    } else if ((plan.disposition === 'break_contact' || plan.disposition === 'take_cover') && !fuseControlledForEncounter && (plan.retreatTo || plan.awayFrom)) {
      const distantUndergearedTravel = Boolean(
        foregroundActive &&
        plan.reason === 'undergeared' &&
        !plan.decision.emergency &&
        recent.size === 0 &&
        threatSample.damageWindow.totalLoss === 0 &&
        plan.decision.snapshot.contacts.every((c) => c.dist > (c.profile.ranged ? 12 : 6))
      );
      if (!distantUndergearedTravel) {
        add(T.THREAT_RESPONSE, 'mc.move', {
          ...(plan.retreatTo ? { to: plan.retreatTo } : { awayFrom: plan.awayFrom, distance: 8 }),
          route: plan.defensiveEditAllowed ? 'wilderness' : 'safe',
          maxPlace: plan.defensiveEditAllowed ? (this.driver.profile?.defensiveEditAllowance ?? 0) : 0,
          timeoutMs: 6000,
        }, {
          urgent: true, bypassWorkLeash: true, rangedOrigins: plan.rangedOrigins,
          preferCover: Boolean(plan.rangedOrigins?.length || plan.disposition === 'take_cover'), reason: plan.reason ?? undefined, targetId: plan.targetId,
        });
      }
    } else if (plan.disposition === 'equip_shield' && plan.slot != null && !bot.currentWindow && !this.driver.prepared && !s.combat) {
      const args: UnknownRecord = { slot: plan.slot, destination: 'off-hand' };
      if (plan.reason === 'ranged_need_shield' || plan.reason === 'combat_need_shield') {
        const target = entities.find(e => e.id === plan.targetId);
        if (!foregroundActive || !target || foregroundCalmGate(target)) {
          add(T.THREAT_RESPONSE, 'mc.equip', args, { safeOnly: true, urgent: true, targetId: plan.targetId, reason: plan.reason });
        }
      } else if (idleMaintenance || (!foregroundActive && plan.decision.snapshot.contacts.length)) {
        return { id: 'mc.equip', args, extra: { safeOnly: true, urgent: false, reason: plan.reason ?? undefined, ruleId: 'reflex_equip_shield' } };
      }
    }
    if ((plan.disposition === 'fight' || fuseControlledForEncounter) && this.driver.autoDefend && !s.combat) {
      const target = entities.find(e => e.id === plan.targetId) ?? entities.find(e => e.fusing);
      if (target && !isPlayerEntity(target) && !isNonCombatEntity(target) &&
          !(target.name === 'ender_dragon' && (foregroundActive || distance(pos, target.pos) > 6)) &&
          (target.hasLineOfSight === true || recent.has(target.id) || target.fusing) && foregroundCalmGate(target)) {
        const rangedCapable = Boolean(kit.hasRangedWeapon && kit.hasAmmo);
        add(T.COMBAT_DEFENSE, 'mc.attack',
          {
            entityId: target.id, target: target.name, mode: 'auto',
            radius: Math.min(32, Math.max(12, Math.ceil(distance(pos, target.pos) + 4))),
            maxHits: 12, timeoutMs: 8000,
          },
          { targetId: target.id, target: target.name, reason: plan.reason ?? undefined, ...(rangedCapable && { rangedCapable: true }) });
      }
    } else if (plan.disposition === 'equip_armor' && plan.slot != null && idleMaintenance && !s.combat) {
      const dest = plan.equipSlot === 'chest' ? 'torso' : plan.equipSlot;
      const fallbackName: unknown = Reflect.get(plan, 'name');
      const armorItem = plan.itemName ?? (typeof fallbackName === 'string' ? fallbackName : undefined);
      return {
        id: 'mc.equip',
        args: { item: armorItem, slot: plan.slot, destination: dest },
        extra: { safeOnly: true, urgent: false, reason: plan.reason ?? undefined, ruleId: 'reflex_equip_armor' },
      };
    }
    return null;
  }

  resampleReflex(
    intent: { targetId?: number | string | null; [key: string]: unknown } | null | undefined,
    ctx: { epoch?: number; stopGeneration?: number; [key: string]: unknown } = {},
  ): StampedReflexProposal | null {
    const s = this.driver.session, bot = s?.bot as ReflexBotLike | undefined;
    if (!s || s.ended || !s.gate?.done || !bot?.entity?.position || (bot.health ?? 0) <= 0) return null;
    const epoch = ctx.epoch ?? this.driver.epoch;
    const stopGeneration = ctx.stopGeneration ?? this.driver.stopGeneration;
    if (epoch !== this.driver.epoch || stopGeneration !== this.driver.stopGeneration) return null;
    const t = navTerrainOf(this.driver), motion = createLocomotion(this.driver, bot, t), feet = cell(bot.entity.position);
    if (!t.at(feet).loaded || !t.at(motion.eye()).loaded) return null;
    const now = Date.now();
    const geometry = new WorldGeometry(t.cached());
    const defs = this.driver.data.entitiesByName, recent = this.recentAttackers(s, bot, now);
    const entities = this.combatEntities(24, bot, true, geometry, {
      sightFilter: (e: ReflexEntityLike) => e.id === intent?.targetId || (!isPlayerEntity(e) && !isNonCombatEntity(e) && (isHostileEntity(e, defs) || isAggressiveEntity(e, defs) || (e.id != null && recent.has(e.id)))),
    });
    const threatSample = this.computeThreatSample(s, bot, now, { radius: 24, geometry, threatsOverride: entities, checkSight: true });
    const candidates = createObservationMap();
    const add: AddCandidateFn = (tier, id, args, extra = {}) => candidates.set(tier, { id, args, ...extra });
    this.reflexObservation(candidates, s, bot, threatSample);
    const owner = this.activeReflexOwner(s);
    const foregroundActive = Boolean(owner.foregroundActive);
    const { hazard, breath } = this.sampleReflexMotion(motion);
    const isPortalBlock = (b: { name?: string; isPortal?: boolean } | null | undefined) =>
      Boolean(b?.isPortal || b?.name === 'end_portal' || b?.name === 'nether_portal' || b?.name === 'end_gateway');
    const intentionalPortal = Boolean(
      foregroundActive &&
      (hazard === 'portal' || hazard === 'hazard_block') &&
      (isPortalBlock(t.at(feet)) || isPortalBlock(t.at(cell(motion.eye()))) || isPortalBlock(t.at({ x: feet.x, y: feet.y - 1, z: feet.z }))),
    );
    if (hazard && !intentionalPortal) {
      this.proposeVital(candidates, motion, hazard, breath);
      if (!candidates.size) return null;
    } else if (!hazard) {
      const pinnedTarget = intent?.targetId != null ? entities.find(e => e.id === intent.targetId) : null;
      if (intent?.targetId != null && !pinnedTarget) return null;
      const { plan, kit } = this.planDefense(s, bot, now, entities, recent, threatSample);
      this.applyDefensePlan(add, s, bot, plan, { entities, recent, threatSample, foregroundActive, kit });
    }
    const { accepted, proposal } = this.driver.autonomy.evaluate({ obs: candidates, epoch, stopGeneration, sampleAt: now, ...this.activeReflexOwner(s) });
    if (!accepted || !proposal || (proposal.tier !== T.THREAT_RESPONSE && proposal.tier !== T.VITAL_ESCAPE && proposal.tier !== T.COMBAT_DEFENSE)) return null;
    return this.stampReflex(s, proposal, candidates);
  }

  canRunCosmeticGaze(
    s: ReflexSession | null | undefined,
    bot: ReflexBotLike | null | undefined,
    { allowExpressLease = false }: { allowExpressLease?: boolean } = {},
  ): boolean {
    const lease = this.driver._hostArbiter?.lease;
    const pausedLease = this.driver._hostArbiter?.pausedLease;
    const leaseBlocks = Boolean(lease && !(allowExpressLease && lease.action === 'express')) || Boolean(pausedLease);
    return Boolean(
      s && !s.ended && !this.driver.stopLatch?.halted && bot?.entity?.position &&
      !bot.currentWindow && !s.combat && !s.activeWrite && !this.driver.pending.size &&
      !this.driver._activeControlKeys.size && !this.driver._activeHold && !bot.targetDigBlock &&
      !this.driver.prepared && !s.shieldRaised && !bot.entity.isInWater &&
      !leaseBlocks && !this.driver._isForegroundActive?.(),
    );
  }

  cancelSmoothGaze(s: ReflexSession | null = this.driver.session): void {
    if (s) s.gaze = null;
  }

  private stepCosmeticLook(bot: ReflexBotLike, yaw: number, pitch: number): boolean {
    if (!bot?.entity) return false;
    bot.entity.yaw = yaw;
    bot.entity.pitch = pitch;
    if (bot.physicsEnabled !== false && bot.physics && typeof bot.look === 'function') {
      return true;
    }
    if (canWriteClientPacket(bot)) {
      writeClientPacket(bot, 'look', { yaw: (Math.PI - yaw) * 180 / Math.PI, pitch: -pitch * 180 / Math.PI, onGround: !!bot.entity.onGround });
      return true;
    }
    if (typeof bot.look === 'function') {
      Promise.resolve(bot.look(yaw, pitch, true)).catch(() => {});
      return true;
    }
    return false;
  }

  private wouldLookAtEnderman(bot: ReflexBotLike, yaw: number, pitch: number): boolean {
    if (!bot?.entity?.position || !bot.entities) return false;
    const headItem = this.driver.ledger?.item?.(5)?.name ?? bot.inventory?.slots?.[5]?.name;
    if (headItem === 'carved_pumpkin') return false;
    const eyeY = bot.entity.position.y + (bot.entity.eyeHeight ?? 1.62);
    const lx = -Math.sin(yaw) * Math.cos(pitch);
    const ly = Math.sin(pitch);
    const lz = -Math.cos(yaw) * Math.cos(pitch);
    for (const k in bot.entities) {
      const e = bot.entities[k];
      if (!e || e.name !== 'enderman' || !e.position || e.isValid === false) continue;
      const dx = e.position.x - bot.entity.position.x;
      const dy = (e.position.y + (e.eyeHeight ?? 2.55)) - eyeY;
      const dz = e.position.z - bot.entity.position.z;
      const dist = Math.hypot(dx, dy, dz);
      if (dist < 0.2 || dist > 64) continue;
      if ((dx * lx + dy * ly + dz * lz) / dist > 0.985) return true;
    }
    return false;
  }

  startSmoothGaze(
    s: ReflexSession | null | undefined,
    bot: ReflexBotLike,
    { targetId = null, yaw = null, pitch = null, stepImmediately = false, allowExpressLease = false }: StartSmoothGazeOptions = {},
    now = Date.now(),
  ): boolean {
    if (!s || !this.canRunCosmeticGaze(s, bot, { allowExpressLease })) return false;
    let tyaw = yaw, tpitch = pitch;
    if (targetId != null) {
      const ent = bot.entities?.[targetId];
      if (!ent?.position || !bot.entity) return false;
      const pt = vec(ent.position).offset(0, ent.eyeHeight ?? (ent.height ?? 1) * 0.85, 0);
      [tyaw, tpitch] = lookAngles(bot.entity, pt);
    }
    if (typeof tyaw !== 'number' || !Number.isFinite(tyaw) || typeof tpitch !== 'number' || !Number.isFinite(tpitch)) return false;
    if (this.wouldLookAtEnderman(bot, tyaw, tpitch)) return false;
    s.gaze = { targetId, yaw: tyaw, pitch: tpitch, expiresAt: now + COSMETIC_GAZE_TTL_MS, allowExpressLease };
    if (stepImmediately) this.tickSmoothGaze(s, bot, now);
    return true;
  }

  tickSmoothGaze(s: ReflexSession | null | undefined, bot: ReflexBotLike, now = Date.now()): void {
    const gaze = s?.gaze;
    if (!s || !gaze) return;
    if (!s.gate?.done || (bot.health ?? 0) <= 0 || !this.canRunCosmeticGaze(s, bot, { allowExpressLease: Boolean(gaze.allowExpressLease) }) || (typeof gaze.expiresAt === 'number' && now >= gaze.expiresAt)) {
      s.gaze = null;
      return;
    }
    const botEntity = bot.entity;
    if (!botEntity?.position || typeof gaze.yaw !== 'number' || typeof gaze.pitch !== 'number') {
      s.gaze = null;
      return;
    }
    let tyaw: number = gaze.yaw, tpitch: number = gaze.pitch;
    if (gaze.targetId != null) {
      const ent = bot.entities?.[gaze.targetId];
      if (!ent?.position || ent.isValid === false || distance(ent.position, botEntity.position) > 16) {
        s.gaze = null;
        return;
      }
      const pt = vec(ent.position).offset(0, ent.eyeHeight ?? (ent.height ?? 1) * 0.85, 0);
      [tyaw, tpitch] = lookAngles(botEntity, pt);
      gaze.yaw = tyaw; gaze.pitch = tpitch;
    }
    if (this.wouldLookAtEnderman(bot, tyaw, tpitch)) {
      s.gaze = null;
      return;
    }
    const curYaw = botEntity.yaw ?? 0, curPitch = botEntity.pitch ?? 0;
    const dYaw = Math.atan2(Math.sin(tyaw - curYaw), Math.cos(tyaw - curYaw));
    const dPitch = tpitch - curPitch;
    if (Math.abs(dYaw) <= 0.02 && Math.abs(dPitch) <= 0.02) {
      this.stepCosmeticLook(bot, tyaw, tpitch);
      s.gaze = null;
      return;
    }
    const stepYaw = Math.max(-COSMETIC_GAZE_MAX_STEP_RAD, Math.min(COSMETIC_GAZE_MAX_STEP_RAD, dYaw));
    const stepPitch = Math.max(-COSMETIC_GAZE_MAX_STEP_RAD, Math.min(COSMETIC_GAZE_MAX_STEP_RAD, dPitch));
    const nextYaw = Math.atan2(Math.sin(curYaw + stepYaw), Math.cos(curYaw + stepYaw));
    const nextPitch = Math.max(-Math.PI / 2, Math.min(Math.PI / 2, curPitch + stepPitch));
    if (this.wouldLookAtEnderman(bot, nextYaw, nextPitch)) {
      s.gaze = null;
      return;
    }
    this.stepCosmeticLook(bot, nextYaw, nextPitch);
  }

  private checkAmbienceEvents(
    s: ReflexSession,
    bot: ReflexBotLike,
    now: number,
    emit: ReflexEmitFn,
    playerEntries: ReadonlyArray<PlayerDistanceEntry> | null = null,
  ): void {
    const amb = s.ambience;
    if (!amb) return;
    const weather = ((bot.thunderState ?? 0) > 0) ? 'thunder' : (bot.isRaining || (bot.rainState ?? 0) > 0) ? 'rain' : 'clear';
    if (amb.weather === undefined) {
      amb.weather = weather;
    } else if (weather !== amb.weather && now - amb.weatherAt >= 5000) {
      const prev = amb.weather;
      amb.weather = weather;
      amb.weatherAt = now;
      emit('environment', { type: 'weather', weather, prev, text: `weather: ${prev} -> ${weather}` });
    }
    const dayPhase = dayPhaseFromTime(bot.time?.timeOfDay);
    if (dayPhase != null) {
      if (amb.dayPhase === undefined) {
        amb.dayPhase = dayPhase;
      } else if (dayPhase !== amb.dayPhase && now - amb.dayPhaseAt >= 10000) {
        const prev = amb.dayPhase;
        amb.dayPhase = dayPhase;
        amb.dayPhaseAt = now;
        emit('environment', { type: 'dayPhase', dayPhase, prev, timeOfDay: bot.time?.timeOfDay ?? null, text: `dayPhase: ${prev} -> ${dayPhase}` });
      }
    }
    const pos = bot.entity?.position;
    if (pos) {
      const seenNear = new Set<string>();
      const players: ReadonlyArray<PlayerDistanceEntry | ReflexEntityLike | undefined> = playerEntries ?? Object.values(bot.entities ?? {});
      for (const entry of players) {
        const e: ReflexEntityLike | undefined = isPlayerDistanceEntry(entry) ? entry.e : entry;
        const cachedDist = isPlayerDistanceEntry(entry) ? entry.d : undefined;
        if (!e || e === bot.entity || !e.position || e.isValid === false || !isPlayerEntity(e)) continue;
        const name = e.username ?? e.name ?? null;
        const uuid = e.uuid ?? (name ? bot.players?.[name]?.uuid ?? null : null);
        if (!this.driver.ownerRegistry?.isOwner({ name, uuid })) continue;
        const oKey = uuid ?? name?.toLowerCase();
        if (!oKey) continue;
        const dist = cachedDist ?? distance(e.position, pos);
        if (dist <= 12) {
          seenNear.add(oKey);
          const prev = amb.ownersInside.get(oKey);
          if (!prev?.inside) {
            amb.ownersInside.set(oKey, { inside: true, lastOutsideAt: prev?.lastOutsideAt ?? now });
            const awayMs = prev ? now - prev.lastOutsideAt : Infinity;
            if (amb.tickCount > 0 && awayMs >= 90_000 && now - amb.ownerNearAt >= 90_000) {
              amb.ownerNearAt = now;
              emit('environment', { type: 'owner_near', player: name, entityId: e.id, uuid, distance: Number(dist.toFixed(1)), text: `owner_near: ${name ?? oKey}` });
            }
          }
        } else if (dist > 14) {
          const prev = amb.ownersInside.get(oKey);
          if (prev?.inside) amb.ownersInside.set(oKey, { inside: false, lastOutsideAt: now });
        }
      }
      for (const [oKey, state] of amb.ownersInside) {
        if (state.inside && !seenNear.has(oKey)) {
          amb.ownersInside.set(oKey, { inside: false, lastOutsideAt: now });
        }
      }
    }
    amb.tickCount++;
  }

  _tacticalRevision(
    s: ReflexSession,
    bot: ReflexBotLike,
    sectionRev = this.driver.worldQuery.localSectionRev(bot.entity?.position, 1),
  ): string {
    return `${sectionRev}|${this.driver.ledger.revision}|${s.entitySpawnSeq}`;
  }

  _sampleTactical(
    s: ReflexSession,
    bot: ReflexBotLike,
    t: TerrainViewLike,
    now: number,
    threatSample: UnknownRecord | null,
    drops: ReadonlyArray<UnknownRecord>,
    sectionRev?: number,
  ): void {
    const dimension = this.driver.dimension(), revision = this._tacticalRevision(s, bot, sectionRev);
    if (s.tactical.frame && s.tactical.frame.dimension !== dimension) s.tactical = new TacticalContext();
    if (!s.tactical.due(now, revision, ROUTINE_REFLEX_INTERVAL_MS)) return;
    s.tacticalInputs = { threatSample, drops, spawnSeq: s.entitySpawnSeq, dimension };
    s.tactical.sample({
      epoch: this.driver.epoch, dimension, now, entity: bot.entity, terrain: t, world: bot.world,
      query: this.driver.worldQuery, ledger: this.driver.ledger, data: this.driver.data, drops, threatSample, revision,
      lastDeathHint: s.lastDeathHint, home: this.driver.profile.home, ultrawarm: s.ultrawarm === true,
    });
  }

  tacticalFrame(): UnknownRecord | null {
    const s = this.driver.session, bot = s?.bot, input = s?.tacticalInputs;
    if (!s?.gate?.done || s.ended || s.waitingPhysicsAfterRespawn || !bot || bot.health <= 0 ||
        !input || input.dimension !== this.driver.dimension() || input.spawnSeq !== s.entitySpawnSeq) return null;
    if (s.tactical.dirty || s.tactical.revision !== this._tacticalRevision(s, bot))
      this._sampleTactical(s, bot, this.driver.terrain().cached(), Date.now(), input.threatSample, input.drops);
    return s.tactical.read(this.driver.epoch, input.dimension);
  }

  observeReflex(
    s: ReflexSession,
    bot: ReflexBotLike,
    now: number,
    emit: ReflexEmitFn,
    { forceEval = false }: { forceEval?: boolean } = {},
  ): void {
    const botEntity = bot.entity;
    const botPos = botEntity?.position;
    if (!s.gate?.done || !botEntity || !botPos || (bot.health ?? 0) <= 0) return;
    const lastEval = s.lastReflexEvalAt;
    const sinceEval = lastEval == null ? Infinity : (now - lastEval);
    const vitalsChanged = bot.health !== s.lastReflexHealth || bot.food !== s.lastReflexFood || (bot.oxygenLevel ?? null) !== s.lastReflexOxygen;
    const damageBypass = (s.lastDamageEventAt ?? -Infinity) > (lastEval ?? -Infinity);
    const nearMutationBypass = (s.lastNearWorldMutationAt ?? -Infinity) > (lastEval ?? -Infinity);
    const spawnChanged = s.entitySpawnSeq !== s.lastReflexSpawnSeq;
    const sectionRevNow = this.driver.worldQuery?.localSectionRev?.(botPos, 1) ?? this.driver.worldQuery?.sectionRev ?? 0;
    const sectionChanged = sectionRevNow !== s.lastReflexSectionRev;
    const playerGazePending = Boolean(s.gazeCandidate && !s.idleAloneSince && (now - s.gazeCandidate.since) >= 300 &&
      (now - (s.lastGazeAt ?? -Infinity)) >= 2000 && s.gazeCandidate.player?.id !== s._lastProposedGazeId);
    const inWaterNow = Boolean(botEntity.isInWater);
    const waterEntered = inWaterNow && s.lastReflexInWater === false;
    const effectiveIntervalMs = inWaterNow ? WATER_REFLEX_INTERVAL_MS : ROUTINE_REFLEX_INTERVAL_MS;
    const fastHazard = Boolean(
      botEntity.isInLava ||
      botEntity.isOnFire ||
      (bot.oxygenLevel ?? 20) < 20 ||
      (botEntity.velocity?.y ?? 0) < -0.55,
    );
    const defs = this.driver.data.entitiesByName;
    if (!forceEval && !fastHazard && !waterEntered && !vitalsChanged && !damageBypass && !nearMutationBypass &&
        !sectionChanged && !spawnChanged && !playerGazePending &&
        sinceEval >= 0 && sinceEval < effectiveIntervalMs) {
      const amb = s.ambience;
      const weatherNow = ((bot.thunderState ?? 0) > 0) ? 'thunder' : (bot.isRaining || (bot.rainState ?? 0) > 0) ? 'rain' : 'clear';
      const dayPhaseNow = dayPhaseFromTime(bot.time?.timeOfDay);
      let needsFullEval = Boolean(amb && (
        amb.weather === undefined ||
        (weatherNow !== amb.weather && now - amb.weatherAt >= 5000) ||
        (dayPhaseNow != null && (amb.dayPhase === undefined || (dayPhaseNow !== amb.dayPhase && now - amb.dayPhaseAt >= 10000)))
      ));
      let activeInsideCount = 0;
      if (!needsFullEval && amb?.ownersInside?.size) {
        for (const st of amb.ownersInside.values()) {
          if (st.inside) activeInsideCount++;
        }
      }
      let ownerInsideSeen = 0;
      if (!needsFullEval && bot.entities) {
        const attackers = s.attackers;
        for (const k in bot.entities) {
          const e = bot.entities[k];
          if (!e || e === botEntity || !e.position || e.isValid === false) continue;
          const d = distance(e.position, botPos);
          if (isPlayerEntity(e)) {
            if (d <= 15) {
              const name = e.username ?? e.name ?? null;
              const uuid = e.uuid ?? (name ? bot.players?.[name]?.uuid ?? null : null);
              if (this.driver.ownerRegistry?.isOwner({ name, uuid })) {
                const oKey = uuid ?? name?.toLowerCase();
                if (oKey) {
                  const prev = amb?.ownersInside?.get(oKey);
                  if (d <= 12) {
                    if (!prev?.inside) { needsFullEval = true; break; }
                    ownerInsideSeen++;
                  } else if (prev?.inside) {
                    needsFullEval = true; break;
                  }
                }
              }
            }
            continue;
          }
          if (typeof e.id !== 'number' || !Number.isInteger(e.id)) continue;
          const isBlastProj = isDeflectableProjectile(e) || e.name === 'dragon_fireball' || e.name === 'wither_skull' || e.name === 'small_fireball';
          const isAnyProj = isBlastProj || e.name === 'arrow' || e.name === 'spectral_arrow' || e.name === 'trident' || e.name === 'llama_spit';
          const maxScan = isBlastProj ? 64 : isAnyProj ? 24 : e.name === 'area_effect_cloud' ? 10 : Math.max(24, rangedMaxRangeFor(e.name));
          if (d > maxScan) continue;
          const isMovingProj = isAnyProj && (
            isBlastProj ||
            (e.onGround !== true && (
              Math.abs(e.velocity?.x ?? 0) + Math.abs(e.velocity?.y ?? 0) + Math.abs(e.velocity?.z ?? 0)
            ) > 0.05)
          );
          if (isMovingProj || (e.name === 'area_effect_cloud' && d <= 5)) {
            needsFullEval = true; break;
          }
          const att = attackers?.get(e.id);
          const isRecentAttacker = Boolean(att && now - att.at < 15000);
          if (!isNonCombatEntity(e) && (isHostileEntity(e, defs) || isAggressiveEntity(e, defs) || isRecentAttacker)) {
            if (!s._seenHostiles?.has(e.id) || (d <= 8 && !s._seenCloseHostiles?.has(e.id))) {
              needsFullEval = true; break;
            }
            if (isCreeperFusing(e, this.driver.data) && !s._seenFusingCreepers?.has(e.id)) {
              needsFullEval = true; break;
            }
            if (isGhastCharging(e)) {
              needsFullEval = true; break;
            }
          }
        }
      }
      if (!needsFullEval && ownerInsideSeen < activeInsideCount) {
        needsFullEval = true;
      }
      if (!needsFullEval) {
        const tacRev = this._tacticalRevision(s, bot, sectionRevNow);
        if (s.tactical.due(now, tacRev, ROUTINE_REFLEX_INTERVAL_MS)) {
          const t = this.driver.terrain().cached(), feet = cell(botPos);
          const eyeCell = cell(offset(botPos, 0, botEntity.eyeHeight ?? 1.62, 0));
          if (!t.at(feet).loaded || !t.at(eyeCell).loaded) {
            this._sampleTactical(s, bot, t, now, null, [], sectionRevNow);
          } else {
            this._sampleTactical(s, bot, t, now, s.lastThreatSample, this.driver.droppedItems(6), sectionRevNow);
          }
        }
        return;
      }
    }
    const t = navTerrainOf(this.driver).cached(), motion = createLocomotion(this.driver, bot, t), feet = cell(botPos);
    if (!t.at(feet).loaded || !t.at(motion.eye()).loaded) {
      this._sampleTactical(s, bot, t, now, null, []);
      return;
    }
    const recent = this.recentAttackers(s, bot, now);
    const ownerPlayers: PlayerDistanceEntry[] = [];
    const rawWithin24: ReflexEntityLike[] = [];
    const playersWithin12: PlayerDistanceEntry[] = [];
    const dropsWithin6: TrackedDropCandidate[] = [];
    let hasNearbyThreats = false;
    let hasNewCloseHostile = false;
    let hasNewFusingCreeper = false;
    const currentHostiles = new Set<number>();
    const currentCloseHostiles = new Set<number>();
    const currentFusingCreepers = new Set<number>();
    for (const e of Object.values(bot.entities ?? {})) {
      if (!e || e === botEntity || !e.position || e.isValid === false) continue;
      const isPlayer = isPlayerEntity(e);
      const d = distance(e.position, botPos);
      if (isPlayer) {
        if (d <= 15) ownerPlayers.push({ e, d });
        if (d <= 12 && typeof e.id === 'number' && Number.isInteger(e.id)) playersWithin12.push({ e, d });
      }
      if (typeof e.id !== 'number' || !Number.isInteger(e.id)) continue;
      const isBlastProj = isDeflectableProjectile(e) || e.name === 'dragon_fireball' || e.name === 'wither_skull' || e.name === 'small_fireball';
      const isAnyProj = isBlastProj || e.name === 'arrow' || e.name === 'spectral_arrow' || e.name === 'trident' || e.name === 'llama_spit';
      const maxScan = isBlastProj ? 64 : isAnyProj ? 24 : e.name === 'area_effect_cloud' ? 10 : Math.max(24, rangedMaxRangeFor(e.name));
      if (d > maxScan) continue;
      rawWithin24.push(e);
      if (isAnyProj || e.name === 'area_effect_cloud') {
        hasNearbyThreats = true;
        hasNewCloseHostile = true;
      } else if (!isPlayer && !isNonCombatEntity(e) && (isHostileEntity(e, defs) || isAggressiveEntity(e, defs) || recent.has(e.id))) {
        hasNearbyThreats = true;
        currentHostiles.add(e.id);
        if (!s._seenHostiles?.has(e.id)) hasNewCloseHostile = true;
        if (d <= 8) {
          currentCloseHostiles.add(e.id);
          if (!s._seenCloseHostiles?.has(e.id)) hasNewCloseHostile = true;
        }
        if (isCreeperFusing(e, this.driver.data)) {
          currentFusingCreepers.add(e.id);
          if (!s._seenFusingCreepers?.has(e.id)) hasNewFusingCreeper = true;
        }
        if (isGhastCharging(e)) {
          hasNewCloseHostile = true;
        }
      } else if (e.name === 'item' && d <= 6 && !s.excludedDropIds.has(e.id)) {
        const stack = safeDroppedItem(bot, e);
        if (stack?.name) {
          dropsWithin6.push({
            id: e.id, item: stack.name, count: stack.count ?? 1, nbt: stack.nbt ?? null,
            distance: Number(d.toFixed(2)), spawnSeq: s.trackedDrops.get(e.id)?.spawnSeq, pos: xyz(e.position),
          });
        }
      }
    }
    this.checkAmbienceEvents(s, bot, now, emit, ownerPlayers);
    s._seenHostiles = currentHostiles;
    s._seenCloseHostiles = currentCloseHostiles;
    s._seenFusingCreepers = currentFusingCreepers;
    const { hazard, breath } = this.sampleReflexMotion(motion);
    if (!forceEval && !hazard && !waterEntered && !vitalsChanged && !damageBypass && !nearMutationBypass && !sectionChanged &&
        !spawnChanged && !hasNewCloseHostile && !hasNewFusingCreeper && !playerGazePending && sinceEval >= 0 && sinceEval < effectiveIntervalMs) {
      this._sampleTactical(s, bot, t, now, s.lastThreatSample, dropsWithin6, sectionRevNow);
      return;
    }
    s.lastReflexEvalAt = now;
    s.lastReflexInWater = inWaterNow;
    s.lastReflexHealth = bot.health ?? null;
    s.lastReflexFood = bot.food ?? null;
    s.lastReflexOxygen = bot.oxygenLevel ?? null;
    s.lastReflexSpawnSeq = s.entitySpawnSeq;
    s.lastReflexSectionRev = sectionRevNow;

    let cachedGeometry: WorldGeometry | null = null;
    const getGeometry = (): WorldGeometry => cachedGeometry ??= new WorldGeometry(t);
    const sinceLastLos = now - (s.lastLosScanAt ?? -Infinity);
    const damageBypassLos = (s.lastDamageEventAt ?? -Infinity) > (s.lastLosScanAt ?? -Infinity);
    const nearMutation = (s.lastNearWorldMutationAt ?? -Infinity) > (s.lastLosScanAt ?? -Infinity);
    const losDue = hasNearbyThreats && (
      sinceLastLos >= 250 ||
      now < (s.lastLosScanAt ?? -Infinity) ||
      damageBypassLos ||
      hasNewFusingCreeper ||
      (nearMutation && sinceLastLos >= 150)
    );
    let entities: CombatEntitySnapshot[];
    if (losDue) {
      const geometry = getGeometry();
      entities = this.combatEntities(24, bot, true, geometry, {
        rawEntities: rawWithin24,
        sightFilter: (e: ReflexEntityLike) => !isPlayerEntity(e) && !isNonCombatEntity(e) && (isHostileEntity(e, defs) || isAggressiveEntity(e, defs) || (e.id != null && recent.has(e.id))),
      });
      s.lastLosScanAt = now;
      s.cachedLosById.clear();
      for (const ent of entities) {
        if (ent.hasLineOfSight !== undefined) {
          s.cachedLosById.set(ent.id, { visible: ent.hasLineOfSight, reachDistance: ent.reachDistance ?? null, rangedLos: ent.rangedLos });
        }
      }
    } else {
      const pose = geometryPoseOf(this.driver);
      entities = this.combatEntities(24, bot, false, null, { rawEntities: rawWithin24 }).map(ent => {
        const cached = s.cachedLosById.get(ent.id);
        if (cached) {
          return {
            ...ent,
            hasLineOfSight: cached.visible ?? undefined,
            reachDistance: cached.reachDistance ?? undefined,
            rangedLos: cached.rangedLos ?? ent.rangedLos,
            geometry: { ...ent.geometry, visible: cached.visible, reachDistance: cached.reachDistance },
          };
        }
        const liveEnt = bot.entities?.[ent.id];
        if (hasNearbyThreats && liveEnt && !isPlayerEntity(ent) && !isNonCombatEntity(ent) &&
            (isHostileEntity(ent, defs) || ent.aggressive === true || isAggressiveEntity(liveEnt, defs) || recent.has(ent.id)) && distance(ent.pos, botPos) <= 16) {
          const los = getGeometry().entityDistance(pose, liveEnt);
          const rangedLos = isRangedThreatEntity(liveEnt) ? los.visible : undefined;
          s.cachedLosById.set(ent.id, { visible: los.visible, reachDistance: los.distance, rangedLos });
          return {
            ...ent,
            hasLineOfSight: los.visible,
            reachDistance: los.distance,
            ...(rangedLos !== undefined && { rangedLos }),
            geometry: { ...ent.geometry, visible: los.visible, reachDistance: los.distance },
          };
        }
        return ent;
      });
    }
    const threatSample = this.computeThreatSample(s, bot, now, { radius: 24, geometry: cachedGeometry, threatsOverride: entities, rawEntities: rawWithin24, checkSight: false });
    this._sampleTactical(s, bot, t, now, threatSample, dropsWithin6, sectionRevNow);
    const candidates = createObservationMap();
    const add: AddCandidateFn = (tier, id, args, extra = {}) => candidates.set(tier, { id, args, ...extra });
    this.reflexObservation(candidates, s, bot, threatSample);
    const owner = this.activeReflexOwner(s);
    const foregroundActive = Boolean(owner.foregroundActive);
    const returning = !foregroundActive && owner.activeSlotTier !== T.COGNITIVE_TASK && this.returnPending(bot);
    const feetCell = cell(motion.feet);
    const isPortalBlock = (b: { name?: string; isPortal?: boolean } | null | undefined) =>
      Boolean(b?.isPortal || b?.name === 'end_portal' || b?.name === 'nether_portal' || b?.name === 'end_gateway');
    const intentionalPortal = Boolean(
      foregroundActive &&
      (hazard === 'portal' || hazard === 'hazard_block') &&
      (isPortalBlock(t.at(feetCell)) ||
        isPortalBlock(t.at(cell(motion.eye()))) ||
        isPortalBlock(t.at({ x: feetCell.x, y: feetCell.y - 1, z: feetCell.z }))),
    );
    if (hazard && !intentionalPortal) {
      this.cancelSmoothGaze(s);
      this.proposeVital(candidates, motion, hazard, breath);
    }
    if (!candidates.has(T.VITAL_ESCAPE)) {
      const pos = botPos;
      const inWater = Boolean(botEntity.isInWater || motion.waterCell());
      if (inWater) this.cancelSmoothGaze(s);
      const urgentMaintenanceReady = !bot.currentWindow && !this.driver.prepared && !s.combat;
      const { plan, kit, threats } = this.planDefense(s, bot, now, entities, recent, threatSample, t);
      const underThreat =
        plan.decision.impacts.some((imp) => imp.kind !== 'melee' || imp.ms <= 2500 || Boolean(imp.source?.los)) ||
        threats.some(c => c.los || c.fuse?.active || (typeof c.entity.id === 'number' && recent.has(c.entity.id)));
      const hasActiveLease = Boolean(this.driver._hostArbiter?.lease || this.driver._hostArbiter?.revoking || s.fallWater?.lease);
      if (s.shieldRaised && !s.combat && !s.activeWrite && !underThreat && !hasActiveLease) {
        this.driver._releaseActiveHold(s, bot);
      }
      const idleCheckpoint = !this.driver.pending.size && !bot.currentWindow && !bot.targetDigBlock && !this.driver.prepared && !s.shieldRaised;
      const calmMaintenanceProposal = this.applyDefensePlan(add, s, bot, plan, {
        entities, recent, threatSample, idleCheckpoint, foregroundActive, returning, kit,
      });
      const bagItems = this.getItems(bot);
      const hasAlwaysEdibleFood = bagItems.some(i => i?.name === 'golden_apple' || i?.name === 'enchanted_golden_apple');
      const takingUrgentDamage = threatSample.damageWindow.totalLoss > 0 || recent.size > 0 || (bot.food ?? 20) <= 0;
      const eatPolicy = shouldAllowReflexEat({
        inWater,
        food: bot.food,
        health: bot.health,
        underThreat,
        takingUrgentDamage,
        foregroundActive,
        urgentMaintenanceReady,
        idleCheckpoint,
        inCombat: Boolean(s.combat || s.combatPrepActive),
        hasAlwaysEdibleFood,
      });
      const urgentEat = eatPolicy.urgentEat;
      let eatProposed = false;
      if (eatPolicy.canEat && motion.stance()) {
        const namedBagItems = bagItems.filter((i): i is ReflexItemStackLike & { name: string } => typeof i?.name === 'string');
        const chosen = chooseFood(namedBagItems, this.driver.data.foodsByName ?? {}, {
          safeOnly: true,
          preferHealing: (bot.health ?? 20) <= 10 || (bot.food ?? 20) >= 20,
        });
        if (chosen) {
          add(T.BODY_MAINTENANCE, 'mc.use', {
            via: 'held', gesture: 'hold', holdMs: 2100, held: chosen.name,
            prep: [{ op: 'equip', item: chosen.name, destination: 'hand' }],
          }, {
            ruleId: 'reflex_eat',
            item: chosen.name,
            slot: chosen.slot ?? null,
            foodLevel: bot.food,
            urgent: foregroundActive ? urgentEat : (urgentEat || (bot.food ?? 20) <= 6 || (bot.health ?? 20) <= 10),
          });
          eatProposed = true;
        }
      }
      if (!eatProposed && urgentMaintenanceReady && motion.stance() && !candidates.has(T.BODY_MAINTENANCE)) {
        const fx = readEntityStatusEffects(botEntity.effects);
        const hasMilkBucket = isRecord(kit) && (kit.milkSlot != null || Boolean(kit.hasMilkBucket));
        if ((fx.wither || (fx.poison && (bot.health ?? 20) <= 12)) && hasMilkBucket) {
          add(T.BODY_MAINTENANCE, 'mc.use', {
            via: 'held', gesture: 'hold', holdMs: 1800, held: 'milk_bucket',
            prep: [{ op: 'equip', item: 'milk_bucket', destination: 'hand' }],
          }, { ruleId: 'reflex_drink_milk', item: 'milk_bucket', urgent: true });
          eatProposed = true;
        } else if ((botEntity.isOnFire || botEntity.isInLava) && !fx.fire_resistance) {
          const firePot = bagItems.find(i => i?.name === 'potion' && /fire_resistance/i.test(JSON.stringify(i.nbt ?? '')));
          if (firePot) {
            add(T.BODY_MAINTENANCE, 'mc.use', {
              via: 'held', gesture: 'hold', holdMs: 1800, held: 'potion',
              prep: [{ op: 'equip', item: 'potion', slot: firePot.slot, destination: 'hand' }],
            }, { ruleId: 'reflex_drink_potion', item: 'potion', slot: firePot.slot, urgent: true });
            eatProposed = true;
          }
        }
      }
      if (!eatProposed && calmMaintenanceProposal && !candidates.has(T.BODY_MAINTENANCE)) {
        add(T.BODY_MAINTENANCE, calmMaintenanceProposal.id, calmMaintenanceProposal.args, calmMaintenanceProposal.extra);
      }
      const idleReady = idleCheckpoint && !foregroundActive && !returning && !underThreat && !inWater && motion.stance() &&
        !s.activeWrite && !s.combat && !this.driver.stopLatch.halted && !candidates.size &&
        !threatSample.threats.some((th) => Boolean(th.hasLineOfSight) || (typeof th.reachDistance === 'number' && th.reachDistance <= 8)) && !threatSample.damageWindow.totalLoss;
      const self = this;
      if (idleReady) candidates.idleChoices = (function* (): Generator<ReflexProposalLike, void, unknown> {
        const anchors = self.foregroundAnchors(s, now);
        const priority = (drop: TrackedDropCandidate): number => (isHighValueDrop(drop.item) ? 0 : 1);
        dropsWithin6.sort((a, b) => priority(a) - priority(b) || a.distance - b.distance || a.id - b.id);
        for (const drop of dropsWithin6) {
          if (withinPickupBox(pos, drop.pos, botEntity.width, botEntity.height)) continue;
          const attributed = drop.distance <= 3 && anchors.some(anchor =>
            (s.attributedDrops.get(drop.id) === anchor || (anchor.itemNames?.has(drop.item) && distance(drop.pos, anchor.targetPos) <= 2.5)) &&
            distance(pos, anchor.pos ?? anchor.targetPos) <= 3 && distance(drop.pos, anchor.targetPos) <= 3);
          if (!isHighValueDrop(drop.item) && !attributed) continue;
          const dropCapacity = freeStorageFor(self.driver.ledger, { ...drop, name: drop.item }, self.driver.data);
          if (dropCapacity < drop.count) continue;
          const dropSpawnKey = s.entitySpawnKeys.get(drop.id) ?? (drop.spawnSeq != null ? String(drop.spawnSeq) : String(drop.id));
          const dropApproach = dropApproachKey(t, pos, drop.pos);
          yield {
            id: 'mc.move',
            args: { entityId: drop.id, route: 'safe', maxBreak: 0, maxPlace: 0, timeoutMs: 3000 },
            targetId: drop.id,
            dropPos: drop.pos,
            dropSpawnKey, dropApproach: typeof dropApproach === 'string' ? dropApproach : null, dropCapacity,
            item: drop.item,
            radius: attributed ? 3 : 6,
            safeOnly: true,
            ruleId: 'idle_pickup',
          };
        }
        const pose = geometryPoseOf(self.driver);
        playersWithin12.sort((a, b) => a.d - b.d);
        const sincePlayerLos = now - (s.lastPlayerLosScanAt ?? -Infinity);
        const playerNearMutation = (s.lastNearWorldMutationAt ?? -Infinity) > (s.lastPlayerLosScanAt ?? -Infinity);
        const playerLosDue = sincePlayerLos >= 250 || now < (s.lastPlayerLosScanAt ?? -Infinity) || playerNearMutation;
        let player: ReflexEntityLike | null = null;
        let playerRayRan = false;
        for (const cand of playersWithin12) {
          const candEntity = cand.e;
          const candId = candEntity.id;
          if (candId == null) continue;
          let cached = !playerLosDue ? s.cachedLosById.get(candId) : null;
          if (!cached) {
            const los = getGeometry().entityDistance(pose, candEntity);
            cached = { visible: los.visible, reachDistance: los.distance };
            s.cachedLosById.set(candId, cached);
            playerRayRan = true;
          }
          if (!cached.visible) continue;
          player = candEntity;
          break;
        }
        if (playerLosDue || playerRayRan) s.lastPlayerLosScanAt = now;
        const prev = s.gazeCandidate;
        if (!player || !player.position || !self.driver.rawBlock(player.position)) {
          s.gazeCandidate = null;
          s.idleAloneSince ??= now;
          if (now - s.idleAloneSince >= 4000 && now - (s.lastGazeAt ?? -Infinity) >= 4500) {
            const dir = ((s.curiositySeq = (s.curiositySeq ?? 0) + 1) % 2 === 0 ? 1 : -1) * 0.45;
            const yaw = (botEntity.yaw ?? 0) + dir;
            const pitch = Math.max(-0.3, Math.min(0.3, (botEntity.pitch ?? 0) * 0.5 + 0.05));
            yield { id: 'mc.look', args: { yaw, pitch, instant: false }, safeOnly: true, silent: true, ruleId: 'idle_curiosity' };
          }
        } else {
          s.idleAloneSince = null;
          if (!prev || prev.player !== player || now - prev.seen > 1500) {
            s.gazeCandidate = { player, pos: xyz(player.position), since: now, seen: now };
          } else {
            prev.seen = now;
            prev.pos = xyz(player.position);
            const name = player.username ?? player.name;
            const eyePt = vec(player.position).offset(0, player.eyeHeight ?? 1.62, 0);
            const [targetYaw] = lookAngles(botEntity, eyePt);
            const yawDiff = Math.abs(Math.atan2(Math.sin(targetYaw - (botEntity.yaw ?? 0)), Math.cos(targetYaw - (botEntity.yaw ?? 0))));
            if (now - prev.since >= 300 && now - (s.lastGazeAt ?? -Infinity) >= 2000 && typeof name === 'string' &&
                name.trim().length > 0 && name.length <= 32 && yawDiff > (Math.PI / 15))
              yield { id: 'mc.look', args: { entityId: player.id, instant: false }, targetId: player.id, safeOnly: true, silent: true };
          }
        }
      })();
      else {
        s.idleAloneSince = null;
      }
    }
    candidates.foregroundEating = Boolean(
      foregroundActive &&
      (bot.usingHeldItem || this.driver._activeHold) &&
      this.driver._activeHold?.itemName !== 'shield' &&
      !s.shieldRaised,
    );
    candidates.combatPrepActive = Boolean(s.combatPrepActive);
    const { accepted, proposal } = this.driver.autonomy.evaluate({
      obs: candidates, epoch: this.driver.epoch,
      stopGeneration: this.driver.stopGeneration, sampleAt: now, ...owner,
    });
    this.driver._emitReadinessIfChanged();
    if (!accepted || !proposal) return;
    const { tier, id, stopGeneration } = proposal;
    const args = proposal.args ?? {};
    const throttle = String(tier) + ':' + (proposal.hazard ? [proposal.hazard, proposal.exitKey, proposal.stateSig].join(':') :
      proposal.ruleId === 'idle_pickup' ? [proposal.dropSpawnKey, proposal.dropApproach, proposal.dropCapacity].join(':') :
      tier === T.THREAT_RESPONSE ? [id, proposal.reason, proposal.targetId].join(':') :
      tier === T.BODY_MAINTENANCE ? [proposal.ruleId ?? id, proposal.item ?? args.held ?? args.item ?? ''].join(':') :
      args.target ?? args.entityId ?? (tier === T.IDLE_AUTONOMY ? id : ''));
    const tierKey = String(tier);
    const last = s.lastSamples.get(tierKey), debounce = tier <= T.THREAT_RESPONSE ? 600 : tier === T.COMBAT_DEFENSE ? 1000 : (id === 'mc.look' ? 2000 : 5000);
    if (last?.key === throttle && last.gen === stopGeneration && now - last.at < debounce) return;
    s.lastSamples.set(tierKey, { key: throttle, gen: stopGeneration, at: now });
    if (proposal.silent) {
      s.lastGazeAt = now;
      const gazeEntityId = typeof args.entityId === 'number' ? args.entityId : null;
      s._lastProposedGazeId = gazeEntityId;
      if (id === 'mc.look' && this.driver._hostArbiter) {
        const gazeYaw = typeof args.yaw === 'number' ? args.yaw : null;
        const gazePitch = typeof args.pitch === 'number' ? args.pitch : null;
        this.startSmoothGaze(s, bot, { targetId: gazeEntityId, yaw: gazeYaw, pitch: gazePitch }, now);
        return;
      }
    }
    const stamped = this.stampReflex(s, proposal, candidates);
    emit('reflex', { ...stamped, threatSample, survival: tier <= T.COMBAT_DEFENSE ? stamped : null, idle: tier > T.COMBAT_DEFENSE ? stamped : null });
  }
}

// Thin compatibility shim for standalone unit tests calling driverReflexObserverMethods.observeReflex.call(mockHost, ...).
function compatReflexObserver(host: MineflayerDriverHost): DriverReflexObserver {
  const obs = new DriverReflexObserver(host);
  for (const k of ['_tacticalRevision', '_sampleTactical'] as const) {
    const fn: unknown = Reflect.get(host, k);
    if (typeof fn === 'function' && fn !== driverReflexObserverMethods[k]) {
      Reflect.set(obs, k, fn.bind(host));
    }
  }
  return obs;
}

export const driverReflexObserverMethods = {
  observeReflex(this: MineflayerDriverHost, ...args: Parameters<DriverReflexObserver['observeReflex']>) {
    return compatReflexObserver(this).observeReflex(...args);
  },
  _tacticalRevision(this: MineflayerDriverHost, ...args: Parameters<DriverReflexObserver['_tacticalRevision']>) {
    return compatReflexObserver(this)._tacticalRevision(...args);
  },
  _sampleTactical(this: MineflayerDriverHost, ...args: Parameters<DriverReflexObserver['_sampleTactical']>) {
    return compatReflexObserver(this)._sampleTactical(...args);
  },
};
