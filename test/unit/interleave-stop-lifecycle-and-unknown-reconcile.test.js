import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { DaemonCore, EventLog } from '#dist/daemon/index.js';
import { OwnerRegistry } from '#dist/policy/index.js';
import { FakeBodyAdapter } from '../../dist-test/fake-body-adapter.js';

const FURNACE_POS = { x: 4, y: 64, z: -2 };
const PUBLIC_CHEST_POS = { x: 7, y: 64, z: -2 };
const WORLD_KEY = 'world-local';

function makeTempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'gvo-t47-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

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

async function makeRig(t, { memoryDir = null, onStart, onWindowExecute, startTime = 100_000 } = {}) {
  let now = startTime;
  const clock = () => now;
  const events = new EventLog({ clock });
  const body = new FakeBodyAdapter({
    position: { x: 3, y: 64, z: -2 },
    inventory: { raw_iron: 3, coal: 2, cobblestone: 12, iron_pickaxe: 1 },
  });
  body.setBlock(FURNACE_POS, { name: 'furnace' });
  body.setBlock(PUBLIC_CHEST_POS, { name: 'chest' });

  const windowCalls = [];
  const origExec = body.execute.bind(body);
  body.execute = async (cap, args, ctx) => {
    if (cap === 'mc.window') {
      windowCalls.push({ args: structuredClone(args), at: now });
      if (onWindowExecute) return onWindowExecute(args, ctx, { body, getNow: () => now, advanceTime: (ms) => { now += ms; } });
    }
    return origExec(cap, args, ctx);
  };

  const launched = [];
  const runner = {
    start(opts, dispatch) {
      const label =
        opts.playbook === 'transfer'
          ? `transfer:${opts.params?.mode ?? 'sort'}`
          : opts.playbook === 'produce' && opts.params?.collectOnly
            ? 'collect'
            : opts.playbook === 'produce' && opts.params?.wait === false
              ? 'load'
              : String(opts.playbook ?? 'code');
      launched.push({ label, playbook: opts.playbook, params: structuredClone(opts.params ?? {}), at: now });
      const handle = onStart(opts, { body, core, dispatch, advanceTime: (ms) => { now += ms; }, getNow: () => now });
      return {
        done: Promise.resolve(handle.done ?? handle),
        stop: () => handle.stop?.(),
        softYield: (y) => handle.softYield?.(y),
      };
    },
  };

  const core = new DaemonCore({
    body, runner, eventLog: events, clock,
    owners: new OwnerRegistry({ owners: ['Alex'] }),
    profileMeta: new Map([['local', { worldKey: WORLD_KEY }]]),
    memoryDir, tracePath: null, metricsPath: null, ambientChat: false,
  });
  t.after(() => core.close());

  if (memoryDir) await core.worldProtectionStore.loadWorld(WORLD_KEY);
  core.worldProtectionStore.upsertZoneSync(WORLD_KEY, {
    id: 'home-zone', worldKey: WORLD_KEY, dimension: 'overworld', label: 'home',
    min: { x: 0, y: 60, z: -8 }, max: { x: 16, y: 72, z: 8 },
  });
  core.worldProtectionStore.upsertFacilitySync(WORLD_KEY, { id: 'pub-furnace', worldKey: WORLD_KEY, dimension: 'overworld', label: 'public_furnace', purpose: 'furnace', pos: FURNACE_POS });
  core.worldProtectionStore.upsertFacilitySync(WORLD_KEY, { id: 'pub-chest', worldKey: WORLD_KEY, dimension: 'overworld', label: 'public_chest', purpose: 'storage', pos: PUBLIC_CHEST_POS });

  return { core, body, events, launched, windowCalls, advanceTime: (ms) => { now += ms; }, getNow: () => now };
}

