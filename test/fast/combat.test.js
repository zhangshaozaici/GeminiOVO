import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Vec3 } from 'vec3';
import { validateCapabilityArgs } from '../../dist/contracts/index.js';
import {
  NON_COMBAT_ENTITY_NAMES,
  isPlayerEntity,
  isNonCombatEntity,
  isHostileEntity,
  assertLegalCombatTarget,
  canSweepSafely,
} from '../../dist/policy/entity-policy.js';
import { createMutationRecord } from '../../dist/body/action-txn.js';
import { combatEpisodeEvidence, CombatEvidenceTracker } from '../../dist/body/combat/evidence.js';
import * as melee from '../../dist/body/combat/melee.js';
import {
  WEAPON_COOLDOWN_TICKS,
  resolveAttackCooldownMs,
  checkMeleeSweep,
  chooseMeleeWeapon,
} from '../../dist/body/combat/melee.js';
import {
  rankThreats,
  applyArmorDamageReduction,
  estimateEffectiveHp,
  estimateConservativeDpsUpperBound,
  assessSurvivalMargin,
  assessReflexThreat,
  UnreachableTargetCache,
} from '../../dist/body/combat/targeting.js';
import * as targeting from '../../dist/body/combat/targeting.js';
import * as threatSampleMod from '../../dist/body/world-query/threat-sample.js';
import { ARMOR_STATS, buildThreatSample } from '../../dist/body/world-query/threat-sample.js';
import { chooseBetterArmor, decideCombat, planTacticalDefense } from '../../dist/body/combat/defense-planner.js';
import { buildFullCombatKit, createCombatEpisodeStore, evaluateDefenseIntent } from '../../dist/body/combat/defense-adapter.js';
import * as projectile763 from '../../dist/body/combat/projectile-763.js';
import * as encounterMod from '../../dist/body/combat/encounter.js';
import { isShieldBlocking, SHIELD_WARMUP_MS } from '../../dist/body/v5/use-executor.js';
import { FakeBodyAdapter } from '../../dist/body/testing/fake-body-adapter.js';
import { createMineflayerDriver } from '../../dist/body/mineflayer-driver.js';
import { TerrainView } from '../../dist/body/navigation/terrain.js';
import { AutonomyStack, AUTONOMY_TIERS as T } from '../../dist/body/autonomy-stack.js';
import { planFootwork, verifyCombatStep } from '../../dist/body/combat/footwork.js';

const MOCK_ENTITIES_BY_NAME = Object.freeze({
  zombie: { name: 'zombie', type: 'hostile', category: 'Hostile mobs' },
  skeleton: { name: 'skeleton', type: 'hostile', category: 'Hostile mobs' },
  creeper: { name: 'creeper', type: 'hostile', category: 'Hostile mobs' },
  pillager: { name: 'pillager', type: 'hostile', category: 'Hostile mobs' },
  slime: { name: 'slime', type: 'mob', category: 'Hostile mobs' },
  hoglin: { name: 'hoglin', type: 'animal', category: 'Hostile mobs' },
  cow: { name: 'cow', type: 'animal', category: 'Passive mobs' },
  player: { name: 'player', type: 'player', category: 'UNKNOWN' },
});

test('entity policy classifies players, non-combat entities, and hostiles and blocks illegal targets', () => {
  assert.equal(isPlayerEntity({ type: 'player', name: 'Alex' }), true);
  assert.equal(isPlayerEntity({ name: 'player' }), true);
  assert.equal(isPlayerEntity({ name: 'zombie', type: 'hostile' }), false);
  assert.equal(isPlayerEntity(null), false);

  for (const name of ['item', 'experience_orb', 'arrow', 'trident', 'falling_block', 'painting', 'item_frame', 'armor_stand', 'boat', 'chest_boat', 'minecart']) {
    assert.ok(NON_COMBAT_ENTITY_NAMES.has(name));
    assert.equal(isNonCombatEntity({ name }), true);
    assert.throws(() => assertLegalCombatTarget({ id: 1, name }), { code: 'POLICY_DENIED' });
  }

  assert.throws(() => assertLegalCombatTarget(null), { code: 'POLICY_DENIED' });
  assert.throws(() => assertLegalCombatTarget({ id: 2, name: 'zombie', isValid: false }), { code: 'POLICY_DENIED' });
  assert.throws(() => assertLegalCombatTarget({ id: 3, type: 'player', name: 'Steve' }), { code: 'POLICY_DENIED' });
  assert.throws(() => assertLegalCombatTarget({ id: 4, type: 'object', name: 'custom_prop' }), { code: 'POLICY_DENIED' });

  assert.equal(isHostileEntity({ name: 'zombie' }, MOCK_ENTITIES_BY_NAME), true);
  assert.equal(isHostileEntity({ name: 'slime', type: 'mob' }, MOCK_ENTITIES_BY_NAME), true);
  assert.equal(isHostileEntity({ name: 'hoglin', type: 'animal' }, MOCK_ENTITIES_BY_NAME), true);
  assert.equal(isHostileEntity({ name: 'cow', type: 'animal' }, MOCK_ENTITIES_BY_NAME), false);
  assert.equal(isHostileEntity({ type: 'player', name: 'player' }, MOCK_ENTITIES_BY_NAME), false);
  assert.equal(isHostileEntity({ name: 'arrow', type: 'projectile' }, MOCK_ENTITIES_BY_NAME), false);

  const cow = { id: 5, name: 'cow', type: 'animal' };
  assert.equal(assertLegalCombatTarget(cow), cow);
});

test('canSweepSafely detects players near target or in forward attack zone while excluding attacker', () => {
  const attacker = { id: 1, type: 'player', name: 'player', pos: { x: 0, y: 64, z: 0 } };
  const targetPos = { x: 2.5, y: 64, z: 0 };

  // Safe when only attacker and far-away/behind players are present
  const behindPlayer = { id: 2, type: 'player', name: 'player', pos: { x: -1.2, y: 64, z: 0 } };
  const farPlayer = { id: 3, type: 'player', name: 'player', pos: { x: 6, y: 64, z: 0 } };
  assert.deepEqual(
    canSweepSafely({ attackerPos: attacker.pos, targetPos, entities: [attacker, behindPlayer, farPlayer], attackerId: 1 }),
    { safe: true, nearbyPlayerIds: [] }
  );

  // Unsafe when another player is within 1.6 of targetPos
  const nearTargetPlayer = { id: 4, type: 'player', name: 'player', pos: { x: 3.5, y: 64, z: 0.9 } };
  assert.deepEqual(
    canSweepSafely({ attackerPos: attacker.pos, targetPos, entities: [attacker, nearTargetPlayer], attackerId: 1 }),
    { safe: false, nearbyPlayerIds: [4] }
  );

  // Unsafe when player stands along the forward attack corridor between attacker and target
  const corridorPlayer = { id: 5, type: 'player', name: 'player', pos: { x: 1.2, y: 64, z: 0.4 } };
  assert.deepEqual(
    canSweepSafely({ attackerPos: attacker.pos, targetPos: { x: 3.2, y: 64, z: 0 }, entities: [attacker, corridorPlayer], attackerId: 1 }),
    { safe: false, nearbyPlayerIds: [5] }
  );
});

test('CombatEvidenceTracker isolates same-species identity, rejects sourceless/third-party hits, and tracks kill credit', () => {
  let now = 1000;
  const tracker = new CombatEvidenceTracker({ epoch: 1, attackerEntityId: 1, defaultWindowMs: 1000, killCreditWindowMs: 4000, clock: () => now });

  const zombieA = { id: 101, uuid: 'z-a', name: 'zombie', type: 'hostile' };
  const zombieB = { id: 102, uuid: 'z-b', name: 'zombie', type: 'hostile' };

  tracker.recordAttempt({ epoch: 1, entityId: zombieA.id, entityUuid: zombieA.uuid, entity: zombieA, startedAt: 1000, windowMs: 1000, weaponName: 'iron_sword' });

  // Damage/death on same-species zombieB must NOT credit zombieA
  assert.equal(tracker.onDamageEvent({ epoch: 1, targetId: zombieB.id, causeId: 1, directId: 1, damageType: 'player_attack' }).credited, false);
  assert.equal(tracker.onEntityStatus({ epoch: 1, entityId: zombieB.id, status: 3 }).matched, false);

  // Sourceless, wrong-epoch, wrong damageType, and third-party damage on zombieA must NOT credit
  assert.equal(tracker.onDamageEvent({ epoch: 1, targetId: 101, causeId: null, directId: null }).credited, false);
  assert.equal(tracker.onDamageEvent({ epoch: 2, targetId: 101, causeId: 1, directId: 1, damageType: 'player_attack' }).credited, false);
  assert.equal(tracker.onDamageEvent({ epoch: 1, targetId: 101, causeId: 1, directId: 1, damageType: 'on_fire' }).credited, false);
  assert.equal(tracker.onDamageEvent({ epoch: 1, targetId: 101, causeId: 99, directId: 99, damageType: 'player_attack' }).credited, false);

  // Valid melee hit from our attacker within window
  now = 1200;
  assert.equal(tracker.onDamageEvent({ epoch: 1, targetId: 101, causeId: 1, directId: 1, damageType: 'player_attack' }).credited, true);

  // Duplicate packet on same attempt must not double-count
  assert.equal(tracker.onDamageEvent({ epoch: 1, targetId: 101, causeId: 1, directId: 1, damageType: 'player_attack' }).credited, false);

  // Confirm death via entity_status=3 -> self kill credit
  now = 1500;
  assert.deepEqual(tracker.onEntityStatus({ epoch: 1, entityId: 101, status: 3 }), { matched: true, killed: true, killCredit: 'self' });
  // Subsequent entity_destroy after confirmed death keeps targetState='dead'
  tracker.onEntityRemoved({ epoch: 1, entityId: 101, reason: 'entity_destroy' });

  assert.deepEqual(tracker.summary(), {
    attempts: 1,
    hits: 1,
    confirmedHits: 1,
    targetState: 'dead',
    killed: true,
    killCredit: 'self',
    loot: {},
    effects: 'confirmed',
  });
});

test('CombatEvidenceTracker handles third-party kill steal, entityGone without status=3, and ID reuse', () => {
  let now = 2000;
  const tracker = new CombatEvidenceTracker({ epoch: 1, attackerEntityId: 1, clock: () => now });
  const mob = { id: 200, uuid: 'mob-1', name: 'skeleton', type: 'hostile' };

  // Case 1: Third-party kill steal after our confirmed hit -> killCredit: 'unknown'
  tracker.recordAttempt({ epoch: 1, entityId: mob.id, entityUuid: mob.uuid, entity: mob, startedAt: 2000, windowMs: 1000, weaponName: 'iron_sword' });
  now = 2100;
  assert.equal(tracker.onDamageEvent({ epoch: 1, targetId: 200, causeId: 1, directId: 1, damageType: 'player_attack' }).credited, true);
  now = 2250;
  // Another player steals the kill
  assert.equal(tracker.onDamageEvent({ epoch: 1, targetId: 200, causeId: 77, directId: 77, damageType: 'player_attack', fatal: true }).credited, false);
  assert.deepEqual(tracker.onEntityStatus({ epoch: 1, entityId: 200, status: 3 }), { matched: true, killed: true, killCredit: 'unknown' });
  assert.equal(tracker.summary().effects, 'partial');

  // Case 2: entity_destroy / entityGone without status=3 -> targetState: 'lost', killed: false; ID reuse rejected
  const tracker2 = new CombatEvidenceTracker({ epoch: 1, attackerEntityId: 1, clock: () => now });
  tracker2.recordAttempt({ epoch: 1, entityId: 300, entityUuid: 'old-uuid', entity: { id: 300, uuid: 'old-uuid', name: 'zombie', type: 'hostile' }, startedAt: 3000, windowMs: 1000 });
  tracker2.onEntityRemoved({ epoch: 1, entityId: 300, reason: 'entityGone' });
  assert.equal(tracker2.summary().targetState, 'lost');
  assert.equal(tracker2.summary().killed, false);

  // Reused ID 300 spawns with new UUID and dies -> must NEVER cross-credit old attempt
  tracker2.onEntitySpawned({ epoch: 1, entityId: 300, entityUuid: 'new-uuid' });
  assert.equal(tracker2.onDamageEvent({ epoch: 1, targetId: 300, targetUuid: 'new-uuid', causeId: 1, directId: 1 }).credited, false);
  assert.equal(tracker2.onEntityStatus({ epoch: 1, entityId: 300, entityUuid: 'new-uuid', status: 3 }).matched, false);
  assert.equal(tracker2.summary().killed, false);
  assert.equal(tracker2.summary().confirmedHits, 0);
});

