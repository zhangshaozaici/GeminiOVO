import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import minecraftData from 'minecraft-data';

import { AUTONOMY_TIERS, EFFECT_CERTAINTY as FX, JOB_STATES as J } from '#dist/contracts/index.js';
import { AutonomyStack, StopLatch } from '#dist/body/autonomy-stack.js';
import { MineflayerAdapter } from '#dist/body/mineflayer-adapter.js';
import { TerrainView } from '#dist/body/navigation/index.js';
import { driverOperation, driverStopControls } from '#dist/body/driver/driver-actions.js';
import { setDriverEpoch, setDriverStopGeneration } from '#dist/body/driver/driver-session.js';
import { executeMove } from '#dist/body/v5/move-executor.js';
import { DriverReflexObserver } from '#dist/body/reflex/driver-reflex-observer.js';
import { resetDriverSessionState } from '#dist/body/protocol/event-bridge-session.js';
import { WindowTransport } from '#dist/body/inventory/window-transport.js';
import { DamageWindowTracker } from '#dist/body/world-query/threat-sample.js';
import { ActionArbiter, REVOKE_REASONS } from '#dist/daemon/action-arbiter.js';
import { ReflexOrchestrator } from '#dist/daemon/reflex-orchestrator.js';
import { JobQueueManager } from '#dist/daemon/job-queue-manager.js';
import { PlanRunner } from '#dist/daemon/plan-runner.js';
import { runJobExecution } from '#dist/daemon/queue-execution.js';

const mcData = minecraftData('1.20.1');
const HOME = { x: 40, y: 64, z: 0 };
const AWAY = { x: 5.5, y: 64, z: 0.5 };
const noop = () => {};
const tick = () => new Promise((r) => setImmediate(r));

function makeFlatTerrain({ lavaAtFeet = false, waterAtEye = false } = {}) {
  const blockAt = (pos) => {
    const x = Math.floor(pos.x), y = Math.floor(pos.y), z = Math.floor(pos.z);
    let name = y <= 63 ? 'stone' : 'air';
    if (lavaAtFeet && x === 0 && y === 64 && z === 0) name = 'lava';
    if (waterAtEye && x === 0 && (y === 64 || y === 65) && z === 0) name = 'water';
    const def = mcData.blocksByName[name];
    const empty = name !== 'stone';
    const props = name === 'water' || name === 'lava' ? { level: 0 } : {};
    return {
      name, position: { x, y, z }, stateId: def?.defaultState ?? 0, hardness: def?.hardness ?? (empty ? 0 : 1.5),
      diggable: !empty, boundingBox: empty ? 'empty' : 'block', shapes: empty ? [] : [[0, 0, 0, 1, 1, 1]],
      properties: props, getProperties: () => props,
    };
  };
  return new TerrainView({
    epoch: 1, dimension: () => 'overworld', blockAt, observedBlock: blockAt,
    isFullBlock: (n) => n === 'stone', verifier: { isWriteLocked: () => false, isUncertain: () => false },
  });
}

