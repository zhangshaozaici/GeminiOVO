import {
  AUTONOMY_TIERS,
  LIMITS,
  CONNECTION_STATES as C,
  formatItemZh,
  isHighValueDrop,
  isValidPoint,
  toCellKey,
} from '../contracts/index.js';
import { isHostileEntity } from '../policy/index.js';
import {
  HOME_CHECK_RE,
  classifyOwnerOrder,
  classifyTier1Query,
  isOwnerDirectiveOrCorrection,
  type MissionProgressLike,
} from './chat/intent-classifier.js';
import {
  mentionsItemOrResource,
  summarizeContainers,
  summarizeGear,
  summarizeInventory,
} from './chat/inventory-responder.js';
import {
  bareName,
  formatCoords,
  formatDimLabel,
  getChatTemplates,
  hostileLabel,
  humanizeIssueReason,
  resolveLocale,
  sanitizeChatLine,
  separation,
  type ChatLocaleBundle,
} from './chat/templates.js';
import {
  CommitmentVerifier,
  detectCommitmentRequest,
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
export const DEFAULT_AMBIENT_COOLDOWN_MS = 18_000;
export const DEFAULT_OWNER_AWAY_THRESHOLD_MS = 60_000;

const FACT_LIFE_MS = 3000;
const PICKUP_WINDOW_MS = 900;
const OFFER_WINDOW_MS = 6000;
const RECENT_LINES = 4;

function getMethod(target: unknown, key: string): ((...args: unknown[]) => unknown) | null {
  const rec = asRecord(target);
  const fn = rec?.[key];
  if (typeof fn !== 'function') return null;
  return (...args: unknown[]): unknown => fn.apply(rec, args);
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === 'object' || typeof value === 'function') &&
    value !== null &&
    typeof (value as { then?: unknown }).then === 'function'
  );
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

export interface PendingAckBox {
  seq: number | null;
  safeText: string;
  epoch: number | undefined;
}

export interface DeferredSpawnAckPayload {
  category: string;
  queryText: string;
  epoch: number | undefined;
  createdAt: number;
  chatKind: string;
  ownerName: string | null;
}

export interface DeferredSpawnAckEntry extends DeferredSpawnAckPayload {
  seq: number;
}

export interface OwnerQueryPrepResult {
  local_acked: boolean;
  answered: boolean;
  kind: string;
  local_answered?: boolean;
  tier1Answered?: boolean;
  local_ack_text?: string;
  pendingAckBox?: PendingAckBox;
  deferred?: DeferredSpawnAckPayload;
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
  lines: readonly string[];
  silent?: unknown;
  prev?: unknown;
  expression?: MicroExpressionOpts;
  count?: number;
  entityId?: number | string;
  inventorySeq?: number;
}

interface FactCandidate {
  kind: string;
  subject: unknown;
  evidence: FactEvidence;
  significance: number;
  expiresAt: number;
}

interface SnapshotContext {
  snap: SnapshotLike | null;
  pos: Point3 | null;
  posStr: string | null;
  dimRaw: string | null;
  dimLabel: string | null;
  dimPrefix: string;
  activeJob: OwnerChatJobLike | null;
  halted: boolean;
  actionLabel: string | null;
  playbookLabel: string | null;
  activity: string;
  inWater: boolean;
  breathState: string | null;
  activeReflex: UnknownRecord | null;
  bodySituation: string | null;
  hp: number | null;
  food: number | null;
  healthSummary: string | null;
  nearbyHostiles: unknown[];
  recentIssue: string | null;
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
  ownerAck?: boolean;
  ownerAckCooldownMs?: number;
  ambientChat?: boolean;
  ambientCooldownMs?: number;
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
  ownerAck: boolean;
  ownerAckCooldownMs: number;
  ambientChat: boolean;
  ambientCooldownMs: number;
  ownerAwayThresholdMs: number;
  locale: string;
  _explicitLocale: string | null;
  clock: () => number;
  deferredSpawnAcks: Map<number, DeferredSpawnAckEntry>;
  _lastOwnerAckAt: number;
  _lastWireChatAt: number;
  _lastAmbientAt: number;
  _lastSocialAt: number;
  _recentLines: string[];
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
    ownerAck = true,
    ownerAckCooldownMs = DEFAULT_OWNER_ACK_COOLDOWN_MS,
    ambientChat = true,
    ambientCooldownMs = DEFAULT_AMBIENT_COOLDOWN_MS,
    ownerAwayThresholdMs = DEFAULT_OWNER_AWAY_THRESHOLD_MS,
    locale,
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
    this.ownerAck = ownerAck !== false;
    this.ownerAckCooldownMs = Number.isFinite(ownerAckCooldownMs) && ownerAckCooldownMs >= 0 ? ownerAckCooldownMs : DEFAULT_OWNER_ACK_COOLDOWN_MS;
    this.ambientChat = ambientChat !== false;
    this.ambientCooldownMs = Number.isFinite(ambientCooldownMs) && ambientCooldownMs >= 0 ? ambientCooldownMs : DEFAULT_AMBIENT_COOLDOWN_MS;
    this.ownerAwayThresholdMs = Number.isFinite(ownerAwayThresholdMs) && ownerAwayThresholdMs >= 0 ? ownerAwayThresholdMs : DEFAULT_OWNER_AWAY_THRESHOLD_MS;
    this._explicitLocale = typeof locale === 'string' && locale.trim() ? resolveLocale(locale) : null;
    this.locale = this._explicitLocale ?? resolveLocale(undefined);
    this.clock = clock;

