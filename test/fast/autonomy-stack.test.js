import test from 'node:test';
import assert from 'node:assert/strict';
import { ReflexScheduler } from '../../dist/body/reflex-scheduler.js';
import {
  AUTONOMY_TIERS,
  FATAL_HAZARDS,
  StopLatch,
  AutonomyStack,
} from '../../dist/body/autonomy-stack.js';
import { BodyPort } from '../../dist/body/body-port-base.js';
import { FakeBodyAdapter } from '../../dist/body/testing/fake-body-adapter.js';
import { ActionArbiter } from '../../dist/daemon/action-arbiter.js';
import { isOwnerStopPhrase } from '../../dist/policy/index.js';
import { buildThreatSample, DamageWindowTracker } from '../../dist/body/world-query/threat-sample.js';
import { buildFullCombatKit, evaluateDefenseIntent } from '../../dist/body/combat/defense-adapter.js';
import { TerrainView, Locomotion } from '../../dist/body/navigation/index.js';
import { EventEmitter } from 'node:events';

test('idle gaze loses to higher priority, a cognitive owner and the stop latch',()=>{
  const stopLatch=new StopLatch(), stack=new AutonomyStack({epoch:1,stopLatch});
  stack.registerRule({id:'gaze',tier:AUTONOMY_TIERS.IDLE_AUTONOMY,evaluate:()=>({id:'mc.look',args:{entityId:1},silent:true})});
  stack.registerRule({id:'eat',tier:AUTONOMY_TIERS.BODY_MAINTENANCE,evaluate:o=>o.hungry && {id:'mc.use',args:{via:'held',gesture:'hold',holdMs:1800,held:'bread'}}});
  const sample={epoch:1,sampleAt:100,stopGeneration:0};
  assert.equal(stack.evaluate(sample).proposal.id,'mc.look');
  assert.equal(stack.evaluate({...sample,obs:{hungry:true}}).proposal.id,'mc.use');
  assert.equal(stack.evaluate({...sample,currentOwnerTier:AUTONOMY_TIERS.COGNITIVE_TASK}).accepted,false);
  stopLatch.stop(100);
  assert.equal(stack.evaluate({...sample,stopGeneration:1}).accepted,false);
});

function createConfiguredStack({ halted = false } = {}) {
  const latch = new StopLatch({ halted });
  const stack = new AutonomyStack({ stopLatch: latch, epoch: 1 });

  stack.registerRule({
    id: 'idle_wander',
    tier: AUTONOMY_TIERS.IDLE_AUTONOMY,
    evaluate: (obs) => (obs.idle ? { action: 'wander' } : null),
  });
  stack.registerRule({
    id: 'cognitive_build',
    tier: AUTONOMY_TIERS.COGNITIVE_TASK,
    evaluate: (obs) => (obs.task ? { action: obs.task } : null),
  });
  stack.registerRule({
    id: 'auto_eat',
    tier: AUTONOMY_TIERS.BODY_MAINTENANCE,
    evaluate: (obs) => (obs.hungry ? { action: 'eat' } : null),
  });
  stack.registerRule({
    id: 'combat_defend',
    tier: AUTONOMY_TIERS.COMBAT_DEFENSE,
    evaluate: (obs) => (obs.hostile ? { action: 'defend' } : null),
  });
  stack.registerRule({
    id: 'threat_creeper',
    tier: AUTONOMY_TIERS.THREAT_RESPONSE,
    evaluate: (obs) => (obs.creeper ? { action: 'retreat_creeper' } : null),
  });
  stack.registerRule({
    id: 'vital_escape',
    tier: AUTONOMY_TIERS.VITAL_ESCAPE,
    evaluate: (obs) =>
      obs.vital
        ? {
            action: 'escape',
            hazard: obs.vital.hazard,
            safeOnly: obs.vital.safeOnly,
          }
        : null,
  });

  return { latch, stack };
}

test('6-tier priority ordering and preemption semantics', () => {
  assert.deepEqual(AUTONOMY_TIERS, {
    VITAL_ESCAPE: 10,
    THREAT_RESPONSE: 20,
    COMBAT_DEFENSE: 30,
    BODY_MAINTENANCE: 40,
    COGNITIVE_TASK: 50,
    IDLE_AUTONOMY: 60,
  });
  assert.deepEqual([...FATAL_HAZARDS].sort(), ['drowning', 'fire', 'lava', 'suffocation']);

  const { stack } = createConfiguredStack();

  // Lowest numeric tier wins
  const res = stack.evaluate({
    epoch: 1,
    stopGeneration: 0,
    sampleAt: 100,
    obs: { idle: true, task: 'mine', hungry: true, hostile: true, creeper: true },
  });
  assert.equal(res.accepted, true);
  assert.equal(res.proposal.kind, 'autonomy_proposal');
  assert.equal(res.proposal.tier, AUTONOMY_TIERS.THREAT_RESPONSE);
  assert.equal(res.proposal.action, 'retreat_creeper');

  // Preempts lower-priority active slot (e.g. COGNITIVE_TASK 50 preempted by COMBAT_DEFENSE 30)
  const preemptOk = stack.evaluate({
    epoch: 1,
    stopGeneration: 0,
    sampleAt: 101,
    activeSlotTier: AUTONOMY_TIERS.COGNITIVE_TASK,
    obs: { hostile: true },
  });
  assert.equal(preemptOk.accepted, true);
  assert.equal(preemptOk.preempts, true);
  assert.equal(preemptOk.preemptedTier, AUTONOMY_TIERS.COGNITIVE_TASK);

  // Equal or lower priority cannot preempt current owner
  const equalBlocked = stack.evaluate({
    epoch: 1,
    stopGeneration: 0,
    sampleAt: 102,
    activeSlotTier: AUTONOMY_TIERS.COMBAT_DEFENSE,
    obs: { hostile: true, idle: true },
  });
  assert.equal(equalBlocked.accepted, false);
  assert.equal(equalBlocked.reason, 'insufficient_priority');

  // Non-preemptible atomic critical flag blocks preemption even by higher priority
  const atomicBlocked = stack.evaluate({
    epoch: 1,
    stopGeneration: 0,
    sampleAt: 103,
    activeSlotTier: AUTONOMY_TIERS.COGNITIVE_TASK,
    activeSlotNonPreemptible: true,
    obs: { vital: { hazard: 'lava', safeOnly: true } },
  });
  assert.equal(atomicBlocked.accepted, false);
  assert.equal(atomicBlocked.reason, 'slot_non_preemptible');
});

test('missing stopGeneration, stale epoch, pre-stop sampleAt, and unsafe/non-fatal halted proposals are rejected', () => {
  const { latch, stack } = createConfiguredStack();

  // Missing/undefined stopGeneration MUST be rejected
  assert.deepEqual(
    stack.evaluate({ epoch: 1, sampleAt: 100, obs: { idle: true } }),
    { accepted: false, proposal: null, reason: 'missing_stop_generation' }
  );

  // Wrong epoch rejected
  assert.deepEqual(
    stack.evaluate({ epoch: 2, stopGeneration: 0, sampleAt: 100, obs: { idle: true } }),
    { accepted: false, proposal: null, reason: 'epoch_stale' }
  );

  // Stop at t=1000 -> stopGeneration becomes 1
  const gen = latch.stop(1000);
  assert.equal(gen, 1);
  assert.equal(latch.halted, true);
  assert.equal(latch.haltedAt, 1000);

  // Stale stopGeneration rejected
  assert.equal(
    stack.evaluate({ epoch: 1, stopGeneration: 0, sampleAt: 1001, obs: { vital: { hazard: 'lava', safeOnly: true } } }).reason,
    'stale_stop_generation'
  );

  // Pre-stop sample (sampleAt < haltedAt) delivered late MUST be rejected even with current stopGeneration
  assert.equal(
    stack.evaluate({ epoch: 1, stopGeneration: 1, sampleAt: 999, obs: { vital: { hazard: 'lava', safeOnly: true } } }).reason,
    'pre_stop_sample'
  );

  // Missing hazard on vital escape while halted MUST be rejected
  const missingHazard = stack.evaluate({
    epoch: 1,
    stopGeneration: 1,
    sampleAt: 1050,
    obs: { vital: { safeOnly: true } },
  });
  assert.equal(missingHazard.accepted, false);

  // Non-fatal hazard while halted MUST be rejected
  const nonFatalHazard = stack.evaluate({
    epoch: 1,
    stopGeneration: 1,
    sampleAt: 1050,
    obs: { vital: { hazard: 'creeper', safeOnly: true } },
  });
  assert.equal(nonFatalHazard.accepted, false);

  // Fatal hazard WITHOUT safeOnly: true MUST be rejected while halted
  const unsafeFatal = stack.evaluate({
    epoch: 1,
    stopGeneration: 1,
    sampleAt: 1050,
    obs: { vital: { hazard: 'lava', safeOnly: false } },
  });
  assert.equal(unsafeFatal.accepted, false);

  // Fatal hazard WITH safeOnly: true at VITAL_ESCAPE passes while halted
  for (const hazard of ['lava', 'fire', 'suffocation', 'drowning']) {
    const allowed = stack.evaluate({
      epoch: 1,
      stopGeneration: 1,
      sampleAt: 1050,
      obs: { vital: { hazard, safeOnly: true }, idle: true, creeper: true },
    });
    assert.equal(allowed.accepted, true);
    assert.equal(allowed.proposal.tier, AUTONOMY_TIERS.VITAL_ESCAPE);
    assert.equal(allowed.proposal.hazard, hazard);
    assert.equal(allowed.proposal.safeOnly, true);
  }
});

test('StopLatch survives death/respawn/dimension/epoch without unlocking idle, while allowCognitiveTask permits explicit tasks', () => {
  const { latch, stack } = createConfiguredStack();
  const gen = latch.stop(2000);

  // Lifecycle transitions & epoch bumps never silently unlock autonomy
  latch.onLifecycle('death');
  latch.onLifecycle('respawn');
  latch.onLifecycle('dimension');
  stack.setEpoch(2);

  assert.equal(latch.halted, true);
  assert.equal(
    stack.evaluate({ epoch: 2, stopGeneration: gen, sampleAt: 2100, obs: { idle: true, hungry: true, task: 'build' } }).accepted,
    false
  );

  // Explicit new user command permits COGNITIVE_TASK, while idle & background autonomy stay halted
  latch.allowCognitiveTask();
  assert.equal(latch.halted, true);

  const idleBlocked = stack.evaluate({
    epoch: 2,
    stopGeneration: gen,
    sampleAt: 2200,
    obs: { idle: true, hungry: true, hostile: true, creeper: true },
  });
  assert.equal(idleBlocked.accepted, false);

  const cognitiveAllowed = stack.evaluate({
    epoch: 2,
    stopGeneration: gen,
    sampleAt: 2200,
    obs: { idle: true, task: 'build_shelter' },
  });
  assert.equal(cognitiveAllowed.accepted, true);
  assert.equal(cognitiveAllowed.proposal.tier, AUTONOMY_TIERS.COGNITIVE_TASK);
  assert.equal(cognitiveAllowed.proposal.action, 'build_shelter');

  // Explicit resumeAutonomy unlocks background tiers
  latch.resumeAutonomy();
  assert.equal(latch.halted, false);
  const idleResumed = stack.evaluate({
    epoch: 2,
    stopGeneration: gen,
    sampleAt: 2300,
    obs: { idle: true },
  });
  assert.equal(idleResumed.accepted, true);
  assert.equal(idleResumed.proposal.tier, AUTONOMY_TIERS.IDLE_AUTONOMY);
});
test('the compatibility chooser requires a fresh fatal safe-only proposal after stop, including across respawn',()=>{
  const s=new ReflexScheduler(1,{clock:()=>100});s.stop();s.setEpoch(2,'respawn');
  const p={id:'mc.move',args:{to:{x:0,y:65,z:0},range:0.5,route:'safe',maxBreak:0,maxPlace:0},hazard:'lava',safeOnly:true,tier:10,sampleAt:101,stopGeneration:1,epoch:2};
  for(const bad of [{...p,sampleAt:99},{...p,stopGeneration:0},{...p,hazard:null},{...p,safeOnly:false},{...p,epoch:1}])
    assert.equal(s.choose(2,{survival:bad}),null);
  assert.equal(s.choose(2,{survival:p}),p);
});

test('Locomotion hazard + findHazardExit integrates with halted AutonomyStack VITAL_ESCAPE using ownOxygenLevel and water exits', () => {
  const { latch, stack } = createConfiguredStack();
  const gen = latch.stop(500);
  const blocks = new Map();
  const k = (p) => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
  const rawBlock = (p) => ({ name: blocks.get(k(p)) ?? (p.y < 64 ? 'stone' : 'air') });
  for (let y = 50; y <= 64; y++) blocks.set(`0,${y},0`, 'water');
  const bot = Object.assign(new EventEmitter(), {
    oxygenLevel: 20,
    entities: {},
    entity: { position: { x: 0.5, y: 52, z: 0.5 }, eyeHeight: 1.62, width: 0.6, height: 1.8 },
  });
  const terrain = new TerrainView({ rawBlock });
  const loc = new Locomotion({ t: terrain, bot, source: { ownOxygenLevel: () => 2 } });

  const drownHazard = loc.hazard();
  assert.equal(drownHazard, 'drowning');
  const drownExit = loc.findHazardExit(drownHazard);
  assert.ok(drownExit && drownExit.y > 52);
  const vitalRes = stack.evaluate({
    epoch: 1,
    stopGeneration: gen,
    sampleAt: 600,
    obs: { vital: { hazard: drownHazard, safeOnly: true }, idle: true, creeper: true },
  });
  assert.equal(vitalRes.accepted, true);
  assert.equal(vitalRes.proposal.tier, AUTONOMY_TIERS.VITAL_ESCAPE);
  assert.equal(vitalRes.proposal.hazard, 'drowning');
});

