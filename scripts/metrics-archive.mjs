import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const METRICS_REPORT_SCRIPT = resolve(ROOT, 'scripts/metrics-report.mjs');

const argv = process.argv.slice(2);
const tag = argv.find((a) => !a.startsWith('-'));
if (!tag || argv.includes('--help') || argv.includes('-h')) {
  console.log('Usage: npm run metrics:archive -- <tag> [--file <path>] [--history-dir <dir>]');
  process.exit(tag ? 0 : 1);
}

const forwarded = ['--save', tag, '--json'];
for (let i = 0; i < argv.length; i++) {
  const arg = argv[i];
  if (arg === tag) continue;
  forwarded.push(arg);
}

if (!existsSync(METRICS_REPORT_SCRIPT)) {
  console.error(`Missing metrics-report script: ${METRICS_REPORT_SCRIPT}`);
  process.exit(1);
}

const { runMetricsCli } = await import(pathToFileURL(METRICS_REPORT_SCRIPT).href);
const res = await runMetricsCli(forwarded, process.env);
if (res.stderr) process.stderr.write(res.stderr);
process.exit(res.code);