test('Owner stop ("停" and stop tool): blocks next transfer/load/return trip, and alarms never unlock stop', async (t) => {
  for (const mode of ['owner_chat_stop', 'mcp_stop_tool']) {
    const loadGate = Promise.withResolvers();
    let loadStartedResolve;
    const loadStarted = new Promise((r) => { loadStartedResolve = r; });

    const rig = await makeRig(t, {
      onStart(opts) {
        if (opts.playbook === 'produce' && opts.params?.wait === false) {
          loadStartedResolve();
          return {
            done: loadGate.promise,
            stop: () => loadGate.resolve({ state: 'stopped', effects: 'confirmed' }),
          };
        }
        throw new Error(`[${mode}] Must NOT launch next transfer/load/return trip after stop: ${JSON.stringify(opts)}`);
      },
    });
    await rig.core.call('connect', { profile: 'local' });

    // Arm a ProjectManager timer alarm BEFORE stop
    await rig.core.call('memory', { action: 'set_wait', wait: { kind: 'timer', until: rig.getNow() + 10_000 } });

    const loadAck = await rig.core.call('run_script', {
      request_id: `stop-load-${mode}`,
      sync_wait_ms: 0,
      playbook: 'produce',
      params: { method: 'smelt', item: 'iron_ingot', count: 3, stationPos: FURNACE_POS, wait: false },
    });
    assert.equal(loadAck.state, 'running');
    await loadStarted;

    // Enqueue subsequent furnace load, transfer, and return trip
    const qXfer = await rig.core.call('run_script', { request_id: `stop-q-xfer-${mode}`, queue_mode: 'append', playbook: 'transfer', params: { mode: 'sort', chestPos: PUBLIC_CHEST_POS } });
    const qLoad2 = await rig.core.call('run_script', { request_id: `stop-q-load2-${mode}`, queue_mode: 'append', playbook: 'produce', params: { method: 'smelt', item: 'iron_ingot', count: 3, stationPos: FURNACE_POS, wait: false } });
    const qReturn = await rig.core.call('run_script', { request_id: `stop-q-ret-${mode}`, queue_mode: 'append', playbook: 'produce', params: { method: 'smelt', item: 'iron_ingot', count: 3, stationPos: FURNACE_POS, collectOnly: true } });
    assert.equal(rig.core.jobQueue.length, 3);

    // Record an active smelt watch as if an earlier furnace load had finished
    const watch = rig.core.smeltWatch.recordFromReceipt({
      worldKey: WORLD_KEY,
      jobId: 'prior-load',
      invocation: { playbook: 'produce', params: { method: 'smelt', item: 'iron_ingot', count: 3, stationPos: FURNACE_POS, wait: false } },
      receipt: makeLoadedRet(FURNACE_POS, 3, 15_000),
    });
    assert.equal(watch.phase, 'smelt_loaded');

    if (mode === 'owner_chat_stop') {
      rig.core.onChat({ epoch: rig.core.epoch, name: 'Alex', text: '停' });
    } else {
      await rig.core.call('stop', {});
    }
    await rig.core.jobs.get(loadAck.job_id).done;

    assert.equal(rig.core.stopLatch.halted, true, `[${mode}] stopLatch must be halted`);
    assert.equal(rig.core.jobQueue.length, 0, `[${mode}] queue must be cleared`);
    assert.equal((await rig.core.call('status', { job_id: qXfer.job_id })).state, 'stopped');
    assert.equal((await rig.core.call('status', { job_id: qLoad2.job_id })).state, 'stopped');
    assert.equal((await rig.core.call('status', { job_id: qReturn.job_id })).state, 'stopped');

    // Advance clock past BOTH timer alarm and smelt checkback due time
    const seqAfterStop = rig.events.seq;
    rig.advanceTime(60_000);
    const remRes = rig.core.smeltWatch.deliverReminder({ watchId: watch.watchId, epoch: rig.core.epoch });
    assert.equal(remRes.accepted, false, `[${mode}] firing smelt reminder must be rejected`);
    const page = await rig.core.call('get_events', { after: seqAfterStop, wait_s: 0 });
    assert.equal(page.events.some((e) => e.type === 'smelt_check_due'), false, `[${mode}] no smelt_check_due after stop`);
    assert.equal(page.events.some((e) => e.type === 'wait_triggered'), false, `[${mode}] no wait_triggered after stop`);
    assert.equal(rig.core.stopLatch.halted, true, `[${mode}] alarm firing must NEVER unlock stopLatch`);
    assert.deepEqual(rig.launched.map((l) => l.label), ['load'], `[${mode}] no subsequent transfer/load/return started`);
  }
});