test('AutonomyStack withdraws from an unarmored cave pack and suppresses cached unreachable re-chase', () => {
  const latch = new StopLatch();
  const stack = new AutonomyStack({ stopLatch: latch, epoch: 1 });
  for (const tier of [
    AUTONOMY_TIERS.VITAL_ESCAPE,
    AUTONOMY_TIERS.THREAT_RESPONSE,
    AUTONOMY_TIERS.COMBAT_DEFENSE,
    AUTONOMY_TIERS.BODY_MAINTENANCE,
    AUTONOMY_TIERS.IDLE_AUTONOMY,
  ]) {
    stack.registerRule({ id: 'body_' + tier, tier, evaluate: (obs) => obs.get(tier) });
  }

  const z1 = {
    id: 41,
    spawnKey: '41:z1',
    name: 'zombie',
    type: 'hostile',
    pos: { x: 3.5, y: 112, z: 0.5 },
    geometry: { distance: 3.6, centerDistance: 3.6, visible: true, reachDistance: 3.4 },
    reachDistance: 3.4,
    hasLineOfSight: true,
    lastDamageAt: 950,
  };
  const z2 = {
    id: 42,
    spawnKey: '42:z2',
    name: 'zombie',
    type: 'hostile',
    pos: { x: 4.5, y: 112, z: 0.5 },
    geometry: { distance: 4.5, centerDistance: 4.5, visible: true, reachDistance: 4.2 },
    reachDistance: 4.2,
    hasLineOfSight: true,
    lastDamageAt: null,
  };

  // The elevated pack is out of reach. Attrition is enough to leave before any lethal hit.
  const caveObs = new Map();
  caveObs.set(AUTONOMY_TIERS.COMBAT_DEFENSE, {
    id: 'mc.attack',
    args: { target: 'zombie', radius: 6, maxHits: 4, timeoutMs: 8000 },
    targetId: 41,
    target: 'zombie',
  });
  caveObs.threatSample = buildThreatSample({
    scope: { epoch: 1, dimension: 'overworld', sectionRev: 3 },
    sampleAt: 1000,
    stopGeneration: 0,
    pos: { x: 0.5, y: 110, z: 0.5 },
    hp: 18,
    food: 16,
    equipment: {},
    damageWindow: { windowMs: 10_000, totalLoss: 4, lastDamageAt: 950, events: [{ at: 950, amount: 4 }] },
    threats: [z1, z2],
  });
  caveObs.combatContext = { stepEvaluator: ({ to }) => ({ pos: to }) };

  const cave = stack.evaluate({ obs: caveObs, epoch: 1, stopGeneration: 0, sampleAt: 1000 });
  assert.equal(cave.accepted, true);
  assert.equal(cave.proposal.tier, AUTONOMY_TIERS.THREAT_RESPONSE);
  assert.equal(cave.proposal.id, 'mc.move');
  assert.equal(cave.proposal.threatAssessment.shouldRetreat, true);
  assert.equal(cave.proposal.threatAssessment.reason, 'unarmored_outnumbered_unreachable');

  // 2. Full iron armor (armor >= 15) against single reachable zombie at dy=0 keeps COMBAT_DEFENSE
  const ironObs = new Map();
  ironObs.set(AUTONOMY_TIERS.COMBAT_DEFENSE, {
    id: 'mc.attack',
    args: { target: 'zombie', radius: 4, maxHits: 4, timeoutMs: 8000 },
    targetId: 43,
    target: 'zombie',
  });
  ironObs.threatSample = buildThreatSample({
    scope: { epoch: 1, dimension: 'overworld', sectionRev: 3 },
    sampleAt: 1100,
    stopGeneration: 0,
    pos: { x: 0.5, y: 110, z: 0.5 },
    hp: 20,
    food: 20,
    equipment: {
      head: 'iron_helmet',
      torso: 'iron_chestplate',
      legs: 'iron_leggings',
      feet: 'iron_boots',
    },
    damageWindow: { windowMs: 10_000, totalLoss: 0, lastDamageAt: null, events: [] },
    threats: [{
      id: 43,
      spawnKey: '43:z3',
      name: 'zombie',
      type: 'hostile',
      pos: { x: 2.0, y: 110, z: 0.5 },
      geometry: { distance: 1.8, centerDistance: 1.5, visible: true, reachDistance: 1.8 },
      reachDistance: 1.8,
      hasLineOfSight: true,
    }],
  });

  const ironRes = stack.evaluate({ obs: ironObs, epoch: 1, stopGeneration: 0, sampleAt: 1100 });
  assert.equal(ironRes.accepted, true);
  assert.equal(ironRes.proposal.tier, AUTONOMY_TIERS.COMBAT_DEFENSE);
  assert.equal(ironRes.proposal.id, 'mc.attack');

  // 3. Cached unreachable single elevated zombie suppresses COMBAT_DEFENSE while unchanged,
  //    then re-enables immediately when it descends (dy: 2 -> 0) or sectionRev changes
  const singleLedgeObs = new Map();
  singleLedgeObs.set(AUTONOMY_TIERS.COMBAT_DEFENSE, {
    id: 'mc.attack',
    args: { target: 'zombie', radius: 6, maxHits: 4, timeoutMs: 8000 },
    targetId: 41,
    target: 'zombie',
  });
  singleLedgeObs.approachResult = {
    reached: false,
    reason: 'no_stance',
    target: z1,
    targetPos: z1.pos,
  };
  singleLedgeObs.sectionRev = 3;
  singleLedgeObs.threatSample = buildThreatSample({
    scope: { epoch: 1, dimension: 'overworld', sectionRev: 3 },
    sampleAt: 1200,
    stopGeneration: 0,
    pos: { x: 0.5, y: 110, z: 0.5 },
    hp: 20,
    food: 20,
    weapon: { name: 'iron_sword' },
    damageWindow: { windowMs: 10_000, totalLoss: 0, lastDamageAt: null, events: [] },
    threats: [{ ...z1, lastDamageAt: null }],
  });

  const suppressed = stack.evaluate({ obs: singleLedgeObs, epoch: 1, stopGeneration: 0, sampleAt: 1200 });
  assert.equal(suppressed.accepted, false);
  assert.equal(suppressed.reason, 'target_cached_unreachable');

  // With no verified waypoint, ask safe navigation to find a route away from the pack.
  const escalatedWithCached = new Map();
  escalatedWithCached.set(AUTONOMY_TIERS.COMBAT_DEFENSE, {
    id: 'mc.attack',
    args: { target: 'zombie', radius: 6, maxHits: 4, timeoutMs: 8000 },
    targetId: 41,
    target: 'zombie',
  });
  escalatedWithCached.sectionRev = 3;
  escalatedWithCached.threatSample = buildThreatSample({
    scope: { epoch: 1, dimension: 'overworld', sectionRev: 3 },
    sampleAt: 1300,
    stopGeneration: 0,
    pos: { x: 0.5, y: 110, z: 0.5 },
    hp: 18,
    food: 20,
    weapon: { name: 'iron_sword' },
    damageWindow: { windowMs: 10_000, totalLoss: 3, lastDamageAt: 1280, events: [{ at: 1280, amount: 3 }] },
    threats: [z1, z2],
  });
  const cachedPack = stack.evaluate({ obs: escalatedWithCached, epoch: 1, stopGeneration: 0, sampleAt: 1300 });
  assert.equal(cachedPack.proposal?.tier, AUTONOMY_TIERS.THREAT_RESPONSE);
  assert.equal(cachedPack.proposal.action, 'mc.move');
  assert.ok(cachedPack.proposal.args.awayFrom);
  assert.equal(cachedPack.proposal.args.to, undefined);
  assert.deepEqual([cachedPack.proposal.args.route, cachedPack.proposal.args.maxBreak, cachedPack.proposal.args.maxPlace], ['safe', 0, 0]);
  assert.ok(cachedPack.rejected.some(r => ['unarmored_outnumbered_unreachable', 'target_cached_unreachable'].includes(r.reason)));

  // Target descends dy: 2 -> 0 -> negative cache invalidates immediately and re-enables COMBAT_DEFENSE
  const descendedObs = new Map();
  descendedObs.set(AUTONOMY_TIERS.COMBAT_DEFENSE, {
    id: 'mc.attack',
    args: { target: 'zombie', radius: 6, maxHits: 4, timeoutMs: 8000 },
    targetId: 41,
    target: 'zombie',
  });
  descendedObs.sectionRev = 3;
  descendedObs.threatSample = buildThreatSample({
    scope: { epoch: 1, dimension: 'overworld', sectionRev: 3 },
    sampleAt: 1400,
    stopGeneration: 0,
    pos: { x: 0.5, y: 110, z: 0.5 },
    hp: 20,
    food: 20,
    weapon: { name: 'iron_sword' },
    threats: [{
      ...z1,
      pos: { x: 2.0, y: 110, z: 0.5 },
      geometry: { distance: 1.8, centerDistance: 1.5, visible: true, reachDistance: 1.8 },
      reachDistance: 1.8,
      lastDamageAt: null,
    }],
  });
  const reengaged = stack.evaluate({ obs: descendedObs, epoch: 1, stopGeneration: 0, sampleAt: 1400 });
  assert.equal(reengaged.accepted, true);
  assert.equal(reengaged.proposal.tier, AUTONOMY_TIERS.COMBAT_DEFENSE);
});

test('BODY_MAINTENANCE gating blocks full-food/danger eat and prevents non-urgent preemption of COGNITIVE_TASK while keeping explicit omitted-urgent rule compatibility', () => {
  const { stack } = createConfiguredStack();
  stack.registerRule({
    id: 'auto_eat_with_urgent',
    tier: AUTONOMY_TIERS.BODY_MAINTENANCE,
    evaluate: (obs) => (obs.eatRule ? obs.eatRule : null),
  });

  // 1. Existing omitted-urgent rule without vitals still preempts COGNITIVE_TASK (backward compatible)
  const legacyPreempt = stack.evaluate({
    epoch: 1,
    stopGeneration: 0,
    sampleAt: 100,
    activeSlotTier: AUTONOMY_TIERS.COGNITIVE_TASK,
    obs: { hungry: true },
  });
  assert.equal(legacyPreempt.accepted, true);
  assert.equal(legacyPreempt.preempts, true);
  assert.equal(legacyPreempt.proposal.tier, AUTONOMY_TIERS.BODY_MAINTENANCE);

  // 2. Explicit urgent: false MUST NOT preempt active COGNITIVE_TASK
  const nonUrgentBlocked = stack.evaluate({
    epoch: 1,
    stopGeneration: 0,
    sampleAt: 105,
    activeSlotTier: AUTONOMY_TIERS.COGNITIVE_TASK,
    obs: { eatRule: { id: 'mc.use', args: { via: 'held', gesture: 'hold', holdMs: 1800, held: 'golden_carrot' }, urgent: false } },
  });
  assert.equal(nonUrgentBlocked.accepted, false);
  assert.equal(nonUrgentBlocked.reason, 'non_urgent_maintenance');

  // 3. Healthy vitals (food >= 12 && health > 12) with omitted urgent MUST NOT preempt active COGNITIVE_TASK
  const healthyStatsBlocked = stack.evaluate({
    epoch: 1,
    stopGeneration: 0,
    sampleAt: 110,
    activeSlotTier: AUTONOMY_TIERS.COGNITIVE_TASK,
    obs: {
      eatRule: { id: 'mc.use', args: { via: 'held', gesture: 'hold', holdMs: 1800, held: 'golden_carrot' } },
      threatSample: buildThreatSample({ hp: 18, food: 15, sampleAt: 110 }),
    },
  });
  assert.equal(healthyStatsBlocked.accepted, false);
  assert.equal(healthyStatsBlocked.reason, 'non_urgent_maintenance');

  // 4. Food === 20 golden_carrot eat is rejected even when no COGNITIVE_TASK is active
  const fullFoodBlocked = stack.evaluate({
    epoch: 1,
    stopGeneration: 0,
    sampleAt: 115,
    obs: {
      eatRule: { id: 'mc.use', args: { via: 'held', gesture: 'hold', holdMs: 1800, held: 'golden_carrot' } },
      threatSample: buildThreatSample({ hp: 12, food: 20, sampleAt: 115 }),
    },
  });
  assert.equal(fullFoodBlocked.accepted, false);
  assert.equal(fullFoodBlocked.reason, 'food_full');

  // 5. ReflexScheduler preserves the combat intent until there's a timed emergency.
  const scheduler = new ReflexScheduler(1, { clock: () => 200 });
  const intent = scheduler.choose(1, {
    sampleAt: 200,
    stopGeneration: 0,
    survival: {
      epoch: 1,
      stopGeneration: 0,
      sampleAt: 200,
      tier: AUTONOMY_TIERS.COMBAT_DEFENSE,
      id: 'mc.attack',
      args: { target: 'zombie' },
      targetId: 41,
    },
    threatSample: buildThreatSample({
      scope: { epoch: 1, dimension: 'overworld', sectionRev: 1 },
      sampleAt: 200,
      pos: { x: 0.5, y: 110, z: 0.5 },
      hp: 17,
      food: 16,
      equipment: { hand: 'iron_sword', torso: 'iron_chestplate', legs: 'iron_leggings' },
      damageWindow: { windowMs: 10_000, totalLoss: 3, lastDamageAt: 180, events: [{ at: 180, amount: 3 }] },
      threats: [
        { id: 41, name: 'zombie', type: 'hostile', pos: { x: 3.5, y: 112, z: 0.5 }, reachDistance: 3.4 },
        { id: 42, name: 'zombie', type: 'hostile', pos: { x: 4.5, y: 112, z: 0.5 }, reachDistance: 4.2 },
      ],
    }),
  });
  assert.equal(intent.tier, AUTONOMY_TIERS.COMBAT_DEFENSE);
  assert.equal(intent.id, 'mc.attack');
  assert.equal(intent.targetId, 41);
});

test('ReflexScheduler honors StopLatch.cognitiveAllowed while still blocking idle and stale tasks when halted', () => {
  const scheduler = new ReflexScheduler(1, { clock: () => 500 });
  const gen = scheduler.stop(500);
  const taskIntent = {
    epoch: 1,
    stopGeneration: gen,
    sampleAt: 510,
    id: 'mc.window',
    args: { action: 'craft', item: 'oak_planks', count: 4 },
  };
  const idleIntent = {
    epoch: 1,
    stopGeneration: gen,
    sampleAt: 510,
    tier: AUTONOMY_TIERS.IDLE_AUTONOMY,
    id: 'mc.look',
    args: { entityId: 1 },
  };

  // Before allowCognitiveTask(), halted scheduler rejects task
  assert.equal(
    scheduler.choose(1, { task: taskIntent, idle: idleIntent, stopGeneration: gen, sampleAt: 510 }),
    null
  );

  // After allowCognitiveTask(), halted scheduler delegates task to AutonomyStack while still suppressing idle
  scheduler.stopLatch.allowCognitiveTask();
  assert.equal(
    scheduler.choose(1, { task: taskIntent, idle: idleIntent, stopGeneration: gen, sampleAt: 510 }),
    taskIntent
  );

  // Pre-stop sampleAt is still rejected by AutonomyStack StopLatch policy
  assert.equal(
    scheduler.choose(1, {
      task: { ...taskIntent, sampleAt: 499 },
      stopGeneration: gen,
      sampleAt: 499,
    }),
    null
  );

  // Non-fatal survival proposal still rejected when survival is present alongside task
  assert.equal(
    scheduler.choose(1, {
      survival: { epoch: 1, stopGeneration: gen, sampleAt: 510, tier: 10, id: 'mc.move', args: { to: { x: 0, y: 65, z: 0 }, route: 'safe' }, hazard: 'creeper', safeOnly: true },
      task: taskIntent,
      stopGeneration: gen,
      sampleAt: 510,
    }),
    null
  );
});

