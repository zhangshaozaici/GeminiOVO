import { getAreaEffectCloudRadius, getArrowPierceLevel } from '../../contracts/index.js';
import { isHostileDamageEvent, normalizeDamageCause } from '../autonomy/threat-preemption-policy.js';
import type {
  BuildThreatSampleOptions,
  DamageEvent,
  DamageWindowSnapshot,
  EntityHeldItemSource,
  EquipmentMapLike,
  HazardCloudSample,
  HostileProjectileSample,
  SampledEntitiesInput,
  SampledEntitySource,
  StatusEffectLike,
  ThreatSample,
  Vec3Like,
} from './types.js';

export const ARMOR_STATS: Readonly<Record<string, { armor: number; toughness: number; durability: number }>> = Object.freeze({
  leather_helmet: { armor: 1, toughness: 0, durability: 55 },
  leather_chestplate: { armor: 3, toughness: 0, durability: 80 },
  leather_leggings: { armor: 2, toughness: 0, durability: 75 },
  leather_boots: { armor: 1, toughness: 0, durability: 65 },
  golden_helmet: { armor: 2, toughness: 0, durability: 77 },
  golden_chestplate: { armor: 5, toughness: 0, durability: 112 },
  golden_leggings: { armor: 3, toughness: 0, durability: 105 },
  golden_boots: { armor: 1, toughness: 0, durability: 91 },
  chainmail_helmet: { armor: 2, toughness: 0, durability: 165 },
  chainmail_chestplate: { armor: 5, toughness: 0, durability: 240 },
  chainmail_leggings: { armor: 4, toughness: 0, durability: 225 },
  chainmail_boots: { armor: 1, toughness: 0, durability: 195 },
  iron_helmet: { armor: 2, toughness: 0, durability: 165 },
  iron_chestplate: { armor: 6, toughness: 0, durability: 240 },
  iron_leggings: { armor: 5, toughness: 0, durability: 225 },
  iron_boots: { armor: 2, toughness: 0, durability: 195 },
  turtle_helmet: { armor: 2, toughness: 0, durability: 275 },
  diamond_helmet: { armor: 3, toughness: 2, durability: 363 },
  diamond_chestplate: { armor: 8, toughness: 2, durability: 528 },
  diamond_leggings: { armor: 6, toughness: 2, durability: 495 },
  diamond_boots: { armor: 3, toughness: 2, durability: 429 },
  netherite_helmet: { armor: 3, toughness: 3, durability: 407 },
  netherite_chestplate: { armor: 8, toughness: 3, durability: 592 },
  netherite_leggings: { armor: 6, toughness: 3, durability: 555 },
  netherite_boots: { armor: 3, toughness: 3, durability: 481 },
});

export const RANGED_THREAT_NAMES = Object.freeze(new Set([
  'skeleton',
  'stray',
  'pillager',
  'blaze',
  'ghast',
  'witch',
  'illusioner',
  'evoker',
  'guardian',
  'elder_guardian',
  'shulker',
  'warden',
  'wither',
  'ender_dragon',
]));

const LONG_RANGE_PROJECTILE_NAMES = Object.freeze(new Set([
  'fireball',
  'dragon_fireball',
  'wither_skull',
]));

const MC_EFFECT_ID_MAP: Readonly<Record<number, string>> = Object.freeze({
  1: 'speed',
  2: 'slowness',
  5: 'strength',
  11: 'resistance',
  12: 'fire_resistance',
  13: 'water_breathing',
  15: 'blindness',
  18: 'weakness',
  19: 'poison',
  20: 'wither',
  25: 'levitation',
  29: 'conduit_power',
});

/**
 * Normalizes Mineflayer `bot.entity.effects` (numeric ID map or array) into amplifier lookup by effect name.
 */
export function readEntityStatusEffects(effects: unknown): Record<string, { amplifier: number; duration: number }> {
  const out: Record<string, { amplifier: number; duration: number }> = {};
  if (!effects || typeof effects !== 'object') return out;
  const entries: ReadonlyArray<StatusEffectLike | null | undefined> = Array.isArray(effects)
    ? effects
    : effects instanceof Map
      ? [...effects.values()]
      : Object.values(effects);
  for (const eff of entries) {
    if (!eff || typeof eff !== 'object') continue;
    const rawId = eff.id;
    const name = typeof eff.name === 'string'
      ? eff.name.replace(/^minecraft:/, '').toLowerCase()
      : (typeof rawId === 'number' && Number.isInteger(rawId) ? MC_EFFECT_ID_MAP[rawId] : null);
    if (!name) continue;
    const duration = typeof eff.duration === 'number' && Number.isFinite(eff.duration) ? eff.duration : 1;
    if (duration <= 0) continue;
    const amplifier = typeof eff.amplifier === 'number' && Number.isFinite(eff.amplifier)
      ? Math.max(0, Math.floor(eff.amplifier))
      : 0;
    out[name] = { amplifier, duration };
  }
  return out;
}

