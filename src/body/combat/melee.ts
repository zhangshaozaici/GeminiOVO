import {
  canSweepSafely,
  isHostileEntity,
  isNonCombatEntity,
  isPlayerEntity,
  isProtectedFriendlyEntity,
  type SweepSafetyInput,
} from '../../policy/entity-policy.js';
import { itemDamageUsed } from '../world-query/tool-snapshot.js';
import { dist3d, entityPos, normalizeList } from './targeting.js';
import type {
  CombatEntityLike,
  CombatItemLike,
  EntitiesByNameLike,
  EntityCollectionLike,
  MeleeWeaponChoice,
} from './types.js';

export interface CheckMeleeSweepInput extends SweepSafetyInput {
  attacker?: CombatEntityLike | null;
  target?: CombatEntityLike | null;
  entities?: EntityCollectionLike;
  entitiesByName?: EntitiesByNameLike;
}

export interface ChooseMeleeWeaponOptions {
  avoidSweep?: boolean;
  held?: CombatItemLike | null;
  targetName?: string | null;
}

export interface AttackRechargeTrackerOptions {
  clock?: () => number;
  lastSwingAt?: number | null;
  lastEquipAt?: number | null;
}

export interface ObserveHeldWeaponInput {
  slot?: number | null;
  slotRev?: number | null;
  weaponName?: string | null;
  itemKey?: string | null;
  now?: number;
}

export interface ResolveKnockbackSettleOptions {
  confirmed?: boolean;
  cooldownMs?: number;
  isCreeper?: boolean;
  knockbackWaitMs?: number | null;
}

interface WeaponClassification {
  kind: 'sword' | 'axe' | 'trident' | 'tool';
  isWeapon: boolean;
  baseDamage: number;
  periodS: number;
}

interface WeaponCandidate {
  item: CombatItemLike;
  name: string;
  slot: number | null;
  kind: 'sword' | 'axe' | 'trident' | 'tool';
  isWeapon: boolean;
  score: number;
  isHeld: boolean;
  isHotbar: boolean;
}

function isProtectedBystander(entity: CombatEntityLike): boolean {
  return isProtectedFriendlyEntity(entity, { includeNeutralPack: true });
}

/**
 * Conservative vanilla 1.20.1 attack cooldown baselines in server ticks (50ms/tick).
 */
export const WEAPON_COOLDOWN_TICKS = Object.freeze({
  wooden_sword: 13,
  stone_sword: 13,
  golden_sword: 13,
  iron_sword: 13,
  diamond_sword: 13,
  netherite_sword: 13,
  wooden_axe: 25,
  stone_axe: 25,
  iron_axe: 23,
  golden_axe: 20,
  diamond_axe: 20,
  netherite_axe: 20,
  wooden_pickaxe: 17,
  stone_pickaxe: 17,
  golden_pickaxe: 17,
  iron_pickaxe: 17,
  diamond_pickaxe: 17,
  netherite_pickaxe: 17,
  wooden_shovel: 20,
  stone_shovel: 20,
  golden_shovel: 20,
  iron_shovel: 20,
  diamond_shovel: 20,
  netherite_shovel: 20,
  wooden_hoe: 20,
  golden_hoe: 20,
  stone_hoe: 10,
  iron_hoe: 7,
  diamond_hoe: 5,
  netherite_hoe: 5,
  trident: 19,
  bare: 5,
  default: 5,
});

const WEAPON_COOLDOWN_TABLE: Readonly<Record<string, number>> = WEAPON_COOLDOWN_TICKS;

/**
 * Resolves conservative attack cooldown in milliseconds for a weapon and optional attack-speed attribute.
 */
export function resolveAttackCooldownMs(
  weaponName: string | null | undefined,
  attackSpeedAttr?: number | null,
  minMs = 250,
): number {
  const baseTicks =
    typeof weaponName === 'string' && Object.hasOwn(WEAPON_COOLDOWN_TABLE, weaponName)
      ? WEAPON_COOLDOWN_TABLE[weaponName]
      : WEAPON_COOLDOWN_TICKS.default;
  const attrTicks =
    typeof attackSpeedAttr === 'number' && Number.isFinite(attackSpeedAttr) && attackSpeedAttr > 0
      ? Math.ceil(20 / attackSpeedAttr)
      : 0;
  const ticks = attrTicks > 0 ? attrTicks : baseTicks;
  return Math.max(minMs, ticks * 50);
}

function sameEntity(a: CombatEntityLike | null | undefined, b: CombatEntityLike | null | undefined): boolean {
  return a === b || (a?.id != null && a.id === b?.id) || (a?.uuid != null && a.uuid === b?.uuid);
}

