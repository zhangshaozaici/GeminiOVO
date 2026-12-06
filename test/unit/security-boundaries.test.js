import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ContractError,
  ERROR_CODES as E,
  assertSafeSecretStat,
  ensureSharedSecret,
  isValidSecretHex,
} from '../../dist/contracts/index.js';
import { OwnerRegistry } from '../../dist/policy/index.js';
import { ScriptRunner } from '../../dist/runner/index.js';
import {
  DEFAULT_OVERRIDE_DIR,
  assertSafeOverrideStat,
  loadPlaybookRuntime,
  resolveEffectiveOverrideDir,
} from '../../dist/runner/playbook-loader.js';

function makeTempDir(t, prefix = 'gemini-ovo-sec-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('secret-store rejects symlinks, non-regular files, and insecure POSIX modes', async (t) => {
  const dir = makeTempDir(t, 'gemini-ovo-secret-');

  // Regular creation succeeds and returns valid 64-hex secret.
  const regularPath = join(dir, 'daemon.key');
  const secret = await ensureSharedSecret(regularPath);
  assert.ok(isValidSecretHex(secret));
  assert.equal(await ensureSharedSecret(regularPath), secret);

  // Non-regular file (directory at secretPath) is rejected immediately.
  const dirAsSecret = join(dir, 'not-a-file.key');
  mkdirSync(dirAsSecret);
  await assert.rejects(() => ensureSharedSecret(dirAsSecret), /regular file/i);

  // Symlink at secretPath is rejected via lstatSync when symlink creation is permitted.
  const targetFile = join(dir, 'real.key');
  writeFileSync(targetFile, `${'a'.repeat(64)}\n`, 'utf8');
  const linkPath = join(dir, 'link.key');
  let linked = false;
  try {
    symlinkSync(targetFile, linkPath, 'file');
    linked = true;
  } catch (err) {
    if (err?.code !== 'EPERM' && err?.code !== 'EACCES') throw err;
  }
  if (linked) {
    await assert.rejects(() => ensureSharedSecret(linkPath), /symbolic link/i);
  }

  // Deterministic stat guard tests for symlink, non-file, and POSIX group/other permission bits.
  const fakeStat = ({ symlink = false, file = true, mode = 0o100600 } = {}) => ({
    isSymbolicLink: () => symlink,
    isFile: () => file,
    mode,
  });
  assert.doesNotThrow(() => assertSafeSecretStat(fakeStat({ mode: 0o100600 }), '/tmp/daemon.key', 'linux'));
  assert.doesNotThrow(() => assertSafeSecretStat(fakeStat({ mode: 0o100400 }), '/tmp/daemon.key', 'darwin'));
  assert.throws(() => assertSafeSecretStat(fakeStat({ symlink: true }), '/tmp/daemon.key', 'linux'), /symbolic link/i);
  assert.throws(() => assertSafeSecretStat(fakeStat({ symlink: true }), 'C:\\daemon.key', 'win32'), /symbolic link/i);
  assert.throws(() => assertSafeSecretStat(fakeStat({ file: false }), '/tmp/daemon.key', 'linux'), /regular file/i);
  for (const badMode of [0o100640, 0o100644, 0o100604, 0o100660, 0o100666, 0o100777]) {
    assert.throws(
      () => assertSafeSecretStat(fakeStat({ mode: badMode }), '/tmp/daemon.key', 'linux'),
      /unsafe permissions/i,
      `expected reject for mode 0${(badMode & 0o777).toString(8)}`,
    );
  }
  // Windows does not enforce POSIX mode bits.
  assert.doesNotThrow(() => assertSafeSecretStat(fakeStat({ mode: 0o100666 }), 'C:\\daemon.key', 'win32'));
});

test('OwnerRegistry unifies trustedIdentity across string and object entries', () => {
  const uuid = '550e8400-e29b-41d4-a716-446655440000';
  const msReg = new OwnerRegistry({
    owners: ['Alex', { name: 'Bob' }, { name: 'Steve', uuid }],
    friends: ['Cara', { name: 'Dan' }, { name: 'Eve', uuid: '660e8400-e29b-41d4-a716-446655440000' }],
    authMode: 'microsoft',
  });
  const byName = (list, n) => list.find((e) => e.name === n);
  assert.deepEqual(byName(msReg.listOwners(), 'Alex'), { name: 'Alex', uuid: null, trustedIdentity: false });
  assert.deepEqual(byName(msReg.listOwners(), 'Bob'), { name: 'Bob', uuid: null, trustedIdentity: false });
  assert.deepEqual(byName(msReg.listOwners(), 'Steve'), {
    name: 'Steve',
    uuid: '550e8400e29b41d4a716446655440000',
    trustedIdentity: true,
  });
  assert.equal(byName(msReg.listFriends(), 'Cara').trustedIdentity, false);
  assert.equal(byName(msReg.listFriends(), 'Dan').trustedIdentity, false);
  assert.equal(byName(msReg.listFriends(), 'Eve').trustedIdentity, true);

  // Offline mode never sets trustedIdentity: true even when UUID is provided.
  const offReg = new OwnerRegistry({
    owners: ['Alex', { name: 'Steve', uuid }],
    authMode: 'offline',
  });
  assert.ok(offReg.listOwners().every((e) => e.trustedIdentity === false));
});

