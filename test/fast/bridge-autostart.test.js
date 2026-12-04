import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { ContractError, ERROR_CODES as E, ensureSharedSecret, isValidSecretHex } from '../../dist/contracts/index.js';
import { PassThrough } from 'node:stream';
import { DaemonClient, StdioMcpBridge } from '../../dist/bridge/index.js';
import { createAutoStarter, isDesktopCompactEnv, runBridgeCli } from '../../dist/bridge/cli.js';
import { DaemonCore, PrivateHttpServer } from '../../dist/daemon/index.js';
import { FakeBodyAdapter } from '../../dist/body/testing/fake-body-adapter.js';
import {API_DOC_FILES,renderApiDocFiles} from '../../scripts/gen-api-docs.mjs';
import { installPlugin } from '../../scripts/install-plugin.mjs';

async function freeLoopbackPort() {
  const s = createServer();
  await new Promise((resolve) => s.listen(0, '127.0.0.1', resolve));
  const port = s.address().port;
  await new Promise((resolve) => s.close(resolve));
  return port;
}

test('ensureSharedSecret publishes once atomically across concurrent callers', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gemini-ovo-key-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const keyPath = join(dir, 'nested', 'daemon.key');

  const results = await Promise.all(Array.from({ length: 5 }, () => ensureSharedSecret(keyPath)));
  assert.ok(isValidSecretHex(results[0]));
  for (const r of results) assert.equal(r, results[0]);
  assert.equal((await readFile(keyPath, 'utf8')).trim(), results[0]);
});

test('DaemonClient rejects foreign HTTP endpoints with AUTH_FAILED and never triggers autostart', async (t) => {
  for (const reply of [
    (res) => res.writeHead(200, { 'Content-Type': 'text/html' }).end('<html>not daemon</html>'),
    (res) => res.writeHead(404, { 'Content-Type': 'application/json' }).end('{"error":"not found"}'),
  ]) {
    const foreign = http.createServer((_req, res) => reply(res));
    await new Promise((resolve) => foreign.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise((resolve) => foreign.close(resolve)));

    let ensureCalls = 0;
    const client = new DaemonClient({
      port: foreign.address().port,
      secret: 'a'.repeat(64),
      ensureDaemon: async () => {
        ensureCalls++;
      },
    });
    t.after(() => client.close());
    await assert.rejects(client.call('status'), { code: E.AUTH_FAILED });
    assert.equal(ensureCalls, 0);
  }
});

test('DaemonClient autostarts once on ECONNREFUSED and survives Bridge disconnect', async (t) => {
  const port = await freeLoopbackPort();
  const secret = 'b'.repeat(64);
  const core = new DaemonCore({ body: new FakeBodyAdapter() });
  let server = null;
  let client2 = null;
  let ensureCalls = 0;

  t.after(async () => {
    await client2?.close();
    await server?.close();
    await core.close();
  });

  const client1 = new DaemonClient({
    port,
    secret,
    attachRetryMs: 2000,
    ensureDaemon: async () => {
      ensureCalls++;
      server = await new PrivateHttpServer({ core, secret, port }).listen();
    },
  });

  const status1 = await client1.call('status');
  assert.equal(ensureCalls, 1);
  assert.equal(status1.state, 'offline');
  await client1.close();

  client2 = new DaemonClient({ port, secret });
  const status2 = await client2.call('status');
  assert.equal(status2.daemon_instance_id, status1.daemon_instance_id);
});

