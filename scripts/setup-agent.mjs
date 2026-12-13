import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, cp, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { parse as parseToml } from 'smol-toml';
import { cliCommand, isSupportedNodeVersion, NODE_RANGE } from '../bin/runtime.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const SUPPORTED_CLIENTS = Object.freeze([
  'antigravity',
  'claude-code',
  'claude-desktop',
  'cursor',
  'codex',
  'generic',
]);

export function detectClientTargets({
  platform = process.platform,
  env = process.env,
  homeDir = homedir(),
} = {}) {
  const claudeDesktopConfig =
    platform === 'win32'
      ? join(env.APPDATA || join(homeDir, 'AppData', 'Roaming'), 'Claude', 'claude_desktop_config.json')
      : platform === 'darwin'
        ? join(homeDir, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json')
        : join(env.XDG_CONFIG_HOME || join(homeDir, '.config'), 'Claude', 'claude_desktop_config.json');

  const codexHome = env.CODEX_HOME || join(homeDir, '.codex');
  const targets = {
    antigravity: {
      client: 'antigravity',
      format: 'plugin',
      configPath: join(homeDir, '.gemini', 'config', 'plugins', 'gemini-ovo'),
      detected: existsSync(join(homeDir, '.gemini')),
      skillDir: null,
    },
    'claude-code': {
      client: 'claude-code',
      format: 'json',
      configPath: join(homeDir, '.claude.json'),
      detected: existsSync(join(homeDir, '.claude')) || existsSync(join(homeDir, '.claude.json')),
      skillDir: join(homeDir, '.claude', 'skills'),
    },
    'claude-desktop': {
      client: 'claude-desktop',
      format: 'json',
      configPath: claudeDesktopConfig,
      detected: existsSync(dirname(claudeDesktopConfig)),
      skillDir: null,
    },
    cursor: {
      client: 'cursor',
      format: 'json',
      configPath: join(homeDir, '.cursor', 'mcp.json'),
      detected: existsSync(join(homeDir, '.cursor')),
      skillDir: null,
    },
    codex: {
      client: 'codex',
      format: 'toml',
      configPath: join(codexHome, 'config.toml'),
      detected: existsSync(codexHome),
      skillDir: join(codexHome, 'skills'),
    },
  };
  return targets;
}

export function buildMcpEntry({
  nodePath = process.execPath,
  bridgeEntry,
  profilesPath,
  host = '127.0.0.1',
  port = 38471,
} = {}) {
  return {
    command: nodePath,
    args: bridgeEntry ? [bridgeEntry] : [resolve(ROOT, 'bin/gemini-ovo.mjs'), 'bridge'],
    env: {
      GEMINI_OVO_DAEMON_HOST: String(host),
      GEMINI_OVO_DAEMON_PORT: String(port),
      GEMINI_OVO_DESKTOP_COMPACT: '1',
      ...(profilesPath ? { GEMINI_OVO_PROFILES_PATH: resolve(profilesPath) } : {}),
    },
  };
}

function tomlString(value) {
  const str = String(value);
  if (!str.includes("'") && !str.includes('\n') && !str.includes('\r')) {
    return `'${str}'`;
  }
  return JSON.stringify(str);
}

export function renderCodexTomlBlock(entry) {
  const argsList = entry.args.map(tomlString).join(', ');
  const envLines = Object.entries(entry.env ?? {}).map(([k, v]) => `${k} = ${tomlString(v)}`);
  return [
    '[mcp_servers.gemini-ovo]',
    `command = ${tomlString(entry.command)}`,
    `args = [${argsList}]`,
    '',
    '[mcp_servers.gemini-ovo.env]',
    ...envLines,
  ].join('\n');
}

function quoteShellArg(arg) {
  return `"${String(arg).replace(/([\\"$`])/g, '\\$1')}"`;
}

