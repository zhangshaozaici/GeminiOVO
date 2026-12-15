import { ContractError, ERROR_CODES as E } from '../contracts/index.js';
import {
  normalizePublicFacilityPurpose,
  ruleMatchesPositions,
  type IntPoint3,
  type PrivateChestRule,
  type PrivateChestRuleInput,
  type PublicFacilityRule,
  type PublicFacilityRuleInput,
  type WorldProtectionZone,
  type WorldProtectionZoneInput,
} from '../policy/index.js';
import { safeBodyDimension, safeBodyPos } from './body-accessors.js';
import type { EventLog } from './event-log.js';
import type { MemoryStore } from './memory-store.js';
import type { OwnerProposalManager, OwnerProposalRecord } from './owner-proposals.js';
import { bad } from './receipt-projector.js';
import {
  asNumber,
  asRecord,
  asString,
  type DaemonBodyPortLike,
  type OwnerRegistryLike,
  type ProfileMetaLike,
  type UnknownRecord,
} from './types.js';
import { resolveWorldScope, type WorldScopeResolution } from './world-key.js';
import {
  buildProtectionZoneDraft,
  formatFacilityProposalRecap,
  formatPrivateChestProposalRecap,
  formatRelativeProtectionRecap,
  parseInGameHomeOrProtectionRequest,
  type BuildProtectionDraftInput,
  type ProtectionZoneDraft,
  type WorldProtectionStore,
} from './world-protection-store.js';

export interface ProtectionHandlerContext {
  getBody: () => DaemonBodyPortLike;
  getProfile: () => string | null | undefined;
  getProfileMeta: (profile: string | null | undefined) => ProfileMetaLike | null | undefined;
  getOwners?: () => OwnerRegistryLike | null | undefined;
  getEpoch: () => number;
  events: EventLog;
  memoryStore: MemoryStore;
  ownerProposals?: OwnerProposalManager;
  worldProtectionStore?: WorldProtectionStore;
  onOwnerActivity?: (ownerKey: string, ownerName: string | null) => void;
  onEnrouteProposalConfirmed?: (proposal: OwnerProposalRecord, ownerName: string | null) => void;
}

interface PolicyWithWorldZones {
  setWorldScope?: (scope: { worldKey: string | null; verified?: boolean }) => void;
  setWorldProtectionZones?: (zones: readonly WorldProtectionZoneInput[]) => void;
  setPublicFacilities?: (facilities: readonly PublicFacilityRuleInput[]) => void;
  setPrivateChests?: (chests: readonly PrivateChestRuleInput[]) => void;
  isPrivateContainer?: (req: {
    worldKey?: string | null;
    dimension: unknown;
    pos: IntPoint3;
    partnerPos?: IntPoint3 | null;
  }) => PrivateChestRule | null;
}

function asWorldZonePolicy(raw: unknown): PolicyWithWorldZones | null {
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as PolicyWithWorldZones;
  return typeof rec.setWorldScope === 'function' && typeof rec.setWorldProtectionZones === 'function' ? rec : null;
}

function toIntPoint3(raw: unknown): IntPoint3 | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const x = asNumber(rec.x);
  const y = asNumber(rec.y);
  const z = asNumber(rec.z);
  if (x === undefined || y === undefined || z === undefined) return null;
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null;
  return { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) };
}

