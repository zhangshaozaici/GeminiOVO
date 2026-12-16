import { CONNECTION_STATES as C } from '../contracts/index.js';
import { resolveWorldKey, type MemoryStore } from './memory-store.js';
import type { SharedMemoryStore } from './shared-memory-store.js';
import type { SharedMemoryRecallController } from './chat/shared-memory-recall.js';
import { handleSharedMemoryCall } from './shared-memory-tool.js';
import { classifyOwnerOrder } from './chat/intent-classifier.js';
import { safeBodyDimension } from './body-accessors.js';
import { bad } from './receipt-projector.js';
import type { DaemonRuntimeView } from './daemon-host.js';
import type { OwnerProposalManager, OwnerProposalRecord } from './owner-proposals.js';
import type { ProjectManager } from './project-manager.js';
import type { SmeltWatchManager } from './smelt-watch.js';
import {
  activeWorldScope,
  handleMarkHomeProposal,
  handleProtectionMemoryAction,
  isContainerAccessDeniedInWorld,
} from './protection-tool-handler.js';

export { activeWorldScope };
import type { WorldProtectionStore } from './world-protection-store.js';
import {
  asNumber,
  asRecord,
  asString,
  getErrorMessage,
  type DaemonEventRecord,
  type OwnerRegistryLike,
  type ProfileMetaLike,
  type UnknownRecord,
} from './types.js';

export interface MemoryToolContext extends DaemonRuntimeView {
  getOwners?: () => OwnerRegistryLike | null | undefined;
  getProfile: () => string | null | undefined;
  getProfileMeta: (profile: string | null | undefined) => ProfileMetaLike | null | undefined;
  activeWorldKey?: (profile?: unknown, explicit?: string | null) => string;
  isClosed: () => boolean;
  isDisconnecting: () => boolean;
  getController: () => string | null;
  getProcessedAfter?: (client: string | null | undefined) => number;
  hasRepliedQuery?: (seq: number) => boolean;
  /** @deprecated Prefer `getProcessedAfter`; retained for backward compatibility with direct MemoryToolContext callers. */
  processedAfter?: Map<string, number>;
  /** @deprecated Prefer `hasRepliedQuery`; retained for backward compatibility with direct MemoryToolContext callers. */
  repliedQuerySeqs?: Set<number>;
  memoryStore: MemoryStore;
  sharedMemoryStore?: SharedMemoryStore;
  sharedMemoryRecall?: SharedMemoryRecallController;
  projectManager: ProjectManager;
  smeltWatch?: SmeltWatchManager;
  ownerProposals?: OwnerProposalManager;
  worldProtectionStore?: WorldProtectionStore;
  onOwnerActivity?: (ownerKey: string, ownerName: string | null) => void;
  onEnrouteProposalConfirmed?: (proposal: OwnerProposalRecord, ownerName: string | null) => void;
  syncProfileAnchorsAndPolicy: (profile: string) => void;
}

export function activeWorldKey(
  ctx: MemoryToolContext,
  profile: unknown = ctx.getProfile(),
  explicit: string | null = null,
): string {
  if (typeof explicit === 'string' && explicit.trim()) return explicit.trim();
  const prof = typeof profile === 'string' && profile.trim() ? profile.trim() : 'local';
  const meta = ctx.getProfileMeta(prof);
  const currentProf = ctx.getProfile();
  const useLiveSeed = !profile || prof === (currentProf ?? 'local');
  const worldSeedHex = useLiveSeed ? (ctx.getBody?.()?.getWorldFingerprint?.() ?? null) : null;
  return resolveWorldKey({
    profile: prof,
    host: meta?.host ?? '127.0.0.1',
    port: meta?.port ?? 'auto-lan',
    worldKey: meta?.worldKey ?? null,
    worldSeedHex,
  });
}

