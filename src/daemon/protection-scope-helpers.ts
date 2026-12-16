import { ContractError, ERROR_CODES as E } from '../contracts/index.js';
import {
  publicFacilityMatchesUse,
  resolveDoubleChestPartnerFromProps,
  ruleMatchesPositions,
  worldZoneContains,
  type IntPoint3,
  type PrivateChestRule,
  type PrivateChestRuleInput,
  type PublicFacilityRule,
  type PublicFacilityRuleInput,
  type WorldProtectionZone,
  type WorldProtectionZoneInput,
} from '../policy/index.js';
import { safeBodyDimension } from './body-accessors.js';
import type { EventLog } from './event-log.js';
import type { MemoryStore } from './memory-store.js';
import type { OwnerProposalManager, OwnerProposalRecord } from './owner-proposals.js';
import {
  asNumber,
  asRecord,
  asString,
  type DaemonBodyPortLike,
  type OwnerRegistryLike,
  type ProfileMetaLike,
  type UnknownRecord,
} from './types.js';
import { resolveWorldIdentity, type KnownWorldSignature } from './world-identity.js';
import type { WorldScopeResolution } from './world-key.js';
import type { WorldProtectionStore } from './world-protection-store.js';

export interface ProtectionHandlerContext {
  getBody: () => DaemonBodyPortLike;
  getProfile: () => string | null | undefined;
  getProfileMeta: (profile: string | null | undefined) => ProfileMetaLike | null | undefined;
  getOwners?: () => OwnerRegistryLike | null | undefined;
  getEpoch: () => number;
  getState?: () => string;
  isClosed?: () => boolean;
  isDisconnecting?: () => boolean;
  activeWorldKey?: (profile?: unknown, explicit?: string | null) => string;
  events: EventLog;
  memoryStore: MemoryStore;
  sharedMemoryStore?: { listKnownWorldsSync?: () => ReadonlyArray<KnownWorldSignature> } | null;
  ownerProposals?: OwnerProposalManager;
  worldProtectionStore?: WorldProtectionStore;
  onOwnerActivity?: (ownerKey: string, ownerName: string | null) => void;
  onEnrouteProposalConfirmed?: (proposal: OwnerProposalRecord, ownerName: string | null) => void;
}

export interface PolicyWithWorldZones {
  setProtectionState?: (state: { state: 'ready' | 'loading' | 'error' | 'ambiguous'; reason?: string | null }) => void;
  setWorldScope?: (scope: { worldKey: string | null; verified?: boolean }) => void;
  setWorldProtectionZones?: (zones: readonly WorldProtectionZoneInput[]) => void;
  setPublicFacilities?: (facilities: readonly PublicFacilityRuleInput[]) => void;
  setPrivateChests?: (chests: readonly PrivateChestRuleInput[]) => void;
  setWorldProtectionSnapshot?: (snapshot: {
    worldKey: string | null;
    verified?: boolean;
    state: 'ready' | 'loading' | 'error' | 'ambiguous';
    reason?: string | null;
    zones?: readonly WorldProtectionZoneInput[];
    facilities?: readonly PublicFacilityRuleInput[];
    privateChests?: readonly PrivateChestRuleInput[];
  }) => void;
  isPrivateContainer?: (req: {
    worldKey?: string | null;
    dimension: unknown;
    pos: IntPoint3;
    partnerPos?: IntPoint3 | null;
  }) => PrivateChestRule | null;
  checkContainerAccess?: (req: {
    worldProfile?: string;
    worldKey?: string | null;
    dimension: unknown;
    pos: IntPoint3;
    partnerPos?: IntPoint3 | null;
    blockName?: string | null;
    purpose?: 'storage' | null;
  }) => { allowed?: boolean };
}

function asWorldZonePolicy(raw: unknown): PolicyWithWorldZones | null {
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as PolicyWithWorldZones;
  return typeof rec.setWorldScope === 'function' && typeof rec.setWorldProtectionZones === 'function' ? rec : null;
}

