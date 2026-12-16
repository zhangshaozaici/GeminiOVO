#!/usr/bin/env node
/**
 * Deterministic playbook assembler & manifest generator.
 *
 * 1. Derives zero-import JS playbook/helper files dynamically from PLAYBOOK_ALL_FILES
 *    (no hardcoded file count) and copies them verbatim from src/runner/playbooks/
 *    to dist/runner/playbooks/ so src/dist stay byte-identical.
 * 2. Computes SHA-256 digests and emits deterministic dist/runner/playbooks/manifest.json
 *    recording files, digests, and declarative helper/catalog/budget metadata from
 *    PLAYBOOK_DESCRIPTORS.
 */
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SRC_DIR = resolve(ROOT, 'src/runner/playbooks');
const DIST_DIR = resolve(ROOT, 'dist/runner/playbooks');
const DIST_CONTRACTS_DIR = resolve(ROOT, 'dist/contracts');
const CONTRACTS_INDEX = resolve(DIST_CONTRACTS_DIR, 'index.js');

if (!existsSync(CONTRACTS_INDEX)) {
  throw new Error(`Missing compiled contracts at ${CONTRACTS_INDEX}. Run tsc before copy-playbooks.mjs.`);
}

const {
  PLAYBOOK_ALL_FILES,
  PLAYBOOK_DESCRIPTORS,
  PLAYBOOK_HELPER_REGISTRY,
  PLAYBOOK_IDS,
} = await import(pathToFileURL(CONTRACTS_INDEX).href);

export const ZERO_IMPORT_PLAYBOOK_FILES = PLAYBOOK_ALL_FILES;

function sha256File(filePath) {
  const buf = readFileSync(filePath);
  return {
    sha256: createHash('sha256').update(buf).digest('hex'),
    bytes: buf.length,
  };
}

export function assemblePlaybooks({ distDir = DIST_DIR } = {}) {
  mkdirSync(distDir, { recursive: true });
  const files = Object.create(null);

  for (const file of ZERO_IMPORT_PLAYBOOK_FILES) {
    const srcPath = resolve(SRC_DIR, file);
    const distPath = resolve(distDir, file);
    const srcBuf = readFileSync(srcPath);
    if (!existsSync(distPath) || !readFileSync(distPath).equals(srcBuf)) {
      copyFileSync(srcPath, distPath);
    }
    files[file] = {
      sha256: createHash('sha256').update(srcBuf).digest('hex'),
      bytes: srcBuf.length,
    };
  }

  for (const helper of PLAYBOOK_HELPER_REGISTRY) {
    if (helper.sourceKind !== 'ts') continue;
    const distPath = resolve(DIST_DIR, helper.file);
    if (existsSync(distPath)) {
      files[helper.file] = sha256File(distPath);
    }
  }

  const catalogFiles = [
    ['item-catalog', 'item-catalog.js'],
    ['item-catalog-extra', 'item-catalog-extra.js'],
    ['smelt-catalog', 'smelt-catalog.js'],
    ['craft-catalog', 'craft-catalog.js'],
    ['survival-catalogs', 'survival-catalogs.js'],
    ['block-classes', 'block-classes.js'],
    ['locale-zh', 'locale/zh-CN.js'],
  ];
  const catalogs = Object.create(null);
  for (const [id, rel] of catalogFiles) {
    const distPath = resolve(DIST_CONTRACTS_DIR, rel);
    if (existsSync(distPath)) {
      catalogs[id] = { file: rel, ...sha256File(distPath) };
    }
  }

  const sortedFileEntries = Object.fromEntries(
    Object.keys(files).sort().map((k) => [k, files[k]])
  );
  const playbooks = Object.fromEntries(
    [...PLAYBOOK_IDS].sort().map((id) => {
      const desc = PLAYBOOK_DESCRIPTORS[id];
      const file = `${id}.js`;
      return [
        id,
        {
          id: desc.id,
          category: desc.category,
          file,
          sha256: files[file]?.sha256 ?? null,
          bytes: files[file]?.bytes ?? 0,
          helpers: [...desc.helpers],
          catalogs: [...desc.catalogs],
          locale: desc.locale,
          composes: [...desc.composes],
          budgetBytes: desc.budgetBytes,
          accounting: { ...desc.accounting },
          localeKeys: [...desc.localeKeys],
        },
      ];
    })
  );

  const manifest = {
    version: 1,
    files: sortedFileEntries,
    catalogs,
    playbooks,
  };
  const manifestPath = resolve(distDir, 'manifest.json');
  const rendered = `${JSON.stringify(manifest, null, 2)}\n`;
  if (!existsSync(manifestPath) || readFileSync(manifestPath, 'utf8') !== rendered) {
    writeFileSync(manifestPath, rendered, 'utf8');
  }
  return manifest;
}

const isMain = resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url);
if (isMain) {
  assemblePlaybooks();
}