export function renderClientSnippet({ client, entry }) {
  if (client === 'codex') {
    const toml = renderCodexTomlBlock(entry);
    const cli = [
      'codex mcp add gemini-ovo',
      ...Object.entries(entry.env ?? {}).map(([k, v]) => `--env ${quoteShellArg(`${k}=${v}`)}`),
      '--',
      quoteShellArg(entry.command),
      ...entry.args.map(quoteShellArg),
    ].join(' ');
    return `# Add to ~/.codex/config.toml:\n${toml}\n\n# Or via Codex CLI:\n${cli}`;
  }
  const json = JSON.stringify({ mcpServers: { 'gemini-ovo': entry } }, null, 2);
  if (client === 'claude-code') {
    const cli = [
      'claude mcp add --transport stdio gemini-ovo',
      ...Object.entries(entry.env ?? {}).map(([k, v]) => `--env ${quoteShellArg(`${k}=${v}`)}`),
      '--',
      quoteShellArg(entry.command),
      ...entry.args.map(quoteShellArg),
    ].join(' ');
    return `# Via Claude Code CLI:\n${cli}\n\n# Or merge into ~/.claude.json:\n${json}`;
  }
  return json;
}

async function atomicWriteFile(filePath, content, { mode } = {}) {
  await mkdir(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  await writeFile(tmpPath, content, mode !== undefined ? { encoding: 'utf8', mode } : 'utf8');
  try {
    await rename(tmpPath, filePath);
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
  if (mode !== undefined && process.platform !== 'win32') {
    await chmod(filePath, mode).catch(() => {});
  }
}

export async function mergeJsonMcpConfig({ filePath, entry, dryRun = false }) {
  let parsed = {};
  let raw;
  let backupPath = null;
  if (existsSync(filePath)) {
    raw = await readFile(filePath, 'utf8');
    try {
      const candidate = JSON.parse(raw);
      if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
        throw new Error('Root JSON value must be an object.');
      }
      parsed = candidate;
    } catch (err) {
      throw new Error(`Cannot merge "${filePath}": invalid existing JSON (${err.message}).`);
    }
    backupPath = `${filePath}.bak`;
  }
  if (parsed.mcpServers !== undefined && (!parsed.mcpServers || typeof parsed.mcpServers !== 'object' || Array.isArray(parsed.mcpServers))) {
    throw new Error(`Cannot safely merge mcpServers at ${filePath}. Check the file or use --print.`);
  }
  const existingServers = parsed.mcpServers ?? {};
  const next = {
    ...parsed,
    mcpServers: {
      ...existingServers,
      'gemini-ovo': entry,
    },
  };
  const serialized = JSON.stringify(next, null, 2) + '\n';
  const written = !dryRun && raw !== serialized;
  if (written) {
    if (backupPath) await atomicWriteFile(backupPath, raw, { mode: 0o600 });
    await atomicWriteFile(filePath, serialized, { mode: 0o600 });
  }
  return { filePath, backupPath: written ? backupPath : null, written, content: serialized };
}

function stripTomlSection(text, suffix = '') {
  const suffixPattern = suffix ? `\\.${suffix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}` : '';
  const re = new RegExp(
    `(^|\\r?\\n)[ \\t]*\\[[ \\t]*mcp_servers\\.(?:gemini-ovo|"gemini-ovo"|'gemini-ovo')${suffixPattern}[ \\t]*\\][^\\n]*(?:\\r?\\n|$)(?:(?![ \\t]*\\[)[^\\n]*(?:\\r?\\n|$))*`,
    'g',
  );
  return text.replace(re, '$1');
}

export async function mergeCodexTomlConfig({ filePath, entry, dryRun = false }) {
  let existing = '';
  let backupPath = null;
  if (existsSync(filePath)) {
    existing = await readFile(filePath, 'utf8');
    backupPath = `${filePath}.bak`;
  }
  let cleaned = stripTomlSection(existing, 'env');
  cleaned = stripTomlSection(cleaned, '');
  cleaned = cleaned.replace(/\s+$/, '');
  const block = renderCodexTomlBlock(entry);
  const next = cleaned ? `${cleaned}\n\n${block}\n` : `${block}\n`;
  // Keep comments and unrelated tables intact. Reject malformed or duplicate TOML before writing.
  try {
    const before = parseToml(existing);
    const after = parseToml(next);
    before.mcp_servers ??= Object.create(null);
    before.mcp_servers['gemini-ovo'] = parseToml(block).mcp_servers['gemini-ovo'];
    if (!isDeepStrictEqual(before, after)) throw new Error('Unexpected config changes');
  } catch {
    throw new Error(`Cannot safely merge Codex TOML at ${filePath}. Check the file or use --print.`);
  }
  const written = !dryRun && next !== existing;
  if (written) {
    if (backupPath) await atomicWriteFile(backupPath, existing, { mode: 0o600 });
    await atomicWriteFile(filePath, next, { mode: 0o600 });
  }
  return { filePath, backupPath: written ? backupPath : null, written, content: next };
}

function isLoopbackHost(host) {
  const norm = String(host ?? '').trim().toLowerCase();
  return ['127.0.0.1', 'localhost', '::1', '[::1]', '::ffff:127.0.0.1', '[::ffff:127.0.0.1]'].includes(norm);
}

async function loadDaemonHelpers() {
  const daemonDist = resolve(ROOT, 'dist/daemon/index.js');
  const contractsDist = resolve(ROOT, 'dist/contracts/index.js');
  if (!existsSync(daemonDist) || !existsSync(contractsDist)) {
    throw new Error('Build outputs missing under dist/. Run "npm run build" first.');
  }
  const [daemon, contracts] = await Promise.all([
    import(pathToFileURL(daemonDist).href),
    import(pathToFileURL(contractsDist).href),
  ]);
  return { daemon, contracts };
}

function parseStrictPort(raw, flagName) {
  const text = String(raw ?? '').trim();
  if (!/^\d+$/.test(text)) {
    throw new Error(`Invalid ${flagName} "${raw}". Must be an integer in 1..65535.`);
  }
  const num = Number(text);
  if (!Number.isSafeInteger(num) || num < 1 || num > 65535) {
    throw new Error(`Invalid ${flagName} "${raw}". Must be an integer in 1..65535.`);
  }
  return num;
}

export async function updateProfileConfig({
  profilesPath,
  profileName = 'local',
  owner,
  replaceOwners = false,
  botName,
  host,
  port,
  auth,
} = {}) {
  const { daemon, contracts } = await loadDaemonHelpers();
  const targetPath = profilesPath || process.env.GEMINI_OVO_PROFILES_PATH || contracts.DEFAULT_PROFILES_PATH;

  let payload;
  let raw;
  if (existsSync(targetPath)) {
    raw = await readFile(targetPath, 'utf8');
    try {
      payload = JSON.parse(raw);
    } catch (err) {
      throw new Error(`Invalid JSON in profiles file "${targetPath}": ${err.message}`);
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new Error(`Invalid profiles file "${targetPath}": root must be an object.`);
    }
    if (!payload.profiles || typeof payload.profiles !== 'object' || Array.isArray(payload.profiles)) {
      payload.profiles = {};
    }
  } else {
    payload = {
      schemaVersion: 1,
      defaultProfile: profileName,
      profiles: {},
    };
  }

  const base =
    payload.profiles[profileName] && typeof payload.profiles[profileName] === 'object'
      ? structuredClone(payload.profiles[profileName])
      : structuredClone(daemon.DEFAULT_LOCAL_PROFILE);

  const notices = [];
  if (owner !== undefined) {
    const list = Array.isArray(owner)
      ? owner
      : String(owner)
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
    if (!list.length) throw new Error('--owner requires a Minecraft username.');
    const previous = base.owners ?? [];
    if (!Array.isArray(previous)) throw new Error('Invalid owners array in the existing profile.');
    if (replaceOwners) {
      base.owners = list;
    } else {
      // Never turn a UUID-bound identity into a name-only identity during re-installation.
      const names = new Set(previous.map((id) => (typeof id === 'string' ? id : id.name)?.toLowerCase()));
      const additions = list.filter((name) => !names.has(name.toLowerCase()));
      if (previous.length && additions.length) {
        throw new Error('Owner binding differs. Review the existing owners and pass --replace-owners with the full intended list.');
      }
      base.owners = previous.length ? previous : list;
    }
  }
  if (botName !== undefined && String(botName).trim()) {
    base.username = String(botName).trim();
  }
  if (host !== undefined && String(host).trim()) {
    base.host = String(host).trim();
  }
  if (port !== undefined) {
    if (port === 'auto-lan') {
      base.port = 'auto-lan';
    } else {
      base.port = parseStrictPort(port, '--port');
    }
  } else if (host !== undefined && !isLoopbackHost(base.host) && (base.port === undefined || base.port === 'auto-lan')) {
    base.port = 25565;
    notices.push(`Host "${base.host}" is non-loopback; switched port from "auto-lan" to 25565.`);
  }
  if (auth !== undefined && String(auth).trim()) {
    base.auth = String(auth).trim();
  }

  // Validate merged profile without stripping custom keys from the saved JSON object.
  daemon.validateProfile(profileName, base);
  payload.profiles[profileName] = base;
  if (!payload.defaultProfile) payload.defaultProfile = profileName;

  await mkdir(dirname(targetPath), { recursive: true, mode: 0o700 });
  const serialized = JSON.stringify(payload, null, 2) + '\n';
  const backupPath = raw !== undefined && serialized !== raw ? targetPath + '.bak' : null;
  if (backupPath) await atomicWriteFile(backupPath, raw, { mode: 0o600 });
  if (serialized !== raw) await atomicWriteFile(targetPath, serialized, { mode: 0o600 });
  return { profilesPath: targetPath, profileName, profile: base, notices, backupPath };
}

export async function notifyRunningDaemonReload({
  host = process.env.GEMINI_OVO_DAEMON_HOST || '127.0.0.1',
  port = Number(process.env.GEMINI_OVO_DAEMON_PORT || 38471),
  secretPath,
  timeoutMs = 2500,
} = {}) {
  const { daemon, contracts } = await loadDaemonHelpers();
  const normalizedHost = daemon.normalizeLoopbackHost(host);
  if (!normalizedHost) {
    return { reloaded: false, reason: 'invalid_host' };
  }
  const resolvedSecretPath = secretPath || process.env.GEMINI_OVO_SECRET_PATH || contracts.DEFAULT_SECRET_PATH;
  if (!existsSync(resolvedSecretPath)) {
    return { reloaded: false, reason: 'no_secret' };
  }
  const secret = (await readFile(resolvedSecretPath, 'utf8')).trim();
  if (!secret) return { reloaded: false, reason: 'empty_secret' };

  const baseUrl = daemon.formatLoopbackBaseUrl(normalizedHost, port);
  const clientNonce = randomBytes(32).toString('hex');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();

  try {
    const chRes = await fetch(`${baseUrl}/challenge`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        protocol_version: contracts.PROTOCOL_VERSION,
        api_version: contracts.API_VERSION,
        client_nonce: clientNonce,
      }),
      redirect: 'error',
      signal: controller.signal,
    });
    if (!chRes.ok) return { reloaded: false, reason: `challenge_http_${chRes.status}` };
    const ch = await chRes.json();
    if (!ch?.ready || typeof ch.server_nonce !== 'string') {
      return { reloaded: false, reason: 'daemon_not_ready' };
    }
    const expectedServerProof = createHmac('sha256', secret)
      .update(['server', clientNonce, ch.server_nonce, contracts.PROTOCOL_VERSION, contracts.API_VERSION].join(':'))
      .digest('hex');
    if (
      typeof ch.proof !== 'string' ||
      !/^[0-9a-f]{64}$/.test(ch.proof) ||
      !timingSafeEqual(Buffer.from(expectedServerProof), Buffer.from(ch.proof))
    ) {
      return { reloaded: false, reason: 'server_auth_failed' };
    }
    const proof = createHmac('sha256', secret)
      .update(['client', clientNonce, ch.server_nonce, contracts.PROTOCOL_VERSION, contracts.API_VERSION].join(':'))
      .digest('hex');
    const relRes = await fetch(`${baseUrl}/reload-profiles`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        protocol_version: contracts.PROTOCOL_VERSION,
        api_version: contracts.API_VERSION,
        client_nonce: clientNonce,
        server_nonce: ch.server_nonce,
        proof,
      }),
      redirect: 'error',
      signal: controller.signal,
    });
    const body = await relRes.json().catch(() => ({}));
    if (!relRes.ok) return { reloaded: false, reason: `reload_http_${relRes.status}`, result: body };
    return { reloaded: true, result: body };
  } catch (err) {
    const causeCode = err?.cause?.code ?? err?.code ?? '';
    if (causeCode === 'ECONNREFUSED') {
      return { reloaded: false, reason: 'daemon_not_running' };
    }
    if (err?.name === 'AbortError' || err?.name === 'TimeoutError') {
      return { reloaded: false, reason: 'daemon_timeout' };
    }
    if (err instanceof SyntaxError) {
      return { reloaded: false, reason: 'invalid_challenge_response' };
    }
    return { reloaded: false, reason: 'reload_network_error', detail: err?.message ?? String(err) };
  } finally {
    clearTimeout(timer);
  }
}

