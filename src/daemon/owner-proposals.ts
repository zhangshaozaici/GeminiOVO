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

const KIND_KEYWORDS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  protection_zone: ['保护区', '保护', '圈家', '家址', '家园', '家里', '家范围', '边界', '范围', 'protection', 'zone', 'home'],
  detour: ['麦子', '收麦', '麦田', '顺路', '绕路', '收割', '收', 'detour', 'wheat', 'harvest'],
  enroute_opportunity: ['麦子', '收麦', '麦田', '顺路', '绕路', '收割', '收', '作物', '庄稼', '胡萝卜', '土豆', '甜菜', 'detour', 'wheat', 'harvest', 'crop'],
  facility: ['公用', '设施', '熔炉', '工作台', '箱子', 'facility'],
  private_chest: ['私人', '私箱', '箱子', 'private', 'chest'],
});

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

  if (MULTI_SUBJECT_GENERIC_RE.test(withoutId) && !explicitId) {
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

function textMatchesProposal(text: string, kind: string, subject: string): boolean {
  if (!text) return false;
  const lower = text.toLowerCase();
  const subLower = subject.toLowerCase();
  if (subLower && (lower.includes(subLower) || subLower.includes(lower))) return true;
  const keywords = KIND_KEYWORDS[kind] ?? [];
  return keywords.some((kw) => lower.includes(kw));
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
    const next: OwnerProposalRecord<TPayload> = {
      id,
      kind: input.kind,
      subject: String(input.subject || input.kind).trim(),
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
      ...(prev ? { supersedesKind: prev.kind, supersedesSubject: prev.subject } : {}),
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
        (!parsed.targetText || textMatchesProposal(parsed.targetText, last.kind, last.subject))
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

    // Check if the reply targets a superseded proposal's subject/kind or is ambiguous after a cross-kind supersede
    if (parsed.targetText) {
      const matchesActive = textMatchesProposal(parsed.targetText, active.kind, active.subject);
      const matchesSuperseded = Boolean(
        active.supersedesKind &&
        active.supersedesSubject &&
        textMatchesProposal(parsed.targetText, active.supersedesKind, active.supersedesSubject),
      );
      if (matchesActive && matchesSuperseded && active.supersedesKind !== active.kind) {
        return { outcome: 'blocked', reason: 'ambiguous_multi_subject', proposal: cloneProposal(active) };
      }
      if (!matchesActive && matchesSuperseded) {
        return { outcome: 'blocked', reason: 'superseded_proposal', proposal: cloneProposal(active) };
      }
      if (!matchesActive) {
        return { outcome: 'blocked', reason: 'subject_mismatch', proposal: cloneProposal(active) };
      }
    } else if (
      parsed.intent === 'confirm' &&
      (parsed.isMultiSubject || parsed.isBareGeneric) &&
      active.supersedesKind &&
      active.supersedesKind !== active.kind
    ) {
      return {
        outcome: 'blocked',
        reason: parsed.isMultiSubject ? 'ambiguous_multi_subject' : 'ambiguous_after_supersede',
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
