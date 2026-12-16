import { LIMITS } from '../../contracts/index.js';
import type { SharedMemorySource } from '../shared-memory-forget.js';
import { resolveScopedOwner, type ResolvedScopedOwner } from '../shared-memory-tool.js';
import {
  asRecord,
  asString,
  type DaemonBodyPortLike,
  type OwnerRegistryLike,
  type UnknownRecord,
} from '../types.js';

export type PublicChatSafetyCategory =
  | 'safe'
  | 'coordinates'
  | 'storage_or_resources'
  | 'private_or_secret'
  | 'other_person'
  | 'uncertain';

export interface PublicChatSafetyInput {
  text: string;
  source?: string | null;
  kind?: string | null;
  tags?: ReadonlyArray<string> | null;
  meta?: UnknownRecord | null;
  entryOwnerKey?: string | null;
  activeOwnerKey?: string | null;
  otherBoundOwnerNames?: ReadonlyArray<string> | null;
}

export interface PublicChatSafetyResult {
  safe: boolean;
  reason: string | null;
  category: PublicChatSafetyCategory;
}

const PRIVATE_TAGS = new Set([
  'private', 'secret', 'sensitive', 'whisper', 'confidential', 'dm',
  '私密', '秘密', '私人', '私聊', '保密', '敏感', '隐私',
]);
const COORD_TAGS = new Set(['coord', 'coords', 'coordinate', 'coordinates', '坐标', '家址', '基地坐标']);
const STORAGE_TAGS = new Set([
  'chest', 'chests', 'storage', 'stash', 'vault', 'warehouse', 'inventory', 'shulker',
  '箱子', '私人箱', '储物', '仓库', '库房', '物资', '库存', '密室', '地窖',
]);
const UNCERTAIN_TAGS = new Set(['uncertain', 'unknown', 'unverified', '待确认', '不确定']);
const PRIVATE_KINDS = new Set(['private_note', 'secret', 'whisper', 'private_chat']);
const COORD_KINDS = new Set(['coordinate', 'coordinates', 'base_location', 'home_location']);
const STORAGE_KINDS = new Set(['storage', 'container', 'stash', 'chest', 'inventory']);

