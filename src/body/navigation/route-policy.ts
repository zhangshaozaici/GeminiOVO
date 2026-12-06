import { hasSturdySupport, key, offset } from './terrain.js';
import { stanceCenter, stanceKey } from './stance-graph.js';
import { crossesBox, elevationCorridor, groundCorridor, sweptBodyClear } from './corridor.js';
import { WorldGeometry } from './work-geometry.js';
import { miningDurability, miningWear } from '../policies.js';
import { parseToolInfo } from '../world-query/tool-snapshot.js';
import { computeAirMarginMs, isPoseSubmerged } from '../world/work-quote.js';
import type {
  Aabb6,
  GeometryHit,
  GeometryPoseInput,
  NavGoalLike,
  RawBlockInput,
  RouteSpec,
  RouteSpecInput,
  StancePos,
  TerrainCellDesc,
  TerrainViewLike,
  Vec3Like,
} from './types.js';

export type { RouteSpec, RouteSpecInput } from './types.js';

export const directions: readonly (readonly [number, number])[] = [[1, 0], [-1, 0], [0, 1], [0, -1]];
export const diagonals: readonly (readonly [number, number])[] = [[1, 1], [1, -1], [-1, 1], [-1, -1]];
export const adjacent: readonly (readonly [number, number, number])[] = [[0, 1, 0], [0, -1, 0], ...directions.map(([x, z]): [number, number, number] => [x, 0, z])];
export const naturalScaffolds = [
  'cobblestone', 'cobbled_deepslate', 'dirt', 'coarse_dirt', 'rooted_dirt', 'netherrack', 'stone', 'deepslate', 'tuff', 'sandstone', 'red_sandstone',
  'oak_planks', 'spruce_planks', 'birch_planks', 'jungle_planks', 'acacia_planks', 'dark_oak_planks',
  'mangrove_planks', 'cherry_planks', 'bamboo_planks', 'crimson_planks', 'warped_planks',
  'basalt', 'smooth_basalt', 'blackstone', 'soul_soil', 'nether_bricks', 'dripstone_block', 'moss_block', 'calcite', 'terracotta',
  'andesite', 'granite', 'diorite',
];
export const MAX_DOOR_USES = 12;
export const EMPTY_MAP: Map<string, TerrainCellDesc> = new Map();
export const NO_AFFECTED_CELLS: readonly Vec3Like[] = Object.freeze([]);
export const MAX_DIG_TIME_MS = 8000;
export const EDIT_HORIZON = 12;
export const FASTEST_BLOCKS_PER_MS = 0.018;
export const SAFE_WATER_DEPTH = 1;
export const WATER_ENTRY_PENALTY_MS = 1200;

export const BANK_MATERIALS = new Set([
  'grass_block', 'dirt', 'coarse_dirt', 'rooted_dirt', 'clay', 'stone', 'sandstone', 'red_sandstone',
  'sand', 'red_sand', 'gravel', 'mud', 'packed_mud', 'podzol', 'mycelium', 'snow_block', 'terracotta',
  'andesite', 'granite', 'diorite', 'deepslate', 'cobbled_deepslate', 'cobblestone', 'tuff', 'calcite',
  'netherrack', 'blackstone', 'basalt', 'smooth_basalt', 'soul_soil', 'soul_sand',
  'crimson_nylium', 'warped_nylium', 'end_stone', 'moss_block', 'dripstone_block',
]);

export function safeClearance(block: TerrainCellDesc, { bank = false }: { bank?: boolean } = {}): boolean {
  return block.isSoftCover || (block.isFoliageObstacle && block.properties?.persistent !== true) ||
    block.name === 'snow' || (bank && Boolean(block.name && BANK_MATERIALS.has(block.name)));
}

const limit = (v: number | undefined, d: number, min: number, max: number): number =>
  typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, Math.floor(v))) : d;

