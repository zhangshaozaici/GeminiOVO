import {
  AUTONOMY_TIERS,
  LIMITS,
  CONNECTION_STATES as C,
  formatItemZh,
  isHighValueDrop,
  isValidPoint,
  toCellKey,
} from '../contracts/index.js';
import {
  classifyOwnerOrder,
  isOwnerDirectiveOrCorrection,
  type MissionProgressLike,
} from './chat/intent-classifier.js';
import {
  CommitmentVerifier,
  detectCommitmentRequest,
  type CommitmentFulfilledFact,
  type CommitmentStoreLike,
} from './chat/commitment-verifier.js';
import {
  collectTacticalTransitionSightings,
  resolveObservationFrame,
  type TacticalNarratorFrame,
} from './chat/tactical-narrator.js';
import {
  asArray,
  asNumber,
  asRecord,
  asString,
  type CommandPolicyLike,
  type Point3,
  type SnapshotLike,
  type UnknownRecord,
} from './types.js';

export { classifyOwnerOrder, isOwnerDirectiveOrCorrection };

export const DEFAULT_OWNER_ACK_COOLDOWN_MS = LIMITS.SAY_MIN_INTERVAL_MS;
export const DEFAULT_MOMENT_COOLDOWN_MS = 18_000;
export const DEFAULT_AMBIENT_COOLDOWN_MS = DEFAULT_MOMENT_COOLDOWN_MS;
export const URGENT_MOMENT_COOLDOWN_MS = 8_000;
export const WORLD_MOMENT_TTL_MS = 90_000;
export const DEFAULT_OWNER_AWAY_THRESHOLD_MS = 25_000;

const FACT_LIFE_MS = 3000;
const DEFERRED_FACT_LIFE_MS = 20_000;
const BOSS_SIGHTING_NAMES = new Set(['ender_dragon', 'wither', 'warden', 'elder_guardian']);
const PICKUP_WINDOW_MS = 900;
const OFFER_WINDOW_MS = 6000;

const WEATHER_TYPES = new Set(['clear', 'rain', 'thunder']);
const NOTABLE_BIOMES = new Set([
  'plains',
  'desert',
  'swamp',
  'mangrove_swamp',
  'cherry_grove',
  'forest',
  'taiga',
  'snowy_plains',
  'badlands',
  'jungle',
  'mushroom_fields',
  'lush_caves',
  'dripstone_caves',
  'deep_dark',
  'the_end',
  'end_highlands',
  'end_midlands',
  'end_barrens',
  'small_end_islands',
  'nether_wastes',
  'crimson_forest',
  'warped_forest',
  'soul_sand_valley',
  'basalt_deltas',
]);

const bareName = (name: unknown): string => (typeof name === 'string' ? name.replace(/^minecraft:/, '') : '');
const separation = (a: Point3, b: Point3): number => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

function getMethod(target: unknown, key: string): ((...args: unknown[]) => unknown) | null {
  const rec = asRecord(target);
  const fn = rec?.[key];
  if (typeof fn !== 'function') return null;
  return (...args: unknown[]): unknown => fn.apply(rec, args);
}

export interface OwnerChatBodyPort {
  snapshot?: () => SnapshotLike | null | undefined;
  dimension?: () => string | null | undefined;
  slotSnapshot?: () => unknown;
  chat?: (text: string) => unknown;
  driver?: unknown;
}

export interface OwnerChatCommandPolicyPort {
  dispatchPlainChat?(text: string, send: (line: string) => unknown): unknown;
}

export interface OwnerChatEventsPort {
  append?(
    type: string,
    data?: UnknownRecord,
    opts?: { noise?: boolean; foldKey?: string; attentionOnly?: boolean; ephemeral?: boolean; supersedeKey?: string; ttlMs?: number },
  ): unknown;
  markQueryLocalAcked?(seq: number, safeText?: string | null, opts?: { answered?: boolean }): boolean;
  clearQueryLocalAcked?(seq: number): unknown;
  clearPendingLocalAnswers?(): unknown;
}

export interface OwnerChatStopLatchPort {
  halted?: boolean;
}

export interface OwnerChatLeaseLike {
  action?: string | null;
  tier?: number;
}

export interface OwnerChatArbiterPort {
  lease?: OwnerChatLeaseLike | null;
  pausedLease?: unknown;
  revoking?: unknown;
  dirty?: boolean;
  acquire(
    jobId: string,
    epoch: number,
    tier?: number,
    opts?: { nonPreemptible?: boolean; action?: string | null; requestId?: string | null },
  ): unknown;
  release(lease: unknown): void;
}

export interface OwnerChatJobLike {
  stepPlaybook?: unknown;
  stepSilent?: boolean;
  yieldRequested?: boolean;
  inputSummary?: UnknownRecord | null;
}

export interface OwnerChatProfileMetaLike {
  username?: string;
  ownerAck?: unknown;
  ambientChat?: unknown;
  locale?: string;
}

export interface OwnerChatIssueLike {
  reason?: string | null;
  at?: number | null;
}

export interface OwnerChatAnchorLike {
  pos?: Point3 | null;
  dimension?: string | null;
  radius?: number;
  x?: number;
  y?: number;
  z?: number;
}

export interface OwnerChatMetricsPort {
  recordCompanionChat?(input?: { kind?: string; latencyMs?: number; duringJob?: boolean }): void;
}

export interface ChatMessageLike {
  name?: unknown;
  text?: unknown;
  uuid?: unknown;
  silent?: unknown;
  whisper?: unknown;
  channel?: unknown;
  epoch?: unknown;
}

export interface OwnerQueryEventLike {
  seq: number;
}

export interface OwnerQueryPrepResult {
  local_acked: boolean;
  answered: boolean;
  kind: string;
  local_answered?: boolean;
  epoch?: number | undefined;
  createdAt?: number;
  ownerName?: string | null;
}

