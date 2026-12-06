import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Vec3 } from 'vec3';
import minecraftData from 'minecraft-data';

import { CONNECTION_STATES as C, EFFECT_CERTAINTY as FX, ERROR_CODES as E, validateCapabilityArgs } from '../../dist/contracts/index.js';
import { NON_COMBAT_ENTITY_NAMES, isPlayerEntity, isNonCombatEntity, isHostileEntity, assertLegalCombatTarget, canSweepSafely, isOwnerStopPhrase, BlockWritePolicy, OwnerRegistry } from '../../dist/policy/index.js';
import { ActionArbiter, REVOKE_REASONS } from '../../dist/daemon/action-arbiter.js';
import { DaemonCore } from '../../dist/daemon/daemon-core.js';
import { BodyPort } from '../../dist/body/body-port-base.js';
import { FakeBodyAdapter } from '../../dist-test/fake-body-adapter.js';
import { MineflayerAdapter } from '../../dist/body/mineflayer-adapter.js';
import { createMineflayerDriver } from '../../dist/body/mineflayer-driver.js';
import { ReflexScheduler } from '../../dist/body/reflex-scheduler.js';
import { createMutationRecord } from '../../dist/body/action-txn.js';
import { AUTONOMY_TIERS as T, FATAL_HAZARDS, StopLatch, AutonomyStack, snapshotActiveReflex } from '../../dist/body/autonomy-stack.js';
import { computeVitalExitTimeoutMs, shouldBypassVitalBackoff, hasHorizontalVitalProgress } from '../../dist/body/autonomy/vital-policy.js';
import { evaluateCombatSovereignty, shouldKeepShieldOnMove } from '../../dist/body/autonomy/combat-arbitration.js';
import { shouldAllowReflexEat, isForegroundEatProtected } from '../../dist/body/autonomy/maintenance-policy.js';
import { FallWaterReflex } from '../../dist/body/reflex/fall-water.js';
import { MineflayerFallWater, readDimensionTypes } from '../../dist/body/reflex/mineflayer-fall-water.js';
import { planBreathEscape } from '../../dist/body/reflex/breath-plan.js';
import { TerrainView, Locomotion } from '../../dist/body/navigation/index.js';
import { ARMOR_STATS, buildThreatSample, DamageWindowTracker, isRangedThreatEntity, sampleHostileProjectiles } from '../../dist/body/world-query/threat-sample.js';
import { isShieldBlocking, SHIELD_WARMUP_MS } from '../../dist/body/v5/use-executor.js';
import { CombatEvidenceTracker, combatEpisodeEvidence } from '../../dist/body/combat/evidence.js';
import { WEAPON_COOLDOWN_TICKS, resolveAttackCooldownMs, checkMeleeSweep, chooseMeleeWeapon, AttackRechargeTracker, resolveKnockbackSettleMs } from '../../dist/body/combat/melee.js';
import * as targeting from '../../dist/body/combat/targeting.js';
import { chooseBetterArmor, decideCombat, evaluateCombatEatPreemption, planRecoveryWalk, planTacticalDefense } from '../../dist/body/combat/defense-planner.js';
import { buildFullCombatKit, createCombatEpisodeStore, evaluateDefenseIntent, unreachableForEpisode } from '../../dist/body/combat/defense-adapter.js';
import { footworkExposure, laneObstruction, planFootwork } from '../../dist/body/combat/footwork.js';
import * as projectile763 from '../../dist/body/combat/projectile-763.js';
import { CombatEncounter, findBestRangedWeapon, runCombatEncounter, selectCombatMode } from '../../dist/body/combat/encounter.js';

const mcData = minecraftData('1.20.1');
const pt = (x, y = 64, z = 0) => ({ x, y, z });
const v3 = (x, y, z) => new Vec3(x, y, z);
const hostileAt = (x, name = 'zombie', extra = {}) => ({ id: 10, uuid: 'target-10', type: 'hostile', name, pos: pt(x, 64, 0.5), width: 0.6, height: 1.8, ...extra });
const CHARGED_XBOW_NBT = { type: 'compound', value: { Charged: { type: 'byte', value: 1 }, ChargedProjectiles: { type: 'list', value: { type: 'compound', value: [{ id: { type: 'string', value: 'minecraft:arrow' } }] } } } };
const MOCK_DEFS = Object.freeze({
  zombie: { name: 'zombie', type: 'hostile', category: 'Hostile mobs' }, skeleton: { name: 'skeleton', type: 'hostile', category: 'Hostile mobs' },
  creeper: { name: 'creeper', type: 'hostile', category: 'Hostile mobs' }, pillager: { name: 'pillager', type: 'hostile', category: 'Hostile mobs' },
  slime: { name: 'slime', type: 'mob', category: 'Hostile mobs' }, hoglin: { name: 'hoglin', type: 'animal', category: 'Hostile mobs' },
  cow: { name: 'cow', type: 'animal', category: 'Passive mobs' }, player: { name: 'player', type: 'player', category: 'UNKNOWN' },
});

function makeConfiguredStack(opts = {}) {
  const latch = new StopLatch({ halted: opts.halted });
  const stack = new AutonomyStack({ stopLatch: latch, epoch: opts.epoch ?? 1, worldProfile: opts.worldProfile ?? null, dimension: opts.dimension ?? null });
  for (const [id, tier, evaluate] of [
    ['idle_wander', T.IDLE_AUTONOMY, (o) => (o.idle ? { action: 'wander' } : null)],
    ['cognitive_build', T.COGNITIVE_TASK, (o) => (o.task ? { action: o.task } : null)],
    ['auto_eat', T.BODY_MAINTENANCE, (o) => (o.hungry ? { action: 'eat' } : o.eatRule ?? null)],
    ['combat_defend', T.COMBAT_DEFENSE, (o) => (o.hostile ? { action: 'defend' } : null)],
    ['threat_creeper', T.THREAT_RESPONSE, (o) => (o.creeper ? { action: 'retreat_creeper' } : o.retreat ?? null)],
    ['vital_escape', T.VITAL_ESCAPE, (o) => (o.vital ? { action: 'escape', ...o.vital } : null)],
  ]) stack.registerRule({ id, tier, evaluate });
  return { latch, stack };
}

const makeFakeBody = (overrides = {}) => Object.assign(new BodyPort(), {
  epoch: 1, stopGeneration: 0,
  snapshot: () => ({ pos: pt(0.5, 64, 0.5), dimension: 'overworld', health: 20, food: 20, inventory: {}, equipment: { hand: null } }),
  stopControls: async () => true, releaseControlKeys: () => true, execute: async () => ({ status: 'ok', effects: FX.CONFIRMED }),
  connect: async () => {}, waitForSpawn: async () => {}, disconnect: async () => {}, ...overrides,
});

async function connectedCombat(t, weapon = 'iron_sword') {
  const bot = new EventEmitter(), wire = [];
  const driver = createMineflayerDriver({ name: 'mock', host: '127.0.0.1', port: 25565, version: '1.20.1', auth: 'offline' }, { createBotImpl: () => bot, loadPathfinder() {} });
  Object.assign(bot, {
    _client: new EventEmitter(), registry: driver.data, game: { dimension: 'overworld', minY: -64 }, food: 20, health: 20, quickBarSlot: 0, entities: {},
    entity: { id: 1, position: v3(0.5, 64, 0.5), velocity: v3(0, 0, 0), onGround: true, height: 1.8, width: 0.6, yaw: 0, pitch: 0, eyeHeight: 1.62, effects: {} },
    inventory: { slots: Array(46).fill(null), emptySlotCount: () => 32 }, blockAt: (p) => ({ name: p.y < 64 || p.x >= 17 ? 'stone' : 'air' }),
    lookAt() {}, look(y, p) { this.entity.yaw = y; this.entity.pitch = p; }, clearControlStates() {}, setControlState() {}, end() {},
    setQuickBarSlot(i) { this._client.write('held_item_slot', { slotId: i }); this.quickBarSlot = i; this.heldItem = this.inventory.slots[36 + i]; },
  });
  const itemId = (name) => driver.data.itemsByName[name].id, stack = (name, count) => ({ present: true, itemId: itemId(name), itemCount: count });
  const target = bot.entities[10] = { ...hostileAt(3.0), position: v3(3.0, 64, 0.5) };
  bot.heldItem = bot.inventory.slots[36] = { name: weapon, count: 1, slot: 36, type: itemId(weapon) };
  bot._client.write = (type, data) => wire.push({ type, data: { ...data } });
  await driver.connect(1); t.after(() => driver.disconnect());
  const items = Array(46).fill({ present: false }); items[36] = stack(weapon, 1); items[11] = stack('spectral_arrow', 4);
  bot._client.emit('window_items', { windowId: 0, items }); bot.emit('spawn'); await driver.waitForSpawn(1);
  const ctx = { epoch: 1, guard() {}, markFirstInput() { wire.push({ type: 'first-input' }); } };
  const emitDmg = (id, kind = 'player_attack', kill = false, direct = bot.entity.id + 1) => {
    const srcType = [...driver.session.damageKinds].find(([, n]) => n === kind)[0];
    bot._client.emit('damage_event', { entityId: id, sourceTypeId: srcType, sourceCauseId: bot.entity.id + 1, sourceDirectId: direct });
    if (kill) bot._client.emit('entity_status', { entityId: id, entityStatus: 3 });
  };
  return { bot, driver, wire, target, ctx, stack, emitDmg };
}

function mockCombatTicks(bot, onTick = () => {}) {
  let now = Date.now();
  const keys = bot.controlState = {}, set = bot.setControlState.bind(bot);
  bot.setControlState = (key, value) => { keys[key] = value; set(key, value); };
  return {
    clock: () => now,
    waitTick(signal) {
      signal.throwIfAborted(); now += 50;
      const yaw = bot.entity.yaw ?? 0, f = Number(Boolean(keys.forward)) - Number(Boolean(keys.back)), r = Number(Boolean(keys.right)) - Number(Boolean(keys.left));
      const step = (keys.sprint ? 0.27 : 0.18) / Math.max(1, Math.hypot(f, r));
      bot.entity.position = bot.entity.position.offset(step * (-f * Math.sin(yaw) + r * Math.cos(yaw)), 0, step * (-f * Math.cos(yaw) - r * Math.sin(yaw)));
      onTick(now, keys);
    },
  };
}

const runEnc = (driver, ctx, opts, timing) => driver.operation(ctx, (op) => new CombatEncounter({ driver, op, opts, ...timing }).run());

test('StopLatch 2-axis authority, owner-chat fence, cancelTask, snapshotActiveReflex, and isOwnerStopPhrase', () => {
  assert.deepEqual(T, { VITAL_ESCAPE: 10, THREAT_RESPONSE: 20, COMBAT_DEFENSE: 30, BODY_MAINTENANCE: 40, COGNITIVE_TASK: 50, IDLE_AUTONOMY: 60 });
  assert.deepEqual([...FATAL_HAZARDS].sort(), ['drowning', 'fire', 'lava', 'suffocation']);
  assert.deepEqual([snapshotActiveReflex(null, 1), snapshotActiveReflex({ epoch: 2, jobId: 'reflex' }, 1), snapshotActiveReflex({ epoch: 1, jobId: 'script' }, 1)], [null, null, null]);
  assert.deepEqual(snapshotActiveReflex({ epoch: 1, jobId: 'fall-water', tier: 10, action: 'pour', hazard: 'fall' }, 1), { tier: 10, action: 'pour', hazard: 'fall', target: null });

  const latch = new StopLatch({ clock: () => 500 });
  latch.halted = true; assert.equal(latch.autonomyMode, 'halted'); latch.halted = false;
  for (const fn of [() => latch.stop(NaN), () => latch.stop(100, { origin: 'bad' }), () => latch.cancelTask(Infinity), () => latch.onLifecycle('death', NaN)]) assert.throws(fn, { code: E.BAD_ARGUMENT });
  assert.equal(latch.cancelTask(800), 1); assert.deepEqual([latch.halted, latch.haltOrigin, latch.lastStopAt], [false, 'none', 800]);
  assert.deepEqual([latch.stop(1000, { origin: 'owner_chat', querySeq: 42 }), latch.stop(1500, { origin: 'tool_stop' })], [2, 3]);
  assert.deepEqual([latch.haltOrigin, latch.haltQuerySeq, latch.haltedAt, latch.cancelTask(1600)], ['owner_chat', 42, 1500, 4]);
  latch.onLifecycle('death', 1700); latch.onLifecycle('respawn');
  assert.deepEqual([latch.halted, latch.haltedAt, latch.lastStopAt, latch.stop(1750, { origin: 'owner_chat', querySeq: 99 }), latch.haltQuerySeq], [true, 1500, 1700, 5, 99]);
  latch.allowCognitiveTask(); assert.deepEqual([latch.halted, latch.cognitiveAllowed], [true, true]);
  latch.resumeAutonomy();
  assert.deepEqual(latch.snapshot(), { autonomyMode: 'active', haltOrigin: 'none', haltQuerySeq: null, lastStopAt: 1750, stopGeneration: 5, halted: false, haltedAt: null, cognitiveAllowed: true });

  for (const s of ['停', '别挖了', 'stop', 'Hold on!', '先停一下过来', '别打了先退', 'stop mining and come here']) assert.equal(isOwnerStopPhrase(s), true, s);
  for (const s of ['', null, 123, '别停继续挖', "don't stop", '雨停了', '停车场', 'wait for me', '你为什么停了', 'did you stop?']) assert.equal(isOwnerStopPhrase(s), false, String(s));
});

