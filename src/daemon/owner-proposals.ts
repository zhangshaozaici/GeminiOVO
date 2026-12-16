import { ContractError, ERROR_CODES as E } from '../contracts/index.js';

export type OwnerProposalKind =
  | 'protection_zone'
  | 'detour'
  | 'enroute_opportunity'
  | 'facility'
  | 'private_chest'
  | string;

export type OwnerProposalStatus =
  | 'pending'
  | 'confirmed'
  | 'rejected'
  | 'superseded'
  | 'expired'
  | 'cancelled';

export interface OwnerProposalRecord<TPayload = Record<string, unknown>> {
  id: string;
  kind: OwnerProposalKind;
  subject: string;
  ownerKey: string;
  ownerName: string | null;
  worldKey: string;
  dimension: string;
  epoch: number;
  summary: string;
  payload: TPayload;
  status: OwnerProposalStatus;
  createdAt: number;
  resolvedAt: number | null;
  supersededById?: string | null;
  supersedesKind?: OwnerProposalKind | null;
  supersedesSubject?: string | null;
  targetKey?: string | null;
  supersedesTargetKey?: string | null;
  supersedesPurpose?: string | null;
  hasAmbiguousSupersede?: boolean;
  blocksBareExplicitConfirm?: boolean;
  resolutionReason?: string | null;
}

export interface ProposeOwnerActionInput<TPayload = Record<string, unknown>> {
  ownerKey: string;
  ownerName?: string | null;
  worldKey: string;
  worldVerified: boolean;
  dimension: string;
  epoch: number;
  kind: OwnerProposalKind;
  subject: string;
  summary: string;
  payload: TPayload;
  targetKey?: string | null;
  now?: number;
}

export interface ProposeOwnerActionResult<TPayload = Record<string, unknown>> {
  proposal: OwnerProposalRecord<TPayload>;
  superseded: OwnerProposalRecord | null;
}

export interface HandleOwnerReplyInput {
  ownerKey: string | null;
  text: string;
  worldKey: string | null;
  worldVerified: boolean;
  epoch: number;
  proposalId?: string | null;
  now?: number;
}

export type OwnerReplyOutcome =
  | 'confirmed'
  | 'rejected'
  | 'ignored'
  | 'duplicate'
  | 'blocked';

export interface HandleOwnerReplyResult {
  outcome: OwnerReplyOutcome;
  reason: string;
  proposal: OwnerProposalRecord | null;
  supersededId?: string | null;
}

const MAX_RECENT_RESOLVED = 64;
const PROPOSAL_ID_RE = /\b(prop_\d+_[a-z0-9]+)\b/i;

const QUESTION_OR_HEDGE_RE = /[？?]|(?:吗|呢|什么|啥|是不是|行不行|好不好|可不可以|但是|不过|先等等|再想想)$/;

const CONFIRM_CORE_RE = /^(?:确认|同意|批准|准了|好的|好啊|好呀|好吧|好|行啊|行呀|行吧|行|可以的|可以|没问题|就按这个|就这样|按这个来|照这个来|嗯(?:好的|行|可以|确认)?|是的(?:确认)?|confirm(?:ed)?|approve(?:d)?|yes|ok(?:ay)?|agree(?:d)?|sounds good|go ahead)$/i;

