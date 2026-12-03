export const MOVE_TIMEOUT_CONFIRM_GRACE_MS = 400;
export const UNDERWATER_CONFIRM_GRACE_MS = 1200;

/**
 * Computes effective confirmation grace deadline when a move deadline expires
 * while a break/place server receipt is already in-flight, preventing premature
 * cancellation that leaves behind unknown_effects and write fences.
 * Underwater/off-ground slow digs receive an adaptive grace window.
 */
export function resolvePendingWriteGraceMs(executor: any, nowMs = performance.now(), graceMs = MOVE_TIMEOUT_CONFIRM_GRACE_MS) {
  if (!executor?.pendingWrite) return 0;
  const pw = executor.pendingWrite;
  const inWater = Boolean(pw.submerged || pw.inWater || executor.bot?.entity?.isInWater);
  const adaptiveGrace = inWater
    ? Math.max(graceMs, UNDERWATER_CONFIRM_GRACE_MS, Number.isFinite(pw.expectedMs) ? Math.min(2400, Math.round(pw.expectedMs * 0.6)) : 0)
    : graceMs;
  const deadline = executor.ctx?.deadlineMs;
  if (!Number.isFinite(deadline)) return adaptiveGrace;
  const remaining = deadline - nowMs;
  if (remaining > 0) return remaining + adaptiveGrace;
  const overshoot = -remaining;
  return overshoot < adaptiveGrace ? (adaptiveGrace - overshoot) : 0;
}

/**
 * Checks whether a PillarUp jump-place takeoff window is clean (player has risen
 * sufficiently above the placement cell without descending back into it).
 */
export function isCleanPillarTakeoffWindow(entityPos: any, placeCellY: any, velocityY = 0) {
  if (!entityPos || !Number.isFinite(entityPos.y) || !Number.isFinite(placeCellY)) return false;
  const clearance = entityPos.y - (placeCellY + 1.0);
  if (clearance >= 0.02) return true;
  return clearance >= -0.05 && velocityY > 0.08;
}
