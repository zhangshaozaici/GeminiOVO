import test from 'node:test';
import assert from 'node:assert/strict';

import { DaemonCore } from '../../dist/daemon/index.js';
import { initMissionState } from '../../dist/daemon/mission-lifecycle.js';
import { buildMissionAggregatedResult, mergeMissionSegmentOutput } from '../../dist/daemon/mission-stall-ledger.js';
import {
  buildCompactBodyProgress,
  projectCompactReceipt,
  summarizeProgressMetrics,
} from '../../dist/daemon/receipt-projector.js';
import { ScriptRunner, classifyDiagnosticRow, hasUnconfirmedEvidence } from '../../dist/runner/index.js';
import { FakeBodyAdapter } from '../../dist-test/fake-body-adapter.js';
import { OwnerRegistry } from '../../dist/policy/index.js';
import {
  ContractError,
  EFFECT_CERTAINTY as FX,
  ERROR_CODES as E,
  classifyReceipt,
} from '../../dist/contracts/index.js';

const pos = (x, y = 64, z = 0) => ({ x, y, z });
const makeCoords = (count, startX = 1) => Array.from({ length: count }, (_, i) => pos(startX + i));
const INTERNAL_KEYS = ['progress', 'stderrRows', 'compactEligible', 'phases', 'overrideDetails'];

function assertNoInternalFields(receipt, label) {
  for (const key of INTERNAL_KEYS) {
    assert.equal(Object.hasOwn(receipt, key), false, `${label}: leaked internal field ${key}`);
  }
}

function assertUnconfirmedShape(target, { sampleLen, exactCount, minCount, exact, samplePrefix }, label) {
  assert.equal(Array.isArray(target?.unconfirmed), true, label);
  assert.equal(target.unconfirmed.length, sampleLen, label);
  if (samplePrefix) assert.deepEqual(target.unconfirmed, samplePrefix, label);
  assert.equal(target.unconfirmed_count, exactCount, label);
  assert.equal(target.unconfirmed_min_count, minCount, label);
  assert.equal(target.unconfirmed_count_exact, exact, label);
}

async function makeDaemon(t, { bodyOpts = {}, ...opts } = {}) {
  const body = new FakeBodyAdapter({ position: pos(0.5, 64, 0.5), inventory: { cobblestone: 64 }, ...bodyOpts });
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
  await core.call('connect', { profile: 'local' }, { client: 'caller' });
  return { body, core };
}

function makeMissionMergeCtx() {
  const { ms, missionTimer } = initMissionState(
    {
      wallMs: 30_000,
      getBody: () => null,
      getOverrideDir: () => undefined,
      resolvedWriteLimit: () => 100,
      resolvedReadLimit: () => 100,
      setActiveMission: () => {},
    },
    { playbook: 'gather', params: { item: 'cobblestone', count: 16 } },
    { dispatch: async () => ({ status: 'ok', effects: FX.CONFIRMED }) },
  );
  clearTimeout(missionTimer);
  const stallHost = {
    getBody: () => null,
    getMemoryStore: () => null,
    getWorldKey: () => 'local',
    stallThreshold: 3,
    localStalls: new Map(),
    failedClusters: new Map(),
    getFailedClusterEpoch: () => null,
    setFailedClusterEpoch: () => {},
  };
  return { ms, stallHost };
}

const makeStubSeg = (progress) => ({
  state: 'ok', effects: FX.UNKNOWN, api_calls: 1, stdout: '', stderr: '', returned: null, truncated: {}, progress,
});

async function fetchJobSurfaces(core, syncReceipt, desktopCompact) {
  const unackedPage = await core.call(
    'get_events',
    { after: 0, wait_s: 0 },
    { client: 'observer', receiptSource: 'observer', desktopCompact },
  );
  const unackedEvent = unackedPage.events.find((e) => e.type === 'job_finished' && e.job_id === syncReceipt.job_id);
  const queried = await core.call('status', { job_id: syncReceipt.job_id }, { client: 'caller', desktopCompact });
  assert.ok(unackedEvent, 'missing unacked job_finished event');
  assert.notEqual(unackedEvent.acked, true);
  return {
    unackedPage,
    surfaces: [['run_script', syncReceipt], ['get_events(unacked)', unackedEvent], ['status(job_id)', queried]],
  };
}

