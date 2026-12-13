import { existsSync } from 'node:fs';
import { chmod, copyFile, mkdir, readdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { API_DOC_FILES, renderApiDocFiles } from './gen-api-docs.mjs';
import { isSupportedNodeVersion, NODE_RANGE } from '../bin/runtime.mjs';
import { verifyPluginDir } from './check-plugin.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CONTRACTS_DIST = resolve(ROOT, 'dist/contracts/index.js');
const DAEMON_DIST = resolve(ROOT, 'dist/daemon/index.js');
const BRIDGE_DIST = resolve(ROOT, 'dist/bridge/cli.js');
const PLAYBOOK_SENTINEL = resolve(ROOT, 'dist/runner/playbooks/sustain.js');
for (const required of [CONTRACTS_DIST, DAEMON_DIST, BRIDGE_DIST, PLAYBOOK_SENTINEL]) {
  if (!existsSync(required)) {
    throw new Error(`Missing build output (${required}). 请先运行 npm run build`);
  }
}
const { LIMITS } = await import(pathToFileURL(CONTRACTS_DIST).href);
const { loadProfiles } = await import(pathToFileURL(DAEMON_DIST).href);
const SOURCE_PLUGIN_DIR = resolve(ROOT, 'plugin');
const WORKSPACE_TARGET_DIR = resolve(ROOT, '.agents', 'plugins', 'gemini-ovo');
const GLOBAL_TARGET_DIR = join(homedir(), '.gemini', 'config', 'plugins', 'gemini-ovo');
const DEFAULT_TARGET_DIR = WORKSPACE_TARGET_DIR;
export const PORTABLE_LAUNCHER_REL = 'bin/gemini-ovo-bridge.mjs';

export function renderPortableBridgeLauncher({ relativeRepoRoot }) {
  const relRootLiteral = JSON.stringify(relativeRepoRoot);
  return `#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const NODE_RANGE = '${NODE_RANGE}';
const BIN_DIR = dirname(fileURLToPath(import.meta.url));
const INSTALL_RELATIVE_REPO_ROOT = ${relRootLiteral};

export ${isSupportedNodeVersion.toString()}

export function assertSupportedNodeVersion(version = process.versions.node) {
  if (!isSupportedNodeVersion(version)) {
    throw new Error(
      \`GeminiOVO MCP bridge requires Node.js \${NODE_RANGE} (current: v\${version || 'unknown'}). \` +
      \`Install a current Node.js 24 release or reinstall the plugin without --portable to pin an explicit Node binary.\`
    );
  }
}

export function resolveBridgeEntry({ env = process.env, cwd = process.cwd() } = {}) {
  const explicitRoot = env.GEMINI_OVO_REPO_ROOT?.trim();
  if (explicitRoot) {
    const explicitEntry = resolve(explicitRoot, 'dist/bridge/cli.js');
    if (existsSync(explicitEntry)) return explicitEntry;
    throw new Error(
      \`GEMINI_OVO_REPO_ROOT is set to "\${explicitRoot}", but "\${explicitEntry}" does not exist. \` +
      \`Run "npm run build" in the GeminiOVO repository.\`
    );
  }
  const candidates = [
    resolve(BIN_DIR, INSTALL_RELATIVE_REPO_ROOT, 'dist/bridge/cli.js'),
    resolve(BIN_DIR, '../../../..', 'dist/bridge/cli.js'),
    resolve(cwd, 'dist/bridge/cli.js'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(
    \`Cannot locate GeminiOVO dist/bridge/cli.js (checked: \${candidates.join(', ')}). \` +
    \`Run "npm run build" in the GeminiOVO repository or set GEMINI_OVO_REPO_ROOT.\`
  );
}

export async function launchPortableBridge({ env = process.env, cwd = process.cwd() } = {}) {
  assertSupportedNodeVersion(process.versions.node);
  const bridgeEntry = resolveBridgeEntry({ env, cwd });
  const mod = await import(pathToFileURL(bridgeEntry).href);
  if (typeof mod.runBridgeCli !== 'function') {
    throw new Error(\`Invalid GeminiOVO bridge entry "\${bridgeEntry}": missing runBridgeCli export.\`);
  }
  return mod.runBridgeCli({ env });
}

const isMain = resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url);
if (isMain) {
  launchPortableBridge().catch((err) => {
    console.error('[gemini-ovo-bridge] FAILED:', err?.message ?? String(err));
    process.exitCode = 1;
  });
}
`;
}

export const STATIC_PLUGIN_FILES = Object.freeze([
  'plugin.json',
  'rules/AGENTS.md',
  'skills/play-minecraft/SKILL.md',
  'skills/play-minecraft/references/companion.md',
  'skills/play-minecraft/references/persona.md',
  ...API_DOC_FILES.map(name=>'skills/play-minecraft/references/'+name),
]);

function parseArgs(argv) {
  let target = DEFAULT_TARGET_DIR;
  let createProfiles = true;
  let portable = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--target' && argv[i + 1]) target = resolve(argv[++i]);
    else if (argv[i] === '--global') target = GLOBAL_TARGET_DIR;
    else if (argv[i] === '--no-profiles') createProfiles = false;
    else if (argv[i] === '--portable') portable = true;
  }
  return { target, createProfiles, portable };
}

