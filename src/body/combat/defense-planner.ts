import { armorRank, armorSlotFor, DEFAULT_ENCHANT_WEIGHTS } from '../../contracts/index.js';
import { isDeflectableProjectile } from '../../policy/entity-policy.js';
import { ARMOR_STATS } from '../world-query/threat-sample.js';
import { itemDamageUsed } from '../world-query/tool-snapshot.js';
import { escapeHeading, escapeRisk, laneObstruction, planFootwork, verifiedStep } from './footwork.js';
import { chooseMeleeWeapon } from './melee.js';
import {
  assessImpactPressure, assessSurvivalMargin, buildCombatSnapshot, canCancelFuse, COMBAT_TICK_MS,
  creeperBlastDamage, dist3d, imminentImpacts, isRecentAttacker, projectileImpact, targetKeyOf,
  type CombatSnapshotInput,
} from './targeting.js';
import type {
  ActiveEatState,
  ArmorSlotName,
  ArmorUpgradeChoice,
  CombatContact,
  CombatDecision,
  CombatEmergency,
  CombatEpisodeStore,
  CombatImpact,
  CombatItemLike,
  CombatKit,
  CombatSnapshot,
  CombatTerrainLike,
  CreeperFuseContact,
  EquipmentEntryLike,
  EquipmentMapLike,
  FootworkPlan,
  FootworkStep,
  ImpactPressure,
  StepContext,
  StepEvaluator,
  UnreachableCacheLike,
  Vec3Like,
} from './types.js';

export interface ChooseBetterArmorOptions {
  dimension?: string | null;
  preserveNetherGold?: boolean;
  allowBindingCurse?: boolean;
  allowReplaceElytra?: boolean;
  allowReplacePumpkin?: boolean;
  allowBroken?: boolean;
}

export interface EvaluateCombatEatPreemptionInput {
  activeEat?: ActiveEatState | null;
  snapshot: CombatSnapshot;
  hazard?: unknown;
  terrain?: CombatTerrainLike | null;
  now: number;
  impacts?: readonly CombatImpact[] | null;
  step?: FootworkStep | null;
}

export interface DecideCombatInput {
  snapshot: CombatSnapshot;
  target?: CombatContact | null;
  terrain?: CombatTerrainLike | null;
  stepEvaluator?: StepEvaluator;
  inside?: (pos: Vec3Like) => boolean;
  velocity?: Vec3Like | null;
  yaw?: number;
  cooldownMs?: number;
  committed?: FootworkStep | null;
  recovering?: boolean;
  postStrike?: boolean;
  ranged?: boolean;
  kit?: CombatKit | null;
  equipped?: boolean;
  canEat?: boolean;
  inWater?: boolean;
  onGround?: boolean;
  airSupply?: number | null;
  escapeInside?: (pos: Vec3Like) => boolean;
  episodeStore?: CombatEpisodeStore | null;
  unreachableCache?: UnreachableCacheLike | null;
  focusLocked?: boolean;
  approachBlocked?: boolean;
  primaryUnreachable?: boolean;
  unreachableTargetKeys?: ReadonlySet<string> | readonly string[] | null;
  defensiveEditAllowance?: number;
  chargingRanged?: boolean;
  shieldAvailable?: boolean;
  shieldWarmMs?: number;
  retreatBlocked?: boolean;
  hasCombatLease?: boolean;
}

export interface PlanTacticalDefenseInput extends CombatSnapshotInput {
  encounterDecision?: CombatDecision | null;
  shieldCooldownMs?: number;
  hasShieldInBag?: boolean;
  shieldSlot?: number | null;
  items?: readonly (CombatItemLike | null | undefined)[];
  dimension?: string | null;
  stepEvaluator?: StepEvaluator;
  inside?: (pos: Vec3Like) => boolean;
  yaw?: number;
  cooldownMs?: number;
  committed?: FootworkStep | null;
  recovering?: boolean;
  postStrike?: boolean;
  ranged?: boolean;
  kit?: CombatKit | null;
  equipped?: boolean;
  canEat?: boolean;
  inWater?: boolean;
  onGround?: boolean;
  airSupply?: number | null;
  escapeInside?: (pos: Vec3Like) => boolean;
  episodeStore?: CombatEpisodeStore | null;
  unreachableCache?: UnreachableCacheLike | null;
  focusLocked?: boolean;
  defensiveEditAllowance?: number;
  chargingRanged?: boolean;
  retreatBlocked?: boolean;
  hasCombatLease?: boolean;
}

export interface TacticalDefensePlan {
  action: string;
  reason: string | null | undefined;
  targetId: number | string | null;
  decision: CombatDecision;
  holdMs?: number;
  urgent?: boolean;
  to?: Vec3Like | null;
  awayFrom?: Vec3Like | null;
  slot?: number | null;
  equipSlot?: ArmorSlotName;
  name?: string;
  item?: CombatItemLike;
  score?: number;
  currentScore?: number;
  delta?: number;
}

interface ArmorStatEntry {
  armor: number;
  toughness: number;
  durability: number;
}

const EQUIP_ALIASES: Readonly<Record<string, ArmorSlotName>> = {
  head: 'head',
  helmet: 'head',
  torso: 'torso',
  chest: 'torso',
  chestplate: 'torso',
  legs: 'legs',
  leggings: 'legs',
  feet: 'feet',
  boots: 'feet',
};

function readMaxDurability(item: CombatItemLike | null | undefined, stats: ArmorStatEntry | null | undefined): number | null {
  if (typeof item?.maxDurability === 'number' && Number.isFinite(item.maxDurability)) return item.maxDurability;
  if (typeof stats?.durability === 'number' && Number.isFinite(stats.durability)) return stats.durability;
  return null;
}

function isBrokenArmor(item: CombatItemLike | null | undefined, stats: ArmorStatEntry | null | undefined): boolean {
  if (!item) return true;
  if (typeof item.durability === 'number' && Number.isFinite(item.durability) && item.durability <= 0) return true;
  if (typeof item.remainingDurability === 'number' && Number.isFinite(item.remainingDurability) && item.remainingDurability <= 0) return true;
  const maxDur = readMaxDurability(item, stats);
  const used = itemDamageUsed(item);
  if (maxDur != null && used != null && used >= maxDur) return true;
  return false;
}

