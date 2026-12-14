import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StdioMcpBridge } from '../../dist/bridge/index.js';
import { GUIDE_RESOURCE } from '../../dist/bridge/stdio-mcp-bridge.js';
import { DaemonCore, DEFAULT_LOCAL_PROFILE, PrivateHttpServer } from '../../dist/daemon/index.js';
import { OwnerRegistry, CommandPolicy } from '../../dist/policy/index.js';
import { FakeBodyAdapter } from '../../dist-test/fake-body-adapter.js';
import {
  buildMcpEntry,
  installPortableSkill,
  mergeCodexTomlConfig,
  mergeJsonMcpConfig,
  notifyRunningDaemonReload,
  renderClientSnippet,
  updateProfileConfig,
} from '../../scripts/setup-agent.mjs';
import { runDoctor } from '../../scripts/doctor.mjs';

const makeTempDir = (t, prefix) =>
  mkdtemp(join(tmpdir(), prefix)).then((d) => (t.after(() => rm(d, { recursive: true, force: true })), d));

function createInMemoryBridge() {
  let receive;
  let id = 0;
  const sent = [];
  const bridge = new StdioMcpBridge({
    client: { call: async () => ({}), metrics: async () => ({}) },
  }).start({
    listen: (fn) => {
      receive = fn;
    },
    send: (line) => {
      sent.push(JSON.parse(line));
    },
    onClose: () => {},
    close: () => {},
  });
  const rpc = async (method, params = {}) => {
    const reqId = ++id;
    await receive(JSON.stringify({ jsonrpc: '2.0', id: reqId, method, params }));
    return sent.find((m) => m.id === reqId);
  };
  const init = async () => {
    const r = await rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } });
    await receive(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }));
    return r;
  };
  return { bridge, rpc, init };
}

test('MCP initialize exposes instructions, gemini-ovo://guide resource, and prompts/list + prompts/get', async (t) => {
  const rig = createInMemoryBridge();
  const initRes = await rig.init();
  const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  assert.equal(initRes.result.serverInfo.version, pkg.version);
  assert.ok(typeof initRes.result.instructions === 'string' && initRes.result.instructions.includes('gemini-ovo://guide'));
  assert.deepEqual(initRes.result.capabilities.prompts, {});

  const resList = await rig.rpc('resources/list');
  assert.ok(resList.result.resources.some((r) => r.uri === GUIDE_RESOURCE.uri));

  const guide = await rig.rpc('resources/read', { uri: GUIDE_RESOURCE.uri });
  const guideText = guide.result.contents[0].text;
  assert.match(guideText, /GeminiOVO Companion Driving Guide/);
  const personaRefMatch = /gemini-ovo:\/\/guide\?persona_ref=([0-9a-f]{16})/.exec(initRes.result.instructions);
  assert.ok(personaRefMatch, 'initialize must expose a session persona_ref for opt-in reuse');
  const slimGuide = await rig.rpc('resources/read', { uri: `gemini-ovo://guide?persona_ref=${personaRefMatch[1]}` });
  const slimGuideText = slimGuide.result.contents[0].text;
  assert.match(slimGuideText, /GeminiOVO Companion Driving Guide/);
  assert.ok(Buffer.byteLength(slimGuideText, 'utf8') < Buffer.byteLength(guideText, 'utf8'), 'opt-in slim guide must be smaller than full guide');
  const core = new DaemonCore({ body: new FakeBodyAdapter(), desktopCompact: true, tracePath: null, metricsPath: null, memoryDir: null });
  t.after(() => core.close());
  await core.call('connect', { profile: 'local' });
  const baseline = await core.call('get_events', { wait_s: 0 });
  const rev = Number(/\brev="(\d+)"/.exec(baseline.runtime_state)[1]);
  const opts = { stateAck: { epoch: core.epoch, rev, anchor_rev: rev } };
  assert.match((await core.call('get_events', { wait_s: 0 }, opts)).runtime_state, /base_rev=/);
  for (const text of [guideText, slimGuideText, initRes.result.instructions]) {
    const recovery = /`(\w+)\((\{[^\n`]*"full_state"[^\n`]*\})\)`/.exec(text);
    assert.ok(recovery, 'Publish a runnable JSON recovery example');
    assert.match(text, /last processed event cursor/i, 'Guidance must instruct preserving the last processed event cursor');
    assert.match(text, /do not reset to `0`/i, 'Guidance must warn against resetting after to 0');
    assert.match(text, /unread owner messages/i, 'Guidance must warn against skipping unread owner messages');
    const args = JSON.parse(recovery[2]);
    assert.equal(recovery[1], 'get_events');
    assert.equal(args.wait_s, 0);
    assert.equal(args.full_state, true);
    const jobsBefore = core.jobs.size;
    const recovered = await core.call(recovery[1], args, opts);
    assert.match(recovered.runtime_state, /^<runtime_state /);
    assert.doesNotMatch(recovered.runtime_state, /base_rev=/);
    assert.equal(recovered.job_id, undefined);
    assert.equal(core.jobs.size, jobsBefore);
    assert.equal(core.active, null);
  }
  const toolsList = await rig.rpc('tools/list');
  const statusTool = toolsList.result.tools.find((tool) => tool.name === 'status');
  assert.deepEqual(Object.keys(statusTool.inputSchema.properties).sort(), ['capabilities', 'job_id', 'metrics', 'plan_id']);
  assert.equal(statusTool.inputSchema.additionalProperties, false);
  await assert.rejects(core.call('status', { full_state: true }), { code: 'BAD_ARGUMENT' });
  await assert.rejects(core.call('status', { state_rev: 1 }), { code: 'BAD_ARGUMENT' });
  assert.match(guideText, /GEMINI_OVO_DAEMON_PORT/);

  const promptsList = await rig.rpc('prompts/list');
  const names = promptsList.result.prompts.map((p) => p.name);
  assert.ok(names.includes('play-minecraft') && names.includes('mine-and-craft') && names.includes('build-base'));

  const rendered = await rig.rpc('prompts/get', { name: 'build-base', arguments: { style: 'villa' } });
  assert.match(rendered.result.messages[0].content.text, /template: "villa"/);

  const badPrompt = await rig.rpc('prompts/get', { name: 'no-such-prompt' });
  assert.equal(badPrompt.error.code, -32602);
});

