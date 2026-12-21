// Isolated Forge 1.20.1 / ATM9 Skyblock server runner, JDK 17 verifier, non-mutation snapshotter, and log auditor.
// Zero external dependencies.
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { loadEndpointFile } from './mcp-client.mjs';

export function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

export function detectJava17() {
  const candidates = [];
  if (process.env.GEMINI_OVO_JAVA17) candidates.push(process.env.GEMINI_OVO_JAVA17);
  if (process.env.JAVA_HOME) {
    const exe = process.platform === 'win32' ? 'java.exe' : 'java';
    candidates.push(join(process.env.JAVA_HOME, 'bin', exe));
  }
  candidates.push('java');

  const tried = [];
  for (const bin of candidates) {
    const res = spawnSync(bin, ['-version'], { encoding: 'utf8' });
    if (res.error || res.status !== 0) {
      tried.push(`${bin}: unavailable`);
      continue;
    }
    const out = `${res.stderr ?? ''}\n${res.stdout ?? ''}`;
    const match = /version "(\d+)(?:\.(\d+))?[^"]*"/.exec(out);
    const major = match ? Number.parseInt(match[1], 10) : null;
    if (major === 17) {
      return { binary: bin, versionLine: out.split(/\r?\n/)[0]?.trim() ?? '17', major: 17 };
    }
    tried.push(`${bin}: Java ${major ?? 'unknown'} (${out.split(/\r?\n/)[0]?.trim() ?? ''})`);
  }
  throw new Error(
    `JDK 17 is required for Forge 1.20.1 acceptance runs, but no Java 17 runtime was found. ` +
    `Set GEMINI_OVO_JAVA17 or JAVA_HOME to JDK 17. Tried: ${tried.join('; ')}`
  );
}

export function getFreePort() {
  return new Promise((resolvePort, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolvePort(port));
    });
  });
}

// Snapshot directory entries (relative path, size, mtimeMs) recursively up to bounded depth for non-mutation verification.
export function snapshotDirectory(rootDir) {
  const map = new Map();
  function walk(absDir, relPrefix) {
    if (!existsSync(absDir)) return;
    const entries = readdirSync(absDir, { withFileTypes: true });
    for (const entry of entries) {
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const full = join(absDir, entry.name);
      if (entry.isSymbolicLink()) {
        map.set(rel, { type: 'symlink' });
      } else if (entry.isDirectory()) {
        map.set(rel, { type: 'dir' });
        walk(full, rel);
      } else {
        const st = statSync(full);
        map.set(rel, { type: 'file', size: st.size, mtimeMs: Math.trunc(st.mtimeMs) });
      }
    }
  }
  walk(resolve(rootDir), '');
  return map;
}

export function assertDirectoryUnchanged(rootDir, beforeSnapshot, label = rootDir) {
  const after = snapshotDirectory(rootDir);
  const diffs = [];
  for (const [key, beforeVal] of beforeSnapshot.entries()) {
    const afterVal = after.get(key);
    if (!afterVal) {
      diffs.push(`deleted: ${key}`);
    } else if (
      afterVal.type !== beforeVal.type ||
      afterVal.size !== beforeVal.size ||
      afterVal.mtimeMs !== beforeVal.mtimeMs
    ) {
      diffs.push(`modified: ${key} (before=${JSON.stringify(beforeVal)}, after=${JSON.stringify(afterVal)})`);
    }
  }
  for (const key of after.keys()) {
    if (!beforeSnapshot.has(key)) {
      diffs.push(`added: ${key}`);
    }
  }
  if (diffs.length > 0) {
    throw new Error(
      `Original directory '${label}' was mutated during acceptance run (${diffs.length} differences):\n` +
      diffs.slice(0, 20).join('\n')
    );
  }
}

