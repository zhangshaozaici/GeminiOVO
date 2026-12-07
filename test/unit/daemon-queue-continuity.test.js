import test from 'node:test';
import assert from 'node:assert/strict';

import { DaemonCore, EventLog } from '../../dist/daemon/index.js';
import { FakeBodyAdapter } from '../../dist-test/fake-body-adapter.js';
import { AUTONOMY_TIERS } from '../../dist/body/autonomy-stack.js';
import { OwnerRegistry } from '../../dist/policy/index.js';
import {
  ContractError,
  EFFECT_CERTAINTY as FX,
  ERROR_CODES as E,
  LIMITS,
} from '../../dist/contracts/index.js';

const pos = (x, y = 64, z = 0) => ({ x, y, z });
const ref = (id, key = 'anchor') => ({ $ref: `${id}.${key}` });
const ok = (returned = null) => ({ state: 'ok', effects: FX.CONFIRMED, returned });
const readStep = (id, expect = { item: 'wheat_seeds', min: 1 }) => ({ id, code: 'return true;', expect });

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

test('Track F: sync_wait_ms=0 non-blocking submit, double-buffer lookahead (queue_low_water), mid-queue receipt preservation, and queue metrics', async (t) => {
  const { runner, launched } = makeControlledRunner();
  const { core } = await makeQueueDaemon(t, { runner, syncWaitMs: 5000 });

  await core.call('memory', {
    action: 'project_set',
    intent: '挖铁准备',
    milestones: [{ id: 'm-iron', title: '收集铁锭', kind: 'inventory', item: 'iron_ingot', target: 4 }],
  });

  const t0 = performance.now();
  const j0 = await core.call('run_script', { code: 'step-0', request_id: 'tf-0', intent: '第0段', sync_wait_ms: 0 });
  assert.equal(j0.state, 'running');
  assert.ok(performance.now() - t0 < 500, 'sync_wait_ms=0 should not wait for daemon syncWaitMs');
  const j0Retry = await core.call('run_script', { code: 'step-0', request_id: 'tf-0', intent: '第0段', sync_wait_ms: 100 });
  assert.equal(j0Retry.job_id, j0.job_id);

  const j1 = await core.call('run_script', { code: 'step-1', request_id: 'tf-1', intent: '第1段' });
  const j2 = await core.call('run_script', { code: 'step-2', request_id: 'tf-2', intent: '第2段' });
  assert.equal(j1.state, 'queued');
  assert.equal(j2.state, 'queued');
  const st = await core.call('status', {});
  assert.equal(st.queued_jobs.length, 2);
  assert.deepEqual(st.queued_jobs.map((q) => [q.pos, q.job_id, q.intent]), [
    [1, j1.job_id, '第1段'],
    [2, j2.job_id, '第2段'],
  ]);

  const afterStart = core.events.seq;
  let settled = false;
  const waitPromise = core.call('get_events', { after: afterStart, wait_s: 5, wait_mode: 'attention' }).then((res) => {
    settled = true;
    return res;
  });

  launched[0].deferred.resolve({ state: 'ok', effects: FX.CONFIRMED, returned: { done: 0 } });
  await core.jobs.get(j0.job_id).done;
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(core.active?.id, j1.job_id);
  assert.equal(settled, false, 'mid-queue job_finished with remaining buffer must not wake attention wait');

  launched[1].deferred.resolve({ state: 'ok', effects: FX.CONFIRMED, returned: { done: 1 } });
  await core.jobs.get(j1.job_id).done;
  const wakePage = await waitPromise;
  assert.equal(core.active?.id, j2.job_id);
  const lowWater = wakePage.events.find((e) => e.type === 'queue_low_water');
  assert.ok(lowWater, `expected queue_low_water in ${JSON.stringify(wakePage.events.map((e) => e.type))}`);
  assert.equal(lowWater.active_job_id, j2.job_id);
  assert.equal(lowWater.queue_len, 0);
  const finishedIds = wakePage.events.filter((e) => e.type === 'job_finished').map((e) => e.job_id);
  assert.ok(finishedIds.includes(j0.job_id), 'J0 receipt must be preserved on wake');
  assert.ok(finishedIds.includes(j1.job_id), 'J1 receipt must be preserved on wake');

  const beforeRefill = lowWater.seq - 1;
  const j3 = await core.call('run_script', { code: 'step-3', request_id: 'tf-3', intent: '第3段' });
  assert.equal(j3.state, 'queued');
  const staleCheck = await core.call('get_events', { after: beforeRefill, wait_s: 0, wait_mode: 'attention' });
  assert.equal(staleCheck.events.some((e) => e.type === 'queue_low_water'), false);

  launched[2].deferred.resolve({ state: 'ok', effects: FX.CONFIRMED, returned: { done: 2 } });
  await core.jobs.get(j2.job_id).done;
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(core.active?.id, j3.job_id);
  launched[3].deferred.resolve({ state: 'ok', effects: FX.CONFIRMED, returned: { done: 3 } });
  await core.jobs.get(j3.job_id).done;

  const qMetrics = core.metricsSnapshot().smoothness.queue;
  assert.equal(qMetrics.enqueued, 3);
  assert.equal(qMetrics.drained, 3);
  assert.ok(qMetrics.low_water_emitted >= 2);
  assert.equal(qMetrics.max_depth, 2);
  assert.ok(qMetrics.handoff_ms.calls >= 3);
});

