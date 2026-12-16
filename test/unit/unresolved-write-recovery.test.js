import test from 'node:test';
import assert from 'node:assert/strict';

import { DaemonCore, EventLog } from '../../dist/daemon/index.js';
import { reconcilePendingUnknownOnResume } from '../../dist/daemon/plan-trip-ledger.js';
import { FakeBodyAdapter } from '../../dist-test/fake-body-adapter.js';
import { OwnerRegistry } from '../../dist/policy/index.js';
import { EFFECT_CERTAINTY as FX, ERROR_CODES as E } from '../../dist/contracts/index.js';

const pos = (x, y = 64, z = 0) => ({ x, y, z });

function setBag(body, items) {
  const slots = [];
  let slotIdx = 9;
  for (const [name, rawCount] of Object.entries(items)) {
    let rem = rawCount;
    while (rem > 0 && slotIdx <= 44) {
      const stack = Math.min(64, rem);
      slots.push({ slot: slotIdx++, name, count: stack });
      rem -= stack;
    }
  }
  body.inventory = { ...items };
  const origSnap = body.slotSnapshot.bind(body);
  body.slotSnapshot = () => {
    const base = origSnap();
    const arr = new Array(46).fill(null);
    for (const s of slots) arr[s.slot] = { ...s };
    return { ...base, epoch: body.epoch, stale: false, slots: arr, emptySlots: Math.max(0, 36 - slots.length) };
  };
  body.authoritativeCount = (name) => body.inventory[name] ?? 0;
}

async function makeRig(t, { onStart, inventory = { dirt: 4 } } = {}) {
  let now = 100_000;
  const clock = () => now;
  const body = new FakeBodyAdapter({ position: pos(3, 64, -2), inventory });
  const calls = [];
  const runner = onStart
    ? {
        start(opts, dispatch) {
          calls.push({ playbook: opts.playbook ?? null, params: structuredClone(opts.params ?? null) });
          const res = onStart(opts, dispatch);
          return { done: Promise.resolve(res), stop() {}, softYield() {} };
        },
      }
    : undefined;
  const core = new DaemonCore({
    body,
    ...(runner ? { runner } : {}),
    clock,
    eventLog: new EventLog({ clock }),
    ambientChat: false,
    owners: new OwnerRegistry({ owners: ['Alice'], authMode: 'offline' }),
    profiles: new Map([
      ['local', { worldKey: 'world-a' }],
      ['other', { worldKey: 'world-b' }],
    ]),
    memoryDir: null,
    tracePath: null,
    metricsPath: null,
  });
  t.after(() => core.close());
  await core.call('connect', { profile: 'local' });
  return { body, core, calls, advance: (ms) => { now += ms; } };
}

function makeUnknownTransferRunner() {
  return (opts) => {
    if (opts.playbook === 'transfer') {
      return {
        state: 'ok',
        effects: FX.UNKNOWN,
        returned: {
          status: 'escalate',
          effects: FX.UNKNOWN,
          playbook: 'transfer',
          reason: 'no_server_update',
          item: 'dirt',
          containerPos: pos(5, 64, -2),
        },
      };
    }
    return { state: 'ok', effects: FX.CONFIRMED, returned: true };
  };
}

test('unresolved write survives 505 read-only jobs: status, recovery dedup, and conflict check', async (t) => {
  const { core, calls } = await makeRig(t, { onStart: makeUnknownTransferRunner() });
  const origArgs = {
    request_id: 'unknown-transfer',
    playbook: 'transfer',
    params: { mode: 'stash', chestPos: pos(5, 64, -2), item: 'dirt', count: 1 },
  };
  const orig = await core.call('run_script', structuredClone(origArgs));
  assert.equal(orig.effects, FX.UNKNOWN);

  const checkpoints = new Set([0, 199, 200, 499, 500, 505]);
  for (let n = 0; n <= 505; n++) {
    if (n > 0) {
      const r = await core.call('run_script', { request_id: `ro-${n}`, code: 'return true;' });
      assert.equal(r.state, 'ok');
    }
    if (!checkpoints.has(n)) continue;

    const top = await core.call('status', {});
    assert.ok(top.pending_reconciliations.length >= 1, `n=${n}: pending_reconciliations retained`);
    const jobSt = await core.call('status', { job_id: orig.job_id });
    assert.equal(jobSt.effects, FX.UNKNOWN, `n=${n}: status(job_id) returns unknown`);
    const again = await core.call('run_script', structuredClone(origArgs));
    assert.equal(again.job_id, orig.job_id, `n=${n}: same request_id returns original job_id`);
    assert.equal(again.effects, FX.UNKNOWN, `n=${n}: recovered receipt keeps unknown effects`);
    assert.equal(calls.filter((c) => c.playbook === 'transfer').length, 1, `n=${n}: zero re-dispatch`);
  }

  await assert.rejects(
    () =>
      core.call('run_script', {
        request_id: 'unknown-transfer',
        playbook: 'transfer',
        params: { mode: 'stash', chestPos: pos(6, 64, -2), item: 'dirt', count: 2 },
      }),
    { code: E.REQUEST_CONFLICT },
  );
  assert.equal(calls.filter((c) => c.playbook === 'transfer').length, 1);
});