export interface EnvironmentEventLike {
  type?: unknown;
  silent?: unknown;
  prev?: unknown;
  weather?: unknown;
  dayPhase?: unknown;
  uuid?: unknown;
  player?: unknown;
  awayMs?: unknown;
  entityId?: unknown;
  biome?: unknown;
  pos?: unknown;
}

export interface DropPacketLike {
  type?: unknown;
  entityId?: unknown;
  drop?: unknown;
  self?: unknown;
  item?: unknown;
  count?: unknown;
  countKnown?: unknown;
  inventorySeq?: unknown;
}

export type WorldMomentKind =
  | 'weather'
  | 'day_phase'
  | 'biome'
  | 'owner_near'
  | 'sighting'
  | 'gift'
  | 'pickup'
  | 'combat_kill'
  | 'escape'
  | 'commitment_fulfilled'
  | 'dimension_enter'
  | 'respawn_after_death'
  | 'boss_sighting'
  | 'low_hp_clutch';

export interface WorldMomentPayload {
  kind: WorldMomentKind;
  subject: string;
  significance: number;
  expires_at: number;
  prev?: string;
  away_ms?: number;
  entity_id?: number | string;
  pos?: Point3;
  count?: number;
  kill_credit?: string;
  player?: string;
  via?: string;
  container_key?: string;
  [key: string]: unknown;
}

interface SocialBufferEntry {
  name: string;
  role: string;
  text: string;
  channel: string;
  at: number;
  dedupeKey: string;
}

interface TrackedDropEntry {
  at: number;
  [key: string]: unknown;
}

interface TrackedPickupEntry {
  entityId: number | string;
  item: string;
  count?: number;
  countKnown?: boolean;
  inventorySeq: number;
  spawn?: TrackedDropEntry;
  at: number;
  silent: boolean;
}

interface OwnerOfferState {
  at: number;
  pos: Point3;
  label: string;
  qty: number | null;
}

interface MicroExpressionOpts {
  entityId?: number | string | null;
  ownerName?: string | null;
}

interface FactEvidence {
  silent?: unknown;
  expression?: MicroExpressionOpts;
  payload: Omit<WorldMomentPayload, 'kind' | 'subject' | 'significance' | 'expires_at'>;
}

interface FactCandidate {
  kind: WorldMomentKind;
  subject: string;
  evidence: FactEvidence;
  significance: number;
  expiresAt: number;
}

export interface OwnerChatControllerOptions {
  getBody?: () => OwnerChatBodyPort | null | undefined;
  getCommandPolicy?: () => OwnerChatCommandPolicyPort | CommandPolicyLike | null | undefined;
  getEvents?: () => OwnerChatEventsPort | null | undefined;
  getStopLatch?: () => OwnerChatStopLatchPort | null | undefined;
  getArbiter?: () => OwnerChatArbiterPort | null | undefined;
  getActiveJob?: () => OwnerChatJobLike | null | undefined;
  getActiveMissionProgress?: () => MissionProgressLike | null | undefined;
  getProfileMeta?: () => OwnerChatProfileMetaLike | null | undefined;
  getState?: () => string | null | undefined;
  getEpoch?: () => number | null | undefined;
  isClosed?: () => boolean;
  isDisconnecting?: () => boolean;
  isReflexTransition?: () => boolean;
  getLastIssue?: () => OwnerChatIssueLike | null | undefined;
  getBaseAnchor?: () => OwnerChatAnchorLike | Point3 | UnknownRecord | null | undefined;
  getMetrics?: () => OwnerChatMetricsPort | null | undefined;
  getMemoryStore?: () => CommitmentStoreLike | null | undefined;
  getWorldKey?: () => string;
  emitWorldMoment?: (moment: WorldMomentPayload) => void;
  ownerAck?: boolean;
  ownerAckCooldownMs?: number;
  ambientChat?: boolean;
  ambientCooldownMs?: number;
  momentCooldownMs?: number;
  urgentMomentCooldownMs?: number;
  momentTtlMs?: number;
  ownerAwayThresholdMs?: number;
  locale?: string;
  clock?: () => number;
}

export class OwnerChatController {
  getBody: (() => OwnerChatBodyPort | null | undefined) | undefined;
  getCommandPolicy: (() => OwnerChatCommandPolicyPort | CommandPolicyLike | null | undefined) | undefined;
  getEvents: (() => OwnerChatEventsPort | null | undefined) | undefined;
  getStopLatch: (() => OwnerChatStopLatchPort | null | undefined) | undefined;
  getArbiter: (() => OwnerChatArbiterPort | null | undefined) | undefined;
  getActiveJob: (() => OwnerChatJobLike | null | undefined) | undefined;
  getActiveMissionProgress: () => MissionProgressLike | null | undefined;
  getProfileMeta: (() => OwnerChatProfileMetaLike | null | undefined) | undefined;
  getState: (() => string | null | undefined) | undefined;
  getEpoch: (() => number | null | undefined) | undefined;
  isClosed: () => boolean;
  isDisconnecting: () => boolean;
  isReflexTransition: () => boolean;
  getLastIssue: () => OwnerChatIssueLike | null | undefined;
  getBaseAnchor: () => OwnerChatAnchorLike | Point3 | UnknownRecord | null | undefined;
  getMetrics: () => OwnerChatMetricsPort | null | undefined;
  getMemoryStore: () => CommitmentStoreLike | null | undefined;
  getWorldKey: () => string;
  emitWorldMoment: ((moment: WorldMomentPayload) => void) | undefined;
  ownerAck: boolean;
  ownerAckCooldownMs: number;
  ambientChat: boolean;
  ambientCooldownMs: number;
  urgentMomentCooldownMs: number;
  momentTtlMs: number;
  ownerAwayThresholdMs: number;
  clock: () => number;
  _lastOwnerAckAt: number;
  _lastWireChatAt: number;
  _lastAmbientAt: number;
  _lastOwnerSpeechAt: number;
  _socialBuffer: SocialBufferEntry[];
  readonly _commitmentVerifier: CommitmentVerifier;
  _containerTotals: Map<string, Map<string, number>>;
  _seen!: Set<string>;
  _ownerPresence!: Map<string, number>;
  _drops!: Map<number | string, TrackedDropEntry>;
  _pickups!: Map<number | string, TrackedPickupEntry>;
  _weather!: string | null;
  _biome!: string | null;
  _night!: boolean;
  _offer!: OwnerOfferState | null;
  _inventory!: { seq: number; counts: Map<string, number> } | null;
  _gain!: { seq: number; before: number; at: number; counts: Map<string, number> } | null;
  _candidate!: FactCandidate | null;
  _deferredFact!: FactCandidate | null;

