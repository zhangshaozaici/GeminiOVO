import test from 'node:test';
import assert from 'node:assert/strict';
import { DaemonCore, PrivateHttpServer } from '../../dist/daemon/index.js';
import { DaemonClient, StdioMcpBridge } from '../../dist/bridge/index.js';
import { FakeBodyAdapter } from '../../dist-test/fake-body-adapter.js';

function startBridgeRig(t, { body = new FakeBodyAdapter({ inventory: { oak_planks: 4 } }), secret = 'w1c-bridge-ack', desktopCompact = true, onClient } = {}) {
  return (async () => {
    const core = new DaemonCore({ body, tracePath: null, metricsPath: null, memoryDir: null, ambientChat: false, desktopCompact });
    const server = await new PrivateHttpServer({ core, secret, port: 0 }).listen();
    const client = new DaemonClient({ port: server.port, secret, desktopCompact, heartbeatIntervalMs: 0 });
    onClient?.(client);
    let receive;
    let id = 0;
    const sent = [];
    const bridge = new StdioMcpBridge({ client, desktopCompact }).start({
      listen: (fn) => { receive = fn; },
      send: (line, onWritten) => {
        sent.push(JSON.parse(line));
        onWritten?.(null);
      },
    });
    t.after(async () => {
      await bridge.close();
      await server.close();
      await core.close();
    });
    const rpc = async (method, params) => {
      await receive(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }));
      return sent.at(-1);
    };
    const init = async () => {
      await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } });
      await receive(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }));
    };
    const callTool = async (name, args = {}) => {
      const f = await rpc('tools/call', { name, arguments: args });
      assert.equal(f.result?.isError, undefined, f.result?.content?.[0]?.text);
      return JSON.parse(f.result.content[0].text);
    };
    return { body, core, server, client, init, callTool };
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
