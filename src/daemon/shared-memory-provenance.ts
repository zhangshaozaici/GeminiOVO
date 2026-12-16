import {
  isIdTombstonedInDoc,
  isTombstonedInDoc,
  sha256Hex,
  type SharedMemoryEntry,
  type SharedMemoryPartitionDoc,
  type SharedMemorySource,
} from './shared-memory-forget.js';
import { asRecord, type Point3, type UnknownRecord } from './types.js';

export interface SharedMemorySnippet {
  id: string;
  lane: 'manual' | 'curated';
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
  return false;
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

/**
 * Verifies external manual remember evidence strictly against local curated co-participation
 * facts in the same world+owner partition. External `tags` are NEVER used as proof signals;
 * only verifiable content in `text` itself is checked against the matched local fact.
 */
export function verifyLocalCoParticipationFact(
  doc: SharedMemoryPartitionDoc,
  evidence: unknown,
  text: string,
  { ownerKey, ownerName = null }: { ownerKey: string; ownerName?: string | null },
): ProvenanceClassification {
  const base = classifySharedMemoryProvenance(evidence, { ownerKey, ownerName });
  if (!base.verifiedCoParticipation || !base.evidenceKey) return base;

  const ev = asRecord(evidence);
  const kind = String(ev?.kind ?? '').trim().toLowerCase();
  const proofRef = String(
    ev?.evidence_key ?? ev?.evidenceKey ?? ev?.proof_id ?? ev?.receipt_id ?? ev?.commitment_id ?? '',
  ).trim();
  if (!kind || !proofRef) {
    return {
      source: 'owner_told',
      verifiedCoParticipation: false,
      reason: 'missing_local_proof_reference',
      evidenceKey: null,
      evidenceSummary: null,
    };
  }

  const scope = { worldScopeKey: doc.worldScopeKey, ownerKey: doc.ownerKey };
  if (isTombstonedInDoc(doc.tombstones, { evidenceKey: proofRef }, scope)) {
    return {
      source: 'owner_told',
      verifiedCoParticipation: false,
      reason: 'tombstoned',
      evidenceKey: proofRef,
      evidenceSummary: null,
    };
  }

  const matched = doc.curated.find((entry) => {
    if (entry.source !== 'shared_experience') return false;
    if (isIdTombstonedInDoc(doc, entry.id)) return false;
    if (entry.evidenceKey && isTombstonedInDoc(doc.tombstones, { evidenceKey: entry.evidenceKey }, scope)) return false;
    const idMatches = entry.evidenceKey === proofRef || entry.id === proofRef;
    if (!idMatches) return false;
    const entryKind = String(entry.evidenceSummary?.kind ?? entry.kind ?? '').trim().toLowerCase();
    return entryKind === kind;
  });
  if (!matched) {
    return {
      source: 'owner_told',
      verifiedCoParticipation: false,
      reason: 'unverified_external_proof',
      evidenceKey: null,
      evidenceSummary: null,
    };
  }

  const textLower = text.toLowerCase();
  const matchedTextLower = matched.text.toLowerCase();

  const factCount = typeof matched.meta?.count === 'number' && Number.isFinite(matched.meta.count) ? matched.meta.count : null;
  if (factCount !== null) {
    const claimedNums = [...text.matchAll(/\d+/g)].map((m) => Number(m[0])).filter(Number.isFinite);
    if (claimedNums.length > 0 && !claimedNums.includes(factCount)) {
      return {
        source: 'owner_told',
        verifiedCoParticipation: false,
        reason: 'local_proof_count_mismatch',
        evidenceKey: null,
        evidenceSummary: null,
      };
    }
  }

  const factSignals: string[] = [];
  const metaItem = typeof matched.meta?.item === 'string' ? matched.meta.item.trim().toLowerCase() : '';
  if (metaItem) factSignals.push(metaItem);
  for (const tag of matched.tags) {
    const t = tag.trim().toLowerCase();
    if (t.length >= 2 && matchedTextLower.includes(t) && !factSignals.includes(t)) {
      factSignals.push(t);
    }
  }
  if (factSignals.length > 0 && !factSignals.some((sig) => textLower.includes(sig))) {
    return {
      source: 'owner_told',
      verifiedCoParticipation: false,
      reason: 'local_proof_content_mismatch',
      evidenceKey: null,
      evidenceSummary: null,
    };
  }
  if (factSignals.length === 0 && !textLower.includes(matchedTextLower) && !matchedTextLower.includes(textLower)) {
    return {
      source: 'owner_told',
      verifiedCoParticipation: false,
      reason: 'local_proof_content_mismatch',
      evidenceKey: null,
      evidenceSummary: null,
    };
  }

  return {
    ...base,
    reason: `local_fact_verified_${kind}`,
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
