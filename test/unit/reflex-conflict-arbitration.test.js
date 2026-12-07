import test from 'node:test';
import assert from 'node:assert/strict';

import { AUTONOMY_TIERS as T, CONNECTION_STATES as C, ERROR_CODES as E, EFFECT_CERTAINTY as FX } from '../../dist/contracts/index.js';
import { OwnerRegistry } from '../../dist/policy/index.js';
import { ActionArbiter, REVOKE_REASONS } from '../../dist/daemon/action-arbiter.js';
import { DaemonCore } from '../../dist/daemon/daemon-core.js';
import { FakeBodyAdapter } from '../../dist-test/fake-body-adapter.js';
import { AutonomyStack } from '../../dist/body/autonomy-stack.js';
import { BackoffLedger } from '../../dist/body/autonomy/backoff-ledger.js';
import { DriverReflexObserver } from '../../dist/body/reflex/driver-reflex-observer.js';
import { CombatEncounter } from '../../dist/body/combat/encounter.js';
import { CraftExecutor } from '../../dist/body/v5/craft-executor.js';
import { executeMove } from '../../dist/body/v5/move-executor.js';
import { WindowTransport } from '../../dist/body/inventory/window-transport.js';
import { createMutationRecord } from '../../dist/body/action-txn.js';
import { TerrainView } from '../../dist/body/navigation/index.js';
import { classifyReceipt } from '../../dist/contracts/index.js';
import { Vec3 } from 'vec3';
import minecraftData from 'minecraft-data';

const pt = (x, y = 64, z = 0) => ({ x, y, z });

test('Track B1: parseReflexProposal preserves reason; non-emergency Tier 20 respects 1500ms suspend cooldown without thrashing Tier 50', async (t) => {
  const body = new FakeBodyAdapter({ position: pt(0.5, 64, 0.5) });
  body.connect('local', 1);
  let moveCalls = 0;
  body.execute = async (id) => {
    if (id === 'mc.move') moveCalls++;
    return { status: 'ok', effects: FX.CONFIRMED };
  };
  const core = new DaemonCore({
    body,
    owners: new OwnerRegistry({ owners: ['Alex'] }),
    runner: { run: async () => ({ ok: true }) },
    tracePath: null, metricsPath: null, memoryDir: null, ambientChat: false,
  });
  t.after(async () => core.close());
  core.state = C.READY;
  core.epoch = 1;

  const parsed = core.reflexOrchestrator.parseReflexProposal({
    kind: 'autonomy_proposal',
    epoch: 1, stopGeneration: 0, sampleAt: Date.now(),
    tier: T.COMBAT_DEFENSE, id: 'mc.attack',
    args: { entityId: 9, target: 'creeper', radius: 12 },
    reason: 'creeper_fuse', targetId: 9,
  });
  assert.equal(parsed?.reason, 'creeper_fuse', 'parseReflexProposal must preserve reason');

  // Foreground Tier 50 job active; non-emergency Tier 20 retreat runs once, resumes fg, then a second non-emergency Tier 20
  // within 1500ms must be throttled by NON_FATAL_SUSPEND_COOLDOWN_MS instead of 100ms thrashing.
  const fgLease = core.arbiter.acquire('fg-1', 1, T.COGNITIVE_TASK, { action: 'script' });
  core.execState.active = { id: 'fg-1', lease: fgLease, stopping: false, cancel: () => {} };
  const t20 = {
    kind: 'autonomy_proposal',
    epoch: 1, stopGeneration: 0, sampleAt: Date.now(),
    tier: T.THREAT_RESPONSE, id: 'mc.move', ruleId: 'slot_20',
    urgent: true, reason: 'break_contact',
    args: { awayFrom: pt(5, 64, 0), distance: 6, route: 'safe', maxBreak: 0, maxPlace: 0 },
  };
  await core.reflexOrchestrator.runReflex(t20);
  assert.equal(moveCalls, 1);
  assert.equal(core.arbiter.lease, fgLease, 'foreground lease must be resumed after Tier 20');
  // Immediate second non-emergency Tier 20 break_contact must be suppressed by cooldown!
  await core.reflexOrchestrator.runReflex({ ...t20, sampleAt: Date.now() + 50 });
  assert.equal(moveCalls, 1, 'second non-emergency Tier 20 break_contact within 1500ms must not re-suspend foreground');
});