export async function installPortableSkill({
  sourcePluginDir = resolve(ROOT, 'plugin'),
  targetDir,
} = {}) {
  if (!targetDir) throw new Error('targetDir is required for installPortableSkill.');
  const { verifyPluginDir } = await import(pathToFileURL(resolve(ROOT, 'scripts/check-plugin.mjs')).href);
  const check = verifyPluginDir({ dir: sourcePluginDir, installed: false });
  if (!check.ok) {
    throw new Error('Source plugin failed verification:\n' + check.errors.join('\n'));
  }
  const srcSkillDir = resolve(sourcePluginDir, 'skills', 'play-minecraft');
  const dstSkillDir = resolve(targetDir, 'play-minecraft');
  await mkdir(dirname(dstSkillDir), { recursive: true });
  await cp(srcSkillDir, dstSkillDir, { recursive: true, force: true });
  return { skillPath: dstSkillDir };
}

export function parseSetupArgs(argv) {
  const opts = {
    help: false,
    client: null,
    owner: undefined,
    botName: undefined,
    host: undefined,
    port: undefined,
    auth: undefined,
    profile: 'local',
    profilesPath: process.env.GEMINI_OVO_PROFILES_PATH ? resolve(process.env.GEMINI_OVO_PROFILES_PATH) : undefined,
    replaceOwners: false,
    apply: false,
    print: false,
    global: false,
    portable: false,
    installSkill: null,
    daemonHost: process.env.GEMINI_OVO_DAEMON_HOST || '127.0.0.1',
    daemonPort: parseStrictPort(process.env.GEMINI_OVO_DAEMON_PORT || '38471', 'GEMINI_OVO_DAEMON_PORT'),
  };
  const hasVal = (idx) => Boolean(argv[idx + 1]?.trim()) && !argv[idx + 1].startsWith('--');
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--client' && hasVal(i)) opts.client = argv[++i];
    else if (arg === '--owner' && hasVal(i)) opts.owner = argv[++i];
    else if (arg === '--bot-name' && hasVal(i)) opts.botName = argv[++i];
    else if (arg === '--host' && hasVal(i)) opts.host = argv[++i];
    else if (arg === '--port' && hasVal(i)) opts.port = argv[++i];
    else if (arg === '--auth' && hasVal(i)) opts.auth = argv[++i];
    else if (arg === '--profile' && hasVal(i)) opts.profile = argv[++i];
    else if (arg === '--profiles-path' && hasVal(i)) opts.profilesPath = resolve(argv[++i]);
    else if (arg === '--daemon-port' && hasVal(i)) opts.daemonPort = parseStrictPort(argv[++i], '--daemon-port');
    else if (arg === '--apply') opts.apply = true;
    else if (arg === '--replace-owners') opts.replaceOwners = true;
    else if (arg === '--print') opts.print = true;
    else if (arg === '--global') opts.global = true;
    else if (arg === '--portable') opts.portable = true;
    else if (arg === '--install-skill' && hasVal(i)) opts.installSkill = resolve(argv[++i]);
    else throw new Error(`Unknown or incomplete option "${arg}". Run with --help for usage.`);
  }
  if (opts.client && !SUPPORTED_CLIENTS.includes(opts.client)) {
    throw new Error(`Unsupported --client "${opts.client}". Choose one of: ${SUPPORTED_CLIENTS.join(', ')}`);
  }
  if (opts.print && opts.apply) throw new Error('Choose either --print or --apply.');
  if (opts.replaceOwners && !opts.owner) throw new Error('--replace-owners requires --owner with the full list.');
  if ((opts.global || opts.portable) && opts.client !== 'antigravity') throw new Error('--global and --portable require --client antigravity.');
  if (opts.apply && (!opts.client || opts.client === 'generic')) {
    throw new Error('--apply requires a specific client. For another host use --client generic --print and register the snippet manually.');
  }
  return opts;
}

