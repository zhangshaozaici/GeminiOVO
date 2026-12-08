import {
  EFFECT_CERTAINTY as FX,
  ERROR_CODES as E,
  LIMITS,
  tryNormalizeAvoidHeading,
} from '../contracts/index.js';
import { classifyDiagnosticRow, readDiagnosticRows } from '../runner/index.js';
import {
  byteLen,
  clipStr,
  cloneJsonSafe,
  sumConfirmedNumbers,
  type BookState,
  type MissionCheckpointView,
  type ObjectiveParams,
  type SegmentResultView,
} from './mission-objective-accounting.js';
import {
  asNumber,
  asRecord,
  asString,
  isRecord,
  type Point3,
  type SnapshotLike,
  type UnknownRecord,
} from './types.js';

export interface DiagnosticLedgerLike {
  add: (
    record: Record<string, unknown>,
    key?: string | null,
    opts?: { isClean?: boolean; classification?: 'clean' | 'diagnostic' | 'hard' | 'soft' },
  ) => unknown;
}

export interface SegmentDiagnosticsSummary {
  hasDiagnostic: boolean;
  hasHardDiagnostic: boolean;
  hasSoftDiagnostic: boolean;
}

export interface MissionPolicyLike {
  allowFood?: boolean;
  allowAutoDrop?: boolean;
  allowDiamondCraft?: boolean;
  allowDimensionTravel?: boolean;
  regenMinFood?: number;
  home?: Point3 | null;
  baseAnchor?: Point3 | null;
  defensiveEditAllowance?: number;
  keepItems?: string[];
  cheatShortcuts?: boolean;
  worldProfile?: string;
  dimension?: string;
  [key: string]: unknown;
}

export interface CompactEscalationInput {
  playbook?: string | null;
  checkpoint?: MissionCheckpointView | null;
  confirmed?: Record<string, number> | null;
  remaining?: unknown;
  reason?: string | null;
  attempts?: number | null;
  decision?: unknown;
  readiness?: unknown;
  deficits?: unknown;
  blocker?: unknown;
}

export interface EscalationReceipt {
  status: 'escalate';
  playbook: string;
  checkpoint: { book: string; step?: number };
  confirmed: Record<string, number>;
  remaining: number | boolean | string | UnknownRecord | null;
  reason: string;
  attempts: number;
  decision: string | string[];
  readiness?: UnknownRecord;
  deficits?: unknown[] | UnknownRecord;
  blocker?: unknown;
  stall?: UnknownRecord;
  [key: string]: unknown;
}

export interface MissionSegment {
  playbook: string;
  params: ObjectiveParams;
  version?: number;
  isRecovery?: boolean;
}

export const DEFAULT_MAX_SEGMENTS = 12;

const ESCALATION_MAX_BYTES = 1024;
const BOOK_STATE_MAX_BYTES = 1024;

export function appendBoundedStdout(
  acc: string,
  chunk: unknown,
  limit: number = LIMITS.STDOUT_MAX_CHARS,
): { stdout: string; omitted: number } {
  if (typeof chunk !== 'string' || !chunk.length) return { stdout: acc, omitted: 0 };
  const room = Math.max(0, limit - acc.length);
  const added = chunk.slice(0, room);
  return {
    stdout: acc + added,
    omitted: chunk.length - added.length,
  };
}