test('playbook overrides require explicit opt-in for default dir, enforce POSIX stat safety, avoid host new Function, and emit SHA-256 audit metadata', async (t) => {
  // 1. Default override directory is disabled unless GEMINI_OVO_ENABLE_PLAYBOOK_OVERRIDES === '1'.
  assert.equal(resolveEffectiveOverrideDir(undefined, {}), null);
  assert.equal(resolveEffectiveOverrideDir(undefined, { GEMINI_OVO_ENABLE_PLAYBOOK_OVERRIDES: '0' }), null);
  assert.equal(resolveEffectiveOverrideDir(undefined, { GEMINI_OVO_ENABLE_PLAYBOOK_OVERRIDES: 'true' }), null);
  assert.equal(resolveEffectiveOverrideDir(undefined, { GEMINI_OVO_ENABLE_PLAYBOOK_OVERRIDES: '1' }), DEFAULT_OVERRIDE_DIR);
  // Explicit programmatic overrideDir continues to work without the env var.
  assert.equal(resolveEffectiveOverrideDir('/tmp/explicit-dir', {}), '/tmp/explicit-dir');
  assert.equal(resolveEffectiveOverrideDir(null, { GEMINI_OVO_ENABLE_PLAYBOOK_OVERRIDES: '1' }), null);

  // 2. POSIX permission & ownership checks on override files.
  assert.doesNotThrow(() => assertSafeOverrideStat({ mode: 0o100644, uid: 1000 }, 'survey', { platform: 'linux', getuid: () => 1000 }));
  assert.doesNotThrow(() => assertSafeOverrideStat({ mode: 0o100644, uid: 0 }, 'survey', { platform: 'linux', getuid: () => 1000 }));
  assert.throws(
    () => assertSafeOverrideStat({ mode: 0o100664, uid: 1000 }, 'survey', { platform: 'linux', getuid: () => 1000 }),
    { code: E.BAD_ARGUMENT, message: /group\/world writable/i },
  );
  assert.throws(
    () => assertSafeOverrideStat({ mode: 0o100646, uid: 1000 }, 'survey', { platform: 'linux', getuid: () => 1000 }),
    { code: E.BAD_ARGUMENT, message: /group\/world writable/i },
  );
  assert.throws(
    () => assertSafeOverrideStat({ mode: 0o100644, uid: 1001 }, 'survey', { platform: 'linux', getuid: () => 1000 }),
    { code: E.BAD_ARGUMENT, message: /ownership/i },
  );
  assert.doesNotThrow(() => assertSafeOverrideStat({ mode: 0o100666, uid: 1001 }, 'survey', { platform: 'win32', getuid: () => 1000 }));

  // 3. Host playbook-loader must not use `new Function`.
  const loaderSrc = readFileSync(fileURLToPath(new URL('../../src/runner/playbook-loader.ts', import.meta.url)), 'utf8');
  assert.equal(/\bnew\s+Function\b/.test(loaderSrc), false, 'playbook-loader.ts must not invoke host new Function');

  // 4. SHA-256 audit metadata from loadPlaybookRuntime (cache miss + hit) and ScriptRunner callback/phases.
  const dir = makeTempDir(t, 'gemini-ovo-ovr-audit-');
  const surveyBody = 'export const META = { id: "survey", version: 9 };\nexport async function run() { return { ok: true, src: "override" }; }\n';
  const surveyPath = join(dir, 'survey.js');
  writeFileSync(surveyPath, surveyBody, 'utf8');
  const expectedHash = createHash('sha256').update(surveyBody, 'utf8').digest('hex');
  const expectedRealPath = realpathSync(surveyPath);

  const rtMiss = loadPlaybookRuntime({ overrideDir: dir, playbook: 'survey' });
  const rtHit = loadPlaybookRuntime({ overrideDir: dir, playbook: 'survey' });
  for (const rt of [rtMiss, rtHit]) {
    assert.deepEqual(rt.overridesApplied, ['survey']);
    assert.deepEqual(rt.overrideDetails, [{ name: 'survey', path: expectedRealPath, sha256: expectedHash }]);
  }

  const ctorEvents = [];
  const runner = new ScriptRunner({
    wallMs: 5000,
    overrideDir: dir,
    onOverrideLoaded: (details) => ctorEvents.push(details),
  });
  t.after(() => runner.close());

  const runRes = await runner.run({ playbook: 'survey', params: {} }, () => ({}));
  assert.equal(runRes.state, 'ok', JSON.stringify(runRes.error));
  assert.deepEqual(runRes.returned, { ok: true, src: 'override' });
  assert.deepEqual(runRes.phases.override_details, [{ name: 'survey', path: expectedRealPath, sha256: expectedHash }]);
  assert.deepEqual(runRes.overrideDetails, [{ name: 'survey', path: expectedRealPath, sha256: expectedHash }]);
  assert.deepEqual(ctorEvents, [[{ name: 'survey', path: expectedRealPath, sha256: expectedHash }]]);

  // Per-invocation onOverrideLoaded overrides constructor callback.
  const invEvents = [];
  const runRes2 = await runner.run(
    { playbook: 'survey', params: {}, onOverrideLoaded: (details) => invEvents.push(details) },
    () => ({}),
  );
  assert.equal(runRes2.state, 'ok');
  assert.deepEqual(invEvents, [[{ name: 'survey', path: expectedRealPath, sha256: expectedHash }]]);
  assert.equal(ctorEvents.length, 1);

  // Default omitted overrideDir does not load ~/.gemini-ovo/playbooks when env var is unset.
  const prevEnv = process.env.GEMINI_OVO_ENABLE_PLAYBOOK_OVERRIDES;
  delete process.env.GEMINI_OVO_ENABLE_PLAYBOOK_OVERRIDES;
  t.after(() => {
    if (prevEnv === undefined) delete process.env.GEMINI_OVO_ENABLE_PLAYBOOK_OVERRIDES;
    else process.env.GEMINI_OVO_ENABLE_PLAYBOOK_OVERRIDES = prevEnv;
  });
  const defaultRt = loadPlaybookRuntime({ playbook: 'survey' });
  assert.deepEqual(defaultRt.overridesApplied, []);
  assert.deepEqual(defaultRt.overrideDetails, []);
  assert.equal(defaultRt.preloadTrusted, true);
});

