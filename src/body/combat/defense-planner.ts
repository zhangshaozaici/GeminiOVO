import { armorRank, armorSlotFor, DEFAULT_ENCHANT_WEIGHTS } from '../../contracts/index.js';
import { isDeflectableProjectile } from '../../policy/entity-policy.js';
import { ARMOR_STATS } from '../world-query/threat-sample.js';
import { itemDamageUsed } from '../world-query/tool-snapshot.js';
import { escapeHeading, escapeRisk, laneObstruction, planFootwork, verifiedStep } from './footwork.js';
import { chooseMeleeWeapon } from './melee.js';
import {
  assessImpactPressure, assessSurvivalMargin, buildCombatSnapshot, canCancelFuse, COMBAT_TICK_MS,
  creeperBlastDamage, dist3d, imminentImpacts, isRecentAttacker, projectileImpact, targetKeyOf,
} from './targeting.js';

const EQUIP_ALIASES: Record<string, string> = {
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

function readMaxDurability(item: any, stats: any) {
  if (Number.isFinite(item?.maxDurability)) return item.maxDurability;
  if (Number.isFinite(stats?.durability)) return stats.durability;
  return null;
}

function isBrokenArmor(item: any, stats: any) {
  if (!item) return true;
  if (Number.isFinite(item.durability) && item.durability <= 0) return true;
  if (Number.isFinite(item.remainingDurability) && item.remainingDurability <= 0) return true;
  const maxDur = readMaxDurability(item, stats);
  const used = itemDamageUsed(item);
  if (maxDur != null && used != null && used >= maxDur) return true;
  return false;
}

export function hasBindingCurse(item: any) {
  if (!item || typeof item !== 'object') return false;
  const enchants = Array.isArray(item.enchants) ? item.enchants : [];
  return enchants.some((e: any) => String(e?.name ?? e?.id ?? '').replace(/^minecraft:/, '') === 'binding_curse');
}

function isGoldenArmorName(name: any) {
  return typeof name === 'string' && /^golden_(?:helmet|chestplate|leggings|boots)$/.test(name.replace(/^minecraft:/, ''));
}

export function scoreArmorItem(item: any) {
  if (!item?.name) return -Infinity;
  const stats = (ARMOR_STATS as Record<string, any>)[item.name] ?? null;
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

function normalizeEquippedItem(raw: any) {
  if (!raw) return null;
  if (typeof raw === 'string') return { name: raw };
  return typeof raw === 'object' ? raw : null;
}

export function readEquippedForSlot(equipment: any, equipSlot: any) {
  if (!equipment || typeof equipment !== 'object') return null;
  const canonicalSlot = EQUIP_ALIASES[equipSlot] ?? equipSlot;
  if (equipment[canonicalSlot]) return normalizeEquippedItem(equipment[canonicalSlot]);
  for (const [alias, canonical] of Object.entries(EQUIP_ALIASES)) {
    if (canonical === canonicalSlot && equipment[alias]) return normalizeEquippedItem(equipment[alias]);
  }
  return null;
}

export const usableArmor = (item: any) => Boolean((item?.count ?? 1) > 0 && (ARMOR_STATS as Record<string, any>)[item?.name] &&
  !isBrokenArmor(item, (ARMOR_STATS as Record<string, any>)[item.name]));

/**
 * Selects the highest-value armor upgrade from `items` compared against `equipment`,
 * preserving elytra, carved_pumpkin, occupied offhand, and rejecting 0-durability items.
 */
export function chooseBetterArmor(items: any[] = [], equipment: Record<string, any> = {}, opts: Record<string, any> = {}) {
  let best = null;
  const dim = typeof opts.dimension === 'string' ? opts.dimension.replace(/^minecraft:/, '') : '';
  const preserveNetherGold = opts.preserveNetherGold === true || dim === 'the_nether';
  const wornGoldSlots = new Set<string>();
  if (preserveNetherGold) {
    for (const s of ['head', 'torso', 'legs', 'feet']) {
      const eq = readEquippedForSlot(equipment, s);
      if (eq && isGoldenArmorName(eq.name)) wornGoldSlots.add(s);
    }
  }

  for (const item of items ?? []) {
    if (!item?.name || (item.count ?? 1) <= 0) continue;
    const equipSlot = armorSlotFor(item.name);
    if (!equipSlot) continue;

    const current = readEquippedForSlot(equipment, equipSlot);
    if (current && hasBindingCurse(current)) continue;
    if (hasBindingCurse(item) && !opts.allowBindingCurse) continue;
    if (current?.name === 'elytra' && !opts.allowReplaceElytra) continue;
    if (equipSlot === 'head' && current?.name === 'carved_pumpkin' && !opts.allowReplacePumpkin) continue;
    if (preserveNetherGold && wornGoldSlots.size === 1 && wornGoldSlots.has(equipSlot) && !isGoldenArmorName(item.name)) {
      continue;
    }

    const stats = (ARMOR_STATS as Record<string, any>)[item.name] ?? null;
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

const LOW_HP = 10;
const RECOVERED_HP = 16;
const SPRINT_FOOD = 7;
const ITEM_USE_SPEED = 0.2 * 4.3;
export const COMBAT_EAT_MS = 1600;
export const SHIELD_WARMUP_MS = 5 * COMBAT_TICK_MS;
const TACTIC_PROGRESS_MS = 10 * COMBAT_TICK_MS;
// Ledge reachability is live: a descent or opened lane can make re-engagement safe.
const SURVIVAL_REASONS = new Set(['undergeared', 'low_hp', 'survival_margin_low', 'crossfire_or_swarm']);
const observationDecisions = new WeakMap();

export const decisionForObservation = (sample: any) => observationDecisions.get(sample);
export const rememberCombatDecision = (sample: any, decision: any) => {
  if (sample) observationDecisions.set(sample, decision);
  return decision;
};
export const isEscapeDisposition = (d: any) => d === 'take_cover' || d === 'break_contact';

function needsRecovery(snapshot: any, recovering: any) {
  return snapshot.hp <= LOW_HP || snapshot.food < SPRINT_FOOD || (recovering && snapshot.hp < RECOVERED_HP);
}

const PASSIVE_DOT_CAUSES = new Set(['drowning', 'fire', 'on_fire', 'in_fire', 'poison', 'magic', 'wither']);

export function evaluateCombatEatPreemption({ activeEat, snapshot, hazard, terrain, now, impacts, step }: Record<string, any> = {}) {
  if (!activeEat || now > activeEat.until) return { preempt: true, reason: 'eat_window_expired' };
  if (hazard) return { preempt: true, reason: 'fatal_hazard' };
  const effects = snapshot.effects ?? {};
  const hasPassiveDotEffect = Boolean(effects.poison || effects.wither || snapshot.isOnFire);
  const recent = snapshot.damageWindow.events?.some((e: any) => {
    if (e.at <= activeEat.startedAt) return false;
    if (e.cause && PASSIVE_DOT_CAUSES.has(e.cause)) return false;
    if (e.sourceId == null && hasPassiveDotEffect && (e.amount ?? 0) <= 2.5) return false;
    return true;
  });
  const impact = (impacts ?? imminentImpacts(snapshot, terrain)).find((i: any) =>
    i.ms <= activeEat.until - now && !stepBeatsImpact(step, i, snapshot, terrain));
  const reason = recent ? 'damage_during_eat' : impact?.kind;
  return { preempt: Boolean(reason), reason: reason ?? 'eat_window_stable' };
}

function safeToEat(footwork: any, impacts: any) {
  const e = footwork.hold.exposure;
  return footwork.supported && !e.ranged && e.clearance > 3 &&
    !impacts.some((i: any) => i.ms <= COMBAT_EAT_MS);
}

function stepBeatsImpact(step: any, impact: any, snapshot: any, terrain: any) {
  if (!step?.keys.length) return false;
  if (impact.kind === 'projectile') {
    return !projectileImpact(impact.source.projectile, step.pos, terrain, snapshot.pos, step.travelMs, snapshot.velocity);
  }
  const f = Math.min(1, impact.ms / step.travelMs);
  const { x, y, z } = snapshot.pos;
  const p = { x: x + (step.pos.x - x) * f, y: y + (step.pos.y - y) * f, z: z + (step.pos.z - z) * f };
  if (impact.kind === 'melee') return dist3d(p, impact.source.pos) > impact.source.profile.reach;
  return canCancelFuse(impact.source, p, terrain) || creeperBlastDamage(impact.source, p, terrain) === 0;
}

function sameShieldArc(origin: any, face: any, from: any) {
  if (!origin || !face) return false;
  const dx = origin.x - from.x, dz = origin.z - from.z, fx = face.x - from.x, fz = face.z - from.z;
  return dx * fx + dz * fz > 0;
}

function chooseResponse({ snapshot, pressure, footwork, terrain, shieldAvailable, shieldWarmMs, face, fuseRun }: Record<string, any>) {
  const hp = snapshot.hp + snapshot.absorption;
  const hazardousFuse = pressure.nearby.find((i: any) => i.kind === 'creeper_fuse' && i.damage >= LOW_HP);
  const heavyProjectile = pressure.nearby.find((i: any) =>
    i.kind === 'projectile' && (i.damage >= LOW_HP || i.damage >= hp * 0.45 || i.source?.projectile?.name === 'fireball' || i.source?.projectile?.name === 'wither_skull'));
  const lethal = pressure.lethalImpact;
  const primaryCandidate = [lethal, hazardousFuse, heavyProjectile]
    .filter(Boolean)
    .sort((a: any, b: any) => a.ms - b.ms)[0] ?? null;
  const serious = primaryCandidate;
  if (!serious) return { emergency: null, controlled: false };
  const burst = pressure.nearby.filter((i: any) => i.ms <= serious.ms);
  const shieldResidual = burst.reduce((sum: any, i: any) => sum +
    (i.blockable && i.ms >= shieldWarmMs && sameShieldArc(i.source.pos, serious.source.pos, snapshot.pos) ? 0 : i.damage), 0);
  const canBlock = shieldAvailable && serious.blockable && serious.ms >= shieldWarmMs && shieldResidual < hp;
  const blockMs = canBlock ? shieldWarmMs + COMBAT_TICK_MS : Infinity;
  const survives = (step: any) => burst.reduce((sum: any, i: any) => sum +
    (i === fuseRun || stepBeatsImpact(step, i, snapshot, terrain) ? 0 : i.damage), 0) < hp &&
    (serious.kind !== 'creeper_fuse' || serious === fuseRun || stepBeatsImpact(step, serious, snapshot, terrain));
  const escape = [footwork.exit, ...footwork.exits].find(step => step && survives(step));
  const stepMs = escape?.travelMs ?? Infinity;
  const responseMs = Math.min(blockMs, stepMs);
  const emergency = serious.ms <= (Number.isFinite(responseMs) ? responseMs : SHIELD_WARMUP_MS + COMBAT_TICK_MS)
    ? { ...serious, escape: escape ?? null, canBlock, responseMs, burstDamage: pressure.burstDamage } : null;
  const blockedDamage = burst.reduce((sum: any, i: any) => sum +
    (i.blockable && i.ms >= shieldWarmMs && sameShieldArc(i.source.pos, face, snapshot.pos) ? 0 : i.damage), 0);
  const controlled = Boolean(
    survives(footwork.step) ||
    escape ||
    (canBlock && blockedDamage < hp &&
      (serious.kind !== 'creeper_fuse' || (serious.ms >= shieldWarmMs && sameShieldArc(serious.source.pos, face, snapshot.pos))))
  );
  return { emergency, controlled };
}

function fuseRun(impact: any, footwork: any, ctx: any, snapshot: any) {
  const { from, terrain, sprint } = ctx;
  let best = null, bestMargin = -Infinity;
  const candidates = [footwork.step, ...footwork.exits];
  const velocity = ctx.velocity;
  const carrySpeed = Math.hypot(velocity?.x ?? 0, velocity?.z ?? 0);
  if (carrySpeed > 0.06) {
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
  snapshot, target = snapshot.contacts.find((c: any) => c.los), terrain, stepEvaluator, inside, velocity, yaw = 0,
  cooldownMs = 0, committed = null, recovering = false, postStrike = false, ranged = false,
  kit, equipped = kit?.equipped ?? Boolean(snapshot.armor || snapshot.shieldEquipped ||
    chooseMeleeWeapon([snapshot.weapon])?.isWeapon), canEat = false, inWater = false, onGround = true,
  airSupply = 300, escapeInside, episodeStore, unreachableCache, focusLocked = false,
  approachBlocked, primaryUnreachable, unreachableTargetKeys, defensiveEditAllowance = 0, chargingRanged = false,
  shieldAvailable = snapshot.shieldEquipped, shieldWarmMs = snapshot.shieldRaised ? 0 : SHIELD_WARMUP_MS,
}: Record<string, any> = {}) {
  const impacts = imminentImpacts(snapshot, terrain);
  const pressure = assessImpactPressure(snapshot, impacts);
  const survivalMargin = assessSurvivalMargin({ snapshot, kit, target: target?.entity, unreachableCache,
    approachBlocked, primaryUnreachable, unreachableTargetKeys });
  const fuse = impacts.find(i => i.kind === 'creeper_fuse');
  const projectile = impacts.find(i => i.kind === 'projectile');
  const urgentMelee = impacts.find(i => i.kind === 'melee' && i.ms <= SHIELD_WARMUP_MS + COMBAT_TICK_MS);
  const swarm = pressure.melee.filter((c: any) => c.dist - c.profile.reach <= 0.85 * c.profile.closingSpeed).length >= 2;
  const recover = needsRecovery(snapshot, recovering);
  const sawDanger = Boolean(pressure.nearby.length || pressure.ranged.length || pressure.melee.length ||
    snapshot.contacts.some((c: any) => c.threatLos && c.fuse && c.dist <= 6));
  const threats = snapshot.contacts.filter((c: any) => !c.huntOnly).map((c: any) => targetKeyOf(c.entity));
  const unarmed = !(target?.huntOnly && !sawDanger) && (!equipped || (kit && !kit.hasWeapon && !kit.armorPoints));
  const failedFight = episodeStore?.failedTactics.get('fight');
  const failedRoute = episodeStore?.failedTactics.get(episodeStore.lastDisposition);
  const retreatReason = episodeStore?.tacticStartExposure?.reason ?? failedRoute?.reason;
  const priorThreats = episodeStore?.tacticStartExposure?.threats ?? failedRoute?.threats;
  const stillWithdrawing = isEscapeDisposition(episodeStore?.lastDisposition) && SURVIVAL_REASONS.has(retreatReason) &&
    (retreatReason !== 'undergeared' || unarmed) && priorThreats?.some((key: any) => threats.includes(key));
  const abandon = unarmed || recover || survivalMargin.shouldRetreat || pressure.outmatched ||
    stillWithdrawing || failedFight?.until > snapshot.now;
  const escaping = (abandon && sawDanger) || (inWater && airSupply <= 80);
  const spacing = escaping || Boolean(fuse) || postStrike || projectile?.blockable === false || recover ||
    swarm && cooldownMs > 0;
  if (!focusLocked && !ranged && pressure.melee.length >= 2) {
    const near = pressure.melee.filter((c: any) => !survivalMargin.unreachableTargetKeys.has(targetKeyOf(c.entity)))
      .sort((a: any, b: any) => a.dist - b.dist)[0];
    if (near && (!target || near.reach <= snapshot.attackReach &&
        (target.reach > snapshot.attackReach || near.dist + .65 < target.dist))) target = near;
  }
  const lateFuse = fuse && fuse.ms <= SHIELD_WARMUP_MS + 4 * COMBAT_TICK_MS;
  const danger = (lateFuse || fuse && fuse.ms <= (projectile?.ms ?? Infinity)) ? fuse : projectile ?? fuse ?? urgentMelee;
  const drawing = pressure.ranged.find((c: any) => c.drawing && !c.profile.unblockable);
  const face = danger?.source.pos ?? drawing?.pos ?? target?.pos;
  const guardingArcher = !swarm && (drawing || (snapshot.shieldRaised && pressure.ranged.length >= 1 &&
    snapshot.projectiles.length > 0 && pressure.ranged[0].dist > snapshot.attackReach));
  const reangleWithShield = failedFight?.until > snapshot.now && !unarmed && !recover && !survivalMargin.shouldRetreat &&
    !pressure.outmatched && snapshot.shieldRaised && guardingArcher;
  let shield = shieldAvailable && Boolean(lateFuse || !escaping &&
    (danger?.blockable && danger !== fuse && (!swarm || !projectile && danger === urgentMelee) || guardingArcher) || reangleWithShield);
  const effects = snapshot.effects ?? {};
  const sprint = snapshot.food >= SPRINT_FOOD && !inWater && !effects.blindness;
  const deflectTarget = (snapshot.projectiles ?? []).find((p: any) => {
    if (p?.id == null || !isDeflectableProjectile(p)) return false;
    const d = Number.isFinite(p.dist) ? p.dist : (snapshot.pos && p.pos ? dist3d(snapshot.pos, p.pos) : Infinity);
    if (d > 4.5) return false;
    const imp = impacts.find((i: any) => i.kind === 'projectile' && i.source?.projectile === p);
    const speed = p.velocity ? Math.hypot(p.velocity.x ?? 0, p.velocity.y ?? 0, p.velocity.z ?? 0) : 0;
    const eta = Number.isFinite(p.etaMs) ? p.etaMs : (imp ? imp.ms : (speed > 0.05 ? Math.round((d / speed) * 50) : 9999));
    return eta <= 900;
  }) ?? null;
  const rangedStandoff = ranged && target?.entity.name === 'witch';

  const core = { snapshot, target, kit, recover, face, impacts, pressure, survivalMargin, sawDanger, threats,
    tacticDistance: rangedStandoff ? Math.max(0, 10.5 - target.dist, target.dist - 12) : target?.reach,
    recharging: cooldownMs > 0 && target?.reach <= snapshot.attackReach,
    chargingRanged,
  };
  if (!snapshot.pos) return { ...core, disposition: abandon ? 'none' : target ? 'fight' : 'none',
    shield, emergency: null, controlled: false, action: 'hold' };
  const retreat = escaping || Boolean(fuse);
  const stepCtx = { from: snapshot.pos, terrain, stepEvaluator, inside: retreat ? escapeInside : inside, velocity, sprint };
  const options = { snapshot, target, facing: face, terrain, stepEvaluator, inside: stepCtx.inside, velocity, yaw,
    phase: retreat ? 'escape' : spacing ? 'space' : 'engage', cooldownMs, committed, sprint, shield, inWater, rangedStandoff,
    flank: swarm,
    allowEscape: retreat, committedRoute: episodeStore?.tacticStartExposure?.route,
    blockedHeading: failedRoute?.until > snapshot.now ? failedRoute.heading : null };
  let footwork = planFootwork(options);
  let coveredFuse = null;
  const activeFuses = impacts.filter((i: any) => i.kind === 'creeper_fuse');
  if (fuse) {
    const continuing = Math.hypot(velocity?.x ?? 0, velocity?.z ?? 0) > 0.06 && !snapshot.shieldRaised;
    const run = !lateFuse || continuing || !shieldAvailable ? fuseRun(fuse, footwork, stepCtx, snapshot) : null;
    const runEscapesAllFuses = Boolean(run && activeFuses.every((f: any) =>
      f === fuse || canCancelFuse(f.source, run.pos, terrain) || creeperBlastDamage(f.source, run.pos, terrain) === 0));
    if (run && !projectile && runEscapesAllFuses) {
      footwork.step = run.keys.includes('forward') && !shield ? run : {
        ...run, keys: ['forward'], yaw: Math.atan2(snapshot.pos.x - run.pos.x, snapshot.pos.z - run.pos.z),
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
  const response = chooseResponse({ snapshot, pressure, footwork, terrain, shieldAvailable, shieldWarmMs,
    face: shield ? face : null, fuseRun: coveredFuse });
  const rangedOrigins = pressure.ranged.map((c: any) => c.pos).filter(Boolean);
  const escapeGoal = footwork.escapeRoute?.goal ?? exit?.pos;
  const underCover = rangedOrigins.length > 0 && footwork.escapeRoute?.exposure.cover > 0 &&
    footwork.escapeRoute!.exposure.ranged < hold.exposure.ranged;
  const disposition = retreat ? (underCover ? 'take_cover' : 'break_contact') :
    recover ? 'recover' : target && !unarmed ? 'fight' : 'none';
  const base = { ...core, target, shield, deflectTarget, ...footwork, ...response, disposition, rangedOrigins,
    retreatTo: retreat ? escapeGoal : null, awayFrom: retreat ? face ?? snapshot.contacts[0]?.pos : null,
    reason: unarmed && sawDanger ? 'undergeared' : survivalMargin.reason ?? (recover ? 'combat_recover' : fuse ? 'creeper_fuse' :
      pressure.outmatched ? 'crossfire_or_swarm' : stillWithdrawing && sawDanger ? retreatReason :
        failedFight?.until > snapshot.now ? 'tactic_stalled' : null) };
  if (recover && !fuse && safeToEat(footwork, impacts)) {
    const walk = planRecoveryWalk(base, terrain);
    return { ...base, disposition: 'recover', step: walk ?? hold, action: canEat ? 'eat' : 'hold', shield: false };
  }
  if (escaping && cornered && !fuse) {
    const defensiveEditAllowed = rangedOrigins.length > 0 && defensiveEditAllowance >= 1 && kit?.scaffoldBlocks > 0;
    const blocker = snapshot.contacts.filter((c: any) => !c.huntOnly && c.los && !c.fuse?.active && c.reach <= snapshot.attackReach &&
      (c === target || !focusLocked)).sort((a: any, b: any) => a.dist - b.dist)[0];
    const sprintReset = sprint && onGround;
    const jumpCrit = !sprintReset && hold.jumpClear && onGround && !hold.ledge;
    if (blocker && supported && (sprintReset || jumpCrit) && cooldownMs <= 0 && !shield) {
      return { ...base, target: blocker, action: 'strike', cornerCounter: true, defensiveEditAllowed,
        sprintReset, jumpCrit };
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
      (!target.fuse || (!target.fuse.active && supported && exit)) && !(hold.ledge && !footwork.step.ledge)) {
    const meleeGap = !target.fuse && !target.profile.ranged &&
      target.dist - target.profile.reach > target.profile.closingSpeed * 0.4;
    const jumpCrit = sprint && !effects.blindness && onGround && hold.jumpClear && !shield && !hold.ledge &&
      Math.hypot(velocity?.x ?? 0, velocity?.z ?? 0) < 0.04 &&
      snapshot.contacts.length === 1 && target.reach <= 2.7 && (target.drinking || meleeGap) && !projectile;
    const sprintReset = sprint && !jumpCrit && Boolean(verifiedAdvance && (!target.fuse || exit));
    return { ...base, action: 'strike', sprintReset, jumpCrit };
  }
  return { ...base, action: footwork.step === hold ? 'hold' : 'step',
    sprint: sprint && !shield && (!target.los || target.rangedLos) };
}

/** Eat on the move only when the reduced item-use speed still leaves a safe lane. */
export function planRecoveryWalk(decision: any, terrain: any) {
  const { snapshot, step, hold, impacts } = decision;
  if (!step?.keys.length || step.jump || step.ledge || step.exposure?.ranged || step.exposure?.melee) return null;
  const slowed = { ...step, travelMs: dist3d(snapshot.pos, step.pos) * 1000 / ITEM_USE_SPEED };
  return !hold.ledge && !snapshot.projectiles.some((p: any) => projectileImpact(p, slowed.pos, terrain, snapshot.pos,
    slowed.travelMs, snapshot.velocity)) && !impacts.some((i: any) => i.ms <= COMBAT_EAT_MS && !stepBeatsImpact(slowed, i, snapshot, terrain))
    ? slowed : null;
}

function observeTactic(store: any, d: any) {
  const { snapshot: { now, pos, hp, food }, disposition, target, step, hold, sawDanger, escapeRoute } = d;
  const previous = store.tacticStartExposure;
  store.lastDisposition = disposition;
  for (const [key, failure] of store.failedTactics) if (failure.until <= now) store.failedTactics.delete(key);
  if (!sawDanger || !hold || !['step', 'hold'].includes(d.action) ||
      (disposition === 'fight' && (d.recharging || d.chargingRanged)) || (d.shield && d.controlled)) {
    store.tactic = disposition;
    store.tacticStartedAt = now;
    store.tacticStartExposure = null;
    return false;
  }
  const point = escapeRoute?.goal ?? d.retreatTo;
  const next = { route: escapeRoute?.waypoints, pos: { ...pos }, risk: escapeRisk(hold.exposure), hp, food,
    reach: d.tacticDistance ?? Infinity, target: targetKeyOf(target?.entity), goal: point, reason: d.reason, threats: d.threats,
    heading: step?.keys.length ? escapeHeading(pos, step.pos) : null };
  const progressed = previous && (next.risk < previous.risk - 0.45 ||
    (previous.goal && dist3d(pos, previous.goal) + 0.3 < dist3d(previous.pos, previous.goal)) ||
    (disposition === 'fight' && next.reach + 0.35 < previous.reach) || hp > previous.hp || food > previous.food);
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
export function decideCombat(ctx: any) {
  const d = decideCombatTick(ctx);
  if (!ctx.episodeStore || !observeTactic(ctx.episodeStore, d)) return d;
  const alternate = decideCombatTick(ctx);
  observeTactic(ctx.episodeStore, alternate);
  return alternate;
}

/** Driver adapter: equipment and lease intents; the Encounter executes the local decision. */
export function planTacticalDefense(ctx: Record<string, any> = {}) {
  const snapshot = ctx.encounterDecision?.snapshot ?? buildCombatSnapshot({
    ...ctx, rawThreats: ctx.threatSample?.threats ?? ctx.threats,
  });
  const shieldAvailable = snapshot.shieldEquipped && !(ctx.shieldCooldownMs > 0);
  const focus = snapshot.contacts.find((c: any) => c.los) ??
    snapshot.contacts.find((c: any) => c.dist <= 12 && isRecentAttacker(c.entity, snapshot.recentAttackers, snapshot.now));
  const decision = ctx.encounterDecision ?? decideCombat({ ...ctx, snapshot, target: focus, shieldAvailable });
  rememberCombatDecision(ctx.threatSample, decision);
  const { target, emergency, face } = decision;
  const targetId = emergency?.source.entity.id ?? target?.entity.id ?? null;
  const defend = (action: any, reason: any, fields: Record<string, any> = {}) => ({ action, reason, targetId, decision, ...fields });
  if (emergency?.canBlock && !snapshot.shieldRaised) {
    return defend('shield_block', emergency.kind, { holdMs: SHIELD_WARMUP_MS + Math.ceil(emergency.ms), urgent: true });
  }
  if (emergency?.escape) return defend('retreat', emergency.kind, { to: emergency.escape.pos, awayFrom: face, urgent: true });
  if (!snapshot.shieldEquipped && ctx.hasShieldInBag && !ctx.equipment?.offhand && (!target || target.rangedLos)) {
    return defend('equip_shield', target ? 'ranged_need_shield' : 'calm_equip_shield', { slot: ctx.shieldSlot });
  }
  if (isEscapeDisposition(decision.disposition) && !decision.cornerCounter) {
    return defend('retreat', decision.reason, { to: decision.retreatTo, awayFrom: decision.awayFrom, urgent: true });
  }
  if (target) return defend('engage', decision.recover ? 'combat_recover'
    : target.rangedLos ? (target.dist <= 3.5 ? 'ranged_close_counter' : 'ranged_rush') : 'fight_first');
  const upgrade = snapshot.contacts.length === 0 && chooseBetterArmor(ctx.items, ctx.equipment, { dimension: ctx.dimension ?? ctx.threatSample?.scope?.dimension });
  return upgrade ? defend('equip_armor', 'calm_armor_upgrade', upgrade)
    : defend('none', snapshot.contacts.length ? 'no_visible_target' : 'calm');
}
