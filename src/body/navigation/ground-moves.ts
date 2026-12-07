import { key } from './terrain.js';
import { stanceCenter } from './stance-graph.js';
import { groundCorridor, sweptBodyClear } from './corridor.js';
import { parkourCandidates } from './parkour.js';
import {
  SAFE_WATER_DEPTH,
  diagonals,
  directions,
  elevationOrLevel,
  groundMotion,
  groundTime,
  naturalWaterLanding,
} from './route-policy.js';
import type { GroundCandidate, InitializedMoveState, NavEdgeInstance, NavigationMovementsHost } from './movements-host.js';
import type { NavObstacleHit, StancePos, TerrainViewLike, Vec3Like } from './types.js';

type SurfaceNearTerrain = {
  surfaceAtXYZ?: (x: number, y: number, z: number) => number | null;
  surfaceAt: (p: Vec3Like) => number | null;
  atXYZ?: (x: number, y: number, z: number) => { isSolidFloor?: boolean; maxY: number };
  at: (p: Vec3Like) => { isSolidFloor?: boolean; maxY: number };
};

function surfaceNear(t: SurfaceNearTerrain, hasSurfaceXYZ: boolean, hasAtXYZ: boolean, cx: number, refY: number, cz: number): number | null {
  const base = Math.floor(refY);
  const s0 = hasSurfaceXYZ && t.surfaceAtXYZ ? t.surfaceAtXYZ(cx, base, cz) : t.surfaceAt({ x: cx, y: base, z: cz });
  if (s0 !== null && Math.abs(s0 - refY) <= 0.15) return s0;
  const frac = refY - base;
  if (frac >= 0.85) {
    const sUp = hasSurfaceXYZ && t.surfaceAtXYZ ? t.surfaceAtXYZ(cx, base + 1, cz) : t.surfaceAt({ x: cx, y: base + 1, z: cz });
    if (sUp !== null && Math.abs(sUp - refY) <= 0.15) return sUp;
  } else if (frac <= 0.15) {
    const bBelow = hasAtXYZ && t.atXYZ ? t.atXYZ(cx, base - 1, cz) : t.at({ x: cx, y: base - 1, z: cz });
    if (bBelow.isSolidFloor && bBelow.maxY >= 0.85 && bBelow.maxY < 1 - 1e-6) {
      const sDn = hasSurfaceXYZ && t.surfaceAtXYZ ? t.surfaceAtXYZ(cx, base - 1, cz) : t.surfaceAt({ x: cx, y: base - 1, z: cz });
      if (sDn !== null && Math.abs(sDn - refY) <= 0.15) return sDn;
    }
  }
  return null;
}

