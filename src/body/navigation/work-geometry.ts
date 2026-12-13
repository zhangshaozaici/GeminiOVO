import { LIMITS } from '../../contracts/index.js';
import { distance, hasCollisionOcclusion, intersects, offset } from './terrain.js';
import type {
  Aabb6,
  AxisKey,
  GeometryDiagnosis,
  GeometryHit,
  GeometryHitOpts,
  GeometryMode,
  GeometryPose,
  GeometryPoseInput,
  PlacementFootprintEntry,
  RaycastHit,
  ShapeBox,
  TerrainCellDesc,
  TerrainViewLike,
  Vec3Like,
} from './types.js';

export type { GeometryHit, GeometryHitOpts, GeometryMode, GeometryPose, RaycastHit } from './types.js';

export const STOP_XZ = 0.19, STOP_Y = 0.09;
const PLAN_PAD = 0.07;
const keys: readonly AxisKey[] = ['x', 'y', 'z'] as const;
const eps = 1e-4;
const box: readonly number[] = [0, 0, 0, 1, 1, 1];
const faces: readonly (readonly [number, number])[] = [[1, 1], [0, 1], [0, -1], [2, 1], [2, -1], [1, -1]];
const cap: Record<string, number> = Object.freeze({ place: LIMITS.BUILD_SMALL_MAX_REACH, dig: 4.5, use: LIMITS.BUILD_SMALL_MAX_REACH });
const planningCap: Record<string, number> = Object.freeze({ place: 4.0, dig: 4.25, use: 4.0 });
const pad: Vec3Like = { x: PLAN_PAD, y: STOP_Y, z: PLAN_PAD };
const coords = (a: Vec3Like): [number, number, number] => [a.x, a.y, a.z];
const xyz = ([x, y, z]: readonly number[]): Vec3Like => ({ x, y, z });
const translated = (shape: ShapeBox, p: Vec3Like): number[] => shape.map((x, i) => x + p[keys[i % 3]]);
const inset = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));
const sameCell = (a: Partial<Vec3Like> | null | undefined, b: Partial<Vec3Like> | null | undefined): boolean =>
  keys.every((k) => a?.[k] === b?.[k]);
const finitePoint = (p: Partial<Vec3Like> | null | undefined): p is Vec3Like =>
  keys.every((k) => Number.isFinite(p?.[k]));

function isFootprintWithPos(entry: PlacementFootprintEntry | Vec3Like): entry is PlacementFootprintEntry & { pos: Vec3Like } {
  return Boolean(entry && typeof entry === 'object' && 'pos' in entry && entry.pos != null);
}

// Footprints describe space reserved by the placement, not just the default
// state's collision shape. Keep the full cells clear for all legal variants.
export function placementCells(target: Vec3Like, opts: GeometryHitOpts = {}): Vec3Like[] | null {
  const spec = opts.placementSpec, anchor = spec?.anchor ?? opts.anchor;
  if (anchor && !sameCell(anchor, target)) return null;
  const footprint = opts.footprint ?? spec?.footprint;
  if (footprint == null) return [target];
  if (!Array.isArray(footprint)) return null;
  const cells = footprint.map((c) => (isFootprintWithPos(c) ? c.pos : c));
  const valid = cells.every((c) => keys.every((k) => Number.isSafeInteger(c?.[k])));
  if (!valid) return null;
  const typedCells = cells as Vec3Like[];
  return typedCells.some((c) => sameCell(c, target)) ? typedCells : null;
}