export function handleContainerObserved(ctx: MemoryToolContext, pkt: UnknownRecord = {}): void {
  if (ctx.isClosed() || ctx.isDisconnecting()) return;
  const obsEpoch = ctx.getEpoch();
  const obsProfile = ctx.getProfile();
  if (!obsProfile) return;
  if (pkt.epoch !== undefined && pkt.epoch !== obsEpoch) return;
  const pos = pkt.canonicalPos ?? pkt.pos;
  if (!pos) return;
  const worldKey = activeWorldKey(ctx);
  const protScope = activeWorldScope(ctx, obsProfile);
  if (protScope.ambiguous) return;
  const dimension = asString(pkt.dimension) ?? safeBodyDimension(ctx.getBody()) ?? 'overworld';
  const protLoadStatus = protScope.verified
    ? ctx.worldProtectionStore?.getWorldLoadStatus(protScope.worldKey).status
    : undefined;
  if (
    protLoadStatus !== 'unloaded' &&
    isContainerAccessDeniedInWorld(ctx, { profile: obsProfile, dimension, pos, partnerPos: pkt.partnerPos ?? null })
  ) {
    return;
  }
  const snapshotArgs = {
    worldKey,
    dimension,
    pos,
    partnerPos: pkt.partnerPos ?? null,
    title: asString(pkt.title) ?? null,
    containerType: asString(pkt.containerType) ?? null,
    slots: Array.isArray(pkt.slots) ? pkt.slots : [],
    updatedAt: asNumber(pkt.updatedAt) ?? Date.now(),
    stale: Boolean(pkt.stale),
  };
  Promise.all([
    ctx.memoryStore.loadWorld(worldKey),
    protScope.verified && ctx.worldProtectionStore
      ? ctx.worldProtectionStore.loadWorld(protScope.worldKey)
      : Promise.resolve([]),
  ])
    .then(() => {
      if (
        ctx.isClosed() ||
        ctx.isDisconnecting() ||
        ctx.getEpoch() !== obsEpoch ||
        ctx.getProfile() !== obsProfile ||
        activeWorldKey(ctx) !== worldKey
      ) {
        return;
      }
      if (isContainerAccessDeniedInWorld(ctx, { profile: obsProfile, dimension, pos, partnerPos: pkt.partnerPos ?? null })) return;
      ctx.memoryStore.syncContainerSnapshot(snapshotArgs);
    })
    .catch((err: unknown) => {
      console.error('[memory] container_observed persistence failed:', getErrorMessage(err));
    });
}

export function syncLiveContainersToMemory(
  ctx: MemoryToolContext,
  worldKey: string = activeWorldKey(ctx),
): void {
  if (ctx.isClosed() || ctx.isDisconnecting() || ctx.getState() !== C.READY) return;
  if (worldKey !== activeWorldKey(ctx)) return;
  const activeProfile = ctx.getProfile();
  const body = ctx.getBody();
  let records: unknown = null;
  try {
    if (typeof body?.queryContainerMemory === 'function') {
      records = body.queryContainerMemory({ radius: 1e6, includeStale: true });
    } else {
      const cm = body?.containerMemory ?? body?.driver?.containerMemory;
      if (!cm || typeof cm.query !== 'function') return;
      records = cm.query({ radius: 1e6, includeStale: true });
    }
    const fallbackDim = safeBodyDimension(body) ?? 'overworld';
    for (const rawRec of Array.isArray(records) ? records : []) {
      const rec = asRecord(rawRec);
      if (!rec) continue;
      const recDim = asString(rec.dimension) ?? fallbackDim;
      const recPos = rec.canonicalPos ?? rec.pos;
      const recPartner = rec.partnerPos ?? null;
      if (isContainerAccessDeniedInWorld(ctx, { profile: activeProfile, dimension: recDim, pos: recPos, partnerPos: recPartner })) {
        continue;
      }
      ctx.memoryStore.syncContainerSnapshot({
        worldKey,
        dimension: recDim,
        pos: recPos,
        partnerPos: recPartner,
        title: asString(rec.title) ?? null,
        containerType: asString(rec.containerType) ?? null,
        slots: Array.isArray(rec.slots) ? rec.slots : [],
        updatedAt: asNumber(rec.updatedAt),
        stale: Boolean(rec.stale),
      });
    }
  } catch (err: unknown) {
    console.error('[memory] live container sync failed:', getErrorMessage(err));
  }
}