function printSetupHelp() {
  console.log(`GeminiOVO Setup — Profile & Multi-Agent MCP Configuration

Usage:
  npm run setup -- [options]
  gemini-ovo setup [options]

Options:
  --owner <name[,name2]>   Bind Minecraft owner username(s) in ~/.gemini-ovo/profiles.json
  --replace-owners         Replace existing bindings with the full --owner list
  --profiles-path <file>   Use this profile file for setup and the installed MCP entry
  --bot-name <name>        Bot Minecraft username (default: GeminiOVO)
  --host <address>         Minecraft server host (default: 127.0.0.1)
  --port <auto-lan|num>    Minecraft port or "auto-lan" (default: auto-lan)
  --auth <offline|microsoft> Authentication mode (default: offline)
  --profile <name>         Profile key to update (default: local)
  --client <name>          antigravity | claude-code | claude-desktop | cursor | codex | generic
  --apply                  Write/merge MCP config into detected client config file (creates .bak)
  --print                  Preview only. Do not change profiles, MCP config, or skills
  --global / --portable    Forwarded to Antigravity plugin installer
  --install-skill <dir>    Recursively install play-minecraft Skill (with references/) into <dir>
  --daemon-port <port>     Custom Daemon loopback port (default: 38471)
  -h, --help               Show this help message
`);
}

