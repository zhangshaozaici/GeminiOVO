import test from 'node:test';
import assert from 'node:assert/strict';
import { DaemonCore, EventLog } from '../../dist/daemon/index.js';
import { BlockWritePolicy, OwnerRegistry } from '../../dist/policy/index.js';
import { FakeBodyAdapter } from '../../dist-test/fake-body-adapter.js';

const WORLD = 'a5-world';
const DIM = 'overworld';
const pt = (x) => ({ x, y: 64, z: -2 });

function makeOk(returned) {
  return { state: 'ok', effects: 'confirmed', returned: { status: 'ok', effects: 'confirmed', ...returned } };
}

async function createRig(t, { inventory = {}, simulated } = {}) {
  let now = 100_000;
  const clock = () => now;
  const tick = (ms) => { now += ms; };
  const body = new FakeBodyAdapter({
    position: pt(3),
    blockPolicy: new BlockWritePolicy(),
    inventory: { dirt: 1, raw_iron: 0, iron_pickaxe: 1, ...inventory },
  });
  const calls = [];
  const runner = simulated
    ? {
        start(opts) {
          calls.push({ playbook: opts.playbook, params: structuredClone(opts.params) });
          return { done: Promise.resolve(simulated(opts, { body, core, tick })), stop() {}, softYield() {} };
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
  await core.call('connect', { profile: 'local' });
  return { core, body, calls, tick };
}

function injectLoad(core, x, item, inputItem, count) {
  const stationPos = pt(x);
  const invocation = { id: 'load', playbook: 'produce', params: { method: 'smelt', item, stationPos, count, wait: false } };
  const receipt = makeOk({
    playbook: 'produce', reason: 'smelt_loaded', phase: 'smelt_loaded', objective_complete: false, loaded: true,
    item, inputItem, methodUsed: 'smelt', stationPos, dimension: DIM, furnaceType: 'furnace',
    targetCount: count, confirmed: 0, remaining: count, loadedInput: count, fuelUnits: 8, cookTicks: 200, expectedReadyMs: 30_000,
  });
  assert.ok(core.smeltWatch.recordFromReceipt({ worldKey: WORLD, invocation, receipt }));
}

test('R06 & R07: self-reported 64 without inventory gain never credits objective; unmet explicit objective does not report completed', async (t) => {
  const goal = { item: 'raw_iron', target: 64, basis: 'collected' };

  // R06: real ScriptRunner returns { confirmed: 64 } with zero inventory delta -> confirmed stays 0, escalates on zero progress
  const rig6 = await createRig(t);
  const r6 = await rig6.core.call('run_script', {
    request_id: 'r06-selfreport',
    pipeline: {
      op: 'start',
      objective: goal,
      limits: { max_trips: 3 },
      steps: [{ id: 'work', code: 'return { confirmed: 64 };', expect: { item: 'dirt', min: 1 }, next: 'work' }],
    },
  });
  const st6 = await rig6.core.call('status', { plan_id: r6.plan_id });
  assert.equal(st6.remaining_need?.confirmed, 0);
  assert.equal(st6.remaining_need?.remaining, 64);
  assert.notEqual(st6.state, 'completed');

  // R07: read-only step finishes cleanly while explicit objective still needs 64 -> needs_attention (objective_unmet)
  const rig7 = await createRig(t);
  const r7 = await rig7.core.call('run_script', {
    request_id: 'r07-unmet',
    pipeline: {
      op: 'start',
      objective: goal,
      steps: [{ id: 'check', code: 'return true;', expect: { item: 'dirt', min: 1 } }],
    },
  });
  const st7 = await rig7.core.call('status', { plan_id: r7.plan_id });
  assert.equal(st7.state, 'needs_attention');
  assert.equal(st7.blocker?.reason, 'objective_unmet');
  assert.equal(st7.remaining_need?.remaining, 64);
});

test('R08 & Probe 3: gold_ingot never credits iron_ingot at same furnace; stationPos/furnacePos/pos all dispatch 8 at B regardless of registration order', async (t) => {
  // R08: load iron_ingot at x=4, collect gold_ingot at x=4 -> iron_ingot watch stays uncollected
  const r8 = await createRig(t, {
    simulated: (opts, { body }) => {
      body.inventory[opts.params.item] = (body.inventory[opts.params.item] ?? 0) + opts.params.count;
      return makeOk({
        playbook: 'produce', phase: 'smelt_collected', objective_complete: true,
        item: opts.params.item, methodUsed: 'smelt', stationPos: opts.params.stationPos, dimension: DIM,
        confirmed: opts.params.count, confirmedByItem: { [opts.params.item]: opts.params.count },
        remaining: 0, shortfall: 0,
      });
    },
  });
  injectLoad(r8.core, 4, 'iron_ingot', 'raw_iron', 3);
  r8.tick(31_000);
  await r8.core.call('run_script', {
    request_id: 'r08-gold',
    playbook: 'produce',
    params: { method: 'smelt', item: 'gold_ingot', stationPos: pt(4), count: 3, collectOnly: true },
  });
  const watchesAfterGold = (await r8.core.call('status', {})).smelt_watches;
  const ironWatch = watchesAfterGold.find((w) => w.outputItem === 'iron_ingot');
  assert.ok(ironWatch, 'iron_ingot watch must remain intact');
  assert.equal(ironWatch.collectedCount, 0);
  assert.equal(ironWatch.remaining, 3);

  // Positive control: collecting iron_ingot at x=4 completes the iron_ingot watch
  await r8.core.call('run_script', {
    request_id: 'r08-iron',
    playbook: 'produce',
    params: { method: 'smelt', item: 'iron_ingot', stationPos: pt(4), count: 3, collectOnly: true },
  });
  const watchesAfterIron = (await r8.core.call('status', {})).smelt_watches;
  assert.ok(watchesAfterIron.some((w) => w.outputItem === 'iron_ingot' && w.collectedCount === 3 && w.objectiveComplete));

  // Probe 3: A(x=1, rem=2) & B(x=2, rem=8), all 3 aliases and both registration orders dispatch count=8 to x=2
  for (const [alias, order] of [
    ['stationPos', [1, 2]],
    ['furnacePos', [1, 2]],
    ['pos', [1, 2]],
    ['stationPos', [2, 1]],
    ['stationPos', [2]],
  ]) {
    const rig = await createRig(t, {
      simulated: (opts) => makeOk({
        playbook: 'produce', item: opts.params.item, confirmed: opts.params.count, remaining: 0,
      }),
    });
    for (const x of order) injectLoad(rig.core, x, 'iron_ingot', 'raw_iron', x === 1 ? 2 : 8);
    rig.tick(31_000);
    await rig.core.call('run_script', {
      request_id: `probe3-${alias}-${order.join('')}`,
      pipeline: {
        op: 'start',
        steps: [{
          id: 'collect',
          playbook: 'produce',
          params: { method: 'smelt', item: 'iron_ingot', count: 8, collectOnly: true, [alias]: pt(2) },
        }],
      },
    });
    assert.equal(rig.calls[0]?.params?.stationPos?.x, 2, `${alias}/${order}`);
    assert.equal(rig.calls[0]?.params?.count, 8, `${alias}/${order} must dispatch 8, not A's 2`);
  }
});

function makeLoadReceipt(stationPos, count, { dimension = DIM, item = 'iron_ingot', inputItem = 'raw_iron', unknown = false } = {}) {
  if (unknown) {
    return {
      state: 'ok', effects: 'unknown',
      returned: {
        status: 'escalate', playbook: 'produce', reason: 'unconfirmed_effect', phase: 'reconcile_required', effects: 'unknown',
        stationPos, dimension, item, inputItem, confirmed: 0, remaining: count,
        reconciliation: { operation: 'smelt_load', stationPos, dimension, item, inputItem, expectedDelta: count },
      },
    };
  }
  return makeOk({
    playbook: 'produce', methodUsed: 'smelt', reason: 'smelt_loaded', phase: 'smelt_loaded', item, inputItem,
    targetCount: count, stationPos, dimension, loaded: true, remaining: count, loadedInput: count,
    confirmed: 0, expectedReadyMs: 30_000, objective_complete: false,
  });
}

function makeCollectReceipt(stationPos, confirmed, remaining, { dimension = DIM, item = 'iron_ingot', stillSmelting = false } = {}) {
  return makeOk({
    playbook: 'produce', methodUsed: 'smelt', phase: remaining === 0 ? 'smelt_collected' : 'shortfall',
    reason: remaining === 0 ? 'smelt_collected' : 'partial_collected', item, stationPos, dimension,
    confirmed, confirmedByItem: { [item]: confirmed }, remaining, stillSmelting,
    ...(stillSmelting ? { expectedReadyMs: 10_000 } : {}), objective_complete: remaining === 0,
  });
}

test('N10: two real plans loading at the same furnace in [8,2] and [2,8] orders keep distinct watches and isolate collectOnly', async (t) => {
  for (const counts of [[8, 2], [2, 8]]) {
    const rig = await createRig(t, {
      simulated: (opts, { body }) => {
        if (opts.params?.wait === false) return makeLoadReceipt(opts.params.stationPos, opts.params.count);
        body.inventory.iron_ingot = (body.inventory.iron_ingot ?? 0) + opts.params.count;
        return makeCollectReceipt(opts.params.stationPos, opts.params.count, 0);
      },
    });
    const furnacePos = pt(5);
    const plans = [];
    for (const n of counts) {
      const res = await rig.core.call('run_script', {
        request_id: `n10-${counts.join('')}-${n}`,
        pipeline: {
          op: 'start',
          steps: [
            { id: 'load', playbook: 'produce', params: { method: 'smelt', item: 'iron_ingot', stationPos: furnacePos, count: n, wait: false } },
            { id: 'take', playbook: 'produce', params: { method: 'smelt', item: 'iron_ingot', stationPos: furnacePos, count: n, collectOnly: true } },
          ],
        },
      });
      assert.equal(res.plan_state, 'needs_attention');
      assert.equal(res.blocker?.reason, 'awaiting_smelt_checkback');
      plans.push(res);
    }

    const watches = (await rig.core.call('status', {})).smelt_watches ?? [];
    assert.equal(watches.length, 2, `order=${counts.join(',')} must retain both active watches`);
    const w0 = watches.find((w) => w.planId === plans[0].plan_id);
    const w1 = watches.find((w) => w.planId === plans[1].plan_id);
    assert.ok(w0 && w1 && w0.watchId !== w1.watchId);
    assert.equal(w0.remaining, counts[0]);
    assert.equal(w1.remaining, counts[1]);

    // Unowned ad-hoc collectOnly with ambiguous plans must not steal or clamp either plan's watch
    rig.tick(31_000);
    rig.core.smeltWatch.evaluateDueWatches();
    await rig.core.call('run_script', {
      request_id: `n10-adhoc-${counts.join('')}`, playbook: 'produce',
      params: { method: 'smelt', item: 'iron_ingot', stationPos: furnacePos, count: 1, collectOnly: true },
    });
    assert.equal(rig.core.smeltWatch.getWatch(w0.watchId)?.remaining, counts[0]);
    assert.equal(rig.core.smeltWatch.getWatch(w1.watchId)?.remaining, counts[1]);

    // Resuming plan 0 collects its exact target count without disturbing plan 1
    const r0 = await rig.core.call('run_script', {
      request_id: `n10-res0-${counts.join('')}`,
      pipeline: { op: 'resume', plan_id: plans[0].plan_id, expected_rev: plans[0].plan_rev },
    });
    assert.equal(r0.plan_state, 'completed');
    assert.equal(rig.calls.at(-1)?.params?.count, counts[0]);
    assert.equal(rig.core.smeltWatch.getWatch(w0.watchId)?.phase, 'smelt_collected');
    assert.equal(rig.core.smeltWatch.getWatch(w1.watchId)?.phase, 'due_for_check');
    assert.equal(rig.core.smeltWatch.getWatch(w1.watchId)?.remaining, counts[1]);

    const r1 = await rig.core.call('run_script', {
      request_id: `n10-res1-${counts.join('')}`,
      pipeline: { op: 'resume', plan_id: plans[1].plan_id, expected_rev: plans[1].plan_rev },
    });
    assert.equal(r1.plan_state, 'completed');
    assert.equal(rig.calls.at(-1)?.params?.count, counts[1]);
    assert.equal(rig.core.smeltWatch.getWatch(w1.watchId)?.phase, 'smelt_collected');
  }
});

test('N11 & C3: cross-dimension watches never cross-match regardless of insertion order, and real dimension switch cancels stale reminders', async (t) => {
  const furnacePos = pt(5);
  const setupCrossDim = async (order, bodyDim) => {
    const rig = await createRig(t, {
      simulated: (opts) => makeCollectReceipt(opts.params.stationPos, opts.params.count, 0, { dimension: bodyDim }),
    });
    rig.body.worldDimension = bodyDim;
    for (const [dim, count] of order) {
      rig.core.smeltWatch.recordFromReceipt({
        worldKey: WORLD, dimension: dim,
        invocation: { playbook: 'produce', params: { method: 'smelt', item: 'iron_ingot', stationPos: furnacePos, count, wait: false } },
        receipt: makeLoadReceipt(furnacePos, count, { dimension: dim }),
      });
    }
    rig.tick(31_000);
    await rig.core.call('run_script', {
      request_id: `n11-${bodyDim}-${order.map(([d]) => d).join('-')}`,
      pipeline: { op: 'start', steps: [{ id: 'take', playbook: 'produce', params: { method: 'smelt', item: 'iron_ingot', stationPos: furnacePos, count: 8, collectOnly: true } }] },
    });
    return rig;
  };

  for (const order of [[['overworld', 8], ['the_nether', 2]], [['the_nether', 2], ['overworld', 8]]]) {
    const owRig = await setupCrossDim(order, 'overworld');
    assert.equal(owRig.calls[0]?.params?.count, 8, `overworld order=${JSON.stringify(order)}`);
    const netherRig = await setupCrossDim(order, 'the_nether');
    assert.equal(netherRig.calls[0]?.params?.count, 2, `the_nether order=${JSON.stringify(order)}`);
  }

  // C3 positive control: single watch in current dimension keeps requested count=8
  assert.equal((await setupCrossDim([['overworld', 8]], 'overworld')).calls[0]?.params?.count, 8);

  // Real dimension switch lifecycle bumps epoch and rejects stale reminder from previous dimension
  const switchRig = await createRig(t);
  const w = switchRig.core.smeltWatch.recordFromReceipt({
    worldKey: WORLD, dimension: 'overworld',
    invocation: { playbook: 'produce', params: { method: 'smelt', item: 'iron_ingot', stationPos: furnacePos, count: 8, wait: false } },
    receipt: makeLoadReceipt(furnacePos, 8, { dimension: 'overworld' }),
  });
  const epochBefore = switchRig.core.epoch;
  switchRig.body.worldDimension = 'the_nether';
  switchRig.body.emit('lifecycle', { epoch: epochBefore, type: 'dimension', dimension: 'the_nether' });
  assert.ok(switchRig.core.epoch > epochBefore);
  await new Promise((r) => setTimeout(r, 10));
  switchRig.tick(31_000);
  const rem = switchRig.core.smeltWatch.deliverReminder({ watchId: w.watchId, epoch: epochBefore });
  assert.equal(rem.accepted, false);
  assert.equal(rem.reason, 'watch_cancelled');
  assert.equal(switchRig.core.smeltWatch.evaluateDueWatches(), 0);
});

test('N12: RECONCILE_REQUIRED watch survives subsequent normal smelt_loaded via direct, pipeline, and standalone queue paths', async (t) => {
  const furnacePos = pt(6);
  const directRig = await createRig(t);
  const unk = directRig.core.smeltWatch.recordFromReceipt({
    worldKey: WORLD, jobId: 'n12-unk-direct',
    invocation: { playbook: 'produce', params: { method: 'smelt', item: 'iron_ingot', stationPos: furnacePos, count: 8, wait: false } },
    receipt: makeLoadReceipt(furnacePos, 8, { unknown: true }),
  });
  assert.equal(unk?.phase, 'reconcile_required');
  const normal = directRig.core.smeltWatch.recordFromReceipt({
    worldKey: WORLD, jobId: 'n12-ok-direct',
    invocation: { playbook: 'produce', params: { method: 'smelt', item: 'iron_ingot', stationPos: furnacePos, count: 2, wait: false } },
    receipt: makeLoadReceipt(furnacePos, 2),
  });
  assert.ok(normal && normal.watchId !== unk.watchId && normal.phase === 'smelt_loaded');
  assert.equal((await directRig.core.call('status', {})).pending_reconciliations?.length, 1);
  assert.equal(directRig.core.smeltWatch.getWatch(unk.watchId)?.phase, 'reconcile_required');

  let mode = 'unknown_load';
  const wrapRig = await createRig(t, {
    simulated: (opts) => mode === 'unknown_load'
      ? makeLoadReceipt(opts.params.stationPos, opts.params.count, { unknown: true })
      : opts.params?.collectOnly
        ? makeCollectReceipt(opts.params.stationPos, opts.params.count, 0)
        : makeLoadReceipt(opts.params.stationPos, opts.params.count),
  });
  const unkPipeRes = await wrapRig.core.call('run_script', {
    request_id: 'n12-pipe-unk',
    pipeline: { op: 'start', steps: [{ id: 'load', playbook: 'produce', params: { method: 'smelt', item: 'iron_ingot', stationPos: furnacePos, count: 4, wait: false } }] },
  });
  assert.equal(unkPipeRes.effects, 'unknown');
  assert.equal(unkPipeRes.plan_state, 'needs_attention');
  assert.equal((await wrapRig.core.call('status', {})).pending_reconciliations?.length, 1);

  mode = 'normal_load';
  const qRes = await wrapRig.core.call('run_script', {
    request_id: 'n12-queue-load', playbook: 'produce',
    params: { method: 'smelt', item: 'iron_ingot', stationPos: furnacePos, count: 2, wait: false },
  });
  assert.equal(qRes.state, 'ok');
  const pRes = await wrapRig.core.call('run_script', {
    request_id: 'n12-pipe-load',
    pipeline: { op: 'start', steps: [{ id: 'load', playbook: 'produce', params: { method: 'smelt', item: 'iron_ingot', stationPos: furnacePos, count: 3, wait: false } }] },
  });
  assert.equal(pRes.plan_state, 'completed');

  const stWrap = await wrapRig.core.call('status', {});
  assert.equal(stWrap.pending_reconciliations?.length, 1);
  assert.equal((stWrap.smelt_watches ?? []).filter((w) => w.phase === 'reconcile_required').length, 1);
  assert.equal((stWrap.smelt_watches ?? []).filter((w) => w.phase === 'smelt_loaded').length, 2);
});

test('SmeltWatch: same-location different outputs, stale dispatch planRev on revise, and duplicate collect idempotency', async (t) => {
  const furnacePos = pt(7);
  const diffRig = await createRig(t);
  const wIron = diffRig.core.smeltWatch.recordFromReceipt({
    worldKey: WORLD, jobId: 'diff-iron',
    invocation: { playbook: 'produce', params: { method: 'smelt', item: 'iron_ingot', stationPos: furnacePos, count: 6, wait: false } },
    receipt: makeLoadReceipt(furnacePos, 6, { item: 'iron_ingot', inputItem: 'raw_iron' }),
  });
  const wGold = diffRig.core.smeltWatch.recordFromReceipt({
    worldKey: WORLD, jobId: 'diff-gold',
    invocation: { playbook: 'produce', params: { method: 'smelt', item: 'gold_ingot', stationPos: furnacePos, count: 4, wait: false } },
    receipt: makeLoadReceipt(furnacePos, 4, { item: 'gold_ingot', inputItem: 'raw_gold' }),
  });
  assert.ok(wIron && wGold && wIron.watchId !== wGold.watchId);

  const partialInv = { playbook: 'produce', params: { method: 'smelt', item: 'iron_ingot', stationPos: furnacePos, count: 6, collectOnly: true } };
  const partialRec = makeCollectReceipt(furnacePos, 2, 4, { item: 'iron_ingot', stillSmelting: true });
  const c1 = diffRig.core.smeltWatch.recordFromReceipt({ worldKey: WORLD, jobId: 'col-dup-1', invocation: partialInv, receipt: partialRec });
  const c1Dup = diffRig.core.smeltWatch.recordFromReceipt({ worldKey: WORLD, jobId: 'col-dup-1', invocation: partialInv, receipt: structuredClone(partialRec) });
  assert.equal(c1?.collectedCount, 2);
  assert.equal(c1Dup?.collectedCount, 2);
  assert.equal(c1Dup?.remaining, 4);

  const fullRec = makeCollectReceipt(furnacePos, 4, 0, { item: 'iron_ingot', stillSmelting: false });
  const c2 = diffRig.core.smeltWatch.recordFromReceipt({ worldKey: WORLD, jobId: 'col-dup-2', invocation: partialInv, receipt: fullRec });
  const c2Dup = diffRig.core.smeltWatch.recordFromReceipt({ worldKey: WORLD, jobId: 'col-dup-2', invocation: partialInv, receipt: structuredClone(fullRec) });
  assert.equal(c2?.phase, 'smelt_collected');
  assert.equal(c2?.collectedCount, 6);
  assert.equal(c2Dup?.watchId, c2?.watchId);
  assert.equal(diffRig.core.smeltWatch.listWatches(WORLD).filter((w) => w.outputItem === 'iron_ingot').length, 1);
  assert.equal(diffRig.core.smeltWatch.getWatch(wGold.watchId)?.remaining, 4);

  const loadGate = Promise.withResolvers();
  let loadStartedResolve;
  const loadStarted = new Promise((r) => { loadStartedResolve = r; });
  const revRig = await createRig(t, {
    simulated: (opts) => opts.params?.wait === false ? (loadStartedResolve(), loadGate.promise) : makeOk({ playbook: 'survey' }),
  });
  const planP = revRig.core.call('run_script', {
    request_id: 'stale-rev-start', sync_wait_ms: 5000,
    pipeline: {
      op: 'start',
      steps: [
        { id: 'load', playbook: 'produce', params: { method: 'smelt', item: 'iron_ingot', stationPos: furnacePos, count: 4, wait: false } },
        { id: 'after', playbook: 'produce', params: { method: 'craft', item: 'bucket', count: 1 } },
      ],
    },
  });
  try {
    await loadStarted;
    const startPlanId = [...revRig.core.plans.keys()][0];
    const revRes = await revRig.core.call('run_script', {
      request_id: 'stale-rev-revise',
      pipeline: { op: 'revise', plan_id: startPlanId, expected_rev: 1, tail: [{ id: 'done', code: 'return true;', expect: { item: 'dirt', min: 1 } }] },
    });
    assert.equal(revRes.plan_rev, 2);
  } finally {
    loadGate.resolve(makeLoadReceipt(furnacePos, 4));
  }
  await planP;
  const watches = revRig.core.smeltWatch.listWatches(WORLD);
  assert.equal(watches.length, 1);
  assert.equal(watches[0].planRev, 1, 'late receipt must keep dispatch-time planRev=1, never mutated plan.rev=2');
  assert.equal(watches[0].phase, 'cancelled');
  revRig.tick(31_000);
  assert.equal(revRig.core.smeltWatch.evaluateDueWatches(), 0);
});