export function hasPendingOwnerDirective(ctx: MemoryToolContext, clientAckSeq = 0): boolean {
  const controller = ctx.getController();
  const controllerAck =
    typeof ctx.getProcessedAfter === 'function'
      ? ctx.getProcessedAfter(controller)
      : controller
        ? (ctx.processedAfter?.get?.(controller) ?? 0)
        : 0;
  const ackSeq = Math.max(Number.isFinite(clientAckSeq) ? clientAckSeq : 0, controllerAck);
  const isReplied = (seq: number) =>
    typeof ctx.hasRepliedQuery === 'function' ? ctx.hasRepliedQuery(seq) : Boolean(ctx.repliedQuerySeqs?.has?.(seq));
  return ctx.events.rows.some(({ event }: { event: DaemonEventRecord }) => {
    if (event.type !== 'query' || event.seq <= ackSeq || isReplied(event.seq)) return false;
    const order = asString(event.owner_intent) ?? classifyOwnerOrder(asString(event.text) ?? '');
    return order === 'stop' || (order === 'directive' && event.local_answered !== true);
  });
}

export function checkProjectWait(ctx: MemoryToolContext, chatEvent: DaemonEventRecord | UnknownRecord | null = null): unknown {
  if (ctx.isClosed() || ctx.isDisconnecting()) return null;
  let snapshot = null;
  if (ctx.getState() === C.READY) {
    try {
      snapshot = ctx.getBody()?.snapshot?.() ?? null;
    } catch { /* ignore: body may be mid-disconnect while evaluating project wait */ }
  }
  ctx.smeltWatch?.evaluateDueWatches();
  return ctx.projectManager.evaluateWait({
    worldKey: activeWorldKey(ctx),
    snapshot,
    chatEvent,
    hasPendingOwnerDirective: hasPendingOwnerDirective(ctx),
  });
}

