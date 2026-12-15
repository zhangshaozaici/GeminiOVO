import { ContractError, ERROR_CODES as E } from '../contracts/index.js';
import type { IntPoint3, WorldProtectionZone, WorldProtectionZoneInput } from '../policy/index.js';
import { safeBodyDimension, safeBodyPos } from './body-accessors.js';
import type { EventLog } from './event-log.js';
import type { MemoryStore } from './memory-store.js';
import type { OwnerProposalManager, OwnerProposalRecord } from './owner-proposals.js';
import { bad } from './receipt-projector.js';
import {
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
}

interface PolicyWithWorldZones {
  setWorldScope?: (scope: { worldKey: string | null; verified?: boolean }) => void;
  setWorldProtectionZones?: (zones: readonly WorldProtectionZoneInput[]) => void;
}

function asWorldZonePolicy(raw: unknown): PolicyWithWorldZones | null {
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as PolicyWithWorldZones;
  return typeof rec.setWorldScope === 'function' && typeof rec.setWorldProtectionZones === 'function' ? rec : null;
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
  const body = ctx.getBody?.();
  const policies = new Set<PolicyWithWorldZones>();
  const bodyPolicy = asWorldZonePolicy(body?.blockPolicy);
  if (bodyPolicy) policies.add(bodyPolicy);
  const driverRec = asRecord(body?.driver);
  const driverPolicy = asWorldZonePolicy(driverRec?.blockPolicy);
  if (driverPolicy) policies.add(driverPolicy);
  const navPortPolicy = asWorldZonePolicy(asRecord(driverRec?.navigationPort)?.blockPolicy);
  if (navPortPolicy) policies.add(navPortPolicy);
  if (policies.size === 0) return scope;

  const zones: WorldProtectionZone[] =
    scope.verified && ctx.worldProtectionStore
      ? ctx.worldProtectionStore.listZones(scope.worldKey)
      : [];
  for (const policy of policies) {
    policy.setWorldScope?.({ worldKey: scope.verified ? scope.worldKey : null, verified: scope.verified });
    policy.setWorldProtectionZones?.(zones);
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
        pending: [],
      };
    }
    if (ctx.worldProtectionStore) {
      await ctx.worldProtectionStore.loadWorld(scope.worldKey);
      syncWorldProtectionPolicy(ctx, profile);
    }
    const zones = ctx.worldProtectionStore?.listZones(scope.worldKey, { dimension: requestedDim }) ?? [];
    const pending = ctx.ownerProposals?.listPending().filter((p) => p.worldKey === scope.worldKey) ?? [];
    return {
      worldKey: scope.worldKey,
      world_verified: true,
      dimension: requestedDim ?? liveDim,
      zones,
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
  if (proposal.kind !== 'protection_zone' || !ctx.worldProtectionStore) return;
  const rawZone = asRecord(asRecord(proposal.payload)?.zone);
  if (!rawZone) return;
  const { zone, persist } = ctx.worldProtectionStore.upsertZoneSync(proposal.worldKey, {
    ...rawZone,
    worldKey: proposal.worldKey,
    dimension: proposal.dimension,
    confirmedBy: proposal.ownerKey,
    confirmedAt: proposal.resolvedAt ?? Date.now(),
  });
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
}

export function handleOwnerProposalChat(
  ctx: ProtectionHandlerContext,
  msg: UnknownRecord,
): { handled: boolean; outcome: string; reason: string } | null {
  if (!ctx.ownerProposals) return null;
  const owners = ctx.getOwners?.();
  const ownerName = asString(msg.name) ?? null;
  const ownerKey = resolveCanonicalOwnerKey(owners, { name: ownerName, uuid: asString(msg.uuid) ?? null });
  if (!ownerKey) return null;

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
    if (replyRes.proposal.kind === 'protection_zone') {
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
    ctx.events.append('proposal_reply_rejected', {
      outcome: replyRes.outcome,
      reason: replyRes.reason,
      proposal_id: replyRes.proposal?.id ?? null,
      owner: ownerName,
    });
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
