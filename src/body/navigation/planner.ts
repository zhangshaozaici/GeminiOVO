import { setImmediate as yieldTurn } from 'node:timers/promises';
import { AStar, searchPath, type AStarLabel } from './search.js';
import { breakable, EDIT_HORIZON } from './movements.js';
import { distance } from './terrain.js';
import { routeDominates, stanceBucket } from './stance-graph.js';
import { edit } from './corridor.js';
import {
  BoundedFrontierTracker,
  SEGMENT_EDGES,
  classifyPrefixEdge,
  evaluatePrefixSegment,
  isPillarEdge,
  type PrefixEdgeLike,
  type PrefixWitness,
} from './prefix-policy.js';
import type { RegionPosLike, RegionRouteHint, RegionWaypoint } from './region-graph.js';
import type { NavEdgeLike, RouteSpec, RouteStateLike, StancePos, TerrainCellDesc, TerrainViewLike } from './types.js';
import type { DenialRecord, DigPriceResult, InitializedMoveState, NavEdgeInstance } from './movements-host.js';
import type { StartMoveState } from './route-policy.js';

const WORK_EXTRA_MS = 2000 / 4.317;
const SLICE_MS = 3;
const MAX_LABELS = 24000;
const H_WEIGHT = 1.35;
const STAGE = 'unified';
export const BARITONE_COEFFICIENTS = Object.freeze([1.5, 2.0, 2.5, 3.0, 4.0, 5.0, 10.0]);

export interface PlannerVec3 {
  x: number;
  y: number;
  z: number;
}

export interface PlannerEdgeLike extends RouteStateLike {
  from?: StancePos | null;
  motion?: string;
  primitive?: string;
  parkour?: unknown;
  bridge?: unknown;
  foothold?: unknown;
  occupied?: boolean;
  toPlace?: readonly unknown[];
  toBreak?: readonly unknown[];
  toUse?: readonly unknown[];
  cutWitness?: unknown;
  outlet?: unknown;
  sequence?: readonly PlannerEdgeLike[];
}

export type PlannerSpecLike = RouteSpec;
export type PlannerBlockLike = TerrainCellDesc;
export type PlannerTerrainLike = TerrainViewLike;

export interface PlannerTimingLike {
  cpuMs: number;
  expanded: number;
  searches: number;
  slices: number;
  maxSliceMs: number;
  prefixes: number;
  refinementCpuMs?: number;
  refinementWallMs?: number;
}

const edgeHasEdit = (e: PlannerEdgeLike): boolean => Boolean(edit({ ...e }));

const DEAD_END_DIRS: ReadonlyArray<readonly [number, number]> = [[1, 0], [-1, 0], [0, 1], [0, -1]];

function isDeadEndLeaf(
  t: PlannerTerrainLike | null | undefined,
  pos: PlannerVec3,
  parentPos: PlannerVec3 | null | undefined,
  spec: PlannerSpecLike,
): boolean {
  if (!t || typeof t.at !== 'function' || typeof t.surfaceAt !== 'function') return false;
  const cx = Math.floor(pos.x);
  const cy = Math.floor(pos.y);
  const cz = Math.floor(pos.z);
  const px = parentPos ? Math.floor(parentPos.x) : null;
  const pz = parentPos ? Math.floor(parentPos.z) : null;
  for (const [dx, dz] of DEAD_END_DIRS) {
    const nx = cx + dx;
    const nz = cz + dz;
    if (px !== null && pz !== null && nx === px && nz === pz) continue;
    const atSame = t.at({ x: nx, y: cy, z: nz });
    if (!atSame || !atSame.loaded) return false; // Unloaded boundary is an open frontier, not a dead end
    for (let dy = 1; dy >= -spec.maxDropDown; dy--) {
      const cand = { x: nx, y: cy + dy, z: nz };
      const b = t.at(cand);
      if (!b || !b.loaded) return false;
      if (b.fenced || b.isHazard) continue;
      if (spec.allowWater && b.isWaterVolume && t.hasBodyClearance(cand, cand.y)) return false;
      if (b.isClimbable && !b.isWaterVolume && t.hasBodyClearance(cand, cand.y)) return false;
      const sy = t.surfaceAt(cand);
      if (sy !== null && sy - pos.y <= 1.25 && pos.y - sy <= spec.maxDropDown && !t.at({ x: nx, y: Math.floor(sy), z: nz }).isWater && t.hasBodyClearance(cand, sy)) {
        return false;
      }
    }
  }
  return true;
}

export interface PlannerMovesLike {
  spec?: PlannerSpecLike;
  terrain: PlannerTerrainLike;
  sprintAvailable?: boolean;
  digConfirmTailMs?: number | null;
  airSupply?: number | null;
  oxygenLevel?: number | null;
  graph?: { identify: (pos: PlannerVec3) => RegionPosLike | null };
  initial?: (start: StartMoveState | PlannerEdgeLike) => InitializedMoveState;
  neighbors: (p: InitializedMoveState | PlannerEdgeLike) => Iterable<NavEdgeInstance | PlannerEdgeLike | null | undefined>;
  terrainFor?: (p: PlannerEdgeLike) => PlannerTerrainLike;
  digPrice?: (
    t: PlannerTerrainLike,
    start: InitializedMoveState,
    cell: PlannerVec3,
    block: PlannerBlockLike,
    tools?: Map<number | string, number> | null,
    hand?: string | null
  ) => DigPriceResult | { price: number } | null;
  failure?: () => string | null | undefined;
  failureInfo?: () => [string, DenialRecord | undefined] | null | undefined;
  pillarOutlet: (edge: PlannerEdgeLike) => unknown;
  brakingSafe?(edge: PrefixEdgeLike): boolean;
  landingSafe?(edge: PrefixEdgeLike): boolean;
  forkView?: (opts: { spec: PlannerSpecLike }) => Omit<PlannerMovesLike, 'neighbors' | 'pillarOutlet'>;
}

