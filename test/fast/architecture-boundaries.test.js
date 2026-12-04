import test from 'node:test';
import { parse } from 'acorn';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createRequire, stripTypeScriptTypes } from 'node:module';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SCRIPT_CAPABILITIES, MCP_TOOL_NAMES } from '../../dist/contracts/index.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const SRC = resolve(ROOT, 'src');

test('V6 script surface stays bounded to 13 orthogonal primitives and 8 MCP tools',()=>{
  assert.deepEqual(
    SCRIPT_CAPABILITIES.map(s=>[s.id,s.kind]),
    [
      ['mc.observe','read'],
      ['mc.find','read'],
      ['mc.wait','read'],
      ['mc.look','write'],
      ['mc.control','write'],
      ['mc.move','write'],
      ['mc.equip','write'],
      ['mc.use','write'],
      ['mc.dig','write'],
      ['mc.attack','write'],
      ['mc.drop','write'],
      ['mc.window','write'],
      ['mc.say','read'],
    ]
  );
  assert.deepEqual(MCP_TOOL_NAMES,['status','connect','disconnect','say','get_events','run_script','stop','memory']);
});

const ALLOWED_LAYER_DEPS = Object.freeze({
  contracts: new Set(['contracts']),
  policy: new Set(['policy', 'contracts']),
  body: new Set(['body', 'contracts', 'policy']),
  runner: new Set(['runner', 'contracts']),
  daemon: new Set(['daemon', 'contracts', 'policy', 'runner', 'body']),
  bridge: new Set(['bridge', 'contracts']),
});

const ALLOWED_EXTERNAL_DEPS = Object.freeze({
  body: new Set(['mineflayer', 'mineflayer-pathfinder', 'minecraft-data', 'vec3']),
  runner: new Set(['acorn']),
});

function externalPackageName(spec) {
  if (spec.startsWith('@')) {
    const parts = spec.split('/');
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : spec;
  }
  return spec.split('/')[0];
}

const FORBIDDEN_IMPORTS = [
  'openai',
  '@anthropic-ai/sdk',
  '@google/genai',
  'speak.js',
  'minimax',
  't2a_v2',
  'SpeechSynthesizer',
];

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

