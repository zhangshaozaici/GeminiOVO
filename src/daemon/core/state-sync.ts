import {
  API_VERSION,
  CONNECTION_STATES as C,
  EFFECT_CERTAINTY as FX,
  ERROR_CODES as E,
  JOB_STATES as J,
  PLAN_STATES as P,
  PROTOCOL_VERSION,
  ContractError,
  isValidPoint,
} from '../../contracts/index.js';
import { safeBodyDimension, safeHandItem } from '../body-accessors.js';
import type { DaemonExecutionState } from '../daemon-host.js';
import { buildActiveInterleaveSummary, collectPendingReconciliations } from '../interleave-scheduler.js';
import type { FlightTraceCategory } from '../flight-recorder.js';
import { checkProjectWait, type MemoryToolContext } from '../memory-tool-handler.js';
import { handleOwnerSharedMemoryMessage, handleProactiveLocationEvent } from '../chat/shared-memory-chat.js';
import { classifyOwnerOrder } from '../owner-chat.js';
import { handleOwnerProposalChat } from '../protection-tool-handler.js';
import { bad, capabilities, listPlaybookSummaries } from '../receipt-projector.js';
import { RuntimeStateTracker } from '../runtime-state-tracker.js';
import {
  asNumber,
  asRecord,
  asString,
  type ActionReceipt,
  type CombatTrack,
  type CommandPolicyLike,
  type DaemonBodyPortLike,
  type DaemonEventRecord,
  type JobRecord,
  type OwnerRegistryLike,
  type SnapshotLike,
  type TacticalFrameLike,
  type UnknownRecord,
} from '../types.js';
import { UnresolvedWriteLedger, lookupUnresolvedRecovery, pruneCompletedJobs, pruneRequestCache } from '../unresolved-writes.js';
import type { SupportServices } from './support-wiring.js';

const MAX_COMPLETED_JOBS = 200;
const MAX_REQUESTS = 500;
const MAX_DELIVERED_JOBS = 500;
const MAX_RECEIPT_SOURCES = 64;
const MAX_ACKED_RECEIPTS_PER_SOURCE = 512;
const MAX_REPLIED_QUERY_SEQS = 512;
const MAX_INBOUND_CHAT_CHARS = 256;

const RUNNER_TRACE_KNOWN_KEYS = new Set([
  'cat',
  'event',
  'type',
  'level',
  'epoch',
  'job_id',
  'plan_id',
  'request_id',
  'step_id',
  'ms',
  'ok',
  'reason',
  'urgent',
  'detail',
]);

function sanitizeInboundChatText(raw: unknown): string {
  return String(raw ?? '').replace(/[\x00-\x1f\x7f]/g, '').slice(0, MAX_INBOUND_CHAT_CHARS);
}

export interface StateSyncHost {
  instanceId: string;
  desktopCompact: boolean;
  execState: DaemonExecutionState;
  services: SupportServices;
  getBody: () => DaemonBodyPortLike;
  getOwners: () => OwnerRegistryLike;
  getCommandPolicy: () => CommandPolicyLike;
  getEpoch: () => number;
  getState: () => string;
  getProfile: () => string | null | undefined;
  getController: () => string | null;
  setController: (client: string | null) => void;
  isClosed: () => boolean;
  isDisconnecting: () => boolean;
  getPendingRequestId: () => string | null;
  getMemoryCtx: () => MemoryToolContext;
  profileHints: () => UnknownRecord;
  activeWorldKey: () => string;
  listQueuedJobs: () => UnknownRecord[];
  getActiveDetour?: () => UnknownRecord | null;
  listSessionTodos?: () => UnknownRecord[];
  wakeAdmissionWaiters: () => void;
  executeLocalOwnerHalt: (event: DaemonEventRecord | UnknownRecord | null | undefined, msg?: UnknownRecord) => number;
  pauseQueue: (reason: string, opts?: { querySeq?: number | null }) => boolean;
  requestOwnerSoftYield: (
    job: JobRecord | null | undefined,
    event: DaemonEventRecord | UnknownRecord | null | undefined,
    msg?: { name?: string | null },
  ) => void;
}

export class StateSyncController {
  readonly deliveredJobs = new Set<string>();
  readonly issuedSyncReceipts = new Map<string, Map<string, { instanceId: string; finalEventSeq: number }>>();
  readonly ackedReceiptsBySource = new Map<string, Map<string, number>>();
  readonly ackedQueryWatermarkBySource = new Map<string, { watermark: number; seqs: Set<number> }>();
  readonly requests = new Map<string, { signature: string; value: unknown; job?: JobRecord }>();
  readonly unresolvedWrites = new UnresolvedWriteLedger();
  readonly trackers = new Map<string, RuntimeStateTracker>();
  readonly processedAfter = new Map<string, number>();
  readonly discardedDropIds = new Map<unknown, unknown>();
  readonly repliedQuerySeqs = new Set<number>();
  readonly chatReceivedAt = new Map<number, number>();
  lastPlainSayQuerySeq = 0;

  private readonly host: StateSyncHost;

  constructor(host: StateSyncHost) {
    this.host = host;
  }

