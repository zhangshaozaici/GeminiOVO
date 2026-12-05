import { distance, hasSturdySupport, key, offset } from './terrain.js';
import { stanceCenter, stanceKey } from './stance-graph.js';
import { crossesBox, elevationCorridor, groundCorridor, sweptBodyClear } from './corridor.js';
import { WorldGeometry } from './work-geometry.js';
import { miningDurability, miningWear } from '../policies.js';
import { parseToolInfo } from '../world-query/tool-snapshot.js';
import { computeAirMarginMs, isPoseSubmerged } from '../world/work-quote.js';

export const directions = [[1, 0], [-1, 0], [0, 1], [0, -1]];
export const diagonals = [[1, 1], [1, -1], [-1, 1], [-1, -1]];
export const adjacent = [[0, 1, 0], [0, -1, 0], ...directions.map(([x, z]) => [x, 0, z])];
export const naturalScaffolds = [
  'cobblestone', 'cobbled_deepslate', 'dirt', 'coarse_dirt', 'rooted_dirt', 'netherrack', 'stone', 'deepslate', 'tuff', 'sandstone', 'red_sandstone',
  'oak_planks', 'spruce_planks', 'birch_planks', 'jungle_planks', 'acacia_planks', 'dark_oak_planks',
  'mangrove_planks', 'cherry_planks', 'bamboo_planks', 'crimson_planks', 'warped_planks',
  'basalt', 'smooth_basalt', 'blackstone', 'soul_soil', 'nether_bricks', 'dripstone_block', 'moss_block', 'calcite', 'terracotta',
  'andesite', 'granite', 'diorite',
];
export const MAX_DOOR_USES = 12;
export const EMPTY_MAP = new Map();
export const NO_AFFECTED_CELLS = Object.freeze([]);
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

export function safeClearance(block: any, { bank = false }: Record<string, any> = {}) {
  return block.isSoftCover || (block.isFoliageObstacle && block.properties?.persistent !== true) ||
    block.name === 'snow' || (bank && BANK_MATERIALS.has(block.name));
}

const limit = (v: any, d: any, min: any, max: any) => (Number.isFinite(v) ? Math.min(max, Math.max(min, Math.floor(v))) : d);

export function routeSpec(input: any = {}) {
  if (typeof input === 'string') input = { mode: input };
  const wild = (input.mode ?? input.route) === 'wilderness';
  return Object.freeze({
    mode: wild ? 'wilderness' : 'safe',
    maxBreak: limit(input.maxBreak, wild ? 16 : 0, 0, wild ? 32 : 2),
    maxPlace: limit(input.maxPlace, wild ? 16 : 0, 0, wild ? 32 : 1),
    allowOpenDoors: input.allowOpenDoors !== false,
    allowWater: input.allowWater === undefined || input.allowWater === true,
    maxDropDown: limit(input.maxDropDown, 3, 0, 3),
    waterDrop: limit(input.waterDrop, 6, 0, 6),
    firstSegmentMs: limit(input.firstSegmentMs, 65, 1, 200),
    searchTimeoutMs: limit(input.searchTimeoutMs, 2500, 1, 5000),
    allowSprint: input.allowSprint !== false,
    allowSprintJump: input.allowSprintJump !== false,
    allowParkour: input.allowParkour !== false,
    allowLongParkour: input.allowLongParkour !== false,
    allowBridge: wild && input.allowBridge !== false,
    allowPillar: wild && input.allowPillar !== false,
  });
}

export function startMove(pos: any, breaks: any, places: any, opened = 0) {
  const p = {
    ...pos,
    medium: pos.medium ?? 'ground',
    cost: 0,
    remainingBreak: breaks,
    remainingBlocks: places,
    remainingDoors: MAX_DOOR_USES - opened,
    toUse: [],
    toBreak: [],
    toPlace: [],
    localEditSig: '',
  };
  return { ...p, hash: stanceKey(p) };
}

