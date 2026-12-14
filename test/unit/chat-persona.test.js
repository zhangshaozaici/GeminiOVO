import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../../dist/bridge/cli.js', import.meta.url));
const bundled = readFileSync(new URL('../../plugin/skills/play-minecraft/references/persona.md', import.meta.url), 'utf8').trim();

// Run the packaged Bridge from outside the checkout, without a live game or the user's profile.
function runBridgeFrames(t, frames, { override, home: existingHome } = {}) {
  const home = existingHome ?? mkdtempSync(join(tmpdir(), 'gemini-ovo-persona-'));
  if (!existingHome) t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = join(home, '.gemini-ovo');
  mkdirSync(dir, { recursive: true });
  if (override !== undefined) writeFileSync(join(dir, 'persona.md'), override);
  const run = spawnSync(process.execPath, [cli], {
    cwd: home, windowsHide: true, encoding: 'utf8', timeout: 10000,
    env: { ...process.env, HOME: home, USERPROFILE: home, GEMINI_OVO_NO_AUTOSTART: '1',
      GEMINI_OVO_SECRET_PATH: join(dir, 'daemon.key') },
    input: frames.map(frame => JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n').join(''),
  });
  assert.equal(run.status, 0, run.error?.message ?? run.stderr);
  const replies = new Map(run.stdout.trim().split(/\r?\n/).map(line => {
    const parsed = JSON.parse(line);
    return [parsed.id, parsed];
  }));
  return { home, replies, stderr: run.stderr };
}

function readSession(t, override) {
  const frames = [
    { id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } },
    { method: 'notifications/initialized' },
    { id: 2, method: 'resources/read', params: { uri: 'gemini-ovo://guide' } },
    { id: 3, method: 'prompts/get', params: { name: 'play-minecraft', arguments: { goal: '盖一间小屋' } } },
  ];
  const { replies } = runBridgeFrames(t, frames, { override });
  for (const id of [1, 2, 3]) assert.equal(replies.get(id).error, undefined);
  return [
    replies.get(1).result.instructions,
    replies.get(2).result.contents[0].text,
    replies.get(3).result.messages[0].content.text,
  ];
}

function extractPersonaRef(text) {
  const match = /gemini-ovo:\/\/guide\?persona_ref=([0-9a-f]{16})/.exec(text);
  return match ? match[1] : null;
}

function assertCoreSafetyRules(text, label) {
  assert.match(text, /bound owners?/i, `${label}: missing bound-owner rule`);
  assert.match(text, /silent:\s*true/i, `${label}: missing silent: true rule`);
  assert.match(text, /stop requests?/i, `${label}: missing stop rule`);
  assert.match(text, /effects:\s*"unknown"/i, `${label}: missing unknown-write rule`);
  assert.match(text, /Minecraft chat via `say`/i, `${label}: missing game-only say scope`);
  assert.match(text, /never outside the game/i, `${label}: missing outside-game prohibition`);
}

test('Bridge sends the bundled chat persona in initialize, guide and play-minecraft', t => {
  const session = readSession(t);
  for (const text of session) assert.ok(text.includes(bundled), 'missing default persona');
  assert.match(session[2], /盖一间小屋/);
});

test('a local persona replaces the default without replacing owner or receipt rules', t => {
  const custom = '你是寡言的园丁。称呼玩家为邻居。';
  const session = readSession(t, '\uFEFF' + custom + '\n');
  for (const text of session) {
    assert.ok(text.includes(custom));
    assert.ok(!text.includes(bundled));
  }
  assert.match(session[0], /only obey bound owners/);
  assert.match(session[0], /effects: "unknown"/);
  assert.match(session[2], /盖一间小屋/);
});