test('mission aggregation preserves exact counts for >8 and cross-segment overlap, and lower bounds for partial samples', async (t) => {
  const runner = new ScriptRunner();
  t.after(() => runner.close());

  // 1. Single real ScriptRunner leg: 12 unique coords + key-reordered duplicate + exact duplicate
  const leg1Coords = makeCoords(12, 1);
  const leg1 = await runner.start('return await mc.use({ via: "held" });', async () => ({
    status: 'unconfirmed',
    dispatch: 'sent',
    effects: FX.UNKNOWN,
    unconfirmed: [...leg1Coords.slice(0, 5), { z: 0, y: 64, x: 1 }, ...leg1Coords.slice(5), pos(12)],
    remaining: 4,
  })).done;
  assert.equal(leg1.effects, FX.UNKNOWN);
  assertUnconfirmedShape(leg1.progress, { sampleLen: 8, exactCount: 12, minCount: undefined, exact: true }, 'runner-leg1');

  // Single >8 leg through mission-stall-ledger must NOT drop 12 -> 8
  {
    const { ms, stallHost } = makeMissionMergeCtx();
    mergeMissionSegmentOutput(stallHost, ms, { playbook: 'gather', params: {} }, leg1);
    const agg = buildMissionAggregatedResult(ms, { state: 'error', returned: { status: 'escalate', reason: 'unconfirmed_effect' } });
    assert.equal(agg.effects, FX.UNKNOWN);
    assertUnconfirmedShape(agg.progress, { sampleLen: 8, exactCount: 12, minCount: undefined, exact: true }, 'mission-single');
  }

  // 2. Cross-segment overlap with full internal evidence: {1..12} U {10..14} = exact 14
  const leg2 = await runner.start('return await mc.use({ via: "held" });', async () => ({
    status: 'unconfirmed', dispatch: 'sent', effects: FX.UNKNOWN, unconfirmed: makeCoords(5, 10),
  })).done;
  {
    const { ms, stallHost } = makeMissionMergeCtx();
    mergeMissionSegmentOutput(stallHost, ms, { playbook: 'gather', params: {} }, leg1);
    mergeMissionSegmentOutput(stallHost, ms, { playbook: 'gather', params: {} }, leg2);
    const agg = buildMissionAggregatedResult(ms, { state: 'error', returned: null });
    assertUnconfirmedShape(agg.progress, { sampleLen: 8, exactCount: 14, minCount: undefined, exact: true }, 'mission-overlap-exact');
  }

  // 3. Partial seg 1 ([1..8], count 12) + exact seg 2 ([10..14]) -> lower bound 13, exact=false (NEVER 8 or 17)
  {
    const { ms, stallHost } = makeMissionMergeCtx();
    mergeMissionSegmentOutput(stallHost, ms, { playbook: 'gather', params: {} }, makeStubSeg({ unconfirmed: makeCoords(8, 1), unconfirmed_count: 12 }));
    mergeMissionSegmentOutput(stallHost, ms, { playbook: 'gather', params: {} }, makeStubSeg({ unconfirmed: makeCoords(5, 10), unconfirmed_count: 5 }));
    const agg = buildMissionAggregatedResult(ms, { state: 'error', returned: null });
    assertUnconfirmedShape(agg.progress, { sampleLen: 8, exactCount: undefined, minCount: 13, exact: false }, 'mission-partial-plus-exact');
  }

  // 4. Partial seg 1 ([1..8], count 12) + exact subset seg 2 ([1, 2]) -> exact 12
  {
    const { ms, stallHost } = makeMissionMergeCtx();
    mergeMissionSegmentOutput(stallHost, ms, { playbook: 'gather', params: {} }, makeStubSeg({ unconfirmed: makeCoords(8, 1), unconfirmed_count: 12 }));
    mergeMissionSegmentOutput(stallHost, ms, { playbook: 'gather', params: {} }, makeStubSeg({ unconfirmed: makeCoords(2, 1), unconfirmed_count: 2 }));
    const agg = buildMissionAggregatedResult(ms, { state: 'error', returned: null });
    assertUnconfirmedShape(agg.progress, { sampleLen: 8, exactCount: 12, minCount: undefined, exact: true }, 'mission-partial-subset');
  }

  // 5. Two partial segments ([1..8] count 12 + [5..12] count 15) -> lower bound 15, exact=false (NEVER 27)
  {
    const { ms, stallHost } = makeMissionMergeCtx();
    mergeMissionSegmentOutput(stallHost, ms, { playbook: 'gather', params: {} }, makeStubSeg({ unconfirmed: makeCoords(8, 1), unconfirmed_count: 12 }));
    mergeMissionSegmentOutput(stallHost, ms, { playbook: 'gather', params: {} }, makeStubSeg({ unconfirmed: makeCoords(8, 5), unconfirmed_count: 15 }));
    const agg = buildMissionAggregatedResult(ms, { state: 'error', returned: null });
    assertUnconfirmedShape(agg.progress, { sampleLen: 8, exactCount: undefined, minCount: 15, exact: false }, 'mission-two-partials');
  }
});