test('pressure-only 505 jobs without re-submit: normal jobs prune while unresolved clues persist', async (t) => {
  const { core, calls } = await makeRig(t, { onStart: makeUnknownTransferRunner() });
  const orig = await core.call('run_script', {
    request_id: 'pressure-unk',
    playbook: 'transfer',
    params: { mode: 'stash', chestPos: pos(5, 64, -2), item: 'dirt', count: 1 },
  });
  assert.equal(orig.effects, FX.UNKNOWN);

  for (let n = 1; n <= 505; n++) {
    const r = await core.call('run_script', { request_id: `p-ro-${n}`, code: 'return true;' });
    assert.equal(r.state, 'ok');
  }
  assert.equal(calls.filter((c) => c.playbook === 'transfer').length, 1);
  assert.ok(core.jobs.size <= 205, `completed jobs pruned: size=${core.jobs.size}`);
  const top = await core.call('status', {});
  assert.ok(top.pending_reconciliations.length >= 1);
  assert.equal((await core.call('status', { job_id: orig.job_id })).effects, FX.UNKNOWN);
});

test('stop, clearJobQueue, and get_events cursor advance do not clear unresolved write record', async (t) => {
  const { core, calls } = await makeRig(t, { onStart: makeUnknownTransferRunner() });
  const origArgs = {
    request_id: 'persist-unk',
    playbook: 'transfer',
    params: { mode: 'stash', chestPos: pos(5, 64, -2), item: 'dirt', count: 1 },
  };
  const orig = await core.call('run_script', structuredClone(origArgs));
  assert.equal(orig.effects, FX.UNKNOWN);

  for (let n = 1; n <= 505; n++) {
    await core.call('run_script', { request_id: `persist-ro-${n}`, code: 'return true;' });
  }
  await core.call('stop', {});
  core.jobQueueManager.clearJobQueue('manual_clear');
  const page = await core.call('get_events', { after: 0, wait_s: 0 });
  const maxSeq = page.events.at(-1)?.seq ?? 0;
  await core.call('get_events', { after: maxSeq, wait_s: 0 });

  const top = await core.call('status', {});
  assert.ok(top.pending_reconciliations.length >= 1);
  assert.equal((await core.call('status', { job_id: orig.job_id })).effects, FX.UNKNOWN);
  const again = await core.call('run_script', structuredClone(origArgs));
  assert.equal(again.job_id, orig.job_id);
  assert.equal(calls.filter((c) => c.playbook === 'transfer').length, 1);
});

test('world change with same request_id rejects with REQUEST_CONFLICT and never auto-runs', async (t) => {
  const { core, calls } = await makeRig(t, { onStart: makeUnknownTransferRunner() });
  const origArgs = {
    request_id: 'world-unk',
    playbook: 'transfer',
    params: { mode: 'stash', chestPos: pos(5, 64, -2), item: 'dirt', count: 1 },
  };
  const orig = await core.call('run_script', structuredClone(origArgs));
  assert.equal(orig.effects, FX.UNKNOWN);

  await core.call('disconnect', {});
  await core.call('connect', { profile: 'other' });
  await assert.rejects(() => core.call('run_script', structuredClone(origArgs)), { code: E.REQUEST_CONFLICT });
  assert.equal(calls.filter((c) => c.playbook === 'transfer').length, 1);

  for (let n = 1; n <= 505; n++) {
    await core.call('run_script', { request_id: `w-ro-${n}`, code: 'return true;' });
  }
  await assert.rejects(() => core.call('run_script', structuredClone(origArgs)), { code: E.REQUEST_CONFLICT });
  assert.equal(calls.filter((c) => c.playbook === 'transfer').length, 1);
});