const PRIVATE_TEXT_RE =
  /(?:私聊|悄悄话|悄悄说|秘密|保密|别告诉|不要告诉|别说出去|不要说出去|别外传|只告诉你|只跟你说|咱俩知道|不能公开|不要公开|不可公开|私人对话|私下说|私下聊|隐私|密码|暗号|密语|偷偷告诉你|\b(?:whisper|whispers|whispered|private|secret|secrets|confidential|don'?t\s+tell|do\s+not\s+tell|between\s+us|keep\s+it\s+(?:quiet|secret)|just\s+between|dm\s+me|off\s+the\s+record)\b)/i;

const AXIS_COORD_RE = /\b[xyz]\s*[:=：]\s*-?\d{1,7}\b/i;
const MULTI_AXIS_COORD_RE = /\b[xyz]\s*-?\d{1,7}(?:\s*[,，/]?\s*[xyz]\s*-?\d{1,7})+/i;
const PAREN_TUPLE_RE = /[([（【]\s*-?\d{1,7}\s*[,，/\s]+\s*-?\d{1,7}(?:\s*[,，/\s]+\s*-?\d{1,7})?\s*[)\]）】]/;
const DATE_LITERAL_RE = /\b(?:19|20)\d{2}\s*[/.-]\s*(?:0?[1-9]|1[0-2])\s*[/.-]\s*(?:0?[1-9]|[12]\d|3[01])\b/g;
const BARE_TRIPLET_RE =
  /(?:^|[\s,，:：在到于])(-?\d{1,7})\s*[,，\s]+\s*(-?\d{1,7})\s*[,，\s]+\s*(-?\d{1,7})(?=$|[\s,，。！!？?)）])/;
const CONTEXT_PAIR_COORD_RE =
  /(?:在|位于|坐标|去|到|附近|营地|矿洞|基地|老家|家|据点|地标).{0,8}-?\d{2,7}\s*[,，]\s*-?\d{2,7}/;
const COORD_PHRASE_RE =
  /(?:坐标|经纬度|区块\s*-?\d+|高度\s*-?\d+|地下\s*-?\d+\s*层|第\s*-?\d+\s*层|(?:我家|咱家|家里|老家|基地|主基地|庇护所|藏身处|据点|安全屋)(?:在|位于|是|门口在)|\b(?:coords?|coordinates?|xyz|base\s+(?:is\s+)?at|home\s+(?:is\s+)?at|my\s+base\s+at)\b)/i;

const STORAGE_TEXT_RE =
  /(?:箱子|箱里|私人箱|公用箱|大箱|双箱|储物|仓库|库房|藏在|藏了|藏着|藏匿|密室|暗格|暗室|地窖|木桶里|潜影盒|末影箱|漏斗里|熔炉里|物资点|补给箱|\b(?:chest|chests|stash|vault|storage|warehouse|shulker(?:\s+box)?|ender\s*chest|barrel|stockpile)\b)/i;

const VALUABLE_NOUN =
  '(?:钻石|绿宝石|下界合金|远古残骸|金锭|金块|铁锭|铁块|粗铁|粗金|红石|青金石|煤炭|煤矿|黑曜石|附魔|信标|鞘翅|图腾|不死图腾|矿石|物资|库存|存货|材料|装备|diamonds?|emeralds?|netherite|ancient\\s+debris|gold(?:\\s+ingots?)?|iron(?:\\s+ingots?)?|redstone|lapis|obsidian|elytra|totems?|beacons?|ingots?|ores?|loot|resources?)';
const QTY_NUM = '(?:\\d+|[一二两三四五六七八九十百千万半几多]+)';
const QTY_UNIT = '(?:组|箱|盒|堆|个|颗|块|锭|把|套|瓶|根|份|stacks?|chests?|shulkers?)';

const RESOURCE_COUNT_RE = new RegExp(
  `(?:${QTY_NUM}\\s*${QTY_UNIT}\\s*(?:的|of\\s+)?${VALUABLE_NOUN}|${VALUABLE_NOUN}\\s*(?:有|一共|总共|剩|存了|还有)?\\s*${QTY_NUM}\\s*${QTY_UNIT}|库存|存货|物资数量|有多少(?:钻石|绿宝石|铁|金|矿|物资)|\\b(?:resource|item|loot|inventory)\\s+count\\b)`,
  'i',
);

const THIRD_PARTY_TEXT_RE =
  /(?:别人(?:的)?(?:经历|事情|秘密|箱子|家|基地)|听别人说|听说.{0,12}别人|旁观|偷听|不是我们|他和别人|她和别人|\b(?:someone\s+else(?:'s)?|other\s+player(?:'s)?|overheard|bystander)\b)/i;

const UNCERTAIN_TEXT_RE =
  /(?:不确定能不能公开|不知道能不能说|不确定是否公开|能不能公开|要不要公开|敏感信息|可能敏感|\b(?:unsure\s+if\s+(?:safe|public)|not\s+sure\s+if\s+(?:safe|public)|maybe\s+private|sensitive\s+info)\b)/i;

const OPAQUE_CODE_RE = /^[\d\s\-_,.:;/#A-Z]{2,}$/;
const CONTROL_OR_FMT_RE = /[\x00-\x1f\x7f\u00a7]/;

function mentionsOtherOwner(text: string, otherNames: ReadonlyArray<string> | null | undefined): string | null {
  if (!otherNames || otherNames.length === 0) return null;
  const lower = text.toLowerCase();
  for (const rawName of otherNames) {
    const clean = String(rawName ?? '').trim();
    if (!clean) continue;
    const cleanLower = clean.toLowerCase();
    if (/^[a-z0-9_]+$/i.test(clean)) {
      const escaped = cleanLower.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const re = new RegExp(`(?:^|[^a-z0-9_])${escaped}(?=$|[^a-z0-9_])`, 'i');
      if (re.test(lower)) return clean;
    } else if (lower.includes(cleanLower)) {
      return clean;
    }
  }
  return null;
}

function rejectSafety(category: Exclude<PublicChatSafetyCategory, 'safe'>, reason: string): PublicChatSafetyResult {
  return { safe: false, reason, category };
}

function hasExplicitCoordinateLiteral(text: string): boolean {
  const withoutDates = text.replace(DATE_LITERAL_RE, ' ');
  return (
    AXIS_COORD_RE.test(withoutDates) ||
    MULTI_AXIS_COORD_RE.test(withoutDates) ||
    PAREN_TUPLE_RE.test(withoutDates) ||
    BARE_TRIPLET_RE.test(withoutDates) ||
    CONTEXT_PAIR_COORD_RE.test(withoutDates)
  );
}

/**
 * Lightweight baseline public-chat guard for ordinary gameplay `say` calls
 * (protection/facility recaps, task progress reports, companion conversation).
 * Blocks explicit raw coordinates and private/secret dialogue leaks without
 * false-positiving on legitimate facility/resource/progress phrasing or dates.
 */
export function assessGeneralPublicSaySafety(text: string): PublicChatSafetyResult {
  const rawText = typeof text === 'string' ? text.trim() : '';
  if (!rawText) return rejectSafety('uncertain', 'empty_text');
  if (CONTROL_OR_FMT_RE.test(rawText) || rawText.startsWith('/')) {
    return rejectSafety('uncertain', 'unsafe_chat_syntax');
  }
  if (PRIVATE_TEXT_RE.test(rawText)) return rejectSafety('private_or_secret', 'private_or_secret_text');
  if (hasExplicitCoordinateLiteral(rawText)) {
    return rejectSafety('coordinates', 'coordinates_or_base_text');
  }
  return { safe: true, reason: null, category: 'safe' };
}

/**
 * Fail-closed public chat sensitivity classifier for shared memories and outbound recall chat.
 * Excludes coordinates/base locations, storage/chests/valuable counts, private/secret dialogue,
 * other owners' or third-party experiences, and any uncertain or malformed records.
 */
export function assessPublicChatSafety(input: PublicChatSafetyInput): PublicChatSafetyResult {
  const rawText = typeof input.text === 'string' ? input.text.trim() : '';
  if (!rawText) return rejectSafety('uncertain', 'empty_text');
  if (CONTROL_OR_FMT_RE.test(rawText) || rawText.startsWith('/')) {
    return rejectSafety('uncertain', 'unsafe_chat_syntax');
  }
  if (
    input.source !== undefined &&
    input.source !== null &&
    input.source !== 'shared_experience' &&
    input.source !== 'owner_told'
  ) {
    return rejectSafety('uncertain', 'unknown_source');
  }

  if (
    input.entryOwnerKey &&
    input.activeOwnerKey &&
    input.entryOwnerKey.toLowerCase() !== input.activeOwnerKey.toLowerCase()
  ) {
    return rejectSafety('other_person', 'owner_mismatch');
  }

  const meta = asRecord(input.meta);
  if (meta) {
    if (meta.private === true || meta.sensitive === true || meta.secret === true) {
      return rejectSafety('private_or_secret', 'meta_private_flag');
    }
    if (meta.public_safe === false || meta.publicSafe === false) {
      return rejectSafety('private_or_secret', 'meta_public_safe_false');
    }
    if (meta.public_safe !== undefined && typeof meta.public_safe !== 'boolean') {
      return rejectSafety('uncertain', 'meta_public_safe_uncertain');
    }
    if (meta.publicSafe !== undefined && typeof meta.publicSafe !== 'boolean') {
      return rejectSafety('uncertain', 'meta_public_safe_uncertain');
    }
    if (meta.visibility !== undefined && meta.visibility !== null) {
      const vis = String(meta.visibility).trim().toLowerCase();
      if (vis === 'private' || vis === 'secret' || vis === 'owner_only' || vis === 'restricted' || vis === 'whisper') {
        return rejectSafety('private_or_secret', `meta_visibility_${vis}`);
      }
      if (vis !== 'public' && vis !== 'public_safe') {
        return rejectSafety('uncertain', `meta_visibility_${vis || 'unknown'}`);
      }
    }
    if (meta.channel !== undefined && meta.channel !== null) {
      const ch = String(meta.channel).trim().toLowerCase();
      if (ch === 'whisper' || ch === 'private' || ch === 'dm') {
        return rejectSafety('private_or_secret', `meta_channel_${ch}`);
      }
    }
    if (meta.uncertain === true || meta.certainty === 'uncertain' || meta.certainty === 'unknown') {
      return rejectSafety('uncertain', 'meta_uncertain');
    }
    if (meta.other_owner || meta.otherOwner) {
      return rejectSafety('other_person', 'meta_other_owner');
    }
  }

  const kind = typeof input.kind === 'string' ? input.kind.trim().toLowerCase() : '';
  if (PRIVATE_KINDS.has(kind)) return rejectSafety('private_or_secret', `kind_${kind}`);
  if (COORD_KINDS.has(kind)) return rejectSafety('coordinates', `kind_${kind}`);
  if (STORAGE_KINDS.has(kind)) return rejectSafety('storage_or_resources', `kind_${kind}`);

  if (Array.isArray(input.tags)) {
    for (const rawTag of input.tags) {
      const tag = String(rawTag ?? '').trim().toLowerCase();
      if (!tag) continue;
      if (PRIVATE_TAGS.has(tag)) return rejectSafety('private_or_secret', `tag_${tag}`);
      if (COORD_TAGS.has(tag)) return rejectSafety('coordinates', `tag_${tag}`);
      if (STORAGE_TAGS.has(tag)) return rejectSafety('storage_or_resources', `tag_${tag}`);
      if (UNCERTAIN_TAGS.has(tag)) return rejectSafety('uncertain', `tag_${tag}`);
    }
  }

  if (UNCERTAIN_TEXT_RE.test(rawText)) return rejectSafety('uncertain', 'uncertain_disclosure_text');
  if (PRIVATE_TEXT_RE.test(rawText)) return rejectSafety('private_or_secret', 'private_or_secret_text');
  if (hasExplicitCoordinateLiteral(rawText) || COORD_PHRASE_RE.test(rawText)) {
    return rejectSafety('coordinates', 'coordinates_or_base_text');
  }
  if (STORAGE_TEXT_RE.test(rawText) || RESOURCE_COUNT_RE.test(rawText)) {
    return rejectSafety('storage_or_resources', 'storage_or_resources_text');
  }
  if (mentionsOtherOwner(rawText, input.otherBoundOwnerNames)) {
    return rejectSafety('other_person', 'mentions_other_owner');
  }
  if (THIRD_PARTY_TEXT_RE.test(rawText)) return rejectSafety('other_person', 'third_party_experience_text');
  if (/\d/.test(rawText) && OPAQUE_CODE_RE.test(rawText)) return rejectSafety('uncertain', 'opaque_numeric_text');

  return { safe: true, reason: null, category: 'safe' };
}

/**
 * Formats a public-safe recall line while strictly preserving provenance.
 * `owner_told` records are ALWAYS framed with "你说过" and NEVER upgraded to "我们亲历" / "我们一起经历过".
 */
export function formatPublicSafeRecallText({
  source,
  text,
}: {
  source: SharedMemorySource;
  text: string;
}): string {
  const cleaned = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (source === 'owner_told') {
    const stripped = cleaned
      .replace(/^(?:我们(?:亲历过?|一起经历过?)[：:，,\s]*)+/, '')
      .replace(/^(?:你说过[：:，,\s]*)+/, '')
      .trim();
    const body = stripped || cleaned;
    const out = `你说过：${body}`;
    return out.length > LIMITS.SAY_MAX_CHARS ? out.slice(0, LIMITS.SAY_MAX_CHARS) : out;
  }
  const already = cleaned.startsWith('我们一起经历过');
  const out = already ? cleaned : `我们一起经历过：${cleaned}`;
  return out.length > LIMITS.SAY_MAX_CHARS ? out.slice(0, LIMITS.SAY_MAX_CHARS) : out;
}

export function listOtherBoundOwnerNames(
  owners: OwnerRegistryLike | null | undefined,
  activeOwnerKey: string | null,
): string[] {
  if (!owners) return [];
  const rawList =
    typeof owners.listOwners === 'function'
      ? owners.listOwners()
      : owners.owners && typeof owners.owners[Symbol.iterator] === 'function'
        ? [...owners.owners]
        : [];
  const out: string[] = [];
  const activeLower = activeOwnerKey?.toLowerCase() ?? null;
  for (const item of rawList) {
    if (typeof item === 'string') {
      const clean = item.trim();
      if (!clean) continue;
      if (activeLower && `name:${clean.toLowerCase()}` === activeLower) continue;
      out.push(clean);
      continue;
    }
    const rec = asRecord(item);
    if (!rec) continue;
    const name = asString(rec.name)?.trim() ?? null;
    const uuid = asString(rec.uuid)?.trim().replace(/-/g, '').toLowerCase() ?? null;
    const key = asString(rec.ownerKey)?.trim().toLowerCase() ?? (uuid ? `uuid:${uuid}` : name ? `name:${name.toLowerCase()}` : null);
    if (activeLower && key && key === activeLower) continue;
    if (name) out.push(name);
  }
  return out;
}

export function collectPresentBoundOwners(
  body: DaemonBodyPortLike | null | undefined,
  owners: OwnerRegistryLike | null | undefined,
): ResolvedScopedOwner[] {
  if (!body || !owners) return [];
  const candidates: UnknownRecord[] = [];
  // 1. Authoritative server-wide online player roster (username + uuid) — covers Microsoft mode & >16-block players.
  try {
    const online = body.listOnlinePlayers?.();
    if (Array.isArray(online)) {
      for (const p of online) {
        const rec = asRecord(p);
        if (rec) candidates.push({ ...rec, type: 'player' });
      }
    }
  } catch {
    /* ignore roster failure when inspecting online players */
  }
  // 2. Nearby loaded entities (includes uuid on real MineflayerDriver).
  try {
    const nearEnts = body.nearbyEntities?.(64);
    if (Array.isArray(nearEnts)) {
      for (const e of nearEnts) {
        const rec = asRecord(e);
        if (rec && rec.isValid !== false) candidates.push(rec);
      }
    }
  } catch {
    /* ignore nearbyEntities failure */
  }
  // 3. Fallback: snapshot().nearby & FakeBodyAdapter.entities.
  try {
    const snap = asRecord(body.snapshot?.());
    if (Array.isArray(snap?.nearby)) {
      for (const e of snap.nearby) {
        const rec = asRecord(e);
        if (rec) candidates.push(rec);
      }
    }
  } catch {
    /* ignore snapshot failure when inspecting nearby players */
  }
  const bodyRec = asRecord(body);
  if (Array.isArray(bodyRec?.entities)) {
    for (const e of bodyRec.entities) {
      const rec = asRecord(e);
      if (rec && rec.isValid !== false) candidates.push(rec);
    }
  }
  const found = new Map<string, ResolvedScopedOwner>();
  for (const ent of candidates) {
    const type = asString(ent.type)?.toLowerCase() ?? '';
    const cat = asString(ent.category)?.toLowerCase() ?? '';
    if (type && type !== 'player' && cat !== 'player') continue;
    const name = asString(ent.username) ?? asString(ent.name) ?? null;
    const uuid = asString(ent.uuid) ?? null;
    if (!name && !uuid) continue;
    const resolved = resolveScopedOwner(owners, { player: name, uuid });
    if (resolved.ok) {
      found.set(resolved.owner.ownerKey, resolved.owner);
    }
  }
  return [...found.values()];
}
