#!/usr/bin/env node
/**
 * Copies the 14 zero-import sandbox playbook & helper JS files verbatim from
 * src/runner/playbooks/ to dist/runner/playbooks/ without altering a single byte.
 */
import { copyFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SRC_DIR = resolve(ROOT, 'src/runner/playbooks');
const DIST_DIR = resolve(ROOT, 'dist/runner/playbooks');

export const ZERO_IMPORT_PLAYBOOK_FILES = Object.freeze([
  'box-helpers.js',
  'container-helpers.js',
  'core-helpers.js',
  'craft-helpers.js',
  'gather.js',
  'helpers.js',
  'mining-helpers.js',
  'place.js',
  'produce.js',
  'survey.js',
  'sustain.js',
  'tend.js',
  'transfer.js',
  'travel.js',
]);

mkdirSync(DIST_DIR, { recursive: true });
for (const file of ZERO_IMPORT_PLAYBOOK_FILES) {
  copyFileSync(resolve(SRC_DIR, file), resolve(DIST_DIR, file));
}
