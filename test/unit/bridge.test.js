import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { ContractError, ERROR_CODES as E, MCP_TOOL_NAMES, SCRIPT_CAPABILITIES, ensureSharedSecret, isValidSecretHex } from '../../dist/contracts/index.js';
import { DaemonClient, StdioMcpBridge, lineTransport } from '../../dist/bridge/index.js';
import { PLAYBOOKS_RESOURCE } from '../../dist/bridge/stdio-mcp-bridge.js';
import { createAutoStarter, isDesktopCompactEnv, runBridgeCli } from '../../dist/bridge/cli.js';
import { DaemonCore, PrivateHttpServer } from '../../dist/daemon/index.js';
import { FakeBodyAdapter } from '../../dist-test/fake-body-adapter.js';
import { API_DOC_FILES, renderApiDocFiles } from '../../scripts/gen-api-docs.mjs';
import { installPlugin } from '../../scripts/install-plugin.mjs';

async function freeLoopbackPort() {
  const s = createServer();
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const { port } = s.address();
  await new Promise((r) => s.close(r));
  return port;
}
const makeTempDir = (t, prefix) => mkdtemp(join(tmpdir(), prefix)).then((d) => (t.after(() => rm(d, { recursive: true, force: true })), d));

function startMockBridge(t, client, { diagnostics, desktopCompact, autoFlush = false } = {}) {
  let receive, id = 0;
  const sent = [], flushes = [];
  const bridge = new StdioMcpBridge({ client, ...(diagnostics ? { diagnostics } : {}), ...(desktopCompact !== undefined ? { desktopCompact } : {}) }).start({
    listen: (fn) => { receive = fn; }, send: (line, onWritten) => { sent.push(JSON.parse(line)); if (onWritten) flushes.push(onWritten); },
  });
  t.after(() => bridge.close());
  const raw = (msg) => receive(typeof msg === 'string' ? msg : JSON.stringify(msg));
  const rpc = async (method, params, explicitId) => { await raw({ jsonrpc: '2.0', id: explicitId ?? ++id, method, params }); if (autoFlush) flushes.shift()?.(); return sent.at(-1); };
  const init = async (protocolVersion = '2025-03-26') => { const r = await rpc('initialize', { protocolVersion, capabilities: {}, clientInfo: { name: 't', version: '1' } }); await raw({ jsonrpc: '2.0', method: 'notifications/initialized' }); return r; };
  const callTool = async (name, args = {}) => { const f = await rpc('tools/call', { name, arguments: args }); assert.ok(!f.result?.isError, f.result?.content?.[0]?.text); return JSON.parse(f.result.content[0].text); };
  return { bridge, sent, flushes, raw, rpc, init, callTool };
}

async function createBridgeRig(t, { body = new FakeBodyAdapter(), runner, secret = 'bridge-test-secret', desktopCompact = false, syncWaitMs, heartbeatMs, autoFlush = false, onClient } = {}) {
  const core = new DaemonCore({ body, tracePath: null, ...(runner ? { runner } : {}), ...(syncWaitMs !== undefined ? { syncWaitMs } : {}), ...(desktopCompact ? { desktopCompact } : {}) });
  const server = await new PrivateHttpServer({ core, secret, port: 0, ...(heartbeatMs !== undefined ? { heartbeatMs } : {}) }).listen();
  const client = new DaemonClient({ port: server.port, secret, desktopCompact });
  onClient?.(client);
  const rig = startMockBridge(t, client, { desktopCompact, autoFlush });
  t.after(async () => { await server.close(); await core.close(); });
  return { body, core, server, client, ...rig };
}

test('in-memory line transport negotiates MCP, lists/forwards contract tools, exposes playbooks resource, and guards errors', async (t) => {
  const diagnostics = [], calls = [];
  const rig = startMockBridge(t, { call: async (name, args) => { calls.push(name); return args; } }, { diagnostics: { write: (s) => diagnostics.push(s) } });
  assert.equal((await rig.rpc('tools/list')).error.code, -32002);
  assert.equal((await rig.rpc('initialize', { protocolVersion: '2025-03-26' })).result.protocolVersion, '2025-03-26');
  assert.equal((await rig.rpc('initialize', { protocolVersion: '2025-03-26' })).error.code, -32600);
  await rig.raw({ jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(rig.sent.length, 3);

  const list = await rig.rpc('tools/list');
  assert.deepEqual(list.result.tools.map((tool) => tool.name), MCP_TOOL_NAMES);
  assert.equal(list.result.tools.length, 9);
  for (const name of MCP_TOOL_NAMES) assert.deepEqual(await rig.callTool(name, {}), {});
  assert.deepEqual(calls, MCP_TOOL_NAMES);

  // Local playbooks resource works without touching DaemonClient.
  const resList = await rig.rpc('resources/list');
  assert.ok(resList.result.resources.some((r) => r.uri === PLAYBOOKS_RESOURCE.uri));
  const pbPayload = JSON.parse((await rig.rpc('resources/read', { uri: 'gemini-ovo://playbooks' })).result.contents[0].text);
  assert.ok(pbPayload.api_version && Array.isArray(pbPayload.playbooks) && pbPayload.playbooks.some((p) => p.id === 'gather') && pbPayload.limits);

  assert.equal((await rig.rpc('unknown/method')).error.code, -32601);
  assert.equal((await rig.rpc('tools/call', { name: 'no_such_tool', arguments: {} })).error.code, -32602);
  assert.equal((await rig.rpc('resources/read', { uri: 'gemini-ovo://missing' })).error.code, -32602);
  await rig.raw({ jsonrpc: '1.0', id: 99, method: 'ping' });
  assert.equal(rig.sent.at(-1).error.code, -32600);
  assert.deepEqual(diagnostics, []);
  await rig.raw('not JSON');
  assert.equal(rig.sent.at(-1).error.code, -32700);
  assert.equal(diagnostics.length, 1);
  const parseDiag = JSON.parse(diagnostics[0]);
  assert.deepEqual([parseDiag.component, parseDiag.event, parseDiag.request_id], ['bridge', 'jsonrpc_parse_error', null]);
});

test('StdioMcpBridge coerces non-object params, answers ping regardless of state, and suppresses canceled replies', async (t) => {
  let clientCalled = 0;
  const inflightCall = Promise.withResolvers(), inflightMetrics = Promise.withResolvers();
  const rig = startMockBridge(t, {
    sessionGen: 1,
    async call(_name, _args, { signal }) { clientCalled++; signal.addEventListener('abort', () => {}, { once: true }); return inflightCall.promise; },
    async metrics() { clientCalled++; return inflightMetrics.promise; },
  });

  await rig.rpc('ping', null, 1);
  assert.deepEqual(rig.sent.at(-1), { jsonrpc: '2.0', id: 1, result: {} });
  assert.equal(clientCalled, 0);
  await rig.rpc('initialize', null, 2);
  assert.ok(rig.sent.at(-1).result?.protocolVersion);
  await rig.raw({ jsonrpc: '2.0', method: 'notifications/initialized' });

  const sentBefore = rig.sent.length;
  const pendingCall = rig.rpc('tools/call', { name: 'status', arguments: {} }, 0);
  await rig.raw({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 0 } });
  inflightCall.resolve({ state: 'offline' });
  await pendingCall;

  const pendingRead = rig.rpc('resources/read', { uri: 'gemini-ovo://metrics' }, 3);
  await rig.raw({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 3 } });
  inflightMetrics.reject(new Error('late error'));
  await pendingRead;
  assert.equal(rig.sent.length, sentBefore);
});

