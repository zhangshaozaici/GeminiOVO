import { randomBytes } from 'node:crypto';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { SCRIPT_CAPABILITIES, renameWithRetry } from '../contracts/index.js';
import { computeDiagnosis, sanitizeMetricTag } from './metrics-report.js';
import {
  RollingStats,
  type RollingStatsSummary,
  estimateTokens,
  estimateTokensFromSizes,
  incrementBoundedCounter,
} from './metrics/rolling-stats.js';
import { asRecord, isRecord, type UnknownRecord } from './types.js';
import { WORKER_EXTRA_LOCAL_PHASES, recordWorkerRunnerPhases, type WorkerPhaseInput } from './metrics-worker-phases.js';

export { RollingStats, estimateTokens, estimateTokensFromSizes };

export interface ReflexActionBucket {
  calls: number;
  succeeded: number;
  progressed?: number;
  partial?: number;
  no_op?: number;
  failed: number;
  last_tier?: unknown;
}

export interface RecentJobRecord {
  at: string;
  job_id: string | null;
  state: unknown;
  effects: unknown;
  synced: boolean;
  elapsed_ms: number;
  api_calls: number;
  had_input: boolean;
  top_cap: string | null;
  issue: string | null;
}

export interface RecentIssueRecord {
  at: string;
  job_id: string | null;
  kind: 'capability' | 'reflex';
  id: string;
  sub: string | null;
  duration_ms: number;
  dispatch: unknown;
  effects: unknown;
  error_code: unknown;
  reason: string | null;
  missing_evidence: string[];
}

export interface CapabilityOutcomeFlags {
  blocked?: boolean;
  partial?: boolean;
  unconfirmed?: boolean;
  knownRejected?: boolean;
  [key: string]: unknown;
}

export interface WriteDispatchContext {
  dispatch?: unknown;
  effects?: unknown;
  errorCode?: unknown;
  outcome?: CapabilityOutcomeFlags | null;
  confirmed?: unknown;
}

export interface ToolCallMetricsInput {
  name?: string;
  requestChars?: number;
  responseChars?: number;
  requestTokens?: number;
  responseTokens?: number;
  durationMs?: number;
  errorCode?: unknown;
  countScriptError?: boolean;
}

export interface RuntimeRenderMetricsInput {
  rawChars?: number;
  projectedChars?: number;
  fullChars?: number;
  emittedChars?: number;
  fullReason?: string | null;
}

export interface StdioEmitMetricsInput {
  frames?: unknown;
  chars?: unknown;
  bytes?: unknown;
}

export interface NavigationDiagnosticsInput {
  shortStalls?: unknown;
  headingReversals?: unknown;
  searchBudgetCause?: unknown;
  diagnosis?: unknown;
  reason?: unknown;
}

export interface ScriptSourceMetricsInput {
  mode?: unknown;
  chars?: unknown;
}

export type RunnerPhasesInput = WorkerPhaseInput;

export interface LootCollectionInput {
  digObtained?: unknown;
  digUncollected?: unknown;
  dropCollected?: unknown;
  dropEvents?: unknown;
}

export interface DiscardMetricsInput {
  count?: unknown;
  stacks?: unknown;
}

export interface RecollectedJunkInput {
  count?: unknown;
  events?: unknown;
}

export interface CombatWeaponSwapInput {
  count?: unknown;
}

export interface MissionMetricsInput {
  escalated?: boolean;
  segments?: unknown;
  completed?: boolean;
}

export interface CompanionChatInput {
  kind?: unknown;
  latencyMs?: unknown;
  duringJob?: boolean;
}

export interface JobFinishedDeliveryInput {
  chars?: unknown;
  duplicate?: boolean;
  autoAcked?: boolean;
  savedChars?: unknown;
}

export interface CapabilityMetricsInput {
  id?: string;
  sub?: unknown;
  kind?: unknown;
  durationMs?: unknown;
  startedAt?: unknown;
  endedAt?: unknown;
  errorCode?: unknown;
  outcome?: string | CapabilityOutcomeFlags | null;
  confirmed?: unknown;
  confirmMs?: unknown;
  phases?: UnknownRecord;
  dispatch?: unknown;
  effects?: unknown;
  reason?: unknown;
  missingEvidence?: unknown;
  fenced?: boolean;
  cursorUnknown?: boolean;
  goalMet?: unknown;
  diagnosis?: unknown;
  jobId?: unknown;
  planId?: unknown;
  goalHash?: unknown;
  expanded?: unknown;
  cpuMs?: unknown;
  waitMs?: unknown;
  subCause?: unknown;
  foregroundMode?: unknown;
}

export interface ReflexMetricsInput {
  action?: unknown;
  tier?: unknown;
  silent?: boolean;
  ok?: boolean;
  threw?: boolean;
  errorCode?: unknown;
  outcome?: unknown;
  durationMs?: unknown;
  preempted?: boolean;
}

export interface BackoffSuppressionInput {
  reason?: unknown;
  count?: unknown;
}

export interface ReturnEventInput {
  event?: unknown;
  reason?: unknown;
}

export interface ReflexOutcomeInput {
  kind?: unknown;
  completed?: unknown;
  cancelled?: unknown;
  reason?: unknown;
}

export interface ProgressReportInput {
  confirmedUnits?: unknown;
  firstBlockerCode?: unknown;
  unconfirmedCount?: unknown;
}

export interface JobMetricsInput {
  jobId?: unknown;
  effects?: unknown;
  topCap?: unknown;
  issue?: unknown;
  synced?: boolean;
  elapsedMs?: unknown;
  apiCalls?: number;
  truncated?: unknown;
  state?: unknown;
  phases?: UnknownRecord;
  prewarmOutcome?: unknown;
  hadInput?: unknown;
  countError?: boolean;
  sourceMode?: unknown;
  scriptSourceChars?: unknown;
  script_source_chars?: unknown;
  stderr_generated_chars?: unknown;
  stderrGeneratedChars?: unknown;
  stderr_emitted_chars?: unknown;
  stderr_emitted_bytes?: unknown;
  returned_chars_sent?: unknown;
  returned_bytes_sent?: unknown;
  stderrEmittedChars?: unknown;
  stderrEmittedBytes?: unknown;
  returnedCharsSent?: unknown;
  returnedBytesSent?: unknown;
}

export interface MetricsSnapshotOptions {
  bodyTelemetry?: unknown;
  eventStats?: unknown;
  connectionState?: string | null;
  connectionEpoch?: number;
  includeDiagnosis?: boolean;
}

export const TOKEN_ESTIMATION_NOTE =
  'Estimated from MCP JSON payloads (CJK=1, ASCII=0.25); Antigravity host billing tokens are not directly readable by MCP servers.';

const round2 = (n: number): number => Number(n.toFixed(2));
const round1 = (n: number): number => Number(n.toFixed(1));
const phaseNames = ['fork_to_ready_ms', 'first_rpc_ms', 'action_gap_ms', 'place_pose_ms', 'place_walk_ms', 'place_confirm_ms'];
const localPhases = ['cold_fork_to_ready_ms', 'local_step_handoff_ms', 'admission_wait_ms', 'search_ms', 'exec_ms', ...WORKER_EXTRA_LOCAL_PHASES];
const bodyPhases = ['lease_to_first_rpc_ms', 'lease_to_first_input_ms', 'stall_with_move_intent_ms'];
const zeros = (names: readonly string[]): Record<string, number> => Object.fromEntries(names.map(name => [name, 0]));
const nonnegative = (n: unknown): n is number => Number.isFinite(n) && (n as number) >= 0;
const chars = (n: unknown): number => nonnegative(n) ? n : 0;
const READ_CAPABILITIES = new Set(SCRIPT_CAPABILITIES.filter((c) => c.kind === 'read').map((c) => c.id));
const PRE_SEND_ERROR_CODES = new Set([
  'BAD_ARGUMENT',
  'POLICY_DENIED',
  'PROTECTED_REGION',
  'CHEAT_DISABLED',
  'NOT_CONNECTED',
  'BODY_BUSY',
  'API_UNKNOWN',
  'OUT_OF_REACH',
  'NO_PATH',
  'NO_PLACEMENT_POSE',
  'EPOCH_STALE',
]);
const MAX_V5_SUB_BUCKETS = 64;
const MAX_REASON_KEYS = 64;
const MAX_SEARCH_BUDGET_CAUSES = 16;
const MAX_RECENT_JOBS = 20;
const MAX_RECENT_ISSUES = 30;
const MAX_ACTIVE_INTERVALS = 4096;
const INVALIDATION_CAUSES = new Set(['changed', 'snapshot_changed', 'world_changed', 'corridor_changed', 'plan_invalidated']);

