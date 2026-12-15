import { ERROR_CODES as E } from '../../contracts/index.js';
import type { ConnectedMineflayerBotLike, UnknownRecord, Vec3Like, WindowLike } from '../protocol/types.js';
import { resolveChestPartnerPos, type PolicyGuardDriverLike, type PolicyGuardPolicyLike } from './use/policy-guard.js';

export interface OpenedContainerMetaLike {
  epoch?: number;
  windowId?: unknown;
  generation?: number | null;
  pos?: Vec3Like | null;
  partnerPos?: Vec3Like | null;
  dimension?: string | null;
  block?: unknown;
}

export interface WindowPolicyDriverLike extends PolicyGuardDriverLike {
  epoch: number;
  profile?: { name?: string } | null;
  blockPolicy?: PolicyGuardPolicyLike | null;
  navigationPort?: {
    blockPolicy?: PolicyGuardPolicyLike | null;
    profile?: string;
  } | null;
  ledger?: {
    windowGeneration?: number;
  } | null;
  session?: {
    bot?: ConnectedMineflayerBotLike;
    lastOpenedContainer?: OpenedContainerMetaLike | null;
  } | null;
  containerMemory?: {
    get?(q: { epoch?: number; dimension?: string | null; pos?: Vec3Like | null }): {
      canonicalPos?: Vec3Like;
      partnerPos?: Vec3Like | null;
    } | null;
    invalidatePos?(q: { epoch?: number; dimension?: string | null; pos?: Vec3Like | null }): boolean;
  } | null;
  closeWindowSafely?(s: unknown, bot: ConnectedMineflayerBotLike, win: WindowLike | null | undefined): boolean;
}

export interface WindowPolicyVerdict {
  allowed: boolean;
  reason?: string;
  message?: string;
  closedWindow?: boolean;
  pos?: Vec3Like;
  partnerPos?: Vec3Like | null;
}

function floorPos(pos: Vec3Like | null | undefined): Vec3Like | null {
  if (!pos || !Number.isFinite(pos.x) || !Number.isFinite(pos.y) || !Number.isFinite(pos.z)) return null;
  return { x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z) };
}

function activePolicy(driver: WindowPolicyDriverLike): PolicyGuardPolicyLike | null {
  return (driver.navigationPort?.blockPolicy ?? driver.blockPolicy ?? null) as PolicyGuardPolicyLike | null;
}

function activeProfileName(driver: WindowPolicyDriverLike): string | undefined {
  return driver.navigationPort?.profile ?? driver.profile?.name;
}

function purgeContainerCache(
  driver: WindowPolicyDriverLike,
  dimension: string,
  pos: Vec3Like,
  partnerPos: Vec3Like | null,
): void {
  const cm = driver.containerMemory;
  if (!cm || typeof cm.invalidatePos !== 'function') return;
  cm.invalidatePos({ epoch: driver.epoch, dimension, pos });
  if (partnerPos) cm.invalidatePos({ epoch: driver.epoch, dimension, pos: partnerPos });
}

function evaluateContainerCells(
  driver: WindowPolicyDriverLike,
  {
    dimension,
    pos,
    partnerPos,
    blockName,
  }: { dimension: string; pos: Vec3Like; partnerPos: Vec3Like | null; blockName: string | null },
): { allowed: true } | { allowed: false; reason: string; message?: string } {
  if (driver.isProtectedCell?.(pos, dimension)) {
    return { allowed: false, reason: 'protected_region', message: 'Container is inside a protected region.' };
  }
  if (partnerPos && driver.isProtectedCell?.(partnerPos, dimension)) {
    return { allowed: false, reason: 'protected_region', message: 'Double-chest partner is inside a protected region.' };
  }
  const policy = activePolicy(driver);
  if (!policy) return { allowed: true };
  const verdict = policy.checkUse({
    worldProfile: activeProfileName(driver),
    dimension,
    pos,
    partnerPos,
    bufferRadius: 0,
    actionKind: 'container',
    blockName: blockName ?? 'chest',
  });
  if (!verdict.allowed) {
    const reason = verdict.reasonCode ?? (verdict.code === E.PROTECTED_REGION ? 'protected_region' : 'policy_denied');
    return { allowed: false, reason, message: verdict.reason };
  }
  return { allowed: true };
}

function resolveContainerTarget(
  driver: WindowPolicyDriverLike,
  opened: OpenedContainerMetaLike | null | undefined,
  win: WindowLike | null | undefined,
): { dimension: string; pos: Vec3Like; partnerPos: Vec3Like | null; blockName: string | null } | null {
  if (!opened) return null;
  if (opened.epoch !== undefined && opened.epoch !== driver.epoch) return null;
  if (win && opened.windowId != null && opened.windowId !== win.id) return null;
  const gen = driver.ledger?.windowGeneration;
  if (gen != null && opened.generation != null && opened.generation !== gen) return null;
  const pos = floorPos(opened.pos);
  if (!pos) return null;
  const dimension = opened.dimension ?? driver.session?.bot?.game?.dimension ?? 'overworld';
  const livePartner = resolveChestPartnerPos(driver, driver._rawTerrain?.() ?? driver.terrain?.() ?? null, pos, dimension);
  const partnerPos = floorPos(opened.partnerPos) ?? floorPos(livePartner);
  const blockName =
    (typeof opened.block === 'string' && opened.block.trim() ? opened.block.trim() : null) ??
    driver.rawBlock?.(pos)?.name ??
    'chest';
  return { dimension, pos, partnerPos, blockName };
}

