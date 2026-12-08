export const WORKER_EXTRA_LOCAL_PHASES = ['prewarm_ready_hit', 'worker_init_ms'] as const;

export interface WorkerPhaseInput {
  worker_reused?: unknown;
  fork_to_ready_ms?: unknown;
  worker_init_ms?: unknown;
  prewarm_outcome?: unknown;
  prewarmOutcome?: unknown;
}

/**
 * Records worker startup metrics while keeping prewarmed `ready_hit` outcomes
 * out of `cold_fork_to_ready_ms` averages.
 */
export function recordWorkerRunnerPhases(
  input: WorkerPhaseInput | null | undefined,
  workerStarts: Record<string, number>,
  recordPhase: (phase: string, ms: unknown) => void,
): void {
  const { worker_reused, fork_to_ready_ms, worker_init_ms, prewarm_outcome, prewarmOutcome } = input ?? {};
  if (worker_reused === true) {
    workerStarts.warm_reuses++;
    return;
  }
  if (worker_reused !== false) return;
  workerStarts.cold_forks++;
  const outcome = prewarm_outcome ?? prewarmOutcome;
  if (outcome === 'ready_hit') {
    recordPhase('prewarm_ready_hit', fork_to_ready_ms ?? 0);
    return;
  }
  recordPhase('cold_fork_to_ready_ms', fork_to_ready_ms);
  if (worker_init_ms !== undefined) recordPhase('worker_init_ms', worker_init_ms);
}
