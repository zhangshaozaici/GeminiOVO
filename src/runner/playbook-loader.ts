import * as acorn from 'acorn';
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync, type Stats } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative, resolve, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ContractError,
  ERROR_CODES as E,
  PLAYBOOK_DESCRIPTORS,
  PLAYBOOK_HELPER_REGISTRY,
  PLAYBOOK_IDS as BUILTIN_PLAYBOOK_IDS,
  WRITE_CAPABILITY_IDS,
  classifyReceipt,
  type PlaybookCatalogId,
  type PlaybookHelperId,
  type PlaybookId,
} from '../contracts/index.js';

export { BUILTIN_PLAYBOOK_IDS };
export const PLAYBOOK_RUNTIME_VERSION = 1;
export const DEFAULT_OVERRIDE_DIR = join(homedir(), '.gemini-ovo', 'playbooks');

export interface PlaybookOverrideDetail {
  name: string;
  path: string;
  sha256: string;
}

export function resolveEffectiveOverrideDir(
  overrideDir?: string | null,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  if (overrideDir !== undefined) {
    return typeof overrideDir === 'string' && overrideDir.length > 0 ? overrideDir : null;
  }
  return env.GEMINI_OVO_ENABLE_PLAYBOOK_OVERRIDES === '1' ? DEFAULT_OVERRIDE_DIR : null;
}

export function assertSafeOverrideStat(
  st: { mode: number; uid: number },
  moduleId: string,
  {
    platform = process.platform,
    getuid = typeof process.getuid === 'function' ? () => process.getuid!() : null,
  }: { platform?: string; getuid?: (() => number) | null } = {},
): void {
  if (platform === 'win32') return;
  if ((st.mode & 0o022) !== 0) {
    throw new ContractError(
      E.BAD_ARGUMENT,
      `Unsafe override permissions for "${moduleId}": file must not be group/world writable.`,
    );
  }
  if (getuid) {
    const currentUid = getuid();
    if (st.uid !== currentUid && st.uid !== 0) {
      throw new ContractError(
        E.BAD_ARGUMENT,
        `Unsafe override ownership for "${moduleId}": file uid ${st.uid} does not match current uid ${currentUid}.`,
      );
    }
  }
}

const BUILTIN_DIR = fileURLToPath(new URL('./playbooks', import.meta.url));
const CATALOG_PATHS: Readonly<Record<string, string>> = Object.freeze({
  'item-catalog': fileURLToPath(new URL('../contracts/item-catalog.js', import.meta.url)),
  'item-catalog-extra': fileURLToPath(new URL('../contracts/item-catalog-extra.js', import.meta.url)),
  'smelt-catalog': fileURLToPath(new URL('../contracts/smelt-catalog.js', import.meta.url)),
  'craft-catalog': fileURLToPath(new URL('../contracts/craft-catalog.js', import.meta.url)),
  'survival-catalogs': fileURLToPath(new URL('../contracts/survival-catalogs.js', import.meta.url)),
  'block-classes': fileURLToPath(new URL('../contracts/block-classes.js', import.meta.url)),
  'locale-zh': fileURLToPath(new URL('../contracts/locale/zh-CN.js', import.meta.url)),
});
const OPTIONAL_CATALOG_GLOBALS: readonly (readonly [string, PlaybookCatalogId])[] = Object.freeze([
  ['__CRAFT_CATALOG', 'craft-catalog'],
  ['__SURVIVAL_CATALOGS', 'survival-catalogs'],
  ['__BLOCK_CLASSES', 'block-classes'],
]);
const OPTIONAL_HELPER_GLOBALS: readonly (readonly [string, PlaybookHelperId])[] = Object.freeze(
  PLAYBOOK_HELPER_REGISTRY
    .filter((h): h is (typeof PLAYBOOK_HELPER_REGISTRY)[number] & { readonly id: PlaybookHelperId; readonly globalKey: string } =>
      h.globalKey !== null && h.id !== 'core-helpers' && h.id !== 'helpers'
    )
    .map((h) => [h.globalKey, h.id] as const)
);
const PLAYBOOK_ALLOWLIST = new Set(BUILTIN_PLAYBOOK_IDS);
export const COMPOSING_BUILTIN_PLAYBOOKS: ReadonlySet<string> = Object.freeze(
  new Set(BUILTIN_PLAYBOOK_IDS.filter((id) => PLAYBOOK_DESCRIPTORS[id as PlaybookId].composes.length > 0))
);
export const NON_COMPOSING_BUILTIN_PLAYBOOKS: ReadonlySet<string> = Object.freeze(
  new Set(BUILTIN_PLAYBOOK_IDS.filter((id) => !COMPOSING_BUILTIN_PLAYBOOKS.has(id)))
);
const VALID_MODULE_ID_RE = /^[a-z][a-z0-9_]{0,31}$/;

export interface OverrideCompositionInfo {
  readonly staticCalls: readonly PlaybookId[];
  readonly hasDynamicRun: boolean;
  readonly usesLocale: boolean;
  readonly extraCatalogs: readonly PlaybookCatalogId[];
  readonly extraHelpers: readonly PlaybookHelperId[];
}

interface OverrideDirCacheEntry {
  realDir: string;
  mtimeMs: number;
  ctimeMs: number;
  size: number;
  dev: number;
  ino: number;
  cachedAt: number;
  dirStat: Stats;
  presentFiles: Set<string>;
}

interface OverrideCacheEntry {
  realpath: string;
  mtimeMs: number;
  size: number;
  hash: string;
  iife: string | null;
  err: Error | null;
  composition: OverrideCompositionInfo | null;
}

interface OverrideModuleResult {
  present: boolean;
  iife: string | null;
  err: Error | null;
  sig: string;
  path: string | null;
  sha256: string | null;
  composition: OverrideCompositionInfo | null;
}

interface PreloadCacheEntry {
  preloadCode: string;
  preloadHash: string;
  preloadTrusted: boolean;
  mode: 'single' | 'composed' | 'all';
  includedPlaybooks: readonly string[];
  overridesApplied: readonly string[];
  overrideDetails: readonly PlaybookOverrideDetail[];
  overrideErrors: Readonly<Record<string, string>> | null;
}

interface AstNode {
  type: string;
  start?: number;
  end?: number;
  name?: string;
  computed?: boolean;
  operator?: string;
  meta?: { name?: string };
  properties?: AstNode[];
  elements?: Array<AstNode | null>;
  argument?: AstNode;
  value?: unknown;
  left?: AstNode;
  [key: string]: unknown;
}

interface TextReplacement {
  start: number;
  end: number;
  text: string;
}

const MAX_OVERRIDE_BYTES = 256 * 1024;
const MAX_OVERRIDE_CACHE_ENTRIES = 256;
const MAX_OVERRIDE_DIR_CACHE_ENTRIES = 16;
const MAX_PRELOAD_CACHE_ENTRIES = 64;
const BUILTIN_COMPILED_CACHE = new Map<string, string>();
const OVERRIDE_DIR_CACHE = new Map<string, OverrideDirCacheEntry>();
const OVERRIDE_CACHE = new Map<string, OverrideCacheEntry>();
const PRELOAD_CODE_CACHE = new Map<string, PreloadCacheEntry>();
const TOKEN_DELIMITERS = new Set(['(', ')', '[', ']', '{', '}', ',', ';', ':']);
const WORD_TOKENS = new Set(['name', 'privateId', 'num']);
const wordToken = ({ type }: acorn.Token) => Boolean(type.keyword || WORD_TOKENS.has(type.label));

