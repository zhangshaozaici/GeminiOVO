import { AUTONOMY_TIERS } from './stop-latch.js';
import { copyPoint, isValidPoint, pointDistance, toCellKey, toRegionKey } from './anchor-leash.js';
import type {
  AutonomyCandidate,
  AutonomyObservation,
  AutonomyObservationInput,
  BackoffLedgerHost,
  BreathRefugeEntry,
  DropBackoffEntry,
  DropBackoffOptions,
  LastVitalProposal,
  MaintenanceBackoffEntry,
  MaintenanceBackoffQuery,
  Point3D,
  ResolveVitalExitOptions,
  ResolveVitalExitResult,
  RetreatBlockEntry,
  RetreatOutcomeOptions,
  SectionRevInput,
  VitalExitBackoffEntry,
  VitalExitBackoffQuery,
} from './types.js';

export const VITAL_BACKOFF_BASE_MS = 500;
export const VITAL_BACKOFF_MAX_MS = 2000;
export const BREATH_REFUGE_COOLDOWN_MS = 1500;
export const DROP_BACKOFF_MS = 5000;
export const DROP_MOVE_RESET_DIST = 0.35;
export const MAINTENANCE_BACKOFF_MS = Object.freeze([8_000, 20_000, 45_000]);
export const MAX_BACKOFF_ENTRIES = 128;
/** Minimum displacement required to unlock retreat backoff so a single ~0.9-1.8m melee knockback never resets it. */
export const RETREAT_SAME_SPOT_RADIUS = 2.5;

export function setBounded<K, V>(map: Map<K, V>, key: K, val: V, cap = MAX_BACKOFF_ENTRIES): void {
  if (map.has(key)) map.delete(key);
  else if (map.size >= cap) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, val);
}

export function extractDestPoint(obj: unknown): Point3D | null {
  if (!obj || typeof obj !== 'object') return null;
  if ('to' in obj && isValidPoint(obj.to)) return obj.to;
  if ('pos' in obj && isValidPoint(obj.pos)) return obj.pos;
  if (isValidPoint(obj)) return obj;
  return null;
}

export function resolveExitKeyValue(explicitKey: string | null | undefined, destObj: unknown): string {
  if (typeof explicitKey === 'string' && explicitKey.length > 0) return explicitKey;
  const pt = extractDestPoint(destObj);
  return toCellKey(pt) ?? 'none';
}

export function resolveStateSigValue(
  explicitSig: string | number | null | undefined,
  obs: Partial<AutonomyObservation> | null | undefined,
  sectionRev: number | null | undefined,
): string {
  if (explicitSig !== undefined && explicitSig !== null && String(explicitSig).length > 0) {
    return String(explicitSig);
  }
  const flow = obs?.waterFlowSig ?? obs?.flowSig ?? obs?.waterFlowRev ?? null;
  const rev = typeof sectionRev === 'number' && Number.isFinite(sectionRev) ? sectionRev : 0;
  return flow != null ? `rev:${rev}:flow:${flow}` : `rev:${rev}`;
}

function asObsFields(obs: AutonomyObservationInput | null | undefined): Partial<AutonomyObservation> | null {
  if (!obs || typeof obs !== 'object') return null;
  return obs as Partial<AutonomyObservation>;
}

/**
 * Tracks vital exit backoffs, breath refuge cooldowns, drop pickup backoffs,
 * body-maintenance backoffs, and threat retreat route suppression.
 */
export class BackoffLedger {
  declare _host: BackoffLedgerHost;
  declare retreatBlock: RetreatBlockEntry | null;
  declare _vitalExitBackoffs: Map<string, VitalExitBackoffEntry>;
  declare _breathRefuge: BreathRefugeEntry | null;
  declare _activeVitalHazard: string | null;
  declare _lastVitalProposal: LastVitalProposal | null;
  declare _dropBackoffs: Map<number | string, DropBackoffEntry>;
  declare _maintenanceBackoffs: Map<string, MaintenanceBackoffEntry>;
  declare _combatBackoffs: Map<string, { epoch: number | null; sectionRev: number; until: number; reason: string }>;

  constructor(host: BackoffLedgerHost) {
    this._host = host;
    this.retreatBlock = null;
    this._vitalExitBackoffs = new Map();
    this._breathRefuge = null;
    this._activeVitalHazard = null;
    this._lastVitalProposal = null;
    this._dropBackoffs = new Map();
    this._maintenanceBackoffs = new Map();
    this._combatBackoffs = new Map();
  }

  resetAll(): void {
    this.retreatBlock = null;
    this._vitalExitBackoffs.clear();
    this._breathRefuge = null;
    this._dropBackoffs.clear();
    this._maintenanceBackoffs.clear();
    this._combatBackoffs.clear();
    this._activeVitalHazard = null;
    this._lastVitalProposal = null;
  }

