import minecraftData from 'minecraft-data';
import { chooseFood } from '../policies.js';
import { equipmentSlots } from '../inventory/player-slots.js';
import { naturalScaffolds } from '../navigation/movements.js';
import { computeArmorAndToughness } from '../world-query/threat-sample.js';
import { itemDamageUsed } from '../world-query/tool-snapshot.js';
import {
  chooseBetterArmor, decideCombat, isEscapeDisposition, readEquippedForSlot, rememberCombatDecision,
  SHIELD_WARMUP_MS, usableArmor,
} from './defense-planner.js';
import { chooseMeleeWeapon } from './melee.js';
import { resetCombatEpisodeEvidence } from './evidence.js';
import { countAvailableArrows, isCrossbowLoaded } from './projectile-763.js';
import { buildCombatSnapshot, CreeperFuseTracker, isRecentAttacker, targetKeyOf, UnreachableTargetCache } from './targeting.js';
import { enchantScore, extractItemDurability } from '../inventory/item-ref.js';

const kitDetails = new WeakMap();
const episodeCaches = new WeakMap();
const episodeByDecision = new WeakMap();
const scaffoldNames = new Set(naturalScaffolds);
const asItem = (value: any) => typeof value === 'string' ? { name: value } : value;
let vanillaData;
const registry = () => vanillaData ??= minecraftData('1.20.1');
function functional(item: any) {
  if (!item?.name || !Number.isFinite(item.count ?? 1) || (item.count ?? 1) <= 0 ||
      item.remainingDurability <= 0 || item.durability <= 0) return false;
  const used = itemDamageUsed(item);
  return used < (item.maxDurability ?? (used > 0 ? registry().itemsByName[item.name]?.maxDurability : null) ?? Infinity);
}

/** Inventory capability and already-worn protection are distinct. */
export function buildFullCombatKit({
  items = [], equipment = {}, shieldEquipped = false, shieldRaised = false, shieldCooldownMs = 0, foodsByName = null,
}: Record<string, any> = {}) {
  const bag = items.filter(Boolean);
  const bagBySlot = new Map<number, Record<string, unknown>>();
  for (let idx = 0; idx < bag.length; idx++) {
    const it = bag[idx];
    if (it && typeof it.slot === 'number' && !bagBySlot.has(it.slot)) {
      bagBySlot.set(it.slot, it);
    }
  }
  const pinned = (raw: any, slot: any) => {
    const item = asItem(raw);
    const bySlot = typeof slot === 'number' ? bagBySlot.get(slot) : undefined;
    const existing = bySlot && (!item || bySlot.name === item.name)
      ? bySlot
      : bag.find((i: any) => i.slot === slot && (!item || i.name === item.name));
    return item ? { ...existing, ...item, slot: item.slot ?? existing?.slot ?? slot } : existing;
  };
  const armor = Object.fromEntries((['head', 'torso', 'legs', 'feet'] as const).map(dest => [
    dest, pinned(readEquippedForSlot(equipment, dest), equipmentSlots[dest]),
  ]));
  const offhand = pinned(equipment.offhand ?? equipment['off-hand'], equipmentSlots['off-hand']) ??
    (shieldEquipped ? { name: 'shield', slot: equipmentSlots['off-hand'] } : null);
  const held = asItem(equipment.hand);
  const hand = held?.slot != null ? pinned(held, held.slot) :
    bag.find((i: any) => i.name === held?.name && i.slot >= 36 && i.slot <= 44) ?? held;
  const slots = new Map();
  for (const i of [...bag, hand, offhand, ...Object.values(armor)]) {
    if (i) slots.set(i.slot ?? i, i);
  }
  const available = [...slots.values()].filter(functional);
  const { armor: armorPoints, toughness } = computeArmorAndToughness(Object.fromEntries(
    Object.entries(armor).filter(([, item]) => usableArmor(item))));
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
  const healthyPool = [];
  for (let idx = 0; idx < available.length; idx++) {
    const it = available[idx];
    const rem = durRemaining[idx];
    const skipLowEnch = rem != null && rem <= 5 && enchantScore(it) > 0 && (healthyCountsByName.get(it.name) ?? 0) > 0;
    if (!skipLowEnch) healthyPool.push(it);
  }
  const melee = chooseMeleeWeapon(healthyPool, { held: hand });
  const hasWeapon = Boolean(melee?.isWeapon || rangedReady);
  const bestWeapon = melee?.isWeapon ? melee : rangedReady ? { item: rangedReady, name: rangedReady.name, slot: rangedReady.slot ?? null } : melee;
  const activeShield = offhand?.name === 'shield' && functional(offhand);
  const shield = activeShield ? offhand : available.find(i => i.name === 'shield' && i.slot !== equipmentSlots['off-hand']);
  const shieldAvailable = Boolean(shield && (activeShield && shieldRaised || shieldCooldownMs <= 0));
  const bestFood = available.length ? chooseFood(available, foodsByName ?? registry().foodsByName, { preferHealing: false }) : null;
  const totem = offhand?.name === 'totem_of_undying' ? offhand : available.find(i => i.name === 'totem_of_undying');
  const milkBucket = available.find(i => i.name === 'milk_bucket');
  const blocks = available.filter(i => scaffoldNames.has(i.name));
  const kit = {
    equipped: Boolean(hasWeapon || ranged.length || armorPoints || available.some(usableArmor) || shieldAvailable),
    hasWeapon, bestWeapon, hasRangedWeapon: ranged.length > 0, hasAmmo: Boolean(rangedReady || arrows),
    armorPoints, toughness, shieldAvailable,
    shieldSlot: shield?.slot ?? null, hasFood: Boolean(bestFood), bestFood,
    hasTotem: Boolean(totem), totemSlot: totem?.slot ?? null, totemEquipped: offhand?.name === 'totem_of_undying',
    milkSlot: milkBucket?.slot ?? null,
    scaffoldBlocks: blocks.reduce((sum, i) => sum + (i.count ?? 1), 0),
  };
  kitDetails.set(kit, { activeShield, shieldRaised: activeShield && shieldRaised, offhand, scaffold: blocks[0] });
  return kit;
}

