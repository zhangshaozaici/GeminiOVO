import {
  bad,
  isPlainObject,
  assertPlainObject,
  assertBoolean,
  assertIntRange,
  assertNumberRange,
  assertEnum,
  normalizeRegistryName,
  normalizeBlockPattern,
  assertIntPos,
  assertPoint,
  assertPropsMap,
  rejectUnknownKeys,
  type Vec3Like,
} from './validators.js';
import { JOURNEY_GOAL_TYPES, validateJourneyGoal } from './capabilities.js';
import { LIMITS } from './protocol.js';

/**
 * Ordered list of M3 reusable survival playbook identifiers.
 */
const PLAYBOOK_ID_TUPLE = [
  'survey',
  'gather',
  'travel',
  'transfer',
  'sustain',
  'produce',
  'place',
  'tend',
] as const;

export type PlaybookId = (typeof PLAYBOOK_ID_TUPLE)[number];

export const PLAYBOOK_IDS: readonly string[] = Object.freeze([...PLAYBOOK_ID_TUPLE]);

export type PlaybookCategory =
  | 'sense'
  | 'resource'
  | 'mobility'
  | 'inventory'
  | 'readiness'
  | 'production'
  | 'construction'
  | 'stewardship';

export type PlaybookHelperId =
  | 'core-helpers'
  | 'box-helpers'
  | 'mining-helpers'
  | 'container-helpers'
  | 'craft-helpers'
  | 'acquire-helpers';

export type PlaybookCatalogId =
  | 'item-catalog'
  | 'item-catalog-extra'
  | 'smelt-catalog'
  | 'craft-catalog'
  | 'survival-catalogs'
  | 'block-classes'
  | 'protocol';

export interface PlaybookAccountingSpec {
  readonly maxWriteCalls: number;
  readonly maxReadCalls: number;
  readonly maxSayCalls: number;
}

export interface PlaybookDescriptor {
  readonly id: PlaybookId;
  readonly category: PlaybookCategory;
  readonly helpers: readonly PlaybookHelperId[];
  readonly catalogs: readonly PlaybookCatalogId[];
  readonly locale: boolean;
  readonly composes: readonly PlaybookId[];
  readonly budgetBytes: number;
  readonly accounting: PlaybookAccountingSpec;
  readonly localeKeys: readonly string[];
}

export interface PlaybookHelperModuleMeta {
  readonly id: PlaybookHelperId | 'helpers';
  readonly file: string;
  readonly globalKey: string | null;
  readonly sourceKind: 'js' | 'ts';
}

export const PLAYBOOK_HELPER_REGISTRY: readonly PlaybookHelperModuleMeta[] = Object.freeze([
  Object.freeze({ id: 'helpers', file: 'helpers.js', globalKey: null, sourceKind: 'js' }),
  Object.freeze({ id: 'core-helpers', file: 'core-helpers.js', globalKey: '__CORE_HELPERS', sourceKind: 'js' }),
  Object.freeze({ id: 'box-helpers', file: 'box-helpers.js', globalKey: '__BOX_HELPERS', sourceKind: 'js' }),
  Object.freeze({ id: 'mining-helpers', file: 'mining-helpers.js', globalKey: '__MINING_HELPERS', sourceKind: 'js' }),
  Object.freeze({ id: 'container-helpers', file: 'container-helpers.js', globalKey: '__CONTAINER_HELPERS', sourceKind: 'js' }),
  Object.freeze({ id: 'craft-helpers', file: 'craft-helpers.js', globalKey: '__CRAFT_HELPERS', sourceKind: 'js' }),
  Object.freeze({ id: 'acquire-helpers', file: 'acquire-helpers.js', globalKey: '__ACQUIRE_HELPERS', sourceKind: 'ts' }),
]);

const DEFAULT_PLAYBOOK_ACCOUNTING: PlaybookAccountingSpec = Object.freeze({
  maxWriteCalls: LIMITS.RUN_SCRIPT_PLAYBOOK_MAX_WRITE_CALLS,
  maxReadCalls: LIMITS.RUN_SCRIPT_PLAYBOOK_MAX_READ_CALLS,
  maxSayCalls: LIMITS.SCRIPT_MAX_SAY_CALLS,
});

/**
 * Declarative registry driving playbook assembly, helper/catalog slicing, locale inlining,
 * override composition, and per-playbook UTF-8 preload byte budgets.
 */
export const PLAYBOOK_DESCRIPTORS: Readonly<Record<PlaybookId, PlaybookDescriptor>> = deepFreeze({
  survey: {
    id: 'survey',
    category: 'sense',
    helpers: ['core-helpers', 'box-helpers', 'mining-helpers', 'container-helpers'],
    catalogs: ['item-catalog', 'item-catalog-extra', 'block-classes', 'protocol'],
    locale: false,
    composes: [],
    budgetBytes: 105_500,
    accounting: DEFAULT_PLAYBOOK_ACCOUNTING,
    localeKeys: [],
  },
  gather: {
    id: 'gather',
    category: 'resource',
    helpers: ['core-helpers', 'box-helpers', 'mining-helpers'],
    catalogs: ['item-catalog', 'item-catalog-extra', 'survival-catalogs', 'block-classes', 'protocol'],
    locale: false,
    composes: [],
    budgetBytes: 116_500,
    accounting: DEFAULT_PLAYBOOK_ACCOUNTING,
    localeKeys: [],
  },
  travel: {
    id: 'travel',
    category: 'mobility',
    helpers: ['core-helpers', 'box-helpers'],
    catalogs: ['item-catalog', 'protocol'],
    locale: false,
    composes: [],
    budgetBytes: 83_000,
    accounting: DEFAULT_PLAYBOOK_ACCOUNTING,
    localeKeys: [],
  },
  transfer: {
    id: 'transfer',
    category: 'inventory',
    helpers: ['core-helpers', 'box-helpers', 'container-helpers'],
    catalogs: ['item-catalog', 'survival-catalogs', 'protocol'],
    locale: false,
    composes: [],
    budgetBytes: 105_000,
    accounting: DEFAULT_PLAYBOOK_ACCOUNTING,
    localeKeys: [],
  },
  sustain: {
    id: 'sustain',
    category: 'readiness',
    helpers: ['core-helpers', 'container-helpers', 'craft-helpers', 'acquire-helpers'],
    catalogs: ['item-catalog', 'craft-catalog', 'block-classes', 'protocol'],
    locale: false,
    composes: [],
    budgetBytes: 116_500,
    accounting: DEFAULT_PLAYBOOK_ACCOUNTING,
    localeKeys: [],
  },
  produce: {
    id: 'produce',
    category: 'production',
    helpers: ['core-helpers', 'container-helpers', 'craft-helpers'],
    catalogs: ['item-catalog', 'smelt-catalog', 'craft-catalog', 'survival-catalogs', 'block-classes', 'protocol'],
    locale: false,
    composes: [],
    budgetBytes: 129_500,
    accounting: DEFAULT_PLAYBOOK_ACCOUNTING,
    localeKeys: [],
  },
  place: {
    id: 'place',
    category: 'construction',
    helpers: ['core-helpers', 'box-helpers'],
    catalogs: ['item-catalog', 'block-classes', 'protocol'],
    locale: false,
    composes: [],
    budgetBytes: 85_500,
    accounting: DEFAULT_PLAYBOOK_ACCOUNTING,
    localeKeys: [],
  },
  tend: {
    id: 'tend',
    category: 'stewardship',
    helpers: ['core-helpers'],
    catalogs: ['item-catalog', 'survival-catalogs', 'protocol'],
    locale: false,
    composes: [],
    budgetBytes: 89_000,
    accounting: DEFAULT_PLAYBOOK_ACCOUNTING,
    localeKeys: [],
  },
});

const JS_HELPER_FILE_SET = new Set<string>(['helpers.js']);
for (const desc of Object.values(PLAYBOOK_DESCRIPTORS)) {
  for (const helperId of desc.helpers) {
    const meta = PLAYBOOK_HELPER_REGISTRY.find((h) => h.id === helperId);
    if (meta && meta.sourceKind === 'js') JS_HELPER_FILE_SET.add(meta.file);
  }
}

/**
 * Zero-import JS helper files under `src/runner/playbooks/`, dynamically derived from PLAYBOOK_DESCRIPTORS.
 */
export const PLAYBOOK_HELPER_FILES: readonly string[] = Object.freeze([...JS_HELPER_FILE_SET].sort());

/**
 * All zero-import JS files under `src/runner/playbooks/` (8 playbooks + declared JS helpers),
 * dynamically derived with no hardcoded file count.
 */
export const PLAYBOOK_ALL_FILES: readonly string[] = Object.freeze(
  [...PLAYBOOK_ID_TUPLE.map((id) => `${id}.js`), ...PLAYBOOK_HELPER_FILES].sort()
);

/**
 * Safely look up a declarative playbook descriptor (prototype keys return null).
 */
export function getPlaybookDescriptor(id: unknown): PlaybookDescriptor | null {
  return typeof id === 'string' && Object.hasOwn(PLAYBOOK_DESCRIPTORS, id)
    ? PLAYBOOK_DESCRIPTORS[id as PlaybookId]
    : null;
}

export interface BoxBounds {
  min: Vec3Like;
  max: Vec3Like;
}

export interface PlaybookParamSpec {
  kind: string;
  type: string;
  required: boolean | 'conditional';
  default?: unknown;
  min?: number;
  max?: number;
  integer?: boolean;
  enum?: readonly string[];
  minItems?: number;
  maxItems?: number;
  aliasFor?: string;
  description: string;
}

export interface PlaybookSpec {
  id: PlaybookId;
  version: number;
  stage: string;
  summary: string;
  returns: string;
  params: Record<string, PlaybookParamSpec>;
  applyDefaults?: (out: Record<string, unknown>, raw: Record<string, unknown>) => void;
  constraints?: (out: Record<string, unknown>, raw: Record<string, unknown>) => void;
  example: { playbook: PlaybookId; params: Record<string, unknown> };
}

export interface PlaybookCatalogParamSchema {
  type: string;
  required: boolean;
  default?: unknown;
  min?: number;
  max?: number;
  enum?: string[];
  description: string;
}

export interface PlaybookCatalogDescriptor {
  id: PlaybookId;
  version: number;
  stage: string;
  summary: string;
  returns: string;
  paramsSchema: Record<string, PlaybookCatalogParamSchema>;
  defaults: Record<string, unknown>;
  example: { playbook: PlaybookId; params: Record<string, unknown> };
}

