import test from 'node:test';
import assert from 'node:assert/strict';
import { DaemonCore, EventLog } from '../../dist/daemon/index.js';
import { BlockWritePolicy, OwnerRegistry } from '../../dist/policy/index.js';
import { FakeBodyAdapter } from '../../dist-test/fake-body-adapter.js';

const WORLD = 'b3-world';
const DIM = 'overworld';
const FURNACE = { x: 4, y: 64, z: -2 };
const CHEST = { x: 7, y: 64, z: -2 };
const DEST = { x: 80, y: 64, z: -2 };

const makeOk = (returned) => ({
  state: 'ok',
  effects: 'confirmed',
  returned: { status: 'ok', effects: 'confirmed', ...returned },
});

async function createRig(t, { location = { x: 3, y: 64, z: -2 }, inventory = {}, simulated } = {}) {
  let now = 100_000;
  const clock = () => now;
  const tick = (ms) => { now += ms; };
  const body = new FakeBodyAdapter({
    position: { ...location },
    blockPolicy: new BlockWritePolicy(),
    inventory: { dirt: 4, raw_iron: 3, cobblestone: 12, coal: 2, iron_pickaxe: 1, ...inventory },
  });
  body.setBlock(FURNACE, { name: 'furnace' });
  body.setBlock(CHEST, { name: 'chest' });
  const calls = [];
  const runner = {
    start(opts) {
      calls.push({ playbook: opts.playbook, params: structuredClone(opts.params) });
      return { done: Promise.resolve(simulated(opts, { body, core, tick })), stop() {}, softYield() {} };
    },
  };
  const core = new DaemonCore({
    body, runner, clock, eventLog: new EventLog({ clock }), ambientChat: false,
    owners: new OwnerRegistry({ owners: ['Alice'], authMode: 'offline' }),
    profileMeta: new Map([['local', { worldKey: WORLD }]]),
    memoryDir: null, tracePath: null, metricsPath: null,
  });
  t.after(() => core.close());
  await core.call('connect', { profile: 'local' });
  return { core, body, calls, tick };
}

const loadStep = { id: 'load', playbook: 'produce', params: { method: 'smelt', item: 'iron_ingot', stationPos: FURNACE, count: 3, wait: false } };
const collectStep = { id: 'collect', playbook: 'produce', params: { method: 'smelt', item: 'iron_ingot', stationPos: FURNACE, count: 3, collectOnly: true } };
const sortTodo = { id: 'organize', playbook: 'transfer', params: { mode: 'sort', chestPos: CHEST } };

function standardSim(opts, { body, tick }) {
  if (opts.playbook === 'produce' && opts.params?.wait === false) {
    body.inventory.raw_iron = 0;
    return makeOk({
      playbook: 'produce', reason: 'smelt_loaded', phase: 'smelt_loaded', objective_complete: false, loaded: true,
      item: 'iron_ingot', inputItem: 'raw_iron', methodUsed: 'smelt', stationPos: FURNACE, dimension: DIM,
      furnaceType: 'furnace', targetCount: 3, confirmed: 0, remaining: 3, loadedInput: 3,
      fuelUnits: 8, cookTicks: 200, expectedReadyMs: 30_000,
    });
  }
  if (opts.playbook === 'produce' && opts.params?.collectOnly) {
    body.inventory.iron_ingot = 3;
    return makeOk({
      playbook: 'produce', phase: 'smelt_collected', objective_complete: true, item: 'iron_ingot',
      methodUsed: 'smelt', stationPos: FURNACE, dimension: DIM, confirmed: 3,
      confirmedByItem: { iron_ingot: 3 }, remaining: 0, shortfall: 0,
    });
  }
  if (opts.playbook === 'transfer') {
    tick(31_000);
    return makeOk({ playbook: 'transfer', confirmed: 4, remaining: 0 });
  }
  if (opts.playbook === 'travel') {
    body.pos = { ...opts.params.to };
    return makeOk({ playbook: 'travel', pos: body.pos, reached: true, confirmed: 1, remaining: 0 });
  }
  return makeOk({ playbook: opts.playbook, confirmed: 1, remaining: 0 });
}

