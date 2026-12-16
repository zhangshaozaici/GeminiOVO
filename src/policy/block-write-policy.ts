import { ERROR_CODES, ContractError, isEntityBaby } from '../contracts/index.js';
import {
  classifyProtectedBlockUseKind,
  isWoodenPassageBlock,
  normalizePrivateChestRule,
  normalizePublicFacilityRule,
  normalizeWorldProtectionZone,
  publicFacilityMatchesUse,
  ruleMatchesPositions,
  worldZoneContains,
  type IntPoint3,
  type PrivateChestRule,
  type PrivateChestRuleInput,
  type ProtectedUseActionKind,
  type PublicFacilityPurpose,
  type PublicFacilityRule,
  type PublicFacilityRuleInput,
  type WorldProtectionZone,
  type WorldProtectionZoneInput,
} from './world-protection.js';

/**
 * Governs every physical block dig/place/replace decision per worldProfile + dimension.
 * Protected regions always win over broad gathering; build authorization never grants
 * blanket demolition of surrounding structures.
 */
export interface RegionBox {
  id: string;
  worldProfile: string;
  dimension: string;
  label: string;
  min: { x: number; y: number; z: number };
  max: { x: number; y: number; z: number };
}

export interface AuthorizedZone extends RegionBox {
  allowDig: boolean;
  allowPlace: boolean;
}

export type ProtectionState = 'ready' | 'loading' | 'error' | 'ambiguous';

export interface PolicyVerdict {
  allowed: boolean;
  code?: string;
  reason?: string;
  reasonCode?: string;
}

export const PIGLIN_GUARDED_CONTAINERS = Object.freeze(new Set([
  'chest',
  'trapped_chest',
  'ender_chest',
  'barrel',
  'shulker_box',
  'hopper',
  'dropper',
  'dispenser',
]));

export const PIGLIN_GUARDED_GOLD_BLOCKS = Object.freeze(new Set([
  'gold_ore',
  'deepslate_gold_ore',
  'nether_gold_ore',
  'gilded_blackstone',
  'gold_block',
  'raw_gold_block',
]));

export interface PolicyEntityLike {
  id?: number;
  name?: string;
  isValid?: boolean;
  isBaby?: boolean;
  metadata?: readonly unknown[] | Record<number, unknown>;
  position?: { x: number; y: number; z: number } | null;
  pos?: { x: number; y: number; z: number } | null;
}

export interface RegionBoxInput {
  id?: unknown;
  worldProfile?: unknown;
  dimension?: unknown;
  min?: unknown;
  max?: unknown;
  label?: unknown;
}

export interface AuthorizedZoneInput extends RegionBoxInput {
  allowDig?: unknown;
  allowPlace?: unknown;
}

export interface ProtectionCheckRequest {
  worldProfile?: unknown;
  dimension?: unknown;
  pos?: unknown;
  bufferRadius?: unknown;
}

export interface UseCheckRequest {
  worldProfile?: unknown;
  worldKey?: string | null;
  dimension?: unknown;
  pos?: unknown;
  partnerPos?: unknown;
  bufferRadius?: unknown;
  requireAuthorized?: unknown;
  actionKind?: ProtectedUseActionKind;
  blockName?: string | null;
  purpose?: PublicFacilityPurpose | null;
}

export interface ContainerAccessCheckRequest {
  worldProfile?: unknown;
  worldKey?: string | null;
  dimension?: unknown;
  pos?: unknown;
  partnerPos?: unknown;
  blockName?: string | null;
  purpose?: PublicFacilityPurpose | null;
  requireAuthorized?: unknown;
}

export interface WriteCheckRequest {
  action?: unknown;
  worldProfile?: unknown;
  worldKey?: string | null;
  dimension?: unknown;
  pos?: unknown;
  partnerPos?: unknown;
  isTargetEmpty?: unknown;
  isTargetReplaceable?: unknown;
  allowOverwrite?: unknown;
  allowReplaceable?: unknown;
}

interface RegionAndZonesCheckArgs {
  worldProfile: unknown;
  dimension: unknown;
  pos: { x: number; y: number; z: number };
  bufferRadius?: number;
  requireAuthorized?: boolean;
  zoneAllows: (zone: AuthorizedZone) => boolean;
  outsideZoneMsg: string;
  deniedZoneReason: (matched: AuthorizedZone[]) => string;
}

