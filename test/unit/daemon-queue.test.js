import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { DaemonCore, EventLog, PrivateHttpServer, RuntimeStateTracker } from '../../dist/daemon/index.js';
import { DaemonClient, StdioMcpBridge } from '../../dist/bridge/index.js';
import { FakeBodyAdapter } from '../../dist-test/fake-body-adapter.js';
import { AUTONOMY_TIERS } from '../../dist/body/autonomy-stack.js';
import { CommandPolicy, OwnerRegistry } from '../../dist/policy/index.js';
import {
  ContractError,
  EFFECT_CERTAINTY as FX,
  ERROR_CODES as E,
  LIMITS,
  MCP_TOOLS,
  MCP_TOOL_NAMES,
} from '../../dist/contracts/index.js';

const pos = (x, y = 64, z = 0) => ({ x, y, z });
const ref = (id, key = 'anchor') => ({ $ref: `${id}.${key}` });
const ok = (returned = null) => ({ state: 'ok', effects: FX.CONFIRMED, returned });
const readStep = (id, expect = { item: 'wheat_seeds', min: 1 }) => ({ id, code: 'return true;', expect });
const nextTick = () => new Promise((r) => setImmediate(r));

function withTempDir(t, prefix = 'gemini-ovo-queue-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeControlledRunner() {
  const launched = [];
  const runner = {
    start(code, dispatch) {
      const d = Promise.withResolvers();
      const rec = { code, dispatch, deferred: d, stopped: false, softYielded: false };
      launched.push(rec);
      return {
        done: d.promise,
        stop() {
          rec.stopped = true;
          d.resolve({ state: 'stopped', effects: FX.CONFIRMED });
        },
        softYield() {
          rec.softYielded = true;
          d.resolve({ state: 'stopped', effects: FX.CONFIRMED, reason: 'owner_query_yield' });
        },
      };
    },
  };
  return { runner, launched };
}

async function makeQueueDaemon(t, { bodyOpts = {}, ...opts } = {}) {
  const body = new FakeBodyAdapter({ position: pos(0.5, 64, 0.5), inventory: { wheat_seeds: 2 }, ...bodyOpts });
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
  const start = (request_id, steps, callOpts) =>
    core.call('run_script', { request_id, pipeline: { op: 'start', steps, silent: true } }, callOpts);
  const append = (request_id, plan_id, expected_rev, steps) =>
    core.call('run_script', { request_id, pipeline: { op: 'append', plan_id, expected_rev, steps } });
  const revise = (request_id, plan_id, expected_rev, tail) =>
    core.call('run_script', { request_id, pipeline: { op: 'revise', plan_id, expected_rev, tail } });
  const resume = (request_id, plan_id, expected_rev) =>
    core.call('run_script', { request_id, pipeline: { op: 'resume', plan_id, expected_rev } });
  const planStatus = (plan_id) => core.call('status', { plan_id });
  return { body, core, start, append, revise, resume, planStatus };
}

test('FIFO queue depth=6, BODY_BUSY on 7th, idempotent retry, targeted stop drain (V7.1 #10b), and sync launch throw recovery (V7.1 #10a)', async (t) => {
  const { runner, launched } = makeControlledRunner();
  const { core } = await makeQueueDaemon(t, { runner, syncWaitMs: 5 });

  const first = await core.call('run_script', { code: 'job-0', request_id: 'q-0', intent: '任务0', reason: '先做0' });
  assert.equal(first.state, 'running');
  assert.equal(core.status().turn.intent, '任务0');

  const queued = [];
  for (let i = 1; i <= LIMITS.RUN_SCRIPT_MAX_QUEUE_DEPTH; i++) {
    const q = await core.call('run_script', { code: `job-${i}`, request_id: `q-${i}`, intent: `任务${i}` });
    assert.equal(q.state, 'queued');
    assert.equal(q.queue_pos, i);
    assert.equal(q.queue_len, i);
    queued.push(q);
  }
  assert.equal(core.status().turn.intent, '任务0');
  assert.equal(core.status().queue_len, 6);
  await assert.rejects(core.call('run_script', { code: 'job-7', request_id: 'q-7' }), { code: E.BODY_BUSY });

  // Idempotent retry on queued job & status(job_id) both report queued position.
  const retry2 = await core.call('run_script', { code: 'job-2', request_id: 'q-2', intent: '任务2' });
  assert.equal(retry2.job_id, queued[1].job_id);
  assert.equal(retry2.queue_pos, 2);
  assert.equal((await core.call('status', { job_id: queued[1].job_id })).state, 'queued');

  // Targeted stop removes queued jobs cleanly without affecting active job.
  assert.equal((await core.call('stop', { job_id: queued[1].job_id })).state, 'stopped');
  assert.equal(core.active.id, first.job_id);
  for (const item of queued.slice(2)) await core.call('stop', { job_id: item.job_id });
  assert.equal(core.status().queue_len, 1);

  // Finishing job-0 auto-drains job-1, updates turn.intent, and emits job_finished without redundant decision_needed on clean ok.
  launched[0].deferred.resolve({ state: 'ok', effects: FX.CONFIRMED, returned: { n: 0 } });
  await core.jobs.get(first.job_id).done;
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(launched.length, 2);
  assert.equal(core.active.id, queued[0].job_id);
  assert.equal(core.status().turn.intent, '任务1');

  const cursor = core.events.seq;
  launched[1].deferred.resolve({ state: 'ok', effects: FX.CONFIRMED, returned: { n: 1 } });
  await core.jobs.get(queued[0].job_id).done;
  const page = await core.call('get_events', { after: cursor, wait_s: 0, wait_mode: 'attention' });
  assert.ok(page.events.some((e) => e.type === 'job_finished' && e.job_id === queued[0].job_id));
  assert.equal(page.events.some((e) => e.type === 'decision_needed'), false);
  assert.equal(core.status().turn.phase, 'idle');

  // V7.1 #10b: targeted stop({ job_id }) on active job marks explicitStop so queued follow-up drains.
  const jA = await core.call('run_script', { code: 'a', request_id: 'tstop-a' });
  const jB = await core.call('run_script', { code: 'b', request_id: 'tstop-b' });
  assert.equal((await core.call('stop', { job_id: jA.job_id })).state, 'stopping');
  assert.equal(core.jobs.get(jA.job_id).explicitStop, true);
  await core.jobs.get(jA.job_id).done;
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(core.status().queue_paused, false);
  assert.equal(core.active?.id, jB.job_id);
  launched.at(-1).deferred.resolve({ state: 'ok', effects: FX.CONFIRMED });
  await core.jobs.get(jB.job_id).done;

  // V7.1 #10a: synchronous throw inside _launchQueuedEntry settles queued job as error without locking active/lease.
  const jC = await core.call('run_script', { code: 'c', request_id: 'syncthrow-c' });
  const jD = await core.call('run_script', { code: 'd', request_id: 'syncthrow-d' });
  const origAcquire = core.arbiter.acquire.bind(core.arbiter);
  let failOnce = true;
  core.arbiter.acquire = (...args) => {
    if (failOnce && args[0] === jD.job_id) { failOnce = false; throw new Error('simulated acquire throw'); }
    return origAcquire(...args);
  };
  launched.at(-1).deferred.resolve({ state: 'ok', effects: FX.CONFIRMED });
  await core.jobs.get(jC.job_id).done;
  const rD = await core.jobs.get(jD.job_id).done;
  assert.equal(rD.state, 'error');
  assert.equal(core.active, null);
  assert.equal(core.arbiter.lease, null);
  const jE = await core.call('run_script', { code: 'e', request_id: 'syncthrow-e' });
  assert.equal(jE.state, 'running');
  launched.at(-1).deferred.resolve({ state: 'ok', effects: FX.CONFIRMED });
  await core.jobs.get(jE.job_id).done;
});

