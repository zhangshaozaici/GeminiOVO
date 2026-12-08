import { isAirBlockName } from './block-classes.js';
import {
  assertEnum,
  assertIntPos,
  assertIntRange,
  assertPlainObject,
  assertPropsMap,
  bad,
  isPlainObject,
  normalizeRegistryName,
  rejectUnknownKeys,
  type Vec3Like,
} from './validators.js';

export const BLUEPRINT_ACTIONS = Object.freeze([
  'create',
  'list',
  'inspect',
  'materials',
  'cleanup',
  'delete',
] as const);

export type BlueprintAction = (typeof BLUEPRINT_ACTIONS)[number];

export const BLUEPRINT_TEMPLATES = Object.freeze(['cabin', 'villa', 'warehouse'] as const);
export type BlueprintTemplate = (typeof BLUEPRINT_TEMPLATES)[number];

export const BLUEPRINT_FACINGS = Object.freeze(['south', 'west', 'north', 'east'] as const);
export type BlueprintFacing = (typeof BLUEPRINT_FACINGS)[number];

export const BLUEPRINT_ROOFS = Object.freeze(['gable', 'flat'] as const);
export type BlueprintRoof = (typeof BLUEPRINT_ROOFS)[number];

export const BLUEPRINT_STYLES = Object.freeze([
  'oak_cobble',
  'spruce_stone',
  'birch_brick',
  'dark_oak_deepslate',
] as const);
export type BlueprintStyle = (typeof BLUEPRINT_STYLES)[number];

export interface BlueprintMaterialPalette {
  foundation: string;
  wall: string;
  pillar: string;
  floor: string;
  roof: string;
  roofSlab: string;
  window: string;
  door: string;
  stairs: string;
  light: string;
}

const STYLE_PRESETS: Readonly<Record<BlueprintStyle, BlueprintMaterialPalette>> = Object.freeze({
  oak_cobble: Object.freeze({
    foundation: 'cobblestone',
    wall: 'oak_planks',
    pillar: 'oak_log',
    floor: 'oak_planks',
    roof: 'oak_stairs',
    roofSlab: 'oak_slab',
    window: 'glass_pane',
    door: 'oak_door',
    stairs: 'oak_stairs',
    light: 'torch',
  }),
  spruce_stone: Object.freeze({
    foundation: 'stone_bricks',
    wall: 'spruce_planks',
    pillar: 'spruce_log',
    floor: 'spruce_planks',
    roof: 'spruce_stairs',
    roofSlab: 'spruce_slab',
    window: 'glass_pane',
    door: 'spruce_door',
    stairs: 'spruce_stairs',
    light: 'torch',
  }),
  birch_brick: Object.freeze({
    foundation: 'bricks',
    wall: 'birch_planks',
    pillar: 'oak_log',
    floor: 'birch_planks',
    roof: 'oak_stairs',
    roofSlab: 'oak_slab',
    window: 'glass_pane',
    door: 'birch_door',
    stairs: 'birch_stairs',
    light: 'torch',
  }),
  dark_oak_deepslate: Object.freeze({
    foundation: 'deepslate_bricks',
    wall: 'dark_oak_planks',
    pillar: 'dark_oak_log',
    floor: 'dark_oak_planks',
    roof: 'dark_oak_stairs',
    roofSlab: 'dark_oak_slab',
    window: 'glass_pane',
    door: 'dark_oak_door',
    stairs: 'dark_oak_stairs',
    light: 'torch',
  }),
});

export const BLUEPRINT_LIMITS = Object.freeze({
  MAX_TOTAL_CELLS: 2_048,
  MAX_DIMENSION: 32,
  MAX_HEIGHT: 24,
  MAX_PALETTE_ENTRIES: 48,
  DEFAULT_SLICE_CELLS: 160,
  MAX_SLICE_CELLS: 240,
  MAX_SCAFFOLD_CELLS: 256,
});

const FORBIDDEN_IDS = new Set(['__proto__', 'constructor', 'prototype', 'toString', 'valueOf', 'hasOwnProperty']);

export function normalizeBlueprintId(val: unknown, label = 'id'): string {
  if (typeof val !== 'string') bad(`Param "${label}" must be a non-empty string.`);
  const clean = val.trim();
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(clean) || FORBIDDEN_IDS.has(clean)) {
    bad(`Param "${label}" must be a valid identifier (1..64 [a-zA-Z0-9_-], non-reserved).`);
  }
  return clean;
}

export interface BlueprintCell {
  pos: Vec3Like;
  block: string;
  item: string;
  props?: Record<string, string | number | boolean>;
  layer: number;
}

export interface BlueprintBounds {
  min: Vec3Like;
  max: Vec3Like;
}

export interface BlueprintScaffoldStep {
  pos: Vec3Like;
  standY: number;
  ring: number;
}

export interface CompiledBlueprint {
  name: string;
  kind: 'template' | 'layers';
  template?: BlueprintTemplate;
  style?: BlueprintStyle;
  facing: BlueprintFacing;
  origin: Vec3Like;
  bounds: BlueprintBounds;
  cells: BlueprintCell[];
  materials: Record<string, number>;
  doorUpperCells: Vec3Like[];
  scaffoldPlan: BlueprintScaffoldStep[];
}

