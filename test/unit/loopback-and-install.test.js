import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createServer } from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  CONNECTION_STATES as C,
  ERROR_CODES as E,
} from '../../dist/contracts/index.js';
import {
  DaemonCore,
  MC_1201_PROTOCOL_VERSION,
  PrivateHttpServer,
  discoverLocalLanPort,
  formatLoopbackBaseUrl,
  formatLoopbackHostPort,
  isAllowedLoopbackHostHeader,
  isAllowedLoopbackOriginHeader,
  isLoopbackHost,
  isLoopbackRemoteAddress,
  normalizeLoopbackHost,
  validateProfile,
} from '../../dist/daemon/index.js';
import { OwnerChatController } from '../../dist/daemon/owner-chat.js';
import {
  CHAT_TEMPLATES,
  DEFAULT_CHAT_LOCALE,
  formatDimLabel,
  getChatTemplates,
  hostileLabel,
  humanizeIssueReason,
  registerChatTemplates,
  resolveLocale,
} from '../../dist/daemon/chat/templates.js';
import { collectTacticalTransitionSightings } from '../../dist/daemon/chat/tactical-narrator.js';
import {
  DaemonClient,
  formatLoopbackClientBaseUrl,
  formatLoopbackClientHostHeader,
  normalizeLoopbackClientHost,
} from '../../dist/bridge/index.js';
import { installPlugin, PORTABLE_LAUNCHER_REL } from '../../scripts/install-plugin.mjs';
import { verifyPluginDir } from '../../scripts/check-plugin.mjs';

const ROOT = resolve(fileURLToPath(import.meta.url), '../../..');

function makeTempDir(t, prefix = 'gvo-p5c-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function encodeVarInt(value) {
  const bytes = [];
  let v = value >>> 0;
  do {
    let temp = v & 0x7f;
    v >>>= 7;
    if (v !== 0) temp |= 0x80;
    bytes.push(temp);
  } while (v !== 0);
  return Buffer.from(bytes);
}

async function startMockSlpServer(t, payload) {
  const server = createServer((socket) => {
    socket.on('error', () => {});
    socket.on('data', () => {
      const jsonBuf = Buffer.from(JSON.stringify(payload), 'utf8');
      const body = Buffer.concat([encodeVarInt(0x00), encodeVarInt(jsonBuf.length), jsonBuf]);
      socket.end(Buffer.concat([encodeVarInt(body.length), body]));
    });
  });
  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  t.after(() => new Promise((res) => server.close(() => res())));
  return server.address().port;
}

function rawHttpRequest({ host, port, path = '/health', method = 'GET', headers = {}, body = null }) {
  return new Promise((resolveReq, rejectReq) => {
    const req = http.request({ host, port, path, method, headers }, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk.toString('utf8'); });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(data); } catch {}
        resolveReq({ status: res.statusCode, headers: res.headers, body: data, json });
      });
    });
    req.on('error', rejectReq);
    if (body !== null) req.write(body);
    req.end();
  });
}

// ============================================================================
// 1. Dual-end loopback allowlist, IPv6 URL formatting & Host/Origin guard
// ============================================================================

