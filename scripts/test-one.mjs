#!/usr/bin/env node
/**
 * Builds incrementally (`npm run build`) then runs `node --test <args...>`.
 * Prevents stale dist/ false-greens when editing TypeScript sources.
 */
import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
if (args.length === 0) {
  console.error('Usage: npm run test:one -- <test-file...>');
  process.exit(1);
}

const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const build = spawnSync(npmCmd, ['run', 'build'], { cwd: ROOT, stdio: 'inherit', shell: process.platform === 'win32' });
if (build.status !== 0) {
  process.exit(build.status ?? 1);
}

const test = spawnSync(process.execPath, ['--test', ...args], { cwd: ROOT, stdio: 'inherit' });
process.exit(test.status ?? 1);
