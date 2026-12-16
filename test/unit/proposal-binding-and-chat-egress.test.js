import test from 'node:test';
import assert from 'node:assert/strict';
import { DaemonCore, EventLog } from '../../dist/daemon/index.js';
import { BlockWritePolicy, OwnerRegistry } from '../../dist/policy/index.js';
import { FakeBodyAdapter } from '../../dist-test/fake-body-adapter.js';

const WORLD = 'a4-world';
const HOME = { x: 100, y: 64, z: 200 };
const PLAYER = 'Alice';

function makeOk(returned) {
  return { state: 'ok', effects: 'confirmed', returned: { status: 'ok', effects: 'confirmed', ...returned } };
}

async function createRig(t, { location = HOME, simulated, init } = {}) {
  let now = 100_000;
  const clock = () => now;
  const tick = (ms) => { now += ms; };
  const policy = new BlockWritePolicy();
  const body = new FakeBodyAdapter({
    position: { ...location },
    blockPolicy: policy,
    inventory: { dirt: 1, wheat_seeds: 8, cobblestone: 12, iron_pickaxe: 1 },
  });
  const runner = simulated
    ? {
        start(opts) {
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
    owners: new OwnerRegistry({ owners: [PLAYER], authMode: 'offline' }),
    profileMeta: new Map([['local', { worldKey: WORLD }]]),
    memoryDir: null,
    tracePath: null,
    metricsPath: null,
    ambientChat: false,
  });
  t.after(() => core.close());
  init?.(core, body);
  await core.call('connect', { profile: 'local' });
  const sayOwner = (text) => body.emit('chat', { epoch: core.epoch, name: PLAYER, text });
  return { core, body, sayOwner, tick };
}

test('R03: superseding a facility proposal with another coordinate blocks bare "好" and allows explicit target or proposal_id', async (t) => {
  const rig = await createRig(t);
  const pZone = await rig.core.call('memory', {
    action: 'protection', op: 'propose', player: PLAYER, label: 'garden', pos: HOME, meta: { radius: 8, down: 2, up: 5 },
  });
  assert.equal(pZone.status, 'pending');
  rig.sayOwner('好');
  assert.equal((await rig.core.call('memory', { action: 'protection', op: 'list' })).zones.length, 1);

  const ask = (x, label) => rig.core.call('memory', {
    action: 'protection', op: 'propose_facility', player: PLAYER, pos: { ...HOME, x }, label, kind: 'storage',
  });
  const p1 = await ask(100, '箱子100');
  const p2 = await ask(103, '箱子103');
  assert.equal(p2.superseded_proposal_id, p1.proposal_id);

  rig.sayOwner('好');
  rig.sayOwner('确认箱子');
  assert.deepEqual((await rig.core.call('memory', { action: 'protection', op: 'list' })).facilities, []);

  rig.body.emit('chat', { epoch: rig.core.epoch, name: 'Stranger', text: `确认 ${p2.proposal_id}` });
  assert.deepEqual((await rig.core.call('memory', { action: 'protection', op: 'list' })).facilities, []);

  rig.sayOwner('确认箱子103');
  assert.deepEqual((await rig.core.call('memory', { action: 'protection', op: 'list' })).facilities.map((f) => f.label), ['箱子103']);

  const q1 = await ask(104, '公用箱');
  const q2 = await ask(106, '公用箱');
  assert.equal(q2.superseded_proposal_id, q1.proposal_id);
  rig.sayOwner('好');
  rig.sayOwner('确认公用箱');
  assert.equal((await rig.core.call('memory', { action: 'protection', op: 'list' })).facilities.length, 1);
  rig.sayOwner(`确认 ${q2.proposal_id}`);
  assert.equal((await rig.core.call('memory', { action: 'protection', op: 'list' })).facilities.length, 2);
});

test('R09: MCP say and real ScriptRunner mc.say enforce the same coordinate/privacy egress gate while allowing ordinary progress', async (t) => {
  const rig = await createRig(t);
  const sensitive = '家在 X 120 Y 64 Z -30';
  await assert.rejects(
    rig.core.call('say', { request_id: 'say-coord', text: sensitive }),
    (err) => err.code === 'POLICY_DENIED',
  );
  const scriptRes = await rig.core.call('run_script', {
    request_id: 'script-coord',
    code: `return await mc.say({ text: ${JSON.stringify(sensitive)} });`,
  });
  assert.equal(scriptRes.returned?.sent, false);
  assert.equal(scriptRes.returned?.reason, 'policy_denied');
  assert.deepEqual(rig.body.chatLines, []);

  await rig.core.call('say', { request_id: 'say-ok', text: '正在回公用箱整理物资' });
  assert.deepEqual(rig.body.chatLines, ['正在回公用箱整理物资']);

  const rig2 = await createRig(t);
  const scriptOk = await rig2.core.call('run_script', {
    request_id: 'script-ok',
    code: 'return await mc.say({ text: "已经采完这一批了" });',
  });
  assert.equal(scriptOk.returned?.sent, true);
  assert.deepEqual(rig2.body.chatLines, ['已经采完这一批了']);
});

