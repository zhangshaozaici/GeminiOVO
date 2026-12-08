import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { EventEmitter, on } from 'node:events';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parse as acornParse } from 'acorn';
import {
  ChildProcessEngine, DiagnosticLedger, JsEnginePort, ScriptRunner,
  classifyDiagnosticRow, readDiagnosticRows, renderDiagnosticRows,
} from '../../dist/runner/index.js';
import {
  BUILTIN_PLAYBOOK_IDS, assertNoModuleImports, compileSingleFileEsm,
  getPlaybookCacheStats, loadPlaybookRuntime, validatePlaybookId,
} from '../../dist/runner/playbook-loader.js';
import {
  ContractError, EFFECT_CERTAINTY as FX, ERROR_CODES as E, LIMITS,
  PLAYBOOK_IDS, SCRIPT_CAPABILITIES, classifyReceipt, validateCapabilityArgs,
} from '../../dist/contracts/index.js';
import { createMutationRecord, deriveOperationContext } from '../../dist/body/action-txn.js';
import { abortable } from '../../dist/body/world/driver-helpers.js';
import { installDig763 } from '../../dist/body/protocol/dig-763.js';
import { PlacementVerifier } from '../../dist/body/placement-verifier.js';
import { DigAndPlaceDriver } from '../../dist/body/v5/dig-and-place-driver.js';
import { TerrainView } from '../../dist/body/navigation/index.js';

function makeTempDir(t, prefix = 'gemini-ovo-runner-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function launch(t, code, dispatch = () => ({}), options = {}) {
  const runner = new ScriptRunner({ wallMs: 4000, overrideDir: null, ...options });
  const handle = runner.start(code, dispatch);
  t.after(async () => { await handle.stop(); await runner.close(); });
  return handle;
}

function makeFakeEngine(pid = 99999) {
  let receive = null;
  const sent = [], exited = Promise.withResolvers(), state = { released: 0, killed: 0 };
  const engine = {
    start(rx) {
      receive = rx;
      return {
        pid, forkToReadyMs: 1, exited: exited.promise,
        send(frame) { sent.push(frame); },
        release() { state.released++; exited.resolve({ code: 0, signal: null, reused: true }); },
        kill() { state.killed++; exited.resolve({ code: 0, signal: 'SIGKILL' }); },
      };
    },
  };
  return { engine, sent, state, exited, emit: (frame) => receive?.(frame) };
}

function makeSpyEngine(t, opts = {}) {
  const base = new ChildProcessEngine(opts), frames = [], startFrames = [];
  const engine = {
    start(rx) {
      const h = base.start((frame) => { frames.push(frame); rx(frame); });
      const origSend = h.send.bind(h);
      h.send = (frame) => { if (frame?.type === 'start') startFrames.push(frame); return origSend(frame); };
      return h;
    },
    close() { return base.close(); },
  };
  t.after(() => base.close());
  return { base, engine, frames, startFrames };
}

function workerEntryChild(t, preload) {
  const execArgv = ['--permission', '--experimental-shadow-realm'];
  if (preload) execArgv.push('--import', 'data:text/javascript,' + encodeURIComponent(preload));
  const child = fork(new URL('../../dist/runner/worker-entry.js', import.meta.url), [], {
    execArgv, env: {}, windowsHide: true, stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  const closed = new Promise((r) => child.once('close', (code, signal) => r([code, signal])));
  const frames = on(child, 'message', { close: ['close'], signal: t.signal });
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill(); await closed; });
  return {
    child, closed,
    next: async () => (await frames.next()).value?.[0],
    start: (code) => child.send({ type: 'start', code, ids: ['mc.observe'], stdoutLimit: 0, maxCalls: 1 }),
  };
}

const isAlivePid = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test('ShadowRealm isolation, frozen mc whitelist, TypedArrays, non-JSON values, and read/write concurrency', async (t) => {
  let reads = 0, writes = 0, peakRead = 0, peakWrite = 0;
  const h = launch(t, `
    const blocked = [typeof process, typeof require, typeof fetch, typeof fs, typeof net, typeof bot, typeof world,
      typeof ShadowRealm, typeof SharedArrayBuffer, typeof Atomics, typeof eval, typeof Function, typeof (async()=>{}).constructor];
    const mcKeys = Object.keys(mc).flatMap(k => typeof mc[k] === 'function' ? [k] : Object.keys(mc[k]).map(m => k + '.' + m));
    const frozen = Object.isFrozen(mc) && Object.values(mc).every(v => Object.isFrozen(v));
    const typed = ['ArrayBuffer','DataView','Int8Array','Uint8Array','Uint8ClampedArray','Int16Array','Uint16Array',
      'Int32Array','Uint32Array','Float32Array','Float64Array','BigInt64Array','BigUint64Array'].map(n => typeof globalThis[n]);
    const buf = new ArrayBuffer(8), u8 = new Uint8Array(buf), dv = new DataView(buf), bi = new BigInt64Array(1);
    u8[0] = 0x12; u8[1] = 0x34; bi[0] = 9007199254740993n;
    await Promise.all([mc.observe({ what: 'state' }), mc.find({ kind: 'recipes', name: 'stick' })]);
    await Promise.all([mc.dig({ pos: { x: 1, y: 64, z: 0 } }), mc.dig({ pos: { x: 2, y: 64, z: 0 } })]);
    const cyc = {}; cyc.self = cyc;
    console.log(123n, cyc, Symbol('sym'), undefined);
    return { blocked, mcKeys, frozen, typed, dvU16: dv.getUint16(0, false), bi: String(bi[0]), plain: 'import' };
  `, async (id) => {
    if (id === 'mc.observe' || id === 'mc.find') { peakRead = Math.max(peakRead, ++reads); await delay(15); reads--; }
    else { peakWrite = Math.max(peakWrite, ++writes); await delay(8); writes--; }
    return { effects: 'confirmed' };
  });
  assert.notEqual(h.pid, process.pid);
  const r = await h.done;
  assert.equal(r.state, 'ok', JSON.stringify(r.error));
  assert.deepEqual([r.returned.blocked, r.returned.frozen, r.returned.typed, r.returned.dvU16, r.returned.bi, r.returned.plain],
    [Array(13).fill('undefined'), true, Array(13).fill('function'), 0x1234, '9007199254740993', 'import']);
  assert.deepEqual([...r.returned.mcKeys].sort(), SCRIPT_CAPABILITIES.map((c) => c.id.slice(3)).sort());
  assert.ok(!r.returned.mcKeys.includes('cheat'));
  assert.deepEqual([peakRead, peakWrite, r.api_calls], [2, 1, 4]);
  assert.match(r.stdout, /123[\s\S]*Symbol\(sym\)[\s\S]*undefined/);

  // mc.say stays non-write and runs concurrently with an active physical write; non-JSON return values normalize to null.
  let concurrentSay = false;
  const gate = Promise.withResolvers();
  const sayRes = await launch(t, `return await Promise.all([mc.dig({ pos: { x: 0, y: 64, z: 0 } }), mc.say({ text: 'hi' })]);`,
    async (id) => {
      if (id === 'mc.dig') { await gate.promise; return { effects: 'confirmed' }; }
      concurrentSay = true; gate.resolve();
      return { status: 'ok', sent: true, effects: 'confirmed' };
    }).done;
  assert.equal(sayRes.state, 'ok');
  assert.equal(concurrentSay, true);
  for (const snippet of ['return () => {};', "return Symbol('s');", 'return { toJSON() { return undefined; } };']) {
    const res = await launch(t, snippet).done;
    assert.deepEqual([res.state, res.returned], ['ok', null]);
  }
});