  constructor({
    getBody,
    getCommandPolicy,
    getEvents,
    getStopLatch,
    getArbiter,
    getActiveJob,
    getActiveMissionProgress,
    getProfileMeta,
    getState,
    getEpoch,
    isClosed,
    isDisconnecting,
    isReflexTransition,
    getLastIssue,
    getBaseAnchor,
    getMetrics,
    getMemoryStore,
    getWorldKey,
    emitWorldMoment,
    ownerAck = false,
    ownerAckCooldownMs = DEFAULT_OWNER_ACK_COOLDOWN_MS,
    ambientChat = true,
    ambientCooldownMs,
    momentCooldownMs,
    urgentMomentCooldownMs = URGENT_MOMENT_COOLDOWN_MS,
    momentTtlMs = WORLD_MOMENT_TTL_MS,
    ownerAwayThresholdMs = DEFAULT_OWNER_AWAY_THRESHOLD_MS,
    clock = Date.now,
  }: OwnerChatControllerOptions = {}) {
    this.getBody = getBody;
    this.getCommandPolicy = getCommandPolicy;
    this.getEvents = getEvents;
    this.getStopLatch = getStopLatch;
    this.getArbiter = getArbiter;
    this.getActiveJob = getActiveJob;
    this.getActiveMissionProgress = getActiveMissionProgress ?? (() => null);
    this.getProfileMeta = getProfileMeta;
    this.getState = getState;
    this.getEpoch = getEpoch;
    this.isClosed = isClosed ?? (() => false);
    this.isDisconnecting = isDisconnecting ?? (() => false);
    this.isReflexTransition = isReflexTransition ?? (() => false);
    this.getLastIssue = getLastIssue ?? (() => null);
    this.getBaseAnchor = getBaseAnchor ?? (() => null);
    this.getMetrics = getMetrics ?? (() => null);
    this.getMemoryStore = getMemoryStore ?? (() => null);
    this.getWorldKey = getWorldKey ?? (() => 'local');
    this.emitWorldMoment = emitWorldMoment;
    // Retained for profile/option backward compatibility; local template replies are disabled.
    this.ownerAck = ownerAck !== false;
    this.ownerAckCooldownMs = Number.isFinite(ownerAckCooldownMs) && ownerAckCooldownMs >= 0 ? ownerAckCooldownMs : DEFAULT_OWNER_ACK_COOLDOWN_MS;
    this.ambientChat = ambientChat !== false;
    const rawCooldown = momentCooldownMs ?? ambientCooldownMs;
    this.ambientCooldownMs =
      typeof rawCooldown === 'number' && Number.isFinite(rawCooldown) && rawCooldown >= 0
        ? rawCooldown
        : DEFAULT_MOMENT_COOLDOWN_MS;
    this.urgentMomentCooldownMs =
      Number.isFinite(urgentMomentCooldownMs) && urgentMomentCooldownMs >= 0 ? urgentMomentCooldownMs : URGENT_MOMENT_COOLDOWN_MS;
    this.momentTtlMs = Number.isFinite(momentTtlMs) && momentTtlMs > 0 ? momentTtlMs : WORLD_MOMENT_TTL_MS;
    this.ownerAwayThresholdMs =
      Number.isFinite(ownerAwayThresholdMs) && ownerAwayThresholdMs >= 0 ? ownerAwayThresholdMs : DEFAULT_OWNER_AWAY_THRESHOLD_MS;
    this.clock = clock;

    this._lastOwnerAckAt = -Infinity;
    this._lastWireChatAt = -Infinity;
    this._lastAmbientAt = -Infinity;
    this._lastOwnerSpeechAt = -Infinity;
    this._socialBuffer = [];
    this._commitmentVerifier = new CommitmentVerifier({
      getMemoryStore: () => this.getMemoryStore?.(),
      getWorldKey: () => this.getWorldKey?.() ?? 'local',
      getActiveJob: () => this.getActiveJob?.(),
      onFulfilled: (fact: CommitmentFulfilledFact) => {
        this._offerFact(
          'commitment_fulfilled',
          fact.item,
          {
            payload: {
              player: fact.player,
              count: fact.count,
              via: fact.via,
              ...(fact.containerKey ? { container_key: fact.containerKey } : {}),
            },
          },
          5,
          `${fact.id}:${fact.via}`,
        );
      },
    });
    this._containerTotals = this._commitmentVerifier.containerTotals;
    this.resetFacts();
  }

  _recordMetric(kind: string, latencyMs?: number): void {
    try {
      this.getMetrics?.()?.recordCompanionChat?.({
        kind,
        ...(Number.isFinite(latencyMs) ? { latencyMs } : {}),
      });
    } catch {}
  }

  _isAmbientEnabled(): boolean {
    if (!this.ambientChat || this.isClosed() || this.isDisconnecting()) return false;
    if (this.getProfileMeta?.()?.ambientChat === false) return false;
    return true;
  }

