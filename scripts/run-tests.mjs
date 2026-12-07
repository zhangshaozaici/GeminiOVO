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
import { fork, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const LAYERS = new Set(['unit', 'integration', 'e2e']);

const COVERAGE_FLAGS = [
  '--experimental-test-coverage',
  '--test-coverage-include=dist/**',
  '--test-coverage-exclude=dist/runner/playbooks/**',
  '--test-coverage-exclude=dist/runner/worker-entry.js',
];

const UNIT_COVERAGE_FLOOR_FLAGS = [
  '--test-coverage-lines=83',
  '--test-coverage-branches=75',
  '--test-coverage-functions=80',
];
const WORKER_ENTRY_V8_MIN_PCT = 35;
const PLAYBOOKS_V8_MIN_PCT = 62;

async function runWorkerCoverageProbe(covDir) {
  const workerPath = resolve(ROOT, 'dist/runner/worker-entry.js');
  await new Promise((resolveDone, rejectDone) => {
    const child = fork(workerPath, [], {
      execArgv: ['--experimental-shadow-realm', '--max-old-space-size=160', '--stack-size=512'],
      env: { NODE_V8_COVERAGE: covDir },
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      serialization: 'json',
    });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      rejectDone(new Error('worker-entry coverage probe timed out'));
    }, 8000);
    let phase = 0;
    child.on('message', (msg) => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'ready') {
        child.send({
          type: 'start',
          code: 'console.log("probe"); const r = await mc.observe({ what: "self" }); return { ok: true, r };',
          ids: ['mc.observe'],
          preloadCode: 'globalThis.__probe = 1;',
          preloadHash: 'probe-v1',
          stdoutLimit: 6000,
          returnedLimit: 4096,
          maxCalls: 100,
          wallMs: 5000,
          tactical: { epoch: 1, dimension: 'overworld', rev: 1 },
        });
      } else if (msg.type === 'call') {
        child.send({
          type: 'reply',
          n: msg.n,
          resJson: JSON.stringify({ n: msg.n, value: { pos: { x: 0, y: 64, z: 0 } } }),
          tactical: { epoch: 1, dimension: 'overworld', rev: 2 },
        });
      } else if (msg.type === 'quiesced' && phase === 0) {
        phase = 1;
        child.send({
          type: 'start',
          code: 'throw new Error("probe_error");',
          ids: ['mc.observe'],
          preloadHash: 'probe-v1',
          stdoutLimit: 6000,
          returnedLimit: 4096,
          maxCalls: 100,
          wallMs: 5000,
          tactical: null,
        });
      } else if ((msg.type === 'done' && !msg.ok) || (msg.type === 'quiesced' && phase === 1)) {
        child.disconnect();
      }
    });
    child.once('exit', () => {
      clearTimeout(timer);
      resolveDone();
    });
    child.once('error', (err) => {
      clearTimeout(timer);
      rejectDone(err);
    });
  });
}

function runPlaybookDirectCoverage(covDir) {
  const res = spawnSync(
    process.execPath,
    [
      '--test',
      'test/unit/playbooks-logic.test.js',
      'test/unit/playbook-assembly.test.js',
      'test/unit/production-farm-travel.test.js',
      'test/unit/mining-barter-pickup.test.js',
      'test/unit/window-use-preconditions.test.js',
      'test/unit/mission-supervisor.test.js',
    ],
    { cwd: ROOT, stdio: 'pipe', env: { ...process.env, NODE_V8_COVERAGE: covDir } }
  );
  if (res.error) throw res.error;
  return res.status ?? 1;
}

function computeAggregateV8Coverage(covDir, absPaths) {
  let coveredBytes = 0;
  let totalBytes = 0;
  let filesCovered = 0;
  for (const p of absPaths) {
    const r = computeMergedV8Coverage(covDir, p);
    if (r) {
      coveredBytes += r.coveredBytes;
      totalBytes += r.totalBytes;
      filesCovered++;
    } else if (existsSync(p)) {
      totalBytes += readFileSync(p, 'utf8').length;
    }
  }
  return {
    filesCovered,
    filesTotal: absPaths.length,
    coveredBytes,
    totalBytes,
    pct: totalBytes > 0 ? Number(((coveredBytes / totalBytes) * 100).toFixed(2)) : 0,
  };
}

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

function normalizeCoverageUrl(u) {
  if (typeof u !== 'string') return '';
  try { return decodeURIComponent(u).replaceAll('\\', '/').toLowerCase(); } catch { return u.replaceAll('\\', '/').toLowerCase(); }
}