test('An explicit retreat rule escalates a blocked safe route, then backs off by cell and revision', () => {
  const stack = new AutonomyStack({ epoch: 1 });
  stack.registerRule({
    id: 'threat_retreat',
    tier: AUTONOMY_TIERS.THREAT_RESPONSE,
    evaluate: () => ({
      id: 'mc.move',
      args: { awayFrom: { x: 5, y: -56, z: 5 }, distance: 12, route: 'safe', timeoutMs: 4000 },
      safeOnly: true,
    }),
  });

  const baseObs = (pos, sectionRev = 1) => ({ pos, sectionRev });

  // 1. Initial retreat uses route: 'safe'
  const r1 = stack.evaluate({ epoch: 1, stopGeneration: 0, sampleAt: 1000, obs: baseObs({ x: 0.4, y: -56, z: 0.4 }, 1) });
  assert.equal(r1.accepted, true);
  assert.equal(r1.proposal.args.route, 'safe');
  assert.equal(r1.proposal.safeOnly, true);

  // 2. Safe retreat blocked -> escalates to wilderness when not halted
  stack.recordRetreatOutcome({ route: 'safe', reached: false, pos: { x: 0.4, y: -56, z: 0.4 }, sectionRev: 1, epoch: 1, now: 1050 });
  const r2 = stack.evaluate({ epoch: 1, stopGeneration: 0, sampleAt: 1650, obs: baseObs({ x: 0.6, y: -56, z: 0.6 }, 1) });
  assert.equal(r2.accepted, true);
  assert.equal(r2.proposal.args.route, 'wilderness');
  assert.equal(r2.proposal.safeOnly, false);

  // 3. Wilderness retreat also blocked -> suppressed on the same cell and revision.
  stack.recordRetreatOutcome({ route: 'wilderness', reached: false, pos: { x: 0.6, y: -56, z: 0.6 }, sectionRev: 1, epoch: 1, now: 1700 });
  const r3 = stack.evaluate({ epoch: 1, stopGeneration: 0, sampleAt: 2300, obs: baseObs({ x: 0.5, y: -56, z: 0.5 }, 1) });
  assert.equal(r3.accepted, false);
  assert.equal(r3.reason, 'retreat_blocked_backoff');

  // 4. Moving to a different block cell immediately clears backoff and resets to safe
  const r4 = stack.evaluate({ epoch: 1, stopGeneration: 0, sampleAt: 2400, obs: baseObs({ x: 1.5, y: -56, z: 0.5 }, 1) });
  assert.equal(r4.accepted, true);
  assert.equal(r4.proposal.args.route, 'safe');

  // 5. sectionRev change also clears backoff immediately
  stack.recordRetreatOutcome({ route: 'safe', reached: false, pos: { x: 1.5, y: -56, z: 0.5 }, sectionRev: 1, epoch: 1, now: 2450 });
  stack.recordRetreatOutcome({ route: 'wilderness', reached: false, pos: { x: 1.5, y: -56, z: 0.5 }, sectionRev: 1, epoch: 1, now: 2500 });
  const r5 = stack.evaluate({ epoch: 1, stopGeneration: 0, sampleAt: 2600, obs: baseObs({ x: 1.5, y: -56, z: 0.5 }, 2) });
  assert.equal(r5.accepted, true);
  assert.equal(r5.proposal.args.route, 'safe');
});

test('AutonomyStack leash management resolves work/base precedence, rejects pickup promotion, and isolates scopes', () => {
  const latch = new StopLatch();
  const stack = new AutonomyStack({ stopLatch: latch, epoch: 1, worldProfile: 'local', dimension: 'overworld' });

  assert.throws(
    () => stack.setAnchor('base', { pos: { x: 1, y: 64, z: 1 }, radius: 3, source: 'idle_pickup' }),
    { code: 'BAD_ARGUMENT' }
  );
  assert.throws(
    () => stack.setAnchor('invalid', { pos: { x: 0, y: 64, z: 0 } }),
    { code: 'BAD_ARGUMENT' }
  );

  stack.setAnchor('base', {
    pos: { x: 0, y: 64, z: 0 },
    radius: 24,
    dimension: 'overworld',
    worldProfile: 'local',
    source: 'profile',
  });
  stack.setAnchor('work', {
    pos: { x: 50, y: 64, z: 0 },
    radius: 10,
    dimension: 'overworld',
    worldProfile: 'local',
    source: 'work',
  });

  // Work anchor takes precedence over base anchor when both match
  const activeWork = stack.resolveActiveLeash({ profile: 'local', dimension: 'overworld', epoch: 1, stopGeneration: 0 });
  assert.equal(activeWork.kind, 'work');
  assert.deepEqual(activeWork.pos, { x: 50, y: 64, z: 0 });
  assert.equal(stack.isWithinLeash({ x: 58, y: 64, z: 0 }, activeWork), true);
  assert.equal(stack.isWithinLeash({ x: 65, y: 64, z: 0 }, activeWork), false);
  assert.equal(stack.isWithinLeash({ x: 65, y: 64, z: 0 }, activeWork, 6), true);

  // Dimension or profile mismatch yields no active leash
  assert.equal(stack.resolveActiveLeash({ profile: 'local', dimension: 'the_nether', epoch: 1, stopGeneration: 0 }), null);
  assert.equal(stack.resolveActiveLeash({ profile: 'other', dimension: 'overworld', epoch: 1, stopGeneration: 0 }), null);

  // stop() invalidates work anchor, while base anchor persists for same profile+dimension
  const gen = latch.stop(1000);
  assert.equal(stack.getAnchor('work'), null);
  const afterStop = stack.resolveActiveLeash({ profile: 'local', dimension: 'overworld', epoch: 1, stopGeneration: gen });
  assert.equal(afterStop.kind, 'base');
  assert.deepEqual(afterStop.pos, { x: 0, y: 64, z: 0 });
});

test('Leash constrains COMBAT_DEFENSE and THREAT_RESPONSE, triggers safe zero-edit return after stable window, and cancels on stop/dim/death/command', () => {
  const { latch, stack } = createConfiguredStack();
  stack.setAnchor('work', {
    pos: { x: 0, y: 64, z: 0 },
    radius: 12,
    dimension: 'overworld',
    worldProfile: 'local',
  });

  // 1. COMBAT_DEFENSE target outside leash radius is suppressed and anchor pos does not drift
  const outTargetObs = {
    pos: { x: 8, y: 64, z: 0 },
    dimension: 'overworld',
    profile: 'local',
    hostile: true,
    threatSample: buildThreatSample({
      scope: { epoch: 1, dimension: 'overworld', sectionRev: 1 },
      sampleAt: 1000,
      pos: { x: 8, y: 64, z: 0 },
      threats: [{ id: 10, name: 'zombie', type: 'hostile', pos: { x: 20, y: 64, z: 0 }, reachDistance: 12 }],
    }),
  };
  const suppressedCombat = stack.evaluate({ epoch: 1, stopGeneration: 0, sampleAt: 1000, obs: outTargetObs });
  assert.equal(suppressedCombat.accepted, false);
  assert.equal(suppressedCombat.reason, 'leash_exceeded');
  assert.deepEqual(stack.getAnchor('work').pos, { x: 0, y: 64, z: 0 });

  // 2. THREAT_RESPONSE (non-fatal) pushing outward beyond leash is also constrained, while VITAL_ESCAPE is never blocked
  stack.registerRule({
    id: 'retreat_rule',
    tier: AUTONOMY_TIERS.THREAT_RESPONSE,
    evaluate: (obs) => (obs.retreat ? { id: 'mc.move', args: { awayFrom: obs.retreatFrom, distance: 10, route: 'safe' }, safeOnly: true } : null),
  });
  const outwardRetreat = stack.evaluate({
    epoch: 1,
    stopGeneration: 0,
    sampleAt: 1100,
    obs: { pos: { x: 10, y: 64, z: 0 }, retreat: true, retreatFrom: { x: 6, y: 64, z: 0 }, dimension: 'overworld', profile: 'local' },
  });
  assert.equal(outwardRetreat.accepted, false);
  assert.equal(outwardRetreat.reason, 'leash_exceeded');

  const fatalOutside = stack.evaluate({
    epoch: 1,
    stopGeneration: 0,
    sampleAt: 1150,
    obs: { pos: { x: 20, y: 64, z: 0 }, vital: { hazard: 'lava', safeOnly: true }, dimension: 'overworld', profile: 'local' },
  });
  assert.equal(fatalOutside.accepted, true);
  assert.equal(fatalOutside.proposal.tier, AUTONOMY_TIERS.VITAL_ESCAPE);

  // 3. Once outside leash & threats clear, waits stable window (1500ms), then proposes low-priority IDLE_AUTONOMY mc.move with zero edits
  const waitingWindow = stack.evaluate({
    epoch: 1,
    stopGeneration: 0,
    sampleAt: 1500,
    obs: { pos: { x: 20, y: 64, z: 0 }, threats: [], dimension: 'overworld', profile: 'local' },
  });
  assert.equal(waitingWindow.accepted, false);

  const returnRes = stack.evaluate({
    epoch: 1,
    stopGeneration: 0,
    sampleAt: 3100,
    obs: { pos: { x: 20, y: 64, z: 0 }, threats: [], dimension: 'overworld', profile: 'local' },
  });
  assert.equal(returnRes.accepted, true);
  assert.equal(returnRes.proposal.tier, AUTONOMY_TIERS.IDLE_AUTONOMY);
  assert.equal(returnRes.proposal.id, 'mc.move');
  assert.equal(returnRes.proposal.args.route, 'safe');
  assert.equal(returnRes.proposal.args.maxBreak, 0);
  assert.equal(returnRes.proposal.args.maxPlace, 0);
  assert.equal(returnRes.proposal.allowEdit, false);
  assert.equal(returnRes.proposal.safeOnly, true);
  assert.deepEqual(returnRes.proposal.args.to, { x: 0, y: 64, z: 0 });

  // Return does not preempt COGNITIVE_TASK
  const cognitiveWins = stack.evaluate({
    epoch: 1,
    stopGeneration: 0,
    sampleAt: 3200,
    activeSlotTier: AUTONOMY_TIERS.COGNITIVE_TASK,
    obs: { pos: { x: 20, y: 64, z: 0 }, threats: [], dimension: 'overworld', profile: 'local' },
  });
  assert.equal(cognitiveWins.accepted, false);
  assert.equal(cognitiveWins.reason, 'insufficient_priority');

  // 4. Cancelled on stop(), dimension change, death, and explicit new command
  // (a) stop() cancels return and never triggers while halted
  const gen1 = latch.stop(3300);
  assert.equal(
    stack.evaluatePostThreatReturn({ pos: { x: 20, y: 64, z: 0 }, sampleAt: 6000, epoch: 1, stopGeneration: gen1, dimension: 'overworld', profile: 'local' }),
    null
  );
  latch.resumeAutonomy();
  assert.equal(stack.getAnchor('work'), null);

  // (b) dimension change cancels work anchor & return
  stack.setAnchor('work', { pos: { x: 0, y: 64, z: 0 }, radius: 10, dimension: 'overworld', worldProfile: 'local' });
  assert.equal(
    stack.evaluatePostThreatReturn({ pos: { x: 20, y: 64, z: 0 }, sampleAt: 7000, epoch: 1, stopGeneration: gen1, dimension: 'the_nether', profile: 'local' }),
    null
  );
  assert.equal(stack.getAnchor('work'), null);

  // (c) death cancels work anchor & return
  stack.setAnchor('work', { pos: { x: 0, y: 64, z: 0 }, radius: 10, dimension: 'the_nether', worldProfile: 'local' });
  assert.equal(
    stack.evaluatePostThreatReturn({ pos: { x: 20, y: 64, z: 0 }, hp: 0, sampleAt: 8000, epoch: 1, stopGeneration: gen1, dimension: 'the_nether', profile: 'local' }),
    null
  );
  assert.equal(stack.getAnchor('work'), null);

  // (d) explicit new command via allowCognitiveTask cancels return & invalidates old work anchor
  stack.setAnchor('work', { pos: { x: 0, y: 64, z: 0 }, radius: 10, dimension: 'overworld', worldProfile: 'local' });
  latch.allowCognitiveTask();
  assert.equal(
    stack.evaluatePostThreatReturn({ pos: { x: 20, y: 64, z: 0 }, sampleAt: 9000, epoch: 1, stopGeneration: gen1, dimension: 'overworld', profile: 'local' }),
    null
  );

  // (e) blocked return outcome cancels return and suppresses immediate retry on same cell/sectionRev
  stack.setAnchor('base', { pos: { x: 0, y: 64, z: 0 }, radius: 10, dimension: 'overworld', worldProfile: 'local' });
  assert.equal(
    stack.evaluatePostThreatReturn({ pos: { x: 20, y: 64, z: 0 }, sampleAt: 10000, threatClearedAt: 8000, epoch: 1, stopGeneration: gen1, dimension: 'overworld', profile: 'local' }).id,
    'mc.move'
  );
  stack.recordReflexOutcome({ action: 'mc.move', tier: AUTONOMY_TIERS.IDLE_AUTONOMY, status: 'blocked', pos: { x: 20, y: 64, z: 0 }, sectionRev: 1, now: 10100, epoch: 1, stopGeneration: gen1 });
  assert.equal(
    stack.evaluatePostThreatReturn({ pos: { x: 20, y: 64, z: 0 }, sampleAt: 10200, threatClearedAt: 8000, sectionRev: 1, epoch: 1, stopGeneration: gen1, dimension: 'overworld', profile: 'local' }),
    null
  );
});