export function routeSpec(input: RouteSpecInput | string = {}): RouteSpec {
  const cfg: RouteSpecInput = typeof input === 'string' ? { mode: input } : input;
  const wild = (cfg.mode ?? cfg.route) === 'wilderness';
  return Object.freeze({
    mode: wild ? 'wilderness' : 'safe',
    maxBreak: limit(cfg.maxBreak, wild ? 16 : 0, 0, wild ? 128 : 2),
    maxPlace: limit(cfg.maxPlace, wild ? 16 : 0, 0, wild ? 64 : 1),
    allowOpenDoors: cfg.allowOpenDoors !== false,
    allowWater: cfg.allowWater === undefined || cfg.allowWater === true,
    maxDropDown: limit(cfg.maxDropDown, 3, 0, 3),
    waterDrop: limit(cfg.waterDrop, 6, 0, 6),
    firstSegmentMs: limit(cfg.firstSegmentMs, 65, 1, 200),
    searchTimeoutMs: limit(cfg.searchTimeoutMs, 4000, 1, 8000),
    allowSprint: cfg.allowSprint !== false,
    allowSprintJump: cfg.allowSprintJump !== false,
    allowParkour: cfg.allowParkour !== false,
    allowLongParkour: cfg.allowLongParkour !== false,
    allowBridge: wild && cfg.allowBridge !== false,
    allowPillar: wild && cfg.allowPillar !== false,
  });
}

export interface StartMoveState extends StancePos {
  medium: string;
  cost: number;
  remainingBreak: number;
  remainingBlocks: number;
  remainingDoors: number;
  toUse: Vec3Like[];
  toBreak: Vec3Like[];
  toPlace: Vec3Like[];
  localEditSig: string;
  hash: string | number;
}

export function startMove(pos: StancePos, breaks: number, places: number, opened = 0): StartMoveState {
  const p = {
    ...pos,
    medium: pos.medium ?? 'ground',
    cost: 0,
    remainingBreak: breaks,
    remainingBlocks: places,
    remainingDoors: MAX_DOOR_USES - opened,
    toUse: [] as Vec3Like[],
    toBreak: [] as Vec3Like[],
    toPlace: [] as Vec3Like[],
    localEditSig: '',
  };
  return { ...p, hash: stanceKey(p) };
}

export interface ShoreFootholdResult {
  hit: GeometryHit;
  to: StancePos & { medium: 'ground' };
  bank: Vec3Like;
  cost: number;
}

export function shoreFoothold(
  t: TerrainViewLike,
  from: StancePos,
  pos: Vec3Like,
  pose: GeometryPoseInput & { feet: Vec3Like },
  { airSupply, oxygenLevel, receiptMs = 250, prepMs = 0 }: { airSupply?: number | null; oxygenLevel?: number | null; receiptMs?: number; prepMs?: number } = {},
): ShoreFootholdResult | null {
  const atPos = t.at(pos);
  if (from.medium !== 'water' || !t.at(from).isWaterVolume || !(atPos.isAir || atPos.isWaterVolume || atPos.isReplaceable)) return null;
  const to = { ...offset(pos, 0, 1, 0), medium: 'ground' as const };
  if (to.y - from.y <= 0 || to.y - from.y > 1.25 || !t.breathable(offset(stanceCenter(to), 0, 1.62, 0))) return null;
  const dx = pos.x - from.x, dz = pos.z - from.z;
  const bank = offset(to, dx, 0, dz);
  const bankY = t.surfaceAt(offset(bank, 0, 1, 0)) ?? t.surfaceAt(bank);
  if (bankY === null || bankY < to.y || bankY > to.y + 1.25) return null;
  const allowSupport = (_p: Vec3Like, s: Vec3Like): boolean => {
    const sb = t.at(s);
    return Boolean(sb.name && BANK_MATERIALS.has(sb.name)) &&
      hasSturdySupport(sb, { x: pos.x - s.x, y: pos.y - s.y, z: pos.z - s.z });
  };
  const hit = new WorldGeometry(t).hit('place', pose, pos, { allowSupport });
  if (!hit || t.transitionBoxes(from, to).some((box) => t.obstacles(box).length)) return null;
  const settleMs = 900;
  if (isPoseSubmerged(t, pose) && computeAirMarginMs({
    airSupply, oxygenLevel, approachMs: 0, expectedMs: prepMs, receiptTailMs: receiptMs, timeToNearestAirMs: settleMs,
  }) <= 0) return null;
  return { hit, to, bank: { ...bank, y: bankY }, cost: prepMs + receiptMs + settleMs };
}

