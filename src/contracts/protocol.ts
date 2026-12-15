export const PROTOCOL_VERSION = '1.0.0';
export const API_VERSION = '2.0.0';
export const TARGET_MC_VERSION = '1.20.1';
export const DEFAULT_DEFENSIVE_EDIT_ALLOWANCE = 0;

export const CONNECTION_STATES = Object.freeze({
  OFFLINE: 'offline',
  CONNECTING: 'connecting',
  SPAWNING: 'spawning',
  READY: 'ready',
});

export const JOB_STATES = Object.freeze({
  QUEUED: 'queued',
  RUNNING: 'running',
  OK: 'ok',
  ERROR: 'error',
  STOPPED: 'stopped',
});

export const PLAN_STATES = Object.freeze({
  READY: 'ready',
  QUEUED: 'queued',
  RUNNING: 'running',
  COMPLETED: 'completed',
  NEEDS_ATTENTION: 'needs_attention',
  OWNER_HOLD: 'owner_hold',
  CANCELLED: 'cancelled',
});

export const MEMORY_ACTIONS = Object.freeze([
  'recall',
  'world_get',
  'remember',
  'forget',
  'mark_landmark',
  'project_set',
  'project_status',
  'set_wait',
  'commitments',
  'protection',
  'knowledge_search',
]);

export const ATTENTION_EVENT_TYPES = Object.freeze([
  'plan_finished',
  'needs_attention',
  'owner_hold',
  'plan_cancelled',
  'vital_emergency',
  'vital_trapped',
  'death',
  'disconnected',
  'stop',
  'owner_halt',
  'decision_needed',
  'wait_triggered',
  'smelt_check_due',
  'queue_paused',
  'queue_low_water',
  'world_moment',
]);

export const EFFECT_CERTAINTY = Object.freeze({
  CONFIRMED: 'confirmed',
  PARTIAL: 'partial',
  UNKNOWN: 'unknown',
} as const);

export type EffectCertainty = (typeof EFFECT_CERTAINTY)[keyof typeof EFFECT_CERTAINTY];

export interface ReceiptClassification {
  outcome: 'unknown' | 'paused_by_reflex' | 'rejected' | 'partial' | 'not_sent' | 'confirmed';
  isUnknown: boolean;
  isPartial: boolean;
  isNotSent: boolean;
  isRejected: boolean;
  isReflexPause: boolean;
  canContinue: boolean;
}

export interface ActionReceipt {
  status?: string;
  effects?: EffectCertainty | string;
  dispatch?: string;
  reason?: string;
  confirmed?: boolean;
  rejected?: boolean;
  cursorUnknown?: boolean;
  fenced?: boolean;
  fencedCells?: unknown[];
  wholeCallNotSent?: boolean;
  unconfirmed?: unknown;
  unconfirmed_count?: number;
  unconfirmed_min_count?: number;
  unconfirmed_count_exact?: boolean;
  hasPendingMutation?: boolean;
  pendingWrite?: unknown;
  [key: string]: unknown;
}

export interface MutationRecord {
  epoch?: number;
  dispatch: string;
  effects: EffectCertainty | string;
  hasPendingMutation?: boolean;
  fencedCells?: unknown[];
  [key: string]: unknown;
}

export interface TacticalFrame {
  epoch: number;
  dimension: string;
  rev: number;
  [key: string]: unknown;
}

const EFFECT_RANK: Record<string, number> = Object.freeze({
  [EFFECT_CERTAINTY.CONFIRMED]: 0,
  [EFFECT_CERTAINTY.PARTIAL]: 1,
  [EFFECT_CERTAINTY.UNKNOWN]: 2,
});

export function mergeEffects(...values: Array<EffectCertainty | string | null | undefined>): EffectCertainty {
  let worst: EffectCertainty = EFFECT_CERTAINTY.CONFIRMED;
  for (const value of values) {
    if (value && (EFFECT_RANK[value] ?? -1) > EFFECT_RANK[worst]) worst = value as EffectCertainty;
  }
  return worst;
}