function isIntCoordPos(pos: unknown): pos is { x: number; y: number; z: number } {
  if (!pos || typeof pos !== 'object') return false;
  const p = pos as Record<string, unknown>;
  return Number.isSafeInteger(p.x) && Number.isSafeInteger(p.y) && Number.isSafeInteger(p.z);
}

/**
 * Pure-data policy check for MC 1.20.1 Piglin sensitivity (16-block radius):
 * opening guarded containers or mining gold-related blocks near adult Piglins provokes pack aggro.
 */
export function checkPiglinSensitivity({
  action,
  blockName,
  pos,
  nearbyEntities = [],
  radius = 16,
}: {
  action: 'open_container' | 'dig';
  blockName: string | null | undefined;
  dimension?: string | null;
  pos: { x: number; y: number; z: number } | null | undefined;
  nearbyEntities?: readonly (PolicyEntityLike | null | undefined)[];
  radius?: number;
}): PolicyVerdict & { piglinId?: number } {
  const clean = typeof blockName === 'string' ? blockName.replace(/^minecraft:/, '') : '';
  if (!clean || !pos || !Number.isFinite(pos.x) || !Number.isFinite(pos.y) || !Number.isFinite(pos.z)) {
    return { allowed: true };
  }
  const guarded = action === 'open_container'
    ? (PIGLIN_GUARDED_CONTAINERS.has(clean) || clean.endsWith('_shulker_box'))
    : (action === 'dig' && PIGLIN_GUARDED_GOLD_BLOCKS.has(clean));
  if (!guarded) return { allowed: true };

  for (const e of nearbyEntities ?? []) {
    if (!e || e.isValid === false) continue;
    const eName = typeof e.name === 'string' ? e.name.replace(/^minecraft:/, '') : '';
    if (eName !== 'piglin') continue;
    if (isEntityBaby(e)) continue;
    const ep = e.position ?? e.pos;
    if (!ep || !Number.isFinite(ep.x) || !Number.isFinite(ep.y) || !Number.isFinite(ep.z)) continue;
    const d = Math.hypot(ep.x - (pos.x + 0.5), ep.y - pos.y, ep.z - (pos.z + 0.5));
    if (d <= radius) {
      return {
        allowed: false,
        code: ERROR_CODES.POLICY_DENIED,
        reason: action === 'open_container' ? 'piglin_guarded_container' : 'piglin_guarded_gold_block',
        ...(e.id != null ? { piglinId: e.id } : {}),
      };
    }
  }
  return { allowed: true };
}

export class BlockWritePolicy {
  requireAuthorizedZones: boolean;
  _protectedRegions: RegionBox[];
  _authorizedZones: AuthorizedZone[];
  _activeWorldKey: string | null;
  _activeWorldVerified: boolean;
  _worldProtectionZones: WorldProtectionZone[];
  _publicFacilities: PublicFacilityRule[];
  _privateChests: PrivateChestRule[];
  _protectionState: ProtectionState;
  _protectionStateReason: string | null;
  _revision: number;

  constructor({ requireAuthorizedZones = false }: { requireAuthorizedZones?: boolean } = {}) {
    this.requireAuthorizedZones = Boolean(requireAuthorizedZones);
    this._protectedRegions = [];
    this._authorizedZones = [];
    this._activeWorldKey = null;
    this._activeWorldVerified = false;
    this._worldProtectionZones = [];
    this._publicFacilities = [];
    this._privateChests = [];
    this._protectionState = 'ready';
    this._protectionStateReason = null;
    this._revision = 0;
  }

  get revision(): number {
    return this._revision;
  }

  setProtectionState({ state, reason = null }: { state: ProtectionState; reason?: string | null }): void {
    this._protectionState = state;
    this._protectionStateReason = reason ?? null;
    this._revision++;
  }

  getProtectionState(): { state: ProtectionState; reason: string | null } {
    return { state: this._protectionState, reason: this._protectionStateReason };
  }

