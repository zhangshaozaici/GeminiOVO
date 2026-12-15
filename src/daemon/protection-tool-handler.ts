import {
  normalizePublicFacilityPurpose,
  type IntPoint3,
  type PrivateChestRule,
  type PublicFacilityRule,
  type WorldProtectionZone,
} from '../policy/index.js';
import { safeBodyDimension, safeBodyPos } from './body-accessors.js';
import type { OwnerProposalRecord } from './owner-proposals.js';
import { bad } from './receipt-projector.js';
import { asRecord, asString, type UnknownRecord } from './types.js';
import type { WorldScopeResolution } from './world-key.js';
import {
  buildProtectionZoneDraft,
  formatFacilityProposalRecap,
  formatPrivateChestProposalRecap,
  formatRelativeProtectionRecap,
  parseInGameHomeOrProtectionRequest,
  type BuildProtectionDraftInput,
  type ProtectionZoneDraft,
} from './world-protection-store.js';
import {
  activeWorldScope,
  collectPolicies,
  isContainerAccessDeniedInWorld,
  purgeLiveCachesAndRevokedWindow,
  resolveCanonicalOwnerKey,
  resolveLiveChestPartnerPos,
  resolveTargetOwner,
  toIntPoint3,
  type ProtectionHandlerContext,
} from './protection-scope-helpers.js';

export { isContainerAccessDeniedInWorld, type ProtectionHandlerContext };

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
  if (scope.verified && (privateChests.length > 0 || zones.length > 0)) {
    purgeLiveCachesAndRevokedWindow(ctx, scope.worldKey, { zones, facilities, privateChests });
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
    now: ctx.events.clock(),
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
  const op = asString(args.op) ?? 'list';
  const scope = activeWorldScope(ctx, profile, asString(args.world_key) ?? null, { allowExplicitOverride: op === 'list' });
  const liveDim = safeBodyDimension(ctx.getBody()) ?? 'overworld';
  const requestedDim = asString(args.dimension)?.trim() || null;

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
    const partnerPos = toIntPoint3(meta.partnerPos) ?? resolveLiveChestPartnerPos(ctx.getBody?.(), pos);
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
      now: ctx.events.clock(),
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
    const partnerPos = toIntPoint3(meta.partnerPos) ?? resolveLiveChestPartnerPos(ctx.getBody?.(), pos);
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
      now: ctx.events.clock(),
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
    const cancelled = ctx.ownerProposals.cancelPending(ownerRes.ownerKey, asString(args.reason) ?? 'cancelled', ctx.events.clock());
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
    now: ctx.events.clock(),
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
    // Do not swallow real owner directives (e.g. "别走了，来这边" / "别挖石头了") on subject mismatch or implicit duplicate.
    if (order === 'directive' && replyRes.outcome === 'blocked' && replyRes.reason === 'subject_mismatch') {
      return null;
    }
    if (order === 'directive' && replyRes.outcome === 'duplicate' && !/\bprop_\d+_[a-z0-9]+\b/i.test(text)) {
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
