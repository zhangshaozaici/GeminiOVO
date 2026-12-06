#!/usr/bin/env node
/**
 * Human-readable flight-recorder log inspector (`npm run logs`).
 *
 * Flags:
 *   --tail [n]                Show last N matching events (default: 50)
 *   -f, --follow              Stream new matching lines as they arrive (handles rotation)
 *   --errors                  Only warn/error/failed/unknown/timeout events
 *   --job <job_id>            Filter by job_id (exact or prefix match)
 *   --request <request_id>    Filter by request_id (exact or prefix match)
 *   --plan <plan_id>          Filter by plan_id (exact or prefix match)
 *   --since <10m|1h|30s|2d>   Only events within the given lookback window
 *   --file <path>             Trace NDJSON path (default: GEMINI_OVO_TRACE_PATH or ~/.gemini-ovo/trace.ndjson)
 *   --metrics <path>          Metrics JSON path for --export-incident
 *   --export-incident <file>  Write sanitized incident bundle (recent anomalies + metrics snapshot)
 */
import { existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, closeSync, statSync, unwatchFile, watchFile, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_DATA_DIR = join(homedir(), '.gemini-ovo');
const DEFAULT_TRACE_PATH = join(DEFAULT_DATA_DIR, 'trace.ndjson');
const DEFAULT_METRICS_PATH = join(DEFAULT_DATA_DIR, 'metrics.json');

const DURATION_RE = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)$/i;
const UNIT_MS = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };
const SENSITIVE_KEY_RE = /secret|token|authorization|password|daemon[_-]?key|api[_-]?key/i;
const BEARER_RE = /Bearer\s+[A-Za-z0-9._~+/=-]+/gi;
const HEX_SECRET_RE = /\b[0-9a-f]{64}\b/gi;

export function parseDurationMs(spec) {
  const m = typeof spec === 'string' ? spec.trim().match(DURATION_RE) : null;
  if (!m) throw new Error(`Invalid --since duration "${spec}". Use e.g. 30s, 10m, 1h, 2d.`);
  return Math.round(Number(m[1]) * UNIT_MS[m[2].toLowerCase()]);
}

export function parseLogsArgs(argv) {
  const opts = {
    file: process.env.GEMINI_OVO_TRACE_PATH ?? DEFAULT_TRACE_PATH,
    metricsFile: process.env.GEMINI_OVO_METRICS_PATH ?? DEFAULT_METRICS_PATH,
    tail: 50,
    follow: false,
    errors: false,
    job: null,
    request: null,
    plan: null,
    sinceMs: null,
    exportIncident: null,
    includeRotated: true,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '-f' || arg === '--follow') opts.follow = true;
    else if (arg === '--errors') opts.errors = true;
    else if (arg === '--no-rotated') opts.includeRotated = false;
    else if (arg === '--tail') {
      const next = argv[i + 1];
      if (next && !next.startsWith('-')) {
        const n = Number(next);
        if (!Number.isSafeInteger(n) || n < 1) throw new Error(`Invalid --tail count: ${next}`);
        opts.tail = n;
        i++;
      }
    } else if (arg === '--job' && argv[i + 1]) {
      opts.job = argv[++i];
    } else if (arg === '--request' && argv[i + 1]) {
      opts.request = argv[++i];
    } else if (arg === '--plan' && argv[i + 1]) {
      opts.plan = argv[++i];
    } else if (arg === '--since' && argv[i + 1]) {
      opts.sinceMs = parseDurationMs(argv[++i]);
    } else if (arg === '--file' && argv[i + 1]) {
      opts.file = resolve(argv[++i]);
    } else if (arg === '--metrics' && argv[i + 1]) {
      opts.metricsFile = resolve(argv[++i]);
    } else if (arg === '--export-incident' && argv[i + 1]) {
      opts.exportIncident = resolve(argv[++i]);
    } else {
      throw new Error(`Unknown or incomplete argument: ${arg}`);
    }
  }
  return opts;
}

export function parseTraceLines(text) {
  const events = [];
  if (!text) return events;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === 'object' && typeof parsed.event === 'string') {
        events.push(parsed);
      }
    } catch {
      // Skip partial/corrupt trailing line safely.
    }
  }
  return events;
}

export function isErrorLikeEvent(ev) {
  if (!ev || typeof ev !== 'object') return false;
  if (ev.level === 'warn' || ev.level === 'error') return true;
  if (ev.ok === false) return true;
  if (ev.detail && ev.detail.effects === 'unknown') return true;
  if (typeof ev.reason === 'string' && /timeout|unknown|fence|error|dirty|paused|death|kicked/i.test(ev.reason)) {
    return true;
  }
  return false;
}

