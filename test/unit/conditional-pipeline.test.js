import test from 'node:test';
import assert from 'node:assert/strict';

import { DaemonCore, PrivateHttpServer } from '../../dist/daemon/index.js';
import { DaemonClient, StdioMcpBridge } from '../../dist/bridge/index.js';
import { FakeBodyAdapter } from '../../dist-test/fake-body-adapter.js';
import { OwnerRegistry } from '../../dist/policy/index.js';
import { EFFECT_CERTAINTY as FX, ERROR_CODES as E, MCP_TOOLS } from '../../dist/contracts/index.js';

const pos = (x, y = 64, z = 0) => ({ x, y, z });

async function makeConditionalDaemon(t, { bodyOpts = {}, ...opts } = {}) {
  const body = new FakeBodyAdapter({ position: pos(0.5, 64, 0.5), ...bodyOpts });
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
  const revisePlan = (request_id, plan_id, expected_rev, tail) =>
    core.call('run_script', { request_id, pipeline: { op: 'revise', plan_id, expected_rev, tail } });
  const resumePlan = (request_id, plan_id, expected_rev) =>
    core.call('run_script', { request_id, pipeline: { op: 'resume', plan_id, expected_rev } });
  const planStatus = (plan_id) => core.call('status', { plan_id });
  return { body, core, startPlan, revisePlan, resumePlan, planStatus };
}

function makeFullBagSlots(item = 'cobblestone', count = 64) {
  return Array.from({ length: 36 }, (_, i) => ({ slot: 9 + i, name: item, count }));
}

test('submit-time validation rejects dangling refs, invalid jumps, and unbounded cycles while keeping legacy linear plans valid', async (t) => {
  assert.ok(Buffer.byteLength(JSON.stringify(MCP_TOOLS)) <= 6144, 'MCP_TOOLS must stay within 6144 B budget');
  const { startPlan } = await makeConditionalDaemon(t, { bodyOpts: { inventory: { raw_iron: 4 } } });

  await assert.rejects(
    startPlan('bad-target', {
      steps: [
        { id: 'decide', branch: { when: { kind: 'free_slots', op: '>=', value: 1 }, on_true: 'gather', on_false: 'nonexistent_chest' } },
        { id: 'gather', code: 'return true;', expect: { item: 'raw_iron', min: 1 }, next: '$done' },
      ],
    }),
    (err) => err.code === E.BAD_ARGUMENT && /unknown target step "nonexistent_chest"/i.test(err.message),
  );
  await assert.rejects(
    startPlan('bad-branch-ref', {
      steps: [{ id: 'decide', branch: { when: { kind: 'block_state', pos: { $ref: 'ghost.anchor' }, block: 'chest' }, on_true: '$done' } }],
    }),
    (err) => err.code === E.BAD_ARGUMENT && /references "ghost"/i.test(err.message),
  );
  await assert.rejects(
    startPlan('bad-next', {
      steps: [{ id: 's1', code: 'return true;', expect: { item: 'raw_iron', min: 1 }, next: 'missing_step' }],
    }),
    (err) => err.code === E.BAD_ARGUMENT && /unknown target step "missing_step"/i.test(err.message),
  );
  await assert.rejects(
    startPlan('unbounded-cycle', {
      steps: [
        { id: 'decide', branch: { when: { kind: 'free_slots', op: '>=', value: 1 }, on_true: 'gather', on_false: '$done' } },
        { id: 'gather', code: 'return true;', expect: { item: 'raw_iron', min: 1 }, next: 'decide' },
      ],
    }),
    (err) => err.code === E.BAD_ARGUMENT && /cycle\/loop without an explicit loop bound/i.test(err.message),
  );
  await assert.rejects(
    startPlan('branch-with-expect', {
      steps: [{ id: 'decide', expect: { item: 'raw_iron', min: 1 }, branch: { when: { kind: 'free_slots', op: '>=', value: 1 }, on_true: '$done' } }],
    }),
    (err) => err.code === E.BAD_ARGUMENT && /cannot specify "expect"/i.test(err.message),
  );

  const order = [];
  const { startPlan: startLinear } = await makeConditionalDaemon(t, {
    bodyOpts: { inventory: { raw_iron: 2 } },
    runner: {
      start(code) {
        order.push(code);
        return { done: Promise.resolve({ state: 'ok', effects: FX.CONFIRMED, returned: { ok: true } }), stop() {} };
      },
    },
  });
  const lin = await startLinear('legacy-linear', {
    steps: [
      { id: 'first', code: 'step-1', expect: { item: 'raw_iron', min: 1 } },
      { id: 'second', code: 'step-2', expect: { item: 'raw_iron', min: 2 } },
    ],
  });
  assert.equal(lin.plan_state, 'completed');
  assert.deepEqual(order, ['step-1', 'step-2']);
});