function overlapsPlacement(
  terrain: TerrainViewLike,
  pose: { feet: Vec3Like; width: number; height: number },
  cells: readonly Vec3Like[],
  opts: GeometryHitOpts,
  envelope?: Vec3Like,
): boolean {
  const body = terrain.bodyBoxAt(pose.feet, pose.width, pose.height, envelope);
  const spec = opts.placementSpec;
  if (cells.length !== 1 || opts.nonFull === false || (opts.isFullBlock ?? spec?.isFullBlock) === true)
    return cells.some((p) => intersects(body, translated(box, p)));
  // A single partial or empty-collision block can leave useful room around the actor.
  // Distinguish known-empty collision boxes (shapes = []) from unloaded/missing data ([box]).
  const [p] = cells;
  const fp = opts.footprint ?? spec?.footprint;
  const entry = fp?.[0];
  const ids = entry && 'allowedStateIds' in entry ? entry.allowedStateIds : undefined;
  const hasIds = Array.isArray(ids) ? ids.length > 0 : ids instanceof Set ? ids.size > 0 : false;
  if (ids && hasIds) {
    for (const stateId of ids) {
      const state = terrain.describe({ stateId });
      if (state.loaded && Array.isArray(state.shapes)) {
        if (!state.shapes.length) continue;
        if (state.shapes.some((shape) => intersects(body, translated(shape, p)))) return true;
      } else if (intersects(body, translated(box, p))) {
        return true;
      }
    }
    return false;
  }
  const explicit = Array.isArray(opts.nonFull) ? opts.nonFull : opts.collisionBoxes ?? spec?.collisionBoxes;
  const hasExplicitBoxes = Array.isArray(explicit) && explicit.every((s) => Array.isArray(s) && s.length === 6 &&
    s.every(Number.isFinite) && [0, 1, 2].every((i) => s[i + 3] > s[i]));
  if (hasExplicitBoxes) {
    if (!explicit.length) return false;
    return explicit.some((shape) => intersects(body, translated(shape, p)));
  }
  return intersects(body, translated(box, p));
}

// Clicking the open half of the same slab would write the clicked block,
// not the authorised target cell. Use a different face or support instead.
function replacesSlab(
  terrain: TerrainViewLike,
  block: string | undefined,
  support: Vec3Like,
  normal: Vec3Like,
  delta: Vec3Like,
): boolean {
  if (!block?.endsWith('_slab')) return false;
  const live = terrain.at(support);
  if (live.name !== block) return false;
  return (live.properties.type === 'bottom' && (normal.y > 0 || (normal.y === 0 && delta.y > 0.5))) ||
    (live.properties.type === 'top' && (normal.y < 0 || (normal.y === 0 && delta.y <= 0.5)));
}

export function intersectRayBox(
  eye: Vec3Like | null | undefined,
  dir: Vec3Like | null | undefined,
  limitOrBox: number | ShapeBox,
  boxArg?: ShapeBox | number,
): { t: number; normal: Vec3Like } | null {
  const limit = Array.isArray(limitOrBox)
    ? (typeof boxArg === 'number' && Number.isFinite(boxArg) ? boxArg : Infinity)
    : (typeof limitOrBox === 'number' ? limitOrBox : Infinity);
  const boxCoords = Array.isArray(limitOrBox) ? limitOrBox : (Array.isArray(boxArg) ? boxArg : null);
  if (!eye || !dir || !Array.isArray(boxCoords) || boxCoords.length < 6) return null;

  let tEnter = 0;
  let tBoxExit = Infinity;
  let enterAxis: AxisKey | null = null;
  let enterSign = 0;
  for (let i = 0; i < 3; i++) {
    const axis = keys[i];
    const origin = eye[axis];
    const d = dir[axis];
    const minB = boxCoords[i];
    const maxB = boxCoords[i + 3];
    if (Math.abs(d) < 1e-12) {
      if (origin <= minB + 1e-9 || origin >= maxB - 1e-9) return null;
      continue;
    }
    const invD = 1 / d;
    let t1 = (minB - origin) * invD;
    let t2 = (maxB - origin) * invD;
    const nSign = d > 0 ? -1 : 1;
    if (t1 > t2) { const tmp = t1; t1 = t2; t2 = tmp; }
    if (t1 > tEnter) {
      tEnter = t1;
      enterAxis = axis;
      enterSign = nSign;
    } else if (t1 === 0 && tEnter === 0 && enterAxis === null && t2 > 0) {
      enterAxis = axis;
      enterSign = nSign;
    }
    if (t2 < tBoxExit) tBoxExit = t2;
    if (tEnter >= tBoxExit - 1e-7) return null;
  }
  if (tEnter < 0 || tEnter > limit || tBoxExit <= tEnter + 1e-7) return null;
  if (enterAxis === null) {
    let bestAxis: AxisKey = 'y', bestAbs = -1;
    for (const axis of keys) {
      const a = Math.abs(dir[axis]);
      if (a > bestAbs) { bestAbs = a; bestAxis = axis; }
    }
    enterAxis = bestAxis;
    enterSign = dir[bestAxis] > 0 ? -1 : 1;
  }
  const normal: Vec3Like = { x: 0, y: 0, z: 0 };
  normal[enterAxis] = enterSign;
  return { t: tEnter, normal };
}

