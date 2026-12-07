import { ContractError } from '../../contracts/index.js';
import type { MutationRecord } from '../action-txn.js';
import { EntityIndex, NavigationMovements, naturalScaffolds, navigationMiningTools, routeSpec, startMove, toolAdmits } from './movements.js';
import { JourneyExits, TripMemory, GlobalOscillationWatchdog, type Bounds6, type ServerBlockUpdate } from './stuck-watchdog.js';
import {
  Executor,
  NavigationStop,
  type ExecutorBlockLike,
  type ExecutorEdgeLike,
  type ExecutorHostLike,
  type ExecutorTerrainLike,
  type ExecutorVec3,
  type SnapshotPlanLike,
} from './executor.js';
import { GoalSet, Goals, navigationGoal, type CompiledNavGoal, type GoalSetSpec, type NavGoal } from './goals.js';
import { cell, key, offset, distance, pickupOffset, withinPickupBox } from './terrain.js';
import { stanceBucket, stanceCenter } from './stance-graph.js';
import { edit, eligibleContinuousDry, eligibleContinuousWater, elevationCorridor, footprintCorridor, groundCorridor, jumpCorridor, sweptBodyClear, waterCorridor } from './corridor.js';
import { STOP_XZ } from './work-geometry.js';
import { TripPlanner, type PlannerEdgeLike, type PlannerMovesLike, type PlannerResult, type PlannerSpecLike } from './planner.js';
import { scaffoldSupply } from './bridging.js';
import { isStableWaterExit, type LocoStance } from './locomotion.js';
import { MOVE_TIMEOUT_CONFIRM_GRACE_MS, resolvePendingWriteGraceMs } from './step-actions.js';
import { canAdvancePrefix, isAllowedPrefixEditWitness, type PrefixEdgeLike, type PrefixWitness } from './prefix-policy.js';
import type { CellPredicateFn, NavEdgeLike, NavGoalLike, RouteSpec, StancePos, Vec3Like } from './types.js';
import type { NavEdgeInstance } from './movements-host.js';

export interface EngineRouteInput {
  mode?: string;
  maxBreak?: number;
  maxPlace?: number;
  allowOpenDoors?: boolean;
  allowLongParkour?: boolean;
  allowParkour?: boolean;
  allowWater?: boolean;
  allowSprintJump?: boolean;
  maxDropDown?: number;
  searchTimeoutMs?: number;
  firstSegmentMs?: number;
  [key: string]: unknown;
}

export interface EngineContextLike {
  epoch?: number;
  dimension?: string;
  timeoutMs?: number;
  deadlineMs?: number;
  signal?: AbortSignal;
  softYieldSignal?: AbortSignal;
  getReflexPausedMs?: () => number;
  reflexPausedMs?: number;
  isReflexPaused?: () => boolean;
  stopGeneration?: number;
  shortStep?: boolean;
  walkSummary?: unknown;
  wait?: unknown;
  mutationRecord?: MutationRecord;
  guard?: () => void;
  markFirstInput?: () => void;
  recordPhase?: (name: string, ms: number) => void;
  onSearch?: (event: { stage: string; status: string; expanded: number; searches: number }) => void;
  onPlanningSlice?: (elapsedMs: number) => void;
  oscillation?: GlobalOscillationWatchdog;
  recentVisits?: Map<string, number>;
  [key: string]: unknown;
}

export interface EngineTerrainLike extends ExecutorTerrainLike {
  isNavBlockedFn?: CellPredicateFn | null;
  isWriteFencedFn?: CellPredicateFn | null;
  isCellUncertain?: CellPredicateFn | null;
  hasActiveNavFencesFn?: (() => boolean) | null;
  withFenceOverrides: (overrides: {
    isNavBlockedKey: CellPredicateFn;
    isWriteFencedKey: CellPredicateFn;
    hasActiveNavFences: () => boolean;
  }) => EngineTerrainLike;
  invalidatePos?: (pos: ExecutorVec3) => void;
  clearSubchunkCache?: () => void;
  invalidateColumn?: (cx: number, cz: number) => void;
}

export interface EngineHostLike extends ExecutorHostLike {
  terrain: EngineTerrainLike;
  memory?: TripMemory;
  verifier?: ExecutorHostLike['verifier'] & {
    isGeometryUncertain?: (k: string) => boolean;
    hasActiveNavFences?: () => boolean;
  };
  isCellUncertain?: (k: string) => boolean;
  isNavBlocked?: (k: string) => boolean;
  isWriteFenced?: (k: string) => boolean;
  excludedDrops?: () => readonly DropLike[];
  refreshScaffolds?: (ctx: unknown) => Promise<boolean>;
}

interface DropLike {
  pos?: ExecutorVec3;
  position?: ExecutorVec3;
  x?: number;
  y?: number;
  z?: number;
}

export interface EngineTiming {
  cpuMs: number;
  maxSliceMs: number;
  slices: number;
  searches: number;
  expanded: number;
  prefixes: number;
  refinementCpuMs: number;
  refinementWallMs: number;
  directAttempts: number;
  pathCostMs: number | null;
  elapsedMs: number;
  searchMs: number;
  execMs: number;
  totalMs: number;
  firstInputMs: number | null;
  firstSegmentMs?: number;
}

interface BudgetDiag {
  subCause?: string | null;
  offered?: number;
  admitted?: number;
  evicted?: number;
  expanded?: number;
}

interface EngineEdge extends ExecutorEdgeLike {
  from: LocoStance;
  signature?: string | number;
  requiredSupport?: { medium?: string };
  completionCondition?: string;
}

interface EnginePlan extends SnapshotPlanLike {
  kind: string;
  stage: string;
  reason?: string;
  subCause?: string;
  blocker?: ExecutorVec3;
  path?: EngineEdge[];
  cost?: number;
  match?: { ids: string[]; count: number };
  exact?: boolean;
  offered?: number;
  admitted?: number;
  evicted?: number;
  expanded?: number;
  goalKey?: string;
  arrivalKey?: string;
  material?: string;
  invRevision?: number;
  progressWitness?: PrefixWitness;
  safePlacePrefix?: boolean;
}

interface SuffixJob {
  stopped: boolean;
  anchor: LocoStance;
  anchorMedium: string;
  broken: number;
  placed: number;
  opened: number;
  expectedBroken: number;
  expectedPlaced: number;
  expectedOpened: number;
  miningProfileSig: string | null;
  virtualEdits?: Map<string, ExecutorBlockLike> | null;
  plannedCells?: Set<string> | null;
  targets: ExecutorVec3[] | null;
  promise: Promise<{ value?: EnginePlan; error?: unknown }>;
  result?: { value?: EnginePlan; error?: unknown };
}

interface ExecutionFailure {
  reason: string;
  edge: EngineEdge;
  from: LocoStance | null;
  departure: ExecutorVec3 | null;
  index: number;
}

interface EngineErrLike {
  code?: string;
  reason?: string;
  details?: { dispatch?: string; reason?: string };
}

function asEngineErr(err: unknown): EngineErrLike {
  return err && typeof err === 'object' ? (err as EngineErrLike) : {};
}

const edgeHasEdit = (e: PrefixEdgeLike | EngineEdge | null | undefined) =>
  Boolean(e && (edit({ ...e } as NavEdgeLike) || e.bridge || e.foothold));
const isSuffixEligiblePrefix = (plan: EnginePlan | null | undefined) =>
  Boolean(plan?.kind === 'prefix' && plan.path?.length && !plan.path.some((e) => Boolean(e.bridge)));
const safeSubCause = (s: string | null | undefined): string | null => (s && s !== 'changed' ? s : null);
function edgeCorridorBounds(from: ExecutorVec3, to: { x: number; y: number; z: number; parkour?: { bounds?: Bounds6 } }): Bounds6 {
  if (to.parkour?.bounds) return to.parkour.bounds;
  return [
    Math.min(from.x, to.x) - 1, Math.floor(Math.min(from.y, to.y)) - 1, Math.min(from.z, to.z) - 1,
    Math.max(from.x, to.x) + 1, Math.floor(Math.max(from.y, to.y)) + 3, Math.max(from.z, to.z) + 1,
  ];
}
const transient = new Set(['stuck', 'changed', 'blocked_entity', 'no_pose', 'correction', 'hazard_transition', 'recenter_failed']);
const retryByReason: Record<string, string> = {
  needs_tool: 'inventory_change', missing_scaffold: 'inventory_change', unloaded: 'chunk_load',
  changed: 'world_change', unsafe_edit: 'world_change', zone_denied: 'authorization_change', no_stance: 'world_change',
  no_path: 'world_change', no_pose: 'pose_change', correction: 'pose_change', blocked_entity: 'entity_move',
  target_gone: 'target_change', search_budget: 'new_budget', edit_budget: 'new_budget',
  move_timeout: 'new_budget',
  unconfirmed_edit: 'authoritative_receipt', write_fence: 'authoritative_receipt',
};

function directAim(
  ex: Executor,
  goal: CompiledNavGoal,
  stance: LocoStance,
  { fine = false, avoidDrops = [] }: { fine?: boolean; avoidDrops?: readonly DropLike[] } = {}
): (LocoStance & { aim: ExecutorVec3; stopXz: number; motion: string; medium: string }) | null {
  if (ex.host.advanceVoxel || goal.allowsEdge) return null;
  const p = ex.pose()!, feet = { ...p, y: stance.y }, t = ex.t.cached();
  if (Math.abs(p.y - stance.y) > 0.08 || ex.bot.entity.onGround === false) return null;
  const entity = ex.bot.entity, pose = { width: entity.width ?? 0.6, height: entity.height ?? 1.8 };
  const goals = [...(goal.directTargets?.() ?? [])].sort((a, b) => distance(p, a) - distance(p, b)).slice(0, 4);
  const samples: ExecutorVec3[] = [];
  if (fine) {
    const target = goal.finishPoint?.(stance) ?? goal.point;
    if (target) {
      const targetPt = { ...target, y: stance.y };
      samples.push(targetPt, { x: (feet.x + targetPt.x) / 2, y: stance.y, z: (feet.z + targetPt.z) / 2 });
      if ((goal.radius ?? 0) > 0) {
        const bounded = (n: number, k: 'x' | 'z') => Math.max(stance[k] + 0.32, Math.min(stance[k] + 0.68, n));
        samples.push({ x: bounded(target.x, 'x'), y: stance.y, z: bounded(target.z, 'z') });
      }
    }
    if (goal.kind === 'pickup') {
      for (const q of goals) {
        samples.push({
          x: Math.max(stance.x + 0.3, Math.min(stance.x + 0.7, q.x)),
          y: stance.y,
          z: Math.max(stance.z + 0.3, Math.min(stance.z + 0.7, q.z)),
        });
      }
    }
    samples.push(stanceCenter(stance));
  } else {
    for (const q of goals) {
      const dx = q.x - p.x, dz = q.z - p.z;
      if (goal.kind === 'pickup') {
        // Aim just inside the nearest side/corner of the pickup envelope.
        const [x, y, z] = pickupOffset(p, q, pose.width, pose.height);
        if (!y && Math.hypot(x, z) <= 3) {
          const aim = offset(feet, x + 0.09 * Math.sign(x), 0, z + 0.09 * Math.sign(z));
          if (withinPickupBox(aim, q, pose.width, pose.height)) samples.push(aim);
        }
        const clamped = {
          x: Math.max(stance.x + 0.3, Math.min(stance.x + 0.7, q.x)),
          y: stance.y,
          z: Math.max(stance.z + 0.3, Math.min(stance.z + 0.7, q.z)),
        };
        if (withinPickupBox(clamped, q, pose.width, pose.height)) samples.push(clamped);
        if (y || Math.hypot(x, z) > 3) continue;
      }
      if (goal.kind === 'engage' && distance(p, q) > 6) continue;
      const heading = Math.atan2(dz, dx) + (goal.kind === 'retreat' ? Math.PI : 0);
      for (const turn of goal.kind === 'pickup' ? [0] : [0, 0.65, -0.65, 1.25, -1.25, Math.PI])
        for (const length of [0.45, 0.9, 1.45, 2, 2.45, 2.95])
          samples.push(offset(feet, Math.cos(heading + turn) * length, 0, Math.sin(heading + turn) * length));
    }
  }
  const entersAvoidDrop = (aim: ExecutorVec3) => {
    if (!avoidDrops?.length) return false;
    const mid = { x: (feet.x + aim.x) / 2, y: (feet.y + aim.y) / 2, z: (feet.z + aim.z) / 2 };
    for (const drop of avoidDrops) {
      const dp = drop?.pos ?? drop?.position ?? drop;
      if (!dp || typeof dp.x !== 'number' || !Number.isFinite(dp.x) || typeof dp.y !== 'number' || !Number.isFinite(dp.y) || typeof dp.z !== 'number' || !Number.isFinite(dp.z)) continue;
      const dropVec: ExecutorVec3 = { x: dp.x, y: dp.y, z: dp.z };
      if (goal.kind === 'pickup' && goals.some((g) => distance(dropVec, g) <= 0.25)) continue;
      const fromIn = withinPickupBox(feet, dropVec), toIn = withinPickupBox(aim, dropVec), midIn = withinPickupBox(mid, dropVec);
      if ((!fromIn && (toIn || midIn)) || (fromIn && (toIn || midIn) && distance(aim, dropVec) < distance(feet, dropVec) - 1e-6))
        return true;
    }
    return false;
  };
  const index = ex.entities();
  const useFootprint = fine || goal.kind === 'point';
  const needCover = goal.kind === 'retreat' && goal.prefersCover?.();
  const flatAreaFn = typeof goal.constraints?.flatArea === 'function'
    ? (goal.constraints.flatArea as (p: ExecutorVec3) => boolean)
    : null;
  for (const aim of samples.sort((a, b) => distance(feet, a) - distance(feet, b))) {
    const at = { ...cell(aim), y: stance.y }, surface = t.surfaceAt(at);
    if (distance(feet, aim) < 0.025 || distance(feet, aim) > 3.001 ||
        surface === null || Math.abs(surface - stance.y) > 1e-4 ||
        (flatAreaFn && !flatAreaFn(aim)) ||
        entersAvoidDrop(aim) ||
        (needCover && !goal.isOccluded?.(aim, t)) ||
        !goal.liveIds({ ...entity, position: aim }, at, t).length ||
        !(useFootprint ? footprintCorridor(t, feet, aim, pose) : groundCorridor(t, feet, aim, pose)) ||
        index.blocksSweep(feet, aim, pose.width, pose.height)) continue;
    const minStop = goal.finishPoint && (goal.range ?? 0) > 0 ? Math.min(STOP_XZ, Math.max(0.025, (goal.range ?? 0) * 0.45))
      : (goal.radius ?? 0) > 0 ? Math.min(STOP_XZ, Math.max(0.08, (goal.radius ?? 0) * 0.45)) : 0.08;
    return { ...at, y: stance.y, aim, stopXz: minStop, motion: 'walk', medium: 'ground' };
  }
  return null;
}