export const HOSTILE_PROJECTILE_NAMES = Object.freeze(new Set([
  'arrow',
  'spectral_arrow',
  'trident',
  'fireball',
  'small_fireball',
  'dragon_fireball',
  'wither_skull',
  'shulker_bullet',
  'llama_spit',
  'potion',
  'evoker_fangs',
]));

const UNBLOCKABLE_PROJECTILE_NAMES = Object.freeze(new Set([
  'potion',
  'dragon_fireball',
  'evoker_fangs',
]));

function cleanEntityOrItemName(raw: unknown): string {
  if (typeof raw === 'string') return raw.replace(/^minecraft:/, '').toLowerCase();
  if (raw && typeof raw === 'object' && 'name' in raw && typeof raw.name === 'string') {
    return raw.name.replace(/^minecraft:/, '').toLowerCase();
  }
  return '';
}

function toEntityList(entities: SampledEntitiesInput): ReadonlyArray<SampledEntitySource | null | undefined> {
  if (!entities) return [];
  if (Array.isArray(entities)) return entities;
  if (entities instanceof Map) return [...entities.values()];
  if (typeof entities === 'object') return Object.values(entities);
  return [];
}

/**
 * Extracts normalized mainhand/offhand/equipped item names from a Mineflayer or normalized entity.
 */
export function readEntityHeldItems(entity: EntityHeldItemSource | null | undefined): string[] {
  if (!entity || typeof entity !== 'object') return [];
  const items: string[] = [];
  const push = (raw: unknown) => {
    const n = cleanEntityOrItemName(raw);
    if (n) items.push(n);
  };
  push(entity.heldItem);
  push(entity.hand);
  push(entity.mainhand);
  push(entity.offhand);
  const eq = entity.equipment;
  if (Array.isArray(eq)) {
    // Mineflayer equipment array: [mainhand, offhand, feet, legs, chest, head]
    push(eq[0]);
    push(eq[1]);
  } else if (eq && typeof eq === 'object') {
    const eqObj = eq as Readonly<Record<string | number, unknown>>;
    push(eqObj.hand);
    push(eqObj.mainhand);
    push(eqObj.offhand);
    push(eqObj[0]);
    push(eqObj[1]);
  }
  return items;
}

/**
 * Returns true if an entity is intrinsically ranged OR equipped with a ranged weapon
 * (e.g. a drowned holding a trident, or piglin holding a crossbow).
 */
export function isRangedThreatEntity(entity: EntityHeldItemSource | null | undefined): boolean {
  if (!entity || typeof entity !== 'object') return false;
  if (entity.isRanged === true || entity.ranged === true) return true;
  const name = cleanEntityOrItemName(entity.name ?? entity.kind);
  if (RANGED_THREAT_NAMES.has(name)) return true;
  const held = readEntityHeldItems(entity);
  if (held.length === 0) return false;
  if (name === 'drowned' && held.includes('trident')) return true;
  if (
    (name === 'piglin' || name === 'skeleton' || name === 'stray' || name === 'pillager' || name === 'illusioner') &&
    (held.includes('bow') || held.includes('crossbow'))
  ) {
    return true;
  }
  return false;
}

/**
 * Samples nearby active hostile projectiles heading toward or menacing `botPos` for shield/evasion decisions.
 */
