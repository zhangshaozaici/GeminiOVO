import { appendFileSync, mkdirSync, statSync } from 'node:fs';
import { appendFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { rotateLogIfNeeded, rotateLogIfNeededSync, type TraceCategory, type TraceEvent, type TraceRecordInput } from '../contracts/index.js';

export type FlightTraceCategory = TraceCategory | 'http' | 'runner' | 'fence';
export type FlightTraceEvent = Omit<TraceEvent, 'cat'> & { cat: FlightTraceCategory };
export type FlightTraceRecordInput = Omit<TraceRecordInput, 'cat'> & { cat: FlightTraceCategory };

const DEFAULT_FLUSH_INTERVAL_MS = 200;
const DEFAULT_BATCH_SIZE = 64;
const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;
const DEFAULT_KEEP_BACKUPS = 3;
const DEFAULT_MAX_DETAIL_BYTES = 2048;
const DEFAULT_RECENT_CAPACITY = 64;

const SENSITIVE_KEY_RE = /secret|token|authorization|password|daemon[_-]?key|api[_-]?key/i;
const OMIT_GRID_KEYS = new Set(['grid', 'blocks', 'rle', 'palette']);
const BEARER_RE = /Bearer\s+[A-Za-z0-9._~+/=-]+/gi;
const HEX_SECRET_RE = /\b[0-9a-f]{64}\b/gi;
const INTEGRITY_HASH_KEY_RE = /^(?:sha256|checksum)$/i;
const INTEGRITY_HASH_VAL_RE = /^(?:sha256:)?[0-9a-f]{64}$/i;
const URGENT_EVENTS = new Set([
  'death', 'disconnect', 'kicked', 'end', 'error', 'write_fence', 'uncaught_exception', 'unhandled_rejection',
]);
const URGENT_REASONS = new Set(['write_fence', 'unconfirmed_effect', 'unknown_effects', 'body_dirty']);

export interface FlightRecorderOptions {
  tracePath?: string | null;
  flushIntervalMs?: number;
  batchSize?: number;
  maxBytes?: number;
  keepBackups?: number;
  maxDetailBytes?: number;
  recentCapacity?: number;
  getEpoch?: () => number;
}
function scrubString(value: string): string {
  const scrubbed = value.replace(BEARER_RE, 'Bearer [REDACTED]').replace(HEX_SECRET_RE, '[REDACTED_SECRET]');
  return scrubbed.length > 512 ? `${scrubbed.slice(0, 509)}...` : scrubbed;
}
function sanitizeValue(value: unknown, depth: number): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return scrubString(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return `${value}n`;
  if (depth >= 4) return '[DEPTH_LIMIT]';
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    const cap = Math.min(value.length, 16);
    for (let i = 0; i < cap; i++) out.push(sanitizeValue(value[i], depth + 1));
    if (value.length > cap) out.push(`...+${value.length - cap}`);
    return out;
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    let count = 0;
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === undefined) continue;
      if (++count > 32) {
        out._omittedKeys = true;
        break;
      }
      if (SENSITIVE_KEY_RE.test(k)) {
        out[k] = '[REDACTED]';
      } else if (INTEGRITY_HASH_KEY_RE.test(k) && typeof v === 'string' && INTEGRITY_HASH_VAL_RE.test(v)) {
        out[k] = v.toLowerCase();
      } else if (OMIT_GRID_KEYS.has(k) && (Array.isArray(v) || typeof v === 'string')) {
        out[k] = `[OMITTED:${Array.isArray(v) ? v.length : v.length}]`;
      } else {
        out[k] = sanitizeValue(v, depth + 1);
      }
    }
    return out;
  }
  return scrubString(String(value));
}