test('weapon cooldown baselines, attack-speed scaling, threat ranking, and checkMeleeSweep safety', () => {
  assert.equal(WEAPON_COOLDOWN_TICKS.iron_sword, 13);
  assert.equal(WEAPON_COOLDOWN_TICKS.wooden_axe, 25);
  assert.equal(WEAPON_COOLDOWN_TICKS.stone_axe, 25);
  assert.equal(WEAPON_COOLDOWN_TICKS.iron_axe, 23);
  assert.equal(WEAPON_COOLDOWN_TICKS.diamond_axe, 20);
  assert.equal(WEAPON_COOLDOWN_TICKS.netherite_axe, 20);
  assert.equal(resolveAttackCooldownMs('iron_sword'), 650);
  assert.equal(resolveAttackCooldownMs('stone_axe'), 1250);
  assert.equal(resolveAttackCooldownMs('iron_axe'), 1150);
  assert.equal(resolveAttackCooldownMs('diamond_axe'), 1000);
  assert.equal(resolveAttackCooldownMs('iron_pickaxe'), 850);
  assert.equal(resolveAttackCooldownMs('diamond_pickaxe'), 850);
  assert.equal(resolveAttackCooldownMs('iron_shovel'), 1000);
  assert.equal(resolveAttackCooldownMs('wooden_hoe'), 1000);
  assert.equal(resolveAttackCooldownMs('golden_hoe'), 1000);
  assert.equal(resolveAttackCooldownMs('stone_hoe'), 500);
  assert.equal(resolveAttackCooldownMs('iron_hoe'), 350);
  assert.equal(resolveAttackCooldownMs('diamond_hoe'), 250);
  assert.equal(resolveAttackCooldownMs('netherite_hoe'), 250);
  assert.equal(resolveAttackCooldownMs('trident'), 950);
  assert.equal(resolveAttackCooldownMs(null), 250);
  assert.equal(resolveAttackCooldownMs('iron_pickaxe', 1.2), 850);
  for (const [name, ticks] of Object.entries({ wooden_axe: 25, stone_axe: 25, iron_axe: 23, golden_axe: 20, diamond_axe: 20, netherite_axe: 20, iron_sword: 13 })) {
    assert.equal(resolveAttackCooldownMs(name, 20), 250);
    assert.equal(resolveAttackCooldownMs(name, 2.0), 500);
    assert.equal(resolveAttackCooldownMs(name, NaN), ticks * 50);
    assert.equal(resolveAttackCooldownMs(name, 0.7), 29 * 50);
  }

  const pos = { x: 0, y: 64, z: 0 };
  const player = { id: 1, type: 'player', name: 'Steve', pos: { x: 1, y: 64, z: 0 } };
  const arrow = { id: 2, type: 'projectile', name: 'arrow', pos: { x: 1, y: 64, z: 0 } };
  const zombieFar = { id: 3, name: 'zombie', type: 'hostile', pos: { x: 3, y: 64, z: 0 } };
  const zombieAttacker = { id: 4, name: 'zombie', type: 'hostile', pos: { x: 5, y: 64, z: 0 } };
  const skeletonLos = { id: 5, name: 'skeleton', type: 'hostile', pos: { x: 10, y: 64, z: 0 }, hasLineOfSight: true };
  const skeletonNoLos = { id: 6, name: 'skeleton', type: 'hostile', pos: { x: 8, y: 64, z: 0 }, hasLineOfSight: false };
  const creeperClose = { id: 7, name: 'creeper', type: 'hostile', pos: { x: 4, y: 64, z: 0 }, fusing: true };

  const ranked = rankThreats(
    [player, arrow, zombieFar, zombieAttacker, skeletonNoLos, skeletonLos, creeperClose],
    { pos, entitiesByName: MOCK_ENTITIES_BY_NAME, recentAttackers: new Set([4]) }
  );
  assert.deepEqual(ranked.map((e) => e.id), [7, 5, 4, 3, 6]);

  const target = { id: 10, name: 'zombie', type: 'hostile', pos: { x: 2.2, y: 64, z: 0 }, width: 0.6, height: 1.8 };
  const bystanderZombie = { id: 19, name: 'zombie', type: 'hostile', pos: { x: 2.4, y: 64, z: 0.6 }, width: 0.6, height: 1.8 };
  const bystanderCow = { id: 20, name: 'cow', type: 'animal', pos: { x: 2.4, y: 64, z: 0.6 }, width: 0.9, height: 1.4 };
  const sweepHostileMob = checkMeleeSweep({
    attackerId: 1,
    attackerPos: pos,
    target,
    entities: [target, bystanderZombie, bystanderCow, arrow],
  });
  assert.equal(sweepHostileMob.safe, true);
  assert.deepEqual(sweepHostileMob.bystanderIds, []);
  assert.deepEqual(sweepHostileMob.nearbyPlayerIds, []);
  assert.equal(sweepHostileMob.reason, null);

  const bystanderVillager = { id: 22, name: 'villager', type: 'passive', pos: { x: 2.4, y: 64, z: 0.6 }, width: 0.6, height: 1.95 };
  const sweepProtectedVillager = checkMeleeSweep({
    attackerId: 1,
    attackerPos: pos,
    target,
    entities: [target, bystanderVillager, arrow],
  });
  assert.equal(sweepProtectedVillager.safe, false);
  assert.deepEqual(sweepProtectedVillager.bystanderIds, [22]);
  assert.deepEqual(sweepProtectedVillager.nearbyPlayerIds, []);
  assert.equal(sweepProtectedVillager.reason, 'protected_bystander_in_sweep');

  const tamedWolf = { id: 23, name: 'wolf', type: 'animal', tamed: true, pos: { x: 2.3, y: 64, z: -0.5 }, width: 0.6, height: 0.85 };
  const sweepTamedPet = checkMeleeSweep({
    attackerId: 1,
    attackerPos: pos,
    target,
    entities: [target, tamedWolf],
  });
  assert.equal(sweepTamedPet.safe, false);
  assert.deepEqual(sweepTamedPet.bystanderIds, [23]);
  assert.equal(sweepTamedPet.reason, 'protected_bystander_in_sweep');

  const nearbyPlayer = { id: 24, type: 'player', name: 'Alex', pos: { x: 2.5, y: 64, z: 0.5 }, width: 0.6, height: 1.8 };
  const sweepPlayerUnsafe = checkMeleeSweep({
    attackerId: 1,
    attackerPos: pos,
    target,
    entities: [target, nearbyPlayer],
  });
  assert.equal(sweepPlayerUnsafe.safe, false);
  assert.deepEqual(sweepPlayerUnsafe.nearbyPlayerIds, [24]);
  assert.equal(sweepPlayerUnsafe.reason, 'player_in_sweep');

  const sweepSafe = checkMeleeSweep({
    attackerId: 1,
    attackerPos: pos,
    target,
    entities: [target, arrow, { id: 21, name: 'villager', type: 'passive', pos: { x: 6, y: 64, z: 0 } }],
  });
  assert.equal(sweepSafe.safe, true);
  assert.deepEqual(sweepSafe.bystanderIds, []);
  assert.equal(sweepSafe.reason, null);
});

test('CombatEvidenceTracker.discardAttempt removes unsent swings but refuses credited attempts', () => {
  const tr = new CombatEvidenceTracker({ epoch: 1, attackerEntityId: 1, clock: () => 100 });
  const z = { id: 203, uuid: 'z-203', name: 'zombie', type: 'hostile' };
  const unsentAtt = tr.recordAttempt({ epoch: 1, entityId: z.id, entityUuid: z.uuid, entity: z, startedAt: 100, windowMs: 1500 });
  assert.equal(tr.discardAttempt(unsentAtt), true);
  assert.equal(tr.summary().attempts, 0);
  assert.equal(tr.summary().effects, 'confirmed');
  const sentAtt = tr.recordAttempt({ epoch: 1, entityId: z.id, entityUuid: z.uuid, entity: z, startedAt: 100, windowMs: 1500 });
  assert.equal(tr.onDamageEvent({ epoch: 1, targetId: z.id, causeId: 1, directId: 1, damageType: 'player_attack', at: 150 }).credited, true);
  assert.equal(tr.discardAttempt(sentAtt), false);
  assert.equal(tr.summary().attempts, 1);
});

test('survival math avoids double-reducing observed damageWindow while bounding hypothetical DPS and invalidating negative cache', () => {
  // 1. Effective HP includes absorption without armor inflation
  assert.equal(estimateEffectiveHp({ hp: 16, absorption: 4, armor: 20, toughness: 8 }), 20);
  assert.equal(estimateEffectiveHp({ hp: 0, absorption: 2 }), 2);

  // 2. Observed post-armor damageWindow is NEVER reduced again even with full diamond armor
  const diamondObservedDps = estimateConservativeDpsUpperBound({
    hp: 10,
    armor: 20,
    toughness: 8,
    now: 1000,
    pos: { x: 0, y: 64, z: 0 },
    damageWindow: {
      windowMs: 10_000,
      totalLoss: 8,
      lastDamageAt: 900,
      events: [
        { at: 200, amount: 4 },
        { at: 900, amount: 4 },
      ],
    },
    threats: [{ id: 1, name: 'zombie', type: 'hostile', pos: { x: 2, y: 64, z: 0 } }],
  });
  assert.equal(diamondObservedDps, 8);

  // 3. Hypothetical incoming zombie DPS IS mitigated by armor/toughness when damageWindow is 0
  const bareDps = estimateConservativeDpsUpperBound({
    armor: 0,
    toughness: 0,
    pos: { x: 0, y: 64, z: 0 },
    threats: [{ id: 1, name: 'zombie', type: 'hostile', pos: { x: 2, y: 64, z: 0 } }],
  });
  const ironDps = estimateConservativeDpsUpperBound({
    armor: 15,
    toughness: 0,
    pos: { x: 0, y: 64, z: 0 },
    threats: [{ id: 1, name: 'zombie', type: 'hostile', pos: { x: 2, y: 64, z: 0 } }],
  });
  assert.equal(bareDps, 4.5);
  assert.ok(ironDps < 2.3 && Math.abs(ironDps - applyArmorDamageReduction(4.5, 15, 0)) < 1e-3);

  // 4. UnreachableTargetCache invalidation + safety invariant (cached threat still counts in pack & DPS)
  const cache = new UnreachableTargetCache({ ttlMs: 5000 });
  const elevatedZombie = { id: 10, spawnKey: '10:z1', name: 'zombie', type: 'hostile', pos: { x: 3.5, y: 112, z: 0.5 }, reachDistance: 3.4 };
  const ledgeZombie2 = { id: 11, spawnKey: '11:z2', name: 'zombie', type: 'hostile', pos: { x: 4.5, y: 112, z: 1.5 }, reachDistance: 4.2 };
  const defenderPos = { x: 0.5, y: 110, z: 0.5 };

  cache.record({
    target: elevatedZombie,
    targetPos: elevatedZombie.pos,
    defenderPos,
    sectionRev: 7,
    epoch: 1,
    reason: 'no_stance',
    now: 1000,
  });
  assert.equal(
    cache.isUnreachable({ target: elevatedZombie, defenderPos, sectionRev: 7, epoch: 1, now: 1200 }),
    true
  );

  // Cached hostile MUST still count toward rankThreats, pack count, DPS, and cave-ledge margin
  const reflex = assessReflexThreat({
    pos: defenderPos,
    hp: 18,
    armor: 0,
    threats: [elevatedZombie, ledgeZombie2],
    damageWindow: { windowMs: 10_000, totalLoss: 4, lastDamageAt: 1100, events: [{ at: 1100, amount: 4 }] },
    unreachableCache: cache,
    sectionRev: 7,
    epoch: 1,
    sampleAt: 1200,
  });
  assert.equal(reflex.nearbyHostileCount, 2);
  assert.ok(reflex.conservativeDpsUpperBound >= 4);
  assert.equal(reflex.caveLedgeEscalation, true);
  assert.equal(reflex.shouldRetreat, true);
  assert.equal(reflex.imminentCreeper, false);

  // Immediate invalidations: target descends (dy 2 -> 0), defender moves stance, terrain sectionRev changes, or TTL expires
  assert.equal(
    cache.isUnreachable({
      target: { ...elevatedZombie, pos: { x: 3.5, y: 110, z: 0.5 } },
      defenderPos,
      sectionRev: 7,
      epoch: 1,
      now: 1250,
    }),
    false
  );
  cache.record({ target: elevatedZombie, targetPos: elevatedZombie.pos, defenderPos, sectionRev: 7, epoch: 1, now: 1000 });
  assert.equal(
    cache.isUnreachable({ target: elevatedZombie, defenderPos: { x: 2.5, y: 110, z: 0.5 }, sectionRev: 7, epoch: 1, now: 1250 }),
    false
  );
  cache.record({ target: elevatedZombie, targetPos: elevatedZombie.pos, defenderPos, sectionRev: 7, epoch: 1, now: 1000 });
  assert.equal(
    cache.isUnreachable({ target: elevatedZombie, defenderPos, sectionRev: 8, epoch: 1, now: 1250 }),
    false
  );
  cache.record({ target: elevatedZombie, targetPos: elevatedZombie.pos, defenderPos, sectionRev: 7, epoch: 1, now: 1000 });
  assert.equal(
    cache.isUnreachable({ target: elevatedZombie, defenderPos, sectionRev: 7, epoch: 1, now: 7000 }),
    false
  );

  // Full iron armor against reachable moderate threat does NOT panic-retreat
  const ironMargin = assessSurvivalMargin({
    pos: { x: 0.5, y: 110, z: 0.5 },
    hp: 20,
    armor: 15,
    threats: [{ id: 12, name: 'zombie', type: 'hostile', pos: { x: 2.5, y: 110, z: 0.5 }, reachDistance: 2.0 }],
    damageWindow: { windowMs: 10_000, totalLoss: 0, lastDamageAt: null, events: [] },
  });
  assert.equal(ironMargin.shouldRetreat, false);
});

test('y=110 cave-cliff survival margin, UnreachableTargetCache invalidation, and mc.attack player protection', async () => {
  // Armored threatSample avoids premature panic retreat against single reachable zombie
  const armoredSample = buildThreatSample({
    scope: { epoch: 1, dimension: 'overworld', sectionRev: 1 },
    sampleAt: 10_200,
    stopGeneration: 0,
    pose: { feet: { x: 0.5, y: 110, z: 0.5 }, eyeHeight: 1.62, width: 0.6, height: 1.8 },
    pos: { x: 0.5, y: 110, z: 0.5 },
    hp: 18,
    absorption: 0,
    food: 18,
    armor: 15,
    shield: { equipped: false, raised: false },
    weapon: { name: 'iron_sword', slot: 36, cooldownMs: 650, attackSpeedAttr: null },
    damageWindow: { windowMs: 10_000, totalLoss: 2, lastDamageAt: 10_100, events: [{ at: 10_100, amount: 2 }] },
    threats: [{ id: 320, uuid: 'cc-1', name: 'zombie', type: 'hostile', pos: { x: 2.0, y: 110, z: 0.5 }, reachDistance: 1.5, hasLineOfSight: true }],
  });
  assert.equal(assessSurvivalMargin(armoredSample).shouldRetreat, false);

  // Control (d) + mc.attack: UnreachableTargetCache invalidates on dy drop or sectionRev bump, and mc.attack blocks player targets
  const cache = new UnreachableTargetCache({ ttlMs: 5000 });
  const ledgeZombie = { id: 330, uuid: 'cd-1', name: 'zombie', pos: { x: 3.5, y: 112, z: 0.5 } };
  const defenderPos = { x: 0.5, y: 110, z: 0.5 };
  cache.record({ target: ledgeZombie, defenderPos, sectionRev: 1, reason: 'no_path', now: 10_000 });
  assert.ok(cache.getEntry({ target: ledgeZombie, defenderPos, sectionRev: 1, now: 10_500 }));
  assert.equal(cache.getEntry({ target: { ...ledgeZombie, pos: { x: 2.0, y: 110, z: 0.5 } }, defenderPos, sectionRev: 1, now: 10_500 }), null);
  assert.equal(cache.getEntry({ target: ledgeZombie, defenderPos, sectionRev: 2, now: 10_500 }), null);

  const adapter = new FakeBodyAdapter({ position: { x: 0.5, y: 110, z: 0.5 }, inventory: { iron_sword: 1 } });
  adapter.connect({ name: 'test-cave-v5' }, 1);
  adapter.entities.push({ id: 340, name: 'player', type: 'player', pos: { x: 2.0, y: 110, z: 0.5 } });
  await assert.rejects(
    async () => adapter.execute('mc.attack', { target: 'player', maxHits: 1 }, { epoch: 1, guard() {} }),
    { code: 'POLICY_DENIED' }
  );
  assert.ok(applyArmorDamageReduction(8, 15, 0) < 8);
});