async function runInteractiveWizard(opts) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    console.log('\n=== GeminiOVO Interactive Setup ===\n');
    const detected = detectClientTargets();
    const detectedList = Object.values(detected)
      .filter((t) => t.detected)
      .map((t) => t.client);
    if (detectedList.length) {
      console.log(`Detected AI clients on this machine: ${detectedList.join(', ')}`);
    }
    const ownerAns = (await rl.question('Your Minecraft username for in-game owner commands (Enter to skip): ')).trim();
    if (ownerAns) opts.owner = ownerAns;
    const botAns = (await rl.question('Bot Minecraft username [GeminiOVO]: ')).trim();
    if (botAns) opts.botName = botAns;
    const hostAns = (await rl.question('Minecraft server host [127.0.0.1]: ')).trim();
    if (hostAns) opts.host = hostAns;
    const portDefault = hostAns && !isLoopbackHost(hostAns) ? '25565' : 'auto-lan';
    const portAns = (await rl.question(`Minecraft server port [${portDefault}]: `)).trim();
    if (portAns) opts.port = portAns;
    const defaultClient = detectedList[0] || 'generic';
    const clientAns = (
      await rl.question(`Target MCP client (${SUPPORTED_CLIENTS.join('/')}) [${defaultClient}]: `)
    ).trim();
    opts.client = clientAns || defaultClient;
    if (!SUPPORTED_CLIENTS.includes(opts.client)) {
      throw new Error(`Unsupported client "${opts.client}".`);
    }
    if (opts.client !== 'generic') {
      const applyAns = (await rl.question(`Write/install configuration for ${opts.client} now? [Y/n]: `)).trim().toLowerCase();
      opts.apply = applyAns === '' || applyAns === 'y' || applyAns === 'yes';
      if (!opts.apply) opts.print = true;
      if (opts.apply && opts.client === 'antigravity') {
        const scope = (await rl.question('Install for all workspaces? [Y/n]: ')).trim().toLowerCase();
        opts.global = !scope || scope === 'y' || scope === 'yes';
      }
    } else {
      const save = (await rl.question('Save profile changes before printing the manual MCP configuration? [Y/n]: ')).trim().toLowerCase();
      opts.print = save !== '' && save !== 'y' && save !== 'yes';
    }
  } finally {
    rl.close();
  }
}