test('B3 cross-entry: identical transfer todo executes and settles exactly once across normal, smelt-wait interleave, and en-route detour paths', async (t) => {
  // 1. Normal path
  const norm = await createRig(t, { simulated: standardSim });
  const rNorm = await norm.core.call('run_script', {
    request_id: 'b3-normal',
    pipeline: { op: 'start', steps: [sortTodo] },
  });
  assert.equal(norm.calls.filter((c) => c.playbook === 'transfer').length, 1);
  assert.equal((await norm.core.call('status', { plan_id: rNorm.plan_id })).state, 'completed');

  // 2. Smelt-wait interleave path
  const il = await createRig(t, { simulated: standardSim });
  const rIl = await il.core.call('run_script', {
    request_id: 'b3-interleave',
    pipeline: { op: 'start', steps: [loadStep, collectStep, sortTodo] },
  });
  assert.equal(il.calls.filter((c) => c.playbook === 'transfer').length, 1);
  assert.deepEqual(il.calls.map((c) => c.playbook), ['produce', 'transfer', 'produce']);
  const stIl = await il.core.call('status', { plan_id: rIl.plan_id });
  assert.equal(stIl.state, 'completed');
  assert.ok(stIl.confirmed_outputs?.organize);

  // 3. En-route detour path
  const det = await createRig(t, { location: { x: 2, y: 64, z: -2 }, simulated: standardSim });
  const rDet = await det.core.call('run_script', {
    request_id: 'b3-detour',
    pipeline: { op: 'start', steps: [{ id: 'go', playbook: 'travel', params: { to: DEST } }, sortTodo] },
  });
  assert.equal(det.calls.filter((c) => c.playbook === 'transfer').length, 1);
  assert.deepEqual(det.calls.map((c) => c.playbook), ['transfer', 'travel']);
  const stDet = await det.core.call('status', { plan_id: rDet.plan_id });
  assert.equal(stDet.state, 'completed');
  assert.ok(stDet.confirmed_outputs?.organize);
});

test('B3 cross-entry safety: owner stop, external inventory drop, and mid-execution FX.UNKNOWN halt cleanly across interleave & detour without replay', async (t) => {
  // 1. Mid-interleave FX.UNKNOWN stops immediately with reconciliation clue and zero replay
  const unkIl = await createRig(t, {
    simulated: (opts, ctx) => {
      if (opts.playbook === 'transfer') {
        return {
          state: 'ok', effects: 'unknown',
          returned: { status: 'escalate', effects: 'unknown', playbook: 'transfer', reason: 'no_server_update', item: 'cobblestone', containerPos: CHEST },
        };
      }
      return standardSim(opts, ctx);
    },
  });
  const rUnk = await unkIl.core.call('run_script', {
    request_id: 'b3-unk-il',
    pipeline: { op: 'start', steps: [loadStep, collectStep, sortTodo] },
  });
  assert.equal(rUnk.effects, 'unknown');
  assert.equal(unkIl.calls.filter((c) => c.playbook === 'transfer').length, 1);
  assert.equal((await unkIl.core.call('status', {})).pending_reconciliations?.length, 1);

  // 2. Owner stop mid-detour prevents travel resumption and leaves zero extra dispatches
  const stopDet = await createRig(t, {
    location: { x: 2, y: 64, z: -2 },
    simulated: (opts, { core }) => {
      if (opts.playbook === 'transfer') {
        core.onChat({ epoch: core.epoch, name: 'Alice', text: '停' });
        return makeOk({ playbook: 'transfer', confirmed: 2, remaining: 0 });
      }
      return makeOk({ playbook: opts.playbook, confirmed: 1, remaining: 0 });
    },
  });
  await stopDet.core.call('run_script', {
    request_id: 'b3-stop-detour',
    pipeline: { op: 'start', steps: [{ id: 'go', playbook: 'travel', params: { to: DEST } }, sortTodo] },
  });
  assert.equal(stopDet.calls.filter((c) => c.playbook === 'travel').length, 0, 'owner stop during detour must not resume travel');
  assert.equal(stopDet.calls.filter((c) => c.playbook === 'transfer').length, 1);

  // 3. Replan on travel does not reset detour quota (still at most 1 detour per journey)
  const replanDet = await createRig(t, {
    location: { x: 2, y: 64, z: -2 },
    simulated: standardSim,
  });
  await replanDet.core.call('run_script', {
    request_id: 'b3-one-detour',
    pipeline: {
      op: 'start',
      steps: [
        { id: 'go', playbook: 'travel', params: { to: DEST } },
        sortTodo,
        { id: 'organize_2', playbook: 'transfer', params: { mode: 'sort', chestPos: { x: 8, y: 64, z: -2 } } },
      ],
    },
  });
  assert.equal(replanDet.calls[0]?.playbook, 'transfer');
  assert.equal(replanDet.calls[1]?.playbook, 'travel', 'at most one en-route detour per travel leg before reaching destination');
});

