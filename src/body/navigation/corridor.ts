import type { Aabb6, NavEdgeLike, ShapeBox, TerrainViewLike, Vec3Like } from './types.js';

const eps = 1e-7;
const unit: readonly number[] = [0, 0, 0, 1, 1, 1];
const center = (p: Vec3Like): Vec3Like => ({ x: p.x + 0.5, y: p.y, z: p.z + 0.5 });

export const edit = (edge: NavEdgeLike): number | undefined =>
  edge.toBreak?.length || edge.toPlace?.length || edge.toUse?.length;

export const groundMotion = (dy: number): 'jump' | 'drop' | 'walk' =>
  dy > 0.6 ? 'jump' : dy < -0.6 ? 'drop' : 'walk';

export function eligibleContinuousDry(edge: NavEdgeLike | null | undefined, maxDropDown: number): boolean {
  if (!edge?.from || edge.bridge || edit(edge) || edge.occupied || edge.ice || edge.medium !== 'ground' ||
      (edge.from.medium && edge.from.medium !== 'ground')) return false;
  const dy = edge.y - edge.from.y;
  return dy >= -maxDropDown && dy <= 1.25 &&
    (edge.motion === groundMotion(dy) || (dy === 0 && edge.motion === 'diagonal'));
}

export function eligibleContinuousWater(edge: NavEdgeLike | null | undefined): boolean {
  if (!edge?.from || edge.bridge || edit(edge) || edge.occupied || edge.ice || edge.waterLanding) return false;
  if (edge.medium !== 'water' || (edge.from.medium && edge.from.medium !== 'water')) return false;
  if (!edge.motion || !['swim_horiz', 'swim_up', 'swim_down'].includes(edge.motion)) return false;
  const dx = Math.abs(edge.x - edge.from.x), dy = edge.y - edge.from.y, dz = Math.abs(edge.z - edge.from.z);
  return dx <= 1 && dz <= 1 && (dx + dz <= 1) && dy >= -1.25 && dy <= 1.25;
}

function crossesBoxBounds(
  a: Vec3Like,
  b: Vec3Like,
  loX: number,
  loY: number,
  loZ: number,
  hiX: number,
  hiY: number,
  hiZ: number,
): boolean {
  let enter = 0, leave = 1;
  const dx = b.x - a.x;
  if (Math.abs(dx) < eps) {
    if (a.x <= loX + eps || a.x >= hiX - eps) return false;
  } else {
    const t1 = (loX + eps - a.x) / dx, t2 = (hiX - eps - a.x) / dx;
    const mn = t1 < t2 ? t1 : t2, mx = t1 < t2 ? t2 : t1;
    if (mn > enter) enter = mn;
    if (mx < leave) leave = mx;
    if (enter >= leave) return false;
  }
  const dy = b.y - a.y;
  if (Math.abs(dy) < eps) {
    if (a.y <= loY + eps || a.y >= hiY - eps) return false;
  } else {
    const t1 = (loY + eps - a.y) / dy, t2 = (hiY - eps - a.y) / dy;
    const mn = t1 < t2 ? t1 : t2, mx = t1 < t2 ? t2 : t1;
    if (mn > enter) enter = mn;
    if (mx < leave) leave = mx;
    if (enter >= leave) return false;
  }
  const dz = b.z - a.z;
  if (Math.abs(dz) < eps) {
    if (a.z <= loZ + eps || a.z >= hiZ - eps) return false;
  } else {
    const t1 = (loZ + eps - a.z) / dz, t2 = (hiZ - eps - a.z) / dz;
    const mn = t1 < t2 ? t1 : t2, mx = t1 < t2 ? t2 : t1;
    if (mn > enter) enter = mn;
    if (mx < leave) leave = mx;
    if (enter >= leave) return false;
  }
  return true;
}

// Continuous segment vs. an open box, not a series of point samples.
export function crossesBox(a: Vec3Like, b: Vec3Like, box: ShapeBox): boolean {
  return crossesBoxBounds(a, b, box[0], box[1], box[2], box[3], box[4], box[5]);
}

export interface SweptBodyOpts {
  width?: number;
  height?: number;
  pad?: number;
  dry?: boolean;
}