export type RunScriptInvocation =
  | { mode: 'code'; code: string; keyParts: unknown[] }
  | { mode: 'playbook'; playbook: PlaybookId; version: 1; params: Record<string, unknown>; keyParts: unknown[] };

const ENTITY_CATEGORIES = Object.freeze(['hostile', 'passive', 'player']);

function deepFreeze<T>(val: T): T {
  if (val && typeof val === 'object' && !Object.isFrozen(val)) {
    Object.freeze(val);
    for (const v of Object.values(val as Record<string, unknown>)) deepFreeze(v);
  }
  return val;
}

function canonicalize(val: unknown): unknown {
  if (Array.isArray(val)) return val.map(canonicalize);
  if (isPlainObject(val)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(val).sort()) {
      if (val[key] !== undefined) out[key] = canonicalize(val[key]);
    }
    return out;
  }
  return val === 0 ? 0 : val;
}

function canonicalJson(val: unknown): string {
  return JSON.stringify(canonicalize(val));
}

function normalizePatternList(val: unknown, name: string, min = 1, max = 16, allowTags = true): string[] {
  if (!Array.isArray(val) || val.length < min || val.length > max) {
    bad(`Param "${name}" must be an array of ${min}..${max} names.`);
  }
  return val.map((entry) => (allowTags ? normalizeBlockPattern(entry, `${name}[]`) : normalizeRegistryName(entry, `${name}[]`)));
}

function assertIntPosList(val: unknown, name: string, min = 1, max = 128): Vec3Like[] {
  if (!Array.isArray(val) || val.length < min || val.length > max) {
    bad(`Param "${name}" must contain ${min}..${max} positions.`);
  }
  return val.map((p) => assertIntPos(p, `${name}[]`));
}

function normalizeUsername(val: unknown, name: string): string {
  if (typeof val !== 'string' || !/^[A-Za-z0-9_]{1,16}$/.test(val)) {
    bad(`Invalid player username for "${name}".`);
  }
  return val;
}

const AVOID_HEADING_KEYS = new Set(['yaw', 'x', 'z', 'dx', 'dz']);

/**
 * Best-effort non-throwing normalization for avoidHeading (`yaw` or `{x,z}`/`{dx,dz}`),
 * returning `undefined` on malformed inputs.
 */
export function tryNormalizeAvoidHeading(val: unknown): { x: number; z: number } | undefined {
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) return undefined;
    return { x: -Math.sin(val) || 0, z: -Math.cos(val) || 0 };
  }
  if (!isPlainObject(val)) return undefined;
  for (const k of Object.keys(val)) {
    if (!AVOID_HEADING_KEYS.has(k)) return undefined;
  }
  const hasYaw = val.yaw !== undefined;
  const hasXZ = val.x !== undefined || val.z !== undefined;
  const hasDXZ = val.dx !== undefined || val.dz !== undefined;
  if ((hasYaw && (hasXZ || hasDXZ)) || (hasXZ && hasDXZ)) return undefined;
  if (hasYaw) {
    if (typeof val.yaw !== 'number' || !Number.isFinite(val.yaw)) return undefined;
    return { x: -Math.sin(val.yaw) || 0, z: -Math.cos(val.yaw) || 0 };
  }
  const x = hasXZ ? val.x : val.dx;
  const z = hasXZ ? val.z : val.dz;
  if (typeof x !== 'number' || !Number.isFinite(x) || typeof z !== 'number' || !Number.isFinite(z) || Math.hypot(x, z) <= 1e-6) {
    return undefined;
  }
  return { x: x === 0 ? 0 : x, z: z === 0 ? 0 : z };
}

function normalizeAvoidHeading(val: unknown): { x: number; z: number } {
  if (typeof val === 'number') {
    const out = tryNormalizeAvoidHeading(val);
    if (out) return out;
    bad('Param "avoidHeading" must be a finite number or vector.');
  }
  assertPlainObject(val, 'avoidHeading');
  rejectUnknownKeys(val, ['yaw', 'x', 'z', 'dx', 'dz'], 'avoidHeading');
  const hasYaw = val.yaw !== undefined;
  const hasXZ = val.x !== undefined || val.z !== undefined;
  const hasDXZ = val.dx !== undefined || val.dz !== undefined;
  if (hasYaw && (hasXZ || hasDXZ)) bad('Param "avoidHeading" cannot mix "yaw" with vector keys.');
  if (hasXZ && hasDXZ) bad('Param "avoidHeading" cannot mix (x,z) and (dx,dz) keys.');
  if (hasYaw) {
    const out = tryNormalizeAvoidHeading(val);
    if (out) return out;
    bad('Param "avoidHeading.yaw" must be a finite number.');
  }
  const out = tryNormalizeAvoidHeading(val);
  if (out) return out;
  bad('Param "avoidHeading" vector must have finite non-zero (x,z) or (dx,dz).');
}

function normalizeWant(val: unknown): Record<string, unknown> {
  assertPlainObject(val, 'want');
  rejectUnknownKeys(val, ['block', 'props', 'portalFrame', 'window', 'targetProps'], 'want');
  const want: Record<string, unknown> = {};
  if (val.block !== undefined) want.block = normalizeRegistryName(val.block, 'want.block');
  if (val.props !== undefined) {
    assertPlainObject(val.props, 'want.props');
    want.props = { ...val.props };
  }
  if (val.portalFrame !== undefined) {
    want.portalFrame = assertIntPosList(val.portalFrame, 'want.portalFrame', 1, 128);
  }
  if (val.window !== undefined) {
    assertBoolean(val.window, 'want.window');
    want.window = val.window;
  }
  if (val.targetProps !== undefined) {
    assertPlainObject(val.targetProps, 'want.targetProps');
    want.targetProps = { ...val.targetProps };
  }
  return want;
}

function normalizeTransferItems(val: unknown): Array<string | { item: string; count?: number }> {
  if (!Array.isArray(val) || val.length < 1 || val.length > 36) {
    bad('Param "items" must be an array of 1..36 entries.');
  }
  return val.map((entry) => {
    if (typeof entry === 'string') return normalizeRegistryName(entry, 'items[]');
    assertPlainObject(entry, 'items[]');
    rejectUnknownKeys(entry, ['item', 'count'], 'items[]');
    const out: { item: string; count?: number } = { item: normalizeRegistryName(entry.item, 'items[].item') };
    if (entry.count !== undefined) {
      assertIntRange(entry.count, 'items[].count', 1, 2304);
      out.count = entry.count;
    }
    return out;
  });
}

function normalizePlaceCells(val: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(val) || val.length < 1 || val.length > 256) {
    bad('Param "cells" must be an array of 1..256 placement entries.');
  }
  return val.map((cell) => {
    assertPlainObject(cell, 'cells[]');
    rejectUnknownKeys(cell, ['pos', 'normal', 'want', 'block', 'item', 'posture'], 'cells[]');
    if (cell.pos === undefined) bad('Each entry in "cells" requires "pos".');
    const out: Record<string, unknown> = { pos: assertIntPos(cell.pos, 'cells[].pos') };
    if (cell.normal !== undefined) out.normal = assertIntPos(cell.normal, 'cells[].normal');
    if (cell.want !== undefined) out.want = normalizeWant(cell.want);
    if (cell.block !== undefined) out.block = normalizeRegistryName(cell.block, 'cells[].block');
    if (cell.item !== undefined) out.item = normalizeRegistryName(cell.item, 'cells[].item');
    if (cell.posture !== undefined) {
      assertEnum(cell.posture, ['stand', 'sneak'] as const, 'cells[].posture');
      out.posture = cell.posture;
    }
    return out;
  });
}

function normalizePlaceShapes(val: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(val) || val.length < 1 || val.length > 16) {
    bad('Param "shapes" must be an array of 1..16 shape definitions.');
  }
  return val.map((shape) => {
    assertPlainObject(shape, 'shapes[]');
    rejectUnknownKeys(shape, ['type', 'origin', 'size', 'block', 'item', 'posture', 'openings'], 'shapes[]');
    assertEnum(shape.type, ['box', 'hollow_box', 'wall', 'floor'] as const, 'shapes[].type');
    if (shape.origin === undefined || shape.size === undefined) {
      bad('Each entry in "shapes" requires "origin" and "size".');
    }
    const origin = assertIntPos(shape.origin, 'shapes[].origin');
    const size = normalizeDimensions(shape.size, 'shapes[].size');
    validateBounds(boundsFrom(origin, size), false, 'shapes[]');
    const out: Record<string, unknown> = { type: shape.type, origin, size };
    if (shape.block !== undefined) out.block = normalizeRegistryName(shape.block, 'shapes[].block');
    if (shape.item !== undefined) out.item = normalizeRegistryName(shape.item, 'shapes[].item');
    if (shape.posture !== undefined) {
      assertEnum(shape.posture, ['stand', 'sneak'] as const, 'shapes[].posture');
      out.posture = shape.posture;
    }
    if (shape.openings !== undefined) {
      if (!Array.isArray(shape.openings) || shape.openings.length > 32) {
        bad('Param "shapes[].openings" must be an array of up to 32 entries.');
      }
      out.openings = shape.openings.map((op) => {
        assertPlainObject(op, 'shapes[].openings[]');
        if (op.pos !== undefined) {
          rejectUnknownKeys(op, ['pos'], 'shapes[].openings[]');
          return { pos: assertIntPos(op.pos, 'shapes[].openings[].pos') };
        }
        if (op.origin !== undefined || op.size !== undefined) {
          rejectUnknownKeys(op, ['origin', 'size'], 'shapes[].openings[]');
          const opOrigin = assertIntPos(op.origin, 'shapes[].openings[].origin');
          const opSize = normalizeDimensions(op.size, 'shapes[].openings[].size');
          return boundsFrom(opOrigin, opSize);
        }
        rejectUnknownKeys(op, ['min', 'max'], 'shapes[].openings[]');
        return validateBounds({
          min: assertIntPos(op.min, 'shapes[].openings[].min'),
          max: assertIntPos(op.max, 'shapes[].openings[].max'),
        }, false, 'shapes[].openings[]');
      });
    }
    return out;
  });
}