/** One store per life/connection epoch, not one per actuator lease. */
export function createCombatEpisodeStore(unreachableCache = new UnreachableTargetCache()) {
  const store: Record<string, any> = {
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
    failedTactics: new Map(),
  };
  episodeCaches.set(store, unreachableCache);
  store.reset();
  return store;
}

export const unreachableForEpisode = (store: any) => episodeCaches.get(store);
export const bindEpisodeCache = (store: any, cache: any) => episodeCaches.set(store, cache);
export const episodeForDecision = (decision: any) => episodeByDecision.get(decision);

export function observeEpisodeShield(store: any, raised: any, now: any, raisedAt = store.shieldRaisedAt) {
  store.shieldRaisedAt = raised ? raisedAt ?? now : null;
  store.shieldWarmUntil = raised ? store.shieldRaisedAt + SHIELD_WARMUP_MS : 0;
  return raised ? Math.max(0, store.shieldWarmUntil - now) : SHIELD_WARMUP_MS;
}

export function shieldBlockInput(impact: any) {
  return {
    holdMs: SHIELD_WARMUP_MS + Math.ceil(impact.ms),
    aim: impact.kind === 'projectile' || impact.source.entity.id == null
      ? { point: impact.source.pos } : { entityId: impact.source.entity.id },
  };
}

