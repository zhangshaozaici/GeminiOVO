import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { createInterface } from 'node:readline';
import { StdioMcpBridge,DaemonClient,lineTransport } from '../../dist/bridge/index.js';
import { PrivateHttpServer,DaemonCore } from '../../dist/daemon/index.js';
import { MCP_TOOL_NAMES, SCRIPT_CAPABILITIES } from '../../dist/contracts/index.js';
import { FakeBodyAdapter } from '../../dist/body/index.js';
import { once } from 'node:events';

test('in-memory line transport negotiates MCP, lists and forwards exactly the contract tools',async t=>{
  let receive; const frames=[],diagnostics=[],calls=[];
  const bridge=new StdioMcpBridge({client:{call:async(name,args)=>{calls.push(name);return args;}},
    diagnostics:{write:s=>diagnostics.push(s)}}).start({listen:fn=>{receive=fn;},send:s=>frames.push(JSON.parse(s))});
  t.after(()=>bridge.close());
  let id=0;
  const req=async(method,params)=>{ await receive(JSON.stringify({jsonrpc:'2.0',id:++id,method,params})); return frames.at(-1); };
  assert.equal((await req('initialize',{protocolVersion:'2025-03-26'})).result.protocolVersion,'2025-03-26');
  await receive(JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'})); assert.equal(frames.length,1);
  const list=await req('tools/list'); assert.deepEqual(list.result.tools.map(t=>t.name),MCP_TOOL_NAMES);
  for(const name of MCP_TOOL_NAMES) assert.deepEqual(JSON.parse((await req('tools/call',{name,arguments:{}})).result.content[0].text),{});
  assert.deepEqual(calls,MCP_TOOL_NAMES); assert.deepEqual(diagnostics,[]);
  await receive('not JSON'); assert.equal(frames.at(-1).error.code,-32700);
});
test('bridge refuses protocol/API mismatch and unauthenticated endpoint before forwarding operations',async t=>{
  const core=new DaemonCore(),server=new PrivateHttpServer({core,secret:'local secret',port:0}); await server.listen();
  t.after(async()=>{await server.close();await core.close();});
  for(const [opts,code] of [[{protocolVersion:'old'},'VERSION_MISMATCH'],[{apiVersion:'new'},'VERSION_MISMATCH'],[{secret:'wrong'},'AUTH_FAILED']]) {
    const c=new DaemonClient({secret:'local secret',port:server.port,...opts});
    await assert.rejects(c.call('status'),{code}); await c.close();
  }
  assert.equal(server.sessions.size,0);
});
test('lost attachment socket releases the controller without disconnecting the body',async t=>{
  const body=new FakeBodyAdapter(),core=new DaemonCore({body}),secret='attachment';
  const server=await new PrivateHttpServer({core,secret,port:0}).listen();
  const first=new DaemonClient({port:server.port,secret}),second=new DaemonClient({port:server.port,secret});
  t.after(async()=>{ await second.close(); await server.close(); await core.close(); });
  const initial=await first.call('connect',{profile:'local'});
  await assert.rejects(second.call('say',{text:'not yet',request_id:'a'}),{code:'BODY_BUSY'});
  const session=[...server.sessions.values()].find(s=>s.client===core.controller);
  const gone=once(session.lease,'close');
  first.lifetime.abort(); await gone; // No /detach request from this client.
  await second.call('say',{text:'still here',request_id:'b'});
  const after=await second.call('status');
  assert.equal(after.connectionEpoch,initial.connectionEpoch); assert.equal(body.logins,1);
  assert.deepEqual(body.chatLines,['still here']);
});

test('attach heartbeats reach only the private HTTP stream, never MCP transport; EOF clears the session',async t=>{
  const core=new DaemonCore(),secret='pulse', server=await new PrivateHttpServer({core,secret,port:0,heartbeatMs:5}).listen();
  const client=new DaemonClient({port:server.port,secret}), frames=[];
  const bridge=new StdioMcpBridge({client}).start({listen(){},send:s=>frames.push(s)});
  t.after(async()=>{await bridge.close();await server.close();await core.close();});
  await client.attach(); assert.equal(client.attachment.headers.get('X-Gemini-Instance'),core.instanceId);
  const session=[...server.sessions.values()][0], write=session.lease.write.bind(session.lease), heartbeat=Promise.withResolvers();
  session.lease.write=(chunk,...args)=>{heartbeat.resolve(chunk);return write(chunk,...args);};
  assert.equal(await heartbeat.promise,'\n'); assert.deepEqual(frames,[]);
  session.lease.end();
  for(let i=0;i<100 && client.token;i++) await new Promise(r=>setTimeout(r,5));
  assert.equal(client.token,null);assert.equal(client.attachment,null);assert.equal(client.lifetime,null);
});

test('late EOF and stream errors cannot clear a newer attachment generation',async()=>{
  const c=new DaemonClient({secret:'private'}), ended=Promise.withResolvers();
  c.sessionGen=3;
  const old=c.consume({body:(async function*(){await ended.promise;throw Error('old stream ended');})()},3);
  c.sessionGen=4;c.token='new';c.lifetime=new AbortController();c.attachment={new:true};
  ended.resolve();await old;
  assert.equal(c.token,'new');assert.deepEqual(c.attachment,{new:true});assert.equal(c.lifetime.signal.aborted,false);
});

test('stdout-flushed sync receipt auto-dedups only same attachment; dropped/stale/error writes do not',async t=>{
  const body=new FakeBodyAdapter(), core=new DaemonCore({body}), secret='auto-dedup';
  const server=await new PrivateHttpServer({core,secret,port:0}).listen();
  t.after(async()=>{ await server.close(); await core.close(); });

  const input=new PassThrough();
  let holdCallback=null, nextWriteReturns=true;
  const writtenLines=[];
  const mockOutput={
    write(chunk,cb) {
      writtenLines.push(chunk);
      if (typeof cb==='function') holdCallback=cb;
      return nextWriteReturns;
    },
  };
  const client=new DaemonClient({port:server.port,secret});
  const bridge=new StdioMcpBridge({client}).start(lineTransport(input,mockOutput));
  t.after(async()=>{ await bridge.close(); input.destroy(); });

  const rpc=async(id,method,params)=>{
    input.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n');
    while (writtenLines.length<id) await new Promise(r=>setImmediate(r));
    return JSON.parse(writtenLines[id-1]);
  };
  await rpc(1,'initialize',{protocolVersion:'2025-03-26',capabilities:{}});
  input.write(JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'})+'\n');
  const plainStatus=JSON.parse((await rpc(2,'tools/call',{name:'status',arguments:{}})).result.content[0].text);
  assert.equal('capabilities' in plainStatus,false);
  const fullStatus=JSON.parse((await rpc(3,'tools/call',{name:'status',arguments:{capabilities:true}})).result.content[0].text);
  assert.ok(Array.isArray(fullStatus.capabilities) && fullStatus.capabilities.length===SCRIPT_CAPABILITIES.length);

  await rpc(4,'tools/call',{name:'connect',arguments:{profile:'local'}});
  const after=core.events.seq;

  // Even when output.write returns true, before flush callback executes, delivery is NOT confirmed.
  nextWriteReturns=true;
  const runReply=await rpc(5,'tools/call',{name:'run_script',arguments:{code:"return 'ok'",request_id:'sync-1'}});
  const runData=JSON.parse(runReply.result.content[0].text);
  assert.ok(runData.final_event_seq>=1);
  assert.equal(client.deliveredReceipts.length,0);
  const beforeFlush=JSON.parse((await rpc(6,'tools/call',{name:'get_events',arguments:{after,wait_s:0}})).result.content[0].text);
  assert.equal(beforeFlush.events[0].returned,'ok');
  assert.equal(beforeFlush.events[0].acked,undefined);

  // Flushing the callback on the same attachment marks delivery and auto-dedups subsequent get_events.
  assert.equal(typeof holdCallback,'function');
  const flushCb=holdCallback; holdCallback=null;
  flushCb();
  assert.equal(client.deliveredReceipts.length,1);
  const afterFlush=JSON.parse((await rpc(7,'tools/call',{name:'get_events',arguments:{after,wait_s:0}})).result.content[0].text);
  assert.equal(afterFlush.events[0].acked,true);
  assert.equal(afterFlush.events[0].returned,undefined);

  // Error callback on stdout write must NOT mark delivered.
  const run2=await rpc(8,'tools/call',{name:'run_script',arguments:{code:"return 'err-cb'",request_id:'sync-2'}});
  const run2Data=JSON.parse(run2.result.content[0].text);
  const errCb=holdCallback; holdCallback=null;
  errCb(new Error('stdout broken'));
  assert.equal(client.deliveredReceipts.some(r=>r.job_id===run2Data.job_id),false);

  // Stale callback from prior attachment generation after reconnect must be ignored and receipts wiped.
  const run3=await rpc(9,'tools/call',{name:'run_script',arguments:{code:"return 'stale'",request_id:'sync-3'}});
  const run3Data=JSON.parse(run3.result.content[0].text);
  const staleCb=holdCallback; holdCallback=null;
  client.invalidate(client.sessionGen);
  assert.equal(client.deliveredReceipts.length,0);
  await client.attach();
  staleCb();
  assert.equal(client.deliveredReceipts.length,0);
  const afterReattach=await client.call('get_events',{after:run3Data.final_event_seq-1,wait_s:0});
  assert.equal(afterReattach.events[0].returned,'stale');
  assert.equal(afterReattach.events[0].acked,undefined);
});

test('non-terminal run_script and isError responses never register delivery callbacks',async t=>{
  let cbCount=0;
  let receive;
  const mockClient={
    sessionGen:1,
    markDelivered() { cbCount++; },
    async call(name) {
      if (name==='say') throw new Error('boom');
      return { state:'running', job_id:'j-async' };
    },
  };
  const bridge=new StdioMcpBridge({client:mockClient}).start({
    listen:fn=>{ receive=fn; },
    send:(_line,onWritten)=>{ if (onWritten) onWritten(); },
  });
  t.after(()=>bridge.close());
  await receive(JSON.stringify({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-03-26'}}));
  await receive(JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'}));
  await receive(JSON.stringify({jsonrpc:'2.0',id:2,method:'tools/call',params:{name:'run_script',arguments:{code:'return 1',request_id:'a'}}}));
  await receive(JSON.stringify({jsonrpc:'2.0',id:3,method:'tools/call',params:{name:'say',arguments:{text:'hi',request_id:'b'}}}));
  assert.equal(cbCount,0);
});

test('desktopCompact wakes for e51 until its page is flushed, then only for e52 on the same job',async t=>{
  const task=Promise.withResolvers(), secret='query-delivery';
  const core=new DaemonCore({body:new FakeBodyAdapter(),
    runner:{start:()=>({done:task.promise,stop:()=>task.resolve({state:'stopped'})})}});
  const server=await new PrivateHttpServer({core,secret,port:0}).listen();
  const client=new DaemonClient({port:server.port,secret,desktopCompact:true});
  let receive, frame, id=0;
  const bridge=new StdioMcpBridge({client}).start({
    listen:fn=>{ receive=fn; }, send:(line,flush)=>{ frame={reply:JSON.parse(line),flush}; },
  });
  t.after(async()=>{ task.resolve({state:'ok'}); await bridge.close(); await server.close(); await core.close(); });
  const rpc=(method,params,id)=>receive(JSON.stringify({jsonrpc:'2.0',method,params,id}));
  const call=async(name,args)=>{
    await rpc('tools/call',{name,arguments:args},++id);
    assert.ok(!frame.reply.result.isError,frame.reply.result.content[0].text);
    return {...frame,data:JSON.parse(frame.reply.result.content[0].text)};
  };
  await rpc('initialize',{},++id); await rpc('notifications/initialized');
  await call('connect',{profile:'local'});
  while (core.events.seq<47) core.events.append('notice');
  core.events.append('query',{text:'你在哪？',local_answered:true});
  core.events.append('query',{text:'你在干啥？'});
  core.events.append('notice');
  const args={code:'dig',request_id:'dig'}, page=()=>call('get_events',{after:49,wait_s:0});
  let listening=Promise.withResolvers();
  const onQuery=core.events.onQuery.bind(core.events);
  t.mock.method(core.events,'onQuery',wake=>{ const off=onQuery(wake); listening.resolve(); return off; });
  const waiting=call('run_script',args);
  assert.equal(await Promise.race([listening.promise.then(()=>true),waiting.then(()=>false)]),true,
    'old status questions must not shortcut the receipt wait');
  // Inject the cue at the transport boundary. Actual owner chat yielding is tested separately.
  core.events.append('query',{text:'先回家'});
  const first=(await waiting).data;
  assert.equal(first.state,'running');
  assert.equal(first.owner_query_pending,51);
  const canceled=await page();
  assert.deepEqual(canceled.data.events.map(e=>e.seq),[50,51]);
  await rpc('notifications/cancelled',{requestId:canceled.reply.id}); canceled.flush();
  (await page()).flush(new Error('write failed'));
  const confirmed=await page(); // still unflushed
  assert.equal(client.deliveredQuerySeqs.size,0);
  const unflushed=(await call('run_script',args)).data;
  assert.equal(unflushed.state,'running');
  assert.equal(unflushed.job_id,first.job_id);
  assert.equal(unflushed.owner_query_pending,51);
  assert.equal((await client.metrics()).smoothness.receipt_outcomes.owner_query_woken,0);
  confirmed.flush(); assert.deepEqual([...client.deliveredQuerySeqs],[51]);
  await call('say',{text:'在呢。',request_id:'hello'});

  listening=Promise.withResolvers();
  const retry=call('run_script',args);
  assert.equal(await Promise.race([listening.promise.then(()=>true),retry.then(()=>false)]),true,'e51 caused a second wake');
  core.events.append('query',{text:'别挖了，去打怪'});
  const nextReceipt=await retry, next=nextReceipt.data;
  assert.equal(next.state,'running'); assert.equal(next.owner_query_pending,52);
  assert.equal(core.active.id,next.job_id); assert.equal(core.events.seq,52);
  nextReceipt.flush();
  assert.deepEqual((await client.metrics()).smoothness.receipt_outcomes,{
    terminal_delivered:0,running_delivered:1,owner_query_woken:1,canceled_before_flush:1,write_error:1,recovery_lookups:2,
  });

  const stale=await page(), gen=client.sessionGen;
  await client.post('/detach',{}); client.invalidate(gen); await client.attach();
  stale.flush(); assert.equal(client.deliveredQuerySeqs.size,0);
  const recovered=(await call('run_script',args)).data;
  assert.equal(recovered.job_id,next.job_id); assert.equal(recovered.owner_query_pending,51);
  assert.equal((await client.metrics()).smoothness.receipt_outcomes.recovery_lookups,3);
  for (const invalid of [51,['51'],[1.5],[0],[2**53],Array(513).fill(51)]) {
    await assert.rejects(client.post('/call',{name:'run_script',args,_desktop_compact:true,_delivered_query_seqs:invalid}),
      {code:'BAD_ARGUMENT'});
  }
});

test('an attachment to a restarted daemon cannot reuse query deliveries or a processed cursor',async t=>{
  const secret='query-restart';
  const client=new DaemonClient({secret,desktopCompact:true});
  let port=0, oldInstance, oldGen;
  t.after(()=>client.close());
  for (const restarting of [false,true]) {
    const task=Promise.withResolvers(), core=new DaemonCore({body:new FakeBodyAdapter(),
      runner:{start:()=>({done:task.promise,stop:()=>task.resolve({state:'stopped'})})}});
    const server=await new PrivateHttpServer({core,secret,port}).listen();
    if (!restarting) {
      port=server.port; client.base='http://127.0.0.1:'+port;
    }
    try {
      await client.call('status'); await client.call('connect',{profile:'local'});
      const {seq}=core.events.append('query',{text:'先回家'});
      if (!restarting) {
        oldInstance=client.daemonInstanceId; oldGen=client.sessionGen;
        await client.call('get_events',{after:seq,wait_s:0});
        client.markDeliveredQueries([seq],oldGen);
        assert.deepEqual([...client.deliveredQuerySeqs],[seq]);
      } else {
        assert.notEqual(client.daemonInstanceId,oldInstance);
        client.markDeliveredQueries([seq],oldGen);
        assert.equal(client.deliveredQuerySeqs.size,0);
        const r=await client.call('run_script',{code:'dig',request_id:'new'});
        assert.equal(r.state,'deferred'); assert.equal(r.owner_query_pending,seq);
        core.events.append('query',{text:'你在干啥？'});
        task.resolve({state:'ok',effects:'confirmed'});
        const resumed=await client.call('run_script',{code:'dig',request_id:'new',processed_after:seq});
        assert.equal(resumed.state,'ok');
        assert.equal(resumed.owner_query_pending,undefined);
      }
    } finally {
      await server.close(); task.resolve({state:'ok'}); await core.close();
      // Wait for EOF from this generation before the next listener takes the port.
      if (client.attachment) await once(client.lifetime.signal,'abort');
    }
  }
});

test('StdioMcpBridge coerces non-object params, answers ping regardless of state, and suppresses canceled replies', async t => {
  let receive;
  const sent = [];
  let clientCalled = 0;
  const inflightCall = Promise.withResolvers();
  const inflightMetrics = Promise.withResolvers();
  const bridge = new StdioMcpBridge({
    client: {
      sessionGen: 1,
      async call(_name, _args, { signal }) {
        clientCalled++;
        signal.addEventListener('abort', () => {}, { once: true });
        return inflightCall.promise;
      },
      async metrics() {
        clientCalled++;
        return inflightMetrics.promise;
      },
    },
  }).start({
    listen: (fn) => { receive = fn; },
    send: (line) => sent.push(JSON.parse(line)),
  });
  t.after(() => bridge.close());

  // ping works even before initialize and without touching client.
  await receive(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: null }));
  assert.deepEqual(sent.at(-1), { jsonrpc: '2.0', id: 1, result: {} });
  assert.equal(clientCalled, 0);

  // params: null coerces safely to {}.
  await receive(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'initialize', params: null }));
  assert.ok(sent.at(-1).result?.protocolVersion);
  await receive(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }));

  // Cancel in-flight tools/call (including id: 0) and resources/read; replies must be suppressed even if client settles later.
  const sentBefore = sent.length;
  const pendingCall = receive(JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'tools/call', params: { name: 'status', arguments: {} } }));
  await receive(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 0 } }));
  inflightCall.resolve({ state: 'offline' });
  await pendingCall;

  const pendingRead = receive(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'resources/read', params: { uri: 'gemini-ovo://metrics' } }));
  await receive(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 3 } }));
  inflightMetrics.reject(new Error('late error'));
  await pendingRead;

  assert.equal(sent.length, sentBefore);
});

