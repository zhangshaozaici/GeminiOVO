import { mkdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  API_VERSION,
  ContractError,
  DEFAULT_MEMORY_DIR,
  DEFAULT_METRICS_PATH,
  DEFAULT_SECRET_PATH,
  DEFAULT_TRACE_PATH,
  PROTOCOL_VERSION,
  ensureSharedSecret,
  ERROR_CODES as E,
  LIMITS,
} from '../contracts/index.js';
import { BlockWritePolicy, CommandPolicy, OwnerRegistry } from '../policy/index.js';
import { createMineflayerDriver, MineflayerAdapter } from '../body/index.js';
import { ChildProcessEngine, ScriptRunner } from '../runner/index.js';
import { DaemonCore } from './daemon-core.js';
import {
  PrivateHttpServer,
  formatLoopbackHostPort,
  normalizeLoopbackHost,
  type LoopbackBindHost,
} from './http-server.js';
import { loadProfiles, resolveProfileEndpoint, type ValidatedProfile } from './profile-store.js';

const MAX_STDERR_LINE_CHARS = 4096;
const BEARER_RE = /Bearer\s+[A-Za-z0-9._~+/=-]+/gi;
const HEX_SECRET_RE = /\b[0-9a-f]{64}\b/gi;

export interface DaemonLockInfo {
  pid: number;
  version?: string;
  protocolVersion?: string;
  port?: number;
  startedAt?: string;
}

export function scrubStderrText(text: string): string {
  return text.replace(BEARER_RE, 'Bearer [REDACTED]').replace(HEX_SECRET_RE, '[REDACTED_SECRET]');
}

function clipLogLine(line: string, maxChars = MAX_STDERR_LINE_CHARS): string {
  if (line.length <= maxChars) return line;
  const suffix = `... [clipped ${line.length - maxChars}c]`;
  const keep = Math.max(0, maxChars - suffix.length);
  return `${line.slice(0, keep)}${suffix}`;
}

export function clipStderrChunk(chunk: string | Uint8Array, encoding?: BufferEncoding | string, maxChars = MAX_STDERR_LINE_CHARS) {
  const str = typeof chunk === 'string'
    ? chunk
    : Buffer.isBuffer(chunk)
      ? chunk.toString((typeof encoding === 'string' ? encoding : 'utf8') as BufferEncoding)
      : String(chunk);
  const scrubbed = scrubStderrText(str);
  const changed = scrubbed !== str;
  if (!changed && scrubbed.length <= maxChars) return chunk;
  const clipped = scrubbed.length <= maxChars
    ? scrubbed
    : scrubbed.split('\n').map((line) => clipLogLine(line, maxChars)).join('\n');
  return typeof chunk === 'string' ? clipped : Buffer.from(clipped, 'utf8');
}

export function resolveDaemonLockPath(port: number, env: NodeJS.ProcessEnv = process.env): string | null {
  const explicit = env.GEMINI_OVO_LOCK_PATH?.trim();
  if (explicit) return explicit;
  if (!Number.isSafeInteger(port) || port <= 0) return null;
  const secretPath = env.GEMINI_OVO_SECRET_PATH?.trim() || DEFAULT_SECRET_PATH;
  return join(dirname(secretPath), `daemon-${port}.lock`);
}

export function isPidAlive(pid: unknown): boolean {
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    return (err as NodeJS.ErrnoException | null | undefined)?.code === 'EPERM';
  }
}

export async function inspectDaemonLock(lockPath: string): Promise<DaemonLockInfo | null> {
  try {
    const raw = await readFile(lockPath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<DaemonLockInfo> | null;
    if (parsed && typeof parsed === 'object' && typeof parsed.pid === 'number' && Number.isSafeInteger(parsed.pid)) {
      return {
        pid: parsed.pid,
        ...(typeof parsed.version === 'string' ? { version: parsed.version } : {}),
        ...(typeof parsed.protocolVersion === 'string' ? { protocolVersion: parsed.protocolVersion } : {}),
        ...(typeof parsed.port === 'number' ? { port: parsed.port } : {}),
        ...(typeof parsed.startedAt === 'string' ? { startedAt: parsed.startedAt } : {}),
      };
    }
    return null;
  } catch {
    return null;
  }
}

export async function acquireDaemonLock({
  lockPath,
  port,
  version = API_VERSION,
  pid = process.pid,
}: {
  lockPath: string;
  port: number;
  version?: string;
  pid?: number;
}): Promise<{ acquired: true; lockPath: string } | { acquired: false; lockPath: string; occupant: DaemonLockInfo | null }> {
  await mkdir(dirname(lockPath), { recursive: true, mode: 0o700 });
  const payload: DaemonLockInfo = {
    pid,
    version,
    protocolVersion: PROTOCOL_VERSION,
    port,
    startedAt: new Date().toISOString(),
  };
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await writeFile(lockPath, JSON.stringify(payload) + '\n', { flag: 'wx', mode: 0o600 });
      return { acquired: true, lockPath };
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException | null | undefined)?.code !== 'EEXIST') throw err;
      const occupant = await inspectDaemonLock(lockPath);
      if (occupant && isPidAlive(occupant.pid)) {
        return { acquired: false, lockPath, occupant };
      }
      await unlink(lockPath).catch(() => {});
    }
  }
  const occupant = await inspectDaemonLock(lockPath);
  return { acquired: false, lockPath, occupant };
}

