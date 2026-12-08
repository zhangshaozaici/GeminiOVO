import { existsSync } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { detectClientTargets, isSupportedNodeVersion, MIN_NODE_VERSION } from './setup-agent.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export async function runDoctor({
  repoRoot = ROOT,
  profilesPath,
  secretPath,
  host = process.env.GEMINI_OVO_DAEMON_HOST || '127.0.0.1',
  port = Number(process.env.GEMINI_OVO_DAEMON_PORT || 38471),
  probeLan = true,
  platform = process.platform,
  env = process.env,
  homeDir = homedir(),
} = {}) {
  const checks = [];

  // 1. Node version
  const nodeOk = isSupportedNodeVersion(process.versions.node);
  checks.push({
    name: 'node_version',
    status: nodeOk ? 'ok' : 'fail',
    detail: `v${process.versions.node} (required >= ${MIN_NODE_VERSION})`,
    ...(nodeOk ? {} : { fix: `Install Node.js ${MIN_NODE_VERSION} or newer.` }),
  });

  // 2. Build artifacts
  const requiredDist = [
    'dist/contracts/index.js',
    'dist/bridge/cli.js',
    'dist/daemon/index.js',
    'dist/daemon/cli.js',
    'dist/runner/playbooks/sustain.js',
  ];
  const missingDist = requiredDist.filter((rel) => !existsSync(resolve(repoRoot, rel)));
  const buildOk = missingDist.length === 0;
  checks.push({
    name: 'build_artifacts',
    status: buildOk ? 'ok' : 'fail',
    detail: buildOk ? 'dist/ bridge, daemon, contracts, and playbooks present' : `Missing: ${missingDist.join(', ')}`,
    ...(buildOk ? {} : { fix: 'Run "npm run build".' }),
  });

  let loadedProfile = null;
  let daemonMod = null;
  let contractsMod = null;
  if (buildOk) {
    [daemonMod, contractsMod] = await Promise.all([
      import(pathToFileURL(resolve(repoRoot, 'dist/daemon/index.js')).href),
      import(pathToFileURL(resolve(repoRoot, 'dist/contracts/index.js')).href),
    ]);

    // 3. Profiles config
    const resolvedProfilesPath = profilesPath || env.GEMINI_OVO_PROFILES_PATH || contractsMod.DEFAULT_PROFILES_PATH;
    if (!existsSync(resolvedProfilesPath)) {
      checks.push({
        name: 'profiles_config',
        status: 'warn',
        detail: `Not created yet (${resolvedProfilesPath})`,
        fix: 'Run "npm run setup -- --owner <YourMCName>" to create profiles.json.',
      });
    } else {
      try {
        const loaded = await daemonMod.loadProfiles({ path: resolvedProfilesPath, createIfMissing: false });
        loadedProfile = loaded.profiles.get(loaded.defaultProfile) ?? null;
        const ownerCount = loadedProfile?.owners?.length ?? 0;
        checks.push({
          name: 'profiles_config',
          status: ownerCount > 0 ? 'ok' : 'warn',
          detail: `${resolvedProfilesPath} (${loaded.profiles.size} profile(s), default="${loaded.defaultProfile}", owners=${ownerCount})`,
          ...(ownerCount > 0
            ? {}
            : { fix: 'Run "npm run setup -- --owner <YourMCName>" so in-game chat commands are recognized.' }),
        });
      } catch (err) {
        checks.push({
          name: 'profiles_config',
          status: 'fail',
          detail: `Invalid profiles.json: ${err.message}`,
          fix: `Fix JSON syntax/schema in ${resolvedProfilesPath} (see profiles.example.json).`,
        });
      }
    }

    // 4. Shared secret POSIX permissions (use lstat directly so dangling symlinks are detected)
    const resolvedSecretPath = secretPath || env.GEMINI_OVO_SECRET_PATH || contractsMod.DEFAULT_SECRET_PATH;
    let secretStat = null;
    try {
      secretStat = await lstat(resolvedSecretPath);
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }
    if (!secretStat) {
      checks.push({
        name: 'daemon_secret',
        status: 'ok',
        detail: `Will be generated automatically at ${resolvedSecretPath} on first launch`,
      });
    } else if (platform !== 'win32') {
      const insecure = secretStat.isSymbolicLink() || !secretStat.isFile() || (secretStat.mode & 0o077) !== 0;
      checks.push({
        name: 'daemon_secret',
        status: insecure ? 'fail' : 'ok',
        detail: insecure
          ? `Insecure secret file ${resolvedSecretPath} (symlink=${secretStat.isSymbolicLink()}, mode=${(secretStat.mode & 0o777).toString(8)})`
          : `${resolvedSecretPath} (mode 0600)`,
        ...(insecure ? { fix: `Remove symlink or run "chmod 600 ${resolvedSecretPath}".` } : {}),
      });
    } else {
      checks.push({
        name: 'daemon_secret',
        status: secretStat.isSymbolicLink() ? 'fail' : 'ok',
        detail: secretStat.isSymbolicLink()
          ? `Secret path ${resolvedSecretPath} must not be a symlink`
          : `${resolvedSecretPath} present`,
      });
    }
  }

  // 5. Loopback Daemon health probe
  const normalizedHealthHost = daemonMod?.normalizeLoopbackHost?.(host) ?? (String(host).toLowerCase() === '::ffff:127.0.0.1' ? '127.0.0.1' : null);
  if (!normalizedHealthHost || !Number.isSafeInteger(port) || port < 1 || port > 65535) {
    checks.push({
      name: 'daemon_health',
      status: 'fail',
      detail: `Invalid Daemon loopback endpoint "${host}:${port}"`,
      fix: 'Set GEMINI_OVO_DAEMON_HOST to 127.0.0.1/localhost/::1 and GEMINI_OVO_DAEMON_PORT to 1..65535.',
    });
  } else {
    const hostPart = normalizedHealthHost.includes(':') && !normalizedHealthHost.startsWith('[') ? `[${normalizedHealthHost}]` : normalizedHealthHost;
    const healthUrl = `http://${hostPart}:${port}/health`;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 1500);
    timer.unref?.();
    try {
      const res = await fetch(healthUrl, { redirect: 'error', signal: ctrl.signal });
      const data = await res.json().catch(() => ({}));
      checks.push({
        name: 'daemon_health',
        status: res.ok && data?.ok ? 'ok' : 'warn',
        detail: res.ok
          ? `Running at ${hostPart}:${port} (ready=${Boolean(data.ready)}, instance=${data.daemon_instance_id ?? 'starting'})`
          : `HTTP ${res.status} at ${healthUrl}`,
      });
    } catch (err) {
      const code = err?.cause?.code ?? err?.code ?? '';
      if (code === 'ECONNREFUSED') {
        checks.push({
          name: 'daemon_health',
          status: 'ok',
          detail: `Not running on ${hostPart}:${port} (auto-started on demand by MCP bridge)`,
        });
      } else {
        checks.push({
          name: 'daemon_health',
          status: 'warn',
          detail: `Health probe failed on ${hostPart}:${port} (${err?.name === 'AbortError' ? 'timeout' : err?.message ?? 'error'})`,
          fix: 'Check whether the local Daemon process is hung or blocked by a firewall.',
        });
      }
    } finally {
      clearTimeout(timer);
    }
  }

  // 6. Optional Minecraft 1.20.1 LAN / server reachability probe
  if (probeLan && buildOk && daemonMod) {
    const targetProfile = loadedProfile ?? { ...daemonMod.DEFAULT_LOCAL_PROFILE, name: 'local' };
    try {
      if (targetProfile.port === 'auto-lan') {
        const resolved = await daemonMod.resolveProfileEndpoint(targetProfile, { signal: AbortSignal.timeout(1500) });
        checks.push({
          name: 'minecraft_server',
          status: 'ok',
          detail: `Reachable at ${resolved.host}:${resolved.port} (source=${resolved.source})`,
        });
      } else {
        const probe = await daemonMod.probeMcServerStatus({
          host: targetProfile.host,
          port: targetProfile.port,
          timeoutMs: 1200,
        });
        if (!probe.ok) {
          checks.push({
            name: 'minecraft_server',
            status: 'warn',
            detail: `Configured server ${targetProfile.host}:${targetProfile.port} unreachable (${probe.error})`,
            fix: 'Start your Minecraft 1.20.1 server or verify host/port in ~/.gemini-ovo/profiles.json.',
          });
        } else if (probe.protocol != null && probe.protocol !== daemonMod.MC_1201_PROTOCOL_VERSION) {
          checks.push({
            name: 'minecraft_server',
            status: 'warn',
            detail: `Server at ${targetProfile.host}:${targetProfile.port} uses protocol ${probe.protocol} (${probe.versionName ?? 'unknown'}), expected 763 (Java 1.20.1)`,
            fix: 'Connect GeminiOVO to a vanilla Minecraft Java 1.20.1 server.',
          });
        } else {
          checks.push({
            name: 'minecraft_server',
            status: 'ok',
            detail: `Reachable at ${targetProfile.host}:${targetProfile.port} (${probe.versionName ?? '1.20.1'}, protocol=${probe.protocol ?? 763})`,
          });
        }
      }
    } catch (err) {
      checks.push({
        name: 'minecraft_server',
        status: 'warn',
        detail: `No active Minecraft 1.20.1 server detected (${err.message})`,
        fix: 'Open Minecraft Java 1.20.1 -> Singleplayer -> Open to LAN, or configure a server port in ~/.gemini-ovo/profiles.json.',
      });
    }
  }

  // 7. Detected AI clients
  const detectedClients = Object.values(detectClientTargets({ platform, env, homeDir }))
    .filter((t) => t.detected)
    .map((t) => t.client);
  checks.push({
    name: 'detected_clients',
    status: 'ok',
    detail: detectedClients.length ? detectedClients.join(', ') : 'none detected (use "npm run setup -- --client generic --print")',
  });

  const failed = checks.filter((c) => c.status === 'fail').length;
  const warned = checks.filter((c) => c.status === 'warn').length;
  return { ok: failed === 0, failed, warned, checks };
}

export async function runDoctorCli(argv = process.argv.slice(2)) {
  const jsonMode = argv.includes('--json');
  const skipLan = argv.includes('--no-lan');
  const report = await runDoctor({ probeLan: !skipLan });
  if (jsonMode) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log('\nGeminiOVO Doctor Report\n');
    for (const c of report.checks) {
      const tag = c.status === 'ok' ? 'PASS' : c.status === 'warn' ? 'WARN' : 'FAIL';
      console.log(`  [${tag}] ${c.name}: ${c.detail}`);
      if (c.fix) console.log(`         -> ${c.fix}`);
    }
    console.log(`\nSummary: ${report.ok ? 'READY' : 'ACTION REQUIRED'} (failed=${report.failed}, warnings=${report.warned})\n`);
  }
  if (!report.ok) process.exitCode = 1;
}

const isMain = resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url);
if (isMain) {
  runDoctorCli().catch((err) => {
    console.error('[doctor] FAILED:', err?.message ?? String(err));
    process.exitCode = 1;
  });
}
