import { TerrainView, cell, key, offset, distance, hasCollisionOcclusion, pickupGap, withinPickupBox } from './terrain.js';
import { placementCells, STOP_XZ, STOP_Y, WorldGeometry } from './work-geometry.js';
import { compilePlacementSpec } from '../world/placement-spec.js';
import { footprintCorridor } from './corridor.js';
import { isWithinLeash } from '../autonomy-stack.js';
import { DEFAULT_MIN_Y, DEFAULT_WORLD_HEIGHT } from '../world-query/sphere-aabb.js';
import { getLoadedColumn } from '../world-query/section-index.js';
import type { WorldLike } from '../world-query/types.js';
import type { GeometryMode, GeometryPose, TerrainCellDesc, TerrainViewLike } from './types.js';

export interface GoalVec3 {
  x: number;
  y: number;
  z: number;
}

export interface GoalStance extends GoalVec3 {
  medium?: string;
  changes?: { size: number } | null;
}

export interface GoalEntityLike {
  position: GoalVec3;
  pos?: GoalVec3;
  width?: number;
  height?: number;
  eyeHeight?: number;
  onGround?: boolean;
  isValid?: boolean;
  [key: string]: unknown;
}

export interface GoalEntityOrPosFields {
  position?: GoalVec3 | null;
  pos?: GoalVec3 | null;
  x?: number;
  y?: number;
  z?: number;
  width?: number;
  height?: number;
  eyeHeight?: number;
  onGround?: boolean;
  isValid?: boolean;
  eye?: GoalVec3;
  id?: number | string;
  name?: string;
  type?: string;
}

export type GoalEntityOrPos = GoalEntityLike | GoalEntityOrPosFields;

export type GoalLivePose =
  | GoalEntityLike
  | { feet: GoalVec3; width?: number; height?: number; eyeHeight?: number; onGround?: boolean; [key: string]: unknown }
  | GoalVec3;

export interface GoalLeash {
  pos: GoalVec3;
  radius: number;
  [key: string]: unknown;
}

export interface GoalAnchor {
  x: number;
  y: number;
  z: number;
  minY: number;
  maxY: number;
  radius: number;
  minStandY?: number;
  away?: boolean;
}

export interface GoalMatchResult {
  ids: string[];
  count: number;
}

export interface GoalEdgeLike extends GoalStance {
  from?: GoalStance | null;
  aim?: GoalVec3;
  motion?: string;
  sequence?: readonly GoalEdgeLike[];
  waterLanding?: { outlet?: GoalVec3 | null } | null | unknown;
  outlet?: GoalVec3 | null;
  stairJump?: { brake?: GoalVec3 | null } | null | unknown;
}

export type GoalBlockLike = TerrainCellDesc;

export interface GoalTerrainLike extends TerrainViewLike {
  worldQuery?: { sectionRev?: number } | null;
  _getWorld?: () => WorldLike | null | undefined;
  bot?: { game?: { dimension?: string } };
  isCellUncertain?: unknown;
  isNavBlockedFn?: unknown;
  isWriteFencedFn?: unknown;
}

export interface JourneyGoalSpec {
  y?: number;
  x?: number;
  z?: number;
  range?: number;
  minY?: number;
  near?: { x: number; y?: number; z: number };
  [key: string]: unknown;
}

export interface ReachFaceOptions {
  reach?: number;
  planningReach?: number;
  accept?: (target: GoalVec3, block: GoalBlockLike) => boolean;
  ids?: readonly string[];
  exclude?: Set<string>;
  allowSubmergedDig?: boolean;
  sneak?: boolean;
  preScreened?: Map<string, GoalVec3> | null;
  preScreen?: boolean;
  jump?: boolean;
  clickHeight?: number;
  selection?: string;
  forbidsEdit?: (p: GoalVec3) => boolean;
  leash?: GoalLeash;
  [key: string]: unknown;
}

export interface EntityBandOptions {
  min?: number;
  max?: number;
  visible?: boolean;
  combat?: boolean;
  leash?: GoalLeash;
  [key: string]: unknown;
}

export interface RetreatFromOptions {
  leash?: GoalLeash;
  terrain?: GoalTerrainLike | null;
  view?: GoalTerrainLike | null;
  rangedOrigins?: GoalEntityOrPos | readonly GoalEntityOrPos[] | (() => GoalEntityOrPos | readonly GoalEntityOrPos[]);
  threatOrigins?: GoalEntityOrPos | readonly GoalEntityOrPos[] | (() => GoalEntityOrPos | readonly GoalEntityOrPos[]);
  threats?: GoalEntityOrPos | readonly GoalEntityOrPos[] | (() => GoalEntityOrPos | readonly GoalEntityOrPos[]);
  occludeFrom?: GoalEntityOrPos | readonly GoalEntityOrPos[] | (() => GoalEntityOrPos | readonly GoalEntityOrPos[]);
  preferCover?: boolean;
  cover?: boolean;
  ranged?: boolean;
  requireCover?: boolean;
  exposedRadius?: number;
  coverBudgetMs?: number;
  [key: string]: unknown;
}

export interface GoalSetTargetEntry {
  id: string;
  ref: GoalEntityOrPos | GoalVec3 | (() => GoalEntityOrPos | GoalVec3 | null | undefined);
  geometry?: Record<string, unknown>;
}

export interface GoalSetSpec {
  kind: string;
  targets: readonly GoalSetTargetEntry[];
  selection?: string;
  route?: unknown;
  constraints?: Record<string, unknown>;
}

export interface NavGoal {
  kind?: string;
  escape?: unknown;
  intent?: string;
  point?: GoalVec3;
  target?: GoalVec3;
  targets?: readonly GoalVec3[];
  radius?: number;
  range?: number;
  selection?: string;
  combat?: boolean;
  leash?: GoalLeash;
  requireCover?: boolean;
  workExtraMs?: number;
  maxCoverage?: number;
  constraints?: Record<string, unknown>;
  journeySpec?: JourneyGoalSpec;
  isEnd: (p: GoalStance, t?: GoalTerrainLike) => boolean;
  discreteTest?: (p: GoalStance, t?: GoalTerrainLike) => boolean;
  atPose?: (entity: GoalEntityLike, p: GoalStance, t?: GoalTerrainLike) => boolean;
  matches?: (livePose: GoalLivePose, t?: GoalTerrainLike) => boolean;
  heuristic: (p: GoalStance) => number;
  lowerBound: (p: GoalStance) => number;
  upperBound?: (t?: GoalTerrainLike) => number;
  coverage?: (p: GoalStance, t?: GoalTerrainLike) => number;
  baseCoverage?: (p: GoalStance, t?: GoalTerrainLike) => number;
  goalIds?: (p: GoalStance, t?: GoalTerrainLike) => string[];
  liveIds?: (entity: GoalEntityLike, p: GoalStance, t?: GoalTerrainLike) => string[];
  match?: (p: GoalStance, t?: GoalTerrainLike) => GoalMatchResult;
  matchSteps?: ((p: GoalStance, t?: GoalTerrainLike) => Generator<{ id: string } | null, void, unknown>) | null;
  anchors?: (t?: GoalTerrainLike) => GoalAnchor[];
  faceAnchors?: (t?: GoalTerrainLike) => GoalAnchor[];
  wantHigherFor?: (from: GoalVec3, t?: GoalTerrainLike) => boolean;
  wantLowerFor?: (from: GoalVec3, t?: GoalTerrainLike) => boolean;
  editExcluded?: (p: GoalVec3 | null | undefined) => boolean;
  forbidsEdit?: (p: GoalVec3) => boolean;
  allowsEdge?: (e: GoalEdgeLike) => boolean;
  valid?: () => boolean;
  directTarget?: () => GoalVec3 | null;
  directTargets?: () => GoalVec3[];
  distanceTo?: (p: GoalVec3) => number | null;
  guideY?: (p: GoalVec3, t?: GoalTerrainLike) => number | undefined;
  finishPoint?: (p: GoalVec3) => GoalVec3;
  revisionKey?: () => GoalVec3[];
  prefersCover?: () => boolean;
  coverScore?: (poseOrStance: GoalLivePose | GoalStance, t?: GoalTerrainLike) => number;
  isOccluded?: (poseOrStance: GoalLivePose | GoalStance, t?: GoalTerrainLike) => boolean;
  invalidatePreScreen?: () => void;
  preScreenedCount?: () => number | null;
  snapshot?: () => NavGoal;
}

export interface CompiledNavGoal extends NavGoal {
  selection: string;
  lowerBound: (p: GoalStance) => number;
  anchors: (t?: GoalTerrainLike) => GoalAnchor[];
  matches: (livePose: GoalLivePose, t?: GoalTerrainLike) => boolean;
  editExcluded: (p: GoalVec3 | null | undefined) => boolean;
  match: (p: GoalStance, t?: GoalTerrainLike) => GoalMatchResult;
  upperBound: (t?: GoalTerrainLike) => number;
  liveIds: (entity: GoalEntityLike, p: GoalStance, t?: GoalTerrainLike) => string[];
  directTargets: () => GoalVec3[];
}

const center = (p: GoalVec3): GoalVec3 => offset(p, 0.5, 0, 0.5);
const gap = (v: number, lo: number, hi: number): number => Math.max(lo - v, v - hi, 0);
const cubeDistance = (p: GoalVec3, q: GoalVec3): number =>
  Math.hypot(gap(p.x, q.x, q.x + 1), gap(p.y, q.y, q.y + 1), gap(p.z, q.z, q.z + 1));