test('conditional plan executes only gather when bag has free slots and only deposit when bag is full, without waking model', async (t) => {
  const chestPos = pos(2, 64, 0);
  const steps = () => [
    { id: 'route_bag', branch: { when: { kind: 'free_slots', op: '>=', value: 1 }, on_true: 'gather_iron', on_false: 'deposit_chest' } },
    { id: 'gather_iron', code: 'gather-action', expect: { item: 'raw_iron', min: 1 }, next: '$done' },
    { id: 'deposit_chest', code: 'deposit-action', expect: { block: 'chest', pos: chestPos }, next: '$done' },
  ];

  {
    const executed = [];
    const { body, core, startPlan, planStatus } = await makeConditionalDaemon(t, {
      bodyOpts: { inventory: { raw_iron: 8 } },
      runner: {
        start(code) {
          executed.push(code);
          if (code === 'gather-action') body.inventory.raw_iron = 16;
          return { done: Promise.resolve({ state: 'ok', effects: FX.CONFIRMED, returned: { confirmed: 8 } }), stop() {} };
        },
      },
    });
    body.setBlock(chestPos, 'chest');
    const afterSeq = core.events.seq;
    const res = await startPlan('scene-free', { objective: { item: 'raw_iron', target: 64, basis: 'collected' }, steps: steps() });
    assert.equal(res.plan_state, 'needs_attention');
    assert.equal(res.blocker?.reason, 'objective_unmet');
    assert.deepEqual(executed, ['gather-action']);
    const st = await planStatus(res.plan_id);
    assert.equal(st.branch_decision?.outcome, 'matched');
    assert.equal(st.branch_decision?.next_step, 'gather_iron');
    assert.equal(st.remaining_need?.confirmed, 8);
    assert.equal(st.remaining_need?.remaining, 56);
    const ev = await core.call('get_events', { after: afterSeq, wait_s: 0, wait_mode: 'attention' });
    assert.deepEqual(ev.events.map((e) => e.type), ['needs_attention', 'decision_needed']);
  }

  {
    const executed = [];
    const { body, core, startPlan, planStatus } = await makeConditionalDaemon(t, {
      bodyOpts: { inventorySlots: makeFullBagSlots('raw_iron', 64) },
      runner: {
        start(code) {
          executed.push(code);
          return { done: Promise.resolve({ state: 'ok', effects: FX.CONFIRMED, returned: { deposited: 40 } }), stop() {} };
        },
      },
    });
    body.setBlock(chestPos, 'chest');
    const afterSeq = core.events.seq;
    const res = await startPlan('scene-full', { objective: { item: 'raw_iron', target: 64, basis: 'collected' }, steps: steps() });
    assert.equal(res.plan_state, 'needs_attention');
    assert.equal(res.blocker?.reason, 'objective_unmet');
    assert.deepEqual(executed, ['deposit-action']);
    const st = await planStatus(res.plan_id);
    assert.equal(st.branch_decision?.outcome, 'not_matched');
    assert.equal(st.branch_decision?.next_step, 'deposit_chest');
    const ev = await core.call('get_events', { after: afterSeq, wait_s: 0, wait_mode: 'attention' });
    assert.deepEqual(ev.events.map((e) => e.type), ['needs_attention', 'decision_needed']);
  }
});