export function* groundCandidates(host: NavigationMovementsHost, from: InitializedMoveState): Generator<GroundCandidate> {
  const { terrain: t, spec, graph } = host.stateFor(from);
  const hasAtXYZ = typeof t.atXYZ === 'function';
  const atXYZ = hasAtXYZ
    ? (x: number, y: number, z: number) => t.atXYZ!(x, y, z)
    : (x: number, y: number, z: number) => t.at({ x, y, z });
  const water = atXYZ(from.x, from.y, from.z).isWaterVolume;
  const fromIce = atXYZ(from.x, Math.floor(from.y - 0.01), from.z).isIce;
  const intFromY = Number.isInteger(from.y);
  const fastCardinalHits = (to: Vec3Like, dy: number): Map<string, NavObstacleHit> | null => {
    if (!intFromY || !Number.isInteger(to.y) || dy < -1 || dy > 1) return null;
    const fx = from.x, fy = from.y, fz = from.z, tx = to.x, ty = to.y, tz = to.z;
    const belowF = atXYZ(fx, fy - 1, fz), belowT = atXYZ(tx, ty - 1, tz);
    if (!belowF.loaded || belowF.fenced || belowF.isHazard || belowF.maxY > 1 ||
        !belowT.loaded || belowT.fenced || belowT.isHazard || belowT.maxY > 1) return null;
    const hits = new Map<string, NavObstacleHit>();
    const visit = (cx: number, cy: number, cz: number): boolean => {
      const b = atXYZ(cx, cy, cz);
      if (!b.loaded || b.fenced || b.isHazard || b.isWoodenDoorLike || (b.shapes.length && !b.isFullBlock)) return false;
      if (b.isFullBlock) hits.set(cx + ',' + cy + ',' + cz, { pos: { x: cx, y: cy, z: cz }, b });
      return true;
    };
    for (let y = fy; y <= (dy > 0 ? fy + 2 : fy + 1); y++) if (!visit(fx, y, fz)) return null;
    for (let y = ty; y <= (dy < 0 ? ty + 2 : ty + 1); y++) if (!visit(tx, y, tz)) return null;
    return hits;
  };
  const fromFloorX = Math.floor(from.x), fromFloorY = Math.floor(from.y), fromFloorZ = Math.floor(from.z);
  for (const [dx, dz] of directions) {
    const bx = fromFloorX + dx, by = fromFloorY, bz = fromFloorZ + dz;
    const lowest = from.y - Math.max(spec.maxDropDown, spec.allowWater ? spec.waterDrop : 0);
    const fyFloor = fromFloorY, minEditFloorY = fyFloor - 2;
    let blockedBelow = false;
    for (let ly = Math.floor(from.y + 1.25), endY = Math.floor(lowest - 1); ly >= endY; ly--) {
      if (blockedBelow && ly < minEditFloorY) break;
      const { pos: p, block: b, ground: to } = graph.layer(bx, ly, bz);
      if (ly <= fyFloor && b.loaded && !b.isWaterVolume && b.isFullBlock && b.maxY >= 1) blockedBelow = true;
      if (!b.loaded) { if (p.y === by) host.denied('unloaded', p, from); continue; }
      if (b.fenced) { if (p.y === by) host.denied('write_fence', p); continue; }
      if (b.isClimbable && !b.isHazard && !b.isWaterVolume && Math.abs(p.y - from.y) <= 1.25 &&
          t.hasBodyClearance(p, p.y) && t.transitionBoxes(from, { ...p, y: p.y }).every((box) => !t.obstacles(box).length)) {
        yield {
          to: { ...p, y: p.y, medium: 'climb' },
          motion: 'climb',
          ms: 380 + Math.abs(from.y - p.y) * 80,
        };
      }
      if (spec.allowWater && b.isWaterVolume) {
        const stepUpWater = p.y === fyFloor + 1 && (water || atXYZ(p.x, p.y - 1, p.z).isSolidFloor);
        if ((p.y <= from.y || stepUpWater) && p.y >= lowest &&
            (p.y === by || stepUpWater || water || !atXYZ(p.x, p.y + 1, p.z).isWaterVolume)) {
          const deep = from.y - p.y > SAFE_WATER_DEPTH && !water;
          const landing = deep ? naturalWaterLanding(t, from, p, {
            waterDrop: spec.waterDrop,
            oxygenLevel: host.oxygenLevel,
            blocked: (a, b2) => host.entities.occupies(b2, a),
          }) : null;
          if (deep ? landing : Math.abs(from.y - p.y) <= 1.25 && t.transitionBoxes(from, p).every((box) => !t.obstacles(box).length)) {
            const aboveP = atXYZ(p.x, p.y + 1, p.z);
            const surfaceBreathable = !aboveP.isWaterVolume && t.breathable({ x: p.x + 0.5, y: p.y + 1.62, z: p.z + 0.5 });
            const bankEntrySurface = !water && !deep && surfaceBreathable;
            const motion = stepUpWater ? 'swim_up' : deep ? 'dive' : (p.y < from.y - 0.6 && !bankEntrySurface) ? 'swim_down' : 'swim_horiz';
            yield {
              to: { ...p, medium: 'water' },
              motion,
              ms: 340 + Math.abs(from.y - p.y) * 80 + (water ? 0 : host.waterEntryPenalty),
              waterLanding: landing,
            };
          }
        }
      }
      if (!to || to.y - from.y > 1.25 || from.y - to.y > spec.maxDropDown || atXYZ(to.x, to.y, to.z).isWater) { continue; }
      const dy = to.y - from.y, motion = groundMotion(dy);
      if ((motion === 'jump' || motion === 'drop' || dy < -0.45) && b.name === 'farmland') {
        continue;
      }
      if (dy < -1 && !water && ((Number.isInteger(to.y) && (atXYZ(to.x, to.y, to.z).isFullBlock || atXYZ(to.x, to.y + 1, to.z).isFullBlock)) ||
          !t.hasBodyClearance(to))) { continue; }
      let hits = fastCardinalHits(to, dy);
      let boxes: ReturnType<TerrainViewLike['transitionBoxes']> | null = null;
      if (!hits) {
        boxes = t.transitionBoxes(from, to);
        hits = new Map();
        for (const box of boxes) for (const h of t.obstacles(box)) hits.set(key(h.pos), h);
        for (let y = Math.floor(to.y); y < to.y + 1.8; y++) {
          const v = atXYZ(to.x, y, to.z);
          if (v.shapes.length && !v.isFullBlock && v.name?.endsWith('_door') && !v.properties.open) {
            const pos = { x: to.x, y, z: to.z };
            hits.set(to.x + ',' + y + ',' + to.z, { pos, b: v });
          }
        }
        if (hits.size) {
          let hasUnloaded = false, hasFenced = false, hasLoadedWall = false;
          for (const h of hits.values()) {
            if (!h.b.loaded) hasUnloaded = true;
            else if (h.b.fenced) hasFenced = true;
            else hasLoadedWall = true;
          }
          if (hasFenced) host.denied('write_fence', to);
          else if (hasUnloaded && !hasLoadedWall) host.denied('unloaded', to, from);
          else if (hasLoadedWall && spec.mode === 'safe') host.denied('no_path', to);
        }
      } else if (hits.size && spec.mode === 'safe') {
        host.denied('no_path', to);
      }
      if (motion === 'drop' && !water && !hits.size && !host.dryDrop(t, from, to)) { continue; }
      let witness = null;
      if (motion === 'jump' && !water && from.medium === 'ground' && !hits.size) {
        witness = host.jumpWitness(t, from, to);
        if (!witness) { continue; }
      }
      const ice = Boolean(to.ice || fromIce);
      const cruise = host.sprintAvailable && from.medium === 'ground' && !water && !hits.size;
      yield { to: { ...to, ice }, motion, ms: witness?.ms ?? groundTime(from, to, motion, ice, cruise), boxes, hits, stairJump: witness };
    }
  }
}