export function sampleHostileProjectiles(
  entities: SampledEntitiesInput,
  botPos: Vec3Like | null | undefined,
  { maxDist = 24, botEntityId = null }: { maxDist?: number; botEntityId?: number | null } = {},
): HostileProjectileSample[] {
  if (!entities || !botPos || !Number.isFinite(botPos.x) || !Number.isFinite(botPos.y) || !Number.isFinite(botPos.z)) {
    return [];
  }
  const list = toEntityList(entities);
  const byId = new Map<number | string, SampledEntitySource>();
  for (const e of list) {
    if (e?.id != null) byId.set(e.id, e);
  }
  const out: HostileProjectileSample[] = [];
  const targetCenterY = botPos.y + 0.9;
  for (const e of list) {
    if (!e || typeof e !== 'object' || e.isValid === false) continue;
    if (e.inGround === true) continue;
    const name = cleanEntityOrItemName(e.name ?? e.kind);
    if (!HOSTILE_PROJECTILE_NAMES.has(name)) continue;
    const p = e.position ?? e.pos;
    if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y) || !Number.isFinite(p.z)) continue;
    const dist = Math.hypot(p.x - botPos.x, p.y - botPos.y, p.z - botPos.z);
    const effectiveMaxDist = LONG_RANGE_PROJECTILE_NAMES.has(name) ? Math.max(maxDist, 64) : maxDist;
    if (dist > effectiveMaxDist) continue;
    const shooterId = e.shooterId ?? e.ownerId ?? e.sourceId ?? null;
    const v = e.velocity;
    const hasVel = Boolean(v && Number.isFinite(v.x) && Number.isFinite(v.y) && Number.isFinite(v.z));
    let etaMs: number | null = null;
    let speed = 0;
    const isHoming = name === 'shulker_bullet';
    const isBlast = name === 'fireball' || name === 'dragon_fireball' || name === 'wither_skull';
    if (hasVel && v) {
      speed = Math.hypot(v.x, v.y, v.z);
      if (speed <= 0.05) {
        // Mineflayer's remote entities start onGround even for a projectile
        // with an explicit spawn velocity. Trust motion over that default.
        if (e.onGround === true || dist > (isHoming ? 10 : 1.5)) continue;
        if (isHoming) etaMs = Math.round((dist / 0.2) * 50);
      } else {
        const dx = botPos.x - p.x;
        const dy = targetCenterY - p.y;
        const dz = botPos.z - p.z;
        const dot = dx * v.x + dy * v.y + dz * v.z;
        if (!isHoming && dot <= 0 && dist > (isBlast ? 3.5 : 1.8)) continue;
        if (botEntityId != null && shooterId === botEntityId && dot <= 0) continue;
        if (isHoming) {
          if (dist > 14) continue;
          etaMs = Math.round((dist / Math.max(0.2, speed)) * 50);
        } else {
          const tClosest = Math.max(0, dot / (speed * speed));
          if (tClosest > (isBlast ? 80 : 45)) continue;
          const sx = p.x + v.x * tClosest;
          const sy = p.y + v.y * tClosest;
          const sz = p.z + v.z * tClosest;
          const missStraight = Math.hypot(sx - botPos.x, sy - targetCenterY, sz - botPos.z);
          const gravY = name === 'fireball' || name === 'small_fireball' || name === 'dragon_fireball' || name === 'wither_skull'
            ? sy
            : sy - 0.5 * 0.05 * tClosest * tClosest;
          const missGrav = Math.hypot(sx - botPos.x, gravY - targetCenterY, sz - botPos.z);
          const missLimit = isBlast ? 3.8 : 2.6;
          if (Math.min(missStraight, missGrav) > missLimit) continue;
          etaMs = Math.round(tClosest * 50);
        }
      }
    } else {
      if (e.onGround === true) continue;
      if (botEntityId != null && shooterId === botEntityId) continue;
      if (dist > (isBlast ? 32 : 16)) continue;
    }
    const rawPierce = getArrowPierceLevel(e);
    const shooter = shooterId != null ? byId.get(shooterId) : null;
    const shooterPierce = Number(shooter?.pierceLevel ?? 0);
    const isPiercing = (name === 'arrow' || name === 'spectral_arrow') &&
      ((Number.isFinite(rawPierce) && rawPierce > 0) || (Number.isFinite(shooterPierce) && shooterPierce > 0));
    out.push({
      id: e.id ?? null,
      name,
      pos: { x: p.x, y: p.y, z: p.z },
      velocity: hasVel && v ? { x: v.x, y: v.y, z: v.z } : null,
      speed: Number(speed.toFixed(4)),
      dist: Number(dist.toFixed(4)),
      etaMs,
      blockable: !UNBLOCKABLE_PROJECTILE_NAMES.has(name) && !isPiercing,
      ...(isPiercing ? { piercing: true, pierceLevel: Math.max(rawPierce, shooterPierce) } : {}),
      shooterId,
    });
  }
  out.sort((a, b) => (a.etaMs ?? a.dist * 50) - (b.etaMs ?? b.dist * 50) || a.dist - b.dist);
  return out;
}

/**
 * Samples nearby lingering potion / dragon breath `area_effect_cloud` hazards around `botPos`.
 */