function canRemoveTokenSpace(left: acorn.Token, right: acorn.Token): boolean {
  const a = left.type.label, b = right.type.label;
  if (TOKEN_DELIMITERS.has(a) || TOKEN_DELIMITERS.has(b) || a === 'string' || b === 'string') return true;
  // Keep regex flags, numeric dots, and neighbouring operators distinct.
  if (a === 'regexp' || b === 'regexp' || (a === 'num' && (b === '.' || b === '...')) ||
      (a === '.' && b === 'num')) return false;
  return wordToken(left) !== wordToken(right);
}
const CACHE_STATS = {
  builtinCompiles: 0,
  overrideCompiles: 0,
  preloadHits: 0,
  preloadMisses: 0,
};

export function getPlaybookCacheStats() {
  return {
    builtinSize: BUILTIN_COMPILED_CACHE.size,
    overrideSize: OVERRIDE_CACHE.size,
    preloadSize: PRELOAD_CODE_CACHE.size,
    ...CACHE_STATS,
  };
}

function getBuiltinCompiled(id: string): string {
  const cached = BUILTIN_COMPILED_CACHE.get(id);
  if (cached !== undefined) {
    return cached;
  }
  const src = id === 'protocol'
    ? `export ${classifyReceipt.toString()}`
    : readFileSync(
        Object.hasOwn(CATALOG_PATHS, id) ? CATALOG_PATHS[id] : join(BUILTIN_DIR, `${id}.js`),
        'utf8'
      );
  const iife = compileSingleFileEsm(src, id, { compactLayout: true });
  CACHE_STATS.builtinCompiles++;
  BUILTIN_COMPILED_CACHE.set(id, iife);
  return iife;
}

export function validatePlaybookId(id: unknown): string {
  if (typeof id !== 'string' || !VALID_MODULE_ID_RE.test(id) || !PLAYBOOK_ALLOWLIST.has(id)) {
    throw new ContractError(E.BAD_ARGUMENT, `Unknown or disallowed playbook "${String(id)}".`, {
      hint: `Allowed playbooks: ${BUILTIN_PLAYBOOK_IDS.join(', ')}`,
    });
  }
  return id;
}

function getErrnoCode(err: unknown): string | undefined {
  return err && typeof err === 'object' && typeof (err as NodeJS.ErrnoException).code === 'string'
    ? (err as NodeJS.ErrnoException).code
    : undefined;
}

function scanOverrideDir(overrideDir: string | null): { realDir: string | null; dirStat: Stats | null; presentFiles: Set<string> | null } {
  if (!overrideDir || typeof overrideDir !== 'string') return { realDir: null, dirStat: null, presentFiles: null };
  let realDir: string;
  let dirStat: Stats;
  try {
    realDir = realpathSync(overrideDir);
    dirStat = statSync(realDir);
  } catch (err: unknown) {
    const code = getErrnoCode(err);
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      OVERRIDE_DIR_CACHE.delete(overrideDir);
      return { realDir: null, dirStat: null, presentFiles: null };
    }
    throw err;
  }
  if (!dirStat.isDirectory()) {
    OVERRIDE_DIR_CACHE.delete(overrideDir);
    return { realDir: null, dirStat: null, presentFiles: null };
  }
  const now = Date.now();
  const cachedDir = OVERRIDE_DIR_CACHE.get(overrideDir);
  if (
    cachedDir &&
    cachedDir.realDir === realDir &&
    cachedDir.mtimeMs === dirStat.mtimeMs &&
    cachedDir.ctimeMs === dirStat.ctimeMs &&
    cachedDir.size === dirStat.size &&
    cachedDir.dev === dirStat.dev &&
    cachedDir.ino === dirStat.ino &&
    now - dirStat.mtimeMs >= 50 &&
    now - dirStat.ctimeMs >= 50 &&
    now - cachedDir.cachedAt >= 50
  ) {
    OVERRIDE_DIR_CACHE.delete(overrideDir);
    OVERRIDE_DIR_CACHE.set(overrideDir, cachedDir);
    return { realDir: cachedDir.realDir, dirStat: cachedDir.dirStat, presentFiles: cachedDir.presentFiles };
  }
  let names: string[];
  try {
    names = readdirSync(realDir);
  } catch (err: unknown) {
    const code = getErrnoCode(err);
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      OVERRIDE_DIR_CACHE.delete(overrideDir);
      return { realDir: null, dirStat: null, presentFiles: null };
    }
    throw err;
  }
  const presentFiles = new Set(
    process.platform === 'win32' ? names.map((n) => n.toLowerCase()) : names
  );
  if (OVERRIDE_DIR_CACHE.size >= MAX_OVERRIDE_DIR_CACHE_ENTRIES && !OVERRIDE_DIR_CACHE.has(overrideDir)) {
    const oldestKey = OVERRIDE_DIR_CACHE.keys().next().value;
    if (oldestKey !== undefined) OVERRIDE_DIR_CACHE.delete(oldestKey);
  }
  OVERRIDE_DIR_CACHE.set(overrideDir, {
    realDir,
    mtimeMs: dirStat.mtimeMs,
    ctimeMs: dirStat.ctimeMs,
    size: dirStat.size,
    dev: dirStat.dev,
    ino: dirStat.ino,
    cachedAt: now,
    dirStat,
    presentFiles,
  });
  return { realDir, dirStat, presentFiles };
}

function isContainedInDir(realDir: string, targetPath: string): boolean {
  const rel = relative(realDir, targetPath);
  return Boolean(rel && !rel.startsWith('..') && !isAbsolute(rel));
}

function readBoundedFd(fd: number, maxBytes: number, moduleId: string): Buffer {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  const chunkBuf = Buffer.allocUnsafe(16 * 1024);
  while (true) {
    const remaining = maxBytes + 1 - totalBytes;
    const toRead = Math.min(chunkBuf.length, remaining);
    const bytesRead = readSync(fd, chunkBuf, 0, toRead, null);
    if (bytesRead === 0) break;
    totalBytes += bytesRead;
    if (totalBytes > maxBytes) {
      throw new ContractError(
        E.BAD_ARGUMENT,
        `Override "${moduleId}" exceeds max size of ${maxBytes} bytes (${totalBytes}+ bytes).`
      );
    }
    chunks.push(Buffer.from(chunkBuf.subarray(0, bytesRead)));
  }
  if (chunks.length === 0) return Buffer.alloc(0);
  return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, totalBytes);
}