  _checkProtectionReady(): PolicyVerdict | null {
    if (this._protectionState === 'ready') return null;
    return {
      allowed: false,
      code: ERROR_CODES.POLICY_DENIED,
      reasonCode: 'world_protection_unavailable',
      reason: `World protection rules are unavailable (${this._protectionState}${this._protectionStateReason ? `: ${this._protectionStateReason}` : ''}).`,
    };
  }

  setWorldScope({ worldKey, verified = true }: { worldKey: string | null; verified?: boolean }): void {
    const clean = typeof worldKey === 'string' && worldKey.trim() ? worldKey.trim() : null;
    this._activeWorldKey = verified && clean ? clean : null;
    this._activeWorldVerified = Boolean(verified && clean);
    this._revision++;
  }

  /**
   * Atomically validates and commits world scope, protection state, and all
   * world-scoped rules in a single revision bump so callers never observe
   * a new world paired with stale rules or vice versa.
   */
  setWorldProtectionSnapshot({
    worldKey,
    verified = true,
    state,
    reason = null,
    zones = [],
    facilities = [],
    privateChests = [],
  }: {
    worldKey: string | null;
    verified?: boolean;
    state: ProtectionState;
    reason?: string | null;
    zones?: readonly WorldProtectionZoneInput[];
    facilities?: readonly PublicFacilityRuleInput[];
    privateChests?: readonly PrivateChestRuleInput[];
  }): void {
    const nextZones = Array.isArray(zones) ? zones.map((z) => normalizeWorldProtectionZone(z)) : [];
    const nextFacilities = Array.isArray(facilities) ? facilities.map((f) => normalizePublicFacilityRule(f)) : [];
    const nextChests = Array.isArray(privateChests) ? privateChests.map((c) => normalizePrivateChestRule(c)) : [];
    const clean = typeof worldKey === 'string' && worldKey.trim() ? worldKey.trim() : null;
    this._activeWorldKey = verified && clean ? clean : null;
    this._activeWorldVerified = Boolean(verified && clean);
    this._protectionState = state;
    this._protectionStateReason = reason ?? null;
    this._worldProtectionZones = nextZones;
    this._publicFacilities = nextFacilities;
    this._privateChests = nextChests;
    this._revision++;
  }

  setWorldProtectionZones(zones: readonly WorldProtectionZoneInput[]): void {
    this._worldProtectionZones = Array.isArray(zones)
      ? zones.map((z) => normalizeWorldProtectionZone(z))
      : [];
    this._revision++;
  }

  setPublicFacilities(facilities: readonly PublicFacilityRuleInput[]): void {
    this._publicFacilities = Array.isArray(facilities)
      ? facilities.map((f) => normalizePublicFacilityRule(f))
      : [];
    this._revision++;
  }

  setPrivateChests(chests: readonly PrivateChestRuleInput[]): void {
    this._privateChests = Array.isArray(chests)
      ? chests.map((c) => normalizePrivateChestRule(c))
      : [];
    this._revision++;
  }

  getWorldProtectionZones({
    worldKey = this._activeWorldKey,
    dimension = null,
  }: { worldKey?: string | null; dimension?: string | null } = {}): WorldProtectionZone[] {
    if (!worldKey) return [];
    return this._worldProtectionZones
      .filter((z) => z.worldKey === worldKey && (!dimension || z.dimension === dimension))
      .map((z) => ({
        ...z,
        min: { ...z.min },
        max: { ...z.max },
        ...(z.center ? { center: { ...z.center } } : {}),
      }));
  }

  getPublicFacilities({
    worldKey = this._activeWorldKey,
    dimension = null,
  }: { worldKey?: string | null; dimension?: string | null } = {}): PublicFacilityRule[] {
    if (!worldKey) return [];
    return this._publicFacilities
      .filter((f) => f.worldKey === worldKey && (!dimension || f.dimension === dimension))
      .map((f) => ({
        ...f,
        pos: { ...f.pos },
        ...(f.partnerPos ? { partnerPos: { ...f.partnerPos } } : {}),
      }));
  }