function createRetreatRig({
  zombieDist = 5, zombieName = 'zombie', zombieFusing = false, hp = 20, armed = true,
  lavaAtFeet = false, waterAtEye = false, oxygenLevel = 20,
} = {}) {
  const terrain = makeFlatTerrain({ lavaAtFeet, waterAtEye });
  const sword = { name: 'iron_sword', type: mcData.itemsByName.iron_sword.id, count: 1, slot: 36 };
  const slots = Array(46).fill(null);
  if (armed) slots[36] = sword;
  const creeperMeta = [];
  creeperMeta[16] = 1;
  const bot = Object.assign(new EventEmitter(), {
    entity: {
      id: 1, name: 'player', position: { x: 0.5, y: 64, z: 0.5 }, velocity: { x: 0, y: 0, z: 0 },
      onGround: true, width: 0.6, height: 1.8, eyeHeight: 1.62,
      isInWater: waterAtEye, isInLava: lavaAtFeet, isOnFire: false, effects: {},
    },
    game: { dimension: 'overworld' }, health: hp, food: 20, oxygenLevel, quickBarSlot: 0,
    heldItem: armed ? sword : null, inventory: { slots, emptySlotCount: () => 30 },
    clearControlStates: noop, setControlState: noop, stopDigging: noop, look: async () => {}, lookAt: async () => {},
  });
  const hostile = {
    id: 20, type: 'mob', name: zombieName, position: { x: 0.5 + zombieDist, y: 64, z: 0.5 },
    velocity: { x: 0, y: 0, z: 0 }, isValid: true, fusing: zombieFusing,
    ...(zombieFusing ? { metadata: creeperMeta } : {}),
  };
  bot.entities = { 1: bot.entity, 20: hostile };

  const stack = new AutonomyStack();
  stack.setEpoch(1);
  stack.ensureSlotRules();
  const stopLatch = new StopLatch();
  let navDeferred = null;

  const driver = Object.assign(new EventEmitter(), {
    epoch: 1, get stopGeneration() { return stopLatch.stopGeneration; },
    _appliedStopGen: 0, _sharedAutonomyBound: false, _activeHold: null, _activeControlKeys: new Set(),
    _lastEmittedReadiness: null, _sharedSubchunkCache: new Map(), _hostArbiter: null, _isForegroundActive: null,
    autoDefend: true, bot, controls: new AbortController(), pending: new Set(),
    dimension: () => bot.game?.dimension ?? 'overworld',
    profile: { name: 'local', defensiveEditAllowance: 0, home: HOME }, data: mcData,
    ledger: {
      seq: 1, armorSeq: 0, windowGeneration: 0, revision: '1',
      slots: new Map(armed ? [[36, sword]] : []), counts: new Map(armed ? [['iron_sword', 1]] : []),
      item: (s) => (armed && s === 36 ? sword : null), reset: noop,
    },
    autonomy: stack, stopLatch, ownerRegistry: { isOwner: () => false }, terrain: () => terrain,
    geometry: () => ({
      entityDistance: (pose, ent) => {
        const p = pose?.feet ?? bot.entity.position, d = Math.hypot(p.x - ent.position.x, p.y - ent.position.y, p.z - ent.position.z);
        return { distance: d, centerDistance: d, visible: true, reachDistance: d };
      },
    }),
    workPose: () => ({ feet: { ...bot.entity.position }, width: 0.6, height: 1.8, eyeHeight: 1.62 }),
    worldQuery: { sectionRev: 1, localSectionRev: () => 1, clear: noop },
    telemetryData: { lastTickAt: null, tickDeltas: [], blockPackets: 0, inventoryPackets: 0, lastWorldTime: null, serverTpsSamples: [] },
    eventBridge: { resetSessionState: (raw, mode, opts) => resetDriverSessionState(driver, windowTransport, raw, mode, opts) },
    containerMemory: { clearEpoch: noop },
    _emitReadinessIfChanged: noop, _releaseActiveHold: () => true, _releaseControlKeysOnly: noop,
    _cancelSmoothGaze: noop, _createGeometrySetFacade: () => ({}), _navigationTimingCtx: () => ({}),
    closeWindowSafely: () => true, releaseControlKeys: () => true,
    track: (p) => { const t = Promise.resolve(p); driver.pending.add(t); const del = () => driver.pending.delete(t); t.then(del, del); return t; },
    operation: (...a) => driverOperation(driver, ...a), stopControls: () => driverStopControls(driver),
    v5Move: (a, c) => executeMove(driver, a, c),
    runNavigation: (_g, _s, op) => {
      navDeferred = Promise.withResolvers();
      op.signal?.addEventListener('abort', () => navDeferred?.resolve({ reached: false, pos: { ...bot.entity.position }, edits: { broken: 0, placed: 0 }, reason: 'interrupted', dispatched: false, inputsSent: 0 }), { once: true });
      return navDeferred.promise;
    },
    activeLeash: () => stack.resolveActiveLeash({ profile: 'local', dimension: driver.dimension(), epoch: driver.epoch, stopGeneration: stopLatch.stopGeneration }),
    recentAttackers: (s, b, n) => observer.recentAttackers(s, b, n), droppedItems: () => [], itemCooldownRemainingMs: () => 0,
    ownAirSupply: () => oxygenLevel * 15, ownOxygenLevel: () => oxygenLevel, authoritativeItems: () => (armed ? [sword] : []),
    snapshot: () => ({ pos: { ...bot.entity.position }, dimension: driver.dimension(), health: bot.health, food: bot.food, inventory: {}, equipment: {} }),
    _sampleReflexMotion: (m) => observer.sampleReflexMotion(m), vitalExits: (m, h, b) => observer.vitalExits(m, h, b),
    reflexContext: (id, a, c) => observer.reflexContext(id, a, c), canPreemptCombatTarget: (i) => observer.canPreemptCombatTarget(i),
    resampleReflex: (i, c) => observer.resampleReflex(i, c), hasActiveHazard: (h) => observer.hasActiveHazard(h),
    recordForegroundAnchor: (...a) => observer.recordForegroundAnchor(...a), foregroundAnchors: (...a) => observer.foregroundAnchors(...a),
  });

  const windowTransport = new WindowTransport(driver);
  const session = resetDriverSessionState(driver, windowTransport, {
    bot, controller: new AbortController(), removers: [], damageTracker: new DamageWindowTracker(),
  }, 'connect');
  session.gate = { done: true, resolve: noop, reject: noop, promise: Promise.resolve() };
  session.dimension = 'overworld';
  session.airSupply = oxygenLevel * 15;
  session.ownOxygenLevel = oxygenLevel;
  const now = Date.now();
  session.attackers.set(20, { at: now, entity: hostile });
  session.lastDamageEventAt = now;
  session.damageTracker.recordSample(20, 0, now - 200);
  session.damageTracker.recordSample(hp < 20 ? hp : 18, 0, now - 100, 20, 'mob_attack');
  driver.session = session;

  const observer = new DriverReflexObserver(driver);
  driver.reflexObserver = observer;
  const adapter = new MineflayerAdapter();
  adapter.epoch = 1;
  adapter.driver = driver;
  const arbiter = new ActionArbiter(adapter);
  driver._hostArbiter = arbiter;

  const observe = (at = Date.now()) => {
    const emitted = [];
    observer.observeReflex(session, bot, at, (ev, data) => emitted.push({ ev, data }), { forceEval: true });
    return emitted.find((e) => e.ev === 'reflex')?.data ?? null;
  };
  const startMove = (lease, args) => arbiter.execute(lease, true, (ctx) => adapter.execute('mc.move', { route: 'safe', ...args }, ctx));
  const finishNav = (res = { reached: true, pos: { ...bot.entity.position }, edits: { broken: 0, placed: 0 }, effects: FX.CONFIRMED }) => navDeferred?.resolve(res);
  const failNav = (err = new Error('nav_failed')) => navDeferred?.reject(err);

  return { bot, hostile, driver, session, observer, adapter, arbiter, stack, stopLatch, observe, startMove, finishNav, failNav };
}