const stanceMargin = STOP_XZ + 0.045 * 2.5;
const neverExcluded = () => false;

function isGoalVec3(v: unknown): v is GoalVec3 {
  if (!v || typeof v !== 'object') return false;
  const p = v as Partial<GoalVec3>;
  return typeof p.x === 'number' && Number.isFinite(p.x) &&
    typeof p.y === 'number' && Number.isFinite(p.y) &&
    typeof p.z === 'number' && Number.isFinite(p.z);
}

function normalizeLivePose(livePose: GoalLivePose | null | undefined): { entity: GoalEntityLike; pos: GoalVec3 } | null {
  if (!livePose || typeof livePose !== 'object') return null;
  if ('position' in livePose && isGoalVec3(livePose.position)) {
    return { entity: livePose as GoalEntityLike, pos: livePose.position };
  }
  if ('feet' in livePose && isGoalVec3(livePose.feet)) {
    return {
      entity: {
        position: livePose.feet,
        width: livePose.width,
        height: livePose.height,
        eyeHeight: livePose.eyeHeight,
        onGround: livePose.onGround,
      },
      pos: livePose.feet,
    };
  }
  if (isGoalVec3(livePose)) {
    return { entity: { position: livePose }, pos: livePose };
  }
  return null;
}

function edgeInside(edge: GoalEdgeLike, within: (p: GoalVec3, margin?: number) => boolean): boolean {
  if (edge.sequence?.length) return edge.sequence.every((e) => edgeInside(e, within));
  if (!edge.from) return false;
  const points: GoalVec3[] = [center(edge.from), edge.aim ?? center(edge)];
  const wlOutlet = edge.waterLanding && typeof edge.waterLanding === 'object' && 'outlet' in edge.waterLanding
    ? (edge.waterLanding as { outlet?: GoalVec3 | null }).outlet
    : null;
  if (wlOutlet) points.push(center(wlOutlet));
  if (edge.motion === 'lower_shaft' && edge.outlet) points.push(center(edge.outlet));
  const sjBrake = edge.stairJump && typeof edge.stairJump === 'object' && 'brake' in edge.stairJump
    ? (edge.stairJump as { brake?: GoalVec3 | null }).brake
    : null;
  if (sjBrake) points.push(sjBrake);
  const bounds = (k: 'x' | 'y' | 'z'): [number, number] => [Math.min(...points.map((p) => p[k])), Math.max(...points.map((p) => p[k]))];
  const xs = bounds('x'), ys = bounds('y'), zs = bounds('z');
  if (edge.motion === 'jump' || edge.motion === 'settle') {
    ys[1] = Math.max(ys[1], edge.from.y + 1.252);
  }
  // A fall or step can reach one axis before the others. Bound the entire
  // swept path and brake, not just the graph's from/to labels.
  return xs.every((x) => ys.every((y) => zs.every((z) => within({ x, y, z }, stanceMargin))));
}

function withLeash<T extends NavGoal>(goal: T, leash: GoalLeash | null | undefined): T;
function withLeash(goal: GoalSet | GoalSetSpec, leash: GoalLeash | null | undefined): GoalSet;
function withLeash(goal: NavGoal | GoalSet | GoalSetSpec, leash: GoalLeash | null | undefined): NavGoal | GoalSet;
function withLeash(goal: unknown, leash: GoalLeash | null | undefined): NavGoal | GoalSet;
function withLeash(rawGoal: NavGoal | GoalSet | GoalSetSpec | unknown, leash: GoalLeash | null | undefined): NavGoal | GoalSet {
  const target = rawGoal as NavGoal | GoalSet | GoalSetSpec;
  if (!leash) return target instanceof GoalSet || 'isEnd' in target ? target : new GoalSet(target);
  if (!('isEnd' in target)) return new GoalSet({ ...target, constraints: { ...target.constraints, leash } });
  const goal = target;
  const scope: GoalLeash = { ...leash, pos: { ...leash.pos } };
  if (![scope.pos.x, scope.pos.y, scope.pos.z, scope.radius].every(Number.isFinite) || scope.radius <= 0) {
    throw new RangeError('A navigation leash requires a finite anchor and positive radius');
  }
  const within = (p: GoalVec3, margin = 0) => scope.radius >= margin && isWithinLeash(p, scope, -margin);
  const planned = (p: GoalVec3) => within(center(p), stanceMargin);
  const targetValid = () => {
    if (goal.kind !== 'engage' || !goal.directTarget) return true;
    const targetPos = goal.directTarget();
    return Boolean(targetPos && within(targetPos));
  };
  const isEnd = (p: GoalStance, t?: GoalTerrainLike) => planned(p) && targetValid() && goal.isEnd(p, t);
  const matches = (livePose: GoalLivePose, t?: GoalTerrainLike) => {
    const lp = normalizeLivePose(livePose);
    if (!lp || !within(lp.pos) || !targetValid()) return false;
    return goal.matches ? goal.matches(livePose, t) : (goal.atPose ? goal.atPose(lp.entity, cell(lp.pos), t) : goal.isEnd(cell(lp.pos), t));
  };
  const wrapped: NavGoal = {
    ...goal,
    leash: scope,
    isEnd,
    matches,
    anchors: goal.anchors ?? (() => []),
    editExcluded: goal.editExcluded ?? neverExcluded,
    allowsEdge: (e: GoalEdgeLike) => (!goal.allowsEdge || goal.allowsEdge(e)) && edgeInside(e, within),
    atPose: (e: GoalEntityLike, p: GoalStance, t?: GoalTerrainLike) =>
      within(e.position) && targetValid() && (goal.atPose ? goal.atPose(e, p, t) : goal.isEnd(p, t)),
    ...((goal.valid || goal.kind === 'engage') && { valid: () => (!goal.valid || goal.valid()) && targetValid() }),
    ...(goal.snapshot && { snapshot: () => withLeash(goal.snapshot!(), scope) }),
  };
  if (goal.discreteTest === goal.isEnd) wrapped.discreteTest = isEnd;
  if (goal.coverage) wrapped.coverage = (p: GoalStance, t?: GoalTerrainLike) => (planned(p) && targetValid() ? goal.coverage!(p, t) : 0);
  if (goal.baseCoverage === goal.coverage) wrapped.baseCoverage = wrapped.coverage;
  if (goal.goalIds) wrapped.goalIds = (p: GoalStance, t?: GoalTerrainLike) => (planned(p) && targetValid() ? goal.goalIds!(p, t) : []);
  if (goal.match) wrapped.match = (p: GoalStance, t?: GoalTerrainLike) => (planned(p) && targetValid() ? goal.match!(p, t) : { count: 0, ids: [] });
  if (goal.matchSteps) {
    const origMatchSteps = goal.matchSteps;
    wrapped.matchSteps = function* (p: GoalStance, t?: GoalTerrainLike) {
      if (planned(p) && targetValid()) yield* origMatchSteps(p, t);
    };
  }
  if (goal.liveIds) wrapped.liveIds = (e: GoalEntityLike, p: GoalStance, t?: GoalTerrainLike) => (within(e.position) && targetValid() ? goal.liveIds!(e, p, t) : []);
  return wrapped;
}

// Any jointly covered face has to share the same horizontal eye envelope.
// Pairwise compatibility gives an inexpensive upper bound, including for a
// wide candidate set that cannot possibly be worked from one stance.
function faceCeiling(anchors: readonly GoalAnchor[]): number {
  let best = 0;
  for (const a of anchors) {
    let count = 0;
    for (const b of anchors) {
      if (Math.hypot(a.x - b.x, a.z - b.z) <= a.radius + b.radius + 1e-6) count++;
    }
    best = Math.max(best, count);
  }
  return best;
}

function within(pos: GoalVec3, radius = 0, { leash }: { leash?: GoalLeash } = {}): NavGoal {
  const point: GoalVec3 = { x: pos.x, y: pos.y, z: pos.z };
  const target = cell(point);
  const measure = (p: GoalVec3) => distance(cell(p), target);
  const centerMeasure = (p: GoalVec3) => distance(center(p), point);
  const pointInCell = (p: GoalStance, t?: GoalTerrainLike) => {
    if (centerMeasure(p) <= radius) return true;
    const c = center(p);
    const inCell = { x: Math.max(p.x, Math.min(p.x + 1, point.x)), y: p.y, z: Math.max(p.z, Math.min(p.z + 1, point.z)) };
    const d = distance(inCell, point);
    if (d > radius) return false;
    if (!t || typeof t.surfaceAt !== 'function') return true;
    const dx = c.x - inCell.x, dz = c.z - inCell.z, h = Math.hypot(dx, dz);
    const step = h > 0 ? Math.min(h, Math.max(0, radius - d - 0.01)) : 0;
    const probe = step > 0 ? { x: inCell.x + (dx / h) * step, y: p.y, z: inCell.z + (dz / h) * step } : inCell;
    if (t.surfaceAt(p) === p.y) return footprintCorridor(t, c, inCell) || footprintCorridor(t, c, probe);
    return !t.obstacles?.(t.bodyBoxAt?.(inCell)).length || !t.obstacles?.(t.bodyBoxAt?.(probe)).length;
  };
  const isEnd = (p: GoalStance, t?: GoalTerrainLike) =>
    radius === 0 || radius >= 0.75 ? (measure(p) <= 0 || (radius > 0 && centerMeasure(p) <= radius)) : pointInCell(p, t);
  const goal: NavGoal = {
    kind: 'point',
    point,
    target,
    radius,
    heuristic: (p: GoalStance) => Math.max(0, (radius > 0 ? Math.min(measure(p), centerMeasure(p)) : measure(p)) - radius),
    lowerBound: (p: GoalStance) => {
      const d = cubeDistance(center(p), target);
      return radius > 0 ? Math.min(d, Math.max(0, centerMeasure(p) - radius)) : d;
    },
    anchors: () => [{ x: point.x, y: point.y, z: point.z, minY: point.y, maxY: point.y, radius }],
    wantHigherFor: (from: GoalVec3) => point.y > from.y + 0.5,
    wantLowerFor: (from: GoalVec3) => point.y < from.y - 0.5,
    editExcluded: neverExcluded,
    isEnd,
    matches: (livePose: GoalLivePose, t?: GoalTerrainLike) => {
      const lp = normalizeLivePose(livePose);
      if (!lp) return false;
      return radius > 0 ? distance(lp.pos, point) <= radius : isEnd(cell(lp.pos), t);
    },
  };
  // Consumers sometimes override the discrete predicate (excavation).
  goal.discreteTest = goal.isEnd;
  if (radius > 0) goal.atPose = (entity: GoalEntityLike) => distance(entity.position, point) <= radius;
  return withLeash(goal, leash);
}