    this.deferredSpawnAcks = new Map();
    this._lastOwnerAckAt = -Infinity;
    this._lastWireChatAt = -Infinity;
    this._lastAmbientAt = -Infinity;
    this._lastSocialAt = -Infinity;
    this._recentLines = [];
    this._socialBuffer = [];
    this._commitmentVerifier = new CommitmentVerifier({
      getMemoryStore: () => this.getMemoryStore?.(),
      getWorldKey: () => this.getWorldKey?.() ?? 'local',
      getActiveJob: () => this.getActiveJob?.(),
      sendAmbient: (safeText, now) => {
        this._sendBestEffort(safeText, { lane: 'ambient', now });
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

  _isOwnerAckEnabled(): boolean {
    if (!this.ownerAck || this.isClosed() || this.isDisconnecting()) return false;
    if (this.getProfileMeta?.()?.ownerAck === false) return false;
    return true;
  }

  _isAmbientEnabled(): boolean {
    if (!this.ambientChat || this.isClosed() || this.isDisconnecting()) return false;
    if (this.getProfileMeta?.()?.ambientChat === false) return false;
    return true;
  }

  _mentionsItemOrResource(q: string): boolean {
    return mentionsItemOrResource(q);
  }

  classifyTier1(queryText: unknown, { skipStopCheck = false }: { skipStopCheck?: boolean } = {}): string | null {
    return classifyTier1Query(queryText, {
      skipStopCheck,
      mentionsItemOrResource: (q) => this._mentionsItemOrResource(q),
      getActiveMissionProgress: this.getActiveMissionProgress,
    });
  }

  _pickLine(...lines: string[]): string {
    return (lines.find((line) => !this._recentLines.includes(line)) ??
      this._recentLines.find((line) => lines.includes(line))) as string;
  }

  _rememberLine(line: string): void {
    this._recentLines = [...this._recentLines.filter((recent) => recent !== line).slice(1 - RECENT_LINES), line];
  }

  _sendBestEffort(
    safeText: string,
    { lane, now, onResolve, onReject }: { lane: string; now: number; onResolve?: () => void; onReject?: () => void },
  ): 'blocked' | 'failed' | 'pending' | 'sent' {
    if (!this.canSpeak({ lane, now })) return 'blocked';
    const body = this.getBody?.();
    if (typeof body?.chat !== 'function') return 'failed';
    const chatFn = body.chat.bind(body);
    const previousWire = this._lastWireChatAt;
    const previousAmbient = this._lastAmbientAt;
    try {
      const policy = this.getCommandPolicy?.();
      const dispatch = (line: string): unknown => chatFn(line);
      let res: unknown;
      if (policy) {
        const dispatchPlainChat = getMethod(policy, 'dispatchPlainChat');
        if (!dispatchPlainChat) return 'failed';
        res = dispatchPlainChat(safeText, dispatch);
      } else {
        res = dispatch(safeText);
      }
      this.recordSpeech({ lane, now });
      if (isThenable(res)) {
        Promise.resolve(res).then(
          () => {
            this._rememberLine(safeText);
            try { onResolve?.(); } catch {}
          },
          () => {
            if (this._lastWireChatAt === now) this._lastWireChatAt = previousWire;
            if (lane === 'ambient' && this._lastAmbientAt === now) this._lastAmbientAt = previousAmbient;
            try { onReject?.(); } catch {}
          },
        );
        return 'pending';
      }
      this._rememberLine(safeText);
      return 'sent';
    } catch {
      return 'failed';
    }
  }

  _markEventLocalAcked(seq: number, safeText: string, { answered = false }: { answered?: boolean } = {}): boolean {
    return Boolean(this.getEvents?.()?.markQueryLocalAcked?.(seq, safeText, { answered: Boolean(answered) }));
  }

  _clearEventLocalAcked(seq: number): void {
    this.getEvents?.()?.clearQueryLocalAcked?.(seq);
  }

  _resolveLocale(): string {
    return this._explicitLocale ?? resolveLocale(this.getProfileMeta?.()?.locale ?? this.locale);
  }

  _templates(): ChatLocaleBundle {
    return getChatTemplates(this._resolveLocale());
  }

  _snapshotContext(): SnapshotContext {
    const locale = this._resolveLocale();
    const tpl = getChatTemplates(locale);
    const body = this.getBody?.();
    let snap: SnapshotLike | null = null;
    try { snap = body?.snapshot?.() ?? null; } catch {}
    const snapRec = asRecord(snap);
    const pos = isValidPoint(snap?.pos) ? snap.pos : null;
    const posStr = formatCoords(pos);
    let dimRaw = snap?.dimension ?? null;
    if (!dimRaw) {
      try { dimRaw = body?.dimension?.() ?? null; } catch {}
    }
    const dimLabel = formatDimLabel(dimRaw, locale);
    const dimPrefix = dimLabel ? `${dimLabel} ` : '';
    const activeJob = this.getActiveJob?.() ?? null;
    const arbiter = this.getArbiter?.();
    const stopLatch = this.getStopLatch?.();
    const activeAction = arbiter?.lease?.action ?? null;
    const actionLabel = activeAction && Object.hasOwn(tpl.actions, activeAction) ? tpl.actions[activeAction] : null;
    const playbookId = asString(activeJob?.stepPlaybook) ?? asString(asRecord(activeJob?.inputSummary)?.playbook) ?? null;
    const playbookLabel = playbookId
      ? (Object.hasOwn(tpl.playbooks, playbookId) ? tpl.playbooks[playbookId] : tpl.formatUnknownPlaybook(playbookId))
      : null;
    const inWater = snap?.inWater === true;
    const breathState = typeof snapRec?.breathState === 'string' ? snapRec.breathState : null;
    const activeReflex = asRecord(snapRec?.activeReflex);
    let bodySituation: string | null = null;
    if (breathState === 'danger' || activeReflex?.hazard === 'drowning') {
      bodySituation = '正赶紧往水面上躲着喘气';
    } else if (breathState === 'recovering') {
      bodySituation = '刚从水里喘过气来';
    } else if (activeReflex?.action === 'mc.attack') {
      const targetZh = hostileLabel(activeReflex.target, locale);
      bodySituation = targetZh ? `正应对旁边的${targetZh}` : '正应对附近的敌怪';
    } else if (activeReflex) {
      bodySituation = '正先躲开眼前这点危险';
    } else if (inWater) {
      bodySituation = activeJob ? `${actionLabel ?? playbookLabel ?? '在水里干活'}` : '这会儿在水里呆着';
    }
    const halted = Boolean(stopLatch?.halted);
    const activity =
      bodySituation ??
      actionLabel ??
      (activeJob ? (playbookLabel ?? '正在忙手头的活') : halted ? '已经收手，在等你' : '手头空闲着');
    const hp = typeof snap?.health === 'number' && Number.isFinite(snap.health) ? Math.round(snap.health) : null;
    const food = typeof snap?.food === 'number' && Number.isFinite(snap.food) ? Math.round(snap.food) : null;
    const healthSummary =
      hp === 20
        ? food !== null && food < 16
          ? `满血，饱食 ${food}/20`
          : '满血'
        : hp !== null && food !== null
          ? `血量 ${hp}/20，饱食 ${food}/20`
          : hp !== null
            ? `血量 ${hp}/20`
            : null;
    const nearbyHostiles = asArray(snapRec?.nearby).filter((e) => isHostileEntity(e, undefined));
    const issue = this.getLastIssue?.();
    const rawIssue = !activeJob && issue?.reason && this.clock() - (issue.at ?? 0) <= 30_000 ? issue.reason : null;
    const recentIssue = humanizeIssueReason(rawIssue, locale);
    return {
      snap,
      pos,
      posStr,
      dimRaw,
      dimLabel,
      dimPrefix,
      activeJob,
      halted,
      actionLabel,
      playbookLabel,
      activity,
      inWater,
      breathState,
      activeReflex,
      bodySituation,
      hp,
      food,
      healthSummary,
      nearbyHostiles,
      recentIssue,
    };
  }

  _readInventoryCounts(): { counts: Map<string, number>; emptySlots: number | null; stale: boolean } | null {
    const body = this.getBody?.();
    let raw: unknown = null;
    try {
      if (typeof body?.slotSnapshot === 'function') {
        raw = body.slotSnapshot();
      } else {
        const driverSlotSnapshot = getMethod(body?.driver, 'slotSnapshot');
        raw = driverSlotSnapshot ? driverSlotSnapshot() : null;
      }
    } catch {}
    const rawRec = asRecord(raw);
    const stale = Boolean(rawRec?.stale);
    const slots = Array.isArray(raw) ? raw : Array.isArray(rawRec?.slots) ? rawRec.slots : null;
    if (slots) {
      const counts = new Map<string, number>();
      let emptySlots = 0;
      for (let slot = 5; slot <= 45; slot++) {
        const stack = asRecord(slots[slot]);
        const stackName = asString(stack?.name);
        if (!stackName) {
          if (slot >= 9 && slot <= 44) emptySlots++;
          continue;
        }
        const cleanName = stackName.replace(/^minecraft:/, '');
        counts.set(cleanName, (counts.get(cleanName) ?? 0) + (asNumber(stack?.count) ?? 1));
      }
      return { counts, emptySlots, stale };
    }
    let snap: SnapshotLike | null = null;
    try { snap = body?.snapshot?.() ?? null; } catch {}
    const snapRec = asRecord(snap);
    const invRec = asRecord(snap?.inventory);
    if (invRec) {
      const counts = new Map<string, number>();
      for (const [name, cnt] of Object.entries(invRec)) {
        const num = asNumber(cnt);
        if (num !== undefined && num > 0) counts.set(name.replace(/^minecraft:/, ''), num);
      }
      const eqRec = asRecord(snap?.equipment);
      if (eqRec) {
        for (const armorKey of ['head', 'torso', 'legs', 'feet'] as const) {
          const worn = eqRec[armorKey];
          if (typeof worn === 'string' && worn) {
            const cleanWorn = worn.replace(/^minecraft:/, '');
            counts.set(cleanWorn, (counts.get(cleanWorn) ?? 0) + 1);
          }
        }
      }
      return { counts, emptySlots: asNumber(snapRec?.emptySlots) ?? null, stale: Boolean(snapRec?.stale) };
    }
    return null;
  }

  _summarizeInventory(queryText: unknown): string | null {
    const inv = this._readInventoryCounts();
    if (!inv) return null;
    return summarizeInventory({
      counts: inv.counts,
      emptySlots: inv.emptySlots,
      stale: inv.stale,
      queryText,
      pickLine: (...lines) => this._pickLine(...lines),
    });
  }

  _summarizeGear(ctx: SnapshotContext, queryText: unknown): string | null {
    return summarizeGear({
      snap: ctx.snap,
      queryText,
      pickLine: (...lines) => this._pickLine(...lines),
    });
  }

  _summarizeContainers(queryText: unknown): string | null {
    let records: unknown;
    try {
      const knownContainers = getMethod(this.getBody?.(), 'knownContainers');
      records = knownContainers ? knownContainers(32) : undefined;
    } catch {}
    if (!Array.isArray(records)) return null;
    return summarizeContainers({
      records,
      queryText,
      pickLine: (...lines) => this._pickLine(...lines),
      formatCoords,
      bareName,
    });
  }

  _summarizeLocation(queryText: unknown, ctx: SnapshotContext): string | null {
    const q = String(queryText ?? '');
    const anchor = this.getBaseAnchor?.() ?? null;
    const anchorRec = asRecord(anchor);
    const rawAnchorPos = anchorRec ? (anchorRec.pos ?? anchorRec) : null;
    const anchorPos = isValidPoint(rawAnchorPos) ? rawAnchorPos : null;
    const hasHome = Boolean(anchorRec && anchorPos);
    const anchorDimStr = asString(anchorRec?.dimension);
    const anchorDim = hasHome && anchorDimStr ? anchorDimStr.replace(/^minecraft:/, '') : null;
    const curDim = ctx.dimRaw ? String(ctx.dimRaw).replace(/^minecraft:/, '') : null;
    const sameDim = !anchorDim || anchorDim === curDim;
    const dist =
      hasHome && anchorPos && ctx.pos && sameDim
        ? Math.round(Math.hypot(ctx.pos.x - anchorPos.x, ctx.pos.y - anchorPos.y, ctx.pos.z - anchorPos.z))
        : null;
    const radius = asNumber(anchorRec?.radius) ?? 24;
    const inHome = dist !== null && dist <= radius;

    if (HOME_CHECK_RE.test(q)) {
      const actionNote = ctx.bodySituation || ctx.activeJob || ctx.halted ? `，${ctx.activity}` : '';
      if (!hasHome || (anchorDim && !curDim)) return null;
      if (!sameDim) {
        return `还没回来，我还在${ctx.dimLabel ?? curDim} ${ctx.posStr ?? '这边'}（家在${formatDimLabel(anchorDim, this._resolveLocale())}）${actionNote}。`;
      }
      if (!ctx.pos) return null;
      if (inHome) {
        return `已经回到家附近了，现在在${ctx.dimPrefix}${ctx.posStr}（离家约 ${dist} 格）${actionNote}。`;
      }
      return `还没到家，我现在在${ctx.dimPrefix}${ctx.posStr}，离家还有约 ${dist} 格${actionNote}。`;
    }

    if (!ctx.posStr) return null;
    const homeHint = dist !== null ? (inHome ? '（在家附近）' : `（离家约 ${dist} 格）`) : '';
    const stateTail = ctx.bodySituation
      ? `，${ctx.bodySituation}`
      : ctx.activeJob
        ? `，${ctx.activity}`
        : ctx.halted
          ? '，刚才先停手了'
          : '';
    const place = `${ctx.dimPrefix}${ctx.posStr}${homeHint}${stateTail}${ctx.healthSummary ? `，${ctx.healthSummary}` : ''}`;
    return this._pickLine(`我在${place}。`, `在这儿：${place}。`);
  }

  buildTier1Outcome(category: string, queryText: unknown): { text: string | null; answered: boolean } {
    const q = String(queryText ?? '');
    const ctx = this._snapshotContext();
    let reply: string | null = null;
    switch (category) {
      case 'containers':
        reply = this._summarizeContainers(queryText);
        break;
      case 'gear':
        reply = this._summarizeGear(ctx, queryText);
        break;
      case 'vitals': {
        if (
          (ctx.hp === null && /血|生命值|\b(?:hp|health)\b/i.test(q)) ||
          (ctx.food === null && /饱食|饥饿|饿|\b(?:food|hunger)\b/i.test(q))
        ) {
          break;
        }
        const vitalsText = [
          ctx.hp !== null && `血量 ${ctx.hp}/20`,
          ctx.food !== null && `饱食 ${ctx.food}/20`,
        ]
          .filter(Boolean)
          .join('，');
        if (!vitalsText) break;
        const threatHint = ctx.nearbyHostiles.length > 0 ? `，附近有 ${ctx.nearbyHostiles.length} 只敌怪` : '';
        const sitHint = ctx.bodySituation || ctx.activeJob ? `，${ctx.activity}` : '';
        const detail = `${vitalsText}${threatHint}${sitHint}${ctx.posStr ? `，在 ${ctx.posStr}` : ''}`;
        reply = this._pickLine(`我这会儿${detail}。`, `喏，${detail}。`);
        break;
      }
      case 'inventory':
        reply = this._summarizeInventory(queryText);
        break;
      case 'mission_quota': {
        const mp = this.getActiveMissionProgress?.();
        if (
          !mp ||
          typeof mp.target !== 'number' ||
          !Number.isFinite(mp.target) ||
          mp.target <= 0 ||
          typeof mp.confirmed !== 'number' ||
          !Number.isFinite(mp.confirmed)
        ) {
          break;
        }
        const item = mp.item ? formatItemZh(mp.item) : '';
        const unit = mp.item === 'diamond' ? '颗' : '个';
        const goal = `${item ? `${item} ` : ''}${mp.target} ${unit}`;
        const confirmed = Math.max(0, mp.confirmed);
        const remaining =
          typeof mp.remaining === 'number' && Number.isFinite(mp.remaining)
            ? Math.max(0, mp.remaining)
            : Math.max(0, mp.target - confirmed);
        reply =
          remaining !== 0 || confirmed < mp.target
            ? this._pickLine(
                `这趟要 ${goal}。数过 ${confirmed} ${unit}啦，还差 ${remaining} ${unit}。`,
                `还差 ${remaining} ${unit}！目标 ${goal}，账上已经有 ${confirmed} ${unit}。`,
              )
            : this._pickLine(
                `${goal}，齐啦！${confirmed > mp.target ? `我数到 ${confirmed} ${unit}。` : '这趟的数够了。'}`,
                `够数啦！目标 ${goal}，我数到 ${confirmed} ${unit}。`,
              );
        break;
      }
      case 'location':
        reply = this._summarizeLocation(queryText, ctx);
        break;
      case 'activity': {
        const active = ctx.bodySituation || ctx.halted || ctx.activeJob || ctx.actionLabel;
        if (!active && !ctx.snap) break;
        const place = ctx.posStr ? `，在${ctx.dimPrefix}${ctx.posStr}` : '';
        const issue = ctx.recentIssue ? `（${ctx.recentIssue}）` : '';
        if (active) {
          const detail = `${ctx.activity}${place}${issue || (ctx.healthSummary ? `，${ctx.healthSummary}` : '')}`;
          reply = this._pickLine(`我${detail}。`, `嗯，${detail}。`);
        } else {
          reply = this._pickLine(`这会儿手头空闲着${place}${issue}。要搭把手吗？`, `我这会儿空闲${place}${issue}，你说吧。`);
        }
        break;
      }
      case 'greeting': {
        const statusBit =
          ctx.bodySituation || ctx.activeJob || ctx.actionLabel
            ? `，${ctx.activity}`
            : ctx.halted
              ? '，刚先停着呢'
              : '';
        const place = ctx.posStr ? `，我在 ${ctx.posStr}` : '';
        reply = this._pickLine(`在呢${statusBit}${place}。`, `哎，听着呢${statusBit}${place}。`, `我在这儿${statusBit}${place}。`);
        break;
      }
      default:
        return { text: null, answered: false };
    }
    const text = sanitizeChatLine(reply);
    return { text, answered: Boolean(text) };
  }

  buildTier1Reply(category: string, queryText: unknown): string | null {
    return this.buildTier1Outcome(category, queryText).text;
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

  _dispatchAckChat({
    safeText,
    epoch = this.getEpoch?.() ?? undefined,
    now = this.clock(),
    seq = null,
    pendingAckBox = null,
    chatKind = null,
    metricStartAt = now,
    ownerName = null,
    withTurnExpression = false,
  }: {
    safeText: string;
    epoch?: number | undefined;
    now?: number;
    seq?: number | null;
    pendingAckBox?: PendingAckBox | null;
    chatKind?: string | null;
    metricStartAt?: number;
    ownerName?: string | null;
    withTurnExpression?: boolean;
  }): 'blocked' | 'failed' | 'pending' | 'sent' {
    const prevOwnerAckAt = this._lastOwnerAckAt;
    const getSeq = (): number | null => pendingAckBox?.seq ?? seq;
    const finishSuccess = (at: number): void => {
      const targetSeq = getSeq();
      if (this.isClosed() || (epoch != null && this.getEpoch?.() !== epoch)) {
        if (!this.isClosed() && targetSeq != null) this._clearEventLocalAcked(targetSeq);
        return;
      }
      if (targetSeq != null) this._markEventLocalAcked(targetSeq, safeText, { answered: true });
      if (chatKind) this._recordMetric(chatKind, Math.max(0, at - metricStartAt));
    };
    const sendStatus = this._sendBestEffort(safeText, {
      lane: 'owner',
      now,
      onResolve: () => finishSuccess(this.clock()),
      onReject: () => {
        if (this._lastOwnerAckAt === now) this._lastOwnerAckAt = prevOwnerAckAt;
        const targetSeq = getSeq();
        if (targetSeq != null) this._clearEventLocalAcked(targetSeq);
      },
    });
    if (sendStatus === 'failed' || sendStatus === 'blocked') return sendStatus;
    this._lastOwnerAckAt = now;
    if (withTurnExpression) this.triggerMicroExpression('turn', { ownerName });
    if (sendStatus === 'pending') return 'pending';
    finishSuccess(now);
    return 'sent';
  }

  prepareOwnerQuery(
    msg: ChatMessageLike | null | undefined,
    {
      epoch,
      isSpawning = false,
      stopChecked = false,
      order = stopChecked ? null : classifyOwnerOrder(msg?.text),
    }: { epoch?: unknown; isSpawning?: boolean; stopChecked?: boolean; order?: string | null } = {},
  ): OwnerQueryPrepResult {
    const now = this.clock();
    const resolvedEpoch = asNumber(epoch);
    const ownerName = asString(msg?.name) ?? null;
    this._candidate = null;
    this._recordMetric('owner_query');
    if (!this._isOwnerAckEnabled() || msg?.silent === true) {
      return { local_acked: false, answered: false, kind: 'disabled' };
    }
    const text = String(msg?.text ?? '');
    if (order === 'stop') {
      return { local_acked: false, answered: false, kind: 'stop' };
    }
    const tier1Category = order === 'directive' ? null : this.classifyTier1(text, { skipStopCheck: true });
    if (tier1Category) {
      if (now - this._lastOwnerAckAt < this.ownerAckCooldownMs) {
        return { local_acked: false, answered: false, kind: 'tier1_cooldown' };
      }
      if (isSpawning) {
        return {
          local_acked: false,
          answered: false,
          kind: 'tier1_deferred_spawn',
          deferred: { category: tier1Category, queryText: text, epoch: resolvedEpoch, createdAt: now, chatKind: 'tier1_factual', ownerName },
        };
      }
      const { text: safeText, answered } = this.buildTier1Outcome(tier1Category, text);
      if (!answered || !safeText) return { local_acked: false, answered: false, kind: 'tier1_empty' };
      const targetEpoch = resolvedEpoch ?? this.getEpoch?.() ?? undefined;
      const pendingAckBox: PendingAckBox = { seq: null, safeText, epoch: targetEpoch };
      const status = this._dispatchAckChat({
        safeText,
        epoch: targetEpoch,
        now,
        pendingAckBox,
        chatKind: 'tier1_factual',
        ownerName,
        withTurnExpression: true,
      });
      if (status === 'failed') return { local_acked: false, answered: false, kind: 'tier1_send_failed' };
      if (status === 'blocked') return { local_acked: false, answered: false, kind: 'tier1_cooldown' };
      if (status === 'pending') {
        return { local_acked: false, answered: false, tier1Answered: true, kind: 'tier1_pending', pendingAckBox };
      }
      return { local_acked: true, answered: true, local_ack_text: safeText, kind: 'tier1' };
    }

    return { local_acked: false, answered: false, kind: 'defer_to_brain', epoch: resolvedEpoch, createdAt: now, ownerName };
  }

  afterQueryAppended(
    event: OwnerQueryEventLike | null | undefined,
    msg: ChatMessageLike | null | undefined,
    prep: OwnerQueryPrepResult | null | undefined,
  ): void {
    if (!event || !prep) return;
    if (prep.pendingAckBox) {
      prep.pendingAckBox.seq = event.seq;
    }
    if (prep.deferred) {
      this.deferredSpawnAcks.set(event.seq, { seq: event.seq, ...prep.deferred });
      return;
    }
    if (prep.kind === 'defer_to_brain') {
      this.triggerMicroExpression('turn', { ownerName: asString(msg?.name) ?? null });
    }
  }

  flushDeferredSpawnAcks(): void {
    if (!this.deferredSpawnAcks.size) return;
    if (this.getState?.() !== C.READY || this.isClosed() || this.isDisconnecting()) return;
    const curEpoch = this.getEpoch?.() ?? undefined;
    const byCategory = new Map<string | number, DeferredSpawnAckEntry>();
    for (const item of this.deferredSpawnAcks.values()) {
      if (item.epoch === curEpoch) byCategory.set(item.category ?? item.seq, item);
    }
    this.deferredSpawnAcks.clear();
    if (!this._isOwnerAckEnabled()) return;

    for (const item of byCategory.values()) {
      const now = this.clock();
      const { text: safeText, answered } = this.buildTier1Outcome(item.category, item.queryText);
      if (!answered || !safeText) continue;
      this._dispatchAckChat({
        safeText,
        epoch: curEpoch,
        now,
        seq: item.seq,
        chatKind: item.chatKind,
        metricStartAt: item.createdAt ?? now,
        ownerName: item.ownerName ?? null,
        withTurnExpression: true,
      });
    }
  }

  clearDeferredSpawnAcks(): void {
    this.deferredSpawnAcks.clear();
  }

  cancelPendingAcks({ replyTo = null, clearAll = false }: { replyTo?: unknown; clearAll?: unknown } = {}): void {
    if (clearAll) {
      this.deferredSpawnAcks.clear();
    } else if (typeof replyTo === 'number') {
      this.deferredSpawnAcks.delete(replyTo);
    }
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

  recordSpeech({ lane = 'ambient', now = this.clock() }: { lane?: string; now?: number } = {}): void {
    this._lastWireChatAt = now;
    if (lane === 'ambient') this._lastAmbientAt = now;
    this._candidate = null;
  }

  _offerFact(kind: string, subject: unknown, evidence: FactEvidence, significance: number, episode: unknown): void {
    if (!this._isAmbientEnabled()) return;
    const key = JSON.stringify([kind, subject, episode]);
    if (this._seen.has(key)) return;
    this._seen.add(key);
    if (this._seen.size > 128) this._seen.delete(this._seen.values().next().value!);
    if (this._silent() || evidence.silent) return;
    const now = this.clock();
    if (this._candidate && this._candidate.expiresAt <= now) this._candidate = null;
    if (!this._candidate) queueMicrotask(() => this._speakFact());
    if (!this._candidate || significance > this._candidate.significance) {
      this._candidate = { kind, subject, evidence, significance, expiresAt: now + FACT_LIFE_MS };
    }
  }

  _speakFact(): void {
    const fact = this._candidate;
    const now = this.clock();
    this._candidate = null;
    if (!fact || now >= fact.expiresAt) return;
    const { lines, expression } = fact.evidence;
    const text = sanitizeChatLine(this._pickLine(...lines));
    if (!text) return;
    const status = this._sendBestEffort(text, {
      lane: 'ambient',
      now,
      onResolve: () => this._recordMetric('ambient'),
    });
    if (status === 'sent') this._recordMetric('ambient');
    if (expression && (status === 'sent' || status === 'pending')) this.triggerMicroExpression('wave', expression);
  }

  handleEnvironment(evt: EnvironmentEventLike): void {
    if (evt.silent === true) return;
    const now = this.clock();
    const tpl = this._templates();
    const evtType = asString(evt.type);
    if (evtType === 'weather') {
      const weather = asString(evt.weather);
      if (weather && evt.prev !== weather && this._weather !== weather && Object.hasOwn(tpl.weather, weather)) {
        this._weather = weather;
        if (weather !== 'clear' || evt.prev === 'rain' || evt.prev === 'thunder') {
          this._offerFact('weather', weather, { lines: tpl.weather[weather], prev: evt.prev }, 1, now);
        }
      }
    } else if (evtType === 'dayPhase') {
      const dayPhase = asString(evt.dayPhase);
      if (dayPhase === 'dawn' || dayPhase === 'day') this._night = false;
      if (!this._night && (dayPhase === 'dusk' || dayPhase === 'night')) {
        this._night = true;
        this._offerFact('night', 'sky', { lines: tpl.ambient[dayPhase] }, 1, now);
      }
    } else if (evtType === 'owner_near') {
      const key = asString(evt.uuid) ?? asString(evt.player) ?? 'owner';
      const away = asNumber(evt.awayMs) ?? now - (this._ownerPresence.get(key) ?? -Infinity);
      this._ownerPresence.set(key, now);
      if (away > this.ownerAwayThresholdMs) {
        const entityId = typeof evt.entityId === 'number' || typeof evt.entityId === 'string' ? evt.entityId : null;
        this._offerFact(
          'greeting',
          key,
          { lines: tpl.ambient.ownerNear, expression: { entityId, ownerName: asString(evt.player) ?? null } },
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
    const tpl = this._templates();
    const label = tpl.biomes[biomeStr];
    if (was && Object.hasOwn(tpl.biomes, biomeStr)) {
      this._offerFact(
        'biome',
        biomeStr,
        { lines: tpl.formatBiomeArrival(label) },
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
    const locale = this._resolveLocale();
    for (const sighting of collectTacticalTransitionSightings(prevFrame, nextFrame, { locale })) {
      this._offerFact('sighting', sighting.name, { lines: sighting.lines, silent: sighting.silent }, sighting.significance, sighting.episode);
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
   * Handles multiplayer social chat with bounded 8-entry dedup buffer,
   * 2-player / 3+-player / whisper turn-taking, and owner/friend/stranger trust tiers.
   */
  handleSocialChat(
    msg: ChatMessageLike | null | undefined,
    {
      role = 'stranger',
      channel = null,
      onlinePlayers = null,
      memoryStore = null,
      worldKey = null,
      allowReply = true,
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
    commitment?: UnknownRecord | null;
    commitmentRequest?: {
      player: string;
      role: string;
      kind: string;
      item: string | null;
      count: number;
      note: string;
    };
    replyText?: string | null;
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
    let commitment: UnknownRecord | null = null;
    let commitmentRequest: {
      player: string;
      role: string;
      kind: string;
      item: string | null;
      count: number;
      note: string;
    } | null = null;
    let replyText: string | null = null;

    const tpl = this._templates();
    if (role === 'stranger') {
      if (req || isOrder) {
        decision = 'decline_stranger';
        replyText = tpl.social.declineStranger;
      } else if (resolvedChannel === 'whisper' || addressed) {
        decision = 'friendly_chat';
        replyText = tpl.social.friendlyStranger(sender);
      }
    } else if (role === 'friend') {
      if (req) {
        commitmentRequest = { player: sender, role, kind: req.kind, item: req.item, count: req.count, note: req.note };
        decision = 'commitment_requested';
        if (resolvedChannel === 'whisper' || players <= 2 || addressed) {
          replyText = tpl.social.friendCommitmentRequest(sender);
        }
      } else if (resolvedChannel === 'whisper' || players <= 2 || addressed) {
        decision = 'friendly_chat';
        replyText = resolvedChannel === 'whisper' ? tpl.social.friendlyWhisper(sender) : tpl.social.friendlyPublic(sender);
      }
    } else if (role === 'owner') {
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
        const label = req.item ? `${req.count}个${formatItemZh(req.item)}` : tpl.social.fallbackSupplyLabel;
        replyText = tpl.social.ownerCommitmentRecorded(label);
      } else if (resolvedChannel === 'whisper' || players <= 2 || addressed) {
        decision = 'friendly_chat';
        replyText = resolvedChannel === 'whisper' ? tpl.social.friendlyWhisper(sender) : tpl.social.friendlyPublic(sender);
      }
    }

    let sent = false;
    const busyWithJob = Boolean(this.getActiveJob?.());
    if (replyText && allowReply && !busyWithJob && now - this._lastSocialAt >= 2000) {
      const safe = sanitizeChatLine(replyText);
      if (safe) {
        const res = this._sendBestEffort(safe, { lane: 'ambient', now });
        if (res === 'sent' || res === 'pending') {
          this._lastSocialAt = now;
          sent = true;
        }
      }
    }

    return {
      accepted: true,
      role,
      channel: resolvedChannel,
      onlinePlayers: players,
      decision,
      commitment,
      ...(commitmentRequest ? { commitmentRequest } : {}),
      replyText,
      sent,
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
      const label = formatItemZh(item);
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
        const tpl = this._templates();
        this._offerFact(
          gift ? 'gift' : 'pickup',
          item,
          {
            lines: gift ? tpl.formatGiftPickup(label) : tpl.formatValuablePickup(label),
            count,
            entityId: id,
            inventorySeq: gain.seq,
            silent: pickup.silent,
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

  handleMilestone({
    playbook,
    episode,
    phase,
    silent,
    fact,
  }: {
    playbook?: unknown;
    episode?: unknown;
    phase?: unknown;
    silent?: unknown;
    fact?: unknown;
  }): void {
    const phaseStr = asString(phase) ?? '';
    const playbookStr = asString(playbook);
    const factRec = asRecord(fact);
    const verified = phaseStr === 'verified';
    const item = verified && factRec?.key === 'item' ? formatItemZh(factRec.value) : null;
    const tpl = this._templates();
    const table = verified ? tpl.done : tpl.next;
    const lines =
      (playbookStr && Object.hasOwn(table, playbookStr) ? table[playbookStr] : null) ??
      (item ? tpl.formatMilestoneItem(item) : null);
    if (lines) this._offerFact(phaseStr, playbookStr ?? factRec?.value, { lines, silent }, verified ? 4 : 3, episode);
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
    const locale = this._resolveLocale();
    const tpl = getChatTemplates(locale);
    const label = hostileLabel(target, locale) ?? tpl.fallbackHostile;
    if (killed === true) {
      this._offerFact(
        'combat',
        label,
        {
          lines: killCredit === 'self' ? tpl.formatCombatKillSelf(label) : tpl.formatCombatKillOther(label),
          silent,
        },
        5,
        episode,
      );
    } else if (escaped === true) {
      this._offerFact('escape', target, { lines: target === 'drowning' ? tpl.ambient.drowning : tpl.ambient.escape, silent }, 6, episode);
    }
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
  }

  resetForEpoch(): void {
    this.clearDeferredSpawnAcks();
    this.getEvents?.()?.clearPendingLocalAnswers?.();
    this.resetFacts();
  }
}
