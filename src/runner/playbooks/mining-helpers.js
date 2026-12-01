const AIR_BLOCKS = new Set(['air', 'cave_air', 'void_air']);
const LAVA_OR_FIRE = new Set(['lava', 'flowing_lava', 'fire', 'soul_fire']);
const WATER_BLOCKS = new Set(['water', 'flowing_water']);
const UNBREAKABLE_BLOCKS = new Set([
  'bedrock', 'barrier', 'end_portal_frame', 'end_portal', 'nether_portal',
  'command_block', 'chain_command_block', 'repeating_command_block',
  'structure_block', 'jigsaw', 'reinforced_deepslate', 'spawner',
]);
const FALLING_BLOCKS = new Set([
  'sand', 'red_sand', 'gravel', 'suspicious_sand', 'suspicious_gravel',
  'anvil', 'chipped_anvil', 'damaged_anvil', 'dragon_egg',
]);
const FACE_DIRS = [
  [1, 0, 0], [-1, 0, 0],
  [0, 1, 0], [0, -1, 0],
  [0, 0, 1], [0, 0, -1],
];

const cellKey = (x, y, z) => `${x},${y},${z}`;
const floorPos = (p) => ({
  x: Math.floor(p?.x ?? 0),
  y: Math.floor(p?.y ?? 0),
  z: Math.floor(p?.z ?? 0),
});
const dist3 = (a, b) => Math.hypot((a.x ?? 0) - (b.x ?? 0), (a.y ?? 0) - (b.y ?? 0), (a.z ?? 0) - (b.z ?? 0));
const isFallingBlock = (name) => Boolean(name && (FALLING_BLOCKS.has(name) || name.endsWith('_concrete_powder')));

export function isSafeToBreak(grid, x, y, z, opts = {}) {
  if (!grid || !grid.inBounds(x, y, z)) return false;
  const block = grid.at(x, y, z);
  if (!block || block === 'unloaded' || block === 'uncertain') return false;
  if (AIR_BLOCKS.has(block) || LAVA_OR_FIRE.has(block) || WATER_BLOCKS.has(block) || UNBREAKABLE_BLOCKS.has(block)) {
    return false;
  }
  const requireKnown = opts?.requireKnownNeighbors === true;
  for (const [dx, dy, dz] of FACE_DIRS) {
    const nx = x + dx, ny = y + dy, nz = z + dz;
    if (!grid.inBounds(nx, ny, nz)) {
      if (requireKnown) return false;
      continue;
    }
    const nb = grid.at(nx, ny, nz);
    if (!nb || nb === 'unloaded' || nb === 'uncertain') return false;
    if (LAVA_OR_FIRE.has(nb)) return false;
  }
  if (grid.inBounds(x, y + 1, z)) {
    const above = grid.at(x, y + 1, z);
    if (!opts?.allowWater && WATER_BLOCKS.has(above)) return false;
    if (!opts?.allowFalling && !isFallingBlock(block) && isFallingBlock(above)) return false;
  }
  return true;
}

export function findReachableAir(grid, cur) {
  const reachable = new Set();
  if (!grid) return reachable;
  const base = floorPos(cur);
  const standableFeet = new Set();
  const standableAir = new Set();
  const standableCoords = [];
  const queue = [];

  const isPassableSafe = (x, y, z) =>
    grid.inBounds(x, y, z) && grid.isPassable(x, y, z) && !grid.isHazard(x, y, z);
  const isStandableFoot = (x, y, z) =>
    isPassableSafe(x, y, z) && isPassableSafe(x, y + 1, z);

  const pushStandable = (x, y, z) => {
    if (!isStandableFoot(x, y, z)) return;
    const fk = cellKey(x, y, z);
    if (standableFeet.has(fk)) return;
    standableFeet.add(fk);
    queue.push([x, y, z]);
    for (const cy of [y, y + 1]) {
      const ck = cellKey(x, cy, z);
      if (!standableAir.has(ck)) {
        standableAir.add(ck);
        reachable.add(ck);
        standableCoords.push([x, cy, z]);
      }
    }
  };

  pushStandable(base.x, base.y, base.z);
  if (queue.length === 0) pushStandable(base.x, base.y - 1, base.z);
  if (queue.length === 0) {
    let best = null, bestDist = Infinity;
    for (let y = grid.min.y; y <= grid.max.y - 1; y++) {
      for (let z = grid.min.z; z <= grid.max.z; z++) {
        for (let x = grid.min.x; x <= grid.max.x; x++) {
          if (!isStandableFoot(x, y, z)) continue;
          const d = dist3({ x, y, z }, base);
          if (d < bestDist) { bestDist = d; best = [x, y, z]; }
        }
      }
    }
    if (best && bestDist <= 6) pushStandable(best[0], best[1], best[2]);
  }

  for (let qi = 0; qi < queue.length; qi++) {
    const [x, y, z] = queue[qi];
    for (const [dx, dy, dz] of FACE_DIRS) pushStandable(x + dx, y + dy, z + dz);
  }

  for (let i = 0; i < standableCoords.length; i++) {
    const [x, y, z] = standableCoords[i];
    for (const [dx, dy, dz] of FACE_DIRS) {
      const nx = x + dx, ny = y + dy, nz = z + dz;
      if (!isPassableSafe(nx, ny, nz)) continue;
      const nk = cellKey(nx, ny, nz);
      if (!reachable.has(nk) && dist3({ x: nx, y: ny, z: nz }, base) <= 4.2) reachable.add(nk);
    }
  }
  return reachable;
}