test('buildCompactBodyProgress, projectCompactReceipt, and summarizeProgressMetrics reconcile 0/8/>8/duplicate/detail+runner inputs', () => {
  // 0 items
  const zero = buildCompactBodyProgress({ effects: FX.CONFIRMED, unconfirmed: [] }, { remaining: 2 });
  assert.equal(zero.unconfirmed, undefined);
  assert.equal(zero.unconfirmed_count, undefined);
  assert.equal(zero.unconfirmed_min_count, undefined);
  assert.equal(zero.unconfirmed_count_exact, undefined);
  assert.equal(summarizeProgressMetrics(zero, { remaining: 2 }).unconfirmedCount, 0);

  // Exact 8, >8 (12), and duplicates (10 raw -> 5 unique with reordered keys)
  const cases = [
    ['exact-8', { effects: FX.UNKNOWN, unconfirmed: makeCoords(8, 1) }, null, { sampleLen: 8, exactCount: 8, minCount: undefined, exact: true }, 8],
    ['exact-12', { effects: FX.UNKNOWN, unconfirmed: makeCoords(12, 1) }, null, { sampleLen: 8, exactCount: 12, minCount: undefined, exact: true }, 12],
    ['dedup-5', { effects: FX.UNKNOWN, unconfirmed: [pos(1), { z: 0, y: 64, x: 1 }, pos(2), pos(2), pos(3), pos(3), pos(4), pos(4), pos(5), pos(5)] }, null, { sampleLen: 5, exactCount: 5, minCount: undefined, exact: true }, 5],
    ['detail-none+runner-12', { effects: FX.UNKNOWN, reason: 'write_fence' }, { confirmed: { placed: 3 }, first_blocker: { id: 'mc.use', status: 'unconfirmed' }, unconfirmed: makeCoords(8, 1), unconfirmed_count: 12 }, { sampleLen: 8, exactCount: 12, minCount: undefined, exact: true }, 12],
    ['detail-empty+runner-10', { effects: FX.UNKNOWN, unconfirmed: [] }, { unconfirmed: makeCoords(8, 1), unconfirmed_count: 10 }, { sampleLen: 8, exactCount: 10, minCount: undefined, exact: true }, 10],
    ['detail-4+runner-full-10', { effects: FX.UNKNOWN, unconfirmed: makeCoords(4, 9) }, { unconfirmed: makeCoords(10, 1), unconfirmed_count: 10 }, { sampleLen: 8, exactCount: 12, minCount: undefined, exact: true }, 12],
    ['detail-3+runner-partial-10', { effects: FX.UNKNOWN, unconfirmed: makeCoords(3, 9) }, { unconfirmed: makeCoords(8, 1), unconfirmed_count: 10 }, { sampleLen: 8, exactCount: undefined, minCount: 11, exact: false }, 11],
    ['detail-bounded-10+runner-partial-12', { effects: FX.UNKNOWN, unconfirmed: { count: 10, sample: makeCoords(4, 1) } }, { unconfirmed: makeCoords(8, 1), unconfirmed_count: 12 }, { sampleLen: 8, exactCount: undefined, minCount: 12, exact: false }, 12],
  ];
  for (const [name, detail, runnerProg, expectedShape, expectedMetric] of cases) {
    const bp = buildCompactBodyProgress(detail, runnerProg);
    assertUnconfirmedShape(bp, expectedShape, name);
    assert.equal(summarizeProgressMetrics(bp, runnerProg).unconfirmedCount, expectedMetric, name);
    const compact = projectCompactReceipt({ state: 'error', effects: FX.UNKNOWN, body_progress: bp }, true, []);
    assertUnconfirmedShape(compact.body_progress, expectedShape, `${name}:compact`);
  }
});

