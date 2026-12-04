import { AUTONOMY_TIERS } from './stop-latch.js';
import { copyPoint, isValidPoint, pointDistance, toCellKey, toRegionKey } from './anchor-leash.js';

export const VITAL_BACKOFF_BASE_MS = 500;
export const VITAL_BACKOFF_MAX_MS = 2000;
export const BREATH_REFUGE_COOLDOWN_MS = 1500;
export const DROP_BACKOFF_MS = 5000;
export const DROP_MOVE_RESET_DIST = 0.35;
export const MAINTENANCE_BACKOFF_MS = Object.freeze([8_000, 20_000, 45_000]);
export const MAX_BACKOFF_ENTRIES = 128;

export function setBounded<K, V>(map: Map<K, V>, key: K, val: V, cap = MAX_BACKOFF_ENTRIES): void {
  if (map.has(key)) map.delete(key);
  else if (map.size >= cap) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, val);
}

export function extractDestPoint(obj: any) {
  if (!obj || typeof obj !== 'object') return null;
  if (isValidPoint(obj.to)) return obj.to;
  if (isValidPoint(obj.pos)) return obj.pos;
  if (isValidPoint(obj)) return obj;
  return null;
}

export function resolveExitKeyValue(explicitKey: any, destObj: any) {
  if (typeof explicitKey === 'string' && explicitKey.length > 0) return explicitKey;
  const pt = extractDestPoint(destObj);
  return toCellKey(pt) ?? 'none';
}

export function resolveStateSigValue(explicitSig: any, obs: any, sectionRev: any) {
  if (explicitSig !== undefined && explicitSig !== null && String(explicitSig).length > 0) {
    return String(explicitSig);
  }
  const flow = obs?.waterFlowSig ?? obs?.flowSig ?? obs?.waterFlowRev ?? null;
  const rev = Number.isFinite(sectionRev) ? sectionRev : 0;
  return flow != null ? `rev:${rev}:flow:${flow}` : `rev:${rev}`;
}

/**
 * Tracks vital exit backoffs, breath refuge cooldowns, drop pickup backoffs,
 * body-maintenance backoffs, and threat retreat route suppression.
 */
export class BackoffLedger {
  declare _host: any;
  declare retreatBlock: any;
  declare _vitalExitBackoffs: Map<string, any>;
  declare _breathRefuge: any;
  declare _activeVitalHazard: any;
  declare _lastVitalProposal: any;
  declare _dropBackoffs: Map<any, any>;
  declare _maintenanceBackoffs: Map<string, any>;

  constructor(host: any) {
    this._host = host;
    this.retreatBlock = null;
    this._vitalExitBackoffs = new Map();
    this._breathRefuge = null;
    this._activeVitalHazard = null;
    this._lastVitalProposal = null;
    this._dropBackoffs = new Map();
    this._maintenanceBackoffs = new Map();
  }

  resetAll() {
    this.retreatBlock = null;
    this._vitalExitBackoffs.clear();
    this._breathRefuge = null;
    this._dropBackoffs.clear();
    this._maintenanceBackoffs.clear();
    this._activeVitalHazard = null;
    this._lastVitalProposal = null;
  }

  clearMaintenanceBackoffs() {
    this._maintenanceBackoffs.clear();
  }

  vitalBackoffKey(hazard: any, regionKey: any, exitKey: any) {
    return `${hazard ?? 'unknown'}|${regionKey ?? 'unknown'}|${exitKey ?? 'none'}`;
  }

  isVitalExitBackedOff({ hazard, regionKey, exitKey, stateSig, epoch, now }: Record<string, any>) {
    const key = this.vitalBackoffKey(hazard, regionKey, exitKey);
    const entry = this._vitalExitBackoffs.get(key);
    if (!entry) return false;
    if (entry.epoch !== epoch || entry.stateSig !== stateSig || (Number.isFinite(now) && now >= entry.until)) {
      this._vitalExitBackoffs.delete(key);
      return false;
    }
    return true;
  }