export function sanitizeTraceDetail(
  detail: Record<string, unknown> | null | undefined,
  maxBytes = DEFAULT_MAX_DETAIL_BYTES,
): Record<string, unknown> | null {
  if (!detail || typeof detail !== 'object' || Array.isArray(detail)) return null;
  const cleaned = sanitizeValue(detail, 0) as Record<string, unknown>;
  if (Object.keys(cleaned).length === 0) return null;
  const json = JSON.stringify(cleaned);
  const bytes = Buffer.byteLength(json, 'utf8');
  if (bytes <= maxBytes) return cleaned;
  const previewCap = Math.max(64, Math.floor(maxBytes / 2));
  return { _truncated: true, bytes, preview: json.slice(0, previewCap) };
}

function isUrgentEvent(input: FlightTraceRecordInput): boolean {
  if (input.urgent === true) return true;
  if (URGENT_EVENTS.has(input.event)) return true;
  if (input.reason && URGENT_REASONS.has(input.reason)) return true;
  if (input.detail && input.detail.effects === 'unknown') return true;
  return false;
}
export class FlightRecorder {
  readonly tracePath: string | null;
  private readonly flushIntervalMs: number;
  private readonly batchSize: number;
  private readonly maxBytes: number;
  private readonly keepBackups: number;
  private readonly maxDetailBytes: number;
  private readonly recentCapacity: number;
  private readonly getEpoch: () => number;
  private pending: string[] = [];
  private ring: FlightTraceEvent[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private flushChain: Promise<void> = Promise.resolve();
  private estimatedBytes = 0;
  private dirEnsured = false;
  private closed = false;
  private flushingAsync = false;
  private pendingAsyncFlushes = 0;
  flushErrors = 0;
  droppedEntries = 0;
  private readonly onBeforeExit: (() => void) | null = null;

  constructor(opts: FlightRecorderOptions = {}) {
    this.tracePath = typeof opts.tracePath === 'string' && opts.tracePath.trim() ? opts.tracePath.trim() : null;
    this.flushIntervalMs = opts.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS;
    this.batchSize = opts.batchSize ?? DEFAULT_BATCH_SIZE;
    this.maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
    this.keepBackups = opts.keepBackups ?? DEFAULT_KEEP_BACKUPS;
    this.maxDetailBytes = opts.maxDetailBytes ?? DEFAULT_MAX_DETAIL_BYTES;
    this.recentCapacity = Math.max(1, opts.recentCapacity ?? DEFAULT_RECENT_CAPACITY);
    this.getEpoch = opts.getEpoch ?? (() => 0);

    if (this.tracePath) {
      try {
        this.estimatedBytes = statSync(this.tracePath).size;
      } catch {
        this.estimatedBytes = 0;
      }
      this.onBeforeExit = () => { this.flushSync(); };
      process.on('beforeExit', this.onBeforeExit);
    }
  }

  record(input: FlightTraceRecordInput): FlightTraceEvent {
    const entry: FlightTraceEvent = {
      ts: new Date().toISOString(),
      level: input.level ?? 'info',
      epoch: typeof input.epoch === 'number' && Number.isFinite(input.epoch) ? input.epoch : this.getEpoch(),
      job_id: input.job_id ?? null,
      plan_id: input.plan_id ?? null,
      request_id: input.request_id ? scrubString(String(input.request_id)) : null,
      step_id: input.step_id ? scrubString(String(input.step_id)) : null,
      cat: input.cat,
      event: input.event,
      ms: typeof input.ms === 'number' && Number.isFinite(input.ms) ? Math.round(input.ms) : null,
      ok: typeof input.ok === 'boolean' ? input.ok : null,
      reason: input.reason ? scrubString(String(input.reason)) : null,
      detail: sanitizeTraceDetail(input.detail, this.maxDetailBytes),
    };

    this.ring.push(entry);
    if (this.ring.length > this.recentCapacity) {
      this.ring.splice(0, this.ring.length - this.recentCapacity);
    }
    if (!this.tracePath || this.closed) return entry;
    this.pending.push(JSON.stringify(entry) + '\n');
    if (isUrgentEvent(input)) {
      if (this.flushingAsync && input.event !== 'uncaught_exception') {
        void this.flush();
      } else {
        this.flushSync();
      }
    } else if (this.pending.length >= this.batchSize) {
      void this.flush();
    } else if (!this.timer) {
      this.timer = setTimeout(() => {
        this.timer = null;
        void this.flush();
      }, this.flushIntervalMs);
      this.timer.unref?.();
    }
    return entry;
  }

  recent(limit = 15): FlightTraceEvent[] {
    const count = Math.max(0, Math.min(limit, this.ring.length));
    return count === 0 ? [] : this.ring.slice(-count);
  }

  flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (!this.tracePath || this.pending.length === 0) return this.flushChain;
    const batchCount = this.pending.length;
    const chunk = this.pending.join('');
    this.pending = [];
    const target = this.tracePath;
    // Mark async flush in-flight synchronously BEFORE scheduling microtask so
    // same-tick urgent record() calls cannot reorder ahead of this queued chunk.
    this.pendingAsyncFlushes++;
    this.flushingAsync = true;
    this.flushChain = this.flushChain.then(async () => {
      try {
        if (!this.dirEnsured) {
          await mkdir(dirname(target), { recursive: true, mode: 0o700 });
          this.dirEnsured = true;
        }
        const chunkBytes = Buffer.byteLength(chunk, 'utf8');
        if (this.estimatedBytes > 0 && this.estimatedBytes + chunkBytes > this.maxBytes) {
          const rot = await rotateLogIfNeeded(target, { maxBytes: this.maxBytes, keepBackups: this.keepBackups });
          if (rot.rotated) this.estimatedBytes = 0;
        }
        await appendFile(target, chunk, { encoding: 'utf8', mode: 0o600 });
        this.estimatedBytes += chunkBytes;
        if (this.estimatedBytes >= this.maxBytes) {
          const rot = await rotateLogIfNeeded(target, { maxBytes: this.maxBytes, keepBackups: this.keepBackups });
          if (rot.rotated) this.estimatedBytes = 0;
        }
      } catch {
        this.flushErrors++;
        this.droppedEntries += batchCount;
      } finally {
        this.pendingAsyncFlushes = Math.max(0, this.pendingAsyncFlushes - 1);
        this.flushingAsync = this.pendingAsyncFlushes > 0;
      }
    });
    return this.flushChain;
  }

