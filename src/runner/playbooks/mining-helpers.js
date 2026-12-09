const __bc = () => globalThis.__BLOCK_CLASSES;
const FALLBACK_AIR = new Set(['air', 'cave_air', 'void_air']);
const FALLBACK_LAVA_FIRE = new Set(['lava', 'flowing_lava', 'fire', 'soul_fire']);
const FALLBACK_WATER = new Set(['water', 'flowing_water', 'bubble_column', 'kelp', 'kelp_plant', 'seagrass', 'tall_seagrass']);
const FALLBACK_UNBREAKABLE = new Set([
  'bedrock', 'barrier', 'end_portal_frame', 'end_portal', 'nether_portal',
  'command_block', 'chain_command_block', 'repeating_command_block',
  'structure_block', 'jigsaw', 'reinforced_deepslate', 'spawner',
]);
const FALLBACK_FALLING = new Set([
  'sand', 'red_sand', 'gravel', 'suspicious_sand', 'suspicious_gravel',
  'anvil', 'chipped_anvil', 'damaged_anvil', 'dragon_egg',
]);
const isAirBlock = (n) => __bc()?.isAirBlockName ? __bc().isAirBlockName(n) : FALLBACK_AIR.has(n);
const isWaterBlock = (n) => __bc()?.isWaterBlockName ? __bc().isWaterBlockName(n) : FALLBACK_WATER.has(n);
const isLavaOrFire = (n) => __bc()?.isLavaBlockName ? (__bc().isLavaBlockName(n) || __bc().isFireBlockName(n)) : FALLBACK_LAVA_FIRE.has(n);
const isUnbreakable = (n) => __bc()?.isUnbreakableBlockName ? __bc().isUnbreakableBlockName(n) : FALLBACK_UNBREAKABLE.has(n);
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
const isFallingBlock = (name) => __bc()?.isFallingBlockName
  ? __bc().isFallingBlockName(name)
  : Boolean(name && (FALLBACK_FALLING.has(name) || name.endsWith('_concrete_powder')));

export function isSafeToBreak(grid, x, y, z, opts = {}) {
  if (!grid || !grid.inBounds(x, y, z)) return false;
  const block = grid.at(x, y, z);
  if (!block || block === 'unloaded' || block === 'uncertain') return false;
  if (isAirBlock(block) || isLavaOrFire(block) || isWaterBlock(block) || isUnbreakable(block)) {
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
    if (isLavaOrFire(nb)) return false;
  }
  if (grid.inBounds(x, y + 1, z)) {
    const above = grid.at(x, y + 1, z);
    if (!opts?.allowWater && isWaterBlock(above)) return false;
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
      !grid.isPassable(x, y, z) && !grid.isHazard(x, y, z) && !isWaterBlock(block) &&
      !isFallingBlock(block) && !/_(door|trapdoor|fence|fence_gate|wall)$/.test(block));
  };
  return [[1, 0], [-1, 0], [0, 1], [0, -1]].flatMap(([dx, dz]) => {
    const x = here.x + dx, z = here.z + dz, to = { x: x + 0.5, y, z: z + 0.5 };
    const supported = solid(x, y - 1, z);
    if (!supported && !(allowSupport && grid.isAirLike(x, y - 1, z) && solid(x, y - 2, z))) return [];
    let breaks = 0;
    for (let h = y; h <= Math.max(y, here.y) + 1; h++) {
      const block = grid.at(x, h, z);
      if (grid.isHazard(x, h, z) || isWaterBlock(block) || avoid(block)) return [];
      if (grid.isPassable(x, h, z)) continue;
      if (!isSafeToBreak(grid, x, h, z, { requireKnownNeighbors: true })) return [];
      breaks++;
    }
    return [{ to, breaks, places: supported ? 0 : 1, score: (toward ? dist3(to, toward) : 0) + breaks * 0.45 + (supported ? 0 : 4) }];
  }).sort((a, b) => a.score - b.score);
}

const AQUATIC_NAMES = new Set('clay,kelp,kelp_plant,seagrass,tall_seagrass,sea_pickle,sea_lantern,sponge,wet_sponge,sugar_cane,lily_pad,mud,mangrove_roots,muddy_mangrove_roots'.split(','));
export const isAquaticTarget = (ns) => (Array.isArray(ns) ? ns : [ns]).some((r) => {
  const n = typeof r === 'string' ? r.replace(/^minecraft:/, '') : '';
  return Boolean(n && (AQUATIC_NAMES.has(n) || n.startsWith('prismarine')));
});
export const exposureTier = (e) => e?.exposure == null ? (e?.waterAbove ? 3 : 0) :
  e.exposure === 'open_air' ? (e.waterAdjacent ? (e.waterAbove ? 3 : 1) : 0) :
  e.exposure === 'buried' && !e.waterAdjacent ? 2 : 3;