test('post-review regressions: NaN-safe estimateObservedNetDps and survivalMargin', () => {
  const nanAtDps = estimateConservativeDpsUpperBound({
    hp: 14,
    now: 5000,
    pos: { x: 0, y: 64, z: 0 },
    damageWindow: {
      windowMs: 10_000,
      totalLoss: 8,
      lastDamageAt: null,
      events: [{ amount: 4 }, { at: Number.NaN, amount: 4 }],
    },
    threats: [{ id: 903, name: 'zombie', type: 'hostile', pos: { x: 2, y: 64, z: 0 } }],
  });
  assert.ok(Number.isFinite(nanAtDps) && nanAtDps >= 4.5, `Expected finite DPS >= 4.5, got ${nanAtDps}`);

  const nanOnlyMargin = assessSurvivalMargin({
    hp: 10,
    now: 5000,
    pos: { x: 0, y: 64, z: 0 },
    damageWindow: {
      windowMs: 10_000,
      totalLoss: 8,
      lastDamageAt: null,
      events: [{ amount: 8, at: Number.NaN }],
    },
    threats: [{ id: 904, name: 'zombie', type: 'hostile', pos: { x: 2, y: 64, z: 0 } }],
  });
  assert.ok(Number.isFinite(nanOnlyMargin.conservativeDpsUpperBound) && nanOnlyMargin.conservativeDpsUpperBound > 0);
  assert.ok(Number.isFinite(nanOnlyMargin.survivalTimeMs), `Expected finite survivalTimeMs, got ${nanOnlyMargin.survivalTimeMs}`);
});

const point = (x,y,z) => ({x,y,z});
const hostileAt = (x, name='zombie') => ({id:10,uuid:'target-10',type:'hostile',name,pos:point(x,64,.5),width:.6,height:1.8});

test('stopControls with a drawn main-hand bow changes hotbar slot and never sends release-use', async () => {
  for (const tracked of [true, false]) {
    const driver = createMineflayerDriver({});
    const packets = [];
    const bow = { name: 'bow', count: 1, slot: 36 };
    const bot = {
      quickBarSlot: 0,
      inventory: { slots: Array(46).fill(null) },
      heldItem: bow,
      usingHeldItem: true,
      setQuickBarSlot(i) { packets.push(['slot', i]); this.quickBarSlot = i; this.heldItem = this.inventory.slots[36 + i]; },
      deactivateItem() { packets.push(['release']); this.usingHeldItem = false; },
    };
    bot.inventory.slots[36] = bow;
    bot.inventory.slots[37] = { name: 'bow', count: 1, slot: 37 };
    driver.session = { bot, writeGeneration: 0, combat: tracked ? { bowSlot: 0 } : null };
    driver._activeHold = tracked ? { isBow: true, quickBarSlot: 0 } : null;
    assert.equal(await driver.stopControls(), true);
    assert.deepEqual(packets, [['slot', 1]]);
    assert.equal(bot.quickBarSlot, 1);
    assert.equal(bot.usingHeldItem, false);
  }
});

async function connectedCombat(t, weapon) {
  const bot = new EventEmitter(), wire = [];
  const driver = createMineflayerDriver({ name: 'mock', host: '127.0.0.1', port: 25565, version: '1.20.1', auth: 'offline' },
    { createBotImpl: () => bot, loadPathfinder() {} });
  Object.assign(bot, {
    _client: new EventEmitter(),
    registry: driver.data,
    game: { dimension: 'overworld', minY: -64 },
    food: 20,
    health: 20,
    entity: {
      id: 1,
      position: new Vec3(0.5, 64, 0.5),
      velocity: new Vec3(0, 0, 0),
      onGround: true,
      height: 1.8,
      width: 0.6,
      yaw: 0,
      pitch: 0,
      eyeHeight: 1.62,
      effects: {},
    },
    entities: {},
    quickBarSlot: 0,
    inventory: { slots: Array(46).fill(null), emptySlotCount: () => 32 },
    blockAt: (p) => ({ name: p.y < 64 || p.x >= 17 ? 'stone' : 'air' }),
    lookAt() {},
    look() {},
    clearControlStates() {},
    setControlState() {},
    end() {},
    setQuickBarSlot(i) { this._client.write('held_item_slot', { slotId: i }); this.quickBarSlot = i; this.heldItem = this.inventory.slots[36 + i]; },
  });
  const itemId = (name) => driver.data.itemsByName[name].id;
  const stack = (name, count) => ({ present: true, itemId: itemId(name), itemCount: count });
  const target = bot.entities[10] = { ...hostileAt(3.0), position: new Vec3(3.0, 64, 0.5) };
  bot.heldItem = bot.inventory.slots[36] = { name: weapon, count: 1, slot: 36, type: itemId(weapon) };
  bot._client.write = (type, data) => wire.push({ type, data: { ...data } });
  await driver.connect(1);
  t.after(() => driver.disconnect());
  const items = Array(46).fill({ present: false });
  items[36] = stack(weapon, 1);
  items[11] = stack('spectral_arrow', 4);
  bot._client.emit('window_items', { windowId: 0, items });
  bot.emit('spawn');
  await driver.waitForSpawn(1);
  const ctx = { epoch: 1, guard() {}, markFirstInput() { wire.push({ type: 'first-input' }); } };
  return { bot, driver, wire, target, ctx, stack };
}

function mockCombatTicks(bot, onTick = () => {}) {
  let now = Date.now();
  const keys = bot.controlState = {};
  const set = bot.setControlState.bind(bot);
  bot.setControlState = (key, value) => { keys[key] = value; set(key, value); };
  return {
    clock: () => now,
    waitTick(signal) {
      signal.throwIfAborted();
      now += 50;
      const yaw = bot.entity.yaw ?? 0;
      const f = Number(Boolean(keys.forward)) - Number(Boolean(keys.back));
      const r = Number(Boolean(keys.right)) - Number(Boolean(keys.left));
      const step = (keys.sprint ? 0.27 : 0.18) / Math.max(1, Math.hypot(f, r));
      bot.entity.position = bot.entity.position.offset(step * (-f * Math.sin(yaw) + r * Math.cos(yaw)), 0,
        step * (-f * Math.cos(yaw) - r * Math.sin(yaw)));
      onTick(now, keys);
    },
  };
}

function runTestEncounter(driver, ctx, opts, clock) {
  return driver.operation(ctx, op => new encounterMod.CombatEncounter({ driver, op, opts, ...clock }).run());
}

test('driver emits outbound look packets before v5Use shield hold and melee attack even when bot.look suppresses forced packets', async (t) => {
  const { bot, driver, wire, ctx, stack } = await connectedCombat(t, 'iron_sword');
  bot.look = (yaw, pitch, force) => {
    bot.entity.yaw = yaw;
    bot.entity.pitch = pitch;
    if (!force) bot._client.write('look', { yaw: (Math.PI - yaw) * 180 / Math.PI, pitch: -pitch * 180 / Math.PI, onGround: !!bot.entity.onGround });
  };
  bot.lookAt = (pt, force) => {
    const dx = pt.x - bot.entity.position.x, dz = pt.z - bot.entity.position.z, dy = pt.y - (bot.entity.position.y + 1.62);
    bot.look(Math.atan2(-dx, -dz), Math.atan2(dy, Math.hypot(dx, dz)), force);
  };
  bot.inventory.slots[45] = { name: 'shield', count: 1, slot: 45 };
  bot._client.emit('set_slot', { windowId: 0, slot: 45, item: stack('shield', 1) });
  bot.activateItem = (off) => {
    if (off) {
      bot.usingHeldItem = true;
      bot._client.write('use_item', { hand: 1 });
    }
  };
  let deactivated = 0;
  bot.deactivateItem = () => { deactivated++; bot.usingHeldItem = false; };
  const shieldRes = await driver.v5Use({
    via: 'held',
    hand: 'off',
    gesture: 'hold',
    aim: { point: { x: -3.5, y: 65, z: 0.5 } },
  }, ctx);
  assert.equal(shieldRes.status, 'ok');
  assert.equal(bot.usingHeldItem, true);
  assert.equal(driver.session.shieldRaised, true);
  await driver.v5Use({ via: 'held', hand: 'off', gesture: 'release' }, ctx);
  assert.equal(bot.usingHeldItem, false);
  assert.equal(driver.session.shieldRaised, false);
  assert.equal(deactivated, 1);

  await driver.v5Use({ via: 'held', hand: 'off', gesture: 'hold', held: 'shield' }, ctx);
  assert.equal(bot.usingHeldItem, true);
  assert.equal(driver.session.shieldRaised, true);
  const canceledShield = await driver.v5Use({ via: 'held', hand: 'off', gesture: 'cancel', held: 'shield' }, ctx);
  assert.equal(canceledShield.canceled, true);
  assert.equal(canceledShield.switchedSlot, true);
  assert.equal(bot.quickBarSlot, 0);
  assert.equal(bot.usingHeldItem, false);
  assert.equal(driver.session.shieldRaised, false);
  assert.equal(deactivated, 2);
  const guardTypes = wire.map((w) => w.type);
  const guardLookIdx = guardTypes.findIndex((type) => type === 'look' || type === 'position_look');
  assert.ok(guardLookIdx >= 0, 'v5Use hold with aim must transmit look or position_look packet before shield use_item');
  assert.ok(guardLookIdx < guardTypes.indexOf('use_item'));
  assert.ok(guardTypes.includes('first-input'));

  wire.length = 0;
  delete bot.entities[10];
  bot.entities[11] = { id: 11, type: 'mob', name: 'zombie', position: new Vec3(2.4, 64, 0.5), height: 1.8, width: 0.6, isValid: true };
  const playerAttackType = [...driver.session.damageKinds].find(([, name]) => name === 'player_attack')[0];
  bot.attack = () => {
    bot._client.write('use_entity', { id: 11 });
    bot._client.emit('damage_event', { entityId: 11, sourceTypeId: playerAttackType, sourceCauseId: 2, sourceDirectId: 2 });
    bot._client.emit('entity_status', { entityId: 11, entityStatus: 3 });
  };
  const attackRes = await driver.attackEntity({ entityId: 11, maxHits: 1, timeoutMs: 1500 }, ctx);
  assert.equal(attackRes.status, 'ok');
  assert.equal(attackRes.confirmedHits, 1);
  assert.equal(attackRes.killed, true);
  const meleeTypes = wire.map((w) => w.type);
  assert.ok(meleeTypes.includes('look'), 'melee lookAt must transmit look packet before use_entity');
  assert.ok(meleeTypes.indexOf('look') < meleeTypes.indexOf('use_entity'));
});

test('terrain isClimbable covers 1.20.1 climbables and attackEntity re-checks sweep safety before swing', async (t) => {
  const { bot, driver, ctx } = await connectedCombat(t, 'iron_sword');
  const view = driver.terrain();
  for (const blockName of ['ladder', 'vine', 'weeping_vines', 'weeping_vines_plant', 'twisting_vines', 'twisting_vines_plant', 'cave_vines', 'cave_vines_plant', 'scaffolding']) {
    assert.equal(view.describe(blockName).isClimbable, true, `expected ${blockName} to be climbable`);
  }

  bot.entities[10] = { id: 10, type: 'mob', name: 'zombie', position: new Vec3(2.2, 64, 0.5), height: 1.8, width: 0.6, isValid: true };
  bot.entities[12] = { id: 12, type: 'player', name: 'Alex', position: new Vec3(2.4, 64, 0.7), height: 1.8, width: 0.6, isValid: true };
  let attacks = 0;
  bot.attack = () => { attacks++; };
  const blocked = await driver.attackEntity({ entityId: 10, maxHits: 1, timeoutMs: 1500 }, ctx);
  assert.equal(blocked.status, 'blocked');
  assert.equal(attacks, 0);
  await assert.rejects(() => driver.attackEntity({ entityId: 12, maxHits: 1 }, ctx), { code: 'POLICY_DENIED' });
});