test('queue_paused on unknown effects and owner directive, diagnostic run while paused, and queue resume/clear (V7.1 #8)', async (t) => {
  const { runner, launched } = makeControlledRunner();
  const { body, core } = await makeQueueDaemon(t, { runner, syncWaitMs: 5 });

  const p0 = await core.call('run_script', { code: 'risky', request_id: 'p-0' });
  const p1 = await core.call('run_script', { code: 'q-1', request_id: 'p-1' });
  const p2 = await core.call('run_script', { code: 'q-2', request_id: 'p-2' });
  const cur = core.events.seq;
  launched[0].deferred.resolve({ state: 'ok', effects: FX.UNKNOWN, returned: { ok: false } });
  await core.jobs.get(p0.job_id).done;
  await new Promise((r) => setTimeout(r, 15));

  assert.equal(core.status().queue_paused, true);
  assert.equal(core.status().queue_len, 2);
  assert.equal(launched.length, 1);
  const ev = await core.call('get_events', { after: cur, wait_s: 0, wait_mode: 'attention' });
  assert.ok(ev.events.some((e) => e.type === 'queue_paused'));
  assert.ok(ev.events.some((e) => e.type === 'decision_needed'));

  // Explicit resume launches p1; explicit clear drops p2 while p1 stays running.
  const resumed = await core.call('run_script', { request_id: 'p-resume', queue: 'resume' });
  assert.equal(resumed.queue, 'resumed');
  assert.equal(resumed.queue_paused, false);
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(launched[1].code, 'q-1');
  const cleared = await core.call('run_script', { request_id: 'p-clear', queue: 'clear' });
  assert.equal(cleared.queue, 'cleared');
  assert.equal(cleared.cleared_count, 1);
  assert.equal(core.status().queue_len, 0);
  launched[1].deferred.resolve({ state: 'ok', effects: FX.CONFIRMED });
  await core.jobs.get(p1.job_id).done;

  // Submitting a new run_script while active === null and queuePaused === true clears stale paused queue (anti-sticky fix).
  const s0 = await core.call('run_script', { code: 'sticky-0', request_id: 'sp-0' });
  const s1 = await core.call('run_script', { code: 'sticky-1', request_id: 'sp-1' });
  launched.at(-1).deferred.resolve({ state: 'ok', effects: FX.UNKNOWN });
  await core.jobs.get(s0.job_id).done;
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(core.status().queue_paused, true);
  assert.equal(core.status().queue_len, 1);

  const freshRun = await core.call('run_script', { code: 'fresh-after-pause', request_id: 'sp-fresh' });
  assert.equal(core.status().queue_paused, false);
  assert.equal(core.status().queue_len, 0);
  assert.equal((await core.jobs.get(s1.job_id).done).reason, 'superseded_by_new_script');
  const seqBeforeFreshDone = core.events.seq;
  launched.at(-1).deferred.resolve({ state: 'ok', effects: FX.CONFIRMED });
  await core.jobs.get(freshRun.job_id).done;
  const freshFin = core.events.read(seqBeforeFreshDone).events.find((e) => e.type === 'job_finished' && e.job_id === freshRun.job_id);
  assert.equal(freshFin?.queue_paused, false);

  // V7.1 #8: owner directive pauses queue + soft-yields active job; resume with processed_after unblocks.
  const d0 = await core.call('run_script', { code: 'dir-0', request_id: 'd-0' });
  const d1 = await core.call('run_script', { code: 'dir-1', request_id: 'd-1' });
  body.playerChat('Alex', '先去挖铁');
  const dirSeq = core.events.seq;
  await core.jobs.get(d0.job_id).done;
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(core.status().queue_paused, true);

  const dRes = await core.call('run_script', { request_id: 'd-resume', queue: 'resume', processed_after: dirSeq });
  assert.equal(dRes.queue_paused, false);
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(core._hasPendingOwnerDirective(), false);
  assert.equal(core.active?.id, d1.job_id);
  launched.at(-1).deferred.resolve({ state: 'ok', effects: FX.CONFIRMED });
  await core.jobs.get(d1.job_id).done;
});