  flushSync(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (!this.tracePath || this.pending.length === 0) return;
    const batch = this.pending;
    this.pending = [];
    const chunk = batch.join('');
    try {
      if (!this.dirEnsured) {
        mkdirSync(dirname(this.tracePath), { recursive: true, mode: 0o700 });
        this.dirEnsured = true;
      }
      const chunkBytes = Buffer.byteLength(chunk, 'utf8');
      if (!this.flushingAsync && this.estimatedBytes > 0 && this.estimatedBytes + chunkBytes > this.maxBytes) {
        const rot = rotateLogIfNeededSync(this.tracePath, { maxBytes: this.maxBytes, keepBackups: this.keepBackups });
        if (rot.rotated) this.estimatedBytes = 0;
      }
      appendFileSync(this.tracePath, chunk, { encoding: 'utf8', mode: 0o600 });
      this.estimatedBytes += chunkBytes;
      if (!this.flushingAsync && this.estimatedBytes >= this.maxBytes) {
        const rot = rotateLogIfNeededSync(this.tracePath, { maxBytes: this.maxBytes, keepBackups: this.keepBackups });
        if (rot.rotated) this.estimatedBytes = 0;
      }
    } catch (err: unknown) {
      this.flushErrors++;
      const code = (err as NodeJS.ErrnoException | null | undefined)?.code;
      if ((code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') && !this.closed) {
        const room = Math.max(0, 512 - this.pending.length);
        const kept = Math.min(batch.length, room);
        if (kept > 0) {
          this.pending = [...batch.slice(-kept), ...this.pending];
        }
        this.droppedEntries += batch.length - kept;
        void this.flush();
      } else {
        this.droppedEntries += batch.length;
      }
      // Never crash daemon main loop on diagnostic write failure.
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.onBeforeExit) process.off('beforeExit', this.onBeforeExit);
    await this.flush();
  }
}