test('Dual-end loopback allowlist normalizes 127.0.0.1, ::1, [::1], ::ffff:127.0.0.1, localhost and rejects non-loopback', () => {
  const validPairs = [
    ['127.0.0.1', '127.0.0.1', '127.0.0.1:38471', 'http://127.0.0.1:38471'],
    ['::ffff:127.0.0.1', '127.0.0.1', '127.0.0.1:38471', 'http://127.0.0.1:38471'],
    ['::FFFF:127.0.0.1', '127.0.0.1', '127.0.0.1:38471', 'http://127.0.0.1:38471'],
    ['::1', '::1', '[::1]:38471', 'http://[::1]:38471'],
    ['[::1]', '::1', '[::1]:38471', 'http://[::1]:38471'],
    ['localhost', 'localhost', 'localhost:38471', 'http://localhost:38471'],
    [' LOCALHOST ', 'localhost', 'localhost:38471', 'http://localhost:38471'],
  ];

  for (const [input, normalized, hostPort, baseUrl] of validPairs) {
    assert.equal(normalizeLoopbackHost(input), normalized);
    assert.equal(isLoopbackHost(input), true);
    assert.equal(normalizeLoopbackClientHost(input), normalized);
    assert.equal(formatLoopbackHostPort(normalized, 38471), hostPort);
    assert.equal(formatLoopbackBaseUrl(normalized, 38471), baseUrl);
    assert.equal(formatLoopbackClientHostHeader(normalized, 38471), hostPort);
    assert.equal(formatLoopbackClientBaseUrl(normalized, 38471), baseUrl);

    const client = new DaemonClient({ host: input, port: 38471, secret: 's'.repeat(64) });
    assert.equal(client.host, normalized);
    assert.equal(client.hostHeader, hostPort);
    assert.equal(client.base, baseUrl);
  }

  const invalidHosts = ['0.0.0.0', '::', '192.168.1.5', '127.0.0.2', 'example.com', 'evil.localhost', '', '   '];
  for (const bad of invalidHosts) {
    assert.equal(normalizeLoopbackHost(bad), null, bad);
    assert.equal(isLoopbackHost(bad), false, bad);
    assert.equal(normalizeLoopbackClientHost(bad), null, bad);
    assert.throws(() => new PrivateHttpServer({ secret: 's'.repeat(64), host: bad }), TypeError, bad);
    assert.throws(() => new DaemonClient({ secret: 's'.repeat(64), host: bad }), TypeError, bad);
  }

  assert.equal(isLoopbackRemoteAddress('127.0.0.1'), true);
  assert.equal(isLoopbackRemoteAddress('::1'), true);
  assert.equal(isLoopbackRemoteAddress('::ffff:127.0.0.1'), true);
  assert.equal(isLoopbackRemoteAddress('::FFFF:127.0.0.1'), true);
  assert.equal(isLoopbackRemoteAddress('192.168.1.10'), false);
  assert.equal(isLoopbackRemoteAddress('::ffff:192.168.1.10'), false);
  assert.equal(isLoopbackRemoteAddress(undefined), false);

  assert.equal(isAllowedLoopbackHostHeader('127.0.0.1:38471', 38471), true);
  assert.equal(isAllowedLoopbackHostHeader('localhost:38471', 38471), true);
  assert.equal(isAllowedLoopbackHostHeader('[::1]:38471', 38471), true);
  assert.equal(isAllowedLoopbackHostHeader('127.0.0.1:9999', 38471), false);
  assert.equal(isAllowedLoopbackHostHeader('evil.com:38471', 38471), false);
  assert.equal(isAllowedLoopbackHostHeader('::1:38471', 38471), false);

  assert.equal(isAllowedLoopbackOriginHeader(undefined, 38471), true);
  assert.equal(isAllowedLoopbackOriginHeader('http://127.0.0.1:38471', 38471), true);
  assert.equal(isAllowedLoopbackOriginHeader('http://localhost:38471', 38471), true);
  assert.equal(isAllowedLoopbackOriginHeader('http://[::1]:38471', 38471), true);
  assert.equal(isAllowedLoopbackOriginHeader('https://127.0.0.1:38471', 38471), false);
  assert.equal(isAllowedLoopbackOriginHeader('http://127.0.0.1:9999', 38471), false);
  assert.equal(isAllowedLoopbackOriginHeader('http://evil.com:38471', 38471), false);
});

