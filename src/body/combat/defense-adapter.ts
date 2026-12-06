import minecraftData from 'minecraft-data';
import { chooseFood, type FoodDefLike } from '../policies.js';
import { equipmentSlots } from '../inventory/player-slots.js';
import { naturalScaffolds } from '../navigation/movements.js';
import { computeArmorAndToughness } from '../world-query/threat-sample.js';
import { itemDamageUsed } from '../world-query/tool-snapshot.js';
import {
  canReplaceOffhandWithShield, chooseBetterArmor, decideCombat, isEscapeDisposition, readEquippedForSlot,
  rememberCombatDecision, SHIELD_WARMUP_MS, usableArmor,
} from './defense-planner.js';
import { chooseMeleeWeapon } from './melee.js';
import { resetCombatEpisodeEvidence } from './evidence.js';
import { countAvailableArrows, isCrossbowLoaded } from './projectile-763.js';
import {
  buildCombatSnapshot, CreeperFuseTracker, isRecentAttacker, targetKeyOf, UnreachableTargetCache,
  type SurvivalMarginInput,
} from './targeting.js';
import { enchantScore, extractItemDurability } from '../inventory/item-ref.js';
import type {
  ArmorSlotName,
  ArmorUpgradeChoice,
  CombatDecision,
  CombatEpisodeStore,
  CombatImpact,
  CombatItemLike,
  CombatKit,
  CombatTerrainLike,
  EquipmentEntryLike,
  EquipmentMapLike,
  FunctionalCombatItem,
  StepEvaluator,
  Vec3Like,
} from './types.js';

export interface BuildFullCombatKitInput {
  items?: readonly unknown[] | null;
  equipment?: EquipmentMapLike | Record<string, unknown> | null;
  shieldEquipped?: boolean;
  shieldRaised?: boolean;
  shieldCooldownMs?: number;
  foodsByName?: Record<string, FoodDefLike | undefined> | null;
}

export interface ShieldBlockInputResult {
  holdMs: number;
  aim: { point: Vec3Like } | { entityId: number | string };
}

export interface EvaluateDefenseIntentInput extends Omit<SurvivalMarginInput, 'terrain'> {
  terrain?: CombatTerrainLike | unknown;
  items?: readonly unknown[] | null;
  foodsByName?: Record<string, FoodDefLike | undefined> | null;
  shieldCooldownMs?: number;
  shieldRaisedAt?: number | null;
  encounterDecision?: CombatDecision | null;
  episodeStore?: CombatEpisodeStore | null;
  unreachableCache?: UnreachableTargetCache | null;
  kit?: CombatKit | null;
  defensiveEditAllowance?: number;
  armorUpgrade?: ArmorUpgradeChoice | null;
  dimension?: string | null;
  stepEvaluator?: StepEvaluator;
  inside?: (pos: Vec3Like) => boolean;
  escapeInside?: (pos: Vec3Like) => boolean;
  yaw?: number;
  cooldownMs?: number;
  recovering?: boolean;
  inWater?: boolean;
  onGround?: boolean;
  airSupply?: number | null;
  retreatBlocked?: boolean;
  hasCombatLease?: boolean;
}

export interface DefenseIntent {
  disposition: string;
  action: string;
  reason: string;
  targetId: number | string | null;
  decision: CombatDecision;
  urgent: boolean;
  slot?: number | null;
  equipSlot?: string;
  itemName?: string;
  entityId?: number | string;
  targetName?: string;
  holdMs?: number;
  aim?: { point: Vec3Like } | { entityId: number | string };
  retreatTo?: Vec3Like;
  awayFrom?: Vec3Like;
  rangedOrigins?: Vec3Like[];
  defensiveEditAllowed?: boolean;
}

interface CombatKitDetails {
  activeShield: boolean;
  shieldRaised: boolean;
  offhand: CombatItemLike | null | undefined;
  scaffold: FunctionalCombatItem | undefined;
}

const kitDetails = new WeakMap<CombatKit, CombatKitDetails>();
const episodeCaches = new WeakMap<object, UnreachableTargetCache>();
const episodeByDecision = new WeakMap<object, CombatEpisodeStore>();
const scaffoldNames = new Set(naturalScaffolds);
const asItem = (value: EquipmentEntryLike): CombatItemLike | null =>
  typeof value === 'string' ? { name: value } : (value ?? null);
let vanillaData: ReturnType<typeof minecraftData> | undefined;
const registry = () => vanillaData ??= minecraftData('1.20.1');