export async function installPlugin({ target = DEFAULT_TARGET_DIR, createProfiles = true, profilesPath, portable = false, daemonHost, daemonPort } = {}) {
  if (!isSupportedNodeVersion()) throw new Error(`Node.js ${NODE_RANGE} is required.`);
  const docs = renderApiDocFiles();
  const sourceCheck = verifyPluginDir({ dir: SOURCE_PLUGIN_DIR, installed: false, docs });
  if (!sourceCheck.ok) {
    throw new Error('Source plugin failed verification:\n' + sourceCheck.errors.join('\n'));
  }

  const targetDir = resolve(target);
  for (const rel of STATIC_PLUGIN_FILES) {
    const srcFile = resolve(SOURCE_PLUGIN_DIR, rel);
    const dstFile = resolve(targetDir, rel);
    await mkdir(dirname(dstFile), { recursive: true });
    await copyFile(srcFile, dstFile);
  }
  const refsDir = resolve(targetDir, 'skills/play-minecraft/references');
  const allowedRefs = new Set([...API_DOC_FILES, 'companion.md', 'persona.md']);
  const RETIRED_V4_REF_FILES = new Set([
    'build.md', 'combat.md', 'furnace.md', 'harvest.md', 'inventory.md',
    'legacy.md', 'make.md', 'nav.md', 'observe.md', 'social.md', 'survival.md', 'work.md',
  ]);
  for (const name of await readdir(refsDir)) {
    if (RETIRED_V4_REF_FILES.has(name) && !allowedRefs.has(name)) {
      await unlink(resolve(refsDir, name));
    }
  }

  const template = JSON.parse(await readFile(resolve(SOURCE_PLUGIN_DIR, 'mcp_config.json'), 'utf8'));
  const bridgeEntry = resolve(ROOT, 'dist/bridge/cli.js');
  const existingEnv = template?.mcpServers?.['gemini-ovo']?.env ?? {};
  const customProfiles = profilesPath || process.env.GEMINI_OVO_PROFILES_PATH;
  const resolvedEnv = {
    ...existingEnv,
    ...(customProfiles ? { GEMINI_OVO_PROFILES_PATH: resolve(customProfiles) } : {}),
    GEMINI_OVO_DAEMON_HOST: daemonHost ?? existingEnv.GEMINI_OVO_DAEMON_HOST ?? LIMITS.DEFAULT_DAEMON_HOST,
    GEMINI_OVO_DAEMON_PORT: daemonPort !== undefined ? String(daemonPort) : (existingEnv.GEMINI_OVO_DAEMON_PORT ?? String(LIMITS.DEFAULT_DAEMON_PORT)),
  };

  let command = process.execPath;
  let args = [resolve(ROOT, 'bin/gemini-ovo.mjs'), 'bridge'];
  let launcherPath = null;
  if (portable) {
    launcherPath = resolve(targetDir, PORTABLE_LAUNCHER_REL);
    await mkdir(dirname(launcherPath), { recursive: true });
    const relativeRepoRoot = relative(dirname(launcherPath), ROOT).replaceAll('\\', '/');
    await writeFile(launcherPath, renderPortableBridgeLauncher({ relativeRepoRoot }), 'utf8');
    await chmod(launcherPath, 0o755).catch(() => {});
    command = 'node';
    args = [PORTABLE_LAUNCHER_REL];
  }

  const installedMcp = {
    mcpServers: {
      'gemini-ovo': {
        command,
        args,
        env: resolvedEnv,
      },
    },
  };
  const configFile = resolve(targetDir, 'mcp_config.json');
  const configText = JSON.stringify(installedMcp, null, 2) + '\n';
  if (existsSync(configFile) && await readFile(configFile, 'utf8') !== configText) {
    await copyFile(configFile, configFile + '.bak');
  }
  await writeFile(configFile, configText, 'utf8');

  let profiles = null;
  if (createProfiles) {
    profiles = await loadProfiles({ ...(profilesPath ? { path: profilesPath } : {}), createIfMissing: true });
  }

  const check = verifyPluginDir({ dir: targetDir, installed: true, portable, docs });
  if (!check.ok) {
    throw new Error('Installed plugin failed verification:\n' + check.errors.join('\n'));
  }
  return {
    targetDir,
    bridgeEntry,
    nodePath: command,
    command,
    args,
    portable,
    ...(launcherPath ? { launcherPath } : {}),
    profilesPath: profiles?.path ?? null,
  };
}

const isMain = resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url);
if (isMain) {
  const opts = parseArgs(process.argv.slice(2));
  installPlugin(opts)
    .then((res) => {
      console.log(`[install-plugin] Installed plugin to ${res.targetDir}${res.portable ? ' (portable mode)' : ''}`);
      console.log(`[install-plugin] MCP bridge command: "${res.command}" ${res.args.map(arg => JSON.stringify(arg)).join(' ')}`);
      if (res.profilesPath) {
        console.log(`[install-plugin] Profiles ready at ${res.profilesPath}`);
      }
    })
    .catch((err) => {
      console.error('[install-plugin] FAILED:', err.message);
      process.exitCode = 1;
    });
}
