import { lstatSync } from 'node:fs';
import { link, mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export const DEFAULT_DATA_DIR = join(homedir(), '.gemini-ovo');
export const DEFAULT_SECRET_PATH = join(DEFAULT_DATA_DIR, 'daemon.key');
export const DEFAULT_PROFILES_PATH = join(DEFAULT_DATA_DIR, 'profiles.json');
export const DEFAULT_LOG_PATH = join(DEFAULT_DATA_DIR, 'daemon.log');
export const DEFAULT_METRICS_PATH = join(DEFAULT_DATA_DIR, 'metrics.json');
export const DEFAULT_TRACE_PATH = join(DEFAULT_DATA_DIR, 'trace.ndjson');
export const DEFAULT_MEMORY_DIR = join(DEFAULT_DATA_DIR, 'memory');

export type TraceLevel = 'info' | 'warn' | 'error';

export type TraceCategory =
  | 'mcp'
  | 'queue'
  | 'lease'
  | 'rpc'
  | 'reflex'
  | 'txn'
  | 'nav'
  | 'chat'
  | 'conn';

export interface TraceEvent {
  ts: string;
  level: TraceLevel;
  epoch: number;
  job_id: string | null;
  plan_id: string | null;
  request_id?: string | null;
  step_id?: string | null;
  cat: TraceCategory;
  event: string;
  ms: number | null;
  ok: boolean | null;
  reason: string | null;
  detail: Record<string, unknown> | null;
}

export interface TraceRecordInput {
  level?: TraceLevel;
  epoch?: number;
  job_id?: string | null;
  plan_id?: string | null;
  request_id?: string | null;
  step_id?: string | null;
  cat: TraceCategory;
  event: string;
  ms?: number | null;
  ok?: boolean | null;
  reason?: string | null;
  detail?: Record<string, unknown> | null;
  urgent?: boolean;
}

export function isValidSecretHex(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

export function assertSafeSecretStat(
  st: { isSymbolicLink(): boolean; isFile(): boolean; mode: number },
  secretPath: string,
  platform: string = process.platform,
): void {
  if (st.isSymbolicLink()) {
    throw new Error(`Shared secret at "${secretPath}" must not be a symbolic link.`);
  }
  if (!st.isFile()) {
    throw new Error(`Shared secret at "${secretPath}" must be a regular file.`);
  }
  if (platform !== 'win32' && (st.mode & 0o077) !== 0) {
    throw new Error(
      `Shared secret at "${secretPath}" has unsafe permissions (mode 0${(st.mode & 0o777).toString(8)}); expected 0600.`,
    );
  }
}

async function readValidSecret(secretPath: string) {
  let st;
  try {
    st = lstatSync(secretPath);
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw err;
  }
  assertSafeSecretStat(st, secretPath);
  try {
    const content = (await readFile(secretPath, 'utf8')).trim();
    return isValidSecretHex(content) ? content : null;
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw err;
  }
}

/**
 * Atomically ensures a 64-char hex shared secret exists at `secretPath`
 * using temp-file + hard-link publishing so concurrent readers never observe partial writes.
 */
export async function ensureSharedSecret(secretPath = process.env.GEMINI_OVO_SECRET_PATH ?? DEFAULT_SECRET_PATH) {
  const existing = await readValidSecret(secretPath);
  if (existing) return existing;

  await mkdir(dirname(secretPath), { recursive: true, mode: 0o700 });
  const tmpPath = `${secretPath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  const secret = randomBytes(32).toString('hex');

  try {
    await writeFile(tmpPath, `${secret}\n`, { mode: 0o600, flag: 'wx' });
    try {
      await link(tmpPath, secretPath);
      return secret;
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') throw err;
    }
  } finally {
    await unlink(tmpPath).catch(() => {});
  }

  for (let i = 0; i < 20; i++) {
    const published = await readValidSecret(secretPath);
    if (published) return published;
    await delay(10);
  }
  throw new Error(`Shared secret at "${secretPath}" exists but is invalid or unreadable.`);
}