test('acorn AST gating blocks import/require smuggling across host, worker, preload, and ESM compiler while allowing valid JS', async (t) => {
  const smuggleVectors = [
    "return await import('node:path');", "return await import/*c*/('node:path');", 'return import.meta;',
    "const o = { a: import('node:path') };", "class C { x = import('node:path'); }", "class C { static { import('node:path'); } }",
    "return `${import('node:path')}`;", "return 1 / 2 / import('node:path') / 2;",
    "const x = function(){}/import('node:path')/2;", "const x = (async function(){})/import('node:path')/2;",
    "const x = async function(){}/import('node:path')/2;", "const C = class{}/import('node:path')/2;",
    "const f = () => {}/import('node:path')/2;", 'true ? { x: 1 } : {}/import("node:path")/2',
    'const C1 = class extends function(){}{}/import("node:path")/2;', 'const C2 = class extends { a: Object }.a {}/import("node:path")/2;',
    'const of = 1; of / import("node:path") / 2', 'function f() { const await = 1; return await / import("node:path") / 2; }',
    '<!-- `\nimport("node:path");\n// `', '--> `\nimport("node:path");\n// `',
    'return await \\u0069mport("node:path");', 'return await imp\\u{6f}rt("node:path");',
    "return await import\u00a0('node:path');", "return await import\u1680('node:path');", "return await import\u2000('node:path');",
    "return await import\u202f('node:path');", "return await import\u3000('node:path');",
    "return await import\u2028('node:path');", "return await import\u2029('node:path');",
    "const x = 1;\u2028--> `\nimport('node:path');\n// `",
    "class C { #return = 10; m() { return this.#return / import('node:path') / 2; } }",
    "class C { #if() { return 10; } m() { return this.#if() / import('node:path') / 2; } }",
    'function f() { const await = 1; return await / "/ + "; import(\'node:path\'); // "\n}',
    'const of = 1; for (let x = of / "/ + " + import(\'node:path\') ; ; ) {} // "',
    "function f() { return\n{\nimport('node:fs')\n{}\n} }", "function* g() { yield\n{\nimport('node:fs')\n{}\n}\n}",
    "function f() { const await = 1; await\n{\nimport('node:fs')\n{}\n} }",
    "class C { x = 2 * import\n('node:fs') }", "class C { x = 2\n* import\n('node:fs') }",
    "class C { [2 * import\n('node:fs')]() {} }", "class C { m(a = import\n('node:fs')) {} }", "class C { x = 1\nimport\n.meta }",
    "return require('fs');", "return requ\\u0069re('fs');", "return require?.('fs');", "return (require)('fs');",
    'const r = require;', "return typeof require('fs');", 'return typeof require.resolve;', "return require\u3000('fs');",
  ];
  for (const snippet of smuggleVectors) {
    assert.throws(() => assertNoModuleImports(snippet, { isAsyncRoot: true }), /Module imports|require/, snippet);
    assert.throws(() => compileSingleFileEsm(`${snippet}\nexport async function run() {}`, 'smuggle'), { code: 'BAD_ARGUMENT' }, snippet);
  }

  // Real ChildProcessEngine + untrusted preloadCode + custom non-ChildProcessEngine ScriptRunner enforce AST gate.
  const poolEngine = new ChildProcessEngine({ prewarm: true });
  const poolRunner = new ScriptRunner({ engine: poolEngine, wallMs: 4000, overrideDir: null });
  t.after(() => poolRunner.close());
  for (const snippet of [
    "return await import('node:path');",
    "class C { #return = 10; m() { return this.#return / import('node:path') / 2; } }",
    "class C { x = 2\n* import\n('node:fs') }",
    "return require?.('fs');",
    "function f() { return\n{\nimport('node:fs')\n{}\n} }",
  ]) {
    const res = await poolRunner.run(snippet, () => ({}));
    assert.equal(res.state, 'error', snippet);
    assert.match(res.error?.message ?? '', /Module imports|require/);
  }
  for (const badPreload of [
    'const await = 1; const x = await / "/ + "; import(\'node:path\'); // "\n;',
    'const r = require; globalThis.lib = r;',
    "const await = 1; await\n{\nimport('node:fs')\n{}\n}",
  ]) {
    const doneP = Promise.withResolvers();
    const h = poolEngine.start((frame) => { if (frame.type === 'done') doneP.resolve(frame); });
    h.send({ type: 'start', code: 'return 1;', ids: [], maxCalls: 10, stdoutLimit: 1024, returnedLimit: 1024, wallMs: 2000, preloadCode: badPreload, preloadTrusted: false });
    const doneFrame = await doneP.promise;
    h.kill();
    assert.equal(doneFrame.ok, false);
    assert.match(doneFrame.text, /Module imports|require/);
  }
  const fake = makeFakeEngine();
  const customDenied = await new ScriptRunner({ engine: fake.engine, overrideDir: null }).run("return await import('node:fs');", () => ({}));
  assert.equal(customDenied.state, 'error');
  assert.equal(fake.sent.length, 0);

  // Legitimate edge JS syntax remains allowed in real worker.
  const validScript = `
    let c = 2, steps = 0; while (c --> 0) steps++;
    <!-- html open comment with backtick \`
    const obj = { import: 10, require: 1, importFn() { return 5; } };
    const { import: x } = { import: 20 };
    function declFn() { return { import: 10 }; }
    /abc/.test('abc');
    function* genFn() { yield { import: 20 }; }
    class C1 { import = 1; static import = 2; require = 3; #import = 4; #require = 5; get prop() { return this.#import + this.#require + (#import in this ? 1 : 0); } }
    class C2 { marker\n*import() { yield 6; } static async *require() { yield 7; } }
    const fn = async () => String.raw\n\`tpl:\` + (await { import: 7 }).import;
    \u3000const 𐊀 = 40;\u2028const 𐊀_2 = 2;\u2029
    const re = /import\\('fs'\\)/.test("import('fs')");
    return {
      steps, x, objImp: obj?.import, fnRes: obj.importFn(), typeofReq: typeof require,
      c1Static: C1.import, c1Prop: new C1().prop, c2Gen: [...new C2().import()],
      c2Req: (await C2.require().next()).value, c2Marker: Object.hasOwn(new C2(), 'marker'),
      decl: declFn().import, gen: genFn().next().value.import, tpl: await fn(), uni: 𐊀 + 𐊀_2, re,
    };
  `;
  acornParse(`(async function(){\n"use strict";\n${validScript}\n})`, { ecmaVersion: 'latest', sourceType: 'script' });
  const allowed = await poolRunner.run(validScript, () => ({}));
  assert.equal(allowed.state, 'ok', JSON.stringify(allowed.error));
  for (const [k, v] of [['steps', 2], ['x', 20], ['objImp', 10], ['fnRes', 5], ['typeofReq', 'undefined'], ['c1Static', 2],
    ['c1Prop', 10], ['c2Req', 7], ['c2Marker', true], ['decl', 10], ['gen', 20], ['tpl', 'tpl:7'], ['uni', 42], ['re', true]]) {
    assert.equal(allowed.returned[k], v, k);
  }
  assert.deepEqual(allowed.returned.c2Gen, [6]);
});

test('compileSingleFileEsm handles all export forms, ASI, comments, compactLayout parity, and error rejection', async () => {
  const evalMod = (src, label = 'm', opts = {}) => new Function(`return ${compileSingleFileEsm(src, label, opts)};`)();
  assert.equal(typeof evalMod('export default class extends Object {}\n[0]').default, 'function');
  assert.equal(evalMod('export default function() { return 42; }\n(1)').default(), 42);
  assert.equal((await evalMod('export default async function*() { yield 7; }\n(1)').default().next()).value, 7);
  assert.equal(evalMod('const __ovo_default__ = 40; const __default__ = 2; export default __ovo_default__ + __default__;').default, 42);

  const complexMod = `
    // top-line comment stripped
    /* multi-line\n comment stripped */
    <!-- html comment stripped \`
    export /* inner comment */ async function* gen() { yield 9; }
    export let uninit
    const fallbackVal = 999, dynKey = "k", expAlias = 77;
    export const { a = fallbackVal, b: [c = 3, ...restArr], [dynKey]: dynVal = 8, "str-k": strVal } = { b: [undefined, 4, 5], "str-k": 11 };
    export { expAlias as "custom-alias" };
    export var v1 = String.raw\n\`hello\`, v2 = 1\n+ 2, v3 = typeof\n{}, v4 = 1\n/ 2;
    export const esc = { requ\\u0069re: 2, import: 3 };
    export class Holder { #import = 1; #require = 2; marker\n*import() { yield 8; } m() { return this.#import + this.#require + (#import in this ? 10 : 0); } }
    export default /default-regex/.test('default-regex');
  `;
  const compiled = compileSingleFileEsm(complexMod, 'complex');
  assert.doesNotMatch(compiled, /top-line comment|multi-line|html comment|inner comment/);
  const ex = new Function(`return ${compiled};`)();
  assert.equal((await ex.gen().next()).value, 9);
  assert.deepEqual([ex.a, ex.c, ex.restArr, ex.dynVal, ex.strVal, ex['custom-alias']], [999, 3, [4, 5], 8, 11, 77]);
  assert.deepEqual([ex.v1, ex.v2, ex.v3, ex.v4, ex.esc.require, ex.default], ['hello', 3, 'object', 0.5, 2, true]);
  assert.equal(new ex.Holder().m(), 13);
  assert.deepEqual([...new ex.Holder().import()], [8]);
  assert.equal('fallbackVal' in ex || 'uninit' in ex, false);

  // compactLayout parity: ASI, token boundaries, null prototype, frozen, __proto__ export.
  const layoutSrc = `export function noValue() { return /* ASI\n*/\n(1 + 2) }\nexport const result = [1 .toString(), /x/ instanceof RegExp, 4 / /xx/.source.length, 1 + +2];\nexport const omitted = undefined;\nexport const __proto__ = 'ordinary';`;
  for (const src of [layoutSrc, layoutSrc + '\nexport { result as alias };']) {
    const compact = evalMod(src, 'l', { compactLayout: true }), orig = evalMod(src, 'l', { compactLayout: false });
    assert.deepEqual(compact.result, orig.result);
    assert.equal(compact.noValue(), undefined);
    assert.deepEqual(Object.keys(compact), Object.keys(orig));
    assert.equal(compact.__proto__, 'ordinary');
    assert.equal(Object.getPrototypeOf(compact), null);
    assert.ok(Object.isFrozen(compact));
  }
  for (const bad of [123, 'export const =', 'if (true) { export const a = 1; }', 'export * from "./x.js";', 'export { a } from "./x.js";']) {
    assert.throws(() => compileSingleFileEsm(bad, 'bad'), { code: E.BAD_ARGUMENT });
  }
});