export class MetricsTracker {
  metricsPath: string | null;
  flushIntervalMs: number;
  clock: () => number;
  startedAt: number;
  mcpCallsTotal: number;
  requestChars: number;
  responseChars: number;
  estRequestTokens: number;
  estResponseTokens: number;
  runtimeState: { renders: number; full_chars: number; raw_chars: number; projected_chars: number; emitted_chars: number };
  fullRenderReasons: Record<string, number>;
  stdio: { frames: number; chars: number; bytes: number };
  delivery: Record<string, number>;
  scriptSource: {
    total_chars: number;
    inline_code_chars: number;
    playbook_call_chars: number;
    pipeline_call_chars: number;
    inline_jobs: number;
    playbook_jobs: number;
    pipeline_jobs: number;
  };
  foreground: Record<string, Record<string, number>>;
  workerStarts: Record<string, number>;
  lootAndCombat: Record<string, number>;
  missions: { total: number; completed: number; escalated: number; segments_total: number };
  scriptTruncations: { stdout_chars: number; stderr_chars: number; returned_chars: number };
  toolStats: Map<string, RollingStats>;
  capStats: Map<string, RollingStats>;
  capabilityErrors: Map<string, Record<string, number>>;
  capabilityOutcomes: Map<string, { blocked: number; partial: number; unconfirmed: number }>;
  capabilityIssueCalls: Map<string, number>;
  timeBreakdown: { active_wall_ms: number; cap_work_sum_ms: number; handover_idle_gap_ms: number; script_wall_ms: number };
  _activeIntervals: Array<[number, number]>;
  _openActiveWallMs: number;
  _retiredActiveWallMs: number;
  _retiredWatermark: number;
  _untimedActiveWallMs: number;
  phaseStats: Map<string, RollingStats>;
  receiptOutcomes: Record<string, number>;
  bridgeReceipts: Map<string, Record<string, number>>;
  prewarmOutcomes: Record<string, number>;
  bodyStats: Map<string, RollingStats>;
  bodyTimelineJobs: { jobs_with_input: number; no_input_jobs: number };
  handoverGap: RollingStats;
  bridgeTiming: RollingStats;
  bridgeFlushTiming: RollingStats;
  lastBridgeTimingSeqBySource: Map<string, number>;
  bridgeCorrelatedJobs: Set<string>;
  lastBridgeJobId: string | null;
  lastBridgeRequestId: string | null;
  companionChat: {
    owner_queries: number;
    non_directive_queries: number;
    non_directive_no_interruptions: number;
    world_moments: number;
    playbook_narrations: number;
    reply_latency_ms: RollingStats;
  };
  placementConfirm: RollingStats;
  queue: {
    enqueued: number;
    drained: number;
    paused: number;
    replaced: number;
    low_water_emitted: number;
    max_depth: number;
    handoff_ms: RollingStats;
  };
  scripts: {
    jobs_total: number;
    sync_completed: number;
    async_overflow: number;
    errored_calls: number;
    total_api_calls: number;
    timing: RollingStats;
  };
  reflex: {
    total: number;
    silent: number;
    succeeded: number;
    progressed: number;
    partial: number;
    no_op: number;
    failed: number;
    threw: number;
    preempted: number;
    preempted_failures: number;
    preempted_actions: Record<string, number>;
    backoff_suppressions: number;
    backoff_reasons: Record<string, number>;
    outcomes_recorded: Record<string, number>;
    leash_returns: {
      triggered: number;
      completed: number;
      cancelled: number;
      cancel_reasons: Record<string, number>;
    };
    actions: Record<string, ReflexActionBucket>;
    failures: Record<string, number>;
    timing: RollingStats;
  };
  progressReports: {
    jobs_with_progress: number;
    confirmed_units_total: number;
    unconfirmed_coord_reports: number;
    first_blockers: Record<string, number>;
  };
  errorCodes: Record<string, number>;
  v5SubStats: Map<string, { rolling: RollingStats; blocked: number; partial: number; unconfirmed: number }>;
  v5DispatchEffects: Record<string, number>;
  v5Signals: Record<string, number>;
  v5BlockReasons: Record<string, number>;
  v5MissingEvidence: Record<string, number>;
  searchBudgetCauses: Record<string, number>;
  navigationIssues: Record<string, number>;
  invalidationCauses: Record<string, number>;
  bodyFluency: { short_stalls: number; heading_reversals: number };
  recentJobs: RecentJobRecord[];
  recentIssues: RecentIssueRecord[];
  _lastFlushAt: number;
  _flushTimer: ReturnType<typeof setTimeout> | null;
  _flushChain: Promise<void>;
  _flushInFlight: number;

  constructor({ metricsPath = null, flushIntervalMs = 5000, clock = Date.now }: { metricsPath?: string | null; flushIntervalMs?: number; clock?: () => number } = {}) {
    this.metricsPath = metricsPath;
    this.flushIntervalMs = flushIntervalMs;
    this.clock = clock;
    this.startedAt = clock();
    this.mcpCallsTotal = 0;
    this.requestChars = 0;
    this.responseChars = 0;
    this.estRequestTokens = 0;
    this.estResponseTokens = 0;
    this.runtimeState = { renders: 0, full_chars: 0, raw_chars: 0, projected_chars: 0, emitted_chars: 0 };
    this.fullRenderReasons = Object.create(null);
    this.stdio = { frames: 0, chars: 0, bytes: 0 };
    this.delivery = {
      stderr_generated_chars: 0,
      stderr_emitted_chars: 0,
      stderr_emitted_bytes: 0,
      returned_chars_sent: 0,
      returned_bytes_sent: 0,
      returned_emitted_chars: 0,
      returned_emitted_bytes: 0,
      job_finished_first_chars: 0,
      job_finished_dup_chars: 0,
      job_finished_auto_acked_chars: 0,
      job_finished_dedup_saved_chars: 0,
    };
    this.scriptSource = {
      total_chars: 0,
      inline_code_chars: 0,
      playbook_call_chars: 0,
      pipeline_call_chars: 0,
      inline_jobs: 0,
      playbook_jobs: 0,
      pipeline_jobs: 0,
    };
    this.foreground = { playbook: zeros(['steps','failed_steps','action_ms']), inline: zeros(['steps','failed_steps','action_ms']) };
    this.workerStarts = zeros(['cold_forks','warm_reuses']);
    this.lootAndCombat = {
      dig_obtained_items: 0,
      dig_uncollected_drops: 0,
      drop_collected_items: 0,
      drop_collected_events: 0,
      discarded_items: 0,
      discarded_stacks: 0,
      recollected_junk_items: 0,
      recollected_junk_events: 0,
      combat_weapon_swaps: 0,
    };
    this.missions = {
      total: 0,
      completed: 0,
      escalated: 0,
      segments_total: 0,
    };
    this.scriptTruncations = { stdout_chars: 0, stderr_chars: 0, returned_chars: 0 };
    this.toolStats = new Map();
    this.capStats = new Map();
    this.capabilityErrors = new Map();
    this.capabilityOutcomes = new Map();
    this.capabilityIssueCalls = new Map();
    this.timeBreakdown = { active_wall_ms: 0, cap_work_sum_ms: 0, handover_idle_gap_ms: 0, script_wall_ms: 0 };
    this._activeIntervals = [];
    this._openActiveWallMs = 0;
    this._retiredActiveWallMs = 0;
    this._retiredWatermark = -Infinity;
    this._untimedActiveWallMs = 0;
    this.phaseStats = new Map([...phaseNames, ...localPhases].map(name => [name, new RollingStats()]));
    this.receiptOutcomes = zeros(['terminal_delivered','running_delivered','owner_query_woken','canceled_before_flush','write_error','recovery_lookups']);
    this.bridgeReceipts = new Map();
    this.prewarmOutcomes = zeros(['ready_hit','claimed_not_ready','cold','fallback']);
    this.bodyStats = new Map(bodyPhases.map(name => [name, new RollingStats()]));
    this.bodyTimelineJobs = { jobs_with_input: 0, no_input_jobs: 0 };
    this.handoverGap = new RollingStats();
    this.bridgeTiming = new RollingStats(100);
    this.bridgeFlushTiming = new RollingStats(100);
    this.lastBridgeTimingSeqBySource = new Map();
    this.bridgeCorrelatedJobs = new Set();
    this.lastBridgeJobId = null;
    this.lastBridgeRequestId = null;
    this.companionChat = {
      owner_queries: 0,
      non_directive_queries: 0,
      non_directive_no_interruptions: 0,
      world_moments: 0,
      playbook_narrations: 0,
      reply_latency_ms: new RollingStats(100),
    };
    this.placementConfirm = new RollingStats(100);
    this.queue = {
      enqueued: 0,
      drained: 0,
      paused: 0,
      replaced: 0,
      low_water_emitted: 0,
      max_depth: 0,
      handoff_ms: new RollingStats(100),
    };
    this.scripts = {
      jobs_total: 0,
      sync_completed: 0,
      async_overflow: 0,
      errored_calls: 0,
      total_api_calls: 0,
      timing: new RollingStats(100),
    };
    this.reflex = {
      total: 0,
      silent: 0,
      succeeded: 0,
      progressed: 0,
      partial: 0,
      no_op: 0,
      failed: 0,
      threw: 0,
      preempted: 0,
      preempted_failures: 0,
      preempted_actions: Object.create(null),
      backoff_suppressions: 0,
      backoff_reasons: Object.create(null),
      outcomes_recorded: zeros(['vital_escape', 'retreat', 'post_threat_return']),
      leash_returns: {
        triggered: 0,
        completed: 0,
        cancelled: 0,
        cancel_reasons: Object.create(null),
      },
      actions: Object.create(null),
      failures: Object.create(null),
      timing: new RollingStats(100),
    };
    this.progressReports = {
      jobs_with_progress: 0,
      confirmed_units_total: 0,
      unconfirmed_coord_reports: 0,
      first_blockers: Object.create(null),
    };
    this.errorCodes = Object.create(null);
    this.v5SubStats = new Map();
    this.v5DispatchEffects = zeros(['not_sent', 'sent_confirmed', 'sent_partial', 'sent_interrupted', 'sent_unknown', 'in_doubt']);
    this.v5Signals = zeros(['fenced_count', 'cursor_unknown_count', 'goal_not_met_count', 'known_rejected_count', 'true_unknown_count']);
    this.v5BlockReasons = Object.create(null);
    this.v5MissingEvidence = Object.create(null);
    this.searchBudgetCauses = Object.create(null);
    this.navigationIssues = zeros(['move_timeout','search_budget']);
    this.invalidationCauses = Object.create(null);
    this.bodyFluency = { short_stalls: 0, heading_reversals: 0 };
    this.recentJobs = [];
    this.recentIssues = [];
    this._lastFlushAt = 0;
    this._flushTimer = null;
    this._flushChain = Promise.resolve();
    this._flushInFlight = 0;
  }