test('PrivateHttpServer and DaemonClient interoperate over IPv4, IPv6 (::1 / [::1]), localhost and reject spoofed Host/Origin with 403', async (t) => {
  const secret = 'c'.repeat(64);

  // 1. IPv4 + ::ffff:127.0.0.1 client + Host/Origin validation
  const core4 = new DaemonCore({ tracePath: null, metricsPath: null, memoryDir: null, ambientChat: false });
  const srv4 = await new PrivateHttpServer({ core: core4, secret, host: '127.0.0.1', port: 0 }).listen();
  t.after(async () => { await srv4.close(); await core4.close(); });
  assert.equal(srv4.url, `http://127.0.0.1:${srv4.port}`);

  const clientMapped = new DaemonClient({ host: '::ffff:127.0.0.1', port: srv4.port, secret });
  t.after(() => clientMapped.close());
  assert.equal((await clientMapped.call('status')).state, C.OFFLINE);

  const badHostRes = await rawHttpRequest({
    host: '127.0.0.1',
    port: srv4.port,
    path: '/health',
    headers: { Host: `evil.invalid:${srv4.port}` },
  });
  assert.equal(badHostRes.status, 403);
  assert.equal(badHostRes.json?.error?.code, E.AUTH_FAILED);

  const wrongPortHostRes = await rawHttpRequest({
    host: '127.0.0.1',
    port: srv4.port,
    path: '/health',
    headers: { Host: `127.0.0.1:${srv4.port + 1}` },
  });
  assert.equal(wrongPortHostRes.status, 403);

  const badOriginRes = await rawHttpRequest({
    host: '127.0.0.1',
    port: srv4.port,
    path: '/health',
    headers: { Host: `127.0.0.1:${srv4.port}`, Origin: `http://evil.invalid:${srv4.port}` },
  });
  assert.equal(badOriginRes.status, 403);

  const wrongPortOriginRes = await rawHttpRequest({
    host: '127.0.0.1',
    port: srv4.port,
    path: '/health',
    headers: { Host: `127.0.0.1:${srv4.port}`, Origin: `http://127.0.0.1:${srv4.port + 1}` },
  });
  assert.equal(wrongPortOriginRes.status, 403);

  const okOriginRes = await rawHttpRequest({
    host: '127.0.0.1',
    port: srv4.port,
    path: '/health',
    headers: { Host: `127.0.0.1:${srv4.port}`, Origin: `http://127.0.0.1:${srv4.port}` },
  });
  assert.equal(okOriginRes.status, 200);
  assert.equal(okOriginRes.json?.ok, true);

  // 2. IPv6 ::1 server with ::1 and [::1] clients
  const core6 = new DaemonCore({ tracePath: null, metricsPath: null, memoryDir: null, ambientChat: false });
  const srv6 = await new PrivateHttpServer({ core: core6, secret, host: '[::1]', port: 0 }).listen();
  t.after(async () => { await srv6.close(); await core6.close(); });
  assert.equal(srv6.host, '::1');
  assert.equal(srv6.url, `http://[::1]:${srv6.port}`);
  assert.equal(srv6.listenAddress, `[::1]:${srv6.port}`);

  const clientV6Raw = new DaemonClient({ host: '::1', port: srv6.port, secret });
  t.after(() => clientV6Raw.close());
  assert.equal(clientV6Raw.base, `http://[::1]:${srv6.port}`);
  assert.equal((await clientV6Raw.call('status')).state, C.OFFLINE);

  const clientV6Bracket = new DaemonClient({ host: '[::1]', port: srv6.port, secret });
  t.after(() => clientV6Bracket.close());
  assert.equal((await clientV6Bracket.call('status')).state, C.OFFLINE);

  const okV6Origin = await rawHttpRequest({
    host: '::1',
    port: srv6.port,
    path: '/health',
    headers: { Host: `[::1]:${srv6.port}`, Origin: `http://[::1]:${srv6.port}` },
  });
  assert.equal(okV6Origin.status, 200);

  // 3. localhost bind + localhost client
  const coreLocal = new DaemonCore({ tracePath: null, metricsPath: null, memoryDir: null, ambientChat: false });
  const srvLocal = await new PrivateHttpServer({ core: coreLocal, secret, host: 'localhost', port: 0 }).listen();
  t.after(async () => { await srvLocal.close(); await coreLocal.close(); });
  assert.equal(srvLocal.url, `http://localhost:${srvLocal.port}`);
  const clientLocal = new DaemonClient({ host: 'localhost', port: srvLocal.port, secret });
  t.after(() => clientLocal.close());
  assert.equal((await clientLocal.call('status')).state, C.OFFLINE);
});

// ============================================================================
// 2. Daemon CLI loopback binding & non-loopback rejection
// ============================================================================