/**
 * Checks melee sweep safety: always enforces the player friendly-fire guard (`player_in_sweep`)
 * and protects villagers/golems/tamed pets, while allowing swings when hostile mobs or wild mobs
 * stand nearby.
 */
export function checkMeleeSweep(args: CheckMeleeSweepInput = {}) {
  const players = canSweepSafely(args);
  const { attacker, attackerId, attackerPos, target, entitiesByName } = args;
  const p = args.targetPos ?? entityPos(target);
  const bystanderIds: Array<number | string | undefined> = [];
  for (const e of normalizeList(args.entities)) {
    if (
      !p ||
      !e ||
      e.isValid === false ||
      e.isSelf ||
      sameEntity(e, target) ||
      sameEntity(e, attacker) ||
      (attackerId != null && e.id === attackerId) ||
      isPlayerEntity(e) ||
      isNonCombatEntity(e) ||
      isHostileEntity(e, entitiesByName) ||
      !isProtectedBystander(e)
    ) {
      continue;
    }
    const q = entityPos(e);
    if (!q || (attackerPos && dist3d(attackerPos, q) >= 3)) continue;
    const width = 1 + ((target?.width ?? 0.6) + (e.width ?? 0.6)) / 2;
    if (
      Math.abs(q.x - p.x) <= width &&
      Math.abs(q.z - p.z) <= width &&
      q.y <= p.y + (target?.height ?? 1.8) + 0.25 &&
      q.y + (e.height ?? 1.8) >= p.y - 0.25
    ) {
      bystanderIds.push(e.id ?? e.uuid ?? e.name);
    }
  }
  const safe = players.safe && bystanderIds.length === 0;
  const reason = !players.safe
    ? 'player_in_sweep'
    : bystanderIds.length > 0
      ? 'protected_bystander_in_sweep'
      : null;
  return { ...players, bystanderIds, safe, reason };
}

const SWORD_DAMAGE: Readonly<Record<string, number>> = Object.freeze({
  netherite_sword: 8,
  diamond_sword: 7,
  iron_sword: 6,
  stone_sword: 5,
  wooden_sword: 4,
  golden_sword: 4,
});

const AXE_DAMAGE: Readonly<Record<string, number>> = Object.freeze({
  netherite_axe: 10,
  diamond_axe: 9,
  iron_axe: 9,
  stone_axe: 9,
  wooden_axe: 7,
  golden_axe: 7,
});

const TOOL_DAMAGE: Readonly<Record<string, number>> = Object.freeze({
  netherite_pickaxe: 6,
  diamond_pickaxe: 5,
  iron_pickaxe: 4,
  stone_pickaxe: 3,
  wooden_pickaxe: 2,
  golden_pickaxe: 2,
  netherite_shovel: 6.5,
  diamond_shovel: 5.5,
  iron_shovel: 4.5,
  stone_shovel: 3.5,
  wooden_shovel: 2.5,
  golden_shovel: 2.5,
});

const SWORD_PERIOD_S = 0.625;

function classifyMeleeWeapon(cleanName: string): WeaponClassification | null {
  if (Object.hasOwn(SWORD_DAMAGE, cleanName)) {
    return { kind: 'sword', isWeapon: true, baseDamage: SWORD_DAMAGE[cleanName], periodS: SWORD_PERIOD_S };
  }
  if (Object.hasOwn(AXE_DAMAGE, cleanName)) {
    return { kind: 'axe', isWeapon: true, baseDamage: AXE_DAMAGE[cleanName], periodS: WEAPON_COOLDOWN_TABLE[cleanName] * 0.05 };
  }
  if (cleanName === 'trident') {
    return { kind: 'trident', isWeapon: true, baseDamage: 9, periodS: WEAPON_COOLDOWN_TICKS.trident * 0.05 };
  }
  if (Object.hasOwn(TOOL_DAMAGE, cleanName)) {
    const baseDamage = TOOL_DAMAGE[cleanName];
    // Stone/iron/diamond/netherite pickaxes & shovels (damage >= 3) serve as emergency melee weapons
    // so a miner holding a pickaxe is never misclassified as helpless/unarmed.
    return { kind: 'tool', isWeapon: baseDamage >= 3, baseDamage, periodS: WEAPON_COOLDOWN_TABLE[cleanName] * 0.05 };
  }
  return null;
}

const UNDEAD_MOBS = new Set(['zombie', 'zombie_villager', 'husk', 'drowned', 'skeleton', 'stray', 'wither_skeleton', 'zombified_piglin', 'zoglin', 'phantom', 'wither', 'skeleton_horse', 'zombie_horse']);
const ARTHROPOD_MOBS = new Set(['spider', 'cave_spider', 'silverfish', 'endermite', 'bee']);