export function shoreFoothold(t: any, from: any, pos: any, pose: any, { airSupply, oxygenLevel, receiptMs = 250, prepMs = 0 }: Record<string, any> = {}) {
  const atPos = t.at(pos);
  if (from.medium !== 'water' || !t.at(from).isWaterVolume || !(atPos.isAir || atPos.isWaterVolume || atPos.isReplaceable)) return null;
  const to = { ...offset(pos, 0, 1, 0), medium: 'ground' };
  if (to.y - from.y <= 0 || to.y - from.y > 1.25 || !t.breathable(offset(stanceCenter(to), 0, 1.62, 0))) return null;
  const dx = pos.x - from.x, dz = pos.z - from.z;
  const bank = offset(to, dx, 0, dz);
  const bankY = t.surfaceAt(offset(bank, 0, 1, 0)) ?? t.surfaceAt(bank);
  if (bankY === null || bankY < to.y || bankY > to.y + 1.25) return null;
  const allowSupport = (_p: any, s: any) => BANK_MATERIALS.has(t.at(s).name) &&
    hasSturdySupport(t.at(s), { x: pos.x - s.x, y: pos.y - s.y, z: pos.z - s.z });
  const hit = new WorldGeometry(t).hit('place', pose, pos, { allowSupport });
  if (!hit || t.transitionBoxes(from, to).some((box: any) => t.obstacles(box).length)) return null;
  const settleMs = 900;
  if (isPoseSubmerged(t, pose) && computeAirMarginMs({
    airSupply, oxygenLevel, approachMs: 0, expectedMs: prepMs, receiptTailMs: receiptMs, timeToNearestAirMs: settleMs,
  }) <= 0) return null;
  return { hit, to, bank: { ...bank, y: bankY }, cost: prepMs + receiptMs + settleMs };
}

export function naturalWaterLanding(t: any, from: any, to: any, { waterDrop = 6, oxygenLevel = 20, blocked = (_a?: any, _b?: any) => false }: Record<string, any> = {}) {
  const drop = from.y - to.y, below = offset(to, 0, -1, 0);
  if (from.medium && from.medium !== 'ground' || drop <= 1 || drop > waterDrop || !t.stillWater(to) || !t.stillWater(below) ||
      !t.hasBodyClearance(below) || !t.breathable(offset(stanceCenter(to), 0, 1.62, 0))) return null;
  const a = stanceCenter(from), b = stanceCenter(to), top = { ...b, y: a.y };
  if (!sweptBodyClear(t, a, top, { dry: true }) || !sweptBodyClear(t, top, b) || blocked(from, to)) return null;
  const oxygen = Number.isFinite(oxygenLevel) ? oxygenLevel : 20;
  const maxSwim = Math.min(5, Math.floor((oxygen * 750 - 1400) / 580));
  if (maxSwim < 0) return null;
  const queue = [{ pos: to, steps: 0 }], seen = new Set([key(to)]);
  for (let i = 0; i < queue.length; i++) {
    const { pos, steps } = queue[i];
    for (const [dx, dz] of directions) {
      for (const dy of [0, 1, -1]) {
        const q = offset(pos, dx, dy, dz), y = t.surfaceAt(q);
        if (y === null || Math.abs(y - pos.y) > 1 || t.at(q).isWater ||
            !t.breathable(offset(stanceCenter({ ...q, y }), 0, 1.62, 0))) continue;
        const outlet = { ...q, y, medium: 'ground' };
        if (!blocked(pos, outlet) && t.transitionBoxes(pos, outlet).every((box: any) => !t.obstacles(box).length)) {
          return { outlet, steps };
        }
      }
      const q = offset(pos, dx, 0, dz), k = key(q);
      if (steps < maxSwim && !seen.has(k) && t.stillWater(q) &&
          t.breathable(offset(stanceCenter(q), 0, 1.62, 0)) && !blocked(pos, q) &&
          t.transitionBoxes(pos, q).every((box: any) => !t.obstacles(box).length)) {
        seen.add(k);
        queue.push({ pos: q, steps: steps + 1 });
      }
    }
  }
  return null;
}

