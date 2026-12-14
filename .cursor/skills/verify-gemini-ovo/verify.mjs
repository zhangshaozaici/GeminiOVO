#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

const root = resolve(import.meta.dirname, '../../..');
const cli = 'bin/gemini-ovo.mjs';
const { version } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const mode = process.argv[2] ?? 'all';
assert.ok(['all', 'doctor', 'catalog', 'offline', 'memory'].includes(mode) && process.argv.length <= 3,
  'Usage: node .cursor/skills/verify-gemini-ovo/verify.mjs [doctor|catalog|offline|memory|all]');
const id = randomUUID();
const proof = join(root, 'runtime-data', 'verify-mcp', id);
mkdirSync(proof, { recursive: true });
const home = mkdtempSync(join(tmpdir(), 'gemini-ovo-mcp-'));
const data = join(home, '.gemini-ovo');
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(path|systemroot|windir|comspec|lang)$/i.test(key))),
  HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, TMP: home, TEMP: home, TMPDIR: home,
  GEMINI_OVO_DAEMON_HOST: '127.0.0.1', GEMINI_OVO_NO_AUTOSTART: '1', GEMINI_OVO_PREWARM: '0',
  GEMINI_OVO_SECRET_PATH: join(data, 'daemon.key'), GEMINI_OVO_PROFILES_PATH: join(data, 'profiles.json'),
  GEMINI_OVO_MEMORY_DIR: join(data, 'memory'), GEMINI_OVO_TRACE_PATH: join(data, 'trace.ndjson'),
  GEMINI_OVO_METRICS_PATH: join(data, 'metrics.json'),
};
const record = (event, details) => appendFileSync(join(proof, 'events.ndjson'),
  JSON.stringify({ at: new Date().toISOString(), event, details }) + '\n');
const summary = { id, mode, version, node: process.version, instances: [], passed: [], cleaned: false };
const children = new Set();
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    summary.interrupted = signal;
    process.exitCode = 1;
    for (const child of children) child.kill('SIGTERM');
  });
}
const pass = (step) => { summary.passed.push(step); console.log('[verify:mcp] PASS', step); };

async function within(promise, label, ms = 15000) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Timeout: ' + label)), ms);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

function start(command, port) {
  assert.ok(!summary.interrupted, 'Run interrupted');
  const child = spawn(process.execPath, [cli, command], {
    cwd: root, env: { ...env, GEMINI_OVO_DAEMON_PORT: String(port) }, windowsHide: true,
  });
  children.add(child);
  child.on('error', err => record('process-error', err.message));
  child.stdin.on('error', err => record('stdin-error', err.message));
  child.once('close', (code, signal) => {
    children.delete(child);
    record('exit', { command, pid: child.pid, code, signal });
  });
  record('launch', { command, pid: child.pid, port });
  return child;
}

async function stopAll() {
  await Promise.all([...children].map(async child => {
    const closed = new Promise(resolveClose => child.once('close', resolveClose));
    child.kill('SIGTERM');
    try { await within(closed, 'stop child ' + child.pid, 4000); }
    catch { child.kill('SIGKILL'); await within(closed, 'reap child ' + child.pid, 3000); }
  }));
}

function lines(stream) {
  return createInterface({ input: stream, crlfDelay: Infinity })[Symbol.asyncIterator]();
}

