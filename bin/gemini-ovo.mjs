#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const MIN_NODE = [22, 13, 0];
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function isSupportedNode(version = process.versions.node) {
  const parts = String(version ?? '').split('.').map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if ((parts[i] ?? 0) > MIN_NODE[i]) return true;
    if ((parts[i] ?? 0) < MIN_NODE[i]) return false;
  }
  return true;
}

if (!isSupportedNode()) {
  console.error(
    `[gemini-ovo] Node.js >= ${MIN_NODE.join('.')} is required (current: v${process.versions.node}).`,
  );
  process.exit(1);
}

function readPackageVersion() {
  try {
    const pkg = JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8'));
    return typeof pkg.version === 'string' ? pkg.version : '1.0.0';
  } catch {
    return '1.0.0';
  }
}

function printHelp() {
  const version = readPackageVersion();
  console.log(`GeminiOVO v${version} — Local MCP Minecraft Java 1.20.1 Survival Companion

Usage:
  gemini-ovo <command> [options]

Commands:
  setup           Configure ~/.gemini-ovo/profiles.json and MCP client integration
  doctor          Verify Node, build outputs, profiles, daemon health, and MC 1.20.1 LAN
  bridge          Start the Stdio MCP Bridge (used by MCP clients)
  daemon          Start the persistent local Bot Daemon directly
  install-plugin  Install the Antigravity plugin (supports --global / --portable)
  logs            Inspect Daemon flight-recorder logs (--tail / --errors / --job)
  metrics         Print live session metrics summary

Examples:
  gemini-ovo setup --owner YourMCName --client claude-code --apply
  gemini-ovo setup --client codex --print
  gemini-ovo doctor
`);
}

async function run() {
  const [cmd = '--help', ...rest] = process.argv.slice(2);
  if (cmd === '--help' || cmd === '-h' || cmd === 'help') {
    printHelp();
    return;
  }
  if (cmd === '--version' || cmd === '-v' || cmd === 'version') {
    console.log(readPackageVersion());
    return;
  }
  if (cmd === 'setup') {
    const mod = await import(pathToFileURL(resolve(ROOT, 'scripts/setup-agent.mjs')).href);
    await mod.runSetupCli(rest);
    return;
  }
  if (cmd === 'doctor') {
    const mod = await import(pathToFileURL(resolve(ROOT, 'scripts/doctor.mjs')).href);
    await mod.runDoctorCli(rest);
    return;
  }
  if (cmd === 'bridge') {
    const entry = resolve(ROOT, 'dist/bridge/cli.js');
    if (!existsSync(entry)) {
      throw new Error(`Missing build output (${entry}). Run "npm run build" first.`);
    }
    const mod = await import(pathToFileURL(entry).href);
    await mod.runBridgeCli({ env: process.env });
    return;
  }
  if (cmd === 'daemon') {
    const entry = resolve(ROOT, 'dist/daemon/cli.js');
    if (!existsSync(entry)) {
      throw new Error(`Missing build output (${entry}). Run "npm run build" first.`);
    }
    await import(pathToFileURL(entry).href);
    return;
  }
  if (cmd === 'install-plugin' || cmd === 'logs' || cmd === 'metrics') {
    const scriptMap = {
      'install-plugin': 'scripts/install-plugin.mjs',
      logs: 'scripts/logs-inspect.mjs',
      metrics: 'scripts/metrics-report.mjs',
    };
    const scriptPath = resolve(ROOT, scriptMap[cmd]);
    process.argv = [process.argv[0], scriptPath, ...rest];
    await import(pathToFileURL(scriptPath).href);
    return;
  }
  console.error(`[gemini-ovo] Unknown command "${cmd}". Run "gemini-ovo --help" for usage.`);
  process.exitCode = 1;
}

run().catch((err) => {
  console.error('[gemini-ovo] FAILED:', err?.message ?? String(err));
  process.exitCode = 1;
});