test('DaemonCore delivers consistent 0/8/>8 unconfirmed counts across run_script, unacked/acked get_events, status, queue pause, fence, and metrics', async (t) => {
  for (const desktopCompact of [false, true]) {
    const label = desktopCompact ? 'compact' : 'full';
    const { body, core } = await makeDaemon(t, { desktopCompact });
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    t.after(() => release.resolve());

    let digCalls = 0;
    let fencedCellAttempts = 0;
    let queuedJobRan = false;
    body.execute = async (id, args) => {
      if (id === 'mc.dig') {
        digCalls++;
        if (args?.pos?.x === 1 && digCalls > 1) fencedCellAttempts++;
        if (digCalls === 1) {
          entered.resolve();
          await release.promise;
          return { status: 'partial', dispatch: 'sent', effects: FX.UNKNOWN, broken: 2, unconfirmed: makeCoords(10, 1), remaining: 4 };
        }
        throw new ContractError(E.UNCONFIRMED_EFFECT, 'batch tail unconfirmed', {
          details: { dispatch: 'inDoubt', effects: FX.UNKNOWN, pos: pos(11), unconfirmed: makeCoords(4, 9), remaining: 2 },
        });
      }
      if (id === 'mc.say') {
        queuedJobRan = true;
        return { sent: true, effects: FX.CONFIRMED };
      }
      return { status: 'ok', effects: FX.CONFIRMED };
    };

    const runPromise = core.call('run_script', {
      request_id: `batch-exact-${label}`,
      code: [
        'await mc.dig({ pos: { x: 1, y: 64, z: 0 } });',
        'let fencedErr = null;',
        'try { await mc.dig({ pos: { x: 1, y: 64, z: 0 } }); } catch (e) { fencedErr = e.code; }',
        'if (fencedErr !== "UNCONFIRMED_EFFECT") throw new Error("expected cell write fence");',
        'await mc.dig({ pos: { x: 11, y: 64, z: 0 } });',
      ].join('\n'),
    }, { client: 'caller', desktopCompact });
    await entered.promise;

    const queued = await core.call('run_script', {
      request_id: `queued-after-${label}`,
      code: 'await mc.say({ text: "should not run" });',
    }, { client: 'caller', desktopCompact });
    assert.equal(queued.state, 'queued', label);

    release.resolve();
    const syncReceipt = await runPromise;
    assert.equal(digCalls, 2, `${label}: fenced cell retry must not reach body`);
    assert.equal(fencedCellAttempts, 0, label);

    const { unackedPage, surfaces } = await fetchJobSurfaces(core, syncReceipt, desktopCompact);
    for (const [surface, r] of surfaces) {
      const tag = `${label}:${surface}`;
      assert.equal(r.effects, FX.UNKNOWN, tag);
      assert.equal(classifyReceipt(r).isUnknown, true, tag);
      assertUnconfirmedShape(r.body_progress, { sampleLen: 8, exactCount: 12, minCount: undefined, exact: true, samplePrefix: makeCoords(8, 1) }, tag);
      assert.deepEqual(r.body_progress.confirmed, { broken: 2 }, tag);
      assert.equal(r.body_progress.remaining, 2, tag);
      const blocker = r.body_progress.first_blocker ?? JSON.parse(String(r.stderr).trim().split('\n')[0]);
      assert.equal(blocker.id, 'mc.dig', tag);
      assertNoInternalFields(r, tag);
    }

    // Acknowledged deduplicated event (delivered auto-ack & explicit ack_job_id/ack_final_seq)
    const deliveredRef = [{ daemon_instance_id: syncReceipt.daemon_instance_id, job_id: syncReceipt.job_id, final_event_seq: syncReceipt.final_event_seq }];
    const autoAckPage = await core.call('get_events', { after: 0, wait_s: 0 }, { client: 'caller', delivered: deliveredRef, desktopCompact });
    const explicitAckPage = await core.call(
      'get_events',
      { after: 0, wait_s: 0, ack_job_id: syncReceipt.job_id, ack_final_seq: syncReceipt.final_event_seq },
      { client: 'explicit-reader', receiptSource: 'explicit-reader', desktopCompact },
    );
    for (const [ackLabel, page] of [['autoAck', autoAckPage], ['explicitAck', explicitAckPage]]) {
      const ev = page.events.find((e) => e.type === 'job_finished' && e.job_id === syncReceipt.job_id);
      assert.ok(ev, `${label}:${ackLabel}`);
      assert.equal(ev.acked, true, `${label}:${ackLabel}`);
      assert.equal(ev.returned, undefined, `${label}:${ackLabel}`);
      assert.equal(ev.stderr, undefined, `${label}:${ackLabel}`);
      assert.equal(ev.effects, FX.UNKNOWN, `${label}:${ackLabel}`);
      assertUnconfirmedShape(ev.body_progress, { sampleLen: 8, exactCount: 12, minCount: undefined, exact: true }, `${label}:${ackLabel}`);
    }

    const sysStatus = await core.call('status', { metrics: true }, { client: 'caller', desktopCompact });
    assert.equal(sysStatus.queue_paused, true, label);
    assert.equal(sysStatus.queue_len, 1, label);
    assert.equal(queuedJobRan, false, label);
    assert.equal(unackedPage.events.some((e) => e.type === 'queue_paused' && e.reason === 'unknown_effects'), true, label);
    assert.equal(sysStatus.metrics.smoothness.progress_reports.unconfirmed_coord_reports, 12, label);
  }
});

