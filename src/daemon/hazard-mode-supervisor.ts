const REQUIRED_RECOVERY_STREAK = 5;
const REENTRY_AIR_TICKS = 270;

export interface ActiveHazardMode {
  mode: 'VITAL_RECOVERY';
  hazard: string;
  epoch: number;
  dimension: string | null;
  stopGeneration: number;
  incidentId: string;
  enteredAt: number;
  breathableStreak: number;
  lastAirTicks: number | null;
}

export interface EnterHazardModeInput {
  hazard: string;
  epoch: number;
  dimension?: string | null;
  stopGeneration?: number;
  incidentId?: string;
  now?: number;
}

export interface HazardRecoverySample {
  epoch: number;
  dimension?: string | null;
  stopGeneration?: number;
  breathable?: boolean;
  airTicks?: number | null;
  oxygenLevel?: number | null;
  inWater?: boolean;
  stable?: boolean;
  hazardCleared?: boolean;
}

/**
 * Mode-level runtime assurance supervisor for fatal hazards.
 * Keeps `VITAL_RECOVERY` locked across individual reflex action timeouts/lease releases
 * so Tier 50 foreground tasks cannot intrude until hysteresis recovery evidence arrives.
 */
export class HazardModeSupervisor {
  private _active: ActiveHazardMode | null = null;
  private _seq = 0;

  get active(): ActiveHazardMode | null {
    return this._active;
  }

  enter(input: EnterHazardModeInput): ActiveHazardMode {
    const {
      hazard,
      epoch,
      dimension = null,
      stopGeneration = 0,
      incidentId,
      now = Date.now(),
    } = input;
    if (
      this._active &&
      this._active.hazard === hazard &&
      this._active.epoch === epoch &&
      this._active.stopGeneration === stopGeneration &&
      (dimension == null || this._active.dimension == null || this._active.dimension === dimension)
    ) {
      if (dimension != null && this._active.dimension == null) this._active.dimension = dimension;
      this._active.breathableStreak = 0;
      return this._active;
    }
    this._seq++;
    this._active = {
      mode: 'VITAL_RECOVERY',
      hazard,
      epoch,
      dimension,
      stopGeneration,
      incidentId: incidentId ?? `hz-${epoch}-${this._seq}`,
      enteredAt: now,
      breathableStreak: 0,
      lastAirTicks: null,
    };
    return this._active;
  }

  isActive(scope?: { epoch?: number; dimension?: string | null; stopGeneration?: number }): boolean {
    const cur = this._active;
    if (!cur) return false;
    if (scope) {
      if (typeof scope.epoch === 'number' && scope.epoch !== cur.epoch) {
        this._active = null;
        return false;
      }
      if (typeof scope.stopGeneration === 'number' && scope.stopGeneration !== cur.stopGeneration) {
        this._active = null;
        return false;
      }
      if (scope.dimension != null && cur.dimension != null && scope.dimension !== cur.dimension) {
        this._active = null;
        return false;
      }
    }
    return true;
  }

  updateRecovery(sample: HazardRecoverySample): { cleared: boolean; active: ActiveHazardMode | null } {
    const cur = this._active;
    if (!cur) return { cleared: true, active: null };
    if (sample.epoch !== cur.epoch || (typeof sample.stopGeneration === 'number' && sample.stopGeneration !== cur.stopGeneration)) {
      this._active = null;
      return { cleared: true, active: null };
    }
    if (sample.dimension != null && cur.dimension != null && sample.dimension !== cur.dimension) {
      this._active = null;
      return { cleared: true, active: null };
    }

    const airTicks = typeof sample.airTicks === 'number' && Number.isFinite(sample.airTicks)
      ? sample.airTicks
      : (typeof sample.oxygenLevel === 'number' && Number.isFinite(sample.oxygenLevel) ? sample.oxygenLevel * 15 : null);

    if (cur.hazard === 'drowning') {
      const breathable = sample.breathable === true;
      const stable = sample.stable !== false;
      const inWater = sample.inWater !== false;
      const airOk = !inWater
        ? (airTicks == null || airTicks >= 200)
        : (airTicks != null && airTicks >= REENTRY_AIR_TICKS);
      const risingOrFull = !inWater || (
        airTicks != null && (
          airTicks >= REENTRY_AIR_TICKS &&
          (cur.lastAirTicks == null || airTicks >= cur.lastAirTicks)
        )
      );
      if (breathable && stable && airOk && risingOrFull) {
        cur.breathableStreak++;
        cur.lastAirTicks = airTicks;
        if (!inWater && stable && cur.breathableStreak >= 1) {
          this._active = null;
          return { cleared: true, active: null };
        }
        if (cur.breathableStreak >= REQUIRED_RECOVERY_STREAK) {
          this._active = null;
          return { cleared: true, active: null };
        }
      } else {
        cur.breathableStreak = 0;
        cur.lastAirTicks = airTicks;
      }
      return { cleared: false, active: cur };
    }

    if (sample.hazardCleared === true && sample.stable !== false) {
      cur.breathableStreak++;
      if (cur.breathableStreak >= 2 || sample.inWater === false) {
        this._active = null;
        return { cleared: true, active: null };
      }
    } else {
      cur.breathableStreak = 0;
    }
    return { cleared: false, active: cur };
  }

  clear(_reason?: string): void {
    this._active = null;
  }
}
