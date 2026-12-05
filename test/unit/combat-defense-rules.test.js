import test from 'node:test';
import assert from 'node:assert/strict';
import { Vec3 } from 'vec3';
import minecraftData from 'minecraft-data';

import { CONNECTION_STATES as C, EFFECT_CERTAINTY as FX, ERROR_CODES as E } from '../../dist/contracts/index.js';
import {
  assertLegalCombatTarget,
  isDeflectableProjectile,
  isProtectedFriendlyEntity,
  isTamedEntity,
  OwnerRegistry,
} from '../../dist/policy/index.js';
import { DaemonCore } from '../../dist/daemon/daemon-core.js';
import { BodyPort } from '../../dist/body/body-port-base.js';
import { AUTONOMY_TIERS as T, AutonomyStack } from '../../dist/body/autonomy-stack.js';
import { shouldAllowReflexEat } from '../../dist/body/autonomy/maintenance-policy.js';
import { FallWaterReflex } from '../../dist/body/reflex/fall-water.js';
import { Locomotion, TerrainView } from '../../dist/body/navigation/index.js';
import {
  buildThreatSample,
  readEntityStatusEffects,
  sampleHazardClouds,
  sampleHostileProjectiles,
} from '../../dist/body/world-query/threat-sample.js';
import { chooseFood } from '../../dist/body/policies.js';
import { checkMeleeSweep, chooseMeleeWeapon } from '../../dist/body/combat/melee.js';
import * as targeting from '../../dist/body/combat/targeting.js';
import {
  chooseBetterArmor,
  decideCombat,
  evaluateCombatEatPreemption,
  hasBindingCurse,
  scoreArmorItem,
} from '../../dist/body/combat/defense-planner.js';
import { buildFullCombatKit, evaluateDefenseIntent } from '../../dist/body/combat/defense-adapter.js';
import { collectOtherPlayers } from '../../dist/body/combat/projectile-763.js';
import { findBestRangedWeapon, selectCombatMode } from '../../dist/body/combat/encounter.js';
import { PLAYBOOK_MODULES, createHelpers } from '../../dist/runner/playbooks/index.js';

const mcData = minecraftData('1.20.1');
const pt = (x, y = 64, z = 0) => ({ x, y, z });
const v3 = (x, y, z) => new Vec3(x, y, z);