test('25s sync/async receipt boundary, request_id deduplication, pre-start retry, and owner-query deferral/acknowledgment', async (t) => {
  // 1. 25s boundary (inside vs outside), concurrent duplicate dedup, REQUEST_CONFLICT, and immutable single job_finished.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const edge of ['inside', 'outside']) {
    const task = Promise.withResolvers();
    const { core } = await makeQueueDaemon(t, { runner: { start: () => ({ done: task.promise, stop() {} }) } });
    const input = { code: 'return 1', request_id: 'batch-' + edge };
    const call = core.call('run_script', input);
    const retry = core.call('run_script', input);
    await assert.rejects(core.call('run_script', { ...input, code: 'return 2' }), { code: E.REQUEST_CONFLICT });
    t.mock.timers.tick(edge === 'inside' ? LIMITS.RUN_SCRIPT_SYNC_WAIT_MS - 1 : LIMITS.RUN_SCRIPT_SYNC_WAIT_MS);
    if (edge === 'outside') assert.equal((await call).state, 'running');
    task.resolve({ state: 'ok', effects: FX.CONFIRMED, returned: 1 });
    const receipt = await core.active.done;
    const first = await call;
    assert.equal((await retry).job_id, receipt.job_id);
    if (edge === 'inside') assert.equal(first.final_event_seq, receipt.final_event_seq);
    assert.equal(core.events.read().events.filter((e) => e.type === 'job_finished').length, 1);
    assert.deepEqual(await core.call('status', { job_id: receipt.job_id }), receipt);
    assert.equal((await core.call('run_script', { ...input, full_state: true, state_rev: 1 })).final_event_seq, receipt.final_event_seq);
  }
  t.mock.timers.reset();

  // 2. Owner query backlog defers start; in-window directive triggers softYield (not hard stop); factual query does not defer.
  let chatClock = 10_000;
  const { runner, launched } = makeControlledRunner();
  const { body, core } = await makeQueueDaemon(t, { runner, syncWaitMs: 5000, commandPolicy: new CommandPolicy({ clock: () => chatClock }) });
  body.playerChat('Alex', '挖到哪了？');
  const factual = core.events.read().events.find((e) => e.type === 'query');
  assert.equal(factual.local_answered, false);
  const noDefer = core.call('run_script', { code: 'dig', request_id: 'fact-ok' });
  await nextTick();
  assert.equal(launched.length, 1);
  launched[0].deferred.resolve({ state: 'ok', effects: FX.CONFIRMED });
  assert.equal((await noDefer).owner_query_pending, undefined);

  body.playerChat('Alex', '去帮我挖点铁矿');
  const qSeq = core.events.seq;
  const deferred = await core.call('run_script', { code: 'dig', request_id: 'def-1' });
  assert.equal(deferred.state, 'deferred');
  assert.equal(deferred.reason, 'owner_query_pending');
  assert.equal(deferred.owner_query_pending, qSeq);
  assert.equal(core.active ?? null, null);
  const started = core.call('run_script', { code: 'dig', request_id: 'def-1', processed_after: qSeq });
  await nextTick();
  body.playerChat('Alex', '先去挖点煤矿');
  const q2 = core.events.seq;
  const inWin = await started;
  assert.equal(inWin.state, 'running');
  assert.equal(inWin.owner_query_pending, q2);
  assert.equal(launched[1].softYielded, true);
  assert.equal(core.stopLatch.halted, false);
  const term = await core.call('run_script', { code: 'dig', request_id: 'def-1', processed_after: q2 });
  assert.equal(term.state, 'stopped');

  // 3. Per-attachment cursor acknowledgment, sync wait abort, and once() pre-start error cleanup.
  const clientAbort = new AbortController();
  const slowCall = core.call('run_script', { code: 'slow', request_id: 'abort-wait' }, { signal: clientAbort.signal });
  await nextTick();
  const slowJob = core.active;
  clientAbort.abort();
  await assert.rejects(slowCall, { code: E.INTERRUPTED });
  assert.equal(slowJob.synced, true);
  launched.at(-1).deferred.resolve({ state: 'ok', effects: FX.CONFIRMED });
  await slowJob.done;

  const origChat = body.chat.bind(body);
  let failOnce = true;
  chatClock += LIMITS.SAY_MIN_INTERVAL_MS + 5;
  body.chat = (line) => (failOnce ? Promise.reject(new Error('chat drop')) : origChat(line));
  await assert.rejects(core.call('say', { text: 'retry me', request_id: 'say-r' }), /chat drop/);
  failOnce = false;
  chatClock += LIMITS.SAY_MIN_INTERVAL_MS + 5;
  assert.deepEqual(await core.call('say', { text: 'retry me', request_id: 'say-r' }), { sent: true });
  await assert.rejects(core.call('say', { text: 'different', request_id: 'say-r' }), { code: E.REQUEST_CONFLICT });
  await assert.rejects(core.call('say', { text: 'bad\nline', request_id: 'say-nl' }), { code: E.POLICY_DENIED });
});

test('pipeline: single-lease multi-step execution, live $ref handoff, admission validation, and stale ref/host expect', async (t) => {
  // 1. 4-step farm pipeline under one lease & one MCP call.
  const { body, core, start, planStatus } = await makeQueueDaemon(t);
  const crop = pos(1);
  body.setBlock(crop, 'wheat', { age: 7 });
  body.setBlock(pos(1, 63), 'farmland');
  const calls = t.mock.method(core, 'call');
  const leases = new Set();
  const rpc = body.execute.bind(body);
  body.execute = (id, args, ctx) => { leases.add(core.arbiter.lease); return rpc(id, args, ctx); };
  const farm = await start('farm', [
    { id: 'survey', playbook: 'survey', params: { targets: ['wheat'], props: { age: 7 }, radius: 6, avoidHazards: false, cluster: false } },
    { id: 'approach', playbook: 'travel', params: { near: ref('survey'), range: 3 } },
    { id: 'inspect', inputs: { crop: ref('survey') }, code: `const l=await mc.observe({what:'blocks',positions:[planInputs.crop],includeProps:true}); if(l.blocks[0].properties.age!==7) throw Error('bad');`, expect: { block: 'wheat', pos: ref('survey'), props: { age: 7 } } },
    { id: 'harvest', playbook: 'tend', params: { crop: 'wheat', radius: 6, limit: 1, replant: false }, expect: { block: 'air', pos: crop } },
  ]);
  assert.equal(farm.plan_state, 'completed', JSON.stringify(farm));
  assert.equal(calls.mock.callCount(), 1);
  assert.equal(leases.size, 1);
  const view = await planStatus(farm.plan_id);
  assert.deepEqual(Object.keys(view.confirmed_outputs), ['survey', 'approach', 'inspect', 'harvest']);
  assert.ok(view.remaining_budget.writes < 400 && view.remaining_budget.reads < 1600);

  // 2. Admission validation rejects invalid pipelines before acquiring lease.
  for (const badSteps of [
    [{ id: 'noExpect', code: 'return true;' }],
    [readStep('dup'), readStep('dup')],
    [{ ...readStep('fwd'), inputs: { x: ref('later') } }, readStep('later')],
    [{ ...readStep('mix'), playbook: 'survey' }],
  ]) {
    await assert.rejects(start('bad-admit', badSteps), { code: E.BAD_ARGUMENT });
  }
  await assert.rejects(core.call('run_script', { request_id: 'both', code: 'return 1;', pipeline: { op: 'start', steps: [readStep('a')] } }), { code: E.BAD_ARGUMENT });
  assert.equal(core.arbiter.lease, null);

  // 3. Stale inventory $ref blocks consumer before launch; worker-returned claims cannot satisfy host expect.
  const { body: b2, start: s2, revise: rv2, resume: rs2, planStatus: ps2 } = await makeQueueDaemon(t);
  const phys = b2.execute.bind(b2);
  b2.execute = (id, args, ctx) => {
    if (id !== 'mc.use') return phys(id, args, ctx);
    b2.inventory.wheat_seeds = 0;
    return { status: 'ok', effects: FX.CONFIRMED };
  };
  const stale = await s2('stale', [
    readStep('seeds'),
    { id: 'consume', code: "await mc.use({ via:'held' });", expect: { block: 'air', pos: pos(1) } },
    { id: 'useSeeds', code: "throw Error('must not run');", inputs: { seed: ref('seeds', 'item') }, expect: { block: 'air', pos: pos(1) } },
  ]);
  assert.equal(stale.plan_state, 'needs_attention');
  assert.equal(stale.blocker.reason, 'stale_reference');
  assert.equal(stale.blocker.requires_revision, true);
  await rv2('fix', stale.plan_id, 1, [{ ...readStep('useSeeds'), expect: { item: 'wheat_seeds', min: 1 }, code: "return { item:'wheat_seeds', count:99 };" }]);
  const res2 = await rs2('verify', stale.plan_id, 2);
  assert.equal(res2.plan_state, 'needs_attention');
  assert.equal(res2.blocker.reason, 'objective_unverified');
  assert.deepEqual(Object.keys((await ps2(stale.plan_id)).confirmed_outputs), ['seeds', 'consume']);

  // 4. Playbook returning ok + escalate does not count as verified objective.
  const started = [];
  const { start: s3, planStatus: ps3 } = await makeQueueDaemon(t, {
    runner: { start(src) { started.push(src.playbook ?? src); const done = Promise.resolve(ok({ status: 'escalate', reason: 'protected_region', remaining: 1 })); return { done, stop: () => done }; } },
  });
  const esc = await s3('esc', [{ id: 'survey', playbook: 'survey' }, readStep('next')]);
  assert.equal(esc.state, 'error');
  assert.equal(esc.plan_state, 'needs_attention');
  assert.equal(esc.blocker.reason, 'protected_region');
  assert.deepEqual(started, ['survey']);
  assert.deepEqual((await ps3(esc.plan_id)).remaining_tail.map((s) => s.id), ['next']);
});