export function filterTraceEvents(events, { errors = false, job = null, request = null, plan = null, sinceMs = null, nowMs = Date.now() } = {}) {
  const cutoff = sinceMs != null ? nowMs - sinceMs : null;
  const jobNeedle = typeof job === 'string' && job.trim() ? job.trim().toLowerCase() : null;
  const reqNeedle = typeof request === 'string' && request.trim() ? request.trim().toLowerCase() : null;
  const planNeedle = typeof plan === 'string' && plan.trim() ? plan.trim().toLowerCase() : null;
  return events.filter((ev) => {
    if (cutoff !== null) {
      const ts = Date.parse(ev.ts ?? '');
      if (!Number.isFinite(ts) || ts < cutoff) return false;
    }
    if (jobNeedle !== null) {
      const id = typeof ev.job_id === 'string' ? ev.job_id.toLowerCase() : '';
      if (!id || (!id.startsWith(jobNeedle) && id !== jobNeedle)) return false;
    }
    if (reqNeedle !== null) {
      const id = typeof ev.request_id === 'string' ? ev.request_id.toLowerCase() : '';
      if (!id || (!id.startsWith(reqNeedle) && id !== reqNeedle)) return false;
    }
    if (planNeedle !== null) {
      const id = typeof ev.plan_id === 'string' ? ev.plan_id.toLowerCase() : '';
      if (!id || (!id.startsWith(planNeedle) && id !== planNeedle)) return false;
    }
    if (errors && !isErrorLikeEvent(ev)) return false;
    return true;
  });
}

export function readTraceWithRotated(filePath, { includeRotated = true } = {}) {
  const chunks = [];
  if (includeRotated && filePath) {
    const dir = dirname(filePath);
    const base = basename(filePath);
    if (existsSync(dir)) {
      const backups = [];
      for (const name of readdirSync(dir)) {
        if (!name.startsWith(`${base}.`)) continue;
        const suffix = name.slice(base.length + 1);
        if (!/^\d+$/.test(suffix)) continue;
        backups.push({ n: Number(suffix), path: join(dir, name) });
      }
      backups.sort((a, b) => b.n - a.n);
      for (const b of backups) {
        try {
          chunks.push(readFileSync(b.path, 'utf8'));
        } catch {
          // Ignore transient rotated file removal.
        }
      }
    }
  }
  if (filePath && existsSync(filePath)) {
    chunks.push(readFileSync(filePath, 'utf8'));
  }
  return chunks.join('\n');
}

export function formatTraceLine(ev) {
  const time = typeof ev.ts === 'string' && ev.ts.length >= 23 ? ev.ts.slice(11, 23) : (ev.ts ?? '--:--:--.---');
  const lvl = ev.level === 'error' ? 'ERR ' : ev.level === 'warn' ? 'WARN' : 'INFO';
  const jobTag = typeof ev.job_id === 'string' && ev.job_id ? ev.job_id.slice(0, 8) : '-       ';
  const parts = [`${time} [${lvl}] [${jobTag}] ${ev.cat ?? '?'}.${ev.event ?? '?'}`];
  if (typeof ev.epoch === 'number' && Number.isFinite(ev.epoch)) parts.push(`ep=${ev.epoch}`);
  if (ev.plan_id) parts.push(`plan=${ev.plan_id}`);
  if (ev.request_id) parts.push(`req=${ev.request_id}`);
  if (ev.step_id) parts.push(`step=${ev.step_id}`);
  if (typeof ev.ms === 'number' && Number.isFinite(ev.ms)) parts.push(`${Math.round(ev.ms)}ms`);
  if (typeof ev.ok === 'boolean') parts.push(ev.ok ? 'ok' : 'fail');
  if (ev.reason) parts.push(`reason=${ev.reason}`);
  if (ev.detail && typeof ev.detail === 'object') {
    const hints = [];
    for (const key of ['playbook', 'sub', 'effects', 'state', 'hazard', 'profile', 'queueLen', 'diagnosis']) {
      if (ev.detail[key] !== undefined && ev.detail[key] !== null) {
        const val = typeof ev.detail[key] === 'object' ? JSON.stringify(ev.detail[key]) : ev.detail[key];
        hints.push(`${key}=${val}`);
      }
    }
    if (hints.length > 0) parts.push(hints.join(' '));
  }
  return parts.join(' ');
}

function redactSnapshot(value) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    return value.replace(BEARER_RE, 'Bearer [REDACTED]').replace(HEX_SECRET_RE, '[REDACTED_SECRET]');
  }
  if (Array.isArray(value)) return value.map(redactSnapshot);
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = SENSITIVE_KEY_RE.test(k) ? '[REDACTED]' : redactSnapshot(v);
    }
    return out;
  }
  return value;
}