/**
 * Re-validates an already-open external container window against live block/private-chest policy.
 * When revoked, purges cached contents for both halves and closes the open window safely.
 */
export function checkOpenedContainerPolicy(
  driver: WindowPolicyDriverLike,
  { closeOnDeny = true, purgeCacheOnDeny = true }: { closeOnDeny?: boolean; purgeCacheOnDeny?: boolean } = {},
): WindowPolicyVerdict {
  const s = driver.session;
  const bot = s?.bot;
  const win = bot?.currentWindow ?? null;
  if (!win) return { allowed: true };
  const target = resolveContainerTarget(driver, s?.lastOpenedContainer, win);
  if (!target) {
    const policy = activePolicy(driver);
    const hasRestrictions = Boolean(policy?.hasContainerRestrictions?.());
    if (!hasRestrictions) return { allowed: true };
    let closedWindow = false;
    if (closeOnDeny && bot && typeof driver.closeWindowSafely === 'function') {
      closedWindow = Boolean(driver.closeWindowSafely(s, bot, win));
      if (s && closedWindow && !bot.currentWindow) s.lastOpenedContainer = null;
    }
    return {
      allowed: false,
      reason: 'untracked_container_window',
      message: 'External container window has no verified target while protection rules are active.',
      closedWindow,
    };
  }
  const res = evaluateContainerCells(driver, target);
  if (res.allowed) return { allowed: true };
  if (purgeCacheOnDeny) purgeContainerCache(driver, target.dimension, target.pos, target.partnerPos);
  let closedWindow = false;
  if (closeOnDeny && bot && typeof driver.closeWindowSafely === 'function') {
    closedWindow = Boolean(driver.closeWindowSafely(s, bot, win));
    if (s && closedWindow && !bot.currentWindow) s.lastOpenedContainer = null;
  }
  return {
    allowed: false,
    reason: res.reason,
    message: res.message,
    closedWindow,
    pos: target.pos,
    partnerPos: target.partnerPos,
  };
}

/**
 * Builds a zero-leakage window snapshot after an open container window has been revoked.
 */
export function buildRevokedWindowSnapshot<T extends UnknownRecord>(
  state: T,
  verdict: WindowPolicyVerdict,
): T & { revoked: true; reason: string; closedWindow: boolean } {
  const out: UnknownRecord = {
    ...state,
    isPlayerInventory: true,
    id: 0,
    type: 'player',
    title: null,
    containerSlots: [],
    revoked: true,
    reason: verdict.reason ?? 'private_container',
    closedWindow: Boolean(verdict.closedWindow),
  };
  delete out.partnerPos;
  return out as T & { revoked: true; reason: string; closedWindow: boolean };
}

/**
 * Guards container snapshot recording so private or revoked containers are never cached or emitted.
 */
export function isOpenedContainerSnapshotAllowed(
  driver: WindowPolicyDriverLike,
  opened: OpenedContainerMetaLike | null | undefined,
): boolean {
  const target = resolveContainerTarget(driver, opened, driver.session?.bot?.currentWindow ?? null);
  if (!target) return true;
  const res = evaluateContainerCells(driver, target);
  if (!res.allowed) {
    purgeContainerCache(driver, target.dimension, target.pos, target.partnerPos);
    return false;
  }
  return true;
}

/**
 * Filters cached container memory records on read (`mc.observe({ what: 'containers' })`)
 * so newly-private or policy-denied containers never leak stale contents.
 */
export function isContainerMemoryRecordAllowed(
  driver: WindowPolicyDriverLike,
  record: { dimension?: string; canonicalPos?: Vec3Like; partnerPos?: Vec3Like | null; containerType?: string | number | null },
): boolean {
  const pos = floorPos(record.canonicalPos);
  if (!pos) return false;
  const dimension = record.dimension ?? driver.session?.bot?.game?.dimension ?? 'overworld';
  const livePartner = resolveChestPartnerPos(driver, driver._rawTerrain?.() ?? driver.terrain?.() ?? null, pos, dimension);
  const partnerPos = floorPos(record.partnerPos) ?? floorPos(livePartner);
  const blockName = typeof record.containerType === 'string' && record.containerType ? record.containerType : 'chest';
  const res = evaluateContainerCells(driver, { dimension, pos, partnerPos, blockName });
  if (!res.allowed) {
    purgeContainerCache(driver, dimension, pos, partnerPos);
    return false;
  }
  return true;
}
