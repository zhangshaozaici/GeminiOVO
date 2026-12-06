import { ERROR_CODES as E, EFFECT_CERTAINTY as FX } from '../../contracts/index.js';
import { deriveOperationContext } from '../action-txn.js';
import { Executor, routeSpec } from '../navigation/index.js';
import { isStableWaterExit } from '../navigation/locomotion.js';
import { cell } from '../navigation/terrain.js';
import { hasHorizontalVitalProgress } from '../autonomy/vital-policy.js';
import { error, interrupted, switchedHazard } from '../world/driver-helpers.js';
import type { MineflayerDriverHost } from '../driver-types.js';

export async function runSelectedVitalExit(
  driver: MineflayerDriverHost,
  host: any,
  goal: any,
  spec: any,
  op: any,
) {
  const { vitalPlan: plan, escape: hazard } = goal, { bot } = op, dimension = bot.game.dimension;
  const end = Math.min(op.deadlineMs ?? Infinity, performance.now() + (op.timeoutMs ?? 4000));
  const startPos = { x: bot.entity.position.x, y: bot.entity.position.y, z: bot.entity.position.z };
  const startY = startPos.y;
  const targetExitPos = plan.pos ?? plan.route?.at(-1) ?? null;
  const localAbort = new AbortController();
  const onParentAbort = () => localAbort.abort(op.signal?.reason ?? interrupted());
  if (op.signal?.aborted) onParentAbort();
  else op.signal?.addEventListener?.('abort', onParentAbort, { once: true });
  const remainingBudgetMs = Number.isFinite(end) ? Math.max(1, Math.ceil(end - performance.now())) : null;
  const deadlineTimer = remainingBudgetMs != null
    ? setTimeout(() => { if (!localAbort.signal.aborted) localAbort.abort(error(E.TIMEOUT, 'Vital exit deadline expired.', undefined)); }, remainingBudgetMs)
    : null;
  let ex: any;
  const guard = () => {
    op.guard();
    if (localAbort.signal.aborted) throw localAbort.signal.reason ?? error(E.TIMEOUT, 'Vital exit deadline expired.', undefined);
    if (driver.epoch !== op.epoch || bot.game.dimension !== dimension ||
       op.stopGeneration != null && driver.stopGeneration !== op.stopGeneration) throw interrupted();
    const current = ex?.motion.hazard({ checkAir: hazard !== 'drowning' });
    if (current && current !== hazard) throw switchedHazard(hazard, current);
    if (performance.now() >= end) throw error(E.TIMEOUT, 'Vital exit deadline expired.', undefined);
  };
  const edits = { broken: 0, placed: 0, opened: 0 };
  ex = new Executor(host, routeSpec(spec), deriveOperationContext(op, { signal: localAbort.signal, guard, dimension, goal, deadlineMs: end }), edits);
  const startOx = ex.motion.oxygenLevel();
  const startAir = ex.motion.airSupply();
  const forced = () => ex.correct();
  bot.on('forcedMove', forced);
  const result = (reached: any, reason: any = null) => ({
    reached, partial: !reached, basis: 'observed_pose', pos: ex.pose(), edits, reason,
    exitKey: plan.exitKey, regionKey: plan.regionKey, stateSig: plan.stateSig, effects: reached ? FX.CONFIRMED : FX.PARTIAL,
  });
  const progress = (breathable: any) => {
    const { reached: _r, ...state } = result(false, 'ascent_progress');
    return { ...state, status: 'progress', vitalOutcome: 'progress', ascentProgress: true, breathable };
  };
  let tread: any = null;
  const finish = () => {
    const breathable = host.terrain.breathable(ex.motion.eye()), current = ex.motion.hazard({ checkAir: false });
    if (current && current !== hazard) throw switchedHazard(hazard, current);
    const stableDry = hazard !== 'drowning' || isStableWaterExit(host.terrain, bot.entity, ex.motion as any, { dryOnly: true });
    const stableWater = hazard === 'drowning' && ['open_water_surface', 'shallow_seabed', 'bubble_column', 'underwater_door'].includes(plan.category) &&
      (breathable || isStableWaterExit(host.terrain, bot.entity, ex.motion as any));
    if (!current && (stableDry || stableWater) && (hazard !== 'drowning' || breathable)) {
      const air = ex.motion.airSupply();
      if (hazard === 'drowning' && ex.motion.waterCell() &&
          !(ex.motion.oxygenLevel() >= 18 || Number.isFinite(startAir) && air > startAir)) return progress(true);
      return { ...result(true), vitalOutcome: 'escaped' };
    }
    if (hazard === 'drowning' && !stableDry) {
      const ox = ex.motion.oxygenLevel();
      const air = ex.motion.airSupply();
      const airRecovered = (Number.isFinite(ox) && ox >= 18) || (Number.isFinite(startAir) && Number.isFinite(air) && air > startAir);
      if (ex.motion.waterCell() && (breathable || airRecovered) &&
         ((ex.pose() && ex.pose().y >= startY + 0.5) || tread?.recovered === true)) {
        return progress(breathable);
      }
      return result(false, 'no_escape');
    }
    return result(false, 'no_escape');
  };
  let treading = false;
  try {
    guard();
    if (plan.requiresSneak) ex.control('sneak', true);
    const canTread = typeof bot.physics?.simulatePlayer === 'function' && ex.motion.waterCell() &&
      !isStableWaterExit(host.terrain, bot.entity, ex.motion as any);
    if (hazard === 'drowning' && host.terrain.breathable(ex.motion.eye()) && !canTread) {
      return {
        ...result(false, 'already_breathable'), status: 'blocked', partial: false, effects: FX.CONFIRMED,
        dispatch: 'notSent', wholeCallNotSent: true, vitalOutcome: 'no_op', breathable: true,
      };
    }
    for (const edge of plan.route ?? []) {
      const from = hazard === 'drowning' ? ex.stance() : cell(ex.pose());
      if (!from || hazard === 'drowning' && host.terrain.transitionBoxes(from, edge).some((box: any) => host.terrain.obstacles(box).length) ||
         !await ex.motion.travel(edge, from, { emergency: true })) return finish();
    }
    guard();
    if (plan.requiresSneak) ex.control('sneak', true);
    const curOx = ex.motion.oxygenLevel();
    const dryExit = isStableWaterExit(host.terrain, bot.entity, ex.motion as any, { dryOnly: true });
    if (hazard === 'drowning' && !dryExit &&
       (!Number.isFinite(curOx) || curOx < 18 || startOx < 18 || !isStableWaterExit(host.terrain, bot.entity, ex.motion as any)) &&
       ex.motion.waterCell() && typeof ex.motion.treadSurface === 'function') {
      treading = true;
      tread = await ex.motion.treadSurface(end, { requiresSneak: Boolean(plan.requiresSneak) });
    }
    return finish();
  } catch (err: any) {
    if (hazard === 'drowning' && err.code === E.TIMEOUT) {
      const curPose = ex.pose();
      if (treading || (curPose?.y ?? -Infinity) >= startY + 0.5) return finish();
      if (hasHorizontalVitalProgress(startPos, curPose, targetExitPos)) {
        return progress(host.terrain.breathable(ex.motion.eye()));
      }
    }
    throw err;
  } finally {
    if (deadlineTimer) clearTimeout(deadlineTimer);
    op.signal?.removeEventListener?.('abort', onParentAbort);
    bot.off('forcedMove', forced);
    ex.clear();
  }
}
