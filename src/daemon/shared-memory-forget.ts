import { createHash } from 'node:crypto';
import { isValidPoint } from '../contracts/index.js';
import { asRecord, type Point3, type UnknownRecord } from './types.js';

export const SHARED_MEMORY_SCHEMA_VERSION = 1;
const MAX_SHARED_TOMBSTONES = 500;
const MAX_TEXT_CHARS = 400;
const MAX_TAGS = 12;
const MAX_CLARIFY_CANDIDATES = 8;
const MAX_CANDIDATE_LABEL_CHARS = 60;
const HEX_64_RE = /^[a-f0-9]{64}$/i;

export type SharedMemorySource = 'owner_told' | 'shared_experience';
export type SharedMemoryLane = 'manual' | 'curated';

export interface SharedMemoryEntry {
  id: string;
  lane: SharedMemoryLane;
  source: SharedMemorySource;
  text: string;
  tags: string[];
  kind: string;
  dimension: string | null;
  pos: Point3 | null;
  evidenceKey: string | null;
  evidenceSummary: UnknownRecord | null;
  ownerName: string | null;
  createdAt: number;
  updatedAt: number;
  meta?: UnknownRecord;
}

export interface SharedMemoryTombstones {
  ids: string[];
  evidenceHashes: string[];
}

export interface SharedMemoryPartitionDoc {
  schemaVersion: number;
  worldScopeKey: string;
  ownerKey: string;
  updatedAt: number;
  manual: SharedMemoryEntry[];
  curated: SharedMemoryEntry[];
  tombstones: SharedMemoryTombstones;
}

export interface ForgetSharedMemoryInput {
  worldScopeKey: string;
  ownerKey: string;
  id?: string | null;
  query?: string | null;
  tags?: ReadonlyArray<string> | null;
  lane?: SharedMemoryLane | 'all' | null;
}

export interface ForgetCandidate {
  id: string;
  lane: SharedMemoryLane;
  source: SharedMemorySource;
  label: string;
  updated_at: number;
}

export interface SharedMemoryForgottenEvent {
  worldScopeKey: string;
  ownerKey: string;
  ids: string[];
  evidenceHashes: string[];
  lane: SharedMemoryLane;
}

export type ForgetSharedMemoryResult =
  | {
      ok: true;
      status: 'forgotten';
      forgotten: true;
      already_forgotten: false;
      needs_clarification: false;
      deleted_count: number;
      worldScopeKey: string;
      ownerKey: string;
      id: string;
      lane: SharedMemoryLane;
      source: SharedMemorySource;
      tombstoned_evidence_hashes: number;
    }
  | {
      ok: false;
      status: 'clarify';
      forgotten: false;
      already_forgotten: false;
      needs_clarification: true;
      reason: 'multiple_matches';
      deleted_count: 0;
      matched: number;
      worldScopeKey: string;
      ownerKey: string;
      message: string;
      candidates: ForgetCandidate[];
    }
  | {
      ok: true;
      status: 'already_forgotten';
      forgotten: false;
      already_forgotten: true;
      needs_clarification: false;
      deleted_count: 0;
      worldScopeKey: string;
      ownerKey: string;
      id: string;
    }
  | {
      ok: true;
      status: 'not_found';
      forgotten: false;
      already_forgotten: false;
      needs_clarification: false;
      deleted_count: 0;
      worldScopeKey: string;
      ownerKey: string;
    }
  | {
      ok: false;
      status: 'refused';
      forgotten: false;
      already_forgotten: false;
      needs_clarification: false;
      reason: 'missing_forget_target';
      deleted_count: 0;
      worldScopeKey: string;
      ownerKey: string;
      message: string;
    };