const entityTypes = new Set(['player', 'mob', 'animal', 'hostile', 'passive', 'water_creature', 'living', 'ambient']);
export class EntityIndex {
  columns: Map<string, Set<number[]>>;
  entries: Map<any, any>;
  constructor(entities?: any, self?: any) {
    this.columns = new Map();
    this.entries = new Map();
    this.refresh(entities, self);
  }
  remove(e: any, entry: any) {
    this.entries.delete(e);
    for (const k of entry.cells) {
      const occupants = this.columns.get(k);
      occupants!.delete(entry.box);
      if (!occupants!.size) this.columns.delete(k);
    }
  }
  refresh(entities: any, self: any) {
    const seen = new Set();
    for (const e of Object.values(entities ?? {}) as any[]) {
      if (!e || e === self || e.isValid === false || !e.position || e.width === 0 || e.height === 0 ||
          (!entityTypes.has(e.type) && !/(boat|minecart|shulker)$/.test(e.name))) continue;
      const { x, y, z } = e.position;
      const isPuffer = e.name === 'pufferfish';
      const w = (e.width ?? 0.6) + (isPuffer ? 3.2 : 0), h = (e.height ?? 1.8) + (isPuffer ? 1.0 : 0);
      const previous = this.entries.get(e);
      seen.add(e);
      if (previous && previous.x === x && previous.y === y && previous.z === z && previous.w === w && previous.h === h) continue;
      if (previous) this.remove(e, previous);
      const box = [x - w / 2, y, z - w / 2, x + w / 2, y + h, z + w / 2], cells = [];
      for (let col = Math.floor(box[0]); col <= Math.floor(box[3]); col++) {
        for (let row = Math.floor(box[2]); row <= Math.floor(box[5]); row++) {
          const k = col + ',' + row;
          let occupants = this.columns.get(k);
          if (!occupants) { occupants = new Set(); this.columns.set(k, occupants); }
          occupants.add(box);
          cells.push(k);
        }
      }
      this.entries.set(e, { x, y, z, w, h, box, cells });
    }
    for (const [e, entry] of this.entries) if (!seen.has(e)) this.remove(e, entry);
    return this;
  }
  occupies(to: any, from = to) {
    if (!this.entries.size) return false;
    return this.blocksSweep(stanceCenter(from), stanceCenter(to));
  }
  blocksParkour(m: any, width = 0.6, height = 1.8) {
    if (!this.entries.size) return false;
    const a = stanceCenter(m.takeoff), b = stanceCenter(m.landing);
    const low = Math.min(a.y, b.y), high = a.y + 1.252;
    return this.blocksSweep(stanceCenter(m.from), a, width, height + (m.kind === 'vault' ? 1.252 : 0)) ||
      this.blocksSweep({ ...a, y: low }, { ...b, y: low }, width, height + high - low) ||
      this.blocksSweep(b, stanceCenter(m.runOutCells.at(-1)), width, height);
  }
  blocksSweep(a: any, b: any, width = 0.6, height = 1.8) {
    if (!this.entries.size) return false;
    const half = width / 2;
    for (let x = Math.floor(Math.min(a.x, b.x) - half); x <= Math.floor(Math.max(a.x, b.x) + half); x++) {
      for (let z = Math.floor(Math.min(a.z, b.z) - half); z <= Math.floor(Math.max(a.z, b.z) + half); z++) {
        for (const [x0, y0, z0, x1, y1, z1] of this.columns.get(x + ',' + z) ?? []) {
          const box = [x0 - half, y0 - height, z0 - half, x1 + half, y1, z1 + half];
          if (crossesBox(b, b, box) || (!crossesBox(a, a, box) && crossesBox(a, b, box))) return true;
        }
      }
    }
    return false;
  }
}

export function doorCells(t: any, pos: any) {
  const b = t.at(pos);
  return b.name?.endsWith('_door') ? [pos, offset(pos, 0, b.properties.half === 'upper' ? -1 : 1, 0)] : [pos];
}

export function toolAdmits(host: any, block: any, { held = false, liveCheck = true }: Record<string, any> = {}) {
  const required = !(block.isSoftCover || block.isFoliageObstacle) && !!block.harvestTools?.length;
  if (!required && !held) return true;
  const types = block.harvestTools, { bot, body } = host;
  const matches = (i: any) => !required || types.includes(i.itemId ?? host.terrain?.data?.itemsByName?.[i.name]?.id ?? i.type);
  const healthy = (i: any) => miningDurability(i, host.terrain?.data?.itemsByName?.[i.name]) > miningWear(i);
  const isToolItem = (i: any) => {
    if (!i) return false;
    const name = i.name ?? host.terrain?.data?.items?.[i.itemId ?? i.type]?.name;
    return Boolean(parseToolInfo(name) || ['pickaxe', 'axe', 'shovel', 'hoe', 'sword', 'shears'].includes(i.type));
  };
  if (host.toolSnapshot || body?.toolSnapshot) {
    const { scope, inventorySeq, heldSlot, usableTools = [] } = host.toolSnapshot?.() ?? body.toolSnapshot();
    if (scope?.epoch !== undefined && scope.epoch !== body?.epoch) return false;
    if (liveCheck && inventorySeq !== undefined && body?.authoritativeInventorySeq &&
        inventorySeq !== body.authoritativeInventorySeq()) return false;
    if (held && !required) {
      const tool = (heldSlot != null ? usableTools.find((i: any) => i.slot === heldSlot) : null) ?? bot?.heldItem;
      return !tool || !isToolItem(tool) || healthy(tool);
    }
    return usableTools.some((i: any) => matches(i) && healthy(i) && (!held || (heldSlot != null && i.slot === heldSlot)));
  }
  if (body?.authoritativeItems && bot?.inventory?.slots) {
    const slot = Number.isInteger(bot.quickBarSlot) ? 36 + bot.quickBarSlot : bot.heldItem?.slot;
    if (held && !required) return !bot.heldItem || !isToolItem(bot.heldItem) || healthy(bot.heldItem);
    return body.authoritativeItems(bot).some((i: any) => matches(i) && healthy(i) &&
      (!held || (slot != null && i.slot === slot && i.name === bot.heldItem?.name)));
  }
  if (!required) return !bot?.heldItem || !isToolItem(bot.heldItem) || healthy(bot.heldItem);
  if (!body?.authoritativeCount) return false;
  return types.some((i: any) => {
    const name = host.terrain?.data?.items?.[i]?.name;
    return name && body.authoritativeCount(name) > 0;
  });
}