test('daemon cli resolves loopback bind hosts, formats IPv6 listen log, and rejects non-loopback host cleanly', async (t) => {
  const prevLibOnly = process.env.GEMINI_OVO_DAEMON_LIB_ONLY;
  let resolveDaemonBindHost;
  try {
    process.env.GEMINI_OVO_DAEMON_LIB_ONLY = '1';
    ({ resolveDaemonBindHost } = await import('../../dist/daemon/cli.js'));
  } finally {
    if (prevLibOnly === undefined) delete process.env.GEMINI_OVO_DAEMON_LIB_ONLY;
    else process.env.GEMINI_OVO_DAEMON_LIB_ONLY = prevLibOnly;
  }

  assert.equal(resolveDaemonBindHost({}), '127.0.0.1');
  assert.equal(resolveDaemonBindHost({ GEMINI_OVO_DAEMON_HOST: '   ' }), '127.0.0.1');
  assert.equal(resolveDaemonBindHost({ GEMINI_OVO_DAEMON_HOST: '::1' }), '::1');
  assert.equal(resolveDaemonBindHost({ GEMINI_OVO_DAEMON_HOST: '[::1]' }), '::1');
  assert.equal(resolveDaemonBindHost({ GEMINI_OVO_DAEMON_HOST: 'LOCALHOST' }), 'localhost');
  assert.equal(resolveDaemonBindHost({ GEMINI_OVO_DAEMON_HOST: '::ffff:127.0.0.1' }), '127.0.0.1');
  assert.throws(() => resolveDaemonBindHost({ GEMINI_OVO_DAEMON_HOST: '0.0.0.0' }), TypeError);
  assert.throws(() => resolveDaemonBindHost({ GEMINI_OVO_DAEMON_HOST: 'example.com' }), TypeError);

  const dir = makeTempDir(t, 'gvo-cli-lb-');
  const profilesPath = join(dir, 'profiles.json');
  const secretPath = join(dir, 'daemon.key');
  const lockPath = join(dir, 'daemon.lock');
  writeFileSync(
    profilesPath,
    JSON.stringify({
      defaultProfile: 'local',
      profiles: { local: { host: '127.0.0.1', port: 25565, owners: ['Alex'] } },
    }),
  );

  // Non-loopback host fails fast without creating a lockfile.
  const badRun = spawnSync(process.execPath, [resolve(ROOT, 'dist/daemon/cli.js')], {
    cwd: ROOT,
    env: {
      ...process.env,
      GEMINI_OVO_PROFILES_PATH: profilesPath,
      GEMINI_OVO_SECRET_PATH: secretPath,
      GEMINI_OVO_LOCK_PATH: lockPath,
      GEMINI_OVO_DAEMON_HOST: '0.0.0.0',
      GEMINI_OVO_DAEMON_PORT: '0',
      GEMINI_OVO_PREWARM: '0',
    },
    encoding: 'utf8',
    timeout: 5000,
  });
  assert.equal(badRun.status, 1);
  assert.match(badRun.stderr, /loopback/i);
  assert.equal(existsSync(lockPath), false);

  // IPv6 ::1 startup logs bracketed [::1]:<port> cleanly.
  const v6Launcher = join(dir, 'launch-v6.mjs');
  const cliUrl = pathToFileURL(resolve(ROOT, 'dist/daemon/cli.js')).href;
  writeFileSync(
    v6Launcher,
    `await import(${JSON.stringify(cliUrl)});\nsetTimeout(() => process.kill(process.pid, 'SIGTERM'), 80);\n`,
  );
  const v6Res = await new Promise((resolveExit, rejectExit) => {
    const child = spawn(process.execPath, [v6Launcher], {
      cwd: ROOT,
      env: {
        ...process.env,
        GEMINI_OVO_PROFILES_PATH: profilesPath,
        GEMINI_OVO_SECRET_PATH: secretPath,
        GEMINI_OVO_TRACE_PATH: join(dir, 'trace.ndjson'),
        GEMINI_OVO_METRICS_PATH: join(dir, 'metrics.json'),
        GEMINI_OVO_MEMORY_DIR: join(dir, 'memory'),
        GEMINI_OVO_DAEMON_HOST: '::1',
        GEMINI_OVO_DAEMON_PORT: '0',
        GEMINI_OVO_PREWARM: '0',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      rejectExit(new Error(`IPv6 daemon hung; stderr=${stderr}`));
    }, 5000);
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      resolveExit({ code, signal, stderr });
    });
  });
  assert.match(v6Res.stderr, /GeminiOVO Daemon listening on \[::1\]:\d+/);
});

// ============================================================================
// 3. Profile store auto-lan loopback normalization & zero PCL2 references
// ============================================================================