function normalizeDimensions(value: unknown, key: string, footprint = false): Record<string, number> {
  let val = value;
  if (footprint && typeof val === 'number' && Number.isInteger(val)) val = { x: val, z: val };
  if (footprint && typeof val === 'string' && /^\d{1,2}x\d{1,2}$/i.test(val)) {
    const [x, z] = val.toLowerCase().split('x').map(Number);
    val = { x, z };
  }
  assertPlainObject(val, key);
  const axes = footprint ? ['x', 'z'] : ['x', 'y', 'z'];
  rejectUnknownKeys(val, axes, key);
  const size: Record<string, number> = {};
  for (const axis of axes) {
    const n = axis === 'y' && val.y === undefined ? 1 : val[axis];
    assertIntRange(n, `${key}.${axis}`, 1, footprint ? 16 : 32);
    size[axis] = n;
  }
  return size;
}

function boundsFrom(origin: Vec3Like, size: Record<string, number>): BoxBounds {
  return {
    min: origin,
    max: { x: origin.x + size.x - 1, y: origin.y + size.y - 1, z: origin.z + size.z - 1 },
  };
}

function validateBounds({ min, max }: BoxBounds, area = false, key = 'region'): BoxBounds {
  assertIntPos(max, `${key}.max`);
  assertIntRange(min.y, `${key}.min.y`, -64, 319);
  assertIntRange(max.y, `${key}.max.y`, min.y, 319);
  const width = max.x - min.x + 1, height = max.y - min.y + 1, depth = max.z - min.z + 1;
  if ([width, height, depth].some((n) => n < 1 || n > 32) || (area ? height !== 1 || width * depth > 256 : width * height * depth > 4096)) {
    bad(area ? 'Farm area must be one ground layer of up to 256 cells (side <= 32).'
      : 'Box sides must be 1..32 and volume at most 4096 cells.');
  }
  return { min, max };
}

function normalizeBounds(val: unknown, key: string, area = false): BoxBounds {
  assertPlainObject(val, key);
  if (area && val.origin !== undefined) {
    rejectUnknownKeys(val, ['origin', 'size'], key);
    return validateBounds(boundsFrom(assertIntPos(val.origin, `${key}.origin`), normalizeDimensions(val.size, `${key}.size`)), area, key);
  }
  rejectUnknownKeys(val, ['min', 'max'], key);
  return validateBounds({ min: assertIntPos(val.min, `${key}.min`), max: assertIntPos(val.max, `${key}.max`) }, area, key);
}

const SORT_CATEGORIES = ['building', 'valuables', 'food', 'gear', 'organic'];
function normalizeCategories(val: unknown): Record<string, Record<string, unknown>> {
  assertPlainObject(val, 'categories');
  rejectUnknownKeys(val, SORT_CATEGORIES, 'categories');
  return Object.fromEntries(Object.entries(val).map(([key, target]) => {
    const label = (v: unknown) => {
      if (typeof v !== 'string' || v.trim().length < 1 || v.length > 64) bad(`Category "${key}" label must be 1..64 characters.`);
      return v.trim();
    };
    if (typeof target === 'string') return [key, { label: label(target) }];
    assertPlainObject(target, `categories.${key}`);
    if ('x' in target || 'y' in target || 'z' in target) return [key, { pos: assertIntPos(target, `categories.${key}`) }];
    rejectUnknownKeys(target, ['pos', 'label', 'items'], `categories.${key}`);
    const out: Record<string, unknown> = {};
    if (target.pos !== undefined) out.pos = assertIntPos(target.pos, `categories.${key}.pos`);
    if (target.label !== undefined) out.label = label(target.label);
    if (target.items !== undefined) out.items = normalizePatternList(target.items, `categories.${key}.items`, 1, 36, false);
    return [key, out];
  }));
}

const TEND_ACTIONS = ['harvest', 'replant', 'interact', 'interact_entity', 'prepare', 'plant', 'maintain', 'breed', 'shear', 'milk', 'barter'];

function validateParamValue(val: unknown, paramSpec: PlaybookParamSpec, key: string, allRaw: Record<string, unknown>): unknown {
  switch (paramSpec.kind) {
    case 'boolean':
      assertBoolean(val, key);
      return val;
    case 'exposedOnly':
      if (typeof val !== 'boolean' && val !== 'open_face' && val !== 'open_air') {
        bad(`Param "${key}" must be a boolean, "open_face", or "open_air".`);
      }
      return val;
    case 'number': {
      const min = paramSpec.min ?? -Infinity;
      const max = paramSpec.max ?? Infinity;
      if (paramSpec.integer) assertIntRange(val, key, min, max);
      else assertNumberRange(val, key, min, max);
      return val;
    }
    case 'enum':
      assertEnum(val, paramSpec.enum ?? [], key);
      return val;
    case 'enumList': {
      const allowed = paramSpec.enum ?? [];
      const minItems = paramSpec.minItems ?? 1;
      const maxItems = paramSpec.maxItems ?? allowed.length;
      if (!Array.isArray(val) || val.length < minItems || val.length > maxItems) {
        bad(`Param "${key}" must be an array of ${minItems}..${maxItems} items.`);
      }
      return val.map((entry) => {
        assertEnum(entry, allowed, `${key}[]`);
        return entry;
      });
    }
    case 'registryName':
      return normalizeRegistryName(val, key);
    case 'blockPattern':
      return normalizeBlockPattern(val, key);
    case 'surveyName':
      return allRaw.kind === undefined || (typeof allRaw.kind === 'string' && ['blocks', 'ores', 'work_face'].includes(allRaw.kind))
        ? normalizeBlockPattern(val, key)
        : normalizeRegistryName(val, key);
    case 'registryNameList':
      return normalizePatternList(val, key, paramSpec.minItems ?? 1, paramSpec.maxItems ?? 64, false);
    case 'blockPatternList':
      return normalizePatternList(val, key, paramSpec.minItems ?? 1, paramSpec.maxItems ?? 16, true);
    case 'intPos':
      return assertIntPos(val, key);
    case 'intPosList':
      return assertIntPosList(val, key, paramSpec.minItems ?? 1, paramSpec.maxItems ?? 128);
    case 'point':
      return assertPoint(val, key);
    case 'journey':
      return validateJourneyGoal(key as 'surface' | 'level' | 'overland', val);
    case 'username':
      return normalizeUsername(val, key);
    case 'id': {
      const reserved = new Set(['__proto__', 'constructor', 'prototype', 'toString', 'valueOf', 'hasOwnProperty']);
      if (typeof val !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(val.trim()) || reserved.has(val.trim())) {
        bad(`Param "${key}" must be a non-empty identifier (1..64 [a-zA-Z0-9_-], non-reserved).`);
      }
      return val.trim();
    }
    case 'propsMap':
      return assertPropsMap(val, key);
    case 'avoidHeading':
      return normalizeAvoidHeading(val);
    case 'quotas': {
      assertPlainObject(val, key);
      const entries = Object.entries(val);
      if (entries.length < 1 || entries.length > 16) bad('Provide 1..16 item quotas.');
      const out: Record<string, number> = {};
      for (const [item, count] of entries) {
        const itemName = normalizeRegistryName(item, key);
        if (Object.hasOwn(out, itemName)) bad(`Duplicate quota for "${itemName}".`);
        assertIntRange(count, `${key}.${itemName}`, 1, 4096);
        out[itemName] = count;
      }
      return out;
    }
    case 'transferItems':
      return normalizeTransferItems(val);
    case 'want':
      return normalizeWant(val);
    case 'placeCells':
      return normalizePlaceCells(val);
    case 'placeShapes':
      return normalizePlaceShapes(val);
    case 'footprint':
      return normalizeDimensions(val, key, true);
    case 'size':
      return normalizeDimensions(val, key);
    case 'box':
    case 'area':
      return normalizeBounds(val, key, paramSpec.kind === 'area');
    case 'categories':
      return normalizeCategories(val);
    case 'entityIds':
      if (!Array.isArray(val) || val.length < 1 || val.length > 64 || new Set(val).size !== val.length) bad('Provide 1..64 distinct entity IDs.');
      for (const entry of val) assertIntRange(entry, 'entityIds[]', 1, 2_147_483_647);
      return [...val];
    case 'cooldowns':
      if (!Array.isArray(val) || val.length > 64) bad('Provide up to 64 animal cooldown entries.');
      return val.map((entry) => {
        assertPlainObject(entry, 'cooldowns[]');
        rejectUnknownKeys(entry, ['entityId', 'readyAfter', 'species', 'mateId'], 'cooldowns[]');
        assertIntRange(entry.entityId, 'cooldowns[].entityId', 1, 2_147_483_647);
        assertIntRange(entry.readyAfter, 'cooldowns[].readyAfter', 0, Number.MAX_SAFE_INTEGER);
        if (entry.mateId !== undefined) {
          assertIntRange(entry.mateId, 'cooldowns[].mateId', 1, 2_147_483_647);
          if (entry.mateId === entry.entityId) bad('An animal cannot be its own mate.');
        }
        return { entityId: entry.entityId, readyAfter: entry.readyAfter, ...(entry.mateId !== undefined && { mateId: entry.mateId }) };
      });
    default:
      bad(`Unsupported param kind "${paramSpec.kind}" for "${key}".`);
  }
}

/**
 * Single source of truth for all 8 M3 survival playbook specs, param validation, and doc schemas.
 */
