import { spawn } from 'node:child_process';
import { mkdir, open } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_LOG_PATH,
  DEFAULT_SECRET_PATH,
  LIMITS,
  ensureSharedSecret,
  rotateLogIfNeeded,
} from '../contracts/index.js';
import { DaemonClient } from './daemon-client.js';
import { StdioMcpBridge, lineTransport } from './stdio-mcp-bridge.js';

const DEFAULT_DAEMON_ENTRY = resolve(dirname(fileURLToPath(import.meta.url)), '../daemon/cli.js');

export function createAutoStarter({
  daemonEntry = DEFAULT_DAEMON_ENTRY,
  secretPath = process.env.GEMINI_OVO_SECRET_PATH ?? DEFAULT_SECRET_PATH,
  host = process.env.GEMINI_OVO_DAEMON_HOST ?? LIMITS.DEFAULT_DAEMON_HOST,
  port = Number(process.env.GEMINI_OVO_DAEMON_PORT ?? LIMITS.DEFAULT_DAEMON_PORT),
  logPath = process.env.GEMINI_OVO_LOG_PATH ?? DEFAULT_LOG_PATH,
  env = process.env,
  spawnImpl = spawn,
} = {}) {
  let pending: Promise<any> | null = null;
  return () => {
    if (env.GEMINI_OVO_NO_AUTOSTART === '1') return Promise.resolve(false);
    if (pending) return pending;
    pending = (async () => {
      await mkdir(dirname(logPath), { recursive: true, mode: 0o700 });
      try {
        await rotateLogIfNeeded(logPath, { maxBytes: 2 * 1024 * 1024, keepBackups: 2 });
      } catch {
        /* ignore concurrent Windows lock during autostart */
      }
      const logHandle = await open(logPath, 'a', 0o600);
      try {
        const child = spawnImpl(process.execPath, [daemonEntry], {
          detached: true,
          windowsHide: true,
          stdio: ['ignore', logHandle.fd, logHandle.fd],
          env: {
            ...env,
            GEMINI_OVO_SECRET_PATH: secretPath,
            GEMINI_OVO_DAEMON_HOST: host,
            GEMINI_OVO_DAEMON_PORT: String(port),
          },
        });
        await new Promise<void>((resolve, reject) => {
          const onSpawn = () => {
            child.off?.('error', onError);
            child.on?.('error', () => {});
            resolve();
          };
          const onError = (err: any) => {
            child.off?.('spawn', onSpawn);
            reject(err);
          };
          child.once('spawn', onSpawn);
          child.once('error', onError);
        });
        child.unref?.();
        return { pid: child.pid ?? null };
      } finally {
        await logHandle.close();
      }
    })().finally(() => {
      pending = null;
    });
    return pending;
  };
}

export function isDesktopCompactEnv(env = process.env) {
  return env?.GEMINI_OVO_DESKTOP_COMPACT !== '0';
}

export async function runBridgeCli({ env = process.env, input = process.stdin, output = process.stdout } = {}) {
  const secretPath = env.GEMINI_OVO_SECRET_PATH ?? DEFAULT_SECRET_PATH;
  const host = env.GEMINI_OVO_DAEMON_HOST ?? LIMITS.DEFAULT_DAEMON_HOST;
  const port = Number(env.GEMINI_OVO_DAEMON_PORT ?? LIMITS.DEFAULT_DAEMON_PORT);
  const logPath = env.GEMINI_OVO_LOG_PATH ?? DEFAULT_LOG_PATH;
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
    throw new RangeError('GEMINI_OVO_DAEMON_PORT must be an integer in 1..65535.');
  }

  const secret = await ensureSharedSecret(secretPath);
  const ensureDaemon =
    env.GEMINI_OVO_NO_AUTOSTART === '1'
      ? undefined
      : createAutoStarter({ secretPath, host, port, logPath, env });
  const desktopCompact = isDesktopCompactEnv(env);
  const client = new DaemonClient({ secret, host, port, ensureDaemon, desktopCompact });
  const transport = lineTransport(input, output);
  const bridge = new StdioMcpBridge({ client, desktopCompact }).start(transport);
  transport.onClose(() => bridge.close().catch((err) => console.error(err.message)));
  return { bridge, client };
}

const isMain = resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url);
if (isMain) {
  runBridgeCli().catch((err) => {
    console.error('GeminiOVO Bridge failed to initialize:', err.message);
    process.exitCode = 1;
  });
}