test('Ghast 60m fireball deflection, 5-tick shield warmup, piercing crossbow, and 5s shield cooldown (B-1, #2, #9, #51, #52)', () => {
  // B-1 / #9: Ghast at 55m & fireball incoming from 45m -> sampled, deflectable, and deflectable at close range
  assert.equal(isDeflectableProjectile({ name: 'fireball' }), true);
  assert.equal(isDeflectableProjectile({ name: 'shulker_bullet' }), true);
  assert.equal(isDeflectableProjectile({ name: 'arrow' }), false);
  assert.doesNotThrow(() => assertLegalCombatTarget({ id: 90, name: 'fireball' }));
  assert.doesNotThrow(() => assertLegalCombatTarget({ id: 91, name: 'shulker_bullet' }));
  assert.doesNotThrow(() => assertLegalCombatTarget({ id: 92, name: 'end_crystal' }, { mode: 'ranged' }));
  assert.throws(() => assertLegalCombatTarget({ id: 92, name: 'end_crystal' }, { mode: 'melee' }), { code: E.POLICY_DENIED });

  const farFb = { id: 201, name: 'fireball', type: 'projectile', position: pt(45, 65, 0), velocity: pt(-1.2, 0, 0), shooterId: 300 };
  const closeFb = { id: 202, name: 'fireball', type: 'projectile', position: pt(3.2, 65, 0), velocity: pt(-0.8, 0, 0), shooterId: 300 };
  const piercingArrow = { id: 203, name: 'arrow', type: 'projectile', position: pt(10, 65, 0), velocity: pt(-1.2, 0, 0), metadata: { 10: 2 } };
  const sampled = sampleHostileProjectiles([farFb, closeFb, piercingArrow], pt(0, 64, 0));
  assert.equal(sampled.length, 3);
  assert.equal(sampled.find((p) => p.id === 203).blockable, false);

  // Close incoming fireball -> urgent deflect plan
  const snapClose = buildThreatSample({
    pos: pt(0, 64, 0),
    hp: 20,
    shield: { equipped: true, raised: false },
    projectiles: [{ id: 202, name: 'fireball', pos: pt(3.2, 65, 0), velocity: pt(-0.8, 0, 0), blockable: true }],
    threats: [{ id: 300, name: 'ghast', pos: pt(55, 76, 0), hasLineOfSight: true }],
    sampleAt: 1000,
  });
  const deflectPlan = evaluateDefenseIntent({
    threatSample: snapClose,
    kit: buildFullCombatKit({ equipment: { offhand: 'shield', hand: 'iron_sword' } }),
    stepEvaluator: ({ to }) => ({ pos: to }),
  });
  assert.equal(deflectPlan.action, 'deflect');
  assert.equal(deflectPlan.entityId, 202);

  // #51: Unraised shield cannot block an arrow arriving in 150ms (< 250ms warmup), but CAN block at 400ms
  const fastArrowSnap = buildThreatSample({
    pos: pt(0, 64, 0),
    hp: 20,
    shield: { equipped: true, raised: false },
    projectiles: [{ id: 204, name: 'arrow', pos: pt(3, 65, 0), velocity: pt(-1, 0, 0), blockable: true }],
    sampleAt: 1000,
  });
  const fastPlan = evaluateDefenseIntent({
    threatSample: fastArrowSnap,
    kit: buildFullCombatKit({ equipment: { offhand: 'shield' } }),
    stepEvaluator: ({ to }) => ({ pos: to }),
  });
  assert.notEqual(fastPlan.action, 'shield_block');

  const warmArrowSnap = buildThreatSample({
    pos: pt(0, 64, 0),
    hp: 6,
    shield: { equipped: true, raised: false },
    projectiles: [{ id: 205, name: 'arrow', pos: pt(6, 65, 0), velocity: pt(-1, 0, 0), blockable: true }],
    sampleAt: 1000,
  });
  const warmPlan = evaluateDefenseIntent({
    threatSample: warmArrowSnap,
    kit: buildFullCombatKit({ equipment: { offhand: 'shield' } }),
    stepEvaluator: ({ to }) => ({ pos: to }),
  });
  assert.equal(warmPlan.action, 'shield_block');

  // #2: Shield broken cooldown (>0ms) prevents shield_block
  const cdPlan = evaluateDefenseIntent({
    threatSample: warmArrowSnap,
    kit: buildFullCombatKit({ equipment: { offhand: 'shield' }, shieldCooldownMs: 4200 }),
    shieldCooldownMs: 4200,
    stepEvaluator: ({ to }) => ({ pos: to }),
  });
  assert.notEqual(cdPlan.action, 'shield_block');
});