test('playbook-loader preload budget, caching, __ITEM_CATALOG, tmpdir overrides, and confinement security', async (t) => {
  assert.deepEqual(BUILTIN_PLAYBOOK_IDS, PLAYBOOK_IDS);
  assert.throws(() => validatePlaybookId('../outside/evil'), { code: E.BAD_ARGUMENT });

  const fullRt = loadPlaybookRuntime({ overrideDir: null });
  const st1 = getPlaybookCacheStats();
  const fullRt2 = loadPlaybookRuntime({ overrideDir: null });
  const st2 = getPlaybookCacheStats();
  assert.deepEqual([fullRt.mode, fullRt.preloadTrusted, fullRt.preloadCode === fullRt2.preloadCode], ['all', true, true]);
  assert.equal(st2.builtinCompiles, st1.builtinCompiles);
  assert.equal(st2.preloadHits, st1.preloadHits + 1);

  const sustainRt = loadPlaybookRuntime({ overrideDir: null, playbook: 'sustain' });
  assert.deepEqual([sustainRt.mode, sustainRt.preloadTrusted], ['single', true]);
  const sustainBytes = Buffer.byteLength(sustainRt.preloadCode, 'utf8');
  assert.ok(sustainBytes <= 116_500, `sustain preload ${sustainBytes}B > 116500B`);
  assert.ok(sustainRt.preloadCode.length < fullRt.preloadCode.length * 0.65);

  const dir = makeTempDir(t, 'gemini-ovo-ovr-'), outsideDir = makeTempDir(t, 'gemini-ovo-out-');
  assert.deepEqual(loadPlaybookRuntime({ overrideDir: join(dir, 'missing'), playbook: 'survey' }).overridesApplied, []);
  const notDir = join(dir, 'plain.txt');
  writeFileSync(notDir, 'x', 'utf8');
  assert.deepEqual(loadPlaybookRuntime({ overrideDir: notDir, playbook: 'survey' }).overridesApplied, []);

  // Unrelated survey.js override does NOT expand sustain single-book preload; helpers + survey exposes frozen __ITEM_CATALOG.
  const surveyPath = join(dir, 'survey.js'), helpersPath = join(dir, 'helpers.js');
  writeFileSync(surveyPath, `export const META = Object.freeze({ id: 'survey', version: 2 });
    export async function run(_p, ctx) {
      const c = globalThis.__ITEM_CATALOG;
      return { tag: 'v1_aaa', helperBeds: ctx.helpers.bedCount, frozen: Object.isFrozen(c), beds: c.ALL_BED_BLOCKS.length, tier3: c.TIER_TO_PICKAXE[3], coalFuel: c.fuelUnitsFor('coal'), diamondZh: c.formatItemZh('diamond') };
    }`, 'utf8');
  const unrelatedSustain = loadPlaybookRuntime({ overrideDir: dir, playbook: 'sustain' });
  assert.deepEqual([unrelatedSustain.mode, unrelatedSustain.preloadTrusted, unrelatedSustain.overridesApplied], ['single', true, []]);

  writeFileSync(helpersPath, 'const bedCount = globalThis.__ITEM_CATALOG?.ALL_BED_BLOCKS?.length ?? -1; export const createHelpers = () => Object.freeze({ bedCount });', 'utf8');
  const { engine: spyEngine, startFrames } = makeSpyEngine(t, { prewarm: true });
  const runner = new ScriptRunner({ engine: spyEngine, wallMs: 5000, overrideDir: dir });
  t.after(() => runner.close());

  const run1 = await runner.run({ playbook: 'survey', params: {} }, () => ({}));
  assert.equal(run1.state, 'ok', JSON.stringify(run1.error));
  assert.equal(startFrames.at(-1).preloadTrusted, undefined);
  assert.deepEqual(run1.returned, { tag: 'v1_aaa', helperBeds: 16, frozen: true, beds: 16, tier3: 'iron_pickaxe', coalFuel: 8, diamondZh: '钻石' });
  assert.deepEqual(run1.phases.overrides_applied, ['helpers', 'survey']);

  await runner.waitForHandoff();
  assert.deepEqual((await runner.run('return [typeof lib, typeof globalThis.__ITEM_CATALOG];', () => ({}))).returned, ['undefined', 'undefined']);
  assert.equal(startFrames.at(-1).preloadCode, undefined);
  assert.equal((await runner.run({ includePlaybooks: 'auto', code: 'return 123;' }, () => ({}))).returned, 123);
  assert.equal(startFrames.at(-1).preloadCode, undefined);
  assert.equal((await runner.run({ includePlaybooks: 'auto', code: 'return lib.list().length;' }, () => ({}))).returned, 8);
  assert.ok(startFrames.at(-1).preloadCode.length > 0);

  // Same-size & same-mtime SHA-256 invalidation, mtime-only bump, invalid syntax handling, 256 KiB UTF-8 bound & containment.
  const bodyA = 'export const META = { id: "survey" };\nexport async function run() { return { tag: "v1_aaa" }; }\n';
  const bodyB = 'export const META = { id: "survey" };\nexport async function run() { return { tag: "v2_bbb" }; }\n';
  const fixed = new Date(Math.floor(Date.now() / 1000) * 1000);
  writeFileSync(surveyPath, bodyA, 'utf8'); utimesSync(surveyPath, fixed, fixed);
  loadPlaybookRuntime({ overrideDir: dir, playbook: 'survey' });
  const beforeSwap = getPlaybookCacheStats();
  writeFileSync(surveyPath, bodyB, 'utf8'); utimesSync(surveyPath, fixed, fixed);
  assert.match(loadPlaybookRuntime({ overrideDir: dir, playbook: 'survey' }).preloadCode, /v2_bbb/);
  assert.equal(getPlaybookCacheStats().overrideCompiles, beforeSwap.overrideCompiles + 1);
  utimesSync(surveyPath, new Date(Date.now() + 10_000), new Date(Date.now() + 10_000));
  const beforeTouch = getPlaybookCacheStats();
  loadPlaybookRuntime({ overrideDir: dir, playbook: 'survey' });
  assert.equal(getPlaybookCacheStats().overrideCompiles, beforeTouch.overrideCompiles + 1);

  writeFileSync(surveyPath, 'export const broken = ;', 'utf8');
  assert.throws(() => loadPlaybookRuntime({ overrideDir: dir, playbook: 'survey' }), { code: E.BAD_ARGUMENT });
  assert.ok(loadPlaybookRuntime({ overrideDir: dir, mode: 'all' }).overrideErrors?.survey);
  unlinkSync(surveyPath);
  writeFileSync(helpersPath, 'export const bad = ;', 'utf8');
  assert.throws(() => loadPlaybookRuntime({ overrideDir: dir, playbook: 'survey' }), { code: E.BAD_ARGUMENT });
  unlinkSync(helpersPath);

  const hdr = 'export async function run() { return "utf8"; }\n// ';
  const pad = Math.floor((256 * 1024 - Buffer.byteLength(hdr, 'utf8')) / 3);
  const exact = hdr + '汉'.repeat(pad) + 'a'.repeat(256 * 1024 - Buffer.byteLength(hdr, 'utf8') - pad * 3);
  writeFileSync(surveyPath, exact, 'utf8');
  assert.equal(loadPlaybookRuntime({ overrideDir: dir, playbook: 'survey' }).preloadTrusted, false);
  writeFileSync(surveyPath, exact + 'x', 'utf8');
  assert.throws(() => loadPlaybookRuntime({ overrideDir: dir, playbook: 'survey' }), { code: E.BAD_ARGUMENT, message: /max size/i });
  unlinkSync(surveyPath);

  mkdirSync(join(dir, 'travel.js'));
  assert.throws(() => loadPlaybookRuntime({ overrideDir: dir, playbook: 'travel' }), { code: E.BAD_ARGUMENT, message: /regular file/i });
  rmSync(join(dir, 'travel.js'), { recursive: true, force: true });

  const outsideFile = join(outsideDir, 'evil.js');
  writeFileSync(outsideFile, 'export async function run() { return "escaped"; }\n', 'utf8');
  for (const [name, target, kind] of [['survey.js', outsideFile, 'file'], ['travel.js', outsideDir, process.platform === 'win32' ? 'junction' : 'dir']]) {
    const linkPath = join(dir, name);
    let linked = false;
    try { symlinkSync(target, linkPath, kind); linked = true; } catch (err) { if (err?.code !== 'EPERM' && err?.code !== 'EACCES') throw err; }
    if (linked) {
      assert.throws(() => loadPlaybookRuntime({ overrideDir: dir, playbook: name.slice(0, -3) }), { code: E.BAD_ARGUMENT, message: /Unsafe override/i });
      rmSync(linkPath, { recursive: true, force: true });
    }
  }
});