  rememberDiscardedDrops(ids: unknown, item?: unknown, count?: unknown): void {
    if (!Array.isArray(ids) || !ids.length) return;
    for (const rawId of ids) {
      if (rawId === undefined || rawId === null) continue;
      this.discardedDropIds.set(rawId, { item: item ?? null, count: count ?? 1, epoch: this.host.getEpoch() });
      if (this.discardedDropIds.size > 256) {
        this.discardedDropIds.delete(this.discardedDropIds.keys().next().value);
      }
    }
  }

  clearDiscardedDrops(): void {
    this.discardedDropIds.clear();
  }

  rememberRepliedQuery(seq: number): void {
    if (!Number.isSafeInteger(seq) || seq < 1) return;
    this.repliedQuerySeqs.delete(seq);
    this.repliedQuerySeqs.add(seq);
    while (this.repliedQuerySeqs.size > MAX_REPLIED_QUERY_SEQS) {
      this.repliedQuerySeqs.delete(this.repliedQuerySeqs.values().next().value!);
    }
  }

  hasRepliedQuery(seq: number): boolean {
    return this.repliedQuerySeqs.has(seq);
  }

  rememberChatReceivedAt(seq: number, at: number): void {
    if (!Number.isSafeInteger(seq) || seq < 1 || !Number.isFinite(at)) return;
    this.chatReceivedAt.delete(seq);
    this.chatReceivedAt.set(seq, at);
    while (this.chatReceivedAt.size > MAX_REPLIED_QUERY_SEQS) {
      this.chatReceivedAt.delete(this.chatReceivedAt.keys().next().value!);
    }
  }

  takeChatReceivedAt(seq: number): number | undefined {
    const at = this.chatReceivedAt.get(seq);
    if (at !== undefined) this.chatReceivedAt.delete(seq);
    return at;
  }

  advanceLastPlainSayQuerySeq(seq: number): void {
    if (seq > this.lastPlainSayQuerySeq) this.lastPlainSayQuerySeq = seq;
  }

  detach(client: string): void {
    this.trackers.delete(client);
    this.issuedSyncReceipts.delete(client);
    this.ackedReceiptsBySource.delete(client);
    this.ackedQueryWatermarkBySource.delete(client);
    this.processedAfter.delete(client);
    if (this.host.getController() === client) this.host.setController(null);
  }

  clearReceiptSource(source: string): void {
    if (!source) return;
    this.issuedSyncReceipts.delete(source);
    this.ackedReceiptsBySource.delete(source);
    this.ackedQueryWatermarkBySource.delete(source);
  }

  getLatestDrainAckSeq(): number {
    let maxSeq = this.lastPlainSayQuerySeq;
    for (const seq of this.repliedQuerySeqs) {
      if (seq > maxSeq) maxSeq = seq;
    }
    for (const entry of this.ackedQueryWatermarkBySource.values()) {
      if (entry.watermark > maxSeq) maxSeq = entry.watermark;
      for (const seq of entry.seqs) {
        if (seq > maxSeq) maxSeq = seq;
      }
    }
    return maxSeq;
  }

  recordAckedReceipts(sourceKey: string, delivered: unknown[] | undefined): void {
    if (!sourceKey || !Array.isArray(delivered) || delivered.length === 0) return;
    const issuedForSource = this.issuedSyncReceipts.get(sourceKey);
    if (!issuedForSource) return;
    let acked = this.ackedReceiptsBySource.get(sourceKey);
    for (const raw of delivered) {
      const rec = asRecord(raw);
      if (!rec || rec.daemon_instance_id !== this.host.instanceId) continue;
      const jobId = asString(rec.job_id);
      const finalSeq = asNumber(rec.final_event_seq);
      if (!jobId || finalSeq === undefined || !Number.isSafeInteger(finalSeq) || finalSeq < 1) continue;
      const issued = issuedForSource.get(jobId);
      if (!issued || issued.instanceId !== this.host.instanceId || issued.finalEventSeq !== finalSeq) continue;
      if (!acked) {
        acked = new Map();
        if (this.ackedReceiptsBySource.size >= MAX_RECEIPT_SOURCES) {
          this.ackedReceiptsBySource.delete(this.ackedReceiptsBySource.keys().next().value!);
        }
        this.ackedReceiptsBySource.set(sourceKey, acked);
      }
      acked.set(jobId, finalSeq);
      if (acked.size > MAX_ACKED_RECEIPTS_PER_SOURCE) {
        acked.delete(acked.keys().next().value!);
      }
    }
  }

  isReceiptAckedForSource(sourceKey: string, jobId: string, finalEventSeq: number): boolean {
    if (!sourceKey || !jobId) return false;
    return this.ackedReceiptsBySource.get(sourceKey)?.get(jobId) === finalEventSeq;
  }