test('desktopCompact StateAck registers on stdout flush for run_script (including running) and get_events; rejects error, cancel, writeErr, and stale attach', async t => {
  const body = new FakeBodyAdapter({ inventory: { oak_planks: 4 } });
  let runnerTask = Promise.withResolvers();
  const runner = { start: () => ({ done: runnerTask.promise, stop() {} }) };
  const core = new DaemonCore({ body, runner, syncWaitMs: 5 });
  const secret = 'state-ack-secret';
  const server = await new PrivateHttpServer({ core, secret, port: 0 }).listen();
  t.after(async () => {
    runnerTask.resolve({ state: 'ok', effects: 'confirmed', returned: 1 });
    await server.close();
    await core.close();
  });

  const input = new PassThrough();
  let holdCallback = null;
  const writtenLines = [];
  const mockOutput = {
    write(chunk, cb) {
      writtenLines.push(chunk);
      if (typeof cb === 'function') holdCallback = cb;
      else if (typeof cb === 'object') {}
      return true;
    },
  };
  const client = new DaemonClient({ port: server.port, secret, desktopCompact: true });
  const bridge = new StdioMcpBridge({ client, desktopCompact: true }).start(lineTransport(input, mockOutput));
  t.after(async () => { await bridge.close(); input.destroy(); });

  const rpc = async (id, method, params) => {
    input.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    while (writtenLines.length < id) await new Promise((r) => setImmediate(r));
    return JSON.parse(writtenLines[id - 1]);
  };

  await rpc(1, 'initialize', { protocolVersion: '2025-03-26', capabilities: {} });
  input.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  await rpc(2, 'tools/call', { name: 'connect', arguments: { profile: 'local' } });
  holdCallback?.(); holdCallback = null;

  // 1. run_script returning state='running' registers StateAck on onWritten, NEVER deliveredReceipts.
  const runReply = await rpc(3, 'tools/call', { name: 'run_script', arguments: { code: 'return 1', request_id: 'async-ack' } });
  const runData = JSON.parse(runReply.result.content[0].text);
  assert.equal(runData.state, 'running');
  assert.equal(client.stateAck, null);
  assert.equal(client.deliveredReceipts.length, 0);
  holdCallback(); holdCallback = null;
  assert.ok(client.stateAck);
  assert.equal(client.stateAck.source, 'run_script');
  assert.equal(client.stateAck.rev, 1);
  assert.equal(client.stateAck.anchorRev, 1);
  assert.equal(client.deliveredReceipts.length, 0);

  // 2. Async job finishes; first get_events delivers full event, registers BOTH StateAck and deliveredReceipts on flush;
  //    second get_events on same attachment auto-dedups job_finished to { acked: true } and sends compact delta!
  const after = core.events.seq;
  runnerTask.resolve({ state: 'ok', effects: 'confirmed', returned: 'done-async' });
  await core.active.done;
  const ev1 = JSON.parse((await rpc(4, 'tools/call', { name: 'get_events', arguments: { after, wait_s: 0 } })).result.content[0].text);
  assert.equal(ev1.events[0].returned, 'done-async');
  assert.equal(ev1.events[0].acked, undefined);
  assert.match(ev1.runtime_state, /base_rev="1"/);
  assert.equal(client.deliveredReceipts.length, 0);
  holdCallback(); holdCallback = null;
  assert.equal(client.deliveredReceipts.length, 1);
  assert.equal(client.stateAck.source, 'get_events');

  const ev2 = JSON.parse((await rpc(5, 'tools/call', { name: 'get_events', arguments: { after, wait_s: 0 } })).result.content[0].text);
  assert.equal(ev2.events[0].acked, true);
  assert.equal(ev2.events[0].returned, undefined);
  holdCallback(); holdCallback = null;

  // 3. Cancellation after write initiation (before onWritten fires) blocks BOTH StateAck and deliveredReceipts!
  runnerTask = Promise.withResolvers();
  const prevStateAck = { ...client.stateAck };
  runnerTask.resolve({ state: 'ok', effects: 'confirmed', returned: 'cancel-write' });
  body.pos.x += 2;
  const evBeforeCancel = await rpc(6, 'tools/call', { name: 'run_script', arguments: { code: 'return 2', request_id: 'cancel-write' } });
  const cancelPayload = JSON.parse(evBeforeCancel.result.content[0].text);
  assert.ok(cancelPayload.final_event_seq >= 1);
  input.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 6 } }) + '\n');
  await new Promise((r) => setImmediate(r));
  holdCallback(); holdCallback = null;
  assert.deepEqual(client.stateAck, prevStateAck);
  assert.equal(client.deliveredReceipts.some((r) => r.job_id === cancelPayload.job_id), false);

  // 4. Write error callback blocks StateAck & deliveredReceipts; isError response does too; reattach wipes StateAck.
  runnerTask = Promise.withResolvers();
  runnerTask.resolve({ state: 'ok', effects: 'confirmed', returned: 'write-err' });
  body.pos.x += 2;
  const errWriteReply = await rpc(7, 'tools/call', { name: 'run_script', arguments: { code: 'return 3', request_id: 'write-err' } });
  const errWriteData = JSON.parse(errWriteReply.result.content[0].text);
  holdCallback(new Error('broken pipe')); holdCallback = null;
  assert.deepEqual(client.stateAck, prevStateAck);
  assert.equal(client.deliveredReceipts.some((r) => r.job_id === errWriteData.job_id), false);
  assert.deepEqual((await client.metrics()).smoothness.receipt_outcomes,{
    terminal_delivered:1,running_delivered:1,owner_query_woken:0,canceled_before_flush:1,write_error:1,recovery_lookups:0,
  }); // The ACK stub is not another terminal delivery.

  await rpc(8, 'tools/call', { name: 'say', arguments: { text: '/illegal', request_id: 'err-say' } });
  holdCallback?.(); holdCallback = null;
  assert.deepEqual(client.stateAck, prevStateAck);

  client.invalidate(client.sessionGen);
  assert.equal(client.stateAck, null);
  assert.equal(client.deliveredReceipts.length, 0);
});