test('blank, oversized, malformed or non-file local personas fall back to the bundled file', t => {
  const badCases = [
    { input: ' \n', sentinel: null },
    { input: 'SECRET_OVERSIZED_' + '字'.repeat(1400), sentinel: 'SECRET_OVERSIZED_' },
    { input: Buffer.from([0xff, 0xfe, 0xff]), sentinel: null },
    { isDirectory: true, sentinel: null },
  ];
  for (const { input, isDirectory, sentinel } of badCases) {
    const home = mkdtempSync(join(tmpdir(), 'gemini-ovo-bad-persona-'));
    t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
    const dir = join(home, '.gemini-ovo');
    mkdirSync(dir, { recursive: true });
    if (isDirectory) mkdirSync(join(dir, 'persona.md'));
    else writeFileSync(join(dir, 'persona.md'), input);
    const frames = [
      { id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } },
      { method: 'notifications/initialized' },
      { id: 2, method: 'resources/read', params: { uri: 'gemini-ovo://guide' } },
      { id: 3, method: 'prompts/get', params: { name: 'play-minecraft', arguments: { goal: '盖一间小屋' } } },
    ];
    const { replies, stderr } = runBridgeFrames(t, frames, { home });
    assert.match(stderr, /"event":"invalid_persona","fallback":"bundled"/);
    if (sentinel) assert.ok(!stderr.includes(sentinel), 'stderr must not leak invalid persona text');
    const texts = [
      replies.get(1).result.instructions,
      replies.get(2).result.contents[0].text,
      replies.get(3).result.messages[0].content.text,
    ];
    for (const text of texts) {
      assert.ok(text.includes(bundled), 'fallback must restore bundled persona across all default entries');
      assertCoreSafetyRules(text, 'fallback-default');
    }
  }
});

test('opt-in persona_ref reuses active persona in guide and play-minecraft while defaults stay full', t => {
  const custom = '你是冷静的测绘师。只用短句汇报坐标与进度，称呼玩家为领航员。'.repeat(6);
  for (const [label, override, activeVoice] of [
    ['bundled', undefined, bundled],
    ['local', custom, custom],
  ]) {
    // First pass: initialize + discovery to obtain session-scoped persona_ref from a live stdio Bridge.
    // Run inside one interactive session by inspecting initialize + templates + prompts + full/slim calls.
    const home = mkdtempSync(join(tmpdir(), 'gemini-ovo-reuse-'));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const dir = join(home, '.gemini-ovo');
    mkdirSync(dir, { recursive: true });
    if (override !== undefined) writeFileSync(join(dir, 'persona.md'), override);

    // Confirm templates/list and prompts/list advertise the opt-in reuse contract.
    const probe = runBridgeFrames(t, [
      { id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } },
      { method: 'notifications/initialized' },
      { id: 2, method: 'resources/templates/list', params: {} },
      { id: 3, method: 'prompts/list', params: {} },
      { id: 4, method: 'resources/read', params: { uri: 'gemini-ovo://guide' } },
    ], { home });
    const initText = probe.replies.get(1).result.instructions;
    const refFromInit = extractPersonaRef(initText);
    assert.ok(refFromInit, `${label}: initialize must expose session persona_ref`);
    assert.equal(extractPersonaRef(probe.replies.get(4).result.contents[0].text), refFromInit, `${label}: guide must expose matching persona_ref`);
    assert.ok(
      probe.replies.get(2).result.resourceTemplates.some(tpl => tpl.uriTemplate === 'gemini-ovo://guide?persona_ref={persona_ref}'),
      `${label}: resources/templates/list must advertise guide persona reuse template`,
    );
    const playPrompt = probe.replies.get(3).result.prompts.find(p => p.name === 'play-minecraft');
    assert.ok(
      playPrompt.arguments.some(arg => arg.name === 'persona_ref' && arg.required === false),
      `${label}: play-minecraft prompt must advertise optional persona_ref argument`,
    );

    // Cross-session protection: refFromInit came from the previous Bridge process, so a brand-new Bridge must reject reuse and fall back to full persona.
    const crossSession = runBridgeFrames(t, [
      { id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } },
      { method: 'notifications/initialized' },
      { id: 2, method: 'resources/read', params: { uri: `gemini-ovo://guide?persona_ref=${refFromInit}` } },
      { id: 3, method: 'prompts/get', params: { name: 'play-minecraft', arguments: { goal: '搭桥', persona_ref: refFromInit } } },
    ], { home });
    const refSession2 = extractPersonaRef(crossSession.replies.get(1).result.instructions);
    assert.ok(refSession2 && refSession2 !== refFromInit, `${label}: new Bridge session must rotate persona_ref`);
    assert.ok(crossSession.replies.get(2).result.contents[0].text.includes(activeVoice), `${label}: cross-session ref on guide must fall back to full persona`);
    assert.ok(crossSession.replies.get(3).result.messages[0].content.text.includes(activeVoice), `${label}: cross-session ref on play-minecraft must fall back to full persona`);
  }
});