test('pipeline: append/revise CAS optimistic locking on running & queued plans, normalized retries, and plan_id stop isolation', async (t) => {
  const { runner, launched } = makeControlledRunner();
  const { core, start, append, revise, planStatus } = await makeQueueDaemon(t, { runner, bodyOpts: { inventory: { stick: 4 } }, syncWaitMs: 5 });
  const step = (id) => ({ id, code: `step-${id}`, expect: { item: 'stick', min: 1 } });

  const p1 = await start('pl-1', [step('a')]);
  assert.equal(p1.state, 'running');
  const app1 = await append('pl-1-app', p1.plan_id, 1, [step('b')]);
  assert.equal(app1.plan_rev, 2);
  assert.equal(app1.total_steps, 2);
  await assert.rejects(append('pl-1-stale', p1.plan_id, 1, [step('c')]), { code: E.REQUEST_CONFLICT });
  await assert.rejects(revise('pl-1-running', p1.plan_id, 2, [step('a')]), { code: E.BAD_ARGUMENT });

  // Normalized idempotent revise replay precedes rev check; conflicting payload rejects.
  const tailTravel = [{ id: 'go', playbook: 'travel', params: { to: pos(1) } }];
  const rev1 = await revise('pl-1-rev', p1.plan_id, 2, tailTravel);
  assert.equal(rev1.plan_rev, 3);
  await revise('pl-1-rev2', p1.plan_id, 3, [step('b')]);
  const replay = await revise('pl-1-rev', p1.plan_id, 2, [{ params: { range: 2, to: { z: 0, y: 64, x: 1 }, route: 'wilderness' }, playbook: 'travel', id: 'go', version: 1, silent: false }]);
  assert.deepEqual(replay, rev1);
  await assert.rejects(revise('pl-1-rev', p1.plan_id, 2, [step('diff')]), { code: E.REQUEST_CONFLICT });

  // Enqueue p2 while p1 runs -> deadlineMono deferred until launch; append/revise work while queued.
  const p2 = await start('pl-2', [step('x')]);
  assert.equal(p2.state, 'queued');
  assert.equal(p2.plan_state, 'queued');
  const plan2 = core.plans.get(p2.plan_id);
  assert.equal(plan2.deadlineMono, null);
  assert.equal((await append('pl-2-app', p2.plan_id, 1, [step('y')])).plan_rev, 2);
  assert.equal((await revise('pl-2-rev', p2.plan_id, 2, [step('z')])).plan_rev, 3);

  // Enqueue p3 and cancel it by plan_id while queued without affecting p1 or p2.
  const p3 = await start('pl-3', [step('dropme')]);
  const stoppedP3 = await core.call('stop', { plan_id: p3.plan_id });
  assert.equal(stoppedP3.state, 'cancelled');
  assert.equal(core.active.id, p1.job_id);
  assert.equal(core.stopLatch.halted, false);

  launched[0].deferred.resolve({ state: 'ok', effects: FX.CONFIRMED });
  await new Promise((r) => setTimeout(r, 15));
  launched[1].deferred.resolve({ state: 'ok', effects: FX.CONFIRMED });
  const r1 = await core.jobs.get(p1.job_id).done;
  assert.equal(r1.plan_rev, 4);
  await new Promise((r) => setTimeout(r, 15));
  assert.ok(plan2.deadlineMono != null);
  assert.ok(launched[2].code.includes('step-z'));
  launched[2].deferred.resolve({ state: 'ok', effects: FX.CONFIRMED });
  const r2 = await core.jobs.get(p2.job_id).done;
  assert.equal(r2.plan_state, 'completed');

  // Targeted plan stop on parked plan vs active plan vs global stop.
  const { body: bS, core: cS, start: sS, resume: rsS, planStatus: psS } = await makeQueueDaemon(t);
  const parked = await sS('parked', [readStep('unmet', { item: 'diamond', min: 1 }), readStep('tail')]);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  t.after(() => release.resolve());
  bS.execute = async (_id, _args, ctx) => {
    entered.resolve();
    await Promise.race([release.promise, new Promise((r) => ctx.signal.addEventListener('abort', r, { once: true }))]);
    return { status: 'stopped', effects: FX.CONFIRMED, dispatch: 'notSent' };
  };
  const live = sS('live', [{ ...readStep('use'), code: "await mc.use({ via:'held' });" }, readStep('discard')]);
  await entered.promise;
  const activePlan = cS.active.plan;
  assert.equal((await cS.call('stop', { plan_id: parked.plan_id })).state, 'cancelled');
  assert.equal(cS.stopLatch.halted, false);
  await assert.rejects(rsS('closed', parked.plan_id, 1), { code: E.BAD_ARGUMENT });

  const gen = cS.stopLatch.stopGeneration;
  const stopLive = await cS.call('stop', { plan_id: activePlan.id });
  assert.equal(stopLive.state, 'stopping');
  assert.deepEqual(await cS.call('stop', { plan_id: activePlan.id }), stopLive);
  assert.equal(cS.stopLatch.stopGeneration, gen + 1);
  release.resolve();
  await live;
  assert.deepEqual((await psS(activePlan.id)).remaining_tail, []);
  assert.equal((await psS(activePlan.id)).state, 'cancelled');
  assert.equal(cS.stopLatch.halted, false);
});

