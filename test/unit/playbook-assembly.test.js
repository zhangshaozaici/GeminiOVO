import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as contractsIndex from '../../dist/contracts/index.js';
import * as catalogsBarrel from '../../dist/contracts/catalogs.js';
import * as runtimeIoBarrel from '../../dist/contracts/runtime-io.js';
import * as protocolBarrel from '../../dist/contracts/protocol.js';
import * as localeZh from '../../dist/contracts/locale/zh-CN.js';
import {
  MCP_TOOLS,
  PLAYBOOK_ALL_FILES,
  PLAYBOOK_DESCRIPTORS,
  PLAYBOOK_HELPER_FILES,
  PLAYBOOK_IDS,
  SCRIPT_CAPABILITIES,
  getPlaybookDescriptor,
  matchResourceCategoryLabel,
} from '../../dist/contracts/index.js';
import {
  analyzePlaybookComposition,
  loadPlaybookRuntime,
} from '../../dist/runner/playbook-loader.js';
import { ScriptRunner } from '../../dist/runner/index.js';
import { ZERO_IMPORT_PLAYBOOK_FILES, assemblePlaybooks } from '../../scripts/copy-playbooks.mjs';

function makeTempDir(t, prefix = 'gemini-ovo-p5b-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('declarative contract registries, capability metadata, and domain subpath barrels stay aligned', () => {
  assert.ok(Buffer.byteLength(JSON.stringify(MCP_TOOLS), 'utf8') <= 5120);
  assert.equal(Object.keys(PLAYBOOK_DESCRIPTORS).length, PLAYBOOK_IDS.length);
  for (const id of PLAYBOOK_IDS) {
    const desc = getPlaybookDescriptor(id);
    assert.ok(desc, `missing descriptor for ${id}`);
    assert.equal(desc.id, id);
    assert.ok(Object.isFrozen(desc));
    assert.ok(typeof desc.category === 'string' && desc.category.length > 0);
    assert.ok(Array.isArray(desc.helpers) && desc.helpers.includes('core-helpers'));
    assert.ok(Array.isArray(desc.catalogs) && desc.catalogs.includes('item-catalog'));
    assert.equal(typeof desc.locale, 'boolean');
    assert.ok(Array.isArray(desc.composes));
    assert.ok(Number.isSafeInteger(desc.budgetBytes) && desc.budgetBytes > 0);
    assert.deepEqual(
      [desc.accounting.maxWriteCalls, desc.accounting.maxReadCalls, desc.accounting.maxSayCalls],
      [400, 1600, 5],
    );
    assert.ok(Array.isArray(desc.localeKeys));
  }
  for (const bad of ['missing', '__proto__', 'constructor', null, 42]) {
    assert.equal(getPlaybookDescriptor(bad), null);
  }

  assert.deepEqual(ZERO_IMPORT_PLAYBOOK_FILES, PLAYBOOK_ALL_FILES);
  assert.equal(PLAYBOOK_ALL_FILES.length, PLAYBOOK_IDS.length + PLAYBOOK_HELPER_FILES.length);

  for (const cap of SCRIPT_CAPABILITIES) {
    assert.ok(cap.kind === 'read' || cap.kind === 'write', cap.id);
    assert.ok(['sense', 'move', 'act', 'items'].includes(cap.domain), cap.id);
    assert.ok(['none', 'move', 'entity_or_pos', 'pos', 'window', 'item', 'id'].includes(cap.dedupKey), cap.id);
    assert.equal(typeof cap.recoverable, 'boolean', cap.id);
    assert.equal(cap.acquiresWriteLease, cap.kind === 'write', cap.id);
    assert.ok(typeof cap.sideEffects === 'string' && cap.sideEffects.length > 0, cap.id);
  }

  // Domain subpath barrels match root contracts barrel identically.
  assert.equal(catalogsBarrel.PICKAXE_TIERS, contractsIndex.PICKAXE_TIERS);
  assert.equal(catalogsBarrel.SMELT_COMPATIBILITY, contractsIndex.SMELT_COMPATIBILITY);
  assert.equal(catalogsBarrel.BLOCK_MATCH_GROUPS, contractsIndex.BLOCK_MATCH_GROUPS);
  assert.equal(catalogsBarrel.CROP_CATALOG, contractsIndex.CROP_CATALOG);
  assert.equal(catalogsBarrel.formatItemZh, contractsIndex.formatItemZh);
  assert.equal(runtimeIoBarrel.ContractError, contractsIndex.ContractError);
  assert.equal(runtimeIoBarrel.ERROR_CODES, contractsIndex.ERROR_CODES);
  assert.equal(runtimeIoBarrel.rotateLogIfNeeded, contractsIndex.rotateLogIfNeeded);
  assert.equal(runtimeIoBarrel.ensureSharedSecret, contractsIndex.ensureSharedSecret);
  assert.equal(runtimeIoBarrel.assertItemRef, contractsIndex.assertItemRef);
  assert.equal(protocolBarrel.LIMITS, contractsIndex.LIMITS);
  assert.equal(protocolBarrel.classifyReceipt, contractsIndex.classifyReceipt);
});