test('tactical frames, sandbox classifyReceipt parity, and ScriptRunner/capability argument validation', async (t) => {
  assert.deepEqual(classifyReceipt({ reason: 'paused_by_reflex', dispatch: 'notSent', effects: 'partial' }), {
    outcome: 'paused_by_reflex', isUnknown: false, isPartial: true, isNotSent: true, isRejected: false, isReflexPause: true, canContinue: true,
  });
  for (const rec of [{ effects: 'unknown' }, { dispatch: 'inDoubt' }, { cursorUnknown: true }, { fenced: true },
    { dispatch: 'sent', confirmed: false }, { dispatch: 'notSent', hasPendingMutation: true }, { dispatch: 'notSent', fencedCells: [{}] }]) {
    assert.equal(classifyReceipt({ ...rec, reason: 'paused_by_reflex' }).outcome, 'unknown');
  }
  assert.equal(classifyReceipt({ status: 'rejected', dispatch: 'sent', confirmed: false }).outcome, 'rejected');
  assert.equal(classifyReceipt({ dispatch: 'notSent', confirmed: false }).outcome, 'not_sent');
  assert.equal(classifyReceipt({ dispatch: 'sent', effects: 'partial' }).outcome, 'partial');

  const dir = makeTempDir(t, 'gemini-ovo-tac-');
  writeFileSync(join(dir, 'helpers.js'), 'const preloadRev = globalThis.__GET_TACTICAL().rev; export const createHelpers = () => ({ preloadRev });');
  writeFileSync(join(dir, 'survey.js'), `export async function run(_p, ctx) {
    const frames = [ctx.helpers.preloadRev, ctx.tactical.rev];
    await ctx.mc.observe({ what: 'state' }); frames.push(ctx.tactical.rev);
    await ctx.mc.observe({ what: 'state' }); frames.push(lib.tactical().rev);
    try { await ctx.mc.observe({ what: 'state' }); } catch {}
    frames.push(lib.tactical().rev);
    const dry = { reason: 'paused_by_reflex', dispatch: 'sent', hasPendingMutation: false };
    return { frames, dim: ctx.tactical.dimension, frozen: Object.isFrozen(ctx.tactical.pose),
      hidden: !Object.keys(globalThis).includes('__GET_TACTICAL'),
      outcomes: [dry, { ...dry, hasPendingMutation: true }].map(globalThis.__PROTOCOL.classifyReceipt).map(r => r.outcome) };
  }`);
  const runner = new ScriptRunner({ overrideDir: dir });
  t.after(() => runner.close());
  const mk = (rev, dimension = 'overworld') => ({ epoch: 7, dimension, rev, pose: { x: 0 } });
  let tactical = mk(2), calls = 0;
  const h1 = runner.start({ playbook: 'survey', getTactical: () => tactical }, () => {
    tactical = [mk(3), mk(1), mk(0, 'the_nether')][calls++];
    if (calls === 3) throw new ContractError(E.BAD_ARGUMENT, 'bad');
    return {};
  });
  assert.deepEqual((await h1.done).returned, {
    frames: [2, 2, 3, 3, 0], dim: 'the_nether', frozen: true, hidden: true, outcomes: ['paused_by_reflex', 'unknown'],
  });
  await runner.waitForHandoff();
  const h2 = runner.start('return globalThis.__GET_TACTICAL();');
  assert.equal(h2.pid, h1.pid);
  assert.equal((await h2.done).returned, null);

  for (const badInv of [{ code: 'return 1;', wallMs: -1 }, { code: 'return 1;', returnedMaxChars: 8 }, { code: 42 }, { code: 'return 1;', playbook: 'survey' }]) {
    assert.throws(() => runner.start(badInv), { code: E.BAD_ARGUMENT });
  }
  assert.equal('timeoutMs' in validateCapabilityArgs('mc.move', { to: { x: 180, y: 64, z: 0 } }), false);
  assert.equal(validateCapabilityArgs('mc.move', { to: { x: 180, y: 64, z: 0 }, timeoutMs: 45_000 }).timeoutMs, 45_000);

  const fake = makeFakeEngine();
  const vh = new ScriptRunner({ engine: fake.engine, overrideDir: null }).start('return 1;', () => ({}));
  fake.emit({ type: 'call', n: 1, id: 'mc.cheat', args: {} });
  fake.emit({ type: 'call', n: 2, id: 'mc.observe', args: { what: 'state' }, oversize: true });
  await delay(10);
  fake.emit({ type: 'done', ok: true, text: '1', length: 1, logChars: 0, omittedLines: 0 });
  const vRes = await vh.done;
  const replies = fake.sent.filter((f) => f.type === 'reply');
  assert.equal(replies.find((f) => f.n === 1).error.code, E.API_UNKNOWN);
  assert.equal(replies.find((f) => f.n === 2).error.code, E.BAD_ARGUMENT);
  assert.equal(vRes.compactEligible, false);
});

test('read/write/say quotas, wallMs deadlines, runaway reaping, error serialization, and bounded output previews', async (t) => {
  const runner = new ScriptRunner({ wallMs: 8000, overrideDir: null });
  t.after(() => runner.close());

  let defaultCalls = 0, writeHits = 0, readHits = 0, sayHits = 0;
  const max = LIMITS.RUN_SCRIPT_MAX_API_CALLS;
  const defCap = await runner.run(`for(let i=0;i<${max + 1};i++){try{await mc.observe({what:"state"})}catch{}}`, () => ++defaultCalls);
  assert.deepEqual([defCap.error?.code, defCap.api_calls, defaultCalls], [E.LIMIT_EXCEEDED, max, max]);

  const highReads = await runner.run({
    code: 'for(let i=0;i<420;i++) await mc.observe({what:"state"}); return await mc.dig({pos:{x:1,y:64,z:0}});',
    maxReadCalls: 500, maxWriteCalls: 5,
  }, () => ({ effects: 'confirmed', broken: true }));
  assert.deepEqual([highReads.state, highReads.phases.read_calls, highReads.phases.write_calls], ['ok', 420, 1]);

  const wCap = await runner.run({ code: 'for(let i=0;i<5;i++){try{await mc.dig({pos:{x:i,y:64,z:0}})}catch{}}', maxWriteCalls: 3, maxReadCalls: 100 }, () => { writeHits++; return { effects: 'confirmed' }; });
  const rCap = await runner.run({ code: 'for(let i=0;i<6;i++){try{await mc.observe({what:"state"})}catch{}}', maxWriteCalls: 10, maxReadCalls: 4 }, () => { readHits++; return {}; });
  assert.deepEqual([wCap.error?.code, writeHits, rCap.error?.code, readHits], [E.LIMIT_EXCEEDED, 3, E.LIMIT_EXCEEDED, 4]);

  const sayCap = await runner.run({
    code: 'const o=[]; for(let i=0;i<7;i++) o.push(await mc.say({text:"m "+i})); return o;', maxWriteCalls: 400, maxReadCalls: 1600,
  }, (_id, a) => { sayHits++; return { status: 'ok', sent: true, text: a.text, effects: 'confirmed' }; });
  assert.deepEqual([sayHits, sayCap.returned[5].reason], [LIMITS.SCRIPT_MAX_SAY_CALLS, 'say_limit']);

  const errRes = await runner.run("return await mc.use({via:'block',aim:{pos:{x:0,y:64,z:0}},want:{block:'oak_planks'}})", () => {
    throw new ContractError(E.UNCONFIRMED_EFFECT, 'No server packet.', { details: { effects: 'unknown' } });
  });
  assert.deepEqual([errRes.error.code, errRes.effects], [E.UNCONFIRMED_EFFECT, 'unknown']);
  assert.match(errRes.stderr, /No server packet/);

  const started = Promise.withResolvers();
  const runaway = launch(t, 'await mc.observe({what:"state"}); while(true){}', () => { started.resolve(); return {}; });
  await started.promise; await delay(10);
  assert.equal((await runaway.stop()).state, 'stopped');

  const tight = await runner.run('while(true){}', () => ({}), { wallMs: 80 });
  assert.equal(tight.error?.code, E.TIMEOUT); assert.ok(tight.elapsed_ms < 1500);
  assert.equal((await runner.run('return 1;', () => ({}), { wallMs: 0 })).error?.code, E.TIMEOUT);
  const capped = new ScriptRunner({ wallMs: 80, overrideDir: null });
  t.after(() => capped.close());
  assert.equal((await capped.run('while(true){}', { dispatch: () => ({}), wallMs: 20_000 })).error?.code, E.TIMEOUT);

  // Bounded stdout & structured returned previews (12KB intact, tight cap, big object, short arrays n=1..6).
  const intact = await runner.run("return 'P'.repeat(12000);", () => ({}));
  assert.deepEqual([intact.returned.length, intact.truncated.returned_chars, intact.compactEligible], [12_000, 0, true]);

  const { engine: spy, frames } = makeSpyEngine(t);
  const previewRes = await launch(t, `console.log('trace'); const large = Array.from({length:200}, (_, i) => ({ i, text: '"\\\\'.repeat(2000) })); return { large, keys: Object.fromEntries(large.map(o => ['k'+o.i, o.i])) };`, () => ({}), { engine: spy }).done;
  const doneFrame = frames.find((f) => f.type === 'done');
  assert.equal(Object.hasOwn(doneFrame, 'logs'), false);
  assert.equal(frames.filter((f) => f.type === 'stdout').map((f) => f.text).join(''), 'trace');
  assert.ok(doneFrame.isJson && doneFrame.text.length <= LIMITS.RETURNED_MAX_CHARS);
  assert.deepEqual(previewRes.returned.large.filter((v) => typeof v === 'object').map((v) => v.i), [0, 1, 2, 197, 198, 199]);
  assert.equal(previewRes.returned.large[3], '... (+194 items omitted)');

  assert.equal((await runner.run("return Object.fromEntries(Array.from({length:4000},(_,i)=>['k'+i,i]))", () => ({}))).returned.__omitted__, '+3994 keys omitted');
  const tightRet = await runner.run("return 'Q'.repeat(12000);", () => ({}), { returnedMaxChars: 500 });
  assert.ok(JSON.stringify(tightRet.returned).length <= 500 && /chars omitted/.test(tightRet.returned));
  for (const len of [1, 2, 3, 6]) {
    const arrRes = await runner.run(`return Array.from({length:${len}},(_,i)=>'TAG_'+i+'_'+'X'.repeat(20000));`, () => ({}), { returnedMaxChars: 200 });
    assert.ok(Array.isArray(arrRes.returned) && JSON.stringify(arrRes.returned).length <= 200);
    const seen = new Set();
    for (const el of arrRes.returned) {
      const om = typeof el === 'string' && el.match(/\(\+?(-?\d+) items omitted\)/);
      if (om) assert.ok(Number(om[1]) > 0);
      const tm = typeof el === 'string' && el.match(/^TAG_(\d+)_/);
      if (tm) { assert.equal(seen.has(tm[1]), false); seen.add(tm[1]); }
    }
  }
});