export function appendSegmentDiagnostics(
  ledger: DiagnosticLedgerLike,
  segment: SegmentResultView | UnknownRecord,
  reasonCounts: Record<string, number>,
): SegmentDiagnosticsSummary {
  let hasDiagnostic = false;
  let hasHardDiagnostic = false;
  let hasSoftDiagnostic = false;
  const counts = asRecord(asRecord(segment.progress)?.diagnostic_reasons);
  const addCount = (key: string, n: unknown) => {
    if (typeof n === 'number' && Number.isFinite(n)) {
      reasonCounts[key] = (reasonCounts[key] ?? 0) + n;
    }
  };
  if (counts) {
    for (const [key, n] of Object.entries(counts)) addCount(key, n);
  }
  const rows = readDiagnosticRows({
    stderrRows: Array.isArray(segment.stderrRows) ? segment.stderrRows.filter(isRecord) : undefined,
    stderr: segment.stderr,
  });
  for (const row of Array.isArray(rows) ? rows : []) {
    const classification = classifyDiagnosticRow(row);
    const isClean = classification === 'clean';
    hasDiagnostic ||= !isClean;
    hasHardDiagnostic ||= classification === 'hard';
    hasSoftDiagnostic ||= classification === 'soft';
    if (!counts && classification === 'soft' && isRecord(row)) {
      const rowId = asString(row.id) ?? '';
      const rowReason = asString(row.reason);
      if (rowReason) addCount(`${rowId}:${rowReason}`, asNumber(row.calls) ?? 1);
      const recoveredBlocked = asRecord(row.recovered_blocked);
      if (recoveredBlocked) {
        for (const [reason, n] of Object.entries(recoveredBlocked)) {
          addCount(reason.includes(':') ? reason : `${rowId}:${reason}`, n);
        }
      }
    }
    const ledgerRecord: Record<string, unknown> = isRecord(row) ? row : { text: String(row) };
    ledger.add(ledgerRecord, isClean ? JSON.stringify(ledgerRecord) : null, { isClean, classification });
  }
  return { hasDiagnostic, hasHardDiagnostic, hasSoftDiagnostic };
}

export function resolveAvoidHeading(
  ret: unknown,
  snapshot: SnapshotLike | UnknownRecord | null | undefined,
): { x: number; z: number } | undefined {
  const candidates: unknown[] = [];
  const retRec = asRecord(ret);
  if (retRec) {
    if (retRec.avoidHeading !== undefined) candidates.push(retRec.avoidHeading);
    if (retRec.workHeading !== undefined) candidates.push(retRec.workHeading);
    const retCp = asRecord(retRec.checkpoint);
    if (retCp?.avoidHeading !== undefined) candidates.push(retCp.avoidHeading);
  }
  const yaw = asNumber(asRecord(snapshot)?.yaw);
  if (yaw !== undefined) {
    candidates.push(yaw);
  }
  for (const candidate of candidates) {
    const normalized = tryNormalizeAvoidHeading(candidate);
    if (normalized !== undefined) return normalized;
  }
  return undefined;
}