test('Track F: sync_wait_ms=0 truncates reflexAdmissionWaitMs into immediate reservation', async (t) => {
  const { runner, launched } = makeControlledRunner();
  const { core } = await makeQueueDaemon(t, { runner, syncWaitMs: 5000 });
  const origNeeds = core.reflexOrchestrator.bodyNeedsAdmissionWait.bind(core.reflexOrchestrator);
  let blocked = true;
  core.reflexOrchestrator.bodyNeedsAdmissionWait = () => blocked;
  t.after(() => { core.reflexOrchestrator.bodyNeedsAdmissionWait = origNeeds; });

  const t0 = performance.now();
  const res = await core.call('run_script', { code: 'after-reflex', request_id: 'tf-reflex-0', sync_wait_ms: 0 });
  assert.equal(res.state, 'running');
  assert.equal(res.phase, 'waiting_for_body');
  assert.ok(performance.now() - t0 < 300, 'sync_wait_ms=0 must not block on reflexAdmissionWaitMs');
  assert.equal(core.active?.id, res.job_id);

  const qNext = await core.call('run_script', { code: 'next-job', request_id: 'tf-reflex-1' });
  assert.equal(qNext.state, 'queued');
  assert.equal(qNext.queue_pos, 1);

  blocked = false;
  core._wakeAdmissionWaiters();
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(launched.length, 1);
  assert.equal(launched[0].code, 'after-reflex');
  launched[0].deferred.resolve({ state: 'ok', effects: FX.CONFIRMED });
  await core.jobs.get(res.job_id).done;
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(launched[1].code, 'next-job');
  launched[1].deferred.resolve({ state: 'ok', effects: FX.CONFIRMED });
  await core.jobs.get(qNext.job_id).done;
});

