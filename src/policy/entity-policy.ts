import {
  ENTITY_METADATA_1201,
  ERROR_CODES as E,
  ContractError,
  TAMEABLE_ENTITY_NAMES,
  getBeeAngerTime,
  getWolfAngerTime,
  hasEntityCustomName,
  isEntityMobAggressiveFlag,
  isEntityTamed,
  readEntityMetadataByKey,
} from '../contracts/index.js';

/**
 * Inanimate, projectile, vehicle, and non-combat entity registry names in MC 1.20.1.
 */
export const NON_COMBAT_ENTITY_NAMES = Object.freeze(new Set([
  'item',
  'experience_orb',
  'arrow',
  'spectral_arrow',
  'trident',
  'falling_block',
  'painting',
  'item_frame',
  'glow_item_frame',
  'armor_stand',
  'boat',
  'chest_boat',
  'minecart',
  'chest_minecart',
  'command_block_minecart',
  'furnace_minecart',
  'hopper_minecart',
  'spawner_minecart',
  'tnt_minecart',
  'tnt',
  'end_crystal',
  'area_effect_cloud',
  'block_display',
  'item_display',
  'text_display',
  'interaction',
  'marker',
  'leash_knot',
  'lightning_bolt',
  'eye_of_ender',
  'evoker_fangs',
  'egg',
  'ender_pearl',
  'experience_bottle',
  'firework_rocket',
  'fireball',
  'small_fireball',
  'dragon_fireball',
  'wither_skull',
  'shulker_bullet',
  'llama_spit',
  'snowball',
  'potion',
  'fishing_bobber',
]));

export const NON_COMBAT_ENTITY_TYPES = Object.freeze(new Set([
  'object',
  'orb',
  'projectile',
  'other',
  'global',
]));

export const NEUTRAL_MOB_NAMES = Object.freeze(new Set([
  'zombified_piglin',
  'enderman',
  'piglin',
  'iron_golem',
  'wolf',
  'bee',
  'polar_bear',
  'panda',
  'llama',
  'trader_llama',
  'dolphin',
  'goat',
]));

const DEFAULT_HOSTILE_NAMES = Object.freeze(new Set([
  'blaze',
  'cave_spider',
  'creeper',
  'drowned',
  'elder_guardian',
  'ender_dragon',
  'endermite',
  'evoker',
  'ghast',
  'giant',
  'guardian',
  'hoglin',
  'husk',
  'illusioner',
  'magma_cube',
  'phantom',
  'piglin_brute',
  'pillager',
  'ravager',
  'shulker',
  'silverfish',
  'skeleton',
  'slime',
  'spider',
  'stray',
  'vex',
  'vindicator',
  'warden',
  'witch',
  'wither',
  'wither_skeleton',
  'zoglin',
  'zombie',
  'zombie_villager',
]));

export const DEFLECTABLE_PROJECTILE_NAMES = Object.freeze(new Set([
  'fireball',
  'shulker_bullet',
]));

export const PROTECTED_FRIENDLY_NAMES = Object.freeze(new Set([
  'villager',
  'wandering_trader',
  'iron_golem',
  'allay',
]));

export const PACK_AGGRO_NEUTRAL_NAMES = Object.freeze(new Set([
  'zombified_piglin',
  'piglin',
  'enderman',
  'bee',
  'wolf',
]));

export const TAMABLE_PET_NAMES = TAMEABLE_ENTITY_NAMES;

export interface EntityPolicyTarget {
  id?: number | string | null;
  uuid?: string | null;
  username?: string;
  name?: string;
  type?: string | null;
  kind?: string;
  isValid?: boolean;
  isSelf?: boolean;
  hostile?: boolean;
  aggressive?: boolean;
  pos?: { x: number; y: number; z: number } | null;
  position?: { x: number; y: number; z: number } | null;
  width?: number | null;
  height?: number | null;
  metadata?: readonly unknown[] | Record<number, unknown> | null;
}

interface Vec3Coords {
  x: number;
  y: number;
  z: number;
}

interface AabbBox {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  minZ: number;
  maxZ: number;
}

function asEntityObject(entity: unknown): EntityPolicyTarget | null {
  return entity && typeof entity === 'object' ? (entity as EntityPolicyTarget) : null;
}