test('DEFAULT_LOCAL_PROFILE has empty owners and connect() returns non-blocking setup_hint until owners reload', async (t) => {
  assert.deepEqual(DEFAULT_LOCAL_PROFILE.owners, []);
  const body = new FakeBodyAdapter();
  const profileMap = new Map([['local', { ...DEFAULT_LOCAL_PROFILE, name: 'local', owners: [] }]]);
  const core = new DaemonCore({
    body,
    owners: new OwnerRegistry({ owners: [] }),
    commandPolicy: new CommandPolicy({ cheatShortcuts: false }),
    profiles: ['local'],
    profileMeta: profileMap,
    tracePath: null,
  });
  t.after(async () => {
    await core.close();
  });

  const connRes = await core.call('connect', { profile: 'local' }, { client: 'agent-a' });
  assert.equal(connRes.state, 'ready');
  assert.match(connRes.setup_hint, /npm run setup -- --owner/);

  const updatedMap = new Map([['local', { ...DEFAULT_LOCAL_PROFILE, name: 'local', owners: ['Alex'] }]]);
  const refreshed = core.refreshProfiles({
    profiles: updatedMap,
    activeServices: {
      owners: new OwnerRegistry({ owners: ['Alex'] }),
      commandPolicy: new CommandPolicy({ cheatShortcuts: false }),
    },
    reconnectRequired: false,
  });
  assert.equal(refreshed.ok, true);
  assert.equal(refreshed.active_owners_count, 1);
  assert.equal(core.owners.isOwner({ name: 'Alex' }), true);

  const connRes2 = await core.call('connect', { profile: 'local' }, { client: 'agent-a' });
  assert.equal(connRes2.setup_hint, undefined);
});