const STOP_TOKENS = new Set([
  '我们',
  '咱们',
  '一起',
  '经历',
  '记忆',
  '回忆',
  '记录',
  '事情',
  '东西',
  '那个',
  '这个',
  '那条',
  '这条',
  '那件',
  '这件',
  '关于',
  '地方',
  '以前',
  '之前',
  '上次',
  '时候',
  '的',
  '了',
  '吗',
  '么',
  'the',
  'our',
  'about',
  'that',
  'this',
  'memory',
  'memories',
  'thing',
  'when',
  'where',
  'with',
]);

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function normalizePos(raw: unknown): Point3 | null {
  if (!isValidPoint(raw)) return null;
  const p = raw as Point3;
  return { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) };
}

export function normalizeTags(raw: ReadonlyArray<string> | null | undefined): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const clean = String(item ?? '').trim().slice(0, 48);
    if (!clean) continue;
    const lower = clean.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    out.push(clean);
    if (out.length >= MAX_TAGS) break;
  }
  return out;
}

export function cleanText(raw: unknown): string {
  return String(raw ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_TEXT_CHARS);
}

export function topicScore(
  entry: SharedMemoryEntry,
  cleanQuery: string,
  queryTokens: string[],
  tagFilter: Set<string> | null,
): number {
  const textLower = entry.text.toLowerCase();
  const idLower = entry.id.toLowerCase();
  const tagsLower = entry.tags.map((t) => t.toLowerCase());
  let score = 0;

  if (tagFilter && tagFilter.size > 0) {
    let matchedTags = 0;
    for (const tag of tagsLower) {
      if (tagFilter.has(tag)) matchedTags++;
    }
    if (matchedTags === 0 && !cleanQuery) return 0;
    score += matchedTags * 14;
  }

  if (cleanQuery) {
    if (textLower.includes(cleanQuery)) score += 24;
    if (idLower.includes(cleanQuery)) score += 16;
    if (tagsLower.some((t) => t.includes(cleanQuery))) score += 18;
    let tokenHits = 0;
    for (const tok of queryTokens) {
      if (tok.length < 2) continue;
      if (textLower.includes(tok) || tagsLower.some((t) => t.includes(tok))) tokenHits++;
    }
    if (tokenHits > 0) score += Math.min(20, tokenHits * 5);
  }
  return score;
}

export function euclideanDistance(a: Point3, b: Point3): number {
  const dx = a.x - b.x;
  const dy = a.y - b.y;
  const dz = a.z - b.z;
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

export function emptyPartition(worldScopeKey: string, ownerKey: string, now: number): SharedMemoryPartitionDoc {
  return {
    schemaVersion: SHARED_MEMORY_SCHEMA_VERSION,
    worldScopeKey,
    ownerKey,
    updatedAt: now,
    manual: [],
    curated: [],
    tombstones: { ids: [], evidenceHashes: [] },
  };
}

function normalizeEntry(raw: unknown, fallbackLane: SharedMemoryLane): SharedMemoryEntry | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const id = typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : null;
  const text = cleanText(rec.text);
  if (!id || !text) return null;
  const lane: SharedMemoryLane = rec.lane === 'curated' ? 'curated' : rec.lane === 'manual' ? 'manual' : fallbackLane;
  const source: SharedMemorySource = rec.source === 'shared_experience' ? 'shared_experience' : 'owner_told';
  return {
    id,
    lane,
    source,
    text,
    tags: normalizeTags(Array.isArray(rec.tags) ? rec.tags.map(String) : []),
    kind: typeof rec.kind === 'string' && rec.kind.trim() ? rec.kind.trim() : 'memory',
    dimension: typeof rec.dimension === 'string' && rec.dimension.trim() ? rec.dimension.trim() : null,
    pos: normalizePos(rec.pos),
    evidenceKey: typeof rec.evidenceKey === 'string' && rec.evidenceKey.trim() ? rec.evidenceKey.trim() : null,
    evidenceSummary: asRecord(rec.evidenceSummary),
    ownerName: typeof rec.ownerName === 'string' && rec.ownerName.trim() ? rec.ownerName.trim() : null,
    createdAt: typeof rec.createdAt === 'number' && Number.isFinite(rec.createdAt) ? rec.createdAt : 0,
    updatedAt: typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt) ? rec.updatedAt : 0,
    ...(asRecord(rec.meta) ? { meta: asRecord(rec.meta)! } : {}),
  };
}