export const PLAYBOOK_SPECS: Readonly<Record<PlaybookId, PlaybookSpec>> = deepFreeze({
  survey: {
    id: 'survey',
    version: 1,
    stage: 'M3',
    summary: 'Find sites, drops or containers.',
    returns: '{ status, playbook, kind, count, candidates, containers?, site?: { anchor, box, area, targetY, waterCenter, waterDistance, flatness, clear, fill }, coverage?, stateSummary?, reason? }',
    params: {
      kind: { kind: 'enum', type: 'string', enum: ['blocks', 'entities', 'drops', 'recipes', 'site', 'ores', 'work_face', 'fluids', 'shelter', 'chests', 'containers', 'stations', 'animals', 'pens', 'villagers'], required: false, description: 'Target query (blocks by default; site when siteSize is provided).' },
      siteSize: { kind: 'footprint', type: 'integer|"WxD"|{x,z}', required: false, description: 'Build pad footprint (sides 1..16, default 9x9 for kind="site"). Site search is local (up to 16 m); anchor is the minimum X/Z ground cell, not feet height.' },
      footprint: { kind: 'footprint', type: 'integer|"WxD"|{x,z}', aliasFor: 'siteSize', required: false, description: 'Alias for siteSize.' },
      name: { kind: 'surveyName', type: 'string', required: false, description: 'Single block/#tag or entity/drop/recipe name.' },
      names: { kind: 'blockPatternList', type: 'string[]', minItems: 1, maxItems: 16, required: false, description: 'Block names or #tags.' },
      target: { kind: 'blockPattern', type: 'string', required: false, description: 'Single block/tag; #containers selects storage and #stations includes workstations.' },
      targets: { kind: 'blockPatternList', type: 'string[]', minItems: 1, maxItems: 16, required: false, description: 'Block names or #tags (#ores/#logs/#fluids/#stations/#beds).' },
      radius: { kind: 'number', type: 'integer', integer: true, required: false, default: 48, min: 1, max: 96, description: 'Search radius (1..96).' },
      limit: { kind: 'number', type: 'integer', integer: true, required: false, min: 1, max: 128, description: 'Max raw matches (1..128).' },
      cluster: { kind: 'boolean', type: 'boolean', required: false, description: 'Group adjacent matches into veins.' },
      avoidHazards: { kind: 'boolean', type: 'boolean', required: false, description: 'Report nearby lava/drop hazards.' },
      checkHazards: { kind: 'boolean', type: 'boolean', aliasFor: 'avoidHazards', required: false, description: 'Alias for avoidHazards.' },
      exposedOnly: { kind: 'exposedOnly', type: 'boolean|"open_face"|"open_air"', required: false, description: 'true: non-opaque face; "open_face": open face; "open_air": open air face (excl. water).' },
      origin: { kind: 'point', type: 'Point', required: false, description: 'Optional search origin point.' },
      deathPos: { kind: 'point', type: 'Point', required: false, description: 'Drop search hint. Survey only after reaching the site; does not imply surviving drops.' },
      yMin: { kind: 'number', type: 'integer', integer: true, required: false, min: -64, max: 320, description: 'Min Y (-64..320).' },
      yMax: { kind: 'number', type: 'integer', integer: true, required: false, min: -64, max: 320, description: 'Max Y (-64..320).' },
      props: { kind: 'propsMap', type: 'object', required: false, description: 'Optional block state property filter.' },
      category: { kind: 'enum', type: 'string', enum: ENTITY_CATEGORIES, required: false, description: 'Entity category filter when kind="entities".' },
      useTable: { kind: 'boolean', type: 'boolean', required: false, description: 'Include table recipes when kind="recipes".' },
      includeScan: { kind: 'boolean', type: 'boolean', required: false, description: 'Include egocentric hazard scan.' },
      includeContainers: { kind: 'boolean', type: 'boolean', required: false, description: 'Add a compact nearby container summary.' },
      inspect: { kind: 'boolean', type: 'boolean', required: false, description: 'Open and close reachable containers to verify contents; never walk or move stacks.' },
      roam: { kind: 'boolean', type: 'boolean', required: false, description: 'Move across unvisited sectors when local scan finds nothing.' },
      maxHops: { kind: 'number', type: 'integer', integer: true, required: false, min: 1, max: 6, description: 'Max frontier moves when roam=true (1..6, default 3).' },
    },
    applyDefaults: (out) => { out.radius ??= out.deathPos ? 12 : 48; },
    constraints: (out) => {
      if (out.siteSize && out.kind !== undefined && out.kind !== 'site') bad('Param "siteSize" requires kind="site".');
      if (out.deathPos && (out.kind !== 'drops' || out.origin)) bad('Use deathPos instead of origin with kind="drops".');
      if (out.kind === 'fluids' && out.name !== undefined) assertEnum(out.name, ['water', 'lava'] as const, 'name');
      if (typeof out.yMin === 'number' && typeof out.yMax === 'number' && out.yMin > out.yMax) {
        bad('Param "yMin" must be <= "yMax".');
      }
      if (out.category !== undefined && out.kind !== undefined && out.kind !== 'entities') {
        bad('Param "category" is only valid when kind is "entities".');
      }
    },
    example: {
      playbook: 'survey',
      params: { targets: ['#ores', 'coal_ore'], radius: 48, cluster: true, avoidHazards: true },
    },
  },

  gather: {
    id: 'gather',
    version: 1,
    stage: 'M3',
    summary: 'Mine, gather or recover drops.',
    returns: '{ status, playbook, confirmed, confirmedByItem?, remaining, remainingByItem?, bookState?, checkpoint?, recovery?, drops?, needed_tool?, minToolTier?, reason?, decision?, stateSummary? }',
    params: {
      item: { kind: 'blockPattern', type: 'string', required: false, description: 'Single target block/item/#tag (resolved via single-source block/harvest catalog).' },
      items: { kind: 'blockPatternList', type: 'string[]', minItems: 1, maxItems: 16, required: false, description: 'Target block/item/#tag list (exclusive with item).' },
      block: { kind: 'blockPattern', type: 'string', required: false, description: 'Explicit block/#tag target.' },
      blocks: { kind: 'blockPatternList', type: 'string[]', minItems: 1, maxItems: 16, required: false, description: 'Explicit block/#tag list (exclusive with block).' },
      quotas: { kind: 'quotas', type: 'Record<Item, positive integer>', required: false, description: 'Require each named item count (1..4096 each); replaces item(s) and scalar count/target/net_gain.' },
      basis: { kind: 'enum', type: 'string', enum: ['stock', 'net_gain'], required: false, description: 'Count carried stock or additional items for each quota (default stock).' },
      workY: { kind: 'number', type: 'integer', integer: true, required: false, min: -64, max: 319, description: 'Preferred working feet Y, independent of yMin/yMax search bounds.' },
      route: { kind: 'enum', type: 'string', enum: ['safe', 'wilderness'], required: false, description: 'Use zero-edit approaches with safe, or budgeted approach edits with wilderness.' },
      roam: { kind: 'boolean', type: 'boolean', required: false, description: 'Move to unvisited frontier when radius>=24 scan is depleted.' },
      maxHops: { kind: 'number', type: 'integer', integer: true, required: false, min: 1, max: 6, description: 'Max frontier moves when roam=true (1..6, default 3).' },
      maxPlaceBudget: { kind: 'number', type: 'integer', integer: true, required: false, min: 0, max: 2000, description: 'Total authorized navigation and lighting placements for the expedition (default 0 for quota/workY jobs).' },
      minEmptySlots: { kind: 'number', type: 'integer', integer: true, required: false, min: 0, max: 36, description: 'Request room recovery below this many empty inventory slots.' },
      target: { kind: 'number', type: 'integer', integer: true, required: false, min: 1, max: 4096, description: 'Target total inventory count.' },
      net_gain: { kind: 'number', type: 'integer', integer: true, required: false, default: 16, min: 1, max: 4096, description: 'Additional units to gain (default 16 when target/count omitted).' },
      count: { kind: 'number', type: 'integer', integer: true, required: false, min: 1, max: 4096, description: 'Additional units across all matching items combined.' },
      radius: { kind: 'number', type: 'integer', integer: true, required: false, default: 48, min: 1, max: 96, description: 'Search radius (1..96).' },
      yMin: { kind: 'number', type: 'integer', integer: true, required: false, min: -64, max: 320, description: 'Min Y (-64..320).' },
      yMax: { kind: 'number', type: 'integer', integer: true, required: false, min: -64, max: 320, description: 'Max Y (-64..320).' },
      anchor: { kind: 'point', type: 'Point', required: false, description: 'Search origin point.' },
      deathPos: { kind: 'point', type: 'Point', required: false, description: 'Recovery search hint instead of anchor.' },
      recoverDrops: { kind: 'boolean', type: 'boolean', required: false, description: 'Pick up live item(s) only; confirm self-pickup and inventory delta. Count defaults to 1, radius to 12.' },
      entityName: { kind: 'registryName', type: 'string', required: false, description: 'Collect the requested item from this mob species instead of mining blocks.' },
      entityId: { kind: 'number', type: 'integer', integer: true, required: false, min: 1, max: 2_147_483_647, description: 'Pin the mob to a loaded entity ID.' },
      minDurability: { kind: 'number', type: 'integer', integer: true, required: false, min: 1, max: 64, description: 'Pickaxe wear reserve before switching or requesting a replacement (default 2).' },
      lightCaves: { kind: 'boolean', type: 'boolean', required: false, description: 'Place a carried torch at a dark underground work site unless false.' },
      collectDrops: { kind: 'boolean', type: 'boolean', required: false, default: true, description: 'Collect mined drops.' },
      maxBreakBudget: { kind: 'number', type: 'integer', integer: true, required: false, min: 1, max: 2000, description: 'Max blocks to break.' },
      maxRetries: { kind: 'number', type: 'integer', integer: true, required: false, min: 0, max: 20, description: 'Max cluster retry budget.' },
      requireDrops: { kind: 'boolean', type: 'boolean', required: false, description: 'Require matching harvest tool.' },
      allowMakeRoom: { kind: 'boolean', type: 'boolean', required: false, description: 'Allow freeing inventory room if full.' },
      allowToolCraft: { kind: 'boolean', type: 'boolean', required: false, description: 'Allow crafting missing pickaxe tiers.' },
      allowDiamondCraft: { kind: 'boolean', type: 'boolean', required: false, description: 'Authorize spending diamonds on tools.' },
      silent: { kind: 'boolean', type: 'boolean', required: false, description: 'Reserved (no-op).' },
    },
    applyDefaults: (out) => {
      if (out.recoverDrops) {
        if (out.item !== undefined && out.count === undefined && out.net_gain === undefined) out.count = 1;
        out.radius ??= 12;
        out.allowMakeRoom ??= false;
      }
      if (out.quotas) out.basis ??= 'stock';
      if (!out.recoverDrops && !out.quotas && out.target === undefined && out.net_gain === undefined && out.count === undefined) {
        out.net_gain = 16;
      }
      if (out.radius === undefined) out.radius = 48;
      if (out.collectDrops === undefined) out.collectDrops = true;
    },
    constraints: (out, raw) => {
      if (raw.item !== undefined && raw.items !== undefined) bad('Provide either "item" or "items", not both.');
      if (raw.block !== undefined && raw.blocks !== undefined) bad('Provide either "block" or "blocks", not both.');
      if (out.deathPos && !out.recoverDrops) bad('Param "deathPos" requires recoverDrops.');
      if (out.deathPos && out.anchor) bad('Provide either "deathPos" or "anchor" with recoverDrops, not both.');
      if (out.recoverDrops) {
        const items = Array.isArray(out.items) ? out.items : (out.item !== undefined ? [out.item] : []);
        if (!items.every((item) => typeof item === 'string' && normalizeRegistryName(item, 'recovery item') === item) ||
            out.block || out.blocks || out.quotas || out.target || out.entityName || out.entityId || out.workY !== undefined ||
            out.collectDrops === false || out.route === 'wilderness') bad('Drop recovery requires exact item names and uses only zero-edit pickup.');
      }
      if (out.quotas && ['item', 'items', 'target', 'net_gain', 'count'].some((key) => raw[key] !== undefined)) {
        bad('Quotas replace item(s) and scalar count/target/net_gain.');
      }
      if (!out.quotas && out.basis !== undefined) bad('Param "basis" requires quotas.');
      if (!out.recoverDrops && !out.quotas && out.item === undefined && out.items === undefined && out.block === undefined && out.blocks === undefined) {
        bad('Param "item" or "items" (or "block"/"blocks") is required.');
      }
      if ((out.entityName || out.entityId) && (!(out.item || out.items || out.quotas) || out.block || out.blocks || out.workY !== undefined)) bad('Mob gathering requires item(s), without a block selector.');
      const goalKinds = [raw.target !== undefined, raw.net_gain !== undefined, raw.count !== undefined].filter(Boolean).length;
      if (goalKinds > 1) bad('Provide at most one of "target", "net_gain", or "count".');
      if (typeof out.yMin === 'number' && typeof out.yMax === 'number' && out.yMin > out.yMax) {
        bad('Param "yMin" must be <= "yMax".');
      }
    },
    example: {
      playbook: 'gather',
      params: { item: '#logs', net_gain: 16 },
    },
  },

  travel: {
    id: 'travel',
    version: 1,
    stage: 'M3',
    summary: 'Reach a point, home or terrain goal.',
    returns: '{ status, playbook, reached?, pos?, distance?, edits?, intent?, selected?, coveredIds?, reason? }',
    params: {
      mode: { kind: 'enum', type: 'string', enum: ['point', 'entity', 'follow', 'return', 'boat', 'swim'], required: false, description: 'Travel mode.' },
      intent: { kind: 'enum', type: 'string', enum: ['exact', 'work_face', 'dry_shore', 'escort', 'retreat_home', 'surface', 'level', 'overland'], required: false, description: 'Point, work face, dry shore, escort, return home, or a terrain goal.' },
      workOp: { kind: 'enum', type: 'string', enum: ['dig', 'use', 'place'], required: false, description: 'Interaction face to approach with intent="work_face" (default use).' },
      to: { kind: 'point', type: 'Point', required: false, description: 'Target world point.' },
      near: { kind: 'intPos', type: 'Pos', required: false, description: 'Target block position to approach.' },
      returnTo: { kind: 'point', type: 'Point', required: false, description: 'Return waypoint coordinates.' },
      home: { kind: 'point', type: 'Point', required: false, description: 'Known home for retreat_home; otherwise use the configured home/base anchor.' },
      baseAnchor: { kind: 'point', type: 'Point', aliasFor: 'home', required: false, description: 'Alias for home.' },
      surface: { kind: 'journey', type: JOURNEY_GOAL_TYPES.surface, required: false, description: 'Optional surface goal bounds; true by default with intent="surface".' },
      level: { kind: 'journey', type: JOURNEY_GOAL_TYPES.level, required: false, description: 'Feet Y and optional horizontal neighborhood for intent="level".' },
      overland: { kind: 'journey', type: JOURNEY_GOAL_TYPES.overland, required: false, description: 'Surface destination (requires intent="overland").' },
      recoverBoat: { kind: 'boolean', type: 'boolean', required: false, default: true, description: 'Recover boat on shore.' },
      entityId: { kind: 'number', type: 'integer', integer: true, required: false, min: 1, max: 2_147_483_647, description: 'Target entity ID.' },
      player: { kind: 'username', type: 'string', required: false, description: 'Target player username.' },
      name: { kind: 'registryName', type: 'string', required: false, description: 'Target entity registry name.' },
      category: { kind: 'enum', type: 'string', enum: ENTITY_CATEGORIES, required: false, description: 'Entity category filter.' },
      anchor: { kind: 'point', type: 'Point', required: false, description: 'Anchor or leash center point.' },
      follow: { kind: 'boolean', type: 'boolean', required: false, description: 'Keep following target entity.' },
      leash: { kind: 'number', type: 'number', required: false, min: 0.5, max: 256, description: 'Max leash distance from anchor.' },
      route: { kind: 'enum', type: 'string', enum: ['safe', 'wilderness'], required: false, default: 'wilderness', description: 'Navigation mode. Defaults to safe for dry_shore and retreat_home.' },
      range: { kind: 'number', type: 'number', required: false, default: 2, min: 0, max: 32, description: 'Arrival radius (0..32). Exact defaults to 0.75; work_face and dry_shore to 3.' },
      radius: { kind: 'number', type: 'integer', integer: true, required: false, min: 1, max: 96, description: 'Entity search radius (1..96).' },
      segmentDist: { kind: 'number', type: 'number', required: false, min: 4, max: 64, description: 'Segmented hop distance (4..64).' },
      steps: { kind: 'number', type: 'integer', integer: true, required: false, min: 1, max: 64, description: 'Follow steps (1..64).' },
      durationMs: { kind: 'number', type: 'integer', integer: true, required: false, min: 0, max: 120_000, description: 'Follow duration window in ms.' },
      maxBreak: { kind: 'number', type: 'integer', integer: true, required: false, min: 0, max: 128, description: 'Max wilderness breaks.' },
      maxPlace: { kind: 'number', type: 'integer', integer: true, required: false, min: 0, max: 128, description: 'Max wilderness placements.' },
      allowBridge: { kind: 'boolean', type: 'boolean', required: false, description: 'Allow bridging (wilderness only).' },
      allowPillar: { kind: 'boolean', type: 'boolean', required: false, description: 'Allow pillaring (wilderness only).' },
      timeoutMs: { kind: 'number', type: 'integer', integer: true, required: false, min: 1_000, max: 1_200_000, description: 'Travel timeout in ms.' },
      silent: { kind: 'boolean', type: 'boolean', required: false, description: 'Reserved (no-op).' },
    },
    applyDefaults: (out) => {
      const intent = typeof out.intent === 'string' ? out.intent : '';
      out.route ??= ['dry_shore', 'retreat_home'].includes(intent) ? 'safe' : 'wilderness';
      out.range ??= intent === 'exact' ? 0.75 : ['work_face', 'dry_shore'].includes(intent) ? 3 : 2;
    },
    constraints: (out) => {
      const intent = typeof out.intent === 'string' ? out.intent : '';
      const mode = typeof out.mode === 'string' ? out.mode : '';
      const primary = ['to', 'near', 'returnTo', 'entityId'].filter((k) => out[k] !== undefined);
      if (primary.length > 1) bad('Provide at most one of "to", "near", "returnTo", or "entityId".');
      const hasAnyTarget = ['to', 'near', 'returnTo', 'entityId', 'player', 'name', 'anchor'].some((k) => out[k] !== undefined);
      const journey = Object.keys(JOURNEY_GOAL_TYPES).filter((k) => out[k] !== undefined);
      if (out.overland !== undefined && intent !== 'overland') bad('Param "overland" requires intent="overland" (or use "to" for standard point travel).');
      if (journey.some(k => k !== intent) || (journey.length && primary.length)) bad('Supply only the target for the matching journey intent.');
      if (out.home && intent !== 'retreat_home') bad('Param "home" requires intent="retreat_home".');
      if (['level', 'overland'].includes(intent) && !journey.length && !primary.length) bad(`${intent} requires a journey or coordinate target.`);
      if (!hasAnyTarget && !journey.length && !['retreat_home', 'surface'].includes(intent)) bad('Provide a point, block, entity or journey target.');
      const hasEntity = out.entityId !== undefined || Boolean(out.player) || Boolean(out.name);
      if (intent === 'escort' && (!hasEntity || (mode && mode !== 'follow'))) bad('Escort requires an entity target and follow mode.');
      if (intent && intent !== 'escort' && (hasEntity || Boolean(out.follow) || ['entity', 'follow'].includes(mode))) bad('This travel intent requires a coordinate target.');
      if (out.workOp && intent !== 'work_face') bad('Param "workOp" requires intent="work_face".');
      if (intent === 'retreat_home' && out.near) bad('Use to, returnTo or anchor for retreat_home.');
      if (intent === 'dry_shore' && out.route !== 'safe') bad('dry_shore requires a safe route.');
      const maxBreak = typeof out.maxBreak === 'number' ? out.maxBreak : 0;
      const maxPlace = typeof out.maxPlace === 'number' ? out.maxPlace : 0;
      if (out.route === 'safe' && (maxBreak > 0 || maxPlace > 0 || out.allowBridge === true || out.allowPillar === true)) {
        bad('Safe routes forbid maxBreak/maxPlace > 0 or allowBridge/allowPillar.');
      }
    },
    example: {
      playbook: 'travel',
      params: { to: { x: 24, y: 64, z: -12 }, route: 'wilderness', range: 2 },
    },
  },

  transfer: {
    id: 'transfer',
    version: 1,
    stage: 'M3',
    summary: 'Sort, restock, give or clear room.',
    returns: '{ status, playbook, confirmed, confirmedByItem?, remaining, chestByCategory?, delivered?, reason? }',
    params: {
      mode: { kind: 'enum', type: 'string', enum: ['stash', 'fetch', 'give', 'make_room', 'sort', 'restock'], required: true, description: 'Sort deposits by category. Restock tops up to the requested inventory total, rather than withdrawing that amount again.' },
      categories: { kind: 'categories', type: 'Record<Category, Pos|string|{pos?,label?,items?}>', required: false, description: 'Storage routes for building, valuables, food, gear, organic. Keys map to coordinates, a literal chest title, or overrides with item names.' },
      items: { kind: 'transferItems', type: 'Array<string|{item,count?}>', required: false, description: 'Items to stash, fetch, or give.' },
      item: { kind: 'registryName', type: 'string', required: false, description: 'Single item name (exclusive with items).' },
      count: { kind: 'number', type: 'integer', integer: true, required: false, min: 1, max: 2304, description: 'Transfer count.' },
      toPlayer: { kind: 'username', type: 'string', required: false, description: 'Recipient username (required for mode="give").' },
      player: { kind: 'username', type: 'string', aliasFor: 'toPlayer', required: false, description: 'Alias for toPlayer.' },
      chestPos: { kind: 'intPos', type: 'Pos', required: false, description: 'Target chest coordinates; make_room uses this chest for surplus instead of discarding.' },
      pos: { kind: 'intPos', type: 'Pos', aliasFor: 'chestPos', required: false, description: 'Alias for chestPos.' },
      chest: { kind: 'intPos', type: 'Pos', aliasFor: 'chestPos', required: false, description: 'Alias for chestPos.' },
      radius: { kind: 'number', type: 'integer', integer: true, required: false, min: 1, max: 64, description: 'Container search radius (1..64).' },
      minEmptySlots: { kind: 'number', type: 'integer', integer: true, required: false, default: 4, min: 0, max: 36, description: 'Minimum empty slots goal.' },
      freeSlots: { kind: 'number', type: 'integer', integer: true, aliasFor: 'minEmptySlots', required: false, min: 0, max: 36, description: 'Alias for minEmptySlots.' },
      keepItems: { kind: 'registryNameList', type: 'string[]', minItems: 0, maxItems: 64, required: false, description: 'Item names protected from stash/drop.' },
      avoidHeading: { kind: 'avoidHeading', type: 'number|Vec2', required: false, description: 'Heading/vector to step away from.' },
      maxDrops: { kind: 'number', type: 'integer', integer: true, required: false, min: 1, max: 64, description: 'Max stacks dropped in make_room.' },
      allowKeepItem: { kind: 'boolean', type: 'boolean', required: false, description: 'Allow giving protected keepItems.' },
      strictCount: { kind: 'boolean', type: 'boolean', required: false, description: 'Require exact count verification.' },
      silent: { kind: 'boolean', type: 'boolean', required: false, description: 'Reserved (no-op).' },
    },
    constraints: (out) => {
      if (out.item !== undefined && out.items !== undefined) {
        bad('Provide either "item" or "items", not both.');
      }
      if (out.mode === 'give' && out.toPlayer === undefined) {
        bad('Param "toPlayer" is required when mode is "give".');
      }
      if (out.mode === 'restock' && !(out.item || out.items)) bad('Restock requires item(s) and uses their counts as inventory targets.');
      if (out.categories && (typeof out.mode !== 'string' || !['sort', 'stash', 'fetch', 'restock'].includes(out.mode))) bad('Category routing requires sort, stash, fetch or restock.');
    },
    example: {
      playbook: 'transfer',
      params: { mode: 'make_room', minEmptySlots: 4, keepItems: ['iron_pickaxe', 'torch'] },
    },
  },

  sustain: {
    id: 'sustain',
    version: 1,
    stage: 'M3',
    summary: 'Ready food, tools, shield and Nether kit.',
    returns: '{ status, playbook, confirmed, remaining, readiness, deficits?, nether?, reason?, stateSummary? }',
    params: {
      needs: { kind: 'enumList', type: 'Array<string>', enum: ['food', 'tool', 'armor', 'weapon', 'shield', 'gear', 'torch', 'rest', 'auto', 'nether_prep'], minItems: 1, maxItems: 10, required: false, description: 'Auto checks food and tools and equips a carried shield. Nether prep checks usable gold armor, food, non-flammable blocks and flint and steel.' },
      minFood: { kind: 'number', type: 'integer', integer: true, required: false, default: 14, min: 1, max: 20, description: 'Minimum food threshold.' },
      foodMinStock: { kind: 'number', type: 'integer', integer: true, required: false, min: 0, max: 64, description: 'Optional minimum carried safe food count after eating and chest restock.' },
      minHealth: { kind: 'number', type: 'number', required: false, default: 12, min: 1, max: 20, description: 'Minimum health threshold.' },
      toolItem: { kind: 'registryName', type: 'string', required: false, description: 'Target tool item to equip or craft.' },
      tool: { kind: 'registryName', type: 'string', aliasFor: 'toolItem', required: false, description: 'Alias for toolItem.' },
      minToolTier: { kind: 'number', type: 'integer', integer: true, required: false, min: 1, max: 5, description: 'Min pickaxe tier integer 1..5 (1=wood..5=netherite).' },
      minDurability: { kind: 'number', type: 'integer', integer: true, required: false, min: 1, max: 64, description: 'Minimum remaining durability for tools and armor (default 3).' },
      netherBlocksMin: { kind: 'number', type: 'integer', integer: true, required: false, min: 1, max: 256, description: 'Minimum solid non-flammable blocks for Nether preparation (default 32).' },
      netherFoodMin: { kind: 'number', type: 'integer', integer: true, required: false, min: 1, max: 64, description: 'Minimum safe food items for Nether preparation (default 8).' },
      craftBudget: { kind: 'registryNameList', type: 'string[]', minItems: 0, maxItems: 32, required: false, description: 'Allowed base materials for crafting.' },
      maxCrafts: { kind: 'number', type: 'integer', integer: true, required: false, min: 0, max: 64, description: 'Max crafting actions (>= 0).' },
      torchMin: { kind: 'number', type: 'integer', integer: true, required: false, min: 0, max: 256, description: 'Minimum torch count target.' },
      count: { kind: 'number', type: 'integer', integer: true, required: false, min: 1, max: 64, description: 'Optional craft repetition count.' },
      bedPos: { kind: 'intPos', type: 'Pos', required: false, description: 'Explicit bed coordinates for rest.' },
      bedRadius: { kind: 'number', type: 'integer', integer: true, required: false, min: 1, max: 64, description: 'Bed search radius (1..64).' },
      sleepWaitMs: { kind: 'number', type: 'integer', integer: true, required: false, min: 0, max: 30_000, description: 'Sleep wait duration in ms.' },
      allowDiamondCraft: { kind: 'boolean', type: 'boolean', required: false, description: 'Authorize diamond crafting.' },
      allowIronCraft: { kind: 'boolean', type: 'boolean', required: false, description: 'Allow iron crafting.' },
      allowPlaceTable: { kind: 'boolean', type: 'boolean', required: false, description: 'Allow placing crafting_table.' },
      allowChestSearch: { kind: 'boolean', type: 'boolean', required: false, description: 'Allow checking nearby chests.' },
      chestSearchRadius: { kind: 'number', type: 'integer', integer: true, required: false, default: 16, min: 1, max: 20, description: 'Chest search radius (1..20).' },
      maxChestPeeks: { kind: 'number', type: 'integer', integer: true, required: false, default: 3, min: 0, max: 3, description: 'Max blind chest peeks (0..3).' },
      maxBreak: { kind: 'number', type: 'integer', integer: true, required: false, min: 0, max: 128, description: 'Optional block break cap (0 forbids digging).' },
      silent: { kind: 'boolean', type: 'boolean', required: false, description: 'Reserved (no-op).' },
    },
    example: {
      playbook: 'sustain',
      params: { needs: ['food', 'tool', 'torch'], minFood: 14, toolItem: 'stone_pickaxe', craftBudget: ['cobblestone', 'oak_planks'], torchMin: 16 },
    },
  },

  produce: {
    id: 'produce',
    version: 1,
    stage: 'M3',
    summary: 'Craft dependencies or smelt.',
    returns: '{ status, playbook, item?, produced?, confirmed, confirmedByItem?, remaining, methodUsed?, stationPos?, reason? }',
    params: {
      item: { kind: 'registryName', type: 'string', required: 'conditional', description: 'Target output item registry name.' },
      count: { kind: 'number', type: 'integer', integer: true, required: false, default: 1, min: 1, max: 2304, description: 'Output quantity to produce.' },
      method: { kind: 'enum', type: 'string', enum: ['craft', 'smelt', 'auto'], required: false, default: 'auto', description: 'Production pipeline.' },
      stationPos: { kind: 'intPos', type: 'Pos', required: false, description: 'Crafting table or furnace position.' },
      furnacePos: { kind: 'intPos', type: 'Pos', aliasFor: 'stationPos', required: false, description: 'Alias for stationPos.' },
      furnacePositions: { kind: 'intPosList', type: 'Pos[]', minItems: 1, maxItems: 16, required: false, description: 'Multi-furnace bank positions for safe round-robin collection (0 empty-slot clicks).' },
      recoverFurnaces: { kind: 'boolean', type: 'boolean', required: false, description: 'When all furnaces in furnacePositions are verified empty and closed, break and collect them.' },
      pos: { kind: 'intPos', type: 'Pos', aliasFor: 'stationPos', required: false, description: 'Alias for stationPos.' },
      input: { kind: 'registryName', type: 'string', required: false, description: 'Explicit smelt input item.' },
      output: { kind: 'registryName', type: 'string', required: false, description: 'Expected smelt output item.' },
      fuelItem: { kind: 'registryName', type: 'string', required: false, description: 'Preferred furnace fuel.' },
      fuel: { kind: 'registryName', type: 'string', aliasFor: 'fuelItem', required: false, description: 'Alias for fuelItem.' },
      useTable: { kind: 'boolean', type: 'boolean', required: false, default: true, description: 'Allow nearby crafting_table.' },
      autoDependencies: { kind: 'boolean', type: 'boolean', required: false, description: 'Resolve missing vanilla recipe dependencies from available inventory (default true).' },
      maxDependencySteps: { kind: 'number', type: 'integer', integer: true, required: false, min: 1, max: 48, description: 'Bound for a planned dependency chain, including final craft batches (default 16).' },
      autoPlaceFurnace: { kind: 'boolean', type: 'boolean', required: false, description: 'When no compatible station is available, place a carried furnace or craft a standard one (default true).' },
      station: { kind: 'enum', type: 'string', enum: ['furnace', 'smoker', 'blast_furnace'], required: false, description: 'Require this furnace variant for smelting.' },
      radius: { kind: 'number', type: 'integer', integer: true, required: false, min: 1, max: 64, description: 'Station search radius (1..64).' },
      maxCraftBatch: { kind: 'number', type: 'integer', integer: true, required: false, min: 1, max: 64, description: 'Max craft reps per batch.' },
      autoPlaceTable: { kind: 'boolean', type: 'boolean', required: false, description: 'Auto-place owned crafting_table.' },
      keepStation: { kind: 'boolean', type: 'boolean', required: false, description: 'Keep auto-placed station instead of reclaiming.' },
      wait: { kind: 'boolean', type: 'boolean', required: false, description: 'If false in smelt mode, return after loading.' },
      collectOnly: { kind: 'boolean', type: 'boolean', required: false, description: 'In smelt mode, re-verify the furnace at stationPos and collect only ready outputs without loading input or fuel.' },
      maxPolls: { kind: 'number', type: 'integer', integer: true, required: false, min: 1, max: 120, description: 'Max furnace poll iterations.' },
      pollMs: { kind: 'number', type: 'integer', integer: true, required: false, min: 1, max: 10_000, description: 'Poll wait interval in ms.' },
      maxBreak: { kind: 'number', type: 'integer', integer: true, required: false, min: 0, max: 128, description: 'Optional block break cap (0 forbids digging).' },
      silent: { kind: 'boolean', type: 'boolean', required: false, description: 'Reserved (no-op).' },
    },
    constraints: (out) => {
      if (out.item === undefined && !(out.method === 'smelt' && out.input !== undefined)) {
        bad('Param "item" is required.');
      }
      if (out.method === 'craft' && out.item === undefined) {
        bad('Param "item" is required when method is "craft".');
      }
      if (out.collectOnly === true) {
        if (out.method !== undefined && out.method !== 'smelt') {
          bad('Param "collectOnly" requires method="smelt".');
        }
        if (out.stationPos === undefined) {
          bad('Param "collectOnly" requires "stationPos".');
        }
      }
    },
    example: {
      playbook: 'produce',
      params: { item: 'bucket', count: 1 },
    },
  },

  place: {
    id: 'place',
    version: 1,
    stage: 'M3',
    summary: 'Build, terraform and move fluids.',
    returns: '{ status, playbook, placed, confirmed, remaining, effects, cleared?, filled?, fluidPos?, waterPos?, sourceCells?, portalIgnited?, reason? }',
    params: {
      block: { kind: 'registryName', type: 'string', required: false, description: 'Block or item to place/use.' },
      item: { kind: 'registryName', type: 'string', required: false, description: 'Inventory item used for placement.' },
      pos: { kind: 'intPos', type: 'Pos', required: false, description: 'Single placement target coordinates.' },
      normal: { kind: 'intPos', type: 'Pos', required: false, description: 'Default placement face normal.' },
      want: { kind: 'want', type: 'object', required: false, description: 'Single-cell placement want spec.' },
      cells: { kind: 'placeCells', type: 'Array<{pos,normal?,want?,block?,item?,posture?}>', required: false, description: 'Ordered targets; each entry requires pos:{x,y,z}.' },
      shapes: { kind: 'placeShapes', type: 'Array<{type,origin,size,block?,openings?}>', required: false, description: 'Building primitives (box|hollow_box|wall|floor) with optional openings.' },
      blueprintId: { kind: 'id', type: 'string', required: false, description: 'Saved blueprint ID to build/resume slice by slice.' },
      scaffold: { kind: 'boolean', type: 'boolean', required: false, description: 'Auto-build and reclaim stepped temporary scaffolds for high blueprint layers (default true).' },
      scaffoldBlock: { kind: 'registryName', type: 'string', required: false, description: 'Preferred cheap solid block for temporary blueprint scaffolds.' },
      maxCells: { kind: 'number', type: 'integer', integer: true, min: 1, max: 240, required: false, description: 'Max blueprint cells placed per slice (default 160).' },
      collect: { kind: 'boolean', type: 'boolean', required: false, description: 'Collect broken blocks in clear mode (used for scaffold cleanup).' },
      mode: { kind: 'enum', type: 'string', enum: ['build', 'light', 'repair', 'ignite', 'level', 'clear', 'fill', 'fluid'], required: false, default: 'build', description: 'Placement behavior mode.' },
      box: { kind: 'box', type: '{min:Pos,max:Pos}', required: false, description: 'Inclusive terraform bounds; at most 4096 observed cells including level clearance/support.' },
      origin: { kind: 'intPos', type: 'Pos', required: false, description: 'Minimum corner for size, or northwest cell for an infinite pool.' },
      size: { kind: 'size', type: '{x,y?,z}', required: false, description: 'Cell counts from origin; y defaults to 1.' },
      targetY: { kind: 'number', type: 'integer', integer: true, required: false, min: -64, max: 317, description: 'Level mode ground Y within the box. Clears at least two cells above it.' },
      fluid: { kind: 'enum', type: 'string', enum: ['water', 'lava'], required: false, description: 'Source fluid for mode="fluid" (default water).' },
      action: { kind: 'enum', type: 'string', enum: ['scoop', 'place', 'infinite_water'], required: false, description: 'Bucket operation for mode="fluid"; place by default.' },
      excavate: { kind: 'boolean', type: 'boolean', required: false, description: 'Dig explicitly targeted natural ground cells before pouring a source.' },
      radius: { kind: 'number', type: 'integer', integer: true, required: false, min: 1, max: 64, description: 'Search/placement radius (1..64).' },
      clearBeforePlace: { kind: 'boolean', type: 'boolean', required: false, description: 'Clear replaceable/soft blocks first.' },
      replaceMismatched: { kind: 'boolean', type: 'boolean', required: false, description: 'Break and replace mismatched blocks.' },
      autoApproach: { kind: 'boolean', type: 'boolean', required: false, description: 'Auto-approach out-of-reach targets.' },
      posture: { kind: 'enum', type: 'string', enum: ['stand', 'sneak'], required: false, description: 'Default placement posture.' },
      ignite: { kind: 'boolean', type: 'boolean', required: false, description: 'Ignite portal frame after placement.' },
      ignitePos: { kind: 'intPos', type: 'Pos', required: false, description: 'Ignition target coordinates.' },
      igniteNormal: { kind: 'intPos', type: 'Pos', required: false, description: 'Ignition face normal.' },
      portalFrame: { kind: 'intPosList', type: 'Pos[]', minItems: 1, maxItems: 128, required: false, description: 'Expected Nether portal interior cells (not obsidian); use ignitePos for the clicked frame block.' },
      silent: { kind: 'boolean', type: 'boolean', required: false, description: 'Reserved (no-op).' },
    },
    constraints: (out) => {
      if (out.mode === 'fluid') {
        if (!out.pos && !out.origin) bad('Fluid transfer requires "pos" or "origin".');
        if (out.pos && out.origin) bad('Provide "pos" or "origin", not both, for fluid transfer.');
        if (out.action === 'infinite_water' && out.fluid === 'lava') bad('Infinite 2x2 pools require water.');
        return;
      }
      if (out.blueprintId !== undefined) {
        if (out.mode !== undefined && out.mode !== 'build' && out.mode !== 'clear') {
          bad('Param "blueprintId" only supports mode "build" or "clear".');
        }
        if (out.cells || out.shapes || out.pos || out.box || out.origin || out.size) {
          bad('Param "blueprintId" is exclusive with cells, shapes, pos, box, origin, and size.');
        }
        return;
      }
      if (typeof out.mode === 'string' && ['level', 'clear', 'fill'].includes(out.mode)) {
        if (out.mode === 'clear' && Array.isArray(out.cells) && out.cells.length > 0) {
          if (out.box || out.origin || out.size) bad('Clear mode accepts either cells or box/origin+size, not both.');
          return;
        }
        if (out.box ? (out.origin || out.size) : !(out.origin && out.size)) bad('Provide a box or origin + size.');
        const { min, max } = (out.box as BoxBounds | undefined)
          ?? validateBounds(boundsFrom(out.origin as Vec3Like, out.size as Record<string, number>));
        if (out.mode === 'level') {
          const y = typeof out.targetY === 'number' ? out.targetY : min.y;
          assertIntRange(y, 'targetY', min.y, Math.min(max.y, 317));
          const volume = (max.x - min.x + 1) * (Math.max(max.y, y + 2) - Math.max(-64, min.y - 1) + 1) * (max.z - min.z + 1);
          if (volume > 4096) bad('Level volume including clearance and support exceeds 4096 cells.');
        }
        return;
      }
      const modeBypass = out.mode === 'light' || out.mode === 'repair' || out.mode === 'ignite' || out.ignite === true;
      if (modeBypass) return;
      const hasDefaultBlock = out.block !== undefined || out.item !== undefined || (isPlainObject(out.want) && out.want.block !== undefined);
      const cellsCoverBlock = Array.isArray(out.cells) && out.cells.length > 0 &&
        out.cells.every((c) => isPlainObject(c) && (c.block !== undefined || c.item !== undefined || (isPlainObject(c.want) && c.want.block !== undefined)));
      const shapesCoverBlock = Array.isArray(out.shapes) && out.shapes.length > 0 &&
        out.shapes.every((s) => isPlainObject(s) && (s.block !== undefined || s.item !== undefined));
      if (!hasDefaultBlock && !cellsCoverBlock && !shapesCoverBlock) {
        bad('Param "block" (or "item" / per-cell block) is required unless mode is light/repair/ignite.');
      }
    },
    example: {
      playbook: 'place',
      params: { block: 'torch', mode: 'light', cells: [{ pos: { x: 10, y: 65, z: -4 } }] },
    },
  },

  tend: {
    id: 'tend',
    version: 1,
    stage: 'M3',
    summary: 'Tend plots, animals and stations.',
    returns: '{ status, playbook, confirmed, remaining, prepared?, planted?, harvested?, replanted?, waterPos?, irrigated?, hydrated?, animals?, pairsFed?, stationPos?, reason? }',
    params: {
      target: { kind: 'blockPattern', type: 'string', required: false, description: 'Single target crop/block name.' },
      targets: { kind: 'blockPatternList', type: 'string[]', minItems: 1, maxItems: 16, required: false, description: 'Target crop/block list (exclusive with target).' },
      action: { kind: 'enum', type: 'string', enum: TEND_ACTIONS, required: false, default: 'harvest', description: 'Prepare tills soil; plant fills empty crop cells; maintain harvests mature crops and fills/repairs plot; barter trades gold ingots with adult piglins.' },
      mode: { kind: 'enum', type: 'string', enum: TEND_ACTIONS, aliasFor: 'action', required: false, description: 'Alias for action.' },
      area: { kind: 'area', type: '{min:Pos,max:Pos}|{origin:Pos,size:{x,z}}', required: false, description: 'Inclusive one-layer ground footprint (up to 256 cells). Harvest keeps sugar cane bases and melon/pumpkin stems.' },
      origin: { kind: 'intPos', type: 'Pos', required: false, description: 'Min ground cell (must pair with size).' },
      size: { kind: 'size', type: '{x,z}', required: false, description: 'Ground footprint from origin (paired with origin).' },
      waterCenter: { kind: 'intPos', type: 'Pos', required: false, description: 'Require a known water source and reserve this ground cell. irrigated counts source reach; hydrated counts observed farmland moisture > 0.' },
      pos: { kind: 'intPos', type: 'Pos', required: false, description: 'Explicit station or block position for interact.' },
      openWindow: { kind: 'boolean', type: 'boolean', required: false, description: 'Verify and close the workstation or villager window before returning its type.' },
      radius: { kind: 'number', type: 'integer', integer: true, required: false, default: 12, min: 1, max: 96, description: 'Search radius (1..96; default 4 for prepare/plant/maintain, 12 for harvest).' },
      replantItem: { kind: 'registryName', type: 'string', required: false, description: 'Seed/crop item to replant.' },
      replant: { kind: 'boolean', type: 'boolean', required: false, description: 'Replant after harvest.' },
      limit: { kind: 'number', type: 'integer', integer: true, required: false, min: 1, max: 256, description: 'Max work cells in a farm pass (already satisfied cells do not count), or max block/entity interactions.' },
      maxActions: { kind: 'number', type: 'integer', integer: true, aliasFor: 'limit', required: false, min: 1, max: 256, description: 'Alias for limit.' },
      entityId: { kind: 'number', type: 'integer', integer: true, required: false, min: 1, max: 2_147_483_647, description: 'Target entity ID.' },
      entityIds: { kind: 'entityIds', type: 'integer[]', required: false, description: 'Distinct animal IDs to tend (e.g. from survey pens).' },
      cooldowns: { kind: 'cooldowns', type: 'Array<{entityId,readyAfter,mateId?}>', required: false, description: 'Reuse animals receipt entries to skip recently fed animals; readyAfter is Unix milliseconds.' },
      entityName: { kind: 'registryName', type: 'string', required: false, description: 'Target entity registry name.' },
      item: { kind: 'registryName', type: 'string', required: false, description: 'Held item for entity interaction.' },
      crop: { kind: 'blockPattern', type: 'string', required: false, description: 'Single crop name alias.' },
      crops: { kind: 'blockPatternList', type: 'string[]', minItems: 1, maxItems: 16, required: false, description: 'Crop list alias.' },
      silent: { kind: 'boolean', type: 'boolean', required: false, description: 'Reserved (no-op).' },
    },
    applyDefaults: (out) => {
      out.action ??= 'harvest';
      const action = typeof out.action === 'string' ? out.action : 'harvest';
      out.radius ??= ['prepare', 'plant', 'maintain'].includes(action) || out.waterCenter ? 4 : action === 'barter' ? 16 : 12;
    },
    constraints: (out, raw) => {
      const action = typeof out.action === 'string' ? out.action : '';
      if (raw.target !== undefined && raw.targets !== undefined) bad('Provide either "target" or "targets", not both.');
      if (raw.crop !== undefined && raw.crops !== undefined) bad('Provide either "crop" or "crops", not both.');
      if (out.area ? (out.origin || out.size) : Boolean(out.origin) !== Boolean(out.size)) bad('Provide area or origin + size.');
      const area = (out.area as BoxBounds | undefined)
        ?? (out.origin ? validateBounds(boundsFrom(out.origin as Vec3Like, out.size as Record<string, number>), true, 'area') : undefined);
      if (area || out.waterCenter || ['prepare', 'plant', 'maintain'].includes(action)) {
        if (!['harvest', 'replant', 'prepare', 'plant', 'maintain'].includes(action)) bad('Area is only valid for crop actions.');
        if ((Array.isArray(out.crops) ? out.crops.length : 0) > 1 || (Array.isArray(out.targets) ? out.targets.length : 0) > 1) bad('Choose one crop per farm area.');
        const w = out.waterCenter as Vec3Like | undefined;
        if (w && area && (w.y !== area.min.y || w.x < area.min.x || w.x > area.max.x || w.z < area.min.z || w.z > area.max.z)) {
          bad('waterCenter must be within the ground area.');
        }
      }
      if (out.pos && action !== 'interact') bad('pos requires action="interact".');
      if (out.openWindow && !((action === 'interact' && out.pos) || action === 'interact_entity')) bad('openWindow requires a station position or entity interaction.');
      if (out.entityId && out.entityIds) bad('Provide "entityId" or "entityIds", not both.');
      if ((out.entityIds || out.cooldowns) && !['breed', 'shear', 'milk'].includes(action)) bad('entityIds/cooldowns require an animal action.');
    },
    example: {
      playbook: 'tend',
      params: { target: 'wheat', action: 'harvest', radius: 12, replantItem: 'wheat_seeds' },
    },
  },
});