test('DaemonClient refuses protocol/API mismatch, wrong secret, and foreign HTTP endpoints without autostart', async (t) => {
  const core = new DaemonCore({ tracePath: null });
  const server = await new PrivateHttpServer({ core, secret: 'local secret', port: 0 }).listen();
  t.after(async () => { await server.close(); await core.close(); });
  for (const [opts, code] of [[{ protocolVersion: 'old' }, 'VERSION_MISMATCH'], [{ apiVersion: 'new' }, 'VERSION_MISMATCH'], [{ secret: 'wrong' }, 'AUTH_FAILED']]) {
    const c = new DaemonClient({ secret: 'local secret', port: server.port, ...opts });
    await assert.rejects(c.call('status'), { code });
    await c.close();
  }
  assert.equal(server.sessions.size, 0);
  assert.throws(() => new DaemonClient({ host: '0.0.0.0', secret: 'x' }), TypeError);

  for (const reply of [
    (res) => res.writeHead(200, { 'Content-Type': 'text/html' }).end('<html>not daemon</html>'),
    (res) => res.writeHead(404, { 'Content-Type': 'application/json' }).end('{"error":"not found"}'),
  ]) {
    const foreign = http.createServer((req, res) => { req.resume(); reply(res); });
    await new Promise((r) => foreign.listen(0, '127.0.0.1', r));
    t.after(() => new Promise((r) => foreign.close(r)));
    let ensureCalls = 0;
    const client = new DaemonClient({ port: foreign.address().port, secret: 'a'.repeat(64), ensureDaemon: async () => { ensureCalls++; } });
    t.after(() => client.close());
    await assert.rejects(client.call('status'), { code: E.AUTH_FAILED });
    assert.equal(ensureCalls, 0);
  }
});

test('attach lifecycle: controller handoff on socket loss, heartbeats isolated from MCP, EOF & late stream errors', async (t) => {
  const body = new FakeBodyAdapter(), core = new DaemonCore({ body, tracePath: null }), secret = 'attachment';
  const server = await new PrivateHttpServer({ core, secret, port: 0, heartbeatMs: 5 }).listen();
  const first = new DaemonClient({ port: server.port, secret }), second = new DaemonClient({ port: server.port, secret });
  const frames = [];
  const bridge = new StdioMcpBridge({ client: first }).start({ listen() {}, send: (s) => frames.push(s) });
  t.after(async () => { await bridge.close(); await second.close(); await server.close(); await core.close(); });

  const initial = await first.call('connect', { profile: 'local' });
  assert.equal(first.attachment.headers.get('X-Gemini-Instance'), core.instanceId);
  const session = [...server.sessions.values()].find((s) => s.client === core.controller);
  const origWrite = session.lease.write.bind(session.lease), heartbeat = Promise.withResolvers();
  session.lease.write = (chunk, ...args) => { heartbeat.resolve(chunk); return origWrite(chunk, ...args); };
  assert.equal(await heartbeat.promise, '\n');
  assert.deepEqual(frames, []);

  await assert.rejects(second.call('say', { text: 'not yet', request_id: 'a' }), { code: 'BODY_BUSY' });
  const gone = once(session.lease, 'close');
  first.lifetime.abort();
  await gone;
  await second.call('say', { text: 'still here', request_id: 'b' });
  const after = await second.call('status');
  assert.deepEqual([after.connectionEpoch, body.logins, body.chatLines], [initial.connectionEpoch, 1, ['still here']]);

  [...server.sessions.values()][0].lease.end();
  for (let i = 0; i < 100 && second.token; i++) await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual([second.token, second.attachment, second.lifetime], [null, null, null]);

  const c = new DaemonClient({ secret: 'private' }), ended = Promise.withResolvers();
  c.sessionGen = 3;
  const old = c.consume({ body: (async function* () { await ended.promise; throw Error('old stream ended'); })() }, 3);
  c.sessionGen = 4; c.token = 'new'; c.lifetime = new AbortController(); c.attachment = { new: true };
  ended.resolve();
  await old;
  assert.deepEqual([c.token, c.attachment, c.lifetime.signal.aborted], ['new', { new: true }, false]);
});

test('stdout-flushed sync receipt auto-dedups only same attachment; error/stale/non-terminal/isError do not', async (t) => {
  const body = new FakeBodyAdapter(), core = new DaemonCore({ body, tracePath: null }), secret = 'auto-dedup';
  const server = await new PrivateHttpServer({ core, secret, port: 0 }).listen();
  t.after(async () => { await server.close(); await core.close(); });

  const input = new PassThrough(), writtenLines = [];
  let holdCb = null;
  const client = new DaemonClient({ port: server.port, secret });
  const bridge = new StdioMcpBridge({ client }).start(lineTransport(input, {
    write(chunk, cb) { writtenLines.push(chunk); if (typeof cb === 'function') holdCb = cb; return true; },
  }));
  t.after(async () => { await bridge.close(); input.destroy(); });

  const rpc = async (id, method, params) => {
    input.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    while (writtenLines.length < id) await new Promise((r) => setImmediate(r));
    return JSON.parse(writtenLines[id - 1]);
  };
  const call = async (id, name, args) => JSON.parse((await rpc(id, 'tools/call', { name, arguments: args })).result.content[0].text);
  await rpc(1, 'initialize', { protocolVersion: '2025-03-26', capabilities: {} });
  input.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  assert.equal('capabilities' in (await call(2, 'status', {})), false);
  assert.equal((await call(3, 'status', { capabilities: true })).capabilities.length, SCRIPT_CAPABILITIES.length);
  await call(4, 'connect', { profile: 'local' });
  const after = core.events.seq;
  const runData = await call(5, 'run_script', { code: "return 'ok'", request_id: 'sync-1' });
  assert.ok(runData.final_event_seq >= 1 && client.deliveredReceipts.length === 0);
  const beforeFlush = await call(6, 'get_events', { after, wait_s: 0 });
  assert.deepEqual([beforeFlush.events[0].returned, beforeFlush.events[0].acked], ['ok', undefined]);

  const flushCb = holdCb; holdCb = null; flushCb();
  assert.equal(client.deliveredReceipts.length, 1);
  const afterFlush = await call(7, 'get_events', { after, wait_s: 0 });
  assert.deepEqual([afterFlush.events[0].acked, afterFlush.events[0].returned], [true, undefined]);

  const run2Data = await call(8, 'run_script', { code: "return 'err-cb'", request_id: 'sync-2' });
  const errCb = holdCb; holdCb = null; errCb(new Error('stdout broken'));
  assert.equal(client.deliveredReceipts.some((r) => r.job_id === run2Data.job_id), false);

  const run3Data = await call(9, 'run_script', { code: "return 'stale'", request_id: 'sync-3' });
  const staleCb = holdCb; holdCb = null;
  client.invalidate(client.sessionGen);
  assert.equal(client.deliveredReceipts.length, 0);
  await client.attach();
  staleCb();
  assert.equal(client.deliveredReceipts.length, 0);
  const afterReattach = await client.call('get_events', { after: run3Data.final_event_seq - 1, wait_s: 0 });
  assert.deepEqual([afterReattach.events[0].returned, afterReattach.events[0].acked], ['stale', undefined]);

  let cbCount = 0;
  const mockRig = startMockBridge(t, {
    sessionGen: 1, markDelivered() { cbCount++; },
    async call(name) { if (name === 'say') throw new Error('boom'); return { state: 'running', job_id: 'j-async' }; },
  }, { autoFlush: true });
  await mockRig.init();
  await mockRig.rpc('tools/call', { name: 'run_script', arguments: { code: 'return 1', request_id: 'a' } });
  await mockRig.rpc('tools/call', { name: 'say', arguments: { text: 'hi', request_id: 'b' } });
  assert.equal(cbCount, 0);
});

