import { ContractError, DEFAULT_MEMORY_DIR, DEFAULT_METRICS_PATH, DEFAULT_TRACE_PATH, ensureSharedSecret, ERROR_CODES as E, LIMITS } from '../contracts/index.js';
import { BlockWritePolicy, CommandPolicy, OwnerRegistry } from '../policy/index.js';
import { createMineflayerDriver, MineflayerAdapter } from '../body/index.js';
import { ChildProcessEngine, ScriptRunner } from '../runner/index.js';
import { DaemonCore } from './daemon-core.js';
import { PrivateHttpServer } from './http-server.js';
import { loadProfiles, resolveProfileEndpoint } from './profile-store.js';

const MAX_STDERR_LINE_CHARS = 4096;

function clipLogLine(line: string, maxChars = MAX_STDERR_LINE_CHARS): string {
  if (line.length <= maxChars) return line;
  const suffix = `... [clipped ${line.length - maxChars}c]`;
  const keep = Math.max(0, maxChars - suffix.length);
  return `${line.slice(0, keep)}${suffix}`;
}

function clipStderrChunk(chunk: string | Uint8Array, encoding?: BufferEncoding | string, maxChars = MAX_STDERR_LINE_CHARS) {
  const str = typeof chunk === 'string'
    ? chunk
    : Buffer.isBuffer(chunk)
      ? chunk.toString((typeof encoding === 'string' ? encoding : 'utf8') as BufferEncoding)
      : String(chunk);
  if (str.length <= maxChars) return chunk;
  const clipped = str.split('\n').map((line) => clipLogLine(line, maxChars)).join('\n');
  return typeof chunk === 'string' ? clipped : Buffer.from(clipped, 'utf8');
}

const origStderrWrite = process.stderr.write.bind(process.stderr);
process.stderr.write = function clippedStderrWrite(
  chunk: string | Uint8Array,
  encoding?: BufferEncoding | ((err?: Error | null) => void),
  cb?: (err?: Error | null) => void,
): boolean {
  const enc = typeof encoding === 'string' ? encoding : undefined;
  return origStderrWrite(clipStderrChunk(chunk, enc, MAX_STDERR_LINE_CHARS), encoding as any, cb);
} as typeof process.stderr.write;

let core: DaemonCore | undefined;
try {
  const loaded = await loadProfiles();
  const defaultName = process.env.GEMINI_OVO_PROFILE ?? loaded.defaultProfile;
  if (!loaded.profiles.has(defaultName)) throw new Error('Unknown configured profile: ' + defaultName);

  const serviceCache = new Map<string, any>();
  const resolveProfileServices = (profileName: string) => {
    if (serviceCache.has(profileName)) return serviceCache.get(profileName);
    const profile = loaded.profiles.get(profileName);
    if (!profile) throw new ContractError(E.BAD_ARGUMENT, 'Unknown configured profile: ' + profileName);
    const owners = new OwnerRegistry({ owners:profile.owners, friends:profile.friends ?? [], authMode:profile.auth });
    const commandPolicy = new CommandPolicy({ cheatShortcuts:profile.cheatShortcuts });
    const blockPolicy = new BlockWritePolicy({ requireAuthorizedZones:profile.writePolicy.requireAuthorizedZones });
    for (const box of profile.writePolicy.protectedRegions) blockPolicy.addProtectedRegion({ ...box, worldProfile:profile.name });
    for (const box of profile.writePolicy.authorizedZones) blockPolicy.addAuthorizedZone({ ...box, worldProfile:profile.name });
    const body = new MineflayerAdapter({ blockPolicy,
      createDriver:() => createMineflayerDriver(profile, { resolveEndpoint:resolveProfileEndpoint }) });
    const services = { owners, commandPolicy, body };
    serviceCache.set(profileName, services);
    return services;
  };

  const initial = resolveProfileServices(defaultName);
  const metricsPath = process.env.GEMINI_OVO_METRICS_PATH ?? DEFAULT_METRICS_PATH;
  const tracePath = process.env.GEMINI_OVO_TRACE_PATH ?? DEFAULT_TRACE_PATH;
  const memoryDir = process.env.GEMINI_OVO_MEMORY_DIR ?? DEFAULT_MEMORY_DIR;
  const runner = new ScriptRunner();
  core = new DaemonCore({
    ...initial,
    runner,
    profiles:[...loaded.profiles.keys()],
    profileMeta:loaded.profiles,
    resolveProfileServices,
    metricsPath,
    tracePath,
    memoryDir,
  });
  process.once('uncaughtException', (err: Error) => {
    core?.trace?.record({ cat: 'conn', event: 'uncaught_exception', level: 'error', ok: false, reason: err?.message ?? String(err), urgent: true });
    console.error(clipLogLine('GeminiOVO Daemon uncaughtException: ' + (err?.stack ?? err?.message ?? String(err))));
    process.exitCode = 1;
  });
  process.once('unhandledRejection', (reason: unknown) => {
    const msg = reason instanceof Error ? reason.message : String(reason);
    core?.trace?.record({ cat: 'conn', event: 'unhandled_rejection', level: 'error', ok: false, reason: msg, urgent: true });
  });
  const server = new PrivateHttpServer({ core, secret:await ensureSharedSecret(),
    host:process.env.GEMINI_OVO_DAEMON_HOST, port:Number(process.env.GEMINI_OVO_DAEMON_PORT ?? LIMITS.DEFAULT_DAEMON_PORT) });
  await server.listen();
  if (process.env.GEMINI_OVO_PREWARM !== '0') {
    core.runner = new ScriptRunner({ engine: new ChildProcessEngine({ prewarm: true }) });
    await runner.close();
  }
  console.error(`GeminiOVO Daemon listening on 127.0.0.1:${server.port} (pid=${process.pid})`);
  let closing: Promise<void> | undefined;
  const shutdown = () => (closing ??= (async () => {
    try {
      await server.close();
      await core!.close();
    } finally {
      await core!.runner?.close?.();
    }
  })());
  process.once('SIGINT', shutdown); process.once('SIGTERM', shutdown);
} catch (err: any) {
  await core?.runner?.close?.().catch(() => {});
  console.error(clipLogLine('GeminiOVO Daemon startup failed: ' + (err?.message ?? String(err))));
  process.exitCode = 1;
}