/**
 * Map of all accepted parameter keys per playbook (canonical keys and aliases).
 */
export const CONTRACT_PARAM_KEYS: Readonly<Record<string, readonly string[]>> = deepFreeze(
  Object.fromEntries(PLAYBOOK_ID_TUPLE.map((id) => [id, Object.keys(PLAYBOOK_SPECS[id].params)]))
);

function buildCatalogDescriptor(spec: PlaybookSpec): PlaybookCatalogDescriptor {
  const paramsSchema: Record<string, PlaybookCatalogParamSchema> = {};
  const defaults: Record<string, unknown> = {};
  for (const [key, pSpec] of Object.entries(spec.params)) {
    if (pSpec.aliasFor) continue;
    paramsSchema[key] = {
      type: pSpec.type,
      required: Boolean(pSpec.required),
      ...(pSpec.default !== undefined && { default: pSpec.default }),
      ...(pSpec.min !== undefined && { min: pSpec.min }),
      ...(pSpec.max !== undefined && { max: pSpec.max }),
      ...(pSpec.enum !== undefined && { enum: [...pSpec.enum] }),
      description: pSpec.description,
    };
    if (pSpec.default !== undefined) defaults[key] = pSpec.default;
  }
  return {
    id: spec.id,
    version: spec.version,
    stage: spec.stage,
    summary: spec.summary,
    returns: spec.returns,
    paramsSchema,
    defaults,
    example: spec.example,
  };
}