const REJECT_CORE_RE = /^(?:取消|算了|不用了|不用|不要了|不要|不行|不同意|拒绝|先别|别圈了?|别设了?|不保护了?|先不了?|不确认|不用管(?:它|了)?|不收了?|不用收了?|先别收|别收了?|继续走(?:吧)?|cancel|reject(?:ed)?|deny|denied|no|nope|never\s*mind|don'?t)$/i;

const MULTI_SUBJECT_GENERIC_RE = /^(?:(?:两个|两件|全都?|都)(?:行|好|可以|确认|同意|要|来|吧|啊)+|(?:都|全)确认|both|all)$/i;
const ACTION_CONFIRM_RE = /^(?:(?:顺路|顺便|帮我|帮忙)\s*)?(?:收割|收|割|采|摘)(?:一下|了)?\s*([^\s，,。！!？?]{0,8}?)(?:吧|啊|呀|了)*$/i;
const CASUAL_PRAISE_GUARD_RE = /(?:真|挺|很|太|得|天气|建|房子|木头|风景|今天|刚才|我觉得|好玩|好看|我|你)/;

const CONFIRM_PREFIX_RE = /^(?:(?:好的?|行|可以|嗯|同意|批准|确认)[，,\s]*)+/i;
const CONFIRM_SUFFIX_RE = /[，,\s]*(?:吧|啊|呀|的|了|谢谢|确认|同意|行|好|可以|ok|yes)+$/i;
const REJECT_PREFIX_RE = /^(?:(?:不|先别|别|取消|拒绝|不用|不要|算了)[，,\s]*)+/i;

const DUPLICATE_REPLY_WINDOW_MS = 30_000;
const CASUAL_CONFIRM_LEAD_RE = /^(?:好的?|行|可以)[，,\s]+(.+)$/i;
const DIRECTIVE_REST_RE = /^(?:回|去|来|跟|挖|采|砍|建|造|放|拿|找|看|走|停|别|帮我(?:挖|采|砍|建|造|拿|找|带|打|烧))/;
const PROPOSAL_TARGET_HINT_RE = /(?:确认|同意|批准|取消|拒绝|顺路|顺便|收麦|收割|保护区|保护|公用|设施|私人|私箱|箱子|熔炉|工作台|protection|zone|facility|chest|detour|wheat|harvest)/i;

const TARGET_ACTION_PREFIX_RE = /^(?:(?:使用|用|开|打开|访问|设为|设置|标记|开启|这个|那个|该)\s*)+/;
const FACILITY_COMMON_GENERIC = new Set(['公用', '设施', '公用设施', 'facility']);
const FACILITY_STORAGE_GENERIC = new Set(['箱子', '公用箱', '储物箱', '存放箱', 'chest', 'storage']);
const FACILITY_FURNACE_GENERIC = new Set(['熔炉', '公用熔炉', '炉子', '高炉', '烟熏炉', 'furnace']);
const FACILITY_CRAFT_GENERIC = new Set(['工作台', '公用工作台', '合成台', 'crafting', 'craft']);
const FACILITY_PURPOSE_GENERIC: Readonly<Record<string, ReadonlySet<string>>> = Object.freeze({
  storage: FACILITY_STORAGE_GENERIC,
  dropoff: FACILITY_STORAGE_GENERIC,
  furnace: FACILITY_FURNACE_GENERIC,
  smelt: FACILITY_FURNACE_GENERIC,
  craft: FACILITY_CRAFT_GENERIC,
});
const PRIVATE_CHEST_GENERIC = new Set(['私人', '私箱', '私人箱', '私人箱子', '箱子', 'private', 'chest']);

const ZONE_GENERIC = new Set(['保护区', '保护', '范围', '边界', 'protection', 'zone']);
const HARVEST_GENERIC = new Set(['顺路', '绕路', '收', '收割', '收一下', '收作物', '收庄稼', 'detour', 'harvest']);

function harvestTarget(text: string): string {
  const crop = text.replace(/^(?:顺路|顺便|帮我|帮忙)?\s*(?:收割|收|割|采|摘)(?:一下)?\s*/, '').trim();
  return /^(?:麦|麦子|小麦|麦田|wheat)$/.test(crop) ? 'wheat' : crop;
}

function cleanReplyText(raw: string): string {
  return String(raw ?? '')
    .trim()
    .replace(/^(?:喂|哎|伙伴|小助手|bot)[，,：:\s]+/i, '')
    .replace(/[。！!.~～\s]+$/g, '')
    .trim();
}

function classifyReplyIntent(raw: string): {
  intent: 'confirm' | 'reject' | null;
  explicitId: string | null;
  targetText: string;
  isBareGeneric: boolean;
  isMultiSubject: boolean;
} {
  const cleaned = cleanReplyText(raw);
  if (!cleaned || QUESTION_OR_HEDGE_RE.test(cleaned)) {
    return { intent: null, explicitId: null, targetText: '', isBareGeneric: false, isMultiSubject: false };
  }
  const idMatch = cleaned.match(PROPOSAL_ID_RE);
  const explicitId = idMatch ? idMatch[1] : null;
  const withoutId = explicitId ? cleaned.replace(PROPOSAL_ID_RE, '').trim() : cleaned;

  if (MULTI_SUBJECT_GENERIC_RE.test(withoutId) ||
      /.+(?:和|跟|与|、|以及).+都(?:行|可以|好|确认|同意|要)$/.test(withoutId)) {
    return { intent: 'confirm', explicitId: null, targetText: '', isBareGeneric: true, isMultiSubject: true };
  }
  if (CONFIRM_CORE_RE.test(withoutId)) {
    const bare = /^(?:好|好的|好啊|好呀|好吧|行|行啊|行呀|行吧|可以|可以的|嗯|ok|okay|yes)$/i.test(withoutId) && !explicitId;
    return { intent: 'confirm', explicitId, targetText: '', isBareGeneric: bare, isMultiSubject: false };
  }
  if (REJECT_CORE_RE.test(withoutId)) {
    return { intent: 'reject', explicitId, targetText: '', isBareGeneric: !explicitId, isMultiSubject: false };
  }

  // Allow short targeted confirmations/rejections like "确认保护区", "收麦子行", "收吧", "顺路收麦子", "取消保护区"
  if (withoutId.length <= 24) {
    if (
      withoutId.length <= 14 &&
      !CASUAL_PRAISE_GUARD_RE.test(withoutId) &&
      (/(?:吧|啊|呀|了)$/.test(withoutId) || /^(?:顺路|顺便|帮我|帮忙)/.test(withoutId)) &&
      ACTION_CONFIRM_RE.test(withoutId)
    ) {
      const target = withoutId.replace(/[吧啊呀了]+$/g, '').trim();
      return { intent: 'confirm', explicitId, targetText: target || '收', isBareGeneric: false, isMultiSubject: false };
    }
    const confirmLead = /^(?:确认|同意|批准|就按|按这个|好的?|行|可以)[，,\s]*(.+)$/i.exec(withoutId);
    if (confirmLead && confirmLead[1]) {
      const rest = confirmLead[1].replace(CONFIRM_SUFFIX_RE, '').trim();
      const isCasualDirective =
        CASUAL_CONFIRM_LEAD_RE.test(withoutId) &&
        DIRECTIVE_REST_RE.test(rest) &&
        !PROPOSAL_TARGET_HINT_RE.test(rest);
      if (rest && rest.length <= 16 && !isCasualDirective) {
        return { intent: 'confirm', explicitId, targetText: rest, isBareGeneric: false, isMultiSubject: false };
      }
    }
    const confirmTrail = /^(.+?)[，,\s]*(?:确认|同意|行|行啊|好|好的|好啊|可以|没问题|ok|yes)$/i.exec(withoutId);
    if (confirmTrail && confirmTrail[1]) {
      const rest = confirmTrail[1].replace(CONFIRM_PREFIX_RE, '').trim();
      // Guard against casual praise like "今天天气真好" / "这房子建得真可以"
      if (rest && rest.length <= 14 && !CASUAL_PRAISE_GUARD_RE.test(rest)) {
        return { intent: 'confirm', explicitId, targetText: rest, isBareGeneric: false, isMultiSubject: false };
      }
    }
    // Single-clause rejections only; never swallow multi-clause directives like "别走了，来这边" / "别挖了，回家"
    if (!/[，,；;。！!]/.test(withoutId)) {
      const rejectLead = /^(?:取消|拒绝|不要|不用|先别|别)\s*(.+)$/i.exec(withoutId);
      if (rejectLead && rejectLead[1]) {
        const rest = rejectLead[1].replace(REJECT_PREFIX_RE, '').replace(/[了啊吧呀]+$/g, '').trim();
        if (rest && rest.length <= 16) {
          return { intent: 'reject', explicitId, targetText: rest, isBareGeneric: false, isMultiSubject: false };
        }
      }
    }
  }

  return { intent: null, explicitId, targetText: '', isBareGeneric: false, isMultiSubject: false };
}

function formatPosKey(raw: unknown): string | null {
  if (!raw || typeof raw !== 'object') return null;
  const p = raw as Record<string, unknown>;
  if (typeof p.x === 'number' && typeof p.y === 'number' && typeof p.z === 'number') {
    return `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
  }
  return null;
}

function formatSortedPosPair(pos: unknown, partnerPos?: unknown): string | null {
  const a = formatPosKey(pos);
  const b = formatPosKey(partnerPos);
  if (a && b && a !== b) return a < b ? `${a}+${b}` : `${b}+${a}`;
  return a ?? b ?? null;
}

function formatFacilityCanonicalKey(raw: unknown, defaultDim: string): string | null {
  if (!raw || typeof raw !== 'object') return null;
  const f = raw as Record<string, unknown>;
  const dim = typeof f.dimension === 'string' && f.dimension.trim() ? f.dimension.trim() : defaultDim;
  const purpose = typeof f.purpose === 'string' && f.purpose.trim() ? f.purpose.trim().toLowerCase() : 'any';
  const posKey = formatSortedPosPair(f.pos, f.partnerPos);
  if (!posKey) return null;
  return `${dim}|${purpose}|${posKey}`;
}

function extractProposalTargetKey(kind: OwnerProposalKind, defaultDim: string, payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null;
  const rec = payload as Record<string, unknown>;

  const priv =
    (rec.privateChest && typeof rec.privateChest === 'object' ? (rec.privateChest as Record<string, unknown>) : null) ??
    (rec.chest && typeof rec.chest === 'object' ? (rec.chest as Record<string, unknown>) : null);
  if (priv || kind === 'private_chest') {
    const dim = typeof priv?.dimension === 'string' && priv.dimension.trim() ? priv.dimension.trim() : defaultDim;
    const pair = formatSortedPosPair(priv?.pos ?? rec.pos ?? rec.targetPos, priv?.partnerPos ?? rec.partnerPos);
    if (pair) return `private_chest:${dim}|${pair}`;
  }

  const facility = rec.facility && typeof rec.facility === 'object' ? (rec.facility as Record<string, unknown>) : null;
  if (facility) {
    const fk = formatFacilityCanonicalKey(facility, defaultDim);
    if (fk) return `facility:${fk}`;
  }

  const zone = rec.zone && typeof rec.zone === 'object' ? (rec.zone as Record<string, unknown>) : null;
  if (zone) {
    const zoneDim = typeof zone.dimension === 'string' && zone.dimension.trim() ? zone.dimension.trim() : defaultDim;
    const min = formatPosKey(zone.min);
    const max = formatPosKey(zone.max);
    const bounds = min && max ? `${min}..${max}` : formatPosKey(zone.center) ?? 'none';
    const rawFacs = Array.isArray(rec.facilities) ? rec.facilities : [];
    const facs = rawFacs
      .map((f) => formatFacilityCanonicalKey(f, zoneDim))
      .filter((x): x is string => Boolean(x))
      .sort();
    return `zone:${zoneDim}|${bounds}|facs=[${facs.join(',')}]`;
  }

  const direct = formatSortedPosPair(rec.pos ?? rec.targetPos, rec.partnerPos);
  if (direct) {
    const taskPart = typeof rec.task === 'string' ? rec.task : typeof rec.mode === 'string' ? rec.mode : '';
    return `${kind}:${defaultDim}|${taskPart}|${direct}`;
  }
  return null;
}

function normalizeTargetText(text: string): string {
  return text.trim().replace(TARGET_ACTION_PREFIX_RE, '').trim();
}

function extractFacilityPurpose(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null;
  const rec = payload as Record<string, unknown>;
  const facility = rec.facility && typeof rec.facility === 'object' ? (rec.facility as Record<string, unknown>) : null;
  const raw = facility?.purpose ?? rec.purpose;
  return typeof raw === 'string' && raw.trim() ? raw.trim().toLowerCase() : null;
}

function isVec3Obj(v: unknown): v is { x: number; y: number; z: number } {
  if (!v || typeof v !== 'object') return false;
  const r = v as Record<string, unknown>;
  return (
    typeof r.x === 'number' &&
    Number.isFinite(r.x) &&
    typeof r.y === 'number' &&
    Number.isFinite(r.y) &&
    typeof r.z === 'number' &&
    Number.isFinite(r.z)
  );
}

function isPureRestrictiveZoneExpansion(
  prev: OwnerProposalRecord,
  nextKind: OwnerProposalKind,
  nextWorldKey: string,
  nextDim: string,
  nextPayload: unknown,
): boolean {
  if (prev.hasAmbiguousSupersede) return false;
  if (prev.kind !== 'protection_zone' || nextKind !== 'protection_zone') return false;
  if (prev.worldKey !== nextWorldKey || prev.dimension !== nextDim) return false;
  const prevRec = prev.payload && typeof prev.payload === 'object' ? (prev.payload as Record<string, unknown>) : null;
  const nextRec = nextPayload && typeof nextPayload === 'object' ? (nextPayload as Record<string, unknown>) : null;
  if (!prevRec || !nextRec) return false;
  if (Array.isArray(prevRec.facilities) && prevRec.facilities.length > 0) return false;
  if (Array.isArray(nextRec.facilities) && nextRec.facilities.length > 0) return false;
  const prevZone = prevRec.zone && typeof prevRec.zone === 'object' ? (prevRec.zone as Record<string, unknown>) : null;
  const nextZone = nextRec.zone && typeof nextRec.zone === 'object' ? (nextRec.zone as Record<string, unknown>) : null;
  if (!prevZone || !nextZone) return false;
  if (!isVec3Obj(prevZone.min) || !isVec3Obj(prevZone.max) || !isVec3Obj(nextZone.min) || !isVec3Obj(nextZone.max)) {
    return false;
  }
  return (
    nextZone.min.x <= prevZone.min.x &&
    nextZone.min.y <= prevZone.min.y &&
    nextZone.min.z <= prevZone.min.z &&
    nextZone.max.x >= prevZone.max.x &&
    nextZone.max.y >= prevZone.max.y &&
    nextZone.max.z >= prevZone.max.z
  );
}

/** Compare the entire named target. A category is valid only as a standalone
 * reply, never as a fallback for a conflicting name, direction, or number. */
function textMatchesProposal(text: string, kind: string, subject: string, purpose?: string | null): boolean {
  const norm = normalizeTargetText(text).toLowerCase();
  if (!norm) return false;
  const full = subject.trim().toLowerCase();
  const label = full.includes(':') ? full.slice(full.indexOf(':') + 1).trim() : full;
  if (norm === full || norm === label) return true;
  switch (kind) {
    case 'facility':
      return FACILITY_COMMON_GENERIC.has(norm) || Boolean(purpose && FACILITY_PURPOSE_GENERIC[purpose]?.has(norm));
    case 'private_chest':
      return PRIVATE_CHEST_GENERIC.has(norm);
    case 'protection_zone':
      return ZONE_GENERIC.has(norm) || norm === label + '保护区' || norm === '保护区' + label;
    case 'detour':
    case 'enroute_opportunity': {
      if (HARVEST_GENERIC.has(norm)) return true;
      const target = harvestTarget(norm);
      return target.length > 0 && target === harvestTarget(label);
    }
    default:
      return false;
  }
}

function cloneProposal<T>(record: OwnerProposalRecord<T>): OwnerProposalRecord<T> {
  return {
    ...record,
    payload: structuredClone(record.payload),
  };
}

/**
 * Reusable single-pending-proposal confirmation manager per canonical bound owner.
 * Shared by protection zone confirmation (#40) and opportunistic detour proposals (#49).
 */
export class OwnerProposalManager {
  private readonly pendingByOwner = new Map<string, OwnerProposalRecord>();
  private readonly resolvedById = new Map<string, OwnerProposalRecord>();
  private readonly lastResolvedByOwner = new Map<string, OwnerProposalRecord>();
  private seq = 0;

  private archiveResolved(record: OwnerProposalRecord): void {
    this.resolvedById.set(record.id, record);
    this.lastResolvedByOwner.set(record.ownerKey, record);
    while (this.resolvedById.size > MAX_RECENT_RESOLVED) {
      const oldest = this.resolvedById.keys().next().value;
      if (oldest === undefined) break;
      this.resolvedById.delete(oldest);
    }
  }

  propose<TPayload = Record<string, unknown>>(
    input: ProposeOwnerActionInput<TPayload>,
  ): ProposeOwnerActionResult<TPayload> {
    const ownerKey = typeof input.ownerKey === 'string' ? input.ownerKey.trim() : '';
    const worldKey = typeof input.worldKey === 'string' ? input.worldKey.trim() : '';
    const dimension = typeof input.dimension === 'string' && input.dimension.trim() ? input.dimension.trim() : 'overworld';
    if (!ownerKey) {
      throw new ContractError(E.POLICY_DENIED, 'Proposals require a bound canonical ownerKey.');
    }
    if (!input.worldVerified || !worldKey) {
      throw new ContractError(E.POLICY_DENIED, 'Cannot create a world-scoped proposal without verifiable world attribution.');
    }
    const now = typeof input.now === 'number' && Number.isFinite(input.now) ? input.now : Date.now();
    const id = `prop_${++this.seq}_${now.toString(36)}`;
    const prev = this.pendingByOwner.get(ownerKey) ?? null;
    let superseded: OwnerProposalRecord | null = null;
    if (prev) {
      prev.status = 'superseded';
      prev.resolvedAt = now;
      prev.supersededById = id;
      prev.resolutionReason = 'superseded_by_newer_proposal';
      this.archiveResolved(prev);
      superseded = cloneProposal(prev);
    }
    const targetKey =
      typeof input.targetKey === 'string' && input.targetKey.trim()
        ? input.targetKey.trim()
        : extractProposalTargetKey(input.kind, dimension, input.payload);
    const subject = String(input.subject || input.kind).trim();
    const differsFromPrev = Boolean(
      prev &&
        (prev.kind !== input.kind ||
          prev.subject !== subject ||
          prev.dimension !== dimension ||
          prev.worldKey !== worldKey ||
          (prev.targetKey ?? null) !== (targetKey ?? null)),
    );
    const hasAmbiguousSupersede = Boolean(prev && (prev.hasAmbiguousSupersede || differsFromPrev));
    const supersedesPurpose = prev ? extractFacilityPurpose(prev.payload) : null;
    const blocksBareExplicitConfirm = Boolean(
      prev &&
        (prev.blocksBareExplicitConfirm ||
          (differsFromPrev && !isPureRestrictiveZoneExpansion(prev, input.kind, worldKey, dimension, input.payload))),
    );
    const next: OwnerProposalRecord<TPayload> = {
      id,
      kind: input.kind,
      subject,
      ownerKey,
      ownerName: input.ownerName ?? null,
      worldKey,
      dimension,
      epoch: input.epoch,
      summary: String(input.summary ?? '').trim(),
      payload: structuredClone(input.payload),
      status: 'pending',
      createdAt: now,
      resolvedAt: null,
      ...(targetKey ? { targetKey } : {}),
      ...(prev
        ? {
            supersedesKind: prev.kind,
            supersedesSubject: prev.subject,
            ...(prev.targetKey ? { supersedesTargetKey: prev.targetKey } : {}),
            ...(supersedesPurpose ? { supersedesPurpose } : {}),
            ...(hasAmbiguousSupersede ? { hasAmbiguousSupersede: true } : {}),
            ...(blocksBareExplicitConfirm ? { blocksBareExplicitConfirm: true } : {}),
          }
        : {}),
    };
    this.pendingByOwner.set(ownerKey, next as OwnerProposalRecord);
    return { proposal: cloneProposal(next), superseded };
  }

  getPending(ownerKey: string | null | undefined): OwnerProposalRecord | null {
    if (!ownerKey) return null;
    const rec = this.pendingByOwner.get(ownerKey);
    return rec ? cloneProposal(rec) : null;
  }

  listPending(): OwnerProposalRecord[] {
    return [...this.pendingByOwner.values()].map((p) => cloneProposal(p));
  }

  cancelPending(ownerKey: string, reason = 'cancelled', now = Date.now()): OwnerProposalRecord | null {
    const rec = this.pendingByOwner.get(ownerKey);
    if (!rec) return null;
    this.pendingByOwner.delete(ownerKey);
    rec.status = 'cancelled';
    rec.resolvedAt = now;
    rec.resolutionReason = reason;
    this.archiveResolved(rec);
    return cloneProposal(rec);
  }

  cancelPendingByKind(kind: OwnerProposalKind, reason = 'cancelled', now = Date.now()): OwnerProposalRecord[] {
    const cancelled: OwnerProposalRecord[] = [];
    for (const [ownerKey, rec] of this.pendingByOwner.entries()) {
      if (rec.kind !== kind) continue;
      this.pendingByOwner.delete(ownerKey);
      rec.status = 'cancelled';
      rec.resolvedAt = now;
      rec.resolutionReason = reason;
      this.archiveResolved(rec);
      cancelled.push(cloneProposal(rec));
    }
    return cancelled;
  }

  invalidateForEpoch(nextEpoch: number, reason = 'session_changed', now = Date.now()): OwnerProposalRecord[] {
    const expired: OwnerProposalRecord[] = [];
    for (const [ownerKey, rec] of this.pendingByOwner.entries()) {
      if (rec.epoch === nextEpoch) continue;
      this.pendingByOwner.delete(ownerKey);
      rec.status = 'expired';
      rec.resolvedAt = now;
      rec.resolutionReason = reason;
      this.archiveResolved(rec);
      expired.push(cloneProposal(rec));
    }
    for (const [ownerKey, rec] of this.lastResolvedByOwner.entries()) {
      if (rec.epoch !== nextEpoch) {
        this.lastResolvedByOwner.delete(ownerKey);
      }
    }
    return expired;
  }

  handleReply(input: HandleOwnerReplyInput): HandleOwnerReplyResult {
    const now = typeof input.now === 'number' && Number.isFinite(input.now) ? input.now : Date.now();
    const parsed = classifyReplyIntent(input.text);
    const explicitId = input.proposalId?.trim() || parsed.explicitId;

    if (!parsed.intent) {
      return { outcome: 'ignored', reason: 'not_a_confirmation_reply', proposal: null };
    }
    if (!input.ownerKey) {
      return { outcome: 'blocked', reason: 'speaker_not_owner', proposal: null };
    }

    const active = this.pendingByOwner.get(input.ownerKey) ?? null;

    // Check explicit ID against already-resolved / superseded proposals first
    if (explicitId && (!active || active.id !== explicitId)) {
      const prior = this.resolvedById.get(explicitId) ?? null;
      if (prior) {
        if (prior.ownerKey !== input.ownerKey) {
          return { outcome: 'blocked', reason: 'different_owner', proposal: null };
        }
        if (prior.status === 'superseded') {
          return {
            outcome: 'blocked',
            reason: 'proposal_superseded',
            proposal: cloneProposal(prior),
            supersededId: prior.id,
          };
        }
        return {
          outcome: 'duplicate',
          reason: `already_${prior.status}`,
          proposal: cloneProposal(prior),
        };
      }
      if (!active) {
        return { outcome: 'blocked', reason: 'no_pending_for_owner', proposal: null };
      }
      return { outcome: 'blocked', reason: 'proposal_id_mismatch', proposal: cloneProposal(active) };
    }

    if (!active) {
      const last = this.lastResolvedByOwner.get(input.ownerKey) ?? null;
      const resolvedAt = last ? (last.resolvedAt ?? last.createdAt) : 0;
      const isRecentSameScopeDuplicate = Boolean(
        last &&
        (last.status === 'confirmed' || last.status === 'rejected' || last.status === 'cancelled') &&
        last.epoch === input.epoch &&
        Boolean(input.worldVerified) &&
        last.worldKey === input.worldKey &&
        now >= resolvedAt &&
        now - resolvedAt <= DUPLICATE_REPLY_WINDOW_MS &&
        (!parsed.targetText ||
          textMatchesProposal(parsed.targetText, last.kind, last.subject, extractFacilityPurpose(last.payload)))
      );
      if (last && isRecentSameScopeDuplicate) {
        return {
          outcome: 'duplicate',
          reason: `already_${last.status}`,
          proposal: cloneProposal(last),
        };
      }
      return { outcome: 'blocked', reason: 'no_pending_for_owner', proposal: null };
    }

    if (now < active.createdAt) {
      return { outcome: 'blocked', reason: 'stale_reply', proposal: cloneProposal(active) };
    }
    if (!input.worldVerified || !input.worldKey) {
      return { outcome: 'blocked', reason: 'world_unverified', proposal: cloneProposal(active) };
    }
    if (input.worldKey !== active.worldKey) {
      return { outcome: 'blocked', reason: 'world_mismatch', proposal: cloneProposal(active) };
    }
    if (input.epoch !== active.epoch) {
      return { outcome: 'blocked', reason: 'session_expired', proposal: cloneProposal(active) };
    }

    const supersededDiffers = Boolean(
      active.hasAmbiguousSupersede ||
        (active.supersedesKind &&
          (active.supersedesKind !== active.kind ||
            active.supersedesSubject !== active.subject ||
            (active.supersedesTargetKey && active.targetKey && active.supersedesTargetKey !== active.targetKey))),
    );

    if (parsed.isMultiSubject) {
      return { outcome: 'blocked', reason: 'ambiguous_multi_subject', proposal: cloneProposal(active) };
    }
    if (parsed.targetText) {
      const matchesActive = textMatchesProposal(
        parsed.targetText, active.kind, active.subject, extractFacilityPurpose(active.payload),
      );
      const matchesSuperseded = active.supersedesKind && active.supersedesSubject &&
        textMatchesProposal(parsed.targetText, active.supersedesKind, active.supersedesSubject, active.supersedesPurpose);
      if (!explicitId && supersededDiffers && matchesActive && matchesSuperseded) {
        return { outcome: 'blocked', reason: 'ambiguous_multi_subject', proposal: cloneProposal(active) };
      }
      if (!matchesActive && matchesSuperseded) {
        return { outcome: 'blocked', reason: 'superseded_proposal', proposal: cloneProposal(active) };
      }
      if (!matchesActive) {
        return { outcome: 'blocked', reason: 'subject_mismatch', proposal: cloneProposal(active) };
      }
    } else if (
      !explicitId &&
      parsed.intent === 'confirm' &&
      (parsed.isBareGeneric || Boolean(active.blocksBareExplicitConfirm)) &&
      supersededDiffers
    ) {
      return {
        outcome: 'blocked',
        reason: 'ambiguous_after_supersede',
        proposal: cloneProposal(active),
      };
    }

    this.pendingByOwner.delete(input.ownerKey);
    active.status = parsed.intent === 'confirm' ? 'confirmed' : 'rejected';
    active.resolvedAt = now;
    active.resolutionReason = parsed.intent === 'confirm' ? 'owner_confirmed' : 'owner_rejected';
    this.archiveResolved(active);
    return {
      outcome: parsed.intent === 'confirm' ? 'confirmed' : 'rejected',
      reason: active.resolutionReason,
      proposal: cloneProposal(active),
    };
  }
}
