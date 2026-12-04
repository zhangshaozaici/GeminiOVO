import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { Vec3 } from 'vec3';

import { DaemonCore } from '../../dist/daemon/daemon-core.js';
import { RuntimeStateTracker } from '../../dist/daemon/runtime-state-tracker.js';
import { FakeBodyAdapter } from '../../dist/body/testing/fake-body-adapter.js';
import { createMineflayerDriver } from '../../dist/body/mineflayer-driver.js';
import { ERROR_CODES as E, EFFECT_CERTAINTY as FX, LIMITS } from '../../dist/contracts/index.js';

const require = createRequire(import.meta.url);
const mcData = require('minecraft-data')('1.20.1');
const Block = require('prismarine-block')('1.20.1');

function makeControlledRunner() {
  const launched = [];
  const runner = {
    start(code) {
      const d = Promise.withResolvers();
      const rec = { code, deferred: d, stopped: false };
      launched.push(rec);
      return {
        done: d.promise,
        stop() {
          rec.stopped = true;
          d.resolve({ state: 'stopped', effects: FX.CONFIRMED });
        },
      };
    },
  };
  return { runner, launched };
}

test('V6.1-B2: FIFO queue accepts up to 6 jobs, rejects 7th with BODY_BUSY, drains in order, and supports idempotent retry + targeted stop', async (t) => {
  const { runner, launched } = makeControlledRunner();
  const core = new DaemonCore({ body: new FakeBodyAdapter(), runner, syncWaitMs: 5 });
  t.after(() => core.close());
  await core.call('connect', { profile: 'local' });

  const first = await core.call('run_script', { code: 'job-0', request_id: 'q-0', intent: '任务0', reason: '先做0' });
  assert.equal(first.state, 'running');
  assert.equal(core.status().turn.intent, '任务0');

  const queued = [];
  for (let i = 1; i <= LIMITS.RUN_SCRIPT_MAX_QUEUE_DEPTH; i++) {
    const q = await core.call('run_script', { code: `job-${i}`, request_id: `q-${i}`, intent: `任务${i}` });
    assert.equal(q.state, 'queued');
    assert.equal(q.queue_pos, i);
    assert.equal(q.queue_len, i);
    queued.push(q);
  }
  // Queued jobs must NOT overwrite active job's intent
  assert.equal(core.status().turn.intent, '任务0');
  assert.equal(core.status().queue_len, 6);

  // 7th queued job rejects with BODY_BUSY
  await assert.rejects(
    core.call('run_script', { code: 'job-7', request_id: 'q-7' }),
    { code: E.BODY_BUSY }
  );

  // Idempotent retry on queued job returns immediately without syncWaitMs
  const retry2 = await core.call('run_script', { code: 'job-2', request_id: 'q-2', intent: '任务2' });
  assert.equal(retry2.state, 'queued');
  assert.equal(retry2.job_id, queued[1].job_id);
  assert.equal(retry2.queue_pos, 2);

  // status(job_id) reports queued state
  const st2 = await core.call('status', { job_id: queued[1].job_id });
  assert.equal(st2.state, 'queued');
  assert.equal(st2.queue_pos, 2);

  // Targeted stop removes queued job #2 without stopping active job #0
  const stopped2 = await core.call('stop', { job_id: queued[1].job_id });
  assert.equal(stopped2.state, 'stopped');
  assert.equal(core.active.id, first.job_id);
  assert.equal(core.status().queue_len, 5);

  // Clear remaining after #1 so we test FIFO handoff 0 -> 1 cleanly
  for (const item of queued.slice(2)) {
    await core.call('stop', { job_id: item.job_id });
  }
  assert.equal(core.status().queue_len, 1);

  // Finish job #0 -> job #1 launches automatically and atomically updates turn.intent to 任务1
  const done0 = core.jobs.get(first.job_id).done;
  launched[0].deferred.resolve({ state: 'ok', effects: FX.CONFIRMED, returned: { n: 0 } });
  await done0;
  await new Promise((r) => setTimeout(r, 15));

  assert.equal(launched.length, 2);
  assert.equal(launched[1].code, 'job-1');
  assert.equal(core.active.id, queued[0].job_id);
  assert.equal(core.status().turn.intent, '任务1');

  const cursorBeforeFinish1 = core.events.seq;
  const done1 = core.jobs.get(queued[0].job_id).done;
  launched[1].deferred.resolve({ state: 'ok', effects: FX.CONFIRMED, returned: { n: 1 } });
  await done1;

  // Async completion with drained queue emits decision_needed
  const evPage = await core.call('get_events', { after: cursorBeforeFinish1, wait_s: 0, wait_mode: 'attention' });
  assert.ok(evPage.events.some((e) => e.type === 'decision_needed'));
  assert.equal(core.status().turn.phase, 'needs_decision');
});