export function sweptBodyClear(
  t: TerrainViewLike,
  a: Vec3Like,
  b: Vec3Like,
  { width = 0.6, height = 1.8, pad = 0.015, dry = false }: SweptBodyOpts = {},
): boolean {
  const half = width / 2 + pad;
  const hasAtXYZ = typeof t.atXYZ === 'function';
  const minX = Math.floor(Math.min(a.x, b.x) - half), maxX = Math.floor(Math.max(a.x, b.x) + half);
  const minZ = Math.floor(Math.min(a.z, b.z) - half), maxZ = Math.floor(Math.max(a.z, b.z) + half);
  const minY = Math.floor(Math.min(a.y, b.y)) - 1, maxY = Math.floor(Math.max(a.y, b.y) + height);
  for (let x = minX; x <= maxX; x++)
    for (let z = minZ; z <= maxZ; z++)
      for (let y = minY; y <= maxY; y++) {
        const s = hasAtXYZ ? t.atXYZ!(x, y, z) : t.at({ x, y, z });
        let shapes: readonly ShapeBox[];
        if (!s.loaded || s.fenced || s.isHazard || (dry && (s.isPointedDripstone ||
            (s.isWoodenDoorLike && !s.properties.open)))) {
          shapes = [unit];
        } else if (dry && (s.isWaterVolume || s.isWaterlogged)) {
          const ws = typeof t.waterSurface === 'function' ? t.waterSurface({ x, y, z }) : null;
          const fluidTop = ws !== null ? Math.max(0, Math.min(1, ws - y)) : 1;
          shapes = s.shapes;
          if (fluidTop > eps && crossesBoxBounds(a, b, x - half, y - height, z - half, x + 1 + half, y + fluidTop, z + 1 + half)) return false;
        } else {
          shapes = s.shapes;
        }
        for (let i = 0; i < shapes.length; i++) {
          const sh = shapes[i];
          if (crossesBoxBounds(a, b, x + sh[0] - half, y + sh[1] - height, z + sh[2] - half, x + sh[3] + half, y + sh[4], z + sh[5] + half)) return false;
        }
      }
  return true;
}

export interface SupportTop {
  stand: Vec3Like;
  ice: boolean;
  loX: number;
  hiX: number;
  loZ: number;
  hiZ: number;
}

// Contact is the intersection of the actual foot rectangle and a collision
// shape's horizontal top. Touching only along an edge carries no weight.
function* supportTops(t: TerrainViewLike, a: Vec3Like, b: Vec3Like, width: number, tolerance: number): Generator<SupportTop> {
  const half = width / 2, low = Math.floor(a.y - tolerance) - 1, high = Math.floor(a.y + tolerance);
  const hasAtXYZ = typeof t.atXYZ === 'function';
  for (let x = Math.floor(Math.min(a.x, b.x) - half); x < Math.max(a.x, b.x) + half; x++)
    for (let z = Math.floor(Math.min(a.z, b.z) - half); z < Math.max(a.z, b.z) + half; z++)
      for (let y = low; y <= high; y++) {
        const block = hasAtXYZ ? t.atXYZ!(x, y, z) : t.at({ x, y, z });
        if (!block.isSolidFloor) continue;
        for (const [x0, , z0, x1, y1, z1] of block.shapes) {
          const top = y + y1;
          if (Math.abs(top - a.y) >= tolerance || x1 - x0 <= eps || z1 - z0 <= eps) continue;
          yield { stand: { x, y: top, z }, ice: block.isIce, loX: x + x0 - half, hiX: x + x1 + half, loZ: z + z0 - half, hiZ: z + z1 + half };
        }
      }
}

const insideTop = (p: Vec3Like, s: SupportTop): boolean =>
  p.x > s.loX + eps && p.x < s.hiX - eps && p.z > s.loZ + eps && p.z < s.hiZ - eps;