  triggerMicroExpression(kind: string, { entityId = null, ownerName = null }: MicroExpressionOpts = {}): boolean {
    if (kind !== 'turn' && kind !== 'wave' && kind !== 'nod') return false;
    if (this.isClosed() || this.isDisconnecting() || this.getState?.() !== C.READY) return false;
    const stopLatch = this.getStopLatch?.();
    if (stopLatch?.halted) return false;
    if (this.getActiveJob?.() || this.isReflexTransition?.()) return false;
    const arbiter = this.getArbiter?.();
    if (!arbiter || arbiter.lease || arbiter.pausedLease || arbiter.revoking || arbiter.dirty) return false;
    const body = this.getBody?.();
    const expressFn = getMethod(body, 'express');
    if (!expressFn) return false;

    let resolvedEntityId: number | string | null = entityId;
    if (resolvedEntityId == null && ownerName) {
      try {
        const nearbyEntitiesFn = getMethod(body, 'nearbyEntities');
        const list = nearbyEntitiesFn ? nearbyEntitiesFn(16) : asRecord(body?.snapshot?.())?.nearby;
        if (Array.isArray(list)) {
          const target = list
            .map((e) => asRecord(e))
            .find((e) => e && e.type === 'player' && (e.username ?? e.name) === ownerName);
          if (typeof target?.id === 'number' || typeof target?.id === 'string') resolvedEntityId = target.id;
        }
      } catch {}
    }

    let lease: unknown = null;
    try {
      lease = arbiter.acquire('express', this.getEpoch?.() ?? 0, AUTONOMY_TIERS.IDLE_AUTONOMY, {
        nonPreemptible: false,
        action: 'express',
      });
      return Boolean(expressFn(kind, { ...(resolvedEntityId != null ? { entityId: resolvedEntityId } : {}) }));
    } catch {
      return false;
    } finally {
      if (lease) arbiter.release(lease);
    }
  }

  prepareOwnerQuery(
    msg: ChatMessageLike | null | undefined,
    {
      epoch,
      stopChecked = false,
      order = stopChecked ? null : classifyOwnerOrder(msg?.text),
    }: { epoch?: unknown; isSpawning?: boolean; stopChecked?: boolean; order?: string | null } = {},
  ): OwnerQueryPrepResult {
    const now = this.clock();
    const resolvedEpoch = asNumber(epoch);
    const ownerName = asString(msg?.name) ?? null;
    this._candidate = null;
    this._recordMetric('owner_query');
    if (order === 'stop') {
      return { local_acked: false, answered: false, kind: 'stop', epoch: resolvedEpoch, createdAt: now, ownerName };
    }
    return { local_acked: false, answered: false, kind: 'defer_to_brain', epoch: resolvedEpoch, createdAt: now, ownerName };
  }

  afterQueryAppended(
    event: OwnerQueryEventLike | null | undefined,
    msg: ChatMessageLike | null | undefined,
    prep: OwnerQueryPrepResult | null | undefined,
  ): void {
    if (!event || !prep) return;
    if (prep.kind === 'defer_to_brain') {
      this.triggerMicroExpression('turn', { ownerName: asString(msg?.name) ?? null });
    }
  }

  flushDeferredSpawnAcks(): void {
    // No-op: local template replies are removed; owner queries always defer to the brain.
  }

  clearDeferredSpawnAcks(): void {
    // No-op: retained for lifecycle caller compatibility.
  }

  cancelPendingAcks(_opts?: { replyTo?: unknown; clearAll?: unknown }): void {
    // No-op: retained for lifecycle caller compatibility.
  }

  _silent(): boolean {
    const job = this.getActiveJob?.();
    const params = asRecord(asRecord(job?.inputSummary)?.params);
    return Boolean(job?.stepSilent || params?.silent === true || job?.yieldRequested);
  }

  canSpeak({ lane = 'ambient', silent = false, now = this.clock() }: { lane?: string; silent?: boolean; now?: number } = {}): boolean {
    const arbiter = this.getArbiter?.();
    const leaseTier = arbiter?.lease?.tier;
    if (
      silent ||
      this.getState?.() !== C.READY ||
      this.isClosed() ||
      this.isDisconnecting() ||
      this.getStopLatch?.()?.halted ||
      arbiter?.dirty ||
      arbiter?.revoking ||
      this.isReflexTransition() ||
      (leaseTier !== undefined && leaseTier <= AUTONOMY_TIERS.COMBAT_DEFENSE) ||
      now - this._lastWireChatAt < LIMITS.SAY_MIN_INTERVAL_MS
    ) {
      return false;
    }
    if (lane === 'owner') return now - this._lastOwnerAckAt >= this.ownerAckCooldownMs;
    if (this._silent()) return false;
    return lane === 'playbook' || (lane === 'ambient' && this._isAmbientEnabled() && now - this._lastAmbientAt >= this.ambientCooldownMs);
  }

  canNarrate(now = this.clock()): boolean {
    return this.canSpeak({ lane: 'ambient', now });
  }

  canEmitMoment(significance = 1, { silent = false, now = this.clock() }: { silent?: boolean; now?: number } = {}): boolean {
    const arbiter = this.getArbiter?.();
    const leaseTier = arbiter?.lease?.tier;
    if (
      silent ||
      !this._isAmbientEnabled() ||
      this._silent() ||
      this.getState?.() !== C.READY ||
      this.isClosed() ||
      this.isDisconnecting() ||
      this.getStopLatch?.()?.halted ||
      arbiter?.dirty ||
      arbiter?.revoking ||
      this.isReflexTransition() ||
      (leaseTier !== undefined && leaseTier <= AUTONOMY_TIERS.COMBAT_DEFENSE)
    ) {
      return false;
    }
    if (significance >= 6) {
      const urgentCooldown = Math.min(this.ambientCooldownMs, this.urgentMomentCooldownMs);
      return now - this._lastAmbientAt >= urgentCooldown;
    }
    const ownerFloor = Math.min(5_000, this.ambientCooldownMs);
    return now - this._lastAmbientAt >= this.ambientCooldownMs && now - this._lastOwnerSpeechAt >= ownerFloor;
  }

  recordSpeech({ lane = 'ambient', now = this.clock() }: { lane?: string; now?: number } = {}): void {
    this._lastWireChatAt = now;
    if (lane === 'ambient') {
      this._lastAmbientAt = now;
    } else if (lane === 'owner' || lane === 'playbook') {
      this._lastOwnerSpeechAt = now;
    }
    this._candidate = null;
  }