export interface NaturalWaterLandingResult {
  outlet: StancePos & { medium: 'ground' };
  steps: number;
}

export function naturalWaterLanding(
  t: TerrainViewLike,
  from: StancePos,
  to: Vec3Like,
  { waterDrop = 6, oxygenLevel = 20, blocked = () => false }: { waterDrop?: number; oxygenLevel?: number | null; blocked?: (a: Vec3Like, b: Vec3Like) => boolean } = {},
): NaturalWaterLandingResult | null {
  const drop = from.y - to.y, below = offset(to, 0, -1, 0);
  if ((from.medium && from.medium !== 'ground') || drop <= 1 || drop > waterDrop || !t.stillWater(to) || !t.stillWater(below) ||
      !t.hasBodyClearance(below) || !t.breathable(offset(stanceCenter(to), 0, 1.62, 0))) return null;
  const a = stanceCenter(from), b = stanceCenter(to), top = { ...b, y: a.y };
  if (!sweptBodyClear(t, a, top, { dry: true }) || !sweptBodyClear(t, top, b) || blocked(from, to)) return null;
  const oxygen = typeof oxygenLevel === 'number' && Number.isFinite(oxygenLevel) ? oxygenLevel : 20;
  const maxSwim = Math.min(5, Math.floor((oxygen * 750 - 1400) / 580));
  if (maxSwim < 0) return null;
  const queue: Array<{ pos: Vec3Like; steps: number }> = [{ pos: to, steps: 0 }];
  const seen = new Set([key(to)]);
  for (let i = 0; i < queue.length; i++) {
    const { pos, steps } = queue[i];
    for (const [dx, dz] of directions) {
      for (const dy of [0, 1, -1]) {
        const q = offset(pos, dx, dy, dz), y = t.surfaceAt(q);
        if (y === null || Math.abs(y - pos.y) > 1 || t.at(q).isWater ||
            !t.breathable(offset(stanceCenter({ ...q, y }), 0, 1.62, 0))) continue;
        const outlet = { ...q, y, medium: 'ground' as const };
        if (!blocked(pos, outlet) && t.transitionBoxes(pos, outlet).every((box) => !t.obstacles(box).length)) {
          return { outlet, steps };
        }
      }
      const q = offset(pos, dx, 0, dz), k = key(q);
      if (steps < maxSwim && !seen.has(k) && t.stillWater(q) &&
          t.breathable(offset(stanceCenter(q), 0, 1.62, 0)) && !blocked(pos, q) &&
          t.transitionBoxes(pos, q).every((box) => !t.obstacles(box).length)) {
        seen.add(k);
        queue.push({ pos: q, steps: steps + 1 });
      }
    }
  }
  return null;
}

export interface IndexableEntityLike {
  isValid?: boolean;
  position?: Vec3Like;
  width?: number;
  height?: number;
  type?: string;
  name?: string;
}

interface EntityIndexEntry {
  x: number;
  y: number;
  z: number;
  w: number;
  h: number;
  box: Aabb6;
  passive: boolean;
  cells: string[];
}

export interface ParkourSweepShape {
  from: Vec3Like;
  takeoff: Vec3Like;
  landing: Vec3Like;
  runOutCells: readonly Vec3Like[];
  kind?: string;
}

const entityTypes = new Set(['player', 'mob', 'animal', 'hostile', 'passive', 'water_creature', 'living', 'ambient']);
const passiveEntityTypes = new Set(['player', 'animal', 'passive', 'water_creature', 'ambient']);

export class EntityIndex {
  columns: Map<string, Set<EntityIndexEntry>>;
  entries: Map<IndexableEntityLike, EntityIndexEntry>;