export function raycastFirstHit(
  terrain: Pick<TerrainViewLike, 'at'> | Record<string, unknown> | null | undefined,
  eye: Vec3Like | null | undefined,
  aimPoint: Vec3Like | null | undefined,
  { stopAtFluid = false, maxDist = cap.use, extendToMaxDist = false }: { stopAtFluid?: boolean; maxDist?: number; extendToMaxDist?: boolean } = {},
): RaycastHit | null {
  if (!terrain || !eye || !aimPoint || typeof (terrain as Partial<TerrainViewLike>).at !== 'function') return null;
  const view = terrain as Pick<TerrainViewLike, 'at'>;
  if (!keys.every((k) => Number.isFinite(eye[k]) && Number.isFinite(aimPoint[k]))) return null;
  const d = { x: aimPoint.x - eye.x, y: aimPoint.y - eye.y, z: aimPoint.z - eye.z };
  const len = Math.hypot(d.x, d.y, d.z);
  if (len < 1e-6) return null;
  const dir = { x: d.x / len, y: d.y / len, z: d.z / len };
  const limit = extendToMaxDist ? maxDist : Math.min(maxDist, len + 0.05);

  const state: { best: RaycastHit | null } = { best: null };
  const testBlock = (vx: number, vy: number, vz: number, b: TerrainCellDesc): void => {
    let boxes: ShapeBox[];
    if (!b.loaded) {
      boxes = [box];
    } else {
      boxes = b.shapes?.length ? [...b.shapes] : [];
      if (stopAtFluid && (b.isWaterVolume || b.isWaterlogged || b.isLava || b.name === 'powder_snow')) {
        boxes.push([0, 0, 0, 1, 8 / 9, 1]);
      }
    }
    if (!boxes.length) return;
    for (const s of boxes) {
      const hit = intersectRayBox(eye, dir, limit, [vx + s[0], vy + s[1], vz + s[2], vx + s[3], vy + s[4], vz + s[5]]);
      if (!hit) continue;
      if (!state.best || hit.t < state.best.t) {
        state.best = {
          pos: { x: vx, y: vy, z: vz },
          normal: hit.normal,
          point: { x: eye.x + dir.x * hit.t, y: eye.y + dir.y * hit.t, z: eye.z + dir.z * hit.t },
          t: hit.t,
          block: b,
        };
      }
    }
  };

  // O(N) 3D Amanatides-Woo DDA voxel traversal.
  let vx = Math.floor(eye.x);
  let vy = Math.floor(eye.y);
  let vz = Math.floor(eye.z);
  const stepX = dir.x > 0 ? 1 : dir.x < 0 ? -1 : 0;
  const stepY = dir.y > 0 ? 1 : dir.y < 0 ? -1 : 0;
  const stepZ = dir.z > 0 ? 1 : dir.z < 0 ? -1 : 0;
  const tDeltaX = stepX !== 0 ? Math.abs(1 / dir.x) : Infinity;
  const tDeltaY = stepY !== 0 ? Math.abs(1 / dir.y) : Infinity;
  const tDeltaZ = stepZ !== 0 ? Math.abs(1 / dir.z) : Infinity;
  let tMaxX = stepX > 0 ? (vx + 1 - eye.x) * tDeltaX : stepX < 0 ? (eye.x - vx) * tDeltaX : Infinity;
  let tMaxY = stepY > 0 ? (vy + 1 - eye.y) * tDeltaY : stepY < 0 ? (eye.y - vy) * tDeltaY : Infinity;
  let tMaxZ = stepZ > 0 ? (vz + 1 - eye.z) * tDeltaZ : stepZ < 0 ? (eye.z - vz) * tDeltaZ : Infinity;

  let tVoxel = 0;
  const maxSteps = Math.ceil(limit * 3) + 8;
  for (let step = 0; step < maxSteps; step++) {
    testBlock(vx, vy, vz, view.at({ x: vx, y: vy, z: vz }));
    // Account for tall protruding blocks (e.g. 1.5-tall fences/walls) rooted in (vx, vy - 1, vz).
    const below = view.at({ x: vx, y: vy - 1, z: vz });
    if (below.loaded && below.maxY > 1) testBlock(vx, vy - 1, vz, below);

    const nextT = Math.min(tMaxX, tMaxY, tMaxZ);
    if (nextT > limit + 1e-6 || (state.best && nextT >= state.best.t - 1e-7)) break;

    if (tMaxX <= tMaxY && tMaxX <= tMaxZ) {
      tVoxel = tMaxX;
      vx += stepX;
      tMaxX += tDeltaX;
    } else if (tMaxY <= tMaxZ) {
      tVoxel = tMaxY;
      vy += stepY;
      tMaxY += tDeltaY;
    } else {
      tVoxel = tMaxZ;
      vz += stepZ;
      tMaxZ += tDeltaZ;
    }
    if (tVoxel > limit + 1e-6 || (state.best && tVoxel >= state.best.t - 1e-7)) break;
  }
  return state.best;
}