function resolveSafeOverrideStat(realOverrideDir: string, moduleId: string, expectedDirStat: Stats | null = null) {
  if (typeof moduleId !== 'string' || !VALID_MODULE_ID_RE.test(moduleId)) {
    throw new ContractError(E.BAD_ARGUMENT, `Invalid playbook module name "${String(moduleId)}".`);
  }
  if (moduleId !== 'helpers' && !PLAYBOOK_ALLOWLIST.has(moduleId)) {
    throw new ContractError(E.BAD_ARGUMENT, `Disallowed playbook override "${moduleId}".`);
  }
  let preRealDir: string;
  let preDirStat: Stats;
  try {
    preRealDir = realpathSync(realOverrideDir);
    preDirStat = statSync(realOverrideDir);
  } catch (err: unknown) {
    const code = getErrnoCode(err);
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw err;
  }
  if (
    preRealDir !== realOverrideDir ||
    !preDirStat.isDirectory() ||
    (expectedDirStat && (preDirStat.dev !== expectedDirStat.dev || preDirStat.ino !== expectedDirStat.ino))
  ) {
    throw new ContractError(E.BAD_ARGUMENT, `Unsafe override directory swap detected for "${moduleId}".`);
  }
  const candidate = resolve(realOverrideDir, `${moduleId}.js`);
  const lexRel = relative(realOverrideDir, candidate);
  if (!lexRel || lexRel.startsWith('..') || isAbsolute(lexRel) || lexRel !== `${moduleId}.js`) {
    throw new ContractError(E.BAD_ARGUMENT, `Unsafe override path for "${moduleId}".`);
  }
  let realTarget: string;
  try {
    realTarget = realpathSync(candidate);
  } catch (err: unknown) {
    const code = getErrnoCode(err);
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    throw err;
  }
  if (!isContainedInDir(realOverrideDir, realTarget)) {
    throw new ContractError(E.BAD_ARGUMENT, `Unsafe override symlink/path for "${moduleId}".`);
  }
  let fd = -1;
  let st: Stats;
  let buf: Buffer;
  try {
    // Node node:fs lacks openat(dirfd); O_NOFOLLOW blocks symlink follow atomically on POSIX (0 on Windows).
    fd = openSync(candidate, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    st = fstatSync(fd);
    if (!st.isFile()) {
      throw new ContractError(E.BAD_ARGUMENT, `Override target for "${moduleId}" must be a regular file.`);
    }
    assertSafeOverrideStat(st, moduleId);
    if (st.size > MAX_OVERRIDE_BYTES) {
      throw new ContractError(E.BAD_ARGUMENT, `Override "${moduleId}" exceeds max size of ${MAX_OVERRIDE_BYTES} bytes (${st.size} bytes).`);
    }
    const postRealDir = realpathSync(realOverrideDir);
    const postDirStat = statSync(realOverrideDir);
    if (
      postRealDir !== realOverrideDir ||
      !postDirStat.isDirectory() ||
      postDirStat.dev !== preDirStat.dev ||
      postDirStat.ino !== preDirStat.ino
    ) {
      throw new ContractError(E.BAD_ARGUMENT, `Unsafe override directory swap detected for "${moduleId}".`);
    }
    const postRealTarget = realpathSync(candidate);
    if (postRealTarget !== realTarget || !isContainedInDir(realOverrideDir, postRealTarget)) {
      throw new ContractError(E.BAD_ARGUMENT, `Unsafe override symlink/path swap detected for "${moduleId}".`);
    }
    const lst = lstatSync(postRealTarget);
    if (!lst.isFile() || st.dev !== lst.dev || st.ino !== lst.ino) {
      throw new ContractError(E.BAD_ARGUMENT, `Unsafe override swap detected for "${moduleId}".`);
    }
    buf = readBoundedFd(fd, MAX_OVERRIDE_BYTES, moduleId);
  } catch (err: unknown) {
    const code = getErrnoCode(err);
    if (code === 'ENOENT' || code === 'ENOTDIR') return null;
    if (code === 'ELOOP') {
      throw new ContractError(E.BAD_ARGUMENT, `Unsafe override symlink detected for "${moduleId}".`);
    }
    throw err;
  } finally {
    if (fd !== -1) {
      try { closeSync(fd); } catch { /* ignore: best-effort fd cleanup in finally */ }
    }
  }
  const hash = createHash('sha256').update(buf).digest('hex');
  return { realpath: realTarget, mtimeMs: st.mtimeMs, size: buf.length, hash, buf };
}

const LOCALE_SYMBOLS = new Set(['__LOCALE_ZH', 'formatItemZh', 'ITEM_ZH_LABELS']);
const SMELT_SYMBOLS = new Set(['SMELT_COMPATIBILITY', 'SMELT_OUTPUT_FOR_INPUT', 'KNOWN_SMELT_OUTPUTS', 'smeltCategoryFor', 'compatibleFurnacesFor', 'expectedSmeltOutputFor']);
const EXTRA_CATALOG_SYMBOLS = new Set(['BLOCK_MATCH_GROUPS', 'resolveBlockMatchNames', 'HARVEST_PRODUCT_MAP', 'resolveHarvestProducts', 'DISPLAY_FAMILY_MAP']);
const SURVIVAL_CATALOG_SYMBOLS = new Set(['__SURVIVAL_CATALOGS', 'BULK_JUNK_ITEMS', 'PREFERRED_FUELS', 'CROP_CATALOG', 'SEED_TO_CROP', 'LIVING_CROP_MATURE_AGE', 'CROP_HARVEST_SOURCES', 'CROP_HARVEST_RESULTS']);
const BOX_HELPER_SYMBOLS = new Set(['__BOX_HELPERS', 'decodeBox', 'dryStances', 'padColumn', 'probeTerrainWaypoint']);
const MINING_HELPER_SYMBOLS = new Set(['__MINING_HELPERS', 'isSafeToBreak', 'findReachableAir', 'findPeelChain', 'quoteWorkSteps', 'isAquaticTarget', 'exposureTier', 'scoreDryFirst', 'roamFrontier']);
const CONTAINER_HELPER_SYMBOLS = new Set(['__CONTAINER_HELPERS', 'STORAGE_WINDOW_FAMILIES', 'isStorageContainerBlock', 'canonicalChestKey', 'windowMatchesFamilies', 'withContainerWindow', 'discoverStorageContainers', 'resolveExactPartnerPos', 'findWindowDestSlot', 'extractWindowMovedCount', 'applyWindowDeltas', 'windowCapacityFor', 'containerSummary']);
const CRAFT_HELPER_SYMBOLS = new Set(['__CRAFT_HELPERS', 'makeCraftPlan', 'placeStation', 'reclaimStation', 'dependencyRecipes', 'runCraftWin']);
const ACQUIRE_HELPER_SYMBOLS = new Set(['__ACQUIRE_HELPERS', 'acquireItemOrGear', 'craftRecipe', 'prepareCraftInputs', 'ensureCraftingTable', 'makeIngredientFilter']);

function isLibRef(node: AstNode | null | undefined): boolean {
  if (!node || typeof node !== 'object') return false;
  if (node.type === 'Identifier' && node.name === 'lib') return true;
  if (
    node.type === 'MemberExpression' &&
    !node.computed &&
    (node.object as AstNode | undefined)?.type === 'Identifier' &&
    (node.object as AstNode).name === 'globalThis' &&
    (node.property as AstNode | undefined)?.type === 'Identifier' &&
    (node.property as AstNode).name === 'lib'
  ) {
    return true;
  }
  return false;
}

function isRunProperty(node: AstNode): boolean {
  const prop = node.property as AstNode | undefined;
  if (!prop) return false;
  if (!node.computed) return prop.type === 'Identifier' && prop.name === 'run';
  return prop.type === 'Literal' && prop.value === 'run';
}

function readStaticStringArg(node: AstNode | undefined): string | null {
  if (!node) return null;
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node.type === 'TemplateLiteral') {
    const exprs = node.expressions as unknown[] | undefined;
    const quasis = node.quasis as Array<{ value?: { cooked?: string } }> | undefined;
    if (Array.isArray(exprs) && exprs.length === 0 && typeof quasis?.[0]?.value?.cooked === 'string') {
      return quasis[0].value.cooked;
    }
  }
  return null;
}

