import test from 'node:test';
import assert from 'node:assert/strict';

import { DaemonCore, EventLog } from '#dist/daemon/index.js';
import { OwnerRegistry } from '#dist/policy/index.js';
import { FakeBodyAdapter } from '../../dist-test/fake-body-adapter.js';

const FURNACE_POS = { x: 4, y: 64, z: -2 };
const PUBLIC_CHEST_POS = { x: 7, y: 64, z: -2 };
const PRIVATE_CHEST_POS = { x: 10, y: 64, z: -2 };

const WORLD_KEY = 'world-local';

function makeRig(t, {
  inventory,
  inventorySlots,
  position = { x: 3, y: 64, z: -2 },
  onStart,
} = {}) {
  let now = 100_000;
  const clock = () => now;
  const events = new EventLog({ clock });
  const body = new FakeBodyAdapter({
    position,
    ...(inventorySlots ? { inventorySlots } : { inventory: inventory ?? { raw_iron: 3, coal: 2, cobblestone: 12, iron_pickaxe: 1 } }),
  });
  body.setBlock(FURNACE_POS, { name: 'furnace' });
  body.setBlock(PUBLIC_CHEST_POS, { name: 'chest' });
  body.setBlock(PRIVATE_CHEST_POS, { name: 'chest' });

  const launched = [];
  let inFlight = 0;
  let maxConcurrent = 0;

  const runner = {
    start(opts) {
      inFlight += 1;
      maxConcurrent = Math.max(maxConcurrent, inFlight);
      launched.push({ playbook: opts.playbook, params: structuredClone(opts.params ?? {}), at: now });
      const handle = onStart(opts, { body, core, advanceTime: (ms) => { now += ms; }, getNow: () => now });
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
  core.worldProtectionStore.upsertFacilitySync(WORLD_KEY, {
    id: 'pub-furnace', worldKey: WORLD_KEY, dimension: 'overworld', label: 'public_furnace', purpose: 'furnace', pos: FURNACE_POS,
  });
  core.worldProtectionStore.upsertFacilitySync(WORLD_KEY, {
    id: 'pub-chest', worldKey: WORLD_KEY, dimension: 'overworld', label: 'public_chest', purpose: 'storage', pos: PUBLIC_CHEST_POS,
  });
  core.worldProtectionStore.upsertPrivateChestSync(WORLD_KEY, {
    id: 'priv-chest', worldKey: WORLD_KEY, dimension: 'overworld', label: 'owner_private', pos: PRIVATE_CHEST_POS,
  });

  return {
    core, body, events, launched,
    getMaxConcurrent: () => maxConcurrent,
    advanceTime: (ms) => { now += ms; },
    getNow: () => now,
  };
}

function makeLoadedRet(stationPos, count, expectedReadyMs = 30_000) {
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

function makeCollectedRet(stationPos, count) {
  return {
    state: 'ok', effects: 'confirmed',
    returned: {
      status: 'ok', playbook: 'produce', phase: 'smelt_collected', objective_complete: true, item: 'iron_ingot',
      methodUsed: 'smelt', stationPos, dimension: 'overworld', confirmed: count, confirmedByItem: { iron_ingot: count },
      remaining: 0, shortfall: 0, effects: 'confirmed',
    },
  };
}

test('E2E single plan: load -> interleave organize public chest once -> checkback collect -> craft bucket', async (t) => {
  let statusDuringOrganize = null;
  const rig = makeRig(t, {
    onStart(opts, { body, core, advanceTime }) {
      if (opts.playbook === 'produce' && opts.params?.wait === false) {
        body.inventory.raw_iron = 0;
        return makeLoadedRet(FURNACE_POS, 3, 30_000);
      }
      if (opts.playbook === 'transfer' && opts.params?.mode === 'sort') {
        statusDuringOrganize = core.status();
        advanceTime(31_000);
        return { state: 'ok', effects: 'confirmed', returned: { status: 'ok', playbook: 'transfer', confirmed: 4, remaining: 0, effects: 'confirmed' } };
      }
      if (opts.playbook === 'produce' && opts.params?.collectOnly === true) {
        body.inventory.iron_ingot = 3;
        return makeCollectedRet(FURNACE_POS, 3);
      }
      if (opts.playbook === 'produce' && opts.params?.item === 'bucket') {
        body.inventory.iron_ingot = 0;
        body.inventory.bucket = 1;
        return { state: 'ok', effects: 'confirmed', returned: { status: 'ok', playbook: 'produce', item: 'bucket', confirmed: 1, remaining: 0, effects: 'confirmed' } };
      }
      throw new Error(`Unexpected launch: ${JSON.stringify(opts)}`);
    },
  });

  await rig.core.call('connect', { profile: 'local' });
  const planRes = await rig.core.call('run_script', {
    request_id: 'e2e-interleave-1',
    pipeline: {
      op: 'start',
      steps: [
        { id: 'load', playbook: 'produce', params: { method: 'smelt', item: 'iron_ingot', count: 3, stationPos: FURNACE_POS, wait: false } },
        { id: 'collect', playbook: 'produce', params: { method: 'smelt', item: 'iron_ingot', count: 3, stationPos: FURNACE_POS, collectOnly: true } },
        { id: 'bucket', playbook: 'produce', params: { method: 'craft', item: 'bucket', count: 1 } },
        { id: 'organize', playbook: 'transfer', params: { mode: 'sort', chestPos: PUBLIC_CHEST_POS } },
      ],
    },
  });

  assert.equal(planRes.plan_state, 'completed', JSON.stringify(planRes));
  assert.equal(planRes.state, 'ok');
  assert.equal(rig.getMaxConcurrent(), 1, 'strictly one task controls the bot at any moment');
  assert.deepEqual(
    rig.launched.map((l) => (l.playbook === 'transfer' ? 'organize' : l.params?.collectOnly ? 'collect' : l.params?.wait === false ? 'load' : l.params?.item)),
    ['load', 'organize', 'collect', 'bucket'],
  );

  // Main-task materials and carried tools preserved via keepItems
  const keepItems = rig.launched[1].params.keepItems;
  assert.ok(Array.isArray(keepItems) && keepItems.includes('iron_ingot') && keepItems.includes('iron_pickaxe'));

  // Observable via status(), events, status({ plan_id }), and receipt
  assert.equal(statusDuringOrganize?.active_interleave?.step_id, 'organize');
  assert.equal(statusDuringOrganize?.active_interleave?.blocked_step_id, 'collect');
  const evTypes = rig.events.rows.map((r) => r.event.type);
  assert.ok(evTypes.includes('interleave_started') && evTypes.includes('interleave_completed') && evTypes.includes('smelt_check_due'));
  assert.ok(rig.events.rows.some((r) => r.event.type === 'plan_progress' && r.event.step_id === 'organize' && r.event.skipped_already_interleaved === true));

  const planStatus = await rig.core.call('status', { plan_id: planRes.plan_id });
  assert.equal(planStatus.confirmed_outputs?.organize?.interleaved, true);
  assert.deepEqual(planStatus.interleave?.settled_steps, ['organize']);
  assert.deepEqual(planRes.interleaved_steps, ['organize']);
  assert.equal(rig.body.inventory.bucket, 1);
});

test('Fast interleave pauses cleanly at collect until due, then resume finishes collect + bucket without repeating organize', async (t) => {
  const rig = makeRig(t, {
    onStart(opts, { body, advanceTime }) {
      if (opts.playbook === 'produce' && opts.params?.wait === false) {
        body.inventory.raw_iron = 0;
        return makeLoadedRet(FURNACE_POS, 3, 30_000);
      }
      if (opts.playbook === 'transfer') {
        advanceTime(5_000); // Still 25s left on smelt!
        return { state: 'ok', effects: 'confirmed', returned: { status: 'ok', playbook: 'transfer', confirmed: 3, remaining: 0, effects: 'confirmed' } };
      }
      if (opts.playbook === 'produce' && opts.params?.collectOnly === true) {
        body.inventory.iron_ingot = 3;
        return makeCollectedRet(FURNACE_POS, 3);
      }
      if (opts.playbook === 'produce' && opts.params?.item === 'bucket') {
        body.inventory.iron_ingot = 0;
        body.inventory.bucket = 1;
        return { state: 'ok', effects: 'confirmed', returned: { status: 'ok', playbook: 'produce', item: 'bucket', confirmed: 1, remaining: 0, effects: 'confirmed' } };
      }
      throw new Error(`Unexpected launch: ${JSON.stringify(opts)}`);
    },
  });

  await rig.core.call('connect', { profile: 'local' });
  const paused = await rig.core.call('run_script', {
    request_id: 'fast-interleave-1',
    pipeline: {
      op: 'start',
      steps: [
        { id: 'load', playbook: 'produce', params: { method: 'smelt', item: 'iron_ingot', count: 3, stationPos: FURNACE_POS, wait: false } },
        { id: 'collect', playbook: 'produce', params: { method: 'smelt', item: 'iron_ingot', count: 3, stationPos: FURNACE_POS, collectOnly: true } },
        { id: 'bucket', playbook: 'produce', params: { method: 'craft', item: 'bucket', count: 1 } },
        { id: 'organize', playbook: 'transfer', params: { mode: 'sort', chestPos: PUBLIC_CHEST_POS } },
      ],
    },
  });

  assert.equal(paused.plan_state, 'needs_attention');
  assert.equal(paused.blocker?.reason, 'awaiting_smelt_checkback');
  assert.equal(paused.blocker?.requires_revision, false);
  assert.deepEqual(rig.launched.map((l) => l.playbook), ['produce', 'transfer']);

  const midStatus = await rig.core.call('status', { plan_id: paused.plan_id });
  assert.equal(midStatus.retry_step, 'collect');
  assert.equal(midStatus.confirmed_outputs?.organize?.interleaved, true);
  assert.deepEqual(midStatus.remaining_tail.map((s) => s.id), ['collect', 'bucket']);

  const seqBeforeDue = rig.events.seq;
  rig.advanceTime(26_000);
  const evPage = await rig.core.call('get_events', { after: seqBeforeDue, wait_s: 0 });
  assert.ok(evPage.events.some((e) => e.type === 'smelt_check_due'));

  const resumed = await rig.core.call('run_script', {
    request_id: 'fast-interleave-resume',
    pipeline: { op: 'resume', plan_id: paused.plan_id, expected_rev: paused.plan_rev },
  });
  assert.equal(resumed.plan_state, 'completed');
  assert.equal(rig.launched.filter((l) => l.playbook === 'transfer').length, 1, 'organize must run strictly once across pause/resume');
  assert.equal(rig.body.inventory.bucket, 1);
});

test('Partial organize preserves remaining work; unconfirmed write fences immediately; mid-interleave owner stop halts cleanly', async (t) => {
  // 1. Partial organize (clean confirmed partial, remaining=2): finishes remaining at original position after collect+bucket
  let sortCalls = 0;
  const partialRig = makeRig(t, {
    onStart(opts, { body, advanceTime }) {
      if (opts.playbook === 'produce' && opts.params?.wait === false) return makeLoadedRet(FURNACE_POS, 3, 30_000);
      if (opts.playbook === 'transfer') {
        sortCalls += 1;
        if (sortCalls === 1) {
          advanceTime(31_000);
          return { state: 'ok', effects: 'confirmed', returned: { status: 'partial', playbook: 'transfer', confirmed: 2, remaining: 2, reason: 'time_slice_done', effects: 'confirmed' } };
        }
        return { state: 'ok', effects: 'confirmed', returned: { status: 'ok', playbook: 'transfer', confirmed: 2, remaining: 0, effects: 'confirmed' } };
      }
      if (opts.playbook === 'produce' && opts.params?.collectOnly) {
        body.inventory.iron_ingot = 3;
        return makeCollectedRet(FURNACE_POS, 3);
      }
      if (opts.playbook === 'produce' && opts.params?.item === 'bucket') {
        body.inventory.iron_ingot = 0;
        body.inventory.bucket = 1;
        return { state: 'ok', effects: 'confirmed', returned: { status: 'ok', playbook: 'produce', item: 'bucket', confirmed: 1, remaining: 0, effects: 'confirmed' } };
      }
      throw new Error(`Unexpected: ${JSON.stringify(opts)}`);
    },
  });
  await partialRig.core.call('connect', { profile: 'local' });
  const partialRes = await partialRig.core.call('run_script', {
    request_id: 'partial-interleave-1',
    pipeline: {
      op: 'start',
      steps: [
        { id: 'load', playbook: 'produce', params: { method: 'smelt', item: 'iron_ingot', count: 3, stationPos: FURNACE_POS, wait: false } },
        { id: 'collect', playbook: 'produce', params: { method: 'smelt', item: 'iron_ingot', count: 3, stationPos: FURNACE_POS, collectOnly: true } },
        { id: 'bucket', playbook: 'produce', params: { method: 'craft', item: 'bucket', count: 1 } },
        { id: 'organize', playbook: 'transfer', params: { mode: 'sort', chestPos: PUBLIC_CHEST_POS } },
      ],
    },
  });
  assert.equal(partialRes.plan_state, 'completed');
  assert.equal(sortCalls, 2, 'partial organize must NOT be marked settled; remaining work finishes at original slot');
  assert.ok(partialRig.events.rows.some((r) => r.event.type === 'interleave_partial' && r.event.step_id === 'organize' && r.event.remaining === 2));

  // 2. Unconfirmed write during organize immediately fences with effects="unknown" and requires_revision=true
  const uncRig = makeRig(t, {
    onStart(opts) {
      if (opts.playbook === 'produce' && opts.params?.wait === false) return makeLoadedRet(FURNACE_POS, 3, 30_000);
      if (opts.playbook === 'transfer') {
        return { state: 'ok', effects: 'unknown', returned: { status: 'escalate', playbook: 'transfer', reason: 'window_confirm_timeout', effects: 'unknown' } };
      }
      throw new Error(`Must not proceed after unknown write: ${JSON.stringify(opts)}`);
    },
  });
  await uncRig.core.call('connect', { profile: 'local' });
  const uncRes = await uncRig.core.call('run_script', {
    request_id: 'unc-interleave-1',
    pipeline: {
      op: 'start',
      steps: [
        { id: 'load', playbook: 'produce', params: { method: 'smelt', item: 'iron_ingot', count: 3, stationPos: FURNACE_POS, wait: false } },
        { id: 'collect', playbook: 'produce', params: { method: 'smelt', item: 'iron_ingot', count: 3, stationPos: FURNACE_POS, collectOnly: true } },
        { id: 'organize', playbook: 'transfer', params: { mode: 'sort', chestPos: PUBLIC_CHEST_POS } },
      ],
    },
  });
  assert.equal(uncRes.plan_state, 'needs_attention');
  assert.equal(uncRes.effects, 'unknown');
  assert.equal(uncRes.blocker?.requires_revision, true);
  assert.equal(uncRig.launched.length, 2, 'must not return to furnace or replay after unconfirmed write');

  // 3. Mid-interleave owner chat "停" stops cleanly, preserves load progress & remaining steps, suppresses smelt checkback
  let organizeStartedResolve;
  const organizeStarted = new Promise((r) => { organizeStartedResolve = r; });
  let stopResolve;
  const stopRig = makeRig(t, {
    onStart(opts) {
      if (opts.playbook === 'produce' && opts.params?.wait === false) return makeLoadedRet(FURNACE_POS, 3, 30_000);
      if (opts.playbook === 'transfer') {
        organizeStartedResolve();
        const d = Promise.withResolvers();
        stopResolve = d.resolve;
        return {
          done: d.promise,
          stop: () => d.resolve({ state: 'stopped', effects: 'confirmed', returned: { status: 'partial', confirmed: 1, remaining: 3, effects: 'confirmed' } }),
        };
      }
      throw new Error(`Must not launch after owner stop: ${JSON.stringify(opts)}`);
    },
  });
  await stopRig.core.call('connect', { profile: 'local' });
  const runPromise = stopRig.core.call('run_script', {
    request_id: 'stop-interleave-1',
    sync_wait_ms: 5000,
    pipeline: {
      op: 'start',
      steps: [
        { id: 'load', playbook: 'produce', params: { method: 'smelt', item: 'iron_ingot', count: 3, stationPos: FURNACE_POS, wait: false } },
        { id: 'collect', playbook: 'produce', params: { method: 'smelt', item: 'iron_ingot', count: 3, stationPos: FURNACE_POS, collectOnly: true } },
        { id: 'bucket', playbook: 'produce', params: { method: 'craft', item: 'bucket', count: 1 } },
        { id: 'organize', playbook: 'transfer', params: { mode: 'sort', chestPos: PUBLIC_CHEST_POS } },
      ],
    },
  });
  await organizeStarted;
  stopRig.core.onChat({ epoch: stopRig.core.epoch, name: 'Alex', text: '停' });
  stopResolve?.({ state: 'stopped', effects: 'confirmed', returned: { status: 'partial', confirmed: 1, remaining: 3, effects: 'confirmed' } });
  const stopRes = await runPromise;
  const finalStopped = await stopRig.core.jobs.get(stopRes.job_id).done;
  assert.equal(finalStopped.state, 'stopped');
  const stoppedStatus = await stopRig.core.call('status', { plan_id: stopRes.plan_id });
  assert.ok(stoppedStatus.confirmed_outputs?.load, 'main-task load output must not be lost');
  assert.equal(stoppedStatus.confirmed_outputs?.organize, undefined, 'stopped organize must not be falsely marked completed');
  assert.equal(stoppedStatus.interleave?.partial_steps?.organize?.remaining, 3);
  const seqAfterStop = stopRig.events.seq;
  stopRig.advanceTime(40_000);
  const afterStopEvents = await stopRig.core.call('get_events', { after: seqAfterStop, wait_s: 0 });
  assert.equal(afterStopEvents.events.some((e) => e.type === 'smelt_check_due'), false, 'smelt reminder must remain suppressed after owner stop');
  assert.equal(stopRig.launched.length, 2, 'must not auto-return to furnace after stop');
});

test('Queue-level interleaving preserves job_id and all queued todos without superseding or wiping queue', async (t) => {
  const loadDeferred = Promise.withResolvers();
  const executionOrder = [];
  const rig = makeRig(t, {
    onStart(opts, { body, advanceTime }) {
      if (opts.playbook === 'produce' && opts.params?.wait === false) {
        executionOrder.push('load');
        return { done: loadDeferred.promise };
      }
      if (opts.playbook === 'transfer' && opts.params?.mode === 'sort') {
        executionOrder.push('organize');
        advanceTime(31_000);
        return { state: 'ok', effects: 'confirmed', returned: { status: 'ok', playbook: 'transfer', confirmed: 5, remaining: 0, effects: 'confirmed' } };
      }
      if (opts.playbook === 'produce' && opts.params?.collectOnly) {
        executionOrder.push('collect');
        body.inventory.iron_ingot = 3;
        return makeCollectedRet(FURNACE_POS, 3);
      }
      if (opts.playbook === 'produce' && opts.params?.item === 'bucket') {
        executionOrder.push('bucket');
        body.inventory.iron_ingot = 0;
        body.inventory.bucket = 1;
        return { state: 'ok', effects: 'confirmed', returned: { status: 'ok', playbook: 'produce', item: 'bucket', confirmed: 1, remaining: 0, effects: 'confirmed' } };
      }
      if (opts.playbook === 'survey') {
        executionOrder.push('other_todo');
        return { state: 'ok', effects: 'confirmed', returned: { status: 'ok', playbook: 'survey', confirmed: 1, remaining: 0, effects: 'confirmed' } };
      }
      throw new Error(`Unexpected queue launch: ${JSON.stringify(opts)}`);
    },
  });

  await rig.core.call('connect', { profile: 'local' });

  const loadCall = rig.core.call('run_script', {
    request_id: 'q-load', sync_wait_ms: 0,
    playbook: 'produce', params: { method: 'smelt', item: 'iron_ingot', count: 3, stationPos: FURNACE_POS, wait: false },
  });
  const loadAck = await loadCall;
  assert.equal(loadAck.state, 'running');

  const collectQueued = await rig.core.call('run_script', {
    request_id: 'q-collect', queue_mode: 'append',
    playbook: 'produce', params: { method: 'smelt', item: 'iron_ingot', count: 3, stationPos: FURNACE_POS, collectOnly: true },
  });
  const bucketQueued = await rig.core.call('run_script', {
    request_id: 'q-bucket', queue_mode: 'append',
    playbook: 'produce', params: { method: 'craft', item: 'bucket', count: 1 },
  });
  const organizeQueued = await rig.core.call('run_script', {
    request_id: 'q-organize', queue_mode: 'append',
    playbook: 'transfer', params: { mode: 'sort', chestPos: PUBLIC_CHEST_POS },
  });
  const otherQueued = await rig.core.call('run_script', {
    request_id: 'q-other', queue_mode: 'append',
    playbook: 'survey', params: { kind: 'blocks', target: 'chest', radius: 4 },
  });
  assert.equal(organizeQueued.state, 'queued');
  const originalOrganizeJobId = organizeQueued.job_id;

  // Finish load -> triggers drainQueue -> interleaves organize (same job_id!) -> collect -> bucket -> other_todo
  loadDeferred.resolve(makeLoadedRet(FURNACE_POS, 3, 30_000));
  await rig.core.jobs.get(otherQueued.job_id).done;

  assert.deepEqual(executionOrder, ['load', 'organize', 'collect', 'bucket', 'other_todo']);
  assert.equal(rig.getMaxConcurrent(), 1);
  assert.equal(rig.body.inventory.bucket, 1);

  const orgReceipt = await rig.core.call('status', { job_id: originalOrganizeJobId });
  assert.equal(orgReceipt.job_id, originalOrganizeJobId, 'original job_id must be preserved');
  assert.equal(orgReceipt.interleaved, true);
  assert.equal(orgReceipt.state, 'ok');
  assert.ok(rig.events.rows.some((r) => r.event.type === 'interleave_started' && r.event.job_id === originalOrganizeJobId));
  assert.ok(rig.events.rows.some((r) => r.event.type === 'interleave_completed' && r.event.job_id === originalOrganizeJobId));
  assert.equal((await rig.core.call('status', { job_id: collectQueued.job_id })).state, 'ok');
  assert.equal((await rig.core.call('status', { job_id: bucketQueued.job_id })).state, 'ok');
});
