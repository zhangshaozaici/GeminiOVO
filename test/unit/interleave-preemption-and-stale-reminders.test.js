import test from 'node:test';
import assert from 'node:assert/strict';

import { DaemonCore, EventLog } from '#dist/daemon/index.js';
import { OwnerRegistry } from '#dist/policy/index.js';
import { FakeBodyAdapter } from '../../dist-test/fake-body-adapter.js';

const FURNACE_POS = { x: 4, y: 64, z: -2 };
const PUBLIC_CHEST_POS = { x: 7, y: 64, z: -2 };
const ALT_CHEST_POS = { x: 9, y: 64, z: -2 };
const WORLD_KEY = 'world-local';

const BASE_STEPS = [
  { id: 'load', playbook: 'produce', params: { method: 'smelt', item: 'iron_ingot', count: 3, stationPos: FURNACE_POS, wait: false } },
  { id: 'collect', playbook: 'produce', params: { method: 'smelt', item: 'iron_ingot', count: 3, stationPos: FURNACE_POS, collectOnly: true } },
  { id: 'bucket', playbook: 'produce', params: { method: 'craft', item: 'bucket', count: 1 } },
  { id: 'organize', playbook: 'transfer', params: { mode: 'sort', chestPos: PUBLIC_CHEST_POS } },
];

function makeLoadedRet(stationPos = FURNACE_POS, count = 3, expectedReadyMs = 30_000) {
  return {
    state: 'ok', effects: 'confirmed',
    returned: {
      status: 'ok', playbook: 'produce', reason: 'smelt_loaded', phase: 'smelt_loaded', objective_complete: false,
      loaded: true, item: 'iron_ingot', inputItem: 'raw_iron', methodUsed: 'smelt', stationPos, dimension: 'overworld',
      furnaceType: 'furnace', targetCount: count, confirmed: 0, remaining: count, loadedInput: count, fuelUnits: 8,
      cookTicks: 200, expectedReadyMs, effects: 'confirmed',
    },
  };
}

function makeCollectedRet(stationPos = FURNACE_POS, count = 3) {
  return {
    state: 'ok', effects: 'confirmed',
    returned: {
      status: 'ok', playbook: 'produce', phase: 'smelt_collected', objective_complete: true, item: 'iron_ingot',
      methodUsed: 'smelt', stationPos, dimension: 'overworld', confirmed: count, confirmedByItem: { iron_ingot: count },
      remaining: 0, shortfall: 0, effects: 'confirmed',
    },
  };
}

function makeRig(t, { onStart, onWindowExecute, waitForHandoff } = {}) {
  let now = 100_000;
  const clock = () => now;
  const events = new EventLog({ clock });
  const body = new FakeBodyAdapter({
    position: { x: 3, y: 64, z: -2 },
    inventory: { raw_iron: 3, coal: 2, cobblestone: 12, iron_pickaxe: 1 },
  });
  body.setBlock(FURNACE_POS, { name: 'furnace' });
  body.setBlock(PUBLIC_CHEST_POS, { name: 'chest' });
  body.setBlock(ALT_CHEST_POS, { name: 'chest' });

  const origExec = body.execute.bind(body);
  body.execute = async (cap, args, ctx) => {
    if (cap === 'mc.window' && onWindowExecute) return onWindowExecute(args, ctx, { body, getNow: () => now });
    return origExec(cap, args, ctx);
  };

  const launched = [];
  let inFlight = 0;
  let maxConcurrent = 0;
  const runner = {
    ...(waitForHandoff ? { waitForHandoff } : {}),
    start(opts, dispatch) {
      inFlight += 1;
      maxConcurrent = Math.max(maxConcurrent, inFlight);
      const label = opts.playbook === 'transfer' ? `transfer:${opts.params?.mode ?? 'sort'}`
        : opts.playbook === 'produce' && opts.params?.collectOnly ? 'collect'
          : opts.playbook === 'produce' && opts.params?.wait === false ? 'load'
            : opts.playbook === 'produce' ? `craft:${opts.params?.item}` : String(opts.playbook ?? 'code');
      launched.push({ label, playbook: opts.playbook, params: structuredClone(opts.params ?? {}), at: now });
      const handle = onStart(opts, { body, core, dispatch, advanceTime: (ms) => { now += ms; }, getNow: () => now });
      const done = Promise.resolve(handle.done ?? handle).finally(() => { inFlight -= 1; });
      return { done, stop: () => handle.stop?.(), softYield: (y) => handle.softYield?.(y) };
    },
  };

  const core = new DaemonCore({
    body, runner, eventLog: events, clock,
    owners: new OwnerRegistry({ owners: ['Alex'] }),
    profileMeta: new Map([['local', { worldKey: WORLD_KEY }]]),
    memoryDir: null, tracePath: null, metricsPath: null, ambientChat: false,
  });
  t.after(() => core.close());

  core.worldProtectionStore.upsertZoneSync(WORLD_KEY, {
    id: 'home-zone', worldKey: WORLD_KEY, dimension: 'overworld', label: 'home',
    min: { x: 0, y: 60, z: -8 }, max: { x: 16, y: 72, z: 8 },
  });
  core.worldProtectionStore.upsertFacilitySync(WORLD_KEY, { id: 'pub-furnace', worldKey: WORLD_KEY, dimension: 'overworld', label: 'public_furnace', purpose: 'furnace', pos: FURNACE_POS });
  core.worldProtectionStore.upsertFacilitySync(WORLD_KEY, { id: 'pub-chest', worldKey: WORLD_KEY, dimension: 'overworld', label: 'public_chest', purpose: 'storage', pos: PUBLIC_CHEST_POS });
  core.worldProtectionStore.upsertFacilitySync(WORLD_KEY, { id: 'alt-chest', worldKey: WORLD_KEY, dimension: 'overworld', label: 'alt_chest', purpose: 'storage', pos: ALT_CHEST_POS });

  return { core, body, events, launched, getMaxConcurrent: () => maxConcurrent, advanceTime: (ms) => { now += ms; }, getNow: () => now };
}