export function toIntPoint3(raw: unknown): IntPoint3 | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const x = asNumber(rec.x);
  const y = asNumber(rec.y);
  const z = asNumber(rec.z);
  if (x === undefined || y === undefined || z === undefined) return null;
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null;
  return { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) };
}

export function collectPolicies(body: DaemonBodyPortLike | null | undefined): Set<PolicyWithWorldZones> {
  const policies = new Set<PolicyWithWorldZones>();
  const bodyPolicy = asWorldZonePolicy(body?.blockPolicy);
  if (bodyPolicy) policies.add(bodyPolicy);
  const driverRec = asRecord(body?.driver);
  const driverPolicy = asWorldZonePolicy(driverRec?.blockPolicy);
  if (driverPolicy) policies.add(driverPolicy);
  const navPolicy = asWorldZonePolicy(asRecord(driverRec?.navigationPort)?.blockPolicy);
  if (navPolicy) policies.add(navPolicy);
  return policies;
}

export function resolveLiveChestPartnerPos(body: DaemonBodyPortLike | null | undefined, pos: IntPoint3 | null): IntPoint3 | null {
  if (!body || !pos) return null;
  const bodyRec = asRecord(body);
  const driverRec = asRecord(body.driver);
  const raw = typeof driverRec?.rawBlock === 'function' ? asRecord((driverRec.rawBlock as (p: IntPoint3) => unknown)(pos)) : null;
  const terrainObj = typeof bodyRec?.terrain === 'function' ? asRecord((bodyRec.terrain as () => unknown)()) : null;
  const tCell = typeof terrainObj?.at === 'function' ? asRecord((terrainObj.at as (p: IntPoint3) => unknown)(pos)) : null;
  const obs = typeof bodyRec?.observedBlock === 'function' ? asRecord((bodyRec.observedBlock as (p: IntPoint3) => unknown)(pos)) : null;
  const name = asString(raw?.name) ?? asString(tCell?.name) ?? asString(obs?.name) ?? null;
  const props =
    asRecord(typeof raw?.getProperties === 'function' ? (raw.getProperties as () => unknown)() : raw?.properties) ??
    asRecord(tCell?.properties) ??
    asRecord(obs?.properties) ??
    null;
  return resolveDoubleChestPartnerFromProps(name, props, pos);
}

function rulesDenyContainer(
  worldKey: string,
  dimension: string,
  pos: IntPoint3,
  partnerPos: IntPoint3 | null,
  { zones, facilities, privateChests }: {
    zones: readonly WorldProtectionZone[];
    facilities: readonly PublicFacilityRule[];
    privateChests: readonly PrivateChestRule[];
  },
  blockName = 'chest',
): boolean {
  if (privateChests.some((c) => ruleMatchesPositions(c, worldKey, dimension, pos, partnerPos))) return true;
  const inZone = zones.some((z) =>
    worldZoneContains(z, worldKey, dimension, pos) || (partnerPos ? worldZoneContains(z, worldKey, dimension, partnerPos) : false),
  );
  if (!inZone) return false;
  const hasPublicStorage = facilities.some(
    (f) => ruleMatchesPositions(f, worldKey, dimension, pos, partnerPos) && publicFacilityMatchesUse(f, { blockName, actionKind: 'container', purpose: 'storage' }),
  );
  return !hasPublicStorage;
}