test('Track F: live queue rewriting (queue_mode front/replace, replace_job_id, full-queue exemption, paused-queue edit, and queue_paused event payload)', async (t) => {
  const { runner, launched } = makeControlledRunner();
  const { core } = await makeQueueDaemon(t, { runner, syncWaitMs: 5 });

  await assert.rejects(
    core.call('run_script', { code: 'x', request_id: 'bad-mix-1', queue_mode: 'front', replace_job_id: 'abc' }),
    { code: E.BAD_ARGUMENT },
  );
  await assert.rejects(
    core.call('run_script', { request_id: 'bad-mix-2', queue: 'resume', sync_wait_ms: 0 }),
    { code: E.BAD_ARGUMENT },
  );

  const a0 = await core.call('run_script', { code: 'active-0', request_id: 'rw-a0', sync_wait_ms: 0 });
  const qIds = [];
  for (let i = 1; i <= LIMITS.RUN_SCRIPT_MAX_QUEUE_DEPTH; i++) {
    const q = await core.call('run_script', { code: `q-${i}`, request_id: `rw-q-${i}`, intent: `任务${i}` });
    qIds.push(q.job_id);
  }
  assert.equal(core.status().queue_len, 6);

  const rep = await core.call('run_script', {
    code: 'q-3-revised',
    request_id: 'rw-rep-3',
    intent: '改写任务3',
    replace_job_id: qIds[2],
  });
  assert.equal(rep.state, 'queued');
  assert.equal(rep.queue_pos, 3);
  assert.equal(rep.queue_len, 6);
  assert.equal(rep.replaced_job_id, qIds[2]);
  assert.equal((await core.jobs.get(qIds[2]).done).reason, 'queue_replaced');
  assert.equal(core.status().queued_jobs[2].job_id, rep.job_id);

  await assert.rejects(
    core.call('run_script', { code: 'late', request_id: 'rw-late', replace_job_id: a0.job_id }),
    { code: E.REQUEST_CONFLICT },
  );
  await assert.rejects(
    core.call('run_script', { code: 'ghost', request_id: 'rw-ghost', replace_job_id: 'no-such-job' }),
    { code: E.BAD_ARGUMENT },
  );

  const replTail = await core.call('run_script', {
    code: 'fresh-tail',
    request_id: 'rw-tail',
    intent: '全新队尾',
    queue_mode: 'replace',
  });
  assert.equal(replTail.state, 'queued');
  assert.equal(replTail.queue_pos, 1);
  assert.equal(replTail.queue_len, 1);
  assert.equal(core.active?.id, a0.job_id);

  const urgent = await core.call('run_script', {
    code: 'urgent-next',
    request_id: 'rw-front',
    intent: '紧急优先',
    queue_mode: 'front',
  });
  assert.equal(urgent.state, 'queued');
  assert.equal(urgent.queue_pos, 1);
  assert.equal(urgent.queue_len, 2);
  assert.deepEqual(core.status().queued_jobs.map((q) => q.job_id), [urgent.job_id, replTail.job_id]);

  const curBeforePause = core.events.seq;
  launched[0].deferred.resolve({ state: 'ok', effects: FX.UNKNOWN });
  const a0Receipt = await core.jobs.get(a0.job_id).done;
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(core.status().queue_paused, true);
  assert.equal(a0Receipt.queue_paused, undefined, 'job.receipt must remain pure');
  const pauseEvents = core.events.read(curBeforePause).events;
  const finEv = pauseEvents.find((e) => e.type === 'job_finished' && e.job_id === a0.job_id);
  const qpEv = pauseEvents.find((e) => e.type === 'queue_paused');
  assert.equal(finEv.queue_paused, true);
  assert.equal(finEv.queue_remaining, 2);
  assert.deepEqual(qpEv.queued_jobs.map((q) => q.job_id), [urgent.job_id, replTail.job_id]);

  const fixedUrgent = await core.call('run_script', {
    code: 'urgent-fixed',
    request_id: 'rw-fix-paused',
    replace_job_id: urgent.job_id,
  });
  assert.equal(fixedUrgent.state, 'queued');
  assert.equal(fixedUrgent.queue_paused, true);
  assert.equal(core.active, null);
  assert.equal(core.status().queued_jobs[0].job_id, fixedUrgent.job_id);

  const overrideStart = await core.call('run_script', {
    code: 'override-now',
    request_id: 'rw-override',
    queue_mode: 'replace',
    sync_wait_ms: 0,
  });
  assert.equal(overrideStart.state, 'running');
  assert.equal(core.status().queue_paused, false);
  assert.equal(core.status().queue_len, 0);
  launched.at(-1).deferred.resolve({ state: 'ok', effects: FX.CONFIRMED });
  await core.jobs.get(overrideStart.job_id).done;
});

