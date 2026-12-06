import { ERROR_CODES as E, ContractError } from '../../contracts/index.js';
import { AUTONOMY_TIERS } from './stop-latch.js';
import type {
  AnchorEntry,
  AnchorInput,
  AnchorKind,
  AnchorLeashHost,
  AnchorMeta,
  ArmReturnIntentOptions,
  AutonomyObservation,
  BlockedReturn,
  ClearWorkStateOptions,
  DamageEventLike,
  LeashEntry,
  LeashLike,
  LeashScope,
  Point3D,
  Point3DLike,
  PostThreatReturnProposal,
  ReturnIntent,
} from './types.js';

export const ANCHOR_KINDS = Object.freeze({
  WORK: 'work' as AnchorKind,
  BASE: 'base' as AnchorKind,
});

export const DEFAULT_LEASH_RADII: Readonly<Record<AnchorKind, number>> = Object.freeze({
  work: 12,
  base: 24,
});

export const RETURN_STABLE_WINDOW_MS = 1500;
export const RETURN_BLOCKED_COOLDOWN_MS = 3000;

export function isValidPoint(pos: unknown): pos is Point3D {
  return (
    typeof pos === 'object' &&
    pos !== null &&
    'x' in pos &&
    'y' in pos &&
    'z' in pos &&
    typeof pos.x === 'number' &&
    typeof pos.y === 'number' &&
    typeof pos.z === 'number' &&
    Number.isFinite(pos.x) &&
    Number.isFinite(pos.y) &&
    Number.isFinite(pos.z)
  );
}

export function copyPoint(pos: Point3DLike): Point3D {
  return { x: Number(pos.x), y: Number(pos.y), z: Number(pos.z) };
}