function fireRaceOrder(rig, order, directiveText) {
  const isStop = order.includes('stop');
  const text = isStop ? '停' : directiveText;
  if (order.startsWith('reminder_then_')) {
    rig.advanceTime(31_000);
    rig.core.smeltWatch.evaluateDueWatches();
    rig.core.onChat({ epoch: rig.core.epoch, name: 'Alex', text });
  } else {
    rig.core.onChat({ epoch: rig.core.epoch, name: 'Alex', text });
    rig.advanceTime(31_000);
    rig.core.smeltWatch.evaluateDueWatches();
  }
}

const ORDERS = ['reminder_then_directive', 'directive_then_reminder', 'reminder_then_stop', 'stop_then_reminder'];

test('Race point 1 (before organize starts): opposite orders of smelt reminder and owner directive/stop prevent organize and collect', async (t) => {
  for (const order of ORDERS) {
    const loadGate = Promise.withResolvers();
    let loadStartedResolve;
    const loadStarted = new Promise((r) => { loadStartedResolve = r; });

    const rig = makeRig(t, {
      onStart(opts) {
        if (opts.playbook === 'produce' && opts.params?.wait === false) {
          loadStartedResolve();
          return { done: loadGate.promise, stop: () => loadGate.resolve({ state: 'stopped', effects: 'confirmed' }) };
        }
        throw new Error(`[${order}] Must not launch organize or collect after race: ${JSON.stringify(opts)}`);
      },
    });
    await rig.core.call('connect', { profile: 'local' });

    const runP = rig.core.call('run_script', { request_id: `pre-org-${order}`, sync_wait_ms: 5000, pipeline: { op: 'start', steps: BASE_STEPS } });
    await loadStarted;

    let handoffResolve;
    const handoffReady = new Promise((r) => { handoffResolve = r; });
    const handoffGate = Promise.withResolvers();
    rig.core.runner.waitForHandoff = () => { handoffResolve(); return handoffGate.promise; };

    loadGate.resolve(makeLoadedRet(FURNACE_POS, 3, 30_000));
    await handoffReady;
    fireRaceOrder(rig, order, '先过来一下');
    handoffGate.resolve();

    const res = await runP;
    const finalReceipt = await rig.core.jobs.get(res.job_id).done;
    assert.equal(rig.getMaxConcurrent(), 1, `[${order}] strictly single-controller`);
    assert.deepEqual(rig.launched.map((l) => l.label), ['load'], `[${order}] must not launch organize or collect`);
    assert.equal(finalReceipt.state, 'stopped');
    const planSt = await rig.core.call('status', { plan_id: res.plan_id });
    assert.ok(planSt.confirmed_outputs?.load);
    assert.equal(planSt.state, order.includes('stop') ? 'cancelled' : 'owner_hold');
    if (order.includes('stop')) assert.equal(rig.core.stopLatch.halted, true);
  }
});