test('desktopCompact wakes for owner query until flushed, then only for next query; restart drops query deliveries', async (t) => {
  const task = Promise.withResolvers();
  const rig = await createBridgeRig(t, {
    secret: 'query-delivery', desktopCompact: true,
    runner: { start: () => ({ done: task.promise, stop: () => task.resolve({ state: 'stopped' }) }) },
  });
  t.after(() => task.resolve({ state: 'ok' }));
  await rig.init();
  await rig.callTool('connect', { profile: 'local' });
  rig.flushes.splice(0);

  while (rig.core.events.seq < 47) rig.core.events.append('notice');
  rig.core.events.append('query', { text: '你在哪？', local_answered: true });
  rig.core.events.append('query', { text: '你在干啥？' });
  rig.core.events.append('notice');

  const args = { code: 'dig', request_id: 'dig' };
  const page = async () => {
    const reply = await rig.rpc('tools/call', { name: 'get_events', arguments: { after: 49, wait_s: 0 } });
    return { reply, flush: rig.flushes.pop(), data: JSON.parse(reply.result.content[0].text) };
  };
  let listening = Promise.withResolvers();
  const onQuery = rig.core.events.onQuery.bind(rig.core.events);
  t.mock.method(rig.core.events, 'onQuery', (wake) => { const off = onQuery(wake); listening.resolve(); return off; });

  const waiting = rig.callTool('run_script', args);
  assert.equal(await Promise.race([listening.promise.then(() => true), waiting.then(() => false)]), true);
  rig.core.events.append('query', { text: '先回家' });
  const first = await waiting; rig.flushes.pop();
  assert.deepEqual([first.state, first.owner_query_pending], ['running', 51]);

  const canceled = await page();
  assert.deepEqual(canceled.data.events.map((e) => e.seq), [50, 51]);
  await rig.raw({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: canceled.reply.id } });
  canceled.flush(); (await page()).flush(new Error('write failed'));
  const confirmed = await page();
  assert.equal(rig.client.deliveredQuerySeqs.size, 0);
  const unflushed = await rig.callTool('run_script', args); rig.flushes.pop();
  assert.deepEqual([unflushed.job_id, unflushed.owner_query_pending, (await rig.client.metrics()).smoothness.receipt_outcomes.owner_query_woken], [first.job_id, 51, 0]);

  confirmed.flush();
  assert.deepEqual([...rig.client.deliveredQuerySeqs], [51]);
  await rig.callTool('say', { text: '在呢。', request_id: 'hello' }); rig.flushes.pop();

  listening = Promise.withResolvers();
  const retry = rig.callTool('run_script', args);
  assert.equal(await Promise.race([listening.promise.then(() => true), retry.then(() => false)]), true);
  rig.core.events.append('query', { text: '别挖了，去打怪' });
  const next = await retry; rig.flushes.pop()();
  assert.deepEqual([next.state, next.owner_query_pending, rig.core.active.id], ['running', 52, next.job_id]);
  assert.deepEqual((await rig.client.metrics()).smoothness.receipt_outcomes, { terminal_delivered: 0, running_delivered: 1, owner_query_woken: 1, canceled_before_flush: 1, write_error: 1, recovery_lookups: 2 });

  const stale = await page(), gen = rig.client.sessionGen;
  await rig.client.post('/detach', {}); rig.client.invalidate(gen); await rig.client.attach();
  stale.flush();
  const recovered = await rig.callTool('run_script', args);
  assert.deepEqual([rig.client.deliveredQuerySeqs.size, recovered.job_id, recovered.owner_query_pending, (await rig.client.metrics()).smoothness.receipt_outcomes.recovery_lookups], [0, next.job_id, 51, 3]);

  // Addressed social chat (chat with attention: true) is also tracked in deliveredQuerySeqs on flush.
  const socialEv = rig.core.events.append('chat', { name: 'Alice', role: 'friend', text: '嗨 GeminiOVO', attention: true, untrusted: true });
  const socialReply = await rig.rpc('tools/call', { name: 'get_events', arguments: { after: socialEv.seq - 1, wait_s: 0, wait_mode: 'attention' } });
  const socialData = JSON.parse(socialReply.result.content[0].text);
  assert.ok(socialData.events.some((e) => e.type === 'chat' && e.seq === socialEv.seq && e.attention === true));
  rig.flushes.pop()();
  assert.ok(rig.client.deliveredQuerySeqs.has(socialEv.seq));
  for (const invalid of [51, ['51'], [1.5], [0], [2 ** 53], Array(513).fill(51)]) {
    await assert.rejects(rig.client.post('/call', { name: 'run_script', args, _desktop_compact: true, _delivered_query_seqs: invalid }), { code: 'BAD_ARGUMENT' });
  }

  // Restarted daemon cannot reuse query deliveries or processed cursor.
  const secret = 'query-restart', client = new DaemonClient({ secret, desktopCompact: true });
  let port = 0, oldInstance, oldGen;
  t.after(() => client.close());
  for (const restarting of [false, true]) {
    const rTask = Promise.withResolvers();
    const core = new DaemonCore({ body: new FakeBodyAdapter(), runner: { start: () => ({ done: rTask.promise, stop: () => rTask.resolve({ state: 'stopped' }) }) }, tracePath: null });
    const server = await new PrivateHttpServer({ core, secret, port }).listen();
    if (!restarting) { port = server.port; client.base = 'http://127.0.0.1:' + port; }
    try {
      await client.call('status'); await client.call('connect', { profile: 'local' });
      const { seq } = core.events.append('query', { text: '先回家' });
      if (!restarting) {
        oldInstance = client.daemonInstanceId; oldGen = client.sessionGen;
        await client.call('get_events', { after: seq, wait_s: 0 });
        client.markDeliveredQueries([seq], oldGen);
        assert.deepEqual([...client.deliveredQuerySeqs], [seq]);
      } else {
        assert.notEqual(client.daemonInstanceId, oldInstance);
        client.markDeliveredQueries([seq], oldGen);
        assert.equal(client.deliveredQuerySeqs.size, 0);
        const r = await client.call('run_script', { code: 'dig', request_id: 'new' });
        assert.deepEqual([r.state, r.owner_query_pending], ['deferred', seq]);
        core.events.append('query', { text: '你在干啥？' });
        rTask.resolve({ state: 'ok', effects: 'confirmed' });
        const resumed = await client.call('run_script', { code: 'dig', request_id: 'new', processed_after: seq });
        assert.deepEqual([resumed.state, resumed.owner_query_pending], ['ok', undefined]);
      }
    } finally {
      await server.close(); rTask.resolve({ state: 'ok' }); await core.close();
      if (client.attachment) await once(client.lifetime.signal, 'abort');
    }
  }
});