export function findPeelChain(grid, cur, reachableAir, tx, ty, tz, safeOpts = {}) {
  if (!grid || !grid.inBounds(tx, ty, tz) || !isSafeToBreak(grid, tx, ty, tz, safeOpts)) return [];
  const air = reachableAir && reachableAir.size > 0 ? reachableAir : findReachableAir(grid, cur);
  for (const [dx, dy, dz] of FACE_DIRS) {
    if (air.has(cellKey(tx + dx, ty + dy, tz + dz))) return [{ x: tx, y: ty, z: tz }];
  }

  const targetKey = cellKey(tx, ty, tz);
  const distMap = new Map();
  const prevMap = new Map();
  const deque = [];

  for (const k of air) {
    const [x, y, z] = k.split(',').map(Number);
    let touchesWall = false;
    for (const [dx, dy, dz] of FACE_DIRS) {
      const nx = x + dx, ny = y + dy, nz = z + dz;
      if (grid.inBounds(nx, ny, nz) && !air.has(cellKey(nx, ny, nz))) {
        touchesWall = true;
        break;
      }
    }
    if (touchesWall) {
      distMap.set(k, 0);
      prevMap.set(k, null);
      deque.push([x, y, z, 0]);
    }
  }
  if (deque.length === 0) {
    const base = floorPos(cur);
    const clamped = [
      Math.max(grid.min.x, Math.min(grid.max.x, base.x)),
      Math.max(grid.min.y, Math.min(grid.max.y, base.y)),
      Math.max(grid.min.z, Math.min(grid.max.z, base.z)),
    ];
    const ck = cellKey(clamped[0], clamped[1], clamped[2]);
    distMap.set(ck, 0);
    prevMap.set(ck, null);
    deque.push([...clamped, 0]);
  }

  let found = false;
  while (deque.length > 0) {
    let bestIdx = 0;
    for (let i = 1; i < deque.length; i++) if (deque[i][3] < deque[bestIdx][3]) bestIdx = i;
    const [x, y, z, cost] = deque.splice(bestIdx, 1)[0];
    const k = cellKey(x, y, z);
    if (cost > (distMap.get(k) ?? Infinity)) continue;
    if (k === targetKey) { found = true; break; }
    for (const [dx, dy, dz] of FACE_DIRS) {
      const nx = x + dx, ny = y + dy, nz = z + dz;
      if (!grid.inBounds(nx, ny, nz)) continue;
      const nk = cellKey(nx, ny, nz);
      const isOpen = air.has(nk) || (cost > 0 && grid.isPassable(nx, ny, nz) && !grid.isHazard(nx, ny, nz));
      let stepCost;
      if (isOpen) stepCost = 0;
      else if (nk === targetKey || !safeOpts.canPeel || safeOpts.canPeel(grid.at(nx, ny, nz))) {
        if (!isSafeToBreak(grid, nx, ny, nz, nk === targetKey ? safeOpts : undefined)) continue;
        stepCost = 1;
      }
      else continue;
      const nextCost = cost + stepCost;
      if (nextCost < (distMap.get(nk) ?? Infinity)) {
        distMap.set(nk, nextCost);
        prevMap.set(nk, k);
        deque.push([nx, ny, nz, nextCost]);
      }
    }
  }
  if (!found) return [];

  const reversed = [];
  let trace = targetKey;
  while (trace) {
    const [x, y, z] = trace.split(',').map(Number);
    if (!air.has(trace) && !grid.isPassable(x, y, z)) reversed.push({ x, y, z });
    trace = prevMap.get(trace) ?? null;
  }
  return reversed.reverse();
}

// Quote one supported step in an adjacent column; the body owns the actual path.
export function quoteWorkSteps(grid, from, y, toward, avoid, allowSupport) {
  const here = floorPos(from);
  const solid = (x, y, z) => {
    const block = grid.at(x, y, z);
    return Boolean(block && !['unknown', 'unloaded', 'uncertain'].includes(block) &&
      !grid.isPassable(x, y, z) && !grid.isHazard(x, y, z) && !WATER_BLOCKS.has(block) &&
      !isFallingBlock(block) && !/_(door|trapdoor|fence|fence_gate|wall)$/.test(block));
  };
  return [[1, 0], [-1, 0], [0, 1], [0, -1]].flatMap(([dx, dz]) => {
    const x = here.x + dx, z = here.z + dz, to = { x: x + 0.5, y, z: z + 0.5 };
    const supported = solid(x, y - 1, z);
    if (!supported && !(allowSupport && grid.isAirLike(x, y - 1, z) && solid(x, y - 2, z))) return [];
    let breaks = 0;
    for (let h = y; h <= Math.max(y, here.y) + 1; h++) {
      const block = grid.at(x, h, z);
      if (grid.isHazard(x, h, z) || WATER_BLOCKS.has(block) || avoid(block)) return [];
      if (grid.isPassable(x, h, z)) continue;
      if (!isSafeToBreak(grid, x, h, z, { requireKnownNeighbors: true })) return [];
      breaks++;
    }
    return [{ to, breaks, places: supported ? 0 : 1, score: (toward ? dist3(to, toward) : 0) + breaks * 0.45 + (supported ? 0 : 4) }];
  }).sort((a, b) => a.score - b.score);
}
