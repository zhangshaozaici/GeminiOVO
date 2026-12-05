import { setImmediate as yieldTurn } from 'node:timers/promises';
import { AStar, searchPath } from './search.js';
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
} from './prefix-policy.js';

const WORK_EXTRA_MS = 2000 / 4.317;
const SLICE_MS = 3;
const MAX_LABELS = 24000;
const H_WEIGHT = 1.35;
const STAGE = 'unified';
export const BARITONE_COEFFICIENTS = Object.freeze([1.5, 2.0, 2.5, 3.0, 4.0, 5.0, 10.0]);

function withPlanMeta(plan: any, { witness, stats }: Record<string, any> = {}) {
  const path = plan.path ?? [], tail = path.at(-1);
  const goalReached = plan.kind === 'goal';
  const edits = { broken: 0, placed: 0, opened: 0 };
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

function estimateBuriedRockPace(moves: any, start: any, goal: any, gRef: any) {
  const t = moves?.terrain;
  if (!t || typeof t.at !== 'function' || !gRef ||
      !Number.isFinite(gRef.x) || !Number.isFinite(gRef.y) || !Number.isFinite(gRef.z)) return 0;
  const isSolidRock = (b: any) => Boolean(b && b.loaded && !b.fenced && !b.isAir && !b.isWaterVolume &&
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
  const quote = typeof moves.digPrice === 'function'
    ? moves.digPrice(t, start, refCell, bRef, start.remainingTools, start.hand)
    : { price: 300 };
  if (!quote || !Number.isFinite(quote.price) || quote.price < 0) return 0;
  const tail = Number.isFinite(moves.digConfirmTailMs) && moves.digConfirmTailMs >= 0 ? moves.digConfirmTailMs : 180;
  const solidRatio = (nearSolid / 27) * (interiorTotal ? interiorSolid / interiorTotal : 1);
  return Math.min(350, Math.max(0, (quote.price + tail + 180) * 0.55 * solidRatio));
}

export class TripPlanner {
  spec: any;
  timing: any;
  now: any;
  guard: any;
  onSearch: any;
  onSlice: any;
  deadlineMs: any;
  regions: any;
  clock: () => number;

  constructor({ spec, timing, now, guard, onSearch, onSlice, deadlineMs = Infinity, regions }: Record<string, any>) {
    Object.assign(this, { spec, timing, now, guard, onSearch, onSlice, deadlineMs, regions });
    this.clock = () => performance.now();
  }

  async plan(
    start: any,
    moves: any,
    goal: any,
    { prefix = false, allowEditPrefix = true, invalid = () => false, stopped = () => false, triedExit = (_from?: any, _to?: any) => false }: Record<string, any> = {}
  ) {
    const { timing, spec, clock, now } = this;
    const terrainEdit = spec.maxBreak > 0 || spec.maxPlace > 0;
    const battle = goal.kind === 'engage' && goal.combat !== false;
    const wallStart = now(), cpuStart = timing.cpuMs;
    const primaryTimeoutMs = battle ? 350 : Math.min(500, spec.searchTimeoutMs);
    const wallEnd = Math.min(this.deadlineMs, wallStart + (battle ? 350 : spec.searchTimeoutMs));
    const cpuEnd = cpuStart + (battle ? 300 : spec.searchTimeoutMs);
    const anchored = moves.initial?.(start) ?? start;
    const upper = Math.max(1, goal.upperBound(moves.terrain), terrainEdit ? goal.maxCoverage ?? 1 : 0);
    const guideY = goal.guideY?.(anchored, moves.terrain);
    const nearRef = goal.kind === 'overland' ? goal.journeySpec : goal.kind === 'level' ? goal.journeySpec?.near : null;
    const gRef = goal.point ?? goal.targets?.[0] ?? (!battle && goal.kind !== 'retreat' ? goal.directTargets?.()?.[0] : null) ??
      (Number.isFinite(guideY)
        ? (nearRef && Number.isFinite(nearRef.x) && Number.isFinite(nearRef.z)
          ? { x: nearRef.x, y: guideY, z: nearRef.z }
          : { ...anchored, y: guideY })
        : null);
    const guideTarget = gRef && moves.graph?.identify({ x: Math.floor(gRef.x), y: gRef.y, z: Math.floor(gRef.z) });
    const portalBudgetMs = Math.max(0, Math.min(2, wallEnd - now()));
    const portal = guideTarget && (this.regions?.routeHint
      ? this.regions.routeHint(anchored, guideTarget, clock, clock() + portalBudgetMs)
      : this.regions?.hint(anchored, guideTarget, clock, clock() + portalBudgetMs));
    const portalToGoal = portal?.to && gRef ? distance(portal.to, gRef) : 0;
    const portalSpan = portal?.from && portal?.to ? distance(portal.from, portal.to) : 0;
    const pace = moves.sprintAvailable ? 1000 / 5.612 + 10 : 1000 / 4.317 + 35;
    const rock = spec.mode === 'wilderness' && (goal.selection === 'first' || goal.selection === 'work_local')
      ? estimateBuriedRockPace(moves, anchored, goal, gRef)
      : 0;
    const h = (p: any) => {
      const dy = gRef ? gRef.y - p.y : 0;
      let lb = Math.max(goal.lowerBound(p), goal.kind === 'surface' ? dy : 0);
      if (portal?.from && portal?.to && gRef) {
        const dGoal = distance(p, gRef);
        if (dGoal > portalToGoal + 1.5) {
          const viaPortal = distance(p, portal.from) + portalSpan + portalToGoal;
          lb = Math.max(lb, Math.min(viaPortal, lb + Math.min(4, Math.max(0, viaPortal - dGoal) * 0.25)));
        }
      }
      const grade = (dy > 0 ? 160 : 120) + rock;
      return (lb * (pace + rock) + Math.min(lb, Math.abs(dy)) * grade) * H_WEIGHT;
    };
    const notify = (status: any) => this.onSearch?.({ stage: STAGE, status, expanded: timing.expanded, searches: timing.searches });
    timing.searches++;
    notify('started');

    const failure = (reason: any, subCause?: any) => {
      const info = moves.failureInfo?.();
      return { kind: 'failure', reason, ...(subCause && { subCause }), ...(info?.[0] === reason && { blocker: info[1].pos }) };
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

    const view = (p: any) => moves.terrainFor?.(p) ?? moves.terrain;
    const startH = h(anchored);
    const work = goal.selection === 'work_local', workExtraMs = goal.workExtraMs ?? WORK_EXTRA_MS;

    const runPass = async ({
      searchStart,
      passMoves,
      dominates,
      maxBucket,
      passWallEnd,
      passCpuEnd,
      allowPrefixPass,
    }: {
      searchStart: any;
      passMoves: any;
      dominates: ((a: any, b: any) => boolean) | undefined;
      maxBucket: number;
      passWallEnd: number;
      passCpuEnd: number;
      allowPrefixPass: boolean;
    }) => {
      const frontierTracker = new BoundedFrontierTracker(16);
      const search = new AStar({
        start: searchStart,
        neighbors: (p: any) => passMoves.neighbors(p),
        heuristic: h,
        key: stanceBucket,
        dominates,
        maxBucket,
        onEvict: (k: any) => frontierTracker.remove(k),
        ...(portal && { tieBreak: (p: any) => distance(p, portal.from) }),
      });

      let best: any = null, first: any = null, checking: any = null, portalNode: any = null, outcome: any = null, witness: any = null;
      let seekContinuation = false;
      const select = (exact: any) => ({ kind: 'goal', path: searchPath(best.node), cost: best.node.g, match: best.match, exact });
      const passFailure = (reason: any, subCause?: any) => {
        const info = passMoves.failureInfo?.();
        return { kind: 'failure', reason, ...(subCause && { subCause }), ...(info?.[0] === reason && { blocker: info[1].pos }) };
      };
      const testStance = (node: any, match: any, cpu: any) => {
        if (!match.count || (best && (match.count < best.match.count || (match.count === best.match.count && node.g >= best.node.g)))) return;
        if (isPillarEdge(node.data) && isPillarEdge(node.parent?.data)) {
          const outlet = passMoves.pillarOutlet(node.data);
          if (!outlet) return;
          node.data.outlet = outlet;
        }
        first ??= { at: now(), cpu, g: node.g };
        if (work && node.g > first.g + workExtraMs) return;
        best = { node, match };
        if (goal.selection === 'first' || match.count >= upper) outcome = select(true);
      };

      const bestSoFar = new Array(BARITONE_COEFFICIENTS.length).fill(null);
      const bestSoFarScore = BARITONE_COEFFICIENTS.map((c) => c * startH);
      const recordBestSoFar = (node: any) => {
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
      const consider = (node: any) => {
        const { data: p, parent } = node;
        if (!parent) return;
        const cls = classifyPrefixEdge(p, passMoves.spec ?? spec);
        node.unwritten = (parent.unwritten ?? !parent.parent) && cls.dry;
        node.prefixable = (parent.prefixable ?? !parent.parent) && cls.prefixable;
        if (node.unwritten && portal && stanceBucket(p.from) === stanceBucket(portal.from) &&
            stanceBucket(p) === stanceBucket(portal.to)) portalNode = node;
        recordBestSoFar(node);
        if (node.prefixable) frontierTracker.offer(node);
        else frontierTracker.remove(node.key);
      };
      const segment = (node: any, w: any, next: any = null, { allowSafePlace = false, allowClosedCut = false }: Record<string, any> = {}) =>
        evaluatePrefixSegment(node, w, {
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

      const checked = (node: any) => Boolean(
        node?.prefixable &&
        node.parent &&
        search.best.get(node.key) === node &&
        (search.open.indices.has(node.key) || search.active === node) &&
        !triedExit(node.data.from, node.data)
      );
      const portalCut = () => portalNode && search.best.get(portalNode.key) === portalNode &&
        segment(portalNode, { kind: 'portal', portal: portal.kind });
      const bestSoFarCut = ({ allowSafePlace = true, allowClosedCut = true, dryOnly = false }: Record<string, any> = {}) => {
        for (let idx = 0; idx < BARITONE_COEFFICIENTS.length; idx++) {
          const cand = bestSoFar[idx];
          if (!cand || search.best.get(cand.key) !== cand) continue;
          const isClosed = search.closed.has(cand.key);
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
          if (cut && cut.path.length && (!dryOnly || !cut.path.some(edit)) && (startH <= 0.1 || h(cut.path.at(-1)) < startH - 0.1)) return cut;
        }
        return null;
      };
      const entranceCut = (next: any, onBudget = false) => {
        const targetNode = next.parent?.parent ? next.parent : next;
        const nextEdge = targetNode === next ? null : next.data;
        const cut = segment(targetNode, { kind: 'loaded_entrance' }, nextEdge, {
          allowSafePlace: onBudget,
          allowClosedCut: onBudget || targetNode === next,
        });
        if (!cut) return null;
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
          let bestOpen: { key: unknown; h: number; g: number; order: number } | null = null;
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
            if (cut && !cut.path.some(edit)) return cut;
          }
          const baritone = bestSoFarCut({ allowSafePlace: true, allowClosedCut: true });
          if (baritone) return baritone;
        }
        if (!onBudget) {
          for (const next of options) {
            if (!next.parent?.parent || !next.parent.unwritten) continue;
            const cut = entranceCut(next, onBudget);
            if (cut && !cut.path.some(edit)) return cut;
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

      while (!outcome) {
        if (stopped() || invalid()) { outcome = { kind: stopped() ? 'discarded' : 'invalid' }; break; }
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
            outcome = best ? select(false) : passFailure(
              'search_budget',
              curNow >= this.deadlineMs ? 'trip_deadline' : curNow >= passWallEnd ? 'plan_wall' : cpu >= passCpuEnd ? 'plan_work' : 'label_limit'
            );
            break;
          }
          if (first && work && (cpu - first.cpu >= 80 || curNow - first.at >= 120)) { outcome = select(false); break; }
          if (checking) {
            const { node, iter, ids } = checking, { done, value } = iter.next();
            if (value) ids.push(value.id);
            if (done) { checking = null; testStance(node, { ids, count: ids.length }, cpu); forceClock = true; }
          } else {
            const next = search.next();
            if (next.status === 'exhausted') { outcome = best ? select(true) : passFailure(passMoves.failure?.() ?? 'no_stance'); break; }
            if (next.status === 'working') {
              const node = next.offered;
              if (node && search.best.get(node.key) === node) {
                consider(node);
                if (this.regions && !node.data.changes?.size && node.data.from && !node.data.occupied) {
                  this.regions.observe(node.data.from, node.data);
                }
                if (seekContinuation) {
                  const canCutNow = allowEditPrefix && (curNow - wallStart) >= primaryTimeoutMs;
                  const shouldBreak = (portalNode === node && portalCut()) ||
                    (checked(node) && (canCutNow
                      ? Boolean(entranceCut(node))
                      : Boolean(node.parent?.parent && node.parent.unwritten && (() => { const c = entranceCut(node, false); return Boolean(c && !c.path.some(edit)); })())));
                  if (shouldBreak) { forceClock = true; break; }
                }
              }
            } else {
              const { node } = next;
              frontierTracker.remove(node.key);
              timing.expanded++;
              forceClock = true;
              if (first && work && node.f > first.g + workExtraMs) { outcome = select(false); break; }
              const t = view(node.data);
              if (goal.matchSteps) checking = { node, ids: [], iter: goal.matchSteps(node.data, t) };
              else testStance(node, goal.match(node.data, t), cpu);
            }
          }
          if (forceClock || iterSteps <= 8 || (iterSteps & 7) === 0 || outcome) {
            elapsed = clock() - at;
          }
        } while (!outcome && elapsed < SLICE_MS);

        // Account all prefix evaluation inside the same slice timing so cpuMs is honest.
        const primaryHit = (now() - wallStart) >= primaryTimeoutMs;
        const ready = (timing.cpuMs + Math.max(0, clock() - at) - cpuStart >= spec.firstSegmentMs) &&
          (spec.firstSegmentMs < 20 || timing.slices >= 1 || primaryHit || timing.expanded >= 64);
        if (!outcome && !best && allowPrefixPass && ready) {
          const cut = liveEntrance(false, allowEditPrefix && primaryHit) ?? (allowEditPrefix && primaryHit ? bestSoFarCut() : null);
          if (cut) {
            const { witness: w, ...leg } = cut;
            outcome = { kind: 'prefix', ...leg };
            witness = w;
          } else {
            seekContinuation = true;
          }
        }

        elapsed = Math.max(0, clock() - at);
        timing.cpuMs += elapsed;
        timing.slices++;
        timing.maxSliceMs = Math.max(timing.maxSliceMs, elapsed);
        this.onSlice?.(elapsed);
        if (first && work) {
          timing.refinementCpuMs = Math.max(timing.refinementCpuMs ?? 0, timing.cpuMs - first.cpu);
          timing.refinementWallMs = Math.max(timing.refinementWallMs ?? 0, now() - first.at);
        }
        if (!outcome) await yieldTurn();
      }

      return {
        outcome,
        witness,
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

    let dryFallback: { outcome: any; witness: any } | null = null;
    let totalOffered = 0, totalAdmitted = 0, totalEvicted = 0, totalExpanded = 0, passes = 0;

    if (useTwoPhase) {
      const dryBudgetMs = Math.min(35, Math.floor(spec.searchTimeoutMs * 0.25));
      const dryWallEnd = Math.min(wallEnd, wallStart + dryBudgetMs);
      const dryCpuEnd = cpuStart + dryBudgetMs;
      const drySpec = Object.freeze({ ...spec, maxBreak: 0, maxPlace: 0, allowBridge: false, allowPillar: false });
      const dryMoves = moves.forkView({ spec: drySpec });
      const dryStart = { ...anchored, remainingBreak: 0, remainingBlocks: 0 };
      passes++;
      const dryRes = await runPass({
        searchStart: dryStart,
        passMoves: dryMoves,
        dominates: undefined,
        maxBucket: 4,
        passWallEnd: dryWallEnd,
        passCpuEnd: dryCpuEnd,
        allowPrefixPass: false,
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
      if (dryRes.outcome.kind === 'goal' && (goal.selection !== 'work_local' || dryRes.outcome.exact)) {
        const straightBaselineMs = Math.max(1000, startH / H_WEIGHT);
        if (dryRes.outcome.cost <= straightBaselineMs * 1.8) {
          let outcome = dryRes.outcome;
          let witness = dryRes.witness;
          const path = outcome.path;
          const firstEdit = path.findIndex(edit);
          const end = prefix && firstEdit >= EDIT_HORIZON ? Math.min(firstEdit, EDIT_HORIZON)
            : prefix && firstEdit < 0 ? Math.min(path.length, SEGMENT_EDGES) : path.length;
          if (end < path.length) {
            outcome = { kind: 'prefix', path: path.slice(0, end), cost: outcome.cost, localHorizon: true };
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

    let outcome = mainRes.outcome;
    let witness = mainRes.witness;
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
      const firstEdit = path.findIndex(edit);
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
      const unseen = outcome.reason === 'unloaded' ? moves.failureInfo?.()?.[1].from : null;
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
    const stats = { offered: totalOffered, admitted: totalAdmitted, evicted: totalEvicted, expanded: totalExpanded, passes };
    return withPlanMeta(outcome, { witness, stats });
  }
}