export interface PlannerMatch {
  ids: string[];
  count: number;
}

export interface PlannerGoalLike {
  kind?: string;
  combat?: boolean;
  selection?: string;
  point?: PlannerVec3;
  targets?: readonly PlannerVec3[];
  radius?: number;
  maxCoverage?: number;
  workExtraMs?: number;
  journeySpec?: { x?: number; z?: number; near?: { x: number; z: number } };
  upperBound: (t: PlannerTerrainLike) => number;
  lowerBound: (p: PlannerEdgeLike) => number;
  guideY?: (p: PlannerEdgeLike, t: PlannerTerrainLike) => number | undefined;
  directTargets?: () => readonly PlannerVec3[];
  isEnd?: (p: PlannerVec3, t: PlannerTerrainLike) => boolean;
  match: (p: PlannerEdgeLike, t: PlannerTerrainLike) => PlannerMatch;
  matchSteps?: ((p: PlannerEdgeLike, t: PlannerTerrainLike) => Iterator<{ id: string } | null | undefined>) | null;
}

export interface PlannerRegionsLike {
  observe: (from: RegionPosLike, edge: PlannerEdgeLike) => void;
  indexLoadedSurface?: (terrain: PlannerTerrainLike, start: RegionPosLike, target: RegionPosLike, now: () => number, deadline: number) => number;
  routeHint?: (start: RegionPosLike, target: RegionPosLike, now: () => number, deadline: number) => RegionRouteHint | null;
  hint: (start: RegionPosLike, target: RegionPosLike, now: () => number, deadline: number) => RegionWaypoint | null;
}

export interface PlanEdits {
  broken: number;
  placed: number;
  opened: number;
}

export interface PlanStats {
  offered: number;
  admitted: number;
  evicted: number;
  expanded: number;
  passes: number;
}

export interface PlanGoalOutcome {
  kind: 'goal';
  path: PlannerEdgeLike[];
  cost: number;
  match: PlannerMatch;
  exact: boolean;
}

export interface PlanPrefixOutcome {
  kind: 'prefix';
  path: PlannerEdgeLike[];
  cost?: number;
  localHorizon?: boolean;
  safePrefix?: boolean;
  safePlacePrefix?: boolean;
}

export interface PlanFailureOutcome {
  kind: 'failure';
  reason: string;
  subCause?: string;
  blocker?: PlannerVec3;
  path?: PlannerEdgeLike[];
  safePrefix?: boolean;
  safePlacePrefix?: boolean;
}

export interface PlanCancelOutcome {
  kind: 'discarded' | 'invalid';
  path?: PlannerEdgeLike[];
}

export type PlanOutcome = PlanGoalOutcome | PlanPrefixOutcome | PlanFailureOutcome | PlanCancelOutcome;

export type PlannerResult = PlanOutcome & {
  stage: string;
  edits: PlanEdits;
  hasEdits: boolean;
  dry: boolean;
  goalReached: boolean;
  prefixEnd?: PlannerVec3;
  leg?: {
    edges: PlannerEdgeLike[];
    endStance: PlannerEdgeLike;
    progressWitness: PrefixWitness | null | undefined;
    edits: PlanEdits;
  };
  progressWitness?: PrefixWitness;
  offered?: number;
  admitted?: number;
  evicted?: number;
  expanded?: number;
  passes?: number;
};

export interface TripPlannerOptions {
  spec: PlannerSpecLike;
  timing: PlannerTimingLike;
  now: () => number;
  guard: () => void;
  onSearch?: (event: { stage: string; status: string; expanded: number; searches: number }) => void;
  onSlice?: (elapsedMs: number) => void;
  deadlineMs?: number;
  regions?: PlannerRegionsLike | null;
}

export interface PlanCallOptions {
  prefix?: boolean;
  allowEditPrefix?: boolean;
  skipRegionObserve?: boolean;
  invalid?: () => boolean;
  stopped?: () => boolean;
  triedExit?: (from: StancePos | null | undefined, to: StancePos) => boolean;
}

function withPlanMeta(
  plan: PlanOutcome,
  { witness, stats }: { witness?: PrefixWitness | null; stats?: PlanStats } = {}
): PlannerResult {
  const path = plan.path ?? [], tail = path.at(-1);
  const goalReached = plan.kind === 'goal';
  const edits: PlanEdits = { broken: 0, placed: 0, opened: 0 };
  for (const edge of path) {
    edits.broken += edge.toBreak?.length ?? 0;
    edits.placed += edge.toPlace?.length ?? 0;
    edits.opened += edge.toUse?.length ?? 0;
  }
  const hasEdits = Boolean(edits.broken || edits.placed || edits.opened);
  return {
    ...plan,
    stage: STAGE,
    edits,
    hasEdits,
    dry: path.length ? !hasEdits : goalReached,
    goalReached,
    ...(tail && { prefixEnd: { x: tail.x, y: tail.y, z: tail.z }, leg: { edges: path, endStance: tail, progressWitness: witness, edits } }),
    ...(witness && { progressWitness: witness }),
    ...stats,
  };
}

