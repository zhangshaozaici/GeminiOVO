import {
  AUTONOMY_TIERS,
  CONNECTION_STATES as C,
  ContractError,
  ERROR_CODES as E,
  isValidPoint,
} from '../../contracts/index.js';
import { safeBodyDimension, safeBodyPos } from '../body-accessors.js';
import type { EventLog } from '../event-log.js';
import {
  sha256Hex,
  tokenizeQuery,
  type SharedMemoryEntry,
  type SharedMemoryForgottenEvent,
  type SharedMemoryLane,
  type SharedMemorySource,
} from '../shared-memory-forget.js';
import type { SharedMemoryStore } from '../shared-memory-store.js';
import {
  resolveScopedOwner,
  resolveScopedWorld,
  type ResolvedScopedOwner,
  type SharedMemoryToolContext,
} from '../shared-memory-tool.js';
import {
  asRecord,
  asString,
  type CommandPolicyLike,
  type DaemonBodyPortLike,
  type JobRecord,
  type OwnerRegistryLike,
  type Point3,
  type ProfileMetaLike,
  type StopLatchLike,
} from '../types.js';
import {
  assessGeneralPublicSaySafety,
  assessPublicChatSafety,
  collectPresentBoundOwners,
  formatPublicSafeRecallText,
  listOtherBoundOwnerNames,
  type PublicChatSafetyCategory,
  type PublicChatSafetyInput,
  type PublicChatSafetyResult,
} from './public-chat-safety.js';

export {
  assessPublicChatSafety,
  collectPresentBoundOwners,
  formatPublicSafeRecallText,
  listOtherBoundOwnerNames,
  type PublicChatSafetyCategory,
  type PublicChatSafetyInput,
  type PublicChatSafetyResult,
};

export const DEFAULT_PROACTIVE_RECALL_COOLDOWN_MS = 30 * 60 * 1000;
export const DEFAULT_PROACTIVE_REVISIT_RADIUS = 20;
export const DEFAULT_PROACTIVE_RECALL_LIMIT = 2;
const RECALL_MOMENT_TTL_MS = 90_000;
const RECENT_SURFACED_RECALL_WINDOW_MS = 180_000;
const MAX_SURFACED_RECALL_TRACKED = 32;
const RECALL_PREFIX_RE = /^(?:我们(?:一起经历过?|亲历过?)|你说过)[：:，,\s]?/;
const HEX_64_RE = /^[a-f0-9]{64}$/i;

interface SurfacedRecallRef {
  worldScopeKey: string | null;
  ownerKey: string | null;
  memoryIds: string[];
  evidenceHashes: string[];
  at: number;
}

const TOPIC_STOPWORDS = new Set([
  '我们', '咱们', '咱俩', '一起', '地方', '这里', '那边', '那里',
  '今天', '今晚', '刚才', '刚刚', '上次', '以前', '之前', '一下',
  '什么', '怎么', '这个', '那个', '时候', '可以', '没有', '看看',
  '走吧', '真好', '不错', '你好', '好的', '知道',
  'the', 'this', 'that', 'there', 'here', 'with', 'about', 'just', 'really',
]);

export interface ProactiveRecallCandidate {
  memoryId: string;
  evidenceKey: string | null;
  evidenceHash: string | null;
  worldScopeKey: string;
  ownerKey: string;
  ownerName: string | null;
  source: SharedMemorySource;
  lane: SharedMemoryLane;
  recallPrefix: string;
  rendered: string;
  text: string;
  trigger: 'location' | 'topic' | 'both';
  matchReason: 'topic' | 'location' | 'both' | 'recent';
  createdAt: number;
  distance?: number;
}

export interface ProactiveRecallDecision {
  ok: boolean;
  emitted: boolean;
  spoken: boolean;
  reason: string;
  candidate: ProactiveRecallCandidate | null;
  visibleText: string | null;
  eventSeq?: number | null;
}

export interface ProactiveRecallTriggerInput {
  trigger?: 'location' | 'topic' | 'auto';
  query?: string | null;
  pos?: Point3 | null;
  dimension?: string | null;
  radius?: number | null;
  ownerName?: string | null;
  ownerUuid?: string | null;
  speak?: boolean;
}

