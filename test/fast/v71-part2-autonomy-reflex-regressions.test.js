import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Vec3 } from 'vec3';

import { CONNECTION_STATES as C, EFFECT_CERTAINTY as FX, ERROR_CODES as E } from '../../dist/contracts/index.js';
import { ActionArbiter, REVOKE_REASONS } from '../../dist/daemon/action-arbiter.js';
import { DaemonCore } from '../../dist/daemon/daemon-core.js';
import { BodyPort } from '../../dist/body/body-port-base.js';
import { AutonomyStack, AUTONOMY_TIERS } from '../../dist/body/autonomy-stack.js';
import { isForegroundEatProtected } from '../../dist/body/autonomy/maintenance-policy.js';
import { MineflayerFallWater } from '../../dist/body/reflex/mineflayer-fall-water.js';
import { createMineflayerDriver } from '../../dist/body/mineflayer-driver.js';
import { CombatEncounter } from '../../dist/body/combat/encounter.js';
import { unreachableForEpisode } from '../../dist/body/combat/defense-adapter.js';
import { executeHeldUse } from '../../dist/body/v5/use/held-use.js';
import { OwnerRegistry } from '../../dist/policy/owner-registry.js';

const makeDriver = () => createMineflayerDriver({ name: 'test', host: '127.0.0.1', port: 25565, username: 'Bot' });

function makeFakeBody(overrides = {}) {
  const body = new BodyPort();
  body.epoch = 1;
  body.stopGeneration = 0;
  body.snapshot = () => ({
    pos: { x: 0.5, y: 64, z: 0.5 },
    dimension: 'overworld',
    health: 20,
    food: 20,
    inventory: {},
    equipment: { hand: null },
  });
  body.stopControls = async () => true;
  body.releaseControlKeys = () => true;
  body.execute = async () => ({ status: 'ok', effects: FX.CONFIRMED });
  body.connect = async () => {};
  body.waitForSpawn = async () => {};
  body.disconnect = async () => {};
  Object.assign(body, overrides);
  return body;
}

test('Part2 #1 | high-priority _queuedReflex during transition preempts own lease and never deadlocks pausedLease', async () => {
  const executed = [];
  const resampleGate = Promise.withResolvers();
  let tier20Arrived = false;

  const body = makeFakeBody({
    async resampleReflex(intent) {
      if (intent.ruleId === 'threat_first') {
        await resampleGate.promise;
      }
      return intent;
    },
    async execute(id, args, ctx) {
      executed.push({ id, args, hazard: ctx.reflexHazard ?? null });
      return { status: 'ok', effects: FX.CONFIRMED, vitalOutcome: 'escaped' };
    },
  });

  const core = new DaemonCore({
    body,
    owners: new OwnerRegistry({ owners: ['Alex'] }),
    runner: { run: async () => ({ ok: true }) },
  });
  core.state = C.READY;
  core.epoch = 1;
  core.body = body;
  core.arbiter.body = body;

  // Simulate an active foreground cognitive task lease that gets suspended by tier 20 reflex.
  const fgLease = core.arbiter.acquire('fg-1', 1, AUTONOMY_TIERS.COGNITIVE_TASK, { action: 'script' });
  core.active = { id: 'fg-1', lease: fgLease, stopping: false, cancel: () => {} };

  const tier20Payload = {
    kind: 'autonomy_proposal',
    epoch: 1,
    stopGeneration: 0,
    sampleAt: 1000,
    tier: AUTONOMY_TIERS.THREAT_RESPONSE,
    id: 'mc.move',
    ruleId: 'threat_first',
    args: { awayFrom: { x: 3, y: 64, z: 0 }, distance: 6, route: 'safe' },
  };
  const tier10Payload = {
    kind: 'autonomy_proposal',
    epoch: 1,
    stopGeneration: 0,
    sampleAt: 1010,
    tier: AUTONOMY_TIERS.VITAL_ESCAPE,
    id: 'mc.move',
    hazard: 'lava',
    safeOnly: true,
    args: { route: 'safe', maxBreak: 0, maxPlace: 0, timeoutMs: 2000 },
  };

  // Start tier 20 reflex: it suspends fgLease, then blocks on resampleReflex.
  const p20 = core.runReflex(tier20Payload);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(core.arbiter.pausedLease, fgLease, 'foreground lease should be suspended during tier 20 transition');

  // Now simulate a higher-priority reflex arriving late (after consumeQueuedHigherOrFresher would run)
  // by intercepting arbiter.acquire once to enqueue tier 10 right as own is acquired.
  const origAcquire = core.arbiter.acquire.bind(core.arbiter);
  core.arbiter.acquire = (...args) => {
    const acquired = origAcquire(...args);
    if (!tier20Arrived && args[2] === AUTONOMY_TIERS.THREAT_RESPONSE) {
      tier20Arrived = true;
      // Inject a higher-priority queued reflex right before first finally runs!
      core._queuedReflex = {
        intent: core._parseReflexProposal(tier10Payload),
        payload: tier10Payload,
      };
    }
    return acquired;
  };

  resampleGate.resolve();
  await p20;
  // Wait for any chained reflex run to complete.
  await new Promise((r) => setTimeout(r, 40));

  assert.equal(core._queuedReflex, null, 'higher-priority queued reflex must not be left abandoned');
  assert.ok(
    executed.some((e) => e.hazard === 'lava'),
    `expected queued VITAL_ESCAPE (lava) to execute, got: ${JSON.stringify(executed)}`
  );
  // Because VITAL_ESCAPE ran, pausedLease should either have been cancelled or resumed (never stuck paused).
  assert.equal(core.arbiter.pausedLease, null, 'pausedLease must not remain deadlocked');

  // Part 1b: nonPreemptible reflex finishing with a queued reflex resumes pausedLease cleanly after draining queue.
  const fg2 = core.arbiter.acquire('fg-2', 1, AUTONOMY_TIERS.COGNITIVE_TASK, { action: 'script' });
  core.active = { id: 'fg-2', lease: fg2, stopping: false, cancel: () => {} };
  const nonPreemptiblePayload = {
    kind: 'autonomy_proposal',
    epoch: 1,
    stopGeneration: 0,
    sampleAt: 2000,
    tier: AUTONOMY_TIERS.BODY_MAINTENANCE,
    nonPreemptible: true,
    urgent: true,
    id: 'mc.use',
    ruleId: 'reflex_eat',
    args: { via: 'held', gesture: 'hold', held: 'bread', holdMs: 500 },
  };
  const queuedTier30Payload = {
    kind: 'autonomy_proposal',
    epoch: 1,
    stopGeneration: 0,
    sampleAt: 2010,
    tier: AUTONOMY_TIERS.COMBAT_DEFENSE,
    id: 'mc.attack',
    args: { target: 'zombie' },
  };
  let injectedSecond = false;
  core.arbiter.acquire = (...args) => {
    const acquired = origAcquire(...args);
    if (!injectedSecond && args[2] === AUTONOMY_TIERS.BODY_MAINTENANCE) {
      injectedSecond = true;
      core._queuedReflex = {
        intent: core._parseReflexProposal(queuedTier30Payload),
        payload: queuedTier30Payload,
      };
    }
    return acquired;
  };
  await core.runReflex(nonPreemptiblePayload);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(core._queuedReflex, null, 'remaining queued reflex must be dequeued in final finally');
  assert.equal(core.arbiter.pausedLease, null, 'pausedLease must resume after queued reflex finishes');
  assert.equal(core.arbiter.lease, fg2, 'foreground lease must regain body ownership');
});