test('POST /reload-profiles authenticates via HMAC challenge and notifies live Daemon from setup-agent', async (t) => {
  const dir = await makeTempDir(t, 'gemini-ovo-reload-');
  const secretPath = join(dir, 'daemon.key');
  const secret = 'a'.repeat(64);
  await writeFile(secretPath, secret + '\n', 'utf8');

  const body = new FakeBodyAdapter();
  const core = new DaemonCore({ body, owners: new OwnerRegistry({ owners: [] }), tracePath: null });
  let reloadCalls = 0;
  const server = new PrivateHttpServer({
    core,
    secret,
    port: 0,
    onReloadProfiles: () => {
      reloadCalls++;
      return core.refreshProfiles({
        profiles: new Map([['local', { ...DEFAULT_LOCAL_PROFILE, name: 'local', owners: ['Steve'] }]]),
        activeServices: {
          owners: new OwnerRegistry({ owners: ['Steve'] }),
          commandPolicy: new CommandPolicy({ cheatShortcuts: false }),
        },
        reconnectRequired: false,
      });
    },
  });
  await server.listen();
  t.after(async () => {
    await server.close();
    await core.close();
  });

  const notify = await notifyRunningDaemonReload({
    host: '::ffff:127.0.0.1',
    port: server.port,
    secretPath,
  });
  assert.equal(notify.reloaded, true, JSON.stringify(notify));
  assert.equal(reloadCalls, 1);
  assert.equal(notify.result.active_owners_count, 1);
  assert.equal(core.owners.isOwner({ name: 'Steve' }), true);

  const nonLoopback = await notifyRunningDaemonReload({ host: '192.168.1.50', port: server.port, secretPath });
  assert.equal(nonLoopback.reloaded, false);
  assert.equal(nonLoopback.reason, 'invalid_host');

  const wrongSecretPath = join(dir, 'wrong.key');
  await writeFile(wrongSecretPath, 'b'.repeat(64) + '\n', 'utf8');
  const badAuth = await notifyRunningDaemonReload({ host: server.host, port: server.port, secretPath: wrongSecretPath });
  assert.equal(badAuth.reloaded, false);
  assert.equal(badAuth.reason, 'server_auth_failed');

  // Replay and bad-proof negative security assertions on POST /reload-profiles
  const cNonce = '1'.repeat(64);
  const ch = await (await fetch(`${server.url}/challenge`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ protocol_version: '1.0.0', api_version: '2.0.0', client_nonce: cNonce }),
  })).json();
  const badProofRes = await fetch(`${server.url}/reload-profiles`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      protocol_version: '1.0.0',
      api_version: '2.0.0',
      client_nonce: cNonce,
      server_nonce: ch.server_nonce,
      proof: '0'.repeat(64),
    }),
  });
  assert.equal(badProofRes.status, 403);
  const replayRes = await fetch(`${server.url}/reload-profiles`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      protocol_version: '1.0.0',
      api_version: '2.0.0',
      client_nonce: cNonce,
      server_nonce: ch.server_nonce,
      proof: server.proof('client', cNonce, ch.server_nonce),
    }),
  });
  assert.equal(replayRes.status, 403);
});

test('beforeConnect allows connecting a newly added profile without prior restart', async (t) => {
  const body = new FakeBodyAdapter();
  const profileMap = new Map([['local', { ...DEFAULT_LOCAL_PROFILE, name: 'local', owners: ['Alex'] }]]);
  const core = new DaemonCore({
    body,
    owners: new OwnerRegistry({ owners: ['Alex'] }),
    profiles: ['local'],
    profileMeta: profileMap,
    beforeConnect: async (requested) => {
      if (requested === 'survival') {
        const next = new Map(profileMap);
        next.set('survival', { ...DEFAULT_LOCAL_PROFILE, name: 'survival', owners: ['Alex'] });
        core.refreshProfiles({
          profiles: next,
          activeServices: { owners: new OwnerRegistry({ owners: ['Alex'] }), commandPolicy: new CommandPolicy({ cheatShortcuts: false }) },
        });
      }
    },
    tracePath: null,
  });
  t.after(async () => {
    await core.close();
  });

  const res = await core.call('connect', { profile: 'survival' }, { client: 'agent-b' });
  assert.equal(res.state, 'ready');
  assert.equal(res.profile, 'survival');
  assert.equal(res.setup_hint, undefined);
});