export interface ExposedSurfaceOpts {
  openFace?: boolean;
  eye?: Vec3Like | null;
  normal?: Vec3Like | null;
}

export function hasExposedSurface(
  terrain: Pick<TerrainViewLike, 'at'> | Record<string, unknown> | null | undefined,
  target: Vec3Like | null | undefined,
  opts: ExposedSurfaceOpts = {},
): boolean {
  if (!terrain || !target || typeof (terrain as Partial<TerrainViewLike>).at !== 'function') return true;
  const view = terrain as Pick<TerrainViewLike, 'at'>;
  const b = view.at(target);
  if (!b.loaded) return !opts.openFace;
  if (opts.eye) {
    const eye = opts.eye;
    const inside = keys.every((k) => eye[k] >= target[k] && eye[k] <= target[k] + 1);
    if (inside) return true;
  }
  const reqN = opts.normal;
  for (const [i, sign] of faces) {
    const n: [number, number, number] = [0, 0, 0];
    n[i] = sign;
    if (reqN && (n[0] !== reqN.x || n[1] !== reqN.y || n[2] !== reqN.z)) continue;
    const adj = view.at({ x: target.x + n[0], y: target.y + n[1], z: target.z + n[2] });
    if (opts.openFace) {
      if (adj.loaded && !adj.fenced && !adj.isLava &&
          !hasCollisionOcclusion(view, target, { x: n[0], y: n[1], z: n[2] })) {
        return true;
      }
      continue;
    }
    if (!adj.loaded || !hasCollisionOcclusion(view, target, { x: n[0], y: n[1], z: n[2] })) return true;
  }
  return false;
}

