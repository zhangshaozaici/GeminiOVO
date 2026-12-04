import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import {
  MetricsTracker,
  RollingStats,
  RuntimeStateTracker,
  EventLog,
  DaemonCore,
  PrivateHttpServer,
  computeDiagnosis,
  renderMetricsReport,
  compareMetricsSnapshots,
} from '../../dist/daemon/index.js';
import { DaemonClient, StdioMcpBridge, lineTransport } from '../../dist/bridge/index.js';
import { createMineflayerDriver } from '../../dist/body/index.js';
import { FakeBodyAdapter } from '../../dist/body/testing/fake-body-adapter.js';
import { SCRIPT_CAPABILITIES } from '../../dist/contracts/index.js';
import { runMetricsCli, validateSaveLabel } from '../../scripts/metrics-report.mjs';

test('estimateTokens and RollingStats compute CJK/ASCII weights and rolling percentiles', () => {
  const tracker = new MetricsTracker();
  assert.equal(tracker.snapshot().tokens_and_payload.est_total_tokens, 0);

  const stats = new RollingStats(100);
  for (let i = 1; i <= 120; i++) {
    stats.record(i, i % 40 === 0);
  }
  const summary = stats.summary();
  assert.equal(summary.calls, 120);
  assert.equal(summary.errors, 3);
  assert.equal(summary.max_ms, 120);
  assert.equal(summary.p50_ms, 70);
  assert.equal(summary.p95_ms, 115);

  tracker.recordToolCall({
    name: 'say',
    requestChars: 12,
    responseChars: 12,
    requestTokens: 5,
    responseTokens: 3,
    durationMs: 14,
  });
  tracker.recordJob({ synced: true, elapsedMs: 120, apiCalls: 2, state: 'ok' });
  tracker.recordJob({ synced: false, elapsedMs: 26000, apiCalls: 5, state: 'ok' });
  const snap = tracker.snapshot();
  assert.equal(snap.tokens_and_payload.est_total_tokens, 8);
  assert.equal(snap.smoothness.scripts.sync_hit_rate, 50);
  assert.equal(snap.smoothness.scripts.async_overflow, 1);
  assert.match(snap.token_estimation_note, /Antigravity/);
});

test('RuntimeStateTracker delta stats and EventLog fold counters report real savings', () => {
  const tracker = new RuntimeStateTracker();
  const state = {
    position: { x: 1, y: 64, z: 2 },
    vitals: { health: 20, food: 20 },
    inventory: Object.fromEntries(Array.from({ length: 24 }, (_, i) => [`item_${i}`, i + 1])),
    effects: [],
    nearby: [],
    active_job: null,
  };
  tracker.render(state);
  assert.equal(tracker.lastRenderStats.savedChars, 0);
  tracker.render(state, { baseRev: 1 });
  assert.ok(tracker.lastRenderStats.savedChars > tracker.lastRenderStats.fullChars * 0.5);

  let now = 1000;
  const log = new EventLog({ foldMs: 1500, clock: () => now });
  log.append('low_food', { text: 'hungry' }, { noise: true, foldKey: 'food' });
  now += 200;
  log.append('low_food', { text: 'hungry' }, { noise: true, foldKey: 'food' });
  log.append('query', { text: 'hi' });
  assert.deepEqual(log.stats(), { appended: 3, folded: 1, dropped: 0, retained: 2 });
});

test('payload counters distinguish emitted, truncated, first and duplicate delivery characters', () => {
  const m = new MetricsTracker();
  m.recordJob({ truncated: { stderr_chars: 21, returned_chars: 3 } }); // unchanged daemon caller
  m.recordRuntimeRender({ fullChars: 100, emittedChars: 60 });
  const old = m.snapshot().tokens_and_payload;
  assert.deepEqual(old.runtime_state, { renders: 1, full_chars: 100, raw_chars: 100, projected_chars: 100,
    emitted_chars: 60, saved_chars: 40, saved_pct: 40, full_render_reasons: {} });
  for (const key of ['stderr_emitted_chars','returned_chars_sent','job_finished_first_chars','job_finished_dup_chars','job_finished_auto_acked_chars','job_finished_dedup_saved_chars']) assert.equal(old[key],0);

  m.recordJob({ stderrEmittedChars: 9, returnedCharsSent: 5 });
  m.recordJob({ stderr_emitted_chars: 2, returned_chars_sent: 6 });
  m.recordJobFinishedDelivery({ chars: 25 }); m.recordJobFinishedDelivery({ chars: 7, duplicate: true });
  m.recordJobFinishedDelivery({ chars: 4, duplicate: true, autoAcked: true, savedChars: 21 });
  for (const fullReason of ['epoch', 'epoch', 'gap']) {
    m.recordRuntimeRender({ rawChars: 80, projectedChars: 50, fullChars: 60, emittedChars: 50, fullReason });
  }
  const payload = m.snapshot().tokens_and_payload;
  assert.deepEqual(payload.script_truncations, { stdout_chars: 0, stderr_chars: 21, returned_chars: 3 });
  assert.equal(payload.stderr_emitted_chars, 11); assert.equal(payload.returned_chars_sent, 11);
  assert.equal(payload.job_finished_first_chars, 25); assert.equal(payload.job_finished_dup_chars, 11);
  assert.equal(payload.job_finished_auto_acked_chars, 4); assert.equal(payload.job_finished_dedup_saved_chars, 21);
  assert.deepEqual(payload.runtime_state, { renders: 4, full_chars: 280, raw_chars: 340, projected_chars: 250,
    emitted_chars: 210, saved_chars: 70, saved_pct: 25, full_render_reasons: { epoch: 2, gap: 1 } });
  assert.deepEqual(old.runtime_state.full_render_reasons, {});
});

test('phase timings and capability error counts preserve the legacy aggregate denominators', () => {
  const m = new MetricsTracker();
  m.recordCapability({ id: 'mc.place', confirmMs: 100, durationMs: 100 });
  const legacy = m.snapshot();
  assert.equal(legacy.smoothness.placement_confirm.calls, 1);
  assert.equal(legacy.smoothness.phases.place_confirm_ms.calls, 0); // old confirmMs is end-to-end
  assert.deepEqual(legacy.capability_errors, {});
  m.recordJob({ phases: { fork_to_ready_ms: 20, first_rpc_ms: 13, action_gap_ms: 0 } });
  m.recordCapability({ id: 'mc.place', errorCode: 'TIMEOUT',
    phases: { place_pose_ms: 5, place_walk_ms: 30, place_confirm_ms: 12 } });
  m.recordCapability({ id: 'mc.place', errorCode: 'TIMEOUT' });
  m.recordCapability({ id: 'mc.place', errorCode: 'OUT_OF_REACH' });
  m.recordCapability({ id: 'mc.dig', errorCode: 'TIMEOUT' });
  m.recordPhaseTiming('action_gap_ms', 8);
  for (const ms of [undefined, null, -1, NaN, Infinity]) m.recordPhaseTiming('first_rpc_ms', ms);
  const snap = m.snapshot(), phases = snap.smoothness.phases;
  assert.deepEqual(snap.capability_errors, { 'mc.place': { TIMEOUT: 2, OUT_OF_REACH: 1 }, 'mc.dig': { TIMEOUT: 1 } });
  assert.deepEqual(snap.error_codes, { TIMEOUT: 3, OUT_OF_REACH: 1 });
  assert.equal(snap.smoothness.capabilities['mc.place'].errors, 3);
  assert.deepEqual(Object.fromEntries(Object.entries(phases).map(([k,s]) => [k, [s.calls,s.avg_ms,s.p95_ms]])), {
    fork_to_ready_ms: [1,20,20], first_rpc_ms: [1,13,13], action_gap_ms: [2,4,8],
    place_pose_ms: [1,5,5], place_walk_ms: [1,30,30], place_confirm_ms: [1,12,12],
    cold_fork_to_ready_ms: [0,0,0], local_step_handoff_ms: [0,0,0],
    admission_wait_ms: [0,0,0], search_ms: [0,0,0], exec_ms: [0,0,0],
  });
});

test('navigation diagnostics separate planning budgets, execution timeouts and admission timing',()=>{
  const tracker=new MetricsTracker();
  tracker.recordPhaseTiming('admission_wait_ms',125);
  tracker.recordCapability({id:'mc.move',reason:'move_timeout',diagnosis:{code:'move_timeout'},outcome:{blocked:true},
    phases:{search_ms:20,exec_ms:75}});
  tracker.recordCapability({id:'mc.move',reason:'search_budget',diagnosis:{code:'search_budget',subCause:'cpu_limit'},outcome:{blocked:true},
    phases:{search_ms:30,exec_ms:0}});
  tracker.recordCompanionChat({kind:'owner_query'});
  tracker.recordCompanionChat({kind:'non_directive',duringJob:true});
  const snap=tracker.snapshot();
  assert.deepEqual(snap.v5_breakdown.navigation_issues,{move_timeout:1,search_budget:1});
  assert.deepEqual(snap.v5_breakdown.search_budget_causes,{cpu_limit:1});
  const phases=snap.smoothness.phases;
  assert.equal(phases.admission_wait_ms.avg_ms,125);
  assert.equal(phases.search_ms.avg_ms,25);
  assert.equal(phases.exec_ms.calls,2);
  const markdown=renderMetricsReport(snap,{baseline:{}});
  assert.match(markdown,/move_timeout=1, search_budget=1/);
  assert.match(markdown,/during_job_no_interrupt=1/);
  for (const key of ['admission_wait_ms','search_ms','exec_ms']) assert.ok(markdown.includes(key));
});