  constructor(entities?: Record<string, IndexableEntityLike> | null, self?: IndexableEntityLike | null) {
    this.columns = new Map();
    this.entries = new Map();
    this.refresh(entities, self);
  }

  remove(e: IndexableEntityLike, entry: EntityIndexEntry): void {
    this.entries.delete(e);
    for (const k of entry.cells) {
      const occupants = this.columns.get(k);
      if (occupants) {
        occupants.delete(entry);
        if (!occupants.size) this.columns.delete(k);
      }
    }
  }

  refresh(entities: Record<string, IndexableEntityLike> | null | undefined, self?: IndexableEntityLike | null): this {
    const seen = new Set<IndexableEntityLike>();
    for (const e of Object.values(entities ?? {})) {
      if (!e || e === self || e.isValid === false || !e.position || e.width === 0 || e.height === 0 ||
          ((!e.type || !entityTypes.has(e.type)) && !(e.name && /(boat|minecart|shulker)$/.test(e.name)))) continue;
      const { x, y, z } = e.position;
      const isPuffer = e.name === 'pufferfish';
      const w = (e.width ?? 0.6) + (isPuffer ? 3.2 : 0), h = (e.height ?? 1.8) + (isPuffer ? 1.0 : 0);
      const previous = this.entries.get(e);
      seen.add(e);
      if (previous && previous.x === x && previous.y === y && previous.z === z && previous.w === w && previous.h === h) continue;
      if (previous) this.remove(e, previous);
      const box: Aabb6 = [x - w / 2, y, z - w / 2, x + w / 2, y + h, z + w / 2];
      const passive = Boolean(e.type && passiveEntityTypes.has(e.type) && !isPuffer && !(e.name && /(boat|minecart|shulker)$/.test(e.name)));
      const cells: string[] = [];
      const entry: EntityIndexEntry = { x, y, z, w, h, box, passive, cells };
      for (let col = Math.floor(box[0]); col <= Math.floor(box[3]); col++) {
        for (let row = Math.floor(box[2]); row <= Math.floor(box[5]); row++) {
          const k = col + ',' + row;
          let occupants = this.columns.get(k);
          if (!occupants) { occupants = new Set(); this.columns.set(k, occupants); }
          occupants.add(entry);
          cells.push(k);
        }
      }
      this.entries.set(e, entry);
    }
    for (const [e, entry] of this.entries) if (!seen.has(e)) this.remove(e, entry);
    return this;
  }

  occupies(to: Vec3Like, from: Vec3Like = to): boolean {
    if (!this.entries.size) return false;
    return this.blocksSweep(stanceCenter(from), stanceCenter(to));
  }

  blocksParkour(m: ParkourSweepShape, width = 0.6, height = 1.8): boolean {
    if (!this.entries.size) return false;
    const a = stanceCenter(m.takeoff), b = stanceCenter(m.landing);
    const low = Math.min(a.y, b.y), high = a.y + 1.252;
    const lastRunOut = m.runOutCells[m.runOutCells.length - 1];
    return this.blocksSweep(stanceCenter(m.from), a, width, height + (m.kind === 'vault' ? 1.252 : 0)) ||
      this.blocksSweep({ ...a, y: low }, { ...b, y: low }, width, height + high - low) ||
      (lastRunOut ? this.blocksSweep(b, stanceCenter(lastRunOut), width, height) : false);
  }

  blocksSweep(a: Vec3Like, b: Vec3Like, width = 0.6, height = 1.8): boolean {
    if (!this.entries.size) return false;
    const half = width / 2;
    for (let x = Math.floor(Math.min(a.x, b.x) - half); x <= Math.floor(Math.max(a.x, b.x) + half); x++) {
      for (let z = Math.floor(Math.min(a.z, b.z) - half); z <= Math.floor(Math.max(a.z, b.z) + half); z++) {
        for (const entry of this.columns.get(x + ',' + z) ?? []) {
          const [x0, y0, z0, x1, y1, z1] = entry.box;
          const box: Aabb6 = [x0 - half, y0 - height, z0 - half, x1 + half, y1, z1 + half];
          if (crossesBox(b, b, box) || (!crossesBox(a, a, box) && crossesBox(a, b, box))) return true;
        }
      }
    }
    return false;
  }

