#!/usr/bin/env node
/**
 * Unified cross-platform test runner (`unit` / `integration` / `e2e`).
 *
 * Usage:
 *   node scripts/run-tests.mjs unit [filter...] [--coverage] [--skip-build]
 *   node scripts/run-tests.mjs integration [filter...] [--coverage] [--skip-build]
 *   node scripts/run-tests.mjs e2e [filter...] [--skip-build]
 *
 * Replaces `scripts/test-one.mjs` and shell-dependent globbing with deterministic
 * `readdirSync` discovery, automatic incremental `npm run build`, and filtered
 * native Node coverage (`dist/**` excluding testing mocks, playbooks, and worker-entry).
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const LAYERS = new Set(['unit', 'integration', 'e2e']);

const COVERAGE_FLAGS = [
  '--experimental-test-coverage',
  '--test-coverage-include=dist/**',
  '--test-coverage-exclude=dist/body/testing/**',
  '--test-coverage-exclude=dist/runner/playbooks/**',
  '--test-coverage-exclude=dist/runner/worker-entry.js',
];

function parseArgs(argv) {
  const layer = argv[0];
  if (!LAYERS.has(layer)) {
    console.error('Usage: node scripts/run-tests.mjs <unit|integration|e2e> [filter...] [--coverage] [--skip-build] [--allow-empty] [--reporter=<name>] [--reporter-dest=<path>]');
    process.exit(1);
  }
  let coverage = false;
  let skipBuild = false;
  let allowEmpty = false;
  const reporterArgs = [];
  const filters = [];

  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--coverage') coverage = true;
    else if (arg === '--skip-build') skipBuild = true;
    else if (arg === '--allow-empty') allowEmpty = true;
    else if (arg.startsWith('--reporter=')) {
      reporterArgs.push('--test-reporter', arg.slice('--reporter='.length));
    } else if (arg.startsWith('--reporter-dest=')) {
      reporterArgs.push('--test-reporter-destination', arg.slice('--reporter-dest='.length));
    } else if (arg === '--test-reporter' || arg === '--test-reporter-destination') {
      if (argv[i + 1]) reporterArgs.push(arg, argv[++i]);
    } else if (arg.startsWith('--')) {
      console.error(`[run-tests] Unknown flag: ${arg}`);
      process.exit(1);
    } else {
      filters.push(arg);
    }
  }
  return { layer, coverage, skipBuild, allowEmpty, reporterArgs, filters };
}

function runNpmBuild() {
  const isWin = process.platform === 'win32';
  const cmd = isWin ? 'cmd.exe' : 'npm';
  const args = isWin ? ['/d', '/s', '/c', 'npm run build'] : ['run', 'build'];
  const res = spawnSync(cmd, args, { cwd: ROOT, stdio: 'inherit' });
  if (res.error) throw res.error;
  if (res.status !== 0) process.exit(res.status ?? 1);
}

function discoverTestFiles(layerDir) {
  if (!existsSync(layerDir)) return [];
  const entries = readdirSync(layerDir, { withFileTypes: true });
  return entries
    .filter((e) => e.isFile() && e.name.endsWith('.test.js'))
    .map((e) => resolve(layerDir, e.name))
    .sort((a, b) => a.localeCompare(b));
}

function matchesFilters(filePath, filters) {
  if (filters.length === 0) return true;
  const rel = relative(ROOT, filePath).replaceAll('\\', '/').toLowerCase();
  return filters.some((f) => {
    const norm = f.replaceAll('\\', '/').toLowerCase();
    return rel.includes(norm);
  });
}

function runNodeTest(files, { layer, coverage, reporterArgs }) {
  const nodeArgs = ['--test'];
  if (layer === 'integration' && process.env.CI === 'true') {
    nodeArgs.push('--test-concurrency=2');
  }
  if (coverage) nodeArgs.push(...COVERAGE_FLAGS);
  if (reporterArgs.length > 0) nodeArgs.push(...reporterArgs);
  nodeArgs.push(...files.map((f) => relative(ROOT, f)));

  const res = spawnSync(process.execPath, nodeArgs, { cwd: ROOT, stdio: 'inherit' });
  if (res.error) throw res.error;
  return res.status ?? 1;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const layerDir = resolve(ROOT, 'test', opts.layer);

  if (!opts.skipBuild) {
    runNpmBuild();
  }

  const allTests = discoverTestFiles(layerDir);
  const selectedTests = allTests.filter((f) => matchesFilters(f, opts.filters));
  const perfBench = opts.layer === 'e2e' ? resolve(layerDir, 'perf-microbench.mjs') : null;
  const runPerfBench = Boolean(perfBench && existsSync(perfBench) && matchesFilters(perfBench, opts.filters));

  if (selectedTests.length === 0 && !runPerfBench) {
    const detail = opts.filters.length > 0
      ? `No ${opts.layer} tests matched filter(s): ${opts.filters.join(', ')}`
      : `No test files found under test/${opts.layer}/`;
    if (opts.allowEmpty && opts.filters.length === 0) {
      console.log(`[run-tests] SKIP ${detail} (--allow-empty).`);
      process.exit(0);
    }
    console.error(`[run-tests] ${detail}`);
    process.exit(1);
  }

  console.log(
    `[run-tests] Running ${opts.layer}: ${selectedTests.length} test file(s)` +
      (runPerfBench ? ' + perf-microbench.mjs' : '') +
      (opts.coverage ? ' [coverage]' : '')
  );

  let exitCode = 0;
  if (selectedTests.length > 0) {
    exitCode = runNodeTest(selectedTests, opts);
    if (exitCode !== 0) process.exit(exitCode);
  }

  if (runPerfBench) {
    const benchRes = spawnSync(process.execPath, [perfBench, '--source=dist'], { cwd: ROOT, stdio: 'inherit' });
    if (benchRes.error) throw benchRes.error;
    if ((benchRes.status ?? 1) !== 0) process.exit(benchRes.status ?? 1);
  }
}

main();
