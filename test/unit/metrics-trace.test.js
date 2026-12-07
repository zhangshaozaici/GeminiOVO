import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import {
  DaemonCore, EventLog, FlightRecorder, MetricsTracker, PrivateHttpServer, RollingStats,
  RuntimeStateTracker, compareMetricsSnapshots, computeDiagnosis, estimateTokens, estimateTokensFromSizes,
  renderMetricsReport, sanitizeTraceDetail,
} from '../../dist/daemon/index.js';
import { DaemonClient, StdioMcpBridge, lineTransport } from '../../dist/bridge/index.js';
import { createMineflayerDriver } from '../../dist/body/index.js';
import { FakeBodyAdapter } from '../../dist-test/fake-body-adapter.js';
import { SCRIPT_CAPABILITIES } from '../../dist/contracts/index.js';
import { exportIncidentBundle, filterTraceEvents, formatTraceLine, parseDurationMs, parseLogsArgs, parseTraceLines } from '../../scripts/logs-inspect.mjs';
import { runMetricsCli, validateSaveLabel } from '../../scripts/metrics-report.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const LOGS_SCRIPT = resolve(ROOT, 'scripts/logs-inspect.mjs');

function makeTempDir(t, prefix = 'gemini-ovo-trace-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function createMetricsBridgeRig(t, { body = new FakeBodyAdapter({ inventory: { oak_planks: 4 } }), secret = 'm'.repeat(64), desktopCompact = false, syncWaitMs, metricsPath = null } = {}) {
  const core = new DaemonCore({ body, tracePath: null, ...(syncWaitMs !== undefined ? { syncWaitMs } : {}), ...(metricsPath ? { metricsPath } : {}) });
  const server = await new PrivateHttpServer({ core, secret, port: 0 }).listen();
  const input = new PassThrough(), output = new PassThrough(), decoder = createInterface({ input: output }), pending = new Map();
  let rpcId = 0;
  decoder.on('line', (line) => { const f = JSON.parse(line); pending.get(f.id)?.(f); pending.delete(f.id); });
  const request = (method, params) => new Promise((res) => { const id = ++rpcId; pending.set(id, res); input.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); });
  const client = new DaemonClient({ port: server.port, secret, desktopCompact });
  const bridge = new StdioMcpBridge({ client, desktopCompact }).start(lineTransport(input, output));
  t.after(async () => { await bridge.close(); decoder.close(); input.destroy(); output.destroy(); await server.close(); await core.close(); });
  return { body, core, server, client, bridge, input, request };
}

// --- Existing 6 FlightRecorder & logs-inspect tests (preserved intact) ---

test('FlightRecorder defaults tracePath to null (zero disk writes) while retaining in-memory ring', async (t) => {
  const dir = makeTempDir(t);
  const recorder = new FlightRecorder({ recentCapacity: 3, getEpoch: () => 2 });
  assert.equal(recorder.tracePath, null);

  for (let i = 1; i <= 5; i++) {
    recorder.record({ cat: 'rpc', event: `step_${i}`, ok: true, ms: i * 10 });
  }
  await recorder.close();

  const recent = recorder.recent(10);
  assert.equal(recent.length, 3);
  assert.deepEqual(recent.map((e) => e.event), ['step_3', 'step_4', 'step_5']);
  assert.equal(recent[0].epoch, 2);
  assert.deepEqual(readdirSync(dir), []);

  const core = new DaemonCore({ body: new FakeBodyAdapter() });
  t.after(() => core.close());
  assert.equal(core.trace.tracePath, null);
});

test('FlightRecorder scrubs secrets, Bearer tokens, scan grids, and enforces <= 2 KiB detail budget', () => {
  const fakeHexSecret = 'a'.repeat(64);
  const detail = sanitizeTraceDetail({
    daemon_key: fakeHexSecret,
    authorization: 'Bearer super-secret.jwt.token',
    nested: { apiToken: 'xyz', note: `leaked ${fakeHexSecret} and Bearer abc123` },
    grid: Array.from({ length: 24 }, () => '........................'),
    blocks: Array.from({ length: 64 }, (_, i) => ({ x: i, y: 64, z: 0, block: 'stone' })),
    okField: 'preserved',
  });

  assert.equal(detail.daemon_key, '[REDACTED]');
  assert.equal(detail.authorization, '[REDACTED]');
  assert.equal(detail.nested.apiToken, '[REDACTED]');
  assert.ok(!detail.nested.note.includes(fakeHexSecret));
  assert.ok(!detail.nested.note.includes('abc123'));
  assert.ok(detail.nested.note.includes('[REDACTED_SECRET]'));
  assert.ok(detail.nested.note.includes('Bearer [REDACTED]'));
  assert.equal(detail.grid, '[OMITTED:24]');
  assert.equal(detail.blocks, '[OMITTED:64]');
  assert.equal(detail.okField, 'preserved');

  const huge = sanitizeTraceDetail({
    a: 'x'.repeat(500),
    b: 'y'.repeat(500),
    c: 'z'.repeat(500),
    d: 'w'.repeat(500),
    e: 'v'.repeat(500),
    f: 'u'.repeat(500),
  });
  assert.equal(huge._truncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify(huge), 'utf8') <= 2048);
});

test('FlightRecorder urgent flush writes death/write_fence/effects:unknown synchronously before timer fires', async (t) => {
  const dir = makeTempDir(t);
  const tracePath = join(dir, 'nested', 'trace.ndjson');
  const recorder = new FlightRecorder({
    tracePath,
    flushIntervalMs: 60_000,
    batchSize: 1000,
  });
  t.after(() => recorder.close());

  recorder.record({ cat: 'rpc', event: 'mc.observe', ok: true, ms: 5 });
  assert.equal(existsSync(tracePath), false);

  recorder.record({
    cat: 'txn',
    event: 'mc.dig',
    level: 'error',
    ok: false,
    reason: 'write_fence',
    detail: { effects: 'unknown' },
  });
  assert.equal(existsSync(tracePath), true);
  const lines = parseTraceLines(readFileSync(tracePath, 'utf8'));
  assert.equal(lines.length, 2);
  assert.equal(lines[0].event, 'mc.observe');
  assert.equal(lines[1].reason, 'write_fence');
  assert.equal(lines[1].detail.effects, 'unknown');
});

test('FlightRecorder rotates cleanly under concurrent writes and releases Windows handles', async (t) => {
  const dir = makeTempDir(t);
  const tracePath = join(dir, 'trace.ndjson');
  const recorder = new FlightRecorder({
    tracePath,
    flushIntervalMs: 5,
    batchSize: 8,
    maxBytes: 1200,
    keepBackups: 3,
  });

  const flushes = [];
  for (let i = 0; i < 120; i++) {
    recorder.record({
      cat: 'rpc',
      event: `op_${i}`,
      job_id: `job-${Math.floor(i / 10)}`,
      ms: i,
      ok: i % 15 !== 0,
      reason: i % 15 === 0 ? 'blocked' : null,
      detail: { seq: i, payload: `entry-${i}` },
    });
    if (i % 7 === 0) flushes.push(recorder.flush());
  }
  await Promise.all(flushes);
  await recorder.close();

  const files = readdirSync(dir).filter((f) => f.startsWith('trace.ndjson')).sort();
  assert.ok(files.includes('trace.ndjson.1'), `expected rotated .1 backup, got ${files.join(', ')}`);
  assert.ok(!files.includes('trace.ndjson.4'), `keepBackups=3 must prune .4, got ${files.join(', ')}`);

  let totalParsed = 0;
  for (const name of files) {
    const raw = readFileSync(join(dir, name), 'utf8').trim();
    if (!raw) continue;
    for (const line of raw.split(/\r?\n/)) {
      const parsed = JSON.parse(line);
      assert.equal(parsed.cat, 'rpc');
      totalParsed++;
    }
  }
  assert.ok(totalParsed > 0);

  rmSync(dir, { recursive: true, force: true });
  assert.equal(existsSync(dir), false);
});

