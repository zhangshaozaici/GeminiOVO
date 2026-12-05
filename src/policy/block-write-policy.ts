import { ERROR_CODES, ContractError } from '../contracts/index.js';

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

export interface PolicyVerdict {
  allowed: boolean;
  code?: string;
  reason?: string;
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
  nearbyEntities?: Array<Record<string, any>>;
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
    if (e.isBaby === true || e.metadata?.[16] === true) continue;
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

  constructor({ requireAuthorizedZones = false }: { requireAuthorizedZones?: boolean } = {}) {
    this.requireAuthorizedZones = Boolean(requireAuthorizedZones);
    this._protectedRegions = [];
    this._authorizedZones = [];
  }

  addProtectedRegion({ id, worldProfile, dimension, min, max, label = '' }: Record<string, any> = {}): RegionBox {
    const region = normalizeBox({ id, worldProfile, dimension, min, max, label });
    this._protectedRegions.push(region);
    return region;
  }

  addAuthorizedZone({ id, worldProfile, dimension, min, max, allowDig = false, allowPlace = true }: Record<string, any> = {}): AuthorizedZone {
    if (typeof allowDig !== 'boolean' || typeof allowPlace !== 'boolean') {
      throw new ContractError(ERROR_CODES.BAD_ARGUMENT, 'Authorized zone allowDig and allowPlace must be booleans.');
    }
    const zone: AuthorizedZone = {
      ...normalizeBox({ id, worldProfile, dimension, min, max }),
      allowDig,
      allowPlace,
    };
    this._authorizedZones.push(zone);
    return zone;
  }

  isProtected({ worldProfile, dimension, pos, bufferRadius = 0 }: Record<string, any>): boolean {
    if (!pos || !['x', 'y', 'z'].every((k) => Number.isSafeInteger(pos[k]))) {
      throw new ContractError(ERROR_CODES.BAD_ARGUMENT, 'Protection checks require integer block coordinates.');
    }
    if (!Number.isSafeInteger(bufferRadius) || bufferRadius < 0 || bufferRadius > 8) {
      throw new ContractError(ERROR_CODES.BAD_ARGUMENT, 'Protection bufferRadius must be an integer between 0 and 8.');
    }
    return this._protectedRegions.some((box) => containsWithBuffer(box, worldProfile, dimension, pos, bufferRadius));
  }

  _checkRegionAndZones({ worldProfile, dimension, pos, bufferRadius = 0, requireAuthorized = false, zoneAllows, outsideZoneMsg, deniedZoneReason }: Record<string, any>): PolicyVerdict {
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
          : `No authorized zones configured for ${worldProfile}/${dimension}.`,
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
  checkUse({ worldProfile, dimension, pos, bufferRadius = 1, requireAuthorized = false }: Record<string, any> = {}): PolicyVerdict {
    if (!pos || !['x', 'y', 'z'].every((k) => Number.isSafeInteger(pos[k]))) {
      throw new ContractError(ERROR_CODES.BAD_ARGUMENT, 'Use target pos must have integer x, y, z.');
    }
    if (!Number.isSafeInteger(bufferRadius) || bufferRadius < 0 || bufferRadius > 8) {
      throw new ContractError(ERROR_CODES.BAD_ARGUMENT, 'Use bufferRadius must be an integer between 0 and 8.');
    }
    return this._checkRegionAndZones({
      worldProfile,
      dimension,
      pos,
      bufferRadius,
      requireAuthorized: this.requireAuthorizedZones || requireAuthorized,
      zoneAllows: (z: any) => z.allowPlace || z.allowDig,
      outsideZoneMsg: `Position (${pos.x},${pos.y},${pos.z}) is outside authorized zones for player use.`,
      deniedZoneReason: () => `Position (${pos.x},${pos.y},${pos.z}) is outside authorized zones for player use.`,
    });
  }

  assertUse(request: Record<string, any>): void {
    const verdict = this.checkUse(request);
    if (!verdict.allowed) {
      throw new ContractError(verdict.code!, verdict.reason!);
    }
  }

  canEditForNavigation({ action, worldProfile, dimension, pos, isTargetEmpty = true, isTargetReplaceable = false, allowReplaceable }: Record<string, any>): PolicyVerdict {
    const effectiveAllowReplaceable = allowReplaceable !== undefined ? Boolean(allowReplaceable) : Boolean(isTargetReplaceable);
    return this.checkWrite({ action, worldProfile, dimension, pos, isTargetEmpty, isTargetReplaceable, allowReplaceable: effectiveAllowReplaceable });
  }

  checkWrite({ action, worldProfile, dimension, pos, isTargetEmpty = true, isTargetReplaceable = false, allowOverwrite = false, allowReplaceable = false }: Record<string, any>): PolicyVerdict {
    if (!['dig', 'place', 'replace'].includes(action)) {
      throw new ContractError(ERROR_CODES.BAD_ARGUMENT, `Invalid block write action "${action}".`);
    }
    if (!pos || !Number.isSafeInteger(pos.x) || !Number.isSafeInteger(pos.y) || !Number.isSafeInteger(pos.z)) {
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
    const zoneAllows = (z: any) =>
      action === 'dig' ? z.allowDig : action === 'place' ? z.allowPlace : z.allowDig && z.allowPlace;
    return this._checkRegionAndZones({
      worldProfile,
      dimension,
      pos,
      bufferRadius: 0,
      requireAuthorized: this.requireAuthorizedZones,
      zoneAllows,
      outsideZoneMsg: `Position (${pos.x},${pos.y},${pos.z}) is outside authorized zones.`,
      deniedZoneReason: (matched: any) => {
        const needsDig = (action === 'dig' || action === 'replace') && !matched.some((z: any) => z.allowDig);
        return needsDig
          ? `Authorized zone(s) at (${pos.x},${pos.y},${pos.z}) do not authorize digging.`
          : `Authorized zone(s) at (${pos.x},${pos.y},${pos.z}) do not authorize placing.`;
      },
    });
  }

  assertWrite(request: Record<string, any>): void {
    const verdict = this.checkWrite(request);
    if (!verdict.allowed) {
      throw new ContractError(verdict.code!, verdict.reason!);
    }
  }
}

function normalizeBox({ id, worldProfile, dimension, min, max, label = '' }: Record<string, any> = {}): RegionBox {
  if (!id || !worldProfile || !dimension || !min || !max) {
    throw new ContractError(ERROR_CODES.BAD_ARGUMENT, 'Box requires id, worldProfile, dimension, min, max.');
  }
  for (const [cornerName, corner] of [['min', min], ['max', max]]) {
    if (!corner || typeof corner !== 'object' || !['x', 'y', 'z'].every((k) => Number.isSafeInteger(corner[k]))) {
      throw new ContractError(ERROR_CODES.BAD_ARGUMENT, `Box "${cornerName}" must have integer x, y, z.`);
    }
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

function containsWithBuffer(box: any, worldProfile: any, dimension: any, pos: any, buffer = 0) {
  return (
    box.worldProfile === worldProfile &&
    box.dimension === dimension &&
    pos.x >= box.min.x - buffer && pos.x <= box.max.x + buffer &&
    pos.y >= box.min.y - buffer && pos.y <= box.max.y + buffer &&
    pos.z >= box.min.z - buffer && pos.z <= box.max.z + buffer
  );
}

function contains(box: any, worldProfile: any, dimension: any, pos: any) {
  return containsWithBuffer(box, worldProfile, dimension, pos, 0);
}