test('V6.1-B2: queue auto-pauses on unknown effects, allows diagnostic run_script without unpausing, and supports queue resume/clear', async (t) => {
  const { runner, launched } = makeControlledRunner();
  const core = new DaemonCore({ body: new FakeBodyAdapter(), runner, syncWaitMs: 5 });
  t.after(() => core.close());
  await core.call('connect', { profile: 'local' });

  const first = await core.call('run_script', { code: 'risky', request_id: 'p-0' });
  const q1 = await core.call('run_script', { code: 'queued-1', request_id: 'p-1' });
  const q2 = await core.call('run_script', { code: 'queued-2', request_id: 'p-2' });
  assert.equal(q1.state, 'queued');
  assert.equal(q2.state, 'queued');

  const cursorBefore = core.events.seq;
  const done0 = core.jobs.get(first.job_id).done;
  launched[0].deferred.resolve({ state: 'ok', effects: FX.UNKNOWN, returned: { ok: false } });
  await done0;
  await new Promise((r) => setTimeout(r, 15));

  // Queue must be paused; queued-1 must NOT have launched
  assert.equal(core.status().queue_paused, true);
  assert.equal(core.status().queue_len, 2);
  assert.equal(launched.length, 1);

  const page = await core.call('get_events', { after: cursorBefore, wait_s: 0, wait_mode: 'attention' });
  assert.ok(page.events.some((e) => e.type === 'queue_paused'));
  assert.ok(page.events.some((e) => e.type === 'decision_needed'));

  // Ad-hoc diagnostic run_script runs immediately while paused, without unpausing frozen queue
  const diagRes = await core.call('run_script', { code: 'diag', request_id: 'p-diag' });
  assert.equal(launched.length, 2);
  assert.equal(launched[1].code, 'diag');
  const diagDone = core.jobs.get(diagRes.job_id).done;
  launched[1].deferred.resolve({ state: 'ok', effects: FX.CONFIRMED, returned: { diag: true } });
  const diagReceipt = await diagDone;
  assert.equal(diagReceipt.state, 'ok');
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(core.status().queue_paused, true);
  assert.equal(core.status().queue_len, 2);
  assert.equal(launched.length, 2);

  // Explicit queue: 'resume' unpauses and launches queued-1
  const resumed = await core.call('run_script', { request_id: 'p-resume', queue: 'resume' });
  assert.equal(resumed.queue, 'resumed');
  assert.equal(resumed.queue_paused, false);
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(launched.length, 3);
  assert.equal(launched[2].code, 'queued-1');

  // Explicit queue: 'clear' clears remaining queued-2 while active queued-1 stays running
  const cleared = await core.call('run_script', { request_id: 'p-clear', queue: 'clear' });
  assert.equal(cleared.queue, 'cleared');
  assert.equal(cleared.cleared_count, 1);
  assert.equal(core.status().queue_len, 0);

  launched[2].deferred.resolve({ state: 'ok', effects: FX.CONFIRMED });
  await core.jobs.get(q1.job_id).done;
});