export function footprintSupports(
  t: TerrainViewLike,
  feet: Vec3Like,
  { width = 0.6, height = 1.8, tolerance = 0.16 }: { width?: number; height?: number; tolerance?: number } = {},
): SupportTop[] {
  const tops = [...supportTops(t, feet, feet, width, tolerance)].filter((s) => insideTop(feet, s));
  if (!tops.length) return [];
  if (!t.obstacles(t.bodyBoxAt(feet, width, height)).length) return tops;
  return tops.filter((s) => feet.y < s.stand.y && s.stand.y - feet.y <= 0.002 &&
    !t.obstacles(t.bodyBoxAt({ x: feet.x, y: s.stand.y, z: feet.z }, width, height)).length);
}

type Interval = [number, number];

function pushSupportInterval(
  intervals: Interval[],
  a: Vec3Like,
  b: Vec3Like,
  loX: number,
  hiX: number,
  loZ: number,
  hiZ: number,
): void {
  let start = -Infinity, end = Infinity;
  const dx = b.x - a.x, lx = loX + eps, hx = hiX - eps;
  if (!dx) {
    if (a.x <= lx || a.x >= hx) return;
  } else {
    const u = (lx - a.x) / dx, v = (hx - a.x) / dx;
    start = Math.max(start, u < v ? u : v);
    end = Math.min(end, u < v ? v : u);
  }
  const dz = b.z - a.z, lz = loZ + eps, hz = hiZ - eps;
  if (!dz) {
    if (a.z <= lz || a.z >= hz) return;
  } else {
    const u = (lz - a.z) / dz, v = (hz - a.z) / dz;
    start = Math.max(start, u < v ? u : v);
    end = Math.min(end, u < v ? v : u);
  }
  if (start < end && start < 1 && end > 0) intervals.push([start, end]);
}

function intervalsCover(intervals: Interval[]): boolean {
  let covered = 0;
  for (const [lo, hi] of intervals.sort((u, v) => u[0] - v[0])) {
    if (lo >= covered) return false;
    covered = Math.max(covered, hi);
    if (covered > 1) return true;
  }
  return false;
}

// Unlike the sprint envelope, this only requires positive support along a
// slow take-up/brake. Merge time intervals; no gaps or point contacts count.
export function footprintCorridor(
  t: TerrainViewLike,
  a: Vec3Like,
  b: Vec3Like,
  { width = 0.6, height = 1.8 }: { width?: number; height?: number } = {},
): boolean {
  if (Math.abs(a.y - b.y) > eps || !sweptBodyClear(t, a, b, { width, height, pad: 0, dry: true })) return false;
  const intervals: Interval[] = [];
  for (const s of supportTops(t, a, b, width, 1e-5)) pushSupportInterval(intervals, a, b, s.loX, s.hiX, s.loZ, s.hiZ);
  return intervalsCover(intervals);
}

export interface GroundCorridorOpts {
  width?: number;
  height?: number;
  pad?: number;
  allowIce?: boolean;
  dry?: boolean;
}

