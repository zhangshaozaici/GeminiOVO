import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  API_VERSION,
  CONNECTION_STATES as C,
  ERROR_CODES as E,
  PROTOCOL_VERSION,
} from '../../dist/contracts/index.js';
import {
  DaemonCore,
  FlightRecorder,
  MemoryStore,
  MetricsTracker,
  PrivateHttpServer,
} from '../../dist/daemon/index.js';
import { KnowledgeAdvisor } from '../../dist/daemon/knowledge-advisor.js';
import { DaemonClient, StdioMcpBridge, lineTransport } from '../../dist/bridge/index.js';
import { createAutoStarter } from '../../dist/bridge/cli.js';
import { FakeBodyAdapter } from '../../dist-test/fake-body-adapter.js';
import { ScriptRunner } from '../../dist/runner/index.js';
import { OwnerRegistry } from '../../dist/policy/index.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const DAEMON_CLI_PATH = resolve(ROOT, 'dist/daemon/cli.js');

function makeTempDir(t, prefix = 'gvo-resil-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function freeLoopbackPort() {
  const s = createServer();
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const { port } = s.address();
  await new Promise((r) => s.close(r));
  return port;
}

test('PrivateHttpServer readiness gate (503 DAEMON_STARTING), attachCore, keepAliveTimeout, maxSessions cap, and stale controller TTL', async (t) => {
  const secret = 'a'.repeat(64);
  const server = await new PrivateHttpServer({
    core: null,
    secret,
    port: 0,
    maxSessions: 2,
    controllerHeartbeatTtlMs: 250,
  }).listen();
  const core = new DaemonCore({ body: new FakeBodyAdapter(), tracePath: null, metricsPath: null, memoryDir: null, ambientChat: false });
  t.after(async () => { await server.close(); await core.close(); });

  assert.equal(server.server.keepAliveTimeout, 60_000);

  // /health and /challenge stay safe while core is null; /call and /attach return 503 DAEMON_STARTING.
  const healthBefore = await (await fetch(`http://127.0.0.1:${server.port}/health`)).json();
  assert.deepEqual([healthBefore.ok, healthBefore.ready, healthBefore.starting], [true, false, true]);

  const callBefore = await fetch(`http://127.0.0.1:${server.port}/call`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'status', args: {} }),
  });
  assert.equal(callBefore.status, 503);
  const callBeforeBody = await callBefore.json();
  assert.deepEqual([callBeforeBody.ok, callBeforeBody.error?.code, callBeforeBody.retryable], [false, 'DAEMON_STARTING', true]);

  const nonce = 'b'.repeat(64);
  const chRes = await fetch(`http://127.0.0.1:${server.port}/challenge`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ protocol_version: PROTOCOL_VERSION, api_version: API_VERSION, client_nonce: nonce }),
  });
  assert.equal(chRes.status, 200);
  const chData = await chRes.json();
  assert.equal(chData.ready, false);

  const attachBefore = await fetch(`http://127.0.0.1:${server.port}/attach`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      protocol_version: PROTOCOL_VERSION,
      api_version: API_VERSION,
      client_nonce: nonce,
      server_nonce: chData.server_nonce,
      proof: server.proof('client', nonce, chData.server_nonce),
    }),
  });
  assert.equal(attachBefore.status, 503);
  assert.equal((await attachBefore.json()).error?.code, 'DAEMON_STARTING');

  // DaemonClient retries through 503 DAEMON_STARTING until attachCore(core) completes.
  const c1 = new DaemonClient({ port: server.port, secret, attachRetryMs: 1000, heartbeatIntervalMs: 0 });
  const c2 = new DaemonClient({ port: server.port, secret, attachRetryMs: 1000, heartbeatIntervalMs: 0 });
  const c3 = new DaemonClient({ port: server.port, secret, attachRetryMs: 1000, heartbeatIntervalMs: 0 });
  t.after(async () => { await c1.close(); await c2.close(); await c3.close(); });

  setTimeout(() => server.attachCore(core), 50);
  const st = await c1.call('status');
  assert.equal(st.daemon_instance_id, core.instanceId);

  // c1 takes control; c2 and c3 test maxSessions=2 eviction (non-controller c2 evicted, c1 preserved).
  await c1.call('connect', { profile: 'local' });
  await c2.call('status');
  assert.equal(server.sessions.size, 2);
  await c1.post('/heartbeat', {});
  await c3.call('status');
  assert.equal(server.sessions.size, 2);
  assert.ok(c1.token && core.controller !== null);

  // While c1 sends /heartbeat, controller lease stays active and c3 is blocked with BODY_BUSY.
  const hb = await c1.post('/heartbeat', {});
  assert.deepEqual([hb.ok, hb.controller], [true, true]);
  await assert.rejects(c3.call('say', { text: 'blocked', request_id: 'hb-1' }), { code: E.BODY_BUSY });

  // Once c1 stops heartbeating past controllerHeartbeatTtlMs (250ms), c3 automatically reclaims control.
  await sleep(320);
  const sayRes = await c3.call('say', { text: 'reclaimed', request_id: 'hb-2' });
  assert.equal(sayRes.sent, true);

  // maxSessions=1 rejects a second client with 429 when the sole session is an active non-expired controller.
  const core1 = new DaemonCore({ body: new FakeBodyAdapter(), tracePath: null, metricsPath: null, memoryDir: null, ambientChat: false });
  const srvCap = await new PrivateHttpServer({ core: core1, secret, port: 0, maxSessions: 1, controllerHeartbeatTtlMs: 10_000 }).listen();
  const capA = new DaemonClient({ port: srvCap.port, secret, heartbeatIntervalMs: 0 });
  const capB = new DaemonClient({ port: srvCap.port, secret, heartbeatIntervalMs: 0 });
  t.after(async () => { await capA.close(); await capB.close(); await srvCap.close(); await core1.close(); });
  await capA.call('connect', { profile: 'local' });
  await assert.rejects(capB.call('status'), { code: E.LIMIT_EXCEEDED });
});