  getPrivateChests({
    worldKey = this._activeWorldKey,
    dimension = null,
  }: { worldKey?: string | null; dimension?: string | null } = {}): PrivateChestRule[] {
    if (!worldKey) return [];
    return this._privateChests
      .filter((c) => c.worldKey === worldKey && (!dimension || c.dimension === dimension))
      .map((c) => ({
        ...c,
        pos: { ...c.pos },
        ...(c.partnerPos ? { partnerPos: { ...c.partnerPos } } : {}),
      }));
  }

  _effectiveWorldKey(worldKey: string | null | undefined): string | null {
    return worldKey !== undefined ? worldKey : (this._activeWorldVerified ? this._activeWorldKey : null);
  }

  isPrivateContainer({
    worldKey,
    dimension,
    pos,
    partnerPos = null,
  }: {
    worldKey?: string | null;
    dimension: unknown;
    pos: IntPoint3;
    partnerPos?: IntPoint3 | null;
  }): PrivateChestRule | null {
    if (!isIntCoordPos(pos)) return null;
    const cleanPartner = isIntCoordPos(partnerPos) ? partnerPos : null;
    const effectiveKey = this._effectiveWorldKey(worldKey);
    if (!effectiveKey) return null;
    return this._privateChests.find((c) => ruleMatchesPositions(c, effectiveKey, dimension, pos, cleanPartner)) ?? null;
  }

  _matchPublicFacility(
    worldKey: string | null | undefined,
    dimension: unknown,
    pos: IntPoint3,
    partnerPos: IntPoint3 | null,
    opts: { blockName?: string | null; actionKind?: ProtectedUseActionKind; purpose?: PublicFacilityPurpose | null },
  ): PublicFacilityRule | null {
    const effectiveKey = this._effectiveWorldKey(worldKey);
    if (!effectiveKey) return null;
    return this._publicFacilities.find(
      (f) => ruleMatchesPositions(f, effectiveKey, dimension, pos, partnerPos) && publicFacilityMatchesUse(f, opts),
    ) ?? null;
  }

  _matchWorldProtectionZone(
    worldKey: string | null | undefined,
    dimension: unknown,
    pos: { x: number; y: number; z: number },
  ): WorldProtectionZone | null {
    const effectiveKey = this._effectiveWorldKey(worldKey);
    if (!effectiveKey) return null;
    return this._worldProtectionZones.find((z) => worldZoneContains(z, effectiveKey, dimension, pos)) ?? null;
  }

  addProtectedRegion({ id, worldProfile, dimension, min, max, label = '' }: RegionBoxInput = {}): RegionBox {
    const region = normalizeBox({ id, worldProfile, dimension, min, max, label });
    this._protectedRegions.push(region);
    this._revision++;
    return region;
  }

  addAuthorizedZone({ id, worldProfile, dimension, min, max, allowDig = false, allowPlace = true }: AuthorizedZoneInput = {}): AuthorizedZone {
    if (typeof allowDig !== 'boolean' || typeof allowPlace !== 'boolean') {
      throw new ContractError(ERROR_CODES.BAD_ARGUMENT, 'Authorized zone allowDig and allowPlace must be booleans.');
    }
    const zone: AuthorizedZone = {
      ...normalizeBox({ id, worldProfile, dimension, min, max }),
      allowDig,
      allowPlace,
    };
    this._authorizedZones.push(zone);
    this._revision++;
    return zone;
  }

  isProtected({ worldProfile, dimension, pos, bufferRadius = 0 }: ProtectionCheckRequest): boolean {
    if (!isIntCoordPos(pos)) {
      throw new ContractError(ERROR_CODES.BAD_ARGUMENT, 'Protection checks require integer block coordinates.');
    }
    if (typeof bufferRadius !== 'number' || !Number.isSafeInteger(bufferRadius) || bufferRadius < 0 || bufferRadius > 8) {
      throw new ContractError(ERROR_CODES.BAD_ARGUMENT, 'Protection bufferRadius must be an integer between 0 and 8.');
    }
    return this._protectedRegions.some((box) => containsWithBuffer(box, worldProfile, dimension, pos, bufferRadius));
  }