test('desktopCompact StateAck registers on flush, rejects cancel/writeErr/isError/stale, and chains rev deltas', async (t) => {
  const body = new FakeBodyAdapter({ inventory: { oak_planks: 4 } });
  let runnerTask = Promise.withResolvers();
  const rig = await createBridgeRig(t, {
    body, secret: 'state-ack-secret', desktopCompact: true, syncWaitMs: 5,
    runner: { start: () => ({ done: runnerTask.promise, stop() {} }) },
  });
  t.after(() => runnerTask.resolve({ state: 'ok', effects: 'confirmed', returned: 1 }));
  await rig.init();
  await rig.callTool('connect', { profile: 'local' }); rig.flushes.shift()?.();

  const runData = await rig.callTool('run_script', { code: 'return 1', request_id: 'async-ack' });
  assert.deepEqual([runData.state, rig.client.stateAck, rig.client.deliveredReceipts.length], ['running', null, 0]);
  rig.flushes.shift()();
  assert.deepEqual([rig.client.stateAck.source, rig.client.stateAck.rev, rig.client.stateAck.anchorRev, rig.client.deliveredReceipts.length], ['run_script', 1, 1, 0]);

  const after = rig.core.events.seq;
  runnerTask.resolve({ state: 'ok', effects: 'confirmed', returned: 'done-async' }); await rig.core.active.done;
  const ev1 = await rig.callTool('get_events', { after, wait_s: 0 });
  assert.ok(ev1.events[0].returned === 'done-async' && /base_rev="1"/.test(ev1.runtime_state) && rig.client.deliveredReceipts.length === 0);
  rig.flushes.shift()();
  assert.deepEqual([rig.client.deliveredReceipts.length, rig.client.stateAck.source], [1, 'get_events']);
  const ev2 = await rig.callTool('get_events', { after, wait_s: 0 }); rig.flushes.shift()();
  assert.deepEqual([ev2.events[0].acked, ev2.events[0].returned], [true, undefined]);

  runnerTask = Promise.withResolvers();
  const prevStateAck = { ...rig.client.stateAck };
  runnerTask.resolve({ state: 'ok', effects: 'confirmed', returned: 'cancel-write' }); body.pos.x += 2;
  const cancelFrame = await rig.rpc('tools/call', { name: 'run_script', arguments: { code: 'return 2', request_id: 'cancel-write' } });
  const cancelPayload = JSON.parse(cancelFrame.result.content[0].text);
  await rig.raw({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: cancelFrame.id } });
  rig.flushes.shift()();
  assert.deepEqual(rig.client.stateAck, prevStateAck);
  assert.equal(rig.client.deliveredReceipts.some((r) => r.job_id === cancelPayload.job_id), false);

  runnerTask = Promise.withResolvers();
  runnerTask.resolve({ state: 'ok', effects: 'confirmed', returned: 'write-err' }); body.pos.x += 2;
  const errWriteData = await rig.callTool('run_script', { code: 'return 3', request_id: 'write-err' });
  rig.flushes.shift()(new Error('broken pipe'));
  assert.deepEqual(rig.client.stateAck, prevStateAck);
  assert.equal(rig.client.deliveredReceipts.some((r) => r.job_id === errWriteData.job_id), false);
  assert.deepEqual((await rig.client.metrics()).smoothness.receipt_outcomes, { terminal_delivered: 1, running_delivered: 1, owner_query_woken: 0, canceled_before_flush: 1, write_error: 1, recovery_lookups: 0 });

  await rig.rpc('tools/call', { name: 'say', arguments: { text: '/illegal', request_id: 'err-say' } }); rig.flushes.shift()?.();
  assert.deepEqual(rig.client.stateAck, prevStateAck);
  rig.client.invalidate(rig.client.sessionGen);
  assert.deepEqual([rig.client.stateAck, rig.client.deliveredReceipts.length], [null, 0]);

  const chainRig = await createBridgeRig(t, { body: new FakeBodyAdapter({ inventory: { oak_planks: 4 } }), secret: 's'.repeat(64), desktopCompact: true, autoFlush: true });
  await chainRig.init();
  await chainRig.callTool('connect', { profile: 'local' });
  assert.match((await chainRig.callTool('run_script', { request_id: 'rev-chain-0', code: 'return 1;' })).runtime_state, /\brev="1"/);
  chainRig.body.pos = { x: 4, y: 64, z: 0 };
  assert.match((await chainRig.callTool('get_events', { after: 0, wait_s: 0 })).runtime_state, /\brev="2"\s+base_rev="1"/);
  chainRig.body.pos = { x: 8, y: 64, z: 0 };
  const r3 = await chainRig.callTool('run_script', { request_id: 'rev-chain-1', code: 'await mc.equip({ item: "oak_planks", destination: "hand" }); return true;' });
  assert.match(r3.runtime_state, /\brev="3"\s+base_rev="2"/);
  assert.equal('stderr' in r3, false);
  const m = chainRig.core.metricsSnapshot().tokens_and_payload;
  assert.ok(m.stderr_generated_chars > 0 && m.stderr_emitted_chars === 0);
});

test('StateAck race safety: out-of-order fallback, explicit state_rev anchor preservation, keepalive parity, and pending_queries SF1', async (t) => {
  const cached = new Map([['1:2', '<runtime_state epoch="1" offline="false" stale="false" rev="2">{"v":{"hp":20}}</runtime_state>']]);
  const mockClient = {
    sessionGen: 1, daemonInstanceId: 'inst-1', token: 't', closed: false,
    stateAck: { sessionGen: 1, daemonInstanceId: 'inst-1', epoch: 1, rev: 1, anchorRev: 1, source: 'run_script' },
    markStateAck(ack, gen) { return DaemonClient.prototype.markStateAck.call(this, ack, gen); },
    getCachedFullState(epoch, rev) { return cached.get(`${epoch}:${rev}`) ?? null; },
    markDelivered() { return true; },
    recordStdioEmit() {},
    async call(name, args, { onEnvelope }) {
      if (name === 'get_events' && args.state_rev === 2) {
        onEnvelope?.({ epoch: 1, rev: 11, base_rev: 2, anchor_rev: 10, is_delta: true });
        return { events: [], next_cursor: 0, gap: false, dropped: 0, runtime_state: '<runtime_state epoch="1" offline="false" stale="false" rev="11" base_rev="2">{"v":{"hp":19}}</runtime_state>' };
      }
      if (name === 'get_events') {
        onEnvelope?.({ epoch: 1, rev: 2, base_rev: 1, anchor_rev: 1, is_delta: true });
        return { events: [], next_cursor: 0, gap: false, dropped: 0, runtime_state: '<runtime_state epoch="1" offline="false" stale="false" rev="2" base_rev="1"/>', _compact_envelope: { leaked: true } };
      }
      onEnvelope?.({ epoch: 1, rev: 10, base_rev: null, anchor_rev: 10, is_delta: false });
      return { state: 'ok', effects: 'confirmed', runtime_state: '<runtime_state epoch="1" offline="false" stale="false" rev="10">{"v":{"hp":20}}</runtime_state>' };
    },
  };
  const rig = startMockBridge(t, mockClient, { desktopCompact: true, autoFlush: true });
  await rig.init();
  await rig.callTool('run_script', { code: 'return 1', request_id: 'r1' });
  assert.deepEqual([mockClient.stateAck.rev, mockClient.stateAck.anchorRev], [10, 10]);

  const stalePayload = await rig.callTool('get_events', { after: 0, wait_s: 0 });
  assert.equal('_compact_envelope' in stalePayload, false);
  assert.doesNotMatch(stalePayload.runtime_state, /base_rev=/);
  assert.match(stalePayload.runtime_state, /rev="2"/);
  assert.equal(mockClient.stateAck.rev, 10);

  await rig.callTool('get_events', { after: 0, wait_s: 0, state_rev: 2 });
  assert.deepEqual([mockClient.stateAck.rev, mockClient.stateAck.anchorRev], [11, 10]);

  // P1-15: Keepalive fallback never assigns two different inventories to the same rev.
  let finishJob;
  const kaRig = await createBridgeRig(t, {
    body: new FakeBodyAdapter({ inventory: { stick: 1 } }), secret: 'p1-15-secret', desktopCompact: true, syncWaitMs: 10, autoFlush: true,
    runner: { start() { const done = new Promise((r) => { finishJob = r; }); return { pid: 1, done, stop() { finishJob?.({ state: 'stopped', effects: 'confirmed' }); return done; } }; } },
  });
  t.after(() => finishJob?.({ state: 'ok', effects: 'confirmed' }));
  await kaRig.init();
  await kaRig.callTool('connect', { profile: 'local' });
  const r1 = await kaRig.callTool('run_script', { code: 'return 1', request_id: 'p1-15-job' });
  assert.ok(r1.state === 'running' && /\brev="1"/.test(r1.runtime_state) && /"stick":1/.test(r1.runtime_state));

  kaRig.body.inventory = { stick: 1, diamond: 5 };
  const origCall = kaRig.client.call.bind(kaRig.client);
  kaRig.client.call = async (name, args, opts) => {
    const res = await origCall(name, args, opts);
    if (name === 'get_events') kaRig.client.stateAck = { ...kaRig.client.stateAck, rev: 99, anchorRev: 99 };
    return res;
  };
  const kaPayload = await kaRig.callTool('get_events', { after: kaRig.core.events.seq, wait_s: 0 });
  assert.doesNotMatch(kaPayload.runtime_state, /base_rev=|diamond/);
  assert.match(kaPayload.runtime_state, /\brev="1"/);
  assert.match(kaPayload.runtime_state, /"stick":1/);

  kaRig.client.call = origCall;
  kaRig.client.stateAck = { sessionGen: kaRig.client.sessionGen, daemonInstanceId: kaRig.client.daemonInstanceId, epoch: kaRig.core.epoch, rev: 1, anchorRev: 1, source: 'get_events' };
  finishJob({ state: 'ok', effects: 'confirmed' });
  const donePayload = await kaRig.callTool('get_events', { after: 0, wait_s: 0 });
  assert.match(donePayload.runtime_state, /\brev="2"\s+base_rev="1"/);
  assert.match(donePayload.runtime_state, /diamond/);

  // SF1: flushed run_script pending_queries marks deliveredQuerySeqs and skips error/stale/failed calls.
  const deliveredCalls = [];
  let qMode = 'pending';
  const qClient = {
    sessionGen: 7, markDeliveredQueries(seqs, gen) { deliveredCalls.push({ seqs, gen }); },
    async call() {
      if (qMode === 'error') throw new Error('call failed');
      return {
        state: 'running', job_id: 'job-sf1', owner_query_pending: 12,
        pending_queries: [{ seq: 12, name: 'Alex', text: 'first', at: 1, local_acked: false }, { seq: 'bad', name: 'Alex', text: 'ignore', at: 2, local_acked: false }, { seq: 15, name: 'Alex', text: 'second', at: 3, local_acked: true }],
      };
    },
  };
  const qRig = startMockBridge(t, qClient);
  await qRig.init(); qRig.flushes.shift()?.();
  await qRig.callTool('run_script', { code: 'return 1', request_id: 'sf1-ok' });
  assert.equal(deliveredCalls.length, 0);
  qRig.flushes.shift()();
  assert.deepEqual(deliveredCalls, [{ seqs: [12, 15], gen: 7 }]);

  await qRig.callTool('run_script', { code: 'return 1', request_id: 'sf1-err' }); qRig.flushes.shift()(new Error('broken pipe'));
  await qRig.callTool('run_script', { code: 'return 1', request_id: 'sf1-stale' }); qClient.sessionGen = 8; qRig.flushes.shift()();
  qMode = 'error';
  await qRig.rpc('tools/call', { name: 'run_script', arguments: { code: 'return 1', request_id: 'sf1-fail' } }); qRig.flushes.shift()?.();
  assert.equal(deliveredCalls.length, 1);
});