test('Nether gold armor preservation, binding_curse, enchant weights, enderman melee-only (#1, #10, #55, #70)', () => {
  const protIron = { slot: 9, name: 'iron_chestplate', count: 1, enchants: [{ name: 'protection', lvl: 4 }] };
  const plainDiamond = { slot: 10, name: 'diamond_chestplate', count: 1 };
  const cursedDiamond = { slot: 11, name: 'diamond_chestplate', count: 1, enchants: [{ name: 'binding_curse', lvl: 1 }] };
  assert.ok(scoreArmorItem(protIron) > scoreArmorItem(plainDiamond));
  assert.equal(hasBindingCurse(cursedDiamond), true);
  assert.equal(chooseBetterArmor([cursedDiamond], {}), null);
  assert.equal(chooseBetterArmor([plainDiamond], { torso: { name: 'leather_chestplate', enchants: [{ name: 'binding_curse', lvl: 1 }] } }), null);

  // #1: Preserve last gold armor in the_nether
  assert.equal(
    chooseBetterArmor([{ slot: 9, name: 'diamond_helmet', count: 1 }], { head: { name: 'golden_helmet' } }, { dimension: 'the_nether' }),
    null,
  );
  assert.equal(
    chooseBetterArmor(
      [{ slot: 9, name: 'diamond_helmet', count: 1 }],
      { head: { name: 'golden_helmet' }, feet: { name: 'golden_boots' } },
      { dimension: 'the_nether' },
    )?.name,
    'diamond_helmet',
  );

  // #70: Smite beats plain diamond vs undead; Power bow beats plain crossbow
  const smiteIron = { slot: 36, name: 'iron_sword', count: 1, enchants: [{ name: 'smite', lvl: 5 }] };
  const dSword = { slot: 37, name: 'diamond_sword', count: 1 };
  assert.equal(chooseMeleeWeapon([dSword, smiteIron], { targetName: 'zombie' }).name, 'iron_sword');

  const powerBow = { slot: 36, name: 'bow', count: 1, enchants: [{ name: 'power', lvl: 5 }] };
  const plainBow = { slot: 37, name: 'bow', count: 1 };
  const bestRanged = findBestRangedWeapon(
    [plainBow, powerBow],
    { bot: { inventory: { slots: [{ slot: 9, name: 'arrow', count: 16 }] } } },
  );
  assert.equal(bestRanged?.item?.slot, 36);

  // #10: Enderman forces melee in auto mode
  assert.equal(
    selectCombatMode({ mode: 'auto', target: { name: 'enderman' }, dist: 10, hasLos: true, hasRangedWeapon: true, hasAmmo: true }).mode,
    'melee',
  );
});

