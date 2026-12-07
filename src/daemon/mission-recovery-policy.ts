import {
  KNOWN_SAFE_FOODS,
  LIMITS,
  RISKY_FOODS,
  SURVIVAL_RULES_1201,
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
  type PlaybookReturnObject,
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
  add: (record: Record<string, unknown>, key?: string | null, opts?: { isClean?: boolean; classification?: 'clean' | 'diagnostic' | 'hard' | 'soft' }) => unknown;
}

export interface SegmentDiagnosticsSummary {
  hasDiagnostic: boolean;
  hasHardDiagnostic: boolean;
  hasSoftDiagnostic: boolean;
}

export interface ToolSnapshotLike {
  food?: { safeCount?: number; [key: string]: unknown } | null;
  [key: string]: unknown;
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
  isRecovery: boolean;
  strategyKey?: string;
  toolCraftDisabled?: boolean;
  needsUnauthorizedDiamonds?: boolean;
  transientRetry?: { reason: string; attempt: number; maxAttempts: number };
}

export interface EvaluateRecoveryRuleInput {
  objectivePlaybook: string;
  objectiveParams?: ObjectiveParams | null;
  ret?: PlaybookReturnObject | UnknownRecord | null;
  errorReason?: string | null;
  snapshot?: SnapshotLike | UnknownRecord | null;
  toolSnapshot?: ToolSnapshotLike | UnknownRecord | null;
  policy?: MissionPolicyLike | null;
  attemptedStrategies: Set<string>;
  failedStrategies: Set<string>;
  sustainCraftCount: number;
  transientRetryCount?: number;
  maxTransientRetries?: number;
}

export type RecoveryRuleResult =
  | {
      action: 'recover';
      strategyKey: string;
      isToolCraft?: boolean;
      segment: MissionSegment;
      reason?: undefined;
    }
  | {
      action: 'retry';
      reason: string;
      strategyKey: string;
      attempt: number;
      isToolCraft?: undefined;
      segment?: undefined;
    }
  | {
      action: 'escalate';
      reason: string;
      strategyKey?: undefined;
      isToolCraft?: undefined;
      segment?: undefined;
    }
  | {
      action: 'none';
      reason: string | null;
      strategyKey?: undefined;
      isToolCraft?: undefined;
      segment?: undefined;
    };

export const DEFAULT_FOOD_MIN_HEALTH = 12;
export const DEFAULT_FOOD_MIN_LEVEL = 12;
export const DEFAULT_MAX_SEGMENTS = 12;
export const DEFAULT_MAX_SUSTAIN_TOOL_SEGMENTS = 2;
export const DEFAULT_MAX_TRANSIENT_RETRIES = 2;
export const ESCALATION_MAX_BYTES = 1024;
export const BOOK_STATE_MAX_BYTES = 1024;

export const PHYSICAL_PLAYBOOKS = new Set(['gather', 'travel', 'produce', 'place', 'tend']);
export const TRANSIENT_PHYSICAL_BLOCKERS = new Set(['search_budget', 'move_timeout', 'aim_mismatch', 'paused_by_reflex']);
export const DIAMOND_TOOL_TARGETS = new Set(['obsidian', 'crying_obsidian', 'ancient_debris']);
export const TOOL_TIER_NAMES: Readonly<Record<string, number>> = Object.freeze({
  wood: 1,
  wooden: 1,
  gold: 1,
  golden: 1,
  stone: 2,
  iron: 3,
  diamond: 4,
  netherite: 5,
});

export const FOOD_BLOCK_REASONS = new Set(['low_food', 'low_health', 'hungry', 'starving', 'need_food', 'food_low']);
export const ROOM_BLOCK_REASONS = new Set(['inventory_full', 'bag_full', 'no_space', 'make_room', 'need_room']);
export const TOOL_BLOCK_REASONS = new Set(['needs_tool', 'tool_broken', 'tool_depleted', 'no_tool', 'missing_tool', 'pickaxe_tier']);
export const UNRECOVERABLE_REASONS = new Set([
  'protected_region',
  'policy_denied',
  'diamond_craft_requires_approval',
  'cross_dimension_forbidden',
  'player_protected',
  'cheat_disabled',
  'unbreakable',
  'bed_unsafe_dimension',
  'owner_halt_unacknowledged',
]);