function estimateBuriedRockPace(
  moves: PlannerMovesLike | null | undefined,
  start: PlannerEdgeLike,
  _goal: PlannerGoalLike,
  gRef: PlannerVec3 | null | undefined
): number {
  const t = moves?.terrain;
  if (!t || typeof t.at !== 'function' || !gRef ||
      !Number.isFinite(gRef.x) || !Number.isFinite(gRef.y) || !Number.isFinite(gRef.z)) return 0;
  const isSolidRock = (b: PlannerBlockLike | null | undefined) => Boolean(b && b.loaded && !b.fenced && !b.isAir && !b.isWaterVolume &&
    !b.isHazard && b.isFullBlock && breakable(b));
  const refCell = { x: Math.floor(gRef.x), y: Math.floor(gRef.y), z: Math.floor(gRef.z) };
  const bRef = t.at(refCell);
  if (!isSolidRock(bRef)) return 0;
  let nearSolid = 0;
  for (let dx = -1; dx <= 1; dx++) {
    for (let dy = -1; dy <= 1; dy++) {
      for (let dz = -1; dz <= 1; dz++) {
        if (isSolidRock(t.at({ x: refCell.x + dx, y: refCell.y + dy, z: refCell.z + dz }))) nearSolid++;
      }
    }
  }
  if (nearSolid < 22) return 0;
  let interiorSolid = 0, interiorTotal = 0;
  if (distance(start, refCell) > 3) {
    for (const frac of [0.35, 0.5, 0.65, 0.8]) {
      interiorTotal++;
      const sample = {
        x: Math.floor(start.x + (refCell.x - start.x) * frac),
        y: Math.floor(start.y + (refCell.y - start.y) * frac),
        z: Math.floor(start.z + (refCell.z - start.z) * frac),
      };
      if (isSolidRock(t.at(sample))) interiorSolid++;
    }
    if (interiorSolid < 3) return 0;
  }
  const startState: InitializedMoveState = {
    ...start,
    medium: start.medium ?? 'ground',
    remainingBreak: start.remainingBreak ?? 0,
    remainingBlocks: start.remainingBlocks ?? 0,
    remainingDoors: start.remainingDoors ?? 0,
    scaffoldRemaining: start.scaffoldRemaining ?? new Map(),
    remainingTools: start.remainingTools,
    localEditSig: start.localEditSig ?? '',
    hand: start.hand ?? null,
    changes: start.changes ?? new Map(),
  };
  const quote = typeof moves.digPrice === 'function'
    ? moves.digPrice(t, startState, refCell, bRef, start.remainingTools, start.hand)
    : { price: 300 };
  if (!quote || typeof quote.price !== 'number' || !Number.isFinite(quote.price) || quote.price < 0) return 0;
  const tail = typeof moves.digConfirmTailMs === 'number' && Number.isFinite(moves.digConfirmTailMs) && moves.digConfirmTailMs >= 0
    ? moves.digConfirmTailMs
    : 180;
  const solidRatio = (nearSolid / 27) * (interiorTotal ? interiorSolid / interiorTotal : 1);
  return Math.min(350, Math.max(0, (quote.price + tail + 180) * 0.55 * solidRatio));
}

export class TripPlanner {
  spec: PlannerSpecLike;
  timing: PlannerTimingLike;
  now: () => number;
  guard: () => void;
  onSearch?: (event: { stage: string; status: string; expanded: number; searches: number }) => void;
  onSlice?: (elapsedMs: number) => void;
  deadlineMs: number;
  regions?: PlannerRegionsLike | null;
  clock: () => number;

  constructor({ spec, timing, now, guard, onSearch, onSlice, deadlineMs = Infinity, regions }: TripPlannerOptions) {
    this.spec = spec;
    this.timing = timing;
    this.now = now;
    this.guard = guard;
    this.onSearch = onSearch;
    this.onSlice = onSlice;
    this.deadlineMs = deadlineMs;
    this.regions = regions;
    this.clock = () => performance.now();
  }

