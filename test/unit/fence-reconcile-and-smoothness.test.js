import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import minecraftData from 'minecraft-data';
import { Vec3 } from 'vec3';

import { CONNECTION_STATES as C, EFFECT_CERTAINTY as FX, ERROR_CODES as E } from '../../dist/contracts/index.js';
import { createMutationRecord } from '../../dist/body/action-txn.js';
import { PlacementVerifier } from '../../dist/body/placement-verifier.js';
import { DigAndPlaceDriver } from '../../dist/body/v5/dig-and-place-driver.js';
import { TerrainView } from '../../dist/body/navigation/index.js';
import { DaemonCore } from '../../dist/daemon/daemon-core.js';
import { OwnerRegistry } from '../../dist/policy/index.js';
import { FakeBodyAdapter } from '../../dist-test/fake-body-adapter.js';

const mcData = minecraftData('1.20.1');

async function waitUntil(pred, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.ok(pred(), `waitUntil timed out after ${timeoutMs}ms`);
}

function makeDigWorld(blocksMap) {
  const body = Object.assign(new EventEmitter(), {
    epoch: 1,
    dimension: () => 'overworld',
    authoritativeInventorySeq: () => 0,
    authoritativeCount: () => 0,
    observedBlock: (pos) => {
      const k = `${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`;
      const row = blocksMap.get(k);
      if (row && row.loaded === false) return null;
      return row ?? { name: 'air', stateId: mcData.blocksByName.air.defaultState, properties: {} };
    },
  });
  return body;
}