/**
 * Returns true if the entity is a deflectable hostile projectile (ghast fireball or shulker bullet).
 */
export function isDeflectableProjectile(entity: unknown): boolean {
  const e = asEntityObject(entity);
  const name = typeof e?.name === 'string' ? e.name.replace(/^minecraft:/, '') : '';
  return Boolean(name && DEFLECTABLE_PROJECTILE_NAMES.has(name));
}

/**
 * Detects whether a Prismarine/normalized entity is tamed (reading both normalized fields
 * and MC 1.20.1 entity metadata via entity-metadata-1201).
 */
export function isTamedEntity(entity: unknown): boolean {
  return isEntityTamed(asEntityObject(entity));
}

/**
 * Returns true if the entity has a player-applied custom name tag (metadata[2]).
 */
export function hasCustomNameTag(entity: unknown): boolean {
  return hasEntityCustomName(asEntityObject(entity));
}

/**
 * Unified friendly/bystander protection check for melee sweep and ranged ballistic fire.
 */
export function isProtectedFriendlyEntity(entity: unknown, { includeNeutralPack = true }: { includeNeutralPack?: boolean } = {}): boolean {
  const e = asEntityObject(entity);
  if (!e || e.isValid === false) return false;
  if (isPlayerEntity(e)) return true;
  if (isTamedEntity(e)) return true;
  if (hasCustomNameTag(e)) return true;
  const name = typeof e.name === 'string' ? e.name.replace(/^minecraft:/, '') : '';
  if (PROTECTED_FRIENDLY_NAMES.has(name)) return true;
  if (includeNeutralPack && PACK_AGGRO_NEUTRAL_NAMES.has(name) && e.aggressive !== true && e.hostile !== true) {
    const isEndermanAngry = name === 'enderman' && (
      readEntityMetadataByKey(e, 'creepy', ENTITY_METADATA_1201.enderman.creepy) === true ||
      readEntityMetadataByKey(e, 'stared_at', ENTITY_METADATA_1201.enderman.stared_at) === true
    );
    const isAngryNeutral =
      isEndermanAngry ||
      getWolfAngerTime(e) > 0 ||
      getBeeAngerTime(e) > 0 ||
      ((name === 'piglin' || name === 'zombified_piglin') && isEntityMobAggressiveFlag(e));
    if (!isAngryNeutral) return true;
  }
  return false;
}

/**
 * Returns true if the entity represents any Minecraft player.
 */
export function isPlayerEntity(entity: unknown): boolean {
  const e = asEntityObject(entity);
  return Boolean(e && (e.type === 'player' || e.name === 'player'));
}

/**
 * Returns true if the entity is an inanimate object, projectile, vehicle, or utility entity.
 */
export function isNonCombatEntity(entity: unknown): boolean {
  const e = asEntityObject(entity);
  if (!e) return true;
  if (typeof e.type === 'string' && NON_COMBAT_ENTITY_TYPES.has(e.type)) return true;
  if (typeof e.name === 'string' && NON_COMBAT_ENTITY_NAMES.has(e.name)) return true;
  return false;
}

/**
 * Returns true if the entity is classified as hostile (never true for players or non-combat entities).
 */
export function isHostileEntity(
  entity: unknown,
  entitiesByName?: Record<string, { type?: string; category?: string } | undefined> | null
): boolean {
  const e = asEntityObject(entity);
  if (!e) return false;
  if (isPlayerEntity(e) || isNonCombatEntity(e)) return false;
  if (e.hostile === true) return true;
  if (typeof e.name === 'string' && NEUTRAL_MOB_NAMES.has(e.name)) {
    return false;
  }
  if (e.type === 'hostile' || e.kind === 'Hostile mobs') {
    return true;
  }
  if (typeof e.name === 'string') {
    if (entitiesByName && typeof entitiesByName === 'object') {
      const def = Object.hasOwn(entitiesByName, e.name) ? entitiesByName[e.name] : null;
      return Boolean(def && (def.type === 'hostile' || def.category === 'Hostile mobs'));
    }
    return DEFAULT_HOSTILE_NAMES.has(e.name);
  }
  return false;
}

/**
 * Asserts that an entity is a legal non-player living combat target (or a deflectable
 * projectile / ranged-targeted end_crystal).
 */