test('StdioMcpBridge out-of-order race substitutes fallback full state and prevents StateAck regression', async t => {
  let receive;
  const sent = [];
  const writtenCbs = [];
  const curStateAck = { sessionGen: 1, daemonInstanceId: 'inst-1', epoch: 1, rev: 1, anchorRev: 1, source: 'run_script' };
  const mockClient = {
    sessionGen: 1,
    daemonInstanceId: 'inst-1',
    token: 't',
    closed: false,
    get stateAck() { return this._ack; },
    set stateAck(v) { this._ack = v; },
    _ack: curStateAck,
    markStateAck(ack, gen) {
      return DaemonClient.prototype.markStateAck.call(this, ack, gen);
    },
    markDelivered() { return true; },
    recordStdioEmit() {},
    async call(name, _args, { onEnvelope }) {
      if (name === 'get_events') {
        // Rendered earlier against anchorRev=1, carrying full fallback in private envelope.
        onEnvelope?.({
          epoch: 1, rev: 2, base_rev: 1, anchor_rev: 1, is_delta: true,
          full_runtime_state: '<runtime_state epoch="1" offline="false" stale="false" rev="2">{"v":{"hp":20,"food":20}}</runtime_state>',
        });
        return {
          events: [],
          next_cursor: 0,
          gap: false,
          dropped: 0,
          runtime_state: '<runtime_state epoch="1" offline="false" stale="false" rev="2" base_rev="1"/>',
          _compact_envelope: { leaked: true },
        };
      }
      // Concurrent run_script finishes first and advances anchor to rev=10!
      onEnvelope?.({ epoch: 1, rev: 10, base_rev: null, anchor_rev: 10, is_delta: false });
      return {
        state: 'ok',
        effects: 'confirmed',
        runtime_state: '<runtime_state epoch="1" offline="false" stale="false" rev="10">{"v":{"hp":20,"food":20}}</runtime_state>',
      };
    },
  };

  const bridge = new StdioMcpBridge({ client: mockClient, desktopCompact: true }).start({
    listen: (fn) => { receive = fn; },
    send: (line, onWritten) => {
      sent.push(JSON.parse(line));
      if (onWritten) writtenCbs.push(onWritten);
    },
  });
  t.after(() => bridge.close());

  await receive(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }));
  await receive(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }));

  // Trigger run_script first and flush it -> anchor advances to rev=10.
  await receive(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'run_script', arguments: { code: 'return 1', request_id: 'r1' } } }));
  writtenCbs.shift()();
  assert.equal(mockClient.stateAck.rev, 10);
  assert.equal(mockClient.stateAck.anchorRev, 10);

  // Now stale get_events (delta against base_rev=1) resolves and gets sent:
  // Bridge must substitute fallback full state, strip _compact_envelope, and keep StateAck at rev=10!
  await receive(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_events', arguments: { after: 0, wait_s: 0 } } }));
  writtenCbs.shift()();
  const payload = JSON.parse(sent.at(-1).result.content[0].text);
  assert.equal('_compact_envelope' in payload, false);
  assert.doesNotMatch(payload.runtime_state, /base_rev=/);
  assert.match(payload.runtime_state, /rev="2"/);
  assert.equal(mockClient.stateAck.rev, 10);
  assert.equal(mockClient.stateAck.anchorRev, 10);
});