  isBlockedOnlyByPassive(a: Vec3Like, b: Vec3Like, width = 0.6, height = 1.8): boolean {
    if (!this.entries.size) return false;
    const half = width / 2;
    let found = false;
    for (let x = Math.floor(Math.min(a.x, b.x) - half); x <= Math.floor(Math.max(a.x, b.x) + half); x++) {
      for (let z = Math.floor(Math.min(a.z, b.z) - half); z <= Math.floor(Math.max(a.z, b.z) + half); z++) {
        for (const entry of this.columns.get(x + ',' + z) ?? []) {
          const [x0, y0, z0, x1, y1, z1] = entry.box;
          const box: Aabb6 = [x0 - half, y0 - height, z0 - half, x1 + half, y1, z1 + half];
          if (crossesBox(b, b, box) || (!crossesBox(a, a, box) && crossesBox(a, b, box))) {
            if (!entry.passive) return false;
            found = true;
          }
        }
      }
    }
    return found;
  }
}

export function doorCells(t: Pick<TerrainViewLike, 'at'>, pos: Vec3Like): Vec3Like[] {
  const b = t.at(pos);
  return b.name?.endsWith('_door') ? [pos, offset(pos, 0, b.properties.half === 'upper' ? -1 : 1, 0)] : [pos];
}

export interface ToolItemLike {
  name?: string;
  itemId?: number;
  type?: number | string;
  slot?: number;
  durabilityUsed?: number;
  maxDurability?: number;
  nbt?: unknown;
  enchants?: readonly { name?: string; id?: string | number; lvl?: number; level?: number }[];
  remaining?: number;
}

export interface ToolSnapshotLike {
  scope?: { epoch?: number; dimension?: string };
  inventorySeq?: number;
  heldSlot?: number | null;
  usableTools?: ToolItemLike[];
}

export interface ToolAdmitsHostLike {
  bot?: {
    quickBarSlot?: number;
    heldItem?: ToolItemLike | null;
    inventory?: { slots?: unknown[] };
    entity?: { effects?: Record<number | string, unknown> };
  } | null;
  body?: {
    epoch?: number;
    toolSnapshot?: () => ToolSnapshotLike | null | undefined;
    authoritativeInventorySeq?: () => number;
    authoritativeItems?: (bot: unknown) => ToolItemLike[];
    authoritativeCount?: (name: string) => number;
  } | null;
  terrain?: TerrainViewLike | null;
  toolSnapshot?: () => ToolSnapshotLike | null | undefined;
  dimension?: () => string;
  rawBlock?: (pos: Vec3Like) => RawBlockInput | null | undefined;
}