export function sanitizeBookState(raw: unknown, prev: BookState | null = null): BookState | undefined {
  const rawRec = asRecord(raw);
  if (!rawRec) return prev ?? undefined;
  const out: BookState = {};

  const clusters: string[] = [];
  const clusterSeen = new Set<string>();
  const addCluster = (v: unknown) => {
    if (typeof v !== 'string' && typeof v !== 'number') return;
    const s = clipStr(String(v), 32);
    if (!s || clusterSeen.has(s)) return;
    clusterSeen.add(s);
    clusters.push(s);
  };
  if (Array.isArray(prev?.failedClusters)) prev.failedClusters.forEach(addCluster);
  if (Array.isArray(rawRec.failedClusters)) rawRec.failedClusters.forEach(addCluster);
  if (clusters.length > 0) out.failedClusters = clusters.slice(-32);

  const dropIds: Array<number | string> = [];
  const dropSeen = new Set<string>();
  const addDrop = (v: unknown) => {
    const val =
      typeof v === 'number' && Number.isSafeInteger(v)
        ? v
        : typeof v === 'string' && v.length > 0
          ? clipStr(v, 32)
          : null;
    if (val === null) return;
    const k = String(val);
    if (dropSeen.has(k)) return;
    dropSeen.add(k);
    dropIds.push(val);
  };
  if (Array.isArray(prev?.failedDropIds)) prev.failedDropIds.forEach(addDrop);
  if (Array.isArray(rawRec.failedDropIds)) rawRec.failedDropIds.forEach(addDrop);
  if (dropIds.length > 0) out.failedDropIds = dropIds.slice(-32);

  const prevUsed =
    typeof prev?.blocksBrokenUsed === 'number' && Number.isFinite(prev.blocksBrokenUsed) && prev.blocksBrokenUsed >= 0
      ? Math.floor(prev.blocksBrokenUsed)
      : 0;
  const rawUsedVal = rawRec.blocksBrokenUsed !== undefined ? rawRec.blocksBrokenUsed : rawRec.blocksBroken;
  const hasRawUsed = typeof rawUsedVal === 'number' && Number.isFinite(rawUsedVal) && rawUsedVal >= 0;
  if (hasRawUsed || prev?.blocksBrokenUsed !== undefined) {
    out.blocksBrokenUsed = Math.max(prevUsed, hasRawUsed ? Math.floor(rawUsedVal) : 0);
  }
  const inventoryBaseline = prev?.inventoryBaseline ?? rawRec.inventoryBaseline;
  if (typeof inventoryBaseline === 'number' && Number.isSafeInteger(inventoryBaseline) && inventoryBaseline >= 0) {
    out.inventoryBaseline = inventoryBaseline;
  }
  const prevPlaced = typeof prev?.blocksPlacedUsed === 'number' ? prev.blocksPlacedUsed : 0;
  const rawPlaced = typeof rawRec.blocksPlacedUsed === 'number' ? rawRec.blocksPlacedUsed : 0;
  const placed = Math.max(prevPlaced, rawPlaced);
  if (Number.isSafeInteger(placed) && placed > 0) out.blocksPlacedUsed = placed;
  const quotaBaseline = prev?.quotaBaseline ?? rawRec.quotaBaseline;
  if (isRecord(quotaBaseline)) {
    const cleanQuota: Record<string, number> = {};
    for (const [item, count] of Object.entries(quotaBaseline)) {
      if (/^[a-z0-9_]{1,64}$/.test(item) && typeof count === 'number' && Number.isSafeInteger(count) && count >= 0) {
        cleanQuota[item] = count;
        if (Object.keys(cleanQuota).length >= 16) break;
      }
    }
    out.quotaBaseline = cleanQuota;
  }

  if (Object.keys(out).length === 0) return prev ?? undefined;

  while (byteLen(out) > BOOK_STATE_MAX_BYTES) {
    const cLen = out.failedClusters?.length ?? 0;
    const dLen = out.failedDropIds?.length ?? 0;
    if (cLen >= dLen && cLen > 0 && out.failedClusters) {
      out.failedClusters.shift();
      if (out.failedClusters.length === 0) delete out.failedClusters;
    } else if (dLen > 0 && out.failedDropIds) {
      out.failedDropIds.shift();
      if (out.failedDropIds.length === 0) delete out.failedDropIds;
    } else {
      break;
    }
  }
  return byteLen(out) <= BOOK_STATE_MAX_BYTES ? out : undefined;
}

function compactConfirmedForEscalation(confirmed: unknown): Record<string, number> {
  if (!isRecord(confirmed)) return {};
  const entries: Array<[string, number]> = [];
  for (const [k, v] of Object.entries(confirmed)) {
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) entries.push([k, v]);
  }
  if (entries.length <= 3) return Object.fromEntries(entries);
  const total = entries.reduce((sum, [, v]) => sum + v, 0);
  return { total };
}

function compactRemainingForEscalation(remaining: unknown): number | boolean | string | UnknownRecord | null {
  if (remaining === undefined) return null;
  if (remaining === null || typeof remaining === 'number' || typeof remaining === 'boolean') return remaining;
  if (typeof remaining === 'string') return clipStr(remaining, 48);
  if (Array.isArray(remaining)) return remaining.length;
  if (isRecord(remaining)) {
    if (typeof remaining.count === 'number') return remaining.count;
    const entries = Object.entries(remaining).slice(0, 2);
    return Object.fromEntries(entries);
  }
  return null;
}