test('createAutoStarter honors GEMINI_OVO_NO_AUTOSTART and detaches Daemon safely', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gemini-ovo-spawn-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const logPath = join(dir, 'daemon.log');

  let calls = [];
  const spawnMock = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    const child = new EventEmitter();
    child.pid = 43210;
    child.unrefCalled = false;
    child.unref = () => {
      child.unrefCalled = true;
    };
    queueMicrotask(() => child.emit('spawn'));
    return child;
  };

  const disabled = createAutoStarter({
    logPath,
    env: { GEMINI_OVO_NO_AUTOSTART: '1' },
    spawnImpl: spawnMock,
  });
  assert.equal(await disabled(), false);
  assert.equal(calls.length, 0);

  const starter = createAutoStarter({
    secretPath: join(dir, 'daemon.key'),
    host: '127.0.0.1',
    port: 39999,
    logPath,
    env: {},
    spawnImpl: spawnMock,
  });
  const [r1, r2] = await Promise.all([starter(), starter()]);
  assert.deepEqual(r1, { pid: 43210 });
  assert.deepEqual(r2, { pid: 43210 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].opts.detached, true);
  assert.equal(calls[0].opts.windowsHide, true);
  assert.equal(calls[0].opts.env.GEMINI_OVO_DAEMON_PORT, '39999');

  // After completion, pending resets so a long-lived Bridge can respawn a dead Daemon later.
  const r3 = await starter();
  assert.deepEqual(r3, { pid: 43210 });
  assert.equal(calls.length, 2);
});

test('installPlugin copies verified bundle with absolute Node and Bridge paths into isolated target', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gemini-ovo-inst-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const target = join(dir, 'plugin-out');
  const profilesPath = join(dir, 'profiles.json');

  const res = await installPlugin({ target, profilesPath });
  assert.equal(res.targetDir, target);
  const docs=renderApiDocFiles();
  for (const file of API_DOC_FILES) assert.equal(await readFile(join(target,'skills/play-minecraft/references',file),'utf8'),docs[file]);
  const installedMcp = JSON.parse(await readFile(join(target, 'mcp_config.json'), 'utf8'));
  assert.equal(installedMcp.mcpServers['gemini-ovo'].command, process.execPath);
  assert.equal(installedMcp.mcpServers['gemini-ovo'].args[0], res.bridgeEntry);
});

test('DaemonClient transparently re-attaches once when a prior session drops, without looping on bad secrets', async (t) => {
  const secret = 'c'.repeat(64);
  const core1 = new DaemonCore({ body: new FakeBodyAdapter() });
  const srv1 = await new PrivateHttpServer({ core: core1, secret, port: 0 }).listen();
  const port = srv1.port;

  const client = new DaemonClient({ port, secret, attachRetryMs: 1000 });
  let srv2 = null;
  let core2 = null;
  t.after(async () => {
    await client.close();
    await srv1.close().catch(() => {});
    await core1.close();
    await srv2?.close().catch(() => {});
    await core2?.close();
  });

  const s1 = await client.call('status');
  assert.equal(s1.state, 'offline');
  await srv1.close();

  // Restart a fresh Daemon on the same port; stale token should re-attach transparently.
  core2 = new DaemonCore({ body: new FakeBodyAdapter() });
  srv2 = await new PrivateHttpServer({ core: core2, secret, port }).listen();
  const s2 = await client.call('status');
  assert.notEqual(s2.daemon_instance_id, s1.daemon_instance_id);

  const badClient = new DaemonClient({ port, secret: 'd'.repeat(64), attachRetryMs: 200 });
  t.after(() => badClient.close());
  await assert.rejects(badClient.call('status'), { code: E.AUTH_FAILED });
});

