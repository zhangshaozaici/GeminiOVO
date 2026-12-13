#!/usr/bin/env node
/**
 * Unit test runner.
 *
 * Usage:
 *   node scripts/run-tests.mjs unit [filter...] [--skip-build] [--allow-empty] [--reporter=<name>] [--reporter-dest=<path>]
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function parseArgs(argv) {
  const layer = argv[0];
  if (layer !== 'unit') {
    console.error('Usage: node scripts/run-tests.mjs unit [filter...] [--skip-build] [--allow-empty] [--reporter=<name>] [--reporter-dest=<path>]');
    process.exit(1);
  }
  let skipBuild = false;
  let allowEmpty = false;
  const reporterArgs = [];
  const filters = [];

  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--skip-build') skipBuild = true;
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
  return { layer, skipBuild, allowEmpty, reporterArgs, filters };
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

function runNodeTest(files, { reporterArgs }) {
  const nodeArgs = ['--test'];
  if (reporterArgs.length > 0) nodeArgs.push(...reporterArgs);
  nodeArgs.push(...files.map((f) => relative(ROOT, f)));

  const isolatedHome = mkdtempSync(join(tmpdir(), 'gemini-ovo-test-home-'));
  const env = {
    ...process.env,
    HOME: isolatedHome,
    USERPROFILE: isolatedHome,
    XDG_CONFIG_HOME: join(isolatedHome, '.config'),
    GEMINI_OVO_HOME: join(isolatedHome, '.gemini-ovo'),
  };
  try {
    const res = spawnSync(process.execPath, nodeArgs, { cwd: ROOT, env, stdio: 'inherit' });
    if (res.error) throw res.error;
    return res.status ?? 1;
  } finally {
    rmSync(isolatedHome, { recursive: true, force: true });
  }
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const layerDir = resolve(ROOT, 'test', opts.layer);

  if (!opts.skipBuild) {
    runNpmBuild();
  }

  const allTests = discoverTestFiles(layerDir);
  const selectedTests = allTests.filter((f) => matchesFilters(f, opts.filters));

  if (selectedTests.length === 0) {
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

  console.log(`[run-tests] Running ${opts.layer}: ${selectedTests.length} test file(s)`);
  const exitCode = runNodeTest(selectedTests, opts);
  if (exitCode !== 0) process.exit(exitCode);
}

main();