test('DaemonCore writes causal timeline to isolated tracePath and logs-inspect CLI formats it cleanly', async (t) => {
  const dir = makeTempDir(t);
  const tracePath = join(dir, 'trace.ndjson');
  const metricsPath = join(dir, 'metrics.json');
  const incidentPath = join(dir, 'incident.json');
  const body = new FakeBodyAdapter();

  const core = new DaemonCore({
    body,
    profiles: ['local'],
    tracePath,
    metricsPath,
    syncWaitMs: 4000,
  });
  t.after(() => core.close());

  await core.call('connect', { profile: 'local' });
  const runRes = await core.call('run_script', {
    request_id: 'trace-req-1',
    code: 'await mc.observe({ what: "state" }); await mc.move({ to: { x: 2, y: 64, z: 0 } }); return { done: true };',
  });
  assert.equal(runRes.state, 'ok');
  const jobId = runRes.job_id;
  assert.ok(typeof jobId === 'string' && jobId.length > 0);

  await core.call('disconnect', {});
  await core.close();

  const events = parseTraceLines(readFileSync(tracePath, 'utf8'));
  const tags = events.map((e) => `${e.cat}.${e.event}`);
  assert.ok(tags.includes('conn.connect'), `expected conn.connect in ${tags.join(', ')}`);
  assert.ok(tags.includes('mcp.run_script'), `expected mcp.run_script in ${tags.join(', ')}`);
  assert.ok(tags.includes('rpc.mc.observe'), `expected rpc.mc.observe in ${tags.join(', ')}`);
  assert.ok(tags.includes('nav.mc.move'), `expected nav.mc.move in ${tags.join(', ')}`);
  assert.ok(tags.includes('queue.job_finished'), `expected queue.job_finished in ${tags.join(', ')}`);
  assert.ok(tags.includes('conn.disconnect'), `expected conn.disconnect in ${tags.join(', ')}`);

  const tailRes = spawnSync(process.execPath, [LOGS_SCRIPT, '--file', tracePath, '--tail', '20'], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  assert.equal(tailRes.status, 0, tailRes.stderr);
  assert.match(tailRes.stdout, /conn\.connect/);
  assert.match(tailRes.stdout, /nav\.mc\.move/);

  const jobRes = spawnSync(process.execPath, [LOGS_SCRIPT, '--file', tracePath, '--job', jobId.slice(0, 8)], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  assert.equal(jobRes.status, 0, jobRes.stderr);
  assert.match(jobRes.stdout, /rpc\.mc\.observe/);
  assert.match(jobRes.stdout, /queue\.job_finished/);
  assert.doesNotMatch(jobRes.stdout, /conn\.connect/);

  const expRes = spawnSync(
    process.execPath,
    [LOGS_SCRIPT, '--file', tracePath, '--metrics', metricsPath, '--export-incident', incidentPath],
    { cwd: ROOT, encoding: 'utf8' },
  );
  assert.equal(expRes.status, 0, expRes.stderr);
  const bundle = JSON.parse(readFileSync(incidentPath, 'utf8'));
  assert.equal(bundle.totalEvents, events.length);
  assert.ok(bundle.recentTimeline.length >= 5);
});

test('logs-inspect helpers parse durations, filter anomalies, ignore corrupt lines, and redact metrics export', (t) => {
  const dir = makeTempDir(t);
  const tracePath = join(dir, 'trace.ndjson');
  const metricsPath = join(dir, 'metrics.json');
  const outPath = join(dir, 'bundle.json');

  assert.equal(parseDurationMs('30s'), 30_000);
  assert.equal(parseDurationMs('10m'), 600_000);
  assert.equal(parseDurationMs('2h'), 7_200_000);
  assert.throws(() => parseDurationMs('invalid'));

  const parsedArgs = parseLogsArgs(['--tail', '15', '--errors', '--job', 'abc123', '--since', '10m']);
  assert.equal(parsedArgs.tail, 15);
  assert.equal(parsedArgs.errors, true);
  assert.equal(parsedArgs.job, 'abc123');
  assert.equal(parsedArgs.sinceMs, 600_000);

  const now = Date.parse('2026-12-04T08:00:00.000Z');
  const sample = [
    JSON.stringify({ ts: '2026-12-04T07:40:00.000Z', level: 'info', epoch: 1, job_id: 'job-old-1111', plan_id: null, cat: 'rpc', event: 'mc.observe', ms: 4, ok: true, reason: null, detail: null }),
    JSON.stringify({ ts: '2026-12-04T07:55:00.000Z', level: 'info', epoch: 1, job_id: 'job-cur-2222', plan_id: null, cat: 'nav', event: 'mc.move', ms: 120, ok: true, reason: null, detail: { sub: 'safe:to' } }),
    JSON.stringify({ ts: '2026-12-04T07:58:00.000Z', level: 'error', epoch: 1, job_id: 'job-cur-2222', plan_id: null, cat: 'txn', event: 'mc.dig', ms: 420, ok: false, reason: 'write_fence', detail: { effects: 'unknown' } }),
    '{"truncated-json-line":',
  ].join('\n');
  writeFileSync(tracePath, sample, 'utf8');
  writeFileSync(metricsPath, JSON.stringify({ calls: 3, daemonKey: 'b'.repeat(64), note: 'Bearer tok999' }), 'utf8');

  const events = parseTraceLines(sample);
  assert.equal(events.length, 3);

  const recentOnly = filterTraceEvents(events, { sinceMs: 600_000, nowMs: now });
  assert.equal(recentOnly.length, 2);

  const errorsOnly = filterTraceEvents(events, { errors: true, nowMs: now });
  assert.equal(errorsOnly.length, 1);
  assert.equal(errorsOnly[0].reason, 'write_fence');

  const formatted = formatTraceLine(errorsOnly[0]);
  assert.match(formatted, /^07:58:00\.000 \[ERR \] \[job-cur-\] txn\.mc\.dig ep=1 420ms fail reason=write_fence effects=unknown$/);

  const bundle = exportIncidentBundle({ traceFile: tracePath, metricsFile: metricsPath, outPath, nowMs: now });
  assert.equal(bundle.incidentCount, 1);
  assert.equal(bundle.metrics.daemonKey, '[REDACTED]');
  assert.equal(bundle.metrics.note, 'Bearer [REDACTED]');
});

// --- MetricsTracker, MetricsReport, RuntimeStateTracker, EventLog & CLI tests ---

test('estimateTokens, RollingStats, RuntimeStateTracker delta savings, and EventLog fold counters', () => {
  assert.deepEqual([estimateTokens(''), estimateTokens('abcd'), estimateTokens('你好ab')], [0, 1, 3]);
  const tracker = new MetricsTracker();
  assert.equal(tracker.snapshot().tokens_and_payload.est_total_tokens, 0);

  const stats = new RollingStats(100);
  for (let i = 1; i <= 120; i++) stats.record(i, i % 40 === 0);
  const s = stats.summary();
  assert.deepEqual([s.calls, s.errors, s.max_ms, s.p50_ms, s.p95_ms], [120, 3, 120, 70, 115]);

  tracker.recordToolCall({ name: 'say', requestChars: 12, responseChars: 12, requestTokens: 5, responseTokens: 3, durationMs: 14 });
  tracker.recordJob({ synced: true, elapsedMs: 120, apiCalls: 2, state: 'ok' });
  tracker.recordJob({ synced: false, elapsedMs: 26000, apiCalls: 5, state: 'ok' });
  const snap = tracker.snapshot();
  assert.deepEqual([snap.tokens_and_payload.est_total_tokens, snap.smoothness.scripts.sync_hit_rate, snap.smoothness.scripts.async_overflow], [8, 50, 1]);
  assert.match(snap.token_estimation_note, /Antigravity/);

  const stateTracker = new RuntimeStateTracker();
  const state = { position: { x: 1, y: 64, z: 2 }, vitals: { health: 20, food: 20 }, inventory: Object.fromEntries(Array.from({ length: 24 }, (_, i) => [`item_${i}`, i + 1])), effects: [], nearby: [], active_job: null };
  stateTracker.render(state);
  assert.equal(stateTracker.lastRenderStats.savedChars, 0);
  stateTracker.render(state, { baseRev: 1 });
  assert.ok(stateTracker.lastRenderStats.savedChars > stateTracker.lastRenderStats.fullChars * 0.5);

  let now = 1000;
  const log = new EventLog({ foldMs: 1500, clock: () => now });
  log.append('low_food', { text: 'hungry' }, { noise: true, foldKey: 'food' });
  now += 200;
  log.append('low_food', { text: 'hungry' }, { noise: true, foldKey: 'food' });
  log.append('query', { text: 'hi' });
  assert.deepEqual(log.stats(), { appended: 3, folded: 1, dropped: 0, retained: 2 });
});

test('payload counters, phase timings, capability errors, receipt idempotency, and privacy hygiene', () => {
  const m = new MetricsTracker();
  m.recordJob({ truncated: { stderr_chars: 21, returned_chars: 3 } });
  m.recordRuntimeRender({ fullChars: 100, emittedChars: 60 });
  const old = m.snapshot().tokens_and_payload;
  assert.deepEqual(old.runtime_state, { renders: 1, full_chars: 100, raw_chars: 100, projected_chars: 100, emitted_chars: 60, saved_chars: 40, saved_pct: 40, full_render_reasons: {} });
  for (const k of ['stderr_emitted_chars', 'returned_chars_sent', 'job_finished_first_chars', 'job_finished_dup_chars', 'job_finished_auto_acked_chars', 'job_finished_dedup_saved_chars']) assert.equal(old[k], 0);

  m.recordJob({ stderrEmittedChars: 9, returnedCharsSent: 5 });
  m.recordJob({ stderr_emitted_chars: 2, returned_chars_sent: 6 });
  m.recordJobFinishedDelivery({ chars: 25 });
  m.recordJobFinishedDelivery({ chars: 7, duplicate: true });
  m.recordJobFinishedDelivery({ chars: 4, duplicate: true, autoAcked: true, savedChars: 21 });
  for (const fullReason of ['epoch', 'epoch', 'gap']) m.recordRuntimeRender({ rawChars: 80, projectedChars: 50, fullChars: 60, emittedChars: 50, fullReason });
  const payload = m.snapshot().tokens_and_payload;
  assert.deepEqual(payload.script_truncations, { stdout_chars: 0, stderr_chars: 21, returned_chars: 3 });
  assert.deepEqual([payload.stderr_emitted_chars, payload.returned_chars_sent, payload.job_finished_first_chars, payload.job_finished_dup_chars, payload.job_finished_auto_acked_chars, payload.job_finished_dedup_saved_chars], [11, 11, 25, 11, 4, 21]);
  assert.deepEqual(payload.runtime_state, { renders: 4, full_chars: 280, raw_chars: 340, projected_chars: 250, emitted_chars: 210, saved_chars: 70, saved_pct: 25, full_render_reasons: { epoch: 2, gap: 1 } });
  assert.deepEqual(old.runtime_state.full_render_reasons, {});

  const p = new MetricsTracker();
  p.recordCapability({ id: 'mc.place', confirmMs: 100, durationMs: 100 });
  assert.deepEqual([p.snapshot().smoothness.placement_confirm.calls, p.snapshot().smoothness.phases.place_confirm_ms.calls, p.snapshot().capability_errors], [1, 0, {}]);
  p.recordJob({ phases: { fork_to_ready_ms: 20, first_rpc_ms: 13, action_gap_ms: 0 } });
  p.recordCapability({ id: 'mc.place', errorCode: 'TIMEOUT', phases: { place_pose_ms: 5, place_walk_ms: 30, place_confirm_ms: 12 } });
  p.recordCapability({ id: 'mc.place', errorCode: 'TIMEOUT' });
  p.recordCapability({ id: 'mc.place', errorCode: 'OUT_OF_REACH' });
  p.recordCapability({ id: 'mc.dig', errorCode: 'TIMEOUT' });
  p.recordPhaseTiming('action_gap_ms', 8);
  for (const ms of [undefined, null, -1, NaN, Infinity]) p.recordPhaseTiming('first_rpc_ms', ms);
  const pSnap = p.snapshot();
  assert.deepEqual(pSnap.capability_errors, { 'mc.place': { TIMEOUT: 2, OUT_OF_REACH: 1 }, 'mc.dig': { TIMEOUT: 1 } });
  assert.deepEqual(pSnap.error_codes, { TIMEOUT: 3, OUT_OF_REACH: 1 });
  assert.equal(pSnap.smoothness.capabilities['mc.place'].errors, 3);
  assert.deepEqual(Object.fromEntries(Object.entries(pSnap.smoothness.phases).map(([k, s]) => [k, [s.calls, s.avg_ms, s.p95_ms]])), {
    fork_to_ready_ms: [1, 20, 20], first_rpc_ms: [1, 13, 13], action_gap_ms: [2, 4, 8], place_pose_ms: [1, 5, 5], place_walk_ms: [1, 30, 30], place_confirm_ms: [1, 12, 12],
    cold_fork_to_ready_ms: [0, 0, 0], local_step_handoff_ms: [0, 0, 0], admission_wait_ms: [0, 0, 0], search_ms: [0, 0, 0], exec_ms: [0, 0, 0],
  });

  const r = new MetricsTracker(), src = '1'.repeat(32), names = ['ready_hit', 'claimed_not_ready', 'cold', 'fallback'];
  for (const prewarmOutcome of names) r.recordJob({ prewarmOutcome, synced: prewarmOutcome === 'cold' });
  for (const n of [1, 3, 1, 3]) r.recordReceiptTotals(src, { running_delivered: n, script: 'private code', chat: 'private chat', write_error: -3, recovery_lookups: 86 });
  r.recordReceiptTotals('2'.repeat(32), { terminal_delivered: 2 });
  r.recordRecoveryLookup();
  r.recordPhaseTiming('lease_to_first_input_ms', -1);
  r.recordPhaseTiming('stall_with_move_intent_ms', 0);
  const s = r.snapshot().smoothness;
  assert.deepEqual(s.receipt_outcomes, { terminal_delivered: 2, running_delivered: 3, owner_query_woken: 0, canceled_before_flush: 0, write_error: 0, recovery_lookups: 1 });
  assert.deepEqual(s.prewarm_outcomes, Object.fromEntries(names.map((k) => [k, 1])));
  assert.deepEqual([s.scripts.sync_hit_rate, s.body_timeline.stall_with_move_intent_ms.calls, s.body_timeline.lease_to_first_input_ms.calls, s.handover_gap_ms.calls], [25, 1, 0, 0]);
  assert.deepEqual(s.body_timeline.state_counts, { no_intent: 0, planning: 0, entity_wait: 0, digging: 0, awaiting_confirm: 0, handover: 0, stopped: 0 });
  assert.doesNotMatch(JSON.stringify(s), /private code|private chat/);
});

test('MetricsTracker script/job denominators, bridge_timing dedup & bounds, companion_chat, and V4 reflex/progress', () => {
  const m = new MetricsTracker();
  m.recordToolCall({ name: 'run_script', durationMs: 2, errorCode: 'BODY_BUSY' });
  m.recordToolCall({ name: 'say', durationMs: 3, errorCode: 'POLICY_DENIED' });
  let snap = m.snapshot();
  assert.deepEqual([snap.smoothness.tools.run_script.errors, snap.smoothness.scripts.errored_calls, snap.smoothness.scripts.jobs_total, snap.smoothness.body_timeline.jobs_with_input, snap.smoothness.body_timeline.no_input_jobs], [1, 1, 0, 0, 0]);

  m.recordJob({ synced: true, elapsedMs: 40, apiCalls: 1, state: 'error', hadInput: false });
  m.recordJob({ synced: false, elapsedMs: 26000, apiCalls: 4, state: 'ok', hadInput: true, phases: { lease_to_first_input_ms: 18 } });
  m.recordJob({ synced: true, elapsedMs: 100, apiCalls: 2, state: 'stopped', hadInput: true });
  snap = m.snapshot();
  assert.deepEqual([snap.smoothness.scripts.jobs_total, snap.smoothness.scripts.sync_completed, snap.smoothness.scripts.async_overflow, snap.smoothness.scripts.errored_calls, snap.smoothness.scripts.sync_hit_rate], [3, 2, 1, 2, 66.7]);
  assert.deepEqual([snap.smoothness.body_timeline.jobs_with_input, snap.smoothness.body_timeline.no_input_jobs, snap.smoothness.body_timeline.lease_to_first_input_ms.avg_ms], [2, 1, 18]);

  m.recordBridgeTiming({ samples: [{ e2e_ms: 10, job_id: 'job-a', request_id: 'req-a' }, { e2e_ms: 30, job_id: 'job-a', request_id: 'req-b', is_error: true }, { e2e_ms: -5, job_id: 'job-b' }, { e2e_ms: Number.NaN }], last_job_id: 'job-b', last_request_id: 'req-b' });
  m.recordBridgeTiming({ e2e_ms: 20, job_id: 'job-c', request_id: 'req-c' });
  const bt = m.snapshot().smoothness.bridge_timing;
  assert.deepEqual([bt.e2e_ms.calls, bt.e2e_ms.errors, bt.e2e_ms.avg_ms, bt.e2e_ms.max_ms, bt.correlated_jobs, bt.last_job_id, bt.last_request_id], [3, 1, 20, 30, 3, 'job-c', 'req-c']);
  for (let i = 0; i < 120; i++) m.recordBridgeTiming({ e2e_ms: 1, job_id: `cap-${i}` });
  assert.deepEqual([m.snapshot().smoothness.bridge_timing.correlated_jobs, m.snapshot().smoothness.bridge_timing.last_job_id], [100, 'cap-119']);

  const w = new MetricsTracker(), srcA = 'a'.repeat(32), srcB = 'b'.repeat(32);
  w.recordBridgeTiming(srcA, [{ seq: 1, tool: 'get_events', flush_ms: 0.4, e2e_ms: 45001, job_id: 'job-1' }, { seq: 2, tool: 'run_script', flush_ms: 0.8, e2e_ms: 120, job_id: 'job-2', is_error: true }]);
  w.recordBridgeTiming(srcA, [{ seq: 1, tool: 'get_events', flush_ms: 0.4, e2e_ms: 45001 }, { seq: 2, tool: 'run_script', flush_ms: 0.8, e2e_ms: 120, is_error: true }, { seq: 3, tool: 'status', flush_ms: 0.3, e2e_ms: 5 }]);
  w.recordBridgeTiming({ source: srcB, samples: [{ seq: 1, tool: 'say', flush_ms: 0.5, e2e_ms: 14 }] });
  w.recordCompanionChat({ kind: 'owner_query' }); w.recordCompanionChat({ kind: 'owner_query' });
  w.recordCompanionChat({ kind: 'tier1_factual', latencyMs: 12 }); w.recordCompanionChat({ kind: 'ambient' });
  w.recordCompanionChat({ kind: 'world_moment' });
  w.recordCompanionChat({ kind: 'playbook_narration' }); w.recordCompanionChat({ kind: 'reply_sent', latencyMs: 48 });
  const ws = w.snapshot();
  assert.deepEqual([ws.smoothness.bridge_timing.flush_ms.calls, ws.smoothness.bridge_timing.flush_ms.errors, ws.smoothness.bridge_timing.e2e_ms.max_ms], [4, 1, 45001]);
  assert.ok(ws.smoothness.bridge_timing.flush_ms.max_ms < 2);
  assert.deepEqual([ws.smoothness.companion_chat.owner_queries, ws.smoothness.companion_chat.tier1_factual, ws.smoothness.companion_chat.ambient_lines, ws.smoothness.companion_chat.world_moments, ws.smoothness.companion_chat.playbook_narrations, ws.smoothness.companion_chat.reply_latency_ms.avg_ms, ws.smoothness.companion_chat.reply_latency_ms.p95_ms], [2, 1, 1, 1, 1, 30, 48]);
  const wMd = renderMetricsReport(ws);
  assert.match(wMd, /- Bridge flush: calls=4, errors=1, avg=.* \| e2e: calls=4,/);
  assert.match(wMd, /- Companion chat: queries=2, tier1=1, ambient=1, moments=1, narrations=1, reply_latency\(calls=2, avg=30ms, p95=48ms\)/);
  for (let i = 0; i < 270; i++) w.recordBridgeTiming(`src-${i}`, [{ seq: 1, flush_ms: 0.1, e2e_ms: 1 }]);
  assert.equal(w.lastBridgeTimingSeqBySource.size, 256);

  const v4 = new MetricsTracker();
  v4.recordReflex({ action: 'mc.move.to', tier: 10, ok: false, threw: true, errorCode: 'NO_PATH', durationMs: 12 });
  v4.recordBackoffSuppression({ reason: 'vital_exit_backoff' });
  v4.recordBackoffSuppression({ reason: 'vital_exit_backoff', count: 2 });
  v4.recordBackoffSuppression({ reason: 'idle_pickup_backoff', count: 2 });
  v4.recordReturnEvent({ event: 'triggered' }); v4.recordReflexOutcome({ kind: 'vital_escape' });
  v4.recordReflexOutcome({ kind: 'post_threat_return', completed: true });
  v4.recordReturnEvent({ event: 'triggered' }); v4.recordReturnEvent({ event: 'cancelled', reason: 'stop' });
  v4.recordProgressReport({ confirmedUnits: 14, firstBlockerCode: 'NO_PATH', unconfirmedCount: 2 });
  const v4s = v4.snapshot().smoothness;
  assert.deepEqual([v4s.reflex.threw, v4s.reflex.backoff_suppressions], [1, 5]);
  assert.deepEqual(v4s.reflex.backoff_reasons, { vital_exit_backoff: 3, idle_pickup_backoff: 2 });
  assert.match(renderMetricsReport(v4.snapshot()), /backoff_suppressed=5 \(vital_exit=3, idle_pickup=2\)/);
  assert.deepEqual(v4s.reflex.outcomes_recorded, { vital_escape: 1, retreat: 0, post_threat_return: 1 });
  assert.deepEqual(v4s.reflex.leash_returns, { triggered: 2, completed: 1, cancelled: 1, cancel_reasons: { stop: 1 } });
  assert.deepEqual(v4s.progress_reports, { jobs_with_progress: 1, confirmed_units_total: 14, unconfirmed_coord_reports: 2, first_blockers: { NO_PATH: 1 } });
});

test('V5 dispatch×effects, bounded rings, privacy scrubbing, write outcomes, search_budget subtypes, invalidations, and reflex preempted', () => {
  let now = 1_700_000_000_000;
  const m = new MetricsTracker({ clock: () => now });
  m.recordCapability({ id: 'mc.observe', sub: 'state', kind: 'read', durationMs: 4 });
  m.recordCapability({ id: 'mc.find', sub: 'blocks', kind: 'read', durationMs: 9 });
  assert.equal(m.snapshot().diagnosis.v5_confirmation_rate, null);

  m.recordCapability({ id: 'mc.use', sub: 'block:place', kind: 'write', durationMs: 40, dispatch: 'sent', effects: 'confirmed' });
  m.recordCapability({ id: 'mc.use', sub: 'held:hold', kind: 'write', durationMs: 35, dispatch: 'notSent', outcome: { blocked: true }, reason: 'Alex said drop everything at 10 64 -5!' });
  m.recordCapability({ id: 'mc.window', sub: 'quickMove', kind: 'write', durationMs: 55, dispatch: 'sent', effects: 'unknown', outcome: { blocked: true, unconfirmed: true }, reason: 'cursor_unknown', cursorUnknown: true, fenced: true, missingEvidence: ['slot_diff', 'free text from server chat'], jobId: 'job-win-1' });
  m.recordCapability({ id: 'mc.move', sub: 'wilderness:to', kind: 'write', durationMs: 120, errorCode: 'UNCONFIRMED_EFFECT', dispatch: 'inDoubt', effects: 'unknown' });
  m.recordCapability({ id: 'mc.dig', kind: 'write', durationMs: 15, errorCode: 'OUT_OF_REACH' });
  for (let i = 0; i < 25; i++) { now += 1000; m.recordJob({ jobId: `j-${i}`, state: 'ok', effects: 'confirmed', topCap: 'mc.use', elapsedMs: 50 + i, apiCalls: 2 }); }
  for (let i = 0; i < 35; i++) { now += 100; m.recordReflex({ action: 'mc.move', tier: 10, ok: false, threw: true, errorCode: 'NO_PATH', durationMs: 12 }); }
  for (let i = 0; i < 80; i++) m.recordCapability({ id: 'mc.observe', sub: `custom_${i}`, kind: 'read', durationMs: 1 });

  const snap = m.snapshot();
  assert.deepEqual(snap.v5_breakdown.dispatch_effects, { not_sent: 2, sent_confirmed: 1, sent_partial: 0, sent_unknown: 1, in_doubt: 1 });
  assert.deepEqual(snap.v5_breakdown.signals, { fenced_count: 1, fenced_events_total: 1, active_fenced_cells: 0, cursor_unknown_count: 1, goal_not_met_count: 0, known_rejected_count: 0, true_unknown_count: 2 });
  assert.deepEqual([snap.diagnosis.v5_confirmation_rate, snap.recent_jobs.length, snap.recent_jobs[0].job_id, snap.recent_issues.length, snap.v5_breakdown.block_reasons.cursor_unknown, snap.v5_breakdown.block_reasons.other_error, snap.v5_breakdown.missing_evidence.slot_diff], [33.3, 20, 'j-5', 30, 1, 1, 1]);
  assert.ok(Object.keys(snap.v5_breakdown.sub_actions).length <= 64);
  assert.doesNotMatch(JSON.stringify(snap), /Alex said drop everything|free text from server chat|10 64 -5/);

  const w2 = new MetricsTracker();
  w2.recordCapability({ id: 'mc.use', sub: 'block:place', kind: 'write', durationMs: 25, dispatch: 'sent', effects: 'confirmed', confirmed: true, goalMet: true });
  w2.recordCapability({ id: 'mc.use', sub: 'block:place', kind: 'write', durationMs: 20, dispatch: 'sent', effects: 'confirmed', confirmed: false, goalMet: false, outcome: { blocked: true, knownRejected: true }, reason: 'rejected_by_server' });
  w2.recordCapability({ id: 'mc.use', sub: 'block:place', kind: 'write', durationMs: 18, dispatch: 'sent', effects: 'confirmed', confirmed: false, goalMet: false, outcome: { blocked: true }, reason: 'rejected_by_server' });
  w2.recordCapability({ id: 'mc.window', sub: 'click', kind: 'write', durationMs: 22, dispatch: 'sent', effects: 'confirmed', confirmed: false, goalMet: false, outcome: { blocked: true, unconfirmed: true, knownRejected: true }, reason: 'rejected_by_server' });
  w2.recordCapability({ id: 'mc.dig', kind: 'write', durationMs: 40, dispatch: 'sent', effects: 'unknown', outcome: { unconfirmed: true }, goalMet: false, reason: 'missing_server_receipt' });
  w2.recordCapability({ id: 'mc.move', sub: 'safe:to', kind: 'write', durationMs: 30, dispatch: 'notSent', effects: 'confirmed', outcome: { blocked: true }, reason: 'search_budget', diagnosis: { code: 'search_budget', subCause: 'cpu_limit', shortStalls: 2, headingReversals: 1 } });
  w2.recordNavigationDiagnostics({ shortStalls: 3, headingReversals: 2, searchBudgetCause: 'wall_clock' });
  w2.recordJob({ jobId: 'w2c-nav-1', state: 'ok', effects: 'confirmed', topCap: 'mc.move', elapsedMs: 100, apiCalls: 2, phases: { short_stalls: 1, heading_reversals: 1 } });
  const w2s = w2.snapshot();
  assert.deepEqual(w2s.diagnosis.write_outcomes, { known_rejected: 3, goal_not_met: 4, true_unknown: 1 });
  assert.deepEqual([w2s.v5_breakdown.dispatch_effects.sent_unknown, w2s.diagnosis.v5_confirmation_rate, w2s.smoothness.body_timeline.short_stalls, w2s.smoothness.body_timeline.heading_reversals], [1, 80, 6, 4]);
  assert.deepEqual(w2s.v5_breakdown.search_budget_causes, { cpu_limit: 1, wall_clock: 1 });
  const w2Md = renderMetricsReport(w2s);
  assert.match(w2Md, /Write Outcomes: known_rejected=3, goal_not_met=4, true_unknown=1/);
  assert.match(w2Md, /search_budget.*cpu_limit=1, wall_clock=1/);
  assert.match(w2Md, /Fluency diagnostics: short_stalls=6, heading_reversals=4/);

  w2.recordCapability({ id: 'mc.use', sub: 'held:tap', kind: 'write', durationMs: 5, dispatch: 'notSent', effects: 'confirmed', confirmed: false, outcome: { blocked: true }, reason: 'held_item_mismatch' });
  assert.deepEqual([w2.snapshot().v5_breakdown.dispatch_effects.not_sent, w2.snapshot().v5_breakdown.signals.known_rejected_count], [2, 3]);

  const nav = new MetricsTracker();
  nav.recordPhaseTiming('admission_wait_ms', 125);
  nav.recordCapability({ id: 'mc.move', reason: 'move_timeout', diagnosis: { code: 'move_timeout' }, outcome: { blocked: true }, phases: { search_ms: 20, exec_ms: 75 } });
  nav.recordCapability({ id: 'mc.move', reason: 'search_budget', diagnosis: { code: 'search_budget', subCause: 'cpu_limit' }, outcome: { blocked: true }, phases: { search_ms: 30, exec_ms: 0 } });
  nav.recordCompanionChat({ kind: 'owner_query' }); nav.recordCompanionChat({ kind: 'non_directive', duringJob: true });
  const navSnap = nav.snapshot(), navMd = renderMetricsReport(navSnap, { baseline: {} });
  assert.deepEqual(navSnap.v5_breakdown.navigation_issues, { move_timeout: 1, search_budget: 1 });
  assert.deepEqual([navSnap.smoothness.phases.admission_wait_ms.avg_ms, navSnap.smoothness.phases.search_ms.avg_ms, navSnap.smoothness.phases.exec_ms.calls], [125, 25, 2]);
  assert.match(navMd, /move_timeout=1, search_budget=1/);
  assert.match(navMd, /during_job_no_interrupt=1/);
  for (const k of ['admission_wait_ms', 'search_ms', 'exec_ms']) assert.ok(navMd.includes(k));

  const w2m = new MetricsTracker();
  for (const subCause of ['plan_wall', 'plan_work', 'label_limit', 'trip_deadline', 'round_limit', 'plan_wall']) {
    w2m.recordCapability({ id: 'mc.move', sub: 'safe:to', kind: 'write', durationMs: 25, dispatch: 'notSent', effects: 'confirmed', outcome: { blocked: true }, reason: 'search_budget', diagnosis: { code: 'search_budget', subCause } });
  }
  w2m.recordCapability({ id: 'mc.move', sub: 'safe:to', kind: 'write', durationMs: 12, dispatch: 'notSent', effects: 'confirmed', outcome: { blocked: true }, reason: 'changed', diagnosis: { code: 'changed', transientReason: 'changed' } });
  w2m.recordNavigationDiagnostics({ reason: 'search_budget', diagnosis: { code: 'search_budget', transientReason: 'changed' } });
  w2m.recordNavigationDiagnostics({ searchBudgetCause: 'changed' });
  w2m.recordReflex({ action: 'mc.move', tier: 20, ok: false, threw: true, errorCode: 'INTERRUPTED', durationMs: 15, preempted: true });
  w2m.recordReflex({ action: 'mc.move', tier: 60, ok: false, threw: true, errorCode: 'INTERRUPTED', durationMs: 10, preempted: true });
  w2m.recordReflex({ action: 'mc.look', tier: 60, silent: true, ok: true, threw: false, outcome: 'preempted', durationMs: 4 });
  w2m.recordReflex({ action: 'mc.move', tier: 10, ok: false, threw: true, errorCode: 'NO_PATH', durationMs: 30 });
  const w2ms = w2m.snapshot(), w2mMd = renderMetricsReport(w2ms);
  assert.deepEqual(w2ms.v5_breakdown.search_budget_causes, { plan_wall: 2, plan_work: 1, label_limit: 1, trip_deadline: 1, round_limit: 1 });
  assert.deepEqual([w2ms.v5_breakdown.search_budget_causes.changed, w2ms.v5_breakdown.invalidation_causes], [undefined, { changed: 3 }]);
  assert.deepEqual([w2ms.smoothness.reflex.total, w2ms.smoothness.reflex.failed, w2ms.smoothness.reflex.preempted, w2ms.smoothness.reflex.preempted_failures, w2ms.smoothness.reflex.physical_failures], [4, 3, 3, 2, 1]);
  assert.match(w2mMd, /search_budget.*plan_wall=2.*round_limit=1/);
  assert.doesNotMatch(w2mMd, /search_budget.*changed=/);
  assert.match(w2mMd, /Navigation invalidations: changed=3/);
  assert.match(w2mMd, /Reflex: total=4, ok=1, failed=3, .*preempted=3 \(in_failed=2, physical_failed=1\)/);
});

test('time breakdown avoids double-counting, merges concurrent Promise.all intervals (SF8/R2-SF8), and classifies window rollbacks (F3-3)', async (t) => {
  const m = new MetricsTracker();
  m.recordCapability({ id: 'mc.move', sub: 'wilderness:to', kind: 'write', durationMs: 200, dispatch: 'sent', effects: 'partial', outcome: { blocked: true, partial: true } });
  m.recordPhaseTiming('handover_gap_ms', 50);
  m.recordJob({ jobId: 'job-issue-1', state: 'ok', effects: 'partial', topCap: 'mc.move', elapsedMs: 300, apiCalls: 1, stderrGeneratedChars: 1200, returnedCharsSent: 20 });
  m.recordStderrEmitted(180);
  const s = m.snapshot();
  assert.deepEqual(s.smoothness.capability_outcomes['mc.move'], { blocked: 1, partial: 1, unconfirmed: 0 });
  assert.deepEqual([s.smoothness.capability_issue_calls['mc.move'], s.tokens_and_payload.stderr_generated_chars, s.tokens_and_payload.stderr_emitted_chars, s.smoothness.time_breakdown.active_wall_ms, s.smoothness.time_breakdown.handover_idle_gap_ms, s.smoothness.time_breakdown.active_wall_pct, s.smoothness.time_breakdown.active_vs_handover_pct], [1, 1200, 180, 200, 50, 66.7, 80]);
  const diag = computeDiagnosis(s);
  assert.equal(diag.top_failing_caps.find((c) => c.id === 'mc.move').issue_calls, 1);
  assert.equal(diag.alerts.some((a) => a.code === 'low_sync_hit_rate'), false);
  const rep = renderMetricsReport(s);
  assert.match(rep, /stderr_gen=1200c, stderr_emitted=180c/);
  assert.match(rep, /Time Breakdown: active_cap=200ms, handover_gap=50ms/);

  const sf8 = new MetricsTracker();
  sf8.recordCapability({ id: 'mc.observe', sub: 'state', kind: 'read', durationMs: 100, startedAt: 1000, endedAt: 1100 });
  sf8.recordCapability({ id: 'mc.observe', sub: 'scan', kind: 'read', durationMs: 100, startedAt: 1020, endedAt: 1120 });
  sf8.recordPhaseTiming('handover_gap_ms', 30);
  sf8.recordJob({ jobId: 'job-parallel-1', state: 'ok', effects: 'confirmed', topCap: 'mc.observe', elapsedMs: 150, apiCalls: 2 });
  const tb = sf8.snapshot().smoothness.time_breakdown;
  assert.deepEqual([tb.active_wall_ms, tb.cap_work_sum_ms, tb.script_wall_ms, tb.active_wall_pct, tb.active_vs_handover_pct], [120, 200, 150, 80, 80]);
  assert.match(renderMetricsReport(sf8.snapshot()), /Time Breakdown: active_cap=120ms, handover_gap=30ms, active_share=80%, wall_share=80%, script_wall=150ms, cap_work_sum=200ms/);

  const disjoint = new MetricsTracker(), large = new MetricsTracker();
  for (let i = 0; i < 65; i++) disjoint.recordCapability({ id: 'mc.observe', sub: 'state', kind: 'read', durationMs: 1, startedAt: i * 2, endedAt: i * 2 + 1 });
  disjoint.recordCapability({ id: 'mc.wait', sub: 'wait', kind: 'read', durationMs: 130, startedAt: 0, endedAt: 130 });
  assert.deepEqual([disjoint.snapshot().smoothness.time_breakdown.active_wall_ms, disjoint.snapshot().smoothness.time_breakdown.active_wall_exact], [130, true]);
  for (let i = 0; i < 4105; i++) large.recordCapability({ id: 'mc.observe', sub: 'state', kind: 'read', durationMs: 1, startedAt: i * 2, endedAt: i * 2 + 1 });
  large.recordCapability({ id: 'mc.wait', sub: 'wait', kind: 'read', durationMs: 8210, startedAt: 0, endedAt: 8210 });
  const tbLarge = large.snapshot().smoothness.time_breakdown;
  assert.ok(tbLarge.active_wall_ms <= 8210 && tbLarge.active_wall_exact === false && tbLarge.cap_work_sum_ms === 4105 + 8210);

  const f3 = new MetricsTracker();
  f3.recordCapability({ id: 'mc.window', sub: 'click', kind: 'write', durationMs: 18, dispatch: 'sent', effects: 'confirmed', outcome: { blocked: true, partial: false, unconfirmed: false, knownRejected: false }, reason: 'window_move_failed' });
  f3.recordCapability({ id: 'mc.window', sub: 'quickMove', kind: 'write', durationMs: 22, dispatch: 'sent', effects: 'confirmed', confirmed: false, outcome: { blocked: true }, reason: 'window_move_failed' });
  const f3s = f3.snapshot();
  assert.deepEqual([f3s.v5_breakdown.signals.known_rejected_count, f3s.v5_breakdown.signals.true_unknown_count, f3s.diagnosis.v5_confirmation_rate], [2, 0, 100]);

  const body = new FakeBodyAdapter();
  body.execute = async (id) => id === 'mc.window'
    ? { status: 'blocked', dispatch: 'sent', effects: 'confirmed', reason: 'window_move_failed', cursor: null, changedSlots: [] }
    : (await new Promise((r) => setTimeout(r, 35)), { status: 'ok', effects: 'confirmed' });
  const core = new DaemonCore({ body, tracePath: null });
  t.after(() => core.close());
  await core.call('connect', { profile: 'local' });
  const r = await core.call('run_script', { request_id: 'sf8-f3-e2e', code: 'await Promise.all([mc.observe({ what: "state" }), mc.observe({ what: "scan" }), mc.observe({ what: "state" })]); await mc.window({ action: "click", slot: 0 }); return true;' });
  assert.equal(r.state, 'ok');
  const cs = core.metricsSnapshot();
  assert.ok(cs.smoothness.time_breakdown.active_wall_ms < cs.smoothness.time_breakdown.cap_work_sum_ms && cs.smoothness.time_breakdown.active_wall_pct <= 100);
  assert.deepEqual([cs.v5_breakdown.signals.known_rejected_count, cs.v5_breakdown.signals.true_unknown_count, cs.v5_breakdown.dispatch_effects.sent_confirmed], [1, 0, 1]);
});

test('computeDiagnosis, renderMetricsReport, compareMetricsSnapshots, and scripts/metrics-report.mjs CLI', async (t) => {
  const legacyBaseline = {
    uptime_ms: 10000, collected_at: '2026-11-25T00:00:00.000Z', connection: { state: 'ready', epoch: 1 },
    tokens_and_payload: {
      mcp_calls_total: 10, est_request_tokens: 400, est_response_tokens: 1600, est_total_tokens: 2000,
      runtime_state: { renders: 15, raw_chars: 1000, projected_chars: 900, full_chars: 900, emitted_chars: 720, saved_chars: 180, saved_pct: 20, full_render_reasons: { initial: 1 } },
      job_finished_dedup_saved_chars: 0, script_truncations: { stdout_chars: 0, stderr_chars: 20, returned_chars: 0 },
    },
    smoothness: {
      scripts: { jobs_total: 4, sync_completed: 2, async_overflow: 2, errored_calls: 1, sync_hit_rate: 50, avg_api_calls: 5, avg_ms: 1200, p50_ms: 900, p95_ms: 3500, max_ms: 4000 },
      capabilities: { 'mc.move': { calls: 12, errors: 1, avg_ms: 120, p50_ms: 100, p95_ms: 400, max_ms: 450 } },
      capability_outcomes: { 'mc.move': { blocked: 3, partial: 0, unconfirmed: 0 } },
      receipt_outcomes: { terminal_delivered: 4, running_delivered: 2, owner_query_woken: 0, canceled_before_flush: 0, write_error: 0, recovery_lookups: 3 },
      body_timeline: { stall_with_move_intent_ms: { calls: 1, errors: 0, avg_ms: 2300, p50_ms: 2300, p95_ms: 2300, max_ms: 2300 } },
      body: { est_tps: 19.8, ping_ms: 5, tick_avg_ms: 50, tick_p95_ms: 95 },
    },
    error_codes: { NO_PATH: 1 },
  };
  const legacyDiag = computeDiagnosis(legacyBaseline), codes = new Set(legacyDiag.alerts.map((a) => a.code));
  assert.equal(legacyDiag.health, 'warn');
  assert.equal(codes.has('low_sync_hit_rate'), false);
  for (const expected of ['low_delta_savings', 'move_stall_high', 'tick_jitter_high', 'recovery_lookups', 'payload_truncated', 'high_cap_issue_rate']) assert.ok(codes.has(expected), expected);

  const m = new MetricsTracker();
  m.recordCapability({ id: 'mc.use', sub: 'block:place', kind: 'write', durationMs: 30, dispatch: 'sent', effects: 'confirmed' });
  m.recordJob({ jobId: 'job-new-1', state: 'ok', effects: 'confirmed', topCap: 'mc.use', elapsedMs: 120, apiCalls: 1 });
  const currentSnap = m.snapshot(), cmp = compareMetricsSnapshots(legacyBaseline, currentSnap);
  assert.deepEqual([cmp.kpis.jobs_total.delta, cmp.kpis.sync_hit_rate_pct.delta, cmp.kpis.v5_confirmation_rate_pct.before, cmp.kpis.v5_confirmation_rate_pct.after], [-3, 50, null, 100]);
  const md = renderMetricsReport(currentSnap, { baseline: legacyBaseline });
  assert.ok(/# GeminiOVO Diagnostics Report \[OK\]/.test(md) && /## Baseline Comparison/.test(md) && /mc\.use/.test(md) && /block:place/.test(md));

  const dir = makeTempDir(t, 'gemini-ovo-metrics-cli-');
  const m1 = new MetricsTracker();
  m1.recordCapability({ id: 'mc.use', sub: 'held:tap', kind: 'write', durationMs: 25, dispatch: 'sent', effects: 'confirmed' });
  m1.recordJob({ jobId: 'base-1', state: 'ok', effects: 'confirmed', topCap: 'mc.use', elapsedMs: 80, apiCalls: 1 });
  const basePath = join(dir, 'base.json'), currPath = join(dir, 'current.json');
  await writeFile(basePath, JSON.stringify(m1.snapshot(), null, 2));
  const m2 = new MetricsTracker();
  m2.recordCapability({ id: 'mc.use', sub: 'held:tap', kind: 'write', durationMs: 40, dispatch: 'sent', effects: 'confirmed' });
  m2.recordCapability({ id: 'mc.move', sub: 'wilderness:to', kind: 'write', durationMs: 90, dispatch: 'notSent', outcome: { blocked: true }, reason: 'no_path' });
  m2.recordJob({ jobId: 'curr-1', state: 'ok', effects: 'confirmed', topCap: 'mc.use', elapsedMs: 110, apiCalls: 2 });
  await writeFile(currPath, JSON.stringify(m2.snapshot(), null, 2));

  const saveRes = await runMetricsCli(['--file', currPath, '--save', 'run_01', '--history-dir', join(dir, 'hist')]);
  assert.ok(saveRes.code === 0 && /Saved baseline snapshot:/.test(saveRes.stderr) && /# GeminiOVO Diagnostics Report/.test(saveRes.stdout));
  const parsed = JSON.parse((await runMetricsCli(['--file', currPath, '--compare', basePath, '--json'])).stdout);
  assert.deepEqual([parsed.comparison.kpis.jobs_total.after, parsed.comparison.kpis.total_blocked.delta], [1, 1]);
  assert.throws(() => validateSaveLabel('../escape'), /Save label must match/);
  await assert.rejects(() => runMetricsCli(['--file', join(dir, 'missing.json')]), /Metrics file not found/);
});

test('DaemonCore, PrivateHttpServer /metrics, StdioMcpBridge resources, atomic flush, and Markdown report redaction', async (t) => {
  const dir = makeTempDir(t, 'gemini-ovo-metrics-'), metricsPath = join(dir, 'metrics.json');
  const rig = await createMetricsBridgeRig(t, { syncWaitMs: 5000, metricsPath });

  const init = await rig.request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } });
  assert.deepEqual(init.result.capabilities, { tools: {}, resources: {} });
  rig.input.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');

  const resList = await rig.request('resources/list', {});
  assert.deepEqual([resList.result.resources[0].uri, resList.result.resources[1].uri, resList.result.resources[1].mimeType], ['gemini-ovo://metrics', 'gemini-ovo://metrics/report', 'text/markdown']);
  const plainStatus = JSON.parse((await rig.request('tools/call', { name: 'status', arguments: {} })).result.content[0].text);
  assert.deepEqual(['metrics' in plainStatus, 'capabilities' in plainStatus], [false, false]);

  await rig.request('tools/call', { name: 'connect', arguments: { profile: 'local' } });
  const runReply = JSON.parse((await rig.request('tools/call', {
    name: 'run_script',
    arguments: { request_id: 'm-1', code: 'await Promise.all([mc.observe({ what: "state" }), mc.observe({ what: "scan" })]); await mc.equip({ item: "oak_planks", destination: "hand" }); return await mc.use({ via: "block", held: "oak_planks", aim: { pos: { x: 1, y: 63, z: 0 }, normal: { x: 0, y: 1, z: 0 } }, want: { block: "oak_planks" } });' },
  })).result.content[0].text);
  const rev = Number(runReply.runtime_state.match(/ rev="(\d+)"/)[1]);
  await new Promise((r) => setImmediate(r));
  await rig.request('tools/call', { name: 'get_events', arguments: { after: 0, wait_s: 0, state_rev: rev } });
  await rig.request('tools/call', { name: 'get_events', arguments: { after: 0, wait_s: 0, state_rev: rev } });
  await rig.request('tools/call', { name: 'say', arguments: { text: '/illegal', request_id: 'bad-say' } });

  const wm = JSON.parse((await rig.request('tools/call', { name: 'status', arguments: { metrics: true, capabilities: true } })).result.content[0].text);
  assert.equal(wm.capabilities.length, SCRIPT_CAPABILITIES.length);
  assert.ok(wm.metrics.tokens_and_payload.est_total_tokens > 0 && wm.metrics.tokens_and_payload.runtime_state.saved_pct > 0 && wm.metrics.tokens_and_payload.job_finished_auto_acked_chars > 0 && wm.metrics.tokens_and_payload.job_finished_dedup_saved_chars > 0);
  assert.deepEqual([wm.metrics.smoothness.scripts.jobs_total, wm.metrics.smoothness.scripts.sync_completed, wm.metrics.smoothness.receipt_outcomes.terminal_delivered, wm.metrics.smoothness.prewarm_outcomes.cold, wm.metrics.smoothness.placement_confirm.calls, wm.metrics.error_codes.POLICY_DENIED], [1, 1, 1, 1, 1, 1]);

  assert.equal((await fetch(`http://127.0.0.1:${rig.server.port}/metrics`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 403);
  const resData = JSON.parse((await rig.request('resources/read', { uri: 'gemini-ovo://metrics' })).result.contents[0].text);
  assert.deepEqual([resData.smoothness.scripts.jobs_total, resData.error_codes.POLICY_DENIED], [1, 1]);
  assert.equal((await rig.request('resources/read', { uri: 'gemini-ovo://unknown' })).error.code, -32602);
  await rig.core.close();
  const persisted = JSON.parse(await readFile(metricsPath, 'utf8'));
  assert.deepEqual([persisted.smoothness.scripts.jobs_total, persisted.smoothness.receipt_outcomes.terminal_delivered], [1, 1]);

  const body2 = new FakeBodyAdapter({ inventory: { oak_planks: 4, cobblestone: 16 }, players: [{ name: 'Alex', pos: { x: 2, y: 64, z: 0 } }] });
  const rig2 = await createMetricsBridgeRig(t, { body: body2, secret: 'r'.repeat(64), desktopCompact: true });
  await rig2.request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'm', version: '1' } });
  rig2.input.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  await rig2.request('tools/call', { name: 'connect', arguments: { profile: 'local' } });

  const origExec = body2.execute.bind(body2);
  body2.execute = async (id, args, ctx) => {
    if (id === 'mc.attack') return { status: 'blocked', reached: false, effects: 'partial' };
    if (id === 'mc.use' && args.via === 'block') return { confirmed: false, unconfirmed: [{ x: 1, y: 64, z: 0 }], effects: 'unknown' };
    if (id === 'mc.use' && args.via === 'held') return { status: 'ok', confirmed: true, effects: 'confirmed' };
    if (id === 'mc.move' && args.to?.x === 9) throw new Error('reflex path failed');
    return origExec(id, args, ctx);
  };
  const runOut = JSON.parse((await rig2.request('tools/call', {
    name: 'run_script',
    arguments: { request_id: 'outcomes-1', code: 'await mc.observe({ what: "state" }); await mc.attack({}); await mc.use({ via: "block", aim: { pos: { x: 1, y: 63, z: 0 }, normal: { x: 0, y: 1, z: 0 } }, want: { block: "oak_planks" } }); return await mc.drop({ item: "cobblestone", count: 1, toPlayer: "SecretPlayerName" });' },
  })).result.content[0].text);
  assert.equal(runOut.state, 'ok');
  await new Promise((r) => setImmediate(r));
  const epoch = rig2.core.epoch, gen = rig2.core.stopLatch.stopGeneration;
  await rig2.core.runReflex({ epoch, stopGeneration: gen, sampleAt: Date.now(), tier: 60, id: 'mc.use', args: { via: 'held', gesture: 'hold', holdMs: 1800 } }).catch(() => {});
  await rig2.core.runReflex({ epoch, stopGeneration: gen, sampleAt: Date.now() + 1, tier: 10, id: 'mc.move', args: { to: { x: 9, y: 64, z: 0 }, route: 'safe' }, hazard: 'lava', safeOnly: true }).catch(() => {});

  const m2 = JSON.parse((await rig2.request('tools/call', { name: 'status', arguments: { metrics: true } })).result.content[0].text).metrics;
  assert.ok(m2.tokens_and_payload.stdio_emitted_frames >= 2 && m2.tokens_and_payload.stdio_emitted_chars > 0 && m2.tokens_and_payload.stdio_emitted_bytes >= m2.tokens_and_payload.stdio_emitted_chars);
  assert.deepEqual(m2.smoothness.capability_outcomes['mc.attack'], { blocked: 1, partial: 1, unconfirmed: 0 });
  assert.deepEqual(m2.smoothness.capability_outcomes['mc.use'], { blocked: 0, partial: 0, unconfirmed: 1 });
  assert.deepEqual([m2.smoothness.reflex.total, m2.smoothness.reflex.succeeded, m2.smoothness.reflex.failed, m2.smoothness.reflex.failures.INTERNAL_ERROR, m2.smoothness.bridge_timing.correlated_jobs, m2.smoothness.bridge_timing.last_job_id, m2.smoothness.bridge_timing.last_request_id], [2, 1, 1, 1, 1, runOut.job_id, 'outcomes-1']);
  assert.ok(m2.v5_breakdown.sub_actions['mc.drop:toPlayer'].calls >= 1);
  assert.doesNotMatch(JSON.stringify(m2), /SecretPlayerName/);

  const mdFrame = await rig2.request('resources/read', { uri: 'gemini-ovo://metrics/report' }), mdText = mdFrame.result.contents[0].text;
  assert.equal(mdFrame.result.contents[0].mimeType, 'text/markdown');
  assert.ok(/^# GeminiOVO Diagnostics Report /.test(mdText) && /mc\.use/.test(mdText) && /mc\.drop/.test(mdText) && /toPlayer/.test(mdText) && /Foreground execution: .*inline=1 steps/.test(mdText) && /cold_fork_to_ready_ms/.test(mdText));
  assert.doesNotMatch(mdText, /SecretPlayerName/);
});

test('DaemonCore real wiring, async delivery timing, M3-C script_source/loot/missions, and MineflayerDriver telemetry', async (t) => {
  const core = new DaemonCore({ body: new FakeBodyAdapter({ inventory: { oak_planks: 4 } }), tracePath: null });
  t.after(() => core.close());
  await core.call('connect', { profile: 'local' });
  const after = core.events.seq;
  const r = await core.call('run_script', {
    request_id: 'measure',
    code: `await mc.observe({ what: 'state' }); await mc.equip({ item: 'oak_planks', destination: 'hand' }); await mc.use({ via: 'block', held: 'oak_planks', aim: { pos: { x: 1, y: 63, z: 0 }, normal: { x: 0, y: 1, z: 0 } }, want: { block: 'oak_planks' } }); try { await mc.window({ action: 'click', slot: 90 }); } catch {} return 123;`,
  });
  assert.equal(r.state, 'ok');
  const receipt = await core.call('status', { job_id: r.job_id });
  const ack = await core.call('get_events', { after, wait_s: 0, ack_job_id: r.job_id, ack_final_seq: r.final_event_seq });
  const snap = core.metricsSnapshot(), p = snap.tokens_and_payload;
  assert.deepEqual([p.stderr_emitted_chars, p.returned_chars_sent, p.job_finished_first_chars, p.job_finished_dup_chars, ack.events[0].acked, p.runtime_state.full_render_reasons.initial, snap.capability_errors['mc.window'].BAD_ARGUMENT], [r.stderr.length, 3, JSON.stringify(receipt).length, JSON.stringify(ack.events[0]).length, true, 1, 1]);
  assert.ok(p.runtime_state.raw_chars > 0 && p.runtime_state.projected_chars > 0);
  assert.deepEqual([snap.smoothness.phases.fork_to_ready_ms.calls, snap.smoothness.phases.first_rpc_ms.calls, snap.smoothness.phases.action_gap_ms.calls], [1, 1, 3]);
  assert.doesNotMatch(JSON.stringify(r), /fork_to_ready_ms|action_gaps_ms|place_walk_ms/);

  const task = Promise.withResolvers();
  const asyncCore = new DaemonCore({ body: new FakeBodyAdapter(), runner: { start: () => ({ done: task.promise, stop() {} }) }, syncWaitMs: 1, tracePath: null });
  t.after(() => asyncCore.close());
  await asyncCore.call('connect', { profile: 'local' });
  const aSeq = asyncCore.events.seq;
  assert.equal((await asyncCore.call('run_script', { code: 'return 42', request_id: 'slow' })).state, 'running');
  const doneP = asyncCore.active.done; task.resolve({ state: 'ok', effects: 'confirmed', returned: 42 }); await doneP;
  assert.equal(asyncCore.metricsSnapshot().tokens_and_payload.job_finished_first_chars, 0);
  const page = await asyncCore.call('get_events', { after: aSeq, wait_s: 0 }), chars = JSON.stringify(page.events[0]).length;
  assert.deepEqual([asyncCore.metricsSnapshot().tokens_and_payload.job_finished_first_chars, asyncCore.metricsSnapshot().tokens_and_payload.job_finished_dup_chars], [chars, 0]);
  await asyncCore.call('get_events', { after: aSeq, wait_s: 0 });
  assert.equal(asyncCore.metricsSnapshot().tokens_and_payload.job_finished_dup_chars, chars);

  const bodyM3 = new FakeBodyAdapter();
  let digCalls = 0;
  bodyM3.execute = async (cap, args) => cap === 'mc.dig'
    ? (digCalls++, { status: 'ok', effects: 'confirmed', obtained: 2, uncollected: [{ id: 501 }], ...(args?.requireDrops ? { dropsConfirmed: true } : {}) })
    : cap === 'mc.drop' ? { status: 'ok', effects: 'confirmed', item: 'cobblestone', count: 12, entityId: 707 }
    : cap === 'mc.attack' ? { status: 'ok', effects: 'confirmed', weaponSwapped: true } : { status: 'ok', effects: 'confirmed' };
  const customRunner = {
    start(sourceOrOpts, dispatch) {
      const done = (async () => {
        const trunc = { stdout_chars: 0, stdout_lines: 0, stderr_chars: 0, stderr_records: 0, returned_chars: 0 };
        if (typeof sourceOrOpts === 'string') {
          await dispatch('mc.dig', { pos: { x: 1, y: 64, z: 1 }, requireDrops: true, collect: true });
          await dispatch('mc.drop', { item: 'cobblestone', count: 12 });
          await dispatch('mc.attack', { entityId: 9 });
          return { state: 'ok', elapsed_ms: 25, api_calls: 3, effects: 'confirmed', stdout: '', stderr: '{"warn":"minor_detail"}', returned: { ok: true, count: digCalls }, truncated: trunc };
        }
        return { state: 'ok', elapsed_ms: 18, api_calls: 2, effects: 'confirmed', stdout: '', stderr: '', returned: { status: 'ok', candidates: [], count: 0, collected: 4 }, truncated: trunc };
      })();
      return { pid: 1, done, stop: () => done };
    },
  };
  const m3Core = new DaemonCore({ body: bodyM3, runner: customRunner, tracePath: null });
  t.after(() => m3Core.close());
  await m3Core.call('connect', { profile: 'local' });
  const inlineCode = 'return await mc.dig({ pos: { x: 1, y: 64, z: 1 }, requireDrops: true, collect: true });';
  assert.equal((await m3Core.call('run_script', { code: inlineCode, request_id: 'm3c-code' })).state, 'ok');
  assert.equal((await m3Core.call('run_script', { playbook: 'survey', params: { radius: 8 }, request_id: 'm3c-pb' })).state, 'ok');
  const m3s = m3Core.metricsSnapshot(), lc = m3s.smoothness.loot_and_combat;
  assert.deepEqual([m3s.tokens_and_payload.script_source.inline_jobs, m3s.tokens_and_payload.script_source.inline_code_chars, m3s.tokens_and_payload.script_source.playbook_jobs, lc.dig_obtained_items, lc.dig_uncollected_drops, lc.discarded_items, lc.discarded_stacks, lc.combat_weapon_swaps, m3s.smoothness.missions.total, m3s.smoothness.missions.completed], [1, inlineCode.length, 1, 2, 1, 12, 1, 1, 1, 1]);
  assert.ok(m3s.tokens_and_payload.script_source.playbook_call_chars > 0 && m3s.tokens_and_payload.stderr_emitted_bytes > 0 && m3s.tokens_and_payload.returned_emitted_bytes >= m3s.tokens_and_payload.returned_emitted_chars);
  assert.ok(m3s.v5_breakdown.sub_actions['mc.dig:require_drops:collect'] && m3s.v5_breakdown.sub_actions['mc.dig:drops'] === undefined);
  const m3Rep = renderMetricsReport(m3s);
  assert.ok(/source=\d+c \(inline=\d+c\/1j, playbook=\d+c\/1j\)/.test(m3Rep) && /Loot, Inventory & Combat:/.test(m3Rep) && /missions=1 \(ok=1/.test(m3Rep));

  const bot = Object.assign(new EventEmitter(), {
    _client: new EventEmitter(), registry: { blocksByStateId: [{ name: 'air' }, { name: 'stone' }], items: [{ name: 'air' }] },
    game: { dimension: 'overworld' }, entity: { position: { x: 0, y: 64, z: 0 }, yaw: 0, pitch: 0, effects: {} },
    entities: { a: {}, b: {} }, player: { ping: 12 }, inventory: { slots: Array(46).fill(null), emptySlotCount: () => 36 }, blockAt: () => ({ name: 'air' }), end() {},
  });
  const driver = createMineflayerDriver({ name: 'local', host: '127.0.0.1', port: 25565, version: '1.20.1', username: 'GeminiOVO', auth: 'offline' }, { createBotImpl: () => bot, loadPathfinder() {} });
  t.after(() => driver.disconnect());
  await driver.connect(1);
  bot._client.emit('window_items', { windowId: 0, items: Array(46).fill({ present: false }) });
  bot._client.emit('block_change', { location: { x: 1, y: 64, z: 1 }, type: 1 });
  bot.emit('physicsTick'); await new Promise((r) => setTimeout(r, 20)); bot.emit('physicsTick'); bot.emit('spawn');
  await driver.waitForSpawn(1);
  const tlm = driver.telemetry();
  assert.deepEqual([tlm.connected, tlm.ping_ms, tlm.loaded_entities, tlm.block_packets, tlm.inventory_packets], [true, 12, 2, 1, 1]);
  assert.ok(typeof tlm.tick_avg_ms === 'number' && tlm.tick_avg_ms >= 0 && typeof tlm.est_tps === 'number' && tlm.est_tps > 0);
});

test('request_id correlation across HTTP/Arbiter/Body/Runner, single-pass HTTP metrics, and logs-inspect --request/--plan filters', async (t) => {
  assert.deepEqual([estimateTokensFromSizes(0, 0), estimateTokensFromSizes(8, 8), estimateTokensFromSizes(4, 8)], [0, 2, 3]);

  const dir = makeTempDir(t, 'gvo-corr-');
  const tracePath = join(dir, 'trace.ndjson');
  const body = new FakeBodyAdapter({ inventory: { oak_planks: 4 } });
  const observedCtxReqIds = [];
  const origExec = body.execute.bind(body);
  body.execute = async (cap, args, ctx) => {
    observedCtxReqIds.push({ cap, request_id: ctx?.request_id ?? null });
    return origExec(cap, args, ctx);
  };
  const core = new DaemonCore({ body, tracePath, syncWaitMs: 4000, ownerAck: false, ambientChat: false });
  const secret = 'corr-secret-key';
  const server = await new PrivateHttpServer({ core, secret, port: 0 }).listen();
  const client = new DaemonClient({ port: server.port, secret, heartbeatIntervalMs: 0 });
  t.after(async () => { await client.close(); await server.close(); await core.close(); });

  // Non-request_id tools over HTTP mint fallback req_* IDs and avoid duplicate JSON.stringify in DaemonCore.call().
  await client.call('status', {});
  await client.call('connect', { profile: 'local' });
  await client.call('memory', { action: 'knowledge_search', query: 'blaze' });
  const runRes = await client.call('run_script', {
    request_id: 'req-e2e-corr-42',
    code: 'await mc.observe({ what: "state" }); await mc.equip({ item: "oak_planks", destination: "hand" }); return { ok: true };',
  });
  assert.equal(runRes.state, 'ok');
  assert.ok(observedCtxReqIds.length >= 2);
  assert.ok(observedCtxReqIds.every((row) => row.request_id === 'req-e2e-corr-42'), JSON.stringify(observedCtxReqIds));

  // Verify ScriptRunner onTrace wiring forwards runner.* events into FlightRecorder.
  core.runner.onTrace?.({ event: 'runner.cold_fork', ms: 42, pid: 1234 });
  core.runner.onTrace?.({ cat: 'runner', event: 'rss_evict', reason: 'rss_limit', rssBytes: 200_000_000 });
  core.runner.onTrace?.({ event: 'runner.idle_timeout', reason: 'idle_timeout', idleTimeoutMs: 25000 });
  core.runner.onTrace?.({ event: 'runner.kill', reason: 'wall_timeout' });

  await client.call('stop', {});
  const snap = core.metricsSnapshot();
  assert.ok(snap.tokens_and_payload.request_chars > 0 && snap.tokens_and_payload.response_chars > 0);
  assert.ok(snap.tokens_and_payload.est_total_tokens > 0);

  await core.trace.flush();
  const traceEvents = parseTraceLines(readFileSync(tracePath, 'utf8'));
  const mcpEvents = traceEvents.filter((e) => e.cat === 'mcp');
  for (const name of ['status', 'connect', 'memory', 'stop']) {
    const ev = mcpEvents.find((e) => e.event === name);
    assert.ok(ev && typeof ev.request_id === 'string' && ev.request_id.startsWith('req_'), `expected fallback req_* for ${name}`);
  }
  const leaseAcquire = traceEvents.find((e) => e.cat === 'lease' && e.event === 'acquire' && e.job_id === runRes.job_id);
  assert.equal(leaseAcquire?.request_id, 'req-e2e-corr-42');
  const runnerEvents = traceEvents.filter((e) => e.cat === 'runner').map((e) => e.event);
  for (const evName of ['cold_fork', 'rss_evict', 'idle_timeout', 'kill']) {
    assert.ok(runnerEvents.includes(evName), `expected runner.${evName} in ${runnerEvents.join(',')}`);
  }

  // logs-inspect --request and --plan filters (helper + CLI).
  const parsed = parseLogsArgs(['--request', 'req-e2e', '--plan', 'plan-7']);
  assert.deepEqual([parsed.request, parsed.plan], ['req-e2e', 'plan-7']);
  const synthetic = [
    { ts: '2026-12-06T00:00:01.000Z', level: 'info', epoch: 1, job_id: 'j1', plan_id: 'plan-alpha', request_id: 'req-e2e-corr-42', cat: 'mcp', event: 'run_script', ok: true },
    { ts: '2026-12-06T00:00:02.000Z', level: 'info', epoch: 1, job_id: 'j2', plan_id: 'plan-beta', request_id: 'req-other-99', cat: 'mcp', event: 'status', ok: true },
  ];
  assert.equal(filterTraceEvents(synthetic, { request: 'req-e2e' }).length, 1);
  assert.equal(filterTraceEvents(synthetic, { plan: 'plan-beta' }).length, 1);

  const reqCli = spawnSync(process.execPath, [LOGS_SCRIPT, '--file', tracePath, '--request', 'req-e2e-corr'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(reqCli.status, 0, reqCli.stderr);
  assert.match(reqCli.stdout, /mcp\.run_script/);
  assert.doesNotMatch(reqCli.stdout, /mcp\.status/);

  const planTracePath = join(dir, 'plan-trace.ndjson');
  writeFileSync(planTracePath, synthetic.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
  const planCli = spawnSync(process.execPath, [LOGS_SCRIPT, '--file', planTracePath, '--plan', 'plan-alpha'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(planCli.status, 0, planCli.stderr);
  assert.match(planCli.stdout, /plan=plan-alpha/);
  assert.doesNotMatch(planCli.stdout, /plan-beta/);
});

test('Wave 1C: computeDiagnosis triggers token_bloat, reflex_storm, queue_pause_rate, and reach_thrash alerts', () => {
  const bloated = {
    uptime_ms: 60_000,
    tokens_and_payload: {
      mcp_calls_total: 20,
      est_request_tokens: 15_000,
      est_response_tokens: 20_000,
      est_total_tokens: 35_000,
      runtime_state: { renders: 5, saved_pct: 70 },
    },
    smoothness: {
      scripts: { jobs_total: 6 },
      reflex: { total: 24, succeeded: 20, failed: 4 },
      queue: { enqueued: 10, drained: 3, paused: 7 },
      capabilities: { 'mc.dig': { calls: 12, errors: 0 } },
    },
    v5_breakdown: {
      block_reasons: { out_of_reach: 9 },
    },
    error_codes: { OUT_OF_REACH: 9 },
  };
  const diag = computeDiagnosis(bloated);
  const codes = new Set(diag.alerts.map((a) => a.code));
  assert.equal(diag.health, 'warn');
  for (const expected of ['token_bloat', 'reflex_storm', 'queue_pause_rate', 'reach_thrash']) {
    assert.ok(codes.has(expected), `expected alert ${expected} in ${[...codes].join(',')}`);
  }

  const healthy = {
    uptime_ms: 300_000,
    tokens_and_payload: { mcp_calls_total: 20, est_total_tokens: 4000, runtime_state: { renders: 5, saved_pct: 80 } },
    smoothness: {
      scripts: { jobs_total: 10 },
      reflex: { total: 5, succeeded: 5, failed: 0 },
      queue: { enqueued: 10, drained: 9, paused: 1 },
      capabilities: { 'mc.dig': { calls: 20, errors: 0 } },
    },
    v5_breakdown: { block_reasons: { out_of_reach: 1 } },
    error_codes: {},
  };
  const okDiag = computeDiagnosis(healthy);
  assert.equal(okDiag.health, 'ok');
  assert.deepEqual(okDiag.alerts, []);
});
