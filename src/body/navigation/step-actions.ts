export const MOVE_TIMEOUT_CONFIRM_GRACE_MS = 400;
export const UNDERWATER_CONFIRM_GRACE_MS = 1200;

export interface PendingWriteLike {
  submerged?: boolean;
  inWater?: boolean;
  expectedMs?: number;
}

export interface PendingWriteExecutorLike {
  pendingWrite?: PendingWriteLike | null;
  bot?: { entity?: { isInWater?: boolean } | null } | null;
  ctx?: { deadlineMs?: number } | null;
}

/**
 * Computes effective confirmation grace deadline when a move deadline expires
 * while a break/place server receipt is already in-flight, preventing premature
 * cancellation that leaves behind unknown_effects and write fences.
 * Underwater/off-ground slow digs receive an adaptive grace window.
 */
export function resolvePendingWriteGraceMs(
  executor: PendingWriteExecutorLike | null | undefined,
  nowMs = performance.now(),
  graceMs = MOVE_TIMEOUT_CONFIRM_GRACE_MS
): number {
  if (!executor?.pendingWrite) return 0;
  const pw = executor.pendingWrite;
  const inWater = Boolean(pw.submerged || pw.inWater || executor.bot?.entity?.isInWater);
  const adaptiveGrace = inWater
    ? Math.max(
        graceMs,
        UNDERWATER_CONFIRM_GRACE_MS,
        typeof pw.expectedMs === 'number' && Number.isFinite(pw.expectedMs) ? Math.min(2400, Math.round(pw.expectedMs * 0.6)) : 0
      )
    : graceMs;
  const deadline = executor.ctx?.deadlineMs;
  if (typeof deadline !== 'number' || !Number.isFinite(deadline)) return adaptiveGrace;
  const remaining = deadline - nowMs;
  if (remaining > 0) return remaining + adaptiveGrace;
  const overshoot = -remaining;
  return overshoot < adaptiveGrace ? (adaptiveGrace - overshoot) : 0;
}