export function hasBindingCurse(item: CombatItemLike | null | undefined): boolean {
  if (!item || typeof item !== 'object') return false;
  const enchants = Array.isArray(item.enchants) ? item.enchants : [];
  return enchants.some((e) => String(e?.name ?? e?.id ?? '').replace(/^minecraft:/, '') === 'binding_curse');
}

function isGoldenArmorName(name: string | null | undefined): boolean {
  return typeof name === 'string' && /^golden_(?:helmet|chestplate|leggings|boots)$/.test(name.replace(/^minecraft:/, ''));
}

export function scoreArmorItem(item: CombatItemLike | null | undefined): number {
  if (!item?.name) return -Infinity;
  const stats = ARMOR_STATS[item.name] ?? null;
  const points = Number(item.armorPoints ?? stats?.armor ?? 0);
  const toughness = Number(item.armorToughness ?? stats?.toughness ?? 0);
  const rank = armorRank(item.name);
  let enchantBonus = 0;
  if (Array.isArray(item.enchants)) {
    for (const e of item.enchants) {
      const name = String(e?.name ?? e?.id ?? '').replace(/^minecraft:/, '');
      const lvl = Math.max(1, Number(e?.lvl ?? e?.level ?? 1) || 1);
      const weight = Object.hasOwn(DEFAULT_ENCHANT_WEIGHTS, name) ? DEFAULT_ENCHANT_WEIGHTS[name] : 4;
      if (weight < 0) {
        enchantBonus += weight;
      } else if (name === 'protection') {
        enchantBonus += lvl * 1.15;
      } else if (name === 'blast_protection' || name === 'fire_protection' || name === 'projectile_protection') {
        enchantBonus += lvl * 0.45;
      } else {
        enchantBonus += (weight / 20) * Math.sqrt(lvl);
      }
    }
  }
  return points + toughness * 0.25 + rank * 0.1 + enchantBonus;
}

function normalizeEquippedItem(raw: EquipmentEntryLike): CombatItemLike | null {
  if (!raw) return null;
  if (typeof raw === 'string') return { name: raw };
  return typeof raw === 'object' ? raw : null;
}

function readEquipmentKey(equipment: EquipmentMapLike | Record<string, unknown>, key: string): EquipmentEntryLike {
  if (key in equipment) {
    const val = (equipment as Record<string, unknown>)[key];
    if (typeof val === 'string') return val;
    if (val !== null && typeof val === 'object') return val as CombatItemLike;
  }
  return undefined;
}

export function readEquippedForSlot(equipment: EquipmentMapLike | Record<string, unknown> | null | undefined, equipSlot: string): CombatItemLike | null {
  if (!equipment || typeof equipment !== 'object') return null;
  const canonicalSlot = EQUIP_ALIASES[equipSlot] ?? equipSlot;
  const direct = readEquipmentKey(equipment, canonicalSlot);
  if (direct) return normalizeEquippedItem(direct);
  for (const [alias, canonical] of Object.entries(EQUIP_ALIASES)) {
    if (canonical === canonicalSlot) {
      const val = readEquipmentKey(equipment, alias);
      if (val) return normalizeEquippedItem(val);
    }
  }
  return null;
}

export const usableArmor = (item: CombatItemLike | null | undefined): boolean => Boolean(
  item?.name && (item.count ?? 1) > 0 && ARMOR_STATS[item.name] && !isBrokenArmor(item, ARMOR_STATS[item.name]),
);

/**
 * Selects the highest-value armor upgrade from `items` compared against `equipment`,
 * preserving elytra, carved_pumpkin, occupied offhand, and rejecting 0-durability items.
 */
export function chooseBetterArmor(
  items: readonly (CombatItemLike | null | undefined)[] = [],
  equipment: EquipmentMapLike | Record<string, unknown> | null | undefined = {},
  opts: ChooseBetterArmorOptions = {},
): ArmorUpgradeChoice | null {
  let best: ArmorUpgradeChoice | null = null;
  const dim = typeof opts.dimension === 'string' ? opts.dimension.replace(/^minecraft:/, '') : '';
  const preserveNetherGold = opts.preserveNetherGold === true || dim === 'the_nether';
  const wornGoldSlots = new Set<string>();
  if (preserveNetherGold) {
    for (const s of ['head', 'torso', 'legs', 'feet'] as const) {
      const eq = readEquippedForSlot(equipment, s);
      if (eq && isGoldenArmorName(eq.name)) wornGoldSlots.add(s);
    }
  }

  for (const item of items ?? []) {
    if (!item?.name || (item.count ?? 1) <= 0) continue;
    const rawSlot = armorSlotFor(item.name);
    if (rawSlot !== 'head' && rawSlot !== 'torso' && rawSlot !== 'legs' && rawSlot !== 'feet') continue;
    const equipSlot: ArmorSlotName = rawSlot;

    const current = readEquippedForSlot(equipment, equipSlot);
    if (current && hasBindingCurse(current)) continue;
    if (hasBindingCurse(item) && !opts.allowBindingCurse) continue;
    if (current?.name === 'elytra' && !opts.allowReplaceElytra) continue;
    if (equipSlot === 'head' && current?.name === 'carved_pumpkin' && !opts.allowReplacePumpkin) continue;
    if (preserveNetherGold && wornGoldSlots.size === 1 && wornGoldSlots.has(equipSlot) && !isGoldenArmorName(item.name)) {
      continue;
    }

    const stats = ARMOR_STATS[item.name] ?? null;
    if (!opts.allowBroken && isBrokenArmor(item, stats)) continue;

    const candScore = scoreArmorItem(item);
    const curScore = current ? scoreArmorItem(current) : -1;
    const delta = candScore - curScore;
    if (delta <= 0) continue;

    if (!best || delta > best.delta || (delta === best.delta && candScore > best.score)) {
      best = {
        slot: item.slot ?? null,
        equipSlot,
        name: item.name,
        item,
        score: candScore,
        currentScore: curScore,
        delta,
      };
    }
  }

  return best;
}

