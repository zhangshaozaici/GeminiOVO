import test from 'node:test';
import assert from 'node:assert/strict';

import { DaemonCore } from '../../dist/daemon/index.js';
import { FakeBodyAdapter } from '../../dist-test/fake-body-adapter.js';
import { BlockWritePolicy, OwnerRegistry } from '../../dist/policy/index.js';
import { EFFECT_CERTAINTY as FX, ERROR_CODES as E } from '../../dist/contracts/index.js';

const pos = (x, y = 64, z = 0) => ({ x, y, z });

function setBodyBag(body, item, count, fillerSlots = 0) {
  const slots = [];
  let rem = count;
  let slotIdx = 9;
  while (rem > 0 && slotIdx <= 44) {
    const stack = Math.min(64, rem);
    slots.push({ slot: slotIdx++, name: item, count: stack });
    rem -= stack;
  }
  for (let i = 0; i < fillerSlots && slotIdx <= 44; i++) {
    slots.push({ slot: slotIdx++, name: 'cobblestone', count: 64 });
  }
  body.inventory = {};
  for (const s of slots) body.inventory[s.name] = (body.inventory[s.name] ?? 0) + s.count;
  const origSnap = body.slotSnapshot.bind(body);
  body.slotSnapshot = () => {
    const base = origSnap();
    const arr = new Array(46).fill(null);
    for (const s of slots) arr[s.slot] = { ...s };
    return { ...base, epoch: body.epoch, stale: false, slots: arr, emptySlots: Math.max(0, 36 - slots.length) };
  };
  body.authoritativeCount = (name) => body.inventory[name] ?? 0;
}

async function makeLifecycleDaemon(t, { blockPolicy, ...opts } = {}) {
  const body = new FakeBodyAdapter({ position: pos(0.5, 64, 0.5), ...(blockPolicy ? { blockPolicy } : {}) });
  const core = new DaemonCore({
    body,
    owners: new OwnerRegistry({ owners: ['Alex'] }),
    tracePath: null,
    metricsPath: null,
    memoryDir: null,
    ambientChat: false,
    ...opts,
  });
  t.after(() => core.close());
  await core.call('connect', { profile: 'local' });
  const startPlan = (request_id, pipeline) =>
    core.call('run_script', { request_id, pipeline: { op: 'start', silent: true, ...pipeline } });
  const revisePlan = (request_id, plan_id, expected_rev, extra) =>
    core.call('run_script', { request_id, pipeline: { op: 'revise', plan_id, expected_rev, ...extra } });
  const resumePlan = (request_id, plan_id, expected_rev) =>
    core.call('run_script', { request_id, pipeline: { op: 'resume', plan_id, expected_rev } });
  const planStatus = (plan_id) => core.call('status', { plan_id });
  return { body, core, startPlan, revisePlan, resumePlan, planStatus };
}