  _checkRegionAndZones({ worldProfile, dimension, pos, bufferRadius = 0, requireAuthorized = false, zoneAllows, outsideZoneMsg, deniedZoneReason }: RegionAndZonesCheckArgs): PolicyVerdict {
    const hitCore = this._protectedRegions.find((r) => contains(r, worldProfile, dimension, pos));
    if (hitCore) {
      return {
        allowed: false,
        code: ERROR_CODES.PROTECTED_REGION,
        reason: `Position (${pos.x},${pos.y},${pos.z}) is inside protected region "${hitCore.id}".`,
      };
    }
    if (bufferRadius > 0) {
      const hitBuffer = this._protectedRegions.find((r) => containsWithBuffer(r, worldProfile, dimension, pos, bufferRadius));
      if (hitBuffer) {
        return {
          allowed: false,
          code: ERROR_CODES.PROTECTED_REGION,
          reason: `Position (${pos.x},${pos.y},${pos.z}) is within ${bufferRadius}-block buffer of protected region "${hitBuffer.id}".`,
        };
      }
    }

    const scopedZones = this._authorizedZones.filter(
      (z) => z.worldProfile === worldProfile && z.dimension === dimension
    );
    if (requireAuthorized && scopedZones.length === 0) {
      return {
        allowed: false,
        code: ERROR_CODES.POLICY_DENIED,
        reason: this._authorizedZones.length === 0
          ? 'No authorized zones configured for this profile.'
          : `No authorized zones configured for ${String(worldProfile)}/${String(dimension)}.`,
      };
    }
    if (scopedZones.length > 0) {
      const matched = scopedZones.filter((z) => contains(z, worldProfile, dimension, pos));
      if (matched.length === 0) {
        return { allowed: false, code: ERROR_CODES.POLICY_DENIED, reason: outsideZoneMsg };
      }
      if (!matched.some(zoneAllows)) {
        return { allowed: false, code: ERROR_CODES.POLICY_DENIED, reason: deniedZoneReason(matched) };
      }
    }
    return { allowed: true };
  }

  /**
   * Authorizes a spatial player-input action (e.g. generic right-click / use)
   * outside protected regions (and their buffer band) and within authorized zones.
   */
  checkUse({
    worldProfile,
    worldKey,
    dimension,
    pos,
    partnerPos = null,
    bufferRadius = 1,
    requireAuthorized = false,
    actionKind,
    blockName,
    purpose = null,
  }: UseCheckRequest = {}): PolicyVerdict {
    if (!isIntCoordPos(pos)) {
      throw new ContractError(ERROR_CODES.BAD_ARGUMENT, 'Use target pos must have integer x, y, z.');
    }
    if (typeof bufferRadius !== 'number' || !Number.isSafeInteger(bufferRadius) || bufferRadius < 0 || bufferRadius > 8) {
      throw new ContractError(ERROR_CODES.BAD_ARGUMENT, 'Use bufferRadius must be an integer between 0 and 8.');
    }
    const cleanPartner = isIntCoordPos(partnerPos) ? partnerPos : null;
    // 1. Local profiles.json prohibitions & authorized zones ALWAYS win (check both halves if double chest).
    const cellsToCheck = cleanPartner ? [pos, cleanPartner] : [pos];
    for (const cell of cellsToCheck) {
      const baseVerdict = this._checkRegionAndZones({
        worldProfile,
        dimension,
        pos: cell,
        bufferRadius,
        requireAuthorized: this.requireAuthorizedZones || Boolean(requireAuthorized),
        zoneAllows: (z) => z.allowPlace || z.allowDig,
        outsideZoneMsg: `Position (${cell.x},${cell.y},${cell.z}) is outside authorized zones for player use.`,
        deniedZoneReason: () => `Position (${cell.x},${cell.y},${cell.z}) is outside authorized zones for player use.`,
      });
      if (!baseVerdict.allowed) return baseVerdict;
    }
    // Self-item gestures (eating, drinking, shield, bow/crossbow, throwables) do not open containers
    // or mutate world blocks inside confirmed home protection zones.
    if (actionKind === 'self_item') {
      return { allowed: true };
    }
    const readyVerdict = this._checkProtectionReady();
    if (readyVerdict) return readyVerdict;
    // 2. Private chest restrictions override public facility grants and zone defaults.
    const hitPrivate = this.isPrivateContainer({ worldKey, dimension, pos, partnerPos: cleanPartner });
    if (hitPrivate) {
      return {
        allowed: false,
        code: ERROR_CODES.POLICY_DENIED,
        reasonCode: 'private_container',
        reason: `Container at (${pos.x},${pos.y},${pos.z}) is designated as private chest "${hitPrivate.label}" (${hitPrivate.id}).`,
      };
    }
    // 3. Confirmed world protection zones: allow doors and exact-matching public facilities; deny everything else.
    const hitWorldZone =
      this._matchWorldProtectionZone(worldKey, dimension, pos) ??
      (cleanPartner ? this._matchWorldProtectionZone(worldKey, dimension, cleanPartner) : null);
    if (hitWorldZone) {
      const effectiveKind = actionKind ?? (blockName ? classifyProtectedBlockUseKind(blockName) : 'generic');
      if (effectiveKind === 'door' && (!blockName || isWoodenPassageBlock(blockName))) {
        return { allowed: true };
      }
      const matchedFacility = this._matchPublicFacility(worldKey, dimension, pos, cleanPartner, {
        blockName,
        actionKind: effectiveKind,
        purpose,
      });
      if (matchedFacility) {
        return { allowed: true };
      }
      return {
        allowed: false,
        code: ERROR_CODES.PROTECTED_REGION,
        reason: `Position (${pos.x},${pos.y},${pos.z}) is inside confirmed protection zone "${hitWorldZone.label}" (${hitWorldZone.id}).`,
      };
    }
    return { allowed: true };
  }