test('M1-B: chooseMeleeWeapon ranks DPS, respects durability/sharpness/hotbar tie-breaks, and excludes swords when avoidSweep=true', () => {
  // Non-weapons, count<=0, broken items, and hoes (bare damage) return null.
  assert.equal(chooseMeleeWeapon([]), null);
  assert.equal(
    chooseMeleeWeapon([
      { slot: 36, name: 'stick', count: 4 },
      { slot: 37, name: 'dirt', count: 16 },
      { slot: 38, name: 'diamond_hoe', count: 1 },
      { slot: 39, name: 'diamond_sword', count: 0 },
      { slot: 40, name: 'iron_sword', count: 1, maxDurability: 250, damage: 250 },
      { slot: 41, name: 'stone_axe', count: 1, maxDurability: 131, durabilityUsed: 131 },
    ]),
    null
  );

  // Normal mode (!avoidSweep): diamond_sword > iron_sword > diamond_axe > stone_sword > iron_axe > wooden_sword.
  const woodenSword = { slot: 36, name: 'wooden_sword', count: 1 };
  const ironAxe = { slot: 37, name: 'iron_axe', count: 1 };
  const stoneSword = { slot: 38, name: 'stone_sword', count: 1 };
  const diamondAxe = { slot: 39, name: 'diamond_axe', count: 1 };
  const ironSword = { slot: 40, name: 'iron_sword', count: 1 };
  const diamondSword = { slot: 10, name: 'diamond_sword', count: 1 };

  const bestNormal = chooseMeleeWeapon([woodenSword, ironAxe, stoneSword, diamondAxe, ironSword, diamondSword], { held: woodenSword });
  assert.equal(bestNormal.name, 'diamond_sword');
  assert.equal(bestNormal.kind, 'sword');
  assert.equal(bestNormal.slot, 10);
  assert.equal(bestNormal.swap, true);
  assert.ok(Math.abs(bestNormal.score - 11.2) < 1e-6);

  // Higher-tier diamond_axe dominates wooden_sword even when !avoidSweep.
  assert.equal(chooseMeleeWeapon([woodenSword, diamondAxe]).name, 'diamond_axe');

  // Sharpness boosts effective DPS (iron_sword + Sharpness III beats unenchanted diamond_sword).
  const sharpIronSword = { slot: 36, name: 'iron_sword', count: 1, enchants: [{ name: 'sharpness', lvl: 3 }] };
  const sharpChoice = chooseMeleeWeapon([diamondSword, sharpIronSword], { held: sharpIronSword });
  assert.equal(sharpChoice.item, sharpIronSword);
  assert.equal(sharpChoice.swap, false);
  assert.ok(sharpChoice.score > 11.2);

  // avoidSweep=true excludes ALL swords so sweep never hits nearby players/villagers/pets.
  const noSweep = chooseMeleeWeapon([diamondSword, sharpIronSword, ironAxe, diamondAxe], { avoidSweep: true, held: sharpIronSword });
  assert.equal(noSweep.name, 'diamond_axe');
  assert.equal(noSweep.kind, 'axe');
  assert.equal(noSweep.swap, true);

  // avoidSweep=true with only swords returns null (safe bare hand).
  assert.equal(chooseMeleeWeapon([diamondSword, ironSword], { avoidSweep: true }), null);

  // Trident support (no sweep).
  const trident = { slot: 41, name: 'trident', count: 1 };
  const tridentChoice = chooseMeleeWeapon([diamondSword, trident, ironAxe], { avoidSweep: true });
  assert.equal(tridentChoice.name, 'trident');
  assert.equal(tridentChoice.kind, 'trident');

  // Fallback to best pickaxe/shovel only when no sword/axe/trident exists; real weapon beats tool.
  const netheritePick = { slot: 36, name: 'netherite_pickaxe', count: 1 };
  const diamondShovel = { slot: 37, name: 'diamond_shovel', count: 1 };
  const woodenAxe = { slot: 38, name: 'wooden_axe', count: 1 };
  assert.equal(chooseMeleeWeapon([netheritePick, diamondShovel]).kind, 'tool');
  assert.equal(chooseMeleeWeapon([netheritePick, diamondShovel]).name, 'netherite_pickaxe');
  assert.equal(chooseMeleeWeapon([netheritePick, woodenAxe]).name, 'wooden_axe');

  // Tie-breaking: held > hotbar (36..44) > storage (9..35).
  const storageIron = { slot: 10, name: 'iron_sword', count: 1 };
  const hotbarIron = { slot: 38, name: 'iron_sword', count: 1 };
  const hotbarIron2 = { slot: 40, name: 'iron_sword', count: 1 };
  assert.equal(chooseMeleeWeapon([storageIron, hotbarIron]).slot, 38);
  const heldTie = chooseMeleeWeapon([storageIron, hotbarIron, hotbarIron2], { held: hotbarIron2 });
  assert.equal(heldTie.slot, 40);
  assert.equal(heldTie.swap, false);
});

test('Encounter releases stale shield, repeats verified creeper resets, and counts combatWeaponSwaps', async (t) => {
  const { bot, driver, ctx, stack } = await connectedCombat(t, 'wooden_pickaxe');
  const controlsSeen = [];
  const sprintAtSwing = [];
  let activeSprint = false;
  let deactivated = 0;

  bot.setControlState = (k, v) => {
    controlsSeen.push([k, v]);
    if (k === 'sprint') activeSprint = Boolean(v);
  };
  bot.clearControlStates = () => { activeSprint = false; };
  bot.look = (yaw, pitch, force) => {
    bot.entity.yaw = yaw;
    bot.entity.pitch = pitch;
    if (!force) bot._client.write('look', { yaw: 0, pitch: 0, onGround: true });
  };
  bot.lookAt = (pt, force) => {
    const dx = pt.x - bot.entity.position.x;
    const dz = pt.z - bot.entity.position.z;
    const dy = pt.y - (bot.entity.position.y + 1.62);
    bot.look(Math.atan2(-dx, -dz), Math.atan2(dy, Math.hypot(dx, dz)), force);
  };
  bot.activateItem = (off) => {
    if (off) {
      bot.usingHeldItem = true;
      bot._client.write('use_item', { hand: 1 });
    }
  };
  bot.deactivateItem = () => { deactivated++; bot.usingHeldItem = false; };
  bot.equip = (item, dest) => {
    assert.equal(dest, 'hand');
    bot.setQuickBarSlot(item.slot - 36);
  };

  const swordId = driver.data.itemsByName.diamond_sword.id;
  bot.inventory.slots[37] = { name: 'diamond_sword', count: 1, slot: 37, type: swordId };
  bot.inventory.slots[45] = { name: 'shield', count: 1, slot: 45, type: driver.data.itemsByName.shield.id };
  const invItems = Array(46).fill({ present: false });
  invItems[36] = stack('wooden_pickaxe', 1);
  invItems[37] = stack('diamond_sword', 1);
  invItems[45] = stack('shield', 1);
  bot._client.emit('window_items', { windowId: 0, items: invItems });

  // Raise shield first so attackEntity inherits stale s.shieldRaised === true
  await driver.v5Use({ via: 'held', hand: 'off', gesture: 'hold', aim: { point: { x: 2.5, y: 65, z: 0.5 } } }, ctx);
  assert.equal(driver.session.shieldRaised, true);

  delete bot.entities[10];
  let swings = 0;
  const playerAttackType = [...driver.session.damageKinds].find(([, name]) => name === 'player_attack')[0];
  bot.entities[20] = { id: 20, type: 'mob', name: 'creeper', position: new Vec3(2.4, 64, 0.5), width: 0.6, height: 1.7, isValid: true };
  bot.attack = () => {
    swings++;
    sprintAtSwing.push(activeSprint);
    bot._client.emit('damage_event', {
      entityId: 20,
      sourceTypeId: playerAttackType,
      sourceCauseId: bot.entity.id + 1,
      sourceDirectId: bot.entity.id + 1,
    });
    bot._client.emit('entity_status', { entityId: 20, entityStatus: 2 });
  };

  const timing = mockCombatTicks(bot);
  const seen = [];
  const stepEvaluator = request => {
    const verified = verifyCombatStep(request);
    if (verified) seen.push(request.kind);
    return verified;
  };
  const res = await runTestEncounter(driver, ctx, { entityId: 20, maxHits: 3, stepEvaluator }, timing);
  assert.equal(res.status, 'ok', JSON.stringify({ res, pos: bot.entity.position, controls: controlsSeen.slice(-10) }));
  assert.equal(res.hits, 3);
  assert.equal(res.confirmedHits, 3);
  assert.equal(swings, 3);
  assert.ok(deactivated >= 1);
  assert.equal(driver.session.shieldRaised, false);
  assert.deepEqual(sprintAtSwing, [true, true, true]);
  assert.ok(seen.includes('advance') && seen.some(k => k.includes('back')));
  assert.ok(controlsSeen.some(([k, v]) => ['left', 'right', 'back'].includes(k) && v === true));
  assert.equal(res.weaponSwapped, true);
  assert.equal(res.combatWeaponSwaps, 1);

  bot.setQuickBarSlot(1);
  bot.entities[20].position = bot.entity.position.offset(2, 0, 0);
  const resNoSwap = await runTestEncounter(driver, ctx, { entityId: 20, maxHits: 1 }, timing);
  assert.equal(resNoSwap.status, 'ok');
  assert.equal(resNoSwap.weaponSwapped, false);
  assert.equal(resNoSwap.combatWeaponSwaps, 0);
});

test('Encounter never swings into an active fuse and annotates combatWeaponSwaps on thrown errors', async (t) => {
  const { bot, driver, ctx, stack } = await connectedCombat(t, 'wooden_pickaxe');
  bot.equip = (item) => bot.setQuickBarSlot(item.slot - 36);
  const swordId = driver.data.itemsByName.diamond_sword.id;
  bot.inventory.slots[37] = { name: 'diamond_sword', count: 1, slot: 37, type: swordId };
  const invItems = Array(46).fill({ present: false });
  invItems[36] = stack('wooden_pickaxe', 1);
  invItems[37] = stack('diamond_sword', 1);
  bot._client.emit('window_items', { windowId: 0, items: invItems });

  let swings = 0;
  bot.attack = () => { swings++; };

  delete bot.entities[10];
  bot.entities[21] = {
    id: 21,
    type: 'mob',
    name: 'creeper',
    position: new Vec3(2.4, 64, 0.5),
    width: 0.6,
    height: 1.7,
    isValid: true,
    fusing: true,
    metadata: { 16: 1 },
  };
  const timing = mockCombatTicks(bot);
  const fusedRes = await runTestEncounter(driver, ctx, { entityId: 21, maxHits: 1, timeoutMs: 250 }, timing);
  assert.equal(fusedRes.status, 'blocked');
  assert.equal(swings, 0);
  assert.equal(fusedRes.weaponSwapped, false);
  assert.equal(fusedRes.combatWeaponSwaps, 0);

  // When bot.attack throws after swapping weapon, error details carry combatWeaponSwaps
  delete bot.entities[21];
  bot.entities[22] = { id: 22, type: 'mob', name: 'zombie', position: new Vec3(2.4, 64, 0.5), width: 0.6, height: 1.95, isValid: true };
  bot.attack = () => { throw new Error('attack_wire_error'); };
  await assert.rejects(
    runTestEncounter(driver, ctx, { entityId: 22, maxHits: 1 }, timing),
    (err) => err?.message?.includes('attack_wire_error') && err?.details?.combatWeaponSwaps === 1
  );
});

test('P1-11 / S2 / F1: defense-planner preserves elytra & superior chest armor under torso/chest, uses single-source ARMOR_STATS durability, and prioritizes fusing creepers', () => {
  // S2: single-source ARMOR_STATS carries MC 1.20.1 durability on every piece and rejects broken armor
  for (const [name, stats] of Object.entries(ARMOR_STATS)) {
    assert.ok(Number.isFinite(stats.durability) && stats.durability > 0, `missing durability on ${name}`);
  }
  assert.equal(ARMOR_STATS.diamond_chestplate.durability, 528);
  assert.equal(ARMOR_STATS.netherite_chestplate.durability, 592);
  assert.equal(
    chooseBetterArmor([{ slot: 9, name: 'diamond_chestplate', count: 1, durabilityUsed: 528 }], {}),
    null
  );
  assert.equal(
    chooseBetterArmor([{ slot: 9, name: 'netherite_chestplate', count: 1, nbt: { value: { Damage: { value: 592 } } } }], {}),
    null
  );

  // P1-11: equipped elytra MUST NEVER be replaced under either canonical `torso` or legacy `chest` key
  const bagDiamond = [{ slot: 9, name: 'diamond_chestplate', count: 1 }];
  assert.equal(chooseBetterArmor(bagDiamond, { torso: { name: 'elytra' } }), null);
  assert.equal(chooseBetterArmor(bagDiamond, { chest: { name: 'elytra' } }), null);
  assert.equal(chooseBetterArmor(bagDiamond, { torso: 'elytra' }), null);

  // P1-11: equipped diamond_chestplate MUST NEVER downgrade to leather_chestplate under torso or chest
  const bagLeather = [{ slot: 9, name: 'leather_chestplate', count: 1 }];
  assert.equal(chooseBetterArmor(bagLeather, { torso: { name: 'diamond_chestplate' } }), null);
  assert.equal(chooseBetterArmor(bagLeather, { chest: { name: 'diamond_chestplate' } }), null);

  // Canonical equipSlot is always 'torso' when upgrading iron_chestplate -> diamond_chestplate
  for (const eq of [{ torso: { name: 'iron_chestplate' } }, { chest: { name: 'iron_chestplate' } }]) {
    const up = chooseBetterArmor(bagDiamond, eq);
    assert.equal(up?.name, 'diamond_chestplate');
    assert.equal(up?.equipSlot, 'torso');
  }

  // A time-critical observed fuse wins over calm enemies. Proximity alone cannot.
  const pos = { x: 0, y: 64, z: 0 };
  const calm = { id: 101, name: 'creeper', position: { x: 3, y: 64, z: 0 } };
  const fusing = { id: 102, name: 'creeper', position: { x: -3.5, y: 64, z: 0 }, fusing: true, fuseTicks: 27 };
  const planFuseWins = planTacticalDefense({ pos, threats: [calm, fusing], shieldEquipped: true,
    stepEvaluator: ({ from, to }) => from.x === to.x && from.z === to.z ? { pos: to } : null });
  assert.equal(planFuseWins.action, 'shield_block');
  assert.equal(planFuseWins.reason, 'creeper_fuse');
  assert.equal(planFuseWins.targetId, 102);
  assert.equal(planFuseWins.decision.cornered, true);
  const planCalm = planTacticalDefense({ pos, weapon: { name: 'iron_sword' },
    threats: [calm, { ...fusing, position: { x: 12, y: 64, z: 0 } }] });
  assert.equal(planCalm.action, 'engage');
  assert.equal(planCalm.reason, 'fight_first');
  assert.equal(planCalm.targetId, 101);
  assert.equal(estimateConservativeDpsUpperBound({ pos, threats: [calm, fusing] }), 0);

});

