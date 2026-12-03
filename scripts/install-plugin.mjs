import { existsSync } from 'node:fs';
import { copyFile, mkdir, readdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { API_DOC_FILES, renderApiDocFiles } from './gen-api-docs.mjs';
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

const STATIC_PLUGIN_FILES = [
  'plugin.json',
  'rules/AGENTS.md',
  'skills/play-minecraft/SKILL.md',
  'skills/play-minecraft/references/companion.md',
  ...API_DOC_FILES.map(name=>'skills/play-minecraft/references/'+name),
];

function parseArgs(argv) {
  let target = DEFAULT_TARGET_DIR;
  let createProfiles = true;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--target' && argv[i + 1]) target = resolve(argv[++i]);
    else if (argv[i] === '--global') target = GLOBAL_TARGET_DIR;
    else if (argv[i] === '--no-profiles') createProfiles = false;
  }
  return { target, createProfiles };
}

export async function installPlugin({ target = DEFAULT_TARGET_DIR, createProfiles = true, profilesPath } = {}) {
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
  const allowedRefs = new Set([...API_DOC_FILES, 'companion.md']);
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
  const installedMcp = {
    mcpServers: {
      'gemini-ovo': {
        command: process.execPath,
        args: [bridgeEntry],
        env: {
          ...existingEnv,
          GEMINI_OVO_DAEMON_HOST: existingEnv.GEMINI_OVO_DAEMON_HOST ?? LIMITS.DEFAULT_DAEMON_HOST,
          GEMINI_OVO_DAEMON_PORT: existingEnv.GEMINI_OVO_DAEMON_PORT ?? String(LIMITS.DEFAULT_DAEMON_PORT),
        },
      },
    },
  };
  await writeFile(resolve(targetDir, 'mcp_config.json'), JSON.stringify(installedMcp, null, 2) + '\n', 'utf8');

  let profiles = null;
  if (createProfiles) {
    profiles = await loadProfiles({ ...(profilesPath ? { path: profilesPath } : {}), createIfMissing: true });
  }

  const check = verifyPluginDir({ dir: targetDir, installed: true, docs });
  if (!check.ok) {
    throw new Error('Installed plugin failed verification:\n' + check.errors.join('\n'));
  }
  return { targetDir, bridgeEntry, nodePath: process.execPath, profilesPath: profiles?.path ?? null };
}

const isMain = resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url);
if (isMain) {
  const opts = parseArgs(process.argv.slice(2));
  installPlugin(opts)
    .then((res) => {
      console.log(`[install-plugin] Installed plugin to ${res.targetDir}`);
      console.log(`[install-plugin] MCP bridge command: "${res.nodePath}" "${res.bridgeEntry}"`);
      if (res.profilesPath) {
        console.log(`[install-plugin] Profiles ready at ${res.profilesPath}`);
      }
    })
    .catch((err) => {
      console.error('[install-plugin] FAILED:', err.message);
      process.exitCode = 1;
    });
}