test('unresolved write capacity cap blocks new writes with UNCONFIRMED_EFFECT while allowing status, stop, and recovery', async (t) => {
  const { core, calls } = await makeRig(t, { onStart: makeUnknownTransferRunner() });
  let firstReceipt = null;
  const firstArgs = {
    request_id: 'cap-unk-0',
    playbook: 'transfer',
    params: { mode: 'stash', chestPos: pos(5, 64, -2), item: 'dirt', count: 1 },
  };

  for (let i = 0; i < 64; i++) {
    const args = i === 0
      ? structuredClone(firstArgs)
      : {
          request_id: `cap-unk-${i}`,
          playbook: 'transfer',
          params: { mode: 'stash', chestPos: pos(5, 64, -2), item: 'dirt', count: 1 },
        };
    const r = await core.call('run_script', args);
    assert.equal(r.effects, FX.UNKNOWN);
    if (i === 0) firstReceipt = r;
  }

  await assert.rejects(
    () =>
      core.call('run_script', {
        request_id: 'cap-blocked-write',
        playbook: 'transfer',
        params: { mode: 'stash', chestPos: pos(5, 64, -2), item: 'dirt', count: 1 },
      }),
    { code: E.UNCONFIRMED_EFFECT },
  );
  await assert.rejects(
    () =>
      core.call('run_script', {
        request_id: 'cap-blocked-code',
        code: 'await mc.dig({ pos: { x: 1, y: 64, z: 0 } });',
      }),
    { code: E.UNCONFIRMED_EFFECT },
  );
  assert.equal(calls.filter((c) => c.playbook === 'transfer').length, 64);

  const st = await core.call('status', {});
  assert.ok(st.pending_reconciliations.length >= 64);
  assert.equal((await core.call('status', { job_id: firstReceipt.job_id })).effects, FX.UNKNOWN);
  const ev = await core.call('get_events', { after: 0, wait_s: 0 });
  assert.ok(Array.isArray(ev.events));
  const mem = await core.call('memory', { action: 'world_get' });
  assert.ok(mem && typeof mem === 'object');
  const stopRes = await core.call('stop', {});
  assert.equal(stopRes.state, 'stopped');
  const recovered = await core.call('run_script', structuredClone(firstArgs));
  assert.equal(recovered.job_id, firstReceipt.job_id);
  assert.equal(calls.filter((c) => c.playbook === 'transfer').length, 64);
});