function collectPolicies(body: DaemonBodyPortLike | null | undefined): Set<PolicyWithWorldZones> {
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

function purgeLiveCachesAndRevokedWindow(
  ctx: ProtectionHandlerContext,
  worldKey: string,
  privateChests: readonly PrivateChestRule[],
): void {
  if (privateChests.length === 0) return;
  const body = ctx.getBody?.();
  const driverRec = asRecord(body?.driver);
  const epoch = ctx.getEpoch();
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
    for (const chest of privateChests) {
      invalidate({ epoch, dimension: chest.dimension, pos: chest.pos });
      if (chest.partnerPos) invalidate({ epoch, dimension: chest.dimension, pos: chest.partnerPos });
    }
  }
  ctx.memoryStore.purgeContainersMatching(worldKey, (rec) => {
    const pos = toIntPoint3(rec.pos);
    if (!pos) return false;
    const partnerPos = toIntPoint3(rec.partnerPos);
    return privateChests.some((c) => ruleMatchesPositions(c, worldKey, rec.dimension, pos, partnerPos));
  });
  // If an open container window matches any newly-designated private chest, close it safely right away.
  const sessionRec = asRecord(driverRec?.session);
  const botRec = asRecord(sessionRec?.bot);
  const currentWindow = botRec?.currentWindow;
  const lastOpened = asRecord(sessionRec?.lastOpenedContainer);
  const openedPos = toIntPoint3(lastOpened?.pos);
  if (currentWindow && openedPos) {
    const openedDim = asString(lastOpened?.dimension) ?? asString(asRecord(botRec?.game)?.dimension) ?? 'overworld';
    const openedPartner = toIntPoint3(lastOpened?.partnerPos);
    const revoked = privateChests.some((c) => ruleMatchesPositions(c, worldKey, openedDim, openedPos, openedPartner));
    if (revoked && typeof driverRec?.closeWindowSafely === 'function') {
      (driverRec.closeWindowSafely as (s: unknown, b: unknown, w: unknown) => boolean)(sessionRec, botRec, currentWindow);
      if (sessionRec) sessionRec.lastOpenedContainer = null;
    }
  }
}

export function isPrivateContainerInWorld(
  ctx: ProtectionHandlerContext,
  {
    worldKey,
    dimension,
    pos,
    partnerPos = null,
  }: { worldKey?: string | null; dimension: string; pos: unknown; partnerPos?: unknown },
): boolean {
  const cleanPos = toIntPoint3(pos);
  if (!cleanPos) return false;
  const cleanPartner = toIntPoint3(partnerPos);
  const scope = activeWorldScope(ctx, ctx.getProfile(), worldKey ?? null);
  const effectiveKey = scope.verified ? scope.worldKey : (worldKey ?? null);
  if (effectiveKey && ctx.worldProtectionStore) {
    const chests = ctx.worldProtectionStore.listPrivateChests(effectiveKey, { dimension });
    if (chests.some((c) => ruleMatchesPositions(c, effectiveKey, dimension, cleanPos, cleanPartner))) {
      return true;
    }
  }
  const policies = collectPolicies(ctx.getBody?.());
  for (const policy of policies) {
    if (policy.isPrivateContainer?.({ worldKey: effectiveKey ?? undefined, dimension, pos: cleanPos, partnerPos: cleanPartner })) {
      return true;
    }
  }
  return false;
}

function resolveCanonicalOwnerKey(
  owners: OwnerRegistryLike | null | undefined,
  actor: { name?: string | null; uuid?: string | null },
): string | null {
  if (!owners) return null;
  if (typeof owners.resolveOwnerKey === 'function') {
    return owners.resolveOwnerKey(actor);
  }
  if (owners.isOwner?.(actor) && actor.name) {
    return `name:${actor.name.trim().toLowerCase()}`;
  }
  return null;
}

