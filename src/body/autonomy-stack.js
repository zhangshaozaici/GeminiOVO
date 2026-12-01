import { ALWAYS_EDIBLE_FOODS } from './survival/food-catalog.js';
import { ERROR_CODES as E, ContractError } from '../contracts/index.js';
import { decisionForObservation, evaluateCombatEatPreemption, isEscapeDisposition } from './combat/defense-planner.js';
import { bindEpisodeCache, buildFullCombatKit, createCombatEpisodeStore, episodeForDecision, evaluateDefenseIntent, shieldBlockInput } from './combat/defense-adapter.js';
import { UnreachableTargetCache, assessReflexThreat, buildCombatSnapshot, entityPos, targetKeyOf } from './combat/targeting.js';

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

export function snapshotActiveReflex(lease, epoch) {
  if (!lease || lease.epoch !== epoch || lease.signal?.aborted || !['reflex', 'fall-water'].includes(lease.jobId)) return null;
  return { tier:lease.tier, action:lease.action, hazard:lease.hazard ?? null, target:lease.target ?? null };
}

export const ANCHOR_KINDS = Object.freeze({
  WORK: 'work',
  BASE: 'base',
});

const DEFAULT_LEASH_RADII = Object.freeze({
  work: 12,
  base: 24,
});

const VITAL_BACKOFF_BASE_MS = 500;
const VITAL_BACKOFF_MAX_MS = 2000;
const BREATH_REFUGE_COOLDOWN_MS = 1500;
const RETURN_STABLE_WINDOW_MS = 1500;
const RETURN_BLOCKED_COOLDOWN_MS = 3000;
const DROP_BACKOFF_MS = 5000;
const DROP_MOVE_RESET_DIST = 0.35;

const isIdlePickup = (tier, ruleId, action, entityId) =>
  (tier === AUTONOMY_TIERS.IDLE_AUTONOMY || tier == null) &&
  (ruleId === 'idle_pickup' || (action === 'mc.move' && entityId != null));

function isValidPoint(pos) {
  return Boolean(pos && typeof pos === 'object' && Number.isFinite(pos.x) && Number.isFinite(pos.y) && Number.isFinite(pos.z));
}

function copyPoint(pos) {
  return { x: Number(pos.x), y: Number(pos.y), z: Number(pos.z) };
}