  _offerFact(kind: WorldMomentKind, subject: string, evidence: FactEvidence, significance: number, episode: unknown): void {
    if (!this._isAmbientEnabled()) return;
    const key = JSON.stringify([kind, subject, episode]);
    if (this._seen.has(key)) return;
    this._seen.add(key);
    if (this._seen.size > 128) this._seen.delete(this._seen.values().next().value!);
    if (this._silent() || evidence.silent) return;
    const now = this.clock();
    if (this._candidate && this._candidate.expiresAt <= now) this._candidate = null;
    if (!this._candidate) queueMicrotask(() => this._emitFact());
    if (!this._candidate || significance > this._candidate.significance) {
      this._candidate = { kind, subject, evidence, significance, expiresAt: now + FACT_LIFE_MS };
    }
  }

  _emitFact(): void {
    const fact = this._candidate;
    const now = this.clock();
    this._candidate = null;
    if (!fact || now >= fact.expiresAt) return;
    if (!this.canEmitMoment(fact.significance, { silent: Boolean(fact.evidence.silent), now })) {
      const arbiter = this.getArbiter?.();
      const leaseTier = arbiter?.lease?.tier;
      const busyInCombat =
        (leaseTier !== undefined && leaseTier <= AUTONOMY_TIERS.COMBAT_DEFENSE) ||
        this.isReflexTransition() ||
        Boolean(arbiter?.revoking);
      if (busyInCombat && fact.significance >= 4 && !fact.evidence.silent && !this._silent()) {
        const deferredExpiry = now + DEFERRED_FACT_LIFE_MS;
        if (
          !this._deferredFact ||
          this._deferredFact.expiresAt <= now ||
          fact.significance >= this._deferredFact.significance
        ) {
          this._deferredFact = { ...fact, expiresAt: deferredExpiry };
        }
      }
      return;
    }
    const payload: WorldMomentPayload = {
      kind: fact.kind,
      subject: fact.subject,
      significance: fact.significance,
      expires_at: now + this.momentTtlMs,
      ...fact.evidence.payload,
    };
    this._lastAmbientAt = now;
    if (this.emitWorldMoment) {
      this.emitWorldMoment(payload);
    } else {
      this.getEvents?.()?.append?.('world_moment', payload, {
        noise: false,
        ephemeral: true,
        supersedeKey: `world_moment:${payload.kind}`,
        ttlMs: this.momentTtlMs,
      });
    }
    this._recordMetric('world_moment');
    if (fact.evidence.expression) this.triggerMicroExpression('wave', fact.evidence.expression);
  }

  flushDeferredMoment(): void {
    const deferred = this._deferredFact;
    if (!deferred) return;
    const now = this.clock();
    if (now >= deferred.expiresAt) {
      this._deferredFact = null;
      return;
    }
    if (!this.canEmitMoment(deferred.significance, { silent: Boolean(deferred.evidence.silent), now })) return;
    this._deferredFact = null;
    if (!this._candidate || deferred.significance > this._candidate.significance) {
      const needsSchedule = !this._candidate;
      this._candidate = deferred;
      if (needsSchedule) queueMicrotask(() => this._emitFact());
    }
  }

  handleEnvironment(evt: EnvironmentEventLike): void {
    if (evt.silent === true) return;
    const now = this.clock();
    const evtType = asString(evt.type);
    if (evtType === 'weather') {
      const weather = asString(evt.weather);
      if (weather && evt.prev !== weather && this._weather !== weather && WEATHER_TYPES.has(weather)) {
        this._weather = weather;
        if (weather !== 'clear' || evt.prev === 'rain' || evt.prev === 'thunder') {
          const prev = asString(evt.prev);
          this._offerFact('weather', weather, { payload: { ...(prev ? { prev } : {}) } }, 1, now);
        }
      }
    } else if (evtType === 'dayPhase') {
      const dayPhase = asString(evt.dayPhase);
      if (dayPhase === 'dawn' || dayPhase === 'day') this._night = false;
      if (!this._night && (dayPhase === 'dusk' || dayPhase === 'night')) {
        this._night = true;
        this._offerFact('day_phase', dayPhase, { payload: {} }, 1, now);
      }
    } else if (evtType === 'owner_near') {
      const key = asString(evt.uuid) ?? asString(evt.player) ?? 'owner';
      const away = asNumber(evt.awayMs) ?? now - (this._ownerPresence.get(key) ?? -Infinity);
      this._ownerPresence.set(key, now);
      if (away > this.ownerAwayThresholdMs) {
        const entityId = typeof evt.entityId === 'number' || typeof evt.entityId === 'string' ? evt.entityId : null;
        const player = asString(evt.player) ?? key;
        this._offerFact(
          'owner_near',
          player,
          {
            expression: { entityId, ownerName: asString(evt.player) ?? null },
            payload: {
              player,
              ...(Number.isFinite(away) ? { away_ms: Math.round(away) } : {}),
              ...(entityId != null ? { entity_id: entityId } : {}),
            },
          },
          3,
          now,
        );
      }
    } else if (evtType === 'biome') {
      this._observeBiome(evt.biome, evt.pos);
    }
  }

  _observeBiome(biome: unknown, pos: unknown): void {
    const biomeStr = asString(biome);
    if (!biomeStr || this._biome === biomeStr) return;
    const was = this._biome;
    this._biome = biomeStr;
    if (was && NOTABLE_BIOMES.has(biomeStr)) {
      const cleanPos = isValidPoint(pos) ? { x: Math.round(pos.x), y: Math.round(pos.y), z: Math.round(pos.z) } : undefined;
      this._offerFact(
        'biome',
        biomeStr,
        { payload: { ...(cleanPos ? { pos: cleanPos } : {}) } },
        2,
        isValidPoint(pos) ? toCellKey({ x: pos.x / 16, y: 0, z: pos.z / 16 }) : null,
      );
    }
  }