test('DaemonCore, PrivateHttpServer /metrics, StdioMcpBridge resources, and atomic flush stay clean and isolated', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gemini-ovo-metrics-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const metricsPath = join(dir, 'metrics.json');

  const body = new FakeBodyAdapter({ inventory: { oak_planks: 4 } });
  const core = new DaemonCore({ body, syncWaitMs: 5000, metricsPath });
  const secret = 'm'.repeat(64);
  const server = await new PrivateHttpServer({ core, secret, port: 0 }).listen();

  const input = new PassThrough();
  const output = new PassThrough();
  const decoder = createInterface({ input: output });
  const pending = new Map();
  let rpcId = 0;
  decoder.on('line', (line) => {
    const frame = JSON.parse(line);
    pending.get(frame.id)?.(frame);
    pending.delete(frame.id);
  });
  const request = (method, params) =>
    new Promise((resolve) => {
      const id = ++rpcId;
      pending.set(id, resolve);
      input.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });

  const client = new DaemonClient({ port: server.port, secret });
  const bridge = new StdioMcpBridge({ client }).start(lineTransport(input, output));
  t.after(async () => {
    await bridge.close();
    decoder.close();
    input.destroy();
    output.destroy();
    await server.close();
    await core.close();
  });

  const init = await request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } });
  assert.deepEqual(init.result.capabilities, { tools: {}, resources: {} });
  input.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');

  const resList = await request('resources/list', {});
  assert.equal(resList.result.resources[0].uri, 'gemini-ovo://metrics');

  const plainStatus = JSON.parse((await request('tools/call', { name: 'status', arguments: {} })).result.content[0].text);
  assert.equal('metrics' in plainStatus, false);
  assert.equal('capabilities' in plainStatus, false);

  await request('tools/call', { name: 'connect', arguments: { profile: 'local' } });
  const runReply = JSON.parse((await request('tools/call', {
    name: 'run_script',
    arguments: {
      request_id: 'm-1',
      code: 'await Promise.all([mc.observe({ what: "state" }), mc.observe({ what: "scan" })]); await mc.equip({ item: "oak_planks", destination: "hand" }); return await mc.use({ via: "block", held: "oak_planks", aim: { pos: { x: 1, y: 63, z: 0 }, normal: { x: 0, y: 1, z: 0 } }, want: { block: "oak_planks" } });',
    },
  })).result.content[0].text);
  const rev = Number(runReply.runtime_state.match(/ rev="(\d+)"/)[1]);
  await new Promise((r) => setImmediate(r));
  await request('tools/call', { name: 'get_events', arguments: { after: 0, wait_s: 0, state_rev: rev } });
  await request('tools/call', { name: 'get_events', arguments: { after: 0, wait_s: 0, state_rev: rev } });
  await request('tools/call', { name: 'say', arguments: { text: '/illegal', request_id: 'bad-say' } });

  const withMetrics = JSON.parse(
    (await request('tools/call', { name: 'status', arguments: { metrics: true, capabilities: true } })).result.content[0].text
  );
  assert.ok(Array.isArray(withMetrics.capabilities) && withMetrics.capabilities.length === SCRIPT_CAPABILITIES.length);
  assert.ok(withMetrics.metrics.tokens_and_payload.est_total_tokens > 0);
  assert.ok(withMetrics.metrics.tokens_and_payload.runtime_state.saved_pct > 0);
  assert.ok(withMetrics.metrics.tokens_and_payload.job_finished_auto_acked_chars > 0);
  assert.ok(withMetrics.metrics.tokens_and_payload.job_finished_dedup_saved_chars > 0);
  assert.equal(withMetrics.metrics.smoothness.scripts.jobs_total, 1);
  assert.equal(withMetrics.metrics.smoothness.scripts.sync_completed, 1);
  assert.equal(withMetrics.metrics.smoothness.receipt_outcomes.terminal_delivered, 1);
  assert.equal(withMetrics.metrics.smoothness.prewarm_outcomes.cold, 1);
  assert.equal(withMetrics.metrics.smoothness.placement_confirm.calls, 1);
  assert.equal(withMetrics.metrics.error_codes.POLICY_DENIED, 1);

  const unauthHttp = await fetch(`http://127.0.0.1:${server.port}/metrics`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(unauthHttp.status, 403);

  const resRead = await request('resources/read', { uri: 'gemini-ovo://metrics' });
  const resourceData = JSON.parse(resRead.result.contents[0].text);
  assert.equal(resourceData.smoothness.scripts.jobs_total, 1);
  assert.equal(resourceData.error_codes.POLICY_DENIED, 1);

  const invalidRes = await request('resources/read', { uri: 'gemini-ovo://unknown' });
  assert.equal(invalidRes.error.code, -32602);

  await core.close();
  const persisted = JSON.parse(await readFile(metricsPath, 'utf8'));
  assert.equal(persisted.smoothness.scripts.jobs_total, 1);
  assert.equal(persisted.smoothness.receipt_outcomes.terminal_delivered, 1);
});

test('receipt retransmission is idempotent, timings have independent denominators and counters retain no content',()=>{
  const metrics=new MetricsTracker(),source='1'.repeat(32);
  const names=['ready_hit','claimed_not_ready','cold','fallback'];
  for(const prewarmOutcome of names) metrics.recordJob({prewarmOutcome,synced:prewarmOutcome==='cold'});
  for (const n of [1,3,1,3]) metrics.recordReceiptTotals(source,{
    running_delivered:n,script:'private code',chat:'private chat',write_error:-3,recovery_lookups:86,
  });
  metrics.recordReceiptTotals('2'.repeat(32),{terminal_delivered:2});
  metrics.recordRecoveryLookup();
  metrics.recordPhaseTiming('lease_to_first_input_ms',-1);
  metrics.recordPhaseTiming('stall_with_move_intent_ms',0);
  const s=metrics.snapshot().smoothness;
  assert.deepEqual(s.receipt_outcomes,{terminal_delivered:2,running_delivered:3,owner_query_woken:0,
    canceled_before_flush:0,write_error:0,recovery_lookups:1});
  assert.deepEqual(s.prewarm_outcomes,Object.fromEntries(names.map(k=>[k,1])));
  assert.equal(s.scripts.sync_hit_rate,25);
  assert.deepEqual(s.body_timeline.state_counts,{no_intent:0,planning:0,entity_wait:0,digging:0,awaiting_confirm:0,handover:0,stopped:0});
  assert.equal(s.body_timeline.stall_with_move_intent_ms.calls,1);
  assert.equal(s.body_timeline.lease_to_first_input_ms.calls,0);
  assert.equal(s.handover_gap_ms.calls,0);
  assert.doesNotMatch(JSON.stringify(s),/private code|private chat/);
});

test('MineflayerDriver telemetry records tick intervals and inbound packet counters', async (t) => {
  const bot = new EventEmitter();
  Object.assign(bot, {
    _client: new EventEmitter(),
    registry: { blocksByStateId: [{ name: 'air' }, { name: 'stone' }], items: [{ name: 'air' }] },
    game: { dimension: 'overworld' },
    entity: { position: { x: 0, y: 64, z: 0 }, yaw: 0, pitch: 0, effects: {} },
    entities: { a: {}, b: {} },
    player: { ping: 12 },
    inventory: { slots: Array(46).fill(null), emptySlotCount: () => 36 },
    blockAt: () => ({ name: 'air' }),
    end() {},
  });

  const driver = createMineflayerDriver(
    { name: 'local', host: '127.0.0.1', port: 25565, version: '1.20.1', username: 'GeminiOVO', auth: 'offline' },
    { createBotImpl: () => bot, loadPathfinder() {} }
  );
  t.after(() => driver.disconnect());
  await driver.connect(1);

  bot._client.emit('window_items', { windowId: 0, items: Array(46).fill({ present: false }) });
  bot._client.emit('block_change', { location: { x: 1, y: 64, z: 1 }, type: 1 });
  bot.emit('physicsTick');
  await new Promise((r) => setTimeout(r, 20));
  bot.emit('physicsTick');
  bot.emit('spawn');
  await driver.waitForSpawn(1);

  const tlm = driver.telemetry();
  assert.equal(tlm.connected, true);
  assert.equal(tlm.ping_ms, 12);
  assert.equal(tlm.loaded_entities, 2);
  assert.equal(tlm.block_packets, 1);
  assert.equal(tlm.inventory_packets, 1);
  assert.ok(typeof tlm.tick_avg_ms === 'number' && tlm.tick_avg_ms >= 0);
  assert.ok(typeof tlm.est_tps === 'number' && tlm.est_tps > 0);
});