export function dryDrop(t: TerrainViewLike, from: Vec3Like, to: Vec3Like): boolean {
  const a = stanceCenter(from), b = stanceCenter(to), top = { ...b, y: a.y };
  return sweptBodyClear(t, a, top, { dry: true, pad: 0 }) && sweptBodyClear(t, top, b, { dry: true, pad: 0 });
}

export function* terrainEdges(
  host: NavigationMovementsHost,
  from: InitializedMoveState,
  t: TerrainViewLike,
  water: boolean,
  blockedOut: GroundCandidate[] | null = null,
): Generator<NavEdgeInstance | null> {
  const allowEdit = host.canEditFrom();
  const fyFloor = Math.floor(from.y);
  const openCols = new Set<string>();
  for (const c of host.groundCandidates(from)) {
    if (!c) continue;
    if (c.hits?.size) {
      if (allowEdit && c.to.y - from.y >= -1) {
        if (blockedOut) blockedOut.push(c);
        else yield host.clearanceEdit(from, c);
      } else {
        if (!allowEdit && [...c.hits.values()].every((h) => h.b.loaded && !h.b.fenced)) host.denied('no_path', c.to);
      }
    } else {
      if (c.to.medium === 'ground' && Math.floor(c.to.y) === fyFloor) openCols.add(c.to.x + ',' + c.to.z);
      yield host.edge(from, c.to, c.motion, c.motion, c.ms, { boxes: c.boxes ?? undefined, lazyBoxes: !c.boxes, stairJump: c.stairJump, waterLanding: c.waterLanding });
    }
  }
  if (blockedOut && openCols.size) {
    const wantHigher = host.goal?.wantHigherFor ? host.goal.wantHigherFor(from, t) :
      (host.goal?.point ? host.goal.point.y > from.y + 0.5 : false);
    const goalY = host.goal?.point?.y ?? host.goal?.targets?.[0]?.y;
    const wantLower = host.goal?.wantLowerFor?.(from, t) || (typeof goalY === 'number' && Number.isFinite(goalY) && goalY < from.y - 0.5);
    for (let idx = blockedOut.length - 1; idx >= 0; idx--) {
      const c = blockedOut[idx], col = c.to.x + ',' + c.to.z;
      if (openCols.has(col) && ((c.to.y > from.y + 0.6 && !wantHigher) || (c.to.y < from.y - 0.6 && !wantLower))) {
        blockedOut.splice(idx, 1);
      }
    }
  }
  const hasAtXYZ = typeof t.atXYZ === 'function';
  const hasSurfaceXYZ = typeof t.surfaceAtXYZ === 'function';
  const fxFloor = Math.floor(from.x), fzFloor = Math.floor(from.z);
  for (const [dx, dz] of diagonals) {
    const tx = from.x + dx, tz = from.z + dz;
    const txf = Math.floor(tx), tzf = Math.floor(tz);
    const destY = !water ? surfaceNear(t, hasSurfaceXYZ, hasAtXYZ, txf, from.y, tzf) : null;
    const side1Y = destY !== null ? surfaceNear(t, hasSurfaceXYZ, hasAtXYZ, Math.floor(from.x + dx), from.y, fzFloor) : null;
    const side2Y = side1Y !== null ? surfaceNear(t, hasSurfaceXYZ, hasAtXYZ, fxFloor, from.y, Math.floor(from.z + dz)) : null;
    const clear = destY !== null && side1Y !== null && side2Y !== null &&
      groundCorridor(t, stanceCenter(from), { x: tx + 0.5, y: destY, z: tz + 0.5 });
    if (clear) {
      const to = { x: tx, y: destY, z: tz, medium: 'ground' as const };
      yield host.edge(from, to, 'walk', 'walk', groundTime(from, to, 'walk', false, host.sprintAvailable), { primitive: 'diagonal' });
    }
    if (water || from.medium !== 'ground') continue;
    const y = hasSurfaceXYZ ? t.surfaceAtXYZ!(txf, fyFloor + 1, tzf) : t.surfaceAt({ x: tx, y: from.y + 1, z: tz });
    if (y === null || y - from.y <= 0.6 || y - from.y > 1.25) continue;
    const elevated = { x: tx, y, z: tz };
    const supBlock = hasAtXYZ ? t.atXYZ!(elevated.x, Math.floor(elevated.y - 1e-6), elevated.z) : t.at({ x: elevated.x, y: Math.floor(elevated.y - 1e-6), z: elevated.z });
    if (supBlock.name === 'farmland') continue;
    const witness = host.jumpWitness(t, from, elevated);
    yield witness ? host.edge(from, elevated, 'jump', 'jump', witness.ms, { stairJump: witness }) : null;
  }
  const fromBlock = hasAtXYZ ? t.atXYZ!(from.x, from.y, from.z) : t.at(from);
  if ((water && host.spec.allowWater) || fromBlock.isClimbable) {
    for (let dy = -1; dy <= 1; dy += 2) {
      const ty = fyFloor + dy;
      const b = hasAtXYZ ? t.atXYZ!(fxFloor, ty, fzFloor) : t.at({ x: fxFloor, y: ty, z: fzFloor });
      if (!b.loaded) continue;
      const clearBody = typeof t.hasBodyClearanceXYZ === 'function' ? t.hasBodyClearanceXYZ(fxFloor, ty, fzFloor, ty) : t.hasBodyClearance({ x: fxFloor, y: ty, z: fzFloor }, ty);
      if (!clearBody) continue;
      let motion: string | null = null;
      let climbExitTop = false;
      if (water && host.spec.allowWater && b.isWaterVolume) {
        motion = dy > 0 ? 'swim_up' : 'swim_down';
      } else if (fromBlock.isClimbable) {
        const topSurf = (hasSurfaceXYZ ? t.surfaceAtXYZ!(fxFloor, ty, fzFloor) : t.surfaceAt({ x: fxFloor, y: ty, z: fzFloor }));
        climbExitTop = dy > 0 && fromBlock.name === 'scaffolding' && topSurf === ty;
        if (b.isClimbable || (dy < 0 && topSurf === ty) || climbExitTop) motion = 'climb';
      }
      if (motion) {
        const stepMs = motion === 'swim_down' ? 680 : 340;
        yield host.edge(from, { x: fxFloor, y: ty, z: fzFloor, medium: motion === 'climb' ? (climbExitTop ? 'ground' : 'climb') : 'water' }, motion, motion, stepMs);
      }
    }
  }
}