test('bridge timing piggybacks e2e_ms/flush_ms with zero extra HTTP round trips, survives drops, and deduplicates seq', async (t) => {
  const postLog = [];
  let origPost;
  const rig = await createBridgeRig(t, {
    body: new FakeBodyAdapter({ inventory: { oak_planks: 4 } }), secret: 'bridge-timing-secret', desktopCompact: true,
    onClient(client) {
      origPost = client.post.bind(client);
      client.post = async (path, data, signal) => {
        postLog.push({ path, data: structuredClone(data) });
        if (path === '/call' && data.name === 'get_events' && data.args?.wait_s === 1) await new Promise((r) => setTimeout(r, 60));
        return origPost(path, data, signal);
      };
    },
  });
  await rig.init();

  await rig.callTool('connect', { profile: 'local' });
  assert.equal(rig.client.pendingBridgeTiming.length, 0);
  rig.flushes.shift()();
  const s1 = rig.client.pendingBridgeTiming[0];
  assert.ok(s1.seq === 1 && s1.tool === 'connect' && s1.e2e_ms >= s1.flush_ms);
  const postsBeforeRun = postLog.length;

  const runData = await rig.callTool('run_script', { code: 'return 7;', request_id: 'bt-run-1' });
  assert.deepEqual([postLog.length, rig.client.pendingBridgeTiming.length], [postsBeforeRun + 1, 0]);
  rig.flushes.shift()();
  assert.deepEqual([rig.client.pendingBridgeTiming[0].job_id, rig.client.pendingBridgeTiming[0].request_id], [runData.job_id, 'bt-run-1']);

  // Long-poll get_events separates flush_ms << e2e_ms and sends _delivered_query_seqs on next get_events.
  const q = rig.core.events.append('query', { name: 'Alex', text: '在哪呢？' });
  await rig.callTool('get_events', { after: 0, wait_s: 1 }); rig.flushes.shift()();
  const pollSample = rig.client.pendingBridgeTiming[0];
  assert.ok(pollSample.tool === 'get_events' && pollSample.e2e_ms >= 50 && pollSample.flush_ms < 40);
  assert.deepEqual([...rig.client.deliveredQuerySeqs], [q.seq]);
  await rig.callTool('get_events', { after: 0, wait_s: 0 }); rig.flushes.shift()();
  assert.deepEqual([...postLog].reverse().find((p) => p.path === '/call' && p.data.name === 'get_events').data._delivered_query_seqs, [q.seq]);

  // Canceled write and write error do not record bridge_timing (and piggyback prior get_events sample).
  const cancelFrame = await rig.rpc('tools/call', { name: 'status', arguments: {} });
  await rig.raw({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: cancelFrame.id } });
  rig.flushes.shift()();
  await rig.rpc('tools/call', { name: 'status', arguments: {} });
  rig.flushes.shift()(new Error('broken stdout'));
  assert.equal(rig.client.pendingBridgeTiming.length, 0);

  // Batch isError say + ok status -> single /metrics POST reports all 6 samples without extra HTTP calls.
  await Promise.all([
    rig.rpc('tools/call', { name: 'say', arguments: { text: '/bad', request_id: 'bt-bad-say' } }),
    rig.rpc('tools/call', { name: 'status', arguments: {} }),
  ]);
  rig.flushes.shift()(); rig.flushes.shift()();
  assert.equal(rig.client.pendingBridgeTiming.length, 2);

  const postsBeforeMetrics = postLog.length;
  const metricsFrame = await rig.rpc('resources/read', { uri: 'gemini-ovo://metrics' }); rig.flushes.shift()();
  assert.deepEqual(postLog.slice(postsBeforeMetrics).map((p) => p.path), ['/metrics']);
  const bt = JSON.parse(metricsFrame.result.contents[0].text).smoothness.bridge_timing;
  assert.deepEqual([bt.e2e_ms.calls, bt.e2e_ms.errors, bt.correlated_jobs, bt.last_job_id, bt.last_request_id], [6, 1, 1, runData.job_id, 'bt-bad-say']);
  assert.equal(rig.client.pendingBridgeTiming.length, 0);

  // Transient post failure restores pendingBridgeTiming; post-process drop retries same seq and daemon deduplicates.
  await rig.rpc('tools/call', { name: 'status', arguments: {} }); rig.flushes.shift()();
  const savedBatch = [...rig.client.pendingBridgeTiming], savedPost = rig.client.post;
  rig.client.post = async () => { throw Object.assign(new Error('temporary drop'), { code: 'NOT_CONNECTED' }); };
  await assert.rejects(rig.client.metrics(), { code: 'NOT_CONNECTED' });
  assert.deepEqual(rig.client.pendingBridgeTiming, savedBatch);

  let injectedDrop = false;
  rig.client.post = async (path, data, signal) => {
    const res = await origPost(path, data, signal);
    if (path === '/metrics' && !injectedDrop) { injectedDrop = true; throw Object.assign(new Error('dropped after server'), { code: 'NOT_CONNECTED' }); }
    return res;
  };
  const recovered = await rig.client.metrics();
  assert.deepEqual([recovered.smoothness.bridge_timing.e2e_ms.calls, recovered.smoothness.bridge_timing.flush_ms.calls], [7, 7]);
  rig.client.post = savedPost;
});