const LOW_HP = 8;
const HEAVY_IMPACT_DAMAGE = 10;
export const RECOVERED_HP = 16;
const SPRINT_FOOD = 7;
const ITEM_USE_SPEED = 0.2 * 4.3;
export const COMBAT_EAT_MS = 1600;
export const SHIELD_WARMUP_MS = 5 * COMBAT_TICK_MS;
const TACTIC_PROGRESS_MS = 10 * COMBAT_TICK_MS;
// Ledge reachability is live: a descent or opened lane can make re-engagement safe.
const SURVIVAL_REASONS = new Set(['undergeared', 'low_hp', 'survival_margin_low', 'crossfire_or_swarm']);
const observationDecisions = new WeakMap<object, CombatDecision>();

export const decisionForObservation = (sample: object | null | undefined): CombatDecision | undefined =>
  sample ? observationDecisions.get(sample) : undefined;
export const rememberCombatDecision = <T extends CombatDecision>(sample: object | null | undefined, decision: T): T => {
  if (sample) observationDecisions.set(sample, decision);
  return decision;
};
export const isEscapeDisposition = (d: string | null | undefined): boolean => d === 'take_cover' || d === 'break_contact';

function needsRecovery(snapshot: CombatSnapshot, recovering: boolean, canEat = true): boolean {
  const lowThreshold = typeof snapshot.lowHpThreshold === 'number' && Number.isFinite(snapshot.lowHpThreshold)
    ? snapshot.lowHpThreshold
    : LOW_HP;
  if (snapshot.hp <= lowThreshold) return true;
  if (recovering && snapshot.hp < RECOVERED_HP && (canEat || snapshot.food >= 18)) return true;
  if (!canEat) return false;
  return snapshot.food < SPRINT_FOOD;
}

const PASSIVE_DOT_CAUSES = new Set(['drowning', 'fire', 'on_fire', 'in_fire', 'poison', 'magic', 'wither']);

function isHurtByRecentHostile(snapshot: CombatSnapshot, hostileContacts: readonly CombatContact[]): boolean {
  if (hostileContacts.some((c) => c.dist <= 12 && isRecentAttacker(c.entity, snapshot.recentAttackers, snapshot.now))) {
    return true;
  }
  const dw = snapshot.damageWindow;
  if (!dw || (dw.totalLoss ?? 0) <= 0) return false;
  const lastAt = dw.lastNonDrowningDamageAt ?? dw.lastDamageAt ?? null;
  if (lastAt == null || !Number.isFinite(lastAt) || snapshot.now - lastAt > 6000) return false;
  if (Array.isArray(dw.events) && dw.events.length > 0) {
    return dw.events.some((e) => snapshot.now - e.at <= 6000 && (!e.cause || !PASSIVE_DOT_CAUSES.has(e.cause)));
  }
  return true;
}

export function canReplaceOffhandWithShield(
  offhand: EquipmentEntryLike | unknown,
  hasCrossbow = false,
): boolean {
  const item = typeof offhand === 'string'
    ? { name: offhand }
    : (offhand !== null && typeof offhand === 'object' ? (offhand as CombatItemLike) : null);
  if (!item?.name) return true;
  if (item.name === 'totem_of_undying' || item.name === 'shield') return false;
  if (item.name === 'firework_rocket' && hasCrossbow) return false;
  return true;
}

export function evaluateCombatEatPreemption({
  activeEat,
  snapshot,
  hazard,
  terrain,
  now,
  impacts,
  step,
}: EvaluateCombatEatPreemptionInput): { preempt: boolean; reason: string } {
  if (!activeEat || now > activeEat.until) return { preempt: true, reason: 'eat_window_expired' };
  if (hazard) return { preempt: true, reason: 'fatal_hazard' };
  const effects = snapshot.effects ?? {};
  const hasPassiveDotEffect = Boolean(effects.poison || effects.wither || snapshot.isOnFire);
  const recent = snapshot.damageWindow.events?.some((e) => {
    if (e.at <= activeEat.startedAt) return false;
    if (e.cause && PASSIVE_DOT_CAUSES.has(e.cause)) return false;
    if (e.sourceId == null && hasPassiveDotEffect && (e.amount ?? 0) <= 2.5) return false;
    return true;
  });
  const impact = (impacts ?? imminentImpacts(snapshot, terrain)).find((i) =>
    i.ms <= activeEat.until - now && !stepBeatsImpact(step, i, snapshot, terrain));
  const reason = recent ? 'damage_during_eat' : impact?.kind;
  return { preempt: Boolean(reason), reason: reason ?? 'eat_window_stable' };
}

function safeToEat(footwork: FootworkPlan, impacts: readonly CombatImpact[]): boolean {
  const e = footwork.hold.exposure;
  return footwork.supported && !e.ranged && e.clearance > 3 &&
    !impacts.some((i) => i.ms <= COMBAT_EAT_MS);
}

function stepBeatsImpact(
  step: FootworkStep | null | undefined,
  impact: CombatImpact,
  snapshot: CombatSnapshot,
  terrain?: CombatTerrainLike | null,
): boolean {
  if (!step?.keys.length || !snapshot.pos) return false;
  if (impact.kind === 'projectile') {
    return !projectileImpact(impact.source.projectile, step.pos, terrain, snapshot.pos, step.travelMs, snapshot.velocity);
  }
  const f = Math.min(1, impact.ms / step.travelMs);
  const { x, y, z } = snapshot.pos;
  const p = { x: x + (step.pos.x - x) * f, y: y + (step.pos.y - y) * f, z: z + (step.pos.z - z) * f };
  if (impact.kind === 'melee') return dist3d(p, impact.source.pos) > impact.source.profile.reach;
  if (impact.kind === 'creeper_fuse') {
    return canCancelFuse(impact.source, p, terrain) || creeperBlastDamage(impact.source, p, terrain) === 0;
  }
  return false;
}

function sameShieldArc(origin: Vec3Like | null | undefined, face: Vec3Like | null | undefined, from: Vec3Like): boolean {
  if (!origin || !face) return false;
  const dx = origin.x - from.x, dz = origin.z - from.z, fx = face.x - from.x, fz = face.z - from.z;
  return dx * fx + dz * fz > 0;
}