export function preScreenWorkStances(
  targets: Array<{ x: number; y: number; z: number }>,
  mode: string,
  terrain: {
    at: (p: { x: number; y: number; z: number }) => { isWater?: boolean; isHazard?: boolean; isClimbable?: boolean; isWaterVolume?: boolean };
    surfaceAt?: (p: { x: number; y: number; z: number }) => number | null | undefined;
    hasBodyClearance?: (p: { x: number; y: number; z: number }, sy: number) => boolean;
  } | null,
  opts: { reach?: number; exclude?: Set<string> } = {},
) {
  if (!Array.isArray(targets) || !targets.length || !terrain || typeof terrain.at !== 'function') {
    return new Map();
  }
  const maxReach = opts.reach ?? (mode === 'dig' ? 4.5 : 4);
  const reach = Math.ceil(maxReach);
  const dyMin = Math.floor(-maxReach - 1.62);
  const dyMax = Math.ceil(maxReach - 0.62);
  const map = new Map();
  const seen = new Set();
  for (const ref of targets) {
    if (!ref || !Number.isFinite(ref.x) || !Number.isFinite(ref.y) || !Number.isFinite(ref.z)) continue;
    const rx = Math.floor(ref.x), ry = Math.floor(ref.y), rz = Math.floor(ref.z);
    for (let dx = -reach; dx <= reach; dx++) {
      for (let dz = -reach; dz <= reach; dz++) {
        if (dx * dx + dz * dz > reach * reach + 1) continue;
        for (let dy = dyMin; dy <= dyMax; dy++) {
          const sx = rx + dx, sy = ry + dy, sz = rz + dz;
          const k = `${sx},${sy},${sz}`;
          if (seen.has(k)) continue;
          seen.add(k);
          const p = { x: sx, y: sy, z: sz };
          if (opts.exclude?.has(k)) continue;
          const bAt = terrain.at(p);
          if (bAt.isWater || bAt.isHazard) continue;
          const surf = terrain.surfaceAt?.(p);
          const standY = surf ?? sy;
          if ((surf == null || Math.abs(surf - sy) > 0.55) && !bAt.isClimbable) continue;
          if (!terrain.hasBodyClearance?.(p, standY)) continue;
          map.set(k, p);
        }
      }
    }
  }
  return map;
}