test('AC3: unauthorized dropoff, missing/changed dropoff site, and immediate unconfirmed write fence report completed/remaining/reason without probing', async (t) => {
  const chestPos = pos(2, 64, 0);

  // 3a. Dropoff inside protected region -> blocked BEFORE opening chest, reports completed=40, remaining=24, reason=dropoff_unauthorized
  {
    const policy = new BlockWritePolicy();
    policy.addProtectedRegion({ id: 'private-vault', worldProfile: 'local', dimension: 'overworld', min: pos(2, 63, -1), max: pos(3, 66, 1) });
    let windowCalls = 0;
    const { body, startPlan, planStatus } = await makeLifecycleDaemon(t, { blockPolicy: policy });
    body.setBlock(chestPos, 'chest');
    setBodyBag(body, 'raw_iron', 0, 35);
    const origExec = body.execute.bind(body);
    body.execute = async (cap, args, ctx) => {
      if (cap === 'mc.dig') {
        setBodyBag(body, 'raw_iron', 40, 35);
        return { status: 'ok', effects: FX.CONFIRMED, obtained: 40, broken: 1 };
      }
      if (cap === 'mc.window') {
        windowCalls++;
        return { status: 'ok', effects: FX.CONFIRMED };
      }
      return origExec(cap, args, ctx);
    };
    const res = await startPlan('unauth-dropoff', {
      limits: { max_trips: 3 },
      objective: { item: 'raw_iron', target: 64, basis: 'collected', dropoff_pos: chestPos },
      steps: [
        { id: 'decide', branch: { cases: [{ when: { kind: 'confirmed_progress', op: '>=', value: 64 }, next: '$done' }, { when: { kind: 'free_slots', op: '==', value: 0 }, next: 'deposit' }], otherwise: 'gather' } },
        { id: 'gather', code: 'await mc.dig({ pos: { x: 1, y: 64, z: 0 } }); return { confirmed: 40 };', expect: { item: 'raw_iron', min: 1 }, next: 'decide' },
        { id: 'deposit', code: 'await mc.window({ action: "move", from: 27, to: 0, count: 40 }); return { deposited: 40 };', expect: { block: 'chest', pos: chestPos }, next: 'decide' },
      ],
    });
    assert.equal(windowCalls, 0, 'must never touch unauthorized dropoff chest');
    assert.equal(res.plan_state, 'needs_attention');
    assert.equal(res.blocker?.reason, 'dropoff_unauthorized');
    assert.equal(res.blocker?.requires_revision, true);
    assert.equal(res.blocker?.completed, 40);
    assert.equal(res.blocker?.remaining_need?.remaining, 24);
    assert.deepEqual((await planStatus(res.plan_id)).remaining_need, res.remaining_need);
  }

  // 3b. Site change: dropoff chest removed/replaced by stone after gather -> reports dropoff_missing with completed=40, remaining=24
  {
    let windowCalls = 0;
    const { body, startPlan, planStatus } = await makeLifecycleDaemon(t);
    body.setBlock(chestPos, 'chest');
    setBodyBag(body, 'raw_iron', 0, 35);
    const origExec = body.execute.bind(body);
    body.execute = async (cap, args, ctx) => {
      if (cap === 'mc.dig') {
        setBodyBag(body, 'raw_iron', 40, 35);
        body.setBlock(chestPos, 'stone'); // chest broken/replaced during trip
        return { status: 'ok', effects: FX.CONFIRMED, obtained: 40, broken: 1 };
      }
      if (cap === 'mc.window') {
        windowCalls++;
        return { status: 'ok', effects: FX.CONFIRMED };
      }
      return origExec(cap, args, ctx);
    };
    const res = await startPlan('missing-dropoff-site', {
      limits: { max_trips: 3 },
      objective: { item: 'raw_iron', target: 64, basis: 'collected', dropoff_pos: chestPos },
      steps: [
        { id: 'decide', branch: { cases: [{ when: { kind: 'confirmed_progress', op: '>=', value: 64 }, next: '$done' }, { when: { kind: 'free_slots', op: '==', value: 0 }, next: 'deposit' }], otherwise: 'gather' } },
        { id: 'gather', code: 'await mc.dig({ pos: { x: 1, y: 64, z: 0 } }); return { confirmed: 40 };', expect: { item: 'raw_iron', min: 1 }, next: 'decide' },
        { id: 'deposit', code: 'await mc.window({ action: "move", from: 27, to: 0, count: 40 }); return { deposited: 40 };', expect: { block: 'chest', pos: chestPos }, next: 'decide' },
      ],
    });
    assert.equal(windowCalls, 0);
    assert.equal(res.plan_state, 'needs_attention');
    assert.equal(res.blocker?.reason, 'dropoff_missing');
    assert.equal(res.blocker?.requires_revision, true);
    assert.equal(res.blocker?.completed, 40);
    assert.equal(res.blocker?.remaining_need?.remaining, 24);
    assert.deepEqual((await planStatus(res.plan_id)).remaining_need, res.remaining_need);
  }

  // 3c. Unconfirmed write (FX.UNKNOWN) pauses IMMEDIATELY on the spot — never runs a 2nd trip to probe/retry
  {
    let digCalls = 0;
    let depositCalls = 0;
    const { body, startPlan, resumePlan, planStatus } = await makeLifecycleDaemon(t);
    body.setBlock(chestPos, 'chest');
    setBodyBag(body, 'raw_iron', 0, 35);
    const origExec = body.execute.bind(body);
    body.execute = async (cap, args, ctx) => {
      if (cap === 'mc.dig') {
        digCalls++;
        setBodyBag(body, 'raw_iron', 40, 35);
        return { status: 'ok', effects: FX.CONFIRMED, obtained: 40, broken: 1 };
      }
      if (cap === 'mc.window') {
        depositCalls++;
        return { status: 'unconfirmed', dispatch: 'sent', effects: FX.UNKNOWN, unconfirmed: [chestPos], remaining: 1 };
      }
      return origExec(cap, args, ctx);
    };
    const res = await startPlan('unconfirmed-no-probe', {
      limits: { max_trips: 5 },
      objective: { item: 'raw_iron', target: 64, basis: 'collected', dropoff_pos: chestPos },
      steps: [
        { id: 'decide', branch: { cases: [{ when: { kind: 'confirmed_progress', op: '>=', value: 64 }, next: '$done' }, { when: { kind: 'free_slots', op: '==', value: 0 }, next: 'deposit' }], otherwise: 'gather' } },
        { id: 'gather', code: 'await mc.dig({ pos: { x: 1, y: 64, z: 0 } }); return { confirmed: 40 };', expect: { item: 'raw_iron', min: 1 }, next: 'decide' },
        { id: 'deposit', code: 'await mc.window({ action: "move", from: 27, to: 0, count: 40 }); return { deposited: 40 };', expect: { block: 'chest', pos: chestPos }, next: 'decide' },
      ],
    });
    assert.equal(digCalls, 1, 'must NOT launch a 2nd gather trip after unconfirmed deposit');
    assert.equal(depositCalls, 1, 'must NOT retry unconfirmed deposit');
    assert.equal(res.effects, FX.UNKNOWN);
    assert.equal(res.plan_state, 'needs_attention');
    assert.equal(res.blocker?.requires_revision, true);
    assert.equal(res.remaining_need?.unverifiable, true);
    assert.equal(res.remaining_need?.last_confirmed, 40);
    const st = await planStatus(res.plan_id);
    assert.equal(st.effects, FX.UNKNOWN);
    assert.deepEqual(st.remaining_need, res.remaining_need);
    await assert.rejects(resumePlan('no-verbatim-replay', res.plan_id, res.plan_rev), { code: E.BAD_ARGUMENT });
    assert.equal(depositCalls, 1);
  }
});

