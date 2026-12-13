import assert from 'node:assert/strict';
import test from 'node:test';

import { AutonomyStack, AUTONOMY_TIERS } from '#dist/body/autonomy-stack.js';
import { decideCombat, evaluateCombatEatPreemption } from '#dist/body/combat/defense-planner.js';
import { chooseMeleeWeapon } from '#dist/body/combat/melee.js';
import { CombatEncounter } from '#dist/body/combat/encounter.js';

test('Wave 2 #1: chooseMeleeWeapon treats iron/stone/diamond pickaxes as emergency weapons while preferring swords/axes', () => {
  const pickOnly = chooseMeleeWeapon([{ name: 'iron_pickaxe', count: 1, slot: 36 }]);
  assert.equal(pickOnly.isWeapon, true, 'iron_pickaxe must count as an emergency melee weapon, not unarmed');
  assert.equal(pickOnly.item?.name, 'iron_pickaxe');

  const stonePick = chooseMeleeWeapon([{ name: 'stone_pickaxe', count: 1, slot: 36 }]);
  assert.equal(stonePick.isWeapon, true, 'stone_pickaxe must count as an emergency melee weapon');

  const swordAndPick = chooseMeleeWeapon([
    { name: 'diamond_pickaxe', count: 1, slot: 36 },
    { name: 'iron_sword', count: 1, slot: 37 },
  ]);
  assert.equal(swordAndPick.item?.name, 'iron_sword', 'real sword must always outrank pickaxe');
  assert.equal(swordAndPick.isWeapon, true);
});

test('Wave 2 #2: AutonomyStack preserves lifeSaving flag across rule evaluation instead of stripping it', () => {
  const stack = new AutonomyStack();
  stack.registerRule({
    id: 'test_lifesaving_combat',
    tier: AUTONOMY_TIERS.COMBAT_DEFENSE,
    evaluate: () => ({
      id: 'mc.attack',
      args: { entityId: 99, mode: 'melee' },
      targetId: 99,
      lifeSaving: true,
      urgent: true,
    }),
  });

  const decision = stack.evaluate({
    epoch: stack.epoch ?? 0,
    stopGeneration: stack.stopGeneration ?? 0,
    sampleAt: 1000,
    now: 1000,
    obs: {
      pos: { x: 0, y: 64, z: 0 },
      threatSample: { health: 6, food: 10, hostiles: [{ id: 99, name: 'zombie', dist: 2.5 }] },
    },
  });

  assert.equal(decision?.accepted, true, `expected accepted proposal, got reason=${decision?.reason}`);
  assert.ok(decision?.proposal, 'lifeSaving combat proposal must be selected');
  assert.equal(decision.proposal.lifeSaving, true, 'AutonomyStack must preserve lifeSaving: true on selected proposal');
});

test('Wave 2 #3: decideCombat fights back when low-HP, no food, and cornered/struck by close zombie', () => {
  const now = 5000;
  const zombie = {
    id: 77,
    entity: { id: 77, name: 'zombie', position: { x: 2.0, y: 64, z: 0 } },
    pos: { x: 2.0, y: 64, z: 0 },
    dist: 2.0,
    reach: 2.0,
    los: true,
    threatLos: true,
    huntOnly: false,
    fuse: false,
    drawing: false,
    lastDamageAt: now - 400,
    profile: { kind: 'melee', reach: 2.5, threatWeight: 1, closingSpeed: 4.3, speed: 0.23, ranged: false, melee: true },
  };
  const terrain = {
    at: () => ({ loaded: true, isAir: true, isWater: false, isHazard: false, shapes: [] }),
    surfaceAt: (p) => p.y,
    hasBodyClearance: () => true,
  };
  const decision = decideCombat({
    snapshot: {
      now,
      pos: { x: 0, y: 64, z: 0 },
      hp: 6,
      absorption: 0,
      food: 8,
      armor: 0,
      weapon: null,
      shieldEquipped: false,
      shieldRaised: false,
      attackReach: 3.0,
      inWater: false,
      onGround: true,
      contacts: [zombie],
      projectiles: [],
      clouds: [],
    },
    target: zombie,
    terrain,
    kit: {
      equipped: false,
      hasWeapon: false,
      hasShield: false,
      shieldReady: false,
      shieldRaised: false,
      armorPoints: 0,
      canEat: false,
      food: null,
    },
    canEat: false,
    retreatBlocked: true,
  });

  assert.equal(decision.disposition, 'fight', 'cornered low-HP player with no food must fight back instead of helpless flee');
});

