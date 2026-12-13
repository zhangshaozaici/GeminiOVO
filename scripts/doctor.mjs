import { existsSync } from 'node:fs';
import { lstat, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parse as parseToml } from 'smol-toml';
import { detectClientTargets, SUPPORTED_CLIENTS } from './setup-agent.mjs';
import { cliCommand, isSupportedNodeVersion, NODE_RANGE } from '../bin/runtime.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// Read the registered command without executing anything from a client config file.
async function inspectRegistration(target, repoRoot) {
  const plugin = target.format === 'plugin';
  const file = plugin ? resolve(target.configPath, 'mcp_config.json') : target.configPath;
  const label = target.label ?? target.client;
  const issue = (message) => ({ label, issue: message });
  if (!existsSync(file)) return issue('config missing');
  try {
    const text = await readFile(file, 'utf8');
    const servers = target.format === 'toml' ? parseToml(text).mcp_servers : JSON.parse(text).mcpServers;
    const entry = servers?.['gemini-ovo'];
    if (!entry) return issue('gemini-ovo missing');
    if (entry.enabled === false || entry.disabled === true) return issue('disabled');
    const args = entry.args;
    if (!Array.isArray(args) || typeof args[0] !== 'string') return issue('invalid arguments');
    const portable = plugin && entry.command === 'node' && args[0] === 'bin/gemini-ovo-bridge.mjs';
    if (portable) {
      if (!existsSync(resolve(target.configPath, args[0]))) return issue('portable launcher missing');
    } else {
      if (typeof entry.command !== 'string' || !isAbsolute(entry.command) || !existsSync(entry.command)) {
        return issue('Node executable missing or not an absolute path');
      }
      const current = resolve(repoRoot, 'bin/gemini-ovo.mjs');
      const legacy = resolve(repoRoot, 'dist/bridge/cli.js');
      if (!isAbsolute(args[0]) || !existsSync(args[0]) ||
          !(relative(current, args[0]) === '' && args[1] === 'bridge' || relative(legacy, args[0]) === '')) {
        return issue('bridge missing or points to another checkout');
      }
    }
    const profiles = entry.env?.GEMINI_OVO_PROFILES_PATH;
    if (profiles !== undefined && (typeof profiles !== 'string' || !isAbsolute(profiles))) {
      return issue('invalid profiles path');
    }
    return { label, profiles, host: entry.env?.GEMINI_OVO_DAEMON_HOST, port: entry.env?.GEMINI_OVO_DAEMON_PORT };
  } catch {
    return issue('unreadable or invalid config');
  }
}

async function checkRegistrations({ client, repoRoot, platform, env, homeDir }) {
  const targets = detectClientTargets({ platform, env, homeDir });
  if (client && !SUPPORTED_CLIENTS.includes(client)) throw new Error('Unknown MCP client: ' + client);
  const candidates = Object.values(targets).filter(t => client ? t.client === client : t.detected);
  const workspace = resolve(process.cwd(), '.agents/plugins/gemini-ovo');
  if ((!client || client === 'antigravity') && existsSync(workspace)) {
    candidates.push({ ...targets.antigravity, label: 'antigravity (this workspace only)', configPath: workspace });
  }
  const entries = await Promise.all(candidates.map(t => inspectRegistration(t, repoRoot)));
  const valid = entries.filter(e => !e.issue);
  const manual = client === 'generic';
  const check = {
    name: 'client_registration',
    status: valid.length ? 'ok' : client && !manual ? 'fail' : 'warn',
    detail: valid.length ? 'Configured: ' + valid.map(e => e.label).join(', ')
      : manual ? 'Manual MCP registration must be checked in the host'
      : entries.map(e => e.label + ': ' + e.issue).join(', ') || 'No GeminiOVO client registration found',
  };
  if (!valid.length) {
    check.fix = manual ? 'Register the generic snippet and call status in your client.'
      : client ? 'Run ' + cliCommand('setup') + ' --client ' + client + (client === 'antigravity' ? ' --global' : ' --apply')
      : 'Run setup for your MCP client, then use doctor --client <name> to check that specific registration.';
  }
  return { check, selected: valid.length === 1 ? valid[0] : undefined };
}