test('a pipeline preserves the last write evidence through compact delivery and status', async (t) => {
  const internalKeys = ['progress', 'stderrRows', 'compactEligible', 'phases', 'overrideDetails'];
  const assertNoInternalFields = (receipt, label) => {
    for (const key of internalKeys) assert.equal(Object.hasOwn(receipt, key), false, `${label}: leaked ${key}`);
  };

  for (const desktopCompact of [true, false]) {
    const label = desktopCompact ? 'compact' : 'full';
    const { body, core, start, resume } = await makeQueueDaemon(t, { desktopCompact });
    const cell = pos(1);
    let writes = 0;
    body.execute = () => {
      writes++;
      return { status: 'unconfirmed', dispatch: 'sent', effects: FX.UNKNOWN, unconfirmed: [cell], remaining: 1 };
    };
    const result = await start(`pending-step-${label}`, [
      readStep('prep'),
      { id: 'work', code: 'await mc.use({via:"held"});', expect: { block: 'stone', pos: cell } },
    ]);
    assert.equal(result.effects, FX.UNKNOWN, label);
    assert.equal(result.plan_state, 'needs_attention', label);
    assert.equal(result.blocker?.requires_revision, true, label);
    const queried = await core.call('status', { job_id: result.job_id });
    for (const receipt of [result, queried]) {
      assert.equal(receipt.effects, FX.UNKNOWN, label);
      assert.deepEqual(receipt.body_progress?.unconfirmed, [cell], label);
      assert.equal(receipt.body_progress.remaining, 1, label);
      const blocker = receipt.body_progress.first_blocker ?? JSON.parse(receipt.stderr.trim().split('\n')[0]);
      assert.deepEqual([blocker.id, blocker.status], ['mc.use', 'unconfirmed'], label);
      assertNoInternalFields(receipt, label);
    }
    await assert.rejects(resume(`retry-pending-${label}`, result.plan_id, result.plan_rev), { code: E.BAD_ARGUMENT });
    assert.equal(writes, 1, label);
  }

  // Normal paths: confirmed write completes cleanly; confirmed notSent allows verbatim resume without revision.
  {
    const { body, core, start } = await makeQueueDaemon(t, { desktopCompact: true });
    const cell = pos(3);
    let writes = 0;
    body.execute = () => {
      writes++;
      body.setBlock(cell, 'stone');
      return { status: 'ok', dispatch: 'sent', effects: FX.CONFIRMED };
    };
    const done = await start('confirmed-step', [
      readStep('prep'),
      { id: 'work', code: 'await mc.use({via:"held"});', expect: { block: 'stone', pos: cell } },
    ]);
    assert.equal(done.state, 'ok');
    assert.equal(done.effects, FX.CONFIRMED);
    assert.equal(done.plan_state, 'completed');
    assert.equal(writes, 1);
    for (const receipt of [done, await core.call('status', { job_id: done.job_id })]) {
      assert.equal(receipt.effects, FX.CONFIRMED);
      assert.equal(receipt.body_progress, undefined);
      assertNoInternalFields(receipt, 'confirmed');
    }
  }
  {
    const { body, core, start, resume } = await makeQueueDaemon(t, { desktopCompact: true });
    const cell = pos(4);
    let writes = 0;
    body.execute = () => {
      if (++writes === 1) {
        return { status: 'blocked', dispatch: 'notSent', effects: FX.CONFIRMED, reason: 'out_of_reach' };
      }
      body.setBlock(cell, 'stone');
      return { status: 'ok', dispatch: 'sent', effects: FX.CONFIRMED };
    };
    const blocked = await start('notsent-step', [
      readStep('prep'),
      { id: 'work', code: 'await mc.use({via:"held"});', expect: { block: 'stone', pos: cell } },
    ]);
    assert.equal(blocked.effects, FX.CONFIRMED);
    assert.equal(blocked.plan_state, 'needs_attention');
    assert.equal(blocked.blocker?.requires_revision, false);
    for (const receipt of [blocked, await core.call('status', { job_id: blocked.job_id })]) {
      assert.equal(receipt.effects, FX.CONFIRMED);
      assert.equal(receipt.body_progress?.unconfirmed, undefined);
      assertNoInternalFields(receipt, 'notSent');
    }
    const resumed = await resume('notsent-resume', blocked.plan_id, blocked.plan_rev);
    assert.equal(resumed.plan_state, 'completed');
    assert.equal(resumed.effects, FX.CONFIRMED);
    assert.equal(writes, 2);
  }
});

test('stopping a script during the next read retains the earlier unresolved write', { timeout: 10000 }, async (t) => {
  const internalKeys = ['progress', 'stderrRows', 'compactEligible', 'phases', 'overrideDetails'];
  for (const desktopCompact of [false, true]) {
    const label = desktopCompact ? 'compact' : 'full';
    const { body, core } = await makeQueueDaemon(t, { desktopCompact });
    const read = Promise.withResolvers();
    const release = Promise.withResolvers();
    t.after(() => release.resolve({}));
    let writes = 0;
    body.execute = (id) => {
      if (id === 'mc.use') {
        writes++;
        return { status: 'unconfirmed', dispatch: 'sent', effects: FX.UNKNOWN, unconfirmed: [pos(2)], remaining: 1 };
      }
      read.resolve(id);
      return release.promise;
    };
    const pending = core.call('run_script', {
      request_id: `stop-pending-${label}`,
      code: 'await mc.use({via:"held"}); await mc.observe({what:"state"});',
    });
    assert.equal(await read.promise, 'mc.observe');
    const { id } = core.active;
    await core.call('stop', { job_id: id });
    release.resolve({});
    const completion = await pending;
    const queried = await core.call('status', { job_id: id });
    assert.equal(writes, 1, label);
    for (const receipt of [completion, queried]) {
      assert.equal(receipt.state, 'stopped', label);
      assert.equal(receipt.effects, FX.UNKNOWN, label);
      assert.deepEqual(receipt.body_progress?.unconfirmed, [pos(2)], label);
      assert.equal(receipt.body_progress.remaining, 1, label);
      const blocker = receipt.body_progress.first_blocker ?? JSON.parse(receipt.stderr.trim().split('\n')[0]);
      assert.deepEqual([blocker.id, blocker.status], ['mc.use', 'unconfirmed'], label);
      for (const key of internalKeys) assert.equal(Object.hasOwn(receipt, key), false, `${label}: leaked ${key}`);
    }
  }

  // Normal path: stopping during a read after a confirmed notSent write keeps effects confirmed and no unconfirmed cells.
  {
    const { body, core } = await makeQueueDaemon(t, { desktopCompact: true });
    const read = Promise.withResolvers();
    const release = Promise.withResolvers();
    t.after(() => release.resolve({}));
    let writes = 0;
    body.execute = (id) => {
      if (id === 'mc.use') {
        writes++;
        return { status: 'blocked', dispatch: 'notSent', effects: FX.CONFIRMED, reason: 'out_of_reach' };
      }
      read.resolve(id);
      return release.promise;
    };
    const pending = core.call('run_script', {
      request_id: 'stop-notsent',
      code: 'await mc.use({via:"held"}); await mc.observe({what:"state"});',
    });
    assert.equal(await read.promise, 'mc.observe');
    const { id } = core.active;
    await core.call('stop', { job_id: id });
    release.resolve({});
    const completion = await pending;
    const queried = await core.call('status', { job_id: id });
    assert.equal(writes, 1);
    for (const receipt of [completion, queried]) {
      assert.equal(receipt.state, 'stopped');
      assert.equal(receipt.effects, FX.CONFIRMED);
      assert.equal(receipt.body_progress?.unconfirmed, undefined);
      for (const key of internalKeys) assert.equal(Object.hasOwn(receipt, key), false, `stop-notsent: leaked ${key}`);
    }
  }
});