test('Track B2: _isForegroundReserved excludes Tier 10-40 reflexes; arbiter.resume declines transiently busy without killing pausedLease', () => {
  const body = new FakeBodyAdapter({ position: pt(0.5, 64, 0.5) });
  body.connect('local', 1);
  const core = new DaemonCore({
    body,
    owners: new OwnerRegistry({ owners: ['Alex'] }),
    runner: { run: async () => ({ ok: true }) },
    tracePath: null, metricsPath: null, memoryDir: null, ambientChat: false,
  });
  core.state = C.READY;
  core.epoch = 1;

  // Tier 20 reflex lease must NOT make _isForegroundReserved() true
  const refLease = core.arbiter.acquire('reflex', 1, T.THREAT_RESPONSE, { action: 'mc.move' });
  assert.equal(core._isForegroundReserved(), false, 'Tier 20 reflex must not be classified as foreground Tier 50');
  core.arbiter.release(refLease);

  // arbiter.resume when another lease is transiently active must decline WITHOUT aborting pausedLease
  const fgLease = core.arbiter.acquire('fg-2', 1, T.COGNITIVE_TASK, { action: 'script' });
  core.arbiter.lease = null;
  core.arbiter.pausedLease = fgLease;
  core.arbiter.lease = core.arbiter.acquire('reflex', 1, T.THREAT_RESPONSE, { action: 'mc.move' });
  const resumed = core.arbiter.resume(fgLease);
  assert.equal(resumed, false);
  assert.equal(fgLease.signal.aborted, false, 'transient busy resume must NOT kill pausedLease');
  assert.equal(core.arbiter.pausedLease, fgLease, 'pausedLease must stay intact until active lease finishes');
  core.close();
});

test('Track B3: AutonomyStack COMBAT_DEFENSE backoff stops line_of_fire_blocked spam, preserves maxBreak/maxPlace=0 on wilderness retreat, and allows milk/potion at full food', () => {
  const stack = new AutonomyStack();
  stack.ensureSlotRules();
  stack.setEpoch(1);

  // 1. Record blocked COMBAT_DEFENSE (line_of_fire_blocked) -> must back off same target at same sectionRev
  const rec = stack.recordReflexOutcome({
    epoch: 1, stopGeneration: 0, tier: T.COMBAT_DEFENSE, id: 'mc.attack',
    status: 'blocked', reason: 'line_of_fire_blocked', targetId: 77,
    localSectionRev: 5, now: 1000,
  });
  assert.equal(rec.recorded, true, 'COMBAT_DEFENSE blocked outcome must be recorded for backoff');

  const obsAtk = new Map();
  obsAtk.set(T.COMBAT_DEFENSE, {
    id: 'mc.attack', args: { entityId: 77, target: 'skeleton', mode: 'auto', radius: 12 },
    targetId: 77, target: 'skeleton', reason: 'ranged_rush',
  });
  obsAtk.pos = pt(0.5, 64, 0);
  obsAtk.localSectionRev = 5;
  obsAtk.threatSample = {
    hp: 20, food: 20, armor: 10, pos: pt(0.5, 64, 0),
    threats: [{ id: 77, name: 'skeleton', pos: pt(12, 64, 0), hasLineOfSight: true, rangedLos: true }],
    damageWindow: { windowMs: 10000, totalLoss: 0, lastDamageAt: null, events: [] },
  };
  const evBackedOff = stack.evaluate({ obs: obsAtk, epoch: 1, stopGeneration: 0, sampleAt: 1500 });
  assert.equal(evBackedOff.accepted, false, 'same target with line_of_fire_blocked at same sectionRev must back off');

  // 2. Tier 40 milk_bucket / potion at food=20 must NOT be rejected as food_full
  const obsMilk = new Map();
  obsMilk.set(T.BODY_MAINTENANCE, {
    id: 'mc.use', args: { via: 'held', gesture: 'hold', held: 'milk_bucket', holdMs: 1800 },
    ruleId: 'reflex_drink_milk', urgent: true, reason: 'cure_wither',
  });
  obsMilk.pos = pt(0.5, 64, 0);
  obsMilk.threatSample = { hp: 16, food: 20, armor: 10, pos: pt(0.5, 64, 0), threats: [] };
  const evMilk = stack.evaluate({ obs: obsMilk, epoch: 1, stopGeneration: 0, sampleAt: 2000 });
  assert.equal(evMilk.accepted, true, 'milk_bucket at food=20 must not be rejected as food_full');

  // 3. Retreat backoff must NOT blindly switch 0/0 safe retreat to wilderness; suppresses immediately and routes unarmed danger to Tier 30
  stack.recordReflexOutcome({
    epoch: 1, stopGeneration: 0, tier: T.THREAT_RESPONSE, id: 'mc.move',
    status: 'blocked', reason: 'no_path', route: 'safe', reached: false,
    pos: pt(0.5, 64, 0.5), localSectionRev: 9, now: 3000,
  });
  const obsRetreat = new Map();
  obsRetreat.set(T.THREAT_RESPONSE, {
    id: 'mc.move',
    args: { to: pt(-3, 64, 0.5), range: 0.25, route: 'safe', maxBreak: 0, maxPlace: 0, timeoutMs: 1500 },
    urgent: true, safeOnly: true, reason: 'creeper_fuse',
  });
  obsRetreat.pos = pt(0.5, 64, 0.5);
  obsRetreat.localSectionRev = 9;
  obsRetreat.threatSample = {
    hp: 6, food: 20, armor: 0, pos: pt(0.5, 64, 0.5),
    threats: [{ id: 88, name: 'creeper', pos: pt(3, 64, 0.5), fusing: true, metadata: { 16: 1 }, hasLineOfSight: true }],
    damageWindow: { windowMs: 10000, totalLoss: 6, lastDamageAt: 2900, events: [{ at: 2900, amount: 6 }] },
  };
  const evRetreat = stack.evaluate({ obs: obsRetreat, epoch: 1, stopGeneration: 0, sampleAt: 3100 });
  assert.notEqual(evRetreat.proposal?.args?.route, 'wilderness', '0/0 safe retreat must never blindly flip to wilderness');
});

