import type { MutationRecord } from '../action-txn.js';
import {
  edit,
  eligibleContinuousDry,
  eligibleContinuousWater,
  elevationCorridor,
  footprintCorridor,
  groundCorridor,
  jumpCorridor,
  sweptBodyClear,
} from './corridor.js';
import type {
  Executor,
  ExecutorBlockLike,
  ExecutorEdgeLike,
  ExecutorHostLike,
  ExecutorTerrainLike,
  ExecutorVec3,
  SnapshotPlanLike,
} from './executor.js';
import type { CompiledNavGoal } from './goals.js';
import type { LocoStance } from './locomotion.js';
import type { PrefixEdgeLike, PrefixWitness } from './prefix-policy.js';
export { policyRevisionOf } from './protection-recheck.js';
import { naturalScaffolds } from './route-policy.js';
import { stanceCenter } from './stance-graph.js';
import type { Bounds6, GlobalOscillationWatchdog, TripMemory } from './stuck-watchdog.js';
import { cell, distance, key, offset, pickupOffset, withinPickupBox } from './terrain.js';
import type { CellPredicateFn, NavEdgeLike, RouteSpec, Vec3Like } from './types.js';
import { STOP_XZ } from './work-geometry.js';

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

export interface DropLike {
  pos?: ExecutorVec3;
  position?: ExecutorVec3;
  x?: number;
  y?: number;
  z?: number;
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

export interface BudgetDiag {
  subCause?: string | null;
  offered?: number;
  admitted?: number;
  evicted?: number;
  expanded?: number;
}

export interface EngineEdge extends ExecutorEdgeLike {
  from: LocoStance;
  signature?: string | number;
  requiredSupport?: { medium?: string };
  completionCondition?: string;
}

export interface EnginePlan extends SnapshotPlanLike {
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
  policyRevision?: number;
  progressWitness?: PrefixWitness;
  safePlacePrefix?: boolean;
}

export interface SuffixJob {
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

export interface ExecutionFailure {
  reason: string;
  edge: EngineEdge;
  from: LocoStance | null;
  departure: ExecutorVec3 | null;
  index: number;
}

export interface EngineErrLike {
  code?: string;
  reason?: string;
  details?: { dispatch?: string; reason?: string };
}

export function asEngineErr(err: unknown): EngineErrLike {
  return err && typeof err === 'object' ? (err as EngineErrLike) : {};
}

export const edgeHasEdit = (e: PrefixEdgeLike | EngineEdge | null | undefined): boolean =>
  Boolean(e && (edit({ ...e } as NavEdgeLike) || e.bridge || e.foothold));

export const isSuffixEligiblePrefix = (plan: EnginePlan | null | undefined): boolean =>
  Boolean(plan?.kind === 'prefix' && plan.path?.length && !plan.path.some((e) => Boolean(e.bridge)));

export const safeSubCause = (s: string | null | undefined): string | null =>
  s && s !== 'changed' ? s : null;

export const positionOf = (p: ExecutorVec3): ExecutorVec3 => ({ x: p.x, y: p.y, z: p.z });

export function edgeCorridorBounds(from: ExecutorVec3, to: { x: number; y: number; z: number }): Bounds6 {
  return [
    Math.min(from.x, to.x) - 1, Math.floor(Math.min(from.y, to.y)) - 1, Math.min(from.z, to.z) - 1,
    Math.max(from.x, to.x) + 1, Math.floor(Math.max(from.y, to.y)) + 3, Math.max(from.z, to.z) + 1,
  ];
}

export const transientReasons = new Set([
  'stuck', 'changed', 'blocked_entity', 'no_pose', 'correction', 'hazard_transition', 'recenter_failed',
]);

export const retryByReason: Record<string, string> = {
  needs_tool: 'inventory_change', missing_scaffold: 'inventory_change', unloaded: 'chunk_load',
  changed: 'world_change', unsafe_edit: 'world_change', zone_denied: 'authorization_change', no_stance: 'world_change',
  no_path: 'world_change', no_pose: 'pose_change', correction: 'pose_change', blocked_entity: 'entity_move',
  target_gone: 'target_change', search_budget: 'new_budget', edit_budget: 'new_budget',
  move_timeout: 'new_budget',
  unconfirmed_edit: 'authoritative_receipt', write_fence: 'authoritative_receipt',
};

export function tripTiming(): EngineTiming {
  return {
    cpuMs: 0, maxSliceMs: 0, slices: 0, searches: 0, expanded: 0, prefixes: 0,
    refinementCpuMs: 0, refinementWallMs: 0, directAttempts: 0, pathCostMs: null, elapsedMs: 0,
    searchMs: 0, execMs: 0, totalMs: 0, firstInputMs: null,
  };
}

export function makeEdgePredicates(
  spec: RouteSpec,
  flatArea: ((p: ExecutorVec3) => boolean) | undefined,
  goal: CompiledNavGoal,
) {
  const eligible = (edge: EngineEdge) => !edgeHasEdit(edge) && eligibleContinuousDry({ ...edge } as NavEdgeLike, spec.maxDropDown);
  const eligibleWater = (edge: EngineEdge) =>
    !edgeHasEdit(edge) && eligibleContinuousWater({ ...edge } as NavEdgeLike) && edge.y === edge.from.y && edge.motion === 'swim_horiz';
  const flatEdge = (edge: EngineEdge, t: EngineTerrainLike) =>
    eligible(edge) && edge.y === edge.from.y && Boolean(flatArea?.(stanceCenter(edge))) &&
    groundCorridor(t, stanceCenter(edge.from), stanceCenter(edge));
  const permittedEdge = (edge: EngineEdge, t: EngineTerrainLike) =>
    (!flatArea || flatEdge(edge, t)) && (!goal.allowsEdge || goal.allowsEdge(edge));
  return { eligible, eligibleWater, permittedEdge };
}

export function wrapTerrainWithFences(
  base: EngineTerrainLike,
  memory: TripMemory,
  verifier: EngineHostLike['verifier'],
  epoch: number,
  dimension: string,
): EngineTerrainLike {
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
  return base.withFenceOverrides({ isNavBlockedKey, isWriteFencedKey, hasActiveNavFences });
}

export function computeMiningProfileSig(
  host: EngineHostLike,
  body: EngineHostLike['body'],
  bot: EngineHostLike['bot'],
  maxBreak: number,
): string | null {
  const snap = host.toolSnapshot?.() ?? body.toolSnapshot?.();
  if (!snap || !Array.isArray(snap.usableTools)) return null;
  const toolsSig = snap.usableTools
    .map((u) => {
      const rem = typeof u.remaining === 'number'
        ? u.remaining
        : (typeof u.maxDurability === 'number' && typeof u.durabilityUsed === 'number' ? u.maxDurability - u.durabilityUsed : null);
      const bucket = rem == null ? 'u' : rem <= Math.max(2, maxBreak) + 2 ? String(rem) : 'ok';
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
  return `${toolsSig}#${helmetSig}#h${fxVal(3)}:f${fxVal(4)}`;
}

export function computeEditStockSig(
  body: EngineHostLike['body'],
  spec: Pick<RouteSpec, 'maxBreak' | 'maxPlace'>,
  miningSig: string | null,
): string | null {
  if ((spec.maxBreak > 0 && miningSig === null) || (spec.maxPlace > 0 && typeof body.authoritativeCount !== 'function')) return null;
  const scaffSig = spec.maxPlace > 0 && typeof body.authoritativeCount === 'function'
    ? naturalScaffolds.map((n) => `${n}:${body.authoritativeCount!(n)}`).join(',')
    : '';
  return `${miningSig ?? ''}|${scaffSig}`;
}

export function directAim(
  ex: Executor,
  goal: CompiledNavGoal,
  stance: LocoStance,
  { fine = false, avoidDrops = [] }: { fine?: boolean; avoidDrops?: readonly DropLike[] } = {},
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
        const [x, y, z] = pickupOffset(p, q, pose.width, pose.height);
        if (!y && Math.hypot(x, z) <= 3) {
          const aim = offset(feet, x + 0.09 * Math.sign(x), 0, z + 0.09 * Math.sign(z));
          if (withinPickupBox(aim, q, pose.width, pose.height)) samples.push(aim);
        }
        if (Math.abs(y) <= 0.6) {
          const clamped = {
            x: Math.max(stance.x + 0.3, Math.min(stance.x + 0.7, q.x)),
            y: stance.y,
            z: Math.max(stance.z + 0.3, Math.min(stance.z + 0.7, q.z)),
          };
          if (withinPickupBox(clamped, q, pose.width, pose.height)) samples.push(clamped);
        }
        if (Math.abs(y) > 0.6 || Math.hypot(x, z) > 3) continue;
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
      if ((!fromIn && (toIn || midIn)) || (fromIn && (toIn || midIn) && distance(aim, dropVec) < distance(feet, dropVec) - 1e-6)) return true;
    }
    return false;
  };
  const index = ex.entities();
  const useFootprint = fine || goal.kind === 'point';
  const needCover = goal.kind === 'retreat' && goal.prefersCover?.();
  const flatAreaFn = typeof goal.constraints?.flatArea === 'function' ? (goal.constraints.flatArea as (p: ExecutorVec3) => boolean) : null;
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

export function stoppedAtLivePose(
  ex: Executor,
  terrain: EngineTerrainLike,
  goal: CompiledNavGoal,
  st: LocoStance,
): boolean {
  if (!st.recenter || goal.kind === 'retreat') return true;
  const bot = ex.bot, p = ex.pose()!, v = bot.entity.velocity ?? { x: 0, y: 0, z: 0 };
  const shape = { width: bot.entity.width ?? 0.6, height: bot.entity.height ?? 1.8 };
  const brake = offset(p, v.x * 2.25, 0, v.z * 2.25);
  return Math.hypot(v.x, v.z) < 0.045 && footprintCorridor(terrain, p, brake, shape) &&
    !ex.entities().blocksSweep(p, brake, shape.width, shape.height);
}

export function canEnterEdgeDirectly(
  ex: Executor,
  terrain: EngineTerrainLike,
  spec: RouteSpec,
  eligible: (e: EngineEdge) => boolean,
  st: LocoStance | null,
  edge: EngineEdge | undefined,
): boolean {
  if (!st) return false;
  if (!st.recenter) return true;
  if (!edge || key(st) !== key(edge.from) || edgeHasEdit(edge) || !eligible(edge) || ex.occupied(edge, st)) return false;
  const poseFeet = { ...ex.pose()!, y: st.y };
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
}

export function canEnterHorizontalDigDirectly(
  ex: Executor,
  st: LocoStance | null,
  nextEdge: EngineEdge | undefined,
): boolean {
  if (!st || !nextEdge || !nextEdge.toBreak?.length || nextEdge.toPlace?.length || nextEdge.bridge || nextEdge.foothold ||
      nextEdge.motion === 'lower_shaft' || nextEdge.y !== st.y || key(nextEdge.from) !== key(st)) return false;
  if (ex.bot.entity.onGround === false) return false;
  const p = ex.pose(), v = ex.bot.entity.velocity ?? { x: 0, y: 0, z: 0 };
  if (!p) return false;
  return Math.hypot(p.x - (st.x + 0.5), p.z - (st.z + 0.5)) <= 0.35 && Math.hypot(v.x, v.z) <= 0.08;
}

export function preEquipHotbarForEdge(
  ex: Executor,
  host: EngineHostLike,
  nextEdge: EngineEdge | undefined,
  fallbackMat: string | undefined,
): void {
  const bot = ex.bot, body = host.body;
  if (!nextEdge || ex.pendingWrite || ex.bridgeBrake || typeof (bot as { setQuickBarSlot?: (s: number) => void }).setQuickBarSlot !== 'function') return;
  const slots = bot.inventory?.slots;
  if (!Array.isArray(slots)) return;
  let targetName: string | undefined, requireUsableTool = false;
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
      ex.markInput();
      return;
    }
  }
}