function chooseResponse({
  snapshot,
  pressure,
  footwork,
  terrain,
  shieldAvailable,
  shieldWarmMs,
  face,
  fuseRun: coveredFuse,
}: {
  snapshot: CombatSnapshot;
  pressure: ImpactPressure;
  footwork: FootworkPlan;
  terrain?: CombatTerrainLike | null;
  shieldAvailable: boolean;
  shieldWarmMs: number;
  face: Vec3Like | null | undefined;
  fuseRun: CombatImpact | null;
}): { emergency: CombatEmergency | null; controlled: boolean } {
  const pos = snapshot.pos!;
  const hp = snapshot.hp + snapshot.absorption;
  const hazardousFuse = pressure.nearby.find((i) => i.kind === 'creeper_fuse' && i.damage >= HEAVY_IMPACT_DAMAGE) ?? null;
  const heavyProjectile = pressure.nearby.find((i) =>
    i.kind === 'projectile' && (i.damage >= HEAVY_IMPACT_DAMAGE || i.damage >= hp * 0.45 || i.source.projectile.name === 'fireball' || i.source.projectile.name === 'wither_skull')) ?? null;
  const lethal = pressure.lethalImpact;
  const primaryCandidate = [lethal, hazardousFuse, heavyProjectile]
    .filter((i): i is CombatImpact => i !== null)
    .sort((a, b) => a.ms - b.ms)[0] ?? null;
  const serious = primaryCandidate;
  if (!serious) return { emergency: null, controlled: false };
  const burst = pressure.nearby.filter((i) => i.ms <= serious.ms);
  const shieldResidual = burst.reduce((sum, i) => sum +
    (i.blockable && i.ms >= shieldWarmMs && sameShieldArc(i.source.pos, serious.source.pos, pos) ? 0 : i.damage), 0);
  const canBlock = shieldAvailable && serious.blockable && serious.ms >= shieldWarmMs && shieldResidual < hp;
  const blockMs = canBlock ? shieldWarmMs + COMBAT_TICK_MS : Infinity;
  const survives = (step: FootworkStep) => burst.reduce((sum, i) => sum +
    (i === coveredFuse || stepBeatsImpact(step, i, snapshot, terrain) ? 0 : i.damage), 0) < hp &&
    (serious.kind !== 'creeper_fuse' || serious === coveredFuse || stepBeatsImpact(step, serious, snapshot, terrain));
  const escape = [footwork.exit, ...footwork.exits].find((step): step is FootworkStep => Boolean(step && survives(step))) ?? null;
  const stepMs = escape?.travelMs ?? Infinity;
  const responseMs = Math.min(blockMs, stepMs);
  const emergency: CombatEmergency | null = serious.ms <= (Number.isFinite(responseMs) ? responseMs : SHIELD_WARMUP_MS + COMBAT_TICK_MS)
    ? { ...serious, escape, canBlock, responseMs, burstDamage: pressure.burstDamage } : null;
  const blockedDamage = burst.reduce((sum, i) => sum +
    (i.blockable && i.ms >= shieldWarmMs && sameShieldArc(i.source.pos, face, pos) ? 0 : i.damage), 0);
  const controlled = Boolean(
    survives(footwork.step) ||
    escape ||
    (canBlock && blockedDamage < hp &&
      (serious.kind !== 'creeper_fuse' || (serious.ms >= shieldWarmMs && sameShieldArc(serious.source.pos, face, pos))))
  );
  return { emergency, controlled };
}

function fuseRun(
  impact: { kind: 'creeper_fuse'; ms: number; damage: number; source: CreeperFuseContact; blockable: boolean },
  footwork: FootworkPlan,
  ctx: StepContext,
  snapshot: CombatSnapshot,
): FootworkStep | null {
  const { from, terrain, sprint } = ctx;
  let best: FootworkStep | null = null, bestMargin = -Infinity;
  const candidates: FootworkStep[] = [footwork.step, ...footwork.exits];
  const velocity = ctx.velocity;
  const carrySpeed = Math.hypot(velocity?.x ?? 0, velocity?.z ?? 0);
  if (velocity && carrySpeed > 0.06) {
    const heading = Math.atan2(-velocity.x, -velocity.z);
    const to = { x: from.x - Math.sin(heading), y: from.y, z: from.z - Math.cos(heading) };
    const step = verifiedStep(ctx, to, 'fuse_exit');
    if (step) candidates.unshift({ ...step, side: 'advance', offset: 0, keys: ['forward'], yaw: heading,
      travelMs: 1000 / (sprint ? 5.6 : 4.3) });
  }
  for (const step of candidates) {
    const dx = step.pos.x - from.x, dz = step.pos.z - from.z;
    const length = Math.hypot(dx, dz);
    if (!length) continue;
    const carry = ((ctx.velocity?.x ?? 0) * dx + (ctx.velocity?.z ?? 0) * dz) / length;
    const distance = Math.max(0, (impact.ms - COMBAT_TICK_MS) * (sprint ? 5.6 : 4.3) / 1000 -
      Math.max(0, 0.15 - carry) * 1.3);
    const f = distance / length;
    const to = { x: from.x + f * (step.pos.x - from.x), y: step.pos.y, z: from.z + f * (step.pos.z - from.z) };
    const lane = verifiedStep(ctx, to, 'fuse_exit');
    if (!lane || laneObstruction(snapshot, from, lane.pos, impact.ms)) continue;
    const cancels = canCancelFuse(impact.source, lane.pos, terrain);
    if (!cancels && creeperBlastDamage(impact.source, lane.pos, terrain) !== 0) continue;
    const margin = (cancels ? 16 : 0) + dist3d(impact.source.pos, lane.pos) + Math.max(0, carry);
    if (margin > bestMargin) { best = step; bestMargin = margin; }
  }
  return best;
}

