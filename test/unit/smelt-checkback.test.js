import test from 'node:test';
import assert from 'node:assert/strict';

import { validatePlaybookParams } from '#dist/contracts/index.js';
import { hasObjectiveCompletionEvidence } from '#dist/daemon/mission-objective-accounting.js';
import { MissionSupervisor } from '#dist/daemon/mission-supervisor.js';
import { DaemonCore, EventLog, SmeltWatchManager } from '#dist/daemon/index.js';
import { OwnerRegistry } from '#dist/policy/index.js';
import { ScriptRunner } from '#dist/runner/index.js';
import { FakeBodyAdapter } from '../../dist-test/fake-body-adapter.js';

const FURNACE_POS = { x: 4, y: 64, z: -2 };

function makeFurnaceHarness({
  inv = { raw_iron: 8, coal: 2, iron_ingot: 0 },
  blockAtFurnace = 'furnace',
  belowBlock = 'stone',
  slots = { in: null, fuel: null, out: null },
  burn = 0,
  cookProgress = 0,
  cookTicks = 200,
  moveBehavior = null,
  quickMoveBehavior = null,
  syncCookOnWait = false,
} = {}) {
  const bag = { ...inv };
  const f = {
    in: slots.in ? { ...slots.in } : null,
    fuel: slots.fuel ? { ...slots.fuel } : null,
    out: slots.out ? { ...slots.out } : null,
    burn,
    cookProgress,
  };
  const calls = { move: [], quickMove: [], close: 0 };
  const slotOrder = Object.keys(bag);
  const playerSlotsFromBag = () =>
    slotOrder.map((name, i) => ((bag[name] ?? 0) > 0 ? { slot: 9 + i, name, count: bag[name] } : null)).filter(Boolean);

  const dispatch = (id, args) => {
    if (id === 'mc.observe' && args.what === 'state') {
      return { epoch: 1, dimension: 'overworld', pos: { x: 3, y: 64, z: -2 }, inventory: { ...bag }, health: 20, food: 20 };
    }
    if (id === 'mc.observe' && args.what === 'blocks') {
      return {
        blocks: (args.positions ?? []).map((p) => {
          const isF = p.x === FURNACE_POS.x && p.y === FURNACE_POS.y && p.z === FURNACE_POS.z;
          const isB = p.x === FURNACE_POS.x && p.y === FURNACE_POS.y - 1 && p.z === FURNACE_POS.z;
          const block = isF ? blockAtFurnace : isB ? belowBlock : 'stone';
          return { pos: p, state: block === null ? 'unknown' : 'known', block: block ?? undefined, properties: {} };
        }),
      };
    }
    if (id === 'mc.use' && args.via === 'block') {
      if (!['furnace', 'blast_furnace', 'smoker'].includes(blockAtFurnace)) {
        return { status: 'blocked', reason: 'incompatible_window_type', actualType: blockAtFurnace, effects: 'confirmed' };
      }
      return { status: 'ok', effects: 'confirmed', window: { id: 7, type: blockAtFurnace, windowGeneration: 1 } };
    }
    if (id === 'mc.observe' && args.what === 'window') {
      return {
        id: 7, type: blockAtFurnace, windowGeneration: 1, inventoryStart: 3,
        properties: { '0': f.burn, '2': f.cookProgress, '3': cookTicks },
        containerSlots: [f.in, f.fuel, f.out].filter(Boolean),
        playerSlots: playerSlotsFromBag(),
      };
    }
    if (id === 'mc.window' && args.action === 'move') {
      calls.move.push({ ...args });
      if (moveBehavior) {
        const custom = moveBehavior(args, calls.move.length, { bag, f });
        if (custom) return custom;
      }
      const src = playerSlotsFromBag().find((s) => (s.slot - 9) + 3 === args.from);
      const count = Math.min(args.count ?? 1, src?.count ?? 0);
      if (!src || count <= 0) return { status: 'blocked', reason: 'empty_source', effects: 'confirmed' };
      bag[src.name] -= count;
      if (bag[src.name] <= 0) delete bag[src.name];
      if (args.to === 0) f.in = { slot: 0, name: src.name, count: (f.in?.count ?? 0) + count };
      if (args.to === 1) { f.fuel = { slot: 1, name: src.name, count: (f.fuel?.count ?? 0) + count }; f.burn = 1600; }
      return { status: 'ok', effects: 'confirmed', changedSlots: [{ slot: args.to, before: { count: 0 }, after: { count } }] };
    }
    if (id === 'mc.window' && args.action === 'quickMove') {
      calls.quickMove.push({ ...args });
      if (quickMoveBehavior) {
        const custom = quickMoveBehavior(args, calls.quickMove.length, { bag, f });
        if (custom) return custom;
      }
      if (args.slot === 2 && f.out && f.out.count > 0) {
        const taken = f.out.count;
        const name = f.out.name;
        f.out = null;
        bag[name] = (bag[name] ?? 0) + taken;
        return { status: 'ok', effects: 'confirmed', changedSlots: [{ slot: 2, before: { count: taken }, after: { count: 0 } }] };
      }
      return { status: 'blocked', reason: 'empty_slot', effects: 'confirmed' };
    }
    if (id === 'mc.window' && args.action === 'close') { calls.close++; return { status: 'ok', effects: 'confirmed' }; }
    if (id === 'mc.wait' && syncCookOnWait && f.in && f.in.count > 0 && f.burn > 0) {
      f.out = { slot: 2, name: 'iron_ingot', count: (f.out?.count ?? 0) + f.in.count };
      f.in = null; f.fuel = null; f.burn = 0;
      return { status: 'ok', effects: 'confirmed' };
    }
    return { status: 'ok', effects: 'confirmed' };
  };
  return { dispatch, bag, f, calls };
}