test('Ticket #35.1: explicit foreground awayFrom/surface moves defer ordinary defense in BOTH observeReflex and resampleReflex, while ordinary moves, dig anchors, and pickup history never do', async () => {
  const rig = createRetreatRig({ zombieDist: 5, hp: 18, armed: true });
  const fgLease = rig.arbiter.acquire('job-retreat', 1, AUTONOMY_TIERS.COGNITIVE_TASK);

  const retreatMove = rig.startMove(fgLease, { awayFrom: AWAY, distance: 8 });
  await tick();
  assert.equal(rig.observe(), null, 'observeReflex must defer ordinary defense during active awayFrom retreat');
  assert.equal(rig.observer.resampleReflex({ targetId: 20 }), null, 'resampleReflex must read the same active retreat evidence');

  rig.finishNav();
  await retreatMove;
  assert.equal(rig.observe(Date.now() + 2000)?.tier, AUTONOMY_TIERS.COMBAT_DEFENSE, 'observeReflex restores normal defense immediately after completion');
  assert.equal(rig.observer.resampleReflex({ targetId: 20 })?.tier, AUTONOMY_TIERS.COMBAT_DEFENSE);

  const surfaceMove = rig.startMove(fgLease, { surface: true });
  await tick();
  assert.equal(rig.observe(Date.now() + 4000), null, 'observeReflex defers ordinary defense during explicit surface retreat');
  assert.equal(rig.observer.resampleReflex({ targetId: 20 }), null);
  rig.finishNav();
  await surfaceMove;

  // Low-HP unarmed: AutonomyStack combat_escape_encounter synthesis must also defer (>2.5m)
  const lowRig = createRetreatRig({ zombieDist: 5, hp: 8, armed: false });
  const lowLease = lowRig.arbiter.acquire('job-lowhp', 1, AUTONOMY_TIERS.COGNITIVE_TASK);
  const lowMove = lowRig.startMove(lowLease, { awayFrom: AWAY, distance: 8 });
  await tick();
  assert.equal(lowRig.observe(), null, 'low-HP unarmed retreat must not be hijacked by combat_escape_encounter at >2.5m');
  assert.equal(lowRig.observer.resampleReflex({ targetId: 20 }), null);
  lowRig.finishNav();
  await lowMove;
  lowRig.arbiter.release(lowLease);

  // Ordinary move to home + recent dig anchor (15s TTL) + legacy kind='escape' anchor + pickup history -> NEVER retreat
  rig.observer.recordForegroundAnchor(rig.session, rig.bot, { targetPos: { x: 1, y: 64, z: 0 }, itemNames: ['cobblestone'] });
  rig.session.foregroundAnchors.push({
    pos: { x: 0.5, y: 64, z: 0.5 }, targetPos: { x: 2, y: 64, z: 0 }, itemNames: new Set(['iron_ore']),
    provisional: false, kind: 'escape', at: Date.now(), epoch: 1, stopGeneration: 0,
  });
  rig.session.attributedDrops.set(999, rig.session.foregroundAnchors[0]);
  rig.session.collectedBySelf.set(999, { item: 'iron_ore', at: Date.now() });

  const homeMove = rig.startMove(fgLease, { to: HOME });
  await tick();
  assert.equal(rig.observe(Date.now() + 6000)?.tier, AUTONOMY_TIERS.COMBAT_DEFENSE, 'ordinary move to home + dig anchor + pickup history must NOT be treated as retreat');
  assert.equal(rig.observer.resampleReflex({ targetId: 20 })?.tier, AUTONOMY_TIERS.COMBAT_DEFENSE);
  rig.finishNav();
  await homeMove;
  rig.arbiter.release(fgLease);
});

