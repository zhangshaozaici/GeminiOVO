import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'acorn';
import { CONTRACT_PARAM_KEYS, PLAYBOOK_IDS, PLAYBOOK_SPECS, validatePlaybookParams } from '../../dist/contracts/playbooks.js';
import { getCapability, validateCapabilityArgs } from '../../dist/contracts/capabilities.js';
import { loadPlaybookRuntime } from '../../dist/runner/playbook-loader.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const PLAYBOOKS_DIR = resolve(ROOT, 'src/runner/playbooks');

function walkAst(node, visitor) {
  if (!node || typeof node !== 'object') return;
  visitor(node);
  for (const val of Object.values(node)) {
    if (Array.isArray(val)) {
      for (const item of val) {
        if (item && typeof item.type === 'string') walkAst(item, visitor);
      }
    } else if (val && typeof val.type === 'string') {
      walkAst(val, visitor);
    }
  }
}

function analyzePlaybookAst(filePath) {
  const code = readFileSync(filePath, 'utf8');
  const ast = parse(code, { ecmaVersion: 'latest', sourceType: 'module', sourceFile: filePath });

  const accessedParamKeys = new Set();
  const stringLiterals = new Set();
  const forbiddenImports = [];

  walkAst(ast, (node) => {
    if (node.type === 'ImportDeclaration' || node.type === 'ImportExpression') {
      forbiddenImports.push(node.type);
    }
    if (
      node.type === 'CallExpression' &&
      node.callee?.type === 'Identifier' &&
      node.callee.name === 'require'
    ) {
      forbiddenImports.push('require()');
    }

    if (node.type === 'MemberExpression' && node.object?.type === 'Identifier' && node.object.name === 'params') {
      if (!node.computed && node.property?.type === 'Identifier') {
        accessedParamKeys.add(node.property.name);
      } else if (node.computed && node.property?.type === 'Literal' && typeof node.property.value === 'string') {
        accessedParamKeys.add(node.property.value);
      }
    }

    if (
      node.type === 'VariableDeclarator' &&
      node.init?.type === 'Identifier' &&
      node.init.name === 'params' &&
      node.id?.type === 'ObjectPattern'
    ) {
      for (const prop of node.id.properties ?? []) {
        if (prop.type === 'Property') {
          if (!prop.computed && prop.key?.type === 'Identifier') accessedParamKeys.add(prop.key.name);
          else if (prop.key?.type === 'Literal' && typeof prop.key.value === 'string') accessedParamKeys.add(prop.key.value);
        }
      }
    }

    if (node.type === 'Literal' && typeof node.value === 'string') {
      stringLiterals.add(node.value);
    } else if (node.type === 'TemplateLiteral' && node.expressions.length === 0) {
      const cooked = node.quasis?.[0]?.value?.cooked;
      if (typeof cooked === 'string') stringLiterals.add(cooked);
    }
  });

  return { accessedParamKeys, stringLiterals, forbiddenImports };
}

test('playbook-contract-sync: helpers and all 8 playbooks contain zero imports or require()', () => {
  const files = ['helpers', 'core-helpers', 'container-helpers', 'craft-helpers', 'box-helpers', 'mining-helpers', ...PLAYBOOK_IDS];
  const violations = [];
  for (const name of files) {
    const filePath = resolve(PLAYBOOKS_DIR, `${name}.js`);
    const { forbiddenImports } = analyzePlaybookAst(filePath);
    if (forbiddenImports.length > 0) {
      violations.push(`${name}.js: ${forbiddenImports.join(', ')}`);
    }
  }
  assert.deepEqual(violations, [], `ShadowRealm single-file playbooks must have zero imports:\n${violations.join('\n')}`);
});

test('playbook-contract-sync: every params.<key> accessed in all 8 playbooks is declared in CONTRACT_PARAM_KEYS', () => {
  const undeclared = [];
  for (const id of PLAYBOOK_IDS) {
    const allowed = new Set(CONTRACT_PARAM_KEYS[id]);
    const filePath = resolve(PLAYBOOKS_DIR, `${id}.js`);
    const { accessedParamKeys } = analyzePlaybookAst(filePath);
    for (const key of accessedParamKeys) {
      if (!allowed.has(key)) {
        undeclared.push(`${id}.js accesses undeclared params.${key}`);
      }
    }
  }
  assert.deepEqual(undeclared, [], `Undeclared params accesses found:\n${undeclared.join('\n')}`);
});