  clearMaintenanceBackoffs(): void {
    this._maintenanceBackoffs.clear();
  }

  vitalBackoffKey(
    hazard: string | null | undefined,
    regionKey: string | null | undefined,
    exitKey: string | null | undefined,
  ): string {
    return `${hazard ?? 'unknown'}|${regionKey ?? 'unknown'}|${exitKey ?? 'none'}`;
  }

  isVitalExitBackedOff({ hazard, regionKey, exitKey, stateSig, epoch, now }: VitalExitBackoffQuery): boolean {
    const key = this.vitalBackoffKey(hazard, regionKey, exitKey);
    const entry = this._vitalExitBackoffs.get(key);
    if (!entry) return false;
    if (entry.epoch !== epoch || entry.stateSig !== stateSig || (typeof now === 'number' && Number.isFinite(now) && now >= entry.until)) {
      this._vitalExitBackoffs.delete(key);
      return false;
    }
    return true;
  }

  clearOtherVitalHazardBackoffs(currentHazard: string | null | undefined): void {
    if (!currentHazard) return;
    if (this._activeVitalHazard && this._activeVitalHazard !== currentHazard) {
      for (const [key, entry] of this._vitalExitBackoffs.entries()) {
        if (entry.hazard !== currentHazard) {
          this._vitalExitBackoffs.delete(key);
        }
      }
    }
    this._activeVitalHazard = currentHazard;
  }

  resolveVitalExitInternal(
    intent: AutonomyCandidate | null | undefined,
    { obs = null, pos = null, sectionRev = null, epoch = undefined, now = undefined }: ResolveVitalExitOptions = {},
  ): ResolveVitalExitResult {
    if (!intent || intent.tier !== AUTONOMY_TIERS.VITAL_ESCAPE) {
      return { accepted: true, intent: intent ?? null };
    }
    const obsFields = asObsFields(obs);
    const hazard = intent.hazard ?? null;
    if (hazard) this.clearOtherVitalHazardBackoffs(hazard);

    const effPos = pos ?? intent.pos ?? obsFields?.pos ?? null;
    const effSectionRev =
      sectionRev ??
      intent.localSectionRev ??
      intent.sectionRev ??
      obsFields?.localSectionRev ??
      obsFields?.sectionRev ??
      obsFields?.terrainRev ??
      0;
    const effEpoch = epoch !== undefined ? epoch : (intent.epoch !== undefined ? intent.epoch : this._host.epoch);
    const effNow = typeof now === 'number' && Number.isFinite(now)
      ? now
      : (typeof intent.sampleAt === 'number' && Number.isFinite(intent.sampleAt) ? intent.sampleAt : Date.now());

    let regionKey = intent.regionKey ?? intent.waterRegionKey ?? obsFields?.regionKey ?? obsFields?.waterRegionKey ?? toRegionKey(effPos);
    let exitKey = resolveExitKeyValue(intent.exitKey ?? obsFields?.exitKey, intent.args?.to ?? intent.args);
    let stateSig = resolveStateSigValue(intent.stateSig ?? obsFields?.stateSig, obsFields, effSectionRev);
    let nextArgs = intent.args;

    const refuge = this._breathRefuge;
    if (hazard === 'drowning' && !intent.critical && refuge && refuge.epoch === effEpoch &&
        refuge.regionKey === regionKey && effNow < refuge.until) {
      return { accepted: false, intent: null, rejectedInfo: { hazard, regionKey, exitKey, stateSig } };
    }

    if (this.isVitalExitBackedOff({ hazard, regionKey, exitKey, stateSig, epoch: effEpoch, now: effNow })) {
      const alternateExits = intent.alternateExits ?? obsFields?.alternateExits ?? obsFields?.vital?.alternateExits ?? null;
      let switched = false;
      if (Array.isArray(alternateExits)) {
        for (const alt of alternateExits) {
          const altDest = extractDestPoint(alt);
          const altExitKey = resolveExitKeyValue(alt?.exitKey, altDest);
          const altRegionKey = alt?.regionKey ?? alt?.waterRegionKey ?? regionKey;
          const altStateSig =
            alt?.stateSig !== undefined && alt?.stateSig !== null && String(alt.stateSig).length > 0
              ? String(alt.stateSig)
              : (obsFields ? resolveStateSigValue(null, obsFields, effSectionRev) : stateSig);
          if (!this.isVitalExitBackedOff({ hazard, regionKey: altRegionKey, exitKey: altExitKey, stateSig: altStateSig, epoch: effEpoch, now: effNow })) {
            if (altDest) {
              if (intent.args && typeof intent.args === 'object' && 'to' in intent.args) {
                nextArgs = { ...intent.args, to: copyPoint(altDest) };
              } else {
                nextArgs = { ...(intent.args ?? {}), to: copyPoint(altDest) };
              }
            }
            regionKey = altRegionKey;
            exitKey = altExitKey;
            stateSig = altStateSig;
            switched = true;
            break;
          }
        }
      }
      if (!switched) {
        if (intent.critical === true) {
          return {
            accepted: true,
            intent: {
              ...intent,
              args: nextArgs,
              regionKey,
              exitKey,
              stateSig,
            },
          };
        }
        return {
          accepted: false,
          intent: null,
          rejectedInfo: { hazard, regionKey, exitKey, stateSig },
        };
      }
    }

    return {
      accepted: true,
      intent: {
        ...intent,
        args: nextArgs,
        regionKey,
        exitKey,
        stateSig,
      },
    };
  }