export function purgeLiveCachesAndRevokedWindow(
  ctx: ProtectionHandlerContext,
  worldKey: string,
  rules: { zones: readonly WorldProtectionZone[]; facilities: readonly PublicFacilityRule[]; privateChests: readonly PrivateChestRule[] },
  memoryWorldKey: string | null = null,
): void {
  if (rules.privateChests.length === 0 && rules.zones.length === 0) return;
  const body = ctx.getBody?.();
  const driverRec = asRecord(body?.driver);
  const epoch = ctx.getEpoch();
  const fallbackDim = safeBodyDimension(body) ?? 'overworld';
  const cms = new Set<UnknownRecord>();
  const bodyCm = asRecord(body?.containerMemory);
  if (bodyCm) cms.add(bodyCm);
  const driverCm = asRecord(driverRec?.containerMemory);
  if (driverCm) cms.add(driverCm);
  for (const cm of cms) {
    const invalidate = typeof cm.invalidatePos === 'function'
      ? (cm.invalidatePos as (arg: UnknownRecord) => unknown).bind(cm)
      : null;
    if (!invalidate) continue;
    for (const chest of rules.privateChests) {
      invalidate({ epoch, dimension: chest.dimension, pos: chest.pos });
      if (chest.partnerPos) invalidate({ epoch, dimension: chest.dimension, pos: chest.partnerPos });
    }
    if (rules.zones.length > 0 && typeof cm.query === 'function') {
      const cached = (cm.query as (arg: UnknownRecord) => unknown)({ radius: 1e6, includeStale: true });
      for (const rawRec of Array.isArray(cached) ? cached : []) {
        const rec = asRecord(rawRec);
        const pos = toIntPoint3(rec?.canonicalPos ?? rec?.pos);
        if (!pos) continue;
        const dim = asString(rec?.dimension) ?? fallbackDim;
        const partnerPos = toIntPoint3(rec?.partnerPos) ?? resolveLiveChestPartnerPos(body, pos);
        if (rulesDenyContainer(worldKey, dim, pos, partnerPos, rules)) {
          invalidate({ epoch, dimension: dim, pos });
          if (partnerPos) invalidate({ epoch, dimension: dim, pos: partnerPos });
        }
      }
    }
  }
  const purgeMemoryKeys = new Set<string>([worldKey]);
  if (memoryWorldKey && memoryWorldKey.trim()) purgeMemoryKeys.add(memoryWorldKey.trim());
  for (const mKey of purgeMemoryKeys) {
    ctx.memoryStore.purgeContainersMatching(mKey, (rec) => {
      const pos = toIntPoint3(rec.pos);
      if (!pos) return false;
      const partnerPos = toIntPoint3(rec.partnerPos) ?? resolveLiveChestPartnerPos(body, pos);
      return rulesDenyContainer(worldKey, rec.dimension, pos, partnerPos, rules);
    });
  }
  const sessionRec = asRecord(driverRec?.session);
  const botRec = asRecord(sessionRec?.bot);
  const currentWindow = botRec?.currentWindow;
  if (currentWindow) {
    const lastOpened = asRecord(sessionRec?.lastOpenedContainer);
    const openedPos = toIntPoint3(lastOpened?.pos);
    let revoked = false;
    if (openedPos) {
      const openedDim = asString(lastOpened?.dimension) ?? asString(asRecord(botRec?.game)?.dimension) ?? fallbackDim;
      const openedPartner = toIntPoint3(lastOpened?.partnerPos) ?? resolveLiveChestPartnerPos(body, openedPos);
      const openedBlock = asString(lastOpened?.block) ?? 'chest';
      revoked = rulesDenyContainer(worldKey, openedDim, openedPos, openedPartner, rules, openedBlock);
    } else {
      revoked = true;
    }
    if (revoked && typeof driverRec?.closeWindowSafely === 'function') {
      const closed = Boolean((driverRec.closeWindowSafely as (s: unknown, b: unknown, w: unknown) => boolean)(sessionRec, botRec, currentWindow));
      if (sessionRec && closed && !botRec?.currentWindow) sessionRec.lastOpenedContainer = null;
    }
  }
}