test('Track B4: BackoffLedger retreatBlock survives 0.9m knockback and suppresses 0/0 safe retreat without blind wilderness switch', () => {
  const ledger = new BackoffLedger({ epoch: 1, stopLatch: { halted: false } });
  ledger.recordRetreatOutcome({ route: 'safe', reached: false, pos: pt(0.95, 64, 0.5), localSectionRev: 1, epoch: 1, now: 1000 });
  // 0.1m seam crossing AND 0.9m / 1.5m melee knockback must STAY suppressed and must NOT switch 0/0 to wilderness!
  assert.equal(ledger.isRetreatSuppressed(pt(1.05, 64, 0.5), 1, 1, 1200), true, '0.1m seam crossing must not clear retreat backoff');
  assert.equal(ledger.isRetreatSuppressed(pt(1.90, 64, 0.5), 1, 1, 1200), true, '0.95m knockback must not clear retreat backoff');
  assert.deepEqual(ledger.resolveRetreatRoute(pt(1.90, 64, 0.5), 1, 1, 1200, { allowEdit: false }), { suppressed: true, route: null });
  // Only displacement >= 2.5m unlocks retreat backoff
  assert.equal(ledger.isRetreatSuppressed(pt(3.55, 64, 0.5), 1, 1, 1200), false, '2.6m displacement must unlock retreat backoff');
});