test('StdioMcpBridge explicit state_rev delta preserves newer anchorRev instead of regressing to old base_rev', async (t) => {
  let receive;
  const writtenCbs = [];
  const mockClient = {
    sessionGen: 1,
    daemonInstanceId: 'inst-1',
    token: 't',
    closed: false,
    stateAck: { sessionGen: 1, daemonInstanceId: 'inst-1', epoch: 1, rev: 10, anchorRev: 10, source: 'run_script' },
    markStateAck(ack, gen) {
      return DaemonClient.prototype.markStateAck.call(this, ack, gen);
    },
    markDelivered() { return true; },
    recordStdioEmit() {},
    async call(_name, _args, { onEnvelope }) {
      onEnvelope?.({ epoch: 1, rev: 11, base_rev: 2, anchor_rev: 10, is_delta: true });
      return {
        events: [],
        next_cursor: 0,
        gap: false,
        dropped: 0,
        runtime_state: '<runtime_state epoch="1" offline="false" stale="false" rev="11" base_rev="2">{"v":{"hp":19,"food":20}}</runtime_state>',
      };
    },
  };

  const bridge = new StdioMcpBridge({ client: mockClient, desktopCompact: true }).start({
    listen: (fn) => { receive = fn; },
    send: (_line, onWritten) => { if (onWritten) writtenCbs.push(onWritten); },
  });
  t.after(() => bridge.close());

  await receive(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }));
  await receive(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }));
  await receive(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_events', arguments: { after: 0, wait_s: 0, state_rev: 2 } } }));
  writtenCbs.shift()();

  assert.equal(mockClient.stateAck.rev, 11);
  assert.equal(mockClient.stateAck.anchorRev, 10);
});

