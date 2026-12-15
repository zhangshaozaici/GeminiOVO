import { ContractError } from '../../contracts/index.js';
import { executeEnginePlan } from './engine-execution.js';
import {
  asEngineErr,
  canEnterEdgeDirectly,
  canEnterHorizontalDigDirectly,
  computeEditStockSig,
  computeMiningProfileSig,
  directAim,
  edgeCorridorBounds,
  edgeHasEdit,
  makeEdgePredicates,
  policyRevisionOf,
  positionOf,
  retryByReason,
  safeSubCause,
  stoppedAtLivePose,
  transientReasons,
  tripTiming,
  wrapTerrainWithFences,
  type BudgetDiag,
  type EngineContextLike,
  type EngineEdge,
  type EngineHostLike,
  type EnginePlan,
  type EngineRouteInput,
  type EngineTerrainLike,
  type EngineTiming,
  type SuffixJob,
} from './engine-helpers.js';
import { buildEngineRouteSpec, createEnginePlanner } from './engine-planning.js';
import { Executor, NavigationStop, type ExecutorVec3 } from './executor.js';
import { Goals, navigationGoal, type GoalSet, type GoalSetSpec, type NavGoal } from './goals.js';
import { isStableWaterExit, type LocoStance } from './locomotion.js';
import { canAdvancePrefix } from './prefix-policy.js';
import { stanceBucket } from './stance-graph.js';
import { MOVE_TIMEOUT_CONFIRM_GRACE_MS, resolvePendingWriteGraceMs } from './step-actions.js';
import { GlobalOscillationWatchdog, JourneyExits, TripMemory, type Bounds6, type ServerBlockUpdate } from './stuck-watchdog.js';
import { cell, distance, key } from './terrain.js';
import type { StancePos } from './types.js';

