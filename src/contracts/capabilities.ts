import { ERROR_CODES, ContractError } from './errors.js';
import { LIMITS } from './protocol.js';
import {
  bad,
  assertPlainObject,
  assertBoolean,
  assertFiniteNumber,
  assertIntRange,
  assertNumberRange,
  normalizeRegistryName,
  normalizeBlockPattern,
  assertPropsMap,
  assertIntPos,
  assertPoint,
  assertEnum,
  assertUsername,
  rejectUnknownKeys,
  assertItemRef,
  assertPrepSteps,
} from './validators.js';

export const JOURNEY_GOAL_TYPES = Object.freeze({
  surface: 'boolean|{ minY?: number; skyClearance?: number }',
  level: '{ y: number; near?: { x: number; y?: number; z: number }; range?: number }',
  overland: '{ x: number; y?: number; z: number; range?: number }',
});

function horizontalPoint(raw: Record<string, unknown>, name: string) {
  const { x, y, z } = assertPoint({ x: raw.x, y: raw.y === undefined ? 0 : raw.y, z: raw.z }, name);
  return { x, ...(raw.y !== undefined && { y }), z };
}

export function validateJourneyGoal(kind: 'surface' | 'level' | 'overland', raw: unknown) {
  if (kind === 'surface' && typeof raw === 'boolean') return raw;
  assertPlainObject(raw, kind);
  if (kind === 'surface') {
    rejectUnknownKeys(raw, ['minY', 'skyClearance'], kind);
    if (raw.minY !== undefined) assertNumberRange(raw.minY, 'surface.minY', -64, 320);
    // Validated and preserved for contract compatibility; currently unread by Goals.surface/openSky.
    if (raw.skyClearance !== undefined) assertNumberRange(raw.skyClearance, 'surface.skyClearance', 0, 384);
    return { ...raw };
  }
  const out: Record<string, unknown> = {};
  if (kind === 'level') {
    rejectUnknownKeys(raw, ['y', 'near', 'range'], kind);
    assertNumberRange(raw.y, 'level.y', -64, 320);
    out.y = raw.y;
    if (raw.near !== undefined) {
      assertPlainObject(raw.near, 'level.near');
      rejectUnknownKeys(raw.near, ['x', 'y', 'z'], 'level.near');
      out.near = horizontalPoint(raw.near, 'level.near');
    }
  } else {
    rejectUnknownKeys(raw, ['x', 'y', 'z', 'range'], kind);
    Object.assign(out, horizontalPoint(raw, kind));
  }
  if (raw.range !== undefined) {
    assertNumberRange(raw.range, `${kind}.range`, 0, 8);
    out.range = raw.range;
  }
  return out;
}

function assertDistinctIntPositions(list: unknown, name: string, max = 32) {
  if (!Array.isArray(list) || list.length < 1 || list.length > max) {
    bad(`Param "${name}" must contain 1..${max} positions.`);
  }
  const seen = new Set<string>();
  const out = [];
  for (const raw of list) {
    const p = assertIntPos(raw, name);
    const k = `${p.x},${p.y},${p.z}`;
    if (seen.has(k)) bad(`Duplicate position in "${name}": ${k}.`);
    seen.add(k);
    out.push(p);
  }
  return out;
}

export interface CapabilityParamSpec {
  name: string;
  type: string;
  required: boolean;
  default?: unknown;
  description: string;
}

export type CapabilityDomain = 'sense' | 'move' | 'act' | 'items';
export type CapabilityDedupKey = 'none' | 'move' | 'entity_or_pos' | 'pos' | 'window' | 'item' | 'id';
export type CapabilitySideEffects = 'none' | 'chat' | 'posture' | 'movement' | 'inventory' | 'world' | 'combat';

export const CAPABILITY_DOMAINS: readonly CapabilityDomain[] = Object.freeze(['sense', 'move', 'act', 'items'] as const);

export interface CapabilityDefinition {
  id: string;
  namespace: string;
  method: string;
  kind: 'read' | 'write';
  domain: CapabilityDomain;
  dedupKey: CapabilityDedupKey;
  recoverable: boolean;
  acquiresWriteLease: boolean;
  sideEffects: CapabilitySideEffects;
  rateLimited?: 'say';
  signature: string;
  summary: string;
  params: CapabilityParamSpec[];
  returns: string;
  validate: (opts?: unknown) => Record<string, unknown>;
}

function defCap({ name, kind, domain, dedupKey, recoverable, sideEffects, rateLimited, signature, summary, params, returns, validate }: {
  name: string;
  kind: 'read' | 'write';
  domain: CapabilityDomain;
  dedupKey: CapabilityDedupKey;
  recoverable: boolean;
  sideEffects: CapabilitySideEffects;
  rateLimited?: 'say';
  signature: string;
  summary: string;
  params: CapabilityParamSpec[];
  returns: string;
  validate: (opts?: unknown) => Record<string, unknown>;
}): CapabilityDefinition {
  return Object.freeze({
    id: `mc.${name}`,
    namespace: name,
    method: name,
    kind,
    domain,
    dedupKey,
    recoverable,
    acquiresWriteLease: kind === 'write',
    sideEffects,
    ...(rateLimited !== undefined && { rateLimited }),
    signature,
    summary,
    params,
    returns,
    validate,
  });
}

const DESTINATIONS = ['hand', 'off-hand', 'head', 'torso', 'legs', 'feet'];
const BLOCK_CATEGORIES = ['hostile', 'passive', 'player'];

/**
 * Single source of truth for V5 keyboard/mouse script capability whitelist,
 * strict argument validation, and auto-generated API docs under plugin/.
 */
