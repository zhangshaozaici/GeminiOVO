import test from 'node:test';
import assert from 'node:assert/strict';
import { DaemonCore, PrivateHttpServer } from '../../dist/daemon/index.js';
import { DaemonClient, StdioMcpBridge } from '../../dist/bridge/index.js';
import { FakeBodyAdapter } from '../../dist-test/fake-body-adapter.js';

function startBridgeRig(t, { body = new FakeBodyAdapter({ inventory: { oak_planks: 4 } }), secret = 'w1c-bridge-ack', desktopCompact = true, autoFlush = true, onClient } = {}) {
  return (async () => {
    const core = new DaemonCore({ body, tracePath: null, metricsPath: null, memoryDir: null, ambientChat: false, desktopCompact });
    const server = await new PrivateHttpServer({ core, secret, port: 0 }).listen();
    const client = new DaemonClient({ port: server.port, secret, desktopCompact, heartbeatIntervalMs: 0 });
    onClient?.(client);
    let receive;
    let id = 0;
    const sent = [];
    const flushes = [];
    const bridge = new StdioMcpBridge({ client, desktopCompact }).start({
      listen: (fn) => { receive = fn; },
      send: (line, onWritten) => {
        sent.push(JSON.parse(line));
        if (autoFlush) onWritten?.(null);
        else if (onWritten) flushes.push(onWritten);
      },
    });
    t.after(async () => {
      await bridge.close();
      await server.close();
      await core.close();
    });
    const raw = (msg) => receive(typeof msg === 'string' ? msg : JSON.stringify(msg));
    const rpc = async (method, params) => {
      const reqId = ++id;
      await raw({ jsonrpc: '2.0', id: reqId, method, params });
      return sent.find((m) => m.id === reqId);
    };
    const init = async () => {
      await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } });
      await raw({ jsonrpc: '2.0', method: 'notifications/initialized' });
    };
    const callTool = async (name, args = {}) => {
      const f = await rpc('tools/call', { name, arguments: args });
      assert.equal(f.result?.isError, undefined, f.result?.content?.[0]?.text);
      return JSON.parse(f.result.content[0].text);
    };
    return { body, core, server, client, bridge, sent, flushes, raw, rpc, init, callTool };
  })();
}