test('Race point 2 (mid-transfer via real ActionArbiter write): opposite orders preserve real settled outcome without concurrent control', async (t) => {
  for (const order of ORDERS) {
    let winStartedResolve;
    const winStarted = new Promise((r) => { winStartedResolve = r; });
    const winGate = Promise.withResolvers();

    const rig = makeRig(t, {
      onWindowExecute() { winStartedResolve(); return winGate.promise; },
      onStart(opts, { dispatch }) {
        if (opts.playbook === 'produce' && opts.params?.wait === false) return makeLoadedRet(FURNACE_POS, 3, 30_000);
        if (opts.playbook === 'transfer') {
          const done = (async () => {
            const wRes = await dispatch('mc.window', { action: 'move', from: 10, to: 1, count: 4, pos: PUBLIC_CHEST_POS });
            return { state: 'ok', effects: wRes.effects ?? 'confirmed', returned: { status: 'ok', playbook: 'transfer', confirmed: 4, remaining: 0, effects: wRes.effects ?? 'confirmed' } };
          })();
          return { done, softYield: () => {}, stop: () => {} };
        }
        throw new Error(`[${order}] Must not start collect/bucket after mid-transfer race: ${JSON.stringify(opts)}`);
      },
    });
    await rig.core.call('connect', { profile: 'local' });

    const runP = rig.core.call('run_script', { request_id: `mid-xfer-${order}`, sync_wait_ms: 5000, pipeline: { op: 'start', steps: BASE_STEPS } });
    await winStarted;

    // ActionArbiter strictly blocks any concurrent controller while mc.window is in flight
    assert.throws(() => rig.core.arbiter.acquire('rogue-task', rig.core.epoch), /Another job owns the body/);
    fireRaceOrder(rig, order, '先去采木头');
    winGate.resolve({ status: 'ok', effects: 'confirmed', changedSlots: [{ slot: 1, before: { count: 0 }, after: { count: 4 } }] });

    const res = await runP;
    const finalReceipt = await rig.core.jobs.get(res.job_id).done;
    assert.equal(rig.getMaxConcurrent(), 1);
    assert.deepEqual(rig.launched.map((l) => l.label), ['load', 'transfer:sort']);
    assert.equal(finalReceipt.state, 'stopped');
    const planSt = await rig.core.call('status', { plan_id: res.plan_id });
    assert.ok(planSt.confirmed_outputs?.load);
    assert.equal(planSt.confirmed_outputs?.organize?.confirmed, 4, `[${order}] settled in-flight organize must keep confirmed=4`);
    assert.equal(planSt.state, order.includes('stop') ? 'cancelled' : 'owner_hold');
  }
});

test('Race point 3 (control handoff back to main task): opposite orders after organize settles never launch collect', async (t) => {
  for (const order of ORDERS) {
    let handoffCount = 0;
    let handoff2ReadyResolve;
    const handoff2Ready = new Promise((r) => { handoff2ReadyResolve = r; });
    const handoff2Gate = Promise.withResolvers();

    const rig = makeRig(t, {
      waitForHandoff() {
        handoffCount += 1;
        if (handoffCount === 2) { handoff2ReadyResolve(); return handoff2Gate.promise; }
        return Promise.resolve();
      },
      onStart(opts) {
        if (opts.playbook === 'produce' && opts.params?.wait === false) return makeLoadedRet(FURNACE_POS, 3, 30_000);
        if (opts.playbook === 'transfer') return { state: 'ok', effects: 'confirmed', returned: { status: 'ok', playbook: 'transfer', confirmed: 3, remaining: 0, effects: 'confirmed' } };
        throw new Error(`[${order}] Must not launch collect during handoff race: ${JSON.stringify(opts)}`);
      },
    });
    await rig.core.call('connect', { profile: 'local' });

    const runP = rig.core.call('run_script', { request_id: `handoff-${order}`, sync_wait_ms: 5000, pipeline: { op: 'start', steps: BASE_STEPS } });
    await handoff2Ready;
    fireRaceOrder(rig, order, '改成去挖煤');
    handoff2Gate.resolve();

    const res = await runP;
    const finalReceipt = await rig.core.jobs.get(res.job_id).done;
    assert.deepEqual(rig.launched.map((l) => l.label), ['load', 'transfer:sort']);
    assert.equal(finalReceipt.state, 'stopped');
    const planSt = await rig.core.call('status', { plan_id: res.plan_id });
    assert.equal(planSt.confirmed_outputs?.organize?.confirmed, 3);
    assert.equal(planSt.state, order.includes('stop') ? 'cancelled' : 'owner_hold');
  }
});