function reachFace(
  targets: readonly GoalVec3[],
  mode: GeometryMode,
  terrain: GoalTerrainLike,
  opts: ReachFaceOptions = {}
): NavGoal & { faceAnchors: (view?: GoalTerrainLike) => GoalAnchor[] } {
  if (!targets.length) throw new RangeError('reachFace needs at least one target.');
  const maxReach = opts.reach ?? (mode === 'dig' ? 4.5 : 4);
  const planReach = Math.min(maxReach, opts.planningReach ?? (mode === 'dig' ? 4.25 : 4));
  const allowed = (target: GoalVec3, t: GoalTerrainLike) => !opts.accept || opts.accept(target, t.at(target));
  const entries = targets.map((ref, i) => ({ ref, id: opts.ids?.[i] ?? key(ref) }));
  const possible = (p: GoalStance, t: GoalTerrainLike) => {
    if (opts.exclude?.has(key(p))) return false;
    const grounded = t.surfaceAt?.(p) === p.y;
    const inWater = t.at(p).isWater;
    if (!grounded && !inWater && !t.at(p).isClimbable) return false;
    if (mode === 'dig' && inWater && opts.allowSubmergedDig !== true) {
      const eyeY = p.y + (opts.sneak === true ? 1.27 : 1.62);
      if (typeof t.breathable === 'function' && !t.breathable({ x: p.x + 0.5, y: eyeY, z: p.z + 0.5 })) return false;
    }
    return true;
  };
  let preScreened: Map<string, GoalVec3> | null = opts.preScreened instanceof Map
    ? opts.preScreened
    : targets.length >= 1 && (mode === 'dig' || mode === 'place' || mode === 'use') && opts.preScreen !== false && terrain && typeof terrain.surfaceAt === 'function'
      ? preScreenWorkStances([...targets], mode, terrain, opts)
      : null;
  const preScreenRev = terrain?.worldQuery?.sectionRev ?? null;
  const invalidatePreScreen = () => { preScreened = null; };
  const preScreenedCount = (): number | null => (preScreened ? preScreened.size : null);
  function* matchSteps(p: GoalStance, t: GoalTerrainLike = terrain) {
    if (!possible(p, t)) return;
    const revChanged = preScreenRev != null && t?.worldQuery?.sectionRev != null && t.worldQuery.sectionRev !== preScreenRev;
    if (preScreened && preScreened.size > 0 && !revChanged && !t?._hasEdits && t.surfaceAt?.(p) === p.y && !t.at(p).isWater && !preScreened.has(key(p))) {
      return;
    }
    const g = new WorldGeometry(t);
    for (const { ref, id } of entries) {
      yield distance(p, ref) <= maxReach + 3 && allowed(ref, t) && g.plan(mode, p, ref, opts) ? { id } : null;
    }
  }
  const goalIds = (p: GoalStance, t?: GoalTerrainLike): string[] =>
    [...matchSteps(p, t)].filter((hit): hit is { id: string } => hit !== null).map((hit) => hit.id);
  const liveIds = (entity: GoalEntityLike, p: GoalStance, t: GoalTerrainLike = terrain): string[] => {
    if (opts.exclude?.has(key(p))) return [];
    const g = new WorldGeometry(t), pose = WorldGeometry.pose(entity, opts);
    return entries.filter(({ ref }) => allowed(ref, t) && g.ready(mode, pose, ref, opts)).map(({ id }) => id);
  };
  const coverage = (p: GoalStance, t?: GoalTerrainLike) => goalIds(p, t).length;
  const eyeHeight = opts.sneak === true ? 1.27 : 1.62;
  const jumpLift = mode === 'place' && opts.jump !== false ? 1.03 : 0;
  const sideReach = Math.sqrt(Math.max(0, planReach * planReach - 0.25));
  interface SurfaceLike {
    i: number;
    sign: number;
    shape: readonly number[];
    support: GoalVec3;
    n: readonly number[];
  }
  const minStandForSurface = (s: SurfaceLike) => {
    if (s.i === 1 && s.sign === 1) return s.shape[4] - eyeHeight - jumpLift + 1e-3;
    if (s.i === 1 && s.sign === -1) return s.shape[1] - eyeHeight - jumpLift - planReach;
    const clickY = mode === 'place' && opts.clickHeight != null ? s.support.y + opts.clickHeight : s.shape[1];
    return clickY - eyeHeight - jumpLift - sideReach;
  };
  type Box6 = [number, number, number, number, number, number];
  const targetBox = (ref: GoalVec3, t: GoalTerrainLike = terrain): Box6 => {
    let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
    const expand = (s: readonly number[]) => {
      if (s[0] < x0) x0 = s[0]; if (s[1] < y0) y0 = s[1]; if (s[2] < z0) z0 = s[2];
      if (s[3] > x1) x1 = s[3]; if (s[4] > y1) y1 = s[4]; if (s[5] > z1) z1 = s[5];
    };
    if (mode === 'place') expand([ref.x, ref.y, ref.z, ref.x + 1, ref.y + 1, ref.z + 1]);
    if (t && typeof t.at === 'function') {
      const g = new WorldGeometry(t);
      for (const { shape } of g.surfaces(mode, ref, opts) as Iterable<SurfaceLike>) expand(shape);
    }
    return x0 === Infinity ? [ref.x, ref.y, ref.z, ref.x + 1, ref.y + 1, ref.z + 1] : [x0, y0, z0, x1, y1, z1];
  };
  const targetBoxes: Box6[] = targets.map((ref) => targetBox(ref));
  const anchorCache = new WeakMap<object, { anchors: Array<{ x: number; y: number; z: number; minY: number; maxY: number; radius: number; minStandY: number }>; maxMinStandY: number }>();
  const computeAnchorInfo = (t: GoalTerrainLike | undefined) => {
    let anchors: Array<{ x: number; y: number; z: number; minY: number; maxY: number; radius: number; minStandY: number }>;
    if (!t || typeof t.at !== 'function') {
      anchors = targets.map((ref, i) => {
        const box = targetBoxes[i];
        return {
          x: ref.x + 0.5, y: (box[1] + box[4]) / 2, z: ref.z + 0.5, minY: box[1], maxY: box[4], radius: maxReach,
          minStandY: box[1] - eyeHeight - jumpLift - planReach,
        };
      });
    } else {
      const g = new WorldGeometry(t);
      anchors = [];
      for (const { ref } of entries) {
        if (!t.at(ref).loaded || !allowed(ref, t)) continue;
        let extent = -1, minY = Infinity, maxY = -Infinity, minStandAll = Infinity, minStandOpen = Infinity;
        for (const s of g.surfaces(mode, ref, opts) as Iterable<SurfaceLike>) {
          const { shape, n } = s;
          extent = Math.max(extent, Math.hypot(
            Math.max(Math.abs(shape[0] - ref.x - 0.5), Math.abs(shape[3] - ref.x - 0.5)),
            Math.max(Math.abs(shape[2] - ref.z - 0.5), Math.abs(shape[5] - ref.z - 0.5))));
          if (shape[1] < minY) minY = shape[1];
          if (shape[4] > maxY) maxY = shape[4];
          const standY = minStandForSurface(s);
          if (standY < minStandAll) minStandAll = standY;
          if (mode === 'place' || !hasCollisionOcclusion(t, ref, { x: n[0], y: n[1], z: n[2] })) {
            if (standY < minStandOpen) minStandOpen = standY;
          }
        }
        if (extent >= 0) {
          anchors.push({
            x: ref.x + 0.5, y: (minY + maxY) / 2, z: ref.z + 0.5, minY, maxY, radius: maxReach + extent,
            minStandY: minStandOpen < Infinity ? minStandOpen : minStandAll,
          });
        }
      }
    }
    let maxMinStandY = -Infinity;
    for (let i = 0; i < anchors.length; i++) {
      if (anchors[i].minStandY > maxMinStandY) maxMinStandY = anchors[i].minStandY;
    }
    return { anchors, maxMinStandY };
  };
  const getAnchorInfo = (t: GoalTerrainLike | undefined = terrain) => {
    if (t && typeof t === 'object') {
      let cached = anchorCache.get(t);
      if (!cached) {
        cached = computeAnchorInfo(t);
        anchorCache.set(t, cached);
      }
      return cached;
    }
    return computeAnchorInfo(t);
  };
  const faceAnchors = (t: GoalTerrainLike | undefined = terrain) => getAnchorInfo(t).anchors;
  // Precompute static face occlusion once per target so lowerBound stays strictly O(1).
  const targetOccluded = targets.map((ref) => {
    if (mode !== 'dig' || !terrain || typeof terrain.at !== 'function') return false;
    const g = new WorldGeometry(terrain);
    const surfs = [...(g.surfaces(mode, ref, opts) as Iterable<SurfaceLike>)];
    if (!surfs.length) return true;
    return surfs.every(({ n }) => hasCollisionOcclusion(terrain, ref, { x: n[0], y: n[1], z: n[2] }));
  });
  // Distance from the feasible eye envelope to the nearest target AABB minus
  // maxReach gives an exact admissible lower bound without a dead zone.
  const eyeBoxDistance = (p: GoalVec3, box: Box6) => {
    const x = p.x + 0.5, z = p.z + 0.5, yLo = p.y + eyeHeight, yHi = yLo + jumpLift;
    return Math.hypot(gap(x, box[0], box[3]), Math.max(box[1] - yHi, yLo - box[4], 0), gap(z, box[2], box[5]));
  };
  const OCCLUDED_WALL_LOWER_BOUND = 1.2;
  const lowerBound = (p: GoalStance) => {
    let bestLb = Infinity;
    let bestIdx = 0;
    for (let i = 0; i < targetBoxes.length; i++) {
      const d = Math.max(0, eyeBoxDistance(p, targetBoxes[i]) - maxReach);
      if (d < bestLb) { bestLb = d; bestIdx = i; }
    }
    if (bestLb <= 0 && targetOccluded[bestIdx] && !((p.changes?.size ?? 0) > 0)) {
      return OCCLUDED_WALL_LOWER_BOUND;
    }
    return bestLb;
  };
  const workCells: GoalVec3[] = mode === 'place' ? targets.flatMap((p) => (placementCells(p, opts) as GoalVec3[] | null) ?? [p]) : [...targets];
  const excludedKeys = new Set(workCells.map((p) => key(cell(p))));
  const editExcluded = (p: GoalVec3 | null | undefined) => Boolean(p && excludedKeys.has(key(cell(p))));
  const anchors = (view: GoalTerrainLike | undefined = terrain) => faceAnchors(view ?? terrain);
  const wantHigherFor = (from: GoalVec3, view: GoalTerrainLike | undefined = terrain) => {
    const cached = getAnchorInfo(view ?? terrain);
    if (cached.anchors.length) return cached.maxMinStandY > from.y;
    return targetBoxes.some((box) => box[1] - eyeHeight - jumpLift - planReach > from.y);
  };
  const wantLowerFor = (from: GoalVec3) => {
    return targetBoxes.some((box) => box[4] < from.y - 0.5);
  };
  const matches = (livePose: GoalLivePose, view: GoalTerrainLike | undefined = terrain) => {
    const lp = normalizeLivePose(livePose);
    return Boolean(lp && liveIds(lp.entity, cell(lp.pos), view ?? terrain).length > 0);
  };
  const navGoal: NavGoal & { faceAnchors: (view?: GoalTerrainLike) => GoalAnchor[] } = {
    kind: 'face',
    targets,
    coverage,
    baseCoverage: coverage,
    goalIds,
    liveIds,
    matchSteps,
    maxCoverage: targets.length,
    ...(opts.selection && { selection: opts.selection }),
    faceAnchors,
    anchors,
    wantHigherFor,
    wantLowerFor,
    upperBound: (t?: GoalTerrainLike) => faceCeiling(faceAnchors(t)),
    isEnd: (p: GoalStance, t?: GoalTerrainLike) => coverage(p, t) > 0,
    atPose: (entity: GoalEntityLike, p: GoalStance, t?: GoalTerrainLike) => liveIds(entity, p, t).length > 0,
    matches,
    editExcluded,
    invalidatePreScreen,
    preScreenedCount,
    ...(opts.forbidsEdit && { forbidsEdit: opts.forbidsEdit }),
    heuristic: lowerBound,
    lowerBound,
    snapshot: () => reachFace(targets, mode, terrain, preScreened ? opts : { ...opts, preScreen: false, preScreened: null }),
  };
  return withLeash(navGoal, opts.leash);
}

// "Near" names an interaction cell; exact "to" continues to name feet.
function approach(target: GoalVec3, range: number, terrain: GoalTerrainLike): NavGoal {
  const block = terrain.at(target);
  if (!range || !block.loaded || block.isWater || block.isLava) return within(target, range);
  if (block.isAir) {
    const placement = reachFace([target], 'place', terrain, { reach: range, selection: 'first' });
    return range >= 2.2 && (placement.faceAnchors?.(terrain).length ?? 0) > 0 ? placement : within(target, range);
  }
  return reachFace([target], 'use', terrain, { reach: range, selection: 'first' });
}

function shore(pos: GoalVec3, radius: number, dry: boolean): NavGoal {
  const goal = within(pos, radius);
  const accepts = (p: GoalVec3, t?: GoalTerrainLike, eyeHeight = 1.62) =>
    Boolean(t?.breathable?.(offset(p, 0, eyeHeight, 0)) && (!dry || (!t.at(p).isWater && t.surfaceAt?.(cell(p)) === p.y)));
  const isEnd = (p: GoalStance, t?: GoalTerrainLike) => goal.isEnd(p, t) && accepts(center(p), t);
  const matches = (pose: GoalLivePose, t?: GoalTerrainLike) => {
    const live = normalizeLivePose(pose);
    return Boolean(
      live &&
      goal.matches?.(pose, t) &&
      accepts(live.pos, t, live.entity.eyeHeight) &&
      (!dry || live.entity.onGround !== false)
    );
  };
  return {
    ...goal,
    intent: dry ? 'dry_shore' : 'breathing',
    isEnd,
    discreteTest: isEnd,
    matches,
    atPose: (entity: GoalEntityLike, _p: GoalStance, t?: GoalTerrainLike) => matches(entity, t),
  };
}

const entityPosition = (e: GoalEntityOrPos | null | undefined): GoalVec3 | undefined => {
  if (!e || typeof e !== 'object') return undefined;
  if ('position' in e && isGoalVec3(e.position)) return e.position;
  if ('pos' in e && isGoalVec3(e.pos)) return e.pos;
  return undefined;
};

const frozenEntity = (e: GoalEntityOrPos | null | undefined): GoalEntityOrPos | null | undefined => {
  if (!e) return e;
  const pos = entityPosition(e);
  return { ...e, ...(pos ? { position: { ...pos } } : {}) };
};

