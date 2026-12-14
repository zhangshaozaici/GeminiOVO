import test from 'node:test';
import assert from 'node:assert/strict';
import { DaemonClient, StdioMcpBridge } from '../../dist/bridge/index.js';
import { GUIDE_RESOURCE } from '../../dist/bridge/stdio-mcp-bridge.js';
import { DaemonCore, PrivateHttpServer } from '../../dist/daemon/index.js';
import { FakeBodyAdapter } from '../../dist-test/fake-body-adapter.js';

function extractRecoveryExample(text) {
  const match = /`(\w+)\((\{[^\n`]*"full_state"[^\n`]*\})\)`/.exec(text);
  assert.ok(match, 'Expected a runnable JSON state-recovery example');
  return { tool: match[1], args: JSON.parse(match[2]) };
}

function attachBridgeOverServer({ port, secret, desktopCompact = true }) {
  const client = new DaemonClient({ port, secret, desktopCompact, heartbeatIntervalMs: 0 });
  let receive;
  let id = 0;
  const sent = [];
  const flushes = [];
  const bridge = new StdioMcpBridge({ client, desktopCompact }).start({
    listen: (fn) => {
      receive = fn;
    },
    send: (line, onWritten) => {
      sent.push(JSON.parse(line));
      if (onWritten) flushes.push(onWritten);
    },
    onClose: () => {},
    close: () => {},
  });
  const raw = (msg) => receive(typeof msg === 'string' ? msg : JSON.stringify(msg));
  const rpc = async (method, params = {}) => {
    const reqId = ++id;
    await raw({ jsonrpc: '2.0', id: reqId, method, params });
    return sent.find((m) => m.id === reqId);
  };
  const init = async () => {
    const res = await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } });
    await raw({ jsonrpc: '2.0', method: 'notifications/initialized' });
    return res;
  };
  return { client, bridge, sent, flushes, raw, rpc, init };
}