export interface SharedMemoryRecallOptions {
  getBody: () => DaemonBodyPortLike | null | undefined;
  getOwners: () => OwnerRegistryLike | null | undefined;
  getCommandPolicy?: () => CommandPolicyLike | null | undefined;
  getProfile: () => string | null | undefined;
  getProfileMeta: (profile: string | null | undefined) => ProfileMetaLike | null | undefined;
  getState: () => string;
  isClosed: () => boolean;
  isDisconnecting: () => boolean;
  getActiveJob?: () => JobRecord | null | undefined;
  getStopLatch?: () => StopLatchLike | null | undefined;
  getArbiter?: () => { lease?: { tier?: number } | null; dirty?: boolean; revoking?: unknown } | null | undefined;
  isReflexTransition?: () => boolean;
  isAmbientChatEnabled?: () => boolean;
  recordSpeech?: (opts: { lane?: string; now?: number }) => void;
  events: EventLog;
  sharedMemoryStore: SharedMemoryStore;
  clock?: () => number;
  proactiveCooldownMs?: number;
  revisitRadius?: number;
  maxCandidates?: number;
}

function extractEntryEvidenceHash(entry: SharedMemoryEntry): string | null {
  if (typeof entry.evidenceKey === 'string' && entry.evidenceKey.trim()) {
    return sha256Hex(entry.evidenceKey.trim());
  }
  const summaryHash = entry.evidenceSummary?.evidence_hash;
  if (typeof summaryHash === 'string' && HEX_64_RE.test(summaryHash.trim())) {
    return summaryHash.trim().toLowerCase();
  }
  const metaHash = entry.meta?.evidence_hash;
  if (typeof metaHash === 'string' && HEX_64_RE.test(metaHash.trim())) {
    return metaHash.trim().toLowerCase();
  }
  return null;
}

function hasMeaningfulTopicOverlap(query: string, entry: SharedMemoryEntry): boolean {
  const tokens = tokenizeQuery(query).filter((t) => t.length >= 2 && !TOPIC_STOPWORDS.has(t));
  if (tokens.length === 0) return false;
  const textLower = entry.text.toLowerCase();
  const tagsLower = entry.tags.map((t) => t.toLowerCase());
  return tokens.some((tok) => textLower.includes(tok) || tagsLower.some((t) => t.includes(tok)));
}

/**
 * Coordinates proactive shared-memory recall on location revisits or casual topic chat,
 * enforcing 30-min proactive cooldown, same-session non-repeat, silent suppression,
 * fail-closed public sensitivity filtering, synchronous forget purge, and live pre-send re-checks.
 * NEVER grants permissions and NEVER interrupts/preempts foreground tasks.
 */
export class SharedMemoryRecallController {
  private readonly getBody: SharedMemoryRecallOptions['getBody'];
  private readonly getOwners: SharedMemoryRecallOptions['getOwners'];
  private readonly getCommandPolicy: SharedMemoryRecallOptions['getCommandPolicy'];
  private readonly getProfile: SharedMemoryRecallOptions['getProfile'];
  private readonly getProfileMeta: SharedMemoryRecallOptions['getProfileMeta'];
  private readonly getState: SharedMemoryRecallOptions['getState'];
  private readonly isClosed: SharedMemoryRecallOptions['isClosed'];
  private readonly isDisconnecting: SharedMemoryRecallOptions['isDisconnecting'];
  private readonly getActiveJob: SharedMemoryRecallOptions['getActiveJob'];
  private readonly getStopLatch: SharedMemoryRecallOptions['getStopLatch'];
  private readonly getArbiter: SharedMemoryRecallOptions['getArbiter'];
  private readonly isReflexTransition: SharedMemoryRecallOptions['isReflexTransition'];
  private readonly isAmbientChatEnabled: SharedMemoryRecallOptions['isAmbientChatEnabled'];
  private readonly recordSpeech: SharedMemoryRecallOptions['recordSpeech'];
  private readonly events: EventLog;
  private readonly sharedMemoryStore: SharedMemoryStore;
  private readonly clock: () => number;
  private readonly proactiveCooldownMs: number;
  private readonly revisitRadius: number;
  private readonly maxCandidates: number;

  private lastProactiveAt: number | null = null;
  private silentOverride = false;
  private readonly recalledIdsThisSession = new Set<string>();
  private readonly recalledEvidenceHashesThisSession = new Set<string>();
  private pendingCandidate: ProactiveRecallCandidate | null = null;
  private lastSurfacedRecall: SurfacedRecallRef | null = null;
  private readonly surfacedBySeq = new Map<number, SurfacedRecallRef>();

