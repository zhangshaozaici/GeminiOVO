import { elevationCorridor, groundCorridor, waterCorridor } from './corridor.js';
import {
  asEngineErr,
  canEnterEdgeDirectly,
  canEnterHorizontalDigDirectly,
  edgeHasEdit,
  preEquipHotbarForEdge,
  stoppedAtLivePose,
  transientReasons,
  type EngineEdge,
  type EngineHostLike,
  type EnginePlan,
  type EngineTerrainLike,
  type ExecutionFailure,
  type SuffixJob,
} from './engine-helpers.js';
import { NavigationStop, type Executor, type ExecutorVec3 } from './executor.js';
import type { CompiledNavGoal } from './goals.js';
import type { LocoStance } from './locomotion.js';
import { isAllowedPrefixEditWitness } from './prefix-policy.js';
import {
  isZoneDeniedError,
  policyRevisionOf,
  recheckPlannedPathAuthorization,
  verifyNavEdgeAuthorization,
} from './protection-recheck.js';
import { stanceCenter } from './stance-graph.js';
import { distance, key } from './terrain.js';
import type { RouteSpec } from './types.js';

export interface EngineExecutionEnv {
  host: EngineHostLike;
  terrain: EngineTerrainLike;
  ex: Executor;
  goal: CompiledNavGoal;
  spec: RouteSpec;
  flatArea: ((p: ExecutorVec3) => boolean) | undefined;
  eligible: (e: EngineEdge) => boolean;
  eligibleWater: (e: EngineEdge) => boolean;
  permittedEdge: (e: EngineEdge, t: EngineTerrainLike) => boolean;
  guard: () => void;
  getPlan: () => EnginePlan | null;
  getInvRevision: () => number;
  getBackground: () => SuffixJob | null;
  clearBackground: () => void;
  adopt: (p: EnginePlan) => void;
  startSuffix: () => void;
  canAdvance: (p: EnginePlan | null | undefined) => boolean;
  canSpliceSuffix: (job: SuffixJob | null, next: EnginePlan | null | undefined, anchorStance?: LocoStance | null) => boolean;
  markPrefix: (p: EnginePlan) => void;
  verifiedSegment: () => void;
  snapshotTargets: () => ExecutorVec3[] | null;
  noteVisit: (pos: ExecutorVec3 | null | undefined) => void;
  onStepped: () => void;
  onEdgeCompleted: (nextIdx: number, pose: ExecutorVec3 | null) => void;
}