test('Part2 #2 | MineflayerFallWater requires water_bucket before preempting and releases pausedLease cleanly', async () => {
  const preempts = [];
  const makeFallDriver = (slots) => ({
    epoch: 1,
    halted: false,
    autonomy: { fallWaterReflex: true },
    ledger: {
      slots: new Map(slots.map((s) => [s.slot, s])),
      item(slot) { return this.slots.get(slot) ?? null; },
    },
    session: {
      ultrawarm: false,
      bot: {
        quickBarSlot: 0,
        heldItem: slots.find((s) => s.slot === 36) ?? null,
        inventory: {
          slots: Object.assign(new Array(46).fill(null), Object.fromEntries(slots.map((s) => [s.slot, s]))),
        },
        entity: {
          position: { x: 0, y: 80, z: 0 },
          velocity: { x: 0, y: -0.1, z: 0 },
          isInWater: false,
          isInLava: false,
          onGround: false,
        },
        look: async () => {},
        activateItem: () => {},
        deactivateItem: () => {},
      },
    },
    navigationPort: { requestFallWaterPreempt: (info) => preempts.push(info) },
  });

  // Case 2a: NO water_bucket in inventory -> must NOT preempt foreground!
  const noBucketDriver = makeFallDriver([{ slot: 36, name: 'stone', count: 16 }]);
  const fwNoBucket = new MineflayerFallWater(noBucketDriver);
  fwNoBucket.tick(100);
  noBucketDriver.session.bot.entity.position.y = 75;
  noBucketDriver.session.bot.entity.velocity.y = -0.6;
  fwNoBucket.tick(200);
  assert.equal(preempts.length, 0, 'falling without water_bucket must NOT preempt foreground');

  // Case 2b: WITH water_bucket in inventory -> DOES preempt once.
  const withBucketDriver = makeFallDriver([{ slot: 12, name: 'water_bucket', count: 1 }]);
  const fwWithBucket = new MineflayerFallWater(withBucketDriver);
  fwWithBucket.tick(100);
  withBucketDriver.session.bot.entity.position.y = 75;
  withBucketDriver.session.bot.entity.velocity.y = -0.6;
  fwWithBucket.tick(200);
  fwWithBucket.tick(250);
  assert.equal(preempts.length, 1, 'falling with water_bucket must request fall-water preempt once');

  // Case 2c: pausedLease is resumed when fall-water acquires and releases its lease via DaemonCore binding.
  const body = makeFakeBody();
  body.fallWaterReflex = true;
  const core = new DaemonCore({
    body,
    owners: new OwnerRegistry({ owners: ['Alex'] }),
    runner: { run: async () => ({ ok: true }) },
  });
  core.state = C.READY;
  core.epoch = 1;
  body.epoch = 1;
  body.stopGeneration = 0;

  const fgLease = core.arbiter.acquire('fg-fall', 1, AUTONOMY_TIERS.COGNITIVE_TASK, { action: 'script' });
  await core.arbiter.suspend(fgLease, { reason: REVOKE_REASONS.PREEMPTED });
  assert.equal(core.arbiter.pausedLease, fgLease);

  const fwLease = body.tryAcquireFallWaterLease({ epoch: 1, stopGeneration: 0 });
  assert.ok(fwLease, 'fall-water should acquire lease while foreground is paused');
  fwLease.release({ action: 'poured', effects: FX.CONFIRMED });

  assert.equal(core.arbiter.pausedLease, null, 'pausedLease must not stay deadlocked after fall-water releases');
  assert.equal(core.arbiter.lease, fgLease, 'foreground lease must resume after fall-water finishes cleanly');
});