test('Ticket #35.2: reflex overlaying top activeWrite never hides foreground retreat, and late cleanup of an older action never clears a newer retreat', async () => {
  const rig = createRetreatRig({ zombieDist: 5, hp: 18, armed: true });
  const fgLease = rig.arbiter.acquire('job-overlay', 1, AUTONOMY_TIERS.COGNITIVE_TASK);

  const fgMove = rig.startMove(fgLease, { awayFrom: AWAY, distance: 8 });
  await tick();

  const reflexGate = Promise.withResolvers();
  const overlayOp = rig.driver.operation({ isReflex: true, tier: AUTONOMY_TIERS.BODY_MAINTENANCE, epoch: 1, stopGeneration: 0 }, () => reflexGate.promise);
  await tick();
  assert.notEqual(rig.session.activeWrite?.tier, AUTONOMY_TIERS.COGNITIVE_TASK);
  assert.equal(rig.observe(), null, 'observeReflex still sees active foreground retreat under reflex overlay');
  assert.equal(rig.observer.resampleReflex({ targetId: 20 }), null);

  reflexGate.resolve({ ok: true });
  await overlayOp;
  rig.finishNav();
  await fgMove;
  rig.arbiter.release(fgLease);

  // Older retreat A settles LATE after newer retreat B has started
  const oldGate = Promise.withResolvers(), newGate = Promise.withResolvers();
  const oldAc = new AbortController(), newAc = new AbortController();
  const oldOp = rig.driver.operation({ epoch: 1, stopGeneration: 0, tier: AUTONOMY_TIERS.COGNITIVE_TASK, signal: oldAc.signal, foregroundRetreat: 'escape' }, () => oldGate.promise);
  await tick();
  oldAc.abort(new Error('old_aborted'));
  const newOp = rig.driver.operation({ epoch: 1, stopGeneration: 0, tier: AUTONOMY_TIERS.COGNITIVE_TASK, signal: newAc.signal, foregroundRetreat: 'escape' }, () => newGate.promise);
  await tick();
  oldGate.resolve({ status: 'blocked' });
  await oldOp.catch(noop);

  assert.equal(rig.observe(Date.now() + 2000), null, 'late cleanup of older retreat A must NOT clear newer retreat B');
  assert.equal(rig.observer.resampleReflex({ targetId: 20 }), null);
  newGate.resolve({ status: 'ok' });
  await newOp;
  assert.equal(rig.observe(Date.now() + 4000)?.tier, AUTONOMY_TIERS.COMBAT_DEFENSE);
});

