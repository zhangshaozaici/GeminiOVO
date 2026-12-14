import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import minecraftData from 'minecraft-data';
import { MineflayerAdapter } from '#dist/body/mineflayer-adapter.js';
import { driverOperation } from '#dist/body/driver/driver-actions.js';
import { runDriverNavigation } from '#dist/body/driver/driver-nav-host.js';
import { executeMove } from '#dist/body/v5/move-executor.js';
import { JourneyOrchestrator, TerrainView } from '#dist/body/navigation/index.js';
import { ActionArbiter } from '#dist/daemon/action-arbiter.js';
import { DaemonCore } from '#dist/daemon/index.js';
import { JobQueueManager } from '#dist/daemon/job-queue-manager.js';
import { ContractError, EFFECT_CERTAINTY as FX, ERROR_CODES as E } from '#dist/contracts/index.js';
import { OwnerRegistry } from '#dist/policy/index.js';
import { FakeBodyAdapter } from '../../dist-test/fake-body-adapter.js';

const data = minecraftData('1.20.1');
const start = { x: 0.5, y: 32, z: 0.5 };
const far = { x: 100, y: 32, z: 0 };

// A dry, open column below sea level. Only the world and bot I/O are simulated.
function journeyRig({ yieldAtStart = false, yieldAsyncOnFirstLeg = false, runNavigationOverride = null } = {}) {
  const legs = [];
  const legEntries = [];
  let inputs = 0;
  let clears = 0;
  const blockAt = p => {
    const solid = p.y < start.y;
    const name = solid ? 'stone' : 'air';
    return {
      name, position: { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) },
      stateId: data.blocksByName[name].defaultState, diggable: solid,
      boundingBox: solid ? 'block' : 'empty', shapes: solid ? [[0, 0, 0, 1, 1, 1]] : [], properties: {},
    };
  };
  const bot = Object.assign(new EventEmitter(), {
    entity: { position: { ...start }, velocity: { x: 0, y: 0, z: 0 }, onGround: true, width: 0.6, height: 1.8, eyeHeight: 1.62 },
    game: { dimension: 'overworld' }, health: 20, entities: {},
    clearControlStates() { clears++; }, setControlState(_key, on) { if (on) inputs++; }, async look() {},
  });
  const driver = Object.assign(new EventEmitter(), {
    epoch: 1, dimension: () => 'overworld', blockAt, observedBlock: blockAt,
    isFullBlock: name => name === 'stone', toolSnapshot: () => ({ usableTools: [] }),
    authoritativeCount: () => 0, verifier: { isWriteLocked: () => false, isUncertain: () => false },
    bot, session: { bot, writeGeneration: 0, tactical: {} },
    controls: new AbortController(), ledger: { item: () => null },
    _cancelSmoothGaze() {}, track: p => p, _navigationTimingCtx: () => ({}),
    terrain: () => terrain, _navigationHost: () => host,
    operation: (...args) => driverOperation(driver, ...args),
    v5Move: (...args) => executeMove(driver, ...args),
    runNavigation(goal, spec, op) {
      legs.push(goal.kind);
      legEntries.push({ kind: goal.kind, softYielded: Boolean(op.softYieldSignal?.aborted) });
      if (runNavigationOverride) return runNavigationOverride({ goal, spec, op, legIndex: legs.length - 1, queue, job, bot });
      if (yieldAtStart && legs.length === 1) queue.requestOwnerSoftYield(job, { seq: 42 });
      if (yieldAsyncOnFirstLeg && legs.length === 1) setImmediate(() => queue.requestOwnerSoftYield(job, { seq: 43 }));
      return runDriverNavigation(driver, goal, spec, op);
    },
  });
  const terrain = new TerrainView(driver);
  const host = { ...driver, body: driver, bot, terrain, now: () => performance.now(),
    controls: { control() {}, clear() {} }, worldQuery: { sectionRev: 1 }, data };
  const adapter = new MineflayerAdapter();
  adapter.epoch = 1;
  adapter.driver = driver;
  const arbiter = new ActionArbiter(adapter);
  const lease = arbiter.acquire('journey', 1);
  const job = { lease };
  const queue = new JobQueueManager({ active: job }, { arbiter });
  const move = args => arbiter.execute(lease, true, ctx => adapter.execute(
    'mc.move', { route: 'safe', timeoutMs: 1000, ...args }, ctx));
  return { move, legs, legEntries, lease, queue, job, getStats: () => ({ inputs, clears }) };
}