test('Daemon CLI startup lockfile blocks duplicate live daemon, recovers stale lock, scrubs stderr, logs unhandledRejection, and createAutoStarter respects lockfile', async (t) => {
  const dir = makeTempDir(t, 'gvo-lock-');
  const profilesPath = join(dir, 'profiles.json');
  const secretPath = join(dir, 'daemon.key');
  const tracePath = join(dir, 'trace.ndjson');
  const metricsPath = join(dir, 'metrics.json');
  const memoryDir = join(dir, 'memory');
  const lockPath = join(dir, 'daemon-test.lock');
  writeFileSync(
    profilesPath,
    JSON.stringify({
      defaultProfile: 'local',
      profiles: { local: { host: '127.0.0.1', port: 25565, version: '1.20.1', username: 'Bot', auth: 'offline', owners: ['Alex'] } },
    }),
  );

  // 1) Pre-populate lockfile with current live PID -> spawned daemon CLI exits cleanly (code 0) with diagnostic.
  writeFileSync(lockPath, JSON.stringify({ pid: process.pid, version: API_VERSION, port: 39471, startedAt: new Date().toISOString() }));
  const port = await freeLoopbackPort();
  const dupExit = await new Promise((resolveExit, rejectExit) => {
    const child = spawn(process.execPath, [DAEMON_CLI_PATH], {
      cwd: ROOT,
      env: {
        ...process.env,
        GEMINI_OVO_PROFILES_PATH: profilesPath,
        GEMINI_OVO_SECRET_PATH: secretPath,
        GEMINI_OVO_TRACE_PATH: tracePath,
        GEMINI_OVO_METRICS_PATH: metricsPath,
        GEMINI_OVO_MEMORY_DIR: memoryDir,
        GEMINI_OVO_LOCK_PATH: lockPath,
        GEMINI_OVO_DAEMON_HOST: '127.0.0.1',
        GEMINI_OVO_DAEMON_PORT: String(port),
        GEMINI_OVO_PREWARM: '0',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    const killer = setTimeout(() => { child.kill('SIGKILL'); rejectExit(new Error(`Duplicate daemon hung: ${stderr}`)); }, 15000);
    child.on('exit', (code) => { clearTimeout(killer); resolveExit({ code, stderr }); });
  });
  assert.equal(dupExit.code, 0, dupExit.stderr);
  assert.match(dupExit.stderr, new RegExp(`already running.*pid=${process.pid}`));

  // 2) createAutoStarter sees live lockfile and skips duplicate spawn; dead PID lockfile triggers spawn.
  let spawnCalls = 0;
  const fakeSpawn = () => {
    spawnCalls++;
    const child = Object.assign(new EventEmitter(), { pid: 55111, unref() {} });
    queueMicrotask(() => child.emit('spawn'));
    return child;
  };
  const starterLive = createAutoStarter({
    logPath: join(dir, 'bridge.log'),
    secretPath,
    port,
    lockPath,
    env: {},
    spawnImpl: fakeSpawn,
  });
  assert.deepEqual(await starterLive(), { pid: process.pid, existing: true });
  assert.equal(spawnCalls, 0);

  // Overwrite lockfile with a dead PID -> createAutoStarter spawns normally.
  writeFileSync(lockPath, JSON.stringify({ pid: 99999999, version: '0.7.1', port }));
  assert.deepEqual(await starterLive(), { pid: 55111 });
  assert.equal(spawnCalls, 1);

  // 3) Stale lockfile recovery + unhandledRejection stderr scrubbing + FlightRecorder trace.
  const secretToken = 'f'.repeat(64);
  const launcher = join(dir, 'rej-launcher.mjs');
  writeFileSync(
    launcher,
    [
      `await import(${JSON.stringify(pathToFileURL(DAEMON_CLI_PATH).href)});`,
      `Promise.reject(new Error('boom Bearer super-secret-tok ${secretToken}'));`,
      `setTimeout(() => process.emit('SIGTERM'), 120);`,
    ].join('\n'),
  );
  const staleRes = await new Promise((resolveExit, rejectExit) => {
    const child = spawn(process.execPath, [launcher], {
      cwd: ROOT,
      env: {
        ...process.env,
        GEMINI_OVO_PROFILES_PATH: profilesPath,
        GEMINI_OVO_SECRET_PATH: secretPath,
        GEMINI_OVO_TRACE_PATH: tracePath,
        GEMINI_OVO_METRICS_PATH: metricsPath,
        GEMINI_OVO_MEMORY_DIR: memoryDir,
        GEMINI_OVO_LOCK_PATH: lockPath,
        GEMINI_OVO_DAEMON_HOST: '127.0.0.1',
        GEMINI_OVO_DAEMON_PORT: String(port),
        GEMINI_OVO_PREWARM: '0',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    const killer = setTimeout(() => { child.kill('SIGKILL'); rejectExit(new Error(`Daemon hung: ${stderr}`)); }, 15000);
    child.on('exit', (code) => { clearTimeout(killer); resolveExit({ code, stderr }); });
  });
  assert.equal(staleRes.code, 0, staleRes.stderr);
  assert.match(staleRes.stderr, /unhandledRejection/);
  assert.match(staleRes.stderr, /Bearer \[REDACTED\]/);
  assert.match(staleRes.stderr, /\[REDACTED_SECRET\]/);
  assert.ok(!staleRes.stderr.includes('super-secret-tok'));
  assert.ok(!staleRes.stderr.includes(secretToken));
  assert.equal(existsSync(lockPath), false, 'Lockfile should be cleaned up on graceful shutdown');
  const traces = readFileSync(tracePath, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
  assert.ok(traces.some((ev) => ev.event === 'unhandled_rejection'));
});

test('DaemonClient periodic heartbeat, attach read idle timeout, and default /call timeout', async (t) => {
  const secret = 'c'.repeat(64);
  const core = new DaemonCore({ body: new FakeBodyAdapter(), tracePath: null, metricsPath: null, memoryDir: null, ambientChat: false });
  const server = await new PrivateHttpServer({
    core,
    secret,
    port: 0,
    heartbeatMs: 60_000,
    controllerHeartbeatTtlMs: 90,
  }).listen();
  t.after(async () => { await server.close(); await core.close(); });

  // 1) Periodic client /heartbeat keeps controller alive past controllerHeartbeatTtlMs.
  const c1 = new DaemonClient({ port: server.port, secret, heartbeatIntervalMs: 25, attachIdleTimeoutMs: 60_000 });
  const c2 = new DaemonClient({ port: server.port, secret, heartbeatIntervalMs: 0, attachIdleTimeoutMs: 60_000 });
  t.after(async () => { await c1.close(); await c2.close(); });

  await c1.call('connect', { profile: 'local' });
  await sleep(140);
  await assert.rejects(c2.call('say', { text: 'still held', request_id: 'hb-alive' }), { code: E.BODY_BUSY });

  // 2) Read idle timeout on /attach stream triggers invalidation & reconnect.
  const idleClient = new DaemonClient({ port: server.port, secret, heartbeatIntervalMs: 0, attachIdleTimeoutMs: 60 });
  t.after(() => idleClient.close());
  await idleClient.call('status');
  const gen1 = idleClient.sessionGen;
  assert.ok(idleClient.token);
  await sleep(120);
  assert.equal(idleClient.token, null, 'Idle /attach stream should invalidate stale session');
  await idleClient.call('status');
  assert.ok(idleClient.sessionGen > gen1 && idleClient.token);

  // 3) Default /call timeout honors wait_s and aborts hung /call requests with E.TIMEOUT.
  assert.equal(idleClient._resolveRequestTimeoutMs('/call', { args: {} }), 45_000);
  assert.equal(idleClient._resolveRequestTimeoutMs('/call', { args: { wait_s: 20 } }), 50_000);

  let holdRes = null;
  const slowCore = {
    instanceId: 'slow-inst',
    controller: null,
    detach() {},
    call() {
      return new Promise((resolve) => { holdRes = resolve; });
    },
  };
  const slowSrv = await new PrivateHttpServer({ core: slowCore, secret, port: 0, heartbeatMs: 60_000 }).listen();
  const timeoutClient = new DaemonClient({ port: slowSrv.port, secret, requestTimeoutMs: 70, heartbeatIntervalMs: 0 });
  t.after(async () => { holdRes?.({}); await timeoutClient.close(); await slowSrv.close(); });
  await assert.rejects(timeoutClient.call('status', {}), { code: E.TIMEOUT });
});

test('StdioMcpBridge bounds concurrent in-flight dispatches, bypasses cancel notifications, and lineTransport respects drain backpressure', async (t) => {
  // 1) Concurrency bound (maxInFlight = 2) + cancel bypass.
  let active = 0;
  let peak = 0;
  const gates = new Map();
  const started = [];
  const client = {
    sessionGen: 1,
    daemonInstanceId: 'inst-1',
    async call(_name, args, { signal }) {
      active++;
      peak = Math.max(peak, active);
      const tag = args.tag;
      started.push(tag);
      const d = Promise.withResolvers();
      gates.set(tag, d);
      signal?.addEventListener('abort', () => d.reject(new Error('aborted')), { once: true });
      try {
        return await d.promise;
      } finally {
        active--;
      }
    },
  };
  let receive;
  const replies = [];
  const bridge = new StdioMcpBridge({ client, maxInFlight: 2 }).start({
    listen: (fn) => { receive = fn; },
    send: (line) => { replies.push(JSON.parse(line)); },
  });
  t.after(() => bridge.close());

  await receive(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }));
  await receive(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }));

  const reqPromises = [];
  for (let i = 1; i <= 5; i++) {
    reqPromises.push(receive(JSON.stringify({ jsonrpc: '2.0', id: 10 + i, method: 'tools/call', params: { name: 'status', arguments: { tag: `r${i}` } } })));
  }
  await sleep(15);
  assert.equal(peak, 2, 'Peak concurrent dispatches must not exceed maxInFlight=2');
  assert.deepEqual(started, ['r1', 'r2']);

  // Cancel r1 while maxInFlight is completely full -> notification bypasses semaphore immediately.
  await receive(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 11 } }));
  await sleep(15);
  assert.ok(started.includes('r3'), 'Canceling r1 should immediately admit queued r3');
  assert.equal(peak, 2);

  for (const tag of ['r2', 'r3', 'r4', 'r5']) {
    while (!gates.has(tag)) await sleep(5);
    gates.get(tag).resolve({ ok: true, tag });
  }
  await Promise.all(reqPromises);
  assert.equal(peak, 2);

  // 2) lineTransport queues writes while output.write() returns false and flushes on drain.
  const input = new PassThrough();
  const written = [];
  const flushed = [];
  let allowImmediate = false;
  const mockOut = Object.assign(new EventEmitter(), {
    destroyed: false,
    writableEnded: false,
    write(chunk, cb) {
      written.push(chunk.trim());
      if (typeof cb === 'function') cb(null);
      return allowImmediate;
    },
  });
  const transport = lineTransport(input, mockOut);
  t.after(() => { transport.close(); input.destroy(); });

  assert.equal(transport.send('{"seq":1}', (err) => flushed.push(['1', err])), false);
  assert.equal(transport.send('{"seq":2}', (err) => flushed.push(['2', err])), false);
  assert.equal(transport.send('{"seq":3}', (err) => flushed.push(['3', err])), false);
  assert.deepEqual(written, ['{"seq":1}'], 'Queued lines must wait for drain before calling output.write');

  allowImmediate = true;
  mockOut.emit('drain');
  assert.deepEqual(written, ['{"seq":1}', '{"seq":2}', '{"seq":3}']);
  assert.deepEqual(flushed, [['1', null], ['2', null], ['3', null]]);
});