test('AutonomyStack 6-tier priority, preemption, fences, ensureSlotRules, and ReflexScheduler', () => {
  const { latch, stack } = makeConfiguredStack();
  for (const bad of [{ id: '', tier: 10, evaluate: () => null }, { id: 'x', tier: NaN, evaluate: () => null }, { id: 'x', tier: 10, evaluate: null }]) assert.throws(() => stack.registerRule(bad), { code: E.BAD_ARGUMENT });
  assert.equal(stack.evaluate({ epoch: 1, stopGeneration: 0, sampleAt: 100, obs: { idle: true, task: 'mine', hungry: true, hostile: true, creeper: true } }).proposal.tier, T.THREAT_RESPONSE);
  const pre = stack.evaluate({ epoch: 1, stopGeneration: 0, sampleAt: 101, activeSlotTier: T.COGNITIVE_TASK, obs: { hostile: true } });
  assert.deepEqual([pre.accepted, pre.preempts, pre.preemptedTier], [true, true, T.COGNITIVE_TASK]);
  assert.equal(stack.evaluate({ epoch: 1, stopGeneration: 0, sampleAt: 102, activeSlotTier: T.COMBAT_DEFENSE, obs: { hostile: true } }).reason, 'insufficient_priority');
  assert.equal(stack.evaluate({ epoch: 1, stopGeneration: 0, sampleAt: 103, activeSlotTier: T.COGNITIVE_TASK, activeSlotNonPreemptible: true, obs: { vital: { hazard: 'lava', safeOnly: true } } }).reason, 'slot_non_preemptible');

  assert.deepEqual([
    stack.evaluate({ stopGeneration: 0, sampleAt: 100 }).reason,
    stack.evaluate({ epoch: 2, stopGeneration: 0, sampleAt: 100 }).reason,
    stack.evaluate({ epoch: 1, sampleAt: 100 }).reason,
    stack.evaluate({ epoch: 1, stopGeneration: 0, sampleAt: NaN }).reason,
  ], ['missing_epoch', 'epoch_stale', 'missing_stop_generation', 'invalid_sample_timestamp']);
  const gen = latch.stop(1000);
  assert.deepEqual([
    stack.evaluate({ epoch: 1, stopGeneration: 0, sampleAt: 1001, obs: { vital: { hazard: 'lava', safeOnly: true } } }).reason,
    stack.evaluate({ epoch: 1, stopGeneration: gen, obs: { vital: { hazard: 'lava', safeOnly: true } } }).reason,
    stack.evaluate({ epoch: 1, stopGeneration: gen, sampleAt: 999, obs: { vital: { hazard: 'lava', safeOnly: true } } }).reason,
  ], ['stale_stop_generation', 'missing_sample_timestamp', 'pre_stop_sample']);
  for (const v of [{ safeOnly: true }, { hazard: 'creeper', safeOnly: true }, { hazard: 'lava', safeOnly: false }]) assert.equal(stack.evaluate({ epoch: 1, stopGeneration: gen, sampleAt: 1050, obs: { vital: v } }).accepted, false);
  for (const hazard of ['lava', 'fire', 'suffocation', 'drowning']) {
    const ok = stack.evaluate({ epoch: 1, stopGeneration: gen, sampleAt: 1050, obs: { vital: { hazard, safeOnly: true }, idle: true } });
    assert.deepEqual([ok.accepted, ok.proposal.tier, ok.proposal.hazard], [true, T.VITAL_ESCAPE, hazard]);
  }
  latch.onLifecycle('death'); latch.onLifecycle('respawn'); stack.setEpoch(2);
  assert.equal(stack.evaluate({ epoch: 2, stopGeneration: gen, sampleAt: 1100, obs: { idle: true, task: 'build' } }).accepted, false);
  latch.allowCognitiveTask();
  assert.equal(stack.evaluate({ epoch: 2, stopGeneration: gen, sampleAt: 1100, obs: { idle: true, task: 'build' } }).proposal.action, 'build');
  assert.equal(stack.evaluate({ epoch: 2, stopGeneration: gen, sampleAt: 1100, obs: { idle: true, hungry: true } }).accepted, false);
  latch.resumeAutonomy();
  assert.equal(stack.evaluate({ epoch: 2, stopGeneration: gen, sampleAt: 999, obs: { idle: true } }).reason, 'pre_stop_sample');
  assert.equal(stack.evaluate({ epoch: 2, stopGeneration: gen, sampleAt: 1200, obs: { idle: true } }).proposal.tier, T.IDLE_AUTONOMY);
  assert.deepEqual([stack.recordReflexOutcome({ epoch: 99 }).reason, stack.recordReflexOutcome({ epoch: 2, stopGeneration: 99 }).reason, stack.recordReflexOutcome({ epoch: 2, stopGeneration: gen, tier: T.COMBAT_DEFENSE }).reason], ['epoch_stale', 'stale_scope', 'unhandled_outcome']);

  const slotStack = new AutonomyStack({ epoch: 2 }).ensureSlotRules().ensureSlotRules();
  assert.deepEqual(slotStack._rules.map((r) => r.id), [10, 20, 30, 40, 50, 60].map((t) => `slot_${t}`));
  assert.equal(slotStack.evaluate({ obs: Object.assign(new Map(), { idleChoices: [{ id: 'mc.look', args: { entityId: 1 }, silent: true }] }), epoch: 2, stopGeneration: 0, sampleAt: 100 }).proposal.id, 'mc.look');
  assert.ok(slotStack.combatFuses);

  const sched = new ReflexScheduler(1, { clock: () => 500 });
  const sGen = sched.stop(500); sched.setEpoch(2, 'respawn');
  assert.deepEqual([sched.readinessState(), sched.snapshot().readinessState, sched.halted], ['recovering', 'recovering', true]);
  const surv = { id: 'mc.move', args: { to: pt(0, 65, 0), route: 'safe', maxBreak: 0, maxPlace: 0 }, hazard: 'lava', safeOnly: true, tier: 10, sampleAt: 501, stopGeneration: sGen, epoch: 2 };
  for (const bad of [{ ...surv, sampleAt: 499 }, { ...surv, stopGeneration: 0 }, { ...surv, hazard: null }, { ...surv, safeOnly: false }, { ...surv, epoch: 1 }]) assert.equal(sched.choose(2, { survival: bad }), null);
  assert.equal(sched.choose(2, { survival: surv }), surv);
  const taskIntent = { epoch: 2, stopGeneration: sGen, sampleAt: 510, id: 'mc.window', args: { action: 'craft' } };
  assert.equal(sched.choose(2, { task: taskIntent, stopGeneration: sGen, sampleAt: 510 }), null);
  sched.stopLatch.allowCognitiveTask();
  assert.equal(sched.choose(2, { task: taskIntent, idle: { epoch: 2, stopGeneration: sGen, sampleAt: 510, tier: T.IDLE_AUTONOMY, id: 'mc.look' }, stopGeneration: sGen, sampleAt: 510 }), taskIntent);
});

test('AnchorLeashManager work/base precedence, leash containment, and post-threat safe zero-edit return', () => {
  const { latch, stack } = makeConfiguredStack({ worldProfile: 'local', dimension: 'overworld' });
  for (const [k, a] of [['base', { pos: pt(1), radius: 3, source: 'idle_pickup' }], ['invalid', { pos: pt(0) }], ['work', 'bad'], ['work', { pos: { x: NaN, y: 0, z: 0 } }], ['work', { pos: pt(0), radius: 0 }], ['work', { pos: pt(0), worldProfile: ' ' }], ['work', { pos: pt(0), dimension: '' }]]) assert.throws(() => stack.setAnchor(k, a), { code: E.BAD_ARGUMENT });
  stack.setAnchor('base', { pos: pt(0), radius: 24, dimension: 'overworld', worldProfile: 'local' });
  stack.setAnchor('work', { pos: pt(50), radius: 10, dimension: 'overworld', worldProfile: 'local' });
  const work = stack.resolveActiveLeash({ profile: 'local', dimension: 'overworld', epoch: 1, stopGeneration: 0 });
  assert.deepEqual([work.kind, stack.isWithinLeash(pt(58), work), stack.isWithinLeash(pt(65), work), stack.isWithinLeash(pt(65), work, 6)], ['work', true, false, true]);
  assert.deepEqual([stack.resolveActiveLeash({ profile: 'local', dimension: 'the_nether' }), stack.resolveActiveLeash({ profile: 'other', dimension: 'overworld' }), stack.clearAnchor('work')], [null, null, true]);

  stack.setAnchor('work', { pos: pt(0), radius: 12, dimension: 'overworld', worldProfile: 'local' });
  const scopeObs = { dimension: 'overworld', profile: 'local' };
  assert.equal(stack.evaluate({ epoch: 1, stopGeneration: 0, sampleAt: 1000, obs: { ...scopeObs, pos: pt(8), hostile: true, threatSample: buildThreatSample({ scope: { epoch: 1, dimension: 'overworld', sectionRev: 1 }, sampleAt: 1000, pos: pt(8), threats: [{ id: 10, name: 'zombie', type: 'hostile', pos: pt(20), reachDistance: 12 }] }) } }).reason, 'leash_exceeded');
  assert.equal(stack.evaluate({ epoch: 1, stopGeneration: 0, sampleAt: 1050, obs: { ...scopeObs, pos: pt(10), retreat: { id: 'mc.move', args: { awayFrom: pt(6), distance: 10, route: 'safe' }, safeOnly: true } } }).reason, 'leash_exceeded');
  assert.equal(stack.evaluate({ epoch: 1, stopGeneration: 0, sampleAt: 1060, obs: { ...scopeObs, pos: pt(10), retreat: { id: 'mc.move', args: { awayFrom: pt(0), distance: 8, route: 'safe' } } } }).reason, 'retreat_already_satisfied');
  assert.equal(stack.evaluate({ epoch: 1, stopGeneration: 0, sampleAt: 1080, obs: { ...scopeObs, pos: pt(8), retreat: { id: 'mc.move', args: { awayFrom: pt(6), distance: 10, route: 'safe' }, bypassWorkLeash: true } } }).accepted, true);
  assert.equal(stack.evaluate({ epoch: 1, stopGeneration: 0, sampleAt: 1090, obs: { ...scopeObs, pos: pt(20), retreat: { id: 'mc.move', args: { awayFrom: pt(16), distance: 10, route: 'safe' }, bypassWorkLeash: true } } }).reason, 'leash_exceeded');
  assert.equal(stack.evaluate({ epoch: 1, stopGeneration: 0, sampleAt: 1150, obs: { ...scopeObs, pos: pt(20), vital: { hazard: 'lava', safeOnly: true } } }).proposal.tier, T.VITAL_ESCAPE);

  assert.equal(stack.evaluate({ epoch: 1, stopGeneration: 0, sampleAt: 1500, obs: { ...scopeObs, pos: pt(20), threats: [] } }).accepted, false);
  const ret = stack.evaluate({ epoch: 1, stopGeneration: 0, sampleAt: 3100, obs: { ...scopeObs, pos: pt(20), threats: [] } });
  assert.deepEqual([ret.proposal.ruleId, ret.proposal.args.route, ret.proposal.args.maxBreak, ret.proposal.args.maxPlace, ret.proposal.allowEdit], ['post_threat_return', 'safe', 0, 0, false]);
  assert.equal(stack.evaluate({ epoch: 1, stopGeneration: 0, sampleAt: 3150, activeSlotTier: T.COGNITIVE_TASK, obs: { ...scopeObs, pos: pt(20), threats: [] } }).reason, 'insufficient_priority');
  stack.recordReflexOutcome({ action: 'mc.move', tier: T.IDLE_AUTONOMY, status: 'blocked', pos: pt(20), localSectionRev: 3, sectionRev: 10, now: 3200, epoch: 1, stopGeneration: 0 });
  assert.equal(stack.evaluatePostThreatReturn({ ...scopeObs, pos: pt(20), sampleAt: 3300, threatClearedAt: 1000, localSectionRev: 3, sectionRev: 11, epoch: 1, stopGeneration: 0 }), null);
  assert.equal(stack.evaluatePostThreatReturn({ ...scopeObs, pos: pt(20), sampleAt: 3300, threatClearedAt: 1000, localSectionRev: 4, sectionRev: 11, epoch: 1, stopGeneration: 0 })?.id, 'mc.move');
  stack.recordReflexOutcome({ action: 'mc.move', tier: T.IDLE_AUTONOMY, status: 'ok', pos: pt(0), now: 3400, epoch: 1, stopGeneration: 0 });
  assert.equal(stack.getReturnIntent(), null); stack.clearReturnIntent();

  const gen1 = latch.stop(3500);
  assert.deepEqual([stack.getAnchor('work'), stack.evaluatePostThreatReturn({ ...scopeObs, pos: pt(20), sampleAt: 6000, epoch: 1, stopGeneration: gen1 })], [null, null]);
  latch.resumeAutonomy();
  stack.setAnchor('work', { pos: pt(0), radius: 10, dimension: 'overworld', worldProfile: 'local' });
  assert.equal(stack.evaluatePostThreatReturn({ pos: pt(20), sampleAt: 7000, epoch: 1, stopGeneration: gen1, dimension: 'the_nether', profile: 'local' }), null);
  assert.equal(stack.getAnchor('work'), null);
  stack.setAnchor('work', { pos: pt(0), radius: 10, dimension: 'the_nether', worldProfile: 'local' });
  assert.equal(stack.evaluatePostThreatReturn({ pos: pt(20), hp: 0, sampleAt: 8000, epoch: 1, stopGeneration: gen1, dimension: 'the_nether', profile: 'local' }), null);
  assert.equal(stack.getAnchor('work'), null);

  // Peaceful walk, drowning vital, passive sighting, and drowning-only DamageWindow never arm return; combat damage does
  const { stack: s2 } = makeConfiguredStack({ worldProfile: 'local', dimension: 'overworld' });
  s2.setAnchor('base', { pos: pt(0), radius: 10, dimension: 'overworld', worldProfile: 'local' });
  const dw = new DamageWindowTracker({ windowMs: 10_000 });
  dw.reset(20, 0); dw.recordSample(18, 0, 1000, null, 'drowning');
  assert.equal(dw.snapshot(1100).lastNonDrowningDamageAt, null);
  s2.evaluate({ epoch: 1, stopGeneration: 0, sampleAt: 1050, obs: { ...scopeObs, pos: pt(20, 62, 0), vital: { hazard: 'drowning', safeOnly: true }, threatSample: buildThreatSample({ scope: { epoch: 1, ...scopeObs }, sampleAt: 1050, pos: pt(20, 62, 0), hp: 18, damageWindow: dw.snapshot(1050), threats: [] }) } });
  s2.evaluate({ epoch: 1, stopGeneration: 0, sampleAt: 1300, obs: { ...scopeObs, pos: pt(20), threatSample: buildThreatSample({ scope: { epoch: 1, ...scopeObs }, sampleAt: 1300, pos: pt(20), hp: 18, damageWindow: dw.snapshot(1300), threats: [{ id: 91, name: 'zombie', type: 'hostile', pos: pt(35), reachDistance: 15 }] }) } });
  s2.evaluate({ epoch: 1, stopGeneration: 0, sampleAt: 1400, obs: { ...scopeObs, pos: pt(20), threats: [], damageWindow: { windowMs: 10_000, totalLoss: 2, lastDamageAt: 1350, events: [{ at: 1350, amount: 2, cause: 'drowning' }] } } });
  assert.equal(s2.getReturnIntent(), null);
  dw.recordSample(14, 0, 2000, 77, null);
  assert.equal(dw.snapshot(2100).lastNonDrowningDamageAt, 2000);
  s2.evaluate({ epoch: 1, stopGeneration: 0, sampleAt: 2100, obs: { ...scopeObs, pos: pt(20), threatSample: buildThreatSample({ scope: { epoch: 1, ...scopeObs }, sampleAt: 2100, pos: pt(20), hp: 14, damageWindow: dw.snapshot(2100), threats: [] }) } });
  assert.ok(s2.getReturnIntent());
});

