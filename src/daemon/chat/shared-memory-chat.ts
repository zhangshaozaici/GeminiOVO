import { isValidPoint } from '../../contracts/index.js';
import { safeBodyDimension } from '../body-accessors.js';
import {
  resolveScopedOwner,
  resolveScopedWorld,
  worldSignatureFromIdentity,
  type SharedMemoryToolContext,
} from '../shared-memory-tool.js';
import {
  assessPublicChatSafety,
  collectPresentBoundOwners,
  formatPublicSafeRecallText,
  listOtherBoundOwnerNames,
  type SharedMemoryRecallController,
} from './shared-memory-recall.js';
import { asRecord, asString, type OwnerRegistryLike, type Point3, type UnknownRecord } from '../types.js';

const REMEMBER_ZH_RE = /^(?:(?:请|麻烦|拜托|你|帮我|给我)\s*)*(?:记住|记一下|记下来|记着)[：:，,\s]*(.+)$/;
const REMEMBER_EN_RE = /^(?:please\s+)?remember(?:\s+that)?[:,\s]+(.+)$/i;
const RECALL_ZH_RE = /(?:还记得|你记得|记不记得|有没有记|记得.+[吗么呢?？])/;
const RECALL_EN_RE = /(?:do you remember|remember when|what did i tell you|recall\b)/i;
const SELF_FORGOT_ZH_RE = /^我(?:刚才|刚刚|好像|似乎|不小心|居然|竟然|又)?(?:忘记|忘掉|忘了)/;
const FORGET_ZH_DIRECT_RE =
  /^(?:(?:请|麻烦|拜托|你|帮我|给我)\s*)*(?:忘掉|忘记|删掉|删除|清除|别再记(?:得)?|不要再记(?:得)?|不要记得|别记得|别再提(?:起)?)[：:，,\s]*(.+)$/;
const FORGET_ZH_BA_RE =
  /^(?:(?:请|麻烦|拜托|你|帮我|给我)\s*)*把\s*(.+?)\s*(?:忘掉|忘记|删掉|删除|清除)(?:吧|了|掉)?[。！!？?]*$/;
const FORGET_EN_RE =
  /^(?:please\s+)?(?:forget(?:\s+about)?|delete\s+(?:the\s+)?memory(?:\s+of|\s+about)?|remove\s+(?:the\s+)?memory(?:\s+of|\s+about)?)[:,\s]+(.+)$/i;
const EXPLICIT_ID_PREFIX_RE = /^(?:id|编号|记录\s*id)\s*[：:=]?\s*([a-z0-9_-]{2,64})$/i;
const GIFT_OFFER_ZH_RE = /^(?:我)?(?:给你)?(?:丢|扔|放|送)了/;
const GIFT_OFFER_EN_RE = /^(?:i\s+)?(?:dropped|threw|gave)(?:\s+you)?\s+/i;

export interface SharedMemoryChatContext extends SharedMemoryToolContext {
  sharedMemoryRecall?: SharedMemoryRecallController;
}

export type OwnerMemoryIntent =
  | { kind: 'remember'; content: string }
  | { kind: 'recall'; query: string }
  | { kind: 'forget'; target: string; explicitId: string | null }
  | null;