  _bucket(map: Map<string, RollingStats>, key: string): RollingStats {
    let stats = map.get(key);
    if (!stats) {
      stats = new RollingStats(100);
      map.set(key, stats);
    }
    return stats;
  }

  _incBounded(obj: Record<string, number>, key: string | null | undefined, cap = MAX_REASON_KEYS, delta = 1): void {
    incrementBoundedCounter(obj, key, cap, delta);
  }

  _subBucket(id: string, sub: unknown) {
    const cleanSub = sub ? sanitizeMetricTag(String(sub), 'other') : null;
    const key = cleanSub ? `${id}:${cleanSub}` : id;
    let entry = this.v5SubStats.get(key);
    if (!entry && this.v5SubStats.size >= MAX_V5_SUB_BUCKETS - 1) {
      const overflowKey = this.v5SubStats.has(`${id}:other`) ? `${id}:other` : '__other__';
      entry = this.v5SubStats.get(overflowKey);
      if (!entry) {
        entry = { rolling: new RollingStats(100), blocked: 0, partial: 0, unconfirmed: 0 };
        this.v5SubStats.set(overflowKey, entry);
      }
      return entry;
    }
    if (!entry) {
      entry = { rolling: new RollingStats(100), blocked: 0, partial: 0, unconfirmed: 0 };
      this.v5SubStats.set(key, entry);
    }
    return entry;
  }

  _pushRing<T>(list: T[], cap: number, entry: T): void {
    list.push(entry);
    if (list.length > cap) list.shift();
  }

  _addActiveInterval(start: number, end: number): void {
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return;
    const intervals = this._activeIntervals;
    let s = Math.max(start, this._retiredWatermark);
    let e = end;
    if (e <= s) return;
    // O(1) monotonic tail fast-path (covers >99% of RPC intervals).
    const last = intervals.length > 0 ? intervals[intervals.length - 1] : null;
    if (!last || s > last[1]) {
      intervals.push([s, e]);
      this._openActiveWallMs += (e - s);
    } else if (s >= last[0]) {
      if (e > last[1]) {
        this._openActiveWallMs += (e - last[1]);
        last[1] = e;
      }
    } else {
      let insertIdx = intervals.length;
      let removeCount = 0;
      let removedSpan = 0;
      for (let i = 0; i < intervals.length; i++) {
        const [is, ie] = intervals[i];
        if (ie < s) continue;
        if (is > e) {
          if (removeCount === 0) insertIdx = i;
          break;
        }
        if (removeCount === 0) insertIdx = i;
        removeCount++;
        removedSpan += (ie - is);
        if (is < s) s = is;
        if (ie > e) e = ie;
      }
      intervals.splice(insertIdx, removeCount, [s, e]);
      this._openActiveWallMs += (e - s) - removedSpan;
    }
    while (intervals.length > MAX_ACTIVE_INTERVALS) {
      const [rs, re] = intervals.shift()!;
      const span = re - rs;
      this._openActiveWallMs = Math.max(0, this._openActiveWallMs - span);
      this._retiredActiveWallMs += span;
      if (re > this._retiredWatermark) this._retiredWatermark = re;
    }
  }

  _activeWallMs() {
    return this._retiredActiveWallMs + this._openActiveWallMs + this._untimedActiveWallMs;
  }

  _isKnownRejectedWrite({ dispatch, effects, errorCode, outcome, confirmed }: WriteDispatchContext = {}): boolean {
    return Boolean(
      dispatch !== 'notSent' &&
      dispatch !== 'inDoubt' &&
      !errorCode &&
      effects !== 'unknown' &&
      effects !== 'partial' &&
      (
        outcome?.knownRejected ||
        (effects === 'confirmed' &&
          !outcome?.unconfirmed &&
          (confirmed === false || (dispatch === 'sent' && outcome?.blocked === true)))
      )
    );
  }

  _classifyWriteDispatch({ dispatch, effects, errorCode, outcome, confirmed }: WriteDispatchContext): string {
    if (dispatch === 'notSent') return 'not_sent';
    if (dispatch === 'inDoubt') return 'in_doubt';
    if (this._isKnownRejectedWrite({ dispatch, effects, errorCode, outcome, confirmed })) {
      return 'sent_confirmed';
    }
    if (dispatch === 'sent') {
      if (effects === 'unknown' || outcome?.unconfirmed) return 'sent_unknown';
      if (errorCode) {
        if (errorCode === 'UNCONFIRMED_EFFECT') return 'in_doubt';
        if (effects === 'confirmed' || effects === 'partial') return 'sent_interrupted';
        return 'sent_unknown';
      }
      if (effects === 'partial' || outcome?.partial) return 'sent_partial';
      return 'sent_confirmed';
    }
    if (errorCode) {
      if (typeof errorCode === 'string' && PRE_SEND_ERROR_CODES.has(errorCode)) return 'not_sent';
      return errorCode === 'UNCONFIRMED_EFFECT' ? 'in_doubt' : 'sent_unknown';
    }
    if (effects === 'unknown' || outcome?.unconfirmed) return 'sent_unknown';
    if (effects === 'partial' || outcome?.partial) return 'sent_partial';
    if (outcome?.blocked && effects !== 'confirmed') return 'not_sent';
    return 'sent_confirmed';
  }

