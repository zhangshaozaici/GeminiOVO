import { ERROR_CODES as E, ContractError } from '../../contracts/index.js';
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

  armReturnIntent(_leash: LeashEntry | null | undefined, _opts: ArmReturnIntentOptions = {}): void {
    // Tier 60 post_threat_return movement reflex is disabled; retain no-op signature for external compatibility.
    this._returnIntent = null;
  }

  evaluatePostThreatReturn(obs: AutonomyObservation = {}): PostThreatReturnProposal | null {
    // Tier 60 only permits zero-lease silent gaze; keep signal sync & null return for compatibility with daemon-core / tests.
    this._host.syncExternalSignals(obs);
    this._returnIntent = null;
    return null;
  }
}