test('Track F: pipeline retry_step exposure, revise from retry_step, unverified $ref guard, queued empty-tail reject, and last-step queue_low_water', async (t) => {
  let runCount = 0;
  const { core, start, append, revise, resume, planStatus } = await makeQueueDaemon(t, {
    bodyOpts: { inventory: { wheat_seeds: 2 } },
    runner: {
      start() {
        runCount++;
        const done = Promise.resolve(
          runCount === 1
            ? ok({ status: 'escalate', reason: 'protected_region' })
            : ok({ status: 'ok', kind: 'blocks', count: 0, candidates: [] }),
        );
        return { done, stop: () => done };
      },
    },
  });
  const esc = await start('pr-1', [{ id: 's1', playbook: 'survey' }, readStep('s2')]);
  assert.equal(esc.plan_state, 'needs_attention');
  const view1 = await planStatus(esc.plan_id);
  assert.equal(view1.retry_step, 's1');
  assert.deepEqual(view1.remaining_tail.map((s) => s.id), ['s2']);

  const appRes = await append('pr-app', esc.plan_id, 1, [readStep('s3')]);
  assert.equal(appRes.remaining_steps, 2);
  assert.ok(appRes.runtime_state);
  assert.equal((await planStatus(esc.plan_id)).retry_step, 's1');

  const revRes = await revise('pr-rev', esc.plan_id, 2, [readStep('s1'), readStep('s4')]);
  assert.equal(revRes.remaining_steps, 2);
  assert.ok(revRes.runtime_state);
  const view2 = await planStatus(esc.plan_id);
  assert.equal(view2.retry_step, undefined);
  assert.deepEqual(view2.remaining_tail.map((s) => s.id), ['s1', 's4']);
  const doneRes = await resume('pr-res', esc.plan_id, 3);
  assert.equal(doneRes.plan_state, 'completed');

  const { body: b2, start: s2, revise: rv2 } = await makeQueueDaemon(t, { bodyOpts: { inventory: { stick: 4 } } });
  b2.execute = () => { throw new ContractError(E.NO_PATH, 'blocked', { details: { dispatch: 'inDoubt' } }); };
  const failedPlan = await s2('pr-badref', [
    { id: 'failStep', code: 'await mc.use({ via: "held" });', expect: { block: 'stone', pos: pos(1) } },
    readStep('afterFail'),
  ]);
  assert.equal(failedPlan.plan_state, 'needs_attention');
  await assert.rejects(
    rv2('pr-ref-fail', failedPlan.plan_id, 1, [{ id: 'useBad', inputs: { x: ref('failStep') }, code: 'return 1;', expect: { item: 'stick', min: 1 } }]),
    { code: E.BAD_ARGUMENT },
  );

  const { runner: r3, launched: l3 } = makeControlledRunner();
  const { core: c3, start: s3, append: a3, revise: rv3 } = await makeQueueDaemon(t, {
    runner: r3,
    bodyOpts: { inventory: { stick: 4 } },
    syncWaitMs: 5,
  });
  const step = (id) => ({ id, code: `step-${id}`, expect: { item: 'stick', min: 1 } });
  const pRun = await s3('pl-lw', [step('p1'), step('p2')]);
  assert.equal(pRun.state, 'running');
  const pQueued = await s3('pl-q', [step('q1')]);
  assert.equal(pQueued.state, 'queued');
  await assert.rejects(rv3('pl-q-empty', pQueued.plan_id, 1, []), { code: E.BAD_ARGUMENT });
  await c3.call('stop', { plan_id: pQueued.plan_id });

  const curBeforeLast = c3.events.seq;
  l3[0].deferred.resolve({ state: 'ok', effects: FX.CONFIRMED });
  await new Promise((r) => setTimeout(r, 20));
  const lwPage = await c3.call('get_events', { after: curBeforeLast, wait_s: 0, wait_mode: 'attention' });
  const plLw = lwPage.events.find((e) => e.type === 'queue_low_water' && e.plan_id === pRun.plan_id);
  assert.ok(plLw, 'multi-step pipeline should emit queue_low_water on entering last step');
  assert.equal(plLw.current_step, 'p2');
  assert.equal(plLw.remaining_steps, 0);

  await a3('pl-lw-app', pRun.plan_id, 1, [step('p3')]);
  const stalePlLw = await c3.call('get_events', { after: curBeforeLast, wait_s: 0, wait_mode: 'attention' });
  assert.equal(stalePlLw.events.some((e) => e.type === 'queue_low_water'), false);

  l3[1].deferred.resolve({ state: 'ok', effects: FX.CONFIRMED });
  await new Promise((r) => setTimeout(r, 20));
  l3[2].deferred.resolve({ state: 'ok', effects: FX.CONFIRMED });
  const finPlan = await c3.jobs.get(pRun.job_id).done;
  assert.equal(finPlan.plan_state, 'completed');
});