test('three-way unknown pauses cleanly (stale bag, unseen block, missing branch) without coercing unknown to zero, plus bounded loop and expect/branch separation', async (t) => {
  // 1. Stale inventory -> unknown (never coerced to 0 free slots); resumes cleanly once fresh
  {
    const executed = [];
    const { body, startPlan, resumePlan, planStatus } = await makeConditionalDaemon(t, {
      bodyOpts: { inventory: { raw_iron: 4 } },
      runner: {
        start(code) {
          executed.push(code);
          if (code === 'gather-run') body.inventory.raw_iron = 8;
          return { done: Promise.resolve({ state: 'ok', effects: FX.CONFIRMED, returned: { confirmed: 4 } }), stop() {} };
        },
      },
    });
    const origSnap = body.slotSnapshot.bind(body);
    let stale = true;
    body.slotSnapshot = () => ({ ...origSnap(), stale });
    const paused = await startPlan('stale-bag', {
      objective: { item: 'raw_iron', target: 32, basis: 'collected' },
      steps: [
        { id: 'check_bag', branch: { when: { kind: 'free_slots', op: '>=', value: 1 }, on_true: 'gather', on_false: 'deposit' } },
        { id: 'gather', code: 'gather-run', expect: { item: 'raw_iron', min: 1 }, next: '$done' },
        { id: 'deposit', code: 'deposit-run', expect: { item: 'raw_iron', min: 1 }, next: '$done' },
      ],
    });
    assert.equal(paused.plan_state, 'needs_attention');
    assert.equal(paused.blocker?.reason, 'inventory_stale');
    assert.equal(paused.blocker?.branch_decision?.outcome, 'unknown');
    assert.equal(paused.blocker?.remaining_need?.remaining, 32);
    assert.deepEqual(executed, []);

    stale = false;
    const resumed = await resumePlan('stale-bag-resume', paused.plan_id, paused.plan_rev);
    assert.equal(resumed.plan_state, 'needs_attention');
    assert.equal(resumed.blocker?.reason, 'objective_unmet');
    assert.deepEqual(executed, ['gather-run']);
    assert.equal((await planStatus(paused.plan_id)).remaining_need?.remaining, 28);
  }

  // 2. Out-of-range/unseen block -> unknown; missing branch -> pause with missing_branch
  {
    const executed = [];
    const { startPlan } = await makeConditionalDaemon(t, {
      bodyOpts: { inventory: { raw_iron: 4 } },
      runner: { start(code) { executed.push(code); return { done: Promise.resolve({ state: 'ok', effects: FX.CONFIRMED }), stop() {} }; } },
    });
    const farPaused = await startPlan('far-block', {
      steps: [
        { id: 'check_chest', branch: { when: { kind: 'block_state', pos: pos(120, 64, 0), block: 'chest' }, on_true: 'use_chest', on_false: 'fb' } },
        { id: 'use_chest', code: 'use', expect: { item: 'raw_iron', min: 1 }, next: '$done' },
        { id: 'fb', code: 'fb', expect: { item: 'raw_iron', min: 1 }, next: '$done' },
      ],
    });
    assert.equal(farPaused.plan_state, 'needs_attention');
    assert.equal(farPaused.blocker?.reason, 'target_not_visible');
    assert.equal(farPaused.blocker?.branch_decision?.outcome, 'unknown');
    assert.deepEqual(executed, []);

    const missingBranch = await startPlan('missing-branch', {
      objective: { item: 'raw_iron', target: 64, basis: 'collected' },
      steps: [
        { id: 'only_if_full', branch: { when: { kind: 'free_slots', op: '==', value: 0 }, on_true: 'deposit' } },
        { id: 'deposit', code: 'dep', expect: { item: 'raw_iron', min: 1 }, next: '$done' },
      ],
    });
    assert.equal(missingBranch.plan_state, 'needs_attention');
    assert.equal(missingBranch.blocker?.reason, 'missing_branch');
    assert.equal(missingBranch.blocker?.requires_revision, true);
    assert.equal(missingBranch.blocker?.remaining_need?.remaining, 64);
    assert.deepEqual(executed, []);
  }

  // 3. Bounded loop stops cleanly at max_iterations with exact action count and remaining need
  {
    let gathers = 0;
    const { body, startPlan, planStatus } = await makeConditionalDaemon(t, {
      bodyOpts: { inventory: { raw_iron: 4 } },
      runner: {
        start() {
          gathers++;
          body.inventory.raw_iron = (body.inventory.raw_iron ?? 0) + 8;
          return { done: Promise.resolve({ state: 'ok', effects: FX.CONFIRMED, returned: { confirmed: 8 } }), stop() {} };
        },
      },
    });
    const capped = await startPlan('bounded-loop', {
      limits: { max_iterations: 2 },
      objective: { item: 'raw_iron', target: 64, basis: 'collected' },
      steps: [
        { id: 'check_goal', branch: { when: { kind: 'confirmed_progress', op: '>=', value: 64 }, on_true: '$done', on_false: 'gather' } },
        { id: 'gather', code: 'mine', expect: { item: 'raw_iron', min: 1 }, next: 'check_goal' },
      ],
    });
    assert.equal(gathers, 2);
    assert.equal(capped.plan_state, 'needs_attention');
    assert.equal(capped.blocker?.reason, 'loop_limit_reached');
    assert.equal(capped.blocker?.remaining_need?.confirmed, 16);
    assert.equal(capped.blocker?.remaining_need?.remaining, 48);
    assert.equal((await planStatus(capped.plan_id)).step_executions?.gather, 2);
  }

  // 4. expect failure blocks step before branch evaluation (expect & branch remain separate)
  {
    const executed = [];
    const { startPlan } = await makeConditionalDaemon(t, {
      bodyOpts: { inventory: { raw_iron: 2 } },
      runner: { start(code) { executed.push(code); return { done: Promise.resolve({ state: 'ok', effects: FX.CONFIRMED }), stop() {} }; } },
    });
    const failedExpect = await startPlan('expect-vs-branch', {
      steps: [
        {
          id: 'mine_step', code: 'mine', expect: { item: 'raw_iron', min: 10 },
          branch: { when: { kind: 'free_slots', op: '>=', value: 1 }, on_true: 'after_branch', on_false: '$done' },
        },
        { id: 'after_branch', code: 'should-not-run', expect: { item: 'raw_iron', min: 1 }, next: '$done' },
      ],
    });
    assert.equal(failedExpect.plan_state, 'needs_attention');
    assert.equal(failedExpect.blocker?.reason, 'objective_unverified');
    assert.deepEqual(executed, ['mine']);
  }
});