test('playbook-contract-sync: every declared enum value for core playbook discriminators is handled in playbook source', () => {
  const checkedEnums = [
    ['survey', 'kind'],
    ['place', 'mode'],
    ['tend', 'action'],
    ['sustain', 'needs'],
    ['transfer', 'mode'],
    ['produce', 'method'],
    ['travel', 'intent'],
  ];

  const missing = [];
  for (const [id, paramKey] of checkedEnums) {
    const specEnum = PLAYBOOK_SPECS[id]?.params?.[paramKey]?.enum;
    assert.ok(Array.isArray(specEnum) && specEnum.length > 0, `Expected enum array on ${id}.${paramKey}`);
    const filePath = resolve(PLAYBOOKS_DIR, `${id}.js`);
    const { stringLiterals } = analyzePlaybookAst(filePath);
    for (const enumVal of specEnum) {
      if (!stringLiterals.has(enumVal)) {
        missing.push(`${id}.js does not handle ${paramKey}="${enumVal}"`);
      }
    }
  }
  assert.deepEqual(missing, [], `Unhandled contract enum values:\n${missing.join('\n')}`);
});

test('playbook-contract-sync: survey exposedOnly matches mc.find contract and Stream K capability specs stay synced', () => {
  const surveyExposedSpec = PLAYBOOK_SPECS.survey?.params?.exposedOnly;
  const findExposedSpec = getCapability('mc.find')?.params?.find((p) => p.name === 'exposedOnly');
  assert.ok(surveyExposedSpec && findExposedSpec);
  assert.equal(surveyExposedSpec.type, findExposedSpec.type);
  assert.match(surveyExposedSpec.type, /open_face/);

  for (const validExposed of [true, false, 'open_face']) {
    assert.equal(validatePlaybookParams('survey', { exposedOnly: validExposed }).exposedOnly, validExposed);
    assert.equal(validateCapabilityArgs('mc.find', { kind: 'blocks', name: 'stone', exposedOnly: validExposed }).exposedOnly, validExposed);
  }
  for (const badExposed of ['invalid', 1, null]) {
    assert.throws(() => validatePlaybookParams('survey', { exposedOnly: badExposed }));
    assert.throws(() => validateCapabilityArgs('mc.find', { kind: 'blocks', name: 'stone', exposedOnly: badExposed }));
  }

  const useCap = getCapability('mc.use');
  assert.match(useCap.params.find((p) => p.name === 'gesture').type, /"fire"/);
  assert.equal(validateCapabilityArgs('mc.use', { via: 'held', gesture: 'fire' }).gesture, 'fire');
  assert.throws(() => validateCapabilityArgs('mc.use', { via: 'block', gesture: 'fire', aim: { pos: { x: 0, y: 64, z: 0 } } }));

  const attackCap = getCapability('mc.attack');
  assert.equal(attackCap.params.find((p) => p.name === 'mode')?.type, '"melee"|"ranged"|"auto"');
  assert.equal(validateCapabilityArgs('mc.attack', { mode: 'ranged', radius: 32 }).radius, 32);
  assert.throws(() => validateCapabilityArgs('mc.attack', { radius: 33 }));
});

test('playbook contracts: quota maps reject mixed goals and keep work height separate from search bounds', () => {
  const gather = validatePlaybookParams('gather', {
    quotas: { 'minecraft:raw_iron': 64, raw_gold: 64, diamond: 32 }, basis: 'net_gain',
    workY: -54, yMin: -60, yMax: -55, maxBreakBudget: 2000, maxPlaceBudget: 0,
  });
  assert.deepEqual(gather.quotas, { raw_iron: 64, raw_gold: 64, diamond: 32 });
  assert.equal(gather.workY, -54);
  assert.equal(gather.net_gain, undefined);
  for (const params of [
    { quotas: {} }, { quotas: { diamond: 0 } }, { quotas: { diamond: 1.5 } },
    { quotas: { diamond: 1, 'minecraft:diamond': 2 } }, { quotas: { diamond: 1 }, count: 1 },
    { quotas: { diamond: 1 }, target: 1 }, { quotas: { diamond: 1 }, net_gain: 1 },
    { item: 'diamond', basis: 'stock' },
  ]) assert.throws(() => validatePlaybookParams('gather', params), { code: 'BAD_ARGUMENT' });
  assert.throws(() => validatePlaybookParams('sustain', { maxCrafts: -1 }), { code: 'BAD_ARGUMENT' });
  assert.throws(() => validatePlaybookParams('sustain', { minDurability: 0 }), { code: 'BAD_ARGUMENT' });
  assert.throws(() => validatePlaybookParams('travel', { to: { x: 0, y: 64, z: 0 }, workOp: 'dig' }), { code: 'BAD_ARGUMENT' });
});