test('Wave 1C Track B: incremental _delivered/_delivered_query_seqs trimmed only after HTTP 200 and persisted across reconnect without re-sending', async (t) => {
  const postLog = [];
  let failNextGetEvents = false;
  let origPost;
  const rig = await startBridgeRig(t, {
    onClient(client) {
      origPost = client.post.bind(client);
      client.post = async (path, data, signal) => {
        postLog.push({ path, data: structuredClone(data) });
        if (path === '/call' && data.name === 'get_events' && failNextGetEvents) {
          failNextGetEvents = false;
          throw Object.assign(new Error('simulated timeout'), { code: 'TIMEOUT' });
        }
        return origPost(path, data, signal);
      };
    },
  });
  await rig.init();
  await rig.callTool('connect', { profile: 'local' });

  const afterBeforeRun = rig.core.events.seq;
  const r1 = await rig.callTool('run_script', { code: 'return { ok: 1 };', request_id: 'inc-1' });
  assert.equal(r1.state, 'ok');
  assert.equal(rig.client.deliveredReceipts.length, 1, 'receipt buffered before first get_events');

  // 1. Timeout on get_events MUST preserve local deliveredReceipts buffer!
  failNextGetEvents = true;
  const failFrame = await (async () => {
    try {
      await rig.callTool('get_events', { after: afterBeforeRun, wait_s: 0 });
      return null;
    } catch (err) {
      return err;
    }
  })();
  assert.ok(failFrame, 'expected simulated timeout failure');
  assert.equal(rig.client.deliveredReceipts.length, 1, 'buffer must remain intact after timeout');

  // 2. Successful HTTP 200 get_events sends _delivered once, receives acked:true, and trims local buffer.
  const ev1 = await rig.callTool('get_events', { after: afterBeforeRun, wait_s: 0 });
  assert.equal(ev1.events[0].acked, true);
  assert.equal(rig.client.deliveredReceipts.length, 0, 'local buffer must be trimmed strictly after HTTP 200');

  // 3. Subsequent get_events sends NO _delivered, yet Daemon STILL remembers ack via stable receiptSource!
  const postsBeforeSecond = postLog.length;
  const ev2 = await rig.callTool('get_events', { after: afterBeforeRun, wait_s: 0 });
  assert.equal(ev2.events[0].acked, true);
  const secondPost = postLog.slice(postsBeforeSecond).find((p) => p.path === '/call' && p.data.name === 'get_events');
  assert.equal(secondPost.data._delivered, undefined, 'must not re-send already HTTP-200-confirmed _delivered');

  // 4. Simulated transient reconnect (socket drop without /detach) -> new session.client, SAME receiptSource -> still acked without re-sending!
  const q = rig.core.events.append('query', { name: 'Alex', text: '在吗？' });
  await rig.callTool('get_events', { after: q.seq - 1, wait_s: 0 });
  assert.ok(rig.client.deliveredQuerySeqs.has(q.seq));
  await rig.callTool('get_events', { after: q.seq - 1, wait_s: 0 });
  assert.equal(rig.client.deliveredQuerySeqs.size, 0, 'deliveredQuerySeqs trimmed after HTTP 200');

  const oldGen = rig.client.sessionGen;
  rig.client.invalidate(oldGen, { preservePendingAcks: true });
  await rig.client.attach();
  assert.ok(rig.client.sessionGen > oldGen);

  const postsAfterReconnect = postLog.length;
  const evAfterReconnect = await rig.callTool('get_events', { after: afterBeforeRun, wait_s: 0 });
  const finAfterReconnect = evAfterReconnect.events.find((e) => e.type === 'job_finished' && e.job_id === r1.job_id);
  assert.equal(finAfterReconnect?.acked, true, 'Daemon must remember acked receipt across reconnect for same receiptSource');
  const postAfterReconnect = postLog.slice(postsAfterReconnect).find((p) => p.path === '/call' && p.data.name === 'get_events');
  assert.equal(postAfterReconnect.data._delivered, undefined);
  assert.equal(postAfterReconnect.data._delivered_query_seqs, undefined);

  const attentionAfterReconnect = await rig.callTool('get_events', { after: q.seq - 1, wait_s: 0, wait_mode: 'attention' });
  assert.equal(attentionAfterReconnect.events.some((e) => e.seq === q.seq), false, 'Daemon must remember acked query watermark across reconnect');
});

test('Wave 1C Track B: request_chars counts only MCP args and response_chars excludes _compact_envelope', async (t) => {
  const rig = await startBridgeRig(t, { secret: 'w1c-req-chars', desktopCompact: true });
  await rig.init();
  await rig.callTool('connect', { profile: 'local' });

  const before = rig.core.metricsSnapshot().tokens_and_payload;
  const args = { after: 0, wait_s: 0 };
  const hugeMetaRes = await rig.client.post('/call', {
    name: 'get_events',
    args,
    _desktop_compact: true,
    _receipt_source: rig.client.receiptSource,
    _delivered: Array.from({ length: 20 }, (_, i) => ({
      daemon_instance_id: rig.core.instanceId,
      job_id: `fake-job-${i}-${'x'.repeat(30)}`,
      final_event_seq: i + 1,
    })),
    _delivered_query_seqs: [1, 2, 3, 4, 5],
    _stdio_metrics: { frames: 1, chars: 100, bytes: 100 },
  });
  const after = rig.core.metricsSnapshot().tokens_and_payload;

  const expectedArgsChars = JSON.stringify(args).length;
  const deltaReqChars = after.request_chars - before.request_chars;
  assert.equal(deltaReqChars, expectedArgsChars, `request_chars must only count MCP args (${expectedArgsChars}), got ${deltaReqChars}`);

  assert.ok('_compact_envelope' in hugeMetaRes, 'HTTP response carries _compact_envelope');
  const { _compact_envelope: _env, ...cleanRes } = hugeMetaRes;
  const expectedResChars = JSON.stringify(cleanRes).length;
  const deltaResChars = after.response_chars - before.response_chars;
  assert.equal(deltaResChars, expectedResChars, `response_chars must exclude _compact_envelope (${expectedResChars}), got ${deltaResChars}`);
});