export function findForgeArgsFile(serverDir) {
  const forgeLibBase = join(serverDir, 'libraries', 'net', 'minecraftforge', 'forge');
  if (!existsSync(forgeLibBase)) {
    throw new Error(`Forge libraries directory not found under ${serverDir}: expected ${forgeLibBase}`);
  }
  const argFileName = process.platform === 'win32' ? 'win_args.txt' : 'unix_args.txt';
  const versions = readdirSync(forgeLibBase, { withFileTypes: true })
    .filter((d) => d.isDirectory() && d.name.startsWith('1.20.1-'))
    .map((d) => d.name)
    .sort();
  if (versions.length === 0) {
    throw new Error(`No Forge 1.20.1-* version folder found under ${forgeLibBase}`);
  }
  const preferred = versions.find((v) => v === '1.20.1-47.4.10') ?? versions[versions.length - 1];
  const relArgsPath = join('libraries', 'net', 'minecraftforge', 'forge', preferred, argFileName);
  const absArgsPath = join(serverDir, relArgsPath);
  if (!existsSync(absArgsPath)) {
    throw new Error(`Forge launcher args file missing: ${absArgsPath}`);
  }
  return { forgeVersionDir: preferred, relArgsPath, absArgsPath };
}

export function listModJars(serverDir) {
  const modsDir = join(serverDir, 'mods');
  if (!existsSync(modsDir)) return [];
  return readdirSync(modsDir, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.jar'))
    .map((e) => e.name)
    .sort();
}

const STRICT_FATAL_LOG_PATTERNS = [
  { name: 'NoClassDefFoundError', re: /\bNoClassDefFoundError\b/ },
  { name: 'LinkageError', re: /\bLinkageError\b/ },
  { name: 'NoSuchMethodError', re: /\bNoSuchMethodError\b/ },
  { name: 'IncompatibleClassChangeError', re: /\bIncompatibleClassChangeError\b/ },
  { name: 'VerifyError', re: /\bVerifyError\b/ },
  { name: 'UnsatisfiedLinkError', re: /\bUnsatisfiedLinkError\b/ },
  { name: 'KotlinVersionConflict', re: /Compiled with an incompatible version of Kotlin/i },
  { name: 'ModLoadingException', re: /\bModLoadingException\b/ },
];

// SpongePowered Mixin emits a benign single-line WARN when an unrelated modpack mod probes an
// optional uninstalled third-party mod class. NEVER exempt ERROR/FATAL lines or anything naming
// geminiovo or kotlin.
const BENIGN_OPTIONAL_MIXIN_CNF_RE =
  /\[[^\]\r\n]*\/WARN\]\s+\[mixin\/?\]:\s+Error loading class:\s+\S+\s+\(java\.lang\.ClassNotFoundException:\s+[^)\r\n]+\)\s*$/;

function isBenignOptionalMixinCnf(cleanLine) {
  if (!BENIGN_OPTIONAL_MIXIN_CNF_RE.test(cleanLine)) return false;
  if (/geminiovo|kotlin/i.test(cleanLine)) return false;
  return true;
}