function meleeEnchantDamageBonus(item: CombatItemLike | null | undefined, targetName: string | null = null): number {
  if (!Array.isArray(item?.enchants)) return 0;
  let bonus = 0;
  const cleanTarget = typeof targetName === 'string' ? targetName.replace(/^minecraft:/, '') : '';
  for (const e of item.enchants) {
    const name = String(e?.name ?? e?.id ?? '').replace(/^minecraft:/, '');
    const lvl = Number(e?.lvl ?? e?.level ?? 1);
    if (!Number.isFinite(lvl) || lvl <= 0) continue;
    if (name === 'sharpness') bonus += 0.5 * lvl + 0.5;
    else if (name === 'smite' && UNDEAD_MOBS.has(cleanTarget)) bonus += 2.5 * lvl;
    else if (name === 'bane_of_arthropods' && ARTHROPOD_MOBS.has(cleanTarget)) bonus += 2.5 * lvl;
    else if (name === 'fire_aspect' && cleanTarget !== 'blaze' && cleanTarget !== 'zombified_piglin' && cleanTarget !== 'wither_skeleton' && cleanTarget !== 'magma_cube') bonus += 0.8 * lvl;
    else if (name === 'sweeping') bonus += 0.35 * lvl;
  }
  return bonus;
}

function isBetterWeaponCandidate(cand: WeaponCandidate, best: WeaponCandidate | null): boolean {
  if (!best) return true;
  if (cand.isWeapon !== best.isWeapon) return cand.isWeapon;
  const candPrimary = cand.kind !== 'tool';
  const bestPrimary = best.kind !== 'tool';
  if (candPrimary !== bestPrimary) return candPrimary;
  if (Math.abs(cand.score - best.score) > 1e-9) return cand.score > best.score;
  if (cand.isHeld !== best.isHeld) return cand.isHeld;
  if (cand.isHotbar !== best.isHotbar) return cand.isHotbar;
  const slotDiff = (cand.slot ?? Infinity) - (best.slot ?? Infinity);
  if (slotDiff !== 0) return slotDiff < 0;
  return cand.name.localeCompare(best.name) < 0;
}

/**
 * Selects the best melee weapon from inventory items.
 * When `avoidSweep` is true, excludes `*_sword` so melee attacks never trigger sweep damage onto nearby players or protected bystanders.
 */
export function chooseMeleeWeapon(
  items: readonly (CombatItemLike | null | undefined)[] = [],
  { avoidSweep = false, held = null, targetName = null }: ChooseMeleeWeaponOptions = {},
): MeleeWeaponChoice | null {
  if (!Array.isArray(items) || items.length === 0) return null;
  let best: WeaponCandidate | null = null;
  for (const item of items) {
    if (!item || typeof item.name !== 'string' || !item.name.length) continue;
    const count = item.count ?? 1;
    if (!Number.isFinite(count) || count <= 0) continue;
    const maxDurability = item.maxDurability;
    if (typeof maxDurability === 'number' && Number.isFinite(maxDurability)) {
      const used = typeof item.damage === 'number' && Number.isFinite(item.damage) ? Math.max(0, item.damage) : itemDamageUsed(item);
      if (maxDurability - used <= 0) continue;
    }

    const cleanName = item.name.replace(/^minecraft:/, '');
    const spec = classifyMeleeWeapon(cleanName);
    if (!spec) continue;
    if (avoidSweep && spec.kind === 'sword') continue;

    const damage = spec.baseDamage + meleeEnchantDamageBonus(item, targetName);
    if (damage <= 1) continue;
    const score = damage / spec.periodS;
    const slot = typeof item.slot === 'number' && Number.isInteger(item.slot) ? item.slot : null;
    const isHeld = item === held || (slot !== null && held?.slot != null && slot === held.slot);
    const isHotbar = slot !== null && slot >= 36 && slot <= 44;

    const cand: WeaponCandidate = {
      item,
      name: item.name,
      slot,
      kind: spec.kind,
      isWeapon: spec.isWeapon,
      score,
      isHeld,
      isHotbar,
    };
    if (isBetterWeaponCandidate(cand, best)) {
      best = cand;
    }
  }
  if (!best) return null;
  return {
    item: best.item,
    name: best.name,
    slot: best.slot,
    kind: best.kind,
    isWeapon: best.isWeapon,
    score: best.score,
    swap: !best.isHeld,
  };
}