function tripTiming(): EngineTiming {
  return {
    cpuMs: 0, maxSliceMs: 0, slices: 0, searches: 0, expanded: 0, prefixes: 0,
    refinementCpuMs: 0, refinementWallMs: 0, directAttempts: 0, pathCostMs: null, elapsedMs: 0,
    searchMs: 0, execMs: 0, totalMs: 0, firstInputMs: null,
  };
}

export class NavigationEngine {
  host: EngineHostLike;
  memory: TripMemory;
  constructor(host: EngineHostLike) { this.host = host; this.memory = host.memory ?? new TripMemory(); }
  run(goal: NavGoal | GoalSet | GoalSetSpec, input?: string | EngineRouteInput, ctx?: EngineContextLike): ReturnType<NavigationEngine['navigate']>;
  run(goal: unknown, input?: unknown, ctx?: EngineContextLike): ReturnType<NavigationEngine['navigate']>;
  run(goal: NavGoal | GoalSet | GoalSetSpec | unknown, input: string | EngineRouteInput | unknown = {}, ctx: EngineContextLike = {}) {
    const normInput: string | EngineRouteInput = typeof input === 'string'
      ? input
      : (input && typeof input === 'object' ? (input as EngineRouteInput) : {});
    return this.navigate(goal as NavGoal | GoalSet | GoalSetSpec, normInput, ctx, false);
  }
  // Probe is advisory: it never acquires controls or advances pos/frontier.
  probe(goalSet: NavGoal | GoalSet | GoalSetSpec, input: string | EngineRouteInput = {}, ctx: EngineContextLike = {}) {
    return this.navigate(goalSet, input, ctx, true);
  }
  // Combat and construction can ask for one local move without another
  // controller or lease. A foothold is still quoted and confirmed by Executor.
  shortStep(goal: NavGoal | GoalSet | GoalSetSpec, input: EngineRouteInput = {}, ctx: EngineContextLike = {}) {
    const pos = this.host.bot.entity.position;
    return this.run(Goals.withLeash(goal, { pos, radius: 3 }), {
      ...input, mode: 'safe', maxBreak: 0,
      maxPlace: input.maxPlace ?? 0, allowOpenDoors: false, allowLongParkour: false,
    }, { ...ctx, shortStep: true });
  }