export async function executeEnginePlan(env: EngineExecutionEnv): Promise<ExecutionFailure | null> {
  const { host, terrain, ex, goal, spec, flatArea, eligible, eligibleWater, permittedEdge, guard } = env;
  const { body } = host;
  let departure: ExecutorVec3 | null = null;
  const reject = (reason: string, edge: EngineEdge, from: LocoStance | null, index = 0): ExecutionFailure => {
    const isDescend = edge.motion === 'swim_down' || edge.motion === 'dive';
    ex.clear(transientReasons.has(reason) && !isDescend ? { keepWaterBuoyancy: true, descend: false } : undefined);
    return { reason, edge, from, departure, index };
  };
  const sliceRun = (path: readonly EngineEdge[], i: number, pred: (e: EngineEdge) => boolean): EngineEdge[] => {
    let endIdx = i + 1;
    while (!flatArea && endIdx < path.length && pred(path[endIdx])) endIdx++;
    return path.slice(i, endIdx);
  };
  let commitmentChecked = false;
  const execTargets = env.snapshotTargets();
  let edgesSinceTargetCheck = 0;

  for (let i = 0; i < (env.getPlan()?.path?.length ?? 0);) {
    guard();
    const activePlan = env.getPlan()!;
    const activePath = activePlan.path!;
    if (execTargets && ++edgesSinceTargetCheck >= 4) {
      edgesSinceTargetCheck = 0;
      const liveTargets = goal.directTargets?.() ?? [];
      if (liveTargets.length !== execTargets.length || liveTargets.some((p, idx) => distance(p, execTargets[idx]) >= 2.0)) {
        return reject('changed', activePath[i], ex.stance(), i);
      }
    }
    const stepStart = i;
    const edge = activePath[i], from = ex.stance();
    departure = ex.pose();
    if (!from || key(from) !== key(edge.from) || (from.medium ?? 'ground') !== (edge.requiredSupport?.medium ?? edge.from.medium ?? 'ground') ||
        (from.recenter && goal.kind !== 'retreat' &&
          !canEnterEdgeDirectly(ex, terrain, spec, eligible, from, edge) &&
          !canEnterHorizontalDigDirectly(ex, from, edge))) {
      return reject('changed', edge, from, i);
    }
    try {
      const checkPlan = () => {
        if (ex.snapshotChanged(env.getPlan()!, i)) throw new NavigationStop('changed');
      };
      checkPlan();
      if (!permittedEdge(edge, terrain)) return reject('changed', edge, from, i);
      if (activePlan.policyRevision !== undefined && policyRevisionOf(host.blockPolicy) !== activePlan.policyRevision) {
        const pathVerdict = recheckPlannedPathAuthorization(ex, activePath, i);
        if (!pathVerdict.ok) return reject(pathVerdict.reason, edge, from, i);
      }
      if (edgeHasEdit(edge)) {
        const edgeVerdict = verifyNavEdgeAuthorization(ex, edge);
        if (!edgeVerdict.ok) return reject(edgeVerdict.reason, edge, from, i);
      }
      if (!commitmentChecked && edgeHasEdit(edge)) {
        const allowedPrefixEdit = isAllowedPrefixEditWitness(activePlan);
        if (activePlan.invRevision !== env.getInvRevision() || (activePlan.kind !== 'goal' && !allowedPrefixEdit)) {
          return reject('changed', edge, from, i);
        }
        const commitment = new Map<string, number>();
        for (const e of activePath.slice(i)) if (e.toPlace?.length) {
          if (activePlan.kind !== 'goal' && activePlan.safePlacePrefix !== true) return reject('changed', edge, from, i);
          const name = e.material ?? activePlan.material;
          if (name) commitment.set(name, (commitment.get(name) ?? 0) + e.toPlace.length);
        }
        for (const [material, count] of commitment) {
          if (body.authoritativeCount(material) < count) return reject('missing_scaffold', edge, from, i);
        }
        commitmentChecked = true;
      }
      const occupied = ex.occupied(edge, from);
      const continuousDry = !host.advanceVoxel && eligible(edge) && !occupied &&
        (edge.y === from.y ? groundCorridor(terrain, { ...ex.pose()!, y: from.y }, stanceCenter(edge))
          : elevationCorridor(terrain, from, edge, undefined, spec.maxDropDown));
      const continuousWater = !host.advanceVoxel && eligibleWater(edge) && !occupied &&
        waterCorridor(terrain, ex.pose()!, stanceCenter(edge));
      env.verifiedSegment();
      const makeContinuation = (pred: (e: EngineEdge) => boolean) => (tail: LocoStance, joins: (next: LocoStance) => boolean) => {
        const curPlan = env.getPlan()!;
        const job = env.getBackground(), next = job?.result?.value, first = next?.path?.[0];
        if (flatArea || curPlan.kind !== 'prefix' || i !== curPlan.path!.length ||
            !next || !['goal', 'prefix', 'failure'].includes(next.kind) || !first || !pred(first) ||
            key(first.from) !== key(tail)) return undefined;
        if (next.kind !== 'goal' && !env.canAdvance(next)) return undefined;
        if (!env.canSpliceSuffix(job, next) || !joins(first)) return undefined;
        const more = sliceRun(next.path!, 0, pred);
        if (!more.length) return undefined;
        env.markPrefix(curPlan);
        env.clearBackground(); env.adopt(next); commitmentChecked = false; i = more.length;
        env.startSuffix();
        return more;
      };
      if (continuousDry) {
        ex.releaseBridgeCarry();
        env.onStepped();
        const chainStart = i, chain = sliceRun(activePath, i, eligible);
        i += chain.length;
        const r = await ex.motion.followGround(chain, from, {
          ...(activePlan.kind === 'prefix' && {
            takeContinuation: makeContinuation(eligible),
            hasPendingContinuation: () => {
              const bg = env.getBackground();
              return Boolean(env.getPlan()?.kind === 'prefix' && bg && !bg.stopped);
            },
          }),
          onApproachingEnd: () => {
            const curPlan = env.getPlan();
            const upcoming = curPlan?.path?.[i];
            if (upcoming && edgeHasEdit(upcoming)) preEquipHotbarForEdge(ex, host, upcoming, curPlan?.material);
          },
          shouldClearAfter: () => {
            const curPlan = env.getPlan();
            const nextEdge = curPlan?.path?.[i];
            if (nextEdge && !edgeHasEdit(nextEdge) && eligible(nextEdge)) return false;
            const bg = env.getBackground();
            if (curPlan?.kind === 'prefix' && bg && !bg.stopped && bg.result) return false;
            return true;
          },
        });
        if (!r.reached) {
          const curPath = env.getPlan()!.path;
          const failedEdge = chain[r.index ?? 0] ?? edge;
          const failedIdx = curPath?.[chainStart + (r.index ?? 0)] === failedEdge
            ? chainStart + (r.index ?? 0)
            : Math.max(0, curPath?.indexOf(failedEdge) ?? chainStart);
          return reject(r.reason ?? 'changed', failedEdge, ex.stance() ?? from, failedIdx);
        }
      } else if (continuousWater) {
        ex.releaseBridgeCarry();
        env.onStepped();
        const chainStart = i, chain = sliceRun(activePath, i, eligibleWater);
        i += chain.length;
        const nextEdge = env.getPlan()!.path?.[i];
        const clearAfter = !nextEdge || edgeHasEdit(nextEdge) || nextEdge.medium !== 'water';
        const r = await ex.followWater(chain, from, {
          ...(activePlan.kind === 'prefix' && { takeContinuation: makeContinuation(eligibleWater) }),
          clearAfter, keepWaterBuoyancy: true,
        });
        if (!r.reached) {
          const curPath = env.getPlan()!.path;
          const failedEdge = chain[r.index ?? 0] ?? edge;
          const failedIdx = curPath?.[chainStart + (r.index ?? 0)] === failedEdge
            ? chainStart + (r.index ?? 0)
            : Math.max(0, curPath?.indexOf(failedEdge) ?? chainStart);
          return reject(r.reason ?? 'changed', failedEdge, ex.stance() ?? from, failedIdx);
        }
      } else {
        env.onStepped();
        const prevEdge = i > 0 ? activePath[i - 1] : null, nextEdge = activePath[i + 1];
        const dryStep = !edgeHasEdit(edge);
        const keepBridgeBrake = Boolean(
          edge.bridge && edge.bridge.primitive === 'BridgeAcross' && edge.bridge.stage !== 'cap' &&
          nextEdge?.bridge && nextEdge.bridge.primitive === 'BridgeAcross' && nextEdge.bridge.stage !== 'cap' &&
          key(nextEdge.from) === key(edge),
        );
        const clearBefore = !dryStep || !prevEdge || edgeHasEdit(prevEdge) || eligible(prevEdge) || prevEdge.medium !== edge.medium || occupied;
        const clearAfter = !dryStep || !nextEdge || edgeHasEdit(nextEdge) || eligible(nextEdge) || nextEdge.medium !== edge.medium;
        const keepWaterBuoyancy = Boolean(
          dryStep && edge.motion !== 'swim_down' && edge.motion !== 'dive' &&
          (from.medium === 'water' || edge.medium === 'water'),
        );
        await ex.step(edge, from, edge.material ?? activePlan.material, checkPlan, { clearBefore, clearAfter, keepBridgeBrake, keepWaterBuoyancy });
        i++;
      }
    } catch (err: unknown) {
      const isDescend = edge.motion === 'swim_down' || edge.motion === 'dive';
      const e = asEngineErr(err);
      if (!ex.pendingWrite && isZoneDeniedError(err)) {
        ex.clear(!isDescend ? { keepWaterBuoyancy: true, descend: false } : undefined);
        return { reason: 'zone_denied', edge, from, departure, index: stepStart };
      }
      ex.clear(e.reason && transientReasons.has(e.reason) && !isDescend && !ex.pendingWrite ? { keepWaterBuoyancy: true, descend: false } : undefined);
      if (!e.reason || !transientReasons.has(e.reason) || ex.pendingWrite) throw err;
      return { reason: e.reason, edge, from, departure, index: stepStart };
    }
    const curPlan = env.getPlan()!;
    const st = ex.stance(), nextEdge = curPlan.path?.[i], landed = curPlan.path![i - 1];
    env.noteVisit(from);
    if (st) env.noteVisit(st);
    const okAtStance = st && key(st) === key(landed) && (st.medium ?? 'ground') === (landed.completionCondition ?? landed.medium ?? 'ground');
    if (!okAtStance) return reject('changed', landed, from, i - 1);
    if (st.recenter && goal.kind !== 'retreat' &&
        !(nextEdge
          ? (canEnterEdgeDirectly(ex, terrain, spec, eligible, st, nextEdge) || canEnterHorizontalDigDirectly(ex, st, nextEdge))
          : curPlan.kind === 'prefix' || stoppedAtLivePose(ex, terrain, goal, st))) {
      if (!(await ex.motion.recenter(st)) || (flatArea && !flatArea(ex.pose()!))) {
        return reject(flatArea ? 'no_stance' : 'recenter_failed', landed, st, i - 1);
      }
    }
    env.onEdgeCompleted(i, ex.pose());
  }
  return null;
}