test('worker ShadowRealm primordial binding survives Promise.prototype.then, Map.prototype, WeakMap.prototype, Object.keys, and Array.prototype tampering', async (t) => {
  const runner = new ScriptRunner({ wallMs: 5000, idleTimeoutMs: 2000, overrideDir: null });
  t.after(() => runner.close());

  // 1. Success + RPC + console.log + return shortening after destructive prototype tampering.
  const tamperOk = await runner.run(`
    Promise.prototype.then = () => { throw new Error('hijacked then'); };
    Promise.prototype.catch = () => { throw new Error('hijacked catch'); };
    Map.prototype.get = () => { throw new Error('hijacked map.get'); };
    Map.prototype.set = () => { throw new Error('hijacked map.set'); };
    Map.prototype.delete = () => { throw new Error('hijacked map.delete'); };
    Map.prototype.has = () => { throw new Error('hijacked map.has'); };
    Map.prototype.values = () => { throw new Error('hijacked map.values'); };
    WeakMap.prototype.get = () => { throw new Error('hijacked wm.get'); };
    WeakMap.prototype.set = () => { throw new Error('hijacked wm.set'); };
    WeakMap.prototype.has = () => { throw new Error('hijacked wm.has'); };
    Object.keys = () => [];
    Array.prototype.map = () => [];
    Array.prototype.join = () => 'hijacked';
    Array.prototype.slice = () => [];
    Array.prototype.push = () => 0;
    const obs = await mc.observe({ what: 'state' });
    console.log('alive', { hp: obs.health });
    return { ok: true, health: obs.health, big: 'Z'.repeat(800) };
  `, () => ({ health: 20 }), { returnedMaxChars: 300 });
  assert.equal(tamperOk.state, 'ok', JSON.stringify(tamperOk.error));
  assert.equal(tamperOk.returned.ok, true);
  assert.equal(tamperOk.returned.health, 20);
  assert.match(tamperOk.returned.big, /chars omitted/);
  assert.equal(tamperOk.stdout, 'alive {"hp":20}');

  // 2. Rejection & RPC error attribution survive silent Promise.prototype.then swallow + WeakMap tampering.
  const tamperErr = await runner.run(`
    Promise.prototype.then = () => {};
    Promise.prototype.catch = () => {};
    Map.prototype.get = () => undefined;
    Map.prototype.set = () => {};
    Map.prototype.delete = () => false;
    Map.prototype.has = () => false;
    WeakMap.prototype.get = () => undefined;
    WeakMap.prototype.set = () => {};
    WeakMap.prototype.has = () => false;
    return await mc.dig({ pos: { x: 1, y: 64, z: 1 } });
  `, () => {
    throw new ContractError(E.POLICY_DENIED, 'bedrock cannot be dug');
  });
  assert.equal(tamperErr.state, 'error');
  assert.equal(tamperErr.error?.code, E.POLICY_DENIED);
  assert.match(tamperErr.error?.message ?? '', /bedrock cannot be dug/);
});