  async navigate(value: NavGoal | GoalSet | GoalSetSpec, input: string | EngineRouteInput, ctx: EngineContextLike, probe: boolean) {
    const { bot, body, blockPolicy, worldProfile, verifier } = this.host, memory = this.memory;
    const epoch = ctx.epoch ?? body.epoch, dimension = this.host.dimension();
    if (!probe) memory.scope(epoch, dimension);
    const base = this.host.terrain;
    const isNavBlockedKey = (k: string, c?: Vec3Like) => {
      if (memory.epoch === epoch && memory.dimension === dimension && memory.pendingDoors.has(k)) return true;
      if (typeof base.isNavBlockedFn === 'function') return Boolean(base.isNavBlockedFn(k, c));
      if (typeof verifier?.isGeometryUncertain === 'function') {
        if (verifier.isGeometryUncertain(k) || verifier.uncertainCells?.has(k)) return true;
        return Boolean(!verifier.isWriteLocked?.(k) && base.isCellUncertain?.(k, c));
      }
      if (verifier?.uncertainCells?.has(k)) return true;
      return Boolean(base.isCellUncertain?.(k, c));
    };
    const isWriteFencedKey = (k: string, c?: Vec3Like) => {
      if (memory.epoch === epoch && memory.dimension === dimension && memory.pendingDoors.has(k)) return true;
      if (typeof base.isWriteFencedFn === 'function' && base.isWriteFencedFn(k, c)) return true;
      if (typeof verifier?.isWriteLocked === 'function' && verifier.isWriteLocked(k)) return true;
      if (verifier?.uncertainCells?.has(k)) return true;
      return Boolean(typeof base.isWriteFencedFn !== 'function' && base.isCellUncertain?.(k, c));
    };
    const hasActiveNavFences = () => {
      if (memory.epoch === epoch && memory.dimension === dimension && memory.pendingDoors.size > 0) return true;
      if (typeof base.hasActiveNavFencesFn === 'function') {
        if (base.hasActiveNavFencesFn()) return true;
        if (typeof base.isNavBlockedFn === 'function') return false;
      } else if (typeof base.isNavBlockedFn === 'function' || typeof base.isCellUncertain === 'function') {
        return true;
      }
      if (typeof verifier?.hasActiveNavFences === 'function') {
        if (verifier.hasActiveNavFences()) return true;
      } else if (typeof verifier?.isGeometryUncertain === 'function' || (verifier?.uncertainCells?.size ?? 0) > 0) {
        return true;
      }
      return false;
    };
    const terrain = base.withFenceOverrides({ isNavBlockedKey, isWriteFencedKey, hasActiveNavFences });
    const opts: EngineRouteInput = typeof input === 'string' ? { mode: input } : input;
    const rawRoute = 'route' in value ? value.route : undefined;
    const route: EngineRouteInput | undefined = typeof rawRoute === 'string'
      ? { mode: rawRoute }
      : (rawRoute && typeof rawRoute === 'object' ? (rawRoute as EngineRouteInput) : undefined);
    const goal = navigationGoal(value, terrain), edits = { broken: 0, placed: 0, opened: 0 }, timing = tripTiming();
    const flatArea = typeof goal.constraints?.flatArea === 'function'
      ? (goal.constraints.flatArea as (p: ExecutorVec3) => boolean)
      : undefined;
    const checkPickupPath = typeof goal.constraints?.checkPickupPath === 'function'
      ? (goal.constraints.checkPickupPath as (path: readonly EngineEdge[], moves: unknown) => string | null | undefined)
      : undefined;
    const mergedRoute: EngineRouteInput = { ...route, ...opts };
    const pickupSafe = goal.kind === 'pickup' && mergedRoute.mode !== 'wilderness';
    const spec = routeSpec({
      ...mergedRoute,
      ...(pickupSafe && { mode: 'safe', maxBreak: 0, maxPlace: 0, allowOpenDoors: false }),
      ...(flatArea && { allowWater: false, maxDropDown: 0, allowSprintJump: false }),
      ...((flatArea || this.host.advanceVoxel || !bot.physics?.simulatePlayer) &&
        { allowParkour: false, allowLongParkour: false }),
    });
    const eligible = (edge: EngineEdge) => !edgeHasEdit(edge) && eligibleContinuousDry({ ...edge } as NavEdgeLike, spec.maxDropDown);
    const eligibleWater = (edge: EngineEdge) => !edgeHasEdit(edge) && eligibleContinuousWater({ ...edge } as NavEdgeLike) && edge.y === edge.from.y && edge.motion === 'swim_horiz';
    const flatEdge = (edge: EngineEdge, t: EngineTerrainLike) =>
      eligible(edge) && edge.y === edge.from.y && Boolean(flatArea?.(stanceCenter(edge))) &&
      groundCorridor(t, stanceCenter(edge.from), stanceCenter(edge));
    const permittedEdge = (edge: EngineEdge, t: EngineTerrainLike) => (!flatArea || flatEdge(edge, t)) && (!goal.allowsEdge || goal.allowsEdge(edge));
    const host: EngineHostLike = { ...this.host, terrain, memory };
    const now = host.now ?? (() => performance.now()), started = now(), planningStarted = performance.now();
    const baseEnd = Math.min(started + (ctx.timeoutMs ?? 30000), ctx.deadlineMs ?? Infinity);
    const initialExternalPaused = typeof ctx.getReflexPausedMs === 'function'
      ? ctx.getReflexPausedMs()
      : (typeof ctx.reflexPausedMs === 'number' && Number.isFinite(ctx.reflexPausedMs) ? Math.max(0, ctx.reflexPausedMs) : 0);
    let localPausedMs = 0;
    let pauseStartAt: number | null = null;
    const onReflexPause = () => { if (pauseStartAt === null) pauseStartAt = now(); };
    const onReflexResume = () => {
      if (pauseStartAt !== null) {
        localPausedMs += Math.max(0, now() - pauseStartAt);
        pauseStartAt = null;
      }
    };
    const totalReflexPausedMs = (): number => {
      const ext = typeof ctx.getReflexPausedMs === 'function'
        ? Math.max(0, ctx.getReflexPausedMs() - initialExternalPaused)
        : (typeof ctx.reflexPausedMs === 'number' && Number.isFinite(ctx.reflexPausedMs)
          ? Math.max(0, ctx.reflexPausedMs - initialExternalPaused)
          : 0);
      const active = pauseStartAt !== null ? Math.max(0, now() - pauseStartAt) : 0;
      return localPausedMs + active + ext;
    };
    const effectiveEnd = () => (Number.isFinite(baseEnd) ? baseEnd + totalReflexPausedMs() : Infinity);
    const end = baseEnd;
    const deadline = new AbortController();
    const signal = ctx.signal ? AbortSignal.any([ctx.signal, deadline.signal]) : deadline.signal;
    let ex: Executor | null = null;
    const expired = () => deadline.signal.aborted || (ex?.pendingWrite
      ? resolvePendingWriteGraceMs(ex, now(), MOVE_TIMEOUT_CONFIRM_GRACE_MS) <= 0
      : !ctx.isReflexPaused?.() && now() >= effectiveEnd());
    const bodyStopGen = () => (body as { stopGeneration?: number }).stopGeneration;
    const guard = (deadlineReason = 'move_timeout') => {
      if (ctx.signal?.aborted || (ctx.softYieldSignal?.aborted && !ex?.pendingWrite) ||
          epoch !== body.epoch || host.dimension() !== dimension ||
          (ctx.stopGeneration !== undefined && bodyStopGen() !== undefined && ctx.stopGeneration !== bodyStopGen()))
        throw new NavigationStop('interrupted');
      if (expired()) throw new NavigationStop(deadlineReason);
      ctx.guard?.();
      if (goal.valid && !goal.valid()) throw new NavigationStop('target_gone');
    };
    ex = new Executor(host, spec, {
      ...ctx, epoch, dimension, guard, goal, deadlineMs: end, signal,
      markFirstInput: () => {
        timing.firstInputMs ??= Math.max(0, now() - started);
        ctx.markFirstInput?.();
      },
      onPlaceConfirm: (ms: number) => { memory.recordPlaceConfirm(ms); ctx.recordPhase?.('place_confirm_ms', ms); },
    }, edits);
    const scopedMemory = memory.epoch === epoch && memory.dimension === dimension ? memory : null;
    const regions = scopedMemory?.regions;
    const planner = new TripPlanner({
      spec, timing, now, guard: () => guard('search_budget'), deadlineMs: end, onSearch: ctx.onSearch, onSlice: ctx.onPlanningSlice,
      regions: probe ? null : regions,
    });
    // Background planning can overlap movement. Count its wall time only
    // when the foreground actually waits for that plan.
    const awaitPlan = async <T>(planFn: () => Promise<T>): Promise<T> => {
      const at = now();
      try { return await planFn(); }
      finally { timing.searchMs += Math.max(0, now() - at); }
    };
    const position = (p: ExecutorVec3): ExecutorVec3 => ({ x: p.x, y: p.y, z: p.z });
    let stage = 'P0', frontier: ExecutorVec3 | null = null;
    let selected: { id: string; stance: ExecutorVec3 | null } | null = null;
    let coveredIds: string[] = [], blocker: ExecutorVec3 | undefined;
    const asyncState: {
      background: SuffixJob | null;
      lastBudgetInfo: BudgetDiag | null;
      lastPlanStats: BudgetDiag | null;
    } = { background: null, lastBudgetInfo: null, lastPlanStats: null };
    let coverTried = false;
    const startPos = bot.entity?.position ? ex.pose() : null;
    let observed = startPos ? { ...startPos } : null;
    let lastReason: string | null = null, exact = false;
    const recoveredCells = new Set<string>();
    let noProgressBudgetRounds = 0;
    let lastBudgetProgressPose = startPos ? { ...startPos } : null;
    let lastBudgetProgressEdits = 0;
    const triedExits = new JourneyExits((seq, bounds) => ex!.corridorChanged(seq, bounds));
    const correctedExits = new Map<string, number>();
    const recentVisits = ctx.recentVisits ?? new Map<string, number>();
    const noteVisit = (pos: ExecutorVec3 | null | undefined) => {
      if (probe || !pos) return;
      const vk = `${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`;
      const prev = recentVisits.get(vk) ?? 0;
      if (prev > 0) recentVisits.delete(vk);
      else if (recentVisits.size >= 48) {
        const oldest = recentVisits.keys().next().value;
        if (oldest !== undefined) recentVisits.delete(oldest);
      }
      recentVisits.set(vk, Math.min(6, prev + 1));
    };
    let rejectedOrigin: { stance: string | number; seq: number; bounds: Bounds6; targets: ExecutorVec3[] | null } | null = null;
    const live = (p: LocoStance) => goal.liveIds(bot.entity, p, terrain);
    const verifiedSegment = () => {
      if (timing.firstSegmentMs === undefined) timing.firstSegmentMs = performance.now() - planningStarted;
    };
    const result = (reached: boolean, reason: string | null = null, code: string | null = reason, extraDiag: BudgetDiag | null = null) => {
      const pos = bot.entity?.position ? ex!.pose() : observed, pendingWrite = ex!.pendingWrite;
      const pending = Boolean(pendingWrite);
      if (pending) { reached = false; if (reason !== 'move_timeout') reason = code = 'unconfirmed_edit'; }
      timing.elapsedMs = Math.max(0, now() - started);
      timing.totalMs = timing.elapsedMs;
      timing.execMs = Math.max(0, timing.totalMs - timing.searchMs);
      if (!probe && pos) {
        ctx.mutationRecord?.recordObservedPose?.(pos);
        ctx.mutationRecord?.recordEdits?.(edits);
      }
      const movedDist = (pos && startPos) ? distance(pos, startPos) : 0;
      const zeroEdits = edits.broken === 0 && edits.placed === 0 && edits.opened === 0;
      const untouched = !pending && reason !== 'unconfirmed_edit' && zeroEdits && movedDist < 0.15;
      const dryInterrupted = !pending && reason === 'interrupted' && zeroEdits;
      const effects = pending || reason === 'unconfirmed_edit' ? 'unknown'
        : (reached || untouched || dryInterrupted) ? 'confirmed' : 'partial';
      const diagStats = reason === 'search_budget' ? (extraDiag ?? asyncState.lastBudgetInfo ?? asyncState.lastPlanStats) : null;
      const offered = diagStats?.offered, admitted = diagStats?.admitted, evicted = diagStats?.evicted, expanded = diagStats?.expanded;
      return {
        reached, partial: !reached, effects, dispatched: ex!.inputsSent > 0,
        basis: 'observed_pose', pos, frontier: frontier ?? pos,
        distance: pos ? (goal.distanceTo?.(pos) ?? (goal.point ? distance(pos, goal.point) : goal.heuristic(pos))) : null,
        edits, ...(ex!.confirmedBridgeCells && { confirmedBridgeCells: ex!.confirmedBridgeCells }), reason, stage,
        diagnosis: {
          code: code ?? 'arrived', ...(blocker && { blocker }),
          ...(!reached && lastReason && lastReason !== reason && { transientReason: lastReason }),
          ...(reason === 'search_budget' && {
            subCause: safeSubCause(extraDiag?.subCause ?? asyncState.lastBudgetInfo?.subCause) ?? 'round_limit',
            ...(typeof offered === 'number' && Number.isFinite(offered) && { offered }),
            ...(typeof admitted === 'number' && Number.isFinite(admitted) && { admitted }),
            ...(typeof evicted === 'number' && Number.isFinite(evicted) && { evicted }),
            ...(typeof expanded === 'number' && Number.isFinite(expanded) && { expanded }),
          }),
          exactCoverage: exact && (reached || probe),
        },
        retryOn: reason ? (retryByReason[reason] ?? null) : null, selected, coveredIds: reached || probe ? coveredIds : [], pendingWrite, timing,
      };
    };
    const arrive = (stance: LocoStance) => {
      const ids = live(stance);
      if (!ids.length) return false;
      coveredIds = ids; selected = { id: ids[0], stance: position(stance) };
      return true;
    };
    let invRevision = 0;
    const computeMiningProfileSig = (): string | null => {
      const snap = host.toolSnapshot?.() ?? body.toolSnapshot?.();
      if (!snap || !Array.isArray(snap.usableTools)) return null;
      const toolsSig = snap.usableTools
        .map((u) => {
          const rem = typeof u.remaining === 'number'
            ? u.remaining
            : (typeof u.maxDurability === 'number' && typeof u.durabilityUsed === 'number' ? u.maxDurability - u.durabilityUsed : null);
          const bucket = rem == null ? 'u' : rem <= Math.max(2, spec.maxBreak) + 2 ? String(rem) : 'ok';
          const ench = Array.isArray(u.enchants)
            ? u.enchants.map((e) => `${e.name ?? e.id ?? ''}:${e.lvl ?? e.level ?? 0}`).join(',')
            : '';
          return `${u.slot ?? ''}:${u.name ?? u.itemId ?? ''}:${bucket}:${ench}`;
        })
        .join('|');
      const helmet = bot.inventory?.slots?.[5] as { name?: string; enchants?: readonly { name?: string; id?: string | number; lvl?: number; level?: number }[] } | null | undefined;
      const helmetEnch = Array.isArray(helmet?.enchants)
        ? helmet.enchants.map((e) => `${e.name ?? e.id ?? ''}:${e.lvl ?? e.level ?? 0}`).join(',')
        : '';
      const helmetSig = helmet ? `${helmet.name ?? ''}:${helmetEnch}` : '';
      const fx = (bot.entity?.effects ?? {}) as Record<number | string, { amplifier?: number } | number | boolean | null | undefined>;
      const fxVal = (id: number) => {
        const entry = fx[id];
        if (!entry) return '';
        if (typeof entry === 'object' && 'amplifier' in entry) return String(entry.amplifier ?? 0);
        return '1';
      };
      const fxSig = `h${fxVal(3)}:f${fxVal(4)}`;
      return `${toolsSig}#${helmetSig}#${fxSig}`;
    };
    const computeEditStockSig = (miningSig: string | null): string | null => {
      if ((spec.maxBreak > 0 && miningSig === null) || (spec.maxPlace > 0 && typeof body.authoritativeCount !== 'function')) return null;
      const scaffSig = spec.maxPlace > 0 && typeof body.authoritativeCount === 'function'
        ? naturalScaffolds.map((n) => `${n}:${body.authoritativeCount!(n)}`).join(',')
        : '';
      return `${miningSig ?? ''}|${scaffSig}`;
    };
    let lastMiningProfileSig = computeMiningProfileSig();
    let lastEditStockSig = computeEditStockSig(lastMiningProfileSig);
    const onInventory = (raw: unknown) => {
      const p = raw && typeof raw === 'object' ? (raw as { epoch?: number }) : null;
      if (p?.epoch != null && p.epoch !== epoch) return;
      const nextMiningSig = computeMiningProfileSig();
      if (nextMiningSig === null || nextMiningSig !== lastMiningProfileSig) {
        lastMiningProfileSig = nextMiningSig;
        memory.invalidateMiningCache?.();
      }
      const nextStockSig = computeEditStockSig(nextMiningSig);
      if (!ex!.pendingWrite && (nextStockSig === null || nextStockSig !== lastEditStockSig)) {
        lastEditStockSig = nextStockSig;
        invRevision++;
      } else if (nextStockSig !== null) {
        lastEditStockSig = nextStockSig;
      }
    };
    const update = (raw: unknown) => {
      if (!raw || typeof raw !== 'object') return;
      const p = raw as ServerBlockUpdate;
      if (p.epoch !== epoch || (p.dimension !== undefined && p.dimension !== dimension) || host.dimension() !== dimension) return;
      if (p.pos) {
        base.invalidatePos?.(p.pos);
        terrain.invalidatePos?.(p.pos);
      }
      if (ex!.serverBlock(p) && p.pos) triedExits.edited(p.pos);
      if (!probe && p.pos) memory.serverBlock(p);
    };
    const chunk = (raw: unknown, load = false) => {
      const p = raw && typeof raw === 'object' && 'x' in raw && 'z' in raw ? (raw as ExecutorVec3) : null;
      ex!.invalidate(p, true, load);
      if (!p) {
        base.clearSubchunkCache?.();
        terrain.clearSubchunkCache?.();
      } else {
        const cx = Math.floor(p.x / 16), cz = Math.floor(p.z / 16);
        base.invalidateColumn?.(cx, cz);
        terrain.invalidateColumn?.(cx, cz);
      }
      if (probe) return;
      if (!p) { memory.edges.clear(); regions?.clear(); return; }
      regions?.invalidate(p);
      const cx = Math.floor(p.x / 16), cz = Math.floor(p.z / 16);
      for (const [k, { from, to, bounds }] of memory.edges) {
        const x0 = bounds?.[0] ?? Math.min(from.x, to.x) - 1, x1 = bounds?.[3] ?? Math.max(from.x, to.x) + 2;
        const z0 = bounds?.[2] ?? Math.min(from.z, to.z) - 1, z1 = bounds?.[5] ?? Math.max(from.z, to.z) + 2;
        if (cx >= Math.floor(x0 / 16) && cx <= Math.floor(x1 / 16) && cz >= Math.floor(z0 / 16) && cz <= Math.floor(z1 / 16)) {
          memory.edges.delete(k);
        }
      }
    };
    const onChunkLoad = (p: unknown) => chunk(p, true), onChunkUnload = (p: unknown) => chunk(p, false);
    const pull = () => (probe ? ex!.invalidate(null) : ex!.correct());
    const entity = () => ex!.entityChanged();
    body.on?.('serverBlock', update);
    body.on?.('serverInventory', onInventory);
    body.on?.('reflexPause', onReflexPause);
    body.on?.('reflexResume', onReflexResume);
    bot.on('forcedMove', pull);
    bot.on('chunkColumnLoad', onChunkLoad); bot.on('chunkColumnUnload', onChunkUnload);
    for (const e of ['entityMoved', 'entitySpawn', 'entityGone']) bot.on(e, entity);

    const buildMoves = (
      view: EngineTerrainLike,
      target: NavGoal,
      stance: LocoStance,
      moveSpec: RouteSpec = spec,
      hasBreakBudget = moveSpec.maxBreak > edits.broken,
      hasPlaceBudget = moveSpec.maxPlace > edits.placed,
      goalKey?: string
    ) => {
      const supply = hasPlaceBudget ? naturalScaffolds
        .map((name) => ({ name, count: body.authoritativeCount?.(name) ?? 0 })).filter((s) => s.count > 0) : [];
      const material = (supply.find((s) => s.name === bot.heldItem?.name) ?? supply[0])?.name;
      // Planning captures one immutable tool snapshot; liveCheck stays false
      // during A* so mid-search inventory updates never lock out tools.
      const rawToolSnapshot = host.toolSnapshot?.() ?? body.toolSnapshot?.() ?? null;
      const planningToolSnapshot = rawToolSnapshot
        ? {
            ...rawToolSnapshot,
            scope: rawToolSnapshot.scope ? { ...rawToolSnapshot.scope } : undefined,
            usableTools: Array.isArray(rawToolSnapshot.usableTools) ? rawToolSnapshot.usableTools.map((u) => ({ ...u })) : [],
          }
        : null;
      const toolHost = planningToolSnapshot ? { ...host, toolSnapshot: () => planningToolSnapshot } : host;
      const canSprint = ex!.motion.canSprint();
      const bridgeSupply = hasPlaceBudget ? scaffoldSupply(host, naturalScaffolds) : [];
      const stockRevision = JSON.stringify([supply, planningToolSnapshot?.usableTools?.map((t) => [t.slot, t.name, (t as { damage?: number }).damage])]);
      const writeFences = verifier
        ? { has: (k: string) => Boolean(verifier.isWriteLocked?.(k) || verifier.uncertainCells?.has(k) || base.isWriteFencedFn?.(k)) }
        : (typeof base.isWriteFencedFn === 'function' ? { has: (k: string) => Boolean(base.isWriteFencedFn!(k)) } : undefined);
      const moves = new NavigationMovements({
        terrain: view, spec: moveSpec, blockPolicy, worldProfile, dimension,
        memory: scopedMemory,
        entities: new EntityIndex(bot.entities, bot.entity), scaffold: material, parkourAvailable: moveSpec.allowParkour && canSprint,
        sprintAvailable: canSprint && !host.advanceVoxel && !flatArea,
        scaffoldCount: supply.reduce((n, s) => n + s.count, 0), goal: target as NavGoalLike, miningCost: host.miningCost,
        bridgeSupply, ...(goalKey !== undefined && { goalKey }), stockRevision,
        avoidDrops: host.excludedDrops?.() ?? [],
        placeConfirmTailMs: memory.placeConfirmTailMs, confirmedBase: ex!.confirmedBase,
        oxygenLevel: ex!.oxygenLevel(), airSupply: ex!.motion.airSupply?.(),
        helmet: bot.inventory?.slots?.[5] ?? null, effects: bot.entity?.effects ?? null,
        lockedCells: writeFences, startPos: stance,
        recentVisits: recentVisits.size ? recentVisits : null,
        toolBudget: hasBreakBudget ? navigationMiningTools(toolHost, { liveCheck: false }) : undefined,
        hasTool: (b: ExecutorBlockLike) => toolAdmits(toolHost, b, { liveCheck: false }),
      });
      if (flatArea || goal.allowsEdge) {
        const neighbors = moves.neighbors;
        moves.neighbors = function* (from) {
          for (const edge of neighbors.call(this, from)) yield edge && permittedEdge(edge as EngineEdge, view) ? edge : null;
        };
      }
      return { moves, material };
    };
    const makePlan = (stance: LocoStance, { prefix = false, job }: { prefix?: boolean; job?: SuffixJob } = {}): Promise<EnginePlan> => {
      const baseView = terrain.cached() as EngineTerrainLike, seq = ex!.changeSeq, planInvRev = invRevision;
      const hasVirtual = Boolean(job?.virtualEdits?.size);
      const view = hasVirtual && typeof baseView.withChanges === 'function'
        ? (baseView.withChanges(job!.virtualEdits!) as EngineTerrainLike)
        : baseView;
      const baseBroken = job?.expectedBroken ?? edits.broken;
      const basePlaced = job?.expectedPlaced ?? edits.placed;
      const baseOpened = job?.expectedOpened ?? edits.opened;
      const frozen = (goal.snapshot?.() ?? goal) as CompiledNavGoal;
      const goalKey = JSON.stringify([frozen.kind, frozen.intent, frozen.point, frozen.targets, frozen.journeySpec,
        frozen.directTargets?.(), frozen.revisionKey?.(), frozen.requireCover, frozen.radius, frozen.leash,
        spec.mode, spec.maxBreak, spec.maxPlace]);
      const arrivalKey = goalKey + '|arrival';
      const omitOrigin = rejectedOrigin && stanceBucket(stance) === rejectedOrigin.stance &&
        !ex!.corridorChanged(rejectedOrigin.seq, rejectedOrigin.bounds) && !targetsShifted(rejectedOrigin.targets);
      const allowsMatch = (p: PlannerEdgeLike, t: EngineTerrainLike) =>
        p.from ? !scopedMemory?.has(p.from, p, (p as EngineEdge).signature ?? '', arrivalKey, t) : !omitOrigin;
      const target: CompiledNavGoal = {
        ...frozen,
        match: (p, t) => (allowsMatch(p as PlannerEdgeLike, (t ?? view) as EngineTerrainLike) ? frozen.match(p, t) : { ids: [], count: 0 }),
        matchSteps: frozen.matchSteps && function* (p, t) {
          if (allowsMatch(p as PlannerEdgeLike, (t ?? view) as EngineTerrainLike)) yield* frozen.matchSteps!(p, t);
        },
      };
      const { moves, material } = buildMoves(view, target, stance, spec, spec.maxBreak > baseBroken, spec.maxPlace > basePlaced, goalKey);
      const start = startMove(moves.graph.identify(stance), spec.maxBreak - baseBroken, spec.maxPlace - basePlaced, baseOpened);
      return planner.plan(start, moves, target, {
        prefix, allowEditPrefix: !job || hasVirtual, skipRegionObserve: hasVirtual,
        triedExit: (from, to) => triedExit(from, to, goalKey),
        stopped: () => job?.stopped === true, invalid: () => ex!.snapshotChanged({ seq, view: baseView }, 0, job?.plannedCells ?? undefined),
      }).then((planned: PlannerResult): EnginePlan => {
        const enginePath = planned.path as EngineEdge[] | undefined;
        const reason = enginePath && checkPickupPath?.(enginePath, moves);
        const basePlan: EnginePlan = {
          kind: planned.kind,
          stage: planned.stage,
          path: enginePath,
          seq,
          view: hasVirtual ? baseView : view,
          ...('reason' in planned && { reason: planned.reason }),
          ...('subCause' in planned && { subCause: planned.subCause }),
          ...('blocker' in planned && { blocker: planned.blocker }),
          ...('cost' in planned && { cost: planned.cost }),
          ...('match' in planned && { match: planned.match }),
          ...('exact' in planned && { exact: planned.exact }),
          ...('safePlacePrefix' in planned && { safePlacePrefix: planned.safePlacePrefix }),
          offered: planned.offered,
          admitted: planned.admitted,
          evicted: planned.evicted,
          expanded: planned.expanded,
          progressWitness: planned.progressWitness,
        };
        return reason
          ? { ...basePlan, kind: 'unsafe_pickup', reason, exact: false }
          : { ...basePlan, goalKey, arrivalKey, material, invRevision: planInvRev };
      });
    };
    const cancelBackground = async () => {
      if (!asyncState.background) return;
      asyncState.background.stopped = true;
      const p = asyncState.background.promise;
      asyncState.background = null;
      await p;
    };

    let plan: EnginePlan | null = null;
    const adopt = (value: EnginePlan) => {
      plan = value; stage = plan.stage; blocker = plan.blocker;
      if (typeof plan?.offered === 'number' && Number.isFinite(plan.offered)) {
        asyncState.lastPlanStats = { offered: plan.offered, admitted: plan.admitted, evicted: plan.evicted, expanded: plan.expanded };
      }
      if (plan?.reason === 'search_budget') {
        asyncState.lastBudgetInfo = {
          subCause: safeSubCause(plan.subCause) ?? 'plan_wall',
          ...(typeof plan.offered === 'number' && Number.isFinite(plan.offered) && {
            offered: plan.offered, admitted: plan.admitted, evicted: plan.evicted, expanded: plan.expanded,
          }),
        };
      }
      if (plan.cost !== undefined) timing.pathCostMs = plan.cost;
      if (plan.match) {
        coveredIds = plan.match.ids;
        const rawStance = plan.path?.at(-1) ?? ex!.stance() ?? observed;
        selected = { id: coveredIds[0], stance: rawStance ? position(rawStance) : null };
        exact = Boolean(plan.exact);
      }
    };
    const triedExit = (from: StancePos | null | undefined, to: StancePos, goalKey?: unknown) =>
      Boolean(from && typeof goalKey === 'string' && triedExits.has(from, to, goalKey));
    const markPrefix = (p: EnginePlan) => {
      if (!p.progressWitness || !p.path || !p.goalKey) return;
      for (const e of p.path) triedExits.remember(e.from, e, p.goalKey, ex!.changeSeq, edgeCorridorBounds(e.from, e));
    };
    const snapshotTargets = (): ExecutorVec3[] | null => (goal.snapshot && goal.directTargets ? goal.directTargets().map(position) : null);
    const targetsShifted = (saved: readonly ExecutorVec3[] | null) => {
      if (!saved) return false;
      const liveTargets = goal.directTargets?.() ?? [];
      return liveTargets.length !== saved.length || liveTargets.some((p, idx) => distance(p, saved[idx]) > 0.5);
    };
    const rememberFailedExit = (
      edge: EngineEdge | undefined,
      failedPlan: EnginePlan,
      scope = failedPlan.goalKey,
      reason?: string
    ) => {
      const from = edge?.from;
      if (!from || !edge) return;
      const bounds = edgeCorridorBounds(from, edge);
      if (!ex!.corridorChanged(failedPlan.seq, bounds) && !memory.has(from, edge, edge.signature ?? 0, scope ?? '', terrain))
        memory.remember(from, edge, edge.signature ?? 0, bounds, scope ?? '', terrain, reason);
    };
    const canSpliceSuffix = (job: SuffixJob | null, next: EnginePlan | null | undefined, anchorStance: LocoStance | null = null) => {
      guard();
      if (!job || !next || ['invalid', 'discarded'].includes(next.kind)) return false;
      if (ex!.pendingWrite || ex!.bridgeBrake || ex!.bridgeInDoubt) return false;
      if (job.expectedBroken !== edits.broken || job.expectedPlaced !== edits.placed || job.expectedOpened !== edits.opened) return false;
      if (targetsShifted(job.targets)) return false;
      if (ex!.snapshotChanged(next, 0, job.plannedCells ?? undefined)) return false;
      if (job.virtualEdits?.size) {
        for (const [k, expectedDesc] of job.virtualEdits) {
          const first = k.indexOf(','), last = k.lastIndexOf(',');
          const liveCell = terrain.at({ x: Number(k.slice(0, first)), y: Number(k.slice(first + 1, last)), z: Number(k.slice(last + 1)) });
          if (!liveCell.loaded || liveCell.fenced || liveCell.isHazard) return false;
          if (expectedDesc.isAir) {
            if (liveCell.isWater || (!liveCell.isAir && liveCell.shapes.length > 0)) return false;
          } else if (!liveCell.isSolidFloor || (expectedDesc.name && liveCell.name !== expectedDesc.name)) {
            return false;
          }
        }
      }
      const nextHasEdit = Boolean(next.path?.some(edgeHasEdit));
      if (nextHasEdit) {
        let nextBroken = 0, nextPlaced = 0;
        const neededMats = new Map<string, number>();
        for (const e of next.path ?? []) {
          nextBroken += e.toBreak?.length ?? 0;
          nextPlaced += e.toPlace?.length ?? 0;
          if (e.toPlace?.length) {
            const matName = e.material ?? next.material;
            if (matName) neededMats.set(matName, (neededMats.get(matName) ?? 0) + e.toPlace.length);
          }
        }
        if (edits.broken + nextBroken > spec.maxBreak || edits.placed + nextPlaced > spec.maxPlace) return false;
        if (nextBroken > 0 && (job.miningProfileSig === null || job.miningProfileSig !== lastMiningProfileSig)) return false;
        for (const [matName, count] of neededMats) {
          if ((body.authoritativeCount?.(matName) ?? 0) < count) return false;
        }
        if (!job.virtualEdits?.size && next.invRevision !== undefined && next.invRevision !== invRevision) return false;
        // Reconcile invRevision after authoritative live verification so execute() does not self-reject & blacklist.
        if (job.virtualEdits?.size) next.invRevision = invRevision;
      }
      const { anchor, anchorMedium } = job;
      const first = next.path?.[0];
      if (first && (key(first.from) !== key(anchor) || (first.from.medium ?? 'ground') !== anchorMedium)) return false;
      if (anchorStance && (key(anchorStance) !== key(anchor) ||
          (anchorStance.medium ?? 'ground') !== anchorMedium ||
          (first && anchorStance.recenter && !canEnterEdgeDirectly(anchorStance, first)))) return false;
      const cellAt = terrain.at(anchor);
      if (!cellAt.loaded || cellAt.fenced || cellAt.isHazard) return false;
      if (anchorMedium === 'ground') {
        const sy = terrain.surfaceAt(anchor);
        if (sy === null || Math.abs(sy - anchor.y) > 1e-4 || cellAt.isWater) return false;
      } else if (anchorMedium === 'water') {
        if (!cellAt.isWaterVolume || !terrain.hasBodyClearance(anchor)) return false;
      } else if (anchorMedium === 'climb') {
        if (!cellAt.isClimbable || !terrain.hasBodyClearance(anchor)) return false;
      }
      return true;
    };
    const stoppedAtLivePose = (st: LocoStance) => {
      if (!st.recenter || goal.kind === 'retreat') return true;
      const p = ex!.pose()!, v = bot.entity.velocity ?? { x: 0, y: 0, z: 0 };
      const shape = { width: bot.entity.width ?? 0.6, height: bot.entity.height ?? 1.8 };
      const brake = offset(p, v.x * 2.25, 0, v.z * 2.25);
      return Math.hypot(v.x, v.z) < 0.045 && footprintCorridor(terrain, p, brake, shape) &&
        !ex!.entities().blocksSweep(p, brake, shape.width, shape.height);
    };
    const canEnterEdgeDirectly = (st: LocoStance | null, edge: EngineEdge | undefined) => {
      if (!st) return false;
      if (!st.recenter) return true;
      if (!edge || key(st) !== key(edge.from) || edgeHasEdit(edge) || !eligible(edge) || ex!.occupied(edge, st)) return false;
      const poseFeet = { ...ex!.pose()!, y: st.y };
      const dx = edge.x - st.x, dz = edge.z - st.z, h = Math.hypot(dx, dz);
      if (!h) return false;
      const ux = dx / h, uz = dz / h;
      const perp = Math.abs((poseFeet.x - (st.x + 0.5)) * (-uz) + (poseFeet.z - (st.z + 0.5)) * ux);
      if (perp > 0.45) return false;
      if (edge.y === st.y) return groundCorridor(terrain, poseFeet, stanceCenter(edge));
      if (edge.y < st.y) {
        const dest = stanceCenter(edge), dropLevel = { ...dest, y: st.y };
        return elevationCorridor(terrain, st, edge, undefined, spec.maxDropDown) &&
          sweptBodyClear(terrain, poseFeet, dropLevel, { dry: true }) &&
          sweptBodyClear(terrain, dropLevel, dest, { dry: true });
      }
      return edge.y - st.y <= 0.6
        ? groundCorridor(terrain, poseFeet, stanceCenter(edge))
        : Boolean(jumpCorridor(terrain, st, edge) && groundCorridor(terrain, poseFeet, stanceCenter(st)));
    };
    const canEnterHorizontalDigDirectly = (st: LocoStance | null, nextEdge: EngineEdge | undefined): boolean => {
      if (!st || !nextEdge || !nextEdge.toBreak?.length || nextEdge.toPlace?.length || nextEdge.bridge || nextEdge.foothold ||
          nextEdge.motion === 'lower_shaft' || nextEdge.y !== st.y || key(nextEdge.from) !== key(st)) return false;
      if (bot.entity.onGround === false) return false;
      const p = ex!.pose();
      const v = bot.entity.velocity ?? { x: 0, y: 0, z: 0 };
      if (!p) return false;
      return Math.hypot(p.x - (st.x + 0.5), p.z - (st.z + 0.5)) <= 0.35 && Math.hypot(v.x, v.z) <= 0.08;
    };
    const preEquipHotbarForEdge = (nextEdge: EngineEdge | undefined, fallbackMat: string | undefined): void => {
      if (!nextEdge || ex!.pendingWrite || ex!.bridgeBrake || typeof (bot as { setQuickBarSlot?: (s: number) => void }).setQuickBarSlot !== 'function') return;
      const slots = bot.inventory?.slots;
      if (!Array.isArray(slots)) return;
      let targetName: string | undefined;
      let requireUsableTool = false;
      if (nextEdge.toBreak?.length && nextEdge.digTools?.size) {
        const firstDig = nextEdge.toBreak[0];
        targetName = firstDig ? nextEdge.digTools.get(key(firstDig)) : undefined;
        requireUsableTool = Boolean(targetName);
      } else if (nextEdge.toPlace?.length || nextEdge.bridge || nextEdge.foothold) {
        targetName = nextEdge.material ?? nextEdge.bridge?.material ?? fallbackMat;
      }
      if (!targetName || bot.heldItem?.name === targetName) return;
      const usableSlots = requireUsableTool
        ? new Set((host.toolSnapshot?.() ?? body.toolSnapshot?.())?.usableTools?.map((t) => t.slot).filter((s): s is number => typeof s === 'number') ?? [])
        : null;
      for (let slot = 36; slot <= 44; slot++) {
        const item = slots[slot];
        if (item?.name === targetName && (!usableSlots || usableSlots.size === 0 || usableSlots.has(slot))) {
          (bot as { setQuickBarSlot?: (s: number) => void }).setQuickBarSlot!(slot - 36);
          ex!.markInput();
          return;
        }
      }
    };
    const canAdvance = (p: EnginePlan | null | undefined) => canAdvancePrefix(p, triedExit, edgeHasEdit);
    const startSuffix = () => {
      if (probe || ctx.shortStep || ex!.pendingWrite || ex!.bridgeBrake || ex!.bridgeInDoubt || !isSuffixEligiblePrefix(plan)) return;
      const path = plan!.path!;
      const tail = path.at(-1)!, anchorMedium = tail.medium ?? 'ground';
      if (!['ground', 'water'].includes(anchorMedium)) return;
      let plannedBroken = 0, plannedPlaced = 0, plannedOpened = 0;
      const hasEdits = path.some(edgeHasEdit);
      let virtualEdits: Map<string, ExecutorBlockLike> | null = null;
      let plannedCells: Set<string> | null = null;
      if (hasEdits) {
        if (typeof terrain.withChanges !== 'function') return;
        // Skip edit-leg background suffix if door interaction is in the prefix (cannot verify door state via virtualEdits).
        if (path.some((e) => Boolean(e.toUse?.length))) return;
        virtualEdits = new Map();
        plannedCells = new Set();
        const airDesc = terrain.describe('air');
        for (const e of path) {
          for (const p of e.toBreak ?? []) {
            plannedBroken++;
            const k = key(p);
            virtualEdits.set(k, airDesc);
            plannedCells.add(k);
          }
          const placeMat = e.material ?? plan!.material;
          if (e.foothold?.pos) {
            if (!placeMat) return;
            plannedPlaced++;
            const k = key(e.foothold.pos);
            virtualEdits.set(k, terrain.describe(placeMat));
            plannedCells.add(k);
          } else {
            for (const p of e.toPlace ?? []) {
              if (!placeMat) return;
              plannedPlaced++;
              const k = key(p);
              virtualEdits.set(k, terrain.describe(placeMat));
              plannedCells.add(k);
            }
          }
        }
        if (edits.broken + plannedBroken > spec.maxBreak || edits.placed + plannedPlaced > spec.maxPlace) return;
      }
      const anchor: LocoStance = { ...position(tail), medium: anchorMedium };
      const job: SuffixJob = {
        stopped: false, anchor, anchorMedium,
        broken: edits.broken, placed: edits.placed, opened: edits.opened,
        expectedBroken: edits.broken + plannedBroken,
        expectedPlaced: edits.placed + plannedPlaced,
        expectedOpened: edits.opened + plannedOpened,
        miningProfileSig: lastMiningProfileSig,
        virtualEdits, plannedCells, targets: snapshotTargets(),
        promise: Promise.resolve({}),
      };
      job.promise = makePlan(anchor, { prefix: true, job })
        .then((val) => ({ value: val }), (error: unknown) => ({ error }))
        .then((res) => { job.result = res; return res; });
      asyncState.background = job;
    };
    const sliceRun = (path: readonly EngineEdge[], i: number, pred: (e: EngineEdge) => boolean): EngineEdge[] => {
      let endIdx = i + 1;
      while (!flatArea && endIdx < path.length && pred(path[endIdx])) endIdx++;
      return path.slice(i, endIdx);
    };
    let steppedSinceLastOsc = false, localRepairs = 0, isRepairedPlan = false, repairEndIdx = 0;
    async function execute(): Promise<ExecutionFailure | null> {
      let departure: ExecutorVec3 | null = null;
      const reject = (reason: string, edge: EngineEdge, from: LocoStance | null, index = 0): ExecutionFailure => {
        const isDescend = edge.motion === 'swim_down' || edge.motion === 'dive';
        ex!.clear(transient.has(reason) && !isDescend ? { keepWaterBuoyancy: true, descend: false } : undefined);
        return { reason, edge, from, departure, index };
      };
      let commitmentChecked = false;
      const execTargets = snapshotTargets();
      let edgesSinceTargetCheck = 0;
      for (let i = 0; i < (plan?.path?.length ?? 0);) {
        guard();
        const activePlan = plan!;
        const activePath = activePlan.path!;
        if (execTargets && ++edgesSinceTargetCheck >= 4) {
          edgesSinceTargetCheck = 0;
          const liveTargets = goal.directTargets?.() ?? [];
          if (liveTargets.length !== execTargets.length || liveTargets.some((p, idx) => distance(p, execTargets[idx]) >= 2.0)) {
            return reject('changed', activePath[i], ex!.stance(), i);
          }
        }
        const stepStart = i;
        const edge = activePath[i], from = ex!.stance();
        departure = ex!.pose();
        if (!from || key(from) !== key(edge.from) || (from.medium ?? 'ground') !== (edge.requiredSupport?.medium ?? edge.from.medium ?? 'ground') ||
            (from.recenter && goal.kind !== 'retreat' && !canEnterEdgeDirectly(from, edge) && !canEnterHorizontalDigDirectly(from, edge)))
          return reject('changed', edge, from, i);
        try {
          const checkPlan = () => {
            if (ex!.snapshotChanged(plan!, i))
              throw new NavigationStop('changed');
          };
          checkPlan();
          if (!permittedEdge(edge, terrain)) return reject('changed', edge, from, i);
          if (!commitmentChecked && edgeHasEdit(edge)) {
            const allowedPrefixEdit = isAllowedPrefixEditWitness(activePlan);
            if (activePlan.invRevision !== invRevision || (activePlan.kind !== 'goal' && !allowedPrefixEdit))
              return reject('changed', edge, from, i);
            const commitment = new Map<string, number>();
            for (const e of activePath.slice(i)) if (e.toPlace?.length) {
              if (activePlan.kind !== 'goal' && activePlan.safePlacePrefix !== true) return reject('changed', edge, from, i);
              const name = e.material ?? activePlan.material;
              if (name) commitment.set(name, (commitment.get(name) ?? 0) + e.toPlace.length);
            }
            for (const [material, count] of commitment) if (body.authoritativeCount(material) < count)
              return reject('missing_scaffold', edge, from, i);
            commitmentChecked = true;
          }
          const occupied = ex!.occupied(edge, from);
          const continuousDry = !host.advanceVoxel && eligible(edge) && !occupied &&
            (edge.y === from.y ? groundCorridor(terrain, { ...ex!.pose()!, y: from.y }, stanceCenter(edge)) :
              elevationCorridor(terrain, from, edge, undefined, spec.maxDropDown));
          const continuousWater = !host.advanceVoxel && eligibleWater(edge) && !occupied &&
            waterCorridor(terrain, ex!.pose()!, stanceCenter(edge));
          verifiedSegment();
          const makeContinuation = (pred: (e: EngineEdge) => boolean) => (tail: LocoStance, joins: (next: LocoStance) => boolean) => {
            const job = asyncState.background, next = job?.result?.value, first = next?.path?.[0];
            if (flatArea || plan!.kind !== 'prefix' || i !== plan!.path!.length ||
                !next || !['goal', 'prefix', 'failure'].includes(next.kind) || !first || !pred(first) ||
                key(first.from) !== key(tail)) return undefined;
            if (next.kind !== 'goal' && !canAdvance(next)) return undefined;
            if (!canSpliceSuffix(job, next) || !joins(first)) return undefined;
            const more = sliceRun(next.path!, 0, pred);
            if (!more.length) return undefined;
            markPrefix(plan!);
            asyncState.background = null; adopt(next); commitmentChecked = false; i = more.length;
            startSuffix();
            return more;
          };
          if (continuousDry) {
            ex!.releaseBridgeCarry();
            steppedSinceLastOsc = true;
            const chainStart = i;
            const chain = sliceRun(activePath, i, eligible);
            i += chain.length;
            const r = await ex!.motion.followGround(chain, from, {
              ...(activePlan.kind === 'prefix' && {
                takeContinuation: makeContinuation(eligible),
                hasPendingContinuation: () => Boolean(plan?.kind === 'prefix' && asyncState.background && !asyncState.background.stopped),
              }),
              onApproachingEnd: () => {
                const upcoming = plan?.path?.[i];
                if (upcoming && edgeHasEdit(upcoming)) preEquipHotbarForEdge(upcoming, plan?.material);
              },
              shouldClearAfter: () => {
                const nextEdge = plan?.path?.[i];
                if (nextEdge && !edgeHasEdit(nextEdge) && !nextEdge.parkour && eligible(nextEdge)) return false;
                if (plan?.kind === 'prefix' && asyncState.background && !asyncState.background.stopped && asyncState.background.result) return false;
                return true;
              },
            });
            if (!r.reached) {
              const failedEdge = chain[r.index ?? 0] ?? edge;
              const failedIdx = plan!.path?.[chainStart + (r.index ?? 0)] === failedEdge
                ? chainStart + (r.index ?? 0)
                : Math.max(0, plan!.path?.indexOf(failedEdge) ?? chainStart);
              return reject(r.reason ?? 'changed', failedEdge, ex!.stance() ?? from, failedIdx);
            }
          } else if (continuousWater) {
            ex!.releaseBridgeCarry();
            steppedSinceLastOsc = true;
            const chainStart = i;
            const chain = sliceRun(activePath, i, eligibleWater);
            i += chain.length;
            const nextEdge = plan!.path?.[i];
            const clearAfter = !nextEdge || edgeHasEdit(nextEdge) || Boolean(nextEdge.parkour) || nextEdge.medium !== 'water';
            const r = await ex!.followWater(chain, from, {
              ...(activePlan.kind === 'prefix' && { takeContinuation: makeContinuation(eligibleWater) }),
              clearAfter,
              keepWaterBuoyancy: true,
            });
            if (!r.reached) {
              const failedEdge = chain[r.index ?? 0] ?? edge;
              const failedIdx = plan!.path?.[chainStart + (r.index ?? 0)] === failedEdge
                ? chainStart + (r.index ?? 0)
                : Math.max(0, plan!.path?.indexOf(failedEdge) ?? chainStart);
              return reject(r.reason ?? 'changed', failedEdge, ex!.stance() ?? from, failedIdx);
            }
          } else {
            steppedSinceLastOsc = true;
            const prevEdge = i > 0 ? activePath[i - 1] : null, nextEdge = activePath[i + 1];
            const dryStep = !edgeHasEdit(edge) && !edge.parkour;
            const keepBridgeBrake = Boolean(
              edge.bridge && edge.bridge.primitive === 'BridgeAcross' && edge.bridge.stage !== 'cap' &&
              nextEdge?.bridge && nextEdge.bridge.primitive === 'BridgeAcross' && nextEdge.bridge.stage !== 'cap' &&
              key(nextEdge.from) === key(edge)
            );
            const clearBefore = !dryStep || !prevEdge || edgeHasEdit(prevEdge) || Boolean(prevEdge.parkour) ||
              eligible(prevEdge) || prevEdge.medium !== edge.medium || occupied;
            const clearAfter = !dryStep || !nextEdge || edgeHasEdit(nextEdge) || Boolean(nextEdge.parkour) ||
              eligible(nextEdge) || nextEdge.medium !== edge.medium;
            const keepWaterBuoyancy = Boolean(
              dryStep &&
              edge.motion !== 'swim_down' &&
              edge.motion !== 'dive' &&
              (from.medium === 'water' || edge.medium === 'water')
            );
            await ex!.step(edge, from, edge.material ?? activePlan.material, checkPlan, { clearBefore, clearAfter, keepBridgeBrake, keepWaterBuoyancy });
            i++;
          }
        } catch (err: unknown) {
          const isDescend = edge.motion === 'swim_down' || edge.motion === 'dive';
          const e = asEngineErr(err);
          ex!.clear(e.reason && transient.has(e.reason) && !isDescend && !ex!.pendingWrite ? { keepWaterBuoyancy: true, descend: false } : undefined);
          if (!e.reason || !transient.has(e.reason) || ex!.pendingWrite) throw err;
          return { reason: e.reason, edge, from, departure, index: stepStart };
        }
        const st = ex!.stance(), nextEdge = plan!.path?.[i], landed = plan!.path![i - 1];
        noteVisit(from);
        if (st) noteVisit(st);
        const okAtStance = st && key(st) === key(landed) && (st.medium ?? 'ground') === (landed.completionCondition ?? landed.medium ?? 'ground');
        if (!okAtStance) return reject('changed', landed, from, i - 1);
        if (edgeHasEdit(edge)) regions?.observe(edge.from, edge);
        if (st.recenter && goal.kind !== 'retreat' &&
            !(nextEdge
              ? (canEnterEdgeDirectly(st, nextEdge) || canEnterHorizontalDigDirectly(st, nextEdge))
              : plan!.kind === 'prefix' || stoppedAtLivePose(st))) {
          if (!(await ex!.motion.recenter(st)) || (flatArea && !flatArea(ex!.pose()!)))
            return reject(flatArea ? 'no_stance' : 'recenter_failed', landed, st, i - 1);
        }
        if (!isRepairedPlan || i >= repairEndIdx) {
          localRepairs = 0;
          isRepairedPlan = false;
        }
        frontier = observed = ex!.pose();
      }
      return null;
    }

    const tryLocalRepair = async (failed: ExecutionFailure, currentPlan: EnginePlan, failIndex: number) => {
      if (
        probe ||
        flatArea ||
        ex!.pendingWrite ||
        ex!.bridgeBrake ||
        ex!.confirmedBase ||
        !['changed', 'blocked_entity', 'stuck'].includes(failed?.reason) ||
        localRepairs >= 2 ||
        !Array.isArray(currentPlan?.path) ||
        failIndex < 0 ||
        currentPlan.path.length <= failIndex + 1 ||
        currentPlan.path[failIndex]?.bridge ||
        currentPlan.path[failIndex]?.foothold ||
        currentPlan.path[failIndex]?.parkour
      ) {
        return null;
      }
      const failedEdge = currentPlan.path[failIndex];
      if (
        failed?.reason !== 'blocked_entity' &&
        failed?.reason !== 'stuck' &&
        failedEdge?.from &&
        !ex!.corridorChanged(currentPlan.seq, edgeCorridorBounds(failedEdge.from, failedEdge)) &&
        failed?.departure &&
        distance(ex!.pose()!, failed.departure) <= 0.2
      ) {
        return null;
      }
      if (ex!.motion.hazard()) return null;
      const liveStance = ex!.stance();
      if (!liveStance) return null;

      interface RejoinCandidate {
        joinIdx: number;
        pos: { x: number; y: number; z: number };
        medium: string;
        suffixBroken: number;
        suffixPlaced: number;
        suffixOpened: number;
        suffixMaterials: Map<string, number>;
      }
      const rawSlice = currentPlan.path.slice(failIndex + 1, Math.min(currentPlan.path.length, failIndex + 5));
      const validCands: RejoinCandidate[] = [];
      for (let offsetIdx = 0; offsetIdx < rawSlice.length; offsetIdx++) {
        const cand = rawSlice[offsetIdx];
        const joinIdx = failIndex + 1 + offsetIdx;
        if (cand.bridge || cand.foothold || currentPlan.path[joinIdx + 1]?.bridge || currentPlan.path[joinIdx + 1]?.foothold) continue;
        const med = cand.medium ?? 'ground';
        const b = terrain.at(cand);
        if (!b || !b.loaded || b.fenced || b.isHazard) continue;
        if (med === 'ground') {
          const sy = terrain.surfaceAt(cand);
          if (sy === null || Math.abs(sy - cand.y) > 1e-4 || b.isWater) continue;
        } else if (med === 'water') {
          if (!b.isWaterVolume || !terrain.hasBodyClearance(cand)) continue;
        } else if (med === 'climb') {
          if (!b.isClimbable || !terrain.hasBodyClearance(cand)) continue;
        } else {
          continue;
        }
        let suffixBroken = 0, suffixPlaced = 0, suffixOpened = 0;
        const suffixMaterials = new Map<string, number>();
        for (const e of currentPlan.path.slice(joinIdx + 1)) {
          suffixBroken += e.toBreak?.length ?? 0;
          suffixPlaced += e.toPlace?.length ?? 0;
          suffixOpened += e.toUse?.length ?? 0;
          if (e.toPlace?.length) {
            const matName = e.material ?? currentPlan.material;
            if (matName) suffixMaterials.set(matName, (suffixMaterials.get(matName) ?? 0) + e.toPlace.length);
          }
        }
        if ((suffixBroken + suffixPlaced + suffixOpened) > 0 && currentPlan.invRevision !== invRevision) continue;
        validCands.push({
          joinIdx,
          pos: { x: cand.x, y: cand.y, z: cand.z },
          medium: med,
          suffixBroken,
          suffixPlaced,
          suffixOpened,
          suffixMaterials,
        });
      }
      if (!validCands.length) return null;

      const minSuffixBroken = Math.min(...validCands.map((c) => c.suffixBroken));
      const minSuffixPlaced = Math.min(...validCands.map((c) => c.suffixPlaced));
      const allowRepairEdits = currentPlan.kind === 'goal' || isAllowedPrefixEditWitness(currentPlan);
      const maxLocalBreak = allowRepairEdits ? Math.max(0, spec.maxBreak - edits.broken - minSuffixBroken) : 0;
      const maxLocalPlace = allowRepairEdits ? Math.max(0, spec.maxPlace - edits.placed - minSuffixPlaced) : 0;

      const repairView = terrain.cached() as EngineTerrainLike, repairSeq = ex!.changeSeq, repairInvRev = invRevision;
      const repairSpec = routeSpec({
        ...spec,
        maxBreak: maxLocalBreak,
        maxPlace: maxLocalPlace,
        searchTimeoutMs: 30,
        firstSegmentMs: 30,
      });
      const candById = new Map<string, RejoinCandidate>();
      const goalTargets = validCands.map((c) => {
        const id = String(c.joinIdx);
        candById.set(id, c);
        return { id, ref: c.pos, geometry: { radius: 0 } };
      });
      const compiled = navigationGoal(
        new GoalSet({ kind: 'point', selection: 'first', targets: goalTargets }),
        repairView
      );
      const repairGoal: CompiledNavGoal = {
        ...compiled,
        ...(goal.forbidsEdit && { forbidsEdit: goal.forbidsEdit }),
        ...(goal.editExcluded && { editExcluded: goal.editExcluded }),
        ...(goal.allowsEdge && { allowsEdge: goal.allowsEdge }),
      };
      const finalRepairGoal = goal.leash ? navigationGoal(Goals.withLeash(repairGoal, goal.leash), repairView) : repairGoal;
      const { moves: repairMoves, material: repairMaterial } = buildMoves(
        repairView,
        finalRepairGoal,
        liveStance,
        repairSpec,
        maxLocalBreak > 0,
        maxLocalPlace > 0,
        currentPlan.goalKey
      );
      const repairStart = startMove(
        repairMoves.graph.identify(liveStance),
        maxLocalBreak,
        maxLocalPlace,
        edits.opened
      );
      const repairPlanner = new TripPlanner({
        spec: repairSpec,
        timing,
        now,
        guard: () => guard('search_budget'),
        deadlineMs: end,
        regions: null,
      });
      const detourPlan = await awaitPlan(() => repairPlanner.plan(repairStart, repairMoves, finalRepairGoal, {
        prefix: false,
        stopped: () => false,
        invalid: () => ex!.snapshotChanged({ seq: repairSeq, view: repairView }),
      }));
      if (!detourPlan || detourPlan.kind !== 'goal') return null;

      const detourEdges = detourPlan.path as EngineEdge[];
      const detourTail = detourEdges.at(-1) ?? liveStance;
      let matchedCand: RejoinCandidate | null = null;
      for (const id of detourPlan.match?.ids ?? []) {
        const cand = candById.get(String(id));
        if (cand && stanceBucket(detourTail) === stanceBucket(currentPlan.path[cand.joinIdx])) {
          matchedCand = cand;
          break;
        }
      }
      if (!matchedCand) {
        for (const cand of validCands) {
          if (stanceBucket(detourTail) === stanceBucket(currentPlan.path[cand.joinIdx])) {
            matchedCand = cand;
            break;
          }
        }
      }
      if (!matchedCand) return null;

      let detourBroken = 0, detourPlaced = 0, detourOpened = 0;
      const totalPlaceMaterials = new Map(matchedCand.suffixMaterials);
      for (const e of detourEdges) {
        detourBroken += e.toBreak?.length ?? 0;
        detourPlaced += e.toPlace?.length ?? 0;
        detourOpened += e.toUse?.length ?? 0;
        if (e.toPlace?.length) {
          const matName = e.material ?? repairMaterial;
          if (matName) totalPlaceMaterials.set(matName, (totalPlaceMaterials.get(matName) ?? 0) + e.toPlace.length);
        }
      }
      if (edits.broken + detourBroken + matchedCand.suffixBroken > spec.maxBreak) return null;
      if (edits.placed + detourPlaced + matchedCand.suffixPlaced > spec.maxPlace) return null;
      if (
        (detourBroken + detourPlaced + detourOpened + matchedCand.suffixBroken + matchedCand.suffixPlaced + matchedCand.suffixOpened) > 0 &&
        (invRevision !== repairInvRev || currentPlan.invRevision !== invRevision)
      ) {
        return null;
      }
      for (const [matName, count] of totalPlaceMaterials) {
        if ((body.authoritativeCount?.(matName) ?? 0) < count) return null;
      }
      if (goal.allowsEdge && !detourEdges.every((e) => goal.allowsEdge!(e))) return null;
      if (ex!.snapshotChanged({ seq: repairSeq, view: repairView })) return null;

      const splicedPath = [...detourEdges, ...currentPlan.path.slice(matchedCand.joinIdx + 1)];
      if (!splicedPath.length) return null;
      return {
        plan: {
          ...currentPlan,
          path: splicedPath,
          seq: repairSeq,
          view: repairView,
          invRevision: repairInvRev,
          material: repairMaterial ?? currentPlan.material,
          _pathBoxes: undefined,
          _pathCols: undefined,
          _pathLoaded: undefined,
        },
        repairEndIdx: detourEdges.length,
      };
    };

    let graceTimer: ReturnType<typeof setTimeout> | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let timerDisposed = false;
    const scheduleDeadlineTimer = (delayMs: number) => {
      if (timerDisposed || !Number.isFinite(baseEnd)) return;
      timer = setTimeout(() => {
        if (timerDisposed) return;
        const curEnd = effectiveEnd();
        const rem = curEnd - now();
        if (ctx.isReflexPaused?.() || rem > 5) {
          scheduleDeadlineTimer(Math.max(50, rem));
          return;
        }
        const grace = resolvePendingWriteGraceMs(ex, now(), MOVE_TIMEOUT_CONFIRM_GRACE_MS);
        if (grace > 0) {
          graceTimer = setTimeout(() => deadline.abort(), grace);
        } else {
          deadline.abort();
        }
      }, Math.max(0, delayMs));
    };
    if (Number.isFinite(baseEnd)) {
      scheduleDeadlineTimer(Math.max(0, effectiveEnd() - now()));
    }
    try {
      guard();
      if (goal.escape) {
        const hazard = ex.motion.hazard();
        if (hazard !== goal.escape) {
          if (goal.escape === 'drowning' && hazard === null && ex.motion.waterCell() &&
              !isStableWaterExit(terrain, bot.entity, ex.motion)) {
            if (probe) return result(false, null, ex.motion.findHazardExit('drowning') ? 'route_available' : 'no_escape');
            return await ex.motion.escape('drowning') ? result(true) : result(false, 'hazard');
          }
          return result(false, 'hazard_changed');
        }
        if (probe) return result(false, null, ex.motion.findHazardExit(hazard) ? 'route_available' : 'no_escape');
        return await ex.motion.escape(hazard) ? result(true) : result(false, 'hazard');
      }
      let directTried = false, prevRoundSig: string | null = null, scaffoldSyncTried = false, recenterFails = 0;
      let prevRoundTargets = snapshotTargets();
      let oscBaselineRecorded = false;
      const oscillation = ctx.oscillation ?? new GlobalOscillationWatchdog({ maxStagnantRounds: 4 });
      const directArrived = (!flatArea && (goal.selection !== 'max_coverage' || goal.maxCoverage === 1))
        ? (st: LocoStance) => Boolean(st && stoppedAtLivePose(st) && (!goal.prefersCover?.() || goal.isOccluded?.(st, terrain)) && live(st).length)
        : undefined;
      for (let round = 0; round < 64; round++) {
        guard();
        if (edits.broken + edits.placed + edits.opened > 0 || ex.changeSeq > 0) {
          goal.invalidatePreScreen?.();
        }
        const hazard = ex.motion.hazard();
        if (hazard && (flatArea || probe || !(await ex.motion.escape(hazard)))) return result(false, 'hazard');
        if (flatArea && !flatArea(ex.pose()!)) return result(false, 'no_stance');
        let stance = ex.stance();
        if (!probe && !stance) {
          const settleTicks = goal.kind === 'retreat' ? 12 : 14;
          let stallTicks = 0, groundedTicks = 0, prevY = ex.pose()!.y;
          for (let i = 0; !stance && i < settleTicks; i++) {
            if (bot.entity.onGround !== false) {
              if (++groundedTicks > 5) break;
            }
            await ex.tick(); stance = ex.stance();
            if (stance) break;
            if (goal.kind === 'retreat') {
              const curY = ex.pose()!.y, nextVy = bot.entity.velocity?.y ?? 0;
              if (Math.abs(curY - prevY) < 1e-4 && Math.abs(nextVy) < 1e-3) {
                if (++stallTicks >= 2) break;
              } else {
                stallTicks = 0;
              }
              prevY = curY;
            }
          }
          if (!stance && bot.entity.onGround !== false && !flatArea) {
            await ex.recover(cell(ex.pose()!), null).catch(() => {});
            stance = ex.stance();
          }
        }
        if (!stance) {
          const atPose = terrain.at(ex.pose()!);
          return atPose.fenced ? result(false, 'write_fence') :
            atPose.loaded ? result(false, 'no_stance', 'start_unsettled') : result(false, 'unloaded');
        }
        const curTargets = snapshotTargets();
        const targetMoved = prevRoundTargets && curTargets &&
          (curTargets.length !== prevRoundTargets.length || curTargets.some((p, idx) => distance(p, prevRoundTargets![idx]) >= 1.5));
        if (targetMoved) {
          directTried = false;
          oscBaselineRecorded = false;
          prevRoundTargets = curTargets;
        }
        const tKeys = curTargets?.map(key).join(';') ?? '';
        const roundSig = `${stanceBucket(stance)}|${ex.changeSeq}|${edits.broken},${edits.placed},${edits.opened}|${invRevision}|${memory.edges.size}|${Number(Boolean(rejectedOrigin))}|${tKeys}`;
        if (!plan && roundSig === prevRoundSig)
          return result(false, 'search_budget', 'search_budget', { ...(asyncState.lastBudgetInfo ?? {}), subCause: 'round_limit' });
        prevRoundSig = roundSig;
        if (!probe) {
          const curH = goal.lowerBound ? goal.lowerBound(stance) : (goal.heuristic?.(stance) ?? 0);
          if (!oscBaselineRecorded) {
            oscillation.record(stance, curH, edits.broken + edits.placed + edits.opened);
            oscBaselineRecorded = true;
          } else if (steppedSinceLastOsc) {
            steppedSinceLastOsc = false;
            const osc = oscillation.record(stance, curH, edits.broken + edits.placed + edits.opened);
            if (osc.oscillating) {
              return result(false, 'oscillation_loop', 'oscillation_loop', { ...(asyncState.lastBudgetInfo ?? {}), subCause: 'round_limit' });
            }
          }
        }
        frontier = observed = ex.pose();
        const deferExposedForCover = goal.kind === 'retreat' && goal.prefersCover?.() && !goal.isOccluded?.(stance, terrain) && !coverTried;
        if (deferExposedForCover) coverTried = true;
        if (!deferExposedForCover && stoppedAtLivePose(stance) &&
            (goal.selection === 'first' || (probe && goal.selection === 'work_local') || goal.maxCoverage === 1 ||
              live(stance).length >= goal.upperBound(terrain)) &&
            arrive(stance)) return result(true);

        if (!directTried && (goal.selection !== 'max_coverage' || goal.maxCoverage === 1) &&
            goal.kind !== undefined && ['pickup', 'engage', 'retreat'].includes(goal.kind)) {
          directTried = true; timing.directAttempts++;
          const aim = directAim(ex, goal, stance, { avoidDrops: host.excludedDrops?.() ?? [] });
          if (aim) {
            if (probe) {
              coveredIds = goal.liveIds({ ...bot.entity, position: aim.aim }, aim, terrain);
              selected = { id: coveredIds[0], stance: position(aim) };
              return result(false, null, 'route_available');
            }
            verifiedSegment();
            steppedSinceLastOsc = true;
            const r = await ex.motion.followGround([aim], stance, { direct: true, arrived: directArrived });
            const afterSt = ex.stance();
            if (r.reached && afterSt && (!goal.prefersCover?.() || goal.isOccluded?.(afterSt, terrain)) && arrive(afterSt)) {
              frontier = ex.pose(); return result(true);
            }
            lastReason = r.reason ?? lastReason;
            if (r.reason === 'correction') { prevRoundSig = null; continue; }
            stance = afterSt ?? stance;
          }
        }
        if (!plan) plan = await awaitPlan(() => makePlan(stance!, { prefix: !probe && !ctx.shortStep && !ex!.confirmedBase }));
        if (plan.kind === 'invalid') { plan = null; continue; }
        if (plan.kind === 'discarded') return result(false, 'interrupted');
        if (!probe && plan.kind === 'prefix' && !canAdvance(plan)) {
          plan = await awaitPlan(() => makePlan(stance!));
          if (plan.kind === 'invalid') { plan = null; continue; }
          if (plan.kind === 'discarded') return result(false, 'interrupted');
        }
        adopt(plan);
        if (plan.kind === 'unsafe_pickup') return result(false, plan.reason ?? 'unsafe_pickup');
        if (probe) {
          if (plan.kind === 'failure') {
            const pDiag = plan.reason === 'search_budget' ? {
              subCause: safeSubCause(plan.subCause) ?? asyncState.lastBudgetInfo?.subCause ?? 'plan_wall',
              offered: plan.offered ?? asyncState.lastBudgetInfo?.offered, admitted: plan.admitted ?? asyncState.lastBudgetInfo?.admitted,
              evicted: plan.evicted ?? asyncState.lastBudgetInfo?.evicted, expanded: plan.expanded ?? asyncState.lastBudgetInfo?.expanded,
            } : null;
            return result(false, plan.reason ?? null, plan.reason ?? null, pDiag);
          }
          return result(false, null, plan.path?.some((e) => edit({ ...e })) ? 'edit_candidate' : 'route_available');
        }
        if (!scaffoldSyncTried && spec.maxPlace > edits.placed && host.refreshScaffolds &&
            (plan.reason === 'missing_scaffold' || plan.path?.some((e) => e.toPlace?.length))) {
          scaffoldSyncTried = true;
          if (await host.refreshScaffolds(ex.ctx)) { plan = null; prevRoundSig = null; continue; }
        }
        if (plan.kind === 'failure' && !canAdvance(plan)) plan = { ...plan, path: undefined };
        const firstEdge = plan.path?.[0];
        if (firstEdge && stance.recenter && goal.kind !== 'retreat' && !canEnterEdgeDirectly(stance, firstEdge) && !canEnterHorizontalDigDirectly(stance, firstEdge)) {
          if (ex.snapshotChanged(plan)) { plan = null; continue; }
          if (!(await ex.motion.recenter(stance)) || (flatArea && !flatArea(ex.pose()!))) {
            if (!flatArea && recenterFails < 1) {
              recenterFails++;
              await ex.recover(stance, firstEdge).catch(() => {});
              prevRoundSig = null; plan = null; continue;
            }
            return result(false, 'no_stance', 'start_unsettled');
          }
        }
        startSuffix();
        const failed = await execute();
        if (failed) {
          ex.releaseBridgeCarry();
          const isDescend = failed.edge.motion === 'swim_down' || failed.edge.motion === 'dive';
          ex.clear(!isDescend && transient.has(failed.reason) ? { keepWaterBuoyancy: true, descend: false } : undefined);
          await cancelBackground();
          lastReason = failed.reason;
          noteVisit(failed.from ?? stance);
          if (failed.reason === 'no_stance') return result(false, 'no_stance', 'start_unsettled');
          if (failed.reason === 'recenter_failed') {
            if (recenterFails < 2) {
              recenterFails++;
              await ex.recover(failed.from ?? stance, failed.edge).catch(() => {});
              prevRoundSig = null; plan = null; continue;
            }
            return result(false, 'no_stance', 'start_unsettled');
          }
          if ((failed.edge.bridge && ex.bridgeBrake && !ex.bridgeCarry) || !transient.has(failed.reason)) return result(false, failed.reason);
          const repaired = await tryLocalRepair(failed, plan!, failed.index ?? 0);
          if (repaired) {
            localRepairs++;
            isRepairedPlan = true;
            repairEndIdx = repaired.repairEndIdx;
            plan = repaired.plan;
            prevRoundSig = null;
            continue;
          }
          const recCellKey = failed.from ? key(cell(failed.from)) : null;
          if (recCellKey && !recoveredCells.has(recCellKey) && failed.reason === 'stuck' && failed.from && !failed.edge.parkour && !flatArea && !goal.allowsEdge) {
            recoveredCells.add(recCellKey);
            const before = ex.pose()!;
            await ex.recover(failed.from, failed.edge);
            rememberFailedExit(failed.edge, plan!, plan!.goalKey, failed.reason);
            if (distance(ex.pose()!, before) > 0.08) { prevRoundSig = null; plan = null; continue; }
          }
          if (failed.reason === 'correction' && !failed.edge.parkour) {
            const { edge } = failed, id = memory.id(edge.from, edge, plan!.goalKey ?? '');
            const seq = correctedExits.get(id);
            if (seq === undefined || ex.corridorChanged(seq, edgeCorridorBounds(edge.from, edge))) {
              correctedExits.set(id, ex.changeSeq);
              prevRoundSig = null; plan = null; continue;
            }
          }
          if (failed.reason === 'changed' && !failed.edge.parkour && failed.departure && distance(ex.pose()!, failed.departure) > 0.2) {
            prevRoundSig = null; plan = null; continue;
          }
          if (!failed.from?.recenter || failed.reason !== 'changed') rememberFailedExit(failed.edge, plan!, plan!.goalKey, failed.reason);
          isRepairedPlan = false;
          plan = null; continue;
        }
        localRepairs = 0;
        isRepairedPlan = false;
        const donePlan = plan!;
        if (donePlan.kind === 'prefix' || (donePlan.kind === 'failure' && donePlan.path?.length)) markPrefix(donePlan);
        if (donePlan.kind !== 'failure' || donePlan.path?.length) lastReason = null;
        if (donePlan.kind === 'failure') {
          // Replan only when the committed segment revealed new geometry.
          if (donePlan.reason === 'unloaded' && donePlan.path?.length && ex.changeSeq !== donePlan.seq) {
            plan = null; continue;
          }
          const curAfter = ex.stance();
          if (goal.kind === 'retreat' && goal.prefersCover?.() && !goal.requireCover && curAfter && arrive(curAfter)) {
            frontier = ex.pose(); return result(true);
          }
          if (donePlan.reason === 'search_budget' && donePlan.subCause !== 'trip_deadline' && donePlan.path?.length && curAfter) {
            const totalEditsNow = edits.broken + edits.placed + edits.opened;
            const movedSinceBudget = lastBudgetProgressPose ? distance(curAfter, lastBudgetProgressPose) : Infinity;
            if (movedSinceBudget < 0.5 && totalEditsNow === lastBudgetProgressEdits) {
              noProgressBudgetRounds++;
            } else {
              noProgressBudgetRounds = 0;
              lastBudgetProgressPose = { ...curAfter };
              lastBudgetProgressEdits = totalEditsNow;
            }
            if (noProgressBudgetRounds < 4) {
              plan = null; continue;
            }
          }
          const noRoute = donePlan.reason === 'no_stance' || donePlan.reason === 'no_path';
          const fallback = noRoute && lastReason !== 'changed' ? lastReason : null;
          const reason = fallback === 'stuck' ? (donePlan.reason ?? 'no_path') : (fallback ?? donePlan.reason ?? 'no_path');
          const budgetDiag = reason === 'search_budget' ? {
            subCause: safeSubCause(donePlan.subCause) ?? asyncState.lastBudgetInfo?.subCause ?? 'plan_wall',
            offered: donePlan.offered ?? asyncState.lastBudgetInfo?.offered,
            admitted: donePlan.admitted ?? asyncState.lastBudgetInfo?.admitted,
            evicted: donePlan.evicted ?? asyncState.lastBudgetInfo?.evicted,
            expanded: donePlan.expanded ?? asyncState.lastBudgetInfo?.expanded,
          } : null;
          return result(false, reason, fallback === 'stuck' ? 'stalled' : reason === 'no_stance' ? 'no_goal_stance' : reason, budgetDiag);
        }
        if (donePlan.kind === 'prefix') {
          const lastEdge = donePlan.path?.at(-1);
          const keepWaterBuoyancy = Boolean(
            lastEdge?.medium === 'water' &&
            lastEdge.motion !== 'swim_down' &&
            lastEdge.motion !== 'dive'
          );
          if (!asyncState.background) {
            ex.clear(keepWaterBuoyancy ? { keepWaterBuoyancy: true, descend: false } : undefined);
            plan = null; continue;
          }
          const job = asyncState.background;
          if (!job.result) ex.clear(keepWaterBuoyancy ? { keepWaterBuoyancy: true, descend: false } : undefined);
          const { value: nextVal, error } = await awaitPlan(() => job.promise);
          asyncState.background = null;
          if (error) throw error;
          plan = nextVal && (!(nextVal.kind === 'failure' && nextVal.reason === 'search_budget') || canAdvance(nextVal)) &&
            canSpliceSuffix(job, nextVal, ex.stance()) ? nextVal : null;
          continue;
        }
        const st = ex.stance();
        if (st && stoppedAtLivePose(st) && arrive(st)) { frontier = ex.pose(); return result(true); }
        if (st) {
          const aim = directAim(ex, goal, st, { fine: true, avoidDrops: host.excludedDrops?.() ?? [] });
          if (aim) {
            steppedSinceLastOsc = true;
            const r = await ex.motion.followGround([aim], st, { direct: true, arrived: directArrived });
            const stNow = ex.stance();
            if (r.reached && stNow && arrive(stNow)) { frontier = ex.pose(); return result(true); }
          }
          // The edge was traversable; suppress only its failed terminal match.
          rememberFailedExit(donePlan.path?.at(-1), donePlan, donePlan.arrivalKey);
          rejectedOrigin = { stance: stanceBucket(st), seq: ex.changeSeq, bounds: edgeCorridorBounds(st, st), targets: snapshotTargets() };
        }
        plan = null;
      }
      return result(false, lastReason ?? 'search_budget', lastReason ?? 'search_budget',
        (!lastReason || lastReason === 'search_budget') ? { ...(asyncState.lastBudgetInfo ?? asyncState.lastPlanStats ?? {}), subCause: asyncState.lastBudgetInfo?.subCause ?? 'round_limit' } : null);
    } catch (err: unknown) {
      const e = asEngineErr(err);
      if (e.details?.dispatch === 'notSent' && e.details.reason === 'write_fence') return result(false, 'write_fence');
      if (expired() && !ctx.signal?.aborted && !(err instanceof NavigationStop && err.reason === 'search_budget'))
        return result(false, 'move_timeout');
      if (e.code === 'UNCONFIRMED_EFFECT') return result(false, 'unconfirmed_edit');
      if (err instanceof NavigationStop) {
        return result(false, err.reason, err.reason, err.reason === 'search_budget'
          ? { ...(asyncState.lastBudgetInfo ?? asyncState.lastPlanStats ?? {}), subCause: 'trip_deadline' }
          : null);
      }
      if (!probe && err instanceof ContractError && ['PROTECTED_REGION', 'POLICY_DENIED'].includes(err.code)) return result(false, 'zone_denied');
      if (ctx.signal?.aborted || (e.code !== undefined && ['INTERRUPTED', 'EPOCH_STALE', 'NOT_CONNECTED'].includes(e.code))) return result(false, 'interrupted');
      if (e.code === 'NO_PLACEMENT_POSE') return result(false, 'no_stance', 'no_pose');
      throw err;
    } finally {
      timerDisposed = true;
      if (timer !== null) clearTimeout(timer);
      if (graceTimer !== null) clearTimeout(graceTimer);
      try { if (!probe) { ex.releaseBridgeCarry(); ex.clear(); } } catch { /* Controls may already be disconnected. */ }
      try {
        await cancelBackground();
      } finally {
        body.off?.('serverBlock', update); body.off?.('serverInventory', onInventory);
        body.off?.('reflexPause', onReflexPause); body.off?.('reflexResume', onReflexResume);
        bot.off('forcedMove', pull);
        bot.off('chunkColumnLoad', onChunkLoad); bot.off('chunkColumnUnload', onChunkUnload);
        for (const ev of ['entityMoved', 'entitySpawn', 'entityGone']) bot.off(ev, entity);
      }
    }
  }
}