test('Disconnect, reconnect, and daemon restart do not resume foreground queue or fire stale alarms', async (t) => {
  const memDir = makeTempDir(t);
  const loadGate = Promise.withResolvers();
  let loadStartedResolve;
  const loadStarted = new Promise((r) => { loadStartedResolve = r; });

  const rig1 = await makeRig(t, {
    memoryDir: memDir,
    startTime: 200_000,
    onStart(opts) {
      if (opts.playbook === 'produce' && opts.params?.wait === false) {
        loadStartedResolve();
        return { done: loadGate.promise, stop: () => loadGate.resolve({ state: 'stopped', effects: 'confirmed' }) };
      }
      throw new Error(`Must NOT launch queued task across disconnect/reconnect: ${JSON.stringify(opts)}`);
    },
  });
  await rig1.core.call('connect', { profile: 'local' });
  await rig1.core.call('memory', { action: 'set_wait', wait: { kind: 'timer', until: rig1.getNow() + 5_000 } });

  const oldEpoch = rig1.core.epoch;
  const loadAck = await rig1.core.call('run_script', {
    request_id: 'disc-load',
    sync_wait_ms: 0,
    playbook: 'produce',
    params: { method: 'smelt', item: 'iron_ingot', count: 3, stationPos: FURNACE_POS, wait: false },
  });
  await loadStarted;
  await rig1.core.call('run_script', {
    request_id: 'disc-q-org',
    queue_mode: 'append',
    playbook: 'transfer',
    params: { mode: 'sort', chestPos: PUBLIC_CHEST_POS },
  });
  await rig1.core.call('run_script', {
    request_id: 'disc-q-collect',
    queue_mode: 'append',
    playbook: 'produce',
    params: { method: 'smelt', item: 'iron_ingot', count: 3, stationPos: FURNACE_POS, collectOnly: true },
  });
  const watch = rig1.core.smeltWatch.recordFromReceipt({
    worldKey: WORLD_KEY,
    jobId: 'disc-w',
    invocation: { playbook: 'produce', params: { method: 'smelt', item: 'iron_ingot', count: 3, stationPos: FURNACE_POS, wait: false } },
    receipt: makeLoadedRet(FURNACE_POS, 3, 10_000),
  });

  // Disconnect & Reconnect
  await rig1.core.call('disconnect', {});
  await rig1.core.call('connect', { profile: 'local' });
  assert.notEqual(rig1.core.epoch, oldEpoch);
  assert.equal(rig1.core.jobQueue.length, 0, 'queue must stay empty after reconnect');
  assert.equal(rig1.core.active, null, 'active job must stay null after reconnect');

  const seqAfterReconn = rig1.events.seq;
  rig1.advanceTime(30_000);
  assert.equal(rig1.core.smeltWatch.deliverReminder({ watchId: watch.watchId, epoch: oldEpoch }).accepted, false);
  const reconnEvents = await rig1.core.call('get_events', { after: seqAfterReconn, wait_s: 0 });
  assert.equal(reconnEvents.events.some((e) => e.type === 'smelt_check_due' || e.type === 'wait_triggered'), false);
  assert.deepEqual(rig1.launched.map((l) => l.label), ['load']);

  // Daemon restart sharing the same persisted memoryDir
  await rig1.core.call('memory', { action: 'set_wait', wait: { kind: 'timer', until: rig1.getNow() + 5_000 } });
  await rig1.core.call('stop', {});
  await rig1.core.close();

  const rig2 = await makeRig(t, {
    memoryDir: memDir,
    startTime: 260_000,
    onStart(opts) {
      throw new Error(`Restarted daemon must NEVER auto-resume foreground work: ${JSON.stringify(opts)}`);
    },
  });
  await rig2.core.call('connect', { profile: 'local' });
  const st2 = await rig2.core.call('status', {});
  assert.equal(st2.queue_len, 0);
  assert.equal(st2.active_job, null);
  const ev2 = await rig2.core.call('get_events', { after: 0, wait_s: 0 });
  assert.equal(ev2.events.some((e) => e.type === 'wait_triggered' || e.type === 'smelt_check_due'), false, 'restarted daemon must not fire pre-stop persisted alarm');
  assert.equal(rig2.launched.length, 0);
});