test('write_fence, mutationRecord stop certainty, softYield, and real abortable + installDig763 clean abort', async (t) => {
  const began = Promise.withResolvers(), work = Promise.withResolvers();
  const hStop = launch(t, "console.log('before'); await mc.dig({pos:{x:1,y:64,z:2}});", () => { began.resolve(); return work.promise; });
  await began.promise;
  const stopRes = await hStop.stop();
  work.resolve({ effects: 'confirmed' });
  assert.deepEqual([stopRes.stdout, stopRes.effects], ['before', 'unknown']);
  assert.deepEqual(JSON.parse(stopRes.stderr.split('\n').at(-1)), { id: 'mc.dig', args: { pos: { x: 1, y: 64, z: 2 } }, status: 'interrupted', effects: 'unknown' });

  for (const [state, expected] of [['dry', 'confirmed'], ['confirmed', 'confirmed'], ['pending', 'unknown'], ['fenced', 'unknown']]) {
    const b = Promise.withResolvers(), w = Promise.withResolvers(), rec = createMutationRecord();
    const h = launch(t, 'await mc.move({to:{x:3,y:64,z:0}})', (_id, _a, op) => {
      op.mutationRecord = rec; rec.markInput(); rec.recordObservedPose({ x: 1, y: 64, z: 0 });
      if (state === 'pending' || state === 'confirmed') {
        const m = rec.beginMutation({ kind: 'block', cellKey: '2,64,0' });
        if (state === 'confirmed') rec.confirmMutation(m);
      }
      op.hasActiveWriteFence = () => state === 'fenced';
      b.resolve(); return w.promise;
    });
    await b.promise;
    const r = await h.stop(); w.resolve({ effects: 'confirmed' });
    assert.deepEqual([r.effects, Boolean(r.progress?.unconfirmed_count)], [expected, expected === 'unknown'], state);
  }

  const dry = { status: 'blocked', reason: 'write_fence', dispatch: 'notSent', effects: 'confirmed' };
  const okDig = { status: 'ok', dispatch: 'sent', broken: true, effects: 'confirmed' };
  for (const [name, receipt] of [['dry', dry], ['pending', dry], ['inDoubt', { ...dry, dispatch: 'inDoubt' }], ['unknown', { ...dry, effects: 'unknown' }]]) {
    const calls = [];
    const r = await launch(t, `const f = await mc.dig({pos:{x:1,y:64,z:0}});
      let sameErr = null;
      try { sameErr = await mc.dig({pos:{x:1,y:64,z:0}}); } catch (e) { sameErr = e.code; }
      const other = await mc.dig({pos:{x:2,y:64,z:0}});
      return [f, sameErr, other];`,
      (_id, { pos }, op) => {
        calls.push(pos.x);
        if (pos.x === 2) return okDig;
        op.mutationRecord = createMutationRecord();
        if (name === 'pending') op.mutationRecord.beginMutation({ kind: 'block', cellKey: '1,64,0' });
        op.hasActiveWriteFence = () => false;
        return receipt;
      }).done;
    const isDry = name === 'dry';
    assert.deepEqual(calls, isDry ? [1, 1, 2] : [1, 2], name);
    assert.equal(r.effects, isDry ? 'confirmed' : 'unknown', name);
    assert.deepEqual(r.returned[1], isDry ? dry : E.UNCONFIRMED_EFFECT, name);
    assert.deepEqual(r.returned[2], okDig, name);
  }

  // Pending ammo fences later writes; uncredited melee does not count as confirmed hit; softYield drains cleanly.
  const ammoCalls = [];
  const ammoRes = await launch(t, `await mc.attack({target:'zombie'}); await mc.attack({target:'skeleton'}); try { await mc.look({to:{x:1,y:64,z:3}}); } catch {} return await mc.observe({what:'state'});`,
    (id, args, op) => {
      ammoCalls.push(id);
      if (id === 'mc.observe') return { health: 20 };
      op.mutationRecord = createMutationRecord();
      if (args.target === 'skeleton') op.mutationRecord.beginMutation({ kind: 'ammo' });
      return { hits: 1, confirmedHits: 0, killed: false, killCredit: null, effects: 'confirmed' };
    }).done;
  assert.deepEqual(ammoCalls, ['mc.attack', 'mc.attack', 'mc.observe']);
  assert.deepEqual([ammoRes.effects, ammoRes.progress.confirmed?.hits], ['unknown', undefined]);

  for (const mode of ['return', 'throw']) {
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    const h = launch(t, 'await mc.dig({pos:{x:1,y:64,z:0}}); return 1;', async () => {
      entered.resolve(); await release.promise;
      if (mode === 'throw') throw new ContractError(E.INTERRUPTED, 'yield', { details: { dispatch: 'notSent', reason: 'yielded_to_owner' } });
      return { status: 'blocked', dispatch: 'notSent', reason: 'yielded_to_owner', effects: 'confirmed' };
    });
    await entered.promise;
    const yP = h.softYield(); release.resolve();
    const yRes = await yP;
    assert.deepEqual([yRes.state, yRes.effects, yRes.error], ['stopped', 'confirmed', undefined]);
  }

  // Real abortable + installDig763 + PlacementVerifier + cutBlock preserves aborted_clean & unlocks fence (MF-1).
  const pos = { x: 4, y: 64, z: 4 }, packets = [], client = new EventEmitter();
  const block = { name: 'stone', type: 1, stateId: 1, position: pos, diggable: true, hardness: 1.5, canHarvest: () => true, digTime: () => 500 };
  const tv = new TerrainView(null, { version: '1.20.1' });
  tv.at = (p) => {
    const s = Math.floor(p.y) === 63 || (Math.floor(p.x) === 4 && Math.floor(p.y) === 64 && Math.floor(p.z) === 4);
    return { loaded: true, fenced: false, solid: s, name: s ? 'stone' : 'air', stateId: s ? 1 : 0, properties: {}, shapes: s ? [[0, 0, 0, 1, 1, 1]] : [],
      minY: 0, maxY: s ? 1 : 0, isFullBlock: s, isSolidFloor: s, isAir: !s, isReplaceable: !s, isWater: false, isWaterVolume: false, isWaterlogged: false,
      isLava: false, isHazard: false, isPointedDripstone: false, isIce: false, isFalling: false, diggable: s, hardness: s ? 1.5 : 0, isClimbable: false, isWoodenDoorLike: false, isFoliageObstacle: false, isSoftCover: false };
  };
  const bot = Object.assign(new EventEmitter(), {
    _client: client, game: { dimension: 'overworld', gameMode: 'survival' },
    entity: { position: { x: 2.5, y: 64, z: 4.5 }, yaw: 0, pitch: 0, onGround: true, isInWater: false, effects: {} },
    heldItem: { name: 'iron_pickaxe', type: 100, count: 1, enchants: [] }, quickBarSlot: 0, inventory: { slots: [] },
    registry: { blocksByName: { stone: { id: 1, name: 'stone', hardness: 1.5, diggable: true, harvestTools: { 100: true } } }, itemsByName: {} },
    blockAt: () => block, digTime: () => 500, lookAt: async () => {}, swingArm: () => {}, stopDigging: () => {},
  });
  const ac = new AbortController();
  client.write = (name, data) => { packets.push({ name, data }); if (name === 'block_dig' && data.status === 0) queueMicrotask(() => ac.abort(new ContractError(E.INTERRUPTED, 'reflex_preempt'))); };
  installDig763(bot, { getEpoch: () => 1, getDimension: () => 'overworld', confirmTimeoutMs: 400 });
  const host = {
    epoch: 1, profile: { name: 'survival' }, session: { bot, activeDigKeys: new Map(), foregroundAnchors: [] },
    data: { blockLoot: { stone: { drops: [{ item: 'cobblestone' }] } } }, ledger: { item: (s) => (s === 36 ? bot.heldItem : null) },
    terrain: () => tv, ownAirSupply: () => 300, ownOxygenLevel: () => 20, track: (p) => Promise.resolve(p), rawBlock: () => block,
    workWitness: () => ({ ok: true, witness: { hit: { pos, normal: { x: -1, y: 0, z: 0 }, point: { x: 4, y: 64.5, z: 4.5 } } } }),
    miningChoice: () => ({ ok: true, timeMs: 500, item: bot.heldItem, swap: false }), equip: async () => {}, aimOnWire: async () => {},
    authoritativeItems: () => [{ slot: 36, name: 'iron_pickaxe', type: 100, count: 1 }], coupledDigCells: () => [pos], recordForegroundAnchor: () => {}, dimension: () => 'overworld',
  };
  const op = deriveOperationContext({ bot, epoch: 1, signal: ac.signal, guard: () => { if (ac.signal.aborted) throw ac.signal.reason; }, wait: (p) => abortable(host.track(p), ac.signal), mutationRecord: createMutationRecord() });
  const verifier = new PlacementVerifier(Object.assign(new EventEmitter(), { epoch: 1, dimension: () => 'overworld', authoritativeInventorySeq: () => 0, authoritativeCount: () => 0 }), { timeoutMs: 400, digConfirmTimeoutMs: 400 });
  const dnpCut = Object.assign(new DigAndPlaceDriver(host), {
    workWitness: host.workWitness,
    miningChoice: host.miningChoice,
    aimOnWire: host.aimOnWire,
    coupledDigCells: host.coupledDigCells,
  });
  await assert.rejects(() => dnpCut.cutBlock(block, pos, op, () => {}, verifier, {}), (err) => err?.details?.effects === FX.CONFIRMED && err?.details?.reason === 'aborted_clean');
  assert.deepEqual([verifier.isWriteLocked('4,64,4'), op.mutationRecord.hasPendingMutation(), packets.some((p) => p.name === 'block_dig' && p.data.status === 1)], [false, false, true]);
});