function computeMergedV8Coverage(covDir, targetAbsPath) {
  if (!covDir || !existsSync(covDir)) return null;
  const targetUrl = normalizeCoverageUrl(pathToFileURL(resolve(targetAbsPath)).href);
  const targetSuffix = '/' + relative(ROOT, resolve(targetAbsPath)).replaceAll('\\', '/').toLowerCase();
  const sourceLen = existsSync(targetAbsPath) ? readFileSync(targetAbsPath, 'utf8').length : 0;
  if (sourceLen === 0) return null;
  const covered = new Uint8Array(sourceLen);
  let matchedFiles = 0;

  for (const name of readdirSync(covDir)) {
    if (!name.endsWith('.json')) continue;
    try {
      const data = JSON.parse(readFileSync(join(covDir, name), 'utf8'));
      for (const script of data.result ?? []) {
        const normUrl = normalizeCoverageUrl(script.url);
        if (!normUrl || (normUrl !== targetUrl && !normUrl.endsWith(targetSuffix))) continue;
        matchedFiles++;
        // Resolve nested V8 block coverage ranges (outermost first, innermost last)
        // so uncovered inner functions/branches (count === 0) accurately clear outer count > 0 spans.
        const dumpHit = new Uint8Array(sourceLen);
        const flatRanges = [];
        const fns = script.functions ?? [];
        for (let fi = 0; fi < fns.length; fi++) {
          const ranges = fns[fi]?.ranges ?? [];
          for (let ri = 0; ri < ranges.length; ri++) {
            const r = ranges[ri];
            const start = Math.max(0, Math.min(sourceLen, r.startOffset ?? 0));
            const end = Math.max(start, Math.min(sourceLen, r.endOffset ?? 0));
            flatRanges.push({ start, end, span: end - start, hit: (r.count ?? 0) > 0 ? 1 : 0, fi, ri });
          }
        }
        flatRanges.sort((a, b) => (b.span - a.span) || (a.fi - b.fi) || (a.ri - b.ri));
        for (const r of flatRanges) {
          dumpHit.fill(r.hit, r.start, r.end);
        }
        for (let i = 0; i < sourceLen; i++) {
          if (dumpHit[i]) covered[i] = 1;
        }
      }
    } catch { /* skip partial or malformed V8 dump */ }
  }

  if (matchedFiles === 0) return null;
  let coveredBytes = 0;
  for (let i = 0; i < sourceLen; i++) coveredBytes += covered[i];
  return {
    matchedFiles,
    coveredBytes,
    totalBytes: sourceLen,
    pct: Number(((coveredBytes / sourceLen) * 100).toFixed(2)),
  };
}

async function runNodeTest(files, { layer, coverage, reporterArgs, filters }) {
  const nodeArgs = ['--test'];
  if (layer === 'integration' && process.env.CI === 'true') {
    nodeArgs.push('--test-concurrency=2');
  } else if (coverage && layer === 'unit') {
    const maxWorkers = Math.min(8, Math.max(2, Math.floor(availableParallelism() / 2)));
    nodeArgs.push(`--test-concurrency=${maxWorkers}`);
  }
  const enforceFloors = coverage && layer === 'unit' && filters.length === 0;
  if (coverage) {
    nodeArgs.push(...COVERAGE_FLAGS);
    if (enforceFloors) {
      nodeArgs.push(...UNIT_COVERAGE_FLOOR_FLAGS);
    }
  }
  if (reporterArgs.length > 0) nodeArgs.push(...reporterArgs);
  nodeArgs.push(...files.map((f) => relative(ROOT, f)));

  const res = spawnSync(process.execPath, nodeArgs, { cwd: ROOT, stdio: 'inherit' });
  if (res.error) throw res.error;
  const status = res.status ?? 1;
  if (status !== 0 || !enforceFloors) return status;

  const v8CovDir = mkdtempSync(join(tmpdir(), 'gemini-ovo-v8cov-'));
  try {
    await runWorkerCoverageProbe(v8CovDir);
    const pbStatus = runPlaybookDirectCoverage(v8CovDir);
    if (pbStatus !== 0) {
      console.error('[coverage-merge] FAIL: Direct playbook coverage pass exited with code', pbStatus);
      return pbStatus;
    }
    const workerPath = resolve(ROOT, 'dist/runner/worker-entry.js');
    const workerCov = computeMergedV8Coverage(v8CovDir, workerPath);
    if (!workerCov) {
      console.error('[coverage-merge] FAIL: No child-process V8 coverage recorded for dist/runner/worker-entry.js');
      return 1;
    }
    const pbDir = resolve(ROOT, 'dist/runner/playbooks');
    const pbFiles = readdirSync(pbDir).filter((f) => f.endsWith('.js')).map((f) => resolve(pbDir, f));
    const pbCov = computeAggregateV8Coverage(v8CovDir, pbFiles);
    console.log(
      `[coverage-merge] worker-entry.js=${workerCov.pct}% (${workerCov.coveredBytes}/${workerCov.totalBytes} B, floor >= ${WORKER_ENTRY_V8_MIN_PCT}%) | playbooks=${pbCov.pct}% (${pbCov.filesCovered}/${pbCov.filesTotal} files, floor >= ${PLAYBOOKS_V8_MIN_PCT}%)`
    );
    if (workerCov.pct < WORKER_ENTRY_V8_MIN_PCT) {
      console.error(`[coverage-merge] FAIL: worker-entry.js V8 coverage ${workerCov.pct}% < floor ${WORKER_ENTRY_V8_MIN_PCT}%`);
      return 1;
    }
    if (pbCov.pct < PLAYBOOKS_V8_MIN_PCT) {
      console.error(`[coverage-merge] FAIL: playbooks V8 coverage ${pbCov.pct}% < floor ${PLAYBOOKS_V8_MIN_PCT}%`);
      return 1;
    }
    return 0;
  } finally {
    rmSync(v8CovDir, { recursive: true, force: true });
  }
}

async function main() {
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
    exitCode = await runNodeTest(selectedTests, opts);
    if (exitCode !== 0) process.exit(exitCode);
  }

  if (runPerfBench) {
    const benchRes = spawnSync(process.execPath, [perfBench, '--source=dist'], { cwd: ROOT, stdio: 'inherit' });
    if (benchRes.error) throw benchRes.error;
    if ((benchRes.status ?? 1) !== 0) process.exit(benchRes.status ?? 1);
  }
}

main();