test('DaemonCore preserves lower-bound uncertainty and MissionSupervisor >8 exact counts across all delivery surfaces', async (t) => {
  // 1. Lower-bound uncertainty when partial runner overlaps detail
  for (const desktopCompact of [false, true]) {
    const label = desktopCompact ? 'compact' : 'full';
    const partialRunner = {
      start(_code, dispatch) {
        const done = (async () => {
          try { await dispatch('mc.use', { via: 'held' }, {}); } catch { /* captured in lastWriteError */ }
          const result = {
            state: 'error', effects: FX.UNKNOWN,
            error: { code: E.UNCONFIRMED_EFFECT, message: 'partial batch', hint: 'inspect' },
            elapsed_ms: 5, api_calls: 1, stdout: '',
            stderr: JSON.stringify({ id: 'mc.use', status: 'unconfirmed', effects: FX.UNKNOWN }),
            returned: null, truncated: {},
          };
          return Object.defineProperties(result, {
            progress: { value: { confirmed: { placed: 1 }, first_blocker: { id: 'mc.use', status: 'unconfirmed' }, unconfirmed: makeCoords(8, 1), unconfirmed_count: 10 } },
            compactEligible: { value: false },
            stderrRows: { value: [{ id: 'mc.use', status: 'unconfirmed', effects: FX.UNKNOWN }] },
          });
        })();
        return { done, stop: () => done };
      },
    };
    const { body, core } = await makeDaemon(t, { desktopCompact, runner: partialRunner });
    body.execute = () => {
      throw new ContractError(E.UNCONFIRMED_EFFECT, 'detail unconfirmed', {
        details: { dispatch: 'inDoubt', effects: FX.UNKNOWN, unconfirmed: makeCoords(3, 9) },
      });
    };

    const syncReceipt = await core.call('run_script', { request_id: `partial-${label}`, code: 'await mc.use({ via: "held" });' }, { client: 'caller', desktopCompact });
    const { surfaces } = await fetchJobSurfaces(core, syncReceipt, desktopCompact);
    for (const [surface, r] of surfaces) {
      assert.equal(r.effects, FX.UNKNOWN, `${label}:${surface}`);
      assertUnconfirmedShape(r.body_progress, { sampleLen: 8, exactCount: undefined, minCount: 11, exact: false }, `${label}:${surface}`);
      assertNoInternalFields(r, `${label}:${surface}`);
    }
    const ackPage = await core.call('get_events', { after: 0, wait_s: 0 }, {
      client: 'caller',
      delivered: [{ daemon_instance_id: syncReceipt.daemon_instance_id, job_id: syncReceipt.job_id, final_event_seq: syncReceipt.final_event_seq }],
      desktopCompact,
    });
    const ackEv = ackPage.events.find((e) => e.type === 'job_finished' && e.job_id === syncReceipt.job_id);
    assert.equal(ackEv.acked, true, label);
    assert.equal(ackEv.stderr, undefined, label);
    assertUnconfirmedShape(ackEv.body_progress, { sampleLen: 8, exactCount: undefined, minCount: 11, exact: false }, `${label}:acked`);
    const sysStatus = await core.call('status', { metrics: true }, { client: 'caller', desktopCompact });
    assert.equal(sysStatus.metrics.smoothness.progress_reports.unconfirmed_coord_reports, 11, label);
  }

  // 2. Real MissionSupervisor playbook run (>8 unconfirmed in gather dirt) + exact 8 boundary in DaemonCore
  for (const [count, desktopCompact] of [[12, false], [12, true], [8, true]]) {
    const label = `playbook-${count}-${desktopCompact ? 'compact' : 'full'}`;
    const { body, core } = await makeDaemon(t, { desktopCompact, bodyOpts: { inventory: { dirt: 0 } } });
    body.setBlock(pos(1, 64, 0), 'dirt');
    let digCalls = 0;
    const origExec = body.execute.bind(body);
    body.execute = async (id, args, ctx) => {
      if (id === 'mc.dig') {
        digCalls++;
        return { status: 'unconfirmed', dispatch: 'sent', effects: FX.UNKNOWN, unconfirmed: makeCoords(count, 1), remaining: 4 };
      }
      return origExec(id, args, ctx);
    };
    const syncReceipt = await core.call('run_script', {
      request_id: label,
      playbook: 'gather',
      params: { item: 'dirt', count: 4 },
    }, { client: 'caller', desktopCompact });
    assert.equal(digCalls, 1, label);
    const { surfaces } = await fetchJobSurfaces(core, syncReceipt, desktopCompact);
    for (const [surface, r] of surfaces) {
      assert.equal(r.effects, FX.UNKNOWN, `${label}:${surface}`);
      assert.equal(classifyReceipt(r).isUnknown, true, `${label}:${surface}`);
      assertUnconfirmedShape(r.body_progress, { sampleLen: 8, exactCount: count, minCount: undefined, exact: true }, `${label}:${surface}`);
      assertNoInternalFields(r, `${label}:${surface}`);
    }
    const sysStatus = await core.call('status', { metrics: true }, { client: 'caller', desktopCompact });
    assert.equal(sysStatus.metrics.smoothness.progress_reports.unconfirmed_coord_reports, count, label);
  }
});