test('R10: silent travel suppresses en-route proposals with 0 chat lines and 0 pending proposals; non-silent travel still proposes normally', async (t) => {
  const setupWheat = (_, b) => {
    for (let x = 44; x < 46; x++) {
      for (let z = 4; z < 6; z++) {
        b.setBlock({ x, y: 63, z }, 'farmland');
        b.setBlock({ x, y: 64, z }, 'wheat', { age: 7 });
      }
    }
  };
  const travelSim = (opts, { body, core, tick }) => {
    body.pos = { x: 36, y: 64, z: 0 };
    tick(2000);
    core.arbiter.lease?.onLegBoundary?.({
      legIndex: 0, pos: body.pos, originPos: { x: 0, y: 64, z: 0 },
      destinationPos: opts.params.to, edits: { broken: 0, placed: 0, opened: 0 }, replans: 0, remainingMs: 25_000,
    });
    body.pos = { ...opts.params.to };
    return makeOk({ playbook: 'travel', pos: body.pos, reached: true, confirmed: 1, remaining: 0 });
  };

  const silentPlan = await createRig(t, { location: { x: 0, y: 64, z: 0 }, init: setupWheat, simulated: travelSim });
  await silentPlan.core.call('run_script', {
    request_id: 'r10-silent-plan',
    pipeline: { op: 'start', silent: true, steps: [{ id: 'home', playbook: 'travel', silent: true, params: { to: { x: 100, y: 64, z: 0 }, silent: true } }] },
  });
  assert.deepEqual(silentPlan.body.chatLines, []);
  assert.deepEqual((await silentPlan.core.call('memory', { action: 'protection', op: 'pending' })).pending, []);
  silentPlan.sayOwner('好');
  assert.deepEqual((await silentPlan.core.call('status', {})).session_todos ?? [], []);

  const silentJob = await createRig(t, { location: { x: 0, y: 64, z: 0 }, init: setupWheat, simulated: travelSim });
  await silentJob.core.call('run_script', {
    request_id: 'r10-silent-job',
    playbook: 'travel',
    params: { to: { x: 100, y: 64, z: 0 }, silent: true },
  });
  assert.deepEqual(silentJob.body.chatLines, []);
  assert.deepEqual((await silentJob.core.call('memory', { action: 'protection', op: 'pending' })).pending, []);

  const vocal = await createRig(t, { location: { x: 0, y: 64, z: 0 }, init: setupWheat, simulated: travelSim });
  await vocal.core.call('run_script', {
    request_id: 'r10-vocal',
    pipeline: { op: 'start', steps: [{ id: 'home', playbook: 'travel', params: { to: { x: 100, y: 64, z: 0 } } }] },
  });
  assert.equal(vocal.body.chatLines.length, 1);
  assert.equal((await vocal.core.call('memory', { action: 'protection', op: 'pending' })).pending.length, 1);
  vocal.sayOwner('好');
  assert.equal((await vocal.core.call('status', {})).session_todos?.length, 1);
});

test('N04 & N07: private_chest, zone facility swaps, and A->B->B chains require disambiguation while reordered identical sets allow bare confirm', async (t) => {
  // 1. N04: two default-named private chests at x=5 then x=10 block bare "好", allow explicit proposal_id
  const rPriv = await createRig(t);
  const c1 = await rPriv.core.call('memory', { action: 'protection', op: 'propose_private_chest', player: PLAYER, pos: { x: 5, y: 64, z: 0 } });
  const c2 = await rPriv.core.call('memory', { action: 'protection', op: 'propose_private_chest', player: PLAYER, pos: { x: 10, y: 64, z: 0 } });
  assert.equal(c1.status, 'pending');
  assert.equal(c2.status, 'pending');
  rPriv.sayOwner('好');
  assert.equal((await rPriv.core.call('memory', { action: 'protection', op: 'list' })).privateChests.length, 0);
  // A -> B -> B repeat must NOT erase ambiguity from earlier A -> B supersede
  const c2Repeat = await rPriv.core.call('memory', { action: 'protection', op: 'propose_private_chest', player: PLAYER, pos: { x: 10, y: 64, z: 0 } });
  rPriv.sayOwner('好');
  assert.equal((await rPriv.core.call('memory', { action: 'protection', op: 'list' })).privateChests.length, 0);
  rPriv.sayOwner(`确认 ${c2Repeat.proposal_id}`);
  assert.deepEqual((await rPriv.core.call('memory', { action: 'protection', op: 'list' })).privateChests.map((c) => c.pos.x), [10]);

  // 2. N07: same zone bounds with swapped public facility blocks bare "好"
  const rZone = await createRig(t);
  for (const x of [5, 6]) {
    const pz = await rZone.core.call('memory', {
      action: 'protection', op: 'propose', label: 'home', player: PLAYER, pos: { x: 5, y: 64, z: 0 },
      meta: { radius: 3, down: 2, up: 2, facilities: [{ id: 'pub', label: 'box', purpose: 'storage', pos: { x, y: 64, z: 0 } }] },
    });
    assert.equal(pz.status, 'pending');
  }
  rZone.sayOwner('好');
  assert.equal((await rZone.core.call('memory', { action: 'protection', op: 'list' })).facilities.length, 0);

  // 3. Positive control: re-proposing the exact same zone with reordered identical facilities allows bare "好"
  const rSame = await createRig(t);
  const facA = { id: 'f1', label: 'box1', purpose: 'storage', pos: { x: 5, y: 64, z: 0 } };
  const facB = { id: 'f2', label: 'furn1', purpose: 'furnace', pos: { x: 6, y: 64, z: 0 } };
  await rSame.core.call('memory', {
    action: 'protection', op: 'propose', label: 'home', player: PLAYER, pos: { x: 5, y: 64, z: 0 },
    meta: { radius: 3, down: 2, up: 2, facilities: [facA, facB] },
  });
  await rSame.core.call('memory', {
    action: 'protection', op: 'propose', label: 'home', player: PLAYER, pos: { x: 5, y: 64, z: 0 },
    meta: { radius: 3, down: 2, up: 2, facilities: [facB, facA] },
  });
  rSame.sayOwner('好');
  assert.equal((await rSame.core.call('memory', { action: 'protection', op: 'list' })).facilities.length, 2);
});