function extractRecallQuery(text: string): string {
  const cleaned = text
    .replace(/(?:请问|你|咱们|我们|以前|之前|还记得|记得|记不记得|有没有记|说过|提过|吗|么|呢|呀|啊|[？?！!。，,])+/g, ' ')
    .replace(/\b(?:do you remember|remember when|what did i tell you|recall|about|where|the|our|we|that)\b/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned || text.trim();
}

function extractForgetTarget(rawTarget: string): { target: string; explicitId: string | null } {
  const stripped = rawTarget
    .replace(/[。！!？?]+$/g, '')
    .replace(/(?:吧|呀|啊|哦|呢)$/g, '')
    .trim();
  const idMatch = EXPLICIT_ID_PREFIX_RE.exec(stripped);
  if (idMatch && idMatch[1]) {
    return { target: idMatch[1].trim(), explicitId: idMatch[1].trim() };
  }
  const cleaned = stripped
    .replace(/^(?:关于|有关|那条|这条|那件|这件|那个|这个|记录|记忆|回忆)\s*/g, '')
    .replace(/^(?:关于|有关)\s*/g, '')
    .replace(/(?:的那条|的这条|的那件|的这件|那件事|这件事|那条|这条|的记忆|的回忆|的记录|的事|记忆|回忆|记录)+$/g, '')
    .replace(/\b(?:the\s+memory\s+of|the\s+memory\s+about|memory\s+of|memory\s+about)\b/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  return { target: cleaned || stripped, explicitId: null };
}

function parseOwnerSharedMemoryIntent(text: string): OwnerMemoryIntent {
  const clean = text.trim();
  if (!clean) return null;

  if (!SELF_FORGOT_ZH_RE.test(clean)) {
    const zhBa = FORGET_ZH_BA_RE.exec(clean);
    if (zhBa && zhBa[1]?.trim()) {
      const parsed = extractForgetTarget(zhBa[1]);
      if (parsed.target) return { kind: 'forget', ...parsed };
    }
    const zhForget = FORGET_ZH_DIRECT_RE.exec(clean);
    if (zhForget && zhForget[1]?.trim()) {
      const parsed = extractForgetTarget(zhForget[1]);
      if (parsed.target) return { kind: 'forget', ...parsed };
    }
    const enForget = FORGET_EN_RE.exec(clean);
    if (enForget && enForget[1]?.trim()) {
      const parsed = extractForgetTarget(enForget[1]);
      if (parsed.target) return { kind: 'forget', ...parsed };
    }
  }

  const zhRem = REMEMBER_ZH_RE.exec(clean);
  if (zhRem && zhRem[1]?.trim()) {
    return { kind: 'remember', content: zhRem[1].trim() };
  }
  const enRem = REMEMBER_EN_RE.exec(clean);
  if (enRem && enRem[1]?.trim()) {
    return { kind: 'remember', content: enRem[1].trim() };
  }
  if (RECALL_ZH_RE.test(clean) || RECALL_EN_RE.test(clean)) {
    return { kind: 'recall', query: extractRecallQuery(clean) };
  }
  return null;
}

function safeCurrentPos(ctx: SharedMemoryToolContext): Point3 | null {
  try {
    const snap = asRecord(ctx.getBody?.()?.snapshot?.());
    const rawPos = asRecord(snap?.pos ?? snap?.position);
    if (!rawPos) return null;
    const x = typeof rawPos.x === 'number' && Number.isFinite(rawPos.x) ? Math.floor(rawPos.x) : null;
    const y = typeof rawPos.y === 'number' && Number.isFinite(rawPos.y) ? Math.floor(rawPos.y) : null;
    const z = typeof rawPos.z === 'number' && Number.isFinite(rawPos.z) ? Math.floor(rawPos.z) : null;
    return x !== null && y !== null && z !== null ? { x, y, z } : null;
  } catch {
    /* ignore snapshot failure during chat handling */
    return null;
  }
}

export function handleProactiveLocationEvent(
  evt: UnknownRecord | null | undefined,
  memoryCtx: SharedMemoryChatContext,
): void {
  const recall = memoryCtx.sharedMemoryRecall;
  if (!recall || !evt) return;
  const type = asString(evt.type) ?? '';
  const hasPos = isValidPoint(evt.pos);
  if (!hasPos && type !== 'location' && type !== 'biome' && type !== 'revisit') return;
  recall.evaluateProactiveRecall({
    trigger: 'location',
    pos: hasPos ? (evt.pos as Point3) : safeCurrentPos(memoryCtx),
    dimension: asString(evt.dimension) ?? safeBodyDimension(memoryCtx.getBody?.()),
    speak: false,
  });
}

/**
 * Handles manual remember, forget & recall intents from a verified locally bound owner's chat message,
 * and evaluates casual topic-based proactive recall when appropriate.
 * Manual recall bypasses proactive 30-min cooldown while still filtering sensitive items for public chat.
 */
export function handleOwnerSharedMemoryMessage({
  msg,
  owners,
  memoryCtx,
  order = null,
}: {
  msg: UnknownRecord;
  owners: OwnerRegistryLike;
  memoryCtx: SharedMemoryChatContext;
  order?: 'stop' | 'directive' | null;
}): UnknownRecord | null {
  const store = memoryCtx.sharedMemoryStore;
  if (!store) return null;

  const text = asString(msg.text) ?? '';
  const intent = parseOwnerSharedMemoryIntent(text);
  if (!intent) {
    if (!order && memoryCtx.sharedMemoryRecall && text.trim() && !GIFT_OFFER_ZH_RE.test(text.trim()) && !GIFT_OFFER_EN_RE.test(text.trim())) {
      memoryCtx.sharedMemoryRecall.evaluateProactiveRecall({
        trigger: 'topic',
        query: text,
        ownerName: asString(msg.name) ?? null,
        ownerUuid: asString(msg.uuid) ?? null,
        speak: false,
      });
    }
    return null;
  }

  const knownWorlds = store.listKnownWorldsSync();
  const world = resolveScopedWorld(memoryCtx, { knownWorlds });
  if ((world.confidence !== 'explicit' && world.confidence !== 'verified') || !world.scopeKey) {
    const refused = {
      status: 'refused',
      reason: world.reason ?? 'unknown_world_identity',
      message: world.message ?? '当前存档归属不明确，已暂停共同记忆读写。',
    };
    return intent.kind === 'recall'
      ? { memory_recall: { ...refused, snippets: [] } }
      : { memory_action: refused };
  }

  const ownerRes = resolveScopedOwner(owners, {
    player: asString(msg.name) ?? null,
    uuid: asString(msg.uuid) ?? null,
  });
  if (!ownerRes.ok) {
    const refused = { status: 'refused', reason: ownerRes.reason, message: ownerRes.message };
    return intent.kind === 'recall'
      ? { memory_recall: { ...refused, snippets: [] } }
      : { memory_action: refused };
  }

  const pos = safeCurrentPos(memoryCtx);
  const dimension = safeBodyDimension(memoryCtx.getBody?.());

  if (intent.kind === 'forget') {
    const forgot = store.forgetScopedSync({
      worldScopeKey: world.scopeKey,
      ownerKey: ownerRes.owner.ownerKey,
      id: intent.explicitId,
      query: intent.explicitId ? null : intent.target,
    });
    return {
      memory_action: {
        ...forgot,
        world_scope_key: world.scopeKey,
        owner_key: ownerRes.owner.ownerKey,
      },
    };
  }

  if (intent.kind === 'remember') {
    // Chat text alone has zero verified co-participation proof -> strictly `owner_told`.
    const saved = store.saveManualSync({
      worldScopeKey: world.scopeKey,
      ownerKey: ownerRes.owner.ownerKey,
      ownerName: ownerRes.owner.name,
      kind: 'owner_chat_note',
      text: intent.content,
      dimension,
      pos,
      evidence: null,
    });
    if (!saved.ok) {
      return {
        memory_action: {
          status: 'skipped',
          reason: saved.reason,
          id: saved.id,
          world_scope_key: world.scopeKey,
          owner_key: ownerRes.owner.ownerKey,
        },
      };
    }
    const sig = worldSignatureFromIdentity(world);
    if (sig) store.recordWorldSignatureSync(sig);
    return {
      memory_action: {
        status: 'saved',
        id: saved.entry.id,
        lane: saved.entry.lane,
        source: saved.entry.source,
        recall_prefix: saved.snippet.recall_prefix,
        world_scope_key: world.scopeKey,
        owner_key: ownerRes.owner.ownerKey,
      },
    };
  }

  const presentOwners = collectPresentBoundOwners(memoryCtx.getBody?.(), owners);
  if (presentOwners.length > 1 || (presentOwners.length === 1 && presentOwners[0].ownerKey !== ownerRes.owner.ownerKey)) {
    return {
      memory_recall: {
        status: 'refused',
        reason: 'multi_owner_ambiguous',
        message: '当前有多位主人在场，为避免公开聊天串人已暂停回忆回复。',
        manual_inquiry: true,
        bypassed_proactive_cooldown: true,
        snippets: [],
      },
    };
  }

  // Manual owner inquiry is NOT blocked by proactive 30-min cooldown or same-session dedup,
  // while still filtering out sensitive items before surfacing for public Minecraft chat.
  // For specific topic questions, omit `pos` so unrelated nearby memories cannot OR-match at tScore=0.
  const isLocationReferential = !intent.query || /(?:这里|这儿|这边|此处|这个地方|附近|这片|\bhere\b|\bnearby\b)/i.test(intent.query);
  const recalled = store.recallScopedSync({
    worldScopeKey: world.scopeKey,
    ownerKey: ownerRes.owner.ownerKey,
    query: intent.query,
    pos: isLocationReferential ? pos : null,
    dimension: isLocationReferential ? dimension : null,
    limit: 5,
  });
  const otherOwners = listOtherBoundOwnerNames(owners, ownerRes.owner.ownerKey);
  const publicSafeSnippets = [];
  const filteredReasons: string[] = [];
  for (const snippet of recalled.results) {
    const entry = store.getEntrySync(world.scopeKey, ownerRes.owner.ownerKey, snippet.id);
    if (!entry) continue;
    const rawSafety = assessPublicChatSafety({
      text: entry.text,
      source: entry.source,
      kind: entry.kind,
      tags: entry.tags,
      meta: entry.meta ?? null,
      entryOwnerKey: ownerRes.owner.ownerKey,
      activeOwnerKey: ownerRes.owner.ownerKey,
      otherBoundOwnerNames: otherOwners,
    });
    if (!rawSafety.safe) {
      filteredReasons.push(rawSafety.category);
      continue;
    }
    const rendered = formatPublicSafeRecallText({ source: entry.source, text: entry.text });
    const renderedSafety = assessPublicChatSafety({
      text: rendered,
      source: entry.source,
      kind: entry.kind,
      tags: entry.tags,
      meta: entry.meta ?? null,
      entryOwnerKey: ownerRes.owner.ownerKey,
      activeOwnerKey: ownerRes.owner.ownerKey,
      otherBoundOwnerNames: otherOwners,
    });
    if (!renderedSafety.safe) {
      filteredReasons.push(renderedSafety.category);
      continue;
    }
    publicSafeSnippets.push({
      ...snippet,
      rendered,
      recall_prefix: entry.source === 'shared_experience' ? '我们一起经历过' : '你说过',
    });
    if (publicSafeSnippets.length >= 2) break;
  }
  return {
    memory_recall: {
      status: 'ok',
      manual_inquiry: true,
      bypassed_proactive_cooldown: true,
      world_scope_key: world.scopeKey,
      owner_key: ownerRes.owner.ownerKey,
      matched: recalled.matched,
      snippets: publicSafeSnippets,
      filtered_count: filteredReasons.length,
      ...(filteredReasons.length > 0 ? { filtered_reasons: [...new Set(filteredReasons)] } : {}),
    },
  };
}
