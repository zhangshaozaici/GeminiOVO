const AIR_BLOCKS = new Set(['air', 'cave_air', 'void_air']);
const NON_SOLID_PASSABLE = new Set([
  'air', 'cave_air', 'void_air',
  'short_grass', 'tall_grass', 'grass', 'fern', 'large_fern', 'dead_bush',
  'dandelion', 'poppy', 'blue_orchid', 'allium', 'azure_bluet', 'oxeye_daisy',
  'cornflower', 'lily_of_the_valley', 'sugar_cane', 'vine', 'glow_lichen',
  'torch', 'wall_torch', 'soul_torch', 'soul_wall_torch', 'snow',
]);
const LAVA_OR_FIRE = new Set(['lava', 'flowing_lava', 'fire', 'soul_fire']);
const WATER_BLOCKS = new Set(['water', 'flowing_water']);

const floorPos = (p) => ({
  x: Math.floor(p?.x ?? 0),
  y: Math.floor(p?.y ?? 0),
  z: Math.floor(p?.z ?? 0),
});
const dist3 = (a, b) => Math.hypot((a.x ?? 0) - (b.x ?? 0), (a.y ?? 0) - (b.y ?? 0), (a.z ?? 0) - (b.z ?? 0));

const knownBlock = (block) => Boolean(block && !['unloaded', 'uncertain', 'unknown'].includes(block));
const isNaturalTerrain = (block) => /^(?:stone|granite|diorite|andesite|deepslate|tuff|dirt|coarse_dirt|rooted_dirt|grass_block|dirt_path|farmland|podzol|mycelium|moss_block|mud|clay|sand|red_sand|gravel|snow_block|netherrack|basalt|blackstone|soul_sand|soul_soil|end_stone)$|_(?:leaves|log|stem|ore)$/.test(block);
const isGround = (grid, x, y, z) => {
  const b = grid.at(x, y, z);
  return knownBlock(b) && !grid.isPassable(x, y, z) && !grid.isHazard(x, y, z) &&
    !/_(?:fence|fence_gate|wall|door|trapdoor|leaves)$/.test(b) && grid.propsAt(x, y, z)?.waterlogged !== true;
};

export function dryStances(grid, near) {
  return grid.findCells((_b, x, y, z) =>
    grid.isPassable(x, y, z) && grid.isPassable(x, y + 1, z) && isGround(grid, x, y - 1, z))
    .map(({ x, y, z }) => ({ x: x + 0.5, y, z: z + 0.5 }))
    .sort((a, b) => dist3(a, near) - dist3(b, near));
}

// Level retains sound ground, cuts natural overburden, and fills only supported columns.
export function padColumn(grid, pos, bottom, top) {
  const { x, y, z } = pos;
  const clear = [], fill = [];
  for (let h = top; h > y; h--) {
    const b = grid.at(x, h, z);
    if (grid.isAirLike(x, h, z)) continue;
    if (!knownBlock(b) || (!isNaturalTerrain(b) && !grid.isPassable(x, h, z) && !WATER_BLOCKS.has(b))) return null;
    if (!WATER_BLOCKS.has(b)) clear.push({ x, y: h, z });
  }
  for (let h = y; h >= bottom - 1; h--) {
    if (isGround(grid, x, h, z)) {
      // Flowing or standing water above the pad is not an open build volume.
      for (let v = y + 1; v <= top; v++) if (WATER_BLOCKS.has(grid.at(x, v, z))) return null;
      return { clear, fill };
    }
    const b = grid.at(x, h, z);
    if (h < bottom || !(grid.isAirLike(x, h, z) || WATER_BLOCKS.has(b))) return null;
    fill.push({ x, y: h, z });
  }
  return null;
}

/**
 * Decodes `mc.observe({ what: 'box' })` RLE payload into fast 3D index lookups.
 * Layout order matches `WorldQuery.observeBox`: outer `y`, middle `z`, inner `x`.
 */