  constructor(opts: SharedMemoryRecallOptions) {
    this.getBody = opts.getBody;
    this.getOwners = opts.getOwners;
    this.getCommandPolicy = opts.getCommandPolicy;
    this.getProfile = opts.getProfile;
    this.getProfileMeta = opts.getProfileMeta;
    this.getState = opts.getState;
    this.isClosed = opts.isClosed;
    this.isDisconnecting = opts.isDisconnecting;
    this.getActiveJob = opts.getActiveJob;
    this.getStopLatch = opts.getStopLatch;
    this.getArbiter = opts.getArbiter;
    this.isReflexTransition = opts.isReflexTransition;
    this.isAmbientChatEnabled = opts.isAmbientChatEnabled;
    this.recordSpeech = opts.recordSpeech;
    this.events = opts.events;
    this.sharedMemoryStore = opts.sharedMemoryStore;
    this.clock = opts.clock ?? (() => Date.now());
    this.proactiveCooldownMs =
      typeof opts.proactiveCooldownMs === 'number' && Number.isFinite(opts.proactiveCooldownMs) && opts.proactiveCooldownMs >= 0
        ? opts.proactiveCooldownMs
        : DEFAULT_PROACTIVE_RECALL_COOLDOWN_MS;
    this.revisitRadius =
      typeof opts.revisitRadius === 'number' && Number.isFinite(opts.revisitRadius) && opts.revisitRadius > 0
        ? opts.revisitRadius
        : DEFAULT_PROACTIVE_REVISIT_RADIUS;
    this.maxCandidates =
      typeof opts.maxCandidates === 'number' && Number.isSafeInteger(opts.maxCandidates) && opts.maxCandidates >= 1
        ? Math.min(4, opts.maxCandidates)
        : DEFAULT_PROACTIVE_RECALL_LIMIT;
  }

  private toolContext(): SharedMemoryToolContext {
    return {
      getBody: this.getBody,
      getOwners: this.getOwners,
      getProfile: this.getProfile,
      getProfileMeta: this.getProfileMeta,
      sharedMemoryStore: this.sharedMemoryStore,
    };
  }

  setSilent(silent: boolean): void {
    this.silentOverride = Boolean(silent);
    if (this.silentOverride) this.pendingCandidate = null;
  }

  isSilent(): boolean {
    if (this.silentOverride) return true;
    const job = this.getActiveJob?.();
    const params = asRecord(asRecord(job?.inputSummary)?.params);
    return Boolean(job?.stepSilent || params?.silent === true || job?.yieldRequested);
  }

  private isAmbientAllowed(): boolean {
    if (this.isClosed() || this.isDisconnecting()) return false;
    if (this.isAmbientChatEnabled && !this.isAmbientChatEnabled()) return false;
    const profile = this.getProfile();
    if (profile && this.getProfileMeta(profile)?.ambientChat === false) return false;
    return true;
  }

  clearPendingCandidate(): void {
    this.pendingCandidate = null;
  }

  resetForSession(): void {
    this.recalledIdsThisSession.clear();
    this.recalledEvidenceHashesThisSession.clear();
    this.pendingCandidate = null;
    this.lastSurfacedRecall = null;
    this.surfacedBySeq.clear();
  }

  recordSurfacedRecallRef(seq: number | null, ref: Omit<SurfacedRecallRef, 'at'>): void {
    const entry: SurfacedRecallRef = {
      worldScopeKey: ref.worldScopeKey,
      ownerKey: ref.ownerKey,
      memoryIds: [...ref.memoryIds],
      evidenceHashes: [...ref.evidenceHashes],
      at: this.clock(),
    };
    this.lastSurfacedRecall = entry;
    if (typeof seq === 'number' && Number.isSafeInteger(seq)) {
      this.surfacedBySeq.set(seq, entry);
      while (this.surfacedBySeq.size > MAX_SURFACED_RECALL_TRACKED) {
        const oldest = this.surfacedBySeq.keys().next().value;
        if (oldest === undefined) break;
        this.surfacedBySeq.delete(oldest);
      }
    }
  }

  getPendingCandidate(): ProactiveRecallCandidate | null {
    return this.pendingCandidate ? { ...this.pendingCandidate } : null;
  }

  purgeForgotten(event: SharedMemoryForgottenEvent): boolean {
    const pending = this.pendingCandidate;
    if (!pending) return false;
    if (pending.worldScopeKey !== event.worldScopeKey || pending.ownerKey !== event.ownerKey) return false;
    const idMatch = event.ids.includes(pending.memoryId);
    const hashMatch = Boolean(pending.evidenceHash && event.evidenceHashes.includes(pending.evidenceHash));
    if (!idMatch && !hashMatch) return false;
    this.pendingCandidate = null;
    return true;
  }