export function toolAdmits(
  host: ToolAdmitsHostLike,
  block: TerrainCellDesc,
  { held = false, liveCheck = true }: { held?: boolean; liveCheck?: boolean } = {},
): boolean {
  const required = !(block.isSoftCover || block.isFoliageObstacle) && !!block.harvestTools?.length;
  if (!required && !held) return true;
  const types = block.harvestTools ?? [], { bot, body } = host;
  const matches = (i: ToolItemLike): boolean => {
    if (!required) return true;
    const itemId = i.itemId ?? (i.name ? host.terrain?.data?.itemsByName?.[i.name]?.id : undefined) ?? (typeof i.type === 'number' ? i.type : undefined);
    return itemId !== undefined && types.includes(itemId);
  };
  const healthy = (i: ToolItemLike): boolean =>
    miningDurability(i, i.name ? host.terrain?.data?.itemsByName?.[i.name] : undefined) > miningWear(i);
  const isToolItem = (i: ToolItemLike | null | undefined): boolean => {
    if (!i) return false;
    const idKey = i.itemId ?? (typeof i.type === 'number' ? i.type : undefined);
    const name = i.name ?? (idKey !== undefined ? host.terrain?.data?.items?.[idKey]?.name : undefined);
    return Boolean(parseToolInfo(name) || (typeof i.type === 'string' && ['pickaxe', 'axe', 'shovel', 'hoe', 'sword', 'shears'].includes(i.type)));
  };
  if (host.toolSnapshot || body?.toolSnapshot) {
    const snap = host.toolSnapshot?.() ?? body?.toolSnapshot?.();
    if (!snap) return false;
    const { scope, inventorySeq, heldSlot, usableTools = [] } = snap;
    if (scope?.epoch !== undefined && scope.epoch !== body?.epoch) return false;
    if (liveCheck && inventorySeq !== undefined && body?.authoritativeInventorySeq &&
        inventorySeq !== body.authoritativeInventorySeq()) return false;
    if (held && !required) {
      const tool = (heldSlot != null ? usableTools.find((i) => i.slot === heldSlot) : null) ?? bot?.heldItem;
      return !tool || !isToolItem(tool) || healthy(tool);
    }
    return usableTools.some((i) => matches(i) && healthy(i) && (!held || (heldSlot != null && i.slot === heldSlot)));
  }
  if (body?.authoritativeItems && bot?.inventory?.slots) {
    const slot = typeof bot.quickBarSlot === 'number' && Number.isInteger(bot.quickBarSlot) ? 36 + bot.quickBarSlot : bot.heldItem?.slot;
    if (held && !required) return !bot.heldItem || !isToolItem(bot.heldItem) || healthy(bot.heldItem);
    return body.authoritativeItems(bot).some((i) => matches(i) && healthy(i) &&
      (!held || (slot != null && i.slot === slot && i.name === bot.heldItem?.name)));
  }
  if (!required) return !bot?.heldItem || !isToolItem(bot.heldItem) || healthy(bot.heldItem);
  if (!body?.authoritativeCount) return false;
  return types.some((i) => {
    const name = host.terrain?.data?.items?.[i]?.name;
    return Boolean(name && body.authoritativeCount!(name) > 0);
  });
}

export function miningEstimate(
  price: ((pos: Vec3Like, medium?: Record<string, unknown>) => number) | null | undefined,
  hasTool: ((block: TerrainCellDesc) => boolean) | null | undefined,
  pos: Vec3Like,
  b: TerrainCellDesc,
  medium?: Record<string, unknown>,
): number {
  if (hasTool && !hasTool(b)) return Infinity;
  const ms = price?.(pos, medium) ?? 1500;
  return Number.isFinite(ms) && ms >= 0 ? ms : Infinity;
}

export function groundTime(from: Vec3Like, to: Vec3Like, motion: string, ice: boolean, cruise = false): number {
  const d = Math.hypot(to.x - from.x, to.z - from.z), dy = to.y - from.y;
  const walk = d * 1000 / (ice ? 3 : cruise ? 5.612 : 4.317);
  return motion === 'jump'
    ? Math.max(320, walk + 90)
    : motion === 'drop'
      ? Math.max(walk, 50 * Math.ceil(Math.sqrt(-dy) * 5)) + 160 + (-dy > 1 ? (-dy - 1) * 50 : 0)
      : walk + (ice ? 160 : cruise ? 10 : 35);
}

export const toolKey = (item: Pick<ToolItemLike, 'slot' | 'name'>): number | string =>
  item.slot ?? 'stock:' + (item.name ?? '');

export interface NavigationToolBudget {
  items: Map<number | string, ToolItemLike & { remaining: number }>;
  heldSlot?: number | null;
  rawBlock?: (pos: Vec3Like) => RawBlockInput | null | undefined;
  effects?: Record<number | string, unknown>;
}