test('VITAL_ESCAPE backs off repeated failed drowning exit without starving foreground script, and unlocks immediately on new exit, stateSig change, or hazard switch', () => {
  const latch = new StopLatch();
  const scheduler = new ReflexScheduler(1, { stopLatch: latch, clock: () => 1000 });
  const stack = scheduler.stack;

  const drownSurvival = (x, y, z, extra = {}) => ({
    epoch: 1,
    stopGeneration: 0,
    sampleAt: extra.sampleAt ?? 1000,
    tier: AUTONOMY_TIERS.VITAL_ESCAPE,
    id: 'mc.move',
    args: { to: { x, y, z }, range: 0.5, route: 'safe', maxBreak: 0, maxPlace: 0, timeoutMs: 4000 },
    hazard: 'drowning',
    safeOnly: true,
    regionKey: '0,13,0',
    stateSig: extra.stateSig ?? 'rev:1:flow:0',
    ...extra,
  });

  // 1. Initial drowning escape accepted and preempts active COGNITIVE_TASK
  const first = scheduler.choose(1, {
    survival: drownSurvival(0, 64, 0, { sampleAt: 1000 }),
    pos: { x: 0.5, y: 52, z: 0.5 },
    activeSlotTier: AUTONOMY_TIERS.COGNITIVE_TASK,
  });
  assert.ok(first);
  assert.equal(first.args.to.x, 0);

  // 2. Thrown error from body execution recorded via recordReflexOutcome
  const rec = scheduler.recordReflexOutcome({
    action: 'mc.move',
    tier: AUTONOMY_TIERS.VITAL_ESCAPE,
    threw: true,
    reason: 'swim_stalled',
    hazard: 'drowning',
    regionKey: '0,13,0',
    exitKey: '0,64,0',
    stateSig: 'rev:1:flow:0',
    now: 1100,
    epoch: 1,
    stopGeneration: 0,
  });
  assert.equal(rec.recorded, true);
  assert.equal(rec.threw, true);
  assert.equal(rec.failures, 1);

  // 3. Same failed exit & same stateSig does NOT repeatedly interrupt foreground COGNITIVE_TASK
  const suppressed = scheduler.choose(1, {
    survival: drownSurvival(0, 64, 0, { sampleAt: 1500 }),
    pos: { x: 0.5, y: 52, z: 0.5 },
    activeSlotTier: AUTONOMY_TIERS.COGNITIVE_TASK,
  });
  assert.equal(suppressed, null);

  // 4. New viable exit unlocks immediately
  const newExit = scheduler.choose(1, {
    survival: drownSurvival(2, 64, 0, { sampleAt: 1520 }),
    pos: { x: 0.5, y: 52, z: 0.5 },
    activeSlotTier: AUTONOMY_TIERS.COGNITIVE_TASK,
  });
  assert.ok(newExit);
  assert.equal(newExit.args.to.x, 2);

  // Also test alternateExits auto-selection when primary exit is backed off
  const altSelected = stack.evaluate({
    epoch: 1,
    stopGeneration: 0,
    sampleAt: 1550,
    activeSlotTier: AUTONOMY_TIERS.COGNITIVE_TASK,
    obs: new Map([[
      AUTONOMY_TIERS.VITAL_ESCAPE,
      {
        id: 'mc.move',
        args: { to: { x: 0, y: 64, z: 0 }, route: 'safe', maxBreak: 0, maxPlace: 0 },
        hazard: 'drowning',
        safeOnly: true,
        regionKey: '0,13,0',
        stateSig: 'rev:1:flow:0',
        alternateExits: [{ pos: { x: 3, y: 64, z: 0 } }],
      },
    ]]),
  });
  assert.equal(altSelected.accepted, true);
  assert.equal(altSelected.proposal.args.to.x, 3);

  // 5. Local water/block stateSig change unlocks original exit immediately
  const stateChanged = scheduler.choose(1, {
    survival: drownSurvival(0, 64, 0, { sampleAt: 1800, stateSig: 'rev:2:flow:1' }),
    pos: { x: 0.5, y: 52, z: 0.5 },
    activeSlotTier: AUTONOMY_TIERS.COGNITIVE_TASK,
  });
  assert.ok(stateChanged);
  assert.equal(stateChanged.args.to.x, 0);

  // 6. Fail again, then switch hazard (drowning -> lava) while halted: immediately unlocks and never triggers return
  scheduler.recordReflexOutcome({
    action: 'mc.move',
    tier: AUTONOMY_TIERS.VITAL_ESCAPE,
    status: 'blocked',
    hazard: 'drowning',
    regionKey: '0,13,0',
    exitKey: '0,64,0',
    stateSig: 'rev:2:flow:1',
    now: 1850,
    epoch: 1,
    stopGeneration: 0,
  });
  scheduler.setAnchor('base', { pos: { x: 0, y: 64, z: 0 }, radius: 10, dimension: 'overworld' });
  const stopGen = scheduler.stop(1900);
  const switchedHazard = scheduler.choose(1, {
    survival: {
      epoch: 1,
      stopGeneration: stopGen,
      sampleAt: 1950,
      tier: AUTONOMY_TIERS.VITAL_ESCAPE,
      id: 'mc.move',
      args: { to: { x: 0, y: 64, z: 0 }, route: 'safe', maxBreak: 0, maxPlace: 0 },
      hazard: 'lava',
      safeOnly: true,
    },
    pos: { x: 0.5, y: 52, z: 0.5 },
  });
  assert.ok(switchedHazard);
  assert.equal(switchedHazard.hazard, 'lava');
  // Stopped scheduler must never emit IDLE_AUTONOMY return
  assert.equal(scheduler.choose(1, { pos: { x: 25, y: 64, z: 0 }, sampleAt: 5000, stopGeneration: stopGen }), null);
});

test('a breathable refuge is progress, not an escape or a ban on a critical retry', () => {
  const stack=new AutonomyStack({epoch:1});
  const scope={epoch:1,stopGeneration:0,tier:AUTONOMY_TIERS.VITAL_ESCAPE,
    hazard:'drowning',regionKey:'water:1',exitKey:'0,64,0',stateSig:'unchanged'};
  const attempt={...scope,id:'mc.move',args:{to:{x:0,y:64,z:0},route:'safe'}};
  const rec=stack.recordReflexOutcome({...scope,now:1000,status:'progress',
    result:{vitalOutcome:'progress',breathable:true,effects:'partial'}});
  assert.equal(rec.progress,true);
  assert.notEqual(rec.cleared,true);
  assert.equal(stack.resolveVitalExit({...attempt,exitKey:'1,64,0'},{now:1200}),null);
  assert.ok(stack.resolveVitalExit({...attempt,critical:true},{now:1200}));
  assert.ok(stack.resolveVitalExit({...attempt,regionKey:'water:2'},{now:1200}));
  assert.ok(stack.resolveVitalExit(attempt,{now:2500}));
});

test('Walking outside baseAnchor without prior threat never arms _returnIntent, and COGNITIVE_TASK blocks arming/inProgress contamination before handover', () => {
  const latch = new StopLatch();
  const scheduler = new ReflexScheduler(1, { stopLatch: latch, worldProfile: 'local', dimension: 'overworld' });
  const stack = scheduler.stack;
  stack.setAnchor('base', {
    pos: { x: 0, y: 64, z: 0 },
    radius: 24,
    dimension: 'overworld',
    worldProfile: 'local',
  });

  // 1. Peaceful exploration/building outside baseAnchor across multiple ticks & > stableWindowMs never arms _returnIntent.
  for (const t of [1000, 3000, 8000]) {
    const direct = stack.evaluatePostThreatReturn({
      pos: { x: 60, y: 64, z: 0 },
      threats: [],
      sampleAt: t,
      epoch: 1,
      stopGeneration: 0,
      dimension: 'overworld',
      profile: 'local',
    });
    assert.equal(direct, null);
    assert.equal(stack._returnIntent, null);

    const evalRes = stack.evaluate({
      epoch: 1,
      stopGeneration: 0,
      sampleAt: t + 10,
      obs: Object.assign(new Map(), { pos: { x: 60, y: 64, z: 0 }, threats: [], dimension: 'overworld', profile: 'local' }),
    });
    assert.equal(evalRes.accepted, false);
    assert.equal(stack._returnIntent, null);

    const chosen = scheduler.choose(1, {
      pos: { x: 60, y: 64, z: 0 },
      sampleAt: t + 20,
      dimension: 'overworld',
      profile: 'local',
    });
    assert.equal(chosen, null);
    assert.equal(stack._returnIntent, null);
  }

  // 2. Active COGNITIVE_TASK neither executes IDLE_AUTONOMY nor arms/advances _returnIntent, even with threatSample/threatClearedAt.
  const fgThreatSample = buildThreatSample({
    scope: { epoch: 1, dimension: 'overworld', profile: 'local', sectionRev: 1 },
    sampleAt: 10000,
    stopGeneration: 0,
    pos: { x: 60, y: 64, z: 0 },
    threats: [{ id: 88, name: 'zombie', type: 'hostile', pos: { x: 80, y: 64, z: 0 }, reachDistance: 20 }],
  });
  const duringFgEval = stack.evaluate({
    epoch: 1,
    stopGeneration: 0,
    sampleAt: 10000,
    activeSlotTier: AUTONOMY_TIERS.COGNITIVE_TASK,
    obs: Object.assign(new Map(), {
      pos: { x: 60, y: 64, z: 0 },
      dimension: 'overworld',
      profile: 'local',
      threatSample: fgThreatSample,
    }),
  });
  assert.equal(duringFgEval.accepted, false);
  assert.equal(stack._returnIntent, null);

  const duringFgDirect = stack.evaluatePostThreatReturn({
    pos: { x: 60, y: 64, z: 0 },
    sampleAt: 12000,
    threatClearedAt: 9000,
    activeSlotTier: AUTONOMY_TIERS.COGNITIVE_TASK,
    epoch: 1,
    stopGeneration: 0,
    dimension: 'overworld',
    profile: 'local',
  });
  assert.equal(duringFgDirect, null);
  assert.equal(stack._returnIntent, null);

  const duringFgScheduler = scheduler.choose(1, {
    pos: { x: 60, y: 64, z: 0 },
    sampleAt: 12500,
    activeSlotTier: AUTONOMY_TIERS.COGNITIVE_TASK,
    dimension: 'overworld',
    profile: 'local',
    threatSample: fgThreatSample,
  });
  assert.equal(duringFgScheduler, null);
  assert.equal(stack._returnIntent, null);

  // Immediately after COGNITIVE_TASK handover (activeSlotTier cleared, no threats), no spurious return triggers.
  const afterFgHandover = scheduler.choose(1, {
    pos: { x: 60, y: 64, z: 0 },
    sampleAt: 13000,
    dimension: 'overworld',
    profile: 'local',
  });
  assert.equal(afterFgHandover, null);
  assert.equal(stack._returnIntent, null);

  // 3. Once an actual threat/combat/vital escape happens outside COGNITIVE_TASK, post_threat_return arms and fires after stableWindowMs.
  stack.evaluatePostThreatReturn({
    pos: { x: 60, y: 64, z: 0 },
    sampleAt: 14000,
    inThreat: true,
    epoch: 1,
    stopGeneration: 0,
    dimension: 'overworld',
    profile: 'local',
  });
  assert.ok(stack._returnIntent);
  assert.equal(stack._returnIntent.inProgress, false);
  // Even if a pre-existing _returnIntent exists, COGNITIVE_TASK must not push inProgress to true.
  const blockedPush = stack.evaluatePostThreatReturn({
    pos: { x: 60, y: 64, z: 0 },
    sampleAt: 16000,
    threatClearedAt: 14000,
    activeSlotTier: AUTONOMY_TIERS.COGNITIVE_TASK,
    epoch: 1,
    stopGeneration: 0,
    dimension: 'overworld',
    profile: 'local',
  });
  assert.equal(blockedPush, null);
  assert.equal(stack._returnIntent.inProgress, false);

  // Once idle resumes and stable window passes, return triggers.
  assert.equal(
    stack.evaluatePostThreatReturn({
      pos: { x: 60, y: 64, z: 0 },
      sampleAt: 14500,
      epoch: 1,
      stopGeneration: 0,
      dimension: 'overworld',
      profile: 'local',
    }),
    null
  );
  const realReturn = stack.evaluatePostThreatReturn({
    pos: { x: 60, y: 64, z: 0 },
    sampleAt: 16100,
    epoch: 1,
    stopGeneration: 0,
    dimension: 'overworld',
    profile: 'local',
  });
  assert.ok(realReturn);
  assert.equal(realReturn.id, 'mc.move');
  assert.equal(stack._returnIntent.inProgress, true);
});

test('M1-C: foregroundActive blocks tier-60 and non-urgent BODY_MAINTENANCE in gaps, and idle_pickup uses isolated 5s drop backoff', () => {
  const { stack } = createConfiguredStack();
  stack.setAnchor('work', { pos: { x: 0, y: 64, z: 0 }, radius: 10, dimension: 'overworld', worldProfile: 'local' });
  stack.registerRule({
    id: 'eat_gap',
    tier: AUTONOMY_TIERS.BODY_MAINTENANCE,
    evaluate: (obs) => obs.eatRule ?? null,
  });
  stack.registerRule({
    id: 'idle_pickup',
    tier: AUTONOMY_TIERS.IDLE_AUTONOMY,
    evaluate: (obs) => obs.pickupRule ?? null,
  });

  // 1. In an RPC gap (activeSlotTier null, foregroundActive true), tier-60 never wins and never arms _returnIntent.
  const gapPickup = stack.evaluate({
    epoch: 1,
    stopGeneration: 0,
    sampleAt: 5000,
    foregroundActive: true,
    obs: {
      pos: { x: 25, y: 64, z: 0 },
      threats: [],
      dimension: 'overworld',
      profile: 'local',
      pickupRule: { id: 'mc.move', args: { entityId: 77, route: 'safe' }, targetId: 77, ruleId: 'idle_pickup' },
    },
  });
  assert.equal(gapPickup.accepted, false);
  assert.equal(gapPickup.reason, 'foreground_reserved');
  assert.equal(stack._returnIntent, null);

  // Non-urgent BODY_MAINTENANCE cannot run in foreground RPC gap; urgent: true CAN.
  const nonUrgentGap = stack.evaluate({
    epoch: 1,
    stopGeneration: 0,
    sampleAt: 5050,
    foregroundActive: true,
    obs: {
      eatRule: { id: 'mc.use', args: { via: 'held', gesture: 'hold', holdMs: 1800, held: 'bread' }, urgent: false },
      threatSample: { hp: 18, food: 14, threats: [], damageWindow: { totalLoss: 0 } },
    },
  });
  assert.equal(nonUrgentGap.accepted, false);
  assert.equal(nonUrgentGap.reason, 'non_urgent_maintenance');

  const urgentGap = stack.evaluate({
    epoch: 1,
    stopGeneration: 0,
    sampleAt: 5080,
    foregroundActive: true,
    obs: {
      eatRule: { id: 'mc.use', args: { via: 'held', gesture: 'hold', holdMs: 1800, held: 'bread' }, urgent: true },
      threatSample: { hp: 10, food: 4, threats: [], damageWindow: { totalLoss: 2 } },
    },
  });
  assert.equal(urgentGap.accepted, true);
  assert.equal(urgentGap.proposal.tier, AUTONOMY_TIERS.BODY_MAINTENANCE);

  // 2. Failed idle_pickup records drop backoff without setting _blockedReturn, and resets on moved loot or a changed approach, increased capacity, or expiry.
  const rec = stack.recordReflexOutcome({
    id: 'mc.move',
    ruleId: 'idle_pickup',
    tier: AUTONOMY_TIERS.IDLE_AUTONOMY,
    targetId: 77,
    dropPos: { x: 2.5, y: 64, z: 0.5 },
    emptySlots: 5,
    sectionRev: 10,
    epoch: 1,
    stopGeneration: 0,
    now: 6000,
    status: 'blocked',
    reason: 'no_path',
    args: { entityId: 77, route: 'safe' },
  });
  assert.equal(rec.recorded, true);
  assert.equal(rec.kind, 'idle_pickup');
  assert.equal(stack._blockedReturn, null);

  const backedOff = stack.evaluate({
    epoch: 1,
    stopGeneration: 0,
    sampleAt: 7500,
    obs: {
      sectionRev: 10,
      emptySlots: 5,
      pickupRule: {
        id: 'mc.move',
        args: { entityId: 77, route: 'safe' },
        targetId: 77,
        dropPos: { x: 2.55, y: 64, z: 0.5 },
        emptySlots: 5,
        ruleId: 'idle_pickup',
      },
    },
  });
  assert.equal(backedOff.accepted, false);
  assert.equal(backedOff.reason, 'drop_backed_off');

  // Drop moved > 0.35m unlocks immediately.
  const movedUnlock = stack.evaluate({
    epoch: 1,
    stopGeneration: 0,
    sampleAt: 8000,
    obs: {
      sectionRev: 10,
      emptySlots: 5,
      pickupRule: {
        id: 'mc.move',
        args: { entityId: 77, route: 'safe' },
        targetId: 77,
        dropPos: { x: 3.1, y: 64, z: 0.5 },
        emptySlots: 5,
        ruleId: 'idle_pickup',
      },
    },
  });
  assert.equal(movedUnlock.accepted, true);

  // Re-block and verify 5s cooldown expiry unlocks.
  stack.recordReflexOutcome({
    id: 'mc.move',
    ruleId: 'idle_pickup',
    tier: AUTONOMY_TIERS.IDLE_AUTONOMY,
    targetId: 77,
    dropPos: { x: 3.1, y: 64, z: 0.5 },
    emptySlots: 5,
    sectionRev: 10,
    epoch: 1,
    stopGeneration: 0,
    now: 11000,
    status: 'blocked',
    reason: 'timeout',
    args: { entityId: 77, route: 'safe' },
  });
  assert.equal(stack.isDropBackedOff({ dropId: 77, dropPos: { x: 3.1, y: 64, z: 0.5 }, emptySlots: 5, sectionRev: 10, epoch: 1, stopGeneration: 0, now: 12500 }), true);
  assert.equal(stack.isDropBackedOff({ dropId: 77, dropPos: { x: 3.1, y: 64, z: 0.5 }, emptySlots: 5, sectionRev: 10, epoch: 1, stopGeneration: 0, now: 16100 }), false);
});