test('Track F-1: PlacementVerifier post-TTL dig reconciliation downgrades verified-intact blocks to dig_confirm_timeout while keeping unloaded blocks unknown', async (t) => {
  const stoneId = mcData.blocksByName.stone.defaultState;
  const airId = mcData.blocksByName.air.defaultState;
  const posIntact = { x: 2, y: 64, z: 0 };
  const posUnloaded = { x: 3, y: 64, z: 0 };
  const posBroken = { x: 4, y: 64, z: 0 };
  const blocks = new Map([
    ['2,64,0', { name: 'stone', stateId: stoneId, properties: {}, loaded: true }],
    ['3,64,0', { name: null, stateId: null, properties: {}, loaded: false }],
    ['4,64,0', { name: 'stone', stateId: stoneId, properties: {}, loaded: true }],
  ]);
  const body = makeDigWorld(blocks);
  const verifier = new PlacementVerifier(body, {
    timeoutMs: 25,
    digConfirmTimeoutMs: 25,
    uncertainTtlMs: 300,
  });
  t.after(() => verifier.dispose());

  // Case A: dig times out -> authoritative inbound serverBlock re-sends prevStateId -> reconciled intact & fence released
  const mutA = createMutationRecord();
  await assert.rejects(
    verifier.verifyDig({ epoch: 1, pos: posIntact, prevStateId: stoneId, mutationRecord: mutA }, async () => true),
    { code: E.UNCONFIRMED_EFFECT },
  );
  assert.equal(verifier.isWriteLocked(posIntact), true);
  assert.equal(typeof verifier.reconcileUncertainDig, 'function', 'PlacementVerifier must expose reconcileUncertainDig');
  const recAPromise = verifier.reconcileUncertainDig({ epoch: 1, pos: posIntact, prevStateId: stoneId });
  setTimeout(() => {
    body.emit('serverBlock', { epoch: 1, pos: posIntact, state: 'stone', stateId: stoneId, properties: {}, dimension: 'overworld' });
  }, 15);
  const recA = await recAPromise;
  assert.equal(recA.outcome, 'intact', JSON.stringify(recA));
  assert.equal(verifier.isWriteLocked(posIntact), false, 'intact serverBlock reconciliation must release write fence');
  assert.equal(mutA.hasPendingMutation(), false, 'intact serverBlock reconciliation must reject pending mutation token');

  // Case B: true server silence (no inbound serverBlock packet) -> strictly stays unknown AND keeps write fence locked!
  const mutB = createMutationRecord();
  await assert.rejects(
    verifier.verifyDig({ epoch: 1, pos: posUnloaded, prevStateId: stoneId, mutationRecord: mutB }, async () => true),
    { code: E.UNCONFIRMED_EFFECT },
  );
  const recB = await verifier.reconcileUncertainDig({ epoch: 1, pos: posUnloaded, prevStateId: stoneId });
  assert.equal(recB.outcome, 'unknown', JSON.stringify(recB));
  assert.equal(verifier.isWriteLocked(posUnloaded), true, 'server silence must keep write fence locked');
  assert.equal(mutB.hasPendingMutation(), true, 'server silence must keep unresolved mutation');

  // Case C: late chunk update reflects air -> confirmed broken!
  const mutC = createMutationRecord();
  await assert.rejects(
    verifier.verifyDig({ epoch: 1, pos: posBroken, prevStateId: stoneId, mutationRecord: mutC }, async () => true),
    { code: E.UNCONFIRMED_EFFECT },
  );
  blocks.set('4,64,0', { name: 'air', stateId: airId, properties: {}, loaded: true });
  const recC = await verifier.reconcileUncertainDig({ epoch: 1, pos: posBroken, prevStateId: stoneId });
  assert.equal(recC.outcome, 'broken', JSON.stringify(recC));
  assert.equal(verifier.isWriteLocked(posBroken), false);
  assert.equal(mutC.hasConfirmedMutation(), true);

  // Case D: closed-loop DigAndPlaceDriver.digAt downgrades intact post-TTL dig to confirmed dig_confirm_timeout
  const posLoop = { x: 2, y: 64, z: 0 };
  blocks.set('2,64,0', { name: 'stone', stateId: stoneId, properties: {}, loaded: true });
  const pick = { slot: 36, name: 'iron_pickaxe', type: mcData.itemsByName.iron_pickaxe.id, count: 1 };
  const terrainBot = {
    blockAt: (v) => {
      const x = Math.floor(v.x), y = Math.floor(v.y), z = Math.floor(v.z);
      const isTarget = x === 2 && y === 64 && z === 0;
      const name = y <= 63 || isTarget ? 'stone' : 'air';
      const def = mcData.blocksByName[name];
      return {
        name,
        position: new Vec3(x, y, z),
        stateId: def.defaultState,
        hardness: def.hardness,
        diggable: name !== 'air',
        boundingBox: name === 'air' ? 'empty' : 'block',
        shapes: name === 'air' ? [] : [[0, 0, 0, 1, 1, 1]],
        metadata: 0,
        _properties: {},
        getProperties: () => ({}),
      };
    },
  };
  const terrain = new TerrainView(terrainBot, mcData);
  const loopBot = {
    entity: { position: new Vec3(0.5, 64, 0.5), onGround: true, eyeHeight: 1.62, width: 0.6, height: 1.8, effects: {} },
    game: { dimension: 'overworld' },
    registry: mcData,
    entities: {},
    heldItem: pick,
    quickBarSlot: 0,
    lookAt: async () => {},
    dig: async () => true,
  };
  const loopDriver = {
    epoch: 1,
    data: mcData,
    profile: { name: 'local' },
    session: { dimension: 'overworld', activeDigKeys: new Map(), foregroundAnchors: [] },
    ledger: { item: (slot) => (slot === 36 ? pick : null) },
    worldQuery: { localSectionRev: () => 1 },
    terrain: () => terrain,
    rawBlock: (p) => terrainBot.blockAt(p),
    authoritativeItems: () => [pick],
    authoritativeCount: () => 0,
    dropNames: () => new Set(['cobblestone']),
    equip: async () => ({ ok: true }),
    unequipHand: async () => ({ ok: true }),
    verifier,
    operation: async (ctx, fn) => {
      const ac = new AbortController();
      return fn({ bot: loopBot, guard: () => {}, signal: ac.signal, epoch: 1, isReflex: false, mutationRecord: createMutationRecord() });
    },
  };
  const dnp = new DigAndPlaceDriver(loopDriver);
  // Simulate server sending authoritative intact rollback serverBlock (stone stateId) during reconciliation
  const loopPromise = dnp.digAt(posLoop, { expectedBlock: 'stone', autoApproach: false, collect: false }, () => {}, verifier);
  setTimeout(() => {
    body.emit('serverBlock', { epoch: 1, pos: posLoop, state: 'stone', stateId: stoneId, properties: {}, dimension: 'overworld' });
  }, 40);
  const loopRes = await loopPromise;
  assert.equal(loopRes.status, 'blocked', JSON.stringify(loopRes));
  assert.equal(loopRes.reason, 'dig_confirm_timeout', JSON.stringify(loopRes));
  assert.equal(loopRes.effects, FX.CONFIRMED, JSON.stringify(loopRes));
  assert.equal(verifier.isWriteLocked(posLoop), false);

  // Case E (Review P0-2): late block_change confirms break, then cell is replaced by same prevStateId before poll wakes -> stays broken & confirmed!
  const posReplaced = { x: 5, y: 64, z: 0 };
  blocks.set('5,64,0', { name: 'stone', stateId: stoneId, properties: {} });
  const mutE = createMutationRecord();
  await assert.rejects(
    verifier.verifyDig({ epoch: 1, pos: posReplaced, prevStateId: stoneId, mutationRecord: mutE }, async () => true),
    { code: E.UNCONFIRMED_EFFECT },
  );
  const recEPromise = verifier.reconcileUncertainDig({ epoch: 1, pos: posReplaced, prevStateId: stoneId });
  // Simulate late block_change to air followed immediately by piston/cobble-gen replacing with stone
  body.emit('serverBlock', { epoch: 1, pos: posReplaced, state: 'air', stateId: airId, properties: {}, dimension: 'overworld' });
  blocks.set('5,64,0', { name: 'stone', stateId: stoneId, properties: {} });
  const recE = await recEPromise;
  assert.equal(recE.outcome, 'broken', JSON.stringify(recE));
  assert.equal(mutE.hasConfirmedMutation(), true, 'late-confirmed mutation must never be overwritten to rejected');

  // Case F (Review P1-3): aborting op.signal during digAt reconcileUncertainDig throws abort error instead of returning unconfirmed
  const abortAc = new AbortController();
  const slowVerifier = new PlacementVerifier(body, { timeoutMs: 25, digConfirmTimeoutMs: 25, uncertainTtlMs: 600 });
  t.after(() => slowVerifier.dispose());
  const abortDriver = {
    ...loopDriver,
    verifier: slowVerifier,
    operation: async (_ctx, fn) => fn({
      bot: loopBot,
      guard: () => { if (abortAc.signal.aborted) throw abortAc.signal.reason; },
      signal: abortAc.signal,
      epoch: 1,
      isReflex: false,
      mutationRecord: createMutationRecord(),
    }),
  };
  const dnpAbort = new DigAndPlaceDriver(abortDriver);
  setTimeout(() => abortAc.abort(new Error('owner_stop_during_reconcile')), 60);
  await assert.rejects(
    dnpAbort.digAt(posLoop, { expectedBlock: 'stone', autoApproach: false, collect: false }, () => {}, slowVerifier),
    (err) => err?.code === E.INTERRUPTED || err?.code === E.UNCONFIRMED_EFFECT,
  );
});