function entityBand(
  read: () => GoalEntityOrPos | null | undefined,
  terrain: GoalTerrainLike,
  { min = 0, max = 3, visible = true, combat, leash }: EntityBandOptions = {}
): NavGoal {
  const isCombat = combat ?? Boolean(visible);
  const current = (): GoalEntityLike | null => {
    const e = read();
    const pos = entityPosition(e);
    if (!e || e.isValid === false || !pos) return null;
    if (e.position && e.pos !== null) return e as GoalEntityLike;
    return { ...e, position: pos, pos: e.pos ?? undefined };
  };
  const measure = (pose: GeometryPose, t?: GoalTerrainLike) => {
    const e = current();
    return e ? (new WorldGeometry(t ?? terrain).entityDistance(pose, e) as { distance: number; visible?: boolean } | null) : null;
  };
  const inBand = (v: { distance: number; visible?: boolean } | null | undefined) =>
    !!v && v.distance >= min && v.distance <= max && (!visible || Boolean(v.visible));
  const lowerBound = (p: GoalStance) => {
    const e = current(), q = entityPosition(e);
    if (!q) return 0;
    const eye = offset(center(p), 0, 1.62, 0), half = (e?.width ?? 0.6) / 2;
    const d = Math.hypot(gap(eye.x, q.x - half, q.x + half), gap(eye.y, q.y, q.y + (e?.height ?? 1.8)), gap(eye.z, q.z - half, q.z + half));
    return Math.max(min - d, d - max, 0);
  };
  const anchors = (): GoalAnchor[] => {
    const e = current(), q = entityPosition(e);
    return q ? [{ x: q.x, y: q.y, z: q.z, minY: q.y, maxY: q.y + (e?.height ?? 1.8), radius: max }] : [];
  };
  const atPose = (e: GoalEntityLike, _p: GoalStance, t: GoalTerrainLike = terrain) => inBand(measure(WorldGeometry.pose(e), t));
  return withLeash({
    kind: 'engage',
    combat: isCombat,
    valid: () => !!current(),
    directTarget: () => entityPosition(current()) ?? null,
    isEnd: (p: GoalStance, t: GoalTerrainLike = terrain) => inBand(measure({ feet: center(p), width: 0.6, height: 1.8, eyeHeight: 1.62 }, t)),
    atPose,
    matches: (livePose: GoalLivePose, t: GoalTerrainLike = terrain) => {
      const lp = normalizeLivePose(livePose);
      return Boolean(lp && inBand(measure(WorldGeometry.pose(lp.entity), t)));
    },
    anchors,
    wantHigherFor: (from: GoalVec3) => {
      const e = current(), q = entityPosition(e);
      return Boolean(q && q.y > from.y + 0.5);
    },
    wantLowerFor: (from: GoalVec3) => {
      const e = current(), q = entityPosition(e);
      return Boolean(q && q.y < from.y - 0.5);
    },
    editExcluded: neverExcluded,
    heuristic: lowerBound,
    lowerBound,
    snapshot: () => {
      const e = frozenEntity(current());
      return entityBand(() => e, terrain, { min, max, visible, combat: isCombat });
    },
  }, leash);
}

interface NormalizedThreatOrigin {
  x: number;
  y: number;
  z: number;
  eye: GoalVec3;
}

function normalizeThreatOrigin(o: GoalEntityOrPos | null | undefined): NormalizedThreatOrigin | null {
  if (!o) return null;
  const p = entityPosition(o) ?? (isGoalVec3(o) ? o : null);
  if (!p || ![p.x, p.y, p.z].every(Number.isFinite)) return null;
  const eyeHeight = typeof o.eyeHeight === 'number'
    ? o.eyeHeight
    : (typeof o.height === 'number' ? Math.min(1.62, o.height * 0.85) : 1.62);
  const eye = 'eye' in o && isGoalVec3(o.eye) ? { ...o.eye } : offset(p, 0, eyeHeight, 0);
  return { x: p.x, y: p.y, z: p.z, eye };
}

function retreatFrom(
  read: () => GoalEntityOrPos | null | undefined,
  radius: number,
  opts: RetreatFromOptions = {}
): NavGoal {
  const { leash } = opts;
  const defaultTerrain = opts.terrain ?? opts.view ?? undefined;
  const target = (): GoalVec3 | null => {
    const e = read();
    if (!e) return null;
    return entityPosition(e) ?? (isGoalVec3(e) ? e : null);
  };
  const measure = (p: GoalVec3) => {
    const e = target();
    return e ? distance(p, e) : Infinity;
  };
  const lowerBound = (p: GoalStance) => Math.max(0, radius - measure(center(p)));
  const rawOrigins = opts.rangedOrigins ?? opts.threatOrigins ?? opts.threats ?? opts.occludeFrom ?? null;
  const hasCoverTargets = Boolean(rawOrigins || opts.preferCover || opts.cover || opts.ranged);
  const resolveOrigins = (): NormalizedThreatOrigin[] => {
    if (rawOrigins) {
      const list = typeof rawOrigins === 'function' ? rawOrigins() : rawOrigins;
      return (Array.isArray(list) ? list : [list])
        .map((item) => normalizeThreatOrigin(item))
        .filter((item): item is NormalizedThreatOrigin => item !== null);
    }
    if (opts.preferCover || opts.cover || opts.ranged) {
      const t = target();
      const norm = t ? normalizeThreatOrigin(t) : null;
      return norm ? [norm] : [];
    }
    return [];
  };
  const eyeForPose = (poseOrStance: GoalLivePose | GoalStance | null | undefined): GoalVec3 | null => {
    if (!poseOrStance) return null;
    if ('position' in poseOrStance && isGoalVec3(poseOrStance.position)) {
      return offset(poseOrStance.position, 0, poseOrStance.eyeHeight ?? 1.62, 0);
    }
    if ('feet' in poseOrStance && isGoalVec3(poseOrStance.feet)) {
      return offset(poseOrStance.feet, 0, poseOrStance.eyeHeight ?? 1.62, 0);
    }
    if (isGoalVec3(poseOrStance)) {
      return offset(center(poseOrStance), 0, 1.62, 0);
    }
    return null;
  };
  const occludedCount = (poseOrStance: GoalLivePose | GoalStance, t: GoalTerrainLike | undefined = defaultTerrain) => {
    if (!t || typeof t.clearRay !== 'function') return 0;
    const playerEye = eyeForPose(poseOrStance), origins = resolveOrigins();
    if (!playerEye || !origins.length) return 0;
    let count = 0;
    for (const o of origins) if (!t.clearRay(o.eye, playerEye)) count++;
    return count;
  };
  const isOccluded = (poseOrStance: GoalLivePose | GoalStance, t: GoalTerrainLike | undefined = defaultTerrain) => {
    const origins = resolveOrigins();
    return origins.length > 0 && occludedCount(poseOrStance, t) === origins.length;
  };
  const coverScore = (poseOrStance: GoalLivePose | GoalStance, t: GoalTerrainLike | undefined = defaultTerrain) => {
    const origins = resolveOrigins();
    return origins.length ? occludedCount(poseOrStance, t) / origins.length : 0;
  };
  const enoughSeparation = (feet: GoalVec3, pose: GoalLivePose | GoalStance, t: GoalTerrainLike | undefined) => {
    const separation = measure(feet);
    return separation >= radius && ((!opts.requireCover && separation >= (opts.exposedRadius ?? radius)) || isOccluded(pose, t));
  };
  const isEnd = (p: GoalStance, t: GoalTerrainLike | undefined = defaultTerrain) => enoughSeparation(center(p), p, t);
  const atPose = (e: GoalEntityLike, _p: GoalStance, t: GoalTerrainLike | undefined = defaultTerrain) => enoughSeparation(e.position, e, t);
  const goalIds = (p: GoalStance, t: GoalTerrainLike | undefined = defaultTerrain) => {
    if (!isEnd(p, t)) return [];
    if (!hasCoverTargets) return ['retreat'];
    const n = occludedCount(p, t), ids = ['retreat'];
    for (let i = 0; i < n; i++) ids.push(`cover_${i}`);
    return ids;
  };
  const coverage = (p: GoalStance, t: GoalTerrainLike | undefined = defaultTerrain) => {
    if (!isEnd(p, t)) return 0;
    return hasCoverTargets ? 1 + occludedCount(p, t) : 1;
  };
  const upperBound = () => (hasCoverTargets ? 1 + Math.max(1, resolveOrigins().length) : 1);
  const navGoal: NavGoal = {
    kind: 'retreat',
    requireCover: Boolean(opts.requireCover),
    directTarget: target,
    heuristic: lowerBound,
    lowerBound,
    revisionKey: () => resolveOrigins().map((o) => o.eye),
    anchors: () => {
      const q = target();
      return q ? [{ x: q.x, y: q.y, z: q.z, minY: q.y, maxY: q.y, radius, away: true }] : [];
    },
    wantHigherFor: () => false,
    editExcluded: neverExcluded,
    isEnd,
    atPose,
    matches: (livePose: GoalLivePose, t: GoalTerrainLike | undefined = defaultTerrain) => {
      const lp = normalizeLivePose(livePose);
      return Boolean(lp && enoughSeparation(lp.pos, lp.entity, t));
    },
    ...(hasCoverTargets && {
      selection: 'work_local',
      workExtraMs: opts.coverBudgetMs ?? 1200,
      maxCoverage: upperBound(),
      prefersCover: () => true,
      coverScore,
      isOccluded,
      coverage,
      baseCoverage: coverage,
      goalIds,
      upperBound,
    }),
    snapshot: () => {
      const q = target(), p = q && { ...q };
      const frozenOrigins = hasCoverTargets ? resolveOrigins() : undefined;
      const snapOpts: RetreatFromOptions = hasCoverTargets
        ? { ...opts, leash: undefined, rangedOrigins: frozenOrigins, threatOrigins: undefined, threats: undefined, occludeFrom: undefined }
        : {};
      return retreatFrom(() => p ?? null, radius, snapOpts);
    },
  };
  return withLeash(navGoal, leash);
}

