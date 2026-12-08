/**
 * Single-entity step timeout cap & `search_budget` progress retry helpers for `PickupController`.
 */
export function computePickupStepTimeoutMs(opts: {
  isSingleEntity: boolean;
  explicitStepCap: number | null | undefined;
  navStepTimeoutMs: number;
  remMs: number;
}): number {
  const { isSingleEntity, explicitStepCap, navStepTimeoutMs, remMs } = opts;
  const cap = isSingleEntity
    ? (explicitStepCap ?? Math.max(navStepTimeoutMs, 6000))
    : navStepTimeoutMs;
  return Math.min(cap, remMs);
}

/**
 * Decides whether a blocked `search_budget` pickup step made meaningful distance progress
 * and can take at most one immediate continuation retry before cooling down.
 */
export function canRetryPickupSearchBudget(opts: {
  reason: string | null | undefined;
  reached: boolean;
  sameTargetLive: boolean;
  nowInBox: boolean;
  distAfter: number;
  curDist: number;
  remMs: number;
  retriesUsed: number;
}): boolean {
  return Boolean(
    !opts.reached &&
    opts.reason === 'search_budget' &&
    opts.sameTargetLive &&
    !opts.nowInBox &&
    opts.retriesUsed < 1 &&
    opts.distAfter < opts.curDist - 0.5 &&
    opts.remMs > 300
  );
}