test('Vital policy, drowning backoff/refuge, breath-plan, retreat/drop/maintenance backoffs, and eat protection', () => {
  assert.deepEqual([computeVitalExitTimeoutMs(null), computeVitalExitTimeoutMs(1000), computeVitalExitTimeoutMs(4000), computeVitalExitTimeoutMs(8000)], [4000, 4000, 6400, 9000]);
  assert.deepEqual([
    shouldBypassVitalBackoff({ hazard: 'drowning', critical: true, remainingCount: 0, totalCount: 1 }),
    shouldBypassVitalBackoff({ hazard: 'drowning', airSupply: 50, remainingCount: 0, totalCount: 1 }),
    shouldBypassVitalBackoff({ hazard: 'drowning', oxygen: 3, remainingCount: 0, totalCount: 2 }),
    shouldBypassVitalBackoff({ hazard: 'drowning', critical: false, oxygen: 10, remainingCount: 0, totalCount: 1 }),
    shouldBypassVitalBackoff({ hazard: 'lava', critical: true, remainingCount: 0, totalCount: 1 }),
    hasHorizontalVitalProgress(pt(0, 60, 0), pt(1, 60, 0), pt(5, 60, 0)),
    hasHorizontalVitalProgress(pt(0, 60, 0), pt(0.4, 62, 0), pt(5, 60, 0)),
    hasHorizontalVitalProgress(pt(0, 60, 0), pt(0.2, 60, 0), pt(5, 60, 0)),
  ], [true, true, true, false, false, true, true, false]);

  const tunnel = new TerrainView({ rawBlock: ({ x, y, z }) => (y <= 63 || z !== 0 || x < 0 ? 'stone' : x >= 12 ? 'air' : y <= 65 ? 'water' : y === 66 ? 'dirt' : 'air') }).cached();
  assert.equal(planBreathEscape(tunnel, { feet: v3(0.5, 64, 0.5), eye: v3(0.5, 65.62, 0.5), eyeHeight: 1.62, onGround: true, oxygenLevel: 6, airSupply: 90 }, { start: pt(0, 64, 0), safeOnly: false }).best?.requiresDig, true);
  const waterCol = new TerrainView({ rawBlock: (p) => ({ name: p.x === 0 && p.z === 0 && p.y >= 50 && p.y <= 64 ? 'water' : p.y < 64 ? 'stone' : 'air' }) });
  const loc = new Locomotion({ t: waterCol, bot: Object.assign(new EventEmitter(), { oxygenLevel: 20, entities: {}, entity: { position: pt(0.5, 52, 0.5), eyeHeight: 1.62, width: 0.6, height: 1.8 } }), source: { ownOxygenLevel: () => 2 } });
  assert.ok(loc.hazard() === 'drowning' && loc.findHazardExit('drowning').y > 52);

  // VITAL_ESCAPE backoff + alternateExits + stateSig + hazard switch + critical bypass + breathable refuge progress
  const sched = new ReflexScheduler(1, { clock: () => 1000 }), st = sched.stack;
  const drown = (x, extra = {}) => ({ epoch: 1, stopGeneration: 0, sampleAt: 1000, tier: T.VITAL_ESCAPE, id: 'mc.move', args: { to: pt(x, 64, 0), route: 'safe', maxBreak: 0, maxPlace: 0 }, hazard: 'drowning', safeOnly: true, regionKey: '0,13,0', stateSig: 'rev:1:flow:0', ...extra });
  assert.equal(sched.choose(1, { survival: drown(0), pos: pt(0.5, 52, 0.5), activeSlotTier: T.COGNITIVE_TASK }).args.to.x, 0);
  const rec = sched.recordReflexOutcome({ action: 'mc.move', tier: T.VITAL_ESCAPE, threw: true, reason: 'swim_stalled', hazard: 'drowning', regionKey: '0,13,0', exitKey: '0,64,0', stateSig: 'rev:1:flow:0', now: 1100, epoch: 1, stopGeneration: 0 });
  assert.deepEqual([rec.recorded, rec.threw, rec.failures, sched.choose(1, { survival: drown(0, { sampleAt: 1500 }), pos: pt(0.5, 52, 0.5), activeSlotTier: T.COGNITIVE_TASK })], [true, true, 1, null]);
  assert.equal(st.resolveVitalExit(drown(0, { alternateExits: [{ pos: pt(3, 64, 0) }] }), { now: 1520 })?.args.to.x, 3);
  assert.equal(sched.choose(1, { survival: drown(0, { sampleAt: 1550, stateSig: 'rev:2:flow:1' }), pos: pt(0.5, 52, 0.5), activeSlotTier: T.COGNITIVE_TASK }).args.to.x, 0);
  assert.equal(st.evaluate({ epoch: 1, stopGeneration: 0, sampleAt: 1560, obs: new Map([[T.VITAL_ESCAPE, drown(0, { critical: true })]]) }).accepted, true);
  assert.equal(st.resolveVitalExit(drown(0, { hazard: 'lava' }), { now: 1570 })?.hazard, 'lava');
  const nonV = { tier: T.IDLE_AUTONOMY, id: 'mc.look' };
  assert.deepEqual([st.vitalExitBackoffCount(), st.resolveVitalExit(nonV, { now: 1570 })], [0, nonV]);
  assert.equal(st.recordReflexOutcome({ epoch: 1, stopGeneration: 0, tier: T.VITAL_ESCAPE, hazard: 'drowning', regionKey: 'w:1', exitKey: '0,64,0', stateSig: 's', now: 2000, status: 'progress', result: { vitalOutcome: 'progress', breathable: true } }).progress, true);
  assert.equal(st.resolveVitalExit(drown(1, { regionKey: 'w:1', exitKey: '1,64,0' }), { now: 2200 }), null);
  assert.ok(st.resolveVitalExit(drown(1, { regionKey: 'w:1', critical: true }), { now: 2200 }) && st.resolveVitalExit(drown(1, { regionKey: 'w:2' }), { now: 2200 }) && st.resolveVitalExit(drown(1, { regionKey: 'w:1' }), { now: 3600 }));
  st._backoffs.resetAll();

  // Retreat route escalation (safe -> wilderness -> suppressed) + cell/localSectionRev unlock
  const rStack = new AutonomyStack({ epoch: 1 });
  rStack.registerRule({ id: 'ret', tier: T.THREAT_RESPONSE, evaluate: () => ({ id: 'mc.move', args: { awayFrom: pt(5, -56, 5), distance: 12, route: 'safe' }, safeOnly: true }) });
  assert.equal(rStack.evaluate({ epoch: 1, stopGeneration: 0, sampleAt: 1000, obs: { pos: pt(0.4, -56, 0.4), localSectionRev: 1 } }).proposal.args.route, 'safe');
  rStack.recordRetreatOutcome({ route: 'safe', reached: false, pos: pt(0.4, -56, 0.4), localSectionRev: 1, epoch: 1, now: 1050 });
  assert.equal(rStack.evaluate({ epoch: 1, stopGeneration: 0, sampleAt: 1200, obs: { pos: pt(0.6, -56, 0.6), localSectionRev: 1 } }).proposal.args.route, 'wilderness');
  rStack.recordRetreatOutcome({ route: 'wilderness', reached: false, pos: pt(0.6, -56, 0.6), localSectionRev: 1, epoch: 1, now: 1250 });
  assert.deepEqual([rStack.evaluate({ epoch: 1, stopGeneration: 0, sampleAt: 1300, obs: { pos: pt(0.5, -56, 0.5), localSectionRev: 1, sectionRev: 99 } }).reason, rStack.isRetreatSuppressed(pt(0.5, -56, 0.5), 1, 1, 1300), rStack.isRetreatSuppressed(pt(1.5, -56, 0.5), 1, 1, 1300)], ['retreat_blocked_backoff', true, false]);
  assert.equal(rStack.evaluate({ epoch: 1, stopGeneration: 0, sampleAt: 1400, obs: { pos: pt(0.5, -56, 0.5), localSectionRev: 2 } }).proposal.args.route, 'safe');

  // Drop backoff scope/spawn/approach/capacity/move/expiry + mc.look & COGNITIVE_TASK isolation + preempted immunity
  const dStack = new AutonomyStack({ epoch: 1 }).ensureSlotRules();
  const dropOut = { ruleId: 'idle_pickup', id: 'mc.move', tier: T.IDLE_AUTONOMY, targetId: 99, dropSpawnKey: '99:7', dropPos: pt(2.5, 64, 0.5), dropApproach: 'a', dropCapacity: 4, dimension: 'overworld', now: 10000, result: { status: 'blocked', reached: true, collected: false, reason: 'not_collected' } };
  assert.deepEqual([dStack.recordReflexOutcome({ ...dropOut, preempted: true }).preempted, dStack.isDropBackedOff({ dropId: 99, now: 10100 })], [true, false]);
  dStack.recordReflexOutcome(dropOut);
  const dq = { dropId: 99, dropSpawnKey: '99:7', dropPos: pt(2.5, 64, 0.5), dropApproach: 'a', dropCapacity: 4, dimension: 'overworld', now: 12000 };
  assert.equal(dStack.isDropBackedOff(dq), true);
  for (const delta of [{ dropSpawnKey: '99:8' }, { dropApproach: 'b' }, { dropCapacity: 5 }, { dimension: 'the_nether' }, { dropPos: pt(3.2, 64, 0.5) }, { now: 15100 }]) {
    dStack.recordReflexOutcome(dropOut); assert.equal(dStack.isDropBackedOff({ ...dq, ...delta }), false);
  }
  dStack.recordReflexOutcome(dropOut);
  assert.deepEqual([
    dStack.evaluate({ epoch: 1, stopGeneration: 0, sampleAt: 10100, obs: new Map([[T.IDLE_AUTONOMY, { id: 'mc.move', args: { entityId: 99 }, ruleId: 'idle_pickup' }]]) }).reason,
    dStack.evaluate({ epoch: 1, stopGeneration: 0, sampleAt: 10100, obs: new Map([[T.IDLE_AUTONOMY, { id: 'mc.look', args: { entityId: 99 }, silent: true }]]) }).proposal.id,
    dStack.evaluate({ epoch: 1, stopGeneration: 0, sampleAt: 10100, obs: new Map([[T.COGNITIVE_TASK, { id: 'mc.move', args: { entityId: 99 } }]]) }).proposal.action,
    dStack.recordReflexOutcome({ ...dropOut, result: { collected: true } }).cleared, dStack.isDropBackedOff(dq),
  ], ['drop_backed_off', 'mc.look', 'mc.move', true, false]);

  // Maintenance policy: !inWater gate, foreground eat protection, _activeEat purity, mid-eat burst preemption, maintenance backoff
  assert.deepEqual(shouldAllowReflexEat({ inWater: true, food: 4, health: 8, takingUrgentDamage: true, foregroundActive: true, urgentMaintenanceReady: true }), { urgentEat: false, shouldProposeEat: false, canEat: false });
  assert.deepEqual([
    shouldAllowReflexEat({ inWater: false, food: 4, health: 8, takingUrgentDamage: true, foregroundActive: true, urgentMaintenanceReady: true }).canEat,
    isForegroundEatProtected({ ownerTier: T.COGNITIVE_TASK, candidateTier: T.BODY_MAINTENANCE, foregroundEating: true }),
    isForegroundEatProtected({ ownerTier: T.COGNITIVE_TASK, candidateTier: T.BODY_MAINTENANCE, foregroundEating: false, activeEat: { epoch: 1, startedAt: 1000, until: 5000 } }),
  ], [true, true, false]);

  const mStack = new AutonomyStack({ epoch: 1 }).ensureSlotRules();
  const eatMap = (extra = {}) => Object.assign(new Map([[T.BODY_MAINTENANCE, { id: 'mc.use', ruleId: 'reflex_eat', urgent: true, args: { via: 'held', gesture: 'hold', held: 'bread', holdMs: 2100 } }]]), extra);
  assert.deepEqual([
    mStack.evaluate({ epoch: 1, stopGeneration: 0, sampleAt: 1000, foregroundActive: true, obs: eatMap({ foregroundEating: true }) }).reason,
    mStack.evaluate({ epoch: 1, stopGeneration: 0, sampleAt: 1000, foregroundActive: true, obs: new Map([[T.IDLE_AUTONOMY, { id: 'mc.look', args: { entityId: 1 } }]]) }).reason,
    mStack.evaluate({ epoch: 1, stopGeneration: 0, sampleAt: 1000, activeSlotTier: T.COGNITIVE_TASK, obs: new Map([[T.BODY_MAINTENANCE, { id: 'mc.use', urgent: false, args: { held: 'bread' } }]]) }).reason,
    mStack.evaluate({ epoch: 1, stopGeneration: 0, sampleAt: 1000, obs: eatMap({ threatSample: buildThreatSample({ hp: 14, food: 20, sampleAt: 1000 }) }) }).reason,
  ], ['eat_window_protected', 'foreground_reserved', 'non_urgent_maintenance', 'food_full']);
  assert.deepEqual([mStack.evaluate({ epoch: 1, stopGeneration: 0, sampleAt: 1000, obs: eatMap() }).accepted, mStack._activeEat], [true, null]);
  mStack.beginActiveEat({ startedAt: 1000, holdMs: 2100, epoch: 1, stopGeneration: 0 });
  const skel = { id: 88, name: 'skeleton', type: 'hostile', pos: pt(10, 64, 0.5), hasLineOfSight: false };
  const midEat = Object.assign(new Map([[T.THREAT_RESPONSE, { id: 'mc.use', args: { via: 'held', hand: 'off', gesture: 'hold', holdMs: 700 }, targetId: 88 }]]), { threatSample: buildThreatSample({ sampleAt: 1600, pos: pt(0.5, 64, 0.5), hp: 10, food: 10, threats: [skel] }) });
  assert.equal(mStack.evaluate({ epoch: 1, stopGeneration: 0, sampleAt: 1600, obs: midEat, activeSlotTier: T.BODY_MAINTENANCE }).accepted, false);
  const burstEat = Object.assign(new Map(), { threatSample: buildThreatSample({ sampleAt: 1700, pos: pt(0.5, 64, 0.5), hp: 6, food: 10, shield: { equipped: true }, projectiles: [{ name: 'trident', pos: pt(6.5, 64.9, 0.5), velocity: pt(-1, 0, 0), shooterId: 88, blockable: true }], damageWindow: { windowMs: 10_000, totalLoss: 4, lastDamageAt: 1650, lastNonDrowningDamageAt: 1650, events: [{ at: 1650, amount: 4 }] }, threats: [skel] }) });
  assert.equal(mStack.evaluate({ epoch: 1, stopGeneration: 0, sampleAt: 1700, obs: burstEat, activeSlotTier: T.BODY_MAINTENANCE }).proposal.args.hand, 'off');
  mStack.clearActiveEat();
  mStack.recordReflexOutcome({ epoch: 1, stopGeneration: 0, tier: T.BODY_MAINTENANCE, ruleId: 'reflex_eat', status: 'blocked', item: 'bread', foodLevel: 10, now: 2000 });
  assert.deepEqual([mStack.evaluate({ epoch: 1, stopGeneration: 0, sampleAt: 2100, obs: eatMap({ food: 10 }) }).reason, mStack.evaluate({ epoch: 1, stopGeneration: 0, sampleAt: 11000, obs: eatMap({ food: 10 }) }).accepted], ['maintenance_backoff', true]);
  mStack.recordReflexOutcome({ epoch: 1, stopGeneration: 0, tier: T.BODY_MAINTENANCE, ruleId: 'reflex_eat', status: 'ok', item: 'bread', foodLevel: 10, now: 11100 });
  mStack.clearMaintenanceBackoffs();
});