// Parse syntax without importing or evaluating the module. Only literal targets
// are statically knowable; nested calls and template substitutions still count.
// For .ts files, stripTypeScriptTypes blanks type-only syntax in place so acorn
// parses all runtime imports, while blanked `import/export type ... from '...'`
// spans are also recovered to enforce layer boundaries on type-only imports.
function extractSpecifiers(code, sourceFile = 'module.js') {
  const refs = [];
  const isTs = sourceFile.endsWith('.ts') || sourceFile.endsWith('.mts') || sourceFile.endsWith('.cts');
  const parseCode = isTs ? stripTypeScriptTypes(code, { mode: 'strip' }) : code;

  if (isTs && parseCode !== code) {
    const typeStmtRe = /\b(import|export)\s+type\b[\s\S]*?\bfrom\s*(['"])([^'"]+)\2/g;
    for (const m of code.matchAll(typeStmtRe)) {
      const start = m.index;
      const end = start + m[0].length;
      // Only accept matches that Node's TS parser genuinely stripped (blanked to spaces/newlines).
      if (/^\s*$/.test(parseCode.slice(start, end))) {
        refs.push({ kind: m[1], spec: m[3] });
      }
    }
  }

  function visit(node) {
    let kind, source;
    switch (node.type) {
      case 'ImportDeclaration': case 'ImportExpression':
        kind = 'import'; source = node.source; break;
      case 'ExportNamedDeclaration': case 'ExportAllDeclaration':
        kind = 'export'; source = node.source; break;
      case 'CallExpression':
        if (node.callee.type === 'Identifier' && node.callee.name === 'require') {
          kind = 'require'; source = node.arguments[0];
        }
    }
    if (source?.type === 'Literal' && typeof source.value === 'string') {
      refs.push({ kind, spec: source.value });
    } else if (source?.type === 'TemplateLiteral' && source.expressions.length === 0) {
      refs.push({ kind, spec: source.quasis[0].value.cooked });
    }
    for (const child of Object.values(node)) {
      if (Array.isArray(child)) child.forEach(n => { if (n?.type) visit(n); });
      else if (child?.type) visit(child);
    }
  }
  visit(parse(parseCode, { ecmaVersion: 'latest', sourceType: 'module', sourceFile }));
  return refs;
}

function resolveRelative(file, { kind, spec }) {
  try {
    // CommonJS tries file extensions and directory entrypoints; ESM does neither.
    if (kind === 'require') {
      try {
        return createRequire(file).resolve(spec);
      } catch (err) {
        if (err.code !== 'MODULE_NOT_FOUND') throw err;
        // Allow NodeNext TS directory/extension fallback during progressive migration.
        const base = fileURLToPath(new URL(spec, pathToFileURL(file)));
        for (const candidate of [base + '.ts', resolve(base, 'index.ts'), resolve(base, 'index.js')]) {
          if (statSync(candidate, { throwIfNoEntry: false })?.isFile()) return realpathSync(candidate);
        }
        return null;
      }
    }
    const target = fileURLToPath(new URL(spec, pathToFileURL(file)));
    if (statSync(target, { throwIfNoEntry: false })?.isFile()) return realpathSync(target);
    // Match TS NodeNext relative import rewriting (.js -> .ts, .mjs -> .mts, .cjs -> .cts).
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

// Tarjan components: report every cyclic group, including a module importing itself.
function cyclicGroups(graph) {
  const index = new Map(), low = new Map(), stack = [], active = new Set(), cycles = [];
  function visit(v) {
    index.set(v, index.size); low.set(v, index.get(v));
    stack.push(v); active.add(v);
    for (const w of graph.get(v)) {
      if (!index.has(w)) {
        visit(w);
        low.set(v, Math.min(low.get(v), low.get(w)));
      } else if (active.has(w)) low.set(v, Math.min(low.get(v), index.get(w)));
    }
    if (low.get(v) !== index.get(v)) return;
    const component = [];
    let w;
    do {
      w = stack.pop(); active.delete(w); component.push(w);
    } while (w !== v);
    if (component.length > 1 || graph.get(v).has(v)) cycles.push(component.sort());
  }
  for (const v of graph.keys()) if (!index.has(v)) visit(v);
  return cycles;
}

const modules = new Map(walkSource(SRC).map(file => [file, extractSpecifiers(readFileSync(file, 'utf8'), file).map(ref =>
  ref.spec.startsWith('.') ? { ...ref, target: resolveRelative(file, ref) } : ref)]));
const srcName = file => relative(SRC, file).replaceAll('\\', '/');

test('literal dependency scanner handles all import forms without reading comments or string contents', () => {
  const code = [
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
  assert.deepEqual(extractSpecifiers(code).map(r => r.spec), [
    './side.js','./named.js','./api.js','./public.js','./dynamic.js','../common',
    './after.js','./dep.js','./second.js','./expression.js',
  ]);
});

test('resolution respects ESM file paths and CommonJS directory resolution', () => {
  const file = fileURLToPath(import.meta.url);
  const spec = '../../src/contracts';
  const expected = statSync(resolve(SRC, 'contracts/index.ts'), { throwIfNoEntry: false })?.isFile()
    ? resolve(SRC, 'contracts/index.ts')
    : resolve(SRC, 'contracts/index.js');
  assert.equal(resolveRelative(file, { kind: 'require', spec }), expected);
  assert.equal(resolveRelative(file, { kind: 'import', spec }), null);
  for (const kind of ['import','require']) {
    assert.equal(resolveRelative(file, { kind, spec: './missing-module.js' }), null);
  }
});

test('cycle detection isolates disjoint components and self-imports from acyclic dependents', () => {
  const graph = new Map(Object.entries({ a:['b'], b:['a','c'], c:['c'], d:['b'], e:['f'], f:[] })
    .map(([name, deps]) => [name, new Set(deps)]));
  assert.deepEqual(cyclicGroups(graph).sort(), [['a','b'], ['c']]);
});

test('all relative src/ imports resolve to files and their dependency graph is acyclic', t => {
  const graph = new Map([...modules.keys()].map(file => [srcName(file), new Set()]));
  const unresolved = [];
  for (const [file, refs] of modules) {
    for (const { spec, target } of refs) {
      if (target === null) unresolved.push(`${srcName(file)}: ${spec}`);
      else if (modules.has(target)) graph.get(srcName(file)).add(srcName(target));
    }
  }
  assert.deepEqual(unresolved, [], 'Unresolved relative imports under src/');
  assert.deepEqual(cyclicGroups(graph), [], 'Cyclic dependency groups under src/');
  const edges = [...graph.values()].reduce((n, deps) => n + deps.size, 0);
  t.diagnostic(`${graph.size} source modules; ${edges} internal dependency edges`);
});

test('six-layer architecture maintains strict unidirectional imports', () => {
  assert.ok(modules.size >= 25, `Expected full framework files under src/, got ${modules.size}`);

  const violations = [];
  for (const [file, refs] of modules) {
    const rel = srcName(file);
    const layer = rel.split('/')[0];
    const allowed = ALLOWED_LAYER_DEPS[layer];
    assert.ok(allowed, `Unexpected top-level directory under src/: ${layer}`);

    for (const { kind, spec, target } of refs) {
      if (spec.startsWith('node:')) continue;
      if (!spec.startsWith('.')) {
        const pkgName = externalPackageName(spec);
        // The player-slot decoder already uses Mineflayer's transitive item codec.
        if (kind === 'require' && (rel === 'body/inventory/player-slots.js' || rel === 'body/inventory/player-slots.ts') && spec === 'prismarine-item') continue;
        if (!ALLOWED_EXTERNAL_DEPS[layer]?.has(pkgName)) {
          violations.push(`${rel}: external package "${spec}" disallowed in layer "${layer}"`);
        }
        continue;
      }
      if (!target) continue; // diagnosed by the unresolved-import gate
      const targetRel = srcName(target);
      if (targetRel.startsWith('..')) {
        violations.push(`${rel}: imports outside src/ (${spec})`);
        continue;
      }
      const targetLayer = targetRel.split('/')[0];
      if (!allowed.has(targetLayer)) {
        violations.push(`${rel}: layer "${layer}" must not import layer "${targetLayer}" (${spec})`);
      }
    }
  }

  assert.deepEqual(violations, [], `Architecture boundary violations:\n${violations.join('\n')}`);
});

test('src/ contains zero TTS and zero external LLM SDK dependencies', () => {
  const files = walkSource(SRC);
  const hits = [];
  for (const file of files) {
    const rel = relative(ROOT, file).replaceAll('\\', '/');
    const code = readFileSync(file, 'utf8');
    for (const forbidden of FORBIDDEN_IMPORTS) {
      if (code.includes(forbidden)) {
        hits.push(`${rel} contains forbidden reference "${forbidden}"`);
      }
    }
  }
  assert.deepEqual(hits, [], `Forbidden TTS/LLM references found:\n${hits.join('\n')}`);
});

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

test('static guard: all src/runner/playbooks/*.js mc.<method> accesses stay within the 13 legal primitives', () => {
  // Self-check that the scanner catches both call and property-existence checks of ghost primitives.
  const synthetic = `
    export async function run(p, ctx) {
      const { mc } = ctx;
      const { place: pFn } = mc;
      if (typeof mc.place === 'function') await ctx.mc.place({ pos: p.pos });
      await mc['teleport']({ to: p.pos });
      await mc.dig({ pos: p.pos });
      void pFn;
    }
  `;
  const syntheticHits = findPlaybookMcAccesses(synthetic).map((a) => a.name);
  assert.deepEqual(syntheticHits, ['place', 'place', 'place', 'teleport', 'dig']);

  const allowed = new Set(SCRIPT_CAPABILITIES.map((c) => c.id.replace(/^mc\./, '')));
  const playbooksDir = resolve(SRC, 'runner', 'playbooks');
  const files = readdirSync(playbooksDir, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith('.js'))
    .map((e) => resolve(playbooksDir, e.name));
  assert.ok(files.length >= 8, `Expected >= 8 playbook JS files, got ${files.length}`);

  const violations = [];
  for (const file of files) {
    const rel = srcName(file);
    const code = readFileSync(file, 'utf8');
    for (const acc of findPlaybookMcAccesses(code, rel)) {
      if (!allowed.has(acc.name)) {
        violations.push(`${rel}:${acc.line} references non-primitive mc.${acc.name}`);
      }
    }
  }
  assert.deepEqual(violations, [], `Illegal mc.* accesses in playbooks:\n${violations.join('\n')}`);
});

test('static guard: src/body/**/*.ts never shallow-spreads { ...op } (must use deriveOperationContext)', () => {
  // Self-check that the scanner detects shallow op spreading in TS code.
  const syntheticTs = `
    export function bad(op: Record<string, any>) {
      const child = { ...op, guard: () => true };
      const child2 = Object.assign({}, op, { guard: () => true });
      return [child, child2];
    }
  `;
  assert.equal(findBodyOpSpreads(syntheticTs, 'synthetic.ts').length, 2);

  const bodyDir = resolve(SRC, 'body');
  const files = walkSource(bodyDir).filter((f) => f.endsWith('.ts'));
  assert.ok(files.length >= 20, `Expected >= 20 body TS files, got ${files.length}`);

  const violations = [];
  for (const file of files) {
    const rel = srcName(file);
    const code = readFileSync(file, 'utf8');
    for (const hit of findBodyOpSpreads(code, rel)) {
      violations.push(`${rel}:${hit.line} shallow-spreads { ...op }; use deriveOperationContext(op, ...) instead`);
    }
  }
  assert.deepEqual(violations, [], `Forbidden { ...op } spreads under src/body/:\n${violations.join('\n')}`);
});