export function evaluateDefenseIntent(ctx: Record<string, any> = {}) {
  const { threatSample, terrain, equipment = threatSample?.equipment ?? {}, encounterDecision,
    episodeStore = createCombatEpisodeStore(ctx.unreachableCache), defensiveEditAllowance = 0 } = ctx;
  const kit = ctx.kit ?? buildFullCombatKit({ ...ctx, equipment: { hand: threatSample?.weapon?.name, ...equipment },
    shieldEquipped: ctx.shieldEquipped ?? threatSample?.shield?.equipped, shieldRaised: ctx.shieldRaised ?? threatSample?.shield?.raised });
  const details = kitDetails.get(kit);
  const unreachableCache = ctx.unreachableCache ?? unreachableForEpisode(episodeStore);
  const snapshot = encounterDecision?.snapshot ?? buildCombatSnapshot({
    ...ctx, equipment, armor: kit.armorPoints, toughness: kit.toughness,
    shieldEquipped: details?.activeShield ?? threatSample?.shield?.equipped,
    shieldRaised: details?.shieldRaised ?? threatSample?.shield?.raised,
    fuseTracker: episodeStore.fuseTracker,
  });
  const shieldWarmMs = observeEpisodeShield(episodeStore, snapshot.shieldRaised, snapshot.now, ctx.shieldRaisedAt ?? episodeStore.shieldRaisedAt);
  const viable = snapshot.contacts.find((c: any) => !c.huntOnly && (c.los || c.dist <= 12 &&
    isRecentAttacker(c.entity, snapshot.recentAttackers, snapshot.now)) &&
    (!unreachableCache?.isUnreachable({ target: c.entity, defenderPos: snapshot.pos,
      localSectionRev: snapshot.sectionRev, epoch: snapshot.epoch, attackReach: snapshot.attackReach, now: snapshot.now }) ||
      kit.hasRangedWeapon && kit.hasAmmo && c.los));
  const decision = rememberCombatDecision(threatSample, encounterDecision?.survivalMargin &&
      (encounterDecision.disposition !== 'fight' || (kit.equipped && (kit.hasWeapon || kit.armorPoints))) ? encounterDecision :
    decideCombat({ ...ctx, snapshot, kit, target: viable ?? null, unreachableCache, episodeStore, shieldWarmMs,
      shieldAvailable: kit.shieldAvailable && snapshot.shieldEquipped, canEat: kit.hasFood, defensiveEditAllowance }));
  episodeByDecision.set(decision, episodeStore);
  const { target, emergency, deflectTarget } = decision;
  const id = emergency?.kind !== 'projectile' ? emergency?.source.entity.id : null;
  const result = (disposition: any, action: any, reason: any, fields: Record<string, any> = {}) => ({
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
  const fuse = decision.impacts.find((i: any) => i.kind === 'creeper_fuse');
  const rangedImpact = emergency?.kind === 'projectile';
  if (snapshot.shieldEquipped && kit.shieldAvailable && (
      (emergency?.canBlock && (!emergency.escape || rangedImpact)) ||
      (fuse && decision.shield)
  )) {
    const impact = emergency?.canBlock ? emergency : fuse;
    return result('take_cover', 'shield_block', impact.kind, {
      ...shieldBlockInput(impact), urgent: true,
    });
  }
  const hasRangedPressure = Boolean(decision.rangedOrigins?.length || target?.rangedLos);
  if (!snapshot.shieldEquipped && kit.shieldAvailable && kit.shieldSlot != null && !details?.offhand &&
      hasRangedPressure && (!emergency || emergency.ms > 250)) {
    return result('equip_shield', 'equip_shield', 'ranged_need_shield',
      { slot: kit.shieldSlot, equipSlot: 'off-hand', itemName: 'shield' });
  }
  if (snapshot.shieldRaised && hasRangedPressure && kit.hasFood && snapshot.hp < 12 &&
      !emergency && decision.disposition === 'recover') {
    return result('recover', decision.action ?? 'eat', 'ranged_cover_heal');
  }
  if (isEscapeDisposition(decision.disposition)) {
    const escape = {
      ...(decision.retreatTo && { retreatTo: decision.retreatTo }),
      ...(decision.awayFrom && { awayFrom: decision.awayFrom }),
      ...(decision.rangedOrigins?.length && { rangedOrigins: decision.rangedOrigins }),
      ...(decision.defensiveEditAllowed && { defensiveEditAllowed: true, slot: details?.scaffold?.slot,
        itemName: details?.scaffold?.name }),
      urgent: true,
    };
    return result(decision.cornerCounter ? 'fight' : decision.disposition, decision.cornerCounter ? 'engage' : 'retreat',
      decision.cornerCounter ? 'cornered_counter' : decision.reason ?? 'break_contact', escape);
  }
  if (!snapshot.shieldEquipped && kit.shieldAvailable && kit.shieldSlot != null && !details?.offhand && (!target || target.rangedLos)) {
    return result('equip_shield', 'equip_shield', target ? 'ranged_need_shield' : 'calm_equip_shield',
      { slot: kit.shieldSlot, equipSlot: 'off-hand', itemName: 'shield' });
  }
  if (decision.disposition === 'recover') return result('recover', decision.action, decision.reason ?? 'combat_recover');
  if (decision.disposition === 'fight' && target && !target.huntOnly && (!decision.survivalMargin.unreachableTargetKeys.has(targetKeyOf(target.entity)) ||
      (target.los && kit.hasRangedWeapon && kit.hasAmmo))) {
    return result('fight', 'engage', target.rangedLos ? (target.dist <= 3.5 ? 'ranged_close_counter' : 'ranged_rush') : 'fight_first');
  }
  if (!snapshot.contacts.length) {
    const upgrade = ctx.armorUpgrade ?? chooseBetterArmor(ctx.items, equipment, { dimension: ctx.dimension ?? threatSample?.scope?.dimension });
    if (upgrade) return result('equip_armor', 'equip_armor', 'calm_armor_upgrade',
      { slot: upgrade.slot, equipSlot: upgrade.equipSlot, itemName: upgrade.itemName ?? upgrade.name });
  }
  return result('none', 'none', snapshot.contacts.length ? 'no_reachable_target' : 'calm');
}
