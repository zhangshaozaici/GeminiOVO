import { ERROR_CODES as E, ContractError } from '../contracts/index.js';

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
  'bogged',
  'breeze',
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

export const TAMABLE_PET_NAMES = Object.freeze(new Set([
  'wolf',
  'cat',
  'parrot',
  'horse',
  'donkey',
  'mule',
  'llama',
  'trader_llama',
  'camel',
  'fox',
  'allay',
]));

/**
 * Returns true if the entity is a deflectable hostile projectile (ghast fireball or shulker bullet).
 */
export function isDeflectableProjectile(entity: any) {
  const name = typeof entity?.name === 'string' ? entity.name.replace(/^minecraft:/, '') : '';
  return Boolean(name && DEFLECTABLE_PROJECTILE_NAMES.has(name));
}

/**
 * Detects whether a Prismarine/normalized entity is tamed (reading both normalized fields
 * and MC 1.20.1 entity metadata index 17/18 directly).
 */
export function isTamedEntity(entity: any) {
  if (!entity || typeof entity !== 'object') return false;
  if (entity.tamed === true || entity.owner != null || entity.ownerUUID != null || entity.ownerUuid != null) return true;
  const name = typeof entity.name === 'string' ? entity.name.replace(/^minecraft:/, '') : '';
  if (!TAMABLE_PET_NAMES.has(name)) return false;
  const meta = entity.metadata && typeof entity.metadata === 'object' ? entity.metadata : {};
  const flags = typeof meta[17] === 'number' ? meta[17] : 0;
  if ((name === 'wolf' || name === 'cat' || name === 'parrot') && (flags & 0x04) !== 0) return true;
  if ((name === 'horse' || name === 'donkey' || name === 'mule' || name === 'llama' || name === 'trader_llama' || name === 'camel') && (flags & 0x02) !== 0) return true;
  if (typeof meta[18] === 'string' && meta[18].length > 0) return true;
  return false;
}

/**
 * Returns true if the entity has a player-applied custom name tag (metadata[2]).
 */
export function hasCustomNameTag(entity: any) {
  if (!entity || typeof entity !== 'object') return false;
  if (typeof entity.customName === 'string' && entity.customName.trim().length > 0) return true;
  const meta2 = entity.metadata && typeof entity.metadata === 'object' ? entity.metadata[2] : null;
  if (typeof meta2 === 'string' && meta2.trim().length > 0) return true;
  if (meta2 && typeof meta2 === 'object' && (meta2.text || meta2.translate || meta2.value)) return true;
  return false;
}

/**
 * Unified friendly/bystander protection check for melee sweep and ranged ballistic fire.
 */
export function isProtectedFriendlyEntity(entity: any, { includeNeutralPack = true }: Record<string, any> = {}) {
  if (!entity || typeof entity !== 'object' || entity.isValid === false) return false;
  if (isPlayerEntity(entity)) return true;
  if (isTamedEntity(entity)) return true;
  if (hasCustomNameTag(entity)) return true;
  const name = typeof entity.name === 'string' ? entity.name.replace(/^minecraft:/, '') : '';
  if (PROTECTED_FRIENDLY_NAMES.has(name)) return true;
  if (includeNeutralPack && PACK_AGGRO_NEUTRAL_NAMES.has(name) && entity.aggressive !== true && entity.hostile !== true) {
    return true;
  }
  return false;
}

/**
 * Returns true if the entity represents any Minecraft player.
 */
export function isPlayerEntity(entity: any) {
  return Boolean(entity && typeof entity === 'object' && (entity.type === 'player' || entity.name === 'player'));
}

/**
 * Returns true if the entity is an inanimate object, projectile, vehicle, or utility entity.
 */
export function isNonCombatEntity(entity: any) {
  if (!entity || typeof entity !== 'object') return true;
  if (NON_COMBAT_ENTITY_TYPES.has(entity.type)) return true;
  if (typeof entity.name === 'string' && NON_COMBAT_ENTITY_NAMES.has(entity.name)) return true;
  return false;
}

/**
 * Returns true if the entity is classified as hostile (never true for players or non-combat entities).
 */