test('Fall-water policy, leases, core reflex math, dimension_type codec, and DaemonCore reflex/suspend regressions', async () => {
  const fakeDrv = Object.assign(new EventEmitter(), { setAutonomyPolicy(p) { this.policy = p; }, async connect() {}, async disconnect() {}, knownContainers: () => [{ pos: pt(1) }], bedWorks: () => false, express: async (k) => ({ status: 'ok', kind: k }), prepareJumpPlacement: async () => true, releaseControlKeys: async () => true });
  const adapter = new MineflayerAdapter({ createDriver: () => fakeDrv }), trapped = [];
  adapter.on('vital_trapped', (ev) => trapped.push(ev));
  const fwStack = new AutonomyStack();
  fwStack.setFallWaterReflex('true'); adapter.setAutonomyPolicy({ fallWaterReflex: 1 });
  assert.deepEqual([fwStack.fallWaterReflex, adapter.fallWaterReflex], [false, false]);
  adapter.setAutonomyPolicy({ autoDefend: false, fallWaterReflex: true });
  await adapter.connect('local', 1);
  fakeDrv.emit('vital_trapped', { epoch: 1, hazard: 'drowning', oxygen: 8 });
  assert.deepEqual([fakeDrv.policy, trapped.length, (await adapter.express('wave', {}, { epoch: 1 })).kind], [{ autoDefend: false, fallWaterReflex: true }, 1, 'wave']);
  await adapter.disconnect();

  const fb = new FakeBodyAdapter({ position: pt(0.5, 80, 0.5) });
  fb.connect('local', 1);
  const stop = new StopLatch(), slot = new ActionArbiter(fb);
  fb.setAutonomyPolicy({ fallWaterReflex: true });
  assert.equal(fb.tryAcquireFallWaterLease({ epoch: 1, stopGeneration: 0 }), null);
  let preempted = 0; fb.bindFallWaterArbiter(slot, stop, { onPreempt: () => ++preempted });
  const sc = slot.acquire('script', 1, T.COGNITIVE_TASK);
  assert.deepEqual([fb.tryAcquireFallWaterLease({ epoch: 1, stopGeneration: 0 }), fb.requestFallWaterPreempt({ reason: 'fall' })], [null, 1]);
  slot.release(sc); fb.verifier.uncertainCells.add('20,64,20');
  const fwLease = fb.tryAcquireFallWaterLease({ epoch: 1, stopGeneration: 0 });
  assert.ok(fwLease); fwLease.guard();
  assert.throws(() => slot.acquire('other', 1), { code: E.BODY_BUSY });
  fb.setStopGeneration(stop.stop()); assert.throws(fwLease.guard, { code: E.INTERRUPTED });
  fwLease.release({ survived: true, pourConfirmed: true, cleanupConfirmed: false, effects: 'unknown' });
  assert.throws(() => slot.acquire('next', 1), { code: E.BODY_DIRTY });
  slot.dirty = false; fb.verifier.uncertainCells.add('0,64,0');
  assert.equal(fb.tryAcquireFallWaterLease({ epoch: 1, stopGeneration: 1 }), null);

  const policy = new BlockWritePolicy();
  policy.addProtectedRegion({ worldProfile: 'local', dimension: 'overworld', id: 'house', min: pt(0, 64, 0), max: pt(0, 64, 0) });
  const mkIo = (canWrite) => ({
    blockAt: (p) => (p.x === 0 && p.z === 0 && p.y === 79 ? { name: 'stone', shapes: [[0, 0, 0, 1, 1, 1]], properties: {} } : p.y === 64 && Math.abs(p.x) + Math.abs(p.z) === 1 ? { name: 'stone', shapes: [[0, 0, 0, 1, 1, 1]], properties: {} } : p.y <= 63 ? { name: 'moss_block', shapes: [[0, 0, 0, 1, 1, 1]], properties: {} } : { name: 'air', shapes: [], properties: {} }),
    canWrite, prepare: () => 'sent', use: () => 'sent',
  });
  const baseFrame = { now: 0, epoch: 1, dimension: 'overworld', ultrawarm: false, position: v3(0.5, 80, 0.5), velocity: v3(0, -0.0784, 0), onGround: true, health: 20, enabled: true, allowed: true, owner: {}, heldSlot: 36, heldName: 'water_bucket', timing: { epoch: 1, sampleAt: 0, server_tps: 20, clientTickP95Ms: 50, ping_ms: 0, phaseMs: 50, jitterMs: 0 } };
  const fallFrame = (extra = {}) => ({ ...baseFrame, ...extra, now: 100, position: v3(0.5, 65.8, 0.5), velocity: v3(0, -0.7, 0), onGround: false, timing: { ...baseFrame.timing, sampleAt: 100 } });
  const openIo = mkIo(() => true), rPour = new FallWaterReflex();
  rPour.tick(baseFrame, openIo);
  assert.equal(rPour.tick(fallFrame(), openIo).action, 'pour');
  for (const [veto, io] of [[{ ultrawarm: true, dimension: 'the_nether' }, openIo], [{ allowed: false }, openIo], [{ owner: null }, openIo], [{}, mkIo((p) => policy.checkWrite({ worldProfile: 'local', dimension: 'overworld', pos: p, action: 'place', isTargetEmpty: true }).allowed)]]) {
    const r = new FallWaterReflex(); r.tick({ ...baseFrame, ...veto }, io);
    assert.notEqual(r.tick(fallFrame(veto), io).action, 'pour');
  }

  const bt = (value) => ({ type: 'byte', value });
  const dimTypes = readDimensionTypes({ value: { 'minecraft:dimension_type': { value: { value: { value: { value: [
    { name: { value: 'minecraft:overworld' }, element: { value: { ultrawarm: bt(0), bed_works: bt(1), respawn_anchor_works: bt(0) } } },
    { name: { value: 'minecraft:the_nether' }, element: { value: { ultrawarm: bt(1), bed_works: bt(0), respawn_anchor_works: bt(1) } } },
  ] } } } } } });
  assert.deepEqual([dimTypes.get('overworld'), dimTypes.get('the_nether')], [{ ultrawarm: false, bedWorks: true, respawnAnchorWorks: false }, { ultrawarm: true, bedWorks: false, respawnAnchorWorks: true }]);

  const fwPre = []; let snaps = 0;
  const mkFwDrv = (slots) => {
    const sess = { ended: false, dimensionType: 'overworld', fallWaterLevel: 'overworld', ultrawarm: false, gate: { done: true }, bot: { quickBarSlot: 0, heldItem: slots[0] ?? null, game: { dimension: 'overworld', gameMode: 'survival' }, health: 20, registry: mcData, inventory: { slots: Object.assign(Array(46).fill(null), Object.fromEntries(slots.map((s) => [s.slot, s]))), selectedItem: null }, entity: { position: v3(0.5, 80, 0.5), velocity: v3(0, -0.1, 0), isInWater: false, isInLava: false, onGround: false, eyeHeight: 1.62, elytraFlying: false, effects: { 16: { id: 16, name: 'night_vision' } } }, getControlState: () => false } };
    return { epoch: 1, halted: false, autonomy: { fallWaterReflex: true }, stopLatch: { halted: false }, controls: { signal: { aborted: false } }, pending: new Set(), ledger: { inventoryStateStale: false, slots: new Map(slots.map((s) => [s.slot, s])), item: (s) => slots.find((i) => i.slot === s) ?? null }, telemetryData: { serverTpsSamples: [20, 20, 20], tickDeltas: [25, 50, 50, 50, 110] }, isUltrawarm: () => false, worldSnapshot: () => ({ readCell: () => ({ state: 'unknown' }) }), snapshot: () => { snaps++; return { ultrawarm: false }; }, session: sess, navigationPort: { requestFallWaterPreempt: (info) => fwPre.push(info) } };
  };
  const dNo = mkFwDrv([{ slot: 36, name: 'stone', count: 16 }]), fw1 = new MineflayerFallWater(dNo, dNo.session);
  fw1.pings = [{ at: 1000, ms: 20 }]; fw1.tpsAt = 1000;
  assert.ok(fw1.timing(1100) && fw1.idle());
  dNo.session.bot.entity.effects = { 25: { id: 25, name: 'levitation' } }; assert.equal(fw1.idle(), false);
  dNo.session.bot.entity.effects = {}; fw1.tick(100); dNo.session.bot.entity.position.y = 75; dNo.session.bot.entity.velocity.y = -0.6; fw1.tick(200);
  const dYes = mkFwDrv([{ slot: 12, name: 'water_bucket', count: 1 }]), fw2 = new MineflayerFallWater(dYes, dYes.session);
  fw2.tick(100); dYes.session.bot.entity.position.y = 75; dYes.session.bot.entity.velocity.y = -0.6; fw2.tick(200); fw2.tick(250);
  assert.deepEqual([fwPre.length, snaps], [1, 0]);
  const executed = [], gate = Promise.withResolvers();
  const body = makeFakeBody({ async resampleReflex(i) { if (i.ruleId === 't20') await gate.promise; return i; }, async execute(_id, _a, ctx) { executed.push(ctx.reflexHazard ?? null); return { status: 'ok', effects: FX.CONFIRMED, vitalOutcome: 'escaped' }; } });
  const core = new DaemonCore({ body, owners: new OwnerRegistry({ owners: ['Alex'] }), runner: { run: async () => ({ ok: true }) }, tracePath: null, metricsPath: null, memoryDir: null, ambientChat: false });
  core.state = C.READY; core.epoch = 1; core.body = body; core.arbiter.body = body;
  const fg = core.arbiter.acquire('fg-1', 1, T.COGNITIVE_TASK, { action: 'script' });
  core.active = { id: 'fg-1', lease: fg, stopping: false, cancel: () => {} };
  const t20 = { kind: 'autonomy_proposal', epoch: 1, stopGeneration: 0, sampleAt: 1000, tier: T.THREAT_RESPONSE, id: 'mc.move', ruleId: 't20', args: { awayFrom: pt(3), distance: 6, route: 'safe' } };
  const t10 = { kind: 'autonomy_proposal', epoch: 1, stopGeneration: 0, sampleAt: 1010, tier: T.VITAL_ESCAPE, id: 'mc.move', hazard: 'lava', safeOnly: true, args: { route: 'safe', maxBreak: 0, maxPlace: 0, timeoutMs: 2000 } };
  const p20 = core.runReflex(t20); await new Promise((r) => setTimeout(r, 15));
  assert.equal(core.arbiter.pausedLease, null);
  const origAcq = core.arbiter.acquire.bind(core.arbiter); let injected = false; let pausedAtAcquire = null;
  core.arbiter.acquire = (...a) => { const l = origAcq(...a); if (!injected && a[2] === T.THREAT_RESPONSE) { injected = true; pausedAtAcquire = core.arbiter.pausedLease; core._queuedReflex = { intent: core._parseReflexProposal(t10), payload: t10 }; } return l; };
  gate.resolve(); await p20; await new Promise((r) => setTimeout(r, 25));
  assert.deepEqual([pausedAtAcquire, core._queuedReflex, core.arbiter.pausedLease, executed.includes('lava')], [fg, null, null, true]);
  const tLease = core.arbiter.acquire('t-to', 1, T.VITAL_ESCAPE);
  await core.arbiter.revoke(tLease, { reason: REVOKE_REASONS.TIMEOUT });
  assert.equal(tLease.signal.reason?.code, E.TIMEOUT); core.close();
});

test('Combat arbitration, respawn readiness, unarmored cave-pack withdrawal, and crossfire escape', () => {
  assert.deepEqual(evaluateCombatSovereignty({ ownedDecision: true, decision: { emergency: { kind: 'melee' }, controlled: true } }), { allowTier20Preempt: false, reason: 'encounter_controlled' });
  assert.deepEqual(evaluateCombatSovereignty({ ownedDecision: false, combatPrepActive: true, decision: { emergency: null } }), { allowTier20Preempt: false, reason: 'encounter_prep_protected' });
  assert.deepEqual([
    evaluateCombatSovereignty({ ownedDecision: false, decision: { emergency: { kind: 'creeper_fuse' }, controlled: false } }).allowTier20Preempt,
    evaluateCombatSovereignty({ ownedDecision: false, escape: true }).allowTier20Preempt,
    evaluateCombatSovereignty({ ownedDecision: true, escape: true }).allowTier20Preempt,
    shouldKeepShieldOnMove({ hasOffhandShield: false, shieldActive: true, inCombat: true }),
    shouldKeepShieldOnMove({ hasOffhandShield: true, shieldActive: true, inCombat: true }),
    shouldKeepShieldOnMove({ hasOffhandShield: true, shieldActive: true, isReflex: true, args: { awayFrom: pt(5) } }),
    shouldKeepShieldOnMove({ hasOffhandShield: true, shieldActive: true, isReflex: false }),
  ], [true, true, false, false, true, true, false]);

  const stack = new AutonomyStack({ epoch: 1 }).ensureSlotRules();
  const z1 = { id: 41, spawnKey: '41:z1', name: 'zombie', type: 'hostile', pos: pt(3.5, 112, 0.5), reachDistance: 3.4, hasLineOfSight: true, lastDamageAt: 950 };
  const z2 = { id: 42, spawnKey: '42:z2', name: 'zombie', type: 'hostile', pos: pt(4.5, 112, 0.5), reachDistance: 4.2, hasLineOfSight: true };
  const mkObs = (threats, extraSample = {}, extraObs = {}) => Object.assign(
    new Map([[T.COMBAT_DEFENSE, { id: 'mc.attack', args: { target: 'zombie' }, targetId: threats[0].id, target: 'zombie' }]]),
    { threatSample: buildThreatSample({ scope: { epoch: 1, dimension: 'overworld', sectionRev: 3 }, sampleAt: 1000, pos: pt(0.5, 110, 0.5), hp: 18, food: 16, threats, ...extraSample }), ...extraObs },
  );
  const cave = stack.evaluate({ epoch: 1, stopGeneration: 0, sampleAt: 1000, obs: mkObs([z1, z2], { equipment: {}, damageWindow: { windowMs: 10_000, totalLoss: 4, lastDamageAt: 950, events: [{ at: 950, amount: 4 }] } }, { combatContext: { stepEvaluator: ({ to }) => ({ pos: to }) } }) });
  assert.deepEqual([cave.proposal.tier, cave.proposal.id, cave.proposal.threatAssessment.reason], [T.THREAT_RESPONSE, 'mc.move', 'unarmored_outnumbered_unreachable']);
  assert.equal(stack.evaluate({ epoch: 1, stopGeneration: 0, sampleAt: 1100, obs: mkObs([{ ...z1, id: 43, spawnKey: '43:z3', pos: pt(2.0, 110, 0.5), reachDistance: 1.8, lastDamageAt: null }], { hp: 20, equipment: { head: 'iron_helmet', torso: 'iron_chestplate', legs: 'iron_leggings', feet: 'iron_boots' } }) }).proposal.tier, T.COMBAT_DEFENSE);
  assert.equal(stack.evaluate({ epoch: 1, stopGeneration: 0, sampleAt: 1200, obs: mkObs([{ ...z1, lastDamageAt: null }], { hp: 20, weapon: { name: 'iron_sword' } }, { sectionRev: 3, approachResult: { reached: false, reason: 'no_stance', target: z1, targetPos: z1.pos } }) }).reason, 'target_cached_unreachable');
  assert.equal(stack.evaluate({ epoch: 1, stopGeneration: 0, sampleAt: 1400, obs: mkObs([{ ...z1, pos: pt(2.0, 110, 0.5), reachDistance: 1.8, lastDamageAt: null }], { hp: 20, weapon: { name: 'iron_sword' } }, { sectionRev: 3 }) }).proposal.tier, T.COMBAT_DEFENSE);
  stack.recordUnreachableTarget({ target: z1, defenderPos: pt(0.5, 110, 0.5), now: 1500 }); stack.clearUnreachableCache();

  const rStack = new AutonomyStack({ epoch: 1, worldProfile: 'local', dimension: 'overworld' }).ensureSlotRules();
  assert.throws(() => rStack.setReadinessState('bogus'), { code: E.BAD_ARGUMENT });
  rStack.setAnchor('base', { pos: pt(0), radius: 10, dimension: 'overworld', worldProfile: 'local' });
  rStack.setEpoch(2, 'respawn', { now: 1000 });
  const skelSample = buildThreatSample({ scope: { epoch: 2, dimension: 'overworld', profile: 'local' }, sampleAt: 2000, pos: pt(0.5), hp: 20, equipment: {}, threats: [{ id: 10, name: 'skeleton', type: 'hostile', pos: pt(12), hasLineOfSight: true }] });
  assert.deepEqual([
    rStack.readinessState(),
    rStack.evaluate({ epoch: 2, stopGeneration: 0, sampleAt: 2000, obs: Object.assign(new Map([[T.COMBAT_DEFENSE, { id: 'mc.attack', targetId: 10, reason: 'ranged_rush', targetPos: pt(12), args: { entityId: 10 } }]]), { threatSample: skelSample }) }).proposal.reason,
    rStack.evaluate({ epoch: 2, stopGeneration: 0, sampleAt: 2020, obs: Object.assign(new Map([[T.IDLE_AUTONOMY, { id: 'mc.move', ruleId: 'idle_pickup', targetId: 91, dropPos: pt(10), args: { entityId: 91 } }]]), { pos: pt(0.5) }) }).accepted,
    rStack.evaluatePostThreatReturn({ pos: pt(20), sampleAt: 5000, threatClearedAt: 1000, epoch: 2, stopGeneration: 0, dimension: 'overworld', profile: 'local' }),
    rStack.evaluate({ epoch: 2, stopGeneration: 0, sampleAt: 2050, obs: Object.assign(new Map([[T.BODY_MAINTENANCE, { id: 'mc.equip', args: { item: 'iron_chestplate' } }]]), { threatSample: { ...skelSample, threats: [] } }) }).proposal.id,
  ], ['recovering', 'undergeared', false, null, 'mc.equip']);
  rStack.evaluate({ epoch: 2, stopGeneration: 0, sampleAt: 2200, obs: { pos: pt(0.5), dimension: 'overworld', profile: 'local', threatSample: buildThreatSample({ scope: { epoch: 2, dimension: 'overworld', profile: 'local' }, sampleAt: 2200, pos: pt(0.5), hp: 20, equipment: { torso: 'iron_chestplate', offhand: 'shield' }, shield: { equipped: true }, threats: [] }) } });
  const shObs = Object.assign(new Map([[T.THREAT_RESPONSE, { id: 'mc.equip', reason: 'ranged_need_shield', args: { item: 'shield', destination: 'off-hand' } }]]), { threatSample: buildThreatSample({ sampleAt: 2300, pos: pt(0.5), hp: 20, equipment: { head: 'iron_helmet', torso: 'iron_chestplate', legs: 'iron_leggings', feet: 'iron_boots', hand: 'iron_sword' }, threats: [{ id: 10, name: 'skeleton', type: 'hostile', pos: pt(12), hasLineOfSight: true }] }) });
  assert.deepEqual([rStack.readinessState(), rStack.evaluate({ epoch: 2, stopGeneration: 0, sampleAt: 2300, obs: shObs }).proposal.tier], ['available', T.THREAT_RESPONSE]);

  const cStack = new AutonomyStack({ epoch: 1, dimension: 'overworld', worldProfile: 'local' }).ensureSlotRules();
  cStack.setAnchor('work', { pos: pt(0.5, 64, 0.5), radius: 1, dimension: 'overworld', worldProfile: 'local' });
  cStack.setReadinessState('recovering', { at: 1000, anchor: { pos: pt(0.5, 64, 0.5), radius: 1 } });
  const cSample = buildThreatSample({ scope: { epoch: 1, dimension: 'overworld', profile: 'local' }, pos: pt(0.5, 64, 0.5), threats: [pt(0.5, 64, -7), pt(6, 64, -4), pt(-6, 64, -4)].map((p, i) => ({ pos: p, name: 'skeleton', type: 'hostile', id: i + 1 })), hp: 7, food: 15, weapon: { name: 'stone_sword' }, sampleAt: 1050 });
  const cPlan = evaluateDefenseIntent({ kit: buildFullCombatKit({ equipment: { hand: 'stone_sword' } }), threatSample: cSample, episodeStore: cStack.combatEpisodeStore, inside: (p) => cStack.isWithinLeash(p, cStack.getAnchor('work')), terrain: { clearRay: (a, b) => Math.max(a.z, b.z) < 4 }, stepEvaluator: ({ to }) => ({ pos: to }) });
  const cObs = Object.assign(new Map([[T.COMBAT_DEFENSE, { id: 'mc.attack', args: { entityId: 1 }, reason: 'ranged_rush' }]]), { threatSample: cSample, projectedPathRadius: 9, retreatPathExceedsLeash: true });
  const esc = cStack.evaluate({ epoch: 1, stopGeneration: 0, sampleAt: 1050, obs: cObs, activeSlotTier: T.COMBAT_DEFENSE });
  assert.deepEqual([esc.preempts, esc.proposal.tier, esc.proposal.args.maxBreak, esc.proposal.args.maxPlace], [true, T.THREAT_RESPONSE, 0, 0]);
  assert.ok(validateCapabilityArgs(esc.proposal.action, esc.proposal.args).to.z >= 4);
  const detach = cStack.attachCombat({ epoch: 1, generation: 0, preview: () => cPlan.decision });
  assert.notEqual(cStack.evaluate({ epoch: 1, stopGeneration: 0, sampleAt: 1050, obs: cObs, activeSlotTier: T.COMBAT_DEFENSE }).preempts, true);
  cObs.set(T.VITAL_ESCAPE, { id: 'mc.move', hazard: 'lava', safeOnly: true, args: { to: pt(5, 64, 0.5) } });
  assert.equal(cStack.evaluate({ epoch: 1, stopGeneration: 0, sampleAt: 1050, obs: cObs, activeSlotTier: T.COMBAT_DEFENSE }).proposal.tier, T.VITAL_ESCAPE);
  detach();
});