export function navigationMiningTools(
  host: ToolAdmitsHostLike,
  { liveCheck = true }: { liveCheck?: boolean } = {},
): NavigationToolBudget | null {
  const { body, bot, terrain } = host;
  const snapshot = host.toolSnapshot?.() ?? body?.toolSnapshot?.();
  if (snapshot &&
      ((snapshot.scope?.epoch != null && body?.epoch !== snapshot.scope.epoch) ||
       (snapshot.scope?.dimension != null && host.dimension && host.dimension() !== snapshot.scope.dimension) ||
       (liveCheck && snapshot.inventorySeq != null && body?.authoritativeInventorySeq && body.authoritativeInventorySeq() !== snapshot.inventorySeq))) {
    return { items: new Map() };
  }
  const authoritative = body?.authoritativeItems;
  const items = snapshot?.usableTools ?? (authoritative && bot ? authoritative(bot).filter((i) => parseToolInfo(i.name)) : null);
  if (!items) return null;
  const heldSlot = snapshot?.heldSlot ?? (typeof bot?.quickBarSlot === 'number' && Number.isInteger(bot.quickBarSlot) ? 36 + bot.quickBarSlot : bot?.heldItem?.slot);
  const rows: Array<[number | string, ToolItemLike & { remaining: number }]> = items.map((i) => [
    toolKey(i),
    { ...i, remaining: miningDurability(i, i.name ? terrain?.data?.itemsByName?.[i.name] : undefined) },
  ]);
  return { items: new Map(rows), heldSlot, rawBlock: host.rawBlock, effects: bot?.entity?.effects };
}

export const centeredPose = (p: Vec3Like): { feet: Vec3Like; width: number; height: number; eyeHeight: number } =>
  ({ feet: stanceCenter(p), width: 0.6, height: 1.8, eyeHeight: 1.62 });

export const stance = (p: StancePos): StancePos & { medium: string } =>
  ({ x: p.x, y: p.y, z: p.z, medium: p.medium ?? 'ground', ...(p.ice ? { ice: true } : {}) });

export function shaftExit(
  t: TerrainViewLike,
  from: Vec3Like,
  blocked: (a: Vec3Like, b: Vec3Like) => boolean = () => false,
  required: Vec3Like | null = null,
): Vec3Like | null {
  const landing = offset(from, 0, -1, 0), support = t.at(offset(landing, 0, -1, 0));
  const a = stanceCenter(from), b = stanceCenter(landing);
  if (!support.isFullBlock || !support.isSolidFloor || support.isWater || support.isIce || support.isFalling ||
      !sweptBodyClear(t, a, b, { dry: true }) || blocked(a, b)) return null;
  for (const [dx, dz] of directions) {
    const to = offset(landing, dx, 0, dz), c = stanceCenter(to);
    if (required && key(to) !== key(required)) continue;
    if (groundCorridor(t, b, c) && !blocked(b, c)) return to;
  }
  return null;
}

export const groundMotion = (dy: number): 'jump' | 'drop' | 'walk' =>
  dy > 0.6 ? 'jump' : dy < -0.6 ? 'drop' : 'walk';

export function spend<K>(pool: Map<K, number> | null | undefined, id: K, n: number): Map<K, number> | null | undefined {
  if (!pool?.has(id)) return pool;
  const next = new Map(pool);
  next.set(id, (next.get(id) ?? 0) - n);
  return next;
}

export function elevationOrLevel(t: TerrainViewLike, from: Vec3Like, to: Vec3Like, drop: number): boolean {
  return from.y === to.y
    ? groundCorridor(t, stanceCenter(from), stanceCenter(to))
    : elevationCorridor(t, from, to, undefined, drop);
}

export function goalWantsHigher(goal: NavGoalLike | null | undefined, from: StancePos, t: TerrainViewLike): boolean {
  if (goal?.wantHigherFor) return Boolean(goal.wantHigherFor(from, t));
  if (goal?.point) return goal.point.y > from.y + 0.5;
  const anchors = goal?.anchors?.(t);
  if (anchors?.length) {
    return anchors.some((a) => (a.minStandY ?? a.minY ?? a.y ?? Infinity) > from.y + 0.5);
  }
  return false;
}