test('DaemonClient keeps /attach stream alive past handshakeTimeoutMs and preserves desktopCompact deltas', async (t) => {
  const body = new FakeBodyAdapter({ inventory: { stick: 1 } });
  const core = new DaemonCore({ body });
  const secret = 'attach-lifetime';
  const server = await new PrivateHttpServer({ core, secret, port: 0, heartbeatMs: 20 }).listen();
  const client = new DaemonClient({ port: server.port, secret, handshakeTimeoutMs: 60, desktopCompact: true });
  t.after(async () => {
    await client.close();
    await server.close();
    await core.close();
  });

  await client.call('connect', { profile: 'local' });
  const first = await client.call('get_events', { after: 0, wait_s: 0 });
  assert.match(first.runtime_state, /rev="1"/);
  assert.equal(server.sessions.size, 1);

  await new Promise((r) => setTimeout(r, 150));
  assert.ok(client.token, 'attachment session token must remain alive past handshakeTimeoutMs');
  assert.equal(server.sessions.size, 1);

  body.inventory = { stick: 5 };
  const second = await client.call('get_events', { after: first.next_cursor, wait_s: 0, state_rev: 1 });
  assert.match(second.runtime_state, /rev="2" base_rev="1"/);
  const m = await client.metrics();
  assert.equal(m.tokens_and_payload.runtime_state.full_render_reasons.initial, 1);
});

test('StdioMcpBridge piggybacks e2e_ms and job correlation with ZERO extra HTTP round trips', async (t) => {
  const body = new FakeBodyAdapter({ inventory: { oak_planks: 4 } });
  const core = new DaemonCore({ body });
  const secret = 'bridge-timing-secret';
  const server = await new PrivateHttpServer({ core, secret, port: 0 }).listen();
  const client = new DaemonClient({ port: server.port, secret, desktopCompact: true });

  const postPaths = [];
  const origPost = client.post.bind(client);
  client.post = async (path, data, signal) => {
    postPaths.push(path);
    return origPost(path, data, signal);
  };

  let receive;
  const sentFrames = [];
  const flushQueue = [];
  const bridge = new StdioMcpBridge({ client, desktopCompact: true }).start({
    listen: (fn) => { receive = fn; },
    send: (line, onWritten) => {
      sentFrames.push(JSON.parse(line));
      if (onWritten) flushQueue.push(onWritten);
    },
  });
  t.after(async () => {
    await bridge.close();
    await server.close();
    await core.close();
  });

  let id = 0;
  const rpc = async (method, params) => {
    await receive(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }));
    return sentFrames.at(-1);
  };

  await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {} });
  await receive(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }));

  // Connect + flush -> 1 sample queued in client, ZERO extra HTTP calls.
  await rpc('tools/call', { name: 'connect', arguments: { profile: 'local' } });
  assert.equal(client.pendingBridgeTiming.length, 0);
  flushQueue.shift()();
  assert.equal(client.pendingBridgeTiming.length, 1);
  const postsBeforeRun = postPaths.length; // /challenge, /attach, /call(connect)

  // run_script flushes -> piggybacks connect timing on /call(run_script), queues run_script timing with job_id + request_id.
  const runReply = await rpc('tools/call', {
    name: 'run_script',
    arguments: { code: 'return 7;', request_id: 'bt-run-1' },
  });
  const runData = JSON.parse(runReply.result.content[0].text);
  assert.equal(postPaths.length, postsBeforeRun + 1);
  assert.equal(client.pendingBridgeTiming.length, 0);
  flushQueue.shift()();
  assert.equal(client.pendingBridgeTiming.length, 1);
  assert.equal(client.pendingBridgeTiming[0].job_id, runData.job_id);
  assert.equal(client.pendingBridgeTiming[0].request_id, 'bt-run-1');

  // Canceled write and write error must NOT record bridge_timing (note status calls flushed prior run_script sample).
  const cancelCall = rpc('tools/call', { name: 'status', arguments: {} });
  const cancelFrame = await cancelCall;
  assert.equal(client.pendingBridgeTiming.length, 0);
  await receive(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: cancelFrame.id } }));
  flushQueue.shift()();
  assert.equal(client.pendingBridgeTiming.length, 0);

  await rpc('tools/call', { name: 'status', arguments: {} });
  flushQueue.shift()(new Error('broken stdout'));
  assert.equal(client.pendingBridgeTiming.length, 0);

  // Batch two flushes (isError say + ok status) before next HTTP call so pendingBridgeTiming holds 2 samples.
  const pendingSay = rpc('tools/call', { name: 'say', arguments: { text: '/bad', request_id: 'bt-bad-say' } });
  const pendingStatus = rpc('tools/call', { name: 'status', arguments: {} });
  await pendingSay;
  await pendingStatus;
  flushQueue.shift()();
  flushQueue.shift()();
  assert.equal(client.pendingBridgeTiming.length, 2);

  // Reading metrics via resources/read on active attachment uses a single /metrics POST (zero extra HTTP calls).
  const postsBeforeMetrics = postPaths.length;
  const metricsFrame = await rpc('resources/read', { uri: 'gemini-ovo://metrics' });
  flushQueue.shift()();
  assert.deepEqual(postPaths.slice(postsBeforeMetrics), ['/metrics']);
  let metrics = JSON.parse(metricsFrame.result.contents[0].text);
  let bt = metrics.smoothness.bridge_timing;
  assert.equal(bt.e2e_ms.calls, 4);
  assert.equal(bt.e2e_ms.errors, 1);
  assert.ok(bt.e2e_ms.avg_ms >= 0);
  assert.equal(bt.correlated_jobs, 1);
  assert.equal(bt.last_job_id, runData.job_id);
  assert.equal(bt.last_request_id, 'bt-bad-say');
  assert.equal(client.pendingBridgeTiming.length, 0);

  // Transient post failure restores pendingBridgeTiming across re-attach without dropping samples.
  await rpc('tools/call', { name: 'status', arguments: {} });
  flushQueue.shift()();
  assert.equal(client.pendingBridgeTiming.length, 1);
  const prevBridgeTiming = [...client.pendingBridgeTiming];
  const savedPost = client.post;
  client.post = async () => {
    const err = new Error('temporary drop');
    err.code = 'NOT_CONNECTED';
    throw err;
  };
  await assert.rejects(client.metrics(), { code: 'NOT_CONNECTED' });
  assert.deepEqual(client.pendingBridgeTiming, prevBridgeTiming);
  client.post = savedPost;

  const postsBeforeReattach = postPaths.length;
  const recoveredFrame = await rpc('resources/read', { uri: 'gemini-ovo://metrics' });
  flushQueue.shift()();
  assert.deepEqual(postPaths.slice(postsBeforeReattach), ['/challenge', '/attach', '/metrics']);
  metrics = JSON.parse(recoveredFrame.result.contents[0].text);
  bt = metrics.smoothness.bridge_timing;
  assert.equal(bt.e2e_ms.calls, 5);
  assert.equal(client.pendingBridgeTiming.length, 0);
});