test('Plan revision mid-interleave & paused-interleave: only unexecuted steps revised, old reminders cannot reclaim control, duplicate/late reminder never re-collects', async (t) => {
  const surveyRet = {
    state: 'ok', effects: 'confirmed',
    returned: { status: 'ok', playbook: 'survey', kind: 'blocks', candidates: [{ pos: ALT_CHEST_POS, block: 'chest' }], count: 1, confirmed: 1, remaining: 0, effects: 'confirmed' },
  };
  const revisedTail = [{ id: 'new_survey', playbook: 'survey', params: { kind: 'blocks', target: 'chest', radius: 4 } }];

  // Part A: Revise plan WHILE organize is actively running (both opposite event orders)
  for (const order of ['revise_then_reminder', 'reminder_then_revise']) {
    let orgStartedResolve;
    const orgStarted = new Promise((r) => { orgStartedResolve = r; });
    const orgGate = Promise.withResolvers();

    const rig = makeRig(t, {
      onStart(opts) {
        if (opts.playbook === 'produce' && opts.params?.wait === false) return makeLoadedRet(FURNACE_POS, 3, 30_000);
        if (opts.playbook === 'transfer' && opts.params?.mode === 'sort') {
          orgStartedResolve();
          return { done: orgGate.promise, stop: () => orgGate.resolve({ state: 'stopped', effects: 'confirmed', returned: { status: 'partial', confirmed: 0, remaining: 4, effects: 'confirmed' } }) };
        }
        if (opts.playbook === 'survey') return surveyRet;
        throw new Error(`[${order}] Old collect/bucket must NOT run after revision: ${JSON.stringify(opts)}`);
      },
    });
    await rig.core.call('connect', { profile: 'local' });

    const runP = rig.core.call('run_script', { request_id: `revise-mid-${order}`, sync_wait_ms: 5000, pipeline: { op: 'start', steps: BASE_STEPS } });
    await orgStarted;

    const planId = rig.core.active.plan.id;
    const oldWatch = rig.core.smeltWatch.listWatches(WORLD_KEY)[0];
    if (order === 'revise_then_reminder') {
      const revRes = await rig.core.call('run_script', { request_id: `rev-cmd-${order}`, pipeline: { op: 'revise', plan_id: planId, expected_rev: 1, tail: revisedTail } });
      assert.equal(revRes.plan_rev, 2);
      rig.advanceTime(31_000);
      assert.equal(rig.core.smeltWatch.deliverReminder({ watchId: oldWatch.watchId, planId, planRev: 1, epoch: rig.core.epoch }).accepted, false);
    } else {
      rig.advanceTime(31_000);
      rig.core.smeltWatch.evaluateDueWatches();
      const revRes = await rig.core.call('run_script', { request_id: `rev-cmd-${order}`, pipeline: { op: 'revise', plan_id: planId, expected_rev: 1, tail: revisedTail } });
      assert.equal(revRes.plan_rev, 2);
    }

    orgGate.resolve({ state: 'ok', effects: 'confirmed', returned: { status: 'ok', playbook: 'transfer', confirmed: 4, remaining: 0, effects: 'confirmed' } });
    const finalRes = await runP;
    assert.equal(finalRes.plan_state, 'completed');
    assert.deepEqual(rig.launched.map((l) => l.label), ['load', 'transfer:sort', 'survey']);
    const planSt = await rig.core.call('status', { plan_id: planId });
    assert.equal(planSt.confirmed_outputs?.load?.remaining, 3);
    assert.equal(planSt.confirmed_outputs?.organize?.confirmed, 4);
    assert.equal(rig.core.smeltWatch.listWatches(WORLD_KEY)[0].phase, 'cancelled');
  }

  // Part B: Paused partial organize revised -> keeps partial progress & remaining queryable, resumes into revised tail only
  const pRig = makeRig(t, {
    onStart(opts, { advanceTime }) {
      if (opts.playbook === 'produce' && opts.params?.wait === false) return makeLoadedRet(FURNACE_POS, 3, 30_000);
      if (opts.playbook === 'transfer') { advanceTime(5_000); return { state: 'ok', effects: 'confirmed', returned: { status: 'partial', playbook: 'transfer', confirmed: 2, remaining: 2, reason: 'time_slice', effects: 'confirmed' } }; }
      if (opts.playbook === 'survey') return surveyRet;
      throw new Error(`Paused revised plan must not run old collect/bucket: ${JSON.stringify(opts)}`);
    },
  });
  await pRig.core.call('connect', { profile: 'local' });
  const paused = await pRig.core.call('run_script', { request_id: 'rev-pause-1', pipeline: { op: 'start', steps: BASE_STEPS } });
  assert.equal(paused.plan_state, 'needs_attention');
  const rev2 = await pRig.core.call('run_script', { request_id: 'rev-pause-2', pipeline: { op: 'revise', plan_id: paused.plan_id, expected_rev: paused.plan_rev, tail: revisedTail } });
  const revStatus = await pRig.core.call('status', { plan_id: paused.plan_id });
  assert.equal(revStatus.confirmed_outputs?.load?.remaining, 3);
  assert.deepEqual(revStatus.interleave?.partial_steps?.organize?.confirmed, { confirmed: 2 });
  assert.equal(revStatus.interleave?.partial_steps?.organize?.remaining, 2);
  pRig.advanceTime(30_000);
  assert.equal(pRig.core.smeltWatch.evaluateDueWatches(), 0, 'old watch stays cancelled after revision');
  const resumed = await pRig.core.call('run_script', { request_id: 'rev-pause-3', pipeline: { op: 'resume', plan_id: paused.plan_id, expected_rev: rev2.plan_rev } });
  assert.equal(resumed.plan_state, 'completed');
  assert.deepEqual(pRig.launched.map((l) => l.label), ['load', 'transfer:sort', 'survey']);

  // Part C: Late & duplicate reminder after collection NEVER emits second due event or triggers extra collection
  let collectCalls = 0;
  const dupRig = makeRig(t, {
    onStart(opts, { body, advanceTime }) {
      if (opts.playbook === 'produce' && opts.params?.wait === false) return makeLoadedRet(FURNACE_POS, 3, 30_000);
      if (opts.playbook === 'transfer') { advanceTime(31_000); return { state: 'ok', effects: 'confirmed', returned: { status: 'ok', playbook: 'transfer', confirmed: 2, remaining: 0, effects: 'confirmed' } }; }
      if (opts.playbook === 'produce' && opts.params?.collectOnly) { collectCalls += 1; body.inventory.iron_ingot = 3; return makeCollectedRet(FURNACE_POS, 3); }
      if (opts.playbook === 'produce' && opts.params?.item === 'bucket') { body.inventory.iron_ingot = 0; body.inventory.bucket = 1; return { state: 'ok', effects: 'confirmed', returned: { status: 'ok', playbook: 'produce', item: 'bucket', confirmed: 1, remaining: 0, effects: 'confirmed' } }; }
      throw new Error(`Unexpected: ${JSON.stringify(opts)}`);
    },
  });
  await dupRig.core.call('connect', { profile: 'local' });
  const doneRes = await dupRig.core.call('run_script', { request_id: 'dup-reminder-1', pipeline: { op: 'start', steps: BASE_STEPS } });
  assert.equal(doneRes.plan_state, 'completed');
  assert.equal(collectCalls, 1);
  const settledWatch = dupRig.core.smeltWatch.listWatches(WORLD_KEY)[0];
  const dueBefore = dupRig.events.rows.filter((r) => r.event.type === 'smelt_check_due').length;
  const dup1 = dupRig.core.smeltWatch.deliverReminder({ watchId: settledWatch.watchId, planId: doneRes.plan_id, planRev: 1, epoch: dupRig.core.epoch });
  const dup2 = dupRig.core.smeltWatch.deliverReminder({ watchId: settledWatch.watchId, planId: doneRes.plan_id, planRev: 1, epoch: dupRig.core.epoch });
  dupRig.core.smeltWatch.evaluateDueWatches(dupRig.getNow() + 60_000);
  assert.equal(dup1.accepted, false);
  assert.equal(dup1.reason, 'already_collected');
  assert.equal(dup2.accepted, false);
  assert.equal(dupRig.events.rows.filter((r) => r.event.type === 'smelt_check_due').length, dueBefore);
  assert.equal(collectCalls, 1);
});
