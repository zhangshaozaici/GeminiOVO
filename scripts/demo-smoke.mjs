import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BRIDGE_ENTRY = resolve(ROOT, 'dist/bridge/cli.js');
if (!existsSync(BRIDGE_ENTRY)) {
  throw new Error(`Missing build output (${BRIDGE_ENTRY}). 请先运行 npm run build`);
}

function parseFlags(argv) {
  return {
    offlineOnly: argv.includes('--offline-only'),
    isolated: argv.includes('--isolated'),
    disconnect: argv.includes('--disconnect'),
    profile: (() => {
      const idx = argv.indexOf('--profile');
      return idx !== -1 && argv[idx + 1] ? argv[idx + 1] : 'local';
    })(),
  };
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

async function openStdioSession(env) {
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
    try {
      frame = JSON.parse(line);
    } catch {
      return;
    }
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
    if (frame.error) throw new Error(`MCP error for ${name}: ${JSON.stringify(frame.error)}`);
    const text = frame.result?.content?.[0]?.text ?? '{}';
    const data = JSON.parse(text);
    if (frame.result?.isError) {
      const err = new Error(`Tool ${name} failed: ${data.code ?? 'ERROR'}: ${data.message ?? text}`);
      err.payload = data;
      throw err;
    }
    return data;
  };

  await request('initialize', {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'gemini-ovo-demo-smoke', version: '0.1.0' },
  });
  child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');

  const close = async () => {
    for (const waiter of pending.values()) {
      waiter.reject(new Error('Bridge session closed.'));
    }
    pending.clear();
    child.stdin.end();
    rlOut.close();
    rlErr.close();
    await Promise.race([exited, delay(1500)]);
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
    }
  };

  return { request, callTool, close, stderrLines };
}

async function readSpawnedDaemonPid(logPath) {
  try {
    const text = await readFile(logPath, 'utf8');
    const match = /\bpid=(\d+)/.exec(text);
    return match ? Number(match[1]) : null;
  } catch {
    return null;
  }
}

async function main() {
  const flags = parseFlags(process.argv.slice(2));
  let tempDir = null;
  const env = { ...process.env };

  if (flags.isolated) {
    tempDir = await mkdtemp(join(tmpdir(), 'gemini-ovo-smoke-'));
    const port = await allocateEphemeralPort();
    env.GEMINI_OVO_SECRET_PATH = join(tempDir, 'daemon.key');
    env.GEMINI_OVO_PROFILES_PATH = join(tempDir, 'profiles.json');
    env.GEMINI_OVO_LOG_PATH = join(tempDir, 'daemon.log');
    env.GEMINI_OVO_METRICS_PATH = join(tempDir, 'metrics.json');
    env.GEMINI_OVO_DAEMON_HOST = '127.0.0.1';
    env.GEMINI_OVO_DAEMON_PORT = String(port);
  }

  let session1 = null;
  let session2 = null;
  try {
    session1 = await openStdioSession(env);
    const list = await session1.request('tools/list', {});
    assert.equal(list.result.tools.length, 8, 'Expected 8 V6 MCP tools over stdio.');

    const status1 = await session1.callTool('status', {});
    console.log('[demo-smoke] Bridge #1 status:', JSON.stringify({
      state: status1.state,
      daemon_instance_id: status1.daemon_instance_id,
      protocol_version: status1.protocol_version,
      cheat_shortcuts: status1.cheat_shortcuts,
    }));

    if (flags.offlineOnly) {
      assert.equal(status1.state, 'offline');
      await session1.close();
      session1 = null;

      session2 = await openStdioSession(env);
      const status2 = await session2.callTool('status', {});
      assert.equal(
        status2.daemon_instance_id,
        status1.daemon_instance_id,
        'Bridge #2 should reattach to the same running Daemon without respawning.'
      );
      console.log('[demo-smoke] Bridge #2 reattached cleanly to same daemon_instance_id:', status2.daemon_instance_id);
      await session2.close();
      session2 = null;
      return;
    }

    const connected = await session1.callTool('connect', { profile: flags.profile });
    console.log('[demo-smoke] Connected:', JSON.stringify({
      state: connected.state,
      epoch: connected.connectionEpoch,
    }));

    const sayRes = await session1.callTool('say', {
      text: 'GeminiOVO 已上线，正在扫描周围地形。',
      request_id: `smoke-say-${Date.now()}`,
    });
    assert.equal(sayRes.sent, true);

    const scriptRes = await session1.callTool('run_script', {
      request_id: `smoke-scan-${Date.now()}`,
      code: `
        const [s, view] = await Promise.all([mc.observe({ what: 'state' }), mc.observe({ what: 'scan' })]);
        return { pos: s.pos, health: s.health, food: s.food, rows: view.grid.length, grid: view.grid };
      `,
    });
    console.log('[demo-smoke] Script receipt:', JSON.stringify({
      state: scriptRes.state,
      effects: scriptRes.effects,
      returned: scriptRes.returned,
    }));

    if (flags.disconnect) {
      await session1.callTool('disconnect', {});
      console.log('[demo-smoke] Disconnected.');
    }
    await session1.close();
    session1 = null;
  } finally {
    await session1?.close().catch(() => {});
    await session2?.close().catch(() => {});
    if (tempDir) {
      const pid = await readSpawnedDaemonPid(env.GEMINI_OVO_LOG_PATH);
      if (pid && Number.isSafeInteger(pid) && pid > 0) {
        try {
          process.kill(pid, 'SIGTERM');
        } catch {}
        await delay(200);
      }
      await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}

main().catch((err) => {
  console.error('[demo-smoke] FAILED:', err.message);
  if (err.payload) console.error('[demo-smoke] Error payload:', JSON.stringify(err.payload));
  process.exitCode = 1;
});