function decideCombatTick({
  snapshot, target = snapshot.contacts.find((c) => c.los), terrain, stepEvaluator, inside, velocity, yaw = 0,
  cooldownMs = 0, committed = null, recovering = false, postStrike = false, ranged = false,
  kit, equipped = kit?.equipped ?? Boolean(snapshot.armor || snapshot.shieldEquipped ||
    chooseMeleeWeapon([snapshot.weapon])?.isWeapon), canEat = false, inWater = false, onGround = true,
  airSupply = 300, escapeInside, episodeStore, unreachableCache, focusLocked = false,
  approachBlocked, primaryUnreachable, unreachableTargetKeys, defensiveEditAllowance = 0, chargingRanged = false,
  shieldAvailable = snapshot.shieldEquipped, shieldWarmMs = snapshot.shieldRaised ? 0 : SHIELD_WARMUP_MS,
  retreatBlocked = false,
}: DecideCombatInput): CombatDecision {
  const impacts = imminentImpacts(snapshot, terrain);
  const pressure = assessImpactPressure(snapshot, impacts, undefined, shieldAvailable);
  const survivalMargin = assessSurvivalMargin({ snapshot, kit, target: target?.entity, unreachableCache,
    approachBlocked, primaryUnreachable, unreachableTargetKeys });
  const fuse = impacts.find((i): i is Extract<CombatImpact, { kind: 'creeper_fuse' }> => i.kind === 'creeper_fuse');
  const projectile = impacts.find((i): i is Extract<CombatImpact, { kind: 'projectile' }> => i.kind === 'projectile');
  const urgentMelee = impacts.find((i): i is Extract<CombatImpact, { kind: 'melee' }> => i.kind === 'melee' && i.ms <= SHIELD_WARMUP_MS + COMBAT_TICK_MS);
  const swarm = pressure.melee.filter((c) => c.dist - c.profile.reach <= 0.85 * c.profile.closingSpeed).length >= 2;
  const recover = needsRecovery(snapshot, recovering, canEat);
  const sawDanger = Boolean(pressure.nearby.length || pressure.ranged.length || pressure.melee.length ||
    snapshot.contacts.some((c) => c.threatLos && c.fuse && c.dist <= 6));
  const hostileContacts = snapshot.contacts.filter((c) => !c.huntOnly);
  const threats = hostileContacts.map((c) => targetKeyOf(c.entity));
  const failedFight = episodeStore?.failedTactics.get('fight');
  const failedRoute = episodeStore?.lastDisposition != null ? episodeStore.failedTactics.get(episodeStore.lastDisposition) : undefined;
  const retreatReason = episodeStore?.tacticStartExposure?.reason ?? failedRoute?.reason ?? null;
  const priorThreats = episodeStore?.tacticStartExposure?.threats ?? failedRoute?.threats;
  const rawUnarmed = !(target?.huntOnly && !sawDanger) && (!equipped || Boolean(kit && !kit.hasWeapon && !kit.armorPoints));
  // Approved product rule: when unarmed/tool-only vs 1-2 regular mobs or fast/teleporting chasers,
  // counter-attack when already taking hits or cornered/retreat-blocked; when unhurt and not blocked,
  // prefer clean avoidance instead of charging in.
  const regularMobPack = hostileContacts.length > 0 && hostileContacts.length <= 2 &&
    !hostileContacts.some((c) => Boolean(c.fuse?.active) || c.profile.axeBreaker || c.profile.sonicBoom || (c.profile.rawHit >= 7 && c.entity.name !== 'enderman' && c.profile.closingSpeed < 4.0));
  const closeAttacker = hostileContacts.some((c) => c.dist <= 5.5 && (c.los || isRecentAttacker(c.entity, snapshot.recentAttackers, snapshot.now)));
  const hurtByHostile = isHurtByRecentHostile(snapshot, hostileContacts);
  const hasEnderman = hostileContacts.some((c) => c.entity.name === 'enderman' && c.dist <= 5.5);
  const hasFastChaser = hostileContacts.length > 0 && hostileContacts.length <= 2 &&
    !hostileContacts.some((c) => Boolean(c.fuse?.active) || c.profile.axeBreaker || c.profile.sonicBoom || (c.profile.rawHit >= 10 && c.entity.name !== 'enderman')) &&
    hostileContacts.some((c) => (c.entity.name === 'enderman' || c.profile.closingSpeed >= 4.0) && c.dist <= 5.5);
  const standAndFightChaser = Boolean(
    hasFastChaser &&
    !recover &&
    !pressure.outmatched &&
    !swarm &&
    !survivalMargin.primaryUnreachable &&
    !snapshot.effects?.poison &&
    !snapshot.effects?.wither &&
    (snapshot.hp >= 14 || (snapshot.hp > LOW_HP && hasEnderman)) &&
    (equipped || hurtByHostile) &&
    (kit ? (kit.armorPoints > 0 || hasEnderman) : true),
  );
  const stillWithdrawing = !standAndFightChaser &&
    isEscapeDisposition(episodeStore?.lastDisposition) &&
    retreatReason != null &&
    SURVIVAL_REASONS.has(retreatReason) &&
    Boolean(priorThreats?.some((key) => threats.includes(key))) &&
    !(equipped && (kit?.armorPoints ?? 0) >= 8 && snapshot.hp >= RECOVERED_HP && !recover && !pressure.outmatched && !survivalMargin.shouldRetreat);
  const canSelfDefendUnarmed = rawUnarmed && regularMobPack && !survivalMargin.primaryUnreachable &&
    (!survivalMargin.shouldRetreat || standAndFightChaser) &&
    !pressure.outmatched && !recover && (retreatBlocked || (hurtByHostile && closeAttacker &&
      (!stillWithdrawing || hostileContacts.some((c) => c.dist <= 4.0))));
  const unarmed = rawUnarmed && !canSelfDefendUnarmed;
  const activeWithdrawing = stillWithdrawing && (retreatReason !== 'undergeared' || unarmed);
  const effectiveMarginRetreat = survivalMargin.shouldRetreat && !standAndFightChaser;
  const abandon = unarmed || recover || effectiveMarginRetreat || pressure.outmatched ||
    activeWithdrawing || Boolean(failedFight && failedFight.until > snapshot.now);
  const escaping = (abandon && sawDanger) || (inWater && (airSupply ?? 300) <= 80);
  const spacing = escaping || Boolean(fuse) || postStrike || projectile?.blockable === false || recover ||
    (swarm && cooldownMs > 0);
  if (!focusLocked && !ranged && pressure.melee.length >= 2) {
    const near = pressure.melee.filter((c) => {
      const k = targetKeyOf(c.entity);
      return k == null || !survivalMargin.unreachableTargetKeys.has(k);
    }).sort((a, b) => a.dist - b.dist)[0];
    if (near && (!target || near.reach <= snapshot.attackReach &&
        (target.reach > snapshot.attackReach || near.dist + .65 < target.dist))) target = near;
  }
  const lateFuse = Boolean(fuse && fuse.ms <= SHIELD_WARMUP_MS + 4 * COMBAT_TICK_MS);
  const danger: CombatImpact | undefined = (lateFuse || (fuse && fuse.ms <= (projectile?.ms ?? Infinity)))
    ? fuse
    : projectile ?? fuse ?? urgentMelee;
  const drawing = pressure.ranged.find((c) => c.drawing && !c.profile.unblockable);
  const face = danger?.source.pos ?? drawing?.pos ?? target?.pos;
  const hasBlockableRanged = pressure.ranged.some((c) => !c.profile.unblockable);
  const guardingArcher = Boolean(
    !swarm && (
      drawing ||
      Boolean(projectile?.blockable) ||
      (snapshot.shieldRaised && hasBlockableRanged && pressure.ranged[0].dist > snapshot.attackReach && snapshot.projectiles.length > 0)
    )
  );
  const meleeInStrikeRange = pressure.melee.length === 1 && pressure.melee.some((c) =>
    !c.profile.unblockable && !c.profile.axeBreaker && c.dist <= Math.min(2.4, c.profile.reach + 0.65));
  const meleeRechargeGuard = Boolean(
    !swarm &&
    !postStrike &&
    cooldownMs > 200 &&
    (cooldownMs > SHIELD_WARMUP_MS || snapshot.shieldRaised) &&
    meleeInStrikeRange &&
    (!target || target.entity.name !== 'creeper')
  );
  const blockableDanger = Boolean(danger?.blockable && (danger !== fuse || lateFuse) &&
    (!swarm || (danger === urgentMelee && !projectile)));
  const withdrawalShield = Boolean(
    escaping &&
    (blockableDanger || guardingArcher || (!swarm && hasBlockableRanged) || Boolean(!swarm && urgentMelee?.blockable) || retreatBlocked)
  );
  const reangleWithShield = Boolean(failedFight && failedFight.until > snapshot.now && !unarmed && !recover && !survivalMargin.shouldRetreat &&
    !pressure.outmatched && snapshot.shieldRaised && guardingArcher);
  let shield = shieldAvailable && Boolean(
    lateFuse ||
    blockableDanger ||
    guardingArcher ||
    meleeRechargeGuard ||
    withdrawalShield ||
    reangleWithShield
  );
  const effects = snapshot.effects ?? {};
  const sprint = snapshot.food >= SPRINT_FOOD && !inWater && !effects.blindness;
  const deflectTarget = (snapshot.projectiles ?? []).find((p) => {
    if (p?.id == null || !isDeflectableProjectile(p)) return false;
    const d = typeof p.dist === 'number' && Number.isFinite(p.dist) ? p.dist : (snapshot.pos && p.pos ? dist3d(snapshot.pos, p.pos) : Infinity);
    if (d > 4.5) return false;
    const imp = impacts.find((i) => i.kind === 'projectile' && i.source.projectile === p);
    const speed = p.velocity ? Math.hypot(p.velocity.x ?? 0, p.velocity.y ?? 0, p.velocity.z ?? 0) : 0;
    const eta = typeof p.etaMs === 'number' && Number.isFinite(p.etaMs) ? p.etaMs : (imp ? imp.ms : (speed > 0.05 ? Math.round((d / speed) * 50) : 9999));
    return eta <= 900;
  }) ?? null;
  const rangedStandoff = Boolean(ranged && target?.entity.name === 'witch');

  const core = {
    snapshot,
    target,
    kit,
    recover,
    face,
    impacts,
    pressure,
    survivalMargin,
    sawDanger,
    threats,
    tacticDistance: rangedStandoff && target ? Math.max(0, 10.5 - target.dist, target.dist - 12) : target?.reach,
    recharging: cooldownMs > 0 && target != null && target.reach <= snapshot.attackReach + 1.5,
    chargingRanged,
  };
  if (!snapshot.pos) {
    return {
      ...core,
      disposition: abandon ? 'none' : target ? 'fight' : 'none',
      shield,
      emergency: null,
      controlled: false,
      action: 'hold',
    };
  }
  const retreat = escaping || Boolean(fuse);
  const stepCtx: StepContext = { from: snapshot.pos, terrain, stepEvaluator, inside: retreat ? escapeInside : inside, velocity, sprint };
  const options = {
    snapshot,
    target,
    facing: face,
    terrain,
    stepEvaluator,
    inside: stepCtx.inside,
    velocity,
    yaw,
    phase: retreat ? 'escape' : spacing ? 'space' : 'engage',
    cooldownMs,
    committed,
    sprint,
    shield,
    inWater,
    rangedStandoff,
    flank: swarm,
    allowEscape: retreat,
    committedRoute: episodeStore?.tacticStartExposure?.route,
    blockedHeading: failedRoute && failedRoute.until > snapshot.now ? failedRoute.heading : null,
  };
  let footwork = planFootwork(options);
  let coveredFuse: CombatImpact | null = null;
  const activeFuses = impacts.filter((i): i is Extract<CombatImpact, { kind: 'creeper_fuse' }> => i.kind === 'creeper_fuse');
  if (fuse) {
    const continuing = Math.hypot(velocity?.x ?? 0, velocity?.z ?? 0) > 0.06 && !snapshot.shieldRaised;
    const run = !lateFuse || continuing || !shieldAvailable ? fuseRun(fuse, footwork, stepCtx, snapshot) : null;
    const runEscapesAllFuses = Boolean(run && activeFuses.every((f) =>
      f === fuse || canCancelFuse(f.source, run.pos, terrain) || creeperBlastDamage(f.source, run.pos, terrain) === 0));
    if (run && !projectile && runEscapesAllFuses) {
      footwork.step = run.keys.includes('forward') && !shield ? run : {
        ...run,
        keys: ['forward'],
        yaw: Math.atan2(snapshot.pos.x - run.pos.x, snapshot.pos.z - run.pos.z),
        travelMs: Math.hypot(run.pos.x - snapshot.pos.x, run.pos.z - snapshot.pos.z) * 1000 / (sprint ? 5.6 : 4.3),
      };
      shield = false;
      coveredFuse = fuse;
    } else if (shieldAvailable && !shield) {
      shield = true;
      footwork = planFootwork({ ...options, shield });
    }
  }
  const { hold, exit, cornered, verifiedAdvance, supported } = footwork;
  const response = chooseResponse({
    snapshot,
    pressure,
    footwork,
    terrain,
    shieldAvailable,
    shieldWarmMs,
    face: shield ? face : null,
    fuseRun: coveredFuse,
  });
  const rangedOrigins = pressure.ranged.map((c) => c.pos).filter((p): p is Vec3Like => p !== null);
  const escapeGoal = footwork.escapeRoute?.goal ?? exit?.pos ?? null;
  const underCover = rangedOrigins.length > 0 && (footwork.escapeRoute?.exposure.cover ?? 0) > 0 &&
    footwork.escapeRoute!.exposure.ranged < hold.exposure.ranged;
  const disposition = retreat ? (underCover ? 'take_cover' : 'break_contact') :
    recover ? 'recover' : target && !unarmed ? 'fight' : 'none';
  const base: CombatDecision = {
    ...core,
    target,
    shield,
    deflectTarget,
    ...footwork,
    ...response,
    disposition,
    rangedOrigins,
    retreatTo: retreat ? escapeGoal : null,
    awayFrom: retreat ? (face ?? snapshot.contacts[0]?.pos ?? null) : null,
    reason: unarmed && sawDanger ? 'undergeared' : survivalMargin.reason ?? (recover ? 'combat_recover' : fuse ? 'creeper_fuse' :
      pressure.outmatched ? 'crossfire_or_swarm' : activeWithdrawing && sawDanger ? retreatReason :
        failedFight && failedFight.until > snapshot.now ? 'tactic_stalled' : null),
    action: 'hold',
  };
  if (recover && !fuse && safeToEat(footwork, impacts)) {
    const walk = planRecoveryWalk(base, terrain);
    return { ...base, disposition: 'recover', step: walk ?? hold, action: canEat ? 'eat' : 'hold', shield: false };
  }
  if (escaping && (cornered || retreatBlocked) && !fuse) {
    const defensiveEditAllowed = rangedOrigins.length > 0 && defensiveEditAllowance >= 1 && (kit?.scaffoldBlocks ?? 0) > 0;
    const blocker = snapshot.contacts.filter((c) => !c.huntOnly && c.los && !c.fuse?.active && c.reach <= snapshot.attackReach &&
      (c === target || !focusLocked)).sort((a, b) => a.dist - b.dist)[0];
    const sprintReset = sprint && onGround;
    const jumpCrit = !sprintReset && Boolean(hold.jumpClear) && onGround && !hold.ledge;
    if (blocker && supported) {
      if (cooldownMs <= 0) {
        return { ...base, target: blocker, action: 'strike', shield: false, cornerCounter: true, defensiveEditAllowed,
          sprintReset, jumpCrit };
      }
      return { ...base, target: blocker, action: footwork.step === hold ? 'hold' : 'step', shield: shieldAvailable,
        cornerCounter: true, defensiveEditAllowed };
    }
    if (retreatBlocked && target && !target.huntOnly && !target.fuse?.active && target.dist <= 5.5) {
      return { ...base, disposition: 'fight', target, action: footwork.step === hold ? 'hold' : 'step',
        shield: shieldAvailable, cornerCounter: true, defensiveEditAllowed };
    }
    if (defensiveEditAllowed) return { ...base, disposition: 'take_cover', action: 'hold', defensiveEditAllowed };
  }
  if (!target || spacing || unarmed || (shield && projectile && projectile.ms <= SHIELD_WARMUP_MS)) {
    const step = !sawDanger && unarmed ? hold : footwork.step;
    return { ...base, step, action: step === hold ? 'hold' : 'step', sprint: sprint && !shield };
  }
  if (rangedStandoff && footwork.step !== hold) return { ...base, action: 'step', sprint: sprint && !shield };
  if (ranged && !shield && target.los) return { ...base, action: 'ranged' };
  if (ranged) return { ...base, action: footwork.step === hold ? 'hold' : 'step' };
  if (target.los && target.reach <= snapshot.attackReach && cooldownMs === 0 &&
      (!target.fuse || (!target.fuse.active && supported && Boolean(exit))) &&
      (!supported || !(hold.ledge && !footwork.step.ledge))) {
    const meleeGap = !target.fuse && !target.profile.ranged &&
      target.dist - target.profile.reach > target.profile.closingSpeed * 0.4;
    const jumpCrit = sprint && !effects.blindness && onGround && Boolean(hold.jumpClear) && !shield && !hold.ledge &&
      Math.hypot(velocity?.x ?? 0, velocity?.z ?? 0) < 0.04 &&
      snapshot.contacts.length === 1 && target.reach <= 2.7 && (target.drinking || meleeGap) && !projectile;
    const sprintReset = sprint && !jumpCrit && Boolean(verifiedAdvance && (!target.fuse || exit));
    return { ...base, action: 'strike', sprintReset, jumpCrit };
  }
  return { ...base, action: footwork.step === hold ? 'hold' : 'step',
    sprint: sprint && !shield && (!target.los || target.rangedLos) };
}