test('pipeline: write proof matrix, unknown fencing/recovery, reflex pause resilience, owner_hold, budgets, AST gate, and handoff', async (t) => {
  // 1. Write proof matrix: dry notSent retryable; compound/inDoubt/fenced/cursorUnknown require revision & fence queued writes.
  for (const [name, details, unknown] of [
    ['dry', { dispatch: 'notSent' }, false],
    ['compound', { dispatch: 'notSent', effects: 'confirmed', edits: { placed: 1 } }, false],
    ['inDoubt', { dispatch: 'inDoubt' }, true],
    ['fenced', { dispatch: 'notSent', effects: 'confirmed', fenced: true }, true],
    ['dirtyCursor', { dispatch: 'notSent', effects: 'confirmed', cursorUnknown: true }, true],
  ]) {
    const { body, core, start, resume } = await makeQueueDaemon(t);
    const p = pos(1);
    let writes = 0;
    body.execute = () => {
      if (++writes === 1) throw new ContractError(E.NO_PATH, 'blocked', { details });
      body.setBlock(p, 'stone');
      return { dispatch: 'sent', effects: FX.CONFIRMED };
    };
    const r = await start('wp-' + name, [{
      id: 'work', expect: { block: 'stone', pos: p },
      code: unknown ? 'return await Promise.allSettled([mc.use({via:"held"}),mc.use({via:"held"})]);' : 'await mc.use({via:"held"});',
    }]);
    assert.equal(writes, 1, name);
    assert.equal(r.plan_state, 'needs_attention', name);
    assert.equal(r.effects, unknown ? FX.UNKNOWN : FX.PARTIAL, name);
    assert.equal(r.blocker.requires_revision, name !== 'dry', name);
    if (name === 'dry') assert.equal((await resume('retry', r.plan_id, r.plan_rev)).plan_state, 'completed');
    else await assert.rejects(resume('no-retry', r.plan_id, r.plan_rev), { code: E.BAD_ARGUMENT });
  }

  // 2. Reflex pause: inline error preserved even when expect matches; owner-yielded inline needs live expect; owner-held unknown stock cannot resume.
  const { body: bErr, start: sErr } = await makeQueueDaemon(t);
  let wErr = 0;
  bErr.execute = () => {
    if (++wErr === 1) { bErr.setBlock(pos(1), 'stone'); return { dispatch: 'sent', effects: FX.CONFIRMED }; }
    return { dispatch: 'notSent', reason: 'paused_by_reflex', effects: FX.CONFIRMED };
  };
  const rErr = await sErr('err-pause', [{ id: 'w', expect: { block: 'stone', pos: pos(1) }, code: 'await mc.use({via:"held"}); await mc.use({via:"held"}); throw Error("boom");' }]);
  assert.equal(rErr.state, 'error');
  assert.equal(rErr.error.message, 'boom');

  // 3. Owner directive drains in-flight write -> owner_hold -> say alone cannot resume -> resume completes.
  let chatNow = Date.now();
  const { body: bOwn, core: cOwn, start: sOwn, resume: rsOwn, planStatus: psOwn } = await makeQueueDaemon(t, {
    commandPolicy: new CommandPolicy({ clock: () => chatNow }),
  });
  const ent = Promise.withResolvers();
  const set = Promise.withResolvers();
  t.after(() => set.resolve());
  const origRpc = bOwn.execute.bind(bOwn);
  bOwn.execute = async (id, args, ctx) => {
    if (id !== 'mc.use') return origRpc(id, args, ctx);
    ent.resolve(ctx);
    await set.promise;
    bOwn.setBlock(pos(1), 'wheat');
    return { status: 'ok', effects: FX.CONFIRMED };
  };
  const ownRun = sOwn('own-1', [{ id: 'first', code: "await mc.use({via:'held'}); await mc.use({via:'held'});", expect: { block: 'wheat', pos: pos(1) } }, readStep('tail')]);
  const ownCtx = await ent.promise;
  const { id: attemptId, plan: ownPlan, done: ownDone } = cOwn.active;
  bOwn.playerChat('Alex', '血量多少？');
  assert.equal(ownCtx.softYieldSignal.aborted, false);
  bOwn.playerChat('Alex', '先别弄这批，去整理箱子');
  const qSeq = cOwn.events.seq;
  assert.equal(ownCtx.softYieldSignal.aborted, true);
  assert.equal((await ownRun).state, 'running');
  chatNow += LIMITS.SAY_MIN_INTERVAL_MS;
  await cOwn.call('say', { text: '知道了。', reply_to: qSeq, request_id: 'ack-own' });
  set.resolve();
  const held = await ownDone;
  assert.equal(held.plan_state, 'owner_hold');
  assert.equal((await psOwn(ownPlan.id)).job_id, attemptId);
  const cont = await rsOwn('own-cont', ownPlan.id, 1);
  assert.equal(cont.plan_state, 'completed');
  assert.notEqual(cont.job_id, attemptId);

  // 4. Shared write/read budget, wall-clock expiry including paused time, AST gate, and runner waitForHandoff.
  let fakeNow = 10_000;
  t.mock.method(performance, 'now', () => fakeNow);
  const { start: sAst, resume: rsAst, planStatus: psAst } = await makeQueueDaemon(t);
  const astRej = await sAst('ast', [{ ...readStep('bad'), code: "return (await import('node:fs'));" }, readStep('tail')]);
  assert.equal(astRej.plan_state, 'needs_attention');
  assert.equal(astRej.error.code, E.BAD_ARGUMENT);
  fakeNow += LIMITS.RUN_SCRIPT_WALL_MS;
  await assert.rejects(rsAst('exp', astRej.plan_id, 1), { code: E.TIMEOUT });
  assert.equal((await psAst(astRej.plan_id)).remaining_budget.wall_ms, 0);
  t.mock.reset();

  const order = [];
  const { start: sHandoff } = await makeQueueDaemon(t, {
    bodyOpts: { inventory: { dirt: 1 } },
    runner: {
      start(src) {
        order.push(src.playbook ?? src);
        const done = Promise.resolve(ok(src.playbook ? { status: 'ok', kind: 'blocks', count: 0, candidates: [] } : null));
        return { done, stop: () => done };
      },
      async waitForHandoff() { order.push('handoff'); },
    },
  });
  const hRes = await sHandoff('ho', [
    { id: 'f', code: 'return 1;', expect: { item: 'dirt', min: 1 } },
    { id: 's', playbook: 'survey' },
    { id: 'n', code: 'return 2;', expect: { item: 'dirt', min: 1 } },
  ]);
  assert.equal(hRes.plan_state, 'completed');
  assert.deepEqual(order, ['return 1;', 'handoff', 'survey', 'handoff', 'return 2;']);
});