  private checkSpeakingEnvironment(): { ok: true } | { ok: false; reason: string } {
    if (this.isClosed() || this.isDisconnecting() || this.getState() !== C.READY) {
      return { ok: false, reason: 'not_ready' };
    }
    if (this.getStopLatch?.()?.halted) return { ok: false, reason: 'stop_halted' };
    if (this.isSilent()) return { ok: false, reason: 'silent_mode' };
    if (!this.isAmbientAllowed()) return { ok: false, reason: 'ambient_disabled' };
    const arbiter = this.getArbiter?.();
    const leaseTier = arbiter?.lease?.tier;
    if (
      arbiter?.dirty ||
      arbiter?.revoking ||
      this.isReflexTransition?.() ||
      (leaseTier !== undefined && leaseTier <= AUTONOMY_TIERS.COMBAT_DEFENSE)
    ) {
      return { ok: false, reason: 'combat_or_reflex_active' };
    }
    return { ok: true };
  }

  private resolveTargetOwner({
    ownerName = null,
    ownerUuid = null,
  }: {
    ownerName?: string | null;
    ownerUuid?: string | null;
  }): { ok: true; owner: ResolvedScopedOwner } | { ok: false; reason: string } {
    const owners = this.getOwners();
    const present = collectPresentBoundOwners(this.getBody(), owners);
    if (present.length > 1) return { ok: false, reason: 'multi_owner_ambiguous' };
    if (ownerName || ownerUuid) {
      const resolved = resolveScopedOwner(owners, { player: ownerName, uuid: ownerUuid });
      if (!resolved.ok) return { ok: false, reason: resolved.reason };
      if (present.length === 1 && present[0].ownerKey !== resolved.owner.ownerKey) {
        return { ok: false, reason: 'multi_owner_ambiguous' };
      }
      return { ok: true, owner: resolved.owner };
    }
    if (present.length === 1) return { ok: true, owner: present[0] };
    const fallback = resolveScopedOwner(owners, {});
    return fallback.ok ? { ok: true, owner: fallback.owner } : { ok: false, reason: fallback.reason };
  }

