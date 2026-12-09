import {
  ENTITY_METADATA_1201,
  ENTITY_META_FLAGS_1201,
  getBeeAngerTime,
  getWolfAngerTime,
  isEntityMobAggressiveFlag,
  isGhastCharging,
  readEntityMetadataByKey,
} from '../../contracts/index.js';
import { assertLegalCombatTarget, isHostileEntity, isNonCombatEntity, isPlayerEntity } from '../../policy/entity-policy.js';
import { isHostileDamageEvent } from '../autonomy/threat-preemption-policy.js';
import { computeArmorAndToughness, isRangedThreatEntity, readEntityStatusEffects, sampleHazardClouds, sampleHostileProjectiles } from '../world-query/threat-sample.js';
import type {
  AttackProfile,
  CombatContact,
  CombatEntityLike,
  CombatImpact,
  CombatItemLike,
  CombatKit,
  CombatSnapshot,
  CombatTerrainLike,
  CreeperFuseContact,
  CreeperFuseSignal,
  CreeperFuseState,
  DamageWindowLike,
  EntitiesByNameLike,
  EntityAttributeLike,
  EntityCollectionLike,
  EquipmentEntryLike,
  EquipmentMapLike,
  FuseTrackerLike,
  HazardCloudLike,
  HostileDpsProfile,
  HostileProjectileLike,
  ImpactPressure,
  MetadataLookupLike,
  RecentAttackersLike,
  ReflexThreatAssessment,
  ShieldStateLike,
  SurvivalMargin,
  ThreatSampleLike,
  ThreatScopeLike,
  UnreachableCacheLike,
  UnreachableEntry,
  UnreachableQueryOpts,
  UnreachableRecordOpts,
  Vec3Like,
  WeaponSampleLike,
} from './types.js';

export { assertLegalCombatTarget, isRangedThreatEntity, sampleHostileProjectiles };

export interface EligibleCombatTargetOptions {
  explicit?: boolean;
  defense?: boolean;
  entitiesByName?: EntitiesByNameLike;
  recentAttackers?: RecentAttackersLike;
}

export interface CreeperImminentOptions {
  data?: MetadataLookupLike;
  entitiesByName?: EntitiesByNameLike;
  creeperRange?: number;
  creeperEarlyRange?: number;
}

export interface RankContactsOptions {
  pos?: Vec3Like | null;
  entitiesByName?: EntitiesByNameLike;
  recentAttackers?: RecentAttackersLike;
  canSee?: ((entity: CombatEntityLike, from: Vec3Like | null) => boolean) | null;
  now?: number;
  fuseTracker?: FuseTrackerLike;
  hunted?: ReadonlySet<number | string> | null;
}

export interface CombatSnapshotInput {
  snapshot?: CombatSnapshot | null;
  threatSample?: ThreatSampleLike | null;
  hp?: number | null;
  health?: number | null;
  absorption?: number | null;
  food?: number | null;
  pos?: Vec3Like | null;
  velocity?: Vec3Like | null;
  weapon?: CombatItemLike | WeaponSampleLike | null;
  hunted?: ReadonlySet<number | string> | null;
  equipment?: EquipmentMapLike | Record<string, unknown> | null;
  attributes?: Record<string, unknown> | null;
  armor?: number | null;
  toughness?: number | null;
  offhandItem?: EquipmentEntryLike;
  shield?: ShieldStateLike | null;
  shieldEquipped?: boolean;
  shieldRaised?: boolean;
  hasShield?: boolean;
  usingShield?: boolean;
  blocking?: boolean;
  damageWindow?: DamageWindowLike | null;
  rawThreats?: EntityCollectionLike;
  threats?: EntityCollectionLike;
  entities?: EntityCollectionLike;
  liveEntities?: EntityCollectionLike;
  selfId?: number | string | null;
  now?: number | null;
  sampleAt?: number | null;
  recentAttackers?: RecentAttackersLike;
  entitiesByName?: EntitiesByNameLike;
  canSee?: ((entity: CombatEntityLike, from: Vec3Like | null) => boolean) | null;
  terrain?: CombatTerrainLike | null;
  attackReach?: number | null;
  lowHpThreshold?: number | null;
  localSectionRev?: number | null;
  sectionRev?: number | null;
  terrainRev?: number | null;
  scope?: ThreatScopeLike | null;
  epoch?: number | null;
  fuseTracker?: FuseTrackerLike | null;
  projectiles?: readonly HostileProjectileLike[] | null;
  clouds?: readonly HazardCloudLike[] | null;
  effects?: unknown;
  isOnFire?: boolean;
}

export interface SurvivalMarginInput extends CombatSnapshotInput {
  target?: CombatEntityLike | null;
  kit?: CombatKit | null;
  unreachableCache?: UnreachableCacheLike | null;
  unreachableTargetKeys?: ReadonlySet<string> | readonly string[] | null;
  approachBlocked?: boolean;
  primaryUnreachable?: boolean;
  hasRangedWeapon?: boolean;
  reactionMs?: number;
  revokeMs?: number;
  losBreakBlocks?: number;
  losBreakMs?: number;
  coverTimeMs?: number;
  approachOrLosBreakMs?: number;
  actionPrepMs?: number;
  retreatEtaMs?: number;
  safetyMarginMs?: number;
  takingHits?: boolean;
  escapeAvailable?: boolean | null;
  ownerDefense?: boolean;
}

export interface ReflexThreatInput extends SurvivalMarginInput {
  survivalMargin?: SurvivalMargin | null;
  impacts?: readonly CombatImpact[] | null;
  responseMs?: number;
}

/** Selection permission is separate from the risk score. Explicit engage can hunt a passive mob; defense cannot. */
export function eligibleCombatTarget(
  entity: CombatEntityLike | null | undefined,
  { explicit = false, defense = false, entitiesByName, recentAttackers }: EligibleCombatTargetOptions = {},
): boolean {
  if (!entity || entity.isValid === false || isPlayerEntity(entity) || isNonCombatEntity(entity)) return false;
  if (typeof entity.name !== 'string' && typeof entity.type !== 'string') return false;
  if (explicit && !defense) return true;
  return isHostileEntity(entity, entitiesByName) || isAggressive(entity, entitiesByName) || isInAttackerList(entity, recentAttackers);
}

const HOSTILE_DPS_PROFILES: Readonly<Record<string, HostileDpsProfile>> = Object.freeze({
  zombie: { rawHit: 4.5, rate: 1.0 },
  zombie_villager: { rawHit: 4.5, rate: 1.0 },
  husk: { rawHit: 4.5, rate: 1.0 },
  drowned: { rawHit: 4.5, rate: 1.0 },
  piglin: { rawHit: 5.0, rate: 1.0 },
  zombified_piglin: { rawHit: 5.0, rate: 1.0 },
  spider: { rawHit: 3.0, rate: 1.0 },
  cave_spider: { rawHit: 3.0, rate: 1.0, bypassDps: 0.75 },
  skeleton: { rawHit: 4.0, rate: 0.5, ranged: true },
  stray: { rawHit: 4.0, rate: 0.5, ranged: true },
  pillager: { rawHit: 4.0, rate: 0.5, ranged: true },
  witch: { rawHit: 6.0, rate: 0.4, ranged: true, ignoresArmor: true },
  blaze: { rawHit: 5.0, rate: 0.6, ranged: true },
  ghast: { rawHit: 17.0, rate: 0.35, ranged: true },
  vindicator: { rawHit: 10.0, rate: 1.0, axeBreaker: true },
  hoglin: { rawHit: 9.0, rate: 1.0, knockback: 3.5 },
  zoglin: { rawHit: 9.0, rate: 1.0, knockback: 3.5 },
  piglin_brute: { rawHit: 11.0, rate: 1.0, axeBreaker: true },
  enderman: { rawHit: 7.0, rate: 1.0 },
  wither_skeleton: { rawHit: 8.0, rate: 1.0, bypassDps: 0.8 },
  ravager: { rawHit: 12.0, rate: 0.55, axeBreaker: true, knockback: 3.8 },
  warden: { rawHit: 30.0, rate: 1.0, ranged: true, ignoresArmor: true, sonicBoom: true, sonicHit: 10.0, sonicRate: 0.35 },
  guardian: { rawHit: 6.0, rate: 0.45, ranged: true, ignoresArmor: true },
  elder_guardian: { rawHit: 8.0, rate: 0.45, ranged: true, ignoresArmor: true },
  evoker: { rawHit: 6.0, rate: 0.5, ranged: true, ignoresArmor: true },
  shulker: { rawHit: 4.0, rate: 0.45, ranged: true },
  vex: { rawHit: 9.0, rate: 0.9 },
  wither: { rawHit: 12.0, rate: 0.6, ranged: true, bypassDps: 1.0 },
  ender_dragon: { rawHit: 12.0, rate: 0.5, ranged: true, ignoresArmor: true },
  iron_golem: { rawHit: 15.0, rate: 0.8, knockback: 3.5 },
  silverfish: { rawHit: 1.5, rate: 1.0 },
  endermite: { rawHit: 1.5, rate: 1.0 },
  slime: { rawHit: 4.0, rate: 1.0 },
  magma_cube: { rawHit: 4.5, rate: 1.0 },
  phantom: { rawHit: 6.0, rate: 0.5 },
});
const DEFAULT_HOSTILE_PROFILE: Readonly<HostileDpsProfile> = Object.freeze({ rawHit: 4.5, rate: 1.0 });