  recordAckedQueries(sourceKey: string, seqs: number[] | undefined): void {
    if (!sourceKey || !Array.isArray(seqs) || seqs.length === 0) return;
    let entry = this.ackedQueryWatermarkBySource.get(sourceKey);
    if (!entry) {
      entry = { watermark: 0, seqs: new Set() };
      if (this.ackedQueryWatermarkBySource.size >= MAX_RECEIPT_SOURCES) {
        this.ackedQueryWatermarkBySource.delete(this.ackedQueryWatermarkBySource.keys().next().value!);
      }
      this.ackedQueryWatermarkBySource.set(sourceKey, entry);
    }
    const maxSeq = this.host.services.events.seq;
    for (const seq of seqs) {
      if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 1 || seq > maxSeq) continue;
      if (seq <= entry.watermark) continue;
      entry.seqs.add(seq);
      if (entry.seqs.size > MAX_REPLIED_QUERY_SEQS) {
        let minSeq = Infinity;
        for (const s of entry.seqs) if (s < minSeq) minSeq = s;
        if (Number.isFinite(minSeq)) {
          entry.seqs.delete(minSeq);
          if (minSeq > entry.watermark) entry.watermark = minSeq;
        }
      }
    }
  }

  isQueryAckedForSource(sourceKey: string, seq: number): boolean {
    const entry = this.ackedQueryWatermarkBySource.get(sourceKey);
    if (!entry) return false;
    return seq <= entry.watermark || entry.seqs.has(seq);
  }

  advanceProcessedAfter(client: string, seq: number): void {
    if (seq <= this.host.services.events.seq && seq > (this.processedAfter.get(client) ?? 0)) {
      this.processedAfter.set(client, seq);
    }
  }

  getProcessedAfter(client: string | null | undefined): number {
    return client ? (this.processedAfter.get(client) ?? 0) : 0;
  }

  hasRequest(id: string): boolean {
    return this.requests.has(id) || this.unresolvedWrites.hasRequest(id);
  }

  getRequestSignature(id: string): string | null {
    return this.requests.get(id)?.signature ?? this.unresolvedWrites.getByRequest(id)?.signature ?? null;
  }

  isUnresolvedPoolFull(): boolean { return this.unresolvedWrites.isAtCapacity(); }
  metricsSnapshot(opts: UnknownRecord = {}): UnknownRecord {
    const { services } = this.host;
    const snap = services.metrics.snapshot({
      bodyTelemetry: this.host.getBody().telemetry?.() ?? null,
      eventStats: services.events.stats(),
      connectionState: this.host.getState(),
      connectionEpoch: this.host.getEpoch(),
      ...opts,
    });
    if (opts?.includeTraces !== false) {
      snap.recent_traces = services.trace.recent(20);
    }
    return snap;
  }

  turnSummary() {
    const { execState, services } = this.host;
    return services.projectManager.getTurnState({
      worldKey: this.host.activeWorldKey(),
      queueLen: execState.jobQueue.length,
      queuePaused: execState.queuePaused,
      activeJobId: execState.active?.id ?? null,
    });
  }

  status(
    jobId?: string,
    includeMetrics = false,
    includeCapabilities = false,
    { desktopCompact = this.host.desktopCompact }: { desktopCompact?: boolean } = {},
  ): UnknownRecord {
    const { execState, services } = this.host;
    if (jobId !== undefined) {
      const job = execState.jobs.get(jobId);
      if (!job) {
        const unresolved = this.unresolvedWrites.getByJobId(jobId);
        if (unresolved) return structuredClone((desktopCompact ? unresolved.compactReceipt : unresolved.receipt) ?? unresolved.receipt);
        bad('Unknown job_id.');
      }
      if (job.queued && !job.receipt) {
        const pos = execState.jobQueue.findIndex((e) => e.job === job) + 1;
        return {
          job_id: job.id,
          state: J.QUEUED,
          queue_pos: pos,
          queue_len: execState.jobQueue.length,
          queue_paused: execState.queuePaused,
          ...(job.plan ? { plan_id: job.plan.id, plan_rev: job.plan.rev, plan_state: job.plan.state } : {}),
          ...(job.inputSummary ? { input: job.inputSummary } : {}),
        };
      }
      if (!job.receipt) {
        return {
          job_id: job.id,
          state: job.stopping ? 'stopping' : J.RUNNING,
          ...(job.reservation ? { phase: 'waiting_for_body' } : {}),
          ...(job.inputSummary ? { input: job.inputSummary } : {}),
        };
      }
      return (desktopCompact ? job.compactReceipt : job.receipt) ?? job.receipt;
    }
    const lastDeathHint = this.host.getState() !== C.OFFLINE ? this.compactRuntimeSnapshot()?.lastDeathHint : null;
    const activeWorldKey = this.host.activeWorldKey();
    let retainedPaused = 0;
    for (const p of execState.plans.values()) {
      if (p.worldKey && p.worldKey !== activeWorldKey) continue;
      if (p.state === P.NEEDS_ATTENTION || p.state === P.OWNER_HOLD) retainedPaused++;
    }
    services.smeltWatch.evaluateDueWatches();
    const { watches: smeltWatches, omittedCompletedCount: smeltWatchesOmitted } =
      services.smeltWatch.listStatusWatches(this.host.activeWorldKey());
    const activeInterleave = buildActiveInterleaveSummary(execState.active);
    const activeDetour = this.host.getActiveDetour?.() ?? null;
    const sessionTodos = this.host.listSessionTodos?.() ?? [];
    if (this.unresolvedWrites.size && !execState.active && this.host.getState() === C.READY &&
        !services.arbiter.dirty && !services.arbiter.hasActiveWriteFence(null)) {
      const dimension = safeBodyDimension(this.host.getBody());
      if (dimension) this.unresolvedWrites.settleWindowTransfers(null, activeWorldKey, dimension, this.host.getEpoch());
    }
    const pendingReconciliations = collectPendingReconciliations(
      execState, services.smeltWatch, this.host.activeWorldKey(), this.unresolvedWrites,
    );
    const out: UnknownRecord = {
      daemon_instance_id: this.host.instanceId,
      protocol_version: PROTOCOL_VERSION,
      api_version: API_VERSION,
      state: this.host.getState(),
      connectionEpoch: this.host.getEpoch(),
      profile: this.host.getProfile() ?? null,
      ...this.host.profileHints(),
      ...(lastDeathHint ? { lastDeathHint } : {}),
      ...(includeCapabilities === true ? { capabilities: [...capabilities.keys()], playbooks: listPlaybookSummaries() } : {}),
      cheat_shortcuts: this.host.getCommandPolicy().cheatShortcuts,
      active_job: execState.active?.id ?? null,
      queue_len: execState.jobQueue.length,
      queue_paused: execState.queuePaused,
      queued_jobs: this.host.listQueuedJobs(),
      ...(retainedPaused > 0 ? { retained_paused_plans: retainedPaused } : {}),
      ...(retainedPaused >= 16 ? { paused_plan_warning: `${retainedPaused} paused plans retained; call stop({ plan_id }) to clear stale plans.` } : {}),
      ...(smeltWatches.length > 0 ? { smelt_watches: smeltWatches } : {}),
      ...(smeltWatchesOmitted > 0 ? { smelt_watches_omitted: smeltWatchesOmitted } : {}),
      ...(activeInterleave ? { active_interleave: activeInterleave } : {}),
      ...(activeDetour ? { active_detour: activeDetour } : {}),
      ...(sessionTodos.length > 0 ? { session_todos: sessionTodos } : {}),
      ...(pendingReconciliations.length > 0 ? { pending_reconciliations: pendingReconciliations } : {}),
      turn: this.turnSummary(),
      active_action: services.arbiter.lease?.action ?? null,
      body_dirty: services.arbiter.dirty,
      controller: this.host.getController(),
    };
    if (includeMetrics === true) out.metrics = this.metricsSnapshot();
    return out;
  }

  runtime(client: string, opts: boolean | UnknownRecord = false, snapshot?: SnapshotLike | null): string {
    const optObj: UnknownRecord = typeof opts === 'boolean' ? { forceFull: opts } : (opts ?? {});
    const compact = Boolean(optObj.desktopCompact ?? optObj.compact ?? this.host.desktopCompact);
    const autoAnchor = Boolean(optObj.desktopCompact ?? optObj.autoAnchor ?? this.host.desktopCompact);
    if (!this.trackers.has(client)) this.trackers.set(client, new RuntimeStateTracker({ compact, autoAnchor }));
    const online = this.host.getState() === C.READY;
    const s: SnapshotLike = (online ? (snapshot ?? this.host.getBody().snapshot?.()) : null) ?? {};
    const round = (value: number, places: number) => Number(value.toFixed(places));
    const tracker = this.trackers.get(client)!;
    const epoch = this.host.getEpoch();
    const rendered = tracker.render(
      {
        position:
          online && s.pos
            ? {
                dimension: s.dimension,
                pos: { x: round(s.pos.x, 2), y: round(s.pos.y, 2), z: round(s.pos.z, 2) },
                yaw: round(s.yaw ?? 0, 1),
                pitch: round(s.pitch ?? 0, 1),
              }
            : null,
        vitals: online ? { health: s.health, food: s.food } : null,
        equipment: online && s.equipment ? s.equipment : null,
        inventory: s.inventory,
        effects: s.effects,
        env: online && s.env && (s.env.dayPhase != null || s.env.weather != null) ? [s.env.dayPhase ?? null, s.env.weather ?? null] : null,
        nearby: s.nearby,
        active_job: this.host.execState.active?.id ?? null,
        turn: online ? this.turnSummary() : null,
      },
      { epoch, offline: !online, stale: !online || !!s.stale || s.epoch !== epoch, ...optObj, compact, autoAnchor },
    );
    if (tracker.lastRenderStats) this.host.services.metrics.recordRuntimeRender(tracker.lastRenderStats);
    return rendered;
  }

  buildRenderRuntime(
    client: string,
    args: UnknownRecord,
    isCompact: boolean,
    stateAck: unknown,
    onEnvelope: ((env: UnknownRecord) => void) | undefined,
  ): (opts?: { gap?: boolean; keepalive?: boolean }) => UnknownRecord {
    return ({ gap = false, keepalive = false }: { gap?: boolean; keepalive?: boolean } = {}) => {
      const hasExplicitRev = Object.hasOwn(args, 'state_rev');
      const forceFull = args.full_state === true;
      let baseRev: number | undefined;
      let isAutoBase = false;
      const ackObj = asRecord(stateAck);
      if (!forceFull) {
        if (hasExplicitRev) {
          baseRev = asNumber(args.state_rev);
        } else if (isCompact && ackObj && ackObj.epoch === this.host.getEpoch()) {
          baseRev =
            typeof ackObj.rev === 'number' && Number.isSafeInteger(ackObj.rev)
              ? ackObj.rev
              : typeof ackObj.anchor_rev === 'number' && Number.isSafeInteger(ackObj.anchor_rev)
                ? ackObj.anchor_rev
                : undefined;
          isAutoBase = baseRev !== undefined;
        }
      }
      const snapshot: SnapshotLike = (this.host.getState() === C.READY ? this.host.getBody().snapshot?.() : null) ?? {};
      const rendered = this.runtime(
        client,
        {
          compact: isCompact,
          autoAnchor: isCompact,
          forceFull,
          gap,
          baseRev,
          explicitBaseRev: hasExplicitRev,
          isAutoBase,
          keepalive,
        },
        snapshot,
      );
      if (isCompact && typeof onEnvelope === 'function') {
        const meta = this.trackers.get(client)?.lastRenderMeta;
        if (meta) {
          onEnvelope({
            epoch: meta.epoch,
            rev: meta.rev,
            base_rev: meta.baseRev,
            anchor_rev: meta.anchorRev,
            is_delta: meta.isDelta,
          });
        }
      }
      const { baseAnchor } = this.host.profileHints();
      const { lastDeathHint } = snapshot;
      return {
        runtime_state: rendered,
        ...(baseAnchor ? { baseAnchor } : {}),
        ...(lastDeathHint ? { lastDeathHint } : {}),
      };
    };
  }

  compactRuntimeSnapshot(): UnknownRecord | null {
    try {
      const s = this.host.getBody()?.snapshot?.();
      if (!s || typeof s !== 'object') return null;
      return {
        ...this.host.profileHints(),
        ...(s.lastDeathHint ? { lastDeathHint: structuredClone(s.lastDeathHint) } : {}),
        dimension: s.dimension ?? null,
        health: s.health ?? null,
        food: s.food ?? null,
        emptySlots: s.emptySlots ?? null,
        pos: isValidPoint(s.pos) ? { x: s.pos.x, y: s.pos.y, z: s.pos.z } : null,
      };
    } catch {
      return null;
    }
  }

  tacticalFrame(): TacticalFrameLike | null {
    try {
      return this.host.getBody()?.tacticalFrame?.() ?? null;
    } catch {
      return null;
    }
  }

  recordStdioMetrics(stdio: UnknownRecord | null | undefined): void {
    if (!stdio || typeof stdio !== 'object') return;
    const { metrics } = this.host.services;
    metrics.recordStdioEmit(stdio);
    let shouldFlush = false;
    const outcomes = asRecord(stdio.receipt_outcomes);
    if (outcomes) {
      metrics.recordReceiptTotals(asString(stdio.receipt_source) ?? '', outcomes);
      shouldFlush = true;
    }
    const bridgeTiming = asRecord(stdio.bridge_timing);
    if (bridgeTiming) {
      metrics.recordBridgeTiming(bridgeTiming);
      shouldFlush = true;
    }
    if (shouldFlush) metrics.scheduleFlush(() => this.metricsSnapshot({ includeDiagnosis: false }));
  }

  once<T>(id: string, signature: string, fn: () => T, onReuse?: () => void): T {
    const previous = this.requests.get(id);
    if (previous) {
      if (previous.signature !== signature) throw new ContractError(E.REQUEST_CONFLICT, 'request_id previously used with different arguments.');
      lookupUnresolvedRecovery(this.unresolvedWrites, id, signature, this.host.activeWorldKey());
      onReuse?.();
      return previous.value as T;
    }
    const recovered = lookupUnresolvedRecovery(this.unresolvedWrites, id, signature, this.host.activeWorldKey());
    if (recovered) { onReuse?.(); const val: unknown = recovered; return val as T; }
    const value = fn();
    const entry: { signature: string; value: unknown; job?: JobRecord } = { signature, value };
    this.requests.set(id, entry);
    pruneRequestCache(this.requests, {
      active: this.host.execState.active,
      maxRequests: MAX_REQUESTS,
    });
    if (value && typeof value === 'object' && 'then' in value && typeof (value as { then?: unknown }).then === 'function') {
      Promise.resolve(value).then(
        (res) => { if (res && typeof res === 'object' && 'id' in res) entry.job = res as JobRecord; },
        () => { if (this.requests.get(id) === entry) this.requests.delete(id); },
      );
    }
    return value;
  }

  pruneJobs(): void {
    pruneCompletedJobs(this.host.execState.jobs, {
      active: this.host.execState.active,
      maxCompleted: MAX_COMPLETED_JOBS,
    });
  }

  finalizeCombatTrack(track: CombatTrack | null, resOrErr: unknown = null, { checkHand = true }: { checkHand?: boolean } = {}): void {
    if (!track) return;
    if (checkHand) {
      const finalHand = safeHandItem(this.host.getBody());
      if (finalHand !== track.lastHand) {
        track.lastHand = finalHand;
        track.swaps += 1;
      }
    }
    if (this.host.execState.combatTrack === track) this.host.execState.combatTrack = null;
    if (resOrErr === undefined) return;
    const src =
      resOrErr instanceof Error
        ? asRecord((resOrErr as Error & { details?: unknown }).details)
        : asRecord(resOrErr);
    const swapsNum = asNumber(src?.combatWeaponSwaps);
    const explicitSwaps = swapsNum !== undefined ? swapsNum : src?.swappedForCombat || src?.weaponSwapped ? 1 : 0;
    const totalSwaps = Math.max(track.swaps, explicitSwaps);
    if (totalSwaps > 0) this.host.services.metrics.recordCombatWeaponSwap({ count: totalSwaps });
  }

  recordSyncReceipt(sourceKey: string, receipt: ActionReceipt | null | undefined): void {
    const finalEventSeq = asNumber(receipt?.final_event_seq);
    const jobId = asString(receipt?.job_id);
    if (!sourceKey || !finalEventSeq || !jobId) return;
    let map = this.issuedSyncReceipts.get(sourceKey);
    if (!map) {
      map = new Map();
      if (this.issuedSyncReceipts.size >= MAX_RECEIPT_SOURCES) {
        this.issuedSyncReceipts.delete(this.issuedSyncReceipts.keys().next().value!);
      }
      this.issuedSyncReceipts.set(sourceKey, map);
    }
    map.set(jobId, {
      instanceId: asString(receipt?.daemon_instance_id) ?? this.host.instanceId,
      finalEventSeq,
    });
    if (map.size > MAX_ACKED_RECEIPTS_PER_SOURCE) map.delete(map.keys().next().value!);
  }

  recordDelivery(receipt: ActionReceipt, { autoAcked = false, savedChars = 0 }: { autoAcked?: boolean; savedChars?: number } = {}): void {
    const jobId = asString(receipt.job_id) ?? '';
    const { metrics } = this.host.services;
    if (!this.deliveredJobs.has(jobId) && !autoAcked && !receipt.acked) {
      const stderrText = asString(receipt.stderr) ?? '';
      metrics.recordStderrEmitted(stderrText.length, Buffer.byteLength(stderrText, 'utf8'));
      const retText = receipt.returned !== undefined ? JSON.stringify(receipt.returned) : '';
      if (retText.length > 0) {
        metrics.recordReturnedEmitted(retText.length, Buffer.byteLength(retText, 'utf8'));
      }
    }
    metrics.recordJobFinishedDelivery({
      chars: JSON.stringify(receipt).length,
      duplicate: this.deliveredJobs.has(jobId),
      autoAcked,
      savedChars,
    });
    this.deliveredJobs.add(jobId);
    while (this.deliveredJobs.size > MAX_DELIVERED_JOBS) {
      this.deliveredJobs.delete(this.deliveredJobs.values().next().value!);
    }
  }

  handleDrop(pkt: UnknownRecord = {}): void {
    const epoch = this.host.getEpoch();
    if (pkt.epoch !== undefined && pkt.epoch !== epoch) return;
    const discarded = this.discardedDropIds.has(pkt.entityId) || pkt.recollected === true;
    if (pkt.epoch === epoch && this.host.getState() === C.READY) {
      this.host.services.sharedMemoryCurator.handleDrop(pkt, { discarded });
      this.host.services.ownerChat.handleDrop(pkt, { discarded });
    }
    if (pkt.type === 'collect' && pkt.self !== false) {
      const count = typeof pkt.count === 'number' && Number.isFinite(pkt.count) && pkt.count > 0 ? pkt.count : 1;
      this.host.services.metrics.recordLootCollection({ dropCollected: count, dropEvents: 1 });
      if (discarded) {
        if (pkt.entityId != null) this.discardedDropIds.delete(pkt.entityId);
        this.host.services.metrics.recordRecollectedJunk({ count, events: 1 });
      }
    }
  }

  handleEquipmentChange(): void {
    const track = this.host.execState.combatTrack;
    if (!track) return;
    const curHand = safeHandItem(this.host.getBody());
    if (curHand !== track.lastHand) {
      track.lastHand = curHand;
      track.swaps += 1;
    }
  }

  handleServerInventory(pkt?: UnknownRecord): void {
    this.handleEquipmentChange();
    if (pkt?.epoch === this.host.getEpoch() && this.host.getState() === C.READY) {
      this.host.services.sharedMemoryCurator.handleInventory();
      this.host.services.ownerChat.handleInventory();
      checkProjectWait(this.host.getMemoryCtx());
    }
  }

  handleChat(msg: UnknownRecord): void {
    const state = this.host.getState();
    const epoch = this.host.getEpoch();
    if ((state !== C.READY && state !== C.SPAWNING) || this.host.isDisconnecting() || this.host.isClosed() || msg.epoch !== epoch) {
      return;
    }
    const owners = this.host.getOwners();
    const role = typeof owners.getRole === 'function' ? owners.getRole(msg) : owners.isOwner?.(msg) ? 'owner' : 'stranger';
    const text = sanitizeInboundChatText(msg.text);
    const safeMsg = text === msg.text ? msg : { ...msg, text };
    const { services, execState } = this.host;
    if (role !== 'owner') {
      const social =
        state === C.READY
          ? services.ownerChat.handleSocialChat(safeMsg, { role, memoryStore: services.memoryStore, worldKey: this.host.activeWorldKey() })
          : null;
      const needsAttention = social?.attention === true;
      services.trace.record({
        cat: 'chat',
        event: 'inbound',
        ok: true,
        detail: { role, speaker: msg.name, decision: social?.decision ?? null, attention: needsAttention },
      });
      const chatEvent = services.events.append(
        'chat',
        {
          name: msg.name,
          text,
          role,
          untrusted: true,
          ...(msg.whisper ? { channel: 'whisper' } : {}),
          ...(needsAttention ? { attention: true } : {}),
          ...(social?.decision ? { social_decision: social.decision } : {}),
          ...(social?.commitmentRequest ? { commitment_request: social.commitmentRequest } : {}),
        },
        needsAttention ? { noise: false } : { noise: true, foldKey: JSON.stringify(['chat', msg.name, text]) },
      );
      if (needsAttention) this.rememberChatReceivedAt(chatEvent.seq, chatEvent.at);
      checkProjectWait(this.host.getMemoryCtx(), { name: msg.name, text });
      return;
    }
    const order = classifyOwnerOrder(text);
    services.trace.record({
      cat: 'chat',
      event: order ? `owner_${order}` : 'owner_chat',
      level: order === 'stop' ? 'warn' : 'info',
      ok: true,
      detail: { speaker: msg.name, len: text.length },
    });
    if (order === 'stop') {
      const event = services.events.append('query', { name: msg.name, text, untrusted: true, local_answered: false, owner_intent: order });
      this.rememberChatReceivedAt(event.seq, event.at);
      this.host.executeLocalOwnerHalt(event, safeMsg);
      return;
    }
    const proposalRes = handleOwnerProposalChat(this.host.getMemoryCtx(), safeMsg, order);
    if (!order) {
      services.metrics.recordCompanionChat({
        kind: 'non_directive',
        duringJob: Boolean(execState.active && !execState.active.stopping && !execState.active.yieldRequested),
      });
    }
    services.sharedMemoryCurator.handleOwnerChat(safeMsg);
    services.ownerChat.handleOwnerOffer(safeMsg);
    const prep = services.ownerChat.prepareOwnerQuery(safeMsg, { epoch: asNumber(msg.epoch), isSpawning: state === C.SPAWNING, order });
    const sharedMemPatch = proposalRes?.handled
      ? null
      : handleOwnerSharedMemoryMessage({ msg: safeMsg, owners, memoryCtx: this.host.getMemoryCtx(), order });
    const memHandled = Boolean(sharedMemPatch && ('memory_action' in sharedMemPatch || 'memory_recall' in sharedMemPatch));
    const suppressDirective = Boolean(proposalRes?.handled || memHandled);
    const event = services.events.append('query', {
      name: msg.name,
      text,
      untrusted: true,
      ...(order && !suppressDirective ? { owner_intent: order } : {}),
      ...(proposalRes?.handled ? { proposal_outcome: proposalRes.outcome } : {}),
      ...(sharedMemPatch ?? {}),
      local_answered: Boolean(proposalRes?.handled),
    });
    const surfacedRecall = asRecord(sharedMemPatch?.memory_recall);
    if (surfacedRecall?.status === 'ok') {
      const snips = Array.isArray(surfacedRecall.snippets) ? surfacedRecall.snippets : [];
      const ids = snips.map((s) => asString(asRecord(s)?.id)).filter((id): id is string => Boolean(id));
      this.host.getMemoryCtx().sharedMemoryRecall?.recordSurfacedRecallRef?.(event.seq, {
        worldScopeKey: asString(surfacedRecall.world_scope_key) ?? null,
        ownerKey: asString(surfacedRecall.owner_key) ?? null,
        memoryIds: ids,
        evidenceHashes: [],
      });
    }
    this.rememberChatReceivedAt(event.seq, event.at);
    services.ownerChat.afterQueryAppended(event, safeMsg, prep);
    if (!order) checkProjectWait(this.host.getMemoryCtx(), { name: msg.name, text });
    if (order === 'directive' && !suppressDirective) {
      this.host.wakeAdmissionWaiters();
      if (execState.jobQueue.length > 0 && !execState.queuePaused) {
        this.host.pauseQueue('owner_query_yield', { querySeq: event?.seq ?? null });
      }
      if (execState.active) {
        this.host.requestOwnerSoftYield(execState.active, event, { name: asString(safeMsg.name) ?? null });
      }
    }
  }

  handleVitalTrapped(evt: UnknownRecord = {}): void {
    if (evt.epoch !== this.host.getEpoch() || this.host.getState() !== C.READY || this.host.isDisconnecting() || this.host.isClosed()) {
      return;
    }
    this.host.services.events.append(
      'vital_trapped',
      {
        hazard: evt.hazard ?? 'drowning',
        ...(evt.oxygen != null ? { oxygen: evt.oxygen } : {}),
        ...(isValidPoint(evt.pos) ? { pos: { x: evt.pos.x, y: evt.pos.y, z: evt.pos.z } } : {}),
      },
      { noise: false },
    );
  }

  handleReadiness(e: UnknownRecord = {}): void {
    const epoch = this.host.getEpoch();
    if (e.epoch !== undefined && e.epoch !== epoch) return;
    if (this.host.getState() !== C.READY || this.host.isDisconnecting() || this.host.isClosed()) return;
    const raw = String(e.state ?? e.readiness ?? '').trim();
    if (!raw) return;
    const next =
      raw === 'ready/recovering' || raw === 'recovering'
        ? 'ready/recovering'
        : raw === 'ready/available' || raw === 'available'
          ? 'ready/available'
          : null;
    if (!next) return;
    const reason = typeof e.reason === 'string' && e.reason.trim() ? e.reason.trim() : null;
    const { execState, services } = this.host;
    const changed = execState.bodyReadiness !== next || execState.bodyReadinessReason !== reason;
    execState.bodyReadiness = next;
    execState.bodyReadinessReason = reason;
    if (changed) {
      services.events.append(
        'readiness',
        { state: next, connectionEpoch: epoch, ...(reason ? { reason } : {}) },
        { noise: true, foldKey: JSON.stringify(['readiness', next, reason]) },
      );
    }
    if (next === 'ready/available') this.host.wakeAdmissionWaiters();
  }

  handleNoise(evt: UnknownRecord = {}): void {
    const type = asString(evt.type) ?? 'environment';
    if (evt.epoch === this.host.getEpoch() && this.host.getState() === C.READY) {
      if (type === 'location') {
        handleProactiveLocationEvent(evt, this.host.getMemoryCtx());
        return;
      }
      this.host.services.events.append(type, { text: evt.text }, { noise: true, foldKey: type });
      this.host.services.ownerChat.handleEnvironment(evt);
      handleProactiveLocationEvent(evt, this.host.getMemoryCtx());
      checkProjectWait(this.host.getMemoryCtx());
    }
  }

  handleFallWater(report: UnknownRecord = {}): void {
    const isUnknown = report?.effects === FX.UNKNOWN;
    const isFailed = report?.ok === false || report?.status === 'failed' || report?.status === 'blocked';
    if (!isUnknown && !isFailed) return;
    this.host.services.trace.record({
      cat: 'reflex',
      event: 'fallWater',
      level: isUnknown ? 'error' : 'warn',
      ok: false,
      reason: typeof report?.reason === 'string' ? report.reason : isUnknown ? 'unknown_effects' : 'fall_water_failed',
      urgent: isUnknown,
      detail: report,
    });
  }

  handleBodyTrace(ev: UnknownRecord = {}): void {
    if (!ev || typeof ev.event !== 'string') return;
    const activeJob = this.host.execState.active, activeLease = this.host.services.arbiter.lease;
    const level = ev.level === 'error' || ev.level === 'warn' || ev.level === 'info' ? ev.level : 'info';
    this.host.services.trace.record({
      cat: (asString(ev.cat) ?? 'reflex') as FlightTraceCategory, event: ev.event, level,
      epoch: typeof ev.epoch === 'number' ? ev.epoch : undefined,
      job_id: asString(ev.job_id) ?? activeLease?.jobId ?? activeJob?.id ?? null,
      plan_id: asString(ev.plan_id) ?? activeJob?.plan?.id ?? null,
      request_id: asString(ev.request_id) ?? activeLease?.requestId ?? activeJob?.requestId ?? null,
      step_id: asString(ev.step_id) ?? activeJob?.plan?.current ?? null,
      ms: typeof ev.ms === 'number' ? ev.ms : null, ok: typeof ev.ok === 'boolean' ? ev.ok : null,
      reason: typeof ev.reason === 'string' ? ev.reason : null, urgent: ev.urgent === true, detail: asRecord(ev.detail) ?? null,
    });
  }

  handleRunnerTrace(ev?: Record<string, unknown>): void {
    if (!ev || typeof ev !== 'object') return;
    const rawEvent = (typeof ev.event === 'string' && ev.event.trim()) || (typeof ev.type === 'string' && ev.type.trim()) || null;
    if (!rawEvent) return;
    const eventName = rawEvent.startsWith('runner.') ? rawEvent.slice('runner.'.length) : rawEvent;
    const cat = (typeof ev.cat === 'string' && ev.cat.trim() ? ev.cat.trim() : 'runner') as FlightTraceCategory;
    const activeJob = this.host.execState.active;
    let extraDetail: Record<string, unknown> | null = null;
    for (const [k, v] of Object.entries(ev)) {
      if (!RUNNER_TRACE_KNOWN_KEYS.has(k) && v !== undefined) { extraDetail ??= {}; extraDetail[k] = v; }
    }
    const baseDetail = ev.detail && typeof ev.detail === 'object' && !Array.isArray(ev.detail) ? (ev.detail as Record<string, unknown>) : null;
    const detail = baseDetail && extraDetail ? { ...baseDetail, ...extraDetail } : (baseDetail ?? extraDetail);
    const level = ev.level === 'error' || ev.level === 'warn' || ev.level === 'info' ? ev.level
      : eventName === 'kill' || eventName === 'rss_evict' || eventName === 'idle_timeout' ? 'warn' : 'info';
    this.host.services.trace.record({
      cat, event: eventName, level, epoch: typeof ev.epoch === 'number' ? ev.epoch : undefined,
      job_id: typeof ev.job_id === 'string' ? ev.job_id : (activeJob?.id ?? null),
      plan_id: typeof ev.plan_id === 'string' ? ev.plan_id : (activeJob?.plan?.id ?? null),
      request_id: typeof ev.request_id === 'string' ? ev.request_id
        : (activeJob?.requestId ?? this.host.services.arbiter?.lease?.requestId ?? this.host.getPendingRequestId() ?? null),
      step_id: typeof ev.step_id === 'string' ? ev.step_id : (activeJob?.plan?.current ?? null),
      ms: typeof ev.ms === 'number' ? ev.ms : null,
      ok: typeof ev.ok === 'boolean' ? ev.ok : eventName === 'cold_fork' ? true : null,
      reason: typeof ev.reason === 'string' ? ev.reason : null, urgent: ev.urgent === true, detail,
    });
  }
}