  recordError(code: unknown): void {
    if (!code) return;
    this._incBounded(this.errorCodes, String(code));
  }

  recordToolCall({
    name = '',
    requestChars = 0,
    responseChars = 0,
    requestTokens,
    responseTokens,
    durationMs = 0,
    errorCode = null,
    countScriptError = true,
  }: ToolCallMetricsInput = {}): void {
    this.mcpCallsTotal++;
    this.requestChars += requestChars;
    this.responseChars += responseChars;
    this.estRequestTokens += requestTokens ?? Math.ceil(requestChars * 0.25);
    this.estResponseTokens += responseTokens ?? Math.ceil(responseChars * 0.25);
    this._bucket(this.toolStats, name).record(durationMs, Boolean(errorCode));
    if (errorCode) {
      this.recordError(errorCode);
      if (name === 'run_script' && countScriptError) this.scripts.errored_calls++;
    }
  }

  recordRuntimeRender({ rawChars, projectedChars, fullChars = projectedChars ?? rawChars ?? 0, emittedChars = 0, fullReason }: RuntimeRenderMetricsInput = {}): void {
    this.runtimeState.renders++;
    this.runtimeState.full_chars += chars(fullChars);
    this.runtimeState.raw_chars += chars(rawChars ?? fullChars);
    this.runtimeState.projected_chars += chars(projectedChars ?? fullChars);
    this.runtimeState.emitted_chars += chars(emittedChars);
    if (fullReason) this._incBounded(this.fullRenderReasons, String(fullReason));
  }

  recordStdioEmit({ frames = 1, chars: emittedChars = 0, bytes = 0 }: StdioEmitMetricsInput = {}): void {
    this.stdio.frames += chars(frames);
    this.stdio.chars += chars(emittedChars);
    this.stdio.bytes += chars(bytes);
  }

  recordNavigationDiagnostics({
    shortStalls,
    headingReversals,
    searchBudgetCause,
    diagnosis = null,
    reason = null,
  }: NavigationDiagnosticsInput = {}): void {
    const diagRec = asRecord(diagnosis);
    const cause = reason ?? diagRec?.code;
    const issue = typeof cause === 'string' ? cause.split(':')[0] : null;
    if (issue && Object.hasOwn(this.navigationIssues, issue)) this.navigationIssues[issue]++;
    const stalls = shortStalls ?? diagRec?.shortStalls;
    if (typeof stalls === 'number' && Number.isFinite(stalls) && stalls > 0) {
      this.bodyFluency.short_stalls += Math.floor(stalls);
    }
    const reversals = headingReversals ?? diagRec?.headingReversals;
    if (typeof reversals === 'number' && Number.isFinite(reversals) && reversals > 0) {
      this.bodyFluency.heading_reversals += Math.floor(reversals);
    }

    const seenInvalidations = new Set<string>();
    const recordInvalidation = (rawTag: unknown) => {
      if (!rawTag) return;
      const cleanTag = sanitizeMetricTag(String(rawTag), null);
      if (!cleanTag || !INVALIDATION_CAUSES.has(cleanTag) || seenInvalidations.has(cleanTag)) return;
      seenInvalidations.add(cleanTag);
      this._incBounded(this.invalidationCauses, cleanTag, MAX_SEARCH_BUDGET_CAUSES);
    };

    const normalizeCause = (raw: unknown): string | null => {
      if (!raw) return null;
      const clean = sanitizeMetricTag(String(raw).replace(/^search_budget[:_]/, ''), null);
      return clean && clean !== 'search_budget' ? clean : null;
    };

    if (typeof reason === 'string' && INVALIDATION_CAUSES.has(reason)) {
      recordInvalidation(reason);
    }
    if (diagRec) {
      if (typeof diagRec.code === 'string' && INVALIDATION_CAUSES.has(diagRec.code)) {
        recordInvalidation(diagRec.code);
      }
      if (typeof diagRec.transientReason === 'string' && INVALIDATION_CAUSES.has(diagRec.transientReason)) {
        recordInvalidation(diagRec.transientReason);
      }
    }

    let rawCause: unknown = searchBudgetCause ?? null;
    if (!rawCause && typeof reason === 'string' && reason.startsWith('search_budget:')) {
      rawCause = reason.slice('search_budget:'.length);
    }
    if (!rawCause && diagRec) {
      const cand = diagRec.subCause ?? (reason === 'search_budget' ? diagRec.transientReason : null);
      if (cand && cand !== 'search_budget') rawCause = cand;
    }
    if (rawCause) {
      const cleanCause = normalizeCause(rawCause);
      if (cleanCause) {
        if (INVALIDATION_CAUSES.has(cleanCause)) recordInvalidation(cleanCause);
        else this._incBounded(this.searchBudgetCauses, cleanCause, MAX_SEARCH_BUDGET_CAUSES);
      }
    }
  }

  recordPhaseTiming(phase: string, ms: unknown): void {
    if (!nonnegative(ms)) return;
    if (phase === 'short_stalls' || phase === 'shortStalls') {
      this.bodyFluency.short_stalls += Math.floor(ms);
      return;
    }
    if (phase === 'heading_reversals' || phase === 'headingReversals') {
      this.bodyFluency.heading_reversals += Math.floor(ms);
      return;
    }
    if (phase === 'handover_gap_ms') {
      this.handoverGap.record(ms);
      this.timeBreakdown.handover_idle_gap_ms += ms;
    } else if (phase === 'queue_handoff_ms') {
      this.queue.handoff_ms.record(ms);
    } else {
      (this.phaseStats.get(phase) ?? this.bodyStats.get(phase))?.record(ms);
    }
  }

  recordQueueEvent(
    kind: 'enqueue' | 'drain' | 'pause' | 'replace' | 'low_water',
    { depth, handoffMs }: { depth?: number; handoffMs?: number } = {},
  ): void {
    if (kind === 'enqueue') this.queue.enqueued++;
    else if (kind === 'drain') this.queue.drained++;
    else if (kind === 'pause') this.queue.paused++;
    else if (kind === 'replace') this.queue.replaced++;
    else if (kind === 'low_water') this.queue.low_water_emitted++;
    if (typeof depth === 'number' && Number.isFinite(depth) && depth > this.queue.max_depth) {
      this.queue.max_depth = depth;
    }
    if (nonnegative(handoffMs)) {
      this.recordPhaseTiming('queue_handoff_ms', handoffMs);
    }
  }

  recordStderrEmitted(emittedChars = 0, emittedBytes = emittedChars): void {
    this.delivery.stderr_emitted_chars += chars(emittedChars);
    this.delivery.stderr_emitted_bytes += chars(emittedBytes);
  }

  recordReturnedEmitted(emittedChars = 0, emittedBytes = emittedChars): void {
    this.delivery.returned_emitted_chars += chars(emittedChars);
    this.delivery.returned_emitted_bytes += chars(emittedBytes);
  }

  recordScriptSource({ mode = 'code', chars: sourceChars = 0 }: ScriptSourceMetricsInput = {}): void {
    const n = chars(sourceChars);
    if (mode === 'playbook') {
      this.scriptSource.playbook_jobs++;
      this.scriptSource.playbook_call_chars += n;
    } else if (mode === 'pipeline') {
      this.scriptSource.pipeline_jobs++;
      this.scriptSource.pipeline_call_chars += n;
    } else {
      this.scriptSource.inline_jobs++;
      this.scriptSource.inline_code_chars += n;
    }
    this.scriptSource.total_chars += n;
  }

  recordForegroundStep(mode: string, failed: boolean): void {
    const row = this.foreground[mode === 'playbook' ? 'playbook' : 'inline'];
    row.steps++;
    if (failed) row.failed_steps++;
  }

  recordRunnerPhases(input: RunnerPhasesInput | null | undefined = {}): void {
    recordWorkerRunnerPhases(input, this.workerStarts, (phase, ms) => this.recordPhaseTiming(phase, ms));
  }

  recordLootCollection({ digObtained = 0, digUncollected = 0, dropCollected = 0, dropEvents = 0 }: LootCollectionInput = {}): void {
    this.lootAndCombat.dig_obtained_items += chars(digObtained);
    this.lootAndCombat.dig_uncollected_drops += chars(digUncollected);
    this.lootAndCombat.drop_collected_items += chars(dropCollected);
    this.lootAndCombat.drop_collected_events += chars(dropEvents);
  }