// Self-contained so the runner can preload this function without the host protocol constants.
export function classifyReceipt(receipt?: ActionReceipt | null): ReceiptClassification {
  const r = receipt ?? {}, e = r.effects, d = r.dispatch, m = r.reason, u = r.unconfirmed as Record<string, unknown> | null | undefined;
  const rej = r.rejected === true || r.status === 'rejected' || m === 'known_rejected' || m === 'rejected_by_server';
  const isNotSent = d === 'notSent' || r.wholeCallNotSent === true;
  const p = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
  const has = (a: unknown[]) => a.some((x) => x != null);
  const unc = p(r.unconfirmed_count) || p(r.unconfirmed_min_count) || (u != null && (Array.isArray(u) ? has(u) :
    typeof u !== 'object' ? Boolean(u) : p(u.count) || p(u.min_count) || (Array.isArray(u.sample) ? has(u.sample) :
      !((u.count === 0 || u.min_count === 0) && !('x' in u || 'y' in u || 'z' in u)))));
  const pause = m === 'paused_by_reflex' && (isNotSent || r.hasPendingMutation === false);
  const isUnknown = e === 'unknown' || r.hasPendingMutation === true || r.cursorUnknown === true || Boolean(r.pendingWrite) ||
    r.fenced === true || Boolean(r.fencedCells?.length) || (m === 'write_fence' && !(d === 'notSent' && e === 'confirmed')) ||
    unc || (!pause && !(m === 'aborted_clean' && e === 'confirmed') && (d === 'inDoubt' ||
      (d === 'sent' && !rej && r.confirmed !== true && e !== 'confirmed' && e !== 'partial')));
  const isReflexPause = !isUnknown && m === 'paused_by_reflex';
  const isPartial = !isUnknown && e === 'partial';
  const isRejected = !isUnknown && !isReflexPause && rej;
  const outcome = isUnknown ? 'unknown' : isReflexPause ? 'paused_by_reflex' : isRejected ? 'rejected' :
    isPartial ? 'partial' : isNotSent ? 'not_sent' : 'confirmed';
  return { outcome, isUnknown, isPartial, isNotSent, isRejected, isReflexPause, canContinue: !isUnknown };
}

export const LIMITS = Object.freeze({
  RUN_SCRIPT_SYNC_WAIT_MS: 6_000,
  RUN_SCRIPT_WALL_MS: 20 * 60 * 1_000,
  RUN_SCRIPT_MAX_API_CALLS: 400,
  RUN_SCRIPT_PLAYBOOK_MAX_WRITE_CALLS: 400,
  RUN_SCRIPT_PLAYBOOK_MAX_READ_CALLS: 1600,
  RUN_SCRIPT_MAX_CONCURRENT_WRITES: 1,
  RUN_SCRIPT_MAX_QUEUE_DEPTH: 6,
  SCRIPT_PIPELINE_MAX_STEPS: 24,
  SCRIPT_PIPELINE_MAX_PLANS: 32,
  SCRIPT_MAX_SAY_CALLS: 5,
  GET_EVENTS_MIN_WAIT_S: 0,
  GET_EVENTS_MAX_WAIT_S: 50,
  GET_EVENTS_DEFAULT_WAIT_S: 45,
  EVENT_LOG_CAPACITY: 200,
  STDOUT_MAX_CHARS: 6_000,
  STDERR_MAX_CHARS: 12_000,
  STDERR_RECORD_MAX_CHARS: 4_000,
  RETURNED_MAX_CHARS: 32_768,
  RETURNED_INLINE_MAX_CHARS: 2_400,
  SAY_MAX_CHARS: 200,
  SAY_MIN_INTERVAL_MS: 600,
  PLACEMENT_CONFIRM_TIMEOUT_MS: 5_000,
  SCAN_AROUND_DEFAULT_RADIUS: 16,
  SCAN_AROUND_MIN_RADIUS: 4,
  SCAN_AROUND_MAX_RADIUS: 48,
  BUILD_SMALL_MAX_REACH: 4.4,
  DEFAULT_DAEMON_HOST: '127.0.0.1',
  DEFAULT_DAEMON_PORT: 38471,
});
