import { EFFECT_CERTAINTY as FX, ERROR_CODES as E } from '../../../contracts/index.js';
import { classifyProtectedBlockUseKind, type ProtectedUseActionKind } from '../../../policy/index.js';
import type { ActionTxnObserved } from '../../action-txn.js';
import { asRecord, type UnknownRecord, type Vec3Like } from '../../protocol/types.js';
import type { TerrainCellDesc, TerrainViewLike } from '../../navigation/types.js';

const CHEST_PARTNER_OFFSETS: Readonly<Record<string, Readonly<Record<'left' | 'right', readonly [number, number, number]>>>> = Object.freeze({
  north: { left: [1, 0, 0], right: [-1, 0, 0] },
  south: { left: [-1, 0, 0], right: [1, 0, 0] },
  east: { left: [0, 0, 1], right: [0, 0, -1] },
  west: { left: [0, 0, -1], right: [0, 0, 1] },
});

function cellKey(p: Vec3Like): string {
  return `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
}

export interface PolicyGuardDriverLike {
  epoch?: number;
  isProtectedCell?(pos: Vec3Like, dimension: string | null | undefined): boolean;
  rawBlock?(pos: Vec3Like): {
    name?: string | null;
    properties?: UnknownRecord | null;
    getProperties?(): UnknownRecord | null;
  } | null;
  _rawTerrain?(): TerrainViewLike;
  terrain?(): TerrainViewLike;
  containerMemory?: {
    get?(q: { epoch?: number; dimension?: string | null; pos?: Vec3Like | null }): {
      canonicalPos?: Vec3Like;
      partnerPos?: Vec3Like | null;
    } | null;
  } | null;
}

export interface PolicyGuardPolicyLike {
  checkUse(req: {
    worldProfile?: string;
    dimension: string;
    pos: Vec3Like;
    partnerPos?: Vec3Like | null;
    bufferRadius: number;
    actionKind?: ProtectedUseActionKind;
    blockName?: string | null;
  }): {
    allowed: boolean;
    code?: string;
    reason?: string;
    reasonCode?: string;
  };
  checkWrite(req: {
    action: string;
    worldProfile?: string;
    dimension: string;
    pos: Vec3Like;
    partnerPos?: Vec3Like | null;
    isTargetEmpty: boolean;
    allowOverwrite: boolean;
  }): {
    allowed: boolean;
    code?: string;
    reason?: string;
    reasonCode?: string;
  };
}

export interface PolicyGuardBlockedResult {
  status: string;
  dispatch?: string;
  confirmed: boolean;
  effects?: string;
  observed: ActionTxnObserved;
  missingEvidence: string[];
  fencedCells: unknown[];
  reason?: string;
  message?: string;
  [key: string]: unknown;
}

function blockedUse(reason: string, extra: UnknownRecord = {}): PolicyGuardBlockedResult {
  return {
    status: 'blocked',
    dispatch: 'notSent',
    effects: FX.CONFIRMED,
    confirmed: false,
    observed: {
      changedBlocks: [],
      changedSlots: [],
      windowOpened: null,
      windowOpenPending: false,
      vitalsDelta: null,
      entityDelta: null,
      slept: false,
      sleepNote: null,
      truncated: false,
    },
    missingEvidence: [],
    fencedCells: [],
    reason,
    ...extra,
  };
}

function resolveBlockName(
  driver: PolicyGuardDriverLike,
  terrain: TerrainViewLike | null | undefined,
  pos: Vec3Like,
): string | null {
  const fromTerrain = terrain?.at?.(pos)?.name;
  if (typeof fromTerrain === 'string' && fromTerrain) return fromTerrain;
  const fromRaw = driver.rawBlock?.(pos)?.name;
  if (typeof fromRaw === 'string' && fromRaw) return fromRaw;
  const fallback = driver._rawTerrain?.()?.at?.(pos)?.name ?? driver.terrain?.()?.at?.(pos)?.name;
  return typeof fallback === 'string' && fallback ? fallback : null;
}

export function resolveChestPartnerPos(
  driver: PolicyGuardDriverLike,
  terrain: TerrainViewLike | null | undefined,
  pos: Vec3Like,
  dimension: string | null | undefined,
): Vec3Like | null {
  const blockName = resolveBlockName(driver, terrain, pos);
  if (blockName !== 'chest' && blockName !== 'trapped_chest') return null;
  const raw = driver.rawBlock?.(pos);
  const rawProps = asRecord(raw?.getProperties?.()) ?? asRecord(raw?.properties);
  const tCell = asRecord(terrain?.at?.(pos));
  const props =
    asRecord(typeof tCell?.getProperties === 'function' ? (tCell.getProperties as () => unknown)() : null) ??
    asRecord(tCell?.properties) ??
    rawProps ??
    null;
  const chestType = props?.type;
  const facing = props?.facing;
  if (chestType === 'single') return null;
  if ((chestType === 'left' || chestType === 'right') && typeof facing === 'string') {
    const delta = CHEST_PARTNER_OFFSETS[facing]?.[chestType];
    if (delta) {
      return {
        x: Math.floor(pos.x) + delta[0],
        y: Math.floor(pos.y) + delta[1],
        z: Math.floor(pos.z) + delta[2],
      };
    }
  }
  const remembered = driver.containerMemory?.get?.({ epoch: driver.epoch ?? 0, dimension: dimension ?? 'overworld', pos });
  if (!remembered?.canonicalPos || !remembered.partnerPos) return null;
  const fk = cellKey(pos);
  if (cellKey(remembered.canonicalPos) === fk) return { ...remembered.partnerPos };
  if (cellKey(remembered.partnerPos) === fk) return { ...remembered.canonicalPos };
  return null;
}

export function authorizeCells(
  driver: PolicyGuardDriverLike,
  policy: PolicyGuardPolicyLike,
  profileName: string | undefined,
  dimension: string,
  cells: Iterable<Vec3Like>,
  {
    bufferRadius = 1,
    cache = null,
    skipCache = false,
    terrain = null,
    actionKind,
    isWriteIntent = false,
    posture = 'stand',
  }: {
    bufferRadius?: number;
    cache?: Set<string> | null;
    skipCache?: boolean;
    terrain?: TerrainViewLike | null;
    actionKind?: ProtectedUseActionKind;
    isWriteIntent?: boolean;
    posture?: 'stand' | 'sneak';
  } = {},
): PolicyGuardBlockedResult | null {
  for (const pos of cells) {
    const k = cellKey(pos);
    const blockName = resolveBlockName(driver, terrain, pos);
    const partnerPos = !isWriteIntent && posture !== 'sneak'
      ? resolveChestPartnerPos(driver, terrain, pos, dimension)
      : null;
    const effectiveKind: ProtectedUseActionKind =
      actionKind ??
      (isWriteIntent
        ? 'write'
        : posture === 'sneak'
          ? 'generic'
          : classifyProtectedBlockUseKind(blockName, { isWindowOpen: bufferRadius === 0 }));
    const pk = partnerPos ? cellKey(partnerPos) : '-';
    const cacheKey = `${k}:${pk}:${bufferRadius}:${effectiveKind}`;
    if (!skipCache && (cache?.has(cacheKey) || (bufferRadius === 0 && cache?.has(`${k}:${pk}:1:${effectiveKind}`)))) continue;
    if (driver.isProtectedCell?.(pos, dimension)) {
      return blockedUse('protected_region', { pos });
    }
    if (partnerPos && driver.isProtectedCell?.(partnerPos, dimension)) {
      return blockedUse('protected_region', { pos: partnerPos });
    }
    const verdict = policy.checkUse({
      worldProfile: profileName,
      dimension,
      pos,
      partnerPos,
      bufferRadius,
      actionKind: effectiveKind,
      blockName,
    });
    if (!verdict.allowed) {
      const reason = verdict.reasonCode ?? (verdict.code === E.PROTECTED_REGION ? 'protected_region' : 'policy_denied');
      return blockedUse(reason, {
        pos,
        message: verdict.reason,
      });
    }
    cache?.add(cacheKey);
    if (bufferRadius === 1) cache?.add(`${k}:${pk}:0:${effectiveKind}`);
  }
  return null;
}

export function authorizeWriteCells(
  driver: PolicyGuardDriverLike,
  policy: PolicyGuardPolicyLike,
  profileName: string | undefined,
  dimension: string,
  terrain: TerrainViewLike,
  cells: Iterable<Vec3Like>,
  {
    action = 'place',
    allowOverwrite = false,
    isEmpty = null,
    useCache = null,
    writeCache = null,
  }: {
    action?: string;
    allowOverwrite?: boolean;
    isEmpty?: ((cell: TerrainCellDesc, pos: Vec3Like) => boolean) | null;
    useCache?: Set<string> | null;
    writeCache?: Set<string> | null;
  } = {},
): PolicyGuardBlockedResult | null {
  const useDenied = authorizeCells(driver, policy, profileName, dimension, cells, {
    bufferRadius: 1,
    cache: useCache,
    terrain,
    actionKind: 'write',
    isWriteIntent: true,
  });
  if (useDenied) return useDenied;
  for (const pos of cells) {
    const k = `${action}:${allowOverwrite ? 1 : 0}:${cellKey(pos)}`;
    if (!isEmpty && writeCache?.has(k)) continue;
    const b = terrain.at(pos);
    const isTargetEmpty = isEmpty ? Boolean(isEmpty(b, pos)) : Boolean(b.isReplaceable ?? b.isAir);
    const partnerPos = action === 'dig' || action === 'replace'
      ? resolveChestPartnerPos(driver, terrain, pos, dimension)
      : null;
    const verdict = policy.checkWrite({
      action,
      worldProfile: profileName,
      dimension,
      pos,
      partnerPos,
      isTargetEmpty,
      allowOverwrite,
    });
    if (!verdict.allowed) {
      const reason = verdict.reasonCode ?? (verdict.code === E.PROTECTED_REGION ? 'protected_region' : 'policy_denied');
      return blockedUse(reason, {
        pos,
        message: verdict.reason,
      });
    }
    if (!isEmpty) writeCache?.add(k);
  }
  return null;
}
