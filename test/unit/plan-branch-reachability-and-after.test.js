import test from 'node:test';
import assert from 'node:assert/strict';
import { DaemonCore, EventLog } from '../../dist/daemon/index.js';
import { BlockWritePolicy, OwnerRegistry } from '../../dist/policy/index.js';
import { FakeBodyAdapter } from '../../dist-test/fake-body-adapter.js';

const WORLD = 'a3-world';
const DIM = 'overworld';
const FURNACE = { x: 4, y: 64, z: -2 };
const CHEST = { x: 7, y: 64, z: -2 };

function makeOk(returned) {
  return { state: 'ok', effects: 'confirmed', returned: { status: 'ok', effects: 'confirmed', ...returned } };
}

async function createRig(t, { location = { x: 3, y: 64, z: -2 }, inventory = {}, simulated, init } = {}) {
  let now = 100_000;
  const clock = () => now;
  const tick = (ms) => { now += ms; };
  const policy = new BlockWritePolicy();
  const body = new FakeBodyAdapter({
    position: { ...location },
    blockPolicy: policy,
    inventory: { dirt: 1, raw_iron: 3, cobblestone: 12, coal: 2, iron_pickaxe: 1, ...inventory },
  });
  body.setBlock(FURNACE, { name: 'furnace' });
  body.setBlock(CHEST, { name: 'chest' });
  const calls = [];
  const runner = simulated
    ? {
        start(opts) {
          calls.push(opts.playbook === 'produce'
            ? (opts.params.wait === false ? 'load' : opts.params.collectOnly ? 'collect' : opts.params.item)
            : opts.playbook);
          const result = simulated(opts, { body, core, tick });
          return { done: Promise.resolve(result), stop() {}, softYield() {} };
        },
      }
    : undefined;
  const core = new DaemonCore({
    body,
    clock,
    eventLog: new EventLog({ clock }),
    ...(runner ? { runner } : {}),
    owners: new OwnerRegistry({ owners: ['Alice'], authMode: 'offline' }),
    profileMeta: new Map([['local', { worldKey: WORLD }]]),
    memoryDir: null,
    tracePath: null,
    metricsPath: null,
    ambientChat: false,
  });
  t.after(() => core.close());
  core.worldProtectionStore.upsertZoneSync(WORLD, {
    worldKey: WORLD, dimension: DIM, id: 'home', label: 'home',
    min: { x: 0, y: 60, z: -8 }, max: { x: 16, y: 72, z: 8 },
  });
  core.worldProtectionStore.upsertFacilitySync(WORLD, {
    worldKey: WORLD, dimension: DIM, id: 'furnace', label: 'furnace', purpose: 'furnace', pos: FURNACE,
  });
  core.worldProtectionStore.upsertFacilitySync(WORLD, {
    worldKey: WORLD, dimension: DIM, id: 'storage', label: 'storage', purpose: 'storage', pos: CHEST,
  });
  init?.(core, body);
  await core.call('connect', { profile: 'local' });
  return { core, body, calls, tick };
}

const loadStep = { id: 'load', playbook: 'produce', params: { method: 'smelt', item: 'iron_ingot', stationPos: FURNACE, count: 3, wait: false } };
const collectStep = { id: 'collect', playbook: 'produce', params: { method: 'smelt', item: 'iron_ingot', stationPos: FURNACE, count: 3, collectOnly: true } };