test('W1-B: isOwnerStopPhrase handles standalone, compound imperatives, negations, weather/nouns, and past-tense questions', () => {
  // Empty / non-string -> false
  for (const val of ['', '   ', '\t\n', null, undefined, 0, 123, {}, []]) {
    assert.equal(isOwnerStopPhrase(val), false, `expected false for ${JSON.stringify(val)}`);
  }

  // Standalone CN/EN stop phrases
  for (const phrase of [
    '停', '停下', '停一下', '停止', '停手', '别动', '住手', '别挖了', '别走了',
    '别干了', '别弄了', '别打了', '别砍了', '别动了', '先停', '快停', '暂停', '取消', '算了',
    'stop', 'Stop!', 'halt', 'freeze', 'wait', 'hold on', 'HOLD ON!', 'pause', 'cancel',
  ]) {
    assert.equal(isOwnerStopPhrase(phrase), true, `expected standalone true for "${phrase}"`);
  }

  // Compound imperatives
  for (const phrase of [
    '先停一下过来',
    '先停，看我这',
    '停一下帮我看看',
    '别挖了，跟我来',
    '别打了先退',
    '住手，快回来',
    'stop mining and come here',
    'stop, look at this',
    'hold on come here',
    'hold on, look at this',
    'wait, come here',
    '等一下，过来',
    'halt and come back',
  ]) {
    assert.equal(isOwnerStopPhrase(phrase), true, `expected compound true for "${phrase}"`);
  }

  // Negations, weather/idioms/non-bot nouns, strict non-stop uses, and past-tense questions -> false
  for (const phrase of [
    '别停', '不要停', '不用停', '先别停', '别停继续挖', '不要停下来',
    "don't stop", 'do not stop', 'please do not stop', 'never stop mining',
    '停雨', '停雨了', '雨停', '雨停了', '停风', '风停', '停水', '停电',
    '停火', '停课', '停工', '停工了', '停工！', '停车场', '暂停键',
    '停在箱子旁等会拿东西', '等一下去挖矿', 'wait for me', 'wait until morning', 'hold on to the sword',
    '你为什么停了', '怎么停了', '停了吗', '停下来了吗', 'why did you stop', 'why did you stop?', 'did you stop?', 'stop?',
  ]) {
    assert.equal(isOwnerStopPhrase(phrase), false, `expected false for "${phrase}"`);
  }
});

test('W1-B: StopLatch 2-axis authority, cancelTask, lifecycle preservation, and resumeAutonomy lastStopAt fence', () => {
  const latch = new StopLatch({ clock: () => 500 });
  assert.deepEqual(latch.snapshot(), {
    autonomyMode: 'active',
    haltOrigin: 'none',
    haltQuerySeq: null,
    lastStopAt: 0,
    stopGeneration: 0,
    halted: false,
    haltedAt: null,
    cognitiveAllowed: true,
  });

  // 1. Targeted cancelTask bumps stopGeneration and lastStopAt without halting
  const cancelGen = latch.cancelTask(800);
  assert.equal(cancelGen, 1);
  assert.equal(latch.halted, false);
  assert.equal(latch.autonomyMode, 'active');
  assert.equal(latch.haltOrigin, 'none');
  assert.equal(latch.haltedAt, null);
  assert.equal(latch.lastStopAt, 800);

  const stack = new AutonomyStack({ stopLatch: latch, epoch: 1 });
  stack.ensureSlotRules();
  const staleCancelObs = stack.evaluate({
    epoch: 1,
    stopGeneration: cancelGen,
    sampleAt: 799,
    obs: new Map([[AUTONOMY_TIERS.IDLE_AUTONOMY, { id: 'mc.look', args: { entityId: 1 } }]]),
  });
  assert.equal(staleCancelObs.accepted, false);
  assert.equal(staleCancelObs.reason, 'pre_stop_sample');

  const freshCancelObs = stack.evaluate({
    epoch: 1,
    stopGeneration: cancelGen,
    sampleAt: 800,
    obs: new Map([[AUTONOMY_TIERS.IDLE_AUTONOMY, { id: 'mc.look', args: { entityId: 1 } }]]),
  });
  assert.equal(freshCancelObs.accepted, true);

  // 2. Owner chat stop sets 2-axis origin + querySeq + halted state
  const stopGen = latch.stop(1000, { origin: 'owner_chat', querySeq: 42 });
  assert.equal(stopGen, 2);
  assert.deepEqual(latch.snapshot(), {
    autonomyMode: 'halted',
    haltOrigin: 'owner_chat',
    haltQuerySeq: 42,
    lastStopAt: 1000,
    stopGeneration: 2,
    halted: true,
    haltedAt: 1000,
    cognitiveAllowed: false,
  });

  // 3. cancelTask while halted preserves halted + haltedAt while advancing stopGen & lastStopAt
  const cancelDuringHalt = latch.cancelTask(1200);
  assert.equal(cancelDuringHalt, 3);
  assert.equal(latch.halted, true);
  assert.equal(latch.haltedAt, 1000);
  assert.equal(latch.lastStopAt, 1200);

  // 4. onLifecycle never clears halted and updates lastStopAt when timestamp given
  latch.onLifecycle('death', 1300);
  latch.onLifecycle('respawn');
  assert.equal(latch.halted, true);
  assert.equal(latch.lastStopAt, 1300);

  // 5. allowCognitiveTask keeps halted = true, then resumeAutonomy clears halted/origin/querySeq/haltedAt but preserves lastStopAt
  latch.allowCognitiveTask();
  assert.equal(latch.halted, true);
  assert.equal(latch.cognitiveAllowed, true);

  latch.resumeAutonomy();
  assert.deepEqual(latch.snapshot(), {
    autonomyMode: 'active',
    haltOrigin: 'none',
    haltQuerySeq: null,
    lastStopAt: 1300,
    stopGeneration: 3,
    halted: false,
    haltedAt: null,
    cognitiveAllowed: true,
  });

  // Pre-stop observation (sampleAt < lastStopAt) is STILL rejected after resumeAutonomy()
  const preResumeStale = stack.evaluate({
    epoch: 1,
    stopGeneration: 3,
    sampleAt: 1299,
    obs: new Map([[AUTONOMY_TIERS.IDLE_AUTONOMY, { id: 'mc.look', args: { entityId: 1 } }]]),
  });
  assert.equal(preResumeStale.accepted, false);
  assert.equal(preResumeStale.reason, 'pre_stop_sample');
});

test('W1-B: slot rules are idempotent; retreat backoff is separate from combat reachability and the leash', () => {
  const latch = new StopLatch();
  const stack = new AutonomyStack({ stopLatch: latch, epoch: 1, worldProfile: 'local', dimension: 'overworld' });
  stack.ensureSlotRules();
  const initialCount = stack._rules.length;
  assert.equal(initialCount, Object.keys(AUTONOMY_TIERS).length);
  assert.deepEqual(
    stack._rules.map((r) => r.id),
    Object.values(AUTONOMY_TIERS).sort((a, b) => a - b).map((t) => `slot_${t}`)
  );

  // Idempotent re-call adds zero duplicates and handles plain-object obs safely
  stack.ensureSlotRules();
  assert.equal(stack._rules.length, initialCount);
  assert.equal(stack.evaluate({ epoch: 1, stopGeneration: 0, sampleAt: 100, obs: { plain: true } }).accepted, false);

  // ReflexScheduler uses ensureSlotRules() identically
  const scheduler = new ReflexScheduler(1);
  assert.equal(scheduler.stack._rules.length, Object.keys(AUTONOMY_TIERS).length);
  assert.ok(scheduler.stack._rules.every((r) => r.id.startsWith('slot_')));

  // Reachability rejection also applies to a manually registered combat rule.
  stack.registerRule({
    id: 'extra_combat_rule',
    tier: AUTONOMY_TIERS.COMBAT_DEFENSE,
    evaluate: (obs) => obs.get?.('extra_combat') ?? null,
  });

  const z1 = {
    id: 41,
    spawnKey: '41:z1',
    name: 'zombie',
    type: 'hostile',
    pos: { x: 3.5, y: 112, z: 0.5 },
    geometry: { distance: 3.6, centerDistance: 3.6, visible: true, reachDistance: 3.4 },
    reachDistance: 3.4,
    hasLineOfSight: true,
    lastDamageAt: 950,
  };
  const z2 = {
    id: 42,
    spawnKey: '42:z2',
    name: 'zombie',
    type: 'hostile',
    pos: { x: 4.5, y: 112, z: 0.5 },
    geometry: { distance: 4.5, centerDistance: 4.5, visible: true, reachDistance: 4.2 },
    reachDistance: 4.2,
    hasLineOfSight: true,
    lastDamageAt: null,
  };

  // An old blocked retreat does not suppress the current encounter.
  stack.recordRetreatOutcome({ route: 'safe', reached: false, pos: { x: 0.5, y: 110, z: 0.5 }, sectionRev: 3, epoch: 1, now: 950 });
  stack.recordRetreatOutcome({ route: 'wilderness', reached: false, pos: { x: 0.5, y: 110, z: 0.5 }, sectionRev: 3, epoch: 1, now: 960 });
  assert.equal(stack.isRetreatSuppressed({ x: 0.5, y: 110, z: 0.5 }, 3, 1, 1000), true);
  assert.equal(stack.isRetreatSuppressed({ x: 1.5, y: 110, z: 0.5 }, 3, 1, 1000), false);
  assert.equal(stack.isRetreatSuppressed({ x: 0.5, y: 110, z: 0.5 }, 3, 1, 5000), false);

  const escObs = new Map();
  escObs.set(AUTONOMY_TIERS.COMBAT_DEFENSE, { id: 'mc.attack', args: { target: 'zombie' }, targetId: 41, target: 'zombie' });
  escObs.set('extra_combat', { id: 'mc.attack', args: { target: 'zombie' }, targetId: 42, target: 'zombie' });
  escObs.threatSample = buildThreatSample({
    scope: { epoch: 1, dimension: 'overworld', sectionRev: 3 },
    sampleAt: 1000,
    stopGeneration: 0,
    pos: { x: 0.5, y: 110, z: 0.5 },
    hp: 18,
    food: 16,
    equipment: { hand: 'iron_sword', torso: 'iron_chestplate', legs: 'iron_leggings' },
    damageWindow: { windowMs: 10_000, totalLoss: 4, lastDamageAt: 950, events: [{ at: 950, amount: 4 }] },
    threats: [z1, z2],
  });
  const fight = stack.evaluate({ obs: escObs, epoch: 1, stopGeneration: 0, sampleAt: 1000 });
  assert.equal(fight.accepted, true);
  assert.equal(fight.proposal.tier, AUTONOMY_TIERS.COMBAT_DEFENSE);

  // Cached unreachable suppression strips ALL matching COMBAT_DEFENSE candidates
  stack.recordRetreatOutcome({ reached: true, epoch: 1 });
  const suppressObs = new Map();
  suppressObs.set(AUTONOMY_TIERS.COMBAT_DEFENSE, { id: 'mc.attack', args: { target: 'zombie' }, targetId: 41, target: 'zombie' });
  suppressObs.set('extra_combat', { id: 'mc.attack', args: { target: 'zombie' }, target: 'zombie' });
  suppressObs.approachResult = { reached: false, reason: 'no_stance', target: z1, targetPos: z1.pos };
  suppressObs.sectionRev = 3;
  suppressObs.threatSample = buildThreatSample({
    scope: { epoch: 1, dimension: 'overworld', sectionRev: 3 },
    sampleAt: 6000,
    stopGeneration: 0,
    pos: { x: 0.5, y: 110, z: 0.5 },
    hp: 20,
    food: 20,
    equipment: { hand: 'iron_sword', torso: 'iron_chestplate' },
    threats: [{ ...z1, lastDamageAt: null }],
  });
  const suppressedAll = stack.evaluate({ obs: suppressObs, epoch: 1, stopGeneration: 0, sampleAt: 6000 });
  assert.equal(suppressedAll.accepted, false);
  assert.equal(suppressedAll.reason, 'target_cached_unreachable');
  assert.equal(suppressedAll.rejected.filter((r) => r.reason === 'target_cached_unreachable').length, 2);

  // bypassWorkLeash on THREAT_RESPONSE bypasses work leash, still respects base leash, and arms _returnIntent
  const leashStack = new AutonomyStack({ stopLatch: new StopLatch(), epoch: 1, worldProfile: 'local', dimension: 'overworld' });
  leashStack.ensureSlotRules();
  leashStack.setAnchor('work', { pos: { x: 0, y: 64, z: 0 }, radius: 10, dimension: 'overworld', worldProfile: 'local' });

  const workOutObs = new Map();
  workOutObs.set(AUTONOMY_TIERS.THREAT_RESPONSE, {
    id: 'mc.move',
    args: { awayFrom: { x: 6, y: 64, z: 0 }, distance: 10, route: 'safe' },
    safeOnly: true,
    bypassWorkLeash: true,
  });
  workOutObs.pos = { x: 8, y: 64, z: 0 };
  workOutObs.dimension = 'overworld';
  workOutObs.profile = 'local';

  const bypassed = leashStack.evaluate({ epoch: 1, stopGeneration: 0, sampleAt: 7000, obs: workOutObs });
  assert.equal(bypassed.accepted, true);
  assert.equal(bypassed.proposal.tier, AUTONOMY_TIERS.THREAT_RESPONSE);
  assert.ok(leashStack._returnIntent);
  assert.equal(leashStack._returnIntent.anchorKind, 'work');

  // COMBAT_DEFENSE must NOT bypass work leash even if bypassWorkLeash: true is set
  const combatBypassObs = new Map();
  combatBypassObs.set(AUTONOMY_TIERS.COMBAT_DEFENSE, {
    id: 'mc.attack',
    args: { target: 'zombie' },
    targetPos: { x: 25, y: 64, z: 0 },
    bypassWorkLeash: true,
  });
  combatBypassObs.pos = { x: 8, y: 64, z: 0 };
  combatBypassObs.dimension = 'overworld';
  combatBypassObs.profile = 'local';
  const combatBlocked = leashStack.evaluate({ epoch: 1, stopGeneration: 0, sampleAt: 7100, obs: combatBypassObs });
  assert.equal(combatBlocked.accepted, false);
  assert.equal(combatBlocked.reason, 'leash_exceeded');

  // Base leash still constrains THREAT_RESPONSE even with bypassWorkLeash: true
  leashStack.setAnchor('base', { pos: { x: 0, y: 64, z: 0 }, radius: 15, dimension: 'overworld', worldProfile: 'local' });
  const baseExceeded = leashStack.evaluate({ epoch: 1, stopGeneration: 0, sampleAt: 7200, obs: workOutObs });
  assert.equal(baseExceeded.accepted, false);
  assert.equal(baseExceeded.reason, 'leash_exceeded');
});