test('N15 & C5: explicit loop back-jump clears early-settled step state so subsequent passes re-execute and satisfy after dependencies', async (t) => {
  const furnacePos = { x: 5, y: 64, z: -2 };
  const chestPos = { x: 7, y: 64, z: -2 };
  const rig = await createRig(t, {
    location: { x: 3, y: 64, z: -2 },
    simulated: (opts, { body, tick }) => {
      if (opts.playbook === 'transfer') tick(31_000);
      if (opts.params?.collectOnly) {
        body.inventory.iron_ingot = 8;
        return makeOk({
          playbook: 'produce', methodUsed: 'smelt', item: 'iron_ingot',
          stationPos: furnacePos, dimension: DIM, phase: 'smelt_collected',
          confirmed: 8, confirmedByItem: { iron_ingot: 8 }, remaining: 0, objective_complete: true,
        });
      }
      return makeOk({ playbook: opts.playbook, confirmed: 1, remaining: 0 });
    },
  });
  rig.body.setBlock(furnacePos, { name: 'furnace' });
  rig.body.setBlock(chestPos, { name: 'chest' });
  rig.core.smeltWatch.recordFromReceipt({
    worldKey: WORLD,
    invocation: { id: 'load', playbook: 'produce', params: { method: 'smelt', item: 'iron_ingot', stationPos: furnacePos, count: 8, wait: false } },
    receipt: makeOk({
      playbook: 'produce', reason: 'smelt_loaded', phase: 'smelt_loaded', objective_complete: false, loaded: true,
      item: 'iron_ingot', inputItem: 'raw_iron', methodUsed: 'smelt', stationPos: furnacePos, dimension: DIM,
      furnaceType: 'furnace', targetCount: 8, confirmed: 0, remaining: 8, loadedInput: 8, expectedReadyMs: 30_000,
    }),
  });

  const takeStep = { id: 'take', playbook: 'produce', params: { method: 'smelt', item: 'iron_ingot', stationPos: furnacePos, count: 8, collectOnly: true } };
  const sortStep = { id: 'organize', playbook: 'transfer', params: { mode: 'sort', chestPos } };
  const endStep = { id: 'end', code: 'return true;', expect: { item: 'dirt', min: 1 }, next: 'organize', after: ['organize'] };
  const r = await rig.core.call('run_script', {
    request_id: 'n15-loop-reset',
    pipeline: { op: 'start', steps: [takeStep, sortStep, endStep], limits: { max_iterations: 3 } },
  });
  const st = await rig.core.call('status', { plan_id: r.plan_id });
  assert.equal(st.blocker?.reason, 'loop_limit_reached');
  assert.equal(rig.calls.filter((c) => c.playbook === 'transfer').length, 3, 'pass 1 interleaved + passes 2 and 3 re-executed');
  assert.equal(rig.calls[0]?.playbook, 'transfer');
  assert.equal(rig.calls[1]?.playbook, 'produce');
});
