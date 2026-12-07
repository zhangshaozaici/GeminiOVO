import test from 'node:test';
import assert from 'node:assert/strict';
import minecraftData from 'minecraft-data';

import { AUTONOMY_TIERS as T } from '../../dist/contracts/index.js';
import { isProtectedFriendlyEntity } from '../../dist/policy/index.js';
import {
  buildCombatSnapshot,
  assessSurvivalMargin,
  assessImpactPressure,
  estimateConservativeDpsUpperBound,
  eligibleCombatTarget,
} from '../../dist/body/combat/targeting.js';
import { decideCombat } from '../../dist/body/combat/defense-planner.js';
import { createCombatEpisodeStore } from '../../dist/body/combat/defense-adapter.js';
import { checkMeleeSweep } from '../../dist/body/combat/melee.js';
import { shouldKeepShieldOnMove } from '../../dist/body/autonomy/combat-arbitration.js';
import { AutonomyStack } from '../../dist/body/autonomy-stack.js';

const mcData = minecraftData('1.20.1');
const pt = (x, y = 64, z = 0) => ({ x, y, z });

const flatTerrain = {
  at: (p) => {
    const y = Math.floor(p.y);
    return y <= 63
      ? { loaded: true, name: 'end_stone', isSolidFloor: true, isFullBlock: true, isAir: false, isWater: false, isLava: false, isHazard: false, shapes: [[0, 0, 0, 1, 1, 1]] }
      : { loaded: true, name: 'air', isSolidFloor: false, isFullBlock: false, isAir: true, isWater: false, isLava: false, isHazard: false, shapes: [] };
  },
  clearRay: () => true,
};

test('Track A1: Circling Ender Dragon + 1 Enderman does not panic-flee full-HP armored bot; environmental damage does not inflate combat DPS', () => {
  const dragon = { id: 10, name: 'ender_dragon', type: 'hostile', pos: pt(18, 92, 0), hasLineOfSight: true, rangedLos: true, width: 16, height: 8 };
  const enderman = { id: 11, name: 'enderman', type: 'mob', pos: pt(2.6, 64, 0), hasLineOfSight: true, aggressive: true, width: 0.6, height: 2.9 };
  const kit = { equipped: true, hasWeapon: true, armorPoints: 15, toughness: 0, shieldAvailable: true };

  const margin = assessSurvivalMargin({
    hp: 20, food: 20, armor: 15, toughness: 0, pos: pt(0.5, 64, 0),
    threats: [dragon, enderman], entitiesByName: mcData.entitiesByName,
    recentAttackers: new Set([11]), shieldEquipped: true, kit, now: 5000,
  });
  assert.equal(margin.shouldRetreat, false, `full-HP armored bot fighting 1 enderman under circling dragon must not retreat (margin=${JSON.stringify(margin)})`);

  // Environmental fall damage right before seeing 1 zombie must not inflate observed DPS into fleeing
  const envMargin = assessSurvivalMargin({
    hp: 14, food: 20, armor: 8, pos: pt(0.5, 64, 0),
    threats: [{ id: 12, name: 'zombie', type: 'hostile', pos: pt(3, 64, 0), hasLineOfSight: true }],
    entitiesByName: mcData.entitiesByName,
    damageWindow: {
      windowMs: 10000,
      totalLoss: 6,
      lastDamageAt: 4800,
      events: [{ at: 4800, amount: 6, cause: 'fall' }],
    },
    kit: { equipped: true, hasWeapon: true, armorPoints: 8, toughness: 0 },
    now: 5000,
  });
  assert.equal(envMargin.shouldRetreat, false, 'fall damage should not trigger combat retreat against 1 zombie');

  // Melee mob behind wall (no LOS) must not add full hypothetical DPS
  const walledDps = estimateConservativeDpsUpperBound({
    hp: 20, armor: 0, pos: pt(0.5, 64, 0),
    threats: [{ id: 13, name: 'zombie', type: 'hostile', pos: pt(2.5, 64, 0), hasLineOfSight: false, los: false }],
    entitiesByName: mcData.entitiesByName, now: 5000,
  });
  assert.ok(walledDps < 1.5, `walled melee mob without LOS should not contribute full DPS (got ${walledDps})`);
});

