import { readdir, rename, rm, stat } from 'node:fs/promises';

function splitDirAndBase(filePath: any) {
  const slash = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'));
  return {
    dir: slash >= 0 ? (filePath.slice(0, slash) || '.') : '.',
    base: slash >= 0 ? filePath.slice(slash + 1) : filePath,
  };
}

async function renameReplacing(src: any, dst: any) {
  try {
    await rename(src, dst);
  } catch (err: any) {
    if (err?.code === 'ENOENT') return false;
    if (err?.code === 'EEXIST' || err?.code === 'EPERM') {
      await rm(dst, { force: true });
      await rename(src, dst);
      return true;
    }
    throw err;
  }
  return true;
}

async function pruneOverflowBackups(logPath: any, keepBackups: any) {
  const { dir, base } = splitDirAndBase(logPath);
  const prefix = `${base}.`;
  let entries;
  try {
    entries = await readdir(dir);
  } catch (err: any) {
    if (err?.code === 'ENOENT') return;
    throw err;
  }
  for (const entry of entries) {
    if (!entry.startsWith(prefix)) continue;
    const suffix = entry.slice(prefix.length);
    if (!/^\d+$/.test(suffix)) continue;
    const index = Number(suffix);
    if (index > keepBackups) {
      await rm(`${logPath}.${suffix}`, { force: true });
    }
  }
}

/**
 * Size-gated log rotation keeping up to `keepBackups` numbered `.1`, `.2`, ... backups.
 */
export async function rotateLogIfNeeded(logPath: any, { maxBytes = 2 * 1024 * 1024, keepBackups = 2 } = {}) {
  let info;
  try {
    info = await stat(logPath);
  } catch (err: any) {
    if (err?.code === 'ENOENT') return { rotated: false, reason: 'missing' };
    throw err;
  }
  if (info.size < maxBytes) {
    return { rotated: false, size: info.size };
  }

  const backups = Number.isSafeInteger(keepBackups) && keepBackups >= 0 ? keepBackups : 2;
  await pruneOverflowBackups(logPath, backups);

  if (backups === 0) {
    await rm(logPath, { force: true });
    return { rotated: true, size: info.size, backupPath: null };
  }

  for (let i = backups - 1; i >= 1; i--) {
    await renameReplacing(`${logPath}.${i}`, `${logPath}.${i + 1}`);
  }
  const backupPath = `${logPath}.1`;
  await renameReplacing(logPath, backupPath);
  return { rotated: true, size: info.size, backupPath };
}