export const SCRIPT_CAPABILITIES = Object.freeze([
  defCap({
    name: 'observe',
    kind: 'read',
    domain: 'sense',
    dedupKey: 'none',
    recoverable: true,
    sideEffects: 'none',
    signature: 'mc.observe(opts?: { what?: "state"|"blocks"|"scan"|"window"|"box"|"containers"; positions?: Pos[]; radius?: number; origin?: Point; min?: Pos; max?: Pos; includeProps?: boolean }): Promise<ObserveResult>',
    summary: 'Inspect own state, blocks, scan or containers. Window playerSlots use canonical slot numbers and expose windowSlot for clicks in the current window.',
    params: [
      { name: 'what', type: '"state"|"blocks"|"scan"|"window"|"box"|"containers"', required: false, default: 'state', description: 'Observation view to read.' },
      { name: 'positions', type: 'Pos[]', required: false, default: undefined, description: 'Required when what is "blocks" (1..128 distinct integer coords within 48m).' },
      { name: 'radius', type: 'number', required: false, default: LIMITS.SCAN_AROUND_DEFAULT_RADIUS, description: `Grid/container radius when what is "scan" (${LIMITS.SCAN_AROUND_MIN_RADIUS}..${LIMITS.SCAN_AROUND_MAX_RADIUS}) or "containers" (1..64).` },
      { name: 'origin', type: 'Point', required: false, description: 'Optional search center for remembered containers.' },
      { name: 'min', type: 'Pos', required: false, default: undefined, description: 'Minimum integer corner when what is "box".' },
      { name: 'max', type: 'Pos', required: false, default: undefined, description: 'Maximum integer corner when what is "box" (volume <= 4096 cells).' },
      { name: 'includeProps', type: 'boolean', required: false, default: false, description: 'Include raw block properties (blocks) or palette entries (box).' },
    ],
    returns: 'Snapshot | BlocksResult | BoxResult | ScanAroundResult | WindowSnapshot | ContainersResult',
    validate: (opts: unknown = {}) => {
      assertPlainObject(opts, 'opts');
      rejectUnknownKeys(opts, ['what', 'positions', 'radius', 'origin', 'min', 'max', 'includeProps']);
      const what = opts.what ?? 'state';
      assertEnum(what, ['state', 'blocks', 'scan', 'window', 'box', 'containers'], 'what');
      if (opts.origin !== undefined && what !== 'containers') bad('Param "origin" is only valid for containers.');
      if (opts.includeProps !== undefined) assertBoolean(opts.includeProps, 'includeProps');
      if (what === 'blocks') {
        if (opts.positions === undefined) bad('Param "positions" is required when what is "blocks".');
        if (opts.radius !== undefined) bad('Param "radius" is only valid when what is "scan" or "containers".');
        if (opts.min !== undefined || opts.max !== undefined) bad('Params "min"/"max" are only valid when what is "box".');
        return {
          what,
          positions: assertDistinctIntPositions(opts.positions, 'positions', 128),
          ...(opts.includeProps !== undefined && { includeProps: opts.includeProps }),
        };
      }
      if (opts.positions !== undefined) bad('Param "positions" is only valid when what is "blocks".');
      if (what === 'box') {
        if (opts.radius !== undefined) bad('Param "radius" is only valid when what is "scan" or "containers".');
        if (opts.min === undefined || opts.max === undefined) bad('Params "min" and "max" are required when what is "box".');
        const min = assertIntPos(opts.min, 'min');
        const max = assertIntPos(opts.max, 'max');
        if (min.x > max.x || min.y > max.y || min.z > max.z) bad('Box "min" must be <= "max" on all axes.');
        const vol = (max.x - min.x + 1) * (max.y - min.y + 1) * (max.z - min.z + 1);
        if (vol < 1 || vol > 4096) bad('Box volume must be in 1..4096 cells.');
        return {
          what,
          min,
          max,
          ...(opts.includeProps !== undefined && { includeProps: opts.includeProps }),
        };
      }
      if (opts.min !== undefined || opts.max !== undefined) bad('Params "min"/"max" are only valid when what is "box".');
      if (opts.includeProps !== undefined) bad('Param "includeProps" is only valid when what is "blocks" or "box".');
      if (what === 'scan') {
        const radius = opts.radius ?? LIMITS.SCAN_AROUND_DEFAULT_RADIUS;
        assertIntRange(radius, 'radius', LIMITS.SCAN_AROUND_MIN_RADIUS, LIMITS.SCAN_AROUND_MAX_RADIUS);
        return { what, radius };
      }
      if (what === 'containers') {
        if (opts.radius !== undefined) assertIntRange(opts.radius, 'radius', 1, 64);
        return { what, ...(opts.radius !== undefined && { radius: opts.radius }),
          ...(opts.origin !== undefined && { origin: assertPoint(opts.origin, 'origin') }) };
      }
      if (opts.radius !== undefined) bad('Param "radius" is only valid when what is "scan" or "containers".');
      return { what };
    },
  }),
  defCap({
    name: 'find',
    kind: 'read',
    domain: 'sense',
    dedupKey: 'none',
    recoverable: true,
    sideEffects: 'none',
    signature: 'mc.find(opts: { kind: "blocks"|"entities"|"drops"|"recipes"; name?: string; names?: string[]; radius?: number; limit?: number; exposedOnly?: boolean|"open_face"|"open_air"; useTable?: boolean; yMin?: number; yMax?: number; origin?: Point; props?: Record<string, string|number|boolean>; cluster?: boolean; category?: "hostile"|"passive"|"player"; username?: string }): Promise<FindResult>',
    summary: 'Search loaded chunks for blocks (single, multi-name, #tags, property filter, or clustered veins), nearby entities, ground drops, or craftable recipes without moving.',
    params: [
      { name: 'kind', type: '"blocks"|"entities"|"drops"|"recipes"', required: true, description: 'What kind of world/recipe object to search.' },
      { name: 'name', type: 'string', required: false, default: undefined, description: 'Target registry name or #tag (#ores, #logs, #fluids, #stations, #beds).' },
      { name: 'names', type: 'string[]', required: false, default: undefined, description: '1..16 block names or #tags (exclusive with name).' },
      { name: 'radius', type: 'number', required: false, default: 24, description: 'Search radius within loaded chunks (1..96).' },
      { name: 'limit', type: 'number', required: false, default: 16, description: 'Maximum matches (1..128).' },
      { name: 'exposedOnly', type: 'boolean|"open_face"|"open_air"', required: false, default: false, description: 'true: non-opaque face; "open_face": open face (incl. water); "open_air": open air face (excl. water).' },
      { name: 'useTable', type: 'boolean', required: false, default: true, description: 'For recipes: include recipes needing nearby crafting_table.' },
      { name: 'yMin', type: 'number', required: false, default: undefined, description: 'Optional minimum Y bound for block search (-64..320).' },
      { name: 'yMax', type: 'number', required: false, default: undefined, description: 'Optional maximum Y bound for block search (-64..320).' },
      { name: 'origin', type: 'Point', required: false, default: undefined, description: 'Optional origin point for radius and sorting.' },
      { name: 'props', type: 'object', required: false, default: undefined, description: 'Optional block state property filter (e.g. { level: 0 } for source fluids).' },
      { name: 'cluster', type: 'boolean', required: false, default: false, description: 'Group adjacent matching blocks into clustered veins/pools.' },
      { name: 'category', type: '"hostile"|"passive"|"player"', required: false, default: undefined, description: 'Optional entity category filter when kind="entities".' },
      { name: 'username', type: 'string', required: false, description: 'Exact username (1..64 characters) when kind="entities". Filters tracked entities before the result limit.' },
    ],
    returns: 'Array<Match> | { recipes: Array<RecipeSummary> }',
    validate: (opts: unknown) => {
      assertPlainObject(opts, 'opts');
      rejectUnknownKeys(opts, ['kind', 'name', 'names', 'radius', 'limit', 'exposedOnly', 'useTable', 'yMin', 'yMax', 'origin', 'props', 'cluster', 'category', 'username']);
      assertEnum(opts.kind, ['blocks', 'entities', 'drops', 'recipes'] as const, 'kind');
      if (opts.name !== undefined && opts.names !== undefined) bad('Provide either "name" or "names", not both.');
      if (opts.kind === 'blocks' && opts.name === undefined && opts.names === undefined) {
        bad('Param "name" or "names" is required when kind is "blocks".');
      }
      const name = opts.name !== undefined
        ? (opts.kind === 'blocks' ? normalizeBlockPattern(opts.name, 'name') : normalizeRegistryName(opts.name, 'name'))
        : undefined;
      let names;
      if (opts.names !== undefined) {
        if (opts.kind !== 'blocks') bad('Param "names" is only valid when kind is "blocks".');
        if (!Array.isArray(opts.names) || opts.names.length < 1 || opts.names.length > 16) {
          bad('Param "names" must be an array of 1..16 block names or #tags.');
        }
        names = opts.names.map((item) => normalizeBlockPattern(item, 'names[]'));
      }
      const radius = opts.radius ?? 24;
      const limit = opts.limit ?? 16;
      const exposedOnly = opts.exposedOnly === undefined ? false : opts.exposedOnly;
      const useTable = opts.useTable ?? true;
      assertIntRange(radius, 'radius', 1, 96);
      assertIntRange(limit, 'limit', 1, 128);
      if (typeof exposedOnly !== 'boolean' && exposedOnly !== 'open_face' && exposedOnly !== 'open_air') {
        bad('Param "exposedOnly" must be a boolean, "open_face", or "open_air".');
      }
      assertBoolean(useTable, 'useTable');
      if (opts.yMin !== undefined) assertIntRange(opts.yMin, 'yMin', -64, 320);
      if (opts.yMax !== undefined) assertIntRange(opts.yMax, 'yMax', -64, 320);
      if (opts.yMin !== undefined && opts.yMax !== undefined && opts.yMin > opts.yMax) bad('Param "yMin" must be <= "yMax".');
      const origin = opts.origin !== undefined ? assertPoint(opts.origin, 'origin') : undefined;
      const props = opts.props !== undefined ? assertPropsMap(opts.props, 'props') : undefined;
      if (opts.cluster !== undefined) assertBoolean(opts.cluster, 'cluster');
      if (opts.category !== undefined) {
        if (opts.kind !== 'entities') bad('Param "category" is only valid when kind is "entities".');
        assertEnum(opts.category, BLOCK_CATEGORIES, 'category');
      }
      if (opts.username !== undefined && opts.kind !== 'entities') {
        bad('Param "username" is only valid when kind is "entities".');
      }
      if (opts.kind !== 'blocks' && (opts.yMin !== undefined || opts.yMax !== undefined || opts.props !== undefined || opts.cluster !== undefined)) {
        bad('Params "yMin", "yMax", "props", and "cluster" are only valid when kind is "blocks".');
      }
      return {
        kind: opts.kind,
        ...(name !== undefined && { name }),
        ...(names !== undefined && { names }),
        radius,
        limit,
        exposedOnly,
        useTable,
        ...(opts.yMin !== undefined && { yMin: opts.yMin }),
        ...(opts.yMax !== undefined && { yMax: opts.yMax }),
        ...(origin !== undefined && { origin }),
        ...(props !== undefined && { props }),
        ...(opts.cluster !== undefined && { cluster: opts.cluster }),
        ...(opts.category !== undefined && { category: opts.category }),
        ...(opts.username !== undefined && { username: assertUsername(opts.username) }),
      };
    },
  }),
  defCap({
    name: 'wait',
    kind: 'read',
    domain: 'sense',
    dedupKey: 'none',
    recoverable: true,
    sideEffects: 'none',
    signature: 'mc.wait(opts?: { durationMs?: number; until?: "block"|"inventory"|"window"|"drop" }): Promise<WaitResult>',
    summary: 'Wait without sending game packets for a bounded duration or until the next server event.',
    params: [
      { name: 'durationMs', type: 'number', required: false, default: 500, description: 'Wait duration in ms (0..15000).' },
      { name: 'until', type: '"block"|"inventory"|"window"|"drop"', required: false, default: undefined, description: 'Optional event type to wake early on.' },
    ],
    returns: '{ status, waitedMs, event, effects }',
    validate: (opts: unknown = {}) => {
      assertPlainObject(opts, 'opts');
      rejectUnknownKeys(opts, ['durationMs', 'until']);
      const durationMs = opts.durationMs ?? 500;
      assertIntRange(durationMs, 'durationMs', 0, 15_000);
      if (opts.until !== undefined) assertEnum(opts.until, ['block', 'inventory', 'window', 'drop'] as const, 'until');
      return { durationMs, ...(opts.until !== undefined && { until: opts.until }) };
    },
  }),
  defCap({
    name: 'look',
    kind: 'write',
    domain: 'move',
    dedupKey: 'id',
    recoverable: true,
    sideEffects: 'posture',
    signature: 'mc.look(opts: { to?: Point; yaw?: number; pitch?: number; entityId?: number; instant?: boolean }): Promise<LookResult>',
    summary: 'Turn head/camera toward coordinates, angles, or a loaded entity without walking (instant work-aim by default).',
    params: [
      { name: 'to', type: 'Point', required: false, default: undefined, description: 'World point to look at.' },
      { name: 'yaw', type: 'number', required: false, default: undefined, description: 'Target yaw in radians.' },
      { name: 'pitch', type: 'number', required: false, default: undefined, description: 'Target pitch in radians.' },
      { name: 'entityId', type: 'number', required: false, default: undefined, description: 'Entity ID to face.' },
      { name: 'instant', type: 'boolean', required: false, default: true, description: 'Use immediate wire aim (<5ms) vs smooth camera turn (false).' },
    ],
    returns: '{ status, yaw, pitch, effects }',
    validate: (opts: unknown) => {
      assertPlainObject(opts, 'opts');
      rejectUnknownKeys(opts, ['to', 'yaw', 'pitch', 'entityId', 'instant']);
      if (opts.instant !== undefined) assertBoolean(opts.instant, 'instant');
      const extra = opts.instant !== undefined ? { instant: opts.instant } : {};
      const hasTo = opts.to !== undefined;
      const hasYaw = opts.yaw !== undefined;
      const hasPitch = opts.pitch !== undefined;
      const hasEntity = opts.entityId !== undefined;
      const modes = [hasTo, hasYaw || hasPitch, hasEntity].filter(Boolean).length;
      if (modes !== 1) bad('Provide exactly one of { to }, { yaw/pitch }, or { entityId }.');
      if (hasTo) return { to: assertPoint(opts.to, 'to'), ...extra };
      if (hasEntity) {
        assertIntRange(opts.entityId, 'entityId', 1, 2147483647);
        return { entityId: opts.entityId, ...extra };
      }
      if (hasYaw) assertFiniteNumber(opts.yaw, 'yaw');
      if (hasPitch) assertFiniteNumber(opts.pitch, 'pitch');
      return { ...(hasYaw && { yaw: opts.yaw }), ...(hasPitch && { pitch: opts.pitch }), ...extra };
    },
  }),
  defCap({
    name: 'control',
    kind: 'write',
    domain: 'move',
    dedupKey: 'id',
    recoverable: true,
    sideEffects: 'posture',
    signature: 'mc.control(opts: { action: "forward"|"back"|"left"|"right"|"jump"|"sneak"|"sprint"|"dismount"|"wake"; active?: boolean; durationMs?: number }): Promise<ControlResult>',
    summary: 'Hold a movement/posture control, dismount a vehicle, or wake from bed.',
    params: [
      { name: 'action', type: '"forward"|"back"|"left"|"right"|"jump"|"sneak"|"sprint"|"dismount"|"wake"', required: true, description: 'Control action.' },
      { name: 'active', type: 'boolean', required: false, default: true, description: 'Whether control is pressed (released automatically after durationMs).' },
      { name: 'durationMs', type: 'number', required: false, default: 250, description: 'Hold duration in ms (0..5000).' },
    ],
    returns: '{ status, action?, active?, dismounted?, woke?, effects }',
    validate: (opts: unknown) => {
      assertPlainObject(opts, 'opts');
      rejectUnknownKeys(opts, ['action', 'active', 'durationMs']);
      assertEnum(opts.action, ['forward', 'back', 'left', 'right', 'jump', 'sneak', 'sprint', 'dismount', 'wake'] as const, 'action');
      const active = opts.active ?? true;
      const durationMs = opts.durationMs ?? 250;
      assertBoolean(active, 'active');
      assertIntRange(durationMs, 'durationMs', 0, 5000);
      return { action: opts.action, active, durationMs };
    },
  }),
  defCap({
    name: 'move',
    kind: 'write',
    domain: 'move',
    dedupKey: 'move',
    recoverable: true,
    sideEffects: 'movement',
    signature: `mc.move(opts: { to?: Point; near?: Pos; entityId?: number; awayFrom?: Point; work?: { op: "dig"|"use"|"place"; targets: Point[]; reach?: number; specs?: ({ block?: string; props?: object }|null)[]; jump?: boolean }; surface?: ${JOURNEY_GOAL_TYPES.surface}; level?: ${JOURNEY_GOAL_TYPES.level}; overland?: ${JOURNEY_GOAL_TYPES.overland}; distance?: number; range?: number; route?: "safe"|"wilderness"; maxBreak?: number; maxPlace?: number; allowParkour?: boolean; allowLongParkour?: boolean; allowBridge?: boolean; allowPillar?: boolean; leash?: { pos: Point; radius: number }; timeoutMs?: number }): Promise<MoveResult>`,
    summary: 'Navigate to a point, reach band, work face or journey goal, or retreat. Safe allows natural clearance and a shore foothold; wilderness adds budgeted digs, bridges and pillars.',
    params: [
      { name: 'to', type: 'Point', required: false, default: undefined, description: 'Destination coordinates.' },
      { name: 'near', type: 'Pos', required: false, default: undefined, description: 'Block cell to move within interaction reach of.' },
      { name: 'entityId', type: 'number', required: false, default: undefined, description: 'Entity ID to approach.' },
      { name: 'awayFrom', type: 'Point', required: false, default: undefined, description: 'Threat/origin point to move away from.' },
      { name: 'distance', type: 'number', required: false, default: 8, description: 'Retreat distance when using awayFrom (1..32).' },
      { name: 'range', type: 'number', required: false, default: 1.5, description: 'Arrival tolerance radius (0..8; defaults to 3 for near, 1.5 otherwise).' },
      { name: 'work', type: '{ op: "dig"|"use"|"place"; targets: Point[]; reach?: number }', required: false, description: 'Alternative to to/near/entityId/awayFrom. Approach a stance covering nearby work faces (1..32 distinct cells); place targets are destination cells. IDs use "x,y,z".' },
      { name: 'surface', type: JOURNEY_GOAL_TYPES.surface, required: false, description: 'Reach dry ground under open sky, optionally at or above minY.' },
      { name: 'level', type: JOURNEY_GOAL_TYPES.level, required: false, description: 'Reach dry footing at feet Y; near and range limit the horizontal search.' },
      { name: 'overland', type: JOURNEY_GOAL_TYPES.overland, required: false, description: 'Reach dry ground under open sky within a horizontal range of X/Z; optional Y constrains feet height.' },
      { name: 'route', type: '"safe"|"wilderness"', required: false, default: 'wilderness', description: 'safe=natural clearance/shore foothold; wilderness=budgeted dig/bridge/pillar.' },
      { name: 'maxBreak', type: 'number', required: false, default: undefined, description: 'Break budget: safe 0..2 (default 0); wilderness 0..128 (default 16).' },
      { name: 'maxPlace', type: 'number', required: false, default: undefined, description: 'Place budget: safe 0..1 (default 0); wilderness 0..64 (default 16).' },
      { name: 'allowParkour', type: 'boolean', required: false, default: true, description: 'Allow jumping 1-2 block gaps.' },
      { name: 'allowLongParkour', type: 'boolean', required: false, default: true, description: 'Allow 3-block and vertical gap jumps.' },
      { name: 'allowBridge', type: 'boolean', required: false, default: undefined, description: 'Allow sneak-bridging across air/water/lava gaps (wilderness only).' },
      { name: 'allowPillar', type: 'boolean', required: false, default: undefined, description: 'Allow upward pillaring with scaffold blocks (wilderness only).' },
      { name: 'leash', type: '{ pos: Point, radius: number }', required: false, default: undefined, description: 'Optional anchor leash sphere { pos, radius } constraining movement within radius (0.5..256).' },
      { name: 'timeoutMs', type: 'number', required: false, default: undefined, description: 'Optional navigation timeout in ms (1000..120000); omit for distance-based estimate / 30s default.' },
    ],
    returns: '{ status, reached, pos, distance, edits, effects, reason?, diagnosis?, frontier?, retryOn?, selected?, coveredIds? }',
    validate: (opts: unknown) => {
      assertPlainObject(opts, 'opts');
      const targetKeys = ['to', 'near', 'entityId', 'awayFrom', 'work', ...Object.keys(JOURNEY_GOAL_TYPES)];
      rejectUnknownKeys(opts, [...targetKeys, 'distance', 'range', 'route', 'maxBreak', 'maxPlace', 'allowParkour', 'allowLongParkour', 'allowBridge', 'allowPillar', 'leash', 'timeoutMs']);
      const targets = targetKeys.filter((k) => opts[k] !== undefined);
      if (targets.length !== 1) bad(`Provide exactly one move target: ${targetKeys.join(', ')}.`);
      const route = opts.route ?? 'wilderness';
      assertEnum(route, ['safe', 'wilderness'] as const, 'route');
      const distance = opts.distance ?? 8;
      const range = opts.range ?? (opts.near !== undefined ? 3 : 1.5);
      const safe = route === 'safe';
      const maxBreak = opts.maxBreak ?? (safe ? 0 : 16);
      const maxPlace = opts.maxPlace ?? (safe ? 0 : 16);
      assertIntRange(distance, 'distance', 1, 32);
      assertNumberRange(range, 'range', 0, 8);
      assertIntRange(maxBreak, 'maxBreak', 0, safe ? 2 : 128);
      assertIntRange(maxPlace, 'maxPlace', 0, safe ? 1 : 64);
      if (opts.timeoutMs !== undefined) assertIntRange(opts.timeoutMs, 'timeoutMs', 1000, 120_000);
      for (const k of ['allowParkour', 'allowLongParkour', 'allowBridge', 'allowPillar']) {
        if (opts[k] !== undefined) assertBoolean(opts[k], k);
      }
      if (safe && (opts.allowBridge === true || opts.allowPillar === true)) {
        bad('Safe routes forbid allowBridge/allowPillar.');
      }
      const out: Record<string, unknown> = { route, distance, range, maxBreak, maxPlace };
      if (opts.timeoutMs !== undefined) out.timeoutMs = opts.timeoutMs;
      for (const k of ['allowParkour', 'allowLongParkour', 'allowBridge', 'allowPillar']) {
        if (opts[k] !== undefined) out[k] = opts[k];
      }
      if (opts.leash !== undefined) {
        assertPlainObject(opts.leash, 'leash');
        rejectUnknownKeys(opts.leash, ['pos', 'radius'], 'leash');
        const pos = assertPoint(opts.leash.pos, 'leash.pos');
        assertNumberRange(opts.leash.radius, 'leash.radius', 0.5, 256);
        out.leash = { pos, radius: opts.leash.radius };
      }
      if (opts.work !== undefined) {
        assertPlainObject(opts.work, 'work');
        const { op, targets, reach, specs, jump } = opts.work;
        rejectUnknownKeys(opts.work, ['op', 'targets', 'reach', 'specs', 'jump'], 'work');
        assertEnum(op, ['dig', 'use', 'place'], 'work.op');
        if (!Array.isArray(targets) || targets.length < 1 || targets.length > 32) bad('Param "work.targets" must contain 1..32 points.');
        const points = targets.map(p => assertPoint(p, 'work.targets'));
        if (new Set(points.map(p => [p.x, p.y, p.z].map(Math.floor).join(','))).size !== points.length) {
          bad('Param "work.targets" must reference distinct block cells.');
        }
        if (reach !== undefined) assertNumberRange(reach, 'work.reach', .1, op === 'dig' ? 4.5 : 4);
        if (jump !== undefined && typeof jump !== 'boolean') bad('Param "work.jump" must be a boolean.');
        let validatedSpecs: Array<{ block?: string; props?: Record<string, string | number | boolean> } | null> | undefined;
        if (specs !== undefined) {
          if (!Array.isArray(specs) || specs.length !== points.length) bad('Param "work.specs" must match work.targets length.');
          validatedSpecs = specs.map((entry) => {
            if (entry === null || entry === undefined) return null;
            assertPlainObject(entry, 'work.specs[]');
            rejectUnknownKeys(entry, ['block', 'props'], 'work.specs[]');
            const clean: { block?: string; props?: Record<string, string | number | boolean> } = {};
            if (entry.block !== undefined) {
              if (typeof entry.block !== 'string' || !entry.block) bad('Param "work.specs[].block" must be a non-empty string.');
              clean.block = entry.block;
            }
            if (entry.props !== undefined) {
              assertPlainObject(entry.props, 'work.specs[].props');
              const propsClean: Record<string, string | number | boolean> = {};
              for (const [k, v] of Object.entries(entry.props)) {
                if (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean') {
                  bad(`Param "work.specs[].props.${k}" must be string, number, or boolean.`);
                }
                propsClean[k] = v;
              }
              clean.props = propsClean;
            }
            return clean;
          });
        }
        out.work = {
          op,
          targets: points,
          ...(reach !== undefined && { reach }),
          ...(validatedSpecs !== undefined && { specs: validatedSpecs }),
          ...(jump !== undefined && { jump }),
        };
      }
      if (opts.to !== undefined) out.to = assertPoint(opts.to, 'to');
      if (opts.near !== undefined) out.near = assertIntPos(opts.near, 'near');
      if (opts.awayFrom !== undefined) out.awayFrom = assertPoint(opts.awayFrom, 'awayFrom');
      if (opts.entityId !== undefined) {
        assertIntRange(opts.entityId, 'entityId', 1, 2147483647);
        out.entityId = opts.entityId;
      }
      if (Object.hasOwn(JOURNEY_GOAL_TYPES, targets[0])) out[targets[0]] = validateJourneyGoal(targets[0] as 'surface' | 'level' | 'overland', opts[targets[0]]);
      return out;
    },
  }),
  defCap({
    name: 'equip',
    kind: 'write',
    domain: 'items',
    dedupKey: 'item',
    recoverable: true,
    sideEffects: 'inventory',
    signature: 'mc.equip(opts: { item?: string; slot?: number; itemRef?: ItemRef; destination?: "hand"|"off-hand"|"head"|"torso"|"legs"|"feet" }): Promise<EquipResult>',
    summary: 'Select a hotbar slot or move an item (or exact itemRef) into hand, off-hand, or armor slot with server confirmation.',
    params: [
      { name: 'item', type: 'string', required: false, default: undefined, description: 'Item registry name from inventory.' },
      { name: 'slot', type: 'number', required: false, default: undefined, description: 'Specific player slot index (0..45).' },
      { name: 'itemRef', type: 'ItemRef', required: false, default: undefined, description: 'Generation-bound exact item handle from observe.' },
      { name: 'destination', type: '"hand"|"off-hand"|"head"|"torso"|"legs"|"feet"', required: false, default: undefined, description: 'Target equipment slot ("offhand" alias accepted).' },
    ],
    returns: '{ status, item, destination, equipped, effects, dispatch?, reason? }',
    validate: (opts: unknown) => {
      assertPlainObject(opts, 'opts');
      rejectUnknownKeys(opts, ['item', 'slot', 'itemRef', 'destination']);
      if (opts.item === undefined && opts.slot === undefined && opts.itemRef === undefined) {
        bad('Provide "item", "slot", or "itemRef".');
      }
      const out: Record<string, unknown> = {};
      if (opts.item !== undefined) out.item = normalizeRegistryName(opts.item, 'item');
      if (opts.slot !== undefined) {
        assertIntRange(opts.slot, 'slot', 0, 45);
        out.slot = opts.slot;
      }
      if (opts.itemRef !== undefined) out.itemRef = assertItemRef(opts.itemRef, 'itemRef');
      if (opts.destination !== undefined) {
        const dest = opts.destination === 'offhand' ? 'off-hand' : opts.destination;
        assertEnum(dest, DESTINATIONS, 'destination');
        out.destination = dest;
      }
      return out;
    },
  }),
  defCap({
    name: 'use',
    kind: 'write',
    domain: 'act',
    dedupKey: 'entity_or_pos',
    recoverable: false,
    sideEffects: 'world',
    signature: 'mc.use(opts: { via: "held"|"block"|"entity"; hand?: "main"|"off"; held?: string; itemRef?: ItemRef; prep?: PrepStep[]; posture?: "stand"|"sneak"; gesture?: "tap"|"hold"|"release"|"cancel"|"fire"; holdMs?: number; aim?: object; want?: object; autoApproach?: boolean; timeoutMs?: number }): Promise<UseResult>',
    summary: 'Unified right-click / item-use across held items, blocks, and entities, with optional itemRef check and atomic prep.',
    params: [
      { name: 'via', type: '"held"|"block"|"entity"', required: true, description: 'Interaction receiver channel.' },
      { name: 'hand', type: '"main"|"off"', required: false, default: 'main', description: 'Hand used for the gesture.' },
      { name: 'held', type: 'string', required: false, default: undefined, description: 'Optional assertion on held item name before dispatch.' },
      { name: 'itemRef', type: 'ItemRef', required: false, default: undefined, description: 'Optional exact held item handle fence.' },
      { name: 'prep', type: 'PrepStep[]', required: false, default: undefined, description: 'Single-lease checkpointed prep steps (equip/offhand/shield/aim) before use.' },
      { name: 'posture', type: '"stand"|"sneak"', required: false, default: undefined, description: 'Optional posture override (defaults to stand when non-interactive; auto-sneaks on interactive block placement when omitted).' },
      { name: 'gesture', type: '"tap"|"hold"|"release"|"cancel"|"fire"', required: false, default: 'tap', description: 'Mouse gesture (hold/release/cancel/fire require via="held"; "fire" aims with ballistic lead and shoots bow or crossbow).' },
      { name: 'holdMs', type: 'number', required: false, default: 0, description: 'Hold duration ms (0..15000) for via="held", gesture="hold": 0 stays active until release/cancel; >0 releases after delay.' },
      { name: 'aim', type: 'object', required: false, default: undefined, description: 'Target aim details: { pos } is the target placement cell (with want.block) or clicked/fluid cell; { pos, normal, cursor? } selects an exact block/ignition face or adjacent pour cell on full blocks; fluidSource overrides bucket scoop/pour cell; point overrides look target; entityId/localPoint target an entity.' },
      { name: 'want', type: 'object', required: false, default: undefined, description: 'Expected verification evidence (block, props, portalFrame, window, targetProps).' },
      { name: 'autoApproach', type: 'boolean', required: false, default: false, description: 'If true, allow bounded zero-edit approach before returning out_of_reach.' },
      { name: 'timeoutMs', type: 'number', required: false, default: 1500, description: 'Server confirmation timeout in ms (100..15000).' },
    ],
    returns: '{ status, dispatch, effects, confirmed, observed, missingEvidence, fencedCells, window?, portal? }',
    validate: (opts: unknown) => {
      assertPlainObject(opts, 'opts');
      rejectUnknownKeys(opts, ['via', 'hand', 'held', 'itemRef', 'prep', 'posture', 'gesture', 'holdMs', 'aim', 'want', 'autoApproach', 'timeoutMs']);
      assertEnum(opts.via, ['held', 'block', 'entity'] as const, 'via');
      const hand = opts.hand ?? 'main';
      const gesture = opts.gesture ?? 'tap';
      const holdMs = opts.holdMs ?? 0;
      const timeoutMs = opts.timeoutMs ?? 1500;
      assertEnum(hand, ['main', 'off'] as const, 'hand');
      if (opts.posture !== undefined) assertEnum(opts.posture, ['stand', 'sneak'] as const, 'posture');
      assertEnum(gesture, ['tap', 'hold', 'release', 'cancel', 'fire'] as const, 'gesture');
      assertIntRange(holdMs, 'holdMs', 0, 15_000);
      assertIntRange(timeoutMs, 'timeoutMs', 100, 15_000);
      if (opts.autoApproach !== undefined) assertBoolean(opts.autoApproach, 'autoApproach');
      if (opts.via !== 'held' && gesture !== 'tap') bad('Gestures hold/release/cancel/fire are only valid with via="held".');

      const out: Record<string, unknown> = { via: opts.via, hand, gesture, holdMs, timeoutMs };
      if (opts.posture !== undefined) out.posture = opts.posture;
      if (opts.autoApproach !== undefined) out.autoApproach = opts.autoApproach;
      if (opts.held !== undefined) out.held = normalizeRegistryName(opts.held, 'held');
      if (opts.itemRef !== undefined) out.itemRef = assertItemRef(opts.itemRef, 'itemRef');
      if (opts.prep !== undefined) out.prep = assertPrepSteps(opts.prep, 'prep');

      let parsedAim: Record<string, unknown> | undefined;
      if (opts.aim !== undefined) {
        assertPlainObject(opts.aim, 'aim');
        rejectUnknownKeys(opts.aim, ['pos', 'point', 'normal', 'cursor', 'fluidSource', 'entityId', 'localPoint'], 'aim');
        const aim: Record<string, unknown> = {};
        if (opts.aim.pos !== undefined) aim.pos = assertIntPos(opts.aim.pos, 'aim.pos');
        if (opts.aim.fluidSource !== undefined) aim.fluidSource = assertIntPos(opts.aim.fluidSource, 'aim.fluidSource');
        if (opts.aim.normal !== undefined) aim.normal = assertIntPos(opts.aim.normal, 'aim.normal');
        if (opts.aim.point !== undefined) aim.point = assertPoint(opts.aim.point, 'aim.point');
        if (opts.aim.cursor !== undefined) aim.cursor = assertPoint(opts.aim.cursor, 'aim.cursor');
        if (opts.aim.localPoint !== undefined) aim.localPoint = assertPoint(opts.aim.localPoint, 'aim.localPoint');
        if (opts.aim.entityId !== undefined) {
          assertIntRange(opts.aim.entityId, 'aim.entityId', 1, 2147483647);
          aim.entityId = opts.aim.entityId;
        }
        parsedAim = aim;
        out.aim = aim;
      }

      if (opts.via === 'block' && !parsedAim?.pos) bad('via="block" requires aim.pos.');
      if (opts.via === 'entity' && parsedAim?.entityId === undefined) bad('via="entity" requires aim.entityId.');

      if (opts.want !== undefined) {
        assertPlainObject(opts.want, 'want');
        rejectUnknownKeys(opts.want, ['block', 'props', 'portalFrame', 'window', 'targetProps'], 'want');
        const want: Record<string, unknown> = {};
        if (opts.want.block !== undefined) want.block = normalizeRegistryName(opts.want.block, 'want.block');
        if (opts.want.props !== undefined) {
          assertPlainObject(opts.want.props, 'want.props');
          want.props = { ...opts.want.props };
        }
        if (opts.want.portalFrame !== undefined) {
          want.portalFrame = assertDistinctIntPositions(opts.want.portalFrame, 'want.portalFrame', 128);
        }
        if (opts.want.window !== undefined) {
          assertBoolean(opts.want.window, 'want.window');
          want.window = opts.want.window;
        }
        if (opts.want.targetProps !== undefined) {
          assertPlainObject(opts.want.targetProps, 'want.targetProps');
          want.targetProps = { ...opts.want.targetProps };
        }
        out.want = want;
      }
      if (opts.via === 'held' && gesture === 'tap') {
        const heldName = typeof out.held === 'string' ? out.held : '';
        const allowedHeldBlockTools = /^(?:flint_and_steel|fire_charge|bone_meal|shears|brush|ender_eye|compass|recovery_compass|spyglass|goat_horn|.*_bucket|bucket|.*_hoe|.*_axe|.*_shovel|.*_spawn_egg|.*_dye|.*_bottle|potion|splash_potion|lingering_potion|ender_pearl|snowball|egg|experience_bottle|firework_rocket|fishing_rod|carrot_on_a_stick|warped_fungus_on_a_stick|lead|name_tag|saddle)$/;
        const wantsBlockPlacement = Boolean(out.want && typeof (out.want as Record<string, unknown>).block === 'string');
        const aimsBlockFaceWithPlaceable = Boolean(
          parsedAim?.pos &&
          parsedAim?.normal &&
          heldName &&
          !allowedHeldBlockTools.test(heldName),
        );
        if (wantsBlockPlacement || aimsBlockFaceWithPlaceable) {
          throw new ContractError(
            ERROR_CODES.BAD_ARGUMENT,
            'via="held" tap cannot place blocks reliably and lacks server block placement verification.',
            {
              hint: 'To place blocks, use mc.use({ via: "block", aim: { pos }, want: { block } }) or the "place" playbook instead of via="held" tap.',
              details: { dispatch: 'notSent', wholeCallNotSent: true, reason: 'use_via_block_for_placement' },
            },
          );
        }
      }
      return out;
    },
  }),
  defCap({
    name: 'dig',
    kind: 'write',
    domain: 'act',
    dedupKey: 'pos',
    recoverable: false,
    sideEffects: 'world',
    signature: 'mc.dig(opts: { pos: Pos; expectedBlock?: string; requireDrops?: boolean; collect?: boolean; autoApproach?: boolean; timeoutMs?: number }): Promise<DigResult>',
    summary: 'Break one authorized block within reach using the best server-backed tool and await server confirmation (opt-in drop pickup).',
    params: [
      { name: 'pos', type: 'Pos', required: true, description: 'Target block coordinates.' },
      { name: 'expectedBlock', type: 'string', required: false, description: 'Expected live block name. Unloaded, air, and changed blocks are refused before digging.' },
      { name: 'requireDrops', type: 'boolean', required: false, default: false, description: 'Refuse breaking if equipped/owned tools cannot harvest loot.' },
      { name: 'collect', type: 'boolean', required: false, default: false, description: 'If true, run post-break pickup sweep (default false skips mandatory wait).' },
      { name: 'autoApproach', type: 'boolean', required: false, default: true, description: 'Whether to auto-approach if target is initially out of reach.' },
      { name: 'timeoutMs', type: 'number', required: false, default: 30_000, description: 'Dig timeout in ms (1000..60000).' },
    ],
    returns: '{ status, pos, block, dug, broken, obtained, effects, dispatch?, reason? }',
    validate: (opts: unknown) => {
      assertPlainObject(opts, 'opts');
      rejectUnknownKeys(opts, ['pos', 'expectedBlock', 'requireDrops', 'collect', 'autoApproach', 'timeoutMs']);
      const pos = assertIntPos(opts.pos, 'pos');
      const requireDrops = opts.requireDrops ?? false;
      const timeoutMs = opts.timeoutMs ?? 30_000;
      assertBoolean(requireDrops, 'requireDrops');
      if (opts.collect !== undefined) assertBoolean(opts.collect, 'collect');
      if (opts.autoApproach !== undefined) assertBoolean(opts.autoApproach, 'autoApproach');
      assertIntRange(timeoutMs, 'timeoutMs', 1000, 60_000);
      return {
        pos,
        ...(opts.expectedBlock !== undefined && { expectedBlock: normalizeRegistryName(opts.expectedBlock, 'expectedBlock') }),
        requireDrops,
        ...(opts.collect !== undefined && { collect: opts.collect }),
        ...(opts.autoApproach !== undefined && { autoApproach: opts.autoApproach }),
        timeoutMs,
      };
    },
  }),
  defCap({
    name: 'attack',
    kind: 'write',
    domain: 'act',
    dedupKey: 'entity_or_pos',
    recoverable: true,
    sideEffects: 'combat',
    signature: 'mc.attack(opts?: { entityId?: number; target?: string; radius?: number; maxHits?: number; timeoutMs?: number; mode?: "melee"|"ranged"|"auto"; itemRef?: ItemRef; prep?: PrepStep[] }): Promise<AttackResult>',
    summary: 'Approach/aim and attack a legal non-player entity via melee/ranged/auto with optional itemRef weapon and atomic prep.',
    params: [
      { name: 'entityId', type: 'number', required: false, default: undefined, description: 'Optional specific entity ID.' },
      { name: 'target', type: 'string', required: false, default: undefined, description: 'Optional entity name, e.g. "zombie".' },
      { name: 'radius', type: 'number', required: false, default: 12, description: 'Search radius (1..32).' },
      { name: 'maxHits', type: 'number', required: false, default: 4, description: 'Maximum melee swings or shots (1..12).' },
      { name: 'timeoutMs', type: 'number', required: false, default: 15_000, description: 'Attack timeout in ms (1000..30000).' },
      { name: 'mode', type: '"melee"|"ranged"|"auto"', required: false, default: 'melee', description: 'Combat mode: melee, ranged (bow/crossbow), or auto.' },
      { name: 'itemRef', type: 'ItemRef', required: false, default: undefined, description: 'Optional exact weapon handle to equip/verify before attacking.' },
      { name: 'prep', type: 'PrepStep[]', required: false, default: undefined, description: 'Single-lease checkpointed prep steps (equip/offhand/shield/aim) before attacking.' },
    ],
    returns: '{ status, target, hits, confirmedHits, killed, killCredit, effects }',
    validate: (opts: unknown = {}) => {
      assertPlainObject(opts, 'opts');
      rejectUnknownKeys(opts, ['entityId', 'target', 'radius', 'maxHits', 'timeoutMs', 'mode', 'itemRef', 'prep']);
      const target = opts.target !== undefined ? normalizeRegistryName(opts.target, 'target') : undefined;
      if (target === 'player') {
        throw new ContractError(ERROR_CODES.POLICY_DENIED, 'Players are never valid combat targets.');
      }
      const radius = opts.radius ?? 12;
      const maxHits = opts.maxHits ?? 4;
      const timeoutMs = opts.timeoutMs ?? 15_000;
      assertIntRange(radius, 'radius', 1, 32);
      assertIntRange(maxHits, 'maxHits', 1, 12);
      assertIntRange(timeoutMs, 'timeoutMs', 1000, 30_000);
      const out: Record<string, unknown> = { radius, maxHits, timeoutMs };
      if (opts.mode !== undefined) {
        assertEnum(opts.mode, ['melee', 'ranged', 'auto'], 'mode');
        out.mode = opts.mode;
      }
      if (opts.entityId !== undefined) {
        assertIntRange(opts.entityId, 'entityId', 1, 2147483647);
        out.entityId = opts.entityId;
      }
      if (target !== undefined) out.target = target;
      if (opts.itemRef !== undefined) out.itemRef = assertItemRef(opts.itemRef, 'itemRef');
      if (opts.prep !== undefined) out.prep = assertPrepSteps(opts.prep, 'prep');
      return out;
    },
  }),
  defCap({
    name: 'drop',
    kind: 'write',
    domain: 'items',
    dedupKey: 'item',
    recoverable: false,
    sideEffects: 'inventory',
    signature: 'mc.drop(opts: { slot?: number; item?: string; count?: number; toPlayer?: string; toEntityId?: number; auto?: boolean; stepAway?: boolean; allowKeepItem?: boolean; keepItems?: string[]; avoidHeading?: { x: number; z: number } }): Promise<DropResult>',
    summary: 'Drop items by slot/item (or auto=true drops a full non-keep junk stack to free a slot, optionally stepping away).',
    params: [
      { name: 'slot', type: 'number', required: false, default: undefined, description: 'Inventory slot (9..44).' },
      { name: 'item', type: 'string', required: false, default: undefined, description: 'Item registry name if slot is omitted.' },
      { name: 'count', type: 'number', required: false, default: 1, description: 'Drop count (1..64; omit when auto=true to drop full stack).' },
      { name: 'toPlayer', type: 'string', required: false, default: undefined, description: 'Visible player username to face when dropping (incompatible with stepAway=true).' },
      { name: 'toEntityId', type: 'number', required: false, default: undefined, description: 'Visible target entity ID to aim drop toward directly (e.g. piglin barter; incompatible with toPlayer/stepAway).' },
      { name: 'auto', type: 'boolean', required: false, default: false, description: 'Drop a full non-keep junk stack automatically.' },
      { name: 'stepAway', type: 'boolean', required: false, default: false, description: 'Step away along a clear corridor after dropping (incompatible with toPlayer).' },
      { name: 'allowKeepItem', type: 'boolean', required: false, default: false, description: 'Explicitly allow dropping or giving an item protected by keepItems.' },
      { name: 'keepItems', type: 'string[]', required: false, default: undefined, description: 'Additional item registry names protected from dropping (merged additively with profile keepItems).' },
      { name: 'avoidHeading', type: '{ x: number, z: number }', required: false, default: undefined, description: 'Optional horizontal XZ direction to avoid tossing toward.' },
    ],
    returns: '{ status, slot, item, count, entityId, entityIds?, stepAwayPos?, steppedAway?, effects }',
    validate: (opts: unknown) => {
      assertPlainObject(opts, 'opts');
      rejectUnknownKeys(opts, ['slot', 'item', 'count', 'toPlayer', 'toEntityId', 'auto', 'stepAway', 'allowKeepItem', 'keepItems', 'avoidHeading']);
      const auto = opts.auto ?? false;
      assertBoolean(auto, 'auto');
      if (!auto && opts.slot === undefined && opts.item === undefined) bad('Provide "slot" or "item".');
      const out: Record<string, unknown> = {};
      if (opts.count !== undefined || !auto) {
        const count = opts.count ?? 1;
        assertIntRange(count, 'count', 1, 64);
        out.count = count;
      }
      if (opts.auto !== undefined) out.auto = auto;
      if (opts.stepAway !== undefined) {
        assertBoolean(opts.stepAway, 'stepAway');
        out.stepAway = opts.stepAway;
      }
      if (opts.allowKeepItem !== undefined) {
        assertBoolean(opts.allowKeepItem, 'allowKeepItem');
        out.allowKeepItem = opts.allowKeepItem;
      }
      if (opts.keepItems !== undefined) {
        if (!Array.isArray(opts.keepItems) || opts.keepItems.length > 64) {
          bad('Param "keepItems" must be an array of 0..64 item names.');
        }
        out.keepItems = opts.keepItems.map((entry) => {
          if (typeof entry !== 'string' || !entry.trim()) {
            bad('Each entry in "keepItems" must be a non-empty string.');
          }
          return normalizeRegistryName(entry, 'keepItems[]');
        });
      }
      if (opts.avoidHeading !== undefined) {
        assertPlainObject(opts.avoidHeading, 'avoidHeading');
        rejectUnknownKeys(opts.avoidHeading, ['x', 'z'], 'avoidHeading');
        assertFiniteNumber(opts.avoidHeading.x, 'avoidHeading.x');
        assertFiniteNumber(opts.avoidHeading.z, 'avoidHeading.z');
        if (Math.hypot(opts.avoidHeading.x, opts.avoidHeading.z) <= 1e-6) {
          bad('Param "avoidHeading" must have non-zero (x, z) magnitude.');
        }
        out.avoidHeading = {
          x: opts.avoidHeading.x === 0 ? 0 : opts.avoidHeading.x,
          z: opts.avoidHeading.z === 0 ? 0 : opts.avoidHeading.z,
        };
      }
      if (opts.slot !== undefined) {
        assertIntRange(opts.slot, 'slot', 9, 44);
        out.slot = opts.slot;
      }
      if (opts.item !== undefined) out.item = normalizeRegistryName(opts.item, 'item');
      if (opts.toPlayer !== undefined) {
        if (typeof opts.toPlayer !== 'string' || !/^[A-Za-z0-9_]{1,16}$/.test(opts.toPlayer)) {
          bad('Invalid player username for toPlayer.');
        }
        out.toPlayer = opts.toPlayer;
      }
      if (opts.toEntityId !== undefined) {
        assertIntRange(opts.toEntityId, 'toEntityId', 1, 2_147_483_647);
        out.toEntityId = opts.toEntityId;
      }
      if (out.toPlayer !== undefined && out.toEntityId !== undefined) {
        bad('Params "toPlayer" and "toEntityId" cannot be combined.');
      }
      if ((out.toPlayer !== undefined || out.toEntityId !== undefined) && out.stepAway === true) {
        bad('Params "toPlayer"/"toEntityId" and "stepAway: true" cannot be combined.');
      }
      return out;
    },
  }),
  defCap({
    name: 'window',
    kind: 'write',
    domain: 'items',
    dedupKey: 'window',
    recoverable: false,
    sideEffects: 'inventory',
    signature: 'mc.window(opts: { action: "click"|"quickMove"|"move"|"craft"|"close"|"inspect_slots"|"slot_options"|"place_recipe"; slot?: number; from?: number; to?: number; count?: number; button?: "left"|"right"; item?: string; itemRef?: ItemRef; useTable?: boolean; recipe?: (string|null)[]; windowId?: number; generation?: number }): Promise<WindowResult>',
    summary: 'Cursor-safe slot ops, transfers, crafting/manual place_recipe, slot inspection, or closing on active window.',
    params: [
      { name: 'action', type: '"click"|"quickMove"|"move"|"craft"|"close"|"inspect_slots"|"slot_options"|"place_recipe"', required: true, description: 'Window operation. changedSlots reports confirmed deltas at window-relative indices.' },
      { name: 'slot', type: 'number', required: false, default: undefined, description: 'Window-relative slot index for click, quickMove, or slot_options (0..90).' },
      { name: 'from', type: 'number', required: false, default: undefined, description: 'Source slot index for move (0..90).' },
      { name: 'to', type: 'number', required: false, default: undefined, description: 'Destination slot index for move (0..90).' },
      { name: 'count', type: 'number', required: false, default: undefined, description: 'Count to transfer in move or craft/place_recipe repetitions (1..64).' },
      { name: 'button', type: '"left"|"right"', required: false, default: 'left', description: 'Mouse button for click.' },
      { name: 'item', type: 'string', required: false, default: undefined, description: 'Target item name for craft, place_recipe, or slot_options.' },
      { name: 'itemRef', type: 'ItemRef', required: false, default: undefined, description: 'Optional generation-bound itemRef fence for click/quickMove/move/slot_options.' },
      { name: 'useTable', type: 'boolean', required: false, default: true, description: 'For craft/place_recipe: allow nearby crafting_table.' },
      { name: 'recipe', type: '(string|null)[]|{yield,cost}', required: false, default: undefined, description: 'Grid for place_recipe or {yield,cost} filter for craft.' },
      { name: 'windowId', type: 'number', required: false, default: undefined, description: 'Optional expected window ID fence.' },
      { name: 'generation', type: 'number', required: false, default: undefined, description: 'Optional expected window generation fence.' },
    ],
    returns: '{ status, action?, changedSlots?, cursor?, closed?, crafted?, slots?, zones?, accepts?, effects, reason? }',
    validate: (opts: unknown) => {
      assertPlainObject(opts, 'opts');
      rejectUnknownKeys(opts, ['action', 'slot', 'from', 'to', 'count', 'button', 'item', 'itemRef', 'useTable', 'recipe', 'windowId', 'generation']);
      assertEnum(opts.action, ['click', 'quickMove', 'move', 'craft', 'close', 'inspect_slots', 'slot_options', 'place_recipe'] as const, 'action');
      const out: Record<string, unknown> = { action: opts.action };
      if (opts.windowId !== undefined) {
        assertIntRange(opts.windowId, 'windowId', 0, 2147483647);
        out.windowId = opts.windowId;
      }
      if (opts.generation !== undefined) {
        assertIntRange(opts.generation, 'generation', 0, 2147483647);
        out.generation = opts.generation;
      }
      if (opts.itemRef !== undefined) out.itemRef = assertItemRef(opts.itemRef, 'itemRef');
      if (opts.action === 'click' || opts.action === 'quickMove') {
        if (opts.slot === undefined) bad(`Param "slot" is required for window action "${opts.action}".`);
        assertIntRange(opts.slot, 'slot', 0, 90);
        out.slot = opts.slot;
        if (opts.action === 'click') {
          const button = opts.button ?? 'left';
          assertEnum(button, ['left', 'right'], 'button');
          out.button = button;
        }
      } else if (opts.action === 'move') {
        if (opts.from === undefined || opts.to === undefined) bad('Params "from" and "to" are required for window action "move".');
        assertIntRange(opts.from, 'from', 0, 90);
        assertIntRange(opts.to, 'to', 0, 90);
        if (opts.from === opts.to) bad('Params "from" and "to" must differ.');
        out.from = opts.from;
        out.to = opts.to;
        if (opts.count !== undefined) {
          assertIntRange(opts.count, 'count', 1, 64);
          out.count = opts.count;
        }
      } else if (opts.action === 'craft' || opts.action === 'place_recipe') {
        if (opts.item === undefined) bad(`Param "item" is required for window action "${opts.action}".`);
        out.item = normalizeRegistryName(opts.item, 'item');
        out.count = opts.count ?? 1;
        out.useTable = opts.useTable ?? true;
        assertIntRange(out.count, 'count', 1, 64);
        assertBoolean(out.useTable, 'useTable');
        if (opts.recipe !== undefined) {
          if (opts.action === 'craft') {
            assertPlainObject(opts.recipe, 'recipe');
            rejectUnknownKeys(opts.recipe, ['yield', 'cost'], 'recipe');
            assertIntRange(opts.recipe.yield, 'recipe.yield', 1, 64);
            assertPlainObject(opts.recipe.cost, 'recipe.cost');
            const costEntries = Object.entries(opts.recipe.cost);
            if (!costEntries.length) bad('Param "recipe.cost" must be a non-empty ingredient map.');
            const cost: Record<string, number> = {};
            for (const [k, v] of costEntries) {
              const norm = normalizeRegistryName(k, 'recipe.cost');
              assertIntRange(v, `recipe.cost.${norm}`, 1, 64);
              cost[norm] = v;
            }
            out.recipe = { yield: opts.recipe.yield, cost };
          } else {
            if (!Array.isArray(opts.recipe) || (opts.recipe.length !== 4 && opts.recipe.length !== 9)) {
              bad('Param "recipe" must be a 4- or 9-element array of item names or null.');
            }
            out.recipe = opts.recipe.map((cell, idx) => (cell === null || cell === undefined ? null : normalizeRegistryName(cell, `recipe[${idx}]`)));
          }
        }
      } else if (opts.action === 'slot_options') {
        if (opts.slot === undefined) bad('Param "slot" is required for window action "slot_options".');
        assertIntRange(opts.slot, 'slot', 0, 90);
        out.slot = opts.slot;
        if (opts.item !== undefined) out.item = normalizeRegistryName(opts.item, 'item');
      }
      return out;
    },
  }),
  defCap({
    name: 'say',
    kind: 'read',
    domain: 'sense',
    dedupKey: 'none',
    recoverable: true,
    sideEffects: 'chat',
    rateLimited: 'say',
    signature: 'mc.say(opts: { text: string }): Promise<SayResult>',
    summary: 'Send a single-line plain chat message during a running script without acquiring the physical write lease (rate-limited, max 5/script, "/" disallowed).',
    params: [
      { name: 'text', type: 'string', required: true, description: 'Single-line plain text message (1..200 chars, no "/" prefix).' },
    ],
    returns: '{ status, sent, text, effects, reason? }',
    validate: (opts: unknown) => {
      assertPlainObject(opts, 'opts');
      rejectUnknownKeys(opts, ['text']);
      if (typeof opts.text !== 'string') bad('Param "text" must be a non-empty string.');
      if (/[\r\n\u0000-\u001f\u007f§]/.test(opts.text)) bad('Param "text" must be single-line plain text without control or formatting characters.');
      const text = opts.text.trim();
      if (!text || text.length > LIMITS.SAY_MAX_CHARS) bad(`Param "text" must be 1..${LIMITS.SAY_MAX_CHARS} characters.`);
      if (text.startsWith('/')) bad('Slash commands are forbidden in mc.say.');
      return { text };
    },
  }),
]);