export async function releaseDaemonLock(lockPath: string | null, ownerPid = process.pid): Promise<void> {
  if (!lockPath) return;
  try {
    const existing = await inspectDaemonLock(lockPath);
    if (existing && existing.pid !== ownerPid) return;
    await unlink(lockPath);
  } catch {
    /* ignore already-removed lockfile */
  }
}

export function resolveDaemonBindHost(env: NodeJS.ProcessEnv = process.env): LoopbackBindHost {
  const raw = env.GEMINI_OVO_DAEMON_HOST?.trim();
  const candidate = raw && raw.length > 0 ? raw : LIMITS.DEFAULT_DAEMON_HOST;
  const normalized = normalizeLoopbackHost(candidate);
  if (!normalized) {
    throw new TypeError(`GEMINI_OVO_DAEMON_HOST must be a loopback address (got "${candidate}").`);
  }
  return normalized;
}

export function resolveDaemonReconnectConfig(env: NodeJS.ProcessEnv = process.env): false | { maxAttempts: number; baseDelayMs: number; maxDelayMs: number } {
  if (env.GEMINI_OVO_RECONNECT === '0') return false;
  const parsePosInt = (raw: string | undefined, fallback: number): number => {
    if (!raw) return fallback;
    const n = Number(raw);
    return Number.isSafeInteger(n) && n > 0 ? n : fallback;
  };
  const baseDelayMs = parsePosInt(env.GEMINI_OVO_RECONNECT_BASE_MS, 1000);
  const maxDelayMs = Math.max(baseDelayMs, parsePosInt(env.GEMINI_OVO_RECONNECT_MAX_MS, 15_000));
  return {
    maxAttempts: parsePosInt(env.GEMINI_OVO_RECONNECT_MAX_ATTEMPTS, 5),
    baseDelayMs,
    maxDelayMs,
  };
}

