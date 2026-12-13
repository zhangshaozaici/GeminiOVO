import { readFileSync, existsSync, statSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { API_DOC_FILES, renderApiDocFiles } from './gen-api-docs.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_PLUGIN_DIR = resolve(ROOT, 'plugin');
const MIN_PORTABLE_NODE_VERSION = '22.13.0';

export function verifyPluginDir({ dir = DEFAULT_PLUGIN_DIR, installed = false, portable = false, docs = renderApiDocFiles() } = {}) {
  const pluginDir = resolve(dir);
  const checkInstalled = Boolean(installed || portable);
  const errors = [];

  const checkExists = (relPath) => {
    const full = resolve(pluginDir, relPath);
    if (!existsSync(full)) {
      errors.push(`Missing required plugin file: ${relPath}`);
      return null;
    }
    return full;
  };

  const manifestPath = checkExists('plugin.json');
  if (manifestPath) {
    try {
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
      if (!manifest.name || !/^[a-z0-9-]+$/.test(manifest.name)) {
        errors.push('plugin.json "name" must be lowercase kebab-case.');
      }
      if (!manifest.description || typeof manifest.description !== 'string') {
        errors.push('plugin.json requires a non-empty string "description".');
      }
      if (manifest.suggestedPrompts && (!Array.isArray(manifest.suggestedPrompts) || manifest.suggestedPrompts.length > 3)) {
        errors.push('plugin.json "suggestedPrompts" should be an array of at most 3 prompts.');
      }
    } catch (err) {
      errors.push(`Invalid JSON in plugin.json: ${err.message}`);
    }
  }

  const mcpPath = checkExists('mcp_config.json');
  if (mcpPath) {
    try {
      const mcp = JSON.parse(readFileSync(mcpPath, 'utf8'));
      const entry = mcp?.mcpServers?.['gemini-ovo'];
      if (!entry || typeof entry.command !== 'string' || !Array.isArray(entry.args) || entry.args.length === 0) {
        errors.push('mcp_config.json must define mcpServers["gemini-ovo"] with command and args.');
      } else if (checkInstalled && portable) {
        if (entry.command !== 'node') {
          errors.push(`Portable installed mcp_config.json command must be "node": ${entry.command}`);
        }
        const rawLauncher = entry.args[0];
        if (typeof rawLauncher !== 'string' || !rawLauncher.trim() || isAbsolute(rawLauncher)) {
          errors.push(`Portable installed mcp_config.json args[0] must be a relative launcher path inside the plugin directory: ${rawLauncher}`);
        } else {
          const launcherFull = resolve(pluginDir, rawLauncher);
          const relFromPlugin = relative(pluginDir, launcherFull);
          const insidePlugin = relFromPlugin !== '' && !relFromPlugin.startsWith('..') && !isAbsolute(relFromPlugin);
          if (!insidePlugin || !existsSync(launcherFull) || !statSync(launcherFull).isFile()) {
            errors.push(`Portable installed mcp_config.json args[0] must point to an existing launcher file inside the plugin directory: ${rawLauncher}`);
          } else {
            const launcherText = readFileSync(launcherFull, 'utf8');
            if (!launcherText.includes('process.versions.node') || !launcherText.includes(MIN_PORTABLE_NODE_VERSION)) {
              errors.push(`Portable launcher "${rawLauncher}" must enforce Node.js >= ${MIN_PORTABLE_NODE_VERSION} via process.versions.node.`);
            }
          }
        }
      } else if (checkInstalled) {
        if (!isAbsolute(entry.command) || !existsSync(entry.command)) {
          errors.push(`Installed mcp_config.json command must be an existing absolute path: ${entry.command}`);
        }
        if (!isAbsolute(entry.args[0]) || !existsSync(entry.args[0])) {
          errors.push(`Installed mcp_config.json args[0] must be an existing absolute path: ${entry.args[0]}`);
        }
      }
    } catch (err) {
      errors.push(`Invalid JSON in mcp_config.json: ${err.message}`);
    }
  }

  const rulesPath = checkExists('rules/AGENTS.md');
  if (rulesPath) {
    const size = statSync(rulesPath).size;
    if (size > 4096) {
      errors.push(`rules/AGENTS.md is ${size} bytes (> 4096 bytes always-on budget).`);
    }
    const text = readFileSync(rulesPath, 'utf8');
    if (text.startsWith('---')) {
      errors.push('rules/AGENTS.md must be plain markdown without YAML frontmatter.');
    }
  }

  const skillPath = checkExists('skills/play-minecraft/SKILL.md');
  const companionPath = checkExists('skills/play-minecraft/references/companion.md');
  const personaPath = checkExists('skills/play-minecraft/references/persona.md');
  if (personaPath && (statSync(personaPath).size > 4096 || !readFileSync(personaPath, 'utf8').trim())) {
    errors.push('persona.md must contain a non-empty in-game persona of at most 4096 bytes.');
  }
  if (companionPath && statSync(companionPath).size > 2048) {
    errors.push(`skills/play-minecraft/references/companion.md exceeds 2048 bytes budget.`);
  }
  if (skillPath) {
    const skillText = readFileSync(skillPath, 'utf8');
    if (!/^---\r?\n[\s\S]*?name:\s*play-minecraft[\s\S]*?---/.test(skillText)) {
      errors.push('skills/play-minecraft/SKILL.md must declare YAML frontmatter with name: play-minecraft.');
    }
    if (!skillText.includes('](references/companion.md)')) errors.push('play-minecraft must link to references/companion.md.');
    if (!skillText.includes('](references/playbooks-index.md)')) errors.push('play-minecraft must link to references/playbooks-index.md.');
  }

  for (const name of API_DOC_FILES) {
    const path = checkExists('skills/play-minecraft/references/'+name);
    if (path && readFileSync(path,'utf8').replace(/\r\n/g,'\n') !== docs[name])
      errors.push(name+' drifted from src/contracts/. Run npm run gen:api.');
    if (path && name === 'playbooks-index.md' && statSync(path).size > 4096) {
      errors.push(`skills/play-minecraft/references/${name} exceeds 4096 bytes progressive budget.`);
    }
    if (path && name === 'api-index.md' && statSync(path).size > 12288) {
      errors.push(`skills/play-minecraft/references/${name} exceeds 12288 bytes budget.`);
    }
  }

  return { ok: errors.length === 0, errors, dir: pluginDir };
}

function parseCliArgs(argv) {
  let dir = DEFAULT_PLUGIN_DIR;
  let installed = false;
  let portable = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--dir' && argv[i + 1]) dir = argv[++i];
    else if (argv[i] === '--installed') installed = true;
    else if (argv[i] === '--portable') {
      portable = true;
      installed = true;
    }
  }
  return { dir, installed, portable };
}

const isMain = resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url);
if (isMain) {
  const { ok, errors, dir } = verifyPluginDir(parseCliArgs(process.argv.slice(2)));
  if (!ok) {
    console.error(`[check-plugin] FAILED (${dir}):`);
    for (const e of errors) console.error(`  - ${e}`);
    process.exit(1);
  }
  console.log(`[check-plugin] OK (${dir}): manifest, MCP config, rules budget, skill frontmatter, companion guide, and API reference verified.`);
}