test('profile-store accepts loopback auto-lan hosts cleanly and emits generic Minecraft 1.20.1 LAN hints without PCL2', async (t) => {
  assert.equal(validateProfile('v4', { host: '127.0.0.1', port: 'auto-lan' }).host, '127.0.0.1');
  assert.equal(validateProfile('lh', { host: 'LOCALHOST', port: 'auto-lan' }).host, 'localhost');
  assert.equal(validateProfile('v6', { host: '::1', port: 'auto-lan' }).host, '::1');
  assert.equal(validateProfile('v6b', { host: '[::1]', port: 'auto-lan' }).host, '::1');
  assert.equal(validateProfile('mapped', { host: '::ffff:127.0.0.1', port: 'auto-lan' }).host, '127.0.0.1');

  for (const badHost of ['example.com', '0.0.0.0', '192.168.1.20']) {
    assert.throws(() => validateProfile('bad', { host: badHost, port: 'auto-lan' }), { code: E.BAD_ARGUMENT });
  }

  // Zero-match LAN discovery error hint has no PCL2 reference.
  const wrongVerPort = await startMockSlpServer(t, { version: { name: '1.20.4', protocol: 765 }, description: 'Other' });
  await assert.rejects(
    discoverLocalLanPort({
      fallbackPort: wrongVerPort,
      timeoutMs: 120,
      udpListener: () => ({ ready: Promise.resolve(false), close() {} }),
    }),
    (err) => {
      assert.equal(err.code, E.NOT_CONNECTED);
      assert.equal(err.hint.includes('PCL2'), false);
      assert.match(err.hint, /Minecraft Java 1\.20\.1/);
      assert.match(err.hint, /Open to LAN|对局域网开放/);
      return true;
    },
  );

  // Multi-match LAN discovery error hint also has no PCL2 reference.
  const p1 = await startMockSlpServer(t, { version: { name: '1.20.1', protocol: MC_1201_PROTOCOL_VERSION }, description: 'W1' });
  const p2 = await startMockSlpServer(t, { version: { name: '1.20.1', protocol: MC_1201_PROTOCOL_VERSION }, description: 'W2' });
  await assert.rejects(
    discoverLocalLanPort({
      fallbackPort: p1,
      timeoutMs: 120,
      udpListener: (emit) => {
        queueMicrotask(() => emit(`[MOTD]W2[/MOTD][AD]${p2}[/AD]`, '127.0.0.1'));
        return { ready: Promise.resolve(true), close() {} };
      },
    }),
    (err) => {
      assert.equal(err.code, E.BAD_ARGUMENT);
      assert.equal(err.hint.includes('PCL2'), false);
      assert.match(err.hint, /profiles\.json/);
      return true;
    },
  );
});

// ============================================================================
// 4. Locale-keyed chat template registry & fallback
// ============================================================================