function functional(item: CombatItemLike | null | undefined): item is FunctionalCombatItem {
  if (!item?.name || !Number.isFinite(item.count ?? 1) || (item.count ?? 1) <= 0 ||
      (item.remainingDurability != null && item.remainingDurability <= 0) ||
      (item.durability != null && item.durability <= 0)) return false;
  const used = itemDamageUsed(item);
  return used < (item.maxDurability ?? (used > 0 ? registry().itemsByName[item.name]?.maxDurability : null) ?? Infinity);
}

function isCombatItemLike(value: unknown): value is CombatItemLike {
  return value !== null && typeof value === 'object';
}

function asCombatTerrain(value: unknown): CombatTerrainLike | null {
  return value !== null && typeof value === 'object' ? (value as CombatTerrainLike) : null;
}

/** Inventory capability and already-worn protection are distinct. */
export function buildFullCombatKit({
  items = [], equipment = {}, shieldEquipped = false, shieldRaised = false, shieldCooldownMs = 0, foodsByName = null,
}: BuildFullCombatKitInput = {}): CombatKit {
  const equip: EquipmentMapLike = equipment ? (equipment as EquipmentMapLike) : {};
  const bag = (items ?? []).filter(isCombatItemLike);
  const bagBySlot = new Map<number, CombatItemLike>();
  for (let idx = 0; idx < bag.length; idx++) {
    const it = bag[idx];
    if (it && typeof it.slot === 'number' && !bagBySlot.has(it.slot)) {
      bagBySlot.set(it.slot, it);
    }
  }
  const pinned = (raw: EquipmentEntryLike, slot: number | null | undefined): CombatItemLike | undefined => {
    const item = asItem(raw);
    const bySlot = typeof slot === 'number' ? bagBySlot.get(slot) : undefined;
    const existing = bySlot && (!item || bySlot.name === item.name)
      ? bySlot
      : bag.find((i) => i.slot === slot && (!item || i.name === item.name));
    return item ? { ...existing, ...item, slot: item.slot ?? existing?.slot ?? slot } : existing;
  };
  const armor: Record<ArmorSlotName, CombatItemLike | undefined> = {
    head: pinned(readEquippedForSlot(equip, 'head'), equipmentSlots.head),
    torso: pinned(readEquippedForSlot(equip, 'torso'), equipmentSlots.torso),
    legs: pinned(readEquippedForSlot(equip, 'legs'), equipmentSlots.legs),
    feet: pinned(readEquippedForSlot(equip, 'feet'), equipmentSlots.feet),
  };
  const offhand = pinned(equip.offhand ?? equip['off-hand'], equipmentSlots['off-hand']) ??
    (shieldEquipped ? { name: 'shield', slot: equipmentSlots['off-hand'] } : null);
  const held = asItem(equip.hand);
  const hand = held?.slot != null ? pinned(held, held.slot) :
    bag.find((i) => i.name === held?.name && typeof i.slot === 'number' && i.slot >= 36 && i.slot <= 44) ?? held;
  const slots = new Map<number | CombatItemLike, CombatItemLike>();
  for (const i of [...bag, hand, offhand, armor.head, armor.torso, armor.legs, armor.feet]) {
    if (i) slots.set(i.slot ?? i, i);
  }
  const available = [...slots.values()].filter(functional);
  const usableArmorMap: Record<string, CombatItemLike> = {};
  for (const dest of ['head', 'torso', 'legs', 'feet'] as const) {
    const piece = armor[dest];
    if (piece && usableArmor(piece)) usableArmorMap[dest] = piece;
  }
  const { armor: armorPoints, toughness } = computeArmorAndToughness(usableArmorMap);
  const ranged = available
    .filter(i => i.name === 'bow' || i.name === 'crossbow')
    .sort((a, b) => enchantScore(b) - enchantScore(a));
  const arrows = countAvailableArrows(available) > 0;
  const loaded = ranged.find(i => i.name === 'crossbow' && isCrossbowLoaded(i));
  const rangedReady = loaded ?? ranged.find(i => arrows || (i.name === 'crossbow' &&
    offhand?.name === 'firework_rocket' && functional(offhand)));
  const reg = registry();
  const durRemaining = new Array<number | null>(available.length);
  const healthyCountsByName = new Map<string, number>();
  for (let idx = 0; idx < available.length; idx++) {
    const it = available[idx];
    const rem = extractItemDurability(it, reg)?.remaining ?? null;
    durRemaining[idx] = rem;
    if ((rem ?? 99) > 5) {
      healthyCountsByName.set(it.name, (healthyCountsByName.get(it.name) ?? 0) + 1);
    }
  }
  const healthyPool: FunctionalCombatItem[] = [];
  for (let idx = 0; idx < available.length; idx++) {
    const it = available[idx];
    const rem = durRemaining[idx];
    const skipLowEnch = rem != null && rem <= 5 && enchantScore(it) > 0 && (healthyCountsByName.get(it.name) ?? 0) > 0;
    if (!skipLowEnch) healthyPool.push(it);
  }
  const melee = chooseMeleeWeapon(healthyPool, { held: hand });
  const hasWeapon = Boolean(melee?.isWeapon || rangedReady);
  const bestWeapon = melee?.isWeapon ? melee : rangedReady ? { item: rangedReady, name: rangedReady.name, slot: rangedReady.slot ?? null } : melee;
  const activeShield = Boolean(offhand?.name === 'shield' && functional(offhand));
  const shield = activeShield ? offhand : available.find(i => i.name === 'shield' && i.slot !== equipmentSlots['off-hand']);
  const shieldAvailable = Boolean(shield && (activeShield && shieldRaised || shieldCooldownMs <= 0));
  const bestFood = available.length ? chooseFood(available, foodsByName ?? registry().foodsByName, { preferHealing: false }) : null;
  const totem = offhand?.name === 'totem_of_undying' ? offhand : available.find(i => i.name === 'totem_of_undying');
  const milkBucket = available.find(i => i.name === 'milk_bucket');
  const blocks = available.filter(i => scaffoldNames.has(i.name));
  const kit: CombatKit = {
    equipped: Boolean(hasWeapon || ranged.length || armorPoints || available.some(usableArmor) || shieldAvailable),
    hasWeapon,
    bestWeapon,
    hasRangedWeapon: ranged.length > 0,
    hasAmmo: Boolean(rangedReady || arrows),
    armorPoints,
    toughness,
    shieldAvailable,
    shieldSlot: shield?.slot ?? null,
    hasFood: Boolean(bestFood),
    bestFood,
    hasTotem: Boolean(totem),
    totemSlot: totem?.slot ?? null,
    totemEquipped: offhand?.name === 'totem_of_undying',
    milkSlot: milkBucket?.slot ?? null,
    scaffoldBlocks: blocks.reduce((sum, i) => sum + (i.count ?? 1), 0),
  };
  kitDetails.set(kit, { activeShield, shieldRaised: activeShield && shieldRaised, offhand, scaffold: blocks[0] });
  return kit;
}