async function launch() {
  const daemon = start('daemon', 0);
  daemon.stdout.resume();
  const port = await within(new Promise((ready, reject) => {
    const logs = createInterface({ input: daemon.stderr });
    logs.on('line', line => {
      record('daemon', line);
      const match = line.match(/Daemon listening on 127\.0\.0\.1:(\d+) \(pid=(\d+)\)/);
      if (!match) return;
      if (Number(match[2]) !== daemon.pid) reject(new Error('Unexpected daemon PID'));
      else ready(Number(match[1]));
    });
    logs.once('close', () => reject(new Error('Daemon exited before announcing its port')));
  }), 'daemon startup');
  const doctor = spawnSync(process.execPath, [cli, 'doctor', '--client', 'generic', '--no-lan', '--json'], {
    cwd: root, env: { ...env, GEMINI_OVO_DAEMON_PORT: String(port) }, windowsHide: true, encoding: 'utf8', timeout: 15000,
  });
  record('doctor --client generic --no-lan --json', { status: doctor.status, stdout: doctor.stdout, stderr: doctor.stderr });
  assert.equal(doctor.status, 0, doctor.error?.message ?? doctor.stderr);
  const report = JSON.parse(doctor.stdout);
  assert.ok(report.ok && report.checks.some(c => c.name === 'daemon_health' && c.status === 'ok'));
  assert.ok(existsSync(env.GEMINI_OVO_SECRET_PATH));
  const profiles = JSON.parse(readFileSync(env.GEMINI_OVO_PROFILES_PATH, 'utf8'));
  assert.deepEqual(profiles.profiles.local.owners, []);
  assert.equal(profiles.profiles.local.version, '1.20.1');
  assert.deepEqual(report.checks.filter(c => c.status !== 'ok').map(c => [c.name, c.status]), [
    ['profiles_config', 'warn'], ['client_registration', 'warn'],
  ]);
  assert.equal(report.ready, false);
  const health = await (await fetch('http://127.0.0.1:' + port + '/health', {
    redirect: 'error', signal: AbortSignal.timeout(3000),
  })).json();
  record('health', health);
  assert.ok(health.ready && health.daemon_instance_id);
  const bridge = start('bridge', port);
  bridge.stderr.setEncoding('utf8').on('data', chunk => record('bridge', chunk));
  const replies = lines(bridge.stdout);
  let seq = 0;
  async function rpcRaw(method, params = {}) {
    const frame = { jsonrpc: '2.0', method, params };
    if (!method.startsWith('notifications/')) frame.id = ++seq;
    record('request', frame);
    bridge.stdin.write(JSON.stringify(frame) + '\n');
    if (frame.id === undefined) return undefined;
    const { done, value } = await within(replies.next(), method);
    assert.ok(!done, 'Bridge closed during ' + method);
    const reply = JSON.parse(value);
    record('response', reply);
    assert.equal(reply.jsonrpc, '2.0');
    assert.equal(reply.id, frame.id);
    return reply;
  }
  async function rpc(method, params = {}) {
    const reply = await rpcRaw(method, params);
    if (reply === undefined) return;
    assert.ok(!reply.error, JSON.stringify(reply.error));
    return reply.result;
  }
  async function rpcError(method, params = {}, expectedCode = -32602) {
    const reply = await rpcRaw(method, params);
    assert.ok(reply?.error, `Expected JSON-RPC error for ${method} ${JSON.stringify(params)}`);
    assert.equal(reply.error.code, expectedCode);
    return reply.error;
  }
  async function tool(name, args = {}, expectedError) {
    const result = await rpc('tools/call', { name, arguments: args });
    const value = JSON.parse(result.content[0].text);
    assert.equal(Boolean(result.isError), Boolean(expectedError), JSON.stringify(value));
    if (expectedError) assert.equal(value.code, expectedError);
    return value;
  }
  const protocolVersion = '2025-03-26';
  const hello = await rpc('initialize', { protocolVersion, capabilities: {}, clientInfo: { name: 'verify-gemini-ovo', version } });
  assert.deepEqual(hello.serverInfo, { name: 'gemini-ovo', version });
  assert.equal(hello.protocolVersion, protocolVersion);
  await rpc('notifications/initialized');
  const status = await tool('status');
  assert.equal(status.state, 'offline');
  assert.equal(status.daemon_instance_id, health.daemon_instance_id);
  assert.ok(!summary.instances.some(i => i.instance === status.daemon_instance_id));
  summary.instances.push({ port, pid: daemon.pid, instance: status.daemon_instance_id });
  pass('doctor');
  return { rpc, rpcError, tool, hello };
}

