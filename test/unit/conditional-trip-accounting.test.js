import test from 'node:test';
import assert from 'node:assert/strict';

import { DaemonCore } from '../../dist/daemon/index.js';
import { FakeBodyAdapter } from '../../dist-test/fake-body-adapter.js';
import { BlockWritePolicy, OwnerRegistry } from '../../dist/policy/index.js';
import { EFFECT_CERTAINTY as FX, ERROR_CODES as E } from '../../dist/contracts/index.js';

const pos = (x, y = 64, z = 0) => ({ x, y, z });

function makeBagWithCount(item, count, fillerSlots = 0) {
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
  return slots;
}

function setBodyBag(body, item, count, fillerSlots = 0) {
  const slots = makeBagWithCount(item, count, fillerSlots);
  body.inventory = {};
  for (const s of slots) {
    body.inventory[s.name] = (body.inventory[s.name] ?? 0) + s.count;
  }
  const origSnap = body.slotSnapshot.bind(body);
  body.slotSnapshot = () => {
    const base = origSnap();
    const arr = new Array(46).fill(null);
    for (const s of slots) arr[s.slot] = { ...s };
    const emptySlots = Math.max(0, 36 - slots.length);
    return { ...base, epoch: body.epoch, stale: false, slots: arr, emptySlots };
  };
  body.authoritativeCount = (name) => body.inventory[name] ?? 0;
}