export async function handleMemoryCall(
  ctx: MemoryToolContext,
  args: UnknownRecord = {},
): Promise<unknown> {
  const startEpoch = typeof ctx.getEpoch === 'function' ? ctx.getEpoch() : 0;
  const currentProfile = ctx.getProfile();
  const profile =
    typeof args.profile === 'string' && args.profile.trim()
      ? args.profile.trim()
      : (currentProfile ?? 'local');
  const explicitWorldKey = asString(args.world_key) ?? null;
  const worldKey = activeWorldKey(ctx, profile, explicitWorldKey);
  const { action } = args;

  if (action === 'knowledge_search') {
    await ctx.memoryStore.loadCharacter(profile);
    const charMem = ctx.memoryStore.getCharacterSync(profile);
    const forgotten = new Set<string>(Array.isArray(charMem?.forgottenIds) ? (charMem.forgottenIds as string[]) : []);
    const limit = Math.max(1, Math.min(20, typeof args.limit === 'number' && Number.isSafeInteger(args.limit) ? args.limit : 5));
    const cleanQuery = String(args.query ?? '').trim().toLowerCase();
    const tagSet = Array.isArray(args.tags)
      ? new Set<string>(args.tags.map((t: unknown) => String(t ?? '').trim().toLowerCase()).filter(Boolean))
      : null;
    const lessonHits: Array<Record<string, unknown> & { id: string; score: number }> = [];
    for (const rawL of Array.isArray(charMem?.lessons) ? charMem.lessons : []) {
      const l = asRecord(rawL);
      const lId = asString(l?.id);
      if (!l || !lId || forgotten.has(lId)) continue;
      const textLower = String(l.text ?? '').toLowerCase();
      const tagsLower = Array.isArray(l.tags) ? l.tags.map((t: unknown) => String(t).toLowerCase()) : [];
      if (tagSet && tagSet.size > 0 && !tagsLower.some((t: string) => tagSet.has(t))) continue;
      let score = cleanQuery ? 0 : 1;
      if (cleanQuery) {
        if (lId.toLowerCase().includes(cleanQuery)) score += 12;
        if (textLower.includes(cleanQuery)) score += 10;
        if (tagsLower.some((t: string) => t.includes(cleanQuery))) score += 8;
      }
      if (score > 0) {
        lessonHits.push({
          id: lId,
          category: 'lesson',
          source: 'character_lesson',
          title: asString(l.kind) || 'lesson',
          summary: l.text,
          tips: [l.text],
          tags: Array.isArray(l.tags) ? [...l.tags] : [],
          score: score + 100,
        });
      }
    }
    lessonHits.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
    const category = asString(args.category)?.trim().toLowerCase() || null;
    const filtered = category
      ? lessonHits.filter((l) => String(l.category ?? '').toLowerCase() === category)
      : lessonHits;
    return {
      query: cleanQuery,
      category,
      total_cards: 0,
      matched: filtered.length,
      lessons_matched: filtered.length,
      results: filtered.slice(0, limit),
    };
  }

  if (action === 'world_get' || action === 'recall') {
    if (action === 'recall' && asString(args.scope) === 'shared') {
      return handleSharedMemoryCall(ctx, 'recall', args, profile);
    }
    const protScope = activeWorldScope(ctx, profile, explicitWorldKey);
    await Promise.all([
      ctx.memoryStore.load({ worldKey, profile }),
      protScope.verified && ctx.worldProtectionStore
        ? ctx.worldProtectionStore.loadWorld(protScope.worldKey)
        : Promise.resolve([]),
    ]);
    const bodyNow = ctx.getBody();
    const liveDimNow = safeBodyDimension(bodyNow);
    const stillSameActive =
      !explicitWorldKey &&
      ctx.getState() === C.READY &&
      !ctx.isClosed() &&
      !ctx.isDisconnecting() &&
      ctx.getEpoch() === startEpoch &&
      Boolean(currentProfile) &&
      ctx.getProfile() === currentProfile &&
      profile === currentProfile;

    if (action === 'world_get') {
      if (stillSameActive) syncLiveContainersToMemory(ctx, worldKey);
      const res = ctx.memoryStore.worldGet({
        worldKey,
        dimension: asString(args.dimension) ?? (stillSameActive ? liveDimNow : null),
      });
      if (Array.isArray(res.containers)) {
        res.containers = res.containers.filter((raw) => {
          const rec = asRecord(raw);
          if (!rec) return false;
          const dim = asString(rec.dimension) ?? (stillSameActive ? liveDimNow : null) ?? 'overworld';
          return !isContainerAccessDeniedInWorld(ctx, {
            profile,
            worldKey: explicitWorldKey,
            dimension: dim,
            pos: rec.pos,
            partnerPos: rec.partnerPos ?? null,
          });
        });
      }
      return res;
    }

    if (stillSameActive) syncLiveContainersToMemory(ctx, worldKey);
    const res = ctx.memoryStore.recall({
      worldKey,
      profile,
      scope: asString(args.scope) ?? 'all',
      query: asString(args.query) ?? '',
      kind: asString(args.kind) ?? null,
      dimension: asString(args.dimension) ?? null,
      limit: asNumber(args.limit) ?? 20,
    });
    const worldRec = asRecord(res.world);
    if (worldRec && Array.isArray(worldRec.containers)) {
      worldRec.containers = worldRec.containers.filter((raw) => {
        const rec = asRecord(raw);
        if (!rec) return false;
        const dim = asString(rec.dimension) ?? (stillSameActive ? liveDimNow : null) ?? 'overworld';
        return !isContainerAccessDeniedInWorld(ctx, {
          profile,
          worldKey: explicitWorldKey,
          dimension: dim,
          pos: rec.pos,
          partnerPos: rec.partnerPos ?? null,
        });
      });
    }
    return res;
  }

  await ctx.memoryStore.load({ worldKey, profile });
  const body = ctx.getBody();
  const liveDim = safeBodyDimension(body);
  const isReady = ctx.getState() === C.READY;
  if (action === 'remember') {
    if (asString(args.scope) === 'shared') {
      return handleSharedMemoryCall(ctx, 'remember', args, profile);
    }
    return ctx.memoryStore.remember({
      worldKey,
      profile,
      scope: asString(args.scope) ?? 'character',
      id: asString(args.id) ?? asString(args.key) ?? null,
      kind: asString(args.kind) ?? 'note',
      text: asString(args.text) ?? '',
      tags: Array.isArray(args.tags) ? args.tags.map(String) : [],
      dimension: asString(args.dimension) ?? liveDim,
      pos: args.pos ?? null,
      meta: asRecord(args.meta) ?? null,
    });
  }
  if (action === 'forget') {
    if (asString(args.scope) === 'shared') {
      return handleSharedMemoryCall(ctx, 'forget', args, profile);
    }
    return ctx.memoryStore.forget({
      worldKey,
      profile,
      id: asString(args.id) ?? asString(args.key) ?? '',
      scope: asString(args.scope) ?? 'all',
    });
  }
  if (action === 'mark_landmark') {
    const res = ctx.memoryStore.markLandmark({
      worldKey,
      id: asString(args.id) ?? asString(args.key),
      label: asString(args.label),
      kind: asString(args.kind) ?? 'landmark',
      pos: args.pos,
      dimension: asString(args.dimension) ?? liveDim ?? 'overworld',
      meta: asRecord(args.meta) ?? null,
    });
    if (args.kind === 'home' || args.id === 'home' || args.key === 'home') {
      if (currentProfile) ctx.syncProfileAnchorsAndPolicy(currentProfile);
      const protectionProposal = handleMarkHomeProposal(ctx, args);
      return { ...res, protection_proposal: protectionProposal };
    }
    return res;
  }
  if (action === 'protection') {
    return handleProtectionMemoryAction(ctx, args);
  }
  if (action === 'project_set') {
    return ctx.projectManager.setProject({
      worldKey,
      intent: asString(args.intent) ?? '',
      reason: asString(args.reason) ?? '',
      milestones: Array.isArray(args.milestones) ? args.milestones : undefined,
      clear: args.clear === true,
    });
  }
  if (action === 'project_status') {
    const snapshot = isReady ? (() => { try { return body?.snapshot?.() ?? null; } catch { return null; } })() : null;
    ctx.smeltWatch?.evaluateDueWatches();
    const watchView = ctx.smeltWatch?.listStatusWatches(worldKey) ?? { watches: [], omittedCompletedCount: 0 };
    const status = ctx.projectManager.getStatus({ worldKey, snapshot });
    return {
      ...status,
      ...(watchView.watches.length ? { smeltWatches: watchView.watches } : {}),
      ...(watchView.omittedCompletedCount > 0 ? { smeltWatchesOmitted: watchView.omittedCompletedCount } : {}),
    };
  }
  if (action === 'set_wait') {
    const snapshot = isReady ? (() => { try { return body?.snapshot?.() ?? null; } catch { return null; } })() : null;
    const updated = ctx.projectManager.setWait({
      worldKey,
      wait: asRecord(args.wait) ?? null,
      clear: args.clear === true,
      snapshot,
    });
    checkProjectWait(ctx);
    return updated;
  }
  if (action === 'commitments') {
    const op = asString(args.op) ?? 'list';
    if (op === 'list') {
      return { worldKey, commitments: ctx.memoryStore.listCommitments(worldKey, { player: asString(args.player) ?? null }) };
    }
    if (op === 'add') {
      return ctx.memoryStore.addCommitment(worldKey, {
        id: asString(args.id) ?? null,
        player: asString(args.player),
        role: asString(args.role) ?? 'owner',
        kind: asString(args.kind) ?? 'deliver',
        item: asString(args.item) ?? null,
        count: asNumber(args.count) ?? 1,
        note: asString(args.text) ?? asString(args.reason) ?? '',
        targetPos: args.pos ?? null,
        dimension: asString(args.dimension) ?? (args.pos ? (liveDim ?? 'overworld') : null),
        containerKey: asString(args.containerKey) ?? null,
      });
    }
    if (op === 'fulfill') {
      return ctx.memoryStore.fulfillCommitment(worldKey, asString(args.id) ?? '', args.evidence);
    }
    if (op === 'cancel') {
      return ctx.memoryStore.cancelCommitment(worldKey, asString(args.id) ?? '', asString(args.reason) ?? 'cancelled');
    }
    bad('Unknown commitments op.');
  }
  bad('Unknown memory action.');
}