async function catalog({ rpc, rpcError, hello, tool }) {
  assert.ok(hello.instructions.includes('gemini-ovo://playbooks/summary'));
  assert.ok(hello.instructions.includes('gemini-ovo://playbooks/<id>'));
  assert.ok(hello.instructions.includes('gemini-ovo://playbooks'));
  assert.equal(hello.instructions.includes('paramsSchema'), false);

  const { tools } = await rpc('tools/list');
  assert.equal(tools.length, 9);
  const script = tools.find(t => t.name === 'run_script');
  assert.ok(script?.inputSchema.required.includes('request_id') && tools.some(t => t.name === 'memory'));
  const statusTool = tools.find(t => t.name === 'status');
  assert.deepEqual(Object.keys(statusTool?.inputSchema?.properties ?? {}).sort(), ['capabilities', 'job_id', 'metrics', 'plan_id']);
  assert.equal(statusTool?.inputSchema?.additionalProperties, false);

  const { resources } = await rpc('resources/list');
  const fullUri = 'gemini-ovo://playbooks';
  const summaryUri = 'gemini-ovo://playbooks/summary';
  assert.ok(resources.some(r => r.uri === fullUri));
  assert.ok(resources.some(r => r.uri === summaryUri));
  const { resourceTemplates } = await rpc('resources/templates/list');
  assert.ok(resourceTemplates.some(tpl => tpl.uriTemplate === 'gemini-ovo://playbooks/{id}'));
  assert.ok(resourceTemplates.some(tpl => tpl.uriTemplate === 'gemini-ovo://guide?persona_ref={persona_ref}'));

  const bundledPersona = readFileSync(join(root, 'plugin/skills/play-minecraft/references/persona.md'), 'utf8').trim();
  const guideText = (await rpc('resources/read', { uri: 'gemini-ovo://guide' })).contents[0].text;
  assert.ok(guideText.includes(summaryUri) && guideText.includes('gemini-ovo://playbooks/<id>') && guideText.includes(fullUri));
  assert.ok(hello.instructions.includes(bundledPersona) && guideText.includes(bundledPersona));
  const personaRef = /gemini-ovo:\/\/guide\?persona_ref=([0-9a-f]{16})/.exec(hello.instructions)?.[1];
  assert.ok(personaRef, 'Missing session persona_ref in initialize instructions');
  const slimGuideUri = `gemini-ovo://guide?persona_ref=${personaRef}`;
  const slimGuideRes = await rpc('resources/read', { uri: slimGuideUri });
  assert.equal(slimGuideRes.contents[0].uri, slimGuideUri);
  const slimGuideText = slimGuideRes.contents[0].text;
  assert.equal(slimGuideText.includes(bundledPersona), false);
  assert.ok(Buffer.byteLength(slimGuideText, 'utf8') < Buffer.byteLength(guideText, 'utf8'));
  assert.match(slimGuideText, /bound owners?/i);
  assert.match(slimGuideText, /silent:\s*true/i);
  assert.match(slimGuideText, /effects:\s*"unknown"/i);
  const staleGuideText = (await rpc('resources/read', { uri: 'gemini-ovo://guide?persona_ref=0000000000000000' })).contents[0].text;
  assert.ok(staleGuideText.includes(bundledPersona), 'Stale persona_ref on guide must fall back to full persona');
  for (const badGuideParams of [
    { uri: 'gemini-ovo://guide?debug=1' },
    { uri: `gemini-ovo://guide?persona_ref=${personaRef}&extra=1` },
    { uri: 'gemini-ovo://guide/../playbooks' },
  ]) {
    await rpcError('resources/read', badGuideParams, -32602);
  }

  const baselineState = await tool('get_events', { wait_s: 0 });
  assert.match(baselineState.runtime_state, /^<runtime_state /);
  assert.doesNotMatch(baselineState.runtime_state, /base_rev=/);
  const deltaState = await tool('get_events', { wait_s: 0 });
  assert.match(deltaState.runtime_state, /base_rev=/);
  for (const text of [hello.instructions, guideText, slimGuideText]) {
    const recovery = /`(\w+)\((\{[^\n`]*"full_state"[^\n`]*\})\)`/.exec(text);
    assert.ok(recovery, 'Missing runnable JSON state-recovery example');
    assert.match(text, /last processed event cursor/i);
    assert.match(text, /unread owner messages/i);
    const args = JSON.parse(recovery[2]);
    assert.equal(recovery[1], 'get_events');
    assert.equal(args.wait_s, 0);
    assert.equal(args.full_state, true);
    const recovered = await tool(recovery[1], args);
    assert.match(recovered.runtime_state, /^<runtime_state /);
    assert.doesNotMatch(recovered.runtime_state, /base_rev=/);
    assert.equal(recovered.job_id, undefined);
  }
  await tool('status', { full_state: true }, 'BAD_ARGUMENT');
  const afterRecoveryStatus = await tool('status');
  assert.equal(afterRecoveryStatus.active_job, null);
  assert.equal(afterRecoveryStatus.queue_len, 0);

  const fullText = (await rpc('resources/read', { uri: fullUri })).contents[0].text;
  const full = JSON.parse(fullText);
  const ids = full.playbooks.map(p => p.id);
  assert.equal(ids.length, 8);
  assert.ok(ids.includes('travel') && ids.includes('gather'));
  assert.deepEqual([...ids].sort(), [...script.inputSchema.properties.playbook.enum].sort());

  const summaryText = (await rpc('resources/read', { uri: summaryUri })).contents[0].text;
  const summary = JSON.parse(summaryText);
  assert.equal(summary.api_version, full.api_version);
  assert.equal(summary.protocol_version, full.protocol_version);
  assert.deepEqual(summary.limits, full.limits);
  assert.equal(summary.detail_uri_template, 'gemini-ovo://playbooks/{id}');
  assert.equal(summary.full_catalog_uri, fullUri);
  assert.equal(summary.playbooks.length, full.playbooks.length);
  assert.ok(Buffer.byteLength(summaryText, 'utf8') < Buffer.byteLength(fullText, 'utf8') / 10);

  const fullById = new Map(full.playbooks.map(p => [p.id, p]));
  for (const entry of summary.playbooks) {
    assert.ok(resources.some(r => r.uri === entry.uri), `missing detail resource in resources/list: ${entry.uri}`);
    const expected = fullById.get(entry.id);
    assert.ok(expected);
    assert.deepEqual(entry, {
      id: expected.id,
      version: expected.version,
      stage: expected.stage,
      summary: expected.summary,
      uri: `gemini-ovo://playbooks/${expected.id}`,
    });
    const detailRes = await rpc('resources/read', { uri: entry.uri });
    assert.equal(detailRes.contents[0].uri, entry.uri);
    const detail = JSON.parse(detailRes.contents[0].text);
    assert.equal(detail.api_version, full.api_version);
    assert.equal(detail.protocol_version, full.protocol_version);
    assert.deepEqual(detail.limits, full.limits);
    assert.deepEqual(detail.playbook, expected);
  }

  for (const badParams of [
    {},
    { uri: 'gemini-ovo://playbooks/' },
    { uri: 'gemini-ovo://playbooks/nonexistent' },
    { uri: 'gemini-ovo://playbooks/../guide' },
    { uri: 'gemini-ovo://playbooks/gather/extra' },
    { uri: 'gemini-ovo://playbooks/gather?debug=1' },
    { uri: 'gemini-ovo://playbooks/__proto__' },
  ]) {
    await rpcError('resources/read', badParams, -32602);
  }

  const { prompts } = await rpc('prompts/list');
  assert.ok(prompts.some(p => p.name === 'build-base'));
  const playPromptDef = prompts.find(p => p.name === 'play-minecraft');
  assert.ok(playPromptDef?.arguments?.some(arg => arg.name === 'persona_ref' && arg.required === false));
  const fullPlayPrompt = (await rpc('prompts/get', { name: 'play-minecraft', arguments: { goal: 'build shelter' } })).messages[0].content.text;
  assert.ok(fullPlayPrompt.includes(bundledPersona));
  const slimPlayPrompt = (await rpc('prompts/get', { name: 'play-minecraft', arguments: { goal: 'build shelter', persona_ref: personaRef } })).messages[0].content.text;
  assert.equal(slimPlayPrompt.includes(bundledPersona), false);
  assert.ok(Buffer.byteLength(slimPlayPrompt, 'utf8') < Buffer.byteLength(fullPlayPrompt, 'utf8'));
  const stalePlayPrompt = (await rpc('prompts/get', { name: 'play-minecraft', arguments: { goal: 'build shelter', persona_ref: '0000000000000000' } })).messages[0].content.text;
  assert.ok(stalePlayPrompt.includes(bundledPersona));
  const plan = await rpc('prompts/get', { name: 'build-base', arguments: { style: 'villa' } });
  assert.match(plan.messages[0].content.text, /template: "villa"/);
  pass('catalog');
}