/** One store per life/connection epoch, not one per actuator lease. */
export function createCombatEpisodeStore(unreachableCache = new UnreachableTargetCache()): CombatEpisodeStore {
  const store: CombatEpisodeStore = {
    fuseTracker: new CreeperFuseTracker(),
    shieldWarmUntil: 0,
    shieldRaisedAt: null,
    tactic: null,
    tacticStartedAt: 0,
    tacticStartExposure: null,
    failedTactics: new Map(),
    lastDisposition: null,
    reset(now = 0) {
      resetCombatEpisodeEvidence(this);
      this.fuseTracker = new CreeperFuseTracker();
      this.shieldWarmUntil = 0;
      this.shieldRaisedAt = null;
      this.tactic = null;
      this.tacticStartedAt = now;
      this.tacticStartExposure = null;
      this.failedTactics.clear();
      this.lastDisposition = null;
    },
  };
  episodeCaches.set(store, unreachableCache);
  store.reset();
  return store;
}

export const unreachableForEpisode = (store: object | null | undefined): UnreachableTargetCache | undefined =>
  store ? episodeCaches.get(store) : undefined;
export const bindEpisodeCache = (store: object, cache: UnreachableTargetCache): WeakMap<object, UnreachableTargetCache> =>
  episodeCaches.set(store, cache);
export const episodeForDecision = (decision: object | null | undefined): CombatEpisodeStore | undefined =>
  decision ? episodeByDecision.get(decision) : undefined;

export function observeEpisodeShield(
  store: CombatEpisodeStore,
  raised: boolean,
  now: number,
  raisedAt: number | null = store.shieldRaisedAt,
): number {
  store.shieldRaisedAt = raised ? (raisedAt ?? now) : null;
  store.shieldWarmUntil = raised && store.shieldRaisedAt != null ? store.shieldRaisedAt + SHIELD_WARMUP_MS : 0;
  return raised ? Math.max(0, store.shieldWarmUntil - now) : SHIELD_WARMUP_MS;
}