const isLowCeilingSwimPose = (
  pose: GeometryPoseInput,
  feet: Vec3Like,
  terrain?: TerrainViewLike | null,
): boolean => {
  if (pose.pose === 3 || pose.pose === 'swimming' || pose.isSwimming === true) return true;
  if (!pose.isInWater || !terrain) return false;
  const width = pose.width ?? 0.6;
  const standBlocked = terrain.obstacles(terrain.bodyBoxAt(feet, width, 1.8)).length > 0;
  if (!standBlocked) return false;
  return terrain.obstacles(terrain.bodyBoxAt(feet, width, 0.6)).length === 0;
};

const resolveGeometryPose = (
  pose: GeometryPoseInput,
  feet: Vec3Like,
  opts: { sneak?: boolean; terrain?: TerrainViewLike | null } = {},
): GeometryPose => {
  const sneak = opts.sneak === true;
  if (isLowCeilingSwimPose(pose, feet, opts.terrain)) {
    const rawH = pose.height ?? 0.6, rawE = pose.eyeHeight ?? 0.4;
    return {
      feet,
      width: pose.width ?? 0.6,
      height: Math.min(rawH, 0.6),
      eyeHeight: Math.min(rawE, 0.4),
    };
  }
  const rawH = pose.height ?? (sneak ? 1.5 : 1.8), rawE = pose.eyeHeight ?? (sneak ? 1.27 : 1.62);
  return {
    feet,
    width: pose.width ?? 0.6,
    height: sneak ? Math.min(rawH, 1.5) : rawH,
    eyeHeight: sneak ? Math.min(rawE, 1.27) : rawE,
  };
};

export interface SurfaceCandidate {
  i: number;
  sign: number;
  n: [number, number, number];
  support: Vec3Like;
  shape: number[];
  multiBox: boolean;
}

export interface GeometryEntityTarget {
  position?: Vec3Like;
  pos?: Vec3Like;
  width?: number;
  height?: number;
}

// A view, not a cache of decisions. Search uses a predicted view; an input
// can only be sent using a witness checked again against the live view.
export class WorldGeometry {
  terrain: TerrainViewLike;

  constructor(terrain: TerrainViewLike) { this.terrain = terrain; }

  static pose(entity: GeometryPoseInput & { position: Vec3Like }, opts: { sneak?: boolean; terrain?: TerrainViewLike | null } = {}): GeometryPose {
    return resolveGeometryPose(entity, entity.position, opts);
  }

  plan(mode: GeometryMode, stand: Vec3Like & GeometryPoseInput, target: Vec3Like, opts: GeometryHitOpts = {}): GeometryHit | null {
    const geomPose = resolveGeometryPose(stand, offset(stand, 0.5, 0, 0.5), opts);
    if (this.terrain.obstacles(this.terrain.bodyBoxAt(geomPose.feet, geomPose.width, geomPose.height, pad)).length) return null;
    const cells = mode === 'place' ? placementCells(target, opts) : [];
    if (!cells || (cells.length > 1 && overlapsPlacement(this.terrain, geomPose, cells, opts, pad))) return null;
    for (const lift of mode === 'place' && opts.jump !== false ? [0, 1.03] : [0]) {
      const pose = { ...geomPose, feet: offset(geomPose.feet, 0, lift, 0) };
      if (this.terrain.obstacles(this.terrain.bodyBoxAt(pose.feet, pose.width, pose.height, pad)).length) continue;
      const hit = this.hit(mode, pose, target, { ...opts, planning: true });
      if (hit) return { ...hit, stand, jumping: lift > 0 };
    }
    return null;
  }