// Continuous support across flat and step-height (<= 0.6) ground surfaces,
// supporting dirt_path, farmland, slabs, stairs, carpets, and snow while
// preserving swept body clearance and hazard/ice avoidance.
export function groundCorridor(
  t: TerrainViewLike,
  a: Vec3Like,
  b: Vec3Like,
  { width = 0.6, height = 1.8, pad = 0.015, allowIce = false }: GroundCorridorOpts = {},
): boolean {
  const dy = b.y - a.y;
  if (Math.abs(dy) > 0.6 + eps) return false;
  const pose = { width, height, pad, dry: true };
  if (Math.abs(dy) <= eps) {
    if (!sweptBodyClear(t, a, b, pose)) return false;
  } else {
    const crest = Math.max(a.y, b.y), aboveA = { ...a, y: crest }, aboveB = { ...b, y: crest };
    if (!sweptBodyClear(t, a, aboveA, pose) || !sweptBodyClear(t, aboveA, aboveB, pose) ||
        !sweptBodyClear(t, aboveB, b, pose)) return false;
  }
  const minY = Math.min(a.y, b.y), maxY = Math.max(a.y, b.y), half = width / 2 + pad;
  const dx = b.x - a.x, dz = b.z - a.z, isPoint = Math.abs(dx) <= eps && Math.abs(dz) <= eps;
  const intervals: Interval[] = [];
  let startCovered = false, endCovered = false;
  const hasAtXYZ = typeof t.atXYZ === 'function';
  const xMin = Math.floor(Math.min(a.x, b.x) - half), xMax = Math.max(a.x, b.x) + half;
  const zMin = Math.floor(Math.min(a.z, b.z) - half), zMax = Math.max(a.z, b.z) + half;
  const yMin = Math.floor(minY - 0.6) - 1, yMax = Math.floor(maxY + 0.6);
  const wHalf = width / 2;
  for (let x = xMin; x < xMax; x++)
    for (let z = zMin; z < zMax; z++)
      for (let y = yMin; y <= yMax; y++) {
        const block = hasAtXYZ ? t.atXYZ!(x, y, z) : t.at({ x, y, z });
        if (!block.loaded || block.fenced || !block.isSolidFloor || block.isWater || (!allowIce && block.isIce)) continue;
        const shapes = block.shapes;
        for (let i = 0; i < shapes.length; i++) {
          const sh = shapes[i];
          const x0 = sh[0], z0 = sh[2], x1 = sh[3], y1 = sh[4], z1 = sh[5];
          const top = y + y1;
          if (x1 - x0 <= eps || z1 - z0 <= eps || top < maxY - 0.6 - eps || top > minY + 0.6 + eps) continue;
          const loX = x + x0 - wHalf, hiX = x + x1 + wHalf, loZ = z + z0 - wHalf, hiZ = z + z1 + wHalf;
          const hitsA = Math.abs(top - a.y) < 1e-5 && a.x > loX + eps && a.x < hiX - eps && a.z > loZ + eps && a.z < hiZ - eps;
          const hitsB = Math.abs(top - b.y) < 1e-5 && b.x > loX + eps && b.x < hiX - eps && b.z > loZ + eps && b.z < hiZ - eps;
          if (hitsA) startCovered = true;
          if (hitsB) endCovered = true;
          if (isPoint) {
            if (hitsA && hitsB) return true;
            continue;
          }
          pushSupportInterval(intervals, a, b, loX, hiX, loZ, hiZ);
        }
      }
  if (isPoint || !startCovered || !endCovered) return false;
  return intervalsCover(intervals);
}

export interface JumpCorridorOpts {
  width?: number;
  height?: number;
  pad?: number;
  blocked?: ((a: Vec3Like, b: Vec3Like) => boolean) | null;
}

export interface JumpCorridorResult {
  ms: number;
  crest: number;
  clipped: boolean;
}

// O(1) voxel clearance + headroom + non-hazard support check for step-up jumps (0.6 < dy <= 1.25).
export function jumpCorridor(
  t: TerrainViewLike,
  from: Vec3Like,
  to: Vec3Like,
  { width = 0.6, height = 1.8, pad = 0, blocked }: JumpCorridorOpts = {},
): JumpCorridorResult | null {
  const dx = to.x - from.x, dz = to.z - from.z, dy = to.y - from.y;
  if (dy <= 0.6 || dy > 1.25 + eps || Math.max(Math.abs(dx), Math.abs(dz)) !== 1 ||
      t.surfaceAt(from) !== from.y || t.surfaceAt(to) !== to.y ||
      t.at(from).isWater || t.at(to).isWater) return null;
  const crest = to.y + 0.02, a = center(from), b = center(to);
  const aboveA = { ...a, y: crest }, aboveB = { ...b, y: crest };
  const dry = { width, height, pad, dry: true };
  if (!sweptBodyClear(t, a, aboveA, dry) || !sweptBodyClear(t, aboveA, aboveB, dry) ||
      !sweptBodyClear(t, aboveB, b, dry)) return null;
  if (blocked && (blocked(a, aboveA) || blocked(aboveA, aboveB) || blocked(aboveB, b))) return null;
  const ms = Math.max(320, Math.hypot(dx, dz) * 1000 / 4.317 + 90);
  return { ms, crest, clipped: false };
}

