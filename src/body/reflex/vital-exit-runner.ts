import { ERROR_CODES as E, EFFECT_CERTAINTY as FX } from '../../contracts/index.js';
import { deriveOperationContext, type MutationRecord } from '../action-txn.js';
import { Executor, routeSpec } from '../navigation/index.js';
import { isStableWaterExit } from '../navigation/locomotion.js';
import { hasClearWaterColumnToAir } from '../navigation/water-locomotion.js';
import { cell } from '../navigation/terrain.js';
import { hasHorizontalVitalProgress, isTier10VitalHazard } from '../autonomy/vital-policy.js';
import { planBreathEscape } from './breath-plan.js';
import { error, interrupted, switchedHazard } from '../world/driver-helpers.js';
import type { MineflayerDriverHost } from '../driver-types.js';
import type { ExecutorHostLike } from '../navigation/executor.js';
import type { RouteSpecInput } from '../navigation/types.js';
import { isLocoEntity } from './type-adapters.js';
import {
  isRecord,
  type ReflexBotLike,
  type TerrainViewLike,
  type UnknownRecord,
  type Vec3Like,
  type VitalExitEdits,
  type VitalExitPlan,
  type VitalExitResult,
} from './types.js';

export interface VitalExitHostLike {
  terrain: TerrainViewLike;
  bot?: unknown;
  now?: () => number;
  sleep?: unknown;
}

function isTerrainViewLike(value: unknown): value is TerrainViewLike {
  return isRecord(value) && typeof value.at === 'function' && typeof value.breathable === 'function';
}

function isExecutorHostLike(value: unknown): value is ExecutorHostLike {
  return isRecord(value) && isTerrainViewLike(value.terrain);
}

const ROUTE_SPEC_NUMBER_KEYS = ['maxBreak', 'maxPlace', 'maxDropDown', 'waterDrop', 'firstSegmentMs', 'searchTimeoutMs'] as const;
const ROUTE_SPEC_BOOLEAN_KEYS = [
  'allowOpenDoors', 'allowWater', 'allowSprint', 'allowSprintJump', 'allowParkour', 'allowLongParkour', 'allowBridge', 'allowPillar',
] as const;

function readRouteSpecInput(spec: UnknownRecord | null | undefined): RouteSpecInput | undefined {
  if (!spec) return undefined;
  const input: RouteSpecInput = {};
  if (typeof spec.mode === 'string') input.mode = spec.mode;
  if (typeof spec.route === 'string') input.route = spec.route;
  for (const name of ROUTE_SPEC_NUMBER_KEYS) {
    const value = spec[name];
    if (typeof value === 'number') input[name] = value;
  }
  for (const name of ROUTE_SPEC_BOOLEAN_KEYS) {
    const value = spec[name];
    if (typeof value === 'boolean') input[name] = value;
  }
  return input;
}

export interface VitalExitGoalLike {
  vitalPlan: VitalExitPlan;
  escape: string;
  [key: string]: unknown;
}

export interface VitalExitOperationLike {
  bot: ReflexBotLike;
  epoch: number;
  stopGeneration?: number | null;
  deadlineMs?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  guard: () => void;
  recordNavigationTiming?: (timing: unknown) => void;
  [key: string]: unknown;
}

interface TreadSurfaceResult {
  recovered?: boolean;
}