export function scoreDryFirst(e, o = {}) {
  const t = o.aquatic ? 0 : exposureTier(e), d = o.dist ?? e.distance ?? 0;
  return { tier: t, score: Number(((Math.min(8, o.yieldNear ?? e.count ?? 1) * (!o.aquatic && d <= 6 && !t ? 6 : 1)) / (1 + (o.cost ?? d) + (t === 3 ? 16 : t === 2 ? 4 : t * 2) + (o.visible === false ? 1 : 0))).toFixed(4)) };
}
export async function roamFrontier(/** @type {any} */ opts = {}) {
  const { mc, helpers: h, snap, radius = 48, maxHops = 3, route, maxBreak, maxPlace, workY, state = /** @type {any} */ ({}), budget, probe } = opts;
  const r = radius || 32, sec = Math.max(16, Math.min(32, Math.round(r * 0.65))), hop = Math.min(36, Math.max(18, Math.round(r * 0.75)));
  const sk = (p) => `${Math.floor(p.x / sec)},${Math.floor(p.z / sec)}`, vis = new Set(state.visitedSectors ?? []), blk = new Set(state.blockedSectors ?? []), start = snap?.pos;
  if (!start) return { snap, hops: 0, movedDistance: 0, visitedSectorsCount: vis.size, stopReason: 'no_pos' };
  vis.add(sk(start));
  let cur = snap, hops = 0, ang0 = typeof state.lastAngle === 'number' ? state.lastAngle : ((snap.yaw ?? 0) + Math.PI / 2), sr = 'max_hops', pr = null;
  const lim = Math.max(1, Math.min(6, Math.floor(maxHops) || 3)), pFn = h?.probeTerrainWaypoint ?? globalThis.__BOX_HELPERS?.probeTerrainWaypoint;
  const mvBase = { timeoutMs: 18_000, ...(route && { route }), ...(maxBreak !== undefined && { maxBreak }), ...(maxPlace !== undefined && { maxPlace }) };
  const out = (reason, ex = {}) => {
    state.visitedSectors = [...vis].slice(-32); state.blockedSectors = [...blk].slice(-32); state.lastAngle = ang0;
    return { snap: cur, hops, movedDistance: Number(dist3(start, cur.pos).toFixed(2)), visitedSectorsCount: vis.size, stopReason: reason, probeResult: pr, ...ex };
  };
  for (let i = 0; i < lim; i++) {
    if (budget?.nearLimit?.(2, 4)) { sr = 'budget_slice'; break; }
    let ok = false;
    for (const d of [0, 1, -1, 2, -2, 3, -3, 4]) {
      const ang = ang0 + (d * Math.PI) / 4, cand = { x: Math.round(cur.pos.x + Math.cos(ang) * hop), y: workY ?? Math.floor(cur.pos.y), z: Math.round(cur.pos.z + Math.sin(ang) * hop) }, ck = sk(cand);
      if (vis.has(ck) || blk.has(ck)) continue;
      const wp = typeof pFn === 'function' ? await pFn(mc, cur.pos, cand) : { kind: 'unchanged', point: cand };
      const mvArgs = (wp.kind === 'snapped' || wp.kind === 'unchanged') && wp.point ? { to: wp.point, range: 3, ...mvBase }
        : cur.dimension === 'overworld' && workY == null ? { overland: { x: cand.x, z: cand.z, range: 4 }, ...mvBase } : null;
      if (!mvArgs) { blk.add(ck); continue; }
      const mv = await (h?.retryOnReflexPause ? h.retryOnReflexPause(() => mc.move(mvArgs)) : mc.move(mvArgs)), pf = h?.classifyReceipt?.(mv);
      if (pf?.isUnknown) return out('unconfirmed_effect', { effects: 'unknown' });
      if (pf?.isReflexPause) return out('paused_by_reflex', { paused: true });
      const prev = cur.pos, fresh = await mc.observe({ what: 'state' }).catch(() => null);
      if (fresh?.pos) cur = fresh;
      if (dist3(prev, cur.pos) < 4 && !mv?.reached) { blk.add(ck); continue; }
      vis.add(sk(cur.pos)); ang0 = ang; hops++; ok = true;
      if (probe && (pr = await probe(cur))?.found) return out('found');
      break;
    }
    if (!ok) { sr = 'no_unvisited_sector'; break; }
  }
  return out(sr);
}