test('DaemonCore serializes death->respawn cleanup, audits playbook override SHA-256, and sanitizes inbound chat', async (t) => {
  // 1) Rapid death -> respawn serializes stopControls() without tripping arbiter.dirty.
  const body = new FakeBodyAdapter();
  let inFlightStops = 0;
  let maxConcurrentStops = 0;
  let totalStops = 0;
  body.stopControls = async () => {
    inFlightStops++;
    totalStops++;
    maxConcurrentStops = Math.max(maxConcurrentStops, inFlightStops);
    await sleep(30);
    inFlightStops--;
    return true;
  };
  const core = new DaemonCore({
    body,
    owners: new OwnerRegistry({ owners: ['Alex'] }),
    ownerAck: false,
    ambientChat: false,
    tracePath: null,
    metricsPath: null,
    memoryDir: null,
  });
  t.after(() => core.close());
  await core.call('connect', { profile: 'local' });

  const lease = core.arbiter.acquire('job-life', core.epoch);
  body.emit('lifecycle', { epoch: core.epoch, type: 'death' });
  assert.equal(lease.signal.aborted, true);
  body.emit('lifecycle', { epoch: core.epoch, type: 'respawn' });
  await sleep(100);
  assert.equal(maxConcurrentStops, 1, 'stopControls must never run concurrently across death->respawn');
  assert.ok(totalStops >= 1);
  assert.equal(core.arbiter.dirty, false);
  assert.equal(core.state, C.READY);

  // 2) Inbound chat sanitization: control chars stripped, length <= 256, untrusted: true, owner intent preserved.
  const longStranger = 'hi\x00\x07\x1f' + 'X'.repeat(300) + '\x7f';
  body.emit('chat', { epoch: core.epoch, name: 'Stranger', text: longStranger });
  const strangerEv = core.events.rows.at(-1).event;
  assert.equal(strangerEv.type, 'chat');
  assert.equal(strangerEv.untrusted, true);
  assert.equal(strangerEv.text.length, 256);
  assert.ok(!/[\x00-\x1f\x7f]/.test(strangerEv.text));

  body.emit('chat', { epoch: core.epoch, name: 'Alex', text: '\x00停下\x1b不要动' });
  const ownerEv = core.events.rows.map((r) => r.event).findLast((ev) => ev.type === 'query');
  const haltEv = core.events.rows.at(-1).event;
  assert.equal(ownerEv?.type, 'query');
  assert.equal(ownerEv?.untrusted, true);
  assert.equal(ownerEv?.owner_intent, 'stop');
  assert.equal(ownerEv?.text, '停下不要动');
  assert.equal(haltEv.type, 'owner_halt');
  assert.equal(haltEv.text, '停下不要动');
  assert.equal(core.stopLatch.halted, true);

  // 3) Playbook override loaded audit logs warn trace with override name + real unredacted SHA-256.
  const ovDir = makeTempDir(t, 'gvo-ov-');
  const ovFile = join(ovDir, 'survey.js');
  const ovSource = 'export async function run() { return { status: "ok", kind: "blocks", count: 0, candidates: [] }; }\n';
  writeFileSync(ovFile, ovSource, 'utf8');
  if (process.platform !== 'win32') chmodSync(ovFile, 0o600);
  const expectedSha = createHash('sha256').update(ovSource).digest('hex');

  const ovCore = new DaemonCore({
    body: new FakeBodyAdapter(),
    runner: new ScriptRunner(),
    playbookOverrideDir: ovDir,
    tracePath: null,
    metricsPath: null,
    memoryDir: null,
    ambientChat: false,
  });
  t.after(() => ovCore.close());
  await ovCore.call('connect', { profile: 'local' });
  const ovRes = await ovCore.call('run_script', {
    request_id: 'ov-audit-1',
    playbook: 'survey',
    params: { kind: 'blocks' },
  });
  assert.equal(ovRes.state, 'ok');
  const auditTrace = ovCore.trace.recent(30).find((ev) => ev.event === 'playbook_override_loaded');
  assert.ok(auditTrace, 'Expected playbook_override_loaded trace event');
  assert.equal(auditTrace.level, 'warn');
  assert.equal(auditTrace.detail?.overrides?.[0]?.name, 'survey');
  assert.equal(auditTrace.detail?.overrides?.[0]?.sha256, expectedSha);
});