test('S1-1: produce async load (wait=false) returns enriched smelt_loaded metadata and unconfirmed load preserves reconciliation clues without replay', async (t) => {
  const runner = new ScriptRunner({ wallMs: 5000, idleTimeoutMs: 3000, overrideDir: null });
  t.after(() => runner.close());

  const h1 = makeFurnaceHarness();
  const r1 = await runner.run(
    { playbook: 'produce', params: validatePlaybookParams('produce', { method: 'smelt', item: 'iron_ingot', count: 8, stationPos: FURNACE_POS, wait: false }) },
    h1.dispatch,
  );
  assert.equal(r1.state, 'ok', JSON.stringify(r1));
  assert.equal(r1.returned?.reason, 'smelt_loaded');
  assert.equal(r1.returned?.phase, 'smelt_loaded');
  assert.equal(r1.returned?.objective_complete, false);
  assert.equal(r1.returned?.loaded, true);
  assert.equal(r1.returned?.confirmed, 0);
  assert.equal(r1.returned?.remaining, 8);
  assert.equal(r1.returned?.targetCount, 8);
  assert.equal(r1.returned?.loadedInput, 8);
  assert.equal(r1.returned?.dimension, 'overworld');
  assert.deepEqual(r1.returned?.stationPos, FURNACE_POS);
  assert.ok(typeof r1.returned?.expectedReadyMs === 'number' && r1.returned.expectedReadyMs >= 60_000);

  const h2 = makeFurnaceHarness({
    moveBehavior: () => ({ status: 'unknown', effects: 'unknown', dispatch: 'inDoubt', reason: 'window_confirm_timeout' }),
  });
  const r2 = await runner.run(
    { playbook: 'produce', params: validatePlaybookParams('produce', { method: 'smelt', item: 'iron_ingot', count: 8, stationPos: FURNACE_POS, wait: false }) },
    h2.dispatch,
  );
  assert.equal(h2.calls.move.length, 1, 'unconfirmed load must not load fuel or auto-replay');
  assert.equal(r2.returned?.effects, 'unknown');
  assert.equal(r2.returned?.phase, 'reconcile_required');
  assert.equal(r2.returned?.reconciliation?.operation, 'smelt_load');
  assert.deepEqual(r2.returned?.reconciliation?.stationPos, FURNACE_POS);
  assert.equal(r2.returned?.reconciliation?.item, 'iron_ingot');
  assert.equal(r2.returned?.reconciliation?.expectedDelta, 8);
});