test('lost write replies replay the original key only on the same daemon; stale control never crosses restart',async t=>{
  for (const [mode,restart] of [['say',false],['run_script',false],['pipeline',false],['say',true],['run_script',true],
    ['pipeline',true],['stop',true],['connect',true],['disconnect',true]]) {
    await t.test(mode+(restart?' restart':' same instance'),async t=>{
      const name=mode==='pipeline'?'run_script':mode;
      const secret='replay', body=new FakeBodyAdapter(), first=new DaemonCore({body});
      let server=await new PrivateHttpServer({core:first,secret,port:0}).listen(), next;
      const port=server.port,c=new DaemonClient({port,secret}), post=c.post.bind(c);
      t.after(async()=>{await c.close();await server.close();await first.close();await next?.close();});
      await c.call('connect',{profile:'local'});
      const target={x:1,y:64,z:0};
      if (mode==='pipeline') body.setBlock(target,'dirt');
      const args=mode==='pipeline'?{ request_id:'one',pipeline:{ op:'start',steps:[{
        id:'clear', code:`await mc.dig({ pos:${JSON.stringify(target)} });`,expect:{block:'air',pos:target},
      }] } }:name==='say'?{request_id:'one',text:'once'}:name==='run_script'?{request_id:'one',code:'return 42'}:
        name==='connect'?{profile:'local'}:{};
      const attempts=[];
      c.post=async(path,data,signal)=>{
        if(path!=='/call' || name!==data.name) return post(path,data,signal);
        attempts.push({instance:c.daemonInstanceId,args:structuredClone(data.args)});
        const value=await post(path,data,signal);
        if(attempts.length>1)return value;
        if(restart){
          await server.close();
          next=new DaemonCore({body:new FakeBodyAdapter()});
          server=await new PrivateHttpServer({core:next,secret,port}).listen();
        }else await post('/detach',{});
        throw new ContractError(E.NOT_CONNECTED,'Lost reply after dispatch.');
      };
      if(restart) {
        await assert.rejects(c.call(name,args),err=>{
          assert.equal(err.code,args.request_id?E.UNCONFIRMED_EFFECT:E.EPOCH_STALE,JSON.stringify(err));
          assert.deepEqual(err.details,{tool:name,request_id:args.request_id,previous_daemon_instance_id:first.instanceId,
            daemon_instance_id:next.instanceId,effects:'unknown'});
          assert.match(err.hint,/status\(\)/);return true;
        });
        assert.equal(attempts.length,1);assert.equal(next.metricsSnapshot().tokens_and_payload.mcp_calls_total,0);
        assert.equal((await c.call('status')).daemon_instance_id,next.instanceId);
        if (mode==='pipeline') {
          assert.equal(body.blockAt(target),'air');
          assert.equal(next.plans.size,0);
        }
      }else{
        const result=await c.call(name,args);
        assert.equal(attempts.length,2);assert.deepEqual(attempts[0],attempts[1]);
        if(name==='say'){assert.equal(result.sent,true);assert.deepEqual(body.chatLines,['once']);}
        else if(mode==='pipeline'){assert.equal(result.plan_state,'completed');assert.equal(first.plans.size,1);assert.equal(first.jobs.size,1);}
        else{assert.equal(result.returned,42);assert.equal(first.jobs.size,1);}
      }
    });
  }
});

test('createAutoStarter rejects cleanly on spawn error and allows subsequent retry', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gemini-ovo-spawn-err-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const logPath = join(dir, 'daemon.log');
  let attempt = 0;
  const starter = createAutoStarter({
    logPath,
    env: {},
    spawnImpl: () => {
      attempt++;
      const child = new EventEmitter();
      if (attempt === 1) {
        queueMicrotask(() => child.emit('error', Object.assign(new Error('ENOENT'), { code: 'ENOENT' })));
      } else {
        child.pid = 54321;
        child.unref = () => {};
        queueMicrotask(() => child.emit('spawn'));
      }
      return child;
    },
  });
  await assert.rejects(starter(), { code: 'ENOENT' });
  assert.deepEqual(await starter(), { pid: 54321 });
});

