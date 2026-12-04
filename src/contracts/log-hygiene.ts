import { readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { readdir, rename, rm, stat } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

const TRANSIENT_LOCK_CODES = ['EBUSY', 'EPERM', 'EACCES'] as const;

function isErrno(err: unknown, ...codes: string[]): boolean {
  const code = (err as NodeJS.ErrnoException | null | undefined)?.code;
  return typeof code === 'string' && codes.includes(code);
}

function splitDirAndBase(filePath: string) {
  const slash = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'));
  return {
    dir: slash >= 0 ? (filePath.slice(0, slash) || '.') : '.',
    base: slash >= 0 ? filePath.slice(slash + 1) : filePath,
  };
}

/**
 * Renames `src` to `dst`, retrying transient Windows file-lock errors (`EBUSY`/`EPERM`/`EACCES`).
 */
export async function renameWithRetry(
  src: string,
  dst: string,
  { attempts = 4, baseDelayMs = 15 }: { attempts?: number; baseDelayMs?: number } = {},
): Promise<void> {
  const maxAttempts = Math.max(1, attempts);
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      await rename(src, dst);
      return;
    } catch (err: unknown) {
      if (!isErrno(err, ...TRANSIENT_LOCK_CODES) || attempt === maxAttempts - 1) {
        throw err;
      }
      await delay(baseDelayMs * (attempt + 1));
    }
  }
}

async function rmWithRetry(
  target: string,
  { attempts = 4, baseDelayMs = 15 }: { attempts?: number; baseDelayMs?: number } = {},
): Promise<void> {
  const maxAttempts = Math.max(1, attempts);
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      await rm(target, { force: true });
      return;
    } catch (err: unknown) {
      if (!isErrno(err, ...TRANSIENT_LOCK_CODES) || attempt === maxAttempts - 1) {
        throw err;
      }
      await delay(baseDelayMs * (attempt + 1));
    }
  }
}

async function renameReplacing(src: string, dst: string) {
  try {
    await renameWithRetry(src, dst);
    return true;
  } catch (err: unknown) {
    if (isErrno(err, 'ENOENT')) return false;
    if (isErrno(err, 'EEXIST', ...TRANSIENT_LOCK_CODES)) {
      await rmWithRetry(dst);
      try {
        await renameWithRetry(src, dst);
        return true;
      } catch (err2: unknown) {
        if (isErrno(err2, 'ENOENT')) return false;
        throw err2;
      }
    }
    throw err;
  }
}

async function pruneOverflowBackups(logPath: string, keepBackups: number) {
  const { dir, base } = splitDirAndBase(logPath);
  const prefix = `${base}.`;
  let entries;
  try {
    entries = await readdir(dir);
  } catch (err: unknown) {
    if (isErrno(err, 'ENOENT')) return;
    throw err;
  }
  for (const entry of entries) {
    if (!entry.startsWith(prefix)) continue;
    const suffix = entry.slice(prefix.length);
    if (!/^\d+$/.test(suffix)) continue;
    const index = Number(suffix);
    if (index > keepBackups) {
      await rmWithRetry(`${logPath}.${suffix}`);
    }
  }
}

function renameReplacingSync(src: string, dst: string): boolean {
  try {
    renameSync(src, dst);
    return true;
  } catch (err: unknown) {
    if (isErrno(err, 'ENOENT')) return false;
    if (isErrno(err, 'EEXIST', ...TRANSIENT_LOCK_CODES)) {
      rmSync(dst, { force: true });
      renameSync(src, dst);
      return true;
    }
    throw err;
  }
}

function pruneOverflowBackupsSync(logPath: string, keepBackups: number): void {
  const { dir, base } = splitDirAndBase(logPath);
  const prefix = `${base}.`;
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch (err: unknown) {
    if (isErrno(err, 'ENOENT')) return;
    throw err;
  }
  for (const entry of entries) {
    if (!entry.startsWith(prefix)) continue;
    const suffix = entry.slice(prefix.length);
    if (!/^\d+$/.test(suffix)) continue;
    if (Number(suffix) > keepBackups) {
      try {
        rmSync(`${logPath}.${suffix}`, { force: true });
      } catch (err: unknown) {
        if (!isErrno(err, ...TRANSIENT_LOCK_CODES, 'ENOENT')) throw err;
      }
    }
  }
}

/**
 * Synchronous size-gated log rotation (best-effort on transient file locks).
 */
export function rotateLogIfNeededSync(
  logPath: string,
  { maxBytes = 2 * 1024 * 1024, keepBackups = 2 }: { maxBytes?: number; keepBackups?: number } = {},
) {
  let info;
  try {
    info = statSync(logPath);
  } catch (err: unknown) {
    if (isErrno(err, 'ENOENT')) return { rotated: false, reason: 'missing' };
    if (isErrno(err, ...TRANSIENT_LOCK_CODES)) return { rotated: false, reason: 'locked' };
    throw err;
  }
  if (info.size < maxBytes) {
    return { rotated: false, size: info.size };
  }

  const backups = Number.isSafeInteger(keepBackups) && keepBackups >= 0 ? keepBackups : 2;
  try {
    pruneOverflowBackupsSync(logPath, backups);
    if (backups === 0) {
      rmSync(logPath, { force: true });
      return { rotated: true, size: info.size, backupPath: null };
    }
    for (let i = backups - 1; i >= 1; i--) {
      renameReplacingSync(`${logPath}.${i}`, `${logPath}.${i + 1}`);
    }
    const backupPath = `${logPath}.1`;
    const moved = renameReplacingSync(logPath, backupPath);
    if (!moved) return { rotated: false, size: info.size, reason: 'missing' };
    return { rotated: true, size: info.size, backupPath };
  } catch (err: unknown) {
    if (isErrno(err, ...TRANSIENT_LOCK_CODES)) {
      return { rotated: false, size: info.size, reason: 'locked' };
    }
    throw err;
  }
}

/**
 * Size-gated log rotation keeping up to `keepBackups` numbered `.1`, `.2`, ... backups.
 */
export async function rotateLogIfNeeded(logPath: string, { maxBytes = 2 * 1024 * 1024, keepBackups = 2 } = {}) {
  let info;
  try {
    info = await stat(logPath);
  } catch (err: unknown) {
    if (isErrno(err, 'ENOENT')) return { rotated: false, reason: 'missing' };
    throw err;
  }
  if (info.size < maxBytes) {
    return { rotated: false, size: info.size };
  }

  const backups = Number.isSafeInteger(keepBackups) && keepBackups >= 0 ? keepBackups : 2;
  await pruneOverflowBackups(logPath, backups);

  if (backups === 0) {
    await rmWithRetry(logPath);
    return { rotated: true, size: info.size, backupPath: null };
  }

  for (let i = backups - 1; i >= 1; i--) {
    await renameReplacing(`${logPath}.${i}`, `${logPath}.${i + 1}`);
  }
  const backupPath = `${logPath}.1`;
  await renameReplacing(logPath, backupPath);
  return { rotated: true, size: info.size, backupPath };
}