test('Ticket #35.3: lifecycle exits (failure, owner soft-yield, explicit stop, preemption, dimension change, reconnect/epoch) immediately clear retreat intent', async () => {
  const startActive = async (jobId) => {
    const rig = createRetreatRig();
    const lease = rig.arbiter.acquire(jobId, 1, AUTONOMY_TIERS.COGNITIVE_TASK);
    const p = rig.startMove(lease, { awayFrom: AWAY, distance: 8 });
    await tick();
    assert.equal(rig.observe(), null);
    return { rig, lease, p };
  };
  const resetGateAndAttacker = (rig) => {
    rig.session.gate = { done: true, resolve: noop, reject: noop, promise: Promise.resolve() };
    rig.session.attackers.set(20, { at: Date.now(), entity: rig.hostile });
  };

  // Failure
  { const { rig, lease, p } = await startActive('job-fail'); rig.failNav(new Error('path_failed')); await assert.rejects(p); assert.equal(rig.observe(Date.now() + 2000)?.tier, AUTONOMY_TIERS.COMBAT_DEFENSE); rig.arbiter.release(lease); }
  // Owner soft-yield (clears immediately before nav settles)
  { const { rig, lease, p } = await startActive('job-yield'); const job = { lease }; new JobQueueManager({ active: job }, { arbiter: rig.arbiter }).requestOwnerSoftYield(job, { seq: 11 }); assert.equal(rig.observe(Date.now() + 2000)?.tier, AUTONOMY_TIERS.COMBAT_DEFENSE); assert.equal(rig.observer.resampleReflex({ targetId: 20 })?.tier, AUTONOMY_TIERS.COMBAT_DEFENSE); rig.finishNav(); await p; rig.arbiter.release(lease); }
  // Explicit stop + stop-lock preserved
  { const { rig, lease, p } = await startActive('job-stop'); setDriverStopGeneration(rig.driver, 1, Date.now()); await rig.driver.stopControls(); await p.catch(noop); assert.equal(rig.observer.activeForegroundRetreat(), null); assert.equal(rig.stopLatch.halted, true); await rig.arbiter.revoke(lease, { reason: REVOKE_REASONS.STOPPED }); }
  // Preemption
  { const { rig, lease, p } = await startActive('job-preempt'); await rig.arbiter.suspend(lease, { reason: REVOKE_REASONS.PREEMPTED }); assert.equal(rig.observe(Date.now() + 2000)?.tier, AUTONOMY_TIERS.COMBAT_DEFENSE); assert.equal(rig.observer.resampleReflex({ targetId: 20 })?.tier, AUTONOMY_TIERS.COMBAT_DEFENSE); await rig.arbiter.revoke(lease, { reason: REVOKE_REASONS.PREEMPTED }); await p.catch(noop); }
  // Dimension change
  { const { rig, lease, p } = await startActive('job-dim'); rig.bot.game.dimension = 'the_nether'; assert.equal(rig.observe(Date.now() + 2000)?.tier, AUTONOMY_TIERS.COMBAT_DEFENSE); rig.driver.eventBridge.resetSessionState(rig.session, 'respawn', { dimension: 'the_nether' }); resetGateAndAttacker(rig); assert.equal(rig.observer.resampleReflex({ targetId: 20 })?.tier, AUTONOMY_TIERS.COMBAT_DEFENSE); rig.finishNav(); await p.catch(noop); rig.arbiter.release(lease); }
  // Reconnect / epoch change
  { const { rig, lease, p } = await startActive('job-epoch'); setDriverEpoch(rig.driver, 2); rig.adapter.epoch = 2; resetGateAndAttacker(rig); assert.equal(rig.observe(Date.now() + 2000)?.tier, AUTONOMY_TIERS.COMBAT_DEFENSE); assert.equal(rig.observer.resampleReflex({ targetId: 20 })?.tier, AUTONOMY_TIERS.COMBAT_DEFENSE); rig.finishNav(); await p.catch(noop); await rig.arbiter.revoke(lease, { reason: REVOKE_REASONS.STALE }); }
});