test('Part2 #3 | suspend fast-path refuses open window/prepared, re-verifies post-pending, and stopControls settles pending before final check', async () => {
  // Case 3a: releaseControlKeys must return false when currentWindow is open or prepared is active.
  const d = makeDriver();
  let closedWindows = 0;
  let releasedPrepared = 0;
  const fakeWindow = { id: 2, type: 'minecraft:generic_9x3', selectedItem: null };
  const fakeBot = {
    currentWindow: fakeWindow,
    targetDigBlock: null,
    usingHeldItem: false,
    jumpQueued: false,
    inventory: { selectedItem: null },
    setControlState: () => {},
    clearControlStates: () => {},
    deactivateItem: () => {},
    stopDigging: () => {},
    closeWindow: () => {
      closedWindows++;
      fakeBot.currentWindow = null;
    },
  };
  d.session = { bot: fakeBot, shieldRaised: false, playerCursor: null, ended: false };
  d.prepared = { release: () => { releasedPrepared++; d.prepared = null; } };

  assert.equal(d.releaseControlKeys({ abortDig: true }), false, 'releaseControlKeys must return false while window or prepared is open');

  // Verify ActionArbiter.suspend falls back to stopControls and closes the open window!
  const body = makeFakeBody({
    releaseControlKeys: (opts) => d.releaseControlKeys(opts),
    stopControls: () => d.stopControls(),
  });
  const arbiter = new ActionArbiter(body);
  const lease = arbiter.acquire('job-win', 1, AUTONOMY_TIERS.COGNITIVE_TASK);
  const suspended = await arbiter.suspend(lease);
  assert.equal(suspended, true);
  assert.equal(fakeBot.currentWindow, null, 'suspend must close open container window via stopControls fallback');
  assert.equal(closedWindows, 1);
  assert.equal(releasedPrepared, 1);

  // Case 3b: suspend must re-run releaseControlKeys AFTER pending settles; if dirty after settle, call stopControls().
  let relCalls = 0;
  let stopCalls = 0;
  const pendingGate = Promise.withResolvers();
  let dirtyAfterPending = false;
  const body2 = makeFakeBody({
    releaseControlKeys: () => {
      relCalls++;
      return !dirtyAfterPending;
    },
    stopControls: () => {
      stopCalls++;
      dirtyAfterPending = false;
      return true;
    },
  });
  const arbiter2 = new ActionArbiter(body2);
  const lease2 = arbiter2.acquire('job-pending', 1, AUTONOMY_TIERS.COGNITIVE_TASK);
  const writePromise = arbiter2.execute(lease2, true, async (ctx) => {
    ctx.signal.addEventListener('abort', () => {
      setTimeout(() => {
        dirtyAfterPending = true; // Pending left something dirty right as it settled!
        pendingGate.resolve();
      }, 5);
    }, { once: true });
    await pendingGate.promise;
    return { status: 'blocked', reason: 'interrupted', effects: FX.CONFIRMED };
  });
  await new Promise((r) => setTimeout(r, 5));
  const ok2 = await arbiter2.suspend(lease2);
  assert.equal(ok2, true);
  assert.ok(relCalls >= 2, `expected releaseControlKeys to be re-run after pending settles, got ${relCalls}`);
  assert.equal(stopCalls, 1, 'expected fallback to stopControls when post-pending recheck sees dirty state');
  arbiter2.resume(lease2);
  await writePromise;

  // Case 3c: stopControls waits for this.pending to settle before final window/dig cleanup so late teardown does not falsely trigger BODY_DIRTY.
  const d3 = makeDriver();
  const bot3 = {
    currentWindow: null,
    targetDigBlock: null,
    usingHeldItem: false,
    jumpQueued: false,
    inventory: { selectedItem: null },
    setControlState: () => {},
    clearControlStates: () => {},
    deactivateItem: () => {},
    stopDigging: () => { bot3.targetDigBlock = null; },
    closeWindow: () => { bot3.currentWindow = null; },
  };
  d3.session = { bot: bot3, shieldRaised: false, playerCursor: null, ended: false };
  d3.track(new Promise((resolve) => {
    setTimeout(() => {
      // Simulate an in-flight handler opening a window / touching dig block during abort settle
      bot3.currentWindow = { id: 5, type: 'minecraft:generic_9x3' };
      bot3.targetDigBlock = { x: 1, y: 64, z: 1 };
      resolve();
    }, 15);
  }));
  const clean3 = await d3.stopControls();
  assert.equal(clean3, true, 'stopControls must perform post-pending cleanup pass instead of falsely failing BODY_DIRTY');
  assert.equal(bot3.currentWindow, null);
  assert.equal(bot3.targetDigBlock, null);
});