test('owner yield during a long move stops after the current leg without hard cancellation', async () => {
  for (const mode of [{ yieldAtStart: true }, { yieldAsyncOnFirstLeg: true }]) {
    const { move, legs, legEntries, lease, getStats } = journeyRig(mode);
    const result = await move({ to: far });
    assert.deepEqual([lease.signal.aborted, lease.softYieldSignal.aborted], [false, true]);
    assert.deepEqual([result.reason, result.dispatch, result.effects], ['interrupted', 'notSent', 'confirmed']);
    assert.equal(legs.length, 1);
    assert.equal(legEntries.filter(leg => leg.softYielded).length, 0);
    assert.equal(getStats().inputs, 0);
  }
});

test('a journey retries only an explicit reflex pause with no pending write, epoch change, or interruption', async () => {
  for (const [label, first, expected, hooks] of [
    ['explicit reflex pause (notSent)', { reason: 'paused_by_reflex', dispatch: 'notSent', effects: 'confirmed' }, 2],
    ['explicit reflex pause (minimal)', { reason: 'paused_by_reflex' }, 2],
    ['plain interrupted', { reason: 'interrupted' }, 1],
    ['pendingWrite with unknown', { reason: 'paused_by_reflex', pendingWrite: { id: 1 }, effects: 'unknown' }, 1],
    ['pendingWrite without effects', { reason: 'paused_by_reflex', pendingWrite: { id: 1 } }, 1],
    ['hasPendingMutation', { reason: 'paused_by_reflex', hasPendingMutation: true }, 1],
    ['dispatch inDoubt', { reason: 'paused_by_reflex', dispatch: 'inDoubt' }, 1],
    ['ambiguous sent without confirmation', { reason: 'paused_by_reflex', dispatch: 'sent' }, 1],
    ['explicit unknown effects', { reason: 'paused_by_reflex', effects: 'unknown' }, 1],
    ['unconfirmed cells', { reason: 'paused_by_reflex', unconfirmed: [{ x: 1, y: 32, z: 0 }] }, 1],
    ['write fence', { reason: 'paused_by_reflex', fenced: true }, 1],
    ['epoch change during reflex pause', { reason: 'paused_by_reflex', dispatch: 'notSent', effects: 'confirmed' }, 1, { bumpEpoch: true }],
    ['hard abort during reflex pause', { reason: 'paused_by_reflex', dispatch: 'notSent', effects: 'confirmed' }, 1, { hardAbort: true }],
    ['soft yield during reflex pause', { reason: 'paused_by_reflex', dispatch: 'notSent', effects: 'confirmed' }, 1, { softYield: true }],
  ]) {
    let calls = 0;
    let epoch = 1;
    const hardAc = new AbortController();
    const softAc = new AbortController();
    const trip = new JourneyOrchestrator({
      getPos: () => start,
      getEpoch: () => epoch,
      runLeg: async () => {
        calls++;
        if (calls === 1) {
          if (hooks?.bumpEpoch) epoch = 2;
          if (hooks?.hardAbort) hardAc.abort();
          if (hooks?.softYield) softAc.abort();
          return first;
        }
        return { reached: true };
      },
    });
    const result = await trip.execute({ to: start }, { epoch: 1, signal: hardAc.signal, softYieldSignal: softAc.signal });
    assert.equal(calls, expected, label);
    if (first.pendingWrite || first.hasPendingMutation || first.dispatch === 'inDoubt' || first.dispatch === 'sent' ||
        first.effects === 'unknown' || first.unconfirmed || first.fenced) {
      assert.equal(result.effects, 'unknown', label);
    }
    if (hooks?.bumpEpoch || hooks?.hardAbort || hooks?.softYield) {
      assert.equal(result.reason, 'interrupted', label);
    }
  }
});