test('FlightRecorder sync/async order & error counters, MetricsTracker serialization & bounds, MemoryStore debounce/prune, KnowledgeAdvisor bounds', async (t) => {
  const dir = makeTempDir(t, 'gvo-persist-');

  // 1) FlightRecorder: same-tick flush() + urgent record() preserves ordering; failed flush tracks flushErrors/droppedEntries.
  const tracePath = join(dir, 'order.ndjson');
  const fr = new FlightRecorder({ tracePath, flushIntervalMs: 60_000, batchSize: 100 });
  fr.record({ cat: 'rpc', event: 'first_async', ok: true });
  void fr.flush();
  fr.record({ cat: 'conn', event: 'death', level: 'error', ok: false, urgent: true });
  await fr.close();
  const orderedEvents = readFileSync(tracePath, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l).event);
  assert.deepEqual(orderedEvents, ['first_async', 'death']);

  const badTracePath = join(dir, 'dir-blocker');
  mkdirSync(badTracePath);
  const frErr = new FlightRecorder({ tracePath: badTracePath, flushIntervalMs: 60_000, batchSize: 100 });
  frErr.record({ cat: 'rpc', event: 'will_fail', ok: true });
  await frErr.flush();
  assert.ok(frErr.flushErrors >= 1 && frErr.droppedEntries >= 1);
  await frErr.close();

  // 2) MetricsTracker: serialized concurrent flushNow() + bounded dynamic-key maps.
  const metricsPath = join(dir, 'metrics.json');
  const mt = new MetricsTracker({ metricsPath });
  for (let i = 0; i < 100; i++) {
    mt.recordError(`ERR_${i}`);
    mt.recordRuntimeRender({ fullReason: `reason_${i}` });
    mt.recordCapability({ id: `mc.cap_${i}`, errorCode: `CAP_ERR_${i}` });
    mt.recordReflex({ action: `act_${i}`, ok: false, errorCode: `RF_${i}`, preempted: true });
    mt.recordBackoffSuppression({ reason: `bo_${i}`, count: 2 });
    mt.recordReturnEvent({ event: 'cancelled', reason: `cr_${i}` });
    mt.recordProgressReport({ firstBlockerCode: `fb_${i}` });
  }
  const snap = mt.snapshot({ includeDiagnosis: false });
  assert.ok(Object.keys(snap.error_codes).length <= 64 && snap.error_codes.__other__ > 0);
  assert.ok(Object.keys(snap.tokens_and_payload.runtime_state.full_render_reasons).length <= 64);
  assert.ok(Object.keys(snap.capability_errors).length <= 64);
  assert.ok(Object.keys(snap.smoothness.reflex.actions).length <= 64 && snap.smoothness.reflex.actions.__other__.calls > 0);
  assert.ok(Object.keys(snap.smoothness.reflex.preempted_actions).length <= 64);
  assert.ok(Object.keys(snap.smoothness.reflex.failures).length <= 64);
  assert.ok(Object.keys(snap.smoothness.reflex.backoff_reasons).length <= 64);
  assert.ok(Object.keys(snap.smoothness.reflex.leash_returns.cancel_reasons).length <= 64);
  assert.ok(Object.keys(snap.smoothness.progress_reports.first_blockers).length <= 64);

  let seq = 0;
  await Promise.all(Array.from({ length: 10 }, () => mt.flushNow(() => ({ seq: ++seq }))));
  assert.equal(JSON.parse(readFileSync(metricsPath, 'utf8')).seq, 10);

  // 3) MemoryStore: debounce coalescing, #writeQueues pruning, and flush transient read failure warning.
  const memDir = join(dir, 'mem');
  const ms = new MemoryStore({ dir: memDir, writeDebounceMs: 60 });
  await ms.load({ worldKey: 'deb', profile: 'deb' });
  let enqueueCount = 0;
  const origEnqueue = ms._enqueueWrite.bind(ms);
  ms._enqueueWrite = (...args) => { enqueueCount++; return origEnqueue(...args); };
  for (let i = 0; i < 15; i++) {
    ms.remember({ worldKey: 'deb', profile: 'deb', scope: 'world', id: `n-${i}`, text: `rapid ${i}` });
  }
  assert.equal(enqueueCount, 0, 'Rapid writes should be debounced');
  await ms.flush();
  assert.equal(enqueueCount, 1, '15 rapid writes should coalesce into 1 disk write on flush');
  assert.equal(ms.writeQueueSize, 0, 'Settled #writeQueues entries must be pruned');

  const badWorldPath = ms._worldFilePath('transient_fail');
  mkdirSync(badWorldPath, { recursive: true });
  await ms.loadWorld('transient_fail');
  await ms.flush();
  assert.ok(ms.warnings.some((w) => w.code === 'memory_flush_transient_read_failures'));

  // 4) KnowledgeAdvisor: bounded #seen Map + stale epoch pruning.
  const ka = new KnowledgeAdvisor({ maxSeen: 8 });
  for (let i = 0; i < 20; i++) {
    ka._markShown(`card_${i}`, 'overworld', 1, 1000 + i);
  }
  assert.equal(ka.seenSize, 8);
  ka._markShown('card_new', 'overworld', 2, 2000);
  assert.equal(ka.seenSize, 1, 'Advancing epoch must prune stale entries from earlier epochs');
});