test('desktopCompact chains stateAck.rev deltas on successive turns and tracks stderr gen vs emitted', async (t) => {
  const body = new FakeBodyAdapter({ inventory: { oak_planks: 4 } });
  const core = new DaemonCore({ body });
  const secret = 's'.repeat(64);
  const server = await new PrivateHttpServer({ core, secret, port: 0 }).listen();

  let receive;
  const sentFrames = [];
  const flushQueue = [];
  const client = new DaemonClient({ port: server.port, secret, desktopCompact: true });
  const bridge = new StdioMcpBridge({ client, desktopCompact: true }).start({
    listen: (fn) => { receive = fn; },
    send: (line, onWritten) => {
      sentFrames.push(JSON.parse(line));
      if (onWritten) flushQueue.push(onWritten);
    },
  });
  t.after(async () => {
    await bridge.close();
    await server.close();
    await core.close();
  });

  let id = 0;
  const rpc = async (method, params) => {
    await receive(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }));
    flushQueue.shift()?.();
    return sentFrames.at(-1);
  };

  await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'd', version: '1' } });
  await receive(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }));

  await rpc('tools/call', { name: 'connect', arguments: { profile: 'local' } });
  const r1 = JSON.parse((await rpc('tools/call', {
    name: 'run_script',
    arguments: { request_id: 'rev-chain-0', code: 'return 1;' },
  })).result.content[0].text);
  assert.match(r1.runtime_state, /\brev="1"/);

  body.pos = { x: 4, y: 64, z: 0 };
  const e2 = JSON.parse((await rpc('tools/call', { name: 'get_events', arguments: { after: 0, wait_s: 0 } })).result.content[0].text);
  assert.match(e2.runtime_state, /\brev="2"\s+base_rev="1"/);

  body.pos = { x: 8, y: 64, z: 0 };
  const r3 = JSON.parse((await rpc('tools/call', {
    name: 'run_script',
    arguments: { request_id: 'rev-chain-1', code: 'await mc.equip({ item: "oak_planks", destination: "hand" }); return true;' },
  })).result.content[0].text);
  assert.match(r3.runtime_state, /\brev="3"\s+base_rev="2"/);
  assert.equal('stderr' in r3, false);

  const metrics = core.metricsSnapshot();
  assert.ok(metrics.tokens_and_payload.stderr_generated_chars > 0);
  assert.equal(metrics.tokens_and_payload.stderr_emitted_chars, 0);
});

test('SF1: flushed run_script pending_queries marks deliveredQuerySeqs and skips canceled/error/stale flushes', async (t) => {
  const deliveredCalls = [];
  let receive;
  const flushQueue = [];
  let mode = 'pending';
  const mockClient = {
    sessionGen: 7,
    markDeliveredQueries(seqs, gen) {
      deliveredCalls.push({ seqs, gen });
    },
    async call() {
      if (mode === 'error') throw new Error('call failed');
      return {
        state: 'running',
        job_id: 'job-sf1',
        owner_query_pending: 12,
        pending_queries: [
          { seq: 12, name: 'Alex', text: 'first', at: 1, local_acked: false },
          { seq: 'bad', name: 'Alex', text: 'ignore', at: 2, local_acked: false },
          { seq: 15, name: 'Alex', text: 'second', at: 3, local_acked: true },
        ],
      };
    },
  };
  const bridge = new StdioMcpBridge({ client: mockClient }).start({
    listen: (fn) => { receive = fn; },
    send: (_line, onWritten) => { if (onWritten) flushQueue.push(onWritten); },
  });
  t.after(() => bridge.close());

  await receive(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }));
  flushQueue.shift()?.();
  await receive(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }));

  // 1. Successful flush records valid integer query seqs.
  await receive(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'run_script', arguments: { code: 'return 1', request_id: 'sf1-ok' } } }));
  assert.equal(deliveredCalls.length, 0);
  flushQueue.shift()();
  assert.deepEqual(deliveredCalls, [{ seqs: [12, 15], gen: 7 }]);

  // 2. Write error or stale sessionGen must NOT mark deliveredQuerySeqs.
  await receive(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'run_script', arguments: { code: 'return 1', request_id: 'sf1-err' } } }));
  flushQueue.shift()(new Error('broken pipe'));
  assert.equal(deliveredCalls.length, 1);

  await receive(JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'run_script', arguments: { code: 'return 1', request_id: 'sf1-stale' } } }));
  mockClient.sessionGen = 8;
  flushQueue.shift()();
  assert.equal(deliveredCalls.length, 1);

  mode = 'error';
  await receive(JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'run_script', arguments: { code: 'return 1', request_id: 'sf1-fail' } } }));
  flushQueue.shift()?.();
  assert.equal(deliveredCalls.length, 1);
});

test('M3-C MCP resources/list and resources/read expose gemini-ovo://playbooks from contracts without daemon auth', async (t) => {
  const { StdioMcpBridge } = await import('../../dist/bridge/stdio-mcp-bridge.js');
  const { PLAYBOOKS_RESOURCE_URI } = await import('../../dist/bridge/stdio-mcp-bridge.js').catch(() => ({}));

  const lines = [];
  let onLineFn = null;
  const client = {
    async call() {
      throw new Error('daemon should not be called for local playbooks resource');
    },
  };
  const bridge = new StdioMcpBridge({ client });
  bridge.start({
    listen(fn) { onLineFn = fn; },
    send(line) { lines.push(JSON.parse(line)); },
  });
  t.after(() => bridge.close?.());

  const sendReq = async (id, method, params = {}) => {
    await onLineFn(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    return lines.find((m) => m.id === id);
  };

  const initRes = await sendReq(100, 'initialize', { protocolVersion: '2024-11-05', clientInfo: { name: 'test' } });
  assert.ok(initRes?.result?.capabilities);
  await onLineFn(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }));

  const listRes = await sendReq(101, 'resources/list');
  assert.ok(listRes?.result?.resources);
  const playbooksEntry = listRes.result.resources.find((r) => r.uri === (PLAYBOOKS_RESOURCE_URI || 'gemini-ovo://playbooks'));
  assert.ok(playbooksEntry, 'expected gemini-ovo://playbooks in resources/list');

  const readRes = await sendReq(102, 'resources/read', { uri: 'gemini-ovo://playbooks' });
  assert.ok(readRes?.result?.contents?.[0]?.text);
  const payload = JSON.parse(readRes.result.contents[0].text);
  assert.equal(payload.api_version !== undefined || Array.isArray(payload.playbooks), true);
  assert.ok(Array.isArray(payload.playbooks));
  assert.ok(payload.playbooks.some((p) => p.id === 'gather'));
  assert.ok(payload.limits);

  const toolsRes = await sendReq(103, 'tools/list');
  assert.equal(toolsRes?.result?.tools?.length, 8);
});

