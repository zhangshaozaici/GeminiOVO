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
function readSession(t, override) {
  const home = mkdtempSync(join(tmpdir(), 'gemini-ovo-persona-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = join(home, '.gemini-ovo');
  mkdirSync(dir);
  if (override !== undefined) writeFileSync(join(dir, 'persona.md'), override);
  const frames = [
    { id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } },
    { method: 'notifications/initialized' },
    { id: 2, method: 'resources/read', params: { uri: 'gemini-ovo://guide' } },
    { id: 3, method: 'prompts/get', params: { name: 'play-minecraft', arguments: { goal: '盖一间小屋' } } },
  ];
  const run = spawnSync(process.execPath, [cli], {
    cwd: home, windowsHide: true, encoding: 'utf8', timeout: 10000,
    env: { ...process.env, HOME: home, USERPROFILE: home, GEMINI_OVO_NO_AUTOSTART: '1',
      GEMINI_OVO_SECRET_PATH: join(dir, 'daemon.key') },
    input: frames.map(frame => JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n').join(''),
  });
  assert.equal(run.status, 0, run.error?.message ?? run.stderr);
  const results = new Map(run.stdout.trim().split(/\r?\n/).map(line => {
    const { id, result, error } = JSON.parse(line);
    assert.equal(error, undefined);
    return [id, result];
  }));
  return [results.get(1).instructions, results.get(2).contents[0].text, results.get(3).messages[0].content.text];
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

test('blank, oversized or malformed local personas fall back to the bundled file', t => {
  for (const bad of [' \n', '字'.repeat(1400), Buffer.from([0xff, 0xfe, 0xff])]) {
    assert.ok(readSession(t, bad)[0].includes(bundled));
  }
});