test('Ticket #36: late HTTP 200 ack response from a superseded sessionGen must NOT confirm or trim the newer connection', async (t) => {
  let holdFirstAckCall = false;
  let releaseHeldAck = null;
  let heldStarted = null;
  const postLog = [];
  const rig = await startBridgeRig(t, {
    secret: 't36-stale-http-ack',
    desktopCompact: true,
    autoFlush: false,
    onClient(client) {
      const origPost = client.post.bind(client);
      client.post = async (path, data, signal) => {
        postLog.push({ path, data: structuredClone(data) });
        const res = await origPost(path, data, signal);
        if (holdFirstAckCall && path === '/call' && data.name === 'get_events' && Array.isArray(data._delivered)) {
          holdFirstAckCall = false;
          const gate = Promise.withResolvers();
          releaseHeldAck = () => gate.resolve();
          heldStarted?.resolve();
          await gate.promise;
        }
        return res;
      };
    },
  });
  await rig.init();
  await rig.callTool('connect', { profile: 'local' });
  rig.flushes.splice(0).forEach((fn) => fn(null));

  const afterBefore = rig.core.events.seq;
  const run1 = await rig.callTool('run_script', { code: 'return { done: 1 };', request_id: 't36-late-http-1' });
  const flushRun1 = rig.flushes.pop();
  const q1 = rig.core.events.append('query', { name: 'Owner', text: '帮我收一下麦子' });
  await rig.callTool('get_events', { after: q1.seq - 1, wait_s: 0 });
  const flushQ1 = rig.flushes.pop();
  // Flush both responses onto stdout so gen 1 has BOTH deliveredReceipts and deliveredQuerySeqs pending.
  flushRun1(null);
  flushQ1(null);
  assert.equal(rig.client.deliveredReceipts.length, 1);
  assert.ok(rig.client.deliveredQuerySeqs.has(q1.seq));

  // Start an in-flight get_events on gen 1 carrying _delivered + _delivered_query_seqs, delaying its HTTP 200 return.
  const oldGen = rig.client.sessionGen;
  holdFirstAckCall = true;
  heldStarted = Promise.withResolvers();
  const staleCallP = rig.client.call('get_events', { after: afterBefore, wait_s: 0 });
  await heldStarted.promise;

  // Explicitly detach gen 1 (Daemon clears receiptSource!) and re-attach as gen 2 on the SAME Daemon instance.
  await rig.client.post('/detach', {});
  rig.client.invalidate(oldGen);
  await rig.client.attach();
  const newGen = rig.client.sessionGen;
  assert.ok(newGen > oldGen);

  // On gen 2, Daemon cleared receiptSource on /detach, so get_events returns unacked receipt + unread query and buffers them for gen 2.
  const freshEv = await rig.callTool('get_events', { after: afterBefore, wait_s: 0 });
  rig.flushes.pop()(null);
  const freshFin = freshEv.events.find((e) => e.type === 'job_finished' && e.job_id === run1.job_id);
  assert.equal(freshFin?.acked, undefined, 'gen 2 must receive unacked receipt after explicit /detach');
  assert.equal(rig.client.deliveredReceipts.length, 1, 'gen 2 buffered its own delivered receipt');
  assert.ok(rig.client.deliveredQuerySeqs.has(q1.seq), 'gen 2 buffered its own delivered query');

  // Now release gen 1's late HTTP 200 response!
  releaseHeldAck();
  await staleCallP;

  // Gen 1's late HTTP 200 MUST NOT clear gen 2's pending ack buffers or mark them confirmed for gen 2.
  assert.equal(rig.client.deliveredReceipts.length, 1, 'late gen 1 HTTP 200 must not trim gen 2 deliveredReceipts');
  assert.ok(rig.client.deliveredQuerySeqs.has(q1.seq), 'late gen 1 HTTP 200 must not trim gen 2 deliveredQuerySeqs');

  // Next gen 2 get_events must still send _delivered & _delivered_query_seqs so Daemon acknowledges them for gen 2.
  const postsBeforeConfirm = postLog.length;
  const confirmedEv = await rig.callTool('get_events', { after: afterBefore, wait_s: 0 });
  rig.flushes.pop()(null);
  const confirmedFin = confirmedEv.events.find((e) => e.type === 'job_finished' && e.job_id === run1.job_id);
  assert.equal(confirmedFin?.acked, true, 'gen 2 must confirm receipt on Daemon with its own request');
  const confirmPost = postLog.slice(postsBeforeConfirm).find((p) => p.path === '/call' && p.data.name === 'get_events');
  assert.ok(Array.isArray(confirmPost?.data?._delivered) && confirmPost.data._delivered.length === 1);
  assert.deepEqual(confirmPost?.data?._delivered_query_seqs, [q1.seq]);
});