test('turn / StateAck delta chaining, wait_triggered kinds, decision_needed StopLatch gating, and memory persistence', async (t) => {
  // 1. RuntimeStateTracker compact turn + slim keepalive critical flag + DaemonCore StateAck auto-baseRev envelope.
  const tracker = new RuntimeStateTracker({ compact: true });
  const baseState = {
    position: { dimension: 'overworld', pos: pos(1, 64, 2), yaw: 0, pitch: 0 },
    vitals: { health: 20, food: 20 }, equipment: null, inventory: {}, effects: [], env: null, nearby: [], active_job: null,
  };
  const c1 = tracker.render({ ...baseState, turn: { phase: 'acting', intent: '挖铁', queue_len: 2, queue_paused: false } }, { epoch: 1 });
  assert.match(c1, /"t":\{"ph":"acting","in":"挖铁","q":2\}/);
  const c2 = tracker.render(
    { ...baseState, turn: { phase: 'needs_decision', intent: '挖铁', queue_len: 2, queue_paused: true, trigger: 'queue_paused' } },
    { epoch: 1, baseRev: 1, keepalive: true, explicitBaseRev: true },
  );
  assert.match(c2, /"qp":true/);

  const memDir = withTempDir(t, 'gvo-turn-');
  const { body, core } = await makeQueueDaemon(t, { memoryDir: memDir, desktopCompact: true, bodyOpts: { inventory: { oak_log: 4 } } });
  let env1 = null;
  await core.call('get_events', { after: 0, wait_s: 0 }, { client: 'ack-cli', desktopCompact: true, onEnvelope: (e) => { env1 = e; } });
  assert.equal(env1.is_delta, false);
  let env2 = null;
  await core.call('get_events', { after: core.events.seq, wait_s: 0 }, {
    client: 'ack-cli', desktopCompact: true,
    stateAck: { epoch: env1.epoch, rev: env1.rev, anchor_rev: env1.anchor_rev },
    onEnvelope: (e) => { env2 = e; },
  });
  assert.equal(env2.is_delta, true);
  assert.equal(env2.base_rev, env1.rev);

  // 2. wait_triggered across inventory_delta, player_chat, timer, dawn, and player_near + edge-triggered dedup.
  const wCur1 = core.events.seq;
  await core.call('memory', { action: 'set_wait', wait: { kind: 'inventory_delta', item: 'iron_ingot', minDelta: 2 } });
  body.inventory.iron_ingot = 2;
  body.emit('serverInventory', { epoch: core.epoch });
  const wEv1 = await core.call('get_events', { after: wCur1, wait_s: 0, wait_mode: 'attention' });
  assert.ok(wEv1.events.some((e) => e.type === 'wait_triggered' && e.kind === 'inventory_delta' && e.detail.delta === 2));

  const wCur2 = core.events.seq;
  await core.call('memory', { action: 'set_wait', wait: { kind: 'player_chat', player: 'Bob', textMatch: '出发' } });
  body.playerChat('Bob', '准备出发了');
  const wEv2 = await core.call('get_events', { after: wCur2, wait_s: 0, wait_mode: 'attention' });
  assert.ok(wEv2.events.some((e) => e.type === 'wait_triggered' && e.kind === 'player_chat'));

  const wCur3 = core.events.seq;
  await core.call('memory', { action: 'set_wait', wait: { kind: 'timer', until: Date.now() - 1 } });
  const wEv3 = await core.call('get_events', { after: wCur3, wait_s: 0, wait_mode: 'attention' });
  assert.ok(wEv3.events.some((e) => e.type === 'wait_triggered' && e.kind === 'timer'));

  // 3. Memory persistence across DaemonCore reload + decision_needed suppressed when StopLatch halted.
  await core.call('memory', { action: 'mark_landmark', id: 'home', label: 'home', kind: 'home', pos: pos(12, 64, -8), dimension: 'overworld' });
  await core.call('memory', { action: 'project_set', intent: '备好铁装', milestones: [{ id: 'm1', title: '挖铁', kind: 'inventory', item: 'iron_ingot', target: 4 }] });
  await core.call('memory', { action: 'remember', scope: 'character', id: 'lesson_diamond_y', kind: 'lesson', text: '钻石最佳挖矿层在 Y=-59', tags: ['钻石'] });
  const know = await core.call('memory', { action: 'knowledge_search', query: '钻石' });
  assert.ok(Array.isArray(know.results) && know.results.length >= 1);
  await core.close();

  const { body: reloadedBody, core: reloaded } = await makeQueueDaemon(t, { memoryDir: memDir, bodyOpts: { inventory: { oak_log: 4 } } });
  assert.equal((await reloaded.call('memory', { action: 'world_get' })).home?.x, 12);
  const beforeQuietDone = reloaded.events.seq;
  assert.equal((await reloaded.call('run_script', { code: 'return { ok: true }', request_id: 'dec-no-milestone' })).state, 'ok');
  const noMsPage = await reloaded.call('get_events', { after: beforeQuietDone, wait_s: 0, wait_mode: 'attention' });
  assert.equal(noMsPage.events.some((e) => e.type === 'decision_needed'), false);

  // Reaching the project milestone emits decision_needed.
  const beforeDone = reloaded.events.seq;
  reloadedBody.inventory.iron_ingot = 4;
  assert.equal((await reloaded.call('run_script', { code: 'return { ok: true }', request_id: 'dec-wake' })).state, 'ok');
  const decPage = await reloaded.call('get_events', { after: beforeDone, wait_s: 0, wait_mode: 'attention' });
  assert.ok(decPage.events.some((e) => e.type === 'decision_needed' && e.trigger === 'milestone_reached'));

  await reloaded.call('stop');
  const afterStop = reloaded.events.seq;
  reloaded.projectManager.setProject({ intent: '停机不唤醒', milestones: [{ id: 'm2', title: '等待' }] });
  reloaded.projectManager.emitDecisionNeeded({ trigger: 'job_completed' });
  const quiet = await reloaded.call('get_events', { after: afterStop, wait_s: 0, wait_mode: 'attention' });
  assert.equal(quiet.events.some((e) => e.type === 'decision_needed'), false);
});