const clampedPickupEdge = (p: GoalVec3, q: GoalVec3): GoalVec3 => ({
  x: Math.max(p.x + 0.3, Math.min(p.x + 0.7, q.x)),
  y: p.y,
  z: Math.max(p.z + 0.3, Math.min(p.z + 0.7, q.z)),
});

function trackedPickup(
  read: () => GoalEntityOrPos | null | undefined,
  constraints: Record<string, unknown> = {}
): NavGoal {
  const current = (): GoalVec3 | null => {
    const e = read();
    const p = entityPosition(e) ?? (isGoalVec3(e) ? e : null);
    return e?.isValid !== false && p && [p.x, p.y, p.z].every(Number.isFinite) ? p : null;
  };
  const distanceTo = (p: GoalVec3) => {
    const q = current();
    return q ? pickupGap(p, q) : null;
  };
  const lowerBound = (p: GoalStance) => {
    const q = current();
    if (!q) return 0;
    return withinPickupBox(center(p), q) ? 0 : pickupGap(clampedPickupEdge(p, q), q);
  };
  const atPose = (e: GoalEntityLike) => {
    const q = current();
    return !!q && withinPickupBox(e.position, q, e.width, e.height);
  };
  return {
    kind: 'pickup',
    valid: () => !!current(),
    directTarget: current,
    constraints,
    distanceTo,
    anchors: () => {
      const q = current();
      return q ? [{ x: q.x, y: q.y, z: q.z, minY: q.y, maxY: q.y, radius: 1 }] : [];
    },
    wantHigherFor: (from: GoalVec3) => {
      const q = current();
      return Boolean(q && q.y > from.y + 0.5);
    },
    wantLowerFor: (from: GoalVec3) => {
      const q = current();
      return Boolean(q && q.y < from.y - 0.5);
    },
    editExcluded: neverExcluded,
    atPose,
    matches: (livePose: GoalLivePose) => {
      const lp = normalizeLivePose(livePose);
      return Boolean(lp && atPose(lp.entity));
    },
    isEnd: (p: GoalStance, t?: GoalTerrainLike) => {
      const q = current();
      if (!q) return false;
      if (withinPickupBox(center(p), q)) return true;
      const edge = clampedPickupEdge(p, q);
      return withinPickupBox(edge, q, 0.44, 1.8) && (!t || (t.surfaceAt?.(p) === p.y
        ? footprintCorridor(t, center(p), edge)
        : !t.obstacles?.(t.bodyBoxAt?.(edge)).length));
    },
    lowerBound,
    heuristic: lowerBound,
    snapshot: () => {
      const live = current(), q = live && { ...live };
      return trackedPickup(() => q, constraints);
    },
  };
}

export interface WorkTargetSpecLike {
  block?: string;
  props?: Record<string, string | number | boolean>;
}

function work(
  { op, targets, reach, specs, jump }: {
    op: string;
    targets?: readonly GoalVec3[];
    reach?: number;
    specs?: ReadonlyArray<WorkTargetSpecLike | null | undefined>;
    jump?: boolean;
  },
  route?: unknown,
): GoalSet {
  const validTargets: Array<{ ref: GoalVec3; spec?: WorkTargetSpecLike | null }> = [];
  const rawTargets = Array.isArray(targets) ? targets : [];
  for (let i = 0; i < rawTargets.length; i++) {
    const p = rawTargets[i];
    if (!isGoalVec3(p)) continue;
    validTargets.push({ ref: cell(p), spec: specs?.[i] ?? null });
  }
  return new GoalSet({
    kind: 'face',
    selection: 'work_local',
    route,
    targets: validTargets.map(({ ref, spec }) => ({
      id: key(ref),
      ref,
      ...(spec?.block ? { geometry: { placementSpecInput: spec } } : {}),
    })),
    constraints: {
      mode: op,
      reach,
      ...(jump !== undefined ? { jump } : {}),
      accept: (_p: GoalVec3, b: GoalBlockLike) =>
        Boolean(b.loaded && !b.fenced && (op !== 'dig' || (b.diggable && !b.isHazard && !b.isWater))),
    },
  });
}

function dryStance(p: GoalStance, t: GoalTerrainLike | undefined): boolean {
  return Boolean(t && (!p.medium || p.medium === 'ground') && t.surfaceAt?.(p) === p.y &&
    footprintCorridor(t, center(p), center(p)));
}

function worldTop(t: GoalTerrainLike | undefined): number {
  const game = t?.source?.game ?? t?.source?.session?.bot?.game;
  return (game?.minY ?? DEFAULT_MIN_Y) + (game?.height ?? DEFAULT_WORLD_HEIGHT);
}

const skyPasses = (b: GoalBlockLike) =>
  Boolean(b.loaded && !b.fenced && !b.isWater && !b.isHazard && (!b.shapes?.length || b.isFoliageObstacle));
function getSkyColumnMap(t: GoalTerrainLike | undefined, caches?: WeakMap<object, Map<string, number>>): Map<string, number> | null {
  if (!caches || !t || typeof t !== 'object' || t._isCachedSnapshot !== true || t._hasEdits) return null;
  let map = caches.get(t);
  if (!map) {
    map = new Map<string, number>();
    caches.set(t, map);
  }
  return map;
}
function hasFencePredicates(t: GoalTerrainLike): boolean {
  return Boolean(
    t.isCellUncertain ||
    t.isNavBlockedFn ||
    t.isWriteFencedFn ||
    t.isNavBlocked !== TerrainView.prototype.isNavBlocked ||
    t.isWriteFenced !== TerrainView.prototype.isWriteFenced
  );
}
function columnTopSolidY(x: number, z: number, t: GoalTerrainLike, caches?: WeakMap<object, Map<string, number>>): number {
  if (typeof t.columnTopSolidY === 'function') return t.columnTopSolidY(x, z);
  const k = `${x},${z}`;
  const cache = getSkyColumnMap(t, caches);
  if (cache?.has(k)) return cache.get(k)!;
  const top = worldTop(t);
  let highest = -Infinity;
  let cacheable = true;
  const world = (!t._hasEdits && typeof t._getWorld === 'function' && !hasFencePredicates(t)) ? t._getWorld() : null;
  const col = world ? getLoadedColumn(world, x >> 4, z >> 4) : null;
  if (col && Array.isArray(col.sections)) {
    const colMinY = col.minY ?? DEFAULT_MIN_Y;
    const colTop = colMinY + (col.worldHeight ?? DEFAULT_WORLD_HEIGHT);
    const minSec = Math.floor(colMinY / 16);
    let y = top - 1;
    while (y >= -64) {
      if (y >= colMinY && y < colTop) {
        const secBaseY = y & ~15;
        const sec = col.sections[(y >> 4) - minSec];
        if (
          sec == null ||
          (sec.data && !sec.data.palette && Object.hasOwn(sec.data, 'value') &&
            (sec.data.value === 0 || (typeof sec.data.value === 'number' && t.describe?.({ stateId: sec.data.value }).isAir)))
        ) {
          y = secBaseY - 1;
          continue;
        }
        const floorY = Math.max(-64, secBaseY);
        for (; y >= floorY; y--) {
          const b = t.at({ x, y, z });
          if (!b.loaded || b.fenced) { highest = top; cacheable = false; y = -65; break; }
          if (!skyPasses(b)) { highest = y; y = -65; break; }
        }
        continue;
      }
      const b = t.at({ x, y, z });
      if (!b.loaded || b.fenced) { highest = top; cacheable = false; break; }
      if (!skyPasses(b)) { highest = y; break; }
      y--;
    }
  } else {
    // Scan downward from top until the first non-sky block (or unloaded/fenced boundary).
    for (let y = top - 1; y >= -64; y--) {
      const b = t.at({ x, y, z });
      if (!b.loaded || b.fenced) { highest = top; cacheable = false; break; }
      if (!skyPasses(b)) { highest = y; break; }
    }
  }
  if (cache && cacheable) cache.set(k, highest);
  return highest;
}
function openSky(p: GoalVec3, t: GoalTerrainLike | undefined, caches?: WeakMap<object, Map<string, number>>): boolean {
  if (!t) return false;
  const head = Math.floor(p.y + 1.62);
  if (typeof t.columnTopSolidY === 'function') {
    return t.columnTopSolidY(Math.floor(p.x), Math.floor(p.z)) < head;
  }
  if (getSkyColumnMap(t, caches)) {
    const highest = columnTopSolidY(Math.floor(p.x), Math.floor(p.z), t, caches);
    return highest < head;
  }
  const top = worldTop(t);
  for (let y = head; y < top; y++) if (!skyPasses(t.at({ ...p, y }))) return false;
  return true;
}