test('DoT eat non-preemption, full-food golden apple, totem swap, warden sonic boom, hazard cloud, effects, and fall-water retry (#3, #6, #53, #59, #60, #62, #63, #64)', () => {
  // #3: Passive DoT (fire/poison/wither) does not preempt combat eating
  const eatCheck = evaluateCombatEatPreemption({
    activeEat: { startedAt: 1000, until: 3100 },
    snapshot: {
      hp: 14,
      damageWindow: {
        lastDamageAt: 1500,
        lastNonDrowningDamageAt: 1500,
        events: [{ at: 1500, amount: 1, cause: 'fire' }],
      },
    },
    impacts: [],
    now: 1600,
  });
  assert.equal(eatCheck.preempt, false);

  // #53: Full food low HP allows reflex eat when golden_apple is present
  assert.equal(
    shouldAllowReflexEat({ food: 20, health: 8, urgentMaintenanceReady: true, idleCheckpoint: true, hasAlwaysEdibleFood: true }).canEat,
    true,
  );
  assert.equal(
    shouldAllowReflexEat({ food: 20, health: 8, urgentMaintenanceReady: true, idleCheckpoint: true, hasAlwaysEdibleFood: false }).canEat,
    false,
  );
  assert.equal(
    chooseFood(
      [{ slot: 36, name: 'cooked_beef', count: 4 }, { slot: 37, name: 'golden_apple', count: 1 }],
      mcData.foodsByName,
      { safeOnly: true, preferHealing: true },
    )?.name,
    'golden_apple',
  );

  // #62: Totem of undying emergency swap when lethal damage imminent
  const totemPlan = evaluateDefenseIntent({
    threatSample: buildThreatSample({
      pos: pt(0, 64, 0),
      hp: 5,
      threats: [{ id: 1, name: 'vindicator', pos: pt(2.5, 64, 0), hasLineOfSight: true }],
      sampleAt: 1000,
    }),
    kit: buildFullCombatKit({
      items: [{ slot: 12, name: 'totem_of_undying', count: 1 }],
      equipment: { hand: 'iron_sword' },
    }),
    stepEvaluator: ({ to }) => ({ pos: to }),
  });
  assert.equal(totemPlan.action, 'equip_totem');
  assert.equal(totemPlan.slot, 12);

  // #59 & #60: Warden sonic boom behind wall + dragon breath area_effect_cloud
  const clouds = sampleHazardClouds([{ id: 801, name: 'area_effect_cloud', position: pt(0.5, 64, 0.5), metadata: { 8: 3 } }], pt(0, 64, 0));
  assert.equal(clouds.length, 1);
  const bossSnap = targeting.buildCombatSnapshot({
    pos: pt(0, 64, 0),
    hp: 20,
    threats: [{ id: 901, name: 'warden', pos: pt(10, 64, 0), hasLineOfSight: false }],
    clouds,
    now: 1000,
  });
  const impacts = targeting.imminentImpacts(bossSnap);
  assert.ok(impacts.some((i) => i.kind === 'sonic_boom'));
  assert.ok(impacts.some((i) => i.kind === 'hazard_cloud'));

  // #63 & #64: Status effects parsed; water_breathing ignores drowning, fire_resistance ignores fire, blindness blocks sprint
  const fx = readEntityStatusEffects({
    12: { id: 12, amplifier: 0, duration: 600 },
    13: { id: 13, amplifier: 0, duration: 600 },
    15: { id: 15, amplifier: 0, duration: 200 },
  });
  assert.ok(fx.fire_resistance && fx.water_breathing && fx.blindness);
  const fireWorld = {
    blockAt: (p) => (p.y === 64 ? { name: 'fire', shapes: [] } : p.y <= 63 ? { name: 'stone', shapes: [[0, 0, 0, 1, 1, 1]] } : { name: 'air', shapes: [] }),
  };
  const motion = new Locomotion({
    t: new TerrainView(fireWorld),
    bot: {
      food: 20,
      oxygenLevel: 1,
      entity: { position: v3(0.5, 64, 0.5), eyeHeight: 1.62, effects: { 12: { id: 12, duration: 600 }, 13: { id: 13, duration: 600 }, 15: { id: 15, duration: 200 } } },
    },
    spec: { allowSprint: true },
  });
  assert.equal(motion.hazard(), null);
  assert.equal(motion.canSprint(), false);

  // #6: FallWaterReflex keeps armed and retries when allowed is temporarily false during preempt
  const fw = new FallWaterReflex();
  const io = {
    blockAt: (p) => ((p.x === 0 && p.z === 0 && p.y === 79) ||
      (p.y === 64 && Math.abs(p.x) + Math.abs(p.z) === 1) ||
      p.y <= 63
      ? { name: 'stone', shapes: [[0, 0, 0, 1, 1, 1]], properties: {} }
      : { name: 'air', shapes: [], properties: {} }),
    canWrite: () => true,
    prepare: () => 'sent',
    use: () => 'sent',
  };
  const base = { now: 0, epoch: 1, dimension: 'overworld', ultrawarm: false, position: v3(0.5, 80, 0.5), velocity: v3(0, -0.078, 0), onGround: true, health: 20, enabled: true, allowed: true, owner: {}, heldSlot: 36, heldName: 'water_bucket', timing: { epoch: 1, sampleAt: 0, server_tps: 20, clientTickP95Ms: 50, ping_ms: 0, phaseMs: 50, jitterMs: 0 } };
  fw.tick(base, io);
  const blockedTick = fw.tick({ ...base, now: 100, position: v3(0.5, 70, 0.5), velocity: v3(0, -0.7, 0), onGround: false, allowed: false, timing: { ...base.timing, sampleAt: 100 } }, io);
  assert.equal(blockedTick.armed, true);
  assert.notEqual(fw.phase, 'done');
  const nextTick = fw.tick({ ...base, now: 150, position: v3(0.5, 65.8, 0.5), velocity: v3(0, -0.7, 0), onGround: false, allowed: true, timing: { ...base.timing, sampleAt: 150 } }, io);
  assert.equal(nextTick.action, 'pour');
});