export function miningEstimate(price: any, hasTool: any, pos: any, b: any, medium: any) {
  if (hasTool && !hasTool(b)) return Infinity;
  const ms = price?.(pos, medium) ?? 1500;
  return Number.isFinite(ms) && ms >= 0 ? ms : Infinity;
}

export function groundTime(from: any, to: any, motion: any, ice: any, cruise = false) {
  const d = Math.hypot(to.x - from.x, to.z - from.z), dy = to.y - from.y;
  const walk = d * 1000 / (ice ? 3 : cruise ? 5.612 : 4.317);
  return motion === 'jump'
    ? Math.max(400, walk) + 100
    : motion === 'drop'
      ? Math.max(walk, 50 * Math.ceil(Math.sqrt(-dy) * 5)) + 100
      : walk + (ice ? 160 : cruise ? 10 : 35);
}

export const toolKey = (item: any) => item.slot ?? 'stock:' + item.name;

export function navigationMiningTools(host: any, { liveCheck = true }: Record<string, any> = {}) {
  const { body, bot, terrain } = host;
  const snapshot = host.toolSnapshot?.() ?? body?.toolSnapshot?.();
  if (snapshot &&
      (snapshot.scope?.epoch != null && body.epoch !== snapshot.scope.epoch ||
       snapshot.scope?.dimension != null && host.dimension && host.dimension() !== snapshot.scope.dimension ||
       liveCheck && snapshot.inventorySeq != null && body.authoritativeInventorySeq && body.authoritativeInventorySeq() !== snapshot.inventorySeq)) {
    return { items: new Map() };
  }
  const authoritative = body?.authoritativeItems;
  const items = snapshot?.usableTools ?? (authoritative && bot ? body.authoritativeItems(bot).filter((i: any) => parseToolInfo(i.name)) : null);
  if (!items) return null;
  const heldSlot = snapshot?.heldSlot ?? (Number.isInteger(bot?.quickBarSlot) ? 36 + bot.quickBarSlot : bot?.heldItem?.slot);
  const rows = items.map((i: any) => [toolKey(i), { ...i, remaining: miningDurability(i, terrain.data.itemsByName[i.name]) }]);
  return { items: new Map(rows), heldSlot, rawBlock: host.rawBlock, effects: bot?.entity?.effects };
}

export const centeredPose = (p: any) => ({ feet: stanceCenter(p), width: 0.6, height: 1.8, eyeHeight: 1.62 });
export const stance = (p: any) => ({ x: p.x, y: p.y, z: p.z, medium: p.medium ?? 'ground', ...(p.ice && { ice: true }) });

export function shaftExit(t: any, from: any, blocked: (a: any, b: any) => boolean = () => false, required: any = null) {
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

export const groundMotion = (dy: any) => (dy > 0.6 ? 'jump' : dy < -0.6 ? 'drop' : 'walk');

export const spend = (pool: Map<any, any>, id: any, n: number) => {
  if (!pool?.has(id)) return pool;
  const next = new Map(pool);
  next.set(id, next.get(id) - n);
  return next;
};

export function elevationOrLevel(t: any, from: any, to: any, drop: any) {
  return from.y === to.y
    ? groundCorridor(t, stanceCenter(from), stanceCenter(to))
    : elevationCorridor(t, from, to, undefined, drop);
}

export function goalWantsHigher(goal: any, from: any, t: any): boolean {
  if (goal?.wantHigherFor) return Boolean(goal.wantHigherFor(from, t));
  if (goal?.point) return goal.point.y > from.y + 0.5;
  const anchors = goal?.anchors?.(t);
  if (anchors?.length) {
    return anchors.some((a: any) => (a.minStandY ?? a.minY ?? a.y ?? Infinity) > from.y + 0.5);
  }
  return false;
}