test('reconcilePendingUnknownOnResume requires target-container confirmation and stays resolved across history rotation', async (t) => {
  const chestPos = pos(2, 64, 0);
  const { body, core } = await makeRig(t, { inventory: {} });
  body.setBlock(chestPos, 'chest');
  setBag(body, { raw_iron: 0 });
  let moves = 0;
  let winObs = null;
  body.inspectWindow = () => winObs ?? { epoch: body.epoch, isPlayerInventory: true, containerSlots: [] };
  const origExec = body.execute.bind(body);
  body.execute = async (cap, args, ctx) => {
    if (cap === 'mc.dig') {
      setBag(body, { raw_iron: 40 });
      return { status: 'ok', effects: FX.CONFIRMED, obtained: 40, broken: 1 };
    }
    if (cap === 'mc.window') {
      moves++;
      return { status: 'unconfirmed', dispatch: 'sent', effects: FX.UNKNOWN, unconfirmed: [chestPos], remaining: 1 };
    }
    return origExec(cap, args, ctx);
  };

  const paused = await core.call('run_script', {
    request_id: 'rec-start',
    pipeline: {
      op: 'start', silent: true, limits: { max_trips: 4 },
      objective: { item: 'raw_iron', target: 40, basis: 'collected', dropoff_pos: chestPos },
      steps: [
        { id: 'gather', code: 'await mc.dig({ pos: { x: 1, y: 64, z: 0 } }); return { ok: true };', expect: { item: 'raw_iron', min: 1 } },
        { id: 'deposit', code: 'await mc.window({ action: "move", from: 27, to: 0, count: 40 }); return { deposited: 40 };', expect: { block: 'chest', pos: chestPos } },
      ],
    },
  });
  assert.equal(paused.effects, FX.UNKNOWN);
  const plan = core.plans.get(paused.plan_id);
  assert.ok(plan?.tripLedger?.pendingReconcile);

  const checkBlockedResume = async (tag, bagState, tail) => {
    setBag(body, bagState);
    const rev = await core.call('run_script', {
      request_id: `rec-rev-${tag}`,
      pipeline: { op: 'revise', plan_id: paused.plan_id, expected_rev: plan.rev, tail: tail ?? [{ id: `check_${tag}`, code: 'return { ok: true };', expect: { block: 'chest', pos: chestPos }, next: '$done' }] },
    });
    const res = await core.call('run_script', {
      request_id: `rec-res-${tag}`,
      pipeline: { op: 'resume', plan_id: paused.plan_id, expected_rev: rev.plan_rev },
    });
    assert.equal(res.effects, FX.UNKNOWN, `${tag}: effects must stay unknown`);
    assert.equal(plan.effects, FX.UNKNOWN, `${tag}: plan.effects must stay unknown`);
    assert.ok(plan.tripLedger?.pendingReconcile, `${tag}: pendingReconcile stays intact`);
    assert.equal((await core.call('status', {})).pending_reconciliations?.length, 1, `${tag}: pending stays 1`);
  };

  await checkBlockedResume('zero-delta', { raw_iron: 40 });
  await checkBlockedResume('unrelated-item', { raw_iron: 40, cobblestone: 12 });
  await checkBlockedResume('wrong-direction', { raw_iron: 50 });
  // N08: bag decrease alone (40->39, 40->1, 40->0) without target-container confirmation MUST stay unknown
  await checkBlockedResume('bag-39-no-chest', { raw_iron: 39 });
  await checkBlockedResume('bag-1-no-chest', { raw_iron: 1 });
  await checkBlockedResume('bag-0-no-chest', { raw_iron: 0 });
  // N09: revised write while pending MUST be blocked before body.execute
  await checkBlockedResume('revised-write-blocked', { raw_iron: 40 }, [
    { id: 'second_move', code: 'await mc.window({ action: "move", from: 27, to: 0, count: 40 }); return { deposited: 40 };', expect: { block: 'chest', pos: chestPos } },
  ]);
  assert.equal(moves, 1, 'N09: revised write must not reach body.execute while unresolved');

  // Matching target-container inbound confirmation (0 -> 40 at chestPos + bag 40 -> 0) reconciles cleanly (1 -> 0)
  setBag(body, { raw_iron: 0 });
  winObs = {
    epoch: body.epoch, isPlayerInventory: false, pos: chestPos, dimension: 'overworld',
    containerSlots: [{ slot: 0, name: 'raw_iron', count: 40 }], beforeItemCount: 0, updatedAt: Date.now() + 10,
  };
  const revOk = await core.call('run_script', {
    request_id: 'rec-rev-ok',
    pipeline: { op: 'revise', plan_id: paused.plan_id, expected_rev: plan.rev, tail: [{ id: 'done_step', code: 'return { ok: true };', expect: { block: 'chest', pos: chestPos }, next: '$done' }] },
  });
  const done = await core.call('run_script', {
    request_id: 'rec-res-ok',
    pipeline: { op: 'resume', plan_id: paused.plan_id, expected_rev: revOk.plan_rev },
  });
  assert.equal(done.effects, FX.CONFIRMED);
  assert.equal(done.plan_state, 'completed');
  assert.equal(plan.tripLedger?.pendingReconcile, null);
  assert.equal((await core.call('status', {})).pending_reconciliations?.length ?? 0, 0);

  // N14: must NOT reappear across 34/202/505 plan, job, and request rotations
  winObs = null;
  setBag(body, { dirt: 1 });
  for (let i = 0; i < 505; i++) {
    const args = i < 34 ? { pipeline: { op: 'start', steps: [{ id: `rot_${i}`, code: 'return true;', expect: { item: 'dirt', min: 1 } }] } } : { code: 'return true;' };
    const r = await core.call('run_script', { request_id: `rot-${i}`, ...args });
    assert.equal(r.state, 'ok');
    if (i === 33 || i === 201 || i === 504) {
      assert.equal((await core.call('status', {})).pending_reconciliations?.length ?? 0, 0, `i=${i}: resolved op must not reappear`);
    }
  }

  // Epoch change blocks reconciliation and keeps pendingReconcile intact
  setBag(body, { raw_iron: 0 });
  const paused2 = await core.call('run_script', {
    request_id: 'rec2-start',
    pipeline: {
      op: 'start', silent: true, limits: { max_trips: 3 },
      objective: { item: 'raw_iron', target: 40, basis: 'collected', dropoff_pos: chestPos },
      steps: [
        { id: 'gather2', code: 'await mc.dig({ pos: { x: 1, y: 64, z: 0 } }); return { ok: true };', expect: { item: 'raw_iron', min: 1 } },
        { id: 'deposit2', code: 'await mc.window({ action: "move", from: 27, to: 0, count: 40 }); return { deposited: 40 };', expect: { block: 'chest', pos: chestPos } },
      ],
    },
  });
  const plan2 = core.plans.get(paused2.plan_id);
  assert.ok(plan2?.tripLedger?.pendingReconcile);
  await core.call('disconnect', {});
  await core.call('connect', { profile: 'local' });
  setBag(body, { raw_iron: 0 });
  await assert.rejects(() => core.call('run_script', { request_id: 'rec2-res-stale', pipeline: { op: 'resume', plan_id: paused2.plan_id, expected_rev: plan2.rev } }), { code: E.EPOCH_STALE });
  assert.equal(reconcilePendingUnknownOnResume(plan2, body, core.epoch, false), false);
  assert.equal(plan2.effects, FX.UNKNOWN);
  assert.ok(plan2.tripLedger?.pendingReconcile);
});