/**
 * AST-scans a playbook source for `lib.run(...)` composition targets and optional
 * catalog/helper/locale symbols so single-file overrides only preload their minimal
 * transitive closure instead of falling back to all 8 playbooks.
 */
export function analyzePlaybookComposition(source: string): OverrideCompositionInfo {
  const ast = acorn.parse(source, {
    ecmaVersion: 'latest',
    sourceType: 'script',
    allowImportExportEverywhere: true,
  });
  const staticCalls = new Set<PlaybookId>();
  let hasDynamicRun = false;
  let usesLocale = false;
  const extraCatalogs = new Set<PlaybookCatalogId>();
  const extraHelpers = new Set<PlaybookHelperId>();

  const recordSymbol = (sym: string): void => {
    if (LOCALE_SYMBOLS.has(sym)) usesLocale = true;
    if (SMELT_SYMBOLS.has(sym)) extraCatalogs.add('smelt-catalog');
    if (EXTRA_CATALOG_SYMBOLS.has(sym)) extraCatalogs.add('item-catalog-extra');
    if (SURVIVAL_CATALOG_SYMBOLS.has(sym)) extraCatalogs.add('survival-catalogs');
    if (sym === '__BLOCK_CLASSES' || sym === 'REPLACEABLE_BLOCKS' || sym === 'isReplaceableBlockName') extraCatalogs.add('block-classes');
    if (BOX_HELPER_SYMBOLS.has(sym)) extraHelpers.add('box-helpers');
    if (MINING_HELPER_SYMBOLS.has(sym)) {
      extraHelpers.add('mining-helpers');
      extraHelpers.add('box-helpers');
      extraCatalogs.add('block-classes');
    }
    if (CONTAINER_HELPER_SYMBOLS.has(sym)) extraHelpers.add('container-helpers');
    if (CRAFT_HELPER_SYMBOLS.has(sym)) extraHelpers.add('craft-helpers');
    if (ACQUIRE_HELPER_SYMBOLS.has(sym)) {
      extraHelpers.add('acquire-helpers');
      extraHelpers.add('craft-helpers');
      extraHelpers.add('container-helpers');
    }
  };

  walkAst(ast, (node, parent, key) => {
    if (node.type === 'Identifier' && typeof node.name === 'string') {
      recordSymbol(node.name);
    } else if (node.type === 'MemberExpression' && node.computed) {
      const prop = node.property as AstNode | undefined;
      if (prop?.type === 'Literal' && typeof prop.value === 'string') {
        recordSymbol(prop.value);
      }
    }

    if (node.type === 'CallExpression') {
      const callee = node.callee as AstNode | undefined;
      if (callee?.type === 'MemberExpression' && isLibRef(callee.object as AstNode | undefined) && isRunProperty(callee)) {
        const args = Array.isArray(node.arguments) ? (node.arguments as AstNode[]) : [];
        const target = readStaticStringArg(args[0]);
        if (target !== null) {
          if (PLAYBOOK_ALLOWLIST.has(target)) staticCalls.add(target as PlaybookId);
        } else {
          hasDynamicRun = true;
        }
      }
      return;
    }

    if (node.type === 'MemberExpression' && isLibRef(node.object as AstNode | undefined) && isRunProperty(node)) {
      if (!(parent?.type === 'CallExpression' && key === 'callee')) {
        hasDynamicRun = true;
      }
      return;
    }

    if (
      node.type === 'VariableDeclarator' &&
      (node.id as AstNode | undefined)?.type === 'ObjectPattern' &&
      isLibRef(node.init as AstNode | undefined)
    ) {
      for (const prop of (node.id as AstNode).properties ?? []) {
        if (prop.type === 'RestElement') {
          hasDynamicRun = true;
        } else if (prop.type === 'Property') {
          const propKey = prop.key as AstNode | undefined;
          if (
            (!prop.computed && propKey?.type === 'Identifier' && propKey.name === 'run') ||
            (prop.computed && propKey?.type === 'Literal' && propKey.value === 'run') ||
            prop.computed
          ) {
            hasDynamicRun = true;
          }
        }
      }
    }
  });

  return Object.freeze({
    staticCalls: Object.freeze([...staticCalls].sort()),
    hasDynamicRun,
    usesLocale,
    extraCatalogs: Object.freeze([...extraCatalogs].sort()),
    extraHelpers: Object.freeze([...extraHelpers].sort()),
  });
}

function loadOverrideModule(realOverrideDir: string | null, presentFiles: Set<string> | null, moduleId: string, dirStat: Stats | null = null): OverrideModuleResult {
  if (!realOverrideDir) {
    return { present: false, iife: null, err: null, sig: `${moduleId}:builtin`, path: null, sha256: null, composition: null };
  }
  const cacheKey = `${realOverrideDir}\0${moduleId}`;
  if (!presentFiles?.has(`${moduleId}.js`)) {
    OVERRIDE_CACHE.delete(cacheKey);
    return { present: false, iife: null, err: null, sig: `${moduleId}:builtin`, path: null, sha256: null, composition: null };
  }
  let st;
  try {
    st = resolveSafeOverrideStat(realOverrideDir, moduleId, dirStat);
  } catch (err) {
    OVERRIDE_CACHE.delete(cacheKey);
    throw err;
  }
  if (!st) {
    OVERRIDE_CACHE.delete(cacheKey);
    return { present: false, iife: null, err: null, sig: `${moduleId}:builtin`, path: null, sha256: null, composition: null };
  }
  const cached = OVERRIDE_CACHE.get(cacheKey);
  if (cached && cached.realpath === st.realpath && cached.mtimeMs === st.mtimeMs && cached.hash === st.hash) {
    const sig = cached.err
      ? `${moduleId}:err:${st.realpath}:${st.hash}`
      : `${moduleId}:ovr:${st.realpath}:${st.hash}`;
    return { present: true, iife: cached.iife, err: cached.err, sig, path: st.realpath, sha256: st.hash, composition: cached.composition };
  }

  const src = st.buf.toString('utf8');
  let iife: string | null = null;
  let err: Error | null = null;
  let composition: OverrideCompositionInfo | null = null;
  try {
    iife = compileSingleFileEsm(src, moduleId);
    acorn.parse('(' + iife + ')', { ecmaVersion: 'latest', sourceType: 'script' });
    if (moduleId !== 'helpers') {
      composition = analyzePlaybookComposition(src);
    }
  } catch (compileErr: unknown) {
    iife = null;
    composition = null;
    const msg = compileErr instanceof Error ? compileErr.message : String(compileErr);
    const detail = msg.startsWith(`Invalid playbook "${moduleId}": `)
      ? msg.slice(`Invalid playbook "${moduleId}": `.length)
      : msg;
    err = compileErr instanceof ContractError && detail === msg
      ? compileErr
      : new ContractError(E.BAD_ARGUMENT, `Invalid playbook override "${moduleId}": ${detail}`);
  }
  CACHE_STATS.overrideCompiles++;
  if (OVERRIDE_CACHE.size >= MAX_OVERRIDE_CACHE_ENTRIES && !OVERRIDE_CACHE.has(cacheKey)) {
    const oldestKey = OVERRIDE_CACHE.keys().next().value;
    if (oldestKey !== undefined) OVERRIDE_CACHE.delete(oldestKey);
  }
  OVERRIDE_CACHE.set(cacheKey, {
    realpath: st.realpath,
    mtimeMs: st.mtimeMs,
    size: st.size,
    hash: st.hash,
    iife,
    err,
    composition,
  });
  const sig = err
    ? `${moduleId}:err:${st.realpath}:${st.hash}`
    : `${moduleId}:ovr:${st.realpath}:${st.hash}`;
  return { present: true, iife, err, sig, path: st.realpath, sha256: st.hash, composition };
}