test('playbook receipt pruning: no blanket non-confirmed tests or unknown-by-reason', () => {
  for (const id of [...PLAYBOOK_IDS, 'core-helpers', 'container-helpers', 'craft-helpers']) {
    const source = readFileSync(resolve(PLAYBOOKS_DIR, id + '.js'), 'utf8');
    assert.doesNotMatch(source, /effects\s*!==\s*['"]confirmed['"]|(?:reason|outcome)\s*===\s*['"]unconfirmed_effect['"]/);
  }
});

test('journey targets share one schema across mc.move and travel', () => {
  for (const goal of [
    { surface: true }, { surface: { minY: -56, skyClearance: 8 } },
    { level: { y: -54, near: { x: 0.5, z: -4 }, range: 0 } },
    { overland: { x: 180, y: 73, z: -50 } }, { overland: { x: 180, z: -50, range: 8 } },
  ]) {
    const [intent] = Object.keys(goal);
    const args = validateCapabilityArgs('mc.move', { ...goal, maxBreak: 0, maxPlace: 0 });
    const pb = validatePlaybookParams('travel', { intent, ...goal, maxBreak: 0, maxPlace: 0 });
    assert.deepEqual(args[intent], goal[intent]);
    assert.deepEqual(pb[intent], args[intent]);
    assert.equal(args.maxBreak, 0);
    assert.equal(pb.maxPlace, 0);
  }
  for (const bad of [{}, { surface: true, to: { x: 1, y: 64, z: 2 } },
    { level: { y: -54, near: { x: 1 } } }, { level: { near: { x: 1, z: 2 } } },
    { surface: { skyClearance: -1 } }, { overland: { x: 1, y: null, z: 2 } }, { overland: { x: 1, z: 2, range: 9 } }]) {
    assert.throws(() => validateCapabilityArgs('mc.move', bad), { code: 'BAD_ARGUMENT' });
  }
  assert.equal(validatePlaybookParams('travel', { intent: 'retreat_home' }).route, 'safe');
  assert.equal(validatePlaybookParams('travel', { intent: 'surface' }).intent, 'surface');
  assert.throws(() => validatePlaybookParams('travel', { intent: 'level', overland: { x: 1, z: 2 } }), { code: 'BAD_ARGUMENT' });
  assert.throws(() => validatePlaybookParams('gather', { recoverDrops: true, item: '#ores' }), { code: 'BAD_ARGUMENT' });
  assert.equal(validatePlaybookParams('gather', { recoverDrops: true, item: 'iron_pickaxe' }).count, 1);
  assert.equal(validatePlaybookParams('survey', { target: '#containers', inspect: false }).target, '#containers');
});

test('V5.3 Brain and built-in sustain preloads fit the UTF-8 budgets', () => {
  const ref = 'plugin/skills/play-minecraft/references/';
  for (const [file, max] of [[ref + 'playbooks-index.md', 4096], [ref + 'api-index.md', 12288],
    [ref + 'companion.md', 2048], ['plugin/rules/AGENTS.md', 4096]]) {
    const bytes = statSync(resolve(ROOT, file)).size;
    assert.ok(bytes <= max, `${file}: ${bytes} > ${max}`);
  }
  const runtime = loadPlaybookRuntime({ playbook: 'sustain' });
  assert.equal(runtime.mode, 'single');
  const bytes = Buffer.byteLength(runtime.preloadCode);
  assert.ok(bytes <= 115_000, `sustain preload: ${bytes} > 115000`);
});

test('All 14 zero-import playbook and helper files match byte-for-byte between src/ and dist/', () => {
  const distDir = resolve(ROOT, 'dist/runner/playbooks');
  const files = [
    ...PLAYBOOK_IDS.map((id) => `${id}.js`),
    'helpers.js',
    'core-helpers.js',
    'container-helpers.js',
    'craft-helpers.js',
    'box-helpers.js',
    'mining-helpers.js',
  ];
  assert.equal(files.length, 14);
  for (const file of files) {
    const srcBuf = readFileSync(resolve(PLAYBOOKS_DIR, file));
    const distBuf = readFileSync(resolve(distDir, file));
    assert.ok(srcBuf.equals(distBuf), `dist/runner/playbooks/${file} diverged from src/runner/playbooks/${file}`);
  }
});

test('V7-F guard: playbooks never match removed phantom body reason literals', () => {
  const PHANTOM_REASONS = ['unstable_dig_stance'];
  for (const id of [...PLAYBOOK_IDS, 'core-helpers', 'container-helpers', 'craft-helpers', 'mining-helpers']) {
    const src = readFileSync(resolve(PLAYBOOKS_DIR, `${id}.js`), 'utf8');
    for (const phantom of PHANTOM_REASONS) {
      assert.equal(src.includes(phantom), false, `${id}.js must not reference removed phantom reason "${phantom}"`);
    }
  }
});