test('Ticket #36: real Bridge + Daemon verify request_id recovery, REQUEST_CONFLICT, reconnect, cancel, write error, out-of-order replies, and cross-connection isolation', async (t) => {
  const rig = await startBridgeRig(t, { secret: 't36-e2e-matrix', desktopCompact: true, autoFlush: false });
  await rig.init();
  await rig.callTool('connect', { profile: 'local' });
  rig.flushes.splice(0).forEach((fn) => fn(null));

  // 1. Same-instance request_id recovery + conflicting params rejection (REQUEST_CONFLICT) for run_script and say.
  const firstRun = await rig.callTool('run_script', { code: 'return 42;', request_id: 't36-rec-1' });
  rig.flushes.pop()(null);
  assert.equal(firstRun.returned, 42);
  const recoveredRun = await rig.callTool('run_script', { code: 'return 42;', request_id: 't36-rec-1' });
  rig.flushes.pop()(null);
  assert.equal(recoveredRun.job_id, firstRun.job_id);
  assert.equal(rig.core.jobs.size, 1, 'same request_id must recover without launching a duplicate job');

  const conflictRunFrame = await rig.rpc('tools/call', {
    name: 'run_script',
    arguments: { code: 'return 99;', request_id: 't36-rec-1' },
  });
  rig.flushes.pop()?.(null);
  assert.equal(conflictRunFrame.result?.isError, true);
  assert.equal(JSON.parse(conflictRunFrame.result.content[0].text).code, 'REQUEST_CONFLICT');
  assert.equal(rig.core.jobs.size, 1);

  const firstSay = await rig.callTool('say', { text: 'hello once', request_id: 't36-say-1' });
  rig.flushes.pop()?.(null);
  assert.equal(firstSay.sent, true);
  const recoveredSay = await rig.callTool('say', { text: 'hello once', request_id: 't36-say-1' });
  rig.flushes.pop()?.(null);
  assert.equal(recoveredSay.sent, true);
  assert.deepEqual(rig.body.chatLines, ['hello once'], 'same say request_id must not re-send chat');

  const conflictSayFrame = await rig.rpc('tools/call', {
    name: 'say',
    arguments: { text: 'different text', request_id: 't36-say-1' },
  });
  rig.flushes.pop()?.(null);
  assert.equal(conflictSayFrame.result?.isError, true);
  assert.equal(JSON.parse(conflictSayFrame.result.content[0].text).code, 'REQUEST_CONFLICT');

  // 2. Out-of-order stdout flushes on the SAME connection must not regress stateAck.
  rig.body.pos = { x: 3, y: 64, z: 0 };
  const olderRes = await rig.callTool('get_events', { after: 0, wait_s: 0 });
  const flushOlder = rig.flushes.pop();
  const olderRev = Number(/\brev="(\d+)"/.exec(olderRes.runtime_state)[1]);
  rig.body.pos = { x: 6, y: 64, z: 0 };
  const newerRes = await rig.callTool('get_events', { after: 0, wait_s: 0 });
  const flushNewer = rig.flushes.pop();
  const newerRev = Number(/\brev="(\d+)"/.exec(newerRes.runtime_state)[1]);
  assert.ok(newerRev > olderRev, `expected newerRev (${newerRev}) > olderRev (${olderRev})`);

  flushNewer(null);
  assert.equal(rig.client.stateAck?.rev, newerRev);
  flushOlder(null);
  assert.equal(rig.client.stateAck?.rev, newerRev, 'out-of-order older flush must never regress stateAck.rev');

  // 3. Cancelled delivery and failed stdout write must NOT advance stateAck or ack unread owner query.
  const prevRev = rig.client.stateAck.rev;
  const unreadQ = rig.core.events.append('query', { name: 'Owner', text: '把木头放到箱子里' });
  rig.body.pos = { x: 9, y: 64, z: 0 };
  const cancelFrame = await rig.rpc('tools/call', {
    name: 'get_events',
    arguments: { after: unreadQ.seq - 1, wait_s: 0 },
  });
  await rig.raw({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: cancelFrame.id } });
  rig.flushes.pop()(null);
  assert.equal(rig.client.stateAck.rev, prevRev);
  assert.equal(rig.client.deliveredQuerySeqs.has(unreadQ.seq), false);

  rig.body.pos = { x: 12, y: 64, z: 0 };
  await rig.callTool('get_events', { after: unreadQ.seq - 1, wait_s: 0 });
  rig.flushes.pop()(new Error('EPIPE'));
  assert.equal(rig.client.stateAck.rev, prevRev);
  assert.equal(rig.client.deliveredQuerySeqs.has(unreadQ.seq), false);

  // 4. Superseded connection (old sessionGen) flush and direct markStateAck must NEVER acknowledge messages/state for new connection,
  //    and same-instance request_id recovery still works after reconnect.
  await rig.callTool('get_events', { after: unreadQ.seq - 1, wait_s: 0 });
  const staleFlushFromGen1 = rig.flushes.pop();
  const oldGen = rig.client.sessionGen;
  await rig.client.post('/detach', {});
  rig.client.invalidate(oldGen);
  await rig.client.attach();
  const newGen = rig.client.sessionGen;
  assert.ok(newGen > oldGen);

  // Re-establish gen 2 baseline stateAck (rev=1), then fire gen 1's stale flush and stale markStateAck.
  const gen2Base = await rig.callTool('get_events', { after: 0, wait_s: 0, limit: 1 });
  rig.flushes.pop()(null);
  const gen2Rev = Number(/\brev="(\d+)"/.exec(gen2Base.runtime_state)[1]);
  assert.equal(rig.client.stateAck?.sessionGen, newGen);
  assert.equal(rig.client.stateAck?.rev, gen2Rev);

  staleFlushFromGen1(null);
  assert.equal(
    rig.client.markStateAck(
      { daemonInstanceId: rig.core.instanceId, epoch: rig.core.epoch, rev: gen2Rev + 50, anchorRev: gen2Rev + 50, isDelta: false },
      oldGen,
    ),
    false,
    'markStateAck with stale attachGen must return false',
  );
  assert.equal(rig.client.stateAck?.rev, gen2Rev, 'stale connection must not advance newer connection stateAck');
  assert.equal(rig.client.deliveredQuerySeqs.has(unreadQ.seq), false, 'stale connection must not ack unread query for newer connection');

  // Same-instance request_id recovery still works after reconnect!
  const recoveredAfterReconnect = await rig.callTool('run_script', { code: 'return 42;', request_id: 't36-rec-1' });
  rig.flushes.pop()(null);
  assert.equal(recoveredAfterReconnect.job_id, firstRun.job_id);

  // 5. Two distinct Bridge connections on the same Daemon: old client's acks must NOT acknowledge receipts or queries for a newer client.
  const client2 = new DaemonClient({ port: rig.server.port, secret: 't36-e2e-matrix', desktopCompact: true, heartbeatIntervalMs: 0 });
  let receive2;
  let id2 = 0;
  const sent2 = [];
  const bridge2 = new StdioMcpBridge({ client: client2, desktopCompact: true }).start({
    listen: (fn) => { receive2 = fn; },
    send: (line, onWritten) => {
      sent2.push(JSON.parse(line));
      onWritten?.(null);
    },
  });
  t.after(() => bridge2.close());
  const rpc2 = async (method, params) => {
    const reqId = ++id2;
    await receive2(JSON.stringify({ jsonrpc: '2.0', id: reqId, method, params }));
    return sent2.find((m) => m.id === reqId);
  };
  await rpc2('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't2', version: '1' } });
  await receive2(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }));

  // Client 1 reads & confirms unreadQ and firstRun on Daemon.
  await rig.callTool('get_events', { after: unreadQ.seq - 1, wait_s: 0 });
  rig.flushes.pop()(null);
  await rig.callTool('get_events', { after: 0, wait_s: 0 });
  rig.flushes.pop()(null);

  // Client 2 must STILL see unreadQ in attention mode and firstRun as unacked on its own connection.
  const c2AttnFrame = await rpc2('tools/call', {
    name: 'get_events',
    arguments: { after: unreadQ.seq - 1, wait_s: 0, wait_mode: 'attention' },
  });
  const c2Attn = JSON.parse(c2AttnFrame.result.content[0].text);
  assert.ok(c2Attn.events.some((e) => e.seq === unreadQ.seq), 'old client ack must not hide unread query from a newer client');

  const c2FinFrame = await rpc2('tools/call', {
    name: 'get_events',
    arguments: { after: firstRun.final_event_seq - 1, wait_s: 0 },
  });
  const c2Fin = JSON.parse(c2FinFrame.result.content[0].text).events.find((e) => e.type === 'job_finished' && e.job_id === firstRun.job_id);
  assert.equal(c2Fin?.acked, undefined, 'old client ack must not mark receipt acked for a newer client');
});