export function* parkourEdges(
  host: NavigationMovementsHost,
  from: InitializedMoveState,
  t: TerrainViewLike,
  { naturalYielded = null }: { naturalYielded?: number | null } = {},
): Generator<NavEdgeInstance | null> {
  const fy = Math.floor(from.y), checkLow = from.y - fy <= 0.5;
  const hasAtXYZ = typeof t.atXYZ === 'function';
  const hasSurfaceXYZ = typeof t.surfaceAtXYZ === 'function';
  const target = host.goal?.point ?? host.goal?.targets?.[0] ?? null;
  const nearTarget = target ? Math.hypot(target.x - from.x, target.y - from.y, target.z - from.z) <= 8 : false;
  const readSurf = (cx: number, cy: number, cz: number): number | null =>
    hasSurfaceXYZ ? t.surfaceAtXYZ!(cx, cy, cz) : t.surfaceAt({ x: cx, y: cy, z: cz });
  const blockedDirections: Array<[number, number]> = [];
  for (const [dx, dz] of directions) {
    const nx = Math.floor(from.x + dx), nz = Math.floor(from.z + dz);
    const b1 = hasAtXYZ ? t.atXYZ!(nx, fy + 1, nz) : t.at({ x: nx, y: fy + 1, z: nz });
    const b0 = hasAtXYZ ? t.atXYZ!(nx, fy, nz) : t.at({ x: nx, y: fy, z: nz });
    const blocked = b1.isFullBlock || (checkLow && b0.isFullBlock);
    const y0 = blocked ? null : readSurf(nx, fy, nz);
    if (y0 !== null && Math.abs(y0 - from.y) <= 0.25 && !b0.isWater) continue;
    // Skip normal 1-block uphill/downhill slopes and 2-high solid walls; only trigger parkour on actual gaps/drops/hazards/vaults
    const yUp = readSurf(nx, fy + 1, nz);
    if (yUp !== null && yUp - from.y > 0.25 && yUp - from.y <= 1.25 && !b1.isWater) continue;
    const bBelow = hasAtXYZ ? t.atXYZ!(nx, fy - 1, nz) : t.at({ x: nx, y: fy - 1, z: nz });
    const yDn = readSurf(nx, fy - 1, nz);
    if (yDn !== null && from.y - yDn > 0.25 && from.y - yDn <= 1.25 && !bBelow.isWater) continue;
    if (b0.isFullBlock && b1.isFullBlock && (naturalYielded ?? 0) > 2) continue;
    blockedDirections.push([dx, dz]);
  }
  if (naturalYielded !== 0 && blockedDirections.length === 0 && !nearTarget) return;
  if (blockedDirections.length > 0 && target && (naturalYielded ?? 0) > 1 && !nearTarget) {
    const tdx = target.x - from.x, tdz = target.z - from.z;
    if (!blockedDirections.some(([dx, dz]) => tdx * dx + tdz * dz >= 0)) return;
  }
  const head2 = hasAtXYZ ? t.atXYZ!(from.x, fy + 2, from.z) : t.at({ x: from.x, y: fy + 2, z: from.z });
  const head3 = hasAtXYZ ? t.atXYZ!(from.x, fy + 3, from.z) : t.at({ x: from.x, y: fy + 3, z: from.z });
  if (head2.shapes.length > 0 || head3.shapes.length > 0) {
    let hasRunway = blockedDirections.length < directions.length;
    if (!hasRunway) {
      for (const [dx, dz] of diagonals) {
        const nx = from.x + dx, nz = from.z + dz;
        if ((hasAtXYZ ? t.atXYZ!(nx, fy + 1, nz) : t.at({ x: nx, y: fy + 1, z: nz })).isFullBlock) continue;
        if (checkLow && (hasAtXYZ ? t.atXYZ!(nx, fy, nz) : t.at({ x: nx, y: fy, z: nz })).isFullBlock) continue;
        const y = hasSurfaceXYZ ? t.surfaceAtXYZ!(Math.floor(nx), fy, Math.floor(nz)) : t.surfaceAt({ x: nx, y: from.y, z: nz });
        if (y !== null && Math.abs(y - from.y) <= 0.25) { hasRunway = true; break; }
      }
    }
    if (!hasRunway) return;
  }
  for (const macro of parkourCandidates(t, from, host.spec, host.goal)) {
    yield macro ? host.edge(from, { ...macro.landing, medium: 'ground' }, 'parkour', 'parkour', macro.cost, { parkour: macro }) : null;
  }
}

export function stableOutlet(
  host: NavigationMovementsHost,
  from: InitializedMoveState,
  to: StancePos,
  primitive = 'walk',
): NavEdgeInstance | null {
  if (key(from) === key(to)) return null;
  const t = host.terrainFor(from), motion = groundMotion(to.y - from.y);
  const stairJump = motion === 'jump' ? host.jumpWitness(t, from, to) : false;
  if ((motion === 'jump' && !stairJump) || !elevationOrLevel(t, from, to, host.spec.maxDropDown)) return null;
  return host.edge(from, to, motion, motion, (stairJump && stairJump.ms) || groundTime(from, to, motion, false), { primitive, stairJump });
}