function formatEscalationDecision(decision: unknown, reason: unknown): string | string[] {
  if (typeof decision === 'string' && decision.trim().length > 0) {
    return clipStr(decision.trim(), 64);
  }
  if (Array.isArray(decision)) {
    const parts = decision
      .filter((d): d is string => typeof d === 'string' && d.trim().length > 0)
      .map((d) => clipStr(d.trim(), 48))
      .slice(0, 2);
    if (parts.length > 0) return parts;
  }
  return clipStr(suggestEscalationDecision(reason), 64);
}

export function buildCompactEscalationReceipt({
  playbook,
  checkpoint,
  confirmed,
  remaining,
  reason,
  attempts,
  decision,
  readiness,
  deficits,
  blocker,
}: CompactEscalationInput = {}): EscalationReceipt {
  const cpAttempts = asNumber(checkpoint?.attempts);
  const resolvedAttempts = asNumber(attempts) ?? cpAttempts ?? 1;
  const out: EscalationReceipt = {
    status: 'escalate',
    playbook: String(playbook ?? 'unknown'),
    checkpoint: {
      book: String(checkpoint?.book ?? playbook ?? 'unknown'),
      ...(cpAttempts !== undefined ? { step: cpAttempts } : {}),
    },
    confirmed: compactConfirmedForEscalation(confirmed ?? checkpoint?.confirmed),
    remaining: compactRemainingForEscalation(remaining ?? checkpoint?.remaining),
    reason: clipStr(String(reason ?? 'unrecoverable_blocker'), 64),
    attempts: resolvedAttempts,
    decision: formatEscalationDecision(decision, reason),
  };
  if (isRecord(readiness)) {
    const r: UnknownRecord = {};
    for (const [k, v] of Object.entries(readiness).slice(0, 8)) {
      r[k] = typeof v === 'string' ? clipStr(v, 32) : v;
    }
    if (Object.keys(r).length > 0) out.readiness = r;
  }
  if (Array.isArray(deficits) && deficits.length > 0) {
    out.deficits = deficits.slice(0, 8).map((d) => (typeof d === 'string' ? clipStr(d, 40) : cloneJsonSafe(d)));
  } else if (isRecord(deficits) && Object.keys(deficits).length > 0) {
    const d: UnknownRecord = {};
    for (const [k, v] of Object.entries(deficits).slice(0, 8)) d[k] = typeof v === 'string' ? clipStr(v, 32) : v;
    out.deficits = d;
  }
  if (blocker !== undefined && blocker !== null) {
    out.blocker = typeof blocker === 'string' ? clipStr(blocker, 64) : cloneJsonSafe(blocker);
  }

  if (byteLen(out) <= ESCALATION_MAX_BYTES) return out;

  out.checkpoint = { book: clipStr(out.checkpoint.book, 24) };
  out.reason = clipStr(out.reason, 40);
  out.decision = Array.isArray(out.decision)
    ? clipStr(out.decision[0] ?? 'replan_or_abort', 32)
    : clipStr(out.decision, 32);
  const blockerRec = asRecord(out.blocker);
  if (blockerRec) {
    out.blocker = {
      ...(blockerRec.reason ? { reason: clipStr(String(blockerRec.reason), 32) } : {}),
      ...(blockerRec.at !== undefined ? { at: blockerRec.at } : {}),
    };
  }
  if (byteLen(out) <= ESCALATION_MAX_BYTES) return out;

  if (out.blocker !== undefined) delete out.blocker;
  if (byteLen(out) <= ESCALATION_MAX_BYTES) return out;

  if (Array.isArray(out.deficits) && out.deficits.length > 4) {
    out.deficits = out.deficits.slice(0, 4);
  }
  if (byteLen(out) <= ESCALATION_MAX_BYTES) return out;

  const total = sumConfirmedNumbers(out.confirmed);
  out.confirmed = total > 0 ? { total } : {};
  if (typeof out.remaining === 'object' && out.remaining !== null) out.remaining = null;
  out.playbook = clipStr(out.playbook, 24);
  out.reason = clipStr(out.reason, 24);
  out.decision = clipStr(String(out.decision), 24);
  if (byteLen(out) > ESCALATION_MAX_BYTES) {
    delete out.readiness;
    delete out.deficits;
  }
  return out;
}