test('Ticket #35.4: arbitration & control authority — travel(retreat_home) holds authority vs ordinary threat >2.5m, unmarked travel/free-text yield, fatal/drowning/creeper/<=2.5m still take over', async () => {
  async function runPlaybookCase({ invocation, ...rigOpts }) {
    const rig = createRetreatRig(rigOpts);
    const executedReflexes = [];
    const origExec = rig.adapter.execute.bind(rig.adapter);
    rig.adapter.execute = (id, raw, ctx) => (ctx?.isReflex
      ? (executedReflexes.push({ id, tier: ctx.tier, hazard: ctx.reflexHazard }), Promise.resolve({ status: 'ok', reached: true, vitalOutcome: 'escaped', effects: FX.CONFIRMED }))
      : origExec(id, raw, ctx));
    let suspendCalls = 0;
    const origSuspend = rig.arbiter.suspend.bind(rig.arbiter);
    rig.arbiter.suspend = (...args) => { suspendCalls++; return origSuspend(...args); };

    const fgLease = rig.arbiter.acquire('job-travel', 1, AUTONOMY_TIERS.COGNITIVE_TASK);
    const job = { id: 'job-travel', lease: fgLease, stopping: false, yieldRequested: false, synced: false, startedAt: Date.now() };
    const jobFinished = Promise.withResolvers();
    let dispatchRef = null;
    const startHandle = (d) => { dispatchRef = d; return { done: jobFinished.promise, stop: () => jobFinished.resolve({ state: J.STOPPED, effects: FX.CONFIRMED }) }; };
    const commonHost = {
      arbiter: rig.arbiter, stopLatch: rig.stopLatch, events: { append: noop, emit: noop }, trace: { record: noop },
      metrics: { recordBackoffSuppression: noop, recordReflex: noop, recordCapability: noop, recordPhase: noop, recordNavigationDiagnostics: noop, recordJob: noop, recordRunnerPhases: noop, recordMission: noop, recordForegroundStep: noop },
      ownerChat: { recordYield: noop, handlePostCombat: noop, observeCurrentBiome: noop, handleLowHpClutch: noop, flushDeferredMoment: noop, canSpeak: () => true, recordSpeech: noop },
      getBody: () => rig.adapter, getEpoch: () => rig.driver.epoch, getState: () => 'ready', getProfile: () => 'local',
      getProfileMeta: () => ({}), profileHints: () => ({}), recordPhase: noop, setHandoverSince: noop, finalizeCombatTrack: noop,
    };
    const orchestrator = new ReflexOrchestrator({
      ...commonHost, getActiveJob: () => job, isForegroundReserved: () => true,
      setCombatTrack: noop, getCombatTrack: () => null, wakeAdmissionWaiters: noop, onReflexDispatch: noop,
      cancelJob: async (j, opts) => { j.stopping = true; if (j.lease) await rig.arbiter.revoke(j.lease, opts); },
      reflex: { stack: rig.stack, recordReflexOutcome: (e) => rig.adapter.recordReflexOutcome(e) },
    });
    const host = {
      ...commonHost, ready: noop, resumeAutonomy: noop, clearWorkAndReturnIntent: noop,
      isReflexTransition: () => false, hasActiveReflex: () => false, drainOrphanedQueuedReflex: noop, drainQueue: noop,
      isClosed: () => false, isDisconnecting: () => false, activeWorldKey: () => 'local', projectManager: { updateTurnState: noop },
      tacticalFrame: () => null, setWorkAnchor: noop, compactRuntimeSnapshot: () => ({}), getPlaybookOverrideDir: () => undefined,
      missionSupervisor: { start: (_inv, opts) => startHandle(opts.dispatch) },
      getRunner: () => ({ start: (_code, dispatch) => startHandle(dispatch) }),
    };

    const jobDone = runJobExecution({ bodyReadiness: 'ready/available', bodyReadinessReason: null }, host, job, invocation, fgLease, 10, null, (_j, r) => r);
    const movePromise = dispatchRef('mc.move', { to: HOME, route: 'safe' }, {});
    movePromise.catch(noop);
    await tick();

    try {
      const emittedProposal = rig.observe();
      const canPreempt = rig.observer.canPreemptCombatTarget({ targetId: 20, reason: 'combat_defense' });
      await orchestrator.runReflex(emittedProposal ?? {
        tier: AUTONOMY_TIERS.COMBAT_DEFENSE, id: 'mc.attack', args: { entityId: 20, target: 'zombie', mode: 'melee' },
        targetId: 20, reason: 'combat_defense', epoch: 1, stopGeneration: 0, sampleAt: Date.now(),
      });
      return {
        emittedProposal, canPreempt, suspendCalls, executedReflexes,
        leaseOwnerAfterReflex: rig.arbiter.lease?.jobId ?? null, fgLeaseRevoked: fgLease.revoked,
      };
    } finally {
      rig.finishNav();
      await movePromise.catch(noop);
      jobFinished.resolve({ state: J.OK, effects: FX.CONFIRMED });
      await jobDone.catch(noop);
    }
  }

  const retreatInv = { mode: 'playbook', playbook: 'travel', params: { intent: 'retreat_home', to: HOME } };

  const retreatRes = await runPlaybookCase({ invocation: retreatInv, zombieDist: 5 });
  assert.equal(retreatRes.emittedProposal, null);
  assert.equal(retreatRes.canPreempt.allowed, false);
  assert.equal(retreatRes.suspendCalls, 0);
  assert.equal(retreatRes.executedReflexes.length, 0);
  assert.equal(retreatRes.leaseOwnerAfterReflex, 'job-travel');

  const plainRes = await runPlaybookCase({ invocation: { mode: 'playbook', playbook: 'travel', params: { to: HOME } }, zombieDist: 5 });
  assert.equal(plainRes.emittedProposal?.tier, AUTONOMY_TIERS.COMBAT_DEFENSE);
  assert.equal(plainRes.suspendCalls, 1);

  const freeTextRes = await runPlaybookCase({ invocation: { mode: 'code', code: 'await mc.move({ to: { x: 40, y: 64, z: 0 } })', intent: 'retreat_home 撤退回家' }, zombieDist: 5 });
  assert.equal(freeTextRes.emittedProposal?.tier, AUTONOMY_TIERS.COMBAT_DEFENSE);
  assert.equal(freeTextRes.suspendCalls, 1);

  const lavaRes = await runPlaybookCase({ invocation: retreatInv, zombieDist: 5, lavaAtFeet: true });
  assert.equal(lavaRes.emittedProposal?.tier, AUTONOMY_TIERS.VITAL_ESCAPE);
  assert.equal(lavaRes.fgLeaseRevoked, true);
  assert.equal(lavaRes.executedReflexes[0]?.tier, AUTONOMY_TIERS.VITAL_ESCAPE);

  const drownRes = await runPlaybookCase({ invocation: retreatInv, zombieDist: 5, waterAtEye: true, oxygenLevel: 2 });
  assert.equal(drownRes.emittedProposal?.tier, AUTONOMY_TIERS.VITAL_ESCAPE);
  assert.equal(drownRes.emittedProposal?.hazard, 'drowning');
  assert.equal(drownRes.fgLeaseRevoked, true);

  const closeRes = await runPlaybookCase({ invocation: retreatInv, zombieDist: 2.0 });
  assert.equal(closeRes.emittedProposal?.tier, AUTONOMY_TIERS.COMBAT_DEFENSE);
  assert.equal(closeRes.suspendCalls, 1);

  const creeperRes = await runPlaybookCase({ invocation: retreatInv, zombieDist: 4.0, zombieName: 'creeper', zombieFusing: true });
  assert.ok(creeperRes.emittedProposal && (creeperRes.emittedProposal.tier === AUTONOMY_TIERS.THREAT_RESPONSE || creeperRes.emittedProposal.tier === AUTONOMY_TIERS.COMBAT_DEFENSE));
  assert.equal(creeperRes.suspendCalls, 1);
});