export function assertLegalCombatTarget<T>(entity: T, opts: { mode?: string } = {}): T {
  const e = asEntityObject(entity);
  if (!e || e.isValid === false) {
    throw new ContractError(E.POLICY_DENIED, 'Combat target must be a valid living entity.');
  }
  if (typeof e.name !== 'string' && typeof e.type !== 'string') {
    throw new ContractError(E.POLICY_DENIED, 'Combat target lacks entity identity metadata.');
  }
  if (isPlayerEntity(e)) {
    throw new ContractError(E.POLICY_DENIED, 'Players are never valid combat targets.');
  }
  const cleanName = typeof e.name === 'string' ? e.name.replace(/^minecraft:/, '') : '';
  if (DEFLECTABLE_PROJECTILE_NAMES.has(cleanName)) {
    return entity;
  }
  if (cleanName === 'end_crystal' && opts?.mode === 'ranged') {
    return entity;
  }
  if (isNonCombatEntity(e)) {
    throw new ContractError(
      E.POLICY_DENIED,
      `Entity "${e.name ?? e.type}" is not a legal combat target.`
    );
  }
  return entity;
}

function extractPos(entity: unknown): Vec3Coords | null {
  const e = asEntityObject(entity);
  const p = e?.pos ?? e?.position ?? null;
  if (!hasFinitePos(p)) return null;
  return p;
}

function normalizeEntities(entities: unknown): EntityPolicyTarget[] {
  if (!entities) return [];
  if (Array.isArray(entities)) return entities.filter((e): e is EntityPolicyTarget => Boolean(e && typeof e === 'object'));
  if (entities instanceof Map) return [...entities.values()].filter((e): e is EntityPolicyTarget => Boolean(e && typeof e === 'object'));
  if (typeof entities === 'object') return Object.values(entities as Record<string, unknown>).filter((e): e is EntityPolicyTarget => Boolean(e && typeof e === 'object'));
  return [];
}

interface AttackerIdentity {
  attacker?: EntityPolicyTarget | null;
  attackerId?: number | string | null;
  attackerEntityId?: number | string | null;
  attackerUuid?: string | null;
}

function isAttackerEntity(entity: EntityPolicyTarget, { attacker = null, attackerId = null, attackerEntityId = null, attackerUuid = null }: AttackerIdentity): boolean {
  if (attacker && entity === attacker) return true;
  if (entity.isSelf === true) return true;
  const selfId = attackerId ?? attackerEntityId ?? attacker?.id ?? null;
  const selfUuid = attackerUuid ?? attacker?.uuid ?? null;
  if (selfId != null && entity.id === selfId) return true;
  if (selfUuid != null && entity.uuid === selfUuid) return true;
  return false;
}

function distancePointToForwardSegment(p: Vec3Coords, a: Vec3Coords, b: Vec3Coords): number {
  const vx = b.x - a.x;
  const vy = b.y - a.y;
  const vz = b.z - a.z;
  const lenSq = vx * vx + vy * vy + vz * vz;
  if (lenSq <= 1e-8) return Infinity;
  const dot = (p.x - a.x) * vx + (p.y - a.y) * vy + (p.z - a.z) * vz;
  if (dot <= 0) return Infinity;
  const t = Math.min(1, dot / lenSq);
  const cx = a.x + t * vx;
  const cy = a.y + t * vy;
  const cz = a.z + t * vz;
  return Math.hypot(p.x - cx, p.y - cy, p.z - cz);
}

function hasFinitePos(pos: unknown): pos is Vec3Coords {
  if (!pos || typeof pos !== 'object') return false;
  const p = pos as Record<string, unknown>;
  return typeof p.x === 'number' && Number.isFinite(p.x)
    && typeof p.y === 'number' && Number.isFinite(p.y)
    && typeof p.z === 'number' && Number.isFinite(p.z);
}

function aabbIntersects(a: AabbBox, b: AabbBox): boolean {
  return (
    a.maxX >= b.minX && a.minX <= b.maxX &&
    a.maxY >= b.minY && a.minY <= b.maxY &&
    a.maxZ >= b.minZ && a.minZ <= b.maxZ
  );
}