test('desktopCompact receipt compaction parity on recoverable partial vs unknown escalation, plus memory tool forwarding', async (t) => {
  const hugePayload = { status: 'ok', confirmed: { coal: 4 }, remaining: 0, note: 'z'.repeat(2500) };
  const verboseStderr = Array.from({ length: 10 }, (_, i) => JSON.stringify({ id: 'mc.move', near: { x: i, y: 64, z: 0 }, status: 'blocked', reason: 'no_path', effects: 'partial' })).join('\n');
  let runnerMode = 'recoverable_partial';
  const rig = await createBridgeRig(t, {
    body: new FakeBodyAdapter({ inventory: { coal: 0 } }), secret: 'w2m-bridge-compact', desktopCompact: true, autoFlush: true,
    runner: {
      start() {
        const res = runnerMode === 'unknown_escalation'
          ? { state: 'ok', elapsed_ms: 10, api_calls: 3, effects: 'unknown', stdout: 'trace', stderr: '{"id":"mc.use","status":"unconfirmed","effects":"unknown","unconfirmed":{"x":1,"y":64,"z":0}}', returned: { status: 'escalate', reason: 'unknown_effects', decision: 'inspect_world_before_retry' }, truncated: { stdout_chars: 0, stdout_lines: 0, stderr_chars: 0, stderr_records: 0, returned_chars: 0 } }
          : { state: 'ok', elapsed_ms: 15, api_calls: 12, effects: 'partial', stdout: '', stderr: verboseStderr, returned: hugePayload, truncated: { stdout_chars: 0, stdout_lines: 0, stderr_chars: 0, stderr_records: 0, returned_chars: 0 } };
        return { done: Promise.resolve(Object.defineProperty(res, 'compactEligible', { value: false })), stop() {} };
      },
    },
  });
  await rig.init();
  await rig.callTool('connect', { profile: 'local' });

  const partialRes = await rig.callTool('run_script', { code: 'return { status: "ok" };', request_id: 'w2m-compact-partial' });
  assert.deepEqual([partialRes.effects, 'stdout' in partialRes, 'truncated' in partialRes, 'returned_preview' in partialRes], ['partial', false, false, false]);
  assert.deepEqual(partialRes.returned, hugePayload);
  assert.ok(partialRes.stderr.split('\n').filter(Boolean).length <= 1);

  const partialStatus = await rig.callTool('status', { job_id: partialRes.job_id });
  assert.deepEqual([partialStatus.effects, 'stdout' in partialStatus, 'truncated' in partialStatus, partialStatus.stderr], ['partial', false, false, partialRes.stderr]);
  assert.deepEqual(partialStatus.returned, hugePayload);

  runnerMode = 'unknown_escalation';
  const unkRes = await rig.callTool('run_script', { playbook: 'gather', params: { item: 'coal', net_gain: 4 }, request_id: 'w2m-compact-unknown' });
  assert.ok(unkRes.effects === 'unknown' && unkRes.stdout === 'trace' && unkRes.truncated && /unconfirmed/.test(unkRes.stderr));

  await rig.callTool('memory', { action: 'remember', scope: 'character', id: 'lesson_blaze', kind: 'lesson', text: 'blaze rods drop in nether fortress', tags: ['blaze'] });
  assert.ok((await rig.callTool('memory', { action: 'knowledge_search', query: 'blaze' })).results.length >= 1);
  assert.equal((await rig.callTool('memory', { action: 'project_set', intent: 'prepare_nether', milestones: [{ id: 'm1', title: 'mine obsidian' }] })).intent, 'prepare_nether');
});

test('DaemonClient keeps /attach alive past handshakeTimeoutMs, enforces close/timeout aborts, and autostarts once on ECONNREFUSED', async (t) => {
  const body = new FakeBodyAdapter({ inventory: { stick: 1 } }), core1 = new DaemonCore({ body, tracePath: null }), secret1 = 'attach-lifetime';
  const srv1 = await new PrivateHttpServer({ core: core1, secret: secret1, port: 0, heartbeatMs: 20 }).listen();
  const c1 = new DaemonClient({ port: srv1.port, secret: secret1, handshakeTimeoutMs: 60, desktopCompact: true });
  t.after(async () => { await c1.close(); await srv1.close(); await core1.close(); });

  await c1.call('connect', { profile: 'local' });
  const first = await c1.call('get_events', { after: 0, wait_s: 0 });
  assert.match(first.runtime_state, /rev="1"/);
  await new Promise((r) => setTimeout(r, 150));
  assert.ok(c1.token && srv1.sessions.size === 1);
  body.inventory = { stick: 5 };
  assert.match((await c1.call('get_events', { after: first.next_cursor, wait_s: 0, state_rev: 1 })).runtime_state, /rev="2" base_rev="1"/);
  assert.equal((await c1.metrics()).tokens_and_payload.runtime_state.full_render_reasons.initial, 1);

  const hungServer = http.createServer(() => {});
  await new Promise((r) => hungServer.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => { hungServer.closeAllConnections?.(); hungServer.close(r); }));
  const closeClient = new DaemonClient({ port: hungServer.address().port, secret: 'e'.repeat(64), handshakeTimeoutMs: 5000 });
  const attachP = closeClient.attach();
  await new Promise((r) => setTimeout(r, 15)); await closeClient.close();
  await assert.rejects(attachP, { code: E.NOT_CONNECTED });
  assert.equal(closeClient.token, null);
  const timeoutClient = new DaemonClient({ port: hungServer.address().port, secret: 'e'.repeat(64), handshakeTimeoutMs: 50 });
  t.after(() => timeoutClient.close());
  await assert.rejects(timeoutClient.attach(), { code: E.TIMEOUT });

  const port = await freeLoopbackPort(), secret2 = 'b'.repeat(64), core2 = new DaemonCore({ body: new FakeBodyAdapter(), tracePath: null });
  let srv2 = null, ensureCalls = 0;
  t.after(async () => { await srv2?.close(); await core2.close(); });
  const slowClient = new DaemonClient({
    port, secret: secret2, attachRetryMs: 250,
    ensureDaemon: async () => { ensureCalls++; await new Promise((r) => setTimeout(r, 270)); setTimeout(async () => { srv2 = await new PrivateHttpServer({ core: core2, secret: secret2, port }).listen(); }, 25); return { pid: 1 }; },
  });
  const st1 = await slowClient.call('status');
  assert.deepEqual([ensureCalls, st1.state, st1.daemon_instance_id], [1, 'offline', core2.instanceId]);
  await slowClient.close();
  const client2 = new DaemonClient({ port, secret: secret2 }); t.after(() => client2.close());
  assert.equal((await client2.call('status')).daemon_instance_id, st1.daemon_instance_id);
});