  checkContainerAccess({
    worldProfile,
    worldKey,
    dimension,
    pos,
    partnerPos = null,
    blockName = 'chest',
    purpose = null,
    requireAuthorized = false,
  }: ContainerAccessCheckRequest = {}): PolicyVerdict {
    return this.checkUse({
      worldProfile,
      worldKey,
      dimension,
      pos,
      partnerPos,
      bufferRadius: 0,
      requireAuthorized,
      actionKind: 'container',
      blockName,
      purpose,
    });
  }

  assertUse(request: UseCheckRequest): void {
    const verdict = this.checkUse(request);
    if (!verdict.allowed) {
      throw new ContractError(verdict.code!, verdict.reason!);
    }
  }

  hasContainerRestrictions(): boolean {
    return (
      this._protectionState !== 'ready' ||
      this._protectedRegions.length > 0 ||
      this.requireAuthorizedZones ||
      this._privateChests.length > 0 ||
      this._worldProtectionZones.length > 0
    );
  }

  canEditForNavigation({ action, worldProfile, worldKey, dimension, pos, partnerPos = null, isTargetEmpty = true, isTargetReplaceable = false, allowReplaceable }: WriteCheckRequest): PolicyVerdict {
    const effectiveAllowReplaceable = allowReplaceable !== undefined ? Boolean(allowReplaceable) : Boolean(isTargetReplaceable);
    return this.checkWrite({ action, worldProfile, worldKey, dimension, pos, partnerPos, isTargetEmpty, isTargetReplaceable, allowReplaceable: effectiveAllowReplaceable });
  }