function resolveTargetOwner(
  owners: OwnerRegistryLike | null | undefined,
  explicitPlayer: string | null,
): { ok: true; ownerKey: string; ownerName: string | null } | { ok: false; needsClarification: boolean; reason: string; message: string } {
  if (!owners) {
    throw new ContractError(E.POLICY_DENIED, 'No owner registry available for protection proposals.');
  }
  if (explicitPlayer) {
    const key = resolveCanonicalOwnerKey(owners, { name: explicitPlayer });
    if (!key) {
      throw new ContractError(E.POLICY_DENIED, `Player "${explicitPlayer}" is not a bound owner.`);
    }
    return { ok: true, ownerKey: key, ownerName: explicitPlayer };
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

function activeWorldScope(
  ctx: ProtectionHandlerContext,
  profile: unknown = ctx.getProfile(),
  explicit: string | null = null,
): WorldScopeResolution {
  if (typeof explicit === 'string' && explicit.trim()) {
    return { worldKey: explicit.trim(), verified: true, reason: 'explicit' };
  }
  const prof = typeof profile === 'string' && profile.trim() ? profile.trim() : 'local';
  const meta = ctx.getProfileMeta(prof);
  const currentProf = ctx.getProfile();
  const useLiveSeed = !profile || prof === (currentProf ?? 'local');
  const worldSeedHex = useLiveSeed ? (ctx.getBody?.()?.getWorldFingerprint?.() ?? null) : null;
  return resolveWorldScope({
    profile: prof,
    host: meta?.host ?? '127.0.0.1',
    port: meta?.port ?? 'auto-lan',
    worldKey: meta?.worldKey ?? null,
    worldSeedHex,
  });
}

export function syncWorldProtectionPolicy(
  ctx: ProtectionHandlerContext,
  profile: unknown = ctx.getProfile(),
): WorldScopeResolution {
  const scope = activeWorldScope(ctx, profile);
  const policies = collectPolicies(ctx.getBody?.());
  const zones: WorldProtectionZone[] =
    scope.verified && ctx.worldProtectionStore
      ? ctx.worldProtectionStore.listZones(scope.worldKey)
      : [];
  const facilities: PublicFacilityRule[] =
    scope.verified && ctx.worldProtectionStore
      ? ctx.worldProtectionStore.listFacilities(scope.worldKey)
      : [];
  const privateChests: PrivateChestRule[] =
    scope.verified && ctx.worldProtectionStore
      ? ctx.worldProtectionStore.listPrivateChests(scope.worldKey)
      : [];
  for (const policy of policies) {
    policy.setWorldScope?.({ worldKey: scope.verified ? scope.worldKey : null, verified: scope.verified });
    policy.setWorldProtectionZones?.(zones);
    policy.setPublicFacilities?.(facilities);
    policy.setPrivateChests?.(privateChests);
  }
  if (scope.verified && privateChests.length > 0) {
    purgeLiveCachesAndRevokedWindow(ctx, scope.worldKey, privateChests);
  }
  return scope;
}

function extractDraftInput(
  ctx: ProtectionHandlerContext,
  args: UnknownRecord,
  scope: WorldScopeResolution,
  dimension: string,
): BuildProtectionDraftInput {
  const meta = asRecord(args.meta) ?? {};
  const nested = asRecord(meta.protection) ?? meta;
  const rawCenter = nested.center ?? args.pos ?? null;
  let fallbackCenter: unknown = rawCenter;
  if (!fallbackCenter && !nested.cornerA && !nested.cornerB && !nested.min && !nested.max) {
    const home = ctx.memoryStore.getHome(scope.worldKey, { dimension });
    if (home) fallbackCenter = { x: Math.floor(home.x), y: Math.floor(home.y), z: Math.floor(home.z) };
  }
  return {
    id: asString(args.id) ?? asString(args.key) ?? asString(nested.id),
    label: asString(args.label) ?? asString(nested.label) ?? '家',
    dimension,
    center: fallbackCenter,
    cornerA: nested.cornerA,
    cornerB: nested.cornerB,
    min: nested.min,
    max: nested.max,
    radius: nested.radius,
    horizontalRadius: nested.horizontalRadius,
    radiusX: nested.radiusX,
    radiusZ: nested.radiusZ,
    down: nested.down,
    up: nested.up,
    minY: nested.minY,
    maxY: nested.maxY,
    facilities: nested.facilities,
    ambiguousTarget: nested.ambiguousTarget === true,
  };
}

function createPendingZoneProposal(
  ctx: ProtectionHandlerContext,
  {
    ownerKey,
    ownerName,
    scope,
    draft,
  }: { ownerKey: string; ownerName: string | null; scope: WorldScopeResolution; draft: ProtectionZoneDraft },
): UnknownRecord {
  const recap = formatRelativeProtectionRecap(draft);
  const { proposal, superseded } = ctx.ownerProposals!.propose({
    ownerKey,
    ownerName,
    worldKey: scope.worldKey,
    worldVerified: scope.verified,
    dimension: draft.dimension,
    epoch: ctx.getEpoch(),
    kind: 'protection_zone',
    subject: `保护区:${draft.label}`,
    summary: recap,
    payload: {
      zone: {
        id: draft.id,
        worldKey: scope.worldKey,
        dimension: draft.dimension,
        label: draft.label,
        min: draft.min,
        max: draft.max,
        center: draft.center,
      },
      ...(draft.facilityRules.length > 0 ? { facilities: draft.facilityRules } : {}),
    },
  });
  ctx.events.append('proposal_created', {
    proposal_id: proposal.id,
    kind: proposal.kind,
    subject: proposal.subject,
    recap,
    world_key: scope.worldKey,
    dimension: draft.dimension,
    owner: ownerName,
    ...(superseded ? { superseded_proposal_id: superseded.id } : {}),
  });
  return {
    status: 'pending',
    proposal_id: proposal.id,
    recap,
    world_key: scope.worldKey,
    dimension: draft.dimension,
    owner_key: ownerKey,
    ...(superseded ? { superseded_proposal_id: superseded.id } : {}),
  };
}

export function handleMarkHomeProposal(ctx: ProtectionHandlerContext, args: UnknownRecord): UnknownRecord {
  if (!ctx.ownerProposals) {
    return { status: 'needs_clarification', reason: 'missing_height', missing: ['height'], message: '请补充保护区边界与高度。' };
  }
  const profile = asString(args.profile)?.trim() || ctx.getProfile() || 'local';
  const scope = activeWorldScope(ctx, profile, asString(args.world_key) ?? null);
  const dimension = asString(args.dimension) ?? safeBodyDimension(ctx.getBody()) ?? 'overworld';
  if (!scope.verified) {
    return {
      status: 'blocked',
      reason: 'world_unverified',
      message: '当前存档归属未确认，记录家址不会套用或激活保护规则。',
    };
  }
  const draftRes = buildProtectionZoneDraft(extractDraftInput(ctx, args, scope, dimension));
  if (!draftRes.ok) {
    return {
      status: 'needs_clarification',
      reason: draftRes.reason,
      missing: draftRes.missing,
      message: draftRes.message,
    };
  }
  const ownerRes = resolveTargetOwner(ctx.getOwners?.(), asString(args.player)?.trim() || null);
  if (!ownerRes.ok) {
    return { status: 'needs_clarification', reason: ownerRes.reason, message: ownerRes.message };
  }
  return createPendingZoneProposal(ctx, {
    ownerKey: ownerRes.ownerKey,
    ownerName: ownerRes.ownerName,
    scope,
    draft: draftRes.draft,
  });
}

export async function handleProtectionMemoryAction(ctx: ProtectionHandlerContext, args: UnknownRecord): Promise<UnknownRecord> {
  const profile = asString(args.profile)?.trim() || ctx.getProfile() || 'local';
  const scope = activeWorldScope(ctx, profile, asString(args.world_key) ?? null);
  const liveDim = safeBodyDimension(ctx.getBody()) ?? 'overworld';
  const requestedDim = asString(args.dimension)?.trim() || null;
  const op = asString(args.op) ?? 'list';

  if (op === 'list') {
    if (!scope.verified) {
      return {
        worldKey: scope.worldKey,
        world_verified: false,
        dimension: requestedDim ?? liveDim,
        zones: [],
        facilities: [],
        privateChests: [],
        pending: [],
      };
    }
    if (ctx.worldProtectionStore) {
      await ctx.worldProtectionStore.loadWorld(scope.worldKey);
      syncWorldProtectionPolicy(ctx, profile);
    }
    const zones = ctx.worldProtectionStore?.listZones(scope.worldKey, { dimension: requestedDim }) ?? [];
    const facilities = ctx.worldProtectionStore?.listFacilities(scope.worldKey, { dimension: requestedDim }) ?? [];
    const privateChests = ctx.worldProtectionStore?.listPrivateChests(scope.worldKey, { dimension: requestedDim }) ?? [];
    const pending = ctx.ownerProposals?.listPending().filter((p) => p.worldKey === scope.worldKey) ?? [];
    return {
      worldKey: scope.worldKey,
      world_verified: true,
      dimension: requestedDim ?? liveDim,
      zones,
      facilities,
      privateChests,
      pending,
    };
  }

  if (op === 'pending') {
    return {
      worldKey: scope.worldKey,
      world_verified: scope.verified,
      pending: ctx.ownerProposals?.listPending() ?? [],
    };
  }

  if (op === 'propose') {
    if (!ctx.ownerProposals) bad('Proposal manager is unavailable.');
    if (!scope.verified) {
      return {
        status: 'blocked',
        reason: 'world_unverified',
        message: '当前存档归属未确认，不能套用或激活世界保护区。',
      };
    }
    const ownerRes = resolveTargetOwner(ctx.getOwners?.(), asString(args.player)?.trim() || null);
    if (!ownerRes.ok) {
      return { status: 'needs_clarification', reason: ownerRes.reason, message: ownerRes.message };
    }
    const draftRes = buildProtectionZoneDraft(extractDraftInput(ctx, args, scope, requestedDim ?? liveDim));
    if (!draftRes.ok) {
      return {
        status: 'needs_clarification',
        reason: draftRes.reason,
        missing: draftRes.missing,
        message: draftRes.message,
      };
    }
    return createPendingZoneProposal(ctx, {
      ownerKey: ownerRes.ownerKey,
      ownerName: ownerRes.ownerName,
      scope,
      draft: draftRes.draft,
    });
  }

  if (op === 'propose_facility') {
    if (!ctx.ownerProposals) bad('Proposal manager is unavailable.');
    if (!scope.verified) {
      return {
        status: 'blocked',
        reason: 'world_unverified',
        message: '当前存档归属未确认，不能套用或激活公用设施许可。',
      };
    }
    const ownerRes = resolveTargetOwner(ctx.getOwners?.(), asString(args.player)?.trim() || null);
    if (!ownerRes.ok) {
      return { status: 'needs_clarification', reason: ownerRes.reason, message: ownerRes.message };
    }
    const meta = asRecord(args.meta) ?? {};
    const pos = toIntPoint3(args.pos ?? meta.pos);
    const partnerPos = toIntPoint3(meta.partnerPos);
    const purpose = normalizePublicFacilityPurpose(args.kind ?? meta.purpose ?? meta.kind);
    if (!pos || !purpose) {
      return {
        status: 'needs_clarification',
        reason: !pos ? 'missing_pos' : 'invalid_purpose',
        message: '公用设施提议需要明确的整数坐标和用途（如 furnace/storage/dropoff/craft）。',
      };
    }
    const dim = requestedDim ?? liveDim;
    const label = asString(args.label)?.trim() || asString(meta.label)?.trim() || purpose;
    const id = asString(args.id)?.trim() || asString(args.key)?.trim() || `fac_${dim}_${pos.x}_${pos.y}_${pos.z}`;
    const recap = formatFacilityProposalRecap(label, purpose);
    const { proposal, superseded } = ctx.ownerProposals.propose({
      ownerKey: ownerRes.ownerKey,
      ownerName: ownerRes.ownerName,
      worldKey: scope.worldKey,
      worldVerified: scope.verified,
      dimension: dim,
      epoch: ctx.getEpoch(),
      kind: 'facility',
      subject: `公用设施:${label}`,
      summary: recap,
      payload: {
        facility: {
          id,
          worldKey: scope.worldKey,
          dimension: dim,
          label,
          pos,
          ...(partnerPos ? { partnerPos } : {}),
          purpose,
          ...(asString(meta.blockName)?.trim() ? { blockName: asString(meta.blockName)!.trim() } : {}),
        },
      },
    });
    ctx.events.append('proposal_created', {
      proposal_id: proposal.id,
      kind: proposal.kind,
      subject: proposal.subject,
      recap,
      world_key: scope.worldKey,
      dimension: dim,
      owner: ownerRes.ownerName,
      ...(superseded ? { superseded_proposal_id: superseded.id } : {}),
    });
    return {
      status: 'pending',
      proposal_id: proposal.id,
      recap,
      world_key: scope.worldKey,
      dimension: dim,
      owner_key: ownerRes.ownerKey,
      ...(superseded ? { superseded_proposal_id: superseded.id } : {}),
    };
  }

  if (op === 'propose_private_chest') {
    if (!ctx.ownerProposals) bad('Proposal manager is unavailable.');
    if (!scope.verified) {
      return {
        status: 'blocked',
        reason: 'world_unverified',
        message: '当前存档归属未确认，不能激活私人箱子规则。',
      };
    }
    const ownerRes = resolveTargetOwner(ctx.getOwners?.(), asString(args.player)?.trim() || null);
    if (!ownerRes.ok) {
      return { status: 'needs_clarification', reason: ownerRes.reason, message: ownerRes.message };
    }
    const meta = asRecord(args.meta) ?? {};
    const pos = toIntPoint3(args.pos ?? meta.pos);
    const partnerPos = toIntPoint3(meta.partnerPos);
    if (!pos) {
      return {
        status: 'needs_clarification',
        reason: 'missing_pos',
        message: '私人箱子提议需要明确的整数方块坐标。',
      };
    }
    const dim = requestedDim ?? liveDim;
    const label = asString(args.label)?.trim() || asString(meta.label)?.trim() || '私人箱子';
    const id = asString(args.id)?.trim() || asString(args.key)?.trim() || `priv_${dim}_${pos.x}_${pos.y}_${pos.z}`;
    const recap = formatPrivateChestProposalRecap(label, Boolean(partnerPos));
    const { proposal, superseded } = ctx.ownerProposals.propose({
      ownerKey: ownerRes.ownerKey,
      ownerName: ownerRes.ownerName,
      worldKey: scope.worldKey,
      worldVerified: scope.verified,
      dimension: dim,
      epoch: ctx.getEpoch(),
      kind: 'private_chest',
      subject: `私人箱子:${label}`,
      summary: recap,
      payload: {
        privateChest: {
          id,
          worldKey: scope.worldKey,
          dimension: dim,
          label,
          pos,
          ...(partnerPos ? { partnerPos } : {}),
        },
      },
    });
    ctx.events.append('proposal_created', {
      proposal_id: proposal.id,
      kind: proposal.kind,
      subject: proposal.subject,
      recap,
      world_key: scope.worldKey,
      dimension: dim,
      owner: ownerRes.ownerName,
      ...(superseded ? { superseded_proposal_id: superseded.id } : {}),
    });
    return {
      status: 'pending',
      proposal_id: proposal.id,
      recap,
      world_key: scope.worldKey,
      dimension: dim,
      owner_key: ownerRes.ownerKey,
      ...(superseded ? { superseded_proposal_id: superseded.id } : {}),
    };
  }

  if (op === 'cancel') {
    if (!ctx.ownerProposals) bad('Proposal manager is unavailable.');
    const ownerRes = resolveTargetOwner(ctx.getOwners?.(), asString(args.player)?.trim() || null);
    if (!ownerRes.ok) {
      return { status: 'needs_clarification', reason: ownerRes.reason, message: ownerRes.message };
    }
    const cancelled = ctx.ownerProposals.cancelPending(ownerRes.ownerKey, asString(args.reason) ?? 'cancelled');
    return { status: cancelled ? 'cancelled' : 'none', proposal_id: cancelled?.id ?? null };
  }

  bad('Unknown protection op.');
}

function activateConfirmedProposal(
  ctx: ProtectionHandlerContext,
  proposal: OwnerProposalRecord,
  ownerName: string | null,
): void {
  if (!ctx.worldProtectionStore) return;
  const payload = asRecord(proposal.payload);
  const confirmedAt = proposal.resolvedAt ?? Date.now();
  if (proposal.kind === 'protection_zone') {
    const rawZone = asRecord(payload?.zone);
    if (!rawZone) return;
    const { zone, persist } = ctx.worldProtectionStore.upsertZoneSync(proposal.worldKey, {
      ...rawZone,
      worldKey: proposal.worldKey,
      dimension: proposal.dimension,
      confirmedBy: proposal.ownerKey,
      confirmedAt,
    });
    const rawFacilities = Array.isArray(payload?.facilities) ? payload.facilities : [];
    for (const rawFac of rawFacilities) {
      const facRec = asRecord(rawFac);
      if (!facRec) continue;
      const { persist: facPersist } = ctx.worldProtectionStore.upsertFacilitySync(proposal.worldKey, {
        ...facRec,
        worldKey: proposal.worldKey,
        dimension: asString(facRec.dimension) ?? proposal.dimension,
        zoneId: zone.id,
        confirmedBy: proposal.ownerKey,
        confirmedAt,
      });
      facPersist.catch(() => { /* persistence errors are surfaced on flush */ });
    }
    syncWorldProtectionPolicy(ctx);
    persist.catch(() => { /* persistence errors are surfaced on flush */ });
    ctx.events.append('proposal_resolved', {
      outcome: 'confirmed',
      reason: 'owner_confirmed',
      proposal_id: proposal.id,
      kind: proposal.kind,
      zone_id: zone.id,
      world_key: proposal.worldKey,
      dimension: proposal.dimension,
      owner: ownerName,
    });
    return;
  }
  if (proposal.kind === 'facility') {
    const rawFac = asRecord(payload?.facility);
    if (!rawFac) return;
    const { facility, persist } = ctx.worldProtectionStore.upsertFacilitySync(proposal.worldKey, {
      ...rawFac,
      worldKey: proposal.worldKey,
      dimension: proposal.dimension,
      confirmedBy: proposal.ownerKey,
      confirmedAt,
    });
    syncWorldProtectionPolicy(ctx);
    persist.catch(() => { /* persistence errors are surfaced on flush */ });
    ctx.events.append('proposal_resolved', {
      outcome: 'confirmed',
      reason: 'owner_confirmed',
      proposal_id: proposal.id,
      kind: proposal.kind,
      facility_id: facility.id,
      world_key: proposal.worldKey,
      dimension: proposal.dimension,
      owner: ownerName,
    });
    return;
  }
  if (proposal.kind === 'private_chest') {
    const rawChest = asRecord(payload?.privateChest);
    if (!rawChest) return;
    const { chest, persist } = ctx.worldProtectionStore.upsertPrivateChestSync(proposal.worldKey, {
      ...rawChest,
      worldKey: proposal.worldKey,
      dimension: proposal.dimension,
      confirmedBy: proposal.ownerKey,
      confirmedAt,
    });
    syncWorldProtectionPolicy(ctx);
    persist.catch(() => { /* persistence errors are surfaced on flush */ });
    ctx.events.append('proposal_resolved', {
      outcome: 'confirmed',
      reason: 'owner_confirmed',
      proposal_id: proposal.id,
      kind: proposal.kind,
      private_chest_id: chest.id,
      world_key: proposal.worldKey,
      dimension: proposal.dimension,
      owner: ownerName,
    });
  }
}

export function handleOwnerProposalChat(
  ctx: ProtectionHandlerContext,
  msg: UnknownRecord,
  order: 'stop' | 'directive' | null = null,
): { handled: boolean; outcome: string; reason: string } | null {
  if (!ctx.ownerProposals) return null;
  const owners = ctx.getOwners?.();
  const ownerName = asString(msg.name) ?? null;
  const ownerKey = resolveCanonicalOwnerKey(owners, { name: ownerName, uuid: asString(msg.uuid) ?? null });
  if (!ownerKey) return null;
  ctx.onOwnerActivity?.(ownerKey, ownerName);

  const text = asString(msg.text) ?? '';
  const scope = activeWorldScope(ctx);
  const replyRes = ctx.ownerProposals.handleReply({
    ownerKey,
    text,
    worldKey: scope.worldKey,
    worldVerified: scope.verified,
    epoch: ctx.getEpoch(),
  });

  if (replyRes.outcome === 'confirmed' && replyRes.proposal) {
    if (
      replyRes.proposal.kind === 'protection_zone' ||
      replyRes.proposal.kind === 'facility' ||
      replyRes.proposal.kind === 'private_chest'
    ) {
      activateConfirmedProposal(ctx, replyRes.proposal, ownerName);
    } else {
      ctx.events.append('proposal_resolved', {
        outcome: 'confirmed',
        reason: replyRes.reason,
        proposal_id: replyRes.proposal.id,
        kind: replyRes.proposal.kind,
        world_key: replyRes.proposal.worldKey,
        dimension: replyRes.proposal.dimension,
        owner: ownerName,
      });
      if (replyRes.proposal.kind === 'enroute_opportunity' || replyRes.proposal.kind === 'detour') {
        ctx.onEnrouteProposalConfirmed?.(replyRes.proposal, ownerName);
      }
    }
    return { handled: true, outcome: 'confirmed', reason: replyRes.reason };
  }

  if (replyRes.outcome === 'rejected' && replyRes.proposal) {
    ctx.events.append('proposal_resolved', {
      outcome: 'rejected',
      reason: replyRes.reason,
      proposal_id: replyRes.proposal.id,
      kind: replyRes.proposal.kind,
      world_key: replyRes.proposal.worldKey,
      dimension: replyRes.proposal.dimension,
      owner: ownerName,
    });
    return { handled: true, outcome: 'rejected', reason: replyRes.reason };
  }

  if (replyRes.outcome === 'duplicate' || (replyRes.outcome === 'blocked' && replyRes.reason !== 'no_pending_for_owner')) {
    // Do not swallow real owner directives (e.g. "别走了，来这边") that merely failed subject match on an active proposal.
    if (replyRes.outcome === 'blocked' && replyRes.reason === 'subject_mismatch' && order === 'directive') {
      return null;
    }
    ctx.events.append('proposal_reply_rejected', {
      outcome: replyRes.outcome,
      reason: replyRes.reason,
      proposal_id: replyRes.proposal?.id ?? null,
      owner: ownerName,
    });
    if (
      replyRes.outcome === 'blocked' &&
      (replyRes.reason === 'ambiguous_after_supersede' || replyRes.reason === 'ambiguous_multi_subject')
    ) {
      const activeSubj = replyRes.proposal?.subject ?? '当前提议';
      const prevSubj = replyRes.proposal?.supersedesSubject ?? '上一项提议';
      ctx.events.append('proposal_clarification', {
        reason: replyRes.reason,
        proposal_id: replyRes.proposal?.id ?? null,
        active_subject: activeSubj,
        superseded_subject: prevSubj,
        message: `当前同时涉及“${prevSubj}”和“${activeSubj}”，请明确说明要确认哪一件。`,
        owner: ownerName,
      });
    }
    return { handled: true, outcome: replyRes.outcome, reason: replyRes.reason };
  }

  // Check for in-game owner chat requesting home mark / protection boundary proposal
  const bodyPos = safeBodyPos(ctx.getBody());
  const fallbackCenter: IntPoint3 | null = bodyPos
    ? { x: Math.floor(bodyPos.x), y: Math.floor(bodyPos.y), z: Math.floor(bodyPos.z) }
    : null;
  const dimension = safeBodyDimension(ctx.getBody()) ?? 'overworld';
  const req = parseInGameHomeOrProtectionRequest(text, { fallbackCenter, dimension });
  if (!req) return null;

  if (!scope.verified) {
    ctx.events.append('proposal_clarification', {
      reason: 'world_unverified',
      message: '当前存档归属未确认，不能套用或激活保护规则。',
      owner: ownerName,
    });
    return { handled: true, outcome: 'blocked', reason: 'world_unverified' };
  }
  const draftRes = buildProtectionZoneDraft(req);
  if (!draftRes.ok) {
    ctx.events.append('proposal_clarification', {
      reason: draftRes.reason,
      missing: draftRes.missing,
      message: draftRes.message,
      owner: ownerName,
    });
    return { handled: true, outcome: 'needs_clarification', reason: draftRes.reason };
  }
  createPendingZoneProposal(ctx, { ownerKey, ownerName, scope, draft: draftRes.draft });
  return { handled: true, outcome: 'pending', reason: 'proposal_created' };
}