/**
 * Single source of truth for the 8 M3 survival playbook descriptors compiled from PLAYBOOK_SPECS.
 */
export const PLAYBOOK_CATALOG: readonly PlaybookCatalogDescriptor[] = deepFreeze(
  PLAYBOOK_ID_TUPLE.map((id) => buildCatalogDescriptor(PLAYBOOK_SPECS[id]))
);

const PLAYBOOK_MAP: Readonly<Record<string, PlaybookCatalogDescriptor>> = Object.freeze(
  Object.fromEntries(PLAYBOOK_CATALOG.map((spec) => [spec.id, spec]))
);

/**
 * Look up a playbook descriptor safely (prototype keys return null).
 */
export function getPlaybookSpec(id: unknown): PlaybookCatalogDescriptor | null {
  return typeof id === 'string' && Object.hasOwn(PLAYBOOK_MAP, id) ? PLAYBOOK_MAP[id] : null;
}

/**
 * Validate and canonically normalize parameters for a named playbook (`version === 1`).
 */
export function validatePlaybookParams(id: unknown, rawParams: unknown = {}, version: unknown = 1): Record<string, unknown> {
  if (typeof id !== 'string' || !Object.hasOwn(PLAYBOOK_SPECS, id)) {
    bad(`Unknown playbook "${String(id)}". Allowed: ${PLAYBOOK_IDS.join(', ')}.`);
  }
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || version !== 1) {
    bad(`Unsupported playbook version "${String(version)}"; only version 1 is supported.`);
  }
  assertPlainObject(rawParams, 'params');

  const playbookId = id as PlaybookId;
  const spec = PLAYBOOK_SPECS[playbookId];
  const allowedKeys = CONTRACT_PARAM_KEYS[playbookId];
  rejectUnknownKeys(rawParams, allowedKeys, 'params');

  const out: Record<string, unknown> = {};
  const paramEntries = Object.entries(spec.params);
  // Validate canonical parameters first so alias conflicts compare normalized values accurately.
  for (const [key, pSpec] of paramEntries) {
    if (pSpec.aliasFor) continue;
    if (rawParams[key] !== undefined) {
      out[key] = validateParamValue(rawParams[key], pSpec, key, rawParams);
    }
  }
  for (const [key, pSpec] of paramEntries) {
    if (!pSpec.aliasFor || rawParams[key] === undefined) continue;
    const normalizedVal = validateParamValue(rawParams[key], pSpec, key, rawParams);
    const targetKey = pSpec.aliasFor;
    if (out[targetKey] !== undefined) {
      if (canonicalJson(out[targetKey]) !== canonicalJson(normalizedVal)) {
        bad(`Conflicting parameters "${key}" and "${targetKey}".`);
      }
    } else {
      out[targetKey] = normalizedVal;
    }
  }

  for (const [key, pSpec] of paramEntries) {
    if (!pSpec.aliasFor && pSpec.required === true && out[key] === undefined) {
      bad(`Param "${key}" is required.`);
    }
  }

  if (typeof spec.applyDefaults === 'function') {
    spec.applyDefaults(out, rawParams);
  } else {
    for (const [key, pSpec] of paramEntries) {
      if (!pSpec.aliasFor && pSpec.default !== undefined && out[key] === undefined) {
        out[key] = pSpec.default;
      }
    }
  }

  if (typeof spec.constraints === 'function') {
    spec.constraints(out, rawParams);
  }
  return out;
}

