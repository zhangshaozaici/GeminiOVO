#!/usr/bin/env node
/**
 * Unified static verification gate (`npm run verify:static`).
 *
 * Chains:
 *   1. `npm run typecheck && npm run build` (strict TS + Playbook checkJs + dist build)
 *   2. `tsconfig.playbooks.json` checkJs lock
 *   3. In-memory render check of all 7 API reference docs (`scripts/gen-api-docs.mjs`)
 *   4. Plugin manifest, MCP config, byte budgets & optional `--ci-installed` temp-dir install check
 *   5. Contracts surface guard (13 orthogonal `mc.*` primitives + 9 MCP tools + extractable `classifyReceipt`)
 *   6. Architecture boundaries & static AST guards (6-layer acyclic imports, zero TTS/LLM, legal `mc.*`, no `{ ...op }`)
 *   7. Playbook contract sync & UTF-8 preload budget guards (`sustain <= 116,500 B`, src/dist byte parity)
 *   8. Explicit TypeScript `any` ratchet (only allowed to go down, never up)
 *   9. Test directory naming & file size governance guard
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { createRequire, stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parse } from 'acorn';
import {
  buildSourceIndex,
  checkDeadCode,
  checkAntiLaziness,
  checkArchitectureCohesion,
  checkTestAntiTheatre,
} from './lib/agent-guards.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = resolve(ROOT, 'src');
const PLAYBOOKS_DIR = resolve(SRC, 'runner/playbooks');
const TEST_DIR = resolve(ROOT, 'test');

// Ratchet ceiling for type-position `any` tokens in `src/**/*.ts` (excluding `.d.ts`).
// Only lower these ceilings as `any` annotations are eliminated; never raise them.
export const MAX_EXPLICIT_ANY_BY_LAYER = Object.freeze({
  contracts: 0,
  policy: 0,
  bridge: 0,
  runner: 0,
  daemon: 0,
  body: 0,
});
export const MAX_EXPLICIT_ANY = 0;
export const UNIT_TEST_SOFT_MAX_LINES = 900;
export const UNIT_TEST_HARD_MAX_LINES = 1000;

const FORBIDDEN_TEST_NAME_RE = /(?:^|\/)(?:v\d+|[^/]*-v\d+|[^/]*part\d+|[^/]*regressions|[^/]*refactor)/i;

// Legacy/fake-sim directories are unconditionally forbidden.
const LEGACY_TEST_DIRS = ['fast', 'offline-sim', 'integration', 'e2e'];

const ALLOWED_LAYER_DEPS = Object.freeze({
  contracts: new Set(['contracts']),
  policy: new Set(['policy', 'contracts']),
  body: new Set(['body', 'contracts', 'policy']),
  runner: new Set(['runner', 'contracts']),
  daemon: new Set(['daemon', 'contracts', 'policy', 'runner', 'body']),
  bridge: new Set(['bridge', 'contracts']),
});

const ALLOWED_EXTERNAL_DEPS = Object.freeze({
  body: new Set(['mineflayer', 'prismarine-item', 'minecraft-data', 'vec3']),
  runner: new Set(['acorn']),
});

const FORBIDDEN_IMPORTS = [
  'openai',
  '@anthropic-ai/sdk',
  '@google/genai',
  'speak.js',
  'minimax',
  't2a_v2',
  'SpeechSynthesizer',
];

function runNpmScript(scriptName) {
  const isWin = process.platform === 'win32';
  const cmd = isWin ? 'cmd.exe' : 'npm';
  const args = isWin ? ['/d', '/s', '/c', `npm run ${scriptName}`] : ['run', scriptName];
  const res = spawnSync(cmd, args, { cwd: ROOT, stdio: 'inherit' });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`npm run ${scriptName} exited with code ${res.status ?? 1}`);
  }
}

function walkSource(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkSource(full));
    else if (entry.isFile() && !entry.name.endsWith('.d.ts') && (entry.name.endsWith('.ts') || entry.name.endsWith('.js'))) {
      out.push(full);
    }
  }
  return out;
}

function walkFiles(dir, prefix = '') {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full, rel));
    else if (entry.isFile()) out.push({ rel, full });
  }
  return out;
}

function externalPackageName(spec) {
  if (spec.startsWith('@')) {
    const parts = spec.split('/');
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : spec;
  }
  return spec.split('/')[0];
}

function walkAst(node, visitor) {
  if (!node || typeof node !== 'object') return;
  visitor(node);
  for (const child of Object.values(node)) {
    if (Array.isArray(child)) {
      for (const item of child) if (item && typeof item.type === 'string') walkAst(item, visitor);
    } else if (child && typeof child.type === 'string') {
      walkAst(child, visitor);
    }
  }
}

function extractSpecifiers(code, sourceFile = 'module.js') {
  const refs = [];
  const isTs = sourceFile.endsWith('.ts') || sourceFile.endsWith('.mts') || sourceFile.endsWith('.cts');
  const parseCode = isTs ? stripTypeScriptTypes(code, { mode: 'strip' }) : code;

  if (isTs && parseCode !== code) {
    const typeStmtRe = /\b(import|export)\s+type\b[\s\S]*?\bfrom\s*(['"])([^'"]+)\2/g;
    for (const m of code.matchAll(typeStmtRe)) {
      const start = m.index;
      const end = start + m[0].length;
      if (/^\s*$/.test(parseCode.slice(start, end))) {
        refs.push({ kind: m[1], spec: m[3] });
      }
    }
  }

  walkAst(parse(parseCode, { ecmaVersion: 'latest', sourceType: 'module', sourceFile }), (node) => {
    let kind;
    let source;
    switch (node.type) {
      case 'ImportDeclaration':
      case 'ImportExpression':
        kind = 'import';
        source = node.source;
        break;
      case 'ExportNamedDeclaration':
      case 'ExportAllDeclaration':
        kind = 'export';
        source = node.source;
        break;
      case 'CallExpression':
        if (node.callee.type === 'Identifier' && node.callee.name === 'require') {
          kind = 'require';
          source = node.arguments[0];
        }
        break;
    }
    if (source?.type === 'Literal' && typeof source.value === 'string') {
      refs.push({ kind, spec: source.value });
    } else if (source?.type === 'TemplateLiteral' && source.expressions.length === 0) {
      refs.push({ kind, spec: source.quasis[0].value.cooked });
    }
  });
  return refs;
}

function resolveRelative(file, { kind, spec }) {
  try {
    if (kind === 'require') {
      try {
        return createRequire(file).resolve(spec);
      } catch (err) {
        if (err.code !== 'MODULE_NOT_FOUND') throw err;
        const base = fileURLToPath(new URL(spec, pathToFileURL(file)));
        for (const candidate of [base + '.ts', resolve(base, 'index.ts'), resolve(base, 'index.js')]) {
          if (statSync(candidate, { throwIfNoEntry: false })?.isFile()) return realpathSync(candidate);
        }
        return null;
      }
    }
    const target = fileURLToPath(new URL(spec, pathToFileURL(file)));
    if (statSync(target, { throwIfNoEntry: false })?.isFile()) return realpathSync(target);
    const tsFallback = target.replace(/\.([mc])?js$/i, '.$1ts');
    if (tsFallback !== target && statSync(tsFallback, { throwIfNoEntry: false })?.isFile()) {
      return realpathSync(tsFallback);
    }
    return null;
  } catch (err) {
    if (err.code === 'MODULE_NOT_FOUND') return null;
    throw err;
  }
}

function cyclicGroups(graph) {
  const index = new Map();
  const low = new Map();
  const stack = [];
  const active = new Set();
  const cycles = [];
  function visit(v) {
    index.set(v, index.size);
    low.set(v, index.get(v));
    stack.push(v);
    active.add(v);
    for (const w of graph.get(v)) {
      if (!index.has(w)) {
        visit(w);
        low.set(v, Math.min(low.get(v), low.get(w)));
      } else if (active.has(w)) {
        low.set(v, Math.min(low.get(v), index.get(w)));
      }
    }
    if (low.get(v) !== index.get(v)) return;
    const component = [];
    let w;
    do {
      w = stack.pop();
      active.delete(w);
      component.push(w);
    } while (w !== v);
    if (component.length > 1 || graph.get(v).has(v)) cycles.push(component.sort());
  }
  for (const v of graph.keys()) if (!index.has(v)) visit(v);
  return cycles;
}

function isMcRef(node) {
  return (
    (node?.type === 'Identifier' && (node.name === 'mc' || node.name === 'activeMc')) ||
    (node?.type === 'MemberExpression' && !node.computed && node.property?.type === 'Identifier' && node.property.name === 'mc')
  );
}

function findPlaybookMcAccesses(code, sourceFile = 'playbook.js') {
  const ast = parse(code, { ecmaVersion: 'latest', sourceType: 'module', locations: true, sourceFile });
  const accesses = [];
  walkAst(ast, (node) => {
    if (node.type === 'MemberExpression' && isMcRef(node.object)) {
      if (!node.computed && node.property?.type === 'Identifier') {
        accesses.push({ name: node.property.name, line: node.loc?.start?.line ?? 0 });
      } else if (node.computed && node.property?.type === 'Literal' && typeof node.property.value === 'string') {
        accesses.push({ name: node.property.value, line: node.loc?.start?.line ?? 0 });
      }
      return;
    }
    if (node.type === 'VariableDeclarator' && node.id?.type === 'ObjectPattern' && isMcRef(node.init)) {
      for (const prop of node.id.properties ?? []) {
        if (prop.type !== 'Property') continue;
        if (!prop.computed && prop.key?.type === 'Identifier') {
          accesses.push({ name: prop.key.name, line: prop.loc?.start?.line ?? 0 });
        } else if (prop.computed && prop.key?.type === 'Literal' && typeof prop.key.value === 'string') {
          accesses.push({ name: prop.key.value, line: prop.loc?.start?.line ?? 0 });
        }
      }
    }
  });
  return accesses;
}

function findBodyOpSpreads(code, sourceFile = 'body.ts') {
  const isTs = sourceFile.endsWith('.ts') || sourceFile.endsWith('.mts') || sourceFile.endsWith('.cts');
  const parseCode = isTs ? stripTypeScriptTypes(code, { mode: 'strip' }) : code;
  const ast = parse(parseCode, { ecmaVersion: 'latest', sourceType: 'module', locations: true, sourceFile });
  const spreads = [];
  walkAst(ast, (node) => {
    if (node.type === 'ObjectExpression') {
      for (const prop of node.properties ?? []) {
        if (prop.type === 'SpreadElement' && prop.argument?.type === 'Identifier' && prop.argument.name === 'op') {
          spreads.push({ line: prop.loc?.start?.line ?? 0 });
        }
      }
      return;
    }
    if (
      node.type === 'CallExpression' &&
      node.callee?.type === 'MemberExpression' &&
      !node.callee.computed &&
      node.callee.object?.type === 'Identifier' &&
      node.callee.object.name === 'Object' &&
      node.callee.property?.type === 'Identifier' &&
      node.callee.property.name === 'assign' &&
      Array.isArray(node.arguments) &&
      node.arguments.length >= 2 &&
      node.arguments[0]?.type === 'ObjectExpression' &&
      node.arguments.slice(1).some((arg) => arg?.type === 'Identifier' && arg.name === 'op')
    ) {
      spreads.push({ line: node.loc?.start?.line ?? 0 });
    }
  });
  return spreads;
}

function findClientChannelLeaks(code, sourceFile = 'file.ts') {
  const isTs = sourceFile.endsWith('.ts') || sourceFile.endsWith('.mts') || sourceFile.endsWith('.cts');
  const parseCode = isTs ? stripTypeScriptTypes(code, { mode: 'strip' }) : code;
  const ast = parse(parseCode, { ecmaVersion: 'latest', sourceType: 'module', locations: true, sourceFile });
  const hits = [];
  walkAst(ast, (node) => {
    if (
      node.type === 'MemberExpression' &&
      ((!node.computed && node.property?.type === 'Identifier' && node.property.name === '_client') ||
        (node.computed && node.property?.type === 'Literal' && node.property.value === '_client'))
    ) {
      hits.push({ line: node.loc?.start?.line ?? 0 });
    }
  });
  return hits;
}

function findRawMetadataIndexReads(code, sourceFile = 'file.ts') {
  const isTs = sourceFile.endsWith('.ts') || sourceFile.endsWith('.mts') || sourceFile.endsWith('.cts');
  const parseCode = isTs ? stripTypeScriptTypes(code, { mode: 'strip' }) : code;
  const ast = parse(parseCode, { ecmaVersion: 'latest', sourceType: 'module', locations: true, sourceFile });
  const hits = [];
  walkAst(ast, (node) => {
    if (
      node.type === 'MemberExpression' &&
      node.computed &&
      node.property?.type === 'Literal' &&
      typeof node.property.value === 'number' &&
      Number.isInteger(node.property.value)
    ) {
      const obj = node.object?.type === 'ChainExpression' ? node.object.expression : node.object;
      if (
        obj?.type === 'MemberExpression' &&
        !obj.computed &&
        obj.property?.type === 'Identifier' &&
        obj.property.name === 'metadata'
      ) {
        hits.push({ line: node.loc?.start?.line ?? 0, index: node.property.value });
      }
    }
  });
  return hits;
}

function extractStaticString(node) {
  if (!node) return null;
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node.type === 'TemplateLiteral' && node.expressions.length === 0) {
    const cooked = node.quasis?.[0]?.value?.cooked;
    return typeof cooked === 'string' ? cooked : null;
  }
  return null;
}

function analyzePlaybookAstCode(code, sourceFile = 'playbook.js') {
  const ast = parse(code, { ecmaVersion: 'latest', sourceType: 'module', locations: true, sourceFile });
  const accessedParamKeys = new Set();
  const stringLiterals = new Set();
  const handledEnumValues = new Set();
  const forbiddenImports = [];
  const forbiddenChatCalls = [];

  const recordHandled = (node) => {
    const s = extractStaticString(node);
    if (s !== null) handledEnumValues.add(s);
  };

  walkAst(ast, (node) => {
    if (node.type === 'ImportDeclaration' || node.type === 'ImportExpression') {
      forbiddenImports.push(node.type);
    }
    if (node.type === 'CallExpression') {
      const line = node.loc?.start?.line ?? 0;
      if (node.callee?.type === 'Identifier' && node.callee.name === 'require') {
        forbiddenImports.push('require()');
      } else if (node.callee?.type === 'Identifier' && node.callee.name === 'narrate') {
        forbiddenChatCalls.push(`narrate() at line ${line}`);
      } else if (node.callee?.type === 'MemberExpression') {
        const propName = !node.callee.computed && node.callee.property?.type === 'Identifier'
          ? node.callee.property.name
          : (node.callee.computed && node.callee.property?.type === 'Literal' && typeof node.callee.property.value === 'string'
            ? node.callee.property.value
            : null);
        if (propName === 'narrate') {
          forbiddenChatCalls.push(`*.narrate() at line ${line}`);
        } else if (propName === 'say' && isMcRef(node.callee.object)) {
          forbiddenChatCalls.push(`mc.say() at line ${line}`);
        }
      }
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
    // Enum branch / dispatch / lookup references (excludes bare log/error message strings)
    if (node.type === 'SwitchCase') {
      recordHandled(node.test);
    } else if (node.type === 'BinaryExpression' && (node.operator === '===' || node.operator === '!==' || node.operator === '==' || node.operator === '!=')) {
      recordHandled(node.left);
      recordHandled(node.right);
    } else if (node.type === 'Property') {
      if (!node.computed && node.key?.type === 'Identifier') handledEnumValues.add(node.key.name);
      else recordHandled(node.key);
    } else if (node.type === 'ArrayExpression') {
      for (const el of node.elements ?? []) recordHandled(el);
    } else if (node.type === 'ConditionalExpression') {
      recordHandled(node.consequent);
      recordHandled(node.alternate);
    } else if (node.type === 'LogicalExpression' && (node.operator === '??' || node.operator === '||')) {
      recordHandled(node.right);
    } else if (node.type === 'AssignmentPattern') {
      recordHandled(node.right);
    } else if (
      node.type === 'CallExpression' &&
      node.callee?.type === 'MemberExpression' &&
      !node.callee.computed &&
      node.callee.property?.type === 'Identifier' &&
      (node.callee.property.name === 'has' || node.callee.property.name === 'includes' || node.callee.property.name === 'get')
    ) {
      for (const arg of node.arguments ?? []) recordHandled(arg);
    }
    const lit = extractStaticString(node);
    if (lit !== null) stringLiterals.add(lit);
  });

  return { accessedParamKeys, stringLiterals, handledEnumValues, forbiddenImports, forbiddenChatCalls };
}

function analyzePlaybookAst(filePath, cache = null) {
  if (cache?.has(filePath)) return cache.get(filePath);
  const result = analyzePlaybookAstCode(readFileSync(filePath, 'utf8'), filePath);
  cache?.set(filePath, result);
  return result;
}

export function countExplicitAnyByLayer(srcDir = SRC) {
  const byLayer = { contracts: 0, policy: 0, bridge: 0, runner: 0, daemon: 0, body: 0 };
  for (const file of walkSource(srcDir)) {
    if (!file.endsWith('.ts')) continue;
    const rel = relative(srcDir, file).replaceAll('\\', '/');
    const layer = rel.split('/')[0];
    const code = readFileSync(file, 'utf8');
    const stripped = stripTypeScriptTypes(code, { mode: 'strip' });
    let count = 0;
    for (const match of code.matchAll(/\bany\b/g)) {
      if (stripped.slice(match.index, match.index + 3) === '   ') {
        count++;
      }
    }
    byLayer[layer] = (byLayer[layer] ?? 0) + count;
  }
  return byLayer;
}

// Double assertions through `unknown` (`x as unknown as T`) defeat type checking.
// A match only counts when `stripTypeScriptTypes` blanks it out (type position), so
// occurrences inside comments or string/template literals are ignored.
export function findUnknownDoubleAssertions(srcDir = SRC) {
  const hits = [];
  for (const file of walkSource(srcDir)) {
    if (!file.endsWith('.ts') || file.endsWith('.d.ts')) continue;
    const rel = relative(srcDir, file).replaceAll('\\', '/');
    const code = readFileSync(file, 'utf8');
    if (!/\bas\s+unknown\s+as\b/.test(code)) continue;
    const stripped = stripTypeScriptTypes(code, { mode: 'strip' });
    for (const match of code.matchAll(/\bas\s+unknown\s+as\b/g)) {
      if (stripped.slice(match.index, match.index + match[0].length).trim() === '') {
        const line = code.slice(0, match.index).split('\n').length;
        hits.push(`${rel}:${line}`);
      }
    }
  }
  return hits;
}

export function countExplicitAnyInSrc(srcDir = SRC) {
  return Object.values(countExplicitAnyByLayer(srcDir)).reduce((sum, n) => sum + n, 0);
}

function checkArchitectureBoundaries(SCRIPT_CAPABILITIES) {
  const srcName = (file) => relative(SRC, file).replaceAll('\\', '/');

  // Scanner self-checks
  const syntheticImports = [
    "import /* load */ './side.js';",
    "import thing, {", "  alias as other", "} from './named.js';",
    "export * as api from './api.js'; export { 'public-name' as alias } from './public.js';",
    "const mod = import /* comment */ ('./dynamic.js', {}); require('../common');",
    "if (enabled) /['\"]/.test(text); import './after.js';",
    "if (other) /require('fake')/.test(text);",
    "import(('./dep.js')); require(('./second.js'));",
    "// import './line.js';", "/* require('./comment.js') */",
    '"export * from \'./quoted.js\'"; obj.require("./method.js");',
    "const pattern = /require('fake')/; import('./prefix/' + name);",
    "`require('./text.js') ${import('./expression.js')}`;",
  ].join('\n');
  assert.deepEqual(extractSpecifiers(syntheticImports).map((r) => r.spec), [
    './side.js', './named.js', './api.js', './public.js', './dynamic.js', '../common',
    './after.js', './dep.js', './second.js', './expression.js',
  ]);

  const selfFile = fileURLToPath(import.meta.url);
  const expectedContracts = resolve(SRC, 'contracts/index.ts');
  assert.equal(resolveRelative(selfFile, { kind: 'require', spec: '../src/contracts' }), expectedContracts);
  assert.equal(resolveRelative(selfFile, { kind: 'import', spec: '../src/contracts' }), null);
  assert.equal(resolveRelative(selfFile, { kind: 'import', spec: './missing-module.js' }), null);

  const syntheticGraph = new Map(
    Object.entries({ a: ['b'], b: ['a', 'c'], c: ['c'], d: ['b'], e: ['f'], f: [] }).map(([n, d]) => [n, new Set(d)])
  );
  assert.deepEqual(cyclicGroups(syntheticGraph).sort(), [['a', 'b'], ['c']]);

  const syntheticMc = `
    export async function run(p, ctx) {
      const { mc } = ctx;
      const { place: pFn } = mc;
      if (typeof mc.place === 'function') await ctx.mc.place({ pos: p.pos });
      await mc['teleport']({ to: p.pos });
      await mc.dig({ pos: p.pos });
      void pFn;
    }
  `;
  assert.deepEqual(findPlaybookMcAccesses(syntheticMc).map((a) => a.name), ['place', 'place', 'place', 'teleport', 'dig']);

  const syntheticOp = `
    export function bad(op: Record<string, any>) {
      const child = { ...op, guard: () => true };
      const child2 = Object.assign({}, op, { guard: () => true });
      return [child, child2];
    }
  `;
  assert.equal(findBodyOpSpreads(syntheticOp, 'synthetic.ts').length, 2);

  // walkSource skips directories containing only data or native code.
  for (const entry of readdirSync(SRC, { withFileTypes: true })) {
    if (entry.isDirectory() && !Object.hasOwn(ALLOWED_LAYER_DEPS, entry.name)) {
      assert.fail(`Unexpected src/${entry.name}/. Use an existing layer: ${Object.keys(ALLOWED_LAYER_DEPS).join(', ')}.`);
    }
  }

  // Real src/ graph scan
  const modules = new Map(
    walkSource(SRC).map((file) => [
      file,
      extractSpecifiers(readFileSync(file, 'utf8'), file).map((ref) =>
        ref.spec.startsWith('.') ? { ...ref, target: resolveRelative(file, ref) } : ref
      ),
    ])
  );
  assert.ok(modules.size >= 25, `Expected full framework files under src/, got ${modules.size}`);

  const graph = new Map([...modules.keys()].map((file) => [srcName(file), new Set()]));
  const unresolved = [];
  const layerViolations = [];
  const forbiddenHits = [];
  const importedExternalPkgs = new Set();

  for (const [file, refs] of modules) {
    const rel = srcName(file);
    const layer = rel.split('/')[0];
    const allowed = ALLOWED_LAYER_DEPS[layer];
    assert.ok(allowed, `Unexpected top-level directory under src/: ${layer}`);

    const code = readFileSync(file, 'utf8');
    for (const forbidden of FORBIDDEN_IMPORTS) {
      if (code.includes(forbidden)) {
        forbiddenHits.push(`${rel} contains forbidden reference "${forbidden}"`);
      }
    }

    for (const { kind, spec, target } of refs) {
      if (spec.startsWith('node:')) continue;
      if (!spec.startsWith('.')) {
        const pkgName = externalPackageName(spec);
        importedExternalPkgs.add(pkgName);
        if (!ALLOWED_EXTERNAL_DEPS[layer]?.has(pkgName)) {
          layerViolations.push(`${rel}: external package "${spec}" disallowed in layer "${layer}"`);
        }
        continue;
      }
      if (target === null) {
        unresolved.push(`${rel}: ${spec}`);
        continue;
      }
      if (modules.has(target)) {
        graph.get(rel).add(srcName(target));
      }
      const targetRel = srcName(target);
      if (targetRel.startsWith('..')) {
        layerViolations.push(`${rel}: imports outside src/ (${spec})`);
        continue;
      }
      const targetLayer = targetRel.split('/')[0];
      if (!allowed.has(targetLayer)) {
        layerViolations.push(`${rel}: layer "${layer}" must not import layer "${targetLayer}" (${spec})`);
      }
      if (layer === 'daemon' && targetLayer === 'body' && targetRel !== 'body/index.ts') {
        layerViolations.push(`${rel}: daemon must import body only via body/index.ts (${spec})`);
      }
    }
  }

  assert.deepEqual(unresolved, [], `Unresolved relative imports under src/:\n${unresolved.join('\n')}`);
  assert.deepEqual(cyclicGroups(graph), [], 'Cyclic dependency groups under src/');
  assert.deepEqual(layerViolations, [], `Architecture boundary violations:\n${layerViolations.join('\n')}`);
  assert.deepEqual(forbiddenHits, [], `Forbidden TTS/LLM references found:\n${forbiddenHits.join('\n')}`);

  // Published CLI modules are runtime code too. Dev-only scripts stay outside this check.
  const pkgJson = JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8'));
  for (const file of pkgJson.files.filter((name) => name.endsWith('.mjs'))) {
    for (const { spec } of extractSpecifiers(readFileSync(resolve(ROOT, file), 'utf8'), file)) {
      if (!spec.startsWith('.') && !spec.startsWith('node:')) importedExternalPkgs.add(externalPackageName(spec));
    }
  }
  const declaredProdDeps = new Set(Object.keys(pkgJson.dependencies ?? {}));
  const depParityViolations = [];
  for (const pkg of [...importedExternalPkgs].sort()) {
    if (!declaredProdDeps.has(pkg)) {
      depParityViolations.push(`Runtime imports external package "${pkg}" not declared in package.json dependencies`);
    }
  }
  for (const pkg of [...declaredProdDeps].sort()) {
    if (!importedExternalPkgs.has(pkg)) {
      depParityViolations.push(`package.json declares unused production dependency "${pkg}"`);
    }
  }
  assert.deepEqual(depParityViolations, [], `Dependency parity violations:\n${depParityViolations.join('\n')}`);

  // Legal mc.* accesses in playbooks
  const allowedMc = new Set(SCRIPT_CAPABILITIES.map((c) => c.id.replace(/^mc\./, '')));
  const pbFiles = readdirSync(PLAYBOOKS_DIR, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith('.js'))
    .map((e) => resolve(PLAYBOOKS_DIR, e.name));
  assert.ok(pbFiles.length >= 8, `Expected >= 8 playbook JS files, got ${pbFiles.length}`);

  const mcViolations = [];
  for (const file of pbFiles) {
    const rel = srcName(file);
    const code = readFileSync(file, 'utf8');
    for (const acc of findPlaybookMcAccesses(code, rel)) {
      if (!allowedMc.has(acc.name)) {
        mcViolations.push(`${rel}:${acc.line} references non-primitive mc.${acc.name}`);
      }
    }
  }
  assert.deepEqual(mcViolations, [], `Illegal mc.* accesses in playbooks:\n${mcViolations.join('\n')}`);

  // No shallow { ...op } spread under src/body/
  const bodyFiles = walkSource(resolve(SRC, 'body')).filter((f) => f.endsWith('.ts'));
  assert.ok(bodyFiles.length >= 20, `Expected >= 20 body TS files, got ${bodyFiles.length}`);
  const opViolations = [];
  for (const file of bodyFiles) {
    const rel = srcName(file);
    const code = readFileSync(file, 'utf8');
    for (const hit of findBodyOpSpreads(code, rel)) {
      opViolations.push(`${rel}:${hit.line} shallow-spreads { ...op }; use deriveOperationContext(op, ...) instead`);
    }
  }
  assert.deepEqual(opViolations, [], `Forbidden { ...op } spreads under src/body/:\n${opViolations.join('\n')}`);

  // Protocol isolation guard: no direct `_client` outside src/body/protocol/ (and bridge/daemon-client.ts)
  // and no raw `.metadata[N]` outside src/contracts/entity-metadata-1201.ts.
  const clientLeaks = [];
  const rawMetadataReads = [];
  for (const file of walkSource(SRC)) {
    if (!file.endsWith('.ts') || file.endsWith('.d.ts')) continue;
    const rel = srcName(file);
    const code = readFileSync(file, 'utf8');
    if (!rel.startsWith('body/protocol/') && rel !== 'bridge/daemon-client.ts') {
      for (const hit of findClientChannelLeaks(code, rel)) {
        clientLeaks.push(`${rel}:${hit.line} references ._client outside src/body/protocol/`);
      }
    }
    if (rel !== 'contracts/entity-metadata-1201.ts') {
      for (const hit of findRawMetadataIndexReads(code, rel)) {
        rawMetadataReads.push(`${rel}:${hit.line} reads raw .metadata[${hit.index}]; use entity-metadata-1201.ts helpers`);
      }
    }
  }
  assert.deepEqual(clientLeaks, [], `Direct ._client access outside src/body/protocol/:\n${clientLeaks.join('\n')}`);
  assert.deepEqual(rawMetadataReads, [], `Raw .metadata[N] access outside src/contracts/entity-metadata-1201.ts:\n${rawMetadataReads.join('\n')}`);

  const edges = [...graph.values()].reduce((n, deps) => n + deps.size, 0);
  return `${graph.size} modules, ${edges} edges, 0 cycles`;
}

function checkPlaybookContractSync({
  CONTRACT_PARAM_KEYS,
  PLAYBOOK_IDS,
  PLAYBOOK_SPECS,
  PLAYBOOK_DESCRIPTORS,
  PLAYBOOK_ALL_FILES,
  validatePlaybookParams,
  getCapability,
  validateCapabilityArgs,
  loadPlaybookRuntime,
}) {
  const allPlaybookFiles = [...PLAYBOOK_ALL_FILES];
  assert.ok(allPlaybookFiles.length >= PLAYBOOK_IDS.length, `Expected >= ${PLAYBOOK_IDS.length} zero-import playbook files`);

  // Scanner self-check for forbidden playbook chat calls (`narrate(` / `mc.say(`).
  const syntheticChat = analyzePlaybookAstCode(`
    const narrate = async () => null;
    export async function run(p, ctx) {
      await narrate('hi');
      await ctx.helpers.narrate('hi');
      await ctx.mc.say({ text: 'hi' });
      await mc['say']({ text: 'hi' });
    }
  `, 'synthetic-chat.js');
  assert.equal(syntheticChat.forbiddenChatCalls.length, 4, `Expected 4 chat-call hits, got ${syntheticChat.forbiddenChatCalls.join('; ')}`);

  const astCache = new Map();

  // 1. Zero imports or require() across all zero-import playbook JS files & compiled zero-import modules,
  //    plus zero `narrate(` or `mc.say(` calls across all `src/runner/playbooks/*.js` files.
  const importViolations = [];
  const chatCallViolations = [];
  for (const file of allPlaybookFiles) {
    const { forbiddenImports, forbiddenChatCalls } = analyzePlaybookAst(resolve(PLAYBOOKS_DIR, file), astCache);
    if (forbiddenImports.length > 0) importViolations.push(`${file}: ${forbiddenImports.join(', ')}`);
    if (forbiddenChatCalls.length > 0) chatCallViolations.push(`${file}: ${forbiddenChatCalls.join(', ')}`);
  }
  const diskPlaybookJsFiles = readdirSync(PLAYBOOKS_DIR, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith('.js'))
    .map((e) => e.name);
  for (const file of diskPlaybookJsFiles) {
    if (allPlaybookFiles.includes(file)) continue;
    const { forbiddenChatCalls } = analyzePlaybookAst(resolve(PLAYBOOKS_DIR, file), astCache);
    if (forbiddenChatCalls.length > 0) chatCallViolations.push(`${file}: ${forbiddenChatCalls.join(', ')}`);
  }
  const compiledZeroImportFiles = [
    'dist/contracts/item-catalog.js',
    'dist/contracts/item-catalog-extra.js',
    'dist/contracts/smelt-catalog.js',
    'dist/contracts/block-classes.js',
    'dist/contracts/entity-metadata-1201.js',
    'dist/contracts/food-catalog.js',
    'dist/contracts/mission-defaults.js',
    'dist/contracts/locale/zh-CN.js',
    'dist/runner/playbooks/acquire-helpers.js',
  ];
  for (const relPath of compiledZeroImportFiles) {
    const absPath = resolve(ROOT, relPath);
    if (!existsSync(absPath)) continue;
    const { forbiddenImports } = analyzePlaybookAst(absPath, astCache);
    if (forbiddenImports.length > 0) importViolations.push(`${relPath}: ${forbiddenImports.join(', ')}`);
  }
  assert.deepEqual(importViolations, [], `ShadowRealm zero-import files must have zero imports:\n${importViolations.join('\n')}`);
  assert.deepEqual(chatCallViolations, [], `Playbooks must not call narrate() or mc.say():\n${chatCallViolations.join('\n')}`);

  // 2. Every params.<key> declared in CONTRACT_PARAM_KEYS
  const undeclared = [];
  for (const id of PLAYBOOK_IDS) {
    const allowed = new Set(CONTRACT_PARAM_KEYS[id]);
    const { accessedParamKeys } = analyzePlaybookAst(resolve(PLAYBOOKS_DIR, `${id}.js`), astCache);
    for (const key of accessedParamKeys) {
      if (!allowed.has(key)) undeclared.push(`${id}.js accesses undeclared params.${key}`);
    }
  }
  assert.deepEqual(undeclared, [], `Undeclared params accesses found:\n${undeclared.join('\n')}`);

  // 3. Every declared enum discriminator handled in AST branch/dispatch/lookup contexts
  const checkedEnums = [
    ['survey', 'kind'],
    ['place', 'mode'],
    ['tend', 'action'],
    ['sustain', 'needs'],
    ['transfer', 'mode'],
    ['produce', 'method'],
    ['travel', 'intent'],
  ];
  const missingEnums = [];
  for (const [id, paramKey] of checkedEnums) {
    const specEnum = PLAYBOOK_SPECS[id]?.params?.[paramKey]?.enum;
    assert.ok(Array.isArray(specEnum) && specEnum.length > 0, `Expected enum array on ${id}.${paramKey}`);
    const { handledEnumValues } = analyzePlaybookAst(resolve(PLAYBOOKS_DIR, `${id}.js`), astCache);
    for (const enumVal of specEnum) {
      if (!handledEnumValues.has(enumVal)) missingEnums.push(`${id}.js does not branch/dispatch on ${paramKey}="${enumVal}"`);
    }
  }
  assert.deepEqual(missingEnums, [], `Unhandled contract enum values:\n${missingEnums.join('\n')}`);

  // 4. Cross-contract sync invariants
  const surveyExposedSpec = PLAYBOOK_SPECS.survey?.params?.exposedOnly;
  const findExposedSpec = getCapability('mc.find')?.params?.find((p) => p.name === 'exposedOnly');
  assert.ok(surveyExposedSpec && findExposedSpec);
  assert.equal(surveyExposedSpec.type, findExposedSpec.type);
  assert.match(surveyExposedSpec.type, /open_face/);
  for (const validExposed of [true, false, 'open_face', 'open_air']) {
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

  // 5. Quota maps & journey target schema parity
  const gather = validatePlaybookParams('gather', {
    quotas: { 'minecraft:raw_iron': 64, raw_gold: 64, diamond: 32 },
    basis: 'net_gain',
    workY: -54,
    yMin: -60,
    yMax: -55,
    maxBreakBudget: 2000,
    maxPlaceBudget: 0,
  });
  assert.deepEqual(gather.quotas, { raw_iron: 64, raw_gold: 64, diamond: 32 });
  assert.equal(gather.workY, -54);
  assert.equal(gather.net_gain, undefined);
  for (const badParams of [
    { quotas: {} }, { quotas: { diamond: 0 } }, { quotas: { diamond: 1.5 } },
    { quotas: { diamond: 1, 'minecraft:diamond': 2 } }, { quotas: { diamond: 1 }, count: 1 },
    { quotas: { diamond: 1 }, target: 1 }, { quotas: { diamond: 1 }, net_gain: 1 },
    { item: 'diamond', basis: 'stock' },
  ]) {
    assert.throws(() => validatePlaybookParams('gather', badParams), { code: 'BAD_ARGUMENT' });
  }
  assert.throws(() => validatePlaybookParams('sustain', { maxCrafts: -1 }), { code: 'BAD_ARGUMENT' });
  assert.throws(() => validatePlaybookParams('sustain', { minDurability: 0 }), { code: 'BAD_ARGUMENT' });
  assert.throws(() => validatePlaybookParams('travel', { to: { x: 0, y: 64, z: 0 }, workOp: 'dig' }), { code: 'BAD_ARGUMENT' });

  for (const goal of [
    { surface: true },
    { surface: { minY: -56, skyClearance: 8 } },
    { level: { y: -54, near: { x: 0.5, z: -4 }, range: 0 } },
    { overland: { x: 180, y: 73, z: -50 } },
    { overland: { x: 180, z: -50, range: 8 } },
  ]) {
    const [intent] = Object.keys(goal);
    const args = validateCapabilityArgs('mc.move', { ...goal, maxBreak: 0, maxPlace: 0 });
    const pb = validatePlaybookParams('travel', { intent, ...goal, maxBreak: 0, maxPlace: 0 });
    assert.deepEqual(args[intent], goal[intent]);
    assert.deepEqual(pb[intent], args[intent]);
    assert.equal(args.maxBreak, 0);
    assert.equal(pb.maxPlace, 0);
  }
  for (const badMove of [
    {},
    { surface: true, to: { x: 1, y: 64, z: 2 } },
    { level: { y: -54, near: { x: 1 } } },
    { level: { near: { x: 1, z: 2 } } },
    { surface: { skyClearance: -1 } },
    { overland: { x: 1, y: null, z: 2 } },
    { overland: { x: 1, z: 2, range: 9 } },
  ]) {
    assert.throws(() => validateCapabilityArgs('mc.move', badMove), { code: 'BAD_ARGUMENT' });
  }
  assert.equal(validatePlaybookParams('travel', { intent: 'retreat_home' }).route, 'safe');
  assert.equal(validatePlaybookParams('travel', { intent: 'surface' }).intent, 'surface');
  assert.throws(() => validatePlaybookParams('travel', { intent: 'level', overland: { x: 1, z: 2 } }), { code: 'BAD_ARGUMENT' });
  assert.throws(() => validatePlaybookParams('gather', { recoverDrops: true, item: '#ores' }), { code: 'BAD_ARGUMENT' });
  assert.equal(validatePlaybookParams('gather', { recoverDrops: true, item: 'iron_pickaxe' }).count, 1);
  assert.equal(validatePlaybookParams('survey', { target: '#containers', inspect: false }).target, '#containers');

  // 6. Receipt pruning & phantom reason literal guards
  const PHANTOM_REASONS = ['unstable_dig_stance'];
  for (const id of [...PLAYBOOK_IDS, 'core-helpers', 'container-helpers', 'craft-helpers']) {
    const source = readFileSync(resolve(PLAYBOOKS_DIR, `${id}.js`), 'utf8');
    assert.doesNotMatch(source, /effects\s*!==\s*['"]confirmed['"]|(?:reason|outcome)\s*===\s*['"]unconfirmed_effect['"]/);
  }
  for (const id of [...PLAYBOOK_IDS, 'core-helpers', 'container-helpers', 'craft-helpers', 'mining-helpers']) {
    const source = readFileSync(resolve(PLAYBOOKS_DIR, `${id}.js`), 'utf8');
    for (const phantom of PHANTOM_REASONS) {
      assert.equal(source.includes(phantom), false, `${id}.js must not reference removed phantom reason "${phantom}"`);
    }
  }

  // 7. UTF-8 budgets & per-playbook preload byte budgets for ALL 8 playbooks
  const ref = 'plugin/skills/play-minecraft/references/';
  for (const [file, max] of [
    [ref + 'playbooks-index.md', 4096],
    [ref + 'api-index.md', 12288],
    [ref + 'companion.md', 2048],
    ['plugin/rules/AGENTS.md', 4096],
  ]) {
    const bytes = statSync(resolve(ROOT, file)).size;
    assert.ok(bytes <= max, `${file}: ${bytes} > ${max}`);
  }
  const budgetSummary = [];
  let sustainBytes = 0;
  for (const id of PLAYBOOK_IDS) {
    const desc = PLAYBOOK_DESCRIPTORS[id];
    assert.ok(desc && Number.isInteger(desc.budgetBytes) && desc.budgetBytes > 0, `Missing budgetBytes on PLAYBOOK_DESCRIPTORS.${id}`);
    const rt = loadPlaybookRuntime({ playbook: id });
    assert.equal(rt.mode, 'single', `${id} builtin runtime must load in single mode`);
    const bytes = Buffer.byteLength(rt.preloadCode, 'utf8');
    assert.ok(bytes <= desc.budgetBytes, `${id} preload exceeded budget: ${bytes} > ${desc.budgetBytes} B`);
    if (id === 'sustain') sustainBytes = bytes;
    budgetSummary.push(`${id}=${bytes}/${desc.budgetBytes}`);
  }
  assert.ok(sustainBytes <= 116_500, `sustain preload: ${sustainBytes} > 116500`);

  // 8. src/dist byte parity & manifest.json SHA-256 verification
  const distDir = resolve(ROOT, 'dist/runner/playbooks');
  const manifestPath = resolve(distDir, 'manifest.json');
  assert.ok(existsSync(manifestPath), 'Missing dist/runner/playbooks/manifest.json; run npm run build');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  for (const file of allPlaybookFiles) {
    const srcBuf = readFileSync(resolve(PLAYBOOKS_DIR, file));
    const distBuf = readFileSync(resolve(distDir, file));
    assert.ok(srcBuf.equals(distBuf), `dist/runner/playbooks/${file} diverged from src/runner/playbooks/${file}`);
    const actualSha = createHash('sha256').update(distBuf).digest('hex');
    const manifestEntry = manifest.files?.[file];
    const expectedSha = typeof manifestEntry === 'string' ? manifestEntry : manifestEntry?.sha256;
    assert.equal(expectedSha, actualSha, `manifest.json sha256 mismatch for ${file}`);
  }

  return `${allPlaybookFiles.length} playbooks synced, ${budgetSummary.slice(0, 3).join(' ')} (all 8 within budget)`;
}

function checkTestGovernance() {
  const files = walkFiles(TEST_DIR);
  const violations = [];
  const warnings = [];

  for (const legacyDir of LEGACY_TEST_DIRS) {
    if (existsSync(resolve(TEST_DIR, legacyDir))) {
      violations.push(`Deprecated test directory is forbidden: test/${legacyDir}/`);
    }
  }

  for (const { rel, full } of files) {
    const topDir = rel.split('/')[0];

    if (LEGACY_TEST_DIRS.includes(topDir)) {
      violations.push(`File disallowed in deprecated directory test/${topDir}/: test/${rel}`);
      continue;
    }

    if (!['unit', 'helpers'].includes(topDir)) {
      violations.push(`Unexpected top-level path under test/: test/${rel} (allowed: unit/, helpers/)`);
      continue;
    }

    if (FORBIDDEN_TEST_NAME_RE.test(rel)) {
      violations.push(`Forbidden version/batch/regression test filename: test/${rel}`);
    }

    if (topDir === 'unit' && rel.endsWith('.test.js')) {
      const lineCount = readFileSync(full, 'utf8').split(/\r?\n/).length;
      if (lineCount > UNIT_TEST_HARD_MAX_LINES) {
        violations.push(`test/${rel} has ${lineCount} lines (hard limit <= ${UNIT_TEST_HARD_MAX_LINES})`);
      } else if (lineCount > UNIT_TEST_SOFT_MAX_LINES) {
        warnings.push(`test/${rel} has ${lineCount} lines (soft target <= ${UNIT_TEST_SOFT_MAX_LINES})`);
      }
    }
  }

  assert.deepEqual(violations, [], `Test governance violations:\n${violations.join('\n')}`);
  const summaryParts = [`${files.length} test files checked`];
  if (warnings.length > 0) {
    for (const w of warnings) console.warn(`[verify:static] WARN: ${w}`);
  }
  return summaryParts.join(', ');
}

export async function runVerifyStatic({ ciInstalled = false, skipBuild = false } = {}) {
  const steps = [];
  let failed = 0;

  async function runStep(label, fn) {
    const t0 = Date.now();
    try {
      const detail = await fn();
      const ms = Date.now() - t0;
      steps.push({ label, ok: true, ms, detail });
      console.log(`[verify:static] PASS ${label} (${ms}ms)${detail ? ` — ${detail}` : ''}`);
    } catch (err) {
      const ms = Date.now() - t0;
      failed++;
      steps.push({ label, ok: false, ms, error: err });
      console.error(`[verify:static] FAIL ${label} (${ms}ms): ${err?.message ?? err}`);
    }
  }

  // 1. Typecheck & Build (must precede dist/ imports)
  if (!skipBuild) {
    await runStep('typecheck-and-build', () => {
      runNpmScript('typecheck');
      runNpmScript('build');
      return 'tsconfig.json + tsconfig.playbooks.json + dist build ok';
    });
    if (failed > 0) {
      throw new Error('Static verification aborted: typecheck or build failed.');
    }
  }

  // 2. Lock checkJs: true & allowUnreachableCode: false across all tsconfigs
  await runStep('tsconfig-locks', () => {
    const playbooksCfg = JSON.parse(readFileSync(resolve(ROOT, 'tsconfig.playbooks.json'), 'utf8'));
    assert.equal(playbooksCfg?.compilerOptions?.checkJs, true, 'tsconfig.playbooks.json must keep compilerOptions.checkJs === true');
    for (const cfgName of ['tsconfig.json', 'tsconfig.playbooks.json', 'tsconfig.test.json']) {
      const cfg = JSON.parse(readFileSync(resolve(ROOT, cfgName), 'utf8'));
      assert.equal(
        cfg?.compilerOptions?.allowUnreachableCode,
        false,
        `${cfgName} must keep compilerOptions.allowUnreachableCode === false`
      );
    }
    return 'checkJs=true, allowUnreachableCode=false (3 tsconfigs)';
  });

  // Dynamic imports after build
  const { API_DOC_FILES, PLAYBOOKS_GLOBALS_DTS_REL, renderApiDocFiles, renderPlaybooksGlobalsDts } = await import(pathToFileURL(resolve(ROOT, 'scripts/gen-api-docs.mjs')).href);
  const { verifyPluginDir } = await import(pathToFileURL(resolve(ROOT, 'scripts/check-plugin.mjs')).href);
  const contracts = await import(pathToFileURL(resolve(ROOT, 'dist/contracts/index.js')).href);
  const { loadPlaybookRuntime } = await import(pathToFileURL(resolve(ROOT, 'dist/runner/playbook-loader.js')).href);

  // 3. API docs + playbooks globals.d.ts sync
  let renderedDocs = null;
  await runStep('api-docs-sync', () => {
    renderedDocs = renderApiDocFiles();
    const refDir = resolve(ROOT, 'plugin/skills/play-minecraft/references');
    const drifted = [];
    for (const name of API_DOC_FILES) {
      const full = resolve(refDir, name);
      let actual;
      try {
        actual = readFileSync(full, 'utf8').replace(/\r\n/g, '\n');
      } catch {
        drifted.push(`${name} (missing)`);
        continue;
      }
      if (actual !== renderedDocs[name]) drifted.push(name);
    }
    const globalsFull = resolve(ROOT, PLAYBOOKS_GLOBALS_DTS_REL);
    let actualGlobals;
    try {
      actualGlobals = readFileSync(globalsFull, 'utf8').replace(/\r\n/g, '\n');
    } catch {
      actualGlobals = null;
    }
    if (actualGlobals !== renderPlaybooksGlobalsDts()) {
      drifted.push(PLAYBOOKS_GLOBALS_DTS_REL);
    }
    assert.deepEqual(drifted, [], `API docs drifted (${drifted.join(', ')}); run npm run gen:api`);
    return `${API_DOC_FILES.length} reference docs + globals.d.ts in sync`;
  });

  // 4. Plugin package, workspace install parity & optional --ci-installed temp-dir install check
  await runStep(ciInstalled ? 'plugin-package+ci-installed' : 'plugin-package', async () => {
    const docs = renderedDocs ?? renderApiDocFiles();
    const srcRes = verifyPluginDir({ installed: false, docs });
    assert.ok(srcRes.ok, `Source plugin check failed:\n${srcRes.errors.join('\n')}`);

    const { STATIC_PLUGIN_FILES, installPlugin } = await import('./install-plugin.mjs');
    const wsPluginDir = resolve(ROOT, '.agents/plugins/gemini-ovo');
    if (existsSync(wsPluginDir)) {
      const wsDrifted = [];
      for (const rel of STATIC_PLUGIN_FILES) {
        const srcFull = resolve(ROOT, 'plugin', rel);
        const dstFull = resolve(wsPluginDir, rel);
        if (!existsSync(dstFull)) {
          wsDrifted.push(`${rel} (missing)`);
          continue;
        }
        const srcText = readFileSync(srcFull, 'utf8').replace(/\r\n/g, '\n');
        const dstText = readFileSync(dstFull, 'utf8').replace(/\r\n/g, '\n');
        if (srcText !== dstText) wsDrifted.push(rel);
      }
      assert.deepEqual(
        wsDrifted,
        [],
        `Workspace .agents/plugins/gemini-ovo drifted from plugin/ (${wsDrifted.join(', ')}); run npm run install:plugin`
      );
    }

    if (!ciInstalled) return existsSync(wsPluginDir) ? 'source + workspace .agents/plugins verified' : 'source plugin verified';

    const tmpTarget = mkdtempSync(join(tmpdir(), 'gemini-ovo-plugin-ci-'));
    const tmpPortable = mkdtempSync(join(tmpdir(), 'gemini-ovo-plugin-portable-ci-'));
    try {
      await installPlugin({ target: tmpTarget, createProfiles: false });
      const instRes = verifyPluginDir({ dir: tmpTarget, installed: true, docs });
      assert.ok(instRes.ok, `Installed plugin check failed:\n${instRes.errors.join('\n')}`);
      await installPlugin({ target: tmpPortable, portable: true, createProfiles: false });
      const portRes = verifyPluginDir({ dir: tmpPortable, installed: true, portable: true, docs });
      assert.ok(portRes.ok, `Portable plugin check failed:\n${portRes.errors.join('\n')}`);
    } finally {
      rmSync(tmpTarget, { recursive: true, force: true });
      rmSync(tmpPortable, { recursive: true, force: true });
    }
    return 'source + temp-dir installed (default + portable) plugin verified';
  });

  // 5. Contracts surface guard
  await runStep('contracts-surface', () => {
    assert.deepEqual(
      contracts.SCRIPT_CAPABILITIES.map((s) => [s.id, s.kind]),
      [
        ['mc.observe', 'read'],
        ['mc.find', 'read'],
        ['mc.wait', 'read'],
        ['mc.look', 'write'],
        ['mc.control', 'write'],
        ['mc.move', 'write'],
        ['mc.equip', 'write'],
        ['mc.use', 'write'],
        ['mc.dig', 'write'],
        ['mc.attack', 'write'],
        ['mc.drop', 'write'],
        ['mc.window', 'write'],
        ['mc.say', 'read'],
      ]
    );
    assert.deepEqual(contracts.MCP_TOOL_NAMES, ['status', 'connect', 'disconnect', 'say', 'get_events', 'run_script', 'stop', 'memory', 'blueprint']);
    const isExtractableFnDecl = (fn, name) =>
      typeof fn === 'function' && new RegExp(`^function\\s+${name}\\s*\\(`).test(fn.toString().trimStart());
    assert.equal(isExtractableFnDecl(() => ({}), 'classifyReceipt'), false, 'self-check: arrow fn must fail extractable check');
    assert.ok(
      isExtractableFnDecl(contracts.classifyReceipt, 'classifyReceipt'),
      'contracts.classifyReceipt must remain a named `export function classifyReceipt(...)` for ShadowRealm source extraction'
    );
    return '13 primitives, 9 MCP tools, extractable classifyReceipt';
  });

  // 6. Architecture boundaries & AST guards
  await runStep('architecture-boundaries', () => checkArchitectureBoundaries(contracts.SCRIPT_CAPABILITIES));

  // 7. Playbook contract sync & budgets
  await runStep('playbook-contract-sync', () =>
    checkPlaybookContractSync({ ...contracts, loadPlaybookRuntime })
  );

  // 8. Explicit `any` ratchet (total + per-layer caps)
  await runStep('explicit-any-ratchet', () => {
    const byLayer = countExplicitAnyByLayer(SRC);
    const count = Object.values(byLayer).reduce((sum, n) => sum + n, 0);
    const violations = [];
    for (const [layer, cap] of Object.entries(MAX_EXPLICIT_ANY_BY_LAYER)) {
      const actual = byLayer[layer] ?? 0;
      if (actual > cap) {
        violations.push(`${layer}: ${actual} > cap ${cap}`);
      }
    }
    assert.deepEqual(
      violations,
      [],
      `Per-layer explicit type-position \`any\` cap exceeded:\n${violations.join('\n')}`
    );
    assert.ok(
      count <= MAX_EXPLICIT_ANY,
      `Explicit type-position \`any\` count increased: ${count} > ceiling ${MAX_EXPLICIT_ANY}. Remove added \`any\` annotations.`
    );
    const doubleAssertions = findUnknownDoubleAssertions(SRC);
    assert.deepEqual(
      doubleAssertions,
      [],
      `Forbidden \`as unknown as\` double assertion in src/**/*.ts:\n${doubleAssertions.join('\n')}`
    );
    const breakdown = Object.entries(MAX_EXPLICIT_ANY_BY_LAYER)
      .map(([layer, cap]) => `${layer}=${byLayer[layer] ?? 0}/${cap}`)
      .join(' ');
    return `${count} / ${MAX_EXPLICIT_ANY} max (${breakdown}); as-unknown-as=${doubleAssertions.length}`;
  });

  // 9. Test directory naming & size governance
  await runStep('test-governance', () => checkTestGovernance());

  // 10–13. Single-pass permanent zero-debt & architecture CI gates
  const sourceIndex = buildSourceIndex(ROOT);
  const legacyLineCaps = JSON.parse(readFileSync(resolve(ROOT, 'scripts/ci-legacy-line-caps.json'), 'utf8'));
  await runStep('dead-code-gate', () => checkDeadCode(sourceIndex));
  await runStep('anti-laziness-gate', () => checkAntiLaziness(sourceIndex));
  await runStep('architecture-cohesion-gate', () => checkArchitectureCohesion(sourceIndex, legacyLineCaps));
  await runStep('test-anti-theatre-gate', () => checkTestAntiTheatre(TEST_DIR));

  if (failed > 0) {
    throw new Error(`verify:static failed (${failed}/${steps.length} check(s) failed).`);
  }
  console.log(`[verify:static] ALL ${steps.length} CHECKS PASSED.`);
}

const isMain = resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url);
if (isMain) {
  const argv = new Set(process.argv.slice(2));
  runVerifyStatic({
    ciInstalled: argv.has('--ci-installed'),
    skipBuild: argv.has('--skip-build'),
  }).catch((err) => {
    console.error(`[verify:static] FAILED: ${err?.message ?? err}`);
    process.exit(1);
  });
}