  ready(mode: GeometryMode, pose: GeometryPoseInput & { feet: Vec3Like }, target: Vec3Like, opts: GeometryHitOpts = {}): GeometryHit | null {
    const resolved = { ...pose, ...resolveGeometryPose(pose, pose.feet, opts) };
    const cells = mode === 'place' ? placementCells(target, opts) : [];
    if (!cells || (cells.length > 1 && overlapsPlacement(this.terrain, resolved, cells, opts))) return null;
    const hit = this.hit(mode, resolved, target, opts);
    if (hit || mode !== 'place' || opts.jump === false) return hit;
    const feet = offset(resolved.feet, 0, 1.03, 0);
    if (this.terrain.obstacles(this.terrain.bodyBoxAt(feet, resolved.width, resolved.height)).length) return null;
    const jump = this.hit(mode, { ...resolved, feet }, target, opts);
    return jump && { ...jump, jumping: true };
  }

  diagnoseHit(
    mode: GeometryMode,
    pose: GeometryPoseInput & { feet: Vec3Like },
    target: Vec3Like,
  ): { ok: true; hit: GeometryHit; witness?: GeometryHit } | { ok: false; reason: 'occluded' | 'out_of_reach'; occluderPos?: Vec3Like; blockerPos?: Vec3Like; witness?: undefined } {
    const diagnosis: GeometryDiagnosis = {};
    const hit = this.hit(mode, pose, target, { diagnosis });
    if (hit) return { ok: true, hit };
    const occluderPos = diagnosis.first?.pos;
    return {
      ok: false,
      reason: diagnosis.inReach ? 'occluded' : 'out_of_reach',
      ...(occluderPos ? { occluderPos, blockerPos: occluderPos } : {}),
    };
  }

  *surfaces(mode: GeometryMode, target: Vec3Like, opts: GeometryHitOpts = {}): Generator<SurfaceCandidate> {
    const t = this.terrain, block = t.at(target), spec = mode === 'place' ? opts.placementSpec : null;
    if (mode === 'place' && spec?.inPlaceMerge) {
      if (!block.loaded || block.fenced || block.isHazard ||
          block.name !== spec.block || block.properties?.type !== spec.existingSlabType) return;
      const i = 1, sign = spec.existingSlabType === 'bottom' ? 1 : -1;
      const n: [number, number, number] = [0, sign, 0];
      if (opts.normal && (opts.normal.x !== 0 || opts.normal.y !== sign || opts.normal.z !== 0)) return;
      const local: Aabb6 = spec.existingSlabType === 'bottom' ? [0, 0, 0, 1, 0.5, 1] : [0, 0.5, 0, 1, 1, 1];
      yield { i, sign, n, support: { x: target.x, y: target.y, z: target.z }, shape: translated(local, target), multiBox: false };
      return;
    }
    const isPlaceCellEmpty = (b: TerrainCellDesc) => b.loaded && !b.fenced && !b.isHazard &&
      (opts.allowReplaceable ? Boolean(b.isReplaceable ?? b.isAir) : Boolean(b.isAir)) &&
      !(spec?.kind === 'torch' && (b.isWater || b.isLava));
    if (!block.loaded || (mode === 'place' ? !isPlaceCellEmpty(block) : block.isAir)) return;
    const reqN = opts.normal;
    if (mode === 'place') {
      const cells = placementCells(target, opts);
      if (!cells || cells.some((p) => !isPlaceCellEmpty(t.at(p)))) return;
      const kind = spec?.kind ?? opts.kind;
      for (const [i, sign] of faces) {
        const n: [number, number, number] = [0, 0, 0];
        n[i] = sign;
        if (reqN && (n[0] !== reqN.x || n[1] !== reqN.y || n[2] !== reqN.z)) continue;
        const support = xyz(coords(target).map((v, j) => v - n[j]));
        if ((spec?.allowSupport && !spec.allowSupport(target, support)) ||
            (opts.allowSupport && opts.allowSupport !== spec?.allowSupport && !opts.allowSupport(target, support)) ||
            cells.some((p) => sameCell(p, support))) continue;
        const surface = t.at(support);
        const shapes = surface.isFullBlock
          ? [box]
          : (surface.loaded && !surface.fenced && !surface.isHazard && !surface.isSoftCover &&
            !surface.isWaterVolume && !surface.isPointedDripstone && !surface.isReplaceable && surface.name !== 'snow' && surface.shapes.length
            ? surface.shapes
            : []);
        for (const local of shapes) {
          const plane = local[i + (sign > 0 ? 3 : 0)];
          if (plane < 0 || plane > 1) continue; // Do not encode a cursor outside the clicked voxel.
          if (kind === 'door' && !(i === 1 && sign > 0 && plane === 1 && local[0] === 0 && local[2] === 0 &&
              local[3] === 1 && local[5] === 1)) continue;
          const bounded = local.map((v) => inset(v, 0, 1));
          if ([0, 1, 2].some((j) => j !== i && bounded[j + 3] <= bounded[j])) continue;
          yield { i, sign, n, support, shape: translated(bounded, support), multiBox: shapes.length > 1 };
        }
      }
    } else {
      const shapes = block.shapes.length ? block.shapes : [box];
      for (const shape of shapes) for (const [i, sign] of faces) {
        const n: [number, number, number] = [0, 0, 0];
        n[i] = sign;
        if (reqN && (n[0] !== reqN.x || n[1] !== reqN.y || n[2] !== reqN.z)) continue;
        yield { i, sign, n, support: target, shape: translated(shape, target), multiBox: shapes.length > 1 };
      }
    }
  }