  isDropBackedOff({
    dropId,
    dropPos = null,
    emptySlots = null,
    dropSpawnKey = null,
    dropApproach = null,
    dropCapacity = null,
    dimension = null,
    epoch = this._host.epoch,
    stopGeneration = this._host.stopLatch.stopGeneration,
    now = Date.now(),
  }: DropBackoffOptions = {}): boolean {
    if (dropId == null) return false;
    const entry = this._dropBackoffs.get(dropId);
    if (!entry) return false;
    if (
      (Number.isFinite(now) && now >= entry.until) ||
      entry.epoch !== epoch ||
      entry.stopGeneration !== stopGeneration ||
      (dimension != null && entry.dimension != null && dimension !== entry.dimension) ||
      (dropSpawnKey != null && entry.dropSpawnKey != null && dropSpawnKey !== entry.dropSpawnKey) ||
      (dropApproach != null && entry.dropApproach != null && dropApproach !== entry.dropApproach) ||
      (typeof dropCapacity === 'number' && Number.isFinite(dropCapacity) && typeof entry.dropCapacity === 'number' && Number.isFinite(entry.dropCapacity)
        ? dropCapacity > entry.dropCapacity
        : typeof emptySlots === 'number' && Number.isFinite(emptySlots) && typeof entry.emptySlots === 'number' && Number.isFinite(entry.emptySlots) && emptySlots > entry.emptySlots) ||
      (isValidPoint(dropPos) && isValidPoint(entry.dropPos) && pointDistance(dropPos, entry.dropPos) > DROP_MOVE_RESET_DIST)
    ) {
      this._dropBackoffs.delete(dropId);
      return false;
    }
    return true;
  }

  clearDropBackoff(dropId: number | string | null | undefined): void {
    if (dropId != null) this._dropBackoffs.delete(dropId);
  }

  recordDropBackoff({
    dropId,
    dropPos = null,
    emptySlots = null,
    dropSpawnKey = null,
    dropApproach = null,
    dropCapacity = null,
    dimension = null,
    epoch = this._host.epoch,
    stopGeneration = this._host.stopLatch.stopGeneration,
    now = Date.now(),
    reason = null,
  }: DropBackoffOptions = {}): DropBackoffEntry | null {
    if (dropId == null) return null;
    const entry: DropBackoffEntry = {
      dropId,
      dropSpawnKey,
      dropApproach,
      dropCapacity,
      dimension,
      dropPos: isValidPoint(dropPos) ? copyPoint(dropPos) : null,
      emptySlots: typeof emptySlots === 'number' && Number.isFinite(emptySlots) ? emptySlots : null,
      epoch,
      stopGeneration,
      blockedAt: now,
      until: now + DROP_BACKOFF_MS,
      reason: reason ?? 'blocked',
    };
    setBounded(this._dropBackoffs, dropId, entry);
    return entry;
  }

  recordVitalExitBackoff(key: string, entry: VitalExitBackoffEntry): void {
    setBounded(this._vitalExitBackoffs, key, entry);
  }

  recordMaintenanceBackoff(key: string, entry: MaintenanceBackoffEntry): void {
    setBounded(this._maintenanceBackoffs, key, entry);
  }

  isMaintenanceBackedOff({
    ruleId = 'reflex_eat',
    item = null,
    slot = null,
    foodLevel = null,
    epoch = this._host.epoch,
    now = Date.now(),
  }: MaintenanceBackoffQuery = {}): boolean {
    const key = ruleId ?? 'reflex_eat';
    const entry = this._maintenanceBackoffs.get(key);
    if (!entry) return false;
    if (
      entry.epoch !== epoch ||
      (entry.item != null && item != null && entry.item !== item) ||
      (entry.slot != null && slot != null && entry.slot !== slot) ||
      (typeof entry.foodLevel === 'number' && Number.isFinite(entry.foodLevel) && typeof foodLevel === 'number' && Number.isFinite(foodLevel) && entry.foodLevel !== foodLevel)
    ) {
      this._maintenanceBackoffs.delete(key);
      return false;
    }
    if (Number.isFinite(now) && now >= entry.until) {
      return false;
    }
    return true;
  }