test('Part2 #4 | shieldRaised clears after threat-free reflex retreat v5Move and auto-lowers in observeReflex', async () => {
  // Case 4a: Reflex shield-retreat v5Move lowers shield once move completes and no threat remains.
  const d = makeDriver();
  let deactivated = 0;
  const bot = {
    entity: { position: new Vec3(0.5, 64, 0.5), velocity: new Vec3(0, 0, 0), onGround: true, isInWater: false, yaw: 0, pitch: 0 },
    entities: {},
    health: 20,
    food: 20,
    game: { dimension: 'overworld', gameMode: 'survival' },
    inventory: { slots: Object.assign(new Array(46).fill(null), { 45: { name: 'shield', count: 1 } }) },
    deactivateItem: () => { deactivated++; },
  };
  d.epoch = 1;
  d.session = {
    bot,
    ended: false,
    shieldRaised: true,
    combat: null,
    activeWrite: null,
    writeGeneration: 0,
    excludedDropIds: new Set(),
    tactical: { record: () => {} },
    gate: { done: true },
  };
  d.ledger = { item: (slot) => (slot === 45 ? { name: 'shield', count: 1 } : null) };
  d.runNavigation = async () => ({ reached: true, pos: { x: 5.5, y: 64, z: 0.5 }, edits: { broken: 0, placed: 0 } });
  d.computeThreatSample = () => ({ threats: [], projectiles: [], damageWindow: { totalLoss: 0 } });
  d.recentAttackers = () => new Set();

  const ctx = { epoch: 1, tier: AUTONOMY_TIERS.THREAT_RESPONSE, isReflex: true, guard: () => {}, signal: new AbortController().signal };
  const moveRes = await d.v5Move({ awayFrom: { x: 0, y: 64, z: 0 }, distance: 5, route: 'safe', maxBreak: 0, maxPlace: 0 }, ctx);
  assert.equal(moveRes.status, 'ok');
  assert.equal(d.session.shieldRaised, false, 'reflex shield-retreat v5Move must lower shield when threat is gone');
  assert.ok(deactivated >= 1);

  // Case 4b: observeReflex auto-lowers sticky session.shieldRaised when threat is gone and no active lease/combat/write.
  const d2 = makeDriver();
  let deactivated2 = 0;
  const bot2 = new EventEmitter();
  Object.assign(bot2, {
    entity: { position: new Vec3(0.5, 64, 0.5), velocity: new Vec3(0, 0, 0), onGround: true, isInWater: false, isInLava: false, yaw: 0, pitch: 0, width: 0.6, height: 1.8, eyeHeight: 1.62 },
    entities: {},
    health: 20,
    food: 20,
    quickBarSlot: 0,
    game: { dimension: 'overworld', gameMode: 'survival' },
    inventory: { slots: new Array(46).fill(null), emptySlotCount: () => 30 },
    currentWindow: null,
    targetDigBlock: null,
    usingHeldItem: false,
    deactivateItem: () => { deactivated2++; },
  });
  d2.epoch = 1;
  d2.stopLatch = { halted: false, stopGeneration: 0 };
  d2._hostArbiter = { lease: null, revoking: null };
  d2.session = {
    bot: bot2,
    ended: false,
    shieldRaised: true,
    combat: null,
    activeWrite: null,
    cachedLosById: new Map(),
    lastSamples: new Map(),
    reflexProposals: [],
    entitySpawnKeys: new Map(),
    attributedDrops: new Map(),
    trackedDrops: new Map(),
    excludedDropIds: new Set(),
    gate: { done: true },
    tactical: { update: () => {} },
    fallWater: { lease: null },
  };
  d2.ledger = { seq: 1, armorSeq: 0, windowGeneration: 0, item: () => null };
  d2.worldQuery = { sectionRev: 1 };
  d2.data = { entitiesByName: {}, foodsByName: {} };
  d2.terrain = () => ({ cached: () => ({ at: () => ({ loaded: true, isWater: false, solid: false, walkable: true }), breathable: () => true }) });
  d2.workPose = () => ({ eye: { x: 0.5, y: 65.62, z: 0.5 } });
  d2.authoritativeItems = () => [];
  d2.activeLeash = () => null;
  d2._sampleReflexMotion = () => ({ hazard: null, breath: null });
  d2._sampleTactical = () => {};
  d2.checkAmbienceEvents = () => {};
  d2.combatEntities = () => [];
  d2.reflexObservation = () => {};
  d2.computeThreatSample = () => ({ threats: [], projectiles: [], damageWindow: { totalLoss: 0 } });
  d2.recentAttackers = () => new Set();
  d2._planDefense = () => ({ plan: { action: null, disposition: 'none', decision: { impacts: [], snapshot: { contacts: [] } } }, kit: {}, threats: [] });
  d2._applyDefensePlan = () => null;
  d2.autonomy.evaluate = () => ({ accepted: false, proposal: null });
  d2._emitReadinessIfChanged = () => {};
  d2.rawBlock = () => 'air';

  d2.observeReflex(d2.session, bot2, Date.now(), () => {}, { forceEval: true });
  assert.equal(d2.session.shieldRaised, false, 'observeReflex must auto-lower sticky shieldRaised when safe and idle');
  assert.ok(deactivated2 >= 1);
});