test('DaemonClient handshake aborts promptly on close(), enforces timeout, and resets post-ensureDaemon deadline', async (t) => {
  // 1. Hung /challenge aborts promptly on close() and times out cleanly via handshakeTimeoutMs.
  const hungServer = http.createServer(() => { /* intentionally never reply */ });
  await new Promise((resolve) => hungServer.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { hungServer.closeAllConnections?.(); hungServer.close(resolve); }));

  const closeClient = new DaemonClient({ port: hungServer.address().port, secret: 'e'.repeat(64), handshakeTimeoutMs: 5000 });
  const attachPromise = closeClient.attach();
  await new Promise((r) => setTimeout(r, 15));
  await closeClient.close();
  await assert.rejects(attachPromise, { code: E.NOT_CONNECTED });
  assert.equal(closeClient.token, null);

  const timeoutClient = new DaemonClient({ port: hungServer.address().port, secret: 'e'.repeat(64), handshakeTimeoutMs: 50 });
  t.after(() => timeoutClient.close());
  await assert.rejects(timeoutClient.attach(), { code: E.TIMEOUT });

  // 2. Slow ensureDaemon (> attachRetryMs) gets fresh post-spawn retry window + backoff.
  const port = await freeLoopbackPort();
  const secret = 'f'.repeat(64);
  const core = new DaemonCore({ body: new FakeBodyAdapter() });
  let srv = null;
  t.after(async () => { await srv?.close(); await core.close(); });
  const slowClient = new DaemonClient({
    port,
    secret,
    attachRetryMs: 250,
    ensureDaemon: async () => {
      await new Promise((r) => setTimeout(r, 280));
      setTimeout(async () => { srv = await new PrivateHttpServer({ core, secret, port }).listen(); }, 30);
      return { pid: 1 };
    },
  });
  t.after(() => slowClient.close());
  const st = await slowClient.call('status');
  assert.equal(st.daemon_instance_id, core.instanceId);
});

test('dispatchedKeys blocks cross-instance replay across intervening status() and targetless stop never retries', async (t) => {
  const secret = 'keys-secret';
  const body1 = new FakeBodyAdapter();
  const core1 = new DaemonCore({ body: body1 });
  let srv = await new PrivateHttpServer({ core: core1, secret, port: 0 }).listen();
  const port = srv.port;
  const client = new DaemonClient({ port, secret, attachRetryMs: 500 });
  let core2 = null;
  t.after(async () => { await client.close(); await srv?.close(); await core1.close(); await core2?.close(); });

  await client.call('connect', { profile: 'local' });
  const origPost = client.post.bind(client);

  // Inject post-dispatch connection loss on first say(req-1) and restart daemon before retry.
  let droppedSay = false;
  client.post = async (path, data, signal) => {
    if (path === '/call' && data.name === 'say' && data.args?.request_id === 'req-1' && !droppedSay) {
      droppedSay = true;
      await origPost(path, data, signal);
      await srv.close();
      core2 = new DaemonCore({ body: new FakeBodyAdapter() });
      srv = await new PrivateHttpServer({ core: core2, secret, port }).listen();
      throw new ContractError(E.NOT_CONNECTED, 'Lost reply after dispatch.');
    }
    return origPost(path, data, signal);
  };

  // First call fails on restart; test manual retry AFTER intervening status() switches client.daemonInstanceId to core2!
  await assert.rejects(client.call('say', { request_id: 'req-1', text: 'hello' }), { code: E.UNCONFIRMED_EFFECT });
  const statusAfter = await client.call('status');
  assert.equal(statusAfter.daemon_instance_id, core2.instanceId);
  await assert.rejects(
    client.call('say', { request_id: 'req-1', text: 'hello' }),
    (err) => err.code === E.UNCONFIRMED_EFFECT &&
      err.details?.previous_daemon_instance_id === core1.instanceId &&
      err.details?.daemon_instance_id === core2.instanceId
  );
  assert.equal(core2.metricsSnapshot().tokens_and_payload.mcp_calls_total, 1); // only status(), no replayed say()

  // Pre-execution daemon rejection does not poison dispatchedKeys (both offline NOT_CONNECTED and POLICY_DENIED).
  await assert.rejects(client.call('say', { request_id: 'req-offline', text: 'hi' }), { code: E.NOT_CONNECTED });
  assert.equal(client.dispatchedKeys.has('req-offline'), false);
  await client.call('connect', { profile: 'local' });
  await assert.rejects(client.call('say', { request_id: 'req-pre', text: '/give' }), { code: E.POLICY_DENIED });
  assert.equal(client.dispatchedKeys.has('req-pre'), false);

  // FIFO bound at 512 entries.
  for (let i = 0; i < 520; i++) client._rememberDispatchedKey('k-' + i, 'inst-a');
  assert.equal(client.dispatchedKeys.size, 512);
  assert.equal(client.dispatchedKeys.has('k-0'), false);
  assert.equal(client.dispatchedKeys.has('k-519'), true);

  // Targetless stop never retries on lost reply.
  let stopPosts = 0;
  client.post = async (path, data, signal) => {
    if (path === '/call' && data.name === 'stop') {
      stopPosts++;
      throw new ContractError(E.NOT_CONNECTED, 'Lost stop reply.');
    }
    return origPost(path, data, signal);
  };
  await assert.rejects(client.call('stop', {}), { code: E.NOT_CONNECTED });
  assert.equal(stopPosts, 1);
});

