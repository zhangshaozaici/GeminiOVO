#!/usr/bin/env node
/**
 * Single-pass AST source indexer and permanent zero-debt / architecture CI gates:
 *   1. Anti-Dead-Code Gate (absolute 0):
 *      - Zero orphan files unreachable from production entrypoints
 *      - Zero write-only `#private` class fields
 *      - Zero 0-production-caller value exports
 *   2. Anti-Laziness Gate (absolute 0):
 *      - Zero `Reflect.apply/get/set` type-bypass hacks
 *      - Zero silent empty `catch {}` blocks (without comment)
 *      - Zero `setInterval` polling in `src/body/`
 *      - `globals.d.ts` helper interface parity vs actual JS/TS helper exports
 *   3. Architecture Cohesion/Coupling Gate:
 *      - Hard fan-out ceiling: every non-`index.ts` module under `src/` (`.ts`) has `outAll <= 15`
 *      - Hard file-size discipline: `src/contracts/` exempt; new/refactored `.ts` under `src/` <= 900L;
 *        untouched legacy >900L files locked to shrink-only caps in `scripts/ci-legacy-line-caps.json`
 *   4. Anti-Mock-Theatre Test Gate:
 *      - Ban `.tick = ...` teleport hijacking in `test/`
 *      - Ban assertion-free `test(...)` blocks
 *      - Ban direct `homedir()` calls in `test/unit/` (isolated tmp home enforced by `run-tests.mjs`)
 *      - Strict `<= 450` line cap on newly added unit test files
 */
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire, stripTypeScriptTypes } from 'node:module';
import { dirname, relative, resolve } from 'node:path';
import { parse } from 'acorn';

const PUBLIC_ENTRYPOINT_RELS = [
  'src/daemon/cli.ts',
  'src/bridge/cli.ts',
  'src/runner/worker-entry.ts',
  'src/contracts/index.ts',
  'src/body/index.ts',
  'src/daemon/index.ts',
  'src/bridge/index.ts',
  'src/policy/index.ts',
  'src/runner/index.ts',
];

const PUBLIC_BARREL_RELS = new Set(PUBLIC_ENTRYPOINT_RELS);

const HELPER_INTERFACE_FILES = [
  ['PlaybookCoreHelpers', 'src/runner/playbooks/core-helpers.js'],
  ['PlaybookBoxHelpers', 'src/runner/playbooks/box-helpers.js'],
  ['PlaybookMiningHelpers', 'src/runner/playbooks/mining-helpers.js'],
  ['PlaybookContainerHelpers', 'src/runner/playbooks/container-helpers.js'],
  ['PlaybookCraftHelpers', 'src/runner/playbooks/craft-helpers.js'],
  ['PlaybookAcquireHelpers', 'src/runner/playbooks/acquire-helpers.ts'],
];

// Existing 13 core kept unit test files are grandfathered at <= 950 lines;
// every newly added unit test file must stay concise (<= 450 lines).
export const GRANDFATHERED_UNIT_TESTS = new Set([
  'action-txn.test.js',
  'blueprints.test.js',
  'bridge-delivered-ack.test.js',
  'bridge.test.js',
  'contracts-policy.test.js',
  'daemon-queue.test.js',
  'fence-reconcile-and-smoothness.test.js',
  'loopback-and-install.test.js',
  'memory-profile.test.js',
  'playbook-assembly.test.js',
  'protocol-metadata-parity.test.js',
  'runner-sandbox.test.js',
  'security-boundaries.test.js',
]);

export const NEW_UNIT_TEST_MAX_LINES = 450;
export const LEGACY_UNIT_TEST_MAX_LINES = 950;
export const MAX_MODULE_FANOUT = 15;
export const MAX_MODULE_LINES = 900;

export function walkAstWithParent(node, visitor, parent = null) {
  if (!node || typeof node !== 'object') return;
  visitor(node, parent);
  for (const v of Object.values(node)) {
    if (Array.isArray(v)) {
      for (const item of v) {
        if (item && typeof item.type === 'string') walkAstWithParent(item, visitor, node);
      }
    } else if (v && typeof v.type === 'string') {
      walkAstWithParent(v, visitor, node);
    }
  }
}

function walkSourceFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkSourceFiles(full));
    else if (entry.isFile() && !entry.name.endsWith('.d.ts') && (entry.name.endsWith('.ts') || entry.name.endsWith('.js'))) {
      out.push(full);
    }
  }
  return out.sort();
}

export function resolveRelativeImport(fromFile, kind, spec) {
  if (!spec.startsWith('.')) return null;
  if (kind === 'require') {
    try {
      return createRequire(fromFile).resolve(spec);
    } catch {
      /* fall through to candidate probe */
    }
  }
  const base = resolve(dirname(fromFile), spec);
  const candidates = [
    base,
    base.replace(/\.js$/, '.ts'),
    base.replace(/\.mts$/, '.mts'),
    `${base}.ts`,
    `${base}.js`,
    resolve(base, 'index.ts'),
    resolve(base, 'index.js'),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return null;
}

/**
 * Parses every `.ts` and `.js` file under `src/` (excluding `.d.ts`) ONCE into a shared AST & import index.
 */
export function buildSourceIndex(root) {
  const srcDir = resolve(root, 'src');
  const files = walkSourceFiles(srcDir);
  const entries = [];
  const byPath = new Map();

  for (const file of files) {
    const rel = relative(root, file).replaceAll('\\', '/');
    const srcRel = relative(srcDir, file).replaceAll('\\', '/');
    const layer = srcRel.split('/')[0];
    const code = readFileSync(file, 'utf8');
    const isTs = file.endsWith('.ts') || file.endsWith('.mts') || file.endsWith('.cts');
    const strippedCode = isTs ? stripTypeScriptTypes(code, { mode: 'strip' }) : code;
    const ast = parse(strippedCode, {
      ecmaVersion: 'latest',
      sourceType: 'module',
      sourceFile: rel,
      locations: true,
    });

    const refs = [];
    const typeSpecifiers = [];
    if (isTs && strippedCode !== code) {
      const typeStmtRe = /\b(import|export)\s+type\b[\s\S]*?\bfrom\s*(['"])([^'"]+)\2/g;
      for (const m of code.matchAll(typeStmtRe)) {
        const start = m.index;
        const end = start + m[0].length;
        if (/^\s*$/.test(strippedCode.slice(start, end))) {
          const spec = m[3];
          const target = spec.startsWith('.') ? resolveRelativeImport(file, m[1], spec) : null;
          refs.push({ kind: m[1], spec, target, typeOnly: true });
          typeSpecifiers.push(spec);
        }
      }
      // Also capture inline type-only `import { type Foo } from './bar.js'` erased completely
      const erasedImportRe = /\bimport\s+\{[^}]*\}\s+from\s*(['"])([^'"]+)\1/g;
      for (const m of code.matchAll(erasedImportRe)) {
        const start = m.index;
        const end = start + m[0].length;
        if (/^\s*$/.test(strippedCode.slice(start, end))) {
          const spec = m[2];
          if (!typeSpecifiers.includes(spec)) {
            const target = spec.startsWith('.') ? resolveRelativeImport(file, 'import', spec) : null;
            refs.push({ kind: 'import', spec, target, typeOnly: true });
            typeSpecifiers.push(spec);
          }
        }
      }
    }

    const valueExports = new Set();
    const importedNamesByTarget = new Map(); // targetAbsPath -> Set<string | '*'>

    const addTargetImport = (target, name) => {
      if (!target) return;
      if (!importedNamesByTarget.has(target)) importedNamesByTarget.set(target, new Set());
      importedNamesByTarget.get(target).add(name);
    };

    walkAstWithParent(ast, (node) => {
      let kind = null;
      let source = null;
      switch (node.type) {
        case 'ImportDeclaration': {
          kind = 'import';
          source = node.source;
          const spec = source?.type === 'Literal' && typeof source.value === 'string' ? source.value : null;
          const target = spec?.startsWith('.') ? resolveRelativeImport(file, 'import', spec) : null;
          if (target) {
            for (const sp of node.specifiers) {
              if (sp.type === 'ImportNamespaceSpecifier') addTargetImport(target, '*');
              else if (sp.type === 'ImportDefaultSpecifier') addTargetImport(target, 'default');
              else if (sp.type === 'ImportSpecifier') addTargetImport(target, sp.imported.name);
            }
          }
          break;
        }
        case 'ImportExpression': {
          kind = 'import';
          source = node.source;
          const spec = source?.type === 'Literal' && typeof source.value === 'string' ? source.value : null;
          const target = spec?.startsWith('.') ? resolveRelativeImport(file, 'import', spec) : null;
          if (target) addTargetImport(target, '*');
          break;
        }
        case 'ExportNamedDeclaration': {
          kind = 'export';
          source = node.source;
          if (source?.type === 'Literal' && typeof source.value === 'string') {
            const target = source.value.startsWith('.') ? resolveRelativeImport(file, 'export', source.value) : null;
            for (const sp of node.specifiers) {
              valueExports.add(sp.exported.name);
              if (target) addTargetImport(target, sp.local.name);
            }
          } else {
            if (node.declaration) {
              if (node.declaration.id?.name) valueExports.add(node.declaration.id.name);
              if (node.declaration.declarations) {
                for (const d of node.declaration.declarations) {
                  if (d.id?.name) valueExports.add(d.id.name);
                }
              }
            }
            for (const sp of node.specifiers) {
              valueExports.add(sp.exported.name);
            }
          }
          break;
        }
        case 'ExportAllDeclaration': {
          kind = 'export';
          source = node.source;
          const spec = source?.type === 'Literal' && typeof source.value === 'string' ? source.value : null;
          const target = spec?.startsWith('.') ? resolveRelativeImport(file, 'export', spec) : null;
          if (target) addTargetImport(target, '*');
          break;
        }
        case 'ExportDefaultDeclaration':
          valueExports.add('default');
          break;
        case 'CallExpression':
          if (node.callee.type === 'Identifier' && node.callee.name === 'require') {
            kind = 'require';
            source = node.arguments[0];
          }
          break;
      }

      if (kind && source) {
        let spec = null;
        if (source.type === 'Literal' && typeof source.value === 'string') spec = source.value;
        else if (source.type === 'TemplateLiteral' && source.expressions.length === 0) spec = source.quasis[0].value.cooked;
        if (spec !== null) {
          const target = spec.startsWith('.') ? resolveRelativeImport(file, kind, spec) : null;
          refs.push({ kind, spec, target, typeOnly: false });
        }
      }
    });

    const entry = { file, rel, srcRel, layer, code, strippedCode, ast, refs, valueExports, importedNamesByTarget };
    entries.push(entry);
    byPath.set(file, entry);
  }

  return { root, srcDir, entries, byPath };
}

function collectScriptDistTargets(root, srcDir) {
  const targets = new Set();
  const scriptsDir = resolve(root, 'scripts');
  if (!existsSync(scriptsDir)) return targets;
  const walkScripts = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const full = resolve(dir, e.name);
      if (e.isDirectory()) walkScripts(full);
      else if (e.isFile() && e.name.endsWith('.mjs')) {
        const text = readFileSync(full, 'utf8');
        for (const m of text.matchAll(/dist\/([a-zA-Z0-9/_-]+)\.js/g)) {
          const tsPath = resolve(srcDir, `${m[1]}.ts`);
          const jsPath = resolve(srcDir, `${m[1]}.js`);
          if (existsSync(tsPath)) targets.add(tsPath);
          else if (existsSync(jsPath)) targets.add(jsPath);
        }
      }
    }
  };
  walkScripts(scriptsDir);
  return targets;
}

/**
 * Gate 1: Anti-Dead-Code (Orphan files = 0, write-only #fields = 0, dead value exports = 0).
 */
export function checkDeadCode(index) {
  const { root, srcDir, entries, byPath } = index;
  const scriptTargets = collectScriptDistTargets(root, srcDir);

  // 1. Orphan file reachability (value + type imports)
  const queue = [];
  for (const rel of PUBLIC_ENTRYPOINT_RELS) {
    const full = resolve(root, rel);
    if (byPath.has(full)) queue.push(full);
  }
  for (const entry of entries) {
    if (entry.rel.startsWith('src/runner/playbooks/')) queue.push(entry.file);
  }
  for (const t of scriptTargets) {
    if (byPath.has(t)) queue.push(t);
  }

  const reachable = new Set();
  while (queue.length > 0) {
    const cur = queue.pop();
    if (reachable.has(cur)) continue;
    reachable.add(cur);
    const entry = byPath.get(cur);
    if (!entry) continue;
    for (const ref of entry.refs) {
      if (ref.target && byPath.has(ref.target) && !reachable.has(ref.target)) {
        queue.push(ref.target);
      }
    }
  }
  const orphans = entries.filter((e) => !reachable.has(e.file)).map((e) => e.rel);
  assert.deepEqual(orphans, [], `Orphan files unreachable from production entrypoints:\n${orphans.join('\n')}`);

  // 2. Write-only #private class fields (0 tolerance!)
  // Return-value `.delete()` (e.g., `if (this.#set.delete(k))`) counts as a read;
  // only discarded statement-level `.delete()` or `.set/.add/.clear/.push` or LHS `=` count as write-only.
  const writeOnlyFields = [];
  for (const entry of entries) {
    walkAstWithParent(entry.ast, (node) => {
      if (node.type !== 'ClassBody') return;
      const privs = new Set();
      for (const m of node.body) {
        if (m.type === 'PropertyDefinition' && m.key.type === 'PrivateIdentifier') {
          privs.add(m.key.name);
        }
      }
      if (privs.size === 0) return;

      const reads = new Set();
      const writes = new Set();
      walkAstWithParent(node, (sub, subParent) => {
        if (sub.type !== 'MemberExpression' || sub.property.type !== 'PrivateIdentifier') return;
        const name = sub.property.name;
        if (!privs.has(name)) return;

        if (subParent?.type === 'AssignmentExpression' && subParent.left === sub) {
          writes.add(name);
          return;
        }
        if (subParent?.type === 'MemberExpression' && subParent.object === sub && subParent.property.type === 'Identifier') {
          const method = subParent.property.name;
          if (method === 'set' || method === 'add' || method === 'clear' || method === 'push') {
            writes.add(name);
            return;
          }
          if (method === 'delete') {
            // Check if the CallExpression result is discarded (`ExpressionStatement`) vs read (`if (set.delete(x))`).
            let callNode = null;
            let callParent = null;
            walkAstWithParent(node, (cand, candParent) => {
              if (cand.type === 'CallExpression' && cand.callee === subParent) {
                callNode = cand;
                callParent = candParent;
              }
            });
            if (callNode && callParent?.type === 'ExpressionStatement') {
              writes.add(name);
              return;
            }
          }
        }
        reads.add(name);
      });

      for (const p of privs) {
        if (writes.has(p) && !reads.has(p)) {
          writeOnlyFields.push(`${entry.rel}:#${p}`);
        }
      }
    });
  }
  assert.deepEqual(writeOnlyFields, [], `Write-only private class fields detected (written but never read):\n${writeOnlyFields.join('\n')}`);

  // 3. Dead value exports (absolute 0 production callers across src/ + scripts/)
  const incomingNames = new Map(); // targetFile -> Set<string | '*'>
  for (const entry of entries) {
    for (const [target, names] of entry.importedNamesByTarget) {
      if (!incomingNames.has(target)) incomingNames.set(target, new Set());
      const dst = incomingNames.get(target);
      for (const n of names) dst.add(n);
    }
  }
  for (const t of scriptTargets) {
    if (!incomingNames.has(t)) incomingNames.set(t, new Set());
    incomingNames.get(t).add('*');
  }

  const deadExportSymbols = [];
  for (const entry of entries) {
    if (PUBLIC_BARREL_RELS.has(entry.rel) || entry.rel.startsWith('src/runner/playbooks/')) continue;
    const refs = incomingNames.get(entry.file);
    if (refs?.has('*')) continue;
    for (const sym of entry.valueExports) {
      if (!refs?.has(sym)) {
        deadExportSymbols.push(`${entry.rel}:${sym}`);
      }
    }
  }
  assert.deepEqual(
    deadExportSymbols,
    [],
    `Dead value exports with 0 production callers detected (absolute 0 enforced):\n${deadExportSymbols.join('\n')}`
  );

  return 'orphans=0 write-only-#fields=0 dead-exports=0';
}

/**
 * Gate 2: Anti-Laziness (absolute 0 Reflect bypass, silent catch, body setInterval + globals.d.ts parity).
 */
export function checkAntiLaziness(index) {
  const { root, entries } = index;
  const reflHits = [];
  const silentCatchHits = [];
  const bodyIntervalHits = [];

  for (const entry of entries) {
    walkAstWithParent(entry.ast, (node) => {
      if (
        node.type === 'MemberExpression' &&
        !node.computed &&
        node.object.type === 'Identifier' &&
        node.object.name === 'Reflect' &&
        node.property.type === 'Identifier' &&
        (node.property.name === 'apply' || node.property.name === 'get' || node.property.name === 'set')
      ) {
        reflHits.push(`${entry.rel}:${node.loc?.start?.line ?? 0} Reflect.${node.property.name}`);
      }

      if (node.type === 'CatchClause' && node.body.body.length === 0) {
        const rawBody = entry.code.slice(node.body.start, node.body.end);
        if (!/\/\*|\/\//.test(rawBody)) {
          silentCatchHits.push(`${entry.rel}:${node.loc?.start?.line ?? 0} silent empty catch {}`);
        }
      }

      if (
        entry.rel.startsWith('src/body/') &&
        node.type === 'CallExpression' &&
        node.callee.type === 'Identifier' &&
        node.callee.name === 'setInterval'
      ) {
        bodyIntervalHits.push(`${entry.rel}:${node.loc?.start?.line ?? 0} setInterval()`);
      }
    });
  }

  assert.deepEqual(reflHits, [], `Reflect.(apply|get|set) type-bypass forbidden (absolute 0):\n${reflHits.join('\n')}`);
  assert.deepEqual(silentCatchHits, [], `Silent empty catch {} forbidden without factual comment (absolute 0):\n${silentCatchHits.join('\n')}`);
  assert.deepEqual(bodyIntervalHits, [], `src/body/ polling setInterval forbidden (absolute 0):\n${bodyIntervalHits.join('\n')}`);

  // Verify `globals.d.ts` Playbook*Helpers methods actually exist in helper source files
  const globalsPath = resolve(root, 'src/runner/playbooks/globals.d.ts');
  const globalsText = readFileSync(globalsPath, 'utf8');
  const helperDrift = [];
  for (const [ifaceName, relPath] of HELPER_INTERFACE_FILES) {
    const ifaceRe = new RegExp(`interface\\s+${ifaceName}\\s*\\{([\\s\\S]*?)\\n\\s*\\}`, 'm');
    const m = globalsText.match(ifaceRe);
    if (!m) {
      helperDrift.push(`globals.d.ts missing interface ${ifaceName}`);
      continue;
    }
    const helperAbs = resolve(root, relPath);
    const helperEntry = index.byPath.get(helperAbs);
    if (!helperEntry) {
      helperDrift.push(`Missing helper source file ${relPath} referenced by ${ifaceName}`);
      continue;
    }
    const helperCode = helperEntry.code;
    const declaredMembers = [];
    const allDeclaredNames = new Set();
    for (const line of m[1].split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('[')) continue;
      const memberMatch = trimmed.match(/^(?:readonly\s+)?([A-Za-z_$][\w$]*)(\?)?\s*(?:\(|:)/);
      if (memberMatch) {
        allDeclaredNames.add(memberMatch[1]);
        // Only require implementation for non-optional interface members; optional (`?`) members may be legacy fallbacks.
        if (!memberMatch[2]) declaredMembers.push(memberMatch[1]);
      }
    }
    for (const member of declaredMembers) {
      const hasDef =
        helperEntry.valueExports.has(member) ||
        new RegExp(`\\b(?:function|const|let|var)\\s+${member}\\b|\\b${member}\\s*[:(]`).test(helperCode);
      if (!hasDef) {
        helperDrift.push(`globals.d.ts ${ifaceName}.${member} has no implementation in ${relPath}`);
      }
    }
    // Reverse check: every exported function/const in modular helper files must be declared in globals.d.ts
    if (ifaceName !== 'PlaybookCoreHelpers') {
      for (const expName of helperEntry.valueExports) {
        if (!allDeclaredNames.has(expName)) {
          helperDrift.push(`${relPath} exports "${expName}" missing from globals.d.ts ${ifaceName}`);
        }
      }
    }
  }
  assert.deepEqual(helperDrift, [], `globals.d.ts helper signature drift:\n${helperDrift.join('\n')}`);

  return 'Reflect=0 silentCatch=0 bodyInterval=0 helperParity=ok';
}

/**
 * Gate 3: Architecture Cohesion/Coupling Seal.
 *   1. Hard fan-out ceiling: every non-`index.ts` module under `src/**\/*.ts` has `outAll <= 15`.
 *   2. Hard file-size discipline: `src/contracts/**` exempt; new/refactored modules <= 900L;
 *      untouched legacy >900L files locked to shrink-only caps in `scripts/ci-legacy-line-caps.json`.
 */
export function checkArchitectureCohesion(index, legacyLineCaps) {
  const { entries, byPath } = index;
  const caps = legacyLineCaps?.files ?? {};
  const fanoutViolations = [];
  const lineViolations = [];
  let nonIndexTsCount = 0;
  let maxOut = 0;

  for (const entry of entries) {
    if (!entry.rel.endsWith('.ts')) continue;
    const isIndex = entry.rel.endsWith('/index.ts');

    if (!isIndex) {
      nonIndexTsCount++;
      const targets = new Set();
      for (const ref of entry.refs) {
        if (ref.target && ref.target !== entry.file && byPath.has(ref.target)) {
          targets.add(ref.target);
        }
      }
      if (targets.size > maxOut) maxOut = targets.size;
      if (targets.size > MAX_MODULE_FANOUT) {
        fanoutViolations.push(`${entry.rel}: outAll=${targets.size} > ${MAX_MODULE_FANOUT} hard fan-out ceiling`);
      }
    }

    if (!entry.rel.startsWith('src/contracts/')) {
      const lineCount = entry.code.split(/\r?\n/).length;
      if (Object.hasOwn(caps, entry.rel)) {
        const cap = caps[entry.rel];
        if (lineCount > cap) {
          lineViolations.push(`${entry.rel}: ${lineCount}L > shrink-only legacy cap ${cap}L (never allowed to grow)`);
        }
      } else if (lineCount > MAX_MODULE_LINES) {
        lineViolations.push(`${entry.rel}: ${lineCount}L > ${MAX_MODULE_LINES}L hard cap (new/refactored module)`);
      }
    }
  }

  assert.deepEqual(
    fanoutViolations,
    [],
    `Hard fan-out ceiling (outAll <= ${MAX_MODULE_FANOUT}) violated:\n${fanoutViolations.join('\n')}`
  );
  assert.deepEqual(
    lineViolations,
    [],
    `Hard file-size discipline violated:\n${lineViolations.join('\n')}`
  );

  return `${nonIndexTsCount} non-index modules, maxOut=${maxOut}/${MAX_MODULE_FANOUT}, legacyCaps=${Object.keys(caps).length} (<=${MAX_MODULE_LINES}L new/refactored)`;
}

/**
 * Gate 3: Anti-Mock-Theatre Test Audit on `test/unit/*.test.js`.
 */
export function checkTestAntiTheatre(testDir) {
  const unitDir = resolve(testDir, 'unit');
  if (!existsSync(unitDir)) return '0 unit tests';
  const files = readdirSync(unitDir)
    .filter((n) => n.endsWith('.test.js'))
    .sort();

  const violations = [];
  let totalTests = 0;

  for (const name of files) {
    const full = resolve(unitDir, name);
    const code = readFileSync(full, 'utf8');
    const lineCount = code.split(/\r?\n/).length;
    const maxLines = GRANDFATHERED_UNIT_TESTS.has(name) ? LEGACY_UNIT_TEST_MAX_LINES : NEW_UNIT_TEST_MAX_LINES;
    if (lineCount > maxLines) {
      violations.push(`test/unit/${name}: ${lineCount} lines exceeds ${maxLines}L limit (${GRANDFATHERED_UNIT_TESTS.has(name) ? 'grandfathered' : 'new concise test'} cap)`);
    }

    const ast = parse(code, { ecmaVersion: 'latest', sourceType: 'module', sourceFile: name, locations: true });

    walkAstWithParent(ast, (node) => {
      // 1. Ban `.tick = ...` teleport hijacking in unit tests
      if (
        node.type === 'AssignmentExpression' &&
        node.left.type === 'MemberExpression' &&
        !node.left.computed &&
        node.left.property.type === 'Identifier' &&
        node.left.property.name === 'tick'
      ) {
        violations.push(`test/unit/${name}:${node.loc.start.line} overwrites .tick (anti-mock-theatre ban)`);
      }

      // 1b. Ban direct homedir() access in unit tests (use mkdtemp(tmpdir()) instead of real user home)
      if (
        node.type === 'CallExpression' &&
        ((node.callee.type === 'Identifier' && node.callee.name === 'homedir') ||
          (node.callee.type === 'MemberExpression' &&
            !node.callee.computed &&
            node.callee.property.type === 'Identifier' &&
            node.callee.property.name === 'homedir'))
      ) {
        violations.push(`test/unit/${name}:${node.loc.start.line} calls homedir(); use isolated mkdtemp(tmpdir()) instead`);
      }

      // 2. Ban assertion-free `test('...', () => { ... })` blocks
      if (
        node.type === 'CallExpression' &&
        node.callee.type === 'Identifier' &&
        node.callee.name === 'test' &&
        node.arguments.length >= 2
      ) {
        const fnArg = node.arguments[node.arguments.length - 1];
        if (fnArg.type === 'ArrowFunctionExpression' || fnArg.type === 'FunctionExpression') {
          totalTests++;
          let hasAssertion = false;
          walkAstWithParent(fnArg.body, (sub) => {
            if (hasAssertion) return;
            if (sub.type === 'CallExpression') {
              const callee = sub.callee;
              if (
                callee.type === 'MemberExpression' &&
                callee.object.type === 'Identifier' &&
                (callee.object.name === 'assert' || callee.object.name === 'expect')
              ) {
                hasAssertion = true;
              } else if (
                callee.type === 'MemberExpression' &&
                callee.object.type === 'MemberExpression' &&
                callee.object.property.type === 'Identifier' &&
                callee.object.property.name === 'assert'
              ) {
                hasAssertion = true;
              } else if (
                callee.type === 'Identifier' &&
                /^(?:assert|expect|check|verify)/i.test(callee.name)
              ) {
                hasAssertion = true;
              } else if (
                callee.type === 'MemberExpression' &&
                callee.property.type === 'Identifier' &&
                callee.property.name === 'test'
              ) {
                // Nested subtests (`await t.test(...)`) carry their own assertions
                hasAssertion = true;
              }
            }
          });
          if (!hasAssertion) {
            const label = node.arguments[0]?.type === 'Literal' ? String(node.arguments[0].value) : '<unnamed>';
            violations.push(`test/unit/${name}:${node.loc.start.line} test("${label}") has zero assertions`);
          }
        }
      }
    });
  }

  assert.deepEqual(violations, [], `Anti-mock-theatre test violations:\n${violations.join('\n')}`);
  return `${files.length} unit files (${totalTests} tests) checked, 0 theatre patterns`;
}
