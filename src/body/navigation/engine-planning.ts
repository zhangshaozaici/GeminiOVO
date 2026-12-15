import { scaffoldSupply } from './bridging.js';
import {
  canEnterEdgeDirectly,
  edgeCorridorBounds,
  edgeHasEdit,
  isSuffixEligiblePrefix,
  policyRevisionOf,
  positionOf,
  type EngineContextLike,
  type EngineEdge,
  type EngineHostLike,
  type EnginePlan,
  type EngineRouteInput,
  type EngineTerrainLike,
  type EngineTiming,
  type ExecutionFailure,
  type SuffixJob,
} from './engine-helpers.js';
import type { Executor, ExecutorBlockLike, ExecutorEdits, ExecutorVec3 } from './executor.js';
import { GoalSet, Goals, navigationGoal, type CompiledNavGoal, type NavGoal } from './goals.js';
import type { LocoStance } from './locomotion.js';
import { NavigationMovements } from './movements.js';
import { TripPlanner, type PlannerEdgeLike, type PlannerResult } from './planner.js';
import { isAllowedPrefixEditWitness } from './prefix-policy.js';
import { EntityIndex, naturalScaffolds, navigationMiningTools, routeSpec, startMove, toolAdmits } from './route-policy.js';
import { stanceBucket } from './stance-graph.js';
import type { Bounds6, TripMemory } from './stuck-watchdog.js';
import { distance, key } from './terrain.js';
import type { NavGoalLike, RouteSpec, StancePos } from './types.js';

export function buildEngineRouteSpec(
  mergedRoute: EngineRouteInput,
  pickupSafe: boolean,
  flatArea: ((p: ExecutorVec3) => boolean) | undefined,
  pickupDist?: number,
): RouteSpec {
  const pickupSearchBudget = pickupSafe && mergedRoute.searchTimeoutMs === undefined
    ? { searchTimeoutMs: typeof pickupDist === 'number' && Number.isFinite(pickupDist) ? Math.min(2500, Math.max(900, Math.round(pickupDist * 140))) : 1500 }
    : {};
  return routeSpec({
    ...mergedRoute,
    ...pickupSearchBudget,
    ...(pickupSafe && { mode: 'safe', maxBreak: 0, maxPlace: 0, allowOpenDoors: false }),
    ...(flatArea && { allowWater: false, maxDropDown: 0, allowSprintJump: false }),
    allowParkour: false,
    allowLongParkour: false,
  });
}

export interface EnginePlanningEnv {
  host: EngineHostLike;
  base: EngineTerrainLike;
  terrain: EngineTerrainLike;
  ex: Executor;
  goal: CompiledNavGoal;
  spec: RouteSpec;
  edits: ExecutorEdits;
  memory: TripMemory;
  scopedMemory: TripMemory | null;
  dimension: string;
  probe: boolean;
  ctx: EngineContextLike;
  timing: EngineTiming;
  now: () => number;
  end: number;
  effectiveEnd: () => number;
  guard: (deadlineReason?: string) => void;
  flatArea: ((p: ExecutorVec3) => boolean) | undefined;
  checkPickupPath: ((path: readonly EngineEdge[], moves: unknown) => string | null | undefined) | undefined;
  eligible: (e: EngineEdge) => boolean;
  permittedEdge: (e: EngineEdge, t: EngineTerrainLike) => boolean;
  recentVisits: Map<string, number>;
  getInvRevision: () => number;
  getLastMiningProfileSig: () => string | null;
  getRejectedOrigin: () => { stance: string | number; seq: number; bounds: Bounds6; targets: ExecutorVec3[] | null } | null;
  triedExit: (from: StancePos | null | undefined, to: StancePos, goalKey?: unknown) => boolean;
  targetsShifted: (saved: readonly ExecutorVec3[] | null) => boolean;
  snapshotTargets: () => ExecutorVec3[] | null;
  awaitPlan: <T>(planFn: () => Promise<T>) => Promise<T>;
}