test('Track A2: needsRecovery does not flee with 0 food on low hunger or <16 HP; fast/teleporting chasers counter-attack instead of open-field fleeing', () => {
  const enderman = { id: 21, name: 'enderman', type: 'mob', pos: pt(2.5, 64, 0), hasLineOfSight: true, aggressive: true, width: 0.6, height: 2.9 };
  const snapLowFood = buildCombatSnapshot({
    hp: 18, food: 5, armor: 15, pos: pt(0.5, 64, 0),
    threats: [{ id: 20, name: 'zombie', type: 'hostile', pos: pt(2.5, 64, 0), hasLineOfSight: true }],
    entitiesByName: mcData.entitiesByName, now: 5000,
  });
  const decNoFood = decideCombat({
    snapshot: snapLowFood,
    target: snapLowFood.contacts[0],
    terrain: flatTerrain,
    kit: { equipped: true, hasWeapon: true, armorPoints: 15, toughness: 0, shieldAvailable: false },
    canEat: false,
    onGround: true,
  });
  assert.equal(decNoFood.disposition, 'fight', '18 HP armored bot with 5 hunger and NO food must fight, not flee forever');

  // Enderman close attack when bot holds iron pickaxe (already hit) -> must counter-attack instead of open-field fleeing
  const snapEnderman = buildCombatSnapshot({
    hp: 13, food: 18, armor: 0, pos: pt(0.5, 64, 0),
    threats: [enderman],
    recentAttackers: new Set([21]),
    damageWindow: { windowMs: 10000, totalLoss: 7, lastDamageAt: 4700, events: [{ at: 4700, amount: 7, sourceId: 21 }] },
    entitiesByName: mcData.entitiesByName, now: 5000,
  });
  const decEnderman = decideCombat({
    snapshot: snapEnderman,
    target: snapEnderman.contacts[0],
    terrain: flatTerrain,
    kit: { equipped: false, hasWeapon: false, armorPoints: 0, toughness: 0, shieldAvailable: false },
    canEat: false,
    onGround: true,
  });
  assert.equal(decEnderman.disposition, 'fight', 'close aggroed enderman that already hit the bot must trigger counter-attack, not futile open-field flee');

  // Same for fast chaser (spider) at 2.5m when already hit at moderate HP
  const spider = { id: 22, name: 'spider', type: 'hostile', pos: pt(2.5, 64, 0), hasLineOfSight: true, width: 1.4, height: 0.9 };
  const snapSpider = buildCombatSnapshot({
    hp: 12, food: 18, armor: 6, pos: pt(0.5, 64, 0),
    threats: [spider],
    recentAttackers: new Set([22]),
    damageWindow: { windowMs: 10000, totalLoss: 2, lastDamageAt: 4800, events: [{ at: 4800, amount: 2, sourceId: 22 }] },
    entitiesByName: mcData.entitiesByName, now: 5000,
  });
  const decSpider = decideCombat({
    snapshot: snapSpider,
    target: snapSpider.contacts[0],
    terrain: flatTerrain,
    kit: { equipped: true, hasWeapon: true, armorPoints: 6, toughness: 0, shieldAvailable: true },
    canEat: false,
    onGround: true,
  });
  assert.equal(decSpider.disposition, 'fight', 'fast spider chasing armored bot must be fought, not fled from');
});

test('Track A3: observeTactic does not flip fight into break_contact during post-knockback cooldown or active shield guard', () => {
  const store = createCombatEpisodeStore();
  const skeleton = { id: 30, name: 'skeleton', type: 'hostile', pos: pt(6, 64, 0), hasLineOfSight: true, rangedLos: true, drawing: true };
  for (let now = 1000; now <= 1700; now += 100) {
    const snap = buildCombatSnapshot({
      hp: 18, food: 20, armor: 10, pos: pt(0.5, 64, 0),
      threats: [skeleton],
      shield: { equipped: true, raised: true },
      entitiesByName: mcData.entitiesByName, now,
    });
    const d = decideCombat({
      snapshot: snap,
      target: snap.contacts[0],
      terrain: flatTerrain,
      kit: { equipped: true, hasWeapon: true, armorPoints: 10, toughness: 0, shieldAvailable: true },
      shieldAvailable: true,
      hasCombatLease: true,
      episodeStore: store,
      onGround: true,
    });
    assert.notEqual(d.reason, 'tactic_stalled', `blocking skeleton arrow at t=${now} must not flip fight into tactic_stalled retreat`);
  }

  // Post-knockback sword recharge at 3.5m must not trip tactic_stalled
  const store2 = createCombatEpisodeStore();
  const zombie = { id: 31, name: 'zombie', type: 'hostile', pos: pt(3.5, 64, 0), hasLineOfSight: true };
  for (let now = 1000; now <= 1650; now += 100) {
    const snap = buildCombatSnapshot({
      hp: 20, food: 20, armor: 10, pos: pt(0.5, 64, 0),
      threats: [zombie],
      entitiesByName: mcData.entitiesByName, now,
    });
    const d = decideCombat({
      snapshot: snap,
      target: snap.contacts[0],
      terrain: flatTerrain,
      kit: { equipped: true, hasWeapon: true, armorPoints: 10, toughness: 0, shieldAvailable: false },
      cooldownMs: 400,
      hasCombatLease: true,
      episodeStore: store2,
      onGround: true,
    });
    assert.notEqual(d.reason, 'tactic_stalled', `recharging weapon at 3.5m at t=${now} must not flip fight into tactic_stalled`);
  }
});