  prepareProactiveRecall(input: ProactiveRecallTriggerInput): ProactiveRecallDecision {
    const env = this.checkSpeakingEnvironment();
    if (!env.ok) {
      return { ok: false, emitted: false, spoken: false, reason: env.reason, candidate: null, visibleText: null };
    }
    const now = this.clock();
    if (this.lastProactiveAt !== null && now - this.lastProactiveAt < this.proactiveCooldownMs) {
      return { ok: false, emitted: false, spoken: false, reason: 'cooldown_active', candidate: null, visibleText: null };
    }
    const mode = input.trigger ?? 'auto';
    const rawQuery = typeof input.query === 'string' ? input.query.trim() : '';
    const useTopic = (mode === 'topic' || mode === 'auto') && rawQuery.length > 0;
    const body = this.getBody();
    const locPos =
      mode === 'topic' ? null : isValidPoint(input.pos) ? (input.pos as Point3) : mode === 'location' ? safeBodyPos(body) : null;
    const useLocation = (mode === 'location' || mode === 'auto') && locPos !== null;
    if (!useTopic && !useLocation) {
      return { ok: false, emitted: false, spoken: false, reason: 'no_trigger', candidate: null, visibleText: null };
    }

    const world = resolveScopedWorld(this.toolContext(), {
      knownWorlds: this.sharedMemoryStore.listKnownWorldsSync(),
    });
    if ((world.confidence !== 'explicit' && world.confidence !== 'verified') || !world.scopeKey) {
      return {
        ok: false,
        emitted: false,
        spoken: false,
        reason: world.reason ?? 'unknown_world_identity',
        candidate: null,
        visibleText: null,
      };
    }

    const ownerRes = this.resolveTargetOwner({ ownerName: input.ownerName ?? null, ownerUuid: input.ownerUuid ?? null });
    if (!ownerRes.ok) {
      return { ok: false, emitted: false, spoken: false, reason: ownerRes.reason, candidate: null, visibleText: null };
    }

    const currentDim = input.dimension ?? safeBodyDimension(body);
    const radius = typeof input.radius === 'number' && Number.isFinite(input.radius) && input.radius > 0 ? input.radius : this.revisitRadius;
    const recalled = this.sharedMemoryStore.recallScopedSync({
      worldScopeKey: world.scopeKey,
      ownerKey: ownerRes.owner.ownerKey,
      query: useTopic ? rawQuery : null,
      pos: useLocation ? locPos : null,
      dimension: useLocation ? currentDim : null,
      radius,
      limit: Math.max(4, this.maxCandidates * 3),
    });

    const otherOwnerNames = listOtherBoundOwnerNames(this.getOwners(), ownerRes.owner.ownerKey);
    const eligible: ProactiveRecallCandidate[] = [];

    for (const snippet of recalled.results) {
      if (snippet.match_reason === 'recent') continue;
      if (mode === 'location' && snippet.match_reason !== 'location' && snippet.match_reason !== 'both') continue;
      if (mode === 'topic' && snippet.match_reason !== 'topic' && snippet.match_reason !== 'both') continue;
      if (this.recalledIdsThisSession.has(snippet.id)) continue;

      const entry = this.sharedMemoryStore.getEntrySync(world.scopeKey, ownerRes.owner.ownerKey, snippet.id);
      if (!entry) continue;
      if (useLocation && currentDim && entry.dimension && entry.dimension !== currentDim) continue;
      if (useTopic && !useLocation && !hasMeaningfulTopicOverlap(rawQuery, entry)) continue;

      const evidenceHash = extractEntryEvidenceHash(entry);
      if (evidenceHash && this.recalledEvidenceHashesThisSession.has(evidenceHash)) continue;
      if (
        this.sharedMemoryStore.isTombstoned(world.scopeKey, ownerRes.owner.ownerKey, {
          id: entry.id,
          evidenceKey: entry.evidenceKey,
          evidenceHash,
        })
      ) {
        continue;
      }

      const rawSafety = assessPublicChatSafety({
        text: entry.text,
        source: entry.source,
        kind: entry.kind,
        tags: entry.tags,
        meta: entry.meta ?? null,
        entryOwnerKey: ownerRes.owner.ownerKey,
        activeOwnerKey: ownerRes.owner.ownerKey,
        otherBoundOwnerNames: otherOwnerNames,
      });
      if (!rawSafety.safe) continue;

      const visibleText = formatPublicSafeRecallText({ source: entry.source, text: entry.text });
      const renderedSafety = assessPublicChatSafety({
        text: visibleText,
        source: entry.source,
        kind: entry.kind,
        tags: entry.tags,
        meta: entry.meta ?? null,
        entryOwnerKey: ownerRes.owner.ownerKey,
        activeOwnerKey: ownerRes.owner.ownerKey,
        otherBoundOwnerNames: otherOwnerNames,
      });
      if (!renderedSafety.safe) continue;

      eligible.push({
        memoryId: entry.id,
        evidenceKey: entry.evidenceKey,
        evidenceHash,
        worldScopeKey: world.scopeKey,
        ownerKey: ownerRes.owner.ownerKey,
        ownerName: ownerRes.owner.name,
        source: entry.source,
        lane: entry.lane,
        recallPrefix: entry.source === 'shared_experience' ? '我们一起经历过' : '你说过',
        rendered: visibleText,
        text: entry.text,
        trigger: snippet.match_reason === 'both' ? 'both' : snippet.match_reason === 'location' ? 'location' : 'topic',
        matchReason: snippet.match_reason,
        createdAt: now,
        ...(snippet.distance !== undefined ? { distance: snippet.distance } : {}),
      });
      if (eligible.length >= this.maxCandidates) break;
    }

    if (eligible.length === 0) {
      return { ok: false, emitted: false, spoken: false, reason: 'no_eligible_memory', candidate: null, visibleText: null };
    }
    const chosen = eligible[0];
    this.pendingCandidate = chosen;
    return { ok: true, emitted: false, spoken: false, reason: 'prepared', candidate: { ...chosen }, visibleText: chosen.rendered };
  }

