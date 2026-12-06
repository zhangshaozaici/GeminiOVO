import { CONNECTION_STATES as C, searchSurvivalKnowledge } from '../contracts/index.js';
import { resolveWorldKey, type MemoryStore } from './memory-store.js';
import { classifyOwnerOrder } from './chat/intent-classifier.js';
import { safeBodyDimension } from './body-accessors.js';
import { bad } from './receipt-projector.js';
import type { DaemonRuntimeView } from './daemon-host.js';
import type { ProjectManager } from './project-manager.js';

export interface MemoryToolContext extends DaemonRuntimeView {
  getProfile: () => string | null | undefined;
  getProfileMeta: (profile: string | null | undefined) => any;
  isClosed: () => boolean;
  isDisconnecting: () => boolean;
  getController: () => string | null;
  processedAfter: Map<string, number>;
  repliedQuerySeqs: Set<number>;
  memoryStore: MemoryStore;
  projectManager: ProjectManager;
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
  return resolveWorldKey({
    profile: prof,
    host: meta?.host ?? '127.0.0.1',
    port: meta?.port ?? 'auto-lan',
    worldKey: meta?.worldKey ?? null,
  });
}

export function handleContainerObserved(ctx: MemoryToolContext, pkt: Record<string, any> = {}): void {
  if (ctx.isClosed() || ctx.isDisconnecting()) return;
  if (pkt.epoch !== undefined && pkt.epoch !== ctx.getEpoch()) return;
  const pos = pkt.canonicalPos ?? pkt.pos;
  if (!pos) return;
  const worldKey = activeWorldKey(ctx);
  const dimension = pkt.dimension ?? safeBodyDimension(ctx.getBody()) ?? 'overworld';
  const snapshotArgs = {
    worldKey,
    dimension,
    pos,
    partnerPos: pkt.partnerPos ?? null,
    title: pkt.title ?? null,
    containerType: pkt.containerType ?? null,
    slots: Array.isArray(pkt.slots) ? pkt.slots : [],
    updatedAt: pkt.updatedAt ?? Date.now(),
    stale: Boolean(pkt.stale),
  };
  Promise.resolve(ctx.memoryStore.loadWorld(worldKey))
    .then(() => {
      if (ctx.isClosed()) return;
      ctx.memoryStore.syncContainerSnapshot(snapshotArgs);
    })
    .catch((err: unknown) => {
      console.error('[memory] container_observed persistence failed:', (err as Error)?.message ?? err);
    });
}

export function syncLiveContainersToMemory(
  ctx: MemoryToolContext,
  worldKey: string = activeWorldKey(ctx),
): void {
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
    for (const rec of Array.isArray(records) ? records : []) {
      ctx.memoryStore.syncContainerSnapshot({
        worldKey,
        dimension: rec.dimension ?? fallbackDim,
        pos: rec.canonicalPos ?? rec.pos,
        partnerPos: rec.partnerPos ?? null,
        title: rec.title ?? null,
        containerType: rec.containerType ?? null,
        slots: rec.slots ?? [],
        updatedAt: rec.updatedAt,
        stale: Boolean(rec.stale),
      });
    }
  } catch (err: unknown) {
    console.error('[memory] live container sync failed:', (err as Error)?.message ?? err);
  }
}

export function hasPendingOwnerDirective(ctx: MemoryToolContext, clientAckSeq = 0): boolean {
  const controller = ctx.getController();
  const controllerAck = controller ? (ctx.processedAfter?.get?.(controller) ?? 0) : 0;
  const ackSeq = Math.max(Number.isFinite(clientAckSeq) ? clientAckSeq : 0, controllerAck);
  return ctx.events.rows.some(({ event }: { event: any }) => {
    if (event.type !== 'query' || event.seq <= ackSeq || ctx.repliedQuerySeqs.has(event.seq)) return false;
    const order = event.owner_intent ?? classifyOwnerOrder(event.text);
    return order === 'stop' || (order === 'directive' && event.local_answered !== true);
  });
}

export function checkProjectWait(ctx: MemoryToolContext, chatEvent: any = null): any {
  if (ctx.isClosed() || ctx.isDisconnecting()) return null;
  let snapshot = null;
  if (ctx.getState() === C.READY) {
    try {
      snapshot = ctx.getBody()?.snapshot?.() ?? null;
    } catch {}
  }
  return ctx.projectManager.evaluateWait({
    worldKey: activeWorldKey(ctx),
    snapshot,
    chatEvent,
    hasPendingOwnerDirective: hasPendingOwnerDirective(ctx),
  });
}