test('FX.UNKNOWN transfer (plan interleave & queue interleave) via real ActionArbiter preserves item, container_pos, and missing_evidence in status() and receipt without replay', async (t) => {
  // Part A: Plan-level interleaved transfer emits real mc.window -> returns FX.UNKNOWN
  const planRig = await makeRig(t, {
    onWindowExecute() {
      return {
        status: 'unconfirmed',
        effects: 'unknown',
        dispatch: 'inDoubt',
        reason: 'window_confirm_timeout',
        item: 'cobblestone',
        containerPos: PUBLIC_CHEST_POS,
        missingEvidence: ['set_slot', 'window_items'],
      };
    },
    onStart(opts, { dispatch }) {
      if (opts.playbook === 'produce' && opts.params?.wait === false) return makeLoadedRet(FURNACE_POS, 3, 30_000);
      if (opts.playbook === 'transfer') {
        return {
          done: (async () => {
            const wRes = await dispatch('mc.window', { action: 'move', from: 10, to: 1, count: 12, pos: PUBLIC_CHEST_POS });
            return {
              state: 'ok',
              effects: wRes.effects,
              returned: { status: 'escalate', playbook: 'transfer', reason: wRes.reason, effects: wRes.effects },
            };
          })(),
        };
      }
      throw new Error(`Must NOT switch task or replay after FX.UNKNOWN transfer: ${JSON.stringify(opts)}`);
    },
  });
  await planRig.core.call('connect', { profile: 'local' });

  const planRes = await planRig.core.call('run_script', {
    request_id: 'unk-plan-1',
    pipeline: {
      op: 'start',
      steps: [
        { id: 'load', playbook: 'produce', params: { method: 'smelt', item: 'iron_ingot', count: 3, stationPos: FURNACE_POS, wait: false } },
        { id: 'collect', playbook: 'produce', params: { method: 'smelt', item: 'iron_ingot', count: 3, stationPos: FURNACE_POS, collectOnly: true } },
        { id: 'organize', playbook: 'transfer', params: { mode: 'sort', chestPos: PUBLIC_CHEST_POS } },
      ],
    },
  });

  assert.equal(planRes.plan_state, 'needs_attention');
  assert.equal(planRes.effects, 'unknown');
  assert.equal(planRes.blocker?.requires_revision, true);
  assert.equal(planRig.windowCalls.length, 1, 'mc.window emitted strictly once');

  const checkClue = (clue, label) => {
    assert.ok(clue, `${label}: missing reconciliation clue`);
    assert.equal(clue.item, 'cobblestone', `${label}: item preserved`);
    assert.deepEqual(clue.container_pos, PUBLIC_CHEST_POS, `${label}: container_pos preserved`);
    assert.ok(Array.isArray(clue.missing_evidence) && clue.missing_evidence.includes('set_slot') && clue.missing_evidence.includes('window_items'), `${label}: missing_evidence preserved`);
  };

  checkClue(planRes.reconciliation, 'receipt.reconciliation');
  checkClue(planRes.blocker?.detail, 'receipt.blocker.detail');

  const topSt = await planRig.core.call('status', {});
  checkClue(topSt.pending_reconciliations?.[0], 'status().pending_reconciliations[0]');
  const planSt = await planRig.core.call('status', { plan_id: planRes.plan_id });
  checkClue(planSt.reconciliation, 'status(plan_id).reconciliation');
  checkClue(planSt.blocker?.detail, 'status(plan_id).blocker.detail');
  const jobSt = await planRig.core.call('status', { job_id: planRes.job_id });
  checkClue(jobSt.reconciliation, 'status(job_id).reconciliation');
  const jobStCompact = await planRig.core.call('status', { job_id: planRes.job_id }, { desktopCompact: true });
  checkClue(jobStCompact.reconciliation, 'status(job_id, compact).reconciliation');

  // Reminder arrival + repeated re-queries + resume attempt MUST NEVER replay
  planRig.advanceTime(35_000);
  await planRig.core.call('get_events', { after: 0, wait_s: 0 });
  await planRig.core.call('status', {});
  await planRig.core.call('status', { plan_id: planRes.plan_id });
  await assert.rejects(
    () => planRig.core.call('run_script', { request_id: 'unk-plan-resume', pipeline: { op: 'resume', plan_id: planRes.plan_id, expected_rev: planRes.plan_rev } }),
    /Revise the tail/,
  );
  assert.equal(planRig.windowCalls.length, 1, 'must never replay mc.window on reminder, re-query, or resume');
  assert.deepEqual(planRig.launched.map((l) => l.label), ['load', 'transfer:sort']);

  // Part B: Queue-level interleaved standalone transfer returning FX.UNKNOWN pauses queue & preserves clues
  const loadGate = Promise.withResolvers();
  const qRig = await makeRig(t, {
    onWindowExecute() {
      return {
        status: 'unconfirmed',
        effects: 'unknown',
        dispatch: 'inDoubt',
        reason: 'window_confirm_timeout',
        item: 'cobblestone',
        containerPos: PUBLIC_CHEST_POS,
        missingEvidence: ['window_confirm_timeout'],
      };
    },
    onStart(opts, { dispatch }) {
      if (opts.playbook === 'produce' && opts.params?.wait === false) return { done: loadGate.promise };
      if (opts.playbook === 'transfer') {
        return {
          done: (async () => {
            const wRes = await dispatch('mc.window', { action: 'move', from: 10, to: 1, count: 12, pos: PUBLIC_CHEST_POS });
            return { state: 'ok', effects: wRes.effects, returned: { status: 'escalate', playbook: 'transfer', reason: wRes.reason, effects: wRes.effects } };
          })(),
        };
      }
      throw new Error(`Queued collect must not launch after FX.UNKNOWN interleave: ${JSON.stringify(opts)}`);
    },
  });
  await qRig.core.call('connect', { profile: 'local' });
  await qRig.core.call('run_script', { request_id: 'q-u-load', sync_wait_ms: 0, playbook: 'produce', params: { method: 'smelt', item: 'iron_ingot', count: 3, stationPos: FURNACE_POS, wait: false } });
  const qCollect = await qRig.core.call('run_script', { request_id: 'q-u-col', queue_mode: 'append', playbook: 'produce', params: { method: 'smelt', item: 'iron_ingot', count: 3, stationPos: FURNACE_POS, collectOnly: true } });
  const qOrg = await qRig.core.call('run_script', { request_id: 'q-u-org', queue_mode: 'append', playbook: 'transfer', params: { mode: 'sort', chestPos: PUBLIC_CHEST_POS } });

  loadGate.resolve(makeLoadedRet(FURNACE_POS, 3, 30_000));
  const qOrgReceipt = await qRig.core.jobs.get(qOrg.job_id).done;
  assert.equal(qOrgReceipt.effects, 'unknown');
  assert.equal(qRig.core.queuePaused, true);
  assert.equal(qRig.core.queuePauseReason, 'unknown_effects');
  assert.equal(qOrgReceipt.reconciliation?.item, 'cobblestone');
  assert.deepEqual(qOrgReceipt.reconciliation?.container_pos, PUBLIC_CHEST_POS);
  assert.ok(qOrgReceipt.reconciliation?.missing_evidence?.includes('window_confirm_timeout'));
  const qTopSt = await qRig.core.call('status', {});
  assert.equal(qTopSt.pending_reconciliations?.[0]?.item, 'cobblestone');
  assert.deepEqual(qTopSt.pending_reconciliations?.[0]?.container_pos, PUBLIC_CHEST_POS);
  qRig.advanceTime(35_000);
  await qRig.core.call('get_events', { after: 0, wait_s: 0 });
  assert.equal((await qRig.core.call('status', { job_id: qCollect.job_id })).state, 'queued', 'collect stays paused, never auto-launched');
  assert.equal(qRig.windowCalls.length, 1, 'standalone FX.UNKNOWN transfer must never replay');

  // Part C: Owner "停" mid-transfer while mc.window settles FX.UNKNOWN still preserves reconciliation clues
  let wStartedRes;
  const wStarted = new Promise((r) => { wStartedRes = r; });
  const wGate = Promise.withResolvers();
  const stopUnkRig = await makeRig(t, {
    onWindowExecute() { wStartedRes(); return wGate.promise; },
    onStart(opts, { dispatch }) {
      if (opts.playbook === 'produce' && opts.params?.wait === false) return makeLoadedRet(FURNACE_POS, 3, 30_000);
      if (opts.playbook === 'transfer') {
        return {
          done: (async () => {
            const wRes = await dispatch('mc.window', { action: 'move', from: 10, to: 1, count: 6, pos: PUBLIC_CHEST_POS });
            return { state: 'ok', effects: wRes.effects, returned: { status: 'escalate', playbook: 'transfer', reason: wRes.reason, effects: wRes.effects } };
          })(),
          stop: () => {},
        };
      }
      throw new Error(`Must not launch after stop+unknown: ${JSON.stringify(opts)}`);
    },
  });
  await stopUnkRig.core.call('connect', { profile: 'local' });
  const suP = stopUnkRig.core.call('run_script', {
    request_id: 'stop-unk-1', sync_wait_ms: 5000,
    pipeline: { op: 'start', steps: [
      { id: 'load', playbook: 'produce', params: { method: 'smelt', item: 'iron_ingot', count: 3, stationPos: FURNACE_POS, wait: false } },
      { id: 'collect', playbook: 'produce', params: { method: 'smelt', item: 'iron_ingot', count: 3, stationPos: FURNACE_POS, collectOnly: true } },
      { id: 'organize', playbook: 'transfer', params: { mode: 'sort', chestPos: PUBLIC_CHEST_POS } },
    ] },
  });
  await wStarted;
  stopUnkRig.core.onChat({ epoch: stopUnkRig.core.epoch, name: 'Alex', text: '停' });
  wGate.resolve({ status: 'unconfirmed', effects: 'unknown', dispatch: 'inDoubt', reason: 'window_confirm_timeout', item: 'cobblestone', containerPos: PUBLIC_CHEST_POS, missingEvidence: ['set_slot'] });
  const suRes = await suP;
  const suFinal = await stopUnkRig.core.jobs.get(suRes.job_id).done;
  assert.equal(suFinal.effects, 'unknown');
  assert.equal(suFinal.reconciliation?.item, 'cobblestone');
  assert.deepEqual(suFinal.reconciliation?.container_pos, PUBLIC_CHEST_POS);
  assert.equal((await stopUnkRig.core.call('status', {})).pending_reconciliations?.[0]?.item, 'cobblestone');
  assert.equal(stopUnkRig.windowCalls.length, 1);
});