/** Eat on the move only when the reduced item-use speed still leaves a safe lane. */
export function planRecoveryWalk(decision: CombatDecision, terrain?: CombatTerrainLike | null): FootworkStep | null {
  const { snapshot, step, hold, impacts } = decision;
  if (!snapshot.pos || !hold || !step?.keys.length || step.jump || step.ledge || step.exposure?.ranged || step.exposure?.melee) return null;
  const slowed: FootworkStep = { ...step, travelMs: dist3d(snapshot.pos, step.pos) * 1000 / ITEM_USE_SPEED };
  return !hold.ledge && !snapshot.projectiles.some((p) => projectileImpact(p, slowed.pos, terrain, snapshot.pos,
    slowed.travelMs, snapshot.velocity)) && !impacts.some((i) => i.ms <= COMBAT_EAT_MS && !stepBeatsImpact(slowed, i, snapshot, terrain))
    ? slowed : null;
}

function observeTactic(store: CombatEpisodeStore, d: CombatDecision): boolean {
  const { snapshot: { now, pos, hp, food }, disposition, target, step, hold, sawDanger, escapeRoute } = d;
  const previous = store.tacticStartExposure;
  store.lastDisposition = disposition;
  for (const [key, failure] of store.failedTactics) if (failure.until <= now) store.failedTactics.delete(key);
  if (!sawDanger || !hold || !pos || !['step', 'hold'].includes(d.action) ||
      (disposition === 'fight' && (d.recharging || d.chargingRanged || d.shield)) || (d.shield && d.controlled)) {
    store.tactic = disposition;
    store.tacticStartedAt = now;
    store.tacticStartExposure = null;
    return false;
  }
  const point = escapeRoute?.goal ?? d.retreatTo;
  const next = {
    route: escapeRoute?.waypoints,
    pos: { ...pos },
    risk: escapeRisk(hold.exposure),
    hp,
    food,
    reach: d.tacticDistance ?? Infinity,
    target: targetKeyOf(target?.entity),
    goal: point,
    reason: d.reason ?? null,
    threats: d.threats,
    heading: step?.keys.length ? escapeHeading(pos, step.pos) : null,
  };
  const progressed = Boolean(previous && (next.risk < previous.risk - 0.45 ||
    (previous.goal && dist3d(pos, previous.goal) + 0.3 < dist3d(previous.pos, previous.goal)) ||
    (disposition === 'fight' && next.reach + 0.35 < previous.reach) || hp > previous.hp || food > previous.food));
  if (!previous || store.tactic !== disposition || next.target !== previous.target || progressed) {
    store.tactic = disposition;
    store.tacticStartedAt = now;
    store.tacticStartExposure = next;
    return false;
  }
  previous.route = next.route;
  previous.reason = next.reason;
  previous.threats = next.threats;
  if (now - store.tacticStartedAt < TACTIC_PROGRESS_MS) return false;
  store.failedTactics.set(disposition, {
    until: now + (disposition === 'fight' ? 650 : 1200), heading: previous.heading, reason: previous.reason,
    threats: previous.threats,
  });
  store.tacticStartExposure = null;
  return true;
}