test('real interactive StdioMcpBridge session supports same-session slim reuse, stale/empty fallback, invalid URI errors, and non-game isolation', async t => {
  const { spawn } = await import('node:child_process');
  const { createInterface } = await import('node:readline');
  const home = mkdtempSync(join(tmpdir(), 'gemini-ovo-live-persona-'));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
  const dir = join(home, '.gemini-ovo');
  mkdirSync(dir, { recursive: true });
  const custom = 'SYNTHETIC_PERSONA_MARKER: 你是沉稳的木匠，只在方块世界里简洁汇报材料与进度。'.repeat(5);
  writeFileSync(join(dir, 'persona.md'), custom, 'utf8');

  const child = spawn(process.execPath, [cli], {
    cwd: home,
    windowsHide: true,
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      GEMINI_OVO_NO_AUTOSTART: '1',
      GEMINI_OVO_SECRET_PATH: join(dir, 'daemon.key'),
    },
  });
  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const iter = rl[Symbol.asyncIterator]();
  t.after(async () => {
    rl.close();
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await new Promise(resolve => child.once('close', resolve));
    }
  });
  let seq = 0;
  const rpc = async (method, params = {}) => {
    const id = ++seq;
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    const { done, value } = await iter.next();
    assert.ok(!done, `bridge closed during ${method}`);
    const parsed = JSON.parse(value);
    assert.equal(parsed.id, id);
    return parsed;
  };

  const initReply = await rpc('initialize', { protocolVersion: '2025-03-26' });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  const initText = initReply.result.instructions;
  assert.ok(initText.includes(custom));
  const ref = extractPersonaRef(initText);
  assert.ok(ref, 'initialize must expose persona_ref');

  // Default guide and play-minecraft remain full even after initialize in the same session.
  const fullGuide = (await rpc('resources/read', { uri: 'gemini-ovo://guide' })).result.contents[0].text;
  const fullPrompt = (await rpc('prompts/get', { name: 'play-minecraft', arguments: { goal: '修桥' } })).result.messages[0].content.text;
  assert.ok(fullGuide.includes(custom));
  assert.ok(fullPrompt.includes(custom));

  // Same-session matching persona_ref returns slim guide & slim play-minecraft without repeating persona text.
  const slimGuideUri = `gemini-ovo://guide?persona_ref=${ref}`;
  const slimGuideReply = await rpc('resources/read', { uri: slimGuideUri });
  assert.equal(slimGuideReply.result.contents[0].uri, slimGuideUri);
  const slimGuide = slimGuideReply.result.contents[0].text;
  assert.ok(!slimGuide.includes('SYNTHETIC_PERSONA_MARKER'), 'slim guide must omit repeated persona body');
  assert.ok(Buffer.byteLength(slimGuide, 'utf8') < Buffer.byteLength(fullGuide, 'utf8') - 200);
  assertCoreSafetyRules(slimGuide, 'slim-guide');
  assert.ok(slimGuide.includes('gemini-ovo://playbooks/summary'), 'slim guide must keep playbook discovery');
  assert.ok(slimGuide.includes('full_state'), 'slim guide must keep state recovery guidance');
  assert.ok(slimGuide.includes('gemini-ovo://guide'), 'slim guide must include full fallback URI');

  const slimPromptReply = await rpc('prompts/get', { name: 'play-minecraft', arguments: { goal: '修桥', persona_ref: ref } });
  const slimPrompt = slimPromptReply.result.messages[0].content.text;
  assert.ok(!slimPrompt.includes('SYNTHETIC_PERSONA_MARKER'), 'slim play-minecraft must omit repeated persona body');
  assert.ok(Buffer.byteLength(slimPrompt, 'utf8') < Buffer.byteLength(fullPrompt, 'utf8') - 200);
  assert.match(slimPrompt, /修桥/);
  assertCoreSafetyRules(slimPrompt, 'slim-play-minecraft');
  assert.ok(slimPrompt.includes('gemini-ovo://guide'), 'slim play-minecraft must retain guide fallback');

  // Empty or wrong persona_ref falls back to full persona automatically.
  for (const badRef of ['', '0000000000000000', 'stale-old-session']) {
    const fbGuide = (await rpc('resources/read', { uri: `gemini-ovo://guide?persona_ref=${badRef}` })).result.contents[0].text;
    const fbPrompt = (await rpc('prompts/get', { name: 'play-minecraft', arguments: { goal: '修桥', persona_ref: badRef } })).result.messages[0].content.text;
    assert.ok(fbGuide.includes(custom), `badRef="${badRef}" guide must fall back to full persona`);
    assert.ok(fbPrompt.includes(custom), `badRef="${badRef}" prompt must fall back to full persona`);
  }

  // Non-ASCII 16-UTF-16-char persona_ref (48 UTF-8 bytes) must not crash timingSafeEqual and must fall back to full persona.
  const cjkRef16 = '测'.repeat(16);
  const cjkPromptReply = await rpc('prompts/get', { name: 'play-minecraft', arguments: { goal: '修桥', persona_ref: cjkRef16 } });
  assert.equal(cjkPromptReply.error, undefined, '16-char CJK persona_ref must not raise JSON-RPC error');
  assert.ok(
    cjkPromptReply.result.messages[0].content.text.includes(custom),
    '16-char CJK persona_ref must fall back to full persona',
  );

  // After opting into slim reuse, simulating context loss by re-reading defaults in the SAME session restores full persona.
  const recoveredGuide = (await rpc('resources/read', { uri: 'gemini-ovo://guide' })).result.contents[0].text;
  const recoveredPrompt = (await rpc('prompts/get', { name: 'play-minecraft', arguments: { goal: '修桥' } })).result.messages[0].content.text;
  assert.ok(recoveredGuide.includes(custom), 'default guide after slim read must restore full persona');
  assert.ok(recoveredPrompt.includes(custom), 'default play-minecraft after slim read must restore full persona');

  // Malformed guide URIs must still fail with -32602.
  for (const invalidUri of [
    'gemini-ovo://guide?debug=1',
    `gemini-ovo://guide?persona_ref=${ref}&extra=1`,
    'gemini-ovo://guide/../playbooks',
    'gemini-ovo://guide/extra',
  ]) {
    const errReply = await rpc('resources/read', { uri: invalidUri });
    assert.equal(errReply.error?.code, -32602, `expected -32602 for ${invalidUri}`);
  }

  // Persona must never leak outside game persona surfaces (tools, playbooks, non-persona prompts).
  const nonGamePayloads = [
    JSON.stringify((await rpc('tools/list')).result),
    JSON.stringify((await rpc('resources/list')).result),
    JSON.stringify((await rpc('resources/templates/list')).result),
    (await rpc('resources/read', { uri: 'gemini-ovo://playbooks/summary' })).result.contents[0].text,
    (await rpc('resources/read', { uri: 'gemini-ovo://playbooks/gather' })).result.contents[0].text,
    (await rpc('prompts/get', { name: 'mine-and-craft', arguments: { target: 'coal' } })).result.messages[0].content.text,
    (await rpc('prompts/get', { name: 'build-base', arguments: { style: 'cabin' } })).result.messages[0].content.text,
  ];
  for (const payload of nonGamePayloads) {
    assert.ok(!payload.includes('SYNTHETIC_PERSONA_MARKER'), 'persona leaked into non-game MCP surface');
  }

  child.stdin.end();
  await new Promise(resolve => child.once('close', resolve));

  // Reconnect after editing local persona: old ref must NOT match and must return the updated full persona.
  const updatedCustom = 'UPDATED_PERSONA_V2: 你是严谨的石匠，只汇报方块坐标与库存。';
  writeFileSync(join(dir, 'persona.md'), updatedCustom, 'utf8');
  const reconnected = runBridgeFrames(t, [
    { id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } },
    { method: 'notifications/initialized' },
    { id: 2, method: 'resources/read', params: { uri: slimGuideUri } },
    { id: 3, method: 'prompts/get', params: { name: 'play-minecraft', arguments: { goal: '修桥', persona_ref: ref } } },
  ], { home });
  const newRef = extractPersonaRef(reconnected.replies.get(1).result.instructions);
  assert.ok(newRef && newRef !== ref, 'reconnected Bridge must issue a new persona_ref');
  assert.ok(reconnected.replies.get(2).result.contents[0].text.includes(updatedCustom));
  assert.ok(!reconnected.replies.get(2).result.contents[0].text.includes('SYNTHETIC_PERSONA_MARKER'));
  assert.ok(reconnected.replies.get(3).result.messages[0].content.text.includes(updatedCustom));
});