test('W1-B: BodyPortBase fall-water preempt gate, mc.observe containers, and default knownContainers/bedWorks/express', async () => {
  const body = new FakeBodyAdapter();
  body.connect('local', 1);
  const stop = new StopLatch();
  const arbiter = new ActionArbiter(body);

  let preemptCalls = [];
  body.bindFallWaterArbiter(arbiter, stop, { onPreempt: (ctx) => { preemptCalls.push(ctx); return 'preempted'; } });

  // Gate off: fallWaterReflex=false
  const fgLease = arbiter.acquire('job-1', 1, AUTONOMY_TIERS.COGNITIVE_TASK);
  assert.equal(body.requestFallWaterPreempt({ reason: 'fall' }), false);

  // Gate on: fallWaterReflex=true + active preemptible lease
  body.setAutonomyPolicy({ fallWaterReflex: true });
  assert.equal(body.requestFallWaterPreempt({ reason: 'fall' }), 'preempted');
  assert.deepEqual(preemptCalls, [{ reason: 'fall' }]);

  // Blocked when stopLatch halted
  stop.stop(100);
  assert.equal(body.requestFallWaterPreempt({ reason: 'halted' }), false);
  stop.resumeAutonomy();

  // Blocked when nonPreemptible or no lease or dirty
  arbiter.release(fgLease);
  assert.equal(body.requestFallWaterPreempt({ reason: 'no_lease' }), false);

  const vitalLease = arbiter.acquire('vital', 1, AUTONOMY_TIERS.VITAL_ESCAPE, { nonPreemptible: true });
  assert.equal(body.requestFallWaterPreempt({ reason: 'vital' }), false);
  arbiter.release(vitalLease);

  const fgLease2 = arbiter.acquire('job-2', 1, AUTONOMY_TIERS.COGNITIVE_TASK);
  arbiter.dirty = true;
  assert.equal(body.requestFallWaterPreempt({ reason: 'dirty' }), false);
  arbiter.dirty = false;
  arbiter.release(fgLease2);

  // Default methods and mc.observe({ what: 'containers' })
  const base = new BodyPort();
  assert.deepEqual(base.knownContainers(16), []);
  assert.equal(base.bedWorks(), true);
  assert.equal(base.express('nod', { times: 2 }), false);

  assert.deepEqual(body.knownContainers(16), []);
  assert.equal(body.bedWorks(), true);
  body.worldDimension = 'the_nether';
  assert.equal(body.bedWorks(), false);
  body.worldDimension = 'overworld';

  const ctx = { epoch: 1, guard() {} };
  const obsContainers = await body.execute('mc.observe', { what: 'containers' }, ctx);
  assert.deepEqual(obsContainers, { containers: [] });

  body.knownContainers = () => [{ pos: { x: 2, y: 64, z: 0 }, block: 'chest', items: [{ name: 'oak_log', count: 4 }] }];
  const obsPopulated = await body.execute('mc.observe', { what: 'containers', radius: 12 }, ctx);
  assert.deepEqual(obsPopulated, {
    containers: [{ pos: { x: 2, y: 64, z: 0 }, block: 'chest', items: [{ name: 'oak_log', count: 4 }] }],
  });
});

test('P1-1: StopLatch.stop(tool_stop) preserves unacknowledged owner_chat haltOrigin and haltQuerySeq', () => {
  const latch = new StopLatch({ clock: () => 100 });
  const gen1 = latch.stop(1000, { origin: 'owner_chat', querySeq: 42 });
  assert.equal(gen1, 1);
  assert.equal(latch.halted, true);
  assert.equal(latch.haltOrigin, 'owner_chat');
  assert.equal(latch.haltQuerySeq, 42);

  // Follow-up global tool_stop must bump stopGeneration and lastStopAt WITHOUT erasing the owner fence.
  const gen2 = latch.stop(1500, { origin: 'tool_stop' });
  assert.equal(gen2, 2);
  assert.equal(latch.halted, true);
  assert.equal(latch.haltOrigin, 'owner_chat');
  assert.equal(latch.haltQuerySeq, 42);
  assert.equal(latch.lastStopAt, 1500);
  assert.equal(latch.haltedAt, 1500);
  assert.equal(latch.cognitiveAllowed, false);

  // Default stop() without options also preserves the owner fence.
  const gen3 = latch.stop(1600);
  assert.equal(gen3, 3);
  assert.equal(latch.haltOrigin, 'owner_chat');
  assert.equal(latch.haltQuerySeq, 42);

  // A newer owner_chat stop advances haltQuerySeq.
  const gen4 = latch.stop(1700, { origin: 'owner_chat', querySeq: 99 });
  assert.equal(gen4, 4);
  assert.equal(latch.haltOrigin, 'owner_chat');
  assert.equal(latch.haltQuerySeq, 99);

  // Resuming autonomy clears the fence; a later tool_stop starts fresh with origin='tool_stop'.
  latch.resumeAutonomy();
  assert.equal(latch.halted, false);
  assert.equal(latch.haltOrigin, 'none');
  assert.equal(latch.haltQuerySeq, null);

  const gen5 = latch.stop(1800, { origin: 'tool_stop' });
  assert.equal(gen5, 5);
  assert.equal(latch.halted, true);
  assert.equal(latch.haltOrigin, 'tool_stop');
  assert.equal(latch.haltQuerySeq, null);
});

test('W1-E repro: Tier-60 mc.look({ entityId }) is not suppressed by drop backoff', () => {
  const { stack } = createConfiguredStack();
  stack.registerRule({
    id: 'idle_gaze_player',
    tier: AUTONOMY_TIERS.IDLE_AUTONOMY,
    evaluate: (obs) => obs.gaze ?? null,
  });

  stack.recordReflexOutcome({
    id: 'mc.move',
    ruleId: 'idle_pickup',
    tier: AUTONOMY_TIERS.IDLE_AUTONOMY,
    targetId: 77,
    dropPos: { x: 2.5, y: 64, z: 0.5 },
    emptySlots: 5,
    sectionRev: 10,
    epoch: 1,
    stopGeneration: 0,
    now: 1000,
    status: 'blocked',
    reason: 'no_path',
    args: { entityId: 77, route: 'safe' },
  });

  const gazeRes = stack.evaluate({
    epoch: 1,
    stopGeneration: 0,
    sampleAt: 2000,
    obs: {
      sectionRev: 10,
      emptySlots: 5,
      gaze: { id: 'mc.look', args: { entityId: 77 }, silent: true },
    },
  });
  assert.equal(gazeRes.accepted, true);
  assert.equal(gazeRes.proposal.id, 'mc.look');
});

test('W1-E repro: drowning vital escape and passive hostile sighting do not arm post_threat_return', () => {
  // 1. Drowning vital escape outside base anchor must NOT arm _returnIntent or emit post_threat_return
  {
    const { stack } = createConfiguredStack();
    stack.setAnchor('base', { pos: { x: 0, y: 64, z: 0 }, radius: 10, dimension: 'overworld', worldProfile: 'local' });
    const drownEval = stack.evaluate({
      epoch: 1,
      stopGeneration: 0,
      sampleAt: 1000,
      obs: {
        pos: { x: 20, y: 60, z: 0 },
        vital: { hazard: 'drowning', safeOnly: true },
        dimension: 'overworld',
        profile: 'local',
      },
    });
    assert.equal(drownEval.accepted, true);
    assert.equal(drownEval.proposal.hazard, 'drowning');
    assert.equal(stack._returnIntent, null);

    const afterDrown = stack.evaluate({
      epoch: 1,
      stopGeneration: 0,
      sampleAt: 4000,
      obs: { pos: { x: 20, y: 64, z: 0 }, threats: [], dimension: 'overworld', profile: 'local' },
    });
    assert.equal(afterDrown.accepted, false);
    assert.equal(stack._returnIntent, null);
  }

  // 2. Passive hostile sighting (no combat/retreat reflex accepted, no damage) must NOT arm _returnIntent
  {
    const { stack } = createConfiguredStack();
    stack.setAnchor('base', { pos: { x: 0, y: 64, z: 0 }, radius: 10, dimension: 'overworld', worldProfile: 'local' });
    const passiveSample = buildThreatSample({
      scope: { epoch: 1, dimension: 'overworld', profile: 'local', sectionRev: 1 },
      sampleAt: 1000,
      pos: { x: 20, y: 64, z: 0 },
      threats: [{ id: 91, name: 'zombie', type: 'hostile', pos: { x: 32, y: 64, z: 0 }, reachDistance: 12 }],
    });
    const passiveEval = stack.evaluate({
      epoch: 1,
      stopGeneration: 0,
      sampleAt: 1000,
      obs: { pos: { x: 20, y: 64, z: 0 }, dimension: 'overworld', profile: 'local', threatSample: passiveSample },
    });
    assert.equal(passiveEval.accepted, false);
    assert.equal(stack._returnIntent, null);

    const afterPassive = stack.evaluate({
      epoch: 1,
      stopGeneration: 0,
      sampleAt: 4000,
      obs: { pos: { x: 20, y: 64, z: 0 }, threats: [], dimension: 'overworld', profile: 'local' },
    });
    assert.equal(afterPassive.accepted, false);
    assert.equal(stack._returnIntent, null);
  }
});

test('W1-E repro: localSectionRev isolates drop/return/retreat backoffs from distant global sectionRev bumps and resolveVitalExit unifies exit resolution', () => {
  const { stack } = createConfiguredStack();
  stack.setAnchor('base', { pos: { x: 0, y: 64, z: 0 }, radius: 10, dimension: 'overworld', worldProfile: 'local' });

  // 1. Neither global nor local section revisions invalidate the drop's approach evidence.
  stack.recordReflexOutcome({
    id: 'mc.move',
    ruleId: 'idle_pickup',
    tier: AUTONOMY_TIERS.IDLE_AUTONOMY,
    targetId: 77,
    dropPos: { x: 2.5, y: 64, z: 0.5 },
    emptySlots: 5,
    localSectionRev: 3,
    sectionRev: 10,
    epoch: 1,
    stopGeneration: 0,
    now: 1000,
    status: 'blocked',
    args: { entityId: 77, route: 'safe' },
  });
  assert.equal(
    stack.isDropBackedOff({ dropId: 77, dropPos: { x: 2.5, y: 64, z: 0.5 }, emptySlots: 5, localSectionRev: 3, sectionRev: 11, epoch: 1, stopGeneration: 0, now: 2000 }),
    true
  );
  assert.equal(
    stack.isDropBackedOff({ dropId: 77, dropPos: { x: 2.5, y: 64, z: 0.5 }, emptySlots: 5, localSectionRev: 4, sectionRev: 11, epoch: 1, stopGeneration: 0, now: 2000 }),
    true
  );

  // 2. Blocked return survives global sectionRev bump when localSectionRev stays unchanged
  stack.evaluatePostThreatReturn({ pos: { x: 20, y: 64, z: 0 }, sampleAt: 1000, inThreat: true, epoch: 1, stopGeneration: 0, dimension: 'overworld', profile: 'local' });
  stack.recordReflexOutcome({ action: 'mc.move', tier: AUTONOMY_TIERS.IDLE_AUTONOMY, status: 'blocked', pos: { x: 20, y: 64, z: 0 }, localSectionRev: 3, sectionRev: 10, now: 3000, epoch: 1, stopGeneration: 0 });
  assert.equal(
    stack.evaluatePostThreatReturn({ pos: { x: 20, y: 64, z: 0 }, sampleAt: 3200, threatClearedAt: 1000, localSectionRev: 3, sectionRev: 11, epoch: 1, stopGeneration: 0, dimension: 'overworld', profile: 'local' }),
    null
  );
  assert.equal(
    stack.evaluatePostThreatReturn({ pos: { x: 20, y: 64, z: 0 }, sampleAt: 3200, threatClearedAt: 1000, localSectionRev: 4, sectionRev: 11, epoch: 1, stopGeneration: 0, dimension: 'overworld', profile: 'local' })?.id,
    'mc.move'
  );

  // 3. Retreat block survives global sectionRev bump when localSectionRev stays unchanged
  stack.registerRule({
    id: 'retreat_test',
    tier: AUTONOMY_TIERS.THREAT_RESPONSE,
    evaluate: (obs) => obs.retreat ?? null,
  });
  stack.recordRetreatOutcome({ route: 'safe', reached: false, pos: { x: 0.5, y: 64, z: 0.5 }, localSectionRev: 3, sectionRev: 10, epoch: 1, now: 4000 });
  stack.recordRetreatOutcome({ route: 'wilderness', reached: false, pos: { x: 0.5, y: 64, z: 0.5 }, localSectionRev: 3, sectionRev: 10, epoch: 1, now: 4050 });
  const retreatSupp = stack.evaluate({
    epoch: 1,
    stopGeneration: 0,
    sampleAt: 4100,
    obs: {
      pos: { x: 0.5, y: 64, z: 0.5 },
      localSectionRev: 3,
      sectionRev: 11,
      retreat: { id: 'mc.move', args: { awayFrom: { x: 5, y: 64, z: 0 }, distance: 8, route: 'safe' }, safeOnly: true },
    },
  });
  assert.equal(retreatSupp.accepted, false);
  assert.equal(retreatSupp.reason, 'retreat_blocked_backoff');

  // 4. Public resolveVitalExit selects non-backed-off alternateExit, returns null when exhausted, and clears other hazards
  assert.equal(typeof stack.resolveVitalExit, 'function');
  stack.recordReflexOutcome({
    action: 'mc.move',
    tier: AUTONOMY_TIERS.VITAL_ESCAPE,
    status: 'blocked',
    hazard: 'drowning',
    regionKey: '0,16,0',
    exitKey: '1,64,0',
    stateSig: 'rev:3:flow:0',
    now: 5000,
    epoch: 1,
    stopGeneration: 0,
  });
  const switched = stack.resolveVitalExit({
    tier: AUTONOMY_TIERS.VITAL_ESCAPE,
    id: 'mc.move',
    args: { to: { x: 1, y: 64, z: 0 }, route: 'safe' },
    hazard: 'drowning',
    regionKey: '0,16,0',
    exitKey: '1,64,0',
    stateSig: 'rev:3:flow:0',
    alternateExits: [{ pos: { x: 4, y: 64, z: 0 }, exitKey: '4,64,0', regionKey: '0,16,0', stateSig: 'rev:3:flow:0' }],
    epoch: 1,
  }, { now: 5100 });
  assert.equal(switched?.args?.to?.x, 4);

  const exhausted = stack.resolveVitalExit({
    tier: AUTONOMY_TIERS.VITAL_ESCAPE,
    id: 'mc.move',
    args: { to: { x: 1, y: 64, z: 0 }, route: 'safe' },
    hazard: 'drowning',
    regionKey: '0,16,0',
    exitKey: '1,64,0',
    stateSig: 'rev:3:flow:0',
    epoch: 1,
  }, { now: 5100 });
  assert.equal(exhausted, null);

  // Switching hazard via resolveVitalExit clears prior hazard backoffs and passes non-VITAL_ESCAPE through
  const lavaSwitched = stack.resolveVitalExit({
    tier: AUTONOMY_TIERS.VITAL_ESCAPE,
    id: 'mc.move',
    args: { to: { x: 1, y: 64, z: 0 }, route: 'safe' },
    hazard: 'lava',
    regionKey: '0,16,0',
    exitKey: '1,64,0',
    stateSig: 'rev:3:flow:0',
    epoch: 1,
  }, { now: 5150 });
  assert.equal(lavaSwitched?.hazard, 'lava');
  assert.equal(stack._vitalExitBackoffs.size, 0);

  const nonVital = { tier: AUTONOMY_TIERS.IDLE_AUTONOMY, id: 'mc.look', args: { entityId: 1 } };
  assert.equal(stack.resolveVitalExit(nonVital, { now: 5150 }), nonVital);
});