test('real daemon wires receipt sizes, delivery, state projection, errors and physical phase timers',async t=>{
  const body=new FakeBodyAdapter({inventory:{oak_planks:4}}), core=new DaemonCore({body});
  t.after(()=>core.close()); await core.call('connect',{profile:'local'});
  const after=core.events.seq;
  const r=await core.call('run_script',{request_id:'measure',code:`
    await mc.observe({ what: 'state' });
    await mc.equip({ item: 'oak_planks', destination: 'hand' });
    await mc.use({ via: 'block', held: 'oak_planks', aim: { pos: { x: 1, y: 63, z: 0 }, normal: { x: 0, y: 1, z: 0 } }, want: { block: 'oak_planks' } });
    try{await mc.window({action:'click',slot:90})}catch{} return 123;`});
  assert.equal(r.state,'ok'); const receipt=await core.call('status',{job_id:r.job_id});
  const ack=await core.call('get_events',{after,wait_s:0,ack_job_id:r.job_id,ack_final_seq:r.final_event_seq});
  const snap=core.metricsSnapshot(), p=snap.tokens_and_payload;
  assert.equal(p.stderr_emitted_chars,r.stderr.length);assert.ok(p.stderr_emitted_chars>0);
  assert.equal(p.returned_chars_sent,3);
  assert.equal(p.job_finished_first_chars,JSON.stringify(receipt).length);
  assert.equal(p.job_finished_dup_chars,JSON.stringify(ack.events[0]).length);assert.equal(ack.events[0].acked,true);
  assert.ok(p.runtime_state.raw_chars>0 && p.runtime_state.projected_chars>0);
  assert.equal(p.runtime_state.full_render_reasons.initial,1);
  assert.equal(snap.capability_errors['mc.window'].BAD_ARGUMENT,1);
  const phases=snap.smoothness.phases;
  for(const name of ['fork_to_ready_ms','first_rpc_ms'])
    assert.equal(phases[name].calls,1,name);
  assert.equal(phases.action_gap_ms.calls,3);
  assert.doesNotMatch(JSON.stringify(r),/fork_to_ready_ms|action_gaps_ms|place_walk_ms/);
});

test('asynchronous completion counts no delivery until first event read',async t=>{
  const task=Promise.withResolvers(), runner={start:()=>({done:task.promise,stop(){}})};
  const core=new DaemonCore({body:new FakeBodyAdapter(),runner,syncWaitMs:1});t.after(()=>core.close());
  await core.call('connect',{profile:'local'});const after=core.events.seq;
  const pending=await core.call('run_script',{code:'return 42',request_id:'slow'});assert.equal(pending.state,'running');
  const done=core.active.done;task.resolve({state:'ok',effects:'confirmed',returned:42});await done;
  const totals=()=>core.metricsSnapshot().tokens_and_payload;
  assert.equal(totals().job_finished_first_chars,0);
  const page=await core.call('get_events',{after,wait_s:0}), chars=JSON.stringify(page.events[0]).length;
  assert.equal(totals().job_finished_first_chars,chars);assert.equal(totals().job_finished_dup_chars,0);
  await core.call('get_events',{after,wait_s:0});assert.equal(totals().job_finished_dup_chars,chars);
});

test('MetricsTracker records real Stdio emitted chars/bytes, non-throw capability outcomes, and reflex outcomes', async (t) => {
  const body = new FakeBodyAdapter({ inventory: { oak_planks: 4 } });
  const core = new DaemonCore({ body });
  const secret = 'n'.repeat(64);
  const server = await new PrivateHttpServer({ core, secret, port: 0 }).listen();

  const input = new PassThrough();
  const output = new PassThrough();
  const decoder = createInterface({ input: output });
  const pending = new Map();
  let rpcId = 0;
  decoder.on('line', (line) => {
    const frame = JSON.parse(line);
    pending.get(frame.id)?.(frame);
    pending.delete(frame.id);
  });
  const request = (method, params) =>
    new Promise((resolve) => {
      const id = ++rpcId;
      pending.set(id, resolve);
      input.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });

  const client = new DaemonClient({ port: server.port, secret, desktopCompact: true });
  const bridge = new StdioMcpBridge({ client, desktopCompact: true }).start(lineTransport(input, output));
  t.after(async () => {
    await bridge.close();
    decoder.close();
    input.destroy();
    output.destroy();
    await server.close();
    await core.close();
  });

  await request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'm', version: '1' } });
  input.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  await request('tools/call', { name: 'connect', arguments: { profile: 'local' } });

  // Non-throw capability outcomes: blocked/partial/unconfirmed.
  const origExec = body.execute.bind(body);
  body.execute = async (id, args, ctx) => {
    if (id === 'mc.attack') return { status: 'blocked', reached: false, effects: 'partial' };
    if (id === 'mc.use' && args.via === 'block') return { confirmed: false, unconfirmed: [{ x: 1, y: 64, z: 0 }], effects: 'unknown' };
    if (id === 'mc.use' && args.via === 'held') return { status: 'ok', confirmed: true, effects: 'confirmed' };
    if (id === 'mc.move' && args.to?.x === 9) throw new Error('reflex path failed');
    return origExec(id, args, ctx);
  };

  const runOut = JSON.parse((await request('tools/call', {
    name: 'run_script',
    arguments: {
      request_id: 'outcomes-1',
      code: 'await mc.attack({}); await mc.use({ via: "block", aim: { pos: { x: 1, y: 63, z: 0 }, normal: { x: 0, y: 1, z: 0 } }, want: { block: "oak_planks" } }); return true;',
    },
  })).result.content[0].text);
  assert.equal(runOut.state, 'ok');
  await new Promise((r) => setImmediate(r));

  // Reflex outcomes: one success, one failure.
  const epoch = core.epoch;
  const gen = core.stopLatch.stopGeneration;
  await core.runReflex({ epoch, stopGeneration: gen, sampleAt: Date.now(), tier: 60, id: 'mc.use', args: { via: 'held', gesture: 'hold', holdMs: 1800 } }).catch(() => {});
  await core.runReflex({ epoch, stopGeneration: gen, sampleAt: Date.now() + 1, tier: 10, id: 'mc.move', args: { to: { x: 9, y: 64, z: 0 }, route: 'safe' }, hazard: 'lava', safeOnly: true }).catch(() => {});

  const metricsRes = JSON.parse(
    (await request('tools/call', { name: 'status', arguments: { metrics: true } })).result.content[0].text
  ).metrics;

  assert.ok(metricsRes.tokens_and_payload.stdio_emitted_frames >= 2);
  assert.ok(metricsRes.tokens_and_payload.stdio_emitted_chars > 0);
  assert.ok(metricsRes.tokens_and_payload.stdio_emitted_bytes >= metricsRes.tokens_and_payload.stdio_emitted_chars);

  assert.deepEqual(metricsRes.smoothness.capability_outcomes['mc.attack'], { blocked: 1, partial: 1, unconfirmed: 0 });
  assert.deepEqual(metricsRes.smoothness.capability_outcomes['mc.use'], { blocked: 0, partial: 0, unconfirmed: 1 });
  assert.deepEqual(metricsRes.capability_errors, {});

  assert.equal(metricsRes.smoothness.reflex.total, 2);
  assert.equal(metricsRes.smoothness.reflex.succeeded, 1);
  assert.equal(metricsRes.smoothness.reflex.failed, 1);
  assert.equal(metricsRes.smoothness.reflex.actions['mc.use'].succeeded, 1);
  assert.equal(metricsRes.smoothness.reflex.actions['mc.move'].failed, 1);
  assert.equal(metricsRes.smoothness.reflex.failures.INTERNAL_ERROR, 1);
  assert.ok(metricsRes.smoothness.bridge_timing.e2e_ms.calls >= 2);
  assert.equal(metricsRes.smoothness.bridge_timing.correlated_jobs, 1);
  assert.equal(metricsRes.smoothness.bridge_timing.last_job_id, runOut.job_id);
  assert.equal(metricsRes.smoothness.bridge_timing.last_request_id, 'outcomes-1');
});