test('Review Regression MF2.1: EventLog attention wait wakes even when suppressed mid-queue job_finished fills limit', async () => {
  const log = new EventLog(64);
  log.append('job_finished', { job_id: 'j1', state: 'ok', effects: FX.CONFIRMED, queue_remaining: 2, queue_paused: false });
  log.append('job_finished', { job_id: 'j2', state: 'ok', effects: FX.CONFIRMED, queue_remaining: 1, queue_paused: false });

  const wakeFilter = (e) => e.type === 'queue_low_water' || (e.type === 'job_finished' && !e.queue_remaining);
  const includeFilter = (e) => e.type === 'job_finished' || wakeFilter(e);

  const waitPromise = log.waitForEvents({ after: 0, waitS: 3, limit: 2, attention: true, wakeFilter, includeFilter });
  setTimeout(() => {
    log.append('queue_low_water', { active_job_id: 'j3', queue_len: 0 });
  }, 15);

  const t0 = performance.now();
  const page = await waitPromise;
  assert.ok(performance.now() - t0 < 1000, 'must wake immediately instead of hanging until waitS timeout');
  assert.equal(page.events.length, 2);
  const nextPage = log.read(page.next_cursor, 10, { attentionFilter: includeFilter });
  assert.equal(nextPage.events.some((e) => e.type === 'queue_low_water'), true);
});

test('Review Regression MF2.2: Queued 1-step pipeline wakes get_events(attention) with queue_low_water after plan.next advances', async (t) => {
  const { runner, launched } = makeControlledRunner();
  const { core, start } = await makeQueueDaemon(t, { runner, bodyOpts: { inventory: { stick: 4 } }, syncWaitMs: 0 });
  const step = (id) => ({ id, code: `step-${id}`, expect: { item: 'stick', min: 1 } });

  const first = await core.call('run_script', { code: 'first', request_id: 'q1s-0', sync_wait_ms: 0 });
  const queuedPipe = await start('q1s-pipe', [step('only')]);
  assert.equal(queuedPipe.state, 'queued');

  const after = core.events.seq;
  const waitPromise = core.call('get_events', { after, wait_s: 3, wait_mode: 'attention' });

  launched[0].deferred.resolve({ state: 'ok', effects: FX.CONFIRMED });
  await core.jobs.get(first.job_id).done;

  const page = await waitPromise;
  const lw = page.events.find((e) => e.type === 'queue_low_water' && e.plan_id === queuedPipe.plan_id);
  assert.ok(lw, 'queued 1-step pipeline must wake attention wait with queue_low_water');
  assert.equal(lw.remaining_steps, 0);

  launched[1].deferred.resolve({ state: 'ok', effects: FX.CONFIRMED });
  await core.jobs.get(queuedPipe.job_id).done;
});

test('Review Regression MF2.4: arbiter.dirty with queued reflex does not deadlock paused foreground lease', async (t) => {
  const { core } = await makeQueueDaemon(t);
  const fgLease = core.arbiter.acquire('fg-job', core.epoch, AUTONOMY_TIERS.COGNITIVE_TASK, { action: 'run_script' });
  await core.arbiter.suspend(fgLease, 'reflex_suspend');
  assert.equal(core.arbiter.pausedLease, fgLease);

  core.reflexOrchestrator._queuedReflex = { intent: { id: 'mc.move' }, payload: {} };
  core.arbiter.markDirty('fall_water_unknown');
  core.reflexOrchestrator.resumePausedLeaseIfIdle();

  assert.equal(core.arbiter.pausedLease, null, 'dirty arbiter must resume/abort pausedLease even when _queuedReflex is populated');
  assert.equal(core.reflexOrchestrator._queuedReflex, null);
  assert.equal(fgLease.signal.aborted, true);
});