export async function runSetupCli(argv = process.argv.slice(2)) {
  const opts = parseSetupArgs(argv);
  if (opts.help) {
    printSetupHelp();
    return;
  }
  if (!isSupportedNodeVersion()) {
    throw new Error(`Node.js ${NODE_RANGE} is required (current: v${process.versions.node}).`);
  }

  const hasExplicitAction = Boolean(
    opts.client ||
      opts.owner !== undefined ||
      opts.botName !== undefined ||
      opts.host !== undefined ||
      opts.port !== undefined ||
      opts.auth !== undefined ||
      opts.installSkill ||
      opts.apply ||
      opts.print,
  );
  if (!hasExplicitAction && process.stdin.isTTY && process.stdout.isTTY) {
    await runInteractiveWizard(opts);
  } else if (!hasExplicitAction) {
    throw new Error('Non-interactive terminal. Nothing installed. Use --owner <MCName> --client <codex|claude-code|claude-desktop|cursor> --apply, --owner <MCName> --client antigravity --global, or --client generic --print.');
  }

  if ((opts.client || opts.print) && !existsSync(resolve(ROOT, 'dist/bridge/cli.js'))) {
    throw new Error('Missing build output. Run "npm run build" first.');
  }
  const entry = buildMcpEntry({ host: opts.daemonHost, port: opts.daemonPort, profilesPath: opts.profilesPath });
  if (opts.print || (opts.client && !opts.apply && opts.client !== 'antigravity' && opts.client !== 'generic')) {
    console.error('[setup] Preview only. No profiles, client settings or skills were written.');
    console.log(renderClientSnippet({ client: opts.client || 'generic', entry }));
    return;
  }

  // Validate existing client config before changing owner bindings or creating backups.
  const target = opts.client ? detectClientTargets()[opts.client] : null;
  const merge = target?.format === 'toml' ? mergeCodexTomlConfig : mergeJsonMcpConfig;
  if (target && target.format !== 'plugin') await merge({ filePath: target.configPath, entry, dryRun: true });

  const wantsProfileUpdate =
    opts.owner !== undefined ||
    opts.botName !== undefined ||
    opts.host !== undefined ||
    opts.port !== undefined ||
    opts.auth !== undefined;

  if (wantsProfileUpdate) {
    const res = await updateProfileConfig({
      profilesPath: opts.profilesPath,
      profileName: opts.profile,
      owner: opts.owner,
      replaceOwners: opts.replaceOwners,
      botName: opts.botName,
      host: opts.host,
      port: opts.port,
      auth: opts.auth,
    });
    console.log(`[setup] Updated profile "${res.profileName}" in ${res.profilesPath}`);
    if (res.backupPath) console.log(`[setup] Previous profile saved to ${res.backupPath}`);
    for (const note of res.notices) console.log(`[setup] Note: ${note}`);
    const reload = opts.profilesPath ? { reloaded: false, reason: 'custom_profiles_path' }
      : await notifyRunningDaemonReload({ host: opts.daemonHost, port: opts.daemonPort });
    if (reload.reloaded) {
      const extra = reload.result?.reconnect_required
        ? ' (connection fields changed: reconnect once to apply host/port/auth)'
        : ' (applied live, no restart required)';
      console.log(`[setup] Live Daemon hot-reloaded profiles${extra}`);
    } else if (reload.reason !== 'daemon_not_running' && reload.reason !== 'no_secret') {
      console.log(`[setup] Note: Running Daemon reload skipped (${reload.reason}); restart Daemon if already active.`);
    }
  }

  if (opts.client === 'antigravity') {
    const { installPlugin } = await import('./install-plugin.mjs');
    const res = await installPlugin({
      ...(opts.global ? { target: target.configPath } : {}),
      portable: opts.portable,
      createProfiles: true,
      daemonHost: opts.daemonHost,
      daemonPort: opts.daemonPort,
      profilesPath: opts.profilesPath,
    });
    console.log(`[setup] Installed Antigravity plugin (${opts.global ? 'global' : 'this workspace only'}) to ${res.targetDir}`);
  } else if (opts.client === 'generic') {
    console.error('[setup] Register this snippet manually in your MCP client.');
    console.log(renderClientSnippet({ client: 'generic', entry }));
  } else if (target) {
    const merged = await merge({ filePath: target.configPath, entry });
    console.log(`[setup] Configured ${opts.client} at ${merged.filePath}` +
      (merged.backupPath ? ` (backup: ${merged.backupPath})` : ''));
    if (target.skillDir && !opts.installSkill) opts.installSkill = target.skillDir;
  }

  if (opts.installSkill) {
    const sk = await installPortableSkill({ targetDir: opts.installSkill });
    console.log(`[setup] Installed play-minecraft Skill to ${sk.skillPath}`);
  }
  if (target) {
    console.log(`[setup] Run ${cliCommand('doctor')} --client ${opts.client}, reload the MCP client, then call status to confirm it loaded.`);
  } else if (wantsProfileUpdate && !opts.client) {
    console.log('[setup] Profile only. No MCP client configuration changed.');
  }
}

const isMain = resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url);
if (isMain) {
  runSetupCli().catch((err) => {
    console.error('[setup] FAILED:', err?.message ?? String(err));
    process.exitCode = 1;
  });
}