test('CHAT_TEMPLATES registry supports locale fallback and custom locale switching without editing business logic', async (t) => {
  assert.equal(DEFAULT_CHAT_LOCALE, 'zh-CN');
  assert.ok(CHAT_TEMPLATES['zh-CN']);
  assert.equal(resolveLocale(undefined), 'zh-CN');
  assert.equal(resolveLocale(''), 'zh-CN');
  assert.equal(resolveLocale('zh_cn'), 'zh-CN');
  assert.equal(resolveLocale('zh'), 'zh-CN');
  assert.equal(resolveLocale('fr-FR'), 'zh-CN');
  assert.equal(hostileLabel('zombie'), '僵尸');
  assert.equal(formatDimLabel('the_nether'), '下界');

  const testLocale = 'en-US-test';
  t.after(() => { delete CHAT_TEMPLATES[testLocale]; });
  registerChatTemplates(testLocale, {
    ...CHAT_TEMPLATES['zh-CN'],
    locale: testLocale,
    weather: { ...CHAT_TEMPLATES['zh-CN'].weather, rain: ['It started raining outside.'] },
    biomes: { ...CHAT_TEMPLATES['zh-CN'].biomes, forest: 'Forest' },
    sight: { ...CHAT_TEMPLATES['zh-CN'].sight, diamond_ore: ['Spotted diamond ore!'] },
    done: { ...CHAT_TEMPLATES['zh-CN'].done, gather: ['All gathered!'] },
    hostiles: { ...CHAT_TEMPLATES['zh-CN'].hostiles, zombie: 'Zombie' },
    issues: { ...CHAT_TEMPLATES['zh-CN'].issues, no_path: 'Cannot find a path there.' },
    dimensions: { overworld: 'Overworld', the_nether: 'Nether', the_end: 'End' },
    fallbackIssue: 'Hit a minor snag.',
    fallbackHostile: 'hostile mob',
    formatBiomeArrival: (label) => [`Arrived in ${label}.`],
    formatCombatKillSelf: (label) => [`Defeated the ${label}.`],
    social: {
      ...CHAT_TEMPLATES['zh-CN'].social,
      declineStranger: 'Sorry, only my owner or trusted friends can give orders.',
    },
  });

  assert.equal(resolveLocale('en_US_test'), testLocale);
  assert.equal(getChatTemplates(testLocale).locale, testLocale);
  assert.equal(hostileLabel('zombie', testLocale), 'Zombie');
  assert.equal(humanizeIssueReason('no_path', testLocale), 'Cannot find a path there.');
  assert.equal(formatDimLabel('the_nether', testLocale), 'Nether');

  const sightings = collectTacticalTransitionSightings(
    null,
    { epoch: 1, dimension: 'overworld', targets: [{ name: 'diamond_ore', state: 'visible', pos: { x: 1, y: -54, z: 2 } }] },
    { locale: testLocale },
  );
  assert.deepEqual(sightings[0].lines, ['Spotted diamond ore!']);

  const spoken = [];
  let now = 50_000;
  const ctrl = new OwnerChatController({
    locale: testLocale,
    getBody: () => ({
      snapshot: () => ({ pos: { x: 0, y: 64, z: 0 }, dimension: 'the_nether', health: 20, food: 20, nearby: [] }),
      dimension: () => 'the_nether',
      chat: (line) => { spoken.push(line); },
    }),
    getState: () => C.READY,
    getEpoch: () => 1,
    ambientCooldownMs: 0,
    clock: () => now,
  });

  const social = ctrl.handleSocialChat({ name: 'Random', text: '给我铁锭' }, { role: 'stranger', allowReply: false });
  assert.equal(social.replyText, 'Sorry, only my owner or trusted friends can give orders.');

  ctrl.handleEnvironment({ type: 'weather', weather: 'rain', prev: 'clear' });
  await new Promise(setImmediate);
  assert.equal(spoken.at(-1), 'It started raining outside.');

  now += 5_000;
  ctrl.handleMilestone({ playbook: 'gather', phase: 'verified', episode: 'ep-1' });
  await new Promise(setImmediate);
  assert.equal(spoken.at(-1), 'All gathered!');

  now += 5_000;
  ctrl.handlePostCombat({ target: 'zombie', killed: true, killCredit: 'self', episode: 'ep-2' });
  await new Promise(setImmediate);
  assert.equal(spoken.at(-1), 'Defeated the Zombie.');
});

// ============================================================================
// 5. Plugin installer default mode vs --portable mode & check-plugin validation
// ============================================================================