test('S1-2: produce collectOnly verifies exact furnace, bag delta, shortfalls (fuel, missing/replaced, stolen, partial), unconfirmed collect, and sync compat', async (t) => {
  const runner = new ScriptRunner({ wallMs: 15_000, idleTimeoutMs: 3000, overrideDir: null });
  t.after(() => runner.close());
  const runCollect = (harness, count = 8) =>
    runner.run(
      { playbook: 'produce', params: validatePlaybookParams('produce', { method: 'smelt', item: 'iron_ingot', count, stationPos: FURNACE_POS, collectOnly: true }) },
      harness.dispatch,
    );

  // 1. Full verified collect
  const full = makeFurnaceHarness({ inv: { iron_ingot: 0 }, slots: { out: { slot: 2, name: 'iron_ingot', count: 8 } } });
  const rFull = await runCollect(full, 8);
  assert.equal(rFull.returned?.status, 'ok');
  assert.equal(rFull.returned?.phase, 'smelt_collected');
  assert.equal(rFull.returned?.objective_complete, true);
  assert.equal(rFull.returned?.confirmed, 8);
  assert.equal(rFull.returned?.remaining, 0);
  assert.equal(full.calls.move.length, 0);

  // 2. Window closed with no bag delta must NEVER count as collected
  const phantom = makeFurnaceHarness({
    inv: { iron_ingot: 0 },
    slots: { out: { slot: 2, name: 'iron_ingot', count: 8 } },
    quickMoveBehavior: (_args, _n, { f }) => {
      f.out = null;
      return { status: 'ok', effects: 'confirmed', changedSlots: [{ slot: 2, before: { count: 8 }, after: { count: 0 } }] };
    },
  });
  const rPhantom = await runCollect(phantom, 8);
  assert.equal(rPhantom.returned?.effects, 'unknown');
  assert.equal(rPhantom.returned?.confirmed, 0);
  assert.equal(rPhantom.returned?.remaining, 8);
  assert.equal(rPhantom.returned?.phase, 'reconcile_required');

  // 3. Fuel exhausted (partial 3 collected, 5 raw_iron cold; must NOT reload fuel!)
  const noFuel = makeFurnaceHarness({
    inv: { coal: 4, iron_ingot: 0 },
    slots: { in: { slot: 0, name: 'raw_iron', count: 5 }, out: { slot: 2, name: 'iron_ingot', count: 3 } },
    burn: 0,
  });
  const rNoFuel = await runCollect(noFuel, 8);
  assert.equal(rNoFuel.returned?.status, 'escalate');
  assert.equal(rNoFuel.returned?.reason, 'fuel_exhausted');
  assert.equal(rNoFuel.returned?.phase, 'shortfall');
  assert.equal(rNoFuel.returned?.confirmed, 3);
  assert.equal(rNoFuel.returned?.remaining, 5);
  assert.equal(rNoFuel.returned?.shortfall, 5);
  assert.equal(noFuel.calls.move.length, 0, 'collectOnly must never auto-reload fuel on timer');

  // 4. Furnace missing (air) and furnace replaced (cobblestone)
  const rMissing = await runCollect(makeFurnaceHarness({ inv: {}, blockAtFurnace: 'air' }), 8);
  assert.equal(rMissing.returned?.reason, 'furnace_missing');
  assert.equal(rMissing.returned?.remaining, 8);
  const rReplaced = await runCollect(makeFurnaceHarness({ inv: {}, blockAtFurnace: 'cobblestone' }), 8);
  assert.equal(rReplaced.returned?.reason, 'furnace_replaced');
  assert.equal(rReplaced.returned?.actualBlock, 'cobblestone');

  // 5. Output taken by someone else (2 left, 0 input, 0 remaining output)
  const rStolen = await runCollect(makeFurnaceHarness({ inv: { iron_ingot: 0 }, slots: { out: { slot: 2, name: 'iron_ingot', count: 2 } }, burn: 200 }), 8);
  assert.equal(rStolen.returned?.reason, 'output_missing');
  assert.equal(rStolen.returned?.confirmed, 2);
  assert.equal(rStolen.returned?.shortfall, 6);

  // 6. Partial collect while still actively smelting (4 collected, 4 raw_iron + fuel burning)
  const partial = makeFurnaceHarness({
    inv: { iron_ingot: 0 },
    slots: { in: { slot: 0, name: 'raw_iron', count: 4 }, fuel: { slot: 1, name: 'coal', count: 1 }, out: { slot: 2, name: 'iron_ingot', count: 4 } },
    burn: 400,
  });
  const rPartial = await runCollect(partial, 8);
  assert.equal(rPartial.returned?.reason, 'partial_collected');
  assert.equal(rPartial.returned?.stillSmelting, true);
  assert.equal(rPartial.returned?.confirmed, 4);
  assert.equal(rPartial.returned?.remaining, 4);
  assert.ok(typeof rPartial.returned?.expectedReadyMs === 'number' && rPartial.returned.expectedReadyMs > 0);

  // 7. Unconfirmed collect preserves reconciliation clues and never replays
  const uncCollect = makeFurnaceHarness({
    inv: { iron_ingot: 0 },
    slots: { out: { slot: 2, name: 'iron_ingot', count: 5 } },
    quickMoveBehavior: () => ({ status: 'unknown', effects: 'unknown', dispatch: 'inDoubt', reason: 'window_confirm_timeout' }),
  });
  const rUnc = await runCollect(uncCollect, 8);
  assert.equal(uncCollect.calls.quickMove.length, 1);
  assert.equal(rUnc.returned?.effects, 'unknown');
  assert.equal(rUnc.returned?.phase, 'reconcile_required');
  assert.equal(rUnc.returned?.reconciliation?.operation, 'smelt_collect');
  assert.equal(rUnc.returned?.reconciliation?.expectedDelta, 5);

  // 8. Backward-compatible sync smelt (wait=true)
  const syncH = makeFurnaceHarness({ inv: { raw_iron: 3, coal: 1 }, syncCookOnWait: true });
  const rSync = await runner.run(
    { playbook: 'produce', params: validatePlaybookParams('produce', { method: 'smelt', item: 'iron_ingot', count: 3, stationPos: FURNACE_POS, wait: true, pollMs: 10 }) },
    syncH.dispatch,
  );
  assert.equal(rSync.state, 'ok');
  assert.equal(rSync.returned?.status, 'ok');
  assert.equal(rSync.returned?.confirmed, 3);
  assert.equal(rSync.returned?.remaining, 0);
});