  checkWrite({ action, worldProfile, worldKey, dimension, pos, partnerPos = null, isTargetEmpty = true, isTargetReplaceable = false, allowOverwrite = false, allowReplaceable = false }: WriteCheckRequest): PolicyVerdict {
    if (action !== 'dig' && action !== 'place' && action !== 'replace') {
      throw new ContractError(ERROR_CODES.BAD_ARGUMENT, `Invalid block write action "${String(action)}".`);
    }
    if (!isIntCoordPos(pos)) {
      throw new ContractError(ERROR_CODES.BAD_ARGUMENT, 'Block write pos must have integer x, y, z.');
    }
    const canReplace = Boolean(allowReplaceable && isTargetReplaceable);
    if (action === 'place' && !isTargetEmpty && !allowOverwrite && !canReplace) {
      return {
        allowed: false,
        code: ERROR_CODES.POLICY_DENIED,
        reason: `Target cell (${pos.x},${pos.y},${pos.z}) is occupied and overwrite is forbidden.`,
      };
    }
    const zoneAllows = (z: AuthorizedZone) =>
      action === 'dig' ? z.allowDig : action === 'place' ? z.allowPlace : z.allowDig && z.allowPlace;
    const baseVerdict = this._checkRegionAndZones({
      worldProfile,
      dimension,
      pos,
      bufferRadius: 0,
      requireAuthorized: this.requireAuthorizedZones,
      zoneAllows,
      outsideZoneMsg: `Position (${pos.x},${pos.y},${pos.z}) is outside authorized zones.`,
      deniedZoneReason: (matched) => {
        const needsDig = (action === 'dig' || action === 'replace') && !matched.some((z) => z.allowDig);
        return needsDig
          ? `Authorized zone(s) at (${pos.x},${pos.y},${pos.z}) do not authorize digging.`
          : `Authorized zone(s) at (${pos.x},${pos.y},${pos.z}) do not authorize placing.`;
      },
    });
    if (!baseVerdict.allowed) return baseVerdict;
    const readyVerdict = this._checkProtectionReady();
    if (readyVerdict) return readyVerdict;
    const cleanPartner = isIntCoordPos(partnerPos) ? partnerPos : null;
    const hitPrivate = this.isPrivateContainer({ worldKey, dimension, pos, partnerPos: cleanPartner });
    if (hitPrivate) {
      return {
        allowed: false,
        code: ERROR_CODES.POLICY_DENIED,
        reasonCode: 'private_container',
        reason: `Container at (${pos.x},${pos.y},${pos.z}) is designated as private chest "${hitPrivate.label}" (${hitPrivate.id}).`,
      };
    }
    const hitWorldZone = this._matchWorldProtectionZone(worldKey, dimension, pos);
    if (hitWorldZone) {
      return {
        allowed: false,
        code: ERROR_CODES.PROTECTED_REGION,
        reason: `Position (${pos.x},${pos.y},${pos.z}) is inside confirmed protection zone "${hitWorldZone.label}" (${hitWorldZone.id}).`,
      };
    }
    return { allowed: true };
  }

  assertWrite(request: WriteCheckRequest): void {
    const verdict = this.checkWrite(request);
    if (!verdict.allowed) {
      throw new ContractError(verdict.code!, verdict.reason!);
    }
  }
}

function normalizeBox({ id, worldProfile, dimension, min, max, label = '' }: RegionBoxInput = {}): RegionBox {
  if (!id || !worldProfile || !dimension || !min || !max) {
    throw new ContractError(ERROR_CODES.BAD_ARGUMENT, 'Box requires id, worldProfile, dimension, min, max.');
  }
  if (!isIntCoordPos(min)) {
    throw new ContractError(ERROR_CODES.BAD_ARGUMENT, 'Box "min" must have integer x, y, z.');
  }
  if (!isIntCoordPos(max)) {
    throw new ContractError(ERROR_CODES.BAD_ARGUMENT, 'Box "max" must have integer x, y, z.');
  }
  return {
    id: String(id),
    worldProfile: String(worldProfile),
    dimension: String(dimension),
    label: String(label),
    min: {
      x: Math.min(min.x, max.x),
      y: Math.min(min.y, max.y),
      z: Math.min(min.z, max.z),
    },
    max: {
      x: Math.max(min.x, max.x),
      y: Math.max(min.y, max.y),
      z: Math.max(min.z, max.z),
    },
  };
}

function containsWithBuffer(box: RegionBox, worldProfile: unknown, dimension: unknown, pos: { x: number; y: number; z: number }, buffer = 0): boolean {
  return (
    box.worldProfile === worldProfile &&
    box.dimension === dimension &&
    pos.x >= box.min.x - buffer && pos.x <= box.max.x + buffer &&
    pos.y >= box.min.y - buffer && pos.y <= box.max.y + buffer &&
    pos.z >= box.min.z - buffer && pos.z <= box.max.z + buffer
  );
}

function contains(box: RegionBox, worldProfile: unknown, dimension: unknown, pos: { x: number; y: number; z: number }): boolean {
  return containsWithBuffer(box, worldProfile, dimension, pos, 0);
}