test('locale/zh-CN and zero-import contract/helper modules stay import-free and launcher-agnostic', () => {
  const zeroImportModules = [
    '../../dist/contracts/item-catalog.js',
    '../../dist/contracts/item-catalog-extra.js',
    '../../dist/contracts/smelt-catalog.js',
    '../../dist/contracts/survival-catalogs.js',
    '../../dist/contracts/block-classes.js',
    '../../dist/contracts/entity-metadata-1201.js',
    '../../dist/contracts/food-catalog.js',
    '../../dist/contracts/mission-defaults.js',
    '../../dist/contracts/locale/zh-CN.js',
    '../../dist/runner/playbooks/acquire-helpers.js',
  ];
  for (const rel of zeroImportModules) {
    const src = readFileSync(new URL(rel, import.meta.url), 'utf8');
    assert.doesNotMatch(src, /\bimport\b|\brequire\s*\(/, `${rel} must remain zero-import`);
  }

  for (const [k, hint] of Object.entries(localeZh.SURVIVAL_ERROR_HINTS_ZH)) {
    assert.ok(typeof hint === 'string' && hint.length > 0, k);
    assert.equal(/PCL2/i.test(hint), false, `hint ${k} must not hardcode PCL2`);
  }
  assert.equal(localeZh.formatItemZh('minecraft:diamond_pickaxe'), '钻石镐');
  assert.equal(localeZh.formatLocaleTemplate('produce_prep', { item: '铁锭' }), '开工啦，先把铁锭的材料理一理。');
  assert.equal(matchResourceCategoryLabel('还有多少钻石'), localeZh.RESOURCE_CATEGORY_LABELS_ZH.diamond);
  assert.equal(matchResourceCategoryLabel('铁锭够吗'), localeZh.RESOURCE_CATEGORY_LABELS_ZH.iron);

  // On-demand locale inlining: sustain omits __LOCALE_ZH definition while gather/produce define it.
  const sustainRt = loadPlaybookRuntime({ overrideDir: null, playbook: 'sustain' });
  const gatherRt = loadPlaybookRuntime({ overrideDir: null, playbook: 'gather' });
  const produceRt = loadPlaybookRuntime({ overrideDir: null, playbook: 'produce' });
  const defLocale = "Object.defineProperty(globalThis,'__LOCALE_ZH'";
  assert.equal(sustainRt.preloadCode.includes(defLocale), false);
  assert.equal(gatherRt.preloadCode.includes(defLocale), true);
  assert.equal(produceRt.preloadCode.includes(defLocale), true);
});

test('per-playbook preload byte budgets hold across all 8 playbooks and manifest.json is deterministic', (t) => {
  const sizes = Object.create(null);
  for (const id of PLAYBOOK_IDS) {
    const rt = loadPlaybookRuntime({ overrideDir: null, playbook: id });
    assert.equal(rt.mode, 'single', id);
    assert.equal(rt.preloadTrusted, true, id);
    assert.deepEqual(rt.includedPlaybooks, [id]);
    const bytes = Buffer.byteLength(rt.preloadCode, 'utf8');
    sizes[id] = bytes;
    const budget = PLAYBOOK_DESCRIPTORS[id].budgetBytes;
    assert.ok(bytes <= budget, `${id} preload ${bytes} B > budget ${budget} B`);
  }
  assert.ok(sizes.sustain <= 115_000, `sustain=${sizes.sustain}`);
  assert.ok(sizes.gather <= 115_000, `gather=${sizes.gather}`);
  assert.ok(sizes.produce <= 130_000, `produce=${sizes.produce}`);

  const manifestUrl = new URL('../../dist/runner/playbooks/manifest.json', import.meta.url);
  const rawBefore = readFileSync(manifestUrl, 'utf8');
  const manifest = JSON.parse(rawBefore);
  assert.equal(manifest.version, 1);
  for (const file of PLAYBOOK_ALL_FILES) {
    const entry = manifest.files[file];
    assert.ok(entry && typeof entry.sha256 === 'string', `missing manifest file ${file}`);
    const actualBuf = readFileSync(new URL(`../../dist/runner/playbooks/${file}`, import.meta.url));
    assert.equal(entry.bytes, actualBuf.length, file);
    assert.equal(entry.sha256, createHash('sha256').update(actualBuf).digest('hex'), file);
  }
  for (const id of PLAYBOOK_IDS) {
    assert.equal(manifest.playbooks[id].budgetBytes, PLAYBOOK_DESCRIPTORS[id].budgetBytes);
    assert.deepEqual(manifest.playbooks[id].helpers, [...PLAYBOOK_DESCRIPTORS[id].helpers]);
    assert.deepEqual(manifest.playbooks[id].catalogs, [...PLAYBOOK_DESCRIPTORS[id].catalogs]);
  }
  const tmpDist = makeTempDir(t, 'gvo-pb-asm-');
  assemblePlaybooks({ distDir: tmpDist });
  assert.equal(readFileSync(join(tmpDist, 'manifest.json'), 'utf8'), rawBefore);
});

test('AST override composition eliminates 341KB all-fallback cliff and resolves static/transitive/dynamic lib.run', async (t) => {
  const dir = makeTempDir(t, 'gemini-ovo-ast-ovr-');
  const allBytes = Buffer.byteLength(loadPlaybookRuntime({ overrideDir: null, mode: 'all' }).preloadCode, 'utf8');

  // 1. Single-file non-composing gather override stays single-mode and avoids the 341KB cliff.
  writeFileSync(
    join(dir, 'gather.js'),
    `export const META = Object.freeze({ id: 'gather', version: 2 });
     export async function run(p, ctx) {
       return { status: 'ok', tag: 'single-gather', zh: ctx.helpers.formatItemZh('diamond') };
     }\n`,
    'utf8',
  );
  const gatherOvr = loadPlaybookRuntime({ overrideDir: dir, playbook: 'gather' });
  const gatherOvrBytes = Buffer.byteLength(gatherOvr.preloadCode, 'utf8');
  assert.equal(gatherOvr.mode, 'single');
  assert.equal(gatherOvr.preloadTrusted, false);
  assert.deepEqual(gatherOvr.includedPlaybooks, ['gather']);
  assert.deepEqual(gatherOvr.overridesApplied, ['gather']);
  assert.ok(gatherOvrBytes < allBytes * 0.4, `expected single override (${gatherOvrBytes} B) << all (${allBytes} B)`);

  // 2. Static composing override survey -> travel -> place loads ONLY those 3 playbooks.
  writeFileSync(
    join(dir, 'survey.js'),
    `export const META = Object.freeze({ id: 'survey', version: 2 });
     export async function run(p, ctx) {
       const sub = await lib.run('travel', { to: { x: 1, y: 64, z: 1 } });
       return { status: 'ok', from: 'survey-ovr', sub };
     }\n`,
    'utf8',
  );
  writeFileSync(
    join(dir, 'travel.js'),
    `export const META = Object.freeze({ id: 'travel', version: 2 });
     export async function run(p, ctx) {
       const nested = await lib.run('place', { mode: 'light' });
       return { status: 'ok', from: 'travel-ovr', nested };
     }\n`,
    'utf8',
  );
  writeFileSync(
    join(dir, 'place.js'),
    `export const META = Object.freeze({ id: 'place', version: 2 });
     export async function run() { return { status: 'ok', from: 'place-ovr' }; }\n`,
    'utf8',
  );
  const composedRt = loadPlaybookRuntime({ overrideDir: dir, playbook: 'survey' });
  const composedBytes = Buffer.byteLength(composedRt.preloadCode, 'utf8');
  assert.equal(composedRt.mode, 'composed');
  assert.deepEqual(composedRt.includedPlaybooks, ['survey', 'place', 'travel']);
  assert.ok(composedBytes < allBytes * 0.5, `expected composed (${composedBytes} B) << all (${allBytes} B)`);

  const runner = new ScriptRunner({ wallMs: 5000, overrideDir: dir });
  t.after(() => runner.close());
  const gatherRun = await runner.run({ playbook: 'gather', params: { item: 'oak_log' } }, () => ({}));
  assert.equal(gatherRun.state, 'ok', JSON.stringify(gatherRun.error));
  assert.deepEqual(gatherRun.returned, { status: 'ok', tag: 'single-gather', zh: '钻石' });

  const composedRun = await runner.run({ playbook: 'survey', params: {} }, () => ({}));
  assert.equal(composedRun.state, 'ok', JSON.stringify(composedRun.error));
  assert.deepEqual(composedRun.returned, {
    status: 'ok',
    from: 'survey-ovr',
    sub: { status: 'ok', from: 'travel-ovr', nested: { status: 'ok', from: 'place-ovr' } },
  });

  // 3. Dynamic lib.run(expr) falls back safely to 'all'.
  const dynComp = analyzePlaybookComposition('export async function run(p) { return lib.run(p.next); }');
  assert.equal(dynComp.hasDynamicRun, true);
  const aliasComp = analyzePlaybookComposition('export async function run() { const fn = lib.run; return fn("travel"); }');
  assert.equal(aliasComp.hasDynamicRun, true);

  writeFileSync(
    join(dir, 'tend.js'),
    `export const META = Object.freeze({ id: 'tend', version: 2 });
     export async function run(p) {
       const next = p.target === 'wheat' ? 'place' : 'travel';
       return await lib.run(next, {});
     }\n`,
    'utf8',
  );
  const dynRt = loadPlaybookRuntime({ overrideDir: dir, playbook: 'tend' });
  assert.equal(dynRt.mode, 'all');
  assert.equal(dynRt.includedPlaybooks.length, PLAYBOOK_IDS.length);
});

test('sliced craft-helpers and acquire-helpers execute cleanly inside ShadowRealm for produce and sustain', async (t) => {
  const runner = new ScriptRunner({ wallMs: 5000, overrideDir: null });
  t.after(() => runner.close());

  // produce defines __CRAFT_HELPERS + smelt catalog, without defining __ACQUIRE_HELPERS.
  const produceRt = loadPlaybookRuntime({ overrideDir: null, playbook: 'produce' });
  assert.equal(produceRt.preloadCode.includes("'__ACQUIRE_HELPERS'"), false);
  assert.equal(produceRt.preloadCode.includes('"__ACQUIRE_HELPERS"'), false);
  assert.equal(produceRt.preloadCode.includes('"__CRAFT_HELPERS"'), true);

  let torchCount = 0;
  let stickCount = 2;
  let coalCount = 2;
  const produceRes = await runner.run(
    {
      playbook: 'produce',
      params: { item: 'torch', count: 4, method: 'craft', silent: true },
    },
    (id, args) => {
      if (id === 'mc.observe') {
        return {
          pos: { x: 0, y: 64, z: 0 },
          inventory: { torch: torchCount, stick: stickCount, coal: coalCount },
          emptySlots: 30,
          equipment: {},
        };
      }
      if (id === 'mc.find' && args.kind === 'recipes') {
        return { recipes: [{ item: 'torch', yield: 4, requiresTable: false, ingredients: { stick: 1, coal: 1 } }] };
      }
      if (id === 'mc.window' && args.action === 'craft') {
        stickCount -= 1;
        coalCount -= 1;
        torchCount += 4;
        return { status: 'ok', crafted: 4, effects: 'confirmed' };
      }
      return { status: 'ok', effects: 'confirmed' };
    },
  );
  assert.equal(produceRes.state, 'ok', JSON.stringify(produceRes.error));
  assert.equal(produceRes.returned.status, 'ok', JSON.stringify(produceRes.returned));

  // sustain defines both __CRAFT_HELPERS and __ACQUIRE_HELPERS.
  const sustainRt = loadPlaybookRuntime({ overrideDir: null, playbook: 'sustain' });
  assert.equal(sustainRt.preloadCode.includes('"__ACQUIRE_HELPERS"'), true);
  assert.equal(sustainRt.preloadCode.includes('"__CRAFT_HELPERS"'), true);

  const sustainRes = await runner.run(
    {
      playbook: 'sustain',
      params: { needs: ['food', 'tool'], minFood: 14 },
    },
    (id) => {
      if (id === 'mc.observe') {
        return {
          pos: { x: 0, y: 64, z: 0 },
          health: 20,
          food: 20,
          inventory: { cooked_beef: 8, iron_pickaxe: 1 },
          emptySlots: 30,
          equipment: { hand: 'iron_pickaxe' },
        };
      }
      return { status: 'ok', effects: 'confirmed' };
    },
  );
  assert.equal(sustainRes.state, 'ok', JSON.stringify(sustainRes.error));
  assert.equal(sustainRes.returned.status, 'ok');
});