test('P1-15: Bridge keepalive fallback never assigns two different inventories to the same rev', async (t) => {
  const body = new FakeBodyAdapter({ inventory: { stick: 1 } });
  let finishJob;
  const runner = {
    start() {
      const done = new Promise((resolve) => { finishJob = resolve; });
      return { pid: 1, done, stop() { finishJob?.({ state: 'stopped', effects: 'confirmed' }); return done; } };
    },
  };
  const core = new DaemonCore({ body, runner, syncWaitMs: 10 });
  const secret = 'p1-15-secret';
  const server = await new PrivateHttpServer({ core, secret, port: 0 }).listen();
  const client = new DaemonClient({ port: server.port, secret, desktopCompact: true });

  let receive;
  const sentFrames = [];
  const flushQueue = [];
  const bridge = new StdioMcpBridge({ client, desktopCompact: true }).start({
    listen: (fn) => { receive = fn; },
    send: (line, onWritten) => {
      sentFrames.push(JSON.parse(line));
      if (onWritten) flushQueue.push(onWritten);
    },
  });
  t.after(async () => {
    finishJob?.({ state: 'ok', effects: 'confirmed' });
    await bridge.close();
    await server.close();
    await core.close();
  });

  let id = 0;
  const rpc = async (method, params) => {
    await receive(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }));
    flushQueue.shift()?.();
    return sentFrames.at(-1);
  };

  await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {} });
  await receive(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }));
  await rpc('tools/call', { name: 'connect', arguments: { profile: 'local' } });

  // 1. Initial run_script -> rev="1" with { stick: 1 }.
  const r1 = JSON.parse((await rpc('tools/call', {
    name: 'run_script',
    arguments: { code: 'return 1', request_id: 'p1-15-job' },
  })).result.content[0].text);
  assert.equal(r1.state, 'running');
  assert.match(r1.runtime_state, /\brev="1"/);
  assert.match(r1.runtime_state, /"stick":1/);
  assert.equal(client.stateAck.rev, 1);

  // 2. Inventory changes during active job; simulate Bridge stateAck mismatch so Bridge triggers fallback full_runtime_state on keepalive.
  body.inventory = { stick: 1, diamond: 5 };
  // Dispatch get_events while stateAck is rev=1, then advance client.stateAck to rev=99 before flush check triggers fallback!
  const origCall = client.call.bind(client);
  client.call = async (name, args, opts) => {
    const res = await origCall(name, args, opts);
    if (name === 'get_events') {
      client.stateAck = { ...client.stateAck, rev: 99, anchorRev: 99 };
    }
    return res;
  };
  const kaPayload = JSON.parse((await rpc('tools/call', {
    name: 'get_events',
    arguments: { after: core.events.seq, wait_s: 0 },
  })).result.content[0].text);
  assert.doesNotMatch(kaPayload.runtime_state, /base_rev=/);
  assert.match(kaPayload.runtime_state, /\brev="1"/);
  assert.doesNotMatch(kaPayload.runtime_state, /diamond/);
  assert.match(kaPayload.runtime_state, /"stick":1/);

  // 3. Finish job -> subsequent non-keepalive get_events advances rev="2" with diamond.
  client.call = origCall;
  client.stateAck = { sessionGen: client.sessionGen, daemonInstanceId: client.daemonInstanceId, epoch: core.epoch, rev: 1, anchorRev: 1, source: 'get_events' };
  finishJob({ state: 'ok', effects: 'confirmed' });
  const donePayload = JSON.parse((await rpc('tools/call', {
    name: 'get_events',
    arguments: { after: 0, wait_s: 0 },
  })).result.content[0].text);
  assert.match(donePayload.runtime_state, /\brev="2"\s+base_rev="1"/);
  assert.match(donePayload.runtime_state, /diamond/);
});

test('W3-4 Bridge measures flush_ms excluding long-poll wait, attaches monotonic seq, and sends _delivered_query_seqs on get_events', async (t) => {
  const body = new FakeBodyAdapter({ inventory: { stick: 2 } });
  const core = new DaemonCore({ body });
  const secret = 'w34-bridge-timing';
  const server = await new PrivateHttpServer({ core, secret, port: 0 }).listen();
  const client = new DaemonClient({ port: server.port, secret, desktopCompact: true });

  const postedPayloads = [];
  const origPost = client.post.bind(client);
  client.post = async (path, data, signal) => {
    postedPayloads.push({ path, data: structuredClone(data) });
    if (path === '/call' && data.name === 'get_events' && data.args?.wait_s === 1) {
      await new Promise((r) => setTimeout(r, 60));
    }
    return origPost(path, data, signal);
  };

  let receive;
  const flushQueue = [];
  const bridge = new StdioMcpBridge({ client, desktopCompact: true }).start({
    listen: (fn) => { receive = fn; },
    send: (_line, onWritten) => { if (onWritten) flushQueue.push(onWritten); },
  });
  t.after(async () => {
    await bridge.close();
    await server.close();
    await core.close();
  });

  let id = 0;
  const rpc = async (method, params) => {
    await receive(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }));
  };

  await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {} });
  await receive(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }));

  await rpc('tools/call', { name: 'connect', arguments: { profile: 'local' } });
  flushQueue.shift()();
  assert.equal(client.pendingBridgeTiming.length, 1);
  const s1 = client.pendingBridgeTiming[0];
  assert.equal(s1.seq, 1);
  assert.equal(s1.tool, 'connect');
  assert.ok(typeof s1.flush_ms === 'number' && s1.flush_ms >= 0);
  assert.ok(typeof s1.e2e_ms === 'number' && s1.e2e_ms >= s1.flush_ms);

  // Append a query, fetch via get_events (with simulated 60ms long-poll wait), flush it, and verify flush_ms << e2e_ms.
  const q = core.events.append('query', { name: 'Alex', text: '在哪呢？' });
  await rpc('tools/call', { name: 'get_events', arguments: { after: 0, wait_s: 1 } });
  flushQueue.shift()();
  assert.equal(client.pendingBridgeTiming.length, 1);
  const pollSample = client.pendingBridgeTiming[0];
  assert.equal(pollSample.seq, 2);
  assert.equal(pollSample.tool, 'get_events');
  assert.ok(pollSample.e2e_ms >= 50, `expected e2e_ms >= 50ms, got ${pollSample.e2e_ms}`);
  assert.ok(pollSample.flush_ms < 40, `expected flush_ms < 40ms (excluding long-poll), got ${pollSample.flush_ms}`);
  assert.deepEqual([...client.deliveredQuerySeqs], [q.seq]);

  // Next get_events call MUST include _delivered_query_seqs too!
  await rpc('tools/call', { name: 'get_events', arguments: { after: 0, wait_s: 0 } });
  flushQueue.shift()();
  const lastGetEventsPost = [...postedPayloads].reverse().find((p) => p.path === '/call' && p.data.name === 'get_events');
  assert.deepEqual(lastGetEventsPost.data._delivered_query_seqs, [q.seq]);

  // Simulate lost HTTP reply AFTER Daemon recorded piggybacked timing -> retry re-sends SAME seq and Daemon deduplicates!
  const beforeCalls = core.metricsSnapshot().smoothness.bridge_timing.flush_ms.calls;
  const dupTiming = client.pendingBridgeTiming[0];
  assert.equal(dupTiming.seq, 3);
  const realPost = origPost;
  let injectedDrop = false;
  client.post = async (path, data, signal) => {
    const res = await realPost(path, data, signal);
    if (path === '/metrics' && !injectedDrop) {
      injectedDrop = true;
      const err = new Error('dropped response after server processed');
      err.code = 'NOT_CONNECTED';
      throw err;
    }
    return res;
  };
  const recoveredMetrics = await client.metrics();
  assert.equal(recoveredMetrics.smoothness.bridge_timing.flush_ms.calls, beforeCalls + 1);
  assert.equal(recoveredMetrics.smoothness.bridge_timing.e2e_ms.calls, beforeCalls + 1);
});