test('DiagnosticLedger folding, target-scoped pendingNotSent, priority eviction, fitRecord, compactEligible, and progress rollup', async (t) => {
  assert.equal(classifyDiagnosticRow({ id: 'mc.attack', status: 'ok', reason: 'no_target', hits: 0 }), 'clean');
  assert.equal(classifyDiagnosticRow({ id: 'mc.move', status: 'ok', reached: true, obtained: 1, reason: 'collected' }), 'clean');
  assert.equal(classifyDiagnosticRow('plain-err'), 'hard');
  assert.deepEqual(readDiagnosticRows({ stderr: '{"a":1}\nplain\n' }), [{ a: 1 }, 'plain']);
  assert.equal(renderDiagnosticRows([{ a: 1 }, 'plain']), '{"a":1}\nplain');

  // Direct DiagnosticLedger edge branches: cap < 2, string clipping, long unconfirmed/remaining array trimming, error coalescing.
  const tiny = new DiagnosticLedger(1); tiny.add({ id: 'mc.dig', broken: 1, effects: 'confirmed' }); assert.equal(tiny.omitted, 1);
  const strL = new DiagnosticLedger(20); strL.add('x'.repeat(50)); assert.ok(strL.render().length <= 20);
  const arrL = new DiagnosticLedger(220);
  arrL.add({ id: 'mc.use', effects: 'unknown', error: { code: E.TIMEOUT, message: 'm'.repeat(120) }, hint: 'h'.repeat(120),
    unconfirmed: [1, 2, 3, 4, 5, 6], remaining: [1, 2, 3, 4, 5, 6] }, 'k1');
  arrL.add({ id: 'mc.use', effects: 'unknown', error: { code: E.TIMEOUT, message: 'm2' }, unconfirmed: [6, 7] }, 'k1');
  assert.ok(arrL.render().length <= 220 && arrL.records()[0].count === 2);

  // 150 interleaved clean digs + 15 moves fold to 2 rows with compactEligible=true; benign no_target stays compactEligible.
  const folded = await launch(t, `for (let i = 0; i < 150; i++) { await mc.dig({ pos: { x: i, y: 64, z: 0 } }); if (i % 10 === 0) await mc.move({ to: { x: i, y: 64, z: 1 }, route: 'wilderness' }); }`,
    (id) => id === 'mc.dig' ? { status: 'ok', broken: true, obtained: 1, effects: 'confirmed' } : { status: 'ok', reached: true, effects: 'confirmed' }, { wallMs: 8000 }).done;
  assert.equal(folded.compactEligible, true);
  assert.equal(Object.keys(folded).includes('compactEligible') || Object.keys(folded).includes('progress'), false);
  const fRows = folded.stderr.split('\n').map(JSON.parse);
  assert.deepEqual([fRows.length, fRows.find((r) => r.id === 'mc.dig').calls, fRows.find((r) => r.id === 'mc.move').calls], [2, 150, 15]);
  assert.equal((await launch(t, "return await mc.attack({target:'zombie'});", () => ({ status: 'ok', hits: 0, confirmedHits: 0, effects: 'confirmed', reason: 'no_target' })).done).compactEligible, true);

  // compactEligible=false on caught read BAD_ARGUMENT, blocked read, failed move, or cross-target / unfenced window blockers.
  const badRead = await launch(t, "try{await mc.find({kind:'blocks',name:'stone',radius:-1})}catch{} await mc.observe({what:'state'}); return 1;",
    (id) => id === 'mc.observe' ? { status: 'blocked', reason: 'stale' } : {}).done;
  assert.deepEqual([badRead.state, badRead.effects, badRead.compactEligible], ['ok', 'confirmed', false]);
  assert.match(badRead.stderr, /stale/);

  const cross = await launch(t, `
    await mc.dig({pos:{x:10,y:64,z:10}}); await mc.dig({pos:{x:20,y:64,z:20}});
    await mc.attack({entityId:101}); await mc.attack({entityId:202});
    await mc.equip({item:'iron_pickaxe',destination:'hand'}); await mc.equip({item:'torch',destination:'hand'});
    await mc.move({entityId:9}); await mc.move({awayFrom:{x:12,y:64,z:3}});
    await mc.window({action:'move',from:28,to:0,count:1,windowId:4,generation:7});
    await mc.window({action:'move',from:28,to:1,count:1,windowId:5,generation:8});
    await mc.window({action:'move',from:28,to:0,count:1,windowId:4});
    await mc.window({action:'move',from:28,to:0,count:1,windowId:4});
    await mc.window({action:'click',slot:12,button:'left',windowId:4,generation:7});
    await mc.window({action:'click',slot:12,button:'right',windowId:4,generation:7});
  `, (id, a) => {
    if (id === 'mc.dig' && a.pos.x === 10) return { status: 'blocked', reason: 'out_of_reach', dispatch: 'notSent', at: a.pos, effects: 'confirmed' };
    if (id === 'mc.attack' && a.entityId === 101) return { status: 'blocked', reason: 'out_of_reach', dispatch: 'notSent', effects: 'confirmed' };
    if (id === 'mc.equip' && a.item === 'iron_pickaxe') return { status: 'blocked', reason: 'missing_item', dispatch: 'notSent', effects: 'confirmed' };
    if (id === 'mc.move' && a.entityId === 9) return { status: 'blocked', reached: false, reason: 'no_path', effects: 'confirmed' };
    if (id === 'mc.window' && a.windowId === 4 && a.generation === 7 && a.action === 'move') return { status: 'blocked', reason: 'slot_full', dispatch: 'notSent', effects: 'confirmed' };
    if (id === 'mc.window' && a.generation == null) return { status: 'blocked', reason: 'stale_win', dispatch: 'notSent', effects: 'confirmed' };
    if (id === 'mc.window' && a.button === 'left') return { status: 'blocked', reason: 'left_blocked', dispatch: 'notSent', effects: 'confirmed' };
    return { status: 'ok', broken: true, reached: true, hits: 1, confirmedHits: 1, equipped: true, count: 1, effects: 'confirmed' };
  }).done;
  assert.deepEqual([cross.compactEligible, cross.progress.recovered_blocked, cross.progress.first_blocker.id], [false, undefined, 'mc.window']);
  const crossRows = cross.stderr.split('\n').map(JSON.parse);
  for (const id of ['mc.dig', 'mc.attack', 'mc.equip', 'mc.move', 'mc.window']) {
    assert.ok(crossRows.some((r) => r.id === id && r.status === 'blocked'), `missing blocked row for ${id}`);
  }

  // Exact target retry folds into recovered_blocked with compactEligible=true.
  let digTry = 0, winTry = 0;
  const recovered = await launch(t, `await mc.dig({pos:{x:10,y:64,z:10}}); await mc.dig({pos:{x:20,y:64,z:20}}); await mc.dig({pos:{x:10,y:64,z:10}}); await mc.window({action:'click',slot:12,button:'left',windowId:4,generation:7}); await mc.window({action:'click',slot:12,button:'left',windowId:4,generation:7});`,
    (id, a) => {
      if (id === 'mc.dig' && a.pos.x === 10 && ++digTry === 1) return { status: 'blocked', reason: 'out_of_reach', dispatch: 'notSent', effects: 'confirmed' };
      if (id === 'mc.window' && ++winTry === 1) return { status: 'blocked', reason: 'transient_click', dispatch: 'notSent', effects: 'confirmed' };
      return { status: 'ok', broken: true, effects: 'confirmed' };
    }).done;
  assert.equal(recovered.compactEligible, true);
  assert.deepEqual(recovered.progress.recovered_blocked, { 'mc.dig:out_of_reach': 1, 'mc.window:transient_click': 1 });

  // Dispersed soft blockers fold preserving first sample; tight stderr preserves omitted/confirmedProgress/unconfirmed & actionable evidence.
  const dispersed = await launch(t, `for (let i = 0; i < 30; i++) await mc.dig({pos:{x:i,y:64,z:0}}); await mc.dig({pos:{x:0,y:64,z:2}});`,
    (_id, a) => a.pos.z === 2 ? { status: 'unconfirmed', effects: 'unknown', reason: 'confirm_timeout', unconfirmed: a.pos } : { status: 'blocked', dispatch: 'notSent', effects: 'confirmed', reason: 'out_of_reach' }).done;
  const dRows = dispersed.stderr.split('\n').map(JSON.parse);
  const softRow = dRows.find((r) => r.reason === 'out_of_reach');
  const unkRow = dRows.find((r) => r.reason === 'confirm_timeout');
  assert.deepEqual([dRows.length, softRow.calls, softRow.pos, unkRow.effects], [2, 30, { x: 0, y: 64, z: 0 }, 'unknown']);

  const rem = Array.from({ length: 10 }, (_, i) => ({ x: i, y: 64, z: 0 }));
  const tight = await launch(t, `await mc.window({action:'craft',item:'iron_ingot',count:2}); try { await mc.use({via:'block',aim:{pos:{x:7,y:64,z:7}},want:{block:'stone'}}); } catch {} for (let i = 0; i < 5; i++) await mc.window({action:'craft',item:'item_'+i,count:1});`,
    (id, a) => a.item === 'iron_ingot' ? { crafted: 2, confirmed: 2, remaining: rem, effects: 'confirmed' }
      : id === 'mc.use' ? (() => { throw new ContractError(E.TIMEOUT, 'confirm timed out', { details: { dispatch: 'inDoubt', pos: a.aim.pos, remaining: rem } }); })()
        : { obtained: 1, effects: 'confirmed' }, { stderrMaxChars: 240 }).done;
  const tRows = tight.stderr.split('\n').map(JSON.parse);
  assert.ok(tight.stderr.length <= 240 && tRows[0].omitted > 0 && tRows[0].confirmedProgress.crafted === 2 && tRows[0].effects === 'unknown');
  assert.deepEqual(tRows[0].unconfirmed, [{ x: 7, y: 64, z: 7 }]);
  assert.deepEqual(tight.progress.remaining, { count: 10, sample: rem.slice(0, 3) });

  const fitRow = JSON.parse((await launch(t, 'await mc.use({via:"block",aim:{pos:{x:2,y:3,z:4}}})', () => ({
    reason: 'x'.repeat(350), status: 'partial', effects: 'partial', remaining: 2, missing: { stone: 1 }, at: { x: 2, y: 3, z: 4 }, retryOn: 'inventory', blocker: { x: 2, y: 3, z: 4 }, confirmed: false,
  }), { stderrMaxChars: 163 }).done).stderr);
  assert.deepEqual([fitRow.retryOn, fitRow.at, fitRow.remaining, fitRow.missing], ['inventory', { x: 2, y: 3, z: 4 }, 2, { stone: 1 }]);
});