export interface BlueprintCreateInput {
  id?: string;
  name?: string;
  template?: BlueprintTemplate;
  origin: Vec3Like;
  size?: { x: number; z: number; y?: number };
  floors?: number;
  roof?: BlueprintRoof;
  facing?: BlueprintFacing;
  style?: BlueprintStyle;
  materials?: Partial<BlueprintMaterialPalette>;
  palette?: Record<string, string | { block: string; item?: string; props?: Record<string, string | number | boolean> }>;
  layers?: string[][];
  scaffold?: boolean;
  scaffoldBlock?: string;
}

export function blockNameToInventoryItem(block: string): string {
  const MAP: Record<string, string> = {
    wall_torch: 'torch',
    soul_wall_torch: 'soul_torch',
    redstone_wall_torch: 'redstone_torch',
    redstone_wire: 'redstone',
    wheat: 'wheat_seeds',
    carrots: 'carrot',
    potatoes: 'potato',
    beetroots: 'beetroot_seeds',
    tripwire: 'string',
  };
  if (MAP[block]) return MAP[block];
  const wallMatch = block.match(/^(.+)_wall_(sign|hanging_sign|banner|head|skull|fan)$/);
  return wallMatch ? `${wallMatch[1]}_${wallMatch[2]}` : block;
}

const PASSIVE_CONNECT_PROPS = new Set(['north', 'south', 'east', 'west', 'waterlogged', 'in_wall', 'powered']);
const DOOR_STRIP_PROPS = new Set(['hinge', 'open', 'powered', 'half']);
const STAIR_STRIP_PROPS = new Set(['shape', 'waterlogged']);