  hit(mode: GeometryMode, pose: GeometryPoseInput | null | undefined, target: Vec3Like, opts: GeometryHitOpts = {}): GeometryHit | null {
    if (!pose?.feet || !Number.isFinite(pose.feet.y)) return null;
    const { feet, width = 0.6, height = 1.8, eyeHeight = 1.62 } = pose;
    const eye = offset(feet, 0, eyeHeight, 0);
    const reach = Math.min(opts.reach ?? cap[mode], cap[mode]);
    const envelope = opts.planning ? pad : undefined;
    const placing = mode === 'place', spec = placing ? opts.placementSpec : null;
    const clickHeight = placing ? opts.clickHeight ?? spec?.clickHeight : null;
    const delta = opts.delta ?? spec?.delta ?? null;
    const yawHint = placing ? opts.yawHint ?? spec?.yawHint : null;
    const pitchHint = placing ? opts.pitchHint ?? spec?.pitchHint : null;
    if (placing) {
      const cells = placementCells(target, opts);
      if (!cells || overlapsPlacement(this.terrain, { feet, width, height }, cells, opts, envelope) ||
          (clickHeight != null && (!Number.isFinite(clickHeight) || clickHeight < 0 || clickHeight > 1)) ||
          (delta != null && (!finitePoint(delta) || keys.some((k) => delta[k] < 0 || delta[k] > 1)))) return null;
    } else if (delta != null && (!finitePoint(delta) || keys.some((k) => delta[k] < 0 || delta[k] > 1))) {
      return null;
    }
    for (const s of this.surfaces(mode, target, opts)) {
      const { i, sign, n, support, shape, multiBox } = s;
      const axes = [0, 1, 2].filter((j) => j !== i);
      const center = axes.map((j) => (shape[j] + shape[j + 3]) / 2);
      const near = axes.map((j) => {
        // A live dig can use the edge of a face without the planning margin.
        const p = Math.min(mode === 'dig' && !envelope ? eps : 0.05, (shape[j + 3] - shape[j]) / 4);
        return inset(eye[keys[j]], shape[j] + p, shape[j + 3] - p);
      });
      const specified = delta && offset(support, delta.x, delta.y, delta.z);
      const exact = opts.witness?.point ?? specified;
      const edgeStrips = mode === 'dig' || mode === 'use'
        ? [[0.12, 0.5], [0.88, 0.5], [0.5, 0.12], [0.5, 0.88], [0.12, 0.12], [0.88, 0.88], [0.12, 0.88], [0.88, 0.12]]
            .map(([u, v]) => axes.map((j, k) => shape[j] + [u, v][k] * (shape[j + 3] - shape[j])))
        : [];
      const points = exact
        ? [axes.map((j) => exact[keys[j]])]
        : [
            center,
            near,
            ...[0.25, 0.75].flatMap((u) => [0.25, 0.75].map((v) => axes.map((j, k) => shape[j] + [u, v][k] * (shape[j + 3] - shape[j])))),
            ...edgeStrips,
          ];
      for (const pair of points) {
        const start: number[] = [];
        start[i] = shape[i + (sign > 0 ? 3 : 0)];
        axes.forEach((j, k) => { start[j] = pair[k]; });
        if (i !== 1 && clickHeight != null && !exact) start[1] = support.y + clickHeight;
        const point = xyz(start);
        if (axes.some((j) => start[j] < shape[j] || start[j] > shape[j + 3]) ||
            (i !== 1 && clickHeight != null && Math.abs(point.y - support.y - clickHeight) > eps) ||
            (specified && distance(point, specified) > eps) ||
            (opts.witness && (!sameCell(support, opts.witness.support) || !sameCell(xyz(n), opts.witness.normal) ||
              distance(point, opts.witness.point) > eps))) continue;
        if ((eye[keys[i]] - start[i]) * sign <= eps + (envelope?.[keys[i]] ?? 0)) continue;
        if (distance(eye, point) > Math.min(reach, opts.planning ? (opts.planningReach ?? planningCap[mode]) : reach)) continue;
        // The furthest corner of the stop box bounds the four horizontal
        // corners at both height limits; the swept ray below checks occlusion.
        if (envelope && Math.hypot(...keys.map((k) => Math.abs(eye[k] - point[k]) + pad[k])) > reach) continue;
        const outside = xyz(start.map((v, j) => v + n[j] * eps));
        if (opts.diagnosis) opts.diagnosis.inReach = true;
        if (!this.terrain.clearRay(eye, outside, envelope)) {
          if (opts.diagnosis) {
            const first = raycastFirstHit(this.terrain, eye, outside, { maxDist: reach });
            if (first && !sameCell(first.pos, support) && (!opts.diagnosis.first || first.t < opts.diagnosis.first.t))
              opts.diagnosis.first = first;
          }
          continue;
        }
        if (!envelope && (multiBox || delta != null)) {
          const first = raycastFirstHit(this.terrain, eye, point, { maxDist: reach, extendToMaxDist: true });
          if (!first || !sameCell(first.pos, support) ||
              first.normal.x !== n[0] || first.normal.y !== n[1] || first.normal.z !== n[2]) continue;
        }
        const hit: GeometryHit = {
          support,
          point,
          face: point,
          normal: xyz(n),
          delta: xyz(start.map((v, j) => v - support[keys[j]])),
          ...(typeof yawHint === 'number' && Number.isFinite(yawHint) ? { yawHint } : {}),
          ...(typeof pitchHint === 'number' && Number.isFinite(pitchHint) ? { pitchHint } : {}),
        };
        if (placing && !spec?.inPlaceMerge && replacesSlab(this.terrain, spec?.block ?? opts.block, support, hit.normal, hit.delta)) continue;
        if (!opts.acceptHit || opts.acceptHit(hit)) return hit;
      }
    }
    return null;
  }

  entityDistance(pose: GeometryPose, entity: GeometryEntityTarget): { distance: number; visible: boolean } {
    const eye = offset(pose.feet, 0, pose.eyeHeight, 0);
    const pos = entity.position ?? entity.pos;
    if (!pos) return { distance: Infinity, visible: false };
    const half = (entity.width ?? 0.6) / 2, height = entity.height ?? 1.8;
    const point = { x: inset(eye.x, pos.x - half, pos.x + half), y: inset(eye.y, pos.y, pos.y + height), z: inset(eye.z, pos.z - half, pos.z + half) };
    return { distance: distance(eye, point), visible: this.terrain.clearRay(eye, point) };
  }
}