if (process.env.GEMINI_OVO_DAEMON_LIB_ONLY !== '1') {
  const origStderrWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = function clippedStderrWrite(
    chunk: string | Uint8Array,
    encoding?: BufferEncoding | ((err?: Error | null) => void),
    cb?: (err?: Error | null) => void,
  ): boolean {
    if (typeof encoding === 'function') {
      return origStderrWrite(clipStderrChunk(chunk, undefined, MAX_STDERR_LINE_CHARS), encoding);
    }
    return origStderrWrite(clipStderrChunk(chunk, encoding, MAX_STDERR_LINE_CHARS), encoding, cb);
  } as typeof process.stderr.write;

  let core: DaemonCore | undefined;
  let server: PrivateHttpServer | undefined;
  let runner: ScriptRunner | undefined;
  let closing: Promise<void> | undefined;
  let acquiredLockPath: string | null = null;

  const shutdown = ({ forceExitMs }: { forceExitMs?: number } = {}) => {
    let forceTimer: ReturnType<typeof setTimeout> | undefined;
    if (typeof forceExitMs === 'number' && Number.isFinite(forceExitMs) && forceExitMs >= 0) {
      forceTimer = setTimeout(() => {
        process.exit(1);
      }, forceExitMs);
      forceTimer.unref?.();
    }
    closing ??= (async () => {
      try {
        await server?.close();
        await core?.close();
      } finally {
        await (core?.runner ?? runner)?.close?.();
        await releaseDaemonLock(acquiredLockPath);
        acquiredLockPath = null;
      }
    })();
    return forceTimer
      ? closing.finally(() => {
          clearTimeout(forceTimer);
        })
      : closing;
  };

  try {
    const host = resolveDaemonBindHost(process.env);
    const port = Number(process.env.GEMINI_OVO_DAEMON_PORT ?? LIMITS.DEFAULT_DAEMON_PORT);
    if (!Number.isSafeInteger(port) || port < 0 || port > 65535) {
      throw new RangeError('GEMINI_OVO_DAEMON_PORT must be an integer in 0..65535.');
    }
    const lockPath = resolveDaemonLockPath(port, process.env);
    if (lockPath) {
      const lockRes = await acquireDaemonLock({ lockPath, port });
      if (!lockRes.acquired) {
        const occPid = lockRes.occupant?.pid ?? 'unknown';
        const occVer = lockRes.occupant?.version ?? 'unknown';
        console.error(
          clipLogLine(
            `GeminiOVO Daemon already running on port ${port} (pid=${occPid}, version=${occVer}); exiting cleanly.`,
          ),
        );
        process.exitCode = 0;
      } else {
        acquiredLockPath = lockRes.lockPath;
      }
    }

    if (!lockPath || acquiredLockPath) {
      process.once('uncaughtException', (err: Error) => {
        core?.trace?.record({ cat: 'conn', event: 'uncaught_exception', level: 'error', ok: false, reason: err?.message ?? String(err), urgent: true });
        core?.trace?.flushSync?.();
        console.error(clipLogLine(scrubStderrText('GeminiOVO Daemon uncaughtException: ' + (err?.stack ?? err?.message ?? String(err)))));
        process.exitCode = 1;
        void shutdown({ forceExitMs: 5000 }).finally(() => {
          process.exit(1);
        });
      });
      process.on('unhandledRejection', (reason: unknown) => {
        const msg = reason instanceof Error ? reason.message : String(reason);
        const detail = reason instanceof Error ? (reason.stack ?? reason.message) : String(reason);
        console.error(clipLogLine(scrubStderrText('GeminiOVO Daemon unhandledRejection: ' + detail)));
        core?.trace?.record({ cat: 'conn', event: 'unhandled_rejection', level: 'error', ok: false, reason: msg, urgent: true });
      });
      process.once('SIGINT', () => void shutdown());
      process.once('SIGTERM', () => void shutdown());

      // Bind private HTTP listener first (returns 503 DAEMON_STARTING until core attaches)
      // so port conflicts fail fast before forking a prewarmed Worker.
      server = new PrivateHttpServer({
        core: null,
        secret: await ensureSharedSecret(),
        host,
        port,
      });
      await server.listen();

      const loaded = await loadProfiles();
      const profilesPath = loaded.path;
      let lastProfilesMtimeMs = (await stat(profilesPath).catch(() => null))?.mtimeMs ?? 0;
      const defaultName = process.env.GEMINI_OVO_PROFILE ?? loaded.defaultProfile;
      if (!loaded.profiles.has(defaultName)) throw new Error('Unknown configured profile: ' + defaultName);

      const serviceCache = new Map<string, { owners: OwnerRegistry; commandPolicy: CommandPolicy; body: MineflayerAdapter }>();
      const buildProfileServices = (profile: ValidatedProfile) => {
        const owners = new OwnerRegistry({ owners:profile.owners, friends:profile.friends ?? [], authMode:profile.auth });
        const commandPolicy = new CommandPolicy({ cheatShortcuts:profile.cheatShortcuts });
        const blockPolicy = new BlockWritePolicy({ requireAuthorizedZones:profile.writePolicy.requireAuthorizedZones });
        for (const box of profile.writePolicy.protectedRegions) blockPolicy.addProtectedRegion({ ...box, worldProfile:profile.name });
        for (const box of profile.writePolicy.authorizedZones) blockPolicy.addAuthorizedZone({ ...box, worldProfile:profile.name });
        const body = new MineflayerAdapter({ blockPolicy,
          createDriver:() => createMineflayerDriver(profile, { blockPolicy, resolveEndpoint:resolveProfileEndpoint }) });
        return { owners, commandPolicy, body };
      };
      const resolveProfileServices = (profileName: string) => {
        if (serviceCache.has(profileName)) return serviceCache.get(profileName);
        const profile = loaded.profiles.get(profileName);
        if (!profile) throw new ContractError(E.BAD_ARGUMENT, 'Unknown configured profile: ' + profileName);
        const services = buildProfileServices(profile);
        serviceCache.set(profileName, services);
        return services;
      };
      const connectionFieldChanged = (prev: ValidatedProfile | undefined, next: ValidatedProfile | undefined): boolean => {
        if (!prev || !next) return true;
        return (
          prev.host !== next.host ||
          prev.port !== next.port ||
          prev.fallbackPort !== next.fallbackPort ||
          prev.username !== next.username ||
          prev.auth !== next.auth ||
          prev.version !== next.version ||
          JSON.stringify(prev.writePolicy) !== JSON.stringify(next.writePolicy)
        );
      };
      let reloadChain: Promise<Record<string, unknown>> = Promise.resolve({ ok: true });
      const runReloadProfiles = async (): Promise<Record<string, unknown>> => {
        const prevSnapshot = new Map(loaded.profiles);
        const fresh = await loadProfiles({ path: profilesPath, createIfMissing: false });
        lastProfilesMtimeMs = (await stat(profilesPath).catch(() => null))?.mtimeMs ?? Date.now();
        const activeName = core?.profile ?? null;
        const isOnline = Boolean(core && core.state !== 'offline' && core.state !== 'connecting');
        let reconnectRequired = false;
        let activeServices: { owners: OwnerRegistry; commandPolicy: CommandPolicy } | null = null;
        for (const cachedKey of [...serviceCache.keys()]) {
          if (!isOnline || cachedKey !== activeName) {
            serviceCache.delete(cachedKey);
          }
        }
        loaded.profiles.clear();
        for (const [k, v] of fresh.profiles.entries()) loaded.profiles.set(k, v);
        const targetProfileName = activeName ?? (fresh.profiles.has(defaultName) ? defaultName : fresh.defaultProfile);
        if (targetProfileName && fresh.profiles.has(targetProfileName)) {
          const nextProfile = fresh.profiles.get(targetProfileName)!;
          const prevProfile = prevSnapshot.get(targetProfileName);
          reconnectRequired = isOnline && connectionFieldChanged(prevProfile, nextProfile);
          const owners = new OwnerRegistry({ owners: nextProfile.owners, friends: nextProfile.friends ?? [], authMode: nextProfile.auth });
          const commandPolicy = new CommandPolicy({ cheatShortcuts: nextProfile.cheatShortcuts });
          activeServices = { owners, commandPolicy };
          const cached = serviceCache.get(targetProfileName);
          if (cached) {
            cached.owners = owners;
            cached.commandPolicy = commandPolicy;
          }
        } else if (isOnline && activeName) {
          reconnectRequired = true;
        }
        return core
          ? core.refreshProfiles({ profiles: fresh.profiles, activeServices, reconnectRequired })
          : { ok: true, profiles: [...fresh.profiles.keys()], reconnect_required: false };
      };
      const reloadProfiles = (): Promise<Record<string, unknown>> => {
        const next = reloadChain.then(runReloadProfiles, runReloadProfiles);
        reloadChain = next.catch(() => ({ ok: false }));
        return next;
      };
      const beforeConnect = async () => {
        const st = await stat(profilesPath).catch(() => null);
        if (st && st.mtimeMs !== lastProfilesMtimeMs) {
          await reloadProfiles();
        }
      };

      const initial = resolveProfileServices(defaultName)!;
      const metricsPath = process.env.GEMINI_OVO_METRICS_PATH ?? DEFAULT_METRICS_PATH;
      const tracePath = process.env.GEMINI_OVO_TRACE_PATH ?? DEFAULT_TRACE_PATH;
      const memoryDir = process.env.GEMINI_OVO_MEMORY_DIR ?? DEFAULT_MEMORY_DIR;
      runner = process.env.GEMINI_OVO_PREWARM !== '0'
        ? new ScriptRunner({ engine: new ChildProcessEngine({ prewarm: true }) })
        : new ScriptRunner();
      core = new DaemonCore({
        ...initial,
        runner,
        reconnect: resolveDaemonReconnectConfig(process.env),
        profiles:[...loaded.profiles.keys()],
        profileMeta:loaded.profiles,
        resolveProfileServices,
        beforeConnect,
        metricsPath,
        tracePath,
        memoryDir,
      });
      server.setReloadProfilesHandler(reloadProfiles);
      server.attachCore(core);
      console.error(`GeminiOVO Daemon listening on ${formatLoopbackHostPort(server.host, server.port)} (pid=${process.pid})`);
    }
  } catch (err: unknown) {
    await server?.close().catch(() => {});
    await core?.close().catch(() => {});
    await Promise.resolve((core?.runner ?? runner)?.close?.()).catch(() => {});
    await releaseDaemonLock(acquiredLockPath);
    acquiredLockPath = null;
    const msg = err instanceof Error ? err.message : String(err);
    console.error(clipLogLine(scrubStderrText('GeminiOVO Daemon startup failed: ' + msg)));
    process.exitCode = 1;
  }
}