test('MetricsTracker separates input vs no-input jobs, dual script error/completion denominators, and bridge_timing RollingStats', () => {
  const m = new MetricsTracker();

  // Pre-lease / tool-level run_script error increments errored_calls without polluting jobs_total.
  m.recordToolCall({ name: 'run_script', durationMs: 2, errorCode: 'BODY_BUSY' });
  m.recordToolCall({ name: 'say', durationMs: 3, errorCode: 'POLICY_DENIED' });
  let snap = m.snapshot();
  assert.equal(snap.smoothness.tools.run_script.errors, 1);
  assert.equal(snap.smoothness.scripts.errored_calls, 1);
  assert.equal(snap.smoothness.scripts.jobs_total, 0);
  assert.equal(snap.smoothness.scripts.sync_completed, 0);
  assert.equal(snap.smoothness.scripts.async_overflow, 0);
  assert.equal(snap.smoothness.scripts.sync_hit_rate, 0);
  assert.equal(snap.smoothness.body_timeline.jobs_with_input, 0);
  assert.equal(snap.smoothness.body_timeline.no_input_jobs, 0);

  // Mid-run job error increments jobs_total, sync_completed/async_overflow, errored_calls, and no_input_jobs.
  m.recordJob({ synced: true, elapsedMs: 40, apiCalls: 1, state: 'error', hadInput: false });
  m.recordJob({ synced: false, elapsedMs: 26000, apiCalls: 4, state: 'ok', hadInput: true, phases: { lease_to_first_input_ms: 18 } });
  m.recordJob({ synced: true, elapsedMs: 100, apiCalls: 2, state: 'stopped', hadInput: true });

  snap = m.snapshot();
  assert.equal(snap.smoothness.scripts.jobs_total, 3);
  assert.equal(snap.smoothness.scripts.sync_completed, 2);
  assert.equal(snap.smoothness.scripts.async_overflow, 1);
  assert.equal(snap.smoothness.scripts.errored_calls, 2);
  assert.equal(snap.smoothness.scripts.sync_hit_rate, 66.7);
  assert.equal(snap.smoothness.body_timeline.jobs_with_input, 2);
  assert.equal(snap.smoothness.body_timeline.no_input_jobs, 1);
  assert.equal(snap.smoothness.body_timeline.lease_to_first_input_ms.calls, 1);
  assert.equal(snap.smoothness.body_timeline.lease_to_first_input_ms.avg_ms, 18);

  // bridge_timing handles batched samples, invalid timings, deduplicated job_ids, and bounds correlated_jobs to 100.
  m.recordBridgeTiming({
    samples: [
      { e2e_ms: 10, job_id: 'job-a', request_id: 'req-a' },
      { e2e_ms: 30, job_id: 'job-a', request_id: 'req-b', is_error: true },
      { e2e_ms: -5, job_id: 'job-b' },
      { e2e_ms: Number.NaN },
    ],
    last_job_id: 'job-b',
    last_request_id: 'req-b',
  });
  m.recordBridgeTiming({ e2e_ms: 20, job_id: 'job-c', request_id: 'req-c' });
  let bt = m.snapshot().smoothness.bridge_timing;
  assert.equal(bt.e2e_ms.calls, 3);
  assert.equal(bt.e2e_ms.errors, 1);
  assert.equal(bt.e2e_ms.avg_ms, 20);
  assert.equal(bt.e2e_ms.max_ms, 30);
  assert.equal(bt.correlated_jobs, 3);
  assert.equal(bt.last_job_id, 'job-c');
  assert.equal(bt.last_request_id, 'req-c');

  for (let i = 0; i < 120; i++) {
    m.recordBridgeTiming({ e2e_ms: 1, job_id: `cap-${i}` });
  }
  bt = m.snapshot().smoothness.bridge_timing;
  assert.equal(bt.correlated_jobs, 100);
  assert.equal(bt.last_job_id, 'cap-119');
});

test('MetricsTracker records V4 reflex backoff suppressions, leash return lifecycle, and compact progress reports', () => {
  const m = new MetricsTracker();
  m.recordReflex({ action: 'mc.move.to', tier: 10, ok: false, threw: true, errorCode: 'NO_PATH', durationMs: 12 });
  m.recordBackoffSuppression({ reason: 'vital_exit_backoff' });
  m.recordBackoffSuppression({ reason: 'vital_exit_backoff', count: 2 });
  m.recordBackoffSuppression({ reason: 'idle_pickup_backoff', count: 2 });
  m.recordReturnEvent({ event: 'triggered' });
  m.recordReflexOutcome({ kind: 'vital_escape' });
  m.recordReflexOutcome({ kind: 'post_threat_return', completed: true });
  m.recordReturnEvent({ event: 'triggered' });
  m.recordReturnEvent({ event: 'cancelled', reason: 'stop' });
  m.recordProgressReport({ confirmedUnits: 14, firstBlockerCode: 'NO_PATH', unconfirmedCount: 2 });

  const s = m.snapshot().smoothness;
  assert.equal(s.reflex.threw, 1);
  assert.equal(s.reflex.backoff_suppressions, 5);
  assert.deepEqual(s.reflex.backoff_reasons, { vital_exit_backoff: 3,idle_pickup_backoff: 2 });
  assert.match(renderMetricsReport(m.snapshot()),/backoff_suppressed=5 \(vital_exit=3, idle_pickup=2\)/);
  assert.deepEqual(s.reflex.outcomes_recorded, { vital_escape: 1, retreat: 0, post_threat_return: 1 });
  assert.deepEqual(s.reflex.leash_returns, {
    triggered: 2,
    completed: 1,
    cancelled: 1,
    cancel_reasons: { stop: 1 },
  });
  assert.deepEqual(s.progress_reports, {
    jobs_with_progress: 1,
    confirmed_units_total: 14,
    unconfirmed_coord_reports: 2,
    first_blockers: { NO_PATH: 1 },
  });
});

test('MetricsTracker tracks V5 sub-actions, dispatch×effects, bounded rings, and sanitizes privacy strings', () => {
  let now = 1_700_000_000_000;
  const m = new MetricsTracker({ clock: () => now });

  // Read-only calls must NOT enter dispatch_effects or v5_confirmation_rate.
  m.recordCapability({ id: 'mc.observe', sub: 'state', kind: 'read', durationMs: 4 });
  m.recordCapability({ id: 'mc.find', sub: 'blocks', kind: 'read', durationMs: 9 });
  assert.equal(m.snapshot().diagnosis.v5_confirmation_rate, null);

  // Explicit dispatch variants + inferred write dispatch + V5 issue signals.
  m.recordCapability({ id: 'mc.use', sub: 'block:place', kind: 'write', durationMs: 40, dispatch: 'sent', effects: 'confirmed' });
  m.recordCapability({ id: 'mc.use', sub: 'held:hold', kind: 'write', durationMs: 35, dispatch: 'notSent', outcome: { blocked: true }, reason: 'Alex said drop everything at 10 64 -5!' });
  m.recordCapability({
    id: 'mc.window',
    sub: 'quickMove',
    kind: 'write',
    durationMs: 55,
    dispatch: 'sent',
    effects: 'unknown',
    outcome: { blocked: true, unconfirmed: true },
    reason: 'cursor_unknown',
    cursorUnknown: true,
    fenced: true,
    missingEvidence: ['slot_diff', 'free text from server chat'],
    jobId: 'job-win-1',
  });
  m.recordCapability({ id: 'mc.move', sub: 'wilderness:to', kind: 'write', durationMs: 120, errorCode: 'UNCONFIRMED_EFFECT', dispatch: 'inDoubt', effects: 'unknown' });
  m.recordCapability({ id: 'mc.dig', kind: 'write', durationMs: 15, errorCode: 'OUT_OF_REACH' }); // inferred pre-send not_sent

  // Verify bounded ring buffers (jobs <= 20, issues <= 30) and bounded sub-buckets (<= 64).
  for (let i = 0; i < 25; i++) {
    now += 1000;
    m.recordJob({ jobId: `j-${i}`, state: 'ok', effects: 'confirmed', topCap: 'mc.use', elapsedMs: 50 + i, apiCalls: 2 });
  }
  for (let i = 0; i < 35; i++) {
    now += 100;
    m.recordReflex({ action: 'mc.move', tier: 10, ok: false, threw: true, errorCode: 'NO_PATH', durationMs: 12 });
  }
  for (let i = 0; i < 80; i++) {
    m.recordCapability({ id: 'mc.observe', sub: `custom_${i}`, kind: 'read', durationMs: 1 });
  }

  const snap = m.snapshot();
  assert.deepEqual(snap.v5_breakdown.dispatch_effects, {
    not_sent: 2,
    sent_confirmed: 1,
    sent_partial: 0,
    sent_unknown: 1,
    in_doubt: 1,
  });
  assert.deepEqual(snap.v5_breakdown.signals, {
    fenced_count: 1,
    fenced_events_total: 1,
    active_fenced_cells: 0,
    cursor_unknown_count: 1,
    goal_not_met_count: 0,
    known_rejected_count: 0,
    true_unknown_count: 2,
  });
  assert.equal(snap.diagnosis.v5_confirmation_rate, 33.3); // 1 confirmed out of 3 sent/inDoubt writes
  assert.equal(snap.recent_jobs.length, 20);
  assert.equal(snap.recent_jobs[0].job_id, 'j-5');
  assert.equal(snap.recent_issues.length, 30);
  assert.ok(Object.keys(snap.v5_breakdown.sub_actions).length <= 64);
  assert.equal(snap.v5_breakdown.block_reasons.cursor_unknown, 1);
  assert.equal(snap.v5_breakdown.block_reasons.other_error, 1);
  assert.equal(snap.v5_breakdown.missing_evidence.slot_diff, 1);

  const serialized = JSON.stringify(snap);
  assert.doesNotMatch(serialized, /Alex said drop everything|free text from server chat|10 64 -5/);
});

