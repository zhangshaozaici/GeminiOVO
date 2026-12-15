import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { ContractError, ERROR_CODES as E, isValidPoint } from '../contracts/index.js';
import type { KnownWorldSignature } from './world-identity.js';
import { asRecord, getErrorMessage, type Point3, type UnknownRecord } from './types.js';

export const SHARED_MEMORY_SCHEMA_VERSION = 1;
export const DEFAULT_CURATED_LIMIT = 50;
const DEFAULT_RECALL_LIMIT = 5;
const MAX_RECALL_LIMIT = 20;
const DEFAULT_LOCATION_RADIUS = 24;
const MAX_TEXT_CHARS = 400;
const MAX_TAGS = 12;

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

export interface SharedMemorySnippet {
  id: string;
  lane: SharedMemoryLane;
  source: SharedMemorySource;
  recall_prefix: string;
  attribution: SharedMemorySource;
  rendered: string;
  text: string;
  tags: string[];
  kind: string;
  dimension: string | null;
  pos: Point3 | null;
  updated_at: number;
  match_reason: 'topic' | 'location' | 'both' | 'recent';
  distance?: number;
}

export interface ProvenanceClassification {
  source: SharedMemorySource;
  verifiedCoParticipation: boolean;
  reason: string;
  evidenceKey: string | null;
  evidenceSummary: UnknownRecord | null;
}

export interface SaveSharedMemoryInput {
  worldScopeKey: string;
  ownerKey: string;
  ownerName?: string | null;
  id?: string | null;
  kind?: string | null;
  text: string;
  tags?: ReadonlyArray<string>;
  dimension?: string | null;
  pos?: unknown;
  evidence?: unknown;
  meta?: UnknownRecord | null;
}

export interface RecallSharedMemoryInput {
  worldScopeKey: string;
  ownerKey: string;
  query?: string | null;
  tags?: ReadonlyArray<string> | null;
  pos?: unknown;
  dimension?: string | null;
  radius?: number | null;
  limit?: number | null;
  lane?: SharedMemoryLane | 'all' | null;
}

export interface SharedMemoryStoreOptions {
  dir?: string | null;
  clock?: () => number;
  curatedLimit?: number;
  onWarning?: (warning: UnknownRecord) => void;
}

const VERIFIED_CO_PARTICIPATION_KINDS = new Set([
  'owner_gift',
  'owner_delivery',
  'commitment_fulfilled',
  'co_op_confirmed',
]);

const REJECTED_WEAK_EVIDENCE_KINDS = new Set([
  'nearby',
  'proximity',
  'in_range',
  'hearsay',
  'chat',
  'chat_claim',
  'owner_claim',
  'block_change',
  'server_block',
  'block_update',
  'saw_build',
  'visual_only',
]);

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function normalizePos(raw: unknown): Point3 | null {
  if (!isValidPoint(raw)) return null;
  const p = raw as Point3;
  return { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) };
}