  recordDiscard({ count = 0, stacks = 1 }: DiscardMetricsInput = {}): void {
    if (chars(count) <= 0 && chars(stacks) <= 0) return;
    this.lootAndCombat.discarded_items += chars(count);
    this.lootAndCombat.discarded_stacks += chars(stacks);
  }

  recordRecollectedJunk({ count = 0, events = 1 }: RecollectedJunkInput = {}): void {
    if (chars(count) <= 0 && chars(events) <= 0) return;
    this.lootAndCombat.recollected_junk_items += chars(count);
    this.lootAndCombat.recollected_junk_events += chars(events);
  }

  recordCombatWeaponSwap({ count = 1 }: CombatWeaponSwapInput = {}): void {
    this.lootAndCombat.combat_weapon_swaps += chars(count);
  }

  recordMission({ escalated = false, segments = 1, completed = !escalated }: MissionMetricsInput = {}): void {
    this.missions.total++;
    if (escalated) this.missions.escalated++;
    else if (completed) this.missions.completed++;
    this.missions.segments_total += chars(segments);
  }

  recordRecoveryLookup(): void { this.receiptOutcomes.recovery_lookups++; }

  recordReceiptTotals(source: unknown, totals: unknown): void {
    // A lost HTTP response or out-of-order piggyback must not count a flush twice.
    const totalRec = asRecord(totals);
    if (typeof source !== 'string' || !/^[a-f0-9]{32}$/.test(source) || !totalRec) return;
    const previous = this.bridgeReceipts.get(source) ?? {};
    for (const key of Object.keys(this.receiptOutcomes)) {
      if (key === 'recovery_lookups') continue; // Only the Daemon observes an actual lookup.
      const n = totalRec[key];
      const last = previous[key] ?? 0;
      if (typeof n === 'number' && Number.isSafeInteger(n) && n > last) {
        this.receiptOutcomes[key] += n - last;
        previous[key] = n;
      }
    }
    if (!this.bridgeReceipts.has(source) && this.bridgeReceipts.size >= 256) {
      this.bridgeReceipts.delete(this.bridgeReceipts.keys().next().value!);
    }
    this.bridgeReceipts.set(source, previous);
  }

  _recordBridgeCorrelation(jobId: unknown, requestId: unknown): void {
    if (typeof jobId === 'string' && jobId.length > 0) {
      this.lastBridgeJobId = jobId;
      if (this.bridgeCorrelatedJobs.has(jobId)) {
        this.bridgeCorrelatedJobs.delete(jobId);
      } else if (this.bridgeCorrelatedJobs.size >= 100) {
        this.bridgeCorrelatedJobs.delete(this.bridgeCorrelatedJobs.values().next().value!);
      }
      this.bridgeCorrelatedJobs.add(jobId);
    }
    if (typeof requestId === 'string' && requestId.length > 0) {
      this.lastBridgeRequestId = requestId;
    }
  }

  recordBridgeTiming(sourceOrTiming: unknown, maybeSamples?: unknown): void {
    let defaultSource: string | null = null;
    let timingObj: UnknownRecord | null = null;
    let samples: unknown[] | null = null;

    if (typeof sourceOrTiming === 'string') {
      defaultSource = sourceOrTiming.length > 0 ? sourceOrTiming : null;
      if (Array.isArray(maybeSamples)) {
        samples = maybeSamples;
      } else if (isRecord(maybeSamples)) {
        timingObj = maybeSamples;
        samples = Array.isArray(maybeSamples.samples) ? maybeSamples.samples : [maybeSamples];
      }
    } else if (Array.isArray(sourceOrTiming)) {
      samples = sourceOrTiming;
    } else if (isRecord(sourceOrTiming)) {
      timingObj = sourceOrTiming;
      if (typeof sourceOrTiming.source === 'string' && sourceOrTiming.source.length > 0) {
        defaultSource = sourceOrTiming.source;
      }
      samples = Array.isArray(sourceOrTiming.samples) ? sourceOrTiming.samples : [sourceOrTiming];
    }

    if (!samples || samples.length === 0) return;

    let acceptedCount = 0;
    for (const rawItem of samples) {
      const item = asRecord(rawItem);
      if (!item) continue;
      const sampleSource = typeof item.source === 'string' && item.source.length > 0 ? item.source : defaultSource;
      const seq = item.seq;
      if (typeof seq === 'number' && Number.isSafeInteger(seq)) {
        const srcKey = sampleSource ?? '__default__';
        const lastSeq = this.lastBridgeTimingSeqBySource.get(srcKey) ?? 0;
        if (seq <= lastSeq) continue;
        if (this.lastBridgeTimingSeqBySource.has(srcKey)) {
          this.lastBridgeTimingSeqBySource.delete(srcKey);
        } else if (this.lastBridgeTimingSeqBySource.size >= 256) {
          this.lastBridgeTimingSeqBySource.delete(this.lastBridgeTimingSeqBySource.keys().next().value!);
        }
        this.lastBridgeTimingSeqBySource.set(srcKey, seq);
      }
      acceptedCount++;
      const isError = Boolean(item.is_error);
      const e2eMs = item.e2e_ms;
      const flushMs = item.flush_ms;
      if (nonnegative(e2eMs)) {
        this.bridgeTiming.record(e2eMs, isError);
      }
      if (nonnegative(flushMs)) {
        this.bridgeFlushTiming.record(flushMs, isError);
      }
      this._recordBridgeCorrelation(item.job_id ?? item.last_job_id, item.request_id ?? item.last_request_id);
    }

    if (timingObj && acceptedCount > 0 && Array.isArray(timingObj.samples)) {
      this._recordBridgeCorrelation(timingObj.last_job_id, timingObj.last_request_id);
    }
  }

  recordCompanionChat({ kind, latencyMs, duringJob = false }: CompanionChatInput = {}): void {
    switch (kind) {
      case 'owner_query':
        this.companionChat.owner_queries++;
        break;
      case 'non_directive':
        this.companionChat.non_directive_queries++;
        if (duringJob) this.companionChat.non_directive_no_interruptions++;
        break;
      case 'world_moment':
        this.companionChat.world_moments++;
        break;
      case 'playbook_narration':
        this.companionChat.playbook_narrations++;
        break;
      default:
        break;
    }
    if (nonnegative(latencyMs)) {
      this.companionChat.reply_latency_ms.record(latencyMs, false);
    }
  }

  recordJobFinishedDelivery({ chars: length = 0, duplicate = false, autoAcked = false, savedChars = 0 }: JobFinishedDeliveryInput = {}): void {
    this.delivery[duplicate ? 'job_finished_dup_chars' : 'job_finished_first_chars'] += chars(length);
    if (autoAcked) this.delivery.job_finished_auto_acked_chars += chars(length);
    const saved = chars(savedChars);
    if (saved > 0) this.delivery.job_finished_dedup_saved_chars += saved;
  }