// Certify both stances and the volume above the lip, not a diagonal ray
// through the higher support. These are adjacent steps, never gap jumps.
export function elevationCorridor(
  t: TerrainViewLike,
  from: Vec3Like,
  to: Vec3Like,
  pose: GroundCorridorOpts & JumpCorridorOpts = {},
  maxDropDown = 3,
): boolean {
  const dy = to.y - from.y;
  if (!dy || dy > 1.25 || dy < -maxDropDown) return false;
  if (dy > 0.6) return !!jumpCorridor(t, from, to, pose);
  if (Math.abs(from.x - to.x) + Math.abs(from.z - to.z) !== 1) return false;
  const a = center(from), b = center(to);
  if (![from, to].every((p) => t.surfaceAt(p) === p.y && groundCorridor(t, center(p), center(p), pose))) return false;
  if (t.transitionBoxes(from, to).some((box) => t.obstacles(box).length)) return false;
  const crest = Math.max(from.y, to.y);
  const above = (p: Vec3Like) => ({ ...p, y: crest }), dry = { ...pose, dry: true };
  return sweptBodyClear(t, a, above(a), dry) && sweptBodyClear(t, above(a), above(b), dry) &&
    sweptBodyClear(t, above(b), b, dry);
}

export interface VerifyNavigationStepArgs {
  from: Vec3Like;
  to: Vec3Like;
  terrain: TerrainViewLike | null | undefined;
  inside?: (p: Vec3Like) => boolean;
  velocity?: Partial<Vec3Like> | null;
  kind?: string;
  maxDropDown?: number;
  allowWater?: boolean;
}

export interface VerifiedNavigationStep {
  pos: Vec3Like;
  jump: boolean;
  jumpClear?: boolean;
}

// Verify exact combat foot positions, including the run-out past a requested step.
export function verifyNavigationStep({
  from,
  to,
  terrain: t,
  inside = () => true,
  velocity,
  kind,
  maxDropDown = 1,
  allowWater = false,
}: VerifyNavigationStepArgs): VerifiedNavigationStep | null {
  if (!t || !inside(from)) return null;
  const dry = { pad: 0, dry: true };
  const ground = (a: Vec3Like, b: Vec3Like) => groundCorridor(t, a, b, dry);
  const tops = (a: Vec3Like, b: Vec3Like, min: number, max: number) =>
    supportTops(t, { ...a, y: (min + max) / 2 }, b, 0.6, (max - min) / 2 + eps);
  const landings = (p: Vec3Like, min: number, max: number): Vec3Like[] =>
    [...new Set([...tops(p, p, min, max)]
      .filter((s) => !s.ice && insideTop(p, s)).map((s) => s.stand.y))]
      .sort((a, b) => Math.abs(a - p.y) - Math.abs(b - p.y)).map((y) => ({ ...p, y }));
  const start = ground(from, from)
    ? from
    : landings(from, from.y - 0.16, from.y + 0.002).find((p) => inside(p) && ground(p, p));
  if (!start) {
    if (allowWater) {
      const flatWater = { ...to, y: from.y };
      const fromCell = t.at({ x: Math.floor(from.x), y: Math.floor(from.y), z: Math.floor(from.z) });
      if (fromCell.loaded && !fromCell.isHazard && fromCell.isWaterVolume) {
        const dxW = to.x - from.x, dzW = to.z - from.z;
        if (Math.hypot(dxW, dzW) <= eps) {
          return { pos: flatWater, jump: false, jumpClear: false };
        }
        if (inside(flatWater) && waterCorridor(t, from, flatWater, { pad: 0 })) {
          return { pos: flatWater, jump: false };
        }
        // Step out of shallow water onto adjacent dry bank (+0..+1.05m)
        for (const bank of landings(flatWater, from.y - 0.25, from.y + 1.05)) {
          if (inside(bank) && sweptBodyClear(t, from, { ...from, y: Math.max(from.y, bank.y) }, { pad: 0, dry: false }) &&
              sweptBodyClear(t, { ...from, y: Math.max(from.y, bank.y) }, bank, { pad: 0, dry: false })) {
            return { pos: bank, jump: bank.y > from.y + 0.15 };
          }
        }
      }
    }
    return null;
  }

  const dx = to.x - start.x, dz = to.z - start.z, length = Math.hypot(dx, dz);
  const maxJump = 1.25;
  if (!length) {
    const pos = { ...to, y: start.y }, crest = { ...pos, y: pos.y + maxJump };
    return { pos, jump: false, jumpClear: kind === 'hold' && inside(crest) && sweptBodyClear(t, pos, crest, dry) };
  }
  const speed = Math.hypot(velocity?.x ?? 0, velocity?.z ?? 0);
  const slow = kind !== 'knockback' && kind !== 'sprint' && speed < 0.045;
  const brake = Math.min(0.35, 2 * speed + 0.12) / length;
  const runout = (pos: Vec3Like): Vec3Like => ({ ...pos, x: pos.x + dx * brake, z: pos.z + dz * brake });
  const supported = (p: Vec3Like): boolean => {
    const x = Math.floor(p.x), y = Math.ceil(p.y - eps) - 1, z = Math.floor(p.z);
    const floor = t.at({ x, y, z });
    return floor.isSolidFloor && !floor.isIce && !floor.isWater && floor.shapes.some(([x0, , z0, x1, y1, z1]) =>
      Math.abs(y + y1 - p.y) <= eps && p.x >= x + x0 && p.x <= x + x1 && p.z >= z + z0 && p.z <= z + z1);
  };
  const lands = (pos: Vec3Like, footprint = false): boolean => {
    const stop = runout(pos);
    return inside(pos) && inside(stop) && (footprint || (supported(pos) && supported(stop))) && ground(pos, stop);
  };
  const flat = { ...to, y: start.y };
  if (ground(start, flat) && lands(flat, slow)) return { pos: flat, jump: false };

  for (const pos of landings(flat, start.y - maxDropDown, start.y + maxJump)) {
    const dy = pos.y - start.y, jump = dy > 0.6;
    if (Math.abs(dy) <= eps || (jump && kind === 'knockback') || !lands(pos)) continue;
    if (Math.abs(dy) <= 0.6) {
      if (ground(start, pos)) return { pos, jump: false };
      continue;
    }
    const intervals: Interval[] = [];
    for (const s of tops(start, pos, Math.min(start.y, pos.y), Math.max(start.y, pos.y))) {
      if (s.ice || Math.min(Math.abs(s.stand.y - start.y), Math.abs(s.stand.y - pos.y)) > eps) continue;
      pushSupportInterval(intervals, start, pos, s.loX, s.hiX, s.loZ, s.hiZ);
    }
    if (!intervalsCover(intervals)) continue; // A step up/down, not a gap jump.
    const y = jump ? start.y + maxJump : start.y, a = { ...start, y }, b = { ...pos, y };
    if (inside(a) && inside(b) && sweptBodyClear(t, start, a, dry) &&
        sweptBodyClear(t, a, b, dry) && sweptBodyClear(t, b, pos, dry)) return { pos, jump };
  }
  return null;
}