test('Entity policy, threat ranking, creeper fuse tracking, survival math, and UnreachableTargetCache', () => {
  assert.deepEqual([isPlayerEntity({ type: 'player', name: 'Alex' }), isPlayerEntity({ name: 'zombie', type: 'hostile' })], [true, false]);
  for (const name of ['item', 'arrow', 'armor_stand', 'boat', 'minecart']) {
    assert.ok(NON_COMBAT_ENTITY_NAMES.has(name) && isNonCombatEntity({ name }));
    assert.throws(() => assertLegalCombatTarget({ id: 1, name }), { code: E.POLICY_DENIED });
  }
  assert.throws(() => assertLegalCombatTarget({ id: 3, type: 'player', name: 'Steve' }), { code: E.POLICY_DENIED });
  assert.deepEqual([isHostileEntity({ name: 'hoglin', type: 'animal' }, MOCK_DEFS), isHostileEntity({ name: 'cow', type: 'animal' }, MOCK_DEFS), targeting.eligibleCombatTarget({ id: 5, name: 'cow', type: 'animal' }, { explicit: true }), targeting.eligibleCombatTarget({ id: 5, name: 'cow', type: 'animal' }, { defense: true, entitiesByName: MOCK_DEFS })], [true, false, true, false]);

  const me = { id: 1, type: 'player', name: 'player', pos: pt(0) };
  assert.deepEqual([
    canSweepSafely({ attackerPos: me.pos, targetPos: pt(2.5), entities: [me, { id: 2, type: 'player', pos: pt(-1.2) }, { id: 3, type: 'player', pos: pt(6) }], attackerId: 1 }).safe,
    canSweepSafely({ attackerPos: me.pos, targetPos: pt(2.5), entities: [me, { id: 4, type: 'player', pos: pt(3.5, 64, 0.9) }], attackerId: 1 }).nearbyPlayerIds,
    canSweepSafely({ attackerPos: me.pos, targetPos: pt(3.2), entities: [me, { id: 5, type: 'player', pos: pt(1.2, 64, 0.4) }], attackerId: 1 }).nearbyPlayerIds,
  ], [true, [4], [5]]);

  const tridentD = { id: 501, name: 'drowned', type: 'hostile', pos: pt(10), heldItem: { name: 'trident' }, hasLineOfSight: true };
  assert.deepEqual([isRangedThreatEntity(tridentD), isRangedThreatEntity({ name: 'drowned', equipment: [{ name: 'trident' }] }), isRangedThreatEntity({ name: 'drowned' })], [true, true, false]);
  assert.deepEqual(targeting.rankThreats([me, { id: 2, type: 'projectile', name: 'arrow', pos: pt(1) }, { id: 3, name: 'zombie', type: 'hostile', pos: pt(3) }, { id: 4, name: 'zombie', type: 'hostile', pos: pt(5) }, { id: 5, name: 'skeleton', type: 'hostile', pos: pt(10), hasLineOfSight: true }, { id: 6, name: 'skeleton', type: 'hostile', pos: pt(8), hasLineOfSight: false }, { id: 7, name: 'creeper', type: 'hostile', pos: pt(4), fusing: true }], { pos: pt(0), entitiesByName: MOCK_DEFS, recentAttackers: new Set([4]) }).map((e) => e.id), [7, 5, 4, 3, 6]);
  assert.deepEqual(sampleHostileProjectiles([{ id: 601, name: 'arrow', type: 'projectile', position: pt(6, 65, 0), velocity: pt(-1.5, 0.05, 0), shooterId: 501 }, { id: 602, name: 'arrow', type: 'projectile', position: pt(6, 64, 0), velocity: pt(0, 0, 0), onGround: true }, { id: 603, name: 'small_fireball', type: 'projectile', position: pt(5, 65, 0), velocity: pt(-1, 0, 0) }], pt(0)).map((p) => p.id), [601, 603]);

  const shifted = Array(19).fill('x'); shifted[17] = 'swell_dir'; shifted[18] = 'is_ignited';
  const customData = { entitiesByName: { creeper: { name: 'creeper', metadataKeys: shifted } } };
  assert.deepEqual([targeting.isCreeperFusing({ name: 'creeper', metadata: { 16: 1, 17: -1 } }, customData), targeting.isCreeperFusing({ name: 'creeper', metadata: { 16: -1, 17: 1 } }, customData), targeting.isCreeperImminent({ name: 'creeper', metadata: { 16: 1 }, pos: pt(3) }, pt(0))], [false, true, true]);
  const ft = new targeting.CreeperFuseTracker(), cr = { name: 'creeper', id: 12, metadata: { 16: 1, 17: true } };
  assert.deepEqual([ft.observe(cr, 1000).ticks, ft.observe(cr, 1450).remainingMs], [18, 150]);
  cr.metadata[16] = -1; assert.deepEqual([ft.observe(cr, 1500).ticks, ft.observe(cr, 1800).ticks], [28, 22]);
  cr.metadata[18] = true; assert.equal(ft.observe(cr, 1850).remainingMs, 450); ft.prune(6000);

  assert.deepEqual([
    targeting.estimateEffectiveHp({ hp: 16, absorption: 4, armor: 20, toughness: 8 }),
    targeting.estimateConservativeDpsUpperBound({ hp: 10, armor: 20, toughness: 8, now: 1000, pos: pt(0), damageWindow: { windowMs: 10_000, totalLoss: 8, lastDamageAt: 900, events: [{ at: 200, amount: 4 }, { at: 900, amount: 4 }] }, threats: [{ id: 1, name: 'zombie', type: 'hostile', pos: pt(2) }] }),
    targeting.estimateConservativeDpsUpperBound({ armor: 0, pos: pt(0), threats: [{ id: 1, name: 'zombie', type: 'hostile', pos: pt(2) }] }),
    targeting.applyArmorDamageReduction(4.5, 15, 0) < 2.3,
    Number.isFinite(targeting.assessSurvivalMargin({ hp: 10, now: 5000, pos: pt(0), damageWindow: { windowMs: 10_000, totalLoss: 8, lastDamageAt: null, events: [{ amount: 8, at: NaN }] }, threats: [{ id: 9, name: 'zombie', type: 'hostile', pos: pt(2) }] }).survivalTimeMs),
  ], [20, 8, 4.5, true, true]);
  const pillagers = [12, 13, 14, 15].map((x, i) => ({ id: 700 + i, name: 'pillager', type: 'hostile', pos: pt(x, 64, 0.5), hasLineOfSight: true, rangedLos: true }));
  const nakedP = targeting.assessSurvivalMargin({ pos: pt(0.5), hp: 20, armor: 0, threats: pillagers });
  assert.deepEqual([nakedP.conservativeDpsUpperBound, nakedP.survivalTimeMs, nakedP.shouldRetreat, targeting.assessSurvivalMargin({ pos: pt(0.5), hp: 20, armor: 15, threats: pillagers }).shouldRetreat], [8, 2500, true, false]);

  const cache = new targeting.UnreachableTargetCache({ maxEntries: 2, ttlMs: 5000 });
  const z = { id: 410, uuid: 'loc-1', name: 'zombie', pos: pt(4.5, 112, 0.5) }, dp = pt(0.5, 110, 0.5);
  cache.record({ target: z, defenderPos: dp, localSectionRev: 3, sectionRev: 10, epoch: 1, now: 1000 });
  assert.ok(cache.size === 1 && cache.getEntry({ target: z, defenderPos: dp, localSectionRev: 3, sectionRev: 11, epoch: 1, now: 1200 }));
  for (const chg of [{ localSectionRev: 4 }, { defenderPos: pt(2.5, 110, 0.5) }, { epoch: 2 }, { now: 7000 }, { target: { ...z, pos: pt(2, 110, 0.5) } }]) {
    cache.record({ target: z, defenderPos: dp, localSectionRev: 3, epoch: 1, now: 1000 });
    assert.equal(cache.isUnreachable({ target: z, defenderPos: dp, localSectionRev: 3, epoch: 1, now: 1200, ...chg }), false);
  }
  cache.record({ target: z, defenderPos: dp, localSectionRev: 3, epoch: 1, now: 1000 });
  assert.equal(cache.invalidate(z), true);
});

test('Melee cooldowns, sweep safety, weapon ranking, AttackRechargeTracker, and knockback settle', () => {
  assert.deepEqual([WEAPON_COOLDOWN_TICKS.iron_sword, WEAPON_COOLDOWN_TICKS.iron_axe, WEAPON_COOLDOWN_TICKS.diamond_axe, resolveAttackCooldownMs('iron_sword'), resolveAttackCooldownMs('stone_axe'), resolveAttackCooldownMs('trident'), resolveAttackCooldownMs(null), resolveAttackCooldownMs('iron_sword', 2.0), resolveAttackCooldownMs('iron_sword', NaN)], [13, 23, 20, 650, 1250, 950, 250, 500, 650]);
  const target = { id: 10, name: 'zombie', type: 'hostile', pos: pt(2.2), width: 0.6, height: 1.8 };
  assert.deepEqual([
    checkMeleeSweep({ attackerId: 1, attackerPos: pt(0), target, entities: [target, { id: 19, name: 'zombie', type: 'hostile', pos: pt(2.4, 64, 0.6) }, { id: 20, name: 'cow', type: 'animal', pos: pt(2.4, 64, 0.6) }] }).safe,
    checkMeleeSweep({ attackerId: 1, attackerPos: pt(0), target, entities: [target, { id: 22, name: 'villager', pos: pt(2.4, 64, 0.6) }] }).reason,
    checkMeleeSweep({ attackerId: 1, attackerPos: pt(0), target, entities: [target, { id: 23, name: 'wolf', owner: 'Alex', pos: pt(2.3, 64, -0.5) }] }).reason,
    checkMeleeSweep({ attackerId: 1, attackerPos: pt(0), target, entities: [target, { id: 24, type: 'player', name: 'Alex', pos: pt(2.5, 64, 0.5) }] }).reason,
  ], [true, 'protected_bystander_in_sweep', 'protected_bystander_in_sweep', 'player_in_sweep']);

  const wSword = { slot: 36, name: 'wooden_sword', count: 1 }, dAxe = { slot: 39, name: 'diamond_axe', count: 1 }, dSword = { slot: 10, name: 'diamond_sword', count: 1 }, sharpIron = { slot: 36, name: 'iron_sword', count: 1, enchants: [{ name: 'sharpness', lvl: 3 }] };
  assert.deepEqual([
    chooseMeleeWeapon([{ slot: 36, name: 'stick', count: 4 }, { slot: 38, name: 'diamond_hoe', count: 1 }, { slot: 40, name: 'iron_sword', count: 1, maxDurability: 250, damage: 250 }]),
    chooseMeleeWeapon([wSword, dAxe, dSword], { held: wSword }).name,
    chooseMeleeWeapon([dSword, sharpIron], { held: sharpIron }).item,
    chooseMeleeWeapon([dSword, sharpIron, dAxe], { avoidSweep: true }).name,
    chooseMeleeWeapon([dSword], { avoidSweep: true }),
    chooseMeleeWeapon([dSword, { slot: 41, name: 'trident', count: 1 }], { avoidSweep: true }).kind,
    chooseMeleeWeapon([{ slot: 36, name: 'netherite_pickaxe', count: 1 }, { slot: 37, name: 'diamond_shovel', count: 1 }]).kind,
    chooseMeleeWeapon([{ slot: 10, name: 'iron_sword', count: 1 }, { slot: 38, name: 'iron_sword', count: 1 }]).slot,
  ], [null, 'diamond_sword', sharpIron, 'diamond_axe', null, 'trident', 'tool', 38]);

  const r = new AttackRechargeTracker();
  assert.deepEqual([r.observeHeld({ slot: 36, slotRev: 1, weaponName: 'wooden_pickaxe', now: 1000 }), r.observeHeld({ slot: 37, slotRev: 2, weaponName: 'iron_sword', now: 1100 }), r.remainingMs('iron_sword', null, 1100), r.isReady('iron_sword', null, 1500), r.isReady('iron_sword', null, 1750)], [false, true, 650, false, true]);
  r.recordSwing(2000);
  assert.deepEqual([r.remainingMs('iron_sword', null, 2200), resolveKnockbackSettleMs({ confirmed: true, cooldownMs: 650 }), resolveKnockbackSettleMs({ confirmed: false, cooldownMs: 650, isCreeper: true }), resolveKnockbackSettleMs({ confirmed: false, cooldownMs: 650 }), resolveKnockbackSettleMs({ cooldownMs: 650, knockbackWaitMs: 80 })], [450, 0, 180, 100, 80]);
});