test('explicit reflex pause retries stay within original pause count, edit budget, and time budget', async () => {
  // 1. Confirmed partial edits before reflex pause reduce remaining maxBreak/maxPlace on retry.
  const seenBudgets = [];
  let retryCalls = 0;
  const budgeted = new JourneyOrchestrator({
    getPos: () => start,
    runLeg: async (legArgs) => {
      seenBudgets.push({ maxBreak: legArgs.maxBreak, maxPlace: legArgs.maxPlace });
      retryCalls++;
      if (retryCalls === 1) {
        return {
          reached: false, reason: 'paused_by_reflex', dispatch: 'sent', effects: 'partial',
          edits: { broken: 2, placed: 1, opened: 1 },
        };
      }
      return { reached: true, edits: { broken: 1, placed: 1, opened: 2 } };
    },
  });
  const okRes = await budgeted.execute({ to: start, route: 'wilderness', maxBreak: 3, maxPlace: 2 });
  assert.equal(retryCalls, 2);
  assert.deepEqual(seenBudgets, [{ maxBreak: 3, maxPlace: 2 }, { maxBreak: 1, maxPlace: 1 }]);
  assert.deepEqual(okRes.edits, { broken: 3, placed: 2, opened: 3 });
  assert.equal(okRes.effects, 'confirmed');

  // 2. Exceeding MAX_REFLEX_PAUSES (8 retries -> 9 total calls) stops and preserves prior edits as partial.
  let pauseCalls = 0;
  const capped = new JourneyOrchestrator({
    getPos: () => start,
    runLeg: async () => {
      pauseCalls++;
      if (pauseCalls === 1) {
        return { reached: false, reason: 'paused_by_reflex', dispatch: 'sent', effects: 'partial', edits: { broken: 1, placed: 1, opened: 1 } };
      }
      return { reached: false, reason: 'paused_by_reflex', dispatch: 'notSent', effects: 'confirmed', edits: { broken: 0, placed: 0, opened: 0 } };
    },
  });
  const cappedRes = await capped.execute({ to: start, route: 'wilderness', maxBreak: 5, maxPlace: 5 });
  assert.equal(pauseCalls, 9);
  assert.equal(cappedRes.reached, false);
  assert.equal(cappedRes.reason, 'paused_by_reflex');
  assert.deepEqual(cappedRes.edits, { broken: 1, placed: 1, opened: 1 });
  assert.equal(cappedRes.effects, 'partial');

  // 3. Non-paused time budget still limits subsequent legs with move_timeout.
  let clock = 0;
  let timeCalls = 0;
  let pos = { ...start };
  const timed = new JourneyOrchestrator({
    getPos: () => pos,
    now: () => clock,
    runLeg: async () => {
      timeCalls++;
      if (timeCalls === 1) {
        clock += 1500;
        pos = { x: 50, y: 32, z: 0 };
        return { reached: true, pos, edits: { broken: 1, placed: 0, opened: 1 } };
      }
      return { reached: true, pos: far };
    },
  });
  const timedRes = await timed.execute({ to: far, timeoutMs: 2000 });
  assert.equal(timeCalls, 1);
  assert.equal(timedRes.reason, 'move_timeout');
  assert.equal(timedRes.effects, 'partial');
  assert.deepEqual(timedRes.edits, { broken: 1, placed: 0, opened: 1 });
});