export async function runDoctor({
  client,
  repoRoot = ROOT,
  profilesPath,
  secretPath,
  host,
  port,
  probeLan = true,
  platform = process.platform,
  env = process.env,
  homeDir = homedir(),
} = {}) {
  const checks = [];
  const { check, selected } = await checkRegistrations({ client, repoRoot, platform, env, homeDir });
  host ??= selected?.host ?? env.GEMINI_OVO_DAEMON_HOST ?? '127.0.0.1';
  port ??= Number(selected?.port ?? env.GEMINI_OVO_DAEMON_PORT ?? 38471);

  // 1. Node version
  const nodeOk = isSupportedNodeVersion(process.versions.node);
  checks.push({
    name: 'node_version',
    status: nodeOk ? 'ok' : 'fail',
    detail: `v${process.versions.node} (required ${NODE_RANGE})`,
    ...(nodeOk ? {} : { fix: `Install a current Node.js 24 release.` }),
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
    const resolvedProfilesPath = profilesPath || selected?.profiles || env.GEMINI_OVO_PROFILES_PATH || contractsMod.DEFAULT_PROFILES_PATH;
    if (!existsSync(resolvedProfilesPath)) {
      checks.push({
        name: 'profiles_config',
        status: 'warn',
        detail: `Not created yet (${resolvedProfilesPath})`,
        fix: `Run "${cliCommand('setup')} --owner YOUR_MC_NAME" to create profiles.json.`,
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
            : { fix: `Run "${cliCommand('setup')} --owner YOUR_MC_NAME" so in-game chat commands are recognized.` }),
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
        status: res.ok && data?.ok && data?.ready ? 'ok' : 'warn',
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

  checks.push(check);
  const failed = checks.filter((c) => c.status === 'fail').length;
  const warned = checks.filter((c) => c.status === 'warn').length;
  return { ok: failed === 0, ready: failed === 0 && warned === 0, failed, warned, checks };
}

export async function runDoctorCli(argv = process.argv.slice(2)) {
  const options = {};
  let jsonMode = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json') jsonMode = true;
    else if (arg === '--no-lan') options.probeLan = false;
    else if (arg === '--help' || arg === '-h') {
      console.log('doctor [--client <name>] [--profiles-path <file>] [--no-lan] [--json]');
      return;
    } else if (['--client', '--profiles-path'].includes(arg) && argv[i + 1] && !argv[i + 1].startsWith('--')) {
      const value = argv[++i];
      if (arg === '--client') options.client = value;
      else options.profilesPath = resolve(value);
    } else throw new Error('Unknown or incomplete doctor option: ' + arg);
  }
  const report = await runDoctor(options);
  if (jsonMode) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log('\nGeminiOVO Doctor Report\n');
    for (const c of report.checks) {
      const tag = c.status === 'ok' ? 'PASS' : c.status === 'warn' ? 'WARN' : 'FAIL';
      console.log(`  [${tag}] ${c.name}: ${c.detail}`);
      if (c.fix) console.log(`         -> ${c.fix}`);
    }
    console.log(`\nSummary: ${!report.ok ? 'ACTION REQUIRED' : report.warned ? 'CHECK WARNINGS' : 'CONFIG CHECKS PASSED'} (failed=${report.failed}, warnings=${report.warned})\n`);
  }
  if (!jsonMode && report.ready) console.log('Reload your MCP client and call status to confirm live access.\n');
  if (!report.ok) process.exitCode = 1;
}

const isMain = resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url);
if (isMain) {
  runDoctorCli().catch((err) => {
    console.error('[doctor] FAILED:', err?.message ?? String(err));
    process.exitCode = 1;
  });
}