test('Part2 #5 | AutonomyStack._activeEat has no evaluate() side effect, clears on preemption, decouples foreground, and Tier 40 throttle includes ruleId', async () => {
  // Case 5a: evaluate() must NOT write _activeEat.
  const stack = new AutonomyStack({ epoch: 1 });
  stack.ensureSlotRules();
  const obs = new Map([
    [AUTONOMY_TIERS.BODY_MAINTENANCE, { id: 'mc.use', ruleId: 'reflex_eat', urgent: true, args: { via: 'held', gesture: 'hold', held: 'bread', holdMs: 2100 } }],
  ]);
  const res = stack.evaluate({ obs, epoch: 1, stopGeneration: 0, sampleAt: 1000 });
  assert.equal(res.accepted, true);
  assert.equal(stack._activeEat, null, 'evaluate() must not mutate _activeEat before lease acquisition');

  // Case 5b: isForegroundEatProtected must NOT treat background _activeEat as foreground eat protection.
  assert.equal(
    isForegroundEatProtected({
      ownerTier: AUTONOMY_TIERS.COGNITIVE_TASK,
      candidateTier: AUTONOMY_TIERS.BODY_MAINTENANCE,
      foregroundEating: false,
      activeEat: { epoch: 1, startedAt: 1000, until: 5000 },
      epoch: 1,
      now: 1500,
    }),
    false,
    'background _activeEat must not trigger foreground eat protection'
  );

  // Case 5c: reflex-orchestrator sets _activeEat during reflex_eat and clears it on completion / preemption.
  let observedEatDuringRun = null;
  const eatGate = Promise.withResolvers();
  const body = makeFakeBody({
    async execute(id) {
      observedEatDuringRun = core.reflex.stack._activeEat;
      await eatGate.promise;
      return { status: 'ok', effects: FX.CONFIRMED };
    },
  });
  const core = new DaemonCore({
    body,
    owners: new OwnerRegistry({ owners: ['Alex'] }),
    runner: { run: async () => ({ ok: true }) },
  });
  core.state = C.READY;
  core.epoch = 1;
  core.body = body;
  core.arbiter.body = body;
  core.reflex.stack.epoch = 1;

  const eatPromise = core.runReflex({
    kind: 'autonomy_proposal',
    epoch: 1,
    stopGeneration: 0,
    sampleAt: 1000,
    tier: AUTONOMY_TIERS.BODY_MAINTENANCE,
    id: 'mc.use',
    ruleId: 'reflex_eat',
    urgent: true,
    args: { via: 'held', gesture: 'hold', held: 'cooked_beef', holdMs: 2100 },
  });
  await new Promise((r) => setTimeout(r, 15));
  assert.ok(observedEatDuringRun, '_activeEat should be registered when reflex_eat acquires lease');
  eatGate.resolve();
  await eatPromise;
  assert.equal(core.reflex.stack._activeEat, null, '_activeEat must be cleared in finally');

  // Preemption via recordReflexOutcome also clears _activeEat.
  stack.beginActiveEat?.({ startedAt: 1000, holdMs: 2100, epoch: 1, stopGeneration: 0 });
  stack._activeEat ??= { startedAt: 1000, until: 3100, epoch: 1, stopGeneration: 0 };
  stack.recordReflexOutcome({
    epoch: 1,
    stopGeneration: 0,
    tier: AUTONOMY_TIERS.BODY_MAINTENANCE,
    ruleId: 'reflex_eat',
    action: 'mc.use',
    preempted: true,
  });
  assert.equal(stack._activeEat, null, 'preempted reflex_eat outcome must clear _activeEat');

  // Case 5d: Tier 40 throttle key includes proposal.ruleId so reflex_eat does not throttle reflex_equip_shield.
  const d = makeDriver();
  const emitted = [];
  d.on('reflex', (p) => emitted.push(p));
  const bot = {
    entity: { position: new Vec3(0.5, 64, 0.5), velocity: new Vec3(0, 0, 0), onGround: true, isInWater: false, isInLava: false, yaw: 0, pitch: 0, width: 0.6, height: 1.8, eyeHeight: 1.62 },
    entities: {},
    health: 20,
    food: 10,
    quickBarSlot: 0,
    game: { dimension: 'overworld', gameMode: 'survival' },
    inventory: { slots: new Array(46).fill(null), emptySlotCount: () => 30 },
    currentWindow: null,
    targetDigBlock: null,
    usingHeldItem: false,
  };
  d.epoch = 1;
  d.stopLatch = { halted: false, stopGeneration: 0 };
  d.session = {
    bot,
    ended: false,
    shieldRaised: false,
    combat: null,
    activeWrite: null,
    cachedLosById: new Map(),
    lastSamples: new Map(),
    reflexProposals: [],
    entitySpawnKeys: new Map(),
    attributedDrops: new Map(),
    trackedDrops: new Map(),
    excludedDropIds: new Set(),
    gate: { done: true },
    tactical: { update: () => {} },
  };
  d.ledger = { seq: 1, armorSeq: 0, windowGeneration: 0, item: () => null };
  d.worldQuery = { sectionRev: 1 };
  d.data = { entitiesByName: {}, foodsByName: {} };
  d.terrain = () => ({ cached: () => ({ at: () => ({ loaded: true, isWater: false, solid: false, walkable: true }), breathable: () => true }) });
  d.workPose = () => ({ eye: { x: 0.5, y: 65.62, z: 0.5 } });
  d.authoritativeItems = () => [];
  d.activeLeash = () => null;
  d._sampleReflexMotion = () => ({ hazard: null, breath: null });
  d._sampleTactical = () => {};
  d.checkAmbienceEvents = () => {};
  d.combatEntities = () => [];
  d.reflexObservation = () => {};
  d.computeThreatSample = () => ({ threats: [], projectiles: [], damageWindow: { totalLoss: 0 } });
  d.recentAttackers = () => new Set();
  d._planDefense = () => ({ plan: { action: null, disposition: 'none', decision: { impacts: [], snapshot: { contacts: [] } } }, kit: {}, threats: [] });
  d._applyDefensePlan = () => null;
  d._emitReadinessIfChanged = () => {};
  d.rawBlock = () => 'air';

  let evalIndex = 0;
  const proposals = [
    { tier: AUTONOMY_TIERS.BODY_MAINTENANCE, id: 'mc.use', ruleId: 'reflex_eat', args: { via: 'held', gesture: 'hold', held: 'bread' }, stopGeneration: 0, sampleAt: 1000, safeOnly: false },
    { tier: AUTONOMY_TIERS.BODY_MAINTENANCE, id: 'mc.equip', ruleId: 'reflex_equip_shield', args: { item: 'shield', destination: 'off-hand' }, stopGeneration: 0, sampleAt: 1100, safeOnly: false },
  ];
  d.autonomy.evaluate = () => ({ accepted: true, proposal: proposals[evalIndex++] });

  const emitReflex = (evt, payload) => { if (evt === 'reflex') emitted.push(payload); };
  d.observeReflex(d.session, bot, 1000, emitReflex, { forceEval: true });
  d.observeReflex(d.session, bot, 1100, emitReflex, { forceEval: true });
  assert.equal(emitted.length, 2, 'reflex_equip_shield must not be throttled by prior reflex_eat on shared 40: key');
});