export function appendBoundedStdout(acc: string, chunk: unknown, limit: number = LIMITS.STDOUT_MAX_CHARS): { stdout: string; omitted: number } {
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
  reasonCounts: Record<string, number>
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

export function hasAuthorizedFood(
  snapshot: SnapshotLike | UnknownRecord | null | undefined,
  toolSnap: ToolSnapshotLike | UnknownRecord | null | undefined,
  policy: MissionPolicyLike | null | undefined
): boolean {
  if (policy?.allowFood === false) return false;
  const safeCount = asNumber(asRecord(asRecord(toolSnap)?.food)?.safeCount);
  if (safeCount !== undefined) {
    return safeCount > 0;
  }
  const inv = asRecord(snapshot)?.inventory;
  if (!inv || typeof inv !== 'object') return false;
  for (const [name, count] of Object.entries(inv)) {
    if (typeof count !== 'number' || !Number.isFinite(count) || count <= 0) continue;
    if (RISKY_FOODS.has(name)) continue;
    if (KNOWN_SAFE_FOODS.has(name)) return true;
  }
  return false;
}

export function resolveAvoidHeading(
  ret: unknown,
  snapshot: SnapshotLike | UnknownRecord | null | undefined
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

export function isRoomAcquiringPlaybook(playbook: string, params: ObjectiveParams | null | undefined): boolean {
  return (
    playbook === 'gather' ||
    playbook === 'tend' ||
    playbook === 'produce' ||
    (playbook === 'transfer' && params?.mode === 'fetch')
  );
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
    const val = typeof v === 'number' && Number.isSafeInteger(v)
      ? v
      : (typeof v === 'string' && v.length > 0 ? clipStr(v, 32) : null);
    if (val === null) return;
    const k = String(val);
    if (dropSeen.has(k)) return;
    dropSeen.add(k);
    dropIds.push(val);
  };
  if (Array.isArray(prev?.failedDropIds)) prev.failedDropIds.forEach(addDrop);
  if (Array.isArray(rawRec.failedDropIds)) rawRec.failedDropIds.forEach(addDrop);
  if (dropIds.length > 0) out.failedDropIds = dropIds.slice(-32);

  const prevUsed = typeof prev?.blocksBrokenUsed === 'number' && Number.isFinite(prev.blocksBrokenUsed) && prev.blocksBrokenUsed >= 0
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

export function extractMinToolTier(ret: unknown): number | undefined {
  const retRec = asRecord(ret);
  if (!retRec) return undefined;
  const raw = retRec.minToolTier;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return Math.floor(raw);
  if (typeof raw === 'string') {
    const key = raw.trim().toLowerCase();
    if (Object.hasOwn(TOOL_TIER_NAMES, key)) return TOOL_TIER_NAMES[key];
    const parsed = Number(key);
    if (Number.isFinite(parsed) && parsed > 0) return Math.floor(parsed);
  }
  return undefined;
}

export function extractRequestedTool(ret: unknown): string | undefined {
  const retRec = asRecord(ret);
  if (!retRec) return undefined;
  for (const cand of [retRec.needed_tool, retRec.toolItem, retRec.tool]) {
    if (typeof cand === 'string' && cand.trim().length > 0) return cand.trim();
  }
  return undefined;
}

export function requiresUnauthorizedDiamonds(
  ret: unknown,
  objectiveParams: ObjectiveParams | null | undefined,
  policy: MissionPolicyLike | null | undefined,
  { wantsTool = false }: { wantsTool?: boolean } = {}
): boolean {
  const allowed = Boolean(objectiveParams?.allowDiamondCraft === true || policy?.allowDiamondCraft === true);
  if (allowed) return false;
  const retRec = asRecord(ret);
  const needed = extractRequestedTool(retRec) ?? objectiveParams?.toolItem ?? objectiveParams?.tool ?? null;
  if (typeof needed === 'string' && (needed.includes('diamond') || needed.includes('netherite'))) return true;
  const tier = extractMinToolTier(retRec);
  if (tier !== undefined && tier >= 4) return true;
  if (retRec?.requiresDiamond === true) return true;
  if (Array.isArray(retRec?.missing_materials) && retRec.missing_materials.includes('diamond')) return true;
  if (wantsTool) {
    if (typeof objectiveParams?.item === 'string' && DIAMOND_TOOL_TARGETS.has(objectiveParams.item)) return true;
    if (
      Array.isArray(objectiveParams?.items) &&
      objectiveParams.items.length > 0 &&
      objectiveParams.items.every((it: unknown) => typeof it === 'string' && DIAMOND_TOOL_TARGETS.has(it))
    ) {
      return true;
    }
    const decisions = Array.isArray(retRec?.decision)
      ? retRec.decision
      : (typeof retRec?.decision === 'string' ? [retRec.decision] : []);
    if (decisions.some((d: unknown) => typeof d === 'string' && /(?:tier_[45]\b|diamond_pickaxe|diamond)/i.test(d))) {
      return true;
    }
  }
  return false;
}

export function requiresCrossDimension(
  ret: unknown,
  objectiveParams: ObjectiveParams | null | undefined,
  policy: MissionPolicyLike | null | undefined
): boolean {
  const allowed = Boolean(objectiveParams?.allowDimensionTravel === true || policy?.allowDimensionTravel === true);
  if (allowed) return false;
  const retRec = asRecord(ret);
  return Boolean(retRec?.cross_dimension === true || retRec?.requires_dimension_travel === true);
}

export function compactConfirmedForEscalation(confirmed: unknown): Record<string, number> {
  if (!isRecord(confirmed)) return {};
  const entries: Array<[string, number]> = [];
  for (const [k, v] of Object.entries(confirmed)) {
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) entries.push([k, v]);
  }
  if (entries.length <= 3) return Object.fromEntries(entries);
  const total = entries.reduce((sum, [, v]) => sum + v, 0);
  return { total };
}

export function compactRemainingForEscalation(remaining: unknown): number | boolean | string | UnknownRecord | null {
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

export function formatEscalationDecision(decision: unknown, reason: unknown): string | string[] {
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

export function suggestEscalationDecision(reason: unknown): string {
  switch (reason) {
    case 'unknown_effects':
    case 'unconfirmed_effect':
      return 'inspect_world_before_retry';
    case 'partial_unresolved':
      return 'verify_partial_progress';
    case 'diamond_craft_requires_approval':
      return 'confirm_diamond_spend';
    case 'cross_dimension_forbidden':
      return 'confirm_dimension_travel';
    case 'protected_region':
    case 'policy_denied':
      return 'choose_unprotected_target';
    case 'inventory_full':
    case 'bag_full':
    case 'no_space':
      return 'clear_bag_or_place_chest';
    case 'needs_tool':
    case 'tool_broken':
    case 'tool_depleted':
    case 'no_tool':
    case 'pickaxe_tier':
      return 'supply_or_authorize_tool';
    case 'low_food':
    case 'low_health':
    case 'hungry':
    case 'starving':
    case 'need_food':
    case 'food_low':
      return 'supply_food_or_retreat';
    case 'bed_unsafe_dimension':
      return 'do_not_sleep_in_nether_or_end';
    case 'no_fuel':
      return 'supply_fuel_for_furnace';
    case 'no_safe_disposal':
    case 'no_step_away_exit':
      return 'move_to_open_space_or_chest';
    case 'owner_halt_unacknowledged':
      return 'acknowledge_owner_halt';
    case 'paused_by_reflex':
      return 'clear_threat_before_resuming';
    case 'break_budget_exhausted':
      return 'increase_break_budget_or_relocate';
    case 'no_targets_found':
      return 'expand_search_radius_or_relocate';
    case 'stall_deferred':
      return 'defer_stalled_target_and_replan';
    case 'zero_progress_loop':
      return 'relocate_or_change_target';
    default:
      return 'replan_or_abort';
  }
}

export function isMakeRoomAuthorized(
  policy: MissionPolicyLike | null | undefined,
  objectiveParams: ObjectiveParams | null | undefined
): boolean {
  if (objectiveParams?.allowMakeRoom === false) return false;
  return policy?.allowAutoDrop !== false;
}

export function evaluateRecoveryRule({
  objectivePlaybook,
  objectiveParams,
  ret,
  errorReason = null,
  snapshot,
  toolSnapshot,
  policy,
  attemptedStrategies,
  failedStrategies,
  sustainCraftCount,
  transientRetryCount = 0,
  maxTransientRetries = DEFAULT_MAX_TRANSIENT_RETRIES,
}: EvaluateRecoveryRuleInput): RecoveryRuleResult {
  const retObj = asRecord(ret);
  const reason = typeof retObj?.reason === 'string' ? retObj.reason : null;
  const status = typeof retObj?.status === 'string' ? retObj.status : null;
  const needs = Array.isArray(retObj?.needs) ? retObj.needs : [];

  if (reason === 'diamond_craft_requires_authorization') {
    return { action: 'escalate', reason: 'diamond_craft_requires_approval' };
  }
  if (reason && UNRECOVERABLE_REASONS.has(reason)) {
    return { action: 'escalate', reason };
  }
  if (requiresCrossDimension(retObj, objectiveParams, policy)) {
    return { action: 'escalate', reason: 'cross_dimension_forbidden' };
  }

  const wantsTool =
    Boolean(reason && TOOL_BLOCK_REASONS.has(reason)) ||
    status === 'need_tool' ||
    needs.includes('tool');
  const needsUnauthorizedDiamonds =
    wantsTool && requiresUnauthorizedDiamonds(retObj, objectiveParams, policy, { wantsTool: true });

  const regenMinFood = asNumber(policy?.regenMinFood) ?? SURVIVAL_RULES_1201.REGEN_MIN_FOOD;
  const snapRec = asRecord(snapshot);
  const snapHealth = asNumber(snapRec?.health);
  const snapFood = asNumber(snapRec?.food);
  const wantsFood =
    Boolean(reason && FOOD_BLOCK_REASONS.has(reason)) ||
    needs.includes('food') ||
    (PHYSICAL_PLAYBOOKS.has(objectivePlaybook) &&
      snapRec !== null &&
      (((snapHealth !== undefined && snapHealth <= DEFAULT_FOOD_MIN_HEALTH) &&
        (snapFood ?? 20) < regenMinFood) ||
        (snapFood !== undefined && snapFood <= DEFAULT_FOOD_MIN_LEVEL)));

  if (wantsFood && !failedStrategies.has('sustain:food') && !attemptedStrategies.has('sustain:food')) {
    if (hasAuthorizedFood(snapshot, toolSnapshot, policy)) {
      return {
        action: 'recover',
        strategyKey: 'sustain:food',
        segment: {
          playbook: 'sustain',
          params: { needs: ['food'] },
          isRecovery: true,
          strategyKey: 'sustain:food',
        },
      };
    }
    if ((reason && FOOD_BLOCK_REASONS.has(reason)) || needs.includes('food')) {
      return { action: 'escalate', reason: reason ?? 'low_food' };
    }
  }

  const emptySlots = snapRec?.emptySlots;
  const wantsRoom =
    Boolean(reason && ROOM_BLOCK_REASONS.has(reason)) ||
    status === 'make_room' ||
    status === 'need_room' ||
    needs.includes('make_room') ||
    needs.includes('room') ||
    (objectiveParams?.recoverDrops !== true && isRoomAcquiringPlaybook(objectivePlaybook, objectiveParams) && emptySlots === 0);

  if (wantsRoom && !failedStrategies.has('transfer:make_room') && !attemptedStrategies.has('transfer:make_room')) {
    if (isMakeRoomAuthorized(policy, objectiveParams)) {
      const avoidHeading = resolveAvoidHeading(retObj, snapshot);
      return {
        action: 'recover',
        strategyKey: 'transfer:make_room',
        segment: {
          playbook: 'transfer',
          params: {
            mode: 'make_room',
            ...(avoidHeading !== undefined && { avoidHeading }),
          },
          isRecovery: true,
          strategyKey: 'transfer:make_room',
        },
      };
    }
    if ((reason && ROOM_BLOCK_REASONS.has(reason)) || status === 'make_room' || status === 'need_room' || emptySlots === 0) {
      return { action: 'escalate', reason: reason ?? 'inventory_full' };
    }
  }

  if (wantsTool && !failedStrategies.has('sustain:tool') && !attemptedStrategies.has('sustain:tool')) {
    const toolCraftDisabled = objectiveParams?.allowToolCraft === false;
    if (!toolCraftDisabled && sustainCraftCount >= DEFAULT_MAX_SUSTAIN_TOOL_SEGMENTS) {
      return { action: 'escalate', reason: reason ?? 'tool_craft_budget_exhausted' };
    }
    const toolNeeds = needs.length ? needs : ['tool'];
    const requestedTool = extractRequestedTool(retObj);
    const minToolTier = extractMinToolTier(retObj);
    const rawMinDurability = retObj?.minDurability ?? objectiveParams?.minDurability;
    const minDurability = asNumber(rawMinDurability);
    const diamondAuthorized = Boolean(
      !toolCraftDisabled && (objectiveParams?.allowDiamondCraft === true || policy?.allowDiamondCraft === true)
    );
    const forwardedCraftBudget = Array.isArray(objectiveParams?.craftBudget)
      ? (diamondAuthorized
          ? [...objectiveParams.craftBudget]
          : objectiveParams.craftBudget.filter((m: unknown) => m !== 'diamond'))
      : null;
    return {
      action: 'recover',
      strategyKey: 'sustain:tool',
      isToolCraft: !toolCraftDisabled,
      segment: {
        playbook: 'sustain',
        params: {
          needs: toolNeeds,
          ...(requestedTool ? { toolItem: requestedTool } : {}),
          ...(minToolTier !== undefined ? { minToolTier } : {}),
          ...(minDurability !== undefined && minDurability > 0 && { minDurability }),
          allowChestSearch: true,
          ...(toolCraftDisabled ? { maxCrafts: 0 } : {}),
          ...(forwardedCraftBudget ? { craftBudget: forwardedCraftBudget } : {}),
          ...(diamondAuthorized ? { allowDiamondCraft: true } : {}),
        },
        isRecovery: true,
        strategyKey: 'sustain:tool',
        toolCraftDisabled,
        needsUnauthorizedDiamonds,
      },
    };
  }

  if (needsUnauthorizedDiamonds && (failedStrategies.has('sustain:tool') || attemptedStrategies.has('sustain:tool'))) {
    return { action: 'escalate', reason: 'diamond_craft_requires_approval' };
  }

  const blockerReason = asString(asRecord(retObj?.blocker)?.reason);
  const transientReason = [reason, blockerReason, errorReason].find(
    (r): r is string => typeof r === 'string' && TRANSIENT_PHYSICAL_BLOCKERS.has(r),
  );
  const allowRetryOnEscalate = transientReason === 'paused_by_reflex';
  if (transientReason && (status !== 'escalate' || allowRetryOnEscalate) && transientRetryCount < maxTransientRetries) {
    const attempt = transientRetryCount + 1;
    return {
      action: 'retry',
      reason: transientReason,
      strategyKey: `transient_retry:${transientReason}:${attempt}`,
      attempt,
    };
  }

  if (status === 'escalate') {
    return { action: 'escalate', reason: reason ?? 'playbook_escalated' };
  }

  return { action: 'none', reason };
}