function walkAst(node: unknown, visitor: (node: AstNode, parent: AstNode | null, key: string | null) => void, parent: AstNode | null = null, key: string | null = null): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i++) walkAst(node[i], visitor, parent, key);
    return;
  }
  const astNode = node as AstNode;
  if (typeof astNode.type !== 'string') return;
  visitor(astNode, parent, key);
  for (const k of Object.keys(astNode)) {
    if (k === 'type' || k === 'start' || k === 'end' || k === 'loc' || k === 'range') continue;
    const child = astNode[k];
    if (child && typeof child === 'object') walkAst(child, visitor, astNode, k);
  }
}

function isNonComputedKeyOrMember(node: AstNode, parent: AstNode | null, key: string | null): boolean {
  void node;
  if (!parent) return false;
  if (parent.type === 'MemberExpression' && key === 'property' && !parent.computed) return true;
  if ((parent.type === 'Property' || parent.type === 'MethodDefinition' || parent.type === 'PropertyDefinition') && key === 'key' && !parent.computed) {
    return true;
  }
  if (parent.type === 'ExportSpecifier' && key === 'exported') return true;
  return false;
}

function checkForbiddenImportOrRequire(ast: unknown, { allowTypeofRequire = true, onIdentifier = null }: { allowTypeofRequire?: boolean; onIdentifier?: ((name: string) => void) | null } = {}): void {
  walkAst(ast, (node, parent, key) => {
    if (node.type === 'ImportDeclaration' || node.type === 'ImportExpression') {
      throw new SyntaxError('Module imports are not available to scripts.');
    }
    if (node.type === 'MetaProperty' && node.meta?.name === 'import') {
      throw new SyntaxError('Module imports are not available to scripts.');
    }
    if (node.type !== 'Identifier' || typeof node.name !== 'string') return;
    onIdentifier?.(node.name);
    if (node.name !== 'import' && node.name !== 'require') return;
    if (isNonComputedKeyOrMember(node, parent, key)) return;
    if (
      node.name === 'require' &&
      allowTypeofRequire &&
      parent?.type === 'UnaryExpression' &&
      parent.operator === 'typeof' &&
      key === 'argument'
    ) {
      return;
    }
    if (node.name === 'require') {
      throw new SyntaxError('Module imports and require() are not available to scripts.');
    }
    throw new SyntaxError('Module imports are not available to scripts.');
  });
}

function collectPatternBindings(pattern: unknown, out: string[] = []): string[] {
  if (!pattern || typeof pattern !== 'object') return out;
  const p = pattern as AstNode;
  switch (p.type) {
    case 'Identifier':
      if (typeof p.name === 'string') out.push(p.name);
      break;
    case 'ObjectPattern':
      for (const prop of p.properties ?? []) {
        if (prop.type === 'RestElement') collectPatternBindings(prop.argument, out);
        else collectPatternBindings(prop.value, out);
      }
      break;
    case 'ArrayPattern':
      for (const elem of p.elements ?? []) {
        if (elem) collectPatternBindings(elem, out);
      }
      break;
    case 'RestElement':
      collectPatternBindings(p.argument, out);
      break;
    case 'AssignmentPattern':
      collectPatternBindings(p.left, out);
      break;
  }
  return out;
}

/**
 * Validates script/preload source via Acorn AST before entering the isolated worker.
 */
export function assertNoModuleImports(source: unknown, { isAsyncRoot = true, allowTypeofRequire = true } = {}): void {
  if (typeof source !== 'string') return;
  const wrapped = isAsyncRoot
    ? `(async function(){\n"use strict";\n${source}\n})`
    : `"use strict";\n${source}`;
  let ast: acorn.Program;
  try {
    ast = acorn.parse(wrapped, { ecmaVersion: 'latest', sourceType: 'script' });
  } catch (err) {
    if (err instanceof SyntaxError && /(?:import|require|\\u)/i.test(source)) {
      throw new SyntaxError('Module imports and require() are not available to scripts.');
    }
    return;
  }
  checkForbiddenImportOrRequire(ast, { allowTypeofRequire });
}

/**
 * Converts a single-file ESM playbook module (with zero cross-file imports)
 * into a pure-JS IIFE string returning a frozen exports object.
 */