test('AC4: mid-run owner stop, objective revision, late confirmation reconciliation, and disconnect/reconnect non-replay keep status & receipts consistent', async (t) => {
  const chestPos = pos(2, 64, 0);

  // 4a. Mid-run owner stop ("停") after trip 1 halts cleanly; status({ plan_id }) matches final receipt
  {
    let digs = 0;
    const trip2Entered = Promise.withResolvers();
    const { body, core, startPlan, planStatus } = await makeLifecycleDaemon(t, { syncWaitMs: 5 });
    setBodyBag(body, 'raw_iron', 0, 10);
    const origExec = body.execute.bind(body);
    body.execute = async (cap, args, ctx) => {
      if (cap === 'mc.dig') {
        digs++;
        if (digs === 1) {
          setBodyBag(body, 'raw_iron', 40, 10);
          return { status: 'ok', effects: FX.CONFIRMED, obtained: 40, broken: 1 };
        }
        trip2Entered.resolve();
        await new Promise((resolve) => ctx.signal?.addEventListener('abort', resolve, { once: true }));
        return { status: 'blocked', dispatch: 'notSent', effects: FX.CONFIRMED, reason: 'stopped' };
      }
      return origExec(cap, args, ctx);
    };
    const running = await startPlan('owner-stop-mid-trip', {
      limits: { max_trips: 5 },
      objective: { item: 'raw_iron', target: 64, basis: 'collected' },
      steps: [
        { id: 'decide', branch: { when: { kind: 'confirmed_progress', op: '>=', value: 64 }, on_true: '$done', on_false: 'gather' } },
        { id: 'gather', code: 'await mc.dig({ pos: { x: 1, y: 64, z: 0 } }); return { ok: true };', expect: { item: 'raw_iron', min: 1 }, next: 'decide' },
      ],
    });
    await trip2Entered.promise;
    body.playerChat('Alex', '停');
    const finalReceipt = await core.jobs.get(running.job_id).done;
    assert.equal(core.stopLatch.halted, true);
    assert.equal(digs, 2);
    assert.equal(finalReceipt.remaining_need?.confirmed, 40);
    assert.equal(finalReceipt.remaining_need?.remaining, 24);
    const st = await planStatus(running.plan_id);
    assert.equal(st.state, finalReceipt.plan_state);
    assert.deepEqual(st.remaining_need, finalReceipt.remaining_need);
  }

  // 4b. Objective revision (64 -> 48) preserves confirmed 40 and completes after gathering only 8 more
  {
    let digs = 0;
    const { body, startPlan, revisePlan, resumePlan, planStatus } = await makeLifecycleDaemon(t);
    setBodyBag(body, 'raw_iron', 0, 10);
    const origExec = body.execute.bind(body);
    body.execute = async (cap, args, ctx) => {
      if (cap === 'mc.dig') {
        digs++;
        const add = digs === 1 ? 40 : 8;
        setBodyBag(body, 'raw_iron', (body.inventory.raw_iron ?? 0) + add, 10);
        return { status: 'ok', effects: FX.CONFIRMED, obtained: add, broken: 1 };
      }
      return origExec(cap, args, ctx);
    };
    const paused = await startPlan('revise-objective-1', {
      limits: { max_trips: 1 },
      objective: { item: 'raw_iron', target: 64, basis: 'collected' },
      steps: [
        { id: 'decide', branch: { when: { kind: 'confirmed_progress', op: '>=', value: 64 }, on_true: '$done', on_false: 'gather' } },
        { id: 'gather', code: 'await mc.dig({ pos: { x: 1, y: 64, z: 0 } }); return { ok: true };', expect: { item: 'raw_iron', min: 1 }, next: 'decide' },
      ],
    });
    assert.equal(paused.plan_state, 'needs_attention');
    assert.equal(paused.remaining_need?.confirmed, 40);
    assert.equal(paused.remaining_need?.remaining, 24);

    const rev = await revisePlan('revise-objective-2', paused.plan_id, paused.plan_rev, {
      limits: { max_trips: 3 },
      objective: { item: 'raw_iron', target: 48, basis: 'collected' },
      tail: [
        { id: 'gather_rest', code: 'await mc.dig({ pos: { x: 1, y: 64, z: 0 } }); return { ok: true };', expect: { item: 'raw_iron', min: 48 }, next: '$done' },
      ],
    });
    assert.equal(rev.plan_rev, 2);
    const midStatus = await planStatus(paused.plan_id);
    assert.equal(midStatus.remaining_need?.target, 48);
    assert.equal(midStatus.remaining_need?.confirmed, 40);
    assert.equal(midStatus.remaining_need?.remaining, 8);

    const done = await resumePlan('revise-objective-3', paused.plan_id, rev.plan_rev);
    assert.equal(done.plan_state, 'completed');
    assert.equal(digs, 2);
    assert.equal(done.remaining_need?.confirmed, 48);
    assert.equal(done.remaining_need?.remaining, 0);
    assert.deepEqual((await planStatus(paused.plan_id)).remaining_need, done.remaining_need);
  }

  // 4c. Late confirmation ("确认迟到"): unconfirmed deposit pauses -> server confirms deposit late -> revise + resume reconciles & completes at 64
  {
    let digs = 0;
    const { body, startPlan, revisePlan, resumePlan, planStatus } = await makeLifecycleDaemon(t);
    body.setBlock(chestPos, 'chest');
    setBodyBag(body, 'raw_iron', 0, 35);
    const origExec = body.execute.bind(body);
    body.execute = async (cap, args, ctx) => {
      if (cap === 'mc.dig') {
        digs++;
        const add = digs === 1 ? 40 : 24;
        setBodyBag(body, 'raw_iron', (body.inventory.raw_iron ?? 0) + add, 35);
        return { status: 'ok', effects: FX.CONFIRMED, obtained: add, broken: 1 };
      }
      if (cap === 'mc.window') {
        return { status: 'unconfirmed', dispatch: 'sent', effects: FX.UNKNOWN, unconfirmed: [chestPos], remaining: 1 };
      }
      return origExec(cap, args, ctx);
    };
    const fenced = await startPlan('late-confirm-1', {
      limits: { max_trips: 4 },
      objective: { item: 'raw_iron', target: 64, basis: 'collected', dropoff_pos: chestPos },
      steps: [
        { id: 'decide', branch: { cases: [{ when: { kind: 'confirmed_progress', op: '>=', value: 64 }, next: '$done' }, { when: { kind: 'free_slots', op: '==', value: 0 }, next: 'deposit' }], otherwise: 'gather' } },
        { id: 'gather', code: 'await mc.dig({ pos: { x: 1, y: 64, z: 0 } }); return { ok: true };', expect: { item: 'raw_iron', min: 1 }, next: 'decide' },
        { id: 'deposit', code: 'await mc.window({ action: "move", from: 27, to: 0, count: 40 }); return { deposited: 40 };', expect: { block: 'chest', pos: chestPos }, next: 'decide' },
      ],
    });
    assert.equal(fenced.effects, FX.UNKNOWN);
    assert.equal(fenced.remaining_need?.unverifiable, true);
    assert.equal(fenced.remaining_need?.last_confirmed, 40);

    // Late server packet lands while paused: bag is now empty + target chest confirms +40 raw_iron
    setBodyBag(body, 'raw_iron', 0, 35);
    body.inspectWindow = () => ({
      epoch: body.epoch,
      isPlayerInventory: false,
      pos: chestPos,
      dimension: 'overworld',
      containerSlots: [{ slot: 0, name: 'raw_iron', count: 40 }],
      beforeItemCount: 0,
      updatedAt: Date.now() + 10,
    });
    const rev = await revisePlan('late-confirm-2', fenced.plan_id, fenced.plan_rev, {
      tail: [
        { id: 'gather_remaining', code: 'await mc.dig({ pos: { x: 1, y: 64, z: 0 } }); return { ok: true };', expect: { item: 'raw_iron', min: 24 }, next: '$done' },
      ],
    });
    const completed = await resumePlan('late-confirm-3', fenced.plan_id, rev.plan_rev);
    assert.equal(completed.plan_state, 'completed');
    assert.equal(completed.effects, FX.CONFIRMED);
    assert.equal(digs, 2);
    assert.equal(completed.remaining_need?.confirmed, 64);
    assert.equal(completed.remaining_need?.remaining, 0);
    assert.equal(completed.remaining_need?.deposited, 40);
    const st = await planStatus(fenced.plan_id);
    assert.equal(st.state, 'completed');
    assert.equal(st.effects, FX.CONFIRMED);
    assert.deepEqual(st.remaining_need, completed.remaining_need);
  }

  // 4d. Disconnect + reconnect NEVER auto-replays old ops; old resume rejected with EPOCH_STALE; status matches final receipt
  {
    let digs = 0;
    const trip2Entered = Promise.withResolvers();
    const { body, core, startPlan, resumePlan, planStatus } = await makeLifecycleDaemon(t, { syncWaitMs: 5 });
    setBodyBag(body, 'raw_iron', 0, 10);
    const origExec = body.execute.bind(body);
    body.execute = async (cap, args, ctx) => {
      if (cap === 'mc.dig') {
        digs++;
        if (digs === 1) {
          setBodyBag(body, 'raw_iron', 40, 10);
          return { status: 'ok', effects: FX.CONFIRMED, obtained: 40, broken: 1 };
        }
        trip2Entered.resolve();
        await new Promise((resolve) => ctx.signal?.addEventListener('abort', resolve, { once: true }));
        return { status: 'blocked', dispatch: 'notSent', effects: FX.CONFIRMED, reason: 'disconnected' };
      }
      return origExec(cap, args, ctx);
    };
    const running = await startPlan('disconnect-no-replay', {
      limits: { max_trips: 5 },
      objective: { item: 'raw_iron', target: 64, basis: 'collected' },
      steps: [
        { id: 'decide', branch: { when: { kind: 'confirmed_progress', op: '>=', value: 64 }, on_true: '$done', on_false: 'gather' } },
        { id: 'gather', code: 'await mc.dig({ pos: { x: 1, y: 64, z: 0 } }); return { ok: true };', expect: { item: 'raw_iron', min: 1 }, next: 'decide' },
      ],
    });
    await trip2Entered.promise;
    await core.call('disconnect', {});
    const settled = await core.jobs.get(running.job_id).done;
    assert.equal(settled.remaining_need?.confirmed, 40);
    assert.equal(settled.remaining_need?.remaining, 24);

    await core.call('connect', { profile: 'local' });
    assert.equal(digs, 2, 'reconnect must never auto-replay old plan ops');
    await assert.rejects(resumePlan('old-epoch-resume', running.plan_id, settled.plan_rev), { code: E.EPOCH_STALE });
    assert.equal(digs, 2);
    const st = await planStatus(running.plan_id);
    assert.equal(st.state, settled.plan_state);
    assert.deepEqual(st.remaining_need, settled.remaining_need);
  }
});