export function isContainerAccessDeniedInWorld(
  ctx: ProtectionHandlerContext,
  {
    worldKey,
    profile,
    dimension,
    pos,
    partnerPos = null,
    blockName = 'chest',
  }: { worldKey?: string | null; profile?: unknown; dimension: string; pos: unknown; partnerPos?: unknown; blockName?: string | null },
): boolean {
  const cleanPos = toIntPoint3(pos);
  if (!cleanPos) return false;
  const currentProfile = ctx.getProfile?.() ?? null;
  const requestedProfile = typeof profile === 'string' && profile.trim() ? profile.trim() : (currentProfile ?? 'local');
  const cleanExplicitKey = typeof worldKey === 'string' && worldKey.trim() ? worldKey.trim() : null;
  const isActiveTarget =
    !cleanExplicitKey &&
    Boolean(currentProfile) &&
    requestedProfile === currentProfile;
  const liveBody = isActiveTarget ? ctx.getBody?.() : null;
  const cleanPartner = toIntPoint3(partnerPos) ?? resolveLiveChestPartnerPos(liveBody, cleanPos);
  const scope = activeWorldScope(ctx, requestedProfile, cleanExplicitKey);
  if (scope.ambiguous) return true;
  if (!scope.verified && !isActiveTarget) return true;
  const effectiveKey = scope.worldKey;
  const cleanBlock = blockName ?? 'chest';
  if (scope.verified && ctx.worldProtectionStore) {
    const loadStatus = ctx.worldProtectionStore.getWorldLoadStatus(effectiveKey);
    if (loadStatus.status !== 'loaded') return true;
    const zones = ctx.worldProtectionStore.listZones(effectiveKey, { dimension });
    const facilities = ctx.worldProtectionStore.listFacilities(effectiveKey, { dimension });
    const privateChests = ctx.worldProtectionStore.listPrivateChests(effectiveKey, { dimension });
    if (rulesDenyContainer(effectiveKey, dimension, cleanPos, cleanPartner, { zones, facilities, privateChests }, cleanBlock)) {
      return true;
    }
  }
  if (isActiveTarget) {
    const policyWorldKey = scope.verified ? effectiveKey : null;
    const policies = collectPolicies(liveBody);
    for (const policy of policies) {
      if (policy.isPrivateContainer?.({ worldKey: policyWorldKey, dimension, pos: cleanPos, partnerPos: cleanPartner })) {
        return true;
      }
      if (typeof policy.checkContainerAccess === 'function') {
        const verdict = policy.checkContainerAccess({
          worldProfile: requestedProfile,
          worldKey: policyWorldKey,
          dimension,
          pos: cleanPos,
          partnerPos: cleanPartner,
          blockName: cleanBlock,
          purpose: 'storage',
        });
        if (verdict && verdict.allowed === false) return true;
      }
    }
  }
  return false;
}

function resolveOwnerStatus(
  owners: OwnerRegistryLike | null | undefined,
  actor: { name?: string | null; uuid?: string | null },
): { status: 'resolved'; ownerKey: string } | { status: 'ambiguous' } | { status: 'unknown' } {
  if (!owners) return { status: 'unknown' };
  if (typeof owners.resolveOwnerIdentity === 'function') {
    const res = owners.resolveOwnerIdentity(actor);
    if (res.status === 'resolved' && res.owner?.ownerKey) {
      return { status: 'resolved', ownerKey: res.owner.ownerKey };
    }
    if (res.status === 'ambiguous') return { status: 'ambiguous' };
    return { status: 'unknown' };
  }
  if (typeof owners.resolveOwnerKey === 'function') {
    const k = owners.resolveOwnerKey(actor);
    return k ? { status: 'resolved', ownerKey: k } : { status: 'unknown' };
  }
  if (owners.isOwner?.(actor) && actor.name) {
    return { status: 'resolved', ownerKey: `name:${actor.name.trim().toLowerCase()}` };
  }
  return { status: 'unknown' };
}

export function resolveCanonicalOwnerKey(
  owners: OwnerRegistryLike | null | undefined,
  actor: { name?: string | null; uuid?: string | null },
): string | null {
  const res = resolveOwnerStatus(owners, actor);
  return res.status === 'resolved' ? res.ownerKey : null;
}

