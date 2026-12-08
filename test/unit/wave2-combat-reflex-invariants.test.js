import assert from 'node:assert/strict';
import test from 'node:test';

import { AutonomyStack, AUTONOMY_TIERS } from '#dist/body/autonomy-stack.js';
import { decideCombat } from '#dist/body/combat/defense-planner.js';
import { chooseMeleeWeapon } from '#dist/body/combat/melee.js';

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