test('computeDiagnosis, renderMetricsReport, and compareMetricsSnapshots support alerts and legacy baselines', () => {
  const legacyBaseline = {
    uptime_ms: 10000,
    collected_at: '2026-11-25T00:00:00.000Z',
    connection: { state: 'ready', epoch: 1 },
    tokens_and_payload: {
      mcp_calls_total: 10,
      est_request_tokens: 400,
      est_response_tokens: 1600,
      est_total_tokens: 2000,
      runtime_state: { renders: 15, raw_chars: 1000, projected_chars: 900, full_chars: 900, emitted_chars: 720, saved_chars: 180, saved_pct: 20, full_render_reasons: { initial: 1 } },
      job_finished_dedup_saved_chars: 0,
      script_truncations: { stdout_chars: 0, stderr_chars: 20, returned_chars: 0 },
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

  const legacyDiag = computeDiagnosis(legacyBaseline);
  assert.equal(legacyDiag.health, 'warn');
  const codes = new Set(legacyDiag.alerts.map((a) => a.code));
  assert.equal(codes.has('low_sync_hit_rate'), false);
  for (const expected of ['low_delta_savings', 'move_stall_high', 'tick_jitter_high', 'recovery_lookups', 'payload_truncated', 'high_cap_issue_rate']) {
    assert.ok(codes.has(expected), `expected alert ${expected}`);
  }

  const m = new MetricsTracker();
  m.recordCapability({ id: 'mc.use', sub: 'block:place', kind: 'write', durationMs: 30, dispatch: 'sent', effects: 'confirmed' });
  m.recordJob({ jobId: 'job-new-1', state: 'ok', effects: 'confirmed', topCap: 'mc.use', elapsedMs: 120, apiCalls: 1 });
  const currentSnap = m.snapshot();

  const cmp = compareMetricsSnapshots(legacyBaseline, currentSnap);
  assert.equal(cmp.kpis.jobs_total.delta, -3);
  assert.equal(cmp.kpis.sync_hit_rate_pct.delta, 50);
  assert.equal(cmp.kpis.v5_confirmation_rate_pct.before, null);
  assert.equal(cmp.kpis.v5_confirmation_rate_pct.after, 100);

  const md = renderMetricsReport(currentSnap, { baseline: legacyBaseline });
  assert.match(md, /# GeminiOVO Diagnostics Report \[OK\]/);
  assert.match(md, /## Baseline Comparison/);
  assert.match(md, /mc\.use/);
  assert.match(md, /block:place/);
  assert.doesNotMatch(md, /fake unused placeholder/);
});

test('StdioMcpBridge exposes gemini-ovo://metrics/report Markdown resource without polluting daemon/bridge layering', async (t) => {
  const body = new FakeBodyAdapter({
    inventory: { oak_planks: 4, cobblestone: 16 },
    players: [{ name: 'Alex', pos: { x: 2, y: 64, z: 0 } }],
  });
  const core = new DaemonCore({ body });
  const secret = 'r'.repeat(64);
  const server = await new PrivateHttpServer({ core, secret, port: 0 }).listen();

  const input = new PassThrough();
  const output = new PassThrough();
  const decoder = createInterface({ input: output });
  const pending = new Map();
  let rpcId = 0;
  decoder.on('line', (line) => {
    const frame = JSON.parse(line);
    pending.get(frame.id)?.(frame);
    pending.delete(frame.id);
  });
  const request = (method, params) =>
    new Promise((resolve) => {
      const id = ++rpcId;
      pending.set(id, resolve);
      input.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });

  const client = new DaemonClient({ port: server.port, secret, desktopCompact: true });
  const bridge = new StdioMcpBridge({ client, desktopCompact: true }).start(lineTransport(input, output));
  t.after(async () => {
    await bridge.close();
    decoder.close();
    input.destroy();
    output.destroy();
    await server.close();
    await core.close();
  });

  await request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } });
  input.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  const connected = await request('tools/call', { name: 'connect', arguments: { profile: 'local' } });
  assert.equal(connected.error ?? connected.result?.isError,undefined,JSON.stringify(connected));

  const ran = await request('tools/call', {
    name: 'run_script',
    arguments: {
      request_id: 'rep-1',
      code: 'await mc.observe({ what: "state" }); await mc.equip({ item: "oak_planks", destination: "hand" }); await mc.use({ via: "block", held: "oak_planks", aim: { pos: { x: 1, y: 63, z: 0 }, normal: { x: 0, y: 1, z: 0 } }, want: { block: "oak_planks" } }); return await mc.drop({ item: "cobblestone", count: 1, toPlayer: "SecretPlayerName" });',
    },
  });
  assert.equal(ran.error ?? ran.result?.isError,undefined,JSON.stringify(ran));

  const listRes = await request('resources/list', {});
  assert.equal(listRes.result.resources[0].uri, 'gemini-ovo://metrics');
  assert.equal(listRes.result.resources[1].uri, 'gemini-ovo://metrics/report');
  assert.equal(listRes.result.resources[1].mimeType, 'text/markdown');

  const mdFrame = await request('resources/read', { uri: 'gemini-ovo://metrics/report' });
  assert.equal(mdFrame.error,undefined,JSON.stringify(mdFrame));
  const content = mdFrame.result.contents[0];
  assert.equal(content.mimeType, 'text/markdown');
  assert.match(content.text, /^# GeminiOVO Diagnostics Report /);
  assert.match(content.text, /mc\.use/);
  assert.match(content.text, /block:place/);
  assert.match(content.text, /mc\.drop/);
  assert.match(content.text, /toPlayer/);
  assert.match(content.text, /Foreground execution: .*inline=1 steps/);
  assert.match(content.text, /cold_fork_to_ready_ms/);
  assert.doesNotMatch(content.text, /SecretPlayerName/);

  const jsonSnap = core.metricsSnapshot();
  assert.equal(jsonSnap.recent_jobs.length, 1);
  assert.ok(jsonSnap.v5_breakdown.sub_actions['mc.drop:toPlayer'].calls >= 1);
  assert.doesNotMatch(JSON.stringify(jsonSnap), /SecretPlayerName/);
});

test('scripts/metrics-report.mjs CLI supports --file, --save, --compare, --json, and rejects unsafe save labels', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gemini-ovo-metrics-cli-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const m1 = new MetricsTracker();
  m1.recordCapability({ id: 'mc.use', sub: 'held:tap', kind: 'write', durationMs: 25, dispatch: 'sent', effects: 'confirmed' });
  m1.recordJob({ jobId: 'base-1', state: 'ok', effects: 'confirmed', topCap: 'mc.use', elapsedMs: 80, apiCalls: 1 });
  const basePath = join(dir, 'base.json');
  await writeFile(basePath, JSON.stringify(m1.snapshot(), null, 2));

  const m2 = new MetricsTracker();
  m2.recordCapability({ id: 'mc.use', sub: 'held:tap', kind: 'write', durationMs: 40, dispatch: 'sent', effects: 'confirmed' });
  m2.recordCapability({ id: 'mc.move', sub: 'wilderness:to', kind: 'write', durationMs: 90, dispatch: 'notSent', outcome: { blocked: true }, reason: 'no_path' });
  m2.recordJob({ jobId: 'curr-1', state: 'ok', effects: 'confirmed', topCap: 'mc.use', elapsedMs: 110, apiCalls: 2 });
  const currPath = join(dir, 'current.json');
  await writeFile(currPath, JSON.stringify(m2.snapshot(), null, 2));

  const saveRes = await runMetricsCli(['--file', currPath, '--save', 'run_01', '--history-dir', join(dir, 'hist')]);
  assert.equal(saveRes.code, 0);
  assert.match(saveRes.stderr, /Saved baseline snapshot:/);
  assert.match(saveRes.stdout, /# GeminiOVO Diagnostics Report/);

  const cmpJson = await runMetricsCli(['--file', currPath, '--compare', basePath, '--json']);
  const parsed = JSON.parse(cmpJson.stdout);
  assert.equal(parsed.comparison.kpis.jobs_total.after, 1);
  assert.equal(parsed.comparison.kpis.total_blocked.delta, 1);

  assert.throws(() => validateSaveLabel('../escape'), /Save label must match/);
  await assert.rejects(() => runMetricsCli(['--file', join(dir, 'missing.json')]), /Metrics file not found/);
});

test('MetricsTracker avoids blocked+partial double-counting, tracks stderr gen vs emitted, and computes active vs handover time breakdown', () => {
  const m = new MetricsTracker();
  m.recordCapability({
    id: 'mc.move',
    sub: 'wilderness:to',
    kind: 'write',
    durationMs: 200,
    dispatch: 'sent',
    effects: 'partial',
    outcome: { blocked: true, partial: true },
  });
  m.recordPhaseTiming('handover_gap_ms', 50);
  m.recordJob({
    jobId: 'job-issue-1',
    state: 'ok',
    effects: 'partial',
    topCap: 'mc.move',
    elapsedMs: 300,
    apiCalls: 1,
    stderrGeneratedChars: 1200,
    returnedCharsSent: 20,
  });
  m.recordStderrEmitted(180);

  const snap = m.snapshot();
  assert.deepEqual(snap.smoothness.capability_outcomes['mc.move'], { blocked: 1, partial: 1, unconfirmed: 0 });
  assert.equal(snap.smoothness.capability_issue_calls['mc.move'], 1);
  assert.equal(snap.tokens_and_payload.stderr_generated_chars, 1200);
  assert.equal(snap.tokens_and_payload.stderr_emitted_chars, 180);
  assert.equal(snap.smoothness.time_breakdown.active_wall_ms, 200);
  assert.equal(snap.smoothness.time_breakdown.cap_work_sum_ms, 200);
  assert.equal(snap.smoothness.time_breakdown.handover_idle_gap_ms, 50);
  assert.equal(snap.smoothness.time_breakdown.script_wall_ms, 300);
  assert.equal(snap.smoothness.time_breakdown.active_wall_pct, 66.7);
  assert.equal(snap.smoothness.time_breakdown.active_vs_handover_pct, 80);

  const diag = computeDiagnosis(snap);
  const moveEntry = diag.top_failing_caps.find((c) => c.id === 'mc.move');
  assert.equal(moveEntry.issue_calls, 1);
  assert.equal(moveEntry.issue_rate_pct, 100);
  assert.equal(diag.alerts.some((a) => a.code === 'low_sync_hit_rate'), false);

  const report = renderMetricsReport(snap);
  assert.match(report, /stderr_gen=1200c, stderr_emitted=180c/);
  assert.match(report, /Time Breakdown: active_cap=200ms, handover_gap=50ms/);
});

test('SF8: overlapping concurrent Promise.all capability intervals merge into active_wall_ms without overflowing 100% of script_wall_ms', async (t) => {
  const m = new MetricsTracker();
  m.recordCapability({ id: 'mc.observe', sub: 'state', kind: 'read', durationMs: 100, startedAt: 1000, endedAt: 1100 });
  m.recordCapability({ id: 'mc.observe', sub: 'scan', kind: 'read', durationMs: 100, startedAt: 1020, endedAt: 1120 });
  m.recordPhaseTiming('handover_gap_ms', 30);
  m.recordJob({ jobId: 'job-parallel-1', state: 'ok', effects: 'confirmed', topCap: 'mc.observe', elapsedMs: 150, apiCalls: 2 });

  const snap = m.snapshot();
  const tb = snap.smoothness.time_breakdown;
  assert.equal(tb.active_wall_ms, 120);
  assert.equal(tb.cap_work_sum_ms, 200);
  assert.equal(tb.script_wall_ms, 150);
  assert.equal(tb.active_wall_pct, 80);
  assert.equal(tb.active_vs_handover_pct, 80);

  const report = renderMetricsReport(snap);
  assert.match(report, /Time Breakdown: active_cap=120ms, handover_gap=30ms, active_share=80%, wall_share=80%, script_wall=150ms, cap_work_sum=200ms/);

  // End-to-end DaemonCore + ScriptRunner concurrent Promise.all reads must also stay <= 100% of wall time.
  const body = new FakeBodyAdapter();
  body.execute = async () => {
    await new Promise((r) => setTimeout(r, 40));
    return { status: 'ok', effects: 'confirmed' };
  };
  const core = new DaemonCore({ body });
  t.after(() => core.close());
  await core.call('connect', { profile: 'local' });
  const r = await core.call('run_script', {
    request_id: 'sf8-parallel-e2e',
    code: 'await Promise.all([mc.observe({ what: "state" }), mc.observe({ what: "scan" }), mc.observe({ what: "state" })]); return true;',
  });
  assert.equal(r.state, 'ok');
  const e2eTb = core.metricsSnapshot().smoothness.time_breakdown;
  assert.ok(e2eTb.cap_work_sum_ms >= 90);
  assert.ok(e2eTb.active_wall_ms < e2eTb.cap_work_sum_ms);
  assert.ok(e2eTb.active_wall_pct <= 100);
});

test('R2-SF8: 65+ disjoint short intervals followed by a spanning interval do not double-count active_wall_ms', () => {
  const m = new MetricsTracker();
  for (let i = 0; i < 65; i++) {
    m.recordCapability({ id: 'mc.observe', sub: 'state', kind: 'read', durationMs: 1, startedAt: i * 2, endedAt: i * 2 + 1 });
  }
  m.recordCapability({ id: 'mc.wait', sub: 'wait', kind: 'read', durationMs: 130, startedAt: 0, endedAt: 130 });
  const tb = m.snapshot().smoothness.time_breakdown;
  assert.equal(tb.active_wall_ms, 130);
  assert.equal(tb.active_wall_exact, true);
  assert.equal(tb.cap_work_sum_ms, 195);

  // Even beyond the 4096-interval exact cap, retired spans never cause active_wall_ms to exceed the spanning wall clock.
  const mLarge = new MetricsTracker();
  for (let i = 0; i < 4105; i++) {
    mLarge.recordCapability({ id: 'mc.observe', sub: 'state', kind: 'read', durationMs: 1, startedAt: i * 2, endedAt: i * 2 + 1 });
  }
  mLarge.recordCapability({ id: 'mc.wait', sub: 'wait', kind: 'read', durationMs: 8210, startedAt: 0, endedAt: 8210 });
  const tbLarge = mLarge.snapshot().smoothness.time_breakdown;
  assert.ok(tbLarge.active_wall_ms <= 8210);
  assert.equal(tbLarge.active_wall_exact, false);
  assert.equal(tbLarge.cap_work_sum_ms, 4105 + 8210);
});

test('M3-C separated script_source, payload bytes, mc.dig:require_drops vs loot_and_combat, missions, and report rendering', async (t) => {
  const { renderMetricsReport } = await import('../../dist/daemon/metrics-report.js');
  const body = new FakeBodyAdapter();
  let digCalls = 0;
  body.execute = async (cap, args) => {
    if (cap === 'mc.dig') {
      digCalls += 1;
      return {
        status: 'ok',
        effects: 'confirmed',
        obtained: 2,
        uncollected: [{ id: 501 }],
        ...(args?.requireDrops ? { dropsConfirmed: true } : {}),
      };
    }
    if (cap === 'mc.drop') {
      return { status: 'ok', effects: 'confirmed', item: 'cobblestone', count: 12, entityId: 707 };
    }
    if (cap === 'mc.attack') {
      return { status: 'ok', effects: 'confirmed', weaponSwapped: true };
    }
    return { status: 'ok', effects: 'confirmed' };
  };

  const runnerCalls = [];
  const customRunner = {
    start(sourceOrOpts, dispatch, opts) {
      const done = this.run(sourceOrOpts, dispatch, opts);
      return { pid: 1, done, stop: () => done };
    },
    async run(sourceOrOpts, dispatch) {
      runnerCalls.push({ sourceOrOpts });
      if (typeof sourceOrOpts === 'string') {
        await dispatch('mc.dig', { pos: { x: 1, y: 64, z: 1 }, requireDrops: true, collect: true });
        await dispatch('mc.drop', { item: 'cobblestone', count: 12 });
        await dispatch('mc.attack', { entityId: 9 });
        return {
          state: 'ok',
          elapsed_ms: 25,
          api_calls: 3,
          effects: 'confirmed',
          stdout: '',
          stderr: '{"warn":"minor_detail"}',
          returned: { ok: true, count: digCalls },
          truncated: { stdout_chars: 0, stdout_lines: 0, stderr_chars: 0, stderr_records: 0, returned_chars: 0 },
        };
      }
      return {
        state: 'ok',
        elapsed_ms: 18,
        api_calls: 2,
        effects: 'confirmed',
        stdout: '',
        stderr: '',
        returned: { status: 'ok', candidates: [], count: 0, collected: 4 },
        truncated: { stdout_chars: 0, stdout_lines: 0, stderr_chars: 0, stderr_records: 0, returned_chars: 0 },
      };
    },
  };

  const core = new DaemonCore({ body, runner: customRunner });
  t.after(() => core.close());
  await core.call('connect', { profile: 'local' });

  // 1. Inline code job vs playbook job separation + E2E loot/discard/weapon-swap telemetry.
  const inlineCode = 'return await mc.dig({ pos: { x: 1, y: 64, z: 1 }, requireDrops: true, collect: true });';
  const rCode = await core.call('run_script', { code: inlineCode, request_id: 'm3c-metrics-code' });
  assert.equal(rCode.state, 'ok');

  const rPlaybook = await core.call('run_script', {
    playbook: 'survey',
    params: { radius: 8 },
    request_id: 'm3c-metrics-playbook',
  });
  assert.equal(rPlaybook.state, 'ok');

  const snap = core.metricsSnapshot();
  assert.equal(snap.tokens_and_payload.script_source.inline_jobs, 1);
  assert.equal(snap.tokens_and_payload.script_source.inline_code_chars, inlineCode.length);
  assert.equal(snap.tokens_and_payload.script_source.playbook_jobs, 1);
  assert.ok(snap.tokens_and_payload.script_source.playbook_call_chars > 0);
  assert.ok(snap.tokens_and_payload.stderr_emitted_bytes > 0);
  assert.ok(snap.tokens_and_payload.returned_emitted_chars > 0);
  assert.ok(snap.tokens_and_payload.returned_emitted_bytes >= snap.tokens_and_payload.returned_emitted_chars);
  assert.ok(snap.v5_breakdown.sub_actions['mc.dig:require_drops:collect']);
  assert.equal(snap.v5_breakdown.sub_actions['mc.dig:drops'], undefined);
  assert.equal(snap.smoothness.loot_and_combat.dig_obtained_items, 2);
  assert.equal(snap.smoothness.loot_and_combat.dig_uncollected_drops, 1);
  assert.equal(snap.smoothness.loot_and_combat.discarded_items, 12);
  assert.equal(snap.smoothness.loot_and_combat.discarded_stacks, 1);
  assert.equal(snap.smoothness.loot_and_combat.combat_weapon_swaps, 1);
  assert.equal(snap.smoothness.missions.total, 1);
  assert.equal(snap.smoothness.missions.completed, 1);

  const coreReportText = renderMetricsReport(snap);
  assert.match(coreReportText, /source=\d+c \(inline=\d+c\/1j, playbook=\d+c\/1j\)/);
  assert.match(coreReportText, /Loot, Inventory & Combat:/);
  assert.match(coreReportText, /missions=1 \(ok=1/);

  // 2. Verify mc.dig:require_drops vs legacy mc.dig:drops label clarification in MetricsReport.
  const m = new MetricsTracker();
  m.recordJob({
    status: 'ok',
    elapsedMs: 40,
    apiCalls: 3,
    effects: 'confirmed',
    sourceMode: 'code',
    script_source_chars: 120,
    returnedCharsSent: 64,
    returnedBytesSent: 68,
  });
  m.recordCapability({ id: 'mc.dig', sub: 'require_drops', kind: 'write', durationMs: 30, status: 'ok', effects: 'confirmed' });
  const mSnap = m.snapshot();
  assert.equal(mSnap.tokens_and_payload.script_source.inline_code_chars, 120);
  assert.ok(mSnap.v5_breakdown.sub_actions['mc.dig:require_drops']);
  assert.equal(mSnap.v5_breakdown.sub_actions['mc.dig:drops'], undefined);
});

test('W3-4 MetricsTracker deduplicates bridge_timing by source+seq, separates flush_ms vs e2e_ms, and tracks companion_chat + report lines', () => {
  const m = new MetricsTracker();
  const srcA = 'a'.repeat(32);
  const srcB = 'b'.repeat(32);

  // 2-arg recordBridgeTiming(source, samples) + monotonic seq dedup on retried HTTP piggybacks.
  m.recordBridgeTiming(srcA, [
    { seq: 1, tool: 'get_events', flush_ms: 0.4, e2e_ms: 45001, job_id: 'job-1' },
    { seq: 2, tool: 'run_script', flush_ms: 0.8, e2e_ms: 120, job_id: 'job-2', is_error: true },
  ]);
  // Retry delivers seq 1 & 2 again plus new seq 3 -> seq 1 & 2 MUST be skipped!
  m.recordBridgeTiming(srcA, [
    { seq: 1, tool: 'get_events', flush_ms: 0.4, e2e_ms: 45001 },
    { seq: 2, tool: 'run_script', flush_ms: 0.8, e2e_ms: 120, is_error: true },
    { seq: 3, tool: 'status', flush_ms: 0.3, e2e_ms: 5 },
  ]);
  // Different bridge source can start its own seq from 1 cleanly (1-arg object form with source).
  m.recordBridgeTiming({
    source: srcB,
    samples: [{ seq: 1, tool: 'say', flush_ms: 0.5, e2e_ms: 14 }],
  });

  // Companion chat metrics across active kinds + reply latency.
  m.recordCompanionChat({ kind: 'owner_query' });
  m.recordCompanionChat({ kind: 'owner_query' });
  m.recordCompanionChat({ kind: 'tier1_factual', latencyMs: 12 });
  m.recordCompanionChat({ kind: 'ambient' });
  m.recordCompanionChat({ kind: 'playbook_narration' });
  m.recordCompanionChat({ kind: 'reply_sent', latencyMs: 48 });

  const snap = m.snapshot();
  const bt = snap.smoothness.bridge_timing;
  assert.equal(bt.flush_ms.calls, 4); // 3 from srcA + 1 from srcB (seq 1 & 2 retry skipped!)
  assert.equal(bt.flush_ms.errors, 1); // error on seq 2 counted only once!
  assert.equal(bt.e2e_ms.calls, 4);
  assert.ok(bt.flush_ms.max_ms < 2, `expected true flush_ms < 2ms, got ${bt.flush_ms.max_ms}`);
  assert.equal(bt.e2e_ms.max_ms, 45001);

  const cc = snap.smoothness.companion_chat;
  assert.equal(cc.owner_queries, 2);
  assert.equal(cc.tier1_factual, 1);
  assert.equal(cc.ambient_lines, 1);
  assert.equal(cc.playbook_narrations, 1);
  assert.equal(cc.reply_latency_ms.calls, 2);
  assert.equal(cc.reply_latency_ms.avg_ms, 30);
  assert.equal(cc.reply_latency_ms.p95_ms, 48);

  const md = renderMetricsReport(snap);
  assert.match(md, /- Bridge flush: calls=4, errors=1, avg=.* \| e2e: calls=4,/);
  assert.match(
    md,
    /- Companion chat: queries=2, tier1=1, ambient=1, narrations=1, reply_latency\(calls=2, avg=30ms, p95=48ms\)/
  );

  // Bounded cap at 256 tracked bridge timing sources.
  for (let i = 0; i < 270; i++) {
    m.recordBridgeTiming(`src-${i}`, [{ seq: 1, flush_ms: 0.1, e2e_ms: 1 }]);
  }
  assert.equal(m.lastBridgeTimingSeqBySource.size, 256);
});

test('W2-C MetricsTracker & report separate deterministic rejections, unmet goals, true unknowns, search_budget subtypes, and fluency diagnostics', () => {
  const m = new MetricsTracker();

  // 1 confirmed write + 3 deterministic server rejections (via outcome.knownRejected and/or confirmed:false + effects:confirmed).
  m.recordCapability({ id: 'mc.use', sub: 'block:place', kind: 'write', durationMs: 25, dispatch: 'sent', effects: 'confirmed', confirmed: true, goalMet: true });
  m.recordCapability({
    id: 'mc.use',
    sub: 'block:place',
    kind: 'write',
    durationMs: 20,
    dispatch: 'sent',
    effects: 'confirmed',
    confirmed: false,
    goalMet: false,
    outcome: { blocked: true, knownRejected: true },
    reason: 'rejected_by_server',
  });
  m.recordCapability({
    id: 'mc.use',
    sub: 'block:place',
    kind: 'write',
    durationMs: 18,
    dispatch: 'sent',
    effects: 'confirmed',
    confirmed: false,
    goalMet: false,
    outcome: { blocked: true },
    reason: 'rejected_by_server',
  });
  m.recordCapability({
    id: 'mc.window',
    sub: 'click',
    kind: 'write',
    durationMs: 22,
    dispatch: 'sent',
    effects: 'confirmed',
    confirmed: false,
    goalMet: false,
    outcome: { blocked: true, unconfirmed: true, knownRejected: true },
    reason: 'rejected_by_server',
  });

  // 1 true unknown + 1 unmet goal without server rejection.
  m.recordCapability({
    id: 'mc.dig',
    kind: 'write',
    durationMs: 40,
    dispatch: 'sent',
    effects: 'unknown',
    outcome: { unconfirmed: true },
    goalMet: false,
    reason: 'missing_server_receipt',
  });
  m.recordCapability({
    id: 'mc.move',
    sub: 'safe:to',
    kind: 'write',
    durationMs: 30,
    dispatch: 'notSent',
    effects: 'confirmed',
    outcome: { blocked: true },
    reason: 'search_budget',
    diagnosis: { code: 'search_budget', subCause: 'cpu_limit', shortStalls: 2, headingReversals: 1 },
  });
  m.recordNavigationDiagnostics({ shortStalls: 3, headingReversals: 2, searchBudgetCause: 'wall_clock' });
  m.recordJob({ jobId: 'w2c-nav-1', state: 'ok', effects: 'confirmed', topCap: 'mc.move', elapsedMs: 100, apiCalls: 2, phases: { short_stalls: 1, heading_reversals: 1 } });

  const snap = m.snapshot();
  assert.equal(snap.v5_breakdown.dispatch_effects.sent_unknown, 1);
  assert.equal(snap.v5_breakdown.signals.known_rejected_count, 3);
  assert.equal(snap.v5_breakdown.signals.true_unknown_count, 1);
  assert.equal(snap.v5_breakdown.signals.goal_not_met_count, 4);
  assert.deepEqual(snap.diagnosis.write_outcomes, { known_rejected: 3, goal_not_met: 4, true_unknown: 1 });
  // Legacy denominator: sent_confirmed (4) / (sent_confirmed 4 + sent_partial 0 + sent_unknown 1 + in_doubt 0) = 80%
  assert.equal(snap.diagnosis.v5_confirmation_rate, 80);
  assert.equal(snap.smoothness.body_timeline.short_stalls, 6);
  assert.equal(snap.smoothness.body_timeline.heading_reversals, 4);
  assert.deepEqual(snap.v5_breakdown.search_budget_causes, { cpu_limit: 1, wall_clock: 1 });

  const md = renderMetricsReport(snap);
  assert.match(md, /Write Outcomes: known_rejected=3, goal_not_met=4, true_unknown=1/);
  assert.match(md, /search_budget.*cpu_limit=1, wall_clock=1/);
  assert.match(md, /Fluency diagnostics: short_stalls=6, heading_reversals=4/);

  // Pre-send notSent with confirmed:false MUST stay not_sent and NOT count as known_rejected_count.
  m.recordCapability({
    id: 'mc.use',
    sub: 'held:tap',
    kind: 'write',
    durationMs: 5,
    dispatch: 'notSent',
    effects: 'confirmed',
    confirmed: false,
    outcome: { blocked: true },
    reason: 'held_item_mismatch',
  });
  const snap2 = m.snapshot();
  assert.equal(snap2.v5_breakdown.dispatch_effects.not_sent, 2);
  assert.equal(snap2.v5_breakdown.signals.known_rejected_count, 3);
});

test('F3-3 MetricsTracker classifies window-executor clean rollback (sent + confirmed + blocked, with or without confirmed:false) as knownRejected', async (t) => {
  const m = new MetricsTracker();

  // 1. Direct recordCapability matching window-executor cleanRollback (no explicit confirmed:false, outcome.blocked:true).
  m.recordCapability({
    id: 'mc.window',
    sub: 'click',
    kind: 'write',
    durationMs: 18,
    dispatch: 'sent',
    effects: 'confirmed',
    outcome: { blocked: true, partial: false, unconfirmed: false, knownRejected: false },
    reason: 'window_move_failed',
  });

  // 2. Direct recordCapability with confirmed:false + outcome.blocked:true.
  m.recordCapability({
    id: 'mc.window',
    sub: 'quickMove',
    kind: 'write',
    durationMs: 22,
    dispatch: 'sent',
    effects: 'confirmed',
    confirmed: false,
    outcome: { blocked: true },
    reason: 'window_move_failed',
  });

  const snap = m.snapshot();
  assert.equal(snap.v5_breakdown.signals.known_rejected_count, 2);
  assert.equal(snap.v5_breakdown.signals.true_unknown_count, 0);
  assert.equal(snap.v5_breakdown.dispatch_effects.sent_confirmed, 2);
  assert.equal(snap.diagnosis.v5_confirmation_rate, 100);
  assert.equal(snap.smoothness.capability_outcomes['mc.window'].blocked, 2);
  assert.equal(snap.smoothness.capability_outcomes['mc.window'].unconfirmed, 0);

  // 3. End-to-end through DaemonCore + FakeBodyAdapter returning window-executor cleanRollback payload.
  const body = new FakeBodyAdapter();
  body.execute = async (id) => {
    if (id === 'mc.window') {
      return {
        status: 'blocked',
        dispatch: 'sent',
        effects: 'confirmed',
        reason: 'window_move_failed',
        cursor: null,
        changedSlots: [],
      };
    }
    return { status: 'ok', effects: 'confirmed' };
  };
  const core = new DaemonCore({ body });
  t.after(() => core.close());
  await core.call('connect', { profile: 'local' });
  const res = await core.call('run_script', {
    request_id: 'f3-3-window-rollback',
    code: 'await mc.window({ action: "click", slot: 0 }); return true;',
  });
  assert.equal(res.state, 'ok');
  const coreSnap = core.metricsSnapshot();
  assert.equal(coreSnap.v5_breakdown.signals.known_rejected_count, 1);
  assert.equal(coreSnap.v5_breakdown.signals.true_unknown_count, 0);
  assert.equal(coreSnap.v5_breakdown.dispatch_effects.sent_confirmed, 1);
  assert.equal(coreSnap.diagnosis.v5_confirmation_rate, 100);
});

test('Wave2-M: MetricsTracker sums canonical search_budget subCauses, separates changed invalidations, and surfaces reflex preempted breakdown', () => {
  const m = new MetricsTracker();

  // 1. All 5 search_budget subCauses sum cleanly in search_budget_causes.
  for (const subCause of ['plan_wall', 'plan_work', 'label_limit', 'trip_deadline', 'round_limit', 'plan_wall']) {
    m.recordCapability({
      id: 'mc.move',
      sub: 'safe:to',
      kind: 'write',
      durationMs: 25,
      dispatch: 'notSent',
      effects: 'confirmed',
      outcome: { blocked: true },
      reason: 'search_budget',
      diagnosis: { code: 'search_budget', subCause },
    });
  }

  // 2. Invalidation events (changed) MUST NOT pollute search_budget_causes; tracked separately in invalidation_causes.
  m.recordCapability({
    id: 'mc.move',
    sub: 'safe:to',
    kind: 'write',
    durationMs: 12,
    dispatch: 'notSent',
    effects: 'confirmed',
    outcome: { blocked: true },
    reason: 'changed',
    diagnosis: { code: 'changed', transientReason: 'changed' },
  });
  m.recordNavigationDiagnostics({
    reason: 'search_budget',
    diagnosis: { code: 'search_budget', transientReason: 'changed' },
  });
  m.recordNavigationDiagnostics({
    searchBudgetCause: 'changed',
  });

  // 3. Reflex metrics keep legacy failed + INTERRUPTED denominator intact while surfacing preempted breakdown.
  m.recordReflex({ action: 'mc.move', tier: 20, ok: false, threw: true, errorCode: 'INTERRUPTED', durationMs: 15, preempted: true });
  m.recordReflex({ action: 'mc.move', tier: 60, ok: false, threw: true, errorCode: 'INTERRUPTED', durationMs: 10, preempted: true });
  m.recordReflex({ action: 'mc.look', tier: 60, silent: true, ok: true, threw: false, outcome: 'preempted', durationMs: 4 });
  m.recordReflex({ action: 'mc.move', tier: 10, ok: false, threw: true, errorCode: 'NO_PATH', durationMs: 30 });

  const snap = m.snapshot();
  assert.deepEqual(snap.v5_breakdown.search_budget_causes, {
    plan_wall: 2,
    plan_work: 1,
    label_limit: 1,
    trip_deadline: 1,
    round_limit: 1,
  });
  const totalSearchSubCauses = Object.values(snap.v5_breakdown.search_budget_causes).reduce((a, b) => a + b, 0);
  assert.equal(totalSearchSubCauses, 6);
  assert.equal(snap.v5_breakdown.search_budget_causes.changed, undefined);
  assert.deepEqual(snap.v5_breakdown.invalidation_causes, { changed: 3 });

  assert.equal(snap.smoothness.reflex.total, 4);
  assert.equal(snap.smoothness.reflex.failed, 3);
  assert.equal(snap.smoothness.reflex.failures.INTERRUPTED, 2);
  assert.equal(snap.smoothness.reflex.failures.NO_PATH, 1);
  assert.equal(snap.smoothness.reflex.preempted, 3);
  assert.equal(snap.smoothness.reflex.preempted_failures, 2);
  assert.equal(snap.smoothness.reflex.physical_failures, 1);

  const md = renderMetricsReport(snap);
  assert.match(md, /search_budget.*plan_wall=2.*round_limit=1/);
  assert.doesNotMatch(md, /search_budget.*changed=/);
  assert.match(md, /Navigation invalidations: changed=3/);
  assert.match(md, /Reflex: total=4, ok=1, failed=3, .*preempted=3 \(in_failed=2, physical_failed=1\)/);
});