test('W1-E repro: UnreachableTargetCache honors localSectionRev and isCreeperFusing reads metadataKeys swell_dir', async (t) => {
  // 1. UnreachableTargetCache ignores distant global sectionRev bump when localSectionRev stays unchanged
  const cache = new UnreachableTargetCache({ ttlMs: 5000 });
  const zombie = { id: 410, uuid: 'loc-1', name: 'zombie', pos: { x: 4.5, y: 112, z: 0.5 } };
  const defenderPos = { x: 0.5, y: 110, z: 0.5 };
  cache.record({ target: zombie, defenderPos, localSectionRev: 3, sectionRev: 10, epoch: 1, now: 1000 });
  assert.ok(cache.getEntry({ target: zombie, defenderPos, localSectionRev: 3, sectionRev: 11, epoch: 1, now: 1200 }));
  assert.equal(cache.getEntry({ target: zombie, defenderPos, localSectionRev: 4, sectionRev: 11, epoch: 1, now: 1200 }), null);

  // 2. isCreeperFusing reads metadataKeys.indexOf('swell_dir') instead of hardcoded index 16
  assert.equal(typeof targeting.isCreeperFusing, 'function');
  const shiftedKeys = Array(19).fill('unused');
  shiftedKeys[17] = 'swell_dir';
  shiftedKeys[18] = 'is_ignited';
  const customData = { entitiesByName: { creeper: { name: 'creeper', metadataKeys: shiftedKeys } } };

  assert.equal(targeting.isCreeperFusing({ name: 'creeper', metadata: { 16: 1, 17: -1 } }, customData), false);
  assert.equal(targeting.isCreeperFusing({ name: 'creeper', metadata: { 16: -1, 17: 1 } }, customData), true);
  assert.equal(targeting.isCreeperFusing({ name: 'creeper', metadata: { 18: true } }, customData), true);
  assert.equal(targeting.isCreeperFusing({ name: 'creeper', metadata: { 16: 1 } }, null), true);

  // 3. v5Use shield hold tracking loop uses metadataKeys swell_dir rather than hardcoded metadata[16]
  const { bot, driver, wire, ctx, stack } = await connectedCombat(t, 'iron_sword');
  driver.data = {
    ...driver.data,
    entitiesByName: {
      ...driver.data.entitiesByName,
      creeper: { ...driver.data.entitiesByName.creeper, metadataKeys: shiftedKeys },
    },
  };
  bot.inventory.slots[45] = { name: 'shield', count: 1, slot: 45 };
  bot._client.emit('set_slot', { windowId: 0, slot: 45, item: stack('shield', 1) });
  bot.activateItem = () => { bot.usingHeldItem = true; };
  bot.deactivateItem = () => { bot.usingHeldItem = false; };
  delete bot.entities[10];

  bot.entities[30] = {
    id: 30,
    type: 'mob',
    name: 'creeper',
    position: new Vec3(8.5, 64, 0.5),
    width: 0.6,
    height: 1.7,
    isValid: true,
    metadata: { 16: 1, 17: -1 },
  };
  wire.length = 0;
  await driver.v5Use({ via: 'held', hand: 'off', gesture: 'hold', holdMs: 220, held: 'shield', aim: { entityId: 30 } }, ctx);
  assert.equal(wire.filter((w) => w.type === 'position_look' || w.type === 'look').length, 0);

  bot.entities[30].metadata = { 16: -1, 17: 1 };
  wire.length = 0;
  await driver.v5Use({ via: 'held', hand: 'off', gesture: 'hold', holdMs: 120, held: 'shield', aim: { entityId: 30 } }, ctx);
  assert.ok(wire.filter((w) => w.type === 'position_look' || w.type === 'look').length >= 1);
});

test('Stream F Red-1: drowned holding trident is ranged, naked vs 4 pillagers at 12-15m triggers retreat, projectiles sampled', () => {
  // 1. Drowned holding trident via heldItem or equipment is classified as a ranged threat
  assert.equal(typeof threatSampleMod.isRangedThreatEntity, 'function');
  const tridentDrowned = {
    id: 501,
    name: 'drowned',
    type: 'hostile',
    pos: { x: 10, y: 64, z: 0 },
    heldItem: { name: 'trident' },
    hasLineOfSight: true,
  };
  const equipmentTridentDrowned = {
    id: 502,
    name: 'drowned',
    type: 'hostile',
    pos: { x: 11, y: 64, z: 0 },
    equipment: [{ name: 'trident' }],
    hasLineOfSight: true,
  };
  const bareDrowned = {
    id: 503,
    name: 'drowned',
    type: 'hostile',
    pos: { x: 9, y: 64, z: 0 },
    hasLineOfSight: true,
  };
  assert.equal(threatSampleMod.isRangedThreatEntity(tridentDrowned), true);
  assert.equal(threatSampleMod.isRangedThreatEntity(equipmentTridentDrowned), true);
  assert.equal(threatSampleMod.isRangedThreatEntity(bareDrowned), false);
  assert.equal(targeting.hasRangedLineOfSight(tridentDrowned, 10, null, { x: 0, y: 64, z: 0 }), true);

  const ranked = rankThreats([bareDrowned, tridentDrowned], { pos: { x: 0, y: 64, z: 0 } });
  assert.equal(ranked[0].id, 501);

  const drownedPlan = planTacticalDefense({
    threats: [{ ...tridentDrowned, dist: 10, distance: 10, position: tridentDrowned.pos }],
    health: 20,
    shieldEquipped: false,
    hasShieldInBag: true,
    shieldSlot: 12,
  });
  assert.equal(drownedPlan.action, 'equip_shield');
  assert.equal(drownedPlan.reason, 'ranged_need_shield');
  assert.notEqual(drownedPlan.urgent, true);

  // 2. Hostile projectile sampling excludes non-incoming/grounded projectiles and catches incoming arrows/tridents/fireballs
  assert.equal(typeof threatSampleMod.sampleHostileProjectiles, 'function');
  const sample = buildThreatSample({
    pos: { x: 0, y: 64, z: 0 },
    rawEntities: [
      { id: 601, name: 'arrow', type: 'projectile', position: { x: 6, y: 65, z: 0 }, velocity: { x: -1.5, y: 0.05, z: 0 }, shooterId: 501 },
      { id: 602, name: 'arrow', type: 'projectile', position: { x: 6, y: 64, z: 0 }, velocity: { x: 0, y: 0, z: 0 }, onGround: true },
      { id: 603, name: 'small_fireball', type: 'projectile', position: { x: 5, y: 65, z: 0 }, velocity: { x: -1.0, y: 0, z: 0 } },
    ],
  });
  assert.equal(Array.isArray(sample.projectiles), true);
  assert.deepEqual(sample.projectiles.map((p) => p.id), [601, 603]);

  // 3. Exact verified scenario: naked bot (hp 20, armor 0) + 4 pillagers at 12-15m (8 DPS, 2500ms survival) MUST retreat
  const pillagers = [12, 13, 14, 15].map((x, idx) => ({
    id: 700 + idx,
    name: 'pillager',
    type: 'hostile',
    pos: { x, y: 64, z: 0.5 },
    hasLineOfSight: true,
    rangedLos: true,
  }));
  const nakedVsPillagers = assessSurvivalMargin({
    pos: { x: 0.5, y: 64, z: 0.5 },
    hp: 20,
    armor: 0,
    toughness: 0,
    threats: pillagers,
  });
  assert.equal(nakedVsPillagers.conservativeDpsUpperBound, 8);
  assert.equal(nakedVsPillagers.survivalTimeMs, 2500);
  assert.equal(nakedVsPillagers.shouldRetreat, true);
  assert.ok(nakedVsPillagers.approachOrLosBreakMs > 0);
  assert.ok(nakedVsPillagers.actionPrepMs > 0);

  // Full iron armor against 4 pillagers retains safe survival margin
  const ironVsPillagers = assessSurvivalMargin({
    pos: { x: 0.5, y: 64, z: 0.5 },
    hp: 20,
    armor: 15,
    toughness: 0,
    threats: pillagers,
  });
  assert.equal(ironVsPillagers.shouldRetreat, false);
});

test('Shield equip is ordinary maintenance, cornered holding is not a swing, and recharge and ranged evidence remain authoritative', () => {
  // Advance preparation must not revoke a body lease as Tier 20.
  const needShield = planTacticalDefense({
    threats: [{ id: 1, name: 'skeleton', dist: 10, isRanged: true, position: { x: 10, y: 64, z: 0 } }],
    health: 20,
    shieldEquipped: false,
    hasShieldInBag: true,
    shieldSlot: 15,
  });
  assert.equal(needShield.action, 'equip_shield');
  assert.equal(needShield.reason, 'ranged_need_shield');
  assert.notEqual(needShield.urgent, true);

  const snapshot = targeting.buildCombatSnapshot({
    pos: point(0, 64, 0),
    threats: [{ id: 2, name: 'creeper', fusing: true, position: point(3, 64, 0) }],
  });
  const cornered = decideCombat({ snapshot, stepEvaluator: ({ from, to }) => from === to ? { pos: to } : null });
  assert.equal(cornered.action, 'hold');
  assert.equal(cornered.cornered, true);
  assert.equal(cornered.emergency, null);

  // 3. melee.AttackRechargeTracker tracks both lastSwingAt and lastEquipAt/slotRevision
  assert.equal(typeof melee.AttackRechargeTracker, 'function');
  const recharge = new melee.AttackRechargeTracker();
  recharge.observeHeld({ slot: 36, slotRev: 1, weaponName: 'wooden_pickaxe', now: 1000 });
  assert.equal(recharge.remainingMs('wooden_pickaxe', null, 1000), 0);
  recharge.recordEquip({ slot: 37, slotRev: 2, weaponName: 'iron_sword', now: 1100 });
  assert.equal(recharge.remainingMs('iron_sword', null, 1100), 650);
  assert.equal(recharge.remainingMs('iron_sword', null, 1500), 250);
  assert.equal(recharge.remainingMs('iron_sword', null, 1750), 0);

  // 4. CombatEvidenceTracker cross-call ranged shot correlation
  let now = 5000;
  const tr = new CombatEvidenceTracker({ epoch: 1, attackerEntityId: 1, clock: () => now });
  assert.equal(typeof tr.recordShot, 'function');
  const shot = tr.recordShot({ epoch: 1, shooterEntityId: 1, targetId: 88, projectileName: 'arrow', firedAt: 5000, windowMs: 6000 });
  assert.ok(shot);
  // Foreign player's arrow (causeId 99, directId 701) must never credit
  assert.equal(tr.onDamageEvent({ epoch: 1, targetId: 88, causeId: 99, directId: 701, damageType: 'arrow', at: 5200 }).credited, false);
  // Our arrow (causeId 1, directId 702) credits even cross-call
  assert.equal(tr.onDamageEvent({ epoch: 1, targetId: 88, causeId: 1, directId: 702, damageType: 'arrow', at: 5400 }).credited, true);
  // Death via entity_status=3 credits self kill
  assert.deepEqual(tr.onEntityStatus({ epoch: 1, entityId: 88, status: 3, at: 5450 }), { matched: true, killed: true, killCredit: 'self' });
});

test('Tier 20 shields a blocked fuse lane early, yields to its active response, and cannot outrank vital escape or hard stop', () => {
  const pos = point(0, 64, 0);
  const fuse = (ticks, powered = false) => ({ id: 12, name: 'creeper', type: 'hostile', position: point(2.5, 64, 0),
    metadata: { 16: ticks ? 1 : -1, 17: powered, 18: false }, fuseTicks: ticks });
  const stack = new AutonomyStack({ epoch: 1 }).ensureSlotRules();
  const evaluate = (creeper, activeSlotTier, vital = false) => {
    const obs = new Map([
      [T.THREAT_RESPONSE, { id: 'mc.move', args: { awayFrom: creeper.position, distance: 8 } }],
      [T.COMBAT_DEFENSE, { id: 'mc.attack', args: { entityId: creeper.id }, targetId: creeper.id }],
      ...(vital ? [[T.VITAL_ESCAPE, { id: 'mc.move', hazard: 'lava', safeOnly: true, args: { to: point(0, 64, 1) } }]] : []),
    ]);
    obs.threatSample = { pos, threats: [creeper], shield: { equipped: true }, hp: 20, equipment: { hand: 'iron_sword' } };
    obs.combatContext = { stepEvaluator: ({ from, to }) => from === to ? { pos: to } : null };
    const sampleAt = Date.now() + 1000;
    return stack.evaluate({ obs, epoch: 1, stopGeneration: stack.stopLatch.stopGeneration, sampleAt, activeSlotTier });
  };
  assert.equal(evaluate(fuse(0), T.COGNITIVE_TASK).proposal.tier, T.COMBAT_DEFENSE);
  const blocked = evaluate(fuse(4, true), T.COGNITIVE_TASK).proposal;
  assert.equal(blocked.tier, T.THREAT_RESPONSE);
  assert.equal(blocked.args.hand, 'off');
  assert.equal(evaluate(fuse(27, true), T.COGNITIVE_TASK).proposal.tier, T.THREAT_RESPONSE);
  const snapshot = targeting.buildCombatSnapshot({ pos, threats: [fuse(27, true)], shield: { equipped: true, raised: true } });
  const decision = decideCombat({ snapshot, shieldWarmMs: 0, stepEvaluator: ({ from, to }) => from === to ? { pos: to } : null });
  const detach = stack.attachCombat({ epoch: 1, generation: 0, preview: () => decision });
  assert.notEqual(evaluate(fuse(27, true), T.COMBAT_DEFENSE).preempts, true);
  assert.equal(evaluate(fuse(27, true), T.COMBAT_DEFENSE, true).proposal.tier, T.VITAL_ESCAPE);
  detach();
  stack.stopLatch.stop();
  assert.equal(evaluate(fuse(27, true), null).accepted, false);
  assert.equal(evaluate(fuse(27, true), null, true).proposal.tier, T.VITAL_ESCAPE);
});

test('Observed metadata advances the charged fuse to one burst, decays on defuse, and honors ignition', () => {
  const tracker = new targeting.CreeperFuseTracker();
  const entity = { name: 'creeper', id: 12, metadata: { 16: 1, 17: true } };
  const first = tracker.observe(entity, 1000);
  assert.deepEqual([first.ticks, first.remainingMs, first.radius], [10, 1000, 12]);
  assert.equal(tracker.observe(entity, 1450).remainingMs, 550);
  entity.metadata[16] = -1;
  assert.equal(tracker.observe(entity, 1500).ticks, 20);
  assert.equal(tracker.observe(entity, 1800).ticks, 14);
  entity.metadata[18] = true;
  assert.equal(tracker.observe(entity, 1850).remainingMs, 850);
  assert.equal(targeting.isCreeperFusing(entity), true);
});