test('S2: MissionSupervisor finishes smelt_loaded cleanly without premature completion and preserves shortfall/reconciliation details', async (t) => {
  const runner = new ScriptRunner({ wallMs: 15_000, idleTimeoutMs: 3000, overrideDir: null });
  t.after(() => runner.close());

  const hLoad = makeFurnaceHarness({ inv: { raw_iron: 4, coal: 1, iron_ingot: 0 } });
  const body = {
    epoch: 1,
    snapshot: () => ({ epoch: 1, dimension: 'overworld', pos: { x: 3, y: 64, z: -2 }, inventory: { ...hLoad.bag }, health: 20, food: 20 }),
    slotSnapshot: () => ({ epoch: 1, stale: false, slots: Object.entries(hLoad.bag).map(([name, count], i) => ({ slot: 9 + i, name, count, state: 'known' })) }),
  };
  const supervisor = new MissionSupervisor({ getRunner: () => runner, getBody: () => body });

  const loadParams = validatePlaybookParams('produce', { method: 'smelt', item: 'iron_ingot', count: 4, stationPos: FURNACE_POS, wait: false });
  const loadRes = await supervisor.start({ playbook: 'produce', params: loadParams }, { dispatch: hLoad.dispatch }).done;
  assert.equal(loadRes.state, 'ok');
  assert.equal(loadRes.returned?.phase, 'smelt_loaded');
  assert.equal(loadRes.returned?.objective_complete, false);
  assert.equal(loadRes.returned?.remaining, 4);
  assert.equal(hasObjectiveCompletionEvidence({ retObj: loadRes.returned, segRes: loadRes, objectivePlaybook: 'produce', objectiveParams: loadParams }), false);

  const hFuelOut = makeFurnaceHarness({
    inv: { iron_ingot: 0 },
    slots: { in: { slot: 0, name: 'raw_iron', count: 2 }, out: { slot: 2, name: 'iron_ingot', count: 2 } },
    burn: 0,
  });
  const colParams = validatePlaybookParams('produce', { method: 'smelt', item: 'iron_ingot', count: 4, stationPos: FURNACE_POS, collectOnly: true });
  const colRes = await supervisor.start({ playbook: 'produce', params: colParams }, { dispatch: hFuelOut.dispatch }).done;
  assert.equal(colRes.state, 'error');
  assert.equal(colRes.returned?.reason, 'fuel_exhausted');
  assert.equal(colRes.returned?.phase, 'shortfall');
  assert.equal(colRes.returned?.shortfall, 2);
  assert.equal(colRes.returned?.confirmed?.iron_ingot, 2);
  assert.equal(colRes.returned?.furnace?.inputCount, 2);

  let now = 10_000;
  const events = new EventLog({ clock: () => now });
  const watchMgr = new SmeltWatchManager({ events, getEpoch: () => 1, getState: () => 'ready', getStopLatch: () => ({ halted: false, stopGeneration: 1 }), clock: () => now });
  t.after(() => watchMgr.close());

  const w = watchMgr.recordFromReceipt({ worldKey: 'w1', jobId: 'j1', invocation: { playbook: 'produce', params: loadParams }, receipt: loadRes });
  assert.equal(w?.phase, 'smelt_loaded');
  assert.equal(watchMgr.evaluateDueWatches(now), 0);
  now = w.dueAt + 1;
  assert.equal(watchMgr.evaluateDueWatches(now), 1);
  const dueEv = events.rows.find((r) => r.event.type === 'smelt_check_due')?.event;
  assert.equal(dueEv?.objective_complete, false);
  assert.equal(dueEv?.confirmed_collected, 0);
  assert.equal(watchMgr.evaluateDueWatches(now + 1000), 0, 'edge-triggered');

  watchMgr.recordFromReceipt({ worldKey: 'w1', jobId: 'j2', invocation: { playbook: 'produce', params: colParams }, receipt: colRes });
  assert.equal(watchMgr.listWatches('w1')[0].phase, 'shortfall');
  assert.equal(watchMgr.listWatches('w1')[0].remaining, 2);
  assert.equal(watchMgr.findBlockingWatchForStep({ playbook: 'produce', params: { method: 'craft', item: 'bucket', count: 1 } }, { stale: false, slots: [{ name: 'iron_ingot', count: 2 }] })?.item, 'iron_ingot');
  assert.equal(watchMgr.findBlockingWatchForStep({ playbook: 'transfer', params: { mode: 'sort' } }, { stale: false, slots: [{ name: 'iron_ingot', count: 2 }] }), null);
});