  reverifyBeforeSend(
    candidate: ProactiveRecallCandidate,
    { requireProactiveCooldown = true }: { requireProactiveCooldown?: boolean } = {},
  ): { ok: true; visibleText: string } | { ok: false; reason: string } {
    const env = this.checkSpeakingEnvironment();
    if (!env.ok) return env;
    const now = this.clock();
    if (requireProactiveCooldown && this.lastProactiveAt !== null && now - this.lastProactiveAt < this.proactiveCooldownMs) {
      return { ok: false, reason: 'cooldown_active' };
    }
    if (
      this.recalledIdsThisSession.has(candidate.memoryId) ||
      (candidate.evidenceHash && this.recalledEvidenceHashesThisSession.has(candidate.evidenceHash))
    ) {
      return { ok: false, reason: 'already_recalled_this_session' };
    }

    const world = resolveScopedWorld(this.toolContext(), {
      knownWorlds: this.sharedMemoryStore.listKnownWorldsSync(),
    });
    if ((world.confidence !== 'explicit' && world.confidence !== 'verified') || !world.scopeKey) {
      return { ok: false, reason: world.reason ?? 'unknown_world_identity' };
    }
    if (world.scopeKey !== candidate.worldScopeKey) return { ok: false, reason: 'world_changed' };

    const present = collectPresentBoundOwners(this.getBody(), this.getOwners());
    if (present.length > 1 || (present.length === 1 && present[0].ownerKey !== candidate.ownerKey)) {
      return { ok: false, reason: 'multi_owner_ambiguous' };
    }
    const ownerUuid = candidate.ownerKey.startsWith('uuid:') ? candidate.ownerKey.slice(5) : null;
    const ownerCheck = resolveScopedOwner(this.getOwners(), { player: candidate.ownerName, uuid: ownerUuid });
    if (!ownerCheck.ok || ownerCheck.owner.ownerKey !== candidate.ownerKey) {
      return { ok: false, reason: 'owner_mismatch' };
    }

    if (
      this.sharedMemoryStore.isTombstoned(candidate.worldScopeKey, candidate.ownerKey, {
        id: candidate.memoryId,
        evidenceKey: candidate.evidenceKey,
        evidenceHash: candidate.evidenceHash,
      })
    ) {
      return { ok: false, reason: 'forgotten_or_tombstoned' };
    }
    const liveEntry = this.sharedMemoryStore.getEntrySync(candidate.worldScopeKey, candidate.ownerKey, candidate.memoryId);
    if (!liveEntry) return { ok: false, reason: 'forgotten_or_tombstoned' };

    const otherOwnerNames = listOtherBoundOwnerNames(this.getOwners(), candidate.ownerKey);
    const liveSafety = assessPublicChatSafety({
      text: liveEntry.text,
      source: liveEntry.source,
      kind: liveEntry.kind,
      tags: liveEntry.tags,
      meta: liveEntry.meta ?? null,
      entryOwnerKey: candidate.ownerKey,
      activeOwnerKey: ownerCheck.owner.ownerKey,
      otherBoundOwnerNames: otherOwnerNames,
    });
    if (!liveSafety.safe) return { ok: false, reason: `sensitive_${liveSafety.category}` };

    const visibleText = formatPublicSafeRecallText({ source: liveEntry.source, text: liveEntry.text });
    const textSafety = assessPublicChatSafety({
      text: visibleText,
      source: liveEntry.source,
      kind: liveEntry.kind,
      tags: liveEntry.tags,
      meta: liveEntry.meta ?? null,
      entryOwnerKey: candidate.ownerKey,
      activeOwnerKey: ownerCheck.owner.ownerKey,
      otherBoundOwnerNames: otherOwnerNames,
    });
    if (!textSafety.safe) return { ok: false, reason: `sensitive_${textSafety.category}` };

    const policy = this.getCommandPolicy?.();
    if (typeof policy?.validatePlainChat === 'function') {
      try {
        policy.validatePlainChat(visibleText, { recordRateLimit: false });
      } catch {
        return { ok: false, reason: 'chat_policy_denied' };
      }
    }
    return { ok: true, visibleText };
  }