test('V6.1-B2: pipeline.append and pipeline.revise work on running and queued plans with deferred deadlineMono and CAS protection', async (t) => {
  const { runner, launched } = makeControlledRunner();
  const body = new FakeBodyAdapter({ inventory: { stick: 4 } });
  const core = new DaemonCore({ body, runner, syncWaitMs: 5 });
  t.after(() => core.close());
  await core.call('connect', { profile: 'local' });

  const step = (id) => ({ id, code: `step-${id}`, expect: { item: 'stick', min: 1 } });

  const p1 = await core.call('run_script', {
    request_id: 'pl-1',
    pipeline: { op: 'start', steps: [step('a')] },
  });
  assert.equal(p1.state, 'running');

  // Append to running plan
  const app1 = await core.call('run_script', {
    request_id: 'pl-1-app',
    pipeline: { op: 'append', plan_id: p1.plan_id, expected_rev: 1, steps: [step('b')] },
  });
  assert.equal(app1.plan_rev, 2);
  assert.equal(app1.total_steps, 2);

  // Stale expected_rev fails with REQUEST_CONFLICT
  await assert.rejects(
    core.call('run_script', {
      request_id: 'pl-1-stale',
      pipeline: { op: 'append', plan_id: p1.plan_id, expected_rev: 1, steps: [step('c')] },
    }),
    { code: E.REQUEST_CONFLICT }
  );

  // Enqueue a second pipeline while p1 is running
  const p2 = await core.call('run_script', {
    request_id: 'pl-2',
    pipeline: { op: 'start', steps: [step('x')] },
  });
  assert.equal(p2.state, 'queued');
  assert.equal(p2.plan_state, 'queued');
  const plan2 = core.plans.get(p2.plan_id);
  assert.equal(plan2.deadlineMono, null, 'queued pipeline deadlineMono must defer until first launch');

  // Append & revise on queued pipeline
  const app2 = await core.call('run_script', {
    request_id: 'pl-2-app',
    pipeline: { op: 'append', plan_id: p2.plan_id, expected_rev: 1, steps: [step('y')] },
  });
  assert.equal(app2.plan_rev, 2);
  assert.equal(app2.total_steps, 2);

  const rev2 = await core.call('run_script', {
    request_id: 'pl-2-rev',
    pipeline: { op: 'revise', plan_id: p2.plan_id, expected_rev: 2, tail: [step('z')] },
  });
  assert.equal(rev2.plan_rev, 3);

  // Finish p1 step a -> b runs -> p2 launches with revised step z and non-null deadlineMono
  launched[0].deferred.resolve({ state: 'ok', effects: FX.CONFIRMED });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(launched.length, 2);
  assert.ok(launched[1].code.includes('step-b'));
  launched[1].deferred.resolve({ state: 'ok', effects: FX.CONFIRMED });
  const r1 = await core.jobs.get(p1.job_id).done;
  assert.equal(r1.plan_rev, 2, 'receipt reports live plan_rev after append');

  await new Promise((r) => setTimeout(r, 20));
  assert.ok(plan2.deadlineMono != null, 'deadlineMono starts once queued pipeline launches');
  assert.equal(launched.length, 3);
  assert.ok(launched[2].code.includes('step-z'));
  launched[2].deferred.resolve({ state: 'ok', effects: FX.CONFIRMED });
  const r2 = await core.jobs.get(p2.job_id).done;
  assert.equal(r2.plan_state, 'completed');
  assert.equal(r2.plan_rev, 3);
});

test('V6.1-B2: RuntimeStateTracker includes compact turn (t) and omits <turn> in legacy mode when state.turn == null', () => {
  const legacy = new RuntimeStateTracker({ compact: false });
  const baseState = {
    position: { dimension: 'overworld', pos: { x: 1, y: 64, z: 2 }, yaw: 0, pitch: 0 },
    vitals: { health: 20, food: 20 },
    equipment: null,
    inventory: {},
    effects: [],
    env: null,
    nearby: [],
    active_job: null,
  };
  const xml1 = legacy.render(baseState, { epoch: 1 });
  assert.equal(xml1.includes('<turn>'), false);

  const compact = new RuntimeStateTracker({ compact: true });
  const c1 = compact.render({ ...baseState, turn: { phase: 'acting', intent: '挖铁', queue_len: 2, queue_paused: false } }, { epoch: 1 });
  assert.match(c1, /"t":\{"ph":"acting","in":"挖铁","q":2\}/);

  // Turn change triggers critical change on slim keepalive
  const c2 = compact.render(
    { ...baseState, turn: { phase: 'needs_decision', intent: '挖铁', queue_len: 2, queue_paused: true, trigger: 'queue_paused' } },
    { epoch: 1, baseRev: 1, keepalive: true, explicitBaseRev: true }
  );
  assert.match(c2, /"qp":true/);
});