test('Driver planning and lease arbitration share one observation without mutating its wire payload', () => {
  const pos = point(0, 64, 0);
  const threat = { id: 14, name: 'creeper', position: point(2.5, 64, 0), fusing: true, fuseTicks: 27 };
  const threatSample = buildThreatSample({ pos, threats: [threat], shield: { equipped: true }, sampleAt: 1000 });
  let verified = 0;
  const plan = planTacticalDefense({ threatSample, stepEvaluator: ({ from, to }) => {
    verified++;
    return from === to ? { pos: to } : null;
  } });
  const calls = verified;
  assert.equal(plan.action, 'shield_block');
  const obs = Object.assign(new Map(), { threatSample });
  const stack = new AutonomyStack({ epoch: 1 }).ensureSlotRules();
  const result = stack.evaluate({ obs, sampleAt: 1000, epoch: 1, stopGeneration: 0 });
  assert.equal(result.proposal?.tier, T.THREAT_RESPONSE);
  assert.equal(verified, calls);
  assert.doesNotThrow(() => JSON.stringify(threatSample));
});

test('A verified emergency exit leases a contract-valid zero-edit movement', () => {
  const pos = point(0, 64, 0);
  const stack = new AutonomyStack({ epoch: 1, worldProfile: 'local', dimension: 'overworld' }).ensureSlotRules();
  stack.setAnchor('base', { pos, radius: 5, dimension: 'overworld', worldProfile: 'local' });
  const threatSample = buildThreatSample({ scope: { epoch: 1, profile: 'local', dimension: 'overworld' },
    sampleAt: 1000, pos, hp: 5, projectiles: [{ name: 'trident', pos: point(0, 65, -4), velocity: point(0, 0, 1.2) }] });
  const obs = Object.assign(new Map(), { threatSample, combatContext: { stepEvaluator: ({ to }) => ({ pos: to }) } });
  const { proposal } = stack.evaluate({ obs, sampleAt: 1000, epoch: 1, stopGeneration: 0 });
  assert.equal(proposal?.tier, T.THREAT_RESPONSE);
  assert.equal(proposal.action, 'mc.move');
  const args = validateCapabilityArgs(proposal.action, proposal.args);
  assert.equal(args.leash, undefined);
  assert.deepEqual([args.route, args.maxBreak, args.maxPlace, args.allowParkour], ['safe', 0, 0, false]);
});

test('Jump crit uses a supported vertical lane; a low roof keeps the strike grounded', () => {
  const pos = point(0, 64, 0);
  const snapshot = targeting.buildCombatSnapshot({
    pos, weapon: { name: 'iron_sword' }, threats: [{ id: 8, name: 'witch', metadata: { 17: true }, position: point(0, 64, 2.5) }],
  });
  for (const headroom of [false, true]) {
    const d = decideCombat({ snapshot, stepEvaluator: ({ to, kind }) =>
      kind === 'hold' ? { pos: to, jumpClear: headroom } : { pos: to } });
    assert.equal(d.action, 'strike');
    assert.equal(d.jumpCrit, headroom);
    assert.equal(d.sprintReset, !headroom);
  }
});

test('Explicit identity stays pinned; an area encounter keeps the lease and spends one shared hit budget', async t => {
  const { bot, driver, ctx, stack } = await connectedCombat(t, 'diamond_sword');
  for (const [slot, name] of [[5, 'iron_helmet'], [6, 'iron_chestplate'], [7, 'iron_leggings'], [8, 'iron_boots']]) {
    bot._client.emit('set_slot', { windowId: 0, slot, item: stack(name, 1) });
  }
  const playerAttackType = [...driver.session.damageKinds].find(([, name]) => name === 'player_attack')[0];
  const timing = mockCombatTicks(bot);
  const add = (id, dx, dz) => {
    bot.entities[id] = { ...hostileAt(dx), id, uuid: `mob-${id}`, position: bot.entity.position.offset(dx, 0, dz) };
  };
  delete bot.entities[10];
  const hitIds = [];
  const leases = new Set();
  bot.attack = entity => {
    hitIds.push(entity.id);
    leases.add(driver.session.combat);
    bot._client.emit('damage_event', { entityId: entity.id, sourceTypeId: playerAttackType,
      sourceCauseId: bot.entity.id + 1, sourceDirectId: bot.entity.id + 1 });
    bot._client.emit('entity_status', { entityId: entity.id, entityStatus: 3 });
    delete bot.entities[entity.id];
  };
  add(51, 2, 0);
  add(52, 0, 2);
  const pinned = await runTestEncounter(driver, ctx, { entityId: 51, maxHits: 3 }, timing);
  assert.deepEqual(hitIds, [51]);
  assert.equal(pinned.confirmedHits, 1);
  assert.ok(bot.entities[52]);
  hitIds.length = 0;
  leases.clear();
  add(53, 1.8, 0.3);
  add(54, -1.8, 0.3);
  const area = await runTestEncounter(driver, ctx, { maxHits: 2 }, timing);
  assert.equal(hitIds.length, 2);
  assert.equal(new Set(hitIds).size, 2);
  assert.equal(area.confirmedHits, 2);
  assert.equal(leases.size, 1);
  assert.equal([52, 53, 54].filter(id => bot.entities[id]).length, 1);
});

test('Stream F Red-3: v5Use shield hold with aim.entityId executes look BEFORE use_item for both holdMs=0 and holdMs>0', async (t) => {
  const { bot, driver, wire, ctx, stack } = await connectedCombat(t, 'iron_sword');
  bot.look = (yaw, pitch, force) => {
    bot.entity.yaw = yaw;
    bot.entity.pitch = pitch;
    if (!force) bot._client.write('look', { yaw: (Math.PI - yaw) * 180 / Math.PI, pitch: -pitch * 180 / Math.PI, onGround: !!bot.entity.onGround });
  };
  bot.lookAt = (pt, force) => {
    const dx = pt.x - bot.entity.position.x, dz = pt.z - bot.entity.position.z, dy = pt.y - (bot.entity.position.y + 1.62);
    bot.look(Math.atan2(-dx, -dz), Math.atan2(dy, Math.hypot(dx, dz)), force);
  };
  bot.inventory.slots[45] = { name: 'shield', count: 1, slot: 45 };
  bot._client.emit('set_slot', { windowId: 0, slot: 45, item: stack('shield', 1) });
  bot.activateItem = (off) => {
    if (off) {
      bot.usingHeldItem = true;
      bot._client.write('use_item', { hand: 1 });
    }
  };
  bot.deactivateItem = () => { bot.usingHeldItem = false; };
  delete bot.entities[10];
  bot.entities[55] = { id: 55, type: 'mob', name: 'skeleton', position: new Vec3(-6.5, 64, 0.5), height: 1.99, eyeHeight: 1.74, width: 0.6, isValid: true };

  // holdMs = 0 with aim.entityId (no aim.point/pos)
  wire.length = 0;
  await driver.v5Use({ via: 'held', hand: 'off', gesture: 'hold', holdMs: 0, held: 'shield', aim: { entityId: 55 } }, ctx);
  const lookIdx0 = wire.findIndex((w) => w.type === 'look' || w.type === 'position_look');
  const useIdx0 = wire.findIndex((w) => w.type === 'use_item');
  assert.ok(lookIdx0 >= 0 && useIdx0 > lookIdx0, `Expected look before use_item for holdMs=0, got ${JSON.stringify(wire.map((w) => w.type))}`);
  await driver.v5Use({ via: 'held', hand: 'off', gesture: 'release' }, ctx);

  // holdMs > 0 with aim.entityId (no aim.point/pos)
  wire.length = 0;
  await driver.v5Use({ via: 'held', hand: 'off', gesture: 'hold', holdMs: 60, held: 'shield', aim: { entityId: 55 } }, ctx);
  const lookIdxPos = wire.findIndex((w) => w.type === 'look' || w.type === 'position_look');
  const useIdxPos = wire.findIndex((w) => w.type === 'use_item');
  assert.ok(lookIdxPos >= 0 && useIdxPos > lookIdxPos, `Expected look before use_item for holdMs>0, got ${JSON.stringify(wire.map((w) => w.type))}`);
});

test('Stream F: projectile-763 ballistic solver, velocity lead, block collision, curved/multishot player safety, and loaded crossbow ammo', async (t) => {
  const { driver } = await connectedCombat(t, 'bow');
  const terrain = driver.terrain();

  // 1. Velocity lead + gravity arc compensation at 20m range
  const leadSol = projectile763.solveBallisticAim({
    eyePos: { x: 0.5, y: 65.62, z: 0.5 },
    targetPos: { x: 0.5, y: 64, z: -20 },
    targetVelocity: { x: 0.2, y: 0, z: 0 },
    weaponName: 'bow',
    chargeTicks: 20,
    terrain,
    players: [],
  });
  assert.equal(leadSol.canHitTarget, true);
  assert.equal(leadSol.obstructed, false);
  assert.equal(leadSol.blockedByPlayer, false);
  assert.ok(leadSol.flightTicks >= 6 && leadSol.flightTicks <= 9);
  assert.ok(leadSol.yaw < -0.05, `Expected negative yaw leading +X moving target, got ${leadSol.yaw}`);
  assert.ok(leadSol.pitch > 0.02, `Expected positive pitch compensating gravity at 20m, got ${leadSol.pitch}`);

  // 2. Wall along curved arc marks obstructed: true AND shields a player behind the wall
  const walledBotTerrain = {
    at(p) {
      const fx = Math.floor(p.x), fy = Math.floor(p.y), fz = Math.floor(p.z);
      if (fy < 64 || (fz === -6 && fx === 0 && fy >= 64 && fy <= 67)) {
        return { loaded: true, isAir: false, shapes: [[0, 0, 0, 1, 1, 1]], name: 'stone' };
      }
      return { loaded: true, isAir: true, shapes: [], name: 'air' };
    },
  };
  const blockedByWall = projectile763.solveBallisticAim({
    eyePos: { x: 0.5, y: 65.62, z: 0.5 },
    targetPos: { x: 0.5, y: 64, z: -12 },
    weaponName: 'bow',
    terrain: walledBotTerrain,
    players: [{ id: 81, type: 'player', name: 'Alex', position: { x: 0.5, y: 64, z: -9 }, width: 0.6, height: 1.8 }],
  });
  assert.equal(blockedByWall.obstructed, true);
  assert.equal(blockedByWall.blockedByPlayer, false); // wall at z=-6 blocks arrow before player at z=-9!

  // 3. Curved downward trajectory catches friendly player standing far downrange
  const farPlayerArc = projectile763.solveBallisticAim({
    eyePos: { x: 0.5, y: 65.62, z: 0.5 },
    targetPos: { x: 0.5, y: 64, z: -18 },
    weaponName: 'bow',
    terrain,
    players: [{ id: 82, type: 'player', name: 'Alex', position: { x: 0.5, y: 64, z: -12 }, width: 0.6, height: 1.8 }],
  });
  assert.equal(farPlayerArc.blockedByPlayer, true);
  assert.deepEqual(farPlayerArc.blockedPlayerIds, [82]);

  // 4. Multishot (+/-10 deg) catches player standing on side spread even when center is clear
  const sidePlayer = { id: 83, type: 'player', name: 'Steve', position: { x: 2.25, y: 64, z: -9.5 }, width: 0.6, height: 1.8 };
  const centerClear = projectile763.solveBallisticAim({
    eyePos: { x: 0.5, y: 65.62, z: 0.5 },
    targetPos: { x: 0.5, y: 64, z: -14 },
    weaponName: 'crossbow',
    terrain,
    players: [sidePlayer],
    multishot: false,
  });
  assert.equal(centerClear.blockedByPlayer, false);
  const multishotUnsafe = projectile763.solveBallisticAim({
    eyePos: { x: 0.5, y: 65.62, z: 0.5 },
    targetPos: { x: 0.5, y: 64, z: -14 },
    weaponName: 'crossbow',
    terrain,
    players: [sidePlayer],
    multishot: true,
  });
  assert.equal(multishotUnsafe.blockedByPlayer, true);
  assert.deepEqual(multishotUnsafe.blockedPlayerIds, [83]);

  // 5. Ammo & Charged crossbow checks
  const loadedCrossbow = {
    name: 'crossbow',
    count: 1,
    nbt: { type: 'compound', value: { Charged: { type: 'byte', value: 1 }, ChargedProjectiles: { type: 'list', value: { type: 'compound', value: [{ id: { type: 'string', value: 'minecraft:spectral_arrow' } }] } } } },
  };
  const unloadedCrossbow = { name: 'crossbow', count: 1, nbt: null };
  assert.equal(projectile763.isCrossbowLoaded(loadedCrossbow), true);
  assert.equal(projectile763.readCrossbowProjectileName(loadedCrossbow), 'spectral_arrow');
  assert.equal(projectile763.isCrossbowLoaded(unloadedCrossbow), false);
  assert.equal(projectile763.hasAvailableAmmo({ inventory: { slots: [] } }, null, { weaponName: 'crossbow', item: loadedCrossbow }), true);
  assert.equal(projectile763.hasAvailableAmmo({ inventory: { slots: [] } }, null, { weaponName: 'crossbow', item: unloadedCrossbow }), false);
  assert.equal(projectile763.hasAvailableAmmo({ inventory: { slots: [] } }, null, { weaponName: 'bow', item: { name: 'bow' } }), false);

  // 6. ProjectileShotTracker spawn binding & foreign projectile isolation
  let clk = 1000;
  const st = new projectile763.ProjectileShotTracker({ epoch: 1, shooterEntityId: 1, clock: () => clk });
  const shot1 = st.recordShot({ epoch: 1, shooterEntityId: 1, targetId: 50, projectileName: 'arrow', firedAt: 1000 });
  assert.equal(st.onProjectileSpawned({ epoch: 1, projectileId: 901, projectileName: 'arrow', shooterId: 99, at: 1050 }).foreign, true);
  assert.equal(st.onProjectileSpawned({ epoch: 1, projectileId: 902, projectileName: 'arrow', shooterId: 1, at: 1060 }).bound, true);
  assert.equal(shot1.projectileId, 902);
  // Foreign arrow ID 901 NEVER matches even if causeId was spoofed
  assert.equal(st.matchDamageEvent({ epoch: 1, targetId: 50, causeId: 1, directId: 901, damageType: 'arrow', at: 1200 }).matched, false);
  // Wrong directId 903 when shot1 bound to 902 also does not steal shot1
  assert.equal(st.matchDamageEvent({ epoch: 1, targetId: 50, causeId: 1, directId: 903, damageType: 'arrow', at: 1200 }).matched, false);
  assert.equal(st.matchDamageEvent({ epoch: 1, targetId: 50, causeId: 1, directId: 902, damageType: 'arrow', at: 1200 }).matched, true);
});