test('unconfirmed write fence blocks branching and replay, plan revision invalidates old branches, owner stop halts dispatch, and MCP bridge works', async (t) => {
  // 1. Unconfirmed write (FX.UNKNOWN) -> never switches branches, never replays on verbatim resume
  {
    const cell = pos(1, 64, 0);
    let writes = 0;
    const { body, startPlan, resumePlan } = await makeConditionalDaemon(t, { bodyOpts: { inventory: { raw_iron: 4 } } });
    body.execute = () => {
      writes++;
      return { status: 'unconfirmed', dispatch: 'sent', effects: FX.UNKNOWN, unconfirmed: [cell], remaining: 1 };
    };
    const fenced = await startPlan('fence-branch', {
      objective: { item: 'raw_iron', target: 32, basis: 'collected' },
      steps: [
        {
          id: 'write_step', code: 'await mc.use({via:"held"});', expect: { block: 'stone', pos: cell },
          branch: { when: { kind: 'free_slots', op: '>=', value: 1 }, on_true: 'branch_next', on_false: '$done' },
        },
        { id: 'branch_next', code: 'await mc.use({via:"held"});', expect: { block: 'stone', pos: cell }, next: '$done' },
      ],
    });
    assert.equal(writes, 1);
    assert.equal(fenced.effects, FX.UNKNOWN);
    assert.equal(fenced.plan_state, 'needs_attention');
    assert.equal(fenced.blocker?.requires_revision, true);
    await assert.rejects(resumePlan('fence-no-replay', fenced.plan_id, fenced.plan_rev), { code: E.BAD_ARGUMENT });
    assert.equal(writes, 1);
  }

  // 2. Plan revision mid-step invalidates old branch targets so old branches never dispatch
  {
    const executed = [];
    const gate = Promise.withResolvers();
    const entered = Promise.withResolvers();
    const { core, startPlan, revisePlan } = await makeConditionalDaemon(t, {
      syncWaitMs: 5,
      bodyOpts: { inventory: { raw_iron: 4 } },
      runner: {
        start(code) {
          executed.push(code);
          if (code === 'step-a') {
            entered.resolve();
            return { done: gate.promise.then(() => ({ state: 'ok', effects: FX.CONFIRMED })), stop() {} };
          }
          return { done: Promise.resolve({ state: 'ok', effects: FX.CONFIRMED }), stop() {} };
        },
      },
    });
    const started = await startPlan('revise-mid', {
      steps: [
        {
          id: 'step_a', code: 'step-a', expect: { item: 'raw_iron', min: 1 },
          branch: { when: { kind: 'free_slots', op: '>=', value: 1 }, on_true: 'old_gather', on_false: 'old_deposit' },
        },
        { id: 'old_gather', code: 'old-gather', expect: { item: 'raw_iron', min: 1 }, next: '$done' },
        { id: 'old_deposit', code: 'old-deposit', expect: { item: 'raw_iron', min: 1 }, next: '$done' },
      ],
    });
    await entered.promise;
    const rev = await revisePlan('revise-mid-2', started.plan_id, started.plan_rev, [
      { id: 'new_step', code: 'new-step', expect: { item: 'raw_iron', min: 1 }, next: '$done' },
    ]);
    assert.equal(rev.plan_rev, 2);
    gate.resolve();
    const done = await core.jobs.get(started.job_id).done;
    assert.equal(done.plan_state, 'completed');
    assert.deepEqual(executed, ['step-a', 'new-step']);
  }

  // 3. Owner stop ("停") immediately halts active step and never dispatches subsequent branch
  {
    const executed = [];
    const entered = Promise.withResolvers();
    const { body, core, startPlan } = await makeConditionalDaemon(t, {
      syncWaitMs: 5,
      bodyOpts: { inventory: { raw_iron: 4 } },
      runner: {
        start(code) {
          executed.push(code);
          const d = Promise.withResolvers();
          if (code === 'first-work') entered.resolve();
          return { done: d.promise, stop() { d.resolve({ state: 'stopped', effects: FX.CONFIRMED }); } };
        },
      },
    });
    const running = await startPlan('owner-halt-branch', {
      steps: [
        {
          id: 'first_work', code: 'first-work', expect: { item: 'raw_iron', min: 1 },
          branch: { when: { kind: 'free_slots', op: '>=', value: 1 }, on_true: 'next_work', on_false: '$done' },
        },
        { id: 'next_work', code: 'next-work', expect: { item: 'raw_iron', min: 1 }, next: '$done' },
      ],
    });
    await entered.promise;
    body.playerChat('Alex', '停');
    await core.jobs.get(running.job_id).done;
    assert.equal(core.stopLatch.halted, true);
    assert.deepEqual(executed, ['first-work']);
  }

  // 4. Real MCP Bridge JSON-RPC submission & status query
  {
    const body = new FakeBodyAdapter({ inventory: { raw_iron: 6 } });
    const core = new DaemonCore({ body, tracePath: null, metricsPath: null, memoryDir: null, ambientChat: false });
    const secret = 'cond-bridge-secret';
    const server = await new PrivateHttpServer({ core, secret, port: 0 }).listen();
    const bridge = new StdioMcpBridge({ client: new DaemonClient({ port: server.port, secret }) });
    t.after(async () => { await bridge.close(); await server.close(); await core.close(); });
    let id = 0;
    const rpc = (method, params) => bridge.handle({ jsonrpc: '2.0', id: ++id, method, params });
    await rpc('initialize', { protocolVersion: '2025-03-26' });
    await bridge.handle({ jsonrpc: '2.0', method: 'notifications/initialized' });
    const call = async (name, args) => {
      const { result } = await rpc('tools/call', { name, arguments: args });
      assert.equal(result.isError, undefined, JSON.stringify(result));
      return JSON.parse(result.content[0].text);
    };
    await call('connect', { profile: 'local' });
    const started = await call('run_script', {
      request_id: 'mcp-cond-1',
      pipeline: {
        op: 'start',
        silent: true,
        objective: { item: 'raw_iron', target: 16, basis: 'carried' },
        steps: [
          { id: 'pick', branch: { when: { kind: 'item_count', item: 'raw_iron', op: '>=', value: 6 }, on_true: 'done_step', on_false: '$pause' } },
          { id: 'done_step', code: 'return true;', expect: { item: 'raw_iron', min: 6 }, next: '$done' },
        ],
      },
    });
    assert.equal(started.plan_state, 'needs_attention');
    assert.equal(started.blocker?.reason, 'objective_unmet');
    const st = await call('status', { plan_id: started.plan_id });
    assert.equal(st.branch_decision?.outcome, 'matched');
    assert.equal(st.remaining_need?.confirmed, 6);
    assert.equal(st.remaining_need?.remaining, 10);
  }
});