function sanitizeBlockProps(
  block: string,
  rawProps?: Record<string, string | number | boolean>
): Record<string, string | number | boolean> | undefined {
  if (!rawProps) return undefined;
  const out: Record<string, string | number | boolean> = {};
  const isConnectable =
    block.endsWith('_pane') ||
    block.endsWith('_fence') ||
    block.endsWith('_wall') ||
    block === 'iron_bars';
  const isDoor = block.endsWith('_door');
  const isStairs = block.endsWith('_stairs');
  const isSlab = block.endsWith('_slab');

  for (const [k, v] of Object.entries(rawProps)) {
    if (isSlab && k === 'type' && v === 'double') {
      bad(`Blueprint block "${block}" cannot use props.type="double" directly; use full blocks or single slabs.`);
    }
    if (isConnectable && PASSIVE_CONNECT_PROPS.has(k)) continue;
    if (isDoor && DOOR_STRIP_PROPS.has(k)) continue;
    if (isStairs && STAIR_STRIP_PROPS.has(k)) continue;
    if (block.endsWith('_bed') && k === 'part' && v === 'head') continue;
    out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

const FACING_ORDER: readonly BlueprintFacing[] = ['south', 'west', 'north', 'east'];

function rotationSteps(facing: BlueprintFacing): number {
  const idx = FACING_ORDER.indexOf(facing);
  return idx >= 0 ? idx : 0;
}

function rotateFacingValue(val: string, steps: number): string {
  const idx = FACING_ORDER.indexOf(val as BlueprintFacing);
  if (idx < 0) return val;
  return FACING_ORDER[(idx + steps) % 4];
}

function rotateProps(
  props: Record<string, string | number | boolean> | undefined,
  steps: number
): Record<string, string | number | boolean> | undefined {
  if (!props || steps % 4 === 0) return props ? { ...props } : undefined;
  const out: Record<string, string | number | boolean> = { ...props };
  if (typeof out.facing === 'string') {
    out.facing = rotateFacingValue(out.facing, steps);
  }
  if (steps % 2 === 1 && (out.axis === 'x' || out.axis === 'z')) {
    out.axis = out.axis === 'x' ? 'z' : 'x';
  }
  return out;
}

function rotateLocalPoint(lx: number, ly: number, lz: number, width: number, depth: number, steps: number): Vec3Like {
  switch (steps % 4) {
    case 1: // 90 deg CW: south (+z) -> west (-x)
      return { x: depth - 1 - lz, y: ly, z: lx };
    case 2: // 180 deg: south (+z) -> north (-z)
      return { x: width - 1 - lx, y: ly, z: depth - 1 - lz };
    case 3: // 270 deg CW: south (+z) -> east (+x)
      return { x: lz, y: ly, z: width - 1 - lx };
    default:
      return { x: lx, y: ly, z: lz };
  }
}

interface RawLocalCell {
  x: number;
  y: number;
  z: number;
  block: string;
  item?: string;
  props?: Record<string, string | number | boolean>;
}

function cellKey(x: number, y: number, z: number): string {
  return `${x},${y},${z}`;
}

function supportPriority(block: string): number {
  if (
    block.includes('torch') ||
    block.endsWith('_door') ||
    block.endsWith('_bed') ||
    block.endsWith('_pane') ||
    block.endsWith('_fence') ||
    block.endsWith('_trapdoor') ||
    block === 'lantern' ||
    block === 'soul_lantern' ||
    block === 'ladder' ||
    block === 'chest'
  ) {
    return 2;
  }
  if (block.endsWith('_stairs') || block.endsWith('_slab')) return 1;
  return 0;
}

/**
 * Sorts cells bottom-up by Y and within each Y layer by support-connected BFS order
 * so structural blocks precede overhangs/stairs and wall-attached fittings.
 */
function sortCellsTopologically(cells: BlueprintCell[]): BlueprintCell[] {
  // Defer doors until after structural/wall/roof blocks so doorways stay open for builder movement during construction.
  const regularCells = cells.filter((c) => !c.block.endsWith('_door'));
  const doorCells = cells.filter((c) => c.block.endsWith('_door')).sort((a, b) => a.pos.y - b.pos.y || a.pos.z - b.pos.z || a.pos.x - b.pos.x);
  const byY = new Map<number, BlueprintCell[]>();
  for (const c of regularCells) {
    let bucket = byY.get(c.pos.y);
    if (!bucket) {
      bucket = [];
      byY.set(c.pos.y, bucket);
    }
    bucket.push(c);
  }
  const ys = [...byY.keys()].sort((a, b) => a - b);
  const placed = new Set<string>();
  const ordered: BlueprintCell[] = [];

  for (const y of ys) {
    const layer = byY.get(y)!;
    layer.sort((a, b) => {
      const pa = supportPriority(a.block);
      const pb = supportPriority(b.block);
      if (pa !== pb) return pa - pb;
      if (a.pos.z !== b.pos.z) return a.pos.z - b.pos.z;
      return a.pos.x - b.pos.x;
    });

    const pending = new Map<string, BlueprintCell>();
    for (const c of layer) pending.set(cellKey(c.pos.x, c.pos.y, c.pos.z), c);

    const hasSupport = (c: BlueprintCell): boolean => {
      if (placed.has(cellKey(c.pos.x, c.pos.y - 1, c.pos.z))) return true;
      if (placed.has(cellKey(c.pos.x + 1, c.pos.y, c.pos.z))) return true;
      if (placed.has(cellKey(c.pos.x - 1, c.pos.y, c.pos.z))) return true;
      if (placed.has(cellKey(c.pos.x, c.pos.y, c.pos.z + 1))) return true;
      if (placed.has(cellKey(c.pos.x, c.pos.y, c.pos.z - 1))) return true;
      return false;
    };

    // Wave-based connectivity expansion within the layer, preserving priority tiers
    // while walking nearest-neighbor inside each ready wave to eliminate opposite-wall ping-ponging.
    let cursorPos: Vec3Like | null = ordered.length > 0 ? ordered[ordered.length - 1].pos : null;
    while (pending.size > 0) {
      let progressed = false;
      for (const tier of [0, 1, 2]) {
        const ready: BlueprintCell[] = [];
        for (const c of pending.values()) {
          if (supportPriority(c.block) !== tier) continue;
          if (y === ys[0] || hasSupport(c)) ready.push(c);
        }
        if (ready.length > 0) {
          const remainingReady = [...ready];
          while (remainingReady.length > 0) {
            let bestIdx = 0;
            if (cursorPos) {
              let bestDist = Infinity;
              for (let idx = 0; idx < remainingReady.length; idx++) {
                const p = remainingReady[idx].pos;
                const d = Math.hypot(p.x - cursorPos.x, p.z - cursorPos.z) + Math.abs(p.y - cursorPos.y) * 2;
                if (d < bestDist) {
                  bestDist = d;
                  bestIdx = idx;
                }
              }
            }
            const c = remainingReady.splice(bestIdx, 1)[0];
            const k = cellKey(c.pos.x, c.pos.y, c.pos.z);
            pending.delete(k);
            placed.add(k);
            ordered.push(c);
            cursorPos = c.pos;
          }
          progressed = true;
          break;
        }
      }
      if (!progressed) {
        // Fallback: pick nearest remaining cell so disconnected overhangs still complete cleanly.
        let bestCell: BlueprintCell | null = null;
        let bestDist = Infinity;
        for (const c of pending.values()) {
          const d = cursorPos ? Math.hypot(c.pos.x - cursorPos.x, c.pos.z - cursorPos.z) : 0;
          if (!bestCell || d < bestDist) {
            bestDist = d;
            bestCell = c;
          }
        }
        const first = bestCell as BlueprintCell;
        const k = cellKey(first.pos.x, first.pos.y, first.pos.z);
        pending.delete(k);
        placed.add(k);
        ordered.push(first);
        cursorPos = first.pos;
      }
    }
  }
  return [...ordered, ...doorCells];
}

/**
 * Generates deterministic stepped exterior scaffold coordinates outside the blueprint footprint
 * whenever the structure reaches above normal 4-block ground placement reach.
 */
function computeScaffoldPlan(
  bounds: BlueprintBounds,
  occupied: ReadonlySet<string>,
  doorCells: readonly Vec3Like[] = []
): BlueprintScaffoldStep[] {
  const height = bounds.max.y - bounds.min.y + 1;
  if (height <= 4) return [];

  // Target standing height so the bot's eye (standY + 1.62) rises above the top layer's support top face
  // (bounds.max.y), enabling direct top-face placement across roofs without blind underside clicks.
  const maxStandOffset = Math.max(1, height - 2);
  const baseY = bounds.min.y;
  const xSpan = bounds.max.x - bounds.min.x + 1;
  const zSpan = bounds.max.z - bounds.min.z + 1;
  const extraRun = Math.max(0, maxStandOffset - Math.max(xSpan, zSpan));

  // Keep doorways clear so temporary scaffolds never wall off entrances.
  const blockedCols = new Set<string>();
  const doorSides = new Set<string>();
  for (const d of doorCells) {
    for (let dx = -1; dx <= 1; dx++) {
      for (let dz = -1; dz <= 1; dz++) {
        if (Math.abs(dx) + Math.abs(dz) === 1) blockedCols.add(`${d.x + dx},${d.z + dz}`);
      }
    }
    if (d.z === bounds.max.z) doorSides.add('south');
    if (d.z === bounds.min.z) doorSides.add('north');
    if (d.x === bounds.max.x) doorSides.add('east');
    if (d.x === bounds.min.x) doorSides.add('west');
  }

  const makeRow = (name: string, cols: Array<{ x: number; z: number }>) => ({ name, cols });
  const southRow: Array<{ x: number; z: number }> = [];
  for (let x = bounds.min.x - extraRun; x <= bounds.max.x; x++) southRow.push({ x, z: bounds.max.z + 1 });
  const northRow: Array<{ x: number; z: number }> = [];
  for (let x = bounds.max.x + extraRun; x >= bounds.min.x; x--) northRow.push({ x, z: bounds.min.z - 1 });
  const eastCol: Array<{ x: number; z: number }> = [];
  for (let z = bounds.min.z - extraRun; z <= bounds.max.z; z++) eastCol.push({ x: bounds.max.x + 1, z });
  const westCol: Array<{ x: number; z: number }> = [];
  for (let z = bounds.max.z + extraRun; z >= bounds.min.z; z--) westCol.push({ x: bounds.min.x - 1, z });

  // Prefer door-free sides (longest first); use up to 3-4 sides on wider/taller buildings so upper walls and gable ridges stay reachable.
  const orderedSides = (xSpan >= zSpan
    ? [makeRow('north', northRow), makeRow('south', southRow), makeRow('west', westCol), makeRow('east', eastCol)]
    : [makeRow('east', eastCol), makeRow('west', westCol), makeRow('north', northRow), makeRow('south', southRow)]
  ).sort((a, b) => Number(doorSides.has(a.name)) - Number(doorSides.has(b.name)));

  const maxSides = Math.max(xSpan, zSpan) >= 7 || height >= 8 ? 4 : 2;
  const sideCandidates = orderedSides.slice(0, maxSides).map((s) => s.cols);

  const out: BlueprintScaffoldStep[] = [];
  const usedScaffold = new Set<string>();
  const usedCols = new Set<string>();

  for (let sideIdx = 0; sideIdx < sideCandidates.length; sideIdx++) {
    const strip = sideCandidates[sideIdx];
    // Extract the longest contiguous unobstructed run so steps never jump across a blocked gap.
    let bestRun: Array<{ x: number; z: number }> = [];
    let curRun: Array<{ x: number; z: number }> = [];
    for (const col of strip) {
      const ck = `${col.x},${col.z}`;
      let ok = !blockedCols.has(ck) && !usedCols.has(ck);
      if (ok) {
        for (let dy = 0; dy <= maxStandOffset + 1; dy++) {
          if (occupied.has(cellKey(col.x, baseY + dy, col.z))) { ok = false; break; }
        }
      }
      if (ok) {
        curRun.push(col);
        if (curRun.length > bestRun.length) bestRun = curRun;
      } else {
        curRun = [];
      }
    }
    if (bestRun.length < 2) continue;

    // Stepped ramp: step i rises by at most +1 per adjacent column up to maxStandOffset.
    for (let i = 0; i < bestRun.length; i++) {
      const col = bestRun[i];
      const colHeight = Math.min(i + 1, maxStandOffset);
      if (out.length + colHeight > BLUEPRINT_LIMITS.MAX_SCAFFOLD_CELLS) break;
      usedCols.add(`${col.x},${col.z}`);
      for (let dy = 0; dy < colHeight; dy++) {
        const y = baseY + dy;
        const k = cellKey(col.x, y, col.z);
        if (occupied.has(k) || usedScaffold.has(k)) continue;
        usedScaffold.add(k);
        out.push({ pos: { x: col.x, y, z: col.z }, standY: y + 1, ring: sideIdx });
      }
    }
  }

  // Sort bottom-up so each step is placed cleanly before the higher step beside it.
  out.sort((a, b) => a.pos.y - b.pos.y || a.ring - b.ring || a.pos.x - b.pos.x || a.pos.z - b.pos.z);
  return out;
}

function resolveMaterialPalette(
  style: BlueprintStyle,
  overrides?: Partial<BlueprintMaterialPalette>
): BlueprintMaterialPalette {
  const base = STYLE_PRESETS[style];
  if (!overrides) return { ...base };
  const allowed: Array<keyof BlueprintMaterialPalette> = [
    'foundation',
    'wall',
    'pillar',
    'floor',
    'roof',
    'roofSlab',
    'window',
    'door',
    'stairs',
    'light',
  ];
  rejectUnknownKeys(overrides as Record<string, unknown>, allowed, 'materials');
  const next: BlueprintMaterialPalette = { ...base };
  for (const key of allowed) {
    const val = overrides[key];
    if (val !== undefined) {
      next[key] = normalizeRegistryName(val, `materials.${key}`);
    }
  }
  return next;
}

function generateGableRoof(
  setCell: (x: number, y: number, z: number, block: string, props?: Record<string, string | number | boolean>) => void,
  width: number,
  depth: number,
  roofBaseY: number,
  mat: BlueprintMaterialPalette
): void {
  // Gable ridge runs along the X axis (front/back slopes face south/north) when width >= depth;
  // otherwise ridge runs along Z axis. No floating overhang beyond walls to guarantee sturdy support.
  const ridgeAlongX = width >= depth;
  const span = ridgeAlongX ? depth : width;
  const levels = Math.ceil(span / 2);

  for (let lvl = 0; lvl < levels; lvl++) {
    const y = roofBaseY + lvl;
    const lo = lvl;
    const hi = span - 1 - lvl;

    if (ridgeAlongX) {
      // Fill gable triangles on west (x=0) and east (x=width-1) walls inside the slope.
      for (let z = lo + 1; z <= hi - 1; z++) {
        setCell(0, y, z, mat.wall);
        setCell(width - 1, y, z, mat.wall);
      }
      if (lo === hi) {
        // Odd span apex: cap ridge with slabs.
        for (let x = 0; x < width; x++) {
          setCell(x, y, lo, mat.roofSlab, { type: 'bottom' });
        }
      } else {
        // Place solid support strip under upper slope steps (including gable ends x=0 and x=width-1) so stairs always have sturdy support.
        if (lvl > 0) {
          for (let x = 0; x < width; x++) {
            setCell(x, y - 1, lo, mat.wall);
            setCell(x, y - 1, hi, mat.wall);
          }
        }
        for (let x = 0; x < width; x++) {
          setCell(x, y, lo, mat.roof, { facing: 'south', half: 'bottom' });
          setCell(x, y, hi, mat.roof, { facing: 'north', half: 'bottom' });
        }
      }
    } else {
      for (let x = lo + 1; x <= hi - 1; x++) {
        setCell(x, y, 0, mat.wall);
        setCell(x, y, depth - 1, mat.wall);
      }
      if (lo === hi) {
        for (let z = 0; z < depth; z++) {
          setCell(lo, y, z, mat.roofSlab, { type: 'bottom' });
        }
      } else {
        if (lvl > 0) {
          for (let z = 0; z < depth; z++) {
            setCell(lo, y - 1, z, mat.wall);
            setCell(hi, y - 1, z, mat.wall);
          }
        }
        for (let z = 0; z < depth; z++) {
          setCell(lo, y, z, mat.roof, { facing: 'east', half: 'bottom' });
          setCell(hi, y, z, mat.roof, { facing: 'west', half: 'bottom' });
        }
      }
    }
  }
}

function generateTemplateCells(
  template: BlueprintTemplate,
  opts: {
    width: number;
    depth: number;
    floors: number;
    roof: BlueprintRoof;
    mat: BlueprintMaterialPalette;
  }
): RawLocalCell[] {
  const { width, depth, floors, roof, mat } = opts;
  const grid = new Map<string, RawLocalCell>();
  const setCell = (
    x: number,
    y: number,
    z: number,
    block: string,
    props?: Record<string, string | number | boolean>
  ) => {
    if (x < 0 || y < 0 || z < 0) return;
    grid.set(cellKey(x, y, z), { x, y, z, block, ...(props ? { props } : {}) });
  };
  const delCell = (x: number, y: number, z: number) => {
    grid.delete(cellKey(x, y, z));
  };

  const floorHeight = 4;
  const doorX = Math.floor(width / 2);
  const doubleDoor = template === 'warehouse' && width >= 7;

  // Ground foundation & floor at y = 0
  for (let z = 0; z < depth; z++) {
    for (let x = 0; x < width; x++) {
      const isEdge = x === 0 || x === width - 1 || z === 0 || z === depth - 1;
      setCell(x, 0, z, isEdge ? mat.foundation : mat.floor);
    }
  }

  for (let f = 0; f < floors; f++) {
    const baseY = 1 + f * floorHeight;
    const wallTopY = baseY + floorHeight - 2; // 3 blocks interior clearance (y = baseY..baseY+2)
    const ceilingY = baseY + floorHeight - 1;

    // Corner pillars + perimeter walls
    for (let y = baseY; y <= wallTopY; y++) {
      for (let z = 0; z < depth; z++) {
        for (let x = 0; x < width; x++) {
          const onX = x === 0 || x === width - 1;
          const onZ = z === 0 || z === depth - 1;
          if (!onX && !onZ) continue;
          const isCorner = onX && onZ;
          if (isCorner) {
            setCell(x, y, z, mat.pillar, { axis: 'y' });
            continue;
          }
          // Window band on middle wall height (baseY + 1, plus baseY + 2 for villa tall windows)
          const isWindowBand = template === 'villa'
            ? (y === baseY + 1 || y === baseY + 2)
            : (y === baseY + 1);
          const nearCorner = (onZ && (x <= 1 || x >= width - 2)) || (onX && (z <= 1 || z >= depth - 2));
          const isDoorColumn = f === 0 && z === depth - 1 && (x === doorX || (doubleDoor && x === doorX - 1));
          const isWindowCell =
            isWindowBand &&
            !nearCorner &&
            !isDoorColumn &&
            ((onZ && (x - 1) % 3 !== 0) || (onX && (z - 1) % 3 !== 0));
          setCell(x, y, z, isWindowCell ? mat.window : mat.wall);
        }
      }
    }

    // Ground floor entry door(s) on south wall (z = depth - 1), facing north into the room
    if (f === 0) {
      delCell(doorX, baseY + 1, depth - 1);
      setCell(doorX, baseY, depth - 1, mat.door, { facing: 'north' });
      if (doubleDoor) {
        delCell(doorX - 1, baseY + 1, depth - 1);
        setCell(doorX - 1, baseY, depth - 1, mat.door, { facing: 'north' });
      }
    }

    // Floor slab / ceiling ring at ceilingY
    for (let z = 0; z < depth; z++) {
      for (let x = 0; x < width; x++) {
        const isEdge = x === 0 || x === width - 1 || z === 0 || z === depth - 1;
        if (f < floors - 1) {
          setCell(x, ceilingY, z, isEdge ? mat.pillar : mat.floor, isEdge ? { axis: 'y' } : undefined);
        } else {
          // Top perimeter ring for roof seating (or flat roof fill)
          if (roof === 'flat' || isEdge) {
            setCell(x, ceilingY, z, isEdge ? mat.wall : mat.floor);
          }
        }
      }
    }

    // Built-in walkable interior staircase connecting floor f -> floor f+1 along north interior wall (z = 1).
    // With floorHeight = 4, ceilingY = baseY + 3: place 3 steps at y = baseY..baseY+2 so the top step lands
    // cleanly flush with the upper floor at ceilingY, and carve stairwell headroom above the 3 steps only.
    if (f < floors - 1 && width >= 7 && depth >= 6) {
      const stairZ = 1;
      const startX = 2;
      const stepsCount = floorHeight - 1;
      for (let step = 0; step < stepsCount; step++) {
        const sx = startX + step;
        if (sx >= width - 2) break;
        const sy = baseY + step;
        setCell(sx, sy, stairZ, mat.stairs, { facing: 'east', half: 'bottom' });
        if (step > 0) {
          setCell(sx, sy - 1, stairZ, mat.wall);
        }
        delCell(sx, ceilingY, stairZ);
      }
    }

    // Interior floor torches near corners for mob-proof lighting (avoid stairwell on z=1)
    if (width >= 5 && depth >= 5) {
      const torchSpots: Array<[number, number]> = [
        [1, depth - 2],
        [width - 2, depth - 2],
      ];
      if (f === floors - 1 || width < 7) {
        torchSpots.push([1, 1], [width - 2, 1]);
      }
      for (const [tx, tz] of torchSpots) {
        if (!grid.has(cellKey(tx, baseY, tz))) {
          setCell(tx, baseY, tz, mat.light);
        }
      }
    }

    // Warehouse interior storage chest pairs along north wall
    if (template === 'warehouse' && f === 0 && width >= 7 && depth >= 6) {
      for (let cx = 2; cx <= width - 3; cx += 3) {
        if (cx + 1 <= width - 2) {
          setCell(cx, baseY, 1, 'chest', { facing: 'south' });
          setCell(cx + 1, baseY, 1, 'chest', { facing: 'south' });
        }
      }
    }
  }

  const roofBaseY = 1 + floors * floorHeight;
  if (roof === 'gable') {
    generateGableRoof(setCell, width, depth, roofBaseY, mat);
  } else {
    // Flat roof parapet trim with slabs
    for (let x = 0; x < width; x++) {
      setCell(x, roofBaseY, 0, mat.roofSlab, { type: 'bottom' });
      setCell(x, roofBaseY, depth - 1, mat.roofSlab, { type: 'bottom' });
    }
    for (let z = 1; z < depth - 1; z++) {
      setCell(0, roofBaseY, z, mat.roofSlab, { type: 'bottom' });
      setCell(width - 1, roofBaseY, z, mat.roofSlab, { type: 'bottom' });
    }
  }

  return [...grid.values()];
}

function compileRawCells(
  rawCells: RawLocalCell[],
  dims: { width: number; depth: number },
  origin: Vec3Like,
  facing: BlueprintFacing,
  meta: {
    name: string;
    kind: 'template' | 'layers';
    template?: BlueprintTemplate;
    style?: BlueprintStyle;
  }
): CompiledBlueprint {
  if (rawCells.length === 0) bad('Blueprint compiled to zero blocks.');
  if (rawCells.length > BLUEPRINT_LIMITS.MAX_TOTAL_CELLS) {
    bad(`Blueprint exceeds max ${BLUEPRINT_LIMITS.MAX_TOTAL_CELLS} blocks (got ${rawCells.length}).`);
  }

  const steps = rotationSteps(facing);
  const byPos = new Map<string, BlueprintCell>();

  for (const rc of rawCells) {
    if (isAirBlockName(rc.block)) continue;
    const rotated = rotateLocalPoint(rc.x, rc.y, rc.z, dims.width, dims.depth, steps);
    const pos: Vec3Like = {
      x: origin.x + rotated.x,
      y: origin.y + rotated.y,
      z: origin.z + rotated.z,
    };
    const props = sanitizeBlockProps(rc.block, rotateProps(rc.props, steps));
    const item = rc.item ?? blockNameToInventoryItem(rc.block);
    byPos.set(cellKey(pos.x, pos.y, pos.z), {
      pos,
      block: rc.block,
      item,
      ...(props ? { props } : {}),
      layer: rc.y,
    });
  }

  // Merge stacked two-cell doors: if (x, y, z) and (x, y+1, z) both specify the same *_door,
  // keep only the lower cell and track the upper cell for soft-block clearance.
  const doorUpperCells: Vec3Like[] = [];
  for (const [k, cell] of [...byPos.entries()]) {
    if (!cell.block.endsWith('_door')) continue;
    const below = byPos.get(cellKey(cell.pos.x, cell.pos.y - 1, cell.pos.z));
    if (below && below.block === cell.block) {
      byPos.delete(k);
      continue;
    }
    doorUpperCells.push({ x: cell.pos.x, y: cell.pos.y + 1, z: cell.pos.z });
  }

  const cells = sortCellsTopologically([...byPos.values()]);
  if (cells.length === 0) bad('Blueprint compiled to zero placeable blocks.');

  const materials: Record<string, number> = {};
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  const occupied = new Set<string>();

  for (const c of cells) {
    materials[c.item] = (materials[c.item] ?? 0) + 1;
    occupied.add(cellKey(c.pos.x, c.pos.y, c.pos.z));
    if (c.pos.x < minX) minX = c.pos.x;
    if (c.pos.y < minY) minY = c.pos.y;
    if (c.pos.z < minZ) minZ = c.pos.z;
    if (c.pos.x > maxX) maxX = c.pos.x;
    if (c.pos.y > maxY) maxY = c.pos.y;
    if (c.pos.z > maxZ) maxZ = c.pos.z;
  }
  for (const up of doorUpperCells) {
    occupied.add(cellKey(up.x, up.y, up.z));
    if (up.y > maxY) maxY = up.y;
  }

  const bounds: BlueprintBounds = {
    min: { x: minX, y: minY, z: minZ },
    max: { x: maxX, y: maxY, z: maxZ },
  };
  const doorLowerCells = cells.filter((c) => c.block.endsWith('_door')).map((c) => c.pos);
  const scaffoldPlan = computeScaffoldPlan(bounds, occupied, doorLowerCells);

  return {
    name: meta.name,
    kind: meta.kind,
    ...(meta.template ? { template: meta.template } : {}),
    ...(meta.style ? { style: meta.style } : {}),
    facing,
    origin,
    bounds,
    cells,
    materials,
    doorUpperCells,
    scaffoldPlan,
  };
}

/**
 * Validates and compiles either a parametric template blueprint or a compact `palette + layers` blueprint.
 */
export function compileBlueprintSpec(rawInput: unknown): CompiledBlueprint {
  assertPlainObject(rawInput, 'blueprint');
  const raw = rawInput as Record<string, unknown>;
  const hasTemplate = raw.template !== undefined;
  const hasLayers = raw.layers !== undefined;
  if (hasTemplate === hasLayers) {
    bad('Blueprint create requires exactly one of "template" or "layers" (+ "palette").');
  }

  const origin = assertIntPos(raw.origin, 'origin');
  const facing: BlueprintFacing = raw.facing !== undefined
    ? (assertEnum(raw.facing, BLUEPRINT_FACINGS, 'facing'), raw.facing as BlueprintFacing)
    : 'south';

  if (hasTemplate) {
    assertEnum(raw.template, BLUEPRINT_TEMPLATES, 'template');
    const template = raw.template as BlueprintTemplate;
    const style: BlueprintStyle = raw.style !== undefined
      ? (assertEnum(raw.style, BLUEPRINT_STYLES, 'style'), raw.style as BlueprintStyle)
      : 'oak_cobble';
    const roof: BlueprintRoof = raw.roof !== undefined
      ? (assertEnum(raw.roof, BLUEPRINT_ROOFS, 'roof'), raw.roof as BlueprintRoof)
      : 'gable';

    const defaults: Record<BlueprintTemplate, { x: number; z: number; floors: number }> = {
      cabin: { x: 7, z: 7, floors: 1 },
      villa: { x: 11, z: 9, floors: 2 },
      warehouse: { x: 9, z: 7, floors: 1 },
    };
    const def = defaults[template];
    let width = def.x;
    let depth = def.z;
    if (raw.size !== undefined) {
      assertPlainObject(raw.size, 'size');
      const sz = raw.size as Record<string, unknown>;
      rejectUnknownKeys(sz, ['x', 'z'], 'size');
      width = sz.x !== undefined ? (assertIntRange(sz.x, 'size.x', 5, 21), sz.x as number) : width;
      depth = sz.z !== undefined ? (assertIntRange(sz.z, 'size.z', 5, 21), sz.z as number) : depth;
    }
    const floors = raw.floors !== undefined
      ? (assertIntRange(raw.floors, 'floors', 1, 3), raw.floors as number)
      : def.floors;

    const overrides = raw.materials !== undefined
      ? (assertPlainObject(raw.materials, 'materials'), raw.materials as Partial<BlueprintMaterialPalette>)
      : undefined;
    const mat = resolveMaterialPalette(style, overrides);
    const name = typeof raw.name === 'string' && raw.name.trim()
      ? raw.name.trim().slice(0, 64)
      : `${template}_${width}x${depth}_${floors}f`;

    const rawCells = generateTemplateCells(template, { width, depth, floors, roof, mat });
    return compileRawCells(rawCells, { width, depth }, origin, facing, {
      name,
      kind: 'template',
      template,
      style,
    });
  }

  // Compact `palette + layers` blueprint
  assertPlainObject(raw.palette, 'palette');
  const rawPalette = raw.palette as Record<string, unknown>;
  const paletteEntries = Object.entries(rawPalette);
  if (paletteEntries.length < 1 || paletteEntries.length > BLUEPRINT_LIMITS.MAX_PALETTE_ENTRIES) {
    bad(`Param "palette" must have 1..${BLUEPRINT_LIMITS.MAX_PALETTE_ENTRIES} symbol entries.`);
  }
  const palette = new Map<string, { block: string; item?: string; props?: Record<string, string | number | boolean> }>();
  for (const [sym, spec] of paletteEntries) {
    if (sym.length !== 1 || sym === '.' || sym === ' ') {
      bad(`Palette key "${sym}" must be a single non-air character (not "." or space).`);
    }
    if (typeof spec === 'string') {
      palette.set(sym, { block: normalizeRegistryName(spec, `palette["${sym}"]`) });
    } else if (isPlainObject(spec)) {
      rejectUnknownKeys(spec, ['block', 'item', 'props'], `palette["${sym}"]`);
      const block = normalizeRegistryName(spec.block, `palette["${sym}"].block`);
      const item = spec.item !== undefined ? normalizeRegistryName(spec.item, `palette["${sym}"].item`) : undefined;
      const props = spec.props !== undefined
        ? assertPropsMap(spec.props, `palette["${sym}"].props`) as Record<string, string | number | boolean>
        : undefined;
      palette.set(sym, { block, ...(item ? { item } : {}), ...(props ? { props } : {}) });
    } else {
      bad(`Palette entry "${sym}" must be a block name string or { block, item?, props? }.`);
    }
  }

  if (!Array.isArray(raw.layers) || raw.layers.length < 1 || raw.layers.length > BLUEPRINT_LIMITS.MAX_HEIGHT) {
    bad(`Param "layers" must be an array of 1..${BLUEPRINT_LIMITS.MAX_HEIGHT} Y layers.`);
  }
  let width = 0;
  let depth = 0;
  const rawCells: RawLocalCell[] = [];
  for (let ly = 0; ly < raw.layers.length; ly++) {
    const layer = raw.layers[ly];
    if (!Array.isArray(layer) || layer.length < 1 || layer.length > BLUEPRINT_LIMITS.MAX_DIMENSION) {
      bad(`layers[${ly}] must be an array of 1..${BLUEPRINT_LIMITS.MAX_DIMENSION} row strings.`);
    }
    if (layer.length > depth) depth = layer.length;
    for (let lz = 0; lz < layer.length; lz++) {
      const row = layer[lz];
      if (typeof row !== 'string' || row.length > BLUEPRINT_LIMITS.MAX_DIMENSION) {
        bad(`layers[${ly}][${lz}] must be a string of length <= ${BLUEPRINT_LIMITS.MAX_DIMENSION}.`);
      }
      if (row.length > width) width = row.length;
      for (let lx = 0; lx < row.length; lx++) {
        const ch = row[lx];
        if (ch === '.' || ch === ' ') continue;
        const entry = palette.get(ch);
        if (!entry) bad(`Unknown palette symbol "${ch}" at layers[${ly}][${lz}][${lx}].`);
        rawCells.push({
          x: lx,
          y: ly,
          z: lz,
          block: entry.block,
          ...(entry.item ? { item: entry.item } : {}),
          ...(entry.props ? { props: entry.props } : {}),
        });
      }
    }
  }

  const name = typeof raw.name === 'string' && raw.name.trim()
    ? raw.name.trim().slice(0, 64)
    : `custom_${width}x${depth}_${raw.layers.length}h`;

  return compileRawCells(rawCells, { width: Math.max(1, width), depth: Math.max(1, depth) }, origin, facing, {
    name,
    kind: 'layers',
  });
}