test('Defense planner, full combat kit, footwork, recovery walk, cornered counter, and stagnant-tactic rotation', () => {
  assert.deepEqual([
    ARMOR_STATS.diamond_chestplate.durability,
    chooseBetterArmor([{ slot: 9, name: 'diamond_chestplate', count: 1, durabilityUsed: 528 }], {}),
    chooseBetterArmor([{ slot: 9, name: 'diamond_chestplate', count: 1 }], { chest: { name: 'elytra' } }),
    chooseBetterArmor([{ slot: 9, name: 'diamond_helmet', count: 1 }], { head: 'carved_pumpkin' }),
    chooseBetterArmor([{ slot: 9, name: 'leather_chestplate', count: 1 }], { torso: { name: 'diamond_chestplate' } }),
    chooseBetterArmor([{ slot: 9, name: 'diamond_chestplate', count: 1 }], { chest: { name: 'iron_chestplate' } })?.equipSlot,
  ], [528, null, null, null, null, 'torso']);

  const items = [{ slot: 36, name: 'bread', count: 4 }, { slot: 9, name: 'cobblestone', count: 16 }];
  const naked = buildFullCombatKit({ items });
  const full = buildFullCombatKit({ items: [...items, { name: 'stone_sword', slot: 11 }, { name: 'bow', slot: 44 }, { name: 'spectral_arrow', slot: 12 }], equipment: { chest: 'diamond_chestplate', feet: 'iron_boots', offhand: 'shield' }, shieldCooldownMs: 200 });
  assert.deepEqual([naked.equipped, naked.bestFood.name, naked.scaffoldBlocks, full.equipped, full.bestWeapon.name, full.hasRangedWeapon, full.hasAmmo, full.armorPoints, full.toughness, full.shieldAvailable, buildFullCombatKit({ equipment: { offhand: { name: 'shield', durabilityUsed: 336 }, head: { name: 'diamond_helmet', remainingDurability: 0 } } }).equipped], [false, 'bread', 16, true, 'stone_sword', true, true, 10, 2, false, false]);

  const calmC = { id: 101, name: 'creeper', position: pt(3) }, fuseC = { id: 102, name: 'creeper', position: pt(-3.5), fusing: true, fuseTicks: 24 };
  const sample = buildThreatSample({ pos: pt(0), threats: [calmC, fuseC], shield: { equipped: true }, sampleAt: 1000 });
  let evals = 0;
  const pFuse = planTacticalDefense({ threatSample: sample, stepEvaluator: ({ from, to }) => { evals++; return from === to ? { pos: to } : null; } });
  const cCalls = evals;
  assert.deepEqual([pFuse.action, pFuse.reason, pFuse.targetId, new AutonomyStack({ epoch: 1 }).ensureSlotRules().evaluate({ obs: Object.assign(new Map(), { threatSample: sample }), sampleAt: 1000, epoch: 1, stopGeneration: 0 }).proposal.tier, evals], ['shield_block', 'creeper_fuse', 102, T.COMBAT_DEFENSE, cCalls]);
  const needSh = planTacticalDefense({ threats: [{ id: 1, name: 'skeleton', dist: 10, position: pt(10) }], health: 20, shieldEquipped: false, hasShieldInBag: true, shieldSlot: 15 });
  assert.deepEqual([planTacticalDefense({ pos: pt(0), weapon: { name: 'iron_sword' }, threats: [calmC, { ...fuseC, position: pt(12) }] }).action, needSh.action, needSh.reason, needSh.urgent], ['engage', 'equip_shield', 'ranged_need_shield', undefined]);

  const pos = pt(0.5, 64, 0.5), skels = [pt(0.5, 64, -7), pt(6, 64, -5), pt(-6, 64, -4)].map((p, i) => ({ id: 10 + i, name: 'skeleton', position: p, width: 0.6, height: 1.99 }));
  const kit = buildFullCombatKit({ items: [{ slot: 36, name: 'stone_sword' }] });
  const coverPlan = evaluateDefenseIntent({ kit, threatSample: { pos, hp: 10, threats: skels, sampleAt: 1000 }, stepEvaluator: ({ to }) => ({ pos: to }), terrain: { clearRay: (a, b) => Math.max(a.z, b.z) < 4 } });
  const burst = evaluateDefenseIntent({ kit, threatSample: { pos, hp: 13, projectiles: [{ id: 20, shooterId: 10, name: 'trident', pos: pt(4, 64.9, 0.5), velocity: pt(-1, 0, 0), blockable: true }, { id: 21, shooterId: 11, name: 'trident', pos: pt(-3, 64.9, 0.5), velocity: pt(1, 0, 0), blockable: true }] }, stepEvaluator: ({ to }) => ({ pos: to }) });
  assert.deepEqual([coverPlan.disposition, coverPlan.action, coverPlan.rangedOrigins.length, coverPlan.retreatTo.z >= 4, burst.decision.pressure.outmatched, burst.disposition], ['take_cover', 'retreat', 3, true, true, 'break_contact']);

  const supplies = buildFullCombatKit({ items: [{ slot: 36, name: 'bread' }, { slot: 37, name: 'cobblestone', count: 2 }] }), blockedStep = ({ from, to }) => (from === to ? { pos: to, jumpClear: true } : null);
  const canEdit = evaluateDefenseIntent({ kit: supplies, pos, stepEvaluator: blockedStep, threats: [skels[0]], now: 1000, defensiveEditAllowance: 2 });
  const corner = evaluateDefenseIntent({ kit: supplies, pos, stepEvaluator: blockedStep, threats: [skels[0], { id: 6, name: 'zombie', position: pt(0.5, 64, -1.5), width: 0.6 }], now: 1000, episodeStore: createCombatEpisodeStore() });
  assert.deepEqual([
    evaluateDefenseIntent({ kit: supplies, pos, stepEvaluator: blockedStep, threats: [skels[0]], now: 1000, defensiveEditAllowance: 0 }).defensiveEditAllowed,
    canEdit.disposition, canEdit.defensiveEditAllowed, canEdit.itemName, corner.action, corner.decision.cornerCounter, corner.decision.sprintReset,
    evaluateDefenseIntent({ pos, items: [{ slot: 9, name: 'iron_chestplate', count: 1 }], threats: [], now: 1000 }).action,
  ], [undefined, 'take_cover', true, 'cobblestone', 'engage', true, true, 'equip_armor']);

  const witchSnap = targeting.buildCombatSnapshot({ pos: pt(0), weapon: { name: 'iron_sword' }, threats: [{ id: 8, name: 'witch', metadata: { 17: true }, position: pt(0, 64, 2.5) }] });
  for (const headroom of [false, true]) {
    const d = decideCombat({ snapshot: witchSnap, stepEvaluator: ({ to, kind }) => (kind === 'hold' ? { pos: to, jumpClear: headroom } : { pos: to }) });
    assert.deepEqual([d.action, d.jumpCrit, d.sprintReset], ['strike', headroom, !headroom]);
  }
  const eatSnap = targeting.buildCombatSnapshot({ pos: pt(0), hp: 8, food: 10, now: 1200, damageWindow: { events: [] }, threats: [{ id: 1, name: 'zombie', position: pt(12) }] });
  assert.deepEqual([evaluateCombatEatPreemption({ activeEat: { startedAt: 1000, until: 2600 }, snapshot: eatSnap, now: 1200 }).preempt, evaluateCombatEatPreemption({ activeEat: { startedAt: 1000, until: 2600 }, snapshot: eatSnap, hazard: 'lava', now: 1200 }).reason], [false, 'fatal_hazard']);
  assert.ok(planRecoveryWalk({ snapshot: eatSnap, step: { keys: ['back'], pos: pt(-1), jump: false, ledge: false, exposure: { ranged: 0, melee: 0 } }, hold: { ledge: false }, impacts: [] }, null));

  for (const recov of [false, true]) {
    const ep = createCombatEpisodeStore();
    const run = (now) => evaluateDefenseIntent({ kit: buildFullCombatKit({ items: [{ name: 'diamond_sword', slot: 36 }] }), pos, threats: [{ id: 9, name: 'zombie', position: pt(0.5, 64, -4.5) }], hp: recov ? 7 : 20, recovering: recov, episodeStore: ep, hasCombatLease: true, now, stepEvaluator: ({ to }) => ({ pos: to }) });
    const b = run(1000); run(1450); assert.equal(ep.failedTactics.size, 0);
    const a = run(1500); assert.equal(ep.failedTactics.has(b.decision.disposition), true);
    if (!recov) assert.equal(a.disposition, 'break_contact'); else assert.notDeepEqual(a.decision.step.pos, b.decision.step.pos);
  }

  const fwSnap = targeting.buildCombatSnapshot({ pos, threats: [hostileAt(1.8)], liveEntities: [{ id: 99, name: 'cow', width: 0.9, height: 1.4, position: pt(1.2, 64, 0.5) }] });
  const fw = planFootwork({ snapshot: fwSnap, target: fwSnap.contacts[0], phase: 'space', stepEvaluator: ({ to, kind }) => (kind === 'hold' || kind === 'diag_left_back' ? { pos: to } : null) });
  assert.deepEqual([fw.step.side, fw.step.keys, fw.cornered], ['diag_left_back', ['left', 'back'], false]);
  assert.ok(laneObstruction(fwSnap, pos, pt(2.5, 64, 0.5)) && footworkExposure(fwSnap, pos, null).melee >= 1);
  const wSnap = targeting.buildCombatSnapshot({ pos, threats: [{ id: 8, name: 'witch', position: pt(6, 64, 0.5) }] });
  assert.ok(planFootwork({ snapshot: wSnap, target: wSnap.contacts[0], rangedStandoff: true, stepEvaluator: ({ to }) => ({ pos: to }) }).step);
});

test('Projectile-763 ballistics, velocity lead, block/player collision, multishot, ammo, and ProjectileShotTracker', () => {
  const flat = { at: (p) => (p.y < 64 ? { loaded: true, isAir: false, shapes: [[0, 0, 0, 1, 1, 1]], name: 'stone' } : { loaded: true, isAir: true, shapes: [], name: 'air' }) };
  const lead = projectile763.solveBallisticAim({ eyePos: pt(0.5, 65.62, 0.5), targetPos: pt(0.5, 64, -20), targetVelocity: pt(0.2, 0, 0), weaponName: 'bow', chargeTicks: 20, terrain: flat, players: [] });
  assert.deepEqual([lead.canHitTarget, lead.obstructed, lead.blockedByPlayer, lead.yaw < -0.05, lead.pitch > 0.02], [true, false, false, true, true]);
  assert.ok(projectile763.solveBallisticAim({ eyePos: null, targetPos: pt(0) }).obstructed && projectile763.solveBallisticAim({ eyePos: pt(0.5, 65.62, 0.5), targetPos: pt(0.5, 70, 0.5) }).pitch > 1);

  const walled = { at: (p) => (Math.floor(p.y) < 64 || (Math.floor(p.z) === -6 && Math.floor(p.x) === 0 && Math.floor(p.y) <= 67) ? { loaded: true, isAir: false, shapes: [[0, 0, 0, 1, 1, 1]], name: 'stone' } : { loaded: true, isAir: true, shapes: [], name: 'air' }) };
  const wallHit = projectile763.solveBallisticAim({ eyePos: pt(0.5, 65.62, 0.5), targetPos: pt(0.5, 64, -12), weaponName: 'bow', terrain: walled, players: [{ id: 81, type: 'player', name: 'Alex', position: pt(0.5, 64, -9), width: 0.6, height: 1.8 }] });
  const downrange = projectile763.solveBallisticAim({ eyePos: pt(0.5, 65.62, 0.5), targetPos: pt(0.5, 64, -18), weaponName: 'bow', terrain: flat, players: [{ id: 82, type: 'player', name: 'Alex', position: pt(0.5, 64, -12), width: 0.6, height: 1.8 }] });
  const sideP = { id: 83, type: 'player', name: 'Steve', position: pt(2.25, 64, -9.5), width: 0.6, height: 1.8 };
  assert.deepEqual([
    wallHit.obstructed, wallHit.blockedByPlayer, downrange.blockedByPlayer, downrange.blockedPlayerIds,
    projectile763.solveBallisticAim({ eyePos: pt(0.5, 65.62, 0.5), targetPos: pt(0.5, 64, -14), weaponName: 'crossbow', terrain: flat, players: [sideP], multishot: false }).blockedByPlayer,
    projectile763.solveBallisticAim({ eyePos: pt(0.5, 65.62, 0.5), targetPos: pt(0.5, 64, -14), weaponName: 'crossbow', terrain: flat, players: [sideP], multishot: true }).blockedByPlayer,
    projectile763.findPlayerInProjectileArc({ bot: { entity: { id: 1, position: pt(0.5, 64, 0.5), eyeHeight: 1.62, yaw: 0, pitch: 0.05 }, entities: { 83: sideP } }, terrain: flat, multishot: true })?.id,
    projectile763.findPlayerInProjectileArc({ bot: { entity: { id: 1, position: pt(0.5, 64, 0.5) }, entities: {} } }),
  ], [true, false, true, [82], false, true, 83, null]);

  const qcXbow = { name: 'crossbow', enchants: [{ name: 'quick_charge', lvl: 2 }, { name: 'multishot', lvl: 1 }, { name: 'piercing', lvl: 2 }] };
  const loadedXbow = { name: 'crossbow', count: 1, nbt: { type: 'compound', value: { Charged: { type: 'byte', value: 1 }, ChargedProjectiles: { type: 'list', value: { type: 'compound', value: [{ id: { type: 'string', value: 'minecraft:spectral_arrow' } }] } } } } };
  assert.deepEqual([
    projectile763.crossbowLoadTimeMs(qcXbow), projectile763.hasMultishotEnchant(qcXbow), projectile763.hasPiercingEnchant(qcXbow), projectile763.bowSpeedForChargeMs(1000),
    projectile763.isCrossbowLoaded(loadedXbow), projectile763.readCrossbowProjectileName(loadedXbow), projectile763.isCrossbowLoaded({ name: 'crossbow' }),
    projectile763.hasAvailableAmmo({ game: { gameMode: 'creative' } }, null, { weaponName: 'bow' }),
    projectile763.hasAvailableAmmo({ inventory: { slots: [] } }, null, { weaponName: 'crossbow', item: loadedXbow }),
    projectile763.hasAvailableAmmo({ inventory: { slots: Object.assign(Array(46).fill(null), { 45: { name: 'firework_rocket', count: 2 } }) } }, null, { weaponName: 'crossbow', item: { name: 'crossbow' } }),
    projectile763.countAvailableArrows(new Map([[1, { name: 'tipped_arrow', count: 3 }], [2, { name: 'firework_rocket', count: 2 }]]), { includeFireworks: true }),
  ], [750, true, true, 3.0, true, 'spectral_arrow', false, true, true, true, 5]);

  const st = new projectile763.ProjectileShotTracker({ epoch: 1, shooterEntityId: 1, clock: () => 1000 });
  const shot1 = st.recordShot({ epoch: 1, shooterEntityId: 1, targetId: 50, projectileName: 'arrow', firedAt: 1000 });
  assert.deepEqual([
    st.onProjectileSpawned({ epoch: 1, projectileId: 901, projectileName: 'arrow', shooterId: 99, at: 1050 }).foreign,
    st.onProjectileSpawned({ epoch: 1, projectileId: 902, projectileName: 'arrow', shooterId: 1, at: 1060 }).bound, shot1.projectileId,
    st.matchDamageEvent({ epoch: 2, targetId: 50, causeId: 1, directId: 902, damageType: 'arrow', at: 1200 }).reason,
    st.matchDamageEvent({ epoch: 1, targetId: 50, causeId: 1, directId: 902, damageType: 'on_fire', at: 1200 }).reason,
    st.matchDamageEvent({ epoch: 1, targetId: 50, causeId: 1, directId: 901, damageType: 'arrow', at: 1200 }).reason,
    st.matchDamageEvent({ epoch: 1, targetId: 50, causeId: 1, directId: 903, damageType: 'arrow', at: 1200 }).matched,
    st.matchDamageEvent({ epoch: 1, targetId: 50, causeId: 1, directId: 902, damageType: 'arrow', at: 1200 }).matched,
    st.matchDamageEvent({ epoch: 1, targetId: 50, causeId: 1, directId: 902, damageType: 'arrow', at: 1250 }).reason,
    st.activeShots().length,
  ], [true, true, 902, 'epoch_mismatch', 'invalid_damage_type', 'foreign_projectile', false, true, 'projectile_already_credited', 1]);
  st.setEpoch(2); assert.equal(st.activeShots().length, 0);
});