test('owner yield at a relay boundary preserves broken/placed/opened counts without loss or doubling', async () => {
  // 1. Through real queue soft-yield, arbiter, move validation, and move-executor at leg 1 -> leg 2 boundary.
  const boundaryRig = journeyRig({
    runNavigationOverride: async ({ legIndex, queue, job, bot }) => {
      assert.equal(legIndex, 0);
      bot.entity.position = { x: 50.5, y: 32, z: 0.5 };
      queue.requestOwnerSoftYield(job, { seq: 77 });
      return {
        reached: true,
        effects: 'confirmed',
        pos: { x: 50.5, y: 32, z: 0.5 },
        edits: { broken: 2, placed: 1, opened: 3 },
      };
    },
  });
  const boundaryRes = await boundaryRig.move({ to: far, route: 'wilderness', maxBreak: 6, maxPlace: 4, timeoutMs: 5000 });
  assert.deepEqual([boundaryRig.lease.signal.aborted, boundaryRig.lease.softYieldSignal.aborted], [false, true]);
  assert.equal(boundaryRig.legs.length, 1);
  assert.equal(boundaryRes.reached, false);
  assert.equal(boundaryRes.status, 'partial');
  assert.equal(boundaryRes.reason, 'interrupted');
  assert.equal(boundaryRes.effects, 'partial');
  assert.deepEqual(boundaryRes.edits, { broken: 2, placed: 1, opened: 3 });

  // 2. Leg 1 completes edits, then leg 2 yields dry mid-leg: edits stay exact and effects remain partial.
  const secondLegRig = journeyRig({
    runNavigationOverride: async ({ legIndex, queue, job, bot }) => {
      if (legIndex === 0) {
        bot.entity.position = { x: 50.5, y: 32, z: 0.5 };
        return {
          reached: true,
          effects: 'confirmed',
          pos: { x: 50.5, y: 32, z: 0.5 },
          edits: { broken: 2, placed: 1, opened: 3 },
        };
      }
      queue.requestOwnerSoftYield(job, { seq: 78 });
      return {
        reached: false,
        reason: 'interrupted',
        effects: 'confirmed',
        pos: { x: 50.5, y: 32, z: 0.5 },
        edits: { broken: 0, placed: 0, opened: 0 },
      };
    },
  });
  const secondLegRes = await secondLegRig.move({ to: far, route: 'wilderness', maxBreak: 6, maxPlace: 4, timeoutMs: 5000 });
  assert.equal(secondLegRig.legs.length, 2);
  assert.equal(secondLegRes.reached, false);
  assert.equal(secondLegRes.status, 'partial');
  assert.equal(secondLegRes.reason, 'interrupted');
  assert.equal(secondLegRes.effects, 'partial');
  assert.deepEqual(secondLegRes.edits, { broken: 2, placed: 1, opened: 3 });

  // 3. Leg boundary soft-yield on a stagnant relay still reports interrupted (not no_progress) with exact edits.
  let calls2 = 0;
  const soft2 = new AbortController();
  const trip2 = new JourneyOrchestrator({
    getPos: () => start,
    runLeg: async () => {
      calls2++;
      if (calls2 === 3) soft2.abort();
      return {
        reached: true,
        pos: start,
        effects: 'confirmed',
        edits: calls2 === 1 ? { broken: 1, placed: 2, opened: 3 } : { broken: 0, placed: 0, opened: 0 },
      };
    },
  });
  const res2 = await trip2.execute({ to: far }, { softYieldSignal: soft2.signal });
  assert.equal(calls2, 3);
  assert.equal(res2.reason, 'interrupted');
  assert.equal(res2.effects, 'partial');
  assert.deepEqual(res2.edits, { broken: 1, placed: 2, opened: 3 });
});

test('open ground below sea level satisfies surface unless the caller sets a higher minimum', async () => {
  const { move, legs } = journeyRig();
  for (const surface of [true, {}, { minY: start.y }]) {
    const result = await move({ surface });
    assert.equal(result.reached, true, JSON.stringify(surface));
    assert.equal(result.timing.expanded, 0);
    assert.deepEqual(result.edits, { broken: 0, placed: 0, opened: 0 });
  }
  assert.deepEqual(legs, ['surface', 'surface', 'surface']);
  const relays = [];
  const trip = new JourneyOrchestrator({
    getPos: () => start,
    runLeg: async args => { relays.push(args); return { reached: false, reason: 'no_path' }; },
  });
  await trip.execute({ surface: { minY: 64 }, route: 'safe' });
  assert.ok(relays[0].level.y > start.y && relays[0].level.y <= 64);
  assert.deepEqual([relays[0].maxBreak, relays[0].maxPlace], [0, 0]);
});