export function resolveTargetOwner(
  owners: OwnerRegistryLike | null | undefined,
  explicitPlayer: string | null,
): { ok: true; ownerKey: string; ownerName: string | null } | { ok: false; needsClarification: boolean; reason: string; message: string } {
  if (!owners) {
    throw new ContractError(E.POLICY_DENIED, 'No owner registry available for protection proposals.');
  }
  if (explicitPlayer) {
    const resolved = resolveOwnerStatus(owners, { name: explicitPlayer });
    if (resolved.status === 'ambiguous') {
      return {
        ok: false,
        needsClarification: true,
        reason: 'ambiguous_owner',
        message: `存在多位同名绑定主人“${explicitPlayer}”，请明确身份后再提交提议。`,
      };
    }
    if (resolved.status !== 'resolved') {
      throw new ContractError(E.POLICY_DENIED, `Player "${explicitPlayer}" is not a bound owner.`);
    }
    return { ok: true, ownerKey: resolved.ownerKey, ownerName: explicitPlayer };
  }
  const bound = typeof owners.listOwners === 'function' ? owners.listOwners() : [];
  if (bound.length === 0) {
    throw new ContractError(E.POLICY_DENIED, 'No bound owners configured for this profile.');
  }
  if (bound.length > 1) {
    return {
      ok: false,
      needsClarification: true,
      reason: 'ambiguous_owner',
      message: '当前绑定了多位主人，请指定该保护区提议归属哪位主人。',
    };
  }
  const sole = asRecord(bound[0]);
  const name = asString(sole?.name) ?? null;
  const uuid = asString(sole?.uuid) ?? null;
  const key = resolveCanonicalOwnerKey(owners, { name, uuid });
  if (!key) {
    throw new ContractError(E.POLICY_DENIED, 'Bound owner identity could not be resolved.');
  }
  return { ok: true, ownerKey: key, ownerName: name };
}

export function activeWorldScope(
  ctx: ProtectionHandlerContext,
  profile: unknown = ctx.getProfile(),
  explicit: string | null = null,
  { allowExplicitOverride = false }: { allowExplicitOverride?: boolean } = {},
): WorldScopeResolution {
  const prof = typeof profile === 'string' && profile.trim() ? profile.trim() : 'local';
  const meta = ctx.getProfileMeta(prof);
  const currentProf = ctx.getProfile();
  const useLiveSeed = !profile || prof === (currentProf ?? 'local');
  const body = useLiveSeed ? ctx.getBody?.() : null;
  const liveIdentity = body?.getWorldIdentity?.() ?? null;
  const worldSeedHex = liveIdentity?.hashedSeed ?? body?.getWorldFingerprint?.() ?? null;
  const cleanExplicit = typeof explicit === 'string' && explicit.trim() ? explicit.trim() : null;
  const configuredKey = typeof meta?.worldKey === 'string' && meta.worldKey.trim() ? meta.worldKey.trim() : null;
  const knownWorlds = ctx.sharedMemoryStore?.listKnownWorldsSync?.() ?? [];

  if (cleanExplicit && allowExplicitOverride) {
    return { worldKey: cleanExplicit, verified: true, reason: 'explicit' };
  }
  const id = resolveWorldIdentity({
    profile: prof,
    host: meta?.host ?? '127.0.0.1',
    port: meta?.port ?? 'auto-lan',
    explicitWorldKey: configuredKey,
    worldSeedHex,
    lanMotd: liveIdentity?.lanMotd ?? null,
    spawnPos: liveIdentity?.spawnPos ?? null,
    levelId: liveIdentity?.levelId ?? null,
    ambiguous: liveIdentity?.ambiguous === true,
    knownWorlds,
  });
  const resolvedKey = id.confidence === 'explicit'
    ? id.legacyWorldKey
    : id.confidence === 'verified' && id.scopeKey
      ? id.scopeKey
      : id.legacyWorldKey;
  const verified = id.confidence === 'explicit' || id.confidence === 'verified';
  const ambiguous = id.confidence === 'ambiguous';
  if (cleanExplicit && (!verified || cleanExplicit !== resolvedKey)) {
    return { worldKey: resolvedKey, verified: false, reason: 'unverified_loopback', ambiguous };
  }
  return {
    worldKey: resolvedKey,
    verified,
    reason: id.confidence === 'explicit' ? 'explicit' : verified ? 'seed' : 'unverified_loopback',
    ambiguous,
  };
}