const ESCALATION_DECISION_MAP: Readonly<Record<string, string>> = {
  unknown_effects: 'inspect_world_before_retry',
  unconfirmed_effect: 'inspect_world_before_retry',
  partial_unresolved: 'verify_partial_progress',
  diamond_craft_requires_approval: 'confirm_diamond_spend',
  cross_dimension_forbidden: 'confirm_dimension_travel',
  protected_region: 'choose_unprotected_target',
  policy_denied: 'choose_unprotected_target',
  inventory_full: 'clear_bag_or_place_chest',
  bag_full: 'clear_bag_or_place_chest',
  no_space: 'clear_bag_or_place_chest',
  needs_tool: 'supply_or_authorize_tool',
  slow_dig_blocked: 'supply_or_authorize_tool',
  tool_broken: 'supply_or_authorize_tool',
  tool_depleted: 'supply_or_authorize_tool',
  no_tool: 'supply_or_authorize_tool',
  pickaxe_tier: 'supply_or_authorize_tool',
  low_food: 'supply_food_or_retreat',
  low_health: 'supply_food_or_retreat',
  hungry: 'supply_food_or_retreat',
  starving: 'supply_food_or_retreat',
  need_food: 'supply_food_or_retreat',
  food_low: 'supply_food_or_retreat',
  bed_unsafe_dimension: 'do_not_sleep_in_nether_or_end',
  no_fuel: 'supply_fuel_for_furnace',
  no_safe_disposal: 'move_to_open_space_or_chest',
  no_step_away_exit: 'move_to_open_space_or_chest',
  owner_halt_unacknowledged: 'acknowledge_owner_halt',
  paused_by_reflex: 'clear_threat_before_resuming',
  break_budget_exhausted: 'increase_break_budget_or_relocate',
  no_targets_found: 'expand_search_radius_or_relocate',
  stall_deferred: 'defer_stalled_target_and_replan',
  zero_progress_loop: 'relocate_or_change_target',
};

export function suggestEscalationDecision(reason: unknown): string {
  return typeof reason === 'string' && Object.hasOwn(ESCALATION_DECISION_MAP, reason)
    ? ESCALATION_DECISION_MAP[reason]
    : 'replan_or_abort';
}

export function resolveEscalationErrorCode(aggEffects: string, reason: unknown): string {
  if (
    aggEffects === FX.UNKNOWN ||
    reason === 'unknown_effects' ||
    reason === 'unconfirmed_effect' ||
    reason === E.UNCONFIRMED_EFFECT
  ) {
    return E.UNCONFIRMED_EFFECT;
  }
  const r = String(reason ?? '').toLowerCase();
  if (r === 'protected_region' || reason === E.PROTECTED_REGION) return E.PROTECTED_REGION;
  if (r === 'no_path' || reason === E.NO_PATH) return E.NO_PATH;
  if (r === 'out_of_reach' || reason === E.OUT_OF_REACH) return E.OUT_OF_REACH;
  if (r === 'policy_denied' || reason === E.POLICY_DENIED) return E.POLICY_DENIED;
  if (r === 'timeout' || r === 'wall_clock_exhausted' || reason === E.TIMEOUT) return E.TIMEOUT;
  return E.OBJECTIVE_BLOCKED;
}