test('Ticket #35.5: PlanRunner scopes travel(intent="retreat_home") strictly to that step and clears before the next step', async () => {
  const rig = createRetreatRig({ zombieDist: 5 });
  const fgLease = rig.arbiter.acquire('plan-job', 1, AUTONOMY_TIERS.COGNITIVE_TASK);
  fgLease.stopGeneration = 0;
  const step1Gate = Promise.withResolvers(), step2Gate = Promise.withResolvers();
  const observed = [];
  let stepNum = 0;

  const plan = {
    id: 'plan-retreat-1', rev: 1, jobId: 'plan-job', state: 'running', effects: FX.CONFIRMED,
    steps: [
      { id: 's1', mode: 'playbook', playbook: 'travel', params: { intent: 'retreat_home', to: HOME } },
      { id: 's2', mode: 'playbook', playbook: 'travel', params: { to: { x: 10, y: 64, z: 0 } } },
    ],
    next: 0, retry: null, activeIndex: null, current: null, outputs: new Map(), blocker: null, silent: false,
    budget: { wallMs: 60_000, writeCalls: 100, readCalls: 100, usedWriteCalls: 0, usedReadCalls: 0 },
    deadlineMono: performance.now() + 60_000,
  };
  const job = { id: 'plan-job', plan, lease: fgLease, stopping: false, yieldRequested: false };
  const runner = new PlanRunner({ plans: new Map(), jobQueue: [], queuePaused: false, active: null }, {
    getBody: () => rig.adapter, getEpoch: () => 1, getState: () => 'ready', getRunner: () => ({}),
    getPlaybookOverrideDir: () => undefined, arbiter: rig.arbiter, events: { append: noop },
    metrics: { recordForegroundStep: noop, recordRunnerPhases: noop },
    memoryStore: { clearStall: noop, recordStall: () => ({}) }, activeWorldKey: () => 'local',
    recordPhase: noop, startJob: () => job, removeQueuedAt: noop,
    missionSupervisor: {
      start: (_inv, opts) => {
        const cur = ++stepNum;
        return {
          done: (async () => {
            observed.push({ step: cur, activeRetreat: rig.observer.activeForegroundRetreat(), obs: rig.observe(Date.now() + cur * 2000) });
            await (cur === 1 ? step1Gate.promise : step2Gate.promise);
            opts.onVerified?.();
            return { state: J.OK, effects: FX.CONFIRMED, returned: { status: 'ok' } };
          })(),
          stop: noop,
        };
      },
    },
  });

  const runPromise = runner.runPlan(job, async () => ({ status: 'ok' }), () => null, noop);
  await tick();
  step1Gate.resolve();
  await new Promise((r) => setTimeout(r, 15));
  step2Gate.resolve();
  await runPromise;
  rig.arbiter.release(fgLease);

  assert.equal(observed.length, 2);
  assert.equal(observed[0].activeRetreat, 'retreat_home');
  assert.equal(observed[0].obs, null);
  assert.equal(observed[1].activeRetreat, null);
  assert.equal(observed[1].obs?.tier, AUTONOMY_TIERS.COMBAT_DEFENSE);
});