test('Track A4: Enderman stared_at metadata is aggressive, angry neutral bystanders do not block sword sweep, Tier 20 retreat keeps shield raised', () => {
  const staredEnderman = { id: 40, name: 'enderman', type: 'mob', metadata: { 18: true }, pos: pt(3, 64, 0) };
  assert.equal(eligibleCombatTarget(staredEnderman, { defense: true, entitiesByName: mcData.entitiesByName }), true, 'enderman metadata[18] stared_at must be recognized as aggressive');

  const angrySecondEnderman = { id: 41, name: 'enderman', type: 'mob', metadata: { 17: true }, pos: pt(2.2, 64, 0.5) };
  assert.equal(isProtectedFriendlyEntity(angrySecondEnderman), false, 'angry enderman must not be treated as protected neutral bystander');
  const sweep = checkMeleeSweep({
    attackerPos: pt(0.5, 64, 0),
    targetPos: pt(2.0, 64, 0),
    target: staredEnderman,
    entities: [staredEnderman, angrySecondEnderman],
    entitiesByName: mcData.entitiesByName,
  });
  assert.equal(sweep.safe, true, 'sweep near a second angry enderman must remain safe');

  // Tier 20 retreat using { to: plan.retreatTo } (without awayFrom) MUST keep offhand shield raised
  assert.equal(shouldKeepShieldOnMove({
    inCombat: false,
    isReflex: true,
    args: { to: pt(-5, 64, 0) },
    ctx: { reflexIntent: { tier: T.THREAT_RESPONSE, ruleId: 'slot_20' } },
    hasOffhandShield: true,
    shieldActive: true,
  }), true, 'Tier 20 retreat with to (without awayFrom) must keep shield raised');

  // Recovering readiness state must allow armed Tier 30 self-defense > 3.5m when taking hits / close pursuit
  const stack = new AutonomyStack();
  stack.ensureSlotRules();
  stack.setEpoch(2, 'respawn');
  const obs = new Map();
  obs.set(T.COMBAT_DEFENSE, {
    id: 'mc.attack',
    args: { entityId: 40, target: 'enderman', mode: 'auto', radius: 12 },
    targetId: 40,
    target: 'enderman',
    reason: 'fight_first',
  });
  obs.pos = pt(0.5, 64, 0);
  obs.threatSample = {
    hp: 20, food: 20, armor: 10, pos: pt(0.5, 64, 0),
    weapon: { name: 'iron_sword', count: 1 },
    threats: [{ id: 40, name: 'enderman', pos: pt(5.0, 64, 0), hasLineOfSight: true, aggressive: true }],
    recentAttackers: new Set([40]),
    damageWindow: { windowMs: 10000, totalLoss: 0, lastDamageAt: null, events: [] },
  };
  const ev = stack.evaluate({ obs, epoch: 2, stopGeneration: 0, sampleAt: 1000 });
  assert.equal(ev.accepted, true, 'armed bot in recovering state must be allowed to fight back at 5m');
});

test('Review Regression MF1.4: assessImpactPressure respects shield cooldown/axeBreaker and standAndFightChaser excludes vindicator/wither/unreachable', () => {
  const vindicator = { id: 70, name: 'vindicator', type: 'mob', pos: pt(2.2, 64, 0), velocity: pt(-0.15, 0, 0), hasLineOfSight: true, aggressive: true };
  const zombie = { id: 71, name: 'zombie', type: 'mob', pos: pt(2.0, 64, 0.4), velocity: pt(-0.1, 0, 0), hasLineOfSight: true, aggressive: true };
  const snap = buildCombatSnapshot({
    hp: 8, food: 18, armor: 0, pos: pt(0.5, 64, 0),
    shieldEquipped: true, shieldRaised: true,
    entities: [vindicator, zombie],
    entitiesByName: mcData.entitiesByName,
    now: 1000,
  });
  // With shield on cooldown (shieldAvailable=false), burst damage cannot be discounted as blocked.
  const pressureCooldown = assessImpactPressure(snap, undefined, undefined, false);
  assert.equal(pressureCooldown.outmatched, true, 'shield on cooldown must not discount lethal burst damage');

  // With vindicator (axeBreaker) + spider, standAndFightChaser must NOT suppress survival retreat.
  const spider = { id: 72, name: 'spider', type: 'mob', pos: pt(2.5, 64, 0), hasLineOfSight: true, aggressive: true };
  const snapAxe = buildCombatSnapshot({
    hp: 10, food: 18, armor: 4, pos: pt(0.5, 64, 0),
    weapon: { name: 'iron_sword', count: 1 },
    shieldEquipped: true, shieldRaised: false,
    entities: [vindicator, spider],
    entitiesByName: mcData.entitiesByName,
    effects: { wither: 1 },
    now: 1000,
  });
  const dec = decideCombat({
    snapshot: snapAxe,
    terrain: flatTerrain,
    kit: { equipped: true, hasWeapon: true, armorPoints: 4, shieldAvailable: false },
    shieldAvailable: false,
    primaryUnreachable: true,
    episodeStore: createCombatEpisodeStore(),
  });
  assert.notEqual(dec.disposition, 'fight', 'vindicator + wither + unreachable primary must not force standAndFightChaser');
});