  recordCapability(input: CapabilityMetricsInput = {}): void {
    const {
      id = '', sub = null, kind = null, durationMs = 0, startedAt = null, endedAt = null, errorCode = null,
      outcome = null, confirmed = null, confirmMs = null, phases = {}, dispatch = null, effects = null,
      reason = null, missingEvidence = null, fenced = false, cursorUnknown = false, goalMet = null,
      diagnosis = null, jobId = null, planId = null, goalHash = null, expanded = null, cpuMs = null,
      waitMs = null, subCause = null, foregroundMode = null,
    } = input;
    const hasInterval = typeof startedAt === 'number' && typeof endedAt === 'number' &&
      Number.isFinite(startedAt) && Number.isFinite(endedAt) && endedAt >= startedAt;
    const effectiveDurationMs = nonnegative(durationMs)
      ? durationMs
      : (hasInterval ? endedAt - startedAt : 0);
    if (foregroundMode) this.foreground[foregroundMode === 'playbook' ? 'playbook' : 'inline'].action_ms += effectiveDurationMs;
    this._bucket(this.capStats, id).record(effectiveDurationMs, Boolean(errorCode));
    if (id) {
      this.timeBreakdown.cap_work_sum_ms += chars(effectiveDurationMs);
      if (hasInterval) this._addActiveInterval(startedAt, endedAt);
      else this._untimedActiveWallMs += chars(effectiveDurationMs);
      this.timeBreakdown.active_wall_ms = this._activeWallMs();
    }
    if (typeof confirmMs === 'number' && Number.isFinite(confirmMs) && confirmMs >= 0) {
      this.placementConfirm.record(confirmMs, Boolean(errorCode));
    }
    for (const [phase, ms] of Object.entries(phases)) this.recordPhaseTiming(phase, ms);
    if (diagnosis || (typeof reason === 'string' && (id === 'mc.move' || reason.startsWith('search_budget:') || INVALIDATION_CAUSES.has(reason)))) {
      this.recordNavigationDiagnostics({ diagnosis, reason });
    }
    const flags: CapabilityOutcomeFlags | null = typeof outcome === 'string'
      ? { [outcome]: true }
      : (isRecord(outcome) ? outcome : null);
    const isWrite = kind === 'write' || (kind == null && !READ_CAPABILITIES.has(id));
    const isKnownRejected = isWrite && this._isKnownRejectedWrite({ dispatch, effects, errorCode, outcome: flags, confirmed });
    const isUnconfirmedOutcome = Boolean(flags?.unconfirmed && !isKnownRejected);
    if (id && (errorCode || flags?.blocked || flags?.partial || isUnconfirmedOutcome)) {
      this.capabilityIssueCalls.set(id, (this.capabilityIssueCalls.get(id) ?? 0) + 1);
    }
    if (errorCode) {
      this.recordError(errorCode);
      const capErrKey = this.capabilityErrors.has(id) || this.capabilityErrors.size < MAX_REASON_KEYS - 1 ? id : '__other__';
      if (!this.capabilityErrors.has(capErrKey)) this.capabilityErrors.set(capErrKey, Object.create(null));
      const row = this.capabilityErrors.get(capErrKey)!;
      this._incBounded(row, String(errorCode));
    } else if ((flags || isKnownRejected) && id) {
      if (flags?.blocked || flags?.partial || isUnconfirmedOutcome || isKnownRejected) {
        let row = this.capabilityOutcomes.get(id);
        if (!row) {
          row = { blocked: 0, partial: 0, unconfirmed: 0 };
          this.capabilityOutcomes.set(id, row);
        }
        if (flags?.blocked || isKnownRejected) row.blocked++;
        if (flags?.partial) row.partial++;
        if (isUnconfirmedOutcome) row.unconfirmed++;
      }
    }
    if (id) {
      const subBucket = this._subBucket(id, sub);
      subBucket.rolling.record(effectiveDurationMs, Boolean(errorCode));
      if (flags?.blocked || isKnownRejected) subBucket.blocked++;
      if (flags?.partial) subBucket.partial++;
      if (isUnconfirmedOutcome) subBucket.unconfirmed++;
      if (isWrite) {
        const deKey = this._classifyWriteDispatch({ dispatch, effects, errorCode, outcome: flags, confirmed });
        this.v5DispatchEffects[deKey]++;
        if (fenced) this.v5Signals.fenced_count++;
        if (cursorUnknown) this.v5Signals.cursor_unknown_count++;
        if (goalMet === false) this.v5Signals.goal_not_met_count++;
        if (isKnownRejected) this.v5Signals.known_rejected_count++;
        if (deKey === 'sent_unknown' || deKey === 'in_doubt') this.v5Signals.true_unknown_count++;
      }
      const cleanReason = reason != null
        ? sanitizeMetricTag(reason, errorCode ? sanitizeMetricTag(errorCode, 'other_error') : 'other_error')
        : (errorCode ? sanitizeMetricTag(errorCode, 'other_error') : null);
      if (cleanReason && (errorCode || flags?.blocked || isKnownRejected || isUnconfirmedOutcome || effects === 'unknown' || fenced || cursorUnknown)) {
        this._incBounded(this.v5BlockReasons, cleanReason);
      }
      const cleanMissing: string[] = Array.isArray(missingEvidence)
        ? missingEvidence
            .slice(0, 4)
            .map((m) => sanitizeMetricTag(m, null))
            .filter((m): m is string => Boolean(m))
        : [];
      for (const m of cleanMissing) this._incBounded(this.v5MissingEvidence, m);
      if (errorCode || flags?.blocked || isKnownRejected || flags?.partial || isUnconfirmedOutcome || fenced || cursorUnknown || effects === 'unknown') {
        this._pushRing(this.recentIssues, MAX_RECENT_ISSUES, {
          at: new Date(this.clock()).toISOString(),
          job_id: typeof jobId === 'string' ? jobId : null,
          ...(typeof planId === 'string' ? { plan_id: planId } : {}),
          ...(typeof goalHash === 'string' ? { goal_hash: goalHash } : {}),
          ...(typeof expanded === 'number' && Number.isFinite(expanded) ? { expanded } : {}),
          ...(typeof cpuMs === 'number' && Number.isFinite(cpuMs) ? { cpu_ms: round2(cpuMs) } : {}),
          ...(typeof waitMs === 'number' && Number.isFinite(waitMs) ? { wait_ms: round2(waitMs) } : {}),
          ...(typeof subCause === 'string' ? { sub_cause: sanitizeMetricTag(subCause, 'other') } : {}),
          kind: 'capability',
          id,
          sub: sub ? sanitizeMetricTag(String(sub), 'other') : null,
          duration_ms: round2(chars(effectiveDurationMs)),
          dispatch: dispatch ?? null,
          effects: effects ?? null,
          error_code: errorCode ?? null,
          reason: cleanReason ?? null,
          missing_evidence: cleanMissing,
        });
      }
    }
  }

  recordReflex({ action, tier = null, silent = false, ok = true, threw = false, errorCode = null, outcome = null, durationMs = 0, preempted = false }: ReflexMetricsInput = {}): void {
    const isPreempted = Boolean(preempted || outcome === 'preempted');
    const failed = !ok || Boolean(errorCode) || Boolean(threw);
    const result: 'failed' | 'progressed' | 'partial' | 'no_op' | 'succeeded' = failed
      ? 'failed'
      : outcome === 'PROGRESS'
        ? 'progressed'
        : outcome === 'PARTIAL'
          ? 'partial'
          : outcome === 'NO_OP'
            ? 'no_op'
            : 'succeeded';
    this.reflex.total++;
    if (silent) this.reflex.silent++;
    if (threw) this.reflex.threw++;
    this.reflex[result]++;
    if (isPreempted) {
      this.reflex.preempted++;
      if (failed) this.reflex.preempted_failures++;
    }
    this.reflex.timing.record(durationMs, failed);
    if (action) {
      const rawKey = String(action);
      const actionKey = Object.hasOwn(this.reflex.actions, rawKey) || Object.keys(this.reflex.actions).length < MAX_REASON_KEYS - 1
        ? rawKey
        : '__other__';
      const entry = this.reflex.actions[actionKey] ?? (this.reflex.actions[actionKey] = {
        calls: 0,
        succeeded: 0,
        failed: 0,
        ...(tier !== null ? { last_tier: tier } : {}),
      });
      entry.calls++;
      entry[result] = (entry[result] ?? 0) + 1;
      if (isPreempted) {
        this._incBounded(this.reflex.preempted_actions, rawKey);
      }
      if (tier !== null) entry.last_tier = tier;
    }
    if (failed) {
      const code = String(errorCode ?? outcome ?? 'FAILED');
      this._incBounded(this.reflex.failures, code);
      this._pushRing(this.recentIssues, MAX_RECENT_ISSUES, {
        at: new Date(this.clock()).toISOString(),
        job_id: null,
        kind: 'reflex',
        id: action ? String(action) : 'unknown',
        sub: tier !== null ? `tier_${tier}` : null,
        duration_ms: round2(chars(durationMs)),
        dispatch: null,
        effects: outcome ? sanitizeMetricTag(String(outcome), null) : null,
        error_code: errorCode ?? null,
        reason: sanitizeMetricTag(code, 'other_error'),
        missing_evidence: [],
      });
    }
  }