test('MCP Bridge + PrivateHttpServer forward plan_id, attention wait_mode, and idempotent plan-scoped stop retry', async (t) => {
  const body = new FakeBodyAdapter({ inventory: { wheat_seeds: 1 } });
  const core = new DaemonCore({ body, tracePath: null, metricsPath: null, memoryDir: null, ambientChat: false });
  const secret = 'pipeline-bridge-secret';
  const server = await new PrivateHttpServer({ core, secret, port: 0 }).listen();
  const client = new DaemonClient({ port: server.port, secret });
  const bridge = new StdioMcpBridge({ client });
  t.after(async () => { await bridge.close(); await server.close(); await core.close(); });

  let reqId = 0;
  const rpc = (method, params) => bridge.handle({ jsonrpc: '2.0', id: ++reqId, method, params });
  await rpc('initialize', { protocolVersion: '2025-03-26' });
  await bridge.handle({ jsonrpc: '2.0', method: 'notifications/initialized' });
  const tools = (await rpc('tools/list')).result.tools;
  assert.deepEqual(tools.map((tool) => tool.name), MCP_TOOL_NAMES);
  assert.ok(Buffer.byteLength(JSON.stringify(MCP_TOOLS)) <= 6144);

  const call = async (name, args) => {
    const { result } = await rpc('tools/call', { name, arguments: args });
    assert.equal(result.isError, undefined, JSON.stringify(result));
    return JSON.parse(result.content[0].text);
  };

  await call('connect', { profile: 'local' });
  const after = core.events.seq;
  const started = await call('run_script', { request_id: 'b-start', pipeline: { op: 'start', steps: [readStep('seeds')] } });
  assert.equal(started.plan_state, 'completed');
  assert.equal((await call('status', { plan_id: started.plan_id })).confirmed_outputs.seeds.item, 'wheat_seeds');
  const waited = await call('get_events', { after, wait_s: 0, wait_mode: 'attention' });
  assert.deepEqual(waited.events.map((e) => e.type), ['plan_finished']);
  assert.equal((await call('stop', { plan_id: started.plan_id })).state, 'completed');

  const paused = await call('run_script', { request_id: 'b-stop', pipeline: { op: 'start', steps: [readStep('unmet', { item: 'diamond', min: 1 })] } });
  const origPost = client.post.bind(client);
  let stops = 0;
  client.post = async (path, data, signal) => {
    const value = await origPost(path, data, signal);
    if (data.name === 'stop' && ++stops === 1) {
      await origPost('/detach', {});
      throw Object.assign(new Error('Lost scoped stop reply.'), { code: E.NOT_CONNECTED });
    }
    return value;
  };
  assert.equal((await call('stop', { plan_id: paused.plan_id })).state, 'cancelled');
  assert.equal(stops, 2);
  assert.equal(core.stopLatch.halted, false);
});

test('owner casual chat does not interrupt active jobs, stranger commands are ignored, and explicit owner stop engages stop-lock', async (t) => {
  const { body, core } = await makeQueueDaemon(t, { syncWaitMs: 20 });
  const entered1 = Promise.withResolvers();
  const release1 = Promise.withResolvers();
  t.after(() => release1.resolve());
  const origExec = body.execute.bind(body);
  let callNum = 0;
  const entered2 = Promise.withResolvers();
  const release2 = Promise.withResolvers();
  t.after(() => release2.resolve());
  body.execute = async (id, args, ctx) => {
    if (id !== 'mc.use') return origExec(id, args, ctx);
    callNum++;
    if (callNum === 1) {
      entered1.resolve(ctx);
      await release1.promise;
      return { status: 'ok', effects: FX.CONFIRMED };
    }
    entered2.resolve(ctx);
    await Promise.race([
      release2.promise,
      new Promise((resolve) => ctx.signal.addEventListener('abort', resolve, { once: true })),
    ]);
    return { status: 'stopped', reason: 'interrupted', effects: FX.CONFIRMED, dispatch: 'notSent' };
  };

  // 1. Casual owner chat and untrusted stranger commands never soft-yield or halt an active job.
  const firstRun = core.call('run_script', { code: "await mc.use({ via: 'held' }); return 'done';", request_id: 'chat-ok-1' });
  const ctx1 = await entered1.promise;
  const job1 = core.active;
  body.playerChat('Alex', '今天天气真好呀');
  body.playerChat('Alex', '辛苦啦');
  body.playerChat('Griefer', '停手');
  body.playerChat('Griefer', '先别挖了，回家');
  assert.equal(Boolean(job1.yieldRequested), false);
  assert.equal(job1.stopping, false);
  assert.equal(ctx1.softYieldSignal.aborted, false);
  assert.equal(ctx1.signal.aborted, false);
  assert.equal(core.stopLatch.halted, false);
  release1.resolve();
  await firstRun;
  const done1 = await job1.done;
  assert.equal(done1.state, 'ok');
  assert.equal(done1.returned, 'done');

  // 2. Explicit owner stop phrase engages stop-lock, hard-aborts active lease, clears queued jobs, and blocks unacked starts.
  const secondRun = core.call('run_script', { code: "await mc.use({ via: 'held' });", request_id: 'halt-active' });
  const ctx2 = await entered2.promise;
  const job2 = core.active;
  await secondRun;
  const queued = await core.call('run_script', { code: 'return 1;', request_id: 'halt-queued', queue_mode: 'append' });
  assert.equal(queued.state, 'queued');

  const beforeStop = core.events.seq;
  body.playerChat('Alex', '停手');
  const stopEvent = core.events.read(beforeStop).events.find((e) => e.type === 'query' && e.owner_intent === 'stop');
  const haltEvent = core.events.read(beforeStop).events.find((e) => e.type === 'owner_halt');
  assert.ok(stopEvent, 'stop query event recorded');
  assert.ok(haltEvent && haltEvent.query_seq === stopEvent.seq, 'owner_halt event recorded');
  assert.equal(core.stopLatch.halted, true);
  assert.equal(core.stopLatch.haltOrigin, 'owner_chat');
  assert.equal(core.stopLatch.haltQuerySeq, stopEvent.seq);
  assert.equal(ctx2.signal.aborted, true);
  assert.equal(core.jobQueue.length, 0);
  const done2 = await job2.done;
  assert.equal(done2.state, 'stopped');

  // Stop-lock survives respawn and blocks unacknowledged run_script calls.
  core.stopLatch.onLifecycle('respawn');
  assert.equal(core.stopLatch.halted, true);
  await assert.rejects(
    core.call('run_script', { code: 'return 2;', request_id: 'blocked-after-halt' }),
    (err) => err instanceof ContractError && err.code === E.INTERRUPTED && err.details?.reason === 'owner_halt_unacknowledged' && err.details?.halt_query_seq === stopEvent.seq,
  );

  // Explicit acknowledgment via processed_after allows a subsequent script.
  const resumed = await core.call('run_script', { code: 'return 3;', request_id: 'acked-after-halt', processed_after: stopEvent.seq });
  assert.equal(resumed.state, 'ok');
  assert.equal(resumed.returned, 3);
});