  handleTacticalTransition(
    prevFrame: TacticalNarratorFrame | null | undefined,
    nextFrame: TacticalNarratorFrame | null | undefined,
  ): void {
    if (!nextFrame || !this._isAmbientEnabled()) return;
    for (const sighting of collectTacticalTransitionSightings(prevFrame, nextFrame)) {
      const kind: WorldMomentKind = BOSS_SIGHTING_NAMES.has(sighting.name) ? 'boss_sighting' : 'sighting';
      this._offerFact(
        kind,
        sighting.name,
        {
          silent: sighting.silent,
          payload: { ...(sighting.pos ? { pos: sighting.pos } : {}) },
        },
        sighting.significance,
        sighting.episode,
      );
    }
  }

  handleObservation(cap: string, args: UnknownRecord | null | undefined, result: unknown): void {
    if (!this._isAmbientEnabled()) return;
    const frame = resolveObservationFrame(this.getBody?.(), cap, args, result, (biome, pos) => this._observeBiome(biome, pos));
    if (frame) this.handleTacticalTransition(null, frame);
  }

  observeCurrentBiome(): void {
    if (!this._isAmbientEnabled()) return;
    const snapshot = this.getBody?.()?.snapshot?.();
    const env = asRecord(asRecord(snapshot)?.env);
    this._observeBiome(env?.biome, snapshot?.pos);
  }

  handleOwnerOffer(msg: ChatMessageLike | null | undefined): void {
    if (!this._isAmbientEnabled()) return;
    const offer = /^(?:我)?(给你)?(?:丢|扔|放)了\s*(?:(\d+|一|两|二|三)\s*[个颗块根把份]\s*)?([\p{L}_:]+?)(给你)?[。！!]?$/u.exec(
      String(msg?.text ?? '').trim(),
    );
    if (!offer || (!offer[1] && !offer[4])) return;
    const trackPlayerFn = getMethod(this.getBody?.(), 'trackPlayer');
    const tracker = trackPlayerFn ? trackPlayerFn(msg?.name) : null;
    const player = asRecord(typeof tracker === 'function' ? tracker() : null);
    if (!isValidPoint(player?.pos) || (msg?.uuid && player?.uuid && msg.uuid !== player.uuid)) return;
    const [, , qty, label] = offer;
    this._offer = {
      at: this.clock(),
      pos: player.pos,
      label,
      qty: (({ 一: 1, 两: 2, 二: 2, 三: 3 } as Record<string, number>)[qty] ?? Number(qty)) || null,
    };
  }

  handleDrop(packet: DropPacketLike, { discarded = false }: { discarded?: boolean } = {}): void {
    if (!this._isAmbientEnabled()) return;
    const dropRec = asRecord(packet.drop);
    const type = asString(packet.type);
    const rawEntityId = packet.entityId ?? dropRec?.id;
    const entityId = typeof rawEntityId === 'number' || typeof rawEntityId === 'string' ? rawEntityId : null;
    const now = this.clock();
    if (entityId == null) return;
    if (type === 'spawn') {
      this._drops.set(entityId, { ...(dropRec ?? {}), at: now });
      if (this._drops.size > 64) {
        const oldest = this._drops.keys().next().value;
        if (oldest !== undefined) this._drops.delete(oldest);
      }
      return;
    }
    if (type !== 'collect' && type !== 'despawn') return;
    const spawn = this._drops.get(entityId);
    this._drops.delete(entityId);
    this._pickups.delete(entityId);
    if (type !== 'collect') return;
    const packetItem = asString(packet.item);
    if (packet.self !== true) {
      if (this._matchesOffer(spawn, bareName(packetItem), now)) this._offer = null;
      return;
    }
    const inventorySeq = packet.inventorySeq;
    if (discarded || !packetItem || typeof inventorySeq !== 'number' || !Number.isSafeInteger(inventorySeq)) return;
    this._pickups.set(entityId, {
      entityId,
      item: packetItem,
      count: asNumber(packet.count),
      countKnown: typeof packet.countKnown === 'boolean' ? packet.countKnown : undefined,
      inventorySeq,
      spawn,
      at: now,
      silent: this._silent(),
    });
    if (this._pickups.size > 16) {
      const oldest = this._pickups.keys().next().value;
      if (oldest !== undefined) this._pickups.delete(oldest);
    }
    this._matchPickups(now);
  }

  handleInventory(): void {
    const body = this.getBody?.();
    if (typeof body?.slotSnapshot !== 'function') return;
    const frame = asRecord(body.slotSnapshot());
    if (!frame) return;
    if (frame.stale || frame.epoch !== this.getEpoch?.()) {
      this._inventory = null;
      this._gain = null;
      this._pickups.clear();
      return;
    }
    const seq = asNumber(frame.inventorySeq);
    if (seq === undefined) return;
    const prev = this._inventory;
    if (seq === prev?.seq) return;
    const counts = new Map<string, number>();
    const slots = Array.isArray(frame.slots) ? frame.slots : [];
    for (const rawSlot of slots.slice(9, 46)) {
      const slot = asRecord(rawSlot);
      const name = asString(slot?.name);
      const count = asNumber(slot?.count);
      if (name && count !== undefined) counts.set(name, (counts.get(name) ?? 0) + count);
    }
    this._inventory = { seq, counts };
    const now = this.clock();
    if (prev && seq > prev.seq) {
      const deltas = new Map<string, number>();
      const allNames = new Set([...counts.keys(), ...prev.counts.keys()]);
      for (const name of allNames) {
        const d = (counts.get(name) ?? 0) - (prev.counts.get(name) ?? 0);
        if (d !== 0) deltas.set(name, d);
      }
      this._gain = { seq, before: prev.seq, at: now, counts: deltas };
    } else {
      this._gain = null;
    }
    if (this._isAmbientEnabled()) this._matchPickups(now);
  }

  _detectCommitmentRequest(text: unknown): { kind: string; item: string | null; count: number; note: string } | null {
    return detectCommitmentRequest(text);
  }

  _estimateOnlinePlayers(fallback = 2): number {
    try {
      const snap = asRecord(this.getBody?.()?.snapshot?.());
      const nearbyPlayers = asArray(snap?.nearby).filter((e) => asRecord(e)?.type === 'player').length;
      return Math.max(fallback, nearbyPlayers + 1);
    } catch {
      return fallback;
    }
  }