export function waterCorridor(
  t: TerrainViewLike,
  a: Vec3Like | null | undefined,
  b: Vec3Like | null | undefined,
  { width = 0.6, height = 1.8, pad = 0.015 }: { width?: number; height?: number; pad?: number } = {},
): boolean {
  if (!a || !b || Math.abs(b.y - a.y) > 1.35 + eps) return false;
  if (!sweptBodyClear(t, a, b, { width, height, pad, dry: false })) return false;
  const dest = { x: Math.floor(b.x), y: Math.floor(b.y), z: Math.floor(b.z) };
  const bd = t.at(dest);
  if (!bd.loaded || bd.fenced || bd.isHazard || !bd.isWaterVolume) return false;
  return t.hasBodyClearance(dest, b.y);
}

export function corridorBounds(a: Vec3Like, b: Vec3Like, brake: Vec3Like, height: number, width: number, crest: number): Aabb6 {
  const half = width / 2 + 0.015;
  return [
    Math.floor(Math.min(a.x, b.x, brake.x) - half),
    Math.floor(Math.min(a.y, b.y)) - 1,
    Math.floor(Math.min(a.z, b.z, brake.z) - half),
    Math.floor(Math.max(a.x, b.x, brake.x) + half),
    Math.max(Math.ceil(Math.max(a.y, b.y) + height), Math.floor(Math.max(crest, brake.y) + height)),
    Math.floor(Math.max(a.z, b.z, brake.z) + half),
  ];
}