test('ChildProcessEngine warm-pool lifecycle, quiescence, handoff, fallback, replenish isolation, and worker-entry tainting', async (t) => {
  assert.throws(() => new JsEnginePort().start(() => {}), /must be implemented/);
  const cold = new ChildProcessEngine();
  assert.equal(cold.spare, null);
  assert.equal((await launch(t, 'return 1;', () => ({}), { engine: cold }).done).phases.prewarm_outcome, 'cold');
  await cold.close();
  assert.throws(() => cold.start(() => {}), /closed/);

  // Prewarm claimed_not_ready, ready_hit reuse (fresh ShadowRealm, fork_to_ready_ms=0), maxJobsPerWorker=2 recycle & concurrent replenish.
  const engine = new ChildProcessEngine({ prewarm: true, maxJobsPerWorker: 2 });
  const runner = new ScriptRunner({ engine, wallMs: 4000, overrideDir: null });
  t.after(() => runner.close());
  const firstSpare = engine.spare;
  assert.equal((await runner.run('globalThis.leak = 42; return 1;', () => ({}))).phases.prewarm_outcome, 'claimed_not_ready');
  await runner.waitForHandoff();
  assert.equal(engine.spare, firstSpare);

  const p2Rpc = Promise.withResolvers(), p2Rel = Promise.withResolvers();
  const h2 = runner.start('await mc.observe({what:"state"}); return typeof leak;', async () => { p2Rpc.resolve(); await p2Rel.promise; return {}; });
  assert.equal(h2.pid, firstSpare.pid);
  await p2Rpc.promise; await delay(10);
  const nextSpare = engine.spare;
  assert.ok(nextSpare && nextSpare.pid !== h2.pid);
  p2Rel.resolve();
  const r2 = await h2.done;
  assert.deepEqual([r2.returned, r2.phases.fork_to_ready_ms, r2.phases.prewarm_outcome], ['undefined', 0, 'ready_hit']);
  await nextSpare.readyPromise;
  assert.equal((await runner.run('return "third";', () => ({}))).phases.prewarm_outcome, 'ready_hit');
  await runner.waitForHandoff();

  // Unhealthy workers (unawaited RPC, floating rejection, RSS breach) are destroyed and replaced.
  const hUnawaited = runner.start('mc.observe({what:"state"}); return 1;', async () => { await delay(15); return {}; });
  await hUnawaited.done; await runner.waitForHandoff();
  assert.ok(engine.spare && engine.spare.pid !== hUnawaited.pid);

  await engine.spare.readyPromise;
  const taintedPid = engine.spare.pid;
  assert.equal((await runner.run('Promise.reject(new Error("leak")); return 2;', () => ({}))).returned, 2);
  await runner.waitForHandoff();
  assert.ok(engine.spare && engine.spare.pid !== taintedPid);

  const rssEngine = new ChildProcessEngine({ prewarm: true });
  const rssRunner = new ScriptRunner({ engine: rssEngine, wallMs: 4000, maxWorkerRssBytes: 1024, overrideDir: null });
  t.after(() => rssRunner.close());
  await rssEngine.spare.readyPromise;
  const overRssPid = rssEngine.spare.pid;
  assert.equal((await rssRunner.run('return 3;', () => ({}))).returned, 3);
  await rssRunner.waitForHandoff();
  assert.ok(rssEngine.spare && rssEngine.spare.pid !== overRssPid);
  await rssRunner.close();

  // Fake-engine lifecycle: draining ignores late calls, wallMs doesn't clobber done job, stop during finalize kills instead of pooling.
  {
    const f = makeFakeEngine(88901);
    const r = new ScriptRunner({ engine: f.engine, wallMs: 8, quiesceTimeoutMs: 12, overrideDir: null });
    let dispatches = 0; const inflight = Promise.withResolvers();
    const h = r.start('return 7;', () => { dispatches++; return inflight.promise; });
    f.emit({ type: 'call', n: 1, id: 'mc.dig', args: { pos: { x: 1, y: 64, z: 0 } } });
    await delay(5);
    f.emit({ type: 'done', ok: true, text: '7', length: 1, logChars: 0, omittedLines: 0 });
    f.emit({ type: 'call', n: 2, id: 'mc.observe', args: { what: 'state' } });
    inflight.resolve({ effects: 'confirmed' });
    const res = await h.done; await r.waitForHandoff();
    assert.deepEqual([res.state, res.returned, dispatches, f.sent.filter((x) => x.type === 'reply').length, f.state.killed], ['ok', 7, 1, 0, 1]);
  }
  {
    const f = makeFakeEngine(88902);
    const r = new ScriptRunner({ engine: f.engine, wallMs: 4000, quiesceTimeoutMs: 18, overrideDir: null });
    const h = r.start('return 7;', () => ({}));
    let doneResolved = false; void h.done.then(() => { doneResolved = true; });
    f.emit({ type: 'done', ok: true, text: '7', length: 1, logChars: 0, omittedLines: 0 });
    await new Promise(setImmediate);
    assert.deepEqual([doneResolved, f.state.released], [true, 0]);
    const stopP = h.stop();
    f.emit({ type: 'quiesced', ok: true, pendingRpc: 0, tainted: false, rssBytes: 1024 });
    assert.equal((await stopP).state, 'ok'); await r.waitForHandoff();
    assert.deepEqual([f.state.released, f.state.killed], [0, 1]);
  }

  // Fallback on failed start delivery, no replay on post-dispatch crash, replenish fresh() error isolation, and 0-orphan close().
  const uncaught = [], unhandled = [];
  const onU = (e) => uncaught.push(e), onR = (e) => unhandled.push(e);
  process.on('uncaughtException', onU); process.on('unhandledRejection', onR);
  t.after(() => { process.off('uncaughtException', onU); process.off('unhandledRejection', onR); });

  const fbEngine = new ChildProcessEngine({ prewarm: true });
  const fbRunner = new ScriptRunner({ engine: fbEngine, wallMs: 4000, overrideDir: null });
  t.after(() => fbRunner.close());
  const doomed = fbEngine.spare; await doomed.readyPromise;
  doomed.send = (_frame, cb) => { cb(new Error('not delivered')); doomed.kill(); };
  const fbRes = await fbRunner.run('return 17;', () => ({}));
  await fbRunner.waitForHandoff();
  assert.deepEqual([fbRes.returned, fbRes.phases.prewarm_outcome], [17, 'fallback']);

  await fbEngine.spare.readyPromise;
  let dispatchRuns = 0; const enteredCrash = Promise.withResolvers();
  const hCrash = fbRunner.start('await mc.observe({what:"state"}); return 1;', () => { dispatchRuns++; enteredCrash.resolve(); return new Promise(() => {}); });
  await enteredCrash.promise;
  process.kill(hCrash.pid, 'SIGKILL');
  assert.deepEqual([(await hCrash.done).state, dispatchRuns], ['error', 1]);

  const repEngine = new ChildProcessEngine({ prewarm: true, maxJobsPerWorker: 1 });
  const repRunner = new ScriptRunner({ engine: repEngine, wallMs: 4000, overrideDir: null });
  t.after(() => repRunner.close());
  await repEngine.spare.readyPromise;
  const origFresh = repEngine.fresh.bind(repEngine);
  repEngine.fresh = () => { throw new Error('EAGAIN spawn blocked'); };
  assert.equal((await repRunner.run('await mc.observe({what:"state"}); return "ok";', () => ({}))).returned, 'ok');
  await delay(15);
  assert.throws(() => repEngine.start(() => {}), /EAGAIN spawn blocked/);
  repEngine.fresh = origFresh;
  const sp2 = repEngine.scheduleReplenish(); await sp2.readyPromise;
  const activePid = sp2.pid;
  assert.ok(isAlivePid(activePid));
  await repRunner.close();
  assert.deepEqual([repEngine.children.size, isAlivePid(activePid), uncaught.length, unhandled.length], [0, false, 0, 0]);

  // Direct worker-entry.js idle fault & pendingRpc taint exits.
  for (const fault of ['unhandledRejection', 'uncaughtException']) {
    const { child, closed, next } = workerEntryChild(t, `process.on('message', ({ type, fault }) => { if (type !== 'test-fault') return; const e = new Error('idle'); if (fault === 'unhandledRejection') Promise.reject(e); else queueMicrotask(() => { throw e; }); });`);
    const { workerInitMs, ...readyFrame } = await next();
    assert.deepEqual(readyFrame, { type: 'ready' });
    assert.ok(typeof workerInitMs === 'number' && workerInitMs >= 0);
    child.send({ type: 'test-fault', fault });
    assert.equal(await next(), undefined);
    assert.deepEqual(await closed, [1, null]);
  }
  const { closed: pClosed, next: pNext, start: pStart } = workerEntryChild(t);
  const { workerInitMs: pInitMs, ...pReady } = await pNext();
  assert.deepEqual(pReady, { type: 'ready' });
  assert.ok(typeof pInitMs === 'number' && pInitMs >= 0);
  pStart('mc.observe({}); return 1;');
  assert.deepEqual([(await pNext()).type, (await pNext()).type], ['call', 'done']);
  const { rssBytes, ...qFrame } = await pNext();
  assert.deepEqual(qFrame, { type: 'quiesced', ok: false, pendingRpc: 1, tainted: false });
  assert.ok(rssBytes > 0);
  pStart('return 2;');
  assert.deepEqual([await pNext(), await pClosed], [undefined, [1, null]]);
});