/**
 * Tracks MC 1.20.1 vanilla attack strength recharge across BOTH swing timestamps AND
 * held weapon slot/revision transitions (`lastEquipAt` / `slotRevision`), so equipping
 * a weapon waits its full recharge instead of dealing ~20% uncharged damage.
 */
export class AttackRechargeTracker {
  clock: () => number;
  lastSwingAt: number | null;
  lastEquipAt: number | null;
  lastSlot: number | null;
  lastSlotRev: number | null;
  lastWeaponName: string | null;
  lastItemKey: string | null;
  _initialized: boolean;

  constructor({ clock = Date.now, lastSwingAt = null, lastEquipAt = null }: AttackRechargeTrackerOptions = {}) {
    this.clock = clock;
    this.lastSwingAt = typeof lastSwingAt === 'number' && Number.isFinite(lastSwingAt) ? lastSwingAt : null;
    this.lastEquipAt = typeof lastEquipAt === 'number' && Number.isFinite(lastEquipAt) ? lastEquipAt : null;
    this.lastSlot = null;
    this.lastSlotRev = null;
    this.lastWeaponName = null;
    this.lastItemKey = null;
    this._initialized = false;
  }

  observeHeld({ slot = null, slotRev = null, weaponName = null, itemKey = null, now = this.clock() }: ObserveHeldWeaponInput = {}): boolean {
    if (!this._initialized) {
      this._initialized = true;
      this.lastSlot = slot;
      this.lastSlotRev = slotRev;
      this.lastWeaponName = weaponName;
      this.lastItemKey = itemKey;
      return false;
    }
    const changed =
      slot !== this.lastSlot ||
      (slotRev != null && this.lastSlotRev != null && slotRev !== this.lastSlotRev) ||
      (itemKey != null && this.lastItemKey != null && itemKey !== this.lastItemKey) ||
      weaponName !== this.lastWeaponName;
    if (changed) {
      this.lastEquipAt = Number.isFinite(now) ? now : this.clock();
      this.lastSlot = slot;
      this.lastSlotRev = slotRev;
      this.lastWeaponName = weaponName;
      this.lastItemKey = itemKey;
      return true;
    }
    if (slotRev != null && this.lastSlotRev == null) this.lastSlotRev = slotRev;
    if (itemKey != null && this.lastItemKey == null) this.lastItemKey = itemKey;
    return false;
  }

  recordEquip({ slot = null, slotRev = null, weaponName = null, itemKey = null, now = this.clock() }: ObserveHeldWeaponInput = {}): number {
    this._initialized = true;
    this.lastSlot = slot;
    this.lastSlotRev = slotRev;
    this.lastWeaponName = weaponName;
    this.lastItemKey = itemKey;
    this.lastEquipAt = Number.isFinite(now) ? now : this.clock();
    return this.lastEquipAt;
  }

  recordSwing(now = this.clock()): number {
    this.lastSwingAt = Number.isFinite(now) ? now : this.clock();
    return this.lastSwingAt;
  }

  lastResetAt(): number {
    const s = this.lastSwingAt ?? -Infinity;
    const e = this.lastEquipAt ?? -Infinity;
    return Math.max(s, e);
  }

  remainingMs(weaponName: string | null | undefined, attackSpeedAttr: number | null = null, now = this.clock()): number {
    const resetAt = this.lastResetAt();
    if (!Number.isFinite(resetAt) || resetAt === -Infinity) return 0;
    const cdMs = resolveAttackCooldownMs(weaponName, attackSpeedAttr);
    const elapsed = Math.max(0, (Number.isFinite(now) ? now : this.clock()) - resetAt);
    return Math.max(0, cdMs - elapsed);
  }

  isReady(weaponName: string | null | undefined, attackSpeedAttr: number | null = null, now = this.clock()): boolean {
    return this.remainingMs(weaponName, attackSpeedAttr, now) <= 0;
  }
}

/**
 * Resolves bounded post-swing knockback settle wait without blindly adding 180ms on top
 * of already-confirmed hits or full weapon cooldown waits.
 */
export function resolveKnockbackSettleMs({
  confirmed = false,
  cooldownMs = 250,
  isCreeper = false,
  knockbackWaitMs = null,
}: ResolveKnockbackSettleOptions = {}): number {
  if (typeof knockbackWaitMs === 'number' && Number.isFinite(knockbackWaitMs) && knockbackWaitMs >= 0) {
    return Math.min(Math.max(0, cooldownMs), knockbackWaitMs);
  }
  if (confirmed) return 0;
  return isCreeper ? Math.min(180, cooldownMs) : Math.min(100, Math.round(cooldownMs * 0.25));
}
