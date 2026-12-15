import { EFFECT_CERTAINTY as FX, ERROR_CODES as E } from '../../../contracts/index.js';
import { classifyProtectedBlockUseKind, type ProtectedUseActionKind } from '../../../policy/index.js';
import type { ActionTxnObserved } from '../../action-txn.js';
import type { UnknownRecord, Vec3Like } from '../../protocol/types.js';
import type { TerrainCellDesc, TerrainViewLike } from '../../navigation/types.js';

function cellKey(p: Vec3Like): string {
  return `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
}

export interface PolicyGuardDriverLike {
  isProtectedCell?(pos: Vec3Like, dimension: string | null | undefined): boolean;
  rawBlock?(pos: Vec3Like): { name?: string | null } | null;
  _rawTerrain?(): TerrainViewLike;
  terrain?(): TerrainViewLike;
}

export interface PolicyGuardPolicyLike {
  checkUse(req: {
    worldProfile?: string;
    dimension: string;
    pos: Vec3Like;
    bufferRadius: number;
    actionKind?: ProtectedUseActionKind;
    blockName?: string | null;
  }): {
    allowed: boolean;
    code?: string;
    reason?: string;
  };
  checkWrite(req: {
    action: string;
    worldProfile?: string;
    dimension: string;
    pos: Vec3Like;
    isTargetEmpty: boolean;
    allowOverwrite: boolean;
  }): {
    allowed: boolean;
    code?: string;
    reason?: string;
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
    const effectiveKind: ProtectedUseActionKind =
      actionKind ??
      (isWriteIntent
        ? 'write'
        : posture === 'sneak'
          ? 'generic'
          : classifyProtectedBlockUseKind(blockName, { isWindowOpen: bufferRadius === 0 }));
    const cacheKey = `${k}:${bufferRadius}:${effectiveKind}`;
    if (!skipCache && (cache?.has(cacheKey) || (bufferRadius === 0 && cache?.has(`${k}:1:${effectiveKind}`)))) continue;
    if (driver.isProtectedCell?.(pos, dimension)) {
      return blockedUse('protected_region', { pos });
    }
    const verdict = policy.checkUse({
      worldProfile: profileName,
      dimension,
      pos,
      bufferRadius,
      actionKind: effectiveKind,
      blockName,
    });
    if (!verdict.allowed) {
      return blockedUse(verdict.code === E.PROTECTED_REGION ? 'protected_region' : 'policy_denied', {
        pos,
        message: verdict.reason,
      });
    }
    cache?.add(cacheKey);
    if (bufferRadius === 1) cache?.add(`${k}:0:${effectiveKind}`);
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
    const verdict = policy.checkWrite({
      action,
      worldProfile: profileName,
      dimension,
      pos,
      isTargetEmpty,
      allowOverwrite,
    });
    if (!verdict.allowed) {
      return blockedUse(verdict.code === E.PROTECTED_REGION ? 'protected_region' : 'policy_denied', {
        pos,
        message: verdict.reason,
      });
    }
    if (!isEmpty) writeCache?.add(k);
  }
  return null;
}