test('Wave 1B Closed-Loop 1: Tier 20 NEVER preempts active or starting Tier 30 combat lease; only Tier 10 fatal hazard may preempt Tier 30', async (t) => {
  const body = new FakeBodyAdapter({ position: pt(0.5, 64, 0.5) });
  body.connect('local', 1);
  const execLog = [];
  const combatEntered = Promise.withResolvers();
  const combatRelease = Promise.withResolvers();
  body.execute = async (id, _args, ctx) => {
    execLog.push(id);
    if (id === 'mc.attack') {
      combatEntered.resolve();
      await new Promise((resolve, reject) => {
        const done = () => { ctx.signal.removeEventListener('abort', onAbort); resolve(); };
        const onAbort = () => reject(new Error('combat_preempted'));
        ctx.signal.addEventListener('abort', onAbort, { once: true });
        combatRelease.promise.then(done);
      });
    }
    return { status: 'ok', effects: FX.CONFIRMED };
  };
  const core = new DaemonCore({
    body,
    owners: new OwnerRegistry({ owners: ['Alex'] }),
    runner: { run: async () => ({ ok: true }) },
    tracePath: null, metricsPath: null, memoryDir: null, ambientChat: false,
  });
  t.after(async () => core.close());
  core.state = C.READY;
  core.epoch = 1;

  // Start Tier 30 CombatEncounter reflex
  const t30Run = core.reflexOrchestrator.runReflex({
    kind: 'autonomy_proposal', epoch: 1, stopGeneration: 0, sampleAt: Date.now(),
    tier: T.COMBAT_DEFENSE, id: 'mc.attack', targetId: 10,
    args: { entityId: 10, target: 'zombie', mode: 'auto', radius: 12 },
  });
  await combatEntered.promise;
  assert.equal(core.arbiter.lease?.tier, T.COMBAT_DEFENSE);
  assert.equal(core.arbiter.canPreempt(T.THREAT_RESPONSE), false, 'ActionArbiter must reject Tier 20 preempting Tier 30');
  assert.equal(core.arbiter.canPreempt(T.VITAL_ESCAPE), true, 'ActionArbiter must allow Tier 10 preempting Tier 30');

  // Fire Tier 20 creeper_fuse & totem during active Tier 30 -> MUST NOT preempt!
  await core.reflexOrchestrator.runReflex({
    kind: 'autonomy_proposal', epoch: 1, stopGeneration: 0, sampleAt: Date.now() + 10,
    tier: T.THREAT_RESPONSE, id: 'mc.move', reason: 'creeper_fuse',
    args: { to: pt(-4, 64, 0.5), range: 0.25, route: 'safe', maxBreak: 0, maxPlace: 0 },
  });
  assert.equal(core.arbiter.lease?.tier, T.COMBAT_DEFENSE, 'Tier 20 must not preempt Tier 30');
  assert.deepEqual(execLog, ['mc.attack']);

  // Also verify CombatEncounter locks session.combat & attachCombat BEFORE async executePrepSteps resolves (sealing 32ms startup window)
  let attachedDuringPrep = false;
  const prepGate = Promise.withResolvers();
  const stack = new AutonomyStack({ epoch: 1 }).ensureSlotRules();
  const mockSession = { combat: null, combatPrepActive: false, shieldRaised: false, attackers: new Map(), entitySpawnKeys: new Map() };
  const mockBot = {
    entity: { id: 1, position: new Vec3(0.5, 64, 0.5), velocity: new Vec3(0, 0, 0), yaw: 0, pitch: 0, onGround: true, eyeHeight: 1.62, width: 0.6, height: 1.8, attributes: {} },
    entities: {}, health: 20, food: 20, quickBarSlot: 0, inventory: { slots: Array(46).fill(null) },
    game: { dimension: 'overworld' }, setControlState() {}, deactivateItem() {},
  };
  const encPromise = new CombatEncounter({
    driver: {
      session: mockSession, epoch: 1, stopGeneration: 0, autonomy: stack,
      data: { entitiesByName: {}, foodsByName: {} }, ledger: { item: () => null, slotRevision: () => 0 },
      geometry: () => ({ entityDistance: () => ({ distance: 2, visible: true }) }),
      workPose: () => ({ feet: botPos, eye: new Vec3(botPos.x, botPos.y + 1.62, botPos.z), pos: botPos, width: 0.6, height: 1.8, eyeHeight: 1.62 }),
      authoritativeItems: () => [],
      executePrepSteps: async () => {
        attachedDuringPrep = Boolean(mockSession.combat && stack._combatOwner === mockSession.combat && mockSession.combatPrepActive);
        await prepGate.promise;
        return { ok: false, status: 'blocked', reason: 'prep_test_done', effects: FX.CONFIRMED, dispatch: 'notSent', mutated: false };
      },
      equip: async () => {},
      v5Use: async () => {},
    },
    op: { bot: mockBot, epoch: 1, stopGeneration: 0, signal: new AbortController().signal, guard() {}, isReflex: true },
    opts: { prep: [{ op: 'equip', item: 'iron_sword' }], timeoutMs: 1000 },
  }).run();
  await Promise.resolve();
  assert.equal(attachedDuringPrep, true, 'CombatEncounter must lock session.combat & attachCombat BEFORE executePrepSteps awaits');
  prepGate.resolve();
  await encPromise;
  assert.equal(mockSession.combat, null, 'CombatEncounter finally must detach session.combat cleanly');

  // Now Tier 10 lava DOES preempt Tier 30
  body.hasActiveHazard = (h) => h === 'lava';
  await core.reflexOrchestrator.runReflex({
    kind: 'autonomy_proposal', epoch: 1, stopGeneration: 0, sampleAt: Date.now() + 20,
    tier: T.VITAL_ESCAPE, id: 'mc.move', hazard: 'lava', safeOnly: true,
    args: { to: pt(2, 64, 0.5), route: 'safe', maxBreak: 0, maxPlace: 0 },
  });
  combatRelease.resolve();
  await t30Run.catch(() => {});
  assert.deepEqual(execLog, ['mc.attack', 'mc.move']);
});