test('Part2 #6 | CombatEncounter melee leash recheck awaits tick instead of tight packet storm', async () => {
  let now = 1000;
  let lookCalls = 0;
  let tickCalls = 0;
  const zombie = {
    id: 42,
    uuid: 'z-42',
    name: 'zombie',
    type: 'mob',
    position: new Vec3(2.0, 64, 0.5),
    velocity: new Vec3(0, 0, 0),
    width: 0.6,
    height: 1.95,
    isValid: true,
    health: 20,
  };
  const bot = {
    entity: {
      id: 1,
      position: new Vec3(0.5, 64, 0.5),
      velocity: new Vec3(0, 0, 0),
      yaw: 0,
      pitch: 0,
      onGround: true,
      isInWater: false,
      eyeHeight: 1.62,
      width: 0.6,
      height: 1.8,
      attributes: {},
    },
    entities: { 42: zombie },
    health: 20,
    food: 20,
    quickBarSlot: 0,
    heldItem: { name: 'iron_sword', count: 1, slot: 36 },
    inventory: { slots: Object.assign(new Array(46).fill(null), { 36: { name: 'iron_sword', count: 1, slot: 36 } }) },
    controlState: {},
    setControlState: () => {},
    attack: () => true,
    deactivateItem: () => {},
    _client: { on: () => {}, off: () => {}, write: () => true },
  };
  const driver = {
    epoch: 1,
    stopGeneration: 0,
    stopLatch: { halted: false },
    session: { bot, ended: false, shieldRaised: false, entitySpawnKeys: new Map(), lastSwingAt: 0, lastEquipAt: 0 },
    ledger: { seq: 1, item: (slot) => bot.inventory.slots[slot] ?? null },
    data: { entitiesByName: { zombie: { category: 'Hostile mobs' } }, foodsByName: {} },
    worldQuery: { sectionRev: 1, localSectionRev: () => 1 },
    terrain: () => ({ at: () => ({ isWater: false, solid: false, walkable: true }) }),
    geometry: () => ({ entityDistance: () => ({ distance: 1.5, visible: true }) }),
    workPose: () => ({ eye: { x: 0.5, y: 65.62, z: 0.5 }, pos: { x: 0.5, y: 64, z: 0.5 } }),
    authoritativeItems: () => [{ name: 'iron_sword', count: 1, slot: 36 }],
    recentAttackers: () => new Set(),
    aimOnWire: async () => {
      lookCalls++;
      // Move zombie outside the leash during aimOnWire so L622 fails!
      zombie.position = new Vec3(2.8, 64, 0.5);
      if (lookCalls >= 5) {
        ac.abort(new Error('storm detected'));
      }
    },
  };
  const ac = new AbortController();
  const encounter = new CombatEncounter({
    driver,
    op: { bot, epoch: 1, signal: ac.signal, guard: () => { if (ac.signal.aborted) throw new Error('aborted'); } },
    opts: {
      target: 'zombie',
      mode: 'melee',
      timeoutMs: 300,
      leash: { pos: { x: 0.5, y: 64, z: 0.5 }, radius: 2.2 },
    },
    clock: () => now,
    waitTick: async () => {
      tickCalls++;
      now += 50;
      if (tickCalls >= 3) ac.abort(new Error('done'));
    },
  });
  await encounter.run().catch(() => {});
  assert.ok(lookCalls >= 1, `expected melee strike branch to invoke aimOnWire, got lookCalls=${lookCalls}`);
  assert.ok(tickCalls >= 1, `expected await tick() on leash recheck failure, got tickCalls=${tickCalls}, lookCalls=${lookCalls}`);
  assert.ok(lookCalls <= tickCalls + 1, `expected no packet storm: lookCalls=${lookCalls}, tickCalls=${tickCalls}`);
});

