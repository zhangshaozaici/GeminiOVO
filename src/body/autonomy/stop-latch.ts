import { ERROR_CODES as E, ContractError } from '../../contracts/index.js';
import type {
  ActiveReflexLeaseLike,
  ActiveReflexSnapshot,
  StopLatchOptions,
  StopLatchSnapshot,
  StopLatchStopOptions,
} from './types.js';

/**
 * Six-tier arbitration priority scale (lowest integer = highest priority).
 */
export const AUTONOMY_TIERS = Object.freeze({
  VITAL_ESCAPE: 10,
  THREAT_RESPONSE: 20,
  COMBAT_DEFENSE: 30,
  BODY_MAINTENANCE: 40,
  COGNITIVE_TASK: 50,
  IDLE_AUTONOMY: 60,
});

/**
 * Only fatal hazards that justify breaking stop-latch quiescence with a safe-only vital escape.
 */
export const FATAL_HAZARDS = Object.freeze(new Set(['lava', 'fire', 'suffocation', 'drowning']));

export function snapshotActiveReflex(
  lease: ActiveReflexLeaseLike | null | undefined,
  epoch: unknown,
): ActiveReflexSnapshot | null {
  if (!lease || lease.epoch !== epoch || lease.signal?.aborted || !['reflex', 'fall-water'].includes(lease.jobId ?? '')) return null;
  return { tier: lease.tier, action: lease.action, hazard: lease.hazard ?? null, target: lease.target ?? null };
}

/**
 * Lifecycle-independent stop latch.
 * Once stopped, background autonomy remains halted across death/respawn/dimension/epoch changes
 * until an explicit resumeAutonomy() call. Explicit cognitive commands may run via allowCognitiveTask()
 * without unlocking idle or background autonomous chains.
 */
export class StopLatch {
  declare _clock: () => number;
  declare autonomyMode: string;
  declare haltOrigin: string;
  declare haltQuerySeq: number | null;
  declare stopGeneration: number;
  declare haltedAt: number | null;
  declare lastStopAt: number;
  declare cognitiveAllowed: boolean;
  declare lastLifecycleEvent: string | null;
  declare _lifecycleSeq: number;
  declare _commandSeq: number;

  constructor({ clock = Date.now, halted = false, autonomyMode = null, haltOrigin = 'none', haltQuerySeq = null }: StopLatchOptions = {}) {
    this._clock = clock;
    const initialHalted = autonomyMode !== null ? autonomyMode === 'halted' : Boolean(halted);
    this.autonomyMode = initialHalted ? 'halted' : 'active';
    this.haltOrigin = initialHalted ? haltOrigin : 'none';
    this.haltQuerySeq = initialHalted ? (haltQuerySeq ?? null) : null;
    this.stopGeneration = 0;
    this.haltedAt = initialHalted ? this._clock() : null;
    this.lastStopAt = initialHalted ? (this.haltedAt as number) : 0;
    this.cognitiveAllowed = !initialHalted;
    this.lastLifecycleEvent = null;
    Object.defineProperties(this, {
      _lifecycleSeq: { value: 0, writable: true, enumerable: false },
      _commandSeq: { value: 0, writable: true, enumerable: false },
    });
  }

  get halted(): boolean {
    return this.autonomyMode === 'halted';
  }

  set halted(value: boolean) {
    this.autonomyMode = value ? 'halted' : 'active';
  }

  stop(now = this._clock(), { origin = 'tool_stop', querySeq = null }: StopLatchStopOptions = {}): number {
    if (!Number.isFinite(now)) {
      throw new ContractError(E.BAD_ARGUMENT, 'StopLatch.stop(now) requires a finite timestamp.');
    }
    if (origin !== 'tool_stop' && origin !== 'owner_chat') {
      throw new ContractError(E.BAD_ARGUMENT, `Invalid StopLatch halt origin "${origin}".`);
    }
    const preserveOwnerFence =
      this.autonomyMode === 'halted' &&
      this.haltOrigin === 'owner_chat' &&
      this.haltQuerySeq != null &&
      origin === 'tool_stop' &&
      querySeq == null;
    this.autonomyMode = 'halted';
    if (!preserveOwnerFence) {
      this.haltOrigin = origin;
      this.haltQuerySeq = querySeq ?? null;
    }
    this.stopGeneration += 1;
    this.haltedAt = now;
    this.lastStopAt = now;
    this.cognitiveAllowed = false;
    return this.stopGeneration;
  }

  cancelTask(now = this._clock()): number {
    if (!Number.isFinite(now)) {
      throw new ContractError(E.BAD_ARGUMENT, 'StopLatch.cancelTask(now) requires a finite timestamp.');
    }
    this.stopGeneration += 1;
    this.lastStopAt = now;
    return this.stopGeneration;
  }

  /**
   * Lifecycle transitions (death/respawn/dimension) never silently unlock a halted StopLatch.
   */
  onLifecycle(event: string | null | undefined, now?: number | null): StopLatchSnapshot {
    this.lastLifecycleEvent = event ?? null;
    this._lifecycleSeq += 1;
    if (now !== undefined && now !== null) {
      if (!Number.isFinite(now)) {
        throw new ContractError(E.BAD_ARGUMENT, 'StopLatch.onLifecycle(event, now) requires a finite timestamp.');
      }
      this.lastStopAt = Math.max(this.lastStopAt ?? 0, now);
    }
    return this.snapshot();
  }

  /**
   * Permits an explicit new user command (COGNITIVE_TASK) while keeping background autonomy halted.
   */
  allowCognitiveTask(): void {
    this.cognitiveAllowed = true;
    this._commandSeq += 1;
  }

  /**
   * Explicitly resumes all autonomous tiers while preserving lastStopAt fencing.
   */
  resumeAutonomy(): void {
    this.autonomyMode = 'active';
    this.haltOrigin = 'none';
    this.haltQuerySeq = null;
    this.haltedAt = null;
    this.cognitiveAllowed = true;
  }

  snapshot(): StopLatchSnapshot {
    return {
      autonomyMode: this.autonomyMode,
      haltOrigin: this.haltOrigin,
      haltQuerySeq: this.haltQuerySeq,
      lastStopAt: this.lastStopAt,
      stopGeneration: this.stopGeneration,
      halted: this.halted,
      haltedAt: this.haltedAt,
      cognitiveAllowed: this.cognitiveAllowed,
    };
  }
}