test('Track F-2: JobQueueManager treats confirmed missing_coal, no_eligible_mob_killed, and dig_confirm_timeout as soft blockers without pausing queue', async (t) => {
  for (const softReason of ['missing_coal', 'no_eligible_mob_killed', 'dig_confirm_timeout']) {
    const body = new FakeBodyAdapter({ position: { x: 0.5, y: 64, z: 0.5 } });
    body.connect('local', 1);
    const launched = [];
    const runner = {
      start: (code) => {
        const d = Promise.withResolvers();
        launched.push({ code, d });
        return { cancel: () => d.resolve({ state: 'stopped', effects: FX.CONFIRMED }), done: d.promise };
      },
    };
    const core = new DaemonCore({
      body,
      owners: new OwnerRegistry({ owners: ['Alex'] }),
      runner,
      syncWaitMs: 10,
      tracePath: null,
      metricsPath: null,
      memoryDir: null,
      ambientChat: false,
    });
    t.after(async () => {
    for (const item of launched) item.d.resolve({ state: 'stopped', effects: FX.CONFIRMED });
    await core.close();
  });
    core.state = C.READY;
    core.epoch = 1;

    const j1 = await core.call('run_script', { code: 'job-1', request_id: `soft-${softReason}-1`, sync_wait_ms: 0 });
    const j2 = await core.call('run_script', { code: 'job-2', request_id: `soft-${softReason}-2`, sync_wait_ms: 0 });
    assert.equal(j1.state, 'running');
    assert.equal(j2.state, 'queued');

    launched[0].d.resolve({
      state: 'ok',
      effects: FX.CONFIRMED,
      returned: { status: 'escalate', reason: softReason },
    });
    await core.jobs.get(j1.job_id).done;
    await waitUntil(() => core.active?.id === j2.job_id);

    const st = await core.call('status');
    assert.equal(st.queue_paused, false, `confirmed soft blocker "${softReason}" must not pause queue`);
    assert.equal(core.active?.id, j2.job_id, `job-2 must auto-drain after "${softReason}"`);

    launched[1].d.resolve({ state: 'ok', effects: FX.CONFIRMED, returned: { ok: true } });
    await core.jobs.get(j2.job_id).done;
  }
});