export function compileSingleFileEsm(source: unknown, moduleLabel = 'playbook', { compactLayout = false } = {}): string {
  if (typeof source !== 'string') {
    throw new ContractError(E.BAD_ARGUMENT, `Playbook "${moduleLabel}" source must be a string.`);
  }
  const comments: acorn.Comment[] = [];
  const tokens: acorn.Token[] | null = compactLayout ? [] : null;
  let ast: acorn.Program;
  try {
    ast = acorn.parse(source, {
      ecmaVersion: 'latest',
      sourceType: 'script',
      allowImportExportEverywhere: true,
      onComment: comments,
      ...(tokens ? { onToken: tokens } : {}),
    });
  } catch (err: unknown) {
    throw new ContractError(E.BAD_ARGUMENT, `Invalid playbook "${moduleLabel}": ${err instanceof Error ? err.message : String(err)}`);
  }

  const usedIdents = new Set<string>();
  try {
    checkForbiddenImportOrRequire(ast, {
      allowTypeofRequire: false,
      onIdentifier: (name: string) => usedIdents.add(name),
    });
  } catch (err: unknown) {
    throw new ContractError(E.BAD_ARGUMENT, `Playbook "${moduleLabel}": ${err instanceof Error ? err.message : String(err)}`);
  }

  let defaultBinding = '__ovo_default__';
  let defaultSuffix = 1;
  while (usedIdents.has(defaultBinding)) {
    defaultBinding = `__ovo_default_${defaultSuffix++}__`;
  }

  const astRoot: unknown = ast;
  walkAst(ast, (node, parent) => {
    if (
      (node.type === 'ExportNamedDeclaration' || node.type === 'ExportDefaultDeclaration' || node.type === 'ExportAllDeclaration') &&
      parent !== astRoot
    ) {
      throw new ContractError(E.BAD_ARGUMENT, `Unexpected nested export in "${moduleLabel}".`);
    }
  });

  const replacements: TextReplacement[] = [];
  const exportedBindings: Array<{ local: string; exported: string }> = [];

  for (const node of ast.body) {
    if (node.type === 'ExportAllDeclaration') {
      throw new ContractError(E.BAD_ARGUMENT, `Re-export "*" is disallowed in "${moduleLabel}".`);
    }
    if (node.type === 'ExportNamedDeclaration') {
      if (node.source) {
        throw new ContractError(E.BAD_ARGUMENT, `Cross-file re-export is disallowed in "${moduleLabel}".`);
      }
      if (node.declaration) {
        replacements.push({ start: node.start, end: node.declaration.start, text: '' });
        if (node.declaration.type === 'FunctionDeclaration' || node.declaration.type === 'ClassDeclaration') {
          if (!node.declaration.id?.name) {
            throw new ContractError(E.BAD_ARGUMENT, `Unnamed exported declaration in "${moduleLabel}".`);
          }
          exportedBindings.push({ local: node.declaration.id.name, exported: node.declaration.id.name });
        } else if (node.declaration.type === 'VariableDeclaration') {
          for (const decl of node.declaration.declarations) {
            for (const name of collectPatternBindings(decl.id)) {
              exportedBindings.push({ local: name, exported: name });
            }
          }
        }
      } else {
        replacements.push({ start: node.start, end: node.end, text: '' });
        for (const spec of node.specifiers) {
          const exported = spec.exported.type === 'Literal'
            ? String(spec.exported.value)
            : (spec.exported as acorn.Identifier).name;
          exportedBindings.push({ local: (spec.local as acorn.Identifier).name, exported });
        }
      }
      continue;
    }
    if (node.type === 'ExportDefaultDeclaration') {
      const decl = node.declaration;
      if ((decl.type === 'FunctionDeclaration' || decl.type === 'ClassDeclaration') && decl.id?.name) {
        replacements.push({ start: node.start, end: decl.start, text: '' });
        exportedBindings.push({ local: decl.id.name, exported: 'default' });
      } else if (decl.type === 'FunctionDeclaration' || decl.type === 'ClassDeclaration') {
        replacements.push({ start: node.start, end: decl.start, text: `const ${defaultBinding} = (` });
        replacements.push({ start: decl.end, end: decl.end, text: ');' });
        exportedBindings.push({ local: defaultBinding, exported: 'default' });
      } else {
        replacements.push({ start: node.start, end: decl.start, text: `const ${defaultBinding} = ` });
        exportedBindings.push({ local: defaultBinding, exported: 'default' });
      }
    }
  }

  const overlapsExport = (start: number, end: number) => replacements.some(r => start < r.end && r.start < end);
  const lineBreak = /[\r\n\u2028\u2029]/;
  const triviaEdits = [];
  if (tokens) {
    for (let i = 0; i < tokens.length; i++) {
      const left = tokens[i - 1], right = tokens[i];
      const start = left?.end ?? 0, end = right.start;
      if (start === end || overlapsExport(start, end)) continue;
      const gap = source.slice(start, end);
      // Keep line breaks except at structural boundaries where they cannot affect parsing.
      const text = !left || right.type.label === 'eof' ? '' :
        lineBreak.test(gap) && !['(', '[', '{', ';', ',', ':'].includes(left.type.label) &&
          ![')', ']', '}', ';', ','].includes(right.type.label) ? '\n' :
          canRemoveTokenSpace(left, right) ? '' : ' ';
      if (text !== gap) triviaEdits.push({ start, end, text });
    }
  } else {
    for (const { start, end } of comments) {
      if (!overlapsExport(start, end)) triviaEdits.push({ start, end, text: lineBreak.test(source.slice(start, end)) ? '\n' : ' ' });
    }
  }

  const allEdits = [...replacements, ...triviaEdits].sort((a, b) => (a.start - b.start) || (a.end - b.end));
  let rewritten = '';
  let pos = 0;
  for (const r of allEdits) {
    rewritten += source.slice(pos, r.start) + r.text;
    pos = r.end;
  }
  rewritten += source.slice(pos);

  const declaredExports = compactLayout && ast.body.every(n => n.type !== 'ExportNamedDeclaration' || n.declaration);
  const exportLines = declaredExports ? [
    `const __exports={__proto__:null,${exportedBindings.map(({ local, exported }) =>
      local === exported && local !== '__proto__' ? local : `[${JSON.stringify(exported)}]:${local}`).join(',')}};`,
    'for(const k in __exports)if(__exports[k]===void 0)delete __exports[k];',
  ] : [
    'const __exports = Object.create(null);',
    ...exportedBindings.map(({ local, exported }) =>
      `if (typeof ${local} !== 'undefined') __exports[${JSON.stringify(exported)}] = ${local};`),
  ];

  const safeLabel = String(moduleLabel ?? 'playbook').replace(/[\r\n]/g, '');
  return [
    '(() => {',
    '  \'use strict\';',
    rewritten,
    ...exportLines.map((l) => '  ' + l),
    '  return Object.freeze(__exports);',
    `  //# sourceURL=playbook:${safeLabel}.js`,
    '})()',
  ].join('\n');
}

/**
 * Loads compiled built-in item-catalog + helpers + 8 playbooks and overlays stat-keyed
 * overrides from `overrideDir` so hotfixes in `~/.gemini-ovo/playbooks/<id>.js` take
 * effect immediately while unchanged modules hit O(1) caches.
 */