function journeyGoal(kind: 'surface' | 'level' | 'overland', spec: JourneyGoalSpec): NavGoal {
  const { y, range = 1.5 } = spec;
  const near = kind === 'level'
    ? spec.near ?? null
    : kind === 'overland' && typeof spec.x === 'number' && typeof spec.z === 'number'
      ? { x: spec.x, z: spec.z }
      : null;
  const overland = kind === 'overland', surface = kind === 'surface';
  const minY = spec.minY ?? 56;
  const skyCache = new WeakMap<object, Map<string, number>>();
  const horizontal = (p: GoalVec3) => (near ? Math.max(0, Math.hypot(p.x - near.x, p.z - near.z) - range) : 0);
  const yGap = (p: GoalVec3) => (typeof y === 'number' && Number.isFinite(y) ? Math.max(0, Math.abs(p.y - y) - 0.1) : 0);
  const distanceTo = (p: GoalVec3) => Math.hypot(horizontal(p), surface && spec.minY !== undefined ? Math.max(0, minY - p.y) : yGap(p));
  const lowerBound = (p: GoalStance) => distanceTo(center(p));
  const horizontalMatch = (feet: GoalVec3) =>
    !near || (range === 0 ? Math.floor(feet.x) === Math.floor(near.x) && Math.floor(feet.z) === Math.floor(near.z) : horizontal(feet) <= 1e-6);
  const finishPoint = near
    ? (p: GoalVec3): GoalVec3 => ({
        x: Math.max(p.x + 0.001, Math.min(p.x + 0.999, near.x)),
        y: p.y,
        z: Math.max(p.z + 0.001, Math.min(p.z + 0.999, near.z)),
      })
    : undefined;
  const matchesCell = (p: GoalStance, t: GoalTerrainLike | undefined, feet: GoalVec3) =>
    horizontalMatch(feet) && yGap(p) <= 1e-6 && dryStance(p, t) &&
    !(surface && /^(minecraft:)?the_nether$/.test(t?.bot?.game?.dimension ?? t?.source?.game?.dimension ?? t?.source?.session?.bot?.game?.dimension ?? t?.source?.dimension?.() ?? '')) &&
    (!surface || spec.minY === undefined || p.y >= minY) &&
    (!(surface || overland) || openSky(p, t, skyCache));
  const guideY = (p: GoalVec3, t?: GoalTerrainLike): number | undefined => {
    if (overland && !(typeof y === 'number' && Number.isFinite(y)) && near && t && typeof t.at === 'function') {
      const highest = columnTopSolidY(Math.floor(near.x), Math.floor(near.z), t, skyCache);
      if (Number.isFinite(highest) && highest > -64 && highest < worldTop(t)) return highest + 1;
      const hereHigh = columnTopSolidY(Math.floor(p.x), Math.floor(p.z), t, skyCache);
      if (Number.isFinite(hereHigh) && hereHigh > -64 && hereHigh < worldTop(t)) return Math.max(minY, hereHigh + 1);
      return p.y;
    }
    if (!surface) return y;
    if (!t) return Math.max(minY, p.y);
    const head = Math.floor(p.y + 1.62);
    const px = Math.floor(p.x), pz = Math.floor(p.z);
    const top = worldTop(t);
    const samples: number[] = [];
    for (const [dx, dz] of [[0, 0], [2, 0], [-2, 0], [0, 2], [0, -2]]) {
      const h = columnTopSolidY(px + dx, pz + dz, t, skyCache);
      if (Number.isFinite(h) && h >= head && h < top) samples.push(h);
    }
    if (samples.length) {
      samples.sort((a, b) => a - b);
      const chosen = samples[Math.floor((samples.length - 1) / 2)];
      return Math.max(minY, chosen + 1);
    }
    return Math.max(minY, p.y);
  };
  return {
    kind,
    journeySpec: spec,
    lowerBound,
    heuristic: lowerBound,
    distanceTo,
    guideY,
    ...(near && { range, finishPoint }),
    ...(typeof y === 'number' && Number.isFinite(y) && near && { point: { x: near.x, y, z: near.z } }),
    wantHigherFor: (p: GoalVec3) => surface || (typeof y === 'number' && Number.isFinite(y) && p.y < y - 0.1),
    wantLowerFor: (p: GoalVec3) => kind === 'level' && typeof y === 'number' && p.y > y + 0.1,
    isEnd: (p: GoalStance, t?: GoalTerrainLike) => {
      if (matchesCell(p, t, center(p))) return true;
      const stop = range > 0 && finishPoint?.(p);
      return Boolean(stop && matchesCell(p, t, stop) && t && footprintCorridor(t, center(p), stop));
    },
    atPose: (e: GoalEntityLike, p: GoalStance, t?: GoalTerrainLike) =>
      e.onGround !== false && Math.abs(e.position.y - p.y) <= STOP_Y &&
      matchesCell(p, t, e.position) && Boolean(t && footprintCorridor(t, { ...e.position, y: p.y }, { ...e.position, y: p.y })),
  };
}

export const Goals = Object.freeze({
  stand: (p: GoalVec3, opts?: { leash?: GoalLeash }) => within(p, 0, opts),
  within,
  reachFace,
  approach,
  withLeash,
  work,
  surface: (spec: JourneyGoalSpec | boolean = {}) => journeyGoal('surface', spec === true ? {} : (spec || {})),
  level: (spec: JourneyGoalSpec) => journeyGoal('level', spec),
  overland: (spec: JourneyGoalSpec) => journeyGoal('overland', spec),
  dryShore: (p: GoalVec3, r = 0) => shore(p, r, true),
  breathing: (p: GoalVec3, r = 0) => shore(p, r, false),
  pickup: (p: GoalEntityOrPos | (() => GoalEntityOrPos | null | undefined), constraints?: Record<string, unknown>) =>
    trackedPickup(typeof p === 'function' ? p : () => p, constraints),
  entityBand,
  retreatFrom,
  coverFrom: (read: () => GoalEntityOrPos | null | undefined, radius: number, opts?: RetreatFromOptions) =>
    retreatFrom(read, radius, { ...opts, preferCover: true, requireCover: true }),
  away: (p: GoalEntityOrPos, radius: number, opts?: RetreatFromOptions) => retreatFrom(() => p, radius, opts),
  escape: (hazard: unknown): NavGoal => ({
    escape: hazard,
    isEnd: () => false,
    heuristic: () => 0,
    lowerBound: () => 0,
    anchors: () => [],
    matches: () => false,
    editExcluded: neverExcluded,
    wantHigherFor: () => false,
  }),
});

export class GoalSet {
  kind: string;
  targets: readonly GoalSetTargetEntry[];
  selection: string;
  route: unknown;
  constraints: Record<string, unknown>;
  constructor({ kind, targets, selection = 'first', route, constraints = {} }: GoalSetSpec) {
    if (!['point', 'face', 'pickup', 'engage', 'retreat'].includes(kind) ||
      !['first', 'work_local', 'max_coverage'].includes(selection) || !targets?.length) {
      throw new TypeError('Invalid navigation GoalSet');
    }
    this.kind = kind;
    this.targets = targets;
    this.selection = selection;
    this.route = route;
    this.constraints = constraints;
  }
}