export function decodeBox(box) {
  if (!box || !box.min || !box.max || !Array.isArray(box.palette) || !Array.isArray(box.rle)) {
    throw new Error('Invalid RLE box payload.');
  }
  const min = floorPos(box.min);
  const max = floorPos(box.max);
  const sx = box.size?.x ?? (max.x - min.x + 1);
  const sy = box.size?.y ?? (max.y - min.y + 1);
  const sz = box.size?.z ?? (max.z - min.z + 1);
  const total = sx * sy * sz;
  let indices = (typeof Uint16Array === 'function' && box.palette.length <= 65535)
    ? new Uint16Array(total)
    : new Array(total);
  let cursor = 0;
  for (let i = 0; i < box.rle.length; i++) {
    const [palIdx, runLen] = box.rle[i];
    const end = Math.min(total, cursor + runLen);
    for (let j = cursor; j < end; j++) indices[j] = palIdx;
    cursor = end;
  }

  const paletteEntries = box.palette.slice();
  const paletteNames = box.palette.map((e) => (typeof e === 'string' ? e : (e?.block ?? 'unknown')));
  const paletteProps = box.palette.map((e) => (e && typeof e === 'object' ? (e.props ?? null) : null));
  const plainNameToIdx = new Map();
  for (let i = 0; i < paletteNames.length; i++) {
    if (paletteProps[i] === null && !plainNameToIdx.has(paletteNames[i])) {
      plainNameToIdx.set(paletteNames[i], i);
    }
  }

  const inBounds = (x, y, z) => x >= min.x && x <= max.x && y >= min.y && y <= max.y && z >= min.z && z <= max.z;
  const flatIdx = (x, y, z) => (y - min.y) * (sx * sz) + (z - min.z) * sx + (x - min.x);
  const at = (x, y, z) => (inBounds(x, y, z) ? paletteNames[indices[flatIdx(x, y, z)]] ?? null : null);
  const entryAt = (x, y, z) => (inBounds(x, y, z) ? paletteEntries[indices[flatIdx(x, y, z)]] ?? null : null);
  const propsAt = (x, y, z) => (inBounds(x, y, z) ? paletteProps[indices[flatIdx(x, y, z)]] ?? null : null);

  const internPalette = (blockName, props = null) => {
    const clean = typeof blockName === 'string' ? blockName : 'unknown';
    if (props == null && plainNameToIdx.has(clean)) return plainNameToIdx.get(clean);
    const nextIdx = paletteNames.length;
    if (nextIdx >= 65535 && !(indices instanceof Array)) indices = Array.from(indices);
    paletteNames.push(clean);
    paletteProps.push(props ?? null);
    paletteEntries.push(props != null ? { block: clean, props } : clean);
    if (props == null && !plainNameToIdx.has(clean)) plainNameToIdx.set(clean, nextIdx);
    return nextIdx;
  };

  const set = (x, y, z, blockName, props = null) => {
    if (!inBounds(x, y, z)) return false;
    indices[flatIdx(x, y, z)] = internPalette(blockName, props);
    return true;
  };

  const merge = (otherGrid) => {
    if (!otherGrid || !otherGrid.min || !otherGrid.max || typeof otherGrid.at !== 'function') return 0;
    const x0 = Math.max(min.x, otherGrid.min.x), x1 = Math.min(max.x, otherGrid.max.x);
    const y0 = Math.max(min.y, otherGrid.min.y), y1 = Math.min(max.y, otherGrid.max.y);
    const z0 = Math.max(min.z, otherGrid.min.z), z1 = Math.min(max.z, otherGrid.max.z);
    if (x0 > x1 || y0 > y1 || z0 > z1) return 0;
    let updated = 0;
    for (let y = y0; y <= y1; y++) {
      for (let z = z0; z <= z1; z++) {
        for (let x = x0; x <= x1; x++) {
          const b = otherGrid.at(x, y, z);
          if (!b || b === 'unloaded' || b === 'uncertain') continue;
          const p = typeof otherGrid.propsAt === 'function' ? otherGrid.propsAt(x, y, z) : null;
          set(x, y, z, b, p);
          updated++;
        }
      }
    }
    return updated;
  };

  const isAirLike = (x, y, z) => AIR_BLOCKS.has(at(x, y, z));
  const isPassable = (x, y, z) => NON_SOLID_PASSABLE.has(at(x, y, z));
  const isHazard = (x, y, z) => {
    const b = at(x, y, z);
    return LAVA_OR_FIRE.has(b) || WATER_BLOCKS.has(b) || b === 'magma_block';
  };
  const findCells = (predicate) => {
    const out = [];
    for (let y = min.y; y <= max.y; y++) {
      for (let z = min.z; z <= max.z; z++) {
        for (let x = min.x; x <= max.x; x++) {
          const b = at(x, y, z);
          if (predicate(b, x, y, z)) out.push({ x, y, z, block: b });
        }
      }
    }
    return out;
  };

  return Object.freeze({
    min,
    max,
    size: { x: sx, y: sy, z: sz },
    complete: Boolean(box.complete),
    palette: paletteEntries,
    inBounds,
    at,
    entryAt,
    propsAt,
    set,
    merge,
    isAirLike,
    isPassable,
    isHazard,
    findCells,
  });
}

export async function probeTerrainWaypoint(activeMc, cur, targetPoint) {
  if (!activeMc || typeof activeMc.observe !== 'function') return { kind: 'unchanged', point: targetPoint };
  if (dist3(cur, targetPoint) > 44) return { kind: 'unchanged', point: targetPoint };
  const fx = Math.floor(targetPoint.x), fy = Math.floor(targetPoint.y), fz = Math.floor(targetPoint.z);
  const min = { x: fx - 1, y: Math.max(-64, fy - 12), z: fz - 1 };
  const max = { x: fx + 1, y: Math.min(319, fy + 12), z: fz + 1 };
  let box = null;
  try {
    box = await activeMc.observe({ what: 'box', min, max, includeProps: true });
  } catch {
    return { kind: 'unchanged', point: targetPoint };
  }
  if (!box || !box.min || !box.max || !Array.isArray(box.palette) || !Array.isArray(box.rle)) {
    return { kind: 'unchanged', point: targetPoint };
  }
  let grid;
  try {
    grid = decodeBox(box);
  } catch {
    return { kind: 'unchanged', point: targetPoint };
  }
  let best = null, bestScore = Infinity;
  for (let y = grid.min.y + 1; y <= grid.max.y - 1; y++) {
    for (let z = grid.min.z; z <= grid.max.z; z++) {
      for (let x = grid.min.x; x <= grid.max.x; x++) {
        if (!isGround(grid, x, y - 1, z) || !grid.isPassable(x, y, z) || !grid.isPassable(x, y + 1, z)) continue;
        const score = Math.abs(y - targetPoint.y) * 10 + Math.hypot(x - fx, z - fz);
        if (score < bestScore) {
          bestScore = score;
          best = { x: Number((x + 0.5).toFixed(2)), y, z: Number((z + 0.5).toFixed(2)) };
        }
      }
    }
  }
  if (best) return { kind: 'snapped', point: best };
  return { kind: 'fallback_goal', point: null };
}