async function makeTripDaemon(t, { bodyOpts = {}, blockPolicy, ...opts } = {}) {
  const body = new FakeBodyAdapter({ position: pos(0.5, 64, 0.5), ...(blockPolicy ? { blockPolicy } : {}), ...bodyOpts });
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

test('AC1: collected basis keeps confirmed dropoff progress (40 + deposit + 24 = 64), carried excludes deposited items, and withdraw never double-counts', async (t) => {
  const chestPos = pos(2, 64, 0);

  // 1a. basis="collected": Trip 1 gathers 40 (bag fills) -> deposits 40 via real mc.window -> Trip 2 gathers 24 -> completes at 64 with no 3rd trip
  {
    const log = [];
    let gatherTrips = 0;
    let chestIron = 0;
    const { body, startPlan, planStatus } = await makeTripDaemon(t);
    body.setBlock(chestPos, 'chest');
    setBodyBag(body, 'raw_iron', 0, 35);

    const origExec = body.execute.bind(body);
    body.execute = async (cap, args, ctx) => {
      if (cap === 'mc.dig') {
        gatherTrips++;
        const add = gatherTrips === 1 ? 40 : 24;
        log.push(`gather:${add}`);
        setBodyBag(body, 'raw_iron', (body.inventory.raw_iron ?? 0) + add, 35);
        return { status: 'ok', effects: FX.CONFIRMED, obtained: add, broken: 1 };
      }
      if (cap === 'mc.window' && args.action === 'move') {
        const amt = args.count ?? 40;
        if (args.from >= 27 && args.to < 27) {
          log.push(`deposit:${amt}`);
          chestIron += amt;
          setBodyBag(body, 'raw_iron', Math.max(0, (body.inventory.raw_iron ?? 0) - amt), 35);
          return {
            status: 'ok',
            effects: FX.CONFIRMED,
            action: 'move',
            count: amt,
            containerPos: chestPos,
            containerDelta: { raw_iron: amt },
          };
        }
      }
      return origExec(cap, args, ctx);
    };

    const res = await startPlan('collected-64', {
      limits: { max_trips: 2 },
      objective: { item: 'raw_iron', target: 64, basis: 'collected', dropoff_pos: chestPos },
      steps: [
        {
          id: 'decide',
          branch: {
            cases: [
              { when: { kind: 'confirmed_progress', op: '>=', value: 64 }, next: '$done' },
              { when: { kind: 'free_slots', op: '==', value: 0 }, next: 'deposit' },
            ],
            otherwise: 'gather',
          },
        },
        {
          id: 'gather',
          code: 'const r = await mc.dig({ pos: { x: 1, y: 64, z: 0 } }); return { confirmed: r.obtained };',
          expect: { item: 'raw_iron', min: 1 },
          next: 'decide',
        },
        {
          id: 'deposit',
          code: 'const r = await mc.window({ action: "move", from: 27, to: 0, count: 40 }); return { confirmed: r.count, deposited: r.count };',
          expect: { block: 'chest', pos: chestPos },
          next: 'decide',
        },
      ],
    });

    assert.equal(res.plan_state, 'completed');
    assert.equal(res.effects, FX.CONFIRMED);
    assert.equal(gatherTrips, 2, 'must stop immediately after reaching 64 without launching trip 3');
    assert.equal(chestIron, 40);
    assert.deepEqual(log, ['gather:40', 'deposit:40', 'gather:24']);
    assert.equal(res.remaining_need?.confirmed, 64);
    assert.equal(res.remaining_need?.remaining, 0);
    assert.equal(res.remaining_need?.deposited, 40);
    const st = await planStatus(res.plan_id);
    assert.deepEqual(st.remaining_need, res.remaining_need);
  }

  // 1b. basis="carried": items deposited into chest MUST NOT count as carried progress
  {
    const { body, startPlan, planStatus } = await makeTripDaemon(t);
    body.setBlock(chestPos, 'chest');
    setBodyBag(body, 'raw_iron', 0, 35);

    const origExec = body.execute.bind(body);
    body.execute = async (cap, args, ctx) => {
      if (cap === 'mc.dig') {
        setBodyBag(body, 'raw_iron', 40, 35);
        return { status: 'ok', effects: FX.CONFIRMED, obtained: 40, broken: 1 };
      }
      if (cap === 'mc.window' && args.action === 'move') {
        setBodyBag(body, 'raw_iron', 0, 35);
        return {
          status: 'ok',
          effects: FX.CONFIRMED,
          action: 'move',
          count: 40,
          containerPos: chestPos,
          containerDelta: { raw_iron: 40 },
        };
      }
      return origExec(cap, args, ctx);
    };

    const res = await startPlan('carried-excludes-chest', {
      objective: { item: 'raw_iron', target: 64, basis: 'carried', dropoff_pos: chestPos },
      steps: [
        {
          id: 'gather',
          code: 'const r = await mc.dig({ pos: { x: 1, y: 64, z: 0 } }); return { confirmed: r.obtained };',
          expect: { item: 'raw_iron', min: 40 },
        },
        {
          id: 'deposit',
          code: 'await mc.window({ action: "move", from: 27, to: 0, count: 40 }); return { confirmed: 40 };',
          expect: { block: 'chest', pos: chestPos },
        },
        {
          id: 'check',
          branch: {
            when: { kind: 'confirmed_progress', op: '>=', value: 40 },
            on_true: '$done',
            on_false: '$pause',
          },
        },
      ],
    });

    assert.equal(res.plan_state, 'needs_attention');
    assert.equal(res.blocker?.reason, 'branch_pause');
    assert.equal(res.remaining_need?.confirmed, 0);
    assert.equal(res.remaining_need?.remaining, 64);
    const st = await planStatus(res.plan_id);
    assert.equal(st.remaining_need?.confirmed, 0);
    assert.equal(st.remaining_need?.remaining, 64);
  }

  // 1c. Anti-double-counting: withdrawing the deposited 40 back from chest MUST NOT count as newly gathered
  {
    let gatherCalls = 0;
    const { body, startPlan, planStatus } = await makeTripDaemon(t);
    body.setBlock(chestPos, 'chest');
    setBodyBag(body, 'raw_iron', 0, 34);

    const origExec = body.execute.bind(body);
    body.execute = async (cap, args, ctx) => {
      if (cap === 'mc.dig') {
        gatherCalls++;
        const add = gatherCalls === 1 ? 40 : 24;
        setBodyBag(body, 'raw_iron', (body.inventory.raw_iron ?? 0) + add, 34);
        return { status: 'ok', effects: FX.CONFIRMED, obtained: add, broken: 1 };
      }
      if (cap === 'mc.window' && args.action === 'move') {
        if (args.from >= 27 && args.to < 27) {
          setBodyBag(body, 'raw_iron', Math.max(0, (body.inventory.raw_iron ?? 0) - 40), 34);
          return {
            status: 'ok',
            effects: FX.CONFIRMED,
            action: 'move',
            count: 40,
            containerPos: chestPos,
            containerDelta: { raw_iron: 40 },
          };
        }
        if (args.from < 27 && args.to >= 27) {
          setBodyBag(body, 'raw_iron', (body.inventory.raw_iron ?? 0) + 40, 34);
          return {
            status: 'ok',
            effects: FX.CONFIRMED,
            action: 'move',
            count: 40,
            containerPos: chestPos,
            inventoryStart: 27,
            changedSlots: [
              { slot: 0, before: { name: 'raw_iron', count: 40 }, after: null },
              { slot: 27, before: null, after: { name: 'raw_iron', count: 40 } },
            ],
          };
        }
      }
      return origExec(cap, args, ctx);
    };

    const res = await startPlan('no-double-count-withdraw', {
      objective: { item: 'raw_iron', target: 64, basis: 'collected', dropoff_pos: chestPos },
      steps: [
        {
          id: 'gather1',
          code: 'await mc.dig({ pos: { x: 1, y: 64, z: 0 } }); return { confirmed: 40 };',
          expect: { item: 'raw_iron', min: 40 },
        },
        {
          id: 'deposit1',
          code: 'await mc.window({ action: "move", from: 27, to: 0, count: 40 }); return { confirmed: 40 };',
          expect: { block: 'chest', pos: chestPos },
        },
        {
          id: 'withdraw1',
          code: 'await mc.window({ action: "move", from: 0, to: 27, count: 40 }); return { confirmed: 40 };',
          expect: { item: 'raw_iron', min: 40 },
        },
        {
          id: 'verify_still_40',
          branch: {
            when: { kind: 'confirmed_progress', op: '>=', value: 64 },
            on_true: '$pause',
            on_false: 'gather2',
          },
        },
        {
          id: 'gather2',
          code: 'await mc.dig({ pos: { x: 1, y: 64, z: 0 } }); return { confirmed: 24 };',
          expect: { item: 'raw_iron', min: 64 },
          next: '$done',
        },
      ],
    });

    assert.equal(res.plan_state, 'completed', 'withdrawing 40 must NOT falsely hit 64; must proceed to gather2');
    assert.equal(gatherCalls, 2);
    assert.equal(res.remaining_need?.confirmed, 64);
    assert.equal(res.remaining_need?.remaining, 0);
    const st = await planStatus(res.plan_id);
    assert.equal(st.remaining_need?.confirmed, 64);
    assert.equal(st.remaining_need?.remaining, 0);
  }
});

test('AC2: loop shares plan budget across branches and stops on max_trips, max_duration_ms, or 2 consecutive zero-progress trips', async (t) => {
  const chestPos = pos(2, 64, 0);

  // 2a. max_trips=2 stops cleanly when target unmet, sharing writes/reads budget across gather+deposit branches
  {
    let gathers = 0;
    const { body, startPlan, planStatus } = await makeTripDaemon(t);
    body.setBlock(chestPos, 'chest');
    setBodyBag(body, 'raw_iron', 0, 35);
    const origExec = body.execute.bind(body);
    body.execute = async (cap, args, ctx) => {
      if (cap === 'mc.dig') {
        gathers++;
        setBodyBag(body, 'raw_iron', (body.inventory.raw_iron ?? 0) + 20, 35);
        return { status: 'ok', effects: FX.CONFIRMED, obtained: 20, broken: 1 };
      }
      if (cap === 'mc.window' && args.action === 'move') {
        setBodyBag(body, 'raw_iron', 0, 35);
        return { status: 'ok', effects: FX.CONFIRMED, action: 'move', count: 20, containerPos: chestPos, containerDelta: { raw_iron: 20 } };
      }
      return origExec(cap, args, ctx);
    };
    const res = await startPlan('cap-max-trips', {
      limits: { max_trips: 2 },
      objective: { item: 'raw_iron', target: 64, basis: 'collected', dropoff_pos: chestPos },
      steps: [
        { id: 'decide', branch: { cases: [{ when: { kind: 'confirmed_progress', op: '>=', value: 64 }, next: '$done' }, { when: { kind: 'free_slots', op: '==', value: 0 }, next: 'deposit' }], otherwise: 'gather' } },
        { id: 'gather', code: 'await mc.dig({ pos: { x: 1, y: 64, z: 0 } }); return { confirmed: 20 };', expect: { item: 'raw_iron', min: 1 }, next: 'decide' },
        { id: 'deposit', code: 'await mc.window({ action: "move", from: 27, to: 0, count: 20 }); return { deposited: 20 };', expect: { block: 'chest', pos: chestPos }, next: 'decide' },
      ],
    });
    assert.equal(gathers, 2);
    assert.equal(res.plan_state, 'needs_attention');
    assert.equal(res.blocker?.reason, 'trip_limit_reached');
    assert.equal(res.blocker?.completed, 40);
    assert.equal(res.blocker?.remaining_need?.remaining, 24);
    const st = await planStatus(res.plan_id);
    assert.equal(st.remaining_need?.confirmed, 40);
    assert.equal(st.remaining_need?.trips, 2);
    assert.ok(st.remaining_budget.writes < 400 && st.remaining_budget.reads < 1600, 'shared budget must charge across branches');
  }

  // 2b. 2 consecutive zero-progress trips immediately escalate after 1 good trip + 2 empty trips (never trip 4)
  {
    let gathers = 0;
    const { body, startPlan, planStatus } = await makeTripDaemon(t);
    setBodyBag(body, 'raw_iron', 0, 10);
    const origExec = body.execute.bind(body);
    body.execute = async (cap, args, ctx) => {
      if (cap === 'mc.dig') {
        gathers++;
        const add = gathers === 1 ? 20 : 0;
        if (add > 0) setBodyBag(body, 'raw_iron', (body.inventory.raw_iron ?? 0) + add, 10);
        return { status: 'ok', effects: FX.CONFIRMED, obtained: add, broken: 1 };
      }
      return origExec(cap, args, ctx);
    };
    const res = await startPlan('two-zero-progress-trips', {
      limits: { max_trips: 10 },
      objective: { item: 'raw_iron', target: 64, basis: 'collected' },
      steps: [
        { id: 'decide', branch: { when: { kind: 'confirmed_progress', op: '>=', value: 64 }, on_true: '$done', on_false: 'gather' } },
        { id: 'gather', code: 'await mc.dig({ pos: { x: 1, y: 64, z: 0 } }); return { ok: true };', expect: { item: 'raw_iron', min: 1 }, next: 'decide' },
      ],
    });
    assert.equal(gathers, 3, '1 productive trip + 2 consecutive zero-progress trips must stop before trip 4');
    assert.equal(res.plan_state, 'needs_attention');
    assert.equal(res.blocker?.reason, 'zero_progress_trips');
    assert.equal(res.blocker?.completed, 20);
    assert.equal(res.blocker?.remaining_need?.remaining, 44);
    const st = await planStatus(res.plan_id);
    assert.deepEqual(st.remaining_need, res.remaining_need);
    assert.equal(st.blocker?.reason, 'zero_progress_trips');
  }

  // 2c. max_duration_ms cap stops loop cleanly sharing original plan start clock across branches
  {
    let gathers = 0;
    const { body, core, startPlan, planStatus } = await makeTripDaemon(t);
    setBodyBag(body, 'raw_iron', 0, 10);
    const origExec = body.execute.bind(body);
    body.execute = async (cap, args, ctx) => {
      if (cap === 'mc.dig') {
        gathers++;
        setBodyBag(body, 'raw_iron', (body.inventory.raw_iron ?? 0) + 12, 10);
        // Advance ledger/branch start clock past max_duration_ms after trip 1 without sleeping
        const activePlan = core.active?.plan;
        if (activePlan?.tripLedger) activePlan.tripLedger.startedMono -= 5000;
        if (activePlan?.branchState) activePlan.branchState.startedMono -= 5000;
        return { status: 'ok', effects: FX.CONFIRMED, obtained: 12, broken: 1 };
      }
      return origExec(cap, args, ctx);
    };
    const res = await startPlan('duration-cap', {
      limits: { max_duration_ms: 1000, max_trips: 10 },
      objective: { item: 'raw_iron', target: 64, basis: 'collected' },
      steps: [
        { id: 'decide', branch: { when: { kind: 'confirmed_progress', op: '>=', value: 64 }, on_true: '$done', on_false: 'gather' } },
        { id: 'gather', code: 'await mc.dig({ pos: { x: 1, y: 64, z: 0 } }); return { confirmed: 12 };', expect: { item: 'raw_iron', min: 1 }, next: 'decide' },
      ],
    });
    assert.equal(gathers, 1);
    assert.equal(res.plan_state, 'needs_attention');
    assert.equal(res.blocker?.reason, 'loop_duration_limit_reached');
    assert.equal(res.blocker?.completed, 12);
    assert.equal(res.blocker?.remaining_need?.remaining, 52);
    assert.deepEqual((await planStatus(res.plan_id)).remaining_need, res.remaining_need);
  }
});