test('owner casual chat does not interrupt active jobs, stranger commands are ignored, and explicit owner stop engages stop-lock', async (t) => {
  const body = new FakeBodyAdapter({ position: { x: 0.5, y: 64, z: 0.5 }, inventory: { wheat_seeds: 2 } });
  const core = new DaemonCore({
    body,
    owners: new OwnerRegistry({ owners: ['Alex'] }),
    tracePath: null,
    metricsPath: null,
    memoryDir: null,
    ambientChat: false,
    syncWaitMs: 20,
  });
  t.after(() => core.close());
  await core.call('connect', { profile: 'local' });

  const entered1 = Promise.withResolvers();
  const release1 = Promise.withResolvers();
  t.after(() => release1.resolve());
  const origExec = body.execute.bind(body);
  let callNum = 0;
  const entered2 = Promise.withResolvers();
  const release2 = Promise.withResolvers();
  t.after(() => release2.resolve());
  body.execute = async (id, args, ctx) => {
    if (id !== 'mc.use') return origExec(id, args, ctx);
    callNum++;
    if (callNum === 1) {
      entered1.resolve(ctx);
      await release1.promise;
      return { status: 'ok', effects: FX.CONFIRMED };
    }
    entered2.resolve(ctx);
    await Promise.race([
      release2.promise,
      new Promise((resolve) => ctx.signal.addEventListener('abort', resolve, { once: true })),
    ]);
    return { status: 'stopped', reason: 'interrupted', effects: FX.CONFIRMED, dispatch: 'notSent' };
  };

  // 1. Casual owner chat and untrusted stranger commands never soft-yield or halt an active job.
  const firstRun = core.call('run_script', { code: "await mc.use({ via: 'held' }); return 'done';", request_id: 'chat-ok-1' });
  const ctx1 = await entered1.promise;
  const job1 = core.active;
  body.playerChat('Alex', '今天天气真好呀');
  body.playerChat('Alex', '辛苦啦');
  body.playerChat('Griefer', '停手');
  body.playerChat('Griefer', '先别挖了，回家');
  assert.equal(Boolean(job1.yieldRequested), false);
  assert.equal(job1.stopping, false);
  assert.equal(ctx1.softYieldSignal.aborted, false);
  assert.equal(ctx1.signal.aborted, false);
  assert.equal(core.stopLatch.halted, false);
  release1.resolve();
  await firstRun;
  const done1 = await job1.done;
  assert.equal(done1.state, 'ok');
  assert.equal(done1.returned, 'done');

  // 2. Explicit owner stop phrase engages stop-lock, hard-aborts active lease, clears queued jobs, and blocks unacked starts.
  const secondRun = core.call('run_script', { code: "await mc.use({ via: 'held' });", request_id: 'halt-active' });
  const ctx2 = await entered2.promise;
  const job2 = core.active;
  await secondRun;
  const queued = await core.call('run_script', { code: 'return 1;', request_id: 'halt-queued', queue_mode: 'append' });
  assert.equal(queued.state, 'queued');

  const beforeStop = core.events.seq;
  body.playerChat('Alex', '停手');
  const stopEvent = core.events.read(beforeStop).events.find((e) => e.type === 'query' && e.owner_intent === 'stop');
  const haltEvent = core.events.read(beforeStop).events.find((e) => e.type === 'owner_halt');
  assert.ok(stopEvent, 'stop query event recorded');
  assert.ok(haltEvent && haltEvent.query_seq === stopEvent.seq, 'owner_halt event recorded');
  assert.equal(core.stopLatch.halted, true);
  assert.equal(core.stopLatch.haltOrigin, 'owner_chat');
  assert.equal(core.stopLatch.haltQuerySeq, stopEvent.seq);
  assert.equal(ctx2.signal.aborted, true);
  assert.equal(core.jobQueue.length, 0);
  const done2 = await job2.done;
  assert.equal(done2.state, 'stopped');

  // Stop-lock survives respawn and blocks unacknowledged run_script calls.
  core.stopLatch.onLifecycle('respawn');
  assert.equal(core.stopLatch.halted, true);
  await assert.rejects(
    core.call('run_script', { code: 'return 2;', request_id: 'blocked-after-halt' }),
    (err) => err instanceof ContractError && err.code === E.INTERRUPTED && err.details?.reason === 'owner_halt_unacknowledged' && err.details?.halt_query_seq === stopEvent.seq,
  );

  // Explicit acknowledgment via processed_after allows a subsequent script.
  const resumed = await core.call('run_script', { code: 'return 3;', request_id: 'acked-after-halt', processed_after: stopEvent.seq });
  const resumedDone = resumed.state === 'running' ? await core.jobs.get(resumed.job_id).done : resumed;
  assert.equal(resumedDone.state, 'ok');
  assert.equal(resumedDone.returned, 3);
});