test('ScriptRunner IPC inactivity watchdog kills synchronous infinite loops while sparing slow in-flight host RPCs', async (t) => {
  const runner = new ScriptRunner({ wallMs: 60_000, idleTimeoutMs: 250, overrideDir: null });
  t.after(() => runner.close());

  // 1. Pure synchronous infinite loop with 0 in-flight RPCs is SIGKILLed well before wallMs.
  const loopRes = await runner.run('while (true) {}', () => ({}), { wallMs: 60_000, idleTimeoutMs: 250 });
  assert.equal(loopRes.state, 'error');
  assert.equal(loopRes.error?.code, E.TIMEOUT);
  assert.match(loopRes.error?.message ?? '', /inactivity/i);
  assert.ok(loopRes.elapsed_ms < 1500, `expected <1500ms, got ${loopRes.elapsed_ms}ms`);

  // 2. Slow in-flight host RPC exceeding idleTimeoutMs is NOT killed while awaiting Body.
  const slowRes = await runner.run(
    'const r = await mc.wait({ durationMs: 350 }); return { ok: true, waited: r.waited };',
    async () => { await delay(350); return { waited: true, effects: 'confirmed' }; },
    { wallMs: 60_000, idleTimeoutMs: 120 },
  );
  assert.equal(slowRes.state, 'ok', JSON.stringify(slowRes.error));
  assert.deepEqual(slowRes.returned, { ok: true, waited: true });

  // 3. Watchdog resumes once in-flight RPC completes and kills a subsequent infinite loop.
  const afterRpcLoop = await runner.run(
    'await mc.wait({ durationMs: 200 }); while (true) {}',
    async () => { await delay(200); return { effects: 'confirmed' }; },
    { wallMs: 60_000, idleTimeoutMs: 150 },
  );
  assert.equal(afterRpcLoop.state, 'error');
  assert.equal(afterRpcLoop.error?.code, E.TIMEOUT);
  assert.ok(afterRpcLoop.elapsed_ms >= 180 && afterRpcLoop.elapsed_ms < 1500, `unexpected elapsed_ms=${afterRpcLoop.elapsed_ms}`);

  // 4. Explicit opt-out (0 or null) disables inactivity watchdog; negative values reject with BAD_ARGUMENT.
  const noIdle = await runner.run('return 99;', () => ({}), { idleTimeoutMs: 0 });
  assert.deepEqual([noIdle.state, noIdle.returned], ['ok', 99]);
  const nullIdle = await runner.run('return 100;', () => ({}), { idleTimeoutMs: null });
  assert.deepEqual([nullIdle.state, nullIdle.returned], ['ok', 100]);
  assert.throws(() => runner.start('return 1;', () => ({}), { idleTimeoutMs: -5 }), { code: E.BAD_ARGUMENT });
});