test('Review Regression MF2.5 & SF2.2: queue_mode=replace preserves paused queue on failure, recycles queued plan slot at MAX_PLANS, and queue resume clears stopLatch', async (t) => {
  const { runner, launched } = makeControlledRunner();
  const { core, start } = await makeQueueDaemon(t, { runner, bodyOpts: { inventory: { stick: 4 } }, syncWaitMs: 0 });
  const step = (id) => ({ id, code: `step-${id}`, expect: { item: 'stick', min: 1 } });

  // Fill SCRIPT_PIPELINE_MAX_PLANS with paused plans + 1 queued plan so slot recycling is exercised.
  const active = await core.call('run_script', { code: 'hold-slot', request_id: 'r25-a0', sync_wait_ms: 0 });
  const queuedPlans = [];
  for (let i = 0; i < LIMITS.SCRIPT_PIPELINE_MAX_PLANS; i++) {
    if (i < LIMITS.SCRIPT_PIPELINE_MAX_PLANS - 1) {
      // Create paused plans directly? Use real queue slots up to maxQueueDepth (6), and pad remaining in execState.plans.
      core.execState.plans.set(`pad-${i}`, { id: `pad-${i}`, state: 'needs_attention', rev: 1 });
    } else {
      const qp = await start('r25-qp', [step('s1')]);
      assert.equal(qp.state, 'queued');
      queuedPlans.push(qp);
    }
  }
  assert.equal(core.execState.plans.size, LIMITS.SCRIPT_PIPELINE_MAX_PLANS);

  // Replacing the queued pipeline while at SCRIPT_PIPELINE_MAX_PLANS must recycle its slot (not throw LIMIT_EXCEEDED).
  const replaced = await core.call('run_script', {
    request_id: 'r25-replace-slot',
    pipeline: { op: 'start', steps: [step('s2')], silent: true },
    replace_job_id: queuedPlans[0].job_id,
  });
  assert.equal(replaced.state, 'queued');

  // Pause queue via unknown receipt, then fail a replace call -> paused queue must remain intact!
  launched[0].deferred.resolve({ state: 'ok', effects: FX.UNKNOWN });
  await core.jobs.get(active.job_id).done;
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(core.status().queue_paused, true);
  assert.equal(core.status().queue_len, 1);

  await assert.rejects(
    core.call('run_script', {
      request_id: 'r25-bad-resume',
      pipeline: { op: 'resume', plan_id: 'missing-plan', expected_rev: 1 },
      queue_mode: 'replace',
    }),
    { code: E.BAD_ARGUMENT },
  );
  assert.equal(core.status().queue_paused, true, 'failed replace must not clear paused queue');
  assert.equal(core.status().queue_len, 1);

  // SF 2.2: Even if stopLatch is halted, queue='resume' after halt check clears stopLatch and drains queue.
  core.stopLatch.stop(Date.now(), { origin: 'tool_stop' });
  assert.equal(core.stopLatch.halted, true);
  const resumed = await core.call('run_script', { request_id: 'r25-resume-q', queue: 'resume' });
  assert.equal(resumed.queue, 'resumed');
  assert.equal(core.stopLatch.halted, false);
  assert.equal(core.active?.id, replaced.job_id);
  launched.at(-1).deferred.resolve({ state: 'ok', effects: FX.CONFIRMED });
  await core.jobs.get(replaced.job_id).done;
});