test('Stream F: CombatEncounter single-lease melee kiting/recharge, shielded approach, re-approach, ranged mode, and abort-safe cleanup', async (t) => {
  // A verified diagonal remains a diagonal; unverified controls are never emitted.
  const pos = point(0.5, 64, 0.5);
  const snapshot = targeting.buildCombatSnapshot({ pos, threats: [hostileAt(2)] });
  const footwork = planFootwork({ snapshot, target: snapshot.contacts[0], phase: 'space',
    stepEvaluator: ({ to, kind }) => kind === 'hold' || kind === 'diag_left_back' ? { pos: to } : null });
  assert.equal(footwork.step.side, 'diag_left_back');
  assert.deepEqual(footwork.step.keys, ['left', 'back']);
  assert.equal(footwork.cornered, false);

  // 2. Encounter melee swap waits full recharge (650ms for iron_sword), kites during cooldown, re-approaches if target steps >3m, restores prior slot ONLY when unrevoked
  {
    const { bot, driver, wire, ctx, stack } = await connectedCombat(t, 'wooden_pickaxe');
    const controls = [];
    const swingTimes = [];
    let equipTimes = [];
    bot.setControlState = (k, v) => controls.push([k, v]);
    bot.clearControlStates = () => {};
    bot.look = (yaw, pitch) => { bot.entity.yaw = yaw; bot.entity.pitch = pitch; };
    bot.lookAt = () => {};
    bot.equip = (item) => {
      equipTimes.push(timing.clock());
      bot.setQuickBarSlot(item.slot - 36);
    };
    const swordId = driver.data.itemsByName.iron_sword.id;
    bot.inventory.slots[37] = { name: 'iron_sword', count: 1, slot: 37, type: swordId };
    const invItems = Array(46).fill({ present: false });
    invItems[36] = stack('wooden_pickaxe', 1);
    invItems[37] = stack('iron_sword', 1);
    bot._client.emit('window_items', { windowId: 0, items: invItems });

    delete bot.entities[10];
    const zombie = bot.entities[40] = {
      id: 40,
      type: 'mob',
      name: 'zombie',
      position: new Vec3(2.4, 64, 0.5),
      width: 0.6,
      height: 1.8,
      isValid: true,
    };
    const playerAttackType = [...driver.session.damageKinds].find(([, name]) => name === 'player_attack')[0];
    let closedWithKeys = false;
    const timing = mockCombatTicks(bot, (_now, keys) => { if (keys.forward && swingTimes.length) closedWithKeys = true; });
    driver.runNavigation = async () => assert.fail('combat chase must use bounded local steps only');
    bot.attack = () => {
      swingTimes.push(timing.clock());
      bot._client.emit('damage_event', {
        entityId: 40,
        sourceTypeId: playerAttackType,
        sourceCauseId: bot.entity.id + 1,
        sourceDirectId: bot.entity.id + 1,
      });
      if (swingTimes.length === 1) {
        // Step zombie out of reach (>3m) after hit 1 to verify smooth re-approach instead of OUT_OF_REACH!
        zombie.position = bot.entity.position.offset(4.2, 0, 0);
      } else if (swingTimes.length >= 2) {
        bot._client.emit('entity_status', { entityId: 40, entityStatus: 3 });
      }
    };

    const res = await runTestEncounter(driver, ctx, { entityId: 40, maxHits: 2, timeoutMs: 4000, mode: 'melee',
      enableCombatEat: false }, timing);
    assert.equal(res.status, 'ok');
    assert.equal(res.hits, 2);
    assert.equal(res.killed, true);
    assert.ok(closedWithKeys, 'Expected short verified intercept input after knockback');
    assert.ok(swingTimes[0] - equipTimes[0] >= 620, `First swing after equip must wait full iron_sword recharge (~650ms), waited ${swingTimes[0] - equipTimes[0]}ms`);
    assert.ok(swingTimes[1] - swingTimes[0] >= 620, 'Second swing must wait full recharge');
    assert.equal(bot.quickBarSlot, 0, 'Standalone encounter clean exit restores prior slot');

    // Lease revocation: NEVER send late slot restore packets after arbiter revoking / signal abort!
    const ac = new AbortController();
    driver._hostArbiter = { revoking: false, lease: { epoch: 1, signal: ac.signal } };
    bot.entities[41] = { id: 41, type: 'mob', name: 'zombie', position: bot.entity.position.offset(2, 0, 0), width: 0.6, height: 1.8, isValid: true };
    bot.attack = () => {
      // Simulate lease revocation during hit 1
      driver._hostArbiter.revoking = true;
      ac.abort(new Error('preempted'));
    };
    const slotWritesBeforeAbort = wire.filter((w) => w.type === 'held_item_slot').length;
    await assert.rejects(
      runTestEncounter(driver, { epoch: 1, signal: ac.signal, guard: () => ac.signal.throwIfAborted() },
        { entityId: 41, maxHits: 2, timeoutMs: 3000, enableCombatEat: false }, timing)
    );
    const slotWritesAfterAbort = wire.filter((w) => w.type === 'held_item_slot').length;
    assert.equal(slotWritesAfterAbort - slotWritesBeforeAbort, 1, 'Only initial weapon swap should occur; NO late restore slot write after abort!');
    driver._hostArbiter = null;
  }

  // 3. Shielded approach toward ranged skeleton: shield stays raised during approach, drops ONLY on swing tick
  {
    const { bot, driver, ctx, stack } = await connectedCombat(t, 'iron_sword');
    bot.inventory.slots[45] = { name: 'shield', count: 1, slot: 45, type: driver.data.itemsByName.shield.id };
    const invItems = Array(46).fill({ present: false });
    invItems[36] = stack('iron_sword', 1);
    invItems[45] = stack('shield', 1);
    bot._client.emit('window_items', { windowId: 0, items: invItems });
    bot.look = (y, p) => { bot.entity.yaw = y; bot.entity.pitch = p; };
    bot.lookAt = () => {};
    bot.activateItem = (off) => { if (off) bot.usingHeldItem = true; };
    bot.deactivateItem = () => { bot.usingHeldItem = false; };

    delete bot.entities[10];
    const skel = bot.entities[42] = { id: 42, type: 'mob', name: 'skeleton', position: new Vec3(7.0, 64, 0.5), width: 0.6, height: 1.99, isValid: true };
    let sawShieldRaisedDuringApproach = false;
    let sawShieldLoweredAtSwing = false;
    let ticks = 0;
    skel.metadata = { 8: 1 };
    const timing = mockCombatTicks(bot, (_now, keys) => {
      if (keys.forward && driver.session.shieldRaised) sawShieldRaisedDuringApproach = true;
      if (++ticks === 15) skel.metadata[8] = 0;
    });
    driver.runNavigation = async () => assert.fail('no navigation lease during shielded approach');
    const playerAttackType = [...driver.session.damageKinds].find(([, name]) => name === 'player_attack')[0];
    bot.attack = () => {
      sawShieldLoweredAtSwing = !driver.session.shieldRaised;
      bot._client.emit('damage_event', { entityId: 42, sourceTypeId: playerAttackType, sourceCauseId: bot.entity.id + 1, sourceDirectId: bot.entity.id + 1 });
      bot._client.emit('entity_status', { entityId: 42, entityStatus: 3 });
    };

    const approachRes = await runTestEncounter(driver, ctx,
      { entityId: 42, maxHits: 1, timeoutMs: 4000, mode: 'melee', enableCombatEat: false }, timing);
    assert.equal(approachRes.status, 'ok');
    assert.equal(approachRes.killed, true);
    assert.equal(sawShieldRaisedDuringApproach, true, 'Shield must remain raised while closing toward ranged threat');
    assert.equal(sawShieldLoweredAtSwing, true, 'Shield must drop only at swing tick');
    assert.equal(driver.session.shieldRaised, false, 'Shield cleans up on encounter exit');
  }

  // 4. Ranged mode encounter with loaded crossbow & Shield 250ms warmup helper
  {
    const { bot, driver, wire, ctx, stack } = await connectedCombat(t, 'crossbow');
    const chargedNbt = { type: 'compound', value: { Charged: { type: 'byte', value: 1 }, ChargedProjectiles: { type: 'list', value: { type: 'compound', value: [{ id: { type: 'string', value: 'minecraft:arrow' } }] } } } };
    bot.inventory.slots[36] = { name: 'crossbow', count: 1, slot: 36, type: driver.data.itemsByName.crossbow.id, nbt: chargedNbt };
    bot._client.emit('set_slot', { windowId: 0, slot: 36, item: { present: true, itemId: driver.data.itemsByName.crossbow.id, itemCount: 1, nbtData: chargedNbt } });
    bot.activateItem = (off) => {
      bot._client.write('use_item', { hand: off ? 1 : 0 });
      bot.usingHeldItem = false;
      bot._client.emit('damage_event', {
        entityId: 43,
        sourceTypeId: [...driver.session.damageKinds].find(([, n]) => n === 'arrow')[0],
        sourceCauseId: bot.entity.id + 1,
        sourceDirectId: 9901,
      });
      bot._client.emit('entity_status', { entityId: 43, entityStatus: 3 });
    };
    delete bot.entities[10];
    bot.entities[43] = { id: 43, type: 'mob', name: 'skeleton', position: new Vec3(0.5, 64, -12), width: 0.6, height: 1.99, isValid: true };

    const mutationRecord = createMutationRecord();
    const fire = bot.activateItem;
    bot.activateItem = (off) => {
      assert.equal(mutationRecord.summary().pendingCount, 1);
      fire(off);
      bot._client.emit('set_slot', { windowId: 0, slot: 36, item: stack('crossbow', 1) });
    };
    const rangedRes = await driver.operation({ ...ctx, mutationRecord }, (op) =>
      new encounterMod.CombatEncounter({
        driver,
        op,
        opts: { entityId: 43, radius: 20, maxHits: 1, timeoutMs: 3000, mode: 'ranged', enableCombatEat: false },
      }).run()
    );
    assert.equal(rangedRes.status, 'ok');
    assert.equal(rangedRes.modeUsed, 'ranged');
    assert.equal(rangedRes.shotsFired, 1);
    assert.equal(rangedRes.confirmedHits, 1);
    assert.equal(rangedRes.killed, true);
    assert.equal(mutationRecord.summary().pendingCount, 0);
    assert.equal(mutationRecord.summary().confirmedCount, 1);
    assert.ok(wire.some((w) => w.type === 'use_item'));

    // Verify SHIELD_WARMUP_MS (250ms) state tracking
    assert.equal(SHIELD_WARMUP_MS, 250);
    const t0 = 10_000;
    const mockSession = { shieldRaised: true, shieldRaisedAt: t0, shieldWarmupMs: 250 };
    assert.equal(isShieldBlocking(mockSession, t0 + 100), false);
    assert.equal(isShieldBlocking(mockSession, t0 + 250), true);
  }
});

test('Full kit separates available gear, worn protection, usable shield and non-combat supplies', () => {
  const items = [{ slot: 36, name: 'bread', count: 4 }, { slot: 9, name: 'cobblestone', count: 16 }];
  const naked = buildFullCombatKit({ items });
  assert.equal(naked.equipped, false);
  assert.equal(naked.hasWeapon, false);
  assert.equal(naked.armorPoints, 0);
  assert.equal(naked.bestFood.name, 'bread');
  assert.equal(naked.scaffoldBlocks, 16);
  const pinned = buildFullCombatKit({ items: [{ name: 'cobblestone', slot: 36, count: 6 }],
    equipment: { hand: 'cobblestone', offhand: 'bread' } });
  assert.equal(pinned.scaffoldBlocks, 6);
  assert.equal(pinned.bestFood.slot, 45);
  const kit = buildFullCombatKit({
    items: [...items, { name: 'stone_sword', slot: 11 }, { name: 'bow', slot: 44 }, { name: 'spectral_arrow', slot: 12 }],
    equipment: { chest: 'diamond_chestplate', feet: 'iron_boots', offhand: 'shield' },
    shieldCooldownMs: 200,
  });
  assert.deepEqual(
    [kit.equipped, kit.hasWeapon, kit.bestWeapon.name, kit.hasRangedWeapon, kit.hasAmmo,
      kit.armorPoints, kit.toughness, kit.shieldAvailable, kit.shieldSlot],
    [true, true, 'stone_sword', true, true, 10, 2, false, 45],
  );
  const broken = buildFullCombatKit({ equipment: { offhand: { name: 'shield', durabilityUsed: 336 },
    head: { name: 'diamond_helmet', remainingDurability: 0 } } });
  assert.equal(broken.equipped, false);
  assert.equal(broken.shieldAvailable, false);
});

test('An explicit passive hunt retains bare-hand use without opening passive targets to defense', async t => {
  const { bot, driver, ctx, target } = await connectedCombat(t, 'wooden_pickaxe');
  Object.assign(target, { name: 'cow', type: 'animal' });
  bot.heldItem = bot.inventory.slots[36] = null;
  bot._client.emit('set_slot', { windowId: 0, slot: 36, item: { present: false } });
  const timing = mockCombatTicks(bot);
  bot.attack = () => assert.fail('autonomous defense must ignore the cow');
  const area = await runTestEncounter(driver, ctx, { maxHits: 1 }, timing);
  assert.equal(area.reason, 'no_target');
  bot.attack = mob => {
    assert.equal(mob, target);
    const type = [...driver.session.damageKinds].find(([, name]) => name === 'player_attack')[0];
    bot._client.emit('damage_event', { entityId: mob.id, sourceTypeId: type,
      sourceCauseId: bot.entity.id + 1, sourceDirectId: bot.entity.id + 1 });
  };
  const explicit = await runTestEncounter(driver, ctx, { entityId: target.id, maxHits: 1 }, timing);
  assert.deepEqual([explicit.hits, explicit.confirmedHits], [1, 1]);
});