test('V6.1-B2: placement slot reconciliation is 0ms when set_slot arrives with block_change and waits <=60ms for late set_slot', async (t) => {
  const bot = new EventEmitter();
  bot._client = new EventEmitter();
  const blocks = new Map();
  const blockAt = (p) => {
    const bp = new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z));
    const name = blocks.get(`${bp.x},${bp.y},${bp.z}`) ?? (bp.y <= 63 ? 'stone' : 'air');
    const blk = Block.fromStateId(mcData.blocksByName[name].defaultState, 0);
    blk.position = bp;
    return blk;
  };
  const slots = Array(46).fill(null);
  const stoneDef = mcData.itemsByName.cobblestone;
  slots[36] = { name: 'cobblestone', count: 5, slot: 36, type: stoneDef.id };
  Object.assign(bot, {
    username: 'GeminiOVO',
    version: '1.20.1',
    registry: mcData,
    players: {},
    entities: {},
    game: { dimension: 'overworld', gameMode: 'survival' },
    entity: {
      id: 1,
      position: new Vec3(0.5, 64, 0.5),
      velocity: new Vec3(0, 0, 0),
      yaw: 0,
      pitch: 0,
      width: 0.6,
      height: 1.8,
      eyeHeight: 1.62,
      onGround: true,
      isInWater: false,
      isInLava: false,
      effects: {},
    },
    health: 20,
    food: 20,
    oxygenLevel: 20,
    quickBarSlot: 0,
    heldItem: slots[36],
    inventory: { id: 0, slots, emptySlotCount: () => 35 },
    blockAt,
    canSeeBlock: () => true,
    canDigBlock: () => true,
    lookAt: async () => {},
    look: async (y, p) => { bot.entity.yaw = y; bot.entity.pitch = p; },
    setControlState: () => {},
    clearControlStates: () => {},
    end: () => {},
  });
  const target = { x: 2, y: 64, z: 0 };
  bot._client.write = (type) => {
    if (type === 'block_place') {
      setImmediate(() => {
        blocks.set(`${target.x},${target.y},${target.z}`, 'cobblestone');
        const blk = blockAt(target);
        bot._client.emit('block_change', { location: target, type: blk.stateId });
      });
      // Late set_slot arrives 18ms after block_change!
      setTimeout(() => {
        slots[36] = { name: 'cobblestone', count: 4, slot: 36, type: stoneDef.id };
        bot.heldItem = slots[36];
        bot._client.emit('set_slot', {
          windowId: 0,
          slot: 36,
          item: { present: true, itemId: stoneDef.id, itemCount: 4 },
        });
      }, 18);
    }
    return true;
  };
  const driver = createMineflayerDriver(
    { name: 'local', host: '127.0.0.1', port: 25565, username: 'GeminiOVO', worldProfile: 'local', version: '1.20.1' },
    { resolveEndpoint: async () => ({ host: '127.0.0.1', port: 25565 }), createBotImpl: () => bot, loadPathfinder() {} }
  );
  t.after(() => driver.disconnect());
  await driver.connect(1);
  bot._client.emit('window_items', {
    windowId: 0,
    items: Array.from({ length: 46 }, (_, i) =>
      i === 36 ? { present: true, itemId: stoneDef.id, itemCount: 5 } : { present: false }
    ),
  });
  bot.emit('spawn');
  await driver.waitForSpawn(1);

  const res = await driver.v5Use(
    { via: 'block', aim: { pos: target }, want: { block: 'cobblestone' }, timeoutMs: 200 },
    { epoch: 1, signal: new AbortController().signal, guard() {} }
  );
  assert.equal(res.status, 'ok');
  // Ledger must already reflect count === 4 right when v5Use resolves (no one-frame lag!)
  assert.equal(driver.authoritativeCount('cobblestone'), 4);
});