test('Wave2-M: desktopCompact bridge keeps compact receipt delivery on recoverable blocked/partial moves with status(job_id) parity', async (t) => {
  const body = new FakeBodyAdapter({ inventory: { coal: 0 } });
  const hugePayload = { status: 'ok', confirmed: { coal: 4 }, remaining: 0, note: 'z'.repeat(2500) };
  const verboseStderr = Array.from({ length: 10 }, (_, i) =>
    JSON.stringify({ id: 'mc.move', near: { x: i, y: 64, z: 0 }, status: 'blocked', reason: 'no_path', effects: 'partial' })
  ).join('\n');

  let runnerMode = 'recoverable_partial';
  const runner = {
    start(opts) {
      if (runnerMode === 'unknown_escalation') {
        return {
          done: Promise.resolve(Object.defineProperty({
            state: 'ok',
            elapsed_ms: 10,
            api_calls: 3,
            effects: 'unknown',
            stdout: 'trace',
            stderr: '{"id":"mc.use","status":"unconfirmed","effects":"unknown","unconfirmed":{"x":1,"y":64,"z":0}}',
            returned: { status: 'escalate', reason: 'unknown_effects', decision: 'inspect_world_before_retry' },
            truncated: { stdout_chars: 0, stdout_lines: 0, stderr_chars: 0, stderr_records: 0, returned_chars: 0 },
          }, 'compactEligible', { value: false })),
          stop() {},
        };
      }
      return {
        done: Promise.resolve(Object.defineProperty({
          state: 'ok',
          elapsed_ms: 15,
          api_calls: 12,
          effects: 'partial',
          stdout: '',
          stderr: verboseStderr,
          returned: hugePayload,
          truncated: { stdout_chars: 0, stdout_lines: 0, stderr_chars: 0, stderr_records: 0, returned_chars: 0 },
        }, 'compactEligible', { value: false })),
        stop() {},
      };
    },
  };

  const core = new DaemonCore({ body, runner, desktopCompact: true });
  const server = await new PrivateHttpServer({ core, secret: 'w2m-bridge-compact', port: 0 }).listen();
  const client = new DaemonClient({ port: server.port, secret: 'w2m-bridge-compact', desktopCompact: true });

  let receive;
  const sentFrames = [];
  const flushQueue = [];
  const bridge = new StdioMcpBridge({ client, desktopCompact: true }).start({
    listen: (fn) => { receive = fn; },
    send: (line, onWritten) => {
      sentFrames.push(JSON.parse(line));
      if (onWritten) flushQueue.push(onWritten);
    },
  });
  t.after(async () => {
    await bridge.close();
    await server.close();
    await core.close();
  });

  let id = 0;
  const rpc = async (method, params) => {
    await receive(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }));
    flushQueue.shift()?.();
    return sentFrames.at(-1);
  };

  await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {} });
  await receive(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }));
  await rpc('tools/call', { name: 'connect', arguments: { profile: 'local' } });

  // 1. Recoverable blocked/partial moves stay compact-eligible on run_script & status(job_id), preserving effects:'partial' and full returned in status.
  const partialRes = JSON.parse((await rpc('tools/call', {
    name: 'run_script',
    arguments: { playbook: 'gather', params: { item: 'coal', net_gain: 4 }, request_id: 'w2m-compact-partial' },
  })).result.content[0].text);
  assert.equal(partialRes.state, 'ok');
  assert.equal(partialRes.effects, 'partial');
  assert.equal('stdout' in partialRes, false);
  assert.equal('truncated' in partialRes, false);
  assert.deepEqual(partialRes.returned,hugePayload);
  assert.equal('returned_preview' in partialRes,false);
  assert.ok(partialRes.stderr.split('\n').filter(Boolean).length <= 1);

  const partialStatus = JSON.parse((await rpc('tools/call', {
    name: 'status',
    arguments: { job_id: partialRes.job_id },
  })).result.content[0].text);
  assert.equal(partialStatus.effects, 'partial');
  assert.deepEqual(partialStatus.returned, hugePayload);
  assert.equal('stdout' in partialStatus, false);
  assert.equal('truncated' in partialStatus, false);
  assert.equal(partialStatus.stderr, partialRes.stderr);

  // 2. unknown/inDoubt escalation drops compaction and preserves full stderr + truncated + stdout.
  runnerMode = 'unknown_escalation';
  const unkRes = JSON.parse((await rpc('tools/call', {
    name: 'run_script',
    arguments: { playbook: 'gather', params: { item: 'coal', net_gain: 4 }, request_id: 'w2m-compact-unknown' },
  })).result.content[0].text);
  assert.equal(unkRes.effects, 'unknown');
  assert.equal(unkRes.stdout, 'trace');
  assert.ok(unkRes.truncated);
  assert.match(unkRes.stderr, /unconfirmed/);

  // 3. V6 B1: memory tool forwards through StdioMcpBridge + DaemonClient
  const knowRes = JSON.parse((await rpc('tools/call', {
    name: 'memory',
    arguments: { action: 'knowledge_search', query: 'blaze' },
  })).result.content[0].text);
  assert.ok(Array.isArray(knowRes.results) && knowRes.results.length >= 1);
  const projRes = JSON.parse((await rpc('tools/call', {
    name: 'memory',
    arguments: { action: 'project_set', intent: 'prepare_nether', milestones: [{ id: 'm1', title: 'mine obsidian' }] },
  })).result.content[0].text);
  assert.equal(projRes.intent, 'prepare_nether');
});