export function normalizePartitionDoc(
  raw: unknown,
  worldScopeKey: string,
  ownerKey: string,
  now: number,
): SharedMemoryPartitionDoc {
  const rec = asRecord(raw);
  if (!rec) return emptyPartition(worldScopeKey, ownerKey, now);
  const rawTomb = asRecord(rec.tombstones);
  const ids = Array.isArray(rawTomb?.ids)
    ? [...new Set(rawTomb.ids.map(String).filter(Boolean))].slice(-MAX_SHARED_TOMBSTONES)
    : [];
  const evidenceHashes = Array.isArray(rawTomb?.evidenceHashes)
    ? [...new Set(rawTomb.evidenceHashes.map((h) => String(h).trim().toLowerCase()).filter(Boolean))].slice(-MAX_SHARED_TOMBSTONES)
    : [];
  const tombstones: SharedMemoryTombstones = { ids, evidenceHashes };
  const isAlive = (entry: SharedMemoryEntry): boolean =>
    !isTombstonedInDoc(tombstones, { id: entry.id, evidenceKey: entry.evidenceKey }) &&
    !collectEntryEvidenceHashes(entry).some((h) => tombstones.evidenceHashes.includes(h));
  const manual = Array.isArray(rec.manual)
    ? rec.manual.map((e) => normalizeEntry(e, 'manual')).filter((e): e is SharedMemoryEntry => e !== null && isAlive(e))
    : [];
  const curated = Array.isArray(rec.curated)
    ? rec.curated.map((e) => normalizeEntry(e, 'curated')).filter((e): e is SharedMemoryEntry => e !== null && isAlive(e))
    : [];
  return {
    schemaVersion: SHARED_MEMORY_SCHEMA_VERSION,
    worldScopeKey: typeof rec.worldScopeKey === 'string' && rec.worldScopeKey ? rec.worldScopeKey : worldScopeKey,
    ownerKey: typeof rec.ownerKey === 'string' && rec.ownerKey ? rec.ownerKey : ownerKey,
    updatedAt: typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt) ? rec.updatedAt : now,
    manual,
    curated,
    tombstones,
  };
}