test('S3: DaemonCore MCP smelt lifecycle, get_events due_for_check, downstream craft gate, unconfirmed fence, stop/disconnect suppression, and ProjectManager wait compat', async (t) => {
  let now = 50_000;
  const clock = () => now;
  const events = new EventLog({ clock });
  const body = new FakeBodyAdapter({ position: { x: 3, y: 64, z: -2 }, inventory: { raw_iron: 3, coal: 1 } });
  const launched = [];
  let nextResult = () => ({ state: 'ok', effects: 'confirmed', returned: { status: 'ok' } });
  const runner = {
    start(opts) {
      launched.push({ playbook: opts.playbook, params: opts.params });
      return { done: Promise.resolve(nextResult(opts)), stop: () => {} };
    },
  };
  const core = new DaemonCore({
    body, runner, eventLog: events, clock, owners: new OwnerRegistry({ owners: ['Alex'] }),
    memoryDir: null, tracePath: null, metricsPath: null, ambientChat: false,
  });
  t.after(() => core.close());
  await core.call('connect', { profile: 'local' });

  const makeLoadedRet = (stationPos, count, expectedReadyMs = 30_000) => ({
    state: 'ok', effects: 'confirmed',
    returned: {
      status: 'ok', playbook: 'produce', reason: 'smelt_loaded', phase: 'smelt_loaded', objective_complete: false,
      loaded: true, item: 'iron_ingot', inputItem: 'raw_iron', methodUsed: 'smelt', stationPos, dimension: 'overworld',
      furnaceType: 'furnace', targetCount: count, confirmed: 0, remaining: count, loadedInput: count, fuelUnits: 8,
      cookTicks: 200, expectedReadyMs, effects: 'confirmed',
    },
  });

  // 1. Pipeline: load_smelt (wait=false) completes cleanly, then craft_bucket is blocked before launch!
  nextResult = () => makeLoadedRet(FURNACE_POS, 3, 30_000);
  const planRes = await core.call('run_script', {
    request_id: 'smelt-p1',
    pipeline: {
      op: 'start',
      steps: [
        { id: 'load', playbook: 'produce', params: { method: 'smelt', item: 'iron_ingot', count: 3, stationPos: FURNACE_POS, wait: false } },
        { id: 'bucket', playbook: 'produce', params: { method: 'craft', item: 'bucket', count: 1 } },
      ],
    },
  });
  assert.equal(planRes.plan_state, 'needs_attention');
  assert.equal(planRes.blocker?.reason, 'awaiting_smelt_output');
  assert.equal(planRes.blocker?.detail?.item, 'iron_ingot');
  assert.equal(planRes.blocker?.detail?.required, 3);
  assert.equal(launched.length, 1, 'downstream bucket craft must not start while ingots are still smelting');
  assert.equal(core.status().smelt_watches?.[0]?.phase, 'smelt_loaded');

  // 2. Timer expiry surfaces smelt_check_due via get_events without marking complete or starting any action
  const cursorBefore = events.seq;
  now += 31_000;
  const evPage = await core.call('get_events', { after: cursorBefore, wait_s: 0 });
  const due = evPage.events.find((e) => e.type === 'smelt_check_due');
  assert.ok(due && due.phase === 'due_for_check' && due.objective_complete === false && due.confirmed_collected === 0);
  assert.equal(launched.length, 1, 'timer firing must never auto-start any action');
  assert.equal((await core.call('memory', { action: 'project_status' })).smeltWatches?.[0]?.phase, 'due_for_check');

  // 3. Verified collectOnly checkback completes watch cleanly, unblocking downstream bucket craft on resume
  body.inventory.iron_ingot = 3;
  nextResult = () => ({
    state: 'ok', effects: 'confirmed',
    returned: {
      status: 'ok', playbook: 'produce', phase: 'smelt_collected', objective_complete: true, item: 'iron_ingot',
      methodUsed: 'smelt', stationPos: FURNACE_POS, dimension: 'overworld', confirmed: 3, confirmedByItem: { iron_ingot: 3 },
      remaining: 0, shortfall: 0, effects: 'confirmed',
    },
  });
  const colRes = await core.call('run_script', {
    request_id: 'smelt-c1', playbook: 'produce',
    params: { method: 'smelt', item: 'iron_ingot', count: 3, stationPos: FURNACE_POS, collectOnly: true },
  });
  assert.equal(colRes.state, 'ok');
  assert.equal(core.status().smelt_watches?.[0]?.phase, 'smelt_collected');
  nextResult = () => {
    body.inventory.bucket = 1;
    return { state: 'ok', effects: 'confirmed', returned: { status: 'ok', playbook: 'produce', item: 'bucket', confirmed: 1, remaining: 0, effects: 'confirmed' } };
  };
  const resumed = await core.call('run_script', {
    request_id: 'smelt-r1', pipeline: { op: 'resume', plan_id: planRes.plan_id, expected_rev: planRes.plan_rev },
  });
  assert.equal(resumed.plan_state, 'completed');
  assert.equal(launched.at(-1)?.params?.item, 'bucket');

  // 4. Unconfirmed load records reconcile_required with clues and never schedules reminder
  const posUnc = { x: 8, y: 64, z: 0 };
  nextResult = () => ({
    state: 'ok', effects: 'unknown',
    returned: {
      status: 'escalate', playbook: 'produce', reason: 'unconfirmed_effect', phase: 'reconcile_required', effects: 'unknown',
      stationPos: posUnc, dimension: 'overworld', item: 'iron_ingot', inputItem: 'raw_iron', confirmed: 0, remaining: 4,
      reconciliation: { operation: 'smelt_load', stationPos: posUnc, dimension: 'overworld', item: 'iron_ingot', inputItem: 'raw_iron', expectedDelta: 4 },
      unconfirmed: [{ operation: 'smelt_load', stationPos: posUnc, item: 'iron_ingot', expectedDelta: 4 }],
    },
  });
  await core.call('run_script', { request_id: 'smelt-u1', playbook: 'produce', params: { method: 'smelt', item: 'iron_ingot', count: 4, stationPos: posUnc, wait: false } });
  const uncWatch = core.status().smelt_watches?.find((w) => w.furnacePos.x === 8);
  assert.equal(uncWatch?.phase, 'reconcile_required');
  assert.equal(uncWatch?.reconciliation?.expectedDelta, 4);

  // 5. Stop tool, owner chat "停", and disconnect suppress pending smelt reminders
  const pos2 = { x: 9, y: 64, z: 0 };
  nextResult = () => makeLoadedRet(pos2, 2, 10_000);
  await core.call('run_script', { request_id: 'smelt-l2', playbook: 'produce', params: { method: 'smelt', item: 'iron_ingot', count: 2, stationPos: pos2, wait: false } });
  await core.call('stop', {});
  const afterStopSeq = events.seq;
  now += 20_000;
  assert.equal((await core.call('get_events', { after: afterStopSeq, wait_s: 0 })).events.some((e) => e.type === 'smelt_check_due'), false);

  core.stopLatch.resumeAutonomy?.();
  core.stopLatch.allowCognitiveTask?.();
  await core.call('run_script', { request_id: 'smelt-l2b', playbook: 'produce', params: { method: 'smelt', item: 'iron_ingot', count: 2, stationPos: pos2, wait: false } });
  core.onChat({ epoch: core.epoch, name: 'Alex', text: '停' });
  const afterHaltSeq = events.seq;
  now += 20_000;
  assert.equal((await core.call('get_events', { after: afterHaltSeq, wait_s: 0 })).events.some((e) => e.type === 'smelt_check_due'), false);

  core.stopLatch.resumeAutonomy?.();
  core.stopLatch.allowCognitiveTask?.();
  await core.call('run_script', { request_id: 'smelt-l3', processed_after: events.seq, playbook: 'produce', params: { method: 'smelt', item: 'iron_ingot', count: 2, stationPos: pos2, wait: false } });
  await core.call('disconnect', {});
  await core.call('connect', { profile: 'local' });
  const afterDiscSeq = events.seq;
  now += 20_000;
  assert.equal((await core.call('get_events', { after: afterDiscSeq, wait_s: 0 })).events.some((e) => e.type === 'smelt_check_due'), false);

  // 6. Regular ProjectManager timer wait stays backward-compatible
  await core.call('memory', { action: 'set_wait', wait: { kind: 'timer', until: now + 5000 } });
  const waitSeq = events.seq;
  now += 6000;
  assert.ok((await core.call('get_events', { after: waitSeq, wait_s: 0 })).events.some((e) => e.type === 'wait_triggered' && e.kind === 'timer'));
});