  /**
   * Classifies multiplayer social chat with bounded 8-entry dedup buffer,
   * trust tiers (owner/friend/stranger), commitment extraction, and attention gating.
   * Never sends local template chat; addressed chats wake the external brain instead.
   */
  handleSocialChat(
    msg: ChatMessageLike | null | undefined,
    {
      role = 'stranger',
      channel = null,
      onlinePlayers = null,
      memoryStore = null,
      worldKey = null,
    }: {
      role?: string;
      channel?: string | null;
      onlinePlayers?: number | null;
      memoryStore?: CommitmentStoreLike | null;
      worldKey?: string | null;
      allowReply?: boolean;
    } = {},
  ): {
    accepted: boolean;
    reason?: string;
    deduplicated?: boolean;
    role?: string;
    channel?: string;
    onlinePlayers?: number | null;
    decision?: string;
    attention?: boolean;
    commitment?: UnknownRecord | null;
    commitmentRequest?: {
      player: string;
      role: string;
      kind: string;
      item: string | null;
      count: number;
      note: string;
    };
    replyText?: null;
    sent?: boolean;
    bufferSize?: number;
  } {
    const now = this.clock();
    const sender = String(msg?.name ?? '').trim();
    const text = String(msg?.text ?? '').trim();
    if (!sender || !text) return { accepted: false, reason: 'empty' };

    const resolvedChannel = channel ?? (msg?.whisper === true || msg?.channel === 'whisper' ? 'whisper' : 'public');
    const dedupeKey = `${sender.toLowerCase()}|${resolvedChannel}|${text}`;
    if (this._socialBuffer.some((e) => e.dedupeKey === dedupeKey && now - e.at <= 10_000)) {
      return { accepted: false, deduplicated: true, role, channel: resolvedChannel };
    }
    const entry: SocialBufferEntry = { name: sender, role, text, channel: resolvedChannel, at: now, dedupeKey };
    this._socialBuffer.push(entry);
    if (this._socialBuffer.length > 8) this._socialBuffer.shift();

    const botName = String(this.getProfileMeta?.()?.username ?? 'GeminiOVO').toLowerCase();
    const addressed =
      resolvedChannel === 'whisper' || text.toLowerCase().includes(botName) || /^(嗨|你好|哈喽|hello|hi|hey|在吗)/i.test(text);
    const req = detectCommitmentRequest(text);
    const isOrder = classifyOwnerOrder(text) !== null;
    const players = typeof onlinePlayers === 'number' && Number.isFinite(onlinePlayers) ? onlinePlayers : this._estimateOnlinePlayers(2);
    const store = memoryStore ?? this.getMemoryStore?.();
    const wKey = worldKey ?? this.getWorldKey?.() ?? 'local';

    let decision = 'observe_only';
    let attention = false;
    let commitment: UnknownRecord | null = null;
    let commitmentRequest: {
      player: string;
      role: string;
      kind: string;
      item: string | null;
      count: number;
      note: string;
    } | null = null;

    if (role === 'stranger') {
      if (req || isOrder) {
        decision = 'decline_stranger';
        attention = true;
      } else if (resolvedChannel === 'whisper' || addressed || players <= 2) {
        decision = 'friendly_chat';
        attention = true;
      }
    } else if (role === 'friend') {
      if (req) {
        commitmentRequest = { player: sender, role, kind: req.kind, item: req.item, count: req.count, note: req.note };
        decision = 'commitment_requested';
        attention = true;
      } else if (resolvedChannel === 'whisper' || players <= 2 || addressed) {
        decision = 'friendly_chat';
        attention = true;
      }
    } else if (role === 'owner') {
      attention = true;
      if (req && store?.addCommitment) {
        commitment = store.addCommitment(wKey, {
          player: sender,
          role,
          kind: req.kind,
          item: req.item,
          count: req.count,
          note: req.note,
        });
        decision = 'commitment_recorded';
      } else if (resolvedChannel === 'whisper' || players <= 2 || addressed) {
        decision = 'friendly_chat';
      }
    }

    return {
      accepted: true,
      role,
      channel: resolvedChannel,
      onlinePlayers: players,
      decision,
      attention,
      commitment,
      ...(commitmentRequest ? { commitmentRequest } : {}),
      replyText: null,
      sent: false,
      bufferSize: this._socialBuffer.length,
    };
  }

  getSocialBuffer(): Array<{ name: string; role: string; text: string; channel: string; at: number }> {
    return this._socialBuffer.map(({ name, role, text, channel, at }) => ({ name, role, text, channel, at }));
  }

  verifyCommitmentsFromDropReceipt(opts: Parameters<CommitmentVerifier['verifyFromDropReceipt']>[0] = {}, now = this.clock()): UnknownRecord[] {
    return this._commitmentVerifier.verifyFromDropReceipt(opts, now);
  }

  verifyCommitmentsFromContainerReceipt(
    opts: Parameters<CommitmentVerifier['verifyFromContainerReceipt']>[0] = {},
    now = this.clock(),
  ): UnknownRecord[] {
    return this._commitmentVerifier.verifyFromContainerReceipt(opts, now);
  }

  verifyCommitmentsFromContainerSnapshot(
    opts: Parameters<CommitmentVerifier['verifyFromContainerSnapshot']>[0] = {},
    now = this.clock(),
  ): UnknownRecord[] {
    return this._commitmentVerifier.verifyFromContainerSnapshot(opts, now);
  }

  _rememberContainerTotals(containerKey: string, counts: Map<string, number>): void {
    this._commitmentVerifier.rememberContainerTotals(containerKey, counts);
  }