export async function handleMemoryCall(
  ctx: MemoryToolContext,
  args: Record<string, any> = {},
): Promise<any> {
  const currentProfile = ctx.getProfile();
  const profile =
    typeof args.profile === 'string' && args.profile.trim()
      ? args.profile.trim()
      : (currentProfile ?? 'local');
  const worldKey = activeWorldKey(ctx, profile, args.world_key ?? null);
  const { action } = args;

  if (action === 'knowledge_search') {
    await ctx.memoryStore.loadCharacter(profile);
    const charMem = ctx.memoryStore.getCharacterSync(profile);
    const forgotten = new Set<string>(charMem?.forgottenIds ?? []);
    const limit = Math.max(1, Math.min(20, Number.isSafeInteger(args.limit) ? args.limit : 5));
    const cleanQuery = String(args.query ?? '').trim().toLowerCase();
    const tagSet = Array.isArray(args.tags)
      ? new Set<string>(args.tags.map((t: unknown) => String(t ?? '').trim().toLowerCase()).filter(Boolean))
      : null;
    const lessonHits: Array<Record<string, unknown> & { id: string; score: number }> = [];
    for (const l of Array.isArray(charMem?.lessons) ? charMem.lessons : []) {
      if (!l?.id || forgotten.has(l.id)) continue;
      const textLower = String(l.text ?? '').toLowerCase();
      const tagsLower = Array.isArray(l.tags) ? l.tags.map((t: unknown) => String(t).toLowerCase()) : [];
      if (tagSet && tagSet.size > 0 && !tagsLower.some((t: string) => tagSet.has(t))) continue;
      let score = cleanQuery ? 0 : 1;
      if (cleanQuery) {
        if (l.id.toLowerCase().includes(cleanQuery)) score += 12;
        if (textLower.includes(cleanQuery)) score += 10;
        if (tagsLower.some((t: string) => t.includes(cleanQuery))) score += 8;
      }
      if (score > 0) {
        lessonHits.push({
          id: l.id,
          category: 'lesson',
          source: 'character_lesson',
          title: l.kind || 'lesson',
          summary: l.text,
          tips: [l.text],
          tags: [...(l.tags ?? [])],
          score: score + 100,
        });
      }
    }
    lessonHits.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
    const base = searchSurvivalKnowledge({
      query: args.query ?? '',
      category: args.category ?? null,
      tags: args.tags ?? null,
      limit: 20,
    });
    const filteredCards = base.results.filter((c) => !forgotten.has(c.id));
    const merged = [...lessonHits, ...filteredCards].slice(0, limit);
    return {
      ...base,
      matched: lessonHits.length + filteredCards.length,
      lessons_matched: lessonHits.length,
      results: merged,
    };
  }

  await ctx.memoryStore.load({ worldKey, profile });
  const body = ctx.getBody();
  const liveDim = safeBodyDimension(body);
  const isReady = ctx.getState() === C.READY;

  if (action === 'world_get') {
    if (isReady) syncLiveContainersToMemory(ctx, worldKey);
    return ctx.memoryStore.worldGet({ worldKey, dimension: args.dimension ?? liveDim });
  }
  if (action === 'recall') {
    if (isReady) syncLiveContainersToMemory(ctx, worldKey);
    return ctx.memoryStore.recall({
      worldKey,
      profile,
      scope: args.scope ?? 'all',
      query: args.query ?? '',
      kind: args.kind ?? null,
      dimension: args.dimension ?? null,
      limit: args.limit ?? 20,
    });
  }
  if (action === 'remember') {
    return ctx.memoryStore.remember({
      worldKey,
      profile,
      scope: args.scope ?? 'character',
      id: args.id ?? args.key ?? null,
      kind: args.kind ?? 'note',
      text: args.text,
      tags: args.tags ?? [],
      dimension: args.dimension ?? liveDim,
      pos: args.pos ?? null,
      meta: args.meta ?? null,
    });
  }
  if (action === 'forget') {
    return ctx.memoryStore.forget({
      worldKey,
      profile,
      id: args.id ?? args.key,
      scope: args.scope ?? 'all',
    });
  }
  if (action === 'mark_landmark') {
    const res = ctx.memoryStore.markLandmark({
      worldKey,
      id: args.id ?? args.key,
      label: args.label,
      kind: args.kind ?? 'landmark',
      pos: args.pos,
      dimension: args.dimension ?? liveDim ?? 'overworld',
      meta: args.meta ?? null,
    });
    if (currentProfile && (args.kind === 'home' || args.id === 'home' || args.key === 'home')) {
      ctx.syncProfileAnchorsAndPolicy(currentProfile);
    }
    return res;
  }
  if (action === 'project_set') {
    return ctx.projectManager.setProject({
      worldKey,
      intent: args.intent ?? '',
      reason: args.reason ?? '',
      milestones: args.milestones,
      clear: args.clear === true,
    });
  }
  if (action === 'project_status') {
    const snapshot = isReady ? (() => { try { return body?.snapshot?.(); } catch { return null; } })() : null;
    return ctx.projectManager.getStatus({ worldKey, snapshot });
  }
  if (action === 'set_wait') {
    const snapshot = isReady ? (() => { try { return body?.snapshot?.(); } catch { return null; } })() : null;
    const updated = ctx.projectManager.setWait({
      worldKey,
      wait: args.wait ?? null,
      clear: args.clear === true,
      snapshot,
    });
    checkProjectWait(ctx);
    return updated;
  }
  if (action === 'commitments') {
    const op = args.op ?? 'list';
    if (op === 'list') {
      return { worldKey, commitments: ctx.memoryStore.listCommitments(worldKey, { player: args.player ?? null }) };
    }
    if (op === 'add') {
      return ctx.memoryStore.addCommitment(worldKey, {
        id: args.id ?? null,
        player: args.player,
        role: args.role ?? 'owner',
        kind: args.kind ?? 'deliver',
        item: args.item ?? null,
        count: args.count ?? 1,
        note: args.text ?? args.reason ?? '',
        targetPos: args.pos ?? null,
        dimension: args.dimension ?? (args.pos ? (liveDim ?? 'overworld') : null),
        containerKey: args.containerKey ?? null,
      });
    }
    if (op === 'fulfill') {
      return ctx.memoryStore.fulfillCommitment(worldKey, args.id, args.evidence);
    }
    if (op === 'cancel') {
      return ctx.memoryStore.cancelCommitment(worldKey, args.id, args.reason ?? 'cancelled');
    }
    bad('Unknown commitments op.');
  }
  bad('Unknown memory action.');
}