export function tokenizeQuery(raw: string): string[] {
  const clean = raw.trim().toLowerCase();
  if (!clean) return [];
  const tokens = new Set<string>();
  for (const part of clean.split(/[\s,，。！？!?、：:;；()（）[\]【】"'“”‘’]+/)) {
    if (!part) continue;
    tokens.add(part);
    const cjkRuns = part.match(/[\u4e00-\u9fff]{2,}/g);
    if (cjkRuns) {
      for (const run of cjkRuns) {
        for (let i = 0; i < run.length - 1; i++) {
          tokens.add(run.slice(i, i + 2));
        }
      }
    }
  }
  return [...tokens];
}

function collectEntryEvidenceHashes(entry: SharedMemoryEntry): string[] {
  const out = new Set<string>();
  if (typeof entry.evidenceKey === 'string' && entry.evidenceKey.trim()) {
    out.add(sha256Hex(entry.evidenceKey.trim()));
  }
  const summaryHash = entry.evidenceSummary?.evidence_hash;
  if (typeof summaryHash === 'string' && HEX_64_RE.test(summaryHash.trim())) {
    out.add(summaryHash.trim().toLowerCase());
  }
  const metaHash = entry.meta?.evidence_hash;
  if (typeof metaHash === 'string' && HEX_64_RE.test(metaHash.trim())) {
    out.add(metaHash.trim().toLowerCase());
  }
  return [...out];
}

function scopedTombstoneIdHash(worldScopeKey: string, ownerKey: string, id: string): string {
  return `id:${sha256Hex(`${worldScopeKey}|${ownerKey}|id|${id.trim()}`).slice(0, 32)}`;
}

export function isIdTombstonedInDoc(doc: SharedMemoryPartitionDoc, rawId: string | null | undefined): boolean {
  const id = typeof rawId === 'string' && rawId.trim() ? rawId.trim() : null;
  if (!id) return false;
  const hashed = scopedTombstoneIdHash(doc.worldScopeKey, doc.ownerKey, id);
  return doc.tombstones.ids.includes(hashed) || doc.tombstones.ids.includes(id);
}

export function migrateLegacyTombstoneIds(doc: SharedMemoryPartitionDoc): boolean {
  if (!Array.isArray(doc.tombstones.ids) || doc.tombstones.ids.length === 0) return false;
  let changed = false;
  const next: string[] = [];
  for (const raw of doc.tombstones.ids) {
    const clean = typeof raw === 'string' ? raw.trim() : '';
    if (!clean) {
      changed = true;
      continue;
    }
    const normalized = /^id:[0-9a-f]{32}$/.test(clean)
      ? clean
      : scopedTombstoneIdHash(doc.worldScopeKey, doc.ownerKey, clean);
    if (normalized !== clean) changed = true;
    if (!next.includes(normalized)) next.push(normalized);
  }
  if (changed) {
    doc.tombstones.ids = next.slice(-MAX_SHARED_TOMBSTONES);
  }
  return changed;
}

export function isTombstonedInDoc(
  tombstones: SharedMemoryTombstones,
  ref: { id?: string | null; evidenceKey?: string | null; evidenceHash?: string | null },
  scope?: { worldScopeKey: string; ownerKey: string } | null,
): boolean {
  const id = typeof ref.id === 'string' && ref.id.trim() ? ref.id.trim() : null;
  if (id) {
    if (tombstones.ids.includes(id)) return true;
    if (scope && tombstones.ids.includes(scopedTombstoneIdHash(scope.worldScopeKey, scope.ownerKey, id))) {
      return true;
    }
  }
  const evHash =
    typeof ref.evidenceHash === 'string' && HEX_64_RE.test(ref.evidenceHash.trim())
      ? ref.evidenceHash.trim().toLowerCase()
      : null;
  if (evHash && tombstones.evidenceHashes.includes(evHash)) return true;
  const evKey = typeof ref.evidenceKey === 'string' && ref.evidenceKey.trim() ? ref.evidenceKey.trim() : null;
  if (evKey && tombstones.evidenceHashes.includes(sha256Hex(evKey))) return true;
  return false;
}

function appendBoundedUnique(list: string[], values: ReadonlyArray<string>): void {
  for (const val of values) {
    if (!val || list.includes(val)) continue;
    list.push(val);
  }
  if (list.length > MAX_SHARED_TOMBSTONES) {
    list.splice(0, list.length - MAX_SHARED_TOMBSTONES);
  }
}

function toForgetCandidate(entry: SharedMemoryEntry): ForgetCandidate {
  const clean = entry.text.replace(/\s+/g, ' ').trim();
  const label = clean.length > MAX_CANDIDATE_LABEL_CHARS ? `${clean.slice(0, MAX_CANDIDATE_LABEL_CHARS - 1)}…` : clean;
  return {
    id: entry.id,
    lane: entry.lane,
    source: entry.source,
    label,
    updated_at: entry.updatedAt,
  };
}

function buildClarifyResult(doc: SharedMemoryPartitionDoc, matches: SharedMemoryEntry[]): ForgetSharedMemoryResult {
  const sorted = [...matches].sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
  const candidates = sorted.slice(0, MAX_CLARIFY_CANDIDATES).map(toForgetCandidate);
  return {
    ok: false,
    status: 'clarify',
    forgotten: false,
    already_forgotten: false,
    needs_clarification: true,
    reason: 'multiple_matches',
    deleted_count: 0,
    matched: matches.length,
    worldScopeKey: doc.worldScopeKey,
    ownerKey: doc.ownerKey,
    message: `匹配到 ${matches.length} 条相关记忆，为避免误删请先确认要忘掉哪一条（可提供对应 id 或更具体描述）。`,
    candidates,
  };
}

function activePool(doc: SharedMemoryPartitionDoc, lane: SharedMemoryLane | 'all'): SharedMemoryEntry[] {
  const pool: SharedMemoryEntry[] = [];
  if (lane === 'all' || lane === 'manual') pool.push(...doc.manual);
  if (lane === 'all' || lane === 'curated') pool.push(...doc.curated);
  return pool.filter((entry) => !isTombstonedInDoc(doc.tombstones, { id: entry.id, evidenceKey: entry.evidenceKey }));
}

function matchByQueryAndTags(
  pool: SharedMemoryEntry[],
  cleanQuery: string,
  tagFilter: Set<string> | null,
): SharedMemoryEntry[] {
  const tagFiltered =
    tagFilter && tagFilter.size > 0
      ? pool.filter((entry) => {
          const tagsLower = new Set(entry.tags.map((t) => t.toLowerCase()));
          for (const req of tagFilter) {
            if (!tagsLower.has(req)) return false;
          }
          return true;
        })
      : pool;

  if (!cleanQuery) return tagFiltered;

  // Tier 1: exact ID match against query text
  const exactId = tagFiltered.filter((e) => e.id.toLowerCase() === cleanQuery);
  if (exactId.length > 0) return exactId;

  // Tier 2: exact substring match in text or exact/substring match in tags
  const exactSub = tagFiltered.filter((entry) => {
    if (entry.text.toLowerCase().includes(cleanQuery)) return true;
    return entry.tags.some((t) => {
      const lower = t.toLowerCase();
      return lower === cleanQuery || lower.includes(cleanQuery);
    });
  });
  if (exactSub.length > 0) return exactSub;

  // Tier 3: meaningful token overlap (filters generic pronouns/stopwords so unrelated memories don't collide)
  const rawTokens = tokenizeQuery(cleanQuery);
  const meaningful = rawTokens.filter((tok) => tok.length >= 2 && !STOP_TOKENS.has(tok));
  if (meaningful.length === 0) return [];

  const minHits = meaningful.length <= 2 ? 1 : Math.ceil(meaningful.length * 0.5);
  const matched: SharedMemoryEntry[] = [];
  for (const entry of tagFiltered) {
    const textLower = entry.text.toLowerCase();
    const tagsLower = entry.tags.map((t) => t.toLowerCase());
    let hits = 0;
    for (const tok of meaningful) {
      if (textLower.includes(tok) || tagsLower.some((t) => t.includes(tok))) hits++;
    }
    if (hits >= minHits) matched.push(entry);
  }
  return matched;
}

function removeAndTombstone(
  doc: SharedMemoryPartitionDoc,
  targets: SharedMemoryEntry[],
  now: number,
): { result: ForgetSharedMemoryResult; changed: boolean; event: SharedMemoryForgottenEvent } {
  const idSet = new Set(targets.map((e) => e.id));
  const evidenceHashes: string[] = [];
  for (const entry of targets) {
    for (const h of collectEntryEvidenceHashes(entry)) {
      if (!evidenceHashes.includes(h)) evidenceHashes.push(h);
    }
  }

  doc.manual = doc.manual.filter((e) => !idSet.has(e.id));
  doc.curated = doc.curated.filter((e) => !idSet.has(e.id));

  // Persist ONLY scoped opaque ID hashes and SHA-256 evidence hashes — never plaintext IDs/summaries/tags.
  const ids = [...idSet];
  const hashedIds = ids.map((rawId) => scopedTombstoneIdHash(doc.worldScopeKey, doc.ownerKey, rawId));
  appendBoundedUnique(doc.tombstones.ids, hashedIds);
  appendBoundedUnique(doc.tombstones.evidenceHashes, evidenceHashes);
  doc.updatedAt = now;

  const primary = targets[0];
  const event: SharedMemoryForgottenEvent = {
    worldScopeKey: doc.worldScopeKey,
    ownerKey: doc.ownerKey,
    ids: [...new Set([...ids, ...hashedIds])],
    evidenceHashes,
    lane: primary.lane,
  };
  return {
    changed: true,
    event,
    result: {
      ok: true,
      status: 'forgotten',
      forgotten: true,
      already_forgotten: false,
      needs_clarification: false,
      deleted_count: targets.length,
      worldScopeKey: doc.worldScopeKey,
      ownerKey: doc.ownerKey,
      id: primary.id,
      lane: primary.lane,
      source: primary.source,
      tombstoned_evidence_hashes: evidenceHashes.length,
    },
  };
}

export function applyForgetToPartitionDoc(
  doc: SharedMemoryPartitionDoc,
  input: ForgetSharedMemoryInput,
  now: number,
): { result: ForgetSharedMemoryResult; changed: boolean; event: SharedMemoryForgottenEvent | null } {
  const cleanId = typeof input.id === 'string' && input.id.trim() ? input.id.trim() : null;
  const cleanQuery = typeof input.query === 'string' && input.query.trim() ? input.query.trim().toLowerCase() : '';
  const tagList = Array.isArray(input.tags)
    ? [...new Set(input.tags.map((t) => String(t ?? '').trim().toLowerCase()).filter(Boolean))]
    : [];
  const tagFilter = tagList.length > 0 ? new Set(tagList) : null;
  const lane: SharedMemoryLane | 'all' = input.lane === 'manual' || input.lane === 'curated' ? input.lane : 'all';

  if (!cleanId && !cleanQuery && !tagFilter) {
    return {
      changed: false,
      event: null,
      result: {
        ok: false,
        status: 'refused',
        forgotten: false,
        already_forgotten: false,
        needs_clarification: false,
        reason: 'missing_forget_target',
        deleted_count: 0,
        worldScopeKey: doc.worldScopeKey,
        ownerKey: doc.ownerKey,
        message: '请指定要忘掉的记忆 id 或具体描述，不能执行空条件批量遗忘。',
      },
    };
  }

  const pool = activePool(doc, lane);

  if (cleanId) {
    const exact = pool.filter((e) => e.id === cleanId);
    if (exact.length === 0) {
      if (isIdTombstonedInDoc(doc, cleanId)) {
        return {
          changed: false,
          event: null,
          result: {
            ok: true,
            status: 'already_forgotten',
            forgotten: false,
            already_forgotten: true,
            needs_clarification: false,
            deleted_count: 0,
            worldScopeKey: doc.worldScopeKey,
            ownerKey: doc.ownerKey,
            id: cleanId,
          },
        };
      }
      return {
        changed: false,
        event: null,
        result: {
          ok: true,
          status: 'not_found',
          forgotten: false,
          already_forgotten: false,
          needs_clarification: false,
          deleted_count: 0,
          worldScopeKey: doc.worldScopeKey,
          ownerKey: doc.ownerKey,
        },
      };
    }
    return removeAndTombstone(doc, exact, now);
  }

  const matches = matchByQueryAndTags(pool, cleanQuery, tagFilter);
  if (matches.length === 0) {
    const rawQuery = typeof input.query === 'string' && input.query.trim() ? input.query.trim() : '';
    if (rawQuery && isIdTombstonedInDoc(doc, rawQuery)) {
      return {
        changed: false,
        event: null,
        result: {
          ok: true,
          status: 'already_forgotten',
          forgotten: false,
          already_forgotten: true,
          needs_clarification: false,
          deleted_count: 0,
          worldScopeKey: doc.worldScopeKey,
          ownerKey: doc.ownerKey,
          id: rawQuery,
        },
      };
    }
    return {
      changed: false,
      event: null,
      result: {
        ok: true,
        status: 'not_found',
        forgotten: false,
        already_forgotten: false,
        needs_clarification: false,
        deleted_count: 0,
        worldScopeKey: doc.worldScopeKey,
        ownerKey: doc.ownerKey,
      },
    };
  }

  if (matches.length > 1) {
    return {
      changed: false,
      event: null,
      result: buildClarifyResult(doc, matches),
    };
  }

  return removeAndTombstone(doc, matches, now);
}