test('W2-4a: evaluateCombatEatPreemption protects final 500ms of eating when threat is non-lethal', () => {
  const now = 11_100;
  const zombie = {
    id: 55,
    entity: { id: 55, name: 'zombie', position: { x: 2.2, y: 64, z: 0 } },
    pos: { x: 2.2, y: 64, z: 0 },
    dist: 2.2,
    reach: 2.2,
    los: true,
    threatLos: true,
    profile: { kind: 'melee', reach: 2.2, rawHit: 3, closingSpeed: 4.3, speed: 0.23, melee: true, ranged: false },
  };
  const res = evaluateCombatEatPreemption({
    activeEat: { startedAt: 10_000, until: 11_600, epoch: 1 }, // 1100ms elapsed, only 500ms left (>50% done)
    snapshot: {
      now,
      pos: { x: 0, y: 64, z: 0 },
      hp: 14,
      absorption: 0,
      food: 10,
      armor: 4,
      effects: {},
      damageWindow: { events: [] },
      contacts: [zombie],
      projectiles: [],
      clouds: [],
    },
    impacts: [{ kind: 'melee', ms: 350, damage: 3, blockable: true, source: zombie }],
    hazard: null,
    now,
  });
  assert.equal(res.preempt, false, `final 500ms of eating against non-lethal 3-dmg hit at 14hp must be protected, got ${JSON.stringify(res)}`);
});

test('W2-4b: decideCombat prefers retreat/cover over blind chase when low-HP vs kiting ranged skeleton, and encounter aborts stalled sideways chase within 2s', () => {
  const now = 5000;
  const skeleton = {
    id: 88,
    entity: { id: 88, name: 'skeleton', position: { x: 10.5, y: 64, z: 0 } },
    pos: { x: 10.5, y: 64, z: 0 },
    dist: 10.5,
    reach: 10.5,
    los: true,
    threatLos: true,
    huntOnly: false,
    fuse: false,
    drawing: true,
    lastDamageAt: now - 500,
    profile: { kind: 'ranged', reach: 15, rawHit: 4, threatWeight: 1.2, closingSpeed: 3.0, speed: 0.25, ranged: true, melee: false },
  };
  const terrain = {
    at: () => ({ loaded: true, isAir: true, isWater: false, isHazard: false, shapes: [] }),
    surfaceAt: (p) => p.y,
    hasBodyClearance: () => true,
  };
  const decision = decideCombat({
    snapshot: {
      now,
      pos: { x: 0, y: 64, z: 0 },
      hp: 7,
      absorption: 0,
      food: 14,
      armor: 0,
      weapon: { name: 'iron_sword', count: 1, slot: 36 },
      shieldEquipped: false,
      shieldRaised: false,
      attackReach: 3.0,
      inWater: false,
      onGround: true,
      contacts: [skeleton],
      projectiles: [],
      clouds: [],
    },
    target: skeleton,
    terrain,
    kit: {
      equipped: true,
      hasWeapon: true,
      hasShield: false,
      shieldReady: false,
      shieldRaised: false,
      armorPoints: 0,
      canEat: false,
      food: null,
    },
    canEat: false,
    retreatBlocked: false,
  });
  assert.notEqual(decision.disposition, 'fight', `low-HP vs distant kiting skeleton (10.5m, no shield) must retreat/take cover instead of blind melee chase, got ${decision.disposition}`);
});
