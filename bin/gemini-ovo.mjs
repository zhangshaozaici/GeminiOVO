#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isSupportedNodeVersion, NODE_RANGE, VERSION } from './runtime.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
if (!isSupportedNodeVersion()) {
  console.error(`[gemini-ovo] Unsupported Node.js v${process.versions.node}. Required: ${NODE_RANGE}. Use a current Node.js 24 release.`);
  process.exit(1);
}

function printHelp() {
  console.log(`GeminiOVO v${VERSION} — Local MCP Minecraft Java 1.20.1 Survival Companion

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
    console.log(VERSION);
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