test('CombatEvidenceTracker kill credit, ID reuse, discardAttempt, and cross-call ranged evidence', () => {
  let now = 1000;
  const tr = new CombatEvidenceTracker({ epoch: 1, attackerEntityId: 1, defaultWindowMs: 1000, killCreditWindowMs: 4000, clock: () => now });
  assert.throws(() => tr.bindTarget({}), { code: E.BAD_ARGUMENT });
  assert.throws(() => tr.recordAttempt({ epoch: 1, entityId: 1, windowMs: 0 }), { code: E.BAD_ARGUMENT });
  const zA = { id: 101, uuid: 'z-a', name: 'zombie', type: 'hostile' };
  const unsent = tr.recordAttempt({ epoch: 1, entityId: zA.id, entityUuid: zA.uuid, entity: zA, startedAt: 1000, windowMs: 1000, weaponName: 'iron_sword' });
  assert.equal(tr.discardAttempt(unsent), true);
  const att = tr.recordAttempt({ epoch: 1, entityId: zA.id, entityUuid: zA.uuid, entity: zA, startedAt: 1000, windowMs: 1000, weaponName: 'iron_sword' });
  assert.deepEqual([
    tr.onDamageEvent({ epoch: 1, targetId: 102, causeId: 1, directId: 1, damageType: 'player_attack' }).credited,
    tr.onDamageEvent({ epoch: 1, targetId: 101, causeId: null, directId: null }).reason,
    tr.onDamageEvent({ epoch: 1, targetId: 101, causeId: 1, directId: 1, damageType: 'on_fire' }).reason,
    tr.onDamageEvent({ epoch: 1, targetId: 101, causeId: 99, directId: 99, damageType: 'player_attack' }).reason,
  ], [false, 'sourceless', 'invalid_damage_type', 'third_party']);
  now = 1200;
  assert.deepEqual([tr.onDamageEvent({ epoch: 1, targetId: 101, causeId: 1, directId: 1, damageType: 'player_attack' }).credited, tr.discardAttempt(att), tr.onDamageEvent({ epoch: 1, targetId: 101, causeId: 1, directId: 1, damageType: 'player_attack' }).credited, tr.onEntityStatus({ epoch: 1, entityId: 101, status: 2 }).matched], [true, false, false, false]);
  now = 1500;
  assert.deepEqual(tr.onEntityStatus({ epoch: 1, entityId: 101, status: 3 }), { matched: true, killed: true, killCredit: 'self' });
  tr.onEntityRemoved({ epoch: 1, entityId: 101, reason: 'entity_destroy' });
  assert.deepEqual([tr.killCreditFor([att]), tr.isTargetClosed(1, 101, 'z-a')], ['self', true]);
  assert.deepEqual(tr.summary(), { attempts: 1, hits: 1, confirmedHits: 1, targetState: 'dead', killed: true, killCredit: 'self', loot: {}, effects: 'confirmed' });

  const tr2 = new CombatEvidenceTracker({ epoch: 1, attackerEntityId: 1, clock: () => now });
  tr2.recordAttempt({ epoch: 1, entityId: 200, entityUuid: 'm-1', entity: { id: 200, uuid: 'm-1', name: 'skeleton' }, startedAt: 2000, windowMs: 1000 });
  now = 2100; tr2.onDamageEvent({ epoch: 1, targetId: 200, causeId: 1, directId: 1, damageType: 'player_attack' });
  tr2.onDamageEvent({ epoch: 1, targetId: 200, causeId: 77, directId: 77, damageType: 'player_attack', fatal: true });
  assert.deepEqual([tr2.onEntityStatus({ epoch: 1, entityId: 200, status: 3 }).killCredit, tr2.summary().effects], ['unknown', 'partial']);

  const tr3 = new CombatEvidenceTracker({ epoch: 1, attackerEntityId: 1, clock: () => now });
  tr3.recordAttempt({ epoch: 1, entityId: 300, entityUuid: 'old-u', entity: { id: 300, uuid: 'old-u', name: 'zombie' }, startedAt: 3000, windowMs: 1000 });
  tr3.onEntityRemoved({ epoch: 1, entityId: 300, entityUuid: 'old-u', reason: 'entityGone' });
  assert.deepEqual([tr3.summary().targetState, tr3.summary().killed, tr3.summary().effects], ['lost', false, 'unknown']);
  assert.throws(() => tr3.recordAttempt({ epoch: 1, entityId: 300, entityUuid: 'old-u', entity: { id: 300, uuid: 'old-u', name: 'zombie' }, startedAt: 3100 }), { code: E.POLICY_DENIED });
  tr3.onEntitySpawned({ epoch: 1, entityId: 300, entityUuid: 'new-u' });
  assert.equal(tr3.onDamageEvent({ epoch: 1, targetId: 300, targetUuid: 'new-u', causeId: 1, directId: 1 }).credited, false);
  tr3.pruneAttempts(20000); tr3.setEpoch(2);

  const trR = new CombatEvidenceTracker({ epoch: 1, attackerEntityId: 1, clock: () => 5000 });
  trR.recordShot({ epoch: 1, targetId: 88, projectileName: 'arrow', firedAt: 5000, windowMs: 6000 });
  trR.markForeignProjectile({ epoch: 1, projectileId: 701, shooterId: 99, at: 5010 });
  trR.onProjectileSpawned({ epoch: 1, projectileId: 702, projectileName: 'arrow', shooterId: 1, at: 5050 });
  assert.deepEqual([trR.onDamageEvent({ epoch: 1, targetId: 88, causeId: 99, directId: 701, damageType: 'arrow', at: 5200 }).credited, trR.onDamageEvent({ epoch: 1, targetId: 88, causeId: 1, directId: 702, damageType: 'arrow', at: 5400 }).credited, trR.onEntityStatus({ epoch: 1, entityId: 88, status: 3, at: 5450 }).killCredit], [false, true, 'self']);
});

test('CombatEncounter melee kiting, creeper resets, prep/guards, abort cleanup, area budget, and leash recheck', async (t) => {
  assert.throws(() => new CombatEncounter({}), { code: E.BAD_ARGUMENT });
  assert.deepEqual([
    selectCombatMode({ mode: 'melee' }).mode, selectCombatMode({ mode: 'ranged', hasRangedWeapon: false }).reason,
    selectCombatMode({ mode: 'ranged', hasRangedWeapon: true, hasAmmo: false }).reason,
    selectCombatMode({ mode: 'auto', hasRangedWeapon: true, hasAmmo: true, target: { name: 'witch' }, dist: 5 }).reason,
    selectCombatMode({ mode: 'auto', hasRangedWeapon: true, hasAmmo: true, hasLos: true, target: { name: 'creeper' }, dist: 4 }).reason,
    selectCombatMode({ mode: 'auto', hasRangedWeapon: false }).reason,
    findBestRangedWeapon([{ name: 'bow', slot: 36, count: 1 }, { name: 'crossbow', slot: 37, count: 1, charged: true }], { bot: { inventory: { slots: [{ name: 'arrow', count: 2 }] } } })?.name,
  ], ['melee', 'missing_ranged_weapon', 'missing_ammo', 'witch_standoff', 'auto_ranged', 'auto_melee', 'crossbow']);

  const { bot, driver, wire, ctx, stack, emitDmg } = await connectedCombat(t, 'wooden_pickaxe');
  await assert.rejects(runEnc(driver, ctx, { target: 'player' }, mockCombatTicks(bot)), { code: E.POLICY_DENIED });
  assert.equal((await runEnc(driver, ctx, { entityId: 10, leash: { pos: pt(50, 64, 50), radius: 2 } }, mockCombatTicks(bot))).reason, 'leash_exceeded');

  const swingTimes = [], equipTimes = [], sprintAtSwing = [];
  let activeSprint = false, deactivated = 0, closedWithKeys = false;
  bot.setControlState = (k, v) => { if (k === 'sprint') activeSprint = Boolean(v); };
  bot.clearControlStates = () => { activeSprint = false; };
  bot.activateItem = (off) => { if (off) { bot.usingHeldItem = true; bot._client.write('use_item', { hand: 1 }); } };
  bot.deactivateItem = () => { deactivated++; bot.usingHeldItem = false; };
  bot.equip = (item) => { equipTimes.push(timing.clock()); bot.setQuickBarSlot(item.slot - 36); };
  bot.inventory.slots[37] = { name: 'diamond_sword', count: 1, slot: 37, type: driver.data.itemsByName.diamond_sword.id };
  bot.inventory.slots[45] = { name: 'shield', count: 1, slot: 45, type: driver.data.itemsByName.shield.id };
  const inv = Array(46).fill({ present: false });
  inv[36] = stack('wooden_pickaxe', 1); inv[37] = stack('diamond_sword', 1); inv[45] = stack('shield', 1);
  bot._client.emit('window_items', { windowId: 0, items: inv });
  await driver.v5Use({ via: 'held', hand: 'off', gesture: 'hold', aim: { point: pt(2.5, 65, 0.5) } }, ctx);
  assert.equal(driver.session.shieldRaised, true); delete bot.entities[10];
  const creeper = bot.entities[20] = { id: 20, type: 'mob', name: 'creeper', position: v3(2.4, 64, 0.5), width: 0.6, height: 1.7, isValid: true };
  const timing = mockCombatTicks(bot, (_now, keys) => { if (keys.forward && swingTimes.length) closedWithKeys = true; });
  driver.runNavigation = async () => assert.fail('must use local combat steps');
  bot.attack = () => { swingTimes.push(timing.clock()); sprintAtSwing.push(activeSprint); emitDmg(20, 'player_attack', swingTimes.length >= 2); if (swingTimes.length === 1) creeper.position = bot.entity.position.offset(4.0, 0, 0); };
  const res = await runEnc(driver, ctx, { entityId: 20, maxHits: 2, timeoutMs: 4000, enableCombatEat: false }, timing);
  assert.deepEqual([res.status, res.hits, res.confirmedHits, res.killed, res.combatWeaponSwaps, driver.session.shieldRaised, bot.quickBarSlot], ['ok', 2, 2, true, 1, false, 0]);
  assert.ok(deactivated >= 1 && closedWithKeys && sprintAtSwing.every(Boolean) && swingTimes[0] - equipTimes[0] >= 620 && swingTimes[1] - swingTimes[0] >= 620);

  driver.executePrepSteps = async () => ({ ok: false, status: 'blocked', reason: 'prep_fail', effects: FX.CONFIRMED, dispatch: 'notSent', prepFailedStep: 0, mutated: false });
  assert.equal((await runEnc(driver, ctx, { entityId: 20, prep: [{ op: 'equip', item: 'diamond_sword' }] }, timing)).reason, 'prep_fail');
  driver.executePrepSteps = undefined;
  bot.entities[21] = { id: 21, type: 'mob', name: 'creeper', position: bot.entity.position.offset(2.2, 0, 0), width: 0.6, height: 1.7, isValid: true, fusing: true, metadata: { 16: 1 } };
  let swings = 0; bot.attack = () => { swings++; };
  assert.deepEqual([(await runEnc(driver, ctx, { entityId: 21, maxHits: 1, timeoutMs: 200 }, timing)).status, swings], ['blocked', 0]);
  delete bot.entities[21];
  const ac = new AbortController(); driver._hostArbiter = { revoking: false, lease: { epoch: 1, signal: ac.signal } };
  bot.entities[22] = { id: 22, type: 'mob', name: 'zombie', position: bot.entity.position.offset(2, 0, 0), width: 0.6, height: 1.8, isValid: true };
  bot.attack = () => { driver._hostArbiter.revoking = true; ac.abort(new Error('preempted')); throw new Error('wire_err'); };
  const slotsBefore = wire.filter((w) => w.type === 'held_item_slot').length;
  await assert.rejects(runEnc(driver, { epoch: 1, signal: ac.signal, guard: () => ac.signal.throwIfAborted() }, { entityId: 22, maxHits: 1, enableCombatEat: false }, timing), (e) => e?.details?.combatWeaponSwaps === 1);
  assert.equal(wire.filter((w) => w.type === 'held_item_slot').length - slotsBefore, 1);
  driver._hostArbiter = null;

  const c2 = await connectedCombat(t, 'diamond_sword'), t2 = mockCombatTicks(c2.bot), hits = [];
  for (const [slot, name] of [[5, 'iron_helmet'], [6, 'iron_chestplate'], [7, 'iron_leggings'], [8, 'iron_boots']]) c2.bot._client.emit('set_slot', { windowId: 0, slot, item: c2.stack(name, 1) });
  Object.assign(c2.target, { name: 'cow', type: 'animal' });
  c2.bot.attack = () => assert.fail('autonomous defense ignores passive cow');
  assert.equal((await runEnc(c2.driver, c2.ctx, { maxHits: 1 }, t2)).reason, 'no_target');
  c2.bot.attack = (e) => { hits.push(e.id); c2.emitDmg(e.id, 'player_attack', true); delete c2.bot.entities[e.id]; };
  assert.equal((await runEnc(c2.driver, c2.ctx, { entityId: c2.target.id, maxHits: 1 }, t2)).confirmedHits, 1);
  for (const [id, dx, dz] of [[51, 2, 0], [52, 0, 2], [53, -1.8, 0.3]]) c2.bot.entities[id] = { ...hostileAt(dx), id, uuid: `m-${id}`, position: c2.bot.entity.position.offset(dx, 0, dz) };
  hits.length = 0; assert.deepEqual([(await runEnc(c2.driver, c2.ctx, { entityId: 51, maxHits: 3 }, t2)).confirmedHits, hits], [1, [51]]);
  hits.length = 0; assert.equal((await runEnc(c2.driver, c2.ctx, { maxHits: 2 }, t2)).confirmedHits, 2);
  assert.equal(new Set(hits).size, 2);
  c2.bot.entities[55] = { ...hostileAt(1.8), id: 55, position: c2.bot.entity.position.offset(1.8, 0, 0) };
  c2.bot.attack = () => false;
  assert.equal((await runEnc(c2.driver, c2.ctx, { entityId: 55, maxHits: 1 }, t2)).reason, 'send_declined');

  // Part2 #6: melee leash recheck awaits tick instead of tight packet storm
  let now = 1000, lookCalls = 0, tickCalls = 0;
  const acL = new AbortController(), zL = { id: 42, uuid: 'z-42', name: 'zombie', type: 'mob', position: v3(2.0, 64, 0.5), velocity: v3(0, 0, 0), width: 0.6, height: 1.95, isValid: true };
  const bL = { entity: { id: 1, position: v3(0.5, 64, 0.5), velocity: v3(0, 0, 0), yaw: 0, pitch: 0, onGround: true, isInWater: false, eyeHeight: 1.62, width: 0.6, height: 1.8, attributes: {} }, entities: { 42: zL }, health: 20, food: 20, quickBarSlot: 0, heldItem: { name: 'iron_sword', count: 1, slot: 36 }, inventory: { slots: Object.assign(Array(46).fill(null), { 36: { name: 'iron_sword', count: 1, slot: 36 } }) }, controlState: {}, setControlState: () => {}, attack: () => true, deactivateItem: () => {}, _client: { on: () => {}, off: () => {}, write: () => true } };
  const dL = { epoch: 1, stopGeneration: 0, stopLatch: { halted: false }, session: { bot: bL, ended: false, shieldRaised: false, entitySpawnKeys: new Map(), lastSwingAt: 0, lastEquipAt: 0 }, ledger: { seq: 1, item: (s) => bL.inventory.slots[s] ?? null }, data: { entitiesByName: { zombie: { category: 'Hostile mobs' } }, foodsByName: {} }, worldQuery: { sectionRev: 1, localSectionRev: () => 1 }, terrain: () => ({ at: () => ({ isWater: false, solid: false, walkable: true }) }), geometry: () => ({ entityDistance: () => ({ distance: 1.5, visible: true }) }), workPose: () => ({ eye: pt(0.5, 65.62, 0.5), pos: pt(0.5, 64, 0.5) }), authoritativeItems: () => [{ name: 'iron_sword', count: 1, slot: 36 }], recentAttackers: () => new Set(), aimOnWire: async () => { lookCalls++; zL.position = v3(2.8, 64, 0.5); if (lookCalls >= 5) acL.abort(); } };
  await new CombatEncounter({ driver: dL, op: { bot: bL, epoch: 1, signal: acL.signal, guard: () => { if (acL.signal.aborted) throw new Error('aborted'); } }, opts: { target: 'zombie', mode: 'melee', timeoutMs: 300, leash: { pos: pt(0.5, 64, 0.5), radius: 2.2 } }, clock: () => now, waitTick: async () => { tickCalls++; now += 50; if (tickCalls >= 3) acL.abort(); } }).run().catch(() => {});
  assert.ok(lookCalls >= 1 && tickCalls >= 1 && lookCalls <= tickCalls + 1 && typeof runCombatEncounter === 'function');
});