  clearOtherVitalHazardBackoffs(currentHazard: any) {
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

  resolveVitalExitInternal(intent: any, { obs = null, pos = null, sectionRev = null, epoch = undefined, now = undefined }: Record<string, any> = {}) {
    if (!intent || intent.tier !== AUTONOMY_TIERS.VITAL_ESCAPE) {
      return { accepted: true, intent: intent ?? null };
    }
    const hazard = intent.hazard ?? null;
    if (hazard) this.clearOtherVitalHazardBackoffs(hazard);

    const effPos = pos ?? intent.pos ?? obs?.pos ?? null;
    const effSectionRev =
      sectionRev ??
      intent.localSectionRev ??
      intent.sectionRev ??
      obs?.localSectionRev ??
      obs?.sectionRev ??
      obs?.terrainRev ??
      0;
    const effEpoch = epoch !== undefined ? epoch : (intent.epoch !== undefined ? intent.epoch : this._host.epoch);
    const effNow = Number.isFinite(now) ? now : (Number.isFinite(intent.sampleAt) ? intent.sampleAt : Date.now());

    let regionKey = intent.regionKey ?? intent.waterRegionKey ?? obs?.regionKey ?? obs?.waterRegionKey ?? toRegionKey(effPos);
    let exitKey = resolveExitKeyValue(intent.exitKey ?? obs?.exitKey, intent.args?.to ?? intent.args);
    let stateSig = resolveStateSigValue(intent.stateSig ?? obs?.stateSig, obs, effSectionRev);
    let nextArgs = intent.args;

    const refuge = this._breathRefuge;
    if (hazard === 'drowning' && !intent.critical && refuge?.epoch === effEpoch &&
        refuge.regionKey === regionKey && effNow < refuge.until) {
      return { accepted: false, intent: null, rejectedInfo: { hazard, regionKey, exitKey, stateSig } };
    }

    if (this.isVitalExitBackedOff({ hazard, regionKey, exitKey, stateSig, epoch: effEpoch, now: effNow })) {
      const alternateExits = intent.alternateExits ?? obs?.alternateExits ?? obs?.vital?.alternateExits ?? null;
      let switched = false;
      if (Array.isArray(alternateExits)) {
        for (const alt of alternateExits) {
          const altDest = extractDestPoint(alt);
          const altExitKey = resolveExitKeyValue(alt?.exitKey, altDest);
          const altRegionKey = alt?.regionKey ?? alt?.waterRegionKey ?? regionKey;
          const altStateSig =
            alt?.stateSig !== undefined && alt?.stateSig !== null && String(alt.stateSig).length > 0
              ? String(alt.stateSig)
              : (obs ? resolveStateSigValue(null, obs, effSectionRev) : stateSig);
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
  }: Record<string, any> = {}) {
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
      (Number.isFinite(dropCapacity) && Number.isFinite(entry.dropCapacity)
        ? dropCapacity > entry.dropCapacity
        : Number.isFinite(emptySlots) && Number.isFinite(entry.emptySlots) && emptySlots > entry.emptySlots) ||
      (isValidPoint(dropPos) && isValidPoint(entry.dropPos) && pointDistance(dropPos, entry.dropPos) > DROP_MOVE_RESET_DIST)
    ) {
      this._dropBackoffs.delete(dropId);
      return false;
    }
    return true;
  }

  clearDropBackoff(dropId: any) {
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
  }: Record<string, any> = {}) {
    if (dropId == null) return null;
    const entry = {
      dropId, dropSpawnKey, dropApproach, dropCapacity, dimension,
      dropPos: isValidPoint(dropPos) ? copyPoint(dropPos) : null,
      emptySlots: Number.isFinite(emptySlots) ? emptySlots : null,
      epoch,
      stopGeneration,
      blockedAt: now,
      until: now + DROP_BACKOFF_MS,
      reason: reason ?? 'blocked',
    };
    setBounded(this._dropBackoffs, dropId, entry);
    return entry;
  }

  recordVitalExitBackoff(key: string, entry: any): void {
    setBounded(this._vitalExitBackoffs, key, entry);
  }

  recordMaintenanceBackoff(key: string, entry: any): void {
    setBounded(this._maintenanceBackoffs, key, entry);
  }

  isMaintenanceBackedOff({ ruleId = 'reflex_eat', item = null, slot = null, foodLevel = null, epoch = this._host.epoch, now = Date.now() }: Record<string, any> = {}) {
    const key = ruleId ?? 'reflex_eat';
    const entry = this._maintenanceBackoffs.get(key);
    if (!entry) return false;
    if (
      entry.epoch !== epoch ||
      (entry.item != null && item != null && entry.item !== item) ||
      (entry.slot != null && slot != null && entry.slot !== slot) ||
      (Number.isFinite(entry.foodLevel) && Number.isFinite(foodLevel) && entry.foodLevel !== foodLevel)
    ) {
      this._maintenanceBackoffs.delete(key);
      return false;
    }
    if (Number.isFinite(now) && now >= entry.until) {
      return false;
    }
    return true;
  }

  recordRetreatOutcome({ route = 'safe', reached = true, pos = null, localSectionRev = null, sectionRev = 0, epoch = this._host.epoch, now = Date.now() }: Record<string, any> = {}) {
    if (reached === true) {
      this.retreatBlock = null;
      return null;
    }
    const effSectionRev = localSectionRev ?? sectionRev ?? 0;
    const cellKey = toCellKey(pos);
    const prev = this.retreatBlock;
    const sameCell =
      prev &&
      prev.epoch === epoch &&
      prev.sectionRev === effSectionRev &&
      prev.cellKey === cellKey;
    this.retreatBlock = {
      epoch,
      sectionRev: effSectionRev,
      cellKey,
      safeBlocked: (sameCell ? prev.safeBlocked : false) || route === 'safe',
      wildernessBlocked: (sameCell ? prev.wildernessBlocked : false) || route === 'wilderness',
      blockedAt: now,
      until: now + 1500,
    };
    return this.retreatBlock;
  }

  isRetreatSuppressed(pos: any, sectionRev: any = 0, epoch = this._host.epoch, now = Date.now(), localSectionRev = null) {
    const prev = this.retreatBlock;
    if (!prev) return false;
    const effSectionRev =
      sectionRev && typeof sectionRev === 'object'
        ? (sectionRev.localSectionRev ?? sectionRev.sectionRev ?? 0)
        : (localSectionRev ?? sectionRev ?? 0);
    const cellKey = toCellKey(pos);
    if (
      (Number.isFinite(now) && now >= prev.until) ||
      prev.epoch !== epoch ||
      prev.sectionRev !== effSectionRev ||
      prev.cellKey !== cellKey
    ) {
      return false;
    }
    return Boolean(prev.wildernessBlocked || this._host.stopLatch.halted);
  }

  resolveRetreatRoute(pos: any, sectionRev: any, epoch: any, now: any) {
    const cellKey = toCellKey(pos);
    const prev = this.retreatBlock;
    if (
      !prev ||
      now >= prev.until ||
      prev.epoch !== epoch ||
      prev.sectionRev !== sectionRev ||
      prev.cellKey !== cellKey
    ) {
      this.retreatBlock = null;
      return { suppressed: false, route: 'safe' };
    }
    if (prev.wildernessBlocked || this._host.stopLatch.halted) {
      return { suppressed: true, route: null };
    }
    if (prev.safeBlocked && !this._host.stopLatch.halted) {
      return { suppressed: false, route: 'wilderness' };
    }
    return { suppressed: false, route: 'safe' };
  }
}