test('Track F-3: proactive queue_low_water fires for standalone async long jobs and penultimate 3-step pipeline step', async (t) => {
  const body = new FakeBodyAdapter({ position: { x: 0.5, y: 64, z: 0.5 }, inventory: { stick: 4 } });
  body.connect('local', 1);
  const launched = [];
  const runner = {
    start: (code) => {
      const d = Promise.withResolvers();
      launched.push({ code, d });
      return { cancel: () => d.resolve({ state: 'stopped', effects: FX.CONFIRMED }), done: d.promise };
    },
  };
  const core = new DaemonCore({
    body,
    owners: new OwnerRegistry({ owners: ['Alex'] }),
    runner,
    syncWaitMs: 10,
    asyncLowWaterDelayMs: 60,
    tracePath: null,
    metricsPath: null,
    memoryDir: null,
    ambientChat: false,
  });
  t.after(async () => {
    for (const item of launched) item.d.resolve({ state: 'stopped', effects: FX.CONFIRMED });
    await core.close();
  });
  core.state = C.READY;
  core.epoch = 1;

  // Part 1: standalone long async job with empty queue emits queue_low_water after asyncLowWaterDelayMs
  const cur0 = core.events.seq;
  const solo = await core.call('run_script', { code: 'long-gather', request_id: 'f3-solo', intent: '挖矿', sync_wait_ms: 0 });
  assert.equal(solo.state, 'running');
  const soloPage = await core.call('get_events', { after: cur0, wait_s: 1, wait_mode: 'attention' });
  const soloLw = soloPage.events.find((e) => e.type === 'queue_low_water' && e.active_job_id === solo.job_id);
  assert.ok(soloLw, `expected proactive queue_low_water for standalone running async job, got ${JSON.stringify(soloPage.events)}`);

  launched[0].d.resolve({ state: 'ok', effects: FX.CONFIRMED });
  await core.jobs.get(solo.job_id).done;

  // Part 2: 3-step pipeline emits queue_low_water upon entering penultimate step (step 2 of 3, remaining_steps=1)
  const step = (id) => ({ id, code: `step-${id}`, expect: { item: 'stick', min: 1 } });
  const pipe = await core.call('run_script', {
    request_id: 'f3-pipe',
    intent: '3步流水线',
    pipeline: { op: 'start', steps: [step('s1'), step('s2'), step('s3')] },
    sync_wait_ms: 0,
  });
  assert.equal(pipe.state, 'running');
  const curBeforeS2 = core.events.seq;
  // Finish step 1 -> enters penultimate step 2 (remaining_steps = 1)
  launched[1].d.resolve({ state: 'ok', effects: FX.CONFIRMED });
  const pipePage = await core.call('get_events', { after: curBeforeS2, wait_s: 1, wait_mode: 'attention' });
  const penultLw = pipePage.events.find((e) => e.type === 'queue_low_water' && e.plan_id === pipe.plan_id);
  assert.ok(penultLw, `expected queue_low_water on penultimate step s2, got ${JSON.stringify(pipePage.events)}`);
  assert.equal(penultLw.current_step, 's2');
  assert.equal(penultLw.remaining_steps, 1);

  launched[2].d.resolve({ state: 'ok', effects: FX.CONFIRMED });
  await waitUntil(() => launched.length >= 4);
  launched[3].d.resolve({ state: 'ok', effects: FX.CONFIRMED });
  await core.jobs.get(pipe.job_id).done;
});

test('Track F-4: non-directive owner chat wakes attention get_events immediately during a running async job without interrupting it', async (t) => {
  const body = new FakeBodyAdapter({ position: { x: 0.5, y: 64, z: 0.5 } });
  body.connect('local', 1);
  const launched = [];
  const runner = {
    start: (code) => {
      const d = Promise.withResolvers();
      launched.push({ code, d });
      return { cancel: () => d.resolve({ state: 'stopped', effects: FX.CONFIRMED }), done: d.promise };
    },
  };
  const core = new DaemonCore({
    body,
    owners: new OwnerRegistry({ owners: ['Alex'] }),
    runner,
    syncWaitMs: 10,
    asyncLowWaterDelayMs: 5000,
    tracePath: null,
    metricsPath: null,
    memoryDir: null,
    ambientChat: false,
  });
  t.after(async () => {
    for (const item of launched) item.d.resolve({ state: 'stopped', effects: FX.CONFIRMED });
    await core.close();
  });
  core.state = C.READY;
  core.epoch = 1;

  const job = await core.call('run_script', { code: 'long-job', request_id: 'f4-job', sync_wait_ms: 0 });
  assert.equal(job.state, 'running');
  const afterSeq = core.events.seq;

  const t0 = performance.now();
  const waitPromise = core.call('get_events', { after: afterSeq, wait_s: 3, wait_mode: 'attention' });
  setTimeout(() => {
    body.emit('chat', { name: 'Alex', text: '干得不错，继续加油！', epoch: 1 });
  }, 30);
  const page = await waitPromise;
  const elapsed = performance.now() - t0;

  assert.ok(elapsed < 500, `non-directive chat must wake attention wait promptly (took ${elapsed.toFixed(1)}ms)`);
  assert.ok(page.events.some((e) => e.type === 'query' && e.text.includes('干得不错')), JSON.stringify(page.events));
  assert.equal(core.active?.id, job.job_id, 'non-directive chat must NOT interrupt running job');
  assert.equal(core.active?.stopping, false);

  launched[0].d.resolve({ state: 'ok', effects: FX.CONFIRMED });
  await core.jobs.get(job.job_id).done;
});