export function shieldBlockInput(impact: CombatImpact): ShieldBlockInputResult {
  return {
    holdMs: SHIELD_WARMUP_MS + Math.ceil(impact.ms),
    aim: impact.kind === 'projectile' || impact.source.entity.id == null
      ? { point: impact.source.pos } : { entityId: impact.source.entity.id },
  };
}

export function evaluateDefenseIntent(ctx: EvaluateDefenseIntentInput = {}): DefenseIntent {
  const { threatSample, equipment = threatSample?.equipment ?? {}, encounterDecision,
    episodeStore = createCombatEpisodeStore(ctx.unreachableCache ?? undefined), defensiveEditAllowance = 0 } = ctx;
  const terrain = asCombatTerrain(ctx.terrain);
  const typedItems = (ctx.items ?? []).filter(isCombatItemLike);
  const store = episodeStore ?? createCombatEpisodeStore(ctx.unreachableCache ?? undefined);
  const kit = ctx.kit ?? buildFullCombatKit({
    ...ctx,
    items: typedItems,
    equipment: { hand: threatSample?.weapon?.name, ...equipment },
    shieldEquipped: ctx.shieldEquipped ?? threatSample?.shield?.equipped,
    shieldRaised: ctx.shieldRaised ?? threatSample?.shield?.raised,
  });
  const details = kitDetails.get(kit);
  const unreachableCache = ctx.unreachableCache ?? unreachableForEpisode(store);
  const snapshot = encounterDecision?.snapshot ?? buildCombatSnapshot({
    ...ctx,
    terrain,
    equipment,
    armor: kit.armorPoints,
    toughness: kit.toughness,
    shieldEquipped: details?.activeShield ?? threatSample?.shield?.equipped,
    shieldRaised: details?.shieldRaised ?? threatSample?.shield?.raised,
    fuseTracker: store.fuseTracker,
  });
  const shieldWarmMs = observeEpisodeShield(store, snapshot.shieldRaised, snapshot.now, ctx.shieldRaisedAt ?? store.shieldRaisedAt);
  const viable = snapshot.contacts.find((c) => !c.huntOnly && (c.los || (c.dist <= 12 &&
    isRecentAttacker(c.entity, snapshot.recentAttackers, snapshot.now))) &&
    (!unreachableCache?.isUnreachable({
      target: c.entity,
      defenderPos: snapshot.pos,
      localSectionRev: snapshot.sectionRev,
      epoch: snapshot.epoch,
      attackReach: snapshot.attackReach,
      now: snapshot.now,
    }) || (kit.hasRangedWeapon && kit.hasAmmo && c.los)));
  const decision = rememberCombatDecision(threatSample, encounterDecision?.survivalMargin ? encounterDecision :
    decideCombat({
      ...ctx,
      terrain,
      snapshot,
      kit,
      target: viable ?? null,
      unreachableCache,
      episodeStore: store,
      shieldWarmMs,
      shieldAvailable: kit.shieldAvailable && snapshot.shieldEquipped,
      canEat: kit.hasFood,
      defensiveEditAllowance,
      retreatBlocked: ctx.retreatBlocked,
      hasCombatLease: ctx.hasCombatLease,
    }));
  episodeByDecision.set(decision, store);
  const { target, emergency, deflectTarget } = decision;
  const id = emergency?.kind !== 'projectile' ? (emergency?.source.entity.id ?? null) : null;
  const result = (disposition: string, action: string, reason: string, fields: Partial<DefenseIntent> = {}): DefenseIntent => ({
    disposition, action, reason, targetId: id ?? target?.entity.id ?? null, decision, urgent: false, ...fields,
  });
  if (kit.hasTotem && !kit.totemEquipped && kit.totemSlot != null &&
      (snapshot.hp <= 6 || (emergency && !emergency.canBlock && emergency.damage >= snapshot.hp + snapshot.absorption))) {
    return result('equip_totem', 'equip_totem', 'totem_emergency_swap', {
      slot: kit.totemSlot, equipSlot: 'off-hand', itemName: 'totem_of_undying', urgent: true,
    });
  }
  if (deflectTarget?.id != null && (!snapshot.shieldRaised || !kit.shieldAvailable)) {
    return result('deflect', 'deflect', `deflect_${deflectTarget.name}`, {
      targetId: deflectTarget.id, entityId: deflectTarget.id, targetName: deflectTarget.name, urgent: true,
    });
  }
  const fuse = decision.impacts.find((i) => i.kind === 'creeper_fuse');
  const blockableProjectile = decision.impacts.find((i) => i.kind === 'projectile' && i.blockable && i.ms >= shieldWarmMs);
  if (snapshot.shieldEquipped && kit.shieldAvailable && (
      (emergency?.canBlock && (emergency.kind !== 'creeper_fuse' || decision.shield)) ||
      (fuse && decision.shield) ||
      (blockableProjectile && decision.shield && decision.disposition !== 'fight')
  )) {
    const impact = emergency?.canBlock && (emergency.kind !== 'creeper_fuse' || decision.shield)
      ? emergency
      : (fuse && decision.shield ? fuse : blockableProjectile!);
    return result('take_cover', 'shield_block', impact.kind, {
      ...shieldBlockInput(impact), urgent: true,
    });
  }
  const hasRangedPressure = Boolean(decision.rangedOrigins?.length || target?.rangedLos);
  const canSwapShieldOffhand = canReplaceOffhandWithShield(details?.offhand, kit.hasRangedWeapon);
  const hasActiveHostile = snapshot.contacts.some((c) => !c.huntOnly);
  if (!snapshot.shieldEquipped && kit.shieldAvailable && kit.shieldSlot != null && canSwapShieldOffhand &&
      (hasRangedPressure || hasActiveHostile) && (!emergency || emergency.ms > 250)) {
    return result('equip_shield', 'equip_shield', hasRangedPressure ? 'ranged_need_shield' : 'combat_need_shield',
      { slot: kit.shieldSlot, equipSlot: 'off-hand', itemName: 'shield' });
  }
  if (snapshot.shieldRaised && hasRangedPressure && kit.hasFood && snapshot.hp < 12 &&
      !emergency && decision.disposition === 'recover') {
    return result('recover', decision.action ?? 'eat', 'ranged_cover_heal');
  }
  if (isEscapeDisposition(decision.disposition)) {
    const escape: Partial<DefenseIntent> = {
      ...(decision.retreatTo ? { retreatTo: decision.retreatTo } : {}),
      ...(decision.awayFrom ? { awayFrom: decision.awayFrom } : {}),
      ...(decision.rangedOrigins?.length ? { rangedOrigins: decision.rangedOrigins } : {}),
      ...(decision.defensiveEditAllowed ? {
        defensiveEditAllowed: true,
        slot: details?.scaffold?.slot,
        itemName: details?.scaffold?.name,
      } : {}),
      urgent: true,
    };
    return result(decision.cornerCounter ? 'fight' : decision.disposition, decision.cornerCounter ? 'engage' : 'retreat',
      decision.cornerCounter ? 'cornered_counter' : decision.reason ?? 'break_contact', escape);
  }
  if (!snapshot.shieldEquipped && kit.shieldAvailable && kit.shieldSlot != null && canSwapShieldOffhand && (!target || target.rangedLos || hasActiveHostile)) {
    return result('equip_shield', 'equip_shield', !target ? 'calm_equip_shield' : target.rangedLos ? 'ranged_need_shield' : 'combat_need_shield',
      { slot: kit.shieldSlot, equipSlot: 'off-hand', itemName: 'shield' });
  }
  if (decision.disposition === 'recover') return result('recover', decision.action, decision.reason ?? 'combat_recover');
  const targetKey = target ? targetKeyOf(target.entity) : null;
  if (decision.disposition === 'fight' && target && !target.huntOnly &&
      ((targetKey == null || !decision.survivalMargin.unreachableTargetKeys.has(targetKey)) ||
      (target.los && kit.hasRangedWeapon && kit.hasAmmo))) {
    return result('fight', 'engage', target.rangedLos ? (target.dist <= 3.5 ? 'ranged_close_counter' : 'ranged_rush') : 'fight_first');
  }
  if (!snapshot.contacts.length) {
    const upgrade = ctx.armorUpgrade ?? chooseBetterArmor(typedItems, equipment, { dimension: ctx.dimension ?? threatSample?.scope?.dimension });
    if (upgrade) return result('equip_armor', 'equip_armor', 'calm_armor_upgrade',
      { slot: upgrade.slot, equipSlot: upgrade.equipSlot, itemName: upgrade.itemName ?? upgrade.name });
  }
  return result('none', 'none', snapshot.contacts.length ? 'no_reachable_target' : 'calm');
}