/** One decision for an Encounter tick or a reflex observation. Unknown terrain is not a corner. */
export function decideCombat(ctx: DecideCombatInput): CombatDecision {
  const d = decideCombatTick(ctx);
  if (!ctx.hasCombatLease || !ctx.episodeStore || !observeTactic(ctx.episodeStore, d)) return d;
  const alternate = decideCombatTick(ctx);
  observeTactic(ctx.episodeStore, alternate);
  return alternate;
}

/** Driver adapter: equipment and lease intents; the Encounter executes the local decision. */
export function planTacticalDefense(ctx: PlanTacticalDefenseInput = {}): TacticalDefensePlan {
  const snapshot = ctx.encounterDecision?.snapshot ?? buildCombatSnapshot({
    ...ctx, rawThreats: ctx.threatSample?.threats ?? ctx.threats,
  });
  const shieldAvailable = snapshot.shieldEquipped && !((ctx.shieldCooldownMs ?? 0) > 0);
  const focus = snapshot.contacts.find((c) => c.los) ??
    snapshot.contacts.find((c) => c.dist <= 12 && isRecentAttacker(c.entity, snapshot.recentAttackers, snapshot.now));
  const decision = ctx.encounterDecision ?? decideCombat({ ...ctx, snapshot, target: focus, shieldAvailable });
  rememberCombatDecision(ctx.threatSample, decision);
  const { target, emergency, face } = decision;
  const targetId = emergency?.source.entity.id ?? target?.entity.id ?? null;
  const defend = (action: string, reason: string | null | undefined, fields: Partial<TacticalDefensePlan> = {}): TacticalDefensePlan => ({
    action, reason, targetId, decision, ...fields,
  });
  if (emergency?.canBlock && !snapshot.shieldRaised) {
    return defend('shield_block', emergency.kind, { holdMs: SHIELD_WARMUP_MS + Math.ceil(emergency.ms), urgent: true });
  }
  if (emergency?.escape) return defend('retreat', emergency.kind, { to: emergency.escape.pos, awayFrom: face, urgent: true });
  if (!snapshot.shieldEquipped && ctx.hasShieldInBag && canReplaceOffhandWithShield(ctx.equipment?.offhand) &&
      (!target || target.rangedLos || !target.huntOnly)) {
    const shieldReason = !target ? 'calm_equip_shield' : target.rangedLos ? 'ranged_need_shield' : 'combat_need_shield';
    return defend('equip_shield', shieldReason, { slot: ctx.shieldSlot });
  }
  if (isEscapeDisposition(decision.disposition) && !decision.cornerCounter) {
    return defend('retreat', decision.reason, { to: decision.retreatTo, awayFrom: decision.awayFrom, urgent: true });
  }
  if (target) return defend('engage', decision.recover ? 'combat_recover'
    : target.rangedLos ? (target.dist <= 3.5 ? 'ranged_close_counter' : 'ranged_rush') : 'fight_first');
  const upgrade = snapshot.contacts.length === 0 ? chooseBetterArmor(ctx.items, ctx.equipment, { dimension: ctx.dimension ?? ctx.threatSample?.scope?.dimension }) : null;
  return upgrade ? defend('equip_armor', 'calm_armor_upgrade', upgrade)
    : defend('none', snapshot.contacts.length ? 'no_visible_target' : 'calm');
}