export function createEnginePlanner(env: EnginePlanningEnv) {
  const { host, base, terrain, ex, goal, spec, edits, memory, scopedMemory, dimension, probe, ctx, timing, now, end, effectiveEnd, guard, flatArea, checkPickupPath, eligible, permittedEdge, recentVisits } = env;
  const { bot, body, blockPolicy, worldProfile, verifier } = host;

  const planner = new TripPlanner({
    spec, timing, now, guard: () => guard('search_budget'), deadlineMs: end, getDeadlineMs: effectiveEnd,
    onSearch: ctx.onSearch, onSlice: ctx.onPlanningSlice,
  });

  const buildMoves = (
    view: EngineTerrainLike,
    target: NavGoal,
    stance: LocoStance,
    moveSpec: RouteSpec = spec,
    hasBreakBudget = moveSpec.maxBreak > edits.broken,
    hasPlaceBudget = moveSpec.maxPlace > edits.placed,
    goalKey?: string,
  ) => {
    const supply = hasPlaceBudget ? naturalScaffolds
      .map((name) => ({ name, count: body.authoritativeCount?.(name) ?? 0 })).filter((s) => s.count > 0) : [];
    const material = (supply.find((s) => s.name === bot.heldItem?.name) ?? supply[0])?.name;
    const rawToolSnapshot = host.toolSnapshot?.() ?? body.toolSnapshot?.() ?? null;
    const planningToolSnapshot = rawToolSnapshot
      ? {
          ...rawToolSnapshot,
          scope: rawToolSnapshot.scope ? { ...rawToolSnapshot.scope } : undefined,
          usableTools: Array.isArray(rawToolSnapshot.usableTools) ? rawToolSnapshot.usableTools.map((u) => ({ ...u })) : [],
        }
      : null;
    const toolHost = planningToolSnapshot ? { ...host, toolSnapshot: () => planningToolSnapshot } : host;
    const canSprint = ex.motion.canSprint();
    const bridgeSupply = hasPlaceBudget ? scaffoldSupply(host, naturalScaffolds) : [];
    const stockRevision = JSON.stringify([supply, planningToolSnapshot?.usableTools?.map((t) => [t.slot, t.name, (t as { damage?: number }).damage])]);
    const writeFences = verifier
      ? { has: (k: string) => Boolean(verifier.isWriteLocked?.(k) || verifier.uncertainCells?.has(k) || base.isWriteFencedFn?.(k)) }
      : (typeof base.isWriteFencedFn === 'function' ? { has: (k: string) => Boolean(base.isWriteFencedFn!(k)) } : undefined);
    const moves = new NavigationMovements({
      terrain: view, spec: moveSpec, blockPolicy, worldProfile, dimension,
      memory: scopedMemory,
      entities: new EntityIndex(bot.entities, bot.entity), scaffold: material,
      sprintAvailable: canSprint && !host.advanceVoxel && !flatArea,
      scaffoldCount: supply.reduce((n, s) => n + s.count, 0), goal: target as NavGoalLike, miningCost: host.miningCost,
      bridgeSupply, ...(goalKey !== undefined && { goalKey }), stockRevision,
      avoidDrops: host.excludedDrops?.() ?? [],
      placeConfirmTailMs: memory.placeConfirmTailMs, confirmedBase: ex.confirmedBase,
      oxygenLevel: ex.oxygenLevel(), airSupply: ex.motion.airSupply?.(),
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
    const baseView = terrain.cached() as EngineTerrainLike, seq = ex.changeSeq, planInvRev = env.getInvRevision();
    const planPolicyRev = policyRevisionOf(blockPolicy);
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
    const rejectedOrigin = env.getRejectedOrigin();
    const omitOrigin = rejectedOrigin && stanceBucket(stance) === rejectedOrigin.stance &&
      !ex.corridorChanged(rejectedOrigin.seq, rejectedOrigin.bounds) && !env.targetsShifted(rejectedOrigin.targets);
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
      prefix, allowEditPrefix: !job || hasVirtual,
      triedExit: (from, to) => env.triedExit(from, to, goalKey),
      stopped: () => job?.stopped === true, invalid: () => ex.snapshotChanged({ seq, view: baseView }, 0, job?.plannedCells ?? undefined),
    }).then((planned: PlannerResult): EnginePlan => {
      const enginePath = planned.path as EngineEdge[] | undefined;
      const reason = enginePath && checkPickupPath?.(enginePath, moves);
      const basePlan: EnginePlan = {
        kind: planned.kind, stage: planned.stage, path: enginePath, seq, view: hasVirtual ? baseView : view,
        ...('reason' in planned && { reason: planned.reason }),
        ...('subCause' in planned && { subCause: planned.subCause }),
        ...('blocker' in planned && { blocker: planned.blocker }),
        ...('cost' in planned && { cost: planned.cost }),
        ...('match' in planned && { match: planned.match }),
        ...('exact' in planned && { exact: planned.exact }),
        ...('safePlacePrefix' in planned && { safePlacePrefix: planned.safePlacePrefix }),
        offered: planned.offered, admitted: planned.admitted, evicted: planned.evicted, expanded: planned.expanded,
        progressWitness: planned.progressWitness,
      };
      return reason
        ? { ...basePlan, kind: 'unsafe_pickup', reason, exact: false }
        : { ...basePlan, goalKey, arrivalKey, material, invRevision: planInvRev, policyRevision: planPolicyRev };
    });
  };

  const canSpliceSuffix = (job: SuffixJob | null, next: EnginePlan | null | undefined, anchorStance: LocoStance | null = null): boolean => {
    guard();
    if (!job || !next || ['invalid', 'discarded'].includes(next.kind)) return false;
    if (ex.pendingWrite || ex.bridgeBrake || ex.bridgeInDoubt) return false;
    if (next.policyRevision !== undefined && next.policyRevision !== policyRevisionOf(blockPolicy)) return false;
    if (job.expectedBroken !== edits.broken || job.expectedPlaced !== edits.placed || job.expectedOpened !== edits.opened) return false;
    if (env.targetsShifted(job.targets)) return false;
    if (ex.snapshotChanged(next, 0, job.plannedCells ?? undefined)) return false;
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
      const curInvRev = env.getInvRevision();
      if (edits.broken + nextBroken > spec.maxBreak || edits.placed + nextPlaced > spec.maxPlace) return false;
      if (nextBroken > 0 && (job.miningProfileSig === null || job.miningProfileSig !== env.getLastMiningProfileSig())) return false;
      for (const [matName, count] of neededMats) {
        if ((body.authoritativeCount?.(matName) ?? 0) < count) return false;
      }
      if (!job.virtualEdits?.size && next.invRevision !== undefined && next.invRevision !== curInvRev) return false;
      if (job.virtualEdits?.size) next.invRevision = curInvRev;
    }
    const { anchor, anchorMedium } = job, first = next.path?.[0];
    if (first && (key(first.from) !== key(anchor) || (first.from.medium ?? 'ground') !== anchorMedium)) return false;
    if (anchorStance && (key(anchorStance) !== key(anchor) ||
        (anchorStance.medium ?? 'ground') !== anchorMedium ||
        (first && anchorStance.recenter && !canEnterEdgeDirectly(ex, terrain, spec, eligible, anchorStance, first)))) return false;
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

  const startSuffixJob = (plan: EnginePlan | null): SuffixJob | null => {
    if (probe || ctx.shortStep || ex.pendingWrite || ex.bridgeBrake || ex.bridgeInDoubt || !isSuffixEligiblePrefix(plan)) return null;
    const path = plan!.path!, tail = path.at(-1)!, anchorMedium = tail.medium ?? 'ground';
    if (!['ground', 'water'].includes(anchorMedium)) return null;
    let plannedBroken = 0, plannedPlaced = 0;
    const plannedOpened = 0;
    let virtualEdits: Map<string, ExecutorBlockLike> | null = null;
    let plannedCells: Set<string> | null = null;
    if (path.some(edgeHasEdit)) {
      if (typeof terrain.withChanges !== 'function' || path.some((e) => Boolean(e.toUse?.length))) return null;
      virtualEdits = new Map(); plannedCells = new Set();
      const airDesc = terrain.describe('air');
      for (const e of path) {
        for (const p of e.toBreak ?? []) { plannedBroken++; const k = key(p); virtualEdits.set(k, airDesc); plannedCells.add(k); }
        const placeMat = e.material ?? plan!.material;
        if (e.foothold?.pos) {
          if (!placeMat) return null;
          plannedPlaced++; const k = key(e.foothold.pos); virtualEdits.set(k, terrain.describe(placeMat)); plannedCells.add(k);
        } else {
          for (const p of e.toPlace ?? []) {
            if (!placeMat) return null;
            plannedPlaced++; const k = key(p); virtualEdits.set(k, terrain.describe(placeMat)); plannedCells.add(k);
          }
        }
      }
      if (edits.broken + plannedBroken > spec.maxBreak || edits.placed + plannedPlaced > spec.maxPlace) return null;
    }
    const anchor: LocoStance = { ...positionOf(tail), medium: anchorMedium };
    const job: SuffixJob = {
      stopped: false, anchor, anchorMedium,
      broken: edits.broken, placed: edits.placed, opened: edits.opened,
      expectedBroken: edits.broken + plannedBroken, expectedPlaced: edits.placed + plannedPlaced, expectedOpened: edits.opened + plannedOpened,
      miningProfileSig: env.getLastMiningProfileSig(),
      virtualEdits, plannedCells, targets: env.snapshotTargets(),
      promise: Promise.resolve({}),
    };
    job.promise = makePlan(anchor, { prefix: true, job })
      .then((val) => ({ value: val }), (error: unknown) => ({ error }))
      .then((res) => { job.result = res; return res; });
    return job;
  };

  const tryLocalRepair = async (failed: ExecutionFailure, currentPlan: EnginePlan, failIndex: number, localRepairs: number) => {
    if (
      probe || flatArea || ex.pendingWrite || ex.bridgeBrake || ex.confirmedBase ||
      (currentPlan?.policyRevision !== undefined && currentPlan.policyRevision !== policyRevisionOf(blockPolicy)) ||
      !['changed', 'blocked_entity', 'stuck', 'correction'].includes(failed?.reason) ||
      (failed?.reason === 'correction' && failed.departure && distance(ex.pose()!, failed.departure) > 0.75) ||
      localRepairs >= 2 || !Array.isArray(currentPlan?.path) || failIndex < 0 ||
      currentPlan.path.length <= failIndex + 1 || currentPlan.path[failIndex]?.bridge || currentPlan.path[failIndex]?.foothold
    ) return null;
    const failedEdge = currentPlan.path[failIndex];
    if (
      failed?.reason !== 'blocked_entity' && failed?.reason !== 'stuck' &&
      failedEdge?.from && !ex.corridorChanged(currentPlan.seq, edgeCorridorBounds(failedEdge.from, failedEdge)) &&
      failed?.departure && distance(ex.pose()!, failed.departure) <= 0.2
    ) return null;
    if (ex.motion.hazard()) return null;
    const liveStance = ex.stance();
    if (!liveStance) return null;

    interface RejoinCandidate {
      joinIdx: number; pos: { x: number; y: number; z: number }; medium: string;
      suffixBroken: number; suffixPlaced: number; suffixOpened: number; suffixMaterials: Map<string, number>;
    }
    const invRev = env.getInvRevision();
    const rawSlice = currentPlan.path.slice(failIndex + 1, Math.min(currentPlan.path.length, failIndex + 5));
    const validCands: RejoinCandidate[] = [];
    for (let offsetIdx = 0; offsetIdx < rawSlice.length; offsetIdx++) {
      const cand = rawSlice[offsetIdx], joinIdx = failIndex + 1 + offsetIdx;
      if (cand.bridge || cand.foothold || currentPlan.path[joinIdx + 1]?.bridge || currentPlan.path[joinIdx + 1]?.foothold) continue;
      const med = cand.medium ?? 'ground', b = terrain.at(cand);
      if (!b || !b.loaded || b.fenced || b.isHazard) continue;
      if (med === 'ground') {
        const sy = terrain.surfaceAt(cand);
        if (sy === null || Math.abs(sy - cand.y) > 1e-4 || b.isWater) continue;
      } else if (med === 'water') {
        if (!b.isWaterVolume || !terrain.hasBodyClearance(cand)) continue;
      } else if (med === 'climb') {
        if (!b.isClimbable || !terrain.hasBodyClearance(cand)) continue;
      } else continue;
      let suffixBroken = 0, suffixPlaced = 0, suffixOpened = 0;
      const suffixMaterials = new Map<string, number>();
      for (const e of currentPlan.path.slice(joinIdx + 1)) {
        suffixBroken += e.toBreak?.length ?? 0; suffixPlaced += e.toPlace?.length ?? 0; suffixOpened += e.toUse?.length ?? 0;
        if (e.toPlace?.length) {
          const matName = e.material ?? currentPlan.material;
          if (matName) suffixMaterials.set(matName, (suffixMaterials.get(matName) ?? 0) + e.toPlace.length);
        }
      }
      if ((suffixBroken + suffixPlaced + suffixOpened) > 0 && currentPlan.invRevision !== invRev) continue;
      validCands.push({ joinIdx, pos: { x: cand.x, y: cand.y, z: cand.z }, medium: med, suffixBroken, suffixPlaced, suffixOpened, suffixMaterials });
    }
    if (!validCands.length) return null;

    const minSuffixBroken = Math.min(...validCands.map((c) => c.suffixBroken));
    const minSuffixPlaced = Math.min(...validCands.map((c) => c.suffixPlaced));
    const allowRepairEdits = currentPlan.kind === 'goal' || isAllowedPrefixEditWitness(currentPlan);
    const maxLocalBreak = allowRepairEdits ? Math.max(0, spec.maxBreak - edits.broken - minSuffixBroken) : 0;
    const maxLocalPlace = allowRepairEdits ? Math.max(0, spec.maxPlace - edits.placed - minSuffixPlaced) : 0;

    const repairView = terrain.cached() as EngineTerrainLike, repairSeq = ex.changeSeq, repairInvRev = env.getInvRevision();
    const repairSpec = routeSpec({ ...spec, maxBreak: maxLocalBreak, maxPlace: maxLocalPlace, searchTimeoutMs: 30, firstSegmentMs: 30 });
    const candById = new Map<string, RejoinCandidate>();
    const goalTargets = validCands.map((c) => {
      const id = String(c.joinIdx); candById.set(id, c);
      return { id, ref: c.pos, geometry: { radius: 0 } };
    });
    const compiled = navigationGoal(new GoalSet({ kind: 'point', selection: 'first', targets: goalTargets }), repairView);
    const repairGoal: CompiledNavGoal = {
      ...compiled,
      ...(goal.forbidsEdit && { forbidsEdit: goal.forbidsEdit }),
      ...(goal.editExcluded && { editExcluded: goal.editExcluded }),
      ...(goal.allowsEdge && { allowsEdge: goal.allowsEdge }),
    };
    const finalRepairGoal = goal.leash ? navigationGoal(Goals.withLeash(repairGoal, goal.leash), repairView) : repairGoal;
    const { moves: repairMoves, material: repairMaterial } = buildMoves(
      repairView, finalRepairGoal, liveStance, repairSpec, maxLocalBreak > 0, maxLocalPlace > 0, currentPlan.goalKey,
    );
    const repairStart = startMove(repairMoves.graph.identify(liveStance), maxLocalBreak, maxLocalPlace, edits.opened);
    const repairPlanner = new TripPlanner({ spec: repairSpec, timing, now, guard: () => guard('search_budget'), deadlineMs: end });
    const detourPlan = await env.awaitPlan(() => repairPlanner.plan(repairStart, repairMoves, finalRepairGoal, {
      prefix: false, stopped: () => false, invalid: () => ex.snapshotChanged({ seq: repairSeq, view: repairView }),
    }));
    if (!detourPlan || detourPlan.kind !== 'goal') return null;

    const detourEdges = detourPlan.path as EngineEdge[], detourTail = detourEdges.at(-1) ?? liveStance;
    let matchedCand: RejoinCandidate | null = null;
    for (const id of detourPlan.match?.ids ?? []) {
      const cand = candById.get(String(id));
      if (cand && stanceBucket(detourTail) === stanceBucket(currentPlan.path[cand.joinIdx])) { matchedCand = cand; break; }
    }
    if (!matchedCand) {
      for (const cand of validCands) {
        if (stanceBucket(detourTail) === stanceBucket(currentPlan.path[cand.joinIdx])) { matchedCand = cand; break; }
      }
    }
    if (!matchedCand) return null;

    let detourBroken = 0, detourPlaced = 0, detourOpened = 0;
    const totalPlaceMaterials = new Map(matchedCand.suffixMaterials);
    for (const e of detourEdges) {
      detourBroken += e.toBreak?.length ?? 0; detourPlaced += e.toPlace?.length ?? 0; detourOpened += e.toUse?.length ?? 0;
      if (e.toPlace?.length) {
        const matName = e.material ?? repairMaterial;
        if (matName) totalPlaceMaterials.set(matName, (totalPlaceMaterials.get(matName) ?? 0) + e.toPlace.length);
      }
    }
    const curInvRev = env.getInvRevision();
    if (edits.broken + detourBroken + matchedCand.suffixBroken > spec.maxBreak) return null;
    if (edits.placed + detourPlaced + matchedCand.suffixPlaced > spec.maxPlace) return null;
    if ((detourBroken + detourPlaced + detourOpened + matchedCand.suffixBroken + matchedCand.suffixPlaced + matchedCand.suffixOpened) > 0 &&
        (curInvRev !== repairInvRev || currentPlan.invRevision !== curInvRev)) return null;
    for (const [matName, count] of totalPlaceMaterials) {
      if ((body.authoritativeCount?.(matName) ?? 0) < count) return null;
    }
    if (goal.allowsEdge && !detourEdges.every((e) => goal.allowsEdge!(e))) return null;
    if (ex.snapshotChanged({ seq: repairSeq, view: repairView })) return null;

    const splicedPath = [...detourEdges, ...currentPlan.path.slice(matchedCand.joinIdx + 1)];
    if (!splicedPath.length) return null;
    return {
      plan: {
        ...currentPlan, path: splicedPath, seq: repairSeq, view: repairView, invRevision: repairInvRev,
        material: repairMaterial ?? currentPlan.material, _pathBoxes: undefined, _pathCols: undefined, _pathLoaded: undefined,
      },
      repairEndIdx: detourEdges.length,
    };
  };

  return { makePlan, canSpliceSuffix, startSuffixJob, tryLocalRepair };
}