export function exportIncidentBundle({ traceFile, metricsFile, outPath, tail = 100, sinceMs = null, job = null, request = null, plan = null, nowMs = Date.now(), includeRotated = true }) {
  const rawTrace = readTraceWithRotated(traceFile, { includeRotated });
  const allEvents = parseTraceLines(rawTrace);
  const scoped = filterTraceEvents(allEvents, { job, request, plan, sinceMs, nowMs });
  const incidents = scoped.filter(isErrorLikeEvent).slice(-tail);
  const recentTimeline = scoped.slice(-tail);

  let metrics = null;
  if (metricsFile && existsSync(metricsFile)) {
    try {
      metrics = redactSnapshot(JSON.parse(readFileSync(metricsFile, 'utf8')));
    } catch {
      metrics = { _parseError: true };
    }
  }

  const bundle = {
    exportedAt: new Date(nowMs).toISOString(),
    sourceFile: traceFile,
    totalEvents: allEvents.length,
    scopedEvents: scoped.length,
    incidentCount: incidents.length,
    incidents,
    recentTimeline,
    metrics,
  };
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, JSON.stringify(bundle, null, 2) + '\n', 'utf8');
  return bundle;
}

function readNewChunk(filePath, offset) {
  const st = statSync(filePath);
  const start = st.size < offset ? 0 : offset;
  const len = st.size - start;
  if (len <= 0) return { text: '', nextOffset: st.size };
  const fd = openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(len);
    const bytesRead = readSync(fd, buf, 0, len, start);
    return { text: buf.subarray(0, bytesRead).toString('utf8'), nextOffset: start + bytesRead };
  } finally {
    closeSync(fd);
  }
}

function followFile(opts) {
  let offset = existsSync(opts.file) ? statSync(opts.file).size : 0;
  let carry = '';
  const onChange = () => {
    if (!existsSync(opts.file)) {
      offset = 0;
      carry = '';
      return;
    }
    const { text, nextOffset } = readNewChunk(opts.file, offset);
    offset = nextOffset;
    if (!text) return;
    const combined = carry + text;
    const lines = combined.split(/\r?\n/);
    carry = lines.pop() ?? '';
    const events = parseTraceLines(lines.join('\n'));
    const matched = filterTraceEvents(events, { errors: opts.errors, job: opts.job, request: opts.request, plan: opts.plan, sinceMs: opts.sinceMs });
    for (const ev of matched) console.log(formatTraceLine(ev));
  };
  watchFile(opts.file, { interval: 250 }, onChange);
  const cleanup = () => {
    unwatchFile(opts.file, onChange);
    process.exit(0);
  };
  process.once('SIGINT', cleanup);
  process.once('SIGTERM', cleanup);
}

function main() {
  const opts = parseLogsArgs(process.argv.slice(2));
  if (opts.help) {
    console.log('Usage: npm run logs -- [--tail [N]] [-f|--follow] [--errors] [--job <id>] [--request <id>] [--plan <id>] [--since <10m|1h>] [--file <path>] [--export-incident <out.json>]');
    return;
  }
  if (opts.exportIncident) {
    const bundle = exportIncidentBundle({
      traceFile: opts.file,
      metricsFile: opts.metricsFile,
      outPath: opts.exportIncident,
      tail: opts.tail,
      sinceMs: opts.sinceMs,
      job: opts.job,
      request: opts.request,
      plan: opts.plan,
      includeRotated: opts.includeRotated,
    });
    console.log(`[logs] Exported incident bundle to ${opts.exportIncident} (${bundle.incidentCount} incidents, ${bundle.recentTimeline.length} timeline events).`);
    return;
  }
  const rawTrace = readTraceWithRotated(opts.file, { includeRotated: opts.includeRotated });
  if (!rawTrace && !existsSync(opts.file)) {
    if (opts.follow) {
      console.log(`[logs] Waiting for trace file: ${opts.file}`);
      followFile(opts);
      return;
    }
    console.log(`[logs] No trace file found at ${opts.file}.`);
    return;
  }
  const all = parseTraceLines(rawTrace);
  const filtered = filterTraceEvents(all, { errors: opts.errors, job: opts.job, request: opts.request, plan: opts.plan, sinceMs: opts.sinceMs });
  const shown = filtered.slice(-opts.tail);
  if (shown.length === 0 && !opts.follow) {
    console.log(`[logs] 0 matching events (scanned ${all.length} total from ${opts.file}).`);
    return;
  }
  for (const ev of shown) console.log(formatTraceLine(ev));
  if (opts.follow) followFile(opts);
}

const isMain = resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    main();
  } catch (err) {
    console.error(`[logs] ERROR: ${err?.message ?? err}`);
    process.exit(1);
  }
}