test('Wave 1B Closed-Loop 2: 0-packet paused_by_reflex during craft does NOT throw UNCONFIRMED_EFFECT; ActionArbiter + move-executor return clean resumable receipt', async () => {
  const mcData = minecraftData('1.20.1');
  const planksId = mcData.itemsByName.oak_planks.id;
  const logId = mcData.itemsByName.oak_log.id;
  const body = new FakeBodyAdapter({ position: pt(0.5, 64, 0.5) });
  body.connect('local', 1);
  const arbiter = new ActionArbiter(body);
  const fgLease = arbiter.acquire('craft-job', 1, T.COGNITIVE_TASK, { action: 'mc.window' });
  const craftEntered = Promise.withResolvers();
  const bot = {
    registry: mcData,
    game: { dimension: 'overworld' },
    currentWindow: null,
    inventory: { id: 0, slots: Array(46).fill(null), selectedItem: null },
    recipesFor: () => [{ requiresTable: false, result: { id: planksId, count: 4 }, delta: [{ id: logId, count: -1 }, { id: planksId, count: 4 }] }],
    craft: () => new Promise(() => { /* stalls before clicking any slot; pin.sent stays false */ }),
    on() {}, off() {},
  };
  const ledgerSlots = new Map([[9, { slot: 9, name: 'oak_log', count: 4, type: logId }]]);
  const driver = {
    session: { bot, ended: false },
    epoch: 1,
    data: mcData,
    ledger: {
      slots: ledgerSlots,
      windowGeneration: 1,
      inventoryStateStale: false,
      item: (s) => ledgerSlots.get(s) ?? null,
      count: (name) => (name === 'oak_log' ? 4 : 0),
    },
    authoritativeCount: () => 0,
    on() {}, off() {},
    operation: async (ctx, fn) => fn({
      bot, epoch: 1, signal: ctx.signal, guard: ctx.guard, mutationRecord: ctx.mutationRecord,
      wait: (p) => new Promise((res, rej) => {
        craftEntered.resolve();
        ctx.signal.addEventListener('abort', () => rej(ctx.signal.reason), { once: true });
        Promise.resolve(p).then(res, rej);
      }),
    }),
  };
  const windowTransport = {
    inventoryWindow: (inv) => inv,
    withPinnedWindowClick: async (_win, fn) => fn({ sent: false, blocked: false, isPlayer: true, window: bot.inventory, generation: 1 }),
  };
  const craftExec = new CraftExecutor(driver, windowTransport);
  const mutRecord = createMutationRecord();
  const craftPromise = arbiter.execute(
    fgLease,
    true,
    (ctx) => craftExec.craft({ item: 'oak_planks', count: 1, useTable: false }, { ...ctx, recipe: { yield: 4, cost: { oak_log: 1 } } }),
    { mutationRecord: mutRecord },
  );
  await craftEntered.promise;
  await arbiter.suspend(fgLease);
  assert.equal(arbiter.resume(fgLease), true);
  const craftReceipt = await craftPromise;
  assert.equal(craftReceipt.reason, 'paused_by_reflex');
  assert.equal(craftReceipt.effects, FX.CONFIRMED, '0-packet paused_by_reflex craft must stay confirmed, never UNCONFIRMED_EFFECT');
  assert.equal(craftReceipt.dispatch, 'notSent');
  assert.equal(classifyReceipt(craftReceipt).canContinue, true);
  arbiter.release(fgLease);

  // Move executor interrupted by reflex suspend returns clean resumable receipt on lease resume
  const moveLease = arbiter.acquire('move-job', 1, T.COGNITIVE_TASK, { action: 'mc.move' });
  const moveEntered = Promise.withResolvers();
  const moveBot = {
    entity: { position: new Vec3(0.5, 64, 0.5) },
    inventory: { slots: Array(46).fill(null) },
    game: { dimension: 'overworld' },
  };
  const moveDriver = {
    session: { bot: moveBot, ended: false, combat: null, shieldRaised: false, excludedDropIds: new Set() },
    epoch: 1,
    ledger: { item: () => null },
    terrain: () => ({}),
    operation: async (ctx, fn) => fn({ bot: moveBot, epoch: 1, signal: ctx.signal, guard: ctx.guard, mutationRecord: ctx.mutationRecord }),
    runNavigation: (_goal, _spec, op) => new Promise((_res, rej) => {
      moveEntered.resolve();
      op.signal.addEventListener('abort', () => rej(op.signal.reason), { once: true });
    }),
  };
  const movePromise = arbiter.execute(
    moveLease,
    true,
    (ctx) => executeMove(moveDriver, { to: pt(10, 64, 0.5), route: 'safe' }, ctx),
  );
  await moveEntered.promise;
  await arbiter.suspend(moveLease);
  assert.equal(arbiter.resume(moveLease), true);
  const moveReceipt = await movePromise;
  assert.equal(moveReceipt.reason, 'paused_by_reflex');
  assert.equal(moveReceipt.effects, FX.CONFIRMED);
  assert.equal(moveReceipt.dispatch, 'notSent');
  assert.equal(classifyReceipt(moveReceipt).canContinue, true);
  arbiter.release(moveLease);
});