  _matchPickups(now: number): void {
    const gain = this._gain;
    for (const [id, pickup] of this._pickups) {
      if (now - pickup.at > PICKUP_WINDOW_MS) {
        this._pickups.delete(id);
        continue;
      }
      if (!gain || now - gain.at > PICKUP_WINDOW_MS || pickup.inventorySeq < gain.before || pickup.inventorySeq > gain.seq) continue;
      const item = bareName(pickup.item);
      const delta = gain.counts.get(item) ?? 0;
      const count = pickup.countKnown === false ? 1 : (pickup.count ?? 0);
      if (!(count > 0 && delta >= count)) continue;
      this._pickups.delete(id);
      gain.counts.set(item, delta - count);
      const { spawn } = pickup;
      const offer = this._offer;
      const gift = Boolean(
        offer &&
        pickup.countKnown !== false &&
        delta === count &&
        spawn?.count === count &&
        this._matchesOffer(spawn, item, now) &&
        (offer.qty === null || offer.qty === count) &&
        ![...this._drops.values()].some((drop) => this._matchesOffer(drop, item, now)),
      );
      if (gift) this._offer = null;
      if (gift || isHighValueDrop(item)) {
        this._offerFact(
          gift ? 'gift' : 'pickup',
          item,
          {
            silent: pickup.silent,
            payload: { count },
          },
          gift ? 6 : 4,
          spawn?.uuid ?? spawn?.spawnSeq ?? `${id}:${pickup.inventorySeq}`,
        );
      }
    }
  }

  _matchesOffer(drop: TrackedDropEntry | undefined, item: string, now: number): boolean {
    const offer = this._offer;
    return Boolean(
      offer &&
      now - offer.at <= OFFER_WINDOW_MS &&
      (offer.label === formatItemZh(item) || bareName(offer.label) === item) &&
      drop?.item === item &&
      isValidPoint(drop.pos) &&
      Math.abs(drop.at - offer.at) <= OFFER_WINDOW_MS &&
      separation(drop.pos, offer.pos) <= 3,
    );
  }

  handlePostCombat({
    target,
    killed,
    killCredit,
    escaped,
    episode,
    silent,
  }: {
    target?: unknown;
    killed?: boolean;
    killCredit?: unknown;
    escaped?: boolean;
    episode?: unknown;
    silent?: unknown;
  }): void {
    const subject = bareName(target) || 'hostile';
    if (killed === true) {
      this._offerFact(
        'combat_kill',
        subject,
        {
          silent,
          payload: {
            kill_credit: killCredit === 'self' ? 'self' : 'other',
          },
        },
        5,
        episode,
      );
    } else if (escaped === true) {
      this._offerFact('escape', subject, { silent, payload: {} }, 6, episode);
    }
  }

  handleDimensionEnter({
    dimension,
    prevDimension,
    pos,
  }: {
    dimension?: unknown;
    prevDimension?: unknown;
    pos?: unknown;
  } = {}): void {
    const dim = bareName(asString(dimension));
    const prev = bareName(asString(prevDimension));
    if (!dim || (prev && prev === dim)) return;
    const cleanPos = isValidPoint(pos) ? { x: Math.round(pos.x), y: Math.round(pos.y), z: Math.round(pos.z) } : undefined;
    this._offerFact(
      'dimension_enter',
      dim,
      {
        payload: {
          ...(prev ? { prev } : {}),
          ...(cleanPos ? { pos: cleanPos } : {}),
        },
      },
      6,
      `${prev}->${dim}:${this.clock()}`,
    );
  }

  handleRespawnAfterDeath({
    deathCause,
    deathPos,
    dimension,
  }: {
    deathCause?: unknown;
    deathPos?: unknown;
    dimension?: unknown;
  } = {}): void {
    const subject = bareName(asString(deathCause)) || 'death';
    const cleanPos = isValidPoint(deathPos)
      ? { x: Math.round(deathPos.x), y: Math.round(deathPos.y), z: Math.round(deathPos.z) }
      : undefined;
    const dim = bareName(asString(dimension));
    this._offerFact(
      'respawn_after_death',
      subject,
      {
        payload: {
          ...(cleanPos ? { pos: cleanPos } : {}),
          ...(dim ? { dimension: dim } : {}),
        },
      },
      6,
      `respawn:${subject}:${this.clock()}`,
    );
  }

  handleBossSighting({
    name,
    entityId,
    pos,
  }: {
    name?: unknown;
    entityId?: unknown;
    pos?: unknown;
  } = {}): void {
    const subject = bareName(asString(name));
    if (!subject || !BOSS_SIGHTING_NAMES.has(subject)) return;
    const cleanPos = isValidPoint(pos) ? { x: Math.round(pos.x), y: Math.round(pos.y), z: Math.round(pos.z) } : undefined;
    const eid = typeof entityId === 'number' || typeof entityId === 'string' ? entityId : undefined;
    this._offerFact(
      'boss_sighting',
      subject,
      {
        payload: {
          ...(eid !== undefined ? { entity_id: eid } : {}),
          ...(cleanPos ? { pos: cleanPos } : {}),
        },
      },
      6,
      `boss:${subject}:${eid ?? 'any'}`,
    );
  }

  handleLowHpClutch({
    health,
    source,
  }: {
    health?: unknown;
    source?: unknown;
  } = {}): void {
    const hp = asNumber(health);
    if (hp === undefined || hp <= 0 || hp > 6) return;
    const subject = bareName(asString(source)) || 'hazard';
    this._offerFact(
      'low_hp_clutch',
      subject,
      {
        payload: {
          health: Math.round(hp * 10) / 10,
        },
      },
      7,
      `clutch:${subject}:${Math.floor(this.clock() / 15_000)}`,
    );
  }

  resetFacts(): void {
    this._seen = new Set();
    this._ownerPresence = new Map();
    this._drops = new Map();
    this._pickups = new Map();
    this._commitmentVerifier.clear();
    this._weather = null;
    this._biome = null;
    this._night = false;
    this._offer = null;
    this._inventory = null;
    this._gain = null;
    this._candidate = null;
    this._deferredFact = null;
  }

  resetForEpoch(): void {
    this.getEvents?.()?.clearPendingLocalAnswers?.();
    this.resetFacts();
  }
}