test('Part2 ShouldFix | REVOKE_REASONS.TIMEOUT, lookAt freeze-current-angle, _combatEpisodeStore cache binding, crossbow dead-target check, eat holdMs>=2100 & aborted delay', async () => {
  // SF1: REVOKE_REASONS.TIMEOUT exists and aborts lease with E.TIMEOUT
  assert.equal(REVOKE_REASONS.TIMEOUT, 'timeout');
  const body = makeFakeBody();
  const arbiter = new ActionArbiter(body);
  const lease = arbiter.acquire('job-timeout', 1, AUTONOMY_TIERS.VITAL_ESCAPE);
  await arbiter.revoke(lease, { reason: REVOKE_REASONS.TIMEOUT });
  assert.equal(lease.revokeReason, REVOKE_REASONS.TIMEOUT);
  assert.equal(lease.signal.reason?.code, E.TIMEOUT, 'timeout revoke must abort signal with ContractError(E.TIMEOUT)');

  // SF2: loaded crossbow re-verifies target alive before firing
  let firedPackets = 0;
  const deadTarget = { id: 99, uuid: 'sk-99', name: 'skeleton', position: new Vec3(6, 64, 0.5), velocity: new Vec3(0, 0, 0), isValid: false };
  const xbowBot = {
    entity: { id: 1, position: new Vec3(0.5, 64, 0.5), onGround: true, eyeHeight: 1.62 },
    entities: { 99: deadTarget },
    _client: { write: (type) => { if (type === 'use_item') firedPackets++; return true; } },
    activateItem: () => { firedPackets++; },
  };
  const xbowEncounter = new CombatEncounter({ driver: { terrain: () => null }, op: { bot: xbowBot, epoch: 1, signal: new AbortController().signal, guard: () => {} }, opts: {} });
  const shot = await xbowEncounter._executeRangedCycle({
    bot: xbowBot,
    driver: { terrain: () => null },
    guard: () => {},
    deadline: Date.now() + 2000,
    epoch: 1,
    live: deadTarget,
    weaponItem: { name: 'crossbow', nbt: { value: { Charged: { value: 1 }, ChargedProjectiles: { value: { value: [{ id: { value: 'minecraft:arrow' } }] } } } } },
    tracker: { recordAttempt: () => ({}), discardAttempt: () => {} },
    tick: async () => {},
    recordInput: () => {},
    rangedDebits: null,
    shouldYield: () => false,
  });
  assert.equal(shot.fired, false, 'loaded crossbow must not fire at invalid/dead target');
  assert.equal(firedPackets, 0);

  // SF2b: held-use settle delay(100) aborts cleanly on driver.controls.signal without falsely confirming aborted_clean
  const controlsAc = new AbortController();
  const heldBot = {
    entity: { position: new Vec3(0.5, 64, 0.5), eyeHeight: 1.62 },
    food: 10,
    quickBarSlot: 0,
    heldItem: { name: 'bread', count: 2 },
    inventory: { slots: Object.assign(new Array(46).fill(null), { 36: { name: 'bread', count: 2 } }) },
    deactivateItem: () => {},
    activateItem: () => {},
  };
  const origDateNow = Date.now;
  let fakeClockNow = origDateNow();
  Date.now = () => fakeClockNow;
  const heldDriver = {
    epoch: 1,
    controls: controlsAc,
    session: { bot: heldBot, shieldRaised: false, ended: false },
    ledger: { item: (slot) => (slot === 36 ? { name: 'bread', count: 2 } : null) },
    data: { foodsByName: { bread: { foodPoints: 5 } } },
    actionTxn: {
      run: async () => {
        fakeClockNow += 1500; // Near end of 1600ms eat window so settle delay(100) is entered
        controlsAc.abort(); // Simulate stopControls/disconnect aborting during eat near window end
        return {
          status: 'unconfirmed',
          effects: FX.UNKNOWN,
          reason: 'aborted',
          dispatch: 'sent',
          observed: { changedSlots: [] },
        };
      },
    },
  };
  const t0 = origDateNow();
  let useRes;
  try {
    useRes = await executeHeldUse(
      heldDriver,
      { bot: heldBot, guard: () => {}, signal: controlsAc.signal, epoch: 1, _dispatched: false },
      {
        args: { via: 'held', gesture: 'hold', held: 'bread', holdMs: 50 },
        via: 'held',
        handWire: 0,
        gesture: 'hold',
        aim: {},
        authUse: () => {},
        holdMs: 50,
        timeoutMs: 100,
        activeSlot: 36,
        heldName: 'bread',
        heldItemSnapshot: { name: 'bread', count: 2 },
      }
    );
  } finally {
    Date.now = origDateNow;
  }
  const elapsed = origDateNow() - t0;
  assert.ok(elapsed < 80, `expected aborted controls.signal to cancel settle delay promptly, took ${elapsed}ms`);
  assert.equal(useRes.effects, FX.UNKNOWN, 'aborted settle delay must NOT falsely claim aborted_clean');

  // SF3: lookAt abort freezes CURRENT yaw/pitch instead of snapping back to old angles
  const dLook = makeDriver();
  const lookCalls = [];
  const lookGate = Promise.withResolvers();
  const lookBot = {
    entity: { position: new Vec3(0.5, 64, 0.5), yaw: 0.1, pitch: 0.05, eyeHeight: 1.62 },
    lookAt: () => {
      // Simulate Mineflayer smooth look advancing entity yaw/pitch halfway
      lookBot.entity.yaw = 1.25;
      lookBot.entity.pitch = -0.3;
      return lookGate.promise;
    },
    look: (yaw, pitch, force) => {
      lookCalls.push({ yaw, pitch, force });
    },
  };
  dLook.epoch = 1;
  dLook.session = { bot: lookBot, ended: false, writeGeneration: 0, activeWrite: null, tactical: { record: () => {} } };
  const lookAc = new AbortController();
  const lookPromise = dLook.lookAt({ x: 5, y: 64, z: 0 }, {
    epoch: 1,
    isReflex: true,
    instant: false,
    guard: () => {},
    signal: lookAc.signal,
  });
  await new Promise((r) => setTimeout(r, 10));
  lookAc.abort(new Error('preempted'));
  await lookPromise.catch(() => {});
  assert.equal(lookCalls.length, 1);
  assert.equal(lookCalls[0].yaw, 1.25, 'lookAt abort must freeze current yaw instead of snapping back to 0.1');
  assert.equal(lookCalls[0].pitch, -0.3, 'lookAt abort must freeze current pitch instead of snapping back to 0.05');

  // SF4: _planDefense initial _combatEpisodeStore binds autonomy.unreachableCache
  const dEp = makeDriver();
  dEp.epoch = 1;
  dEp.data = { entitiesByName: {}, foodsByName: {} };
  dEp.ledger = { seq: 1, armorSeq: 0, windowGeneration: 0, item: () => null };
  dEp.authoritativeItems = () => [];
  dEp.terrain = () => ({ cached: () => ({ at: () => ({ isWater: false }) }) });
  dEp.activeLeash = () => null;
  const epBot = {
    entity: { position: new Vec3(0.5, 64, 0.5), velocity: new Vec3(0, 0, 0), yaw: 0, onGround: true, isInWater: false },
    entities: {},
    quickBarSlot: 0,
    inventory: { slots: new Array(46).fill(null) },
  };
  const epSession = { bot: epBot, shieldRaised: false, _combatEpisodeStore: null };
  dEp._planDefense(epSession, epBot, 1000, [], new Set(), { threats: [], projectiles: [], damageWindow: { totalLoss: 0 } });
  assert.ok(epSession._combatEpisodeStore, '_combatEpisodeStore should be created');
  assert.equal(
    unreachableForEpisode(epSession._combatEpisodeStore),
    dEp.autonomy.unreachableCache,
    'initial _combatEpisodeStore must bind autonomy.unreachableCache'
  );
});