test('Wave 1B Closed-Loop 3/4/5: Unarmed hit routes to Tier 30 escape, creeper_fuse evade carries range:0.25, non-fatal portal/cobweb/hazard_block excluded from Tier 10, Tier 60 has zero move reflexes', () => {
  const mcData = minecraftData('1.20.1');
  const stack = new AutonomyStack({ epoch: 1 }).ensureSlotRules();
  const makeObserverHarness = ({ botPos = new Vec3(0.5, 64, 0.5), hp = 10, entities = {}, attackers = new Map(), hazard = null, foregroundActive = false, dropEntities = {} }) => {
    const emitted = [];
    const session = {
      ended: false, gate: { done: true }, dimension: 'overworld',
      combat: null, combatPrepActive: false, shieldRaised: false, shieldRaisedAt: null,
      activeWrite: null, foregroundAnchors: [], attributedDrops: new Map(), trackedDrops: new Map(),
      excludedDropIds: new Set(), entitySpawnKeys: new Map(), entitySpawnSeq: 1,
      attackers, lastSamples: new Map(), cachedLosById: new Map(), reflexProposals: [],
      damageTracker: {
        lastHp: hp,
        recordSample: () => 0,
        snapshot: (now) => ({
          windowMs: 10_000, totalLoss: attackers.size ? 4 : 0,
          lastDamageAt: attackers.size ? now - 200 : null,
          lastNonDrowningDamageAt: attackers.size ? now - 200 : null,
          events: attackers.size ? [{ at: now - 200, amount: 4 }] : [],
        }),
      },
      tactical: { due: () => false, sample() {}, read: () => null },
      ambience: { ownersInside: new Map(), weather: 'clear', weatherAt: 0, dayPhase: 'day', dayPhaseAt: 0, ownerNearAt: 0, tickCount: 1 },
    };
    const blockAt = (p) => {
      const x = Math.floor(p.x), y = Math.floor(p.y), z = Math.floor(p.z);
      if (hazard === 'portal' && y === 64 && x === 0 && z === 0) return { name: 'nether_portal', shapes: [], properties: {} };
      if (hazard === 'cobweb' && y === 64 && x === 0 && z === 0) return { name: 'cobweb', shapes: [], properties: {} };
      if (hazard === 'hazard_block' && y === 63 && x === 0 && z === 0) return { name: 'magma_block', shapes: [[0, 0, 0, 1, 1, 1]], properties: {} };
      return y <= 63
        ? { name: 'stone', shapes: [[0, 0, 0, 1, 1, 1]], properties: {} }
        : { name: 'air', shapes: [], properties: {} };
    };
    const bot = {
      entity: { id: 1, position: botPos, velocity: new Vec3(0, 0, 0), onGround: true, isInWater: false, isInLava: false, isOnFire: false, yaw: 0, pitch: 0, eyeHeight: 1.62, width: 0.6, height: 1.8, effects: {}, attributes: {} },
      entities: { ...entities, ...dropEntities },
      health: hp, food: 20, oxygenLevel: 20, quickBarSlot: 0, heldItem: null, currentWindow: null, targetDigBlock: null,
      inventory: { slots: Array(46).fill(null) },
      game: { dimension: 'overworld' }, time: { timeOfDay: 1000 },
      blockAt,
    };
    session.bot = bot;
    const flatT = new TerrainView({ blockAt });
    const driver = {
      session, bot, epoch: 1, stopGeneration: 0, autoDefend: true, prepared: null,
      pending: new Set(), _activeControlKeys: new Set(), _activeHold: null,
      stopLatch: stack.stopLatch, autonomy: stack, data: mcData,
      profile: { name: 'local', home: null, defensiveEditAllowance: 0 },
      ledger: { seq: 1, armorSeq: 1, windowGeneration: 1, revision: 1, item: () => null, slots: new Map() },
      worldQuery: { sectionRev: 1, localSectionRev: () => 1 },
      terrain: () => flatT,
      rawBlock: (p) => flatT.at(p),
      dimension: () => 'overworld',
      workPose: () => ({ feet: botPos, eye: new Vec3(botPos.x, botPos.y + 1.62, botPos.z), pos: botPos, width: 0.6, height: 1.8, eyeHeight: 1.62 }),
      activeLeash: () => null,
      combatStepEvaluator: ({ to }) => ({ pos: to }),
      authoritativeItems: () => [],
      droppedItems: () => [],
      _isForegroundActive: () => foregroundActive,
      _emitReadinessIfChanged() {},
      _releaseActiveHold() {},
      emit() {},
    };
    const obs = new DriverReflexObserver(driver);
    obs.observeReflex(session, bot, 5000, (ev, data) => emitted.push({ ev, data }), { forceEval: true });
    return emitted;
  };

  // Closed-loop 3: Unarmed + low HP (6 HP) + taking damage from 3 zombies (outmatched escape) -> routes to Tier 30 CombatEncounter!
  const z1 = { id: 301, name: 'zombie', type: 'hostile', position: new Vec3(2.5, 64, 0.5), velocity: new Vec3(0, 0, 0), width: 0.6, height: 1.8, isValid: true };
  const z2 = { id: 302, name: 'zombie', type: 'hostile', position: new Vec3(3.0, 64, 1.5), velocity: new Vec3(0, 0, 0), width: 0.6, height: 1.8, isValid: true };
  const z3 = { id: 303, name: 'zombie', type: 'hostile', position: new Vec3(2.8, 64, -1.0), velocity: new Vec3(0, 0, 0), width: 0.6, height: 1.8, isValid: true };
  const unarmedEmitted = makeObserverHarness({
    hp: 6,
    entities: { 301: z1, 302: z2, 303: z3 },
    attackers: new Map([[301, { at: 4800, entity: z1 }]]),
    foregroundActive: true,
  });
  const unarmedReflex = unarmedEmitted.find((e) => e.ev === 'reflex')?.data;
  assert.ok(unarmedReflex, 'unarmed low-HP taking damage must still emit a defense/escape reflex');
  assert.equal(unarmedReflex.tier, T.COMBAT_DEFENSE, 'unarmed/low-HP escape must route to Tier 30 CombatEncounter, not Tier 20 mc.move');
  assert.equal(unarmedReflex.id, 'mc.attack');

  // Closed-loop 4: Non-combat uncontrolled creeper_fuse evade MUST carry explicit range: 0.25 (never default 1.5)
  const creeper = { id: 401, name: 'creeper', type: 'hostile', position: new Vec3(2.0, 64, 0.5), velocity: new Vec3(0, 0, 0), width: 0.6, height: 1.7, isValid: true, metadata: { 16: 1 } };
  const fuseStack = new AutonomyStack({ epoch: 1 }).ensureSlotRules();
  const fuseObs = Object.assign(new Map(), {
    pos: pt(0.5, 64, 0.5),
    threatSample: {
      scope: { epoch: 1, dimension: 'overworld', sectionRev: 1 },
      sampleAt: 5000, pos: pt(0.5, 64, 0.5), hp: 6, food: 20, armor: 0,
      shield: { equipped: false, raised: false },
      threats: [{ id: 401, name: 'creeper', type: 'hostile', pos: pt(2.0, 64, 0.5), fusing: true, metadata: { 16: 1, 17: true }, hasLineOfSight: true }],
      damageWindow: { windowMs: 10000, totalLoss: 0, lastDamageAt: null, events: [] },
    },
    combatContext: {
      // Force uncontrolled emergency (step returns escape at 1.2m which is < default range 1.5!)
      stepEvaluator: ({ from, to, kind }) => (kind === 'hold' ? { pos: from } : Math.hypot(to.x - from.x, to.z - from.z) <= 1.5 ? { pos: to } : null),
    },
  });
  // Directly test DriverReflexObserver creeper_fuse move args too
  const obsCreeper = makeObserverHarness({
    hp: 6,
    entities: { 401: creeper },
    foregroundActive: false,
  });
  const fuseEv = obsCreeper.find((e) => e.ev === 'reflex')?.data;
  if (fuseEv?.tier === T.THREAT_RESPONSE && fuseEv.id === 'mc.move' && fuseEv.args?.to) {
    assert.equal(fuseEv.args.range, 0.25, 'creeper_fuse to: retreatTo must explicitly pass range: 0.25');
    assert.equal(fuseEv.args.maxBreak, 0);
    assert.equal(fuseEv.args.maxPlace, 0);
  }
  // And AutonomyStack enforces range: 0.25 on any Tier 20 creeper_fuse to: move candidate
  const stackFuseObs = Object.assign(
    new Map([[T.THREAT_RESPONSE, { id: 'mc.move', reason: 'creeper_fuse', args: { to: pt(-0.6, 64, 0.5), route: 'safe' } }]]),
    {
      pos: pt(0.5, 64, 0.5),
      threatSample: {
        scope: { epoch: 1, dimension: 'overworld', sectionRev: 1 },
        sampleAt: 5000, pos: pt(0.5, 64, 0.5), hp: 6, food: 20, armor: 0,
        shield: { equipped: false, raised: false },
        threats: [{ id: 401, name: 'creeper', type: 'hostile', pos: pt(2.0, 64, 0.5), fusing: true, fuseTicks: 26, metadata: { 16: 1, 17: true }, hasLineOfSight: true }],
        damageWindow: { windowMs: 10000, totalLoss: 0, lastDamageAt: null, events: [] },
      },
      combatContext: { stepEvaluator: ({ from, kind }) => (kind === 'hold' ? { pos: from } : null) },
    },
  );
  const stackFuseRes = fuseStack.evaluate({ epoch: 1, stopGeneration: 0, sampleAt: 5000, obs: stackFuseObs });
  assert.equal(stackFuseRes.accepted, true);
  assert.equal(stackFuseRes.proposal.tier, T.THREAT_RESPONSE);
  assert.equal(stackFuseRes.proposal.args.range, 0.25, 'AutonomyStack must enforce range: 0.25 on Tier 20 creeper_fuse to: move');

  // Non-fatal portal / cobweb / hazard_block must NEVER emit Tier 10 VITAL_ESCAPE
  for (const nonFatal of ['portal', 'cobweb', 'hazard_block']) {
    const res = makeObserverHarness({ hazard: nonFatal, foregroundActive: true });
    assert.equal(res.some((e) => e.ev === 'reflex' && e.data?.tier === T.VITAL_ESCAPE), false, `${nonFatal} must NOT trigger Tier 10 VITAL_ESCAPE`);
  }

  // Closed-loop 5: Tier 60 emits ZERO movement reflexes (even with high-value diamond drop 3m away while idle)
  const diamondDrop = {
    id: 501, name: 'item', type: 'object', position: new Vec3(3.5, 64, 0.5), isValid: true,
    metadata: { 8: { itemId: mcData.itemsByName.diamond.id, itemCount: 2, present: true } },
    getDroppedItem: () => ({ name: 'diamond', count: 2 }),
  };
  const idleEmitted = makeObserverHarness({ dropEntities: { 501: diamondDrop }, foregroundActive: false });
  assert.equal(idleEmitted.some((e) => e.ev === 'reflex' && e.data?.tier === T.IDLE_AUTONOMY && e.data?.id === 'mc.move'), false, 'Tier 60 must emit zero mc.move reflexes');

  // Tightened foregroundCalmGate: non-shooting skeleton at 10m must NOT interrupt active Tier 50 foreground task
  const idleSkel = { id: 601, name: 'skeleton', type: 'hostile', position: new Vec3(10.5, 64, 0.5), velocity: new Vec3(0, 0, 0), width: 0.6, height: 1.99, isValid: true, metadata: { 8: 0 } };
  const calmEmitted = makeObserverHarness({ hp: 20, entities: { 601: idleSkel }, foregroundActive: true });
  assert.equal(calmEmitted.some((e) => e.ev === 'reflex' && (e.data?.tier === T.THREAT_RESPONSE || e.data?.tier === T.COMBAT_DEFENSE)), false, 'idle non-shooting skeleton at 10m must not interrupt Tier 50');
});