test('PrivateHttpServer emits cat:http FlightRecorder traces for 403 auth, 409 version mismatch, 408 body timeout, eviction, and controller detach/expiry', async (t) => {
  const secret = 'e'.repeat(64);
  const trace = new FlightRecorder({ recentCapacity: 64 });
  const core = new DaemonCore({
    body: new FakeBodyAdapter(),
    trace,
    metricsPath: null,
    memoryDir: null,
    ambientChat: false,
  });
  const server = await new PrivateHttpServer({
    core,
    secret,
    port: 0,
    trace,
    bodyTimeoutMs: 40,
    maxSessions: 2,
    controllerHeartbeatTtlMs: 70,
  }).listen();
  t.after(async () => { await server.close(); await core.close(); });

  // 1) 403 auth_failed
  const authRes = await fetch(`http://127.0.0.1:${server.port}/call`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer invalid' },
    body: JSON.stringify({ name: 'status', args: {} }),
  });
  assert.equal(authRes.status, 403);

  // 2) 409 version_mismatch
  const verRes = await fetch(`http://127.0.0.1:${server.port}/challenge`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ protocol_version: '0.0.0', api_version: API_VERSION, client_nonce: 'a'.repeat(64) }),
  });
  assert.equal(verRes.status, 409);

  // 3) 408 body_timeout
  await new Promise((resolveDone) => {
    const req = http.request({
      host: '127.0.0.1',
      port: server.port,
      path: '/challenge',
      method: 'POST',
      headers: { host: `127.0.0.1:${server.port}`, 'content-type': 'application/json', 'content-length': '64' },
    });
    req.on('response', (res) => { res.resume(); res.on('end', resolveDone); });
    req.on('error', () => resolveDone());
    req.write('{"partial":');
  });

  // 4) capacity eviction + controller_heartbeat_expired + explicit controller_detach
  const c1 = new DaemonClient({ port: server.port, secret, heartbeatIntervalMs: 0, diagnostics: null });
  const c2 = new DaemonClient({ port: server.port, secret, heartbeatIntervalMs: 0, diagnostics: null });
  const c3 = new DaemonClient({ port: server.port, secret, heartbeatIntervalMs: 0, diagnostics: null });
  t.after(async () => { await c1.close(); await c2.close(); await c3.close(); });

  await c1.call('connect', { profile: 'local' });
  await c2.call('status');
  await c3.call('status'); // Evicts c2 for capacity
  await sleep(95);
  await c3.call('say', { text: 'takeover', request_id: 'http-trace-takeover' }); // Reaps stale controller c1
  await c3.close(); // Explicit /detach by controller c3

  const httpTraces = trace.recent(64).filter((ev) => ev.cat === 'http');
  const names = httpTraces.map((ev) => ev.event);
  assert.ok(names.includes('auth_failed'), `missing auth_failed in ${names.join(',')}`);
  assert.ok(names.includes('version_mismatch'), `missing version_mismatch in ${names.join(',')}`);
  assert.ok(names.includes('body_timeout'), `missing body_timeout in ${names.join(',')}`);
  assert.ok(names.includes('session_evicted'), `missing session_evicted in ${names.join(',')}`);
  assert.ok(names.includes('controller_heartbeat_expired'), `missing controller_heartbeat_expired in ${names.join(',')}`);
  assert.ok(names.includes('controller_detach'), `missing controller_detach in ${names.join(',')}`);
  assert.equal(httpTraces.find((ev) => ev.event === 'body_timeout')?.detail?.status, 408);
});