test('A shared survival margin and a multi-source burst both veto open-field engagement', () => {
  const pos = point(0.5, 64, 0.5);
  const skel = (id, x, z) => ({ id, name: 'skeleton', position: point(x, 64, z), width: .6, height: 1.99 });
  const threats = [skel(10, .5, -7), skel(11, 6, -5), skel(12, -6, -4)];
  const kit = buildFullCombatKit({ items: [{ slot: 36, name: 'stone_sword' }] });
  const stepEvaluator = ({ to }) => ({ pos: to });
  const terrain = { clearRay: (a, b) => Math.max(a.z, b.z) < 4 };
  const threatSample = { pos, hp: 10, threats, sampleAt: 1000 };
  const plan = evaluateDefenseIntent({ kit, threatSample, stepEvaluator, terrain });
  assert.equal(plan.decision.survivalMargin.shouldRetreat, true);
  assert.equal(plan.disposition, 'take_cover');
  assert.equal(plan.action, 'retreat');
  assert.ok(plan.retreatTo.z >= 4);
  assert.equal(plan.rangedOrigins.length, 3);
  assert.ok(plan.decision.step.keys.includes('forward') && plan.decision.sprint);
  const base = { kit, snapshot: plan.decision.snapshot, stepEvaluator, terrain };
  assert.equal(decideCombat(base).disposition, plan.disposition);

  const projectiles = [4, -3].map((x, i) => ({
    id: i + 20, shooterId: threats[i].id, name: 'trident', pos: point(x, 64.9, .5),
    velocity: point(-Math.sign(x), 0, 0), blockable: true,
  }));
  const burst = evaluateDefenseIntent({ kit, threatSample: { pos, hp: 13, projectiles }, stepEvaluator });
  assert.ok(burst.decision.impacts.every(i => i.damage < 13));
  assert.equal(burst.decision.pressure.burstDamage, 16);
  assert.equal(burst.decision.pressure.outmatched, true);
  assert.equal(burst.disposition, 'break_contact');
  assert.notEqual(burst.action, 'engage');
});

test('Only a blocked escape permits a bare knockback counter or budgeted defensive cover', () => {
  const pos = point(0.5, 64, 0.5);
  const supplies = buildFullCombatKit({ items: [{ slot: 36, name: 'bread' }, { slot: 37, name: 'cobblestone', count: 2 }] });
  const skeleton = { id: 5, name: 'skeleton', position: point(.5, 64, -7), width: .6 };
  const zombie = { id: 6, name: 'zombie', position: point(.5, 64, -1.5), width: .6 };
  const blocked = ({ from, to }) => from === to ? { pos: to, jumpClear: true } : null;
  const ctx = { kit: supplies, pos, stepEvaluator: blocked, threats: [skeleton], now: 1000 };
  const noEdits = evaluateDefenseIntent({ ...ctx, defensiveEditAllowance: 0 });
  const canEdit = evaluateDefenseIntent({ ...ctx, defensiveEditAllowance: 2 });
  assert.equal(noEdits.decision.cornered, true);
  assert.notEqual(noEdits.action, 'engage');
  assert.notEqual(noEdits.defensiveEditAllowed, true);
  assert.equal(canEdit.disposition, 'take_cover');
  assert.equal(canEdit.defensiveEditAllowed, true);
  assert.equal(canEdit.itemName, 'cobblestone');
  const corner = { ...ctx, threats: [skeleton, zombie], episodeStore: createCombatEpisodeStore() };
  const carve = evaluateDefenseIntent(corner);
  assert.equal(carve.action, 'engage');
  assert.equal(carve.targetId, zombie.id);
  assert.equal(carve.decision.cornerCounter, true);
  assert.equal(carve.decision.sprintReset, true);
  const freed = evaluateDefenseIntent({ ...corner, now: 1050, defensiveEditAllowance: 2,
    stepEvaluator: ({ from, to }) => from === to || to.z > from.z ? { pos: to } : null });
  assert.equal(freed.action, 'retreat');
  assert.ok(freed.retreatTo.z > pos.z + 2);
  assert.notEqual(freed.defensiveEditAllowed, true);
});

test('Ten stagnant ticks switch fighting and rotate an already-recovering escape', () => {
  const kit = buildFullCombatKit({ items: [{ name: 'diamond_sword', slot: 36 }] });
  const pos = point(.5, 64, .5);
  const zombie = { id: 9, name: 'zombie', position: point(.5, 64, -4.5) };
  for (const recovering of [false, true]) {
    const episodeStore = createCombatEpisodeStore();
    const plan = now => evaluateDefenseIntent({
      kit, pos, threats: [zombie], hp: recovering ? 7 : 20, recovering, episodeStore, now,
      stepEvaluator: ({ to }) => ({ pos: to }),
    });
    const before = plan(1000);
    plan(1450);
    assert.equal(episodeStore.failedTactics.size, 0);
    const changed = plan(1500);
    assert.equal(episodeStore.failedTactics.has(before.decision.disposition), true);
    if (!recovering) {
      assert.equal(before.disposition, 'fight');
      assert.equal(changed.disposition, 'break_contact');
    } else {
      assert.equal(changed.disposition, 'break_contact');
      assert.notDeepEqual(changed.decision.step.pos, before.decision.step.pos);
    }
  }
});

test('Warm shield and authoritative delayed hits survive a reflex lease handoff without double-credit', async t => {
  await t.test('shield and fuse', async t => {
    const { bot, driver, ctx, stack } = await connectedCombat(t, 'iron_sword');
    const timing = mockCombatTicks(bot);
    const session = driver.session;
    const shield = bot.inventory.slots[45] = { name: 'shield', count: 1, slot: 45 };
    bot._client.emit('set_slot', { windowId: 0, slot: shield.slot, item: stack('shield', 1) });
    bot.entities[10] = { ...bot.entities[10], name: 'creeper', metadata: { 16: 1, 17: true } };
    let raises = 0, releases = 0;
    bot.activateItem = () => { raises++; };
    bot.deactivateItem = () => { releases++; };
    const run = () => driver.operation(ctx, op => new encounterMod.CombatEncounter({
      driver, op: { ...op, isReflex: true }, ...timing,
      opts: { entityId: 10, timeoutMs: 300, stepEvaluator: ({ from, to }) => from === to ? { pos: to } : null },
    }).run());
    await run();
    const { _combatEpisodeStore: episode } = session;
    const started = episode.shieldRaisedAt;
    assert.equal(session.shieldRaised, true);
    assert.ok(episode.shieldWarmUntil <= timing.clock());
    const before = episode.fuseTracker.observe(bot.entities[10], timing.clock()).ticks;
    await run();
    assert.equal(session._combatEpisodeStore, episode);
    assert.equal(episode.shieldRaisedAt, started);
    assert.equal(raises, 1);
    assert.equal(releases, 0);
    assert.ok(episode.fuseTracker.observe(bot.entities[10], timing.clock()).ticks > before);
  });
  await t.test('late melee receipt', async t => {
    const { bot, driver, ctx, target } = await connectedCombat(t, 'diamond_sword');
    const timing = mockCombatTicks(bot);
    const sendDamage = id => bot._client.emit('damage_event', {
      entityId: id, sourceTypeId: [...driver.session.damageKinds].find(([, type]) => type === 'player_attack')[0],
      sourceCauseId: bot.entity.id + 1, sourceDirectId: bot.entity.id + 1,
    });
    const run = timeoutMs => runTestEncounter(driver, ctx, { entityId: target.id, maxHits: 1, timeoutMs }, timing);
    bot.attack = () => {};
    const first = await run(50);
    assert.deepEqual([first.hits, first.confirmedHits], [1, 0]);
    const session = driver.session;
    assert.equal(session.combat, null);
    const evidence = combatEpisodeEvidence(session._combatEpisodeStore, {
      driver, session, bot, epoch: driver.epoch, generation: driver.stopGeneration, clock: timing.clock,
    }).forTarget(target);
    sendDamage(target.id + 111);
    assert.equal(evidence.summary().confirmedHits, 0);
    sendDamage(target.id);
    assert.equal(evidence.summary().confirmedHits, 1);
    bot.attack = () => sendDamage(target.id);
    const second = await run(2500);
    assert.deepEqual([second.hits, second.confirmedHits], [1, 1]);
    assert.equal(evidence.summary().confirmedHits, 2);
  });
});

test('Bow release records ammo only when dispatched and settles on a server debit', async t => {
  for (const outcome of ['confirmed', 'pending', 'declined']) await t.test(outcome, async t => {
    const { bot, driver, ctx, target, stack } = await connectedCombat(t, 'bow');
    Object.assign(target, { name: 'skeleton', pos: point(.5, 64, -9), position: point(.5, 64, -9) });
    bot.inventory.slots[11] = { name: 'spectral_arrow', count: 4, slot: 11 };
    const mutationRecord = createMutationRecord();
    let released = false, receipts = 0;
    bot.activateItem = () => assert.equal(mutationRecord.isDry(), true, 'drawing does not spend ammo');
    bot.deactivateItem = () => {
      assert.equal(mutationRecord.hasPendingMutation(), true, 'debit is pending before release');
      if (outcome === 'declined') return false;
      released = true;
      bot.inventory.slots[11] = { name: 'spectral_arrow', count: 3, slot: 11 }; // client prediction
    };
    const timing = mockCombatTicks(bot, () => {
      if (!released || receipts) return;
      assert.equal(mutationRecord.hasPendingMutation(), true);
      bot._client.emit('set_slot', { windowId: 0, slot: 12, item: stack('stick', 1) });
      assert.equal(mutationRecord.hasPendingMutation(), true);
      if (outcome === 'confirmed') bot._client.emit('set_slot', { windowId: 0, slot: 11, item: stack('spectral_arrow', 3) });
      receipts++;
    });
    const result = await runTestEncounter(driver, { ...ctx, mutationRecord }, { entityId: target.id, mode: 'ranged', maxHits: 1 }, timing);
    const { pendingCount, confirmedCount, rejectedCount } = mutationRecord.summary();
    assert.deepEqual([pendingCount, confirmedCount, rejectedCount],
      [Number(outcome === 'pending'), Number(outcome === 'confirmed'), Number(outcome === 'declined')], JSON.stringify(result));
    assert.equal(result.shotsFired, outcome === 'declined' ? 0 : 1);
  });
});

test('An empty crossbow can debit ammo even if the subsequent fire input is declined', async t => {
  const { bot, driver, ctx, target, stack } = await connectedCombat(t, 'crossbow');
  Object.assign(target, { name: 'skeleton', pos: point(.5, 64, -9), position: point(.5, 64, -9) });
  bot.inventory.slots[11] = { name: 'spectral_arrow', count: 4, slot: 11 };
  const mutationRecord = createMutationRecord();
  let uses = 0;
  bot.activateItem = () => ++uses === 2 ? false : undefined;
  bot.deactivateItem = () => {
    assert.equal(mutationRecord.hasPendingMutation(), true);
    bot._client.emit('set_slot', { windowId: 0, slot: 11, item: stack('spectral_arrow', 3) });
  };
  const result = await runTestEncounter(driver, { ...ctx, mutationRecord }, { entityId: target.id, mode: 'ranged', maxHits: 1 }, mockCombatTicks(bot));
  assert.deepEqual([result.shotsFired, result.reason, uses], [0, 'send_declined', 2]);
  assert.equal(mutationRecord.summary().confirmedCount, 1);
  assert.equal(mutationRecord.hasPendingMutation(), false);
});

test('A player moving into the final melee sweep or bow arc receives no attack', async t => {
  await t.test('melee after aim', async t => {
    const { bot, driver, ctx, target } = await connectedCombat(t, 'diamond_sword');
    const player = bot.entities[52] = { id: 52, type: 'player', username: 'Alex', position: point(5, 64, 5), width: .6, height: 1.8 };
    const aim = driver.aimOnWire.bind(driver);
    driver.aimOnWire = async (...args) => {
      await aim(...args);
      player.position = target.position.offset(0, 0, .35);
    };
    bot.attack = () => assert.fail('no melee packet may leave while the player is in the sweep');
    const result = await runTestEncounter(driver, ctx, { entityId: target.id, maxHits: 1 }, mockCombatTicks(bot));
    assert.equal(result.hits, 0);
    assert.match(result.reason, /player.*sweep/i);
  });
  await t.test('during a drawn bow', async t => {
    const { bot, driver, ctx, wire, target } = await connectedCombat(t, 'bow');
    bot.inventory.slots[11] = { name: 'spectral_arrow', count: 4, slot: 11 };
    Object.assign(target, { name: 'skeleton', position: point(.5, 64, -9) });
    const player = bot.entities[52] = { id: 52, type: 'player', username: 'Alex',
      position: point(3.5, 64, -4), width: .6, height: 1.8 };
    let draws = 0, releases = 0, ticks = 0;
    bot.activateItem = () => { draws++; };
    bot.deactivateItem = () => { releases++; };
    const timing = mockCombatTicks(bot, () => {
      if (++ticks === 5) {
        player.position = point(.5, 64, .2);
        player.velocity = point(-.03, 0, 0);
      }
    });
    const mutationRecord = createMutationRecord();
    const outcome = await runTestEncounter(driver, { ...ctx, mutationRecord }, { entityId: 10, mode: 'ranged', maxHits: 1 }, timing).catch(err => err);
    assert.equal(mutationRecord.isDry(), true);
    assert.match(outcome?.message ?? JSON.stringify({ outcome, draws, releases, ticks }), /Player in bow line/);
    assert.equal(draws, 1);
    assert.equal(releases, 0);
    assert.ok(wire.some(p => p.type === 'held_item_slot'), 'bow cancels by slot switch, not release');
  });
});