export function sampleHazardClouds(
  entities: SampledEntitiesInput,
  botPos: Vec3Like | null | undefined,
  { maxDist = 10 }: { maxDist?: number } = {},
): HazardCloudSample[] {
  if (!entities || !botPos || !Number.isFinite(botPos.x) || !Number.isFinite(botPos.y) || !Number.isFinite(botPos.z)) {
    return [];
  }
  const list = toEntityList(entities);
  const out: HazardCloudSample[] = [];
  for (const e of list) {
    if (!e || typeof e !== 'object' || e.isValid === false) continue;
    const name = cleanEntityOrItemName(e.name ?? e.kind);
    if (name !== 'area_effect_cloud') continue;
    const p = e.position ?? e.pos;
    if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y) || !Number.isFinite(p.z)) continue;
    const radius = getAreaEffectCloudRadius(e, 3.0);
    const horiz = Math.hypot(p.x - botPos.x, p.z - botPos.z);
    const dy = Math.abs(p.y - botPos.y);
    if (horiz > maxDist + radius || dy > 3.5) continue;
    out.push({
      id: e.id ?? null,
      name: 'area_effect_cloud',
      pos: { x: p.x, y: p.y, z: p.z },
      radius,
      inside: horiz <= radius + 0.4 && dy <= 2.2,
    });
  }
  return out;
}

function readAttrValue(prop: unknown): number | null {
  if (typeof prop === 'number' && Number.isFinite(prop)) return prop;
  if (!prop || typeof prop !== 'object' || !('value' in prop) || typeof prop.value !== 'number' || !Number.isFinite(prop.value)) return null;
  const mods = 'modifiers' in prop && Array.isArray(prop.modifiers) ? prop.modifiers : [];
  let add0 = 0;
  let add1 = 0;
  let mul2 = 1;
  for (const m of mods) {
    if (!m || typeof m.amount !== 'number') continue;
    if (m.operation === 0) add0 += m.amount;
    else if (m.operation === 1) add1 += m.amount;
    else if (m.operation === 2) mul2 *= 1 + m.amount;
  }
  return (prop.value + add0) * (1 + add1) * mul2;
}

/**
 * Computes armor and toughness from authoritative equipment slots (head/torso/legs/feet),
 * falling back to entity armor attributes if slots contain custom modded armor.
 */
export function computeArmorAndToughness(
  equipment: EquipmentMapLike = {},
  attributes: Readonly<Record<string, unknown>> | null | undefined = null,
): { armor: number; toughness: number } {
  let armor = 0;
  let toughness = 0;
  let hasKnownPieces = false;
  const equip = equipment ?? {};
  for (const key of ['head', 'torso', 'legs', 'feet']) {
    const slot = equip[key];
    const name = typeof slot === 'string'
      ? slot
      : (slot && typeof slot === 'object' && typeof (slot as { name?: unknown }).name === 'string'
          ? (slot as { name: string }).name
          : null);
    if (!name) continue;
    const stats = ARMOR_STATS[name];
    if (stats) {
      armor += stats.armor;
      toughness += stats.toughness;
      hasKnownPieces = true;
    }
  }
  if (!hasKnownPieces && attributes) {
    const attrArmor = readAttrValue(attributes['minecraft:generic.armor'] ?? attributes['generic.armor']);
    const attrTough = readAttrValue(attributes['minecraft:generic.armor_toughness'] ?? attributes['generic.armor_toughness']);
    if (attrArmor != null) armor = attrArmor;
    if (attrTough != null) toughness = attrTough;
  }
  return { armor, toughness };
}

/**
 * Tracks net post-armor HP + absorption deltas across health/damage events without
 * re-applying armor mitigation to already-reduced server health values.
 */
export class DamageWindowTracker {
  declare windowMs: number;
  declare maxEntries: number;
  declare lastHp: number | null;
  declare lastAbsorption: number | null;
  declare entries: DamageEvent[];

  constructor({ windowMs = 10_000, maxEntries = 32 }: { windowMs?: number; maxEntries?: number } = {}) {
    this.windowMs = windowMs;
    this.maxEntries = maxEntries;
    this.lastHp = null;
    this.lastAbsorption = null;
    this.entries = [];
  }

  reset(hp: number | null = null, absorption = 0): void {
    this.lastHp = typeof hp === 'number' && Number.isFinite(hp) ? hp : null;
    this.lastAbsorption = Number.isFinite(absorption) ? absorption : 0;
    this.entries = [];
  }