  sendCandidate(candidate: ProactiveRecallCandidate, { speak = false }: { speak?: boolean } = {}): ProactiveRecallDecision {
    const check = this.reverifyBeforeSend(candidate);
    if (!check.ok) {
      if (this.pendingCandidate?.memoryId === candidate.memoryId) this.pendingCandidate = null;
      return { ok: false, emitted: false, spoken: false, reason: check.reason, candidate: null, visibleText: null };
    }

    const now = this.clock();
    const visibleText = check.visibleText;
    let spoken = false;
    if (speak) {
      const policy = this.getCommandPolicy?.();
      const safeLine =
        typeof policy?.validatePlainChat === 'function' ? policy.validatePlainChat(visibleText, { recordRateLimit: true }) : visibleText;
      const body = this.getBody();
      if (typeof body?.chat !== 'function') {
        return { ok: false, emitted: false, spoken: false, reason: 'chat_unavailable', candidate: null, visibleText: null };
      }
      this.recordSpeech?.({ lane: 'ambient', now });
      body.chat(safeLine);
      spoken = true;
    }

    this.lastProactiveAt = now;
    this.recalledIdsThisSession.add(candidate.memoryId);
    if (candidate.evidenceHash) this.recalledEvidenceHashesThisSession.add(candidate.evidenceHash);
    if (this.pendingCandidate?.memoryId === candidate.memoryId) this.pendingCandidate = null;

    const emittedEvent = this.events.append(
      'world_moment',
      {
        kind: 'memory_recall',
        subject: candidate.memoryId,
        memory_id: candidate.memoryId,
        ...(candidate.evidenceHash ? { evidence_hash: candidate.evidenceHash } : {}),
        world_scope_key: candidate.worldScopeKey,
        owner_key: candidate.ownerKey,
        source: candidate.source,
        recall_prefix: candidate.recallPrefix,
        trigger: candidate.trigger,
        text: visibleText,
        significance: 2,
        expires_at: now + RECALL_MOMENT_TTL_MS,
      },
      {
        noise: false,
        ephemeral: true,
        supersedeKey: 'world_moment:memory_recall',
        ttlMs: RECALL_MOMENT_TTL_MS,
      },
    );

    this.recordSurfacedRecallRef(emittedEvent.seq, {
      worldScopeKey: candidate.worldScopeKey,
      ownerKey: candidate.ownerKey,
      memoryIds: [candidate.memoryId],
      evidenceHashes: candidate.evidenceHash ? [candidate.evidenceHash] : [],
    });

    return {
      ok: true,
      emitted: true,
      spoken,
      reason: spoken ? 'spoken' : 'emitted',
      candidate: { ...candidate, rendered: visibleText },
      visibleText,
      eventSeq: emittedEvent.seq,
    };
  }

  sendPendingCandidate({ speak = false }: { speak?: boolean } = {}): ProactiveRecallDecision {
    const pending = this.pendingCandidate;
    if (!pending) {
      return { ok: false, emitted: false, spoken: false, reason: 'no_pending_candidate', candidate: null, visibleText: null };
    }
    return this.sendCandidate(pending, { speak });
  }

  evaluateProactiveRecall(input: ProactiveRecallTriggerInput): ProactiveRecallDecision {
    const prepared = this.prepareProactiveRecall(input);
    if (!prepared.ok || !prepared.candidate) return prepared;
    return this.sendCandidate(prepared.candidate, { speak: Boolean(input.speak) });
  }

  private verifyRecallContextBeforeSay(text: string, ref: SurfacedRecallRef): void {
    const expectedWorld = ref.worldScopeKey;
    const expectedOwner = ref.ownerKey;
    if (expectedWorld) {
      const world = resolveScopedWorld(this.toolContext(), {
        knownWorlds: this.sharedMemoryStore.listKnownWorldsSync(),
      });
      if ((world.confidence !== 'explicit' && world.confidence !== 'verified') || world.scopeKey !== expectedWorld) {
        throw new ContractError(E.POLICY_DENIED, '当前存档已变化或归属不明，已阻止发送旧回忆回复。');
      }
    }
    const present = collectPresentBoundOwners(this.getBody(), this.getOwners());
    if (present.length > 1 || (expectedOwner && present.length === 1 && present[0].ownerKey !== expectedOwner)) {
      throw new ContractError(E.POLICY_DENIED, '当前有多位主人在场或归属存在歧义，已阻止公开回忆回复。');
    }
    if (expectedWorld && expectedOwner) {
      for (const id of ref.memoryIds) {
        if (
          this.sharedMemoryStore.isTombstoned(expectedWorld, expectedOwner, { id }) ||
          this.sharedMemoryStore.getEntrySync(expectedWorld, expectedOwner, id) === null
        ) {
          throw new ContractError(E.POLICY_DENIED, '相关记忆已被遗忘或失效，已阻止发送该回忆内容。');
        }
      }
      for (const evidenceHash of ref.evidenceHashes) {
        if (this.sharedMemoryStore.isTombstoned(expectedWorld, expectedOwner, { evidenceHash })) {
          throw new ContractError(E.POLICY_DENIED, '相关记忆已被遗忘，已阻止发送该回忆内容。');
        }
      }
    }
    const otherOwners = listOtherBoundOwnerNames(this.getOwners(), expectedOwner ?? null);
    const safety = assessPublicChatSafety({ text, otherBoundOwnerNames: otherOwners });
    if (!safety.safe) {
      throw new ContractError(E.POLICY_DENIED, `公开聊天已拦截敏感内容（${safety.category}）。`);
    }
  }

