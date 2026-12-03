import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CONTRACTS_DIST = resolve(ROOT, 'dist/contracts/index.js');
const METRICS_DIST = resolve(ROOT, 'dist/daemon/metrics-report.js');
for (const required of [CONTRACTS_DIST, METRICS_DIST]) {
  if (!existsSync(required)) {
    throw new Error(`Missing build output (${required}). 请先运行 npm run build`);
  }
}
const { DEFAULT_DATA_DIR, DEFAULT_METRICS_PATH } = await import(pathToFileURL(CONTRACTS_DIST).href);
const { compareMetricsSnapshots, computeDiagnosis, renderMetricsReport } = await import(pathToFileURL(METRICS_DIST).href);

const LABEL_RE = /^[A-Za-z0-9._-]{1,64}$/;

function parseArgs(argv) {
  const opts = {
    file: null,
    compare: null,
    save: null,
    historyDir: null,
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--json') opts.json = true;
    else if ((arg === '--file' || arg === '-f') && argv[i + 1]) opts.file = argv[++i];
    else if ((arg === '--compare' || arg === '-c') && argv[i + 1]) opts.compare = argv[++i];
    else if ((arg === '--save' || arg === '-s') && argv[i + 1]) opts.save = argv[++i];
    else if (arg === '--history-dir' && argv[i + 1]) opts.historyDir = argv[++i];
    else throw new Error(`Unknown or incomplete option: ${arg}`);
  }
  return opts;
}

function usage() {
  return [
    'Usage: npm run metrics -- [options]',
    '',
    'Options:',
    '  -f, --file <path>      Metrics JSON file (default: GEMINI_OVO_METRICS_PATH or ~/.gemini-ovo/metrics.json)',
    '  -c, --compare <path>   Compare current metrics against a saved baseline JSON',
    '  -s, --save <label>     Save labeled baseline snapshot to ~/.gemini-ovo/metrics-history/',
    '  --json                 Print machine-readable diagnosis/comparison JSON',
    '  -h, --help             Show this help',
  ].join('\n');
}

export function validateSaveLabel(label) {
  if (typeof label !== 'string' || !LABEL_RE.test(label) || label.includes('..') || label === '.') {
    throw new Error('Save label must match /^[A-Za-z0-9._-]{1,64}$/ without ".." or path separators.');
  }
  return label;
}

async function readJsonFile(filePath, kind) {
  let raw;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') {
      throw new Error(`${kind} file not found: ${filePath}`);
    }
    throw new Error(`Failed reading ${kind} file (${filePath}): ${err.message}`);
  }
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') throw new Error('expected JSON object');
    return parsed;
  } catch (err) {
    throw new Error(`Invalid JSON in ${kind} file (${filePath}): ${err.message}`);
  }
}

async function saveBaselineCopy(snapshot, label, historyDir) {
  validateSaveLabel(label);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const target = join(historyDir, `${stamp}-${label}.json`);
  const tmp = `${target}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  try {
    await writeFile(tmp, JSON.stringify(snapshot, null, 2) + '\n', { mode: 0o600 });
    await rename(tmp, target);
  } catch (err) {
    await unlink(tmp).catch(() => {});
    throw err;
  }
  return target;
}

export async function runMetricsCli(argv = process.argv.slice(2), env = process.env) {
  const opts = parseArgs(argv);
  if (opts.help) {
    return { code: 0, stdout: usage() + '\n', stderr: '' };
  }
  const filePath = resolve(opts.file ?? env.GEMINI_OVO_METRICS_PATH ?? DEFAULT_METRICS_PATH);
  const snapshot = await readJsonFile(filePath, 'Metrics');
  const baseline = opts.compare ? await readJsonFile(resolve(opts.compare), 'Baseline') : null;
  let stderr = '';

  if (opts.save !== null) {
    const historyDir = resolve(opts.historyDir ?? join(dirname(filePath) === resolve(DEFAULT_DATA_DIR) ? DEFAULT_DATA_DIR : dirname(filePath), 'metrics-history'));
    const savedPath = await saveBaselineCopy(snapshot, opts.save, historyDir);
    stderr += `[metrics] Saved baseline snapshot: ${savedPath}\n`;
  }

  if (opts.json) {
    const diagnosis = snapshot.diagnosis ?? computeDiagnosis(snapshot);
    const out = {
      collected_at: snapshot.collected_at ?? null,
      diagnosis,
      ...(baseline ? { comparison: compareMetricsSnapshots(baseline, snapshot) } : {}),
    };
    return { code: 0, stdout: JSON.stringify(out, null, 2) + '\n', stderr };
  }

  return { code: 0, stdout: renderMetricsReport(snapshot, { baseline }), stderr };
}

const isMain = resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const res = await runMetricsCli();
    if (res.stderr) process.stderr.write(res.stderr);
    if (res.stdout) process.stdout.write(res.stdout);
    process.exitCode = res.code;
  } catch (err) {
    process.stderr.write(`[metrics] ${err.message}\n`);
    process.exitCode = 1;
  }
}