test('CombatEncounter shielded approach, warm-shield/late-receipt lease handoff, ranged ammo debits, and player safety', async (t) => {
  const { bot, driver, ctx, stack, emitDmg } = await connectedCombat(t, 'iron_sword');
  bot.inventory.slots[45] = { name: 'shield', count: 1, slot: 45, type: driver.data.itemsByName.shield.id };
  bot._client.emit('set_slot', { windowId: 0, slot: 45, item: stack('shield', 1) });
  bot.activateItem = (off) => { if (off) bot.usingHeldItem = true; }; bot.deactivateItem = () => { bot.usingHeldItem = false; };
  delete bot.entities[10];
  const skel = bot.entities[42] = { id: 42, type: 'mob', name: 'skeleton', position: v3(7, 64, 0.5), width: 0.6, height: 1.99, isValid: true, metadata: { 8: 1 } };
  let shieldApproach = false, droppedAtSwing = false, ticks = 0;
  const timing = mockCombatTicks(bot, (_now, keys) => { if (keys.forward && driver.session.shieldRaised) shieldApproach = true; if (++ticks === 15) skel.metadata[8] = 0; });
  bot.attack = () => { droppedAtSwing = !driver.session.shieldRaised; emitDmg(42, 'player_attack', true); };
  assert.equal((await runEnc(driver, ctx, { entityId: 42, maxHits: 1, timeoutMs: 4000, enableCombatEat: false }, timing)).killed, true);
  assert.deepEqual([shieldApproach, droppedAtSwing, driver.session.shieldRaised, SHIELD_WARMUP_MS, isShieldBlocking({ shieldRaised: true, shieldRaisedAt: 1000, shieldWarmupMs: 250 }, 1100), isShieldBlocking({ shieldRaised: true, shieldRaisedAt: 1000, shieldWarmupMs: 250 }, 1250)], [true, true, false, 250, false, true]);

  bot.entities[43] = { id: 43, type: 'mob', name: 'creeper', position: bot.entity.position.offset(2.4, 0, 0), width: 0.6, height: 1.7, isValid: true, metadata: { 16: 1, 17: true } };
  let raises = 0, releases = 0; bot.activateItem = () => { raises++; }; bot.deactivateItem = () => { releases++; };
  const runRef = () => driver.operation(ctx, (op) => new CombatEncounter({ driver, op: { ...op, isReflex: true }, ...timing, opts: { entityId: 43, timeoutMs: 300, stepEvaluator: ({ from, to }) => (from === to ? { pos: to } : null) } }).run());
  await runRef(); const ep = driver.session._combatEpisodeStore, started = ep.shieldRaisedAt;
  assert.equal(driver.session.shieldRaised, true);
  await runRef(); assert.deepEqual([ep.shieldRaisedAt, raises, releases], [started, 1, 0]);

  const cLate = await connectedCombat(t, 'diamond_sword'), tLate = mockCombatTicks(cLate.bot);
  cLate.bot.attack = () => {};
  const f1 = await runEnc(cLate.driver, cLate.ctx, { entityId: cLate.target.id, maxHits: 1, timeoutMs: 50 }, tLate);
  const ev = combatEpisodeEvidence(cLate.driver.session._combatEpisodeStore, { driver: cLate.driver, session: cLate.driver.session, bot: cLate.bot, epoch: cLate.driver.epoch, generation: cLate.driver.stopGeneration, clock: tLate.clock }).forTarget(cLate.target);
  cLate.emitDmg(cLate.target.id);
  cLate.bot.attack = () => cLate.emitDmg(cLate.target.id);
  assert.deepEqual([f1.hits, f1.confirmedHits, ev.summary().confirmedHits, (await runEnc(cLate.driver, cLate.ctx, { entityId: cLate.target.id, maxHits: 1, timeoutMs: 2500 }, tLate)).confirmedHits, ev.summary().confirmedHits], [1, 0, 1, 1, 2]);

  // Loaded crossbow debit + dead-target guard + bow debit (confirmed/declined) + empty crossbow load debit
  const cXb = await connectedCombat(t, 'crossbow');
  cXb.bot.inventory.slots[36] = { name: 'crossbow', count: 1, slot: 36, type: cXb.driver.data.itemsByName.crossbow.id, nbt: CHARGED_XBOW_NBT };
  cXb.bot._client.emit('set_slot', { windowId: 0, slot: 36, item: { present: true, itemId: cXb.driver.data.itemsByName.crossbow.id, itemCount: 1, nbtData: CHARGED_XBOW_NBT } });
  delete cXb.bot.entities[10]; cXb.bot.entities[44] = { id: 44, type: 'mob', name: 'skeleton', position: v3(0.5, 64, -12), width: 0.6, height: 1.99, isValid: true };
  const mutXb = createMutationRecord();
  cXb.bot.activateItem = (off) => { cXb.bot._client.write('use_item', { hand: off ? 1 : 0 }); cXb.bot._client.emit('set_slot', { windowId: 0, slot: 36, item: cXb.stack('crossbow', 1) }); cXb.emitDmg(44, 'arrow', true, 9901); };
  const rXb = await runEnc(cXb.driver, { ...cXb.ctx, mutationRecord: mutXb }, { entityId: 44, radius: 20, maxHits: 1, timeoutMs: 2500, mode: 'ranged', enableCombatEat: false }, mockCombatTicks(cXb.bot));
  assert.deepEqual([rXb.status, rXb.shotsFired, rXb.confirmedHits, rXb.killed, mutXb.summary().confirmedCount], ['ok', 1, 1, true, 1]);

  let deadFires = 0; const deadSk = { id: 99, uuid: 'sk-99', name: 'skeleton', position: v3(6, 64, 0.5), velocity: v3(0, 0, 0), isValid: false };
  const deadBot = { entity: { id: 1, position: v3(0.5, 64, 0.5), onGround: true, eyeHeight: 1.62 }, entities: { 99: deadSk }, _client: { write: (ty) => { if (ty === 'use_item') deadFires++; return true; } }, activateItem: () => { deadFires++; } };
  const deadShot = await new CombatEncounter({ driver: { terrain: () => null }, op: { bot: deadBot, epoch: 1, signal: new AbortController().signal, guard: () => {} }, opts: {} })._executeRangedCycle({ bot: deadBot, driver: { terrain: () => null }, guard: () => {}, deadline: Date.now() + 2000, epoch: 1, live: deadSk, weaponItem: { name: 'crossbow', nbt: CHARGED_XBOW_NBT }, tracker: { recordAttempt: () => ({}), discardAttempt: () => {} }, tick: async () => {}, recordInput: () => {}, rangedDebits: null, shouldYield: () => false });
  assert.deepEqual([deadShot.fired, deadFires], [false, 0]);

  for (const outcome of ['confirmed', 'declined']) {
    const cb = await connectedCombat(t, 'bow'), mr = createMutationRecord(); let rel = false;
    Object.assign(cb.target, { name: 'skeleton', pos: pt(0.5, 64, -9), position: pt(0.5, 64, -9) });
    cb.bot.inventory.slots[11] = { name: 'spectral_arrow', count: 4, slot: 11 };
    cb.bot.activateItem = () => assert.equal(mr.isDry(), true); cb.bot.deactivateItem = () => { if (outcome === 'declined') return false; rel = true; };
    const tb = mockCombatTicks(cb.bot, () => { if (rel && outcome === 'confirmed') { rel = false; cb.bot._client.emit('set_slot', { windowId: 0, slot: 11, item: cb.stack('spectral_arrow', 3) }); } });
    const rb = await runEnc(cb.driver, { ...cb.ctx, mutationRecord: mr }, { entityId: cb.target.id, mode: 'ranged', maxHits: 1 }, tb);
    assert.deepEqual([rb.shotsFired, mr.summary().confirmedCount, mr.summary().rejectedCount], [outcome === 'declined' ? 0 : 1, Number(outcome === 'confirmed'), Number(outcome === 'declined')]);
  }
  const cEx = await connectedCombat(t, 'crossbow'), mrEx = createMutationRecord(); let uses = 0;
  Object.assign(cEx.target, { name: 'skeleton', pos: pt(0.5, 64, -9), position: pt(0.5, 64, -9) });
  cEx.bot.inventory.slots[11] = { name: 'spectral_arrow', count: 4, slot: 11 };
  cEx.bot.activateItem = () => (++uses === 2 ? false : undefined);
  cEx.bot.deactivateItem = () => cEx.bot._client.emit('set_slot', { windowId: 0, slot: 11, item: cEx.stack('spectral_arrow', 3) });
  const rEx = await runEnc(cEx.driver, { ...cEx.ctx, mutationRecord: mrEx }, { entityId: cEx.target.id, mode: 'ranged', maxHits: 1 }, mockCombatTicks(cEx.bot));
  assert.deepEqual([rEx.shotsFired, rEx.reason, mrEx.summary().confirmedCount], [0, 'send_declined', 1]);
  const cPm = await connectedCombat(t, 'diamond_sword'), pM = cPm.bot.entities[52] = { id: 52, type: 'player', username: 'Alex', position: pt(5, 64, 5), width: 0.6, height: 1.8 };
  const origAim = cPm.driver.aimOnWire.bind(cPm.driver); cPm.driver.aimOnWire = async (...a) => { await origAim(...a); pM.position = cPm.target.position.offset(0, 0, 0.35); };
  cPm.bot.attack = () => assert.fail('must not swing into player');
  assert.match((await runEnc(cPm.driver, cPm.ctx, { entityId: cPm.target.id, maxHits: 1 }, mockCombatTicks(cPm.bot))).reason, /player.*sweep/i);
  const cPb = await connectedCombat(t, 'bow'), mrB = createMutationRecord();
  cPb.bot.inventory.slots[11] = { name: 'spectral_arrow', count: 4, slot: 11 }; Object.assign(cPb.target, { name: 'skeleton', position: pt(0.5, 64, -9) });
  const pB = cPb.bot.entities[52] = { id: 52, type: 'player', username: 'Alex', position: pt(3.5, 64, -4), width: 0.6, height: 1.8 };
  let bDraws = 0, bRel = 0, bTicks = 0; cPb.bot.activateItem = () => { bDraws++; }; cPb.bot.deactivateItem = () => { bRel++; };
  const bErr = await runEnc(cPb.driver, { ...cPb.ctx, mutationRecord: mrB }, { entityId: 10, mode: 'ranged', maxHits: 1 }, mockCombatTicks(cPb.bot, () => { if (++bTicks === 5) pB.position = pt(0.5, 64, 0.2); })).catch((e) => e);
  assert.deepEqual([mrB.isDry(), bDraws, bRel, cPb.wire.some((w) => w.type === 'held_item_slot')], [true, 1, 0, true]);
  assert.match(bErr?.message ?? '', /Player in bow line/);
  const dBow = createMineflayerDriver({}), pkts = [];
  dBow.session = { bot: { quickBarSlot: 0, inventory: { slots: Object.assign(Array(46).fill(null), { 36: { name: 'bow', count: 1, slot: 36 } }) }, heldItem: { name: 'bow', count: 1, slot: 36 }, usingHeldItem: true, setQuickBarSlot(i) { pkts.push(['slot', i]); this.quickBarSlot = i; }, deactivateItem() { pkts.push(['release']); } }, writeGeneration: 0, combat: { bowSlot: 0 } };
  dBow._activeHold = { isBow: true, quickBarSlot: 0 }; assert.deepEqual([await dBow.stopControls(), pkts], [true, [['slot', 1]]]);
  const dEp = createMineflayerDriver({});
  Object.assign(dEp, { epoch: 1, data: { entitiesByName: {}, foodsByName: {} }, ledger: { seq: 1, armorSeq: 0, windowGeneration: 0, item: () => null }, authoritativeItems: () => [], terrain: () => ({ cached: () => ({ at: () => ({ isWater: false }) }) }), activeLeash: () => null });
  const epBot = { entity: { position: v3(0.5, 64, 0.5), velocity: v3(0, 0, 0), yaw: 0, onGround: true, isInWater: false }, entities: {}, quickBarSlot: 0, inventory: { slots: Array(46).fill(null) } }, epSess = { bot: epBot, shieldRaised: false, _combatEpisodeStore: null };
  dEp._planDefense(epSess, epBot, 1000, [], new Set(), { threats: [], projectiles: [], damageWindow: { totalLoss: 0 } });
  assert.equal(unreachableForEpisode(epSess._combatEpisodeStore), dEp.autonomy.unreachableCache);
});
