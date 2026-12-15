import { safeBodyDimension } from '../body-accessors.js';
import {
  resolveScopedOwner,
  resolveScopedWorld,
  worldSignatureFromIdentity,
  type SharedMemoryToolContext,
} from '../shared-memory-tool.js';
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

/**
 * Handles manual remember & recall intents from a verified locally bound owner's chat message.
 * Never upgrades unverified chat claims to `shared_experience`, never guesses ambiguous/unknown
 * scopes, and attaches only compact relevant snippets (never a full memoir dump).
 */
export function handleOwnerSharedMemoryMessage({
  msg,
  owners,
  memoryCtx,
}: {
  msg: UnknownRecord;
  owners: OwnerRegistryLike;
  memoryCtx: SharedMemoryToolContext;
}): UnknownRecord | null {
  const store = memoryCtx.sharedMemoryStore;
  if (!store) return null;

  const text = asString(msg.text) ?? '';
  const intent = parseOwnerSharedMemoryIntent(text);
  if (!intent) return null;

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

  const recalled = store.recallScopedSync({
    worldScopeKey: world.scopeKey,
    ownerKey: ownerRes.owner.ownerKey,
    query: intent.query,
    pos,
    dimension,
    limit: 3,
  });
  return {
    memory_recall: {
      status: 'ok',
      world_scope_key: world.scopeKey,
      owner_key: ownerRes.owner.ownerKey,
      matched: recalled.matched,
      snippets: recalled.results,
    },
  };
}