  recordBackoffSuppression({ reason = 'unknown', count = 1 }: BackoffSuppressionInput = {}): void {
    const n = typeof count === 'number' && Number.isFinite(count) && count > 0 ? Math.floor(count) : 1;
    this.reflex.backoff_suppressions += n;
    const key = String(reason || 'unknown');
    this._incBounded(this.reflex.backoff_reasons, key, MAX_REASON_KEYS, n);
  }

  recordReturnEvent({ event, reason = null }: ReturnEventInput = {}): void {
    if (event === 'triggered') this.reflex.leash_returns.triggered++;
    else if (event === 'completed') this.reflex.leash_returns.completed++;
    else if (event === 'cancelled') {
      this.reflex.leash_returns.cancelled++;
      if (reason) {
        this._incBounded(this.reflex.leash_returns.cancel_reasons, String(reason));
      }
    }
  }

  recordReflexOutcome({ kind, completed = false, cancelled = false, reason = null }: ReflexOutcomeInput = {}): void {
    if (typeof kind === 'string' && Object.hasOwn(this.reflex.outcomes_recorded, kind)) {
      this.reflex.outcomes_recorded[kind]++;
    }
    if (kind === 'post_threat_return') {
      if (completed) this.recordReturnEvent({ event: 'completed' });
      else if (cancelled) this.recordReturnEvent({ event: 'cancelled', reason: reason ?? 'blocked' });
    }
  }

  recordProgressReport({ confirmedUnits = 0, firstBlockerCode = null, unconfirmedCount = 0 }: ProgressReportInput = {}): void {
    this.progressReports.jobs_with_progress++;
    if (typeof confirmedUnits === 'number' && Number.isFinite(confirmedUnits) && confirmedUnits > 0) {
      this.progressReports.confirmed_units_total += confirmedUnits;
    }
    if (typeof unconfirmedCount === 'number' && Number.isFinite(unconfirmedCount) && unconfirmedCount > 0) {
      this.progressReports.unconfirmed_coord_reports += unconfirmedCount;
    }
    if (firstBlockerCode) {
      this._incBounded(this.progressReports.first_blockers, String(firstBlockerCode));
    }
  }

  recordJob({ jobId = null, effects = null, topCap = null, issue = null, synced = true, elapsedMs = 0, apiCalls = 0, truncated = {}, state = 'ok', phases = {}, prewarmOutcome,
    hadInput, countError = true,
    sourceMode, scriptSourceChars, script_source_chars = scriptSourceChars,
    stderr_generated_chars, stderrGeneratedChars = stderr_generated_chars,
    stderr_emitted_chars, stderr_emitted_bytes, returned_chars_sent, returned_bytes_sent,
    stderrEmittedChars = stderr_emitted_chars, stderrEmittedBytes = stderr_emitted_bytes,
    returnedCharsSent = returned_chars_sent, returnedBytesSent = returned_bytes_sent }: JobMetricsInput = {}): void {
    this.scripts.jobs_total++;
    if (typeof prewarmOutcome === 'string' && Object.hasOwn(this.prewarmOutcomes, prewarmOutcome)) {
      this.prewarmOutcomes[prewarmOutcome]++;
    }
    if (synced) this.scripts.sync_completed++;
    else this.scripts.async_overflow++;
    if (state === 'error' && countError) this.scripts.errored_calls++;
    const producedInput = typeof hadInput === 'boolean' ? hadInput : nonnegative(phases?.lease_to_first_input_ms);
    this.bodyTimelineJobs[producedInput ? 'jobs_with_input' : 'no_input_jobs']++;
    this.scripts.total_api_calls += apiCalls;
    this.scripts.timing.record(elapsedMs, state !== 'ok');
    this.timeBreakdown.script_wall_ms += chars(elapsedMs);
    const truncRec = asRecord(truncated);
    this.scriptTruncations.stdout_chars += chars(truncRec?.stdout_chars);
    this.scriptTruncations.stderr_chars += chars(truncRec?.stderr_chars);
    this.scriptTruncations.returned_chars += chars(truncRec?.returned_chars);
    this.delivery.stderr_generated_chars += chars(stderrGeneratedChars ?? stderrEmittedChars);
    if (stderrEmittedChars !== undefined) {
      this.delivery.stderr_emitted_chars += chars(stderrEmittedChars);
      this.delivery.stderr_emitted_bytes += chars(stderrEmittedBytes ?? stderrEmittedChars);
    }
    this.delivery.returned_chars_sent += chars(returnedCharsSent);
    this.delivery.returned_bytes_sent += chars(returnedBytesSent ?? returnedCharsSent);
    if (script_source_chars !== undefined || sourceMode !== undefined) {
      this.recordScriptSource({ mode: sourceMode ?? 'code', chars: script_source_chars ?? 0 });
    }
    for (const [phase, ms] of Object.entries(phases)) this.recordPhaseTiming(phase, ms);
    if (jobId !== null || topCap !== null || issue !== null || effects !== null) {
      this._pushRing(this.recentJobs, MAX_RECENT_JOBS, {
        at: new Date(this.clock()).toISOString(),
        job_id: typeof jobId === 'string' ? jobId : null,
        state,
        effects: effects ?? null,
        synced: Boolean(synced),
        elapsed_ms: round2(chars(elapsedMs)),
        api_calls: apiCalls,
        had_input: producedInput,
        top_cap: typeof topCap === 'string' ? topCap : null,
        issue: issue ? sanitizeMetricTag(String(issue), 'other_error') : null,
      });
    }
  }