export function loadPlaybookRuntime({ overrideDir, playbook = null, mode = 'auto' }: { overrideDir?: string | null; playbook?: string | null; mode?: string } = {}) {
  const requestedPlaybook = playbook != null ? validatePlaybookId(playbook) : null;
  const effectiveOverrideDir = resolveEffectiveOverrideDir(overrideDir);
  const { realDir: realOverrideDir, dirStat, presentFiles } = scanOverrideDir(effectiveOverrideDir);

  const overridesApplied: string[] = [];
  const overrideDetails: PlaybookOverrideDetail[] = [];
  const overrideErrors: Record<string, string> = Object.create(null);
  const sigParts: string[] = [];

  const helperMod = loadOverrideModule(realOverrideDir, presentFiles, 'helpers', dirStat);
  if (helperMod.err) {
    throw helperMod.err;
  }
  if (helperMod.present) {
    overridesApplied.push('helpers');
    if (helperMod.path && helperMod.sha256) {
      overrideDetails.push({ name: 'helpers', path: helperMod.path, sha256: helperMod.sha256 });
    }
  }
  sigParts.push(helperMod.sig);

  const safeLoadOverride = (id: string): OverrideModuleResult => {
    validatePlaybookId(id);
    try {
      return loadOverrideModule(realOverrideDir, presentFiles, id, dirStat);
    } catch (err: unknown) {
      const overrideErr = err instanceof ContractError
        ? err
        : new ContractError(E.BAD_ARGUMENT, `Invalid playbook override "${id}": ${err instanceof Error ? err.message : String(err)}`);
      return { present: true, iife: null, err: overrideErr, sig: `${id}:patherr:${overrideErr.message}`, path: null, sha256: null, composition: null };
    }
  };

  const resolvedPlaybooks = new Map<string, OverrideModuleResult>();
  let targetIds: string[];
  let resolvedMode: 'single' | 'composed' | 'all';

  if (requestedPlaybook === null || mode === 'all' || (mode !== 'single' && helperMod.present)) {
    targetIds = [...BUILTIN_PLAYBOOK_IDS];
    resolvedMode = 'all';
    for (const id of targetIds) {
      resolvedPlaybooks.set(id, safeLoadOverride(id));
    }
  } else if (mode === 'single') {
    targetIds = [requestedPlaybook];
    resolvedMode = 'single';
    resolvedPlaybooks.set(requestedPlaybook, safeLoadOverride(requestedPlaybook));
  } else {
    // mode === 'auto' with a specific playbook and no helpers.js override:
    // AST-scan overridden playbooks for static lib.run('<id>') calls and preload only
    // the minimal transitive closure; fall back to 'all' only on dynamic lib.run(expr).
    const visited = new Set<string>();
    const queue: string[] = [requestedPlaybook];
    let fallbackToAll = false;

    while (queue.length > 0) {
      const current = queue.shift()!;
      if (visited.has(current)) continue;
      visited.add(current);
      const mod = safeLoadOverride(current);
      if (current === requestedPlaybook && mod.err) {
        throw mod.err;
      }
      resolvedPlaybooks.set(current, mod);
      const desc = PLAYBOOK_DESCRIPTORS[current as PlaybookId];
      for (const dep of desc.composes) {
        if (!visited.has(dep)) queue.push(dep);
      }
      if (mod.present && !mod.err && mod.composition) {
        if (mod.composition.hasDynamicRun) {
          fallbackToAll = true;
          break;
        }
        for (const dep of mod.composition.staticCalls) {
          if (!visited.has(dep)) queue.push(dep);
        }
      }
    }

    if (fallbackToAll) {
      targetIds = [...BUILTIN_PLAYBOOK_IDS];
      resolvedMode = 'all';
      for (const id of targetIds) {
        if (!resolvedPlaybooks.has(id)) {
          resolvedPlaybooks.set(id, safeLoadOverride(id));
        }
      }
    } else {
      const rest = [...visited].filter((id) => id !== requestedPlaybook).sort();
      targetIds = [requestedPlaybook, ...rest];
      resolvedMode = targetIds.length === 1 ? 'single' : 'composed';
      // When the requested playbook itself is overridden, surface syntax/path errors on
      // sibling override files for diagnostics without emitting those siblings into preloadCode.
      if (resolvedPlaybooks.get(requestedPlaybook)?.present && presentFiles && presentFiles.size > 1) {
        for (const siblingId of BUILTIN_PLAYBOOK_IDS) {
          if (visited.has(siblingId) || !presentFiles.has(`${siblingId}.js`)) continue;
          const sibMod = safeLoadOverride(siblingId);
          if (sibMod.err) {
            overrideErrors[siblingId] = sibMod.err.message;
            sigParts.push(`siberr:${sibMod.sig}`);
          }
        }
      }
    }
  }

  for (const id of targetIds) {
    const mod = resolvedPlaybooks.get(id)!;
    if (mod.err) {
      if (requestedPlaybook === id) {
        throw mod.err;
      }
      overrideErrors[id] = mod.err.message;
    } else if (mod.present && mod.iife !== null) {
      overridesApplied.push(id);
      if (mod.path && mod.sha256) {
        overrideDetails.push({ name: id, path: mod.path, sha256: mod.sha256 });
      }
    }
    sigParts.push(mod.sig);
  }

  const effectiveMode = resolvedMode === 'all'
    ? 'all'
    : `${resolvedMode}:${targetIds.join(',')}`;

  const hasAnyOverride = overridesApplied.length > 0 || Object.keys(overrideErrors).length > 0;
  const preloadTrusted = !hasAnyOverride;

  const preloadCacheKey = `${effectiveMode}\0${sigParts.join('|')}`;
  const cachedPreload = PRELOAD_CODE_CACHE.get(preloadCacheKey);
  if (cachedPreload) {
    CACHE_STATS.preloadHits++;
    return {
      preloadCode: cachedPreload.preloadCode,
      preloadHash: cachedPreload.preloadHash,
      preloadTrusted: cachedPreload.preloadTrusted,
      mode: cachedPreload.mode,
      includedPlaybooks: [...cachedPreload.includedPlaybooks],
      overridesApplied: [...cachedPreload.overridesApplied],
      overrideDetails: cachedPreload.overrideDetails.map((d: PlaybookOverrideDetail) => ({ ...d })),
      ...(cachedPreload.overrideErrors ? { overrideErrors: { ...cachedPreload.overrideErrors } } : {}),
      version: PLAYBOOK_RUNTIME_VERSION,
      playbooks: BUILTIN_PLAYBOOK_IDS,
    };
  }
  CACHE_STATS.preloadMisses++;

  const includeAll = resolvedMode === 'all' || helperMod.present;
  const requiredHelpers = new Set<PlaybookHelperId>();
  const requiredCatalogs = new Set<PlaybookCatalogId>();
  let includeLocale = includeAll;

  if (!includeAll) {
    for (const id of targetIds) {
      const desc = PLAYBOOK_DESCRIPTORS[id as PlaybookId];
      for (const h of desc.helpers) requiredHelpers.add(h);
      for (const c of desc.catalogs) requiredCatalogs.add(c);
      if (desc.locale) includeLocale = true;
      const comp = resolvedPlaybooks.get(id)?.composition;
      if (comp) {
        if (comp.usesLocale) includeLocale = true;
        for (const h of comp.extraHelpers) requiredHelpers.add(h);
        for (const c of comp.extraCatalogs) requiredCatalogs.add(c);
      }
    }
  }

  const itemCatalogIife = getBuiltinCompiled('item-catalog');
  const protocolIife = getBuiltinCompiled('protocol');
  const coreHelpersIife = getBuiltinCompiled('core-helpers');
  const helperIife = helperMod.present && helperMod.iife !== null
    ? helperMod.iife
    : getBuiltinCompiled('helpers');

  const playbookEntries: string[] = [];
  for (const id of targetIds) {
    const mod = resolvedPlaybooks.get(id)!;
    if (mod.err) {
      const errMsg = JSON.stringify(mod.err.message);
      playbookEntries.push(
        `  ${id}: () => Object.freeze({ META: Object.freeze({ id: ${JSON.stringify(id)}, version: 1, broken: true }), async run() { throw new Error(${errMsg}); } })`
      );
      continue;
    }
    if (mod.present && mod.iife !== null) {
      playbookEntries.push(`  ${id}: () => (${mod.iife})`);
    } else {
      const iife = getBuiltinCompiled(id);
      playbookEntries.push(`  ${id}: () => (${iife})`);
    }
  }

  const includeExtraCatalog = includeAll || requiredCatalogs.has('item-catalog-extra');
  const includeSmeltCatalog = includeAll || requiredCatalogs.has('smelt-catalog');
  const itemCatalogSpreads: string[] = [`...(${itemCatalogIife})`];
  if (includeExtraCatalog) itemCatalogSpreads.push(`...(${getBuiltinCompiled('item-catalog-extra')})`);
  if (includeSmeltCatalog) itemCatalogSpreads.push(`...(${getBuiltinCompiled('smelt-catalog')})`);
  if (includeLocale) itemCatalogSpreads.push('ITEM_ZH_LABELS:__loc.ITEM_ZH_LABELS,formatItemZh:__loc.formatItemZh');
  const itemCatalogExpr = itemCatalogSpreads.length === 1
    ? itemCatalogIife
    : `Object.freeze({${itemCatalogSpreads.join(',')}})`;

  const optionalCatalogLines = OPTIONAL_CATALOG_GLOBALS
    .filter(([, catalogId]) => includeAll || requiredCatalogs.has(catalogId))
    .map(([key, catalogId]) => `  Object.defineProperty(globalThis, ${JSON.stringify(key)}, { value: ${getBuiltinCompiled(catalogId)} });`);
  const optionalHelperLines = OPTIONAL_HELPER_GLOBALS
    .filter(([, helperId]) => includeAll || requiredHelpers.has(helperId))
    .map(([key, helperId]) => `  Object.defineProperty(globalThis, ${JSON.stringify(key)}, { value: ${getBuiltinCompiled(helperId)} });`);

  const preloadCode = [
    '(()=>{',
    "'use strict';",
    ...(includeLocale
      ? [
          `const __loc=${getBuiltinCompiled('locale-zh')};`,
          "Object.defineProperty(globalThis,'__LOCALE_ZH',{value:__loc});",
        ]
      : []),
    `Object.defineProperty(globalThis,'__ITEM_CATALOG',{value:${itemCatalogExpr}});`,
    `Object.defineProperty(globalThis,'__PROTOCOL',{value:${protocolIife}});`,
    `Object.defineProperty(globalThis,'__CORE_HELPERS',{value:${coreHelpersIife}});`,
    ...optionalCatalogLines.map((l) => l.trimStart()),
    ...optionalHelperLines.map((l) => l.trimStart()),
    `const __mod_helpers=${helperIife};`,
    'const __PLAYBOOK_FACTORIES=Object.freeze({',
    playbookEntries.join(',\n'),
    '});',
    'const __PLAYBOOK_CACHE=Object.create(null);',
    'function __loadPlaybook(id){',
    "if(typeof id!=='string'||!Object.hasOwn(__PLAYBOOK_FACTORIES,id))return null;",
    'if(!Object.hasOwn(__PLAYBOOK_CACHE,id))__PLAYBOOK_CACHE[id]=__PLAYBOOK_FACTORIES[id]();',
    'return __PLAYBOOK_CACHE[id];',
    '}',
    `const __OVERRIDES=Object.freeze(${JSON.stringify(overridesApplied)});`,
    `const __VERSION=${PLAYBOOK_RUNTIME_VERSION};`,
    `const __IDS=Object.freeze(${JSON.stringify(BUILTIN_PLAYBOOK_IDS)});`,
    `const __WRITE_IDS=new Set(${JSON.stringify(WRITE_CAPABILITY_IDS.map((id) => id.slice(3)))});`,
    "const __mcRef=typeof globalThis.mc==='object'&&globalThis.mc!==null?globalThis.mc:null;",
    'let __helpersBase=null;',
    'function __wrapMc(rawMc,s){',
    'if(!rawMc)return null;',
    'const w=Object.create(null);',
    'for(const k of Object.keys(rawMc)){',
    "const f=rawMc[k];if(typeof f!=='function')continue;",
    "w[k]=__WRITE_IDS.has(k)?Object.freeze(a=>{s.writeUsed++;return f(a);}):Object.freeze(a=>{if(k==='say')s.sayUsed++;s.readUsed++;return f(a);});",
    '}',
    'return Object.freeze(w);',
    '}',
    'const __lib=Object.freeze({',
    'VERSION:__VERSION,overridesApplied:__OVERRIDES,',
    "tactical:()=>(typeof globalThis.__GET_TACTICAL==='function'?globalThis.__GET_TACTICAL():null),",
    'get helpers(){return(__helpersBase??=__mod_helpers.createHelpers(__mcRef,Object.create(null)));},',
    'list(){return __IDS;},',
    'meta(id){const m=__loadPlaybook(id);return m?.META?Object.freeze({...m.META,overridden:__OVERRIDES.includes(id)}):null;},',
    'async run(id,params={},opts={}){',
    "const m=__loadPlaybook(id);if(!m)throw new Error('Unknown playbook: '+String(id));",
    "const fn=typeof m.run==='function'?m.run:m.default;if(typeof fn!=='function')throw new Error('Playbook missing run export: '+id);",
    'const s={playbook:id,startedAt:Date.now(),writeUsed:0,readUsed:0,sayUsed:0,maxWriteCalls:opts?.maxWriteCalls??400,maxReadCalls:opts?.maxReadCalls??1600,maxSayCalls:opts?.maxSayCalls??5,wallMs:Number.isFinite(opts?.wallMs)?opts.wallMs:null,lastCheckpoint:null};',
    'const cm=__wrapMc(opts?.mc??__mcRef,s),rh=__mod_helpers.createHelpers(cm,s);',
    'const budget=Object.freeze({get writeUsed(){return s.writeUsed;},get readUsed(){return s.readUsed;},get maxWriteCalls(){return s.maxWriteCalls;},get maxReadCalls(){return s.maxReadCalls;},get wallMs(){return s.wallMs;},remainingWrite:()=>Math.max(0,s.maxWriteCalls-s.writeUsed),remainingRead:()=>Math.max(0,s.maxReadCalls-s.readUsed),elapsedMs:()=>Date.now()-s.startedAt,remainingWallMs:()=>(s.wallMs==null?Infinity:Math.max(0,s.wallMs-(Date.now()-s.startedAt))),nearLimit:(rw=10,rr=20)=>(s.maxWriteCalls-s.writeUsed<=rw)||(s.maxReadCalls-s.readUsed<=rr)});',
    'const checkpoint=d=>{s.lastCheckpoint=d;if(typeof globalThis.__REPORT_CHECKPOINT===\'function\')globalThis.__REPORT_CHECKPOINT(d);return d;};',
    "const log=(...a)=>{if(typeof console!=='undefined'&&typeof console.log==='function')console.log(...a);};",
    "const ctx=Object.freeze({get tactical(){return typeof globalThis.__GET_TACTICAL==='function'?globalThis.__GET_TACTICAL():null;},mc:cm,helpers:rh,checkpoint,budget,log,runtimeCtx:opts?.runtimeCtx??opts??{}});",
    'return await fn(params??{},ctx);',
    '},',
    '});',
    "Object.defineProperty(globalThis,'lib',{value:__lib,enumerable:true,configurable:false,writable:false});",
    'return __lib;',
    '})();',
  ].join('\n');

  const preloadHash = createHash('sha256').update(preloadCode).digest('hex').slice(0, 16);
  const hasErrors = Object.keys(overrideErrors).length > 0;
  if (PRELOAD_CODE_CACHE.size >= MAX_PRELOAD_CACHE_ENTRIES && !PRELOAD_CODE_CACHE.has(preloadCacheKey)) {
    const oldestKey = PRELOAD_CODE_CACHE.keys().next().value;
    if (oldestKey !== undefined) PRELOAD_CODE_CACHE.delete(oldestKey);
  }
  PRELOAD_CODE_CACHE.set(preloadCacheKey, {
    preloadCode,
    preloadHash,
    preloadTrusted,
    mode: resolvedMode,
    includedPlaybooks: Object.freeze([...targetIds]),
    overridesApplied: Object.freeze([...overridesApplied]),
    overrideDetails: Object.freeze(overrideDetails.map((d) => Object.freeze({ ...d }))),
    overrideErrors: hasErrors ? Object.freeze({ ...overrideErrors }) : null,
  });

  return {
    preloadCode, preloadHash, preloadTrusted, mode: resolvedMode,
    includedPlaybooks: [...targetIds], overridesApplied, overrideDetails,
    ...(hasErrors ? { overrideErrors } : {}), version: PLAYBOOK_RUNTIME_VERSION, playbooks: BUILTIN_PLAYBOOK_IDS,
  };
}