test('classifyReceipt, ScriptRunner, and PlanRunner stay in parity with hasUnconfirmedEvidence across count/min_count/empty summaries', async (t) => {
  const parityCases = [
    ['empty-arr+count', { status: 'ok', effects: FX.CONFIRMED, unconfirmed: [], unconfirmed_count: 3 }, true],
    ['min-count-only', { status: 'ok', effects: FX.CONFIRMED, unconfirmed_min_count: 3 }, true],
    ['empty-bounded-summary', { status: 'ok', effects: FX.CONFIRMED, unconfirmed: { count: 0, sample: [] } }, false],
    ['nonzero-bounded-count', { status: 'ok', effects: FX.CONFIRMED, unconfirmed: { count: 2, sample: [] } }, true],
    ['nonzero-bounded-min', { status: 'ok', effects: FX.CONFIRMED, unconfirmed: { min_count: 2 } }, true],
    ['zero-bounded-count', { status: 'ok', effects: FX.CONFIRMED, unconfirmed: { count: 0 } }, false],
    ['coord-with-count-0', { status: 'ok', effects: FX.CONFIRMED, unconfirmed: { x: 1, y: 64, z: 0, count: 0 } }, true],
    ['empty-array', { status: 'ok', effects: FX.CONFIRMED, unconfirmed: [] }, false],
    ['null-only-array', { status: 'ok', effects: FX.CONFIRMED, unconfirmed: [null] }, false],
  ];
  for (const [label, receipt, expectedUnknown] of parityCases) {
    assert.equal(hasUnconfirmedEvidence(receipt), expectedUnknown, `hasUnconfirmedEvidence:${label}`);
    assert.equal(classifyReceipt(receipt).isUnknown, expectedUnknown, `classifyReceipt:${label}`);
    assert.equal(classifyDiagnosticRow({ id: 'mc.dig', ...receipt }), expectedUnknown ? 'hard' : 'clean', `diagRow:${label}`);
  }

  // ScriptRunner: preserves unconfirmed_count/unconfirmed_min_count on rows and avoids false-hard/false-unknown on empty summary.
  const runner = new ScriptRunner();
  t.after(() => runner.close());
  const countRes = await runner.start(
    'await mc.dig({ pos: { x: 1, y: 64, z: 0 } });',
    async () => ({ status: 'blocked', dispatch: 'notSent', effects: FX.CONFIRMED, unconfirmed: [], unconfirmed_count: 3 }),
  ).done;
  assert.equal(countRes.effects, FX.UNKNOWN);
  assert.equal(countRes.progress.unconfirmed_count, 3);
  assert.equal(countRes.stderrRows.some((r) => typeof r === 'object' && r.unconfirmed_count === 3), true);

  let moveCalls = 0;
  const emptySummaryMove = await runner.start(
    'await mc.move({ to: { x: 2, y: 64, z: 0 } }); await mc.move({ to: { x: 2, y: 64, z: 0 } });',
    async () => (++moveCalls === 1
      ? { status: 'blocked', dispatch: 'notSent', effects: FX.CONFIRMED, reason: 'blocked', unconfirmed: { count: 0, sample: [] } }
      : { status: 'ok', reached: true, effects: FX.CONFIRMED }),
  ).done;
  assert.equal(emptySummaryMove.effects, FX.CONFIRMED);
  assert.equal(emptySummaryMove.progress?.unconfirmed_count, undefined);

  // PlanRunner: empty bounded summary stays clean; unconfirmed_min_count without array blocks clean verification.
  const makeStubRunner = (extra) => ({
    start() {
      const done = Promise.resolve({
        state: 'ok', effects: FX.CONFIRMED, elapsed_ms: 1, api_calls: 0,
        stdout: '', stderr: '', returned: { ok: true }, truncated: {}, ...extra,
      });
      return { done, stop: () => done };
    },
  });
  for (const [label, extra, expectedPlanState] of [
    ['empty-bounded-summary', { unconfirmed: { count: 0, sample: [] } }, 'completed'],
    ['min-count-only', { unconfirmed_min_count: 3 }, 'needs_attention'],
  ]) {
    const { core } = await makeDaemon(t, { runner: makeStubRunner(extra) });
    const receipt = await core.call('run_script', {
      request_id: `plan-${label}`,
      pipeline: { op: 'start', steps: [{ id: 's1', code: 'return { ok: true };', expect: { item: 'cobblestone', min: 1 } }], silent: true },
    }, { client: 'caller' });
    assert.equal(receipt.plan_state, expectedPlanState, `PlanRunner:${label}`);
  }
});