async function offline({ tool }) {
  const input = { playbook: 'travel', params: { intent: 'surface', route: 'safe' } };
  await tool('run_script', input, 'BAD_ARGUMENT');
  await tool('run_script', { ...input, request_id: id }, 'NOT_CONNECTED');
  const status = await tool('status');
  assert.equal(status.state, 'offline');
  assert.equal(status.daemon_instance_id, summary.instances[0].instance);
  assert.equal(status.active_job, null);
  assert.equal(status.queue_len, 0);
  pass('offline');
}

async function memory({ tool }) {
  const text = '回家前检查火把 ' + id;
  const query = { action: 'recall', scope: 'character', query: id };
  const recall = async call => (await call('memory', query)).character.lessons;
  assert.deepEqual(await recall(tool), []);
  const saved = await tool('memory', { action: 'remember', scope: 'character', id, text, kind: 'lesson' });
  assert.equal(saved.saved, true);
  const path = join(env.GEMINI_OVO_MEMORY_DIR, 'character', 'local.json');
  const until = Date.now() + 5000;
  let entry;
  do {
    if (existsSync(path)) {
      const disk = JSON.parse(readFileSync(path, 'utf8'));
      entry = disk.lessons.find(item => item.id === id);
      if (entry) break;
    }
    await delay(50);
  } while (Date.now() < until);
  record('character/local.json', entry);
  assert.equal(entry?.text, text);
  await stopAll();
  const restarted = await launch();
  const lessons = await recall(restarted.tool);
  assert.equal(lessons.length, 1);
  assert.equal(lessons[0].id, id);
  assert.equal(lessons[0].text, text);
  pass('memory');
}

console.log('[verify:mcp] Evidence:', proof);
try {
  const session = await launch();
  for (const check of [catalog, offline, memory]) {
    if (mode === 'all' || mode === check.name) await check(session);
  }
} catch (err) {
  summary.error = err.stack;
  process.exitCode = 1;
  console.error(err);
} finally {
  try {
    await stopAll();
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
    summary.cleaned = !existsSync(home) && !children.size;
    assert.ok(summary.cleaned);
  } catch (err) {
    summary.cleanupError = err.message;
    process.exitCode = 1;
    console.error(err);
  }
  summary.ok = !process.exitCode && summary.cleaned;
  writeFileSync(join(proof, 'summary.json'), JSON.stringify(summary, null, 2) + '\n');
  if (summary.ok) console.log('[verify:mcp] PASS cleanup');
}
