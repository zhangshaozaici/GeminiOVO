import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { FakeBodyAdapter } from '../../dist-test/fake-body-adapter.js';
import { AUTONOMY_TIERS } from '../../dist/body/autonomy-stack.js';
import { ScriptRunner } from '../../dist/runner/index.js';
import { DaemonCore, PrivateHttpServer } from '../../dist/daemon/index.js';
import { DaemonClient, StdioMcpBridge, lineTransport } from '../../dist/bridge/index.js';
import { CommandPolicy, OwnerRegistry } from '../../dist/policy/index.js';
import { SCRIPT_CAPABILITIES } from '../../dist/contracts/index.js';
import { ciScale, withFailureTimeline } from './fixtures/protocol-763-server.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const BRIDGE_ENTRY = resolve(ROOT, 'dist/bridge/cli.js');

async function stack(t, opts = {}, syncWaitMs = 25000, coreOpts = {}) {
  const body = new FakeBodyAdapter(opts), secret = randomBytes(32);
  const core = new DaemonCore({
    body,
    runner: new ScriptRunner({ wallMs: ciScale(5000), overrideDir: null }),
    owners: new OwnerRegistry({ owners: ['Alex'] }),
    syncWaitMs,
    ...coreOpts,
  });
  const server = await new PrivateHttpServer({ core, secret, port: 0 }).listen();
  const clients = new Set();
  t.after(async () => {
    await Promise.all([...clients].map((c) => c.close()));
    await server.close();
    await core.close();
  });
  async function attach(clientOpts = {}) {
    const input = new PassThrough(), output = new PassThrough(), decoder = createInterface({ input: output });
    const pending = new Map();
    let id = 0;
    decoder.on('line', (line) => {
      const frame = JSON.parse(line);
      assert.equal(frame.jsonrpc, '2.0');
      pending.get(frame.id)(frame);
      pending.delete(frame.id);
    });
    const client = new DaemonClient({ port: server.port, secret, ...clientOpts });
    const bridge = new StdioMcpBridge({ client, desktopCompact: client.desktopCompact }).start(lineTransport(input, output));
    const request = (method, params) => new Promise((resolveReq) => {
      pending.set(++id, resolveReq);
      input.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
    const link = {
      async call(name, args = {}) {
        const frame = await request('tools/call', { name, arguments: args });
        assert.ok(frame.result, JSON.stringify(frame));
        const data = JSON.parse(frame.result.content[0].text);
        assert.ok(!frame.result.isError, JSON.stringify(data));
        return data;
      },
      async close() {
        if (!clients.delete(link)) return;
        await bridge.close();
        decoder.close();
        input.destroy();
        output.destroy();
      },
    };
    clients.add(link);
    await request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
    input.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    assert.equal((await request('tools/list')).result.tools.length, 8);
    return link;
  }
  return { body, core, attach };
}

async function allocateEphemeralPort() {
  const srv = createServer();
  await new Promise((resolveListen, rejectListen) => {
    srv.once('error', rejectListen);
    srv.listen(0, '127.0.0.1', () => resolveListen());
  });
  const port = srv.address().port;
  await new Promise((resolveClose) => srv.close(() => resolveClose()));
  return port;
}

async function openChildBridgeSession(env) {
  const child = spawn(process.execPath, [BRIDGE_ENTRY], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env,
    windowsHide: true,
  });
  const stderrLines = [];
  const rlErr = createInterface({ input: child.stderr, crlfDelay: Infinity });
  rlErr.on('line', (line) => stderrLines.push(line));
  const rlOut = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const pending = new Map();
  let nextId = 0;

  rlOut.on('line', (line) => {
    let frame;
    try { frame = JSON.parse(line); } catch { return; }
    const waiter = pending.get(frame.id);
    if (waiter) {
      pending.delete(frame.id);
      waiter.resolve(frame);
    }
  });
  const exited = new Promise((resolveExit) => {
    child.once('exit', (code, signal) => resolveExit({ code, signal }));
  });
  const request = (method, params) => {
    const id = ++nextId;
    return new Promise((resolveReq, rejectReq) => {
      pending.set(id, { resolve: resolveReq, reject: rejectReq });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  };
  const callTool = async (name, args = {}) => {
    const frame = await request('tools/call', { name, arguments: args });
    assert.ok(!frame.error, `MCP error for ${name}: ${JSON.stringify(frame.error)}`);
    const text = frame.result?.content?.[0]?.text ?? '{}';
    const data = JSON.parse(text);
    assert.ok(!frame.result?.isError, `Tool ${name} failed: ${text}`);
    return data;
  };
  await request('initialize', {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'integration-child-bridge', version: '1.0.0' },
  });
  child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');

  const close = async () => {
    for (const waiter of pending.values()) waiter.reject(new Error('Bridge session closed.'));
    pending.clear();
    child.stdin.end();
    rlOut.close();
    rlErr.close();
    await Promise.race([exited, delay(1500)]);
    if (child.exitCode === null && child.signalCode === null) child.kill();
  };
  return { request, callTool, close, stderrLines };
}

test('OS process autostart: Bridge #1 spawns isolated Daemon, Bridge #2 reattaches to same daemon_instance_id without respawning', { timeout: ciScale(25_000) }, async (t) => {
  assert.ok(existsSync(BRIDGE_ENTRY), 'dist/bridge/cli.js must be built');
  const tempDir = await mkdtemp(join(tmpdir(), 'gemini-ovo-proc-'));
  const port = await allocateEphemeralPort();
  const env = {
    ...process.env,
    GEMINI_OVO_SECRET_PATH: join(tempDir, 'daemon.key'),
    GEMINI_OVO_PROFILES_PATH: join(tempDir, 'profiles.json'),
    GEMINI_OVO_LOG_PATH: join(tempDir, 'daemon.log'),
    GEMINI_OVO_METRICS_PATH: join(tempDir, 'metrics.json'),
    GEMINI_OVO_TRACE_PATH: join(tempDir, 'trace.ndjson'),
    GEMINI_OVO_MEMORY_DIR: join(tempDir, 'memory'),
    GEMINI_OVO_DAEMON_HOST: '127.0.0.1',
    GEMINI_OVO_DAEMON_PORT: String(port),
    GEMINI_OVO_PREWARM: '0',
  };

  let session1 = null;
  let session2 = null;
  t.after(async () => {
    await session1?.close().catch(() => {});
    await session2?.close().catch(() => {});
    try {
      const logText = await readFile(env.GEMINI_OVO_LOG_PATH, 'utf8');
      const match = /\bpid=(\d+)/.exec(logText);
      const pid = match ? Number(match[1]) : null;
      if (pid && Number.isSafeInteger(pid) && pid > 0) {
        try { process.kill(pid, 'SIGTERM'); } catch {}
        await delay(250);
      }
    } catch {}
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  });

  session1 = await openChildBridgeSession(env);
  const list = await session1.request('tools/list', {});
  assert.equal(list.result.tools.length, 8, 'Expected 8 MCP tools over real stdio child process');

  const status1 = await session1.callTool('status', {});
  assert.equal(status1.state, 'offline');
  assert.ok(typeof status1.daemon_instance_id === 'string' && status1.daemon_instance_id.length > 0);
  await session1.close();
  session1 = null;

  session2 = await openChildBridgeSession(env);
  const status2 = await session2.callTool('status', {});
  assert.equal(
    status2.daemon_instance_id,
    status1.daemon_instance_id,
    'Bridge #2 must reattach to the exact same Daemon process without respawning'
  );
  await session2.close();
  session2 = null;

  // Verify isolated trace.ndjson was populated by the real Daemon process (wait past 200ms micro-batch timer)
  await delay(300);
  const traceText = await readFile(env.GEMINI_OVO_TRACE_PATH, 'utf8');
  assert.match(traceText, /"cat":"mcp"/);
  assert.match(traceText, /"event":"status"/);
});

test('stdio reservation advances locally past feedback and exposes profile and navigation evidence', async (t) => {
  const home = { x: 3.5, y: 64, z: 2.5, dimension: 'overworld' };
  const s = await stack(t, {}, 25000, {
    reflexAdmissionWaitMs: 15,
    ambientChat: false,
    profileMeta: new Map([['local', { home, defensiveEditAllowance: 2 }]]),
  });
  await withFailureTimeline(t, s, async () => {
    const { body, core, attach } = s;
    const entered = Promise.withResolvers(), settle = Promise.withResolvers();
    t.after(() => settle.resolve({ effects: 'confirmed' }));
    const execute = body.execute.bind(body);
    let moves = 0;
    body.execute = (id, args, ctx) => {
      if (ctx.isReflex) { entered.resolve(); return settle.promise; }
      if (id === 'mc.move') {
        assert.deepEqual(ctx.home, home);
        assert.equal(ctx.defensiveEditAllowance, 2);
        return {
          status: 'blocked', reached: false, effects: 'confirmed', dispatch: 'notSent',
          reason: ++moves === 1 ? 'search_budget' : 'move_timeout', timing: { searchMs: 11, execMs: 19 },
        };
      }
      return execute(id, args, ctx);
    };
    const link = await attach();
    const ready = await link.call('connect', { profile: 'local' });
    assert.deepEqual(ready.home, home);
    assert.equal(ready.defensiveEditAllowance, 2);
    const reflex = core.runReflex({
      epoch: core.epoch, stopGeneration: core.stopLatch.stopGeneration,
      tier: AUTONOMY_TIERS.BODY_MAINTENANCE, id: 'mc.use', args: { via: 'held' }, nonPreemptible: true,
    });
    await entered.promise;
    const args = {
      request_id: 'body-next',
      code: `
        await mc.move({to:{x:2,y:64,z:0}});
        await mc.move({to:{x:3,y:64,z:0}});
        const {home, defensiveEditAllowance} = await mc.observe({what:'state'});
        return {home, defensiveEditAllowance};
      `,
    };
    const after = core.events.seq;
    const waiting = await link.call('run_script', args);
    assert.equal(waiting.state, 'running');
    assert.equal(waiting.phase, 'waiting_for_body');
    assert.match(waiting.runtime_state, /<runtime_state/);
    assert.equal((await link.call('run_script', args)).job_id, waiting.job_id);
    assert.equal(moves, 0);
    body.playerChat('Alex', '怎么老是卡这个预算');
    const feedback = await link.call('get_events', { after, wait_s: 0, wait_mode: 'attention' });
    assert.equal(feedback.events[0]?.text, '怎么老是卡这个预算');
    assert.equal((await link.call('status', { job_id: waiting.job_id })).phase, 'waiting_for_body');
    settle.resolve({ effects: 'confirmed' });
    await reflex;
    const page = await link.call('get_events', { after: feedback.next_cursor, wait_s: 2, wait_mode: 'attention' });
    const [receipt] = page.events.filter((e) => e.type === 'job_finished');
    assert.equal(receipt.job_id, waiting.job_id);
    assert.equal(receipt.state, 'ok');
    assert.deepEqual(receipt.returned, { home, defensiveEditAllowance: 2 });
    assert.equal(moves, 2);
    const { metrics } = await link.call('status', { metrics: true });
    assert.equal(metrics.smoothness.phases.admission_wait_ms.calls, 1);
    assert.equal(metrics.smoothness.phases.search_ms.avg_ms, 11);
    assert.equal(metrics.smoothness.phases.exec_ms.avg_ms, 19);
    assert.deepEqual(metrics.v5_breakdown.navigation_issues, { move_timeout: 1, search_budget: 1 });
  });
});

test('stdio → private HTTP → child → survival body: chat, recipes, mining, confirmations and live reattach', async (t) => {
  const s = await stack(t, {}, 25000, { ownerAck: false });
  await withFailureTimeline(t, s, async () => {
    const { body, attach } = s;
    for (let i = 0; i < 10; i++) body.setBlock({ x: i % 5 - 2, y: 64, z: -2 - Math.floor(i / 5) }, 'oak_log');
    body.setBlock({ x: -3, y: 64, z: 1 }, 'coal_ore');
    const first = await attach();
    const initial = await first.call('connect', { profile: 'local' });
    assert.equal(initial.state, 'ready');
    const before = await first.call('get_events', { after: 0, wait_s: 0 });
    const waiting = first.call('get_events', { after: before.next_cursor, wait_s: 2 });
    body.playerChat('Alex', '在吗？');
    const chat = await waiting;
    assert.equal(chat.events[0].type, 'query');
    assert.equal(chat.events[0].text, '在吗？');
    await first.call('say', { text: '我在，准备盖小屋。', request_id: 'hello' });
    assert.deepEqual(body.chatLines, ['我在，准备盖小屋。']);
    const buildCells = [{ x: 4, y: 64, z: 3 }, { x: 5, y: 64, z: 3 }, { x: 4, y: 64, z: 4 }, { x: 5, y: 64, z: 4 }];
    const r = await first.call('run_script', {
      request_id: 'survival',
      code: `
        const [s,view,logs]=await Promise.all([
          mc.observe({what:'state'}),
          mc.observe({what:'scan',radius:8}),
          mc.find({kind:'blocks',name:'oak_log',radius:10,limit:10}),
        ]);
        let woodCount=0;
        for (const entry of logs) {
          await mc.move({near:entry.pos,range:3,route:'safe'});
          const d=await mc.dig({pos:entry.pos,collect:true});
          woodCount+=d.obtained??0;
        }
        await mc.window({action:'craft',item:'oak_planks',count:10,useTable:false});
        const table=await mc.window({action:'craft',item:'crafting_table',count:1,useTable:false});
        await mc.equip({item:'crafting_table'});
        await mc.use({via:'block',held:'crafting_table',aim:{pos:{x:1,y:63,z:0},normal:{x:0,y:1,z:0}},want:{block:'crafting_table'}});
        await mc.window({action:'craft',item:'stick',count:1,useTable:false});
        const pick=await mc.window({action:'craft',item:'wooden_pickaxe',count:1,useTable:true});
        const ores=await mc.find({kind:'blocks',name:'coal_ore',radius:10,limit:1});
        await mc.move({near:ores[0].pos,range:3,route:'safe'});
        const coal=await mc.dig({pos:ores[0].pos,collect:true});
        await mc.equip({item:'oak_planks'});
        const targets=${JSON.stringify(buildCells)};
        for (const pos of targets) {
          await mc.move({near:pos,range:3,route:'safe'});
          await mc.use({via:'block',held:'oak_planks',aim:{pos:{x:pos.x,y:pos.y-1,z:pos.z},normal:{x:0,y:1,z:0}},want:{block:'oak_planks'}});
        }
        const walk=await mc.move({to:{x:4,y:64,z:3},range:1,route:'safe'});
        return {rows:view.grid.length,woodCount,table,pick,coal,walk};
      `,
    });
    assert.equal(r.state, 'ok', JSON.stringify(r));
    assert.equal(r.effects, 'confirmed');
    assert.equal(r.returned.rows, 17);
    assert.equal(r.returned.woodCount, 10);
    assert.equal(r.returned.table.crafted, 1);
    assert.equal(r.returned.pick.crafted, 1);
    assert.equal(r.returned.coal.obtained, 1);
    assert.equal(r.returned.walk.reached, true);
    assert.equal(body.count('coal'), 1);
    assert.equal(body.count('wooden_pickaxe'), 1);
    assert.equal(body.count('oak_log'), 0);
    assert.equal(body.count('oak_planks'), 27);
    assert.ok(buildCells.every((p) => body.blockAt(p) === 'oak_planks'));
    assert.ok(body.walks.length > 0);
    assert.deepEqual(body.slashCommands, []);
    await first.close();
    body.playerChat('Alex', '接着来');
    const second = await attach(), status = await second.call('status');
    assert.equal(status.daemon_instance_id, initial.daemon_instance_id);
    assert.equal(status.connectionEpoch, initial.connectionEpoch);
    assert.equal(status.state, 'ready');
    assert.equal(body.logins, 1);
    const resumed = await second.call('get_events', { after: chat.next_cursor, wait_s: 0 });
    assert.equal(resumed.gap, false);
    assert.deepEqual(resumed.events.map((e) => e.type), ['job_finished', 'query']);
    assert.equal(resumed.events[0].final_event_seq, r.final_event_seq);
    assert.equal(resumed.events[1].text, '接着来');
    assert.match(resumed.runtime_state, /<inventory>/);
    const ack = await second.call('get_events', {
      after: chat.next_cursor, wait_s: 0, ack_job_id: r.job_id, ack_final_seq: r.final_event_seq,
      state_rev: Number(resumed.runtime_state.match(/ rev="(\d+)"/)[1]),
    });
    assert.deepEqual(ack.events.map((e) => e.acked ?? e.text), [true, '接着来']);
    assert.equal(ack.events[0].daemon_instance_id, initial.daemon_instance_id);
    assert.match(ack.runtime_state, /base_rev=/);
    assert.doesNotMatch(ack.runtime_state, /<inventory>/);

    body.setBlock({ x: 4, y: 64, z: 2 }, 'oak_log');
    const noCollect = await second.call('run_script', {
      request_id: 'no-collect-dig',
      code: `
        const before=(await mc.observe({what:'state'})).inventory.oak_log??0;
        await mc.move({near:{x:4,y:64,z:2},range:3,route:'safe'});
        const digRes=await mc.dig({pos:{x:4,y:64,z:2}});
        const after=(await mc.observe({what:'state'})).inventory.oak_log??0;
        return {digRes,before,after};
      `,
    });
    assert.equal(noCollect.state, 'ok', JSON.stringify(noCollect));
    assert.equal(noCollect.returned.digRes.obtained, 0);
    assert.equal(noCollect.returned.before, 0);
    assert.equal(noCollect.returned.after, 0);
    assert.equal(body.count('oak_log'), 0);
  });
});

test('stop during held bridge packet 2: earlier writes confirmed, active write unknown, no third send even after late callback', async (t) => {
  const s = await stack(t, { inventory: { oak_planks: 30 }, navigationMode: 'engine', position: { x: 0.5, y: 64, z: 0.5 } }, 5);
  await withFailureTimeline(t, s, async () => {
    const { body, attach, core } = s;
    const driver = await attach();
    await driver.call('connect', { profile: 'local' });
    const before = await driver.call('get_events', { wait_s: 0 });
    const held = Promise.withResolvers();
    body.on('placementSent', (packet) => {
      if (body.placements.length === 2) { body.placementMode = 'hold'; held.resolve(packet); }
    });
    const r = await driver.call('run_script', {
      request_id: 'interrupted',
      code: `
        await mc.equip({item:'oak_planks'});
        await mc.use({via:'block',held:'oak_planks',aim:{pos:{x:0,y:63,z:2},normal:{x:0,y:1,z:0}},want:{block:'oak_planks'}});
        await mc.use({via:'block',held:'oak_planks',aim:{pos:{x:1,y:63,z:2},normal:{x:0,y:1,z:0}},want:{block:'oak_planks'}});
        return await mc.use({via:'block',held:'oak_planks',aim:{pos:{x:2,y:63,z:2},normal:{x:0,y:1,z:0}},want:{block:'oak_planks'}});
      `,
    });
    assert.equal(r.state, 'running');
    const pending = core.jobs.get(r.job_id).done;
    const packet = await Promise.race([held.promise, pending.then((result) => { throw new Error(JSON.stringify(result)); })]);
    const events = driver.call('get_events', { after: before.next_cursor, wait_s: 3 });
    assert.equal((await driver.call('stop', { job_id: r.job_id })).state, 'stopping');
    const terminal = (await events).events.find((e) => e.type === 'job_finished');
    assert.equal(terminal.state, 'stopped');
    assert.equal(terminal.effects, 'unknown');
    assert.equal(body.blockAt({ x: 0, y: 64, z: 2 }), 'oak_planks');
    assert.equal(body.blockAt({ x: 1, y: 64, z: 2 }), 'oak_planks');
    assert.equal(body.blockAt({ x: 2, y: 64, z: 2 }), 'air');
    assert.equal(body.confirmations.length, 1);
    body.receivePlacement(packet, false);
    await new Promise((resolveTick) => setImmediate(resolveTick));
    assert.equal(body.blockAt({ x: 1, y: 64, z: 2 }), 'air');
    assert.equal(body.placements.length, 2);
    assert.equal(body.confirmations.length, 1);
    assert.equal((await driver.call('status', { job_id: r.job_id })).effects, 'unknown');
    assert.deepEqual(body.slashCommands, []);
  });
});

test('lean status, transport-verified auto-dedup with sandwiched queries, reattach isolation, and confirmed-rev deadband', async (t) => {
  const s = await stack(t, { inventory: { oak_planks: 8 } });
  await withFailureTimeline(t, s, async () => {
    const { body, core, attach } = s;
    const first = await attach();
    const lean = await first.call('status');
    assert.equal('capabilities' in lean, false);
    const fullStatus = await first.call('status', { capabilities: true });
    assert.equal(fullStatus.capabilities.length, SCRIPT_CAPABILITIES.length);
    await first.call('connect', { profile: 'local' });

    const after = core.events.seq;
    body.playerChat('Alex', 'before sync');
    const syncRes = await first.call('run_script', { request_id: 'm3-e2e', processed_after: core.events.seq, code: "return 'done-'.repeat(30)" });
    assert.ok(syncRes.final_event_seq >= 1);
    await new Promise((resolveTick) => setImmediate(resolveTick));
    const rev1 = Number(syncRes.runtime_state.match(/ rev="(\d+)"/)[1]);
    body.playerChat('Alex', 'after sync');

    body.pos.x += 0.2;
    const dedupPage = await first.call('get_events', { after, wait_s: 0, state_rev: rev1 });
    assert.deepEqual(dedupPage.events.map((e) => e.text ?? e.acked), ['before sync', true, 'after sync']);
    assert.equal(dedupPage.events[1].returned, undefined);
    assert.match(dedupPage.runtime_state, new RegExp(`^<runtime_state[^>]*rev="${rev1}" base_rev="${rev1}"\\/>$`));

    const noRevPage = await first.call('get_events', { after: dedupPage.next_cursor, wait_s: 0 });
    assert.match(noRevPage.runtime_state, /<inventory>/);

    await first.close();
    const second = await attach();
    const reattachPage = await second.call('get_events', { after, wait_s: 0 });
    assert.equal(reattachPage.events[1].returned, syncRes.returned);
    assert.equal(reattachPage.events[1].acked, undefined);
  });
});

test('desktopCompact end-to-end: auto StateAck rev-chain + 24-delta refresh, structured return, async dedup, and stdio metrics', async (t) => {
  const s = await stack(t, { inventory: { oak_planks: 10 } }, 25000, { ownerAck: false });
  await withFailureTimeline(t, s, async () => {
    const { body, core, attach } = s;
    const first = await attach({ desktopCompact: true });
    await first.call('connect', { profile: 'local' });

    const bigRes = await first.call('run_script', {
      request_id: 'dc-fold',
      code: `
        await mc.equip({ item: 'oak_planks' });
        await mc.use({ via: 'block', held: 'oak_planks', aim: { pos: { x: 1, y: 63, z: 0 }, normal: { x: 0, y: 1, z: 0 } }, want: { block: 'oak_planks' } });
        return { payload: 'x'.repeat(2500), ok: true };
      `,
    });
    assert.equal(bigRes.state, 'ok');
    assert.equal(bigRes.effects, 'confirmed');
    assert.deepEqual(bigRes.returned, { payload: 'x'.repeat(2500), ok: true });
    assert.equal('stderr' in bigRes, false);
    assert.equal('stdout' in bigRes, false);
    assert.equal('truncated' in bigRes, false);
    assert.equal('returned_preview' in bigRes, false);
    assert.doesNotMatch(bigRes.runtime_state, /base_rev=/);
    const anchor1 = Number(bigRes.runtime_state.match(/\brev="(\d+)"/)[1]);

    assert.equal(core.metricsSnapshot().smoothness.receipt_outcomes.recovery_lookups, 0);
    await new Promise((r) => setImmediate(r));

    let cursor = core.events.seq;
    let lastRev = anchor1;
    for (let i = 1; i <= 24; i++) {
      body.pos.x += 1;
      const page = await first.call('get_events', { after: cursor, wait_s: 0 });
      cursor = page.next_cursor;
      const m = page.runtime_state.match(/base_rev="(\d+)"/);
      assert.ok(m, `delta ${i} should include base_rev`);
      assert.equal(Number(m[1]), lastRev, `delta ${i} should chain off last rev ${lastRev}`);
      lastRev = Number(page.runtime_state.match(/\brev="(\d+)"/)[1]);
      await new Promise((r) => setImmediate(r));
    }
    body.pos.x += 1;
    const refreshed = await first.call('get_events', { after: cursor, wait_s: 0 });
    assert.doesNotMatch(refreshed.runtime_state, /base_rev=/);
    const anchor2 = Number(refreshed.runtime_state.match(/\brev="(\d+)"/)[1]);
    assert.ok(anchor2 > anchor1);
    await new Promise((r) => setImmediate(r));

    const forcedFull = await first.call('run_script', { request_id: 'dc-force-full', code: 'return 7;', full_state: true });
    assert.doesNotMatch(forcedFull.runtime_state, /base_rev=/);
    await new Promise((r) => setImmediate(r));

    const asyncBody = new FakeBodyAdapter({ inventory: { oak_planks: 4 } });
    const origExec = asyncBody.execute.bind(asyncBody);
    const pauseGate = Promise.withResolvers();
    asyncBody.execute = async (id, args, ctx) => {
      if (id === 'mc.observe' && args?.what === 'scan') await pauseGate.promise;
      return origExec(id, args, ctx);
    };
    const asyncCore = new DaemonCore({
      body: asyncBody,
      runner: new ScriptRunner({ wallMs: ciScale(5000), overrideDir: null }),
      owners: new OwnerRegistry({ owners: ['Alex'] }),
      syncWaitMs: 5,
      ownerAck: false,
    });
    const asyncSecret = randomBytes(32);
    const asyncServer = await new PrivateHttpServer({ core: asyncCore, secret: asyncSecret, port: 0 }).listen();
    t.after(async () => { pauseGate.resolve(); await asyncServer.close(); await asyncCore.close(); });

    const openCompactLink = async () => {
      const input = new PassThrough(), output = new PassThrough(), decoder = createInterface({ input: output });
      const pending = new Map();
      let id = 0;
      decoder.on('line', (line) => { const f = JSON.parse(line); pending.get(f.id)(f); pending.delete(f.id); });
      const client = new DaemonClient({ port: asyncServer.port, secret: asyncSecret, desktopCompact: true });
      const bridge = new StdioMcpBridge({ client, desktopCompact: true }).start(lineTransport(input, output));
      const req = (method, params) => new Promise((resolveReq) => {
        pending.set(++id, resolveReq);
        input.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });
      await req('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'a', version: '1' } });
      input.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
      return {
        call: async (name, args = {}) => JSON.parse((await req('tools/call', { name, arguments: args })).result.content[0].text),
        close: async () => { await bridge.close(); decoder.close(); input.destroy(); output.destroy(); },
      };
    };

    const link1 = await openCompactLink();
    t.after(() => link1.close());
    await link1.call('connect', { profile: 'local' });
    const asyncAfter = asyncCore.events.seq;
    const started = await link1.call('run_script', {
      request_id: 'dc-async',
      code: "await mc.observe({ what: 'scan' }); return { big: 'z'.repeat(2500) };",
    });
    assert.equal(started.state, 'running');
    await new Promise((r) => setImmediate(r));
    pauseGate.resolve();

    const firstEv = await link1.call('get_events', { after: asyncAfter, wait_s: 2 });
    assert.equal(firstEv.events[0].type, 'job_finished');
    assert.equal(firstEv.events[0].acked, undefined);
    assert.deepEqual(firstEv.events[0].returned, { big: 'z'.repeat(2500) });
    assert.equal('returned_preview' in firstEv.events[0], false);
    assert.match(firstEv.runtime_state, /base_rev=/);
    await new Promise((r) => setImmediate(r));

    const dupEv = await link1.call('get_events', { after: asyncAfter, wait_s: 0 });
    assert.equal(dupEv.events[0].acked, true);
    assert.equal(dupEv.events[0].returned, undefined);

    const metricsStatus = await first.call('status', { metrics: true });
    assert.ok(metricsStatus.metrics.tokens_and_payload.stdio_emitted_chars > 0);
    assert.ok(metricsStatus.metrics.tokens_and_payload.stdio_emitted_bytes > 0);
  });
});

test('protected mc.use rejection, mc.window slot move, mc.drop toPlayer, auto-drop stepAway, and chat rate floor', async (t) => {
  const s = await stack(t, { inventory: { oak_planks: 6 } });
  await withFailureTimeline(t, s, async () => {
    const { body, attach } = s;
    body.entities.push({ id: 101, name: 'Alex', username: 'Alex', type: 'player', pos: { x: 2.5, y: 64, z: 0.5 }, eyeHeight: 1.62 });
    body.blockPolicy.addProtectedRegion({
      id: 'spawn-keep', worldProfile: 'local', dimension: 'overworld',
      min: { x: 5, y: 64, z: 5 }, max: { x: 5, y: 64, z: 5 },
    });
    const driver = await attach();
    await driver.call('connect', { profile: 'local' });

    const res = await driver.call('run_script', {
      request_id: 'v5-use-window-drop',
      code: `
        await mc.equip({ item: 'oak_planks' });
        const denied = await mc.use({
          via: 'block', held: 'oak_planks',
          aim: { pos: { x: 5, y: 63, z: 5 }, normal: { x: 0, y: 1, z: 0 } },
          want: { block: 'oak_planks' },
        });
        const moved = await mc.window({ action: 'move', from: 9, to: 10, count: 4 });
        const dropped = await mc.drop({ item: 'oak_planks', count: 2, toPlayer: 'Alex' });
        return { denied, moved, dropped };
      `,
    });
    assert.equal(res.state, 'ok', JSON.stringify(res));
    assert.equal(res.returned.denied.status, 'blocked');
    assert.equal(res.returned.denied.dispatch, 'notSent');
    assert.equal(res.returned.denied.confirmed, false);
    assert.equal(res.returned.denied.reason, 'protected_region');
    assert.equal(res.returned.moved.action, 'move');
    assert.equal(res.returned.moved.count, 4);
    assert.equal(res.returned.dropped.status, 'ok');
    assert.equal(res.returned.dropped.count, 2);
    assert.equal(body.count('oak_planks'), 4);
    assert.equal(body.blockAt({ x: 5, y: 64, z: 5 }), 'air');

    const autoDrop = await driver.call('run_script', {
      request_id: 'v5-auto-drop-step-away',
      code: 'return await mc.drop({ auto: true, stepAway: true });',
    });
    assert.equal(autoDrop.state, 'ok', JSON.stringify(autoDrop));
    assert.equal(autoDrop.effects, 'confirmed');
    assert.equal(autoDrop.returned.status, 'ok');
    assert.equal(autoDrop.returned.item, 'oak_planks');
    assert.equal(autoDrop.returned.count, 4);
    assert.equal(autoDrop.returned.steppedAway, true);
    assert.ok(autoDrop.returned.stepAwayPos && Number.isFinite(autoDrop.returned.stepAwayPos.x));
    assert.ok(body.excludedDropIds.has(autoDrop.returned.entityId));
    assert.equal(body.droppedItems(10).some((d) => d.id === autoDrop.returned.entityId), false);
    assert.equal(body.count('oak_planks'), 0);

    let now = 100_000;
    const ackStack = await stack(t, {}, 25_000, { commandPolicy: new CommandPolicy({ clock: () => now }) });
    ackStack.core.ownerChat.clock = () => now;
    const ackLink = await ackStack.attach();
    await ackLink.call('connect', { profile: 'local' });
    const beforeAck = await ackLink.call('get_events', { after: 0, wait_s: 0 });
    const waitAck = ackLink.call('get_events', { after: beforeAck.next_cursor, wait_s: 2, wait_mode: 'attention' });
    ackStack.body.playerChat('Alex', '你在哪？');
    const ackPage = await waitAck;
    await new Promise((r) => setImmediate(r));
    assert.equal(ackPage.events[0].type, 'query');
    assert.equal(ackPage.events[0].local_answered, false);
    assert.equal(ackStack.body.chatLines.length, 0);
    await ackLink.call('say', { text: '我在主世界矿洞边上。', request_id: 'brain-reply-1', reply_to: ackPage.events[0].seq });
    await assert.rejects(ackLink.call('say', { text: '这就过来。', request_id: 'before-wire-floor' }), /LIMIT_EXCEEDED/);
    now += 600;
    await ackLink.call('say', { text: '这就过来。', request_id: 'after-wire-floor' });
    assert.deepEqual(ackStack.body.chatLines, ['我在主世界矿洞边上。', '这就过来。']);
  });
});

test('open_face query, held fire, ranged mc.attack, and readiness propagation across bridge -> daemon -> runner -> body', async (t) => {
  const s = await stack(t, { inventory: { bow: 1, arrow: 10 }, position: { x: 0.5, y: 64, z: 0.5 } }, 25000, { reflexAdmissionWaitMs: 80 });
  await withFailureTimeline(t, s, async () => {
    const { body, core, attach } = s;
    for (const [dx, dy, dz] of [[1,0,0],[-1,0,0],[0,1,0],[0,-1,0],[0,0,1],[0,0,-1]]) {
      body.setBlock({ x: 3 + dx, y: 64 + dy, z: -4 + dz }, 'stone');
      body.setBlock({ x: 6 + dx, y: 64 + dy, z: -4 + dz }, 'stone');
    }
    body.setBlock({ x: 3, y: 64, z: -4 }, 'coal_ore');
    body.setBlock({ x: 3, y: 65, z: -4 }, 'oak_slab', { type: 'top' });
    body.setBlock({ x: 6, y: 64, z: -4 }, 'coal_ore');
    body.setBlock({ x: 6, y: 65, z: -4 }, 'lava');
    body.entities.push({ id: 501, name: 'skeleton', type: 'mob', pos: { x: 14.5, y: 64, z: 0.5 }, hp: 10 });

    const link = await attach();
    const conn = await link.call('connect', { profile: 'local' });
    assert.equal(conn.state, 'ready');

    const res = await link.call('run_script', {
      request_id: 'w4-ranged-open-face',
      code: `
        const ores = await mc.find({ kind: 'blocks', name: 'coal_ore', exposedOnly: 'open_face', radius: 12 });
        await mc.equip({ item: 'bow' });
        const shot = await mc.use({ via: 'held', gesture: 'fire', aim: { entityId: 501 } });
        const atk = await mc.attack({ entityId: 501, mode: 'ranged', radius: 24, maxHits: 2 });
        return { ores, shot, atk };
      `,
    });
    assert.equal(res.state, 'ok', JSON.stringify(res));
    assert.equal(res.returned.ores.length, 1);
    assert.deepEqual(res.returned.ores[0].pos, { x: 3, y: 64, z: -4 });
    assert.equal(res.returned.shot.fired, true);
    assert.equal(res.returned.atk.modeUsed, 'ranged');
    assert.ok((res.returned.atk.shotsFired ?? 0) >= 1);

    body.emit('readiness', { state: 'ready/recovering', epoch: core.epoch, reason: 'respawn_recovering' });
    assert.equal(core.readinessState(), 'ready/recovering');
    assert.equal((await link.call('status')).state, 'ready');
    assert.equal(core.stopLatch.halted, false);
    const explicitWhileRecovering = await link.call('run_script', {
      request_id: 'w4-explicit-while-recovering',
      code: 'return await mc.observe({ what: "state" });',
    });
    assert.equal(explicitWhileRecovering.state, 'ok');
    assert.equal(core.readinessState(), 'ready/available');
  });
});

test('live TacticalFrame reaches child, ambient cue follows manual say, and attention wakes for standalone receipt', { timeout: ciScale(10_000) }, async (t) => {
  let now = 100_000;
  const s = await stack(t, { position: { x: 0.5, y: 64, z: 0.5 } }, 5, {
    ownerAck: false, commandPolicy: new CommandPolicy({ clock: () => now }),
  });
  await withFailureTimeline(t, s, async () => {
    const { body, core, attach } = s;
    core.ownerChat.clock = () => now;
    const link = await attach({ desktopCompact: true });
    await link.call('connect', { profile: 'local' });
    const wall = { x: 2, y: 65, z: 0 };
    body.setBlock(wall, 'stone');
    body.entities.push({ id: 77, name: 'creeper', type: 'mob', fusing: true, pos: { x: 8.5, y: 64, z: 0.5 }, height: 1.7 });
    assert.equal(body.tacticalFrame().threats.visibleFusingCreeper, null);
    assert.deepEqual(await link.call('say', { text: 'Continuing the survey.', request_id: 'manual-survey' }), { sent: true });

    const entered = Promise.withResolvers(), reveal = Promise.withResolvers(), subscribed = Promise.withResolvers();
    const execute = body.execute.bind(body), waitForEvents = core.events.waitForEvents.bind(core.events);
    t.mock.method(body, 'execute', async (cap, args, ctx) => {
      if (cap === 'mc.observe' && args.what === 'state') { entered.resolve(); await reveal.promise; }
      return execute(cap, args, ctx);
    });
    t.mock.method(core.events, 'waitForEvents', (args) => {
      const wait = waitForEvents(args);
      if (args.attention && core.events.waiters.size) subscribed.resolve();
      return wait;
    });
    try {
      const after = core.events.seq;
      const job = await link.call('run_script', {
        request_id: 'live-frame',
        code: `
          const before = lib.tactical();
          await mc.observe({ what:'state' });
          const next = lib.tactical();
          return { before: before.threats.visibleFusingCreeper, fuse: next.threats.visibleFusingCreeper,
            revs: [before.rev,next.rev], epoch:next.epoch, dimension:next.dimension, frozen:Object.isFrozen(next.threats) };
        `,
      });
      assert.equal(job.state, 'running');
      const poll = link.call('get_events', { after, wait_s: 3, wait_mode: 'attention' });
      await Promise.all([entered.promise, subscribed.promise]);
      now += 600;
      body.setBlock(wall, 'air');
      reveal.resolve();

      const collected = [];
      let page = await poll;
      collected.push(...page.events);
      for (let i = 0; i < 3 && (!collected.some((e) => e.type === 'job_finished') || !collected.some((e) => e.type === 'world_moment')); i++) {
        page = await link.call('get_events', { after: page.next_cursor, wait_s: 1, wait_mode: 'attention' });
        collected.push(...page.events);
      }
      const terminal = collected.find((event) => event.type === 'job_finished');
      assert.ok(terminal, JSON.stringify(collected));
      assert.equal(terminal.job_id, job.job_id);
      assert.equal(terminal.state, 'ok');
      const { before, fuse, revs, epoch, dimension, frozen } = terminal.returned;
      assert.equal(before, null);
      assert.equal(fuse.id, 77);
      assert.equal(fuse.state, 'visible');
      assert.ok(revs[1] > revs[0]);
      assert.equal(epoch, core.epoch);
      assert.equal(dimension, 'overworld');
      assert.equal(frozen, true);
      // Fusing creeper emits structured world_moment cue without sending any local template chat.
      const moment = collected.find((event) => event.type === 'world_moment');
      assert.ok(moment && moment.kind === 'sighting' && moment.subject === 'creeper', JSON.stringify(collected));
      assert.deepEqual(body.chatLines, ['Continuing the survey.']);
    } finally { reveal.resolve(); }
  });
});

test('combat overlay pauses a pipeline objective without replaying confirmed work or yielding the plan', { timeout: ciScale(10_000) }, async (t) => {
  const s = await stack(t, { position: { x: 0.5, y: 64, z: 0.5 } }, 25_000, { ambientChat: false });
  await withFailureTimeline(t, s, async () => {
    const { body, core, attach } = s;
    const link = await attach();
    await link.call('connect', { profile: 'local' });
    const logs = [{ x: 1, y: 64, z: 0 }, { x: 2, y: 64, z: 0 }];
    for (const pos of logs) body.setBlock(pos, 'oak_log');
    body.entities.push({ id: 81, name: 'zombie', type: 'mob', pos: { x: 0.5, y: 64, z: 2.5 }, hp: 1 });
    const entered = Promise.withResolvers(), execute = body.execute.bind(body);
    const committed = [];
    let paused = false, defended = false;
    t.mock.method(body, 'execute', async (cap, args, ctx) => {
      if (cap === 'mc.dig' && committed.length === 1 && !paused) {
        paused = true;
        return new Promise((resolveDone) => {
          ctx.signal.addEventListener('abort', () => resolveDone({
            status: 'blocked', reason: 'aborted', dispatch: 'notSent', effects: 'confirmed',
          }), { once: true });
          entered.resolve();
        });
      }
      const receipt = await execute(cap, args, ctx);
      if (cap === 'mc.attack' && ctx.isReflex) defended = receipt.killed === true;
      if (cap === 'mc.dig' && receipt.broken) committed.push(args.pos);
      return receipt;
    });
    const after = core.events.seq;
    const running = link.call('run_script', {
      request_id: 'finish-after-combat',
      pipeline: {
        op: 'start', silent: true, steps: [
          { id: 'logs', playbook: 'gather', params: { quotas: { oak_log: 2 }, basis: 'stock', route: 'safe', radius: 8 } },
          { id: 'boards', playbook: 'produce', params: { item: 'oak_planks', count: 4 } },
        ],
      },
    });
    await Promise.race([entered.promise, running.then((result) => assert.fail(JSON.stringify(result)))]);
    await core.runReflex({
      id: 'mc.attack', args: { entityId: 81 }, tier: AUTONOMY_TIERS.COMBAT_DEFENSE, targetId: 81,
      epoch: core.epoch, stopGeneration: core.stopLatch.stopGeneration,
    });
    const result = await running;
    assert.equal(result.state, 'ok', JSON.stringify(result));
    assert.equal(result.plan_state, 'completed', JSON.stringify(result));
    assert.equal(defended, true);
    assert.deepEqual(committed, logs);
    assert.equal(body.count('oak_planks'), 4);
    const page = await link.call('get_events', { after, wait_s: 0, wait_mode: 'attention' });
    assert.ok(page.events.some((event) => event.type === 'plan_finished' && event.plan_id === result.plan_id));
    assert.ok(!page.events.some((event) => event.type === 'needs_attention'));
  });
});

test('wave 3A: 30-turn desktopCompact session keeps request_chars linear (< 600 chars/call) and est_tokens_per_job < 800', { timeout: ciScale(25_000) }, async (t) => {
  const s = await stack(t, { inventory: { oak_planks: 64 } }, 25_000, { ownerAck: false, ambientChat: false });
  await withFailureTimeline(t, s, async () => {
    const { body, core, attach } = s;
    const link = await attach({ desktopCompact: true });
    await link.call('connect', { profile: 'local' });
    let cursor = core.events.seq;
    let firstHalfReqChars = 0;

    for (let turn = 1; turn <= 30; turn++) {
      if (turn % 3 === 0) body.pos.x += 1;
      const res = await link.call('run_script', {
        request_id: `long-turn-${turn}`,
        code: `return { turn: ${turn} };`,
      });
      assert.equal(res.state, 'ok', JSON.stringify(res));
      assert.deepEqual(res.returned, { turn });
      const page = await link.call('get_events', { after: cursor, wait_s: 0 });
      cursor = page.next_cursor;
      if (turn === 15) firstHalfReqChars = core.metricsSnapshot().tokens_and_payload.request_chars;
    }

    const snap = core.metricsSnapshot();
    const { request_chars, mcp_calls_total } = snap.tokens_and_payload;
    const avgReqChars = request_chars / mcp_calls_total;
    const estTokensPerJob = snap.diagnosis.token_efficiency.est_tokens_per_job;
    const secondHalfReqChars = request_chars - firstHalfReqChars;

    assert.ok(mcp_calls_total >= 61, `expected >= 61 MCP calls, got ${mcp_calls_total}`);
    assert.ok(avgReqChars < 600, `request_chars/mcp_calls=${avgReqChars.toFixed(1)} must stay < 600 (zero O(N^2) _delivered bloat)`);
    assert.ok(estTokensPerJob < 800, `est_tokens_per_job=${estTokensPerJob} must stay < 800`);
    assert.ok(secondHalfReqChars <= firstHalfReqChars * 1.5, `second-half request_chars (${secondHalfReqChars}) must grow linearly with first-half (${firstHalfReqChars})`);
  });
});