  recordCombatBlocked({
    targetKey,
    sectionRev = 0,
    epoch = this._host.epoch,
    reason = 'blocked',
    now = Date.now(),
    ttlMs = 3000,
  }: {
    targetKey: string;
    sectionRev?: number;
    epoch?: number | null;
    reason?: string;
    now?: number;
    ttlMs?: number;
  }): void {
    setBounded(this._combatBackoffs, targetKey, { epoch, sectionRev, until: now + ttlMs, reason });
  }

  isCombatBackedOff({
    targetKey,
    sectionRev = 0,
    epoch = this._host.epoch,
    now = Date.now(),
  }: {
    targetKey: string;
    sectionRev?: number;
    epoch?: number | null;
    now?: number;
  }): boolean {
    const entry = this._combatBackoffs.get(targetKey);
    if (!entry) return false;
    if (now >= entry.until || entry.epoch !== epoch || entry.sectionRev !== sectionRev) {
      this._combatBackoffs.delete(targetKey);
      return false;
    }
    return true;
  }

  recordRetreatOutcome({
    route = 'safe',
    reached = true,
    pos = null,
    localSectionRev = null,
    sectionRev = 0,
    epoch = this._host.epoch,
    now = Date.now(),
  }: RetreatOutcomeOptions = {}): RetreatBlockEntry | null {
    if (reached === true) {
      this.retreatBlock = null;
      return null;
    }
    const effSectionRev = localSectionRev ?? sectionRev ?? 0;
    const cellKey = toCellKey(pos);
    const validPos = isValidPoint(pos) ? copyPoint(pos) : null;
    const prev = this.retreatBlock;
    const sameSpot = Boolean(
      prev &&
      prev.epoch === epoch &&
      prev.sectionRev === effSectionRev &&
      (prev.pos && validPos ? pointDistance(prev.pos, validPos) < RETREAT_SAME_SPOT_RADIUS : prev.cellKey === cellKey),
    );
    this.retreatBlock = {
      epoch,
      sectionRev: effSectionRev,
      cellKey,
      pos: sameSpot && prev?.pos ? prev.pos : validPos,
      safeBlocked: (sameSpot && prev ? prev.safeBlocked : false) || route === 'safe',
      wildernessBlocked: (sameSpot && prev ? prev.wildernessBlocked : false) || route === 'wilderness',
      blockedAt: now,
      until: now + 1500,
    };
    return this.retreatBlock;
  }

  isRetreatSuppressed(
    pos: unknown,
    sectionRev: number | SectionRevInput | null | undefined = 0,
    epoch: number | null = this._host.epoch,
    now = Date.now(),
    localSectionRev: number | null = null,
    allowEdit = false,
  ): boolean {
    const prev = this.retreatBlock;
    if (!prev) return false;
    const effSectionRev =
      sectionRev && typeof sectionRev === 'object'
        ? (sectionRev.localSectionRev ?? sectionRev.sectionRev ?? 0)
        : (localSectionRev ?? sectionRev ?? 0);
    const cellKey = toCellKey(pos);
    const sameSpot = prev.pos && isValidPoint(pos)
      ? pointDistance(prev.pos, pos) < RETREAT_SAME_SPOT_RADIUS
      : prev.cellKey === cellKey;
    if (
      (Number.isFinite(now) && now >= prev.until) ||
      prev.epoch !== epoch ||
      prev.sectionRev !== effSectionRev ||
      !sameSpot
    ) {
      return false;
    }
    return Boolean(prev.wildernessBlocked || (!allowEdit && prev.safeBlocked) || this._host.stopLatch.halted);
  }

  resolveRetreatRoute(
    pos: unknown,
    sectionRev: number,
    epoch: number | null,
    now: number,
    { allowEdit = false }: { allowEdit?: boolean } = {},
  ): { suppressed: boolean; route: 'safe' | 'wilderness' | null } {
    const cellKey = toCellKey(pos);
    const prev = this.retreatBlock;
    const sameSpot = prev && (prev.pos && isValidPoint(pos)
      ? pointDistance(prev.pos, pos) < RETREAT_SAME_SPOT_RADIUS
      : prev.cellKey === cellKey);
    if (
      !prev ||
      now >= prev.until ||
      prev.epoch !== epoch ||
      prev.sectionRev !== sectionRev ||
      !sameSpot
    ) {
      this.retreatBlock = null;
      return { suppressed: false, route: 'safe' };
    }
    if (prev.wildernessBlocked || this._host.stopLatch.halted) {
      return { suppressed: true, route: null };
    }
    if (prev.safeBlocked && !this._host.stopLatch.halted) {
      if (!allowEdit) {
        return { suppressed: true, route: null };
      }
      return { suppressed: false, route: 'wilderness' };
    }
    return { suppressed: false, route: 'safe' };
  }
}