test('desktopCompact defaults off in direct constructors, on in CLI unless GEMINI_OVO_DESKTOP_COMPACT=0, and enabled in plugin mcp_config.json', async (t) => {
  const directClient = new DaemonClient({ secret: 'g'.repeat(64) });
  const directBridge = new StdioMcpBridge({ client: directClient });
  assert.equal(directClient.desktopCompact, false);
  assert.equal(directBridge.desktopCompact, false);

  assert.equal(isDesktopCompactEnv({}), true);
  assert.equal(isDesktopCompactEnv({ GEMINI_OVO_DESKTOP_COMPACT: '1' }), true);
  assert.equal(isDesktopCompactEnv({ GEMINI_OVO_DESKTOP_COMPACT: '0' }), false);

  const pluginMcp = JSON.parse(await readFile(new URL('../../plugin/mcp_config.json', import.meta.url), 'utf8'));
  assert.equal(pluginMcp.mcpServers['gemini-ovo'].env.GEMINI_OVO_DESKTOP_COMPACT, '1');

  const dir = await mkdtemp(join(tmpdir(), 'gemini-ovo-cli-compact-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const secretPath = join(dir, 'daemon.key');

  const in1 = new PassThrough(), out1 = new PassThrough();
  const r1 = await runBridgeCli({
    env: { GEMINI_OVO_SECRET_PATH: secretPath, GEMINI_OVO_NO_AUTOSTART: '1' },
    input: in1,
    output: out1,
  });
  t.after(async () => { await r1.bridge.close(); in1.destroy(); out1.destroy(); });
  assert.equal(r1.client.desktopCompact, true);
  assert.equal(r1.bridge.desktopCompact, true);

  const in2 = new PassThrough(), out2 = new PassThrough();
  const r2 = await runBridgeCli({
    env: { GEMINI_OVO_SECRET_PATH: secretPath, GEMINI_OVO_NO_AUTOSTART: '1', GEMINI_OVO_DESKTOP_COMPACT: '0' },
    input: in2,
    output: out2,
  });
  t.after(async () => { await r2.bridge.close(); in2.destroy(); out2.destroy(); });
  assert.equal(r2.client.desktopCompact, false);
  assert.equal(r2.bridge.desktopCompact, false);
});

test('W3-4 createAutoStarter rotates >2MB daemon.log keeping 2 backups before opening', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'gemini-ovo-logrot-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const logPath = join(dir, 'daemon.log');

  // Seed oversized >2MB log plus existing .1/.2/.3 backups.
  const over2Mb = Buffer.alloc(2 * 1024 * 1024 + 64, 'A');
  await writeFile(logPath, over2Mb);
  await writeFile(`${logPath}.1`, 'prev-1');
  await writeFile(`${logPath}.2`, 'prev-2');
  await writeFile(`${logPath}.3`, 'overflow-3');

  const starter = createAutoStarter({
    logPath,
    env: {},
    spawnImpl: () => {
      const child = new EventEmitter();
      child.pid = 77777;
      child.unref = () => {};
      queueMicrotask(() => child.emit('spawn'));
      return child;
    },
  });

  const spawned = await starter();
  assert.deepEqual(spawned, { pid: 77777 });

  const curStat = await stat(logPath);
  assert.equal(curStat.size, 0);
  const b1Stat = await stat(`${logPath}.1`);
  assert.equal(b1Stat.size, over2Mb.length);
  assert.equal(await readFile(`${logPath}.2`, 'utf8'), 'prev-1');
  await assert.rejects(stat(`${logPath}.3`), { code: 'ENOENT' });
});