test('DaemonClient re-attaches once across daemon restart, prevents bad-secret loop, and guards dispatchedKeys/stop', async (t) => {
  const secret = 'keys-secret', core1 = new DaemonCore({ body: new FakeBodyAdapter(), tracePath: null });
  let srv = await new PrivateHttpServer({ core: core1, secret, port: 0 }).listen(), core2 = null;
  const { port } = srv, client = new DaemonClient({ port, secret, attachRetryMs: 500 });
  t.after(async () => { await client.close(); await srv?.close(); await core1.close(); await core2?.close(); });

  const s1 = await client.call('status');
  await client.call('connect', { profile: 'local' });
  const origPost = client.post.bind(client);
  let droppedSay = false;
  client.post = async (path, data, signal) => {
    if (path === '/call' && data.name === 'say' && data.args?.request_id === 'req-1' && !droppedSay) {
      droppedSay = true;
      await origPost(path, data, signal);
      await srv.close();
      core2 = new DaemonCore({ body: new FakeBodyAdapter(), tracePath: null });
      srv = await new PrivateHttpServer({ core: core2, secret, port }).listen();
      throw new ContractError(E.NOT_CONNECTED, 'Lost reply after dispatch.');
    }
    return origPost(path, data, signal);
  };

  await assert.rejects(client.call('say', { request_id: 'req-1', text: 'hello' }), { code: E.UNCONFIRMED_EFFECT });
  assert.notEqual((await client.call('status')).daemon_instance_id, s1.daemon_instance_id);
  await assert.rejects(client.call('say', { request_id: 'req-1', text: 'hello' }), (err) => err.code === E.UNCONFIRMED_EFFECT && err.details?.previous_daemon_instance_id === core1.instanceId && err.details?.daemon_instance_id === core2.instanceId);
  assert.equal(core2.metricsSnapshot().tokens_and_payload.mcp_calls_total, 1);

  const badClient = new DaemonClient({ port, secret: 'd'.repeat(64), attachRetryMs: 200 }); t.after(() => badClient.close());
  await assert.rejects(badClient.call('status'), { code: E.AUTH_FAILED });
  await assert.rejects(client.call('say', { request_id: 'req-offline', text: 'hi' }), { code: E.NOT_CONNECTED });
  assert.equal(client.dispatchedKeys.has('req-offline'), false);
  await client.call('connect', { profile: 'local' });
  await assert.rejects(client.call('say', { request_id: 'req-pre', text: '/give' }), { code: E.POLICY_DENIED });
  assert.equal(client.dispatchedKeys.has('req-pre'), false);
  for (let i = 0; i < 520; i++) client._rememberDispatchedKey('k-' + i, 'inst-a');
  assert.deepEqual([client.dispatchedKeys.size, client.dispatchedKeys.has('k-0'), client.dispatchedKeys.has('k-519')], [512, false, true]);

  let stopPosts = 0;
  client.post = async (path, data, signal) => path === '/call' && data.name === 'stop' ? (stopPosts++, Promise.reject(new ContractError(E.NOT_CONNECTED, 'Lost stop reply.'))) : origPost(path, data, signal);
  await assert.rejects(client.call('stop', {}), { code: E.NOT_CONNECTED });
  assert.equal(stopPosts, 1);
});

test('lost write replies replay original key only on same daemon; stale control never crosses restart', async (t) => {
  for (const [mode, restart] of [['say', false], ['run_script', false], ['pipeline', false], ['say', true], ['run_script', true], ['pipeline', true], ['stop', true], ['connect', true], ['disconnect', true]]) {
    await t.test(`${mode}${restart ? ' restart' : ' same instance'}`, async (t) => {
      const name = mode === 'pipeline' ? 'run_script' : mode, secret = 'replay', body = new FakeBodyAdapter(), first = new DaemonCore({ body, tracePath: null });
      let server = await new PrivateHttpServer({ core: first, secret, port: 0 }).listen(), next;
      const { port } = server, c = new DaemonClient({ port, secret }), post = c.post.bind(c);
      t.after(async () => { await c.close(); await server.close(); await first.close(); await next?.close(); });

      await c.call('connect', { profile: 'local' });
      const target = { x: 1, y: 64, z: 0 };
      if (mode === 'pipeline') body.setBlock(target, 'dirt');
      const args = mode === 'pipeline'
        ? { request_id: 'one', pipeline: { op: 'start', steps: [{ id: 'clear', code: `await mc.dig({ pos:${JSON.stringify(target)} });`, expect: { block: 'air', pos: target } }] } }
        : name === 'say' ? { request_id: 'one', text: 'once' } : name === 'run_script' ? { request_id: 'one', code: 'return 42' } : name === 'connect' ? { profile: 'local' } : {};

      const attempts = [];
      c.post = async (path, data, signal) => {
        if (path !== '/call' || name !== data.name) return post(path, data, signal);
        attempts.push({ instance: c.daemonInstanceId, args: structuredClone(data.args) });
        const value = await post(path, data, signal);
        if (attempts.length > 1) return value;
        if (restart) {
          await server.close();
          next = new DaemonCore({ body: new FakeBodyAdapter(), tracePath: null });
          server = await new PrivateHttpServer({ core: next, secret, port }).listen();
        } else await post('/detach', {});
        throw new ContractError(E.NOT_CONNECTED, 'Lost reply after dispatch.');
      };

      if (restart) {
        await assert.rejects(c.call(name, args), (err) => {
          assert.equal(err.code, args.request_id ? E.UNCONFIRMED_EFFECT : E.EPOCH_STALE);
          assert.deepEqual(err.details, { tool: name, request_id: args.request_id, previous_daemon_instance_id: first.instanceId, daemon_instance_id: next.instanceId, effects: 'unknown' });
          assert.match(err.hint, /status\(\)/);
          return true;
        });
        assert.deepEqual([attempts.length, next.metricsSnapshot().tokens_and_payload.mcp_calls_total, (await c.call('status')).daemon_instance_id], [1, 0, next.instanceId]);
        if (mode === 'pipeline') assert.deepEqual([body.blockAt(target), next.plans.size], ['air', 0]);
      } else {
        const result = await c.call(name, args);
        assert.equal(attempts.length, 2);
        assert.deepEqual(attempts[0], attempts[1]);
        if (name === 'say') assert.deepEqual([result.sent, body.chatLines], [true, ['once']]);
        else if (mode === 'pipeline') assert.deepEqual([result.plan_state, first.plans.size, first.jobs.size], ['completed', 1, 1]);
        else assert.deepEqual([result.returned, first.jobs.size], [42, 1]);
      }
    });
  }
});

test('createAutoStarter, ensureSharedSecret, runBridgeCli, desktopCompact env defaults, log rotation, and installPlugin', async (t) => {
  const dir = await makeTempDir(t, 'gemini-ovo-bridge-cli-'), keyPath = join(dir, 'nested', 'daemon.key');
  const secrets = await Promise.all(Array.from({ length: 5 }, () => ensureSharedSecret(keyPath)));
  assert.ok(isValidSecretHex(secrets[0]) && secrets.every((s) => s === secrets[0]));
  assert.equal((await readFile(keyPath, 'utf8')).trim(), secrets[0]);

  const logPath = join(dir, 'daemon.log'), over2Mb = Buffer.alloc(2 * 1024 * 1024 + 64, 'A');
  await Promise.all([writeFile(logPath, over2Mb), writeFile(`${logPath}.1`, 'prev-1'), writeFile(`${logPath}.2`, 'prev-2'), writeFile(`${logPath}.3`, 'overflow-3')]);
  const calls = [];
  const spawnOk = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    const child = Object.assign(new EventEmitter(), { pid: 43210, unref() { child.unrefCalled = true; } });
    queueMicrotask(() => child.emit('spawn'));
    return child;
  };
  assert.equal(await createAutoStarter({ logPath, env: { GEMINI_OVO_NO_AUTOSTART: '1' }, spawnImpl: spawnOk })(), false);
  assert.equal(calls.length, 0);

  const starter = createAutoStarter({ secretPath: keyPath, host: '127.0.0.1', port: 39999, logPath, env: {}, spawnImpl: spawnOk });
  assert.deepEqual(await Promise.all([starter(), starter()]), [{ pid: 43210 }, { pid: 43210 }]);
  assert.deepEqual([calls.length, calls[0].opts.detached, calls[0].opts.windowsHide, calls[0].opts.env.GEMINI_OVO_DAEMON_PORT], [1, true, true, '39999']);
  assert.deepEqual([(await stat(logPath)).size, (await stat(`${logPath}.1`)).size, await readFile(`${logPath}.2`, 'utf8')], [0, over2Mb.length, 'prev-1']);
  await assert.rejects(stat(`${logPath}.3`), { code: 'ENOENT' });
  assert.deepEqual([await starter(), calls.length], [{ pid: 43210 }, 2]);

  let errAttempt = 0;
  const retryStarter = createAutoStarter({
    secretPath: keyPath, port: 39999, logPath: join(dir, 'err.log'), env: {},
    spawnImpl: () => { errAttempt++; const c = Object.assign(new EventEmitter(), { pid: 54321, unref() {} }); queueMicrotask(() => c.emit(errAttempt === 1 ? 'error' : 'spawn', errAttempt === 1 ? Object.assign(new Error('ENOENT'), { code: 'ENOENT' }) : undefined)); return c; },
  });
  await assert.rejects(retryStarter(), { code: 'ENOENT' });
  assert.deepEqual(await retryStarter(), { pid: 54321 });

  const directClient = new DaemonClient({ secret: 'g'.repeat(64) });
  assert.deepEqual([directClient.desktopCompact, new StdioMcpBridge({ client: directClient }).desktopCompact], [false, false]);
  assert.deepEqual([isDesktopCompactEnv({}), isDesktopCompactEnv({ GEMINI_OVO_DESKTOP_COMPACT: '1' }), isDesktopCompactEnv({ GEMINI_OVO_DESKTOP_COMPACT: '0' })], [true, true, false]);
  assert.equal(JSON.parse(await readFile(new URL('../../plugin/mcp_config.json', import.meta.url), 'utf8')).mcpServers['gemini-ovo'].env.GEMINI_OVO_DESKTOP_COMPACT, '1');
  await assert.rejects(runBridgeCli({ env: { GEMINI_OVO_DAEMON_PORT: '99999', GEMINI_OVO_SECRET_PATH: keyPath } }), RangeError);

  for (const [envExtra, expected] of [[{}, true], [{ GEMINI_OVO_DESKTOP_COMPACT: '0' }, false]]) {
    const inp = new PassThrough(), out = new PassThrough();
    const cli = await runBridgeCli({ env: { GEMINI_OVO_SECRET_PATH: keyPath, GEMINI_OVO_NO_AUTOSTART: '1', ...envExtra }, input: inp, output: out });
    t.after(async () => { await cli.bridge.close(); inp.destroy(); out.destroy(); });
    assert.deepEqual([cli.client.desktopCompact, cli.bridge.desktopCompact], [expected, expected]);
  }

  const target = join(dir, 'plugin-out'), installed = await installPlugin({ target, profilesPath: join(dir, 'profiles.json') });
  assert.equal(installed.targetDir, target);
  const docs = renderApiDocFiles();
  for (const file of API_DOC_FILES) assert.equal(await readFile(join(target, 'skills/play-minecraft/references', file), 'utf8'), docs[file]);
  const installedMcp = JSON.parse(await readFile(join(target, 'mcp_config.json'), 'utf8'));
  const registered = installedMcp.mcpServers['gemini-ovo'];
  assert.equal(registered.command, process.execPath);
  assert.deepEqual(registered.args, [join(import.meta.dirname, '../../bin/gemini-ovo.mjs'), 'bridge']);
  assert.equal(registered.env.GEMINI_OVO_PROFILES_PATH, join(dir, 'profiles.json'));
});