test('install-plugin supports default absolute mode and --portable launcher mode with strict check-plugin validation', async (t) => {
  const dir = makeTempDir(t, 'gvo-inst-');
  const defaultTarget = join(dir, 'default-plugin');
  const portableTarget = join(dir, 'portable-plugin');

  // 1. Default absolute-path install remains unchanged.
  const defRes = await installPlugin({ target: defaultTarget, createProfiles: false });
  assert.equal(defRes.portable, false);
  const defMcp = JSON.parse(readFileSync(join(defaultTarget, 'mcp_config.json'), 'utf8')).mcpServers['gemini-ovo'];
  assert.equal(isAbsolute(defMcp.command), true);
  assert.equal(isAbsolute(defMcp.args[0]), true);
  assert.equal(verifyPluginDir({ dir: defaultTarget, installed: true }).ok, true);
  assert.equal(verifyPluginDir({ dir: defaultTarget, installed: true, portable: true }).ok, false);

  // 2. Portable install generates self-contained launcher inside plugin dir with zero absolute paths in mcp_config.json.
  const portRes = await installPlugin({ target: portableTarget, createProfiles: false, portable: true });
  assert.equal(portRes.portable, true);
  const portMcp = JSON.parse(readFileSync(join(portableTarget, 'mcp_config.json'), 'utf8')).mcpServers['gemini-ovo'];
  assert.equal(portMcp.command, 'node');
  assert.deepEqual(portMcp.args, [PORTABLE_LAUNCHER_REL]);
  assert.equal(isAbsolute(portMcp.args[0]), false);
  const launcherFile = join(portableTarget, PORTABLE_LAUNCHER_REL);
  assert.equal(existsSync(launcherFile), true);

  assert.equal(verifyPluginDir({ dir: portableTarget, installed: true, portable: true }).ok, true);
  assert.equal(verifyPluginDir({ dir: portableTarget, installed: true, portable: false }).ok, false);

  // 3. Portable launcher enforces Node >= 22.13.0 and resolves dist/bridge/cli.js cleanly.
  const launcherMod = await import(pathToFileURL(launcherFile).href);
  assert.equal(launcherMod.isSupportedNodeVersion('20.18.0'), false);
  assert.equal(launcherMod.isSupportedNodeVersion('22.12.9'), false);
  assert.equal(launcherMod.isSupportedNodeVersion('22.13.0'), true);
  assert.equal(launcherMod.isSupportedNodeVersion('22.14.1'), true);
  assert.equal(launcherMod.isSupportedNodeVersion('24.0.0'), true);
  assert.throws(() => launcherMod.assertSupportedNodeVersion('20.18.0'), /22\.13\.0/);

  const resolvedDefault = launcherMod.resolveBridgeEntry({ env: {} });
  assert.equal(resolvedDefault, resolve(ROOT, 'dist/bridge/cli.js'));

  const fakeRepo = join(dir, 'fake-repo');
  const fakeEntry = join(fakeRepo, 'dist/bridge/cli.js');
  mkdirSync(join(fakeRepo, 'dist/bridge'), { recursive: true });
  writeFileSync(fakeEntry, 'export async function runBridgeCli() { return "ok"; }\n', 'utf8');
  assert.equal(launcherMod.resolveBridgeEntry({ env: { GEMINI_OVO_REPO_ROOT: fakeRepo } }), fakeEntry);
  assert.throws(
    () => launcherMod.resolveBridgeEntry({ env: { GEMINI_OVO_REPO_ROOT: join(dir, 'missing-repo') } }),
    /npm run build/,
  );

  // 4. CLI round-trip for install-plugin --portable and check-plugin --installed --portable.
  const cliTarget = join(dir, 'cli-portable');
  const cliInstall = spawnSync(
    process.execPath,
    [resolve(ROOT, 'scripts/install-plugin.mjs'), '--target', cliTarget, '--no-profiles', '--portable'],
    { cwd: ROOT, encoding: 'utf8', timeout: 10_000 },
  );
  assert.equal(cliInstall.status, 0, cliInstall.stderr);
  assert.match(cliInstall.stdout, /portable mode/);

  const cliCheck = spawnSync(
    process.execPath,
    [resolve(ROOT, 'scripts/check-plugin.mjs'), '--dir', cliTarget, '--installed', '--portable'],
    { cwd: ROOT, encoding: 'utf8', timeout: 10_000 },
  );
  assert.equal(cliCheck.status, 0, cliCheck.stderr);

  // 5. check-plugin rejects tampered portable configs (escaping path, missing Node version check).
  const badEscapeDir = join(dir, 'bad-escape');
  await installPlugin({ target: badEscapeDir, createProfiles: false, portable: true });
  writeFileSync(
    join(badEscapeDir, 'mcp_config.json'),
    JSON.stringify({ mcpServers: { 'gemini-ovo': { command: 'node', args: ['../escape.mjs'] } } }),
  );
  assert.equal(verifyPluginDir({ dir: badEscapeDir, installed: true, portable: true }).ok, false);

  const badNoGuardDir = join(dir, 'bad-noguard');
  await installPlugin({ target: badNoGuardDir, createProfiles: false, portable: true });
  writeFileSync(join(badNoGuardDir, PORTABLE_LAUNCHER_REL), '// no version check\n', 'utf8');
  const noGuardCheck = verifyPluginDir({ dir: badNoGuardDir, installed: true, portable: true });
  assert.equal(noGuardCheck.ok, false);
  assert.ok(noGuardCheck.errors.some((e) => e.includes('22.13.0')));
});
