import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { parse } from 'smol-toml';
import { isSupportedNodeVersion, NODE_RANGE } from '../../bin/runtime.mjs';

const root = resolve(import.meta.dirname, '../..');
const cli = join(root, 'bin/gemini-ovo.mjs');
const read = path => readFileSync(path, 'utf8');
const json = path => JSON.parse(read(path));

async function fresh(t) {
  const listener = createServer();
  await new Promise((resolve, reject) => listener.once('error', reject).listen(0, '127.0.0.1', resolve));
  const { port } = listener.address();
  await new Promise(resolve => listener.close(resolve));
  const home = mkdtempSync(join(tmpdir(), 'ovo fresh 用户 '));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(path|systemroot|windir|comspec|lang)$/i.test(key))),
    HOME: home, USERPROFILE: home, CODEX_HOME: join(home, 'codex home'), APPDATA: home,
    LOCALAPPDATA: home, TMP: home, TEMP: home, GEMINI_OVO_DAEMON_PORT: String(port),
  };
  const invoke = (...args) => {
    const r = spawnSync(process.execPath, [cli, ...args], {
      cwd: home, env, windowsHide: true, timeout: 20000, encoding: 'utf8',
    });
    assert.ifError(r.error);
    return r;
  };
  const run = (...args) => {
    const r = invoke(...args);
    assert.equal(r.status, 0, r.stderr || r.stdout);
    return r.stdout;
  };
  return { home, env, invoke, run, profiles: join(home, '.gemini-ovo/profiles.json'), toml: join(env.CODEX_HOME, 'config.toml') };
}

test('CLI uses the published Windows-tested Node floors', () => {
  assert.equal(NODE_RANGE, json(join(root, 'package.json')).engines.node);
  for (const v of ['22.13.0', '22.16.0', '23.0.0', '24.0.0', 'invalid']) assert.equal(isSupportedNodeVersion(v), false, v);
  for (const v of ['22.17.0', '22.24.0', '24.4.0', '24.15.0']) assert.equal(isSupportedNodeVersion(v), true, v);
});

test('headless setup requires explicit action and --print cannot modify profiles, clients or skills', async t => {
  const { home, run, invoke, profiles, toml } = await fresh(t);
  const empty = invoke('setup');
  assert.equal(empty.status, 1);
  assert.match(empty.stderr, /Non-interactive.*--client.*--apply/);
  const preview = run('setup', '--client', 'codex', '--owner', 'Alex', '--print', '--install-skill', join(home, 'skills'));
  assert.match(preview, /mcp_servers\.gemini-ovo/);
  assert.equal(invoke('setup', '--owner', 'Alex', '--client', 'cursor', '--print', '--apply').status, 1);
  assert.equal(invoke('setup', '--client', 'generic', '--apply', '--owner', 'Alex').status, 1);
  assert.equal(invoke('setup', '--owner', '--apply').status, 1);
  assert.equal(existsSync(toml), false);
  assert.equal(existsSync(profiles), false);
  assert.equal(existsSync(join(home, 'skills')), false);
  assert.equal(existsSync(join(home, '.cursor/mcp.json')), false);
  const report = JSON.parse(run('doctor', '--no-lan', '--json'));
  assert.equal(report.ready, false);
  assert.ok(report.checks.some(c => c.name === 'profiles_config' && c.status === 'warn'));
  assert.ok(report.checks.some(c => c.name === 'client_registration' && c.status === 'warn'));
});