export const WRITE_CAPABILITY_IDS = Object.freeze(SCRIPT_CAPABILITIES.filter(c => c.kind === 'write').map(c => c.id));
export const READ_CAPABILITY_IDS = Object.freeze(SCRIPT_CAPABILITIES.filter(c => c.kind === 'read').map(c => c.id));

export const CAPABILITY_MAP = Object.freeze(
  Object.fromEntries(SCRIPT_CAPABILITIES.map((cap) => [cap.id, cap]))
);

export function getCapability(id: unknown): CapabilityDefinition | null {
  return typeof id === 'string' && Object.hasOwn(CAPABILITY_MAP, id) ? CAPABILITY_MAP[id] : null;
}

export function validateCapabilityArgs(id: 'mc.observe', rawArgs: { what: 'scan'; radius?: unknown }): { what: 'scan'; radius: number };
export function validateCapabilityArgs(id: unknown, rawArgs: unknown): Record<string, unknown>;
export function validateCapabilityArgs(id: unknown, rawArgs: unknown): Record<string, unknown> {
  const cap = getCapability(id);
  if (!cap) {
    throw new ContractError(ERROR_CODES.API_UNKNOWN, `Unknown capability "${id}".`, {
      hint: `Allowed script capabilities: ${SCRIPT_CAPABILITIES.map((c) => c.id).join(', ')}`,
    });
  }
  return cap.validate(rawArgs);
}