export const PLAYBOOK_VALIDATORS: Readonly<Record<string, (raw?: unknown) => Record<string, unknown>>> = Object.freeze(
  Object.fromEntries(PLAYBOOK_ID_TUPLE.map((id) => [id, (raw: unknown = {}) => validatePlaybookParams(id, raw, 1)]))
);

/**
 * Validate and canonically normalize a `run_script` invocation (`code` OR `playbook`).
 * Note: `version` is optional and defaults to `1`.
 */
export function normalizeRunScriptInvocation(args: unknown): RunScriptInvocation {
  if (!isPlainObject(args)) {
    bad('run_script arguments must be a plain object.');
  }
  const hasCode = args.code !== undefined;
  const hasPlaybook = args.playbook !== undefined;
  if (hasCode && hasPlaybook) {
    bad('Provide either "code" or "playbook", not both.');
  }
  if (!hasCode && !hasPlaybook) {
    bad('Provide either "code" or "playbook".');
  }

  if (hasCode) {
    if (args.params !== undefined) bad('Param "params" is only valid with "playbook".');
    if (args.version !== undefined) bad('Param "version" is only valid with "playbook".');
    if (typeof args.code !== 'string' || args.code.trim().length === 0) {
      bad('Param "code" must be a non-empty string.');
    }
    return {
      mode: 'code',
      code: args.code,
      keyParts: ['code', args.code],
    };
  }

  const version = args.version === undefined ? 1 : args.version;
  const rawParams = args.params === undefined ? {} : args.params;
  const validated = validatePlaybookParams(args.playbook, rawParams, version);
  const normalizedParams = canonicalize(validated) as Record<string, unknown>;
  const playbook = args.playbook as PlaybookId;

  return {
    mode: 'playbook',
    playbook,
    version: 1,
    params: normalizedParams,
    keyParts: ['playbook', playbook, 1, canonicalJson(normalizedParams)],
  };
}