export function normalizeList(items: EntityCollectionLike): CombatEntityLike[] {
  if (!items) return [];
  const raw: unknown[] = Array.isArray(items)
    ? [...items]
    : items instanceof Map
      ? [...items.values()]
      : typeof items === 'object'
        ? Object.values(items)
        : [];
  return raw.filter((e): e is CombatEntityLike => Boolean(e && typeof e === 'object'));
}

export function entityPos(entity: CombatEntityLike | null | undefined): Vec3Like | null {
  const p = entity?.pos ?? entity?.position ?? null;
  if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y) || !Number.isFinite(p.z)) return null;
  return p;
}

export function dist3d(a: Vec3Like | null | undefined, b: Vec3Like | null | undefined): number {
  if (!a || !b) return Infinity;
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

export function isRecentAttacker(
  entity: CombatEntityLike | null | undefined,
  recentAttackers: RecentAttackersLike,
  now: number | null = null,
): boolean {
  if (!entity) return false;
  if (typeof entity.lastDamageAt === 'number' && Number.isFinite(entity.lastDamageAt) &&
      (now == null || (now >= entity.lastDamageAt && now - entity.lastDamageAt <= 4000))) {
    return true;
  }
  return isInAttackerList(entity, recentAttackers);
}

function isInAttackerList(entity: CombatEntityLike, recentAttackers: RecentAttackersLike): boolean {
  if (!recentAttackers) return false;
  const id = entity.id ?? entity.uuid ?? null;
  if (recentAttackers instanceof Set) {
    return (id != null && recentAttackers.has(id)) || (entity.uuid != null && recentAttackers.has(entity.uuid));
  }
  if (recentAttackers instanceof Map) {
    return (id != null && recentAttackers.has(id)) || (entity.uuid != null && recentAttackers.has(entity.uuid));
  }
  if (Array.isArray(recentAttackers)) {
    return recentAttackers.some((entry) => entry === id || entry === entity.uuid || entry === entity);
  }
  if (typeof recentAttackers === 'object') {
    return (id != null && Object.hasOwn(recentAttackers, String(id))) ||
      (entity.uuid != null && Object.hasOwn(recentAttackers, String(entity.uuid)));
  }
  return false;
}

export const COMBAT_TICK_MS = 50;
export const CREEPER_CANCEL_RANGE = 7;
const CREEPER_FUSE_TICKS = 30;
const LATE_FUSE_TICKS = 18;
const FUSE_MEMORY_MS = 3000;

function metadata(entity: CombatEntityLike, data: MetadataLookupLike, name: string, index: number): unknown {
  return readEntityMetadataByKey(entity, name, index, data);
}

export function isAggressiveEntity(entity: CombatEntityLike | null | undefined, data?: MetadataLookupLike): boolean {
  if (!entity) return false;
  return entity.aggressive === true ||
    isGhastCharging(entity, data) ||
    (entity.name === 'enderman' && (
      metadata(entity, data, 'creepy', ENTITY_METADATA_1201.enderman.creepy) === true ||
      metadata(entity, data, 'stared_at', ENTITY_METADATA_1201.enderman.stared_at) === true
    )) ||
    getWolfAngerTime(entity) > 0 ||
    getBeeAngerTime(entity) > 0 ||
    ((entity.name === 'piglin' || entity.name === 'zombified_piglin') && isEntityMobAggressiveFlag(entity, data));
}

function isAggressive(entity: CombatEntityLike, data?: MetadataLookupLike): boolean {
  return isAggressiveEntity(entity, data);
}

function creeperSignal(entity: CombatEntityLike | null | undefined, data?: MetadataLookupLike): CreeperFuseSignal | null {
  if (!entity || (entity.name ?? entity.kind) !== 'creeper') return null;
  const ignited = entity.ignited === true || entity.is_ignited === true || metadata(entity, data, 'is_ignited', ENTITY_METADATA_1201.creeper.is_ignited) === true;
  const powered = entity.powered === true || entity.is_powered === true || metadata(entity, data, 'is_powered', ENTITY_METADATA_1201.creeper.is_powered) === true;
  const rawDir = entity.swell_dir ?? metadata(entity, data, 'swell_dir', ENTITY_METADATA_1201.creeper.swell_dir) ?? entity.creeperState;
  const direction = typeof rawDir === 'number' ? rawDir : null;
  const swells = direction == null
    ? Boolean(entity.fusing ?? entity.fuseActive ?? entity.swelling ?? ((entity.fuseProgress ?? entity.fuse ?? 0) > 0))
    : direction > 0;
  return { active: ignited || swells, ignited, powered, radius: powered ? 12 : 6 };
}

export function isCreeperFusing(entity: CombatEntityLike | null | undefined, data: MetadataLookupLike = null): boolean {
  return creeperSignal(entity, data)?.active === true;
}

function resolveOriginVec(
  origin: Vec3Like | { position?: Vec3Like | null; feet?: Vec3Like | null } | null | undefined,
): Vec3Like | null {
  if (!origin) return null;
  if ('x' in origin && typeof origin.x === 'number') return origin;
  if ('position' in origin && origin.position) return origin.position;
  if ('feet' in origin && origin.feet) return origin.feet;
  return null;
}

export function isCreeperImminent(
  entity: CombatEntityLike | null | undefined,
  distOrOrigin?: number | Vec3Like | { position?: Vec3Like | null; feet?: Vec3Like | null } | null,
  rangeOrOpts?: number | CreeperImminentOptions | null,
): boolean {
  const opts = typeof rangeOrOpts === 'object' && rangeOrOpts !== null ? rangeOrOpts : null;
  const signal = creeperSignal(entity, opts?.data ?? opts?.entitiesByName);
  if (!signal?.active) return false;
  const d = typeof distOrOrigin === 'number'
    ? distOrOrigin
    : dist3d(entityPos(entity), resolveOriginVec(distOrOrigin));
  const radius = firstFinite(
    opts?.creeperRange,
    opts?.creeperEarlyRange,
    typeof rangeOrOpts === 'number' ? rangeOrOpts : null,
    signal.radius,
  )!;
  return distOrOrigin == null || d <= radius;
}

/** Packet metadata gives direction, not fuse progress. Integrate observed swell/decay in server tick units. */
export class CreeperFuseTracker implements FuseTrackerLike {
  #observations = new Map<string | null, { active: boolean; ticks: number; at: number }>();

  observe(entity: CombatEntityLike | null | undefined, now: number, data?: MetadataLookupLike): CreeperFuseState | null {
    if (!entity) return null;
    const signal = creeperSignal(entity, data);
    if (!signal) return null;
    const key = targetKeyOf(entity);
    const observed = this.#observations.get(key);
    const previous = observed && now - observed.at <= FUSE_MEMORY_MS ? observed : null;
    const elapsed = previous && now >= previous.at ? (now - previous.at) / COMBAT_TICK_MS : 0;
    const inferred = previous
      ? Math.max(previous.ticks + (previous.active ? elapsed : -elapsed),
          signal.active && !previous.active ? Math.min(LATE_FUSE_TICKS, elapsed - 1) : 0)
      : signal.active ? LATE_FUSE_TICKS : 0;
    const ticks = Math.min(CREEPER_FUSE_TICKS, Math.max(0,
      entity.fuseTicks ?? inferred));
    if (!previous || now >= previous.at) this.#observations.set(key, { active: signal.active, ticks, at: now });
    return { ...signal, ticks, remainingMs: signal.active ? (CREEPER_FUSE_TICKS - ticks) * COMBAT_TICK_MS : Infinity };
  }

  prune(now: number): void {
    for (const [key, { at }] of this.#observations) {
      if (now - at > FUSE_MEMORY_MS) this.#observations.delete(key);
    }
  }
}

export function rangedMaxRangeFor(name: string | null | undefined): number {
  switch (name) {
    case 'ghast': return 96;
    case 'ender_dragon': return 64;
    case 'blaze':
    case 'wither': return 48;
    case 'pillager':
    case 'drowned': return 24;
    case 'warden': return 20;
    case 'witch': return 10;
    default: return 16;
  }
}

export function hasRangedLineOfSight(
  entity: CombatEntityLike | null | undefined,
  dist: number,
  canSee?: ((entity: CombatEntityLike, pos: Vec3Like | null) => boolean) | null,
  pos: Vec3Like | null = null,
): boolean {
  if (!entity) return false;
  const isRanged = isRangedThreatEntity(entity);
  if (!isRanged) return false;
  const maxR = Math.max(24, rangedMaxRangeFor(entity.name));
  if (dist > maxR) return false;
  // Warden sonic boom penetrates solid blocks within 20 blocks.
  if (entity.name === 'warden' && dist <= 20) return true;
  if (typeof canSee === 'function') return Boolean(canSee(entity, pos));
  if (entity.rangedLos !== undefined) return Boolean(entity.rangedLos);
  if (entity.hasLineOfSight !== undefined) return Boolean(entity.hasLineOfSight);
  if (entity.lineOfSight !== undefined) return Boolean(entity.lineOfSight);
  if (entity.los !== undefined) return Boolean(entity.los);
  if (entity.geometry?.visible !== undefined && entity.geometry.visible !== null) return Boolean(entity.geometry.visible);
  return false;
}
function firstFinite(...values: unknown[]): number | null {
  for (const v of values) {
    if (typeof v === 'number' && Number.isFinite(v)) return v;
  }
  return null;
}

function cellKeyOf(pos: Vec3Like | null | undefined): string | null {
  if (!pos || !Number.isFinite(pos.x) || !Number.isFinite(pos.y) || !Number.isFinite(pos.z)) return null;
  return `${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`;
}

export function targetKeyOf(entity: CombatEntityLike | string | null | undefined): string | null {
  if (!entity) return null;
  if (typeof entity === 'string') return entity;
  if (typeof entity.spawnKey === 'string' && entity.spawnKey.length > 0) return entity.spawnKey;
  if (entity.uuid != null) return `${entity.id ?? ''}:${entity.uuid}`;
  if (entity.id != null) return `${entity.id}:${entity.name ?? 'entity'}`;
  const cell = cellKeyOf(entityPos(entity));
  if (typeof entity.name === 'string') return `${entity.name}:${cell ?? 'pos'}`;
  return cell;
}

// Match the live WorldGeometry eye-to-AABB measurement for observations without a ray sample.
export function eyeToHitboxDistance(
  eyePt: Vec3Like | null | undefined,
  entity: CombatEntityLike | null | undefined,
  feet: Vec3Like | null | undefined = entityPos(entity),
): number {
  if (!eyePt || !feet || !entity) return Infinity;
  const half = (entity.width ?? 0.6) / 2, height = entity.height ?? 1.8;
  const gap = (v: number, lo: number, hi: number) => Math.max(0, lo - v, v - hi);
  return Math.hypot(gap(eyePt.x, feet.x - half, feet.x + half), gap(eyePt.y, feet.y, feet.y + height),
    gap(eyePt.z, feet.z - half, feet.z + half));
}

export function targetReachDistance(
  entity: CombatEntityLike | null | undefined,
  pos: Vec3Like | null | undefined,
  ePos: Vec3Like | null | undefined = entityPos(entity),
  eyeHeight = 1.62,
): number {
  return firstFinite(entity?.reachDistance, entity?.geometry?.reachDistance,
    pos && ePos ? eyeToHitboxDistance({ x: pos.x, y: pos.y + eyeHeight, z: pos.z }, entity, ePos) : null) ?? Infinity;
}

export function targetCenterDistance(
  entity: CombatEntityLike | null | undefined,
  pos: Vec3Like | null | undefined,
  ePos: Vec3Like | null | undefined = entityPos(entity),
): number {
  return firstFinite(
    ePos && pos ? dist3d(pos, ePos) : null,
    entity?.geometry?.centerDistance,
    entity?.geometry?.distance,
    entity?.distance,
    entity?.dist,
    entity?.reachDistance
  ) ?? Infinity;
}

/**
 * Bounded stance/terrain/target-cell versioned negative cache for unreachable attack targets.
 * Invalidates immediately when target moves/descends, defender moves stance, terrain rev changes, or TTL expires.
 */
export class UnreachableTargetCache implements UnreachableCacheLike {
  maxEntries: number;
  ttlMs: number;
  _entries: Map<string, UnreachableEntry>;

  constructor({ maxEntries = 64, ttlMs = 5000 }: { maxEntries?: number; ttlMs?: number } = {}) {
    this.maxEntries = maxEntries;
    this.ttlMs = ttlMs;
    this._entries = new Map();
  }

  get size(): number {
    return this._entries.size;
  }

  clear(): void {
    this._entries.clear();
  }

  invalidate(target: CombatEntityLike | string | null | undefined): boolean {
    const key = targetKeyOf(target);
    if (!key) return false;
    return this._entries.delete(key);
  }

  record({
    target,
    targetPos = null,
    defenderPos = null,
    localSectionRev = null,
    sectionRev = 0,
    epoch = 0,
    reason = 'unreachable',
    now = Date.now(),
  }: UnreachableRecordOpts = {}): boolean {
    const key = targetKeyOf(target);
    if (!key) return false;
    const tPos = targetPos ?? (typeof target === 'string' ? null : entityPos(target));
    const entry: UnreachableEntry = {
      key,
      defenderStanceCell: cellKeyOf(defenderPos),
      targetCell: cellKeyOf(tPos),
      sectionRev: firstFinite(localSectionRev, sectionRev, 0) ?? 0,
      epoch: epoch ?? 0,
      reason: reason ?? 'unreachable',
      recordedAt: Number.isFinite(now) ? now : Date.now(),
    };
    this._entries.delete(key);
    this._entries.set(key, entry);
    while (this._entries.size > this.maxEntries) {
      const oldestKey = this._entries.keys().next().value;
      if (oldestKey !== undefined) this._entries.delete(oldestKey);
    }
    return true;
  }

  getEntry({
    target,
    targetPos = null,
    defenderPos = null,
    localSectionRev = null,
    sectionRev = 0,
    epoch = 0,
    attackReach = 3.0,
    now = Date.now(),
  }: UnreachableQueryOpts = {}): UnreachableEntry | null {
    const key = targetKeyOf(target);
    if (!key) return null;
    const entry = this._entries.get(key);
    if (!entry) return null;

    if (Number.isFinite(now) && now - entry.recordedAt > this.ttlMs) {
      this._entries.delete(key);
      return null;
    }
    if ((epoch ?? 0) !== entry.epoch) {
      this._entries.delete(key);
      return null;
    }
    const rev = firstFinite(localSectionRev, sectionRev, 0) ?? 0;
    if (rev !== entry.sectionRev) {
      this._entries.delete(key);
      return null;
    }
    const dCell = cellKeyOf(defenderPos);
    if (entry.defenderStanceCell && dCell && dCell !== entry.defenderStanceCell) {
      this._entries.delete(key);
      return null;
    }
    const targetObj = typeof target === 'string' ? null : target;
    const tPos = targetPos ?? entityPos(targetObj);
    const tCell = cellKeyOf(tPos);
    if (entry.targetCell && tCell && tCell !== entry.targetCell) {
      this._entries.delete(key);
      return null;
    }
    const reachDist = targetReachDistance(targetObj, defenderPos, tPos);
    const dy = tPos && defenderPos ? tPos.y - defenderPos.y : 0;
    const losOk = targetObj?.hasLineOfSight !== false && targetObj?.los !== false && targetObj?.geometry?.visible !== false;
    if (Number.isFinite(reachDist) && reachDist <= attackReach && Math.abs(dy) <= 1.25 && losOk) {
      this._entries.delete(key);
      return null;
    }
    return entry;
  }

  isUnreachable(opts: UnreachableQueryOpts = {}): boolean {
    return Boolean(this.getEntry(opts));
  }
}

const DIVE = 'phantom';
const CLIMBERS = new Set(['spider', 'cave_spider']);
const JUMPERS = new Set(['slime', 'magma_cube']);

function attackProfile(entity: CombatEntityLike, data?: MetadataLookupLike): AttackProfile {
  const name = entity.name ?? '';
  const ranged = isRangedThreatEntity(entity);
  const base = HOSTILE_DPS_PROFILES[name] ?? DEFAULT_HOSTILE_PROFILE;
  const rawSize = JUMPERS.has(name) ? metadata(entity, data, 'size', ENTITY_METADATA_1201.slime.size) : null;
  const hit = JUMPERS.has(name) ? (typeof rawSize === 'number' ? rawSize : Math.round((entity.width ?? 0.52) / 0.52)) : null;
  const rawHit = hit != null ? hit + (name === 'magma_cube' ? 2 : 0)
    : name === 'drowned' && ranged ? 8 : base.rawHit;
  const rangedRange = rangedMaxRangeFor(name);
  const unblockable = name === 'witch' || name === 'warden' || name === 'guardian' ||
    name === 'elder_guardian' || name === 'evoker' || name === 'ender_dragon' ||
    Number(entity.pierceLevel ?? 0) > 0;
  return {
    ...base, rawHit, ranged,
    reach: hit != null ? 0.6 * hit : name === 'enderman' ? 2.45 : CLIMBERS.has(name) ? Math.sqrt(4.6)
      : Math.hypot((entity.width ?? 0.6) * 2, Math.sqrt(0.6)),
    closingSpeed: name === DIVE ? 8 : CLIMBERS.has(name) || name === 'enderman' ? 4.5 : 3.1,
    rangedRange,
    unblockable,
    axeBreaker: Boolean(base.axeBreaker),
    knockback: base.knockback ?? 0.8,
  };
}

// Snapshot contacts carry the same geometry/ranking into survival, footwork and arbitration.
function rankContacts(
  threats: EntityCollectionLike,
  { pos = null, entitiesByName, recentAttackers, canSee = null, now = 0, fuseTracker = new CreeperFuseTracker(), hunted }: RankContactsOptions,
): CombatContact[] {
  return normalizeList(threats).filter(e => eligibleCombatTarget(e, { defense: true, entitiesByName, recentAttackers }) ||
    (e.id != null && hunted?.has(e.id) && eligibleCombatTarget(e, { explicit: true, entitiesByName })) ||
    (e.isValid !== false && !isPlayerEntity(e) && !isNonCombatEntity(e) && isRecentAttacker(e, recentAttackers, now)))
    .map((entity): CombatContact => {
      const point = entityPos(entity);
      const dist = targetCenterDistance(entity, pos);
      const rawLos = entity.hasLineOfSight ?? entity.geometry?.visible ?? entity.los;
      const losKnown = rawLos != null;
      const los = losKnown ? Boolean(rawLos) : false;
      const profile = attackProfile(entity, entitiesByName);
      const fuse = fuseTracker.observe(entity, now, entitiesByName);
      const threatLos = canSee ? canSee(entity, pos) : los;
      const losConfirmed = losKnown ? los : Boolean(canSee && threatLos);
      const rangedLos = profile.ranged && hasRangedLineOfSight(entity, dist, canSee, pos);
      const livingFlags = metadata(entity, entitiesByName, 'living_entity_flags', ENTITY_METADATA_1201.living.living_entity_flags);
      const drawing = entity.drawing === true || entity.chargingCrossbow === true ||
        isGhastCharging(entity, entitiesByName) ||
        (typeof livingFlags === 'number' && (livingFlags & ENTITY_META_FLAGS_1201.LIVING_USING_ITEM) !== 0) ||
        ((entity.name === 'pillager' || entity.name === 'piglin') &&
          metadata(
            entity,
            entitiesByName,
            'is_charging_crossbow',
            entity.name === 'piglin' ? ENTITY_METADATA_1201.piglin.is_charging_crossbow : ENTITY_METADATA_1201.pillager.is_charging_crossbow,
          ) === true);
      const drinking = entity.name === 'witch' && (entity.drinking === true || metadata(entity, entitiesByName, 'using_item', ENTITY_METADATA_1201.witch.using_item) === true);
      const reach = targetReachDistance(entity, pos);
      const diving = entity.name === DIVE && (entity.diving === true || ((entity.velocity?.y ?? 0) < -0.08 && reach < 5));
      const tier = fuse?.active && dist < fuse.radius ? 4 : rangedLos ? 3 :
        isRecentAttacker(entity, recentAttackers, now) ? 2 : 1;
      return { entity, pos: point, dist, reach, los, losKnown, losConfirmed, threatLos, rangedLos, profile, fuse, drawing, drinking, diving, tier,
        huntOnly: entity.id != null && hunted?.has(entity.id) === true };
    }).sort((a, b) => b.tier - a.tier || a.dist - b.dist);
}

export function rankThreats(threats: EntityCollectionLike, opts: RankContactsOptions = {}): CombatEntityLike[] {
  return rankContacts(threats, { now: 0, fuseTracker: new CreeperFuseTracker(), ...opts }).map(c => c.entity);
}

export function buildCombatSnapshot(input: CombatSnapshotInput = {}): CombatSnapshot {
  if (input.snapshot) return input.snapshot;
  const ctx = normalizeThreatContext(input);
  const { liveEntities } = input;
  const threats = normalizeList(ctx.rawThreats);
  const liveList = normalizeList(liveEntities);
  const liveById = new Map<number | string | null | undefined, CombatEntityLike>(liveList.map(e => [e.id, e]));
  if (liveList.length && ctx.pos) {
    const seen = new Set<number | string | null | undefined>();
    for (const t of threats) seen.add(t.id);
    for (const live of liveList) {
      if (live.id === input.selfId) continue;
      const pos = entityPos(live);
      const maxScan = Math.max(24, rangedMaxRangeFor(live.name));
      if (seen.has(live.id) || !pos || dist3d(pos, ctx.pos) > maxScan || !isAggressive(live, ctx.entitiesByName)) continue;
      const h = live.height ?? 1.8;
      const visible = input.terrain?.clearRay
        ? (input.terrain.clearRay(eye(ctx.pos), eye(pos, h * 0.8)) ||
            (h > 2.0 && input.terrain.clearRay(eye(ctx.pos), eye(pos, h * 0.5))))
        : undefined;
      threats.push({ ...live, hasLineOfSight: visible });
    }
  }
  const observed = liveList.length ? threats.map(t => {
    const live = liveById.get(t.id);
    return live ? { ...live, ...t, metadata: live.metadata ?? t.metadata, velocity: live.velocity ?? t.velocity } : t;
  }) : threats;
  const fuseTracker = input.fuseTracker ?? new CreeperFuseTracker();
  const contacts = rankContacts(observed, { ...ctx, fuseTracker });
  fuseTracker.prune(ctx.now);
  const bodies = liveList.filter(e => e.id !== input.selfId && !e.isSelf && e.isValid !== false &&
    (isPlayerEntity(e) || (typeof e.height === 'number' && Number.isFinite(e.height)) && !isNonCombatEntity(e)));
  const clouds = input.clouds ?? ctx.ts?.clouds ?? (liveList.length && ctx.pos ? sampleHazardClouds(liveList, ctx.pos) : []);
  const effects = readEntityStatusEffects(input.effects ?? ctx.ts?.effects);
  return {
    ...ctx,
    contacts,
    bodies,
    projectiles: input.projectiles ?? ctx.ts?.projectiles ?? [],
    clouds,
    effects,
    ...(input.isOnFire !== undefined ? { isOnFire: input.isOnFire } : {}),
  };
}

export function canCancelFuse(
  contact: CreeperFuseContact | (CombatContact & { pos: Vec3Like; fuse: CreeperFuseState }),
  feet: Vec3Like,
  terrain?: CombatTerrainLike | null,
): boolean {
  return !contact.fuse.ignited && (dist3d(feet, contact.pos) > CREEPER_CANCEL_RANGE ||
    Boolean(terrain?.clearRay && !terrain.clearRay(eye(feet), eye(contact.pos, 1.45))));
}

export const eye = (p: Vec3Like, height = 1.62): Vec3Like => ({ x: p.x, y: p.y + height, z: p.z });

export function creeperBlastDamage(
  contact: CreeperFuseContact | (CombatContact & { pos: Vec3Like; fuse: CreeperFuseState }),
  feet: Vec3Like,
  terrain?: CombatTerrainLike | null,
): number {
  const distanceFactor = Math.max(0, 1 - dist3d(feet, contact.pos) / contact.fuse.radius);
  if (!distanceFactor) return 0;
  // Three body samples distinguish full cover from an exposed head/body behind a low block.
  const visible = terrain?.clearRay
    ? [0.2, 0.9, 1.62].filter(h => terrain.clearRay!(eye(contact.pos, 0.85), eye(feet, h))).length / 3
    : 1;
  const exposure = distanceFactor * visible;
  return exposure > 0 ? Math.floor((exposure * exposure + exposure) * 3.5 * contact.fuse.radius + 1) : 0;
}

export function projectileImpact(
  projectile: HostileProjectileLike,
  feet: Vec3Like | null | undefined,
  terrain?: CombatTerrainLike | null,
  from: Vec3Like | null | undefined = feet,
  travelMs = 0,
  velocityAtFeet: Vec3Like | null | undefined = null,
): { ms: number; pos: Vec3Like } | null {
  const { pos, velocity } = projectile;
  if (!pos || !feet || !from) return null;
  const splash = projectile.name === 'fireball' ? 3.2
    : projectile.name === 'dragon_fireball' ? 3.5
    : projectile.name === 'wither_skull' ? 2.5
    : projectile.name === 'potion' ? 2.5
    : 0;
  const gravity = /^(.*fireball|wither_skull|shulker_bullet)$/.test(projectile.name) ? 0 :
    0.05;
  if (projectile.name === 'shulker_bullet') {
    const dist = dist3d(pos, feet);
    if (dist <= 12) {
      const speed = velocity ? Math.max(0.2, Math.hypot(velocity.x, velocity.y, velocity.z)) : 0.2;
      const ms = projectile.etaMs ?? Math.round((dist / speed) * COMBAT_TICK_MS);
      if (ms <= 2000) return { ms, pos };
    }
    return null;
  }
  if (!velocity) {
    const ms = projectile.etaMs ?? dist3d(pos, feet) / 0.9 * COMBAT_TICK_MS;
    const maxHorizon = splash > 0 ? 1500 : 500;
    return ms <= maxHorizon && (!terrain?.clearRay || terrain.clearRay(pos, eye(feet))) ? { ms, pos } : null;
  }
  const maxTicks = splash > 0 ? 40 : 20;
  let previous = pos;
  for (let tick = 1; tick <= maxTicks; tick++) {
    const next = {
      x: previous.x + velocity.x * 0.99 ** (tick - 1),
      y: previous.y + velocity.y * 0.99 ** (tick - 1) - gravity * (tick - 1),
      z: previous.z + velocity.z * 0.99 ** (tick - 1),
    };
    const f = travelMs ? Math.min(1, tick * COMBAT_TICK_MS / travelMs) : 1;
    const offset = (axis: 'x' | 'y' | 'z') => {
      const delta = feet[axis] - from[axis];
      if (!velocityAtFeet || f === 1 || axis === 'y') return delta * f;
      // Ground input accelerates from the current velocity; a two-tick reversal
      // cannot be treated as instant movement along the chosen direction.
      const drag = 0.546, desired = delta * COMBAT_TICK_MS / travelMs;
      return delta * f + ((velocityAtFeet[axis] ?? 0) - drag * desired) * (1 - drag ** tick) / (1 - drag);
    };
    const body = eye({ x: from.x + offset('x'), y: from.y + offset('y'), z: from.z + offset('z') }, 0.9);
    const dx = next.x - previous.x, dy = next.y - previous.y, dz = next.z - previous.z;
    const lengthSq = dx * dx + dy * dy + dz * dz;
    const u = lengthSq ? Math.max(0, Math.min(1, ((body.x - previous.x) * dx +
      (body.y - previous.y) * dy + (body.z - previous.z) * dz) / lengthSq)) : 0;
    const closest = { x: previous.x + dx * u, y: previous.y + dy * u, z: previous.z + dz * u };
    const collision = Boolean(terrain?.clearRay && !terrain.clearRay(previous, next));
    if (collision && (!splash || !terrain?.clearRay?.(previous, body))) break;
    const horizontal = Math.hypot(body.x - closest.x, body.z - closest.z);
    if (horizontal <= (collision ? splash : Math.max(0.5, splash)) && Math.abs(body.y - closest.y) <= (splash || 1.05)) {
      return { ms: (tick - 1 + u) * COMBAT_TICK_MS, pos: previous };
    }
    if (collision) break;
    previous = next;
  }
  return null;
}

/** Conditional impacts, not DPS: a cancelled fuse never produces a damage event. */
export function imminentImpacts(snapshot: CombatSnapshot, terrain?: CombatTerrainLike | null): CombatImpact[] {
  const { pos, contacts, projectiles, clouds = [], armor, toughness, now, effects = {} } = snapshot;
  if (!pos) return [];
  const resLvl = effects.resistance ? effects.resistance.amplifier + 1 : 0;
  const resMult = Math.max(0.2, 1 - 0.2 * resLvl);
  const impacts: CombatImpact[] = [];
  const computeDamage = (raw: number, piercing: boolean) => {
    const baseDmg = piercing ? raw : applyArmorDamageReduction(raw, armor, toughness);
    return baseDmg * resMult;
  };
  for (const contact of contacts) {
    const { entity, fuse, profile, dist, diving } = contact;
    if (!contact.pos || contact.huntOnly) continue;
    const contactWithPos = { ...contact, pos: contact.pos };
    if (fuse) {
      const fuseContact: CreeperFuseContact = { ...contactWithPos, fuse };
      if (fuse.active && !canCancelFuse(fuseContact, pos, terrain)) {
        const damage = computeDamage(creeperBlastDamage(fuseContact, pos, terrain), false);
        impacts.push({ kind: 'creeper_fuse', ms: fuse.remainingMs, damage, source: fuseContact, blockable: true });
      }
    } else if (profile.sonicBoom && dist <= 15) {
      const damage = computeDamage(profile.sonicHit ?? 10, true);
      if (damage > 0) impacts.push({ kind: 'sonic_boom', ms: 900, damage, source: contactWithPos, blockable: false });
    } else if ((!profile.ranged || dist <= profile.reach) && contact.threatLos && (entity.name !== DIVE || diving)) {
      const gapMs = Math.max(0, dist - profile.reach) * 1000 / profile.closingSpeed;
      const cooldownMs = Math.max(0, (entity.nextAttackAt ?? now) - now);
      const damage = computeDamage(profile.rawHit, false);
      if (damage > 0) {
        impacts.push({ kind: 'melee', ms: Math.max(gapMs, cooldownMs), damage, source: contactWithPos, blockable: !profile.unblockable });
      }
    }
  }
  for (const p of projectiles) {
    const hit = projectileImpact(p, pos, terrain);
    if (hit) {
      const rawDmg = p.name === 'fireball' ? 17
        : p.name === 'dragon_fireball' || p.name === 'wither_skull' ? 12
        : p.name === 'trident' ? 8
        : p.name === 'potion' ? 6
        : p.name === 'shulker_bullet' ? 4
        : 5;
      const isPiercing = p.name === 'potion' || p.name === 'dragon_fireball';
      const damage = computeDamage(rawDmg, isPiercing);
      if (damage > 0) {
        impacts.push({
          kind: 'projectile',
          ms: hit.ms,
          damage,
          source: { entity: { id: p.shooterId }, pos: hit.pos, projectile: p },
          blockable: p.blockable !== false,
        });
      }
    }
  }
  for (const cloud of clouds) {
    if (cloud?.inside) {
      const damage = computeDamage(6, true);
      if (damage > 0) {
        impacts.push({
          kind: 'hazard_cloud',
          ms: 250,
          damage,
          source: { entity: { id: cloud.id }, pos: cloud.pos, cloud },
          blockable: false,
        });
      }
    }
  }
  return impacts.sort((a, b) => a.ms - b.ms);
}

export const COMBAT_PRESSURE_MS = 1750;

/** Near-term burst and sustained pressure are alternatives, not additive estimates of the same hits. */
export function assessImpactPressure(
  snapshot: CombatSnapshot,
  impacts: readonly CombatImpact[] = imminentImpacts(snapshot),
  horizonMs = COMBAT_PRESSURE_MS,
  shieldAvailable = snapshot.shieldEquipped,
): ImpactPressure {
  const nearby = impacts.filter(i => i.ms <= horizonMs && i.damage > 0);
  const hp = snapshot.hp + snapshot.absorption;
  let burstDamage = 0;
  let lethalImpact: CombatImpact | null = null;
  const sources = new Set<unknown>();
  for (const i of nearby) {
    burstDamage += i.damage;
    if (burstDamage >= hp && !lethalImpact) lethalImpact = i;
    const proj = i.kind === 'projectile' ? i.source.projectile : null;
    sources.add(i.source.entity.id ?? proj ?? i.source.entity);
  }
  const shieldWarmReady = Boolean(snapshot.shieldEquipped && shieldAvailable);
  const primaryOrigin = nearby[0]?.source?.pos ?? null;
  let unblockedBurstDamage = 0;
  let shieldBrokenByAxe = false;
  for (const i of nearby) {
    const canBlockSameArc = Boolean(
      shieldWarmReady &&
      !shieldBrokenByAxe &&
      i.blockable &&
      i.ms >= (snapshot.shieldRaised ? 0 : 250) &&
      primaryOrigin && snapshot.pos && i.source.pos &&
      ((i.source.pos.x - snapshot.pos.x) * (primaryOrigin.x - snapshot.pos.x) +
        (i.source.pos.z - snapshot.pos.z) * (primaryOrigin.z - snapshot.pos.z)) > 0,
    );
    if (!canBlockSameArc) unblockedBurstDamage += i.damage;
    if (canBlockSameArc && i.kind === 'melee' && i.source.profile?.axeBreaker) {
      shieldBrokenByAxe = true;
    }
  }
  const ranged = snapshot.contacts.filter(c => !c.huntOnly && c.rangedLos && c.dist <= c.profile.rangedRange);
  const melee = snapshot.contacts.filter(c => !c.huntOnly && !c.fuse && !c.profile.ranged && c.threatLos &&
    c.dist <= c.profile.reach + c.profile.closingSpeed * horizonMs / 1000);
  for (const c of [...ranged, ...melee]) sources.add(c.entity.id ?? c.entity);
  const sustainedDamage = estimateConservativeDpsUpperBound({ snapshot }) * horizonMs / 1000;
  return { nearby, burstDamage, sustainedDamage, lethalImpact, ranged, melee,
    sourceCount: sources.size,
    outmatched: (shieldWarmReady ? unblockedBurstDamage : burstDamage) >= hp || (sources.size >= 3 && sustainedDamage >= hp) || (sources.size >= 2 && sustainedDamage >= hp * 1.65) };
}

/**
 * Vanilla 1.20.1 armor + toughness damage reduction for hypothetical incoming attacks.
 */
export function applyArmorDamageReduction(rawDamage: number, armor = 0, toughness = 0): number {
  if (!Number.isFinite(rawDamage) || rawDamage <= 0) return 0;
  const a = Math.max(0, Number.isFinite(armor) ? armor : 0);
  const t = Math.max(0, Number.isFinite(toughness) ? toughness : 0);
  const defensePoints = Math.min(20, Math.max(a / 5, a - rawDamage / (2 + t / 4)));
  return rawDamage * (1 - defensePoints / 25);
}

function readEquipmentField(equipment: EquipmentMapLike | Record<string, unknown> | null | undefined, key: 'head' | 'torso' | 'legs' | 'feet' | 'offhand'): EquipmentEntryLike {
  if (!equipment || typeof equipment !== 'object') return undefined;
  const val = (equipment as Record<string, unknown>)[key];
  if (typeof val === 'string') return val;
  return val !== null && typeof val === 'object' ? (val as CombatItemLike) : undefined;
}

function readOffhandName(offhand: EquipmentEntryLike): string | null {
  if (typeof offhand === 'string') return offhand;
  return offhand?.name ?? null;
}

function normalizeThreatContext(input: CombatSnapshotInput = {}) {
  const ts = input?.threatSample && typeof input.threatSample === 'object' ? input.threatSample : null;
  const hp = Math.max(0, firstFinite(input?.hp, input?.health, ts?.hp, ts?.health, 20)!);
  const absorption = Math.max(0, firstFinite(input?.absorption, ts?.absorption, 0)!);
  const food = firstFinite(input?.food, ts?.food, 20)!;
  const pos = input?.pos ?? ts?.pos ?? ts?.pose?.feet ?? null;
  const equipment = input?.equipment ?? ts?.equipment ?? null;
  const attributes = input?.attributes ?? ts?.attributes ?? null;
  let armor = firstFinite(input?.armor, ts?.armor);
  let toughness = firstFinite(input?.toughness, ts?.toughness);
  if (armor == null || toughness == null) {
    const eqForArmor = equipment
      ? {
          head: readEquipmentField(equipment, 'head'),
          torso: readEquipmentField(equipment, 'torso'),
          legs: readEquipmentField(equipment, 'legs'),
          feet: readEquipmentField(equipment, 'feet'),
        }
      : {};
    const computed = computeArmorAndToughness(eqForArmor, attributes);
    armor ??= computed.armor;
    toughness ??= computed.toughness;
  }
  const offhand = input?.offhandItem ?? readEquipmentField(equipment, 'offhand') ?? null;
  const shieldEquipped = Boolean(
    input?.shieldEquipped ?? input?.shield?.equipped ?? input?.hasShield ?? ts?.shield?.equipped ?? (readOffhandName(offhand) === 'shield')
  );
  const shieldRaised = Boolean(
    input?.shield?.raised ?? input?.shieldRaised ?? input?.usingShield ?? input?.blocking ?? ts?.shield?.raised
  );
  const damageWindow: DamageWindowLike = input?.damageWindow ?? ts?.damageWindow ?? { windowMs: 10_000, totalLoss: 0, lastDamageAt: null, events: [] };
  const rawThreats: EntityCollectionLike = input?.rawThreats ?? input?.threats ?? ts?.threats ?? input?.entities ?? [];
  const now = firstFinite(input?.now, input?.sampleAt, ts?.sampleAt, damageWindow?.lastDamageAt, 0)!;
  const recentAttackers = input?.recentAttackers ?? ts?.recentAttackers ?? null;
  const entitiesByName = input?.entitiesByName;
  const attackReach = firstFinite(input?.attackReach, 3.0)!;
  const lowHpThreshold = firstFinite(input?.lowHpThreshold, 8)!;
  const sectionRev = firstFinite(
    input?.localSectionRev,
    ts?.localSectionRev,
    input?.scope?.localSectionRev,
    ts?.scope?.localSectionRev,
    input?.sectionRev,
    input?.terrainRev,
    input?.scope?.sectionRev,
    ts?.scope?.sectionRev,
    0
  )!;
  const epoch = input?.epoch ?? input?.scope?.epoch ?? ts?.scope?.epoch ?? 0;
  const terrain = input.terrain;

  return {
    hp,
    absorption,
    food,
    pos,
    velocity: input.velocity ?? null,
    weapon: input.weapon ?? ts?.weapon,
    hunted: input.hunted,
    armor: Math.max(0, armor),
    toughness: Math.max(0, toughness),
    shieldEquipped,
    shieldRaised,
    damageWindow,
    rawThreats,
    now,
    recentAttackers,
    entitiesByName,
    canSee: input.canSee ?? (terrain?.clearRay
      ? (entity: CombatEntityLike, from: Vec3Like | null) => {
        const at = entityPos(entity);
        if (!from || !at) return false;
        const h = entity.height ?? 1.8;
        return Boolean(
          terrain.clearRay!(eye(at, h * 0.8), eye(from)) ||
          (h > 2.0 && terrain.clearRay!(eye(at, h * 0.5), eye(from))),
        );
      } : null),
    attackReach,
    lowHpThreshold,
    sectionRev,
    epoch,
    ts,
  };
}

/**
 * Computes net post-armor HP + absorption buffer (never inflated by armor multipliers so
 * post-armor observed damageWindow deltas are never double-reduced).
 */
export function estimateEffectiveHp(input: CombatSnapshotInput = {}): number {
  const ctx = normalizeThreatContext(input);
  return Number((ctx.hp + ctx.absorption).toFixed(4));
}

function estimateObservedNetDps(damageWindow: DamageWindowLike | null | undefined, now: number): number {
  if (!damageWindow || typeof damageWindow !== 'object') return 0;
  const rawEvents = Array.isArray(damageWindow.events) ? damageWindow.events : [];
  const events = rawEvents.filter((e) => !e?.cause || isHostileDamageEvent(e));
  const totalLoss = rawEvents.length > 0
    ? events.reduce((sum, e) => sum + (Number.isFinite(e?.amount) && e.amount > 0 ? e.amount : 0), 0)
    : (typeof damageWindow.hostileLoss === 'number' && Number.isFinite(damageWindow.hostileLoss)
      ? Math.max(0, damageWindow.hostileLoss)
      : (typeof damageWindow.totalLoss === 'number' && Number.isFinite(damageWindow.totalLoss)
        ? Math.max(0, damageWindow.totalLoss) : 0));
  const windowMs = typeof damageWindow.windowMs === 'number' && Number.isFinite(damageWindow.windowMs) && damageWindow.windowMs > 0
    ? damageWindow.windowMs
    : 10_000;
  const lastFiniteEventAt = [...events].reverse().find((e) => Number.isFinite(e?.at))?.at ?? null;
  const refNow = Number.isFinite(now) && now > 0
    ? now
    : firstFinite(damageWindow.lastHostileDamageAt, damageWindow.lastDamageAt, lastFiniteEventAt, 0)!;

  if (events.length > 0) {
    const recentCutoff = refNow - Math.min(windowMs, 4000);
    const recentEvents = events.filter(
      (e) => Number.isFinite(e?.amount) && e.amount > 0 && Number.isFinite(e?.at) && e.at >= recentCutoff && e.at <= refNow + 50
    );
    if (recentEvents.length > 0) {
      const recentLoss = recentEvents.reduce((sum, e) => sum + e.amount, 0);
      const earliest = recentEvents[0].at;
      const minSpanMs = recentEvents.length === 1 ? 2500 : 1000;
      const spanMs = Math.max(minSpanMs, Math.min(4000, refNow - earliest));
      return recentLoss / (spanMs / 1000);
    }
    const validEvents = events.filter((e) => Number.isFinite(e?.amount) && e.amount > 0);
    if (validEvents.length > 0) {
      const sumLoss = validEvents.reduce((sum, e) => sum + e.amount, 0);
      const earliestDatedAt = validEvents.find((e) => Number.isFinite(e?.at))?.at ?? null;
      const rawSpan = earliestDatedAt != null && Number.isFinite(earliestDatedAt) && Number.isFinite(refNow) ? refNow - earliestDatedAt : windowMs;
      const minSpanMs = validEvents.length === 1 ? 2500 : 1000;
      const spanMs = Number.isFinite(rawSpan) ? Math.max(minSpanMs, Math.min(windowMs, rawSpan)) : Math.max(minSpanMs, windowMs);
      return sumLoss / (spanMs / 1000);
    }
  }

  if (totalLoss <= 0) return 0;
  const lastDamageAt = damageWindow.lastHostileDamageAt ?? damageWindow.lastDamageAt;
  if (typeof lastDamageAt === 'number' && Number.isFinite(lastDamageAt) && refNow >= lastDamageAt) {
    const age = refNow - lastDamageAt;
    if (age <= 4000) {
      const minSpanMs = totalLoss <= 5 ? 2500 : 1000;
      return totalLoss / (Math.max(minSpanMs, age + 1000) / 1000);
    }
  }
  return totalLoss / Math.max(1, windowMs / 1000);
}

/**
 * Estimates a conservative post-armor DPS upper bound combining:
 * 1) Observed post-armor net damageWindow burst DPS (NEVER reduced by armor again!)
 * 2) Hypothetical incoming hostile attack DPS reduced by armor/toughness/shield per threat type,
 *    pack size, distance/elevation, and ranged line-of-sight.
 */
export function estimateConservativeDpsUpperBound(input: CombatSnapshotInput = {}): number {
  const ctx = buildCombatSnapshot(input);
  const observed = estimateObservedNetDps(ctx.damageWindow, ctx.now);
  let hypothetical = 0;
  let meleeCount = 0;
  for (const contact of ctx.contacts) {
    if (contact.fuse || contact.huntOnly) continue;
    const { dist, reach, pos, profile, rangedLos } = contact;
    const dy = pos && ctx.pos ? pos.y - ctx.pos.y : 0;
    const close = reach <= 3 || dist <= 3.2;
    const nearby = dist <= 5.5 || (dy >= 1.5 && dist <= 6.5);
    const circlingDragon = contact.entity.name === 'ender_dragon' && (dist > 14 || dy > 8);
    const meleeExposure = contact.threatLos
      ? (close ? 1 : nearby ? 0.75 : dist <= 10 ? 0.35 : dist <= 16 ? 0.1 : 0)
      : (close || nearby ? 0.15 : 0);
    const exposure = profile.sonicBoom && dist <= 15
      ? 1
      : circlingDragon
        ? 0.15
        : profile.ranged
          ? (rangedLos ? (dist <= profile.rangedRange ? (dist <= 16 ? 1 : 0.75) : 0.35) : (dist <= 6 ? 0.15 : 0))
          : meleeExposure;
    if (!profile.ranged && contact.threatLos && (close || nearby)) meleeCount++;
    const hitRaw = profile.sonicBoom && dist > profile.reach ? (profile.sonicHit ?? 10) : profile.rawHit;
    const hitRate = profile.sonicBoom && dist > profile.reach ? (profile.sonicRate ?? 0.35) : profile.rate;
    const hit = profile.ignoresArmor ? hitRaw : applyArmorDamageReduction(hitRaw, ctx.armor, ctx.toughness);
    const shieldFactor = !ctx.shieldRaised || profile.unblockable ? 1
      : profile.ranged && rangedLos ? (ctx.contacts.length === 1 ? 0.25 : 0.5)
      : ctx.contacts.length === 1 ? 0.5 : meleeCount <= 2 ? 0.75 : 1;
    hypothetical += (hit * hitRate + (profile.bypassDps ?? 0)) * exposure * shieldFactor;
  }
  const effects = ctx.effects ?? {};
  if (effects.poison) hypothetical += 0.8 * (effects.poison.amplifier + 1);
  if (effects.wither) hypothetical += 1.0 * (effects.wither.amplifier + 1);
  if (effects.levitation) hypothetical += 1.5;
  if (effects.resistance) hypothetical *= Math.max(0.2, 1 - 0.2 * (effects.resistance.amplifier + 1));
  return Number(Math.max(observed, hypothetical).toFixed(4));
}

function resolveUnreachableSet(input: SurvivalMarginInput, ranked: readonly CombatEntityLike[], ctx: CombatSnapshot): Set<string> {
  const keys = new Set<string>();
  if (input?.unreachableTargetKeys instanceof Set) {
    for (const k of input.unreachableTargetKeys) keys.add(k);
  } else if (Array.isArray(input?.unreachableTargetKeys)) {
    for (const k of input.unreachableTargetKeys) keys.add(k);
  }
  const cache = input?.unreachableCache ?? null;
  if (cache && typeof cache.isUnreachable === 'function') {
    for (const threat of ranked) {
      const k = targetKeyOf(threat);
      if (!k) continue;
      if (cache.isUnreachable({
        target: threat,
        targetPos: entityPos(threat),
        defenderPos: ctx.pos,
        sectionRev: input.localSectionRev ?? input.sectionRev ?? ctx.sectionRev,
        epoch: input.epoch ?? ctx.epoch,
        attackReach: ctx.attackReach,
        now: ctx.now,
      })) {
        keys.add(k);
      }
    }
  }
  return keys;
}

/**
 * Shared survival budget for combat tactics, reflex eligibility and respawn readiness.
 */
export function assessSurvivalMargin(obsOrSample: SurvivalMarginInput = {}): SurvivalMargin {
  const ctx = buildCombatSnapshot(obsOrSample);
  const ranked = ctx.contacts.filter(c => !c.huntOnly).map(c => c.entity);
  const unreachableKeys = resolveUnreachableSet(obsOrSample, ranked, ctx);

  const effectiveHp = estimateEffectiveHp(ctx);
  const conservativeDpsUpperBound = estimateConservativeDpsUpperBound({ snapshot: ctx });
  const survivalTimeMs = Number.isFinite(conservativeDpsUpperBound) && conservativeDpsUpperBound > 0
    ? (effectiveHp / conservativeDpsUpperBound) * 1000
    : Infinity;

  const closestThreat = ranked[0] ?? null;
  const closestThreatPos = entityPos(closestThreat);
  const closestThreatDist = closestThreat ? targetCenterDistance(closestThreat, ctx.pos, closestThreatPos) : Infinity;

  let nearbyHostileCount = 0;
  let elevatedThreatCount = 0;
  let rangedLosCount = 0;
  let closestRangedDist = Infinity;
  for (const threat of ranked) {
    const ePos = entityPos(threat);
    const d = targetCenterDistance(threat, ctx.pos, ePos);
    const dy = ePos && ctx.pos ? ePos.y - ctx.pos.y : 0;
    const circlingDragon = threat?.name === 'ender_dragon' && (d > 14 || dy > 8);
    if (d <= 10 && !circlingDragon) nearbyHostileCount++;
    if (dy >= 1.8 && d <= 8 && !circlingDragon) elevatedThreatCount++;
    if (!circlingDragon && hasRangedLineOfSight(threat, d, ctx.canSee, ctx.pos) && d <= Math.max(24, rangedMaxRangeFor(threat?.name))) {
      rangedLosCount++;
      if (d < closestRangedDist) closestRangedDist = d;
    }
  }

  const primaryTarget = (obsOrSample?.target && obsOrSample.target.isValid !== false ? obsOrSample.target : null) ?? closestThreat;
  const primaryPos = entityPos(primaryTarget);
  const primaryDy = primaryPos && ctx.pos ? primaryPos.y - ctx.pos.y : 0;
  const primaryReachDist = primaryTarget ? targetReachDistance(primaryTarget, ctx.pos, primaryPos) : Infinity;
  const primaryKey = targetKeyOf(primaryTarget);
  const closestKey = targetKeyOf(closestThreat);
  const primaryCachedUnreachable = Boolean(
    (primaryKey && unreachableKeys.has(primaryKey)) ||
    (closestKey && unreachableKeys.has(closestKey))
  );
  const primaryLedgeUnreachable = Boolean(primaryTarget && primaryDy >= 1.8 && (primaryReachDist > ctx.attackReach || obsOrSample?.approachBlocked === true || primaryCachedUnreachable || primaryTarget?.stanceReachable !== true));
  const primaryUnreachable = Boolean(
    obsOrSample?.primaryUnreachable === true ||
    primaryCachedUnreachable ||
    obsOrSample?.approachBlocked === true ||
    primaryTarget?.stanceReachable === false ||
    primaryLedgeUnreachable
  );

  const unarmored = ctx.armor <= 4;
  const armorFactor = Number(Math.min(1, ctx.armor / 15).toFixed(4));
  const heldWeaponName = obsOrSample?.weapon?.name ?? ctx.ts?.weapon?.name ?? null;
  const hasRangedWeapon = Boolean(
    obsOrSample?.hasRangedWeapon === true || (obsOrSample?.kit?.hasRangedWeapon && obsOrSample.kit.hasAmmo) ||
    heldWeaponName === 'bow' ||
    heldWeaponName === 'crossbow'
  );
  const reactionMs = firstFinite(obsOrSample?.reactionMs, 150)!;
  const revokeMs = firstFinite(obsOrSample?.revokeMs, 100)!;
  const clearanceBlocks = Number.isFinite(closestThreatDist) ? Math.max(2, 4.5 - Math.min(3, closestThreatDist)) : 3;
  const speedPenalty = ctx.food <= 6 ? 260 : 180;
  const ledgePenaltyMs = (elevatedThreatCount > 0 || primaryLedgeUnreachable) ? 350 : 0;
  const packPenaltyMs = (nearbyHostileCount >= 3 || rangedLosCount >= 2) ? 250 : 0;
  const shieldBonusMs = ctx.shieldEquipped ? (ctx.shieldRaised ? 350 : 200) : 0;
  const losBreakBlocks = firstFinite(
    obsOrSample?.losBreakBlocks,
    rangedLosCount > 0 ? 4 + Math.min(4, rangedLosCount - 1) + (unarmored && rangedLosCount >= 2 ? 1 : 0) : 0
  )!;
  const rangedShieldScale = ctx.shieldEquipped ? 0.65 : 1;
  const losBreakMs = rangedLosCount > 0
    ? firstFinite(obsOrSample?.losBreakMs, obsOrSample?.coverTimeMs, losBreakBlocks * speedPenalty * rangedShieldScale)!
    : 0;
  const approachOrLosBreakMs = firstFinite(
    obsOrSample?.approachOrLosBreakMs,
    rangedLosCount > 0
      ? Math.max(
          losBreakMs,
          Number.isFinite(closestRangedDist)
            ? (hasRangedWeapon
                ? Math.min(900, Math.max(0, closestRangedDist - ctx.attackReach) * 120)
                : Math.min(2500, Math.max(0, closestRangedDist - ctx.attackReach) * (rangedLosCount >= 3 ? 250 : 190) * rangedShieldScale))
            : 0
        )
      : (Number.isFinite(closestThreatDist) && closestThreatDist > ctx.attackReach
          ? Math.min(900, (closestThreatDist - ctx.attackReach) * speedPenalty)
          : 0)
  )!;
  const hasMeleeWeapon = Boolean(obsOrSample?.kit?.hasWeapon || (heldWeaponName && /(sword|axe|trident)$/.test(heldWeaponName)));
  const actionPrepMs = firstFinite(
    obsOrSample?.actionPrepMs,
    reactionMs + revokeMs + (unarmored && !hasMeleeWeapon ? 150 : 50) + (elevatedThreatCount > 0 ? 150 : 0)
  )!;
  const exposureBudgetMs = approachOrLosBreakMs + actionPrepMs;
  const baseRetreatEtaMs = Math.max(400, clearanceBlocks * speedPenalty + ledgePenaltyMs + packPenaltyMs - shieldBonusMs);
  const retreatEtaMs = firstFinite(
    obsOrSample?.retreatEtaMs,
    rangedLosCount > 0 ? Math.max(baseRetreatEtaMs, losBreakMs + packPenaltyMs) : baseRetreatEtaMs
  )!;
  const safetyMarginMs = firstFinite(obsOrSample?.safetyMarginMs, ctx.shieldRaised ? 250 : ctx.shieldEquipped ? 350 : 450)!;
  const escapeBudgetMs = reactionMs + revokeMs + retreatEtaMs + safetyMarginMs;

  const recentDmgWindowMs = 6000;
  const lastDamageAt = ctx.damageWindow?.lastDamageAt;
  const hasRecentDamage = Boolean(
    (ctx.damageWindow?.totalLoss ?? 0) > 0 ||
    (typeof lastDamageAt === 'number' && Number.isFinite(lastDamageAt) && ctx.now - lastDamageAt <= recentDmgWindowMs) ||
    ranked.some(t => isRecentAttacker(t, ctx.recentAttackers, ctx.now))
  );
  const imminentPack = nearbyHostileCount >= 2 && Number.isFinite(closestThreatDist) && closestThreatDist <= 5.5;
  const takingHitsOrImminent = hasRecentDamage || imminentPack || obsOrSample?.takingHits === true;

  const criticalLowHp = ctx.hp <= ctx.lowHpThreshold && ranked.length > 0;
  const armedEarlyConfidence = Boolean(
    hasMeleeWeapon && unarmored && nearbyHostileCount <= 2 && rangedLosCount === 0 &&
    !primaryUnreachable && !hasRecentDamage && conservativeDpsUpperBound <= 7.5 && ctx.hp >= 12
  );
  const ownerGuardHold = Boolean(obsOrSample?.ownerDefense && ctx.hp >= 10 && nearbyHostileCount <= 2 && !criticalLowHp);
  const marginThresholdMs = (armedEarlyConfidence || ownerGuardHold) ? Math.min(escapeBudgetMs, 1200) : Math.max(escapeBudgetMs, exposureBudgetMs);
  const marginCritical = ranked.length > 0 && conservativeDpsUpperBound > 0 && survivalTimeMs <= marginThresholdMs;
  const caveLedgeEscalation = Boolean(unarmored && nearbyHostileCount >= 2 && takingHitsOrImminent && primaryUnreachable);
  const shouldRetreat = Boolean(criticalLowHp || marginCritical || caveLedgeEscalation);

  let reason: string | null = null;
  if (caveLedgeEscalation) reason = 'unarmored_outnumbered_unreachable';
  else if (criticalLowHp) reason = 'low_hp';
  else if (marginCritical) reason = 'survival_margin_low';

  return {
    effectiveHp,
    conservativeDpsUpperBound,
    survivalTimeMs: Number.isFinite(survivalTimeMs) ? Number(survivalTimeMs.toFixed(2)) : Infinity,
    estimatedSurvivalMs: Number.isFinite(survivalTimeMs) ? Number(survivalTimeMs.toFixed(2)) : Infinity,
    escapeBudgetMs,
    approachOrLosBreakMs: Number(approachOrLosBreakMs.toFixed(2)),
    actionPrepMs: Number(actionPrepMs.toFixed(2)),
    exposureBudgetMs: Number(exposureBudgetMs.toFixed(2)),
    armorFactor,
    rangedLosCount,
    survivalMarginMs: Number.isFinite(survivalTimeMs)
      ? Number((survivalTimeMs - Math.max(escapeBudgetMs, exposureBudgetMs)).toFixed(2))
      : Infinity,
    criticalLowHp,
    marginCritical,
    caveLedgeEscalation,
    shouldRetreat,
    reason,
    armor: ctx.armor,
    toughness: ctx.toughness,
    hp: ctx.hp,
    food: ctx.food,
    nearbyHostileCount,
    primaryUnreachable,
    primaryCachedUnreachable,
    unreachableTargetKeys: unreachableKeys,
    closestThreat,
    closestThreatDist,
    shieldEquipped: ctx.shieldEquipped,
    shieldRaised: ctx.shieldRaised,
    escapeAvailable: obsOrSample?.escapeAvailable ?? null,
  };
}

/**
 * Unified reflex escalation & unreachable-defense suppression assessment for AutonomyStack / observeReflex.
 */
export function assessReflexThreat(input: ReflexThreatInput = {}): ReflexThreatAssessment {
  const snapshot = buildCombatSnapshot(input);
  const margin = input.survivalMargin ?? assessSurvivalMargin({ ...input, snapshot });
  const impacts = input.impacts ?? imminentImpacts(snapshot, input.terrain);
  const imminentCreeper = impacts.find(i => i.kind === 'creeper_fuse' && i.ms <= (input.responseMs ?? 250));
  const target = input.target ?? snapshot.contacts[0]?.entity ?? null;
  const targetKey = targetKeyOf(target);
  const targetCachedUnreachable = targetKey != null && margin.unreachableTargetKeys.has(targetKey);
  const hasReachableAlternative = snapshot.contacts.some(c => {
    const k = targetKeyOf(c.entity);
    return k == null || !margin.unreachableTargetKeys.has(k);
  });
  const suppressCombatDefense = targetCachedUnreachable && (input.target != null || !hasReachableAlternative);
  return {
    ...margin,
    escapeAvailable: input.escapeAvailable ?? margin.escapeAvailable,
    imminentCreeper: Boolean(imminentCreeper),
    targetCachedUnreachable,
    hasReachableAlternative,
    suppressCombatDefense,
    reason: suppressCombatDefense ? 'target_cached_unreachable' : margin.reason,
  };
}