test('Codex registration is distinct from client detection, preserves settings and launches the actual bridge', async t => {
  const { env, home, toml, invoke, run, profiles } = await fresh(t);
  mkdirSync(env.CODEX_HOME);
  const old = '# keep this comment\n[mcp_servers.other]\ncommand = "example"\n';
  writeFileSync(toml, old);
  const check = () => invoke('doctor', '--client', 'codex', '--no-lan', '--json');
  assert.equal(check().status, 1);
  const custom = join(home, 'profile 档案.json');
  const setup = () => run('setup', '--owner', 'Alex', '--client', 'codex', '--apply', '--profiles-path', custom);
  setup();
  const installed = read(toml);
  setup();
  assert.equal(read(toml), installed);
  assert.equal(read(toml + '.bak'), old);
  assert.ok(installed.startsWith(old));
  assert.ok(existsSync(join(env.CODEX_HOME, 'skills/play-minecraft/references/persona.md')));
  assert.equal(existsSync(profiles), false);
  const entry = parse(installed).mcp_servers['gemini-ovo'];
  assert.equal(entry.env.GEMINI_OVO_PROFILES_PATH, custom);
  const result = check();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).ready, true, result.stdout);
  const child = spawnSync(entry.command, entry.args, {
    cwd: home, encoding: 'utf8', windowsHide: true, timeout: 15000,
    env: { ...env, ...entry.env, GEMINI_OVO_NO_AUTOSTART: '1' },
    input: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }) + '\n',
  });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(JSON.parse(child.stdout).result.serverInfo.version, json(join(root, 'package.json')).version);
  writeFileSync(toml, installed.replace('[mcp_servers.gemini-ovo]', '[mcp_servers.gemini-ovo]\nenabled = false'));
  assert.equal(check().status, 1);
  writeFileSync(toml, '[broken');
  const bad = invoke('setup', '--client', 'codex', '--apply', '--owner', 'Bob');
  assert.equal(bad.status, 1);
  assert.equal(read(toml), '[broken');
  assert.equal(existsSync(profiles), false);
});

test('profile changes retain other owners, custom fields and a recoverable backup', async t => {
  const { run, invoke, profiles } = await fresh(t);
  run('setup', '--owner', 'Alex,Sam');
  const saved = json(profiles);
  saved.profiles.local.owners[0] = { name: 'Alex', uuid: '11111111-1111-4111-8111-111111111111' };
  saved.profiles.local.note = 'keep';
  writeFileSync(profiles, JSON.stringify(saved, null, 2) + '\n');
  const original = read(profiles);
  run('setup', '--owner', 'Alex');
  assert.equal(read(profiles), original);
  assert.equal(invoke('setup', '--owner', 'NewOwner').status, 1);
  assert.equal(read(profiles), original);
  run('setup', '--owner', 'NewOwner', '--replace-owners');
  assert.equal(read(profiles + '.bak'), original);
  assert.deepEqual(json(profiles).profiles.local.owners, ['NewOwner']);
  assert.equal(json(profiles).profiles.local.note, 'keep');
});

test('Cursor smoke test verifies changed profile path, stale registration and missing config without probing a world', async t => {
  const { home, run, invoke } = await fresh(t);
  const custom = join(home, 'custom.json');
  const file = join(home, '.cursor/mcp.json');
  const install = () => run('setup', '--client', 'cursor', '--owner', 'Alex', '--apply', '--profiles-path', custom);
  const check = () => invoke('doctor', '--client', 'cursor', '--no-lan', '--json');
  mkdirSync(join(home, '.cursor'));
  const old = '{"mcpServers":{"other":{"command":"test"}}}';
  writeFileSync(file, old);
  install();
  install();
  assert.equal(read(file + '.bak'), old);
  const config = json(file);
  assert.equal(config.mcpServers.other.command, 'test');
  assert.equal(config.mcpServers['gemini-ovo'].env.GEMINI_OVO_PROFILES_PATH, custom);
  const report = JSON.parse(check().stdout);
  assert.equal(report.ready, true, JSON.stringify(report.checks));
  config.mcpServers['gemini-ovo'].args[0] = join(home, 'moved.js');
  writeFileSync(file, JSON.stringify(config));
  assert.equal(check().status, 1);
  assert.equal(invoke('doctor', '--client', 'unknown', '--no-lan').status, 1);
});