test('F2 repro (Task 2): DamageWindowTracker lastNonDrowningDamageAt & drowning damage does not arm post_threat_return', () => {
  // 1. DamageWindowTracker tracks cause and exposes lastNonDrowningDamageAt
  const tracker = new DamageWindowTracker({ windowMs: 10_000 });
  tracker.reset(20, 0);
  tracker.recordSample(18, 0, 1000, null, 'drowning');
  const snapDrownOnly = tracker.snapshot(1100);
  assert.equal(snapDrownOnly.totalLoss, 2);
  assert.equal(snapDrownOnly.lastDamageAt, 1000);
  assert.equal(snapDrownOnly.lastNonDrowningDamageAt, null);
  assert.equal(snapDrownOnly.events[0].cause, 'drowning');

  // Non-drowning combat damage sets lastNonDrowningDamageAt
  tracker.recordSample(15, 0, 1200, 42, null);
  const snapMixed = tracker.snapshot(1300);
  assert.equal(snapMixed.lastDamageAt, 1200);
  assert.equal(snapMixed.lastNonDrowningDamageAt, 1200);

  // 2. Real DamageWindowTracker snapshot with drowning-only loss does NOT arm post_threat_return
  {
    const { stack } = createConfiguredStack();
    stack.setAnchor('base', { pos: { x: 0, y: 64, z: 0 }, radius: 10, dimension: 'overworld', worldProfile: 'local' });
    const dwTracker = new DamageWindowTracker({ windowMs: 10_000 });
    dwTracker.reset(20, 0);
    dwTracker.recordSample(18, 0, 1000, null, 'drowning');
    const drownObs = {
      pos: { x: 20, y: 62, z: 0 },
      vital: { hazard: 'drowning', safeOnly: true },
      dimension: 'overworld',
      profile: 'local',
      threatSample: buildThreatSample({
        scope: { epoch: 1, dimension: 'overworld', profile: 'local', sectionRev: 1 },
        sampleAt: 1050,
        pos: { x: 20, y: 62, z: 0 },
        hp: 18,
        damageWindow: dwTracker.snapshot(1050),
        threats: [],
      }),
    };
    const esc = stack.evaluate({ epoch: 1, stopGeneration: 0, sampleAt: 1050, obs: drownObs });
    assert.equal(esc.accepted, true);
    assert.equal(esc.proposal.hazard, 'drowning');
    assert.equal(stack._returnIntent, null);

    // Immediately after surfacing (within 1500ms stableWindowMs of drowning tick), must NOT arm or fire post_threat_return
    const afterSurface = stack.evaluate({
      epoch: 1,
      stopGeneration: 0,
      sampleAt: 1300,
      obs: {
        pos: { x: 20, y: 64, z: 0 },
        dimension: 'overworld',
        profile: 'local',
        threatSample: buildThreatSample({
          scope: { epoch: 1, dimension: 'overworld', profile: 'local', sectionRev: 1 },
          sampleAt: 1300,
          pos: { x: 20, y: 64, z: 0 },
          hp: 18,
          damageWindow: dwTracker.snapshot(1300),
          threats: [],
        }),
      },
    });
    assert.equal(afterSurface.accepted, false);
    assert.equal(stack._returnIntent, null);

    // Subsequent combat damage DOES arm post_threat_return and fire after stableWindowMs
    dwTracker.recordSample(14, 0, 2000, 77, null);
    const combatCheck = stack.evaluate({
      epoch: 1,
      stopGeneration: 0,
      sampleAt: 2100,
      obs: {
        pos: { x: 20, y: 64, z: 0 },
        dimension: 'overworld',
        profile: 'local',
        threatSample: buildThreatSample({
          scope: { epoch: 1, dimension: 'overworld', profile: 'local', sectionRev: 1 },
          sampleAt: 2100,
          pos: { x: 20, y: 64, z: 0 },
          hp: 14,
          damageWindow: dwTracker.snapshot(2100),
          threats: [],
        }),
      },
    });
    assert.equal(combatCheck.accepted, false);
    assert.ok(stack._returnIntent, 'combat damage must arm _returnIntent');

    const clearedFirst = stack.evaluate({
      epoch: 1,
      stopGeneration: 0,
      sampleAt: 3700,
      obs: {
        pos: { x: 20, y: 64, z: 0 },
        dimension: 'overworld',
        profile: 'local',
        threatSample: buildThreatSample({
          scope: { epoch: 1, dimension: 'overworld', profile: 'local', sectionRev: 1 },
          sampleAt: 3700,
          pos: { x: 20, y: 64, z: 0 },
          hp: 14,
          damageWindow: dwTracker.snapshot(3700),
          threats: [],
        }),
      },
    });
    assert.equal(clearedFirst.accepted, false);

    const cleared = stack.evaluate({
      epoch: 1,
      stopGeneration: 0,
      sampleAt: 5300,
      obs: {
        pos: { x: 20, y: 64, z: 0 },
        dimension: 'overworld',
        profile: 'local',
        threatSample: buildThreatSample({
          scope: { epoch: 1, dimension: 'overworld', profile: 'local', sectionRev: 1 },
          sampleAt: 5300,
          pos: { x: 20, y: 64, z: 0 },
          hp: 14,
          damageWindow: dwTracker.snapshot(5300),
          threats: [],
        }),
      },
    });
    assert.equal(cleared.accepted, true);
    assert.equal(cleared.proposal.ruleId, 'post_threat_return');
  }

  // 3. Legacy/mock damageWindow without lastNonDrowningDamageAt still suppresses post-drowning damage
  {
    const { stack } = createConfiguredStack();
    stack.setAnchor('base', { pos: { x: 0, y: 64, z: 0 }, radius: 10, dimension: 'overworld', worldProfile: 'local' });
    stack.evaluate({
      epoch: 1,
      stopGeneration: 0,
      sampleAt: 1000,
      obs: {
        pos: { x: 20, y: 62, z: 0 },
        vital: { hazard: 'drowning', safeOnly: true },
        dimension: 'overworld',
        profile: 'local',
        damageWindow: { windowMs: 10_000, totalLoss: 2, lastDamageAt: 1000, events: [{ at: 1000, amount: 2 }] },
      },
    });
    const afterMockDrown = stack.evaluate({
      epoch: 1,
      stopGeneration: 0,
      sampleAt: 1400,
      obs: {
        pos: { x: 20, y: 64, z: 0 },
        threats: [],
        dimension: 'overworld',
        profile: 'local',
        damageWindow: { windowMs: 10_000, totalLoss: 2, lastDamageAt: 1050, events: [{ at: 1050, amount: 2 }] },
      },
    });
    assert.equal(afterMockDrown.accepted, false);
    assert.equal(stack._returnIntent, null);

    // Explicit cause:'drowning' entries without lastNonDrowningDamageAt also suppress even after epoch/dimension reset
    stack.setEpoch(2);
    assert.equal(stack._lastDrowningVitalAt, null);
    const afterCauseOnly = stack.evaluate({
      epoch: 2,
      stopGeneration: 0,
      sampleAt: 2000,
      obs: {
        pos: { x: 20, y: 64, z: 0 },
        threats: [],
        dimension: 'the_nether',
        profile: 'local',
        damageWindow: { windowMs: 10_000, totalLoss: 2, lastDamageAt: 1900, events: [{ at: 1900, amount: 2, cause: 'drowning' }] },
      },
    });
    assert.equal(afterCauseOnly.accepted, false);
    assert.equal(stack._returnIntent, null);
  }
});