export type { EngineContextLike, EngineHostLike, EngineRouteInput, EngineTerrainLike, EngineTiming };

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

  probe(goalSet: NavGoal | GoalSet | GoalSetSpec, input: string | EngineRouteInput = {}, ctx: EngineContextLike = {}) {
    return this.navigate(goalSet, input, ctx, true);
  }

  shortStep(goal: NavGoal | GoalSet | GoalSetSpec, input: EngineRouteInput = {}, ctx: EngineContextLike = {}) {
    const pos = this.host.bot.entity.position;
    return this.run(Goals.withLeash(goal, { pos, radius: 3 }), {
      ...input, mode: 'safe', maxBreak: 0, maxPlace: input.maxPlace ?? 0, allowOpenDoors: false, allowLongParkour: false,
    }, { ...ctx, shortStep: true });
  }

  async navigate(value: NavGoal | GoalSet | GoalSetSpec, input: string | EngineRouteInput, ctx: EngineContextLike, probe: boolean) {
    const { bot, body, verifier } = this.host, memory = this.memory;
    const epoch = ctx.epoch ?? body.epoch, dimension = this.host.dimension();
    if (!probe) memory.scope(epoch, dimension);
    const base = this.host.terrain;
    const terrain = wrapTerrainWithFences(base, memory, verifier, epoch, dimension);
    const opts: EngineRouteInput = typeof input === 'string' ? { mode: input } : input;
    const rawRoute = 'route' in value ? value.route : undefined;
    const route: EngineRouteInput | undefined = typeof rawRoute === 'string'
      ? { mode: rawRoute }
      : (rawRoute && typeof rawRoute === 'object' ? (rawRoute as EngineRouteInput) : undefined);
    const goal = navigationGoal(value, terrain), edits = { broken: 0, placed: 0, opened: 0 }, timing = tripTiming();
    const flatArea = typeof goal.constraints?.flatArea === 'function' ? (goal.constraints.flatArea as (p: ExecutorVec3) => boolean) : undefined;
    const checkPickupPath = typeof goal.constraints?.checkPickupPath === 'function'
      ? (goal.constraints.checkPickupPath as (path: readonly EngineEdge[], moves: unknown) => string | null | undefined)
      : undefined;
    const mergedRoute: EngineRouteInput = { ...route, ...opts };
    const pickupSafe = goal.kind === 'pickup' && mergedRoute.mode !== 'wilderness';
    const botPosNow = this.host.bot?.entity?.position;
    const pickupTargets = pickupSafe ? (goal.directTargets?.() ?? []) : [];
    const pickupDist = pickupSafe && botPosNow && pickupTargets.length
      ? Math.min(...pickupTargets.map((t) => Math.hypot(t.x - botPosNow.x, t.y - botPosNow.y, t.z - botPosNow.z)))
      : undefined;
    const spec = buildEngineRouteSpec(mergedRoute, pickupSafe, flatArea, pickupDist);
    const { eligible, eligibleWater, permittedEdge } = makeEdgePredicates(spec, flatArea, goal);
    const host: EngineHostLike = { ...this.host, terrain, memory };
    const now = host.now ?? (() => performance.now()), started = now(), planningStarted = performance.now();
    const baseEnd = Math.min(started + (ctx.timeoutMs ?? 30000), ctx.deadlineMs ?? Infinity);
    const initialExternalPaused = typeof ctx.getReflexPausedMs === 'function'
      ? ctx.getReflexPausedMs()
      : (typeof ctx.reflexPausedMs === 'number' && Number.isFinite(ctx.reflexPausedMs) ? Math.max(0, ctx.reflexPausedMs) : 0);
    let localPausedMs = 0, pauseStartAt: number | null = null;
    const onReflexPause = () => { if (pauseStartAt === null) pauseStartAt = now(); };
    const onReflexResume = () => { if (pauseStartAt !== null) { localPausedMs += Math.max(0, now() - pauseStartAt); pauseStartAt = null; } };
    const totalReflexPausedMs = (): number => {
      const ext = typeof ctx.getReflexPausedMs === 'function'
        ? Math.max(0, ctx.getReflexPausedMs() - initialExternalPaused)
        : (typeof ctx.reflexPausedMs === 'number' && Number.isFinite(ctx.reflexPausedMs) ? Math.max(0, ctx.reflexPausedMs - initialExternalPaused) : 0);
      return localPausedMs + (pauseStartAt !== null ? Math.max(0, now() - pauseStartAt) : 0) + ext;
    };
    const effectiveEnd = () => (Number.isFinite(baseEnd) ? baseEnd + totalReflexPausedMs() : Infinity);
    const end = baseEnd, deadline = new AbortController();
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
      ...ctx, epoch, dimension, guard, goal, deadlineMs: end, getDeadlineMs: effectiveEnd, signal,
      markFirstInput: () => { timing.firstInputMs ??= Math.max(0, now() - started); ctx.markFirstInput?.(); },
      onPlaceConfirm: (ms: number) => { memory.recordPlaceConfirm(ms); ctx.recordPhase?.('place_confirm_ms', ms); },
    }, edits);
    const scopedMemory = memory.epoch === epoch && memory.dimension === dimension ? memory : null;
    const awaitPlan = async <T>(planFn: () => Promise<T>): Promise<T> => {
      const at = now();
      try { return await planFn(); }
      finally { timing.searchMs += Math.max(0, now() - at); }
    };

    let stage = 'P0', frontier: ExecutorVec3 | null = null;
    if (!probe && body.session) body.session.navActive = true;
    let selected: { id: string; stance: ExecutorVec3 | null } | null = null;
    let coveredIds: string[] = [], blocker: ExecutorVec3 | undefined;
    const asyncState: { background: SuffixJob | null; lastBudgetInfo: BudgetDiag | null; lastPlanStats: BudgetDiag | null } = {
      background: null, lastBudgetInfo: null, lastPlanStats: null,
    };
    let coverTried = false, lastReason: string | null = null, exact = false;
    const startPos = bot.entity?.position ? ex.pose() : null;
    let observed = startPos ? { ...startPos } : null;
    const recoveredCells = new Set<string>();
    let noProgressBudgetRounds = 0, lastBudgetProgressPose = startPos ? { ...startPos } : null, lastBudgetProgressEdits = 0;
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
    const verifiedSegment = () => { if (timing.firstSegmentMs === undefined) timing.firstSegmentMs = performance.now() - planningStarted; };
    const result = (reached: boolean, reason: string | null = null, code: string | null = reason, extraDiag: BudgetDiag | null = null) => {
      const pos = bot.entity?.position ? ex!.pose() : observed, pendingWrite = ex!.pendingWrite;
      const pending = Boolean(pendingWrite);
      if (pending) { reached = false; if (reason !== 'move_timeout') reason = code = 'unconfirmed_edit'; }
      timing.elapsedMs = Math.max(0, now() - started);
      timing.totalMs = timing.elapsedMs;
      timing.execMs = Math.max(0, timing.totalMs - timing.searchMs);
      if (!probe && pos) { ctx.mutationRecord?.recordObservedPose?.(pos); ctx.mutationRecord?.recordEdits?.(edits); }
      const movedDist = (pos && startPos) ? distance(pos, startPos) : 0;
      const zeroEdits = edits.broken === 0 && edits.placed === 0 && edits.opened === 0;
      const untouched = !pending && reason !== 'unconfirmed_edit' && zeroEdits && movedDist < 0.15;
      const dryInterrupted = !pending && reason === 'interrupted' && zeroEdits;
      const effects = pending || reason === 'unconfirmed_edit' ? 'unknown'
        : (reached || untouched || dryInterrupted) ? 'confirmed' : 'partial';
      const diagStats = reason === 'search_budget' ? (extraDiag ?? asyncState.lastBudgetInfo ?? asyncState.lastPlanStats) : null;
      const offered = diagStats?.offered, admitted = diagStats?.admitted, evicted = diagStats?.evicted, expanded = diagStats?.expanded;
      return {
        reached, partial: !reached, effects, dispatched: ex!.inputsSent > 0, basis: 'observed_pose', pos, frontier: frontier ?? pos,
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
      coveredIds = ids; selected = { id: ids[0], stance: positionOf(stance) };
      return true;
    };

    let invRevision = 0;
    let lastMiningProfileSig = computeMiningProfileSig(host, body, bot, spec.maxBreak);
    let lastEditStockSig = computeEditStockSig(body, spec, lastMiningProfileSig);
    const onInventory = (raw: unknown) => {
      const p = raw && typeof raw === 'object' ? (raw as { epoch?: number }) : null;
      if (p?.epoch != null && p.epoch !== epoch) return;
      const nextMiningSig = computeMiningProfileSig(host, body, bot, spec.maxBreak);
      if (nextMiningSig === null || nextMiningSig !== lastMiningProfileSig) {
        lastMiningProfileSig = nextMiningSig;
        memory.invalidateMiningCache?.();
      }
      const nextStockSig = computeEditStockSig(body, spec, nextMiningSig);
      if (!ex!.pendingWrite && (nextStockSig === null || nextStockSig !== lastEditStockSig)) {
        lastEditStockSig = nextStockSig; invRevision++;
      } else if (nextStockSig !== null) {
        lastEditStockSig = nextStockSig;
      }
    };
    const update = (raw: unknown) => {
      if (!raw || typeof raw !== 'object') return;
      const p = raw as ServerBlockUpdate;
      if (p.epoch !== epoch || (p.dimension !== undefined && p.dimension !== dimension) || host.dimension() !== dimension) return;
      if (p.pos) { base.invalidatePos?.(p.pos); terrain.invalidatePos?.(p.pos); }
      if (ex!.serverBlock(p) && p.pos) triedExits.edited(p.pos);
      if (!probe && p.pos) memory.serverBlock(p);
    };
    const chunk = (raw: unknown, load = false) => {
      const p = raw && typeof raw === 'object' && 'x' in raw && 'z' in raw ? (raw as ExecutorVec3) : null;
      ex!.invalidate(p, true, load);
      if (!p) { base.clearSubchunkCache?.(); terrain.clearSubchunkCache?.(); }
      else { const cx = Math.floor(p.x / 16), cz = Math.floor(p.z / 16); base.invalidateColumn?.(cx, cz); terrain.invalidateColumn?.(cx, cz); }
      if (probe) return;
      if (!p) { memory.edges.clear(); return; }
      const cx = Math.floor(p.x / 16), cz = Math.floor(p.z / 16);
      for (const [k, { from, to, bounds }] of memory.edges) {
        const x0 = bounds?.[0] ?? Math.min(from.x, to.x) - 1, x1 = bounds?.[3] ?? Math.max(from.x, to.x) + 2;
        const z0 = bounds?.[2] ?? Math.min(from.z, to.z) - 1, z1 = bounds?.[5] ?? Math.max(from.z, to.z) + 2;
        if (cx >= Math.floor(x0 / 16) && cx <= Math.floor(x1 / 16) && cz >= Math.floor(z0 / 16) && cz <= Math.floor(z1 / 16)) memory.edges.delete(k);
      }
    };
    const onChunkLoad = (p: unknown) => chunk(p, true), onChunkUnload = (p: unknown) => chunk(p, false);
    const pull = () => {
      if (probe) { ex!.invalidate(null); return; }
      const listenerCount = typeof bot.listenerCount === 'function' ? bot.listenerCount('forcedMove') : null;
      ex!.correct({ listenerCount });
    };
    const entity = () => ex!.entityChanged();
    body.on?.('serverBlock', update); body.on?.('serverInventory', onInventory);
    body.on?.('reflexPause', onReflexPause); body.on?.('reflexResume', onReflexResume);
    bot.on('forcedMove', pull);
    bot.on('chunkColumnLoad', onChunkLoad); bot.on('chunkColumnUnload', onChunkUnload);
    for (const e of ['entityMoved', 'entitySpawn', 'entityGone']) bot.on(e, entity);

    const triedExit = (from: StancePos | null | undefined, to: StancePos, goalKey?: unknown) =>
      Boolean(from && typeof goalKey === 'string' && triedExits.has(from, to, goalKey));
    const snapshotTargets = (): ExecutorVec3[] | null => (goal.snapshot && goal.directTargets ? goal.directTargets().map(positionOf) : null);
    const targetsShifted = (saved: readonly ExecutorVec3[] | null) => {
      if (!saved) return false;
      const liveTargets = goal.directTargets?.() ?? [];
      return liveTargets.length !== saved.length || liveTargets.some((p, idx) => distance(p, saved[idx]) > 0.5);
    };
    const { makePlan, canSpliceSuffix, startSuffixJob, tryLocalRepair } = createEnginePlanner({
      host, base, terrain, ex, goal, spec, edits, memory, scopedMemory, dimension, probe, ctx, timing, now, end, effectiveEnd, guard,
      flatArea, checkPickupPath, eligible, permittedEdge, recentVisits,
      getInvRevision: () => invRevision, getLastMiningProfileSig: () => lastMiningProfileSig, getRejectedOrigin: () => rejectedOrigin,
      triedExit, targetsShifted, snapshotTargets, awaitPlan,
    });
    const cancelBackground = async () => {
      if (!asyncState.background) return;
      asyncState.background.stopped = true;
      const p = asyncState.background.promise;
      asyncState.background = null;
      await p;
    };

    let plan: EnginePlan | null = null;
    const adopt = (val: EnginePlan) => {
      plan = val; stage = plan.stage; blocker = plan.blocker;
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
        selected = { id: coveredIds[0], stance: rawStance ? positionOf(rawStance) : null };
        exact = Boolean(plan.exact);
      }
    };
    const markPrefix = (p: EnginePlan) => {
      if (!p.progressWitness || !p.path || !p.goalKey) return;
      for (const e of p.path) triedExits.remember(e.from, e, p.goalKey, ex!.changeSeq, edgeCorridorBounds(e.from, e));
    };
    const rememberFailedExit = (edge: EngineEdge | undefined, failedPlan: EnginePlan, scope = failedPlan.goalKey, reason?: string) => {
      const from = edge?.from;
      if (!from || !edge) return;
      const bounds = edgeCorridorBounds(from, edge);
      if (!ex!.corridorChanged(failedPlan.seq, bounds) && !memory.has(from, edge, edge.signature ?? 0, scope ?? '', terrain)) {
        memory.remember(from, edge, edge.signature ?? 0, bounds, scope ?? '', terrain, reason);
      }
    };
    const canAdvance = (p: EnginePlan | null | undefined) => canAdvancePrefix(p, triedExit, edgeHasEdit);
    const startSuffix = () => { const job = startSuffixJob(plan); if (job) asyncState.background = job; };

    let steppedSinceLastOsc = false, localRepairs = 0, isRepairedPlan = false, repairEndIdx = 0;
    let lastZoneReplanSig: string | null = null;
    const execute = () => executeEnginePlan({
      host, terrain, ex: ex!, goal, spec, flatArea, eligible, eligibleWater, permittedEdge, guard,
      getPlan: () => plan, getInvRevision: () => invRevision, getBackground: () => asyncState.background,
      clearBackground: () => { asyncState.background = null; }, adopt, startSuffix, canAdvance, canSpliceSuffix,
      markPrefix, verifiedSegment, snapshotTargets, noteVisit,
      onStepped: () => { steppedSinceLastOsc = true; },
      onEdgeCompleted: (nextIdx, pose) => {
        if (!isRepairedPlan || nextIdx >= repairEndIdx) { localRepairs = 0; isRepairedPlan = false; }
        lastZoneReplanSig = null;
        frontier = observed = pose;
      },
    });

    let graceTimer: ReturnType<typeof setTimeout> | null = null, timer: ReturnType<typeof setTimeout> | null = null, timerDisposed = false;
    const scheduleDeadlineTimer = (delayMs: number) => {
      if (timerDisposed || !Number.isFinite(baseEnd)) return;
      timer = setTimeout(() => {
        if (timerDisposed) return;
        const rem = effectiveEnd() - now();
        if (ctx.isReflexPaused?.() || rem > 5) { scheduleDeadlineTimer(Math.max(50, rem)); return; }
        const grace = resolvePendingWriteGraceMs(ex, now(), MOVE_TIMEOUT_CONFIRM_GRACE_MS);
        if (grace > 0) graceTimer = setTimeout(() => deadline.abort(), grace);
        else deadline.abort();
      }, Math.max(0, delayMs));
    };
    if (Number.isFinite(baseEnd)) scheduleDeadlineTimer(Math.max(0, effectiveEnd() - now()));

    try {
      guard();
      if (goal.escape) {
        const hazard = ex.motion.hazard();
        if (hazard !== goal.escape) {
          if (goal.escape === 'drowning' && hazard === null && ex.motion.waterCell() && !isStableWaterExit(terrain, bot.entity, ex.motion)) {
            if (probe) return result(false, null, ex.motion.findHazardExit('drowning') ? 'route_available' : 'no_escape');
            return await ex.motion.escape('drowning') ? result(true) : result(false, 'hazard');
          }
          return result(false, 'hazard_changed');
        }
        if (probe) return result(false, null, ex.motion.findHazardExit(hazard) ? 'route_available' : 'no_escape');
        return await ex.motion.escape(hazard) ? result(true) : result(false, 'hazard');
      }
      let directTried = false, prevRoundSig: string | null = null, scaffoldSyncTried = false, recenterFails = 0;
      let prevRoundTargets = snapshotTargets(), oscBaselineRecorded = false;
      const oscillation = ctx.oscillation ?? new GlobalOscillationWatchdog({ maxStagnantRounds: 4 });
      const directArrived = (!flatArea && (goal.selection !== 'max_coverage' || goal.maxCoverage === 1))
        ? (st: LocoStance) => Boolean(st && stoppedAtLivePose(ex!, terrain, goal, st) && (!goal.prefersCover?.() || goal.isOccluded?.(st, terrain)) && live(st).length)
        : undefined;

      for (let round = 0; round < 64; round++) {
        guard();
        if (edits.broken + edits.placed + edits.opened > 0 || ex.changeSeq > 0) goal.invalidatePreScreen?.();
        const hazard = ex.motion.hazard();
        const allowDrowning = Boolean((ctx as { allowDrowningHazard?: boolean }).allowDrowningHazard);
        if (hazard && !(hazard === 'drowning' && allowDrowning) && (flatArea || probe || !(await ex.motion.escape(hazard)))) {
          return result(false, 'hazard');
        }
        if (flatArea && !flatArea(ex.pose()!)) return result(false, 'no_stance');
        let stance = ex.stance();
        if (!probe && !stance) {
          const settleTicks = goal.kind === 'retreat' ? 12 : 14;
          let stallTicks = 0, groundedTicks = 0, prevY = ex.pose()!.y;
          for (let i = 0; !stance && i < settleTicks; i++) {
            if (bot.entity.onGround !== false && ++groundedTicks > 5) break;
            await ex.tick(); stance = ex.stance();
            if (stance) break;
            if (goal.kind === 'retreat') {
              const curY = ex.pose()!.y, nextVy = bot.entity.velocity?.y ?? 0;
              if (Math.abs(curY - prevY) < 1e-4 && Math.abs(nextVy) < 1e-3) { if (++stallTicks >= 2) break; } else stallTicks = 0;
              prevY = curY;
            }
          }
          if (!stance && bot.entity.onGround !== false && !flatArea) { await ex.recover(cell(ex.pose()!), null).catch(() => {}); stance = ex.stance(); }
        }
        if (!stance) {
          const atPose = terrain.at(ex.pose()!);
          return atPose.fenced ? result(false, 'write_fence') : atPose.loaded ? result(false, 'no_stance', 'start_unsettled') : result(false, 'unloaded');
        }
        const curTargets = snapshotTargets();
        if (prevRoundTargets && curTargets && (curTargets.length !== prevRoundTargets.length || curTargets.some((p, idx) => distance(p, prevRoundTargets![idx]) >= 1.5))) {
          directTried = false; oscBaselineRecorded = false; prevRoundTargets = curTargets;
        }
        const tKeys = curTargets?.map(key).join(';') ?? '';
        const roundSig = `${stanceBucket(stance)}|${ex.changeSeq}|${policyRevisionOf(host.blockPolicy)}|${edits.broken},${edits.placed},${edits.opened}|${invRevision}|${memory.edges.size}|${Number(Boolean(rejectedOrigin))}|${tKeys}`;
        if (!plan && roundSig === prevRoundSig) {
          return result(false, 'search_budget', 'search_budget', { ...(asyncState.lastBudgetInfo ?? {}), subCause: 'round_limit' });
        }
        prevRoundSig = roundSig;
        if (!probe) {
          const curH = goal.lowerBound ? goal.lowerBound(stance) : (goal.heuristic?.(stance) ?? 0);
          if (!oscBaselineRecorded) { oscillation.record(stance, curH, edits.broken + edits.placed + edits.opened); oscBaselineRecorded = true; }
          else if (steppedSinceLastOsc) {
            steppedSinceLastOsc = false;
            if (oscillation.record(stance, curH, edits.broken + edits.placed + edits.opened).oscillating) {
              return result(false, 'oscillation_loop', 'oscillation_loop', { ...(asyncState.lastBudgetInfo ?? {}), subCause: 'round_limit' });
            }
          }
        }
        frontier = observed = ex.pose();
        const deferExposedForCover = goal.kind === 'retreat' && goal.prefersCover?.() && !goal.isOccluded?.(stance, terrain) && !coverTried;
        if (deferExposedForCover) coverTried = true;
        if (!deferExposedForCover && stoppedAtLivePose(ex, terrain, goal, stance) &&
            (goal.selection === 'first' || (probe && goal.selection === 'work_local') || goal.maxCoverage === 1 || live(stance).length >= goal.upperBound(terrain)) &&
            arrive(stance)) return result(true);

        if (!directTried && (goal.selection !== 'max_coverage' || goal.maxCoverage === 1) && goal.kind !== undefined && ['pickup', 'engage', 'retreat'].includes(goal.kind)) {
          directTried = true; timing.directAttempts++;
          const aim = directAim(ex, goal, stance, { avoidDrops: host.excludedDrops?.() ?? [] });
          if (aim) {
            if (probe) {
              coveredIds = goal.liveIds({ ...bot.entity, position: aim.aim }, aim, terrain);
              selected = { id: coveredIds[0], stance: positionOf(aim) };
              return result(false, null, 'route_available');
            }
            verifiedSegment(); steppedSinceLastOsc = true;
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
          return result(false, null, plan.path?.some((e) => edgeHasEdit(e)) ? 'edit_candidate' : 'route_available');
        }
        if (!scaffoldSyncTried && spec.maxPlace > edits.placed && host.refreshScaffolds &&
            (plan.reason === 'missing_scaffold' || plan.path?.some((e) => e.toPlace?.length))) {
          scaffoldSyncTried = true;
          if (await host.refreshScaffolds(ex.ctx)) { plan = null; prevRoundSig = null; continue; }
        }
        if (plan.kind === 'failure' && !canAdvance(plan)) plan = { ...plan, path: undefined };
        const firstEdge = plan.path?.[0];
        if (firstEdge && stance.recenter && goal.kind !== 'retreat' &&
            !canEnterEdgeDirectly(ex, terrain, spec, eligible, stance, firstEdge) &&
            !canEnterHorizontalDigDirectly(ex, stance, firstEdge)) {
          if (ex.snapshotChanged(plan)) { plan = null; continue; }
          if (!(await ex.motion.recenter(stance)) || (flatArea && !flatArea(ex.pose()!))) {
            if (!flatArea && recenterFails < 1) { recenterFails++; await ex.recover(stance, firstEdge).catch(() => {}); prevRoundSig = null; plan = null; continue; }
            return result(false, 'no_stance', 'start_unsettled');
          }
        }
        startSuffix();
        const failed = await execute();
        if (failed) {
          ex.releaseBridgeCarry();
          const isDescend = failed.edge.motion === 'swim_down' || failed.edge.motion === 'dive';
          ex.clear(!isDescend && transientReasons.has(failed.reason) ? { keepWaterBuoyancy: true, descend: false } : undefined);
          await cancelBackground();
          lastReason = failed.reason;
          noteVisit(failed.from ?? stance);
          if (failed.reason === 'no_stance') return result(false, 'no_stance', 'start_unsettled');
          if (failed.reason === 'recenter_failed') {
            if (recenterFails < 2) { recenterFails++; await ex.recover(failed.from ?? stance, failed.edge).catch(() => {}); prevRoundSig = null; plan = null; continue; }
            return result(false, 'no_stance', 'start_unsettled');
          }
          if (failed.reason === 'zone_denied' && !ex.pendingWrite && !(failed.edge.bridge && ex.bridgeBrake && !ex.bridgeCarry)) {
            const zoneSig = `${stanceBucket(failed.from ?? stance)}|${policyRevisionOf(host.blockPolicy)}`;
            if (zoneSig !== lastZoneReplanSig) {
              lastZoneReplanSig = zoneSig;
              prevRoundSig = null;
              isRepairedPlan = false;
              plan = null;
              continue;
            }
            return result(false, 'zone_denied');
          }
          if ((failed.edge.bridge && ex.bridgeBrake && !ex.bridgeCarry) || !transientReasons.has(failed.reason)) return result(false, failed.reason);
          const repaired = await tryLocalRepair(failed, plan!, failed.index ?? 0, localRepairs);
          if (repaired) { localRepairs++; isRepairedPlan = true; repairEndIdx = repaired.repairEndIdx; plan = repaired.plan; prevRoundSig = null; continue; }
          const recCellKey = failed.from ? key(cell(failed.from)) : null;
          if (recCellKey && !recoveredCells.has(recCellKey) && failed.reason === 'stuck' && failed.from && !flatArea && !goal.allowsEdge) {
            recoveredCells.add(recCellKey);
            const before = ex.pose()!;
            await ex.recover(failed.from, failed.edge);
            rememberFailedExit(failed.edge, plan!, plan!.goalKey, failed.reason);
            if (distance(ex.pose()!, before) > 0.08) { prevRoundSig = null; plan = null; continue; }
          }
          if (failed.reason === 'correction') {
            const { edge } = failed, id = memory.id(edge.from, edge, plan!.goalKey ?? ''), seq = correctedExits.get(id);
            if (seq === undefined || ex.corridorChanged(seq, edgeCorridorBounds(edge.from, edge))) {
              correctedExits.set(id, ex.changeSeq); prevRoundSig = null; plan = null; continue;
            }
          }
          if (failed.reason === 'changed' && failed.departure && distance(ex.pose()!, failed.departure) > 0.2) { prevRoundSig = null; plan = null; continue; }
          if (!failed.from?.recenter || failed.reason !== 'changed') rememberFailedExit(failed.edge, plan!, plan!.goalKey, failed.reason);
          isRepairedPlan = false; plan = null; continue;
        }
        localRepairs = 0; isRepairedPlan = false;
        const donePlan = plan!;
        if (donePlan.kind === 'prefix' || (donePlan.kind === 'failure' && donePlan.path?.length)) markPrefix(donePlan);
        if (donePlan.kind !== 'failure' || donePlan.path?.length) lastReason = null;
        if (donePlan.kind === 'failure') {
          if (donePlan.reason === 'unloaded' && donePlan.path?.length && ex.changeSeq !== donePlan.seq) { plan = null; continue; }
          const curAfter = ex.stance();
          if (goal.kind === 'retreat' && goal.prefersCover?.() && !goal.requireCover && curAfter && arrive(curAfter)) { frontier = ex.pose(); return result(true); }
          if (donePlan.reason === 'search_budget' && donePlan.subCause !== 'trip_deadline' && donePlan.path?.length && curAfter) {
            const totalEditsNow = edits.broken + edits.placed + edits.opened;
            if ((lastBudgetProgressPose ? distance(curAfter, lastBudgetProgressPose) : Infinity) < 0.5 && totalEditsNow === lastBudgetProgressEdits) noProgressBudgetRounds++;
            else { noProgressBudgetRounds = 0; lastBudgetProgressPose = { ...curAfter }; lastBudgetProgressEdits = totalEditsNow; }
            if (noProgressBudgetRounds < (goal.kind === 'pickup' ? 1 : spec.mode === 'safe' ? 2 : 3)) { plan = null; continue; }
          }
          const noRoute = donePlan.reason === 'no_stance' || donePlan.reason === 'no_path';
          const fallback = noRoute && lastReason !== 'changed' ? lastReason : null;
          const reason = fallback === 'stuck' ? (donePlan.reason ?? 'no_path') : (fallback ?? donePlan.reason ?? 'no_path');
          const budgetDiag = reason === 'search_budget' ? {
            subCause: safeSubCause(donePlan.subCause) ?? asyncState.lastBudgetInfo?.subCause ?? 'plan_wall',
            offered: donePlan.offered ?? asyncState.lastBudgetInfo?.offered, admitted: donePlan.admitted ?? asyncState.lastBudgetInfo?.admitted,
            evicted: donePlan.evicted ?? asyncState.lastBudgetInfo?.evicted, expanded: donePlan.expanded ?? asyncState.lastBudgetInfo?.expanded,
          } : null;
          return result(false, reason, fallback === 'stuck' ? 'stalled' : reason === 'no_stance' ? 'no_goal_stance' : reason, budgetDiag);
        }
        if (donePlan.kind === 'prefix') {
          const lastEdge = donePlan.path?.at(-1);
          const keepWaterBuoyancy = Boolean(lastEdge?.medium === 'water' && lastEdge.motion !== 'swim_down' && lastEdge.motion !== 'dive');
          if (!asyncState.background) { ex.clear(keepWaterBuoyancy ? { keepWaterBuoyancy: true, descend: false } : undefined); plan = null; continue; }
          const job = asyncState.background;
          if (!job.result) ex.clear(keepWaterBuoyancy ? { keepWaterBuoyancy: true, descend: false } : undefined);
          const { value: nextVal, error } = await awaitPlan(() => job.promise);
          asyncState.background = null;
          if (error) throw error;
          plan = nextVal && (!(nextVal.kind === 'failure' && nextVal.reason === 'search_budget') || canAdvance(nextVal)) && canSpliceSuffix(job, nextVal, ex.stance()) ? nextVal : null;
          continue;
        }
        const st = ex.stance();
        if (st && stoppedAtLivePose(ex, terrain, goal, st) && arrive(st)) { frontier = ex.pose(); return result(true); }
        if (st) {
          const aim = directAim(ex, goal, st, { fine: true, avoidDrops: host.excludedDrops?.() ?? [] });
          if (aim) {
            steppedSinceLastOsc = true;
            const r = await ex.motion.followGround([aim], st, { direct: true, arrived: directArrived });
            const stNow = ex.stance();
            if (r.reached && stNow && arrive(stNow)) { frontier = ex.pose(); return result(true); }
          }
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
      if (expired() && !ctx.signal?.aborted && !(err instanceof NavigationStop && err.reason === 'search_budget')) return result(false, 'move_timeout');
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
      try {
        if (!probe) {
          if (body.session) body.session.navActive = false;
          ex.releaseBridgeCarry();
          const keepBuoyancy = Boolean(
            !ctx.signal?.aborted && !ctx.softYieldSignal?.aborted &&
            epoch === body.epoch && host.dimension() === dimension &&
            ex.canKeepWaterBuoyancy()
          );
          ex.clear(keepBuoyancy ? { keepWaterBuoyancy: true, descend: false } : undefined);
          if (keepBuoyancy && body.session) body.session.buoyancyOwnsJump = true;
        }
      } catch { /* Controls may already be disconnected. */ }
      try { await cancelBackground(); } finally {
        body.off?.('serverBlock', update); body.off?.('serverInventory', onInventory);
        body.off?.('reflexPause', onReflexPause); body.off?.('reflexResume', onReflexResume);
        bot.off('forcedMove', pull);
        bot.off('chunkColumnLoad', onChunkLoad); bot.off('chunkColumnUnload', onChunkUnload);
        for (const ev of ['entityMoved', 'entitySpawn', 'entityGone']) bot.off(ev, entity);
      }
    }
  }
}