export function isHostileEntity(entity: any, entitiesByName: any) {
  if (!entity || typeof entity !== 'object') return false;
  if (isPlayerEntity(entity) || isNonCombatEntity(entity)) return false;
  if (entity.hostile === true) return true;
  if (typeof entity.name === 'string' && NEUTRAL_MOB_NAMES.has(entity.name)) {
    return false;
  }
  if (entity.type === 'hostile' || entity.kind === 'Hostile mobs') {
    return true;
  }
  if (typeof entity.name === 'string') {
    if (entitiesByName && typeof entitiesByName === 'object') {
      const def = Object.hasOwn(entitiesByName, entity.name) ? entitiesByName[entity.name] : null;
      return Boolean(def && (def.type === 'hostile' || def.category === 'Hostile mobs'));
    }
    return DEFAULT_HOSTILE_NAMES.has(entity.name);
  }
  return false;
}

/**
 * Asserts that an entity is a legal non-player living combat target (or a deflectable
 * projectile / ranged-targeted end_crystal).
 */
export function assertLegalCombatTarget(entity: any, opts: Record<string, any> = {}) {
  if (!entity || typeof entity !== 'object' || entity.isValid === false) {
    throw new ContractError(E.POLICY_DENIED, 'Combat target must be a valid living entity.');
  }
  if (typeof entity.name !== 'string' && typeof entity.type !== 'string') {
    throw new ContractError(E.POLICY_DENIED, 'Combat target lacks entity identity metadata.');
  }
  if (isPlayerEntity(entity)) {
    throw new ContractError(E.POLICY_DENIED, 'Players are never valid combat targets.');
  }
  const cleanName = typeof entity.name === 'string' ? entity.name.replace(/^minecraft:/, '') : '';
  if (DEFLECTABLE_PROJECTILE_NAMES.has(cleanName)) {
    return entity;
  }
  if (cleanName === 'end_crystal' && opts?.mode === 'ranged') {
    return entity;
  }
  if (isNonCombatEntity(entity)) {
    throw new ContractError(
      E.POLICY_DENIED,
      `Entity "${entity.name ?? entity.type}" is not a legal combat target.`
    );
  }
  return entity;
}

function extractPos(entity: any) {
  const p = entity?.pos ?? entity?.position ?? null;
  if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y) || !Number.isFinite(p.z)) return null;
  return p;
}

function normalizeEntities(entities: any) {
  if (!entities) return [];
  if (Array.isArray(entities)) return entities;
  if (entities instanceof Map) return [...entities.values()];
  if (typeof entities === 'object') return Object.values(entities);
  return [];
}

function isAttackerEntity(entity: any, { attacker = null, attackerId = null, attackerEntityId = null, attackerUuid = null }: Record<string, any>) {
  if (attacker && entity === attacker) return true;
  if (entity.isSelf === true) return true;
  const selfId = attackerId ?? attackerEntityId ?? attacker?.id ?? null;
  const selfUuid = attackerUuid ?? attacker?.uuid ?? null;
  if (selfId != null && entity.id === selfId) return true;
  if (selfUuid != null && entity.uuid === selfUuid) return true;
  return false;
}

function distancePointToForwardSegment(p: any, a: any, b: any) {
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

function hasFinitePos(pos: any) {
  return Boolean(pos && Number.isFinite(pos.x) && Number.isFinite(pos.y) && Number.isFinite(pos.z));
}

function aabbIntersects(a: any, b: any) {
  return (
    a.maxX >= b.minX && a.minX <= b.maxX &&
    a.maxY >= b.minY && a.minY <= b.maxY &&
    a.maxZ >= b.minZ && a.minZ <= b.maxZ
  );
}

function buildSweepBox(pos: any, target: any) {
  const width = Number.isFinite(target?.width) && target.width > 0 ? target.width : 0.6;
  const height = Number.isFinite(target?.height) && target.height > 0 ? target.height : 1.8;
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

function buildPlayerBox(pos: any, player: any) {
  const width = Number.isFinite(player?.width) && player.width > 0 ? player.width : 0.6;
  const height = Number.isFinite(player?.height) && player.height > 0 ? player.height : 1.8;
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
} : Record<string, any> = {}) {
  const nearbyPlayerIds = [];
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