function furnaceSimulated(opts, { body, tick }) {
  if (opts.params?.wait === false) {
    body.inventory.raw_iron = 0;
    return makeOk({
      playbook: 'produce', reason: 'smelt_loaded', phase: 'smelt_loaded', objective_complete: false, loaded: true,
      item: 'iron_ingot', inputItem: 'raw_iron', methodUsed: 'smelt', stationPos: FURNACE, dimension: DIM,
      furnaceType: 'furnace', targetCount: 3, confirmed: 0, remaining: 3, loadedInput: 3,
      fuelUnits: 8, cookTicks: 200, expectedReadyMs: 30_000,
    });
  }
  if (opts.params?.collectOnly) {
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
  if (opts.params?.item === 'bucket') {
    body.inventory.iron_ingot = 0;
    body.inventory.bucket = 1;
    return makeOk({ playbook: 'produce', item: 'bucket', confirmed: 1, remaining: 0 });
  }
  if (opts.playbook === 'travel') {
    body.pos = { ...opts.params.to };
    return makeOk({ playbook: 'travel', pos: body.pos, reached: true, confirmed: 1, remaining: 0 });
  }
  throw new Error(`Unexpected playbook ${opts.playbook}`);
}

test('R04 smelt-wait: undecided branch stops speculative interleaving while unconditional independent task still interleaves once', async (t) => {
  const neg = await createRig(t, { simulated: furnaceSimulated });
  const rNeg = await neg.core.call('run_script', {
    request_id: 'r04-neg',
    pipeline: {
      op: 'start',
      steps: [
        loadStep,
        collectStep,
        {
          id: 'bucket', playbook: 'produce', params: { method: 'craft', item: 'bucket', count: 1 },
          branch: { when: { kind: 'item_count', item: 'bucket', op: '>=', value: 1 }, on_true: '$done', on_false: 'organize' },
        },
        { id: 'organize', playbook: 'transfer', params: { mode: 'sort', chestPos: CHEST } },
      ],
    },
  });
  assert.equal(neg.calls.filter((c) => c === 'transfer').length, 0, 'unselected branch task must never dispatch');
  const stNeg = await neg.core.call('status', { plan_id: rNeg.plan_id });
  assert.equal(stNeg.state, 'needs_attention');

  const pos = await createRig(t, { simulated: furnaceSimulated });
  const rPos = await pos.core.call('run_script', {
    request_id: 'r04-pos',
    pipeline: {
      op: 'start',
      steps: [
        loadStep,
        collectStep,
        { id: 'bucket', playbook: 'produce', params: { method: 'craft', item: 'bucket', count: 1 } },
        { id: 'organize', playbook: 'transfer', params: { mode: 'sort', chestPos: CHEST } },
      ],
    },
  });
  assert.equal(pos.calls.filter((c) => c === 'transfer').length, 1, 'unconditional independent task interleaves exactly once');
  const stPos = await pos.core.call('status', { plan_id: rPos.plan_id });
  assert.equal(stPos.state, 'completed');
});

test('R04 en-route detour: undecided branch after travel blocks speculative detour while unconditional detour still runs once', async (t) => {
  const dest = { x: 80, y: 64, z: -2 };
  const neg = await createRig(t, { location: { x: 2, y: 64, z: -2 }, simulated: furnaceSimulated });
  const rNeg = await neg.core.call('run_script', {
    request_id: 'detour-neg',
    pipeline: {
      op: 'start',
      steps: [
        { id: 'go', playbook: 'travel', params: { to: dest } },
        { id: 'gate', branch: { when: { kind: 'item_count', item: 'dirt', op: '>=', value: 1 }, on_true: '$done', on_false: 'organize' } },
        { id: 'organize', playbook: 'transfer', params: { mode: 'sort', chestPos: CHEST } },
      ],
    },
  });
  assert.equal(neg.calls.filter((c) => c === 'transfer').length, 0, 'detour behind undecided branch must have 0 dispatches');
  const stNeg = await neg.core.call('status', { plan_id: rNeg.plan_id });
  assert.equal(stNeg.state, 'completed');

  const pos = await createRig(t, { location: { x: 2, y: 64, z: -2 }, simulated: furnaceSimulated });
  const rPos = await pos.core.call('run_script', {
    request_id: 'detour-pos',
    pipeline: {
      op: 'start',
      steps: [
        { id: 'go', playbook: 'travel', params: { to: dest } },
        { id: 'organize', playbook: 'transfer', params: { mode: 'sort', chestPos: CHEST } },
      ],
    },
  });
  assert.equal(pos.calls.filter((c) => c === 'transfer').length, 1);
  assert.equal(pos.calls[0], 'transfer', 'unconditional nearby chest task should detour before travel');
  const stPos = await pos.core.call('status', { plan_id: rPos.plan_id });
  assert.equal(stPos.state, 'completed');
});

test('R05 after dependency: skipped predecessor blocks finish, taken predecessor allows finish, unconditional skip rejects at submit', async (t) => {
  const readStep = (id) => ({ id, code: 'return true;', expect: { item: 'dirt', min: 1 } });

  const staticRig = await createRig(t);
  await assert.rejects(
    staticRig.core.call('run_script', {
      request_id: 'r05-static',
      pipeline: {
        op: 'start',
        steps: [
          { ...readStep('skip'), next: 'finish' },
          readStep('prepare'),
          { ...readStep('finish'), after: ['prepare'] },
        ],
      },
    }),
    (err) => err.code === 'BAD_ARGUMENT',
  );

  const skipRig = await createRig(t);
  const rSkip = await skipRig.core.call('run_script', {
    request_id: 'r05-skip',
    pipeline: {
      op: 'start',
      steps: [
        { id: 'choice', branch: { when: { kind: 'free_slots', op: '>=', value: 1 }, on_true: 'finish', on_false: 'prepare' } },
        readStep('prepare'),
        { ...readStep('finish'), after: ['prepare'] },
      ],
    },
  });
  const stSkip = await skipRig.core.call('status', { plan_id: rSkip.plan_id });
  assert.equal(stSkip.state, 'needs_attention');
  assert.equal(stSkip.blocker?.reason, 'unmet_step_dependency');
  assert.deepEqual(stSkip.blocker?.detail?.missing_after, ['prepare']);
  assert.equal(stSkip.confirmed_outputs?.finish, undefined);

  const okRig = await createRig(t);
  const rOk = await okRig.core.call('run_script', {
    request_id: 'r05-ok',
    pipeline: {
      op: 'start',
      steps: [
        { id: 'choice', branch: { when: { kind: 'item_count', item: 'diamond', op: '>=', value: 1 }, on_true: 'finish', on_false: 'prepare' } },
        readStep('prepare'),
        { ...readStep('finish'), after: ['prepare'] },
      ],
    },
  });
  const stOk = await okRig.core.call('status', { plan_id: rOk.plan_id });
  assert.equal(stOk.state, 'completed');
  assert.ok(stOk.confirmed_outputs?.prepare);
  assert.ok(stOk.confirmed_outputs?.finish);
});

test('R05 loop pass reset: previous trip completion of prepare does not satisfy after when next trip skips prepare', async (t) => {
  const rig = await createRig(t, { inventory: { dirt: 1 } });
  let round = 0;
  const origExecute = rig.body.execute.bind(rig.body);
  rig.body.execute = async (cap, args, ctx) => {
    if (cap === 'mc.observe') {
      round++;
      if (round >= 2) rig.body.inventory.cobblestone = 64;
    }
    return origExecute(cap, args, ctx);
  };
  const r = await rig.core.call('run_script', {
    request_id: 'r05-loop',
    pipeline: {
      op: 'start',
      limits: { max_iterations: 4 },
      steps: [
        { id: 'gate', branch: { when: { kind: 'item_count', item: 'cobblestone', op: '>=', value: 64 }, on_true: 'finish', on_false: 'prepare' } },
        { id: 'prepare', code: 'await mc.observe({}); return true;', expect: { item: 'dirt', min: 1 } },
        { id: 'finish', code: 'await mc.observe({}); return true;', expect: { item: 'dirt', min: 1 }, after: ['prepare'], next: 'gate' },
      ],
    },
  });
  const st = await rig.core.call('status', { plan_id: r.plan_id });
  assert.equal(st.state, 'needs_attention');
  assert.equal(st.blocker?.reason, 'unmet_step_dependency');
  assert.deepEqual(st.blocker?.detail?.missing_after, ['prepare']);
});