  recordSample(
    hp: number | null | undefined,
    absorption = 0,
    now = Date.now(),
    sourceId: number | null = null,
    cause: string | null = null,
  ): number {
    const curHp = typeof hp === 'number' && Number.isFinite(hp) ? hp : null;
    const curAbs = Number.isFinite(absorption) ? Math.max(0, absorption) : 0;
    let netLoss = 0;

    if (curHp !== null) {
      if (this.lastHp !== null) {
        const hpLoss = Math.max(0, this.lastHp - curHp);
        const absLoss = Math.max(0, (this.lastAbsorption ?? 0) - curAbs);
        netLoss = Number((hpLoss + absLoss).toFixed(4));
        if (netLoss > 0) {
          const normCause = normalizeDamageCause(cause);
          this.entries.push({
            at: now,
            amount: netLoss,
            hpLoss: Number(hpLoss.toFixed(4)),
            absorptionLoss: Number(absLoss.toFixed(4)),
            hpAfter: curHp,
            ...(sourceId != null ? { sourceId } : {}),
            ...(normCause ? { cause: normCause } : {}),
          });
          if (this.entries.length > this.maxEntries) {
            this.entries.shift();
          }
        }
      }
      this.lastHp = curHp;
      this.lastAbsorption = curAbs;
    }
    this.prune(now);
    return netLoss;
  }

  prune(now = Date.now()): void {
    while (this.entries.length && now - this.entries[0].at > this.windowMs) {
      this.entries.shift();
    }
  }

  snapshot(now = Date.now()): DamageWindowSnapshot {
    this.prune(now);
    const totalLoss = Number(this.entries.reduce((s, e) => s + e.amount, 0).toFixed(4));
    let hostileSum = 0;
    let lastNonDrowningDamageAt: number | null = null;
    let lastHostileDamageAt: number | null = null;
    for (const e of this.entries) {
      if (e.cause !== 'drowning' && (lastNonDrowningDamageAt === null || e.at > lastNonDrowningDamageAt)) {
        lastNonDrowningDamageAt = e.at;
      }
      if (isHostileDamageEvent(e)) {
        hostileSum += e.amount;
        if (lastHostileDamageAt === null || e.at > lastHostileDamageAt) {
          lastHostileDamageAt = e.at;
        }
      }
    }
    return {
      windowMs: this.windowMs,
      totalLoss,
      hostileLoss: Number(hostileSum.toFixed(4)),
      lastDamageAt: this.entries.length ? this.entries[this.entries.length - 1].at : null,
      lastNonDrowningDamageAt,
      lastHostileDamageAt,
      events: this.entries.map((e) => ({ ...e })),
    };
  }
}

export function buildThreatSample({
  scope = {},
  sampleAt = Date.now(),
  stopGeneration = 0,
  pose = null,
  pos = null,
  hp = 20,
  absorption = 0,
  food = 20,
  equipment = {},
  attributes = null,
  shield = { equipped: false, raised: false },
  weapon = { name: null, slot: null, cooldownMs: 250, attackSpeedAttr: null },
  damageWindow = { windowMs: 10_000, totalLoss: 0, lastDamageAt: null, events: [] },
  threats = [],
  projectiles = null,
  clouds = null,
  rawEntities = null,
  botEntityId = null,
  effects = null,
}: BuildThreatSampleOptions = {}): ThreatSample {
  const { armor, toughness } = computeArmorAndToughness(equipment, attributes);
  const normalizedThreats = Array.isArray(threats)
    ? threats.map((t) => (t && typeof t === 'object' && t.isRanged == null && isRangedThreatEntity(t) ? { ...t, isRanged: true } : t))
    : [];
  const sampledProjectiles = Array.isArray(projectiles)
    ? [...projectiles]
    : (rawEntities && pos ? sampleHostileProjectiles(rawEntities, pos, { botEntityId }) : []);
  const sampledClouds = Array.isArray(clouds)
    ? [...clouds]
    : (rawEntities && pos ? sampleHazardClouds(rawEntities, pos) : []);
  return {
    scope: { ...(scope ?? {}) },
    sampleAt,
    stopGeneration,
    pose,
    pos,
    hp,
    health: hp,
    absorption,
    food,
    armor,
    toughness,
    shield: {
      equipped: Boolean(shield?.equipped),
      raised: Boolean(shield?.raised),
    },
    weapon: {
      name: weapon?.name ?? null,
      slot: weapon?.slot ?? null,
      cooldownMs: weapon?.cooldownMs ?? 250,
      attackSpeedAttr: weapon?.attackSpeedAttr ?? null,
    },
    damageWindow,
    threats: normalizedThreats,
    projectiles: sampledProjectiles,
    clouds: sampledClouds,
    effects: readEntityStatusEffects(effects),
  };
}