export function pointDistance(a: unknown, b: unknown): number {
  if (!isValidPoint(a) || !isValidPoint(b)) return Infinity;
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

export function toCellKey(pos: unknown): string | null {
  if (!isValidPoint(pos)) return null;
  return `${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`;
}

export function toRegionKey(pos: unknown): string {
  if (!isValidPoint(pos)) return 'unknown';
  return `${Math.floor(pos.x / 4)},${Math.floor(pos.y / 4)},${Math.floor(pos.z / 4)}`;
}

/**
 * Checks whether a 3D position lies within an active leash radius (+ optional margin).
 */
export function isWithinLeash(pos: unknown, leash: LeashLike | null | undefined, extraMargin = 0): boolean {
  if (!leash || !isValidPoint(leash.pos)) return true;
  if (!isValidPoint(pos)) return false;
  const margin = Number.isFinite(extraMargin) ? extraMargin : 0;
  const radius = typeof leash.radius === 'number' && Number.isFinite(leash.radius) ? leash.radius : 0;
  const limit = Math.max(0, radius + margin);
  return pointDistance(pos, leash.pos) <= limit;
}

/**
 * Manages work/base anchors, leash validation, and post-threat safe return intent.
 */
export class AnchorLeashManager {
  declare _host: AnchorLeashHost;
  declare _anchors: Record<AnchorKind, AnchorEntry | null>;
  declare _anchorMeta: Record<AnchorKind, AnchorMeta | null>;
  declare _returnIntent: ReturnIntent | null;
  declare _blockedReturn: BlockedReturn | null;
  declare _lastThreatAt: number | null;
  declare _lastDrowningVitalAt: number | null;

  constructor(host: AnchorLeashHost) {
    this._host = host;
    this._anchors = { work: null, base: null };
    this._anchorMeta = { work: null, base: null };
    this._returnIntent = null;
    this._blockedReturn = null;
    this._lastThreatAt = null;
    this._lastDrowningVitalAt = null;
  }

  assertAnchorKind(kind: unknown): asserts kind is AnchorKind {
    if (kind !== ANCHOR_KINDS.WORK && kind !== ANCHOR_KINDS.BASE) {
      throw new ContractError(E.BAD_ARGUMENT, `Unknown anchor kind "${String(kind)}". Expected "work" or "base".`);
    }
  }

  clearWorkState({ clearAnchor = true, clearBlocked = true }: ClearWorkStateOptions = {}): void {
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

  setAnchor(kind: AnchorKind | string, anchor: AnchorInput | null | undefined): AnchorEntry | null {
    this.assertAnchorKind(kind);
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
    const worldProfile = anchor.worldProfile ?? anchor.profile ?? this._host.worldProfile ?? null;
    if (worldProfile !== null && (typeof worldProfile !== 'string' || !worldProfile.trim())) {
      throw new ContractError(E.BAD_ARGUMENT, `Anchor "${kind}".worldProfile must be a non-empty string or null.`);
    }
    const dimension = anchor.dimension ?? this._host.dimension ?? null;
    if (dimension !== null && (typeof dimension !== 'string' || !dimension.trim())) {
      throw new ContractError(E.BAD_ARGUMENT, `Anchor "${kind}".dimension must be a non-empty string or null.`);
    }
    const entry: AnchorEntry = {
      worldProfile: worldProfile ? worldProfile.trim() : null,
      dimension: dimension ? dimension.trim() : null,
      epoch: anchor.epoch !== undefined ? anchor.epoch : this._host.epoch,
      stopGeneration: anchor.stopGeneration !== undefined ? anchor.stopGeneration : this._host.stopLatch.stopGeneration,
      pos: copyPoint(rawPos),
      radius,
      source: anchor.source ?? (kind === ANCHOR_KINDS.BASE ? 'profile' : 'work'),
    };
    this._anchors[kind] = entry;
    this._anchorMeta[kind] = {
      lifecycleSeq: this._host.stopLatch._lifecycleSeq ?? 0,
      commandSeq: this._host.stopLatch._commandSeq ?? 0,
    };
    this.clearWorkState({ clearAnchor: false });
    return this.getAnchor(kind);
  }

  getAnchor(kind: AnchorKind | string): AnchorEntry | null {
    this.assertAnchorKind(kind);
    if (!this.isAnchorValid(kind)) {
      if (kind === ANCHOR_KINDS.WORK) {
        this._anchors.work = null;
        this._anchorMeta.work = null;
      }
      return null;
    }
    const entry = this._anchors[kind];
    return entry ? { ...entry, pos: copyPoint(entry.pos) } : null;
  }

  clearAnchor(kind: AnchorKind | string): boolean {
    this.assertAnchorKind(kind);
    const existed = Boolean(this._anchors[kind]);
    this._anchors[kind] = null;
    this._anchorMeta[kind] = null;
    if (this._returnIntent?.anchorKind === kind) {
      this.clearWorkState({ clearAnchor: false, clearBlocked: false });
    }
    if (this._blockedReturn?.anchorKind === kind) {
      this._blockedReturn = null;
    }
    return existed;
  }

  isAnchorValid(
    kind: AnchorKind,
    {
      profile = this._host.worldProfile,
      dimension = this._host.dimension,
      epoch = this._host.epoch,
      stopGeneration = this._host.stopLatch.stopGeneration,
    }: LeashScope = {},
  ): boolean {
    const entry = this._anchors[kind];
    const meta = this._anchorMeta[kind];
    if (!entry) return false;
    if (entry.worldProfile != null && profile != null && entry.worldProfile !== profile) return false;
    if (entry.dimension != null && dimension != null && entry.dimension !== dimension) return false;
    if (kind === ANCHOR_KINDS.WORK) {
      if (entry.epoch != null && epoch != null && entry.epoch !== epoch) return false;
      if (entry.stopGeneration != null && stopGeneration != null && entry.stopGeneration !== stopGeneration) return false;
      if (meta && meta.lifecycleSeq !== (this._host.stopLatch._lifecycleSeq ?? 0)) return false;
      if (meta && meta.commandSeq !== (this._host.stopLatch._commandSeq ?? 0)) return false;
    }
    return true;
  }

  resolveActiveLeash({ profile, dimension, epoch, stopGeneration }: LeashScope = {}): LeashEntry | null {
    const scope: LeashScope = {
      profile: profile !== undefined ? profile : this._host.worldProfile,
      dimension: dimension !== undefined ? dimension : this._host.dimension,
      epoch: epoch !== undefined ? epoch : this._host.epoch,
      stopGeneration: stopGeneration !== undefined ? stopGeneration : this._host.stopLatch.stopGeneration,
    };
    for (const kind of [ANCHOR_KINDS.WORK, ANCHOR_KINDS.BASE]) {
      if (this.isAnchorValid(kind, scope)) {
        const entry = this._anchors[kind];
        if (entry) return { kind, ...entry, pos: copyPoint(entry.pos) };
      }
    }
    return null;
  }

  armReturnIntent(leash: LeashEntry | null | undefined, { now, epoch, stopGeneration, profile, dimension }: ArmReturnIntentOptions = {}): void {
    if (!leash || this._host.stopLatch.halted) return;
    this._returnIntent = {
      anchorKind: leash.kind,
      anchorPos: copyPoint(leash.pos),
      radius: leash.radius,
      epoch,
      stopGeneration,
      profile: profile ?? null,
      dimension: dimension ?? null,
      lifecycleSeq: this._host.stopLatch._lifecycleSeq ?? 0,
      commandSeq: this._host.stopLatch._commandSeq ?? 0,
      armedAt: now,
      threatClearedAt: null,
      inProgress: this._returnIntent?.anchorKind === leash.kind ? Boolean(this._returnIntent.inProgress) : false,
    };
  }

  evaluatePostThreatReturn(obs: AutonomyObservation = {}): PostThreatReturnProposal | null {
    this._host.syncExternalSignals(obs);
    if (this._host.stopLatch.halted || this._host.readinessState === 'recovering') {
      this._returnIntent = null;
      return null;
    }
    const threatSample = obs?.threatSample ?? null;
    const epoch = obs?.epoch !== undefined ? obs.epoch : this._host.epoch;
    const stopGeneration = obs?.stopGeneration !== undefined ? obs.stopGeneration : this._host.stopLatch.stopGeneration;
    if (epoch !== this._host.epoch || stopGeneration !== this._host.stopLatch.stopGeneration) {
      this._returnIntent = null;
      return null;
    }
    const hp = obs?.hp ?? obs?.health ?? threatSample?.hp ?? threatSample?.health;
    if (obs?.dead === true || (typeof hp === 'number' && Number.isFinite(hp) && hp <= 0)) {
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
    const profile = obs?.profile ?? obs?.worldProfile ?? threatSample?.scope?.profile ?? this._host.worldProfile;
    const dimension = obs?.dimension ?? threatSample?.scope?.dimension ?? this._host.dimension;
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
      ? (dw?.lastNonDrowningDamageAt ?? null)
      : (dw?.lastDamageAt ?? null);
    const stableWindowMs = typeof obs?.stableWindowMs === 'number' && Number.isFinite(obs.stableWindowMs) && obs.stableWindowMs >= 0
      ? obs.stableWindowMs
      : RETURN_STABLE_WINDOW_MS;
    const isDrowningVital = obs?.vital?.hazard === 'drowning';
    if (isDrowningVital && Number.isFinite(now)) {
      this._lastDrowningVitalAt = now;
    }
    const dwEntries = Array.isArray(dw?.events) ? dw.events : (Array.isArray(dw?.entries) ? dw.entries : null);
    const recentEntries = !hasExplicitNonDrowning && dwEntries && Number.isFinite(now)
      ? dwEntries.filter((e: DamageEventLike) => typeof e?.at === 'number' && Number.isFinite(e.at) && now >= e.at && now - e.at < stableWindowMs)
      : null;
    const allRecentEntriesDrowning = Boolean(
      recentEntries &&
      recentEntries.length > 0 &&
      recentEntries.every((e: DamageEventLike) => e.cause === 'drowning')
    );
    const suppressedLegacyDrowningDamage = Boolean(
      !hasExplicitNonDrowning &&
      (
        allRecentEntriesDrowning ||
        (typeof this._lastDrowningVitalAt === 'number' &&
          Number.isFinite(this._lastDrowningVitalAt) &&
          typeof recentDamageAt === 'number' &&
          Number.isFinite(recentDamageAt) &&
          recentDamageAt <= this._lastDrowningVitalAt + 250 &&
          (threats?.length ?? 0) === 0)
      )
    );
    const hasRecentDamage =
      !isDrowningVital &&
      !suppressedLegacyDrowningDamage &&
      typeof recentDamageAt === 'number' &&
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
      this.armReturnIntent(leash, { now, epoch, stopGeneration, profile, dimension });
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

    const returnRange = typeof obs?.returnRange === 'number' && Number.isFinite(obs.returnRange) && obs.returnRange >= 0
      ? obs.returnRange
      : Math.min(4, Math.max(1, Math.floor(leash.radius * 0.25) || 1));
    const distToAnchor = pointDistance(pos, leash.pos);
    const outsideLeash = !isWithinLeash(pos, leash);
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

    const explicitClearedAt = typeof obs?.threatClearedAt === 'number' && Number.isFinite(obs.threatClearedAt)
      ? obs.threatClearedAt
      : (typeof obs?.lastThreatAt === 'number' && Number.isFinite(obs.lastThreatAt) ? obs.lastThreatAt : null);
    const hasMatchingReturnIntent = Boolean(
      this._returnIntent &&
      this._returnIntent.anchorKind === leash.kind &&
      this._returnIntent.epoch === epoch &&
      this._returnIntent.stopGeneration === stopGeneration
    );
    const hasThreatHistory = Boolean(
      hasMatchingReturnIntent ||
      explicitClearedAt !== null ||
      (typeof this._lastThreatAt === 'number' && Number.isFinite(this._lastThreatAt)) ||
      obs?.hasThreatHistory === true
    );
    if (!hasThreatHistory) {
      return null;
    }
    if (!hasMatchingReturnIntent) {
      this.armReturnIntent(leash, { now, epoch, stopGeneration, profile, dimension });
    }
    const intent = this._returnIntent;
    if (!intent) return null;
    if (intent.threatClearedAt === null) {
      intent.threatClearedAt = explicitClearedAt ?? now;
    }
    const refClearedAt = explicitClearedAt ?? intent.threatClearedAt;
    if (Number.isFinite(now) && typeof refClearedAt === 'number' && Number.isFinite(refClearedAt) && now - refClearedAt < stableWindowMs) {
      return null;
    }

    intent.inProgress = true;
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
}