test('Tamed pets friendly-fire, multi-cell lava BFS exit, DaemonCore rangedOrigins passthrough, and sustain nether/armor rules (#1, #4, #5, #53, #54, #55)', async () => {
  // #54: Tamed wolf metadata[17] bit 0x04 / ownerUUID in metadata[18]
  const tamedWolf = { id: 50, name: 'wolf', position: pt(2.2, 64, 0.4), metadata: { 17: 0x04, 18: 'uuid-owner' } };
  assert.equal(isTamedEntity(tamedWolf), true);
  assert.equal(isProtectedFriendlyEntity(tamedWolf), true);
  assert.equal(
    checkMeleeSweep({
      attackerId: 1,
      attackerPos: pt(0, 64, 0),
      target: { id: 10, name: 'zombie', pos: pt(2.2, 64, 0), width: 0.6, height: 1.8 },
      entities: [tamedWolf],
    }).reason,
    'protected_bystander_in_sweep',
  );
  const guarded = collectOtherPlayers({ 1: { id: 1, type: 'player' }, 50: tamedWolf }, { id: 1 }, { includeFriendly: true });
  assert.equal(guarded.length, 1);

  // #5: Multi-cell (3-wide) lava pool BFS finds shore direction
  const lavaWorld = {
    blockAt: (p) => {
      if (p.y <= 63) return { name: 'stone', shapes: [[0, 0, 0, 1, 1, 1]] };
      if (p.y === 64 && p.x >= -3 && p.x <= 2 && Math.abs(p.z) <= 3) return { name: 'lava', shapes: [] };
      return { name: 'air', shapes: [] };
    },
  };
  const lavaMotion = new Locomotion({
    t: new TerrainView(lavaWorld),
    bot: { entity: { position: v3(0.5, 64, 0.5), eyeHeight: 1.62, isInLava: true }, entities: {} },
  });
  const exit = lavaMotion.findHazardExit('lava');
  assert.ok(exit && exit.pos.x === 1 && exit.pos.z === 0);

  // #4: Real-wrapper DaemonCore.runReflex forwards rangedOrigins and preferCover to body.execute ctx
  const receivedCtx = [];
  const body = Object.assign(new BodyPort(), {
    epoch: 1,
    async connect() { this.state = C.READY; },
    async disconnect() {},
    async stopControls() { return true; },
    async resampleReflex(intent) { return intent; },
    async execute(_id, _args, ctx) {
      receivedCtx.push({ rangedOrigins: ctx.rangedOrigins, preferCover: ctx.preferCover });
      return { status: 'ok', effects: FX.CONFIRMED };
    },
  });
  const core = new DaemonCore({
    body,
    owners: new OwnerRegistry({ owners: ['Alex'] }),
    runner: { run: async () => ({ ok: true }) },
    tracePath: null,
    metricsPath: null,
    memoryDir: null,
    ambientChat: false,
  });
  core.state = C.READY;
  core.epoch = 1;
  await core.runReflex({
    kind: 'autonomy_proposal',
    epoch: 1,
    stopGeneration: 0,
    sampleAt: 1000,
    tier: T.THREAT_RESPONSE,
    id: 'mc.move',
    args: { awayFrom: pt(10, 64, 0), distance: 8, route: 'safe' },
    rangedOrigins: [pt(10, 64, 0)],
    preferCover: true,
  });
  core.close();
  assert.equal(receivedCtx.length, 1);
  assert.equal(receivedCtx[0].preferCover, true);
  assert.equal(receivedCtx[0].rangedOrigins?.length, 1);

  // #1: sustain(nether_prep) equips gold armor from bag immediately even when other items are missing
  let equippedGold = false;
  const mockMc = {
    observe: async ({ what }) => (what === 'window'
      ? {
        armorSlots: [],
        playerSlots: [{ slot: 9, name: 'golden_boots', count: 1, maxDurability: 91, durabilityUsed: 0 }],
      }
      : {
        pos: pt(0, 64, 0),
        dimension: 'overworld',
        health: 20,
        food: 20,
        equipment: {},
        inventory: { golden_boots: 1 },
      }),
    equip: async ({ item, destination }) => {
      if (item === 'golden_boots' && destination === 'feet') equippedGold = true;
      return { status: 'ok', effects: FX.CONFIRMED, equipped: true };
    },
    find: async () => [],
    say: async () => ({ status: 'ok' }),
  };
  const sustainRes = await PLAYBOOK_MODULES.sustain.run(
    { needs: ['nether_prep'] },
    {
      mc: mockMc,
      helpers: createHelpers(mockMc),
      budget: { remainingWrite: () => 200, remainingRead: () => 500, remainingWallMs: () => 60_000, nearLimit: () => false },
    },
  );
  assert.equal(equippedGold, true);
  assert.equal(sustainRes.nether.goldArmor, 'golden_boots');
  assert.ok(sustainRes.nether.missing.includes('flint_and_steel'));
});