function compileSet(value: GoalSet | GoalSetSpec, terrain: GoalTerrainLike): CompiledNavGoal {
  const set = value instanceof GoalSet ? value : new GoalSet(value);
  // Batch preScreenWorkStances once across all face targets before building per-target goals.
  let batchPreScreened: Map<string, GoalVec3> | null = null;
  if (set.kind === 'face' && set.targets.length >= 1 &&
    ['dig', 'place', 'use'].includes(String(set.constraints?.mode ?? 'dig')) &&
    set.constraints?.preScreen !== false && terrain && typeof terrain.surfaceAt === 'function') {
    const allRefs = set.targets
      .map(({ ref }) => {
        const v = typeof ref === 'function' ? ref() : ref;
        return entityPosition(v) ?? (isGoalVec3(v) ? v : null);
      })
      .filter((p): p is GoalVec3 => p !== null);
    batchPreScreened = preScreenWorkStances(allRefs, String(set.constraints?.mode ?? 'dig'), terrain, set.constraints as { reach?: number; exclude?: Set<string> });
  }
  const entries = set.targets.map(({ id, ref, geometry = {} }) => {
    const opts: Record<string, unknown> = { ...set.constraints, ...geometry };
    const at = typeof ref === 'function' ? ref : () => ref;
    const pos = (e: GoalEntityOrPos | null | undefined): GoalVec3 => entityPosition(e) ?? (isGoalVec3(e) ? e : { x: 0, y: 0, z: 0 });
    let goal: NavGoal;
    if (set.kind === 'face') {
      const modeVal: GeometryMode = opts.mode === 'place' || opts.mode === 'use' || opts.mode === 'dig' ? opts.mode : 'dig';
      const targetPos = pos(at());
      const specInput = opts.placementSpecInput as WorkTargetSpecLike | undefined;
      let compiledSpecOpts: Partial<ReachFaceOptions> = {};
      if (modeVal === 'place' && specInput?.block && terrain instanceof TerrainView) {
        try {
          const compiled = compilePlacementSpec(terrain, {
            pos: targetPos,
            block: specInput.block,
            ...(specInput.props ? { props: specInput.props } : {}),
          });
          compiledSpecOpts = {
            placementSpec: compiled,
            ...(compiled.allowSupport ? { allowSupport: compiled.allowSupport } : {}),
            ...(compiled.clickHeight !== undefined ? { clickHeight: compiled.clickHeight } : {}),
            ...(compiled.yawHint ? { yawHint: compiled.yawHint } : {}),
          };
        } catch {
          // Non-standard or mock block definitions fall back cleanly to generic place geometry.
        }
      }
      goal = reachFace([targetPos], modeVal, terrain, {
        ...(opts as ReachFaceOptions),
        ...compiledSpecOpts,
        ids: [id],
        ...(batchPreScreened && { preScreened: batchPreScreened }),
      });
    } else if (set.kind === 'engage') {
      goal = entityBand(at, terrain, opts as EntityBandOptions);
    } else if (set.kind === 'retreat') {
      const dist = typeof opts.distance === 'number' ? opts.distance : (typeof opts.radius === 'number' ? opts.radius : 8);
      goal = retreatFrom(at, dist, opts as RetreatFromOptions);
    } else if (set.kind === 'pickup') {
      goal = withLeash(trackedPickup(at, opts), opts.leash as GoalLeash | undefined);
    } else {
      goal = within(pos(at()), typeof opts.radius === 'number' ? opts.radius : 0, { leash: opts.leash as GoalLeash | undefined });
    }
    if (opts.leash !== set.constraints.leash) goal = withLeash(goal, set.constraints.leash as GoalLeash | undefined);
    return { id, goal };
  });
  const combine = (list: Array<{ id: string; goal: NavGoal }>): CompiledNavGoal => {
    const constraintForbids = typeof set.constraints.forbidsEdit === 'function'
      ? (set.constraints.forbidsEdit as (p: GoalVec3) => boolean)
      : undefined;
    const hasForbids = Boolean(constraintForbids || list.some(({ goal: g }) => g.forbidsEdit));
    const forbidsEdit = hasForbids
      ? (p: GoalVec3) => Boolean(constraintForbids?.(p) || list.some(({ goal: g }) => g.forbidsEdit?.(p)))
      : undefined;
    const singleCoverRetreat = set.kind === 'retreat' && list.length === 1 && list[0].goal.prefersCover?.();
    if (singleCoverRetreat) {
      const g = list[0].goal;
      return navigationGoal({
        ...g,
        kind: set.kind,
        constraints: set.constraints,
        ...(forbidsEdit && { forbidsEdit }),
        directTargets: () => list.map(({ goal }) => goal.directTarget?.()).filter((p): p is GoalVec3 => Boolean(p)),
        snapshot: () => combine(list.map(({ id, goal }) => ({ id, goal: goal.snapshot?.() ?? goal }))),
      }, terrain);
    }
    function* matchSteps(p: GoalStance, t?: GoalTerrainLike) {
      for (const { id, goal: g } of list) {
        yield (g.coverage ? g.coverage(p, t) > 0 : g.isEnd(p, t)) ? { id } : null;
      }
    }
    const covered = (p: GoalStance, t?: GoalTerrainLike): string[] =>
      [...matchSteps(p, t)].filter((hit): hit is { id: string } => hit !== null).map((hit) => hit.id);
    const liveIds = (e: GoalEntityLike, p: GoalStance, t?: GoalTerrainLike) =>
      list.filter(({ goal: g }) => (g.atPose ? g.atPose(e, p, t) : g.isEnd(p, t))).map((q) => q.id);
    const lowerBound = (p: GoalStance) => {
      let best = Infinity;
      for (let i = 0; i < list.length; i++) {
        const d = list[i].goal.lowerBound(p);
        if (d < best) best = d;
      }
      return best;
    };
    const limits = list
      .map(({ goal: g }) => g.allowsEdge)
      .filter((fn): fn is (e: GoalEdgeLike) => boolean => typeof fn === 'function');
    return {
      kind: set.kind,
      selection: set.selection,
      constraints: set.constraints,
      maxCoverage: list.length,
      targets: list.flatMap(({ goal: g }) => g.targets ?? (g.point ? [g.point] : [])),
      ...(set.kind === 'engage' && { combat: list.some(({ goal: g }) => g.combat !== false) }),
      ...(limits.length && { allowsEdge: (edge: GoalEdgeLike) => limits.every((test) => test(edge)) }),
      lowerBound,
      heuristic: lowerBound,
      matchSteps,
      match: (p: GoalStance, t?: GoalTerrainLike) => {
        const ids = covered(p, t);
        return { ids, count: ids.length };
      },
      liveIds,
      isEnd: (p: GoalStance, t?: GoalTerrainLike) => covered(p, t).length > 0,
      atPose: (e: GoalEntityLike, p: GoalStance, t?: GoalTerrainLike) => liveIds(e, p, t).length > 0,
      matches: (livePose: GoalLivePose, t: GoalTerrainLike = terrain) => list.some(({ goal: g }) => (g.matches ? g.matches(livePose, t) : false)),
      anchors: (view: GoalTerrainLike = terrain) => list.flatMap(({ goal: g }) => (g.anchors ? g.anchors(view) : [])),
      wantHigherFor: (from: GoalVec3, view: GoalTerrainLike = terrain) => list.some(({ goal: g }) => g.wantHigherFor?.(from, view)),
      wantLowerFor: (from: GoalVec3, view: GoalTerrainLike = terrain) => list.some(({ goal: g }) => g.wantLowerFor?.(from, view)),
      editExcluded: (p: GoalVec3 | null | undefined) => list.some(({ goal: g }) => g.editExcluded?.(p)),
      invalidatePreScreen: () => {
        batchPreScreened = null;
        for (const { goal: g } of list) g.invalidatePreScreen?.();
      },
      preScreenedCount: () => {
        if (batchPreScreened) return batchPreScreened.size;
        const counts = list.map(({ goal: g }) => g.preScreenedCount?.()).filter((n): n is number => typeof n === 'number');
        return counts.length ? counts.reduce((sum, n) => sum + n, 0) : null;
      },
      directTargets: () => list.map(({ goal: g }) => g.directTarget?.()).filter((p): p is GoalVec3 => Boolean(p)),
      valid: () => list.some(({ goal: g }) => !g.valid || g.valid()),
      point: list.length === 1 ? list[0].goal.point : undefined,
      radius: list.length === 1 ? list[0].goal.radius : undefined,
      distanceTo: list.length === 1 ? list[0].goal.distanceTo : undefined,
      upperBound: (t?: GoalTerrainLike) => (set.kind === 'face' ? faceCeiling(list.flatMap(({ goal: g }) => g.faceAnchors?.(t) ?? [])) : list.length),
      ...(forbidsEdit && { forbidsEdit }),
      snapshot: () => combine(list.map(({ id, goal }) => ({ id, goal: goal.snapshot?.() ?? goal }))),
    };
  };
  return combine(entries);
}

export function navigationGoal(value: NavGoal | GoalSet | GoalSetSpec, terrain: GoalTerrainLike): CompiledNavGoal {
  if (!('isEnd' in value)) return compileSet(value, terrain);
  const normal = value.discreteTest === undefined || value.isEnd === value.discreteTest;
  const customCoverage = Boolean(value.baseCoverage && value.coverage !== value.baseCoverage);
  const selection = value.selection ?? (customCoverage ? 'work_local' : value.coverage ? 'max_coverage' : 'first');
  const lowerBound = normal ? (value.lowerBound ?? (() => 0)) : (() => 0);
  const id = value.target ? key(value.target) : value.targets?.length ? key(value.targets[0]) : 'goal';
  const match = (p: GoalStance, t?: GoalTerrainLike): GoalMatchResult => {
    const count = value.coverage ? value.coverage(p, t) : Number(value.isEnd(p, t));
    const ids = count ? (value.goalIds?.(p, t) ?? [id]) : [];
    return { ids, count };
  };
  const directTargets = value.directTargets ?? (() => {
    const p = value.directTarget?.();
    return p ? [p] : [];
  });
  const anchors = value.anchors ?? (value.faceAnchors
    ? (view: GoalTerrainLike = terrain) => value.faceAnchors!(view ?? terrain)
    : value.point
      ? () => [{ x: value.point!.x, y: value.point!.y, z: value.point!.z, minY: value.point!.y, maxY: value.point!.y, radius: value.radius ?? 0 }]
      : () => directTargets().map((p) => ({ x: p.x, y: p.y, z: p.z, minY: p.y, maxY: p.y, radius: value.radius ?? 0 })));
  const matches = value.matches ?? ((livePose: GoalLivePose, t: GoalTerrainLike = terrain) => {
    const lp = normalizeLivePose(livePose);
    if (!lp) return false;
    return value.atPose ? value.atPose(lp.entity, cell(lp.pos), t) : value.isEnd(cell(lp.pos), t);
  });
  return {
    ...value,
    selection,
    lowerBound,
    anchors,
    matches,
    editExcluded: value.editExcluded ?? neverExcluded,
    match,
    matchSteps: customCoverage ? null : value.matchSteps,
    upperBound: customCoverage ? () => value.maxCoverage ?? 1 : (value.upperBound ?? (() => value.maxCoverage ?? 1)),
    liveIds: value.liveIds ?? ((e: GoalEntityLike, p: GoalStance, t?: GoalTerrainLike) => ((value.atPose ? value.atPose(e, p, t) : value.isEnd(p, t)) ? [id] : [])),
    directTargets,
    snapshot: value.snapshot && (() => navigationGoal(value.snapshot!(), terrain)),
  };
}