  async plan(
    start: PlannerEdgeLike,
    moves: PlannerMovesLike,
    goal: PlannerGoalLike,
    { prefix = false, allowEditPrefix = true, skipRegionObserve = false, invalid = () => false, stopped = () => false, triedExit = () => false }: PlanCallOptions = {}
  ): Promise<PlannerResult> {
    const { timing, spec, clock, now } = this;
    const terrainEdit = spec.maxBreak > 0 || spec.maxPlace > 0;
    const battle = goal.kind === 'engage' && goal.combat !== false;
    const wallStart = now(), cpuStart = timing.cpuMs;
    const primaryTimeoutMs = battle ? 350 : Math.min(800, spec.searchTimeoutMs);
    const wallEnd = Math.min(this.deadlineMs, wallStart + (battle ? 350 : spec.searchTimeoutMs));
    const cpuEnd = cpuStart + (battle ? 300 : spec.searchTimeoutMs);
    const anchored = moves.initial?.(start) ?? start;
    const upper = Math.max(1, goal.upperBound(moves.terrain), terrainEdit ? goal.maxCoverage ?? 1 : 0);
    const guideY = goal.guideY?.(anchored, moves.terrain);
    const nearRef = goal.kind === 'overland' ? goal.journeySpec : goal.kind === 'level' ? goal.journeySpec?.near : null;
    const gRef: PlannerVec3 | null = goal.point ?? goal.targets?.[0] ?? (!battle && goal.kind !== 'retreat' ? goal.directTargets?.()?.[0] : null) ??
      (typeof guideY === 'number' && Number.isFinite(guideY)
        ? (nearRef && typeof nearRef.x === 'number' && Number.isFinite(nearRef.x) && typeof nearRef.z === 'number' && Number.isFinite(nearRef.z)
          ? { x: nearRef.x, y: guideY, z: nearRef.z }
          : { ...anchored, y: guideY })
        : null);
    const guideTarget = gRef ? moves.graph?.identify({ x: Math.floor(gRef.x), y: gRef.y, z: Math.floor(gRef.z) }) ?? null : null;
    const portalBudgetMs = Math.max(0, Math.min(2.5, wallEnd - now()));
    if (guideTarget && this.regions && typeof this.regions.indexLoadedSurface === 'function' && distance(anchored, guideTarget) >= 16) {
      this.regions.indexLoadedSurface(moves.terrain, anchored, guideTarget, clock, clock() + Math.min(1.5, portalBudgetMs));
    }
    const portal: RegionRouteHint | RegionWaypoint | null = guideTarget && this.regions
      ? (this.regions.routeHint
        ? this.regions.routeHint(anchored, guideTarget, clock, clock() + portalBudgetMs)
        : this.regions.hint(anchored, guideTarget, clock, clock() + portalBudgetMs))
      : null;
    const portalWaypoints: readonly RegionWaypoint[] = portal && 'waypoints' in portal && Array.isArray(portal.waypoints) && portal.waypoints.length
      ? portal.waypoints
      : portal?.from && portal?.to
        ? [{ from: portal.from, to: portal.to, kind: portal.kind }]
        : [];
    const waypointSuffixDist: number[] = new Array(portalWaypoints.length).fill(0);
    if (portalWaypoints.length && gRef) {
      let acc = distance(portalWaypoints[portalWaypoints.length - 1].to, gRef);
      for (let i = portalWaypoints.length - 1; i >= 0; i--) {
        const wp = portalWaypoints[i];
        const span = distance(wp.from, wp.to);
        waypointSuffixDist[i] = span + acc;
        if (i > 0) acc += span + distance(portalWaypoints[i - 1].to, wp.from);
      }
    }
    const pace = moves.sprintAvailable ? 1000 / 5.612 + 10 : 1000 / 4.317 + 35;
    const rock = spec.mode === 'wilderness' && (goal.selection === 'first' || goal.selection === 'work_local')
      ? estimateBuriedRockPace(moves, anchored, goal, gRef)
      : 0;
    const h = (p: PlannerEdgeLike): number => {
      const dy = gRef ? gRef.y - p.y : 0;
      let lb = Math.max(goal.lowerBound(p), goal.kind === 'surface' ? dy : 0);
      if (portalWaypoints.length && gRef) {
        const dGoal = distance(p, gRef);
        // Pick the earliest waypoint along the chain whose remaining distance to goal is strictly less than dGoal.
        let activeIdx = -1;
        for (let i = 0; i < portalWaypoints.length; i++) {
          if (waypointSuffixDist[i] + 1.5 < dGoal) {
            activeIdx = i;
            break;
          }
        }
        if (activeIdx >= 0) {
          const wp = portalWaypoints[activeIdx];
          const viaPortal = distance(p, wp.from) + waypointSuffixDist[activeIdx];
          lb = Math.max(lb, Math.min(viaPortal, lb + Math.min(4, Math.max(0, viaPortal - dGoal) * 0.25)));
        }
      }
      const grade = (dy > 0 ? 160 : 120) + rock;
      return (lb * (pace + rock) + Math.min(lb, Math.abs(dy)) * grade) * H_WEIGHT;
    };
    const notify = (status: string) => this.onSearch?.({ stage: STAGE, status, expanded: timing.expanded, searches: timing.searches });
    timing.searches++;
    notify('started');

    const failure = (reason: string, subCause?: string): PlanFailureOutcome => {
      const info = moves.failureInfo?.();
      return { kind: 'failure', reason, ...(subCause && { subCause }), ...(info?.[0] === reason && info[1]?.pos && { blocker: info[1].pos }) };
    };

    // Conservative Unreachable Early-Exit for fully loaded sealed point targets.
    if (
      !battle &&
      goal.kind === 'point' &&
      goal.point &&
      (goal.radius ?? 0) <= 1.5 &&
      moves.terrain &&
      typeof moves.terrain.at === 'function' &&
      typeof moves.terrain.surfaceAt === 'function'
    ) {
      const px = Math.floor(goal.point.x);
      const py = Math.floor(goal.point.y);
      const pz = Math.floor(goal.point.z);
      if (!terrainEdit) {
        const r = Math.ceil(goal.radius ?? 0) + 1;
        let allLoaded = true;
        let hasViable = Boolean(goal.match?.(anchored, moves.terrain)?.count > 0);
        if (!hasViable) {
          outer: for (let dx = -r; dx <= r; dx++) {
            for (let dy = -r; dy <= r; dy++) {
              for (let dz = -r; dz <= r; dz++) {
                const c = { x: px + dx, y: py + dy, z: pz + dz };
                const b = moves.terrain.at(c);
                if (!b || !b.loaded || b.fenced) {
                  allLoaded = false;
                  break outer;
                }
                const standable = moves.terrain.surfaceAt(c) !== null;
                const waterSwimmable = Boolean(spec.allowWater && b.isWaterVolume && moves.terrain.hasBodyClearance(c));
                const climbable = Boolean(b.isClimbable && moves.terrain.hasBodyClearance(c));
                const endClear = Boolean(
                  (standable || waterSwimmable || climbable || moves.terrain.hasBodyClearance(c)) &&
                  goal.isEnd?.(c, moves.terrain)
                );
                if (standable || waterSwimmable || climbable || endClear) {
                  hasViable = true;
                  break outer;
                }
              }
            }
          }
        }
        if (allLoaded && !hasViable) {
          const out = failure('no_path');
          notify('failure');
          return withPlanMeta(out, { stats: { offered: 0, admitted: 0, evicted: 0, expanded: 0, passes: 1 } });
        }
      } else if (spec.maxBreak > 0 && spec.maxBreak <= 2 && spec.maxPlace === 0) {
        const refCell = { x: px, y: py, z: pz };
        if (distance(anchored, refCell) >= spec.maxBreak + 2) {
          let allSolid = true;
          boxCheck: for (let dx = -1; dx <= 1; dx++) {
            for (let dy = -1; dy <= 1; dy++) {
              for (let dz = -1; dz <= 1; dz++) {
                const b = moves.terrain.at({ x: px + dx, y: py + dy, z: pz + dz });
                if (!b || !b.loaded || b.fenced || !b.isFullBlock || b.isAir || b.isWaterVolume) {
                  allSolid = false;
                  break boxCheck;
                }
              }
            }
          }
          if (allSolid && (goal.radius ?? 0) > 0.5) {
            outerRing: for (let dx = -2; dx <= 2; dx++) {
              for (let dy = -2; dy <= 2; dy++) {
                for (let dz = -2; dz <= 2; dz++) {
                  if (Math.max(Math.abs(dx), Math.abs(dy), Math.abs(dz)) < 2) continue;
                  const c = { x: px + dx, y: py + dy, z: pz + dz };
                  const b = moves.terrain.at(c);
                  if (!b || !b.loaded || b.fenced) {
                    allSolid = false;
                    break outerRing;
                  }
                  const hasClear = moves.terrain.surfaceAt(c) !== null || moves.terrain.hasBodyClearance(c);
                  if (hasClear && goal.isEnd?.(c, moves.terrain)) {
                    allSolid = false;
                    break outerRing;
                  }
                }
              }
            }
          }
          if (allSolid) {
            const out = failure('edit_budget');
            notify('failure');
            return withPlanMeta(out, { stats: { offered: 0, admitted: 0, evicted: 0, expanded: 0, passes: 1 } });
          }
        }
      }
    }

    const view = (p: PlannerEdgeLike) => moves.terrainFor?.(p) ?? moves.terrain;
    const startH = h(anchored);
    const work = goal.selection === 'work_local', workExtraMs = goal.workExtraMs ?? WORK_EXTRA_MS;
    type PlannerNode = AStarLabel<PlannerEdgeLike, string | number>;

    const runPass = async ({
      searchStart,
      passMoves,
      dominates,
      maxBucket,
      passWallEnd,
      passCpuEnd,
      allowPrefixPass,
    }: {
      searchStart: PlannerEdgeLike;
      passMoves: PlannerMovesLike;
      dominates: ((a: PlannerEdgeLike, b: PlannerEdgeLike) => boolean) | undefined;
      maxBucket: number;
      passWallEnd: number;
      passCpuEnd: number;
      allowPrefixPass: boolean;
    }) => {
      const frontierTracker = new BoundedFrontierTracker<PlannerNode>(16);
      const search = new AStar<PlannerEdgeLike, string | number>({
        start: searchStart,
        neighbors: (p) => passMoves.neighbors(p),
        heuristic: h,
        key: stanceBucket,
        dominates,
        maxBucket,
        onEvict: (k) => frontierTracker.remove(k),
        ...(portal && { tieBreak: (p) => distance(p, portal.from) }),
      });

      const passState: {
        best: { node: PlannerNode; match: PlannerMatch } | null;
        first: { at: number; cpu: number; g: number } | null;
        checking: { node: PlannerNode; ids: string[]; iter: Iterator<{ id: string } | null | undefined> } | null;
        portalNode: PlannerNode | null;
        outcome: PlanOutcome | null;
        witness: PrefixWitness | null;
        seekContinuation: boolean;
      } = {
        best: null,
        first: null,
        checking: null,
        portalNode: null,
        outcome: null,
        witness: null,
        seekContinuation: false,
      };
      const select = (exact: boolean): PlanGoalOutcome => ({
        kind: 'goal',
        path: searchPath(passState.best!.node),
        cost: passState.best!.node.g,
        match: passState.best!.match,
        exact,
      });
      const passFailure = (reason: string, subCause?: string): PlanFailureOutcome => {
        const info = passMoves.failureInfo?.();
        return { kind: 'failure', reason, ...(subCause && { subCause }), ...(info?.[0] === reason && info[1]?.pos && { blocker: info[1].pos }) };
      };
      const testStance = (node: PlannerNode, match: PlannerMatch, cpu: number) => {
        if (!match.count || (passState.best && (match.count < passState.best.match.count || (match.count === passState.best.match.count && node.g >= passState.best.node.g)))) return;
        if (isPillarEdge(node.data) && isPillarEdge(node.parent?.data)) {
          const outlet = passMoves.pillarOutlet(node.data);
          if (!outlet) return;
          node.data.outlet = outlet;
        }
        passState.first ??= { at: now(), cpu, g: node.g };
        if (work && node.g > passState.first.g + workExtraMs) return;
        passState.best = { node, match };
        if (goal.selection === 'first' || match.count >= upper) passState.outcome = select(true);
      };

      const bestSoFar: Array<PlannerNode | null> = new Array(BARITONE_COEFFICIENTS.length).fill(null);
      const bestSoFarScore = BARITONE_COEFFICIENTS.map((c) => c * startH);
      const recordBestSoFar = (node: PlannerNode) => {
        if (!node?.prefixable || !node.parent) return;
        if (startH > 0.1 && !(node.h < startH - 0.1)) return;
        for (let idx = 0; idx < BARITONE_COEFFICIENTS.length; idx++) {
          const score = node.g + BARITONE_COEFFICIENTS[idx] * node.h;
          if (score < bestSoFarScore[idx]) {
            bestSoFarScore[idx] = score;
            bestSoFar[idx] = node;
          }
        }
      };
      const consider = (node: PlannerNode) => {
        const { data: p, parent } = node;
        if (!parent) return;
        const cls = classifyPrefixEdge(p, passMoves.spec ?? spec);
        node.unwritten = (parent.unwritten ?? !parent.parent) && cls.dry;
        node.prefixable = (parent.prefixable ?? !parent.parent) && cls.prefixable;
        if (node.unwritten && portal && p.from && stanceBucket(p.from) === stanceBucket(portal.from) &&
            stanceBucket(p) === stanceBucket(portal.to)) passState.portalNode = node;
        recordBestSoFar(node);
        if (node.prefixable) frontierTracker.offer(node);
        else frontierTracker.remove(node.key);
      };
      const segment = (
        node: PlannerNode | null | undefined,
        w: PrefixWitness,
        next: PlannerEdgeLike | null = null,
        { allowSafePlace = false, allowClosedCut = false }: { allowSafePlace?: boolean; allowClosedCut?: boolean } = {}
      ) =>
        evaluatePrefixSegment<PlannerEdgeLike, PlannerNode>(node, w, {
          anchored,
          spec: passMoves.spec ?? spec,
          moves: passMoves,
          h,
          startH,
          next,
          allowSafePlace,
          allowClosedCut,
          battle,
          triedExit,
          searchPath,
        });

      const checked = (node: PlannerNode) => Boolean(
        node?.prefixable &&
        node.parent &&
        search.best.get(node.key) === node &&
        (search.open.indices.has(node.key) || search.active === node) &&
        !triedExit(node.data.from, node.data)
      );
      const portalCut = () => portal && passState.portalNode && search.best.get(passState.portalNode.key) === passState.portalNode
        ? segment(passState.portalNode, { kind: 'portal', portal: portal.kind })
        : null;
      const bestSoFarCut = ({ allowSafePlace = true, allowClosedCut = true, dryOnly = false }: { allowSafePlace?: boolean; allowClosedCut?: boolean; dryOnly?: boolean } = {}) => {
        for (let idx = 0; idx < BARITONE_COEFFICIENTS.length; idx++) {
          const cand = bestSoFar[idx];
          if (!cand || search.best.get(cand.key) !== cand) continue;
          const isClosed = search.closed.has(cand.key);
          // Reject already-expanded dry/safe closed nodes (cul-de-sac dead ends with small straight-line h).
          if (isClosed && (dryOnly || !terrainEdit || cand.unwritten)) continue;
          const targetNode = isClosed ? cand : (cand.parent?.parent ? cand.parent : cand);
          const nextEdge = targetNode === cand ? null : cand.data;
          if (!targetNode?.parent) continue;
          if (dryOnly && !targetNode.unwritten) continue;
          const cut = segment(
            targetNode,
            { kind: 'baritone_progress', coeff: BARITONE_COEFFICIENTS[idx] },
            nextEdge,
            { allowSafePlace, allowClosedCut }
          );
          const cutTail = cut?.path.at(-1);
          if (cut && cutTail && (!dryOnly || !cut.path.some(edgeHasEdit)) && (startH <= 0.1 || h(cutTail) < startH - 0.1)) return cut;
        }
        return null;
      };
      const entranceCut = (next: PlannerNode, onBudget = false) => {
        const targetNode = next.parent?.parent ? next.parent : next;
        const nextEdge = targetNode === next ? null : next.data;
        const cut = segment(targetNode, { kind: 'loaded_entrance' }, nextEdge, {
          allowSafePlace: onBudget,
          allowClosedCut: onBudget || targetNode === next,
        });
        if (!cut) return null;
        const hasEdits = cut.path.some(edgeHasEdit);
        if (!hasEdits && nextEdge && isDeadEndLeaf(passMoves.terrain, nextEdge, targetNode.data, passMoves.spec ?? spec)) {
          return null;
        }
        if (!onBudget && rock > 0 && h(next.data) >= startH) return null;
        return (cut.witness.kind === 'witnessed_cut' ||
          cut.witness.kind === 'witnessed_place' ||
          cut.witness.kind === 'witnessed_cut_place' ||
          onBudget ||
          !terrainEdit ||
          h(cut.path[0]) <= startH) ? cut : null;
      };
      const liveEntrance = (onBudget = false, allowCut = true) => {
        const directed = portalCut();
        if (directed) return directed;
        let options = frontierTracker.candidates(checked, search.active, { dryOnly: !onBudget && !allowCut });
        if (onBudget && options.length === 0 && search.open.items.length > 0) {
          let bestOpen: PlannerNode | null = null;
          for (let i = 0; i < search.open.items.length; i++) {
            const item = search.open.items[i];
            if (!checked(item)) continue;
            if (!bestOpen || item.h < bestOpen.h || (item.h === bestOpen.h && (item.g < bestOpen.g || (item.g === bestOpen.g && item.order < bestOpen.order)))) {
              bestOpen = item;
            }
          }
          if (bestOpen) options = [bestOpen];
        }
        if (onBudget) {
          const dryBaritone = bestSoFarCut({ allowSafePlace: false, allowClosedCut: false, dryOnly: true });
          if (dryBaritone) return dryBaritone;
          for (const next of options) {
            if (!next.parent?.parent || !next.parent.unwritten) continue;
            const cut = entranceCut(next, false);
            if (cut && !cut.path.some(edgeHasEdit)) return cut;
          }
          const baritone = bestSoFarCut({ allowSafePlace: true, allowClosedCut: true });
          if (baritone) return baritone;
        }
        if (!onBudget) {
          for (const next of options) {
            if (!next.parent?.parent || !next.parent.unwritten) continue;
            const cut = entranceCut(next, onBudget);
            if (cut && !cut.path.some(edgeHasEdit)) return cut;
          }
          if (!allowCut) return null;
        }
        for (const next of options) {
          if (!next.parent?.parent) continue;
          const cut = entranceCut(next, onBudget);
          if (cut) return cut;
        }
        for (const next of options) {
          if (next.parent?.parent) continue;
          const cut = entranceCut(next, onBudget);
          if (cut) return cut;
        }
        return null;
      };

      while (!passState.outcome) {
        if (stopped() || invalid()) { passState.outcome = { kind: stopped() ? 'discarded' : 'invalid' }; break; }
        if (now() < passWallEnd) this.guard();
        const at = clock();
        let elapsed = 0, curNow = now(), iterSteps = 0, forceClock = true;
        do {
          if (forceClock || iterSteps < 8 || (iterSteps & 7) === 0) {
            elapsed = clock() - at;
            curNow = now();
            forceClock = false;
          }
          iterSteps++;
          const cpu = timing.cpuMs + elapsed;
          if (curNow >= passWallEnd || cpu >= passCpuEnd || search.order >= MAX_LABELS) {
            passState.outcome = passState.best ? select(false) : passFailure(
              'search_budget',
              curNow >= this.deadlineMs ? 'trip_deadline' : curNow >= passWallEnd ? 'plan_wall' : cpu >= passCpuEnd ? 'plan_work' : 'label_limit'
            );
            break;
          }
          if (passState.first && work && (cpu - passState.first.cpu >= 80 || curNow - passState.first.at >= 120)) { passState.outcome = select(false); break; }
          if (passState.checking) {
            const { node, iter, ids } = passState.checking, { done, value } = iter.next();
            if (value) ids.push(value.id);
            if (done) { passState.checking = null; testStance(node, { ids, count: ids.length }, cpu); forceClock = true; }
          } else {
            const next = search.next();
            if (next.status === 'exhausted') { passState.outcome = passState.best ? select(true) : passFailure(passMoves.failure?.() ?? 'no_stance'); break; }
            if (next.status === 'working') {
              const node = next.offered;
              if (node && search.best.get(node.key) === node) {
                consider(node);
                if (this.regions && !skipRegionObserve && !node.data.changes?.size && node.data.from && !node.data.occupied) {
                  this.regions.observe(node.data.from, node.data);
                }
                if (passState.seekContinuation) {
                  const canCutNow = allowEditPrefix && (curNow - wallStart) >= primaryTimeoutMs;
                  const shouldBreak = (passState.portalNode === node && Boolean(portalCut())) ||
                    (checked(node) && (canCutNow
                      ? Boolean(entranceCut(node))
                      : Boolean(node.parent?.parent && node.parent.unwritten && (() => { const c = entranceCut(node, false); return Boolean(c && !c.path.some(edgeHasEdit)); })())));
                  if (shouldBreak) { forceClock = true; break; }
                }
              }
            } else {
              const { node } = next;
              frontierTracker.remove(node.key);
              timing.expanded++;
              forceClock = true;
              if (passState.first && work && node.f > passState.first.g + workExtraMs) { passState.outcome = select(false); break; }
              const t = view(node.data);
              if (goal.matchSteps) passState.checking = { node, ids: [], iter: goal.matchSteps(node.data, t) };
              else testStance(node, goal.match(node.data, t), cpu);
            }
          }
          if (forceClock || iterSteps <= 8 || (iterSteps & 7) === 0 || passState.outcome) {
            elapsed = clock() - at;
          }
        } while (!passState.outcome && elapsed < SLICE_MS);

        // Account all prefix evaluation inside the same slice timing so cpuMs is honest.
        const primaryHit = (now() - wallStart) >= primaryTimeoutMs;
        const ready = (timing.cpuMs + Math.max(0, clock() - at) - cpuStart >= spec.firstSegmentMs) &&
          (spec.firstSegmentMs < 20 || primaryHit || timing.expanded >= 64);
        if (!passState.outcome && !passState.best && allowPrefixPass && ready) {
          const cut = liveEntrance(false, allowEditPrefix && primaryHit) ?? (allowEditPrefix && primaryHit ? bestSoFarCut() : null);
          if (cut) {
            const { witness: w, ...leg } = cut;
            passState.outcome = { kind: 'prefix', ...leg };
            passState.witness = w;
          } else {
            passState.seekContinuation = true;
          }
        }

        elapsed = Math.max(0, clock() - at);
        timing.cpuMs += elapsed;
        timing.slices++;
        timing.maxSliceMs = Math.max(timing.maxSliceMs, elapsed);
        this.onSlice?.(elapsed);
        if (passState.first && work) {
          timing.refinementCpuMs = Math.max(timing.refinementCpuMs ?? 0, timing.cpuMs - passState.first.cpu);
          timing.refinementWallMs = Math.max(timing.refinementWallMs ?? 0, now() - passState.first.at);
        }
        if (!passState.outcome) await yieldTurn();
      }

      return {
        outcome: passState.outcome as PlanOutcome,
        witness: passState.witness,
        search,
        liveEntrance,
        segment,
        stats: { offered: search.offered, admitted: search.admitted, evicted: search.evicted, expanded: search.expanded },
      };
    };

    const useTwoPhase =
      spec.mode === 'wilderness' &&
      terrainEdit &&
      !battle &&
      rock === 0 &&
      spec.searchTimeoutMs >= 100 &&
      typeof moves.forkView === 'function' &&
      goal.selection !== 'max_coverage';

    let dryFallback: { outcome: PlanGoalOutcome; witness: PrefixWitness | null } | null = null;
    let totalOffered = 0, totalAdmitted = 0, totalEvicted = 0, totalExpanded = 0, passes = 0;

    if (useTwoPhase) {
      const dryBudgetMs = Math.min(180, Math.floor(spec.searchTimeoutMs * 0.35));
      const dryWallEnd = Math.min(wallEnd, wallStart + dryBudgetMs);
      const dryCpuEnd = cpuStart + dryBudgetMs;
      const drySpec: PlannerSpecLike = Object.freeze({ ...spec, maxBreak: 0, maxPlace: 0, allowBridge: false, allowPillar: false });
      const dryMoves = moves.forkView!({ spec: drySpec }) as PlannerMovesLike;
      const dryStart: PlannerEdgeLike = { ...anchored, remainingBreak: 0, remainingBlocks: 0 };
      const allowDryPrefix = Boolean(prefix && startH > 3500);
      passes++;
      const dryRes = await runPass({
        searchStart: dryStart,
        passMoves: dryMoves,
        dominates: undefined,
        maxBucket: 4,
        passWallEnd: dryWallEnd,
        passCpuEnd: dryCpuEnd,
        allowPrefixPass: allowDryPrefix,
      });
      totalOffered += dryRes.stats.offered;
      totalAdmitted += dryRes.stats.admitted;
      totalEvicted += dryRes.stats.evicted;
      totalExpanded += dryRes.stats.expanded;

      if (dryRes.outcome.kind === 'discarded' || dryRes.outcome.kind === 'invalid') {
        notify(dryRes.outcome.kind);
        return withPlanMeta(dryRes.outcome, {
          witness: dryRes.witness,
          stats: { offered: totalOffered, admitted: totalAdmitted, evicted: totalEvicted, expanded: totalExpanded, passes },
        });
      }
      if (dryRes.outcome.kind === 'prefix' && dryRes.outcome.path?.length >= 2) {
        timing.prefixes++;
        notify('prefix');
        return withPlanMeta(dryRes.outcome, {
          witness: dryRes.witness,
          stats: { offered: totalOffered, admitted: totalAdmitted, evicted: totalEvicted, expanded: totalExpanded, passes },
        });
      }
      if (dryRes.outcome.kind === 'goal' && (goal.selection !== 'work_local' || dryRes.outcome.exact)) {
        const straightBaselineMs = Math.max(1000, startH / H_WEIGHT);
        if (dryRes.outcome.cost <= straightBaselineMs * 2.8) {
          let outcome: PlanOutcome = dryRes.outcome;
          let witness: PrefixWitness | null = dryRes.witness;
          const path = dryRes.outcome.path;
          const firstEdit = path.findIndex(edgeHasEdit);
          const end = prefix && firstEdit >= EDIT_HORIZON ? Math.min(firstEdit, EDIT_HORIZON)
            : prefix && firstEdit < 0 ? Math.min(path.length, SEGMENT_EDGES) : path.length;
          if (end < path.length) {
            outcome = { kind: 'prefix', path: path.slice(0, end), cost: dryRes.outcome.cost, localHorizon: true };
            witness = { kind: 'proven_route' };
          } else {
            witness = { kind: 'proven_route', complete: true };
          }
          if (outcome.kind === 'prefix') timing.prefixes++;
          notify(outcome.kind);
          return withPlanMeta(outcome, {
            witness,
            stats: { offered: totalOffered, admitted: totalAdmitted, evicted: totalEvicted, expanded: totalExpanded, passes },
          });
        }
        dryFallback = { outcome: dryRes.outcome, witness: dryRes.witness };
      }
    }

    passes++;
    const mainRes = await runPass({
      searchStart: anchored,
      passMoves: moves,
      dominates: terrainEdit ? routeDominates : undefined,
      maxBucket: terrainEdit ? 2 : 4,
      passWallEnd: wallEnd,
      passCpuEnd: cpuEnd,
      allowPrefixPass: Boolean(prefix && !dryFallback),
    });
    totalOffered += mainRes.stats.offered;
    totalAdmitted += mainRes.stats.admitted;
    totalEvicted += mainRes.stats.evicted;
    totalExpanded += mainRes.stats.expanded;

    let outcome: PlanOutcome = mainRes.outcome;
    let witness: PrefixWitness | null = mainRes.witness;
    let usedDryFallback = false;
    if (dryFallback && outcome.kind !== 'discarded' && outcome.kind !== 'invalid') {
      if (outcome.kind !== 'goal' || outcome.cost > dryFallback.outcome.cost) {
        outcome = dryFallback.outcome;
        witness = dryFallback.witness;
        usedDryFallback = true;
      }
    }

    if (outcome.kind === 'goal') {
      const path = outcome.path;
      const firstEdit = path.findIndex(edgeHasEdit);
      const end = prefix && firstEdit >= EDIT_HORIZON ? Math.min(firstEdit, EDIT_HORIZON)
        : prefix && firstEdit < 0 ? Math.min(path.length, SEGMENT_EDGES) : path.length;
      if (end < path.length) {
        outcome = { kind: 'prefix', path: path.slice(0, end), cost: outcome.cost, localHorizon: true };
        witness = { kind: 'proven_route' };
      } else {
        witness = { kind: 'proven_route', complete: true };
      }
    } else if (outcome.kind === 'failure' && prefix && !usedDryFallback) {
      const evalStart = clock();
      const unseen = outcome.reason === 'unloaded' ? moves.failureInfo?.()?.[1]?.from : null;
      const cut = outcome.reason === 'search_budget' && outcome.subCause !== 'trip_deadline'
        ? mainRes.liveEntrance(true)
        : unseen
          ? mainRes.segment([...mainRes.search.closed.values()].find((n) => n.data === unseen), { kind: 'load_boundary' })
          : null;
      timing.cpuMs += Math.max(0, clock() - evalStart);
      if (cut) {
        const { witness: w, ...leg } = cut;
        outcome = { ...outcome, ...leg };
        witness = w;
      }
    }
    if (outcome.kind === 'prefix') timing.prefixes++;
    notify(outcome.kind);
    const stats: PlanStats = { offered: totalOffered, admitted: totalAdmitted, evicted: totalEvicted, expanded: totalExpanded, passes };
    return withPlanMeta(outcome, { witness, stats });
  }
}