test('setup-agent merges profiles/JSON/TOML safely with backups, installs portable skill, and doctor validates temp setup', async (t) => {
  const dir = await makeTempDir(t, 'gemini-ovo-setup-');
  const profilesPath = join(dir, 'profiles.json');
  await writeFile(
    profilesPath,
    JSON.stringify({
      schemaVersion: 1,
      defaultProfile: 'local',
      profiles: { local: { ...DEFAULT_LOCAL_PROFILE, customUserNote: 'keep-me' } },
    }),
    'utf8',
  );

  const updated = await updateProfileConfig({
    profilesPath,
    owner: 'Alex,Sam',
    host: 'play.example.com',
  });
  assert.deepEqual(updated.profile.owners, ['Alex', 'Sam']);
  assert.equal(updated.profile.port, 25565);
  assert.equal(updated.profile.customUserNote, 'keep-me');
  assert.ok(updated.notices.length >= 1);

  const entry = buildMcpEntry({ nodePath: 'C:\\Program Files\\nodejs\\node.exe', bridgeEntry: 'D:\\repo\\dist\\bridge\\cli.js' });
  const jsonCfg = join(dir, 'claude.json');
  await writeFile(jsonCfg, JSON.stringify({ theme: 'dark', mcpServers: { existing: { command: 'echo' } } }), 'utf8');
  const jsonRes = await mergeJsonMcpConfig({ filePath: jsonCfg, entry });
  assert.ok(jsonRes.backupPath && existsSync(jsonRes.backupPath));
  const parsedJson = JSON.parse(await readFile(jsonCfg, 'utf8'));
  assert.equal(parsedJson.theme, 'dark');
  assert.deepEqual(parsedJson.mcpServers.existing, { command: 'echo' });
  assert.equal(parsedJson.mcpServers['gemini-ovo'].command, entry.command);

  const tomlCfg = join(dir, 'config.toml');
  await writeFile(tomlCfg, 'model = "gpt-5"\n\n  [mcp_servers."gemini-ovo"]\ncommand = "old"\n  [other]\nkey = 1\n', 'utf8');
  const tomlRes = await mergeCodexTomlConfig({ filePath: tomlCfg, entry });
  assert.ok(tomlRes.backupPath && existsSync(tomlRes.backupPath));
  const tomlText = await readFile(tomlCfg, 'utf8');
  assert.match(tomlText, /model = "gpt-5"/);
  assert.match(tomlText, /\[other\]\s+key = 1/);
  assert.doesNotMatch(tomlText, /command = "old"/);
  assert.match(tomlText, /\[mcp_servers\.gemini-ovo\.env\]/);
  assert.match(renderClientSnippet({ client: 'codex', entry }), /codex mcp add gemini-ovo/);

  const skillTarget = join(dir, 'skills');
  const skillRes = await installPortableSkill({ targetDir: skillTarget });
  assert.ok(existsSync(join(skillRes.skillPath, 'SKILL.md')));
  assert.ok(existsSync(join(skillRes.skillPath, 'references', 'playbooks-index.md')));
  assert.equal(await readFile(join(skillRes.skillPath, 'references', 'persona.md'), 'utf8'),
    await readFile(new URL('../../plugin/skills/play-minecraft/references/persona.md', import.meta.url), 'utf8'));

  const docReport = await runDoctor({
    profilesPath,
    secretPath: join(dir, 'missing.key'),
    port: 1,
    probeLan: false,
    homeDir: dir,
    env: {},
  });
  assert.equal(docReport.ok, true);
  assert.equal(docReport.checks.find((c) => c.name === 'profiles_config')?.status, 'ok');

  // Offline fixed numeric port must report warn (not false-positive ok)
  const offlineProfiles = join(dir, 'offline-profiles.json');
  await writeFile(
    offlineProfiles,
    JSON.stringify({
      schemaVersion: 1,
      defaultProfile: 'local',
      profiles: { local: { ...DEFAULT_LOCAL_PROFILE, host: '127.0.0.1', port: 1, owners: ['Alex'] } },
    }),
    'utf8',
  );
  const offlineDoc = await runDoctor({
    profilesPath: offlineProfiles,
    secretPath: join(dir, 'missing.key'),
    port: 1,
    probeLan: true,
    homeDir: dir,
    env: {},
  });
  assert.equal(offlineDoc.checks.find((c) => c.name === 'minecraft_server')?.status, 'warn');
});