export async function runSelectedVitalExit(
  driver: MineflayerDriverHost,
  host: VitalExitHostLike | UnknownRecord,
  goal: VitalExitGoalLike,
  spec: UnknownRecord | null | undefined,
  op: VitalExitOperationLike,
): Promise<VitalExitResult> {
  if (!isExecutorHostLike(host)) throw error(E.INTERNAL_ERROR, 'Vital exit host missing terrain view.', undefined);
  const terrain = host.terrain;
  const { vitalPlan: plan, escape: hazard } = goal;
  const { bot } = op;
  const dimension = bot.game?.dimension;
  const locoEntity = () => (isLocoEntity(bot.entity) ? bot.entity : null);
  const end = Math.min(op.deadlineMs ?? Infinity, performance.now() + (op.timeoutMs ?? 4000));
  const rawPos = bot.entity?.position ?? { x: 0, y: 0, z: 0 };
  const startPos: Vec3Like = { x: rawPos.x, y: rawPos.y, z: rawPos.z };
  const startY = startPos.y;
  const targetExitPos = plan.pos ?? plan.route?.at(-1) ?? null;
  const localAbort = new AbortController();
  const onParentAbort = (): void => localAbort.abort(op.signal?.reason ?? interrupted());
  if (op.signal?.aborted) onParentAbort();
  else op.signal?.addEventListener?.('abort', onParentAbort, { once: true });
  const remainingBudgetMs = Number.isFinite(end) ? Math.max(1, Math.ceil(end - performance.now())) : null;
  const deadlineTimer = remainingBudgetMs != null
    ? setTimeout(() => { if (!localAbort.signal.aborted) localAbort.abort(error(E.TIMEOUT, 'Vital exit deadline expired.', undefined)); }, remainingBudgetMs)
    : null;
  let ex: Executor | undefined;
  const guard = (): void => {
    op.guard();
    if (localAbort.signal.aborted) throw localAbort.signal.reason ?? error(E.TIMEOUT, 'Vital exit deadline expired.', undefined);
    if (driver.epoch !== op.epoch || bot.game?.dimension !== dimension ||
       op.stopGeneration != null && driver.stopGeneration !== op.stopGeneration) throw interrupted();
    const current = ex?.motion.hazard({ checkAir: hazard !== 'drowning' });
    if (current && current !== hazard && isTier10VitalHazard(current)) throw switchedHazard(hazard, current);
    if (performance.now() >= end) throw error(E.TIMEOUT, 'Vital exit deadline expired.', undefined);
  };
  const edits: VitalExitEdits = { broken: 0, placed: 0, opened: 0 };
  const derived = deriveOperationContext(op, { signal: localAbort.signal, guard, dimension, goal, deadlineMs: end });
  const rawMut = derived.mutationRecord;
  const mutationRecord = rawMut && typeof (rawMut as Partial<MutationRecord>).markInput === 'function'
    ? (rawMut as MutationRecord)
    : null;
  const executor = new Executor(host, routeSpec(readRouteSpecInput(spec)), { ...derived, mutationRecord }, edits);
  ex = executor;
  const startOx: number | null | undefined = executor.motion.oxygenLevel();
  const startAir: number | null | undefined = executor.motion.airSupply();
  let forcedMoves = 0;
  const forced = (): void => { forcedMoves++; executor.correct(); };
  bot.on?.('forcedMove', forced);
  let activePlan = plan;
  const result = (reached: boolean, reason: string | null = null): VitalExitResult => ({
    reached, partial: !reached, basis: 'observed_pose', pos: executor.pose(), edits, reason,
    exitKey: activePlan.exitKey, regionKey: activePlan.regionKey, stateSig: activePlan.stateSig, effects: reached ? FX.CONFIRMED : FX.PARTIAL,
    airSupply: executor.motion.airSupply(), oxygenLevel: executor.motion.oxygenLevel(), inWater: Boolean(executor.motion.waterCell()),
  });
  const progress = (breathable: boolean): VitalExitResult => {
    const { reached: _r, ...state } = result(false, 'ascent_progress');
    return { ...state, status: 'progress', vitalOutcome: 'progress', ascentProgress: true, breathable };
  };
  let tread: TreadSurfaceResult | null = null;
  let directSurfaced = false;
  const finish = (): VitalExitResult => {
    const breathable = terrain.breathable(executor.motion.eye());
    const rawCurrent = executor.motion.hazard({ checkAir: false });
    const current = rawCurrent && isTier10VitalHazard(rawCurrent) ? rawCurrent : null;
    if (current && current !== hazard) throw switchedHazard(hazard, current);
    const stableDry = hazard !== 'drowning' || isStableWaterExit(terrain, locoEntity(), executor.motion, { dryOnly: true });
    const stableWater = hazard === 'drowning' && (
      (activePlan.category != null &&
        ['open_water_surface', 'shallow_seabed', 'bubble_column', 'underwater_door', 'water_air_pocket'].includes(activePlan.category) &&
        (breathable || isStableWaterExit(terrain, locoEntity(), executor.motion))) ||
      (directSurfaced && breathable && isStableWaterExit(terrain, locoEntity(), executor.motion))
    );
    if (!current && (stableDry || stableWater) && (hazard !== 'drowning' || breathable)) {
      const air: number | null | undefined = executor.motion.airSupply();
      const ox: number | null | undefined = executor.motion.oxygenLevel();
      const recovered = (typeof ox === 'number' && ox >= 18) ||
        (typeof startAir === 'number' && Number.isFinite(startAir) && typeof air === 'number' && air > startAir);
      if (hazard === 'drowning' && executor.motion.waterCell() && !recovered) return progress(true);
      return { ...result(true), vitalOutcome: 'escaped' };
    }
    if (hazard === 'drowning' && !stableDry) {
      const ox: number | null | undefined = executor.motion.oxygenLevel();
      const air: number | null | undefined = executor.motion.airSupply();
      const airRecovered = (typeof ox === 'number' && Number.isFinite(ox) && ox >= 18) ||
        (typeof startAir === 'number' && Number.isFinite(startAir) && typeof air === 'number' && Number.isFinite(air) && air > startAir);
      const curPose = executor.pose();
      if (executor.motion.waterCell() && (breathable || airRecovered) &&
         ((curPose && curPose.y >= startY + 0.5) || tread?.recovered === true)) {
        return progress(breathable);
      }
      return result(false, 'no_escape');
    }
    return result(false, 'no_escape');
  };
  let treading = false;
  if (driver.session) driver.session.navActive = true;
  try {
    guard();
    if (plan.requiresSneak) executor.control('sneak', true);
    const canTread = typeof bot.physics?.simulatePlayer === 'function' && executor.motion.waterCell() &&
      !isStableWaterExit(terrain, locoEntity(), executor.motion);
    if (hazard === 'drowning' && terrain.breathable(executor.motion.eye()) && !canTread) {
      return {
        ...result(false, 'already_breathable'), status: 'blocked', partial: false, effects: FX.CONFIRMED,
        dispatch: 'notSent', wholeCallNotSent: true, vitalOutcome: 'no_op', breathable: true,
      };
    }
    if (hazard === 'drowning' && !activePlan.requiresSneak && !terrain.breathable(executor.motion.eye())) {
      const boxDims = { width: bot.entity?.width ?? 0.6, height: bot.entity?.height ?? 1.8 };
      let col = hasClearWaterColumnToAir(terrain, executor.pose(), boxDims);
      if (!col.clear) {
        const wc = executor.motion.waterCell();
        const curPose = executor.pose();
        if (wc && curPose && hasClearWaterColumnToAir(terrain, { x: wc.x + 0.5, y: curPose.y, z: wc.z + 0.5 }, boxDims).clear) {
          const dx = (wc.x + 0.5) - curPose.x, dz = (wc.z + 0.5) - curPose.z;
          if (Math.hypot(dx, dz) <= 0.48) {
            for (let t = 0; t < 8 && executor.now() < end && !col.clear; t++) {
              guard();
              await executor.steer({ x: wc.x + 0.5, y: curPose.y, z: wc.z + 0.5 } as never);
              executor.control('forward', true);
              await executor.tick();
              col = hasClearWaterColumnToAir(terrain, executor.pose(), boxDims);
            }
            executor.control('forward', false);
          }
        }
      }
      if (col.clear) {
        let bestY = executor.pose()?.y ?? startY;
        let stallTicks = 0;
        while (executor.now() < end && executor.motion.waterCell() && !terrain.breathable(executor.motion.eye())) {
          guard();
          for (const k of ['forward', 'back', 'left', 'right', 'sprint', 'sneak']) executor.control(k, false);
          executor.control('jump', true);
          await executor.tick();
          const curY = executor.pose()?.y ?? bestY;
          if (curY > bestY + 0.05) {
            bestY = curY;
            stallTicks = 0;
          } else if (++stallTicks >= 16) {
            break;
          }
        }
        if (terrain.breathable(executor.motion.eye())) {
          directSurfaced = true;
        }
      }
    }
    if (!directSurfaced) {
      for (let attempt = 0; attempt <= 2; attempt++) {
        let reroute = false;
        const boxDims = { width: bot.entity?.width ?? 0.6, height: bot.entity?.height ?? 1.8 };
        for (const edge of activePlan.route ?? []) {
          const pose = executor.pose();
          const from = (hazard === 'drowning' ? executor.stance() : null) ?? (pose ? cell(pose) : null);
          const ceilingBlockedUp = Boolean(
            hazard === 'drowning' &&
            edge.motion === 'swim_up' &&
            pose &&
            !hasClearWaterColumnToAir(terrain, pose, boxDims).clear &&
            !terrain.at({ x: Math.floor(pose.x), y: Math.floor(pose.y) + 2, z: Math.floor(pose.z) }).isAir &&
            terrain.obstacles(terrain.bodyBoxAt({ x: pose.x, y: pose.y + 0.5, z: pose.z }, boxDims.width, boxDims.height)).length > 0,
          );
          const blocked = !from || ceilingBlockedUp || (hazard === 'drowning' && terrain.transitionBoxes(from, edge).some(box => terrain.obstacles(box).length));
          if (blocked || !await executor.motion.travel(edge, from, { emergency: true })) {
            const latestPose = executor.pose() ?? pose;
            if (hazard === 'drowning' && attempt < 2 && executor.now() < end - 250 && latestPose) {
              forcedMoves = 0;
              const replanned = planBreathEscape(terrain, {
                feet: latestPose, eye: executor.motion.eye(), onGround: bot.entity?.onGround !== false,
                airSupply: executor.motion.airSupply(), oxygenLevel: executor.motion.oxygenLevel(),
              }, { safeOnly: true, timeBudgetMs: 120, maxNodes: 600 });
              if (replanned.best?.route?.length) {
                activePlan = replanned.best as VitalExitPlan;
                reroute = true;
                break;
              }
            }
            return finish();
          }
        }
        if (!reroute) break;
      }
    }
    guard();
    if (plan.requiresSneak) executor.control('sneak', true);
    const curOx: number | null | undefined = executor.motion.oxygenLevel();
    const dryExit = isStableWaterExit(terrain, locoEntity(), executor.motion, { dryOnly: true });
    const needAirRecovery = typeof curOx !== 'number' || !Number.isFinite(curOx) || curOx < 18 ||
      (startOx !== undefined && (startOx === null || startOx < 18));
    if (hazard === 'drowning' && !dryExit &&
       (needAirRecovery || !isStableWaterExit(terrain, locoEntity(), executor.motion)) &&
       executor.motion.waterCell() && typeof executor.motion.treadSurface === 'function') {
      treading = true;
      tread = await executor.motion.treadSurface(end, { requiresSneak: Boolean(plan.requiresSneak) });
    }
    return finish();
  } catch (err: unknown) {
    const errCode = isRecord(err) ? err.code : undefined;
    if (hazard === 'drowning' && errCode === E.TIMEOUT) {
      const curPose = executor.pose();
      if (treading || (curPose?.y ?? -Infinity) >= startY + 0.5) return finish();
      if (hasHorizontalVitalProgress(startPos, curPose, targetExitPos)) {
        return progress(terrain.breathable(executor.motion.eye()));
      }
    }
    throw err;
  } finally {
    if (deadlineTimer) clearTimeout(deadlineTimer);
    op.signal?.removeEventListener?.('abort', onParentAbort);
    bot.off?.('forcedMove', forced);
    if (driver.session) driver.session.navActive = false;
    const localAbortCode = isRecord(localAbort.signal.reason) ? localAbort.signal.reason.code : undefined;
    const externallyCancelled = Boolean(
      op.signal?.aborted ||
      driver.stopLatch?.halted ||
      (op.stopGeneration != null && driver.stopGeneration !== op.stopGeneration) ||
      (localAbort.signal.aborted && localAbortCode !== E.TIMEOUT),
    );
    const keepBuoyancy = Boolean(
      hazard === 'drowning' && !plan.requiresSneak &&
      !externallyCancelled &&
      driver.epoch === op.epoch && executor.canKeepWaterBuoyancy(false, true),
    );
    executor.clear(keepBuoyancy ? { keepWaterBuoyancy: true, descend: false, allowTimeoutAbort: true } : undefined);
    if (keepBuoyancy && driver.session) driver.session.buoyancyOwnsJump = true;
  }
}