test('Stream F Red: AutonomyStack respawn readiness recovering/available, preempted outcome immunity, and combat eat stability', () => {
  // 1. Respawn readiness state: death/respawn -> recovering, preserves StopLatch halted/active untouched
  const latch = new StopLatch();
  const stack = new AutonomyStack({ stopLatch: latch, epoch: 1, worldProfile: 'local', dimension: 'overworld' });
  stack.ensureSlotRules();
  stack.setAnchor('base', { pos: { x: 0, y: 64, z: 0 }, radius: 16, dimension: 'overworld', worldProfile: 'local' });

  assert.equal(typeof stack.readinessState, 'function');
  assert.equal(typeof stack.snapshot, 'function');
  assert.equal(stack.readinessState(), 'available');
  assert.equal(stack.snapshot().readinessState, 'available');

  stack.setEpoch(2, 'death');
  assert.equal(stack.readinessState(), 'recovering');
  assert.equal(latch.halted, false);

  stack.setEpoch(3, 'respawn');
  assert.equal(stack.readinessState(), 'recovering');
  assert.equal(latch.halted, false);

  // Preserves halted=true across death/respawn without clearing or altering owner stop
  latch.stop(1000, { origin: 'owner_chat', querySeq: 7 });
  stack.setEpoch(4, 'respawn');
  assert.equal(stack.readinessState(), 'recovering');
  assert.equal(latch.halted, true);
  assert.equal(latch.haltOrigin, 'owner_chat');
  latch.resumeAutonomy();

  // 2. While recovering and under-geared, forbids ranged_rush / long idle_pickup / unguarded post_threat_return
  const recStack = new AutonomyStack({ stopLatch: new StopLatch(), epoch: 1, worldProfile: 'local', dimension: 'overworld' });
  recStack.ensureSlotRules();
  recStack.setAnchor('base', { pos: { x: 0, y: 64, z: 0 }, radius: 10, dimension: 'overworld', worldProfile: 'local' });
  recStack.setEpoch(2, 'respawn');

  const rushObs = new Map();
  rushObs.set(AUTONOMY_TIERS.COMBAT_DEFENSE, { id: 'mc.attack', targetId: 10, reason: 'ranged_rush', targetPos: { x: 12, y: 64, z: 0 }, args: { entityId: 10 } });
  rushObs.threatSample = buildThreatSample({
    scope: { epoch: 2, dimension: 'overworld', profile: 'local', sectionRev: 1 },
    sampleAt: 2000,
    pos: { x: 0.5, y: 64, z: 0.5 },
    hp: 20,
    equipment: {},
    threats: [{ id: 10, name: 'skeleton', type: 'hostile', pos: { x: 12, y: 64, z: 0.5 }, hasLineOfSight: true }],
  });
  const blockedRush = recStack.evaluate({ epoch: 2, stopGeneration: 0, sampleAt: 2000, obs: rushObs });
  assert.equal(blockedRush.proposal?.tier, AUTONOMY_TIERS.THREAT_RESPONSE);
  assert.equal(blockedRush.proposal.action, 'mc.move');
  assert.equal(blockedRush.proposal.reason, 'undergeared');

  // After breaking contact, equipment maintenance is allowed before readiness returns.
  const equipObs = new Map();
  equipObs.set(AUTONOMY_TIERS.BODY_MAINTENANCE, { id: 'mc.equip', args: { item: 'iron_chestplate', slot: 10, destination: 'torso' }, reason: 'equip_armor' });
  equipObs.threatSample = { ...rushObs.threatSample, threats: [] };
  const equipAllowed = recStack.evaluate({ epoch: 2, stopGeneration: 0, sampleAt: 2050, obs: equipObs });
  assert.equal(equipAllowed.accepted, true);
  assert.equal(equipAllowed.proposal.id, 'mc.equip');
  assert.equal(recStack.readinessState(), 'recovering');

  // Fresh survivable snapshot transitions recovering -> available
  const safeSample = buildThreatSample({
    scope: { epoch: 2, dimension: 'overworld', profile: 'local', sectionRev: 1 },
    sampleAt: 2200,
    pos: { x: 0.5, y: 64, z: 0.5 },
    hp: 20,
    equipment: { torso: 'iron_chestplate', offhand: 'shield' },
    shield: { equipped: true, raised: false },
    threats: [],
  });
  recStack.evaluate({ epoch: 2, stopGeneration: 0, sampleAt: 2200, obs: { pos: safeSample.pos, dimension: 'overworld', profile: 'local', threatSample: safeSample } });
  assert.equal(recStack.readinessState(), 'available');

  // 3. preempted: true in recordReflexOutcome never triggers 4-20s backoffs
  const preStack = new AutonomyStack({ stopLatch: new StopLatch(), epoch: 1, worldProfile: 'local', dimension: 'overworld' });
  preStack.ensureSlotRules();
  const preRes = preStack.recordReflexOutcome({
    action: 'mc.move',
    ruleId: 'idle_pickup',
    tier: AUTONOMY_TIERS.IDLE_AUTONOMY,
    targetId: 77,
    dropPos: { x: 2, y: 64, z: 0 },
    status: 'interrupted',
    preempted: true,
    pos: { x: 0.5, y: 64, z: 0.5 },
    epoch: 1,
    stopGeneration: 0,
    now: 3000,
    args: { entityId: 77, route: 'safe' },
  });
  assert.equal(preRes.preempted, true);
  assert.equal(preStack.isDropBackedOff({ dropId: 77, dropPos: { x: 2, y: 64, z: 0 }, epoch: 1, stopGeneration: 0, now: 3100 }), false);

  const preRetreat = preStack.recordReflexOutcome({
    action: 'mc.move',
    tier: AUTONOMY_TIERS.THREAT_RESPONSE,
    status: 'interrupted',
    preempted: true,
    pos: { x: 0.5, y: 64, z: 0.5 },
    epoch: 1,
    stopGeneration: 0,
    now: 3200,
    args: { awayFrom: { x: 5, y: 64, z: 0 }, route: 'wilderness' },
  });
  assert.equal(preRetreat.preempted, true);
  assert.equal(preStack.isRetreatSuppressed({ x: 0.5, y: 64, z: 0.5 }, 0, 1, 3300), false);

  // 4. Combat eating window stability: does not self-interrupt on same unchanged threat within 1600ms, preempts on fatal hazard or fusing creeper
  const eatStack = new AutonomyStack({ stopLatch: new StopLatch(), epoch: 1, worldProfile: 'local', dimension: 'overworld' });
  eatStack.ensureSlotRules();
  const rangedThreat = { id: 88, name: 'skeleton', type: 'hostile', pos: { x: 10, y: 64, z: 0 }, hasLineOfSight: false };
  const eatObs = new Map();
  eatObs.set(AUTONOMY_TIERS.BODY_MAINTENANCE, { id: 'mc.use', args: { via: 'held', gesture: 'hold', holdMs: 1800, held: 'cooked_beef' }, ruleId: 'reflex_eat', urgent: true });
  eatObs.threatSample = buildThreatSample({
    scope: { epoch: 1, dimension: 'overworld', profile: 'local', sectionRev: 1 },
    sampleAt: 4000,
    pos: { x: 0.5, y: 64, z: 0.5 },
    hp: 10,
    food: 10,
    threats: [rangedThreat],
  });
  const startedEat = eatStack.evaluate({ epoch: 1, stopGeneration: 0, sampleAt: 4000, obs: eatObs });
  assert.equal(startedEat.accepted, true);
  assert.equal(startedEat.proposal.ruleId, 'reflex_eat');

  // 600ms later, same unchanged threat proposing THREAT_RESPONSE must NOT interrupt the active eat window
  const midEatObs = new Map();
  midEatObs.set(AUTONOMY_TIERS.THREAT_RESPONSE, { id: 'mc.use', args: { via: 'held', hand: 'off', gesture: 'hold', holdMs: 700 }, targetId: 88, reason: 'ranged_shield_block' });
  midEatObs.threatSample = buildThreatSample({
    scope: { epoch: 1, dimension: 'overworld', profile: 'local', sectionRev: 1 },
    sampleAt: 4600,
    pos: { x: 0.5, y: 64, z: 0.5 },
    hp: 10,
    food: 10,
    threats: [rangedThreat],
  });
  const heldEat = eatStack.evaluate({ epoch: 1, stopGeneration: 0, sampleAt: 4600, obs: midEatObs, activeSlotTier: AUTONOMY_TIERS.BODY_MAINTENANCE });
  assert.equal(heldEat.accepted, false);

  // Fatal hazard (lava) MUST preempt immediately even mid-eat!
  const fatalObs = new Map();
  fatalObs.set(AUTONOMY_TIERS.VITAL_ESCAPE, { id: 'mc.move', args: { to: { x: 2, y: 64, z: 0 }, route: 'safe' }, hazard: 'lava', safeOnly: true });
  fatalObs.threatSample = midEatObs.threatSample;
  const preemptFatal = eatStack.evaluate({ epoch: 1, stopGeneration: 0, sampleAt: 4700, obs: fatalObs, activeSlotTier: AUTONOMY_TIERS.BODY_MAINTENANCE });
  assert.equal(preemptFatal.accepted, true);
  assert.equal(preemptFatal.proposal.tier, AUTONOMY_TIERS.VITAL_ESCAPE);

  // 5. A new lethal projectile and damage mid-eat allow the shield to take over.
  const burstStack = new AutonomyStack({ stopLatch: new StopLatch(), epoch: 1, worldProfile: 'local', dimension: 'overworld' });
  burstStack.ensureSlotRules();
  const skelThreat = { id: 89, name: 'skeleton', type: 'hostile', pos: { x: 10, y: 64, z: 0 }, hasLineOfSight: false };
  const startBurstEat = new Map();
  startBurstEat.set(AUTONOMY_TIERS.BODY_MAINTENANCE, { id: 'mc.use', args: { via: 'held', gesture: 'hold', holdMs: 1800, held: 'cooked_beef' }, ruleId: 'reflex_eat', urgent: true });
  startBurstEat.threatSample = buildThreatSample({
    scope: { epoch: 1, dimension: 'overworld', profile: 'local', sectionRev: 1 },
    sampleAt: 5000,
    pos: { x: 0.5, y: 64, z: 0.5 },
    hp: 10,
    food: 10,
    threats: [skelThreat],
  });
  assert.equal(burstStack.evaluate({ epoch: 1, stopGeneration: 0, sampleAt: 5000, obs: startBurstEat }).accepted, true);
  const dmgBurstObs = new Map();
  dmgBurstObs.threatSample = buildThreatSample({
    scope: { epoch: 1, dimension: 'overworld', profile: 'local', sectionRev: 1 },
    sampleAt: 5400,
    pos: { x: 0.5, y: 64, z: 0.5 },
    hp: 6,
    food: 10,
    shield: { equipped: true },
    projectiles: [{ name: 'trident', pos: { x: 2.5, y: 64.9, z: 0.5 }, velocity: { x: -1, y: 0, z: 0 }, shooterId: 89, blockable: true }],
    damageWindow: { windowMs: 10_000, totalLoss: 4, lastDamageAt: 5300, lastNonDrowningDamageAt: 5300, events: [{ at: 5300, amount: 4 }] },
    threats: [skelThreat],
  });
  const burstPreempt = burstStack.evaluate({ epoch: 1, stopGeneration: 0, sampleAt: 5400, obs: dmgBurstObs, activeSlotTier: AUTONOMY_TIERS.BODY_MAINTENANCE });
  assert.equal(burstPreempt.accepted, true);
  assert.equal(burstPreempt.proposal.tier, AUTONOMY_TIERS.THREAT_RESPONSE);
  assert.equal(burstPreempt.proposal.args.hand, 'off');

  // Recovering forbids long idle_pickup and unguarded post_threat_return, allows in-place melee & halted cognitive task (without unlocking halted)
  const haltedLatch = new StopLatch();
  haltedLatch.stop(6000, { origin: 'owner_chat', querySeq: 12 });
  const halRecStack = new AutonomyStack({ stopLatch: haltedLatch, epoch: 1, worldProfile: 'local', dimension: 'overworld' });
  halRecStack.ensureSlotRules();
  halRecStack.setEpoch(2, 'respawn');
  assert.equal(halRecStack.readinessState(), 'recovering');
  assert.equal(haltedLatch.halted, true);

  haltedLatch.allowCognitiveTask();
  const cogObs = new Map();
  cogObs.set(AUTONOMY_TIERS.COGNITIVE_TASK, { id: 'mc.move', args: { to: { x: 5, y: 64, z: 0 } } });
  const cogAllowed = halRecStack.evaluate({ epoch: 2, stopGeneration: 1, sampleAt: 6200, obs: cogObs });
  assert.equal(cogAllowed.accepted, true);
  assert.equal(halRecStack.readinessState(), 'available');
  assert.equal(haltedLatch.halted, true, 'StopLatch halted owner fence must remain untouched!');

  // Long idle_pickup and unguarded post_threat_return blocked while recovering
  const activeRec = new AutonomyStack({ stopLatch: new StopLatch(), epoch: 1, worldProfile: 'local', dimension: 'overworld' });
  activeRec.ensureSlotRules();
  activeRec.setAnchor('base', { pos: { x: 0, y: 64, z: 0 }, radius: 10, dimension: 'overworld', worldProfile: 'local' });
  activeRec.setEpoch(2, 'respawn');
  const longDropObs = new Map();
  longDropObs.set(AUTONOMY_TIERS.IDLE_AUTONOMY, {
    id: 'mc.move',
    ruleId: 'idle_pickup',
    targetId: 91,
    dropPos: { x: 10, y: 64, z: 0 },
    args: { entityId: 91, route: 'safe' },
  });
  longDropObs.pos = { x: 0.5, y: 64, z: 0.5 };
  assert.equal(activeRec.evaluate({ epoch: 2, stopGeneration: 0, sampleAt: 1000, obs: longDropObs }).accepted, false);
  assert.equal(
    activeRec.evaluatePostThreatReturn({ pos: { x: 20, y: 64, z: 0 }, sampleAt: 5000, threatClearedAt: 1000, epoch: 2, stopGeneration: 0, dimension: 'overworld', profile: 'local' }),
    null
  );
});

test('Verified crossfire escape outranks attack, readiness and the work leash, but not vital escape', () => {
  const T = AUTONOMY_TIERS;
  const pos = { x: .5, y: 64, z: .5 };
  const point = (x, z) => ({ x, y: pos.y, z });
  const stack = new AutonomyStack({ epoch: 1, dimension: 'overworld', worldProfile: 'local' }).ensureSlotRules();
  stack.setAnchor('work', { pos, radius: 1, dimension: 'overworld', worldProfile: 'local' });
  stack.setAnchor('base', { pos, radius: 2, dimension: 'overworld', worldProfile: 'local' });
  stack.setReadinessState('recovering', { at: 1000, anchor: { pos, radius: 1 } });
  const threats = [point(.5, -7), point(6, -4), point(-6, -4)].map((p, i) =>
    ({ pos: p, name: 'skeleton', type: 'hostile', id: i + 1 }));
  const threatSample = buildThreatSample({ scope: { epoch: 1, dimension: 'overworld', profile: 'local' },
    pos, threats, hp: 7, food: 15, weapon: { name: 'stone_sword' }, sampleAt: 1050 });
  const kit = buildFullCombatKit({ equipment: { hand: threatSample.weapon.name } });
  const plan = evaluateDefenseIntent({ kit, threatSample, episodeStore: stack.combatEpisodeStore,
    inside: p => stack.isWithinLeash(p, stack.getAnchor('work')),
    terrain: { clearRay: (a, b) => Math.max(a.z, b.z) < 4 },
    stepEvaluator: ({ to }) => ({ pos: to }),
  });
  const obs = new Map([[T.COMBAT_DEFENSE, { id: 'mc.attack', args: { entityId: 1 }, reason: 'ranged_rush' }]]);
  Object.assign(obs, { threatSample, projectedPathRadius: 9, retreatPathExceedsLeash: true });
  const scope = { epoch: 1, stopGeneration: 0, sampleAt: 1050 };
  const response = stack.evaluate({ ...scope, obs, activeSlotTier: T.COMBAT_DEFENSE });
  assert.equal(stack.readinessState(), 'recovering');
  assert.equal(response.preempts, true);
  assert.equal(response.proposal.tier, T.THREAT_RESPONSE);
  assert.deepEqual(response.proposal.args.to, plan.retreatTo);
  assert.equal(response.proposal.threatAssessment.shouldRetreat, true);
  assert.ok(response.proposal.args.to.z >= 4);
  assert.equal(response.proposal.args.leash, undefined);
  assert.deepEqual([response.proposal.args.maxBreak, response.proposal.args.maxPlace], [0, 0]);

  const detach = stack.attachCombat({ epoch: 1, generation: 0, preview: () => plan.decision });
  assert.notEqual(stack.evaluate({ ...scope, obs, activeSlotTier: T.COMBAT_DEFENSE }).preempts, true);
  obs.set(T.VITAL_ESCAPE, { id: 'mc.move', hazard: 'lava', safeOnly: true, args: { to: point(5, .5) } });
  assert.equal(stack.evaluate({ ...scope, obs, activeSlotTier: T.COMBAT_DEFENSE }).proposal.tier, T.VITAL_ESCAPE);
  detach();
});

test('Worker B: reaching a drop without collecting records a scope- and spawn-specific refusal',()=>{
  const stack=new AutonomyStack({epoch:1});
  const dropPos={x:2.5,y:64,z:.5}, outcome={
    ruleId:'idle_pickup',id:'mc.move',tier:AUTONOMY_TIERS.IDLE_AUTONOMY,
    targetId:99,dropSpawnKey:'99:7',dropPos,dropApproach:'clear-a',dropCapacity:4,
    dimension:'overworld',localSectionRev:10,now:10000,
    result:{status:'blocked',reached:true,collected:false,reason:'not_collected'},
  };
  const refusal=stack.recordReflexOutcome(outcome);
  assert.equal(refusal.backoff.reason,'not_collected');
  const query={dropId:99,dropSpawnKey:'99:7',dropPos,dropApproach:'clear-a',dropCapacity:4,
    dimension:'overworld',localSectionRev:11,now:13500};
  assert.equal(stack.isDropBackedOff(query),true);
  for(const change of [{dropSpawnKey:'99:8'},{dropApproach:'clear-b'},{dropCapacity:5},{dimension:'the_nether'}]){
    stack.recordReflexOutcome(outcome);
    assert.equal(stack.isDropBackedOff({...query,...change}),false);
  }
});

test('pickup backoff is shared by idle and legacy outcomes without suppressing a higher tier move',()=>{
  const {IDLE_AUTONOMY,COGNITIVE_TASK}=AUTONOMY_TIERS;
  const stack=new AutonomyStack({epoch:1}).ensureSlotRules();
  const pickup={id:'mc.move',args:{entityId:77},ruleId:'idle_pickup'};
  const outcome={...pickup,targetId:77,now:10000,result:{status:'blocked',collected:false}};
  stack.recordReflexOutcome({...outcome,tier:COGNITIVE_TASK});
  assert.equal(stack.isDropBackedOff({dropId:77,now:10100}),false);
  stack.recordReflexOutcome(outcome); // legacy untyped idle outcome
  const assess=tier=>stack.evaluate({epoch:1,stopGeneration:0,sampleAt:10100,obs:new Map([[tier,pickup]])});
  assert.equal(assess(IDLE_AUTONOMY).reason,'drop_backed_off');
  assert.equal(assess(COGNITIVE_TASK).proposal?.action,'mc.move');
});