test('Ticket #36: DaemonCore delegates internal state access to StateSyncController while preserving live reference compatibility on all 10 forwarded collections', async (t) => {
  const core = new DaemonCore({ body: new FakeBodyAdapter(), tracePath: null, metricsPath: null, memoryDir: null, ambientChat: false });
  t.after(() => core.close());

  // 1. All 10 compatibility accessors preserve exact live reference semantics (no silent copies).
  assert.strictEqual(core.deliveredJobs, core.stateSync.deliveredJobs);
  assert.strictEqual(core.issuedSyncReceipts, core.stateSync.issuedSyncReceipts);
  assert.strictEqual(core.ackedReceiptsBySource, core.stateSync.ackedReceiptsBySource);
  assert.strictEqual(core.ackedQueryWatermarkBySource, core.stateSync.ackedQueryWatermarkBySource);
  assert.strictEqual(core.requests, core.stateSync.requests);
  assert.strictEqual(core.trackers, core.stateSync.trackers);
  assert.strictEqual(core.processedAfter, core.stateSync.processedAfter);
  assert.strictEqual(core._discardedDropIds, core.stateSync.discardedDropIds);
  assert.strictEqual(core._repliedQuerySeqs, core.stateSync.repliedQuerySeqs);
  assert.strictEqual(core._chatReceivedAt, core.stateSync.chatReceivedAt);

  // 2. StateSyncController exposes explicit behavioral operations used by internal wiring.
  assert.equal(typeof core.stateSync.hasRequest, 'function');
  assert.equal(typeof core.stateSync.getProcessedAfter, 'function');
  assert.equal(typeof core.stateSync.hasRepliedQuery, 'function');
  assert.equal(typeof core.stateSync.clearDiscardedDrops, 'function');
  assert.equal(typeof core.stateSync.takeChatReceivedAt, 'function');
  assert.equal(typeof core.stateSync.advanceLastPlainSayQuerySeq, 'function');
  assert.equal(typeof core.getProcessedAfter, 'function');

  // Behavioral check through owner methods.
  const ev = core.events.append('query', { name: 'Owner', text: '停一下' });
  core.advanceProcessedAfter('c1', ev.seq);
  assert.equal(core.getProcessedAfter('c1'), ev.seq);
  assert.equal(core.stateSync.getProcessedAfter('c1'), ev.seq);
  assert.equal(core.stateSync.getProcessedAfter('missing'), 0);

  core.stateSync.rememberRepliedQuery(ev.seq);
  assert.equal(core.stateSync.hasRepliedQuery(ev.seq), true);
  core.stateSync.rememberChatReceivedAt(ev.seq, 12345);
  assert.equal(core.stateSync.takeChatReceivedAt(ev.seq), 12345);
  assert.equal(core.stateSync.takeChatReceivedAt(ev.seq), undefined);

  core.stateSync.rememberDiscardedDrops([77], 'cobblestone', 1);
  assert.equal(core._discardedDropIds.has(77), true);
  core.stateSync.clearDiscardedDrops();
  assert.equal(core._discardedDropIds.size, 0);

  core.once('req-owner-1', 'sig-1', () => ({ ok: true }));
  assert.equal(core.stateSync.hasRequest('req-owner-1'), true);
  assert.equal(core.stateSync.hasRequest('req-owner-missing'), false);

  core.stateSync.advanceLastPlainSayQuerySeq(ev.seq + 5);
  assert.equal(core.stateSync.getLatestDrainAckSeq(), ev.seq + 5);

  // 3. Internal wiring uses behavioral callbacks rather than forwarding raw Maps/Sets to MemoryToolContext.
  assert.equal(typeof core._memoryCtx.getProcessedAfter, 'function');
  assert.equal(typeof core._memoryCtx.hasRepliedQuery, 'function');
  assert.equal(core._memoryCtx.processedAfter, undefined);
  assert.equal(core._memoryCtx.repliedQuerySeqs, undefined);
});