  snapshot({ bodyTelemetry = null, eventStats = null, connectionState = null, connectionEpoch = 0, includeDiagnosis = true }: MetricsSnapshotOptions = {}): UnknownRecord {
    const now = this.clock();
    const savedChars = Math.max(0, this.runtimeState.full_chars - this.runtimeState.emitted_chars);
    const savedPct =
      this.runtimeState.full_chars > 0 ? round1((savedChars / this.runtimeState.full_chars) * 100) : 0;
    const jobsTotal = this.scripts.jobs_total;
    const scriptTiming = this.scripts.timing.summary();

    const tools: Record<string, RollingStatsSummary> = {};
    for (const [name, stats] of this.toolStats) tools[name] = stats.summary();
    const capabilities: Record<string, RollingStatsSummary> = {};
    for (const [id, stats] of this.capStats) capabilities[id] = stats.summary();
    const capabilityOutcomes = Object.fromEntries(Array.from(this.capabilityOutcomes, ([id, row]) => [id, { ...row }]));
    const capabilityIssueCalls = Object.fromEntries(this.capabilityIssueCalls);
    const activeWallMs = this._activeWallMs();
    const activePlusGapMs = activeWallMs + this.timeBreakdown.handover_idle_gap_ms;
    const subActions: Record<string, RollingStatsSummary & { blocked: number; partial: number; unconfirmed: number }> = {};
    for (const [k, entry] of this.v5SubStats) {
      subActions[k] = {
        ...entry.rolling.summary(),
        blocked: entry.blocked,
        partial: entry.partial,
        unconfirmed: entry.unconfirmed,
      };
    }
    const bodyTelemetryRec = asRecord(bodyTelemetry);
    const activeFencedCells = typeof bodyTelemetryRec?.active_fenced_cells === 'number' && Number.isFinite(bodyTelemetryRec.active_fenced_cells)
      ? bodyTelemetryRec.active_fenced_cells
      : 0;

    const out: UnknownRecord = {
      uptime_ms: Math.max(0, now - this.startedAt),
      collected_at: new Date(now).toISOString(),
      connection: { state: connectionState, epoch: connectionEpoch },
      token_estimation_note: TOKEN_ESTIMATION_NOTE,
      tokens_and_payload: {
        mcp_calls_total: this.mcpCallsTotal,
        request_chars: this.requestChars,
        response_chars: this.responseChars,
        est_request_tokens: this.estRequestTokens,
        est_response_tokens: this.estResponseTokens,
        est_total_tokens: this.estRequestTokens + this.estResponseTokens,
        stdio_emitted_frames: this.stdio.frames,
        stdio_emitted_chars: this.stdio.chars,
        stdio_emitted_bytes: this.stdio.bytes,
        ...this.delivery,
        script_source: { ...this.scriptSource },
        runtime_state: {
          ...this.runtimeState,
          full_render_reasons: { ...this.fullRenderReasons },
          saved_chars: savedChars,
          saved_pct: savedPct,
        },
        script_truncations: { ...this.scriptTruncations },
      },
      smoothness: {
        tools,
        receipt_outcomes: { ...this.receiptOutcomes },
        prewarm_outcomes: { ...this.prewarmOutcomes },
        worker_starts: { ...this.workerStarts },
        foreground: Object.fromEntries(Object.entries(this.foreground).map(([mode, row]) => [mode, { ...row, action_ms: round2(row.action_ms) }])),
        loot_and_combat: { ...this.lootAndCombat },
        missions: { ...this.missions },
        body_timeline: {
          ...Object.fromEntries(Array.from(this.bodyStats, ([name, stats]) => [name, stats.summary()])),
          jobs_with_input: this.bodyTimelineJobs.jobs_with_input,
          no_input_jobs: this.bodyTimelineJobs.no_input_jobs,
          short_stalls: this.bodyFluency.short_stalls,
          heading_reversals: this.bodyFluency.heading_reversals,
        },
        handover_gap_ms: this.handoverGap.summary(),
        queue: {
          enqueued: this.queue.enqueued,
          drained: this.queue.drained,
          paused: this.queue.paused,
          replaced: this.queue.replaced,
          low_water_emitted: this.queue.low_water_emitted,
          max_depth: this.queue.max_depth,
          handoff_ms: this.queue.handoff_ms.summary(),
        },
        time_breakdown: {
          active_wall_ms: round2(activeWallMs),
          active_wall_exact: this._retiredActiveWallMs === 0,
          cap_work_sum_ms: round2(this.timeBreakdown.cap_work_sum_ms),
          handover_idle_gap_ms: round2(this.timeBreakdown.handover_idle_gap_ms),
          script_wall_ms: round2(this.timeBreakdown.script_wall_ms),
          active_wall_pct: this.timeBreakdown.script_wall_ms > 0
            ? Math.min(100, round1((activeWallMs / this.timeBreakdown.script_wall_ms) * 100))
            : 0,
          active_vs_handover_pct: activePlusGapMs > 0
            ? Math.min(100, round1((activeWallMs / activePlusGapMs) * 100))
            : 0,
        },
        bridge_timing: {
          flush_ms: this.bridgeFlushTiming.summary(),
          e2e_ms: this.bridgeTiming.summary(),
          correlated_jobs: this.bridgeCorrelatedJobs.size,
          last_job_id: this.lastBridgeJobId,
          last_request_id: this.lastBridgeRequestId,
        },
        companion_chat: {
          owner_queries: this.companionChat.owner_queries,
          non_directive_queries: this.companionChat.non_directive_queries,
          non_directive_no_interruptions: this.companionChat.non_directive_no_interruptions,
          world_moments: this.companionChat.world_moments,
          playbook_narrations: this.companionChat.playbook_narrations,
          reply_latency_ms: this.companionChat.reply_latency_ms.summary(),
        },
        scripts: {
          jobs_total: jobsTotal,
          sync_completed: this.scripts.sync_completed,
          async_overflow: this.scripts.async_overflow,
          errored_calls: this.scripts.errored_calls,
          sync_hit_rate: jobsTotal > 0 ? round1((this.scripts.sync_completed / jobsTotal) * 100) : 0,
          avg_api_calls: jobsTotal > 0 ? round2(this.scripts.total_api_calls / jobsTotal) : 0,
          avg_ms: scriptTiming.avg_ms,
          p50_ms: scriptTiming.p50_ms,
          p95_ms: scriptTiming.p95_ms,
          max_ms: scriptTiming.max_ms,
        },
        capabilities,
        capability_outcomes: capabilityOutcomes,
        capability_issue_calls: capabilityIssueCalls,
        placement_confirm: this.placementConfirm.summary(),
        phases: Object.fromEntries(Array.from(this.phaseStats, ([name, stats]) => [name, stats.summary()])),
        body: bodyTelemetry,
        events: eventStats,
        reflex: {
          total: this.reflex.total,
          silent: this.reflex.silent,
          succeeded: this.reflex.succeeded,
          progressed: this.reflex.progressed,
          partial: this.reflex.partial,
          no_op: this.reflex.no_op,
          failed: this.reflex.failed,
          threw: this.reflex.threw,
          preempted: this.reflex.preempted,
          preempted_failures: this.reflex.preempted_failures,
          physical_failures: Math.max(0, this.reflex.failed - this.reflex.preempted_failures),
          preempted_actions: { ...this.reflex.preempted_actions },
          backoff_suppressions: this.reflex.backoff_suppressions,
          backoff_reasons: { ...this.reflex.backoff_reasons },
          outcomes_recorded: { ...this.reflex.outcomes_recorded },
          leash_returns: {
            triggered: this.reflex.leash_returns.triggered,
            completed: this.reflex.leash_returns.completed,
            cancelled: this.reflex.leash_returns.cancelled,
            cancel_reasons: { ...this.reflex.leash_returns.cancel_reasons },
          },
          actions: Object.fromEntries(Object.entries(this.reflex.actions).map(([k, v]) => [k, { ...v }])),
          failures: { ...this.reflex.failures },
          timing: this.reflex.timing.summary(),
        },
        progress_reports: {
          jobs_with_progress: this.progressReports.jobs_with_progress,
          confirmed_units_total: this.progressReports.confirmed_units_total,
          unconfirmed_coord_reports: this.progressReports.unconfirmed_coord_reports,
          first_blockers: { ...this.progressReports.first_blockers },
        },
      },
      error_codes: { ...this.errorCodes },
      capability_errors: Object.fromEntries(Array.from(this.capabilityErrors, ([id, row]) => [id, { ...row }])),
      v5_breakdown: {
        sub_actions: subActions,
        dispatch_effects: { ...this.v5DispatchEffects },
        signals: {
          ...this.v5Signals,
          fenced_events_total: this.v5Signals.fenced_count,
          active_fenced_cells: activeFencedCells,
        },
        block_reasons: { ...this.v5BlockReasons },
        navigation_issues: { ...this.navigationIssues },
        missing_evidence: { ...this.v5MissingEvidence },
        ...(Object.keys(this.searchBudgetCauses).length > 0 && { search_budget_causes: { ...this.searchBudgetCauses } }),
        ...(Object.keys(this.invalidationCauses).length > 0 && { invalidation_causes: { ...this.invalidationCauses } }),
      },
      recent_jobs: this.recentJobs.map((j) => ({ ...j })),
      recent_issues: this.recentIssues.map((it) => ({ ...it, missing_evidence: [...it.missing_evidence] })),
    };
    if (includeDiagnosis) out.diagnosis = computeDiagnosis(out);
    return out;
  }

  scheduleFlush(snapshotBuilder: (opts?: MetricsSnapshotOptions) => unknown): void {
    if (!this.metricsPath) return;
    const elapsed = this.clock() - this._lastFlushAt;
    if (elapsed >= this.flushIntervalMs && this._flushInFlight === 0) {
      this.flushNow(snapshotBuilder).catch(() => {});
      return;
    }
    if (!this._flushTimer) {
      const wait = Math.max(25, this.flushIntervalMs - elapsed);
      this._flushTimer = setTimeout(() => {
        this._flushTimer = null;
        this.flushNow(snapshotBuilder).catch(() => {});
      }, wait);
      this._flushTimer.unref?.();
    }
  }

  async flushNow(snapshotBuilder: (opts?: MetricsSnapshotOptions) => unknown): Promise<void> {
    if (this._flushTimer) {
      clearTimeout(this._flushTimer);
      this._flushTimer = null;
    }
    if (!this.metricsPath) return;
    const target = this.metricsPath;
    this._flushInFlight++;
    const run = this._flushChain.catch(() => {}).then(async () => {
      const tmp = `${target}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
      try {
        await mkdir(dirname(target), { recursive: true, mode: 0o700 });
        await writeFile(tmp, JSON.stringify(snapshotBuilder({ includeDiagnosis: false })) + '\n', { mode: 0o600 });
        await renameWithRetry(tmp, target);
        this._lastFlushAt = this.clock();
      } catch {
        await unlink(tmp).catch(() => {});
      } finally {
        this._flushInFlight = Math.max(0, this._flushInFlight - 1);
      }
    });
    this._flushChain = run;
    await run;
  }
}