function pointDistance(a, b) {
  if (!isValidPoint(a) || !isValidPoint(b)) return Infinity;
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

function toCellKey(pos) {
  if (!isValidPoint(pos)) return null;
  return `${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`;
}

function toRegionKey(pos) {
  if (!isValidPoint(pos)) return 'unknown';
  return `${Math.floor(pos.x / 4)},${Math.floor(pos.y / 4)},${Math.floor(pos.z / 4)}`;
}

function extractDestPoint(obj) {
  if (!obj || typeof obj !== 'object') return null;
  if (isValidPoint(obj.to)) return obj.to;
  if (isValidPoint(obj.pos)) return obj.pos;
  if (isValidPoint(obj)) return obj;
  return null;
}

function resolveExitKeyValue(explicitKey, destObj) {
  if (typeof explicitKey === 'string' && explicitKey.length > 0) return explicitKey;
  const pt = extractDestPoint(destObj);
  return toCellKey(pt) ?? 'none';
}

function resolveStateSigValue(explicitSig, obs, sectionRev) {
  if (explicitSig !== undefined && explicitSig !== null && String(explicitSig).length > 0) {
    return String(explicitSig);
  }
  const flow = obs?.waterFlowSig ?? obs?.flowSig ?? obs?.waterFlowRev ?? null;
  const rev = Number.isFinite(sectionRev) ? sectionRev : 0;
  return flow != null ? `rev:${rev}:flow:${flow}` : `rev:${rev}`;
}

/**
 * Checks whether a 3D position lies within an active leash radius (+ optional margin).
 */
export function isWithinLeash(pos, leash, extraMargin = 0) {
  if (!leash || !isValidPoint(leash.pos)) return true;
  if (!isValidPoint(pos)) return false;
  const margin = Number.isFinite(extraMargin) ? extraMargin : 0;
  const limit = Math.max(0, (Number.isFinite(leash.radius) ? leash.radius : 0) + margin);
  return pointDistance(pos, leash.pos) <= limit;
}

/**
 * Lifecycle-independent stop latch.
 * Once stopped, background autonomy remains halted across death/respawn/dimension/epoch changes
 * until an explicit resumeAutonomy() call. Explicit cognitive commands may run via allowCognitiveTask()
 * without unlocking idle or background autonomous chains.
 */
export class StopLatch {
  constructor({ clock = Date.now, halted = false, autonomyMode = null, haltOrigin = 'none', haltQuerySeq = null } = {}) {
    this._clock = clock;
    const initialHalted = autonomyMode !== null ? autonomyMode === 'halted' : Boolean(halted);
    this.autonomyMode = initialHalted ? 'halted' : 'active';
    this.haltOrigin = initialHalted ? haltOrigin : 'none';
    this.haltQuerySeq = initialHalted ? (haltQuerySeq ?? null) : null;
    this.stopGeneration = 0;
    this.haltedAt = initialHalted ? this._clock() : null;
    this.lastStopAt = initialHalted ? this.haltedAt : 0;
    this.cognitiveAllowed = !initialHalted;
    this.lastLifecycleEvent = null;
    Object.defineProperties(this, {
      _lifecycleSeq: { value: 0, writable: true, enumerable: false },
      _commandSeq: { value: 0, writable: true, enumerable: false },
    });
  }

  get halted() {
    return this.autonomyMode === 'halted';
  }

  set halted(value) {
    this.autonomyMode = value ? 'halted' : 'active';
  }

  stop(now = this._clock(), { origin = 'tool_stop', querySeq = null } = {}) {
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

  cancelTask(now = this._clock()) {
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
  onLifecycle(event, now) {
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
  allowCognitiveTask() {
    this.cognitiveAllowed = true;
    this._commandSeq += 1;
  }

  /**
   * Explicitly resumes all autonomous tiers while preserving lastStopAt fencing.
   */
  resumeAutonomy() {
    this.autonomyMode = 'active';
    this.haltOrigin = 'none';
    this.haltQuerySeq = null;
    this.haltedAt = null;
    this.cognitiveAllowed = true;
  }

  snapshot() {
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

/**
 * Six-tier priority arbiter producing typed proposals for Daemon BodySlot.
 */
export class AutonomyStack {
  constructor({
    stopLatch = new StopLatch(),
    epoch = null,
    worldProfile = null,
    dimension = null,
    unreachableCache = new UnreachableTargetCache(),
    fallWaterReflex = false,
  } = {}) {
    this.stopLatch = stopLatch;
    this.epoch = epoch;
    this._worldProfile = worldProfile ?? null;
    this._dimension = dimension ?? null;
    this.unreachableCache = unreachableCache ?? new UnreachableTargetCache();
    this.setFallWaterReflex(fallWaterReflex);
    this.retreatBlock = null;
    this._rules = [];
    this._seq = 0;
    this._anchors = { work: null, base: null };
    this._anchorMeta = { work: null, base: null };
    this._returnIntent = null;
    this._blockedReturn = null;
    this._lastThreatAt = null;
    this._lastDrowningVitalAt = null;
    this._vitalExitBackoffs = new Map();
    this._breathRefuge = null;
    this._activeVitalHazard = null;
    this._lastVitalProposal = null;
    this._dropBackoffs = new Map();
    this.reports = new WeakSet();
    this._lastLifecycleSeq = this.stopLatch._lifecycleSeq ?? 0;
    this._lastCommandSeq = this.stopLatch._commandSeq ?? 0;
    this._readinessState = 'available';
    this._recoveryReason = null;
    this._recoveryAnchor = null;
    this._recoveryEnteredAt = null;
    this._activeEat = null;
    this.combatEpisodeStore = createCombatEpisodeStore(this.unreachableCache);
    this._combatOwner = null;
    this._combatRecovery = null;
    this._lastKnockbackWaitHint = null;
  }

  attachCombat(owner) {
    this._combatOwner = owner;
    return () => { if (this._combatOwner === owner) this._combatOwner = null; };
  }

  get combatFuses() { return this.combatEpisodeStore.fuseTracker; }

  combatRecovering(epoch, generation) {
    return this._combatRecovery?.epoch === epoch && this._combatRecovery.generation === generation;
  }

  recordCombatRecovery(recover, epoch, generation) {
    this._combatRecovery = recover ? { epoch, generation } : null;
  }

  readinessState() {
    return this._readinessState;
  }

  setReadinessState(state, { reason = null, anchor = null, at = Date.now() } = {}) {
    if (state !== 'recovering' && state !== 'available') {
      throw new ContractError(E.BAD_ARGUMENT, `Invalid readiness state "${state}".`);
    }
    this._readinessState = state;
    this._recoveryReason = state === 'recovering' ? (reason ?? 'respawn') : null;
    this._recoveryEnteredAt = state === 'recovering' ? (Number.isFinite(at) ? at : Date.now()) : null;
    if (state === 'available') {
      this._recoveryAnchor = null;
    } else if (anchor && isValidPoint(anchor.pos ?? anchor)) {
      const p = anchor.pos ?? anchor;
      this._recoveryAnchor = {
        kind: anchor.kind ?? 'respawn',
        pos: copyPoint(p),
        radius: Number.isFinite(anchor.radius) && anchor.radius > 0 ? anchor.radius : DEFAULT_LEASH_RADII.work,
        epoch: this.epoch,
      };
    }
    return this._readinessState;
  }

  snapshot() {
    return {
      readinessState: this._readinessState,
      recoveryReason: this._recoveryReason,
      recoveryAnchor: this._recoveryAnchor ? { ...this._recoveryAnchor, pos: copyPoint(this._recoveryAnchor.pos) } : null,
      epoch: this.epoch,
      stopLatch: this.stopLatch.snapshot(),
    };
  }

  setFallWaterReflex(enabled = false) {
    this.fallWaterReflex = enabled === true;
  }

  recordUnreachableTarget(entry = {}) {
    return this.unreachableCache.record({ epoch: this.epoch, ...entry });
  }

  clearUnreachableCache() {
    this.unreachableCache.clear();
    this.retreatBlock = null;
  }

  _clearWorkState({ clearAnchor = true, clearBlocked = true } = {}) {
    if (clearAnchor) {
      this._anchors.work = null;
      this._anchorMeta.work = null;
    }
    this._returnIntent = null;
    this._lastThreatAt = null;
    this._lastDrowningVitalAt = null;
    if (clearBlocked) {
      this._blockedReturn = null;
    }
  }

  _assertAnchorKind(kind) {
    if (kind !== ANCHOR_KINDS.WORK && kind !== ANCHOR_KINDS.BASE) {
      throw new ContractError(E.BAD_ARGUMENT, `Unknown anchor kind "${kind}". Expected "work" or "base".`);
    }
  }

  _findMatchingThreat(threats, cand, { leash = null, margin = 0 } = {}) {
    const list = Array.isArray(threats) ? threats : [];
    if (!cand || list.length === 0) return null;
    const targetId = cand.targetId ?? cand.args?.entityId ?? cand.args?.targetId ?? null;
    const targetName = cand.target ?? cand.args?.target ?? null;
    if (targetId != null || targetName != null) {
      return list.find(
        t => targetId != null ? t.id === targetId : t.name === targetName
      ) ?? null;
    }
    if (!leash) return null;
    return list.find((t) => {
      const tp = t?.pos ?? t?.position;
      return isValidPoint(tp) && this.isWithinLeash(tp, leash, margin);
    }) ?? list[0] ?? null;
  }

  setEpoch(epoch, lifecycleEvent, opts = {}) {
    this.epoch = epoch;
    this.retreatBlock = null;
    this._clearWorkState();
    this._vitalExitBackoffs.clear();
    this._breathRefuge = null;
    this._dropBackoffs.clear();
    this._activeVitalHazard = null;
    this._lastVitalProposal = null;
    this._activeEat = null;
    this.combatEpisodeStore.reset(opts.now);
    this._combatOwner = null;
    this._combatRecovery = null;
    if (lifecycleEvent !== undefined) {
      this.stopLatch.onLifecycle(lifecycleEvent);
    }
    this._lastLifecycleSeq = this.stopLatch._lifecycleSeq ?? 0;
    if (lifecycleEvent === 'death' || lifecycleEvent === 'respawn') {
      const respawnPt = opts?.respawnPos ?? opts?.pos ?? null;
      const baseValid = this._isAnchorValid(ANCHOR_KINDS.BASE, { epoch }) ? this._anchors.base : null;
      const anchorPt = isValidPoint(respawnPt)
        ? { kind: 'respawn', pos: copyPoint(respawnPt), radius: opts?.radius ?? DEFAULT_LEASH_RADII.work, epoch }
        : baseValid
          ? { kind: 'base', pos: copyPoint(baseValid.pos), radius: baseValid.radius, epoch }
          : null;
      this._readinessState = 'recovering';
      this._recoveryReason = lifecycleEvent;
      this._recoveryEnteredAt = Number.isFinite(opts?.now) ? opts.now : Date.now();
      this._recoveryAnchor = anchorPt;
    }
  }

  notifyNewCommand() {
    this._clearWorkState();
  }

  clearReturnIntent() {
    this._clearWorkState({ clearAnchor: false, clearBlocked: false });
  }

  _syncExternalSignals(obs) {
    const lifecycleSeq = this.stopLatch._lifecycleSeq ?? 0;
    const commandSeq = this.stopLatch._commandSeq ?? 0;
    if (lifecycleSeq !== this._lastLifecycleSeq) {
      this._lastLifecycleSeq = lifecycleSeq;
      this._clearWorkState();
    }
    if (commandSeq !== this._lastCommandSeq || obs?.newCommand === true || obs?.explicitTaskResume === true) {
      this._lastCommandSeq = commandSeq;
      this.notifyNewCommand();
      if (this._readinessState === 'recovering') {
        this._readinessState = 'available';
        this._recoveryReason = null;
        this._recoveryAnchor = null;
      }
    }

    const obsProfile = obs?.profile ?? obs?.worldProfile ?? obs?.threatSample?.scope?.profile ?? null;
    if (obsProfile !== null && obsProfile !== undefined) {
      if (this._worldProfile !== null && obsProfile !== this._worldProfile) {
        this.notifyNewCommand();
      }
      this._worldProfile = obsProfile;
    }

    const obsDimension = obs?.dimension ?? obs?.threatSample?.scope?.dimension ?? null;
    if (obsDimension !== null && obsDimension !== undefined) {
      if (this._dimension !== null && obsDimension !== this._dimension) {
        this.notifyNewCommand();
      }
      this._dimension = obsDimension;
    }

    const hp = obs?.hp ?? obs?.health ?? obs?.threatSample?.hp ?? obs?.threatSample?.health;
    const isDead = obs?.dead === true || (Number.isFinite(hp) && hp <= 0);
    if (isDead) {
      this._readinessState = 'recovering';
      this._recoveryReason = 'death';
      this._activeEat = null;
    }
    if (this.stopLatch.halted || isDead) {
      this._clearWorkState({ clearAnchor: isDead, clearBlocked: false });
    }
  }

  /**
   * Sets a fixed `'work'` or `'base'` anchor for leash containment and post-threat return.
   */
  setAnchor(kind, anchor) {
    this._assertAnchorKind(kind);
    if (anchor === null || anchor === undefined) {
      this.clearAnchor(kind);
      return null;
    }
    if (typeof anchor !== 'object' || Array.isArray(anchor)) {
      throw new ContractError(E.BAD_ARGUMENT, `Anchor "${kind}" must be an object or null.`);
    }
    const rawPos = anchor.pos ?? anchor;
    if (!isValidPoint(rawPos)) {
      throw new ContractError(E.BAD_ARGUMENT, `Anchor "${kind}" requires finite numeric x, y, z coordinates.`);
    }
    if (kind === ANCHOR_KINDS.BASE && (anchor.source === 'idle_pickup' || anchor.source === 'pickup')) {
      throw new ContractError(E.BAD_ARGUMENT, 'Idle pickup short anchors cannot be promoted to base anchors.');
    }
    const radius = anchor.radius === undefined || anchor.radius === null
      ? DEFAULT_LEASH_RADII[kind]
      : anchor.radius;
    if (typeof radius !== 'number' || !Number.isFinite(radius) || radius <= 0) {
      throw new ContractError(E.BAD_ARGUMENT, `Anchor "${kind}".radius must be a finite positive number.`);
    }
    const worldProfile = anchor.worldProfile ?? anchor.profile ?? this._worldProfile ?? null;
    if (worldProfile !== null && (typeof worldProfile !== 'string' || !worldProfile.trim())) {
      throw new ContractError(E.BAD_ARGUMENT, `Anchor "${kind}".worldProfile must be a non-empty string or null.`);
    }
    const dimension = anchor.dimension ?? this._dimension ?? null;
    if (dimension !== null && (typeof dimension !== 'string' || !dimension.trim())) {
      throw new ContractError(E.BAD_ARGUMENT, `Anchor "${kind}".dimension must be a non-empty string or null.`);
    }
    const entry = {
      worldProfile: worldProfile ? worldProfile.trim() : null,
      dimension: dimension ? dimension.trim() : null,
      epoch: anchor.epoch !== undefined ? anchor.epoch : this.epoch,
      stopGeneration: anchor.stopGeneration !== undefined ? anchor.stopGeneration : this.stopLatch.stopGeneration,
      pos: copyPoint(rawPos),
      radius,
      source: anchor.source ?? (kind === ANCHOR_KINDS.BASE ? 'profile' : 'work'),
    };
    this._anchors[kind] = entry;
    this._anchorMeta[kind] = {
      lifecycleSeq: this.stopLatch._lifecycleSeq ?? 0,
      commandSeq: this.stopLatch._commandSeq ?? 0,
    };
    this._clearWorkState({ clearAnchor: false });
    return this.getAnchor(kind);
  }

  getAnchor(kind) {
    this._assertAnchorKind(kind);
    if (!this._isAnchorValid(kind)) {
      if (kind === ANCHOR_KINDS.WORK) {
        this._anchors.work = null;
        this._anchorMeta.work = null;
      }
      return null;
    }
    const entry = this._anchors[kind];
    return entry ? { ...entry, pos: copyPoint(entry.pos) } : null;
  }

  clearAnchor(kind) {
    this._assertAnchorKind(kind);
    const existed = Boolean(this._anchors[kind]);
    this._anchors[kind] = null;
    this._anchorMeta[kind] = null;
    if (this._returnIntent?.anchorKind === kind) {
      this.clearReturnIntent();
    }
    if (this._blockedReturn?.anchorKind === kind) {
      this._blockedReturn = null;
    }
    return existed;
  }

  _isAnchorValid(kind, {
    profile = this._worldProfile,
    dimension = this._dimension,
    epoch = this.epoch,
    stopGeneration = this.stopLatch.stopGeneration,
  } = {}) {
    const entry = this._anchors[kind];
    const meta = this._anchorMeta[kind];
    if (!entry) return false;
    if (entry.worldProfile != null && profile != null && entry.worldProfile !== profile) return false;
    if (entry.dimension != null && dimension != null && entry.dimension !== dimension) return false;
    if (kind === ANCHOR_KINDS.WORK) {
      if (entry.epoch != null && epoch != null && entry.epoch !== epoch) return false;
      if (entry.stopGeneration != null && stopGeneration != null && entry.stopGeneration !== stopGeneration) return false;
      if (meta && meta.lifecycleSeq !== (this.stopLatch._lifecycleSeq ?? 0)) return false;
      if (meta && meta.commandSeq !== (this.stopLatch._commandSeq ?? 0)) return false;
    }
    return true;
  }

  /**
   * Resolves the currently active leash (`work` takes precedence over `base` when valid).
   */
  resolveActiveLeash({ profile, dimension, epoch, stopGeneration } = {}) {
    const scope = {
      profile: profile !== undefined ? profile : this._worldProfile,
      dimension: dimension !== undefined ? dimension : this._dimension,
      epoch: epoch !== undefined ? epoch : this.epoch,
      stopGeneration: stopGeneration !== undefined ? stopGeneration : this.stopLatch.stopGeneration,
    };
    for (const kind of [ANCHOR_KINDS.WORK, ANCHOR_KINDS.BASE]) {
      if (this._isAnchorValid(kind, scope)) {
        const entry = this._anchors[kind];
        return { kind, ...entry, pos: copyPoint(entry.pos) };
      }
    }
    return null;
  }

  isWithinLeash(pos, leash, extraMargin = 0) {
    return isWithinLeash(pos, leash, extraMargin);
  }

  _armReturnIntent(leash, { now, epoch, stopGeneration, profile, dimension } = {}) {
    if (!leash || this.stopLatch.halted) return;
    this._returnIntent = {
      anchorKind: leash.kind,
      anchorPos: copyPoint(leash.pos),
      radius: leash.radius,
      epoch,
      stopGeneration,
      profile: profile ?? null,
      dimension: dimension ?? null,
      lifecycleSeq: this.stopLatch._lifecycleSeq ?? 0,
      commandSeq: this.stopLatch._commandSeq ?? 0,
      armedAt: now,
      threatClearedAt: null,
      inProgress: this._returnIntent?.anchorKind === leash.kind ? Boolean(this._returnIntent.inProgress) : false,
    };
  }

  /**
   * Evaluates whether a low-priority safe return (`IDLE_AUTONOMY` / `mc.move` with zero edits)
   * should be proposed after threats subside and a stability window elapses.
   */
  evaluatePostThreatReturn(obs = {}) {
    this._syncExternalSignals(obs);
    if (this.stopLatch.halted || this._readinessState === 'recovering') {
      this._returnIntent = null;
      return null;
    }
    const threatSample = obs?.threatSample ?? null;
    const epoch = obs?.epoch !== undefined ? obs.epoch : this.epoch;
    const stopGeneration = obs?.stopGeneration !== undefined ? obs.stopGeneration : this.stopLatch.stopGeneration;
    if (epoch !== this.epoch || stopGeneration !== this.stopLatch.stopGeneration) {
      this._returnIntent = null;
      return null;
    }
    const hp = obs?.hp ?? obs?.health ?? threatSample?.hp ?? threatSample?.health;
    if (obs?.dead === true || (Number.isFinite(hp) && hp <= 0)) {
      this._returnIntent = null;
      return null;
    }
    if (obs?.returnBlocked === true || obs?.returnRouteSafe === false || obs?.safeRouteAvailable === false || obs?.routeSafe === false) {
      this._returnIntent = null;
      return null;
    }
    const ownerTier = obs?.activeSlotTier ?? obs?.currentOwnerTier ?? null;
    const foregroundActive = Boolean(obs?.foregroundActive);
    const allowExistingInProgress = Boolean(obs?._allowExistingInProgress && this._returnIntent?.inProgress === true && !foregroundActive);
    if ((foregroundActive || ownerTier === AUTONOMY_TIERS.COGNITIVE_TASK) && !allowExistingInProgress) {
      return null;
    }

    const now = obs?.sampleAt ?? obs?.now ?? threatSample?.sampleAt ?? Date.now();
    const profile = obs?.profile ?? obs?.worldProfile ?? threatSample?.scope?.profile ?? this._worldProfile;
    const dimension = obs?.dimension ?? threatSample?.scope?.dimension ?? this._dimension;
    const leash = this.resolveActiveLeash({ profile, dimension, epoch, stopGeneration });
    if (!leash) {
      this._returnIntent = null;
      return null;
    }

    const pos = obs?.pos ?? threatSample?.pos ?? null;
    if (!isValidPoint(pos)) return null;

    const threats = obs?.threats ?? threatSample?.threats ?? [];
    const dw = obs?.damageWindow ?? threatSample?.damageWindow ?? null;
    const hasExplicitNonDrowning = Boolean(dw && Object.hasOwn(dw, 'lastNonDrowningDamageAt'));
    const recentDamageAt = hasExplicitNonDrowning
      ? (dw.lastNonDrowningDamageAt ?? null)
      : (dw?.lastDamageAt ?? null);
    const stableWindowMs = Number.isFinite(obs?.stableWindowMs) && obs.stableWindowMs >= 0
      ? obs.stableWindowMs
      : RETURN_STABLE_WINDOW_MS;
    const isDrowningVital = obs?.vital?.hazard === 'drowning';
    if (isDrowningVital && Number.isFinite(now)) {
      this._lastDrowningVitalAt = now;
    }
    const dwEntries = Array.isArray(dw?.events) ? dw.events : (Array.isArray(dw?.entries) ? dw.entries : null);
    const recentEntries = !hasExplicitNonDrowning && dwEntries && Number.isFinite(now)
      ? dwEntries.filter((e) => Number.isFinite(e?.at) && now >= e.at && now - e.at < stableWindowMs)
      : null;
    const allRecentEntriesDrowning = Boolean(
      recentEntries &&
      recentEntries.length > 0 &&
      recentEntries.every((e) => e.cause === 'drowning')
    );
    const suppressedLegacyDrowningDamage = Boolean(
      !hasExplicitNonDrowning &&
      (
        allRecentEntriesDrowning ||
        (Number.isFinite(this._lastDrowningVitalAt) &&
          Number.isFinite(recentDamageAt) &&
          recentDamageAt <= this._lastDrowningVitalAt + 250 &&
          (threats?.length ?? 0) === 0)
      )
    );
    const hasRecentDamage =
      !isDrowningVital &&
      !suppressedLegacyDrowningDamage &&
      Number.isFinite(recentDamageAt) &&
      Number.isFinite(now) &&
      now >= recentDamageAt &&
      now - recentDamageAt < stableWindowMs;
    const shouldArmThreat =
      obs?.inThreat === true ||
      Boolean(obs?.vital && !isDrowningVital) ||
      hasRecentDamage;
    const hasOngoingThreat =
      shouldArmThreat ||
      isDrowningVital ||
      (Array.isArray(threats) && threats.length > 0);

    if (shouldArmThreat) {
      this._lastThreatAt = now;
      this._armReturnIntent(leash, { now, epoch, stopGeneration, profile, dimension });
      return null;
    }
    if (hasOngoingThreat) {
      if (
        this._returnIntent &&
        this._returnIntent.anchorKind === leash.kind &&
        this._returnIntent.epoch === epoch &&
        this._returnIntent.stopGeneration === stopGeneration
      ) {
        this._returnIntent.threatClearedAt = null;
      }
      return null;
    }

    const returnRange = Number.isFinite(obs?.returnRange) && obs.returnRange >= 0
      ? obs.returnRange
      : Math.min(4, Math.max(1, Math.floor(leash.radius * 0.25) || 1));
    const distToAnchor = pointDistance(pos, leash.pos);
    const outsideLeash = !this.isWithinLeash(pos, leash);
    const inProgress = Boolean(
      this._returnIntent?.inProgress &&
      this._returnIntent.anchorKind === leash.kind &&
      this._returnIntent.epoch === epoch &&
      this._returnIntent.stopGeneration === stopGeneration
    );

    if (distToAnchor <= returnRange || (!outsideLeash && !inProgress && obs?.forceReturn !== true)) {
      if (distToAnchor <= returnRange || !outsideLeash) {
        this._returnIntent = null;
      }
      return null;
    }

    const sectionRev =
      obs?.localSectionRev ??
      threatSample?.scope?.localSectionRev ??
      obs?.sectionRev ??
      obs?.terrainRev ??
      threatSample?.scope?.sectionRev ??
      0;
    const cellKey = toCellKey(pos);
    if (
      this._blockedReturn &&
      now < this._blockedReturn.until &&
      this._blockedReturn.epoch === epoch &&
      this._blockedReturn.sectionRev === sectionRev &&
      this._blockedReturn.cellKey === cellKey &&
      this._blockedReturn.anchorKind === leash.kind
    ) {
      return null;
    }
    this._blockedReturn = null;

    const explicitClearedAt = Number.isFinite(obs?.threatClearedAt)
      ? obs.threatClearedAt
      : (Number.isFinite(obs?.lastThreatAt) ? obs.lastThreatAt : null);
    const hasMatchingReturnIntent = Boolean(
      this._returnIntent &&
      this._returnIntent.anchorKind === leash.kind &&
      this._returnIntent.epoch === epoch &&
      this._returnIntent.stopGeneration === stopGeneration
    );
    const hasThreatHistory = Boolean(
      hasMatchingReturnIntent ||
      explicitClearedAt !== null ||
      Number.isFinite(this._lastThreatAt) ||
      obs?.hasThreatHistory === true
    );
    if (!hasThreatHistory) {
      return null;
    }
    if (!hasMatchingReturnIntent) {
      this._armReturnIntent(leash, { now, epoch, stopGeneration, profile, dimension });
    }
    if (this._returnIntent.threatClearedAt === null) {
      this._returnIntent.threatClearedAt = explicitClearedAt ?? now;
    }
    const refClearedAt = explicitClearedAt ?? this._returnIntent.threatClearedAt;
    if (Number.isFinite(now) && Number.isFinite(refClearedAt) && now - refClearedAt < stableWindowMs) {
      return null;
    }

    this._returnIntent.inProgress = true;
    return {
      kind: 'autonomy_proposal',
      ruleId: 'post_threat_return',
      tier: AUTONOMY_TIERS.IDLE_AUTONOMY,
      id: 'mc.move',
      action: 'mc.move',
      args: {
        to: copyPoint(leash.pos),
        range: returnRange,
        route: 'safe',
        maxBreak: 0,
        maxPlace: 0,
        timeoutMs: 6000,
      },
      safeOnly: true,
      allowEdit: false,
      anchorKind: leash.kind,
      anchorPos: copyPoint(leash.pos),
      leashRadius: leash.radius,
      epoch,
      stopGeneration,
      sampleAt: Number.isFinite(now) ? now : null,
    };
  }

  _vitalBackoffKey(hazard, regionKey, exitKey) {
    return `${hazard ?? 'unknown'}|${regionKey ?? 'unknown'}|${exitKey ?? 'none'}`;
  }

  _isVitalExitBackedOff({ hazard, regionKey, exitKey, stateSig, epoch, now }) {
    const key = this._vitalBackoffKey(hazard, regionKey, exitKey);
    const entry = this._vitalExitBackoffs.get(key);
    if (!entry) return false;
    if (entry.epoch !== epoch || entry.stateSig !== stateSig || (Number.isFinite(now) && now >= entry.until)) {
      this._vitalExitBackoffs.delete(key);
      return false;
    }
    return true;
  }

  _clearOtherVitalHazardBackoffs(currentHazard) {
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

  _resolveVitalExitInternal(intent, { obs = null, pos = null, sectionRev = null, epoch = undefined, now = undefined } = {}) {
    if (!intent || intent.tier !== AUTONOMY_TIERS.VITAL_ESCAPE) {
      return { accepted: true, intent: intent ?? null };
    }
    const hazard = intent.hazard ?? null;
    if (hazard) this._clearOtherVitalHazardBackoffs(hazard);

    const effPos = pos ?? intent.pos ?? obs?.pos ?? null;
    const effSectionRev =
      sectionRev ??
      intent.localSectionRev ??
      intent.sectionRev ??
      obs?.localSectionRev ??
      obs?.sectionRev ??
      obs?.terrainRev ??
      0;
    const effEpoch = epoch !== undefined ? epoch : (intent.epoch !== undefined ? intent.epoch : this.epoch);
    const effNow = Number.isFinite(now) ? now : (Number.isFinite(intent.sampleAt) ? intent.sampleAt : Date.now());

    let regionKey = intent.regionKey ?? intent.waterRegionKey ?? obs?.regionKey ?? obs?.waterRegionKey ?? toRegionKey(effPos);
    let exitKey = resolveExitKeyValue(intent.exitKey ?? obs?.exitKey, intent.args?.to ?? intent.args);
    let stateSig = resolveStateSigValue(intent.stateSig ?? obs?.stateSig, obs, effSectionRev);
    let nextArgs = intent.args;

    const refuge=this._breathRefuge;
    if (hazard === 'drowning' && !intent.critical && refuge?.epoch === effEpoch &&
        refuge.regionKey === regionKey && effNow < refuge.until) {
      return { accepted:false, intent:null, rejectedInfo:{ hazard, regionKey, exitKey, stateSig } };
    }

    if (this._isVitalExitBackedOff({ hazard, regionKey, exitKey, stateSig, epoch: effEpoch, now: effNow })) {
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
          if (!this._isVitalExitBackedOff({ hazard, regionKey: altRegionKey, exitKey: altExitKey, stateSig: altStateSig, epoch: effEpoch, now: effNow })) {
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

  /**
   * Resolves a VITAL_ESCAPE intent against active exit backoffs, clearing stale backoffs
   * from other hazards and substituting a non-backed-off alternate exit when available.
   */
  resolveVitalExit(intent, opts = {}) {
    return this._resolveVitalExitInternal(intent, opts).intent;
  }

  isDropBackedOff({
    dropId,
    dropPos = null,
    emptySlots = null,
    dropSpawnKey = null,
    dropApproach = null,
    dropCapacity = null,
    dimension = null,
    epoch = this.epoch,
    stopGeneration = this.stopLatch.stopGeneration,
    now = Date.now(),
  } = {}) {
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

  clearDropBackoff(dropId) {
    if (dropId != null) this._dropBackoffs.delete(dropId);
  }

  _recordDropBackoff({
    dropId,
    dropPos = null,
    emptySlots = null,
    dropSpawnKey = null,
    dropApproach = null,
    dropCapacity = null,
    dimension = null,
    epoch = this.epoch,
    stopGeneration = this.stopLatch.stopGeneration,
    now = Date.now(),
    reason = null,
  } = {}) {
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
    this._dropBackoffs.set(dropId, entry);
    return entry;
  }

  /**
   * Unified outcome sink for reflex executions (both normal returns and thrown exceptions).
   */
  recordReflexOutcome({
    action,
    id,
    tier,
    status,
    reason,
    hazard,
    exitKey,
    regionKey,
    waterRegionKey,
    stateSig,
    threw = false,
    error,
    err,
    now = Date.now(),
    at,
    epoch = this.epoch,
    stopGeneration = this.stopLatch.stopGeneration,
    args,
    result,
    pos,
    localSectionRev,
    sectionRev,
    ruleId,
    targetId = null,
    dropPos = null,
    emptySlots = null,
    dropSpawnKey, dropApproach, dropCapacity, dimension,
    preempted = false,
    knockbackWaitMs = null,
  } = {}) {
    const effSectionRev = localSectionRev ?? sectionRev;
    const effNow = Number.isFinite(now) ? now : (Number.isFinite(at) ? at : Date.now());
    const effAction = action ?? id ?? null;
    const effThrew = Boolean(threw || error || err);
    const effStatus = status ?? result?.status ?? (effThrew ? 'error' : null);
    const effReason = reason ?? result?.reason ?? error?.message ?? err?.message ?? null;
    const lastVital = this._lastVitalProposal && this._lastVitalProposal.epoch === epoch ? this._lastVitalProposal : null;
    const effHazard = hazard ?? result?.hazard ?? (tier === AUTONOMY_TIERS.VITAL_ESCAPE ? lastVital?.hazard : null) ?? null;

    if (epoch !== this.epoch) {
      return { recorded: false, reason: 'epoch_stale' };
    }
    if (stopGeneration !== this.stopLatch.stopGeneration) return { recorded:false, reason:'stale_scope' };

    if (Number.isFinite(knockbackWaitMs) && knockbackWaitMs >= 0) {
      this._lastKnockbackWaitHint = { knockbackWaitMs, at: effNow, epoch };
    }

    if (preempted === true) {
      return {
        recorded: false,
        preempted: true,
        reason: 'preempted',
        action: effAction,
        tier: tier ?? null,
        ...(Number.isFinite(knockbackWaitMs) && knockbackWaitMs >= 0 ? { knockbackWaitMs } : {}),
      };
    }

    if (tier === AUTONOMY_TIERS.BODY_MAINTENANCE && (ruleId === 'reflex_eat' || effAction === 'mc.use')) {
      this._activeEat = null;
    }

    const succeeded = !effThrew && (
      effStatus === 'ok' ||
      effStatus === 'retreated' ||
      effStatus === 'escaped' ||
      result?.reached === true ||
      result?.escaped === true
    );
    const failed = effThrew || (
      effStatus === 'blocked' ||
      effStatus === 'failed' ||
      effStatus === 'error' ||
      effStatus === 'unconfirmed' ||
      effStatus === 'partial' ||
      effStatus === 'timeout' ||
      result?.reached === false ||
      result?.escaped === false
    );

    if (tier === AUTONOMY_TIERS.VITAL_ESCAPE || (effHazard && FATAL_HAZARDS.has(effHazard))) {
      if (!this.stopLatch.halted) {
        if (effHazard !== 'drowning') this._lastThreatAt = effNow;
        else if (Number.isFinite(effNow)) this._lastDrowningVitalAt = effNow;
      }
      const effRegionKey = regionKey ?? waterRegionKey ?? (pos ? toRegionKey(pos) : null) ?? lastVital?.regionKey ?? 'unknown';
      const effExitKey = resolveExitKeyValue(exitKey, args?.to ?? args) !== 'none'
        ? resolveExitKeyValue(exitKey, args?.to ?? args)
        : (lastVital?.exitKey ?? 'none');
      const effStateSig = stateSig ?? (effSectionRev !== undefined ? `rev:${effSectionRev}` : null) ?? lastVital?.stateSig ?? 'rev:0';
      const key = this._vitalBackoffKey(effHazard, effRegionKey, effExitKey);

      if (effHazard==='drowning' && !effThrew && (result?.vitalOutcome==='no_op' ||
          result?.vitalOutcome==='progress' || result?.postBreakVerification?.breathRecovered===false)) {
        if (result.breathable || result.vitalOutcome==='no_op') {
          this._breathRefuge={ epoch, regionKey:effRegionKey, until:effNow+BREATH_REFUGE_COOLDOWN_MS };
        }
        if (result.vitalOutcome==='no_op' || result.vitalOutcome==='progress') {
          return { recorded:true, kind:'vital_escape', progress:result.vitalOutcome==='progress', hazard:effHazard,
            regionKey:effRegionKey, exitKey:effExitKey, stateSig:effStateSig };
        }
      }

      const failedBreach=result?.postBreakVerification?.breathRecovered===false;
      if (succeeded && !failedBreach && effReason !== 'hazard_switched' && !result?.switchedHazard) {
        this._vitalExitBackoffs.delete(key);
        return { recorded: true, kind: 'vital_escape', cleared: true, hazard: effHazard, regionKey: effRegionKey, exitKey: effExitKey, stateSig: effStateSig };
      }

      if (failed || failedBreach) {
        const prev = this._vitalExitBackoffs.get(key);
        const sameSig = Boolean(prev && prev.epoch === epoch && prev.stateSig === effStateSig);
        const failures = sameSig ? prev.failures + 1 : 1;
        const backoffMs = Math.min(VITAL_BACKOFF_MAX_MS, VITAL_BACKOFF_BASE_MS * (2 ** (failures - 1)));
        const entry = {
          hazard: effHazard,
          regionKey: effRegionKey,
          exitKey: effExitKey,
          stateSig: effStateSig,
          epoch,
          stopGeneration,
          failures,
          lastFailedAt: effNow,
          until: effNow + backoffMs,
          reason: effReason ?? (effThrew ? 'threw' : 'failed'),
          threw: effThrew,
        };
        this._vitalExitBackoffs.set(key, entry);
        return { recorded: true, kind: 'vital_escape', ...entry };
      }
      return { recorded: false, reason: 'indeterminate_outcome' };
    }

    if (effAction === 'mc.move' && (args?.awayFrom || args?.from || ruleId === 'threat_assessment_retreat' || tier === AUTONOMY_TIERS.THREAT_RESPONSE)) {
      if (!this.stopLatch.halted) this._lastThreatAt = effNow;
      const retreatEntry = this.recordRetreatOutcome({
        route: args?.route ?? 'safe',
        reached: succeeded && !effThrew,
        pos: pos ?? null,
        sectionRev: effSectionRev ?? 0,
        epoch,
        now: effNow,
      });
      return { recorded: true, kind: 'retreat', retreatBlock: retreatEntry };
    }

    const pickupTargetId = targetId ?? args?.entityId ?? result?.targetId ?? null;
    if (isIdlePickup(tier, ruleId, effAction, pickupTargetId)) {
      const collected = result?.collected === true || effReason === 'collected';
      if (collected) {
        this.clearDropBackoff(pickupTargetId);
        return { recorded: true, kind: 'idle_pickup', cleared: true, targetId: pickupTargetId };
      }
      if (failed || succeeded || result?.collected === false) {
        const backoff = this._recordDropBackoff({
          dropId: pickupTargetId,
          dropPos: dropPos ?? result?.dropPos ?? args?.dropPos ?? null,
          emptySlots: emptySlots ?? result?.emptySlots ?? null,
          dropSpawnKey, dropApproach, dropCapacity, dimension,
          epoch,
          stopGeneration,
          now: effNow,
          reason: effReason ?? (effThrew ? 'threw' : 'failed'),
        });
        return { recorded: true, kind: 'idle_pickup', backoff, targetId: pickupTargetId, reason: effReason };
      }
      return { recorded: false, reason: 'indeterminate_outcome' };
    }

    if (effAction === 'mc.move' && (tier === AUTONOMY_TIERS.IDLE_AUTONOMY || ruleId === 'post_threat_return' || this._returnIntent?.inProgress)) {
      const activeKind = this._returnIntent?.anchorKind ?? this.resolveActiveLeash({ epoch, stopGeneration })?.kind ?? null;
      if (succeeded) {
        this._clearWorkState({ clearAnchor: false });
        return { recorded: true, kind: 'post_threat_return', completed: true };
      }
      if (failed) {
        this._clearWorkState({ clearAnchor: false, clearBlocked: false });
        this._blockedReturn = {
          anchorKind: activeKind,
          cellKey: toCellKey(pos),
          sectionRev: effSectionRev ?? 0,
          epoch,
          until: effNow + RETURN_BLOCKED_COOLDOWN_MS,
        };
        return { recorded: true, kind: 'post_threat_return', cancelled: true, reason: effReason };
      }
    }

    if (tier === AUTONOMY_TIERS.COMBAT_DEFENSE || tier === AUTONOMY_TIERS.THREAT_RESPONSE) {
      if (!this.stopLatch.halted) this._lastThreatAt = effNow;
    }

    return { recorded: false, reason: 'unhandled_outcome' };
  }

  recordRetreatOutcome({ route = 'safe', reached = true, pos = null, localSectionRev = null, sectionRev = 0, epoch = this.epoch, now = Date.now() } = {}) {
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

  isRetreatSuppressed(pos, sectionRev = 0, epoch = this.epoch, now = Date.now(), localSectionRev = null) {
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
    return Boolean(prev.wildernessBlocked || this.stopLatch.halted);
  }

  _resolveRetreatRoute(pos, sectionRev, epoch, now) {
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
    if (prev.wildernessBlocked || this.stopLatch.halted) {
      return { suppressed: true, route: null };
    }
    if (prev.safeBlocked && !this.stopLatch.halted) {
      return { suppressed: false, route: 'wilderness' };
    }
    return { suppressed: false, route: 'safe' };
  }

  ensureSlotRules() {
    for (const tier of Object.values(AUTONOMY_TIERS)) {
      const id = `slot_${tier}`;
      if (this._rules.some((r) => r.id === id)) continue;
      this.registerRule({
        id,
        tier,
        evaluate: (obs) => obs instanceof Map
          ? obs.get(tier) ?? (tier === AUTONOMY_TIERS.IDLE_AUTONOMY ? obs.idleChoices : null)
          : null,
      });
    }
    return this;
  }

  registerRule({ id, tier, evaluate } = {}) {
    if (typeof id !== 'string' || id.trim().length === 0) {
      throw new ContractError(E.BAD_ARGUMENT, 'Autonomy rule requires a non-empty string id.');
    }
    if (typeof tier !== 'number' || !Number.isFinite(tier)) {
      throw new ContractError(E.BAD_ARGUMENT, `Autonomy rule "${id}" requires a finite numeric tier.`);
    }
    if (typeof evaluate !== 'function') {
      throw new ContractError(E.BAD_ARGUMENT, `Autonomy rule "${id}" requires an evaluate(obs) function.`);
    }

    const existingIdx = this._rules.findIndex((r) => r.id === id);
    const seq = existingIdx >= 0 ? this._rules[existingIdx].seq : ++this._seq;
    const entry = { id, tier, evaluate, seq };
    if (existingIdx >= 0) this._rules[existingIdx] = entry;
    else this._rules.push(entry);

    this._rules.sort((a, b) => a.tier - b.tier || a.seq - b.seq);
    return entry;
  }

  evaluate({
    obs = {},
    sampleAt,
    epoch,
    stopGeneration,
    activeSlotTier = null,
    currentOwnerTier = null,
    activeSlotNonPreemptible = false,
    foregroundActive = false,
  } = {}) {
    if (epoch === undefined || epoch === null) {
      return { accepted: false, proposal: null, reason: 'missing_epoch' };
    }
    if (this.epoch !== null && this.epoch !== undefined && epoch !== this.epoch) {
      return { accepted: false, proposal: null, reason: 'epoch_stale' };
    }
    if (stopGeneration === undefined || stopGeneration === null) {
      return { accepted: false, proposal: null, reason: 'missing_stop_generation' };
    }
    if (stopGeneration !== this.stopLatch.stopGeneration) {
      return { accepted: false, proposal: null, reason: 'stale_stop_generation' };
    }
    if (sampleAt !== undefined && !Number.isFinite(sampleAt)) {
      return { accepted: false, proposal: null, reason: 'invalid_sample_timestamp' };
    }
    if (Number.isFinite(sampleAt) && Number.isFinite(this.stopLatch.lastStopAt) && sampleAt < this.stopLatch.lastStopAt) {
      return { accepted: false, proposal: null, reason: 'pre_stop_sample' };
    }
    if (this.stopLatch.haltedAt !== null) {
      if (!Number.isFinite(sampleAt)) {
        return { accepted: false, proposal: null, reason: 'missing_sample_timestamp' };
      }
      if (sampleAt < this.stopLatch.haltedAt) {
        return { accepted: false, proposal: null, reason: 'pre_stop_sample' };
      }
    }

    this._syncExternalSignals(obs);

    const rejected = [];
    const candidates = [];
    const threatSample =
      obs?.threatSample ??
      (obs && !(obs instanceof Map) && Array.isArray(obs.threats) && obs.damageWindow ? obs : null);
    const now = sampleAt ?? threatSample?.sampleAt ?? Date.now();
    const dimension = obs?.dimension ?? threatSample?.scope?.dimension ?? this._dimension;
    const ownerTier = activeSlotTier ?? currentOwnerTier ?? obs?.activeSlotTier ?? obs?.currentOwnerTier ?? null;
    const effForegroundActive = Boolean(foregroundActive || obs?.foregroundActive);
    const isCognitiveActive = ownerTier === AUTONOMY_TIERS.COGNITIVE_TASK;

    const consider = (raw, rule) => {
      if (!raw || typeof raw !== 'object') return false;
      const tier = raw.tier ?? rule.tier;
      if (typeof tier !== 'number' || !Number.isFinite(tier)) {
        rejected.push({ ruleId: rule.id, reason: 'invalid_tier' });
        return false;
      }

      if (this.stopLatch.halted) {
        const isVitalEscape =
          tier === AUTONOMY_TIERS.VITAL_ESCAPE &&
          FATAL_HAZARDS.has(raw.hazard) &&
          raw.safeOnly === true;
        const isAllowedCognitive =
          tier === AUTONOMY_TIERS.COGNITIVE_TASK && this.stopLatch.cognitiveAllowed === true;

        if (!isVitalEscape && !isAllowedCognitive) {
          rejected.push({
            ruleId: rule.id,
            tier,
            reason:
              tier === AUTONOMY_TIERS.VITAL_ESCAPE
                ? 'halted_non_fatal_or_unsafe_escape'
                : 'stop_latch_halted',
          });
          return false;
        }
      }

      const ruleId = raw.ruleId ?? rule.id;
      if (tier === AUTONOMY_TIERS.IDLE_AUTONOMY && effForegroundActive && !isCognitiveActive) {
        rejected.push({ ruleId, tier, reason: 'foreground_reserved' });
        return false;
      }
      if (isIdlePickup(tier, ruleId, raw.id ?? raw.action, raw.args?.entityId)) {
        const dropId = raw.targetId ?? raw.args?.entityId ?? null;
        const dropPos = raw.dropPos ?? raw.targetPos ?? null;
        const emptySlots = raw.emptySlots ?? obs?.emptySlots ?? null;
        if (dropId != null && this.isDropBackedOff({ ...raw, dropId, dropPos, emptySlots, dimension, epoch, stopGeneration, now })) {
          rejected.push({ ruleId, tier, reason: 'drop_backed_off', targetId: dropId });
          return false;
        }
      }
      const { lifeSaving: _ignored, ...candidate } = raw;
      candidates.push({ ...candidate, ruleId, tier });
      return true;
    };
    for (const rule of this._rules) {
      const raw = rule.evaluate(obs);
      if (raw && raw === obs?.idleChoices) {
        for (const choice of raw) if (consider(choice, rule)) break;
      } else {
        consider(raw, rule);
      }
    }

    const cache = obs?.unreachableCache ?? this.unreachableCache;
    const sectionRev =
      obs?.localSectionRev ??
      threatSample?.scope?.localSectionRev ??
      obs?.sectionRev ??
      obs?.terrainRev ??
      threatSample?.scope?.sectionRev ??
      0;
    const obsPos = obs?.pos ?? threatSample?.pos ?? null;
    const profile = obs?.profile ?? obs?.worldProfile ?? threatSample?.scope?.profile ?? this._worldProfile;
    if (
      obs?.vital?.hazard === 'drowning' ||
      candidates.some((c) => c.tier === AUTONOMY_TIERS.VITAL_ESCAPE && c.hazard === 'drowning')
    ) {
      if (Number.isFinite(now)) this._lastDrowningVitalAt = now;
    }

    for (let i = candidates.length - 1; i >= 0; i--) {
      const cand = candidates[i];
      if (cand.tier !== AUTONOMY_TIERS.VITAL_ESCAPE) continue;
      const resolved = this._resolveVitalExitInternal(cand, { obs, pos: obsPos, sectionRev, epoch, now });
      if (!resolved.accepted) {
        candidates.splice(i, 1);
        rejected.push({
          ruleId: cand.ruleId,
          tier: cand.tier,
          reason: 'vital_exit_backoff',
          ...resolved.rejectedInfo,
        });
        continue;
      }
      candidates[i] = resolved.intent;
    }

    if (obs?.unreachableTarget) {
      cache.record({
        defenderPos: threatSample?.pos ?? obs?.pos ?? null,
        localSectionRev: sectionRev,
        sectionRev,
        epoch,
        now,
        ...obs.unreachableTarget,
      });
    }
    if (obs?.approachResult?.reached === false && obs?.approachResult?.target) {
      cache.record({
        target: obs.approachResult.target,
        targetPos: obs.approachResult.targetPos ?? null,
        defenderPos: threatSample?.pos ?? obs?.pos ?? null,
        localSectionRev: sectionRev,
        sectionRev,
        epoch,
        reason: obs.approachResult.reason ?? 'unreachable',
        now,
      });
    }

    const leashScope = { profile, dimension, epoch, stopGeneration };
    const activeLeash = this.resolveActiveLeash(leashScope);
    const combatOwner = this._combatOwner;
    const ownedDecision = !this.stopLatch.halted && combatOwner?.epoch === epoch &&
      combatOwner.generation === stopGeneration ? combatOwner.preview() : null;
    let assessment = null;
    let decision = ownedDecision ?? decisionForObservation(threatSample);
    let combatKit;
    const combatContext = threatSample?.combatContext ?? obs?.combatContext;
    if (decision || threatSample || obs?.combatEscalation) {
      const observedEpisode = episodeForDecision(decision);
      if (observedEpisode && observedEpisode !== this.combatEpisodeStore) {
        this.combatEpisodeStore = observedEpisode;
        bindEpisodeCache(observedEpisode, this.unreachableCache);
      }
      const combatCand = candidates.find(c => c.tier === AUTONOMY_TIERS.COMBAT_DEFENSE);
      const sample = threatSample ?? obs;
      combatKit = decision?.kit ?? combatContext?.kit;
      if (!combatKit) {
        combatKit = buildFullCombatKit({
          items: combatContext?.items,
          equipment: { hand: sample.weapon?.name, ...sample.equipment },
          shieldEquipped: sample.shield?.equipped, shieldRaised: sample.shield?.raised,
        });
        // The wire snapshot reports armor totals, not the individual worn slots.
        if (!sample.equipment && sample.armor > 0) {
          Object.assign(combatKit, { equipped: true, armorPoints: sample.armor, toughness: sample.toughness ?? 0 });
        }
      }
      decision ??= evaluateDefenseIntent({
        ...sample, ...combatContext, kit: combatKit, threatSample,
        pos: obsPos, now, epoch, localSectionRev: sectionRev, episodeStore: this.combatEpisodeStore, unreachableCache: cache,
        inside: p => this.isWithinLeash(p, activeLeash), recovering: this.combatRecovering(epoch, stopGeneration),
        approachBlocked: obs?.approachBlocked, primaryUnreachable: obs?.primaryUnreachable,
        unreachableTargetKeys: obs?.unreachableTargetKeys,
      }).decision;
      const { snapshot } = decision;
      assessment = assessReflexThreat({
        snapshot, impacts: decision.impacts, target: this._findMatchingThreat(snapshot.contacts.map(c => c.entity), combatCand),
        epoch, localSectionRev: sectionRev, unreachableCache: cache, unreachableTargetKeys: obs?.unreachableTargetKeys,
        approachBlocked: obs?.approachBlocked, primaryUnreachable: obs?.primaryUnreachable,
        survivalMargin: decision.survivalMargin,
        escapeAvailable: decision.cornered == null ? null : !decision.cornered,
      });
      const escape = isEscapeDisposition(decision.disposition) && decision.sawDanger;

      // Driver candidates are requests, not proof of urgency. Never revoke a lease
      // for the same response the Encounter can deliver on its current tick.
      for (let i = candidates.length - 1; i >= 0; i--) {
        const c = candidates[i];
        if (c.tier !== AUTONOMY_TIERS.THREAT_RESPONSE) continue;
        if (!decision.emergency && !escape && !ownedDecision && c.reason === 'ranged_need_shield' && (c.id ?? c.action) === 'mc.equip') {
          c.tier = AUTONOMY_TIERS.BODY_MAINTENANCE;
          c.urgent = false;
        } else if (escape && decision.defensiveEditAllowed && !decision.cornerCounter && !decision.controlled &&
            (c.id ?? c.action) === 'mc.move' && c.args?.route === 'wilderness' && c.args.maxPlace > 0) {
          c.args = { ...c.args, maxBreak: 0, maxPlace: Math.min(2, combatKit.scaffoldBlocks, Math.floor(c.args.maxPlace)) };
          c.lifeSaving = true;
        } else {
          candidates.splice(i, 1);
        }
      }

      const emergency = decision.emergency;
      const needsResponse = emergency ? !(ownedDecision && decision.controlled) : escape && !ownedDecision;
      if (!this.stopLatch.halted && snapshot.hp > 0 && needsResponse) {
        const shieldImpact = emergency?.canBlock ? emergency : decision.shield && decision.impacts.find(i => i.kind === 'creeper_fuse');
        const to = emergency?.escape?.pos ?? (!emergency || !shieldImpact ? decision.retreatTo : null);
        const holdingCover = shieldImpact && snapshot.shieldRaised && decision.controlled;
        const awayFrom = escape && !decision.cornerCounter && !holdingCover ? decision.awayFrom : null;
        const reason = emergency?.kind ?? decision.reason ?? decision.disposition;
        const targetId = (emergency?.kind !== 'projectile' ? emergency?.source.entity.id : null) ?? decision.target?.entity.id;
        const useShield = shieldImpact && !snapshot.shieldRaised &&
          (!emergency?.escape && (!to || shieldImpact.kind === 'creeper_fuse' && decision.shield));
        const response = useShield ? {
          id: 'mc.use', args: { via: 'held', hand: 'off', gesture: 'hold', ...shieldBlockInput(shieldImpact) },
        } : to ? {
          id: 'mc.move', args: { to, route: 'safe', range: 0.25, maxBreak: 0, maxPlace: 0,
            allowParkour: false, allowLongParkour: false, timeoutMs: emergency ? 1000 : 3000 },
          rangedOrigins: decision.rangedOrigins,
        } : awayFrom ? {
          id: 'mc.move', args: { awayFrom, distance: 8, route: 'safe', maxBreak: 0, maxPlace: 0, timeoutMs: 3000 },
          rangedOrigins: decision.rangedOrigins, bypassWorkLeash: true,
        } : null;
        if (response) candidates.push({
          ...response, tier: AUTONOMY_TIERS.THREAT_RESPONSE, ruleId: 'combat_emergency', safeOnly: true,
          reason, escalationReason: reason, ...(targetId != null && { targetId }), urgent: true, lifeSaving: true,
          threatAssessment: assessment,
        });
      }

      for (let i = candidates.length - 1; i >= 0; i--) {
        const c = candidates[i];
        if (c.tier === AUTONOMY_TIERS.COMBAT_DEFENSE) {
          if (decision.cornerCounter) {
            const id = c.targetId ?? c.args?.entityId;
            if (id === decision.target?.entity.id) c.lifeSaving = true;
          } else if (assessment.shouldRetreat || decision.pressure?.outmatched || decision.reason === 'undergeared' ||
              decision.reason === 'tactic_stalled') {
            candidates.splice(i, 1);
            rejected.push({ ruleId: c.ruleId, tier: c.tier, reason: decision.reason ?? assessment.reason ?? 'break_contact' });
            continue;
          }
          const id = c.targetId ?? c.args?.entityId ?? c.args?.targetId;
          const name = c.target ?? c.args?.target;
          const matching = snapshot.contacts.filter(({ entity }) => id != null ? entity.id === id : name == null || entity.name === name);
          const hasRangedFallback = c.args?.mode === 'ranged' || (c.args?.mode === 'auto' &&
            (c.rangedCapable === true || (obs.hasRangedWeapon && obs.hasAmmo &&
              (!matching.length || matching.some(t => t.los)))));
          const unreachable = t => assessment.unreachableTargetKeys.has(targetKeyOf(t)) ||
            cache.isUnreachable({ target: t, defenderPos: obsPos, localSectionRev: sectionRev, epoch, now });
          const cannotReach = matching.length ? matching.every(t => unreachable(t.entity))
            : (id != null || name != null) && unreachable({ id, name, pos: c.targetPos ?? c.args?.targetPos });
          if (!hasRangedFallback && cannotReach) {
            candidates.splice(i, 1);
            rejected.push({ ruleId: c.ruleId, tier: c.tier, reason: 'target_cached_unreachable' });
          }
        } else if (c.tier === AUTONOMY_TIERS.BODY_MAINTENANCE && (c.id ?? c.action) === 'mc.use') {
          const foodItem = c.args?.item ?? c.args?.held ?? c.item;
          if (c.args?.held === 'shield' || c.args?.hand === 'off') continue;
          const full = snapshot.food >= 20 && !ALWAYS_EDIBLE_FOODS.has(foodItem);
          const soon = decision.impacts.some(impact => impact.ms <= (c.args?.holdMs ?? 1800));
          if (full || soon) {
            candidates.splice(i, 1);
            rejected.push({ ruleId: c.ruleId, tier: c.tier, reason: full ? 'food_full' : 'threat_too_close' });
          }
        }
      }
    }

    // Respawn readiness ('recovering' | 'available') update & guardrails
    if (this._readinessState === 'recovering') {
      if (isValidPoint(obsPos) && (!this._recoveryAnchor || (this._recoveryAnchor.kind === 'base' && !this.isWithinLeash(obsPos, this._recoveryAnchor)))) {
        this._recoveryAnchor = {
          kind: 'respawn',
          pos: copyPoint(obsPos),
          radius: this._anchors.base?.radius ?? DEFAULT_LEASH_RADII.work,
          epoch,
        };
      }
      const hasFreshSnapshot = Boolean(
        isValidPoint(obsPos) &&
        (threatSample != null ||
          (Array.isArray(obs?.threats) &&
            Number.isFinite(obs?.hp ?? obs?.health) &&
            (obs?.equipment != null || Number.isFinite(obs?.armor))))
      );
      if (hasFreshSnapshot) {
        const snapHp = obs?.hp ?? obs?.health ?? threatSample?.hp ?? threatSample?.health ?? 20;
        const snapFood = obs?.food ?? threatSample?.food ?? 20;
        const snapArmor = threatSample?.armor ?? obs?.armor ?? 0;
        const snapShieldEquipped = Boolean(threatSample?.shield?.equipped ?? obs?.shield?.equipped);
        const snapThreats = threatSample?.threats ?? obs?.threats ?? [];
        const snapDmg = threatSample?.damageWindow ?? obs?.damageWindow ?? null;
        const snapTotalLoss = snapDmg?.totalLoss ?? 0;
        const snapVital = Boolean(obs?.vital || candidates.some((c) => c.tier === AUTONOMY_TIERS.VITAL_ESCAPE));
        const hasPendingEquip = candidates.some(
          (c) => c.tier === AUTONOMY_TIERS.BODY_MAINTENANCE && (c.id === 'mc.equip' || c.action === 'mc.equip')
        );
        const snapAssessment = assessment ?? assessReflexThreat({ ...obs, now, epoch, localSectionRev: sectionRev });
        const isGeared = snapArmor > 0 || snapShieldEquipped;
        const hasWeapon = combatKit?.hasWeapon ?? false;
        const activeLosThreats = snapThreats.filter((t) => t?.hasLineOfSight !== false && t?.los !== false && t?.geometry?.visible !== false);
        const isUnderGeared = obs?.underGeared === true || (!isGeared && activeLosThreats.length > 0);
        const marginSurvivable =
          !snapAssessment.shouldRetreat &&
          !decision?.emergency &&
          !snapAssessment.imminentCreeper &&
          (snapThreats.length === 0 || (isGeared && snapAssessment.survivalMarginMs > 1500) || (hasWeapon && snapAssessment.survivalMarginMs > 2500));
        const recoveryAgeMs =
          Number.isFinite(now) && Number.isFinite(this._recoveryEnteredAt) && now >= this._recoveryEnteredAt
            ? now - this._recoveryEnteredAt
            : 0;
        const calmHealthy = snapThreats.length === 0 ? (snapHp >= 10 && snapFood >= 6) : (snapHp >= 16 && snapFood >= 12);

        if (
          obs?.dead !== true &&
          !snapVital &&
          snapTotalLoss === 0 &&
          !hasPendingEquip &&
          ((calmHealthy && !isUnderGeared && marginSurvivable) || (recoveryAgeMs >= 15_000 && !snapAssessment.imminentCreeper))
        ) {
          this._readinessState = 'available';
          this._recoveryReason = null;
          this._recoveryAnchor = null;
        }
      }
    }

    if (this._readinessState === 'recovering') {
      const threatsList = threatSample?.threats ?? obs?.threats ?? [];
      for (let i = candidates.length - 1; i >= 0; i--) {
        const cand = candidates[i];
        if (cand.tier === AUTONOMY_TIERS.COMBAT_DEFENSE) {
          if (cand.lifeSaving) continue;
          const cTargetId = cand.targetId ?? cand.args?.targetId ?? null;
          const matchedThreat = cTargetId != null ? threatsList.find((t) => t.id === cTargetId) : null;
          const targetPos = matchedThreat ? entityPos(matchedThreat) : (cand.targetPos ?? cand.args?.targetPos ?? null);
          const targetDist = targetPos && isValidPoint(obsPos) ? pointDistance(obsPos, targetPos) : Infinity;
          const isRangedRush = cand.reason === 'ranged_rush' || cand.args?.reason === 'ranged_rush';
          const isLongChase = Number.isFinite(targetDist) ? targetDist > 3.5 : isRangedRush;
          if (isRangedRush || isLongChase) {
            candidates.splice(i, 1);
            rejected.push({ ruleId: cand.ruleId, tier: cand.tier, reason: 'recovering_unguarded_chase' });
          }
        } else if (cand.tier === AUTONOMY_TIERS.IDLE_AUTONOMY) {
          if (isIdlePickup(cand.tier, cand.ruleId, cand.id ?? cand.action, cand.args?.entityId)) {
            const dropPos = cand.dropPos ?? cand.targetPos ?? null;
            const dropDist = isValidPoint(dropPos) && isValidPoint(obsPos) ? pointDistance(obsPos, dropPos) : (cand.radius ?? Infinity);
            if (dropDist > 3.5 || threatsList.length > 0) {
              candidates.splice(i, 1);
              rejected.push({ ruleId: cand.ruleId, tier: cand.tier, reason: 'recovering_unguarded_pickup' });
            }
          } else if (cand.ruleId === 'post_threat_return') {
            candidates.splice(i, 1);
            rejected.push({ ruleId: cand.ruleId, tier: cand.tier, reason: 'recovering_unguarded_return' });
          }
        }
      }
    }

    for (let i = candidates.length - 1; i >= 0; i--) {
      const cand = candidates[i];
      if (cand.tier !== AUTONOMY_TIERS.THREAT_RESPONSE || (cand.id ?? cand.action) !== 'mc.move') continue;
      if (cand.lifeSaving) continue;
      const retreatFrom = cand.args?.awayFrom ?? cand.args?.from ?? null;
      const retreatDist = Number.isFinite(cand.args?.distance) ? cand.args.distance : null;
      const origins = cand.rangedOrigins ?? cand.args?.rangedOrigins;
      if (!origins?.length && isValidPoint(obsPos) && isValidPoint(retreatFrom) && Number.isFinite(retreatDist) &&
          pointDistance(obsPos, retreatFrom) >= retreatDist - 0.1) {
        candidates.splice(i, 1);
        rejected.push({ ruleId: cand.ruleId, tier: cand.tier, reason: 'retreat_already_satisfied' });
      }
    }

    const baseLeash = this._isAnchorValid(ANCHOR_KINDS.BASE, leashScope)
      ? { kind: ANCHOR_KINDS.BASE, ...this._anchors[ANCHOR_KINDS.BASE], pos: copyPoint(this._anchors[ANCHOR_KINDS.BASE].pos) }
      : null;
    if (activeLeash) {
      for (let i = candidates.length - 1; i >= 0; i--) {
        const cand = candidates[i];
        if (cand.lifeSaving) continue;
        if (cand.tier !== AUTONOMY_TIERS.COMBAT_DEFENSE && cand.tier !== AUTONOMY_TIERS.THREAT_RESPONSE) {
          continue;
        }
        const candLeash =
          cand.tier === AUTONOMY_TIERS.THREAT_RESPONSE &&
          cand.bypassWorkLeash === true &&
          activeLeash.kind === ANCHOR_KINDS.WORK
            ? baseLeash
            : activeLeash;
        if (!candLeash) {
          continue;
        }
        const margin = Number.isFinite(cand.leashMargin)
          ? cand.leashMargin
          : (Number.isFinite(obs?.leashMargin) ? obs.leashMargin : 0);
        const pathRadius = obs?.projectedPathRadius ?? cand.projectedPathRadius;
        const pathOutside = Number.isFinite(pathRadius) && pathRadius > candLeash.radius + margin;
        const selfOutside = isValidPoint(obsPos) ? !this.isWithinLeash(obsPos, candLeash, margin) : false;

        if (cand.tier === AUTONOMY_TIERS.COMBAT_DEFENSE) {
          const threats = decision?.snapshot.contacts.map(c => c.entity) ?? threatSample?.threats;
          const matchedThreat = this._findMatchingThreat(threats, cand, { leash: candLeash, margin });
          const targetPos = matchedThreat?.pos ?? matchedThreat?.position ?? cand.targetPos ?? cand.args?.targetPos ?? null;
          const targetOutside = isValidPoint(targetPos) ? !this.isWithinLeash(targetPos, candLeash, margin) : false;
          const movingInward =
            selfOutside &&
            isValidPoint(targetPos) &&
            isValidPoint(obsPos) &&
            !targetOutside &&
            pointDistance(targetPos, candLeash.pos) < pointDistance(obsPos, candLeash.pos);

          if (targetOutside || pathOutside || (selfOutside && !movingInward)) {
            candidates.splice(i, 1);
            rejected.push({
              ruleId: cand.ruleId,
              tier: cand.tier,
              reason: 'leash_exceeded',
              anchorKind: candLeash.kind,
            });
          }
          continue;
        }

        // THREAT_RESPONSE
        const retreatFrom = cand.args?.awayFrom ?? cand.args?.from ?? null;
        const retreatDist = Number.isFinite(cand.args?.distance) ? cand.args.distance : 8;
        const destPos = extractDestPoint(cand.args) ?? (isValidPoint(cand.targetPos) ? cand.targetPos : null);
        let exceeds =
          Boolean(obs?.retreatPathExceedsLeash) ||
          pathOutside ||
          (isValidPoint(destPos) && !this.isWithinLeash(destPos, candLeash, margin));

        if (!exceeds && isValidPoint(obsPos)) {
          if (isValidPoint(retreatFrom)) {
            const dx = obsPos.x - retreatFrom.x;
            const dy = obsPos.y - retreatFrom.y;
            const dz = obsPos.z - retreatFrom.z;
            const len = Math.hypot(dx, dy, dz);
            if (len > 1e-6) {
              // retreatDist is desired final separation from retreatFrom, not extra delta travel.
              const remainingStep = Math.max(0, retreatDist - len);
              const projected = {
                x: obsPos.x + (dx / len) * remainingStep,
                y: obsPos.y + (dy / len) * remainingStep,
                z: obsPos.z + (dz / len) * remainingStep,
              };
              if (!this.isWithinLeash(projected, candLeash, margin)) {
                const movesCloser = selfOutside && pointDistance(projected, candLeash.pos) < pointDistance(obsPos, candLeash.pos);
                if (!movesCloser) exceeds = true;
              }
            } else if (selfOutside) {
              exceeds = true;
            }
          } else if (selfOutside) {
            exceeds = true;
          }
        }

        if (exceeds) {
          candidates.splice(i, 1);
          rejected.push({
            ruleId: cand.ruleId,
            tier: cand.tier,
            reason: 'leash_exceeded',
            anchorKind: candLeash.kind,
          });
        }
      }
    }

    const retreatPos = threatSample?.pos ?? obs?.pos ?? null;
    const retreatNow = sampleAt ?? threatSample?.sampleAt ?? Date.now();
    for (let i = candidates.length - 1; i >= 0; i--) {
      const cand = candidates[i];
      if (cand.tier !== AUTONOMY_TIERS.THREAT_RESPONSE) continue;
      if ((cand.id ?? cand.action) !== 'mc.move' || cand.lifeSaving) continue;
      const resolved = this._resolveRetreatRoute(retreatPos, sectionRev, epoch, retreatNow);
      if (resolved.suppressed) {
        candidates.splice(i, 1);
        rejected.push({ ruleId: cand.ruleId, tier: cand.tier, reason: 'retreat_blocked_backoff' });
      } else if (resolved.route === 'wilderness') {
        const nextArgs = { ...(cand.args ?? {}), route: 'wilderness' };
        delete nextArgs.maxBreak;
        delete nextArgs.maxPlace;
        cand.args = nextArgs;
        cand.safeOnly = false;
      }
    }

    const hasHigherReflexCandidate = candidates.some((c) => c.tier < AUTONOMY_TIERS.IDLE_AUTONOMY);
    if (
      this._readinessState !== 'recovering' &&
      !this.stopLatch.halted &&
      !effForegroundActive &&
      !hasHigherReflexCandidate &&
      (!isCognitiveActive || this._returnIntent?.inProgress === true)
    ) {
      const returnProposal = this.evaluatePostThreatReturn({
        pos: obsPos,
        threatSample,
        threats: obs?.threats ?? threatSample?.threats,
        damageWindow: obs?.damageWindow ?? threatSample?.damageWindow,
        inThreat: isCognitiveActive ? false : (obs?.inThreat === true),
        vital: obs?.vital,
        hp: obs?.hp ?? obs?.health ?? threatSample?.hp ?? threatSample?.health,
        dead: obs?.dead,
        sampleAt: now,
        epoch,
        stopGeneration,
        profile,
        dimension,
        localSectionRev: sectionRev,
        sectionRev,
        activeSlotTier: ownerTier,
        foregroundActive: effForegroundActive,
        _allowExistingInProgress: isCognitiveActive,
        stableWindowMs: obs?.stableWindowMs,
        returnRange: obs?.returnRange,
        forceReturn: obs?.forceReturn,
        threatClearedAt: obs?.threatClearedAt,
        lastThreatAt: obs?.lastThreatAt,
        returnBlocked: obs?.returnBlocked,
        returnRouteSafe: obs?.returnRouteSafe,
        safeRouteAvailable: obs?.safeRouteAvailable,
        routeSafe: obs?.routeSafe,
      });
      if (returnProposal) {
        candidates.push(returnProposal);
      }
    }

    if (candidates.length === 0) {
      let primaryRejected = rejected[0] ?? null;
      for (const r of rejected) {
        if ((r.tier ?? Infinity) < (primaryRejected?.tier ?? Infinity)) {
          primaryRejected = r;
        }
      }
      return {
        accepted: false,
        proposal: null,
        reason: primaryRejected?.reason ?? 'no_proposal',
        rejected,
      };
    }

    // A quiet glance is the last choice within IDLE_AUTONOMY, not a seventh tier.
    candidates.sort((a, b) => a.tier - b.tier || Number(a.silent===true)-Number(b.silent===true));
    const best = candidates[0];

    if (ownerTier !== null && ownerTier !== undefined && activeSlotNonPreemptible) {
      return {
        accepted: false,
        proposal: null,
        candidate: best,
        preempts: false,
        reason: 'slot_non_preemptible',
        rejected,
      };
    }

    if ((isCognitiveActive || (ownerTier == null && effForegroundActive)) && best.tier === AUTONOMY_TIERS.BODY_MAINTENANCE) {
      const vitalsFood = obs?.food ?? threatSample?.food;
      const vitalsHealth = obs?.health ?? obs?.hp ?? threatSample?.hp ?? threatSample?.health;
      const hasVitals = Number.isFinite(vitalsFood) && Number.isFinite(vitalsHealth);
      const healthyVitals = hasVitals && vitalsFood >= 12 && vitalsHealth > 12;
      const isNonUrgent = best.urgent === false || (best.urgent !== true && healthyVitals);
      if (isNonUrgent) {
        return {
          accepted: false,
          proposal: null,
          candidate: best,
          preempts: false,
          reason: 'non_urgent_maintenance',
          rejected,
        };
      }
    }

    if (ownerTier !== null && ownerTier !== undefined) {
      if (!(best.tier < ownerTier)) {
        return {
          accepted: false,
          proposal: null,
          candidate: best,
          preempts: false,
          reason: 'insufficient_priority',
          rejected,
        };
      }
      if (
        ownerTier === AUTONOMY_TIERS.BODY_MAINTENANCE &&
        best.tier > AUTONOMY_TIERS.VITAL_ESCAPE &&
        best.tier < AUTONOMY_TIERS.BODY_MAINTENANCE &&
        this._activeEat &&
        this._activeEat.epoch === epoch &&
        now <= this._activeEat.until
      ) {
        const eatDecision = evaluateCombatEatPreemption({
          activeEat: this._activeEat,
          snapshot: decision?.snapshot ?? buildCombatSnapshot({ ...obs, now }),
          impacts: decision?.impacts,
          terrain: combatContext?.terrain,
          hazard: obs?.vital?.hazard,
          now,
        });
        if (!eatDecision.preempt) {
          return {
            accepted: false,
            proposal: null,
            candidate: best,
            preempts: false,
            reason: 'eat_window_protected',
            rejected,
          };
        }
        this._activeEat = null;
      }
    }

    const proposal = {
      ...best,
      kind: 'autonomy_proposal',
      ruleId: best.ruleId,
      tier: best.tier,
      action: best.action ?? best.id ?? null,
      args: best.args ?? null,
      hazard: best.hazard ?? null,
      safeOnly: Boolean(best.safeOnly),
      nonPreemptible: Boolean(best.nonPreemptible),
      sampleAt: sampleAt ?? null,
      epoch,
      stopGeneration,
    };

    if (
      proposal.tier === AUTONOMY_TIERS.BODY_MAINTENANCE &&
      (proposal.ruleId === 'reflex_eat' ||
        (proposal.action === 'mc.use' && proposal.args?.via === 'held' && proposal.args?.gesture === 'hold' && proposal.args?.held !== 'shield'))
    ) {
      const eatHoldMs = Number.isFinite(proposal.args?.holdMs) && proposal.args.holdMs > 0 ? proposal.args.holdMs : 1800;
      this._activeEat = {
        startedAt: now,
        until: now + eatHoldMs,
        epoch,
        stopGeneration,
      };
    } else if (proposal.tier === AUTONOMY_TIERS.VITAL_ESCAPE) {
      this._activeEat = null;
      this._lastVitalProposal = {
        hazard: proposal.hazard,
        regionKey: proposal.regionKey ?? 'unknown',
        exitKey: proposal.exitKey ?? 'none',
        stateSig: proposal.stateSig ?? 'rev:0',
        epoch,
        stopGeneration,
      };
    } else if (proposal.tier === AUTONOMY_TIERS.COGNITIVE_TASK) {
      this._activeEat = null;
      this._clearWorkState({ clearAnchor: false, clearBlocked: false });
      if (this._readinessState === 'recovering') {
        this._readinessState = 'available';
        this._recoveryReason = null;
        this._recoveryAnchor = null;
      }
    }
    const isDisplacementReflex =
      (proposal.tier === AUTONOMY_TIERS.VITAL_ESCAPE && proposal.hazard !== 'drowning') ||
      proposal.tier === AUTONOMY_TIERS.THREAT_RESPONSE ||
      proposal.tier === AUTONOMY_TIERS.COMBAT_DEFENSE;
    if (isDisplacementReflex) {
      this._lastThreatAt = now;
      if (activeLeash && !this.stopLatch.halted) {
        this._armReturnIntent(activeLeash, { now, epoch, stopGeneration, profile, dimension });
      }
    }

    return {
      accepted: true,
      preempts: ownerTier !== null && ownerTier !== undefined,
      preemptedTier: ownerTier ?? null,
      epoch,
      stopGeneration,
      proposal,
      rejected,
    };
  }
}