export function scanLogsForFatalErrors(logText) {
  const buckets = new Map();
  const addFinding = (type, line) => {
    let list = buckets.get(type);
    if (!list) {
      list = [];
      buckets.set(type, list);
    }
    list.push(line);
  };

  for (const rawLine of String(logText ?? '').split(/\r?\n/)) {
    const cleanLine = rawLine.replace(/\x1b\[[0-9;]*m/g, '').trim();
    if (!cleanLine) continue;

    if (/\bClassNotFoundException\b/.test(cleanLine) && !isBenignOptionalMixinCnf(cleanLine)) {
      addFinding('ClassNotFoundException', cleanLine);
    }
    for (const { name, re } of STRICT_FATAL_LOG_PATTERNS) {
      if (re.test(cleanLine)) {
        addFinding(name, cleanLine);
      }
    }
  }

  const findings = [];
  for (const [type, lines] of buckets.entries()) {
    findings.push({ type, count: lines.length, sample: lines.slice(0, 5) });
  }
  return findings;
}

function linkOrCopyReadOnlyDir(src, dst) {
  if (!existsSync(src)) return;
  try {
    symlinkSync(resolve(src), dst, process.platform === 'win32' ? 'junction' : 'dir');
  } catch {
    cpSync(src, dst, { recursive: true });
  }
}

export async function startIsolatedForgeServer({
  sourceDir,
  jarPath,
  worldName = 'acceptance-world-1',
  homeDir = null,
  reuseWorkDir = null,
  harnessEnabled = true,
  isModpack = false,
  xmx = null,
  label = 'clean-forge',
  timeoutMs = null,
}) {
  const java = detectJava17();
  const absSourceDir = resolve(sourceDir);
  const absJarPath = resolve(jarPath);
  if (!existsSync(absSourceDir)) {
    throw new Error(`Forge server directory does not exist: ${absSourceDir}`);
  }
  if (!existsSync(absJarPath)) {
    throw new Error(`Candidate JAR does not exist: ${absJarPath}`);
  }
  const jarSha256 = sha256File(absJarPath);
  const { forgeVersionDir, relArgsPath } = findForgeArgsFile(absSourceDir);

  const workDir = reuseWorkDir
    ? resolve(reuseWorkDir)
    : mkdtempSync(join(tmpdir(), `geminiovo-${label}-`));
  const resolvedHomeDir = homeDir ? resolve(homeDir) : join(workDir, 'geminiovo-home');
  mkdirSync(resolvedHomeDir, { recursive: true });

  if (!reuseWorkDir) {
    // Link read-only libraries directory; copy mutable configs & mods so sourceDir is NEVER touched.
    linkOrCopyReadOnlyDir(join(absSourceDir, 'libraries'), join(workDir, 'libraries'));
    for (const copyDir of ['config', 'defaultconfigs', 'kubejs', 'scripts', 'patchouli_books']) {
      const src = join(absSourceDir, copyDir);
      if (existsSync(src)) {
        cpSync(src, join(workDir, copyDir), { recursive: true });
      }
    }
    const workModsDir = join(workDir, 'mods');
    mkdirSync(workModsDir, { recursive: true });
    const srcModsDir = join(absSourceDir, 'mods');
    if (existsSync(srcModsDir)) {
      for (const entry of readdirSync(srcModsDir, { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        // Never carry over any pre-existing geminiovo jar from the base server directory.
        if (/^geminiovo.*\.jar$/i.test(entry.name)) continue;
        copyFileSync(join(srcModsDir, entry.name), join(workModsDir, entry.name));
      }
    }
    const targetJarPath = join(workModsDir, basename(absJarPath));
    copyFileSync(absJarPath, targetJarPath);
    const copiedSha = sha256File(targetJarPath);
    if (copiedSha !== jarSha256) {
      throw new Error(`Candidate JAR SHA-256 mismatch after copy: expected ${jarSha256}, got ${copiedSha}`);
    }
  }

  // Only use an installation the operator has already provisioned.
  const eula = join(absSourceDir, 'eula.txt');
  if (!existsSync(eula) || !/^eula=true\s*$/mi.test(readFileSync(eula, 'utf8'))) {
    throw new Error('Point the test at an already provisioned Forge instance with its own eula.txt.');
  }
  copyFileSync(eula, join(workDir, 'eula.txt'));
  const mcPort = await getFreePort();
  const levelType = isModpack ? 'default' : 'minecraft\\:flat';
  const serverProps = [
    'server-ip=127.0.0.1',
    `server-port=${mcPort}`,
    'online-mode=false',
    `level-name=${worldName}`,
    `level-type=${levelType}`,
    'gamemode=survival',
    'difficulty=normal',
    'spawn-protection=0',
    'enable-command-block=false',
    'allow-flight=true',
    'max-tick-time=120000',
    'sync-chunk-writes=true',
    'view-distance=8',
    'simulation-distance=8',
    'motd=GeminiOVO Isolated Acceptance',
  ].join('\n') + '\n';
  writeFileSync(join(workDir, 'server.properties'), serverProps, 'utf8');

  // Remove stale endpoint file from previous run in same homeDir so we only observe fresh boot!
  const endpointPath = join(resolvedHomeDir, 'runtime-endpoint.json');
  if (existsSync(endpointPath)) {
    rmSync(endpointPath, { force: true });
  }

  const heap = xmx ?? process.env.GEMINI_OVO_SERVER_XMX ?? (isModpack ? '4G' : '2G');
  const jvmArgs = [
    `-Xmx${heap}`,
    `-Xms512M`,
    `-Dgeminiovo.home=${resolvedHomeDir}`,
    `-Dgeminiovo.acceptance.harness=${harnessEnabled ? 'true' : 'false'}`,
    `@${relArgsPath}`,
    'nogui',
  ];

  const child = spawn(java.binary, jvmArgs, {
    cwd: workDir,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      GEMINI_OVO_FORGE_HOME: resolvedHomeDir,
    },
  });

  let stdoutBuf = '';
  let stderrBuf = '';
  let exited = false;
  let exitCode = null;
  let exitSignal = null;
  let serverDoneSeen = false;

  child.stdout.on('data', (chunk) => {
    const s = chunk.toString('utf8');
    stdoutBuf += s;
    if (/Done \([0-9.]+s\)! For help, type "help"/i.test(stdoutBuf)) {
      serverDoneSeen = true;
    }
  });
  child.stderr.on('data', (chunk) => {
    stderrBuf += chunk.toString('utf8');
  });
  child.on('exit', (code, signal) => {
    exited = true;
    exitCode = code;
    exitSignal = signal;
  });

  const bootTimeout = timeoutMs ?? (isModpack ? 360000 : 180000);
  const deadline = Date.now() + bootTimeout;
  let endpoint = null;

  while (Date.now() < deadline) {
    if (exited) {
      const latestLog = readLatestLog(workDir);
      throw new Error(
        `Isolated Forge server (${label}) exited prematurely with code=${exitCode} signal=${exitSignal}.\n` +
        `--- STDERR tail ---\n${stderrBuf.slice(-2000)}\n` +
        `--- STDOUT tail ---\n${stdoutBuf.slice(-2000)}\n` +
        `--- latest.log tail ---\n${latestLog.slice(-2000)}`
      );
    }
    if (serverDoneSeen && existsSync(endpointPath)) {
      try {
        const candidate = loadEndpointFile(endpointPath);
        if (candidate && candidate.url && candidate.token && candidate.instance_id) {
          endpoint = candidate;
          break;
        }
      } catch {
        // Endpoint file may still be mid-write; retry next tick.
      }
    }
    await new Promise((r) => setTimeout(r, 400));
  }

  if (!endpoint) {
    await forceKill(child);
    const latestLog = readLatestLog(workDir);
    throw new Error(
      `Timed out after ${bootTimeout}ms waiting for ${label} server Done + ${endpointPath}.\n` +
      `serverDoneSeen=${serverDoneSeen}, endpointExists=${existsSync(endpointPath)}\n` +
      `--- STDOUT tail ---\n${stdoutBuf.slice(-2500)}\n` +
      `--- latest.log tail ---\n${latestLog.slice(-2500)}`
    );
  }

  return {
    label,
    workDir,
    homeDir: resolvedHomeDir,
    endpointPath,
    endpoint,
    jarSha256,
    forgeVersionDir,
    javaVersion: java.versionLine,
    child,
    sendConsoleCommand: (command) => child.stdin.write(command + '\n'),
    getLogs: () => `${stdoutBuf}\n${stderrBuf}\n${readLatestLog(workDir)}`,
    isExited: () => exited,
    getExitInfo: () => ({ exited, exitCode, exitSignal }),
  };
}

function readLatestLog(workDir) {
  const p = join(workDir, 'logs', 'latest.log');
  try {
    return existsSync(p) ? readFileSync(p, 'utf8') : '';
  } catch {
    return '';
  }
}

async function forceKill(child) {
  try {
    child.kill('SIGTERM');
  } catch {}
  await new Promise((r) => setTimeout(r, 1500));
  try {
    if (child.exitCode === null) child.kill('SIGKILL');
  } catch {}
}

export async function stopIsolatedForgeServer(handle, { cleanup = false, timeoutMs = 45000 } = {}) {
  if (!handle) return { exitCode: null, logs: '' };
  if (!handle.isExited()) {
    try {
      handle.child.stdin.write('stop\n');
    } catch {
      // Fall back to SIGTERM if stdin closed
      try { handle.child.kill('SIGTERM'); } catch {}
    }
    const deadline = Date.now() + timeoutMs;
    while (!handle.isExited() && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 250));
    }
    if (!handle.isExited()) {
      await forceKill(handle.child);
      const logs = handle.getLogs();
      if (cleanup) safeRemoveDir(handle.workDir);
      throw new Error(`Isolated Forge server (${handle.label}) failed to shut down cleanly within ${timeoutMs}ms.`);
    }
  }
  const info = handle.getExitInfo();
  const logs = handle.getLogs();
  if (cleanup) {
    safeRemoveDir(handle.workDir);
  }
  return { exitCode: info.exitCode, exitSignal: info.exitSignal, logs };
}

export function safeRemoveDir(dirPath) {
  try {
    if (dirPath && existsSync(dirPath)) {
      rmSync(dirPath, { recursive: true, force: true });
    }
  } catch {
    // Ignore transient Windows lock on temp cleanup
  }
}