  /**
   * Public chat exit guard invoked right before `say` emits text to Minecraft public chat.
   * Applies strict memory-recall verification (world/owner/tombstone/sensitivity) to manual &
   * proactive recall speech, and lightweight baseline safety to ordinary gameplay chat.
   */
  guardPublicSay({ text, replyTo = null }: { text: string; replyTo?: number | null }): void {
    const replyRow =
      typeof replyTo === 'number' && Number.isSafeInteger(replyTo)
        ? this.events.rows.find((r) => r.event.seq === replyTo)?.event ?? null
        : null;
    const recallRec = asRecord(replyRow?.memory_recall);

    // 1. Replying to a manual shared-memory recall query.
    if (recallRec && recallRec.status === 'ok') {
      const snippets = Array.isArray(recallRec.snippets) ? recallRec.snippets : [];
      const memoryIds = snippets
        .map((raw) => asString(asRecord(raw)?.id))
        .filter((id): id is string => Boolean(id));
      this.verifyRecallContextBeforeSay(text, {
        worldScopeKey: asString(recallRec.world_scope_key) ?? null,
        ownerKey: asString(recallRec.owner_key) ?? null,
        memoryIds,
        evidenceHashes: [],
        at: this.clock(),
      });
      return;
    }

    // 2. Replying to a proactive world_moment(kind: 'memory_recall').
    if (replyRow?.type === 'world_moment' && replyRow?.kind === 'memory_recall') {
      const memId = asString(replyRow.memory_id);
      const evHash = asString(replyRow.evidence_hash);
      this.verifyRecallContextBeforeSay(text, {
        worldScopeKey: asString(replyRow.world_scope_key) ?? null,
        ownerKey: asString(replyRow.owner_key) ?? null,
        memoryIds: memId ? [memId] : [],
        evidenceHashes: evHash ? [evHash] : [],
        at: this.clock(),
      });
      return;
    }

    // 3. Replying to a recall event seq that was purged from events.rows (e.g. after forget).
    if (typeof replyTo === 'number' && this.surfacedBySeq.has(replyTo)) {
      this.verifyRecallContextBeforeSay(text, this.surfacedBySeq.get(replyTo)!);
      return;
    }

    // 4. Plain `say` without recall reply_to that uses a shared-memory recall prefix ("我们一起经历过" / "你说过").
    const trimmed = typeof text === 'string' ? text.trim() : '';
    if (RECALL_PREFIX_RE.test(trimmed)) {
      const now = this.clock();
      const recentRef =
        this.lastSurfacedRecall && now - this.lastSurfacedRecall.at <= RECENT_SURFACED_RECALL_WINDOW_MS
          ? this.lastSurfacedRecall
          : null;
      if (recentRef) {
        this.verifyRecallContextBeforeSay(trimmed, recentRef);
        return;
      }
      const world = resolveScopedWorld(this.toolContext(), {
        knownWorlds: this.sharedMemoryStore.listKnownWorldsSync(),
      });
      if ((world.confidence !== 'explicit' && world.confidence !== 'verified') || !world.scopeKey) {
        throw new ContractError(E.POLICY_DENIED, '当前存档归属不明，已阻止发送回忆内容。');
      }
      const present = collectPresentBoundOwners(this.getBody(), this.getOwners());
      if (present.length > 1) {
        throw new ContractError(E.POLICY_DENIED, '当前有多位主人在场，已阻止公开回忆回复。');
      }
      const activeOwnerKey = present.length === 1 ? present[0].ownerKey : null;
      const otherOwners = listOtherBoundOwnerNames(this.getOwners(), activeOwnerKey);
      const strictSafety = assessPublicChatSafety({ text: trimmed, otherBoundOwnerNames: otherOwners });
      if (!strictSafety.safe) {
        throw new ContractError(E.POLICY_DENIED, `公开聊天已拦截敏感内容（${strictSafety.category}）。`);
      }
      return;
    }

    // 5. Ordinary non-recall gameplay `say` (recaps, task progress, normal companion chat).
    const generalSafety = assessGeneralPublicSaySafety(text);
    if (!generalSafety.safe) {
      throw new ContractError(E.POLICY_DENIED, `公开聊天已拦截敏感内容（${generalSafety.category}）。`);
    }
  }
}