test('desktopCompact delta omits _compact_envelope.full_runtime_state and Bridge/Client emit structured stderr diagnostics only', async (t) => {
  const body = new FakeBodyAdapter({ inventory: { oak_planks: 8 } });
  const core = new DaemonCore({ body, tracePath: null, desktopCompact: true });
  const secret = 'diag-delta-secret';
  const server = await new PrivateHttpServer({ core, secret, port: 0 }).listen();
  t.after(async () => { await server.close(); await core.close(); });

  const clientDiags = [];
  const client = new DaemonClient({
    port: server.port,
    secret,
    desktopCompact: true,
    diagnostics: { write: (s) => clientDiags.push(JSON.parse(s)) },
  });
  const rawEnvelopes = [];
  const origPost = client.post.bind(client);
  client.post = async (path, data, signal) => {
    const res = await origPost(path, data, signal);
    if (path === '/call' && res && typeof res === 'object' && '_compact_envelope' in res) {
      rawEnvelopes.push(structuredClone(res._compact_envelope));
    }
    return res;
  };
  const bridgeDiags = [];
  const rig = startMockBridge(t, client, {
    desktopCompact: true,
    autoFlush: true,
    diagnostics: { write: (s) => bridgeDiags.push(JSON.parse(s)) },
  });
  await rig.init();
  await rig.callTool('connect', { profile: 'local' });

  const initial = await rig.callTool('run_script', { request_id: 'delta-env-1', code: 'return 1;' });
  assert.match(initial.runtime_state, /\brev="1"/);
  body.pos.x += 2;
  const delta = await rig.callTool('get_events', { after: 0, wait_s: 0 });
  assert.match(delta.runtime_state, /\brev="2"\s+base_rev="1"/);
  assert.equal(rawEnvelopes.length, 2);
  assert.equal(rawEnvelopes[0].is_delta, false);
  assert.equal(rawEnvelopes[1].is_delta, true);
  assert.equal('full_runtime_state' in rawEnvelopes[1], false, 'delta HTTP response must omit full_runtime_state blob');

  // Handshake failure emits structured handshake_failed diagnostic on stderr sink.
  const badDiags = [];
  const badClient = new DaemonClient({
    port: server.port,
    secret: 'wrong-secret',
    diagnostics: { write: (s) => badDiags.push(JSON.parse(s)) },
  });
  t.after(() => badClient.close());
  await assert.rejects(badClient.call('status'), { code: E.AUTH_FAILED });
  assert.ok(badDiags.some((d) => d.event === 'handshake_failed' && d.code === E.AUTH_FAILED));

  // Simulated transport drop triggers reconnect_retry + reconnected diagnostics with request_id & daemonInstanceId.
  let droppedOnce = false;
  client.post = async (path, data, signal) => {
    if (path === '/call' && data.name === 'say' && !droppedOnce) {
      droppedOnce = true;
      await origPost('/detach', {});
      throw new ContractError(E.NOT_CONNECTED, 'simulated drop');
    }
    return origPost(path, data, signal);
  };
  const sayRes = await rig.callTool('say', { text: 'reconnect ok', request_id: 'diag-reconn-1' });
  assert.equal(sayRes.sent, true);
  assert.ok(clientDiags.some((d) => d.event === 'reconnect_retry' && d.request_id === 'diag-reconn-1' && d.daemonInstanceId === core.instanceId));
  assert.ok(clientDiags.some((d) => d.event === 'reconnected' && d.daemonInstanceId === core.instanceId));
  assert.equal(bridgeDiags.length, 0);
});

test('bridge tracks casual/social pending_queries on flush, counts owner_query_woken, and prevents re-wake on next run_script', async (t) => {
  let task = Promise.withResolvers();
  const rig = await createBridgeRig(t, {
    secret: 'casual-wakeup-bridge', desktopCompact: true, syncWaitMs: 3_000,
    runner: { start: () => ({ done: task.promise, stop: () => { task.resolve({ state: 'stopped' }); return task.promise; } }) },
  });
  t.after(() => task.resolve({ state: 'ok', effects: 'confirmed' }));
  await rig.init();
  await rig.callTool('connect', { profile: 'local' });
  rig.flushes.splice(0);

  const runP = rig.callTool('run_script', { code: 'mine', request_id: 'casual-b-1' });
  await new Promise(setImmediate);
  const qEv = rig.core.events.append('query', { name: 'Alex', text: '挖到哪了？', local_acked: false, local_answered: false });
  const woken = await runP;
  assert.deepEqual([woken.state, woken.owner_query_pending], ['running', undefined]);
  assert.deepEqual(woken.pending_queries?.map((q) => [q.seq, q.owner_intent]), [[qEv.seq, 'chat']]);
  rig.flushes.pop()();
  assert.ok(rig.client.deliveredQuerySeqs.has(qEv.seq));
  assert.equal((await rig.client.metrics()).smoothness.receipt_outcomes.owner_query_woken, 1);

  task.resolve({ state: 'ok', effects: 'confirmed', returned: 1 });
  await rig.core.jobs.get(woken.job_id).done;
  task = Promise.withResolvers();
  task.resolve({ state: 'ok', effects: 'confirmed', returned: 2 });
  const nextRes = await rig.callTool('run_script', { code: 'mine2', request_id: 'casual-b-2' });
  rig.flushes.pop()();
  assert.deepEqual([nextRes.state, nextRes.pending_queries], ['ok', undefined]);
});