test('state recovery examples preserve non-zero cursor across duplicate reads, cancelled/failed delivery, and connection swap without skipping unread owner messages', async (t) => {
  const body = new FakeBodyAdapter({ inventory: { oak_planks: 8 } });
  const secret = 'state-recovery-acceptance';
  const core = new DaemonCore({ body, desktopCompact: true, tracePath: null, metricsPath: null, memoryDir: null, ambientChat: false });
  const server = await new PrivateHttpServer({ core, secret, port: 0 }).listen();
  const bridges = [];
  t.after(async () => {
    for (const bridge of bridges.reverse()) {
      await bridge.close();
    }
    await server.close();
    await core.close();
  });

  const rig = attachBridgeOverServer({ port: server.port, secret, desktopCompact: true });
  bridges.push(rig.bridge);
  const initRes = await rig.init();
  const guideRes = await rig.rpc('resources/read', { uri: GUIDE_RESOURCE.uri });
  const initExample = extractRecoveryExample(initRes.result.instructions);
  const guideExample = extractRecoveryExample(guideRes.result.contents[0].text);
  assert.deepEqual(initExample, guideExample);
  assert.equal(initExample.tool, 'get_events');
  assert.equal(initExample.args.wait_s, 0);
  assert.equal(initExample.args.full_state, true);

  // Connect and prove old status({ full_state: true }) fails via real MCP tools/call.
  const connFrame = await rig.rpc('tools/call', { name: 'connect', arguments: { profile: 'local' } });
  assert.equal(connFrame.result.isError, undefined);
  rig.flushes.pop()?.(null);

  const badStatusFrame = await rig.rpc('tools/call', { name: 'status', arguments: { full_state: true } });
  assert.equal(badStatusFrame.result.isError, true);
  assert.equal(JSON.parse(badStatusFrame.result.content[0].text).code, 'BAD_ARGUMENT');
  rig.flushes.pop()?.(null);

  // Establish acknowledged state baseline and prove normal get_events returns a delta.
  const baseFrame = await rig.rpc('tools/call', { name: 'get_events', arguments: { after: 0, wait_s: 0 } });
  const basePayload = JSON.parse(baseFrame.result.content[0].text);
  assert.match(basePayload.runtime_state, /\brev="1"/);
  assert.doesNotMatch(basePayload.runtime_state, /base_rev=/);
  rig.flushes.pop()?.(null);
  const baselineAck = { ...rig.client.stateAck };
  assert.equal(baselineAck.rev, 1);

  const deltaFrame = await rig.rpc('tools/call', { name: 'get_events', arguments: { after: 0, wait_s: 0 } });
  const deltaPayload = JSON.parse(deltaFrame.result.content[0].text);
  assert.match(deltaPayload.runtime_state, /base_rev="1"/);
  rig.flushes.pop()?.(null);

  // Advance processed events to a non-zero cursor, then append an unread owner query.
  const priorNotice = core.events.append('notice', { text: 'already-handled' });
  const lastProcessed = priorNotice.seq;
  assert.ok(lastProcessed > 0);
  const unreadOwner1 = core.events.append('query', { name: 'Owner', text: '先停一下回来' });
  body.pos = { x: 12, y: 64, z: -4 };

  const recoverArgs1 = { ...initExample.args, after: lastProcessed };

  // 1. Cancelled delivery before stdout flush must NOT advance stateAck or ack/skip the unread owner query.
  const canceledFrame = await rig.rpc('tools/call', { name: initExample.tool, arguments: recoverArgs1 });
  const canceledPayload = JSON.parse(canceledFrame.result.content[0].text);
  assert.match(canceledPayload.runtime_state, /^<runtime_state /);
  assert.doesNotMatch(canceledPayload.runtime_state, /base_rev=/);
  assert.deepEqual(canceledPayload.events.map((e) => e.seq), [unreadOwner1.seq]);
  assert.equal(core.jobs.size, 0);
  await rig.raw({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: canceledFrame.id } });
  rig.flushes.pop()?.(null);
  assert.equal(rig.client.stateAck.rev, baselineAck.rev);
  assert.equal(rig.client.deliveredQuerySeqs.size, 0);

  // Attention check before flush still surfaces unreadOwner1.
  const attnAfterCancel = await rig.rpc('tools/call', {
    name: 'get_events',
    arguments: { after: lastProcessed, wait_s: 0, wait_mode: 'attention' },
  });
  const attnAfterCancelPayload = JSON.parse(attnAfterCancel.result.content[0].text);
  assert.deepEqual(attnAfterCancelPayload.events.map((e) => e.seq), [unreadOwner1.seq]);
  await rig.raw({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: attnAfterCancel.id } });
  rig.flushes.pop()?.(null);

  // 2. Write error on stdout flush must NOT advance stateAck or ack/skip the unread owner query.
  const writeErrFrame = await rig.rpc('tools/call', { name: guideExample.tool, arguments: { ...guideExample.args, after: lastProcessed } });
  const writeErrPayload = JSON.parse(writeErrFrame.result.content[0].text);
  assert.doesNotMatch(writeErrPayload.runtime_state, /base_rev=/);
  assert.deepEqual(writeErrPayload.events.map((e) => e.seq), [unreadOwner1.seq]);
  rig.flushes.pop()?.(new Error('broken pipe'));
  assert.equal(rig.client.stateAck.rev, baselineAck.rev);
  assert.equal(rig.client.deliveredQuerySeqs.size, 0);

  // 3. Flushed recovery + duplicate read with the same non-zero cursor must NOT skip unreadOwner1 or advance processedAfter past lastProcessed.
  const recovered1Frame = await rig.rpc('tools/call', { name: initExample.tool, arguments: recoverArgs1 });
  const recovered1Payload = JSON.parse(recovered1Frame.result.content[0].text);
  assert.doesNotMatch(recovered1Payload.runtime_state, /base_rev=/);
  assert.deepEqual(recovered1Payload.events.map((e) => e.seq), [unreadOwner1.seq]);
  rig.flushes.pop()?.(null);
  const recoveredRev = Number(/\brev="(\d+)"/.exec(recovered1Payload.runtime_state)[1]);
  assert.equal(rig.client.stateAck.rev, recoveredRev);
  assert.equal(rig.client.stateAck.anchorRev, recoveredRev);

  // Duplicate recovery read with the same after=lastProcessed still returns full state and unreadOwner1.
  const dupFrame = await rig.rpc('tools/call', { name: guideExample.tool, arguments: { ...guideExample.args, after: lastProcessed } });
  const dupPayload = JSON.parse(dupFrame.result.content[0].text);
  assert.doesNotMatch(dupPayload.runtime_state, /base_rev=/);
  assert.deepEqual(dupPayload.events.map((e) => e.seq), [unreadOwner1.seq]);
  rig.flushes.pop()?.(null);
  for (const seq of core.processedAfter.values()) {
    assert.ok(seq <= lastProcessed, `processedAfter (${seq}) must not skip past lastProcessed (${lastProcessed})`);
  }

  // Subsequent normal get_events resumes delta compression against the newly recovered full state.
  const resumedDeltaFrame = await rig.rpc('tools/call', { name: 'get_events', arguments: { after: lastProcessed, wait_s: 0 } });
  const resumedDeltaPayload = JSON.parse(resumedDeltaFrame.result.content[0].text);
  assert.match(resumedDeltaPayload.runtime_state, /base_rev=/);
  assert.deepEqual(resumedDeltaPayload.events.map((e) => e.seq), [unreadOwner1.seq]);
  rig.flushes.pop()?.(null);

  // 4. Connection swap (detach + reattach with stale flush, then brand-new client) must NOT skip unread owner messages.
  const lastProcessed2 = unreadOwner1.seq;
  const unreadOwner2 = core.events.append('query', { name: 'Owner', text: '去拿铁镐' });
  body.pos = { x: 20, y: 64, z: -4 };

  const staleFrame = await rig.rpc('tools/call', { name: initExample.tool, arguments: { ...initExample.args, after: lastProcessed2 } });
  const staleFlush = rig.flushes.pop();
  assert.deepEqual(JSON.parse(staleFrame.result.content[0].text).events.map((e) => e.seq), [unreadOwner2.seq]);

  const oldGen = rig.client.sessionGen;
  await rig.client.post('/detach', {});
  rig.client.invalidate(oldGen);
  await rig.client.attach();
  assert.ok(rig.client.sessionGen > oldGen);
  // Late flush from the superseded connection must be ignored.
  staleFlush?.(null);
  assert.equal(rig.client.deliveredQuerySeqs.size, 0);
  assert.equal(rig.client.stateAck, null);

  const afterReattachAttn = await rig.rpc('tools/call', {
    name: 'get_events',
    arguments: { after: lastProcessed2, wait_s: 0, wait_mode: 'attention' },
  });
  const afterReattachPayload = JSON.parse(afterReattachAttn.result.content[0].text);
  assert.deepEqual(afterReattachPayload.events.map((e) => e.seq), [unreadOwner2.seq]);
  rig.flushes.pop()?.(null);

  // Brand-new client connection swapping in also recovers full state and receives unreadOwner2 without skipping it.
  const rig2 = attachBridgeOverServer({ port: server.port, secret, desktopCompact: true });
  bridges.push(rig2.bridge);
  await rig2.init();
  const guide2 = await rig2.rpc('resources/read', { uri: GUIDE_RESOURCE.uri });
  const ex2 = extractRecoveryExample(guide2.result.contents[0].text);
  const swappedRecovery = await rig2.rpc('tools/call', { name: ex2.tool, arguments: { ...ex2.args, after: lastProcessed2 } });
  const swappedPayload = JSON.parse(swappedRecovery.result.content[0].text);
  assert.match(swappedPayload.runtime_state, /^<runtime_state /);
  assert.doesNotMatch(swappedPayload.runtime_state, /base_rev=/);
  assert.deepEqual(swappedPayload.events.map((e) => e.seq), [unreadOwner2.seq]);
  assert.equal(core.jobs.size, 0);
  await rig2.raw({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: swappedRecovery.id } });
  rig2.flushes.pop()?.(null);

  const swappedAttn = await rig2.rpc('tools/call', {
    name: 'get_events',
    arguments: { after: lastProcessed2, wait_s: 0, wait_mode: 'attention' },
  });
  assert.deepEqual(JSON.parse(swappedAttn.result.content[0].text).events.map((e) => e.seq), [unreadOwner2.seq]);
  rig2.flushes.pop()?.(null);
});