function normalizeTags(raw: ReadonlyArray<string> | null | undefined): string[] {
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

function cleanText(raw: unknown): string {
  return String(raw ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_TEXT_CHARS);
}

function normalizeOwnerRef(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  return trimmed || null;
}

function evidenceMatchesOwner(ev: UnknownRecord, ownerKey: string, ownerName: string | null): boolean {
  const evKey = normalizeOwnerRef(ev.ownerKey ?? ev.owner_key);
  if (evKey) return evKey === ownerKey.toLowerCase();
  const evUuid = normalizeOwnerRef(ev.ownerUuid ?? ev.owner_uuid ?? ev.uuid)?.replace(/-/g, '') ?? null;
  if (evUuid) return ownerKey.toLowerCase() === `uuid:${evUuid}`;
  const evPlayer = normalizeOwnerRef(ev.player ?? ev.owner ?? ev.ownerName ?? ev.owner_name);
  if (evPlayer) {
    if (ownerKey.toLowerCase() === `name:${evPlayer}`) return true;
    if (ownerName && ownerName.trim().toLowerCase() === evPlayer) return true;
    return false;
  }
  return true;
}

/**
 * Strictly classifies whether evidence proves verified co-participation by the resolved owner.
 * Mere proximity, hearsay, chat claims, or block updates NEVER upgrade to `shared_experience`.
 */
export function classifySharedMemoryProvenance(
  evidence: unknown,
  { ownerKey, ownerName = null }: { ownerKey: string; ownerName?: string | null },
): ProvenanceClassification {
  const ev = asRecord(evidence);
  if (!ev) {
    return {
      source: 'owner_told',
      verifiedCoParticipation: false,
      reason: 'no_co_participation_evidence',
      evidenceKey: null,
      evidenceSummary: null,
    };
  }
  const kind = String(ev.kind ?? '').trim().toLowerCase();
  if (!kind || REJECTED_WEAK_EVIDENCE_KINDS.has(kind)) {
    return {
      source: 'owner_told',
      verifiedCoParticipation: false,
      reason: kind ? `insufficient_evidence_${kind}` : 'missing_evidence_kind',
      evidenceKey: null,
      evidenceSummary: null,
    };
  }
  if (!VERIFIED_CO_PARTICIPATION_KINDS.has(kind)) {
    return {
      source: 'owner_told',
      verifiedCoParticipation: false,
      reason: `unsupported_evidence_${kind}`,
      evidenceKey: null,
      evidenceSummary: null,
    };
  }
  if (ev.verified !== true || (ev.server_confirmed !== true && ev.effects !== 'confirmed')) {
    return {
      source: 'owner_told',
      verifiedCoParticipation: false,
      reason: 'unverified_server_proof',
      evidenceKey: null,
      evidenceSummary: null,
    };
  }
  if (!evidenceMatchesOwner(ev, ownerKey, ownerName)) {
    return {
      source: 'owner_told',
      verifiedCoParticipation: false,
      reason: 'participant_mismatch',
      evidenceKey: null,
      evidenceSummary: null,
    };
  }
  const proofRef = String(ev.evidence_key ?? ev.evidenceKey ?? ev.proof_id ?? ev.receipt_id ?? ev.commitment_id ?? '').trim();
  const hasInvDelta = Boolean(asRecord(ev.inventory_delta) && Object.keys(asRecord(ev.inventory_delta)!).length > 0);
  if (!proofRef && !hasInvDelta) {
    return {
      source: 'owner_told',
      verifiedCoParticipation: false,
      reason: 'missing_proof_reference',
      evidenceKey: null,
      evidenceSummary: null,
    };
  }
  const evidenceKey = proofRef || `${kind}:${ownerKey}:${sha256Hex(JSON.stringify(ev.inventory_delta)).slice(0, 16)}`;
  return {
    source: 'shared_experience',
    verifiedCoParticipation: true,
    reason: `verified_${kind}`,
    evidenceKey,
    evidenceSummary: {
      kind,
      proof_id: evidenceKey,
      evidence_hash: sha256Hex(evidenceKey),
      server_confirmed: true,
    },
  };
}

export function formatSharedMemorySnippet(
  entry: SharedMemoryEntry,
  matchReason: 'topic' | 'location' | 'both' | 'recent',
  distance?: number,
): SharedMemorySnippet {
  const recallPrefix = entry.source === 'shared_experience' ? '我们一起经历过' : '你说过';
  const alreadyPrefixed = entry.text.startsWith(recallPrefix);
  const rendered = alreadyPrefixed ? entry.text : `${recallPrefix}：${entry.text}`;
  return {
    id: entry.id,
    lane: entry.lane,
    source: entry.source,
    recall_prefix: recallPrefix,
    attribution: entry.source,
    rendered,
    text: entry.text,
    tags: [...entry.tags],
    kind: entry.kind,
    dimension: entry.dimension,
    pos: entry.pos ? { ...entry.pos } : null,
    updated_at: entry.updatedAt,
    match_reason: matchReason,
    ...(distance !== undefined ? { distance: Math.round(distance * 10) / 10 } : {}),
  };
}

function tokenizeQuery(raw: string): string[] {
  const clean = raw.trim().toLowerCase();
  if (!clean) return [];
  const tokens = new Set<string>();
  for (const part of clean.split(/[\s,，。！？!?、：:;；()（）[\]【】"'“”‘’]+/)) {
    if (!part) continue;
    tokens.add(part);
    // Extract CJK bigrams for natural Chinese topic matching (e.g. "第一次见面" -> "第一", "一次", ...)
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

function topicScore(entry: SharedMemoryEntry, cleanQuery: string, queryTokens: string[], tagFilter: Set<string> | null): number {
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

function euclideanDistance(a: Point3, b: Point3): number {
  const dx = a.x - b.x;
  const dy = a.y - b.y;
  const dz = a.z - b.z;
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

function emptyPartition(worldScopeKey: string, ownerKey: string, now: number): SharedMemoryPartitionDoc {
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

function normalizePartitionDoc(raw: unknown, worldScopeKey: string, ownerKey: string, now: number): SharedMemoryPartitionDoc {
  const rec = asRecord(raw);
  if (!rec) return emptyPartition(worldScopeKey, ownerKey, now);
  const manual = Array.isArray(rec.manual)
    ? rec.manual.map((e) => normalizeEntry(e, 'manual')).filter((e): e is SharedMemoryEntry => e !== null)
    : [];
  const curated = Array.isArray(rec.curated)
    ? rec.curated.map((e) => normalizeEntry(e, 'curated')).filter((e): e is SharedMemoryEntry => e !== null)
    : [];
  const rawTomb = asRecord(rec.tombstones);
  const ids = Array.isArray(rawTomb?.ids) ? [...new Set(rawTomb.ids.map(String).filter(Boolean))] : [];
  const evidenceHashes = Array.isArray(rawTomb?.evidenceHashes)
    ? [...new Set(rawTomb.evidenceHashes.map(String).filter(Boolean))]
    : [];
  return {
    schemaVersion: SHARED_MEMORY_SCHEMA_VERSION,
    worldScopeKey: typeof rec.worldScopeKey === 'string' && rec.worldScopeKey ? rec.worldScopeKey : worldScopeKey,
    ownerKey: typeof rec.ownerKey === 'string' && rec.ownerKey ? rec.ownerKey : ownerKey,
    updatedAt: typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt) ? rec.updatedAt : now,
    manual,
    curated,
    tombstones: { ids, evidenceHashes },
  };
}

export class SharedMemoryStore {
  readonly dir: string | null;
  readonly clock: () => number;
  readonly curatedLimit: number;
  readonly onWarning: ((warning: UnknownRecord) => void) | null;
  private readonly partitions = new Map<string, SharedMemoryPartitionDoc>();
  private readonly corruptFiles = new Set<string>();
  private readonly writeChains = new Map<string, Promise<void>>();
  private worldIndexLoaded = false;
  private worldIndex = new Map<string, KnownWorldSignature>();

  constructor({ dir = null, clock = () => Date.now(), curatedLimit = DEFAULT_CURATED_LIMIT, onWarning }: SharedMemoryStoreOptions = {}) {
    this.dir = typeof dir === 'string' && dir.trim() ? dir.trim() : null;
    this.clock = clock;
    this.curatedLimit = Number.isSafeInteger(curatedLimit) && curatedLimit >= 1 ? curatedLimit : DEFAULT_CURATED_LIMIT;
    this.onWarning = typeof onWarning === 'function' ? onWarning : null;
  }

  private partitionMapKey(worldScopeKey: string, ownerKey: string): string {
    return `${worldScopeKey}\0${ownerKey}`;
  }

  private partitionFilePath(worldScopeKey: string, ownerKey: string): string | null {
    if (!this.dir) return null;
    const slug = sha256Hex(this.partitionMapKey(worldScopeKey, ownerKey)).slice(0, 24);
    return join(this.dir, 'shared-memories', `${slug}.json`);
  }

  private worldIndexFilePath(): string | null {
    if (!this.dir) return null;
    return join(this.dir, 'shared-memories', '_world-index.json');
  }

  private queueAtomicWrite(filePath: string, payload: string): void {
    if (this.corruptFiles.has(filePath)) return;
    const prev = this.writeChains.get(filePath) ?? Promise.resolve();
    const next = prev
      .catch(() => { /* continue queued writes after prior failure */ })
      .then(async () => {
        if (this.corruptFiles.has(filePath)) return;
        await mkdir(dirname(filePath), { recursive: true });
        const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`;
        await writeFile(tmpPath, payload, 'utf8');
        try {
          await rename(tmpPath, filePath);
        } catch (err) {
          await unlink(tmpPath).catch(() => { /* best-effort tmp cleanup */ });
          throw err;
        }
      });
    this.writeChains.set(filePath, next);
  }

  private persistPartition(worldScopeKey: string, ownerKey: string, doc: SharedMemoryPartitionDoc): void {
    const filePath = this.partitionFilePath(worldScopeKey, ownerKey);
    if (!filePath) return;
    this.queueAtomicWrite(filePath, JSON.stringify(doc, null, 2));
  }

  private persistWorldIndex(): void {
    const filePath = this.worldIndexFilePath();
    if (!filePath) return;
    const payload = JSON.stringify(
      {
        schemaVersion: SHARED_MEMORY_SCHEMA_VERSION,
        updatedAt: this.clock(),
        worlds: [...this.worldIndex.values()],
      },
      null,
      2,
    );
    this.queueAtomicWrite(filePath, payload);
  }

  private parseWorldIndexJson(raw: string, filePath: string): void {
    try {
      const parsed = asRecord(JSON.parse(raw));
      const rows = Array.isArray(parsed?.worlds) ? parsed.worlds : [];
      for (const row of rows) {
        const rec = asRecord(row);
        const scopeKey = typeof rec?.scopeKey === 'string' && rec.scopeKey ? rec.scopeKey : null;
        if (!rec || !scopeKey) continue;
        this.worldIndex.set(scopeKey, {
          scopeKey,
          seedHex: typeof rec.seedHex === 'string' && rec.seedHex ? rec.seedHex : null,
          host: typeof rec.host === 'string' && rec.host ? rec.host : '127.0.0.1',
          port: typeof rec.port === 'string' && rec.port ? rec.port : 'auto-lan',
          lanMotd: typeof rec.lanMotd === 'string' && rec.lanMotd ? rec.lanMotd : null,
          spawnPos: normalizePos(rec.spawnPos),
          explicitWorldKey: typeof rec.explicitWorldKey === 'string' && rec.explicitWorldKey ? rec.explicitWorldKey : null,
        });
      }
    } catch (err) {
      this.corruptFiles.add(filePath);
      this.onWarning?.({ code: 'shared_memory_corrupt_json', file: filePath, message: getErrorMessage(err) });
    }
  }

  async loadIndex(): Promise<KnownWorldSignature[]> {
    if (!this.worldIndexLoaded) {
      this.worldIndexLoaded = true;
      const filePath = this.worldIndexFilePath();
      if (filePath) {
        try {
          const raw = await readFile(filePath, 'utf8');
          this.parseWorldIndexJson(raw, filePath);
        } catch (err) {
          const code = asRecord(err)?.code;
          if (code !== 'ENOENT') {
            this.onWarning?.({ code: 'shared_memory_read_error', file: filePath, message: getErrorMessage(err) });
          }
        }
      }
    }
    return [...this.worldIndex.values()];
  }

  listKnownWorldsSync(): KnownWorldSignature[] {
    if (!this.worldIndexLoaded) {
      this.worldIndexLoaded = true;
      const filePath = this.worldIndexFilePath();
      if (filePath) {
        try {
          const raw = readFileSync(filePath, 'utf8');
          this.parseWorldIndexJson(raw, filePath);
        } catch (err) {
          const code = asRecord(err)?.code;
          if (code !== 'ENOENT') {
            this.onWarning?.({ code: 'shared_memory_read_error', file: filePath, message: getErrorMessage(err) });
          }
        }
      }
    }
    return [...this.worldIndex.values()];
  }

  recordWorldSignatureSync(sig: KnownWorldSignature): void {
    this.listKnownWorldsSync();
    if (!sig.scopeKey) return;
    const prev = this.worldIndex.get(sig.scopeKey);
    const next: KnownWorldSignature = {
      scopeKey: sig.scopeKey,
      seedHex: sig.seedHex ?? null,
      host: sig.host || '127.0.0.1',
      port: sig.port || 'auto-lan',
      lanMotd: sig.lanMotd ?? null,
      spawnPos: sig.spawnPos ? { ...sig.spawnPos } : null,
      explicitWorldKey: sig.explicitWorldKey ?? null,
    };
    if (prev && JSON.stringify(prev) === JSON.stringify(next)) return;
    this.worldIndex.set(sig.scopeKey, next);
    this.persistWorldIndex();
  }

  async loadPartition(worldScopeKey: string, ownerKey: string): Promise<SharedMemoryPartitionDoc> {
    const mapKey = this.partitionMapKey(worldScopeKey, ownerKey);
    const existing = this.partitions.get(mapKey);
    if (existing) return existing;
    const filePath = this.partitionFilePath(worldScopeKey, ownerKey);
    let doc = emptyPartition(worldScopeKey, ownerKey, this.clock());
    if (filePath) {
      try {
        const raw = await readFile(filePath, 'utf8');
        doc = normalizePartitionDoc(JSON.parse(raw), worldScopeKey, ownerKey, this.clock());
      } catch (err) {
        const code = asRecord(err)?.code;
        if (code !== 'ENOENT') {
          this.corruptFiles.add(filePath);
          this.onWarning?.({ code: 'shared_memory_corrupt_json', file: filePath, message: getErrorMessage(err) });
        }
      }
    }
    this.partitions.set(mapKey, doc);
    return doc;
  }

  private loadPartitionSync(worldScopeKey: string, ownerKey: string): SharedMemoryPartitionDoc {
    const mapKey = this.partitionMapKey(worldScopeKey, ownerKey);
    const existing = this.partitions.get(mapKey);
    if (existing) return existing;
    const filePath = this.partitionFilePath(worldScopeKey, ownerKey);
    let doc = emptyPartition(worldScopeKey, ownerKey, this.clock());
    if (filePath) {
      try {
        const raw = readFileSync(filePath, 'utf8');
        doc = normalizePartitionDoc(JSON.parse(raw), worldScopeKey, ownerKey, this.clock());
      } catch (err) {
        const code = asRecord(err)?.code;
        if (code !== 'ENOENT') {
          this.corruptFiles.add(filePath);
          this.onWarning?.({ code: 'shared_memory_corrupt_json', file: filePath, message: getErrorMessage(err) });
        }
      }
    }
    this.partitions.set(mapKey, doc);
    return doc;
  }

  private assertScopeArgs(worldScopeKey: string, ownerKey: string): void {
    if (!worldScopeKey || !worldScopeKey.trim()) {
      throw new ContractError(E.BAD_ARGUMENT, 'Shared memory requires a confirmed worldScopeKey.');
    }
    if (!ownerKey || !ownerKey.trim()) {
      throw new ContractError(E.BAD_ARGUMENT, 'Shared memory requires a confirmed ownerKey.');
    }
  }

  private saveManualIntoDoc(doc: SharedMemoryPartitionDoc, input: SaveSharedMemoryInput) {
    const text = cleanText(input.text);
    if (!text) throw new ContractError(E.BAD_ARGUMENT, 'Shared memory text must be non-empty.');
    const now = this.clock();
    const provenance = classifySharedMemoryProvenance(input.evidence, {
      ownerKey: input.ownerKey,
      ownerName: input.ownerName ?? null,
    });
    const id =
      typeof input.id === 'string' && input.id.trim()
        ? input.id.trim().slice(0, 64)
        : `manual-${sha256Hex(`${input.worldScopeKey}|${input.ownerKey}|${text}`).slice(0, 12)}`;
    const existingIdx = doc.manual.findIndex((e) => e.id === id);
    const prev = existingIdx >= 0 ? doc.manual[existingIdx] : null;
    // Never upgrade an existing owner_told entry to shared_experience without fresh verified co-participation proof.
    const finalSource: SharedMemorySource =
      provenance.verifiedCoParticipation ? 'shared_experience' : prev?.source === 'shared_experience' ? 'shared_experience' : 'owner_told';
    const entry: SharedMemoryEntry = {
      id,
      lane: 'manual',
      source: finalSource,
      text,
      tags: normalizeTags(input.tags),
      kind: typeof input.kind === 'string' && input.kind.trim() ? input.kind.trim() : 'manual_note',
      dimension: typeof input.dimension === 'string' && input.dimension.trim() ? input.dimension.trim() : null,
      pos: normalizePos(input.pos),
      evidenceKey: provenance.verifiedCoParticipation ? provenance.evidenceKey : prev?.evidenceKey ?? null,
      evidenceSummary: provenance.verifiedCoParticipation ? provenance.evidenceSummary : prev?.evidenceSummary ?? null,
      ownerName: typeof input.ownerName === 'string' && input.ownerName.trim() ? input.ownerName.trim() : prev?.ownerName ?? null,
      createdAt: prev?.createdAt ?? now,
      updatedAt: now,
      ...(input.meta ? { meta: { ...input.meta } } : {}),
    };
    if (existingIdx >= 0) doc.manual[existingIdx] = entry;
    else doc.manual.push(entry);
    doc.updatedAt = now;
    this.persistPartition(input.worldScopeKey, input.ownerKey, doc);
    return {
      ok: true as const,
      worldScopeKey: input.worldScopeKey,
      ownerKey: input.ownerKey,
      provenanceReason: provenance.reason,
      entry: { ...entry, tags: [...entry.tags], pos: entry.pos ? { ...entry.pos } : null },
      snippet: formatSharedMemorySnippet(entry, 'recent'),
    };
  }

  async saveManual(input: SaveSharedMemoryInput) {
    this.assertScopeArgs(input.worldScopeKey, input.ownerKey);
    const doc = await this.loadPartition(input.worldScopeKey, input.ownerKey);
    return this.saveManualIntoDoc(doc, input);
  }

  saveManualSync(input: SaveSharedMemoryInput) {
    this.assertScopeArgs(input.worldScopeKey, input.ownerKey);
    const doc = this.loadPartitionSync(input.worldScopeKey, input.ownerKey);
    return this.saveManualIntoDoc(doc, input);
  }

  private recordCuratedIntoDoc(
    doc: SharedMemoryPartitionDoc,
    input: SaveSharedMemoryInput,
    text: string,
    provenance: ProvenanceClassification,
  ) {
    const evidenceKey = provenance.evidenceKey!;
    const evidenceHash = sha256Hex(evidenceKey);
    const id =
      typeof input.id === 'string' && input.id.trim()
        ? input.id.trim().slice(0, 64)
        : `curated-${evidenceHash.slice(0, 12)}`;
    if (doc.tombstones.ids.includes(id) || doc.tombstones.evidenceHashes.includes(evidenceHash)) {
      return { ok: false as const, skipped: true as const, reason: 'tombstoned' };
    }
    const existingIdx = doc.curated.findIndex((e) => e.id === id || (e.evidenceKey && e.evidenceKey === evidenceKey));
    if (existingIdx >= 0) {
      const existing = doc.curated[existingIdx];
      return {
        ok: true as const,
        skipped: true as const,
        duplicate: true as const,
        reason: 'duplicate_evidence',
        worldScopeKey: input.worldScopeKey,
        ownerKey: input.ownerKey,
        entry: { ...existing, tags: [...existing.tags], pos: existing.pos ? { ...existing.pos } : null },
      };
    }
    const now = this.clock();
    const entry: SharedMemoryEntry = {
      id,
      lane: 'curated',
      source: 'shared_experience',
      text,
      tags: normalizeTags(input.tags),
      kind: typeof input.kind === 'string' && input.kind.trim() ? input.kind.trim() : 'shared_moment',
      dimension: typeof input.dimension === 'string' && input.dimension.trim() ? input.dimension.trim() : null,
      pos: normalizePos(input.pos),
      evidenceKey,
      evidenceSummary: provenance.evidenceSummary,
      ownerName: typeof input.ownerName === 'string' && input.ownerName.trim() ? input.ownerName.trim() : null,
      createdAt: now,
      updatedAt: now,
      ...(input.meta ? { meta: { ...input.meta } } : {}),
    };
    doc.curated.push(entry);

    // Evict ONLY from curated bucket when exceeding curatedLimit — manual entries are never evicted.
    if (doc.curated.length > this.curatedLimit) {
      const priorityOf = (e: SharedMemoryEntry): number =>
        typeof e.meta?.priority === 'number' && Number.isFinite(e.meta.priority) ? e.meta.priority : 0;
      doc.curated.sort((a, b) => priorityOf(a) - priorityOf(b) || a.updatedAt - b.updatedAt || a.createdAt - b.createdAt);
      doc.curated.splice(0, doc.curated.length - this.curatedLimit);
    }
    doc.updatedAt = now;
    this.persistPartition(input.worldScopeKey, input.ownerKey, doc);
    return {
      ok: true as const,
      skipped: false as const,
      duplicate: false as const,
      worldScopeKey: input.worldScopeKey,
      ownerKey: input.ownerKey,
      entry: { ...entry, tags: [...entry.tags], pos: entry.pos ? { ...entry.pos } : null },
    };
  }

  async recordCurated(input: SaveSharedMemoryInput) {
    this.assertScopeArgs(input.worldScopeKey, input.ownerKey);
    const text = cleanText(input.text);
    if (!text) throw new ContractError(E.BAD_ARGUMENT, 'Curated shared memory text must be non-empty.');
    const provenance = classifySharedMemoryProvenance(input.evidence, {
      ownerKey: input.ownerKey,
      ownerName: input.ownerName ?? null,
    });
    if (!provenance.verifiedCoParticipation || !provenance.evidenceKey) {
      return { ok: false as const, skipped: true as const, reason: provenance.reason };
    }
    const doc = await this.loadPartition(input.worldScopeKey, input.ownerKey);
    return this.recordCuratedIntoDoc(doc, input, text, provenance);
  }

  recordCuratedSync(input: SaveSharedMemoryInput) {
    this.assertScopeArgs(input.worldScopeKey, input.ownerKey);
    const text = cleanText(input.text);
    if (!text) throw new ContractError(E.BAD_ARGUMENT, 'Curated shared memory text must be non-empty.');
    const provenance = classifySharedMemoryProvenance(input.evidence, {
      ownerKey: input.ownerKey,
      ownerName: input.ownerName ?? null,
    });
    if (!provenance.verifiedCoParticipation || !provenance.evidenceKey) {
      return { ok: false as const, skipped: true as const, reason: provenance.reason };
    }
    const doc = this.loadPartitionSync(input.worldScopeKey, input.ownerKey);
    return this.recordCuratedIntoDoc(doc, input, text, provenance);
  }

  private recallFromDoc(doc: SharedMemoryPartitionDoc, input: RecallSharedMemoryInput) {
    const cleanQuery = String(input.query ?? '').trim().toLowerCase();
    const queryTokens = tokenizeQuery(cleanQuery);
    const tagList = normalizeTags(input.tags ?? undefined);
    const tagFilter = tagList.length > 0 ? new Set(tagList.map((t) => t.toLowerCase())) : null;
    const queryPos = normalizePos(input.pos);
    const queryDim = typeof input.dimension === 'string' && input.dimension.trim() ? input.dimension.trim() : null;
    const radius =
      typeof input.radius === 'number' && Number.isFinite(input.radius) && input.radius > 0
        ? Math.min(256, input.radius)
        : DEFAULT_LOCATION_RADIUS;
    const limit =
      typeof input.limit === 'number' && Number.isSafeInteger(input.limit)
        ? Math.max(1, Math.min(MAX_RECALL_LIMIT, input.limit))
        : DEFAULT_RECALL_LIMIT;
    const lane = input.lane === 'manual' || input.lane === 'curated' ? input.lane : 'all';

    const pool: SharedMemoryEntry[] = [];
    if (lane === 'all' || lane === 'manual') pool.push(...doc.manual);
    if (lane === 'all' || lane === 'curated') pool.push(...doc.curated);

    const hasTopicFilter = Boolean(cleanQuery || (tagFilter && tagFilter.size > 0));
    const hasLocationFilter = Boolean(queryPos);

    const scored: Array<{ entry: SharedMemoryEntry; score: number; reason: 'topic' | 'location' | 'both' | 'recent'; distance?: number }> = [];

    for (const entry of pool) {
      if (doc.tombstones.ids.includes(entry.id)) continue;
      if (queryDim && entry.dimension && entry.dimension !== queryDim && hasLocationFilter) continue;

      const tScore = hasTopicFilter ? topicScore(entry, cleanQuery, queryTokens, tagFilter) : 0;
      let lScore = 0;
      let dist: number | undefined;
      if (hasLocationFilter && queryPos && entry.pos) {
        if (!queryDim || !entry.dimension || entry.dimension === queryDim) {
          const d = euclideanDistance(queryPos, entry.pos);
          if (d <= radius) {
            dist = d;
            lScore = Math.max(4, Math.round(24 * (1 - d / (radius + 1))));
          }
        }
      }

      if (hasTopicFilter && hasLocationFilter) {
        if (tScore <= 0 && lScore <= 0) continue;
        const reason = tScore > 0 && lScore > 0 ? 'both' : tScore > 0 ? 'topic' : 'location';
        scored.push({ entry, score: tScore + lScore, reason, distance: dist });
      } else if (hasTopicFilter) {
        if (tScore <= 0) continue;
        scored.push({ entry, score: tScore, reason: 'topic' });
      } else if (hasLocationFilter) {
        if (lScore <= 0) continue;
        scored.push({ entry, score: lScore, reason: 'location', distance: dist });
      } else {
        scored.push({ entry, score: 1, reason: 'recent' });
      }
    }

    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (a.entry.lane !== b.entry.lane) return a.entry.lane === 'manual' ? -1 : 1;
      return b.entry.updatedAt - a.entry.updatedAt || a.entry.id.localeCompare(b.entry.id);
    });

    const sliced = scored.slice(0, limit);
    return {
      ok: true as const,
      worldScopeKey: doc.worldScopeKey,
      ownerKey: doc.ownerKey,
      matched: scored.length,
      manualCount: doc.manual.length,
      curatedCount: doc.curated.length,
      results: sliced.map((s) => formatSharedMemorySnippet(s.entry, s.reason, s.distance)),
    };
  }

  async recallScoped(input: RecallSharedMemoryInput) {
    this.assertScopeArgs(input.worldScopeKey, input.ownerKey);
    const doc = await this.loadPartition(input.worldScopeKey, input.ownerKey);
    return this.recallFromDoc(doc, input);
  }

  recallScopedSync(input: RecallSharedMemoryInput) {
    this.assertScopeArgs(input.worldScopeKey, input.ownerKey);
    const doc = this.loadPartitionSync(input.worldScopeKey, input.ownerKey);
    return this.recallFromDoc(doc, input);
  }

  async getPartitionCounts({ worldScopeKey, ownerKey }: { worldScopeKey: string; ownerKey: string }) {
    this.assertScopeArgs(worldScopeKey, ownerKey);
    const doc = await this.loadPartition(worldScopeKey, ownerKey);
    return {
      manual: doc.manual.length,
      curated: doc.curated.length,
      tombstones: doc.tombstones.ids.length + doc.tombstones.evidenceHashes.length,
    };
  }

  async flush(): Promise<void> {
    const pending = [...this.writeChains.values()];
    if (pending.length === 0) return;
    await Promise.allSettled(pending);
  }
}