function buildSweepBox(pos: Vec3Coords, target: EntityPolicyTarget | null): AabbBox {
  const width = typeof target?.width === 'number' && Number.isFinite(target.width) && target.width > 0 ? target.width : 0.6;
  const height = typeof target?.height === 'number' && Number.isFinite(target.height) && target.height > 0 ? target.height : 1.8;
  const halfXZ = width / 2 + 1.0 + 0.35;
  return {
    minX: pos.x - halfXZ,
    maxX: pos.x + halfXZ,
    minY: pos.y - 0.25,
    maxY: pos.y + height + 0.25,
    minZ: pos.z - halfXZ,
    maxZ: pos.z + halfXZ,
  };
}

function buildPlayerBox(pos: Vec3Coords, player: EntityPolicyTarget): AabbBox {
  const width = typeof player.width === 'number' && Number.isFinite(player.width) && player.width > 0 ? player.width : 0.6;
  const height = typeof player.height === 'number' && Number.isFinite(player.height) && player.height > 0 ? player.height : 1.8;
  const halfXZ = width / 2;
  return {
    minX: pos.x - halfXZ,
    maxX: pos.x + halfXZ,
    minY: pos.y,
    maxY: pos.y + height,
    minZ: pos.z - halfXZ,
    maxZ: pos.z + halfXZ,
  };
}

export interface SweepSafetyInput extends AttackerIdentity {
  attackerPos?: Vec3Coords | null;
  targetPos?: Vec3Coords | null;
  target?: EntityPolicyTarget | null;
  entities?: unknown;
  sweepRadius?: number;
}

/**
 * Checks whether a sweeping-edge sword swing could strike any nearby player around targetPos,
 * along the forward attack corridor from attackerPos to targetPos, or within the vanilla
 * MC 1.20.1 inflated target AABB sweep volume when within attacker reach (< 3.0).
 */
export function canSweepSafely({
  attackerPos = null,
  targetPos = null,
  target = null,
  entities = [],
  sweepRadius = 1.6,
  attacker = null,
  attackerId = null,
  attackerEntityId = null,
  attackerUuid = null,
}: SweepSafetyInput = {}) {
  const nearbyPlayerIds: Array<number | string> = [];
  const list = normalizeEntities(entities);
  const corridorRadius = Math.min(sweepRadius, 1.0);
  const hasAttacker = hasFinitePos(attackerPos);
  const effectiveTargetPos = hasFinitePos(targetPos) ? targetPos : extractPos(target);
  const hasTarget = hasFinitePos(effectiveTargetPos);
  const sweepBox = hasTarget ? buildSweepBox(effectiveTargetPos, target) : null;

  for (const entity of list) {
    if (!entity || entity.isValid === false || !isPlayerEntity(entity)) continue;
    if (isAttackerEntity(entity, { attacker, attackerId, attackerEntityId, attackerUuid })) continue;
    const p = extractPos(entity);
    if (!p) continue;

    let inSweep = false;
    if (hasTarget) {
      const distTarget = Math.hypot(p.x - effectiveTargetPos.x, p.y - effectiveTargetPos.y, p.z - effectiveTargetPos.z);
      if (distTarget <= sweepRadius) {
        inSweep = true;
      } else if (hasAttacker) {
        const distZone = distancePointToForwardSegment(p, attackerPos, effectiveTargetPos);
        if (distZone <= corridorRadius) {
          inSweep = true;
        }
      }
      if (!inSweep && sweepBox) {
        const distAttacker = hasAttacker
          ? Math.hypot(p.x - attackerPos.x, p.y - attackerPos.y, p.z - attackerPos.z)
          : 0;
        if ((!hasAttacker || distAttacker < 3.0) && aabbIntersects(sweepBox, buildPlayerBox(p, entity))) {
          inSweep = true;
        }
      }
    } else if (hasAttacker) {
      const distAttacker = Math.hypot(p.x - attackerPos.x, p.y - attackerPos.y, p.z - attackerPos.z);
      if (distAttacker <= sweepRadius) inSweep = true;
    }

    if (inSweep) {
      nearbyPlayerIds.push(entity.id ?? entity.uuid ?? entity.username ?? entity.name ?? 'player');
    }
  }

  return {
    safe: nearbyPlayerIds.length === 0,
    nearbyPlayerIds,
  };
}