test('Wave 1C Track F: independent soft blocks, Tier 10 VITAL_ESCAPE preemption, say cursor alignment, and empty-queue sticky reset', async (t) => {
  const { runner, launched } = makeControlledRunner();
  const { body, core } = await makeQueueDaemon(t, { runner, syncWaitMs: 5 });

  // 1. Soft block reasons do NOT freeze independent queued jobs.
  for (const reason of ['no_targets_found', 'insufficient_mob_drops', 'insufficient_food_stock', 'raw_food_needs_smelt', 'move_timeout']) {
    const j1 = await core.call('run_script', { code: `soft-${reason}`, request_id: `w1c-soft-1-${reason}`, sync_wait_ms: 0 });
    const j2 = await core.call('run_script', { code: `after-${reason}`, request_id: `w1c-soft-2-${reason}` });
    assert.equal(j2.state, 'queued');
    const isTimeout = reason === 'move_timeout';
    launched.at(-1).deferred.resolve(
      isTimeout
        ? { state: 'error', effects: FX.CONFIRMED, error: { code: E.TIMEOUT, message: 'move timeout', details: { reason } } }
        : { state: 'ok', effects: FX.CONFIRMED, returned: { status: 'escalate', reason } },
    );
    await core.jobs.get(j1.job_id).done;
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(core.status().queue_paused, false, `${reason} must not pause independent queue`);
    assert.equal(core.active?.id, j2.job_id, `${reason} should auto-drain next queued job`);
    launched.at(-1).deferred.resolve({ state: 'ok', effects: FX.CONFIRMED });
    await core.jobs.get(j2.job_id).done;
  }

  // 2. Tier 10 VITAL_ESCAPE preemption (reason === 'preempted') does NOT freeze the queue.
  const vp1 = await core.call('run_script', { code: 'before-vital', request_id: 'w1c-vp-1', sync_wait_ms: 0 });
  const vp2 = await core.call('run_script', { code: 'after-vital', request_id: 'w1c-vp-2' });
  await core.cancel(core.jobs.get(vp1.job_id), { reason: 'preempted' });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(core.status().queue_paused, false, 'Tier 10 preempted cancel must not freeze queue');
  assert.equal(core.active?.id, vp2.job_id);
  launched.at(-1).deferred.resolve({ state: 'ok', effects: FX.CONFIRMED });
  await core.jobs.get(vp2.job_id).done;

  // 3. Removing the last paused queued job via stop({ job_id }) clears sticky queuePaused.
  const st1 = await core.call('run_script', { code: 'st-1', request_id: 'w1c-st-1', sync_wait_ms: 0 });
  const st2 = await core.call('run_script', { code: 'st-2', request_id: 'w1c-st-2' });
  launched.at(-1).deferred.resolve({ state: 'ok', effects: FX.UNKNOWN });
  await core.jobs.get(st1.job_id).done;
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(core.status().queue_paused, true);
  await core.call('stop', { job_id: st2.job_id });
  assert.equal(core.status().queue_len, 0);
  assert.equal(core.status().queue_paused, false);

  // 4. drainQueue() aligns cursor after say() without reply_to so it does not falsely trigger owner_query_yield.
  const q1 = await core.call('run_script', { code: 'q-say-1', request_id: 'w1c-qsay-1', sync_wait_ms: 0 });
  const q2 = await core.call('run_script', { code: 'q-say-2', request_id: 'w1c-qsay-2' });
  // Append directive directly without triggering soft-yield on q1 (simulating already-handled directive before say).
  core.events.append('query', { name: 'Alex', text: '先去挖铁', untrusted: true, local_acked: false, local_answered: false, owner_intent: 'directive' });
  await core.call('say', { text: '好的这就去', request_id: 'w1c-say-norep' });
  launched.at(-1).deferred.resolve({ state: 'ok', effects: FX.CONFIRMED });
  await core.jobs.get(q1.job_id).done;
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(core.status().queue_paused, false, 'say() without reply_to must align drainQueue ack cursor');
  assert.equal(core.active?.id, q2.job_id);
  launched.at(-1).deferred.resolve({ state: 'ok', effects: FX.CONFIRMED });
  await core.jobs.get(q2.job_id).done;
  assert.ok(body.chatLines.includes('好的这就去'));
});
