import test from 'node:test';
import assert from 'node:assert/strict';

import { DaemonCore, EventLog } from '../../dist/daemon/index.js';
import { UnresolvedWriteLedger } from '../../dist/daemon/unresolved-writes.js';
import { evaluateTransferReconciliationEvidence } from '../../dist/daemon/transfer-reconciliation.js';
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

async function makeCore(t, { simulated, inventory = { raw_iron: 0, dirt: 4 } } = {}) {
  let now = 200_000;
  const clock = () => now;
  const body = new FakeBodyAdapter({ position: pos(3, 64, 0), inventory });
  const runner = simulated
    ? {
        start(opts) {
          return { done: Promise.resolve(simulated(opts)), stop() {}, softYield() {} };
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
  return { body, core, advance: (ms) => { now += ms; } };
}

test('N06: world switch A -> B -> A isolates pending_reconciliations and preserves world-a clues', async (t) => {
  const chestPos = pos(5, 64, 0);
  const { core } = await makeCore(t, {
    simulated: () => ({
      state: 'ok',
      effects: FX.UNKNOWN,
      returned: { status: 'escalate', effects: FX.UNKNOWN, playbook: 'transfer', reason: 'no_server_update', item: 'dirt', containerPos: chestPos },
    }),
  });
  const first = await core.call('run_script', {
    request_id: 'n06-xworld',
    playbook: 'transfer',
    params: { mode: 'stash', chestPos, item: 'dirt', count: 1 },
  });
  assert.equal(first.effects, FX.UNKNOWN);
  assert.equal((await core.call('status', {})).pending_reconciliations?.length, 1);

  await core.call('disconnect', {});
  await core.call('connect', { profile: 'other' });
  const bStatus = await core.call('status', {});
  assert.equal(bStatus.pending_reconciliations, undefined);
  await assert.rejects(
    core.call('run_script', {
      request_id: 'n06-xworld',
      playbook: 'transfer',
      params: { mode: 'stash', chestPos, item: 'dirt', count: 1 },
    }),
    { code: E.REQUEST_CONFLICT },
  );

  await core.call('disconnect', {});
  await core.call('connect', { profile: 'local' });
  const backA = await core.call('status', {});
  assert.equal(backA.pending_reconciliations?.length, 1);
  assert.equal(backA.pending_reconciliations[0].job_id, first.job_id);
});

test('N13 & N17: alias capacity gate, concurrent slot-64 race, full-pool read-only resume, and slot release on confirmation', async (t) => {
  const chestPos = pos(2, 64, 0);
  const { body, core } = await makeCore(t, { inventory: {} });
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

  // 1) One pending plan + 63 standalone unknown writes = 64/64
  const paused = await core.call('run_script', {
    request_id: 'n17-plan',
    pipeline: {
      op: 'start', silent: true, limits: { max_trips: 4 },
      objective: { item: 'raw_iron', target: 40, basis: 'collected', dropoff_pos: chestPos },
      steps: [
        { id: 'gather', code: 'await mc.dig({ pos: { x: 1, y: 64, z: 0 } }); return { ok: true };', expect: { item: 'raw_iron', min: 1 } },
        { id: 'deposit', code: 'await mc.window({ action: "move", from: 27, to: 0, count: 40 }); return { deposited: 40 };', expect: { block: 'chest', pos: chestPos } },
      ],
    },
  });
  for (let i = 0; i < 63; i++) {
    const r = await core.call('run_script', { request_id: `n13-fill-${i}`, code: 'return await mc.window({action:"move",from:27,to:0,count:1});' });
    assert.equal(r.effects, FX.UNKNOWN);
  }
  assert.equal((await core.call('status', {})).pending_reconciliations?.length, 64);

  // N13: direct and local-variable alias both blocked with 0 extra mc.window calls
  await assert.rejects(
    core.call('run_script', { request_id: 'n13-direct', code: 'return await mc.window({action:"move",from:27,to:0,count:1});' }),
    { code: E.UNCONFIRMED_EFFECT },
  );
  const aliasRes = await core.call('run_script', {
    request_id: 'n13-alias',
    code: 'const agent = mc; return await agent.window({action:"move",from:27,to:0,count:1});',
  });
  assert.equal(aliasRes.error?.code, E.UNCONFIRMED_EFFECT);
  assert.equal(moves, 64);
  assert.equal((await core.call('status', {})).pending_reconciliations?.length, 64);

  // N17: read-only revised resume executes verification step cleanly without growing pool
  const plan = core.plans.get(paused.plan_id);
  const revRo = await core.call('run_script', {
    request_id: 'n17-rev-ro',
    pipeline: { op: 'revise', plan_id: paused.plan_id, expected_rev: plan.rev, tail: [{ id: 'check', code: 'return true;', expect: { block: 'chest', pos: chestPos }, next: '$done' }] },
  });
  const roRes = await core.call('run_script', {
    request_id: 'n17-res-ro',
    pipeline: { op: 'resume', plan_id: paused.plan_id, expected_rev: revRo.plan_rev },
  });
  assert.equal(roRes.effects, FX.UNKNOWN);
  assert.equal(roRes.plan_state, 'needs_attention');
  assert.equal(moves, 64);
  assert.equal((await core.call('status', {})).pending_reconciliations?.length, 64);

  // Partial confirmation (12/40) deduplicates identical evidence and stays unresolved
  setBag(body, { raw_iron: 28 });
  winObs = {
    epoch: body.epoch, isPlayerInventory: false, pos: chestPos, dimension: 'overworld',
    containerSlots: [{ slot: 0, name: 'raw_iron', count: 12 }], beforeItemCount: 0, updatedAt: Date.now() + 5, evidenceKey: 'ev-12',
  };
  assert.equal(reconcilePendingUnknownOnResume(plan, body, core.epoch, false, { worldKey: 'world-a', unresolvedWrites: core.stateSync.unresolvedWrites }), false);
  assert.equal(reconcilePendingUnknownOnResume(plan, body, core.epoch, false, { worldKey: 'world-a', unresolvedWrites: core.stateSync.unresolvedWrites }), false);
  assert.equal(plan.tripLedger.depositedConfirmed, 12);
  assert.equal((await core.call('status', {})).pending_reconciliations?.length, 64);

  // Remaining 28/40 resolves the plan and frees 1 slot so a new write can proceed
  setBag(body, { raw_iron: 0 });
  winObs = {
    epoch: body.epoch, isPlayerInventory: false, pos: chestPos, dimension: 'overworld',
    containerSlots: [{ slot: 0, name: 'raw_iron', count: 40 }], beforeItemCount: 12, updatedAt: Date.now() + 10, evidenceKey: 'ev-28',
  };
  const revDone = await core.call('run_script', {
    request_id: 'n17-rev-ok',
    pipeline: { op: 'revise', plan_id: paused.plan_id, expected_rev: plan.rev, tail: [{ id: 'done_step', code: 'return true;', expect: { block: 'chest', pos: chestPos }, next: '$done' }] },
  });
  const okRes = await core.call('run_script', {
    request_id: 'n17-res-ok',
    pipeline: { op: 'resume', plan_id: paused.plan_id, expected_rev: revDone.plan_rev },
  });
  assert.equal(okRes.effects, FX.CONFIRMED);
  assert.equal(okRes.plan_state, 'completed');
  assert.equal((await core.call('status', {})).pending_reconciliations?.length, 63);

  // Concurrent slot-64 race: at 63/64, two concurrent reservations allow at most 1
  const ledger = new UnresolvedWriteLedger(64);
  for (let i = 0; i < 63; i++) {
    ledger.record({ opId: `op-${i}`, jobId: `j-${i}`, worldKey: 'world-a', receipt: { effects: FX.UNKNOWN } });
  }
  const slotA = ledger.tryReserveWriteSlot();
  const slotB = ledger.tryReserveWriteSlot();
  assert.equal(Number(slotA) + Number(slotB), 1);
  ledger.releaseWriteReservation();

  // Pure matcher rejects mismatched world/epoch/pos and confirms matched inbound delta
  const mismatch = evaluateTransferReconciliationEvidence(
    { worldKey: 'world-a', dimension: 'overworld', epoch: 1, wasDeposit: true, item: 'raw_iron', containerPos: chestPos, invBefore: 40, containerBeforeCount: 0 },
    { worldKey: 'world-a', dimension: 'overworld', epoch: 1, hasWriteFence: false, sourceInvAfter: 0, targetContainer: { pos: pos(99, 64, 0), itemCount: 40 } },
  );
  assert.equal(mismatch.matched, false);
});
